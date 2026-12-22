import type { Metadata } from 'next';
import { defaultTwitterCard } from '@/lib/seo';
import {
  generateCategoryProductMetadata,
  ProductDetailView,
  type PageParams,
} from '../../smartphones/[slug]/page';

export const revalidate = 1800;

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

export default async function ChainDetailPage({
  params,
}: {
  params: PageParams;
}) {
  return (
    <ProductDetailView
      params={params}
      categoryBasePath="/chains"
      categoryLabel="Chains"
    />
  );
}
