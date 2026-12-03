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
  readonly sourceCategorySlug?: string;
}

function fallbackTargetCategory(
  relationType: RelationTypeCode,
  sourceCategorySlug?: string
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

function targetHref(
  rel: ForwardItemRelation,
  sourceCategorySlug?: string
): string {
  const cat =
    rel.item.category_slug && isCanonicalCategorySlug(rel.item.category_slug)
      ? rel.item.category_slug
      : fallbackTargetCategory(rel.relation_type, sourceCategorySlug);
  return `/${cat}/${encodeURIComponent(rel.item.slug)}`;
}

function resolveRelationLabel(
  rel: ForwardItemRelation,
  locale: string | undefined,
  t: ReturnType<typeof useTranslations<'productDetail'>>
): string {
  if (
    rel.relation_type === 'part_of_chain' &&
    rel.item.category_slug === 'banks'
  ) {
    return locale === 'vi'
      ? 'Thuộc ngân hàng'
      : locale === 'cs'
        ? 'Banka'
        : 'Bank';
  }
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
  sourceCategorySlug,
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
      className="rate-related-items-fields mt-[12px] border-t-[1px] border-solid border-border-subtle pt-[12px]"
      data-testid="related-items-fields"
    >
      <div className="mb-[8px] flex items-center gap-[8px] text-[0.8125rem] font-semibold tracking-[0.02em] text-fg-secondary">
        <BsBuildingCheck className="shrink-0" aria-hidden="true" />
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
                      href={targetHref(rel, sourceCategorySlug)}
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
