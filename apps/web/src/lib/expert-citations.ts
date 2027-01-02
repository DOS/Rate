import { formatPercent, formatPlainNumber } from './locale-format';
import {
  appendItem,
  isPlainOrDelegatedRecord,
  normalizeZero,
  safeIsArray,
  sanitizeLoneSurrogates,
  setOwnProperty,
} from './client-guards';

export type ExpertSourceKind =
  'lab_benchmark' | 'editorial_publication' | 'public_telemetry';

export type ExpertScoreOrigin =
  'external_expert' | 'automated_benchmark' | 'mixed';

export const AUTOMATED_BENCHMARK_METHODOLOGY_PATH =
  '/methodology#automated-benchmark' as const;

export const AUTOMATED_BENCHMARK_METHODOLOGY_URL =
  'https://rate.vn/methodology#automated-benchmark' as const;

export interface ExpertCitationItem {
  id: string;
  sourceSlug: string;
  sourceName: string;
  sourceDomain: string;
  sourceKind: ExpertSourceKind;
  sourceUrl: string;
  rawScore: number;
  rawScaleMax: number;
  normalizedScore5: number;
  normalizedScore10: number;
  testedVariantNote: string | null;
  publishedAt: string;
}

export interface ApiExpertCitation {
  id: string;
  source_slug: string;
  source_name: string;
  source_domain: string;
  source_kind: ExpertSourceKind;
  is_automated_benchmark: boolean;
  source_url: string;
  raw_score: number;
  raw_scale_max: number;
  normalized_score_5: number;
  normalized_score_10: number;
  tested_variant_note: string | null;
  published_at: string;
}

/**
 * Explicit column projection matching the column-scoped SELECT grants on
 * `rate.expert_citations` and `rate.expert_sources` (omitting internal
 * `verified_by` and `metadata` columns; never `select('*')`).
 */
export const EXPERT_CITATION_PUBLIC_SELECT =
  'id, item_id, master_product_id, source_id, source_url, raw_score, raw_scale_max, normalized_score_5, tested_variant_note, published_at, status, expert_sources!inner(id, slug, name, domain, source_kind, is_active)';

/**
 * Minimal column projection for batch provenance and published review-count
 * checks across catalog cards, leaderboards, comparisons, branches, relations,
 * and MCP responses (DOS/Rate#4170, #4649).
 */
export const EXPERT_CITATION_ORIGIN_SELECT =
  'id, item_id, master_product_id, source_id, source_url, status, expert_sources!inner(domain, source_kind, is_active)';

/**
 * PostgreSQL and PostgREST error codes indicating the expert citation tables,
 * columns, or foreign-key relationship have not been migrated yet.
 */
export const EXPERT_CITATIONS_MISSING_SCHEMA_CODES: ReadonlySet<string> =
  new Set(['42P01', '42703', 'PGRST200', 'PGRST204', 'PGRST205']);

const VALID_SOURCE_KINDS: ReadonlySet<ExpertSourceKind> = new Set([
  'lab_benchmark',
  'editorial_publication',
  'public_telemetry',
]);

const VALID_SCORE_ORIGINS: ReadonlySet<ExpertScoreOrigin> = new Set([
  'external_expert',
  'automated_benchmark',
  'mixed',
]);

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const OWN_HOSTS: ReadonlySet<string> = new Set(['rate.vn', 'www.rate.vn']);

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const CONTROL_CHAR_REGEX = /\p{Cc}/u;
const CONTROL_CHARS_GLOBAL_REGEX = /\p{Cc}+/gu;
// Case-insensitive like the locale matcher in src/proxy.ts (`/VI/x` too).
const LOCALE_PREFIX_REGEX = /^\/(?:vi|en|cs)(?=\/|$)/i;
const MULTI_SLASH_PREFIX_REGEX = /^\/{2,}/;

function ownProp(obj: unknown, key: string): unknown {
  if (!isPlainOrDelegatedRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0
      ? len
      : 0;
  } catch {
    return 0;
  }
}

function readOwnArrayItems(raw: unknown, maxItems = 500): unknown[] {
  const out: unknown[] = [];
  if (!safeIsArray(raw)) return out;
  const length = safeArrayLength(raw);
  if (length === 0) return out;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return out;
  }
  const cap =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems > 0
      ? Math.floor(maxItems)
      : 500;
  for (let i = 0; i < keys.length; i += 1) {
    if (out.length >= cap) break;
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      appendItem(out, raw[Number(key)]);
    } catch {
      // Ignore throwing getters on individual array slots.
    }
  }
  return out;
}

function truncateCodePoints(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = '';
  for (const ch of text) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out.trimEnd();
}

function cleanText(raw: unknown, maxLength = 500): string {
  if (typeof raw !== 'string') return '';
  const cleaned = sanitizeLoneSurrogates(raw)
    .replace(CONTROL_CHARS_GLOBAL_REGEX, ' ')
    .trim();
  return truncateCodePoints(cleaned, maxLength);
}

function extractEmbeddedSource(
  raw: Record<string, unknown>
): Record<string, unknown> | null {
  const joined = ownProp(raw, 'expert_sources');
  if (safeIsArray(joined)) {
    try {
      if (!Object.hasOwn(joined, '0')) return null;
      const first = joined[0];
      return isPlainOrDelegatedRecord(first) ? first : null;
    } catch {
      return null;
    }
  }
  return isPlainOrDelegatedRecord(joined) ? joined : null;
}

function parsePositiveFiniteNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? normalizeZero(raw) : null;
  }
  if (typeof raw === 'string') {
    const trimmed = sanitizeLoneSurrogates(raw).trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) && n > 0 ? normalizeZero(n) : null;
  }
  return null;
}

function ownFiniteNumber(obj: unknown, key: string, fallback: number): number {
  const value = ownProp(obj, key);
  return typeof value === 'number' && Number.isFinite(value)
    ? normalizeZero(value)
    : fallback;
}

function normalizeSourceDomain(raw: unknown): string {
  return cleanText(raw, 253)
    .toLowerCase()
    .replace(/\.+$/, '')
    .replace(/^www\./, '');
}

/**
 * True when a citation or `rate.expert_sources` record belongs to one of Rate's
 * first-party automated benchmarks (`source_kind = 'public_telemetry'` on
 * `rate.vn`). External telemetry such as `vnnic-ispeed` (`speedtest.vn`),
 * independent labs (`rtings.com`, `dxomark.com`), and editorial publications
 * (`gsmarena.com`, `techradar.com`) return `false`.
 */
export function isAutomatedBenchmarkSource(input: unknown): boolean {
  if (!isPlainOrDelegatedRecord(input)) return false;
  const embedded =
    ownProp(input, 'expert_sources') !== undefined
      ? extractEmbeddedSource(input)
      : null;
  const target = embedded ?? input;
  const rawKind =
    ownProp(target, 'sourceKind') ?? ownProp(target, 'source_kind');
  const rawDomain =
    ownProp(target, 'domain') ??
    ownProp(target, 'sourceDomain') ??
    ownProp(target, 'source_domain');
  const kind = cleanText(rawKind, 64).toLowerCase();
  if (kind !== 'public_telemetry') return false;
  const domain = normalizeSourceDomain(rawDomain);
  return domain === 'rate.vn';
}

/**
 * Classifies an item's citation list as `'external_expert'`,
 * `'automated_benchmark'`, `'mixed'`, or `null` when no valid active published
 * citations are present.
 */
export function resolveExpertScoreOrigin(
  citations: unknown
): ExpertScoreOrigin | null {
  const rows = readOwnArrayItems(citations, 2000);
  if (rows.length === 0) return null;

  let hasAutomated = false;
  let hasExternal = false;

  for (let i = 0; i < rows.length; i += 1) {
    const raw = rows[i];
    if (!isPlainOrDelegatedRecord(raw)) continue;

    const rawStatus = ownProp(raw, 'status');
    if (rawStatus !== undefined && rawStatus !== 'published') continue;

    const hasEmbedded = ownProp(raw, 'expert_sources') !== undefined;
    const source = hasEmbedded ? extractEmbeddedSource(raw) : raw;
    if (!source) continue;

    if (hasEmbedded && ownProp(source, 'is_active') !== true) continue;
    if (!hasEmbedded) {
      const explicitActive = ownProp(source, 'is_active');
      if (explicitActive === false) continue;
    }

    const kind = cleanText(
      ownProp(source, 'sourceKind') ?? ownProp(source, 'source_kind'),
      64
    ).toLowerCase() as ExpertSourceKind;
    const domain = normalizeSourceDomain(
      ownProp(source, 'domain') ??
        ownProp(source, 'sourceDomain') ??
        ownProp(source, 'source_domain')
    );
    if (!VALID_SOURCE_KINDS.has(kind) || !domain) continue;

    if (kind === 'public_telemetry' && domain === 'rate.vn') {
      hasAutomated = true;
    } else {
      hasExternal = true;
    }
    if (hasAutomated && hasExternal) return 'mixed';
  }

  if (hasAutomated && hasExternal) return 'mixed';
  if (hasAutomated) return 'automated_benchmark';
  if (hasExternal) return 'external_expert';
  return null;
}

export function isAutomatedBenchmarkOnlyOrigin(origin: unknown): boolean {
  return origin === 'automated_benchmark';
}

export function readExpertScoreOrigin(
  record: unknown
): ExpertScoreOrigin | null {
  if (!isPlainOrDelegatedRecord(record)) return null;
  const candidate =
    ownProp(record, 'expert_score_origin') ??
    ownProp(record, 'expertScoreOrigin');
  return typeof candidate === 'string' &&
    VALID_SCORE_ORIGINS.has(candidate as ExpertScoreOrigin)
    ? (candidate as ExpertScoreOrigin)
    : null;
}

export function isRecordAutomatedBenchmarkOnly(record: unknown): boolean {
  return readExpertScoreOrigin(record) === 'automated_benchmark';
}

const MAX_EXPERT_REVIEW_COUNT = 10_000_000;

/**
 * Reads a positive published expert review count (`expert_review_count` or
 * `expertReviewCount`) from a product/card record, returning `null` when
 * absent or `<= 0` so callers omit `(0)` on `<ExpertStarRating>` (DOS/Rate#4649).
 */
export function readExpertReviewCount(record: unknown): number | null {
  if (!isPlainOrDelegatedRecord(record)) return null;
  const candidate =
    ownProp(record, 'expert_review_count') ??
    ownProp(record, 'expertReviewCount');
  if (typeof candidate !== 'number' || !Number.isFinite(candidate)) return null;
  const rounded = Math.round(candidate);
  if (rounded <= 0) return null;
  return Math.min(MAX_EXPERT_REVIEW_COUNT, rounded);
}

/**
 * Counts distinct published expert review citations across one or more rows,
 * deduplicating by `(source_id, source_url)` so multi-variant Items (e.g.
 * 256GB + 512GB sharing the same review) are never double-counted
 * (DOS/Rate#4649).
 */
export function countDistinctPublishedExpertCitations(
  citations: unknown
): number {
  const rows = readOwnArrayItems(citations, 2000);
  if (rows.length === 0) return 0;

  const seen = new Set<string>();

  for (let i = 0; i < rows.length; i += 1) {
    const raw = rows[i];
    if (!isPlainOrDelegatedRecord(raw)) continue;

    const rawStatus = ownProp(raw, 'status');
    if (rawStatus !== undefined && rawStatus !== 'published') continue;

    const hasEmbedded = ownProp(raw, 'expert_sources') !== undefined;
    if (hasEmbedded) {
      const source = extractEmbeddedSource(raw);
      if (!source || ownProp(source, 'is_active') !== true) continue;
    } else if (ownProp(raw, 'is_active') === false) {
      continue;
    }

    // Exclude Rate's own automated benchmark rows (public_telemetry on rate.vn)
    // so automated-benchmark-only scores never render "(1)" (DOS/Rate#4649).
    if (isAutomatedBenchmarkSource(raw)) continue;

    const sourceId = cleanText(
      ownProp(raw, 'source_id') ?? ownProp(raw, 'sourceId'),
      128
    ).toLowerCase();
    const rawUrl =
      ownProp(raw, 'source_url') ??
      ownProp(raw, 'sourceUrl') ??
      ownProp(raw, 'url');
    const normalizedUrl =
      sanitizeCitationUrl(rawUrl) ?? cleanText(rawUrl, 2048);

    if (sourceId && normalizedUrl) {
      seen.add(`src:${sourceId}\u0000${normalizedUrl}`);
    } else if (normalizedUrl) {
      seen.add(`url:${normalizedUrl}`);
    } else {
      const id = cleanText(ownProp(raw, 'id'), 128).toLowerCase();
      if (id) {
        seen.add(`id:${id}`);
      }
    }
  }

  return seen.size;
}

export function mergeExpertScoreOrigins(
  first: ExpertScoreOrigin | null | undefined,
  second: ExpertScoreOrigin | null | undefined
): ExpertScoreOrigin | null {
  const validFirst =
    typeof first === 'string' && VALID_SCORE_ORIGINS.has(first) ? first : null;
  const validSecond =
    typeof second === 'string' && VALID_SCORE_ORIGINS.has(second)
      ? second
      : null;
  if (!validFirst) return validSecond;
  if (!validSecond) return validFirst;
  return validFirst === validSecond ? validFirst : 'mixed';
}

export function filterExternalExpertCitations<T>(
  citations: readonly T[] | null | undefined
): T[] {
  const safeRows = readOwnArrayItems(citations);
  const out: T[] = [];
  for (let i = 0; i < safeRows.length; i += 1) {
    const entry = safeRows[i];
    if (!isPlainOrDelegatedRecord(entry)) continue;
    if (isAutomatedBenchmarkSource(entry)) continue;
    appendItem(out, entry as T);
  }
  return out;
}

function tryReadOwnErrorProp(
  obj: unknown,
  key: string
): { ok: true; value: unknown } | { ok: false } {
  if (obj === null || typeof obj !== 'object' || safeIsArray(obj)) {
    return { ok: false };
  }
  try {
    return {
      ok: true,
      value: Object.hasOwn(obj, key)
        ? (obj as Record<string, unknown>)[key]
        : undefined,
    };
  } catch {
    return { ok: false };
  }
}

function parseErrorHttpStatus(raw: unknown): number {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : 0;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d{3}$/.test(trimmed)) {
      return Number(trimmed);
    }
  }
  return 0;
}

export function isExpertCitationsMissingSchemaError(
  error: unknown,
  responseStatus?: unknown
): boolean {
  if (error === null || typeof error !== 'object' || safeIsArray(error)) {
    return false;
  }
  const nameProp = tryReadOwnErrorProp(error, 'name');
  if (!nameProp.ok || nameProp.value === 'RateDataUnavailableError') {
    return false;
  }
  const statusProp = tryReadOwnErrorProp(error, 'status');
  if (!statusProp.ok) return false;
  const errStatus = parseErrorHttpStatus(statusProp.value);
  const resStatus = parseErrorHttpStatus(responseStatus);
  if (errStatus >= 500 || resStatus >= 500) {
    return false;
  }
  const codeProp = tryReadOwnErrorProp(error, 'code');
  if (!codeProp.ok) return false;
  const code =
    typeof codeProp.value === 'string'
      ? codeProp.value.trim().toUpperCase()
      : '';
  return code.length > 0 && EXPERT_CITATIONS_MISSING_SCHEMA_CODES.has(code);
}

/**
 * Accepts only valid `http:` or `https:` citation URLs with a non-empty host
 * and no embedded credentials or control characters. A link to rate.vn
 * itself loses a stored locale prefix (`/vi/cafes/x` -> `/cafes/x`): the
 * site serves unprefixed paths and answers a prefixed one with a redirect
 * (DOS/Rate#2380).
 */
export function sanitizeCitationUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = sanitizeLoneSurrogates(raw).trim();
  if (!trimmed || trimmed.length > 2048 || CONTROL_CHAR_REGEX.test(trimmed)) {
    return null;
  }
  const candidate = /^\/(?:(?:vi|en|cs)\/)?methodology(?:#|$)/i.test(trimmed)
    ? `https://rate.vn${trimmed}`
    : trimmed;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    if (!parsed.hostname || parsed.username || parsed.password) {
      return null;
    }
    if (OWN_HOSTS.has(parsed.hostname.toLowerCase())) {
      // `/vi//x` would otherwise become the protocol-relative-looking `//x`.
      const stripped = parsed.pathname
        .replace(LOCALE_PREFIX_REGEX, '')
        .replace(MULTI_SLASH_PREFIX_REGEX, '/');
      parsed.pathname = stripped === '' ? '/' : stripped;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Formats an original publication score for UI display.
 * - Scale 100 renders as a percentage (e.g. `86%`, `86.5%`, or `86 %` on cs).
 * - Other scales render as `{rawScore}/{rawScaleMax}` with trailing `.0`
 *   trimmed (e.g. `8.2/10`, `4.5/5`, or `8,2/10` on cs).
 */
export function formatCitationRawScore(
  rawScore: number,
  rawScaleMax: number,
  locale: string
): string {
  if (
    typeof rawScore !== 'number' ||
    typeof rawScaleMax !== 'number' ||
    !Number.isFinite(rawScore) ||
    !Number.isFinite(rawScaleMax) ||
    rawScore < 0 ||
    rawScaleMax <= 0
  ) {
    return '';
  }
  const safeLocale =
    typeof locale === 'string' ? sanitizeLoneSurrogates(locale) : '';
  const roundedScore = normalizeZero(
    Math.round(normalizeZero(rawScore) * 100) / 100
  );
  const roundedScaleMax = normalizeZero(
    Math.round(normalizeZero(rawScaleMax) * 100) / 100
  );
  if (
    !Number.isFinite(roundedScore) ||
    !Number.isFinite(roundedScaleMax) ||
    roundedScaleMax <= 0
  ) {
    return '';
  }
  if (roundedScaleMax === 100) {
    return formatPercent(roundedScore, safeLocale);
  }
  return `${formatPlainNumber(roundedScore, safeLocale)}/${formatPlainNumber(roundedScaleMax, safeLocale)}`;
}

/**
 * Formats an ISO timestamp as UTC `MM/YYYY` (e.g. `08/2026`) so SSR and client
 * hydration match across time zones.
 */
export function formatCitationMonthYear(publishedAt: string): string {
  if (typeof publishedAt !== 'string') return '';
  const cleaned = sanitizeLoneSurrogates(publishedAt).trim();
  if (!cleaned || cleaned.length > 64 || CONTROL_CHAR_REGEX.test(cleaned)) {
    return '';
  }
  const ms = Date.parse(cleaned);
  if (!Number.isFinite(ms)) return '';
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return '';
  const year = date.getUTCFullYear();
  if (year < 1900 || year > 9999) return '';
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${month}/${year}`;
}

/**
 * Validates raw PostgREST citation rows, drops malformed or unsafe-URL rows,
 * computes `normalizedScore10`, deduplicates by `sourceSlug` keeping the newest
 * `publishedAt`, and sorts descending by `publishedAt`.
 */
export function normalizeExpertCitationRows(
  rows: unknown[]
): ExpertCitationItem[] {
  const safeRows = readOwnArrayItems(rows);
  if (safeRows.length === 0) return [];

  const dedupedBySlug = new Map<
    string,
    { item: ExpertCitationItem; publishedMs: number }
  >();

  for (let i = 0; i < safeRows.length; i += 1) {
    const raw = safeRows[i];
    if (!isPlainOrDelegatedRecord(raw)) continue;

    if (ownProp(raw, 'status') !== 'published') continue;

    const id = cleanText(ownProp(raw, 'id'));
    if (!id) continue;

    const source = extractEmbeddedSource(raw);
    if (!source) continue;
    if (ownProp(source, 'is_active') !== true) continue;

    const sourceSlug = cleanText(ownProp(source, 'slug'), 120).toLowerCase();
    const sourceName = cleanText(ownProp(source, 'name'), 200);
    const sourceDomain = cleanText(
      ownProp(source, 'domain'),
      253
    ).toLowerCase();
    const rawKind = cleanText(
      ownProp(source, 'source_kind'),
      64
    ) as ExpertSourceKind;
    if (
      !sourceSlug ||
      UNSAFE_KEYS.has(sourceSlug) ||
      !sourceName ||
      !sourceDomain ||
      !VALID_SOURCE_KINDS.has(rawKind)
    ) {
      continue;
    }

    const rawSourceUrl = ownProp(raw, 'source_url');
    const isAutomatedBenchmark = isAutomatedBenchmarkSource({
      sourceKind: rawKind,
      domain: sourceDomain,
      slug: sourceSlug,
      sourceName,
      sourceUrl: rawSourceUrl,
    });
    const sanitizedUrl = sanitizeCitationUrl(rawSourceUrl);
    const sourceUrl = isAutomatedBenchmark
      ? AUTOMATED_BENCHMARK_METHODOLOGY_URL
      : sanitizedUrl;
    if (!sourceUrl) continue;

    const rawScore = parsePositiveFiniteNumber(ownProp(raw, 'raw_score'));
    const rawScaleMax = parsePositiveFiniteNumber(
      ownProp(raw, 'raw_scale_max')
    );
    const normalizedScore5 = parsePositiveFiniteNumber(
      ownProp(raw, 'normalized_score_5')
    );
    if (
      rawScore == null ||
      rawScaleMax == null ||
      normalizedScore5 == null ||
      rawScore > rawScaleMax ||
      normalizedScore5 > 5
    ) {
      continue;
    }

    const publishedAt = cleanText(ownProp(raw, 'published_at'), 64);
    const publishedMs = publishedAt ? Date.parse(publishedAt) : Number.NaN;
    if (!publishedAt || !Number.isFinite(publishedMs)) continue;

    const testedVariantNoteRaw = cleanText(ownProp(raw, 'tested_variant_note'));
    const normalizedScore10 = normalizeZero(
      Math.round(normalizedScore5 * 2 * 10) / 10
    );

    const item: ExpertCitationItem = {
      id,
      sourceSlug,
      sourceName,
      sourceDomain,
      sourceKind: rawKind,
      sourceUrl,
      rawScore,
      rawScaleMax,
      normalizedScore5,
      normalizedScore10,
      testedVariantNote: testedVariantNoteRaw || null,
      publishedAt,
    };

    const existing = dedupedBySlug.get(sourceSlug);
    if (!existing || publishedMs > existing.publishedMs) {
      dedupedBySlug.set(sourceSlug, { item, publishedMs });
    }
  }

  const entries: { item: ExpertCitationItem; publishedMs: number }[] = [];
  for (const entry of dedupedBySlug.values()) {
    appendItem(entries, entry);
  }
  entries.sort((a, b) => {
    if (b.publishedMs > a.publishedMs) return 1;
    if (b.publishedMs < a.publishedMs) return -1;
    return a.item.sourceSlug.localeCompare(b.item.sourceSlug);
  });

  const result: ExpertCitationItem[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    appendItem(result, entries[i]!.item);
  }
  return result;
}

export function toApiExpertCitation(
  citation: ExpertCitationItem
): ApiExpertCitation {
  const rawKind = ownProp(citation, 'sourceKind');
  const sourceKind: ExpertSourceKind =
    typeof rawKind === 'string' &&
    VALID_SOURCE_KINDS.has(rawKind as ExpertSourceKind)
      ? (rawKind as ExpertSourceKind)
      : 'editorial_publication';
  const rawNote = ownProp(citation, 'testedVariantNote');
  const testedVariantNote =
    typeof rawNote === 'string' ? cleanText(rawNote) || null : null;

  const sourceSlug = cleanText(ownProp(citation, 'sourceSlug'));
  const sourceName = cleanText(ownProp(citation, 'sourceName'));
  const sourceDomain = cleanText(ownProp(citation, 'sourceDomain'));
  const rawSourceUrl = ownProp(citation, 'sourceUrl');
  const isAutomatedBenchmark = isAutomatedBenchmarkSource({
    sourceKind,
    domain: sourceDomain,
    slug: sourceSlug,
    sourceName,
    sourceUrl: rawSourceUrl,
  });
  const sanitizedUrl = sanitizeCitationUrl(rawSourceUrl);
  const sourceUrl = isAutomatedBenchmark
    ? AUTOMATED_BENCHMARK_METHODOLOGY_URL
    : (sanitizedUrl ?? '');

  return {
    id: cleanText(ownProp(citation, 'id')),
    source_slug: sourceSlug,
    source_name: sourceName,
    source_domain: sourceDomain,
    source_kind: sourceKind,
    is_automated_benchmark: isAutomatedBenchmark,
    source_url: sourceUrl,
    raw_score: ownFiniteNumber(citation, 'rawScore', 0),
    raw_scale_max: ownFiniteNumber(citation, 'rawScaleMax', 0),
    normalized_score_5: ownFiniteNumber(citation, 'normalizedScore5', 0),
    normalized_score_10: ownFiniteNumber(citation, 'normalizedScore10', 0),
    tested_variant_note: testedVariantNote,
    published_at: cleanText(ownProp(citation, 'publishedAt')),
  };
}

/**
 * Objective measurable criteria keys allowed from Rate's first-party automated
 * place and chain benchmarks (matching DOS/Rate-Services#1771). Every other
 * criterion on place, chain, and generic service categories represents
 * subjective human experience (hygiene, staff attitude, teaching/medical
 * expertise, ambiance, service quality, wait-time experience, etc.) and must
 * display "Not rated yet" until rated by real users or verified external experts.
 */
export const OBJECTIVE_PLACE_BENCHMARK_CRITERIA_KEYS: ReadonlySet<string> =
  new Set(['location', 'convenience']);

export const OBJECTIVE_REAL_ESTATE_PROJECT_BENCHMARK_CRITERIA_KEYS: ReadonlySet<string> =
  new Set(['location', 'legal_progress', 'amenities']);

export const AUTOMATED_PLACE_AND_SERVICE_BENCHMARK_CATEGORIES: ReadonlySet<string> =
  new Set([
    'restaurants',
    'cafes',
    'hotels',
    'homestays',
    'dental-clinics',
    'gyms-fitness',
    'spas-aesthetics',
    'english-centers',
    'bank-branches',
    'hospitals-clinics',
    'schools',
    'chains',
    'services',
  ]);

/**
 * Subjective human-care, hygiene, staff-attitude, and customer-support
 * criteria keys that an automated telemetry/metadata formula cannot evaluate
 * across any category when `expert_score_origin === 'automated_benchmark'`.
 */
export const UNIVERSAL_SUBJECTIVE_HUMAN_CRITERIA_KEYS: ReadonlySet<string> =
  new Set([
    'hygiene',
    'cleanliness',
    'security_hygiene',
    'service_attitude',
    'attitude',
    'response_attitude',
    'service_quality',
    'service',
    'support_quality',
    'customer_service',
    'after_sales',
    'food_quality',
    'room_quality',
    'ambiance',
    'handover_quality',
  ]);

const CATEGORIES_WITH_SUBJECTIVE_AUTOMATED_CRITERIA: ReadonlySet<string> =
  new Set([
    ...AUTOMATED_PLACE_AND_SERVICE_BENCHMARK_CATEGORIES,
    'real-estate-projects',
    'real-estate-developers',
    'real-estate-contractors',
    'property-management',
    'banks',
    'hosting-providers',
    'telecom-providers',
    'bank-savings',
    'credit-cards',
    'internet-telecom',
    'vps-hosting',
  ]);

/**
 * True when `categorySlug` contains one or more subjective human criteria that
 * must render "Not rated yet" instead of formula scores on automated-benchmark-only
 * items with zero user reviews.
 */
export function hasSubjectiveAutomatedBenchmarkCriteria(
  categorySlug: unknown
): boolean {
  const cat = cleanText(categorySlug, 64).toLowerCase();
  if (!cat) return false;
  return CATEGORIES_WITH_SUBJECTIVE_AUTOMATED_CRITERIA.has(cat);
}

/**
 * True when `criterionKey` on `categorySlug` represents subjective human
 * judgment that must never display a formula-generated score on an
 * automated-benchmark-only item (`expert_score_origin === 'automated_benchmark'`).
 */
export function isSubjectiveAutomatedBenchmarkCriterion(
  categorySlug: unknown,
  criterionKey: unknown
): boolean {
  const key = cleanText(criterionKey, 64);
  if (!key) return false;
  if (UNIVERSAL_SUBJECTIVE_HUMAN_CRITERIA_KEYS.has(key)) {
    return true;
  }
  const cat = cleanText(categorySlug, 64).toLowerCase();
  if (AUTOMATED_PLACE_AND_SERVICE_BENCHMARK_CATEGORIES.has(cat)) {
    return !OBJECTIVE_PLACE_BENCHMARK_CRITERIA_KEYS.has(key);
  }
  if (cat === 'real-estate-projects') {
    return !OBJECTIVE_REAL_ESTATE_PROJECT_BENCHMARK_CRITERIA_KEYS.has(key);
  }
  if (cat === 'real-estate-contractors') {
    return (
      key === 'structural_quality' ||
      key === 'finishing_me' ||
      key === 'warranty'
    );
  }
  return false;
}

function resolveIsAutomatedOnlyFlag(originOrRecord: unknown): boolean {
  if (typeof originOrRecord === 'boolean') return originOrRecord;
  if (typeof originOrRecord === 'string') {
    return isAutomatedBenchmarkOnlyOrigin(originOrRecord);
  }
  return isRecordAutomatedBenchmarkOnly(originOrRecord);
}

/**
 * Strips formula-scored subjective criteria keys from `expert_criteria_scores`
 * when an item's expert provenance is automated-benchmark-only
 * (`'automated_benchmark'`). External expert (`'external_expert'`), `'mixed'`,
 * and unannotated records return `rawScores` untouched.
 */
export function filterExpertCriteriaScoresForOrigin(
  rawScores: unknown,
  categorySlug: unknown,
  originOrRecord: unknown
): unknown {
  if (!resolveIsAutomatedOnlyFlag(originOrRecord)) {
    return rawScores;
  }
  if (!isPlainOrDelegatedRecord(rawScores)) {
    return {};
  }
  let rawKeys: string[];
  try {
    rawKeys = Object.keys(rawScores);
  } catch {
    return {};
  }
  const clean: Record<string, unknown> = {};
  const limit = Math.min(rawKeys.length, 128);
  for (let i = 0; i < limit; i += 1) {
    const key = rawKeys[i]!;
    if (UNSAFE_KEYS.has(key)) continue;
    if (isSubjectiveAutomatedBenchmarkCriterion(categorySlug, key)) continue;
    const val = ownProp(rawScores, key);
    if (val === undefined) continue;
    setOwnProperty(clean, key, val);
  }
  return clean;
}

/**
 * Stars out of 5 for one stored `expert_criteria_scores` value, unrounded.
 *
 * The stored unit is 0-5 for every origin, automated benchmarks included:
 * `rate.expert_criteria_scores_valid` rejects a citation criterion above 5 and
 * the database aggregate clamps to 5, so a stored value is never halved
 * (DOS/Rate#7222). Only a value above 5, which that contract cannot produce,
 * is still read as a legacy 0-10 score.
 */
export function expertCriterionToStars5(value: number): number | null {
  if (!Number.isFinite(value) || value <= 0 || value > 10) return null;
  return normalizeZero(value > 5 ? value / 2 : value);
}

/**
 * Extracts objective automated benchmark criterion scores (stars out of 5)
 * from the stored `expert_criteria_scores`. Keeps the stored precision so
 * display formatters round once (AGENTS.md 0.8). Subjective human criteria
 * are always excluded.
 */
export function extractObjectiveAutomatedBenchmarkCriteria5(
  rawScores: unknown,
  categorySlug: unknown,
  originOrRecord: unknown
): Record<string, number> {
  if (
    !resolveIsAutomatedOnlyFlag(originOrRecord) ||
    !isPlainOrDelegatedRecord(rawScores)
  ) {
    return {};
  }
  let rawKeys: string[];
  try {
    rawKeys = Object.keys(rawScores);
  } catch {
    return {};
  }
  const out: Record<string, number> = {};
  const limit = Math.min(rawKeys.length, 128);
  for (let i = 0; i < limit; i += 1) {
    const key = rawKeys[i]!;
    if (UNSAFE_KEYS.has(key)) continue;
    if (isSubjectiveAutomatedBenchmarkCriterion(categorySlug, key)) continue;
    const num = parsePositiveFiniteNumber(ownProp(rawScores, key));
    const stars5 = num === null ? null : expertCriterionToStars5(num);
    if (stars5 !== null) setOwnProperty(out, key, stars5);
  }
  return out;
}

function communityCriterionAliases(
  categorySlug: string,
  key: string
): readonly string[] {
  switch (key) {
    case 'display':
      return categorySlug === 'earbuds' ? [] : ['screen', 'man_hinh'];
    case 'sound':
      return categorySlug === 'earbuds'
        ? ['screen', 'audio', 'multimedia']
        : ['audio', 'multimedia'];
    case 'anc':
      return categorySlug === 'earbuds' ? ['camera'] : [];
    case 'health':
      return categorySlug === 'smartwatches' ? ['sensors'] : [];
    case 'apps':
      return categorySlug === 'smartwatches' ? ['connectivity'] : [];
    case 'performance':
      return ['hardware', 'hieu_nang'];
    case 'battery':
      return ['pin', 'endurance'];
    case 'value':
      return ['price_value', 'dang_tien', 'price'];
    case 'price':
      return ['value', 'price_value', 'dang_tien'];
    default:
      return [];
  }
}

/**
 * Reads a stored 0-5 community criterion score from `product.criteria_scores`
 * (either `{ score, writers }` entries or pre-flattened numbers), resolving
 * canonical keys first and falling back to historical legacy key aliases.
 */
export function readStoredCommunityCriterionScore5(
  rawCommunityScores: unknown,
  categorySlug: unknown,
  criterionKey: unknown,
  minWriters = 1
): number | null {
  if (!isPlainOrDelegatedRecord(rawCommunityScores)) return null;
  const key = cleanText(criterionKey, 64);
  if (!key || UNSAFE_KEYS.has(key)) return null;
  const cat = cleanText(categorySlug, 64).toLowerCase();
  const requiredWriters =
    typeof minWriters === 'number' &&
    Number.isFinite(minWriters) &&
    minWriters > 0
      ? minWriters
      : 1;
  const candidates = [key, ...communityCriterionAliases(cat, key)];
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]!;
    if (UNSAFE_KEYS.has(candidate)) continue;
    const entry = ownProp(rawCommunityScores, candidate);
    if (entry === undefined || entry === null) continue;
    if (typeof entry === 'number' || typeof entry === 'string') {
      const score = parsePositiveFiniteNumber(entry);
      if (score !== null && score <= 5) {
        return normalizeZero(score);
      }
      continue;
    }
    if (isPlainOrDelegatedRecord(entry)) {
      const writersRaw = ownProp(entry, 'writers');
      if (writersRaw !== undefined) {
        const writers = parsePositiveFiniteNumber(writersRaw);
        if (writers === null || writers < requiredWriters) continue;
      }
      const score = parsePositiveFiniteNumber(ownProp(entry, 'score'));
      if (score !== null && score <= 5) {
        return normalizeZero(score);
      }
    }
  }
  return null;
}

/**
 * Extracts a compact `Record<criterionKey, number>` map of stored 0-5
 * community criterion scores for the given category's canonical keys.
 */
export function extractStoredCommunityCriteria5(
  rawCommunityScores: unknown,
  categorySlug: unknown,
  criterionKeys: readonly string[],
  minWriters = 1
): Record<string, number> {
  if (
    !isPlainOrDelegatedRecord(rawCommunityScores) ||
    !Array.isArray(criterionKeys)
  ) {
    return {};
  }
  const out: Record<string, number> = {};
  const limit = Math.min(criterionKeys.length, 64);
  for (let i = 0; i < limit; i += 1) {
    const rawKey = criterionKeys[i];
    const key = cleanText(rawKey, 64);
    if (!key || UNSAFE_KEYS.has(key)) continue;
    const score = readStoredCommunityCriterionScore5(
      rawCommunityScores,
      categorySlug,
      key,
      minWriters
    );
    if (score !== null) {
      setOwnProperty(out, key, score);
    }
  }
  return out;
}
