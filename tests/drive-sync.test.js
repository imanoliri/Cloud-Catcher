import test from 'node:test';
import assert from 'node:assert/strict';
import { addDetection, addPhoto, emptyLibrary, makeDetection, makePhoto, updateDetection } from '../src/domain.js';
import {
  DRIVE_SCOPE,
  DriveAuthError,
  GoogleDriveStorageProvider,
  LifeOsStorageProvider,
  validateDriveFolderId,
} from '../src/storage.js';
import { DriveSyncController, isMeteredConnection, mergeLibraries } from '../src/drive-sync.js';

function createMemorySyncStorage() {
  let syncState = null;
  return {
    async loadSyncState() { return syncState ? structuredClone(syncState) : null; },
    async saveSyncState(s) {
      const clean = structuredClone(s);
      delete clean.accessToken;
      delete clean.tokenProvider;
      syncState = clean;
      return clean;
    },
    async clearSyncState() { syncState = null; },
    peek() { return syncState; },
  };
}

function parseMultipart(body, contentType) {
  const match = /boundary=([^;\s]+)/i.exec(String(contentType || ''));
  if (!match) throw new Error('Missing multipart boundary');
  const boundary = `--${match[1]}`;
  const raw = body instanceof Uint8Array ? Buffer.from(body) : Buffer.from(String(body || ''), 'utf8');
  const delim = Buffer.from(boundary);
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
    if (sep !== -1) {
      parts.push({
        headers: part.subarray(0, sep).toString('utf8'),
        body: part.subarray(sep + 4),
      });
    }
    start = next;
  }
  const meta = JSON.parse(parts[0].body.toString('utf8'));
  const data = parts[1].body;
  return { meta, data };
}

function createFakeDrive() {
  const files = new Map();
  let seq = 1;
  let validToken = 'valid-token';
  let offline = false;
  let revoked = false;
  let originalUploadCount = 0;

  async function fetchImpl(urlStr, init = {}) {
    if (offline) throw new TypeError('Network offline');
    const auth = init.headers?.Authorization || '';
    if (revoked || auth !== `Bearer ${validToken}`) {
      return new Response(JSON.stringify({ error: { message: 'Invalid Credentials' } }), { status: 401 });
    }
    const url = new URL(String(urlStr));
    const method = init.method || 'GET';

    // List files
    if (method === 'GET' && url.pathname === '/drive/v3/files') {
      const q = url.searchParams.get('q') || '';
      const items = [...files.values()].filter(f => !f.trashed).filter(f => {
        if (q.includes("mimeType='application/vnd.google-apps.folder'") && f.mimeType !== 'application/vnd.google-apps.folder') return false;
        const nameMatch = /name='([^']+)'/.exec(q);
        if (nameMatch && f.name !== nameMatch[1]) return false;
        const parentMatch = /'([^']+)' in parents/.exec(q);
        if (parentMatch && !(f.parents || []).includes(parentMatch[1])) return false;
        const apMatch = /appProperties has \{ key='([^']+)' and value='([^']+)' \}/.exec(q);
        if (apMatch && f.appProperties?.[apMatch[1]] !== apMatch[2]) return false;
        return true;
      }).map(({ content, ...meta }) => meta);
      return new Response(JSON.stringify({ files: items }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    // Create folder metadata
    if (method === 'POST' && url.pathname === '/drive/v3/files') {
      const meta = JSON.parse(String(init.body || '{}'));
      const id = `drive-file-${String(seq++).padStart(4, '0')}`;
      const record = { id, ...meta, modifiedTime: new Date().toISOString(), trashed: false, content: null };
      files.set(id, record);
      return new Response(JSON.stringify({ id: record.id, name: record.name }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    // Multipart upload (POST create or PATCH update)
    if (url.pathname.startsWith('/upload/drive/v3/files')) {
      const { meta, data } = parseMultipart(init.body, init.headers?.['Content-Type']);
      const existingId = method === 'PATCH' ? decodeURIComponent(url.pathname.split('/').pop()) : null;
      const id = existingId || `drive-file-${String(seq++).padStart(4, '0')}`;
      const prev = files.get(id) || {};
      const record = {
        ...prev,
        ...meta,
        id,
        size: String(data.byteLength),
        modifiedTime: new Date().toISOString(),
        trashed: false,
        content: Buffer.from(data),
      };
      files.set(id, record);
      if (!existingId && meta.appProperties?.cloudCatcherKind === 'original') originalUploadCount++;
      const { content, ...out } = record;
      return new Response(JSON.stringify(out), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    // Get metadata or alt=media
    if (method === 'GET' && url.pathname.startsWith('/drive/v3/files/')) {
      const id = decodeURIComponent(url.pathname.split('/').pop());
      const f = files.get(id);
      if (!f) return new Response('Not found', { status: 404 });
      if (url.searchParams.get('alt') === 'media') {
        return new Response(f.content, { status: 200, headers: { 'Content-Type': f.mimeType || 'application/octet-stream' } });
      }
      const { content, ...meta } = f;
      return new Response(JSON.stringify(meta), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    return new Response('Unhandled fake Drive route', { status: 400 });
  }

  return {
    fetchImpl,
    setOffline: v => { offline = v; },
    setRevoked: v => { revoked = v; },
    setToken: t => { validToken = t; },
    getOriginalUploadCount: () => originalUploadCount,
    getFileCount: () => files.size,
  };
}

function makeFakeImageDataUrl(seed = 1, bytesLen = 600) {
  const arr = new Uint8Array(bytesLen);
  arr[0] = 0xff; arr[1] = 0xd8; arr[2] = 0xff;
  for (let i = 3; i < bytesLen; i++) arr[i] = (i * seed + 17) % 251;
  return `data:image/jpeg;base64,${Buffer.from(arr).toString('base64')}`;
}

test('GoogleDriveStorageProvider parity, scope, and folderId validation', async () => {
  assert.equal(DRIVE_SCOPE, 'https://www.googleapis.com/auth/drive.file');
  assert.throws(() => validateDriveFolderId("bad' or trashed=false or 'x"));
  assert.equal(validateDriveFolderId('folder_1234-AbCd'), 'folder_1234-AbCd');

  const fake = createFakeDrive();
  const provider = new GoogleDriveStorageProvider({ accessToken: 'valid-token', fetchImpl: fake.fetchImpl });
  assert.equal(provider.mode, 'google-drive');
  const folder = await provider.ensureFolder();
  assert.ok(folder.id);

  const blob = await provider.exportArchive(emptyLibrary());
  assert.equal(JSON.parse(await blob.text()).format, 'cloud-catcher');

  const legacy = { ...emptyLibrary(), photos: [{ id: 'p1', imageRef: '/api/images/1234' }] };
  await assert.rejects(
    () => provider.importArchive({ text: async () => JSON.stringify(legacy) }),
    /Repair the archive first/,
  );

  // LifeOsStorageProvider remains distinct and unaffected
  assert.equal(new LifeOsStorageProvider().mode, 'lifeos');
});

test('Drive backup, restore idempotence, and incremental manifest savings skip unchanged originals', async () => {
  const fake = createFakeDrive();
  const storeA = createMemorySyncStorage();
  const ctrlA = new DriveSyncController({
    storage: storeA,
    providerFactory: opts => new GoogleDriveStorageProvider({ ...opts, fetchImpl: fake.fetchImpl }),
  });

  await ctrlA.connect({ accessToken: 'valid-token', folderName: 'Cloud Catcher Atlas' });
  assert.equal(storeA.peek().accessToken, undefined, 'OAuth token must never persist in IndexedDB sync state');

  let lib = emptyLibrary();
  for (let i = 1; i <= 3; i++) {
    const p = makePhoto({ location: 'San Sebastián', originalName: `sky-${i}.jpg`, imageRef: makeFakeImageDataUrl(i, 900) });
    lib = addPhoto(lib, p);
    lib = addDetection(lib, makeDetection({ photoId: p.id, cloudTypeId: 'cumulus', status: 'confirmed', region: { type: 'rect', x: 0.1, y: 0.1, width: 0.4, height: 0.4 } }));
  }

  const backup1 = await ctrlA.backupNow(lib);
  assert.equal(backup1.metrics.originalsUploadedCount, 3);
  assert.equal(backup1.metrics.originalsSkippedCount, 0);
  assert.equal(fake.getOriginalUploadCount(), 3);

  // Adding a detection on existing photo skips re-uploading all 3 originals
  lib = addDetection(lib, makeDetection({ photoId: lib.photos[0].id, cloudTypeId: 'cirrus', status: 'proposed', region: { type: 'rect', x: 0.5, y: 0.05, width: 0.35, height: 0.2 } }));
  const sync2 = await ctrlA.syncNow(lib);
  assert.equal(sync2.status, 'synced');
  assert.equal(sync2.metrics.originalsUploadedCount, 0);
  assert.equal(sync2.metrics.originalsSkippedCount, 3);
  assert.equal(sync2.metrics.originalsUploadedBytes, 0);
  assert.ok(sync2.metrics.bytesSavedVsSnapshot > 1000, 'Incremental manifest sync should save substantial bytes vs snapshot');
  assert.equal(fake.getOriginalUploadCount(), 3);

  // Restore twice is idempotent with zero duplicate originals
  const r1 = await ctrlA.restoreNow(sync2.library);
  const r2 = await ctrlA.restoreNow(r1.library);
  assert.equal(r2.library.photos.length, 3);
  assert.equal(r2.library.detections.length, 4);
});

test('Two profiles: disjoint additions merge cleanly, concurrent edits to same detection raise conflict with all 3 resolutions', async () => {
  const fake = createFakeDrive();
  const makeCtrl = () => new DriveSyncController({
    storage: createMemorySyncStorage(),
    providerFactory: opts => new GoogleDriveStorageProvider({ ...opts, fetchImpl: fake.fetchImpl }),
  });

  const ctrlA = makeCtrl();
  const ctrlB = makeCtrl();
  const stA = await ctrlA.connect({ accessToken: 'valid-token' });
  await ctrlB.connect({ accessToken: 'valid-token', folderId: stA.folderId });

  // Profile A uploads photo + initial detection D1
  const photo = makePhoto({ location: 'Bilbao', originalName: 'shared.jpg', imageRef: makeFakeImageDataUrl(7, 800) });
  const det1 = makeDetection({ photoId: photo.id, cloudTypeId: 'altocumulus', status: 'proposed', notes: 'initial', region: { type: 'rect', x: 0.1, y: 0.1, width: 0.5, height: 0.4 } });
  let libA = addDetection(addPhoto(emptyLibrary(), photo), det1);
  await ctrlA.syncNow(libA);

  // Profile B restores baseline
  const restB = await ctrlB.restoreNow(emptyLibrary());
  let libB = restB.library;
  assert.equal(libB.photos.length, 1);
  assert.equal(libB.detections.length, 1);

  // Disjoint edits: A adds D2, B adds D3 on same photo P1
  const det2 = makeDetection({ photoId: photo.id, cloudTypeId: 'cirrus', status: 'confirmed', region: { type: 'rect', x: 0.55, y: 0.05, width: 0.3, height: 0.25 } });
  const det3 = makeDetection({ photoId: photo.id, cloudTypeId: 'stratus', status: 'proposed', region: { type: 'rect', x: 0.0, y: 0.65, width: 0.9, height: 0.2 } });
  libA = addDetection(libA, det2);
  libB = addDetection(libB, det3);
  await ctrlA.syncNow(libA);
  const syncB1 = await ctrlB.syncNow(libB);
  assert.equal(syncB1.status, 'synced');
  assert.equal(syncB1.library.photos.length, 1, 'Never duplicate the original photo');
  assert.equal(syncB1.library.detections.length, 3);
  libB = syncB1.library;
  const syncA1 = await ctrlA.syncNow(libA);
  libA = syncA1.library;
  assert.equal(libA.detections.length, 3);

  // Concurrent region edits on the SAME detection D1 -> MUST NOT silently overwrite
  libA = updateDetection(libA, det1.id, { region: { type: 'rect', x: 0.2, y: 0.2, width: 0.4, height: 0.3 }, notes: 'Edit from A' });
  libB = updateDetection(libB, det1.id, { region: { type: 'rect', x: 0.05, y: 0.15, width: 0.6, height: 0.45 }, notes: 'Edit from B' });
  await ctrlA.syncNow(libA);
  const conflictRes = await ctrlB.syncNow(libB);
  assert.equal(conflictRes.status, 'conflict');
  assert.equal(conflictRes.conflicts.length, 1);
  assert.equal(conflictRes.library.detections.find(d => d.id === det1.id).notes, 'Edit from B', 'Local edit must remain preserved');

  // Verify all 3 conflict resolutions on pure merge output
  const keepLocal = await ctrlB.resolveConflict(conflictRes.library, conflictRes.conflicts[0].id, 'local');
  assert.equal(keepLocal.library.detections.find(d => d.id === det1.id).notes, 'Edit from B');

  const directMerge = mergeLibraries(libB, libA, null);
  assert.equal(directMerge.conflicts.length, 1);
  const ctrlC = makeCtrl();
  await ctrlC.connect({ accessToken: 'valid-token', folderId: stA.folderId });
  await ctrlC.restoreNow(libB);
  const keepBoth = await ctrlC.resolveConflict(libB, ctrlC.getStatus().pendingConflicts[0].id, 'keep-both');
  assert.equal(keepBoth.library.photos.length, 1, 'keep-both must not duplicate the original photo');
  assert.equal(keepBoth.library.detections.length, 4);

  const ctrlD = makeCtrl();
  await ctrlD.connect({ accessToken: 'valid-token', folderId: stA.folderId });
  await ctrlD.restoreNow(libB);
  const useRemote = await ctrlD.resolveConflict(libB, ctrlD.getStatus().pendingConflicts[0].id, 'remote');
  assert.equal(useRemote.library.detections.find(d => d.id === det1.id).notes, 'Edit from A');
});

test('Offline edits, revoked consent (401), metered connection guard, and disconnect safety', async () => {
  const fake = createFakeDrive();
  let online = true;
  let connection = { type: 'cellular', saveData: false };
  const storage = createMemorySyncStorage();
  const ctrl = new DriveSyncController({
    storage,
    providerFactory: opts => new GoogleDriveStorageProvider({ ...opts, fetchImpl: fake.fetchImpl }),
    onlineProvider: () => online,
    connectionProvider: () => connection,
  });

  await ctrl.connect({ accessToken: 'valid-token' });
  await ctrl.setAutoSync(true);

  const photo = makePhoto({ location: 'Madrid', originalName: 'm.jpg', imageRef: makeFakeImageDataUrl(3, 500) });
  const lib = addDetection(addPhoto(emptyLibrary(), photo), makeDetection({ photoId: photo.id, cloudTypeId: 'cumulus', status: 'confirmed' }));

  // Metered guard pauses auto-sync
  assert.equal(isMeteredConnection(connection).metered, true);
  const autoSkipped = await ctrl.syncNow(lib, { trigger: 'auto' });
  assert.equal(autoSkipped.status, 'skipped');
  assert.equal(autoSkipped.skippedReason, 'metered_connection');

  // Switch to wifi -> offline transition preserves local library
  connection = { type: 'wifi', saveData: false };
  online = false;
  fake.setOffline(true);
  await assert.rejects(() => ctrl.syncNow(lib), /Could not reach Google Drive/);
  assert.equal(ctrl.getStatus().status, 'offline');
  assert.equal(lib.photos.length, 1);

  // Back online, revoked token -> auth_expired clears token without losing local data
  online = true;
  fake.setOffline(false);
  fake.setRevoked(true);
  await assert.rejects(() => ctrl.syncNow(lib), DriveAuthError);
  assert.equal(ctrl.getStatus().status, 'auth_expired');
  assert.equal(ctrl.getStatus().hasSessionToken, false);

  // Reconnect with fresh token -> sync recovers cleanly with zero duplicates
  fake.setRevoked(false);
  fake.setToken('fresh-token');
  await ctrl.connect({ accessToken: 'fresh-token', folderId: ctrl.getStatus().folderId });
  const recovered = await ctrl.syncNow(lib);
  assert.equal(recovered.status, 'synced');
  assert.equal(recovered.library.photos.length, 1);

  // Disconnect clears sync binding and never deletes local library
  const afterDisconnect = await ctrl.disconnect();
  assert.equal(afterDisconnect.status, 'local_only');
  assert.equal(afterDisconnect.connected, false);
  assert.equal(storage.peek(), null);
  assert.equal(lib.photos.length, 1);
});

test('createDriveAlbum requires confirmation, copies unique originals once, and leaves canonical atlas untouched', async () => {
  const fake = createFakeDrive();
  const storage = createMemorySyncStorage();
  const ctrl = new DriveSyncController({
    storage,
    providerFactory: opts => new GoogleDriveStorageProvider({ ...opts, fetchImpl: fake.fetchImpl }),
    onlineProvider: () => true,
  });

  await ctrl.connect({ accessToken: 'valid-token' });
  const photo = makePhoto({ location: 'San Sebastián', originalName: 'spring.jpg', imageRef: makeFakeImageDataUrl(9, 400) });
  let lib = addPhoto(emptyLibrary(), photo);
  const det1 = makeDetection({ photoId: photo.id, cloudTypeId: 'cumulus', status: 'confirmed', region: { type: 'rect', x: 0.1, y: 0.1, width: 0.4, height: 0.4 } });
  const det2 = makeDetection({ photoId: photo.id, cloudTypeId: 'cirrus', status: 'confirmed', region: { type: 'rect', x: 0.55, y: 0.05, width: 0.35, height: 0.25 } });
  const detProposed = makeDetection({ photoId: photo.id, cloudTypeId: 'stratus', status: 'proposed', region: { type: 'rect', x: 0.1, y: 0.6, width: 0.5, height: 0.2 } });
  lib = addDetection(addDetection(addDetection(lib, det1), det2), detProposed);

  await ctrl.backupNow(lib);
  const statusBefore = ctrl.getStatus();

  await assert.rejects(() => ctrl.createDriveAlbum(lib, { albumName: 'Spring', detectionIds: [det1.id], confirmed: false }), /Confirm album export/);
  await assert.rejects(() => ctrl.createDriveAlbum(lib, { albumName: '  ', detectionIds: [det1.id], confirmed: true }), /album name/);
  await assert.rejects(() => ctrl.createDriveAlbum(lib, { albumName: 'Spring', detectionIds: [detProposed.id], confirmed: true }), /Only confirmed catches/);

  const res = await ctrl.createDriveAlbum(lib, { albumName: 'Spring Sky', detectionIds: [det1.id, det2.id, detProposed.id], confirmed: true });
  assert.equal(res.albumName, 'Spring Sky');
  assert.equal(res.detectionCount, 2);
  assert.equal(res.photoCount, 1);
  assert.equal(res.uploadedCount, 1);

  // Re-exporting skips already-copied unique original
  const res2 = await ctrl.createDriveAlbum(lib, { albumName: 'Spring Sky', detectionIds: [det1.id, det2.id], confirmed: true });
  assert.equal(res2.uploadedCount, 0);
  assert.equal(res2.skippedCount, 1);

  // Canonical atlas revision unchanged
  assert.equal(ctrl.getStatus().lastSyncedRevision, statusBefore.lastSyncedRevision);
});

test('Post-conflict Keep local and Keep both survive subsequent syncNow without silent overwrite', async () => {
  // Scenario A: Keep local propagates cleanly to both profiles with 1 original photo
  {
    const fake = createFakeDrive();
    const makeCtrl = () => new DriveSyncController({
      storage: createMemorySyncStorage(),
      providerFactory: opts => new GoogleDriveStorageProvider({ ...opts, fetchImpl: fake.fetchImpl }),
    });
    const ctrlA = makeCtrl();
    const ctrlB = makeCtrl();
    const stA = await ctrlA.connect({ accessToken: 'valid-token' });
    await ctrlB.connect({ accessToken: 'valid-token', folderId: stA.folderId });

    const photo = makePhoto({ location: 'Bilbao', originalName: 'post-conflict-local.jpg', imageRef: makeFakeImageDataUrl(11, 500) });
    const det = makeDetection({ photoId: photo.id, cloudTypeId: 'cumulus', status: 'proposed', notes: 'base', region: { type: 'rect', x: 0.1, y: 0.1, width: 0.4, height: 0.4 } });
    let libA = addDetection(addPhoto(emptyLibrary(), photo), det);
    await ctrlA.syncNow(libA);
    let libB = (await ctrlB.restoreNow(emptyLibrary())).library;

    libA = updateDetection(libA, det.id, { notes: 'Edit from A' });
    libB = updateDetection(libB, det.id, { notes: 'Edit from B' });
    await ctrlA.syncNow(libA);
    const conflictRes = await ctrlB.syncNow(libB);
    assert.equal(conflictRes.status, 'conflict');

    const resolved = await ctrlB.resolveConflict(conflictRes.library, conflictRes.conflicts[0].id, 'local');
    assert.equal(resolved.remainingConflicts, 0);
    const afterSyncB = await ctrlB.syncNow(resolved.library);
    assert.equal(afterSyncB.status, 'synced');
    assert.equal(afterSyncB.library.photos.length, 1);
    assert.equal(afterSyncB.library.detections.find(d => d.id === det.id).notes, 'Edit from B');

    const afterSyncA = await ctrlA.syncNow(libA);
    assert.equal(afterSyncA.status, 'synced');
    assert.equal(afterSyncA.library.photos.length, 1);
    assert.equal(afterSyncA.library.detections.find(d => d.id === det.id).notes, 'Edit from B');
  }

  // Scenario B: Keep both keeps Profile B's edit and Profile A's copy after subsequent syncNow
  {
    const fake = createFakeDrive();
    const makeCtrl = () => new DriveSyncController({
      storage: createMemorySyncStorage(),
      providerFactory: opts => new GoogleDriveStorageProvider({ ...opts, fetchImpl: fake.fetchImpl }),
    });
    const ctrlA = makeCtrl();
    const ctrlB = makeCtrl();
    const stA = await ctrlA.connect({ accessToken: 'valid-token' });
    await ctrlB.connect({ accessToken: 'valid-token', folderId: stA.folderId });

    const photo = makePhoto({ location: 'Bilbao', originalName: 'post-conflict-both.jpg', imageRef: makeFakeImageDataUrl(12, 500) });
    const det = makeDetection({ photoId: photo.id, cloudTypeId: 'cumulus', status: 'proposed', notes: 'base', region: { type: 'rect', x: 0.1, y: 0.1, width: 0.4, height: 0.4 } });
    let libA = addDetection(addPhoto(emptyLibrary(), photo), det);
    await ctrlA.syncNow(libA);
    let libB = (await ctrlB.restoreNow(emptyLibrary())).library;

    libA = updateDetection(libA, det.id, { notes: 'Edit from A' });
    libB = updateDetection(libB, det.id, { notes: 'Edit from B' });
    await ctrlA.syncNow(libA);
    const conflictRes = await ctrlB.syncNow(libB);
    assert.equal(conflictRes.status, 'conflict');

    const resolved = await ctrlB.resolveConflict(conflictRes.library, conflictRes.conflicts[0].id, 'keep-both');
    assert.equal(resolved.library.detections.length, 2);
    const afterSyncB = await ctrlB.syncNow(resolved.library);
    assert.equal(afterSyncB.status, 'synced');
    assert.equal(afterSyncB.library.photos.length, 1);
    assert.equal(afterSyncB.library.detections.length, 2);
    const notesList = afterSyncB.library.detections.map(d => d.notes).sort();
    assert.deepEqual(notesList, ['Edit from A (from Drive)', 'Edit from B']);
  }
});

test('requestGoogleDriveToken handles GIS error_callback cleanly and forwards prompt', async () => {
  const { requestGoogleDriveToken } = await import('../src/drive-sync.js');
  const prevGoogle = globalThis.google;
  try {
    let seenPrompt = null;
    globalThis.google = {
      accounts: {
        oauth2: {
          initTokenClient(cfg) {
            return {
              requestAccessToken(reqOpts) {
                seenPrompt = reqOpts?.prompt ?? null;
                cfg.error_callback?.({ type: 'popup_closed' });
              },
            };
          },
        },
      },
    };
    await assert.rejects(
      () => requestGoogleDriveToken({ clientId: 'test-client.apps.googleusercontent.com', prompt: 'consent' }),
      err => err instanceof DriveAuthError && /popup was closed/i.test(err.message),
    );
    assert.equal(seenPrompt, 'consent');

    globalThis.google = {
      accounts: {
        oauth2: {
          initTokenClient(cfg) {
            return {
              requestAccessToken() {
                cfg.error_callback?.({ type: 'popup_failed_to_open' });
              },
            };
          },
        },
      },
    };
    await assert.rejects(
      () => requestGoogleDriveToken({ clientId: 'test-client.apps.googleusercontent.com' }),
      err => err instanceof DriveAuthError && /blocked/i.test(err.message),
    );
  } finally {
    if (prevGoogle === undefined) delete globalThis.google;
    else globalThis.google = prevGoogle;
  }
});

test('GoogleDriveStorageProvider.loadLibrary falls back to photo mediaMimeType when Drive responds octet-stream', async () => {
  const fake = createFakeDrive();
  const baseFetch = fake.fetchImpl;
  const octetFetch = async (urlStr, init = {}) => {
    const res = await baseFetch(urlStr, init);
    const url = new URL(String(urlStr));
    if (url.pathname.startsWith('/drive/v3/files/') && url.searchParams.get('alt') === 'media' && res.ok) {
      const ct = res.headers.get('content-type') || '';
      if (ct.startsWith('image/')) {
        const buf = await res.arrayBuffer();
        return new Response(buf, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
      }
    }
    return res;
  };

  const provider = new GoogleDriveStorageProvider({ accessToken: 'valid-token', fetchImpl: octetFetch });
  await provider.ensureFolder();
  const photo = makePhoto({ location: 'Bilbao', originalName: 'sky-octet.jpg', imageRef: makeFakeImageDataUrl(5, 320) });
  const lib = addPhoto(emptyLibrary(), photo);
  await provider.saveLibrary(lib);

  const restored = await provider.loadLibrary();
  assert.equal(restored.photos.length, 1);
  assert.ok(restored.photos[0].imageRef.startsWith('data:image/jpeg;base64,'), `expected image/jpeg data URL, got ${restored.photos[0].imageRef.slice(0, 40)}`);
});
