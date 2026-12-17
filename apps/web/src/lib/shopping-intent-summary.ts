import { formatPriceVnd } from './locale-format';
import type { CanonicalCategorySlug } from './rate-domain-shell';
import type { SupportedRateLocale } from './rate-i18n';
import { formatStarsText } from './rating-display';
import type {
  ShoppingIntentCriteria,
  ShoppingIntentSummaryChip,
} from './shopping-intent-types';

const CATEGORY_LABELS: Readonly<
  Record<SupportedRateLocale, Partial<Record<CanonicalCategorySlug, string>>>
> = {
  vi: {
    smartphones: 'Điện thoại',
    laptops: 'Laptop',
    tablets: 'Máy tính bảng',
    earbuds: 'Tai nghe',
    smartwatches: 'Đồng hồ thông minh',
    tvs: 'Smart TV',
    monitors: 'Màn hình',
    cameras: 'Máy ảnh',
    'air-purifiers': 'Lọc không khí',
    'air-conditioners': 'Điều hòa',
    refrigerators: 'Tủ lạnh',
    'washing-machines': 'Máy giặt',
    cosmetics: 'Mỹ phẩm',
    supplements: 'Thực phẩm chức năng',
    'mother-baby': 'Mẹ & bé',
  },
  en: {
    smartphones: 'Smartphones',
    laptops: 'Laptops',
    tablets: 'Tablets',
    earbuds: 'Earbuds',
    smartwatches: 'Smartwatches',
    tvs: 'Smart TVs',
    monitors: 'Monitors',
    cameras: 'Cameras',
    'air-purifiers': 'Air purifiers',
    'air-conditioners': 'Air conditioners',
    refrigerators: 'Refrigerators',
    'washing-machines': 'Washing machines',
    cosmetics: 'Cosmetics',
    supplements: 'Supplements',
    'mother-baby': 'Mother & baby',
  },
  cs: {
    smartphones: 'Smartphony',
    laptops: 'Notebooky',
    tablets: 'Tablety',
    earbuds: 'Sluchátka',
    smartwatches: 'Chytré hodinky',
    tvs: 'Chytré televize',
    monitors: 'Monitory',
    cameras: 'Fotoaparáty',
    'air-purifiers': 'Čističky vzduchu',
    'air-conditioners': 'Klimatizace',
    refrigerators: 'Ledničky',
    'washing-machines': 'Pračky',
    cosmetics: 'Kosmetika',
    supplements: 'Doplňky stravy',
    'mother-baby': 'Matka a dítě',
  },
};

export function formatStorageChipValue(gb: number): string {
  if (gb >= 1024 && gb % 1024 === 0) {
    return `${gb / 1024}TB`;
  }
  return `${gb}GB`;
}

/**
 * Pure, client-and-server shared builder for localized Shopping Intent summary
 * chips. Keeps chip keys, labels, and 5-star formatting identical between
 * `/api/v1/rate/watchlist/intent-parse`, `/api/v1/rate/watchlist/intent-match`,
 * and inline/handoff UI rendering.
 */
export function buildShoppingIntentSummary(
  criteria: ShoppingIntentCriteria,
  locale: SupportedRateLocale = 'vi'
): ShoppingIntentSummaryChip[] {
  const chips: ShoppingIntentSummaryChip[] = [];

  if (criteria.categorySlug) {
    const localeLabels = CATEGORY_LABELS[locale];
    const catName =
      localeLabels && Object.hasOwn(localeLabels, criteria.categorySlug)
        ? (localeLabels[criteria.categorySlug] ?? criteria.categorySlug)
        : criteria.categorySlug;
    const label =
      locale === 'en'
        ? `Category: ${catName}`
        : locale === 'cs'
          ? `Kategorie: ${catName}`
          : `Danh mục: ${catName}`;
    chips.push({
      key: `category:${criteria.categorySlug}`,
      kind: 'category',
      label,
    });
  }

  if (criteria.minPriceVnd !== null && criteria.maxPriceVnd !== null) {
    chips.push({
      key: `budget:${criteria.minPriceVnd}-${criteria.maxPriceVnd}`,
      kind: 'budget',
      label: `${formatPriceVnd(criteria.minPriceVnd, locale)} - ${formatPriceVnd(criteria.maxPriceVnd, locale)}`,
    });
  } else if (criteria.maxPriceVnd !== null) {
    const prefix =
      locale === 'en' ? 'Max' : locale === 'cs' ? 'Max.' : 'Tối đa';
    chips.push({
      key: `budget:max-${criteria.maxPriceVnd}`,
      kind: 'budget',
      label: `${prefix} ${formatPriceVnd(criteria.maxPriceVnd, locale)}`,
    });
  } else if (criteria.minPriceVnd !== null) {
    const prefix = locale === 'en' ? 'Min' : locale === 'cs' ? 'Min.' : 'Từ';
    chips.push({
      key: `budget:min-${criteria.minPriceVnd}`,
      kind: 'budget',
      label: `${prefix} ${formatPriceVnd(criteria.minPriceVnd, locale)}`,
    });
  }

  if (criteria.minRamGb !== null) {
    chips.push({
      key: `ram:${criteria.minRamGb}`,
      kind: 'ram',
      label: `RAM >= ${criteria.minRamGb}GB`,
    });
  }

  if (criteria.minStorageGb !== null) {
    const storageVal = formatStorageChipValue(criteria.minStorageGb);
    const prefix =
      locale === 'en' ? 'Storage' : locale === 'cs' ? 'Úložiště' : 'Bộ nhớ';
    chips.push({
      key: `storage:${criteria.minStorageGb}`,
      kind: 'storage',
      label: `${prefix} >= ${storageVal}`,
    });
  }

  for (let i = 0; i < criteria.brands.length; i += 1) {
    const brand = criteria.brands[i]!;
    chips.push({
      key: `brand:${brand.toLowerCase()}`,
      kind: 'brand',
      label: brand,
    });
  }

  if (criteria.trustedMerchantsOnly) {
    const label =
      locale === 'en'
        ? 'Trusted merchants'
        : locale === 'cs'
          ? 'Ověření prodejci'
          : 'Gian hàng uy tín';
    chips.push({
      key: 'trusted:true',
      kind: 'trusted',
      label,
    });
  }

  if (criteria.genuineDealsOnly) {
    const label =
      locale === 'en'
        ? 'Genuine deals only'
        : locale === 'cs'
          ? 'Pouze skutečné slevy'
          : 'Giá giảm thật';
    chips.push({
      key: 'deal:true',
      kind: 'deal',
      label,
    });
  }

  if (criteria.minStars5 !== null) {
    chips.push({
      key: `rating:${criteria.minStars5}`,
      kind: 'rating',
      label: `${formatStarsText(criteria.minStars5, locale)}+`,
    });
  }

  for (let i = 0; i < criteria.keywords.length; i += 1) {
    const kw = criteria.keywords[i]!;
    chips.push({
      key: `keyword:${kw}`,
      kind: 'keyword',
      label: `"${kw}"`,
    });
  }

  return chips;
}
