# Google Drive storage

`GoogleDriveStorageProvider` (`src/storage.js`) and `DriveSyncController` (`src/drive-sync.js`) provide optional private backup and conflict-safe two-device synchronization for the **same logical atlas** stored locally in IndexedDB (`BrowserStorageProvider`).

## Ownership & architecture

- **Local-only by default:** No Drive requests run unless the user explicitly connects.
- **Least privilege:** Uses `https://www.googleapis.com/auth/drive.file` scope with one private visible folder (`Cloud Catcher Atlas`, or an explicit user-provided folder ID). OAuth tokens live in memory only and are never written to IndexedDB, `localStorage`, or Git.
- **Manifest + immutable originals:** Instead of re-uploading a whole photo archive JSON on every edit, original photos upload **once** as immutable files (`cloud-catcher-photo-<id>.<ext>` tagged with `appProperties.cloudCatcherKind=original` and SHA-256 `cloudCatcherMediaHash`), while metadata/detections sync in a tiny `cloud-catcher-manifest.json` with optimistic revision checks. Legacy `cloud-catcher-library.json` snapshots remain supported for fallback reads and explicit `saveSnapshot()`.
- **Conflict-safe 3-way merge:** Unions sessions, photos, detections, and albums by stable UUID (zero duplicate originals). Disjoint edits merge cleanly; concurrent edits on the same detection ID **never silently overwrite** — local edits stay safe and the Data screen presents **Keep local**, **Use Drive**, and **Keep both**.
- **Metered-connection guard:** Auto-sync defaults to **OFF** and automatically pauses on cellular / `saveData` connections. Explicit manual backup/restore/sync remain user-controlled.
- **Recovery & disconnection:** Revoked consent (`401`/`403`) or lost network transitions cleanly to `Reconnect required` / `Offline — local edits safe` without touching IndexedDB. Disconnecting Drive removes only the sync binding; local catches remain intact. JSON export/import remains available without OAuth.
- **LifeOS coexistence:** When served via LifeOS (`/cloud-catcher/` or `?storage=lifeos`), `LifeOsStorageProvider` remains the single sync target so there are never two competing clouds.

- **Single canonical Drive-backed atlas:** One private Drive-backed atlas is supported per connected folder.
- **Explicit confirmable album export (`Create Drive album`):** Users may optionally export a user-named selection of **confirmed** catches into a subfolder under the connected Atlas folder. Each unique original photo is copied once (`appProperties.cloudCatcherKind=album-original`) alongside a derived `cloud-catcher-album.json` (`format: "cloud-catcher-drive-album"`, `schemaVersion: "1"`, `canonicalFolderId`, normalized `0..1` crop coordinates, labels, confidence, and notes). Zero background account-wide photo scans, zero public links, and editing/deleting an exported album folder never modifies the canonical atlas.

## Programmatic API

```js
const provider = new GoogleDriveStorageProvider({ accessToken, folderId });
const loaded = await provider.loadLibrary({ localPhotosById });
const saved = await provider.saveLibrary(loaded, { expectedRevision });
const album = await provider.exportDriveAlbum({ albumName: 'Spring Sky', library: loaded, detectionIds });
```

On the page, `window.cloudCatcher` exposes `getDriveStatus`, `connectDrive`, `backupToDrive`, `restoreFromDrive`, `syncDrive`, `resolveDriveConflict`, `setDriveAutoSync`, `createDriveAlbum`, and `disconnectDrive`.
