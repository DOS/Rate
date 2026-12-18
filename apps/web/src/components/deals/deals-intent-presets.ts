export type DealsIntentLocale = 'vi' | 'en' | 'cs';

export type DealsIntentPresetKey =
  'laptop_32gb' | 'flagship_phone' | 'quiet_air_purifier';

export interface DealsIntentPreset {
  readonly key: DealsIntentPresetKey;
  readonly label: string;
  readonly query: string;
  readonly href: string;
}

export const DEALS_SHOPPING_INTENT_ANCHOR = '#shopping-intent';
export const DEALS_SHOPPING_INTENT_ANCHOR_HREF = `/watchlist${DEALS_SHOPPING_INTENT_ANCHOR}`;
export const MAX_DEALS_INTENT_QUERY_LEN = 300;

const CONTROL_CHAR_RE = /\p{Cc}+/gu;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function stripLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

function sliceUtf16Safe(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  let end = maxLen;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return end > 0 ? value.slice(0, end) : '';
}

export function normalizeDealsIntentLocale(locale: unknown): DealsIntentLocale {
  if (typeof locale !== 'string') return 'vi';
  const base = locale.trim().toLowerCase().split(/[-_]/, 1)[0];
  if (base === 'en' || base === 'cs' || base === 'vi') return base;
  return 'vi';
}

/**
 * Sanitizes a Shopping Intent query for safe `/watchlist?intent=...` handoff,
 * enforcing the same 300-char UTF-16 safe bound as `ShoppingIntentPanel`.
 */
export function sanitizeDealsIntentQuery(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = stripLoneSurrogates(raw)
    .replace(CONTROL_CHAR_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return sliceUtf16Safe(cleaned, MAX_DEALS_INTENT_QUERY_LEN).trim();
}

/**
 * Builds a validated `/watchlist?intent=<encoded>#shopping-intent` handoff URL
 * matching `WATCHLIST_INTENT_HANDOFF_QUERY_KEYS` (`intent`) so guests land
 * straight on the Shopping Intent matcher with zero 401 calls.
 */
export function buildDealsShoppingIntentHref(query: unknown): string {
  const cleanQuery = sanitizeDealsIntentQuery(query);
  if (!cleanQuery) return DEALS_SHOPPING_INTENT_ANCHOR_HREF;
  const params = new URLSearchParams();
  params.set('intent', cleanQuery);
  return `/watchlist?${params.toString()}${DEALS_SHOPPING_INTENT_ANCHOR}`;
}

interface RawDealsIntentPreset {
  readonly key: DealsIntentPresetKey;
  readonly label: string;
  readonly query: string;
}

const PRESET_DEFINITIONS: Readonly<
  Record<DealsIntentLocale, readonly RawDealsIntentPreset[]>
> = {
  vi: [
    {
      key: 'laptop_32gb',
      label: 'Laptop dưới 25 triệu · RAM 32GB',
      query: 'Laptop dưới 25 triệu, RAM 32GB, gian hàng uy tín, giá giảm thật',
    },
    {
      key: 'flagship_phone',
      label: 'Điện thoại flagship 256GB · giảm thật',
      query:
        'Điện thoại dưới 25 triệu, bộ nhớ 256GB, gian hàng uy tín, giá giảm thật',
    },
    {
      key: 'quiet_air_purifier',
      label: 'Máy lọc không khí êm · dưới 10 triệu',
      query: 'Máy lọc không khí dưới 10 triệu, gian hàng uy tín, giá giảm thật',
    },
  ],
  en: [
    {
      key: 'laptop_32gb',
      label: 'Laptop under 25M · 32GB RAM',
      query: 'Laptop under 25M VND, 32GB RAM, trusted stores, genuine deals',
    },
    {
      key: 'flagship_phone',
      label: 'Flagship phone 256GB · genuine deal',
      query:
        'Smartphone under 25M VND, 256GB storage, trusted stores, genuine deals',
    },
    {
      key: 'quiet_air_purifier',
      label: 'Quiet air purifier · under 10M',
      query: 'Air purifier under 10M VND, trusted stores, genuine deals',
    },
  ],
  cs: [
    {
      key: 'laptop_32gb',
      label: 'Notebook pod 25 mil. · 32GB RAM',
      query:
        'Notebook pod 25 mil. VND, RAM 32GB, ověřený obchod, skutečná sleva',
    },
    {
      key: 'flagship_phone',
      label: 'Vlajkový telefon 256GB · skutečná sleva',
      query:
        'Telefon pod 25 mil. VND, úložiště 256GB, ověřený obchod, skutečná sleva',
    },
    {
      key: 'quiet_air_purifier',
      label: 'Tichá čistička vzduchu · pod 10 mil.',
      query: 'Čistička vzduchu pod 10 mil. VND, ověřený obchod, skutečná sleva',
    },
  ],
};

/**
 * Returns 3 localized quick-launch Shopping Intent presets for `/deals`,
 * each pre-wired to `/watchlist?intent=...#shopping-intent`.
 */
export function buildDealsShoppingIntentPresets(
  locale: unknown
): readonly DealsIntentPreset[] {
  const lang = normalizeDealsIntentLocale(locale);
  const defs = PRESET_DEFINITIONS[lang];
  return defs.map((preset) => ({
    key: preset.key,
    label: preset.label,
    query: preset.query,
    href: buildDealsShoppingIntentHref(preset.query),
  }));
}
