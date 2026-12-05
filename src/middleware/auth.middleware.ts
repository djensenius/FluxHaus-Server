import { NextFunction, Request, Response } from 'express';
import { createHash } from 'crypto';
import { AuthenticatedUser } from '../types/auth';
import { isOidcEnabled, validateBearerToken } from './oidc.middleware';
import {
  getMcpAuthConfig, getMcpMemoryAuthConfig, isDedicatedMcpToken, MCP_MEMORY_SCOPE, MCP_SCOPE,
  McpMemoryAuthConfig, McpScopeError, mcpResource, serverOrigin, verifyMcpMemoryToken, verifyMcpToken,
} from '../mcp-auth';
import {
  containsMcpApiKeyMarker, isMcpApiKeysEnabled, mcpApiKeyPublicId, validateMcpApiKey,
} from '../mcp-api-keys';
import { logEvent } from '../audit';
import { writePoint } from '../influx';
import logger from '../logger';

const authLogger = logger.child({ subsystem: 'auth' });

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    // eslint-disable-next-line no-shadow
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}

export function requireRole(...roles: string[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ message: 'Forbidden' });
    }
    return next();
  };
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const isMcpPath = (path: string | undefined): boolean => /^\/mcp\/?$/i.test(path || '');
export const isMcpMemoryPath = (path: string | undefined): boolean => /^\/mcp\/memory\/?$/i.test(path || '');

function logApiKeyRejection(req: Request, publicId: string | null, reason: string): void {
  authLogger.warn(
    {
      route: req.path,
      method: req.method,
      userAgent: req.headers['user-agent'],
      clientIP: req.ip,
      publicId,
      reason,
    },
    'MCP API key rejected',
  );
}

/**
 * Memory-only MCP endpoint. Accepts only memory-audience direct OIDC access
 * tokens with the fluxhaus:memory scope, or `memory`-scoped MCP API keys.
 * Never sessions, cookies, Basic auth, proxy tokens, or userinfo fallback.
 */
async function authenticateMcpMemory(req: Request, res: Response, next: NextFunction): Promise<void> {
  let config: McpMemoryAuthConfig | undefined;
  try {
    config = getMcpMemoryAuthConfig();
  } catch {
    config = undefined;
  }
  // Challenge is built only from configuration, never from request headers.
  const challenge = config
    ? `Bearer resource_metadata="${new URL(config.resource).origin}/.well-known/oauth-protected-resource/mcp/memory"`
    : 'Bearer';
  const authHeader = req.headers.authorization || '';

  if (containsMcpApiKeyMarker(authHeader)) {
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    const publicId = mcpApiKeyPublicId(token);
    const enabled = isMcpApiKeysEnabled();
    const key = enabled && publicId ? await validateMcpApiKey(token) : null;
    if (key && key.scope === 'memory') {
      req.user = {
        role: 'admin',
        username: key.owner_username,
        sub: key.owner_sub,
        issuer: key.owner_issuer ?? undefined,
        authMethod: 'mcp_api_key',
        mcpAccess: 'memory',
        mcpKeyId: key.id,
      };
      authLogger.debug({ publicId, scope: key.scope }, 'MCP memory API key auth success');
      next();
      return;
    }
    if (key) {
      logApiKeyRejection(req, publicId, 'scope_not_allowed');
      res.status(403).json({ message: 'MCP API key scope not allowed on this endpoint' });
      return;
    }
    logApiKeyRejection(req, publicId, !enabled ? 'mcp_api_keys_disabled' : (publicId ? 'invalid_key' : 'malformed_key'));
    res.setHeader('WWW-Authenticate', challenge);
    res.status(401).json({ message: 'Unauthorized' });
    return;
  }

  // OAuth on the memory endpoint fails closed without valid configuration.
  if (!config) {
    res.status(503).json({ message: 'MCP memory authentication not configured' });
    return;
  }

  if (authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7);
    let claims;
    try {
      claims = await verifyMcpMemoryToken(token, config);
    } catch (error) {
      if (error instanceof McpScopeError) {
        res.setHeader('WWW-Authenticate', `${challenge}, error="insufficient_scope", scope="${MCP_MEMORY_SCOPE}"`);
        res.status(403).json({ message: 'Insufficient scope' });
        return;
      }
      res.status(503).json({ message: 'MCP memory authentication not configured' });
      return;
    }
    if (claims) {
      req.user = {
        role: 'admin',
        username: claims.preferred_username || claims.name || claims.email || claims.sub,
        sub: claims.sub,
        email: claims.email,
        name: claims.name,
        issuer: claims.oidcIssuer,
        authMethod: 'mcp_memory_oauth',
        mcpAccess: 'memory',
      };
      authLogger.debug({ username: req.user.username }, 'MCP memory token auth success');
      next();
      return;
    }
    authLogger.warn(
      {
        route: req.path,
        method: req.method,
        userAgent: req.headers['user-agent'],
        clientIP: req.ip,
        tokenHashPrefix: createHash('sha256').update(token).digest('hex').slice(0, 12),
      },
      'MCP memory bearer token rejected',
    );
  }

  res.setHeader('WWW-Authenticate', challenge);
  res.status(401).json({ message: 'Unauthorized' });
}

/**
 * Block all state-mutating requests from non-OIDC users (no `sub` claim).
 * Safe methods (GET, HEAD, OPTIONS) and explicitly excluded paths are allowed.
 */
export function requireOidcForMutations(excludePaths: string[] = []) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (SAFE_METHODS.has(req.method)) return next();
    if (excludePaths.some((p) => req.path === p || req.path.startsWith(`${p}/`))) {
      return next();
    }
    if (!req.user?.sub) {
      return res.status(403).json({ error: 'OIDC authentication required' });
    }
    return next();
  };
}

export async function authMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  // OPTIONS (CORS preflight) is never authenticated
  if (req.method === 'OPTIONS') {
    next();
    return;
  }

  if (isMcpMemoryPath(req.path)) {
    await authenticateMcpMemory(req, res, next);
    return;
  }

  // MCP HTTP is protected by audience-bound MCP Bearer tokens only. Do not
  // accept browser cookies, sessions, or generic OIDC access tokens on /mcp.
  if (isMcpPath(req.path)) {
    let config;
    try {
      config = getMcpAuthConfig();
    } catch {
      res.status(503).json({ message: 'MCP authentication not configured' });
      return;
    }
    const origin = config.mode === 'oidc' ? new URL(config.resource).origin : serverOrigin(req);
    const challenge = `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`;
    const authHeader = req.headers.authorization || '';
    if (containsMcpApiKeyMarker(authHeader)) {
      // Scoped MCP API keys (and any malformed case/whitespace variant) never
      // reach JWT/userinfo validation; only the exact format can validate.
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
      const publicId = mcpApiKeyPublicId(token);
      const enabled = isMcpApiKeysEnabled();
      const key = enabled && publicId ? await validateMcpApiKey(token) : null;
      if (key && key.scope === 'memory') {
        // Memory keys are valid only on /mcp/memory.
        logApiKeyRejection(req, publicId, 'scope_not_allowed');
        res.status(403).json({ message: 'MCP API key scope not allowed on this endpoint' });
        return;
      }
      if (key) {
        req.user = {
          role: 'admin',
          username: key.owner_username,
          sub: key.owner_sub,
          issuer: key.owner_issuer ?? undefined,
          authMethod: 'mcp_api_key',
          mcpAccess: key.scope,
          mcpKeyId: key.id,
        };
        authLogger.debug({ publicId, scope: key.scope }, 'MCP API key auth success');
        next();
        return;
      }
      authLogger.warn(
        {
          route: req.path,
          method: req.method,
          userAgent: req.headers['user-agent'],
          clientIP: req.ip,
          publicId,
          reason: !enabled ? 'mcp_api_keys_disabled' : (publicId ? 'invalid_key' : 'malformed_key'),
        },
        'MCP API key rejected',
      );
      res.setHeader('WWW-Authenticate', challenge);
      res.status(401).json({ message: 'Unauthorized' });
      return;
    }
    if (authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7);
      let mcpClaims;
      try {
        mcpClaims = await verifyMcpToken(token, mcpResource(req, config), config);
      } catch (error) {
        if (error instanceof McpScopeError) {
          res.setHeader('WWW-Authenticate', `${challenge}, error="insufficient_scope", scope="${MCP_SCOPE}"`);
          res.status(403).json({ message: 'Insufficient scope' });
          return;
        }
        res.status(503).json({ message: 'MCP authentication not configured' });
        return;
      }
      if (mcpClaims) {
        req.user = {
          role: 'admin',
          username: mcpClaims.preferred_username
            || mcpClaims.name
            || mcpClaims.email
            || mcpClaims.sub,
          sub: mcpClaims.sub,
          email: mcpClaims.email,
          name: mcpClaims.name,
          issuer: mcpClaims.oidcIssuer,
        };
        authLogger.debug({ username: req.user.username }, 'MCP token auth success');
        next();
        return;
      }
      authLogger.warn(
        {
          route: req.path,
          method: req.method,
          userAgent: req.headers['user-agent'],
          clientIP: req.ip,
          tokenHashPrefix: createHash('sha256').update(token).digest('hex').slice(0, 12),
        },
        'MCP bearer token rejected',
      );
    }

    res.setHeader('WWW-Authenticate', challenge);
    res.status(401).json({ message: 'Unauthorized' });
    return;
  }

  // Never let the legacy REST validator's userinfo fallback accept MCP JWTs
  // or MCP API keys (which must never be sent to the IdP). This is rejection
  // only, including unsigned/malformed-signature JWTs, regardless of config.
  const bearer = req.headers.authorization;
  if (containsMcpApiKeyMarker(bearer)
    || (bearer?.startsWith('Bearer ') && isDedicatedMcpToken(bearer.slice(7)))) {
    res.status(401).json({ message: 'Unauthorized' });
    return;
  }

  // 1. Check signed auth cookie (set by OIDC callback — immediate, reliable)
  if (req.signedCookies?.auth_user) {
    try {
      const cookieUser = JSON.parse(req.signedCookies.auth_user);
      if (cookieUser.username && cookieUser.role) {
        req.user = cookieUser;
        // Populate session for server-side tracking (non-blocking)
        if (req.session && !req.session.user) {
          req.session.user = cookieUser;
        }
        next();
        return;
      }
    } catch {
      // invalid cookie — fall through
    }
  }

  // 2. Check session (fallback — server-side session store)
  if (req.session?.user) {
    req.user = req.session.user;
    next();
    return;
  }

  // 3. Try Bearer token → MCP JWT first, then OIDC
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7);

    // 3a. OIDC Bearer token validation
    const claims = await validateBearerToken(token);
    if (claims) {
      req.user = {
        role: 'admin',
        username: claims.preferred_username || claims.email || claims.sub,
        sub: claims.sub,
        email: claims.email,
        issuer: claims.issuer,
      };
      authLogger.debug({ username: req.user.username }, 'OIDC auth success');
      next();
      return;
    }
    // Token was rejected by both MCP and OIDC — log context for debugging
    authLogger.warn(
      {
        route: req.path,
        method: req.method,
        userAgent: req.headers['user-agent'],
        clientIP: req.ip,
        tokenHashPrefix: createHash('sha256').update(token).digest('hex').slice(0, 12),
      },
      'Bearer token rejected by both MCP and OIDC validators',
    );
  }

  // 3. Basic auth fallback for demo/rhizome users
  if (authHeader.startsWith('Basic ')) {
    const encoded = authHeader.slice(6);
    const decoded = Buffer.from(encoded, 'base64').toString('utf8');
    const [username, password] = decoded.split(':', 2);

    if (process.env.RHIZOME_PASSWORD && username === 'rhizome' && password === process.env.RHIZOME_PASSWORD) {
      req.user = { role: 'rhizome', username: 'rhizome' };
      next();
      return;
    }
    if (process.env.DEMO_PASSWORD && username === 'demo' && password === process.env.DEMO_PASSWORD) {
      req.user = { role: 'demo', username: 'demo' };
      next();
      return;
    }
    // Legacy admin basic auth (for backward compat during transition)
    if (process.env.BASIC_AUTH_PASSWORD && username === 'admin' && password === process.env.BASIC_AUTH_PASSWORD) {
      req.user = { role: 'admin', username: 'admin' };
      next();
      return;
    }
  }

  // 4. Browser request with OIDC enabled → redirect to login
  // Skip redirect for /auth/* paths to prevent infinite loops
  const acceptsHtml = req.headers.accept?.includes('text/html');
  if (acceptsHtml && isOidcEnabled() && !authHeader && !req.path.startsWith('/auth/')) {
    res.redirect('/auth/login');
    return;
  }

  // 5. No valid auth (API clients get 401)
  const hasBearerToken = authHeader.startsWith('Bearer ');
  let reason = 'no_credentials';
  if (hasBearerToken) {
    reason = 'token_rejected';
  } else if (authHeader) {
    reason = 'invalid_credentials';
  }
  let authPath = 'none';
  if (hasBearerToken) {
    authPath = 'bearer→mcp_miss→oidc_miss';
  } else if (authHeader) {
    authPath = 'basic→miss';
  }
  const authFailureLog = {
    route: req.path,
    method: req.method,
    reason,
    hasBearer: hasBearerToken,
    tokenHashPrefix: hasBearerToken
      ? createHash('sha256').update(authHeader.slice(7)).digest('hex').slice(0, 12)
      : undefined,
    userAgent: req.headers['user-agent'],
    clientIP: req.ip,
    authPath,
  };
  if (reason === 'token_rejected') {
    authLogger.warn(authFailureLog, 'Auth failed — returning 401');
  } else {
    authLogger.info(authFailureLog, 'Auth failed — returning 401');
  }
  logEvent({
    role: 'anonymous',
    action: 'auth_failed',
    route: req.path,
    method: req.method,
    ip: req.ip,
    details: { reason },
  }).catch(() => {});
  writePoint('auth', { count: 1 }, { result: 'failed', reason });

  // RFC 9728 — include resource_metadata pointer for MCP clients
  const origin = serverOrigin(req);
  const resourceMetadata = `${origin}/.well-known/oauth-protected-resource`;
  res.setHeader(
    'WWW-Authenticate',
    `Bearer resource_metadata="${resourceMetadata}"`,
  );
  res.status(401).json({ message: 'Unauthorized' });
}
