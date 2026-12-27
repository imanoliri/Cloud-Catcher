# AI-assisted ingestion

The MVP deliberately exposes no public remote AI endpoint, OpenAPI service or MCP server. Those designs created a second hosted atlas, public write access and avoidable image bandwidth.

AI assistance remains possible through the local page:

1. From **Data** or **Atlas**, tap **Export AI Summary JSON** (or **Copy AI Summary JSON**) to get a metadata-only summary (`format: "cloud-catcher-ai-summary"`) containing Level 1 confirmed progress, missing genera, status counts, and `Needs Review` normalized `0..1` rects with zero `imageRef`, Drive tokens, or photo URLs.
2. Optionally inspect user-provided photos with permission, keeping photo ingestion/vision completely independent of ChatGPT.
3. Paste or upload a proposal JSON batch in **Data → AI Local Handoff**, or call `window.cloudCatcher.importProposals(...)` (which validates schema/bounds/control characters, **always forces `status: "proposed"`**, and delegates to `window.cloudCatcher.importCloudPhotos(...)`).
4. Confirm or reject proposals manually inside **Atlas → Needs Review** — manual confirmation remains the sole progress gate.
5. Use `updateDetection` for corrections instead of duplicating records.

For direct local batch ingestion with reliable human review, `window.cloudCatcher.importCloudPhotos(...)` remains available. Originals must not be uploaded to Cloud Catcher's Netlify site.

A future remote connector should target the user's chosen private provider, such as Google Drive, and still represent the same logical atlas. It requires authentication, explicit consent, quotas and conflict resolution before remote writes are enabled.

## Slice 2: Read-Only Authenticated MCP Connector

For authenticated private-host queries over the same canonical atlas, see [`docs/MCP_CONNECTOR.md`](MCP_CONNECTOR.md). The connector exposes exactly four `clouds:read`-scoped, read-only tools (`clouds.atlas_summary`, `clouds.list_needs_review`, `clouds.query_collection`, and `clouds.prepare_proposed_catch`) with explicit user identity, strict privacy redaction (zero Drive credentials or public photo URLs), and zero remote write tools. Manual confirmation inside Cloud Catcher remains the sole progress gate.
