import { createHash, timingSafeEqual } from 'node:crypto';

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

export function checkSameOrigin(req) {
  const method = String(req?.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return { ok: true };
  }
  const secFetchSite = getHeader(req, 'sec-fetch-site').toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return {
      ok: false,
      status: 403,
      code: 'cross_origin_forbidden',
      message: 'Cross-origin request to owner-only LifeOS action was blocked.',
    };
  }
  const origin = getHeader(req, 'origin');
  if (!origin) return { ok: true };

  let host = getHeader(req, 'host').toLowerCase();
  if (!host && req?.url) {
    try {
      host = new URL(req.url).host.toLowerCase();
    } catch (_) {
      host = '';
    }
  }
  let parsedOrigin;
  try {
    parsedOrigin = new URL(origin);
  } catch (_) {
    return {
      ok: false,
      status: 403,
      code: 'cross_origin_forbidden',
      message: 'Invalid Origin header for owner-only LifeOS action.',
    };
  }
  if (!host || parsedOrigin.host.toLowerCase() !== host) {
    return {
      ok: false,
      status: 403,
      code: 'cross_origin_forbidden',
      message: 'Request Origin does not match host.',
    };
  }
  return { ok: true };
}

function isOwnerIntrospectionPayload(data, expectedOwnerLogin) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, invalid: true };
  const principal = String(data.principal ?? data.auth?.principal ?? '').trim().toLowerCase();
  const role = String(data.role ?? data.auth?.role ?? '').trim().toLowerCase();
  const isOwnerFlag = data.isOwner === true || data.is_owner === true || data.owner === true || data.auth?.isOwner === true;
  const user = String(data.user ?? data.login ?? data.email ?? data.auth?.user ?? '').trim();

  if (principal === 'agent' || role === 'agent' || role === 'guest') {
    return { ok: false, invalid: false, reason: 'non_owner' };
  }

  const recognizedOwner = principal === 'operator' || role === 'owner' || isOwnerFlag;
  if (!recognizedOwner) {
    return { ok: false, invalid: false, reason: 'non_owner' };
  }

  if (expectedOwnerLogin && user) {
    if (!safeEqualText(user.toLowerCase(), expectedOwnerLogin.toLowerCase())) {
      return { ok: false, invalid: false, reason: 'non_owner' };
    }
  } else if (expectedOwnerLogin && !user) {
    return { ok: false, invalid: false, reason: 'non_owner' };
  }

  return { ok: true, ownerId: user || 'owner' };
}

/**
 * Fail-closed server-side owner authorization verifier for Cloud Catcher's LifeOS fallback.
 * Never grants access when unconfigured or when the verification backend is unreachable.
 */
export function createOwnerAuthorizer(options = {}) {
  const customVerify = typeof options.verifyOwner === 'function' ? options.verifyOwner : null;
  const authVerifyUrl = String(options.authVerifyUrl ?? process.env.LIFEOS_AUTH_VERIFY_URL ?? '').trim();
  const ownerLogin = String(options.ownerLogin ?? process.env.LIFEOS_OWNER_LOGIN ?? '').trim();
  const trustTailscaleHeader = options.trustTailscaleHeader !== undefined
    ? Boolean(options.trustTailscaleHeader)
    : String(process.env.LIFEOS_TRUST_TAILSCALE_HEADER ?? '') === '1';
  const ownerToken = String(options.ownerToken ?? process.env.LIFEOS_OWNER_TOKEN ?? '').trim();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Number(options.timeoutMs ?? 5_000);

  const hasStrategy = Boolean(customVerify || authVerifyUrl || (trustTailscaleHeader && ownerLogin) || ownerToken);

  return async function verifyOwner(req) {
    if (!hasStrategy) {
      return {
        ok: false,
        status: 503,
        code: 'auth_check_unavailable',
        message: 'LifeOS owner authorization verification is not configured on this server.',
      };
    }

    // Strategy 1: Explicit server-side verifier callback (used in integration tests and host adapters).
    if (customVerify) {
      let result;
      try {
        result = await customVerify(req);
      } catch (_) {
        return {
          ok: false,
          status: 503,
          code: 'auth_check_unavailable',
          message: 'Could not verify LifeOS owner authorization. Refusing billable request.',
        };
      }
      if (!result || typeof result !== 'object' || typeof result.ok !== 'boolean') {
        return {
          ok: false,
          status: 503,
          code: 'auth_check_unavailable',
          message: 'Owner authorization check returned an invalid response.',
        };
      }
      if (!result.ok) {
        return {
          ok: false,
          status: result.status || 403,
          code: result.code || (result.status === 401 ? 'owner_auth_required' : 'owner_only'),
          message: result.message || 'Only the LifeOS owner may request cloud suggestions.',
        };
      }
      const sameOrigin = result.authMode === 'owner_token' ? { ok: true } : checkSameOrigin(req);
      if (!sameOrigin.ok) return sameOrigin;
      return {
        ok: true,
        ownerId: String(result.ownerId || 'owner').slice(0, 128),
        authMode: String(result.authMode || 'lifeos_session'),
      };
    }

    // Strategy 2: Optional bearer owner token (strictly server-side secret, never from URL query params).
    const bearer = extractBearer(req);
    if (bearer && ownerToken) {
      if (safeEqualText(bearer, ownerToken)) {
        return { ok: true, ownerId: ownerLogin || 'owner', authMode: 'owner_token' };
      }
      return {
        ok: false,
        status: 403,
        code: 'owner_only',
        message: 'Invalid owner authorization credential.',
      };
    }

    // Strategy 3: LifeOS session introspection endpoint.
    if (authVerifyUrl) {
      const forwardHeaders = { Accept: 'application/json' };
      const cookie = getHeader(req, 'cookie');
      const authorization = getHeader(req, 'authorization');
      const tsLogin = getHeader(req, 'tailscale-user-login');
      if (cookie) forwardHeaders.Cookie = cookie;
      if (authorization) forwardHeaders.Authorization = authorization;
      if (tsLogin) forwardHeaders['Tailscale-User-Login'] = tsLogin;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let res;
      try {
        res = await fetchImpl(authVerifyUrl, {
          method: 'GET',
          headers: forwardHeaders,
          signal: controller.signal,
        });
      } catch (_) {
        return {
          ok: false,
          status: 503,
          code: 'auth_check_unavailable',
          message: 'Could not reach LifeOS authorization service. Refusing billable request.',
        };
      } finally {
        clearTimeout(timer);
      }

      if (res.status === 401) {
        return {
          ok: false,
          status: 401,
          code: 'owner_auth_required',
          message: 'Sign in to LifeOS as the owner to ask for cloud suggestions.',
        };
      }
      if (res.status === 403) {
        return {
          ok: false,
          status: 403,
          code: 'owner_only',
          message: 'Only the LifeOS owner can use Ask LifeOS suggestions.',
        };
      }
      if (!res.ok) {
        return {
          ok: false,
          status: 503,
          code: 'auth_check_unavailable',
          message: 'LifeOS authorization check failed. Refusing billable request.',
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
          message: 'LifeOS authorization response was invalid JSON.',
        };
      }

      const check = isOwnerIntrospectionPayload(data, ownerLogin);
      if (check.invalid) {
        return {
          ok: false,
          status: 503,
          code: 'auth_check_unavailable',
          message: 'LifeOS authorization response was malformed.',
        };
      }
      if (!check.ok) {
        return {
          ok: false,
          status: 403,
          code: 'owner_only',
          message: 'Only the LifeOS owner can use Ask LifeOS suggestions.',
        };
      }
      const sameOrigin = checkSameOrigin(req);
      if (!sameOrigin.ok) return sameOrigin;
      return { ok: true, ownerId: check.ownerId, authMode: 'lifeos_session' };
    }

    // Strategy 4: Trusted Tailscale identity header (only when explicitly enabled on server).
    if (trustTailscaleHeader && ownerLogin) {
      const tsLogin = getHeader(req, 'tailscale-user-login');
      if (!tsLogin) {
        return {
          ok: false,
          status: 401,
          code: 'owner_auth_required',
          message: 'Sign in to LifeOS as the owner to ask for cloud suggestions.',
        };
      }
      if (!safeEqualText(tsLogin.toLowerCase(), ownerLogin.toLowerCase())) {
        return {
          ok: false,
          status: 403,
          code: 'owner_only',
          message: 'Only the LifeOS owner can use Ask LifeOS suggestions.',
        };
      }
      const sameOrigin = checkSameOrigin(req);
      if (!sameOrigin.ok) return sameOrigin;
      return { ok: true, ownerId: tsLogin.toLowerCase(), authMode: 'lifeos_tailnet' };
    }

    // Strategy 5: Bearer-only ownerToken configured, missing bearer header.
    if (ownerToken) {
      return {
        ok: false,
        status: 401,
        code: 'owner_auth_required',
        message: 'Owner authorization is required to ask LifeOS for cloud suggestions.',
      };
    }

    return {
      ok: false,
      status: 503,
      code: 'auth_check_unavailable',
      message: 'LifeOS owner authorization verification is unavailable.',
    };
  };
}
