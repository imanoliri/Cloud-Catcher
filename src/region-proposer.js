import { MAX_SUGGESTIONS, MIN_REGION_SIZE } from './vision-schema.js';
import { CROP_SAMPLE_SIZE, classifyCropImageData, classifySkyPixel } from './offline-classifier-core.js';

export const FRAME_SAMPLE_WIDTH = 160;
export const FRAME_SAMPLE_HEIGHT = 120;

const GRID_COLS = 20;
const GRID_ROWS = 15;

function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

function toRect(region) {
  if (!region || region.type !== 'rect') return null;
  const x = clamp01(Number(region.x));
  const y = clamp01(Number(region.y));
  const width = Math.min(clamp01(Number(region.width)), 1 - x);
  const height = Math.min(clamp01(Number(region.height)), 1 - y);
  if (width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

/**
 * Intersection-over-Union between two normalized rectangle regions.
 */
export function computeRegionIoU(a, b) {
  const ra = toRect(a);
  const rb = toRect(b);
  if (!ra || !rb) return 0;
  const x1 = Math.max(ra.x, rb.x);
  const y1 = Math.max(ra.y, rb.y);
  const x2 = Math.min(ra.x + ra.width, rb.x + rb.width);
  const y2 = Math.min(ra.y + ra.height, rb.y + rb.height);
  const interW = Math.max(0, x2 - x1);
  const interH = Math.max(0, y2 - y1);
  const interArea = interW * interH;
  if (interArea <= 0) return 0;
  const unionArea = ra.width * ra.height + rb.width * rb.height - interArea;
  return unionArea > 0 ? interArea / unionArea : 0;
}

/**
 * Checks whether a candidate crop substantially duplicates an existing
 * non-rejected detection on the same photo.
 */
export function isDuplicateDetection(candidateRegion, candidateGenus, existingDetections = [], { iouThreshold = 0.78 } = {}) {
  if (!Array.isArray(existingDetections) || !existingDetections.length) return false;
  const candRect = candidateRegion?.type === 'rect' ? candidateRegion : { type: 'rect', ...candidateRegion };
  for (const det of existingDetections) {
    if (!det || det.status === 'rejected') continue;
    const iou = computeRegionIoU(candRect, det.region);
    if (iou >= iouThreshold) return true;
    if (iou >= 0.6 && candidateGenus && candidateGenus !== 'unknown' && det.cloudTypeId === candidateGenus) {
      return true;
    }
  }
  return false;
}

/**
 * Pure-JS crop + bilinear-like nearest resampling into an RGBA patch (works in Node & Web Worker).
 */
export function extractResampledPatch(rgba, width, height, region, targetSize = CROP_SAMPLE_SIZE) {
  const x0 = clamp01(region.x) * width;
  const y0 = clamp01(region.y) * height;
  const rw = Math.max(1, clamp01(region.width) * width);
  const rh = Math.max(1, clamp01(region.height) * height);
  const out = new Uint8ClampedArray(targetSize * targetSize * 4);

  for (let ty = 0; ty < targetSize; ty++) {
    const sy = Math.min(height - 1, Math.max(0, Math.floor(y0 + ((ty + 0.5) / targetSize) * rh)));
    for (let tx = 0; tx < targetSize; tx++) {
      const sx = Math.min(width - 1, Math.max(0, Math.floor(x0 + ((tx + 0.5) / targetSize) * rw)));
      const srcIdx = (sy * width + sx) * 4;
      const dstIdx = (ty * targetSize + tx) * 4;
      out[dstIdx] = rgba[srcIdx];
      out[dstIdx + 1] = rgba[srcIdx + 1];
      out[dstIdx + 2] = rgba[srcIdx + 2];
      out[dstIdx + 3] = rgba[srcIdx + 3];
    }
  }
  return out;
}

function nonMaxSuppress(boxes, iouThreshold = 0.55) {
  const sorted = [...boxes].sort((a, b) => (b.score || 0) - (a.score || 0));
  const kept = [];
  for (const box of sorted) {
    if (kept.some(existing => computeRegionIoU(existing.region, box.region) > iouThreshold)) {
      continue;
    }
    kept.push(box);
  }
  return kept;
}

function findSkyHorizonCutoff(nonSkyRowFrac) {
  // Trim contiguous bottom horizon/building bands where >= 60% of the row is non-sky.
  let skyBottom = nonSkyRowFrac.length;
  while (skyBottom > Math.floor(nonSkyRowFrac.length * 0.25) && nonSkyRowFrac[skyBottom - 1] >= 0.60) {
    skyBottom--;
  }
  return skyBottom;
}

/**
 * Finds distinct candidate cloud regions in a single frame and classifies each
 * independently using the offline selected-crop classifier.
 */
export function proposeCloudRegions(rgba, width, height, options = {}) {
  const safeW = Math.max(1, Math.floor(Number(width) || 0));
  const safeH = Math.max(1, Math.floor(Number(height) || 0));
  const total = safeW * safeH;
  if (!rgba || rgba.length < total * 4) {
    throw new Error('Invalid RGBA frame data for multi-cloud region proposal.');
  }

  const maxSuggestions = Math.max(1, Math.min(MAX_SUGGESTIONS, Number(options.maxSuggestions ?? MAX_SUGGESTIONS)));
  const cols = Math.min(GRID_COLS, safeW);
  const rows = Math.min(GRID_ROWS, safeH);
  const cellW = safeW / cols;
  const cellH = safeH / rows;

  const cellCloud = new Float32Array(cols * rows);
  const cellNonSky = new Float32Array(cols * rows);
  const cellLum = new Float32Array(cols * rows);
  const rowNonSky = new Float32Array(rows);

  let totalCloudPx = 0;
  let totalSkyAreaPx = 0;

  for (let r = 0; r < rows; r++) {
    const y0 = Math.floor(r * cellH);
    const y1 = Math.min(safeH, Math.max(y0 + 1, Math.floor((r + 1) * cellH)));
    let rNonSkySum = 0;
    let rTotal = 0;

    for (let c = 0; c < cols; c++) {
      const x0 = Math.floor(c * cellW);
      const x1 = Math.min(safeW, Math.max(x0 + 1, Math.floor((c + 1) * cellW)));
      let cCloud = 0;
      let cNonSky = 0;
      let cLum = 0;
      let cTotal = 0;

      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const p = (y * safeW + x) * 4;
          const { kind, lum } = classifySkyPixel(rgba[p], rgba[p + 1], rgba[p + 2]);
          cLum += lum;
          cTotal++;
          if (kind === 'cloud') cCloud++;
          else if (kind === 'nonSky') cNonSky++;
        }
      }

      const idx = r * cols + c;
      cellCloud[idx] = cTotal > 0 ? cCloud / cTotal : 0;
      cellNonSky[idx] = cTotal > 0 ? cNonSky / cTotal : 0;
      cellLum[idx] = cTotal > 0 ? cLum / cTotal : 0;
      rNonSkySum += cNonSky;
      rTotal += cTotal;
    }

    rowNonSky[r] = rTotal > 0 ? rNonSkySum / rTotal : 0;
  }

  const skyBottomRow = findSkyHorizonCutoff(rowNonSky);
  const skyCellLums = [];
  for (let r = 0; r < skyBottomRow; r++) {
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      const skyFrac = 1 - cellNonSky[idx];
      if (skyFrac > 0.35) {
        totalCloudPx += cellCloud[idx];
        totalSkyAreaPx += skyFrac;
        if (cellCloud[idx] >= 0.4) skyCellLums.push(cellLum[idx]);
      }
    }
  }

  const frameCloudFrac = totalSkyAreaPx > 0 ? totalCloudPx / totalSkyAreaPx : 0;

  // Clear-sky early exit.
  if (frameCloudFrac < 0.06 || skyBottomRow < 2) {
    return {
      status: 'no_clouds',
      skySummary: 'Clear sky — no distinct clouds found locally.',
      proposals: [],
      stats: {
        candidateCount: 0,
        keptCount: 0,
        filteredNoCloudCount: 0,
        uniformOvercast: false,
        frameCloudFraction: round3(frameCloudFrac),
      },
    };
  }

  // Uniform overcast handling: keep one coherent sky box instead of splitting into false regions.
  let overcastMean = 0;
  let overcastStd = 0;
  if (skyCellLums.length) {
    overcastMean = skyCellLums.reduce((a, b) => a + b, 0) / skyCellLums.length;
    overcastStd = Math.sqrt(
      skyCellLums.reduce((a, v) => a + (v - overcastMean) * (v - overcastMean), 0) / skyCellLums.length,
    );
  }

  const candidateBoxes = [];
  let uniformOvercast = false;

  if (frameCloudFrac >= 0.78 && overcastStd < 0.085) {
    uniformOvercast = true;
    const h = clamp01(skyBottomRow / rows);
    candidateBoxes.push({
      region: { type: 'rect', x: 0.02, y: 0.02, width: 0.96, height: Math.max(0.2, Math.min(0.96, h - 0.04)) },
      score: frameCloudFrac,
    });
  } else {
    // 4-connected component labeling on cloud-active cells above the horizon line.
    const activeThreshold = 0.28;
    const visited = new Uint8Array(cols * rows);
    const padX = 0.02;
    const padY = 0.02;

    for (let r = 0; r < skyBottomRow; r++) {
      for (let c = 0; c < cols; c++) {
        const start = r * cols + c;
        if (visited[start] || cellCloud[start] < activeThreshold || cellNonSky[start] > 0.55) continue;

        const queue = [[r, c]];
        visited[start] = 1;
        let minR = r; let maxR = r;
        let minC = c; let maxC = c;
        let area = 0;
        let cloudMass = 0;

        while (queue.length) {
          const [cr, cc] = queue.pop();
          const ci = cr * cols + cc;
          area++;
          cloudMass += cellCloud[ci];
          if (cr < minR) minR = cr;
          if (cr > maxR) maxR = cr;
          if (cc < minC) minC = cc;
          if (cc > maxC) maxC = cc;

          const neighbors = [[cr - 1, cc], [cr + 1, cc], [cr, cc - 1], [cr, cc + 1]];
          for (const [nr, nc] of neighbors) {
            if (nr < 0 || nr >= skyBottomRow || nc < 0 || nc >= cols) continue;
            const ni = nr * cols + nc;
            if (visited[ni] || cellCloud[ni] < activeThreshold || cellNonSky[ni] > 0.55) continue;
            visited[ni] = 1;
            queue.push([nr, nc]);
          }
        }

        if (area < 2) continue;
        const x = clamp01(minC / cols - padX);
        const y = clamp01(minR / rows - padY);
        const maxX = clamp01((maxC + 1) / cols + padX);
        const maxY = clamp01(Math.min(skyBottomRow, maxR + 1) / rows + padY);
        const widthNorm = maxX - x;
        const heightNorm = maxY - y;
        if (widthNorm < Math.max(0.08, MIN_REGION_SIZE) || heightNorm < Math.max(0.06, MIN_REGION_SIZE)) continue;

        candidateBoxes.push({
          region: {
            type: 'rect',
            x: round3(x),
            y: round3(y),
            width: round3(widthNorm),
            height: round3(heightNorm),
          },
          score: cloudMass,
        });
      }
    }

    // Fallback: if clouds are sparse/wispy below cell-clustering threshold, offer one sky-wide box.
    if (!candidateBoxes.length && frameCloudFrac >= 0.08) {
      const h = clamp01(skyBottomRow / rows);
      candidateBoxes.push({
        region: { type: 'rect', x: 0.04, y: 0.04, width: 0.92, height: Math.max(0.2, Math.min(0.92, h - 0.08)) },
        score: frameCloudFrac,
      });
    }
  }

  const deduped = nonMaxSuppress(candidateBoxes, 0.55).slice(0, maxSuggestions);
  const proposals = [];
  let filteredNoCloudCount = 0;

  for (const cand of deduped) {
    const patch = extractResampledPatch(rgba, safeW, safeH, cand.region, CROP_SAMPLE_SIZE);
    const classified = classifyCropImageData(patch, CROP_SAMPLE_SIZE, CROP_SAMPLE_SIZE, cand.region);
    if (classified.status === 'no_cloud') {
      filteredNoCloudCount++;
      continue;
    }
    proposals.push({
      cloudTypeId: classified.status === 'suggested' ? classified.cloudTypeId : 'unknown',
      status: classified.status,
      confidence: classified.confidence,
      region: cand.region,
      alternatives: classified.alternatives,
      rationale: classified.rationale,
      source: 'offline-local',
    });
  }

  // Sort reading order: top-to-bottom, left-to-right for intuitive review.
  proposals.sort((a, b) => (Math.abs(a.region.y - b.region.y) > 0.12 ? a.region.y - b.region.y : a.region.x - b.region.x));

  const skySummary = !proposals.length
    ? 'No distinct clouds confirmed locally — drag a crop manually if you spot one.'
    : uniformOvercast
      ? 'Uniform overcast layer detected — proposed one sky-wide region.'
      : `Found ${proposals.length} distinct cloud region${proposals.length === 1 ? '' : 's'} locally.`;

  return {
    status: proposals.length ? 'suggested' : 'no_clouds',
    skySummary,
    proposals,
    stats: {
      candidateCount: deduped.length,
      keptCount: proposals.length,
      filteredNoCloudCount,
      uniformOvercast,
      frameCloudFraction: round3(frameCloudFrac),
    },
  };
}
