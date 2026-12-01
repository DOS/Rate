import { useTranslations } from 'next-intl';
import { BsArrowUpRight, BsBuildings, BsChatSquareText } from 'react-icons/bs';
import type {
  RelationTypeCode,
  ReverseItemRelation,
  ReverseItemRelationStats,
} from '@repo/shared-data/rules';
import { IntentLink } from '@/components/elementary/IntentLink';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import StarRating from '@/components/elementary/StarRating';
import { Badge } from '@/components/ui/badge';
import { formatNumber } from '@/lib/locale-format';
import {
  isCanonicalCategorySlug,
  normalizeCompareFiveStarRating,
  resolveCompareExpertRating10,
} from '@/lib/rate-domain';

function averagePositive(values: readonly (number | null)[]): number | null {
  let sum = 0;
  let count = 0;
  for (const val of values) {
    if (val != null && Number.isFinite(val) && val > 0) {
      sum += val;
      count += 1;
    }
  }
  return count > 0 ? sum / count : null;
}

export interface ReverseRelatedItemsSectionProps {
  readonly reverse: readonly ReverseItemRelation[];
  readonly reverseStats: readonly ReverseItemRelationStats[];
  readonly entityName: string;
  readonly locale?: string;
  readonly excludeListRelationTypes?: readonly RelationTypeCode[];
  readonly mode?: 'default' | 'chain';
}

function sourceHref(rel: ReverseItemRelation): string {
  const cat =
    rel.item.category_slug && isCanonicalCategorySlug(rel.item.category_slug)
      ? rel.item.category_slug
      : 'real-estate-projects';
  return `/${cat}/${encodeURIComponent(rel.item.slug)}`;
}

function resolveReverseGroupLabel(
  relationType: RelationTypeCode,
  fallbackVi: string,
  fallbackEn: string,
  locale: string | undefined,
  t: ReturnType<typeof useTranslations<'productDetail'>>
): string {
  const msgKey = `relatedReverse_${relationType}` as const;
  if (t.has(msgKey as never)) {
    return t(msgKey as never);
  }
  return locale === 'vi' ? fallbackVi : fallbackEn;
}

/**
 * Reverse-relation Track Record KPI strip + clickable portfolio grid rendered on
 * organization detail pages (developers, contractors, property management).
 * Every score uses 5-star `<StarRating>` / `<ExpertStarRating>` (Rule 8).
 */
export default function ReverseRelatedItemsSection({
  reverse,
  reverseStats,
  entityName,
  locale,
  excludeListRelationTypes = [],
  mode = 'default',
}: ReverseRelatedItemsSectionProps) {
  const t = useTranslations('productDetail');
  const validReverse = Array.isArray(reverse) ? reverse : [];
  const validStats = Array.isArray(reverseStats) ? reverseStats : [];
  const hasPositiveStats = validStats.some((s) => s.item_count > 0);
  if (validReverse.length === 0 && !hasPositiveStats) return null;

  const grouped = new Map<RelationTypeCode, ReverseItemRelation[]>();
  for (const rel of validReverse) {
    const list = grouped.get(rel.relation_type);
    if (list) list.push(rel);
    else grouped.set(rel.relation_type, [rel]);
  }

  // Deduplicate portfolio-wide KPIs by unique source item ID across all
  // relation types so an organization holding multiple roles on the same
  // project (e.g. developed_by + managed_by) never double-counts that project
  // or its reviews (#2082).
  const uniqueItemsById = new Map<string, ReverseItemRelation['item']>();
  for (const rel of validReverse) {
    if (!uniqueItemsById.has(rel.item.id)) {
      uniqueItemsById.set(rel.item.id, rel.item);
    }
  }
  const uniqueItems = Array.from(uniqueItemsById.values());

  const excludedSet = new Set<RelationTypeCode>(excludeListRelationTypes);
  const visibleGroups = Array.from(grouped.entries()).filter(
    ([relationType]) => !excludedSet.has(relationType)
  );

  const singleRoleStat =
    validStats.length === 1 && (grouped.size === 1 || validReverse.length === 0)
      ? validStats[0]
      : undefined;

  const totalLinkedItems =
    singleRoleStat && singleRoleStat.item_count >= uniqueItems.length
      ? singleRoleStat.item_count
      : uniqueItems.length;

  const uniqueReviewSum = uniqueItems.reduce(
    (sum, item) => sum + (item.authentic_review_count || 0),
    0
  );
  const totalAuthenticReviews =
    singleRoleStat && singleRoleStat.item_count >= uniqueItems.length
      ? singleRoleStat.total_authentic_reviews
      : uniqueReviewSum;

  const rawAvgExpert =
    singleRoleStat && singleRoleStat.item_count >= uniqueItems.length
      ? singleRoleStat.avg_expert_rating
      : averagePositive(uniqueItems.map((item) => item.expert_rating));
  const avgExpertScore10 = resolveCompareExpertRating10({
    expert_rating: rawAvgExpert,
  });

  const rawAvgUser =
    singleRoleStat && singleRoleStat.item_count >= uniqueItems.length
      ? singleRoleStat.avg_user_rating
      : averagePositive(
          uniqueItems.map(
            (item) => item.rating_score ?? item.user_rating_weighted
          )
        );
  const avgUserStars =
    rawAvgUser != null ? normalizeCompareFiveStarRating(rawAvgUser) : 0;

  return (
    <section
      id="related-portfolio-section"
      className="rate-card mb-4 p-4"
      data-testid="reverse-related-items-section"
      aria-labelledby="related-portfolio-heading"
    >
      <div className="d-flex flex-column flex-md-row justify-content-between align-items-md-center mb-3 gap-2">
        <div>
          <span className="rate-eyebrow mb-1 d-inline-block">
            {t('relatedTrackRecordEyebrow')}
          </span>
          <h2 id="related-portfolio-heading" className="h4 fw-bold mb-0">
            {mode === 'chain'
              ? t('relatedTrackRecordChainHeading', { name: entityName })
              : t('relatedTrackRecordHeading', { name: entityName })}
          </h2>
        </div>
      </div>

      {/* Track Record KPI strip */}
      <div className={visibleGroups.length > 0 ? 'row g-3 mb-4' : 'row g-3'}>
        <div className="col-6 col-md-3">
          <div
            className="h-100 rounded-3 p-3"
            style={{
              background: 'var(--rate-surface-muted, rgba(148,163,184,0.08))',
              border: '1px solid var(--rate-glass-border)',
            }}
          >
            <div
              className="d-flex align-items-center gap-1 mb-1"
              style={{ fontSize: '0.78rem', color: 'var(--rate-fg-secondary)' }}
            >
              <BsBuildings aria-hidden="true" />
              <span>
                {mode === 'chain'
                  ? t('relatedKpiBranchCountLabel')
                  : t('relatedKpiCountLabel')}
              </span>
            </div>
            <div className="fs-4 fw-bold">
              {formatNumber(totalLinkedItems, locale)}
            </div>
          </div>
        </div>

        <div className="col-6 col-md-3">
          <div
            className="h-100 rounded-3 p-3"
            style={{
              background: 'var(--rate-surface-muted, rgba(148,163,184,0.08))',
              border: '1px solid var(--rate-glass-border)',
            }}
          >
            <div
              className="mb-1"
              style={{ fontSize: '0.78rem', color: 'var(--rate-fg-secondary)' }}
            >
              {t('relatedKpiAvgExpertLabel')}
            </div>
            {avgExpertScore10 != null ? (
              <ExpertStarRating score10={avgExpertScore10} size="sm" />
            ) : (
              <span
                className="fw-semibold"
                style={{ color: 'var(--rate-fg-secondary)' }}
              >
                -
              </span>
            )}
          </div>
        </div>

        <div className="col-6 col-md-3">
          <div
            className="h-100 rounded-3 p-3"
            style={{
              background: 'var(--rate-surface-muted, rgba(148,163,184,0.08))',
              border: '1px solid var(--rate-glass-border)',
            }}
          >
            <div
              className="mb-1"
              style={{ fontSize: '0.78rem', color: 'var(--rate-fg-secondary)' }}
            >
              {t('relatedKpiAvgUserLabel')}
            </div>
            {avgUserStars > 0 ? (
              <StarRating value={avgUserStars} size="sm" />
            ) : (
              <span
                className="fw-semibold"
                style={{ color: 'var(--rate-fg-secondary)' }}
              >
                -
              </span>
            )}
          </div>
        </div>

        <div className="col-6 col-md-3">
          <div
            className="h-100 rounded-3 p-3"
            style={{
              background: 'var(--rate-surface-muted, rgba(148,163,184,0.08))',
              border: '1px solid var(--rate-glass-border)',
            }}
          >
            <div
              className="d-flex align-items-center gap-1 mb-1"
              style={{ fontSize: '0.78rem', color: 'var(--rate-fg-secondary)' }}
            >
              <BsChatSquareText aria-hidden="true" />
              <span>{t('relatedKpiReviewsLabel')}</span>
            </div>
            <div className="fs-4 fw-bold">
              {formatNumber(totalAuthenticReviews, locale)}
            </div>
          </div>
        </div>
      </div>

      {/* Linked source items grouped by relation type */}
      {visibleGroups.map(([relationType, items]) => {
        const first = items[0]!;
        const groupTitle = resolveReverseGroupLabel(
          relationType,
          first.reverse_label_vi,
          first.reverse_label_en,
          locale,
          t
        );
        return (
          <div key={relationType} className="mb-3 last:mb-0">
            <h3
              className="h6 fw-semibold mb-2"
              style={{ color: 'var(--rate-fg-secondary)' }}
            >
              {groupTitle} ({formatNumber(items.length, locale)})
            </h3>
            <div className="row g-3">
              {items.map((rel) => {
                const userStars = normalizeCompareFiveStarRating(
                  rel.item.rating_score ?? rel.item.user_rating_weighted
                );
                const expertScore10 = resolveCompareExpertRating10({
                  expert_rating: rel.item.expert_rating,
                });
                const roleScope = [rel.role_label, rel.phase_or_scope]
                  .filter(Boolean)
                  .join(' - ');

                return (
                  <div key={rel.id} className="col-12 col-md-6">
                    <IntentLink
                      href={sourceHref(rel)}
                      className="d-flex flex-column justify-content-between h-100 rounded-3 p-3 text-decoration-none"
                      data-testid={`reverse-related-item-${rel.item.slug}`}
                      style={{
                        background:
                          'var(--rate-surface-muted, rgba(148,163,184,0.06))',
                        border: '1px solid var(--rate-glass-border)',
                        color: 'var(--rate-fg-primary)',
                      }}
                    >
                      <div>
                        <div className="d-flex justify-content-between align-items-start gap-2 mb-1">
                          <span className="fw-semibold">{rel.item.name}</span>
                          <BsArrowUpRight
                            aria-hidden="true"
                            className="shrink-0 mt-1"
                            style={{
                              fontSize: '0.8rem',
                              color: 'var(--rate-fg-secondary)',
                            }}
                          />
                        </div>
                        {roleScope && (
                          <div className="d-flex flex-wrap gap-1 mb-2">
                            <Badge variant="secondary">{roleScope}</Badge>
                          </div>
                        )}
                      </div>

                      <div className="d-flex align-items-center flex-wrap gap-2 mt-1">
                        <StarRating
                          value={userStars > 0 ? userStars : null}
                          count={rel.item.authentic_review_count}
                          size="sm"
                        />
                        {expertScore10 != null && (
                          <ExpertStarRating score10={expertScore10} size="sm" />
                        )}
                      </div>
                    </IntentLink>
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
    </section>
  );
}
