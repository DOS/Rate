import { Button } from '@/components/ui/button';
import { Link } from '@/lib/navigation';
import type { ProductVariantLink } from '@/lib/product-variant-links';

/**
 * The other published variants of this model, each with its "from" price and
 * a link to its own page; the page's own variant is marked, not linked. Shown
 * with the Item flag off, under the price where an Item page shows its size
 * picker; it replaces the quick-spec cards, which the specs section repeated
 * (DOS/Rate#1436).
 */
export default function ProductVariantLinks({
  links,
  basePath,
  label,
  unknownSizeLabel,
  priceLabel,
}: {
  links: readonly ProductVariantLink[];
  basePath: string;
  label: string;
  /** The label of a variant whose size is not stated. */
  unknownSizeLabel: string;
  priceLabel: (minPrice: number) => string;
}) {
  return (
    <nav
      className="mb-[0px] flex flex-wrap gap-[6px]"
      aria-label={label}
      data-testid="pdv-variant-links"
    >
      {links.map((link) => {
        const body = (
          <>
            <span className="font-semibold">
              {link.label ?? unknownSizeLabel}
            </span>
            <span className="rate-tabular text-[13px] font-normal">
              {priceLabel(link.minPrice)}
            </span>
          </>
        );
        return link.current ? (
          <span
            key={link.slug}
            className="inline-flex min-h-9 max-w-full flex-col items-start justify-center gap-[2px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-fg-primary bg-fg-primary px-[12px] py-[4px] text-left text-[13px] leading-tight font-semibold text-canvas"
            aria-current="page"
            data-variant-slug={link.slug}
          >
            {body}
          </span>
        ) : (
          <Button
            key={link.slug}
            variant="outline"
            size="sm"
            wrap
            asChild
            className="flex-col items-start gap-[2px] px-[12px] py-[4px] text-left"
          >
            <Link
              href={`${basePath}/${link.slug}`}
              data-variant-slug={link.slug}
            >
              {body}
            </Link>
          </Button>
        );
      })}
    </nav>
  );
}
