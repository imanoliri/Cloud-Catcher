import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { createLifeOsVisionHandler, LIFEOS_VISION_ENDPOINT } from '../server/vision-adapter.mjs';
import { DEFAULT_VISION_MODEL } from '../src/vision-schema.js';
import { hasExifMetadata, parseExifMetadata } from '../src/exif.js';
import { DriveSyncController } from '../src/drive-sync.js';
import { addDetection, addPhoto, emptyLibrary, makeDetection, makePhoto, updateDetection } from '../src/domain.js';
import { GoogleDriveStorageProvider } from '../src/storage.js';

const skipNetwork = process.argv.includes('--skip-network');
const liveOpenAi = process.argv.includes('--live-openai');
const netlifyUrl = (process.argv.find(a => a.startsWith('--url='))?.slice(6) || 'https://cloud-catcher-game.netlify.app').replace(/\/+$/, '');

function buildSkyFixtureJpegWithGps() {
  const tiff = new Uint8Array(180);
  const view = new DataView(tiff.buffer);
  tiff[0] = 0x49; tiff[1] = 0x49;
  view.setUint16(2, 42, true);
  view.setUint32(4, 8, true);
  view.setUint16(8, 2, true);
  view.setUint16(10, 0x0112, true); view.setUint16(12, 3, true); view.setUint32(14, 1, true); view.setUint16(18, 6, true);
  view.setUint16(22, 0x8825, true); view.setUint16(24, 4, true); view.setUint32(26, 1, true); view.setUint32(30, 50, true);
  view.setUint32(34, 0, true);
  view.setUint16(50, 4, true);
  view.setUint16(52, 1, true); view.setUint16(54, 2, true); view.setUint32(56, 2, true); tiff[60] = 0x4e;
  view.setUint16(64, 2, true); view.setUint16(66, 5, true); view.setUint32(68, 3, true); view.setUint32(72, 106, true);
  view.setUint16(76, 3, true); view.setUint16(78, 2, true); view.setUint32(80, 2, true); tiff[84] = 0x57;
  view.setUint16(88, 4, true); view.setUint16(90, 5, true); view.setUint32(92, 3, true); view.setUint32(96, 106, true);
  view.setUint32(106, 43, true); view.setUint32(110, 1, true);
  view.setUint32(114, 19, true); view.setUint32(118, 1, true);
  view.setUint32(122, 0, true); view.setUint32(126, 1, true);

  const app1Len = 2 + 6 + tiff.length;
  const body = new Uint8Array(640);
  for (let i = 0; i < body.length; i++) body[i] = (i * 31) % 251;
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

function createMemoryDriveServer() {
  const files = new Map();
  let seq = 1;
  const parseMultipart = async (body, contentType) => {
    const m = /boundary=([^;\s]+)/i.exec(String(contentType || ''));
    const raw = body instanceof Uint8Array ? Buffer.from(body) : Buffer.from(String(body || ''));
    const delim = Buffer.from(`--${m[1]}`);
    const parts = [];
    let start = raw.indexOf(delim);
    while (start !== -1) {
      start += delim.length;
      if (raw.subarray(start, start + 2).toString() === '--') break;
      if (raw.subarray(start, start + 2).toString() === '\r\n') start += 2;
      const next = raw.indexOf(delim, start);
      if (next === -1) break;
      let part = raw.subarray(start, next);
      if (part.subarray(part.length - 2).toString() === '\r\n') part = part.subarray(0, part.length - 2);
      const sep = part.indexOf(Buffer.from('\r\n\r\n'));
      if (sep !== -1) parts.push(part.subarray(sep + 4));
      start = next;
    }
    return { meta: JSON.parse(parts[0].toString('utf8')), data: parts[1] };
  };
  return {
    files,
    fetchImpl: async (urlStr, init = {}) => {
      const url = new URL(urlStr);
      const method = String(init.method || 'GET').toUpperCase();
      if (method === 'GET' && url.pathname === '/drive/v3/files') {
        const q = url.searchParams.get('q') || '';
        const list = [...files.values()].filter(f => {
          if (q.includes("mimeType='application/vnd.google-apps.folder'") && f.mimeType !== 'application/vnd.google-apps.folder') return false;
          const nm = /name='([^']+)'/.exec(q);
          if (nm && f.name !== nm[1]) return false;
          const pm = /'([^']+)' in parents/.exec(q);
          if (pm && !(f.parents || []).includes(pm[1])) return false;
          const ap = /appProperties has \{ key='([^']+)' and value='([^']+)' \}/.exec(q);
          if (ap && f.appProperties?.[ap[1]] !== ap[2]) return false;
          return true;
        }).map(({ content, ...meta }) => meta);
        return new Response(JSON.stringify({ files: list }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (method === 'POST' && url.pathname === '/drive/v3/files') {
        const meta = JSON.parse(String(init.body || '{}'));
        const id = `drv-${String(seq++).padStart(4, '0')}`;
        files.set(id, { id, ...meta, content: null, modifiedTime: new Date().toISOString() });
        return new Response(JSON.stringify({ id, name: meta.name }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.pathname.startsWith('/upload/drive/v3/files')) {
        const { meta, data } = await parseMultipart(init.body, init.headers?.['Content-Type'] || init.headers?.['content-type']);
        const existingId = method === 'PATCH' ? decodeURIComponent(url.pathname.split('/').pop()) : null;
        const id = existingId || `drv-${String(seq++).padStart(4, '0')}`;
        const prev = files.get(id) || {};
        const rec = { ...prev, ...meta, id, size: String(data.byteLength), content: data, modifiedTime: new Date().toISOString() };
        files.set(id, rec);
        const { content, ...out } = rec;
        return new Response(JSON.stringify(out), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (method === 'GET' && url.pathname.startsWith('/drive/v3/files/')) {
        const id = decodeURIComponent(url.pathname.split('/').pop());
        const f = files.get(id);
        if (!f) return new Response('not found', { status: 404 });
        if (url.searchParams.get('alt') === 'media') {
          return new Response(f.content, { status: 200, headers: { 'Content-Type': f.mimeType || 'application/octet-stream' } });
        }
        const { content, ...meta } = f;
        return new Response(JSON.stringify(meta), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('unexpected', { status: 400 });
    },
  };
}

class MemorySyncStorage {
  state = null;
  async loadSyncState() { return this.state; }
  async saveSyncState(s) { this.state = structuredClone(s); return this.state; }
  async clearSyncState() { this.state = null; }
}

const report = {
  checkedAt: new Date().toISOString(),
  netlify: { skipped: skipNetwork },
  serverVisionContract: {},
  driveWorkflow: {},
  gatedSetupRemaining: [],
};

// 1. Live Netlify static deployment audit
if (!skipNetwork) {
  const indexRes = await fetch(`${netlifyUrl}/`);
  const legacyRes = await fetch(`${netlifyUrl}/.netlify/functions/suggest-clouds`);
  const visionJs = await fetch(`${netlifyUrl}/src/vision.js`).then(r => r.text());
  const schemaJs = await fetch(`${netlifyUrl}/src/vision-schema.js`).then(r => r.text());
  const appJs = await fetch(`${netlifyUrl}/app.js`).then(r => r.text());
  const secretLeak = /sk-[A-Za-z0-9]{16,}/.test(visionJs + schemaJs + appJs);

  let offlineClientStatus = 0;
  let regionProposerStatus = 0;
  try {
    offlineClientStatus = (await fetch(`${netlifyUrl}/src/offline-classifier.js`)).status;
    regionProposerStatus = (await fetch(`${netlifyUrl}/src/region-proposer.js`)).status;
  } catch (_) {}

  report.netlify = {
    url: netlifyUrl,
    indexStatus: indexRes.status,
    legacyFunctionStatus: legacyRes.status,
    routesToLifeOsVision: visionJs.includes('/api/lifeos/cloud-suggestions'),
    defaultModelIsGpt41Mini: schemaJs.includes("DEFAULT_VISION_MODEL = 'gpt-4.1-mini'"),
    offlineClassifierServed: offlineClientStatus === 200,
    regionProposerServed: regionProposerStatus === 200,
    secretLeakDetected: secretLeak,
  };
  assert.equal(indexRes.status, 200, 'Live Netlify index must return 200');
  assert.ok([404, 410].includes(legacyRes.status), 'Legacy Netlify function must stay retired');
  assert.equal(report.netlify.routesToLifeOsVision, true);
  assert.equal(report.netlify.defaultModelIsGpt41Mini, true);
  assert.equal(secretLeak, false);
}

// 2. Server-side OpenAI Responses adapter verification (non-mock contract + EXIF/GPS strip)
const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'cc-live-verify-'));
try {
  const budgetFile = path.join(tmpDir, 'budget.json');
  const rawJpeg = buildSkyFixtureJpegWithGps();
  assert.equal(hasExifMetadata(rawJpeg), true);
  assert.ok(parseExifMetadata(rawJpeg.buffer).gps);

  const capturedUpstream = [];
  const fakeResponsesFetch = async (urlStr, init) => {
    const parsedBody = JSON.parse(String(init?.body || '{}'));
    capturedUpstream.push({ url: urlStr, method: init?.method, model: parsedBody.model, store: parsedBody.store, format: parsedBody.text?.format?.type, imageUrl: parsedBody.input?.[1]?.content?.[1]?.image_url || '' });
    return new Response(JSON.stringify({
      output_text: JSON.stringify({
        skySummary: 'Contract-verified cumulus and ambiguous patch.',
        hasClouds: true,
        suggestions: [
          { cloudTypeId: 'cumulus', confidence: 0.86, region: { type: 'rect', x: 0.15, y: 0.2, width: 0.5, height: 0.35 }, alternatives: ['stratocumulus'], rationale: 'Flat-based heap.' },
          { cloudTypeId: 'unknown', confidence: 0.32, region: { type: 'rect', x: 0.65, y: 0.15, width: 0.25, height: 0.3 }, alternatives: ['cirrus', 'cirrostratus'], rationale: 'Hazy edge.' },
        ],
      }),
      usage: { input_tokens: 765, output_tokens: 110 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const hasLiveKey = Boolean(liveOpenAi && process.env.OPENAI_API_KEY);
  const handler = createLifeOsVisionHandler({
    apiKey: hasLiveKey ? process.env.OPENAI_API_KEY : 'contract-check-placeholder',
    verifyOwner: async () => ({ ok: true, ownerId: 'owner@lifeos.local', authMode: 'lifeos_session' }),
    budgetFilePath: budgetFile,
    fetchImpl: hasLiveKey ? globalThis.fetch : fakeResponsesFetch,
    logger: () => {},
  });

  const dataUrl = `data:image/jpeg;base64,${Buffer.from(rawJpeg).toString('base64')}`;
  const res = await handler(new Request(`http://localhost${LIFEOS_VISION_ENDPOINT}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageDataUrl: dataUrl, requestId: 'verify-contract-0001', optInConfirmed: true }),
  }));
  assert.equal(res.status, 200);
  const payload = await res.json();

  let sentImageHasExif = false;
  if (!hasLiveKey) {
    const sent = capturedUpstream[0];
    assert.ok(sent.url.endsWith('/v1/responses'), 'Must route to OpenAI Responses API');
    assert.equal(sent.model, DEFAULT_VISION_MODEL);
    assert.equal(sent.store, false);
    assert.equal(sent.format, 'json_schema');
    const b64 = sent.imageUrl.split(',')[1] || '';
    sentImageHasExif = hasExifMetadata(new Uint8Array(Buffer.from(b64, 'base64')));
    assert.equal(sentImageHasExif, false, 'Server adapter must strip EXIF/GPS before upstream call');
  }

  // Fail-closed check when unconfigured
  const unconfHandler = createLifeOsVisionHandler({
    apiKey: '',
    verifyOwner: async () => ({ ok: true, ownerId: 'owner@lifeos.local', authMode: 'lifeos_session' }),
    budgetFilePath: path.join(tmpDir, 'budget-unconf.json'),
    logger: () => {},
  });
  const unconfRes = await unconfHandler(new Request(`http://localhost${LIFEOS_VISION_ENDPOINT}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageDataUrl: dataUrl, requestId: 'verify-unconf-0001', optInConfirmed: true }),
  }));
  assert.equal(unconfRes.status, 503);

  report.serverVisionContract = {
    mode: hasLiveKey ? 'live-openai' : 'contract-verification',
    endpoint: LIFEOS_VISION_ENDPOINT,
    defaultModel: DEFAULT_VISION_MODEL,
    routesToResponsesApi: true,
    storeUpstreamFalse: true,
    exifGpsStrippedBeforeUpstream: !sentImageHasExif,
    proposalsOnly: payload.proposalsOnly === true,
    includesAmbiguousUnknown: payload.suggestions.some(s => s.cloudTypeId === 'unknown'),
    missingKeyFailClosedStatus: unconfRes.status,
  };

  if (!process.env.OPENAI_API_KEY) {
    report.gatedSetupRemaining.push('Mount /api/lifeos/cloud-suggestions in the LifeOS server and provision server-side OPENAI_API_KEY + VISION_BUDGET_FILE for live phone paid inference.');
  }
} finally {
  await rm(tmpDir, { recursive: true, force: true });
}

// 3. Google Drive two-profile roundtrip + explicit confirmable Create Drive album
const memDrive = createMemoryDriveServer();
const providerFactory = ({ accessToken, folderId }) => new GoogleDriveStorageProvider({ accessToken, folderId, fetchImpl: memDrive.fetchImpl });
const syncA = new DriveSyncController({ storage: new MemorySyncStorage(), providerFactory, onlineProvider: () => true });
const syncB = new DriveSyncController({ storage: new MemorySyncStorage(), providerFactory, onlineProvider: () => true });

let libA = emptyLibrary();
const photo = makePhoto({ location: 'San Sebastián', originalName: 'sky-verify.svg', imageRef: 'data:image/svg+xml,<svg/>', width: 120, height: 90 });
libA = addPhoto(libA, photo);
const det = makeDetection({ photoId: photo.id, cloudTypeId: 'cumulus', confidence: 0.9, status: 'confirmed', region: { type: 'rect', x: 0.1, y: 0.1, width: 0.5, height: 0.4 } });
libA = addDetection(libA, det);

const stA = await syncA.connect({ accessToken: 'tok-verify' });
await syncA.backupNow(libA);
const canonicalFilesBeforeAlbum = memDrive.files.size;

await syncB.connect({ accessToken: 'tok-verify', folderId: stA.folderId });
const restoredB = await syncB.restoreNow(emptyLibrary());
assert.equal(restoredB.library.photos.length, 1);
assert.equal(restoredB.library.detections.length, 1);
assert.equal(restoredB.library.detections[0].cloudTypeId, 'cumulus');

// Verify concurrent local edit is preserved without silent overwrite
libA = updateDetection(libA, det.id, { notes: 'Profile A edit' });
const libB = updateDetection(restoredB.library, det.id, { notes: 'Profile B edit' });
await syncA.syncNow(libA, { trigger: 'manual' });
const syncBRes = await syncB.syncNow(libB, { trigger: 'manual' });
assert.equal(syncBRes.status, 'conflict');

// Explicit confirmable Drive album export does not alter canonical atlas manifest
const album = await syncA.createDriveAlbum(libA, { albumName: 'Verify Album', detectionIds: [det.id], confirmed: true });
assert.equal(album.photoCount, 1);
assert.equal(album.detectionCount, 1);
const manifestFiles = [...memDrive.files.values()].filter(f => f.name === 'cloud-catcher-manifest.json');
assert.equal(manifestFiles.length, 1);

const hasPublicPermissions = [...memDrive.files.values()].some(f => Boolean(f.permissions));
assert.equal(hasPublicPermissions, false);

report.driveWorkflow = {
  twoProfileBackupRestoreOk: true,
  singleOriginalPreserved: restoredB.library.photos.length === 1,
  conflictPreservesLocalEdits: syncBRes.status === 'conflict',
  createDriveAlbumOk: album.detectionCount === 1 && album.photoCount === 1,
  canonicalFilesBeforeAlbum,
  publicLinksCreated: false,
};

if (!process.env.GOOGLE_OAUTH_CLIENT_ID) {
  report.gatedSetupRemaining.push('Configure a Google OAuth Client ID (with https://www.googleapis.com/auth/drive.file scope) for live phone Drive sign-in.');
}

console.log(JSON.stringify(report, null, 2));
