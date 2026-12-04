import { formatPercent, formatPlainNumber } from './locale-format';

export type ExpertSourceKind =
  'lab_benchmark' | 'editorial_publication' | 'public_telemetry';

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

const CONTROL_CHAR_REGEX = /\p{Cc}/u;

export function isExpertCitationsMissingSchemaError(
  error: { code?: unknown } | null | undefined
): boolean {
  return (
    typeof error?.code === 'string' &&
    EXPERT_CITATIONS_MISSING_SCHEMA_CODES.has(error.code)
  );
}

const OWN_HOSTS = new Set(['rate.vn', 'www.rate.vn']);
// Case-insensitive like the locale matcher in src/proxy.ts (`/VI/x` too).
const LOCALE_PREFIX_REGEX = /^\/(?:vi|en|cs)(?=\/|$)/i;

/**
 * Accepts only valid `http:` or `https:` citation URLs with a non-empty host
 * and no embedded credentials or control characters. A link to rate.vn
 * itself loses a stored locale prefix (`/vi/cafes/x` -> `/cafes/x`): the
 * site serves unprefixed paths and answers a prefixed one with a redirect
 * (DOS/Rate#2380).
 */
export function sanitizeCitationUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_REGEX.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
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
        .replace(/^\/{2,}/, '/');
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
  const roundedScore = Math.round(rawScore * 100) / 100;
  const roundedScaleMax = Math.round(rawScaleMax * 100) / 100;
  if (roundedScaleMax === 100) {
    return formatPercent(roundedScore, locale);
  }
  return `${formatPlainNumber(roundedScore, locale)}/${formatPlainNumber(roundedScaleMax, locale)}`;
}

/**
 * Formats an ISO timestamp as UTC `MM/YYYY` (e.g. `08/2026`) so SSR and client
 * hydration match across time zones.
 */
export function formatCitationMonthYear(publishedAt: string): string {
  if (typeof publishedAt !== 'string' || !publishedAt.trim()) return '';
  const ms = Date.parse(publishedAt);
  if (!Number.isFinite(ms)) return '';
  const date = new Date(ms);
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const year = date.getUTCFullYear();
  return `${month}/${year}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function cleanText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\p{Cc}+/gu, ' ').trim();
}

function extractEmbeddedSource(
  raw: Record<string, unknown>
): Record<string, unknown> | null {
  const joined = ownProp(raw, 'expert_sources');
  if (Array.isArray(joined)) {
    const first = joined[0];
    return isPlainRecord(first) ? first : null;
  }
  return isPlainRecord(joined) ? joined : null;
}

function parsePositiveFiniteNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

/**
 * Validates raw PostgREST citation rows, drops malformed or unsafe-URL rows,
 * computes `normalizedScore10`, deduplicates by `sourceSlug` keeping the newest
 * `publishedAt`, and sorts descending by `publishedAt`.
 */
export function normalizeExpertCitationRows(
  rows: unknown[]
): ExpertCitationItem[] {
  if (!Array.isArray(rows) || rows.length === 0) return [];

  const dedupedBySlug = new Map<
    string,
    { item: ExpertCitationItem; publishedMs: number }
  >();

  for (const raw of rows) {
    if (!isPlainRecord(raw)) continue;

    if (ownProp(raw, 'status') !== 'published') continue;

    const id = cleanText(ownProp(raw, 'id'));
    if (!id) continue;

    const source = extractEmbeddedSource(raw);
    if (!source) continue;
    if (ownProp(source, 'is_active') !== true) continue;

    const sourceSlug = cleanText(ownProp(source, 'slug')).toLowerCase();
    const sourceName = cleanText(ownProp(source, 'name'));
    const sourceDomain = cleanText(ownProp(source, 'domain')).toLowerCase();
    const rawKind = cleanText(
      ownProp(source, 'source_kind')
    ) as ExpertSourceKind;
    if (
      !sourceSlug ||
      !sourceName ||
      !sourceDomain ||
      !VALID_SOURCE_KINDS.has(rawKind)
    ) {
      continue;
    }

    const sourceUrl = sanitizeCitationUrl(ownProp(raw, 'source_url'));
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

    const publishedAt = cleanText(ownProp(raw, 'published_at'));
    const publishedMs = publishedAt ? Date.parse(publishedAt) : Number.NaN;
    if (!publishedAt || !Number.isFinite(publishedMs)) continue;

    const testedVariantNoteRaw = cleanText(ownProp(raw, 'tested_variant_note'));
    const normalizedScore10 = Math.round(normalizedScore5 * 2 * 10) / 10;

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

  return Array.from(dedupedBySlug.values())
    .sort(
      (a, b) =>
        b.publishedMs - a.publishedMs ||
        a.item.sourceSlug.localeCompare(b.item.sourceSlug)
    )
    .map((entry) => entry.item);
}

export function toApiExpertCitation(
  citation: ExpertCitationItem
): ApiExpertCitation {
  return {
    id: citation.id,
    source_slug: citation.sourceSlug,
    source_name: citation.sourceName,
    source_domain: citation.sourceDomain,
    source_kind: citation.sourceKind,
    source_url: citation.sourceUrl,
    raw_score: citation.rawScore,
    raw_scale_max: citation.rawScaleMax,
    normalized_score_5: citation.normalizedScore5,
    normalized_score_10: citation.normalizedScore10,
    tested_variant_note: citation.testedVariantNote,
    published_at: citation.publishedAt,
  };
}
