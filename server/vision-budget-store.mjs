import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

export class BudgetStoreError extends Error {
  constructor(message = 'Budget verification is unavailable. Refusing billable request.', code = 'budget_check_unavailable', status = 503) {
    super(message);
    this.name = 'BudgetStoreError';
    this.code = code;
    this.status = status;
  }
}

const DEFAULT_LOCK_TIMEOUT_MS = 3_000;
const DEFAULT_STALE_LOCK_MS = 30_000;
const DEFAULT_MAX_CACHE_ENTRIES = 200;
const DEFAULT_IN_FLIGHT_TTL_MS = 60_000;
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function roundUsd(value) {
  return Math.round(Number(value || 0) * 1_000_000) / 1_000_000;
}

function utcDayKey(now) {
  return new Date(now).toISOString().slice(0, 10);
}

function createEmptyState(now) {
  return {
    version: 1,
    day: utcDayKey(now),
    dailySpendUsd: 0,
    hourlyRequestTimestamps: [],
    inFlight: {},
    completed: {},
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function assertNoImagePayload(value, context = 'budget state') {
  const serialized = JSON.stringify(value);
  if (typeof serialized !== 'string') {
    throw new BudgetStoreError(`Could not serialize ${context}.`);
  }
  if (/data:image\//i.test(serialized) || serialized.includes('"imageDataUrl"') || serialized.includes('"imageRef"')) {
    throw new BudgetStoreError(`Refusing to persist image data inside ${context}.`);
  }
  return serialized;
}

function validateState(raw) {
  if (!isPlainObject(raw)) {
    throw new BudgetStoreError('Persistent budget store is corrupt (expected object).');
  }
  if (raw.version !== 1) {
    throw new BudgetStoreError('Persistent budget store has an unsupported schema version.');
  }
  if (typeof raw.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.day)) {
    throw new BudgetStoreError('Persistent budget store has an invalid day field.');
  }
  if (typeof raw.dailySpendUsd !== 'number' || !Number.isFinite(raw.dailySpendUsd) || raw.dailySpendUsd < 0) {
    throw new BudgetStoreError('Persistent budget store has an invalid dailySpendUsd field.');
  }
  if (!Array.isArray(raw.hourlyRequestTimestamps) || raw.hourlyRequestTimestamps.some(ts => typeof ts !== 'number' || !Number.isFinite(ts))) {
    throw new BudgetStoreError('Persistent budget store has invalid hourlyRequestTimestamps.');
  }
  if (!isPlainObject(raw.inFlight) || !isPlainObject(raw.completed)) {
    throw new BudgetStoreError('Persistent budget store has invalid tracking maps.');
  }
  for (const [reqId, entry] of Object.entries(raw.inFlight)) {
    if (!isPlainObject(entry) || typeof entry.ts !== 'number' || !Number.isFinite(entry.ts)) {
      throw new BudgetStoreError(`Persistent budget store has invalid inFlight entry for ${reqId}.`);
    }
    if (typeof entry.reservedCostUsd !== 'number' || !Number.isFinite(entry.reservedCostUsd) || entry.reservedCostUsd < 0) {
      throw new BudgetStoreError(`Persistent budget store has invalid reservedCostUsd for ${reqId}.`);
    }
  }
  for (const [reqId, entry] of Object.entries(raw.completed)) {
    if (!isPlainObject(entry) || typeof entry.ts !== 'number' || !Number.isFinite(entry.ts) || !isPlainObject(entry.payload)) {
      throw new BudgetStoreError(`Persistent budget store has invalid completed entry for ${reqId}.`);
    }
  }
  return raw;
}

function pruneState(state, { now, cacheTtlMs = DEFAULT_CACHE_TTL_MS, inFlightTtlMs = DEFAULT_IN_FLIGHT_TTL_MS, maxCacheEntries = DEFAULT_MAX_CACHE_ENTRIES }) {
  const day = utcDayKey(now);
  if (state.day !== day) {
    state.day = day;
    state.dailySpendUsd = 0;
  }

  const hourCutoff = now - HOUR_MS;
  state.hourlyRequestTimestamps = state.hourlyRequestTimestamps.filter(ts => ts > hourCutoff);

  const inFlightCutoff = now - inFlightTtlMs;
  for (const [key, entry] of Object.entries(state.inFlight)) {
    if (entry.ts <= inFlightCutoff) {
      delete state.inFlight[key];
    }
  }

  const cacheCutoff = now - cacheTtlMs;
  for (const [key, entry] of Object.entries(state.completed)) {
    if (entry.ts <= cacheCutoff) {
      delete state.completed[key];
    }
  }

  const completedEntries = Object.entries(state.completed);
  if (completedEntries.length > maxCacheEntries) {
    completedEntries.sort((a, b) => a[1].ts - b[1].ts);
    const excess = completedEntries.length - maxCacheEntries;
    for (let i = 0; i < excess; i++) {
      delete state.completed[completedEntries[i][0]];
    }
  }

  return state;
}

function buildSnapshot(state, { maxDailySpendUsd, maxRequestsPerHour }) {
  let reservedUsd = 0;
  let inFlightRequests = 0;
  for (const entry of Object.values(state.inFlight)) {
    reservedUsd += Number(entry.reservedCostUsd || 0);
    inFlightRequests++;
  }
  return {
    persistent: true,
    available: true,
    day: state.day,
    spentTodayUsd: roundUsd(state.dailySpendUsd),
    reservedUsd: roundUsd(reservedUsd),
    maxDailySpendUsd: roundUsd(maxDailySpendUsd),
    requestsLastHour: state.hourlyRequestTimestamps.length,
    inFlightRequests,
    maxRequestsPerHour: Number(maxRequestsPerHour) || 0,
  };
}

/**
 * Atomic, cross-instance, restart-persistent, fail-closed JSON budget & retry-dedupe store.
 * Uses an exclusive POSIX lockfile (`open(..., 'wx')`) + atomic temp-file rename.
 * Never silently resets a corrupt or unreadable budget file.
 */
export function createFileVisionBudgetStore(options = {}) {
  const filePath = String(options.filePath || '').trim();
  if (!filePath) {
    throw new BudgetStoreError('Persistent budget filePath is required.');
  }
  const resolvedPath = path.resolve(filePath);
  const lockPath = `${resolvedPath}.lock`;
  const lockTimeoutMs = Number(options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS);
  const staleLockMs = Number(options.staleLockMs ?? DEFAULT_STALE_LOCK_MS);
  const maxCacheEntries = Number(options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES);

  async function ensureParentDir() {
    try {
      await mkdir(path.dirname(resolvedPath), { recursive: true, mode: 0o700 });
    } catch (err) {
      throw new BudgetStoreError(`Budget store directory is not writable: ${err?.code || 'io_error'}.`);
    }
  }

  async function acquireLock() {
    await ensureParentDir();
    const deadline = Date.now() + lockTimeoutMs;
    while (true) {
      try {
        const handle = await open(lockPath, 'wx', 0o600);
        await handle.writeFile(JSON.stringify({ pid: process.pid, ts: Date.now() }));
        return handle;
      } catch (err) {
        if (err?.code !== 'EEXIST') {
          throw new BudgetStoreError(`Could not acquire budget lock: ${err?.code || 'io_error'}.`);
        }
        // Recover only clearly stale locks left by crashed processes.
        try {
          const info = await stat(lockPath);
          if (Date.now() - info.mtimeMs > staleLockMs) {
            await unlink(lockPath).catch(() => {});
            continue;
          }
        } catch (_) {
          // Lock disappeared between attempts; retry immediately.
          continue;
        }
        if (Date.now() >= deadline) {
          throw new BudgetStoreError('Timed out waiting for persistent budget lock.');
        }
        await sleep(10 + Math.floor(Math.random() * 15));
      }
    }
  }

  async function releaseLock(handle) {
    try {
      await handle.close();
    } catch (_) {
      // Ignore close error during unlock.
    }
    try {
      await unlink(lockPath);
    } catch (_) {
      // Ignore missing lock during unlock.
    }
  }

  async function readState(now) {
    let rawText;
    try {
      rawText = await readFile(resolvedPath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return createEmptyState(now);
      }
      throw new BudgetStoreError(`Could not read persistent budget store: ${err?.code || 'io_error'}.`);
    }
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (_) {
      throw new BudgetStoreError('Persistent budget store contains corrupt JSON. Failing closed.');
    }
    return validateState(parsed);
  }

  async function writeStateAtomic(state) {
    const serialized = assertNoImagePayload(state, 'persistent budget store');
    const tmpPath = `${resolvedPath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
    try {
      await writeFile(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
      await rename(tmpPath, resolvedPath);
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      throw new BudgetStoreError(`Could not persist budget state: ${err?.code || 'io_error'}.`);
    }
  }

  async function withLock(fn) {
    const handle = await acquireLock();
    try {
      return await fn();
    } finally {
      await releaseLock(handle);
    }
  }

  return {
    filePath: resolvedPath,

    async getStatus({ now = Date.now(), maxDailySpendUsd = 0, maxRequestsPerHour = 0, inFlightTtlMs = DEFAULT_IN_FLIGHT_TTL_MS, cacheTtlMs = DEFAULT_CACHE_TTL_MS } = {}) {
      return withLock(async () => {
        const state = pruneState(await readState(now), { now, cacheTtlMs, inFlightTtlMs, maxCacheEntries });
        return buildSnapshot(state, { maxDailySpendUsd, maxRequestsPerHour });
      });
    },

    async getCompleted({ requestId, now = Date.now(), cacheTtlMs = DEFAULT_CACHE_TTL_MS } = {}) {
      return withLock(async () => {
        const state = pruneState(await readState(now), { now, cacheTtlMs, maxCacheEntries });
        const hit = state.completed[requestId];
        return hit ? structuredClone(hit.payload) : null;
      });
    },

    async reserve({
      requestId,
      ownerId = 'owner',
      now = Date.now(),
      reservedCostUsd = 0,
      maxDailySpendUsd = 0,
      maxRequestsPerHour = 0,
      cacheTtlMs = DEFAULT_CACHE_TTL_MS,
      inFlightTtlMs = DEFAULT_IN_FLIGHT_TTL_MS,
    } = {}) {
      if (!requestId || typeof requestId !== 'string') {
        throw new BudgetStoreError('Valid requestId is required for budget reservation.');
      }
      const reserveAmt = Number(reservedCostUsd);
      const maxSpend = Number(maxDailySpendUsd);
      const maxHourly = Number(maxRequestsPerHour);
      if (!Number.isFinite(reserveAmt) || reserveAmt < 0) {
        throw new BudgetStoreError('Invalid reservedCostUsd configured.');
      }

      return withLock(async () => {
        const state = pruneState(await readState(now), { now, cacheTtlMs, inFlightTtlMs, maxCacheEntries });

        const cached = state.completed[requestId];
        if (cached) {
          return {
            action: 'cached',
            payload: structuredClone(cached.payload),
            snapshot: buildSnapshot(state, { maxDailySpendUsd: maxSpend, maxRequestsPerHour: maxHourly }),
          };
        }

        if (state.inFlight[requestId]) {
          return {
            action: 'wait_inflight',
            snapshot: buildSnapshot(state, { maxDailySpendUsd: maxSpend, maxRequestsPerHour: maxHourly }),
          };
        }

        const snapshot = buildSnapshot(state, { maxDailySpendUsd: maxSpend, maxRequestsPerHour: maxHourly });
        if (!Number.isFinite(maxSpend) || maxSpend <= 0 || roundUsd(snapshot.spentTodayUsd + snapshot.reservedUsd + reserveAmt) > roundUsd(maxSpend)) {
          return { action: 'rejected', reason: 'daily_spend_limit', snapshot };
        }
        if (!Number.isFinite(maxHourly) || maxHourly <= 0 || snapshot.requestsLastHour + snapshot.inFlightRequests >= maxHourly) {
          return { action: 'rejected', reason: 'hourly_rate_limit', snapshot };
        }

        state.inFlight[requestId] = {
          ts: now,
          reservedCostUsd: roundUsd(reserveAmt),
          ownerId: String(ownerId || 'owner').slice(0, 128),
        };
        await writeStateAtomic(state);
        return {
          action: 'proceed',
          snapshot: buildSnapshot(state, { maxDailySpendUsd: maxSpend, maxRequestsPerHour: maxHourly }),
        };
      });
    },

    async commit({
      requestId,
      now = Date.now(),
      actualCostUsd = 0,
      payload,
      cacheTtlMs = DEFAULT_CACHE_TTL_MS,
      inFlightTtlMs = DEFAULT_IN_FLIGHT_TTL_MS,
    } = {}) {
      const cost = Number(actualCostUsd);
      if (!Number.isFinite(cost) || cost < 0) {
        throw new BudgetStoreError('Invalid actualCostUsd when committing budget entry.');
      }
      assertNoImagePayload(payload, 'vision proposal cache entry');

      return withLock(async () => {
        const state = pruneState(await readState(now), { now, cacheTtlMs, inFlightTtlMs, maxCacheEntries });
        delete state.inFlight[requestId];
        state.dailySpendUsd = roundUsd(state.dailySpendUsd + cost);
        state.hourlyRequestTimestamps.push(now);
        state.completed[requestId] = {
          ts: now,
          payload: structuredClone(payload),
        };
        pruneState(state, { now, cacheTtlMs, inFlightTtlMs, maxCacheEntries });
        await writeStateAtomic(state);
      });
    },

    async release({ requestId, now = Date.now(), cacheTtlMs = DEFAULT_CACHE_TTL_MS, inFlightTtlMs = DEFAULT_IN_FLIGHT_TTL_MS } = {}) {
      return withLock(async () => {
        const state = pruneState(await readState(now), { now, cacheTtlMs, inFlightTtlMs, maxCacheEntries });
        if (state.inFlight[requestId]) {
          delete state.inFlight[requestId];
          await writeStateAtomic(state);
        }
      });
    },
  };
}
