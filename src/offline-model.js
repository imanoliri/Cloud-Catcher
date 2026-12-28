export const OFFLINE_MODEL_VERSION = 'cc-offline-v1';
export const OFFLINE_WEIGHT_SCALE = 1 / 64;

export const OFFLINE_THRESHOLDS = {
  minConfidence: 0.44,
  minMargin: 0.08,
  noCloudBlueRatio: 0.78,
  noCloudMaxCloudRatio: 0.16,
  noCloudNonSkyRatio: 0.52,
  noCloudFlatStdLum: 0.055,
  overexposedRatio: 0.88,
};

export const OFFLINE_FEATURE_NAMES = [
  'cloudPixelRatio',
  'meanLum',
  'stdLum',
  'darkFraction',
  'brightFraction',
  'meanSat',
  'blueTint',
  'topMinusBottomLum',
  'centerMinusEdgeLum',
  'edgeDensity',
  'highFreqTexture',
  'midScaleVariance',
  'coarseScaleVariance',
  'anisotropy',
  'blueSkyRatio',
  'verticalExtent',
];

// Quantized int8 weights (scale = 1/64) and bias per Level-1 cloud genus.
// Each vector aligns 1:1 with OFFLINE_FEATURE_NAMES.
// Features are normalized to [0..1] in offline-classifier-core.js.
export const OFFLINE_CLASS_MODELS = {
  cirrus: {
    // Detached high wispy streaks: bright, anisotropic, blue sky showing, low dark base.
    weights: new Int8Array([-48, 44, 16, -64, 48, -16, 16, 0, 20, 32, 36, -12, -32, 120, 56, -24]),
    bias: -112,
    rationale: 'Thin, bright, directional filaments over open sky match high cirrus.',
  },
  cirrocumulus: {
    // High fine mackerel-sky ripples: very bright, high-frequency isotropic texture, tiny edges below broad scale.
    weights: new Int8Array([16, 56, 20, -64, 60, -24, 12, -8, -16, -56, 127, -64, -44, -64, -20, -28]),
    bias: -108,
    rationale: 'Tiny bright high-frequency ripples resemble a cirrocumulus sheet.',
  },
  cirrostratus: {
    // High thin bright veil: high cloud coverage, very bright, smooth, low edge/texture/darkness.
    weights: new Int8Array([48, 88, -72, -64, 84, -36, 12, -8, -12, -76, -64, -56, -48, -24, -52, -16]),
    bias: -92,
    rationale: 'Smooth, bright high veil with very low contrast fits cirrostratus.',
  },
  altocumulus: {
    // Mid-level rounded cloudlets/rolls: distinct cloudlet edges + elevated mid-scale variance.
    weights: new Int8Array([12, 24, 24, -36, 16, -20, 4, -8, -12, 124, -8, 127, -48, -72, 4, -16]),
    bias: -64,
    rationale: 'Medium-scale rounded patches or rolls suggest altocumulus.',
  },
  altostratus: {
    // Broad blue-gray mid-level sheet: high coverage, mid luminance, cool blue tint (>0.7), smooth.
    weights: new Int8Array([48, -4, -64, -48, -56, 24, 127, -8, -12, -64, -56, -48, -44, -12, -52, -8]),
    bias: -84,
    rationale: 'Even blue-gray mid-level sheet with little texture fits altostratus.',
  },
  nimbostratus: {
    // Thick dark rain deck: high coverage, very low luminance, high dark fraction, low texture/contrast.
    weights: new Int8Array([48, -88, -44, 124, -72, -24, -12, -16, -12, -56, -48, -36, -32, -8, -56, 4]),
    bias: -52,
    rationale: 'Thick, dark, featureless deck with low brightness matches nimbostratus.',
  },
  stratocumulus: {
    // Low lumpy layers/rolls: high coverage, coarse-scale variance, moderate-low brightness, low vertical growth.
    weights: new Int8Array([36, -20, 32, 32, -40, -16, -8, -48, -36, 16, -24, 8, 127, -16, -36, -64]),
    bias: -56,
    rationale: 'Broad lumpy low patches with coarse shading suggest stratocumulus.',
  },
  stratus: {
    // Low uniform gray layer: high coverage, neutral gray (blue tint ~0.5), smooth, low brightness.
    weights: new Int8Array([48, -16, -72, -4, -56, -44, -112, -8, -12, -72, -60, -52, -48, -12, -56, -20]),
    bias: 88,
    rationale: 'Flat, neutral-gray, featureless low layer resembles stratus.',
  },
  cumulus: {
    // Detached puffy heap: bright top, crisp edges, centered mass over blue sky, moderate vertical extent.
    weights: new Int8Array([-8, 36, 48, -48, 44, -20, 8, 60, 108, 44, -12, -24, -28, -44, 32, -16]),
    bias: -136,
    rationale: 'Detached rounded heap with bright sunlit top and crisp edges fits cumulus.',
  },
  cumulonimbus: {
    // Towering deep storm cloud: tall vertical extent, bright top over very dark base, strong contrast.
    weights: new Int8Array([20, -4, 68, 68, 32, -16, -8, 112, 24, 36, -16, -8, -8, -32, -20, 96]),
    bias: -156,
    rationale: 'Deep vertical cloud with bright top over a dark base suggests cumulonimbus.',
  },
};

export function estimateOfflineModelSizeBytes() {
  let bytes = 0;
  for (const model of Object.values(OFFLINE_CLASS_MODELS)) {
    bytes += model.weights.byteLength + 4;
  }
  // Account for feature metadata, thresholds, and rationale strings in compact static bundle.
  return bytes + 1024;
}
