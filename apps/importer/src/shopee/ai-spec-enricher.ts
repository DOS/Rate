import {
  z,
  AvailabilitySchema,
  DesignSchema,
  DisplaySchema,
  HardwareSchema,
  BatterySchema,
  CameraSchema,
  ConnectivitySchema,
  CellularSchema,
  MultimediaSchema,
  RegulatorySchema,
  ProductSpecificationsSchema,
  KeySpecsSchema,
  type ProductSpecifications,
  type KeySpecs,
} from '@repo/shared-data';
import {
  applyCategorySpecTemplate,
  getCategorySpecTemplate,
  mergeCustomFields,
  sanitizeCustomFields,
  type KeySpecKey,
  type SpecGroupKey,
} from '@repo/shared-data/rules';
import { categoryNeedsAiSpecs } from './ai-enrich-guards.js';
import type { NormalizedProductCandidate } from './product-normalizer.js';
import { withBluetoothVersionOnly } from './spec-bluetooth.js';
import { computeRetryDelayMs, createImporterLogger, sanitizeAiGeneratedText } from './logger.js';

export type SupportedAiProvider =
  'openai' | 'dos-ai' | 'gemini' | 'deepseek' | 'groq' | 'openrouter' | 'ollama';

export interface AiSpecEnricherConfig {
  provider?: SupportedAiProvider;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  timeoutMs?: number;
  temperature?: number;
}

export interface AiEnrichmentResponse {
  ram_gb?: number | null;
  storage_gb?: number | null;
  screen_size_inch?: number | null;
  battery_mah?: number | null;
  has_5g?: boolean;
  specifications: ProductSpecifications;
  key_specs: KeySpecs;
}

/** What one enricher spent and saved (DOS/Rate#1956); token counts are what the provider reports. */
export interface AiEnrichmentUsage {
  calls: number;
  cacheHits: number;
  sharedInflight: number;
  skippedNotApplicable: number;
  promptTokens: number;
  completionTokens: number;
}

export const AiSpecEnrichmentPayloadSchema = z.object({
  ram_gb: z.number().int().positive().max(2048).nullable().optional(),
  storage_gb: z.number().int().positive().max(65536).nullable().optional(),
  screen_size_inch: z.number().positive().max(120).nullable().optional(),
  battery_mah: z.number().int().positive().max(500000).nullable().optional(),
  has_5g: z.boolean().optional(),
  // Crawlers supply `custom_fields`; keep them out of the model's output schema (DOS/Rate#1923).
  specifications: ProductSpecificationsSchema.omit({ custom_fields: true }),
  key_specs: KeySpecsSchema.optional(),
});

export function getAiSpecEnrichmentJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(AiSpecEnrichmentPayloadSchema) as Record<string, unknown>;
}

const logger = createImporterLogger('AiSpecEnricher');

const PROVIDER_DEFAULTS: Record<
  SupportedAiProvider,
  { baseUrl: string; defaultModel: string; envKeys: string[] }
> = {
  openai: {
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    envKeys: ['AI_API_KEY', 'OPENAI_API_KEY'],
  },
  'dos-ai': {
    baseUrl: 'https://api.dos.me/v1',
    defaultModel: 'gpt-4o-mini',
    envKeys: ['DOS_AI_API_KEY', 'AI_API_KEY', 'OPENAI_API_KEY'],
  },
  gemini: {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.0-flash',
    envKeys: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AI_API_KEY'],
  },
  deepseek: {
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    envKeys: ['DEEPSEEK_API_KEY', 'AI_API_KEY'],
  },
  groq: {
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'llama-3.3-70b-versatile',
    envKeys: ['GROQ_API_KEY', 'AI_API_KEY'],
  },
  openrouter: {
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'openai/gpt-4o-mini',
    envKeys: ['OPENROUTER_API_KEY', 'AI_API_KEY'],
  },
  ollama: {
    baseUrl: 'http://localhost:11434/v1',
    defaultModel: 'qwen2.5:14b',
    envKeys: ['AI_API_KEY'],
  },
};

const MAX_DENSE_ARRAY_ITEMS = 1000;
const MAX_COMPLETION_CONTENT_LEN = 512_000;
const CANONICAL_ARRAY_INDEX_RE = /^(?:0|[1-9]\d{0,9})$/;

const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'tolocalestring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  ...Object.getOwnPropertyNames(Object.prototype).map(key => key.toLowerCase()),
]);

function isUnsafeObjectKey(key: unknown): boolean {
  if (typeof key !== 'string') return true;
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function isSafeArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || isSafeArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function safeGetOwn(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null || isSafeArray(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    return Object.hasOwn(obj, key) ? (obj as Record<string, unknown>)[key] : undefined;
  } catch {
    return undefined;
  }
}

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (isUnsafeObjectKey(key)) return;
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function safeOwnKeys(obj: unknown): string[] {
  if (!isPlainRecord(obj)) return [];
  try {
    return Object.keys(obj).filter(key => !isUnsafeObjectKey(key));
  } catch {
    return [];
  }
}

function isPlainPayloadObject(value: unknown): value is Record<string, unknown> {
  if (isPlainRecord(value)) return true;
  if (typeof value !== 'object' || value === null || isSafeArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto !== null && isPlainRecord(proto) && !Object.hasOwn(proto, 'constructor');
  } catch {
    return false;
  }
}

function safePayloadOwnKeys(obj: unknown): string[] {
  if (!isPlainPayloadObject(obj)) return [];
  try {
    return Object.keys(obj).filter(key => !isUnsafeObjectKey(key));
  } catch {
    return [];
  }
}

function isCanonicalArrayIndexKey(key: string): boolean {
  if (!CANONICAL_ARRAY_INDEX_RE.test(key)) return false;
  const idx = Number(key);
  return Number.isSafeInteger(idx) && idx >= 0 && idx < 0xffffffff;
}

function denseArrayElements(value: unknown, maxItems = MAX_DENSE_ARRAY_ITEMS): unknown[] {
  if (!isSafeArray(value)) return [];
  const safeMax =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems >= 0
      ? Math.min(Math.floor(maxItems), MAX_DENSE_ARRAY_ITEMS)
      : MAX_DENSE_ARRAY_ITEMS;
  if (safeMax === 0) return [];
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return [];
  }
  const out: unknown[] = [];
  for (let i = 0; i < keys.length && out.length < safeMax; i += 1) {
    const key = keys[i]!;
    if (!isCanonicalArrayIndexKey(key)) continue;
    try {
      if (Object.hasOwn(value, key)) {
        out.push((value as unknown as Record<string, unknown>)[key]);
      }
    } catch {
      // Skip elements whose index getter or Proxy trap throws.
    }
  }
  return out;
}

function normalizeZero(n: number): number {
  return n === 0 ? 0 : n;
}

function toWellFormedUtf16(value: string): string {
  const maybe = value as string & { toWellFormed?: () => string };
  if (typeof maybe.toWellFormed === 'function') {
    return maybe.toWellFormed();
  }
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value.slice(i, i + 2);
        i += 1;
      } else {
        out += '\uFFFD';
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\uFFFD';
    } else {
      out += value[i]!;
    }
  }
  return out;
}

function isWellFormedUtf16(value: string): boolean {
  const maybe = value as string & { isWellFormed?: () => boolean };
  if (typeof maybe.isWellFormed === 'function') {
    return maybe.isWellFormed();
  }
  return toWellFormedUtf16(value) === value;
}

function sliceWellFormedUtf16(value: string, maxUnits: number): string {
  if (!value) return '';
  const safeMax =
    typeof maxUnits === 'number' && Number.isFinite(maxUnits) && maxUnits >= 1
      ? Math.trunc(maxUnits)
      : 500;
  let end = Math.min(value.length, safeMax);
  if (value.length > safeMax && end > 0) {
    const prev = value.charCodeAt(end - 1);
    const next = value.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      end -= 1;
    }
  }
  return toWellFormedUtf16(end < value.length ? value.slice(0, end) : value);
}

function copySafeOwnProperties(source: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of safeOwnKeys(source)) {
    const val = safeGetOwn(source, key);
    if (val !== undefined) {
      setOwnProperty(out, key, val);
    }
  }
  return out;
}

function toNumberOrUndefined(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val)) return normalizeZero(val);
  if (typeof val === 'string') {
    const match = sliceWellFormedUtf16(val, 200)
      .replace(',', '.')
      .match(/(?<![-\d.])(\d+(?:\.\d+)?)/);
    if (match) {
      const parsed = parseFloat(match[1]);
      if (Number.isFinite(parsed)) return normalizeZero(parsed);
    }
  }
  return undefined;
}

function toBoundedNumberOrUndefined(
  val: unknown,
  max: number,
  allowZero = false
): number | undefined {
  if (typeof max !== 'number' || !Number.isFinite(max) || max <= 0) return undefined;
  const num = toNumberOrUndefined(val);
  if (num === undefined) return undefined;
  const minOk = allowZero ? num >= 0 : num > 0;
  if (!minOk || num > max) return undefined;
  return normalizeZero(num);
}

function toBoundedIntOrUndefined(val: unknown, max: number, allowZero = false): number | undefined {
  const num = toBoundedNumberOrUndefined(val, max, allowZero);
  if (num === undefined || !Number.isInteger(num)) return undefined;
  return normalizeZero(num);
}

function sanitizeKeySpecText(val: unknown): string | undefined {
  const str = toStringOrUndefined(val, 160);
  if (!str) return undefined;
  const cleaned = sliceWellFormedUtf16(sanitizeAiGeneratedText(str, 160).trim(), 160).trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function toBooleanOrUndefined(val: unknown): boolean | undefined {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    if (val.length > 64) return undefined;
    const lower = toWellFormedUtf16(val).trim().toLowerCase();
    if (['true', 'yes', 'có', '1', 'supported'].includes(lower)) return true;
    if (['false', 'no', 'không', '0', 'none'].includes(lower)) return false;
  }
  return undefined;
}

function toStringOrUndefined(val: unknown, maxLen = 500): string | undefined {
  const safeMax =
    typeof maxLen === 'number' && Number.isFinite(maxLen) && maxLen >= 1
      ? Math.min(Math.trunc(maxLen), 16_384)
      : 500;
  if (typeof val === 'string') {
    const bounded = sliceWellFormedUtf16(val, Math.min(safeMax * 2, 32_768));
    const cleaned = sliceWellFormedUtf16(
      sanitizeAiGeneratedText(bounded, safeMax).trim(),
      safeMax
    ).trim();
    return cleaned.length > 0 ? cleaned : undefined;
  }
  if (typeof val === 'number' && Number.isFinite(val)) return String(normalizeZero(val));
  return undefined;
}

function sanitizeColorList(val: unknown): string[] | undefined {
  if (!isSafeArray(val)) return undefined;
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const item of denseArrayElements(val, 256)) {
    const str = toStringOrUndefined(item, 80);
    if (str && !seen.has(str)) {
      seen.add(str);
      cleaned.push(str);
      if (cleaned.length >= 32) break;
    }
  }
  return cleaned.length > 0 ? cleaned : undefined;
}

function getOwnProp(obj: unknown, key: string): unknown {
  return safeGetOwn(obj, key);
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
  return isPlainRecord(val) ? val : undefined;
}

/**
 * Extracts token usage counts from a chat-completion response payload safely,
 * reading only own properties and clamping values to bounded non-negative integers.
 */
export function extractSpecEnrichUsage(data: unknown): {
  promptTokens: number;
  completionTokens: number;
} {
  if (!isPlainRecord(data)) {
    return { promptTokens: 0, completionTokens: 0 };
  }
  const usage = getOwnProp(data, 'usage');
  if (!isPlainRecord(usage)) {
    return { promptTokens: 0, completionTokens: 0 };
  }
  return {
    promptTokens:
      toBoundedIntOrUndefined(getOwnProp(usage, 'prompt_tokens'), 10_000_000, true) ?? 0,
    completionTokens:
      toBoundedIntOrUndefined(getOwnProp(usage, 'completion_tokens'), 10_000_000, true) ?? 0,
  };
}

/**
 * Extracts a non-empty `choices[0].message.content` string and token usage from an
 * AI chat-completion response payload, returning `null` if any structural invariant fails.
 */
export function extractSpecEnrichCompletion(data: unknown): {
  content: string;
  promptTokens: number;
  completionTokens: number;
} | null {
  if (!isPlainRecord(data)) return null;
  const { promptTokens, completionTokens } = extractSpecEnrichUsage(data);
  const choices = safeGetOwn(data, 'choices');
  if (!isSafeArray(choices)) return null;
  let firstChoice: unknown;
  try {
    if (!Object.hasOwn(choices, '0')) return null;
    firstChoice = choices[0];
  } catch {
    return null;
  }
  if (!isPlainRecord(firstChoice)) return null;
  const message = safeGetOwn(firstChoice, 'message');
  if (!isPlainRecord(message)) return null;
  const rawContent = safeGetOwn(message, 'content');
  if (typeof rawContent !== 'string') return null;
  const content = sliceWellFormedUtf16(rawContent, MAX_COMPLETION_CONTENT_LEN);
  if (content.trim().length === 0) return null;
  return { content, promptTokens, completionTokens };
}

export interface ExtractedEnrichPayloadFields {
  specifications: ProductSpecifications;
  ramGb: number | undefined;
  storageGb: number | undefined;
  screenSizeInch: number | undefined;
  batteryMah: number | undefined;
  has5g: boolean | undefined;
  rawKeySpecs: Record<string, unknown>;
}

/**
 * Extracts and sanitizes top-level enrichment payload fields using own-property
 * lookups so inherited prototype keys cannot leak into specification outputs.
 */
export function extractEnrichPayloadFields(
  rawParsed: unknown
): ExtractedEnrichPayloadFields | null {
  if (!isPlainPayloadObject(rawParsed)) {
    return null;
  }
  const ownSpecs = getOwnProp(rawParsed, 'specifications');
  const specifications = sanitizeSpecifications(isPlainRecord(ownSpecs) ? ownSpecs : rawParsed);
  // `custom_fields` hold facts a crawler read from the listing (DOS/Rate#1923); a model
  // answer must not add or override them.
  delete specifications.custom_fields;

  const ramGb = toBoundedIntOrUndefined(getOwnProp(rawParsed, 'ram_gb'), 2048);
  const storageGb = toBoundedIntOrUndefined(getOwnProp(rawParsed, 'storage_gb'), 65536);
  const screenSizeInch = toBoundedNumberOrUndefined(getOwnProp(rawParsed, 'screen_size_inch'), 120);
  const batteryMah = toBoundedIntOrUndefined(getOwnProp(rawParsed, 'battery_mah'), 500000);
  const has5g = toBooleanOrUndefined(getOwnProp(rawParsed, 'has_5g'));

  const ownKeySpecs = getOwnProp(rawParsed, 'key_specs');
  const rawKeySpecs = isPlainRecord(ownKeySpecs) ? ownKeySpecs : {};

  return {
    specifications,
    ramGb,
    storageGb,
    screenSizeInch,
    batteryMah,
    has5g,
    rawKeySpecs,
  };
}

/**
 * Extracts the outermost JSON object substring (`{...}`) in O(n) without regex backtracking.
 */
export function extractJsonObjectString(rawContent: string): string {
  if (typeof rawContent !== 'string') return '';
  const trimmed = sliceWellFormedUtf16(rawContent, MAX_COMPLETION_CONTENT_LEN).trim();
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

/**
 * Coerces raw LLM JSON output into strict types matching ProductSpecificationsSchema.
 * Validates each of the 10 Field Groups independently so an invalid field in one group
 * never discards the remaining valid specification groups.
 */
export function sanitizeSpecifications(raw: unknown): ProductSpecifications {
  const root = isPlainPayloadObject(raw) ? raw : undefined;
  if (!root) return {};

  const rawAvailability = asRecord(getOwnProp(root, 'availability'));
  const availabilityParsed = rawAvailability
    ? AvailabilitySchema.safeParse({
        announced: toStringOrUndefined(getOwnProp(rawAvailability, 'announced')),
        status: toStringOrUndefined(getOwnProp(rawAvailability, 'status')),
        prices_msrp: toStringOrUndefined(getOwnProp(rawAvailability, 'prices_msrp')),
      })
    : undefined;

  const rawDesign = asRecord(getOwnProp(root, 'design'));
  const designParsed = rawDesign
    ? DesignSchema.safeParse({
        dimensions: toStringOrUndefined(getOwnProp(rawDesign, 'dimensions')),
        weight_g: toBoundedNumberOrUndefined(getOwnProp(rawDesign, 'weight_g'), 25000),
        materials: toStringOrUndefined(getOwnProp(rawDesign, 'materials')),
        build: toStringOrUndefined(getOwnProp(rawDesign, 'build')),
        resistance: toStringOrUndefined(getOwnProp(rawDesign, 'resistance')),
        biometrics: toStringOrUndefined(getOwnProp(rawDesign, 'biometrics')),
        keys: toStringOrUndefined(getOwnProp(rawDesign, 'keys')),
        colors: sanitizeColorList(getOwnProp(rawDesign, 'colors')),
      })
    : undefined;

  const rawDisplay = asRecord(getOwnProp(root, 'display'));
  const displayParsed = rawDisplay
    ? DisplaySchema.safeParse({
        size_inch: toBoundedNumberOrUndefined(getOwnProp(rawDisplay, 'size_inch'), 120),
        type: toStringOrUndefined(getOwnProp(rawDisplay, 'type')),
        resolution: toStringOrUndefined(getOwnProp(rawDisplay, 'resolution')),
        refresh_rate_hz: toBoundedIntOrUndefined(getOwnProp(rawDisplay, 'refresh_rate_hz'), 1000),
        ppi: toBoundedIntOrUndefined(getOwnProp(rawDisplay, 'ppi'), 5000),
        protection: toStringOrUndefined(getOwnProp(rawDisplay, 'protection')),
        features: toStringOrUndefined(getOwnProp(rawDisplay, 'features')),
      })
    : undefined;

  const rawHardware = asRecord(getOwnProp(root, 'hardware'));
  const hardwareParsed = rawHardware
    ? HardwareSchema.safeParse({
        chipset: toStringOrUndefined(getOwnProp(rawHardware, 'chipset')),
        cpu: toStringOrUndefined(getOwnProp(rawHardware, 'cpu')),
        gpu: toStringOrUndefined(getOwnProp(rawHardware, 'gpu')),
        ram_gb: toBoundedIntOrUndefined(getOwnProp(rawHardware, 'ram_gb'), 2048),
        storage_gb: toBoundedIntOrUndefined(getOwnProp(rawHardware, 'storage_gb'), 65536),
        storage_expansion: toStringOrUndefined(getOwnProp(rawHardware, 'storage_expansion')),
        os: toStringOrUndefined(getOwnProp(rawHardware, 'os')),
      })
    : undefined;

  const rawBattery = asRecord(getOwnProp(root, 'battery'));
  const batteryParsed = rawBattery
    ? BatterySchema.safeParse({
        capacity_mah: toBoundedIntOrUndefined(getOwnProp(rawBattery, 'capacity_mah'), 500000),
        type: toStringOrUndefined(getOwnProp(rawBattery, 'type')),
        charging: toStringOrUndefined(getOwnProp(rawBattery, 'charging')),
        fast_charging_w: toBoundedNumberOrUndefined(
          getOwnProp(rawBattery, 'fast_charging_w'),
          1000,
          true
        ),
        reverse_charging:
          toBooleanOrUndefined(getOwnProp(rawBattery, 'reverse_charging')) ??
          toStringOrUndefined(getOwnProp(rawBattery, 'reverse_charging')),
      })
    : undefined;

  const rawCamera = asRecord(getOwnProp(root, 'camera'));
  const cameraParsed = rawCamera
    ? CameraSchema.safeParse({
        rear_setup: toStringOrUndefined(getOwnProp(rawCamera, 'rear_setup')),
        main_camera: toStringOrUndefined(getOwnProp(rawCamera, 'main_camera')),
        second_camera: toStringOrUndefined(getOwnProp(rawCamera, 'second_camera')),
        third_camera: toStringOrUndefined(getOwnProp(rawCamera, 'third_camera')),
        fourth_camera: toStringOrUndefined(getOwnProp(rawCamera, 'fourth_camera')),
        flash: toStringOrUndefined(getOwnProp(rawCamera, 'flash')),
        video_recording: toStringOrUndefined(getOwnProp(rawCamera, 'video_recording')),
        front_camera: toStringOrUndefined(getOwnProp(rawCamera, 'front_camera')),
      })
    : undefined;

  const rawConnectivity = asRecord(getOwnProp(root, 'connectivity'));
  const connectivityParsed = rawConnectivity
    ? ConnectivitySchema.safeParse({
        bluetooth: toStringOrUndefined(getOwnProp(rawConnectivity, 'bluetooth')),
        wlan: toStringOrUndefined(getOwnProp(rawConnectivity, 'wlan')),
        usb: toStringOrUndefined(getOwnProp(rawConnectivity, 'usb')),
        sensors: toStringOrUndefined(getOwnProp(rawConnectivity, 'sensors')),
        location: toStringOrUndefined(getOwnProp(rawConnectivity, 'location')),
        nfc: toBooleanOrUndefined(getOwnProp(rawConnectivity, 'nfc')),
        other: toStringOrUndefined(getOwnProp(rawConnectivity, 'other')),
      })
    : undefined;

  const rawCellular = asRecord(getOwnProp(root, 'cellular'));
  const cellularParsed = rawCellular
    ? CellularSchema.safeParse({
        has_5g: toBooleanOrUndefined(getOwnProp(rawCellular, 'has_5g')),
        bands_5g: toStringOrUndefined(getOwnProp(rawCellular, 'bands_5g')),
        bands_4g: toStringOrUndefined(getOwnProp(rawCellular, 'bands_4g')),
        bands_3g: toStringOrUndefined(getOwnProp(rawCellular, 'bands_3g')),
        bands_2g: toStringOrUndefined(getOwnProp(rawCellular, 'bands_2g')),
        technology: toStringOrUndefined(getOwnProp(rawCellular, 'technology')),
        data_speed: toStringOrUndefined(getOwnProp(rawCellular, 'data_speed')),
        sim_type: toStringOrUndefined(getOwnProp(rawCellular, 'sim_type')),
        volte: toBooleanOrUndefined(getOwnProp(rawCellular, 'volte')),
        vowifi: toBooleanOrUndefined(getOwnProp(rawCellular, 'vowifi')),
      })
    : undefined;

  const rawMultimedia = asRecord(getOwnProp(root, 'multimedia'));
  const multimediaParsed = rawMultimedia
    ? MultimediaSchema.safeParse({
        loudspeaker: toStringOrUndefined(getOwnProp(rawMultimedia, 'loudspeaker')),
        headphone_jack_35mm: toBooleanOrUndefined(getOwnProp(rawMultimedia, 'headphone_jack_35mm')),
        audio_features: toStringOrUndefined(getOwnProp(rawMultimedia, 'audio_features')),
      })
    : undefined;

  const rawRegulatory = asRecord(getOwnProp(root, 'regulatory'));
  const regulatoryParsed = rawRegulatory
    ? RegulatorySchema.safeParse({
        fcc_approval: toStringOrUndefined(getOwnProp(rawRegulatory, 'fcc_approval')),
        sar_head: toStringOrUndefined(getOwnProp(rawRegulatory, 'sar_head')),
        sar_body: toStringOrUndefined(getOwnProp(rawRegulatory, 'sar_body')),
        sar_simultaneous: toStringOrUndefined(getOwnProp(rawRegulatory, 'sar_simultaneous')),
        certifications: toStringOrUndefined(getOwnProp(rawRegulatory, 'certifications')),
      })
    : undefined;

  // Typed per-category facts (DOS/Rate#1923): sanitized to `CustomFieldsSchema` bounds so
  // one bad entry never fails the whole specification parse below.
  const customFields = sanitizeCustomFields(getOwnProp(root, 'custom_fields'));

  const candidateSpecs: Record<string, unknown> = {
    category_slug: toStringOrUndefined(getOwnProp(root, 'category_slug'), 64),
    ...(customFields ? { custom_fields: customFields } : {}),
    availability: availabilityParsed?.success ? availabilityParsed.data : undefined,
    design: designParsed?.success ? designParsed.data : undefined,
    display: displayParsed?.success ? displayParsed.data : undefined,
    hardware: hardwareParsed?.success ? hardwareParsed.data : undefined,
    battery: batteryParsed?.success ? batteryParsed.data : undefined,
    camera: cameraParsed?.success ? cameraParsed.data : undefined,
    connectivity: connectivityParsed?.success ? connectivityParsed.data : undefined,
    cellular: cellularParsed?.success ? cellularParsed.data : undefined,
    multimedia: multimediaParsed?.success ? multimediaParsed.data : undefined,
    regulatory: regulatoryParsed?.success ? regulatoryParsed.data : undefined,
  };

  for (const extraKey of safePayloadOwnKeys(root)) {
    if (
      extraKey === 'category_slug' ||
      extraKey === 'custom_fields' ||
      (SPEC_FIELD_GROUP_KEYS as readonly string[]).includes(extraKey)
    ) {
      continue;
    }
    const extraRecord = asRecord(safeGetOwn(root, extraKey));
    if (extraRecord) {
      const sanitizedExtra: Record<string, unknown> = {};
      for (const k of safeOwnKeys(extraRecord)) {
        const v = safeGetOwn(extraRecord, k);
        if (typeof v === 'boolean') {
          setOwnProperty(sanitizedExtra, k, v);
        } else if (typeof v === 'number' && Number.isFinite(v)) {
          setOwnProperty(sanitizedExtra, k, normalizeZero(v));
        } else if (typeof v === 'string') {
          const cleanStr = toStringOrUndefined(v);
          if (cleanStr) setOwnProperty(sanitizedExtra, k, cleanStr);
        } else if (isSafeArray(v)) {
          const list = sanitizeColorList(v);
          if (list) setOwnProperty(sanitizedExtra, k, list);
        }
      }
      if (Object.keys(sanitizedExtra).length > 0) {
        setOwnProperty(candidateSpecs, extraKey, sanitizedExtra);
      }
    }
  }

  const parsed = ProductSpecificationsSchema.safeParse(candidateSpecs);
  return parsed.success ? parsed.data : {};
}

const SPEC_FIELD_GROUP_KEYS = [
  'availability',
  'design',
  'display',
  'hardware',
  'battery',
  'camera',
  'connectivity',
  'cellular',
  'multimedia',
  'regulatory',
] as const;

/**
 * One spec group of `mergeProductSpecifications`. A group either side has stays, as `{}`
 * when no field holds a value: the spec audit and publish-masters require the group, and a
 * listing no source describes now often has an empty battery, display, hardware or
 * connectivity group (DOS/Rate#1792). Only a group neither side has is left out.
 */
function mergeSpecGroupRecord(
  baseGroup: Record<string, unknown> | undefined,
  incomingGroup: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  const safeBase = asRecord(baseGroup);
  const safeIncoming = asRecord(incomingGroup);
  if (!safeBase && !safeIncoming) return undefined;
  const merged: Record<string, unknown> = {};
  const applyGroup = (group: Record<string, unknown> | undefined): void => {
    if (!group) return;
    for (const k of safeOwnKeys(group)) {
      const v = safeGetOwn(group, k);
      if (v === undefined || v === null) continue;
      if (typeof v === 'string') {
        const clean = toWellFormedUtf16(v);
        if (clean.trim().length > 0) {
          setOwnProperty(merged, k, clean);
        }
        continue;
      }
      if (typeof v === 'number') {
        if (Number.isFinite(v)) {
          setOwnProperty(merged, k, normalizeZero(v));
        }
        continue;
      }
      if (typeof v === 'boolean') {
        setOwnProperty(merged, k, v);
        continue;
      }
      if (isSafeArray(v)) {
        const dense = denseArrayElements(v);
        if (dense.length > 0) setOwnProperty(merged, k, dense);
        continue;
      }
      setOwnProperty(merged, k, v);
    }
  };
  applyGroup(safeBase);
  applyGroup(safeIncoming);
  return merged;
}

/**
 * Deep-merges two 10-Field-Group `ProductSpecifications` objects without allowing
 * `undefined`, `null`, or empty incoming fields to overwrite defined base fields.
 */
/** Key specs without the per-size ones (storage, RAM), for an Item-level answer. */
function withoutSizeKeySpecs(keySpecs: Record<string, string>): Record<string, string> {
  const rest: Record<string, string> = {};
  for (const k of safeOwnKeys(keySpecs)) {
    if (k === 'storage' || k === 'ram') continue;
    const v = safeGetOwn(keySpecs, k);
    if (typeof v === 'string') {
      setOwnProperty(rest, k, v);
    }
  }
  return rest;
}

export function mergeProductSpecifications(
  base: unknown,
  incoming: unknown,
  colorsOverride?: readonly string[] | null
): ProductSpecifications {
  const safeBase = sanitizeSpecifications(base) as Record<string, unknown>;
  const safeIncoming = sanitizeSpecifications(incoming) as Record<string, unknown>;
  const mergedRaw: Record<string, unknown> = {};

  const mergedCategorySlug =
    toStringOrUndefined(safeGetOwn(safeIncoming, 'category_slug')) ??
    toStringOrUndefined(safeGetOwn(safeBase, 'category_slug'));
  if (mergedCategorySlug) {
    setOwnProperty(mergedRaw, 'category_slug', mergedCategorySlug);
  }

  // Per key: an incoming value replaces the base value, base keys are never dropped
  // (DOS/Rate#1923).
  const mergedCustomFields = mergeCustomFields(
    safeGetOwn(safeBase, 'custom_fields'),
    safeGetOwn(safeIncoming, 'custom_fields')
  );
  if (mergedCustomFields) {
    setOwnProperty(mergedRaw, 'custom_fields', mergedCustomFields);
  }

  for (const key of SPEC_FIELD_GROUP_KEYS) {
    const mergedGroup = mergeSpecGroupRecord(
      asRecord(safeGetOwn(safeBase, key)),
      asRecord(safeGetOwn(safeIncoming, key))
    );
    if (mergedGroup) {
      setOwnProperty(mergedRaw, key, mergedGroup);
    }
  }

  for (const key of new Set([...safeOwnKeys(safeBase), ...safeOwnKeys(safeIncoming)])) {
    if (
      key === 'category_slug' ||
      key === 'custom_fields' ||
      (SPEC_FIELD_GROUP_KEYS as readonly string[]).includes(key)
    ) {
      continue;
    }
    const mergedExtra = mergeSpecGroupRecord(
      asRecord(safeGetOwn(safeBase, key)),
      asRecord(safeGetOwn(safeIncoming, key))
    );
    if (mergedExtra) {
      setOwnProperty(mergedRaw, key, mergedExtra);
    }
  }

  const cleanColors = sanitizeColorList(colorsOverride) ?? [];
  if (cleanColors.length > 0) {
    const mergedDesign = copySafeOwnProperties(asRecord(safeGetOwn(mergedRaw, 'design')));
    setOwnProperty(mergedDesign, 'colors', cleanColors);
    setOwnProperty(mergedRaw, 'design', mergedDesign);
  }

  // Bluetooth as the version only, so no writer puts profile names back (DOS/Rate#1955).
  return withBluetoothVersionOnly(
    sanitizeSpecifications(mergedRaw) as Record<string, unknown>
  ) as ProductSpecifications;
}

const SPEC_GROUP_SCHEMA_HINTS: Readonly<Record<SpecGroupKey, string>> = {
  availability: `    "availability": {
      "announced": "string (month and year the maker announced it)",
      "status": "string (market status the source states)",
      "prices_msrp": "string (launch prices with currency, as the source states them)"
    }`,
  design: `    "design": {
      "dimensions": "string (height x width x depth in mm)",
      "weight_g": number,
      "materials": "string (front, back and frame materials)",
      "build": "string",
      "resistance": "string (IP or water rating with its depth and duration)",
      "biometrics": "string (fingerprint or face unlock type)",
      "keys": "string (physical buttons)",
      "colors": ["string"]
    }`,
  display: `    "display": {
      "size_inch": number,
      "type": "string (panel technology, refresh rate, HDR formats, peak brightness)",
      "resolution": "string (width x height in pixels, aspect ratio)",
      "refresh_rate_hz": number,
      "ppi": number,
      "protection": "string (cover glass name)",
      "features": "string (display features)"
    }`,
  hardware: `    "hardware": {
      "chipset": "string (chip name and process node)",
      "cpu": "string (core count, clocks and core types)",
      "gpu": "string (GPU name)",
      "ram_gb": number,
      "storage_gb": number,
      "storage_expansion": "string (memory card slot type and maximum size, or that the maker states it has none)",
      "os": "string (operating system and version the model ships with, and the maker's interface)"
    }`,
  battery: `    "battery": {
      "capacity_mah": number,
      "type": "string (battery chemistry and capacity)",
      "charging": "string (wired, wireless and reverse charging wattages and standards)",
      "fast_charging_w": number,
      "reverse_charging": boolean
    }`,
  camera: `    "camera": {
      "rear_setup": "string (number of rear cameras, e.g. 'Triple Camera')",
      "main_camera": "string (megapixels, aperture, focal length, focus and stabilization)",
      "second_camera": "string (megapixels, aperture, focal length, field of view)",
      "third_camera": "string (megapixels, aperture, focal length, optical zoom)",
      "fourth_camera": "string (only when the model has one: megapixels, aperture, focal length, optical zoom)",
      "flash": "string (flash type)",
      "video_recording": "string (resolutions with frame rates, video HDR formats)",
      "front_camera": "string (megapixels, aperture, focal length, focus)"
    }`,
  connectivity: `    "connectivity": {
      "bluetooth": "string (Bluetooth version and profiles or codecs)",
      "wlan": "string (Wi-Fi standards and bands)",
      "usb": "string (port type, USB version, video out)",
      "sensors": "string (sensors the maker lists)",
      "location": "string (satellite systems the maker lists)",
      "nfc": boolean,
      "other": "string (other connectivity features)"
    }`,
  cellular: `    "cellular": {
      "has_5g": boolean,
      "bands_5g": "string (the 5G NR bands the maker lists for this model)",
      "bands_4g": "string (the LTE bands or category the maker lists for this model)",
      "technology": "string (network technologies the maker lists)",
      "data_speed": "string (data standards the maker lists)",
      "sim_type": "string (SIM slots and eSIM support)",
      "volte": boolean,
      "vowifi": boolean
    }`,
  multimedia: `    "multimedia": {
      "loudspeaker": "string (speaker setup)",
      "headphone_jack_35mm": boolean,
      "audio_features": "string (audio formats and features)"
    }`,
  regulatory: `    "regulatory": {
      "fcc_approval": "string",
      "sar_head": "string (head SAR in W/kg)",
      "sar_body": "string (body SAR in W/kg)",
      "certifications": "string (certifications the source lists for this model)"
    }`,
};

/** Order of the groups in the prompt schema (the order the original single schema used). */
const SPEC_GROUP_SCHEMA_ORDER: readonly SpecGroupKey[] = [
  'availability',
  'design',
  'display',
  'hardware',
  'battery',
  'camera',
  'connectivity',
  'cellular',
  'multimedia',
  'regulatory',
];

const KEY_SPEC_SCHEMA_HINTS: Readonly<Record<KeySpecKey, string>> = {
  screen: '    "screen": "string (short summary: size in inches and panel type)"',
  chip: '    "chip": "string (short summary: chip name)"',
  camera: `    "camera": "string (short summary: rear camera megapixels joined by ' + ')"`,
  battery: '    "battery": "string (short summary: capacity in mAh and wired wattage)"',
  storage: '    "storage": "string (storage with unit)"',
  ram: '    "ram": "string (RAM with unit)"',
};

const KEY_SPEC_SCHEMA_ORDER: readonly KeySpecKey[] = [
  'screen',
  'chip',
  'camera',
  'battery',
  'storage',
  'ram',
];

/** A group hint without the field lines the category does not have (earbuds: no RAM or GPU). */
function withoutHiddenFields(block: string, hidden: readonly string[]): string {
  if (hidden.length === 0) return block;
  const lines = block.split('\n');
  const head = lines[0]!;
  const tail = lines[lines.length - 1]!;
  const fields = lines
    .slice(1, -1)
    .filter(line => !hidden.some(field => line.trimStart().startsWith(`"${field}":`)))
    .map(line => line.replace(/,$/, ''));
  return [head, fields.join(',\n'), tail].filter(Boolean).join('\n');
}

/**
 * The schema the prompt asks for, narrowed to what the category has. The old prompt asked
 * every category for all ten groups plus phone-only flat fields, and the importer dropped
 * the groups the category lacks afterwards, so the model wrote (and was billed for)
 * answers that were thrown away (DOS/Rate#1956). A phone, tablet or laptop (and an unknown
 * category) still gets the full schema, byte for byte.
 */
export function buildSchemaHint(categorySlug: string | null | undefined): string {
  const template = getCategorySpecTemplate(categorySlug);
  const flat: string[] = [];
  if (template.ram) flat.push('  "ram_gb": number');
  if (template.storage) flat.push('  "storage_gb": number');
  if (template.screen) flat.push('  "screen_size_inch": number');
  if (template.groups.includes('battery')) flat.push('  "battery_mah": number');
  if (template.has5g) flat.push('  "has_5g": boolean');
  const groups = SPEC_GROUP_SCHEMA_ORDER.filter(g => template.groups.includes(g)).map(g =>
    withoutHiddenFields(SPEC_GROUP_SCHEMA_HINTS[g], template.hiddenFields[g] ?? [])
  );
  const parts = [...flat, `  "specifications": {\n${groups.join(',\n')}\n  }`];
  const keySpecs = KEY_SPEC_SCHEMA_ORDER.filter(k => template.keySpecs.includes(k)).map(
    k => KEY_SPEC_SCHEMA_HINTS[k]
  );
  if (keySpecs.length > 0) parts.push(`  "key_specs": {\n${keySpecs.join(',\n')}\n  }`);
  return `{\n${parts.join(',\n')}\n}`;
}

export const MAX_SPEC_CACHE_ENTRIES = 250;

export function cloneAiEnrichmentResponse(res: AiEnrichmentResponse): AiEnrichmentResponse {
  const safeRes = isPlainRecord(res) ? res : ({} as Record<string, unknown>);
  const rawKeySpecs = asRecord(safeGetOwn(safeRes, 'key_specs')) ?? {};
  const sanitizedKeySpecs: Record<string, string> = {};
  for (const k of safeOwnKeys(rawKeySpecs)) {
    const cleanVal = sanitizeKeySpecText(safeGetOwn(rawKeySpecs, k));
    if (cleanVal) {
      setOwnProperty(sanitizedKeySpecs, k, cleanVal);
    }
  }
  const parsedKeySpecs = KeySpecsSchema.safeParse(sanitizedKeySpecs);
  return {
    ram_gb: toBoundedIntOrUndefined(safeGetOwn(safeRes, 'ram_gb'), 2048) ?? null,
    storage_gb: toBoundedIntOrUndefined(safeGetOwn(safeRes, 'storage_gb'), 65536) ?? null,
    screen_size_inch:
      toBoundedNumberOrUndefined(safeGetOwn(safeRes, 'screen_size_inch'), 120) ?? null,
    battery_mah: toBoundedIntOrUndefined(safeGetOwn(safeRes, 'battery_mah'), 500000) ?? null,
    has_5g: toBooleanOrUndefined(safeGetOwn(safeRes, 'has_5g')),
    specifications: sanitizeSpecifications(safeGetOwn(safeRes, 'specifications')),
    key_specs: parsedKeySpecs.success ? parsedKeySpecs.data : {},
  };
}

/**
 * Provider-Agnostic AI Spec Enricher
 * Populates the 10 Field Groups (PhoneArena structure + GSMArena depth) for any mobile device.
 * Supports: OpenAI, DOS-AI Gateway, Gemini, DeepSeek, Groq, OpenRouter, Ollama (or any OpenAI-compatible API).
 */
export function trimTrailingSlashes(rawUrl: string): string {
  if (typeof rawUrl !== 'string') return '';
  let end = rawUrl.length;
  while (end > 0 && rawUrl.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === rawUrl.length ? rawUrl : rawUrl.slice(0, end);
}

export function resolveValidHttpBaseUrl(candidateUrl: string, fallbackUrl: string): string {
  const isValidHttpBase = (urlStr: string): boolean => {
    if (
      !urlStr ||
      urlStr.length > 512 ||
      !isWellFormedUtf16(urlStr) ||
      /\p{Cc}/u.test(urlStr) ||
      /\s/.test(urlStr)
    ) {
      return false;
    }
    try {
      const parsed = new URL(urlStr);
      return (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        Boolean(parsed.hostname) &&
        !parsed.hostname.startsWith('.') &&
        !parsed.hostname.endsWith('.') &&
        !parsed.hostname.includes('..') &&
        parsed.username === '' &&
        parsed.password === '' &&
        parsed.search === '' &&
        parsed.hash === ''
      );
    } catch {
      return false;
    }
  };
  const cleaned = trimTrailingSlashes(typeof candidateUrl === 'string' ? candidateUrl.trim() : '');
  if (isValidHttpBase(cleaned)) {
    return cleaned;
  }
  const cleanedFallback = trimTrailingSlashes(
    typeof fallbackUrl === 'string' ? fallbackUrl.trim() : ''
  );
  return isValidHttpBase(cleanedFallback) ? cleanedFallback : 'https://api.openai.com/v1';
}

/** Maximum AI HTTP JSON response size in bytes (2 MiB) to prevent unbounded memory growth. */
export const MAX_AI_RESPONSE_BYTES = 2 * 1024 * 1024;
/** Maximum AI HTTP error snippet size in bytes (16 KiB) read for diagnostics. */
export const MAX_AI_ERROR_BODY_BYTES = 16 * 1024;

/** Error thrown when an HTTP response body exceeds its configured byte cap. */
export class ResponseSizeLimitError extends Error {
  constructor(maxBytes: number) {
    super(`Response body exceeds maximum allowed size (${maxBytes} bytes)`);
    this.name = 'ResponseSizeLimitError';
  }
}

const releasedResponseBodies = new WeakSet<object>();

/** Releases an unread HTTP response body stream so keep-alive sockets do not leak. */
export function releaseResponseBody(
  res: { body?: { cancel?: () => unknown } | null } | null | undefined
): void {
  try {
    if (!res || typeof res !== 'object') return;
    if (releasedResponseBodies.has(res)) return;
    releasedResponseBodies.add(res);
    const result = res.body?.cancel?.();
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(result).catch(() => {});
    }
  } catch {
    // Ignore stream cleanup failures on unread responses.
  }
}

function createAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  return new DOMException('The operation was aborted.', 'AbortError');
}

function toUint8ArrayChunk(rawChunk: unknown): Uint8Array {
  if (rawChunk instanceof Uint8Array) {
    return rawChunk;
  }
  if (ArrayBuffer.isView(rawChunk)) {
    return new Uint8Array(rawChunk.buffer, rawChunk.byteOffset, rawChunk.byteLength);
  }
  if (rawChunk instanceof ArrayBuffer) {
    return new Uint8Array(rawChunk);
  }
  if (typeof rawChunk === 'string') {
    return new TextEncoder().encode(rawChunk);
  }
  return new Uint8Array(0);
}

/**
 * Reads an HTTP response body as UTF-8 text while enforcing a strict byte cap
 * and honouring an active AbortSignal through body consumption.
 * Cancels the underlying body stream on oversize, abort, or read failure.
 */
export async function readResponseTextBounded(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
  options: { readonly truncateOnLimit?: boolean } = {}
): Promise<string> {
  const truncateOnLimit = options.truncateOnLimit === true;
  if (signal?.aborted) {
    releaseResponseBody(response);
    throw createAbortError(signal);
  }

  if (!truncateOnLimit && response.headers && typeof response.headers.get === 'function') {
    const rawContentLength = response.headers.get('content-length');
    if (rawContentLength !== null && /^\s*\d+\s*$/.test(rawContentLength)) {
      const declaredBytes = Number(rawContentLength.trim());
      if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
        releaseResponseBody(response);
        throw new ResponseSizeLimitError(maxBytes);
      }
    }
  }

  const stream = response.body as { getReader?: () => ReadableStreamDefaultReader<unknown> } | null;
  if (stream && typeof stream.getReader === 'function') {
    const reader = stream.getReader();
    if (!reader || typeof reader.read !== 'function') {
      try {
        if (reader && typeof reader.cancel === 'function') {
          void Promise.resolve(reader.cancel()).catch(() => {});
        }
      } catch {
        // Ignore stream cancel errors during cleanup.
      }
      try {
        if (reader && typeof reader.releaseLock === 'function') {
          reader.releaseLock();
        }
      } catch {
        // Ignore lock release errors on malformed readers.
      }
      releaseResponseBody(response);
      return '';
    }
    let readerCancelled = false;
    let usedReaderCancel = false;
    const cancelReaderBestEffort = (reason?: unknown): void => {
      if (readerCancelled) return;
      readerCancelled = true;
      try {
        if (typeof reader.cancel === 'function') {
          const cancelResult = reader.cancel(reason);
          usedReaderCancel = true;
          void Promise.resolve(cancelResult).catch(() => {});
        }
      } catch {
        // Ignore stream cancel errors during cleanup.
      }
    };
    let onAbort: (() => void) | null = null;
    const abortPromise = signal
      ? new Promise<never>((_, reject) => {
          onAbort = () => {
            const err = createAbortError(signal);
            reject(err);
            cancelReaderBestEffort(err);
          };
          if (signal.aborted) {
            onAbort();
          } else {
            signal.addEventListener('abort', onAbort, { once: true });
          }
        })
      : null;
    void abortPromise?.catch(() => {});

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let exceededLimit = false;
    let truncated = false;
    let malformedStep = false;
    let caughtError = false;
    try {
      while (true) {
        const readPromise = Promise.resolve(reader.read());
        void readPromise.catch(() => {});
        const step = abortPromise
          ? await Promise.race([readPromise, abortPromise])
          : await readPromise;
        if (signal?.aborted) {
          throw createAbortError(signal);
        }
        if (typeof step !== 'object' || step === null || Array.isArray(step)) {
          malformedStep = true;
          const malformedErr = new Error('HTTP response stream reader returned a malformed step.');
          cancelReaderBestEffort(malformedErr);
          throw malformedErr;
        }
        if (step.done) break;
        const chunk = toUint8ArrayChunk(step.value);
        if (chunk.byteLength === 0) continue;
        if (totalBytes + chunk.byteLength > maxBytes) {
          if (truncateOnLimit) {
            const remaining = maxBytes - totalBytes;
            if (remaining > 0) {
              chunks.push(chunk.subarray(0, remaining));
              totalBytes += remaining;
            }
            truncated = true;
            break;
          }
          exceededLimit = true;
          break;
        }
        chunks.push(chunk);
        totalBytes += chunk.byteLength;
      }

      if (exceededLimit) {
        const limitErr = new ResponseSizeLimitError(maxBytes);
        cancelReaderBestEffort(limitErr);
        throw limitErr;
      }
      if (truncated) {
        cancelReaderBestEffort();
      }
    } catch (err) {
      caughtError = true;
      cancelReaderBestEffort(err);
      if (
        signal?.aborted &&
        !(err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'))
      ) {
        throw createAbortError(signal);
      }
      throw err;
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      try {
        if (typeof reader.releaseLock === 'function') {
          reader.releaseLock();
        }
      } catch {
        // Ignore if reader lock was already released.
      }
      if ((exceededLimit || truncated || malformedStep || caughtError) && !usedReaderCancel) {
        releaseResponseBody(response);
      }
    }

    if (totalBytes === 0) return '';
    if (chunks.length === 1) {
      return new TextDecoder('utf-8', { fatal: false }).decode(chunks[0]);
    }
    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder('utf-8', { fatal: false }).decode(combined);
  }

  if (typeof response.text === 'function') {
    let bodyReleased = false;
    const releaseOnce = (): void => {
      if (bodyReleased) return;
      bodyReleased = true;
      releaseResponseBody(response);
    };
    let onAbort: (() => void) | null = null;
    const abortPromise = signal
      ? new Promise<never>((_, reject) => {
          onAbort = () => {
            releaseOnce();
            reject(createAbortError(signal));
          };
          if (signal.aborted) {
            onAbort();
          } else {
            signal.addEventListener('abort', onAbort, { once: true });
          }
        })
      : null;
    void abortPromise?.catch(() => {});

    try {
      const textPromise = Promise.resolve(response.text());
      void textPromise.catch(() => {});
      const text = abortPromise
        ? await Promise.race([textPromise, abortPromise])
        : await textPromise;
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      if (typeof text !== 'string') {
        throw new TypeError('HTTP response text() must return a string.');
      }
      const bytes = new TextEncoder().encode(text);
      if (bytes.byteLength > maxBytes) {
        if (truncateOnLimit) {
          return new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, maxBytes));
        }
        throw new ResponseSizeLimitError(maxBytes);
      }
      return text;
    } catch (err) {
      if (
        signal?.aborted &&
        !(err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'))
      ) {
        throw createAbortError(signal);
      }
      throw err;
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      releaseOnce();
    }
  }

  releaseResponseBody(response);
  return '';
}

/**
 * Reads and parses an HTTP JSON response body while enforcing a strict byte cap
 * and honouring an active AbortSignal through body consumption.
 */
export async function readResponseJsonBounded(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal
): Promise<unknown> {
  const hasStreamReader =
    Boolean(response.body) &&
    typeof (response.body as { getReader?: unknown }).getReader === 'function';
  if (hasStreamReader || typeof response.text === 'function') {
    const rawText = await readResponseTextBounded(response, maxBytes, signal);
    return JSON.parse(rawText) as unknown;
  }

  if (typeof response.json === 'function') {
    if (signal?.aborted) {
      releaseResponseBody(response);
      throw createAbortError(signal);
    }
    if (response.headers && typeof response.headers.get === 'function') {
      const rawContentLength = response.headers.get('content-length');
      if (rawContentLength !== null && /^\s*\d+\s*$/.test(rawContentLength)) {
        const declaredBytes = Number(rawContentLength.trim());
        if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
          releaseResponseBody(response);
          throw new ResponseSizeLimitError(maxBytes);
        }
      }
    }
    let bodyReleased = false;
    const releaseOnce = (): void => {
      if (bodyReleased) return;
      bodyReleased = true;
      releaseResponseBody(response);
    };
    let onAbort: (() => void) | null = null;
    const abortPromise = signal
      ? new Promise<never>((_, reject) => {
          onAbort = () => {
            releaseOnce();
            reject(createAbortError(signal));
          };
          if (signal.aborted) {
            onAbort();
          } else {
            signal.addEventListener('abort', onAbort, { once: true });
          }
        })
      : null;
    void abortPromise?.catch(() => {});
    try {
      const jsonPromise = Promise.resolve(response.json());
      void jsonPromise.catch(() => {});
      const parsed = abortPromise
        ? await Promise.race([jsonPromise, abortPromise])
        : await jsonPromise;
      if (signal?.aborted) {
        throw createAbortError(signal);
      }
      let serialized: string | undefined;
      try {
        serialized = JSON.stringify(parsed);
      } catch {
        throw new SyntaxError('HTTP response JSON payload could not be serialized.');
      }
      if (typeof serialized !== 'string') {
        throw new SyntaxError('HTTP response JSON payload could not be serialized.');
      }
      if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
        throw new ResponseSizeLimitError(maxBytes);
      }
      return parsed;
    } catch (err) {
      if (
        signal?.aborted &&
        !(err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'))
      ) {
        throw createAbortError(signal);
      }
      throw err;
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      releaseOnce();
    }
  }

  releaseResponseBody(response);
  throw new SyntaxError('HTTP response has no readable JSON body');
}

export class AiSpecEnricher {
  private provider: SupportedAiProvider;
  private apiKey: string;
  private baseUrl: string;
  private model: string;
  private timeoutMs: number;
  private temperature: number;
  private memoryCache = new Map<string, AiEnrichmentResponse>();
  /** Calls in flight by cache key, so a concurrent identical request shares one call. */
  private inflight = new Map<string, Promise<AiEnrichmentResponse | null>>();
  private usage: AiEnrichmentUsage = {
    calls: 0,
    cacheHits: 0,
    sharedInflight: 0,
    skippedNotApplicable: 0,
    promptTokens: 0,
    completionTokens: 0,
  };

  constructor(config: AiSpecEnricherConfig = {}) {
    const safeConfig = isPlainRecord(config) ? config : {};
    const cfgProvider = safeGetOwn(safeConfig, 'provider');
    this.provider = this.resolveProvider(
      typeof cfgProvider === 'string' ? (cfgProvider as SupportedAiProvider) : undefined
    );
    const defaults = PROVIDER_DEFAULTS[this.provider];

    const cfgApiKey = safeGetOwn(safeConfig, 'apiKey');
    const rawApiKey = typeof cfgApiKey === 'string' ? cfgApiKey : this.resolveApiKey(this.provider);
    const cleanedApiKey = sliceWellFormedUtf16(rawApiKey.replace(/\p{Cc}+/gu, '').trim(), 512);
    this.apiKey = cleanedApiKey && !/\s/.test(cleanedApiKey) ? cleanedApiKey : '';

    const cfgBaseUrl = safeGetOwn(safeConfig, 'baseUrl');
    this.baseUrl = resolveValidHttpBaseUrl(
      (typeof cfgBaseUrl === 'string' ? cfgBaseUrl : '') ||
        process.env.AI_BASE_URL ||
        process.env.DOS_AI_BASE_URL ||
        process.env.OPENAI_BASE_URL ||
        defaults.baseUrl,
      defaults.baseUrl
    );

    const cfgModel = safeGetOwn(safeConfig, 'model');
    const rawModelCandidate =
      (typeof cfgModel === 'string' && cfgModel.replace(/\p{Cc}+/gu, '').trim()) ||
      (process.env.AI_MODEL || '').replace(/\p{Cc}+/gu, '').trim() ||
      (process.env.OPENAI_MODEL || '').replace(/\p{Cc}+/gu, '').trim() ||
      '';
    this.model = sliceWellFormedUtf16(rawModelCandidate, 128) || defaults.defaultModel;

    const cfgTimeout = safeGetOwn(safeConfig, 'timeoutMs');
    const rawTimeout =
      typeof cfgTimeout === 'boolean'
        ? Number.NaN
        : typeof cfgTimeout === 'number'
          ? cfgTimeout
          : cfgTimeout === undefined
            ? Number(process.env.AI_TIMEOUT_MS || 25000)
            : Number.NaN;
    this.timeoutMs =
      Number.isFinite(rawTimeout) && rawTimeout >= 1000 && rawTimeout <= 120000
        ? Math.round(rawTimeout)
        : 25000;

    const cfgTemp = safeGetOwn(safeConfig, 'temperature');
    const rawTemp =
      typeof cfgTemp === 'boolean'
        ? Number.NaN
        : typeof cfgTemp === 'number'
          ? cfgTemp
          : cfgTemp === undefined
            ? 0.1
            : Number.NaN;
    this.temperature =
      Number.isFinite(rawTemp) && rawTemp >= 0 && rawTemp <= 2 ? normalizeZero(rawTemp) : 0.1;
  }

  private resolveProvider(explicit?: SupportedAiProvider): SupportedAiProvider {
    if (typeof explicit === 'string' && Object.hasOwn(PROVIDER_DEFAULTS, explicit)) {
      return explicit as SupportedAiProvider;
    }
    const envProvider = (process.env.AI_PROVIDER || '').trim().toLowerCase();
    if (envProvider && Object.hasOwn(PROVIDER_DEFAULTS, envProvider)) {
      return envProvider as SupportedAiProvider;
    }

    if (process.env.DOS_AI_API_KEY || process.env.DOS_AI_BASE_URL) return 'dos-ai';
    if (process.env.OPENAI_API_KEY) return 'openai';
    if (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY) return 'gemini';
    if (process.env.DEEPSEEK_API_KEY) return 'deepseek';
    if (process.env.GROQ_API_KEY) return 'groq';
    if (process.env.OPENROUTER_API_KEY) return 'openrouter';
    return 'openai';
  }

  private resolveApiKey(provider: SupportedAiProvider): string {
    const keys = PROVIDER_DEFAULTS[provider].envKeys;
    for (const k of keys) {
      const val = process.env[k];
      if (typeof val === 'string') {
        const cleaned = val
          .replace(/\p{Cc}+/gu, '')
          .trim()
          .slice(0, 512);
        if (cleaned.length > 0 && !/\s/.test(cleaned)) return cleaned;
      }
    }
    return '';
  }

  /**
   * Returns true if the enricher has credentials (or uses local Ollama)
   */
  public isConfigured(): boolean {
    if (this.provider === 'ollama') return true;
    return this.apiKey.length > 0;
  }

  public getProviderInfo(): {
    provider: SupportedAiProvider;
    model: string;
    baseUrl: string;
    configured: boolean;
  } {
    return {
      provider: this.provider,
      model: this.model,
      baseUrl: this.baseUrl,
      configured: this.isConfigured(),
    };
  }

  /** Provider calls, avoided calls and reported tokens since this enricher was created. */
  public getUsage(): AiEnrichmentUsage {
    return { ...this.usage };
  }

  public getCacheSize(): number {
    return this.memoryCache.size;
  }

  /**
   * Builds the system & user prompts referencing PhoneArena 10-Field-Group structure and GSMArena technical accuracy.
   * The schema hints describe a value's format only: an example value ("Android 14",
   * "SA/NSA/Sub6", "Không hỗ trợ thẻ nhớ") was copied into listings no source describes, and
   * the model leaves a field out when no source states it (DOS/Rate#1792).
   */
  private buildPrompts(
    brand: string,
    model: string,
    storageGb: number | null,
    ramGb: number | null,
    rawTitle?: string,
    rawDescription?: string,
    categorySlug: string = 'smartphones'
  ): { systemPrompt: string; userPrompt: string } {
    const groupCount = getCategorySpecTemplate(categorySlug).groups.length;
    const systemPrompt = `You are a hardware specification database expert with authoritative knowledge of PhoneArena and GSMArena device specifications.
Your job is to return accurate technical specifications for a consumer tech device, only as sources state them, structured into the ${groupCount} standard PhoneArena Field Groups (with GSMArena technical precision).

RULES:
1. Return ONLY a valid JSON object matching the exact schema below. Do not wrap in markdown code fences.
2. Numeric fields (size_inch, refresh_rate_hz, ppi, ram_gb, storage_gb, capacity_mah, fast_charging_w, weight_g) MUST be JSON numbers (e.g. 6.7, 120, 5000), not strings with units.
3. Boolean fields (has_5g, nfc, volte, vowifi, headphone_jack_35mm) MUST be JSON booleans (true or false).
4. Separate cameras clearly following PhoneArena structure: main_camera, second_camera (ultrawide), third_camera (telephoto/macro), fourth_camera (periscope if present), front_camera.
5. Keep descriptive text concise, accurate, and readable for Vietnamese & international users.
6. Omit groups and fields the device category does not have. Earbuds have no display, RAM, storage, camera or cellular network: put their audio chip in hardware.chipset, their codecs in connectivity.bluetooth, and their drivers and ANC in multimedia.audio_features, never in display or camera fields. Smartwatches have no camera, and a cellular watch is LTE unless the model really supports 5G.
7. Leave a field out when neither the listing nor the maker's or GSMArena's page for this exact model states it. Never fill a field with a typical value for the category or brand (an OS version, a memory-card answer, a 5G band list, a battery chemistry, a certification list): an empty field is correct, a guessed one is wrong.
8. The schema hints below describe the format of each value. They are not values to copy.

REQUIRED JSON SCHEMA:
${buildSchemaHint(categorySlug)}`;

    const safeCat = (categorySlug || 'smartphones').trim().toLowerCase() || 'smartphones';
    const userPrompt = [
      `Target Device (${safeCat}):`,
      `- Category: ${safeCat}`,
      `- Brand: ${brand}`,
      `- Model: ${model}`,
      storageGb !== null ? `- Variant Storage: ${storageGb}GB` : null,
      ramGb !== null ? `- Variant RAM: ${ramGb}GB` : null,
      rawTitle ? `- Crawled Listing Title: ${rawTitle}` : null,
      rawDescription
        ? `- Crawled Description Excerpt: ${sliceWellFormedUtf16(rawDescription, 500)}`
        : null,
      ``,
      `Return the ${groupCount} Field Groups JSON specification for "${brand} ${model}" (${storageGb ? `${storageGb}GB` : 'Standard'}), with only the values a source states for this exact model and every other field left out.`,
    ]
      .filter(Boolean)
      .join('\n');

    return { systemPrompt, userPrompt };
  }

  private setCacheEntry(cacheKey: string, value: AiEnrichmentResponse): void {
    if (this.memoryCache.has(cacheKey)) {
      this.memoryCache.delete(cacheKey);
    }
    while (this.memoryCache.size >= MAX_SPEC_CACHE_ENTRIES) {
      const oldestKey = this.memoryCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.memoryCache.delete(oldestKey);
    }
    this.memoryCache.set(cacheKey, cloneAiEnrichmentResponse(value));
  }

  /**
   * Calls the configured LLM endpoint and parses the structured JSON specs
   */
  public async fetchSpecsFromAi(params: {
    brand: string;
    model: string;
    storageGb: number | null;
    ramGb: number | null;
    rawTitle?: string;
    rawDescription?: string;
    categorySlug?: string;
    /** The category came from the title, not a stored value: never skip on it. */
    categoryGuessed?: boolean;
  }): Promise<AiEnrichmentResponse | null> {
    if (!isPlainRecord(params)) return null;
    const rawBrand = safeGetOwn(params, 'brand');
    const rawModel = safeGetOwn(params, 'model');
    const rawTitleVal = safeGetOwn(params, 'rawTitle');
    const rawDescVal = safeGetOwn(params, 'rawDescription');
    const rawCatSlugVal = safeGetOwn(params, 'categorySlug');
    const rawCategoryGuessed = safeGetOwn(params, 'categoryGuessed');
    const rawStorageGb = safeGetOwn(params, 'storageGb');
    const rawRamGb = safeGetOwn(params, 'ramGb');

    const cleanBrand =
      typeof rawBrand === 'string'
        ? sliceWellFormedUtf16(rawBrand.replace(/\p{Cc}+/gu, ' ').trim(), 120).trim()
        : '';
    const cleanModel =
      typeof rawModel === 'string'
        ? sliceWellFormedUtf16(rawModel.replace(/\p{Cc}+/gu, ' ').trim(), 200).trim()
        : '';
    if (!cleanBrand || !cleanModel) return null;
    const cleanRawTitle =
      typeof rawTitleVal === 'string'
        ? sliceWellFormedUtf16(rawTitleVal.replace(/\p{Cc}+/gu, ' ').trim(), 500).trim() ||
          undefined
        : undefined;
    const cleanRawDesc =
      typeof rawDescVal === 'string'
        ? sliceWellFormedUtf16(rawDescVal.replace(/\p{Cc}+/gu, ' ').trim(), 2000).trim() ||
          undefined
        : undefined;
    const cleanCategorySlug =
      typeof rawCatSlugVal === 'string'
        ? sliceWellFormedUtf16(rawCatSlugVal.replace(/\p{Cc}+/gu, '').trim(), 64) || undefined
        : undefined;
    const safeParams = {
      brand: cleanBrand,
      model: cleanModel,
      storageGb: rawStorageGb,
      ramGb: rawRamGb,
      rawTitle: cleanRawTitle,
      rawDescription: cleanRawDesc,
      categorySlug: cleanCategorySlug,
      categoryGuessed: rawCategoryGuessed === true,
    };

    if (!this.isConfigured()) {
      logger.info(
        'spec_enrich.skipped_unconfigured',
        `Skipped AI call for "${safeParams.brand} ${safeParams.model}" (no API key configured for provider "${this.provider}").`,
        {
          provider: this.provider,
          brand: safeParams.brand,
          deviceModel: safeParams.model,
        }
      );
      return null;
    }

    // A category whose template keeps no device group gets an answer the importer then
    // drops whole: no call (DOS/Rate#1956).
    if (safeParams.categoryGuessed !== true && !categoryNeedsAiSpecs(safeParams.categorySlug)) {
      this.usage.skippedNotApplicable += 1;
      logger.info(
        'spec_enrich.skipped_not_applicable',
        `Skipped AI call for "${safeParams.brand} ${safeParams.model}": category "${safeParams.categorySlug}" has no device spec groups.`,
        {
          brand: safeParams.brand,
          deviceModel: safeParams.model,
          category: safeParams.categorySlug ?? null,
        }
      );
      return null;
    }

    const safeParamStorageGb = toBoundedIntOrUndefined(safeParams.storageGb, 65536) ?? null;
    const safeParamRamGb = toBoundedIntOrUndefined(safeParams.ramGb, 2048) ?? null;
    const catKey = (safeParams.categorySlug || 'smartphones').trim().toLowerCase() || 'smartphones';
    const cacheKey = `${catKey}:${safeParams.brand.toLowerCase()}:${safeParams.model.toLowerCase()}:${safeParamStorageGb || 'default'}:${safeParamRamGb || 'default'}`;
    const cached = this.memoryCache.get(cacheKey);
    if (cached) {
      this.memoryCache.delete(cacheKey);
      this.memoryCache.set(cacheKey, cached);
      this.usage.cacheHits += 1;
      logger.info('spec_enrich.cache_hit', `Cache hit for "${cacheKey}"`, {
        cacheKey,
      });
      return cloneAiEnrichmentResponse(cached);
    }

    const pending = this.inflight.get(cacheKey);
    if (pending) {
      this.usage.sharedInflight += 1;
      const shared = await pending;
      return shared ? cloneAiEnrichmentResponse(shared) : null;
    }
    const run = this.requestSpecs(safeParams, catKey, safeParamStorageGb, safeParamRamGb, cacheKey);
    this.inflight.set(cacheKey, run);
    try {
      const fresh = await run;
      return fresh ? cloneAiEnrichmentResponse(fresh) : null;
    } finally {
      this.inflight.delete(cacheKey);
    }
  }

  /** One provider call for a cache miss; the caller clones what it returns. */
  private async requestSpecs(
    params: {
      brand: string;
      model: string;
      rawTitle?: string;
      rawDescription?: string;
    },
    catKey: string,
    safeParamStorageGb: number | null,
    safeParamRamGb: number | null,
    cacheKey: string
  ): Promise<AiEnrichmentResponse | null> {
    const { systemPrompt, userPrompt } = this.buildPrompts(
      params.brand,
      params.model,
      safeParamStorageGb,
      safeParamRamGb,
      params.rawTitle,
      params.rawDescription,
      catKey
    );

    try {
      logger.info(
        'spec_enrich.query_start',
        `Querying ${this.provider} (${this.model}) for "${params.brand} ${params.model}"`,
        {
          provider: this.provider,
          model: this.model,
          brand: params.brand,
          deviceModel: params.model,
        }
      );

      const endpoint = `${this.baseUrl}/chat/completions`;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (this.apiKey) {
        headers['Authorization'] = `Bearer ${this.apiKey}`;
      }

      const body: Record<string, unknown> = {
        model: this.model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        temperature: this.temperature,
        response_format: { type: 'json_object' },
      };

      let data: unknown = undefined;
      let hasData = false;
      let lastErrorStatus = 0;
      let lastErrorText = '';
      let lastNetworkError: unknown = null;

      for (let attempt = 0; attempt < 2; attempt++) {
        this.usage.calls += 1;
        const reqController = new AbortController();
        const reqTimer = setTimeout(() => reqController.abort(), this.timeoutMs);
        let retryable = false;
        let response: Response | null = null;
        try {
          response = await fetch(endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: reqController.signal,
            redirect: 'error',
          });
          if (response.ok) {
            try {
              data = await readResponseJsonBounded(
                response,
                MAX_AI_RESPONSE_BYTES,
                reqController.signal
              );
              hasData = true;
              break;
            } catch (bodyErr: unknown) {
              releaseResponseBody(response);
              if (bodyErr instanceof ResponseSizeLimitError || bodyErr instanceof SyntaxError) {
                const errMsg = bodyErr instanceof Error ? bodyErr.message : String(bodyErr);
                logger.warn(
                  'spec_enrich.invalid_json',
                  `Invalid JSON response body from ${this.provider}: ${errMsg}`,
                  { provider: this.provider }
                );
                return null;
              }
              throw bodyErr;
            }
          }

          lastErrorStatus = response.status;
          const isRetryableStatus = response.status === 429 || response.status >= 500;
          if (isRetryableStatus && attempt === 0) {
            releaseResponseBody(response);
            retryable = true;
          } else {
            lastErrorText = await readResponseTextBounded(
              response,
              MAX_AI_ERROR_BODY_BYTES,
              reqController.signal,
              { truncateOnLimit: true }
            ).catch(() => {
              releaseResponseBody(response);
              return '';
            });
            break;
          }
        } catch (err: unknown) {
          releaseResponseBody(response);
          lastNetworkError = err;
          if (attempt === 0) {
            retryable = true;
          } else {
            throw err;
          }
        } finally {
          clearTimeout(reqTimer);
        }
        if (retryable && attempt === 0) {
          await new Promise(resolve =>
            setTimeout(resolve, computeRetryDelayMs(attempt, 250, 1500))
          );
        }
      }

      if (!hasData) {
        if (lastErrorStatus > 0) {
          logger.warn(
            'spec_enrich.http_error',
            `HTTP ${lastErrorStatus} from ${this.provider}: ${lastErrorText.slice(0, 300)}`,
            { provider: this.provider, status: lastErrorStatus }
          );
          return null;
        }
        if (lastNetworkError !== null) {
          throw lastNetworkError;
        }
        return null;
      }

      const usage = extractSpecEnrichUsage(data);
      this.usage.promptTokens += usage.promptTokens;
      this.usage.completionTokens += usage.completionTokens;

      const completion = extractSpecEnrichCompletion(data);
      if (!completion) {
        logger.warn('spec_enrich.empty_response', `Empty message content from ${this.provider}`, {
          provider: this.provider,
        });
        return null;
      }

      const cleanedJson = extractJsonObjectString(completion.content);
      let rawParsed: unknown;
      try {
        rawParsed = JSON.parse(cleanedJson);
      } catch (jsonErr: unknown) {
        const errMsg = jsonErr instanceof Error ? jsonErr.message : String(jsonErr);
        logger.warn(
          'spec_enrich.invalid_json',
          `Invalid JSON completion content from ${this.provider}: ${errMsg}`,
          { provider: this.provider }
        );
        return null;
      }

      const payloadFields = extractEnrichPayloadFields(rawParsed);
      if (!payloadFields) {
        return null;
      }
      const { specifications, rawKeySpecs } = payloadFields;

      const ramGb =
        safeParamRamGb ?? payloadFields.ramGb ?? specifications.hardware?.ram_gb ?? null;

      const storageGb =
        safeParamStorageGb ??
        payloadFields.storageGb ??
        specifications.hardware?.storage_gb ??
        null;

      const screenSizeInch =
        payloadFields.screenSizeInch ?? specifications.display?.size_inch ?? null;

      const batteryMah = payloadFields.batteryMah ?? specifications.battery?.capacity_mah ?? null;

      const has5g = payloadFields.has5g ?? specifications.cellular?.has_5g;

      if (specifications.hardware) {
        if (ramGb !== null) specifications.hardware.ram_gb = ramGb;
        if (storageGb !== null) specifications.hardware.storage_gb = storageGb;
      }

      const keySpecsCandidate: KeySpecs = {
        screen:
          sanitizeKeySpecText(getOwnProp(rawKeySpecs, 'screen')) ||
          (screenSizeInch
            ? `${screenSizeInch}" ${specifications.display?.type?.split(',')[0] || 'OLED'}`
            : undefined),
        chip:
          sanitizeKeySpecText(getOwnProp(rawKeySpecs, 'chip')) ||
          specifications.hardware?.chipset?.split('(')[0]?.trim(),
        camera:
          sanitizeKeySpecText(getOwnProp(rawKeySpecs, 'camera')) ||
          specifications.camera?.main_camera?.split(',')[0]?.trim(),
        battery:
          sanitizeKeySpecText(getOwnProp(rawKeySpecs, 'battery')) ||
          (batteryMah
            ? `${batteryMah} mAh${specifications.battery?.fast_charging_w ? ` (${specifications.battery.fast_charging_w}W)` : ''}`
            : undefined),
        storage:
          storageGb !== null
            ? storageGb >= 1024 && storageGb % 512 === 0
              ? `${storageGb / 1024}TB`
              : `${storageGb}GB`
            : sanitizeKeySpecText(getOwnProp(rawKeySpecs, 'storage')),
        ram: ramGb !== null ? `${ramGb}GB` : sanitizeKeySpecText(getOwnProp(rawKeySpecs, 'ram')),
      };

      const keySpecsParsed = KeySpecsSchema.safeParse(keySpecsCandidate);
      const keySpecs: KeySpecs = keySpecsParsed.success ? keySpecsParsed.data : {};

      // The schema is phone-shaped; drop what the category does not have
      // (earbuds: no screen, RAM or camera; watches: no 5G) (DOS/Rate#1142).
      const result: AiEnrichmentResponse = applyCategorySpecTemplate(
        catKey,
        {
          ram_gb: ramGb,
          storage_gb: storageGb,
          screen_size_inch: screenSizeInch,
          battery_mah: batteryMah,
          has_5g: has5g,
          specifications,
          key_specs: keySpecs,
        },
        { forStorage: true }
      );

      this.setCacheEntry(cacheKey, result);
      logger.info(
        'spec_enrich.completed',
        `Enriched "${params.brand} ${params.model}": Chip="${keySpecs.chip}", Screen="${keySpecs.screen}", Battery="${keySpecs.battery}"`,
        {
          brand: params.brand,
          deviceModel: params.model,
          chip: keySpecs.chip ?? null,
          screen: keySpecs.screen ?? null,
          battery: keySpecs.battery ?? null,
          category: catKey,
          usagePromptTok: completion.promptTokens,
          usageCompletionTok: completion.completionTokens,
        }
      );
      return result;
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      logger.warn(
        'spec_enrich.failed',
        `Failed to enrich "${params.brand} ${params.model}": ${errMsg}`,
        { brand: params.brand, deviceModel: params.model }
      );
      return null;
    }
  }

  /**
   * Enriches a NormalizedProductCandidate (and returns a new object) if it wasn't already
   * enriched by the canonical benchmark registry.
   */
  public async enrichCandidate(
    candidate: NormalizedProductCandidate,
    rawTitle?: string,
    options: { perItem?: boolean } = {}
  ): Promise<NormalizedProductCandidate> {
    // Per Item (RATE_ITEM_MODEL on, design doc 5.3, DOS/Rate#1152): the AI is asked and
    // cached for the Item, not the size, so every size shares one call; storage and RAM
    // stay the variant's own.
    const perItem = isPlainRecord(options) && safeGetOwn(options, 'perItem') === true;
    if (!isPlainRecord(candidate)) {
      throw new Error('[AiSpecEnricher] candidate must be a non-null object');
    }
    const safeCandidateBase = copySafeOwnProperties(candidate);
    const candHas5g = safeGetOwn(safeCandidateBase, 'has_5g');
    const candColors = safeGetOwn(safeCandidateBase, 'colors');
    const candSpecSource = safeGetOwn(safeCandidateBase, 'spec_source');
    if (safeGetOwn(safeCandidateBase, 'is_benchmark_enriched') === true) {
      const out = copySafeOwnProperties(safeCandidateBase);
      setOwnProperty(out, 'has_5g', toBooleanOrUndefined(candHas5g) ?? null);
      setOwnProperty(out, 'colors', sanitizeColorList(candColors) ?? []);
      setOwnProperty(
        out,
        'spec_source',
        typeof candSpecSource === 'string' && candSpecSource.trim().length > 0
          ? candSpecSource
          : 'benchmark_registry'
      );
      return out as unknown as NormalizedProductCandidate;
    }

    const validCandidateRam =
      toBoundedIntOrUndefined(safeGetOwn(safeCandidateBase, 'ram_gb'), 2048) ?? null;
    const validCandidateStorage =
      toBoundedIntOrUndefined(safeGetOwn(safeCandidateBase, 'storage_gb'), 65536) ?? null;
    const validCandidateScreen =
      toBoundedNumberOrUndefined(safeGetOwn(safeCandidateBase, 'screen_size_inch'), 120) ?? null;
    const validCandidateBattery =
      toBoundedIntOrUndefined(safeGetOwn(safeCandidateBase, 'battery_mah'), 500000) ?? null;

    const candBrand = safeGetOwn(safeCandidateBase, 'brand');
    const candModel = safeGetOwn(safeCandidateBase, 'model');
    const candDesc = safeGetOwn(safeCandidateBase, 'description');
    const candCategorySlug = safeGetOwn(safeCandidateBase, 'category_slug');

    const aiResult = await this.fetchSpecsFromAi({
      brand: typeof candBrand === 'string' ? candBrand : '',
      model: typeof candModel === 'string' ? candModel : '',
      storageGb: perItem ? null : validCandidateStorage,
      ramGb: perItem ? null : validCandidateRam,
      rawTitle: typeof rawTitle === 'string' ? rawTitle : undefined,
      rawDescription: typeof candDesc === 'string' ? candDesc : undefined,
      categorySlug: typeof candCategorySlug === 'string' ? candCategorySlug : undefined,
    });

    if (!aiResult) {
      const out = copySafeOwnProperties(safeCandidateBase);
      setOwnProperty(out, 'has_5g', toBooleanOrUndefined(candHas5g) ?? null);
      setOwnProperty(out, 'colors', sanitizeColorList(candColors) ?? []);
      return out as unknown as NormalizedProductCandidate;
    }

    const safeColors = sanitizeColorList(candColors) ?? [];
    const candSpecs = safeGetOwn(safeCandidateBase, 'specifications');
    // Deep-merge all 10 Field Groups so candidate.specifications fields are preserved
    // when AI omits a field or group, and candidate.colors override design.colors.
    const mergedSpecifications = mergeProductSpecifications(
      candSpecs,
      aiResult.specifications,
      safeColors
    );
    if (perItem) {
      // The Item's answer names no size: the variant's storage and RAM win.
      const ownHardware = sanitizeSpecifications(candSpecs).hardware;
      const mergedHardware = copySafeOwnProperties(mergedSpecifications.hardware);
      setOwnProperty(mergedHardware, 'storage_gb', ownHardware?.storage_gb);
      setOwnProperty(mergedHardware, 'ram_gb', ownHardware?.ram_gb);
      mergedSpecifications.hardware = mergedHardware as ProductSpecifications['hardware'];
    }

    const rawBaseKeySpecs = asRecord(safeGetOwn(safeCandidateBase, 'key_specs')) ?? {};
    const baseKeySpecs: Record<string, string> = {};
    for (const k of safeOwnKeys(rawBaseKeySpecs)) {
      const v = safeGetOwn(rawBaseKeySpecs, k);
      if (typeof v === 'string') {
        setOwnProperty(baseKeySpecs, k, v);
      }
    }
    const rawAiKeySpecs = asRecord(safeGetOwn(aiResult, 'key_specs')) ?? {};
    const incomingKeySpecs: Record<string, string> = {};
    for (const k of safeOwnKeys(rawAiKeySpecs)) {
      const cleanVal = sanitizeKeySpecText(safeGetOwn(rawAiKeySpecs, k));
      if (cleanVal) {
        setOwnProperty(incomingKeySpecs, k, cleanVal);
      }
    }
    const mergedKeySpecs: Record<string, string> = {};
    for (const k of safeOwnKeys(baseKeySpecs)) {
      const v = safeGetOwn(baseKeySpecs, k);
      if (typeof v === 'string') setOwnProperty(mergedKeySpecs, k, v);
    }
    const appliedIncoming = perItem ? withoutSizeKeySpecs(incomingKeySpecs) : incomingKeySpecs;
    for (const k of safeOwnKeys(appliedIncoming)) {
      const v = safeGetOwn(appliedIncoming, k);
      if (typeof v === 'string') setOwnProperty(mergedKeySpecs, k, v);
    }

    const out = copySafeOwnProperties(safeCandidateBase);
    setOwnProperty(out, 'colors', safeColors);
    // Per Item, the answer names no size: the variant's own (possibly unknown) storage
    // and RAM are kept, never the AI's.
    setOwnProperty(
      out,
      'ram_gb',
      perItem
        ? validCandidateRam
        : (validCandidateRam ??
            toBoundedIntOrUndefined(safeGetOwn(aiResult, 'ram_gb'), 2048) ??
            null)
    );
    setOwnProperty(
      out,
      'storage_gb',
      perItem
        ? validCandidateStorage
        : (validCandidateStorage ??
            toBoundedIntOrUndefined(safeGetOwn(aiResult, 'storage_gb'), 65536) ??
            null)
    );
    setOwnProperty(
      out,
      'screen_size_inch',
      toBoundedNumberOrUndefined(safeGetOwn(aiResult, 'screen_size_inch'), 120) ??
        validCandidateScreen
    );
    setOwnProperty(
      out,
      'battery_mah',
      toBoundedIntOrUndefined(safeGetOwn(aiResult, 'battery_mah'), 500000) ?? validCandidateBattery
    );
    setOwnProperty(
      out,
      'has_5g',
      toBooleanOrUndefined(safeGetOwn(aiResult, 'has_5g')) ??
        toBooleanOrUndefined(candHas5g) ??
        null
    );
    setOwnProperty(out, 'specifications', mergedSpecifications);
    setOwnProperty(out, 'key_specs', mergedKeySpecs);
    setOwnProperty(out, 'spec_source', 'ai_unverified');
    setOwnProperty(out, 'spec_enrichment_meta', {
      provider: this.provider,
      model: this.model,
      enriched_at: new Date().toISOString(),
    });
    return out as unknown as NormalizedProductCandidate;
  }
}
