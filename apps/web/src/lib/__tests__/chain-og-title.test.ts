import assert from 'node:assert/strict';
import viMessages from '../../../locales/vi.json';
import enMessages from '../../../locales/en.json';
import csMessages from '../../../locales/cs.json';
import { MAX_TITLE_LENGTH, resolveEntityMetadataTitles } from '../seo';

type LocaleKey = 'vi' | 'en' | 'cs';

const LOCALE_MESSAGES: Record<
  LocaleKey,
  {
    readonly productDetail: {
      readonly metaTitleChain: string;
      readonly metaTitleChainShort: string;
      readonly ogTitle: string;
    };
  }
> = {
  vi: viMessages,
  en: enMessages,
  cs: csMessages,
};

const FORBIDDEN_PRODUCT_WORDING_RE =
  /Specs|price history|khuyến mãi|So sánh giá|Parametry|\/10|[—–]/i;

function renderTemplate(template: string, name: string): string {
  return template.replaceAll('{name}', name);
}

// 1. Chain slug `cong-ca-phe` ("Cộng Cà Phê") across vi, en, cs (DOS/Rate#3001).
const EXPECTED_CONG_CA_PHE_TITLES: Record<LocaleKey, string> = {
  vi: 'Cộng Cà Phê - Uy tín, đánh giá và chi nhánh | Rate.vn',
  en: 'Cộng Cà Phê - Reputation, reviews and branches | Rate.vn',
  cs: 'Cộng Cà Phê - Hodnocení, recenze a pobočky | Rate.vn',
};

for (const locale of ['vi', 'en', 'cs'] as const) {
  const pd = LOCALE_MESSAGES[locale].productDetail;
  const name = 'Cộng Cà Phê';
  const result = resolveEntityMetadataTitles({
    categorySlug: '/chains',
    name,
    locale,
    placeTitle: null,
    hasPrice: false,
    chainTitleFull: renderTemplate(pd.metaTitleChain, name),
    chainTitleShort: renderTemplate(pd.metaTitleChainShort, name),
    productOgTitle: renderTemplate(pd.ogTitle, name),
  });

  assert.equal(result.title, EXPECTED_CONG_CA_PHE_TITLES[locale]);
  assert.equal(
    result.openGraphTitle,
    result.title,
    `${locale}: og:title must equal <title> on chain pages`
  );
  assert.equal(
    result.twitterTitle,
    result.title,
    `${locale}: twitter:title must equal <title> on chain pages`
  );
  assert.ok(
    result.title.length <= MAX_TITLE_LENGTH,
    `${locale}: chain title length (${result.title.length}) must be <= ${MAX_TITLE_LENGTH}`
  );
  for (const field of [
    result.title,
    result.openGraphTitle,
    result.twitterTitle,
  ]) {
    assert.equal(
      FORBIDDEN_PRODUCT_WORDING_RE.test(field ?? ''),
      false,
      `${locale}: chain title must not contain product wording or em/en dashes: ${field}`
    );
  }
}

// 2. Medium-length chain name falls back to the shorter chain suffix when full exceeds 65 chars.
for (const locale of ['vi', 'en', 'cs'] as const) {
  const pd = LOCALE_MESSAGES[locale].productDetail;
  const name = 'Phúc Long Coffee & Tea';
  const result = resolveEntityMetadataTitles({
    categorySlug: 'chains',
    name,
    locale,
    hasPrice: false,
    chainTitleFull: renderTemplate(pd.metaTitleChain, name),
    chainTitleShort: renderTemplate(pd.metaTitleChainShort, name),
    productOgTitle: renderTemplate(pd.ogTitle, name),
  });

  assert.ok(result.title.length <= MAX_TITLE_LENGTH);
  assert.equal(result.openGraphTitle, result.title);
  assert.equal(result.twitterTitle, result.title);
  assert.equal(FORBIDDEN_PRODUCT_WORDING_RE.test(result.title), false);
  if (locale === 'en') {
    assert.equal(
      result.title,
      'Phúc Long Coffee & Tea - Reviews and branches | Rate.vn'
    );
  }
}

// 3. Very long chain name still fits <= 65 chars and keeps title/og:title/twitter:title identical.
const veryLongChain =
  'Chuỗi Cà Phê Đặc Sản Truyền Thống Việt Nam Quốc Tế Sài Gòn Hà Nội Đà Nẵng 2026';
const longResult = resolveEntityMetadataTitles({
  categorySlug: 'chains',
  name: veryLongChain,
  locale: 'vi',
  hasPrice: false,
  chainTitleFull: renderTemplate(
    LOCALE_MESSAGES.vi.productDetail.metaTitleChain,
    veryLongChain
  ),
  chainTitleShort: renderTemplate(
    LOCALE_MESSAGES.vi.productDetail.metaTitleChainShort,
    veryLongChain
  ),
  productOgTitle: renderTemplate(
    LOCALE_MESSAGES.vi.productDetail.ogTitle,
    veryLongChain
  ),
});
assert.ok(longResult.title.length <= MAX_TITLE_LENGTH);
assert.equal(longResult.openGraphTitle, longResult.title);
assert.equal(longResult.twitterTitle, longResult.title);
assert.equal(FORBIDDEN_PRODUCT_WORDING_RE.test(longResult.title), false);

// 4. Retail product pages keep product title & product ogTitle unchanged.
const smartphoneResult = resolveEntityMetadataTitles({
  categorySlug: 'smartphones',
  name: 'iPhone 16 Pro',
  locale: 'en',
  hasPrice: true,
  priceCandidates: ['iPhone 16 Pro - From 28,990,000 ₫ | Rate.vn'],
  chainTitleFull: renderTemplate(
    LOCALE_MESSAGES.en.productDetail.metaTitleChain,
    'iPhone 16 Pro'
  ),
  chainTitleShort: renderTemplate(
    LOCALE_MESSAGES.en.productDetail.metaTitleChainShort,
    'iPhone 16 Pro'
  ),
  productOgTitle: renderTemplate(
    LOCALE_MESSAGES.en.productDetail.ogTitle,
    'iPhone 16 Pro'
  ),
});
assert.equal(
  smartphoneResult.title,
  'iPhone 16 Pro - From 28,990,000 ₫ | Rate.vn'
);
assert.equal(
  smartphoneResult.openGraphTitle,
  'iPhone 16 Pro - Specs and true price history | Rate.vn'
);
assert.equal(smartphoneResult.twitterTitle, undefined);

// 5. Place pages keep placeTitle across title, og:title, and twitter:title.
const placeResult = resolveEntityMetadataTitles({
  categorySlug: 'cafes',
  name: 'Cộng Cà Phê',
  locale: 'vi',
  placeTitle: 'Cộng Cà Phê - quán cà phê Hoàn Kiếm, Hà Nội | Rate.vn',
  hasPrice: false,
  productOgTitle: renderTemplate(
    LOCALE_MESSAGES.vi.productDetail.ogTitle,
    'Cộng Cà Phê'
  ),
});
assert.equal(
  placeResult.title,
  'Cộng Cà Phê - quán cà phê Hoàn Kiếm, Hà Nội | Rate.vn'
);
assert.equal(placeResult.openGraphTitle, placeResult.title);
assert.equal(placeResult.twitterTitle, placeResult.title);

console.log('✅ chain og title suite passed');
