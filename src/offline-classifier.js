import { applyOrientationTransform, computeOrientedDimensions } from './vision.js';
import { CROP_SAMPLE_SIZE } from './offline-classifier-core.js';
import { FRAME_SAMPLE_HEIGHT, FRAME_SAMPLE_WIDTH } from './region-proposer.js';
import { estimateOfflineModelSizeBytes } from './offline-model.js';

let workerInstance = null;
let workerUnavailable = false;
let workerColdLoadMs = 0;
let nextRequestId = 1;
const pendingCallbacks = new Map();

function rejectAllPending(message) {
  for (const [id, entry] of pendingCallbacks.entries()) {
    entry.reject(new Error(message));
    pendingCallbacks.delete(id);
  }
}

function ensureWorker() {
  if (workerUnavailable || typeof Worker !== 'function') return null;
  if (workerInstance) return workerInstance;
  const start = performance.now();
  try {
    const workerUrl = new URL('./offline-classifier-worker.js', import.meta.url);
    const worker = new Worker(workerUrl, { type: 'module' });
    worker.onmessage = (event) => {
      const { id, ok, result, inferenceMs, error } = event?.data || {};
      const entry = pendingCallbacks.get(id);
      if (!entry) return;
      pendingCallbacks.delete(id);
      if (ok) {
        entry.resolve({ result, inferenceMs: Number(inferenceMs || 0), runtime: 'worker' });
      } else {
        entry.reject(new Error(error || 'Offline worker failed.'));
      }
    };
    worker.onerror = () => {
      workerUnavailable = true;
      workerInstance = null;
      rejectAllPending('Offline classifier worker unavailable — switching to local fallback.');
    };
    workerInstance = worker;
    workerColdLoadMs = Math.round((performance.now() - start) * 10) / 10;
    return worker;
  } catch (_) {
    workerUnavailable = true;
    workerInstance = null;
    return null;
  }
}

async function runInWorkerOrInline(type, payload) {
  const worker = ensureWorker();
  if (worker) {
    try {
      const copy = payload.rgbaBuffer.slice(0);
      const id = nextRequestId++;
      return await new Promise((resolve, reject) => {
        pendingCallbacks.set(id, { resolve, reject });
        worker.postMessage({ id, type, ...payload, rgbaBuffer: copy }, [copy]);
      });
    } catch (_) {
      // Fall back cleanly to inline execution if the worker terminates or is blocked.
    }
  }

  const start = performance.now();
  const rgba = new Uint8ClampedArray(payload.rgbaBuffer);
  if (type === 'classify_crop') {
    const { classifyCropImageData } = await import('./offline-classifier-core.js');
    const result = classifyCropImageData(rgba, payload.width, payload.height, payload.region || {}, payload.options || {});
    return { result, inferenceMs: Math.round((performance.now() - start) * 10) / 10, runtime: 'inline' };
  }
  const { proposeCloudRegions } = await import('./region-proposer.js');
  const result = proposeCloudRegions(rgba, payload.width, payload.height, payload.options || {});
  return { result, inferenceMs: Math.round((performance.now() - start) * 10) / 10, runtime: 'inline' };
}

async function loadImageElement(source) {
  let url = '';
  let revoke = false;
  if (typeof source === 'string') {
    url = source;
  } else if (source instanceof Blob) {
    url = URL.createObjectURL(source);
    revoke = true;
  } else {
    throw new Error('Unsupported image source for offline classification.');
  }

  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode image locally.'));
      el.src = url;
    });
    return { drawable: img, width: img.naturalWidth || img.width, height: img.naturalHeight || img.height, dispose: () => {} };
  } finally {
    if (revoke) URL.revokeObjectURL(url);
  }
}

async function sourceToDrawableLocal(source) {
  if (typeof globalThis.createImageBitmap === 'function' && source instanceof Blob) {
    try {
      const bitmap = await createImageBitmap(source, { imageOrientation: 'from-image' });
      return {
        drawable: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        orientationBaked: true,
        dispose: () => bitmap.close?.(),
      };
    } catch (_) {
      // Fall back to HTMLImageElement below.
    }
  }
  const loaded = await loadImageElement(source);
  return { ...loaded, orientationBaked: false };
}

function renderOrientedFrame(loaded, maxDim, orientation) {
  const applyOrient = loaded.orientationBaked ? 1 : orientation;
  const dim = computeOrientedDimensions(loaded.width, loaded.height, maxDim, applyOrient);
  const canvas = document.createElement('canvas');
  canvas.width = dim.width;
  canvas.height = dim.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#dcecf7';
  ctx.fillRect(0, 0, dim.width, dim.height);
  ctx.save();
  if (applyOrient !== 1) applyOrientationTransform(ctx, dim.width, dim.height, applyOrient);
  if (dim.swapsAxes) {
    ctx.drawImage(loaded.drawable, 0, 0, dim.height, dim.width);
  } else {
    ctx.drawImage(loaded.drawable, 0, 0, dim.width, dim.height);
  }
  ctx.restore();
  return canvas;
}

/**
 * Classifies a user-selected normalized crop locally with zero network requests.
 */
export async function classifySelectedCropOffline(source, region, { orientation = 1, options = {} } = {}) {
  const loaded = await sourceToDrawableLocal(source);
  try {
    const oriented = renderOrientedFrame(loaded, 512, orientation);
    const sx = Math.max(0, Math.min(oriented.width - 1, Math.floor((region?.x ?? 0) * oriented.width)));
    const sy = Math.max(0, Math.min(oriented.height - 1, Math.floor((region?.y ?? 0) * oriented.height)));
    const sw = Math.max(1, Math.min(oriented.width - sx, Math.ceil((region?.width ?? 1) * oriented.width)));
    const sh = Math.max(1, Math.min(oriented.height - sy, Math.ceil((region?.height ?? 1) * oriented.height)));

    const cropCanvas = document.createElement('canvas');
    cropCanvas.width = CROP_SAMPLE_SIZE;
    cropCanvas.height = CROP_SAMPLE_SIZE;
    const ctx = cropCanvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(oriented, sx, sy, sw, sh, 0, 0, CROP_SAMPLE_SIZE, CROP_SAMPLE_SIZE);
    const imgData = ctx.getImageData(0, 0, CROP_SAMPLE_SIZE, CROP_SAMPLE_SIZE);

    const { result, inferenceMs, runtime } = await runInWorkerOrInline('classify_crop', {
      rgbaBuffer: imgData.data.buffer,
      width: CROP_SAMPLE_SIZE,
      height: CROP_SAMPLE_SIZE,
      region,
      options,
    });

    return {
      ...result,
      coldLoadMs: workerColdLoadMs,
      inferenceMs,
      runtime,
      modelBytes: estimateOfflineModelSizeBytes(),
      offlineOnly: true,
    };
  } finally {
    loaded.dispose?.();
  }
}

/**
 * Detects candidate cloud regions in one photo and classifies each independently
 * off the main UI thread with zero network requests.
 */
export async function proposeCloudsOffline(source, { orientation = 1, options = {} } = {}) {
  const loaded = await sourceToDrawableLocal(source);
  try {
    const oriented = renderOrientedFrame(loaded, Math.max(FRAME_SAMPLE_WIDTH, FRAME_SAMPLE_HEIGHT), orientation);
    const sampleW = oriented.width >= oriented.height
      ? FRAME_SAMPLE_WIDTH
      : Math.max(80, Math.round(FRAME_SAMPLE_WIDTH * (oriented.width / oriented.height)));
    const sampleH = oriented.height > oriented.width
      ? FRAME_SAMPLE_WIDTH
      : Math.max(80, Math.round(FRAME_SAMPLE_WIDTH * (oriented.height / oriented.width)));

    const sampleCanvas = document.createElement('canvas');
    sampleCanvas.width = sampleW;
    sampleCanvas.height = sampleH;
    const ctx = sampleCanvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(oriented, 0, 0, sampleW, sampleH);
    const imgData = ctx.getImageData(0, 0, sampleW, sampleH);

    const { result, inferenceMs, runtime } = await runInWorkerOrInline('propose_regions', {
      rgbaBuffer: imgData.data.buffer,
      width: sampleW,
      height: sampleH,
      options,
    });

    return {
      ...result,
      coldLoadMs: workerColdLoadMs,
      inferenceMs,
      runtime,
      modelBytes: estimateOfflineModelSizeBytes(),
      offlineOnly: true,
    };
  } finally {
    loaded.dispose?.();
  }
}

export function disposeOfflineClassifierWorker() {
  if (workerInstance) {
    workerInstance.terminate?.();
    workerInstance = null;
  }
  rejectAllPending('Offline classifier worker disposed.');
}
