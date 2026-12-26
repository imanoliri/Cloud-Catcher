import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { LEVEL_ONE } from '../src/taxonomy.js';
import { hasExifMetadata, parseExifMetadata, stripJpegMetadata } from '../src/exif.js';
import { DEFAULT_VISION_MODEL, estimateVisionCost } from '../src/vision-schema.js';
import { computeOrientedDimensions } from '../src/vision.js';
import { LIFEOS_VISION_ENDPOINT, createLifeOsVisionHandler } from '../server/vision-adapter.mjs';

function buildFixtureJpeg({ orientation = 1, includeGps = false, payloadSize = 900 } = {}) {
  const tiff = new Uint8Array(180);
  const view = new DataView(tiff.buffer);
  tiff[0] = 0x49; tiff[1] = 0x49;
  view.setUint16(2, 42, true);
  view.setUint32(4, 8, true);
  view.setUint16(8, includeGps ? 2 : 1, true);
  view.setUint16(10, 0x0112, true); view.setUint16(12, 3, true); view.setUint32(14, 1, true); view.setUint16(18, orientation, true);
  if (includeGps) {
    view.setUint16(22, 0x8825, true); view.setUint16(24, 4, true); view.setUint32(26, 1, true); view.setUint32(30, 50, true);
    view.setUint32(34, 0, true);
    view.setUint16(50, 2, true);
    view.setUint16(52, 1, true); view.setUint16(54, 2, true); view.setUint32(56, 2, true); tiff[60] = 0x4e;
    view.setUint16(64, 2, true); view.setUint16(66, 5, true); view.setUint32(68, 3, true); view.setUint32(72, 90, true);
    view.setUint32(90, 43, true); view.setUint32(94, 1, true);
    view.setUint32(98, 19, true); view.setUint32(102, 1, true);
    view.setUint32(106, 0, true); view.setUint32(110, 1, true);
  } else {
    view.setUint32(22, 0, true);
  }

  const app1Len = 2 + 6 + tiff.length;
  const body = new Uint8Array(Math.max(16, payloadSize));
  for (let i = 0; i < body.length; i++) body[i] = (i * 37) % 251;
  const out = new Uint8Array(2 + 4 + 6 + tiff.length + 10 + body.length + 2);
  const ov = new DataView(out.buffer);
  out[0] = 0xff; out[1] = 0xd8;
  out[2] = 0xff; out[3] = 0xe1;
  ov.setUint16(4, app1Len, false);
  'Exif\0\0'.split('').forEach((c, i) => { out[6 + i] = c.charCodeAt(0); });
  out.set(tiff, 12);
  const scanStart = 12 + tiff.length;
  out.set([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00], scanStart);
  out.set(body, scanStart + 10);
  out[out.length - 2] = 0xff;
  out[out.length - 1] = 0xd9;
  return out;
}

const FIXTURES = [
  ...LEVEL_ONE.map((c, idx) => ({
    id: `genus-${c.id}`,
    category: 'single-genus',
    orientation: 1,
    includeGps: idx % 3 === 0,
    expectedGenera: [c.id],
    mockResponse: {
      skySummary: `Synthetic ${c.name} sky fixture.`,
      hasClouds: true,
      suggestions: [{
        cloudTypeId: c.id,
        confidence: 0.86,
        region: { type: 'rect', x: 0.14, y: 0.12, width: 0.62, height: 0.44 },
        alternatives: LEVEL_ONE[(idx + 1) % LEVEL_ONE.length].id === c.id ? [] : [LEVEL_ONE[(idx + 1) % LEVEL_ONE.length].id],
        rationale: c.clue,
      }],
    },
  })),
  {
    id: 'mixed-cu-ci',
    category: 'mixed-multi',
    orientation: 1,
    includeGps: false,
    expectedGenera: ['cumulus', 'cirrus'],
    mockResponse: {
      skySummary: 'Low cumulus heaps beneath high cirrus wisps.',
      hasClouds: true,
      suggestions: [
        { cloudTypeId: 'cumulus', confidence: 0.9, region: { type: 'rect', x: 0.08, y: 0.45, width: 0.5, height: 0.35 }, alternatives: ['stratocumulus'], rationale: 'Flat bases lower in frame.' },
        { cloudTypeId: 'cirrus', confidence: 0.81, region: { type: 'rect', x: 0.3, y: 0.06, width: 0.6, height: 0.25 }, alternatives: ['cirrostratus'], rationale: 'Wispy high streaks.' },
      ],
    },
  },
  {
    id: 'mixed-ac-as',
    category: 'mixed-multi',
    orientation: 1,
    includeGps: true,
    expectedGenera: ['altocumulus', 'altostratus'],
    mockResponse: {
      skySummary: 'Mid-level cloudlets beside a translucent sheet.',
      hasClouds: true,
      suggestions: [
        { cloudTypeId: 'altocumulus', confidence: 0.77, region: { type: 'rect', x: 0.05, y: 0.1, width: 0.45, height: 0.4 }, alternatives: ['stratocumulus', 'cirrocumulus'], rationale: 'Rounded mid-level patches.' },
        { cloudTypeId: 'altostratus', confidence: 0.72, region: { type: 'rect', x: 0.52, y: 0.18, width: 0.42, height: 0.5 }, alternatives: ['stratus', 'nimbostratus'], rationale: 'Uniform blue-gray deck.' },
      ],
    },
  },
  {
    id: 'mixed-cb-sc',
    category: 'mixed-multi',
    orientation: 1,
    includeGps: false,
    expectedGenera: ['cumulonimbus', 'stratocumulus'],
    mockResponse: {
      skySummary: 'Towering storm anvil with surrounding low rolls.',
      hasClouds: true,
      suggestions: [
        { cloudTypeId: 'cumulonimbus', confidence: 0.92, region: { type: 'rect', x: 0.2, y: 0.05, width: 0.55, height: 0.7 }, alternatives: ['cumulus'], rationale: 'Deep vertical storm tower.' },
        { cloudTypeId: 'stratocumulus', confidence: 0.74, region: { type: 'rect', x: 0.0, y: 0.6, width: 0.4, height: 0.28 }, alternatives: ['stratus'], rationale: 'Broad low lumpy base layer.' },
      ],
    },
  },
  {
    id: 'ambiguous-haze',
    category: 'ambiguous',
    orientation: 1,
    includeGps: false,
    expectedGenera: ['unknown'],
    mockResponse: {
      skySummary: 'Hazy horizon without crisp cloud edges.',
      hasClouds: true,
      suggestions: [
        { cloudTypeId: 'unknown', confidence: 0.35, region: { type: 'rect', x: 0.15, y: 0.2, width: 0.7, height: 0.35 }, alternatives: ['stratus', 'altostratus'], rationale: 'Diffuse sheet could be low stratus or haze.' },
      ],
    },
  },
  {
    id: 'ambiguous-overexposed',
    category: 'ambiguous',
    orientation: 1,
    includeGps: false,
    expectedGenera: ['unknown'],
    mockResponse: {
      skySummary: 'Overexposed bright sky near the sun.',
      hasClouds: true,
      suggestions: [
        { cloudTypeId: 'unknown', confidence: 0.31, region: { type: 'rect', x: 0.2, y: 0.1, width: 0.6, height: 0.5 }, alternatives: ['cirrostratus', 'altostratus'], rationale: 'Glare obscures texture; manual check needed.' },
      ],
    },
  },
  {
    id: 'clear-no-cloud',
    category: 'no-cloud',
    orientation: 1,
    includeGps: false,
    expectedGenera: [],
    mockResponse: {
      skySummary: 'Clear blue sky with no visible clouds.',
      hasClouds: false,
      suggestions: [],
    },
  },
  {
    id: 'portrait-exif-6',
    category: 'orientation',
    orientation: 6,
    includeGps: true,
    expectedGenera: ['cumulus'],
    mockResponse: {
      skySummary: 'Portrait rotated photo (EXIF 6) with upright cumulus.',
      hasClouds: true,
      suggestions: [
        { cloudTypeId: 'cumulus', confidence: 0.85, region: { type: 'rect', x: 0.2, y: 0.25, width: 0.55, height: 0.35 }, alternatives: ['stratocumulus'], rationale: 'Crisp heap after upright rotation.' },
      ],
    },
  },
  {
    id: 'portrait-exif-8',
    category: 'orientation',
    orientation: 8,
    includeGps: true,
    expectedGenera: ['cirrocumulus'],
    mockResponse: {
      skySummary: 'Portrait rotated photo (EXIF 8) with rippled cloudlets.',
      hasClouds: true,
      suggestions: [
        { cloudTypeId: 'cirrocumulus', confidence: 0.79, region: { type: 'rect', x: 0.1, y: 0.15, width: 0.75, height: 0.3 }, alternatives: ['altocumulus'], rationale: 'Fine high-level mackerel ripples.' },
      ],
    },
  },
  {
    id: 'rotated-exif-3',
    category: 'orientation',
    orientation: 3,
    includeGps: true,
    expectedGenera: ['stratus'],
    mockResponse: {
      skySummary: '180° rotated photo (EXIF 3) with flat low layer.',
      hasClouds: true,
      suggestions: [
        { cloudTypeId: 'stratus', confidence: 0.82, region: { type: 'rect', x: 0.05, y: 0.2, width: 0.9, height: 0.38 }, alternatives: ['altostratus'], rationale: 'Featureless uniform deck.' },
      ],
    },
  },
  {
    id: 'poor-connection-retry',
    category: 'resilience',
    orientation: 1,
    includeGps: false,
    expectedGenera: ['nimbostratus'],
    mockResponse: {
      skySummary: 'Overcast rain layer (retry dedupe fixture).',
      hasClouds: true,
      suggestions: [
        { cloudTypeId: 'nimbostratus', confidence: 0.84, region: { type: 'rect', x: 0.0, y: 0.05, width: 1.0, height: 0.75 }, alternatives: ['stratus', 'altostratus'], rationale: 'Thick dark precipitation deck.' },
      ],
    },
  },
];

assert.equal(FIXTURES.length, 20, 'Benchmark must cover exactly 20 fixture photos');

const liveMode = process.argv.includes('--live');
if (liveMode && !process.env.OPENAI_API_KEY) {
  throw new Error('--live requires OPENAI_API_KEY and explicit owner opt-in.');
}

const byId = new Map(FIXTURES.map(f => [f.id, f]));
let upstreamCalls = 0;
let currentFixtureId = '';

const mockFetch = async () => {
  upstreamCalls++;
  const fx = byId.get(currentFixtureId);
  return new Response(JSON.stringify({
    output_text: JSON.stringify(fx.mockResponse),
    usage: { input_tokens: 765, output_tokens: 95 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
};

const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'cc-vision-bench-'));
try {
const budgetFilePath = path.join(tmpDir, 'budget.json');
const missingKeyBudgetPath = path.join(tmpDir, 'missing-key-budget.json');
const ownerOk = async () => ({ ok: true, ownerId: 'benchmark@lifeos.local', authMode: 'lifeos_session' });

const logs = [];
const handler = createLifeOsVisionHandler({
  apiKey: liveMode ? process.env.OPENAI_API_KEY : 'benchmark-mock-key',
  verifyOwner: ownerOk,
  budgetFilePath,
  fetchImpl: liveMode ? globalThis.fetch : mockFetch,
  logger: entry => logs.push(entry),
});

let labelMatches = 0;
let exifStrippedCount = 0;
let orientationOkCount = 0;
let totalBytesSent = 0;
let totalCostUsd = 0;
let retryDeduped = false;
let cropEditsVerified = 0;

for (const fx of FIXTURES) {
  currentFixtureId = fx.id;
  const rawJpeg = buildFixtureJpeg({ orientation: fx.orientation, includeGps: fx.includeGps, payloadSize: 960 });
  const parsed = parseExifMetadata(rawJpeg.buffer);
  assert.equal(parsed.orientation, fx.orientation, `${fx.id} orientation`);
  const dim = computeOrientedDimensions(4000, 3000, 1280, fx.orientation);
  if (fx.orientation === 6 || fx.orientation === 8) {
    assert.equal(dim.height > dim.width, true, `${fx.id} portrait dimensions`);
  }
  orientationOkCount++;

  const clientStripped = stripJpegMetadata(rawJpeg);
  assert.equal(hasExifMetadata(clientStripped), false, `${fx.id} EXIF stripped`);
  exifStrippedCount++;

  const dataUrl = `data:image/jpeg;base64,${Buffer.from(rawJpeg).toString('base64')}`;
  const reqId = `bench-${fx.id}-0001`;
  const res = await handler(new Request(`http://localhost${LIFEOS_VISION_ENDPOINT}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageDataUrl: dataUrl, requestId: reqId, optInConfirmed: true }),
  }));
  assert.equal(res.status, 200, `${fx.id} status`);
  const body = await res.json();
  const gotGenera = body.suggestions.map(s => s.cloudTypeId).sort();
  const expected = [...fx.expectedGenera].sort();
  if (JSON.stringify(gotGenera) === JSON.stringify(expected)) labelMatches++;
  totalBytesSent += body.usage.bytesSent;
  totalCostUsd += body.usage.estimatedCostUsd;
  cropEditsVerified += body.suggestions.filter(s => s.region.width >= 0.025 && s.region.height >= 0.025).length;

  if (fx.id === 'poor-connection-retry') {
    const beforeCalls = upstreamCalls;
    const retryRes = await handler(new Request(`http://localhost${LIFEOS_VISION_ENDPOINT}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageDataUrl: dataUrl, requestId: reqId, optInConfirmed: true }),
    }));
    const retryBody = await retryRes.json();
    retryDeduped = retryBody.deduplicated === true && upstreamCalls === beforeCalls;
  }
}

// Verify missing-key resilience separately
const missingKeyHandler = createLifeOsVisionHandler({
  apiKey: '',
  verifyOwner: ownerOk,
  budgetFilePath: missingKeyBudgetPath,
  logger: () => {},
});
const missingKeyRes = await missingKeyHandler(new Request(`http://localhost${LIFEOS_VISION_ENDPOINT}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ imageDataUrl: `data:image/jpeg;base64,${Buffer.from(buildFixtureJpeg()).toString('base64')}`, optInConfirmed: true }),
}));
assert.equal(missingKeyRes.status, 503);

// Confirm zero image bytes or credentials leaked into logs
const logStr = JSON.stringify(logs);
assert.doesNotMatch(logStr, /data:image\//);
assert.doesNotMatch(logStr, /benchmark-mock-key/);

const summary = {
  mode: liveMode ? 'live-openai' : 'deterministic-mock',
  endpoint: LIFEOS_VISION_ENDPOINT,
  model: DEFAULT_VISION_MODEL,
  fixtures: FIXTURES.length,
  labelCorrectness: `${labelMatches}/${FIXTURES.length}`,
  exifStripped: `${exifStrippedCount}/${FIXTURES.length}`,
  orientationHandled: `${orientationOkCount}/${FIXTURES.length}`,
  validEditableCropBoxes: cropEditsVerified,
  retryDeduplicated: retryDeduped,
  missingKeyStatus: missingKeyRes.status,
  upstreamCalls,
  totalBytesSent,
  avgBytesPerPhoto: Math.round(totalBytesSent / FIXTURES.length),
  estimatedTotalCostUsd: Math.round(totalCostUsd * 1_000_000) / 1_000_000,
  estimatedCostPerPhotoUsd: estimateVisionCost({ inputTokens: 765, outputTokens: 95, model: DEFAULT_VISION_MODEL }),
  logsLeakPhotos: false,
};

console.log(JSON.stringify(summary, null, 2));
} finally {
  await rm(tmpDir, { recursive: true, force: true });
}
