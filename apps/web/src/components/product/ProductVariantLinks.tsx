import { Button } from '@/components/ui/button';
import { IntentLink } from '@/components/elementary/IntentLink';
import type { ProductVariantLink } from '@/lib/product-variant-links';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONTROL_CHAR_RE = /\p{Cc}/gu;
const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const MAX_VARIANT_LINKS = 100;

export function sanitizeVariantLinkText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(LONE_SURROGATE_RE, '').replace(CONTROL_CHAR_RE, '');
}

export function sanitizeVariantBasePath(value: unknown): string {
  if (typeof value !== 'string') return '';
  const cleaned = sanitizeVariantLinkText(value).trim();
  if (
    !cleaned ||
    cleaned.length > 256 ||
    !cleaned.startsWith('/') ||
    cleaned.startsWith('//') ||
    /[\\?#:]/.test(cleaned) ||
    /(?:^|\/)\.\.?(?:\/|$)/.test(cleaned)
  ) {
    return '';
  }
  return cleaned.replace(/\/+$/, '');
}

export function sanitizeVariantSlug(value: unknown): string {
  if (typeof value !== 'string') return '';
  if (HAS_LONE_SURROGATE_RE.test(value) || HAS_CONTROL_CHAR_RE.test(value)) {
    return '';
  }
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > 200 ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    /[/?#\\]/.test(trimmed)
  ) {
    return '';
  }
  return trimmed;
}

export function sanitizeVariantMinPrice(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Object.is(value, -0) ? 0 : value;
}

export function formatSafeVariantPriceLabel(
  priceLabel: unknown,
  minPrice: unknown
): string {
  if (typeof priceLabel !== 'function') return '';
  try {
    const out = (priceLabel as (p: number) => unknown)(
      sanitizeVariantMinPrice(minPrice)
    );
    return sanitizeVariantLinkText(out);
  } catch {
    return '';
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  try {
    if (Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function safeOwn(obj: Record<string, unknown>, key: string): unknown {
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

export function sanitizeProductVariantLinks(
  links: unknown
): ProductVariantLink[] {
  let isArr = false;
  try {
    isArr = Array.isArray(links);
  } catch {
    return [];
  }
  if (!isArr) return [];

  let keys: string[];
  try {
    keys = Object.keys(links as readonly unknown[]);
  } catch {
    return [];
  }

  const out: ProductVariantLink[] = [];
  const seen = new Set<string>();
  let scanned = 0;

  for (const key of keys) {
    if (!ARRAY_INDEX_RE.test(key)) continue;
    if (scanned >= MAX_VARIANT_LINKS) break;
    scanned += 1;

    let raw: unknown;
    try {
      raw = (links as Record<string, unknown>)[key];
    } catch {
      continue;
    }
    if (!isPlainObject(raw)) continue;

    const slug = sanitizeVariantSlug(safeOwn(raw, 'slug'));
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);

    const rawLabel = safeOwn(raw, 'label');
    const cleanLabel =
      typeof rawLabel === 'string' ? sanitizeVariantLinkText(rawLabel) : '';

    out.push({
      slug,
      label: cleanLabel || null,
      minPrice: sanitizeVariantMinPrice(safeOwn(raw, 'minPrice')),
      current: safeOwn(raw, 'current') === true,
    });
  }

  return out;
}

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
  const safeBasePath = sanitizeVariantBasePath(basePath);
  const safeLinks = sanitizeProductVariantLinks(links);
  if (!safeBasePath || safeLinks.length === 0) return null;

  const safeLabel = sanitizeVariantLinkText(label);
  const safeUnknownSizeLabel = sanitizeVariantLinkText(unknownSizeLabel);

  return (
    <nav
      className="mb-[0px] flex flex-wrap gap-[6px]"
      aria-label={safeLabel}
      data-testid="pdv-variant-links"
    >
      {safeLinks.map((link) => {
        const body = (
          <>
            <span className="font-semibold">
              {link.label ?? safeUnknownSizeLabel}
            </span>
            <span className="rate-tabular text-[13px] font-normal">
              {formatSafeVariantPriceLabel(priceLabel, link.minPrice)}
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
            <IntentLink
              href={`${safeBasePath}/${link.slug}`}
              data-variant-slug={link.slug}
            >
              {body}
            </IntentLink>
          </Button>
        );
      })}
    </nav>
  );
}
