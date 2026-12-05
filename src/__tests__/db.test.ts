import { Pool } from 'pg';
import {
  getMcpKeyScopeMigrationStatus, initDatabase, initPool, MCP_KEY_SCOPE_LOCK_TIMEOUT,
  upgradeMcpApiKeyScopeConstraint,
} from '../db';

const dbLog = vi.hoisted(() => ({
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(),
}));

vi.mock('../logger', () => ({
  __esModule: true,
  default: { child: () => dbLog },
}));

const fakePool = vi.hoisted(() => ({ query: vi.fn(), connect: vi.fn(), on: vi.fn() }));

vi.mock('pg', () => ({ Pool: vi.fn(() => fakePool) }));

const OLD_DEF = "CHECK ((scope = ANY (ARRAY['read'::text, 'full'::text])))";
const NEW_DEF = "CHECK ((scope = ANY (ARRAY['read'::text, 'full'::text, 'memory'::text])))";

describe('mcp_api_keys memory scope upgrade', () => {
  let client: { query: vi.Mock; release: vi.Mock };
  let clientSql: string[];
  let lockedDef: string;
  let failOn: RegExp | null;

  beforeEach(() => {
    vi.clearAllMocks();
    clientSql = [];
    lockedDef = OLD_DEF;
    failOn = null;
    client = {
      query: vi.fn(async (sql: string) => {
        clientSql.push(sql.replace(/\s+/g, ' ').trim());
        if (failOn?.test(sql)) {
          throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
        }
        if (sql.includes('pg_get_constraintdef')) return { rows: [{ def: lockedDef }] };
        return { rows: [] };
      }),
      release: vi.fn(),
    };
    fakePool.connect.mockResolvedValue(client);
    fakePool.query.mockResolvedValue({ rows: [{ def: OLD_DEF }] });
  });

  const pool = () => fakePool as unknown as Pool;

  it('skips without locking when the constraint already permits memory', async () => {
    fakePool.query.mockResolvedValue({ rows: [{ def: NEW_DEF }] });
    await expect(upgradeMcpApiKeyScopeConstraint(pool())).resolves.toBe('ready');
    expect(fakePool.connect).not.toHaveBeenCalled();
    expect(getMcpKeyScopeMigrationStatus()).toBe('ready');
  });

  it('upgrades with a bounded lock, NOT VALID add, then separate validation', async () => {
    await expect(upgradeMcpApiKeyScopeConstraint(pool())).resolves.toBe('ready');
    expect(MCP_KEY_SCOPE_LOCK_TIMEOUT).toBe('5s');
    expect(clientSql).toEqual([
      'BEGIN',
      "SET LOCAL lock_timeout = '5s'",
      'LOCK TABLE mcp_api_keys IN ACCESS EXCLUSIVE MODE',
      expect.stringContaining('pg_get_constraintdef'),
      'ALTER TABLE mcp_api_keys DROP CONSTRAINT IF EXISTS mcp_api_keys_scope_check',
      "ALTER TABLE mcp_api_keys ADD CONSTRAINT mcp_api_keys_scope_check CHECK (scope IN ('read', 'full', 'memory')) NOT VALID",
      'COMMIT',
      'BEGIN',
      "SET LOCAL lock_timeout = '5s'",
      'ALTER TABLE mcp_api_keys VALIDATE CONSTRAINT mcp_api_keys_scope_check',
      'COMMIT',
    ]);
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('does not alter when another starter upgraded it before the lock was acquired', async () => {
    lockedDef = NEW_DEF;
    await expect(upgradeMcpApiKeyScopeConstraint(pool())).resolves.toBe('ready');
    expect(clientSql.some((sql) => sql.includes('DROP CONSTRAINT'))).toBe(false);
    expect(clientSql).toContain('COMMIT');
  });

  it.each([
    ['lock timeout', /^LOCK TABLE/],
    ['constraint add', /ADD CONSTRAINT/],
  ])('rolls back, reports failed and logs on %s failure', async (_label, pattern) => {
    failOn = pattern;
    await expect(upgradeMcpApiKeyScopeConstraint(pool())).resolves.toBe('failed');
    expect(getMcpKeyScopeMigrationStatus()).toBe('failed');
    expect(clientSql).toContain('ROLLBACK');
    expect(clientSql).not.toContain('COMMIT');
    expect(client.release).toHaveBeenCalledTimes(1);
    expect(dbLog.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      expect.stringContaining('memory-scoped MCP API keys are unavailable'),
    );
  });

  it('reports failed when the constraint cannot even be inspected', async () => {
    fakePool.query.mockRejectedValue(new Error('relation "mcp_api_keys" does not exist'));
    await expect(upgradeMcpApiKeyScopeConstraint(pool())).resolves.toBe('failed');
    expect(fakePool.connect).not.toHaveBeenCalled();
  });

  it('stays ready (constraint enforced) when only validation is deferred', async () => {
    failOn = /VALIDATE CONSTRAINT/;
    await expect(upgradeMcpApiKeyScopeConstraint(pool())).resolves.toBe('ready');
    expect(clientSql.slice(-1)).toEqual(['ROLLBACK']);
    expect(client.release).toHaveBeenCalledTimes(1);
    expect(dbLog.warn).toHaveBeenCalled();
  });

  it('runs the upgrade outside the table-init statement, even if init fails', async () => {
    process.env.POSTGRES_URL = 'postgres://test';
    initPool();
    delete process.env.POSTGRES_URL;
    fakePool.query
      .mockRejectedValueOnce(new Error('init failed'))
      .mockResolvedValueOnce({ rows: [{ def: NEW_DEF }] });
    await initDatabase();
    const [initSql] = fakePool.query.mock.calls[0];
    expect(initSql).toContain('CREATE TABLE IF NOT EXISTS mcp_api_keys');
    expect(initSql).toContain("CHECK (scope IN ('read', 'full', 'memory'))");
    expect(initSql).not.toMatch(/DROP CONSTRAINT|ADD CONSTRAINT/);
    expect(fakePool.query.mock.calls[1][0]).toContain('pg_get_constraintdef');
    expect(getMcpKeyScopeMigrationStatus()).toBe('ready');
  });
});
