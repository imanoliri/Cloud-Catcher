import { createHash } from 'node:crypto';
import { stripJpegMetadata } from '../src/exif.js';
import {
  DEFAULT_VISION_MODEL,
  OPENAI_VISION_RESPONSE_SCHEMA,
  VISION_SCHEMA_VERSION,
  estimateVisionCost,
  validateVisionSuggestions,
} from '../src/vision-schema.js';

const SYSTEM_PROMPT = [
  'You are a careful WMO Level-1 cloud identification assistant for Cloud Catcher.',
  'Analyze the sky photo and propose up to 6 distinct visible cloud regions as normalized rectangles (x, y, width, height in 0..1 from top-left).',
  'Use only the 10 cloud genera IDs: cirrus, cirrocumulus, cirrostratus, altocumulus, altostratus, nimbostratus, stratocumulus, stratus, cumulus, cumulonimbus — or "unknown" when genuinely ambiguous.',
  'If the sky is clear with no visible clouds, return hasClouds: false and suggestions: [].',
  'Provide up to 3 plausible lookalike alternatives from the 10 genera and a concise rationale (<= 240 chars).',
].join(' ');

const USER_PROMPT = 'Suggest cloud crops and Level-1 genera for this orientation-corrected sky photo.';

const MAX_CACHE_ENTRIES = 100;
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
  console.log(JSON.stringify({ event: 'vision_suggest', ...entry }));
}

export function createVisionHandler(options = {}) {
  const apiBase = String(options.apiBase ?? process.env.OPENAI_API_BASE ?? 'https://api.openai.com').replace(/\/+$/, '');
  const model = String(options.model ?? process.env.OPENAI_VISION_MODEL ?? DEFAULT_VISION_MODEL).trim() || DEFAULT_VISION_MODEL;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const maxImageBytes = Number(options.maxImageBytes ?? process.env.VISION_MAX_IMAGE_BYTES ?? 900_000);
  const maxDailySpendUsd = Number(options.maxDailySpendUsd ?? process.env.VISION_MAX_DAILY_USD ?? 1.0);
  const maxRequestsPerHour = Number(options.maxRequestsPerHour ?? process.env.VISION_MAX_REQ_PER_HOUR ?? 60);
  const cacheTtlMs = Number(options.cacheTtlMs ?? 10 * 60 * 1000);
  const logger = options.logger ?? defaultLogger;
  const nowFn = options.nowFn ?? (() => Date.now());

  const cache = new Map();
  const inFlight = new Map();
  let spendDay = '';
  let spendTodayUsd = 0;
  let requestTimestamps = [];

  function resolveApiKey() {
    if (options.apiKey !== undefined) return String(options.apiKey || '').trim();
    return String(process.env.OPENAI_API_KEY || '').trim();
  }

  function pruneCache(now) {
    for (const [key, entry] of cache.entries()) {
      if (now - entry.ts > cacheTtlMs) cache.delete(key);
    }
    while (cache.size > MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  function checkAndRecordBudget(now, estimatedCostUsd = 0) {
    const dayKey = new Date(now).toISOString().slice(0, 10);
    if (dayKey !== spendDay) {
      spendDay = dayKey;
      spendTodayUsd = 0;
    }
    if (spendTodayUsd + estimatedCostUsd > maxDailySpendUsd) {
      return { ok: false, reason: 'daily_spend_limit' };
    }
    const cutoff = now - 60 * 60 * 1000;
    requestTimestamps = requestTimestamps.filter(ts => ts > cutoff);
    if (requestTimestamps.length >= maxRequestsPerHour) {
      return { ok: false, reason: 'hourly_rate_limit' };
    }
    return { ok: true };
  }

  function safeLog(entry) {
    try {
      logger(entry);
    } catch (_) {
      // Never break responses due to logger failure.
    }
  }

  return async function handleVisionRequest(req) {
    const started = nowFn();
    if (req.method !== 'POST') {
      return jsonResponse(405, {
        error: 'method_not_allowed',
        message: 'Use POST with a JSON imageDataUrl payload.',
      }, { Allow: 'POST' });
    }

    const apiKey = resolveApiKey();
    if (!apiKey) {
      safeLog({ status: 503, error: 'vision_unconfigured', durationMs: nowFn() - started });
      return jsonResponse(503, {
        error: 'vision_unconfigured',
        message: 'Cloud vision pilot is not configured on this server. You can still select and classify clouds manually.',
      });
    }

    let body;
    try {
      body = await req.json();
    } catch (_) {
      return jsonResponse(400, { error: 'invalid_json', message: 'Request body must be valid JSON.' });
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
        message: `Resized photo exceeds the ${Math.round(maxImageBytes / 1000)} KB vision pilot limit.`,
      });
    }

    const actualMime = detectImageMime(rawBytes);
    if (!actualMime || actualMime !== declaredMime) {
      return jsonResponse(400, {
        error: 'invalid_image',
        message: 'Image bytes do not match a valid JPEG, PNG, or WebP image.',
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

    const now = nowFn();
    pruneCache(now);
    const cached = cache.get(requestId);
    if (cached) {
      const payload = { ...cached.payload, requestId, deduplicated: true };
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

    if (inFlight.has(requestId)) {
      try {
        const shared = await inFlight.get(requestId);
        const payload = { ...shared, requestId, deduplicated: true };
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
      } catch (err) {
        return jsonResponse(err?.status || 502, {
          error: err?.code || 'vision_upstream_error',
          message: err?.message || 'Vision suggestion failed.',
        });
      }
    }

    const budgetCheck = checkAndRecordBudget(now, 0);
    if (!budgetCheck.ok) {
      safeLog({ requestId, status: 429, error: budgetCheck.reason, durationMs: nowFn() - started });
      return jsonResponse(429, {
        error: 'budget_exceeded',
        message: budgetCheck.reason === 'daily_spend_limit'
          ? 'Daily vision pilot spend cap reached. Manual classification remains available.'
          : 'Hourly vision pilot request limit reached. Try again later or classify manually.',
      });
    }

    const runPromise = (async () => {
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

      const finishNow = nowFn();
      const dayKey = new Date(finishNow).toISOString().slice(0, 10);
      if (dayKey !== spendDay) {
        spendDay = dayKey;
        spendTodayUsd = 0;
      }
      spendTodayUsd = Math.round((spendTodayUsd + estimatedCostUsd) * 1_000_000) / 1_000_000;
      requestTimestamps.push(finishNow);

      const responsePayload = {
        schemaVersion: VISION_SCHEMA_VERSION,
        requestId,
        deduplicated: false,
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

      cache.set(requestId, { ts: finishNow, payload: responsePayload });
      pruneCache(finishNow);
      return responsePayload;
    })();

    inFlight.set(requestId, runPromise);
    try {
      const payload = await runPromise;
      safeLog({
        requestId,
        status: 200,
        bytesIn: rawBytes.byteLength,
        bytesSent: cleanBytes.byteLength,
        exifStrippedBytes,
        suggestionCount: payload.suggestions.length,
        deduplicated: false,
        inputTokens: payload.usage.inputTokens,
        outputTokens: payload.usage.outputTokens,
        estimatedCostUsd: payload.usage.estimatedCostUsd,
        durationMs: nowFn() - started,
      });
      return jsonResponse(200, payload);
    } catch (err) {
      safeLog({
        requestId,
        status: err?.status || 502,
        error: err?.code || 'vision_upstream_error',
        bytesIn: rawBytes.byteLength,
        bytesSent: cleanBytes.byteLength,
        exifStrippedBytes,
        durationMs: nowFn() - started,
      });
      return jsonResponse(err?.status || 502, {
        error: err?.code || 'vision_upstream_error',
        message: err?.message || 'Cloud suggestion failed. You can still classify manually.',
      });
    } finally {
      inFlight.delete(requestId);
    }
  };
}
