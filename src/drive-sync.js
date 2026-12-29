import { canonicalizeLibraryMedia, DRIVE_SCOPE, DriveAuthError, DriveConflictError, DriveNetworkError, GoogleDriveStorageProvider, validateDriveFolderId } from './storage.js';
import { emptyLibrary, validateLibrary } from './domain.js';

export const DRIVE_SYNC_SCHEMA_VERSION = '2';

function byteLengthOf(value) {
  return new TextEncoder().encode(String(value || '')).byteLength;
}

function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`;
}

function timestampOf(record) {
  const raw = record?.updatedAt || record?.createdAt || '';
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? 0 : ms;
}

function stripMediaMeta(photo) {
  if (!photo) return null;
  const { imageRef, mediaFileId, mediaHash, mediaByteSize, mediaMimeType, ...meta } = photo;
  return meta;
}

export async function computeMediaHash(imageRef) {
  if (!imageRef) return null;
  const bytes = new TextEncoder().encode(String(imageRef));
  if (globalThis.crypto?.subtle) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
  }
  let h1 = 2166136261;
  for (let i = 0; i < bytes.byteLength; i++) {
    h1 ^= bytes[i];
    h1 = Math.imul(h1, 16777619);
  }
  return `fnv-${(h1 >>> 0).toString(16).padStart(8, '0')}-${bytes.byteLength}`;
}

/**
 * Produces a lightweight manifest without inline photo data URLs so metadata syncs
 * stay a few KB and immutable original photos upload at most once.
 */
export function buildManifestFromLibrary(library, { revision = 1, deviceId = 'browser', photoMediaMap = new Map() } = {}) {
  const clean = canonicalizeLibraryMedia(validateLibrary(library));
  const photos = clean.photos.map(photo => {
    const { imageRef, ...meta } = photo;
    const media = photoMediaMap.get(photo.id) || null;
    if (media) {
      return {
        ...meta,
        mediaFileId: media.fileId || meta.mediaFileId || null,
        mediaHash: media.mediaHash || meta.mediaHash || null,
        mediaByteSize: media.byteSize ?? meta.mediaByteSize ?? 0,
        mediaMimeType: media.mimeType || meta.mediaMimeType || 'application/octet-stream',
      };
    }
    return { ...meta };
  });
  return {
    format: clean.format,
    schemaVersion: DRIVE_SYNC_SCHEMA_VERSION,
    revision,
    deviceId,
    sessions: clean.sessions,
    photos,
    detections: clean.detections,
    albums: clean.albums,
    createdAt: clean.createdAt,
    updatedAt: new Date().toISOString(),
  };
}

function detectionComparable(d) {
  if (!d) return null;
  return {
    cloudTypeId: d.cloudTypeId,
    confidence: d.confidence ?? null,
    region: d.region,
    status: d.status,
    notes: String(d.notes || ''),
    explanation: String(d.explanation || ''),
    alternatives: Array.isArray(d.alternatives) ? [...d.alternatives] : [],
  };
}

function changedDetectionFields(a, b) {
  const ca = detectionComparable(a) || {};
  const cb = detectionComparable(b) || {};
  const fields = [];
  for (const key of ['cloudTypeId', 'confidence', 'region', 'status', 'notes', 'explanation', 'alternatives']) {
    if (stableJson(ca[key]) !== stableJson(cb[key])) fields.push(key);
  }
  return fields;
}

function mergeSession(local, remote, base) {
  if (!local) return structuredClone(remote);
  if (!remote) return structuredClone(local);
  const photoIds = [...new Set([...(local.photoIds || []), ...(remote.photoIds || [])])];
  const lChanged = base ? stableJson({ ...local, photoIds: [], updatedAt: '' }) !== stableJson({ ...base, photoIds: [], updatedAt: '' }) : true;
  const rChanged = base ? stableJson({ ...remote, photoIds: [], updatedAt: '' }) !== stableJson({ ...base, photoIds: [], updatedAt: '' }) : true;
  const winner = rChanged && !lChanged ? remote : lChanged && !rChanged ? local : (timestampOf(remote) > timestampOf(local) ? remote : local);
  return { ...structuredClone(winner), photoIds };
}

function mergePhoto(local, remote, base) {
  if (!local) return structuredClone(remote);
  if (!remote) return structuredClone(local);
  const lMeta = stripMediaMeta(local);
  const rMeta = stripMediaMeta(remote);
  const bMeta = stripMediaMeta(base);
  const lChanged = bMeta ? stableJson({ ...lMeta, updatedAt: '' }) !== stableJson({ ...bMeta, updatedAt: '' }) : true;
  const rChanged = bMeta ? stableJson({ ...rMeta, updatedAt: '' }) !== stableJson({ ...bMeta, updatedAt: '' }) : true;
  const winner = rChanged && !lChanged ? rMeta : lChanged && !rChanged ? lMeta : (timestampOf(remote) > timestampOf(local) ? rMeta : lMeta);
  return {
    ...structuredClone(winner),
    imageRef: local.imageRef || remote.imageRef || null,
    mediaFileId: remote.mediaFileId || local.mediaFileId || null,
    mediaHash: local.mediaHash || remote.mediaHash || null,
    mediaByteSize: local.mediaByteSize || remote.mediaByteSize || 0,
    mediaMimeType: local.mediaMimeType || remote.mediaMimeType || null,
  };
}

function mergeAlbum(local, remote) {
  if (!local) return structuredClone(remote);
  if (!remote) return structuredClone(local);
  const detectionIds = [...new Set([...(local.detectionIds || []), ...(remote.detectionIds || [])])];
  const winner = timestampOf(remote) > timestampOf(local) ? remote : local;
  return { ...structuredClone(winner), detectionIds };
}

/**
 * Deterministic 3-way merge of two Cloud Catcher libraries by stable entity ID.
 * - Never duplicates photos with the same ID.
 * - Disjoint additions (e.g. two detections on the same photo) are both preserved.
 * - True concurrent edits to the same detection NEVER silently overwrite: local is
 *   preserved and an explicit conflict object is emitted for user resolution.
 */
export function mergeLibraries(localLib, remoteLib, baseLib = null) {
  const local = canonicalizeLibraryMedia(validateLibrary(localLib || emptyLibrary()));
  const remote = canonicalizeLibraryMedia(validateLibrary(remoteLib || emptyLibrary()));
  const base = baseLib ? canonicalizeLibraryMedia(validateLibrary(baseLib)) : null;

  const stats = { addedPhotos: 0, addedDetections: 0, updatedDetections: 0, mergedCleanly: 0 };
  const conflicts = [];

  // Sessions
  const sessionMap = new Map();
  const baseSessions = new Map((base?.sessions || []).map(s => [s.id, s]));
  const localSessions = new Map(local.sessions.map(s => [s.id, s]));
  const remoteSessions = new Map(remote.sessions.map(s => [s.id, s]));
  for (const id of new Set([...localSessions.keys(), ...remoteSessions.keys()])) {
    sessionMap.set(id, mergeSession(localSessions.get(id), remoteSessions.get(id), baseSessions.get(id) || null));
  }

  // Photos (never duplicate an original by ID)
  const photoMap = new Map();
  const basePhotos = new Map((base?.photos || []).map(p => [p.id, p]));
  const localPhotos = new Map(local.photos.map(p => [p.id, p]));
  const remotePhotos = new Map(remote.photos.map(p => [p.id, p]));
  for (const id of new Set([...localPhotos.keys(), ...remotePhotos.keys()])) {
    const l = localPhotos.get(id);
    const r = remotePhotos.get(id);
    if (!l && r) stats.addedPhotos++;
    photoMap.set(id, mergePhoto(l, r, basePhotos.get(id) || null));
  }

  // Detections (3-way conflict detection)
  const detMap = new Map();
  const baseDets = new Map((base?.detections || []).map(d => [d.id, d]));
  const localDets = new Map(local.detections.map(d => [d.id, d]));
  const remoteDets = new Map(remote.detections.map(d => [d.id, d]));
  for (const id of new Set([...localDets.keys(), ...remoteDets.keys()])) {
    const l = localDets.get(id);
    const r = remoteDets.get(id);
    const b = baseDets.get(id) || null;
    if (!l && r) {
      detMap.set(id, structuredClone(r));
      stats.addedDetections++;
      stats.mergedCleanly++;
      continue;
    }
    if (l && !r) {
      detMap.set(id, structuredClone(l));
      stats.mergedCleanly++;
      continue;
    }

    const diffLR = changedDetectionFields(l, r);
    if (!diffLR.length) {
      detMap.set(id, structuredClone(l));
      stats.mergedCleanly++;
      continue;
    }

    if (b) {
      const lChanged = changedDetectionFields(l, b).length > 0;
      const rChanged = changedDetectionFields(r, b).length > 0;
      if (lChanged && !rChanged) {
        detMap.set(id, structuredClone(l));
        stats.mergedCleanly++;
        continue;
      }
      if (!lChanged && rChanged) {
        detMap.set(id, structuredClone(r));
        stats.updatedDetections++;
        stats.mergedCleanly++;
        continue;
      }
    }

    // Both sides diverged on the same detection ID — keep local safe and report conflict.
    detMap.set(id, structuredClone(l));
    conflicts.push({
      id: `conflict-${id}`,
      entityType: 'detection',
      entityId: id,
      photoId: l.photoId || r.photoId,
      changedFields: diffLR,
      local: structuredClone(l),
      remote: structuredClone(r),
      base: b ? structuredClone(b) : null,
    });
  }

  // Albums
  const albumMap = new Map();
  const localAlbums = new Map(local.albums.map(a => [a.id, a]));
  const remoteAlbums = new Map(remote.albums.map(a => [a.id, a]));
  for (const id of new Set([...localAlbums.keys(), ...remoteAlbums.keys()])) {
    albumMap.set(id, mergeAlbum(localAlbums.get(id), remoteAlbums.get(id)));
  }

  const createdAt = [local.createdAt, remote.createdAt].filter(Boolean).sort()[0] || new Date().toISOString();
  const library = {
    format: local.format || remote.format || 'cloud-catcher',
    sessions: [...sessionMap.values()],
    photos: [...photoMap.values()],
    detections: [...detMap.values()],
    albums: [...albumMap.values()],
    createdAt,
    updatedAt: new Date().toISOString(),
  };
  return { library, conflicts, stats };
}

export function resolveSyncConflict(library, conflict, choice) {
  const next = structuredClone(library);
  const now = new Date().toISOString();
  if (choice === 'local') {
    const idx = next.detections.findIndex(d => d.id === conflict.entityId);
    if (idx !== -1) next.detections[idx] = { ...next.detections[idx], updatedAt: now };
    next.updatedAt = now;
    return next;
  }
  if (choice === 'remote') {
    const idx = next.detections.findIndex(d => d.id === conflict.entityId);
    const adopted = { ...structuredClone(conflict.remote), updatedAt: now };
    if (idx !== -1) next.detections[idx] = adopted;
    else next.detections.push(adopted);
    next.updatedAt = now;
    return next;
  }
  if (choice === 'keep-both') {
    const duplicateCopy = {
      ...structuredClone(conflict.remote),
      id: crypto.randomUUID(),
      notes: conflict.remote.notes ? `${conflict.remote.notes} (from Drive)` : '(from Drive)',
      updatedAt: now,
    };
    next.detections.push(duplicateCopy);
    next.updatedAt = now;
    return next;
  }
  throw new Error(`Unknown conflict resolution choice: ${choice}`);
}

export function isMeteredConnection(connectionLike = globalThis.navigator?.connection) {
  if (!connectionLike) return { metered: false, reason: 'unknown' };
  if (connectionLike.saveData === true) return { metered: true, reason: 'save_data' };
  if (connectionLike.type === 'cellular') return { metered: true, reason: 'cellular' };
  if (['slow-2g', '2g', '3g'].includes(connectionLike.effectiveType)) {
    return { metered: true, reason: `effective_${connectionLike.effectiveType}` };
  }
  return { metered: false, reason: connectionLike.type || 'unmetered' };
}

let gisLoadPromise = null;
export async function requestGoogleDriveToken({ clientId, scope = DRIVE_SCOPE, prompt = '' } = {}) {
  const cleanClient = String(clientId || '').trim();
  if (!cleanClient) {
    throw new Error('Enter a Google OAuth Client ID before connecting to Google Drive.');
  }
  if (!globalThis.google?.accounts?.oauth2) {
    if (!gisLoadPromise) {
      gisLoadPromise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'https://accounts.google.com/gsi/client';
        script.async = true;
        script.defer = true;
        script.onload = resolve;
        script.onerror = () => reject(new Error('Could not load Google Identity Services.'));
        document.head.appendChild(script);
      });
    }
    await gisLoadPromise;
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishResolve = token => {
      if (settled) return;
      settled = true;
      resolve(token);
    };
    const finishReject = err => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const tokenClient = globalThis.google.accounts.oauth2.initTokenClient({
      client_id: cleanClient,
      scope,
      callback: resp => {
        if (resp?.error || !resp?.access_token) {
          finishReject(new DriveAuthError(resp?.error_description || resp?.error || 'Google Drive consent was cancelled.'));
          return;
        }
        finishResolve(resp.access_token);
      },
      error_callback: err => {
        const type = err?.type || err?.message || 'popup_closed';
        const message = type === 'popup_failed_to_open'
          ? 'Google Drive sign-in popup was blocked by the browser. Allow popups and try again.'
          : 'Google Drive sign-in popup was closed before completing authorization.';
        finishReject(new DriveAuthError(message));
      },
    });
    tokenClient.requestAccessToken({ prompt });
  });
}

function stripBaseSnapshot(library) {
  const clean = canonicalizeLibraryMedia(validateLibrary(library));
  return {
    ...clean,
    photos: clean.photos.map(p => ({ ...stripMediaMeta(p), imageRef: null })),
  };
}

export class DriveSyncController {
  constructor({
    storage,
    providerFactory = opts => new GoogleDriveStorageProvider(opts),
    connectionProvider = () => globalThis.navigator?.connection,
    onlineProvider = () => (typeof navigator === 'undefined' ? true : navigator.onLine !== false),
    deviceId = null,
    onChange = null,
  } = {}) {
    this.storage = storage;
    this.providerFactory = providerFactory;
    this.connectionProvider = connectionProvider;
    this.onlineProvider = onlineProvider;
    this.deviceId = deviceId || `dev-${crypto.randomUUID().slice(0, 8)}`;
    this.onChange = onChange;

    this.provider = null;
    this.accessToken = null;
    this.tokenProvider = null;

    this.state = {
      status: 'local_only',
      connected: false,
      folderId: null,
      folderName: '',
      clientId: '',
      autoSync: false,
      allowCellularAutoSync: false,
      lastSyncedAt: null,
      lastSyncedRevision: 0,
      lastMetrics: null,
      lastError: '',
      pendingConflicts: [],
      baseSnapshot: null,
      conflictRemoteSnapshot: null,
    };
  }

  emit() {
    if (typeof this.onChange === 'function') this.onChange(this.getStatus());
  }

  async init() {
    if (typeof this.storage?.loadSyncState !== 'function') return this.getStatus();
    const saved = await this.storage.loadSyncState().catch(() => null);
    if (saved && saved.folderId) {
      this.state = {
        ...this.state,
        connected: Boolean(saved.connected),
        folderId: saved.folderId || null,
        folderName: saved.folderName || '',
        clientId: saved.clientId || '',
        autoSync: Boolean(saved.autoSync),
        allowCellularAutoSync: Boolean(saved.allowCellularAutoSync),
        lastSyncedAt: saved.lastSyncedAt || null,
        lastSyncedRevision: Number(saved.lastSyncedRevision || 0),
        lastMetrics: saved.lastMetrics || null,
        pendingConflicts: Array.isArray(saved.pendingConflicts) ? saved.pendingConflicts : [],
        baseSnapshot: saved.baseSnapshot || null,
        conflictRemoteSnapshot: saved.conflictRemoteSnapshot || null,
        status: saved.pendingConflicts?.length ? 'conflict' : (saved.connected ? 'auth_expired' : 'local_only'),
        lastError: saved.connected ? 'Reconnect your Google Drive session to resume syncing.' : '',
      };
    }
    this.emit();
    return this.getStatus();
  }

  async persistState() {
    if (typeof this.storage?.saveSyncState === 'function') {
      await this.storage.saveSyncState({ ...this.state });
    }
  }

  getStatus() {
    const metered = isMeteredConnection(this.connectionProvider?.());
    return {
      status: this.state.status,
      connected: this.state.connected,
      hasSessionToken: Boolean(this.accessToken || this.tokenProvider),
      folderId: this.state.folderId,
      folderName: this.state.folderName,
      clientId: this.state.clientId,
      autoSync: this.state.autoSync,
      allowCellularAutoSync: this.state.allowCellularAutoSync,
      lastSyncedAt: this.state.lastSyncedAt,
      lastSyncedRevision: this.state.lastSyncedRevision,
      lastMetrics: this.state.lastMetrics,
      lastError: this.state.lastError,
      pendingConflicts: structuredClone(this.state.pendingConflicts),
      metered,
    };
  }

  ensureProvider() {
    if (!this.provider) {
      if (!this.accessToken && !this.tokenProvider) {
        throw new DriveAuthError('Reconnect Google Drive to access your folder.');
      }
      this.provider = this.providerFactory({
        accessToken: this.accessToken,
        tokenProvider: this.tokenProvider,
        folderId: this.state.folderId,
      });
    } else {
      this.provider.accessToken = this.accessToken;
      this.provider.tokenProvider = this.tokenProvider;
      this.provider.folderId = this.state.folderId;
    }
    return this.provider;
  }

  async connect({ accessToken = null, tokenProvider = null, folderId = null, folderName = 'Cloud Catcher Atlas', clientId = '' } = {}) {
    const validFolderId = validateDriveFolderId(folderId);
    this.accessToken = accessToken || null;
    this.tokenProvider = tokenProvider || null;
    this.state.clientId = String(clientId || this.state.clientId || '').trim();
    this.state.lastError = '';

    this.provider = this.providerFactory({
      accessToken: this.accessToken,
      tokenProvider: this.tokenProvider,
      folderId: validFolderId,
    });

    try {
      const folder = validFolderId
        ? (await this.provider.getFolderInfo(validFolderId)) || (() => { throw new Error('Folder ID was not found or is not accessible with drive.file scope.'); })()
        : await this.provider.ensureFolder({ name: folderName || 'Cloud Catcher Atlas' });
      this.state.connected = true;
      this.state.folderId = folder.id;
      this.state.folderName = folder.name || folderName;
      this.state.status = this.state.pendingConflicts.length ? 'conflict' : 'connected';
      this.provider.folderId = folder.id;
      await this.persistState();
      this.emit();
      return this.getStatus();
    } catch (err) {
      this.handleError(err);
      throw err;
    }
  }

  async disconnect() {
    this.accessToken = null;
    this.tokenProvider = null;
    this.provider = null;
    this.state = {
      status: 'local_only',
      connected: false,
      folderId: null,
      folderName: '',
      clientId: this.state.clientId,
      autoSync: false,
      allowCellularAutoSync: false,
      lastSyncedAt: null,
      lastSyncedRevision: 0,
      lastMetrics: null,
      lastError: '',
      pendingConflicts: [],
      baseSnapshot: null,
      conflictRemoteSnapshot: null,
    };
    if (typeof this.storage?.clearSyncState === 'function') {
      await this.storage.clearSyncState();
    }
    this.emit();
    return this.getStatus();
  }

  async setAutoSync(enabled) {
    this.state.autoSync = Boolean(enabled);
    await this.persistState();
    this.emit();
    return this.getStatus();
  }

  handleError(err) {
    if (err instanceof DriveAuthError) {
      this.accessToken = null;
      this.provider = null;
      this.state.status = 'auth_expired';
      this.state.lastError = err.message;
    } else if (err instanceof DriveNetworkError || !this.onlineProvider()) {
      this.state.status = 'offline';
      this.state.lastError = 'Offline — local edits are saved safely in this browser.';
    } else {
      this.state.lastError = err instanceof Error ? err.message : 'Google Drive operation failed.';
    }
    this.emit();
  }

  async pushLibrary(localLibrary, { expectedRevision = null } = {}) {
    const provider = this.ensureProvider();
    const clean = canonicalizeLibraryMedia(validateLibrary(localLibrary));
    const existingFiles = await provider.listOriginalFiles();
    const photoMediaMap = new Map();
    let originalsUploadedCount = 0;
    let originalsUploadedBytes = 0;
    let originalsSkippedCount = 0;

    for (const photo of clean.photos) {
      if (!photo.imageRef) continue;
      const mediaHash = await computeMediaHash(photo.imageRef);
      const uploaded = await provider.uploadOriginalPhoto(photo, { mediaHash, existingFiles });
      if (uploaded.skipped) {
        originalsSkippedCount++;
      } else {
        originalsUploadedCount++;
        originalsUploadedBytes += uploaded.byteSize || 0;
      }
      photoMediaMap.set(photo.id, uploaded);
    }

    const manifest = buildManifestFromLibrary(clean, {
      revision: Math.max(this.state.lastSyncedRevision + 1, (expectedRevision || 0) + 1),
      deviceId: this.deviceId,
      photoMediaMap,
    });
    const saved = await provider.saveManifest(manifest, { expectedRevision });
    const estimatedWholeArchiveBytes = byteLengthOf(JSON.stringify(clean));
    const totalUploadedBytes = originalsUploadedBytes + saved.manifestBytes;
    const metrics = {
      manifestBytes: saved.manifestBytes,
      originalsUploadedCount,
      originalsUploadedBytes,
      originalsSkippedCount,
      totalUploadedBytes,
      estimatedWholeArchiveBytes,
      bytesSavedVsSnapshot: Math.max(0, estimatedWholeArchiveBytes - totalUploadedBytes),
      revision: saved.revision,
    };

    this.state.lastSyncedRevision = saved.revision;
    this.state.lastSyncedAt = new Date().toISOString();
    this.state.lastMetrics = metrics;
    this.state.lastError = '';
    this.state.pendingConflicts = [];
    this.state.baseSnapshot = stripBaseSnapshot(clean);
    this.state.conflictRemoteSnapshot = null;
    this.state.status = 'connected';
    await this.persistState();
    this.emit();
    return { metrics, revision: saved.revision };
  }

  async backupNow(localLibrary) {
    if (!this.onlineProvider()) {
      const err = new DriveNetworkError();
      this.handleError(err);
      throw err;
    }
    this.state.status = 'backing_up';
    this.state.lastError = '';
    this.emit();
    try {
      const { metrics, revision } = await this.pushLibrary(localLibrary, { expectedRevision: null });
      return { status: 'backed_up', revision, metrics };
    } catch (err) {
      this.handleError(err);
      throw err;
    }
  }

  async restoreNow(localLibrary) {
    if (!this.onlineProvider()) {
      const err = new DriveNetworkError();
      this.handleError(err);
      throw err;
    }
    this.state.status = 'restoring';
    this.state.lastError = '';
    this.emit();
    try {
      const provider = this.ensureProvider();
      const localPhotosById = new Map((localLibrary?.photos || []).map(p => [p.id, p]));
      const manifestEntry = await provider.loadManifest();
      const remoteLibrary = await provider.loadLibrary({ localPhotosById });
      const remoteRevision = manifestEntry?.manifest?.revision ?? this.state.lastSyncedRevision;
      const merged = mergeLibraries(localLibrary, remoteLibrary, this.state.baseSnapshot);

      this.state.lastSyncedRevision = remoteRevision;
      if (merged.conflicts.length) {
        this.state.pendingConflicts = merged.conflicts;
        this.state.conflictRemoteSnapshot = stripBaseSnapshot(remoteLibrary);
        this.state.status = 'conflict';
        this.state.lastError = `${merged.conflicts.length} concurrent edit conflict${merged.conflicts.length === 1 ? '' : 's'} need review before syncing.`;
      } else {
        this.state.pendingConflicts = [];
        this.state.baseSnapshot = stripBaseSnapshot(merged.library);
        this.state.conflictRemoteSnapshot = null;
        this.state.lastSyncedAt = new Date().toISOString();
        this.state.status = 'connected';
        this.state.lastError = '';
      }
      await this.persistState();
      this.emit();
      return {
        status: merged.conflicts.length ? 'conflict' : 'restored',
        library: merged.library,
        conflicts: merged.conflicts,
        stats: merged.stats,
        revision: remoteRevision,
      };
    } catch (err) {
      this.handleError(err);
      throw err;
    }
  }

  async syncNow(localLibrary, { trigger = 'manual' } = {}) {
    if (trigger === 'auto') {
      if (!this.state.connected || !this.state.autoSync) {
        return { status: 'skipped', skippedReason: 'auto_sync_off', library: localLibrary };
      }
      const metered = isMeteredConnection(this.connectionProvider?.());
      if (metered.metered && !this.state.allowCellularAutoSync) {
        return { status: 'skipped', skippedReason: 'metered_connection', metered, library: localLibrary };
      }
    }
    if (this.state.pendingConflicts.length) {
      this.state.status = 'conflict';
      this.state.lastError = 'Resolve pending Drive conflicts before syncing.';
      this.emit();
      return { status: 'conflict', conflicts: structuredClone(this.state.pendingConflicts), library: localLibrary };
    }
    if (!this.onlineProvider()) {
      const err = new DriveNetworkError();
      this.handleError(err);
      if (trigger === 'auto') return { status: 'offline', library: localLibrary };
      throw err;
    }

    this.state.status = 'syncing';
    this.state.lastError = '';
    this.emit();
    try {
      const provider = this.ensureProvider();
      let workingLocal = localLibrary;

      for (let attempt = 0; attempt < 2; attempt++) {
        const localPhotosById = new Map((workingLocal?.photos || []).map(p => [p.id, p]));
        const manifestEntry = await provider.loadManifest();
        const remoteRevision = manifestEntry?.manifest?.revision ?? 0;

        let merged = { library: workingLocal, conflicts: [], stats: { addedPhotos: 0, addedDetections: 0, updatedDetections: 0, mergedCleanly: 0 } };
        if (manifestEntry?.manifest) {
          const remoteLibrary = await provider.loadLibrary({ localPhotosById });
          merged = mergeLibraries(workingLocal, remoteLibrary, this.state.baseSnapshot);
          if (merged.conflicts.length) {
            this.state.lastSyncedRevision = remoteRevision;
            this.state.pendingConflicts = merged.conflicts;
            this.state.conflictRemoteSnapshot = stripBaseSnapshot(remoteLibrary);
            this.state.status = 'conflict';
            this.state.lastError = `${merged.conflicts.length} concurrent edit conflict${merged.conflicts.length === 1 ? '' : 's'} detected. Choose Keep local, Use Drive, or Keep both.`;
            await this.persistState();
            this.emit();
            return { status: 'conflict', library: merged.library, conflicts: merged.conflicts, stats: merged.stats };
          }
        }

        workingLocal = merged.library;
        try {
          const { metrics, revision } = await this.pushLibrary(workingLocal, { expectedRevision: manifestEntry ? remoteRevision : null });
          return { status: 'synced', library: workingLocal, metrics, revision, stats: merged.stats };
        } catch (err) {
          if (err instanceof DriveConflictError && attempt === 0) {
            continue;
          }
          throw err;
        }
      }
      throw new DriveConflictError('Could not finish sync due to repeated concurrent updates.');
    } catch (err) {
      this.handleError(err);
      if (trigger === 'auto') return { status: this.state.status, library: localLibrary };
      throw err;
    }
  }

  async resolveConflict(localLibrary, conflictId, choice) {
    const conflict = this.state.pendingConflicts.find(c => c.id === conflictId);
    if (!conflict) throw new Error(`Sync conflict not found: ${conflictId}`);
    const nextLibrary = resolveSyncConflict(localLibrary, conflict, choice);
    let fallbackRemoteBase = null;
    if (!this.state.conflictRemoteSnapshot) {
      const priorIds = new Set((localLibrary?.detections || []).map(d => d.id));
      const newIds = choice === 'keep-both'
        ? (nextLibrary.detections || []).map(d => d.id).filter(id => !priorIds.has(id))
        : [];
      const newIdSet = new Set(newIds);
      const base = structuredClone(this.state.baseSnapshot || stripBaseSnapshot(nextLibrary));
      if (newIdSet.size) {
        base.detections = (base.detections || []).filter(d => !newIdSet.has(d.id));
      }
      const idx = (base.detections || []).findIndex(d => d.id === conflict.entityId);
      if (idx !== -1 && conflict.remote) {
        base.detections[idx] = structuredClone(conflict.remote);
      } else if (conflict.remote) {
        base.detections = [...(base.detections || []), structuredClone(conflict.remote)];
      }
      fallbackRemoteBase = base;
    }
    this.state.pendingConflicts = this.state.pendingConflicts.filter(c => c.id !== conflictId);
    if (!this.state.pendingConflicts.length) {
      this.state.status = this.state.connected ? 'connected' : 'local_only';
      this.state.lastError = '';
      // Anchor the next 3-way merge base to the remote Drive snapshot at lastSyncedRevision
      // so Keep local / Keep both choices are treated as local changes to push, not overwritten.
      this.state.baseSnapshot = this.state.conflictRemoteSnapshot || fallbackRemoteBase;
      this.state.conflictRemoteSnapshot = null;
    } else if (!this.state.conflictRemoteSnapshot && fallbackRemoteBase) {
      this.state.baseSnapshot = fallbackRemoteBase;
    }
    await this.persistState();
    this.emit();
    return { library: nextLibrary, remainingConflicts: this.state.pendingConflicts.length };
  }

  async createDriveAlbum(localLibrary, { albumName, detectionIds, confirmed = false } = {}) {
    if (confirmed !== true) {
      throw new Error('Confirm album export before creating a Google Drive album.');
    }
    if (!this.state.connected) {
      throw new Error('Connect Google Drive before creating a Drive album.');
    }
    if (!this.onlineProvider()) {
      const err = new DriveNetworkError('Offline — reconnect to export a Google Drive album.');
      this.handleError(err);
      throw err;
    }
    try {
      const provider = this.ensureProvider();
      return await provider.exportDriveAlbum({ albumName, library: localLibrary, detectionIds });
    } catch (err) {
      this.handleError(err);
      throw err;
    }
  }
}

export { DRIVE_SCOPE, DriveAuthError, DriveConflictError, DriveNetworkError };
