import { getCloudType } from './taxonomy.js';
import {
  OFFLINE_CLASS_MODELS,
  OFFLINE_FEATURE_NAMES,
  OFFLINE_MODEL_VERSION,
  OFFLINE_THRESHOLDS,
  OFFLINE_WEIGHT_SCALE,
  estimateOfflineModelSizeBytes,
} from './offline-model.js';

export const CROP_SAMPLE_SIZE = 64;

function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

/**
 * Classifies a single RGB pixel into 'nonSky', 'blueSky', or 'cloud'.
 * Conservative against foliage, ground, brick, asphalt, and dark silhouettes.
 */
export function classifySkyPixel(r, g, b) {
  const rf = r / 255;
  const gf = g / 255;
  const bf = b / 255;
  const lum = 0.2126 * rf + 0.7152 * gf + 0.0722 * bf;
  const maxC = Math.max(rf, gf, bf);
  const minC = Math.min(rf, gf, bf);
  const sat = maxC > 0 ? (maxC - minC) / maxC : 0;

  // Green foliage, warm earth/brick/buildings, or very dark non-sky silhouettes.
  const isFoliage = gf > rf + 0.045 && gf > bf + 0.045;
  const isWarmSurface = rf > bf + 0.09 && rf >= gf - 0.02 && sat > 0.16 && lum < 0.78;
  const isVeryDarkSolid = lum < 0.13 && sat < 0.35;
  if (isFoliage || isWarmSurface || isVeryDarkSolid) {
    return { kind: 'nonSky', lum, sat };
  }

  // Clear blue sky: blue strongly exceeds red and is reasonably saturated (protects cool blue-gray altostratus).
  const blueExcess = bf - rf;
  if (blueExcess > 0.22 && bf > gf && sat > 0.36 && lum > 0.18 && lum < 0.90) {
    return { kind: 'blueSky', lum, sat };
  }

  // Bright/gray/storm cloud pixels.
  return { kind: 'cloud', lum, sat };
}

/**
 * Extracts 16 normalized [0..1] visual features plus diagnostic ratios
 * from an RGBA buffer representing a user-selected crop.
 */
export function extractCropFeatures(rgba, width, height, cropContext = {}) {
  const safeW = Math.max(1, Math.floor(Number(width) || 0));
  const safeH = Math.max(1, Math.floor(Number(height) || 0));
  const total = safeW * safeH;
  if (!rgba || rgba.length < total * 4) {
    throw new Error('Invalid RGBA image data for crop feature extraction.');
  }

  const lums = new Float32Array(total);
  const kindMap = new Uint8Array(total); // 0=cloud, 1=blueSky, 2=nonSky
  let blueSkyCount = 0;
  let cloudCount = 0;
  let nonSkyCount = 0;
  let overexposedCount = 0;
  let darkCount = 0;
  let brightCount = 0;

  let cloudLumSum = 0;
  let cloudSatSum = 0;
  let cloudBlueDiffSum = 0;
  let allLumSum = 0;
  let allSatSum = 0;
  let allBlueDiffSum = 0;

  const topEnd = Math.max(1, Math.floor(safeH * 0.35));
  const botStart = Math.min(safeH - 1, Math.floor(safeH * 0.65));
  let topLumSum = 0; let topCount = 0;
  let botLumSum = 0; let botCount = 0;

  let centerLumSum = 0; let centerCount = 0;
  let edgeLumSum = 0; let edgeCount = 0;

  const cxMin = safeW * 0.22;
  const cxMax = safeW * 0.78;
  const cyMin = safeH * 0.22;
  const cyMax = safeH * 0.78;

  for (let y = 0; y < safeH; y++) {
    for (let x = 0; x < safeW; x++) {
      const idx = y * safeW + x;
      const p = idx * 4;
      const r = rgba[p];
      const g = rgba[p + 1];
      const b = rgba[p + 2];
      const { kind, lum, sat } = classifySkyPixel(r, g, b);
      lums[idx] = lum;

      const blueTintPx = clamp01((b - r + 60) / 120);
      allLumSum += lum;
      allSatSum += sat;
      allBlueDiffSum += blueTintPx;

      if (lum > 0.96) overexposedCount++;
      if (lum < 0.40) darkCount++;
      if (lum > 0.78) brightCount++;

      if (kind === 'blueSky') {
        kindMap[idx] = 1;
        blueSkyCount++;
      } else if (kind === 'nonSky') {
        kindMap[idx] = 2;
        nonSkyCount++;
      } else {
        kindMap[idx] = 0;
        cloudCount++;
        cloudLumSum += lum;
        cloudSatSum += sat;
        cloudBlueDiffSum += blueTintPx;
      }

      if (y < topEnd) { topLumSum += lum; topCount++; }
      if (y >= botStart) { botLumSum += lum; botCount++; }

      if (x >= cxMin && x <= cxMax && y >= cyMin && y <= cyMax) {
        centerLumSum += lum;
        centerCount++;
      } else {
        edgeLumSum += lum;
        edgeCount++;
      }
    }
  }

  const useCloudStats = cloudCount >= Math.max(8, total * 0.05);
  const meanLum = useCloudStats ? cloudLumSum / cloudCount : allLumSum / total;
  const meanSat = useCloudStats ? cloudSatSum / cloudCount : allSatSum / total;
  const blueTint = useCloudStats ? cloudBlueDiffSum / cloudCount : allBlueDiffSum / total;

  let lumVarSum = 0;
  let lumVarCount = 0;
  for (let i = 0; i < total; i++) {
    if (useCloudStats && kindMap[i] !== 0) continue;
    const d = lums[i] - meanLum;
    lumVarSum += d * d;
    lumVarCount++;
  }
  const rawStdLum = lumVarCount > 0 ? Math.sqrt(lumVarSum / lumVarCount) : 0;

  let allVarSum = 0;
  const allMeanLum = allLumSum / total;
  for (let i = 0; i < total; i++) {
    const d = lums[i] - allMeanLum;
    allVarSum += d * d;
  }
  const overallStdLum = Math.sqrt(allVarSum / total);

  // Gradients & high-frequency Laplacian texture (ignore non-sky boundaries slightly).
  let edgeHits = 0;
  let gradCount = 0;
  let gxSum = 0;
  let gySum = 0;
  let lapSum = 0;

  for (let y = 1; y < safeH - 1; y++) {
    for (let x = 1; x < safeW - 1; x++) {
      const i = y * safeW + x;
      const tl = lums[i - safeW - 1];
      const tc = lums[i - safeW];
      const tr = lums[i - safeW + 1];
      const ml = lums[i - 1];
      const mc = lums[i];
      const mr = lums[i + 1];
      const bl = lums[i + safeW - 1];
      const bc = lums[i + safeW];
      const br = lums[i + safeW + 1];

      const gx = -tl + tr - 2 * ml + 2 * mr - bl + br;
      const gy = -tl - 2 * tc - tr + bl + 2 * bc + br;
      const mag = Math.hypot(gx, gy) * 0.25;
      if (mag > 0.14) edgeHits++;
      gxSum += Math.abs(gx);
      gySum += Math.abs(gy);

      const lap = Math.abs(tc + bc + ml + mr - 4 * mc);
      lapSum += lap;
      gradCount++;
    }
  }

  const edgeDensity = gradCount > 0 ? clamp01((edgeHits / gradCount) / 0.45) : 0;
  const highFreqTexture = gradCount > 0 ? clamp01((lapSum / gradCount) / 0.32) : 0;
  // Require meaningful total gradient energy so nearly flat layers (stratus/altostratus) do not look anisotropic.
  const gradEnergy = gradCount > 0 ? (gxSum + gySum) / gradCount : 0;
  const anisotropy = gradEnergy > 0.12
    ? clamp01(Math.abs(gxSum - gySum) / (gxSum + gySum))
    : 0;

  // Multi-scale cell variance: mid-scale (8x8 grid -> altocumulus) vs coarse-scale (4x4 grid -> stratocumulus).
  const cellStd = (gridCols, gridRows) => {
    const cellW = Math.max(1, safeW / gridCols);
    const cellH = Math.max(1, safeH / gridRows);
    const means = [];
    for (let gy = 0; gy < gridRows; gy++) {
      for (let gx = 0; gx < gridCols; gx++) {
        const x0 = Math.floor(gx * cellW);
        const x1 = Math.min(safeW, Math.max(x0 + 1, Math.floor((gx + 1) * cellW)));
        const y0 = Math.floor(gy * cellH);
        const y1 = Math.min(safeH, Math.max(y0 + 1, Math.floor((gy + 1) * cellH)));
        let sum = 0;
        let cnt = 0;
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            sum += lums[y * safeW + x];
            cnt++;
          }
        }
        if (cnt > 0) means.push(sum / cnt);
      }
    }
    if (means.length < 2) return 0;
    const avg = means.reduce((a, b) => a + b, 0) / means.length;
    const variance = means.reduce((a, v) => a + (v - avg) * (v - avg), 0) / means.length;
    return Math.sqrt(variance);
  };

  const midRaw = Math.max(cellStd(10, 10), cellStd(12, 12));
  const coarseRaw = cellStd(4, 4);
  // Differentiate altocumulus (stronger variance at medium cloudlet scale) from stratocumulus (dominant 4x4 lumps).
  const midExtra = Math.max(0, midRaw - coarseRaw * 0.55);
  const midScaleVariance = clamp01(midExtra / 0.14);
  const coarseScaleVariance = clamp01(coarseRaw / 0.22);

  const topMean = topCount > 0 ? topLumSum / topCount : meanLum;
  const botMean = botCount > 0 ? botLumSum / botCount : meanLum;
  const centerMean = centerCount > 0 ? centerLumSum / centerCount : meanLum;
  const edgeMean = edgeCount > 0 ? edgeLumSum / edgeCount : meanLum;

  const cloudPixelRatio = clamp01(cloudCount / total);
  const blueSkyRatio = clamp01(blueSkyCount / total);
  const nonSkyRatio = clamp01(nonSkyCount / total);
  const overexposedRatio = clamp01(overexposedCount / total);
  const darkFraction = clamp01(darkCount / total);
  const brightFraction = clamp01(brightCount / total);
  const verticalExtent = clamp01(Number(cropContext?.height ?? 0.4));

  const features = {
    cloudPixelRatio: round3(cloudPixelRatio),
    meanLum: round3(clamp01(meanLum)),
    stdLum: round3(clamp01(overallStdLum / 0.28)),
    rawStdLum: round3(rawStdLum),
    overallStdLum: round3(overallStdLum),
    darkFraction: round3(darkFraction),
    brightFraction: round3(brightFraction),
    meanSat: round3(clamp01(meanSat)),
    blueTint: round3(clamp01(blueTint)),
    topMinusBottomLum: round3(clamp01((topMean - botMean) + 0.5)),
    centerMinusEdgeLum: round3(clamp01((centerMean - edgeMean) + 0.5)),
    edgeDensity: round3(edgeDensity),
    highFreqTexture: round3(highFreqTexture),
    midScaleVariance: round3(midScaleVariance),
    coarseScaleVariance: round3(coarseScaleVariance),
    anisotropy: round3(anisotropy),
    blueSkyRatio: round3(blueSkyRatio),
    nonSkyRatio: round3(nonSkyRatio),
    overexposedRatio: round3(overexposedRatio),
    verticalExtent: round3(verticalExtent),
  };

  return features;
}

function softmax(scores) {
  const maxScore = Math.max(...scores.map(s => s.score));
  const exps = scores.map(s => Math.exp(s.score - maxScore));
  const sumExp = exps.reduce((a, b) => a + b, 0) || 1;
  return scores
    .map((s, i) => ({ id: s.id, score: s.score, prob: exps[i] / sumExp }))
    .sort((a, b) => b.prob - a.prob);
}

/**
 * Classifies extracted normalized features with explicit 'no_cloud' and
 * 'uncertain' ('unknown') abstention gates.
 */
export function classifyCropFeatures(features, options = {}) {
  const minConfidence = Number(options.minConfidence ?? OFFLINE_THRESHOLDS.minConfidence);
  const minMargin = Number(options.minMargin ?? OFFLINE_THRESHOLDS.minMargin);
  const modelBytes = estimateOfflineModelSizeBytes();

  const summary = {
    cloudRatio: features.cloudPixelRatio,
    blueSkyRatio: features.blueSkyRatio,
    nonSkyRatio: features.nonSkyRatio,
    meanLum: features.meanLum,
    stdLum: features.overallStdLum,
  };

  // No-cloud gate: buildings/foliage/ground, clear blue sky, or negligible cloud signal.
  const mostlyNonSky = features.nonSkyRatio > OFFLINE_THRESHOLDS.noCloudNonSkyRatio;
  const clearBlueSky = features.blueSkyRatio > OFFLINE_THRESHOLDS.noCloudBlueRatio
    && features.cloudPixelRatio < OFFLINE_THRESHOLDS.noCloudMaxCloudRatio;
  const negligibleCloud = features.cloudPixelRatio < 0.10
    && features.overallStdLum < OFFLINE_THRESHOLDS.noCloudFlatStdLum
    && features.nonSkyRatio < 0.25;

  if (mostlyNonSky || clearBlueSky || negligibleCloud) {
    const confidence = mostlyNonSky
      ? clamp01(0.55 + features.nonSkyRatio * 0.4)
      : clamp01(0.55 + features.blueSkyRatio * 0.4);
    const reason = mostlyNonSky
      ? 'No cloud — this crop looks mostly like ground, trees, or buildings. Adjust the box onto the sky.'
      : 'No cloud — mostly clear blue sky detected in this crop. Select a cloud region or classify manually.';
    return {
      status: 'no_cloud',
      cloudTypeId: 'no_cloud',
      confidence: round3(confidence),
      alternatives: [],
      rationale: reason,
      modelVersion: OFFLINE_MODEL_VERSION,
      modelBytes,
      featuresSummary: summary,
    };
  }

  // Overexposed glare / clipped whiteout cannot be classified reliably offline.
  if (features.overexposedRatio > OFFLINE_THRESHOLDS.overexposedRatio) {
    return {
      status: 'uncertain',
      cloudTypeId: 'unknown',
      confidence: round3(clamp01(1 - features.overexposedRatio + 0.15)),
      alternatives: ['cirrostratus', 'altostratus'],
      rationale: 'Not sure — the crop is heavily overexposed. Adjust the box or classify manually.',
      modelVersion: OFFLINE_MODEL_VERSION,
      modelBytes,
      featuresSummary: summary,
    };
  }

  // Dequantize int8 weights and evaluate all 10 Level-1 cloud genera.
  const vec = OFFLINE_FEATURE_NAMES.map(name => Number(features[name] ?? 0));
  const rawScores = [];
  for (const [id, model] of Object.entries(OFFLINE_CLASS_MODELS)) {
    let logit = model.bias * OFFLINE_WEIGHT_SCALE;
    for (let i = 0; i < vec.length; i++) {
      logit += vec[i] * (model.weights[i] * OFFLINE_WEIGHT_SCALE);
    }
    rawScores.push({ id, score: logit * 2.4 });
  }

  const ranked = softmax(rawScores);
  const top1 = ranked[0];
  const top2 = ranked[1] || { id: 'unknown', prob: 0 };
  const margin = top1.prob - top2.prob;

  if (top1.prob < minConfidence || margin < minMargin) {
    return {
      status: 'uncertain',
      cloudTypeId: 'unknown',
      confidence: round3(top1.prob),
      alternatives: ranked.slice(0, 3).map(item => item.id).filter(id => getCloudType(id)),
      rationale: 'Not sure — visual texture and contrast match multiple cloud genera. Pick an alternative or classify manually.',
      modelVersion: OFFLINE_MODEL_VERSION,
      modelBytes,
      featuresSummary: summary,
    };
  }

  const modelMeta = OFFLINE_CLASS_MODELS[top1.id];
  return {
    status: 'suggested',
    cloudTypeId: top1.id,
    confidence: round3(top1.prob),
    alternatives: ranked.slice(1, 4).map(item => item.id).filter(id => getCloudType(id)),
    rationale: modelMeta?.rationale || getCloudType(top1.id)?.clue || '',
    modelVersion: OFFLINE_MODEL_VERSION,
    modelBytes,
    featuresSummary: summary,
  };
}

/**
 * Convenience entry point extracting features and running classification in one call.
 */
export function classifyCropImageData(rgba, width, height, cropContext = {}, options = {}) {
  const features = extractCropFeatures(rgba, width, height, cropContext);
  return classifyCropFeatures(features, options);
}
