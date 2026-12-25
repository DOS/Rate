import {
  CONTROL_CHARS_RE,
  forEachOwnArrayEntry,
  isPlainRecord,
  readSafeOwnProp,
  sanitizeLoneSurrogates,
  sliceUtf16Safe,
} from './client-guards';

/**
 * The currency a listing price is quoted in, from its category or metadata
 * hints alone.
 *
 * Kept apart from `rate-domain-core.ts` and `rate-domain-shell.ts` so client
 * components such as `WatchlistQuickToggle` and `CompareTrayBarContent` never
 * pull catalog domain shells into initial route bundles
 * (DOS/Rate#2830, DOS/Rate#4894).
 */

export const CANONICAL_CURRENCY_CATEGORY_SLUGS: ReadonlySet<string> = new Set([
  'smartphones',
  'tablets',
  'laptops',
  'smartwatches',
  'earbuds',
  'tvs',
  'air-conditioners',
  'refrigerators',
  'washing-machines',
  'air-purifiers',
  'bank-savings',
  'internet-telecom',
  'supplements',
  'cosmetics',
  'mother-baby',
  'restaurants',
  'cafes',
  'hotels',
  'homestays',
  'dental-clinics',
  'gyms-fitness',
  'spas-aesthetics',
  'english-centers',
  'credit-cards',
  'monitors',
  'cameras',
  'vps-hosting',
  'real-estate-projects',
  'real-estate-developers',
  'real-estate-contractors',
  'property-management',
  'chains',
  'banks',
  'bank-branches',
  'hosting-providers',
  'telecom-providers',
  'hospitals-clinics',
  'schools',
]);

// Must stay in lockstep with the credit-cards vs bank-savings precedence in
// `getMasterProductCategorySlug` (`rate-domain-shell.ts`).
const NON_CREDIT_CARD_RE =
  /(?<![\p{L}\d])(?:thẻ\s*(?:quà\s*tặng|nhớ|sim|cào|điện\s*thoại|nạp|game|garena|zing|học|tên|nhân\s*viên|từ|thang\s*máy|giữ\s*xe|bảo\s*hành|thành\s*viên|hội\s*viên|tập|bài|đồ\s*chơi)|the\s*(?:qua\s*tang|nho|sim|cao|dien\s*thoai|nap|game|hoc|ten|nhan\s*vien|tu|bao\s*hanh|thanh\s*vien|hoi\s*vien|tap|bai)|gift\s*cards?|memory\s*cards?|micro\s*sd|sd(?:xc|hc)?\s*cards?|tf\s*cards?|cfexpress|sim\s*cards?|card\s*readers?|đầu\s*đọc\s*thẻ|dau\s*doc\s*the|ví\s*(?:đựng\s*thẻ|da|nam|nữ|card)|vi\s*(?:dung\s*the|da|nam|nu|card)|(?:bao|hộp|túi|ngăn|kẹp|dây\s*đeo)\s*(?:đựng\s*|bảo\s*vệ\s*|da\s*đựng\s*)?thẻ|(?:bao|hop|tui|kep|day\s*deo)\s*(?:dung\s*|bao\s*ve\s*)?the|ốp\s*lưng|op\s*lung|bóp|bop|miếng\s*dán|mieng\s*dan|sticker|skin\s*dán|máy\s*quẹt\s*thẻ|may\s*quet\s*the|card\s*holders?|rfid\s*(?:wallet|sleeve|blocker|holder)|chống\s*rfid|flash\s*cards?|bộ\s*thẻ|bo\s*the|(?:trả\s*góp|tra\s*gop|thanh\s*toán|thanh\s*toan|giảm\s*giá|giam\s*gia)\s*(?:\d+%\s*)?(?:(?:qua|bằng|bang|với|voi)\s+)?(?:thẻ\s*tín\s*dụng|the\s*tin\s*dung)|iphone|ipad|macbook|galaxy[\s-]*(?:s\d|z[\s-]*|a\d|m\d|tab|watch|buds)|điện[\s-]*thoại|laptop|máy[\s-]*tính|màn[\s-]*hình|man[\s-]*hinh|máy[\s-]*ảnh|may[\s-]*anh|camera|vps|hosting|tivi|tủ\s*lạnh|máy\s*giặt|điều\s*hòa|điều\s*hoà|máy\s*lạnh|máy\s*lọc\s*(?:không\s*)?khí|tai\s*nghe|airpods|apple\s*watch|smartwatch|đồng\s*hồ|smart\s*tv|oled\s*tv|qled\s*tv|xiaomi|redmi|poco|oppo|vivo|realme)(?![\p{L}\d])/iu;

const CREDIT_CARD_RE =
  /(?<![\p{L}\d])(?:thẻ\s*tín\s*dụng|the\s*tin\s*dung|credit\s*cards?|thẻ\s*(?:visa|mastercard|jcb|amex)\s*tín\s*dụng|mở\s*thẻ\s*(?:tín\s*dụng|visa|mastercard|jcb))(?![\p{L}\d])/iu;

const BANK_SAVINGS_RE =
  /(?<![\p{L}\d])(?:gửi tiết kiệm|tiết kiệm trực tuyến|tiết kiệm online|lãi suất tiết kiệm|bank savings?|term deposit|vietcombank|acb)(?![\p{L}\d])/iu;

function safeString(value: unknown): string {
  return typeof value === 'string' ? sanitizeLoneSurrogates(value) : '';
}

function normalizeCanonicalCategoryHint(hint: unknown): string | null {
  if (typeof hint !== 'string') return null;
  const cleaned = sliceUtf16Safe(
    sanitizeLoneSurrogates(hint)
      .replace(CONTROL_CHARS_RE, '')
      .trim()
      .toLowerCase(),
    64
  );
  return CANONICAL_CURRENCY_CATEGORY_SLUGS.has(cleaned) ? cleaned : null;
}

function inferMasterBankSavingsCategory(
  master: Record<string, unknown>,
  masterMeta: Record<string, unknown> | null,
  masterSpecs: Record<string, unknown> | null
): string | null {
  const resolvedHint =
    normalizeCanonicalCategoryHint(
      readSafeOwnProp(masterMeta, 'category_slug')
    ) ??
    normalizeCanonicalCategoryHint(
      readSafeOwnProp(masterSpecs, 'category_slug')
    );
  if (resolvedHint) {
    return resolvedHint;
  }

  const nameText = safeString(readSafeOwnProp(master, 'name'))
    .normalize('NFC')
    .toLowerCase();
  const modelText = safeString(readSafeOwnProp(master, 'model'))
    .normalize('NFC')
    .toLowerCase();
  const slugText = safeString(readSafeOwnProp(master, 'slug'))
    .normalize('NFC')
    .toLowerCase();
  const haystack = `${nameText} ${modelText} ${slugText}`;
  if (!NON_CREDIT_CARD_RE.test(haystack) && CREDIT_CARD_RE.test(haystack)) {
    return 'credit-cards';
  }
  if (BANK_SAVINGS_RE.test(haystack)) {
    return 'bank-savings';
  }
  return null;
}

export function listingCurrencyForCategory(
  categorySlug: string | null | undefined
): 'VND' | 'PCT' {
  return categorySlug === 'bank-savings' ? 'PCT' : 'VND';
}

export interface ResolveListingPriceCurrencyOptions {
  currency?: string | null;
  categorySlug?: string | null;
  metadata?: unknown;
  master?: {
    slug?: string | null;
    name?: string | null;
    model?: string | null;
    category_id?: string | null;
    metadata?: unknown;
    specifications?: unknown;
  } | null;
  offers?: ReadonlyArray<
    { currency?: string | null } | null | undefined
  > | null;
}

export function resolveListingPriceCurrency(
  options: ResolveListingPriceCurrencyOptions
): 'VND' | 'PCT' {
  if (!isPlainRecord(options)) {
    return listingCurrencyForCategory(null);
  }
  const ownCurrency = safeString(readSafeOwnProp(options, 'currency')).trim();
  if (ownCurrency) {
    return ownCurrency.toUpperCase() === 'PCT' ? 'PCT' : 'VND';
  }
  let offerCurrency: 'VND' | 'PCT' | null = null;
  forEachOwnArrayEntry(
    readSafeOwnProp(options, 'offers'),
    Number.MAX_SAFE_INTEGER,
    (offer) => {
      if (!isPlainRecord(offer)) return;
      const cur = safeString(readSafeOwnProp(offer, 'currency')).trim();
      if (cur) {
        offerCurrency = cur.toUpperCase() === 'PCT' ? 'PCT' : 'VND';
        return false;
      }
    }
  );
  if (offerCurrency) {
    return offerCurrency;
  }
  const rawOwnMeta = readSafeOwnProp(options, 'metadata');
  const ownMeta = isPlainRecord(rawOwnMeta) ? rawOwnMeta : null;
  const rawMaster = readSafeOwnProp(options, 'master');
  const safeMaster = isPlainRecord(rawMaster) ? rawMaster : null;
  const rawMasterMeta = readSafeOwnProp(safeMaster, 'metadata');
  const masterMeta = isPlainRecord(rawMasterMeta) ? rawMasterMeta : null;
  const ownMetaCurrency = readSafeOwnProp(ownMeta, 'currency');
  const masterMetaCurrency = readSafeOwnProp(masterMeta, 'currency');
  const metaCurrency = ownMetaCurrency ?? masterMetaCurrency;
  const cleanMetaCurrency = safeString(metaCurrency).trim();
  if (cleanMetaCurrency) {
    return cleanMetaCurrency.toUpperCase() === 'PCT' ? 'PCT' : 'VND';
  }
  const rawCategorySlug = readSafeOwnProp(options, 'categorySlug');
  const cleanCategorySlug = safeString(rawCategorySlug).trim();
  const rawMasterSpecs = readSafeOwnProp(safeMaster, 'specifications');
  const masterSpecs = isPlainRecord(rawMasterSpecs) ? rawMasterSpecs : null;
  const resolvedCategorySlug =
    cleanCategorySlug ||
    (safeMaster
      ? inferMasterBankSavingsCategory(safeMaster, masterMeta, masterSpecs)
      : null);
  return listingCurrencyForCategory(resolvedCategorySlug);
}
