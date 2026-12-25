import test from 'node:test';
import assert from 'node:assert/strict';
import { parseExifMetadata, hasExifMetadata, stripJpegMetadata } from '../src/exif.js';
import { addDetection, addPhoto, emptyLibrary, levelProgress, makeDetection, makePhoto, pendingProposals, updateDetection } from '../src/domain.js';
import { estimateVisionCost, validateVisionSuggestions } from '../src/vision-schema.js';
import { applyOrientationTransform, computeOrientedDimensions } from '../src/vision.js';
import { createVisionHandler } from '../server/vision-adapter.mjs';

function buildExifJpeg({ orientation = 6, littleEndian = true, includeGps = true, includeCom = true } = {}) {
  const tiff = new Uint8Array(180);
  const view = new DataView(tiff.buffer);
  tiff[0] = littleEndian ? 0x49 : 0x4d;
  tiff[1] = littleEndian ? 0x49 : 0x4d;
  view.setUint16(2, 42, littleEndian);
  view.setUint32(4, 8, littleEndian);

  // IFD0: Orientation (0x0112), ExifIFD (0x8769), optional GPSIFD (0x8825)
  const entryCount = includeGps ? 3 : 2;
  view.setUint16(8, entryCount, littleEndian);

  // Entry 0: Orientation SHORT
  view.setUint16(10, 0x0112, littleEndian);
  view.setUint16(12, 3, littleEndian);
  view.setUint32(14, 1, littleEndian);
  view.setUint16(18, orientation, littleEndian);

  // Entry 1: ExifIFD pointer -> 60
  view.setUint16(22, 0x8769, littleEndian);
  view.setUint16(24, 4, littleEndian);
  view.setUint32(26, 1, littleEndian);
  view.setUint32(30, 60, littleEndian);

  if (includeGps) {
    // Entry 2: GPSIFD pointer -> 104
    view.setUint16(34, 0x8825, littleEndian);
    view.setUint16(36, 4, littleEndian);
    view.setUint32(38, 1, littleEndian);
    view.setUint32(42, 104, littleEndian);
    view.setUint32(46, 0, littleEndian);
  } else {
    view.setUint32(34, 0, littleEndian);
  }

  // ExifIFD @ 60: DateTimeOriginal -> string @ 80
  view.setUint16(60, 1, littleEndian);
  view.setUint16(62, 0x9003, littleEndian);
  view.setUint16(64, 2, littleEndian);
  view.setUint32(66, 20, littleEndian);
  view.setUint32(70, 80, littleEndian);
  const dt = '2026:12:25 11:22:33\0';
  for (let i = 0; i < dt.length; i++) tiff[80 + i] = dt.charCodeAt(i);

  if (includeGps) {
    view.setUint16(104, 4, littleEndian);
    // LatRef 'N'
    view.setUint16(106, 1, littleEndian); view.setUint16(108, 2, littleEndian); view.setUint32(110, 2, littleEndian); tiff[114] = 0x4e;
    // Lat @ 156 -> actually 3*8=24 bytes, use bigger buffer below
    view.setUint16(118, 2, littleEndian); view.setUint16(120, 5, littleEndian); view.setUint32(122, 3, littleEndian); view.setUint32(126, 154, littleEndian);
    // LonRef 'W'
    view.setUint16(130, 3, littleEndian); view.setUint16(132, 2, littleEndian); view.setUint32(134, 2, littleEndian); tiff[138] = 0x57;
    // Lon @ 154 (reuse slot cleanly)
    view.setUint16(142, 4, littleEndian); view.setUint16(144, 5, littleEndian); view.setUint32(146, 3, littleEndian); view.setUint32(150, 154, littleEndian);
    view.setUint32(154, 43, littleEndian); view.setUint32(158, 1, littleEndian);
    view.setUint32(162, 19, littleEndian); view.setUint32(166, 1, littleEndian);
    view.setUint32(170, 0, littleEndian); view.setUint32(174, 1, littleEndian);
  }

  const app1PayloadLen = 2 + 6 + tiff.length;
  const comBytes = includeCom ? new Uint8Array([0xff, 0xfe, 0x00, 0x08, 0x48, 0x69, 0x20, 0x63, 0x6c, 0x6f]) : new Uint8Array(0);
  // Minimal SOS scan payload so JPEG looks realistic
  const scan = new Uint8Array([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xaa, 0xbb, 0xff, 0xd9]);

  const out = new Uint8Array(2 + 4 + 6 + tiff.length + comBytes.length + scan.length);
  const ov = new DataView(out.buffer);
  out[0] = 0xff; out[1] = 0xd8;
  out[2] = 0xff; out[3] = 0xe1;
  ov.setUint16(4, app1PayloadLen, false);
  'Exif\0\0'.split('').forEach((c, i) => { out[6 + i] = c.charCodeAt(0); });
  out.set(tiff, 12);
  let cursor = 12 + tiff.length;
  if (comBytes.length) { out.set(comBytes, cursor); cursor += comBytes.length; }
  out.set(scan, cursor);
  return out;
}

function toDataUrl(bytes, mime = 'image/jpeg') {
  return `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`;
}

test('parseExifMetadata extracts orientation for little-endian and big-endian JPEGs', () => {
  for (const orient of [1, 3, 6, 8]) {
    const le = buildExifJpeg({ orientation: orient, littleEndian: true });
    assert.equal(parseExifMetadata(le.buffer).orientation, orient);
    const be = buildExifJpeg({ orientation: orient, littleEndian: false });
    assert.equal(parseExifMetadata(be.buffer).orientation, orient);
  }
});

test('stripJpegMetadata removes EXIF, GPS, and COM segments while keeping valid JPEG scan', () => {
  const withExif = buildExifJpeg({ orientation: 6, includeGps: true, includeCom: true });
  assert.equal(hasExifMetadata(withExif), true);
  assert.ok(parseExifMetadata(withExif.buffer).gps);

  const stripped = stripJpegMetadata(withExif);
  assert.equal(hasExifMetadata(stripped), false);
  assert.equal(stripped[0], 0xff);
  assert.equal(stripped[1], 0xd8);
  assert.equal(stripped[stripped.length - 2], 0xff);
  assert.equal(stripped[stripped.length - 1], 0xd9);
  assert.ok(stripped.byteLength < withExif.byteLength);
  assert.deepEqual(parseExifMetadata(stripped.buffer), {});
  assert.deepEqual(stripJpegMetadata(new Uint8Array([1, 2, 3, 4])), new Uint8Array([1, 2, 3, 4]));
});

test('computeOrientedDimensions swaps axes for portrait EXIF orientations 5..8', () => {
  const landscape = computeOrientedDimensions(4000, 3000, 1280, 1);
  assert.deepEqual({ width: landscape.width, height: landscape.height, swapsAxes: landscape.swapsAxes }, { width: 1280, height: 960, swapsAxes: false });
  const portrait = computeOrientedDimensions(4000, 3000, 1280, 6);
  assert.deepEqual({ width: portrait.width, height: portrait.height, swapsAxes: portrait.swapsAxes }, { width: 960, height: 1280, swapsAxes: true });
  const ops = [];
  applyOrientationTransform({ transform: (...args) => ops.push(args) }, 960, 1280, 6);
  assert.deepEqual(ops, [[0, 1, -1, 0, 960, 0]]);
});

test('validateVisionSuggestions normalizes boxes, allows unknown, deduplicates alternatives, and rejects invalid shapes', () => {
  assert.throws(() => validateVisionSuggestions(null));
  assert.throws(() => validateVisionSuggestions({ suggestions: 'nope' }));

  const valid = validateVisionSuggestions({
    skySummary: '  Mixed\n sky   with puffs  ',
    hasClouds: true,
    suggestions: [
      {
        cloudTypeId: 'CUMULUS',
        confidence: 1.4,
        region: { type: 'rect', x: 0.8, y: 0.2, width: 0.5, height: 0.4 },
        alternatives: ['stratocumulus', 'cumulus', 'invalid', 'stratocumulus', 'altocumulus'],
        rationale: 'Puffy flat-based heaps.\u0007',
      },
      {
        cloudTypeId: 'mysterious-puff',
        confidence: -0.2,
        region: { type: 'rect', x: 0.1, y: 0.1, width: 0.3, height: 0.25 },
        alternatives: ['cirrus'],
        rationale: 'Ambiguous thin patch.',
      },
      {
        cloudTypeId: 'cirrus',
        confidence: 0.9,
        region: { type: 'rect', x: 0.1, y: 0.1, width: 0.01, height: 0.01 },
        alternatives: [],
        rationale: 'Too tiny — should drop.',
      },
    ],
  });

  assert.equal(valid.status, 'suggested');
  assert.equal(valid.hasClouds, true);
  assert.equal(valid.skySummary, 'Mixed sky with puffs');
  assert.equal(valid.suggestions.length, 2);
  assert.deepEqual(valid.suggestions[0].region, { type: 'rect', x: 0.8, y: 0.2, width: 0.2, height: 0.4 });
  assert.equal(valid.suggestions[0].confidence, 1);
  assert.deepEqual(valid.suggestions[0].alternatives, ['stratocumulus', 'altocumulus']);
  assert.equal(valid.suggestions[1].cloudTypeId, 'unknown');
  assert.equal(valid.suggestions[1].confidence, 0);

  const clearSky = validateVisionSuggestions({ skySummary: 'Clear blue sky.', hasClouds: false, suggestions: [] });
  assert.equal(clearSky.status, 'no_clouds');
  assert.equal(clearSky.hasClouds, false);
  assert.deepEqual(clearSky.suggestions, []);
});

test('domain allows unknown detections only when proposed or rejected and never advances progress', () => {
  let lib = emptyLibrary();
  const photo = makePhoto({ location: 'San Sebastián' });
  lib = addPhoto(lib, photo);
  const det = makeDetection({ photoId: photo.id, cloudTypeId: 'unknown', status: 'proposed', source: 'vision-pilot', visionRequestId: 'vis-test-123' });
  lib = addDetection(lib, det);

  assert.equal(det.visionRequestId, 'vis-test-123');
  assert.equal(pendingProposals(lib).length, 1);
  assert.equal(levelProgress(lib).caught, 0);

  assert.throws(() => makeDetection({ photoId: photo.id, cloudTypeId: 'unknown', status: 'confirmed' }), /Choose one of the ten cloud genera/);
  assert.throws(() => updateDetection(lib, det.id, { status: 'confirmed' }), /Choose one of the ten cloud genera/);

  lib = updateDetection(lib, det.id, { cloudTypeId: 'cirrus', status: 'confirmed' });
  assert.equal(levelProgress(lib).caught, 1);
  assert.throws(() => updateDetection(lib, det.id, { cloudTypeId: 'unknown' }), /Choose one of the ten cloud genera/);
});

test('vision adapter returns 503 when OPENAI_API_KEY is missing', async () => {
  const logs = [];
  const handler = createVisionHandler({ apiKey: '', logger: e => logs.push(e) });
  const req = new Request('http://localhost/.netlify/functions/suggest-clouds', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageDataUrl: toDataUrl(buildExifJpeg()) }),
  });
  const res = await handler(req);
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.error, 'vision_unconfigured');
  assert.equal(logs.length, 1);
});

test('vision adapter enforces size cap, strips EXIF, deduplicates retries, enforces spend cap, and never logs photo bytes', async () => {
  const logs = [];
  const capturedUpstream = [];
  const jpegWithExif = buildExifJpeg({ orientation: 6, includeGps: true, includeCom: true });
  const dataUrl = toDataUrl(jpegWithExif);

  const handler = createVisionHandler({
    apiKey: 'test-server-secret-value',
    maxImageBytes: 2048,
    maxDailySpendUsd: 0.0005,
    logger: e => logs.push(e),
    fetchImpl: async (url, init) => {
      capturedUpstream.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response(JSON.stringify({
        output_text: JSON.stringify({
          skySummary: 'Puffy cumulus patch.',
          hasClouds: true,
          suggestions: [{
            cloudTypeId: 'cumulus',
            confidence: 0.88,
            region: { type: 'rect', x: 0.1, y: 0.2, width: 0.5, height: 0.4 },
            alternatives: ['stratocumulus'],
            rationale: 'Crisp sunlit tops.',
          }],
        }),
        usage: { input_tokens: 900, output_tokens: 150 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });

  // Oversized rejected with 413
  const oversized = new Uint8Array(2500);
  oversized[0] = 0xff; oversized[1] = 0xd8; oversized[2] = 0xff;
  const bigRes = await handler(new Request('http://localhost/.netlify/functions/suggest-clouds', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageDataUrl: toDataUrl(oversized) }),
  }));
  assert.equal(bigRes.status, 413);

  // First call goes upstream with EXIF stripped and store: false
  const req1 = new Request('http://localhost/.netlify/functions/suggest-clouds', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageDataUrl: dataUrl, requestId: 'vis-retry-test-001' }),
  });
  const res1 = await handler(req1);
  assert.equal(res1.status, 200);
  const body1 = await res1.json();
  assert.equal(body1.deduplicated, false);
  assert.equal(body1.suggestions.length, 1);
  assert.ok(body1.usage.exifStrippedBytes > 0);
  assert.equal(body1.usage.estimatedCostUsd, estimateVisionCost({ inputTokens: 900, outputTokens: 150 }));

  assert.equal(capturedUpstream.length, 1);
  assert.equal(capturedUpstream[0].url, 'https://api.openai.com/v1/responses');
  assert.equal(capturedUpstream[0].body.store, false);
  assert.equal(capturedUpstream[0].body.text.format.type, 'json_schema');
  assert.equal(capturedUpstream[0].body.text.format.strict, true);

  const sentUrl = capturedUpstream[0].body.input[1].content[1].image_url;
  const sentBytes = Buffer.from(sentUrl.split(',')[1], 'base64');
  assert.equal(hasExifMetadata(sentBytes), false, 'Server must strip EXIF/GPS before calling OpenAI');

  // Retry with identical requestId deduplicates without hitting OpenAI twice
  const res2 = await handler(new Request('http://localhost/.netlify/functions/suggest-clouds', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageDataUrl: dataUrl, requestId: 'vis-retry-test-001' }),
  }));
  assert.equal(res2.status, 200);
  const body2 = await res2.json();
  assert.equal(body2.deduplicated, true);
  assert.equal(capturedUpstream.length, 1);

  // Spend cap triggers 429 on a new requestId once daily budget is reached
  const res3 = await handler(new Request('http://localhost/.netlify/functions/suggest-clouds', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageDataUrl: dataUrl, requestId: 'vis-retry-test-002' }),
  }));
  assert.equal(res3.status, 429);
  assert.equal((await res3.json()).error, 'budget_exceeded');

  // Logs must never contain image data URLs, raw base64, or API key
  const joinedLogs = JSON.stringify(logs);
  assert.doesNotMatch(joinedLogs, /data:image\//);
  assert.doesNotMatch(joinedLogs, /test-server-secret-value/);
  assert.doesNotMatch(joinedLogs, /imageDataUrl/);
});
