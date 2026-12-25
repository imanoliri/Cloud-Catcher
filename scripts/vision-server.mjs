import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVisionHandler } from '../server/vision-adapter.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = path.resolve(__dirname, '../dist');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

function createMockOpenAIFetch() {
  return async () => new Response(JSON.stringify({
    output_text: JSON.stringify({
      skySummary: 'Mock vision pilot: detached puffy cumulus above a pale horizon.',
      hasClouds: true,
      suggestions: [
        {
          cloudTypeId: 'cumulus',
          confidence: 0.87,
          region: { type: 'rect', x: 0.18, y: 0.16, width: 0.52, height: 0.38 },
          alternatives: ['stratocumulus', 'altocumulus'],
          rationale: 'Detached rounded heap with crisp edges and flat base.',
        },
      ],
    }),
    usage: { input_tokens: 765, output_tokens: 92 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

const args = process.argv.slice(2);
const useMock = args.includes('--mock');
const portArg = args.find(a => a.startsWith('--port='));
const port = Number(portArg ? portArg.split('=')[1] : process.env.PORT || 4174);

const visionHandler = createVisionHandler(
  useMock ? { apiKey: 'mock-local-twin-key', fetchImpl: createMockOpenAIFetch() } : {},
);

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    if (url.pathname === '/.netlify/functions/suggest-clouds') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const webReq = new Request(url.toString(), {
        method: req.method || 'GET',
        headers: req.headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
      });
      const webRes = await visionHandler(webReq);
      res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
      const buf = Buffer.from(await webRes.arrayBuffer());
      res.end(buf);
      return;
    }

    const relPath = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const target = path.resolve(DIST_DIR, relPath);
    if (!target.startsWith(DIST_DIR + path.sep) && target !== DIST_DIR) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const info = await stat(target).catch(() => null);
    if (!info || !info.isFile()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(await readFile(target));
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'server_error', message: err instanceof Error ? err.message : 'Internal error' }));
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`Cloud Catcher vision server listening at http://127.0.0.1:${port} (mock=${useMock})`);
});
