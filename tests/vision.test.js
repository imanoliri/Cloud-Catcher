import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { parseExifMetadata, hasExifMetadata, stripJpegMetadata } from '../src/exif.js';
import { addDetection, addPhoto, emptyLibrary, levelProgress, makeDetection, makePhoto, pendingProposals, updateDetection } from '../src/domain.js';
import { estimateVisionCost, validateVisionSuggestions } from '../src/vision-schema.js';
import {
  DEFAULT_LIFEOS_VISION_ENDPOINT,
  LEGACY_VISION_ENDPOINT,
  applyOrientationTransform,
  computeOrientedDimensions,
  fetchLifeOsVisionStatus,
  requestCloudSuggestions,
  resetVisionClientCache,
} from '../src/vision.js';
import {
  createLifeOsVisionHandler,
  handleLegacyVisionRoute,
} from '../server/vision-adapter.mjs';
import { createOwnerAuthorizer } from '../server/lifeos-auth.mjs';
import { createFileVisionBudgetStore } from '../server/vision-budget-store.mjs';

function buildExifJpeg({ orientation = 6, littleEndian = true, includeGps = true, includeCom = true } = {}) {
  const tiff = new Uint8Array(180);
  const view = new DataView(tiff.buffer);
  tiff[0] = littleEndian ? 0x49 : 0x4d;
  tiff[1] = littleEndian ? 0x49 : 0x4d;
  view.setUint16(2, 42, littleEndian);
  view.setUint32(4, 8, littleEndian);

  const entryCount = includeGps ? 3 : 2;
  view.setUint16(8, entryCount, littleEndian);

  view.setUint16(10, 0x0112, littleEndian);
  view.setUint16(12, 3, littleEndian);
  view.setUint32(14, 1, littleEndian);
  view.setUint16(18, orientation, littleEndian);

  view.setUint16(22, 0x8769, littleEndian);
  view.setUint16(24, 4, littleEndian);
  view.setUint32(26, 1, littleEndian);
  view.setUint32(30, 60, littleEndian);

  if (includeGps) {
    view.setUint16(34, 0x8825, littleEndian);
    view.setUint16(36, 4, littleEndian);
    view.setUint32(38, 1, littleEndian);
    view.setUint32(42, 104, littleEndian);
    view.setUint32(46, 0, littleEndian);
  } else {
    view.setUint32(34, 0, littleEndian);
  }

  view.setUint16(60, 1, littleEndian);
  view.setUint16(62, 0x9003, littleEndian);
  view.setUint16(64, 2, littleEndian);
  view.setUint32(66, 20, littleEndian);
  view.setUint32(70, 80, littleEndian);
  const dt = '2026:12:25 11:22:33\0';
  for (let i = 0; i < dt.length; i++) tiff[80 + i] = dt.charCodeAt(i);

  if (includeGps) {
    view.setUint16(104, 4, littleEndian);
    view.setUint16(106, 1, littleEndian); view.setUint16(108, 2, littleEndian); view.setUint32(110, 2, littleEndian); tiff[114] = 0x4e;
    view.setUint16(118, 2, littleEndian); view.setUint16(120, 5, littleEndian); view.setUint32(122, 3, littleEndian); view.setUint32(126, 154, littleEndian);
    view.setUint16(130, 3, littleEndian); view.setUint16(132, 2, littleEndian); view.setUint32(134, 2, littleEndian); tiff[138] = 0x57;
    view.setUint16(142, 4, littleEndian); view.setUint16(144, 5, littleEndian); view.setUint32(146, 3, littleEndian); view.setUint32(150, 154, littleEndian);
    view.setUint32(154, 43, littleEndian); view.setUint32(158, 1, littleEndian);
    view.setUint32(162, 19, littleEndian); view.setUint32(166, 1, littleEndian);
    view.setUint32(170, 0, littleEndian); view.setUint32(174, 1, littleEndian);
  }

  const app1PayloadLen = 2 + 6 + tiff.length;
  const comBytes = includeCom ? new Uint8Array([0xff, 0xfe, 0x00, 0x08, 0x48, 0x69, 0x20, 0x63, 0x6c, 0x6f]) : new Uint8Array(0);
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

function makeMockResponse({ cloudTypeId = 'cumulus', inputTokens = 900, outputTokens = 150 } = {}) {
  return new Response(JSON.stringify({
    output_text: JSON.stringify({
      skySummary: 'Puffy cumulus patch.',
      hasClouds: true,
      suggestions: [{
        cloudTypeId,
        confidence: 0.88,
        region: { type: 'rect', x: 0.1, y: 0.2, width: 0.5, height: 0.4 },
        alternatives: ['stratocumulus'],
        rationale: 'Crisp sunlit tops.',
      }],
    }),
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

const ownerOk = async () => ({ ok: true, ownerId: 'owner@lifeos.local', authMode: 'lifeos_session' });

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
  const det = makeDetection({ photoId: photo.id, cloudTypeId: 'unknown', status: 'proposed', source: 'lifeos-vision', visionRequestId: 'vis-test-123' });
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

test('legacy route is retired (410) and client rejects legacy endpoint with zero calls', async () => {
  let upstreamCalls = 0;
  const handler = createLifeOsVisionHandler({
    apiKey: 'test-server-secret-value',
    verifyOwner: ownerOk,
    fetchImpl: async () => {
      upstreamCalls++;
      return makeMockResponse();
    },
    logger: () => {},
  });

  const legacyRes = await handler(new Request(`http://localhost${LEGACY_VISION_ENDPOINT}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageDataUrl: toDataUrl(buildExifJpeg()), optInConfirmed: true }),
  }));
  assert.equal(legacyRes.status, 410);
  assert.equal((await legacyRes.json()).error, 'legacy_route_retired');
  assert.equal(handleLegacyVisionRoute().status, 410);
  assert.equal(upstreamCalls, 0);

  resetVisionClientCache();
  let clientCalls = 0;
  const clientFetch = async () => { clientCalls++; return new Response('{}'); };
  await assert.rejects(
    () => fetchLifeOsVisionStatus({ endpoint: LEGACY_VISION_ENDPOINT, fetchImpl: clientFetch }),
    err => err.code === 'legacy_route_retired' && err.status === 410,
  );
  await assert.rejects(
    () => requestCloudSuggestions({ dataUrl: toDataUrl(buildExifJpeg()), requestId: 'vis-legacy-001' }, { endpoint: LEGACY_VISION_ENDPOINT, optInConfirmed: true, fetchImpl: clientFetch }),
    err => err.code === 'legacy_route_retired' && err.status === 410,
  );
  assert.equal(clientCalls, 0);
});

test('signed-out, non-owner, unconfigured auth, and failing auth verifier make zero billable calls', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'cc-vision-auth-'));
  try {
    const budgetFilePath = path.join(tmpDir, 'budget.json');
    let upstreamCalls = 0;
    const imageBody = JSON.stringify({ imageDataUrl: toDataUrl(buildExifJpeg()), optInConfirmed: true, requestId: 'vis-auth-001' });

    // 1. Unconfigured authorizer -> 503 fail closed
    const unconfiguredHandler = createLifeOsVisionHandler({
      apiKey: 'test-key',
      budgetFilePath,
      fetchImpl: async () => { upstreamCalls++; return makeMockResponse(); },
      logger: () => {},
    });
    const rUnconf = await unconfiguredHandler(new Request(`http://localhost${DEFAULT_LIFEOS_VISION_ENDPOINT}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: imageBody,
    }));
    assert.equal(rUnconf.status, 503);
    assert.equal((await rUnconf.json()).error, 'auth_check_unavailable');

    // 2. Signed-out tailnet caller -> 401
    const tailnetHandler = createLifeOsVisionHandler({
      apiKey: 'test-key',
      budgetFilePath,
      ownerLogin: 'owner@lifeos.local',
      trustTailscaleHeader: true,
      fetchImpl: async () => { upstreamCalls++; return makeMockResponse(); },
      logger: () => {},
    });
    const rSignedOut = await tailnetHandler(new Request(`http://localhost${DEFAULT_LIFEOS_VISION_ENDPOINT}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: imageBody,
    }));
    assert.equal(rSignedOut.status, 401);
    assert.equal((await rSignedOut.json()).error, 'owner_auth_required');

    // 3. Non-owner tailnet caller -> 403
    const rNonOwner = await tailnetHandler(new Request(`http://localhost${DEFAULT_LIFEOS_VISION_ENDPOINT}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Tailscale-User-Login': 'guest@lifeos.local' },
      body: imageBody,
    }));
    assert.equal(rNonOwner.status, 403);
    assert.equal((await rNonOwner.json()).error, 'owner_only');

    // 4. Introspection returning agent principal -> 403
    const verifyAgent = createOwnerAuthorizer({
      authVerifyUrl: 'http://lifeos.internal/auth/me',
      fetchImpl: async () => new Response(JSON.stringify({ principal: 'agent', user: 'durin' }), { status: 200 }),
    });
    assert.equal((await verifyAgent(new Request(`http://localhost${DEFAULT_LIFEOS_VISION_ENDPOINT}`))).status, 403);

    // 5. Introspection backend crashing -> 503 fail closed
    const verifyDown = createOwnerAuthorizer({
      authVerifyUrl: 'http://lifeos.internal/auth/me',
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
    });
    assert.equal((await verifyDown(new Request(`http://localhost${DEFAULT_LIFEOS_VISION_ENDPOINT}`))).status, 503);

    // 6. Thrown custom verifyOwner -> 503 fail closed
    const throwingHandler = createLifeOsVisionHandler({
      apiKey: 'test-key',
      budgetFilePath,
      verifyOwner: async () => { throw new Error('boom'); },
      fetchImpl: async () => { upstreamCalls++; return makeMockResponse(); },
      logger: () => {},
    });
    const rThrow = await throwingHandler(new Request(`http://localhost${DEFAULT_LIFEOS_VISION_ENDPOINT}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: imageBody,
    }));
    assert.equal(rThrow.status, 503);

    // 7. Cross-origin POST from owner session -> 403 CSRF block
    const rCrossOrigin = await tailnetHandler(new Request(`http://localhost${DEFAULT_LIFEOS_VISION_ENDPOINT}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Tailscale-User-Login': 'owner@lifeos.local',
        Host: 'lifeos.local',
        Origin: 'https://evil.example',
      },
      body: imageBody,
    }));
    assert.equal(rCrossOrigin.status, 403);
    assert.equal((await rCrossOrigin.json()).error, 'cross_origin_forbidden');

    assert.equal(upstreamCalls, 0);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('missing or corrupt budget store fails closed with 503 and zero billable calls', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'cc-vision-budget-err-'));
  try {
    let upstreamCalls = 0;
    const body = JSON.stringify({ imageDataUrl: toDataUrl(buildExifJpeg()), optInConfirmed: true, requestId: 'vis-budget-err-01' });

    // No budgetFilePath configured
    const noBudgetHandler = createLifeOsVisionHandler({
      apiKey: 'test-key',
      verifyOwner: ownerOk,
      fetchImpl: async () => { upstreamCalls++; return makeMockResponse(); },
      logger: () => {},
    });
    const rNoBudget = await noBudgetHandler(new Request(`http://localhost${DEFAULT_LIFEOS_VISION_ENDPOINT}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
    }));
    assert.equal(rNoBudget.status, 503);
    assert.equal((await rNoBudget.json()).error, 'budget_check_unavailable');

    // Corrupt budget file
    const corruptPath = path.join(tmpDir, 'corrupt.json');
    await writeFile(corruptPath, '{not valid json', 'utf8');
    const corruptHandler = createLifeOsVisionHandler({
      apiKey: 'test-key',
      verifyOwner: ownerOk,
      budgetFilePath: corruptPath,
      fetchImpl: async () => { upstreamCalls++; return makeMockResponse(); },
      logger: () => {},
    });
    const rCorruptStatus = await corruptHandler(new Request(`http://localhost${DEFAULT_LIFEOS_VISION_ENDPOINT}`, { method: 'GET' }));
    assert.equal(rCorruptStatus.status, 200);
    assert.equal((await rCorruptStatus.json()).budget.available, false);

    const rCorruptPost = await corruptHandler(new Request(`http://localhost${DEFAULT_LIFEOS_VISION_ENDPOINT}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
    }));
    assert.equal(rCorruptPost.status, 503);
    assert.equal((await rCorruptPost.json()).error, 'budget_check_unavailable');
    assert.equal(upstreamCalls, 0);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('owner GET discloses provider and separate billing; POST requires explicit opt-in and missing key returns 503', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'cc-vision-disclosure-'));
  try {
    const budgetFilePath = path.join(tmpDir, 'budget.json');
    const logs = [];
    const handler = createLifeOsVisionHandler({
      apiKey: '',
      verifyOwner: ownerOk,
      budgetFilePath,
      logger: e => logs.push(e),
    });

    const statusRes = await handler(new Request(`http://localhost${DEFAULT_LIFEOS_VISION_ENDPOINT}`, { method: 'GET' }));
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.authorized, true);
    assert.equal(statusJson.configured, false);
    assert.equal(statusJson.billingEnabled, false);
    assert.equal(statusJson.provider.id, 'openai-responses');
    assert.equal(statusJson.provider.separateBilling, true);
    assert.equal(statusJson.budget.persistent, true);
    assert.equal(statusJson.budget.available, true);
    assert.equal(statusJson.privacy.exifStripped, true);
    assert.equal(statusJson.privacy.proposalsOnly, true);

    // Missing opt-in rejected before key check
    const noOptIn = await handler(new Request(`http://localhost${DEFAULT_LIFEOS_VISION_ENDPOINT}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageDataUrl: toDataUrl(buildExifJpeg()) }),
    }));
    assert.equal(noOptIn.status, 400);
    assert.equal((await noOptIn.json()).error, 'opt_in_required');

    // Missing key returns 503 once opt-in is confirmed
    const missingKey = await handler(new Request(`http://localhost${DEFAULT_LIFEOS_VISION_ENDPOINT}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageDataUrl: toDataUrl(buildExifJpeg()), optInConfirmed: true }),
    }));
    assert.equal(missingKey.status, 503);
    assert.equal((await missingKey.json()).error, 'vision_unconfigured');
    assert.ok(logs.length >= 2);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('owner path enforces size cap, strips EXIF, persists budget across restarts, deduplicates concurrent/retry calls, and never logs photos or secrets', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'cc-vision-persist-'));
  try {
    const budgetFilePath = path.join(tmpDir, 'budget.json');
    const logs = [];
    const capturedUpstream = [];
    const jpegWithExif = buildExifJpeg({ orientation: 6, includeGps: true, includeCom: true });
    const dataUrl = toDataUrl(jpegWithExif);

    const makeHandler = (fetchImpl) => createLifeOsVisionHandler({
      apiKey: 'test-server-secret-value',
      maxImageBytes: 2048,
      maxDailySpendUsd: 0.0007,
      maxRequestsPerHour: 10,
      reservedCostUsd: 0.00045,
      verifyOwner: ownerOk,
      budgetFilePath,
      logger: e => logs.push(e),
      fetchImpl,
    });

    const slowFetch = async (url, init) => {
      capturedUpstream.push({ url: String(url), body: JSON.parse(init.body) });
      await new Promise(r => setTimeout(r, 80));
      return makeMockResponse({ inputTokens: 900, outputTokens: 150 });
    };

    const instanceA = makeHandler(slowFetch);
    const instanceB = makeHandler(slowFetch);

    // Oversized rejected with 413
    const oversized = new Uint8Array(2500);
    oversized[0] = 0xff; oversized[1] = 0xd8; oversized[2] = 0xff;
    const bigRes = await instanceA(new Request(`http://localhost${DEFAULT_LIFEOS_VISION_ENDPOINT}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageDataUrl: toDataUrl(oversized), optInConfirmed: true }),
    }));
    assert.equal(bigRes.status, 413);

    // Two concurrent identical requests across two separate handler instances -> exactly 1 upstream call
    const [res1, res2] = await Promise.all([
      instanceA(new Request(`http://localhost${DEFAULT_LIFEOS_VISION_ENDPOINT}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ imageDataUrl: dataUrl, requestId: 'vis-concurrent-001', optInConfirmed: true }),
      })),
      instanceB(new Request(`http://localhost${DEFAULT_LIFEOS_VISION_ENDPOINT}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ imageDataUrl: dataUrl, requestId: 'vis-concurrent-001', optInConfirmed: true }),
      })),
    ]);
    assert.equal(res1.status, 200);
    assert.equal(res2.status, 200);
    const b1 = await res1.json();
    const b2 = await res2.json();
    assert.equal(capturedUpstream.length, 1);
    assert.equal([b1.deduplicated, b2.deduplicated].filter(Boolean).length, 1);
    assert.equal(b1.proposalsOnly, true);
    assert.equal(b1.provider, 'openai-responses');
    assert.equal(b1.usage.estimatedCostUsd, estimateVisionCost({ inputTokens: 900, outputTokens: 150 }));

    // Server sent EXIF-stripped bytes with store: false
    const sentUrl = capturedUpstream[0].body.input[1].content[1].image_url;
    const sentBytes = Buffer.from(sentUrl.split(',')[1], 'base64');
    assert.equal(hasExifMetadata(sentBytes), false, 'Server must strip EXIF/GPS before calling OpenAI');
    assert.equal(capturedUpstream[0].body.store, false);

    // Simulated server restart: brand-new handler instance sharing same budgetFilePath
    const restarted = makeHandler(slowFetch);

    // Retry after restart still deduplicates with 0 extra billable calls
    const resRetry = await restarted(new Request(`http://localhost${DEFAULT_LIFEOS_VISION_ENDPOINT}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageDataUrl: dataUrl, requestId: 'vis-concurrent-001', optInConfirmed: true }),
    }));
    assert.equal(resRetry.status, 200);
    assert.equal((await resRetry.json()).deduplicated, true);
    assert.equal(capturedUpstream.length, 1);

    // Different requestId after restart sees persisted spend (0.0006 + 0.00045 > 0.0007) -> 429, 0 extra calls
    const resOverBudget = await restarted(new Request(`http://localhost${DEFAULT_LIFEOS_VISION_ENDPOINT}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageDataUrl: dataUrl, requestId: 'vis-overbudget-002', optInConfirmed: true }),
    }));
    assert.equal(resOverBudget.status, 429);
    assert.equal((await resOverBudget.json()).error, 'budget_exceeded');
    assert.equal(capturedUpstream.length, 1);

    // Concurrent DIFFERENT requestIds against budget permitting only 1 reservation
    const tightBudgetPath = path.join(tmpDir, 'tight.json');
    let tightCalls = 0;
    const makeTight = () => createLifeOsVisionHandler({
      apiKey: 'test-server-secret-value',
      maxDailySpendUsd: 0.0005,
      reservedCostUsd: 0.0004,
      maxRequestsPerHour: 10,
      verifyOwner: ownerOk,
      budgetFilePath: tightBudgetPath,
      logger: () => {},
      fetchImpl: async () => {
        tightCalls++;
        await new Promise(r => setTimeout(r, 40));
        return makeMockResponse({ inputTokens: 200, outputTokens: 50 });
      },
    });
    const [t1, t2] = await Promise.all([
      makeTight()(new Request(`http://localhost${DEFAULT_LIFEOS_VISION_ENDPOINT}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ imageDataUrl: dataUrl, requestId: 'vis-tight-001', optInConfirmed: true }),
      })),
      makeTight()(new Request(`http://localhost${DEFAULT_LIFEOS_VISION_ENDPOINT}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ imageDataUrl: dataUrl, requestId: 'vis-tight-002', optInConfirmed: true }),
      })),
    ]);
    assert.deepEqual([t1.status, t2.status].sort(), [200, 429]);
    assert.equal(tightCalls, 1);

    // Persisted budget file and logs contain zero image data URLs or credentials
    const persisted = await readFile(budgetFilePath, 'utf8');
    const joinedLogs = JSON.stringify(logs);
    for (const haystack of [persisted, joinedLogs]) {
      assert.doesNotMatch(haystack, /data:image\//);
      assert.doesNotMatch(haystack, /test-server-secret-value/);
      assert.doesNotMatch(haystack, /imageDataUrl/);
    }
    const storeCheck = await createFileVisionBudgetStore({ filePath: budgetFilePath }).getStatus({ maxDailySpendUsd: 0.0007, maxRequestsPerHour: 10 });
    assert.equal(storeCheck.requestsLastHour, 1);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
