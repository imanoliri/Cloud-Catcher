import { VISION_SCHEMA_VERSION, validateVisionSuggestions } from './vision-schema.js';

export const DEFAULT_VISION_ENDPOINT = '/.netlify/functions/suggest-clouds';
export const VISION_MAX_DIMENSION = 1280;
export const VISION_MAX_BYTES = 750_000;
const DEFAULT_TIMEOUT_MS = 25_000;

export class VisionError extends Error {
  constructor(code, message, status = 0) {
    super(message);
    this.name = 'VisionError';
    this.code = code;
    this.status = status;
  }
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
 * so 100% of EXIF/GPS metadata is stripped before sending to the server-side vision adapter.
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

export async function requestCloudSuggestions(prepared, {
  endpoint = DEFAULT_VISION_ENDPOINT,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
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
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          imageDataUrl: prepared.dataUrl,
          requestId: prepared.requestId,
        }),
        signal: controller.signal,
      });
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw new VisionError('timeout', 'Suggestion request timed out. Try again or classify manually.');
      }
      throw new VisionError('offline', 'Could not reach the cloud vision service. Manual catching still works.');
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
      const code = body?.error || (response.status === 503 ? 'unconfigured' : response.status === 413 ? 'too_large' : response.status === 429 ? 'budget_exceeded' : 'server_error');
      const mappedCode = code === 'vision_unconfigured' ? 'unconfigured' : code === 'image_too_large' ? 'too_large' : code;
      const msg = body?.message || `Vision suggestion failed (${response.status}). Manual catching still works.`;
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
