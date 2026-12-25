import { LEVEL_ONE, getCloudType } from './taxonomy.js';

export const VISION_SCHEMA_VERSION = '1';
export const LEVEL_ONE_IDS = LEVEL_ONE.map(c => c.id);
export const ALLOWED_VISION_GENERA = [...LEVEL_ONE_IDS, 'unknown'];
export const MAX_SUGGESTIONS = 6;
export const MIN_REGION_SIZE = 0.025;
export const DEFAULT_VISION_MODEL = 'gpt-4.1-mini';

// Documented standard OpenAI API token rates (USD per 1M tokens) used for pilot cost estimates.
const MODEL_RATES_PER_MILLION = {
  'gpt-4.1-mini': { input: 0.40, output: 1.60 },
  'gpt-4o-mini': { input: 0.15, output: 0.60 },
  'gpt-4.1': { input: 2.00, output: 8.00 },
  'gpt-4o': { input: 2.50, output: 10.00 },
};

export const OPENAI_VISION_RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['skySummary', 'hasClouds', 'suggestions'],
  properties: {
    skySummary: { type: 'string' },
    hasClouds: { type: 'boolean' },
    suggestions: {
      type: 'array',
      maxItems: MAX_SUGGESTIONS,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['cloudTypeId', 'confidence', 'region', 'alternatives', 'rationale'],
        properties: {
          cloudTypeId: { type: 'string', enum: ALLOWED_VISION_GENERA },
          confidence: { type: 'number', minimum: 0, maximum: 1 },
          region: {
            type: 'object',
            additionalProperties: false,
            required: ['type', 'x', 'y', 'width', 'height'],
            properties: {
              type: { type: 'string', enum: ['rect'] },
              x: { type: 'number', minimum: 0, maximum: 1 },
              y: { type: 'number', minimum: 0, maximum: 1 },
              width: { type: 'number', minimum: 0, maximum: 1 },
              height: { type: 'number', minimum: 0, maximum: 1 },
            },
          },
          alternatives: {
            type: 'array',
            maxItems: 3,
            items: { type: 'string', enum: LEVEL_ONE_IDS },
          },
          rationale: { type: 'string' },
        },
      },
    },
  },
};

function cleanText(value, maxLen = 240) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function clamp01(value, fallback = 0) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(0, Math.min(1, num));
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

/**
 * Validates and normalizes structured cloud suggestion payloads produced by the
 * server-side vision adapter or OpenAI Responses API.
 */
export function validateVisionSuggestions(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Vision response must be a JSON object');
  }
  if (!Array.isArray(raw.suggestions)) {
    throw new Error('Vision response must contain a suggestions array');
  }

  const skySummary = cleanText(raw.skySummary || '', 280);
  const validated = [];

  for (const item of raw.suggestions) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;

    const rawType = String(item.cloudTypeId || '').trim().toLowerCase();
    const cloudTypeId = getCloudType(rawType) ? rawType : 'unknown';

    const rawRegion = item.region;
    if (!rawRegion || typeof rawRegion !== 'object' || rawRegion.type !== 'rect') continue;

    const rx = Number(rawRegion.x);
    const ry = Number(rawRegion.y);
    const rw = Number(rawRegion.width);
    const rh = Number(rawRegion.height);
    if (![rx, ry, rw, rh].every(Number.isFinite)) continue;

    const x = clamp01(rx, 0);
    const y = clamp01(ry, 0);
    const width = Math.min(clamp01(rw, 0), 1 - x);
    const height = Math.min(clamp01(rh, 0), 1 - y);
    if (width < MIN_REGION_SIZE || height < MIN_REGION_SIZE) continue;

    const confNum = Number(item.confidence);
    const confidence = Number.isFinite(confNum) ? round3(clamp01(confNum, 0.5)) : 0.5;

    const alternatives = [];
    if (Array.isArray(item.alternatives)) {
      for (const alt of item.alternatives) {
        const cleanAlt = String(alt || '').trim().toLowerCase();
        if (!cleanAlt || cleanAlt === cloudTypeId || !getCloudType(cleanAlt) || alternatives.includes(cleanAlt)) continue;
        alternatives.push(cleanAlt);
        if (alternatives.length >= 3) break;
      }
    }

    validated.push({
      cloudTypeId,
      confidence,
      region: {
        type: 'rect',
        x: round3(x),
        y: round3(y),
        width: round3(width),
        height: round3(height),
      },
      alternatives,
      rationale: cleanText(item.rationale || '', 240),
    });

    if (validated.length >= MAX_SUGGESTIONS) break;
  }

  const hasClouds = validated.length > 0 && raw.hasClouds !== false;
  return {
    skySummary: skySummary || (hasClouds ? `Suggested ${validated.length} cloud region${validated.length === 1 ? '' : 's'}.` : 'No clear clouds detected.'),
    hasClouds,
    status: hasClouds ? 'suggested' : 'no_clouds',
    suggestions: hasClouds ? validated : [],
  };
}

export function estimateVisionCost({ inputTokens = 0, outputTokens = 0, model = DEFAULT_VISION_MODEL } = {}) {
  const rates = MODEL_RATES_PER_MILLION[model] || MODEL_RATES_PER_MILLION[DEFAULT_VISION_MODEL];
  const inTok = Math.max(0, Number(inputTokens) || 0);
  const outTok = Math.max(0, Number(outputTokens) || 0);
  const usd = (inTok / 1_000_000) * rates.input + (outTok / 1_000_000) * rates.output;
  return Math.round(usd * 1_000_000) / 1_000_000;
}
