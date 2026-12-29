# Testing and pre-merge verification

## Commands

```bash
npm test
npx playwright install chromium
npm run test:smoke
npm run test:all
```

Playwright starts the freshly built static `dist` site with a Pixel 7 profile. Random quiz selection is fixed and remote reference images are replaced with deterministic fixtures.

## Covered paths

1. Learn and Quiz navigation, mobile layout, collapsed reference guide, tooltips and non-shifting feedback.
2. Catch camera-first capture, EXIF timestamp/GPS extraction (`src/exif.js`), gesture selection, saved region overlays, in-place region redraw, and multi-cloud photo persistence.
3. Proposal review UI (`Needs Review` Confirm / Alternatives / Edit / Redraw / Reject), Atlas filtering, and Observation Detail modal (`Crop` / `Full photo & regions` / siblings).
4. `window.cloudCatcher.importCloudPhotos` batch ingestion and `LifeOsStorageProvider` (`/api/clouds/library`) connectivity.
5. Owner-only LifeOS vision fallback (`#10`, `#18`): legacy `/.netlify/functions/suggest-clouds` retirement (`410` + removed Netlify Function), fail-closed server-side owner authorization (`401`/`403`/`503`), atomic persistent spending budget & retry dedupe across concurrent requests/instances/restarts, explicit provider + separate-billing disclosure before opt-in, EXIF orientation parsing + JPEG metadata stripping, editable draft proposals with zero Atlas/Drive writes until manual confirmation (`unknown` blocked until a valid genus/alternative is picked), 20-fixture benchmark (`node scripts/run-vision-benchmark.mjs`), and Catch E2E across mobile (`Pixel 7`) and desktop (`1280×800`).
6. Optional Google Drive folder sync (`F12`): provider parity, folder-ID validation, deterministic folder selection, manifest + immutable original byte savings, restore idempotence with `mediaMimeType` fallback for `application/octet-stream`, two-profile concurrent edits + conflict resolution (`local`/`remote`/`keep-both`) preserving resolved edits across subsequent syncs, OAuth popup `error_callback` handling and consent reconnect, offline & `401` revoked-consent recovery, metered auto-sync guard, and disconnect safety.
7. IndexedDB persistence and legacy `localStorage` migration.
8. Data storage-footprint visibility, native share / download export, and legacy reference rejection.
9. AI Local Handoff (`#11` Slice 1): metadata-only AI summary export (zero `imageRef`/tokens/URLs, normalized `0..1` rects, Drive/IndexedDB compatibility), strict proposal import validation (forced `status: "proposed"`, coordinate clamping, control-char stripping, invalid payload rejection), and mobile (`Pixel 7`) + desktop (`1280×800`) Data/Atlas UI handoff.
10. Read-only authenticated MCP connector (`#11` Slice 2, `tests/mcp-connector.test.js`): fail-closed auth & `clouds:read` scope narrowing, query-token/CSRF rejection, HTTP verb & write-tool blocking with byte-for-byte atlas immutability, symlink rejection, adversarial privacy redaction + discarded photo filtering, query filtering/clamping, `prepare_proposed_catch` forced `proposed` & media-field rejection, and static/read-only repository guards.
11. Offline selected-crop classifier (`#17`), multi-cloud proposer + interactive move/resize (`#19`), and Drive album export (`#16`): `tests/offline-classifier.test.js`, `node scripts/run-offline-classifier-benchmark.mjs`, `node scripts/verify-live-workflow.mjs`, and mobile + desktop Playwright E2E covering zero network calls, explicit `No cloud` / `Not sure` fallbacks, box move/resize handles, batch confirm storing one original photo, and confirmable **Create Drive album** export.

Node repository guards verify that the static build contains every browser asset and that deployment configuration remains 100% static with no Netlify Functions, Blobs, or unauthenticated remote writes.
