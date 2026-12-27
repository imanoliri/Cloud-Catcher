import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  CLOUDS_READ_SCOPE,
  MCP_ENDPOINT,
  MCP_PROTOCOL_VERSION,
  McpContractError,
  PRIVACY_CONTRACT,
  READ_ONLY_MCP_TOOLS,
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  executeReadOnlyMcpTool,
  isReadOnlyTool,
} from '../src/mcp-contract.js';
import { createMcpAuthorizer } from './mcp-auth.mjs';

const SERVER_INFO = Object.freeze({
  name: 'cloud-catcher-atlas-readonly-mcp',
  version: '0.2.0',
});

const DEFAULT_MAX_BODY_BYTES = 262_144;

function jsonResponse(status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  });
}

function rpcSuccess(id, result) {
  return jsonResponse(200, {
    jsonrpc: '2.0',
    id,
    result,
  });
}

function rpcError(id, code, message, status = 200) {
  return jsonResponse(status, {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message },
  });
}

function hashUserId(userId) {
  return createHash('sha256').update(String(userId || ''), 'utf8').digest('hex').slice(0, 12);
}

function defaultLogger(entry) {
  console.log(JSON.stringify({ event: 'cloud_catcher_mcp', ...entry }));
}

function emptyCanonicalAtlas() {
  const lib = {
    format: 'cloud-catcher',
    sessions: [],
    photos: [],
    detections: [],
    albums: [],
    createdAt: '',
    updatedAt: '',
  };
  const revision = createHash('sha256').update(JSON.stringify(lib), 'utf8').digest('hex').slice(0, 16);
  return { library: lib, discardedPhotoIds: new Set(), revision };
}

/**
 * Strictly read-only loader for the single canonical Cloud Catcher library.json.
 * Rejects symlinks and never writes or mutates files on disk.
 */
export function createFileAtlasLoader(libraryPath, { allowEmptyIfMissing = false } = {}) {
  const resolvedPath = path.resolve(String(libraryPath || ''));
  const metaPath = path.join(path.dirname(resolvedPath), 'meta.json');

  return async function loadAtlas() {
    let info;
    try {
      info = await lstat(resolvedPath);
    } catch (err) {
      if (allowEmptyIfMissing && err?.code === 'ENOENT') {
        return emptyCanonicalAtlas();
      }
      throw new McpContractError('atlas_unavailable', 'Canonical Cloud Catcher atlas file is unavailable.', 503);
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new McpContractError('atlas_unavailable', 'Canonical Cloud Catcher atlas path must be a regular file.', 503);
    }

    const rawBytes = await readFile(resolvedPath);
    const revision = createHash('sha256').update(rawBytes).digest('hex').slice(0, 16);
    let parsed;
    try {
      parsed = JSON.parse(rawBytes.toString('utf8'));
    } catch (_) {
      throw new McpContractError('invalid_atlas', 'Canonical Cloud Catcher atlas contains invalid JSON.', 500);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.format !== 'cloud-catcher') {
      throw new McpContractError('invalid_atlas', 'Canonical Cloud Catcher atlas must have format "cloud-catcher".', 500);
    }
    for (const key of ['sessions', 'photos', 'detections', 'albums']) {
      if (!Array.isArray(parsed[key])) {
        throw new McpContractError('invalid_atlas', `Canonical Cloud Catcher atlas field "${key}" must be an array.`, 500);
      }
    }

    const discardedPhotoIds = new Set();
    try {
      const metaInfo = await lstat(metaPath);
      if (!metaInfo.isSymbolicLink() && metaInfo.isFile()) {
        const meta = JSON.parse(await readFile(metaPath, 'utf8'));
        if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
          for (const [pid, rec] of Object.entries(meta)) {
            if (rec && typeof rec === 'object' && rec.discarded === true) {
              discardedPhotoIds.add(String(pid));
            }
          }
        }
      }
    } catch (_) {
      // Optional sibling meta.json is ignored when absent or malformed.
    }

    return { library: parsed, discardedPhotoIds, revision };
  };
}

/**
 * Authenticated, strictly read-only MCP HTTP handler over the canonical Cloud Catcher atlas.
 * Enforces explicit user identity + `clouds:read` scope, blocks all write HTTP methods & tools,
 * and enforces metadata-only privacy redaction on every response.
 */
export function createCloudMcpHandler(options = {}) {
  const verifyPrincipal = typeof options.authorizer === 'function'
    ? options.authorizer
    : createMcpAuthorizer(options);
  const loadAtlas = typeof options.loadAtlas === 'function'
    ? options.loadAtlas
    : (options.libraryPath
      ? createFileAtlasLoader(options.libraryPath, { allowEmptyIfMissing: Boolean(options.allowEmptyIfMissing) })
      : null);
  const maxBodyBytes = Number(options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
  const logger = options.logger ?? defaultLogger;
  const nowFn = options.nowFn ?? (() => Date.now());

  function safeLog(entry) {
    try {
      logger(entry);
    } catch (_) {
      // Never break responses due to logger failure.
    }
  }

  return async function handleMcpRequest(req) {
    const started = nowFn();
    const method = String(req?.method || 'GET').toUpperCase();

    if (method === 'PUT' || method === 'PATCH' || method === 'DELETE') {
      safeLog({ method, status: 405, error: 'read_only_connector', durationMs: nowFn() - started });
      return jsonResponse(405, {
        error: 'read_only_connector',
        message: 'Cloud Catcher MCP connector is strictly read-only.',
      }, { Allow: 'GET, POST' });
    }
    if (method !== 'GET' && method !== 'POST') {
      return jsonResponse(405, {
        error: 'method_not_allowed',
        message: 'Use GET for authenticated discovery or POST for MCP JSON-RPC requests.',
      }, { Allow: 'GET, POST' });
    }

    // ALWAYS authenticate and verify `clouds:read` scope BEFORE reading request body or loading atlas.
    const auth = await verifyPrincipal(req);
    if (!auth?.ok) {
      const status = auth?.status || 503;
      const headers = auth?.wwwAuthenticate ? { 'WWW-Authenticate': auth.wwwAuthenticate } : {};
      safeLog({ method, status, error: auth?.code || 'auth_check_unavailable', durationMs: nowFn() - started });
      return jsonResponse(status, {
        error: auth?.code || 'auth_check_unavailable',
        message: auth?.message || 'Authentication with scope "clouds:read" is required.',
      }, headers);
    }

    const userIdHash = hashUserId(auth.userId);

    if (method === 'GET') {
      safeLog({
        method: 'GET',
        status: 200,
        userIdHash,
        authMode: auth.authMode,
        scope: CLOUDS_READ_SCOPE,
        durationMs: nowFn() - started,
      });
      return jsonResponse(200, {
        endpoint: MCP_ENDPOINT,
        protocolVersion: MCP_PROTOCOL_VERSION,
        serverInfo: SERVER_INFO,
        readOnly: true,
        requiredScope: CLOUDS_READ_SCOPE,
        identity: {
          userId: auth.userId,
          authMode: auth.authMode,
          scopes: [CLOUDS_READ_SCOPE],
        },
        privacy: { ...PRIVACY_CONTRACT },
        tools: READ_ONLY_MCP_TOOLS,
      });
    }

    // Read body with size cap.
    let rawText;
    try {
      const buf = new Uint8Array(await req.arrayBuffer());
      if (buf.byteLength > maxBodyBytes) {
        safeLog({ method: 'POST', status: 413, userIdHash, authMode: auth.authMode, error: 'payload_too_large', durationMs: nowFn() - started });
        return jsonResponse(413, {
          error: 'payload_too_large',
          message: `MCP request exceeds ${maxBodyBytes} bytes.`,
        });
      }
      rawText = Buffer.from(buf).toString('utf8');
    } catch (_) {
      return rpcError(null, -32700, 'Parse error', 400);
    }

    let msg;
    try {
      msg = JSON.parse(rawText);
    } catch (_) {
      return rpcError(null, -32700, 'Invalid JSON', 400);
    }

    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return rpcError(null, -32600, 'Invalid Request: expected a single JSON-RPC 2.0 object.', 400);
    }

    const id = Object.prototype.hasOwnProperty.call(msg, 'id') ? msg.id : null;
    const rpcMethod = msg.method.trim();
    const params = msg.params ?? {};

    if (rpcMethod === 'notifications/initialized') {
      if (id !== null) return rpcSuccess(id, {});
      return new Response(null, {
        status: 202,
        headers: {
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    if (rpcMethod === 'ping') {
      return rpcSuccess(id, {});
    }

    if (rpcMethod === 'initialize') {
      const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion.trim() : '';
      const negotiated = SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : MCP_PROTOCOL_VERSION;
      safeLog({
        method: 'POST',
        rpcMethod,
        status: 200,
        userIdHash,
        authMode: auth.authMode,
        scope: CLOUDS_READ_SCOPE,
        durationMs: nowFn() - started,
      });
      return rpcSuccess(id, {
        protocolVersion: negotiated,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: SERVER_INFO,
        instructions: 'Strictly read-only Cloud Catcher atlas connector (scope: clouds:read). Remote writes are disabled; manual confirmation inside Cloud Catcher remains the sole progress gate.',
      });
    }

    if (rpcMethod === 'tools/list') {
      safeLog({
        method: 'POST',
        rpcMethod,
        status: 200,
        userIdHash,
        authMode: auth.authMode,
        scope: CLOUDS_READ_SCOPE,
        durationMs: nowFn() - started,
      });
      return rpcSuccess(id, { tools: READ_ONLY_MCP_TOOLS });
    }

    if (rpcMethod === 'tools/call') {
      if (!params || typeof params !== 'object' || Array.isArray(params) || typeof params.name !== 'string') {
        return rpcError(id, -32602, 'Invalid params: tools/call requires a tool name string.', 200);
      }
      const toolName = params.name.trim();
      const toolArgs = params.arguments ?? {};

      // Reject unknown or write tools BEFORE loading the canonical atlas.
      if (!isReadOnlyTool(toolName)) {
        try {
          executeReadOnlyMcpTool(toolName, toolArgs, {});
        } catch (err) {
          const isWrite = err instanceof McpContractError && err.code === 'write_not_allowed';
          safeLog({
            method: 'POST',
            rpcMethod,
            tool: toolName.slice(0, 64),
            status: isWrite ? 403 : 404,
            error: err?.code || 'unknown_tool',
            userIdHash,
            authMode: auth.authMode,
            scope: CLOUDS_READ_SCOPE,
            durationMs: nowFn() - started,
          });
          return rpcError(
            id,
            -32601,
            err instanceof McpContractError ? err.message : `Unknown tool "${toolName}".`,
            200,
          );
        }
      }

      try {
        let context = {};
        if (toolName !== 'clouds.prepare_proposed_catch') {
          if (!loadAtlas) {
            throw new McpContractError('atlas_unavailable', 'Canonical Cloud Catcher atlas loader is not configured.', 503);
          }
          context = await loadAtlas();
        }
        const structured = executeReadOnlyMcpTool(toolName, toolArgs, context);
        safeLog({
          method: 'POST',
          rpcMethod,
          tool: toolName,
          status: 200,
          userIdHash,
          authMode: auth.authMode,
          scope: CLOUDS_READ_SCOPE,
          durationMs: nowFn() - started,
        });
        return rpcSuccess(id, {
          content: [{ type: 'text', text: JSON.stringify(structured) }],
          structuredContent: structured,
          isError: false,
        });
      } catch (err) {
        if (err instanceof McpContractError) {
          const code = err.code === 'invalid_params'
            ? -32602
            : err.code === 'unknown_tool' || err.code === 'write_not_allowed'
              ? -32601
              : -32000;
          safeLog({
            method: 'POST',
            rpcMethod,
            tool: toolName,
            status: err.status || 400,
            error: err.code,
            userIdHash,
            authMode: auth.authMode,
            scope: CLOUDS_READ_SCOPE,
            durationMs: nowFn() - started,
          });
          return rpcError(id, code, err.message, 200);
        }
        safeLog({
          method: 'POST',
          rpcMethod,
          tool: toolName,
          status: 500,
          error: 'internal_error',
          userIdHash,
          authMode: auth.authMode,
          scope: CLOUDS_READ_SCOPE,
          durationMs: nowFn() - started,
        });
        return rpcError(id, -32603, 'Internal read-only MCP error.', 200);
      }
    }

    safeLog({
      method: 'POST',
      rpcMethod: rpcMethod.slice(0, 64),
      status: 404,
      error: 'method_not_found',
      userIdHash,
      authMode: auth.authMode,
      scope: CLOUDS_READ_SCOPE,
      durationMs: nowFn() - started,
    });
    return rpcError(id, -32601, `Method "${rpcMethod}" not found.`, 200);
  };
}
