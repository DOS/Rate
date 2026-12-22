'use client';

import ProductCard from '@/components/product/ProductCard';
import {
  expandCatalogGridCardItem,
  type CatalogGridCardItem,
} from './catalog-grid-item';

export interface CatalogProductGridProps {
  readonly categoryPath: string;
  readonly items: readonly CatalogGridCardItem[];
  readonly verified?: boolean;
}

/**
 * Client-boundary product card grid for category directory pages (DOS/Rate#4598).
 *
 * Next.js still SSRs the complete `<ProductCard>` HTML (preserving SEO, LCP
 * `fetchPriority="high"`, 5-star ratings, and zero CLS), while React Flight
 * serializes only the compact `CatalogGridCardItem[]` data (~400 B/card)
 * instead of ~8.6 KB/card of expanded Server Component VDOM trees.
 */
export default function CatalogProductGrid({
  categoryPath,
  items,
  verified = true,
}: CatalogProductGridProps) {
  return (
    <div className="rate-catalog-grid">
      {items.map((item) => (
        <div key={item.key}>
          <ProductCard
            {...expandCatalogGridCardItem(item, categoryPath, verified)}
          />
        </div>
      ))}
    </div>
  );
}
