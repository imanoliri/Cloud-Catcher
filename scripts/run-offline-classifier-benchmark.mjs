import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { LEVEL_ONE } from '../src/taxonomy.js';
import { CROP_SAMPLE_SIZE, classifyCropImageData } from '../src/offline-classifier-core.js';
import { FRAME_SAMPLE_HEIGHT, FRAME_SAMPLE_WIDTH, computeRegionIoU, proposeCloudRegions } from '../src/region-proposer.js';
import { estimateOfflineModelSizeBytes } from '../src/offline-model.js';

function makeRgba(width, height, painter) {
  const buf = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = painter(x, y, width, height);
      const i = (y * width + x) * 4;
      buf[i] = Math.max(0, Math.min(255, Math.round(r)));
      buf[i + 1] = Math.max(0, Math.min(255, Math.round(g)));
      buf[i + 2] = Math.max(0, Math.min(255, Math.round(b)));
      buf[i + 3] = 255;
    }
  }
  return buf;
}

function blueSky(y, h) {
  const t = y / Math.max(1, h - 1);
  return [55 + t * 28, 128 + t * 30, 224 + t * 14];
}

// Deterministic synthetic patches matching physical cloud characteristics.
export function buildSyntheticCropFixture(kind, size = CROP_SAMPLE_SIZE) {
  switch (kind) {
    case 'cirrus':
      return {
        context: { height: 0.25 },
        rgba: makeRgba(size, size, (x, y, w, h) => {
          const streak = Math.sin(y * 0.72) > 0.48 && x > w * 0.08 && x < w * 0.92;
          return streak ? [242, 245, 250] : blueSky(y, h);
        }),
      };
    case 'cirrocumulus':
      return {
        context: { height: 0.28 },
        rgba: makeRgba(size, size, (x, y, w, h) => {
          const ripple = Math.sin(x * 1.65) * Math.sin(y * 1.65);
          if (ripple > 0.08) return [242, 244, 248];
          return [194, 204, 220];
        }),
      };
    case 'cirrostratus':
      return {
        context: { height: 0.42 },
        rgba: makeRgba(size, size, (x, y) => {
          const n = ((x + y) % 5) * 0.8;
          return [224 + n, 228 + n, 236 + n];
        }),
      };
    case 'altocumulus':
      return {
        context: { height: 0.35 },
        rgba: makeRgba(size, size, (x, y, w, h) => {
          const cx = ((x / 8) % 1) - 0.5;
          const cy = ((y / 8) % 1) - 0.5;
          const r2 = cx * cx + cy * cy;
          if (r2 < 0.17) return [218, 222, 228];
          return [142, 162, 192];
        }),
      };
    case 'altostratus':
      return {
        context: { height: 0.45 },
        rgba: makeRgba(size, size, (x, y) => {
          const wv = Math.sin(y * 0.15) * 3;
          return [136 + wv, 154 + wv, 188 + wv];
        }),
      };
    case 'nimbostratus':
      return {
        context: { height: 0.55 },
        rgba: makeRgba(size, size, (x, y) => {
          const wv = Math.sin(x * 0.12 + y * 0.08) * 3;
          return [68 + wv, 72 + wv, 78 + wv];
        }),
      };
    case 'stratocumulus':
      return {
        context: { height: 0.32 },
        rgba: makeRgba(size, size, (x, y) => {
          const bx = Math.floor(x / 16);
          const by = Math.floor(y / 16);
          const light = ((bx + by) % 2 === 0);
          return light ? [184, 188, 194] : [92, 98, 108];
        }),
      };
    case 'stratus':
      return {
        context: { height: 0.30 },
        rgba: makeRgba(size, size, (x, y) => {
          const v = 136 + Math.sin(y * 0.1) * 2;
          return [v, v, v];
        }),
      };
    case 'cumulus':
      return {
        context: { height: 0.34 },
        rgba: makeRgba(size, size, (x, y, w, h) => {
          const nx = (x / w - 0.5) / 0.34;
          const ny = (y / h - 0.48) / 0.30;
          if (nx * nx + ny * ny < 1) {
            const topLight = y < h * 0.52 ? 245 : 196;
            return [topLight, topLight, topLight + 3];
          }
          return blueSky(y, h);
        }),
      };
    case 'cumulonimbus':
      return {
        context: { height: 0.78 },
        rgba: makeRgba(size, size, (x, y, w, h) => {
          const inTop = y < h * 0.42 && x > w * 0.14 && x < w * 0.86;
          const inMid = y >= h * 0.42 && y < h * 0.65 && x > w * 0.22 && x < w * 0.78;
          const inBase = y >= h * 0.65 && x > w * 0.12 && x < w * 0.88;
          if (inTop) return [242, 244, 248];
          if (inMid) return [168, 174, 184];
          if (inBase) return [56, 60, 70];
          return blueSky(y, h);
        }),
      };
    case 'clear_sky':
      return {
        context: { height: 0.35 },
        rgba: makeRgba(size, size, (_x, y, _w, h) => blueSky(y, h)),
      };
    case 'buildings_ground':
      return {
        context: { height: 0.3 },
        rgba: makeRgba(size, size, (x, y) => ((x + y) % 8 < 4 ? [96, 70, 52] : [48, 86, 44])),
      };
    case 'overexposed_glare':
      return {
        context: { height: 0.4 },
        rgba: makeRgba(size, size, () => [252, 252, 253]),
      };
    default:
      throw new Error(`Unknown fixture kind: ${kind}`);
  }
}

export function buildSyntheticScene(sceneName, w = FRAME_SAMPLE_WIDTH, h = FRAME_SAMPLE_HEIGHT) {
  if (sceneName === 'clear_sky') {
    return makeRgba(w, h, (_x, y) => blueSky(y, h));
  }
  if (sceneName === 'uniform_overcast') {
    return makeRgba(w, h, (_x, y) => [140 + Math.sin(y * 0.08) * 3, 142 + Math.sin(y * 0.08) * 3, 145 + Math.sin(y * 0.08) * 3]);
  }
  if (sceneName === 'single_cloud') {
    return makeRgba(w, h, (x, y) => {
      const dx = (x / w - 0.52) / 0.22;
      const dy = (y / h - 0.38) / 0.16;
      if (dx * dx + dy * dy < 1) {
        const l = y < h * 0.38 ? 244 : 196;
        return [l, l, l + 4];
      }
      return blueSky(y, h);
    });
  }
  if (sceneName === 'multi_genus_horizon') {
    return makeRgba(w, h, (x, y) => {
      // Buildings & trees horizon strip at bottom 18%
      if (y >= h * 0.82) return ((x >> 3) % 2 === 0 ? [84, 58, 42] : [42, 74, 38]);
      // Left upper cirrus wisps
      if (x >= w * 0.08 && x <= w * 0.46 && y >= h * 0.10 && y <= h * 0.28 && Math.sin(y * 0.9) > 0.2) {
        return [242, 245, 250];
      }
      // Right lower cumulus heap
      const dx = (x / w - 0.72) / 0.17;
      const dy = (y / h - 0.54) / 0.17;
      if (dx * dx + dy * dy < 1) {
        const l = y < h * 0.52 ? 246 : 192;
        return [l, l, l + 3];
      }
      return blueSky(y, h);
    });
  }
  if (sceneName === 'three_clouds') {
    return makeRgba(w, h, (x, y) => {
      const blobs = [
        [0.18, 0.24, 0.11, 0.10],
        [0.72, 0.26, 0.13, 0.11],
        [0.44, 0.64, 0.16, 0.13],
      ];
      for (const [cx, cy, rx, ry] of blobs) {
        const dx = (x / w - cx) / rx;
        const dy = (y / h - cy) / ry;
        if (dx * dx + dy * dy < 1) {
          const l = y < h * cy ? 244 : 198;
          return [l, l, l + 3];
        }
      }
      return blueSky(y, h);
    });
  }
  throw new Error(`Unknown scene: ${sceneName}`);
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const perClass = {};
  let correct = 0;
  let totalLatencyMs = 0;
  const tColdStart = performance.now();
  const firstFx = buildSyntheticCropFixture('cumulus');
  classifyCropImageData(firstFx.rgba, CROP_SAMPLE_SIZE, CROP_SAMPLE_SIZE, firstFx.context);
  const coldMs = performance.now() - tColdStart;

  for (const c of LEVEL_ONE) {
    const fx = buildSyntheticCropFixture(c.id);
    const t0 = performance.now();
    const res = classifyCropImageData(fx.rgba, CROP_SAMPLE_SIZE, CROP_SAMPLE_SIZE, fx.context);
    totalLatencyMs += performance.now() - t0;
    const hit = res.status === 'suggested' && res.cloudTypeId === c.id;
    if (hit) correct++;
    perClass[c.id] = { status: res.status, predicted: res.cloudTypeId, confidence: res.confidence, correct: hit };
  }

  let falseConfidentNonCloud = 0;
  const nonCloudResults = {};
  for (const nc of ['clear_sky', 'buildings_ground', 'overexposed_glare']) {
    const fx = buildSyntheticCropFixture(nc);
    const res = classifyCropImageData(fx.rgba, CROP_SAMPLE_SIZE, CROP_SAMPLE_SIZE, fx.context);
    const bad = res.status === 'suggested';
    if (bad) falseConfidentNonCloud++;
    nonCloudResults[nc] = { status: res.status, predicted: res.cloudTypeId, confidence: res.confidence };
  }

  const sceneResults = {};
  for (const s of ['clear_sky', 'uniform_overcast', 'single_cloud', 'multi_genus_horizon', 'three_clouds']) {
    const rgba = buildSyntheticScene(s);
    const t0 = performance.now();
    const res = proposeCloudRegions(rgba, FRAME_SAMPLE_WIDTH, FRAME_SAMPLE_HEIGHT);
    const ms = Math.round((performance.now() - t0) * 100) / 100;
    let maxPairIoU = 0;
    for (let i = 0; i < res.proposals.length; i++) {
      for (let j = i + 1; j < res.proposals.length; j++) {
        maxPairIoU = Math.max(maxPairIoU, computeRegionIoU(res.proposals[i].region, res.proposals[j].region));
      }
    }
    sceneResults[s] = {
      status: res.status,
      proposalCount: res.proposals.length,
      uniformOvercast: res.stats.uniformOvercast,
      maxPairIoU: Math.round(maxPairIoU * 1000) / 1000,
      genera: res.proposals.map(p => p.cloudTypeId),
      latencyMs: ms,
    };
  }

  const report = {
    modelBytes: estimateOfflineModelSizeBytes(),
    coldLatencyMs: Math.round(coldMs * 100) / 100,
    avgCropLatencyMs: Math.round((totalLatencyMs / LEVEL_ONE.length) * 100) / 100,
    perClassAccuracy: `${correct}/${LEVEL_ONE.length}`,
    localHandledFraction: Math.round((correct / LEVEL_ONE.length) * 1000) / 1000,
    falseConfidentNonCloud,
    perClass,
    nonCloudResults,
    sceneResults,
  };

  console.log(JSON.stringify(report, null, 2));
  assert.equal(correct, LEVEL_ONE.length, `Expected all 10 Level-1 synthetic genera classified correctly, got ${correct}/${LEVEL_ONE.length}`);
  assert.equal(falseConfidentNonCloud, 0, 'Non-cloud / overexposed fixtures must never return a false confident genus');
  assert.equal(sceneResults.clear_sky.proposalCount, 0, 'Clear sky must produce 0 boxes');
  assert.equal(sceneResults.uniform_overcast.proposalCount, 1, 'Uniform overcast must produce 1 box');
  assert.equal(sceneResults.single_cloud.proposalCount, 1, 'Single cloud must produce 1 box');
  assert.ok(sceneResults.multi_genus_horizon.proposalCount >= 2, 'Multi-genus scene must produce >= 2 boxes');
  assert.equal(sceneResults.three_clouds.proposalCount, 3, 'Three-cloud scene must produce 3 boxes');
}
