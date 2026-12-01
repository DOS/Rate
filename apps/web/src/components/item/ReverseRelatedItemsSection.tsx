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
import { formatCustomFieldEntry } from '@/lib/custom-fields-display';
import { formatNumber } from '@/lib/locale-format';
import {
  isCanonicalCategorySlug,
  normalizeCompareFiveStarRating,
} from '@/lib/rate-domain';

function safeExpertScore10(raw: unknown): number | null {
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) && n > 0 && n <= 10 ? n : null;
}

function weightedAverage(
  stats: readonly ReverseItemRelationStats[],
  pick: (stat: ReverseItemRelationStats) => number | null
): number | null {
  let weightedSum = 0;
  let weightTotal = 0;
  for (const stat of stats) {
    const val = pick(stat);
    if (val == null || !Number.isFinite(val) || val <= 0) continue;
    const weight = stat.item_count > 0 ? stat.item_count : 1;
    weightedSum += val * weight;
    weightTotal += weight;
  }
  return weightTotal > 0 ? weightedSum / weightTotal : null;
}

export interface ReverseRelatedItemsSectionProps {
  readonly reverse: readonly ReverseItemRelation[];
  readonly reverseStats: readonly ReverseItemRelationStats[];
  readonly entityName: string;
  readonly locale?: string;
}

function sourceHref(rel: ReverseItemRelation): string {
  const cat =
    rel.source.category_slug &&
    isCanonicalCategorySlug(rel.source.category_slug)
      ? rel.source.category_slug
      : 'real-estate-projects';
  return `/${cat}/${encodeURIComponent(rel.source.slug)}`;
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
}: ReverseRelatedItemsSectionProps) {
  const t = useTranslations('productDetail');
  if (!Array.isArray(reverse) || reverse.length === 0) return null;

  const grouped = new Map<RelationTypeCode, ReverseItemRelation[]>();
  for (const rel of reverse) {
    const list = grouped.get(rel.relation_type);
    if (list) list.push(rel);
    else grouped.set(rel.relation_type, [rel]);
  }

  const statsByType = new Map<RelationTypeCode, ReverseItemRelationStats>();
  for (const stat of Array.isArray(reverseStats) ? reverseStats : []) {
    statsByType.set(stat.relation_type, stat);
  }

  const totalLinkedItems =
    statsByType.size > 0
      ? Array.from(statsByType.values()).reduce(
          (sum, stat) => sum + stat.item_count,
          0
        )
      : reverse.length;

  const totalAuthenticReviews =
    statsByType.size > 0
      ? Array.from(statsByType.values()).reduce(
          (sum, stat) => sum + stat.total_authentic_reviews,
          0
        )
      : reverse.reduce(
          (sum, rel) => sum + (rel.source.authentic_review_count || 0),
          0
        );

  const validStats = Array.isArray(reverseStats) ? reverseStats : [];
  const avgExpertScore10 = safeExpertScore10(
    weightedAverage(validStats, (s) => s.avg_expert_rating)
  );
  const rawAvgUser = weightedAverage(validStats, (s) => s.avg_user_rating);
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
            {t('relatedTrackRecordHeading', { name: entityName })}
          </h2>
        </div>
      </div>

      {/* Track Record KPI strip */}
      <div className="row g-3 mb-4">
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
              <span>{t('relatedKpiCountLabel')}</span>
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
      {Array.from(grouped.entries()).map(([relationType, items]) => {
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
                  rel.source.rating_score ?? rel.source.user_rating_weighted
                );
                const expertScore10 = safeExpertScore10(
                  rel.source.expert_rating
                );
                const rawLegal = rel.source.custom_fields?.legal_status;
                const legalBadge =
                  typeof rawLegal === 'string'
                    ? formatCustomFieldEntry('legal_status', rawLegal, locale)
                    : null;
                const roleScope = [rel.role_label, rel.phase_or_scope]
                  .filter(Boolean)
                  .join(' - ');

                return (
                  <div key={rel.id} className="col-12 col-md-6">
                    <IntentLink
                      href={sourceHref(rel)}
                      className="d-flex flex-column justify-content-between h-100 rounded-3 p-3 text-decoration-none"
                      data-testid={`reverse-related-item-${rel.source.slug}`}
                      style={{
                        background:
                          'var(--rate-surface-muted, rgba(148,163,184,0.06))',
                        border: '1px solid var(--rate-glass-border)',
                        color: 'var(--rate-fg-primary)',
                      }}
                    >
                      <div>
                        <div className="d-flex justify-content-between align-items-start gap-2 mb-1">
                          <span className="fw-semibold">{rel.source.name}</span>
                          <BsArrowUpRight
                            aria-hidden="true"
                            className="shrink-0 mt-1"
                            style={{
                              fontSize: '0.8rem',
                              color: 'var(--rate-fg-secondary)',
                            }}
                          />
                        </div>
                        {(roleScope || legalBadge) && (
                          <div className="d-flex flex-wrap gap-1 mb-2">
                            {legalBadge && (
                              <Badge variant="outline">
                                {legalBadge.value}
                              </Badge>
                            )}
                            {roleScope && (
                              <Badge variant="secondary">{roleScope}</Badge>
                            )}
                          </div>
                        )}
                      </div>

                      <div className="d-flex align-items-center flex-wrap gap-2 mt-1">
                        <StarRating
                          value={userStars > 0 ? userStars : null}
                          count={rel.source.authentic_review_count}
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
