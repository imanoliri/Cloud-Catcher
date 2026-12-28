# Architecture

Cloud Catcher is an offline-first static web application with one private browser-local atlas and a portable domain model.

## Invariants

1. Domain logic is independent of rendering and persistence.
2. The taxonomy is data-driven and uses stable IDs.
3. One photo may own many normalized cloud detections.
4. Only confirmed detections count toward collection progress.
5. Human UI and browser automation mutate the same library.
6. The MVP never uploads personal photos or atlas records to Cloud Catcher's hosting.
7. Exported JSON is the portable user-owned data contract.

## Layers

```text
Human UI        Browser/AI automation
    \                 /
     Browser application
              |
        Domain model
              |
 BrowserStorageProvider (IndexedDB)
              |
       Export / import JSON
```

Netlify serves the static application only. There are no deployed Functions, Blob-backed records, image endpoints, REST mutations or MCP server in the MVP. The legacy `/.netlify/functions/suggest-clouds` endpoint has been retired. For zero-upload on-device assistance (`#17`, `#19`), `src/offline-model.js`, `src/offline-classifier-core.js`, `src/region-proposer.js`, `src/offline-classifier-worker.js`, and `src/offline-classifier.js` run a compact quantized local classifier and multi-cloud region proposer inside a cached Web Worker with explicit **No cloud** and **Not sure** fallbacks. Optional cloud vision suggestions (`#18`, reusing the `#10` proposal contract) route strictly through an explicit, owner-only LifeOS action (`/api/lifeos/cloud-suggestions`) with fail-closed server-side owner verification, separate-billing disclosure before opt-in, an atomic persistent budget/rate-limit store (`server/vision-budget-store.mjs`), and editable proposals that never write to the Atlas or Drive until confirmed manually. For private-host AI queries over the same canonical atlas (`#11` Slice 2), `src/mcp-contract.js`, `server/mcp-auth.mjs`, and `server/mcp-connector.mjs` implement a strictly read-only, `clouds:read`-scoped MCP contract (zero remote writes, zero Drive credentials, zero public photo URLs; see [`docs/MCP_CONNECTOR.md`](docs/MCP_CONNECTOR.md)). Manual Catch and Atlas remain public, offline-first, and free.

## Domain and persistence

The domain contains hierarchical cloud types, optional sessions, photos, normalized cloud detections, albums and derived collection progress. `BrowserStorageProvider` stores the complete library in IndexedDB. IndexedDB is used instead of `localStorage` because real image data quickly exceeds small string-storage quotas.

On first load, a legacy `cloud-catcher-library` localStorage value is validated, saved into IndexedDB and removed. The library contains data-URL originals plus normalized crop regions, making export/import self-contained without duplicating image bytes. A stored snippet is retained only as a legacy fallback when its original is unavailable. Browser quotas still vary, so the Data screen warns users to export backups. No automatic cross-device synchronization exists.

`GoogleDriveStorageProvider` (`src/storage.js`) and `DriveSyncController` (`src/drive-sync.js`) implement optional private Drive-folder backup and conflict-safe two-device sync using a lightweight manifest plus immutable one-file-per-original storage (preserving one logical atlas, offline durability, explicit conflict resolution, and non-destructive disconnect). When running under LifeOS (`/cloud-catcher/`), `LifeOsStorageProvider` remains the single sync master.

## Local automation API

`window.cloudCatcher` is the supported integration boundary. `importCloudPhotos` accepts optional session/default metadata and multiple photos/detections and persists once. Crops are rendered locally from each original and detection region. Smaller mutation operations support corrections and incremental classification.

An agent must operate through an authorized browser session or produce a Cloud Catcher JSON archive for explicit import. There is intentionally no public remote write endpoint.

Backup transfer uses browser capabilities rather than a Drive API integration: supported mobile browsers open the native share sheet for exports, and imports use the native file picker. Google Drive may appear there as an installed/system provider, but Cloud Catcher receives no account-level Drive access. Unsupported share environments fall back to a download.

## Images and deployment

Regions use normalized `0..1` rectangles or polygons. Crops are derived locally at render time, and the original is stored once regardless of detection count.

The navigation order is **Learn → Quiz → Catch → Atlas → Data**. `app.js` owns navigation and Learn/Quiz rendering; enhancement modules augment the DOM.

`npm run build` copies referenced browser assets to `dist`. Netlify deploys only that static directory. Deterministic Node and mobile Playwright tests verify domain behavior, local persistence and the absence of server persistence configuration.
