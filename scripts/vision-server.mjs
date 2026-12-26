import http from 'node:http';
import os from 'node:os';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LEGACY_VISION_ENDPOINT,
  LIFEOS_VISION_ENDPOINT,
  createLifeOsVisionHandler,
  handleLegacyVisionRoute,
} from '../server/vision-adapter.mjs';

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
      skySummary: 'Mock LifeOS fallback: detached puffy cumulus above a pale horizon.',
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

function getArgValue(args, prefix) {
  const match = args.find(a => a.startsWith(prefix));
  return match ? match.slice(prefix.length) : '';
}

const args = process.argv.slice(2);
const useMock = args.includes('--mock');
const mockOwnerSession = args.includes('--mock-owner-session');
const port = Number(getArgValue(args, '--port=') || process.env.PORT || 4174);
const ownerLogin = getArgValue(args, '--owner=') || process.env.LIFEOS_OWNER_LOGIN || 'owner@lifeos.local';
const budgetFilePath = getArgValue(args, '--budget-file=')
  || process.env.VISION_BUDGET_FILE
  || path.join(os.tmpdir(), 'cloud-catcher-vision-budget.json');
const maxDailySpendUsd = getArgValue(args, '--max-daily-usd=')
  ? Number(getArgValue(args, '--max-daily-usd='))
  : undefined;
const maxRequestsPerHour = getArgValue(args, '--max-hourly=')
  ? Number(getArgValue(args, '--max-hourly='))
  : undefined;

const handlerOptions = {
  budgetFilePath,
  ...(maxDailySpendUsd !== undefined ? { maxDailySpendUsd } : {}),
  ...(maxRequestsPerHour !== undefined ? { maxRequestsPerHour } : {}),
};

if (useMock) {
  handlerOptions.apiKey = 'mock-local-twin-key';
  handlerOptions.fetchImpl = createMockOpenAIFetch();
  handlerOptions.verifyOwner = async (req) => {
    const login = String(req.headers.get('tailscale-user-login') || '').trim().toLowerCase();
    if (login) {
      if (login === ownerLogin.toLowerCase()) {
        return { ok: true, ownerId: login, authMode: 'lifeos_tailnet' };
      }
      return { ok: false, status: 403, code: 'owner_only', message: 'Only the LifeOS owner can use Ask LifeOS suggestions.' };
    }
    if (mockOwnerSession) {
      return { ok: true, ownerId: ownerLogin.toLowerCase(), authMode: 'lifeos_session' };
    }
    return { ok: false, status: 401, code: 'owner_auth_required', message: 'Sign in to LifeOS as the owner to ask for cloud suggestions.' };
  };
}

const visionHandler = createLifeOsVisionHandler(handlerOptions);

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    if (url.pathname === LEGACY_VISION_ENDPOINT) {
      const legacyRes = handleLegacyVisionRoute();
      res.writeHead(legacyRes.status, Object.fromEntries(legacyRes.headers.entries()));
      res.end(Buffer.from(await legacyRes.arrayBuffer()));
      return;
    }

    if (url.pathname === LIFEOS_VISION_ENDPOINT) {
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
  console.log(`Cloud Catcher LifeOS vision server listening at http://127.0.0.1:${port} (mock=${useMock}, mockOwnerSession=${mockOwnerSession}, budgetFile=${budgetFilePath})`);
});
