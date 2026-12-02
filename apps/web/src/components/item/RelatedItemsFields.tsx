import { useTranslations } from 'next-intl';
import { BsArrowUpRight, BsBuildingCheck } from 'react-icons/bs';
import type {
  ForwardItemRelation,
  RelationTypeCode,
} from '@repo/shared-data/rules';
import { IntentLink } from '@/components/elementary/IntentLink';
import ExpertStarRating from '@/components/elementary/ExpertStarRating';
import StarRating from '@/components/elementary/StarRating';
import {
  isCanonicalCategorySlug,
  normalizeCompareFiveStarRating,
  resolveCompareExpertRating10,
} from '@/lib/rate-domain';

export interface RelatedItemsFieldsProps {
  readonly forward: readonly ForwardItemRelation[];
  readonly locale?: string;
}

function fallbackTargetCategory(relationType: RelationTypeCode): string {
  switch (relationType) {
    case 'issued_by':
      return 'banks';
    case 'part_of_chain':
      return 'chains';
    case 'built_by':
      return 'real-estate-contractors';
    case 'managed_by':
      return 'property-management';
    default:
      return 'real-estate-developers';
  }
}

function targetHref(rel: ForwardItemRelation): string {
  const cat =
    rel.item.category_slug && isCanonicalCategorySlug(rel.item.category_slug)
      ? rel.item.category_slug
      : fallbackTargetCategory(rel.relation_type);
  return `/${cat}/${encodeURIComponent(rel.item.slug)}`;
}

function resolveRelationLabel(
  rel: ForwardItemRelation,
  locale: string | undefined,
  t: ReturnType<typeof useTranslations<'productDetail'>>
): string {
  const msgKey = `relatedForward_${rel.relation_type}` as const;
  if (t.has(msgKey as never)) {
    return t(msgKey as never);
  }
  return locale === 'vi' ? rel.forward_label_vi : rel.forward_label_en;
}

/**
 * Clickable partner / related-entity badges rendered inside `ProductDetailView`
 * overview/specs area (e.g. Developer, Main Contractor, Property Management).
 * All mini-scores render strictly on the 5-star scale (Rule 8).
 */
export default function RelatedItemsFields({
  forward,
  locale,
}: RelatedItemsFieldsProps) {
  const t = useTranslations('productDetail');
  const clickable = Array.isArray(forward)
    ? forward.filter((rel) => rel.is_clickable_field !== false)
    : [];
  if (clickable.length === 0) return null;

  const grouped = new Map<RelationTypeCode, ForwardItemRelation[]>();
  for (const rel of clickable) {
    const list = grouped.get(rel.relation_type);
    if (list) list.push(rel);
    else grouped.set(rel.relation_type, [rel]);
  }

  return (
    <div
      className="rate-related-items-fields mt-3 pt-3"
      data-testid="related-items-fields"
      style={{ borderTop: '1px solid var(--rate-glass-border)' }}
    >
      <div
        className="d-flex align-items-center fw-semibold mb-2 gap-2"
        style={{
          fontSize: '0.8125rem',
          color: 'var(--rate-fg-secondary)',
          letterSpacing: '0.02em',
        }}
      >
        <BsBuildingCheck aria-hidden="true" />
        <span>{t('relatedEntitiesHeading')}</span>
      </div>

      <dl className="row g-2 mb-0">
        {Array.from(grouped.entries()).map(([relationType, entries]) => {
          const lead = entries[0]!;
          const label = resolveRelationLabel(lead, locale, t);
          return (
            <div key={relationType} className="col-12">
              <div className="d-flex flex-column flex-sm-row align-items-sm-center gap-2">
                <dt
                  className="fw-medium mb-0 text-nowrap"
                  style={{
                    minWidth: '156px',
                    fontSize: '0.84rem',
                    color: 'var(--rate-fg-secondary)',
                  }}
                >
                  {label}
                </dt>
                <dd className="d-flex flex-wrap gap-2 mb-0">
                  {entries.map((rel) => {
                    const userStars = normalizeCompareFiveStarRating(
                      rel.item.rating_score ?? rel.item.user_rating_weighted
                    );
                    const expertScore10 = resolveCompareExpertRating10({
                      expert_rating: rel.item.expert_rating,
                    });
                    const qualifier = [rel.role_label, rel.phase_or_scope]
                      .filter(Boolean)
                      .join(' - ');
                    return (
                      <IntentLink
                        key={rel.id}
                        href={targetHref(rel)}
                        className="d-inline-flex align-items-center flex-wrap gap-2 rounded-2 px-3 py-1 text-decoration-none"
                        data-testid={`related-item-link-${rel.relation_type}`}
                        style={{
                          background:
                            'var(--rate-surface-muted, rgba(148,163,184,0.1))',
                          border: '1px solid var(--rate-glass-border)',
                          color: 'var(--rate-fg-primary)',
                          fontSize: '0.85rem',
                        }}
                      >
                        <span className="fw-semibold">{rel.item.name}</span>
                        {qualifier && (
                          <span
                            style={{
                              fontSize: '0.76rem',
                              color: 'var(--rate-fg-secondary)',
                            }}
                          >
                            ({qualifier})
                          </span>
                        )}
                        {userStars > 0 && (
                          <StarRating
                            value={userStars}
                            count={rel.item.authentic_review_count}
                            size="sm"
                          />
                        )}
                        {expertScore10 != null && (
                          <ExpertStarRating score10={expertScore10} size="sm" />
                        )}
                        <BsArrowUpRight
                          aria-hidden="true"
                          style={{
                            fontSize: '0.75rem',
                            color: 'var(--rate-fg-secondary)',
                          }}
                        />
                      </IntentLink>
                    );
                  })}
                </dd>
              </div>
            </div>
          );
        })}
      </dl>
    </div>
  );
}
