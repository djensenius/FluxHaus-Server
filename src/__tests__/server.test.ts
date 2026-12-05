import request from 'supertest';
import fs from 'fs';
import express from 'express';
import { createServer as createHttpServer, Server as HttpServer } from 'http';
import { AddressInfo } from 'net';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createServer, fetchRhizomePhotos, fetchSchedule } from '../server';
import HomeAssistantRobot from '../homeassistant-robot';
import Car from '../car';
import Miele from '../miele';
import HomeConnect from '../homeconnect';
import IndoorClimate, { ThermostatControlError } from '../indoor-climate';
import transcribeAudio from '../stt';
import synthesizeSpeech from '../tts';
import { executeAICommand } from '../ai-command';
import { getMcpKeyScopeMigrationStatus, getPool } from '../db';
import { validateBearerToken } from '../middleware/oidc.middleware';
import { verifyMcpToken } from '../mcp-auth';
import { validateMcpApiKey } from '../mcp-api-keys';
import { MCP_READ_TOOLS } from '../mcp-access';

// Mock dependencies
vi.mock('fs');
vi.mock('../homeassistant-robot');
vi.mock('../car');
vi.mock('../miele');
vi.mock('../homeconnect');
// Keep the real ThermostatControlError so the routes' instanceof check works.
vi.mock('../indoor-climate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../indoor-climate')>()),
  default: vi.fn(),
}));
vi.mock('../homeassistant-client');
vi.mock('../stt', () => ({
  __esModule: true,
  default: vi.fn().mockResolvedValue('Turn on the lights'),
}));
vi.mock('../tts', () => ({
  __esModule: true,
  default: vi.fn().mockResolvedValue(Buffer.from('fake-audio')),
}));
vi.mock('../ai-command', () => ({
  executeAICommand: vi.fn().mockResolvedValue('Lights are on.'),
}));
vi.mock('../db', () => ({
  initPool: vi.fn(),
  initDatabase: vi.fn(),
  closePool: vi.fn(),
  getPool: vi.fn().mockReturnValue(null),
  getMcpKeyScopeMigrationStatus: vi.fn().mockReturnValue('pending'),
}));
vi.mock('../influx', () => ({
  initInflux: vi.fn(),
  writePoint: vi.fn(),
  flushWrites: vi.fn(),
  closeClient: vi.fn(),
}));
vi.mock('../middleware/oidc.middleware', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
  const { Router } = require('express');
  return {
    initOidc: vi.fn(),
    getOidcIssuer: vi.fn().mockReturnValue(null),
    validateBearerToken: vi.fn().mockImplementation(async (token: string) => {
      if (token === 'test-oidc-token') {
        return {
          sub: 'test-user-123',
          email: 'admin@test.com',
          preferred_username: 'admin',
        };
      }
      return null;
    }),
    isOidcEnabled: vi.fn().mockReturnValue(false),
    createAuthRouter: vi.fn().mockReturnValue(Router()),
  };
});

vi.mock('../mcp-auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('../mcp-auth')>(),
  verifyMcpToken: vi.fn().mockResolvedValue(null),
  serverOrigin: vi.fn().mockReturnValue('http://localhost:8888'),
  getMcpSigningKey: vi.fn().mockReturnValue(new Uint8Array(32)),
  DEV_SESSION_SECRET: 'fluxhaus-dev-secret',
}));

vi.mock('../mcp-api-keys', async (importOriginal) => ({
  ...await importOriginal<typeof import('../mcp-api-keys')>(),
  validateMcpApiKey: vi.fn().mockResolvedValue(null),
}));

// Mock global fetch (keep the real one for local JWKS test servers)
const realFetch = global.fetch;
global.fetch = vi.fn(() => Promise.resolve({
  json: () => Promise.resolve({}),
})) as vi.Mock;

// Helper: base64 encode basic auth credentials
function basicAuthHeader(user: string, pass: string): string {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
}

// Helper: OIDC Bearer auth header (validates via mocked validateBearerToken)
const oidcAuthHeader = 'Bearer test-oidc-token';

describe('Server', () => {
  let app: express.Express;
  /* eslint-disable @typescript-eslint/no-explicit-any */
  let mockCleanbot: any;
  let mockCar: any;
  let mockMiele: any;
  let mockHomeConnect: any;
  let mockIndoorClimate: any;
  /* eslint-enable @typescript-eslint/no-explicit-any */

  afterEach(() => {
    vi.useRealTimers();
    delete process.env.MCP_AUTH_MODE;
    delete process.env.MCP_ISSUER_URL;
    delete process.env.MCP_RESOURCE_URL;
    delete process.env.MCP_ALLOWED_ORIGINS;
    delete process.env.MCP_API_KEYS_ENABLED;
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    process.env.BASIC_AUTH_PASSWORD = 'adminpassword';
    process.env.RHIZOME_PASSWORD = 'rhizomepassword';
    process.env.DEMO_PASSWORD = 'demopassword';
    process.env.mieleAppliances = 'Washer, Dryer';
    process.env.favouriteHomeKit = 'Light, Switch';
    process.env.favouriteScenes = 'Good Morning, Bedtime';
    process.env.MODERN_DOG_URL = 'https://moddogkitchener.portal.gingrapp.com/api/v1/reservations';

    // Setup mocks
    (fs.existsSync as vi.Mock).mockReturnValue(true);
    (fs.readFileSync as vi.Mock).mockReturnValue('{}');

    mockCleanbot = {
      cachedStatus: { batteryLevel: 100, rooms: [{ id: 2, name: 'Kitchen' }] },
      turnOn: vi.fn(),
      turnOff: vi.fn(),
      cleanRooms: vi.fn(),
    };
    (HomeAssistantRobot as unknown as vi.Mock).mockImplementation(function () { return mockCleanbot; });
    // Mock static methods
    /* eslint-disable @typescript-eslint/no-explicit-any */
    (HomeAssistantRobot as any).batteryLevelStatus = vi.fn().mockReturnValue(100);
    (HomeAssistantRobot as any).binStatus = vi.fn().mockReturnValue('OK');
    (HomeAssistantRobot as any).runningStatus = vi.fn().mockReturnValue(false);
    (HomeAssistantRobot as any).chargingStatus = vi.fn().mockReturnValue(false);
    (HomeAssistantRobot as any).dockingStatus = vi.fn().mockReturnValue(false);
    (HomeAssistantRobot as any).dockedStatus = vi.fn().mockReturnValue('Docked');
    (HomeAssistantRobot as any).batteryStatus = vi.fn().mockReturnValue('Normal');
    /* eslint-enable @typescript-eslint/no-explicit-any */

    mockCar = {
      status: {},
      odometer: 1000,
      setStatus: vi.fn().mockResolvedValue(undefined),
      start: vi.fn().mockResolvedValue('Started'),
      stop: vi.fn().mockResolvedValue('Stopped'),
      lock: vi.fn().mockResolvedValue('Locked'),
      unlock: vi.fn().mockResolvedValue('Unlocked'),
      resync: vi.fn(),
    };
    (Car as unknown as vi.Mock).mockImplementation(function () { return mockCar; });

    mockMiele = {
      getActivePrograms: vi.fn(),
      listenEvents: vi.fn(),
      washer: {},
      dryer: {},
    };
    (Miele as unknown as vi.Mock).mockImplementation(function () { return mockMiele; });

    mockHomeConnect = {
      getActiveProgram: vi.fn(),
      listenEvents: vi.fn(),
      dishwasher: {},
    };
    (HomeConnect as unknown as vi.Mock).mockImplementation(function () { return mockHomeConnect; });

    mockIndoorClimate = {
      cachedStatus: {
        timestamp: new Date(0),
        thermostat: null,
        sensors: [{
          entityId: 'sensor.bedroom_temperature',
          name: 'Bedroom',
          area: 'Primary Bedroom',
          temperature: 20.5,
          unit: '°C',
          available: true,
          occupied: true,
          isThermostat: false,
          lastUpdated: null,
        }],
        unit: '°C',
      },
      temperatureObjectIds: vi.fn().mockReturnValue(['bedroom_temperature']),
    };
    const resolveStatus = () => Promise.resolve(mockIndoorClimate.cachedStatus);
    mockIndoorClimate.setTemperature = vi.fn(resolveStatus);
    mockIndoorClimate.setHvacMode = vi.fn(resolveStatus);
    mockIndoorClimate.setPresetMode = vi.fn(resolveStatus);
    mockIndoorClimate.setFanMode = vi.fn(resolveStatus);
    mockIndoorClimate.resumeProgram = vi.fn(resolveStatus);
    (IndoorClimate as unknown as vi.Mock).mockImplementation(function () { return mockIndoorClimate; });

    app = await createServer();
  });

  it('should return 401 without auth', async () => {
    await request(app).get('/').expect(401);
  });

  it('requires auth for sensor placement insights', async () => {
    await request(app).get('/climate/placement-insights').expect(401);
  });

  it.each(['/mcp', '/MCP', '/mcp/'])('exposes canonical direct auth challenges through MCP CORS at %s', async (path) => {
    process.env.MCP_AUTH_MODE = 'oidc';
    process.env.MCP_ISSUER_URL = 'https://auth.example.com/application/o/fluxhaus-mcp/';
    process.env.MCP_RESOURCE_URL = 'https://haus.example.com/mcp';
    const res = await request(app).get(path)
      .set('Host', 'attacker.example').set('Origin', 'https://claude.ai').expect(401);
    expect(res.headers['www-authenticate']).toBe(
      'Bearer resource_metadata="https://haus.example.com/.well-known/oauth-protected-resource/mcp"',
    );
    expect(res.headers['access-control-allow-origin']).toBe('https://claude.ai');
    expect(res.headers['access-control-expose-headers']).toBe('WWW-Authenticate');
  });

  it.each(['/mcp', '/MCP', '/mcp/'])('keeps MCP preflight unauthenticated and rejects untrusted Origins at %s', async (path) => {
    process.env.MCP_ALLOWED_ORIGINS = 'https://claude.ai';
    // Recreate to pick up the explicit Origin allowlist.
    app = await createServer();
    await request(app).options(path).set('Origin', 'https://claude.ai')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'Authorization,MCP-Protocol-Version').expect(204);
    await request(app).options(path).set('Origin', 'https://attacker.example').expect(403);
    await request(app).get(path).set('Origin', 'https://attacker.example').expect(403);
  });

  it.each([
    ['get', '/mcp'], ['get', '/MCP'], ['get', '/mcp/'],
    ['delete', '/mcp'], ['delete', '/MCP'], ['delete', '/mcp/'],
  ])('preserves authenticated stateless %s %s responses with pre-auth CORS', async (method, path) => {
    (verifyMcpToken as vi.Mock).mockResolvedValueOnce({ sub: 'account-1' });
    const client = request(app);
    const call = method === 'get' ? client.get(path) : client.delete(path);
    const res = await call.set('Authorization', 'Bearer valid-mcp-token')
      .set('Origin', 'https://claude.ai').expect(405);
    expect(res.headers.allow).toBe('POST');
    expect(res.headers['access-control-allow-origin']).toBe('https://claude.ai');
    expect(res.headers['access-control-expose-headers']).toBe('WWW-Authenticate');
    expect(res.body.error.message).toBe('Method not allowed in stateless mode');
  });

  describe('MCP API keys', () => {
    const apiKey = `fhmcp_0123456789abcdef_${'b'.repeat(64)}`;
    const keyRecord = (scope: 'read' | 'full') => ({
      id: 'key-uuid', public_id: '0123456789abcdef', owner_sub: 'user-1', owner_issuer: null,
      owner_username: 'alice', scope,
    });

    async function listTools() {
      const res = await request(app).post('/mcp')
        .set('Authorization', `Bearer ${apiKey}`)
        .set('Accept', 'application/json, text/event-stream')
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
        .expect(200);
      const data = res.text.split('\n').find((line) => line.startsWith('data: '));
      return (JSON.parse(data!.slice(6)).result.tools as { name: string }[]).map((t) => t.name);
    }

    it('serves only read-allowlisted tools to a read key on /mcp', async () => {
      process.env.MCP_API_KEYS_ENABLED = 'true';
      (validateMcpApiKey as vi.Mock).mockResolvedValue(keyRecord('read'));
      const tools = await listTools();
      expect(tools.sort()).toEqual([...MCP_READ_TOOLS].sort());
      expect(verifyMcpToken).not.toHaveBeenCalled();
      expect(validateBearerToken).not.toHaveBeenCalled();
    });

    it('serves every tool to a full key on /mcp', async () => {
      process.env.MCP_API_KEYS_ENABLED = 'true';
      (validateMcpApiKey as vi.Mock).mockResolvedValue(keyRecord('full'));
      const tools = await listTools();
      expect(tools).toEqual(expect.arrayContaining(['unlock_car', 'influxdb_query']));
    });

    it('rejects keys on /mcp when disabled and on REST always', async () => {
      (validateMcpApiKey as vi.Mock).mockResolvedValue(keyRecord('full'));
      await request(app).post('/mcp').set('Authorization', `Bearer ${apiKey}`)
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).expect(401);
      process.env.MCP_API_KEYS_ENABLED = 'true';
      await request(app).get('/').set('Authorization', `Bearer ${apiKey}`).expect(401);
      await request(app).get('/mcp-keys').set('Authorization', `Bearer ${apiKey}`).expect(401);
      expect(validateMcpApiKey).not.toHaveBeenCalled();
      expect(validateBearerToken).not.toHaveBeenCalled();
    });
  });

  it.each([oidcAuthHeader, basicAuthHeader('demo', 'demopassword')])('forwards robot availability in API snapshots', async (authorization) => {
    mockCleanbot.cachedStatus.stateKnown = false;
    const unavailable = await request(app).get('/').set('Authorization', authorization).expect(200);
    expect(unavailable.body.cleanbot.stateKnown).toBe(false);
    mockCleanbot.cachedStatus.stateKnown = true;
    const recovered = await request(app).get('/').set('Authorization', authorization).expect(200);
    expect(recovered.body.cleanbot.stateKnown).toBe(true);
  });

  it('should return data for admin user', async () => {
    const response = await request(app)
      .get('/')
      .set('Authorization', oidcAuthHeader)
      .expect(200);

    expect(response.body).toHaveProperty('timestamp');
    expect(response.body).toHaveProperty('cleanbot');
    expect(response.body).toHaveProperty('car');
  });

  it('should serve the calendar settings page for authenticated users', async () => {
    const response = await request(app)
      .get('/calendar-settings')
      .set('Authorization', oidcAuthHeader)
      .expect(200);

    expect(response.headers['content-type']).toContain('text/html');
    expect(response.text).toContain('Calendar Settings');
  });

  it('should omit missing robot status keys', async () => {
    /* eslint-disable @typescript-eslint/no-explicit-any */
    (HomeAssistantRobot as any).batteryLevelStatus = vi.fn().mockReturnValue(undefined);
    /* eslint-enable @typescript-eslint/no-explicit-any */

    const response = await request(app)
      .get('/')
      .set('Authorization', oidcAuthHeader)
      .expect(200);

    expect(response.body.cleanbot).not.toHaveProperty('batteryLevel');
  });

  it('should return data for rhizome user', async () => {
    const response = await request(app)
      .get('/')
      .set('Authorization', basicAuthHeader('rhizome', 'rhizomepassword'))
      .expect(200);

    expect(response.body).toHaveProperty('rhizomeSchedule');
    expect(response.body).not.toHaveProperty('cleanbot');
  });

  it('should return data for demo user', async () => {
    const response = await request(app)
      .get('/')
      .set('Authorization', basicAuthHeader('demo', 'demopassword'))
      .expect(200);

    expect(response.body).toHaveProperty('cleanbot');
    expect(response.body).not.toHaveProperty('mieleClientId'); // Admin only
  });

  it('includes indoor climate for admin and demo users but not rhizome', async () => {
    const admin = await request(app).get('/').set('Authorization', oidcAuthHeader).expect(200);
    expect(admin.body.indoorClimate.sensors).toEqual([
      expect.objectContaining({ entityId: 'sensor.bedroom_temperature', name: 'Bedroom', temperature: 20.5 }),
    ]);
    const demo = await request(app)
      .get('/')
      .set('Authorization', basicAuthHeader('demo', 'demopassword'))
      .expect(200);
    expect(demo.body.indoorClimate).toEqual(admin.body.indoorClimate);
    const rhizome = await request(app)
      .get('/')
      .set('Authorization', basicAuthHeader('rhizome', 'rhizomepassword'))
      .expect(200);
    expect(rhizome.body).not.toHaveProperty('indoorClimate');
  });

  it('returns the full empty indoor climate shape before the first poll', async () => {
    const { default: RealIndoorClimate } = await vi.importActual<typeof import('../indoor-climate')>(
      '../indoor-climate',
    );
    let instance: InstanceType<typeof RealIndoorClimate> | undefined;
    (IndoorClimate as unknown as vi.Mock).mockImplementation(function (config) {
      // The mocked HA client never yields a discovery result, so no poll succeeds.
      instance = new RealIndoorClimate(config);
      return instance;
    });
    app = await createServer();
    const response = await request(app).get('/').set('Authorization', oidcAuthHeader).expect(200);
    instance?.stop();
    expect(response.body.indoorClimate).toEqual({
      timestamp: new Date(0).toISOString(), thermostat: null, sensors: [], unit: null,
    });
  });

  it('should turn on cleanbot', async () => {
    await request(app)
      .post('/turnOnCleanbot')
      .set('Authorization', oidcAuthHeader)
      .expect(200);
    expect(mockCleanbot.turnOn).toHaveBeenCalled();
  });

  it('should turn off cleanbot', async () => {
    await request(app)
      .post('/turnOffCleanbot')
      .set('Authorization', oidcAuthHeader)
      .expect(200);
    expect(mockCleanbot.turnOff).toHaveBeenCalled();
  });


  it('should clean a room by name', async () => {
    await request(app)
      .post('/cleanbot/rooms')
      .set('Authorization', oidcAuthHeader)
      .send({ rooms: ['Kitchen'] })
      .expect(200);
    expect(mockCleanbot.cleanRooms).toHaveBeenCalledWith([2], 1);
  });

  it('should reject unknown cleanbot rooms', async () => {
    await request(app)
      .post('/cleanbot/rooms')
      .set('Authorization', oidcAuthHeader)
      .send({ rooms: ['Garage'] })
      .expect(400);
    expect(mockCleanbot.cleanRooms).not.toHaveBeenCalled();
  });

  it('should reject cleanbot room repeats above three', async () => {
    await request(app)
      .post('/cleanbot/rooms')
      .set('Authorization', oidcAuthHeader)
      .send({ rooms: ['Kitchen'], repeats: 4 })
      .expect(400);
    expect(mockCleanbot.cleanRooms).not.toHaveBeenCalled();
  });

  it('should control the air purifier fan for admin', async () => {
    await request(app)
      .post('/airPurifierFan')
      .set('Authorization', oidcAuthHeader)
      .send({ on: true })
      .expect(200);
  });

  it('should reject air purifier fan control for non-admin', async () => {
    await request(app)
      .post('/airPurifierFan')
      .set('Authorization', basicAuthHeader('demo', 'demopassword'))
      .send({ on: true })
      .expect(403);
  });

  it('should validate air purifier speed input', async () => {
    await request(app)
      .post('/airPurifierSpeed')
      .set('Authorization', oidcAuthHeader)
      .send({})
      .expect(400);
  });

  it('should set the air purifier speed for admin', async () => {
    await request(app)
      .post('/airPurifierSpeed')
      .set('Authorization', oidcAuthHeader)
      .send({ percentage: 50 })
      .expect(200);
  });

  it('should reject air purifier fan control without an on flag', async () => {
    await request(app)
      .post('/airPurifierFan')
      .set('Authorization', oidcAuthHeader)
      .send({})
      .expect(400);
  });

  it('should validate the air purifier preset mode', async () => {
    await request(app)
      .post('/airPurifierPreset')
      .set('Authorization', oidcAuthHeader)
      .send({ mode: 'bad mode!' })
      .expect(400);
  });

  it('should reject an unsupported air purifier preset mode', async () => {
    await request(app)
      .post('/airPurifierPreset')
      .set('Authorization', oidcAuthHeader)
      .send({ mode: 'bogus' })
      .expect(400);
  });

  it('should reject air purifier light control without brightness or on flag', async () => {
    await request(app)
      .post('/airPurifierLight')
      .set('Authorization', oidcAuthHeader)
      .send({ brightness: null })
      .expect(400);
  });

  it('should control the air purifier light for admin', async () => {
    await request(app)
      .post('/airPurifierLight')
      .set('Authorization', oidcAuthHeader)
      .send({ on: true })
      .expect(200);
  });

  it.each([
    ['/thermostat/temperature', { temperature: '21.5' }, 'setTemperature', [{ temperature: 21.5 }]],
    ['/thermostat/temperature', { targetTempLow: 20, targetTempHigh: '24' }, 'setTemperature',
      [{ targetTempLow: 20, targetTempHigh: 24 }]],
    ['/thermostat/mode', { mode: 'heat_cool' }, 'setHvacMode', ['heat_cool']],
    ['/thermostat/preset', { preset: 'Work From Home' }, 'setPresetMode', ['Work From Home']],
    ['/thermostat/fan', { mode: 'on' }, 'setFanMode', ['on']],
    ['/thermostat/resume', {}, 'resumeProgram', [false]],
    ['/thermostat/resume', { resumeAll: true }, 'resumeProgram', [true]],
  ])('controls the thermostat via %s for admin and returns the status', async (route, body, method, args) => {
    const response = await request(app)
      .post(route)
      .set('Authorization', oidcAuthHeader)
      .send(body)
      .expect(200);
    expect(mockIndoorClimate[method]).toHaveBeenCalledWith(...args);
    expect(response.body).toEqual(JSON.parse(JSON.stringify(mockIndoorClimate.cachedStatus)));
  });

  it('rejects thermostat control for non-admin users', async () => {
    await request(app)
      .post('/thermostat/temperature')
      .set('Authorization', basicAuthHeader('demo', 'demopassword'))
      .send({ temperature: 21 })
      .expect(403);
    expect(mockIndoorClimate.setTemperature).not.toHaveBeenCalled();
  });

  it.each([
    ['/thermostat/temperature', {}],
    ['/thermostat/temperature', { temperature: 'warm' }],
    ['/thermostat/temperature', { temperature: 21, targetTempLow: 20 }],
    ['/thermostat/temperature', { targetTempLow: 20 }],
    ['/thermostat/mode', { mode: '' }],
    ['/thermostat/preset', {}],
    ['/thermostat/fan', { mode: 3 }],
    ['/thermostat/resume', { resumeAll: 'maybe' }],
  ])('rejects an invalid %s body with 400', async (route, body) => {
    await request(app)
      .post(route)
      .set('Authorization', oidcAuthHeader)
      .send(body)
      .expect(400);
    expect(mockIndoorClimate.setTemperature).not.toHaveBeenCalled();
    expect(mockIndoorClimate.setHvacMode).not.toHaveBeenCalled();
    expect(mockIndoorClimate.setPresetMode).not.toHaveBeenCalled();
    expect(mockIndoorClimate.setFanMode).not.toHaveBeenCalled();
    expect(mockIndoorClimate.resumeProgram).not.toHaveBeenCalled();
  });

  it.each([
    [400, 'Unsupported preset mode (supported: home, away)'],
    [409, 'No thermostat discovered'],
    [502, 'Thermostat change was sent but its new state could not be read'],
    [503, 'Could not read the thermostat state; no change was sent'],
  ] as const)('maps a %i thermostat control error to its status and message', async (status, message) => {
    mockIndoorClimate.setPresetMode.mockRejectedValueOnce(new ThermostatControlError(status, message));
    const response = await request(app)
      .post('/thermostat/preset')
      .set('Authorization', oidcAuthHeader)
      .send({ preset: 'vacation' })
      .expect(status);
    expect(response.text).toBe(message);
  });

  it('returns 502 when Home Assistant fails a thermostat control', async () => {
    mockIndoorClimate.setHvacMode.mockRejectedValueOnce(new Error('climate.set_hvac_mode timed out after 30000ms'));
    const response = await request(app)
      .post('/thermostat/mode')
      .set('Authorization', oidcAuthHeader)
      .send({ mode: 'heat' })
      .expect(502);
    expect(response.text).toBe('Thermostat control failed');
  });

  it('should handle deep clean', async () => {
    await request(app)
      .post('/turnOnDeepClean')
      .set('Authorization', oidcAuthHeader)
      .expect(200);

    expect(mockCleanbot.turnOn).toHaveBeenCalled();
  });

  it('should stop deep clean', async () => {
    await request(app)
      .post('/turnOffDeepClean')
      .set('Authorization', oidcAuthHeader)
      .expect(200);

    expect(mockCleanbot.turnOff).toHaveBeenCalled();
  });

  it('should start car', async () => {
    await request(app)
      .post('/startCar')
      .set('Authorization', oidcAuthHeader)
      .expect(200);
    expect(mockCar.start).toHaveBeenCalled();
  });

  it('should stop car', async () => {
    await request(app)
      .post('/stopCar')
      .set('Authorization', oidcAuthHeader)
      .expect(200);
    expect(mockCar.stop).toHaveBeenCalled();
  });

  it('should lock car', async () => {
    await request(app)
      .post('/lockCar')
      .set('Authorization', oidcAuthHeader)
      .expect(200);
    expect(mockCar.lock).toHaveBeenCalled();
  });

  it('should unlock car', async () => {
    await request(app)
      .post('/unlockCar')
      .set('Authorization', oidcAuthHeader)
      .expect(200);
    expect(mockCar.unlock).toHaveBeenCalled();
  });

  it('should resync car', async () => {
    await request(app)
      .post('/resyncCar')
      .set('Authorization', oidcAuthHeader)
      .expect(200);
    expect(mockCar.resync).toHaveBeenCalled();
  });

  it('should return health status unauthenticated', async () => {
    const response = await request(app)
      .get('/health')
      .expect(200);
    expect(response.body).toHaveProperty('status');
    expect(response.body).toHaveProperty('version');
    expect(response.body).toHaveProperty('services');
  });

  it('reports degraded health when the memory key scope upgrade failed', async () => {
    (getPool as vi.Mock).mockReturnValueOnce({ query: vi.fn().mockResolvedValue({ rows: [] }) });
    (getMcpKeyScopeMigrationStatus as vi.Mock).mockReturnValueOnce('failed');
    const response = await request(app).get('/health');
    expect(response.body.status).toBe('degraded');
    expect(response.body.services).toMatchObject({ postgres: 'up', mcp_memory_keys: 'down' });
  });

  it('should fetch schedule', async () => {
    (global.fetch as vi.Mock).mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({ schedule: [] }),
    });

    await fetchSchedule();

    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining('gingrapp.com'),
      expect.anything(),
    );

    // Wait for promise chain
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(fs.writeFileSync).toHaveBeenCalledWith(
      'cache/rhizome.json',
      expect.anything(),
    );
  });

  it('should fetch rhizome photos', async () => {
    (global.fetch as vi.Mock).mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue([{ download_url: 'http://photo.url' }]),
    });

    await fetchRhizomePhotos();

    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining('api.github.com'),
    );

    // Wait for promise chain
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(fs.writeFileSync).toHaveBeenCalledWith(
      'cache/rhizomePhotos.json',
      expect.anything(),
    );
  });

  describe('POST /voice', () => {
    const mockedTranscribeAudio = vi.mocked(transcribeAudio);
    const mockedSynthesizeSpeech = vi.mocked(synthesizeSpeech);
    const mockedExecuteAICommand = vi.mocked(executeAICommand);

    beforeEach(() => {
      mockedTranscribeAudio.mockResolvedValue('Turn on the lights');
      mockedSynthesizeSpeech.mockResolvedValue(Buffer.from('fake-audio'));
      mockedExecuteAICommand.mockResolvedValue('Lights are on.');
    });

    // Some tests below enable the memory path by giving getPool a live pool;
    // restore the default (no DB) afterwards so it never leaks into other tests.
    afterEach(() => {
      vi.mocked(getPool).mockReturnValue(null);
    });

    const enableMemoryPool = () => {
      vi.mocked(getPool).mockReturnValue({
        query: vi.fn().mockResolvedValue({ rows: [] }),
      } as never);
    };

    it('returns 403 for non-admin', async () => {
      await request(app)
        .post('/voice')
        .set('Authorization', basicAuthHeader('rhizome', 'rhizomepassword'))
        .send({ text: 'hello' })
        .expect(403);
    });

    it('returns 400 when neither audio nor text is provided', async () => {
      await request(app)
        .post('/voice')
        .set('Authorization', oidcAuthHeader)
        .send({})
        .expect(400);
    });

    it('processes text input and returns audio/mpeg', async () => {
      enableMemoryPool();
      const response = await request(app)
        .post('/voice')
        .set('Authorization', oidcAuthHeader)
        .send({ text: 'Turn on the lights' })
        .expect(200);

      expect(response.headers['content-type']).toMatch(/audio\/mpeg/);
      expect(mockedExecuteAICommand).toHaveBeenCalledWith(
        'Turn on the lights',
        expect.anything(),
        [],
        undefined,
        undefined,
        expect.stringContaining('long-term memory'),
        'test-user-123',
        // Hindsight is unconfigured in tests, so personal memory is never offered.
        { personalMemory: false },
      );
      expect(mockedSynthesizeSpeech).toHaveBeenCalledWith('Lights are on.');
      expect(response.headers['x-transcript']).toBe(encodeURIComponent('Turn on the lights'));
      expect(response.headers['x-response']).toBe(encodeURIComponent('Lights are on.'));
    });

    it('processes base64 audio input via STT then returns audio/mpeg', async () => {
      enableMemoryPool();
      const fakeAudio = Buffer.from('fake audio bytes').toString('base64');
      await request(app)
        .post('/voice')
        .set('Authorization', oidcAuthHeader)
        .send({ audio: fakeAudio, filename: 'recording.webm' })
        .expect(200);

      expect(mockedTranscribeAudio).toHaveBeenCalledWith(
        expect.any(Buffer),
        'recording.webm',
      );
      expect(mockedExecuteAICommand).toHaveBeenCalledWith(
        'Turn on the lights',
        expect.anything(),
        [],
        undefined,
        undefined,
        expect.stringContaining('long-term memory'),
        'test-user-123',
        // Hindsight is unconfigured in tests, so personal memory is never offered.
        { personalMemory: false },
      );
    });

    it('defaults filename to audio.webm when not provided', async () => {
      const fakeAudio = Buffer.from('fake').toString('base64');
      await request(app)
        .post('/voice')
        .set('Authorization', oidcAuthHeader)
        .send({ audio: fakeAudio })
        .expect(200);

      expect(mockedTranscribeAudio).toHaveBeenCalledWith(
        expect.any(Buffer),
        'audio.webm',
      );
    });

    it('returns 500 when STT throws', async () => {
      mockedTranscribeAudio.mockRejectedValue(new Error('STT failed'));
      const fakeAudio = Buffer.from('fake').toString('base64');
      const response = await request(app)
        .post('/voice')
        .set('Authorization', oidcAuthHeader)
        .send({ audio: fakeAudio })
        .expect(500);

      expect(response.body.error).toBe('STT failed');
    });

    it('returns 500 when TTS throws', async () => {
      mockedSynthesizeSpeech.mockRejectedValue(new Error('TTS failed'));
      const response = await request(app)
        .post('/voice')
        .set('Authorization', oidcAuthHeader)
        .send({ text: 'hello' })
        .expect(500);

      expect(response.body.error).toBe('TTS failed');
    });
  });

  describe('personal memory gating', () => {
    const ALLOWED = 'https://idp.example.test/application/o/fluxhaus/';
    const mockedExecuteAICommand = vi.mocked(executeAICommand);
    const mockedValidate = vi.mocked(validateBearerToken);
    const envKeys = ['HINDSIGHT_URL', 'HINDSIGHT_APP_KEY', 'HINDSIGHT_ALLOWED_ISSUERS', 'SESSION_SECRET'];

    beforeEach(async () => {
      process.env.HINDSIGHT_URL = 'http://hindsight.example.test';
      process.env.HINDSIGHT_APP_KEY = 'test-app-key';
      process.env.HINDSIGHT_ALLOWED_ISSUERS = ALLOWED;
      process.env.SESSION_SECRET = 'test-session-secret';
      mockedExecuteAICommand.mockResolvedValue('Lights are on.');
      // Earlier /voice tests leave STT/TTS rejecting; restore happy paths.
      vi.mocked(transcribeAudio).mockResolvedValue('Turn on the lights');
      vi.mocked(synthesizeSpeech).mockResolvedValue(Buffer.from('fake-audio'));
      vi.mocked(getPool).mockReturnValue({
        query: vi.fn().mockResolvedValue({ rows: [] }),
      } as never);
      app = await createServer();
    });

    afterEach(() => {
      envKeys.forEach((key) => { delete process.env[key]; });
      vi.mocked(getPool).mockReturnValue(null);
    });

    const userWith = (issuer?: string) => ({
      sub: 'test-user-123', email: 'admin@test.com', preferred_username: 'admin', issuer,
    });

    it.each([
      ['an allowed issuer', ALLOWED, true],
      ['a disallowed issuer', 'https://other.example.test/', false],
      ['no issuer', undefined, false],
    ])('/command offers personal memory only for %s', async (_label, issuer, expected) => {
      mockedValidate.mockResolvedValueOnce(userWith(issuer));
      await request(app)
        .post('/command')
        .set('Authorization', oidcAuthHeader)
        .send({ command: 'Turn on the lights' })
        .expect(200);
      expect(mockedExecuteAICommand).toHaveBeenCalledTimes(1);
      expect(mockedExecuteAICommand.mock.calls[0][7]).toEqual({ personalMemory: expected });
    });

    it.each([
      ['an allowed issuer', ALLOWED, true],
      ['a disallowed issuer', 'https://other.example.test/', false],
      ['no issuer', undefined, false],
    ])('/voice offers personal memory only for %s', async (_label, issuer, expected) => {
      mockedValidate.mockResolvedValueOnce(userWith(issuer));
      await request(app)
        .post('/voice')
        .set('Authorization', oidcAuthHeader)
        .send({ text: 'Turn on the lights' })
        .expect(200);
      expect(mockedExecuteAICommand).toHaveBeenCalledTimes(1);
      expect(mockedExecuteAICommand.mock.calls[0][7]).toEqual({ personalMemory: expected });
    });

    it('does not offer personal memory when the user turned it off', async () => {
      vi.mocked(getPool).mockReturnValue({
        query: vi.fn().mockResolvedValue({
          rows: [{ memory_enabled: true, personal_memory_enabled: false, default_calendar_id: null }],
        }),
      } as never);
      mockedValidate.mockResolvedValueOnce(userWith(ALLOWED));
      await request(app)
        .post('/command')
        .set('Authorization', oidcAuthHeader)
        .send({ command: 'Turn on the lights' })
        .expect(200);
      expect(mockedExecuteAICommand.mock.calls[0][7]).toEqual({ personalMemory: false });
    });
  });

  describe('memory-only MCP endpoint (/mcp/memory)', () => {
    const HINDSIGHT = 'http://hindsight.example.test';
    const RESOURCE = 'https://api.example.com/mcp';
    const MEMORY_RESOURCE = 'https://api.example.com/mcp/memory';
    const MEMORY_CHALLENGE = 'Bearer resource_metadata="https://api.example.com/.well-known/oauth-protected-resource/mcp/memory"';
    const apiKey = `fhmcp_0123456789abcdef_${'c'.repeat(64)}`;
    const envKeys = [
      'MCP_MEMORY_ISSUER_URL', 'MCP_MEMORY_RESOURCE_URL', 'HINDSIGHT_URL', 'HINDSIGHT_APP_KEY',
      'HINDSIGHT_ALLOWED_ISSUERS', 'SESSION_SECRET',
    ];
    let jwksServer: HttpServer;
    let origin: string;
    let mcpIssuer: string;
    let memoryIssuer: string;
    let keys: Awaited<ReturnType<typeof generateKeyPair>>;
    let hindsightCalls: { url: string; subject: string | null; body: string }[];
    let prefRows: Record<string, unknown>[];
    let hindsightStatus: number;
    let recallResults: { text: string; type: string }[];

    beforeAll(async () => {
      keys = await generateKeyPair('RS256');
      const jwk = { ...await exportJWK(keys.publicKey), kid: 'k1', alg: 'RS256', use: 'sig' };
      jwksServer = createHttpServer((req, res) => {
        res.setHeader('Content-Type', 'application/json');
        const suffix = '.well-known/openid-configuration';
        if (req.url?.endsWith(suffix)) {
          const issuer = `${origin}${req.url.slice(0, -suffix.length)}`;
          res.end(JSON.stringify({ issuer, jwks_uri: `${origin}/jwks` }));
        } else {
          res.end(JSON.stringify({ keys: [jwk] }));
        }
      });
      await new Promise<void>((resolve) => { jwksServer.listen(0, '127.0.0.1', resolve); });
      origin = `http://127.0.0.1:${(jwksServer.address() as AddressInfo).port}`;
      mcpIssuer = `${origin}/application/o/fluxhaus-mcp-oidc/`;
      memoryIssuer = `${origin}/application/o/fluxhaus-memory-oidc/`;
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => { jwksServer.close(() => resolve()); });
    });

    beforeEach(async () => {
      process.env.MCP_AUTH_MODE = 'oidc';
      process.env.MCP_ISSUER_URL = mcpIssuer;
      process.env.MCP_RESOURCE_URL = RESOURCE;
      process.env.MCP_MEMORY_ISSUER_URL = memoryIssuer;
      process.env.MCP_MEMORY_RESOURCE_URL = MEMORY_RESOURCE;
      process.env.HINDSIGHT_URL = HINDSIGHT;
      process.env.HINDSIGHT_APP_KEY = 'test-app-key';
      process.env.HINDSIGHT_ALLOWED_ISSUERS = `${memoryIssuer},https://idp.example.test/`;
      process.env.SESSION_SECRET = 'test-session-secret-strong';
      hindsightCalls = [];
      prefRows = [];
      hindsightStatus = 200;
      recallResults = [{ text: 'Prefers oolong tea', type: 'world' }];
      const actual = await vi.importActual<typeof import('../mcp-auth')>('../mcp-auth');
      vi.mocked(verifyMcpToken).mockImplementation(actual.verifyMcpToken);
      vi.mocked(getPool).mockReturnValue({
        query: vi.fn(async (sql: string) => ({ rows: sql.includes('user_preferences') ? prefRows : [] })),
      } as never);
      vi.mocked(global.fetch).mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        const requestOrigin = new URL(url).origin;
        if (requestOrigin === origin) return realFetch(input, init);
        if (requestOrigin === new URL(HINDSIGHT).origin) {
          const headers = new Headers(init?.headers);
          hindsightCalls.push({ url, subject: headers.get('X-Hindsight-Subject'), body: String(init?.body) });
          const body = url.endsWith('/recall') ? { results: recallResults } : {};
          return new Response(JSON.stringify(body), {
            status: hindsightStatus, headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('{}', { status: 200 });
      });
      app = await createServer();
    });

    afterEach(() => {
      envKeys.forEach((key) => { delete process.env[key]; });
      vi.mocked(verifyMcpToken).mockReset().mockResolvedValue(null);
      vi.mocked(getPool).mockReturnValue(null);
      vi.mocked(global.fetch).mockImplementation(() => Promise.resolve({ json: () => Promise.resolve({}) }) as never);
    });

    const sign = (claims: Record<string, unknown>) => new SignJWT({
      iss: memoryIssuer, aud: MEMORY_RESOURCE, sub: 'account-1', scope: 'openid fluxhaus:memory offline_access',
      exp: Math.floor(Date.now() / 1000) + 300, ...claims,
    }).setProtectedHeader({ alg: 'RS256', kid: 'k1' }).sign(keys.privateKey);
    const memoryToken = () => sign({});
    const mcpToken = () => sign({ iss: mcpIssuer, aud: RESOURCE, scope: 'openid fluxhaus:mcp' });

    function rpc(path: string, authorization: string, method: string, params: Record<string, unknown> = {}) {
      return request(app).post(path)
        .set('Authorization', authorization)
        .set('Accept', 'application/json, text/event-stream')
        .send({ jsonrpc: '2.0', id: 1, method, params });
    }

    function parse(res: request.Response) {
      const data = res.text.split('\n').find((line) => line.startsWith('data: '));
      return JSON.parse(data!.slice(6));
    }

    async function callTool(authorization: string, name: string, args: Record<string, unknown>) {
      return parse(await rpc('/mcp/memory', authorization, 'tools/call', { name, arguments: args }).expect(200));
    }

    it('lists only the two personal memory tools and refuses every other tool', async () => {
      const auth = `Bearer ${await memoryToken()}`;
      const list = parse(await rpc('/mcp/memory', auth, 'tools/list').expect(200));
      expect(list.result.tools.map((t: { name: string }) => t.name).sort())
        .toEqual(['recall_personal_memory', 'save_personal_memory']);
      for (const name of ['unlock_car', 'list_entities', 'save_memory', 'influxdb_query']) {
        // eslint-disable-next-line no-await-in-loop
        const out = await callTool(auth, name, {});
        expect(out.error ?? out.result.isError).toBeTruthy();
      }
      expect(mockCar.unlock).not.toHaveBeenCalled();
      const resources = parse(await rpc('/mcp/memory', auth, 'resources/list').expect(200));
      expect(resources.error).toBeDefined();
      expect(hindsightCalls).toEqual([]);
    });

    it('recalls and saves using only the token subject, ignoring forged args, headers and query', async () => {
      const auth = `Bearer ${await memoryToken()}`;
      const recall = parse(await request(app).post('/mcp/memory?sub=victim&bank=victim')
        .set('Authorization', auth).set('X-Hindsight-Subject', 'victim').set('X-User-Sub', 'victim')
        .set('Accept', 'application/json, text/event-stream')
        .send({
          jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'recall_personal_memory', arguments: { query: 'tea', subject: 'victim', bank: 'victim', userSub: 'victim' } },
        })
        .expect(200));
      expect(recall.result.isError).toBeFalsy();
      expect(recall.result.content[0].text).toContain('<personal_memory_data>');
      expect(recall.result.content[0].text).toContain('Prefers oolong tea');
      const save = await callTool(auth, 'save_personal_memory', { content: 'Likes hiking', subject: 'victim' });
      expect(save.result.content[0].text).toBe('Saved to personal memory.');
      expect(hindsightCalls.length).toBeGreaterThanOrEqual(2);
      expect(new Set(hindsightCalls.map((c) => c.subject))).toEqual(new Set(['account-1']));
      expect(hindsightCalls.map((c) => c.url).join()).not.toContain('victim');
    });

    it('marks successful saves and empty recalls as success', async () => {
      const auth = `Bearer ${await memoryToken()}`;
      const save = await callTool(auth, 'save_personal_memory', { content: 'Likes hiking' });
      expect(save.result.isError).toBeFalsy();
      expect(save.result.content[0].text).toBe('Saved to personal memory.');
      recallResults = [];
      const recall = await callTool(auth, 'recall_personal_memory', { query: 'nothing here' });
      expect(recall.result.isError).toBeFalsy();
      expect(recall.result.content[0].text).not.toContain('<personal_memory_data>');
    });

    it.each([
      ['over-long', 'x'.repeat(1001), /at most 1000/],
      ['sensitive', 'My password is hunter2', /never contain credentials/],
    ])('marks a refused %s save as an MCP error without calling Hindsight', async (_l, content, message) => {
      const out = await callTool(`Bearer ${await memoryToken()}`, 'save_personal_memory', { content });
      expect(out.result.isError).toBe(true);
      expect(out.result.content[0].text).toMatch(message);
      expect(hindsightCalls).toEqual([]);
    });

    it('marks Hindsight backend failures as MCP errors', async () => {
      hindsightStatus = 500;
      const auth = `Bearer ${await memoryToken()}`;
      for (const [name, args] of [
        ['save_personal_memory', { content: 'Likes hiking' }], ['recall_personal_memory', { query: 'tea' }],
      ] as const) {
        // eslint-disable-next-line no-await-in-loop
        const out = await callTool(auth, name, args);
        expect(out.result.isError).toBe(true);
        expect(out.result.content[0].text).toMatch(/^Personal memory is unavailable right now/);
      }
      expect(hindsightCalls.length).toBeGreaterThan(0);
    });

    it('keeps two users isolated by token subject', async () => {
      await callTool(`Bearer ${await sign({ sub: 'alice' })}`, 'recall_personal_memory', { query: 'a' });
      await callTool(`Bearer ${await sign({ sub: 'bob' })}`, 'recall_personal_memory', { query: 'b' });
      expect(hindsightCalls.map((c) => c.subject)).toEqual(['alice', 'bob']);
    });

    it('rejects memory tokens on /mcp and REST routes', async () => {
      const auth = `Bearer ${await memoryToken()}`;
      const res = await rpc('/mcp', auth, 'tools/list').expect(401);
      expect(res.headers['www-authenticate']).toBe(
        'Bearer resource_metadata="https://api.example.com/.well-known/oauth-protected-resource/mcp"',
      );
      await request(app).get('/').set('Authorization', auth).expect(401);
      await request(app).get('/mcp-keys').set('Authorization', auth).expect(401);
      expect(validateBearerToken).not.toHaveBeenCalled();
    });

    it('rejects fluxhaus:mcp tokens on /mcp/memory while they keep working on /mcp', async () => {
      const auth = `Bearer ${await mcpToken()}`;
      const res = await rpc('/mcp/memory', auth, 'tools/list').expect(401);
      expect(res.headers['www-authenticate']).toBe(MEMORY_CHALLENGE);
      await rpc('/mcp', auth, 'tools/list').expect(200);
    });

    it.each([
      ['wrong audience', { aud: RESOURCE }],
      ['wrong issuer', { iss: mcpIssuer }],
    ])('rejects a token with the %s with the memory challenge', async (_label, claims) => {
      const res = await rpc('/mcp/memory', `Bearer ${await sign(claims)}`, 'tools/list')
        .set('Host', 'attacker.example').set('X-Forwarded-Host', 'attacker.example').expect(401);
      expect(res.headers['www-authenticate']).toBe(MEMORY_CHALLENGE);
    });

    it('returns insufficient_scope for a memory-audience token without fluxhaus:memory', async () => {
      const res = await rpc('/mcp/memory', `Bearer ${await sign({ scope: 'openid fluxhaus:mcp' })}`, 'tools/list')
        .expect(403);
      expect(res.headers['www-authenticate']).toBe(
        `${MEMORY_CHALLENGE}, error="insufficient_scope", scope="fluxhaus:memory"`,
      );
    });

    it.each(['/mcp/memory/', '/MCP/Memory', '/Mcp/MEMORY/'])(
      'challenges unauthenticated POST %s with the memory resource metadata (not CSRF 403)', async (path) => {
        const res = await request(app).post(path).send({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).expect(401);
        expect(res.headers['www-authenticate']).toBe(MEMORY_CHALLENGE);
      },
    );

    it.each(['/mcp/memory/other', '/mcp/memoryx'])('keeps CSRF protection on nearby path %s', async (path) => {
      const res = await request(app).post(path).send({}).expect(403);
      expect(res.body).toEqual({ message: 'Invalid or missing CSRF token' });
    });

    it('requires credentials (CSRF-exempt) and rejects Basic auth', async () => {
      const res = await request(app).post('/mcp/memory').send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
        .expect(401);
      expect(res.headers['www-authenticate']).toBe(MEMORY_CHALLENGE);
      await request(app).post('/mcp/memory').set('Authorization', basicAuthHeader('admin', 'adminpassword'))
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).expect(401);
      await request(app).post('/mcp/memory').set('Authorization', oidcAuthHeader)
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).expect(401);
      expect(validateBearerToken).not.toHaveBeenCalled();
    });

    it.each([
      ['personal memory is turned off', () => { prefRows = [{ personal_memory_enabled: false }]; }],
      ['the issuer is not allowed', () => { process.env.HINDSIGHT_ALLOWED_ISSUERS = 'https://other.example/'; }],
      ['SESSION_SECRET is a public default', () => { process.env.SESSION_SECRET = 'fluxhaus-dev-secret'; }],
    ])('refuses without calling Hindsight when %s', async (_label, setup) => {
      setup();
      app = await createServer();
      const auth = `Bearer ${await memoryToken()}`;
      for (const [name, args] of [
        ['recall_personal_memory', { query: 'tea' }], ['save_personal_memory', { content: 'Likes tea' }],
      ] as const) {
        // eslint-disable-next-line no-await-in-loop
        const out = await callTool(auth, name, args);
        expect(out.result.isError).toBe(true);
        expect(out.result.content[0].text).toBe('Personal memory is not available for this request.');
      }
      expect(hindsightCalls).toEqual([]);
    });

    describe('memory API keys', () => {
      const keyRecord = (scope: string) => ({
        id: 'key-uuid', public_id: '0123456789abcdef', owner_sub: 'key-owner', owner_issuer: 'https://idp.example.test',
        owner_username: 'alice', scope,
      });

      beforeEach(() => {
        process.env.MCP_API_KEYS_ENABLED = 'true';
      });

      it('fails OAuth closed (503) without memory config while memory keys still work', async () => {
        delete process.env.MCP_MEMORY_ISSUER_URL;
        await rpc('/mcp/memory', `Bearer ${await memoryToken()}`, 'tools/list').expect(503);
        await request(app).get('/.well-known/oauth-protected-resource/mcp/memory').expect(503);
        vi.mocked(validateMcpApiKey).mockResolvedValue(keyRecord('memory') as never);
        const out = await callTool(`Bearer ${apiKey}`, 'recall_personal_memory', { query: 'tea', subject: 'victim' });
        expect(out.result.content[0].text).toContain('Prefers oolong tea');
        expect(hindsightCalls.map((c) => c.subject)).toEqual(['key-owner']);
      });

      it.each(['read', 'full'])('refuses %s keys on /mcp/memory', async (scope) => {
        vi.mocked(validateMcpApiKey).mockResolvedValue(keyRecord(scope) as never);
        await rpc('/mcp/memory', `Bearer ${apiKey}`, 'tools/list').expect(403);
      });

      it('refuses memory keys on /mcp and REST routes', async () => {
        vi.mocked(validateMcpApiKey).mockResolvedValue(keyRecord('memory') as never);
        await rpc('/mcp', `Bearer ${apiKey}`, 'tools/list').expect(403);
        await request(app).get('/').set('Authorization', `Bearer ${apiKey}`).expect(401);
        await request(app).get('/mcp-keys').set('Authorization', `Bearer ${apiKey}`).expect(401);
      });
    });

    it('publishes memory protected-resource metadata without changing /mcp metadata', async () => {
      const memory = await request(app).get('/.well-known/oauth-protected-resource/mcp/memory')
        .set('Host', 'attacker.example').expect(200);
      expect(memory.body).toEqual({
        resource: MEMORY_RESOURCE,
        authorization_servers: [memoryIssuer],
        bearer_methods_supported: ['header'],
        scopes_supported: ['fluxhaus:memory'],
      });
      const mcp = await request(app).get('/.well-known/oauth-protected-resource/mcp').expect(200);
      expect(mcp.body).toEqual({
        resource: RESOURCE,
        authorization_servers: [mcpIssuer],
        bearer_methods_supported: ['header'],
        scopes_supported: ['fluxhaus:mcp'],
      });
    });

    it.each(['get', 'delete'])('answers authenticated %s /mcp/memory with 405 (stateless)', async (method) => {
      const auth = `Bearer ${await memoryToken()}`;
      const call = method === 'get' ? request(app).get('/mcp/memory') : request(app).delete('/mcp/memory');
      const res = await call.set('Authorization', auth).set('Origin', 'https://claude.ai').expect(405);
      expect(res.headers.allow).toBe('POST');
      expect(res.headers['access-control-allow-origin']).toBe('https://claude.ai');
    });

    it('applies the MCP Origin allow-list to /mcp/memory', async () => {
      process.env.MCP_ALLOWED_ORIGINS = 'https://claude.ai';
      app = await createServer();
      await request(app).options('/mcp/memory').set('Origin', 'https://claude.ai')
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'Authorization,MCP-Protocol-Version').expect(204);
      await request(app).options('/mcp/memory').set('Origin', 'https://attacker.example').expect(403);
      await rpc('/mcp/memory', `Bearer ${await memoryToken()}`, 'tools/list')
        .set('Origin', 'https://attacker.example').expect(403);
    });
  });
});
