/**
 * Shared MCP auth utilities used by both the OAuth router and auth middleware.
 * Extracted to avoid circular dependencies.
 */
import { createRemoteJWKSet, decodeJwt, JWTPayload, jwtVerify } from 'jose';

export const MCP_SCOPE = 'fluxhaus:mcp';
/** Scope for the memory-only MCP endpoint (/mcp/memory). */
export const MCP_MEMORY_SCOPE = 'fluxhaus:memory';

export class McpConfigurationError extends Error {}
export class McpScopeError extends Error {}

type McpAuthConfig = { mode: 'proxy' } | { mode: 'oidc'; issuer: string; resource: string };

/** Do not normalize operator input: issuer (including its slash) is an identity. */
function trustedUrl(raw: string | undefined): URL {
  if (!raw || !/^https?:\/\//.test(raw)) throw new McpConfigurationError();
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new McpConfigurationError();
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.href !== raw && url.href !== `${raw}/`)
      || url.username || url.password || raw.includes('?') || raw.includes('#')
      || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) {
    throw new McpConfigurationError();
  }
  return url;
}

export function getMcpAuthConfig(): McpAuthConfig {
  const mode = process.env.MCP_AUTH_MODE ?? 'proxy';
  if (mode === 'proxy') return { mode };
  if (mode !== 'oidc') throw new McpConfigurationError();
  trustedUrl(process.env.MCP_ISSUER_URL);
  const resource = trustedUrl(process.env.MCP_RESOURCE_URL);
  if (resource.pathname !== '/mcp') throw new McpConfigurationError();
  return { mode, issuer: process.env.MCP_ISSUER_URL as string, resource: resource.href };
}

export interface McpMemoryAuthConfig { issuer: string; resource: string }

/**
 * Direct OIDC configuration for the memory-only endpoint. Same strictness as
 * the /mcp direct mode; the resource path must be exactly /mcp/memory.
 */
export function getMcpMemoryAuthConfig(): McpMemoryAuthConfig {
  trustedUrl(process.env.MCP_MEMORY_ISSUER_URL);
  const resource = trustedUrl(process.env.MCP_MEMORY_RESOURCE_URL);
  if (resource.pathname !== '/mcp/memory') throw new McpConfigurationError();
  return { issuer: process.env.MCP_MEMORY_ISSUER_URL as string, resource: resource.href };
}

type DiscoveryEntry = {
  expiresAt: number;
  lookup: Promise<ReturnType<typeof createRemoteJWKSet>>;
};

// Keyed by exact issuer; only operator-configured issuers are ever looked up.
const discoveryCache = new Map<string, DiscoveryEntry>();

/** Only the dedicated, operator-configured issuer may supply the JWKS location. */
async function issuerKeys(issuer: string) {
  let entry = discoveryCache.get(issuer);
  if (!entry || entry.expiresAt <= Date.now()) {
    const lookup = (async () => {
      const response = await fetch(`${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`, {
        signal: AbortSignal.timeout(5000),
        redirect: 'error',
      });
      if (!response.ok) throw new Error('MCP discovery unavailable');
      const metadata = await response.json() as { issuer?: unknown; jwks_uri?: unknown };
      if (metadata.issuer !== issuer || typeof metadata.jwks_uri !== 'string') {
        throw new Error('MCP discovery mismatch');
      }
      const jwksUrl = trustedUrl(metadata.jwks_uri);
      return createRemoteJWKSet(jwksUrl, {
        timeoutDuration: 5000,
        cooldownDuration: 30_000,
        cacheMaxAge: 300_000,
      });
    })();
    entry = { expiresAt: Date.now() + 300_000, lookup };
    discoveryCache.set(issuer, entry);
    // A failed discovery must not poison subsequent attempts, nor clear newer lookups.
    lookup.catch(() => {
      if (discoveryCache.get(issuer)?.lookup === lookup) discoveryCache.delete(issuer);
    });
  }
  return entry.lookup;
}

/**
 * Deny-only decoding: dedicated MCP and memory tokens must never reach legacy
 * userinfo auth.
 */
export function isDedicatedMcpToken(token: string): boolean {
  try {
    const payload = decodeJwt(token);
    const issuers = [process.env.MCP_ISSUER_URL, process.env.MCP_MEMORY_ISSUER_URL];
    const resources = [process.env.MCP_RESOURCE_URL, process.env.MCP_MEMORY_RESOURCE_URL];
    return issuers.some((issuer) => issuer && payload.iss === issuer)
      || resources.some((resource) => resource && (payload.aud === resource
        || (Array.isArray(payload.aud) && payload.aud.includes(resource))));
  } catch {
    return false;
  }
}

/** Public development fallback for SESSION_SECRET — never safe in production. */
export const DEV_SESSION_SECRET = 'fluxhaus-dev-secret';

/** HMAC key for signing/verifying self-issued MCP access tokens. */
export function getMcpSigningKey(): Uint8Array {
  const secret = process.env.SESSION_SECRET || DEV_SESSION_SECRET;
  return new TextEncoder().encode(secret);
}

/** Derive the server's public origin from an Express request. */
export function serverOrigin(
  req: { protocol: string; get(name: string): string | undefined },
): string {
  const proto = process.env.NODE_ENV === 'production'
    ? 'https' : req.protocol;
  return `${proto}://${req.get('host')}`;
}

/** Canonical OAuth resource identifier for this server's MCP endpoint. */
export function mcpResource(
  req: { protocol: string; get(name: string): string | undefined },
  config: McpAuthConfig = getMcpAuthConfig(),
): string {
  if (config.mode === 'oidc') return config.resource;
  return `${serverOrigin(req)}/mcp`;
}

export interface McpTokenClaims {
  sub: string;
  email?: string;
  preferred_username?: string;
  name?: string;
  /**
   * Exact validating issuer in direct mode, or original OIDC issuer recorded
   * by the proxy. Undefined for proxy tokens minted without one.
   */
  oidcIssuer?: string;
}

/**
 * Verify an asymmetric access JWT from an operator-configured issuer with an
 * exact audience and required scope. Invalid tokens return null; a verified
 * token lacking the scope throws McpScopeError.
 */
async function verifyDirectAccessToken(
  token: string,
  issuer: string,
  resource: string,
  requiredScope: string,
): Promise<McpTokenClaims | null> {
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, await issuerKeys(issuer), {
      algorithms: ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'ES512', 'EdDSA'],
      issuer,
      audience: resource,
      requiredClaims: ['iss', 'aud', 'exp', 'sub'],
    }));
    if (typeof payload.sub !== 'string' || !payload.sub.trim()) return null;
  } catch {
    return null;
  }
  // Only report insufficient scope after validating signature and identity.
  if (typeof payload.scope !== 'string'
      || !/^[\x21\x23-\x5B\x5D-\x7E]+(?: [\x21\x23-\x5B\x5D-\x7E]+)*$/.test(payload.scope)
      || !payload.scope.split(' ').includes(requiredScope)) throw new McpScopeError();
  return {
    sub: payload.sub,
    email: typeof payload.email === 'string' ? payload.email : undefined,
    preferred_username: typeof payload.preferred_username === 'string' ? payload.preferred_username : undefined,
    name: typeof payload.name === 'string' ? payload.name : undefined,
    oidcIssuer: issuer,
  };
}

/**
 * Verify only the configured mode's JWTs. Proxy tokens remain audience-bound
 * to the request's resource; direct tokens use only operator configuration.
 * Invalid tokens return null; configuration and verified scope failures throw.
 */
export async function verifyMcpToken(
  token: string,
  expectedResource: string,
  config: McpAuthConfig = getMcpAuthConfig(),
): Promise<McpTokenClaims | null> {
  if (config.mode === 'oidc') return verifyDirectAccessToken(token, config.issuer, config.resource, MCP_SCOPE);
  try {
    const issuer = new URL(expectedResource).origin;
    const { payload } = await jwtVerify(token, getMcpSigningKey(), {
      audience: expectedResource,
      issuer,
    });
    if (payload.sub && (payload as JWTPayload & { type?: string }).type === 'mcp') {
      const oidcIss = (payload as JWTPayload & { oidc_iss?: unknown }).oidc_iss;
      return {
        sub: payload.sub as string,
        email: (payload as JWTPayload & { email?: string }).email,
        preferred_username: (payload as JWTPayload & { preferred_username?: string }).preferred_username,
        oidcIssuer: typeof oidcIss === 'string' && oidcIss ? oidcIss : undefined,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Verify a memory-only access JWT: direct OIDC only (never proxy tokens),
 * exact MCP_MEMORY_ISSUER_URL issuer, MCP_MEMORY_RESOURCE_URL audience and
 * the fluxhaus:memory scope. Invalid tokens return null; scope failures throw.
 */
export async function verifyMcpMemoryToken(
  token: string,
  config: McpMemoryAuthConfig = getMcpMemoryAuthConfig(),
): Promise<McpTokenClaims | null> {
  return verifyDirectAccessToken(token, config.issuer, config.resource, MCP_MEMORY_SCOPE);
}
