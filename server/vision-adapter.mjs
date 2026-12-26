import { createHash } from 'node:crypto';
import { stripJpegMetadata } from '../src/exif.js';
import {
  DEFAULT_VISION_MODEL,
  OPENAI_VISION_RESPONSE_SCHEMA,
  VISION_SCHEMA_VERSION,
  estimateVisionCost,
  validateVisionSuggestions,
} from '../src/vision-schema.js';
import { createOwnerAuthorizer } from './lifeos-auth.mjs';
import { BudgetStoreError, createFileVisionBudgetStore } from './vision-budget-store.mjs';

export const LIFEOS_VISION_ENDPOINT = '/api/lifeos/cloud-suggestions';
export const LEGACY_VISION_ENDPOINT = '/.netlify/functions/suggest-clouds';

const SYSTEM_PROMPT = [
  'You are a careful WMO Level-1 cloud identification assistant for Cloud Catcher.',
  'Analyze the sky photo and propose up to 6 distinct visible cloud regions as normalized rectangles (x, y, width, height in 0..1 from top-left).',
  'Use only the 10 cloud genera IDs: cirrus, cirrocumulus, cirrostratus, altocumulus, altostratus, nimbostratus, stratocumulus, stratus, cumulus, cumulonimbus — or "unknown" when genuinely ambiguous.',
  'If the sky is clear with no visible clouds, return hasClouds: false and suggestions: [].',
  'Provide up to 3 plausible lookalike alternatives from the 10 genera and a concise rationale (<= 240 chars).',
].join(' ');

const USER_PROMPT = 'Suggest cloud crops and Level-1 genera for this orientation-corrected sky photo.';

const ALLOWED_MIME_RE = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/;
const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;

function jsonResponse(status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function detectImageMime(bytes) {
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

function extractResponseText(data) {
  if (typeof data?.output_text === 'string' && data.output_text.trim()) {
    return data.output_text;
  }
  if (Array.isArray(data?.output)) {
    for (const item of data.output) {
      if (!Array.isArray(item?.content)) continue;
      for (const part of item.content) {
        if (typeof part?.text === 'string' && part.text.trim()) return part.text;
        if (part?.type === 'output_json' && part.json && typeof part.json === 'object') {
          return JSON.stringify(part.json);
        }
      }
    }
  }
  return '';
}

function defaultLogger(entry) {
  console.log(JSON.stringify({ event: 'lifeos_vision_suggest', ...entry }));
}

function getPathname(req) {
  try {
    return new URL(req.url, 'http://localhost').pathname;
  } catch (_) {
    return '';
  }
}

export function handleLegacyVisionRoute() {
  return jsonResponse(410, {
    error: 'legacy_route_retired',
    message: 'The legacy public cloud suggestion route is retired. Use the owner-only Ask LifeOS action instead.',
  });
}

function buildProviderInfo(model) {
  return {
    id: 'openai-responses',
    name: 'OpenAI Responses API',
    model,
    separateBilling: true,
    billingNotice: 'Paid suggestions use the configured OpenAI API account with separate billing from Cloud Catcher and LifeOS.',
  };
}

function buildPrivacyInfo() {
  return {
    resizedOnly: true,
    exifStripped: true,
    storeUpstream: false,
    proposalsOnly: true,
  };
}

export function createLifeOsVisionHandler(options = {}) {
  const apiBase = String(options.apiBase ?? process.env.OPENAI_API_BASE ?? 'https://api.openai.com').replace(/\/+$/, '');
  const model = String(options.model ?? process.env.OPENAI_VISION_MODEL ?? DEFAULT_VISION_MODEL).trim() || DEFAULT_VISION_MODEL;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const maxImageBytes = Number(options.maxImageBytes ?? process.env.VISION_MAX_IMAGE_BYTES ?? 900_000);
  const maxDailySpendUsd = Number(options.maxDailySpendUsd ?? process.env.VISION_MAX_DAILY_USD ?? 1.0);
  const maxRequestsPerHour = Number(options.maxRequestsPerHour ?? process.env.VISION_MAX_REQ_PER_HOUR ?? 60);
  const cacheTtlMs = Number(options.cacheTtlMs ?? 10 * 60 * 1000);
  const inFlightTtlMs = Number(options.inFlightTtlMs ?? 60 * 1000);
  const waitInFlightMs = Number(options.waitInFlightMs ?? 5_000);
  const logger = options.logger ?? defaultLogger;
  const nowFn = options.nowFn ?? (() => Date.now());

  const reservedCostUsd = Number(
    options.reservedCostUsd
      ?? process.env.VISION_RESERVED_REQUEST_USD
      ?? estimateVisionCost({ inputTokens: 765, outputTokens: 100, model }),
  );

  const verifyOwner = options.verifyOwner
    ? createOwnerAuthorizer({ verifyOwner: options.verifyOwner })
    : createOwnerAuthorizer({
      authVerifyUrl: options.authVerifyUrl,
      ownerLogin: options.ownerLogin,
      trustTailscaleHeader: options.trustTailscaleHeader,
      ownerToken: options.ownerToken,
      fetchImpl: options.authFetchImpl ?? fetchImpl,
      timeoutMs: options.authTimeoutMs,
    });

  let budgetStore = options.budgetStore ?? null;
  let budgetInitError = null;
  if (!budgetStore) {
    const budgetFilePath = String(options.budgetFilePath ?? process.env.VISION_BUDGET_FILE ?? '').trim();
    if (budgetFilePath) {
      try {
        budgetStore = createFileVisionBudgetStore({
          filePath: budgetFilePath,
          lockTimeoutMs: options.budgetLockTimeoutMs,
          staleLockMs: options.budgetStaleLockMs,
        });
      } catch (err) {
        budgetInitError = err;
      }
    }
  }

  function resolveApiKey() {
    if (options.apiKey !== undefined) return String(options.apiKey || '').trim();
    return String(process.env.OPENAI_API_KEY || '').trim();
  }

  function isBillingEnabled(apiKey) {
    if (!apiKey) return false;
    const rawFlag = options.billingEnabled !== undefined
      ? options.billingEnabled
      : (process.env.VISION_BILLING_ENABLED ?? '1');
    if (typeof rawFlag === 'boolean') return rawFlag;
    return String(rawFlag).trim() !== '0' && String(rawFlag).trim().toLowerCase() !== 'false';
  }

  function safeLog(entry) {
    try {
      logger(entry);
    } catch (_) {
      // Never break responses due to logger failure.
    }
  }

  async function readBudgetStatus(now) {
    if (!budgetStore) {
      return {
        persistent: true,
        available: false,
        reason: budgetInitError?.message || 'Persistent budget store is not configured.',
        maxDailySpendUsd,
        maxRequestsPerHour,
      };
    }
    try {
      return await budgetStore.getStatus({
        now,
        maxDailySpendUsd,
        maxRequestsPerHour,
        inFlightTtlMs,
        cacheTtlMs,
      });
    } catch (err) {
      return {
        persistent: true,
        available: false,
        reason: err instanceof Error ? err.message : 'Persistent budget check failed.',
        maxDailySpendUsd,
        maxRequestsPerHour,
      };
    }
  }

  async function waitForInFlight(requestId) {
    const deadline = Date.now() + waitInFlightMs;
    while (Date.now() < deadline) {
      await sleep(50);
      const completed = await budgetStore.getCompleted({
        requestId,
        now: nowFn(),
        cacheTtlMs,
      });
      if (completed) return completed;
      const status = await budgetStore.getStatus({
        now: nowFn(),
        maxDailySpendUsd,
        maxRequestsPerHour,
        inFlightTtlMs,
        cacheTtlMs,
      });
      if (status.inFlightRequests === 0) {
        return null;
      }
    }
    return null;
  }

  return async function handleVisionRequest(req) {
    const started = nowFn();

    // Defense-in-depth: never allow legacy public endpoint to execute billable logic.
    if (getPathname(req) === LEGACY_VISION_ENDPOINT) {
      safeLog({ status: 410, error: 'legacy_route_retired', durationMs: nowFn() - started });
      return handleLegacyVisionRoute();
    }

    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'POST') {
      return jsonResponse(405, {
        error: 'method_not_allowed',
        message: 'Use GET for status metadata or POST for owner-only cloud suggestions.',
      }, { Allow: 'GET, POST' });
    }

    // ALWAYS verify owner authorization FIRST before inspecting keys, budget, or body.
    const auth = await verifyOwner(req);
    if (!auth?.ok) {
      const status = auth?.status || 503;
      const error = auth?.code || 'auth_check_unavailable';
      safeLog({ status, error, method, durationMs: nowFn() - started });
      return jsonResponse(status, {
        error,
        message: auth?.message || 'LifeOS owner authorization is required.',
      });
    }

    const apiKey = resolveApiKey();
    const billingEnabled = isBillingEnabled(apiKey);
    const provider = buildProviderInfo(model);
    const privacy = buildPrivacyInfo();

    // Owner-only GET disclosure endpoint (zero billable calls).
    if (method === 'GET') {
      const budget = await readBudgetStatus(nowFn());
      safeLog({ status: 200, method: 'GET', authMode: auth.authMode, budgetAvailable: budget.available, durationMs: nowFn() - started });
      return jsonResponse(200, {
        authorized: true,
        authMode: auth.authMode,
        configured: billingEnabled,
        billingEnabled,
        provider,
        budget,
        privacy,
      });
    }

    // POST requires a working persistent budget store — fail closed with zero billable calls.
    if (!budgetStore) {
      safeLog({ status: 503, error: 'budget_check_unavailable', durationMs: nowFn() - started });
      return jsonResponse(503, {
        error: 'budget_check_unavailable',
        message: budgetInitError?.message || 'Persistent spending budget store is not configured. Refusing billable request.',
      });
    }

    let body;
    try {
      body = await req.json();
    } catch (_) {
      return jsonResponse(400, { error: 'invalid_json', message: 'Request body must be valid JSON.' });
    }

    if (body?.optInConfirmed !== true) {
      safeLog({ status: 400, error: 'opt_in_required', durationMs: nowFn() - started });
      return jsonResponse(400, {
        error: 'opt_in_required',
        message: 'Explicit owner opt-in is required before sending a photo to the configured provider.',
        provider,
      });
    }

    const rawDataUrl = typeof body?.imageDataUrl === 'string' ? body.imageDataUrl.trim() : '';
    const match = ALLOWED_MIME_RE.exec(rawDataUrl);
    if (!match) {
      return jsonResponse(400, {
        error: 'invalid_image',
        message: 'imageDataUrl must be a base64 JPEG, PNG, or WebP data URL.',
      });
    }

    const declaredMime = match[1];
    const base64Body = match[2];
    let rawBytes;
    try {
      rawBytes = new Uint8Array(Buffer.from(base64Body, 'base64'));
    } catch (_) {
      return jsonResponse(400, { error: 'invalid_image', message: 'Could not decode image data.' });
    }

    if (!rawBytes.byteLength) {
      return jsonResponse(400, { error: 'invalid_image', message: 'Image payload is empty.' });
    }
    if (rawBytes.byteLength > maxImageBytes) {
      safeLog({ status: 413, error: 'image_too_large', bytesIn: rawBytes.byteLength, maxImageBytes, durationMs: nowFn() - started });
      return jsonResponse(413, {
        error: 'image_too_large',
        message: `Resized photo exceeds the ${Math.round(maxImageBytes / 1000)} KB vision limit.`,
      });
    }

    const actualMime = detectImageMime(rawBytes);
    if (!actualMime || actualMime !== declaredMime) {
      return jsonResponse(400, {
        error: 'invalid_image',
        message: 'Image bytes do not match a valid JPEG, PNG, or WebP image.',
      });
    }

    if (!billingEnabled) {
      safeLog({ status: 503, error: 'vision_unconfigured', durationMs: nowFn() - started });
      return jsonResponse(503, {
        error: 'vision_unconfigured',
        message: 'Paid cloud suggestions are not enabled on this server. Manual catching remains available.',
      });
    }

    // Defense-in-depth: strip any residual EXIF/GPS/COM metadata segments before leaving this server.
    const cleanBytes = actualMime === 'image/jpeg' ? stripJpegMetadata(rawBytes) : rawBytes;
    const exifStrippedBytes = rawBytes.byteLength - cleanBytes.byteLength;
    const cleanDataUrl = `data:${actualMime};base64,${Buffer.from(cleanBytes).toString('base64')}`;

    const computedDigest = createHash('sha256')
      .update(VISION_SCHEMA_VERSION)
      .update(':')
      .update(cleanBytes)
      .digest('hex')
      .slice(0, 32);

    const requestedId = typeof body?.requestId === 'string' && SAFE_REQUEST_ID_RE.test(body.requestId.trim())
      ? body.requestId.trim()
      : '';
    const requestId = requestedId || `vis-${computedDigest}`;

    let reservation;
    try {
      reservation = await budgetStore.reserve({
        requestId,
        ownerId: auth.ownerId,
        now: nowFn(),
        reservedCostUsd,
        maxDailySpendUsd,
        maxRequestsPerHour,
        cacheTtlMs,
        inFlightTtlMs,
      });
    } catch (err) {
      safeLog({ status: 503, error: 'budget_check_unavailable', requestId, durationMs: nowFn() - started });
      return jsonResponse(503, {
        error: 'budget_check_unavailable',
        message: err instanceof BudgetStoreError ? err.message : 'Persistent budget check failed. Refusing billable request.',
      });
    }

    if (reservation.action === 'cached') {
      const payload = { ...reservation.payload, requestId, deduplicated: true };
      safeLog({
        requestId,
        status: 200,
        bytesIn: rawBytes.byteLength,
        bytesSent: cleanBytes.byteLength,
        exifStrippedBytes,
        suggestionCount: payload.suggestions.length,
        deduplicated: true,
        estimatedCostUsd: 0,
        durationMs: nowFn() - started,
      });
      return jsonResponse(200, payload);
    }

    if (reservation.action === 'wait_inflight') {
      try {
        const completed = await waitForInFlight(requestId);
        if (completed) {
          const payload = { ...completed, requestId, deduplicated: true };
          safeLog({
            requestId,
            status: 200,
            bytesIn: rawBytes.byteLength,
            bytesSent: cleanBytes.byteLength,
            exifStrippedBytes,
            suggestionCount: payload.suggestions.length,
            deduplicated: true,
            estimatedCostUsd: 0,
            durationMs: nowFn() - started,
          });
          return jsonResponse(200, payload);
        }
        // In-flight peer finished without committing (likely errored); retry reservation once.
        reservation = await budgetStore.reserve({
          requestId,
          ownerId: auth.ownerId,
          now: nowFn(),
          reservedCostUsd,
          maxDailySpendUsd,
          maxRequestsPerHour,
          cacheTtlMs,
          inFlightTtlMs,
        });
      } catch (err) {
        safeLog({ status: 503, error: 'budget_check_unavailable', requestId, durationMs: nowFn() - started });
        return jsonResponse(503, {
          error: 'budget_check_unavailable',
          message: err instanceof BudgetStoreError ? err.message : 'Could not coordinate retry deduplication.',
        });
      }

      if (reservation.action === 'cached') {
        const payload = { ...reservation.payload, requestId, deduplicated: true };
        return jsonResponse(200, payload);
      }
      if (reservation.action === 'wait_inflight') {
        return jsonResponse(503, {
          error: 'request_in_progress',
          message: 'An identical cloud suggestion request is already in progress. Retry shortly.',
        });
      }
    }

    if (reservation.action === 'rejected') {
      safeLog({ requestId, status: 429, error: reservation.reason, durationMs: nowFn() - started });
      return jsonResponse(429, {
        error: 'budget_exceeded',
        message: reservation.reason === 'daily_spend_limit'
          ? 'Daily LifeOS vision spend cap reached. Manual classification remains available.'
          : 'Hourly LifeOS vision request limit reached. Try again later or classify manually.',
      });
    }

    let committed = false;
    try {
      const upstreamRes = await fetchImpl(`${apiBase}/v1/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          store: false,
          max_output_tokens: 700,
          input: [
            {
              role: 'system',
              content: [{ type: 'input_text', text: SYSTEM_PROMPT }],
            },
            {
              role: 'user',
              content: [
                { type: 'input_text', text: USER_PROMPT },
                { type: 'input_image', image_url: cleanDataUrl, detail: 'auto' },
              ],
            },
          ],
          text: {
            format: {
              type: 'json_schema',
              name: 'cloud_suggestions',
              strict: true,
              schema: OPENAI_VISION_RESPONSE_SCHEMA,
            },
          },
        }),
      });

      if (!upstreamRes.ok) {
        const err = new Error(`Vision provider returned HTTP ${upstreamRes.status}. Manual classification remains available.`);
        err.status = upstreamRes.status === 429 ? 429 : 502;
        err.code = upstreamRes.status === 429 ? 'budget_exceeded' : 'vision_upstream_error';
        throw err;
      }

      const data = await upstreamRes.json();
      const rawText = extractResponseText(data);
      if (!rawText) {
        const err = new Error('Vision provider returned an empty response.');
        err.status = 502;
        err.code = 'invalid_response';
        throw err;
      }

      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch (_) {
        const err = new Error('Vision provider returned malformed JSON.');
        err.status = 502;
        err.code = 'invalid_response';
        throw err;
      }

      const validated = validateVisionSuggestions(parsed);
      const inputTokens = Number(data?.usage?.input_tokens ?? 0);
      const outputTokens = Number(data?.usage?.output_tokens ?? 0);
      const estimatedCostUsd = estimateVisionCost({ inputTokens, outputTokens, model });

      const responsePayload = {
        schemaVersion: VISION_SCHEMA_VERSION,
        requestId,
        deduplicated: false,
        provider: provider.id,
        proposalsOnly: true,
        ...validated,
        usage: {
          inputTokens,
          outputTokens,
          estimatedCostUsd,
          bytesSent: cleanBytes.byteLength,
          exifStrippedBytes,
          model,
        },
      };

      await budgetStore.commit({
        requestId,
        now: nowFn(),
        actualCostUsd: estimatedCostUsd,
        payload: responsePayload,
        cacheTtlMs,
        inFlightTtlMs,
      });
      committed = true;

      safeLog({
        requestId,
        status: 200,
        bytesIn: rawBytes.byteLength,
        bytesSent: cleanBytes.byteLength,
        exifStrippedBytes,
        suggestionCount: responsePayload.suggestions.length,
        deduplicated: false,
        inputTokens,
        outputTokens,
        estimatedCostUsd,
        durationMs: nowFn() - started,
      });
      return jsonResponse(200, responsePayload);
    } catch (err) {
      if (!committed) {
        await budgetStore.release({ requestId, now: nowFn(), cacheTtlMs, inFlightTtlMs }).catch(() => {});
      }
      const status = err instanceof BudgetStoreError ? 503 : (err?.status || 502);
      const code = err instanceof BudgetStoreError ? err.code : (err?.code || 'vision_upstream_error');
      safeLog({
        requestId,
        status,
        error: code,
        bytesIn: rawBytes.byteLength,
        bytesSent: cleanBytes.byteLength,
        exifStrippedBytes,
        durationMs: nowFn() - started,
      });
      return jsonResponse(status, {
        error: code,
        message: err?.message || 'Cloud suggestion failed. You can still classify manually.',
      });
    }
  };
}

export const createVisionHandler = createLifeOsVisionHandler;
