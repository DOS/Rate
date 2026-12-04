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

function toNumberOrUndefined(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const match = val
      .slice(0, 200)
      .replace(',', '.')
      .match(/(?<![-\d.])(\d+(?:\.\d+)?)/);
    if (match) {
      const parsed = parseFloat(match[1]);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function toBoundedNumberOrUndefined(
  val: unknown,
  max: number,
  allowZero = false
): number | undefined {
  const num = toNumberOrUndefined(val);
  if (num === undefined) return undefined;
  const minOk = allowZero ? num >= 0 : num > 0;
  if (!minOk || num > max) return undefined;
  return num;
}

function toBoundedIntOrUndefined(val: unknown, max: number, allowZero = false): number | undefined {
  const num = toBoundedNumberOrUndefined(val, max, allowZero);
  if (num === undefined || !Number.isInteger(num)) return undefined;
  return num;
}

function sanitizeKeySpecText(val: unknown): string | undefined {
  const str = toStringOrUndefined(val);
  if (!str) return undefined;
  const cleaned = sanitizeAiGeneratedText(str).trim().slice(0, 160);
  return cleaned.length > 0 ? cleaned : undefined;
}

function toBooleanOrUndefined(val: unknown): boolean | undefined {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (['true', 'yes', 'có', '1', 'supported'].includes(lower)) return true;
    if (['false', 'no', 'không', '0', 'none'].includes(lower)) return false;
  }
  return undefined;
}

function toStringOrUndefined(val: unknown, maxLen = 500): string | undefined {
  if (typeof val === 'string') {
    const cleaned = sanitizeAiGeneratedText(val, maxLen).trim();
    return cleaned.length > 0 ? cleaned : undefined;
  }
  if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  return undefined;
}

function sanitizeColorList(val: unknown): string[] | undefined {
  if (!Array.isArray(val)) return undefined;
  const cleaned = Array.from(
    new Set(
      val.map((c: unknown) => toStringOrUndefined(c, 80)).filter((c): c is string => Boolean(c))
    )
  ).slice(0, 32);
  return cleaned.length > 0 ? cleaned : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function getOwnProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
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
  const choices = getOwnProp(data, 'choices');
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const firstChoice = choices[0];
  if (!isPlainRecord(firstChoice)) return null;
  const message = getOwnProp(firstChoice, 'message');
  if (!isPlainRecord(message)) return null;
  const content = getOwnProp(message, 'content');
  if (typeof content !== 'string' || content.trim().length === 0) return null;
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
  if (!isPlainRecord(rawParsed)) {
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
  const trimmed = rawContent.trim();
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
  const root = asRecord(raw);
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

  for (const [extraKey, extraVal] of Object.entries(root)) {
    if (
      extraKey === 'category_slug' ||
      extraKey === 'custom_fields' ||
      extraKey === '__proto__' ||
      extraKey === 'constructor' ||
      extraKey === 'prototype' ||
      (SPEC_FIELD_GROUP_KEYS as readonly string[]).includes(extraKey)
    ) {
      continue;
    }
    const extraRecord = asRecord(extraVal);
    if (extraRecord) {
      const sanitizedExtra: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(extraRecord)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) {
          sanitizedExtra[k] = v;
        } else if (typeof v === 'string') {
          const cleanStr = toStringOrUndefined(v);
          if (cleanStr) sanitizedExtra[k] = cleanStr;
        } else if (Array.isArray(v)) {
          const list = sanitizeColorList(v);
          if (list) sanitizedExtra[k] = list;
        }
      }
      if (Object.keys(sanitizedExtra).length > 0) {
        candidateSpecs[extraKey] = sanitizedExtra;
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
  if (!baseGroup && !incomingGroup) return undefined;
  const merged: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(baseGroup ?? {})) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'string' && v.trim().length === 0) continue;
    if (Array.isArray(v)) {
      if (v.length > 0) merged[k] = [...v];
      continue;
    }
    merged[k] = v;
  }
  for (const [k, v] of Object.entries(incomingGroup ?? {})) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'string' && v.trim().length === 0) continue;
    if (Array.isArray(v)) {
      if (v.length > 0) merged[k] = [...v];
      continue;
    }
    merged[k] = v;
  }
  return merged;
}

/**
 * Deep-merges two 10-Field-Group `ProductSpecifications` objects without allowing
 * `undefined`, `null`, or empty incoming fields to overwrite defined base fields.
 */
/** Key specs without the per-size ones (storage, RAM), for an Item-level answer. */
function withoutSizeKeySpecs(keySpecs: Record<string, string>): Record<string, string> {
  const rest = { ...keySpecs };
  delete rest.storage;
  delete rest.ram;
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
    toStringOrUndefined(safeIncoming.category_slug) ?? toStringOrUndefined(safeBase.category_slug);
  if (mergedCategorySlug) {
    mergedRaw.category_slug = mergedCategorySlug;
  }

  // Per key: an incoming value replaces the base value, base keys are never dropped
  // (DOS/Rate#1923).
  const mergedCustomFields = mergeCustomFields(safeBase.custom_fields, safeIncoming.custom_fields);
  if (mergedCustomFields) {
    mergedRaw.custom_fields = mergedCustomFields;
  }

  for (const key of SPEC_FIELD_GROUP_KEYS) {
    const mergedGroup = mergeSpecGroupRecord(asRecord(safeBase[key]), asRecord(safeIncoming[key]));
    if (mergedGroup) {
      mergedRaw[key] = mergedGroup;
    }
  }

  for (const key of new Set([...Object.keys(safeBase), ...Object.keys(safeIncoming)])) {
    if (
      key === 'category_slug' ||
      key === 'custom_fields' ||
      key === '__proto__' ||
      key === 'constructor' ||
      key === 'prototype' ||
      (SPEC_FIELD_GROUP_KEYS as readonly string[]).includes(key)
    ) {
      continue;
    }
    const mergedExtra = mergeSpecGroupRecord(asRecord(safeBase[key]), asRecord(safeIncoming[key]));
    if (mergedExtra) {
      mergedRaw[key] = mergedExtra;
    }
  }

  const cleanColors = sanitizeColorList(colorsOverride) ?? [];
  if (cleanColors.length > 0) {
    mergedRaw.design = {
      ...(asRecord(mergedRaw.design) ?? {}),
      colors: cleanColors,
    };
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
  const safeRes =
    res && typeof res === 'object' && !Array.isArray(res) ? res : ({} as AiEnrichmentResponse);
  const rawKeySpecs =
    safeRes.key_specs && typeof safeRes.key_specs === 'object' && !Array.isArray(safeRes.key_specs)
      ? (safeRes.key_specs as Record<string, unknown>)
      : {};
  const sanitizedKeySpecs: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawKeySpecs)) {
    const cleanVal = sanitizeKeySpecText(v);
    if (cleanVal) {
      sanitizedKeySpecs[k] = cleanVal;
    }
  }
  const parsedKeySpecs = KeySpecsSchema.safeParse(sanitizedKeySpecs);
  return {
    ram_gb: toBoundedIntOrUndefined(safeRes.ram_gb, 2048) ?? null,
    storage_gb: toBoundedIntOrUndefined(safeRes.storage_gb, 65536) ?? null,
    screen_size_inch: toBoundedNumberOrUndefined(safeRes.screen_size_inch, 120) ?? null,
    battery_mah: toBoundedIntOrUndefined(safeRes.battery_mah, 500000) ?? null,
    has_5g: toBooleanOrUndefined(safeRes.has_5g),
    specifications: sanitizeSpecifications(safeRes.specifications),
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
    if (!urlStr || urlStr.length > 512 || /\p{Cc}/u.test(urlStr) || /\s/.test(urlStr)) {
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

/** Releases an unread HTTP response body stream so keep-alive sockets do not leak. */
export function releaseResponseBody(
  res: { body?: { cancel?: () => unknown } | null } | null | undefined
): void {
  try {
    const result = res?.body?.cancel?.();
    if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(result).catch(() => {});
    }
  } catch {
    // Ignore stream cleanup failures on unread responses.
  }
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
    const safeConfig = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
    this.provider = this.resolveProvider(safeConfig.provider);
    const defaults = PROVIDER_DEFAULTS[this.provider];

    const rawApiKey =
      typeof safeConfig.apiKey === 'string' ? safeConfig.apiKey : this.resolveApiKey(this.provider);
    const cleanedApiKey = rawApiKey
      .replace(/\p{Cc}+/gu, '')
      .trim()
      .slice(0, 512);
    this.apiKey = cleanedApiKey && !/\s/.test(cleanedApiKey) ? cleanedApiKey : '';
    this.baseUrl = resolveValidHttpBaseUrl(
      safeConfig.baseUrl ||
        process.env.AI_BASE_URL ||
        process.env.DOS_AI_BASE_URL ||
        process.env.OPENAI_BASE_URL ||
        defaults.baseUrl,
      defaults.baseUrl
    );

    const rawModelCandidate =
      (typeof safeConfig.model === 'string' && safeConfig.model.replace(/\p{Cc}+/gu, '').trim()) ||
      (process.env.AI_MODEL || '').replace(/\p{Cc}+/gu, '').trim() ||
      (process.env.OPENAI_MODEL || '').replace(/\p{Cc}+/gu, '').trim() ||
      '';
    this.model = rawModelCandidate.slice(0, 128) || defaults.defaultModel;

    const rawTimeout =
      typeof safeConfig.timeoutMs === 'boolean'
        ? Number.NaN
        : (safeConfig.timeoutMs ?? Number(process.env.AI_TIMEOUT_MS || 25000));
    this.timeoutMs =
      Number.isFinite(rawTimeout) && rawTimeout >= 1000 && rawTimeout <= 120000
        ? Math.round(rawTimeout)
        : 25000;
    const rawTemp =
      typeof safeConfig.temperature === 'boolean' ? Number.NaN : (safeConfig.temperature ?? 0.1);
    this.temperature = Number.isFinite(rawTemp) && rawTemp >= 0 && rawTemp <= 2 ? rawTemp : 0.1;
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
      rawDescription ? `- Crawled Description Excerpt: ${rawDescription.slice(0, 500)}` : null,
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
    if (!params || typeof params !== 'object' || Array.isArray(params)) return null;
    const cleanBrand =
      typeof params.brand === 'string' ? params.brand.replace(/\p{Cc}+/gu, ' ').trim() : '';
    const cleanModel =
      typeof params.model === 'string' ? params.model.replace(/\p{Cc}+/gu, ' ').trim() : '';
    if (!cleanBrand || !cleanModel) return null;
    const cleanRawTitle =
      typeof params.rawTitle === 'string'
        ? params.rawTitle
            .replace(/\p{Cc}+/gu, ' ')
            .trim()
            .slice(0, 500) || undefined
        : undefined;
    const cleanRawDesc =
      typeof params.rawDescription === 'string'
        ? params.rawDescription
            .replace(/\p{Cc}+/gu, ' ')
            .trim()
            .slice(0, 2000) || undefined
        : undefined;
    const cleanCategorySlug =
      typeof params.categorySlug === 'string' ? params.categorySlug : undefined;
    params = {
      ...params,
      brand: cleanBrand,
      model: cleanModel,
      rawTitle: cleanRawTitle,
      rawDescription: cleanRawDesc,
      categorySlug: cleanCategorySlug,
    };

    if (!this.isConfigured()) {
      logger.info(
        'spec_enrich.skipped_unconfigured',
        `Skipped AI call for "${params.brand} ${params.model}" (no API key configured for provider "${this.provider}").`,
        {
          provider: this.provider,
          brand: params.brand,
          deviceModel: params.model,
        }
      );
      return null;
    }

    // A category whose template keeps no device group gets an answer the importer then
    // drops whole: no call (DOS/Rate#1956).
    if (params.categoryGuessed !== true && !categoryNeedsAiSpecs(params.categorySlug)) {
      this.usage.skippedNotApplicable += 1;
      logger.info(
        'spec_enrich.skipped_not_applicable',
        `Skipped AI call for "${params.brand} ${params.model}": category "${params.categorySlug}" has no device spec groups.`,
        { brand: params.brand, deviceModel: params.model, category: params.categorySlug ?? null }
      );
      return null;
    }

    const safeParamStorageGb = toBoundedIntOrUndefined(params.storageGb, 65536) ?? null;
    const safeParamRamGb = toBoundedIntOrUndefined(params.ramGb, 2048) ?? null;
    const catKey = (params.categorySlug || 'smartphones').trim().toLowerCase() || 'smartphones';
    const cacheKey = `${catKey}:${params.brand.toLowerCase()}:${params.model.toLowerCase()}:${safeParamStorageGb || 'default'}:${safeParamRamGb || 'default'}`;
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
    const run = this.requestSpecs(params, catKey, safeParamStorageGb, safeParamRamGb, cacheKey);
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

      let response: Response | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        this.usage.calls += 1;
        const reqController = new AbortController();
        const reqTimer = setTimeout(() => reqController.abort(), this.timeoutMs);
        try {
          response = await fetch(endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify(body),
            signal: reqController.signal,
            redirect: 'error',
          });
          if (response.ok) break;
          if (response.status !== 429 && response.status < 500) break;
          if (attempt === 0) {
            releaseResponseBody(response);
          }
        } finally {
          clearTimeout(reqTimer);
        }
        if (attempt === 0) {
          await new Promise(resolve =>
            setTimeout(resolve, computeRetryDelayMs(attempt, 250, 1500))
          );
        }
      }

      if (!response || !response.ok) {
        const status = response?.status ?? 0;
        const errText = response ? await response.text().catch(() => '') : '';
        logger.warn(
          'spec_enrich.http_error',
          `HTTP ${status} from ${this.provider}: ${errText.slice(0, 300)}`,
          { provider: this.provider, status }
        );
        return null;
      }

      let data: unknown;
      try {
        data = await response.json();
      } catch (parseErr: unknown) {
        releaseResponseBody(response);
        const errMsg = parseErr instanceof Error ? parseErr.message : String(parseErr);
        logger.warn(
          'spec_enrich.invalid_json',
          `Invalid JSON response body from ${this.provider}: ${errMsg}`,
          { provider: this.provider }
        );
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
    const perItem = options?.perItem === true;
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      throw new Error('[AiSpecEnricher] candidate must be a non-null object');
    }
    if (candidate.is_benchmark_enriched === true) {
      return {
        ...candidate,
        has_5g: toBooleanOrUndefined(candidate.has_5g) ?? null,
        colors: sanitizeColorList(candidate.colors) ?? [],
        spec_source: candidate.spec_source ?? 'benchmark_registry',
      };
    }

    const validCandidateRam = toBoundedIntOrUndefined(candidate.ram_gb, 2048) ?? null;
    const validCandidateStorage = toBoundedIntOrUndefined(candidate.storage_gb, 65536) ?? null;
    const validCandidateScreen =
      toBoundedNumberOrUndefined(candidate.screen_size_inch, 120) ?? null;
    const validCandidateBattery = toBoundedIntOrUndefined(candidate.battery_mah, 500000) ?? null;

    const aiResult = await this.fetchSpecsFromAi({
      brand: candidate.brand,
      model: candidate.model,
      storageGb: perItem ? null : validCandidateStorage,
      ramGb: perItem ? null : validCandidateRam,
      rawTitle,
      rawDescription: candidate.description,
      categorySlug: candidate.category_slug,
    });

    if (!aiResult) {
      return {
        ...candidate,
        has_5g: toBooleanOrUndefined(candidate.has_5g) ?? null,
        colors: sanitizeColorList(candidate.colors) ?? [],
      };
    }

    const safeColors = sanitizeColorList(candidate.colors) ?? [];
    // Deep-merge all 10 Field Groups so candidate.specifications fields are preserved
    // when AI omits a field or group, and candidate.colors override design.colors.
    const mergedSpecifications = mergeProductSpecifications(
      candidate.specifications,
      aiResult.specifications,
      safeColors
    );
    if (perItem) {
      // The Item's answer names no size: the variant's storage and RAM win.
      const ownHardware = sanitizeSpecifications(candidate.specifications).hardware;
      mergedSpecifications.hardware = {
        ...mergedSpecifications.hardware,
        storage_gb: ownHardware?.storage_gb,
        ram_gb: ownHardware?.ram_gb,
      };
    }

    const baseKeySpecs =
      candidate.key_specs &&
      typeof candidate.key_specs === 'object' &&
      !Array.isArray(candidate.key_specs)
        ? candidate.key_specs
        : {};
    const rawAiKeySpecs =
      aiResult.key_specs &&
      typeof aiResult.key_specs === 'object' &&
      !Array.isArray(aiResult.key_specs)
        ? aiResult.key_specs
        : {};
    const incomingKeySpecs = Object.fromEntries(
      Object.entries(rawAiKeySpecs)
        .map(([k, v]) => [k, sanitizeKeySpecText(v)] as const)
        .filter((entry): entry is readonly [string, string] => Boolean(entry[1]))
    );

    return {
      ...candidate,
      colors: safeColors,
      // Per Item, the answer names no size: the variant's own (possibly unknown) storage
      // and RAM are kept, never the AI's.
      ram_gb: perItem
        ? validCandidateRam
        : (validCandidateRam ?? toBoundedIntOrUndefined(aiResult.ram_gb, 2048) ?? null),
      storage_gb: perItem
        ? validCandidateStorage
        : (validCandidateStorage ?? toBoundedIntOrUndefined(aiResult.storage_gb, 65536) ?? null),
      screen_size_inch:
        toBoundedNumberOrUndefined(aiResult.screen_size_inch, 120) ?? validCandidateScreen,
      battery_mah: toBoundedIntOrUndefined(aiResult.battery_mah, 500000) ?? validCandidateBattery,
      has_5g: aiResult.has_5g ?? toBooleanOrUndefined(candidate.has_5g) ?? null,
      specifications: mergedSpecifications,
      key_specs: perItem
        ? {
            ...baseKeySpecs,
            ...withoutSizeKeySpecs(incomingKeySpecs),
          }
        : {
            ...baseKeySpecs,
            ...incomingKeySpecs,
          },
      spec_source: 'ai_unverified',
      spec_enrichment_meta: {
        provider: this.provider,
        model: this.model,
        enriched_at: new Date().toISOString(),
      },
    };
  }
}
