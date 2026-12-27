import { LEVEL_ONE, getCloudType } from './taxonomy.js';
import {
  AI_SUMMARY_FORMAT,
  MAX_LOCATION_LENGTH,
  MAX_NAME_LENGTH,
  MAX_PROPOSAL_CATCHES,
  MAX_PROPOSAL_DETECTIONS_PER_CATCH,
  MAX_TEXT_LENGTH,
  MIN_RECT_SPAN,
  assertNoSensitiveMarkers,
  cleanAlternatives,
  normalizeRegionToRect,
  redactSensitiveText,
  stripControlChars,
} from './ai-handoff.js';

export const MCP_PROTOCOL_VERSION = '2025-03-26';
export const SUPPORTED_MCP_PROTOCOL_VERSIONS = Object.freeze(['2025-03-26', '2024-11-05']);
export const MCP_ENDPOINT = '/api/lifeos/cloud-mcp';
export const CLOUDS_READ_SCOPE = 'clouds:read';
export const MAX_QUERY_LIMIT = 100;
export const DEFAULT_NEEDS_REVIEW_LIMIT = 25;
export const DEFAULT_COLLECTION_LIMIT = 50;
export const MAX_THUMBNAIL_PX = 768;
export { MIN_RECT_SPAN };

const MAX_DIMENSION = 20000;
const MAX_POLYGON_POINTS = 100;
const GENUS_IDS = Object.freeze(LEVEL_ONE.map(item => item.id));
const GENUS_ID_SET = new Set(GENUS_IDS);
const VALID_STATUSES = new Set(['proposed', 'confirmed', 'rejected']);
const FORBIDDEN_PROPOSAL_MEDIA_KEYS = Object.freeze([
  'imageRef',
  'imageDataUrl',
  'snippetRef',
  'url',
  'driveUrl',
]);

const WRITE_TOOL_RE = /(?:^drive\.|confirm|write|delete|remove|update|upsert|create|import|save|put|post|patch|mutate|upload|sync|set_)/i;

export const PRIVACY_CONTRACT = Object.freeze({
  metadata_only: true,
  contains_image_data: false,
  contains_credentials: false,
  photo_transfer: 'opt_in_only',
  max_thumbnail_px: MAX_THUMBNAIL_PX,
  exif_stripped: true,
});

const READ_ONLY_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

export const READ_ONLY_MCP_TOOLS = Object.freeze([
  Object.freeze({
    name: 'clouds.atlas_summary',
    description: 'Read-only Level-1 Cloud Catcher atlas progress, missing genera, status counts, and revision (metadata only).',
    scope: CLOUDS_READ_SCOPE,
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: Object.freeze({
      type: 'object',
      properties: Object.freeze({
        location: Object.freeze({ type: 'string', maxLength: MAX_LOCATION_LENGTH }),
      }),
      additionalProperties: false,
    }),
  }),
  Object.freeze({
    name: 'clouds.list_needs_review',
    description: 'Read-only list of proposed Cloud Catcher detections awaiting manual review with normalized 0..1 rects (photo_transfer: opt_in_only).',
    scope: CLOUDS_READ_SCOPE,
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: Object.freeze({
      type: 'object',
      properties: Object.freeze({
        location: Object.freeze({ type: 'string', maxLength: MAX_LOCATION_LENGTH }),
        genus: Object.freeze({ type: 'string' }),
        limit: Object.freeze({ type: 'integer', minimum: 1, maximum: MAX_QUERY_LIMIT }),
      }),
      additionalProperties: false,
    }),
  }),
  Object.freeze({
    name: 'clouds.query_collection',
    description: 'Read-only allowlisted Cloud Catcher detection query filtered by location, genus, status, and limit (metadata only).',
    scope: CLOUDS_READ_SCOPE,
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: Object.freeze({
      type: 'object',
      properties: Object.freeze({
        location: Object.freeze({ type: 'string', maxLength: MAX_LOCATION_LENGTH }),
        genus: Object.freeze({ type: 'string' }),
        status: Object.freeze({ type: 'string', enum: Object.freeze(['proposed', 'confirmed', 'rejected']) }),
        limit: Object.freeze({ type: 'integer', minimum: 1, maximum: MAX_QUERY_LIMIT }),
      }),
      additionalProperties: false,
    }),
  }),
  Object.freeze({
    name: 'clouds.prepare_proposed_catch',
    description: 'Pure validator returning an importable window.cloudCatcher.importCloudPhotos() batch. Always forces status="proposed" and performs zero writes.',
    scope: CLOUDS_READ_SCOPE,
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: Object.freeze({
      type: 'object',
      properties: Object.freeze({
        session: Object.freeze({ type: 'object' }),
        defaults: Object.freeze({ type: 'object' }),
        catches: Object.freeze({ type: 'array', items: Object.freeze({ type: 'object' }) }),
        batch: Object.freeze({ type: 'object' }),
        detections: Object.freeze({ type: 'array', items: Object.freeze({ type: 'object' }) }),
        cloudTypeId: Object.freeze({ type: 'string' }),
        confidence: Object.freeze({ type: 'number' }),
        region: Object.freeze({ type: 'object' }),
        status: Object.freeze({ type: 'string' }),
        notes: Object.freeze({ type: 'string' }),
        explanation: Object.freeze({ type: 'string' }),
        alternatives: Object.freeze({ type: 'array', items: Object.freeze({ type: 'string' }) }),
        originalName: Object.freeze({ type: 'string' }),
        location: Object.freeze({ type: 'string' }),
        observedAt: Object.freeze({ type: 'string' }),
        width: Object.freeze({ type: 'integer' }),
        height: Object.freeze({ type: 'integer' }),
      }),
      additionalProperties: true,
    }),
  }),
]);

export const READ_ONLY_TOOL_NAMES = Object.freeze(READ_ONLY_MCP_TOOLS.map(tool => tool.name));
const READ_ONLY_TOOL_SET = new Set(READ_ONLY_TOOL_NAMES);

export class McpContractError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'McpContractError';
    this.code = code;
    this.status = status;
  }
}

export function isReadOnlyTool(name) {
  return typeof name === 'string' && READ_ONLY_TOOL_SET.has(name);
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

function clamp01(value) {
  return Math.max(0, Math.min(1, value));
}

function ensureNoUnexpectedKeys(obj, allowedKeys, label) {
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      throw new McpContractError('invalid_params', `Unexpected argument "${key}" in ${label}.`, 400);
    }
  }
}

function assertPrivacy(payload) {
  try {
    assertNoSensitiveMarkers(payload);
  } catch (_) {
    throw new McpContractError(
      'privacy_violation',
      'Response blocked by Cloud Catcher privacy redaction guard.',
      500,
    );
  }
  return payload;
}

function validateOptionalLocation(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new McpContractError('invalid_params', 'location must be a string.', 400);
  }
  const clean = redactSensitiveText(value, MAX_LOCATION_LENGTH);
  return clean || null;
}

function validateOptionalGenus(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new McpContractError('invalid_params', 'genus must be a string.', 400);
  }
  const clean = stripControlChars(value, 64).toLowerCase();
  if (!clean) return null;
  if (clean !== 'unknown' && !GENUS_ID_SET.has(clean)) {
    throw new McpContractError(
      'invalid_params',
      `genus "${clean}" is not a valid Level 1 cloud genus or "unknown".`,
      400,
    );
  }
  return clean;
}

function validateOptionalStatus(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new McpContractError('invalid_params', 'status must be a string.', 400);
  }
  const clean = stripControlChars(value, 32).toLowerCase();
  if (!clean) return null;
  if (!VALID_STATUSES.has(clean)) {
    throw new McpContractError(
      'invalid_params',
      `status "${clean}" must be one of: proposed, confirmed, rejected.`,
      400,
    );
  }
  return clean;
}

function validateLimit(value, defaultLimit) {
  if (value === undefined || value === null) return defaultLimit;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new McpContractError('invalid_params', 'limit must be a positive integer.', 400);
  }
  return Math.min(value, MAX_QUERY_LIMIT);
}

function validateOptionalText(value, label, maxLength = MAX_TEXT_LENGTH) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new McpContractError('invalid_params', `${label} must be a string.`, 400);
  }
  return redactSensitiveText(value, maxLength);
}

function validateOptionalIsoDate(value, label) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') {
    throw new McpContractError('invalid_params', `${label} must be a date string.`, 400);
  }
  const clean = stripControlChars(value, 64);
  if (!clean || Number.isNaN(Date.parse(clean))) {
    throw new McpContractError('invalid_params', `${label} must be a valid ISO date string.`, 400);
  }
  return clean;
}

function validateOptionalDimension(value, label) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0 || value > MAX_DIMENSION) {
    throw new McpContractError(
      'invalid_params',
      `${label} must be a positive integer up to ${MAX_DIMENSION}.`,
      400,
    );
  }
  return value;
}

function rejectMediaFields(obj, label) {
  if (!isPlainObject(obj)) return;
  for (const key of FORBIDDEN_PROPOSAL_MEDIA_KEYS) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      const value = obj[key];
      if (value !== undefined && value !== null && value !== '') {
        throw new McpContractError(
          'invalid_params',
          `${label}.${key} is rejected by the metadata-only read-only MCP proposal contract.`,
          400,
        );
      }
    }
  }
}

function validateProposalRegion(region, label) {
  if (region === undefined || region === null) {
    return { region: { type: 'rect', x: 0, y: 0, width: 1, height: 1 }, clamped: false };
  }
  if (!isPlainObject(region)) {
    throw new McpContractError('invalid_params', `${label} must be an object.`, 400);
  }
  const type = region.type ?? (
    region.x !== undefined || region.y !== undefined || region.width !== undefined || region.height !== undefined
      ? 'rect'
      : region.points !== undefined
        ? 'polygon'
        : undefined
  );
  if (type === 'rect') {
    const rawX = region.x;
    const rawY = region.y;
    const rawW = region.width;
    const rawH = region.height;
    if (![rawX, rawY, rawW, rawH].every(v => typeof v === 'number' && Number.isFinite(v))) {
      throw new McpContractError(
        'invalid_params',
        `${label} rect must include finite numeric x, y, width, and height.`,
        400,
      );
    }
    const cx = clamp01(rawX);
    const cy = clamp01(rawY);
    const cw = Math.min(clamp01(rawW), 1 - cx);
    const ch = Math.min(clamp01(rawH), 1 - cy);
    const clamped = cx !== rawX || cy !== rawY || cw !== rawW || ch !== rawH;
    const x = round4(cx);
    const y = round4(cy);
    const width = round4(Math.min(cw, 1 - x));
    const height = round4(Math.min(ch, 1 - y));
    if (width < MIN_RECT_SPAN || height < MIN_RECT_SPAN) {
      throw new McpContractError(
        'invalid_params',
        `${label} rect width and height must be at least ${MIN_RECT_SPAN} inside [0, 1].`,
        400,
      );
    }
    return { region: { type: 'rect', x, y, width, height }, clamped };
  }
  if (type === 'polygon') {
    if (!Array.isArray(region.points) || region.points.length < 3 || region.points.length > MAX_POLYGON_POINTS) {
      throw new McpContractError(
        'invalid_params',
        `${label} polygon must contain between 3 and ${MAX_POLYGON_POINTS} points.`,
        400,
      );
    }
    let clamped = false;
    const points = region.points.map((pt, idx) => {
      if (
        !Array.isArray(pt)
        || pt.length !== 2
        || typeof pt[0] !== 'number'
        || typeof pt[1] !== 'number'
        || !Number.isFinite(pt[0])
        || !Number.isFinite(pt[1])
      ) {
        throw new McpContractError(
          'invalid_params',
          `${label} polygon point ${idx + 1} must be a [x, y] pair of finite numbers.`,
          400,
        );
      }
      const cx = clamp01(pt[0]);
      const cy = clamp01(pt[1]);
      if (cx !== pt[0] || cy !== pt[1]) clamped = true;
      return [round4(cx), round4(cy)];
    });
    return { region: { type: 'polygon', points }, clamped };
  }
  throw new McpContractError('invalid_params', `${label} has unsupported region type.`, 400);
}

function normalizeAtlasInput(library, discardedPhotoIds) {
  if (!isPlainObject(library) || library.format !== 'cloud-catcher') {
    throw new McpContractError('invalid_atlas', 'Canonical Cloud Catcher atlas must have format "cloud-catcher".', 500);
  }
  for (const key of ['sessions', 'photos', 'detections', 'albums']) {
    if (!Array.isArray(library[key])) {
      throw new McpContractError('invalid_atlas', `Canonical Cloud Catcher atlas field "${key}" must be an array.`, 500);
    }
  }
  const discarded = discardedPhotoIds instanceof Set ? discardedPhotoIds : new Set();

  const photosById = new Map();
  for (const raw of library.photos) {
    if (!isPlainObject(raw)) continue;
    const id = stripControlChars(raw.id || '', 128);
    if (!id || discarded.has(id)) continue;
    photosById.set(id, {
      id,
      original_name: raw.originalName ? redactSensitiveText(raw.originalName, MAX_NAME_LENGTH) : null,
      location: redactSensitiveText(raw.location || 'Unknown', MAX_LOCATION_LENGTH) || 'Unknown',
      observed_at: stripControlChars(raw.observedAt || '', 64),
    });
  }

  const detections = [];
  for (const raw of library.detections) {
    if (!isPlainObject(raw)) continue;
    const photoId = stripControlChars(raw.photoId || '', 128);
    if (!photoId || !photosById.has(photoId)) continue;
    const rawCid = stripControlChars(raw.cloudTypeId || '', 64).toLowerCase();
    const cloudTypeId = getCloudType(rawCid) ? rawCid : 'unknown';
    const status = stripControlChars(raw.status || '', 32).toLowerCase();
    if (!VALID_STATUSES.has(status)) continue;
    const rawConf = raw.confidence;
    const confidence = typeof rawConf === 'number' && Number.isFinite(rawConf)
      ? round4(clamp01(rawConf))
      : null;
    detections.push({
      detection_id: stripControlChars(raw.id || '', 128),
      photo_id: photoId,
      cloud_type_id: cloudTypeId,
      confidence,
      region: normalizeRegionToRect(raw.region),
      status,
      alternatives: cleanAlternatives(raw.alternatives, cloudTypeId),
      explanation: redactSensitiveText(raw.explanation || '', MAX_TEXT_LENGTH),
      notes: redactSensitiveText(raw.notes || '', MAX_TEXT_LENGTH),
      source: redactSensitiveText(raw.source || 'manual', 64) || 'manual',
    });
  }

  return {
    sessionsCount: library.sessions.length,
    atlasUpdatedAt: stripControlChars(library.updatedAt || '', 64),
    photosById,
    detections,
  };
}

function computeProgress(photosById, detections, locationLower = null) {
  const allowedPhotoIds = new Set();
  for (const [id, photo] of photosById.entries()) {
    if (!locationLower || photo.location.toLowerCase() === locationLower) {
      allowedPhotoIds.add(id);
    }
  }
  const caughtSet = new Set();
  for (const det of detections) {
    if (det.status !== 'confirmed') continue;
    if (!allowedPhotoIds.has(det.photo_id)) continue;
    if (GENUS_ID_SET.has(det.cloud_type_id)) caughtSet.add(det.cloud_type_id);
  }
  const caughtGenera = GENUS_IDS.filter(id => caughtSet.has(id));
  const missingGenera = GENUS_IDS.filter(id => !caughtSet.has(id));
  return {
    level: 1,
    caught: caughtGenera.length,
    required: GENUS_IDS.length,
    complete: missingGenera.length === 0,
    caught_genera: caughtGenera,
    missing_genera: missingGenera,
  };
}

function toDetectionItem(det, photo) {
  return {
    detection_id: det.detection_id,
    photo_id: det.photo_id,
    original_name: photo.original_name,
    location: photo.location,
    observed_at: photo.observed_at,
    cloud_type_id: det.cloud_type_id,
    confidence: det.confidence,
    status: det.status,
    region: det.region,
    alternatives: [...det.alternatives],
    explanation: det.explanation,
    notes: det.notes,
    source: det.source,
  };
}

const SUMMARY_KEYS = new Set(['location']);
const NEEDS_REVIEW_KEYS = new Set(['location', 'genus', 'limit']);
const QUERY_COLLECTION_KEYS = new Set(['location', 'genus', 'status', 'limit']);

export function executeAtlasSummary(library, args = {}, { revision = '', discardedPhotoIds = null } = {}) {
  const safeArgs = args ?? {};
  if (!isPlainObject(safeArgs)) {
    throw new McpContractError('invalid_params', 'Arguments for clouds.atlas_summary must be an object.', 400);
  }
  ensureNoUnexpectedKeys(safeArgs, SUMMARY_KEYS, 'clouds.atlas_summary');
  const cleanLocation = validateOptionalLocation(safeArgs.location);
  const locationLower = cleanLocation ? cleanLocation.toLowerCase() : null;

  const atlas = normalizeAtlasInput(library, discardedPhotoIds);
  const scopedPhotoIds = new Set();
  for (const [pid, photo] of atlas.photosById.entries()) {
    if (!locationLower || photo.location.toLowerCase() === locationLower) {
      scopedPhotoIds.add(pid);
    }
  }
  const scopedDetections = atlas.detections.filter(det => scopedPhotoIds.has(det.photo_id));
  const byStatus = { confirmed: 0, proposed: 0, rejected: 0 };
  for (const det of scopedDetections) {
    byStatus[det.status]++;
  }

  const allLocations = [...new Set([...atlas.photosById.values()].map(photo => photo.location))].sort();
  const locations = allLocations
    .filter(loc => !locationLower || loc.toLowerCase() === locationLower)
    .map(loc => {
      const progress = computeProgress(atlas.photosById, atlas.detections, loc.toLowerCase());
      return {
        location: loc,
        caught: progress.caught,
        required: progress.required,
        complete: progress.complete,
        caught_genera: progress.caught_genera,
        missing_genera: progress.missing_genera,
      };
    });

  return assertPrivacy({
    format: AI_SUMMARY_FORMAT,
    read_only: true,
    scope: CLOUDS_READ_SCOPE,
    revision: stripControlChars(revision || '', 64),
    atlas_updated_at: atlas.atlasUpdatedAt,
    location: cleanLocation,
    level1: computeProgress(atlas.photosById, atlas.detections, locationLower),
    counts: {
      sessions: atlas.sessionsCount,
      photos: scopedPhotoIds.size,
      detections: scopedDetections.length,
      by_status: byStatus,
    },
    locations,
    privacy: { ...PRIVACY_CONTRACT },
  });
}

export function executeListNeedsReview(library, args = {}, { revision = '', discardedPhotoIds = null } = {}) {
  const safeArgs = args ?? {};
  if (!isPlainObject(safeArgs)) {
    throw new McpContractError('invalid_params', 'Arguments for clouds.list_needs_review must be an object.', 400);
  }
  ensureNoUnexpectedKeys(safeArgs, NEEDS_REVIEW_KEYS, 'clouds.list_needs_review');
  const cleanLocation = validateOptionalLocation(safeArgs.location);
  const cleanGenus = validateOptionalGenus(safeArgs.genus);
  const cleanLimit = validateLimit(safeArgs.limit, DEFAULT_NEEDS_REVIEW_LIMIT);
  const locationLower = cleanLocation ? cleanLocation.toLowerCase() : null;

  const atlas = normalizeAtlasInput(library, discardedPhotoIds);
  const matches = [];
  for (const det of atlas.detections) {
    if (det.status !== 'proposed') continue;
    const photo = atlas.photosById.get(det.photo_id);
    if (!photo) continue;
    if (locationLower && photo.location.toLowerCase() !== locationLower) continue;
    if (cleanGenus && det.cloud_type_id !== cleanGenus) continue;
    matches.push(toDetectionItem(det, photo));
  }

  return assertPrivacy({
    read_only: true,
    scope: CLOUDS_READ_SCOPE,
    revision: stripControlChars(revision || '', 64),
    photo_transfer: 'opt_in_only',
    max_thumbnail_px: MAX_THUMBNAIL_PX,
    exif_stripped: true,
    filters: {
      location: cleanLocation,
      genus: cleanGenus,
      limit: cleanLimit,
    },
    total: matches.length,
    truncated: matches.length > cleanLimit,
    items: matches.slice(0, cleanLimit),
  });
}

export function executeQueryCollection(library, args = {}, { revision = '', discardedPhotoIds = null } = {}) {
  const safeArgs = args ?? {};
  if (!isPlainObject(safeArgs)) {
    throw new McpContractError('invalid_params', 'Arguments for clouds.query_collection must be an object.', 400);
  }
  ensureNoUnexpectedKeys(safeArgs, QUERY_COLLECTION_KEYS, 'clouds.query_collection');
  const cleanLocation = validateOptionalLocation(safeArgs.location);
  const cleanGenus = validateOptionalGenus(safeArgs.genus);
  const cleanStatus = validateOptionalStatus(safeArgs.status);
  const cleanLimit = validateLimit(safeArgs.limit, DEFAULT_COLLECTION_LIMIT);
  const locationLower = cleanLocation ? cleanLocation.toLowerCase() : null;

  const atlas = normalizeAtlasInput(library, discardedPhotoIds);
  const matches = [];
  for (const det of atlas.detections) {
    const photo = atlas.photosById.get(det.photo_id);
    if (!photo) continue;
    if (locationLower && photo.location.toLowerCase() !== locationLower) continue;
    if (cleanGenus && det.cloud_type_id !== cleanGenus) continue;
    if (cleanStatus && det.status !== cleanStatus) continue;
    matches.push(toDetectionItem(det, photo));
  }

  return assertPrivacy({
    read_only: true,
    scope: CLOUDS_READ_SCOPE,
    revision: stripControlChars(revision || '', 64),
    photo_transfer: 'opt_in_only',
    max_thumbnail_px: MAX_THUMBNAIL_PX,
    exif_stripped: true,
    filters: {
      location: cleanLocation,
      genus: cleanGenus,
      status: cleanStatus,
      limit: cleanLimit,
    },
    total: matches.length,
    truncated: matches.length > cleanLimit,
    items: matches.slice(0, cleanLimit),
  });
}

function normalizeProposalRoot(payload) {
  if (!isPlainObject(payload)) {
    throw new McpContractError('invalid_params', 'Proposal payload must be a JSON object.', 400);
  }
  rejectMediaFields(payload, 'payload');
  if (payload.catches === undefined && isPlainObject(payload.batch)) {
    rejectMediaFields(payload.batch, 'batch');
    return payload.batch;
  }
  if (payload.catches !== undefined) {
    return payload;
  }
  if (Array.isArray(payload.detections)) {
    const { detections, session, defaults, ...catchMeta } = payload;
    return {
      ...(session !== undefined ? { session } : {}),
      ...(defaults !== undefined ? { defaults } : {}),
      catches: [{ ...catchMeta, detections }],
    };
  }
  if (typeof payload.cloudTypeId === 'string') {
    const {
      originalName,
      location,
      observedAt,
      width,
      height,
      session,
      defaults,
      ...det
    } = payload;
    const singleCatch = { detections: [det] };
    if (originalName !== undefined) singleCatch.originalName = originalName;
    if (location !== undefined) singleCatch.location = location;
    if (observedAt !== undefined) singleCatch.observedAt = observedAt;
    if (width !== undefined) singleCatch.width = width;
    if (height !== undefined) singleCatch.height = height;
    return {
      ...(session !== undefined ? { session } : {}),
      ...(defaults !== undefined ? { defaults } : {}),
      catches: [singleCatch],
    };
  }
  throw new McpContractError(
    'invalid_params',
    'Proposal payload must include catches[], batch.catches[], detections[], or cloudTypeId.',
    400,
  );
}

export function executePrepareProposedCatch(payload) {
  const root = normalizeProposalRoot(payload);
  if (!Array.isArray(root.catches) || root.catches.length === 0) {
    throw new McpContractError('invalid_params', 'catches must be a non-empty array.', 400);
  }
  if (root.catches.length > MAX_PROPOSAL_CATCHES) {
    throw new McpContractError(
      'invalid_params',
      `Proposal payload exceeds the limit of ${MAX_PROPOSAL_CATCHES} catches.`,
      400,
    );
  }

  let session = null;
  if (root.session !== undefined && root.session !== null) {
    if (!isPlainObject(root.session)) {
      throw new McpContractError('invalid_params', 'session must be an object.', 400);
    }
    session = {};
    const name = validateOptionalText(root.session.name, 'session.name', MAX_NAME_LENGTH);
    const location = validateOptionalText(root.session.location, 'session.location', MAX_LOCATION_LENGTH);
    const notes = validateOptionalText(root.session.notes, 'session.notes', MAX_TEXT_LENGTH);
    const source = validateOptionalText(root.session.source, 'session.source', 64);
    const observedAt = validateOptionalIsoDate(root.session.observedAt, 'session.observedAt');
    if (name !== undefined) session.name = name;
    if (location !== undefined) session.location = location;
    if (notes !== undefined) session.notes = notes;
    if (source !== undefined) session.source = source;
    if (observedAt !== undefined) session.observedAt = observedAt;
  }

  const defaults = {};
  let defaultStatusOverridden = false;
  if (root.defaults !== undefined && root.defaults !== null) {
    if (!isPlainObject(root.defaults)) {
      throw new McpContractError('invalid_params', 'defaults must be an object.', 400);
    }
    if (root.defaults.status !== undefined && root.defaults.status !== null) {
      if (typeof root.defaults.status !== 'string') {
        throw new McpContractError('invalid_params', 'defaults.status must be a string when provided.', 400);
      }
      const rawDefaultStatus = stripControlChars(root.defaults.status, 32).toLowerCase();
      if (rawDefaultStatus && rawDefaultStatus !== 'proposed') {
        defaultStatusOverridden = true;
      }
    }
    const location = validateOptionalText(root.defaults.location, 'defaults.location', MAX_LOCATION_LENGTH);
    const source = validateOptionalText(root.defaults.source, 'defaults.source', 64);
    const notes = validateOptionalText(root.defaults.notes, 'defaults.notes', MAX_TEXT_LENGTH);
    const observedAt = validateOptionalIsoDate(root.defaults.observedAt, 'defaults.observedAt');
    if (location !== undefined) defaults.location = location;
    if (source !== undefined) defaults.source = source;
    if (notes !== undefined) defaults.notes = notes;
    if (observedAt !== undefined) defaults.observedAt = observedAt;
  }

  let forcedProposedCount = 0;
  let clampedRegionsCount = 0;
  let totalDetections = 0;

  const catches = root.catches.map((item, cIdx) => {
    const cLabel = `catches[${cIdx}]`;
    if (!isPlainObject(item)) {
      throw new McpContractError('invalid_params', `${cLabel} must be an object.`, 400);
    }
    rejectMediaFields(item, cLabel);
    if (!Array.isArray(item.detections) || item.detections.length === 0) {
      throw new McpContractError('invalid_params', `${cLabel}.detections must be a non-empty array.`, 400);
    }
    if (item.detections.length > MAX_PROPOSAL_DETECTIONS_PER_CATCH) {
      throw new McpContractError(
        'invalid_params',
        `${cLabel}.detections exceeds the limit of ${MAX_PROPOSAL_DETECTIONS_PER_CATCH}.`,
        400,
      );
    }

    const cleanCatch = {};
    const originalName = validateOptionalText(item.originalName, `${cLabel}.originalName`, MAX_NAME_LENGTH);
    const location = validateOptionalText(item.location, `${cLabel}.location`, MAX_LOCATION_LENGTH);
    const notes = validateOptionalText(item.notes, `${cLabel}.notes`, MAX_TEXT_LENGTH);
    const source = validateOptionalText(item.source, `${cLabel}.source`, 64);
    const observedAt = validateOptionalIsoDate(item.observedAt, `${cLabel}.observedAt`);
    const width = validateOptionalDimension(item.width, `${cLabel}.width`);
    const height = validateOptionalDimension(item.height, `${cLabel}.height`);
    if (originalName !== undefined) cleanCatch.originalName = originalName;
    if (location !== undefined) cleanCatch.location = location;
    if (notes !== undefined) cleanCatch.notes = notes;
    if (source !== undefined) cleanCatch.source = source;
    if (observedAt !== undefined) cleanCatch.observedAt = observedAt;
    if (width !== undefined) cleanCatch.width = width;
    if (height !== undefined) cleanCatch.height = height;

    cleanCatch.detections = item.detections.map((det, dIdx) => {
      const dLabel = `${cLabel}.detections[${dIdx}]`;
      if (!isPlainObject(det)) {
        throw new McpContractError('invalid_params', `${dLabel} must be an object.`, 400);
      }
      if (typeof det.cloudTypeId !== 'string') {
        throw new McpContractError('invalid_params', `${dLabel}.cloudTypeId is required and must be a string.`, 400);
      }
      const cloudTypeId = stripControlChars(det.cloudTypeId, 64).toLowerCase();
      if (cloudTypeId !== 'unknown' && !GENUS_ID_SET.has(cloudTypeId)) {
        throw new McpContractError(
          'invalid_params',
          `${dLabel}.cloudTypeId "${cloudTypeId}" is not a valid Level 1 genus or "unknown".`,
          400,
        );
      }

      let detStatusOverridden = defaultStatusOverridden;
      if (det.status !== undefined && det.status !== null) {
        if (typeof det.status !== 'string') {
          throw new McpContractError('invalid_params', `${dLabel}.status must be a string when provided.`, 400);
        }
        const normalizedStatus = stripControlChars(det.status, 32).toLowerCase();
        if (normalizedStatus && normalizedStatus !== 'proposed') {
          detStatusOverridden = true;
        }
      }
      if (detStatusOverridden) forcedProposedCount++;

      let confidence = null;
      if (det.confidence !== undefined && det.confidence !== null) {
        if (typeof det.confidence !== 'number' || !Number.isFinite(det.confidence)) {
          throw new McpContractError(
            'invalid_params',
            `${dLabel}.confidence must be a finite number between 0 and 1.`,
            400,
          );
        }
        confidence = round4(clamp01(det.confidence));
      }

      const { region, clamped } = validateProposalRegion(det.region, `${dLabel}.region`);
      if (clamped) clampedRegionsCount++;

      let alternatives = [];
      if (det.alternatives !== undefined && det.alternatives !== null) {
        if (!Array.isArray(det.alternatives)) {
          throw new McpContractError('invalid_params', `${dLabel}.alternatives must be an array of genus IDs.`, 400);
        }
        for (const alt of det.alternatives) {
          if (typeof alt !== 'string') {
            throw new McpContractError('invalid_params', `${dLabel}.alternatives entries must be strings.`, 400);
          }
        }
        alternatives = cleanAlternatives(det.alternatives, cloudTypeId);
      }

      const notes = validateOptionalText(det.notes, `${dLabel}.notes`, MAX_TEXT_LENGTH) ?? '';
      const explanation = validateOptionalText(det.explanation, `${dLabel}.explanation`, MAX_TEXT_LENGTH) ?? '';
      const source = validateOptionalText(det.source, `${dLabel}.source`, 64);

      const cleanDet = {
        cloudTypeId,
        confidence,
        region,
        status: 'proposed',
        notes,
        explanation,
        alternatives,
      };
      if (source !== undefined) cleanDet.source = source;
      totalDetections++;
      return cleanDet;
    });

    return cleanCatch;
  });

  return assertPrivacy({
    read_only: true,
    written: false,
    scope: CLOUDS_READ_SCOPE,
    target_method: 'window.cloudCatcher.importCloudPhotos',
    forced_status: 'proposed',
    photo_transfer: 'opt_in_only',
    batch: {
      session,
      defaults,
      catches,
    },
    stats: {
      catches: catches.length,
      detections: totalDetections,
      forced_proposed_count: forcedProposedCount,
      clamped_regions_count: clampedRegionsCount,
    },
  });
}

export function executeReadOnlyMcpTool(toolName, args = {}, context = {}) {
  const name = typeof toolName === 'string' ? toolName.trim() : '';
  if (!isReadOnlyTool(name)) {
    if (name && WRITE_TOOL_RE.test(name)) {
      throw new McpContractError(
        'write_not_allowed',
        `Tool "${name}" is rejected: the Cloud Catcher MCP connector is strictly read-only.`,
        403,
      );
    }
    throw new McpContractError('unknown_tool', `Unknown read-only MCP tool "${name}".`, 404);
  }
  switch (name) {
    case 'clouds.atlas_summary':
      return executeAtlasSummary(context.library, args, context);
    case 'clouds.list_needs_review':
      return executeListNeedsReview(context.library, args, context);
    case 'clouds.query_collection':
      return executeQueryCollection(context.library, args, context);
    case 'clouds.prepare_proposed_catch':
      return executePrepareProposedCatch(args);
    default:
      throw new McpContractError('unknown_tool', `Unknown read-only MCP tool "${name}".`, 404);
  }
}
