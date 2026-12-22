import type { Metadata } from 'next';
import {
  generateCategoryProductMetadata,
  ProductDetailView,
  type PageParams,
} from '../../smartphones/[slug]/page';

export const revalidate = 1800;

export function generateStaticParams(): { slug: string }[] {
  return [];
}

export async function generateMetadata({
  params,
}: {
  params: PageParams;
}): Promise<Metadata> {
  return generateCategoryProductMetadata(params, '/hosting-providers');
}

export default async function HostingProviderDetailPage({
  params,
}: {
  params: PageParams;
}) {
  return (
    <ProductDetailView params={params} categoryBasePath="/hosting-providers" />
  );
}
