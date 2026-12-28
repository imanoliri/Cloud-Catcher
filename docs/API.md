# Browser API & Storage Providers

When deployed standalone on Netlify, Cloud Catcher stores all library data locally in IndexedDB (`BrowserStorageProvider`). When opened from a LifeOS tailnet host at `/cloud-catcher/` (or `?storage=lifeos`), `LifeOsStorageProvider` in `src/storage.js` connects transparently to the same operator's private `/api/clouds/library` endpoint using the canonical `"format": "cloud-catcher"` schema.

The programmatic in-page interface remains `window.cloudCatcher`:

## Operations

- `getLibrary()` returns a structured clone of the complete library.
- `getCloudTypes()` returns the Level 1 taxonomy.
- `getProgress(location?)` returns confirmed Level 1 progress.
- `getStorageMode()` returns `'lifeos'` or `'browser'`.
- `configureVision({endpoint})` overrides the owner-only LifeOS vision fallback endpoint (default `/api/lifeos/cloud-suggestions`; the legacy `/.netlify/functions/suggest-clouds` route is retired with HTTP `410` and no API keys ever live in browser code).
- `getLifeOsVisionStatus()` checks owner authorization and returns configured provider, model, separate-billing notice, and persistent budget metadata via `GET /api/lifeos/cloud-suggestions` with zero billable calls.
- `classifyCropOffline(region | {imageDataUrl, region, orientation})` classifies a selected normalized crop locally in a Web Worker with zero network calls (`suggested`, `uncertain` / `unknown`, or `no_cloud`).
- `findCloudsOffline(arg?)` proposes multiple distinct normalized cloud regions locally in one photo and classifies each independently with zero uploads.
- `getDriveStatus()`, `connectDrive(opts)`, `backupToDrive()`, `restoreFromDrive()`, `syncDrive(opts)`, `resolveDriveConflict(conflictId, choice)`, `setDriveAutoSync(enabled)`, `createDriveAlbum({albumName, detectionIds, confirmed})`, and `disconnectDrive()` manage optional private Google Drive folder backup/sync and confirmable album export in standalone browser mode (see [`docs/GOOGLE_DRIVE.md`](GOOGLE_DRIVE.md)).
- `addPhoto(data)` and `updatePhoto(id, patch)` create or edit photo metadata.
- `addDetection(data)` and `updateDetection(id, patch)` create, redraw region, confirm, reject, or annotate detections (supporting optional `explanation` and `alternatives[]`).
- `openInCatchForEdit(photoId, detectionId)` opens a stored photo in Catch with an existing region selected for visual redraw/refinement.
- `exportAiSummary(options?)` returns a pure metadata-only AI summary JSON object (`format: "cloud-catcher-ai-summary"`): Level 1 confirmed progress, missing genera, status counts, location progress, and `Needs Review` entries with normalized `0..1` rects. Never includes `imageRef`, `snippetRef`, Drive IDs/tokens, or photo URLs.
- `importProposals(payload)` validates a proposal JSON string or object (schema, taxonomy IDs, finite/clamped `0..1` regions, control-character stripping, no external URLs or `/api/` media references), **always forces `status: "proposed"`** even if input says `"confirmed"`, and imports through `window.cloudCatcher.importCloudPhotos()`.

### `importCloudPhotos(batch)`

```js
await window.cloudCatcher.importCloudPhotos({
  session: {name: 'San Sebastián sky', location: 'San Sebastián'},
  defaults: {location: 'San Sebastián', source: 'ai'},
  catches: [{
    file: imageFile,
    originalName: imageFile.name,
    detections: [{
      cloudTypeId: 'cumulus',
      confidence: 0.95,
      status: 'confirmed',
      explanation: 'Puffy flat-based heaps.',
      alternatives: ['stratocumulus'],
      region: {type: 'rect', x: 0.1, y: 0.1, width: 0.6, height: 0.4}
    }]
  }]
});
```

Each catch may supply `file`, `imageDataUrl`, or `imageRef`. Regions are normalized `0..1` coordinates; crop images are rendered locally from originals and are not stored twice.

## Library ownership

The portable library contains `format: "cloud-catcher"`, sessions, photos, detections and albums. Export produces a self-contained JSON archive (embedding data URLs when exported from LifeOS via `?embed_images=1`).

## Read-only MCP connector (`#11` Slice 2)

For private-host MCP integration with explicit user identity and `clouds:read` scope (zero remote writes, zero Drive credentials, zero public photo URLs), see [`docs/MCP_CONNECTOR.md`](MCP_CONNECTOR.md). The shared pure contract lives in `src/mcp-contract.js` and is executed by `server/mcp-connector.mjs` / `server/mcp-auth.mjs` at `POST /api/lifeos/cloud-mcp` (and authenticated discovery `GET /api/lifeos/cloud-mcp`).
