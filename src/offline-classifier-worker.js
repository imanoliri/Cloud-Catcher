import { classifyCropImageData } from './offline-classifier-core.js';
import { proposeCloudRegions } from './region-proposer.js';

self.onmessage = (event) => {
  const data = event?.data || {};
  const { id, type, rgbaBuffer, width, height, region, options } = data;
  const start = performance.now();

  try {
    const rgba = new Uint8ClampedArray(rgbaBuffer);
    if (type === 'classify_crop') {
      const result = classifyCropImageData(rgba, width, height, region || {}, options || {});
      const inferenceMs = Math.round((performance.now() - start) * 10) / 10;
      self.postMessage({ id, ok: true, result, inferenceMs });
      return;
    }
    if (type === 'propose_regions') {
      const result = proposeCloudRegions(rgba, width, height, options || {});
      const inferenceMs = Math.round((performance.now() - start) * 10) / 10;
      self.postMessage({ id, ok: true, result, inferenceMs });
      return;
    }
    throw new Error(`Unsupported offline classifier task: ${type}`);
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      error: err instanceof Error ? err.message : 'Offline cloud classification failed.',
    });
  }
};
