# Read-Only Authenticated MCP Connector (`#11` Slice 2)

Cloud Catcher provides a strictly read-only, authenticated MCP contract (`src/mcp-contract.js`) and server connector (`server/mcp-auth.mjs`, `server/mcp-connector.mjs`, `scripts/mcp-server.mjs`) aligned with the approved **Conditional Go** architecture (`imanoliri/Cloud-Catcher#11` and `imanoliri/LifeOS#680`).

## Architecture & Invariants

- **Single canonical atlas:** Reads the existing `format: "cloud-catcher"` `library.json` (plus optional sibling `meta.json` discard markers) without writing, mirroring, or storing chat state.
- **Zero remote writes:** Only `GET` (authenticated discovery) and `POST` (MCP JSON-RPC 2.0) are allowed. `PUT`, `PATCH`, and `DELETE` return `405 read_only_connector`. All mutating or Drive tool calls are rejected before the atlas is opened. Manual confirmation inside Cloud Catcher remains the sole progress gate.
- **Static Netlify preserved:** Netlify continues serving static files only (`dist/src/mcp-contract.js` is pure browser/Node JS with zero `fetch` or Node built-ins). The authenticated HTTP connector runs only on a private operator host or LifeOS backend.
- **Explicit identity & scoped permissions:** Every request fails closed unless it proves both an explicit user identity (`userId`) and the `clouds:read` scope (via scoped bearer tokens with SHA-256 `timingSafeEqual`, OAuth 2.1/LifeOS introspection, or explicit owner-session delegation). Extra scopes (e.g. `clouds:write`, `admin`) are narrowed to `["clouds:read"]`. Query-string tokens are forbidden (`401 query_token_forbidden`).

## Strict Privacy Guarantees

Every response passes `assertNoSensitiveMarkers` before leaving the connector:

- Never exposes `imageRef`, `snippetRef`, `imageDataUrl`, Drive `accessToken`/`refreshToken`, `clientId`, `mediaFileId`, `mediaHash`, `folderId`, `webViewLink`, `driveUrl`, or public photo URLs.
- Redacts URLs, `data:` URLs, `/api/images/`, `/api/snippets/`, `/api/clouds/photos/`, `drive.google.com`, `Bearer` tokens, `ya29.`/`sk-`/`gh*` tokens, `gdrive-` IDs, and secret key-value pairs in free-text fields.
- Discarded photos (marked in sibling `meta.json`) are excluded from counts, summaries, and listings.
- Image transfer remains metadata-only by default (`photo_transfer: "opt_in_only"`, bounded future single-photo `<=768px` EXIF-stripped thumbnails).
- Safe logging hashes `userId` with SHA-256 and never logs bearer tokens or image bytes.

## Read-Only Tool Contract (Exact 4 Tools)

All tools declare `scope: "clouds:read"` and `annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }`:

| Tool | Inputs | Behavior |
| --- | --- | --- |
| `clouds.atlas_summary` | `{ location? }` | Level-1 confirmed progress, missing genera, status counts, location breakdown, and SHA-256 atlas `revision`. |
| `clouds.list_needs_review` | `{ location?, genus?, limit? }` | `proposed` detections only with normalized `0..1` bounding rects (`polygon` converted to rect) and cleaned alternatives (`limit` clamped to `1..100`, default `25`). |
| `clouds.query_collection` | `{ location?, genus?, status?, limit? }` | Allowlisted metadata-only detection query (`limit` clamped to `1..100`, default `50`). |
| `clouds.prepare_proposed_catch` | `{ session?, defaults?, catches }` / `{ batch }` / `{ detections }` / `{ cloudTypeId, ... }` | Pure validator returning an importable `window.cloudCatcher.importCloudPhotos()` batch (`written: false`, **always forces `status: "proposed"`**, rejects media/URL fields, clamps coordinates, strips control chars, rejects rects `< 0.01`). |

## Local / Private Host Usage

```bash
node scripts/mcp-server.mjs \
  --port=4175 \
  --atlas-file=/path/to/library.json \
  --token="$MCP_SCOPED_TOKEN" \
  --user="owner@example.test" \
  --scopes=clouds:read
```

Endpoint: `POST /api/lifeos/cloud-mcp` with `Authorization: Bearer <token>` and standard MCP JSON-RPC 2.0 (`initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`).

`GET /api/lifeos/cloud-mcp` (authenticated with `clouds:read`) returns server discovery metadata, narrowed caller identity, privacy contract, and the 4 read-only tool definitions.
