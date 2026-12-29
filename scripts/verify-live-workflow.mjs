import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import {
  LEGACY_VISION_ENDPOINT,
  LIFEOS_VISION_ENDPOINT,
  createLifeOsVisionHandler,
  handleLegacyVisionRoute,
} from '../server/vision-adapter.mjs';
import { DEFAULT_VISION_MODEL } from '../src/vision-schema.js';
import { hasExifMetadata, parseExifMetadata, stripJpegMetadata } from '../src/exif.js';
import { DriveSyncController } from '../src/drive-sync.js';
import { addDetection, addPhoto, emptyLibrary, makeDetection, makePhoto, updateDetection } from '../src/domain.js';
import { GoogleDriveStorageProvider } from '../src/storage.js';

const skipNetwork = process.argv.includes('--skip-network');
const liveOpenAi = process.argv.includes('--live-openai');
const netlifyUrl = (process.argv.find(a => a.startsWith('--url='))?.slice(6) || 'https://cloud-catcher-game.netlify.app').replace(/\/+$/, '');
const lifeosUrl = (process.argv.find(a => a.startsWith('--lifeos-url='))?.slice(13) || '').replace(/\/+$/, '');

// Real 16x16 baseline JPEG (blue sky + white cumulus ellipse, zero personal data, 395 bytes).
const BASE_SKY_JPEG_B64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAQABADASIAAhEBAxEB/8QAFgABAQEAAAAAAAAAAAAAAAAAAAEG/8QAIBAAAgICAgMBAQAAAAAAAAAAAQMCBgUSAEETUXERMf/EABQBAQAAAAAAAAAAAAAAAAAAAAb/xAAZEQABBQAAAAAAAAAAAAAAAAAAEhMkQaH/2gAMAwEAAhEDEQA/ANzVqrl7GWSx61xUs6zc2WsAfXZJ+Di01XL1wrlkFLklh1g5UtoE+uiD9HLVrXmK55IY9i5JYdpqbDaJP8/eiD8PFpteXsfjhkGLilZ2glUNYg++yT9PHcp+kaDI7Nrw/9k=';

function hasRequiredJpegMarkers(bytes) {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  if (bytes[bytes.byteLength - 2] !== 0xff || bytes[bytes.byteLength - 1] !== 0xd9) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const seen = new Set();
  let pos = 2;
  while (pos + 4 <= bytes.byteLength) {
    if (bytes[pos] !== 0xff) return false;
    let mp = pos + 1;
    while (mp < bytes.byteLength && bytes[mp] === 0xff) mp++;
    if (mp >= bytes.byteLength) return false;
    const marker = bytes[mp];
    seen.add(marker);
    if (marker === 0xda) break;
    if (marker === 0xd9) return false;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      pos = mp + 1;
      continue;
    }
    const len = view.getUint16(mp + 1, false);
    if (len < 2 || mp + 1 + len > bytes.byteLength) return false;
    pos = mp + 1 + len;
  }
  // Require DQT (0xDB), SOF0 (0xC0), DHT (0xC4), and SOS (0xDA).
  return seen.has(0xdb) && seen.has(0xc0) && seen.has(0xc4) && seen.has(0xda);
}

function buildSkyFixtureJpegWithGps() {
  const base = new Uint8Array(Buffer.from(BASE_SKY_JPEG_B64, 'base64'));
  assert.equal(base[0], 0xff);
  assert.equal(base[1], 0xd8);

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
  const app1 = new Uint8Array(2 + app1Len);
  const av = new DataView(app1.buffer);
  app1[0] = 0xff; app1[1] = 0xe1;
  av.setUint16(2, app1Len, false);
  'Exif\0\0'.split('').forEach((c, i) => { app1[4 + i] = c.charCodeAt(0); });
  app1.set(tiff, 10);

  // Inject APP1 EXIF right after SOI (FF D8) in front of the valid baseline JPEG body.
  const out = new Uint8Array(2 + app1.byteLength + (base.byteLength - 2));
  out.set(base.subarray(0, 2), 0);
  out.set(app1, 2);
  out.set(base.subarray(2), 2 + app1.byteLength);
  return out;
}

function createMemoryDriveServer({ forceOctetStreamForImages = false } = {}) {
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
          const ct = forceOctetStreamForImages && String(f.mimeType || '').startsWith('image/')
            ? 'application/octet-stream'
            : (f.mimeType || 'application/octet-stream');
          return new Response(f.content, { status: 200, headers: { 'Content-Type': ct } });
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

async function startVisionTwinServer(visionHandler) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === LEGACY_VISION_ENDPOINT) {
        const out = handleLegacyVisionRoute();
        res.writeHead(out.status, Object.fromEntries(out.headers.entries()));
        res.end(Buffer.from(await out.arrayBuffer()));
        return;
      }
      if (url.pathname === LIFEOS_VISION_ENDPOINT) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = chunks.length ? Buffer.concat(chunks) : undefined;
        const webReq = new Request(url.toString(), {
          method: req.method || 'GET',
          headers: req.headers,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
        });
        const out = await visionHandler(webReq);
        res.writeHead(out.status, Object.fromEntries(out.headers.entries()));
        res.end(Buffer.from(await out.arrayBuffer()));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'server_error', message: err instanceof Error ? err.message : 'Internal error' }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve())),
  };
}

const report = {
  checkedAt: new Date().toISOString(),
  netlify: { skipped: skipNetwork },
  lifeosHost: null,
  serverVisionContract: {},
  driveWorkflow: {},
  gatedSetupRemaining: [],
};

// 1. Live Netlify static deployment audit
if (!skipNetwork) {
  const indexRes = await fetch(`${netlifyUrl}/`);
  const legacyRes = await fetch(`${netlifyUrl}${LEGACY_VISION_ENDPOINT}`);
  const visionJs = await fetch(`${netlifyUrl}/src/vision.js`).then(r => r.text());
  const schemaJs = await fetch(`${netlifyUrl}/src/vision-schema.js`).then(r => r.text());
  const driveSyncJs = await fetch(`${netlifyUrl}/src/drive-sync.js`).then(r => r.text());
  const storageJs = await fetch(`${netlifyUrl}/src/storage.js`).then(r => r.text());
  const appJs = await fetch(`${netlifyUrl}/app.js`).then(r => r.text());
  const secretLeak = /sk-[A-Za-z0-9]{16,}/.test(visionJs + schemaJs + driveSyncJs + storageJs + appJs);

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
    routesToLifeOsVision: visionJs.includes(LIFEOS_VISION_ENDPOINT),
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

// 1b. Optional LifeOS host route probe (status codes only, zero secrets)
if (lifeosUrl && !skipNetwork) {
  const probe = async url => {
    try {
      const r = await fetch(url, { redirect: 'manual' });
      return r.status;
    } catch (_) {
      return 0;
    }
  };
  const cloudCatcherStatus = await probe(`${lifeosUrl}/cloud-catcher/`);
  const visionEndpointStatus = await probe(`${lifeosUrl}${LIFEOS_VISION_ENDPOINT}`);
  report.lifeosHost = {
    url: lifeosUrl,
    cloudCatcherStatus,
    visionEndpointStatus,
    cloudCatcherMounted: cloudCatcherStatus === 200,
    visionEndpointMounted: [200, 401, 403, 503].includes(visionEndpointStatus),
  };
}

// 2. Real loopback HTTP twin verification for server/vision-adapter.mjs (valid JPEG + EXIF/GPS strip)
const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'cc-live-verify-'));
let twin = null;
let unconfTwin = null;
try {
  const budgetFile = path.join(tmpDir, 'budget.json');
  const rawJpeg = buildSkyFixtureJpegWithGps();
  assert.equal(hasExifMetadata(rawJpeg), true);
  const rawExif = parseExifMetadata(rawJpeg.buffer);
  assert.equal(rawExif.orientation, 6);
  assert.ok(rawExif.gps);

  const strippedDirect = stripJpegMetadata(rawJpeg);
  assert.equal(hasExifMetadata(strippedDirect), false);
  assert.equal(hasRequiredJpegMarkers(strippedDirect), true, 'Stripped sky JPEG must remain a valid baseline JPEG');

  const capturedUpstream = [];
  const fakeResponsesFetch = async (urlStr, init) => {
    const parsedBody = JSON.parse(String(init?.body || '{}'));
    capturedUpstream.push({
      url: urlStr,
      method: init?.method,
      model: parsedBody.model,
      store: parsedBody.store,
      format: parsedBody.text?.format?.type,
      imageUrl: parsedBody.input?.[1]?.content?.[1]?.image_url || '',
    });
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
  const visionLogs = [];
  const handler = createLifeOsVisionHandler({
    apiKey: hasLiveKey ? process.env.OPENAI_API_KEY : 'contract-check-placeholder',
    verifyOwner: async req => {
      const login = String(req.headers.get('tailscale-user-login') || '').trim().toLowerCase();
      if (!login) return { ok: false, status: 401, code: 'owner_auth_required', message: 'Sign in required.' };
      if (login !== 'owner@lifeos.local') return { ok: false, status: 403, code: 'owner_only', message: 'Owner only.' };
      return { ok: true, ownerId: login, authMode: 'lifeos_tailnet' };
    },
    budgetFilePath: budgetFile,
    fetchImpl: hasLiveKey ? globalThis.fetch : fakeResponsesFetch,
    logger: entry => visionLogs.push(entry),
  });

  twin = await startVisionTwinServer(handler);

  // Legacy route returns 410 over HTTP
  const legacyRes = await fetch(`${twin.baseUrl}${LEGACY_VISION_ENDPOINT}`);
  assert.equal(legacyRes.status, 410);
  assert.equal((await legacyRes.json()).error, 'legacy_route_retired');

  // Auth matrix over HTTP GET
  const unauthRes = await fetch(`${twin.baseUrl}${LIFEOS_VISION_ENDPOINT}`);
  assert.equal(unauthRes.status, 401);
  const nonOwnerRes = await fetch(`${twin.baseUrl}${LIFEOS_VISION_ENDPOINT}`, {
    headers: { 'Tailscale-User-Login': 'guest@lifeos.local' },
  });
  assert.equal(nonOwnerRes.status, 403);
  const statusRes = await fetch(`${twin.baseUrl}${LIFEOS_VISION_ENDPOINT}`, {
    headers: { 'Tailscale-User-Login': 'owner@lifeos.local' },
  });
  assert.equal(statusRes.status, 200);
  const statusPayload = await statusRes.json();
  assert.equal(statusPayload.provider.id, 'openai-responses');
  assert.equal(statusPayload.provider.model, DEFAULT_VISION_MODEL);
  assert.equal(statusPayload.privacy.exifStripped, true);
  assert.equal(statusPayload.privacy.storeUpstream, false);

  // POST valid JPEG with EXIF/GPS -> stripped before upstream -> proposals + unknown
  const dataUrl = `data:image/jpeg;base64,${Buffer.from(rawJpeg).toString('base64')}`;
  const reqBody = JSON.stringify({ imageDataUrl: dataUrl, requestId: 'verify-http-0001', optInConfirmed: true });
  const res = await fetch(`${twin.baseUrl}${LIFEOS_VISION_ENDPOINT}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Tailscale-User-Login': 'owner@lifeos.local' },
    body: reqBody,
  });
  assert.equal(res.status, 200);
  const payload = await res.json();

  let sentImageHasExif = false;
  let sentImageValidJpeg = true;
  if (!hasLiveKey) {
    const sent = capturedUpstream[0];
    assert.ok(sent.url.endsWith('/v1/responses'), 'Must route to OpenAI Responses API');
    assert.equal(sent.model, DEFAULT_VISION_MODEL);
    assert.equal(sent.store, false);
    assert.equal(sent.format, 'json_schema');
    const b64 = sent.imageUrl.split(',')[1] || '';
    const sentBytes = new Uint8Array(Buffer.from(b64, 'base64'));
    sentImageHasExif = hasExifMetadata(sentBytes);
    sentImageValidJpeg = hasRequiredJpegMarkers(sentBytes);
    assert.equal(sentImageHasExif, false, 'Server adapter must strip EXIF/GPS before upstream call');
    assert.equal(sentImageValidJpeg, true, 'Upstream JPEG must retain valid baseline markers');
  }

  // Retry deduplication over HTTP (zero second upstream call, logged cost 0)
  const retryRes = await fetch(`${twin.baseUrl}${LIFEOS_VISION_ENDPOINT}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Tailscale-User-Login': 'owner@lifeos.local' },
    body: reqBody,
  });
  assert.equal(retryRes.status, 200);
  const retryPayload = await retryRes.json();
  assert.equal(retryPayload.deduplicated, true);
  if (!hasLiveKey) assert.equal(capturedUpstream.length, 1, 'Retry must not call upstream OpenAI a second time');
  const retryLog = [...visionLogs].reverse().find(e => e.requestId === 'verify-http-0001' && e.deduplicated === true);
  assert.equal(retryLog?.estimatedCostUsd, 0, 'Deduplicated retry log must record estimatedCostUsd === 0');

  // Fail-closed check when unconfigured over HTTP
  const unconfHandler = createLifeOsVisionHandler({
    apiKey: '',
    verifyOwner: async () => ({ ok: true, ownerId: 'owner@lifeos.local', authMode: 'lifeos_session' }),
    budgetFilePath: path.join(tmpDir, 'budget-unconf.json'),
    logger: () => {},
  });
  unconfTwin = await startVisionTwinServer(unconfHandler);
  const unconfRes = await fetch(`${unconfTwin.baseUrl}${LIFEOS_VISION_ENDPOINT}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageDataUrl: dataUrl, requestId: 'verify-unconf-0001', optInConfirmed: true }),
  });
  assert.equal(unconfRes.status, 503);

  report.serverVisionContract = {
    mode: hasLiveKey ? 'live-openai' : 'http-twin-contract-verification',
    endpoint: LIFEOS_VISION_ENDPOINT,
    defaultModel: DEFAULT_VISION_MODEL,
    legacyRouteStatus: legacyRes.status,
    authMatrixOk: true,
    routesToResponsesApi: true,
    storeUpstreamFalse: true,
    validBaselineJpegFixture: true,
    strippedJpegMarkersValid: sentImageValidJpeg,
    exifGpsStrippedBeforeUpstream: !sentImageHasExif,
    proposalsOnly: payload.proposalsOnly === true,
    includesAmbiguousUnknown: payload.suggestions.some(s => s.cloudTypeId === 'unknown'),
    retryDeduplicated: retryPayload.deduplicated === true,
    missingKeyFailClosedStatus: unconfRes.status,
  };

  if (!process.env.OPENAI_API_KEY) {
    report.gatedSetupRemaining.push('Mount /api/lifeos/cloud-suggestions and /cloud-catcher/ in lifeos-v2 and provision server-side OPENAI_API_KEY + VISION_BUDGET_FILE for live phone paid inference.');
  }
} finally {
  if (twin) await twin.close().catch(() => {});
  if (unconfTwin) await unconfTwin.close().catch(() => {});
  await rm(tmpDir, { recursive: true, force: true });
}

// 3. Google Drive two-profile roundtrip, octet-stream MIME fallback, post-conflict Keep local sync & Create Drive album
const memDrive = createMemoryDriveServer({ forceOctetStreamForImages: true });
const providerFactory = ({ accessToken, folderId }) => new GoogleDriveStorageProvider({ accessToken, folderId, fetchImpl: memDrive.fetchImpl });
const syncA = new DriveSyncController({ storage: new MemorySyncStorage(), providerFactory, onlineProvider: () => true });
const syncB = new DriveSyncController({ storage: new MemorySyncStorage(), providerFactory, onlineProvider: () => true });

let libA = emptyLibrary();
const cleanJpegUrl = `data:image/jpeg;base64,${BASE_SKY_JPEG_B64}`;
const photo = makePhoto({ location: 'San Sebastián', originalName: 'sky-verify.jpg', imageRef: cleanJpegUrl, width: 16, height: 16 });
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
assert.ok(restoredB.library.photos[0].imageRef.startsWith('data:image/jpeg;base64,'), 'MIME fallback must restore image/jpeg when Drive serves octet-stream');

// Concurrent edit conflict -> Keep local -> syncNow on BOTH profiles preserves Profile B's edit
libA = updateDetection(libA, det.id, { notes: 'Profile A edit' });
const libB = updateDetection(restoredB.library, det.id, { notes: 'Profile B edit' });
await syncA.syncNow(libA, { trigger: 'manual' });
const syncBRes = await syncB.syncNow(libB, { trigger: 'manual' });
assert.equal(syncBRes.status, 'conflict');

const resolvedB = await syncB.resolveConflict(syncBRes.library, syncBRes.conflicts[0].id, 'local');
const postSyncB = await syncB.syncNow(resolvedB.library, { trigger: 'manual' });
assert.equal(postSyncB.status, 'synced');
assert.equal(postSyncB.library.photos.length, 1);
assert.equal(postSyncB.library.detections.find(d => d.id === det.id).notes, 'Profile B edit');

const postSyncA = await syncA.syncNow(libA, { trigger: 'manual' });
assert.equal(postSyncA.status, 'synced');
assert.equal(postSyncA.library.photos.length, 1);
assert.equal(postSyncA.library.detections.find(d => d.id === det.id).notes, 'Profile B edit');

// Explicit confirmable Drive album export does not alter canonical atlas manifest
const album = await syncA.createDriveAlbum(postSyncA.library, { albumName: 'Verify Album', detectionIds: [det.id], confirmed: true });
assert.equal(album.photoCount, 1);
assert.equal(album.detectionCount, 1);
const manifestFiles = [...memDrive.files.values()].filter(f => f.name === 'cloud-catcher-manifest.json');
assert.equal(manifestFiles.length, 1);

const hasPublicPermissions = [...memDrive.files.values()].some(f => Boolean(f.permissions));
assert.equal(hasPublicPermissions, false);

report.driveWorkflow = {
  twoProfileBackupRestoreOk: true,
  singleOriginalPreserved: postSyncA.library.photos.length === 1,
  octetStreamMimeFallbackOk: true,
  conflictPreservesLocalEdits: syncBRes.status === 'conflict',
  postConflictKeepLocalSyncOk: postSyncA.library.detections.find(d => d.id === det.id).notes === 'Profile B edit',
  createDriveAlbumOk: album.detectionCount === 1 && album.photoCount === 1,
  canonicalFilesBeforeAlbum,
  publicLinksCreated: false,
};

if (!process.env.GOOGLE_OAUTH_CLIENT_ID) {
  report.gatedSetupRemaining.push('Configure a Google OAuth Web Client ID (with https://www.googleapis.com/auth/drive.file scope) for live phone Drive sign-in.');
}

console.log(JSON.stringify(report, null, 2));
