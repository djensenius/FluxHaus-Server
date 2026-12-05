import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import express, { Express } from 'express';
import cookieParser from 'cookie-parser';
import session from 'express-session';
import connectPgSimple from 'connect-pg-simple';
import rateLimit from 'express-rate-limit';
import nocache from 'nocache';
import cors, { CorsOptions } from 'cors';
// eslint-disable-next-line import/extensions
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import notFoundHandler from './middleware/not-found.middleware';
import { authMiddleware, requireOidcForMutations, requireRole } from './middleware/auth.middleware';
import auditMiddleware from './middleware/audit.middleware';
import { csrfMiddleware, issueCsrfToken } from './middleware/csrf.middleware';
import { createAuthRouter, getOidcIssuer, initOidc } from './middleware/oidc.middleware';
import createMcpOAuthRouter from './routes/mcp-oauth.routes';
import createClimatePlacementRouter from './routes/climate-placement.routes';
import { ClimatePlacementService } from './climate-placement-service';
import createCarAnalyticsRouter from './routes/car-analytics.routes';
import {
  closePool, getMcpKeyScopeMigrationStatus, getPool, initDatabase, initPool,
} from './db';
import { closeClient as closeInflux, flushWrites, initInflux } from './influx';
import HomeAssistantRobot from './homeassistant-robot';
import { HomeAssistantClient } from './homeassistant-client';
import Car, { CarConfig, CarStartOptions } from './car';
import HomeAssistantMiele from './homeassistant-miele';
import HomeAssistantDishwasher from './homeassistant-dishwasher';
import { createMetricsRouter } from './metrics';
import Blueair from './blueair';
import IndoorClimate, { ThermostatControlError, ThermostatControlResult } from './indoor-climate';
import AirQuality from './air-quality';
import adminRouter from './routes/admin.routes';
import pushRouter from './routes/push.routes';
import liveActivityTestRouter from './routes/live-activity-test.routes';
import alertsRouter from './routes/alerts.routes';
import radarRouter from './routes/radar.routes';
import createRoutinesRouter from './routes/routines.routes';
import createWebhooksRouter from './routes/webhooks.routes';
import preferencesRouter from './routes/preferences.routes';
import mcpKeysRouter from './routes/mcp-keys.routes';
import calendarSourcesRouter from './routes/calendar-sources.routes';
import createCalendarSettingsRouter from './routes/calendar-settings.routes';
import memoryRouter from './routes/memory.routes';
import conversationSearchRouter from './routes/conversation-search.routes';
import gt3Router from './routes/gt3.routes';
import gt3PublicRouter from './routes/gt3-public.routes';
import createMcpServer from './mcp-server';
import createMcpMemoryServer, { mcpMemoryIdentity } from './mcp-memory-server';
import { mcpAccessForUser } from './mcp-access';
import { ConversationMessage, ProgressCallback, executeAICommand } from './ai-command';
import { loadAndScheduleAll } from './scheduler';
import { setAlertCallback, startMonitor } from './alert-monitor';
import transcribeAudio from './stt';
import synthesizeSpeech from './tts';
import { decrypt, encrypt } from './encryption';
import { getUserPreferences } from './user-preferences';
import { isPersonalMemoryEligible } from './personal-memory';
import { buildMemoryPrompt } from './memory';
import logger from './logger';
import { PlexClient } from './clients/plex';
import { OverseerrClient } from './clients/overseerr';
import { TautulliClient } from './clients/tautulli';
import { GrafanaClient } from './clients/grafana';
import { InfluxDBClient } from './clients/influxdb';
import { PortainerClient } from './clients/portainer';
import { PrometheusClient } from './clients/prometheus';
import { KomgaClient } from './clients/komga';
import { BookloreClient } from './clients/booklore';
import { AudiobookshelfClient } from './clients/audiobookshelf';
import { RommClient } from './clients/romm';
import { ImmichClient } from './clients/immich';
import { UniFiClient } from './clients/unifi';
import { ForgejoClient } from './clients/forgejo';
import { PiHoleClient } from './clients/pihole';
import { KagiClient } from './clients/kagi';
import { HindsightClient, parseAllowedIssuers, parseHindsightTimeout } from './clients/hindsight';
import { closeApns, initApns } from './apns';
import { ensureAllChannels } from './apns-channels';
import { onDishwasherStatusChange, onMieleStatusChange, onRobotStatusChange } from './live-activity-hooks';
import { createCalendarService } from './calendar';
import { CarAnalyticsService } from './car-analytics';

const serverLogger = logger.child({ subsystem: 'server' });

// Parses a request "on" flag. Returns true/false for recognized values and
// null for a missing or unrecognized value so callers can reject it with 400.
function parseOnFlag(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (value === 1) return true;
    if (value === 0) return false;
    return null;
  }
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (['true', '1', 'on', 'yes'].includes(v)) return true;
    if (['false', '0', 'off', 'no'].includes(v)) return false;
  }
  return null;
}

// Parses a numeric request field (a number or numeric string). Returns
// undefined when the field is absent and null when it isn't a finite number.
function parseNumberField(value: unknown): number | null | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

const port = process.env.PORT || 8888;

function configuredMcpOrigins(): string[] {
  return (process.env.MCP_ALLOWED_ORIGINS || process.env.CORS_ORIGINS
    || 'http://localhost:8080,https://haus.fluxhaus.io,https://claude.ai,https://github.com,https://github.dev,https://vscode.dev')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

function isAllowedMcpOrigin(origin: string | undefined, allowedOrigins: string[]): boolean {
  // Non-browser MCP clients generally omit Origin; allow them and rely on Bearer auth.
  if (!origin) return true;
  return allowedOrigins.includes(origin);
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { version } = require('../package.json');

export async function createServer(): Promise<Express> {
  const app: Express = express();

  // Trust reverse proxy (needed for secure cookies behind SSL termination)
  app.set('trust proxy', 1);

  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 10000,
    limit: 10000,
    standardHeaders: true,
    legacyHeaders: false,
  });

  const sessionSecret = process.env.SESSION_SECRET || 'fluxhaus-dev-secret';

  app.use(
    limiter,
    nocache(),
    cookieParser(sessionSecret),
    express.json({ limit: '10mb' }),
    express.urlencoded({ extended: true }),
  );
  app.use((
    err: Error & { type?: string; status?: number },
    _req: express.Request,
    res: express.Response,
    next: express.NextFunction,
  ) => {
    if (err.type === 'entity.too.large' || err.status === 413) {
      res.status(413).json({ error: 'Request body too large' });
      return;
    }
    next(err);
  });

  // PG-backed session store (for server-side session tracking/revocation)
  const PgStore = connectPgSimple(session);
  const pool = getPool();
  const sessionConfig: session.SessionOptions = {
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      secure: process.env.NODE_ENV === 'production',
      httpOnly: true,
      maxAge: 365 * 24 * 60 * 60 * 1000, // 1 year
      sameSite: 'lax',
    },
  };
  if (pool) {
    sessionConfig.store = new PgStore({ pool, createTableIfMissing: true });
  }
  app.use(session(sessionConfig));
  app.use(csrfMiddleware);

  const allowedOrigins = (
    process.env.CORS_ORIGINS || 'http://localhost:8080,https://haus.fluxhaus.io'
  ).split(',').map((o) => o.trim());

  const corsOptions: CorsOptions = {
    allowedHeaders: ['Authorization', 'Content-Type', 'X-CSRF-Token'],
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      if (allowedOrigins.indexOf(origin) === -1) {
        const msg = 'The CORS policy for this site does not '
                    + 'allow access from the specified Origin.';
        return callback(new Error(msg), false);
      }
      return callback(null, true);
    },
  };

  // Health check — unauthenticated, before auth middleware
  app.get('/health', async (_req, res) => {
    const services: Record<string, string> = {};
    let overallStatus: 'healthy' | 'degraded' | 'unhealthy' = 'healthy';

    const dbPool = getPool();
    if (dbPool) {
      try {
        const timeoutP = new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error('timeout')), 3000);
        });
        await Promise.race([dbPool.query('SELECT 1'), timeoutP]);
        services.postgres = 'up';
      } catch {
        services.postgres = 'down';
        overallStatus = 'unhealthy';
      }
      // Memory-scoped MCP API keys need the widened scope constraint.
      const memoryKeys = getMcpKeyScopeMigrationStatus();
      if (memoryKeys === 'failed') {
        services.mcp_memory_keys = 'down';
        if (overallStatus === 'healthy') overallStatus = 'degraded';
      } else if (memoryKeys === 'ready') {
        services.mcp_memory_keys = 'up';
      }
    } else {
      services.postgres = 'not_configured';
    }

    if (process.env.INFLUXDB_URL) {
      try {
        const controller = new AbortController();
        const to = setTimeout(() => controller.abort(), 3000);
        const resp = await fetch(`${process.env.INFLUXDB_URL}/health`, { signal: controller.signal });
        clearTimeout(to);
        services.influxdb = resp.ok ? 'up' : 'down';
        if (!resp.ok && overallStatus === 'healthy') overallStatus = 'degraded';
      } catch {
        services.influxdb = 'down';
        if (overallStatus === 'healthy') overallStatus = 'degraded';
      }
    } else {
      services.influxdb = 'not_configured';
    }

    if (process.env.OIDC_ISSUER_URL) {
      services.oidc = getOidcIssuer() ? 'up' : 'down';
      if (!getOidcIssuer() && overallStatus === 'healthy') overallStatus = 'degraded';
    } else {
      services.oidc = 'not_configured';
    }

    res.status(overallStatus === 'unhealthy' ? 503 : 200).json({
      status: overallStatus,
      version,
      timestamp: new Date().toISOString(),
      services,
    });
  });

  // Serve static files (HTML/JS/CSS dashboards) — no auth required
  app.use('/gt3', express.static(path.join(__dirname, 'public', 'gt3')));

  // Public GT3 share endpoints (no auth) — must be mounted before authMiddleware
  app.use('/gt3', gt3PublicRouter);

  // OIDC auth routes (login, callback, logout) — unauthenticated
  app.use(createAuthRouter());

  // MCP OAuth proxy routes (authorize, token, metadata) — unauthenticated
  app.use(createMcpOAuthRouter());

  // Apply MCP CORS before authentication so browser clients can read challenges.
  const mcpAllowedOrigins = configuredMcpOrigins();
  const mcpCors = cors({
    allowedHeaders: [
      'Accept',
      'Authorization',
      'Content-Type',
      'MCP-Protocol-Version',
      'Mcp-Method',
      'Mcp-Name',
    ],
    exposedHeaders: ['WWW-Authenticate'],
    origin: (origin, callback) => {
      if (isAllowedMcpOrigin(origin, mcpAllowedOrigins)) return callback(null, true);
      return callback(new Error('Origin not allowed for MCP'), false);
    },
  });
  const rejectInvalidMcpOrigin = (req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!isAllowedMcpOrigin(req.headers.origin, mcpAllowedOrigins)) {
      res.status(403).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Origin not allowed for MCP' },
        id: null,
      });
      return;
    }
    next();
  };
  app.use(/^\/mcp(?:\/memory)?\/?$/i, rejectInvalidMcpOrigin, mcpCors);

  // Auth middleware
  app.use(authMiddleware);
  app.use(requireOidcForMutations(['/webhooks/trigger']));
  app.use(auditMiddleware);

  // CSRF token endpoint — returns (or lazily generates) the per-session CSRF
  // token for cookie-authenticated browser clients. API clients using the
  // Authorization header do not need this.
  app.get('/auth/csrf-token', (req, res) => {
    res.json({ csrfToken: issueCsrfToken(req, res) });
  });

  const homeAssistantClient = new HomeAssistantClient({
    url: (process.env.HOMEASSISTANT_URL || 'http://homeassistant.local:8123').trim(),
    token: (process.env.HOMEASSISTANT_TOKEN || '').trim(),
  });

  serverLogger.info('Using Home Assistant for robots');
  const cleanbot = new HomeAssistantRobot({
    name: 'Cleanbot',
    entityId: (process.env.CLEANBOT_ENTITY_ID || 'vacuum.v70_ultra_complete').trim(),
    batteryEntityId: (process.env.CLEANBOT_BATTERY_ENTITY_ID || 'sensor.v70_ultra_complete_battery_level').trim(),
    client: homeAssistantClient,
  });
  cleanbot.onStatusChange = (name, status) => {
    onRobotStatusChange(name, status).catch(() => {});
  };

  const carConfig: CarConfig = {
    client: homeAssistantClient,
    entityPrefix: process.env.CAR_ENTITY_PREFIX || 'kia',
    energyEntityId: process.env.CAR_ENERGY_ENTITY_ID?.trim(),
    energyUnit: process.env.CAR_ENERGY_UNIT?.trim(),
  };

  const car = new Car(carConfig);
  await car.setStatus();
  const cameraURL = process.env.CAMERA_URL || '';
  const romperURL = process.env.CAMERA_ROMPER_URL || '';
  const gymURL = process.env.CAMERA_GYM_URL || '';
  const mieleClient = new HomeAssistantMiele({
    client: homeAssistantClient,
    pollInterval: 10_000,
  });
  mieleClient.onStatusChange = (deviceType, device) => {
    onMieleStatusChange(deviceType, device).catch(() => {});
  };

  const dishwasher = new HomeAssistantDishwasher({
    client: homeAssistantClient,
    pollInterval: 10_000,
  });
  dishwasher.onStatusChange = (dw) => {
    onDishwasherStatusChange(dw).catch(() => {});
  };

  const blueair = new Blueair({
    client: homeAssistantClient,
    fanEntityId: process.env.BLUEAIR_FAN_ENTITY_ID?.trim() || 'fan.blue_pure_fan',
    lightEntityId: process.env.BLUEAIR_LIGHT_ENTITY_ID?.trim() || 'light.blue_pure_led_light',
    pm25EntityId: process.env.BLUEAIR_PM25_ENTITY_ID?.trim() || 'sensor.blue_pure_pm_2_5',
    filterEntityId: process.env.BLUEAIR_FILTER_ENTITY_ID?.trim() || 'sensor.blue_pure_filter_life',
    onlineEntityId: process.env.BLUEAIR_ONLINE_ENTITY_ID?.trim() || 'binary_sensor.blue_pure_online',
  });

  const indoorClimate = new IndoorClimate({
    client: homeAssistantClient,
    integration: process.env.INDOOR_CLIMATE_INTEGRATION?.trim() || 'ecobee',
  });

  setInterval(() => {
    fs.writeFileSync(
      'cache/dishwasher.json',
      JSON.stringify(dishwasher.dishwasher),
    );
  }, 1000 * 60 * 60);

  // External service clients (optional — tools degrade gracefully when unconfigured)
  const plex = new PlexClient({
    url: (process.env.PLEX_URL || '').trim(),
    token: (process.env.PLEX_TOKEN || '').trim(),
  });
  const overseerr = new OverseerrClient({
    url: (process.env.OVERSEERR_URL || '').trim(),
    apiKey: (process.env.OVERSEERR_API_KEY || '').trim(),
  });
  const tautulli = new TautulliClient({
    url: (process.env.TAUTULLI_URL || '').trim(),
    apiKey: (process.env.TAUTULLI_API_KEY || '').trim(),
  });
  const grafana = new GrafanaClient({
    url: (process.env.GRAFANA_URL || '').trim(),
    user: (process.env.GRAFANA_USER || '').trim(),
    password: (process.env.GRAFANA_PASSWORD || '').trim(),
  });
  const influxdb = new InfluxDBClient({
    url: (process.env.INFLUXDB_URL || '').trim(),
    token: (process.env.INFLUXDB_TOKEN || '').trim(),
    org: (process.env.INFLUXDB_ORG || 'fluxhaus').trim(),
    bucket: (process.env.INFLUXDB_BUCKET || 'fluxhaus').trim(),
  });
  const carAnalytics = new CarAnalyticsService({
    influxdb,
    bucket: (process.env.INFLUXDB_BUCKET || 'fluxhaus').trim(),
    vehicle: carConfig.entityPrefix,
    outdoorTemperatureEntityId:
      process.env.CAR_ANALYTICS_OUTDOOR_TEMPERATURE_ENTITY_ID?.trim(),
  });

  const portainer = new PortainerClient({
    url: (process.env.PORTAINER_URL || '').trim(),
    apiKey: (process.env.PORTAINER_API_KEY || '').trim(),
  });
  const prometheus = new PrometheusClient({
    url: (process.env.PROMETHEUS_URL || '').trim(),
  });
  const prometheusSecondary = process.env.PROMETHEUS_URL_2
    ? new PrometheusClient({ url: process.env.PROMETHEUS_URL_2.trim() })
    : null;
  const komga = new KomgaClient({
    url: (process.env.KOMGA_URL || '').trim(),
    user: (process.env.KOMGA_USER || '').trim(),
    password: (process.env.KOMGA_PASSWORD || '').trim(),
    apiKey: (process.env.KOMGA_API_KEY || '').trim() || undefined,
  });
  const booklore = new BookloreClient({
    url: (process.env.BOOKLORE_URL || '').trim(),
    user: (process.env.BOOKLORE_USER || '').trim(),
    password: (process.env.BOOKLORE_PASSWORD || '').trim(),
  });
  const audiobookshelf = new AudiobookshelfClient({
    url: (process.env.AUDIOBOOKSHELF_URL || '').trim(),
    apiKey: (process.env.AUDIOBOOKSHELF_API_KEY || '').trim(),
  });
  const romm = new RommClient({
    url: (process.env.ROMM_URL || '').trim(),
    user: (process.env.ROMM_USER || '').trim(),
    password: (process.env.ROMM_PASSWORD || '').trim(),
  });
  const immich = new ImmichClient({
    url: (process.env.IMMICH_URL || '').trim(),
    apiKey: (process.env.IMMICH_API_KEY || '').trim(),
  });
  const unifi = new UniFiClient({
    url: (process.env.UNIFI_URL || '').trim(),
    user: (process.env.UNIFI_USER || '').trim(),
    password: (process.env.UNIFI_PASSWORD || '').trim(),
    site: (process.env.UNIFI_SITE || 'default').trim(),
    isUdm: process.env.UNIFI_IS_UDM === 'true',
    apiKey: (process.env.UNIFI_API_KEY || '').trim() || undefined,
  });
  const forgejo = new ForgejoClient({
    url: (process.env.FORGEJO_URL || '').trim(),
    token: (process.env.FORGEJO_TOKEN || '').trim(),
  });
  const pihole = new PiHoleClient({
    url: (process.env.PIHOLE_URL || '').trim(),
    password: (process.env.PIHOLE_PASSWORD || '').trim(),
  });
  const kagi = new KagiClient({
    apiKey: (process.env.KAGI_API_KEY || '').trim(),
  });
  const hindsight = new HindsightClient({
    url: (process.env.HINDSIGHT_URL || '').trim(),
    appKey: (process.env.HINDSIGHT_APP_KEY || '').trim(),
    bank: (process.env.HINDSIGHT_BANK || '').trim() || undefined,
    timeoutMs: parseHindsightTimeout(process.env.HINDSIGHT_TIMEOUT_MS),
    allowedIssuers: parseAllowedIssuers(process.env.HINDSIGHT_ALLOWED_ISSUERS),
  });
  const calendar = createCalendarService(homeAssistantClient);

  // Shared services object — used by MCP, /command, and /voice endpoints
  const allServices = {
    homeAssistantClient,
    cleanbot,
    car,
    mieleClient,
    dishwasher,
    cameraURL,
    romperURL,
    gymURL,
    plex,
    overseerr,
    tautulli,
    grafana,
    influxdb,
    portainer,
    prometheus,
    komga,
    booklore,
    audiobookshelf,
    romm,
    immich,
    unifi,
    forgejo,
    pihole,
    kagi,
    hindsight,
    calendar,
    carAnalytics,
    indoorClimate,
  };

  app.get('/', cors(corsOptions), async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const evStatus = car.status?.evStatus ?? null;
    const role = req.user?.role;

    let scooterSummary = null;
    const dbPool = getPool();
    if (dbPool && req.user?.sub) {
      try {
        const userSub = req.user.sub;
        const [snapshotResult, lastRideResult] = await Promise.all([
          dbPool.query(
            `SELECT battery, estimated_range, odometer, total_ride_time, bms1_cycle_count, bms2_cycle_count, timestamp
             FROM gt3_snapshots WHERE user_sub = $1 ORDER BY timestamp DESC LIMIT 1`,
            [userSub],
          ),
          dbPool.query(
            `SELECT start_time, end_time, distance, max_speed, avg_speed,
               battery_used, start_battery, end_battery, gear_mode
             FROM gt3_rides WHERE user_sub = $1 ORDER BY start_time DESC LIMIT 1`,
            [userSub],
          ),
        ]);
        const snapshot = snapshotResult.rows[0];
        const lastRide = lastRideResult.rows[0];
        if (snapshot || lastRide) {
          scooterSummary = {
            timestamp: snapshot?.timestamp || new Date().toISOString(),
            battery: snapshot?.battery ?? null,
            estimatedRange: snapshot?.estimated_range ?? null,
            odometer: snapshot?.odometer ?? null,
            totalRideTime: snapshot?.total_ride_time ?? null,
            batteryCycles: (snapshot?.bms1_cycle_count ?? 0) + (snapshot?.bms2_cycle_count ?? 0),
            lastRide: lastRide ? {
              date: lastRide.start_time,
              endDate: lastRide.end_time,
              distance: lastRide.distance,
              maxSpeed: lastRide.max_speed,
              avgSpeed: lastRide.avg_speed,
              batteryUsed: lastRide.battery_used,
              startBattery: lastRide.start_battery,
              endBattery: lastRide.end_battery,
              gearMode: lastRide.gear_mode,
            } : null,
          };
        }
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      } catch (_err) {
        // Non-fatal — just skip scooter data
      }
    }

    let rhizomeSchedule = null;
    if (fs.existsSync('cache/rhizome.json')) {
      rhizomeSchedule = JSON.parse(fs.readFileSync('cache/rhizome.json', 'utf8'));
    }

    let rhizomeData = null;
    if (fs.existsSync('cache/rhizomePhotos.json')) {
      rhizomeData = JSON.parse(fs.readFileSync('cache/rhizomePhotos.json', 'utf8'));
    }

    let miele = null;
    if (fs.existsSync('cache/miele.json')) {
      miele = JSON.parse(fs.readFileSync('cache/miele.json', 'utf8'));
    }

    let homeConnect = null;
    if (fs.existsSync('cache/homeconnect.json')) {
      try {
        homeConnect = JSON.parse(fs.readFileSync('cache/homeconnect.json', 'utf8'));
      } catch { /* ignore */ }
    }

    let data = {};
    const robotData = (robot: HomeAssistantRobot): Record<string, unknown> => {
      const RobotClass = HomeAssistantRobot;
      const out: Record<string, unknown> = {
        bin: RobotClass.binStatus(robot.cachedStatus),
        binFull: robot.cachedStatus.binFull,
        running: RobotClass.runningStatus(robot.cachedStatus),
        charging: RobotClass.chargingStatus(robot.cachedStatus),
        docking: RobotClass.dockingStatus(robot.cachedStatus),
        docked: RobotClass.dockedStatus(robot.cachedStatus),
        battery: RobotClass.batteryStatus(robot.cachedStatus),
        timestamp: robot.cachedStatus.timestamp,
        paused: robot.cachedStatus.paused,
        stateKnown: robot.cachedStatus.stateKnown,
        timeStarted: robot.cachedStatus.timeStarted,
        progressPercent: robot.cachedStatus.progressPercent,
        elapsedMinutes: robot.cachedStatus.elapsedMinutes,
        estimatedRemainingMinutes: robot.cachedStatus.estimatedRemainingMinutes,
        cleanedArea: robot.cachedStatus.cleanedArea,
        cleaningMode: robot.cachedStatus.cleaningMode,
        suctionLevel: robot.cachedStatus.suctionLevel,
        currentRoom: robot.cachedStatus.currentRoom,
        currentRoomId: robot.cachedStatus.currentRoomId,
        cleanWaterTankStatus: robot.cachedStatus.cleanWaterTankStatus,
        dirtyWaterTankStatus: robot.cachedStatus.dirtyWaterTankStatus,
        dustBagStatus: robot.cachedStatus.dustBagStatus,
        detergentStatus: robot.cachedStatus.detergentStatus,
        lowWaterWarning: robot.cachedStatus.lowWaterWarning,
        autoEmptyStatus: robot.cachedStatus.autoEmptyStatus,
        drainageStatus: robot.cachedStatus.drainageStatus,
        selfWashBaseStatus: robot.cachedStatus.selfWashBaseStatus,
        maintenance: robot.cachedStatus.maintenance,
        rooms: robot.cachedStatus.rooms,
      };
      const batteryLevel = RobotClass.batteryLevelStatus(robot.cachedStatus);
      if (batteryLevel !== undefined) out.batteryLevel = batteryLevel;
      return out;
    };

    if (role === 'admin') {
      const cleanbotData = robotData(cleanbot);

      data = {
        version,
        timestamp: new Date(),
        mieleClientId: process.env.mieleClientId,
        mieleSecretId: process.env.mieleSecretId,
        mieleAppliances: process.env.mieleAppliances?.split(', ') ?? [],
        boschClientId: process.env.boschClientId,
        boschSecretId: process.env.boschSecretId,
        boschAppliance: process.env.boschAppliance,
        favouriteHomeKit: process.env.favouriteHomeKit!.split(', '),
        favouriteScenes: process.env.favouriteScenes?.split(', ') ?? [],
        cleanbot: cleanbotData,
        car: car.status,
        carEvStatus: evStatus,
        carOdometer: car.odometer,
        scooter: scooterSummary,
        cameraURL,
        romperURL,
        gymURL,
        rhizomeSchedule,
        rhizomeData,
        miele,
        homeConnect,
        dishwasher: dishwasher.dishwasher,
        washer: mieleClient.washer,
        dryer: mieleClient.dryer,
        airPurifier: blueair.cachedStatus,
        indoorClimate: indoorClimate.cachedStatus,
      };
    } else if (role === 'rhizome') {
      data = {
        version,
        cameraURL,
        romperURL,
        gymURL,
        rhizomeSchedule,
        rhizomeData,
      };
    } else if (role === 'demo') {
      const cleanbotData = robotData(cleanbot);

      data = {
        version,
        timestamp: new Date(),
        favouriteHomeKit: process.env.favouriteHomeKit!.split(', '),
        favouriteScenes: process.env.favouriteScenes?.split(', ') ?? [],
        cleanbot: cleanbotData,
        car: car.status,
        carEvStatus: evStatus,
        carOdometer: car.odometer,
        scooter: scooterSummary,
        miele,
        homeConnect,
        dishwasher: dishwasher.dishwasher,
        washer: mieleClient.washer,
        dryer: mieleClient.dryer,
        airPurifier: blueair.cachedStatus,
        indoorClimate: indoorClimate.cachedStatus,
      };
    }
    res.end(JSON.stringify(data));
  });

  // Route handler for turning on Cleanbot
  app.post('/turnOnCleanbot', cors(corsOptions), csrfMiddleware, async (req, res) => {
    if (req.user?.role === 'admin') {
      await cleanbot.turnOn();
    }
    res.send('Cleanbot is turned on.');
  });

  // Route handler for turning off Cleanbot
  app.post('/turnOffCleanbot', cors(corsOptions), csrfMiddleware, async (req, res) => {
    if (req.user?.role === 'admin') {
      await cleanbot.turnOff();
    }
    res.send('Cleanbot is turned off.');
  });

  app.post('/cleanbot/rooms', cors(corsOptions), csrfMiddleware, async (req, res) => {
    if (req.user?.role !== 'admin') {
      res.status(403).send('Forbidden');
      return;
    }
    const requestedRooms: unknown[] = Array.isArray(req.body?.rooms) ? req.body.rooms : [];
    const requestedSegments: unknown[] = Array.isArray(req.body?.segments) ? req.body.segments : [];
    if (requestedRooms.length === 0 && requestedSegments.length === 0) {
      res.status(400).json({ error: 'rooms or segments are required', knownRooms: cleanbot.cachedStatus.rooms ?? [] });
      return;
    }

    const knownRooms = cleanbot.cachedStatus.rooms ?? [];
    const unknownRooms: string[] = [];
    const invalidSegments: unknown[] = [];
    const roomIds = [
      ...requestedSegments.flatMap((id) => {
        const segment = Number(id);
        if (Number.isInteger(segment) && segment > 0) return [segment];
        invalidSegments.push(id);
        return [];
      }),
      ...requestedRooms.flatMap((roomName) => {
        const normalized = String(roomName).trim().toLowerCase();
        const room = knownRooms.find((r) => r.name.toLowerCase() === normalized);
        if (room) return [room.id];
        unknownRooms.push(String(roomName));
        return [];
      }),
    ].filter((id, index, ids) => ids.indexOf(id) === index);

    if (unknownRooms.length > 0 || invalidSegments.length > 0) {
      res.status(400).json({
        error: 'invalid rooms or segments',
        unknownRooms,
        invalidSegments,
        knownRooms,
      });
      return;
    }

    let repeats = 1;
    if (req.body?.repeats !== undefined) {
      repeats = Number(req.body.repeats);
      if (!Number.isInteger(repeats) || repeats < 1 || repeats > 3) {
        res.status(400).json({ error: 'repeats must be an integer between 1 and 3' });
        return;
      }
    }

    await cleanbot.cleanRooms(roomIds, repeats);
    res.json({ status: 'started', segments: roomIds });
  });

  // Route handler for starting a deep clean
  app.post('/turnOnDeepClean', cors(corsOptions), csrfMiddleware, async (req, res) => {
    if (req.user?.role === 'admin') {
      await cleanbot.turnOn();
    }
    res.send('Cleanbot is turned on.');
  });

  // Route handler for stopping a deep clean
  app.post('/turnOffDeepClean', cors(corsOptions), csrfMiddleware, async (req, res) => {
    if (req.user?.role === 'admin') {
      await cleanbot.turnOff();
    }
    res.send('Cleanbot is turned off.');
  });

  // Blue Pure air purifier controls
  app.post('/airPurifierFan', cors(corsOptions), csrfMiddleware, async (req, res) => {
    if (req.user?.role !== 'admin') {
      res.status(403).send('Forbidden');
      return;
    }
    const on = parseOnFlag(req.body?.on);
    if (on === null) {
      res.status(400).send('on flag is required');
      return;
    }
    try {
      const result = await blueair.setFan(on);
      res.send(result);
    } catch (err) {
      serverLogger.error({ err }, 'airPurifierFan failed');
      res.status(502).send('Air purifier fan control failed');
    }
  });

  app.post('/airPurifierSpeed', cors(corsOptions), csrfMiddleware, async (req, res) => {
    if (req.user?.role !== 'admin') {
      res.status(403).send('Forbidden');
      return;
    }
    const raw = req.body?.percentage;
    if (raw === undefined || raw === null || raw === '') {
      res.status(400).send('percentage is required');
      return;
    }
    const percentage = Number(raw);
    if (!Number.isFinite(percentage)) {
      res.status(400).send('percentage must be a number');
      return;
    }
    try {
      const result = await blueair.setSpeed(percentage);
      res.send(result);
    } catch (err) {
      serverLogger.error({ err }, 'airPurifierSpeed failed');
      res.status(502).send('Air purifier speed control failed');
    }
  });

  app.post('/airPurifierPreset', cors(corsOptions), csrfMiddleware, async (req, res) => {
    if (req.user?.role !== 'admin') {
      res.status(403).send('Forbidden');
      return;
    }
    const rawMode = req.body?.mode;
    const mode = typeof rawMode === 'string' ? rawMode : '';
    if (!/^[a-zA-Z0-9_-]+$/.test(mode)) {
      res.status(400).send('mode is required');
      return;
    }
    try {
      const result = await blueair.setPreset(mode);
      res.send(result);
    } catch (err) {
      if ((err as Error).name === 'InvalidPresetError') {
        res.status(400).send('Invalid preset mode');
        return;
      }
      serverLogger.error({ err }, 'airPurifierPreset failed');
      res.status(502).send('Air purifier preset control failed');
    }
  });

  app.post('/airPurifierLight', cors(corsOptions), csrfMiddleware, async (req, res) => {
    if (req.user?.role !== 'admin') {
      res.status(403).send('Forbidden');
      return;
    }
    const rawBrightness = req.body?.brightness;
    if (rawBrightness !== undefined && rawBrightness !== null && rawBrightness !== '') {
      const brightness = Number(rawBrightness);
      if (!Number.isFinite(brightness)) {
        res.status(400).send('brightness must be a number');
        return;
      }
      try {
        const result = await blueair.setBrightness(brightness);
        res.send(result);
      } catch (err) {
        serverLogger.error({ err }, 'airPurifierLight failed');
        res.status(502).send('Air purifier light control failed');
      }
      return;
    }
    const on = parseOnFlag(req.body?.on);
    if (on === null) {
      res.status(400).send('on flag or brightness is required');
      return;
    }
    try {
      const result = await blueair.setLight(on);
      res.send(result);
    } catch (err) {
      serverLogger.error({ err }, 'airPurifierLight failed');
      res.status(502).send('Air purifier light control failed');
    }
  });

  // Ecobee thermostat controls. Each responds with the indoor climate status and
  // `confirmed` (false when the thermostat hasn't reported the change yet);
  // ThermostatControlError carries its own status and plain-text reason (400
  // invalid, 409 no usable thermostat, 503 nothing sent, 502 sent but unread,
  // 504 timed out and may still apply).
  const sendThermostatControl = async (
    res: express.Response,
    label: string,
    control: (climate: IndoorClimate) => Promise<ThermostatControlResult>,
  ) => {
    if (!indoorClimate) {
      res.status(503).send('Indoor climate unavailable');
      return;
    }
    try {
      res.json(await control(indoorClimate));
    } catch (err) {
      if (err instanceof ThermostatControlError) {
        res.status(err.status).send(err.message);
        return;
      }
      serverLogger.error({ err }, `${label} failed`);
      res.status(502).send('Thermostat control failed');
    }
  };

  app.post('/thermostat/temperature', cors(corsOptions), csrfMiddleware, async (req, res) => {
    if (req.user?.role !== 'admin') {
      res.status(403).send('Forbidden');
      return;
    }
    const temperature = parseNumberField(req.body?.temperature);
    const targetTempLow = parseNumberField(req.body?.targetTempLow);
    const targetTempHigh = parseNumberField(req.body?.targetTempHigh);
    if (temperature !== undefined) {
      if (targetTempLow !== undefined || targetTempHigh !== undefined) {
        res.status(400).send('Provide either temperature or targetTempLow and targetTempHigh');
        return;
      }
      if (temperature === null) {
        res.status(400).send('temperature must be a number');
        return;
      }
      await sendThermostatControl(res, 'thermostat/temperature', (climate) => (
        climate.setTemperature({ temperature })
      ));
      return;
    }
    if (targetTempLow === undefined || targetTempHigh === undefined) {
      res.status(400).send('temperature, or targetTempLow and targetTempHigh, are required');
      return;
    }
    if (targetTempLow === null || targetTempHigh === null) {
      res.status(400).send('targetTempLow and targetTempHigh must be numbers');
      return;
    }
    await sendThermostatControl(res, 'thermostat/temperature', (climate) => (
      climate.setTemperature({ targetTempLow, targetTempHigh })
    ));
  });

  app.post('/thermostat/mode', cors(corsOptions), csrfMiddleware, async (req, res) => {
    if (req.user?.role !== 'admin') {
      res.status(403).send('Forbidden');
      return;
    }
    const mode = req.body?.mode;
    if (typeof mode !== 'string' || mode.trim() === '') {
      res.status(400).send('mode is required');
      return;
    }
    await sendThermostatControl(res, 'thermostat/mode', (climate) => climate.setHvacMode(mode));
  });

  app.post('/thermostat/preset', cors(corsOptions), csrfMiddleware, async (req, res) => {
    if (req.user?.role !== 'admin') {
      res.status(403).send('Forbidden');
      return;
    }
    const preset = req.body?.preset;
    if (typeof preset !== 'string' || preset.trim() === '') {
      res.status(400).send('preset is required');
      return;
    }
    await sendThermostatControl(res, 'thermostat/preset', (climate) => climate.setPresetMode(preset));
  });

  app.post('/thermostat/fan', cors(corsOptions), csrfMiddleware, async (req, res) => {
    if (req.user?.role !== 'admin') {
      res.status(403).send('Forbidden');
      return;
    }
    const mode = req.body?.mode;
    if (typeof mode !== 'string' || mode.trim() === '') {
      res.status(400).send('mode is required');
      return;
    }
    await sendThermostatControl(res, 'thermostat/fan', (climate) => climate.setFanMode(mode));
  });

  app.post('/thermostat/resume', cors(corsOptions), csrfMiddleware, async (req, res) => {
    if (req.user?.role !== 'admin') {
      res.status(403).send('Forbidden');
      return;
    }
    const rawResumeAll = req.body?.resumeAll;
    let resumeAll = false;
    if (rawResumeAll !== undefined && rawResumeAll !== null && rawResumeAll !== '') {
      const parsed = parseOnFlag(rawResumeAll);
      if (parsed === null) {
        res.status(400).send('resumeAll must be a boolean');
        return;
      }
      resumeAll = parsed;
    }
    await sendThermostatControl(res, 'thermostat/resume', (climate) => climate.resumeProgram(resumeAll));
  });

  app.post('/startCar', cors(corsOptions), csrfMiddleware, async (req, res) => {
    if (req.user?.role === 'admin') {
      const {
        temp,
        heatedFeatures,
        defrost,
        seatFL,
        seatFR,
        seatRL,
        seatRR,
      } = (req.body ?? {}) as {
        temp?: string;
        heatedFeatures?: string;
        defrost?: string;
        seatFL?: string;
        seatFR?: string;
        seatRL?: string;
        seatRR?: string;
      };

      const config: Partial<CarStartOptions> = {};
      if (temp) {
        config.temperature = parseInt(temp as string, 10);
      }
      if (heatedFeatures) {
        config.heatedFeatures = heatedFeatures === 'true';
      }
      if (defrost) {
        config.defrost = defrost === 'true';
      }
      if (seatFL || seatFR || seatRL || seatRR) {
        config.seatClimateSettings = {
          driverSeat: seatFL ? parseInt(seatFL as string, 10) : 0,
          passengerSeat: seatFR ? parseInt(seatFR as string, 10) : 0,
          rearLeftSeat: seatRL ? parseInt(seatRL as string, 10) : 0,
          rearRightSeat: seatRR ? parseInt(seatRR as string, 10) : 0,
        };
      }

      const result = car.start(config);
      res.send(result);
      setTimeout(() => {
        car.resync();
      }, 5000);
    }
  });

  app.post('/stopCar', cors(corsOptions), csrfMiddleware, async (req, res) => {
    if (req.user?.role === 'admin') {
      const result = car.stop();
      res.send(JSON.stringify({ result }));
      setTimeout(() => {
        car.resync();
      }, 5000);
    }
  });

  app.post('/resyncCar', cors(corsOptions), csrfMiddleware, async (req, res) => {
    if (req.user?.role === 'admin') {
      car.resync();
    }
    res.send('Resyncing car');
  });

  app.post('/lockCar', cors(corsOptions), csrfMiddleware, async (req, res) => {
    if (req.user?.role === 'admin') {
      const result = car.lock();
      res.send(JSON.stringify({ result }));
      setTimeout(() => {
        car.resync();
      }, 5000);
    }
  });

  app.post('/unlockCar', cors(corsOptions), csrfMiddleware, async (req, res) => {
    if (req.user?.role === 'admin') {
      const result = car.unlock();
      res.send(result);
      setTimeout(() => {
        car.resync();
      }, 5000);
    }
  });

  // ── Scene endpoints ──────────────────────────────────────────────────────

  app.get('/scenes', cors(corsOptions), async (req, res) => {
    try {
      const states = await homeAssistantClient.getState('');
      const allStates = Array.isArray(states) ? states : [];

      // Build lookup for stateful scene switches (switch.<scene_slug>)
      const switchStates = new Map<string, string>();
      allStates
        .filter((s) => {
          const sid = s.entity_id as string;
          return sid?.startsWith('switch.') && typeof s.state === 'string';
        })
        .forEach((s) => {
          switchStates.set(s.entity_id as string, s.state as string);
        });

      const scenes = allStates
        .filter((s: Record<string, unknown>) => typeof s.entity_id === 'string'
          && s.entity_id.startsWith('scene.'))
        .map((s: Record<string, unknown>) => {
          const sceneId = s.entity_id as string;
          // scene.good_morning → switch.good_morning
          const switchId = sceneId.replace('scene.', 'switch.');
          const switchState = switchStates.get(switchId);
          return {
            entityId: sceneId,
            name: (s.attributes as Record<string, unknown>)?.friendly_name || sceneId,
            isActive: switchState === 'on',
          };
        });
      res.json(scenes);
    } catch (err) {
      serverLogger.error(err, 'Failed to fetch scenes');
      res.status(502).json({ error: 'Failed to fetch scenes' });
    }
  });

  app.post(
    '/scenes/activate',
    cors(corsOptions),
    csrfMiddleware,
    async (req, res) => {
      const { entityId } = req.body as { entityId?: string };
      if (!entityId || !entityId.startsWith('scene.')) {
        res.status(400).json({ error: 'Invalid entityId' });
        return;
      }
      try {
        // Check if a stateful scene switch exists before toggling
        const switchId = entityId.replace('scene.', 'switch.');
        let usedSwitch = false;
        try {
          const switchState = await homeAssistantClient.getState(switchId);
          if (switchState && switchState.state) {
            /* eslint-disable camelcase */
            await homeAssistantClient.callService('switch', 'toggle', { entity_id: switchId });
            /* eslint-enable camelcase */
            usedSwitch = true;
          }
        } catch {
          // Switch doesn't exist — fall through to scene activation
        }
        if (!usedSwitch) {
          /* eslint-disable camelcase */
          await homeAssistantClient.callService('scene', 'turn_on', { entity_id: entityId });
          /* eslint-enable camelcase */
        }
        res.json({ success: true });
      } catch (err) {
        serverLogger.error(err, 'Failed to activate scene');
        res.status(502).json({ error: 'Failed to activate scene' });
      }
    },
  );

  // ── Conversation CRUD ─────────────────────────────────────────────────────

  // Search must be registered before :id param route
  app.use(conversationSearchRouter);

  app.get('/conversations', cors(corsOptions), async (req, res) => {
    if (!req.user?.sub) {
      res.status(403).json({ error: 'OIDC authentication required' });
      return;
    }
    const db = getPool();
    if (!db) { res.status(503).json({ error: 'Database unavailable' }); return; }
    try {
      const result = await db.query(
        `SELECT c.id, c.title, c.created_at, c.updated_at,
                COUNT(m.id)::int AS message_count
         FROM conversations c
         LEFT JOIN conversation_messages m ON m.conversation_id = c.id
         WHERE c.user_sub = $1
         GROUP BY c.id
         ORDER BY c.updated_at DESC`,
        [req.user.sub],
      );
      const conversations = result.rows.map((row) => ({
        ...row,
        title: row.title ? decrypt(row.title, req.user!.sub!) : null,
      }));
      res.json({ conversations });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      res.status(500).json({ error: message });
    }
  });

  app.post('/conversations', cors(corsOptions), csrfMiddleware, async (req, res) => {
    if (!req.user?.sub) {
      res.status(403).json({ error: 'OIDC authentication required' });
      return;
    }
    const db = getPool();
    if (!db) { res.status(503).json({ error: 'Database unavailable' }); return; }
    const { title } = req.body as { title?: string };
    try {
      const encTitle = title ? encrypt(title, req.user.sub) : null;
      const result = await db.query(
        'INSERT INTO conversations (user_sub, title) VALUES ($1, $2) RETURNING id, created_at, updated_at',
        [req.user.sub, encTitle],
      );
      res.status(201).json({
        id: result.rows[0].id,
        title: title || null,
        created_at: result.rows[0].created_at,
        updated_at: result.rows[0].updated_at,
        message_count: 0,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      res.status(500).json({ error: message });
    }
  });

  app.get('/conversations/:id', cors(corsOptions), async (req, res) => {
    if (!req.user?.sub) {
      res.status(403).json({ error: 'OIDC authentication required' });
      return;
    }
    const db = getPool();
    if (!db) { res.status(503).json({ error: 'Database unavailable' }); return; }
    try {
      const convResult = await db.query(
        'SELECT id, title, created_at, updated_at FROM conversations WHERE id = $1 AND user_sub = $2',
        [String(req.params.id), req.user.sub],
      );
      if (convResult.rows.length === 0) {
        res.status(404).json({ error: 'Conversation not found' });
        return;
      }
      const conv = convResult.rows[0];
      const msgResult = await db.query(
        `SELECT id, role, content, is_voice, created_at
         FROM conversation_messages
         WHERE conversation_id = $1 ORDER BY created_at`,
        [String(req.params.id)],
      );
      const messages = msgResult.rows.map((m) => ({
        ...m,
        content: decrypt(m.content, req.user!.sub!),
      }));
      res.json({
        id: conv.id,
        title: conv.title ? decrypt(conv.title, req.user.sub) : null,
        created_at: conv.created_at,
        updated_at: conv.updated_at,
        messages,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      res.status(500).json({ error: message });
    }
  });

  app.patch('/conversations/:id', cors(corsOptions), csrfMiddleware, async (req, res) => {
    if (!req.user?.sub) {
      res.status(403).json({ error: 'OIDC authentication required' });
      return;
    }
    const db = getPool();
    if (!db) { res.status(503).json({ error: 'Database unavailable' }); return; }
    const { title } = req.body as { title?: string };
    if (!title) { res.status(400).json({ error: 'title is required' }); return; }
    try {
      const encTitle = encrypt(title, req.user.sub);
      const result = await db.query(
        'UPDATE conversations SET title = $1, updated_at = NOW() WHERE id = $2 AND user_sub = $3 RETURNING id',
        [encTitle, String(req.params.id), req.user.sub],
      );
      if (result.rows.length === 0) {
        res.status(404).json({ error: 'Conversation not found' });
        return;
      }
      res.json({ id: result.rows[0].id, title });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      res.status(500).json({ error: message });
    }
  });

  app.delete('/conversations/:id', cors(corsOptions), csrfMiddleware, async (req, res) => {
    if (!req.user?.sub) {
      res.status(403).json({ error: 'OIDC authentication required' });
      return;
    }
    const db = getPool();
    if (!db) { res.status(503).json({ error: 'Database unavailable' }); return; }
    try {
      const result = await db.query(
        'DELETE FROM conversations WHERE id = $1 AND user_sub = $2 RETURNING id',
        [String(req.params.id), req.user.sub],
      );
      if (result.rows.length === 0) {
        res.status(404).json({ error: 'Conversation not found' });
        return;
      }
      res.status(204).send();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      res.status(500).json({ error: message });
    }
  });

  app.post('/conversations/:id/generate-title', cors(corsOptions), csrfMiddleware, async (req, res) => {
    if (!req.user?.sub) {
      res.status(403).json({ error: 'OIDC authentication required' });
      return;
    }
    const db = getPool();
    if (!db) { res.status(503).json({ error: 'Database unavailable' }); return; }
    try {
      // eslint-disable-next-line @typescript-eslint/no-use-before-define
      const history = await loadConversationHistory(String(req.params.id), req.user.sub);
      if (history.length === 0) {
        res.status(400).json({ error: 'No messages to generate title from' });
        return;
      }

      const snippet = history.slice(0, 4).map((m) => `${m.role}: ${m.content.substring(0, 150)}`).join('\n');
      const titlePrompt = 'Generate a concise title (3-6 words) for this conversation. '
        + `Return ONLY the title text, nothing else. No quotes, no punctuation at the end.\n\n${snippet}`;

      const title = await executeAICommand(titlePrompt, allServices);
      const cleanTitle = title.replace(/^["']|["']$/g, '').trim().substring(0, 80);
      const encTitle = encrypt(cleanTitle, req.user.sub);
      await db.query(
        'UPDATE conversations SET title = $1, updated_at = NOW() WHERE id = $2 AND user_sub = $3',
        [encTitle, String(req.params.id), req.user.sub],
      );
      res.json({ title: cleanTitle });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      res.status(500).json({ error: message });
    }
  });

  // ── AI command & voice endpoints ──────────────────────────────────────────

  /**
   * Load conversation history for an optional conversationId.
   * Returns decrypted messages for LLM context.
   */
  async function loadConversationHistory(
    conversationId: string,
    userSub: string,
  ): Promise<ConversationMessage[]> {
    const db = getPool();
    if (!db) return [];
    const result = await db.query(
      'SELECT role, content FROM conversation_messages WHERE conversation_id = $1 ORDER BY created_at',
      [conversationId],
    );
    return result.rows.map((m) => {
      const decrypted = decrypt(m.content, userSub);
      // Try to parse as JSON envelope (new format with images)
      try {
        const parsed = JSON.parse(decrypted);
        if (parsed && typeof parsed.text === 'string') {
          return {
            role: m.role as 'user' | 'assistant',
            content: parsed.text,
            images: parsed.images || undefined,
          };
        }
      } catch { /* plain text — fall through */ }
      return {
        role: m.role as 'user' | 'assistant',
        content: decrypted,
      };
    });
  }

  /**
   * Use AI to generate a concise conversation title from the first exchange.
   */
  async function generateAndSaveTitle(
    conversationId: string,
    userSub: string,
    userMessage: string,
    assistantMessage: string,
  ): Promise<void> {
    const db = getPool();
    if (!db) return;

    try {
      const titlePrompt = 'Generate a concise title (3-6 words) for this conversation. '
        + 'Return ONLY the title text, nothing else. No quotes, no punctuation at the end.\n\n'
        + `User: ${userMessage.substring(0, 200)}\n`
        + `Assistant: ${assistantMessage.substring(0, 200)}`;

      const title = await executeAICommand(titlePrompt, allServices, [], undefined, undefined, undefined, userSub);
      const cleanTitle = title.replace(/^["']|["']$/g, '').trim().substring(0, 80);

      if (cleanTitle) {
        const encTitle = encrypt(cleanTitle, userSub);
        await db.query(
          'UPDATE conversations SET title = $1, updated_at = NOW() WHERE id = $2',
          [encTitle, conversationId],
        );
      }
    } catch (err) {
      // Fallback to truncated user message
      const fallback = encrypt(userMessage.substring(0, 50), userSub);
      await db.query(
        'UPDATE conversations SET title = $1, updated_at = NOW() WHERE id = $2',
        [fallback, conversationId],
      );
      serverLogger.warn({ err }, 'AI title generation failed, using fallback');
    }
  }

  /**
   * Store a user+assistant message pair in an existing conversation (encrypted).
   * Auto-generates title using AI from first user message if conversation has no title.
   */
  async function storeMessages(
    conversationId: string,
    userSub: string,
    userContent: string,
    assistantContent: string,
    isVoice: boolean,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    images?: Array<{ mediaType: string; base64: string }>,
  ): Promise<void> {
    const db = getPool();
    if (!db) return;
    // Wrap user content in JSON envelope if images are present
    const userPayload = images?.length
      ? JSON.stringify({ text: userContent, images })
      : userContent;
    const encUser = encrypt(userPayload, userSub);
    const encAssistant = encrypt(assistantContent, userSub);
    await db.query(
      `INSERT INTO conversation_messages (conversation_id, role, content, is_voice)
       VALUES ($1, 'user', $2, $3), ($1, 'assistant', $4, false)`,
      [conversationId, encUser, isVoice, encAssistant],
    );
    // Auto-title from first message if no title exists
    const conv = await db.query(
      'SELECT title FROM conversations WHERE id = $1',
      [conversationId],
    );
    if (conv.rows.length > 0 && !conv.rows[0].title) {
      // Generate title asynchronously — don't block the response
      generateAndSaveTitle(conversationId, userSub, userContent, assistantContent).catch(() => {});
    } else {
      await db.query(
        'UPDATE conversations SET updated_at = NOW() WHERE id = $1',
        [conversationId],
      );
    }
  }

  /**
   * If memory is enabled and memories exist, return a system prompt fragment
   * to append to the base system prompt. The ai-command module will append it.
   * Returns undefined if no memories or memory disabled.
   */
  async function getMemoryContext(userSub?: string): Promise<string | undefined> {
    if (!userSub) return undefined;
    try {
      const prefs = await getUserPreferences(userSub);
      if (!prefs.memoryEnabled) return undefined;
      const fragment = await buildMemoryPrompt(userSub);
      return fragment || undefined;
    } catch {
      return undefined;
    }
  }

  app.post('/command', cors(corsOptions), csrfMiddleware, async (req, res) => {
    if (req.user?.role !== 'admin') {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    const { command, conversationId, images } = req.body as {
      command?: string;
      conversationId?: string;
      images?: Array<{ mediaType: string; base64: string }>;
    };
    if (!command || typeof command !== 'string') {
      res.status(400).json({ error: 'command is required' });
      return;
    }
    try {
      const services = allServices;
      const userSub = req.user?.sub;
      let history: ConversationMessage[] = [];
      if (conversationId && userSub) {
        history = await loadConversationHistory(conversationId, userSub);
      }
      const memoryFragment = await getMemoryContext(userSub);
      const personalMemory = await isPersonalMemoryEligible(services, req.user);
      const response = await executeAICommand(
        command,
        services,
        history,
        undefined,
        images,
        memoryFragment,
        userSub,
        { personalMemory },
      );
      if (conversationId && userSub) {
        await storeMessages(conversationId, userSub, command, response, false, images);
      }
      res.json({ response });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      res.status(500).json({ error: message });
    }
  });

  // POST /command/stream — SSE streaming variant of /command
  // Sends progress events as the AI works through tool calls, then a final response.
  // Events: { type: "progress", text: "..." }, { type: "tool_call", tool: "..." },
  //         { type: "done", text: "..." }, { type: "error", text: "..." }
  app.post('/command/stream', cors(corsOptions), csrfMiddleware, async (req, res) => {
    if (req.user?.role !== 'admin') {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    const { command, conversationId, images } = req.body as {
      command?: string;
      conversationId?: string;
      images?: Array<{ mediaType: string; base64: string }>;
    };
    if (!command || typeof command !== 'string') {
      res.status(400).json({ error: 'command is required' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const onProgress: ProgressCallback = (event) => {
      if (event.type !== 'done') {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
    };

    try {
      const services = allServices;
      const userSub = req.user?.sub;
      let history: ConversationMessage[] = [];
      if (conversationId && userSub) {
        history = await loadConversationHistory(conversationId, userSub);
      }
      const memoryFragment = await getMemoryContext(userSub);
      const personalMemory = await isPersonalMemoryEligible(services, req.user);
      const response = await executeAICommand(
        command,
        services,
        history,
        onProgress,
        images,
        memoryFragment,
        userSub,
        { personalMemory },
      );
      if (conversationId && userSub) {
        await storeMessages(conversationId, userSub, command, response, false, images);
      }
      res.write(`data: ${JSON.stringify({ type: 'done', text: response })}\n\n`);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      res.write(`data: ${JSON.stringify({ type: 'error', text: message })}\n\n`);
    }
    res.end();
  });

  // POST /voice — voice-in/voice-out or text-in/voice-out
  // Pipeline: STT (OpenAI Whisper) → LLM (AI_PROVIDER) → TTS (OpenAI TTS)
  // Request body (JSON):
  //   { audio: "<base64>", filename?: "recording.webm" }  — voice input
  //   { text:  "Turn on the lights" }                     — text input
  // Response: audio/mpeg binary. X-Transcript and X-Response headers carry the
  //   transcribed input and LLM text reply for clients that want to display them.
  app.post('/voice', cors(corsOptions), csrfMiddleware, async (req, res) => {
    if (req.user?.role !== 'admin') {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    const {
      audio, filename, text, conversationId,
    } = req.body as {
      audio?: string;
      filename?: string;
      text?: string;
      conversationId?: string;
    };
    if (!audio && !text) {
      res.status(400).json({ error: 'Either audio (base64) or text is required' });
      return;
    }
    try {
      let command: string;
      if (audio) {
        const audioBuffer = Buffer.from(audio, 'base64');
        command = await transcribeAudio(audioBuffer, filename || 'audio.webm');
      } else {
        command = text as string;
      }
      const services = allServices;
      const userSub = req.user?.sub;
      let history: ConversationMessage[] = [];
      if (conversationId && userSub) {
        history = await loadConversationHistory(conversationId, userSub);
      }
      const memCtx = await getMemoryContext(userSub);
      const personalMemory = await isPersonalMemoryEligible(services, req.user);
      const response = await executeAICommand(
        command,
        services,
        history,
        undefined,
        undefined,
        memCtx,
        userSub,
        { personalMemory },
      );
      if (conversationId && userSub) {
        await storeMessages(conversationId, userSub, command, response, true);
      }
      const audioResponse = await synthesizeSpeech(response);
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('X-Transcript', encodeURIComponent(command));
      res.setHeader('X-Response', encodeURIComponent(response));
      res.send(audioResponse);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      res.status(500).json({ error: message });
    }
  });

  // POST /voice/stream — SSE streaming variant of /voice
  // Sends progress events during AI processing, then a final event with audio.
  // Events: { type: "transcript", text }, { type: "progress", text },
  //         { type: "tool_call", tool }, { type: "done", text, audio },
  //         { type: "error", text }
  app.post('/voice/stream', cors(corsOptions), csrfMiddleware, async (req, res) => {
    if (req.user?.role !== 'admin') {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    const {
      audio, filename, text, conversationId,
    } = req.body as {
      audio?: string;
      filename?: string;
      text?: string;
      conversationId?: string;
    };
    if (!audio && !text) {
      res.status(400).json({ error: 'Either audio (base64) or text is required' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    try {
      let command: string;
      if (audio) {
        const audioBuffer = Buffer.from(audio, 'base64');
        command = await transcribeAudio(audioBuffer, filename || 'audio.webm');
      } else {
        command = text as string;
      }
      res.write(`data: ${JSON.stringify({ type: 'transcript', text: command })}\n\n`);

      const services = allServices;
      const userSub = req.user?.sub;
      let history: ConversationMessage[] = [];
      if (conversationId && userSub) {
        history = await loadConversationHistory(conversationId, userSub);
      }

      const onProgress: ProgressCallback = (event) => {
        if (event.type !== 'done') {
          res.write(`data: ${JSON.stringify(event)}\n\n`);
        }
      };

      const memCtx = await getMemoryContext(userSub);
      const personalMemory = await isPersonalMemoryEligible(services, req.user);
      const response = await executeAICommand(
        command,
        services,
        history,
        onProgress,
        undefined,
        memCtx,
        userSub,
        { personalMemory },
      );
      if (conversationId && userSub) {
        await storeMessages(conversationId, userSub, command, response, true);
      }

      const audioResponse = await synthesizeSpeech(response);
      const audioBase64 = audioResponse.toString('base64');
      res.write(`data: ${JSON.stringify({
        type: 'done', text: response, audio: audioBase64,
      })}\n\n`);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      res.write(`data: ${JSON.stringify({ type: 'error', text: message })}\n\n`);
    }
    res.end();
  });

  // MCP HTTP endpoint (Streamable HTTP transport, stateless mode).
  // CSRF is exempted via CSRF_EXEMPT_PATHS in csrf.middleware.ts since
  // MCP clients use Bearer tokens, not cookies. Browser-origin requests are
  // explicitly allowlisted to mitigate DNS rebinding against local/home MCP.
  // Origin/CORS (including OPTIONS) is handled once, before authentication.
  app.post('/mcp', async (req, res) => {
    // Memory-only credentials never reach the full MCP server (defense in
    // depth; the auth middleware already refuses them here).
    if (!req.user?.sub || req.user.mcpAccess === 'memory') {
      res.status(403).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Authentication required' },
        id: null,
      });
      return;
    }
    try {
      const mcpTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      const mcpServer = createMcpServer(allServices, {
        userSub: req.user.sub,
        access: mcpAccessForUser(req.user),
      });
      res.on('close', () => {
        mcpTransport.close();
        mcpServer.close();
      });
      await mcpServer.connect(mcpTransport);
      await mcpTransport.handleRequest(req, res, req.body);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message },
          id: null,
        });
      }
    }
  });

  // GET /mcp — not supported in stateless mode (per MCP Streamable HTTP spec)
  app.get('/mcp', (_req, res) => {
    res.status(405).set('Allow', 'POST').json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed in stateless mode' },
      id: null,
    });
  });

  // DELETE /mcp — not supported in stateless mode
  app.delete('/mcp', (_req, res) => {
    res.status(405).set('Allow', 'POST').json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed in stateless mode' },
      id: null,
    });
  });

  // Memory-only MCP endpoint (stateless Streamable HTTP). Only memory-scoped
  // credentials reach this handler; it exposes just the two personal memory
  // tools, keyed to the authenticated subject. CSRF/Origin as for /mcp.
  app.post('/mcp/memory', async (req, res) => {
    const identity = req.user?.mcpAccess === 'memory' ? mcpMemoryIdentity(req.user) : null;
    if (!identity) {
      res.status(403).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Authentication required' },
        id: null,
      });
      return;
    }
    try {
      const memoryTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      const memoryServer = createMcpMemoryServer(allServices, identity);
      res.on('close', () => {
        memoryTransport.close();
        memoryServer.close();
      });
      await memoryServer.connect(memoryTransport);
      await memoryTransport.handleRequest(req, res, req.body);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message },
          id: null,
        });
      }
    }
  });

  // GET/DELETE /mcp/memory — not supported in stateless mode
  app.get('/mcp/memory', (_req, res) => {
    res.status(405).set('Allow', 'POST').json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed in stateless mode' },
      id: null,
    });
  });
  app.delete('/mcp/memory', (_req, res) => {
    res.status(405).set('Allow', 'POST').json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed in stateless mode' },
      id: null,
    });
  });

  app.use(adminRouter);
  app.use(pushRouter);
  app.use(preferencesRouter);
  app.use(mcpKeysRouter);
  app.use(calendarSourcesRouter);
  app.use(createCalendarSettingsRouter(allServices));
  app.use(memoryRouter);
  app.use(liveActivityTestRouter);
  app.use(alertsRouter);
  app.use(radarRouter);
  app.use(createRoutinesRouter(allServices));
  app.use(createWebhooksRouter(allServices));
  app.use(createMetricsRouter({
    influxdb,
    prometheus,
    prometheusServers: [
      { name: process.env.PROMETHEUS_NAME?.trim() || 'server', client: prometheus },
      ...(prometheusSecondary
        ? [{ name: process.env.PROMETHEUS_NAME_2?.trim() || 'truenas', client: prometheusSecondary }]
        : []),
    ],
    bucket: (process.env.INFLUXDB_BUCKET || 'fluxhaus').trim(),
    dynamicEntityIds: { temperature: () => indoorClimate.temperatureObjectIds() },
  }, cors(corsOptions)));
  app.use(createCarAnalyticsRouter(carAnalytics, cors(corsOptions)));
  app.use(createClimatePlacementRouter(new ClimatePlacementService({
    influxdb,
    bucket: (process.env.INFLUXDB_BUCKET || 'fluxhaus').trim(),
    indoorClimate,
    homeAssistantConfig: homeAssistantClient,
  }), cors(corsOptions)));
  app.use('/gt3', gt3Router);

  // Push test GUI (admin only)
  app.use('/push-test', requireRole('admin'), express.static(path.join(__dirname, 'public', 'push-test')));

  // Start background services
  loadAndScheduleAll(allServices).catch((err) => {
    serverLogger.error({ err }, 'Failed to load scheduled routines');
  });

  startMonitor(allServices.homeAssistantClient, 30_000);

  // Air Quality Health Index collector: stores the official Environment Canada
  // AQHI (polled from HA) and a computed AQHI (from free Open-Meteo pollutant
  // data) into InfluxDB on a 10-minute cadence, so the app's AQHI chart has a
  // dense series instead of the sparse points HA writes only on state change.
  // eslint-disable-next-line no-new
  new AirQuality({
    client: homeAssistantClient,
    latitude: process.env.AQHI_LATITUDE ? parseFloat(process.env.AQHI_LATITUDE) : undefined,
    longitude: process.env.AQHI_LONGITUDE ? parseFloat(process.env.AQHI_LONGITUDE) : undefined,
    ecccEntityId: process.env.AQHI_ECCC_ENTITY_ID?.trim() || undefined,
  });

  setAlertCallback((rule, _entity, message) => {
    serverLogger.info({ ruleId: rule.id, message }, 'Alert triggered');
    // TODO: send push notification when simple alert push is implemented
  });

  app.use(notFoundHandler);

  return app;
}

export const fetchSchedule = () => {
  fetch(process.env.MODERN_DOG_URL || '', {
    method: 'GET',
    headers: {
      Accept: 'application/json, text/plain, */*',
      Authorization: `bearer ${process.env.MODERN_DOG_TOKEN}`,
      'Sec-Fetch-Site': 'same-origin',
      'Accept-Language': 'en-CA,en-US;q=0.9,en;q=0.8',
      'Accept-Encoding': 'gzip, deflate, br',
      'Sec-Fetch-Mode': 'cors',
      // eslint-disable-next-line max-len
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Safari/605.1.15',
      Referer: 'https://moddogkitchener.portal.gingrapp.com/',
      Connection: 'keep-alive',
      Cookie: process.env.MODERN_DOG_COOKIE || '',
      'Sec-Fetch-Dest': 'empty',
      Priority: 'u=3, i',
    },
  }).then((response) => {
    if (!response.ok) {
      throw new Error(`fetchSchedule: HTTP ${response.status}`);
    }
    return response.json();
  })
    .then((json) => {
      fs.writeFileSync(
        'cache/rhizome.json',
        JSON.stringify({ timestamp: new Date(), ...json }, null, 2),
      );
    })
    .catch((err) => {
      serverLogger.error({ err: err.message }, 'Failed to fetch schedule');
    });
};

if (process.env.NODE_ENV !== 'test') {
  fetchSchedule();
  setInterval(() => {
    fetchSchedule();
  }, 1000 * 60 * 60);
}

const newsURL = 'https://raw.githubusercontent.com/djensenius/Rhizome-Data/main/news.md';

interface GitHubFile {
  name: string;
  download_url: string;
}

export const fetchRhizomePhotos = () => {
  fetch('https://api.github.com/repos/djensenius/Rhizome-Data/contents/photos?ref=main')
    .then((response) => {
      if (!response.ok) {
        throw new Error(`fetchRhizomePhotos: HTTP ${response.status}`);
      }
      return response.json();
    })
    .then((json) => {
      const photos = json.map((file: GitHubFile) => file.download_url);
      fs.writeFileSync(
        'cache/rhizomePhotos.json',
        JSON.stringify({ timestamp: new Date(), news: newsURL, photos: [...photos] }, null, 2),
      );
    })
    .catch((err) => {
      serverLogger.error({ err: err.message }, 'Failed to fetch Rhizome photos');
    });
};

if (process.env.NODE_ENV !== 'test') {
  fetchRhizomePhotos();

  setInterval(() => {
    fetchRhizomePhotos();
  }, 1000 * 60 * 60);

  (async () => {
    initPool();
    await initDatabase();
    initInflux();
    initApns();
    await ensureAllChannels();
    await initOidc();

    const app = await createServer();
    const server = app.listen(port, () => {
      serverLogger.info({ port }, 'Server is running');
    });

    const shutdown = async (signal: string) => {
      serverLogger.info({ signal }, 'Shutting down gracefully');
      const forceExit = setTimeout(() => {
        serverLogger.error('Forced exit after timeout');
        process.exit(1);
      }, 10000);
      forceExit.unref();

      server.close(async () => {
        await flushWrites();
        await closeInflux();
        closeApns();
        await closePool();
        serverLogger.info('Shutdown complete');
        process.exit(0);
      });
    };

    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
  })();
}
