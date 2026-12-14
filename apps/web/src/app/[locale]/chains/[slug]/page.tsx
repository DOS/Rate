import type { Metadata } from 'next';
import JsonLd from '@/components/seo/JsonLd';
import {
  buildChainBranchesItemListJsonLd,
  defaultTwitterCard,
} from '@/lib/seo';
import { normalizeRateLocale } from '@/lib/rate-i18n';
import {
  getCachedChainBranches,
  getCachedMasterProductBySlug,
} from '@/server/rate';
import { resolveItemRoute } from '@/server/rate/item-route';
import {
  generateCategoryProductMetadata,
  ProductDetailView,
  type PageParams,
} from '../../smartphones/[slug]/page';

export const revalidate = 300;

export function generateStaticParams(): { slug: string }[] {
  return [];
}

function extractNonEmptyTitle(title: unknown): string | undefined {
  if (typeof title === 'string') {
    return title.trim().length > 0 ? title : undefined;
  }
  if (title && typeof title === 'object') {
    const rec = title as Record<string, unknown>;
    if (
      Object.prototype.hasOwnProperty.call(rec, 'absolute') &&
      typeof rec.absolute === 'string' &&
      rec.absolute.trim().length > 0
    ) {
      return rec.absolute;
    }
    if (
      Object.prototype.hasOwnProperty.call(rec, 'default') &&
      typeof rec.default === 'string' &&
      rec.default.trim().length > 0
    ) {
      return rec.default;
    }
  }
  return undefined;
}

export async function generateMetadata({
  params,
}: {
  params: PageParams;
}): Promise<Metadata> {
  const metadata = await generateCategoryProductMetadata(params, '/chains');
  if (!metadata.openGraph) {
    return metadata;
  }

  const twitterTitle =
    extractNonEmptyTitle(metadata.openGraph.title) ??
    extractNonEmptyTitle(metadata.title);
  const twitterDescription =
    typeof metadata.openGraph.description === 'string' &&
    metadata.openGraph.description.trim()
      ? metadata.openGraph.description
      : typeof metadata.description === 'string' && metadata.description.trim()
        ? metadata.description
        : undefined;
  const existingTwitter =
    metadata.twitter && typeof metadata.twitter === 'object'
      ? metadata.twitter
      : defaultTwitterCard();
  const hasTwitterTitle =
    'title' in existingTwitter &&
    extractNonEmptyTitle(existingTwitter.title) !== undefined;
  const hasTwitterDescription =
    'description' in existingTwitter &&
    typeof existingTwitter.description === 'string' &&
    existingTwitter.description.trim().length > 0;

  return {
    ...metadata,
    twitter: {
      ...defaultTwitterCard(),
      ...existingTwitter,
      ...(twitterTitle && !hasTwitterTitle ? { title: twitterTitle } : {}),
      ...(twitterDescription && !hasTwitterDescription
        ? { description: twitterDescription }
        : {}),
    },
  };
}

/**
 * Emits a `#1059` summary `ItemList` JSON-LD block for the chain's branches,
 * linked to the primary `Organization` (`#entity`) and `WebPage` (`#webpage`)
 * emitted by `ProductDetailView` without duplicating `BreadcrumbList` or
 * `Organization` schemas (DOS/Rate#3791).
 *
 * Reuses the React `cache()` entries for `resolveItemRoute`,
 * `getCachedMasterProductBySlug`, and `getCachedChainBranches` so zero extra
 * database round-trips are added.
 */
async function ChainBranchesJsonLd({ params }: { params: PageParams }) {
  try {
    const { locale, slug } = await params;
    const itemRoute = await resolveItemRoute({
      slug,
      categoryBasePath: '/chains',
    });
    if (itemRoute?.kind === 'redirect' || itemRoute?.kind === 'not_found') {
      return null;
    }

    let chainItemId: string | null = null;
    let canonicalSlug = slug;
    let chainName = '';

    if (itemRoute?.kind === 'render') {
      chainItemId = itemRoute.item.id;
      canonicalSlug = itemRoute.itemSlug;
      chainName = itemRoute.item.name;
    } else {
      const storedProduct = await getCachedMasterProductBySlug(slug);
      if (!storedProduct) return null;
      const candidateItemId = (storedProduct as { item_id?: unknown }).item_id;
      chainItemId =
        typeof candidateItemId === 'string' ? candidateItemId : null;
      canonicalSlug = storedProduct.slug;
      chainName = storedProduct.name;
    }

    if (!chainItemId) return null;

    const branchPayload = await getCachedChainBranches(chainItemId, {
      limit: 24,
      offset: 0,
      sort: 'rating_desc',
    });
    const branchListJsonLd = buildChainBranchesItemListJsonLd({
      canonicalUrl: `https://rate.vn/chains/${canonicalSlug}`,
      chainName,
      locale: normalizeRateLocale(locale),
      branches: branchPayload.branches,
      totalBranches: branchPayload.total,
    });
    if (!branchListJsonLd) return null;

    return <JsonLd data={branchListJsonLd} />;
  } catch {
    return null;
  }
}

export default async function ChainDetailPage({
  params,
}: {
  params: PageParams;
}) {
  return (
    <>
      <ProductDetailView
        params={params}
        categoryBasePath="/chains"
        categoryLabel="Chains"
      />
      <ChainBranchesJsonLd params={params} />
    </>
  );
}
