import { createHash, timingSafeEqual } from 'node:crypto';
import { CLOUDS_READ_SCOPE } from '../src/mcp-contract.js';
import { checkSameOrigin, createOwnerAuthorizer } from './lifeos-auth.mjs';

const QUERY_CREDENTIAL_PARAMS = Object.freeze(['token', 'access_token', 'api_key', 'bearer']);

function safeEqualText(a, b) {
  const hashA = createHash('sha256').update(String(a ?? ''), 'utf8').digest();
  const hashB = createHash('sha256').update(String(b ?? ''), 'utf8').digest();
  return timingSafeEqual(hashA, hashB);
}

function getHeader(req, name) {
  if (!req?.headers) return '';
  if (typeof req.headers.get === 'function') {
    return String(req.headers.get(name) || '').trim();
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(req.headers)) {
    if (k.toLowerCase() === target) {
      return Array.isArray(v) ? String(v[0] || '').trim() : String(v || '').trim();
    }
  }
  return '';
}

function extractBearer(req) {
  const auth = getHeader(req, 'authorization');
  if (!auth.toLowerCase().startsWith('bearer ')) return '';
  return auth.slice(7).trim();
}

function hasQueryCredential(req) {
  if (!req?.url) return false;
  try {
    const parsed = new URL(req.url, 'http://localhost');
    return QUERY_CREDENTIAL_PARAMS.some(param => parsed.searchParams.has(param));
  } catch (_) {
    return false;
  }
}

function normalizeScopes(raw) {
  if (Array.isArray(raw)) {
    return raw
      .filter(item => typeof item === 'string')
      .map(item => item.trim())
      .filter(Boolean);
  }
  if (typeof raw === 'string') {
    return raw
      .split(/[\s,]+/)
      .map(item => item.trim())
      .filter(Boolean);
  }
  return [];
}

function parseScopedTokens(rawInput) {
  if (!rawInput) return [];
  let source = rawInput;
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (!trimmed) return [];
    try {
      source = JSON.parse(trimmed);
    } catch (_) {
      return [];
    }
  }
  const entries = Array.isArray(source)
    ? source
    : (source && typeof source === 'object')
      ? Object.entries(source).map(([token, meta]) => ({ token, ...(meta && typeof meta === 'object' ? meta : {}) }))
      : [];
  const out = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const token = typeof entry.token === 'string' ? entry.token.trim() : '';
    const userId = typeof entry.userId === 'string' ? entry.userId.trim() : String(entry.user_id || '').trim();
    if (!token) continue;
    out.push({
      token,
      userId,
      scopes: normalizeScopes(entry.scopes ?? entry.scope),
      expiresAt: entry.expiresAt ?? entry.expires_at ?? null,
    });
  }
  return out;
}

function narrowReadOnlyResult(userId, authMode) {
  return {
    ok: true,
    userId: String(userId).slice(0, 128),
    authMode,
    scopes: [CLOUDS_READ_SCOPE],
    readOnly: true,
  };
}

function insufficientScopeResult(message = `Scope "${CLOUDS_READ_SCOPE}" is required for the Cloud Catcher read-only MCP connector.`) {
  return {
    ok: false,
    status: 403,
    code: 'insufficient_scope',
    message,
    wwwAuthenticate: `Bearer error="insufficient_scope", scope="${CLOUDS_READ_SCOPE}"`,
  };
}

function authRequiredResult(message = `Bearer authorization with scope "${CLOUDS_READ_SCOPE}" is required.`) {
  return {
    ok: false,
    status: 401,
    code: 'auth_required',
    message,
    wwwAuthenticate: `Bearer realm="cloud-catcher-mcp", scope="${CLOUDS_READ_SCOPE}"`,
  };
}

function isExpired(expiresAt, nowMs) {
  if (expiresAt === undefined || expiresAt === null || expiresAt === '') return false;
  const parsed = typeof expiresAt === 'number' ? expiresAt : Date.parse(String(expiresAt));
  if (!Number.isFinite(parsed)) return true;
  return parsed <= nowMs;
}

/**
 * Fail-closed identity & scope authorizer for the read-only Cloud Catcher MCP connector.
 * Every permitted request carries an explicit user identity and is narrowed to `clouds:read`.
 */
export function createMcpAuthorizer(options = {}) {
  const customVerify = typeof options.verifyPrincipal === 'function' ? options.verifyPrincipal : null;
  const scopedTokens = parseScopedTokens(options.scopedTokens ?? process.env.MCP_SCOPED_TOKENS_JSON ?? '');
  const introspectionUrl = String(options.introspectionUrl ?? process.env.LIFEOS_MCP_INTROSPECT_URL ?? '').trim();
  const expectedOwnerLogin = String(options.expectedOwnerLogin ?? process.env.LIFEOS_OWNER_LOGIN ?? '').trim();
  const allowOwnerSession = Boolean(options.allowOwnerSession);
  const ownerSessionScopes = normalizeScopes(options.ownerSessionScopes ?? [CLOUDS_READ_SCOPE]);
  const ownerAuthorizer = allowOwnerSession
    ? (typeof options.ownerAuthorizer === 'function'
      ? options.ownerAuthorizer
      : createOwnerAuthorizer({
        verifyOwner: options.verifyOwner,
        authVerifyUrl: options.authVerifyUrl,
        ownerLogin: options.ownerLogin ?? expectedOwnerLogin,
        trustTailscaleHeader: options.trustTailscaleHeader,
        ownerToken: options.ownerToken,
        fetchImpl: options.fetchImpl,
        timeoutMs: options.timeoutMs,
      }))
    : null;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Number(options.timeoutMs ?? 5_000);
  const nowFn = options.nowFn ?? (() => Date.now());

  const hasStrategy = Boolean(customVerify || scopedTokens.length > 0 || introspectionUrl || ownerAuthorizer);

  return async function verifyPrincipal(req) {
    if (hasQueryCredential(req)) {
      return {
        ok: false,
        status: 401,
        code: 'query_token_forbidden',
        message: 'Credentials in URL query parameters are forbidden. Use the Authorization header.',
        wwwAuthenticate: `Bearer realm="cloud-catcher-mcp", error="invalid_request", scope="${CLOUDS_READ_SCOPE}"`,
      };
    }

    if (!hasStrategy) {
      return {
        ok: false,
        status: 503,
        code: 'auth_check_unavailable',
        message: 'MCP authentication and scope verification are not configured on this server.',
      };
    }

    // Strategy 1: Explicit server-side principal verifier callback.
    if (customVerify) {
      let result;
      try {
        result = await customVerify(req);
      } catch (_) {
        return {
          ok: false,
          status: 503,
          code: 'auth_check_unavailable',
          message: 'MCP authorization check failed. Refusing request.',
        };
      }
      if (!result || typeof result !== 'object' || typeof result.ok !== 'boolean') {
        return {
          ok: false,
          status: 503,
          code: 'auth_check_unavailable',
          message: 'MCP authorization check returned an invalid response.',
        };
      }
      if (!result.ok) {
        const status = result.status || 403;
        return {
          ok: false,
          status,
          code: result.code || (status === 401 ? 'auth_required' : 'forbidden'),
          message: result.message || 'MCP authorization denied.',
          ...(status === 401 ? { wwwAuthenticate: `Bearer realm="cloud-catcher-mcp", scope="${CLOUDS_READ_SCOPE}"` } : {}),
        };
      }
      const userId = String(result.userId ?? result.user ?? '').trim();
      if (!userId) {
        return {
          ok: false,
          status: 403,
          code: 'invalid_identity',
          message: 'Authenticated principal must include an explicit user identity.',
        };
      }
      if (expectedOwnerLogin && !safeEqualText(userId.toLowerCase(), expectedOwnerLogin.toLowerCase())) {
        return {
          ok: false,
          status: 403,
          code: 'owner_only',
          message: 'Authenticated user is not authorized for this Cloud Catcher atlas.',
        };
      }
      const scopes = normalizeScopes(result.scopes ?? result.scope);
      if (!scopes.includes(CLOUDS_READ_SCOPE)) {
        return insufficientScopeResult();
      }
      const authMode = String(result.authMode || 'mcp_bearer');
      if (authMode !== 'mcp_bearer' && authMode !== 'scoped_token' && authMode !== 'oauth_introspection') {
        const sameOrigin = checkSameOrigin(req);
        if (!sameOrigin.ok) return sameOrigin;
      }
      return narrowReadOnlyResult(userId, authMode);
    }

    // Strategy 2: Configured scoped bearer tokens (constant-time SHA-256 comparison).
    const bearer = extractBearer(req);
    if (bearer && scopedTokens.length > 0) {
      let matched = null;
      for (const entry of scopedTokens) {
        if (safeEqualText(bearer, entry.token)) {
          matched = entry;
        }
      }
      if (!matched) {
        return {
          ok: false,
          status: 401,
          code: 'invalid_token',
          message: 'Invalid bearer credential.',
          wwwAuthenticate: `Bearer realm="cloud-catcher-mcp", error="invalid_token", scope="${CLOUDS_READ_SCOPE}"`,
        };
      }
      if (isExpired(matched.expiresAt, nowFn())) {
        return {
          ok: false,
          status: 401,
          code: 'token_expired',
          message: 'Bearer credential has expired.',
          wwwAuthenticate: `Bearer realm="cloud-catcher-mcp", error="invalid_token", scope="${CLOUDS_READ_SCOPE}"`,
        };
      }
      if (!matched.userId) {
        return {
          ok: false,
          status: 403,
          code: 'invalid_identity',
          message: 'Scoped token is missing an explicit user identity.',
        };
      }
      if (expectedOwnerLogin && !safeEqualText(matched.userId.toLowerCase(), expectedOwnerLogin.toLowerCase())) {
        return {
          ok: false,
          status: 403,
          code: 'owner_only',
          message: 'Token identity is not authorized for this Cloud Catcher atlas.',
        };
      }
      if (!matched.scopes.includes(CLOUDS_READ_SCOPE)) {
        return insufficientScopeResult();
      }
      return narrowReadOnlyResult(matched.userId, 'scoped_token');
    }

    // Strategy 3: OAuth 2.1 / LifeOS token introspection endpoint.
    if (introspectionUrl) {
      const forwardHeaders = { Accept: 'application/json' };
      const authHeader = getHeader(req, 'authorization');
      const cookie = getHeader(req, 'cookie');
      const tsLogin = getHeader(req, 'tailscale-user-login');
      if (authHeader) forwardHeaders.Authorization = authHeader;
      if (cookie) forwardHeaders.Cookie = cookie;
      if (tsLogin) forwardHeaders['Tailscale-User-Login'] = tsLogin;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let res;
      try {
        res = await fetchImpl(introspectionUrl, {
          method: 'GET',
          headers: forwardHeaders,
          signal: controller.signal,
        });
      } catch (_) {
        return {
          ok: false,
          status: 503,
          code: 'auth_check_unavailable',
          message: 'Could not reach MCP authorization introspection endpoint.',
        };
      } finally {
        clearTimeout(timer);
      }

      if (res.status === 401) {
        return authRequiredResult();
      }
      if (res.status === 403) {
        return {
          ok: false,
          status: 403,
          code: 'forbidden',
          message: 'Authorization service denied access to Cloud Catcher MCP.',
        };
      }
      if (!res.ok) {
        return {
          ok: false,
          status: 503,
          code: 'auth_check_unavailable',
          message: 'MCP authorization introspection returned an unexpected status.',
        };
      }

      let data;
      try {
        data = await res.json();
      } catch (_) {
        return {
          ok: false,
          status: 503,
          code: 'auth_check_unavailable',
          message: 'MCP authorization introspection returned invalid JSON.',
        };
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return {
          ok: false,
          status: 503,
          code: 'auth_check_unavailable',
          message: 'MCP authorization introspection response was malformed.',
        };
      }
      if (data.active === false) {
        return {
          ok: false,
          status: 401,
          code: 'invalid_token',
          message: 'Presented token is inactive or revoked.',
          wwwAuthenticate: `Bearer realm="cloud-catcher-mcp", error="invalid_token", scope="${CLOUDS_READ_SCOPE}"`,
        };
      }
      const userId = String(
        data.sub ?? data.userId ?? data.user ?? data.login ?? data.email ?? data.auth?.user ?? '',
      ).trim();
      if (!userId) {
        return {
          ok: false,
          status: 403,
          code: 'invalid_identity',
          message: 'Introspection response is missing an explicit user identity.',
        };
      }
      if (expectedOwnerLogin && !safeEqualText(userId.toLowerCase(), expectedOwnerLogin.toLowerCase())) {
        return {
          ok: false,
          status: 403,
          code: 'owner_only',
          message: 'Authenticated user is not authorized for this Cloud Catcher atlas.',
        };
      }
      const scopes = normalizeScopes(data.scopes ?? data.scope ?? data.auth?.scopes ?? data.auth?.scope);
      if (!scopes.includes(CLOUDS_READ_SCOPE)) {
        return insufficientScopeResult();
      }
      if (!authHeader) {
        const sameOrigin = checkSameOrigin(req);
        if (!sameOrigin.ok) return sameOrigin;
      }
      return narrowReadOnlyResult(userId, authHeader ? 'oauth_introspection' : 'lifeos_session');
    }

    // Strategy 4: Optional owner session delegation (only when explicitly enabled).
    if (ownerAuthorizer) {
      const ownerResult = await ownerAuthorizer(req);
      if (!ownerResult?.ok) {
        const status = ownerResult?.status || 503;
        return {
          ok: false,
          status,
          code: ownerResult?.code || 'auth_check_unavailable',
          message: ownerResult?.message || 'Owner authorization required.',
          ...(status === 401 ? { wwwAuthenticate: `Bearer realm="cloud-catcher-mcp", scope="${CLOUDS_READ_SCOPE}"` } : {}),
        };
      }
      if (!ownerSessionScopes.includes(CLOUDS_READ_SCOPE)) {
        return insufficientScopeResult();
      }
      return narrowReadOnlyResult(ownerResult.ownerId || 'owner', ownerResult.authMode || 'lifeos_session');
    }

    return authRequiredResult();
  };
}
