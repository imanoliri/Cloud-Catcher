import http from 'node:http';
import path from 'node:path';
import { MCP_ENDPOINT } from '../src/mcp-contract.js';
import { createCloudMcpHandler } from '../server/mcp-connector.mjs';

function getArgValue(args, prefix) {
  const match = args.find(arg => arg.startsWith(prefix));
  return match ? match.slice(prefix.length) : '';
}

const args = process.argv.slice(2);
const port = Number(getArgValue(args, '--port=') || process.env.PORT || 4175);
const atlasFile = getArgValue(args, '--atlas-file=') || process.env.CLOUD_CATCHER_ATLAS_FILE || '';
const token = getArgValue(args, '--token=') || process.env.MCP_SCOPED_TOKEN || '';
const userId = getArgValue(args, '--user=') || process.env.MCP_SCOPED_USER || 'owner@example.test';
const rawScopes = getArgValue(args, '--scopes=') || process.env.MCP_SCOPED_SCOPES || 'clouds:read';
const allowEmptyIfMissing = args.includes('--allow-empty');

const scopes = rawScopes.split(/[\s,]+/).map(item => item.trim()).filter(Boolean);
const scopedTokens = token
  ? [{ token, userId, scopes }]
  : undefined;

const handler = createCloudMcpHandler({
  ...(atlasFile ? { libraryPath: path.resolve(atlasFile), allowEmptyIfMissing } : {}),
  ...(scopedTokens ? { scopedTokens } : {}),
});

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    if (url.pathname !== MCP_ENDPOINT) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'not_found', message: `Use ${MCP_ENDPOINT}.` }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const webReq = new Request(url.toString(), {
      method: req.method || 'GET',
      headers: req.headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
    });
    const webRes = await handler(webReq);
    res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
    res.end(Buffer.from(await webRes.arrayBuffer()));
  } catch (_) {
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'server_error', message: 'Internal server error.' }));
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(
    `Cloud Catcher read-only MCP server listening at http://127.0.0.1:${port}${MCP_ENDPOINT} `
    + `(atlasConfigured=${Boolean(atlasFile)}, tokenConfigured=${Boolean(token)}, allowEmpty=${allowEmptyIfMissing})`,
  );
});
