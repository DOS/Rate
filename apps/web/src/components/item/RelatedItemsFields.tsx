import { useTranslations } from 'next-intl';
import { RouteUiIcon } from '@/components/elementary/RouteUiIcon';
import type {
  ForwardItemRelation,
  RelationTypeCode,
} from '@repo/shared-data/rules';
import { IntentLink } from '@/components/elementary/IntentLink';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import StarRating from '@/components/elementary/StarRating';
import {
  readExpertScoreOrigin,
  type ExpertScoreOrigin,
} from '@/lib/expert-citations';
import {
  isCanonicalCategorySlug,
  normalizeCompareFiveStarRating,
  resolveCompareExpertRating10,
} from '@/lib/rate-domain';

export interface RelatedItemsFieldsProps {
  readonly forward: readonly ForwardItemRelation[];
  readonly locale?: string;
  readonly sourceCategorySlug?: string;
}

export interface SafeForwardRelation {
  readonly id: string;
  readonly relation_type: RelationTypeCode;
  readonly forward_label_vi: string;
  readonly forward_label_en: string;
  readonly role_label: string;
  readonly phase_or_scope: string;
  readonly item: {
    readonly slug: string;
    readonly name: string;
    readonly category_slug: string | null;
    readonly userStars: number;
    readonly expertScore10: number | null;
    readonly authentic_review_count: number | undefined;
    readonly expert_score_origin?: ExpertScoreOrigin | null;
  };
}

const MAX_FORWARD_RELATIONS = 100;
const MAX_SLUG_LENGTH = 200;
const MAX_TEXT_LENGTH = 200;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const RELATION_TYPE_RE = /^[a-z][a-z0-9_]{0,63}$/;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;
const CONTROL_CHARS_GLOBAL_RE = /\p{Cc}+/gu;
const UNSAFE_SLUG_CHARS_RE = /[/?#\\]/;
const BLOCKED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function readOwnProp(obj: Record<string, unknown>, key: string): unknown {
  if (BLOCKED_KEYS.has(key)) return undefined;
  try {
    if (!Object.hasOwn(obj, key)) return undefined;
    return obj[key];
  } catch {
    return undefined;
  }
}

function sliceSurrogateSafe(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  let end = maxLen;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

/**
 * Strips lone UTF-16 surrogates BEFORE control characters so sequences such as
 * `\uD800\u0000\uDC00` cannot coalesce into a surrogate pair, then bounds length
 * on a UTF-16 surrogate boundary.
 */
export function sanitizeRelationText(
  value: unknown,
  maxLen: number = MAX_TEXT_LENGTH
): string {
  if (typeof value !== 'string') return '';
  const safeMax =
    Number.isFinite(maxLen) && maxLen > 0 ? Math.floor(maxLen) : 0;
  if (safeMax === 0) return '';
  const boundedInput = sliceSurrogateSafe(value, safeMax * 4);
  const cleaned = boundedInput
    .replace(LONE_SURROGATE_GLOBAL_RE, '')
    .replace(CONTROL_CHARS_GLOBAL_RE, '')
    .trim();
  if (!cleaned) return '';
  return sliceSurrogateSafe(cleaned, safeMax).trim();
}

/**
 * Validates an entity slug for link href construction, rejecting empty strings,
 * path traversal, URL delimiters, control characters, and lone surrogates.
 */
export function sanitizeRelationSlug(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_SLUG_LENGTH) return null;
  if (
    BLOCKED_KEYS.has(trimmed) ||
    trimmed === '.' ||
    trimmed.includes('..') ||
    UNSAFE_SLUG_CHARS_RE.test(trimmed) ||
    HAS_LONE_SURROGATE_RE.test(trimmed) ||
    HAS_CONTROL_CHAR_RE.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function readFiniteNonNegative(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const normalized = Object.is(value, -0) ? 0 : value;
  return normalized >= 0 ? normalized : null;
}

function normalizeStars(value: unknown): number {
  const num = readFiniteNonNegative(value);
  if (num === null) return 0;
  const stars = normalizeCompareFiveStarRating(num);
  if (typeof stars !== 'number' || !Number.isFinite(stars) || stars <= 0) {
    return 0;
  }
  return Object.is(stars, -0) ? 0 : stars;
}

function normalizeExpertScore(value: unknown): number | null {
  const num = readFiniteNonNegative(value);
  if (num === null) return null;
  const score = resolveCompareExpertRating10({ expert_rating: num });
  if (typeof score !== 'number' || !Number.isFinite(score) || score <= 0) {
    return null;
  }
  return Object.is(score, -0) ? 0 : score;
}

function sanitizeCategorySlug(value: unknown): string | null {
  const clean = sanitizeRelationSlug(value);
  if (!clean) return null;
  return isCanonicalCategorySlug(clean) ? clean : null;
}

/**
 * Safely iterates and validates forward relation entries using bounded own
 * integer-key traversal, guarding sparse arrays, revoked Proxies, throwing
 * getters, unsafe slugs, and non-finite rating values.
 */
export function sanitizeForwardRelations(
  forward: unknown
): SafeForwardRelation[] {
  let isArr = false;
  try {
    isArr = Array.isArray(forward);
  } catch {
    return [];
  }
  if (!isArr) return [];

  let len = 0;
  try {
    const rawLen = (forward as readonly unknown[]).length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen <= 0
    ) {
      return [];
    }
    len = rawLen;
  } catch {
    return [];
  }

  let ownKeys: string[];
  try {
    ownKeys = Object.keys(forward as object);
  } catch {
    return [];
  }

  const result: SafeForwardRelation[] = [];
  let visited = 0;

  for (let i = 0; i < ownKeys.length; i += 1) {
    const key = ownKeys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const idx = Number(key);
    if (!Number.isSafeInteger(idx) || idx < 0 || idx >= len) continue;
    visited += 1;
    if (visited > MAX_FORWARD_RELATIONS) break;

    let entry: unknown;
    try {
      entry = (forward as readonly unknown[])[idx];
    } catch {
      continue;
    }
    if (!isPlainObject(entry)) continue;
    if (readOwnProp(entry, 'is_clickable_field') === false) continue;

    const rawRelationType = readOwnProp(entry, 'relation_type');
    if (
      typeof rawRelationType !== 'string' ||
      BLOCKED_KEYS.has(rawRelationType) ||
      !RELATION_TYPE_RE.test(rawRelationType)
    ) {
      continue;
    }

    const rawItem = readOwnProp(entry, 'item');
    if (!isPlainObject(rawItem)) continue;

    const slug = sanitizeRelationSlug(readOwnProp(rawItem, 'slug'));
    if (!slug) continue;

    const name = sanitizeRelationText(readOwnProp(rawItem, 'name'));
    if (!name) continue;

    const categorySlug = sanitizeCategorySlug(
      readOwnProp(rawItem, 'category_slug')
    );
    const rawRating =
      readOwnProp(rawItem, 'rating_score') ??
      readOwnProp(rawItem, 'user_rating_weighted');
    const userStars = normalizeStars(rawRating);
    const expertScore10 = normalizeExpertScore(
      readOwnProp(rawItem, 'expert_rating')
    );
    const rawReviewCount = readFiniteNonNegative(
      readOwnProp(rawItem, 'authentic_review_count')
    );
    const reviewCount =
      rawReviewCount !== null ? Math.trunc(rawReviewCount) : undefined;
    const expertScoreOrigin = readExpertScoreOrigin(rawItem);

    const id =
      sanitizeRelationText(readOwnProp(entry, 'id'), 128) ||
      `${rawRelationType}:${slug}:${idx}`;

    result.push({
      id,
      relation_type: rawRelationType as RelationTypeCode,
      forward_label_vi: sanitizeRelationText(
        readOwnProp(entry, 'forward_label_vi'),
        120
      ),
      forward_label_en: sanitizeRelationText(
        readOwnProp(entry, 'forward_label_en'),
        120
      ),
      role_label: sanitizeRelationText(readOwnProp(entry, 'role_label'), 120),
      phase_or_scope: sanitizeRelationText(
        readOwnProp(entry, 'phase_or_scope'),
        120
      ),
      item: {
        slug,
        name,
        category_slug: categorySlug,
        userStars,
        expertScore10,
        authentic_review_count: reviewCount,
        ...(expertScoreOrigin
          ? { expert_score_origin: expertScoreOrigin }
          : {}),
      },
    });
  }

  return result;
}

function fallbackTargetCategory(
  relationType: RelationTypeCode,
  sourceCategorySlug?: string | null
): string {
  switch (relationType) {
    case 'issued_by':
      return 'banks';
    case 'part_of_chain':
      return 'chains';
    case 'built_by':
      return 'real-estate-contractors';
    case 'managed_by':
      return 'property-management';
    case 'provided_by':
      return sourceCategorySlug === 'internet-telecom'
        ? 'telecom-providers'
        : 'hosting-providers';
    default:
      return 'real-estate-developers';
  }
}

export function buildRelatedItemHref(
  rel: Pick<SafeForwardRelation, 'relation_type' | 'item'>,
  sourceCategorySlug?: unknown
): string {
  const safeSource = sanitizeCategorySlug(sourceCategorySlug);
  const cat =
    rel.item.category_slug && isCanonicalCategorySlug(rel.item.category_slug)
      ? rel.item.category_slug
      : fallbackTargetCategory(rel.relation_type, safeSource);
  return `/${cat}/${encodeURIComponent(rel.item.slug)}`;
}

function resolveRelationLabel(
  rel: SafeForwardRelation,
  locale: string | undefined,
  t: ReturnType<typeof useTranslations<'productDetail'>>
): string {
  const safeLocale = typeof locale === 'string' ? locale : undefined;
  if (
    rel.relation_type === 'part_of_chain' &&
    rel.item.category_slug === 'banks'
  ) {
    return safeLocale === 'vi'
      ? 'Thuộc ngân hàng'
      : safeLocale === 'cs'
        ? 'Banka'
        : 'Bank';
  }
  const msgKey = `relatedForward_${rel.relation_type}` as const;
  try {
    if (t.has(msgKey as never)) {
      return t(msgKey as never);
    }
  } catch {
    // Fall back to sanitized relation labels below
  }
  return safeLocale === 'vi' ? rel.forward_label_vi : rel.forward_label_en;
}

/**
 * Clickable partner / related-entity badges rendered inside `ProductDetailView`
 * overview/specs area (e.g. Developer, Main Contractor, Property Management).
 * All mini-scores render strictly on the 5-star scale (Rule 8).
 */
export default function RelatedItemsFields({
  forward,
  locale,
  sourceCategorySlug,
}: RelatedItemsFieldsProps) {
  const t = useTranslations('productDetail');
  const clickable = sanitizeForwardRelations(forward);
  if (clickable.length === 0) return null;

  const grouped = new Map<RelationTypeCode, SafeForwardRelation[]>();
  for (const rel of clickable) {
    const list = grouped.get(rel.relation_type);
    if (list) list.push(rel);
    else grouped.set(rel.relation_type, [rel]);
  }

  return (
    <div
      className="rate-related-items-fields mt-[12px] border-t-[1px] border-solid border-border-subtle pt-[12px]"
      data-testid="related-items-fields"
    >
      <div className="mb-[8px] flex items-center gap-[8px] text-[0.8125rem] font-semibold tracking-[0.02em] text-fg-secondary">
        <RouteUiIcon
          name="buildingCheck"
          className="shrink-0"
          aria-hidden="true"
        />
        <span>{t('relatedEntitiesHeading')}</span>
      </div>

      <dl className="mb-[0px]! flex flex-col gap-[8px]">
        {Array.from(grouped.entries()).map(([relationType, entries]) => {
          const lead = entries[0]!;
          const label = resolveRelationLabel(lead, locale, t);
          return (
            <div
              key={relationType}
              className="flex flex-col gap-[8px] sm:flex-row sm:items-center"
            >
              <dt className="mb-[0px]! shrink-0 text-[0.84rem] font-medium whitespace-nowrap text-fg-secondary sm:min-w-[156px]">
                {label}
              </dt>
              <dd className="mb-[0px]! flex flex-wrap gap-[8px]">
                {entries.map((rel) => {
                  const qualifier = [rel.role_label, rel.phase_or_scope]
                    .filter(Boolean)
                    .join(' - ');
                  return (
                    <IntentLink
                      key={rel.id}
                      href={buildRelatedItemHref(rel, sourceCategorySlug)}
                      data-slot="link"
                      data-testid={`related-item-link-${rel.relation_type}`}
                      className="inline-flex min-h-11 flex-wrap items-center gap-[8px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-elevated px-[12px] py-[6px] text-[0.85rem] text-fg-primary! no-underline! transition-colors hover:border-border-strong hover:bg-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring sm:min-h-9"
                    >
                      <span className="font-semibold text-fg-primary">
                        {rel.item.name}
                      </span>
                      {qualifier && (
                        <span className="text-[13px] text-fg-secondary">
                          ({qualifier})
                        </span>
                      )}
                      {rel.item.userStars > 0 && (
                        <StarRating
                          value={rel.item.userStars}
                          count={rel.item.authentic_review_count}
                          size="sm"
                        />
                      )}
                      {rel.item.expertScore10 != null && (
                        <ExpertStarRating
                          score10={rel.item.expertScore10}
                          size="sm"
                          isAutomatedBenchmark={
                            rel.item.expert_score_origin ===
                            'automated_benchmark'
                          }
                        />
                      )}
                      <RouteUiIcon
                        name="arrowUpRight"
                        aria-hidden="true"
                        className="shrink-0 text-[13px] text-fg-secondary"
                      />
                    </IntentLink>
                  );
                })}
              </dd>
            </div>
          );
        })}
      </dl>
    </div>
  );
}
