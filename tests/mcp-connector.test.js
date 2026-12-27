import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { addDetection, addPhoto, emptyLibrary, levelProgress, makeDetection, makePhoto } from '../src/domain.js';
import {
  MAX_PROPOSAL_CATCHES,
  MAX_PROPOSAL_DETECTIONS_PER_CATCH,
  assertNoSensitiveMarkers,
  validateProposalImportPayload,
} from '../src/ai-handoff.js';
import {
  CLOUDS_READ_SCOPE,
  MCP_ENDPOINT,
  MCP_PROTOCOL_VERSION,
  READ_ONLY_MCP_TOOLS,
  READ_ONLY_TOOL_NAMES,
  executeAtlasSummary,
  executeListNeedsReview,
  executePrepareProposedCatch,
  executeQueryCollection,
  executeReadOnlyMcpTool,
} from '../src/mcp-contract.js';
import { createMcpAuthorizer } from '../server/mcp-auth.mjs';
import { createCloudMcpHandler, createFileAtlasLoader } from '../server/mcp-connector.mjs';

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function buildAdversarialAtlas() {
  const photos = [
    {
      id: 'photo-1',
      sessionId: 'sess-1',
      location: 'San Sebastián',
      observedAt: '2026-12-20T10:00:00Z',
      originalName: 'harbor.jpg\u0000 secret=sk-supersecret1234',
      imageRef: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/',
      mediaFileId: 'gdrive-photo-1',
      mediaHash: 'sha256-deadbeef',
      folderId: 'gdrive-folder-99',
      driveUrl: 'https://drive.google.com/file/d/secret1/view',
      webViewLink: 'https://drive.google.com/open?id=secret1',
      accessToken: 'ya29.photo-secret-token',
      refreshToken: '1//fake-refresh-token',
      source: 'upload',
      width: 1600,
      height: 1200,
      createdAt: '2026-12-20T10:00:00Z',
    },
    {
      id: 'photo-2',
      sessionId: 'sess-1',
      location: 'Braunschweig',
      observedAt: '2026-12-21T14:30:00Z',
      originalName: 'park.jpg',
      imageRef: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
      source: 'upload',
      width: 1200,
      height: 900,
      createdAt: '2026-12-21T14:30:00Z',
    },
    {
      id: 'photo-discarded',
      sessionId: 'sess-1',
      location: 'Discarded City',
      observedAt: '2026-12-22T09:00:00Z',
      originalName: 'discarded.jpg',
      imageRef: 'data:image/jpeg;base64,AAAA',
      source: 'upload',
      width: 800,
      height: 600,
      createdAt: '2026-12-22T09:00:00Z',
    },
  ];

  const detections = [
    {
      id: 'det-confirmed',
      photoId: 'photo-1',
      cloudTypeId: 'cumulus',
      confidence: 0.94,
      region: { type: 'rect', x: 0.1, y: 0.15, width: 0.5, height: 0.35 },
      status: 'confirmed',
      notes: 'Clear flat base access_token=ya29.inlineToken',
      explanation: 'Rounded sunlit heap https://drive.google.com/secret',
      alternatives: ['stratocumulus', 'cumulus', 'invalid-id'],
      snippetRef: '/api/snippets/0001',
      source: 'manual',
    },
    {
      id: 'det-proposed-rect',
      photoId: 'photo-1',
      cloudTypeId: 'altocumulus',
      confidence: 0.77,
      region: { type: 'rect', x: 0.25, y: 0.1, width: 0.95, height: 0.5 },
      status: 'proposed',
      notes: 'Patchy\u0007\nBearer abcdef123456 gdrive-7777 /api/clouds/photos/photo-1',
      explanation: 'Mid-level sheet with ghp_secretToken9999 and refresh_token=leak123',
      alternatives: ['stratocumulus', 'altocumulus', 'cirrocumulus', 'bogus'],
      url: 'https://example.com/public.jpg',
      access_token: 'ya29.nested-secret',
      source: 'ai',
    },
    {
      id: 'det-proposed-poly',
      photoId: 'photo-2',
      cloudTypeId: 'cirrus',
      confidence: 0.68,
      region: { type: 'polygon', points: [[0.15, 0.25], [0.65, 0.2], [0.55, 0.7], [0.1, 0.6]] },
      status: 'proposed',
      notes: 'High wispy filaments',
      explanation: 'Ice-crystal streaks',
      alternatives: ['cirrostratus'],
      source: 'ai',
    },
    {
      id: 'det-rejected',
      photoId: 'photo-2',
      cloudTypeId: 'stratus',
      confidence: 0.22,
      region: { type: 'rect', x: 0, y: 0, width: 1, height: 1 },
      status: 'rejected',
      notes: 'Contrail artifact',
      explanation: '',
      alternatives: [],
      source: 'ai',
    },
    {
      id: 'det-on-discarded',
      photoId: 'photo-discarded',
      cloudTypeId: 'cumulonimbus',
      confidence: 0.99,
      region: { type: 'rect', x: 0.1, y: 0.1, width: 0.6, height: 0.6 },
      status: 'confirmed',
      notes: 'Should never appear',
      explanation: '',
      alternatives: [],
      source: 'manual',
    },
  ];

  return {
    format: 'cloud-catcher',
    sessions: [
      {
        id: 'sess-1',
        name: 'Winter sky',
        location: 'San Sebastián',
        observedAt: '2026-12-20T10:00:00Z',
        notes: 'client_secret=super-secret',
        source: 'manual',
        photoIds: ['photo-1', 'photo-2', 'photo-discarded'],
        createdAt: '2026-12-20T10:00:00Z',
        updatedAt: '2026-12-20T10:00:00Z',
      },
    ],
    photos,
    detections,
    albums: [],
    createdAt: '2026-12-20T10:00:00Z',
    updatedAt: '2026-12-22T12:00:00Z',
  };
}

function makeReq(method = 'GET', { headers = {}, body = undefined, path: reqPath = MCP_ENDPOINT } = {}) {
  return new Request(`http://127.0.0.1:4175${reqPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

function rpcReq(rpcMethod, params = {}, headers = {}, id = 1) {
  return makeReq('POST', {
    headers,
    body: { jsonrpc: '2.0', id, method: rpcMethod, params },
  });
}

const READ_TOKEN = 'cc-read-token-synthetic-001';
const WRITE_TOKEN = 'cc-write-only-token-002';
const SUPER_TOKEN = 'cc-super-scope-token-003';
const EXPIRED_TOKEN = 'cc-expired-token-004';
const NO_USER_TOKEN = 'cc-no-user-token-005';

function makeStandardTokens() {
  return [
    { token: READ_TOKEN, userId: 'owner@example.test', scopes: ['clouds:read'] },
    { token: WRITE_TOKEN, userId: 'owner@example.test', scopes: ['clouds:write'] },
    { token: SUPER_TOKEN, userId: 'owner@example.test', scopes: ['clouds:read', 'clouds:write', 'admin'] },
    { token: EXPIRED_TOKEN, userId: 'owner@example.test', scopes: ['clouds:read'], expiresAt: '2020-01-01T00:00:00Z' },
    { token: NO_USER_TOKEN, userId: '', scopes: ['clouds:read'] },
  ];
}

test('auth and scope guards fail closed with zero atlas reads on denied requests', async () => {
  let loadCalls = 0;
  const loadAtlas = async () => {
    loadCalls++;
    return { library: buildAdversarialAtlas(), discardedPhotoIds: new Set(['photo-discarded']), revision: 'rev-1' };
  };

  // Unconfigured server fails closed (503)
  const unconfigured = createCloudMcpHandler({ loadAtlas, logger: () => {} });
  const rUnconf = await unconfigured(makeReq('GET'));
  assert.equal(rUnconf.status, 503);
  assert.equal((await rUnconf.json()).error, 'auth_check_unavailable');

  // Introspection failure / 500 / malformed JSON fail closed (503)
  for (const fetchImpl of [
    async () => { throw new Error('network down'); },
    async () => new Response('boom', { status: 500 }),
    async () => new Response('{not-json', { status: 200 }),
    async () => new Response('[]', { status: 200 }),
  ]) {
    const h = createCloudMcpHandler({
      introspectionUrl: 'http://auth.local/introspect',
      fetchImpl,
      loadAtlas,
      logger: () => {},
    });
    const res = await h(makeReq('GET', { headers: { Authorization: 'Bearer any' } }));
    assert.equal(res.status, 503);
  }

  // Scoped bearer token enforcement
  const handler = createCloudMcpHandler({
    scopedTokens: makeStandardTokens(),
    expectedOwnerLogin: 'owner@example.test',
    loadAtlas,
    logger: () => {},
  });

  // Missing auth -> 401 + WWW-Authenticate
  const rNoAuth = await handler(makeReq('GET'));
  assert.equal(rNoAuth.status, 401);
  assert.match(rNoAuth.headers.get('www-authenticate') || '', /clouds:read/);

  // Query param token forbidden -> 401
  const rQuery = await handler(makeReq('GET', { path: `${MCP_ENDPOINT}?token=${READ_TOKEN}` }));
  assert.equal(rQuery.status, 401);
  assert.equal((await rQuery.json()).error, 'query_token_forbidden');

  // Invalid token -> 401
  const rBad = await handler(makeReq('GET', { headers: { Authorization: 'Bearer wrong' } }));
  assert.equal(rBad.status, 401);
  assert.equal((await rBad.json()).error, 'invalid_token');

  // Expired token -> 401
  const rExp = await handler(makeReq('GET', { headers: { Authorization: `Bearer ${EXPIRED_TOKEN}` } }));
  assert.equal(rExp.status, 401);
  assert.equal((await rExp.json()).error, 'token_expired');

  // Missing user identity -> 403
  const rNoUser = await handler(makeReq('GET', { headers: { Authorization: `Bearer ${NO_USER_TOKEN}` } }));
  assert.equal(rNoUser.status, 403);
  assert.equal((await rNoUser.json()).error, 'invalid_identity');

  // Missing clouds:read scope (e.g., clouds:write, drive.file, calendar:read) -> 403 insufficient_scope
  for (const scopes of [[], ['drive.file'], ['clouds:write'], ['calendar:read']]) {
    const scopeHandler = createCloudMcpHandler({
      scopedTokens: [{ token: 'scoped-tok', userId: 'owner@example.test', scopes }],
      loadAtlas,
      logger: () => {},
    });
    const res = await scopeHandler(rpcReq('tools/call', { name: 'clouds.atlas_summary', arguments: {} }, { Authorization: 'Bearer scoped-tok' }));
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error, 'insufficient_scope');
    assert.match(res.headers.get('www-authenticate') || '', /insufficient_scope/);
  }

  // Wrong user against expectedOwnerLogin -> 403
  const wrongUserHandler = createCloudMcpHandler({
    scopedTokens: [{ token: 'other-tok', userId: 'other@example.test', scopes: ['clouds:read'] }],
    expectedOwnerLogin: 'owner@example.test',
    loadAtlas,
    logger: () => {},
  });
  const rWrongUser = await wrongUserHandler(makeReq('GET', { headers: { Authorization: 'Bearer other-tok' } }));
  assert.equal(rWrongUser.status, 403);
  assert.equal((await rWrongUser.json()).error, 'owner_only');

  // Zero atlas reads on any denied request
  assert.equal(loadCalls, 0);

  // Extra scopes are always narrowed to ['clouds:read']
  const rSuper = await handler(makeReq('GET', { headers: { Authorization: `Bearer ${SUPER_TOKEN}` } }));
  assert.equal(rSuper.status, 200);
  const superBody = await rSuper.json();
  assert.equal(superBody.identity.userId, 'owner@example.test');
  assert.deepEqual(superBody.identity.scopes, [CLOUDS_READ_SCOPE]);
  assert.equal(superBody.readOnly, true);

  // Cross-origin CSRF blocked for cookie/session mode
  const sessionAuth = createMcpAuthorizer({
    verifyPrincipal: async () => ({ ok: true, userId: 'owner@example.test', scopes: ['clouds:read'], authMode: 'lifeos_session' }),
  });
  const csrfResult = await sessionAuth(makeReq('POST', {
    headers: { Origin: 'https://evil.example', Host: '127.0.0.1:4175' },
  }));
  assert.equal(csrfResult.ok, false);
  assert.equal(csrfResult.status, 403);

  // Introspection happy path + scope narrowing + owner delegation
  const introHandler = createCloudMcpHandler({
    introspectionUrl: 'http://auth.local/introspect',
    expectedOwnerLogin: 'owner@example.test',
    fetchImpl: async () => new Response(JSON.stringify({
      active: true,
      sub: 'owner@example.test',
      scope: 'clouds:read clouds:write',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    loadAtlas,
    logger: () => {},
  });
  const rIntro = await introHandler(makeReq('GET', { headers: { Authorization: 'Bearer oauth-tok' } }));
  assert.equal(rIntro.status, 200);
  assert.deepEqual((await rIntro.json()).identity, {
    userId: 'owner@example.test',
    authMode: 'oauth_introspection',
    scopes: ['clouds:read'],
  });

  const ownerDelegated = createCloudMcpHandler({
    allowOwnerSession: true,
    verifyOwner: async () => ({ ok: true, ownerId: 'owner@example.test', authMode: 'lifeos_session' }),
    loadAtlas,
    logger: () => {},
  });
  const rOwner = await ownerDelegated(makeReq('GET'));
  assert.equal(rOwner.status, 200);
  assert.deepEqual((await rOwner.json()).identity.scopes, ['clouds:read']);
});

test('read-only enforcement blocks mutating HTTP verbs, write tools, and preserves byte-for-byte atlas immutability', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cc-mcp-test-'));
  try {
    const atlas = buildAdversarialAtlas();
    const libraryPath = path.join(dir, 'library.json');
    const metaPath = path.join(dir, 'meta.json');
    const linkPath = path.join(dir, 'library-link.json');
    await writeFile(libraryPath, JSON.stringify(atlas, null, 2));
    await writeFile(metaPath, JSON.stringify({ 'photo-discarded': { discarded: true } }));
    await symlink(libraryPath, linkPath);

    const beforeBytes = await readFile(libraryPath);
    const beforeHash = sha256(beforeBytes);

    let loadCalls = 0;
    const fileLoader = createFileAtlasLoader(libraryPath);
    const handler = createCloudMcpHandler({
      scopedTokens: makeStandardTokens(),
      loadAtlas: async () => {
        loadCalls++;
        return fileLoader();
      },
      logger: () => {},
    });
    const authHeader = { Authorization: `Bearer ${READ_TOKEN}` };

    // PUT / PATCH / DELETE blocked with 405
    for (const verb of ['PUT', 'PATCH', 'DELETE']) {
      const res = await handler(makeReq(verb, { headers: authHeader, body: { test: true } }));
      assert.equal(res.status, 405);
      assert.equal((await res.json()).error, 'read_only_connector');
      assert.equal(res.headers.get('allow'), 'GET, POST');
    }

    // initialize & ping & tools/list
    const rInit = await handler(rpcReq('initialize', { protocolVersion: MCP_PROTOCOL_VERSION }, authHeader));
    assert.equal(rInit.status, 200);
    const initJson = await rInit.json();
    assert.equal(initJson.result.protocolVersion, MCP_PROTOCOL_VERSION);

    const rNotif = await handler(makeReq('POST', {
      headers: authHeader,
      body: { jsonrpc: '2.0', method: 'notifications/initialized' },
    }));
    assert.equal(rNotif.status, 202);

    const rPing = await handler(rpcReq('ping', {}, authHeader));
    assert.deepEqual((await rPing.json()).result, {});

    const rList = await handler(rpcReq('tools/list', {}, authHeader));
    const listJson = await rList.json();
    assert.deepEqual(listJson.result.tools.map(t => t.name), READ_ONLY_TOOL_NAMES);
    assert.equal(listJson.result.tools.length, 4);
    for (const tool of listJson.result.tools) {
      assert.equal(tool.scope, CLOUDS_READ_SCOPE);
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.equal(tool.annotations.destructiveHint, false);
    }

    // Write tool calls rejected BEFORE loading atlas
    for (const toolName of ['clouds.confirm', 'clouds.import', 'clouds.delete', 'clouds.update_detection', 'drive.upload']) {
      const rWrite = await handler(rpcReq('tools/call', { name: toolName, arguments: {} }, authHeader));
      const writeJson = await rWrite.json();
      assert.equal(writeJson.error.code, -32601);
      assert.match(writeJson.error.message, /read-only/i);
      assert.throws(() => executeReadOnlyMcpTool(toolName, {}, {}), /read-only/i);
    }
    assert.equal(loadCalls, 0);

    // Pure proposal validator also does NOT load atlas
    const rPrep = await handler(rpcReq('tools/call', {
      name: 'clouds.prepare_proposed_catch',
      arguments: { cloudTypeId: 'cirrus', status: 'confirmed', region: { type: 'rect', x: 0.1, y: 0.1, width: 0.4, height: 0.3 } },
    }, authHeader));
    const prepJson = await rPrep.json();
    assert.equal(prepJson.result.isError, false);
    assert.equal(prepJson.result.structuredContent.forced_status, 'proposed');
    assert.equal(prepJson.result.structuredContent.written, false);
    assert.equal(loadCalls, 0);

    // Symlinked atlas path is rejected (fail-closed)
    const symlinkLoader = createFileAtlasLoader(linkPath);
    await assert.rejects(() => symlinkLoader(), /regular file/);

    // Execute all atlas query tools and confirm byte-for-byte immutability
    for (const [name, args] of [
      ['clouds.atlas_summary', {}],
      ['clouds.list_needs_review', { limit: 10 }],
      ['clouds.query_collection', { status: 'confirmed' }],
    ]) {
      const res = await handler(rpcReq('tools/call', { name, arguments: args }, authHeader));
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.result.isError, false);
      assert.equal(assertNoSensitiveMarkers(body.result.structuredContent), true);
    }

    const afterBytes = await readFile(libraryPath);
    assert.equal(sha256(afterBytes), beforeHash);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('privacy redaction strips all forbidden keys, credentials, URLs, discarded photos, and logs safely', async () => {
  const logs = [];
  const atlas = buildAdversarialAtlas();
  const snapshotBefore = JSON.stringify(atlas);
  const discardedPhotoIds = new Set(['photo-discarded']);

  const handler = createCloudMcpHandler({
    scopedTokens: makeStandardTokens(),
    loadAtlas: async () => ({ library: atlas, discardedPhotoIds, revision: 'abc123def456' }),
    logger: entry => logs.push(entry),
  });
  const authHeader = { Authorization: `Bearer ${READ_TOKEN}` };

  const rDiscovery = await handler(makeReq('GET', { headers: authHeader }));
  const discoveryJson = await rDiscovery.json();
  assert.equal(assertNoSensitiveMarkers(discoveryJson), true);

  for (const [name, args] of [
    ['clouds.atlas_summary', {}],
    ['clouds.list_needs_review', {}],
    ['clouds.query_collection', {}],
  ]) {
    const res = await handler(rpcReq('tools/call', { name, arguments: args }, authHeader));
    const json = await res.json();
    const payload = json.result.structuredContent;
    assert.equal(assertNoSensitiveMarkers(payload), true);
    const raw = JSON.stringify(payload);
    assert.doesNotMatch(raw, /photo-discarded|Discarded City|det-on-discarded/);
    assert.doesNotMatch(raw, /ya29\.|sk-supersecret|ghp_|refresh_token|access_token|gdrive-|drive\.google\.com|\/api\/clouds\/photos\//);
    assert.equal(/[\u0000-\u001F\u007F]/.test(raw), false);
  }

  // Safe logger must never record bearer token or image data
  const logsSerialized = JSON.stringify(logs);
  assert.doesNotMatch(logsSerialized, new RegExp(READ_TOKEN));
  assert.doesNotMatch(logsSerialized, /owner@example\.test/);
  assert.doesNotMatch(logsSerialized, /data:image\//);
  assert.equal(JSON.stringify(atlas), snapshotBefore);
});

test('query contract enforces accurate counts, filters, clamping, polygon conversion, and strict param validation', () => {
  const atlas = buildAdversarialAtlas();
  const ctx = { revision: 'rev-42', discardedPhotoIds: new Set(['photo-discarded']) };

  // Global summary (excludes discarded photo & its cumulonimbus detection)
  const summary = executeAtlasSummary(atlas, {}, ctx);
  assert.equal(summary.revision, 'rev-42');
  assert.equal(summary.level1.caught, 1);
  assert.equal(summary.level1.required, 10);
  assert.deepEqual(summary.level1.caught_genera, ['cumulus']);
  assert.equal(summary.level1.missing_genera.length, 9);
  assert.equal(summary.counts.photos, 2);
  assert.equal(summary.counts.detections, 4);
  assert.deepEqual(summary.counts.by_status, { confirmed: 1, proposed: 2, rejected: 1 });
  assert.equal(summary.privacy.photo_transfer, 'opt_in_only');

  // Case-insensitive location filter
  const locSummary = executeAtlasSummary(atlas, { location: 'braunschweig' }, ctx);
  assert.equal(locSummary.level1.caught, 0);
  assert.equal(locSummary.counts.photos, 1);
  assert.deepEqual(locSummary.counts.by_status, { confirmed: 0, proposed: 1, rejected: 1 });

  assert.throws(() => executeAtlasSummary(atlas, { extra: true }, ctx), /Unexpected argument/);
  assert.throws(() => executeAtlasSummary(atlas, { location: 123 }, ctx), /must be a string/);

  // Needs Review (proposed only, clamped rect & polygon->rect conversion)
  const review = executeListNeedsReview(atlas, {}, ctx);
  assert.equal(review.total, 2);
  assert.equal(review.items.every(item => item.status === 'proposed'), true);
  assert.equal(review.photo_transfer, 'opt_in_only');
  assert.equal(review.max_thumbnail_px, 768);
  assert.equal(review.exif_stripped, true);
  const rectItem = review.items.find(item => item.detection_id === 'det-proposed-rect');
  assert.deepEqual(rectItem.region, { type: 'rect', x: 0.25, y: 0.1, width: 0.75, height: 0.5 });
  assert.deepEqual(rectItem.alternatives, ['stratocumulus', 'cirrocumulus']);
  const polyItem = review.items.find(item => item.detection_id === 'det-proposed-poly');
  assert.deepEqual(polyItem.region, { type: 'rect', x: 0.1, y: 0.2, width: 0.55, height: 0.5 });

  // Filtering + limit clamping
  const byGenus = executeListNeedsReview(atlas, { genus: 'cirrus', location: 'braunschweig' }, ctx);
  assert.equal(byGenus.total, 1);
  assert.equal(byGenus.items[0].detection_id, 'det-proposed-poly');

  const bigAtlas = {
    ...atlas,
    detections: Array.from({ length: 120 }, (_, idx) => ({
      id: `det-${idx}`,
      photoId: 'photo-2',
      cloudTypeId: 'cumulus',
      confidence: 0.5,
      region: { type: 'rect', x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      status: 'proposed',
      notes: '',
      explanation: '',
      alternatives: [],
      source: 'ai',
    })),
  };
  const clamped = executeListNeedsReview(bigAtlas, { limit: 500 }, ctx);
  assert.equal(clamped.filters.limit, 100);
  assert.equal(clamped.total, 120);
  assert.equal(clamped.truncated, true);
  assert.equal(clamped.items.length, 100);

  // Invalid args rejected
  assert.throws(() => executeListNeedsReview(atlas, { genus: 'tornado' }, ctx), /not a valid Level 1/);
  assert.throws(() => executeListNeedsReview(atlas, { limit: 0 }, ctx), /positive integer/);
  assert.throws(() => executeListNeedsReview(atlas, { limit: 2.5 }, ctx), /positive integer/);
  assert.throws(() => executeListNeedsReview(atlas, { limit: true }, ctx), /positive integer/);
  assert.throws(() => executeListNeedsReview(atlas, { status: 'confirmed' }, ctx), /Unexpected argument/);

  // query_collection filtering & validation
  const confirmedOnly = executeQueryCollection(atlas, { status: 'confirmed', location: 'San Sebastián' }, ctx);
  assert.equal(confirmedOnly.total, 1);
  assert.equal(confirmedOnly.items[0].detection_id, 'det-confirmed');
  assert.equal(assertNoSensitiveMarkers(confirmedOnly), true);

  const clampedQuery = executeQueryCollection(bigAtlas, { limit: 999 }, ctx);
  assert.equal(clampedQuery.filters.limit, 100);
  assert.equal(clampedQuery.truncated, true);

  assert.throws(() => executeQueryCollection(atlas, { status: 'approved' }, ctx), /must be one of/);
  assert.throws(() => executeQueryCollection(atlas, { genus: 'invalid' }, ctx), /not a valid Level 1/);
  assert.throws(() => executeQueryCollection(atlas, { limit: -5 }, ctx), /positive integer/);
});

test('prepare_proposed_catch supports all input shapes, forces proposed, redacts text, rejects media URLs, and stays import-compatible', () => {
  // 1. Full batch with adversarial defaults.status, clamping, control chars, secrets
  const batchRes = executePrepareProposedCatch({
    session: { name: 'Evening\n\u0007walk', location: 'San Sebastián\t', observedAt: '2026-12-25T18:00:00Z' },
    defaults: { location: 'San Sebastián', source: 'chatgpt-mcp', status: 'confirmed' },
    catches: [{
      originalName: 'sky.jpg\u0000',
      extraKey: 'dropped',
      accessToken: 'ya29.dropped',
      detections: [
        {
          cloudTypeId: 'CUMULUS',
          confidence: 1.5,
          region: { type: 'rect', x: -0.2, y: 0.2, width: 1.4, height: 0.5 },
          notes: 'Nice heap https://drive.google.com/secret ya29.secretToken999',
          explanation: 'Flat base\r\nBearer abc123456',
          alternatives: ['stratocumulus', 'cumulus', 'nope'],
        },
        {
          cloudTypeId: 'unknown',
          status: 'rejected',
          confidence: -0.4,
          region: { type: 'polygon', points: [[-0.1, 0.2], [0.8, 1.4], [0.3, 0.4]] },
        },
      ],
    }],
  });
  assert.equal(batchRes.read_only, true);
  assert.equal(batchRes.written, false);
  assert.equal(batchRes.scope, CLOUDS_READ_SCOPE);
  assert.equal(batchRes.forced_status, 'proposed');
  assert.equal(batchRes.target_method, 'window.cloudCatcher.importCloudPhotos');
  assert.equal(batchRes.stats.forced_proposed_count, 2);
  assert.equal(batchRes.stats.clamped_regions_count, 2);
  assert.equal('status' in batchRes.batch.defaults, false);
  assert.equal(batchRes.batch.catches[0].detections[0].status, 'proposed');
  assert.deepEqual(batchRes.batch.catches[0].detections[0].region, { type: 'rect', x: 0, y: 0.2, width: 1, height: 0.5 });
  assert.equal(batchRes.batch.catches[0].detections[0].confidence, 1);
  assert.equal(batchRes.batch.catches[0].detections[1].confidence, 0);
  assert.equal(assertNoSensitiveMarkers(batchRes), true);

  // Compatibility with Slice 1 validateProposalImportPayload + domain progress gate
  const validated = validateProposalImportPayload(batchRes.batch);
  let lib = emptyLibrary();
  const photo = makePhoto({ ...validated.batch.defaults, originalName: 'sky.jpg', imageRef: null });
  lib = addPhoto(lib, photo);
  for (const det of validated.batch.catches[0].detections) {
    lib = addDetection(lib, makeDetection({ ...det, photoId: photo.id }));
  }
  assert.equal(levelProgress(lib).caught, 0);
  assert.equal(lib.detections.every(d => d.status === 'proposed'), true);

  // 2. Wrapped { batch }, { detections }, and flat single detection shapes
  const wrapped = executePrepareProposedCatch({ batch: { catches: [{ detections: [{ cloudTypeId: 'stratus' }] }] } });
  assert.equal(wrapped.batch.catches[0].detections[0].status, 'proposed');

  const singleCatch = executePrepareProposedCatch({
    originalName: 'one.jpg',
    detections: [{ cloudTypeId: 'cirrus', status: 'confirmed' }],
  });
  assert.equal(singleCatch.stats.forced_proposed_count, 1);
  assert.equal(singleCatch.batch.catches[0].detections[0].status, 'proposed');

  const flatSingle = executePrepareProposedCatch({
    cloudTypeId: 'altostratus',
    status: 'confirmed',
    region: { type: 'rect', x: 0.1, y: 0.1, width: 0.5, height: 0.4 },
    location: 'San Sebastián',
  });
  assert.equal(flatSingle.stats.catches, 1);
  assert.equal(flatSingle.stats.forced_proposed_count, 1);
  assert.equal(flatSingle.batch.catches[0].detections[0].status, 'proposed');

  // 3. Rejects ANY media/photo/URL fields, degenerate rects, bad genera, oversized batches
  const validDet = { cloudTypeId: 'cirrus', region: { type: 'rect', x: 0.1, y: 0.1, width: 0.4, height: 0.3 } };
  for (const [key, val] of [
    ['imageRef', 'https://drive.google.com/file/d/1'],
    ['imageDataUrl', 'data:image/jpeg;base64,/9j/4AAQ='],
    ['snippetRef', '/api/snippets/123'],
    ['url', 'https://example.com/photo.jpg'],
    ['driveUrl', 'https://drive.google.com/open?id=1'],
  ]) {
    assert.throws(
      () => executePrepareProposedCatch({ catches: [{ [key]: val, detections: [validDet] }] }),
      /metadata-only read-only MCP proposal contract/,
    );
  }

  assert.throws(
    () => executePrepareProposedCatch({ catches: [{ detections: [{ cloudTypeId: 'cumulus', region: { type: 'rect', x: 0.1, y: 0.1, width: 0.005, height: 0.3 } }] }] }),
    /at least 0\.01/,
  );
  assert.throws(
    () => executePrepareProposedCatch({ catches: [{ detections: [{ cloudTypeId: 'waterspout' }] }] }),
    /not a valid Level 1/,
  );
  assert.throws(
    () => executePrepareProposedCatch({ catches: Array.from({ length: MAX_PROPOSAL_CATCHES + 1 }, () => ({ detections: [validDet] })) }),
    /exceeds the limit/,
  );
  assert.throws(
    () => executePrepareProposedCatch({ catches: [{ detections: Array.from({ length: MAX_PROPOSAL_DETECTIONS_PER_CATCH + 1 }, () => validDet) }] }),
    /exceeds the limit/,
  );
});
