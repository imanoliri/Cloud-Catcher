import { VISION_SCHEMA_VERSION, validateVisionSuggestions } from './vision-schema.js';

export const DEFAULT_LIFEOS_VISION_ENDPOINT = '/api/lifeos/cloud-suggestions';
export const LEGACY_VISION_ENDPOINT = '/.netlify/functions/suggest-clouds';
export const DEFAULT_VISION_ENDPOINT = DEFAULT_LIFEOS_VISION_ENDPOINT;
export const VISION_MAX_DIMENSION = 1280;
export const VISION_MAX_BYTES = 750_000;
const DEFAULT_TIMEOUT_MS = 25_000;
const DEFAULT_STATUS_TIMEOUT_MS = 10_000;

export class VisionError extends Error {
  constructor(code, message, status = 0) {
    super(message);
    this.name = 'VisionError';
    this.code = code;
    this.status = status;
  }
}

function isLegacyEndpoint(endpoint) {
  const clean = String(endpoint || '').trim();
  if (!clean) return false;
  if (clean === LEGACY_VISION_ENDPOINT || clean.includes('/.netlify/functions/suggest-clouds')) return true;
  return false;
}

function mapServerErrorCode(code, status) {
  if (code === 'vision_unconfigured') return 'unconfigured';
  if (code === 'image_too_large') return 'too_large';
  if (code) return code;
  if (status === 401) return 'owner_auth_required';
  if (status === 403) return 'owner_only';
  if (status === 404) return 'unavailable';
  if (status === 410) return 'legacy_route_retired';
  if (status === 413) return 'too_large';
  if (status === 429) return 'budget_exceeded';
  if (status === 503) return 'unconfigured';
  return 'server_error';
}

export function computeOrientedDimensions(width, height, maxDimension = VISION_MAX_DIMENSION, orientation = 1) {
  const safeW = Math.max(1, Number(width) || 1);
  const safeH = Math.max(1, Number(height) || 1);
  const swapsAxes = orientation >= 5 && orientation <= 8;
  const srcW = swapsAxes ? safeH : safeW;
  const srcH = swapsAxes ? safeW : safeH;
  const scale = Math.min(1, maxDimension / Math.max(srcW, srcH));
  return {
    width: Math.max(1, Math.round(srcW * scale)),
    height: Math.max(1, Math.round(srcH * scale)),
    scale,
    swapsAxes,
  };
}

export function applyOrientationTransform(ctx, width, height, orientation = 1) {
  switch (orientation) {
    case 2: ctx.transform(-1, 0, 0, 1, width, 0); break;
    case 3: ctx.transform(-1, 0, 0, -1, width, height); break;
    case 4: ctx.transform(1, 0, 0, -1, 0, height); break;
    case 5: ctx.transform(0, 1, 1, 0, 0, 0); break;
    case 6: ctx.transform(0, 1, -1, 0, width, 0); break;
    case 7: ctx.transform(0, -1, -1, 0, width, height); break;
    case 8: ctx.transform(0, -1, 1, 0, 0, height); break;
    default: break;
  }
}

function estimateDataUrlBytes(dataUrl) {
  const comma = dataUrl.indexOf(',');
  if (comma === -1) return 0;
  const b64 = dataUrl.slice(comma + 1);
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

function dataUrlToBytes(dataUrl) {
  const comma = dataUrl.indexOf(',');
  if (comma === -1) return new Uint8Array(0);
  const bin = atob(dataUrl.slice(comma + 1));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function computeRequestId(bytes) {
  if (globalThis.crypto?.subtle) {
    const prefix = new TextEncoder().encode(`${VISION_SCHEMA_VERSION}:`);
    const combined = new Uint8Array(prefix.byteLength + bytes.byteLength);
    combined.set(prefix, 0);
    combined.set(bytes, prefix.byteLength);
    const digest = await globalThis.crypto.subtle.digest('SHA-256', combined);
    const hex = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
    return `vis-${hex.slice(0, 32)}`;
  }
  let hash = 2166136261;
  for (let i = 0; i < bytes.byteLength; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 16777619);
  }
  return `vis-${(hash >>> 0).toString(16).padStart(8, '0')}-${bytes.byteLength}`;
}

async function sourceToDrawable(source) {
  if (typeof source === 'string') {
    const blob = await fetch(source).then(r => r.blob());
    return sourceToDrawable(blob);
  }
  const originalBytes = source?.size || 0;
  if (typeof globalThis.createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(source, { imageOrientation: 'from-image' });
      return {
        drawable: bitmap,
        naturalWidth: bitmap.width,
        naturalHeight: bitmap.height,
        orientationBaked: true,
        originalBytes,
        dispose: () => bitmap.close?.(),
      };
    } catch (_) {
      // Fall back to HTMLImageElement below.
    }
  }
  const url = URL.createObjectURL(source);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new VisionError('invalid_image', 'Could not decode image for vision analysis.'));
      el.src = url;
    });
    return {
      drawable: img,
      naturalWidth: img.naturalWidth,
      naturalHeight: img.naturalHeight,
      orientationBaked: false,
      originalBytes,
      dispose: () => {},
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Draws a photo onto canvas upright, resizes within maxDimension, and re-encodes to JPEG
 * so 100% of EXIF/GPS metadata is stripped before sending to the owner-only LifeOS action.
 */
export async function prepareVisionImage(source, {
  maxDimension = VISION_MAX_DIMENSION,
  maxBytes = VISION_MAX_BYTES,
  quality = 0.82,
  orientation = 1,
} = {}) {
  const loaded = await sourceToDrawable(source);
  try {
    const applyOrient = loaded.orientationBaked ? 1 : orientation;
    let dim = computeOrientedDimensions(loaded.naturalWidth, loaded.naturalHeight, maxDimension, applyOrient);
    const qualities = [quality, 0.72, 0.62, 0.52];
    let dataUrl = '';
    let bytesSent = 0;

    for (let scaleAttempt = 0; scaleAttempt < 2; scaleAttempt++) {
      const canvas = document.createElement('canvas');
      canvas.width = dim.width;
      canvas.height = dim.height;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#dcecf7';
      ctx.fillRect(0, 0, dim.width, dim.height);
      ctx.save();
      if (applyOrient !== 1) {
        applyOrientationTransform(ctx, dim.width, dim.height, applyOrient);
      }
      if (dim.swapsAxes) {
        ctx.drawImage(loaded.drawable, 0, 0, dim.height, dim.width);
      } else {
        ctx.drawImage(loaded.drawable, 0, 0, dim.width, dim.height);
      }
      ctx.restore();

      for (const q of qualities) {
        dataUrl = canvas.toDataURL('image/jpeg', q);
        bytesSent = estimateDataUrlBytes(dataUrl);
        if (bytesSent <= maxBytes) break;
      }
      if (bytesSent <= maxBytes) break;
      dim = computeOrientedDimensions(
        loaded.naturalWidth,
        loaded.naturalHeight,
        Math.max(480, Math.round(maxDimension * 0.75)),
        applyOrient,
      );
    }

    const requestId = await computeRequestId(dataUrlToBytes(dataUrl));
    return {
      dataUrl,
      mimeType: 'image/jpeg',
      width: dim.width,
      height: dim.height,
      bytesSent,
      originalBytes: loaded.originalBytes,
      orientationApplied: true,
      exifStripped: true,
      requestId,
    };
  } finally {
    loaded.dispose?.();
  }
}

const inFlightRequests = new Map();
const completedRequests = new Map();

export function resetVisionClientCache() {
  inFlightRequests.clear();
  completedRequests.clear();
}

/**
 * Checks whether the current browser session is authorized as the LifeOS owner and
 * retrieves provider, separate-billing, and budget metadata with zero billable calls.
 */
export async function fetchLifeOsVisionStatus({
  endpoint = DEFAULT_LIFEOS_VISION_ENDPOINT,
  timeoutMs = DEFAULT_STATUS_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (isLegacyEndpoint(endpoint)) {
    throw new VisionError(
      'legacy_route_retired',
      'The legacy public cloud suggestion route is retired. Open Cloud Catcher via LifeOS to use Ask LifeOS.',
      410,
    );
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new VisionError('offline', 'You are offline. Ask LifeOS needs a connection — manual catching still works.');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new VisionError('timeout', 'LifeOS check timed out. Manual catching still works.');
    }
    throw new VisionError('unavailable', 'Could not reach LifeOS. Open Cloud Catcher from your LifeOS session to use Ask LifeOS.');
  } finally {
    clearTimeout(timer);
  }

  let body = null;
  try {
    body = await response.json();
  } catch (_) {
    body = null;
  }

  if (!response.ok) {
    const mappedCode = mapServerErrorCode(body?.error, response.status);
    const defaultMessage = response.status === 401
      ? 'Sign in to LifeOS as the owner to use Ask LifeOS. Public manual catching stays free and local.'
      : response.status === 403
        ? 'Only the LifeOS owner can use Ask LifeOS suggestions. Manual catching stays available.'
        : response.status === 404
          ? 'Ask LifeOS is only available when connected to your LifeOS server. Manual catching remains fully available here.'
          : response.status === 410
            ? 'The legacy public suggestion route is retired. Use Ask LifeOS from your LifeOS session.'
            : 'LifeOS owner authorization check is unavailable right now. Zero billable calls were made.';
    throw new VisionError(mappedCode, body?.message || defaultMessage, response.status);
  }

  if (!body || body.authorized !== true) {
    throw new VisionError('owner_auth_required', 'LifeOS owner authorization could not be confirmed.', 401);
  }

  return body;
}

export async function requestCloudSuggestions(prepared, {
  endpoint = DEFAULT_LIFEOS_VISION_ENDPOINT,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  optInConfirmed = false,
} = {}) {
  if (isLegacyEndpoint(endpoint)) {
    throw new VisionError(
      'legacy_route_retired',
      'The legacy public cloud suggestion route is retired. Use the owner-only Ask LifeOS action instead.',
      410,
    );
  }
  if (optInConfirmed !== true) {
    throw new VisionError(
      'opt_in_required',
      'Confirm the provider and separate billing disclosure before asking LifeOS for cloud suggestions.',
      400,
    );
  }
  if (!prepared?.dataUrl || !prepared?.requestId) {
    throw new VisionError('invalid_image', 'Prepared vision image is missing.');
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new VisionError('offline', 'You are offline. Suggestions need a connection — manual catching still works.');
  }

  const cacheKey = `${endpoint}::${prepared.requestId}`;
  if (completedRequests.has(cacheKey)) {
    return { ...completedRequests.get(cacheKey), deduplicated: true };
  }
  if (inFlightRequests.has(cacheKey)) {
    return inFlightRequests.get(cacheKey);
  }

  const reqPromise = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          imageDataUrl: prepared.dataUrl,
          requestId: prepared.requestId,
          optInConfirmed: true,
        }),
        signal: controller.signal,
      });
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw new VisionError('timeout', 'Suggestion request timed out. Try again or classify manually.');
      }
      throw new VisionError('offline', 'Could not reach the LifeOS cloud suggestion service. Manual catching still works.');
    } finally {
      clearTimeout(timer);
    }

    let body = null;
    try {
      body = await response.json();
    } catch (_) {
      body = null;
    }

    if (!response.ok) {
      const mappedCode = mapServerErrorCode(body?.error, response.status);
      const msg = body?.message || `LifeOS suggestion failed (${response.status}). Manual catching still works.`;
      throw new VisionError(mappedCode, msg, response.status);
    }

    let validated;
    try {
      validated = validateVisionSuggestions(body);
    } catch (err) {
      throw new VisionError('invalid_response', err instanceof Error ? err.message : 'Vision response was invalid.');
    }

    const result = {
      ...validated,
      requestId: body?.requestId || prepared.requestId,
      deduplicated: Boolean(body?.deduplicated),
      provider: body?.provider || 'openai-responses',
      proposalsOnly: true,
      usage: body?.usage || { bytesSent: prepared.bytesSent || 0, estimatedCostUsd: 0 },
    };
    completedRequests.set(cacheKey, result);
    if (completedRequests.size > 30) {
      const oldest = completedRequests.keys().next().value;
      if (oldest !== undefined) completedRequests.delete(oldest);
    }
    return result;
  })();

  inFlightRequests.set(cacheKey, reqPromise);
  try {
    return await reqPromise;
  } finally {
    inFlightRequests.delete(cacheKey);
  }
}
