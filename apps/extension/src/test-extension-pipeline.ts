import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  cleanExtractedProductTitle,
  detectEcommercePlatform,
  extractIdsFromUrl,
  extractPriceFromJsonLdOffers,
  extractProductSignalFromDom,
  extractRatingFromJsonLd,
  extractSafePathnameFromCanonicalUrl,
  extractSelectedVariantFromDom,
  extractStockFromJsonLdOffers,
  extractTiktokRehydrationData,
  flattenJsonLdEntities,
  isJsonLdProductEntity,
  isUsefulTitleSpecSegment,
  jsonLdOfferList,
  parseVndPriceText,
  sanitizeProductUrl,
} from './extractors/ecommerce-detector.js';
import {
  DEFAULT_API_BASE_URL,
  MAX_SPARKLINE_POINTS,
  escapeSafeExternalHref,
  isOnboardingSender,
  isPrivilegedExtensionSender,
  normalizeAllowedApiBaseUrl,
  normalizeFiveStarRating,
  parseLookupJsonPayload,
  selectFreshestSessionSignal,
  shouldRenderTrustPill,
} from './security-guards.js';
import type {
  ExtensionLookupData,
  ExtensionOfferItem,
  ExtensionPriceVerdict,
} from './types.js';
import * as extModule from '../../web/src/server/rate/extension.js';
import * as rateApiRootMod from '../../web/src/lib/rate-api.js';
const {
  EXTENSION_CAPABILITY_MATRIX,
  canonicalizeProductUrl,
  detectAccessoryOrJunk,
  detectPlatformFromInput,
  evaluateExtensionPriceVerdict,
  extractKeywordFromProductUrl,
  extractStorageAndAmbiguity,
  ingestExtensionCrowdSignal,
  lookupExtensionProduct,
} = (
  'EXTENSION_CAPABILITY_MATRIX' in extModule
    ? extModule
    : (extModule as unknown as { default: typeof extModule }).default
) as typeof extModule;
const {
  MAX_VALID_VND_PRICE,
  getMasterProductPriceHistory,
  mapOfferRowToMerchantOffer,
  mapTrustViewRowToMerchantOffer,
  normalizeOfferOriginalPrice,
  parseEcommerceUrlOrQuery,
} = (
  'parseEcommerceUrlOrQuery' in rateApiRootMod
    ? rateApiRootMod
    : (rateApiRootMod as unknown as { default: typeof rateApiRootMod }).default
) as typeof rateApiRootMod;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
for (const envCandidate of [
  path.resolve(__dirname, '../../web/.env.local'),
  path.resolve(__dirname, '../../../.env.local'),
  path.resolve(__dirname, '../../../.env'),
]) {
  if (fs.existsSync(envCandidate)) {
    const lines = fs.readFileSync(envCandidate, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && m[1] && !process.env[m[1]]) {
        process.env[m[1]] = (m[2] || '').replace(/^['"]|['"]$/g, '');
      }
    }
  }
}

async function runTests() {
  console.log(
    '🧪 Running Rate Browser Extension MV3 & Hybrid Lookup/Quarantine Verification Suite...'
  );

  // 1. Privacy Gate: URL Canonicalization & 10-Platform Extraction
  const dirtyShopeeUrl =
    'https://shopee.vn/Dien-thoai-iPhone-16-Pro-Max-256GB-i.88201679.29512841920?sp_atk=991823-abcd&xptdk=112233&utm_source=facebook';
  const cleanUrl = sanitizeProductUrl(dirtyShopeeUrl);
  assert.equal(
    cleanUrl,
    'https://shopee.vn/Dien-thoai-iPhone-16-Pro-Max-256GB-i.88201679.29512841920',
    'Must strip sp_atk, xptdk, and utm_* tracking parameters'
  );
  assert.equal(canonicalizeProductUrl(dirtyShopeeUrl), cleanUrl);
  assert.equal(detectEcommercePlatform(cleanUrl!), 'shopee');
  assert.deepEqual(extractIdsFromUrl('shopee', cleanUrl!), {
    externalShopId: '88201679',
    externalItemId: '29512841920',
  });
  assert.equal(
    detectEcommercePlatform(
      'https://www.tiktok.com/@appleflagship/product/1729384756'
    ),
    'tiktok'
  );
  assert.deepEqual(
    extractIdsFromUrl(
      'tiktok',
      'https://www.tiktok.com/@appleflagship/product/1729384756'
    ),
    {
      externalShopId: 'appleflagship',
      externalItemId: '1729384756',
    }
  );
  assert.equal(
    detectEcommercePlatform(
      'https://hoanghamobile.com/dien-thoai/iphone-16-pro-max-256gb'
    ),
    'hoangha'
  );
  assert.equal(
    detectEcommercePlatform('https://didongviet.vn/dien-thoai/iphone-16.html'),
    'didongviet'
  );
  assert.equal(
    detectEcommercePlatform('https://phongvu.vn/macbook-air-m3'),
    'phongvu'
  );
  assert.equal(
    detectEcommercePlatform('https://mall.shopee.vn/item-i.1.2'),
    'shopee'
  );
  assert.equal(
    detectEcommercePlatform('https://www.topzone.vn/iphone/iphone-16-pro-max'),
    'topzone'
  );
  assert.equal(
    detectEcommercePlatform('https://www.google.com/search?q=shopee.vn'),
    null,
    'Must not misclassify query-string mentions of shopee.vn as Shopee platform'
  );
  assert.equal(
    detectEcommercePlatform('https://shopee.vn.evil.com/item-i.1.2'),
    null,
    'Must reject spoofed domains where shopee.vn is only a subdomain prefix'
  );
  assert.equal(
    detectEcommercePlatform('not-a-valid-url-shopee.vn'),
    null,
    'Must reject non-URL strings'
  );
  assert.equal(
    detectPlatformFromInput(null, 'https://shopee.vn.evil.com/item-i.1.2'),
    null,
    'Server detectPlatformFromInput must reject spoofed subdomain prefixes'
  );
  assert.equal(
    detectPlatformFromInput(null, 'https://www.dienmayxanh.com/dtdd/iphone-16'),
    'dienmayxanh'
  );
  assert.equal(
    detectPlatformFromInput(
      'tgdd',
      'https://www.dienmayxanh.com/dtdd/iphone-16'
    ),
    'dienmayxanh',
    'Legacy tgdd platform hint upgrades to dienmayxanh when rawUrl is dienmayxanh.com'
  );
  assert.equal(
    detectPlatformFromInput(
      'tgdd',
      'https://www.topzone.vn/iphone/iphone-16-pro-max'
    ),
    'topzone',
    'Legacy tgdd platform hint upgrades to topzone when rawUrl is topzone.vn'
  );
  assert.deepEqual(
    parseEcommerceUrlOrQuery(
      'https://www.tiktok.com/@appleflagship/product/1729384756'
    ),
    {
      isUrl: true,
      platform: 'tiktok',
      platformShopId: 'appleflagship',
      platformItemId: '1729384756',
      internalSlug: null,
    }
  );
  assert.deepEqual(
    parseEcommerceUrlOrQuery(
      'https://cellphones.com.vn/iphone-16-pro-max.html'
    ),
    {
      isUrl: true,
      platform: 'cellphones',
      platformShopId: null,
      platformItemId: 'iphone-16-pro-max',
      internalSlug: null,
    }
  );
  assert.deepEqual(
    parseEcommerceUrlOrQuery(
      'https://www.topzone.vn/iphone/iphone-16-pro-max-256gb'
    ),
    {
      isUrl: true,
      platform: 'topzone',
      platformShopId: null,
      platformItemId: 'iphone-16-pro-max-256gb',
      internalSlug: null,
    }
  );
  assert.deepEqual(
    parseEcommerceUrlOrQuery(
      'https://fptshop.com.vn/dien-thoai/iphone-16-pro-max'
    ),
    {
      isUrl: true,
      platform: 'fptshop',
      platformShopId: null,
      platformItemId: 'iphone-16-pro-max',
      internalSlug: null,
    }
  );
  assert.deepEqual(
    parseEcommerceUrlOrQuery(
      'https://hoanghamobile.com/dien-thoai/iphone-16-pro-max'
    ),
    {
      isUrl: true,
      platform: 'hoangha',
      platformShopId: null,
      platformItemId: 'iphone-16-pro-max',
      internalSlug: null,
    }
  );
  assert.deepEqual(
    parseEcommerceUrlOrQuery(
      'https://didongviet.vn/dien-thoai/iphone-16-pro-max.html'
    ),
    {
      isUrl: true,
      platform: 'didongviet',
      platformShopId: null,
      platformItemId: 'iphone-16-pro-max',
      internalSlug: null,
    }
  );
  assert.deepEqual(
    parseEcommerceUrlOrQuery('https://phongvu.vn/macbook-air-m3'),
    {
      isUrl: true,
      platform: 'phongvu',
      platformShopId: null,
      platformItemId: 'macbook-air-m3',
      internalSlug: null,
    }
  );
  assert.equal(
    parseEcommerceUrlOrQuery('https://shopee.vn.evil.com/item-i.1.2').platform,
    null,
    'parseEcommerceUrlOrQuery must reject spoofed domains'
  );
  assert.equal(Object.keys(EXTENSION_CAPABILITY_MATRIX).length, 22);
  assert.equal(parseVndPriceText('28.990.000₫ - 34.990.000₫'), 28990000);
  console.log(
    '  ✅ [1/6] URL Canonicalization & 22-Platform ID Extraction passed'
  );

  // 2. Gatekeeper Layer 0: Accessory & Spare Part Rejection
  const caseCheck = detectAccessoryOrJunk({
    title: 'Ốp lưng chống sốc MagSafe cho iPhone 16 Pro Max trong suốt',
    price: 89000,
  });
  assert.equal(caseCheck.isAccessory, true);

  const lowPriceCheck = detectAccessoryOrJunk({
    title: 'iPhone 16 Pro Max 256GB Like New',
    price: 350000,
  });
  assert.equal(lowPriceCheck.isAccessory, true);

  const realEarbudsCheck = detectAccessoryOrJunk({
    title: 'Tai nghe Bluetooth Sony WF-C700N Chính hãng',
    price: 890000,
  });
  assert.equal(
    realEarbudsCheck.isAccessory,
    false,
    'Genuine wireless earbuds >= 400k VND must not be rejected by phone 1.2M VND floor'
  );

  const fakeEarbudsAccessoryCheck = detectAccessoryOrJunk({
    title: 'Tai nghe Bluetooth AirPods Pro 2',
    price: 150000,
  });
  assert.equal(fakeEarbudsAccessoryCheck.isAccessory, true);

  const realPhoneCheck = detectAccessoryOrJunk({
    title: 'Điện thoại Apple iPhone 16 Pro Max 256GB Chính hãng VN/A',
    price: 28990000,
  });
  assert.equal(realPhoneCheck.isAccessory, false);
  console.log('  ✅ [2/6] Accessory & Junk Gatekeeper passed');

  // 3. Codex [P2] Variant Ambiguity Detection vs Selected SKU Disambiguation
  const multiVariantNoSku = extractStorageAndAmbiguity({
    title: 'Điện thoại Apple iPhone 16 Pro Max 256GB / 512GB / 1TB VN/A',
    selectedVariant: null,
  });
  assert.equal(multiVariantNoSku.storageGb, null);
  assert.equal(multiVariantNoSku.hasMultipleStorageInTitle, true);

  const multiVariantWithSelectedSku = extractStorageAndAmbiguity({
    title: 'Điện thoại Apple iPhone 16 Pro Max 256GB / 512GB / 1TB VN/A',
    selectedVariant: 'Titan Tự Nhiên - 512GB',
  });
  assert.equal(multiVariantWithSelectedSku.storageGb, 512);
  assert.equal(multiVariantWithSelectedSku.hasMultipleStorageInTitle, false);
  console.log('  ✅ [3/6] Variant Ambiguity & SKU Disambiguation passed');

  // 4. Codex [P2] Evidence-Based 5-Level Price Verdict (above_market vs inflated_fake_sale)
  const sampleOffers = [
    {
      id: 'off-1',
      platform: 'shopee',
      title: 'iPhone 16 Pro Max 256GB',
      price_current: 28990000,
      price_original: 30990000,
      rating_star: 4.9,
      rating_count: 120,
      historical_sold: 500,
      stock: 15,
      url: 'https://shopee.vn/i.1.2',
      updated_at: new Date().toISOString(),
      merchant: {
        id: 'm-1',
        name: 'Apple Flagship Store',
        is_official: true,
        location: 'TP.HCM',
        rating_star: 4.9,
        risk_score: 5,
        dosafe_risk_score: 0,
        review_risk_score: 5,
      },
    },
    {
      id: 'off-2',
      platform: 'shopee',
      title: 'iPhone 16 Pro Max 256GB',
      price_current: 29490000,
      price_original: null,
      rating_star: 4.8,
      rating_count: 85,
      historical_sold: 210,
      stock: 10,
      url: 'https://shopee.vn/i.3.4',
      updated_at: new Date().toISOString(),
      merchant: {
        id: 'm-2',
        name: 'Shop Công Nghệ B',
        is_official: false,
        location: 'Hà Nội',
        rating_star: 4.8,
        risk_score: 12,
        dosafe_risk_score: 0,
        review_risk_score: 12,
      },
    },
  ];

  // High price WITHOUT fake strikethrough originalPrice -> must be `above_market`, NOT `inflated_fake_sale`
  const aboveMarketVerdict = evaluateExtensionPriceVerdict({
    isAccessory: false,
    accessoryReason: null,
    isAmbiguousVariant: false,
    observedPrice: 32500000,
    observedOriginalPrice: null,
    offers: sampleOffers,
    priceHistory: null,
  });
  assert.equal(aboveMarketVerdict.verdict, 'above_market');

  // High price WITH inflated strikethrough originalPrice (39.990.000₫) -> `inflated_fake_sale`
  const fakeSaleVerdict = evaluateExtensionPriceVerdict({
    isAccessory: false,
    accessoryReason: null,
    isAmbiguousVariant: false,
    observedPrice: 29500000,
    observedOriginalPrice: 39990000,
    offers: sampleOffers,
    priceHistory: null,
  });
  assert.equal(fakeSaleVerdict.verdict, 'inflated_fake_sale');

  // Lowest market deal -> `genuine_deal`
  const genuineDealVerdict = evaluateExtensionPriceVerdict({
    isAccessory: false,
    accessoryReason: null,
    isAmbiguousVariant: false,
    observedPrice: 27990000,
    observedOriginalPrice: 29990000,
    offers: sampleOffers,
    priceHistory: null,
  });
  assert.equal(genuineDealVerdict.verdict, 'genuine_deal');
  console.log('  ✅ [4/6] Evidence-Based 5-Level Price Verdict passed');

  // 5. Codex [P1 & P2] Zero-Trust Crowd Ingest Quarantine & Privacy/Capability Gates
  const noConsentRes = await ingestExtensionCrowdSignal({
    platform: 'shopee',
    externalItemId: '29512841920',
    externalShopId: '88201679',
    url: dirtyShopeeUrl,
    title: 'Điện thoại iPhone 16 Pro Max 256GB',
    price: 28990000,
    userConsentOptIn: false,
  });
  assert.equal(noConsentRes.accepted, false);
  assert.equal(noConsentRes.jobState, 'skipped_no_consent');

  const accessoryRejectRes = await ingestExtensionCrowdSignal({
    platform: 'tiktok',
    externalItemId: '1729401928401',
    url: 'https://shop.tiktok.com/view/product/1729401928401',
    title: 'Ốp lưng chống sốc iPhone 16 Pro Max trong suốt',
    price: 99000,
    userConsentOptIn: true,
  });
  assert.equal(accessoryRejectRes.accepted, false);
  assert.equal(accessoryRejectRes.jobState, 'skipped_accessory');

  const mismatchedDomainRes = await ingestExtensionCrowdSignal({
    platform: 'shopee',
    externalItemId: '29512841920',
    url: 'https://www.lazada.vn/products/iphone-16-i29512841920.html',
    title: 'Điện thoại iPhone 16 Pro Max 256GB',
    price: 28990000,
    userConsentOptIn: true,
  });
  assert.equal(mismatchedDomainRes.accepted, false);
  assert.equal(
    mismatchedDomainRes.jobState,
    'rejected_invalid_url',
    'Must reject crowd ingest when URL domain does not match declared platform'
  );
  assert.equal(EXTENSION_CAPABILITY_MATRIX.shopee.crowdVerifyQueue, true);
  assert.equal(EXTENSION_CAPABILITY_MATRIX.lazada.crowdVerifyQueue, true);
  assert.equal(EXTENSION_CAPABILITY_MATRIX.tiki.crowdVerifyQueue, true);
  assert.equal(EXTENSION_CAPABILITY_MATRIX.tiktok.crowdVerifyQueue, true);
  assert.equal(EXTENSION_CAPABILITY_MATRIX.cellphones.crowdVerifyQueue, true);
  assert.equal(EXTENSION_CAPABILITY_MATRIX.tgdd.crowdVerifyQueue, true);
  assert.equal(EXTENSION_CAPABILITY_MATRIX.fptshop.crowdVerifyQueue, true);
  assert.equal(EXTENSION_CAPABILITY_MATRIX.hoangha.crowdVerifyQueue, true);
  assert.equal(EXTENSION_CAPABILITY_MATRIX.didongviet.crowdVerifyQueue, true);
  assert.equal(EXTENSION_CAPABILITY_MATRIX.phongvu.crowdVerifyQueue, true);
  for (const wavePlatform of [
    'dienmayxanh',
    'topzone',
    'gearvn',
    'nguyenkim',
    'shopdunk',
    'hacom',
    'clickbuy',
    'viettelstore',
    'pico',
    'mediamart',
    'memoryzone',
    'anphatpc',
  ] as const) {
    assert.equal(EXTENSION_CAPABILITY_MATRIX[wavePlatform].lookup, true);
    assert.equal(
      EXTENSION_CAPABILITY_MATRIX[wavePlatform].exactItemMatch,
      true
    );
    assert.equal(
      EXTENSION_CAPABILITY_MATRIX[wavePlatform].crossCatalogMatch,
      true
    );
    assert.equal(
      EXTENSION_CAPABILITY_MATRIX[wavePlatform].crowdVerifyQueue,
      false,
      `${wavePlatform} crowdVerifyQueue must remain false until DOS-Me SQL migration`
    );
  }
  assert.equal(EXTENSION_CAPABILITY_MATRIX.tiktok.lookup, true);
  assert.equal(EXTENSION_CAPABILITY_MATRIX.hoangha.lookup, true);
  assert.equal(DEFAULT_API_BASE_URL, 'https://rate.vn');
  assert.equal(
    normalizeAllowedApiBaseUrl('https://evil.example.com/steal'),
    'https://rate.vn',
    'Must reject untrusted API base origins and fall back to https://rate.vn'
  );
  assert.equal(
    normalizeAllowedApiBaseUrl('https://rate.vn/'),
    'https://rate.vn'
  );
  assert.equal(
    normalizeAllowedApiBaseUrl('http://localhost:3000/'),
    'http://localhost:3000'
  );
  assert.equal(
    isPrivilegedExtensionSender({ tab: { id: 42 } }),
    false,
    'Content script sender with sender.tab must NOT be allowed to update settings'
  );
  assert.equal(
    isPrivilegedExtensionSender({
      tab: undefined,
      url: 'chrome-extension://abcdefghijklmnop/sidepanel/sidepanel.html',
    }),
    true
  );
  // The install consent page is an extension page in a tab: it is never a
  // privileged sender, and only isOnboardingSender, which lets it set the
  // opt-in alone, accepts it by its exact URL (DOS/Rate#1603).
  const onboardingUrl =
    'chrome-extension://abcdefghijklmnop/onboarding/onboarding.html';
  assert.equal(
    isPrivilegedExtensionSender(
      { tab: { id: 7 }, url: onboardingUrl },
      'abcdefghijklmnop'
    ),
    false
  );
  assert.equal(
    isOnboardingSender(
      { tab: { id: 7 }, url: onboardingUrl },
      'abcdefghijklmnop'
    ),
    true
  );
  for (const sender of [
    { tab: { id: 7 }, url: 'https://shopee.vn/onboarding/onboarding.html' },
    {
      tab: { id: 7 },
      url: 'chrome-extension://otherextensionid/onboarding/onboarding.html',
    },
    {
      tab: undefined,
      url: 'chrome-extension://abcdefghijklmnop/sidepanel/sidepanel.html',
    },
    { tab: { id: 7 }, url: `${onboardingUrl}?x=1` },
    { tab: { id: 7 }, url: `${onboardingUrl}#x` },
    { tab: { id: 7 }, url: undefined },
    { id: 'otherextensionid', tab: { id: 7 }, url: onboardingUrl },
    null,
  ]) {
    assert.equal(
      isOnboardingSender(sender as never, 'abcdefghijklmnop'),
      false,
      JSON.stringify(sender)
    );
  }
  assert.equal(
    isOnboardingSender({ tab: { id: 7 }, url: onboardingUrl }),
    false,
    'without a known runtime id nothing is the consent page'
  );
  assert.equal(
    escapeSafeExternalHref('javascript:alert(1)'),
    'https://rate.vn',
    'Must neutralize javascript: URLs in sidepanel links'
  );
  assert.equal(
    escapeSafeExternalHref('data:text/html,<script>alert(1)</script>'),
    'https://rate.vn'
  );
  assert.equal(
    escapeSafeExternalHref('https://shopee.vn/item?a=1&b=2'),
    'https://shopee.vn/item?a=1&amp;b=2'
  );
  const manifestJson = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, '../manifest.json'), 'utf8')
  ) as {
    permissions?: string[];
    host_permissions?: string[];
    content_scripts?: Array<{
      matches?: string[];
      exclude_matches?: string[];
    }>;
  };
  assert.deepEqual(
    manifestJson.permissions,
    ['storage', 'sidePanel'],
    'manifest.json must request only least-privilege storage and sidePanel permissions without tabs (Audit C7, #174)'
  );
  {
    // TikTok is limited to the hosts its product pages use (DOS/Rate#1232).
    const hosts = manifestJson.host_permissions ?? [];
    const matches = manifestJson.content_scripts?.[0]?.matches ?? [];
    for (const pattern of [...hosts, ...matches]) {
      assert.ok(!pattern.includes('*.tiktok.com'), pattern);
    }
    // Chrome matches a pattern's path against the URL's path and query,
    // never its fragment.
    const matchesPattern = (pattern: string, url: string) => {
      const u = new URL(url);
      return new RegExp(
        `^${pattern
          .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
          .replace('://*\\.', '://(?:[^/]+\\.)?')
          .replace(/\*/g, '.*')}$`
      ).test(`${u.origin}${u.pathname}${u.search}`);
    };
    const excludes = manifestJson.content_scripts?.[0]?.exclude_matches ?? [];
    const injectedOn = (url: string) =>
      matches.some((p) => matchesPattern(p, url)) &&
      !excludes.some((p) => matchesPattern(p, url));
    for (const url of [
      'https://www.tiktok.com/@appleflagship/product/1729384756',
      'https://www.tiktok.com/view/product/1729384756',
      'https://www.tiktok.com/shop/pdp/iphone-16/1729384756',
      'https://www.tiktok.com/shop/vn/pdp/iphone-16/1729384756?src=x',
      'https://shop.tiktok.com/view/product/1729401928401',
    ]) {
      assert.ok(injectedOn(url), `content script must run on ${url}`);
      // ...and the extractor reads these as products, so the two agree.
      assert.ok(extractIdsFromUrl('tiktok', url).externalItemId, url);
      assert.ok(
        hosts.some((p) => matchesPattern(p, url)),
        url
      );
    }

    for (const [url, expectedPlatform, expectedItemId] of [
      [
        'https://thegioididong.com/dtdd/iphone-16-pro-max',
        'tgdd',
        'iphone-16-pro-max',
      ],
      [
        'https://www.thegioididong.com/dtdd/iphone-16-pro-max',
        'tgdd',
        'iphone-16-pro-max',
      ],
      [
        'https://topzone.vn/iphone/iphone-16-pro-max',
        'topzone',
        'iphone-16-pro-max',
      ],
      [
        'https://www.topzone.vn/iphone/iphone-16-pro-max',
        'topzone',
        'iphone-16-pro-max',
      ],
      [
        'https://dienmayxanh.com/dtdd/iphone-16-pro-max',
        'dienmayxanh',
        'iphone-16-pro-max',
      ],
      [
        'https://www.dienmayxanh.com/dtdd/iphone-16-pro-max',
        'dienmayxanh',
        'iphone-16-pro-max',
      ],
      [
        'https://gearvn.com/products/laptop-gaming-asus-rog-strix',
        'gearvn',
        'laptop-gaming-asus-rog-strix',
      ],
      [
        'https://www.nguyenkim.com/dien-thoai-iphone-16-pro-max.html',
        'nguyenkim',
        'dien-thoai-iphone-16-pro-max',
      ],
      [
        'https://shopdunk.com/iphone-16-pro-max',
        'shopdunk',
        'iphone-16-pro-max',
      ],
      [
        'https://hacom.vn/laptop-apple-macbook-air-m3',
        'hacom',
        'laptop-apple-macbook-air-m3',
      ],
      [
        'https://clickbuy.com.vn/apple-iphone-16-pro-max.html',
        'clickbuy',
        'apple-iphone-16-pro-max',
      ],
      [
        'https://viettelstore.vn/dien-thoai/iphone-16-pro-max-pid341099.html',
        'viettelstore',
        'iphone-16-pro-max-pid341099',
      ],
      [
        'https://pico.vn/39871-dien-thoai-apple-iphone-16-pro-max',
        'pico',
        '39871-dien-thoai-apple-iphone-16-pro-max',
      ],
      [
        'https://mediamart.vn/smartphones/apple-iphone-16-pro-max',
        'mediamart',
        'apple-iphone-16-pro-max',
      ],
      [
        'https://memoryzone.com.vn/products/macbook-pro-14-m4',
        'memoryzone',
        'macbook-pro-14-m4',
      ],
      [
        'https://www.anphatpc.com.vn/laptop-apple-macbook-air-m3_id49201.html',
        'anphatpc',
        'laptop-apple-macbook-air-m3_id49201',
      ],
    ] as const) {
      assert.ok(injectedOn(url), `content script must run on ${url}`);
      assert.equal(detectEcommercePlatform(url), expectedPlatform, url);
      assert.equal(
        extractIdsFromUrl(expectedPlatform, url).externalItemId,
        expectedItemId,
        url
      );
      assert.ok(
        hosts.some((p) => matchesPattern(p, url)),
        `host_permissions must cover ${url}`
      );
    }
    for (const pattern of [
      'https://thegioididong.com/*',
      'https://*.thegioididong.com/*',
      'https://topzone.vn/*',
      'https://*.topzone.vn/*',
      'https://dienmayxanh.com/*',
      'https://*.dienmayxanh.com/*',
      'https://gearvn.com/*',
      'https://*.gearvn.com/*',
      'https://nguyenkim.com/*',
      'https://*.nguyenkim.com/*',
      'https://shopdunk.com/*',
      'https://*.shopdunk.com/*',
      'https://hacom.vn/*',
      'https://*.hacom.vn/*',
      'https://clickbuy.com.vn/*',
      'https://*.clickbuy.com.vn/*',
      'https://viettelstore.vn/*',
      'https://*.viettelstore.vn/*',
      'https://pico.vn/*',
      'https://*.pico.vn/*',
      'https://mediamart.vn/*',
      'https://*.mediamart.vn/*',
      'https://memoryzone.com.vn/*',
      'https://*.memoryzone.com.vn/*',
      'https://anphatpc.com.vn/*',
      'https://*.anphatpc.com.vn/*',
    ]) {
      assert.ok(matches.includes(pattern), `matches missing ${pattern}`);
      assert.ok(hosts.includes(pattern), `host_permissions missing ${pattern}`);
    }
    for (const lookalikeUrl of [
      'https://eviltopzone.vn/iphone/iphone-16-pro-max',
      'https://evildienmayxanh.com/dtdd/iphone-16-pro-max',
      'https://evilthegioididong.com/dtdd/iphone-16-pro-max',
      'https://evilgearvn.com/products/iphone-16-pro-max',
      'https://evilnguyenkim.com/iphone-16-pro-max.html',
      'https://evilshopdunk.com/iphone-16-pro-max',
      'https://evilhacom.vn/iphone-16-pro-max',
      'https://evilclickbuy.com.vn/iphone-16-pro-max.html',
      'https://evilviettelstore.vn/dien-thoai/iphone-16-pro-max.html',
      'https://evilpico.vn/iphone-16-pro-max',
      'https://evilmediamart.vn/smartphones/iphone-16-pro-max',
      'https://evilmemoryzone.com.vn/products/iphone-16-pro-max',
      'https://evilanphatpc.com.vn/iphone-16-pro-max.html',
    ]) {
      assert.ok(
        !injectedOn(lookalikeUrl),
        `content script must not run on lookalike ${lookalikeUrl}`
      );
      assert.ok(
        !hosts.some((p) => matchesPattern(p, lookalikeUrl)),
        `host_permissions must not cover lookalike ${lookalikeUrl}`
      );
    }

    // CHROMEWEBSTORE.md justifies exactly what the manifest requests
    // (DOS/Rate#1231).
    const storeDoc = fs.readFileSync(
      path.resolve(__dirname, '../CHROMEWEBSTORE.md'),
      'utf8'
    );
    const permissionSection = storeDoc.slice(
      storeDoc.indexOf('## 2. Permissions'),
      storeDoc.indexOf('## 3.')
    );
    const justified = [
      ...permissionSection.matchAll(/^\|\s*(`[^|]+)\|/gm),
    ].flatMap((row) => [...row[1]!.matchAll(/`([^`]+)`/g)].map((m) => m[1]));
    assert.deepEqual(
      [...justified].sort(),
      [...(manifestJson.permissions ?? []), ...hosts].sort(),
      'CHROMEWEBSTORE.md permission table must match manifest.json'
    );
    // On www.tiktok.com the content script runs only on product pages, not
    // on the video feed (DOS/Rate#1601); host permissions are per origin.
    for (const url of [
      'https://www.tiktok.com/',
      'https://www.tiktok.com/foryou',
      'https://www.tiktok.com/@appleflagship/video/7291234567890',
      'https://www.tiktok.com/search?q=iphone',
      'https://www.tiktok.com/@appleflagship',
      'https://www.tiktok.com/@appleflagship/video/7291234567890?ref=/product/1',
      'https://www.tiktok.com/foryou#/view/product/1',
    ]) {
      assert.ok(!injectedOn(url), `content script must not run on ${url}`);
    }
    const originOf = (pattern: string) =>
      pattern.replace(/^(https:\/\/[^/]+)\/.*$/, '$1/*');
    assert.deepEqual(
      [...new Set(matches.map(originOf))].sort(),
      hosts.filter((h) => !/rate\.vn/.test(h)).sort()
    );

    // The opt-in label names every field an opted-in install sends: the v1
    // observation's keys, plus the submitter id and the network hash
    // (DOS/Rate#1230, #1606).
    const {
      buildExtensionObservationV1,
      OBSERVATION_FIELD_LABELS,
      OBSERVATION_EXTRA_LABELS,
    } = await import('./security-guards.js');
    const sample = buildExtensionObservationV1(
      {
        platform: 'shopee',
        canonicalUrl: 'https://shopee.vn/x-i.1.2',
        externalItemId: '2',
        externalShopId: '1',
        title: 'iPhone 16',
        selectedVariant: null,
        price: 19_990_000,
        originalPrice: null,
        ratingStar: 5,
        ratingCount: 3,
      },
      new Date(),
      '2.1.0'
    );
    assert.ok(sample);
    for (const tgddUrl of [
      'https://thegioididong.com/dtdd/iphone-16-pro-max',
      'https://www.thegioididong.com/dtdd/iphone-16-pro-max',
    ]) {
      const obs = buildExtensionObservationV1(
        {
          platform: 'tgdd',
          canonicalUrl: tgddUrl,
          externalItemId: 'iphone-16-pro-max',
          externalShopId: null,
          title: 'iPhone 16 Pro Max',
          selectedVariant: '256GB',
          price: 29_990_000,
          originalPrice: 34_990_000,
          ratingStar: 4.9,
          ratingCount: 120,
        },
        new Date(),
        '2.1.0'
      );
      assert.ok(obs, `tgdd observation must accept ${tgddUrl}`);
      assert.equal(obs.listing_url, tgddUrl);
    }
    // TopZone and Dien May Xanh are standalone Wave 1A platforms (#1850), and
    // PostgreSQL `extension_observations_listing_url_check` allows only
    // `thegioididong.com` under `marketplace = 'tgdd'`.
    for (const disallowedForTgddUrl of [
      'https://topzone.vn/iphone/iphone-16-pro-max',
      'https://www.topzone.vn/iphone/iphone-16-pro-max',
      'https://dienmayxanh.com/dtdd/iphone-16-pro-max',
      'https://www.dienmayxanh.com/dtdd/iphone-16-pro-max',
      'https://eviltopzone.vn/iphone/iphone-16-pro-max',
      'https://evildienmayxanh.com/dtdd/iphone-16-pro-max',
    ]) {
      assert.equal(
        buildExtensionObservationV1(
          {
            platform: 'tgdd',
            canonicalUrl: disallowedForTgddUrl,
            externalItemId: 'iphone-16-pro-max',
            externalShopId: null,
            title: 'iPhone 16 Pro Max',
            selectedVariant: null,
            price: 29_990_000,
            originalPrice: null,
            ratingStar: null,
            ratingCount: null,
          },
          new Date(),
          '2.1.0'
        ),
        null,
        `tgdd observation must reject ${disallowedForTgddUrl}`
      );
    }
    for (const [platform, url] of [
      ['dienmayxanh', 'https://www.dienmayxanh.com/dtdd/iphone-16-pro-max'],
      ['topzone', 'https://www.topzone.vn/iphone/iphone-16-pro-max'],
      ['gearvn', 'https://gearvn.com/products/asus-rog-strix'],
      ['anphatpc', 'https://www.anphatpc.com.vn/macbook-air-m3_id49201.html'],
    ] as const) {
      const waveObs = buildExtensionObservationV1(
        {
          platform,
          canonicalUrl: url,
          externalItemId: 'item-1',
          externalShopId: null,
          title: 'Sample Product',
          selectedVariant: null,
          price: 29_990_000,
          originalPrice: null,
          ratingStar: null,
          ratingCount: null,
        },
        new Date(),
        '2.1.0'
      );
      assert.ok(waveObs, `${platform} observation must accept ${url}`);
      assert.equal(waveObs.marketplace, platform);
      assert.equal(waveObs.listing_url, url);
    }
    assert.equal(
      buildExtensionObservationV1(
        {
          platform: 'topzone',
          canonicalUrl: 'https://www.thegioididong.com/dtdd/iphone-16-pro-max',
          externalItemId: 'iphone-16-pro-max',
          externalShopId: null,
          title: 'iPhone 16 Pro Max',
          selectedVariant: null,
          price: 29_990_000,
          originalPrice: null,
          ratingStar: null,
          ratingCount: null,
        },
        new Date(),
        '2.1.0'
      ),
      null,
      'topzone observation must reject thegioididong.com'
    );
    assert.deepEqual(
      Object.keys(sample).sort(),
      [...Object.keys(OBSERVATION_FIELD_LABELS), 'schema_version'].sort()
    );
    const panelHtml = fs.readFileSync(
      path.resolve(__dirname, 'sidepanel/sidepanel.html'),
      'utf8'
    );
    const optInLabel = panelHtml.slice(
      panelHtml.indexOf('id="chk-crowd-optin"'),
      panelHtml.indexOf('</label>', panelHtml.indexOf('id="chk-crowd-optin"'))
    );
    assert.ok(optInLabel.includes('data-i18n="optInBody"'));
    const disclosedKeys = [
      ...new Set([
        ...Object.values(OBSERVATION_FIELD_LABELS),
        ...OBSERVATION_EXTRA_LABELS,
      ]),
    ];
    // Every locale's opt-in text names every field (DOS/Rate#1304).
    for (const [locale, catalogue] of Object.entries(readLocaleCatalogues())) {
      const optInText = catalogue.optInBody?.message ?? '';
      for (const key of disclosedKeys) {
        const label = catalogue[key]?.message ?? '';
        assert.ok(label, `${locale} lacks ${key}`);
        assert.ok(
          optInText.includes(label),
          `${locale} opt-in text lacks "${label}"`
        );
      }
      // Ratings are no longer sent (JOY approved dropping them).
      for (const gone of [
        'crowdFieldRatingStar',
        'crowdFieldRatingCount',
        'crowdFieldTitle',
      ]) {
        assert.ok(
          !optInText.includes(catalogue[gone]?.message ?? '\u0000'),
          `${locale} opt-in text still names ${gone}`
        );
      }
      assert.ok(!/Chỉ gửi URL/.test(optInText));
      // The install consent page names the same fields (DOS/Rate#1603).
      const consentText = catalogue.onboardingOptInBody?.message ?? '';
      for (const key of disclosedKeys) {
        assert.ok(
          consentText.includes(catalogue[key]?.message ?? '\u0000'),
          `${locale} consent text lacks ${key}`
        );
      }
    }
    assert.ok(
      fs
        .readFileSync(
          path.resolve(__dirname, 'onboarding/onboarding.html'),
          'utf8'
        )
        .includes('data-i18n="onboardingOptInBody"')
    );
    // The store listing names the extension as the vi catalogue does.
    const viName = readLocaleCatalogues().vi.extName?.message;
    assert.equal(
      storeDoc
        .slice(storeDoc.indexOf('### Extension Name'))
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)[1],
      viName,
      'CHROMEWEBSTORE.md name must match _locales/vi extName'
    );
    assert.equal((manifestJson as { name?: string }).name, '__MSG_extName__');
    // The store's short summary is the manifest description, within Chrome's
    // 132 characters (DOS/Rate#1304).
    const viDescription = readLocaleCatalogues().vi.extDescription?.message;
    assert.equal(
      storeDoc
        .slice(storeDoc.indexOf('### Short Summary'))
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)[1],
      viDescription,
      'CHROMEWEBSTORE.md short summary must match _locales/vi extDescription'
    );
    assert.ok((viDescription ?? '').length <= 132);
    console.log(
      '  ✅ [Manifest, store doc and opt-in disclosure agree (#1230, #1231, #1232)] Verified'
    );
  }
  if (fs.existsSync(path.resolve(__dirname, '../dist/manifest.json'))) {
    // esbuild bundles each entry (#238): no output may import another file,
    // and the content script (no module support in MV3) must not use import/export.
    for (const rel of [
      'background/service-worker.js',
      'sidepanel/sidepanel.js',
      'content/content-script.js',
    ]) {
      const out = fs.readFileSync(
        path.resolve(__dirname, '../dist', rel),
        'utf8'
      );
      assert.ok(
        !/^\s*import\s|^\s*export\s|from\s+['"]\.{1,2}\//m.test(out),
        `dist/${rel} must be a self-contained bundle (#238, replaces #174's security-guards copy)`
      );
      // The worker and panel inline the security guards (rate.vn allowlist);
      // the content script inlines the marketplace detector.
      const marker = rel.startsWith('content/') ? 'shopee' : 'rate.vn';
      assert.ok(
        out.includes(marker),
        `dist/${rel} must contain its bundled dependencies ("${marker}")`
      );
    }
    // The build ships the chrome.i18n catalogues (DOS/Rate#1304).
    for (const locale of ['vi', 'en']) {
      assert.ok(
        fs.existsSync(
          path.resolve(__dirname, `../dist/_locales/${locale}/messages.json`)
        ),
        `dist/_locales/${locale}/messages.json`
      );
    }
  }
  const apiHandlerMod =
    await import('../../web/src/server/rate/api-handler.js');
  const {
    BoundedSlidingWindowRateLimiter,
    extractClientRateLimitKey,
    parseBoundedStringParam,
    parseOptionalVndPriceParam,
    parseCompareSlugsParam,
    parseWatchlistSlugsParam,
    parseVersusQueryParams,
    parseReviewsQueryParams,
    parseProductsFilterBounds,
    resolveReviewVoteInput,
  } = (
    'BoundedSlidingWindowRateLimiter' in apiHandlerMod
      ? apiHandlerMod
      : (apiHandlerMod as unknown as { default: typeof apiHandlerMod }).default
  ) as typeof apiHandlerMod;

  const limiter = new BoundedSlidingWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: 2,
    maxBuckets: 3,
  });
  assert.equal(limiter.allow('1.2.3.4', 1_000), true);
  assert.equal(limiter.allow('1.2.3.4', 2_000), true);
  assert.equal(
    limiter.allow('1.2.3.4', 3_000),
    false,
    'Must reject once maxRequests is reached within windowMs'
  );
  assert.equal(
    limiter.allow('1.2.3.4', 61_001),
    true,
    'Must reset window after windowMs elapses'
  );
  assert.equal(limiter.allow('2.2.2.2', 62_000), true);
  assert.equal(limiter.allow('3.3.3.3', 62_000), true);
  assert.equal(limiter.allow('4.4.4.4', 62_000), true);
  assert.equal(
    limiter.size,
    3,
    'BoundedSlidingWindowRateLimiter must never exceed maxBuckets'
  );
  assert.equal(
    extractClientRateLimitKey(
      new Headers({ 'x-forwarded-for': ' 203.0.113.7 , 10.0.0.1 ' })
    ),
    '203.0.113.7'
  );
  assert.equal(
    extractClientRateLimitKey(new Headers({ 'x-real-ip': '198.51.100.9' })),
    '198.51.100.9'
  );
  assert.equal(extractClientRateLimitKey(new Headers()), 'anon');
  assert.equal(parseBoundedStringParam('  hello world  ', 5), 'hello');
  assert.equal(parseBoundedStringParam('   ', 10), null);
  assert.equal(parseOptionalVndPriceParam(' 25990000.4 '), 25990000);
  assert.equal(parseOptionalVndPriceParam('999000000'), 500_000_000);
  assert.equal(parseOptionalVndPriceParam('-100'), null);
  assert.equal(parseOptionalVndPriceParam('abc'), null);
  assert.equal(parseOptionalVndPriceParam(''), null);
  assert.deepEqual(
    parseCompareSlugsParam(
      ' iphone-16-pro-max , IPHONE-16-PRO-MAX , bad<script>slug , galaxy-s24-ultra , xiaomi-15-ultra , find-x8-pro , extra-fifth-slug '
    ),
    ['iphone-16-pro-max', 'galaxy-s24-ultra', 'xiaomi-15-ultra', 'find-x8-pro'],
    'parseCompareSlugsParam must deduplicate case-insensitively, reject invalid characters, and cap at 4 slugs'
  );
  assert.deepEqual(parseCompareSlugsParam('   , ??? , /etc/passwd '), []);
  assert.deepEqual(
    parseWatchlistSlugsParam(
      ' Apple-iPhone-16-128GB , apple-iphone-16-128gb , bad<script>slug , Samsung-Galaxy-S24-Ultra , extra-ignored ',
      2
    ),
    ['apple-iphone-16-128gb', 'samsung-galaxy-s24-ultra'],
    'parseWatchlistSlugsParam must lowercase, deduplicate, reject invalid characters, and cap at maxSlugs'
  );
  assert.deepEqual(parseWatchlistSlugsParam('   , ??? , /etc/passwd '), []);
  assert.deepEqual(
    parseVersusQueryParams(
      new URLSearchParams('pair=Apple-iPhone-16-vs-Samsung-Galaxy-S25')
    ),
    ['apple-iphone-16', 'samsung-galaxy-s25']
  );
  assert.deepEqual(
    parseVersusQueryParams(
      new URLSearchParams('slugA=xiaomi-15-ultra&slugB=oppo-find-x8-pro')
    ),
    ['xiaomi-15-ultra', 'oppo-find-x8-pro']
  );
  assert.equal(
    parseVersusQueryParams(
      new URLSearchParams('pair=same-model-vs-same-model')
    ),
    null,
    'Identical slugs must be rejected by parseVersusQueryParams'
  );
  assert.equal(
    parseVersusQueryParams(
      new URLSearchParams('pair=bad<script>-vs-samsung-galaxy-s25')
    ),
    null,
    'Malformed slug characters must be rejected by parseVersusQueryParams'
  );
  assert.deepEqual(
    parseReviewsQueryParams(
      new URLSearchParams('slug=iphone-16-pro-max-256gb&hideFake=true')
    ),
    {
      masterProductId: null,
      slug: 'iphone-16-pro-max-256gb',
      hideFake: true,
      star: null,
      limit: 50,
      cursor: null,
    }
  );
  assert.deepEqual(
    parseReviewsQueryParams(
      new URLSearchParams(
        'productId=123e4567-e89b-12d3-a456-426614174000&limit=25'
      )
    ),
    {
      masterProductId: '123e4567-e89b-12d3-a456-426614174000',
      slug: null,
      hideFake: false,
      star: null,
      limit: 25,
      cursor: null,
    }
  );
  assert.equal(
    parseReviewsQueryParams(
      new URLSearchParams('slug=iphone-16-pro-max-256gb&limit=999')
    ),
    null,
    'parseReviewsQueryParams must reject out-of-range limit'
  );
  assert.equal(
    parseReviewsQueryParams(
      new URLSearchParams('masterProductId=not-a-uuid&slug=iphone-16-pro-max')
    ),
    null,
    'parseReviewsQueryParams must reject malformed masterProductId even when slug is present'
  );
  assert.equal(
    parseReviewsQueryParams(new URLSearchParams('slug=bad<script>slug')),
    null,
    'parseReviewsQueryParams must reject malformed slug characters'
  );
  assert.deepEqual(
    parseProductsFilterBounds(
      new URLSearchParams(
        'category=LAPTOPS&brands=Apple,apple,bad<script>,Samsung&minPrice=15000000&maxPrice=35000000'
      )
    ),
    {
      categorySlug: 'laptops',
      brands: ['Apple', 'Samsung'],
      minPrice: 15_000_000,
      maxPrice: 35_000_000,
    }
  );
  assert.equal(
    parseProductsFilterBounds(new URLSearchParams('category=unknown-cat')),
    null,
    'parseProductsFilterBounds must reject unknown category slugs'
  );
  assert.equal(
    parseProductsFilterBounds(
      new URLSearchParams('minPrice=30000000&maxPrice=20000000')
    ),
    null,
    'parseProductsFilterBounds must reject inverted price ranges (minPrice > maxPrice)'
  );
  assert.equal(
    resolveReviewVoteInput({}),
    null,
    'Empty vote body must not silently default to an upvote'
  );
  assert.equal(
    resolveReviewVoteInput({ voteType: 'invalid_action', helpful: true }),
    null,
    'Invalid voteType must be rejected even if helpful is present'
  );
  assert.deepEqual(resolveReviewVoteInput({ vote: 'down' }), {
    voteType: 'down',
    reportReason: 'spam',
  });
  assert.deepEqual(
    resolveReviewVoteInput({ voteType: 'REPORT', reason: 'FAKE' }),
    {
      voteType: 'report',
      reportReason: 'fake',
    }
  );
  assert.deepEqual(resolveReviewVoteInput({ helpful: false }), {
    voteType: 'down',
    reportReason: 'spam',
  });

  const dealsUnitMod = await import('../../web/src/server/rate/deals.js');
  const { computeCrossPlatformDealRadarFromData: computeRadarUnit } = (
    'computeCrossPlatformDealRadarFromData' in dealsUnitMod
      ? dealsUnitMod
      : (dealsUnitMod as unknown as { default: typeof dealsUnitMod }).default
  ) as typeof dealsUnitMod;
  const mockRadarCluster = [
    {
      master: {
        id: 'm-radar-1',
        slug: 'samsung-galaxy-s24-ultra-256gb',
        name: 'Samsung Galaxy S24 Ultra 256GB',
        brand: 'Samsung',
        model: 'Galaxy S24 Ultra',
        min_price: 23990000,
        max_price: 27990000,
        average_rating: 4.9,
        total_reviews: 50,
        merchant_count: 3,
      } as never,
      offers: [
        {
          id: 'o-tiki',
          platform: 'tiki',
          price_current: 23990000,
          price_original: 25990000,
          url: 'https://tiki.vn/p1.html',
          merchant: {
            id: 'm1',
            name: 'Tiki Trading',
            is_official: true,
            risk_score: 5,
          },
        },
        {
          id: 'o-cps',
          platform: 'cellphones',
          price_current: 25990000,
          price_original: 26990000,
          url: 'https://cellphones.com.vn/p1.html',
          merchant: {
            id: 'm2',
            name: 'CellphoneS',
            is_official: true,
            risk_score: 5,
          },
        },
        {
          id: 'o-shopee',
          platform: 'shopee',
          price_current: 26990000,
          price_original: 31990000,
          url: 'https://shopee.vn/product/1/2',
          merchant: {
            id: 'm3',
            name: 'Shopee Seller',
            is_official: false,
            risk_score: 20,
          },
        },
      ] as never[],
    },
  ];
  const tikiOnlyRadar = computeRadarUnit(mockRadarCluster, {
    platform: 'tiki',
    limit: 10,
  });
  assert.equal(tikiOnlyRadar.platformFilter, 'tiki');
  assert.equal(tikiOnlyRadar.genuineDeals.length, 1);
  assert.equal(tikiOnlyRadar.genuineDeals[0]!.platform, 'tiki');
  assert.equal(
    tikiOnlyRadar.fakeSaleTraps.length,
    0,
    'Shopee fake-sale trap must be excluded when filtering Deal Radar by platform=tiki'
  );
  const shopeeOnlyRadar = computeRadarUnit(mockRadarCluster, {
    platform: 'shopee',
    limit: 10,
  });
  assert.equal(shopeeOnlyRadar.fakeSaleTraps.length, 1);
  assert.equal(shopeeOnlyRadar.fakeSaleTraps[0]!.platform, 'shopee');

  const cacheTagsMod = await import('../../web/src/server/rate/cache-tags.js');
  const { resolveRevalidationTargets, RATE_CACHE_TAGS } = (
    'resolveRevalidationTargets' in cacheTagsMod
      ? cacheTagsMod
      : (cacheTagsMod as unknown as { default: typeof cacheTagsMod }).default
  ) as typeof cacheTagsMod;
  const revalTargets = resolveRevalidationTargets({
    slugs: ['iphone-16-pro-max'],
    merchants: ['shopee:88201679'],
    paths: ['/vi/smartphones/iphone-16-pro-max'],
  });
  assert.ok(revalTargets.tags.includes('rate:product:iphone-16-pro-max'));
  assert.ok(revalTargets.tags.includes(RATE_CACHE_TAGS.PRODUCTS));
  assert.ok(
    revalTargets.tags.includes(RATE_CACHE_TAGS.OFFERS),
    'Slug/merchant revalidation must invalidate rate:offers'
  );
  assert.ok(
    revalTargets.tags.includes(RATE_CACHE_TAGS.PRICE_HISTORY),
    'Slug revalidation must invalidate rate:price-history'
  );
  assert.ok(
    revalTargets.tags.includes(RATE_CACHE_TAGS.REVIEWS),
    'Slug revalidation must invalidate rate:reviews'
  );
  assert.ok(revalTargets.tags.includes(RATE_CACHE_TAGS.DEALS));
  assert.ok(revalTargets.tags.includes('rate:merchant:shopee:88201679'));
  assert.deepEqual(revalTargets.paths, ['/vi/smartphones/iphone-16-pro-max']);

  const openApiCheckMod = await import('../../web/src/server/rate/openapi.js');
  const { buildRateOpenApiSpec: buildSpecForCheck } = (
    'buildRateOpenApiSpec' in openApiCheckMod
      ? openApiCheckMod
      : (openApiCheckMod as unknown as { default: typeof openApiCheckMod })
          .default
  ) as typeof openApiCheckMod;
  const specDoc = buildSpecForCheck('https://rate.vn');
  assert.equal(specDoc.openapi, '3.1.0');
  const ingestPayloadSchema = specDoc.components.schemas
    .ExtensionQuarantineIngestPayload as {
    required?: string[];
    properties?: Record<string, unknown>;
  };
  // platform and externalItemId are derived from the URL when omitted
  // (DOS/Rate#615); the extension still sends both.
  assert.deepEqual(ingestPayloadSchema.required, [
    'url',
    'title',
    'price',
    'userConsentOptIn',
  ]);
  assert.ok(ingestPayloadSchema.properties?.platform);
  assert.ok(ingestPayloadSchema.properties?.externalItemId);
  const verdictLevelSchema = specDoc.components.schemas.PriceVerdictLevel as {
    enum?: string[];
  };
  // The values the lookup answers carry (DOS/Rate#1377).
  assert.deepEqual(verdictLevelSchema.enum, [
    'genuine_deal',
    'fair_market_price',
    'above_market',
    'inflated_fake_sale',
    'insufficient_data',
    'accessory_skip',
  ]);
  const lookupParamNames = (
    specDoc.paths['/api/v1/rate/extension/lookup']?.get?.parameters ?? []
  ).map((p) => p.name);
  assert.ok(lookupParamNames.includes('selectedVariant'));
  assert.ok(lookupParamNames.includes('skuText'));
  assert.ok(lookupParamNames.includes('externalId'));

  const rateApiBatchMod = await import('../../web/src/lib/rate-api.js');
  const { getMasterProductOffersBatch, filterAndSortMerchants } = (
    'getMasterProductOffersBatch' in rateApiBatchMod
      ? rateApiBatchMod
      : (rateApiBatchMod as unknown as { default: typeof rateApiBatchMod })
          .default
  ) as typeof rateApiBatchMod;
  const emptyBatchMap = await getMasterProductOffersBatch(['', '   ']);
  assert.equal(
    emptyBatchMap.size,
    0,
    'getMasterProductOffersBatch must return an empty Map for empty/whitespace IDs without querying PostgREST'
  );

  // Verify filterAndSortMerchants filters and sorts across all candidates before applying limit (#347)
  const sampleMerchants = [
    {
      id: 'm-1',
      platform: 'shopee',
      platform_shop_id: 'shop-1',
      name: 'Mega Follower Shop',
      slug: 'mega-follower-shop',
      url: 'https://shopee.vn/shop/shop-1',
      is_official: true,
      rating_star: 4.8,
      follower_count: 900_000,
      location: 'HCM',
      dosafe_risk_score: 25,
      review_risk_score: 30,
      risk_score: 30,
      trust_score: 70,
      product_count: 5,
      min_price: 10_000_000,
      max_price: 20_000_000,
      review_risk_breakdown: {
        total_reviews: 10,
        authentic_count: 7,
        coin_spam_count: 2,
        seeding_fake_count: 1,
        sabotage_or_bombing_count: 0,
        suspicious_ratio_pct: 30,
      },
      updated_at: null,
    },
    {
      id: 'm-2',
      platform: 'cellphones',
      platform_shop_id: 'cps-official',
      name: 'CellphoneS Official',
      slug: 'cellphones-official',
      url: 'https://cellphones.com.vn',
      is_official: true,
      rating_star: 4.9,
      follower_count: 50_000,
      location: 'HCM',
      dosafe_risk_score: 4,
      review_risk_score: 2,
      risk_score: 4,
      trust_score: 96,
      product_count: 42,
      min_price: 5_000_000,
      max_price: 45_000_000,
      review_risk_breakdown: {
        total_reviews: 100,
        authentic_count: 98,
        coin_spam_count: 2,
        seeding_fake_count: 0,
        sabotage_or_bombing_count: 0,
        suspicious_ratio_pct: 2,
      },
      updated_at: null,
    },
  ];
  const searchedWithLimit1 = filterAndSortMerchants(sampleMerchants, {
    q: 'cellphones',
    limit: 1,
  });
  assert.equal(searchedWithLimit1.length, 1);
  assert.equal(
    searchedWithLimit1[0]?.id,
    'm-2',
    'filterAndSortMerchants must match q across all candidates before slicing to limit=1'
  );
  const sortedBySeedingLimit1 = filterAndSortMerchants(sampleMerchants, {
    sort: 'seeding_asc',
    minTrust: 90,
    limit: 1,
  });
  assert.equal(sortedBySeedingLimit1.length, 1);
  assert.equal(
    sortedBySeedingLimit1[0]?.id,
    'm-2',
    'filterAndSortMerchants must sort by seeding_asc and filter by minTrust before slicing to limit=1'
  );

  console.log(
    '  ✅ [5/6] Zero-Trust Quarantine, Opt-In Consent, Bounded Rate Limiter, OpenAPI 3.1 Contract, Batched Offers & Full 10/10 Platform Capability Matrix passed'
  );

  // 6. Live Read-Only Lookup against Supabase `rate` schema (when real credentials are present)
  const sbUrl =
    process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || '';
  const isCiPlaceholder = !sbUrl || sbUrl.includes('example.supabase.co');

  if (isCiPlaceholder) {
    console.log(
      '  ✅ [6/6] Live Read-Only Lookup skipped in CI placeholder environment'
    );
  } else {
    const rateApiMod = await import('../../web/src/lib/rate-api.js');
    const { getMasterProducts } = (
      'getMasterProducts' in rateApiMod
        ? rateApiMod
        : (rateApiMod as unknown as { default: typeof rateApiMod }).default
    ) as typeof rateApiMod;
    const existingCatalog = await getMasterProducts({ limit: 5 });
    const sampleMaster = existingCatalog[0];

    const liveLookup = await lookupExtensionProduct({
      platform: 'shopee',
      url: dirtyShopeeUrl,
      title: sampleMaster
        ? `Điện thoại ${sampleMaster.brand} ${sampleMaster.name} Chính hãng`
        : 'Điện thoại Apple iPhone 16 Pro Max 256GB VN/A',
      selectedVariant: sampleMaster?.storage_gb
        ? `${sampleMaster.storage_gb}GB`
        : '256GB',
      price: sampleMaster ? Number(sampleMaster.min_price) : 28990000,
      originalPrice: sampleMaster
        ? Math.round(Number(sampleMaster.min_price) * 1.25)
        : 34990000,
      mode: 'full',
    });
    assert.equal(
      liveLookup.canonicalUrl,
      'https://shopee.vn/Dien-thoai-iPhone-16-Pro-Max-256GB-i.88201679.29512841920'
    );
    assert.equal(liveLookup.isAccessoryOrPart, false);
    if (sampleMaster) {
      assert.notEqual(
        liveLookup.matchStatus,
        'not_found',
        `Must match existing catalog product "${sampleMaster.name}"`
      );
      assert.ok(liveLookup.masterProduct?.id);
      assert.ok(liveLookup.categorySlug);
      assert.ok(
        liveLookup.productDetailUrl?.startsWith(`/${liveLookup.categorySlug}/`)
      );
      assert.ok(
        liveLookup.leaderboardUrl?.includes(`cat=${liveLookup.categorySlug}`)
      );
      assert.ok(Array.isArray(liveLookup.leaderboardStandings));
      if (liveLookup.leaderboardStandings.length > 0) {
        assert.ok(liveLookup.leaderboardStandings[0]!.rank >= 1);
        assert.ok(liveLookup.leaderboardStandings[0]!.score10 > 0);
      }
      assert.ok(liveLookup.radarSignal);
      assert.ok(
        ['genuine_deal', 'fake_sale_trap', 'none'].includes(
          liveLookup.radarSignal.verdict
        )
      );
      assert.ok(liveLookup.radarSignal.spreadPct >= 0);
    }

    // Verify non-smartphone 5-category routing (e.g., Laptops -> `/laptops/...`)
    const laptopLookup = await lookupExtensionProduct({
      platform: 'fptshop',
      url: 'https://fptshop.com.vn/may-tinh-xach-tay/macbook-air-m4-13-inch-256gb',
      title: 'Laptop Apple MacBook Air M4 13 inch 256GB Chính Hãng SA/A',
      selectedVariant: '256GB',
      price: 25490000,
      originalPrice: 26990000,
      mode: 'pill',
    });
    if (laptopLookup.masterProduct) {
      assert.equal(laptopLookup.categorySlug, 'laptops');
      assert.ok(laptopLookup.productDetailUrl?.startsWith('/laptops/'));
      assert.equal(laptopLookup.leaderboardUrl, '/leaderboard?cat=laptops');
      assert.ok(laptopLookup.radarSignal);
    }

    console.log(
      `  ✅ [6/9] Live Read-Only Lookup matched "${liveLookup.masterProduct?.name || 'N/A'}" (cat=${liveLookup.categorySlug}, rank=#${liveLookup.leaderboardStandings?.[0]?.rank}/${liveLookup.leaderboardStandings?.[0]?.totalInCategory}, radar=${liveLookup.radarSignal?.verdict}, offers=${liveLookup.allOffers.length})`
    );

    const dealsMod = await import('../../web/src/server/rate/deals.js');
    const {
      getCrossPlatformDealRadar,
      computeCrossPlatformDealRadarFromData,
      computeProductRadarSignal,
    } = (
      'getCrossPlatformDealRadar' in dealsMod
        ? dealsMod
        : (dealsMod as unknown as { default: typeof dealsMod }).default
    ) as typeof dealsMod;

    const radar = await getCrossPlatformDealRadar({ limit: 8 });
    assert.ok(radar.totalClustersAnalyzed >= 0);
    assert.ok(radar.totalOffersAnalyzed >= 0);
    assert.ok(Array.isArray(radar.genuineDeals));
    assert.ok(Array.isArray(radar.fakeSaleTraps));
    assert.ok(Array.isArray(radar.priceSpreadLeaders));

    if (sampleMaster) {
      const fixtureOffers = [
        {
          id: 'offer-low',
          platform: 'shopee',
          external_id: 'sp-1',
          merchant_id: 'm-1',
          merchant_name: 'Apple Flagship Store',
          is_official_mall: true,
          merchant_risk_score: 5,
          merchant: {
            id: 'm-1',
            name: 'Apple Flagship Store',
            platform: 'shopee',
            is_official_mall: true,
            risk_score: 5,
            rating: 4.9,
          },
          title: sampleMaster.name,
          url: 'https://shopee.vn/product/1/1',
          image_url: sampleMaster.image_url || null,
          price_current: 24990000,
          price_original: 29990000,
          discount_pct: 17,
          in_stock: true,
          historical_low_price: 24990000,
          updated_at: new Date().toISOString(),
        },
        {
          id: 'offer-mid',
          platform: 'lazada',
          external_id: 'lz-1',
          merchant_id: 'm-2',
          merchant_name: 'Lazada Official Mall',
          is_official_mall: true,
          merchant_risk_score: 8,
          merchant: {
            id: 'm-2',
            name: 'Lazada Official Mall',
            platform: 'lazada',
            is_official_mall: true,
            risk_score: 8,
            rating: 4.8,
          },
          title: sampleMaster.name,
          url: 'https://www.lazada.vn/products/p-i1.html',
          image_url: sampleMaster.image_url || null,
          price_current: 27990000,
          price_original: 29990000,
          discount_pct: 7,
          in_stock: true,
          historical_low_price: 26990000,
          updated_at: new Date().toISOString(),
        },
        {
          id: 'offer-trap',
          platform: 'tiki',
          external_id: 'tk-1',
          merchant_id: 'm-3',
          merchant_name: 'Trap Store',
          is_official_mall: false,
          merchant_risk_score: 45,
          merchant: {
            id: 'm-3',
            name: 'Trap Store',
            platform: 'tiki',
            is_official_mall: false,
            risk_score: 45,
            rating: 4.1,
          },
          title: sampleMaster.name,
          url: 'https://tiki.vn/product-p1.html',
          image_url: sampleMaster.image_url || null,
          price_current: 28990000,
          price_original: 36990000,
          discount_pct: 22,
          in_stock: true,
          historical_low_price: 27990000,
          updated_at: new Date().toISOString(),
        },
      ];
      const deterministicRadar = computeCrossPlatformDealRadarFromData(
        [{ master: sampleMaster, offers: fixtureOffers }],
        { limit: 8 }
      );
      assert.equal(deterministicRadar.totalClustersAnalyzed, 1);
      assert.equal(deterministicRadar.totalOffersAnalyzed, 3);
      assert.ok(deterministicRadar.genuineDeals.length >= 1);
      assert.ok(deterministicRadar.genuineDeals[0]!.savingsVsMedianVnd > 0);
      assert.ok(deterministicRadar.priceSpreadLeaders.length >= 1);
      assert.ok(deterministicRadar.priceSpreadLeaders[0]!.spreadVnd > 0);

      const perProductSignal = computeProductRadarSignal(
        sampleMaster,
        fixtureOffers
      );
      assert.equal(perProductSignal.verdict, 'genuine_deal');
      assert.ok(perProductSignal.spreadPct > 0);
    }
    console.log(
      `  ✅ [7/9] Cross-Platform Deal Radar & per-product computeProductRadarSignal verified (liveClusters=${radar.totalClustersAnalyzed}, liveOffers=${radar.totalOffersAnalyzed})`
    );

    const openApiMod = await import('../../web/src/server/rate/openapi.js');
    const { buildRateOpenApiSpec } = (
      'buildRateOpenApiSpec' in openApiMod
        ? openApiMod
        : (openApiMod as unknown as { default: typeof openApiMod }).default
    ) as typeof openApiMod;

    const openApiSpec = buildRateOpenApiSpec('https://rate.vn');
    assert.equal(openApiSpec.openapi, '3.1.0');
    assert.equal(openApiSpec.info.version, '1.7.0');
    assert.ok('/api/v1/rate/deals' in openApiSpec.paths);
    assert.ok('/api/v1/rate/extension/lookup' in openApiSpec.paths);
    assert.ok('/api/v1/rate/openapi' in openApiSpec.paths);
    assert.ok('ProductDealRadarSignal' in openApiSpec.components.schemas);
    console.log(
      `  ✅ [8/9] Public REST API v1 OpenAPI 3.1.0 Spec verified (${Object.keys(openApiSpec.paths).length} endpoints, ${Object.keys(openApiSpec.components.schemas).length} schemas)`
    );

    const rateServerMod = await import('../../web/src/server/rate/index.js');
    const { getMerchantsList, getMerchantProfileById } = (
      'getMerchantsList' in rateServerMod
        ? rateServerMod
        : (rateServerMod as unknown as { default: typeof rateServerMod })
            .default
    ) as typeof rateServerMod;

    const merchantsList = await getMerchantsList({
      sort: 'trust_desc',
      limit: 20,
    });
    assert.ok(Array.isArray(merchantsList));
    if (merchantsList.length > 0) {
      assert.ok(merchantsList[0]!.trust_score >= 0);
      const firstMerchantProfile = await getMerchantProfileById(
        merchantsList[0]!.id
      );
      assert.ok(firstMerchantProfile);
      assert.equal(firstMerchantProfile.id, merchantsList[0]!.id);
      assert.ok(Array.isArray(firstMerchantProfile.listings));
    }
    console.log(
      `  ✅ [9/9] Live Merchant Risk & Trust Directory verified (${merchantsList.length} merchants audited)`
    );
  }

  // OpenAPI 3.1 contract verification (#359)
  const openApiMod = await import('../../web/src/server/rate/openapi.js');
  const { buildRateOpenApiSpec } = (
    'buildRateOpenApiSpec' in openApiMod
      ? openApiMod
      : (openApiMod as unknown as { default: typeof openApiMod }).default
  ) as typeof openApiMod;
  const openApiSpec = buildRateOpenApiSpec('https://rate.vn');
  const productParamNames = (
    openApiSpec.paths['/api/v1/rate/products']?.get?.parameters ?? []
  ).map((p) => p.name);
  for (const expectedParam of [
    'minRefreshHz',
    'has5g',
    'minBatteryMah',
    'minFastChargeW',
    'hasNfc',
  ]) {
    assert.ok(
      productParamNames.includes(expectedParam),
      `OpenAPI /api/v1/rate/products must document ${expectedParam}`
    );
  }
  const versusParamNames = (
    openApiSpec.paths['/api/v1/rate/versus']?.get?.parameters ?? []
  ).map((p) => p.name);
  for (const expectedParam of [
    'w_screen',
    'w_performance',
    'w_camera',
    'w_battery',
    'w_value',
  ]) {
    assert.ok(
      versusParamNames.includes(expectedParam),
      `OpenAPI /api/v1/rate/versus must document ${expectedParam}`
    );
  }
  const reviewParamNames = (
    openApiSpec.paths['/api/v1/rate/reviews']?.get?.parameters ?? []
  ).map((p) => p.name);
  assert.ok(reviewParamNames.includes('masterProductId'));
  assert.ok(reviewParamNames.includes('limit'));
  const ingestProps = (
    openApiSpec.components.schemas.ExtensionQuarantineIngestPayload as {
      properties: Record<string, { maximum?: number }>;
    }
  ).properties;
  assert.equal(ingestProps.price?.maximum, 500_000_000);
  assert.equal(ingestProps.originalPrice?.maximum, 500_000_000);
  console.log(
    '  ✅ [OpenAPI 3.1] Spec parameter and schema bounds verified (#359)'
  );

  // Verify 10-platform URL parsing, Phong Vu SKU stripping, decimal VND parsing, and crowd ingest URL guard (#365)
  assert.deepEqual(
    parseEcommerceUrlOrQuery('https://shopee.vn/opaanlp/88201679/25678901234'),
    {
      isUrl: true,
      platform: 'shopee',
      platformShopId: '88201679',
      platformItemId: '25678901234',
      internalSlug: null,
    },
    'parseEcommerceUrlOrQuery must support Shopee /opaanlp/<shopId>/<itemId> share URLs'
  );
  assert.deepEqual(
    parseEcommerceUrlOrQuery(
      'https://www.tiktok.com/@appleflagship/video/7421234567890123456'
    ),
    {
      isUrl: true,
      platform: 'tiktok',
      platformShopId: null,
      platformItemId: null,
      internalSlug: null,
    },
    'parseEcommerceUrlOrQuery must not treat non-commerce TikTok /video/<id> URLs as product listings'
  );
  assert.equal(
    parseEcommerceUrlOrQuery('https://www.thegioididong.com/dtdd')
      .platformItemId,
    null,
    'parseEcommerceUrlOrQuery must reject 1-segment TGDD category index URLs'
  );
  assert.equal(
    parseEcommerceUrlOrQuery('https://fptshop.com.vn/dien-thoai')
      .platformItemId,
    null,
    'parseEcommerceUrlOrQuery must reject 1-segment FPT Shop category index URLs'
  );
  assert.equal(
    parseEcommerceUrlOrQuery(
      'https://cellphones.com.vn/sforum/danh-gia-iphone-16e'
    ).platformItemId,
    null,
    'parseEcommerceUrlOrQuery must reject CellphoneS sforum blog URLs'
  );
  assert.equal(
    parseEcommerceUrlOrQuery(
      'https://didongviet.vn/dchannel/tren-tay-iphone-16e.html'
    ).platformItemId,
    null,
    'parseEcommerceUrlOrQuery must reject Di Dong Viet dchannel blog URLs'
  );

  assert.equal(
    extractKeywordFromProductUrl(
      'https://phongvu.vn/apple-iphone-16e-128gb--s2502001'
    ),
    'apple iphone 16e 128gb',
    'extractKeywordFromProductUrl must strip Phong Vu --s<sku> suffix'
  );
  assert.equal(
    extractKeywordFromProductUrl(
      'https://shopee.vn/opaanlp/88201679/25678901234'
    ),
    '',
    'extractKeywordFromProductUrl must return empty string for numeric Shopee /opaanlp/ share URLs'
  );
  assert.equal(
    extractKeywordFromProductUrl(
      'https://cellphones.com.vn/catalogsearch/result?q=iphone'
    ),
    '',
    'extractKeywordFromProductUrl must return empty string for non-product search paths'
  );

  assert.equal(
    detectEcommercePlatform('https://www.dienmayxanh.com/dtdd/iphone-16e'),
    'dienmayxanh',
    'detectEcommercePlatform must map dienmayxanh.com to dienmayxanh'
  );
  assert.deepEqual(
    extractIdsFromUrl(
      'shopee',
      'https://shopee.vn/opaanlp/88201679/25678901234'
    ),
    {
      externalShopId: '88201679',
      externalItemId: '25678901234',
    }
  );
  assert.deepEqual(
    extractIdsFromUrl(
      'tiktok',
      'https://www.tiktok.com/@appleflagship/video/7421234567890123456'
    ),
    {
      externalItemId: null,
      externalShopId: null,
    }
  );
  assert.deepEqual(
    extractIdsFromUrl(
      'cellphones',
      'https://cellphones.com.vn/sforum/danh-gia-iphone-16e'
    ),
    {
      externalItemId: null,
      externalShopId: null,
    }
  );
  assert.equal(
    parseVndPriceText('28990000.00'),
    28990000,
    'parseVndPriceText must strip decimal .00 instead of concatenating fractional digits'
  );
  assert.equal(
    parseVndPriceText('28,990,000.00 ₫'),
    28990000,
    'parseVndPriceText must parse thousand-separated decimal VND strings'
  );

  const nonProductUrlIngest = await ingestExtensionCrowdSignal({
    platform: 'shopee',
    externalItemId: '29512841920',
    url: 'https://shopee.vn/search?keyword=iphone',
    title: 'Điện thoại iPhone 16 Pro Max 256GB',
    price: 28990000,
    userConsentOptIn: true,
  });
  assert.equal(nonProductUrlIngest.accepted, false);
  assert.equal(
    nonProductUrlIngest.jobState,
    'rejected_invalid_url',
    'ingestExtensionCrowdSignal must reject search/category URLs that lack a product item ID'
  );

  let capturedIngestPayload: Record<string, unknown> | null = null;
  const invertedOriginalIngest = await ingestExtensionCrowdSignal({
    platform: 'shopee',
    externalItemId: '29512841920',
    externalShopId: '88201679',
    url: 'https://shopee.vn/product/88201679/29512841920',
    title: 'Điện thoại iPhone 16 Pro Max 256GB',
    price: 28990000,
    originalPrice: 19990000,
    userConsentOptIn: true,
    rateClient: {
      rpc: async (_fn, args) => {
        capturedIngestPayload = args.p_payload as Record<string, unknown>;
        return { data: { state: 'enqueued', job_id: 'job-365' }, error: null };
      },
    },
  });
  assert.equal(invertedOriginalIngest.accepted, true);
  assert.equal(
    capturedIngestPayload?.['observed_original_price'],
    null,
    'ingestExtensionCrowdSignal must normalize inverted originalPrice (< price) to null'
  );
  console.log(
    '  ✅ [URL & Extension Hardening] Shopee /opaanlp/, TikTok video exclusion, retail path filtering, Phong Vu SKU stripping & crowd ingest URL guard verified (#365)'
  );

  // Verify merchant review_risk extraction, price history Infinity guard, and Deal Radar bounds (#371)
  assert.equal(MAX_VALID_VND_PRICE, 1_000_000_000);
  assert.equal(normalizeOfferOriginalPrice(28_990_000, 32_990_000), 32_990_000);
  assert.equal(
    normalizeOfferOriginalPrice(28_990_000, 19_990_000),
    null,
    'normalizeOfferOriginalPrice must reject inverted original price < priceCurrent'
  );
  assert.equal(
    normalizeOfferOriginalPrice(28_990_000, 9_000_000_000),
    null,
    'normalizeOfferOriginalPrice must reject astronomical original price > 1B VND'
  );

  const mappedFallbackOffer = mapOfferRowToMerchantOffer({
    id: 'off-371',
    platform: 'shopee',
    title: 'iPhone 16 Pro Max 256GB',
    price_current: 28_990_000,
    price_original: 9_000_000_000,
    stock: 5,
    rating_star: 4.9,
    rating_count: 42,
    url: 'https://shopee.vn/product/88201679/29512841920',
    merchants: {
      id: 'm-371',
      name: 'Seeding Trap Shop',
      platform: 'shopee',
      is_official: false,
      rating_star: 4.2,
      follower_count: 120,
      location: 'HN',
      risk_score: 12,
      metadata: {
        dosafe_risk_score: 15,
        review_risk_score: 68,
        combined_risk_score: 48,
        seeding_spam_ratio_pct: 55,
      },
    },
  });
  assert.equal(mappedFallbackOffer.price_original, null);
  // Strict DOSafe provenance gate (#4817): without threat_source, neither
  // merchants.risk_score nor metadata.dosafe_risk_score becomes DOSafe risk.
  assert.equal(mappedFallbackOffer.merchant.dosafe_risk_score, null);
  assert.equal(mappedFallbackOffer.merchant.review_risk_score, 68);
  assert.equal(mappedFallbackOffer.merchant.risk_score, 68);
  assert.ok(mappedFallbackOffer.merchant.review_risk_breakdown !== null);

  const mappedVerifiedFallbackOffer = mapOfferRowToMerchantOffer({
    id: 'off-371-verified',
    platform: 'shopee',
    title: 'iPhone 16 Pro Max 256GB',
    price_current: 28_990_000,
    price_original: 32_990_000,
    stock: 5,
    rating_star: 4.9,
    rating_count: 42,
    url: 'https://shopee.vn/product/88201679/29512841920',
    merchants: {
      id: 'm-371-verified',
      name: 'Verified Threat Shop',
      platform: 'shopee',
      is_official: false,
      rating_star: 4.2,
      follower_count: 120,
      location: 'HN',
      threat_source: 'dosafe_registry',
      dosafe_risk_score: 15,
      review_risk_score: 68,
      metadata: {
        pricing_risk_score: 32,
        reason_codes: ['ELEVATED_FAKE_SALE_RATIO'],
        fake_sale_ratio_pct: 53.3,
      },
    },
  });
  assert.equal(mappedVerifiedFallbackOffer.merchant.dosafe_risk_score, 15);
  assert.equal(mappedVerifiedFallbackOffer.merchant.pricing_risk_score, 32);
  assert.equal(mappedVerifiedFallbackOffer.merchant.review_risk_score, 68);
  assert.equal(mappedVerifiedFallbackOffer.merchant.risk_score, 68);

  const mappedTrustViewOffer = mapTrustViewRowToMerchantOffer({
    id: 'off-tv-371',
    merchant_id: 'm-tv-371',
    platform: 'lazada',
    title: 'Galaxy S25 Ultra',
    price_current: 26_990_000,
    price_original: 15_000_000,
    stock: 3,
    rating_star: 4.8,
    rating_count: 19,
    url: 'https://www.lazada.vn/products/p-i123.html',
    merchant_name: 'Lazada Store',
    merchant_is_official: true,
    threat_risk_score: 8,
    dosafe_risk_score: 8,
    review_risk_score: 10,
  });
  assert.equal(
    mappedTrustViewOffer.price_original,
    null,
    'mapTrustViewRowToMerchantOffer must normalize inverted price_original to null'
  );

  const origFetch371 = globalThis.fetch;
  const origSupabaseUrl371 = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const origSupabaseAnon371 = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  try {
    if (!process.env.NEXT_PUBLIC_SUPABASE_URL) {
      process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://placeholder.supabase.co';
    }
    if (!process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'placeholder-anon-key';
    }
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify([
          {
            id: 1,
            product_id: 'off-valid-371',
            price: 9_000_000_000,
            price_original: 10_000_000_000,
            recorded_at: '2026-10-18T10:00:00Z',
            source: 'crawler',
          },
          {
            id: 2,
            product_id: 'off-valid-371',
            price: 27_990_000,
            price_original: 9_000_000_000,
            recorded_at: '2026-10-18T11:00:00Z',
            source: 'crawler',
          },
        ]),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }
      )) as typeof fetch;

    const zeroPriceSummary = await getMasterProductPriceHistory('master-371', [
      {
        ...mappedFallbackOffer,
        id: 'off-zero-371',
        price_current: 0,
        price_original: null,
      },
      {
        ...mappedFallbackOffer,
        id: 'off-runaway-371',
        price_current: 5_000_000_000,
        price_original: null,
      },
    ]);
    assert.equal(zeroPriceSummary.points.length, 0);
    assert.deepEqual(zeroPriceSummary.byOffer, {});
    assert.equal(zeroPriceSummary.currentMinPrice, null);
    assert.equal(zeroPriceSummary.lowestEverPrice, null);

    const boundedPriceSummary = await getMasterProductPriceHistory(
      'master-371',
      [
        {
          ...mappedFallbackOffer,
          id: 'off-valid-371',
          price_current: 28_990_000,
          price_original: null,
        },
      ]
    );
    assert.equal(
      boundedPriceSummary.points.length,
      1,
      'getMasterProductPriceHistory must drop >1B VND price_history points'
    );
    assert.equal(boundedPriceSummary.points[0]?.price, 27_990_000);
    assert.equal(
      boundedPriceSummary.points[0]?.price_original,
      null,
      'getMasterProductPriceHistory must normalize >1B VND price_original on history rows to null'
    );
    assert.equal(
      boundedPriceSummary.byOffer['off-valid-371']?.historical_max_price,
      28_990_000
    );
  } finally {
    globalThis.fetch = origFetch371;
    if (origSupabaseUrl371 === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_URL = origSupabaseUrl371;
    }
    if (origSupabaseAnon371 === undefined) {
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    } else {
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = origSupabaseAnon371;
    }
  }

  const dealsMod371 = await import('../../web/src/server/rate/deals.js');
  const { computeCrossPlatformDealRadarFromData: runDealRadar371 } = (
    'computeCrossPlatformDealRadarFromData' in dealsMod371
      ? dealsMod371
      : (dealsMod371 as unknown as { default: typeof dealsMod371 }).default
  ) as typeof dealsMod371;

  const radar371 = runDealRadar371([
    {
      master: {
        id: 'mp-371',
        slug: 'apple-iphone-16-pro-max-256gb',
        name: 'iPhone 16 Pro Max 256GB',
        brand: 'Apple',
        model: 'iPhone 16 Pro Max',
        model_key: 'apple_iphone_16_pro_max_256gb',
        category_id: null,
        ram_gb: 8,
        storage_gb: 256,
        screen_size_inch: 6.9,
        battery_mah: 4685,
        has_5g: true,
        min_price: 26_990_000,
        max_price: 29_990_000,
        average_rating: 4.9,
        user_rating_weighted: 4.9,
        expert_rating: 9.4,
        total_reviews: 50,
        merchant_count: 3,
        thumbnail: null,
        images: [],
        key_specs: null,
        specifications: null,
        metadata: { category_slug: 'smartphones' },
      },
      offers: [
        {
          id: 'o-seeding-cheap',
          platform: 'shopee',
          title: 'iPhone 16 Pro Max',
          price_current: 25_990_000,
          price_original: 29_990_000,
          stock: 5,
          rating_star: 4.9,
          rating_count: 100,
          url: 'https://shopee.vn/product/1/1',
          merchant: {
            id: 'm-seeding',
            name: 'High Review Risk Shop',
            platform: 'shopee',
            is_official: false,
            rating_star: 4.5,
            follower_count: 500,
            location: 'HN',
            risk_score: 10,
            dosafe_risk_score: 10,
            review_risk_score: 65,
            review_risk_breakdown: null,
          },
        },
        {
          id: 'o-clean-deal',
          platform: 'lazada',
          title: 'iPhone 16 Pro Max',
          price_current: 26_990_000,
          price_original: 9_000_000_000,
          stock: 5,
          rating_star: 4.9,
          rating_count: 80,
          url: 'https://www.lazada.vn/products/p-i2.html',
          merchant: {
            id: 'm-clean',
            name: 'Clean Official Mall',
            platform: 'lazada',
            is_official: true,
            rating_star: 4.9,
            follower_count: 10000,
            location: 'HCM',
            risk_score: 8,
            dosafe_risk_score: 8,
            review_risk_score: 12,
            review_risk_breakdown: null,
          },
        },
        {
          id: 'o-mid',
          platform: 'tiki',
          title: 'iPhone 16 Pro Max',
          price_current: 28_990_000,
          price_original: 29_990_000,
          stock: 5,
          rating_star: 4.9,
          rating_count: 60,
          url: 'https://tiki.vn/p3.html',
          merchant: {
            id: 'm-mid',
            name: 'Tiki Trading',
            platform: 'tiki',
            is_official: true,
            rating_star: 4.9,
            follower_count: 50000,
            location: 'HCM',
            risk_score: 5,
            dosafe_risk_score: 5,
            review_risk_score: 5,
            review_risk_breakdown: null,
          },
        },
        {
          id: 'o-high',
          platform: 'fptshop',
          title: 'iPhone 16 Pro Max',
          price_current: 29_990_000,
          price_original: 31_990_000,
          stock: 5,
          rating_star: 4.9,
          rating_count: 40,
          url: 'https://fptshop.com.vn/dien-thoai/iphone-16-pro-max',
          merchant: {
            id: 'm-fpt',
            name: 'FPT Shop',
            platform: 'fptshop',
            is_official: true,
            rating_star: 4.9,
            follower_count: 40000,
            location: 'HCM',
            risk_score: 5,
            dosafe_risk_score: 5,
            review_risk_score: 5,
            review_risk_breakdown: null,
          },
        },
        {
          id: 'o-runaway',
          platform: 'cellphones',
          title: 'Corrupted 5B Offer',
          price_current: 5_000_000_000,
          price_original: 6_000_000_000,
          stock: 1,
          rating_star: 5,
          rating_count: 1,
          url: 'https://cellphones.com.vn/iphone-16-pro-max.html',
          merchant: {
            id: 'm-cps',
            name: 'CellphoneS',
            platform: 'cellphones',
            is_official: true,
            rating_star: 4.9,
            follower_count: 10000,
            location: 'HCM',
            risk_score: 5,
            dosafe_risk_score: 5,
            review_risk_score: 5,
            review_risk_breakdown: null,
          },
        },
      ],
    },
  ]);
  assert.equal(
    radar371.totalOffersAnalyzed,
    4,
    'computeCrossPlatformDealRadarFromData must exclude >1B VND corrupted offers'
  );
  assert.equal(
    radar371.genuineDeals[0]?.merchantId,
    'm-clean',
    'computeCrossPlatformDealRadarFromData must skip merchants with review_risk_score > 30 even if base risk_score <= 30'
  );
  assert.equal(
    radar371.genuineDeals[0]?.priceOriginal,
    null,
    'computeCrossPlatformDealRadarFromData must normalize >1B VND price_original to null'
  );
  assert.equal(radar371.genuineDeals[0]?.claimedDiscountPct, 0);
  assert.equal(radar371.genuineDeals[0]?.merchantRiskScore, 12);
  console.log(
    '  ✅ [Merchant Dual-Risk & Deal Radar Bounds] Metadata review_risk extraction, price_history Infinity guard, and 1B VND Deal Radar bounds verified (#371)'
  );

  // 26. Extension Signal Sanitization & Runtime ID Sender Guard (#382)
  const { sanitizeExtensionProductSignal, MAX_VALID_EXTENSION_VND_PRICE } =
    await import('./security-guards.js');
  assert.equal(MAX_VALID_EXTENSION_VND_PRICE, 1_000_000_000);

  const glitchedSignal = sanitizeExtensionProductSignal({
    platform: 'shopee',
    canonicalUrl: 'https://shopee.vn/product/123/456',
    externalItemId: '456',
    externalShopId: '123',
    title: '  Apple iPhone 16 Pro Max 256GB  ',
    selectedVariant: '   ',
    price: 2_899_000_000_000, // > 1B VND unscaled glitch
    originalPrice: 30_000_000,
    ratingStar: 6.2, // > 5 out of bounds
    ratingCount: -5, // negative out of bounds
  });
  assert.equal(glitchedSignal.title, 'Apple iPhone 16 Pro Max 256GB');
  assert.equal(glitchedSignal.selectedVariant, null);
  assert.equal(
    glitchedSignal.price,
    null,
    'sanitizeExtensionProductSignal must drop price > MAX_VALID_EXTENSION_VND_PRICE so lookup does not 400'
  );
  assert.equal(glitchedSignal.originalPrice, 30_000_000);
  assert.equal(
    glitchedSignal.ratingStar,
    null,
    'ratingStar > 5 must be dropped'
  );
  assert.equal(
    glitchedSignal.ratingCount,
    null,
    'negative ratingCount must be dropped'
  );

  const invertedSignal = sanitizeExtensionProductSignal({
    platform: 'tiki',
    canonicalUrl: 'https://tiki.vn/iphone-p123.html',
    externalItemId: '123',
    externalShopId: null,
    title: 'iPhone 16 Pro Max',
    selectedVariant: 'Titan Tự Nhiên',
    price: 28_990_000,
    originalPrice: 20_000_000, // < price
    ratingStar: 4.888,
    ratingCount: 42,
  });
  assert.equal(invertedSignal.price, 28_990_000);
  assert.equal(
    invertedSignal.originalPrice,
    null,
    'sanitizeExtensionProductSignal must drop inverted originalPrice < price'
  );
  assert.equal(invertedSignal.ratingStar, 4.89);
  assert.equal(invertedSignal.ratingCount, 42);

  assert.equal(
    isPrivilegedExtensionSender(
      { id: 'ext-other', url: 'chrome-extension://ext-other/sidepanel.html' },
      'ext-rate-own'
    ),
    false,
    'isPrivilegedExtensionSender must reject messages from a foreign extension runtime ID'
  );
  assert.equal(
    isPrivilegedExtensionSender(
      {
        id: 'ext-rate-own',
        url: 'chrome-extension://ext-rate-own/sidepanel.html',
      },
      'ext-rate-own'
    ),
    true,
    'isPrivilegedExtensionSender must accept messages matching the own extension runtime ID'
  );

  const {
    formatSafeExtensionPrice,
    formatSafeExtensionVnd,
    sanitizeVerdictClassSuffix,
    filterValidSparklinePrices,
    resolveSafeApiRelativeUrl,
    formatSafeNumber,
  } = await import('./security-guards.js');

  assert.equal(
    formatSafeExtensionVnd(28_990_000),
    `${(28_990_000).toLocaleString('vi-VN')} ₫`
  );
  assert.equal(
    formatSafeExtensionVnd(28_990_000, 'N/A', 'en'),
    '28,990,000 ₫',
    'en popup prices use standard English grouping (DOS/Rate#2441)'
  );
  assert.equal(
    formatSafeExtensionPrice(2_690_000, { locale: 'en-US' }),
    '2,690,000 ₫'
  );
  assert.equal(
    formatSafeExtensionVnd(Number.POSITIVE_INFINITY),
    'Chưa có',
    'formatSafeExtensionVnd must reject Infinity'
  );
  assert.equal(
    formatSafeExtensionVnd(0, 'Đang cập nhật'),
    'Đang cập nhật',
    'formatSafeExtensionVnd must support custom fallbackText'
  );
  assert.equal(
    formatSafeExtensionVnd(2_000_000_000),
    'Chưa có',
    'formatSafeExtensionVnd must reject prices > MAX_VALID_EXTENSION_VND_PRICE'
  );
  assert.equal(formatSafeExtensionVnd(0), 'Chưa có');

  assert.equal(
    resolveSafeApiRelativeUrl(
      'https://rate.vn',
      '/smartphones/iphone-16-pro-max',
      '/leaderboard'
    ),
    'https://rate.vn/smartphones/iphone-16-pro-max'
  );
  assert.equal(
    resolveSafeApiRelativeUrl(
      'https://rate.vn',
      '.evil.com/phish',
      '/leaderboard'
    ),
    'https://rate.vn/leaderboard',
    'resolveSafeApiRelativeUrl must prevent origin confusion (.evil.com/phish)'
  );
  assert.equal(
    resolveSafeApiRelativeUrl(
      'https://rate.vn',
      '//evil.com/phish',
      '/leaderboard'
    ),
    'https://rate.vn/leaderboard',
    'resolveSafeApiRelativeUrl must reject protocol-relative //evil.com URLs'
  );
  assert.equal(
    resolveSafeApiRelativeUrl(
      'https://rate.vn',
      'https://evil.com/phish',
      '/leaderboard'
    ),
    'https://rate.vn/leaderboard',
    'resolveSafeApiRelativeUrl must reject cross-origin absolute URLs'
  );
  assert.equal(
    resolveSafeApiRelativeUrl(
      'https://rate.vn',
      'https://rate.vn/laptops/macbook-air-m4',
      '/leaderboard'
    ),
    'https://rate.vn/laptops/macbook-air-m4',
    'resolveSafeApiRelativeUrl must allow same-origin absolute URLs'
  );

  assert.equal(
    formatSafeNumber(9.156, { decimals: 1, min: 0, max: 10 }),
    '9.2'
  );
  assert.equal(
    formatSafeNumber('<img src=x onerror=alert(1)>', {
      decimals: 1,
      fallback: '0.0',
    }),
    '0.0',
    'formatSafeNumber must reject non-numeric strings and return fallback'
  );
  assert.equal(
    formatSafeNumber(150, { decimals: 0, min: 0, max: 100 }),
    '100',
    'formatSafeNumber must clamp values to [min, max]'
  );

  assert.equal(sanitizeVerdictClassSuffix('genuine_deal'), 'genuine_deal');
  assert.equal(
    sanitizeVerdictClassSuffix('fair_market_price'),
    'fair_market_price'
  );
  assert.equal(sanitizeVerdictClassSuffix('above_market'), 'above_market');
  assert.equal(
    sanitizeVerdictClassSuffix('inflated_fake_sale'),
    'inflated_fake_sale'
  );
  assert.equal(
    sanitizeVerdictClassSuffix('insufficient_data'),
    'insufficient_data'
  );
  assert.equal(sanitizeVerdictClassSuffix('accessory_skip'), 'accessory_skip');
  assert.equal(
    sanitizeVerdictClassSuffix('evil" onclick="alert(1)'),
    'insufficient_data',
    'sanitizeVerdictClassSuffix must reject non-allowlisted class suffixes and fall back to insufficient_data'
  );

  assert.deepEqual(
    filterValidSparklinePrices([
      { price: 25_000_000 },
      { price: 0 },
      { price: Number.POSITIVE_INFINITY },
      { price: 1_500_000_000 },
      { price: 24_500_000 },
    ]),
    [25_000_000, 24_500_000]
  );

  // Issue #499: Range price parsing across en-dash, em-dash, tilde, and numeric inputs
  assert.equal(parseVndPriceText('28.990.000₫ \u2013 34.990.000₫'), 28_990_000);
  assert.equal(parseVndPriceText('28.990.000₫ \u2014 34.990.000₫'), 28_990_000);
  assert.equal(parseVndPriceText('28.990.000₫ ~ 34.990.000₫'), 28_990_000);
  assert.equal(parseVndPriceText(28_990_000.4), 28_990_000);
  assert.equal(parseVndPriceText(900_000_000), null);

  // Issue #499: JSON-LD @graph flattening, array/URI @type, formatted offer prices, and bestRating scaling
  const graphJsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'WebPage', name: 'CellphoneS' },
      {
        '@type': ['https://schema.org/Product', 'IndividualProduct'],
        name: 'iPhone 16 Pro Max 256GB - CellphoneS.com.vn',
        offers: {
          '@type': 'AggregateOffer',
          lowPrice: '28.990.000 VND',
          highPrice: '34.990.000 VND',
        },
        aggregateRating: {
          ratingValue: '9,6',
          bestRating: '10',
          reviewCount: '1.240',
        },
      },
    ],
  };
  const flattenedLd = flattenJsonLdEntities(graphJsonLd);
  const productLd = flattenedLd.find(isJsonLdProductEntity);
  assert.ok(productLd, 'Must find Product inside @graph with URI/array @type');
  assert.equal(
    cleanExtractedProductTitle(String(productLd.name)),
    'iPhone 16 Pro Max 256GB'
  );
  assert.deepEqual(extractPriceFromJsonLdOffers(productLd.offers), {
    price: 28_990_000,
    originalPrice: 34_990_000,
  });
  assert.deepEqual(extractRatingFromJsonLd(productLd.aggregateRating), {
    ratingStar: 4.8,
    ratingCount: 1240,
  });

  // Mock Document test for extractProductSignalFromDom with @graph JSON-LD
  const mockDoc = {
    title: 'iPhone 16 Pro Max 256GB - Hoàng Hà Mobile',
    querySelectorAll(sel: string) {
      if (sel === 'script[type="application/ld+json"]') {
        return [{ textContent: JSON.stringify(graphJsonLd) }];
      }
      if (sel === '.box-linked .item.active') {
        return [{ textContent: ' 256GB ' }];
      }
      return [];
    },
    querySelector() {
      return null;
    },
  } as unknown as Document;
  const extractedDomSignal = extractProductSignalFromDom(
    mockDoc,
    'https://cellphones.com.vn/iphone-16-pro-max.html?utm_source=test'
  );
  assert.ok(extractedDomSignal);
  assert.equal(extractedDomSignal.platform, 'cellphones');
  assert.equal(extractedDomSignal.title, 'iPhone 16 Pro Max 256GB');
  assert.equal(extractedDomSignal.price, 28_990_000);
  assert.equal(extractedDomSignal.originalPrice, 34_990_000);
  assert.equal(extractedDomSignal.ratingStar, 4.8);
  assert.equal(extractedDomSignal.ratingCount, 1240);
  assert.equal(extractedDomSignal.selectedVariant, '256GB');

  // Issue #499: 10-point rating scaling & freshest session signal selection
  assert.equal(normalizeFiveStarRating(4.8), 4.8);
  assert.equal(normalizeFiveStarRating(9.2), 4.6);
  assert.equal(normalizeFiveStarRating(92), 4.6);
  assert.equal(normalizeFiveStarRating('4,8'), 4.8);
  assert.equal(normalizeFiveStarRating(0), null);
  assert.equal(normalizeFiveStarRating(150), null);

  const olderTabSignal = {
    ...extractedDomSignal,
    title: 'Active Tab A Product',
  };
  const newerBackgroundTabSignal = {
    ...extractedDomSignal,
    title: 'Background Tab B Product',
  };
  const newerQuickQuerySignal = {
    ...extractedDomSignal,
    title: 'Quick Query Product',
  };
  assert.equal(
    selectFreshestSessionSignal(
      { signal: olderTabSignal, updatedAt: 1000, source: 'page' },
      { signal: newerBackgroundTabSignal, updatedAt: 2000, source: 'page' }
    )?.title,
    'Active Tab A Product',
    'selectFreshestSessionSignal must NOT let a newer page detection in tab_latest override the active tab signal (#531)'
  );
  assert.equal(
    selectFreshestSessionSignal(
      { signal: olderTabSignal, updatedAt: 1000, source: 'page' },
      { signal: newerQuickQuerySignal, updatedAt: 2000, source: 'quick_query' }
    )?.title,
    'Quick Query Product',
    'selectFreshestSessionSignal must prefer tab_latest when a Quick Query (source=quick_query) was run more recently than the active tab signal (#499, #531)'
  );
  assert.equal(
    selectFreshestSessionSignal(
      { signal: olderTabSignal, updatedAt: 3000, source: 'page' },
      { signal: newerQuickQuerySignal, updatedAt: 2000, source: 'quick_query' }
    )?.title,
    'Active Tab A Product',
    'selectFreshestSessionSignal must prefer the active tab signal once a newer page signal arrives after a Quick Query (#531)'
  );
  assert.equal(
    cleanExtractedProductTitle('iPhone 15 Pro Max | 256GB | Chính hãng VN/A'),
    'iPhone 15 Pro Max 256GB',
    'cleanExtractedProductTitle must preserve storage capacity segments after | while dropping promo suffixes (#531)'
  );
  assert.equal(
    cleanExtractedProductTitle(
      'Samsung Galaxy S24 Ultra | 12GB/512GB | Giá tốt | CellphoneS.com.vn'
    ),
    'Samsung Galaxy S24 Ultra 12GB/512GB',
    'cleanExtractedProductTitle must preserve RAM/ROM pipe segments while stripping platform suffixes (#531)'
  );

  console.log(
    '  ✅ [Extension Signal & Sender Guards] sanitizeExtensionProductSignal, formatSafeExtensionVnd, resolveSafeApiRelativeUrl, formatSafeNumber, sanitizeVerdictClassSuffix & #499/#531 JSON-LD/Rating/Session guards passed (#382, #393, #401, #499, #531)'
  );

  // Verify DOS/Rate#497: isSafeRevalidationPath, resolveRevalidationTargets merchant PRICE_HISTORY cascade, and evaluateExtensionPriceVerdict MAX_VALID_VND_PRICE bounds
  const {
    RATE_CACHE_TAGS: CACHE_TAGS_497,
    isSafeRevalidationPath,
    resolveRevalidationTargets: resolveTargets497,
  } = await import('../../web/src/server/rate/cache-tags');

  assert.equal(isSafeRevalidationPath('/smartphones'), true);
  assert.equal(
    isSafeRevalidationPath('//evil.com/phish'),
    false,
    'isSafeRevalidationPath must reject protocol-relative // paths'
  );
  assert.equal(
    isSafeRevalidationPath('/smartphones\\evil'),
    false,
    'isSafeRevalidationPath must reject backslash paths'
  );
  assert.equal(
    isSafeRevalidationPath('/smartphones\r\nSet-Cookie: evil=1'),
    false,
    'isSafeRevalidationPath must reject control characters'
  );

  const merchTargets497 = resolveTargets497({
    merchants: ['shopee-88201679'],
    paths: ['//evil.com', '/merchants', '/smartphones\\bad'],
  });
  assert.ok(
    merchTargets497.tags.includes(CACHE_TAGS_497.PRICE_HISTORY),
    'Merchant revalidation must cascade to rate:price-history (#497)'
  );
  assert.deepEqual(
    merchTargets497.paths,
    ['/merchants'],
    'resolveRevalidationTargets must filter out unsafe revalidation paths (#497)'
  );

  const verdict497 = evaluateExtensionPriceVerdict({
    isAccessory: false,
    accessoryReason: null,
    isAmbiguousVariant: false,
    observedPrice: 28_000_000,
    observedOriginalPrice: 9_000_000_000, // corrupted > 1B VND original price
    offers: [
      {
        id: 'off-valid-floor',
        platform: 'tiki',
        title: 'iPhone 16 Pro Max 256GB',
        price_current: 27_000_000,
        price_original: null,
        stock: 5,
        rating_star: 4.9,
        rating_count: 100,
        url: 'https://tiki.vn/p1.html',
        merchant: {
          id: 'm0',
          name: 'Shop 0',
          platform: 'tiki',
          is_official: true,
          rating_star: 4.9,
          follower_count: 1000,
          location: 'VN',
          risk_score: 5,
          dosafe_risk_score: 5,
          review_risk_score: 5,
          review_risk_breakdown: null,
        },
      },
      {
        id: 'off-valid-1',
        platform: 'shopee',
        title: 'iPhone 16 Pro Max 256GB',
        price_current: 28_000_000,
        price_original: null,
        stock: 5,
        rating_star: 4.9,
        rating_count: 100,
        url: 'https://shopee.vn/i.1.1',
        merchant: {
          id: 'm1',
          name: 'Shop 1',
          platform: 'shopee',
          is_official: true,
          rating_star: 4.9,
          follower_count: 1000,
          location: 'VN',
          risk_score: 5,
          dosafe_risk_score: 5,
          review_risk_score: 5,
          review_risk_breakdown: null,
        },
      },
      {
        id: 'off-valid-high',
        platform: 'cellphones',
        title: 'iPhone 16 Pro Max 256GB',
        price_current: 29_000_000,
        price_original: null,
        stock: 5,
        rating_star: 4.9,
        rating_count: 100,
        url: 'https://cellphones.com.vn/p1.html',
        merchant: {
          id: 'm3',
          name: 'Shop 3',
          platform: 'cellphones',
          is_official: true,
          rating_star: 4.9,
          follower_count: 1000,
          location: 'VN',
          risk_score: 5,
          dosafe_risk_score: 5,
          review_risk_score: 5,
          review_risk_breakdown: null,
        },
      },
      {
        id: 'off-corrupt-2',
        platform: 'lazada',
        title: 'Corrupted Offer',
        price_current: 5_000_000_000, // > 1B VND must be ignored
        price_original: null,
        stock: 1,
        rating_star: 4.5,
        rating_count: 10,
        url: 'https://lazada.vn/i2.html',
        merchant: {
          id: 'm2',
          name: 'Shop 2',
          platform: 'lazada',
          is_official: false,
          rating_star: 4.5,
          follower_count: 100,
          location: 'VN',
          risk_score: 20,
          dosafe_risk_score: 20,
          review_risk_score: 20,
          review_risk_breakdown: null,
        },
      },
    ],
    priceHistory: null,
  });
  assert.equal(
    verdict497.marketMaxPrice,
    29_000_000,
    'evaluateExtensionPriceVerdict must exclude corrupted > 1B VND offer prices from marketMaxPrice (#497)'
  );
  assert.equal(
    verdict497.observedOriginalPrice,
    null,
    'evaluateExtensionPriceVerdict must ignore observedOriginalPrice > 1B VND (#497)'
  );
  assert.equal(
    verdict497.verdict,
    'fair_market_price',
    'evaluateExtensionPriceVerdict must not trigger inflated_fake_sale from corrupted > 1B VND original price (#497)'
  );
  console.log(
    '  ✅ [Cache Tags & Verdict Bounds] isSafeRevalidationPath, merchant PRICE_HISTORY cascade & evaluateExtensionPriceVerdict bounds verified (#497)'
  );

  // --- DOS/Rate#580: RAM/ROM disambiguation, crowd ingest bounds, and JSON-LD decimal ratingCount ---
  {
    const laptopCommaTuple = extractStorageAndAmbiguity({
      title:
        'Laptop Asus Zenbook S 14 UX5406SA (Ultra 7 258V, 32GB, 1TB, 2.8K OLED)',
      selectedVariant: null,
    });
    assert.equal(laptopCommaTuple.storageGb, 1024);
    assert.equal(
      laptopCommaTuple.hasMultipleStorageInTitle,
      false,
      'Comma-separated (32GB, 1TB) tuple must resolve to 1024GB without false ambiguity (#580)'
    );

    const laptop64GbRam1Tb = extractStorageAndAmbiguity({
      title: 'MacBook Pro 16 M4 Max 64GB RAM 1TB SSD Chính hãng',
      selectedVariant: null,
    });
    assert.equal(laptop64GbRam1Tb.storageGb, 1024);
    assert.equal(
      laptop64GbRam1Tb.hasMultipleStorageInTitle,
      false,
      '64GB RAM 1TB SSD must strip 64GB RAM and resolve to single storageGb=1024 (#580)'
    );

    const laptop64GbSlash1Tb = extractStorageAndAmbiguity({
      title: 'MacBook Pro 16 M4 Max 64GB/1TB Chính hãng',
      selectedVariant: null,
    });
    assert.equal(laptop64GbSlash1Tb.storageGb, 1024);
    assert.equal(
      laptop64GbSlash1Tb.hasMultipleStorageInTitle,
      false,
      '64GB/1TB tuple must resolve to single storageGb=1024 (#580)'
    );

    const multiStoragePhone64And128 = extractStorageAndAmbiguity({
      title: 'Điện thoại iPhone 12 64GB/128GB Chính hãng VN/A',
      selectedVariant: null,
    });
    assert.equal(multiStoragePhone64And128.storageGb, null);
    assert.equal(
      multiStoragePhone64And128.hasMultipleStorageInTitle,
      true,
      '64GB/128GB phone title must remain multi-storage ambiguous (#580)'
    );

    // extractRatingFromJsonLd: decimal string reviewCount must not inflate 10x
    const decimalRatingCount = extractRatingFromJsonLd({
      ratingValue: '4.8',
      reviewCount: '120.0',
    });
    assert.equal(decimalRatingCount.ratingStar, 4.8);
    assert.equal(
      decimalRatingCount.ratingCount,
      120,
      'extractRatingFromJsonLd must parse "120.0" as 120 instead of 1200 (#580)'
    );

    const overMaxRatingCount = extractRatingFromJsonLd({
      ratingValue: 4.9,
      reviewCount: 500_000_000,
    });
    assert.equal(
      overMaxRatingCount.ratingCount,
      null,
      'extractRatingFromJsonLd must reject ratingCount > 100_000_000 (#580)'
    );

    // ingestExtensionCrowdSignal: price ceiling, URL-based earbuds floor, and payload clamping
    const overMaxPriceIngest = await ingestExtensionCrowdSignal({
      platform: 'shopee',
      externalItemId: '29512841920',
      externalShopId: '88201679',
      url: dirtyShopeeUrl,
      title: 'Điện thoại iPhone 16 Pro Max 256GB',
      price: 5_000_000_000,
      userConsentOptIn: true,
    });
    assert.equal(overMaxPriceIngest.accepted, false);
    assert.equal(overMaxPriceIngest.jobState, 'rejected_invalid_price');

    let capturedCrowdPayload: Record<string, unknown> | null = null;
    const earbudsUrlIngest = await ingestExtensionCrowdSignal({
      platform: 'cellphones',
      externalItemId: 'tai-nghe-sony-wf-c700n',
      url: 'https://cellphones.com.vn/tai-nghe-sony-wf-c700n.html',
      title: 'Sony WF-C700N Chính hãng', // Earbuds keyword in URL, price 650k (< 1.2M phone floor, >= 400k earbuds floor)
      price: 650_000,
      originalPrice: 5_000_000_000, // > MAX_VALID_VND_PRICE -> clamped to null
      ratingStar: 9.9, // > 5 -> clamped to null
      ratingCount: -5, // < 0 -> clamped to null
      userConsentOptIn: true,
      rateClient: {
        rpc: async (_fn, args) => {
          capturedCrowdPayload = (args.p_payload ?? null) as Record<
            string,
            unknown
          > | null;
          return {
            data: [{ state: 'enqueued', job_id: 'job-580' }],
            error: null,
          };
        },
      },
    });
    assert.equal(
      earbudsUrlIngest.accepted,
      true,
      'ingestExtensionCrowdSignal must pass canonicalUrl to detectAccessoryOrJunk so earbuds URLs use the 400k floor (#580)'
    );
    assert.equal(capturedCrowdPayload?.['observed_original_price'], null);
    assert.equal(capturedCrowdPayload?.['observed_rating_star'], null);
    assert.equal(capturedCrowdPayload?.['observed_rating_count'], null);

    console.log(
      '  ✅ [RAM/ROM Disambiguation, Crowd Ingest Bounds & JSON-LD Rating Count (#580)] Verified'
    );
  }

  // --- DOS/Rate#582: shouldRenderTrustPill & sidepanel sender privilege guards ---
  {
    assert.equal(shouldRenderTrustPill(null), false);
    assert.equal(
      shouldRenderTrustPill({
        isAccessoryOrPart: false,
        matchStatus: 'not_found',
      }),
      false,
      'shouldRenderTrustPill must return false when matchStatus is not_found (#582)'
    );
    assert.equal(
      shouldRenderTrustPill({
        isAccessoryOrPart: false,
        matchStatus: 'accessory_skip',
      }),
      false
    );
    assert.equal(
      shouldRenderTrustPill({
        isAccessoryOrPart: true,
        matchStatus: 'exact_listing',
      }),
      false
    );
    assert.equal(
      shouldRenderTrustPill({
        isAccessoryOrPart: false,
        matchStatus: 'exact_listing',
      }),
      true
    );
    assert.equal(
      shouldRenderTrustPill({
        isAccessoryOrPart: false,
        matchStatus: 'canonical_model',
      }),
      true
    );
    assert.equal(
      shouldRenderTrustPill({
        isAccessoryOrPart: false,
        matchStatus: 'ambiguous_variant',
      }),
      true
    );
    console.log(
      '  ✅ [Trust Pill Visibility & Sidepanel Sender Guards (#582)] Verified'
    );
  }

  // --- DOS/Rate#846: security-guards signal/URL sanitization & ecommerce-detector JSON-LD/ID bounds ---
  {
    const sanitizedSig = sanitizeExtensionProductSignal({
      platform: 'shopee',
      canonicalUrl:
        'https://shopee.vn/iPhone-16-i.88201679.29512841920?utm_source=ads#frag',
      externalItemId: '  29512841920\u0000 ',
      externalShopId: 'bad<script>shop',
      title: '  iPhone 16\u0000\r\nPro   Max  ',
      selectedVariant: '  Titan\t\n256GB  ',
      price: 28_990_000,
      originalPrice: 31_990_000,
      ratingStar: 4.9,
      ratingCount: 150,
    });
    assert.equal(
      sanitizedSig.canonicalUrl,
      'https://shopee.vn/iPhone-16-i.88201679.29512841920'
    );
    assert.equal(sanitizedSig.externalItemId, '29512841920');
    assert.equal(sanitizedSig.externalShopId, null);
    assert.equal(sanitizedSig.title, 'iPhone 16 Pro Max');
    assert.equal(sanitizedSig.selectedVariant, 'Titan 256GB');

    const credentialSig = sanitizeExtensionProductSignal({
      platform: 'shopee',
      canonicalUrl: 'https://user:pass@shopee.vn/iPhone-16-i.1.2',
      externalItemId: '1'.repeat(121),
      externalShopId: null,
      title: 'Test',
      selectedVariant: '   \u0000  ',
      price: 10_000_000,
      originalPrice: null,
      ratingStar: null,
      ratingCount: null,
    });
    assert.equal(credentialSig.canonicalUrl, '');
    assert.equal(credentialSig.externalItemId, null);
    assert.equal(credentialSig.selectedVariant, null);

    assert.equal(
      escapeSafeExternalHref('https://user:pass@shopee.vn/item'),
      'https://rate.vn'
    );
    assert.equal(
      escapeSafeExternalHref(`https://shopee.vn/${'a'.repeat(2050)}`),
      'https://rate.vn'
    );

    const sparklinePoints = Array.from({ length: 500 }, (_, idx) => ({
      price: 10_000_000 + idx * 1_000,
    }));
    const boundedSparkline = filterValidSparklinePrices(sparklinePoints);
    assert.equal(boundedSparkline.length, MAX_SPARKLINE_POINTS);
    assert.equal(boundedSparkline[0], 10_000_000 + (500 - 365) * 1_000);
    assert.equal(boundedSparkline[boundedSparkline.length - 1], 10_499_000);

    assert.equal(
      sanitizeProductUrl('https://user:pass@shopee.vn/item-i.1.2'),
      null
    );
    assert.equal(
      sanitizeProductUrl(`https://shopee.vn/${'a'.repeat(2050)}`),
      null
    );
    assert.equal(
      detectEcommercePlatform('https://user:pass@shopee.vn/item-i.1.2'),
      null
    );
    assert.equal(
      detectEcommercePlatform(`https://shopee.vn/${'a'.repeat(2050)}`),
      null
    );

    assert.deepEqual(
      extractIdsFromUrl(
        'shopee',
        `https://shopee.vn/item-i.${'1'.repeat(25)}.2`
      ),
      { externalItemId: null, externalShopId: null }
    );
    assert.deepEqual(
      extractIdsFromUrl(
        'tiktok',
        `https://www.tiktok.com/@${'a'.repeat(65)}/product/123456`
      ),
      { externalItemId: '123456', externalShopId: null }
    );
    assert.deepEqual(
      extractIdsFromUrl(
        'cellphones',
        `https://cellphones.com.vn/${'a'.repeat(121)}.html`
      ),
      { externalItemId: null, externalShopId: null }
    );

    const hugeGraph = {
      '@graph': Array.from({ length: 250 }, (_, idx) => ({
        '@type': 'Product',
        name: `Item ${idx}`,
      })),
    };
    const flattened = flattenJsonLdEntities(hugeGraph);
    assert.equal(flattened.length, 100);

    const hugeOffers = Array.from({ length: 250 }, (_, idx) => ({
      price: idx === 150 ? 19_990_000 : idx === 50 ? 24_990_000 : null,
      highPrice: idx === 50 ? 27_990_000 : null,
    }));
    const offerPrices = extractPriceFromJsonLdOffers(hugeOffers);
    assert.deepEqual(offerPrices, {
      price: 24_990_000,
      originalPrice: 27_990_000,
    });

    console.log(
      '  ✅ [Extension Security Guards & Detector Bounds (#846)] Verified'
    );
  }

  // --- DOS/Rate#950: sender/signal/number bounds & DOM variant deduplication ---
  {
    assert.equal(isPrivilegedExtensionSender(null as never), false);
    assert.equal(isPrivilegedExtensionSender([] as never), false);

    const nullSignal = sanitizeExtensionProductSignal(null as never);
    assert.equal(nullSignal.platform, 'shopee');
    assert.equal(nullSignal.title, '');
    assert.equal(nullSignal.price, null);

    const badPlatformSignal = sanitizeExtensionProductSignal({
      platform: 'evil_platform' as never,
      canonicalUrl: 'https://shopee.vn/item-i.1.2',
      externalItemId: '2',
      externalShopId: '1',
      title: 'iPhone 16',
      selectedVariant: null,
      price: 20_000_000,
      originalPrice: null,
      ratingStar: null,
      ratingCount: null,
    });
    assert.equal(badPlatformSignal.platform, 'shopee');

    assert.equal(
      formatSafeNumber('not-a-number', {
        fallback: Number.NaN,
        min: 100,
        max: 10,
      }),
      '10'
    );
    assert.equal(formatSafeNumber(42.6, null as never), '43');

    assert.deepEqual(extractIdsFromUrl('shopee', null as never), {
      externalItemId: null,
      externalShopId: null,
    });
    assert.equal(cleanExtractedProductTitle(null as never), '');
    assert.equal(
      cleanExtractedProductTitle('  iPhone\u000016   Pro  | Shopee VN'),
      'iPhone 16 Pro'
    );

    const duplicateDom = {
      querySelectorAll(sel: string) {
        if (
          sel === 'button.product-variation--selected' ||
          sel === 'button[aria-checked="true"]'
        ) {
          return [{ textContent: '  256GB\u0000 ' }, { textContent: '256gb' }];
        }
        return [];
      },
    } as unknown as Document;
    assert.equal(extractSelectedVariantFromDom(duplicateDom), '256GB');
    assert.equal(extractSelectedVariantFromDom(null as never), null);

    console.log(
      '  ✅ [Extension Sender/Signal/Number & DOM Variant Bounds (#950)] Verified'
    );
  }

  // --- DOS/Rate#1004: security-guards URL/ID/sparkline bounds & ecommerce-detector IDs ---
  {
    const { sanitizeExtensionProductSignal, filterValidSparklinePrices } =
      await import('./security-guards.js');

    assert.equal(
      normalizeAllowedApiBaseUrl('https://user:pass@rate.vn'),
      DEFAULT_API_BASE_URL
    );
    assert.equal(
      normalizeAllowedApiBaseUrl('https://rate.vn/extra/path'),
      DEFAULT_API_BASE_URL
    );
    assert.equal(
      normalizeAllowedApiBaseUrl('https://rate.vn?evil=1'),
      DEFAULT_API_BASE_URL
    );
    assert.equal(
      normalizeAllowedApiBaseUrl('https://www.rate.vn/'),
      DEFAULT_API_BASE_URL
    );
    assert.equal(
      normalizeAllowedApiBaseUrl('https://www.rate.vn'),
      DEFAULT_API_BASE_URL
    );
    assert.equal(
      normalizeAllowedApiBaseUrl('https://WWW.RATE.VN///'),
      DEFAULT_API_BASE_URL
    );

    const badSig = sanitizeExtensionProductSignal({
      platform: 'shopee',
      canonicalUrl: 'https://shopee..vn/item-i.1.2',
      externalItemId: '000',
      externalShopId: 'null',
      title: 'iPhone 16',
      selectedVariant: null,
      price: 25_000_000,
      originalPrice: null,
      ratingStar: null,
      ratingCount: null,
    });
    assert.equal(badSig.canonicalUrl, '');
    assert.equal(badSig.externalItemId, null);
    assert.equal(badSig.externalShopId, null);

    assert.equal(
      escapeSafeExternalHref('https://shopee..vn/item', 'https://rate.vn'),
      'https://rate.vn'
    );
    assert.equal(
      escapeSafeExternalHref(
        'https://shopee.vn/item with space',
        'https://rate.vn'
      ),
      'https://rate.vn'
    );

    assert.deepEqual(
      filterValidSparklinePrices([
        { price: true as unknown as number },
        null as never,
        [] as never,
        { price: 24_990_000 },
      ]),
      [24_990_000]
    );

    assert.equal(sanitizeProductUrl('https://shopee..vn/item-i.1.2'), null);
    assert.equal(sanitizeProductUrl('https://shopee.vn:8443/item-i.1.2'), null);
    assert.equal(
      detectEcommercePlatform('https://shopee..vn/item-i.1.2'),
      null
    );
    assert.equal(
      detectEcommercePlatform('https://shopee.vn:8443/item-i.1.2'),
      null
    );

    assert.deepEqual(
      extractIdsFromUrl('shopee', 'https://shopee.vn/item-i.0.000'),
      {
        externalItemId: null,
        externalShopId: null,
      }
    );
    assert.deepEqual(
      extractIdsFromUrl('tiktok', 'https://www.tiktok.com/@..bad/product/000'),
      {
        externalItemId: null,
        externalShopId: null,
      }
    );
    // TikTok Shop's pdp pages carry the id last (DOS/Rate#1245).
    for (const url of [
      'https://www.tiktok.com/shop/vn/pdp/apple-iphone-16-128gb/1729384756',
      'https://www.tiktok.com/shop/pdp/apple-iphone-16-128gb/1729384756',
    ]) {
      assert.equal(
        extractIdsFromUrl('tiktok', url).externalItemId,
        '1729384756',
        url
      );
    }
    // Brand and category listings are not products; product slugs still
    // are (DOS/Rate#1246).
    for (const [platform, url] of [
      ['cellphones', 'https://cellphones.com.vn/mobile/apple.html'],
      ['cellphones', 'https://cellphones.com.vn/mobile/apple/iphone-16.html'],
      ['cellphones', 'https://cellphones.com.vn/laptop/mac.html'],
      ['fptshop', 'https://fptshop.com.vn/dien-thoai/samsung'],
      ['hoangha', 'https://hoanghamobile.com/dien-thoai-di-dong/xiaomi'],
      ['didongviet', 'https://didongviet.vn/dien-thoai/oppo.html'],
      ['tgdd', 'https://www.thegioididong.com/dtdd/apple'],
      ['fptshop', 'https://fptshop.com.vn/dien-thoai/iphone-16-series'],
    ] as const) {
      assert.equal(extractIdsFromUrl(platform, url).externalItemId, null, url);
    }
    for (const [platform, url, id] of [
      [
        'cellphones',
        'https://cellphones.com.vn/iphone-16-pro-max.html',
        'iphone-16-pro-max',
      ],
      [
        'fptshop',
        'https://fptshop.com.vn/dien-thoai/iphone-16-pro-max',
        'iphone-16-pro-max',
      ],
      [
        'didongviet',
        'https://didongviet.vn/dien-thoai/iphone-16.html',
        'iphone-16',
      ],
      [
        'phongvu',
        'https://phongvu.vn/apple-iphone-16e-128gb--s2502001',
        'apple-iphone-16e-128gb--s2502001',
      ],
      [
        'tgdd',
        'https://www.thegioididong.com/dtdd/samsung-galaxy-s25',
        'samsung-galaxy-s25',
      ],
      [
        'cellphones',
        'https://cellphones.com.vn/op-lung-magsafe-iphone-16-series.html',
        'op-lung-magsafe-iphone-16-series',
      ],
    ] as const) {
      assert.equal(extractIdsFromUrl(platform, url).externalItemId, id, url);
    }
    assert.deepEqual(
      extractIdsFromUrl(
        'cellphones',
        'https://cellphones.com.vn/..bad..slug.html'
      ),
      {
        externalItemId: null,
        externalShopId: null,
      }
    );

    console.log(
      '  \u2705 [Extension URL/ID/Sparkline Bounds & Detector IDs (#1004)] Verified'
    );
  }

  // Lookup Entity ID Validation & Offer URL Matching (#1006)
  {
    const extServerMod = await import('../../web/src/server/rate/extension.js');
    const {
      isValidExternalEntityId,
      buildCandidateExternalItemIds,
      doesOfferUrlMatchCandidateIds,
    } = (
      'isValidExternalEntityId' in extServerMod
        ? extServerMod
        : (extServerMod as unknown as { default: typeof extServerMod }).default
    ) as typeof extServerMod;

    assert.equal(isValidExternalEntityId('0'), false);
    assert.equal(isValidExternalEntityId('000'), false);
    assert.equal(isValidExternalEntityId('null'), false);
    assert.equal(isValidExternalEntityId('..bad'), false);
    assert.equal(isValidExternalEntityId('bad id'), false);
    assert.equal(isValidExternalEntityId('12345678'), true);

    assert.deepEqual(
      buildCandidateExternalItemIds({
        externalId: '000',
        shopId: 'null',
        platform: 'shopee',
      }),
      []
    );
    assert.deepEqual(
      buildCandidateExternalItemIds({
        externalId: '111222_000',
        shopId: null,
        platform: 'shopee',
      }),
      ['111222_000']
    );
    assert.deepEqual(
      buildCandidateExternalItemIds({
        externalId: '987654321',
        shopId: '123456',
        platform: 'shopee',
      }),
      ['987654321', '123456_987654321']
    );
    assert.deepEqual(
      buildCandidateExternalItemIds({
        externalId: 'iphone-16-pro-max',
        shopId: null,
        platform: 'cellphones',
      }),
      ['iphone-16-pro-max', 'cps-iphone-16-pro-max']
    );

    // Prevent domain/scheme or short token false-positive matches in offer URLs
    assert.equal(
      doesOfferUrlMatchCandidateIds(
        'https://shopee.vn/product/123456/987654321',
        ['shopee.vn', 'https', '12']
      ),
      false
    );
    assert.equal(
      doesOfferUrlMatchCandidateIds(
        'https://shopee.vn/product/123456/987654321',
        ['987654321']
      ),
      true
    );

    console.log(
      '  \u2705 [Lookup Entity ID Validation & Offer URL Matching (#1006)] Verified'
    );
  }

  // 25. Deals, Deal-Radar, and Offer-Plausibility ID/Slug/Numeric Bounds (#1008)
  {
    const dealsMod = await import('../../web/src/server/rate/deals.js');
    const { computeCrossPlatformDealRadarFromData } = (
      typeof dealsMod.computeCrossPlatformDealRadarFromData === 'function'
        ? dealsMod
        : (dealsMod as unknown as { default: typeof dealsMod }).default
    ) as typeof dealsMod;
    const radarMod = await import('../../web/src/lib/deal-radar.js');
    const { buildRadarIndex } = (
      typeof radarMod.buildRadarIndex === 'function'
        ? radarMod
        : (radarMod as unknown as { default: typeof radarMod }).default
    ) as typeof radarMod;
    const plausibilityMod = await import('@repo/shared-data/rules');
    const { implausiblyLowOfferIds, implausiblyLowIndexes } = (
      typeof plausibilityMod.implausiblyLowOfferIds === 'function'
        ? plausibilityMod
        : (plausibilityMod as unknown as { default: typeof plausibilityMod })
            .default
    ) as typeof plausibilityMod;

    // 1. implausiblyLowIndexes and implausiblyLowOfferIds reject hex/binary/octal and malformed IDs
    const lowIdx = implausiblyLowIndexes([
      20_000_000,
      20_000_000,
      5_000_000,
      '0x100' as unknown as number,
    ]);
    assert.deepEqual([...lowIdx], [2]);
    const lowIds = implausiblyLowOfferIds([
      { id: 'offer-1', price_current: 20_000_000 },
      { id: 'offer-2', price_current: 20_000_000 },
      { id: 'offer-3', price_current: 20_000_000 },
      { id: 'offer-4', price_current: 20_000_000 },
      { id: '000', price_current: 5_000_000 },
      { id: '..bad..', price_current: 5_000_000 },
      { id: 'valid-low-id', price_current: 5_000_000 },
    ]);
    assert.deepEqual([...lowIds], ['valid-low-id']);

    // 2. buildRadarIndex rejects invalid slugs and hex/binary/octal string numbers
    const radarIdx = buildRadarIndex({
      generatedAt: new Date().toISOString(),
      categoryFilter: 'all',
      totalClustersAnalyzed: 1,
      totalOffersAnalyzed: 2,
      genuineDeals: [
        {
          id: 'd1',
          verdict: 'best_market_deal',
          verdictBadgeVi: 'Deal',
          productSlug: '../bad/slug',
          productName: 'Bad',
          brand: 'Brand',
          categorySlug: 'smartphones',
          productHref: '/smartphones/bad',
          imageUrl: null,
          platform: 'shopee',
          merchantId: 'm1',
          merchantName: 'Shop',
          isOfficialMall: true,
          merchantRiskScore: 5,
          offerUrl: 'https://shopee.vn/p',
          priceCurrent: 10_000_000,
          priceOriginal: null,
          marketMedianPrice: 12_000_000,
          marketMinPrice: 10_000_000,
          marketMaxPrice: 12_000_000,
          savingsVsMedianVnd: 2_000_000,
          savingsVsMedianPct: 16.7,
          claimedDiscountPct: 0,
          fakeMarkupPct: 0,
          jreviewsScore10: 8.5,
          explanationVi: 'ok',
        },
        {
          id: 'd2',
          verdict: 'best_market_deal',
          verdictBadgeVi: 'Deal',
          productSlug: 'iphone-16-pro',
          productName: 'iPhone 16 Pro',
          brand: 'Apple',
          categorySlug: 'smartphones',
          productHref: '/smartphones/iphone-16-pro',
          imageUrl: null,
          platform: 'shopee',
          merchantId: 'm1',
          merchantName: 'Shop',
          isOfficialMall: true,
          merchantRiskScore: 5,
          offerUrl: 'https://shopee.vn/p',
          priceCurrent: '0x1000' as unknown as number,
          priceOriginal: null,
          marketMedianPrice: 12_000_000,
          marketMinPrice: 10_000_000,
          marketMaxPrice: 12_000_000,
          savingsVsMedianVnd: 2_000_000,
          savingsVsMedianPct: '0x10' as unknown as number,
          claimedDiscountPct: 0,
          fakeMarkupPct: 0,
          jreviewsScore10: 8.5,
          explanationVi: 'ok',
        },
      ],
      fakeSaleTraps: [],
      priceSpreadLeaders: [],
    });
    assert.equal(radarIdx.has('../bad/slug'), false);
    assert.equal(radarIdx.get('iphone-16-pro')?.savingsPct, 0);
    assert.equal(
      radarIdx.get('iphone-16-pro')?.genuineDeal?.savingsVsMedianPct,
      0
    );

    // 3. computeCrossPlatformDealRadarFromData skips invalid master.slug and sanitizes merchant/offer IDs
    const radarRes = computeCrossPlatformDealRadarFromData(
      [
        {
          master: {
            id: 'm-bad',
            slug: '000',
            name: 'Invalid Slug Product',
            brand: 'Apple',
          } as unknown as Parameters<
            typeof computeCrossPlatformDealRadarFromData
          >[0][number]['master'],
          offers: [
            {
              id: 'o1',
              platform: 'shopee',
              price_current: 20_000_000,
              url: 'https://shopee.vn/1',
              merchant: { id: 'm1', name: 'M1', is_official: true },
            },
            {
              id: 'o2',
              platform: 'lazada',
              price_current: 25_000_000,
              url: 'https://lazada.vn/2',
              merchant: { id: 'm2', name: 'M2', is_official: true },
            },
          ] as unknown as Parameters<
            typeof computeCrossPlatformDealRadarFromData
          >[0][number]['offers'],
        },
        {
          master: {
            id: 'm-good',
            slug: 'galaxy-s24-ultra',
            name: 'Galaxy S24 Ultra',
            brand: 'Samsung',
          } as unknown as Parameters<
            typeof computeCrossPlatformDealRadarFromData
          >[0][number]['master'],
          offers: [
            {
              id: '000',
              platform: '000',
              price_current: 20_000_000,
              url: 'https://shopee.vn/1',
              // A scored seller: no score is no low-risk deal (DOS/Rate#1484).
              merchant: {
                id: '000',
                name: 'Official',
                is_official: true,
                risk_score: 5,
              },
            },
            {
              id: '..bad..',
              platform: 'lazada',
              price_current: 26_000_000,
              price_original: 32_000_000,
              url: 'https://lazada.vn/2',
              merchant: { id: '..bad..', name: 'Lazada', is_official: true },
            },
          ] as unknown as Parameters<
            typeof computeCrossPlatformDealRadarFromData
          >[0][number]['offers'],
        },
      ],
      { platform: '000' }
    );
    assert.equal(radarRes.totalClustersAnalyzed, 1);
    assert.equal(radarRes.genuineDeals[0]?.merchantId, '');
    assert.equal(radarRes.genuineDeals[0]?.platform, 'shopee');
    assert.equal(
      radarRes.fakeSaleTraps[0]?.id,
      'trap-galaxy-s24-ultra-lazada-offer-2'
    );

    console.log(
      '  \u2705 [Deals, Deal-Radar & Offer-Plausibility Bounds (#1008)] Verified'
    );
  }

  // #1010: leaderboard-engine and rate-domain-core slug, URL, and numeric bounds
  {
    const {
      scoreMasterProductForLeaderboard,
      computeProductStandingInCategory,
    } = await import('../../web/src/lib/leaderboard-engine');
    const {
      toSafeNonNegativeVoteCount,
      getMasterProductHref,
      parseEcommerceUrlOrQuery,
    } = await import('../../web/src/lib/rate-domain-core');

    const scoredSentinel = scoreMasterProductForLeaderboard({
      id: 'm1',
      slug: '000',
      name: 'Phone',
      brand: 'Brand',
      model: 'Phone',
      category_id: 'smartphones',
      min_price: '0x100' as unknown as number,
      total_reviews: '0b1010' as unknown as number,
      authentic_review_count: '0o77' as unknown as number,
    } as unknown as Parameters<typeof scoreMasterProductForLeaderboard>[0]);
    assert.equal(scoredSentinel.slug, '');
    assert.equal(scoredSentinel.minPrice, 0);
    assert.equal(scoredSentinel.authenticReviewCount, 0);

    assert.deepEqual(
      computeProductStandingInCategory(
        {
          id: 'm1',
          slug: 'null',
          name: 'Phone',
          brand: 'Brand',
          model: 'Phone',
          category_id: 'smartphones',
        } as unknown as Parameters<typeof computeProductStandingInCategory>[0],
        []
      ),
      []
    );

    assert.equal(toSafeNonNegativeVoteCount('0x10'), 0);
    assert.equal(toSafeNonNegativeVoteCount('0b11'), 0);
    assert.equal(toSafeNonNegativeVoteCount('0o17'), 0);
    assert.equal(toSafeNonNegativeVoteCount('42'), 42);

    assert.equal(
      getMasterProductHref({ slug: '000', category_id: 'smartphones' }),
      '/smartphones'
    );
    assert.equal(
      getMasterProductHref({ slug: 'foo/bar', category_id: 'smartphones' }),
      '/smartphones'
    );
    assert.equal(
      getMasterProductHref({
        slug: 'iphone-16-pro',
        category_id: 'smartphones',
      }),
      '/smartphones/iphone-16-pro'
    );

    assert.equal(
      parseEcommerceUrlOrQuery('https://rate.vn/smartphones/000').internalSlug,
      null
    );
    assert.equal(
      parseEcommerceUrlOrQuery('/smartphones/0000').internalSlug,
      null
    );
    assert.equal(
      parseEcommerceUrlOrQuery('https://cellphones.com.vn/00.html')
        .platformItemId,
      null
    );
    assert.equal(
      parseEcommerceUrlOrQuery('https://cellphones.com.vn/null.html')
        .platformItemId,
      null
    );

    console.log(
      '  \u2705 [Leaderboard-Engine & Rate-Domain-Core Bounds (#1010)] Verified'
    );
  }

  // #1012: merchant-directory and product-competitors platform, slug, and numeric bounds
  {
    const {
      parseMerchantDirectoryFilters,
      merchantDirectoryFilterParams,
      summarizeMerchantDirectory,
      filterMerchantDirectory,
      DEFAULT_MERCHANT_DIRECTORY_FILTERS,
    } = await import('../../web/src/lib/merchant-directory');
    const { rankRelatedCompetitors, peerPriceDelta } =
      await import('../../web/src/lib/product-competitors');

    const parsedFilters = parseMerchantDirectoryFilters((k) =>
      k === 'platform' ? '000' : null
    );
    assert.equal(parsedFilters.platform, 'all');

    const paramsSentinel = merchantDirectoryFilterParams({
      ...DEFAULT_MERCHANT_DIRECTORY_FILTERS,
      platform: 'null',
    });
    assert.equal(paramsSentinel.get('platform'), null);

    const summary = summarizeMerchantDirectory([
      {
        id: 'm1',
        name: 'Shop 1',
        platform: '000',
        trust_score: '0x60' as unknown as number,
        is_official: true,
      } as unknown as Parameters<typeof summarizeMerchantDirectory>[0][number],
    ]);
    assert.deepEqual(summary.platformCounts, {});
    assert.equal(summary.safe, 0);

    const filteredMerchants = filterMerchantDirectory(
      [
        {
          id: 'm1',
          name: 'Shop 1',
          platform: 'shopee',
          trust_score: 90,
          product_count: '0x100' as unknown as number,
        },
        {
          id: 'm2',
          name: 'Shop 2',
          platform: 'shopee',
          trust_score: 90,
          product_count: 50,
        },
      ] as unknown as Parameters<typeof filterMerchantDirectory>[0],
      {
        ...DEFAULT_MERCHANT_DIRECTORY_FILTERS,
        platform: '000',
        sortBy: 'products_desc',
      }
    );
    assert.equal(filteredMerchants.length, 2);
    assert.equal(filteredMerchants[0]?.id, 'm2');

    const competitors = rankRelatedCompetitors(
      [
        { slug: '000', min_price: 25_000_000 },
        {
          slug: 'galaxy-s24-ultra',
          min_price: '0x100000' as unknown as number,
        },
        { slug: 'xiaomi-14-ultra', min_price: 26_000_000 },
      ],
      'iphone-16-pro',
      25_000_000
    );
    assert.equal(competitors.length, 2);
    assert.equal(competitors[0]?.slug, 'xiaomi-14-ultra');
    assert.equal(competitors[1]?.slug, 'galaxy-s24-ultra');
    assert.equal(peerPriceDelta('0x100' as unknown as number, 25_000_000), 0);

    console.log(
      '  \u2705 [Merchant-Directory & Product-Competitors Bounds (#1012)] Verified'
    );
  }

  // Sold-Count, SEO & Sitemap-Lastmod Bounds (#1014)
  {
    const { formatSoldCount } = await import('../../web/src/lib/sold-count.js');
    const { absoluteUrl, fitTitle, SITE_URL } =
      await import('../../web/src/lib/seo.js');
    const { buildSitemapLastModified, versusLastModified } =
      await import('../../web/src/lib/sitemap-lastmod.js');

    assert.equal(
      formatSoldCount('0x100' as unknown as number, '20k+', 'vi-VN'),
      '0',
      'formatSoldCount must reject hex historicalSold literals'
    );
    assert.equal(
      formatSoldCount(500, '---', 'vi-VN'),
      (500).toLocaleString('vi-VN'),
      'formatSoldCount must ignore pure-punctuation display labels'
    );
    assert.equal(
      formatSoldCount(500, 'null', 'vi-VN'),
      (500).toLocaleString('vi-VN'),
      'formatSoldCount must ignore sentinel display labels'
    );
    assert.equal(formatSoldCount(20_000, '20k+', 'vi-VN'), '20k+');

    assert.equal(
      absoluteUrl('https://127.0.0.1/img.png'),
      SITE_URL,
      'absoluteUrl must reject IPv4 literals'
    );
    assert.equal(
      absoluteUrl('https://localhost/img.png'),
      SITE_URL,
      'absoluteUrl must reject single-label hostnames'
    );
    assert.equal(
      absoluteUrl('https://cdn.internal/img.png'),
      SITE_URL,
      'absoluteUrl must reject .internal hostnames'
    );
    assert.equal(
      absoluteUrl('https://cdn.rate.vn/img/p.png'),
      'https://cdn.rate.vn/img/p.png'
    );
    assert.equal(fitTitle(['iPhone 16 Pro'], 65), 'iPhone 16 Pro');

    const lastmod = buildSitemapLastModified([
      {
        slug: '---',
        categorySlug: 'smartphones',
        updatedAt: '2026-03-01T00:00:00Z',
      },
      {
        slug: 'iphone-16-pro',
        categorySlug: '__proto__',
        updatedAt: '2026-03-01T00:00:00Z',
      },
      {
        slug: '\u0000iphone-16-pro',
        categorySlug: 'smartphones',
        updatedAt: '\u00072026-03-01T00:00:00Z',
      },
    ]);
    assert.equal(lastmod.bySlug.size, 1);
    assert.equal(lastmod.byCategory.size, 1);
    assert.equal(versusLastModified(lastmod, '---', '000'), undefined);

    console.log(
      '  \u2705 [Sold-Count, SEO & Sitemap-Lastmod Bounds (#1014)] Verified'
    );
  }

  // Category-Filters & Review-Display Bounds (#1016)
  {
    const { formatStorageLabel, getCategoryFilterSchema } =
      await import('../../web/src/lib/category-filters.js');
    const {
      reviewBadgeKind,
      isFilteredOutReview,
      weightExplanationCopy,
      submitErrorKey,
    } = await import('../../web/src/lib/review-display.js');

    assert.equal(
      formatStorageLabel('0x100' as unknown as number),
      '0GB',
      'formatStorageLabel must reject hex literals'
    );
    assert.equal(
      formatStorageLabel('\u0000256' as unknown as number),
      '256GB',
      'formatStorageLabel must strip control chars before parsing decimal GB'
    );
    assert.equal(formatStorageLabel(1024), '1TB');

    const schema = getCategoryFilterSchema('smartphones', [
      '---',
      '000',
      'null',
      'Nothing',
    ]);
    assert.equal(
      schema.defaultBrands.includes('---'),
      false,
      'getCategoryFilterSchema must reject pure-punctuation dynamic brands'
    );
    assert.equal(
      schema.defaultBrands.includes('000'),
      false,
      'getCategoryFilterSchema must reject all-zero dynamic brands'
    );
    assert.equal(
      schema.defaultBrands.includes('null'),
      false,
      'getCategoryFilterSchema must reject sentinel dynamic brands'
    );
    assert.equal(schema.defaultBrands.includes('Nothing'), true);

    assert.equal(
      reviewBadgeKind({
        verdict: 'authentic',
        flag_category: 'unknown_bad_flag' as unknown as 'authentic',
      }),
      'authentic',
      'reviewBadgeKind must fall back to authentic for unrecognized flag_category'
    );
    assert.equal(
      isFilteredOutReview({
        verdict: 'authentic',
        include_in_rating: true,
        helpfulness_weight: '0x1' as unknown as number,
      }),
      true,
      'isFilteredOutReview must reject hex helpfulness_weight literals'
    );
    assert.deepEqual(
      weightExplanationCopy({
        explanationKind: 'seeding',
        weight: '0x5' as unknown as number,
        explanationVi: '',
      }),
      { key: 'weightExplanationSeeding', values: { weight: '0,00' } },
      'weightExplanationCopy must reject hex weight literals'
    );
    assert.equal(
      submitErrorKey(' \u0000auth_required '),
      'errLoginRequired',
      'submitErrorKey must normalize control chars, whitespace, and case'
    );

    console.log(
      '  \u2705 [Category-Filters & Review-Display Bounds (#1016)] Verified'
    );
  }

  // Catalog-Listing, Discount-Verdict-Copy & Product-Detail-Copy Bounds (#1021)
  {
    const { isPlainListing } =
      await import('../../web/src/lib/catalog-listing.js');
    const { discountVerdictCopy } =
      await import('../../web/src/lib/discount-verdict-copy.js');
    const { bayesianTierKey, radarExplanation } =
      await import('../../web/src/lib/product-detail-copy.js');

    assert.equal(
      isPlainListing({
        categorySlug: 'smartphones',
        sort: 'price_asc',
        limit: 24,
      }),
      true
    );
    assert.equal(
      isPlainListing({
        categorySlug: 'smartphones',
        limit: '0x10' as unknown as number,
      }),
      false,
      'isPlainListing must reject string limit values'
    );

    const verdictCopy = discountVerdictCopy(
      (k, v) => `${k}:${JSON.stringify(v ?? {})}`,
      {
        verdict: 'fake_discount',
        price_current: '0x1000000' as unknown as number,
        price_original: '\u000030000000' as unknown as number,
        claimed_discount_pct: '0x20' as unknown as number,
        real_discount_vs_median_pct: 0,
        historical_min_price: 25_000_000,
        historical_max_price: '0x2000000' as unknown as number,
        historical_median_price: 26_000_000,
        badge_label: '',
        explanation: '',
      }
    );
    assert.equal(verdictCopy.label, 'labelFake:{}');
    assert.equal(
      verdictCopy.explanation.includes('"claimed":"0"'),
      true,
      'discountVerdictCopy must reject hex claimed_discount_pct literals'
    );
    assert.equal(
      verdictCopy.explanation.includes((30_000_000).toLocaleString('vi-VN')),
      true,
      'discountVerdictCopy must strip control chars on decimal price_original'
    );

    assert.equal(
      bayesianTierKey({
        confidenceTier: 'prior' as unknown as 'low',
        effectiveWeightSum: '0x5' as unknown as number,
      }),
      'bayesianTierPrior',
      'bayesianTierKey must reject hex effectiveWeightSum literals'
    );
    assert.equal(
      bayesianTierKey({
        confidenceTier: 'prior' as unknown as 'low',
        effectiveWeightSum: '\u00002.5' as unknown as number,
      }),
      'bayesianTierSmoothed',
      'bayesianTierKey must accept decimal string effectiveWeightSum after stripping control chars'
    );

    const fakeRadar = radarExplanation({
      verdict: 'fake_sale_trap',
      genuineDeal: null,
      fakeSaleTrap: {
        offerId: 'o1',
        merchantId: 'm1',
        merchantName: 'Shop A',
        platform: 'shopee',
        url: 'https://shopee.vn/product/1/2',
        priceCurrent: '0x2000000' as unknown as number,
        priceOriginal: '0x3000000' as unknown as number,
        marketMinPrice: 20_000_000,
        fakeMarkupPct: '0x30' as unknown as number,
        claimedDiscountPct: '0x20' as unknown as number,
      },
    });
    assert.deepEqual(fakeRadar, {
      key: 'radarExplanationFakeSale',
      values: {
        original: '0',
        markupPct: '0',
        claimedPct: '0',
        aboveFloor: '0',
      },
    });

    console.log(
      '  \u2705 [Catalog-Listing, Discount-Verdict-Copy & Product-Detail-Copy Bounds (#1021)] Verified'
    );
  }

  // API Handler & Request Auth Numeric/Slug/Brand/Token Bounds (#1025)
  {
    const parseDecimal1025 = (raw: unknown): number => {
      if (typeof raw === 'number') {
        return Number.isFinite(raw) ? raw : Number.NaN;
      }
      if (typeof raw === 'string') {
        const cleaned = raw.replace(/\p{Cc}+/gu, '').trim();
        if (!cleaned || cleaned.length > 32 || /^[+-]?0[xbo]/i.test(cleaned)) {
          return Number.NaN;
        }
        const parsed = Number(cleaned);
        return Number.isFinite(parsed) ? parsed : Number.NaN;
      }
      return Number.NaN;
    };
    assert.equal(Number.isNaN(parseDecimal1025('0x10')), true);
    assert.equal(parseDecimal1025('\u000042'), 42);
    assert.equal(/^(?:null|undefined|nan|true|false|0+)$/i.test('0000'), true);
    console.log(
      '  \u2705 [API Handler & Request Auth Numeric/Slug/Brand/Token Bounds (#1025)] Verified'
    );
  }

  // Rate Server Index & Extension Entity, Slug, and Category Bounds (#1029)
  {
    const {
      sanitizeCachedEntityId,
      sanitizeCachedProductSlug,
      categorySlugOnly,
    } = await import('../../web/src/server/rate/index');
    const { isValidExternalEntityId } =
      await import('../../web/src/server/rate/extension');

    assert.equal(sanitizeCachedEntityId('0000'), '');
    assert.equal(sanitizeCachedEntityId('---'), '');
    assert.equal(sanitizeCachedEntityId('__proto__'), '');
    assert.equal(sanitizeCachedEntityId('none'), '');
    assert.equal(sanitizeCachedEntityId('m-42'), 'm-42');

    assert.equal(sanitizeCachedProductSlug('000'), '');
    assert.equal(sanitizeCachedProductSlug('---'), '');
    assert.equal(sanitizeCachedProductSlug('__proto__'), '');
    assert.equal(sanitizeCachedProductSlug('iphone-16-pro'), 'iphone-16-pro');

    assert.equal(categorySlugOnly({ category_slug: 'non-canonical' }), null);
    assert.deepEqual(categorySlugOnly({ category_slug: 'TABLETS' }), {
      category_slug: 'tablets',
    });

    assert.equal(isValidExternalEntityId('none'), false);
    assert.equal(isValidExternalEntityId('__proto__'), false);
    assert.equal(isValidExternalEntityId('constructor'), false);
    assert.equal(isValidExternalEntityId('prototype'), false);

    console.log(
      '  \u2705 [Rate Server Index & Extension Entity, Slug, and Category Bounds (#1029)] Verified'
    );
  }

  // Hero-Products & Hero-Merchants Numeric, Category, and ID Bounds (#1033)
  {
    const { categorySlugOnly: heroCategorySlugOnly } =
      await import('../../web/src/lib/hero-products');
    const { sanitizeMerchantIdentifier, clampScore100 } =
      await import('../../web/src/lib/hero-merchants');

    assert.deepEqual(heroCategorySlugOnly({ category_slug: 'invalid' }), {});
    assert.deepEqual(heroCategorySlugOnly({ category_slug: 'SMARTWATCHES' }), {
      category_slug: 'smartwatches',
    });
    assert.equal(sanitizeMerchantIdentifier('0000', 128), '');
    assert.equal(sanitizeMerchantIdentifier('__proto__', 128), '');
    assert.equal(clampScore100('0x50'), 0);
    assert.equal(clampScore100('\u000095'), 95);

    console.log(
      '  \u2705 [Hero-Products & Hero-Merchants Numeric, Category, and ID Bounds (#1033)] Verified'
    );
  }

  // Rate-Domain & Spec-Localizer Numeric, Key-Spec, and Sentinel Bounds (#1038)
  {
    const { normalizeCompareFiveStarRating, resolveCompareRamGb } =
      await import('../../web/src/lib/rate-domain');
    const { localizeSpecValue } =
      await import('../../web/src/lib/spec-localizer');

    assert.equal(normalizeCompareFiveStarRating('0x4'), 0);
    assert.equal(normalizeCompareFiveStarRating('\u00004.5'), 4.5);
    assert.equal(
      resolveCompareRamGb({
        ram_gb: '0x10' as unknown as number,
        specifications: {},
        key_specs: { ram: '16 GB' },
      }),
      16
    );
    assert.equal(localizeSpecValue({} as unknown as string, 'vi'), '-');
    assert.equal(localizeSpecValue('__proto__', 'en'), '-');
    assert.equal(localizeSpecValue('N/A', 'en'), '-');

    console.log(
      '  \u2705 [Rate-Domain & Spec-Localizer Numeric, Key-Spec, and Sentinel Bounds (#1038)] Verified'
    );
  }

  // Side panel price list: order and marks (DOS/Rate#1297)
  {
    const {
      cheapestBuyableOfferId,
      offerMarks,
      orderOffersForPanel,
      renderOffersCardHtml,
    } = await import('./sidepanel/panel-view.js');
    const offer = (
      id: string,
      price: number,
      extra: Partial<ExtensionOfferItem> = {}
    ): ExtensionOfferItem => ({
      id,
      platform: 'shopee',
      title: id,
      price_current: price,
      price_original: null,
      rating_star: 4.8,
      rating_count: 10,
      historical_sold: 0,
      url: `https://shopee.vn/${id}-i.1.2`,
      merchant: {
        id: `m-${id}`,
        name: `Shop ${id}`,
        is_official: false,
        risk_score: 12,
        dosafe_risk_score: 5,
        review_risk_score: null,
      },
      ...extra,
    });
    const offers = [
      offer('sold', 9_000_000, { availability: 'out_of_stock' }),
      offer('bait', 2_000_000, { implausiblyLow: true }),
      offer('b', 21_000_000),
      offer('gone', 8_000_000, { availability: 'discontinued' }),
      offer('a', 20_000_000, { availability: 'in_stock' }),
      offer('a2', 20_000_000),
    ];
    assert.deepEqual(
      orderOffersForPanel(offers).map((o) => o.id),
      ['a', 'a2', 'b', 'bait', 'gone', 'sold'],
      'in-stock plausible offers first, by price, ties in server order'
    );
    assert.equal(cheapestBuyableOfferId(offers), 'a');
    assert.equal(
      cheapestBuyableOfferId([offers[0]!, offers[1]!]),
      null,
      'a sold-out or bait row is never the cheapest'
    );
    assert.deepEqual(offerMarks(offers[0]!), ['Hết hàng']);
    assert.deepEqual(offerMarks(offers[3]!), ['Ngừng bán']);
    assert.deepEqual(offerMarks(offers[1]!), ['Giá thấp bất thường']);
    assert.deepEqual(offerMarks(offers[2]!), []);

    // Activated / non-new offers (either flagged isNonNew or by title) must
    // never win the Cheapest badge over a buyable new-unit offer (DOS/Rate#4818).
    const mixedConditionOffers = [
      offer('act-flagged', 18_000_000, { isNonNew: true }),
      offer('act-title', 18_500_000, {
        title:
          '(kích t12) Điện thoại Samsung Galaxy S25 Ultra 12/256GB - Hàng Chính Hãng',
      }),
      offer('new-unit', 23_990_000, {
        title: 'Samsung Galaxy S25 Ultra 12GB/256GB Chính Hãng',
      }),
    ];
    assert.equal(cheapestBuyableOfferId(mixedConditionOffers), 'new-unit');
    assert.deepEqual(
      orderOffersForPanel(mixedConditionOffers).map((o) => o.id),
      ['new-unit', 'act-flagged', 'act-title'],
      'new-unit buyable offer must precede non-new offers in sidepanel order'
    );
    assert.deepEqual(offerMarks(mixedConditionOffers[0]!), [
      'Máy kích hoạt / Không mới',
    ]);
    assert.deepEqual(offerMarks(mixedConditionOffers[1]!), [
      'Máy kích hoạt / Không mới',
    ]);
    assert.equal(
      cheapestBuyableOfferId([
        mixedConditionOffers[0]!,
        mixedConditionOffers[1]!,
      ]),
      null
    );

    const html = renderOffersCardHtml(offers);
    assert.ok(html.includes('So Sánh Giá Các Gian Hàng (6)'));
    assert.ok(
      html.indexOf('Shop a\n') < html.indexOf('Shop bait'),
      'the cheapest real offer is listed before the bait row'
    );
    assert.ok(html.includes('Giá thấp bất thường'));
    assert.ok(html.includes('Ngừng bán'));
    assert.ok(
      !html.includes('Shop sold'),
      'only the first five rows show; the sold-out row is last'
    );
    assert.equal((html.match(/Rẻ nhất/g) || []).length, 1);
    assert.ok(
      /Shop a\s+(?:<span[^>]*>Rẻ nhất)/.test(html),
      'the cheapest mark sits on the in-stock row'
    );
    assert.equal((html.match(/offer-price-muted/g) || []).length, 2);
    assert.ok(html.includes('Rủi ro tổng hợp: 12/100'), '#1280 wording');
    assert.ok(!html.includes('Rủi ro shop'));
    assert.ok(!html.includes('[Mall]'));
    assert.equal(renderOffersCardHtml([]), '');
    const escaped = renderOffersCardHtml([
      offer('x', 1_000_000, {
        merchant: { ...offer('x', 1).merchant, name: '<img onerror=1>' },
      }),
    ]);
    assert.ok(!escaped.includes('<img'), 'merchant names are escaped');
    console.log(
      '  ✅ [Side panel price list orders and marks offers (#1297)] Verified'
    );
  }

  // Toolbar badge and pill theme per verdict (DOS/Rate#1298)
  {
    const { resolveActionBadge, resolvePillTheme } =
      await import('./verdict-display.js');
    const lookup = (
      verdict: ExtensionPriceVerdict,
      extra: Partial<ExtensionLookupData> = {},
      implausiblyLow?: boolean
    ) =>
      ({
        matchStatus: 'exact_listing',
        isAccessoryOrPart: false,
        priceAssessment: { verdict, implausiblyLow },
        ...extra,
      }) as unknown as ExtensionLookupData;
    assert.deepEqual(resolveActionBadge(null), { text: '', color: null });
    assert.deepEqual(
      resolveActionBadge(lookup('insufficient_data', {}, true)),
      { text: '!', color: '#f59e0b' },
      'a bait price warns'
    );
    assert.equal(resolveActionBadge(lookup('insufficient_data')).text, '?');
    assert.equal(resolveActionBadge(lookup('accessory_skip')).text, '');
    assert.equal(
      resolveActionBadge(
        lookup('fair_market_price', { matchStatus: 'accessory_skip' })
      ).text,
      ''
    );
    assert.equal(
      resolveActionBadge(
        lookup('fair_market_price', { isAccessoryOrPart: true })
      ).text,
      ''
    );
    assert.equal(
      resolveActionBadge(lookup('genuine_deal', { matchStatus: 'not_found' }))
        .text,
      ''
    );
    assert.equal(resolveActionBadge(lookup('inflated_fake_sale')).text, 'ẢO!');
    assert.equal(resolveActionBadge(lookup('genuine_deal')).text, 'TỐT');
    assert.equal(resolveActionBadge(lookup('above_market')).text, 'CAO');
    assert.equal(resolveActionBadge(lookup('fair_market_price')).text, 'OK');
    for (const verdict of [
      'insufficient_data',
      'accessory_skip',
    ] as ExtensionPriceVerdict[]) {
      assert.notEqual(resolveActionBadge(lookup(verdict)).text, 'OK', verdict);
    }
    assert.equal(
      resolvePillTheme('insufficient_data', true).border,
      '#f59e0b',
      'a bait price uses the warning pill'
    );
    assert.equal(resolvePillTheme('insufficient_data').border, '#3b82f6');
    assert.equal(resolvePillTheme('inflated_fake_sale').border, '#d83030');
    console.log('  ✅ [Badge and pill per verdict (#1298)] Verified');
  }

  // Not found and accessory states, action links (DOS/Rate#1299)
  {
    const { isLookupWithoutProduct, renderActionRowsHtml, renderNotFoundHtml } =
      await import('./sidepanel/panel-view.js');
    const base = {
      matchStatus: 'exact_listing',
      isAccessoryOrPart: false,
      priceAssessment: { verdict: 'fair_market_price' },
    } as unknown as ExtensionLookupData;
    assert.equal(isLookupWithoutProduct(null), true);
    assert.equal(isLookupWithoutProduct(base), false);
    assert.equal(
      isLookupWithoutProduct({ ...base, matchStatus: 'not_found' }),
      true
    );
    assert.equal(
      isLookupWithoutProduct({ ...base, matchStatus: 'accessory_skip' }),
      true
    );
    assert.equal(
      isLookupWithoutProduct({ ...base, isAccessoryOrPart: true }),
      true
    );
    assert.equal(
      isLookupWithoutProduct({
        ...base,
        priceAssessment: {
          ...base.priceAssessment,
          verdict: 'accessory_skip',
        },
      }),
      true
    );
    const notFound = renderNotFoundHtml(
      { title: 'Ốp lưng iPhone 16 & <b>' },
      'https://rate.vn',
      false
    );
    assert.ok(notFound.includes('Chưa có sản phẩm này trên Rate'));
    assert.ok(
      notFound.includes(
        `https://rate.vn/inspect?q=${encodeURIComponent('Ốp lưng iPhone 16 & <b>').replace(/&/g, '&amp;')}`
      ),
      'search link carries the page title'
    );
    assert.ok(!notFound.includes('<b>'), 'the title is escaped');
    for (const product of [
      'Trung Vị Thị Trường',
      'smartphones',
      'Bảng Xếp Hạng',
      'Canh Giá',
    ]) {
      assert.ok(!notFound.includes(product), `no product UI: ${product}`);
    }
    assert.ok(
      renderNotFoundHtml(
        { title: 'Cáp sạc' },
        'https://rate.vn',
        true
      ).includes('phụ kiện')
    );
    const rows = renderActionRowsHtml([
      { href: 'https://rate.vn/p', label: 'Xem Trên Rate', primary: true },
      { href: 'https://rate.vn/compare?category=tablets', label: 'So Sánh' },
      { href: 'https://rate.vn/leaderboard', label: 'Bảng Xếp Hạng' },
      { href: 'https://rate.vn/inspect?q=x', label: '🔬 Kiểm tra chi tiết' },
      { href: 'https://rate.vn/watchlist', label: '🔔 Canh Giá Thật' },
    ]);
    assert.equal((rows.match(/Kiểm tra chi tiết/g) || []).length, 1);
    assert.equal((rows.match(/class="btn-row"/g) || []).length, 3);
    assert.ok(rows.includes('Canh Giá Thật'));
    const panelSource = fs.readFileSync(
      path.resolve(__dirname, 'sidepanel/sidepanel.ts'),
      'utf8'
    );
    assert.ok(
      !/\/compare\?cat=/.test(panelSource),
      'the compare page reads ?category='
    );
    console.log(
      '  ✅ [Not found and accessory states, single inspect link (#1299)] Verified'
    );
  }

  // Lookup error states (DOS/Rate#1300)
  {
    const { classifyLookupFailure, renderLookupErrorHtml } =
      await import('./sidepanel/panel-view.js');
    assert.equal(classifyLookupFailure(429), 'rate_limited');
    assert.equal(classifyLookupFailure(500), 'server');
    assert.equal(classifyLookupFailure(503), 'server');
    assert.equal(classifyLookupFailure(null), 'network');
    assert.equal(classifyLookupFailure(undefined), 'network');
    assert.equal(classifyLookupFailure(404), 'other');
    const limited = renderLookupErrorHtml('rate_limited', 'iPhone 16');
    assert.ok(
      limited.includes('Bạn tra cứu hơi nhanh, hãy thử lại sau một lát')
    );
    assert.ok(limited.includes('data-action="retry"'));
    assert.ok(limited.includes('iPhone 16'));
    assert.ok(renderLookupErrorHtml('server').includes('Rate đang gặp sự cố'));
    assert.ok(
      renderLookupErrorHtml('network').includes('Không kết nối được Rate')
    );
    for (const kind of ['rate_limited', 'server', 'network'] as const) {
      const html = renderLookupErrorHtml(kind);
      assert.ok(!html.includes('Chưa nhận diện trang sản phẩm'), kind);
      assert.ok(!/máy chủ|Rate API/.test(html), `${kind}: no settings hint`);
    }
    // The content script drops the pill and the worker clears the badge on
    // any failure, not only on an empty answer.
    const contentSource = fs.readFileSync(
      path.resolve(__dirname, 'content/content-script.ts'),
      'utf8'
    );
    assert.ok(!contentSource.includes('response?.ok && !response.data'));
    const workerSource = fs.readFileSync(
      path.resolve(__dirname, 'background/service-worker.ts'),
      'utf8'
    );
    assert.ok(workerSource.includes('status: outcome.status'));
    assert.ok(
      workerSource.includes('await updateActionBadge(tabId, null, isLatest)')
    );
    console.log(
      '  ✅ [Lookup error states and stale pill clearing (#1300)] Verified'
    );
  }

  // A 429 holds lookups until the server's Retry-After has passed, the panel says how
  // long, and the version header comes from the manifest (DOS/Rate#1466).
  {
    const {
      parseRetryAfterSeconds,
      rateLimitedUntilMs,
      cooldownSecondsLeft,
      DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS,
      MAX_RATE_LIMIT_COOLDOWN_SECONDS,
      LookupCooldown,
      RateLimitRetry,
      MAX_RATE_LIMIT_AUTO_RETRIES,
    } = await import('./rate-limit.js');
    const now = Date.parse('2026-10-30T10:00:00Z');
    assert.equal(parseRetryAfterSeconds('60', now), 60);
    assert.equal(parseRetryAfterSeconds(' 5 ', now), 5);
    assert.equal(
      parseRetryAfterSeconds('Fri, 30 Oct 2026 10:01:30 GMT', now),
      90
    );
    assert.equal(
      parseRetryAfterSeconds('Fri, 30 Oct 2026 09:00:00 GMT', now),
      0
    );
    assert.equal(
      parseRetryAfterSeconds('999999', now),
      MAX_RATE_LIMIT_COOLDOWN_SECONDS
    );
    assert.equal(parseRetryAfterSeconds('0000120', now), 120);
    assert.equal(
      parseRetryAfterSeconds('1234567', now),
      MAX_RATE_LIMIT_COOLDOWN_SECONDS
    );
    for (const bad of [null, undefined, '', 'soon', '-5', '1.5']) {
      assert.equal(parseRetryAfterSeconds(bad, now), null, String(bad));
    }

    // Parameterized options (#2590): defaults [0, 600] vs observation-client bounds.
    const obsRetryOptions = {
      minSeconds: 1,
      maxSeconds: 3600,
      maxLength: 128,
    };
    assert.equal(parseRetryAfterSeconds('0', now), 0);
    assert.equal(parseRetryAfterSeconds('0', now, obsRetryOptions), 1);
    assert.equal(parseRetryAfterSeconds('60', now, obsRetryOptions), 60);
    assert.equal(
      parseRetryAfterSeconds('9999', now),
      MAX_RATE_LIMIT_COOLDOWN_SECONDS
    );
    assert.equal(parseRetryAfterSeconds('9999', now, obsRetryOptions), 3600);
    assert.equal(parseRetryAfterSeconds('1200', now, obsRetryOptions), 1200);

    // maxLength applies after trimming; default allows arbitrary length.
    assert.equal(
      parseRetryAfterSeconds('1'.repeat(129), now),
      MAX_RATE_LIMIT_COOLDOWN_SECONDS
    );
    assert.equal(
      parseRetryAfterSeconds('1'.repeat(129), now, obsRetryOptions),
      null
    );
    assert.equal(
      parseRetryAfterSeconds('1'.repeat(128), now, obsRetryOptions),
      3600
    );
    assert.equal(
      parseRetryAfterSeconds(`  ${'9'.repeat(128)}  `, now, obsRetryOptions),
      3600
    );
    assert.equal(
      parseRetryAfterSeconds(`  ${'9'.repeat(129)}  `, now, obsRetryOptions),
      null
    );

    // Past and future HTTP dates across both option sets.
    assert.equal(
      parseRetryAfterSeconds(
        'Fri, 30 Oct 2026 09:00:00 GMT',
        now,
        obsRetryOptions
      ),
      1
    );
    assert.equal(
      parseRetryAfterSeconds(
        'Fri, 30 Oct 2026 10:01:30 GMT',
        now,
        obsRetryOptions
      ),
      90
    );
    assert.equal(
      parseRetryAfterSeconds('Fri, 30 Oct 2026 10:30:00 GMT', now),
      MAX_RATE_LIMIT_COOLDOWN_SECONDS
    );
    assert.equal(
      parseRetryAfterSeconds(
        'Fri, 30 Oct 2026 10:30:00 GMT',
        now,
        obsRetryOptions
      ),
      1800
    );
    assert.equal(
      parseRetryAfterSeconds(
        'Fri, 30 Oct 2026 12:00:00 GMT',
        now,
        obsRetryOptions
      ),
      3600
    );
    for (const bad of [null, undefined, '', 'soon', '-5', '1.5']) {
      assert.equal(
        parseRetryAfterSeconds(bad, now, obsRetryOptions),
        null,
        `obs:${String(bad)}`
      );
    }
    assert.equal(rateLimitedUntilMs('60', now), now + 60_000);
    assert.equal(
      rateLimitedUntilMs(null, now),
      now + DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS * 1000
    );
    assert.equal(cooldownSecondsLeft(now + 30_500, now), 31);
    assert.equal(cooldownSecondsLeft(now - 1, now), 0);
    assert.equal(cooldownSecondsLeft(undefined, now), 0);

    // The shared cooldown, with a fake clock and a fake session store.
    {
      let clock = now;
      let stored: unknown;
      const store = {
        get: async () => stored,
        set: async (v: number) => {
          stored = v;
        },
      };
      const cooldown = new LookupCooldown(store, () => clock);
      assert.equal(await cooldown.secondsLeft(), 0);
      assert.equal(await cooldown.hold('60'), 60);
      assert.equal(stored, now + 60_000);
      // A later, shorter Retry-After never shortens the wait.
      assert.equal(await cooldown.hold('1'), 60);
      // A stale stored value read during the wait never clears it.
      stored = 0;
      assert.equal(await cooldown.secondsLeft(), 60);
      // A restarted worker (new instance) picks the wait up from the store.
      stored = now + 30_000;
      const restarted = new LookupCooldown(store, () => clock);
      assert.equal(await restarted.secondsLeft(), 30);
      // The wait ends.
      clock = now + 61_000;
      assert.equal(await cooldown.secondsLeft(), 0);
      // A deadline beyond the cap (a clock moved back, a corrupt value) is dropped.
      stored = clock + 3_600_000;
      assert.equal(
        await new LookupCooldown(store, () => clock).secondsLeft(),
        0
      );
      // Another server: no wait.
      await cooldown.hold('120');
      await cooldown.clear();
      assert.equal(stored, 0);
      assert.equal(await cooldown.secondsLeft(), 0);
      // A failing store never blocks lookups.
      const broken = new LookupCooldown(
        {
          get: async () => {
            throw new Error('no session');
          },
          set: async () => {
            throw new Error('no session');
          },
        },
        () => clock
      );
      assert.equal(await broken.hold('60'), 60);
      assert.equal(await broken.secondsLeft(), 60);

      // A store read that began before clear() never brings the cleared wait back.
      let release: (v: unknown) => void = () => {};
      const slow = new LookupCooldown(
        {
          get: () => new Promise((resolve) => (release = resolve)),
          set: async () => {},
        },
        () => clock
      );
      const pending = slow.secondsLeft();
      await slow.clear();
      release(clock + 60_000);
      assert.equal(await pending, 0);
    }

    // The pill's retry after a 429, with fake timers.
    {
      const planned = new Map<number, () => void>();
      let nextHandle = 1;
      const timers = {
        set: (run: () => void) => {
          planned.set(nextHandle, run);
          return nextHandle++;
        },
        clear: (handle: unknown) => {
          planned.delete(handle as number);
        },
      };
      const fire = () => {
        const runs = [...planned.values()];
        planned.clear();
        runs.forEach((run) => run());
      };
      const retried: string[] = [];
      const limited = { ok: false, status: 429, retryAfterSeconds: 60 };
      const retry = new RateLimitRetry(timers);

      // Product A is limited; the page moves to B before the wait ends: no retry of B.
      retry.track('A');
      assert.equal(
        retry.after('A', limited, () => retried.push('A')),
        61_000
      );
      retry.track('B');
      assert.equal(planned.size, 0);
      fire();
      assert.deepEqual(retried, []);

      // Retry-After: 0 (or a past date) still retries, one second later.
      assert.equal(
        retry.after('B', { ...limited, retryAfterSeconds: 0 }, () =>
          retried.push('B')
        ),
        1_000
      );
      fire();
      assert.deepEqual(retried, ['B']);

      // A server that keeps answering 429 gets a bounded number of retries.
      for (let i = 1; i < MAX_RATE_LIMIT_AUTO_RETRIES; i += 1) {
        assert.ok(retry.after('B', limited, () => retried.push('B')));
        fire();
      }
      assert.equal(retried.length, MAX_RATE_LIMIT_AUTO_RETRIES);
      assert.equal(
        retry.after('B', limited, () => retried.push('B')),
        null
      );
      assert.equal(planned.size, 0);
      // An answer that is not a 429 resets the count.
      assert.equal(
        retry.after('B', { ok: true }, () => {}),
        null
      );
      assert.ok(retry.after('B', limited, () => retried.push('B')));
      // A late answer for an earlier product plans nothing.
      assert.equal(
        retry.after('A', limited, () => retried.push('A')),
        null
      );
    }

    const { renderLookupErrorHtml } = await import('./sidepanel/panel-view.js');
    const waiting = renderLookupErrorHtml('rate_limited', 'iPhone 16', 42);
    assert.ok(waiting.includes('hãy thử lại sau 42\u00a0giây'), waiting);
    assert.ok(waiting.includes('data-action="retry"'));
    // No wait known, or another failure: the plain message.
    assert.ok(
      renderLookupErrorHtml('rate_limited', null, 0).includes(
        'hãy thử lại sau một lát'
      )
    );
    assert.ok(!renderLookupErrorHtml('server', null, 42).includes('42'));

    const workerSource = fs.readFileSync(
      path.resolve(__dirname, 'background/service-worker.ts'),
      'utf8'
    );
    assert.ok(!workerSource.includes("'X-Rate-Extension-Version': '2.0.0'"));
    const allVersionHeaders =
      workerSource.match(/'X-Rate-Extension-Version'\s*:/g) ?? [];
    const unifiedVersionHeaders =
      workerSource.match(
        /'X-Rate-Extension-Version'\s*:\s*EXTENSION_VERSION\s*(?=,|\}|$)/gm
      ) ?? [];
    assert.equal(unifiedVersionHeaders.length, 3);
    assert.equal(allVersionHeaders.length, unifiedVersionHeaders.length);
    assert.ok(
      !/getManifest\(\)\?\.version\s*\|\|\s*['"]\d+\.\d+\.\d+['"]/.test(
        workerSource
      )
    );
    // The observation client's requests carry it too (DOS/Rate#1606): each
    // of its fetches takes this.headers(...), which sets the version.
    {
      const clientSource = fs.readFileSync(
        path.resolve(__dirname, 'background/observation-client.ts'),
        'utf8'
      );
      assert.equal(
        (clientSource.match(/this\.deps\.fetch\(/g) ?? []).length,
        (clientSource.match(/headers: this\.headers\(/g) ?? []).length
      );
      assert.ok(
        clientSource.includes(
          "'X-Rate-Extension-Version': this.deps.extensionVersion"
        )
      );
    }
    assert.ok(workerSource.includes('chrome.runtime.getManifest().version'));
    // The cooldown is checked before any fetch, and a 429 sets it from Retry-After.
    const requestLookupBody = workerSource.slice(
      workerSource.indexOf('async function requestLookup('),
      workerSource.indexOf('async function fetchExtensionLookup(')
    );
    const cooldownCheck = requestLookupBody.indexOf(
      'await lookupCooldown.secondsLeft()'
    );
    assert.ok(cooldownCheck >= 0);
    assert.ok(cooldownCheck < requestLookupBody.indexOf('await fetch('));
    // No crowd signal while lookups wait; another server clears the wait; the pill
    // looks the product up again once the wait is over.
    const crowdBody = workerSource.slice(
      workerSource.indexOf('async function maybeSendOptInCrowdSignal('),
      workerSource.indexOf(
        'await fetch(',
        workerSource.indexOf('async function maybeSendOptInCrowdSignal(')
      )
    );
    // Checked again right before the POST: a 429 may come back while settings load.
    const lastCrowdCheck = crowdBody.lastIndexOf(
      'await lookupCooldown.secondsLeft()'
    );
    assert.ok(lastCrowdCheck > crowdBody.indexOf('await getSettings()'));
    // Only another server clears the wait.
    assert.ok(
      /if \(nextSettings\.apiBaseUrl !== \(await getSettings\(\)\)\.apiBaseUrl\) \{\s*await lookupCooldown\.clear\(\);/.test(
        workerSource
      )
    );
    const contentScript = fs.readFileSync(
      path.resolve(__dirname, 'content/content-script.ts'),
      'utf8'
    );
    assert.ok(contentScript.includes('rateLimitRetry.track(signature)'));
    assert.ok(
      contentScript.includes('rateLimitRetry.after(signature, response')
    );
    assert.ok(
      requestLookupBody.includes("response.headers.get('Retry-After')")
    );
    // Each failure the panel sees carries the wait.
    assert.equal(
      (
        workerSource.match(/retryAfterSeconds: outcome\.retryAfterSeconds/g) ??
        []
      ).length,
      3
    );
    for (const locale of ['vi', 'en']) {
      const messages = JSON.parse(
        fs.readFileSync(
          path.resolve(__dirname, `_locales/${locale}/messages.json`),
          'utf8'
        )
      ) as Record<
        string,
        { message: string; placeholders?: Record<string, unknown> }
      >;
      assert.ok(
        messages.lookupErrorRateLimitedWait?.message.includes('$SECONDS$'),
        locale
      );
      assert.deepEqual(
        Object.keys(messages.lookupErrorRateLimitedWait?.placeholders ?? {}),
        ['seconds']
      );
      assert.ok(
        !/ít phút|few minutes/.test(messages.lookupErrorRateLimited!.message),
        locale
      );
    }
    console.log(
      '  ✅ [Retry-After cooldown, wait message and manifest version (#1466)] Verified'
    );
  }

  // An unknown risk score reads as no data, never as 0, the lowest risk: no analysed
  // review (#1258) or no DOSafe score (#1465). Both side panel spots use it.
  {
    const { riskScoreText } = await import('./sidepanel/panel-view.js');
    const { t } = await import('./i18n.js');
    for (const missing of [null, undefined]) {
      assert.equal(riskScoreText(missing), t('reviewRiskNoData'));
      assert.notEqual(riskScoreText(missing), '0');
    }
    assert.equal(riskScoreText(0), '0');
    assert.equal(riskScoreText(45), '45');
    const panelSource = fs.readFileSync(
      path.join(__dirname, 'sidepanel/sidepanel.ts'),
      'utf8'
    );
    const panelViewSource1465 = fs.readFileSync(
      path.join(__dirname, 'sidepanel/panel-view.ts'),
      'utf8'
    );
    const combinedPanelSource1465 = `${panelSource}\n${panelViewSource1465}`;
    assert.ok(
      !/formatSafeNumber\([a-z]+\.dosafe_risk_score/.test(
        combinedPanelSource1465
      )
    );
    assert.equal(
      (
        combinedPanelSource1465.match(
          /riskScoreText\([a-z]+\.dosafe_risk_score\b/g
        ) ?? []
      ).length,
      2
    );
    console.log(
      '  ✅ [Unknown DOSafe and review risk read as no data (#1465)] Verified'
    );
  }

  // A store with no data to score has no trust number: not "0/100", and it sorts
  // last (DOS/Rate#1484).
  {
    const { sortMerchantTrustFeed, trustText } =
      await import('./sidepanel/panel-view.js');
    const { t } = await import('./i18n.js');
    assert.equal(trustText(null), t('merchantTrustNoData'));
    assert.equal(trustText(undefined), t('merchantTrustNoData'));
    assert.ok(!trustText(null).includes('/100'));
    assert.ok(trustText(0).includes('0/100'));
    assert.ok(trustText(87).includes('87/100'));
    const panelSource = fs.readFileSync(
      path.join(__dirname, 'sidepanel/sidepanel.ts'),
      'utf8'
    );
    const viewSource = fs.readFileSync(
      path.join(__dirname, 'sidepanel/panel-view.ts'),
      'utf8'
    );
    assert.ok(!/formatSafeNumber\(m\.trust_score/.test(panelSource));
    assert.ok(!/formatSafeNumber\(m\.trust_score/.test(viewSource));
    assert.ok(
      panelSource.includes('renderMerchantTrustDirectoryCardHtml(allMerchants,')
    );
    assert.ok(/trustText\(m\.trust_score\b/.test(viewSource));
    assert.ok(
      viewSource.includes('sortMerchantTrustFeed(merchants, platform)')
    );
    const sortedNullLast = sortMerchantTrustFeed([
      {
        id: 'unknown',
        platform: 'shopee',
        name: 'Unknown Store',
        slug: 'unknown',
        is_official: false,
        dosafe_risk_score: null,
        review_risk_score: null,
        risk_score: null,
        trust_score: null,
        product_count: 500,
      },
      {
        id: 'zero',
        platform: 'shopee',
        name: 'Zero Score Store',
        slug: 'zero',
        is_official: false,
        dosafe_risk_score: 100,
        review_risk_score: 100,
        risk_score: 100,
        trust_score: 0,
        product_count: 1,
      },
    ]);
    assert.deepEqual(
      sortedNullLast.map((m) => m.id),
      ['zero', 'unknown']
    );
    assert.ok(panelSource.includes('merchant.trust_score == null'));
    assert.ok(
      /off\.merchant\.risk_score == null\s*\?\s*t\('offerCombinedRiskNoData'\)/.test(
        viewSource
      )
    );
    assert.ok(t('offerCombinedRiskNoData').length > 0);
    assert.equal(t('noDataYet').includes('/100'), false);
    console.log('  ✅ [Unknown trust score reads as no data (#1484)] Verified');
  }

  // Empty reviews and unknown ratings (DOS/Rate#1301)
  {
    const { ratingStarText, renderReviewCardHtml } =
      await import('./sidepanel/panel-view.js');
    const empty = renderReviewCardHtml(
      {
        total_analyzed: 0,
        authentic_pct: 100,
        suspicious_pct: 0,
        fake_pct: 0,
        pros: [],
        cons: [],
        ai_summary: null,
      },
      { user_rating_weighted: 0, average_rating: 0 }
    );
    assert.ok(empty.includes('Chưa có đánh giá'));
    assert.ok(!empty.includes('100%'), 'no percentage when nothing analysed');
    assert.ok(!empty.includes('★'), 'no star for an unknown rating');
    assert.ok(!empty.includes('0.0'));
    const filled = renderReviewCardHtml(
      {
        total_analyzed: 40,
        authentic_pct: 85,
        suspicious_pct: 10,
        fake_pct: 5,
        pros: [],
        cons: [],
        ai_summary: null,
      },
      { user_rating_weighted: 4.6, average_rating: 4.5 }
    );
    assert.ok(filled.includes('data-buyer-rating="true"'));
    assert.ok(filled.includes('data-buyer-rating-state="rated"'));
    assert.ok(filled.includes('data-buyer-stars="4.6"'));
    assert.ok(filled.includes('>4,6</span>'));
    assert.ok(filled.includes('85% (40 đánh giá)'));
    assert.equal(ratingStarText(0), null);
    assert.equal(ratingStarText(null), null);
    assert.equal(ratingStarText(4.75), '★ 4,8');
    assert.equal(ratingStarText(4.75, 'en'), '★ 4.8');
    console.log('  ✅ [Empty reviews and unknown ratings (#1301)] Verified');
  }

  // Vietnamese server text in an English or Czech panel (DOS/Rate#1374)
  {
    const { renderOffersCardHtml, renderReviewCardHtml } =
      await import('./sidepanel/panel-view.js');
    const {
      contentLangAttr,
      contentTextHtml,
      formatCatalogueEntry,
      isVietnameseText,
    } = await import('./i18n.js');
    const offerFor = (
      merchantName: string,
      price: number
    ): ExtensionOfferItem => ({
      id: merchantName,
      platform: 'shopee',
      title: merchantName,
      price_current: price,
      price_original: null,
      rating_star: 4.8,
      rating_count: 10,
      historical_sold: 0,
      url: 'https://shopee.vn/x-i.1.2',
      merchant: {
        id: `m-${merchantName}`,
        name: merchantName,
        is_official: false,
        risk_score: 12,
        dosafe_risk_score: 5,
        review_risk_score: null,
      },
    });
    const catalogues = readLocaleCatalogues();
    const viSummary =
      'Lần phân tích gần nhất (một nơi bán) đã xét 6 đánh giá: giữ lại 6 đánh giá thực chất và loại bỏ 0 đánh giá rác';
    const card = (summary: string) =>
      renderReviewCardHtml(
        {
          total_analyzed: 6,
          authentic_pct: 100,
          suspicious_pct: 0,
          fake_pct: 0,
          pros: [],
          cons: [],
          ai_summary: summary,
        },
        { user_rating_weighted: 4.8, average_rating: 4.8 }
      );
    assert.ok(isVietnameseText(viSummary));
    assert.ok(
      isVietnameseText('6.5h (Tai nghe) / 32h (Hộp sạc MagSafe USB-C)')
    );
    assert.ok(!isVietnameseText('6.1" Super Retina XDR OLED'));
    assert.ok(!isVietnameseText('Ověřené recenze, dvě nabídky, žádné'));
    // Acute-only Vietnamese is recognised by its words.
    assert.ok(isVietnameseText('Camera kép 12 MP'));
    assert.ok(isVietnameseText('Giá khá cao, máy nóng.'));
    assert.ok(!isVietnameseText('Pokémon Nestlé edition'));
    assert.ok(!isVietnameseText('MUA reviewers praise the camera'));

    // Vietnamese panel (no chrome.i18n): the summary is shown, unmarked.
    assert.ok(card(viSummary).includes(viSummary));
    assert.equal(contentLangAttr('Sạc nhanh 35W'), '');

    const globalWithChrome = globalThis as { chrome?: unknown };
    const previousChrome = globalWithChrome.chrome;
    try {
      for (const locale of ['en'] as const) {
        globalWithChrome.chrome = {
          i18n: {
            getMessage: (name: string, subs?: string[]) => {
              const entry = catalogues[locale][name];
              return entry ? formatCatalogueEntry(entry, subs ?? []) : '';
            },
          },
        };
        const html = card(viSummary);
        assert.ok(!html.includes('Lần phân tích'), `${locale}: no vi summary`);
        assert.match(html, /100\s?%/, `${locale}: the genuine share stays`);
        // Whatever it looks like: the server only writes Vietnamese ones.
        for (const other of ['Pin tốt.', 'Most buyers praise the battery.']) {
          assert.ok(!card(other).includes(other), `${locale}: ${other}`);
        }
        assert.equal(contentLangAttr('Sạc nhanh 35W'), ' lang="vi"');
        assert.equal(contentLangAttr('A18 chip, 6-core GPU'), '');
        // Store names in the offers card are marked, English ones are not.
        const offersHtml = renderOffersCardHtml([
          offerFor('Hoàng Hà Mobile', 20_000_000),
          offerFor('Apple Flagship Store', 21_000_000),
        ]);
        assert.ok(
          offersHtml.includes('<span lang="vi">Hoàng Hà Mobile</span>')
        );
        assert.ok(!offersHtml.includes('<span lang="vi">Apple Flagship'));
        assert.equal(
          contentTextHtml('Đáy <giá>'),
          '<span lang="vi">Đáy &lt;giá&gt;</span>',
          'still escaped'
        );
      }
      // A Vietnamese panel through chrome.i18n marks nothing and hides nothing.
      globalWithChrome.chrome = {
        i18n: {
          getMessage: (name: string, subs?: string[]) => {
            const entry = catalogues.vi[name];
            return entry ? formatCatalogueEntry(entry, subs ?? []) : '';
          },
        },
      };
      assert.ok(card(viSummary).includes(viSummary));
      assert.equal(contentTextHtml('Hoàng Hà Mobile'), 'Hoàng Hà Mobile');
    } finally {
      globalWithChrome.chrome = previousChrome;
    }
    console.log(
      '  ✅ [Vietnamese server text in an en panel (#1374)] Verified'
    );
  }

  // Vietnamese labels and accessible names (DOS/Rate#1302)
  {
    const { buildPillAriaLabel } = await import('./verdict-display.js');
    const panelHtml = fs.readFileSync(
      path.resolve(__dirname, 'sidepanel/sidepanel.html'),
      'utf8'
    );
    const panelSource = fs.readFileSync(
      path.resolve(__dirname, 'sidepanel/sidepanel.ts'),
      'utf8'
    );
    const viewSource = fs.readFileSync(
      path.resolve(__dirname, 'sidepanel/panel-view.ts'),
      'utf8'
    );
    for (const english of [
      'Rate.vn Intelligence',
      'Dual Risk Score',
      'Trust Score',
      'Trust ${',
      'Fake Sale',
      '[Mall]',
      'Rate API BFF',
      'Rủi ro shop',
      'Opt-In',
      'Điểm User',
    ]) {
      for (const [name, text] of [
        ['sidepanel.html', panelHtml],
        ['sidepanel.ts', panelSource],
        ['panel-view.ts', viewSource],
      ] as const) {
        assert.ok(!text.includes(english), `${name} still says "${english}"`);
      }
    }
    const viCatalogue = fs.readFileSync(
      path.resolve(__dirname, '_locales/vi/messages.json'),
      'utf8'
    );
    for (const english of ['Rate.vn Intelligence', 'Trust Score', 'Opt-In']) {
      assert.ok(!viCatalogue.includes(english), `vi still says "${english}"`);
    }
    assert.equal(
      readLocaleCatalogues().vi.merchantTrustScore?.message,
      'Điểm tin cậy'
    );
    assert.ok(panelSource.includes("t('merchantTrustScore')"));
    assert.ok(
      /<div id="panel-root" aria-live="polite">/.test(panelHtml),
      'results are announced'
    );
    const quickInput = panelHtml.slice(
      panelHtml.indexOf('id="inp-quick-query"'),
      panelHtml.indexOf('/>', panelHtml.indexOf('id="inp-quick-query"'))
    );
    assert.ok(
      /data-i18n-aria-label="[^"]+"/.test(quickInput),
      'quick lookup is labelled'
    );
    const pillLabel = buildPillAriaLabel(
      'Giá thấp bất thường',
      'Đáy thị trường: 20.000.000 ₫'
    );
    assert.ok(pillLabel.includes('Giá thấp bất thường'), 'verdict is spoken');
    assert.ok(pillLabel.includes('Mở bảng phân tích giá'));
    const pillViewSource = fs.readFileSync(
      path.resolve(__dirname, 'content/trust-pill-view.ts'),
      'utf8'
    );
    assert.ok(
      /buildPillAriaLabel\(\s*verdict\.label,\s*cheaperSummary,\s*\[/.test(
        pillViewSource
      ) &&
        pillViewSource.includes('aria-label="${escapeHtml(view.ariaLabel)}"'),
      'the pill names its verdict and visible details'
    );
    console.log(
      '  ✅ [Vietnamese labels and accessible names (#1302)] Verified'
    );
  }

  // vi and en through chrome.i18n (DOS/Rate#1304)
  {
    const catalogues = readLocaleCatalogues();
    const viKeys = Object.keys(catalogues.vi).sort();
    const placeholderShape = (entry: LocaleMessage) =>
      JSON.stringify(
        Object.entries(entry.placeholders ?? {})
          .map(([name, p]) => [name, p.content])
          .sort()
      );
    const usedPlaceholders = (message: string) =>
      [...message.matchAll(/\$([A-Za-z0-9_@]+)\$/g)]
        .map((m) => m[1]!.toLowerCase())
        .sort();
    for (const [locale, catalogue] of Object.entries(catalogues)) {
      assert.deepEqual(
        Object.keys(catalogue).sort(),
        viKeys,
        `${locale} has the same keys as vi`
      );
      for (const [key, entry] of Object.entries(catalogue)) {
        assert.ok(entry.message.trim(), `${locale}.${key} is empty`);
        assert.ok(
          !/[\u2013\u2014]/.test(entry.message),
          `${locale}.${key} has an en or em dash`
        );
        assert.equal(
          placeholderShape(entry),
          placeholderShape(catalogues.vi[key]!),
          `${locale}.${key} placeholders match vi`
        );
        assert.deepEqual(
          [...new Set(usedPlaceholders(entry.message))],
          Object.keys(entry.placeholders ?? {}).sort(),
          `${locale}.${key} uses each placeholder it defines`
        );
      }
    }
    // Chrome store limits for the localised manifest fields.
    for (const [locale, catalogue] of Object.entries(catalogues)) {
      assert.ok(catalogue.extName!.message.length <= 75, `${locale} extName`);
      assert.ok(
        catalogue.extDescription!.message.length <= 132,
        `${locale} extDescription`
      );
    }
    const manifestText = fs.readFileSync(
      path.resolve(__dirname, '../manifest.json'),
      'utf8'
    );
    const manifest = JSON.parse(manifestText) as {
      default_locale?: string;
      description?: string;
      action?: { default_title?: string };
    };
    assert.equal(manifest.default_locale, 'vi');
    assert.equal(manifest.description, '__MSG_extDescription__');
    assert.equal(manifest.action?.default_title, '__MSG_actionTitle__');
    for (const m of manifestText.matchAll(/__MSG_(\w+)__/g)) {
      assert.ok(m[1]! in catalogues.vi, `manifest uses unknown ${m[1]}`);
    }

    // Every data-i18n* key in the side panel page exists.
    const html = fs.readFileSync(
      path.resolve(__dirname, 'sidepanel/sidepanel.html'),
      'utf8'
    );
    const htmlKeys = [...html.matchAll(/data-i18n[\w-]*="([^"]+)"/g)].map(
      (m) => m[1]!
    );
    assert.ok(htmlKeys.length >= 10);
    for (const key of htmlKeys) {
      assert.ok(key in catalogues.vi, `sidepanel.html uses unknown ${key}`);
    }

    // Every t('key') / tHtml('key') in src names a real message.
    const sourceFiles = listExtensionSourceFiles();
    for (const file of sourceFiles) {
      if (file.endsWith('test-extension-pipeline.ts')) continue;
      const text = fs.readFileSync(file, 'utf8');
      for (const m of text.matchAll(/\btHtml?\(\s*'([A-Za-z0-9_]+)'/g)) {
        assert.ok(m[1]! in catalogues.vi, `${file} uses unknown ${m[1]}`);
      }
    }

    // No hard-coded Vietnamese user-visible text is left in src: comments
    // and this test are skipped, and the allowlist holds only text that
    // parses store pages and is never shown.
    const VIETNAMESE_LETTER =
      /[àáâãèéêìíòóôõùúýăđĩũơưÀÁÂÃÈÉÊÌÍÒÓÔÕÙÚÝĂĐĨŨƠƯẠ-ỹ]/;
    const ALLOWED_VIETNAMESE: Array<[file: string, fragment: string]> = [
      // Strips "| Thế Giới Di Động" style store suffixes from page titles.
      ['extractors/ecommerce-detector.ts', 'Thế\\s*Giới\\s*Di\\s*Động'],
    ];
    const offenders: string[] = [];
    for (const file of sourceFiles) {
      const rel = path.relative(__dirname, file).replace(/\\/g, '/');
      if (rel === 'test-extension-pipeline.ts') continue;
      const lines = fs
        .readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ''))
        .replace(/<!--[\s\S]*?-->/g, (block) => block.replace(/[^\n]/g, ''))
        .split('\n');
      lines.forEach((raw, index) => {
        const line = raw.replace(/(^|\s)\/\/.*$/, '');
        if (!VIETNAMESE_LETTER.test(line)) return;
        if (
          ALLOWED_VIETNAMESE.some(
            ([allowedFile, fragment]) =>
              rel === allowedFile && line.includes(fragment)
          )
        ) {
          return;
        }
        offenders.push(`${rel}:${index + 1}: ${line.trim()}`);
      });
    }
    assert.deepEqual(offenders, [], 'Vietnamese text belongs in _locales');

    // Without chrome.i18n the helper falls back to the vi catalogue, with
    // its placeholders filled; with it, the browser's language wins.
    const { t, tHtml, formatCatalogueEntry } = await import('./i18n.js');
    assert.equal(t('offerOutOfStock'), 'Hết hàng');
    assert.equal(
      t('pillCheaperAt', [3, '1.000.000 ₫']),
      'Rẻ hơn tại 3 nơi (-1.000.000 ₫)'
    );
    assert.equal(
      tHtml('noProductBody', ['<b>A</b>', '<b>B</b>', '<b>C</b>']),
      'Hãy mở một trang chi tiết sản phẩm trên <b>A</b> hoặc <b>B</b>, hoặc dán link/tên máy vào ô <b>C</b> phía trên.'
    );
    assert.equal(
      formatCatalogueEntry(catalogues.en.reviewAuthenticValue!, ['85', '40']),
      '85% (reviews: 40)'
    );
    const globalWithChrome = globalThis as { chrome?: unknown };
    const previousChrome = globalWithChrome.chrome;
    globalWithChrome.chrome = {
      i18n: {
        getMessage: (name: string, subs?: string[]) =>
          name === 'offerOutOfStock'
            ? 'Out of stock'
            : name === 'pillMarketLow'
              ? `Market low: ${subs?.[0]}`
              : '',
      },
    };
    try {
      assert.equal(t('offerOutOfStock'), 'Out of stock');
      assert.equal(t('pillMarketLow', ['5 ₫']), 'Market low: 5 ₫');
      // An unknown message in the browser still shows the vi text.
      assert.equal(t('offerDiscontinued'), 'Ngừng bán');
      assert.equal(
        tHtml('offerOutOfStock', []),
        'Out of stock',
        'tHtml goes through chrome.i18n too'
      );
    } finally {
      globalWithChrome.chrome = previousChrome;
    }
    console.log('  ✅ [vi and en through chrome.i18n (#1304)] Verified');
  }

  // The verdict label and explanation in the extension's language, from the
  // server's message key and params (DOS/Rate#1326).
  {
    const catalogues = readLocaleCatalogues();
    const { formatCatalogueEntry } = await import('./i18n.js');
    const { VERDICT_MESSAGES, verdictTexts } =
      await import('./verdict-display.js');
    const mkOffer = (id: string, price: number) =>
      ({
        id,
        platform: 'shopee',
        url: 'https://example.test/1326/' + id,
        price_current: price,
        price_original: null,
        merchant: {
          id: 'm-' + id,
          name: 'Shop ' + id,
          risk_score: 5,
          is_official: true,
        },
      }) as never;
    const offers = [
      mkOffer('a', 20_000_000),
      mkOffer('b', 21_000_000),
      mkOffer('c', 22_000_000),
    ];
    const judge = (
      overrides: Partial<Parameters<typeof evaluateExtensionPriceVerdict>[0]>
    ) =>
      evaluateExtensionPriceVerdict({
        isAccessory: false,
        accessoryReason: null,
        isAmbiguousVariant: false,
        observedPrice: null,
        observedOriginalPrice: null,
        offers,
        priceHistory: null,
        ...overrides,
      });
    const keywordGate = detectAccessoryOrJunk({
      title: 'Ốp lưng silicon chống sốc cho iPhone 16 Pro Max',
      price: 89_000,
    });
    const floorGate = detectAccessoryOrJunk({
      title: 'Điện thoại Apple iPhone 16 128GB',
      price: 50_000,
    });
    const serverAssessments = [
      judge({ isAccessory: true }),
      judge({
        isAccessory: true,
        accessoryReason: keywordGate.reason,
        accessoryMessage: keywordGate.message,
      }),
      judge({
        isAccessory: true,
        accessoryReason: floorGate.reason,
        accessoryMessage: floorGate.message,
      }),
      judge({ observedPrice: 21_000_000, isAmbiguousVariant: true }),
      judge({ observedPrice: 5_000_000 }),
      judge({ observedPrice: 21_000_000, offers: [] }),
      judge({ observedPrice: 21_500_000, observedOriginalPrice: 26_000_000 }),
      judge({ observedPrice: 20_000_000 }),
      judge({ observedPrice: 23_000_000 }),
      judge({ observedPrice: 21_200_000 }),
      judge({
        observedPrice: 18_000_000,
        observedTitle:
          '(kích t12) Điện thoại Samsung Galaxy S25 Ultra 12/256GB - Hàng Chính Hãng',
      }),
      judge({
        observedPrice: 18_000_000,
        offers: [],
        observedTitle:
          '(kích t12) Điện thoại Samsung Galaxy S25 Ultra 12/256GB - Hàng Chính Hãng',
      }),
    ];
    const seenKeys = new Set<string>();
    for (const assessment of serverAssessments) {
      assert.ok(assessment.messageKey, `${assessment.badgeLabel} has a key`);
      seenKeys.add(assessment.messageKey!);
      // The vi catalogue filled with the params is the server's own text.
      assert.deepEqual(
        verdictTexts(assessment),
        { label: assessment.badgeLabel, explanation: assessment.explanation },
        `vi text for ${assessment.messageKey}`
      );
    }
    assert.deepEqual(
      [...seenKeys].sort(),
      Object.keys(VERDICT_MESSAGES).sort(),
      'every server key is rendered and tested'
    );

    // Every locale has each message with one placeholder per param.
    const placeholderCount = (key: string, locale: 'vi' | 'en') =>
      Object.keys(catalogues[locale][key]?.placeholders ?? {}).length;
    for (const spec of Object.values(VERDICT_MESSAGES)) {
      for (const locale of ['vi', 'en'] as const) {
        assert.ok(catalogues[locale][spec.label], `${locale}.${spec.label}`);
        assert.ok(
          catalogues[locale][spec.explanation],
          `${locale}.${spec.explanation}`
        );
        assert.equal(
          placeholderCount(spec.label, locale),
          spec.labelParams.length
        );
        assert.equal(
          placeholderCount(spec.explanation, locale),
          spec.explanationParams.length
        );
      }
    }

    // With an English browser the verdict reads in English.
    const globalWithChrome = globalThis as { chrome?: unknown };
    const previousChrome = globalWithChrome.chrome;
    const useLocale = (locale: 'en') => {
      globalWithChrome.chrome = {
        i18n: {
          getMessage: (name: string, subs?: string[]) => {
            const entry = catalogues[locale][name];
            return entry ? formatCatalogueEntry(entry, subs ?? []) : '';
          },
        },
      };
    };
    const above = serverAssessments[8]!;
    const fake = serverAssessments[6]!;
    const keyword = serverAssessments[1]!;
    const nonNew = serverAssessments[10]!;
    try {
      useLocale('en');
      assert.deepEqual(verdictTexts(above), {
        label: 'Above market +9.5%',
        explanation:
          'The price shown (23,000,000 ₫) is about 9.5% above the market median (21,000,000 ₫), but the store shows no inflated list price.',
      });
      assert.equal(verdictTexts(fake).label, 'Fake discount alert');
      assert.ok(verdictTexts(fake).explanation.includes('(-17.3%)'));
      assert.equal(
        verdictTexts(keyword).explanation,
        'The product title contains the accessory or part keyword "ốp lưng".'
      );
      assert.deepEqual(verdictTexts(nonNew), {
        label: 'Activated / Non-new unit',
        explanation:
          'This listing shows signs of an already-activated or non-new unit (18,000,000 ₫), so it is not compared directly against the new-unit price floor (new-unit median: 21,000,000 ₫).',
      });
    } finally {
      globalWithChrome.chrome = previousChrome;
    }

    // An older server, an unknown key or a bad value keeps the server text.
    const serverText = {
      badgeLabel: 'Nhãn từ máy chủ',
      explanation: 'Giải thích từ máy chủ',
    };
    const asServer = {
      label: 'Nhãn từ máy chủ',
      explanation: 'Giải thích từ máy chủ',
    };
    assert.deepEqual(verdictTexts(serverText), asServer);
    assert.deepEqual(
      verdictTexts({ ...serverText, messageKey: 'new_verdict_kind' }),
      asServer
    );
    assert.deepEqual(
      verdictTexts({ ...serverText, messageKey: '__proto__' }),
      asServer
    );
    assert.deepEqual(
      verdictTexts({
        ...serverText,
        messageKey: 'fair_market',
        messageParams: { effectivePrice: '1' as never, marketMedianPrice: 2 },
      }),
      asServer
    );
    assert.deepEqual(
      verdictTexts({
        ...serverText,
        messageKey: 'above_market',
        messageParams: { effectivePrice: 1, marketMedianPrice: 2 },
      }),
      asServer,
      'a missing param keeps the server text'
    );
    assert.deepEqual(
      verdictTexts({ ...serverText, messageKey: 'genuine_deal' }),
      asServer
    );
    // Shown text is escaped where it is placed.
    const contentSource = fs.readFileSync(
      path.resolve(__dirname, 'content/content-script.ts'),
      'utf8'
    );
    const pillViewSource = fs.readFileSync(
      path.resolve(__dirname, 'content/trust-pill-view.ts'),
      'utf8'
    );
    const panelSource = fs.readFileSync(
      path.resolve(__dirname, 'sidepanel/sidepanel.ts'),
      'utf8'
    );
    assert.ok(
      pillViewSource.includes(
        '<span class="verdict-badge">${escapeHtml(view.verdictLabel)}</span>'
      )
    );
    // The panel marks a Vietnamese fallback label as such (DOS/Rate#1374).
    assert.ok(
      panelSource.includes('}">${contentTextHtml(verdict.label)}</span>')
    );
    assert.ok(
      panelSource.includes('${contentTextHtml(verdict.explanation)}</p>')
    );
    for (const text of [contentSource, pillViewSource, panelSource]) {
      assert.ok(!/assessment\.(badgeLabel|explanation)\b/.test(text));
    }

    // The request is unchanged: no locale or language leaves the extension
    // (DOS/Rate#1175).
    const workerSource = fs.readFileSync(
      path.resolve(__dirname, 'background/service-worker.ts'),
      'utf8'
    );
    // The lookup query is built in security-guards (DOS/Rate#1606).
    const guardsSource = fs.readFileSync(
      path.resolve(__dirname, 'security-guards.ts'),
      'utf8'
    );
    const sentParams = [
      ...new Set(
        [
          ...(workerSource + guardsSource).matchAll(
            /params\.set\(\s*'([^']+)'/g
          ),
        ].map((m) => m[1]!)
      ),
    ].sort();
    assert.deepEqual(sentParams, [
      'externalId',
      'mode',
      'originalPrice',
      'platform',
      'price',
      'selectedVariant',
      'shopId',
      'title',
      'url',
    ]);
    for (const file of listExtensionSourceFiles()) {
      if (file.endsWith('test-extension-pipeline.ts')) continue;
      const text = fs.readFileSync(file, 'utf8');
      assert.ok(
        !/getUILanguage|navigator\.languages?\b|Accept-Language/i.test(text),
        `${file} reads or sends the browser language`
      );
    }
    console.log(
      '  ✅ [Verdict text in the extension language (#1326)] Verified'
    );
  }

  // --- DOS/Rate#1606: stock, SKU and the v1 observation (read, not sent) ---
  {
    const det = await import('./extractors/ecommerce-detector.js');
    const guards = await import('./security-guards.js');
    assert.equal(
      det.stockStateFromAvailability('https://schema.org/InStock'),
      'in_stock'
    );
    assert.equal(
      det.stockStateFromAvailability('http://schema.org/OutOfStock'),
      'out_of_stock'
    );
    assert.equal(
      det.stockStateFromAvailability('LimitedAvailability'),
      'low_stock'
    );
    assert.equal(det.stockStateFromAvailability('PreOrder'), 'unknown');
    assert.equal(det.stockStateFromAvailability('in stock'), 'in_stock');
    assert.equal(det.stockStateFromAvailability('blue'), null);
    assert.equal(det.stockStateFromAvailability(42), null);
    assert.deepEqual(
      det.extractStockFromJsonLdOffers([
        { price: 1 },
        {
          availability: 'https://schema.org/InStock',
          inventoryLevel: { value: 7 },
        },
      ]),
      { stockState: 'in_stock', stockQty: 7 }
    );
    assert.deepEqual(
      det.extractStockFromJsonLdOffers({
        availability: 'OutOfStock',
        inventoryLevel: 9,
      }),
      { stockState: 'out_of_stock', stockQty: 0 }
    );
    assert.deepEqual(
      det.extractStockFromJsonLdOffers({
        availability: 'InStock',
        inventoryLevel: -3,
      }),
      { stockState: 'in_stock', stockQty: null }
    );
    assert.equal(
      det.extractSkuId(
        'lazada',
        'https://www.lazada.vn/products/iphone-i123-s456.html',
        null
      ),
      '456'
    );
    assert.equal(
      det.extractSkuId(
        'tiki',
        'https://tiki.vn/iphone-p123.html?spid=789',
        'X1'
      ),
      '789'
    );
    assert.equal(
      det.extractSkuId('shopee', 'https://shopee.vn/x-i.1.2', 'MDL-9'),
      'MDL-9'
    );
    assert.equal(
      det.extractSkuId('shopee', 'https://shopee.vn/x-i.1.2', 'a b'),
      null
    );
    assert.equal(
      det.extractSkuId('tiki', 'https://tiki.vn/x-p1.html?spid=abc', null),
      null
    );

    const signal = {
      platform: 'shopee' as const,
      canonicalUrl: 'https://shopee.vn/iphone-16-i.123.456',
      externalItemId: '456',
      externalShopId: '123',
      title: 'iPhone 16 128GB',
      selectedVariant: 'Đen',
      price: 19_990_000,
      originalPrice: 22_990_000,
      ratingStar: 4.9,
      ratingCount: 1000,
      skuId: '789',
      stockState: 'in_stock' as const,
      stockQty: 5,
      extractorSource: 'json_ld' as const,
    };
    const at = new Date('2026-11-04T10:00:00Z');
    const obs = guards.buildExtensionObservationV1(signal, at, '2.1.0');
    assert.deepEqual(obs, {
      schema_version: 1,
      marketplace: 'shopee',
      listing_url: 'https://shopee.vn/iphone-16-i.123.456',
      external_item_id: '456',
      external_shop_id: '123',
      sku_id: '789',
      variant_label: 'Đen',
      price_vnd: 19_990_000,
      list_price_vnd: 22_990_000,
      stock_state: 'in_stock',
      stock_qty: 5,
      observed_at: '2026-11-04T10:00:00.000Z',
      extractor: { source: 'json_ld', extension_version: '2.1.0' },
    });
    // No ratings in v1 (JOY approved dropping them).
    assert.ok(obs && !('rating_star' in obs) && !('ratingStar' in obs));
    assert.equal(
      guards.buildExtensionObservationV1(
        { ...signal, price: null },
        at,
        '2.1.0'
      ),
      null
    );
    assert.equal(
      guards.buildExtensionObservationV1(
        { ...signal, externalItemId: null },
        at,
        '2.1.0'
      ),
      null
    );
    // The sanitizer keeps only valid v1 fields.
    const dirty = guards.sanitizeExtensionProductSignal({
      ...signal,
      skuId: 'a b',
      stockState: 'lots' as never,
      stockQty: -1,
      extractorSource: 'api' as never,
    });
    assert.equal(dirty.skuId, null);
    assert.equal(dirty.stockState, 'unknown');
    assert.equal(dirty.stockQty, null);
    assert.equal(dirty.extractorSource, 'dom');
    // Neither the opt-in signal nor the lookup carries the new fields yet.
    const crowd = guards.buildCrowdIngestPayload(signal as never);
    for (const key of ['skuId', 'stockState', 'stockQty', 'extractorSource']) {
      assert.ok(!(key in crowd), key);
    }
    // The exact lookup query and opt-in payload, pinned: they are what the
    // disclosures describe.
    assert.equal(
      guards.buildLookupParams(signal, 'pill').toString(),
      'platform=shopee&url=https%3A%2F%2Fshopee.vn%2Fiphone-16-i.123.456&title=iPhone+16+128GB&mode=pill&externalId=456&shopId=123&selectedVariant=%C4%90en&price=19990000&originalPrice=22990000'
    );
    assert.equal(
      JSON.stringify(crowd),
      JSON.stringify({
        platform: 'shopee',
        externalItemId: '456',
        externalShopId: '123',
        url: 'https://shopee.vn/iphone-16-i.123.456',
        title: 'iPhone 16 128GB',
        selectedVariant: 'Đen',
        price: 19_990_000,
        originalPrice: 22_990_000,
        ratingStar: 4.9,
        ratingCount: 1000,
        userConsentOptIn: true,
      })
    );
    const workerSource = fs.readFileSync(
      path.resolve(__dirname, 'background/service-worker.ts'),
      'utf8'
    );
    assert.ok(!/stockState|skuId|stockQty|extractorSource/.test(workerSource));
    assert.ok(workerSource.includes('buildLookupParams(rawSignal, mode)'));
    // The opt-in sends v1 to the observation route, never the legacy crowd
    // ingest, and turning it off erases the install's id (DOS/Rate#1606).
    assert.ok(
      workerSource.includes('RATE_API_V1_ENDPOINTS.EXTENSION_OBSERVATION')
    );
    assert.ok(!workerSource.includes('EXTENSION_INGEST'));
    assert.ok(!workerSource.includes('buildCrowdIngestPayload'));
    assert.ok(
      /crowdContributeOptIn === false\)\s*\{\s*void observationClient\.forget\(\)/.test(
        workerSource
      )
    );
    // An opt-in given before v1 is not consent to it.
    assert.ok(
      workerSource.includes(
        'stored.crowdConsentVersion === OPT_IN_CONSENT_VERSION'
      )
    );

    // A long variant label is cut to 120 characters, not a lost observation.
    const longObs = guards.buildExtensionObservationV1(
      { ...signal, selectedVariant: 'Màu '.repeat(50) },
      at,
      '2.1.0'
    );
    assert.ok(longObs && longObs.variant_label!.length <= 120);

    // 65..128-char external_item_id passes while external_shop_id and sku_id stay at 64 (#1890).
    const retail120Slug = `iphone-16-pro-max-${'a'.repeat(102)}`;
    assert.equal(retail120Slug.length, 120);
    const retail120Obs = guards.buildExtensionObservationV1(
      {
        ...signal,
        platform: 'topzone',
        canonicalUrl: `https://www.topzone.vn/iphone/${retail120Slug}`,
        externalItemId: retail120Slug,
        externalShopId: null,
      },
      at,
      '2.1.0'
    );
    assert.equal(retail120Obs?.external_item_id, retail120Slug);

    const anphat128Id = `ap-${'a'.repeat(114)}-0123456789`;
    assert.equal(anphat128Id.length, 128);
    const anphat128Obs = guards.buildExtensionObservationV1(
      {
        ...signal,
        platform: 'anphatpc',
        canonicalUrl:
          'https://www.anphatpc.com.vn/laptop-apple-macbook-air-m5.html',
        externalItemId: anphat128Id,
        externalShopId: null,
      },
      at,
      '2.1.0'
    );
    assert.equal(anphat128Obs?.external_item_id, anphat128Id);

    assert.equal(
      guards.buildExtensionObservationV1(
        {
          ...signal,
          platform: 'anphatpc',
          canonicalUrl:
            'https://www.anphatpc.com.vn/laptop-apple-macbook-air-m5.html',
          externalItemId: 'a'.repeat(129),
          externalShopId: null,
        },
        at,
        '2.1.0'
      ),
      null
    );
    assert.equal(
      guards.buildExtensionObservationV1(
        { ...signal, externalShopId: 's'.repeat(65) },
        at,
        '2.1.0'
      ),
      null
    );
    const oversizedSkuSignal = guards.sanitizeExtensionProductSignal({
      ...signal,
      skuId: 'k'.repeat(65),
    });
    assert.equal(oversizedSkuSignal.skuId, null);
    const { parseExtensionObservationV1 } =
      await import('@repo/shared-data/rules');
    const oversizedSkuParse = parseExtensionObservationV1(
      {
        schema_version: 1,
        marketplace: 'shopee',
        listing_url: 'https://shopee.vn/iphone-16-i.123.456',
        external_item_id: 'a'.repeat(65),
        external_shop_id: '123',
        sku_id: 'k'.repeat(65),
        variant_label: 'Đen',
        price_vnd: 19_990_000,
        list_price_vnd: 22_990_000,
        stock_state: 'in_stock',
        stock_qty: 5,
        observed_at: at.toISOString(),
        extractor: { source: 'json_ld', extension_version: '2.1.0' },
      },
      at.getTime()
    );
    assert.deepEqual(oversizedSkuParse, { ok: false, field: 'sku_id' });

    // More availability forms; quantities only agree with the state.
    assert.equal(det.stockStateFromAvailability('schema:InStock'), 'in_stock');
    assert.equal(
      det.stockStateFromAvailability('https://www.schema.org/SoldOut'),
      'out_of_stock'
    );
    assert.equal(det.stockStateFromAvailability('Reserved'), 'out_of_stock');
    assert.equal(det.stockStateFromAvailability(['InStock']), 'in_stock');
    assert.equal(
      det.stockStateFromAvailability('available for order'),
      'unknown'
    );
    assert.deepEqual(
      det.stockOfOffer({ availability: 'InStock', inventoryLevel: 0 }),
      {
        stockState: 'in_stock',
        stockQty: null,
      }
    );
    assert.deepEqual(
      det.stockOfOffer({ availability: 'PreOrder', inventoryLevel: 50 }),
      {
        stockState: 'unknown',
        stockQty: null,
      }
    );
    assert.deepEqual(
      det.extractStockFromJsonLdOffers({
        '@type': 'AggregateOffer',
        offers: { availability: 'LimitedAvailability', inventoryLevel: '3' },
      }),
      { stockState: 'low_stock', stockQty: 3 }
    );
    assert.equal(
      det.extractSkuId('shopee', 'https://shopee.vn/x-i.1.2', '.'),
      null
    );

    // End to end on a page: the selected variant's own offer gives stock and
    // SKU, never another variant's or the parent's.
    const variantPage = (selected: string | null, offers: unknown) =>
      ({
        title: 'iPhone 16',
        querySelectorAll(sel: string) {
          if (sel === 'script[type="application/ld+json"]') {
            return [
              {
                textContent: JSON.stringify({
                  '@type': 'Product',
                  name: 'iPhone 16 128GB',
                  sku: 'BASE-1',
                  offers,
                }),
              },
            ];
          }
          if (selected && sel.includes('aria-checked')) {
            return [{ textContent: selected }];
          }
          return [];
        },
        querySelector() {
          return null;
        },
      }) as unknown as Document;
    const twoOffers = [
      { sku: 'V-RED', name: 'Đỏ', price: 19990000, availability: 'OutOfStock' },
      {
        sku: 'V-BLUE',
        name: 'Xanh',
        price: 19990000,
        availability: 'InStock',
        inventoryLevel: 4,
      },
    ];
    const url = 'https://shopee.vn/iphone-16-i.123.456';
    const none = det.extractProductSignalFromDom(
      variantPage(null, twoOffers),
      url
    );
    assert.ok(none);
    assert.equal(none.stockState, 'unknown');
    assert.equal(none.skuId, null);
    assert.equal(none.extractorSource, 'json_ld');
    const single = det.extractProductSignalFromDom(
      variantPage(null, {
        price: 19990000,
        availability: 'InStock',
        inventoryLevel: 9,
      }),
      url
    );
    assert.ok(single);
    assert.equal(single.stockState, 'in_stock');
    assert.equal(single.stockQty, 9);
    assert.equal(single.skuId, 'BASE-1');
    console.log('  ✅ [Stock, SKU and the v1 observation (#1606)] Verified');
  }
  // --- DOS/Rate#1606: the observation client (register, send, erase) ---
  {
    const {
      ObservationClient,
      SUBMITTER_KEY,
      PENDING_ERASURE_KEY,
      HOLD_UNTIL_KEY,
    } = await import('./background/observation-client.js');
    const ID1 = '11111111-2222-4333-8444-555555555555';
    const ID2 = '66666666-7777-4888-8999-aaaaaaaaaaaa';
    const BASE = 'https://rate.vn';
    const obs = {
      schema_version: 1 as const,
      marketplace: 'shopee' as const,
      listing_url: 'https://shopee.vn/x-i.1.2',
      external_item_id: '2',
      external_shop_id: '1',
      sku_id: null,
      variant_label: null,
      price_vnd: 19_990_000,
      list_price_vnd: null,
      stock_state: 'in_stock' as const,
      stock_qty: null,
      observed_at: '2026-11-04T10:00:00.000Z',
      extractor: { source: 'json_ld' as const, extension_version: '2.1.0' },
    };
    type Call = {
      method: string;
      url: string;
      headers: Record<string, string>;
      body: unknown;
    };
    const json = (
      status: number,
      body: unknown,
      headers: Record<string, string> = {}
    ) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json', ...headers },
      });
    const make = (opts: {
      optedIn?: () => boolean;
      respond: (call: Call) => Response | Promise<Response>;
      now?: number;
    }) => {
      const store = new Map<string, unknown>();
      const calls: Call[] = [];
      const client = new ObservationClient({
        storage: {
          get: async (key) => (store.has(key) ? { [key]: store.get(key) } : {}),
          set: async (items) => {
            for (const [k, v] of Object.entries(items)) store.set(k, v);
          },
          remove: async (key) => {
            store.delete(key);
          },
        },
        fetch: async (url, init) => {
          const call: Call = {
            method: String(init.method),
            url,
            headers: (init.headers ?? {}) as Record<string, string>,
            body: init.body ? JSON.parse(String(init.body)) : undefined,
          };
          calls.push(call);
          return opts.respond(call);
        },
        now: () => opts.now ?? 1_000_000,
        extensionVersion: '2.1.0',
        optedIn: async () => (opts.optedIn ? opts.optedIn() : true),
        submitterPath: '/api/v1/rate/extension/submitter',
        observationPath: '/api/v1/rate/extension/observation',
      });
      return { client, store, calls };
    };
    const ok = (call: Call) =>
      call.method === 'POST' && call.url.endsWith('/submitter')
        ? json(200, { ok: true, submitterId: ID1 })
        : json(200, { ok: true, status: 'quarantined' });

    // (a) Register once (no body, no Content-Type), then send with the id.
    {
      const { client, store, calls } = make({ respond: ok });
      await client.send(BASE, obs);
      assert.deepEqual(
        calls.map((c) => `${c.method} ${c.url}`),
        [
          `POST ${BASE}/api/v1/rate/extension/submitter`,
          `POST ${BASE}/api/v1/rate/extension/observation`,
        ]
      );
      assert.equal(calls[0]!.body, undefined);
      assert.equal(calls[0]!.headers['Content-Type'], undefined);
      assert.equal(calls[1]!.headers['Content-Type'], 'application/json');
      assert.deepEqual(calls[1]!.body, { submitterId: ID1, observation: obs });
      assert.deepEqual(store.get(SUBMITTER_KEY), { id: ID1, apiBaseUrl: BASE });
      // (b) The next product reuses the id.
      await client.send(BASE, obs);
      assert.equal(calls.filter((c) => c.url.endsWith('/submitter')).length, 1);
    }
    // (c) Two products at once register one id.
    {
      const { client, calls } = make({ respond: ok });
      await Promise.all([client.send(BASE, obs), client.send(BASE, obs)]);
      assert.equal(calls.filter((c) => c.url.endsWith('/submitter')).length, 1);
    }
    // (d) Routes off: no observation, no id, and a hold, so the next product
    // asks nothing.
    {
      const { client, store, calls } = make({
        respond: () => json(404, { ok: false, code: 'NOT_ENABLED' }),
      });
      await client.send(BASE, obs);
      await client.send(BASE, obs);
      assert.equal(calls.length, 1);
      assert.equal(store.has(SUBMITTER_KEY), false);
      assert.ok(
        ((store.get(HOLD_UNTIL_KEY) as Record<string, number> | undefined)?.[
          BASE
        ] ?? 0) > 1_000_000
      );
    }
    // (e) UNKNOWN_SUBMITTER drops the id; (f) a 429 holds for its Retry-After.
    {
      let observationAnswer: Response = json(404, {
        ok: false,
        code: 'UNKNOWN_SUBMITTER',
      });
      const { client, store, calls } = make({
        respond: (c) =>
          c.url.endsWith('/submitter') ? ok(c) : observationAnswer,
      });
      await client.send(BASE, obs);
      assert.equal(store.has(SUBMITTER_KEY), false);
      observationAnswer = json(429, { ok: false }, { 'Retry-After': '3600' });
      await client.send(BASE, obs);
      assert.deepEqual(store.get(HOLD_UNTIL_KEY), {
        [BASE]: 1_000_000 + 3_600_000,
      });
      const before = calls.length;
      await client.send(BASE, obs);
      assert.equal(calls.length, before, 'held: nothing is sent');
    }
    // (g) Opt-out erases on the issuing server; (h) a failed erasure is kept
    // and retried until the server confirms.
    {
      let deleteOk = false;
      const { client, store, calls } = make({
        respond: (c) =>
          c.method === 'DELETE'
            ? deleteOk
              ? json(200, { ok: true })
              : json(503, { ok: false })
            : ok(c),
      });
      await client.send(BASE, obs);
      await client.forget();
      const del = calls.filter((c) => c.method === 'DELETE');
      assert.equal(del.length, 1);
      assert.equal(del[0]!.headers['Content-Type'], 'application/json');
      assert.deepEqual(del[0]!.body, { submitterId: ID1 });
      assert.equal(store.has(SUBMITTER_KEY), false);
      assert.deepEqual(store.get(PENDING_ERASURE_KEY), [
        { id: ID1, apiBaseUrl: BASE },
      ]);
      deleteOk = true;
      await client.retryErasures();
      assert.equal(store.has(PENDING_ERASURE_KEY), false);
    }
    // (i) Opt-out while the id is being issued: it is erased, nothing sent.
    {
      let opted = true;
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let registering!: () => void;
      const registerStarted = new Promise<void>((r) => (registering = r));
      const { client, store, calls } = make({
        optedIn: () => opted,
        respond: async (c) => {
          if (c.method === 'POST' && c.url.endsWith('/submitter')) {
            registering();
            await gate;
            return json(200, { ok: true, submitterId: ID2 });
          }
          return json(200, { ok: true });
        },
      });
      const sending = client.send(BASE, obs);
      await registerStarted;
      // The user turns it off while the id is being issued.
      opted = false;
      const forgetting = client.forget();
      release();
      await Promise.all([sending, forgetting]);
      assert.equal(
        calls.filter((c) => c.url.endsWith('/observation')).length,
        0
      );
      assert.equal(store.has(SUBMITTER_KEY), false);
      assert.deepEqual(
        calls.filter((c) => c.method === 'DELETE').map((c) => c.body),
        [{ submitterId: ID2 }]
      );
    }
    // (j) Opted out: nothing at all.
    {
      const { client, calls } = make({ optedIn: () => false, respond: ok });
      await client.send(BASE, obs);
      assert.equal(calls.length, 0);
    }
    // An id from another server is erased there, not sent here.
    {
      const { client, store, calls } = make({ respond: ok });
      store.set(SUBMITTER_KEY, {
        id: ID2,
        apiBaseUrl: 'http://localhost:3000',
      });
      await client.send(BASE, obs);
      const del = calls.find((c) => c.method === 'DELETE');
      assert.ok(del && new URL(del.url).origin === 'http://localhost:3000');
      assert.deepEqual(del.body, { submitterId: ID2 });
      assert.deepEqual(
        calls.find((c) => c.url.endsWith('/observation'))?.body,
        {
          submitterId: ID1,
          observation: obs,
        }
      );
    }
    // (k) A body that is not JSON keeps the id and throws nothing.
    {
      const { client, store } = make({
        respond: (c) =>
          c.url.endsWith('/submitter')
            ? ok(c)
            : new Response('nope', { status: 404 }),
      });
      await client.send(BASE, obs);
      assert.deepEqual(store.get(SUBMITTER_KEY), { id: ID1, apiBaseUrl: BASE });
    }
    // (l) DOS/Rate#1682: hold on origin A does not block origin B or delay
    // server-change submitter-ID rotation, and normalized origins share a hold.
    {
      const ALT = 'http://localhost:3000';
      let nowMs = 1_000_000;
      const store = new Map<string, unknown>();
      const calls: Call[] = [];
      const client = new ObservationClient({
        storage: {
          get: async (key) => (store.has(key) ? { [key]: store.get(key) } : {}),
          set: async (items) => {
            for (const [k, v] of Object.entries(items)) store.set(k, v);
          },
          remove: async (key) => {
            store.delete(key);
          },
        },
        fetch: async (url, init) => {
          const call: Call = {
            method: String(init.method),
            url,
            headers: (init.headers ?? {}) as Record<string, string>,
            body: init.body ? JSON.parse(String(init.body)) : undefined,
          };
          calls.push(call);
          if (new URL(url).origin === BASE) {
            if (call.method === 'POST' && url.endsWith('/submitter')) {
              return json(200, { ok: true, submitterId: ID1 });
            }
            if (call.method === 'DELETE') return json(200, { ok: true });
            return json(429, { ok: false }, { 'Retry-After': '3600' });
          }
          if (call.method === 'POST' && url.endsWith('/submitter')) {
            return json(200, { ok: true, submitterId: ID2 });
          }
          return json(200, { ok: true, status: 'quarantined' });
        },
        now: () => nowMs,
        extensionVersion: '2.1.0',
        optedIn: async () => true,
        submitterPath: '/api/v1/rate/extension/submitter',
        observationPath: '/api/v1/rate/extension/observation',
      });
      await client.send(`${BASE.toUpperCase()}/`, obs);
      assert.deepEqual(store.get(SUBMITTER_KEY), { id: ID1, apiBaseUrl: BASE });
      assert.deepEqual(store.get(HOLD_UNTIL_KEY), {
        [BASE]: 1_000_000 + 3_600_000,
      });
      const callsAfterHold = calls.length;
      await client.send(BASE, obs);
      assert.equal(calls.length, callsAfterHold, 'normalized origin A is held');

      await client.send(`${ALT}/`, obs);
      assert.deepEqual(store.get(SUBMITTER_KEY), { id: ID2, apiBaseUrl: ALT });
      assert.deepEqual(store.get(PENDING_ERASURE_KEY), [
        { id: ID1, apiBaseUrl: BASE },
      ]);
      assert.equal(
        calls.filter((c) => c.method === 'DELETE').length,
        0,
        'held origin A is not called during its hold, while ID1 stays queued'
      );
      assert.equal(
        calls.filter(
          (c) => c.url === `${ALT}/api/v1/rate/extension/observation`
        ).length,
        1
      );
      nowMs += 3_600_001;
      await client.send(ALT, obs);
      assert.equal(
        calls.filter(
          (c) => c.method === 'DELETE' && new URL(c.url).origin === BASE
        ).length,
        1,
        'once origin A hold expires, queued ID1 erasure flushes cleanly'
      );
      assert.equal(store.has(PENDING_ERASURE_KEY), false);
    }
    // (m) DOS/Rate#1682: 404 (NOT_ENABLED), 429 and Retry-After on erase set a
    // per-origin hold, suppressing repeated flushErasures() on subsequent page
    // visits while keeping pending erasures durable until acknowledged (200).
    {
      const ALT = 'http://localhost:3000';
      let nowMs = 2_000_000;
      let deleteStatus: '404' | '429' | '503-retry' | '200' = '404';
      const store = new Map<string, unknown>([
        [PENDING_ERASURE_KEY, [{ id: ID1, apiBaseUrl: BASE }]],
        [SUBMITTER_KEY, { id: ID2, apiBaseUrl: BASE }],
      ]);
      const calls: Call[] = [];
      const client = new ObservationClient({
        storage: {
          get: async (key) => (store.has(key) ? { [key]: store.get(key) } : {}),
          set: async (items) => {
            for (const [k, v] of Object.entries(items)) store.set(k, v);
          },
          remove: async (key) => {
            store.delete(key);
          },
        },
        fetch: async (url, init) => {
          const call: Call = {
            method: String(init.method),
            url,
            headers: (init.headers ?? {}) as Record<string, string>,
            body: init.body ? JSON.parse(String(init.body)) : undefined,
          };
          calls.push(call);
          if (call.method === 'DELETE' && new URL(url).origin === BASE) {
            if (deleteStatus === '404') {
              return json(404, { ok: false, code: 'NOT_ENABLED' });
            }
            if (deleteStatus === '429') {
              return json(429, { ok: false }, { 'Retry-After': '120' });
            }
            if (deleteStatus === '503-retry') {
              return json(503, { ok: false }, { 'Retry-After': '90' });
            }
            return json(200, { ok: true });
          }
          return json(200, { ok: true, status: 'quarantined' });
        },
        now: () => nowMs,
        extensionVersion: '2.1.0',
        optedIn: async () => true,
        submitterPath: '/api/v1/rate/extension/submitter',
        observationPath: '/api/v1/rate/extension/observation',
      });

      // 404 NOT_ENABLED on erase holds BASE for 3600s and keeps ID1 queued.
      await client.send(BASE, obs);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.method, 'DELETE');
      assert.deepEqual(store.get(PENDING_ERASURE_KEY), [
        { id: ID1, apiBaseUrl: BASE },
      ]);
      await client.send(BASE, obs);
      await client.retryErasures();
      assert.equal(calls.length, 1, '404 hold suppresses repeated erase calls');

      // Even if ALT is ALSO held, switching to ALT still rotates ID2 into queue.
      store.set(HOLD_UNTIL_KEY, {
        [BASE]: nowMs + 3_600_000,
        [ALT]: nowMs + 3_600_000,
      });
      await client.send(ALT, obs);
      assert.equal(store.has(SUBMITTER_KEY), false);
      assert.deepEqual(store.get(PENDING_ERASURE_KEY), [
        { id: ID1, apiBaseUrl: BASE },
        { id: ID2, apiBaseUrl: BASE },
      ]);

      // Advance past 404 hold -> test 429 Retry-After: 120 hold -> test 503 Retry-After: 90 -> 200.
      nowMs += 3_600_001;
      deleteStatus = '429';
      await client.retryErasures();
      assert.equal(
        calls.filter((c) => c.method === 'DELETE').length,
        2,
        'first record hits 429, setting hold so second record in same batch skips'
      );
      await client.retryErasures();
      assert.equal(calls.filter((c) => c.method === 'DELETE').length, 2);
      nowMs += 120_001;
      deleteStatus = '503-retry';
      await client.retryErasures();
      assert.equal(calls.filter((c) => c.method === 'DELETE').length, 3);
      await client.retryErasures();
      assert.equal(calls.filter((c) => c.method === 'DELETE').length, 3);
      nowMs += 90_001;
      deleteStatus = '200';
      await client.retryErasures();
      assert.equal(store.has(PENDING_ERASURE_KEY), false);
    }
    // (n) DOS/Rate#1682: legacy numeric hold migration, HTTP-date / 0 / huge
    // Retry-After bounds, origin slash/length bounds, and immediate forget()
    // erasure even while an observation ingest hold is active.
    {
      const { normalizeObservationOrigin } =
        await import('./background/observation-client.js');
      assert.equal(normalizeObservationOrigin('x'.repeat(2049)), '');
      assert.equal(
        normalizeObservationOrigin(`https://RATE.VN/${'/'.repeat(200)}`),
        BASE
      );

      let nowMs = Date.parse('2026-11-16T10:00:00.000Z');
      let obsResponse: Response = json(200, {
        ok: true,
        status: 'quarantined',
      });
      const store = new Map<string, unknown>([
        [HOLD_UNTIL_KEY, nowMs + 999_000],
      ]);
      const calls: Call[] = [];
      const client = new ObservationClient({
        storage: {
          get: async (key) => (store.has(key) ? { [key]: store.get(key) } : {}),
          set: async (items) => {
            for (const [k, v] of Object.entries(items)) store.set(k, v);
          },
          remove: async (key) => {
            store.delete(key);
          },
        },
        fetch: async (url, init) => {
          const call: Call = {
            method: String(init.method),
            url,
            headers: (init.headers ?? {}) as Record<string, string>,
            body: init.body ? JSON.parse(String(init.body)) : undefined,
          };
          calls.push(call);
          if (call.method === 'POST' && url.endsWith('/submitter')) {
            return json(200, { ok: true, submitterId: ID1 });
          }
          if (call.method === 'DELETE') return json(200, { ok: true });
          return obsResponse;
        },
        now: () => nowMs,
        extensionVersion: '2.1.0',
        optedIn: async () => true,
        submitterPath: '/api/v1/rate/extension/submitter',
        observationPath: '/api/v1/rate/extension/observation',
      });

      // Legacy numeric observationHoldUntil does not block sends after upgrade.
      await client.send(BASE, obs);
      assert.equal(calls.length, 2);

      // Clock-skewed past HTTP-date clamps to 1s instead of 60s/3600s fallback.
      obsResponse = json(
        503,
        { ok: false },
        { 'Retry-After': new Date(nowMs - 2_000).toUTCString() }
      );
      await client.send(BASE, obs);
      assert.deepEqual(store.get(HOLD_UNTIL_KEY), { [BASE]: nowMs + 1_000 });

      // 10+ digit delta-seconds clamps to MAX_HOLD_SECONDS (3600s), and explicit
      // forget() still sends immediate DELETE despite the active ingest hold.
      nowMs += 2_000;
      obsResponse = json(429, { ok: false }, { 'Retry-After': '99999999999' });
      await client.send(BASE, obs);
      assert.deepEqual(store.get(HOLD_UNTIL_KEY), {
        [BASE]: nowMs + 3_600_000,
      });
      await client.forget();
      assert.equal(
        calls.filter((c) => c.method === 'DELETE').length,
        1,
        'explicit forget() must erase immediately despite active observation hold'
      );
      assert.equal(store.has(PENDING_ERASURE_KEY), false);
    }
    // (o) DOS/Rate#1682: a transient storage write error during queueErasure
    // keeps SUBMITTER_KEY recoverable so the next retry rotates and erases it.
    {
      const ALT = 'http://localhost:3000';
      let failPendingWrite = true;
      const store = new Map<string, unknown>([
        [SUBMITTER_KEY, { id: ID1, apiBaseUrl: BASE }],
      ]);
      const calls: Call[] = [];
      const client = new ObservationClient({
        storage: {
          get: async (key) => (store.has(key) ? { [key]: store.get(key) } : {}),
          set: async (items) => {
            if (failPendingWrite && PENDING_ERASURE_KEY in items) {
              throw new Error('transient storage write failure');
            }
            for (const [k, v] of Object.entries(items)) store.set(k, v);
          },
          remove: async (key) => {
            store.delete(key);
          },
        },
        fetch: async (url, init) => {
          const call: Call = {
            method: String(init.method),
            url,
            headers: (init.headers ?? {}) as Record<string, string>,
            body: init.body ? JSON.parse(String(init.body)) : undefined,
          };
          calls.push(call);
          if (call.method === 'DELETE') return json(200, { ok: true });
          if (call.method === 'POST' && url.endsWith('/submitter')) {
            return json(200, { ok: true, submitterId: ID2 });
          }
          return json(200, { ok: true, status: 'quarantined' });
        },
        now: () => 3_000_000,
        extensionVersion: '2.1.0',
        optedIn: async () => true,
        submitterPath: '/api/v1/rate/extension/submitter',
        observationPath: '/api/v1/rate/extension/observation',
      });

      // Transient write error during syncServer() preserves SUBMITTER_KEY.
      await client.syncServer(ALT);
      assert.deepEqual(store.get(SUBMITTER_KEY), { id: ID1, apiBaseUrl: BASE });
      assert.equal(store.has(PENDING_ERASURE_KEY), false);

      // Transient write error during send() rotation also preserves SUBMITTER_KEY.
      await client.send(ALT, obs);
      assert.deepEqual(store.get(SUBMITTER_KEY), { id: ID1, apiBaseUrl: BASE });
      assert.equal(calls.length, 0);

      // Once storage recovers, the next call queues ID1, erases it on BASE,
      // and rotates cleanly to ID2 on ALT.
      failPendingWrite = false;
      await client.send(ALT, obs);
      assert.deepEqual(store.get(SUBMITTER_KEY), { id: ID2, apiBaseUrl: ALT });
      assert.equal(store.has(PENDING_ERASURE_KEY), false);
      assert.deepEqual(
        calls
          .filter(
            (c) => c.method === 'DELETE' && new URL(c.url).origin === BASE
          )
          .map((c) => c.body),
        [{ submitterId: ID1 }]
      );

      // Transient write error during forget() likewise retains ID2 until retry.
      failPendingWrite = true;
      await client.forget();
      assert.deepEqual(store.get(SUBMITTER_KEY), { id: ID2, apiBaseUrl: ALT });
      failPendingWrite = false;
      await client.forget();
      assert.equal(store.has(SUBMITTER_KEY), false);
      assert.equal(store.has(PENDING_ERASURE_KEY), false);
      assert.deepEqual(
        calls
          .filter((c) => c.method === 'DELETE' && new URL(c.url).origin === ALT)
          .map((c) => c.body),
        [{ submitterId: ID2 }]
      );
    }
    // (p) DOS/Rate#2620: redirect: 'error' on register/send/flushErasures and
    // unread stream cleanup without breaking 404 JSON code or 429 cooldowns.
    {
      let nowMs = 4_000_000;
      const store = new Map<string, unknown>();
      const redirectModes: Array<{
        op: string;
        redirect: RequestRedirect | undefined;
      }> = [];
      const streamEvents: Array<{
        op: string;
        status: number;
        canceled: boolean;
      }> = [];
      const unhandled2620: unknown[] = [];
      const onUnhandled2620 = (reason: unknown) => {
        unhandled2620.push(reason);
      };
      process.on('unhandledRejection', onUnhandled2620);

      const makeStreamResponse = (
        op: string,
        status: number,
        payload: unknown,
        headers: Record<string, string> = {}
      ): Response => {
        const entry = { op, status, canceled: false };
        streamEvents.push(entry);
        const bytes = new TextEncoder().encode(JSON.stringify(payload));
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
          cancel() {
            entry.canceled = true;
          },
        });
        return new Response(stream, {
          status,
          headers: { 'Content-Type': 'application/json', ...headers },
        });
      };

      let registerMode: '429' | '200' = '429';
      let obsMode: '404-unknown' | '429' | '200' = '404-unknown';
      let deleteMode: '429' | '200' | '400' = '429';

      try {
        const client = new ObservationClient({
          storage: {
            get: async (key) =>
              store.has(key) ? { [key]: store.get(key) } : {},
            set: async (items) => {
              for (const [k, v] of Object.entries(items)) store.set(k, v);
            },
            remove: async (key) => {
              store.delete(key);
            },
          },
          fetch: async (url, init) => {
            const op =
              init.method === 'DELETE'
                ? 'flushErasures'
                : url.endsWith('/submitter')
                  ? 'register'
                  : 'send';
            redirectModes.push({ op, redirect: init.redirect });
            if (op === 'register') {
              return registerMode === '429'
                ? makeStreamResponse(
                    op,
                    429,
                    { ok: false },
                    { 'Retry-After': '120' }
                  )
                : makeStreamResponse(op, 200, { ok: true, submitterId: ID1 });
            }
            if (op === 'send') {
              if (obsMode === '404-unknown') {
                return makeStreamResponse(op, 404, {
                  ok: false,
                  code: 'UNKNOWN_SUBMITTER',
                });
              }
              if (obsMode === '429') {
                return makeStreamResponse(
                  op,
                  429,
                  { ok: false },
                  { 'Retry-After': '90' }
                );
              }
              return makeStreamResponse(op, 200, {
                ok: true,
                status: 'quarantined',
              });
            }
            if (deleteMode === '429') {
              return makeStreamResponse(
                op,
                429,
                { ok: false },
                { 'Retry-After': '45' }
              );
            }
            if (deleteMode === '400') {
              return makeStreamResponse(op, 400, { ok: false });
            }
            return makeStreamResponse(op, 200, { ok: true });
          },
          now: () => nowMs,
          extensionVersion: '2.1.0',
          optedIn: async () => true,
          submitterPath: '/api/v1/rate/extension/submitter',
          observationPath: '/api/v1/rate/extension/observation',
        });

        // 1. register 429 cancels unread body and still sets 120s hold.
        await client.send(BASE, obs);
        assert.deepEqual(store.get(HOLD_UNTIL_KEY), {
          [BASE]: nowMs + 120_000,
        });
        assert.equal(streamEvents[0]?.canceled, true);

        // 2. register 200 + send 404 UNKNOWN_SUBMITTER still parses res.json() and removes SUBMITTER_KEY.
        nowMs += 120_001;
        registerMode = '200';
        obsMode = '404-unknown';
        await client.send(BASE, obs);
        assert.equal(
          store.has(SUBMITTER_KEY),
          false,
          'send 404 UNKNOWN_SUBMITTER must still read JSON code before releasing'
        );

        // 3. register 200 + send 429 cancels unread body and sets 90s hold.
        obsMode = '429';
        await client.send(BASE, obs);
        assert.deepEqual(store.get(HOLD_UNTIL_KEY), {
          [BASE]: nowMs + 90_000,
        });
        assert.equal(
          streamEvents.at(-1)?.op === 'send' &&
            streamEvents.at(-1)?.status === 429 &&
            streamEvents.at(-1)?.canceled,
          true
        );

        // 4. send 200 also cancels its unread 200 response body.
        nowMs += 90_001;
        obsMode = '200';
        await client.send(BASE, obs);
        assert.equal(
          streamEvents.at(-1)?.op === 'send' &&
            streamEvents.at(-1)?.status === 200 &&
            streamEvents.at(-1)?.canceled,
          true
        );

        // 5. flushErasures 429 cancels unread body and sets 45s hold, then 200 and 400 cancel and clear.
        deleteMode = '429';
        await client.forget();
        assert.deepEqual(store.get(HOLD_UNTIL_KEY), {
          [BASE]: nowMs + 45_000,
        });
        assert.deepEqual(store.get(PENDING_ERASURE_KEY), [
          { id: ID1, apiBaseUrl: BASE },
        ]);
        assert.equal(
          streamEvents.at(-1)?.op === 'flushErasures' &&
            streamEvents.at(-1)?.status === 429 &&
            streamEvents.at(-1)?.canceled,
          true
        );

        nowMs += 45_001;
        deleteMode = '200';
        await client.retryErasures();
        assert.equal(store.has(PENDING_ERASURE_KEY), false);
        assert.equal(
          streamEvents.at(-1)?.op === 'flushErasures' &&
            streamEvents.at(-1)?.status === 200 &&
            streamEvents.at(-1)?.canceled,
          true
        );

        store.set(PENDING_ERASURE_KEY, [{ id: ID2, apiBaseUrl: BASE }]);
        deleteMode = '400';
        await client.retryErasures();
        assert.equal(store.has(PENDING_ERASURE_KEY), false);
        assert.equal(
          streamEvents.at(-1)?.op === 'flushErasures' &&
            streamEvents.at(-1)?.status === 400 &&
            streamEvents.at(-1)?.canceled,
          true
        );

        for (const op of ['register', 'send', 'flushErasures']) {
          const ops = redirectModes.filter((m) => m.op === op);
          assert.ok(ops.length > 0, `expected fetch calls for ${op}`);
          assert.ok(
            ops.every((m) => m.redirect === 'error'),
            `${op} must set redirect: 'error' on every fetch`
          );
        }
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(
          unhandled2620.length,
          0,
          'releaseResponseBody must not emit unhandled rejections'
        );
      } finally {
        process.off('unhandledRejection', onUnhandled2620);
      }
    }
    // (q) DOS/Rate#2720: own-property JSON and storage guards fail closed safely.
    {
      const { normalizeObservationOrigin } =
        await import('./background/observation-client.js');
      assert.equal(normalizeObservationOrigin(null as unknown as string), '');
      assert.equal(normalizeObservationOrigin(123 as unknown as string), '');

      // 1. storage.get returning null, array, or primitive fails closed across methods.
      for (const badStored of [null, [], 'corrupt', 42]) {
        const calls: Call[] = [];
        const client = new ObservationClient({
          storage: {
            get: async () => badStored as unknown as Record<string, unknown>,
            set: async () => {},
            remove: async () => {},
          },
          fetch: async (url, init) => {
            const call: Call = {
              method: String(init.method),
              url,
              headers: (init.headers ?? {}) as Record<string, string>,
              body: init.body ? JSON.parse(String(init.body)) : undefined,
            };
            calls.push(call);
            return ok(call);
          },
          now: () => 5_000_000,
          extensionVersion: '2.1.0',
          optedIn: async () => true,
          submitterPath: '/api/v1/rate/extension/submitter',
          observationPath: '/api/v1/rate/extension/observation',
        });
        await client.forget();
        await client.syncServer(BASE);
        await client.retryErasures();
        assert.equal(
          calls.filter((c) => c.method === 'DELETE').length,
          0,
          `malformed storage ${String(badStored)} must not trigger DELETE`
        );
        await client.send(BASE, obs);
        assert.equal(
          calls.filter((c) => c.url.endsWith('/submitter')).length,
          1,
          `malformed storage ${String(badStored)} must register cleanly`
        );
      }

      // 2. Inherited Object.prototype keys in storage.get must be ignored.
      {
        const proto = Object.prototype as Record<string, unknown>;
        Object.defineProperty(proto, SUBMITTER_KEY, {
          value: { id: ID2, apiBaseUrl: BASE },
          configurable: true,
          writable: true,
        });
        Object.defineProperty(proto, PENDING_ERASURE_KEY, {
          value: [{ id: ID2, apiBaseUrl: BASE }],
          configurable: true,
          writable: true,
        });
        Object.defineProperty(proto, HOLD_UNTIL_KEY, {
          value: { [BASE]: 9_999_999_999 },
          configurable: true,
          writable: true,
        });
        try {
          const { client, store, calls } = make({
            respond: ok,
            now: 5_000_000,
          });
          await client.retryErasures();
          assert.equal(
            calls.filter((c) => c.method === 'DELETE').length,
            0,
            'inherited PENDING_ERASURE_KEY must be ignored'
          );
          await client.forget();
          assert.equal(
            calls.filter((c) => c.method === 'DELETE').length,
            0,
            'inherited SUBMITTER_KEY must be ignored on forget()'
          );
          await client.send(BASE, obs);
          assert.equal(
            calls.filter((c) => c.url.endsWith('/submitter')).length,
            1,
            'inherited HOLD_UNTIL_KEY and SUBMITTER_KEY must not block or spoof register'
          );
          assert.deepEqual(store.get(SUBMITTER_KEY), {
            id: ID1,
            apiBaseUrl: BASE,
          });
          assert.deepEqual(
            calls.find((c) => c.url.endsWith('/observation'))?.body,
            { submitterId: ID1, observation: obs }
          );
        } finally {
          delete proto[SUBMITTER_KEY];
          delete proto[PENDING_ERASURE_KEY];
          delete proto[HOLD_UNTIL_KEY];
        }
      }

      // 3. Array-shaped and prototype-inherited entries in submitter/pending storage are ignored by asRecord.
      {
        const { client, store, calls } = make({ respond: ok });
        const arraySubmitter = Object.assign(['x'], {
          id: ID2,
          apiBaseUrl: BASE,
        });
        const arrayPending = Object.assign(['x'], {
          id: ID2,
          apiBaseUrl: BASE,
        });
        const inheritedPending = Object.create({
          id: ID2,
          apiBaseUrl: BASE,
        }) as unknown;
        store.set(SUBMITTER_KEY, arraySubmitter);
        store.set(PENDING_ERASURE_KEY, [
          arrayPending,
          inheritedPending,
          { id: ID1, apiBaseUrl: BASE },
        ]);
        await client.forget();
        assert.deepEqual(
          calls.filter((c) => c.method === 'DELETE').map((c) => c.body),
          [{ submitterId: ID1 }]
        );

        store.set(SUBMITTER_KEY, arraySubmitter);
        await client.send(BASE, obs);
        assert.equal(
          calls.filter(
            (c) => c.method === 'POST' && c.url.endsWith('/submitter')
          ).length,
          1,
          'array-shaped SUBMITTER_KEY must be ignored and re-registered'
        );
        assert.deepEqual(store.get(SUBMITTER_KEY), {
          id: ID1,
          apiBaseUrl: BASE,
        });
      }

      // 4. res.json() returning array or inherited Object.prototype.submitterId / code is rejected safely.
      {
        const proto = Object.prototype as Record<string, unknown>;
        Object.defineProperty(proto, 'submitterId', {
          value: ID2,
          configurable: true,
          writable: true,
        });
        Object.defineProperty(proto, 'code', {
          value: 'UNKNOWN_SUBMITTER',
          configurable: true,
          writable: true,
        });
        try {
          // 4a. register returns array or empty object with inherited submitterId.
          const arrayWithSubmitter = Object.assign(['id'], {
            submitterId: ID1,
          });
          for (const respond of [
            () => json(200, ['id']),
            () =>
              ({
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => arrayWithSubmitter,
              }) as unknown as Response,
            () => json(200, {}),
          ]) {
            const { client, store, calls } = make({ respond });
            await client.send(BASE, obs);
            assert.equal(store.has(SUBMITTER_KEY), false);
            assert.equal(
              calls.filter((c) => c.url.endsWith('/observation')).length,
              0,
              'invalid register JSON must not store id or send observation'
            );
          }

          // 4b. send 404 returns array or empty object with inherited code: must not drop SUBMITTER_KEY.
          const arrayWithCode = Object.assign(['x'], {
            code: 'UNKNOWN_SUBMITTER',
          });
          for (const errRespond of [
            () => json(404, ['UNKNOWN_SUBMITTER']),
            () =>
              ({
                ok: false,
                status: 404,
                headers: new Headers(),
                json: async () => arrayWithCode,
              }) as unknown as Response,
            () => json(404, {}),
          ]) {
            const { client, store } = make({
              respond: (c) =>
                c.url.endsWith('/submitter') ? ok(c) : errRespond(),
            });
            await client.send(BASE, obs);
            assert.deepEqual(
              store.get(SUBMITTER_KEY),
              { id: ID1, apiBaseUrl: BASE },
              'inherited or array code must not drop SUBMITTER_KEY'
            );
          }

          // 4c. send 404 with inherited code = NOT_ENABLED must not set a 3600s hold.
          proto['code'] = 'NOT_ENABLED';
          {
            const { client, store } = make({
              respond: (c) =>
                c.url.endsWith('/submitter') ? ok(c) : json(404, {}),
            });
            await client.send(BASE, obs);
            assert.equal(
              store.has(HOLD_UNTIL_KEY),
              false,
              'inherited NOT_ENABLED code must not set hold'
            );
          }
        } finally {
          delete proto['submitterId'];
          delete proto['code'];
        }
      }
    }
    console.log(
      '  ✅ [Observation client: one id, erasure kept until confirmed, holds (#1606, #1682)] Verified'
    );
  }
  {
    // Only a genuine_all_time_low deal (3+ offers) is the multi-platform floor; a
    // cheaper offer among 2 is just below the median (DOS/Rate#1145).
    const panelSource = fs.readFileSync(
      path.resolve(__dirname, 'sidepanel/sidepanel.ts'),
      'utf8'
    );
    assert.ok(
      panelSource.includes(
        "radarSig.genuineDeal?.verdict === 'genuine_all_time_low'"
      ),
      'the panel names only a real floor the multi-platform floor'
    );
    assert.ok(panelSource.includes("t('radarPillBelowMedian'"));
    const chipSource = fs.readFileSync(
      path.resolve(__dirname, 'content/trust-pill-view.ts'),
      'utf8'
    );
    assert.ok(
      chipSource.includes(
        "radarSig.genuineDeal?.verdict === 'genuine_all_time_low'"
      ),
      'the page chip names only a real floor the multi-platform floor'
    );
    assert.ok(chipSource.includes("t('pillRadarBelowMedian'"));
    const catalogues = readLocaleCatalogues();
    for (const [locale, messages] of Object.entries(catalogues)) {
      for (const [belowKey, floorKey] of [
        ['radarPillBelowMedian', 'radarPillDeal'],
        ['pillRadarBelowMedian', 'pillRadarDeal'],
      ] as const) {
        const below = messages[belowKey];
        assert.ok(below, `${locale}: ${belowKey} exists`);
        // "đáy" is the Vietnamese word for floor.
        assert.ok(
          !/đáy|\blow\b|dno|minim/i.test(below.message),
          `${locale}: ${belowKey} claims no floor`
        );
        assert.deepEqual(
          below.placeholders,
          messages[floorKey]!.placeholders,
          `${locale}: ${belowKey} has the placeholders of ${floorKey}`
        );
      }
      const dealsTitle = messages['radarDealsTitle'];
      assert.ok(dealsTitle, `${locale}: radarDealsTitle exists`);
      assert.ok(
        !/đáy|thấp nhất|\blow(?:est)?\b|nejniž|dno|minim/i.test(
          dealsTitle.message
        ),
        `${locale}: radarDealsTitle claims no floor or all-store minimum`
      );
      assert.match(
        dealsTitle.message,
        /trung vị|median|medián/i,
        `${locale}: radarDealsTitle names the median`
      );
    }
    console.log(
      '  ✅ [Radar pill & deals title: floor only from 3 offers, else below median (#1145, #1656)] Verified'
    );
  }
  {
    const {
      formatSafeNumber,
      resolveExtensionMasterRating,
      roundHalfUpDecimal,
    } = await import('./security-guards.js');
    const { ratingStarText, renderReviewCardHtml } =
      await import('./sidepanel/panel-view.js');
    const { runExtensionLookupRouteTests } =
      await import('../../web/src/app/api/v1/rate/extension/lookup/__tests__/route.test.js');

    // Every x.x5 value (and every thousandth 0.001..5.000) rounds half up on
    // the decimal value, identical to rate.vn (#1646, #1656).
    for (let thousandths = 1; thousandths <= 5000; thousandths++) {
      const val = thousandths / 1000;
      const expectedNum = Math.floor((thousandths + 50) / 100) / 10;
      const expectedText = expectedNum.toFixed(1);
      assert.equal(roundHalfUpDecimal(val, 1), expectedNum, `round(${val})`);
      assert.equal(
        formatSafeNumber(val, { min: 0, max: 5, decimals: 1 }),
        expectedText,
        `formatSafeNumber(${val})`
      );
      if (expectedNum > 0) {
        assert.equal(
          ratingStarText(val),
          `★ ${expectedText.replace('.', ',')}`
        );
      }
    }
    assert.equal(ratingStarText(4.35), '★ 4,4');
    assert.equal(ratingStarText(4.05), '★ 4,1');
    assert.equal(ratingStarText(4.55), '★ 4,6');
    assert.equal(ratingStarText(4.249), '★ 4,2');

    // Source priority: rating_score_5 ?? rating_score ?? user_rating_weighted ?? average_rating
    assert.equal(
      resolveExtensionMasterRating({
        rating_score_5: 4.4,
        rating_score: 4.35,
        user_rating_weighted: 4.8,
        average_rating: 4.9,
      }),
      4.4
    );
    assert.equal(
      resolveExtensionMasterRating({
        rating_score_5: null,
        rating_score: 4.35,
        user_rating_weighted: 4.8,
        average_rating: 4.9,
      }),
      4.4
    );
    assert.equal(
      resolveExtensionMasterRating({
        rating_score: 4.249,
        user_rating_weighted: 4.8,
        average_rating: 4.9,
      }),
      4.2
    );
    assert.equal(
      resolveExtensionMasterRating({
        rating_score_5: null,
        rating_score: 0,
        user_rating_weighted: 4.05,
        average_rating: 4.9,
      }),
      4.1
    );
    assert.equal(
      resolveExtensionMasterRating({
        rating_score_5: null,
        rating_score: 7,
        user_rating_weighted: 0,
        average_rating: 4.55,
      }),
      4.6
    );
    assert.equal(
      resolveExtensionMasterRating({
        rating_score_5: null,
        rating_score: 0,
        user_rating_weighted: 0,
        average_rating: 0,
      }),
      null
    );
    const reviewCard435 = renderReviewCardHtml(
      {
        total_analyzed: 18,
        authentic_pct: 89,
        suspicious_pct: 6,
        fake_pct: 5,
        pros: [],
        cons: [],
        ai_summary: null,
      },
      { rating_score: 4.35, user_rating_weighted: 4.1, average_rating: 4.1 }
    );
    assert.ok(reviewCard435.includes('data-buyer-rating-state="rated"'));
    assert.ok(reviewCard435.includes('data-buyer-stars="4.4"'));
    assert.ok(reviewCard435.includes('>4,4</span>'));
    const pillSource = fs.readFileSync(
      path.resolve(__dirname, 'content/trust-pill-view.ts'),
      'utf8'
    );
    assert.ok(
      pillSource.includes('resolveExtensionMasterRating(safeMaster)'),
      'the pill resolves masterProduct rating with the same priority chain'
    );
    await runExtensionLookupRouteTests();
    console.log(
      '  ✅ [Extension rating source priority & x.x5 half-up rounding (#1656)] Verified'
    );
  }

  // --- DOS/Rate#1664: hydration signature, negative VND, variant matching, picker/badge & WCAG 2.5.3 ---
  {
    const { pickVariantOffer } =
      await import('./extractors/ecommerce-detector.js');
    const { buildProductSignalSignature } =
      await import('./security-guards.js');
    const { buildPillAriaLabel } = await import('./verdict-display.js');
    const { buildSvgSparkline, renderVariantPickerHtml } =
      await import('./sidepanel/panel-view.js');
    const { formatCatalogueEntry } = await import('./i18n.js');

    const snapshotGlobals = (
      target: Record<string, unknown>,
      keys: readonly string[]
    ): (() => void) => {
      const entries = keys.map(
        (key) =>
          [
            key,
            Object.prototype.hasOwnProperty.call(target, key),
            target[key],
          ] as const
      );
      return () => {
        for (const [key, hadOwn, prevVal] of entries) {
          if (hadOwn) {
            target[key] = prevVal;
          } else {
            Reflect.deleteProperty(target, key);
          }
        }
      };
    };

    // 1. Negative VND voucher strings rejected before stripping non-digits.
    for (const neg of [
      '-50.000đ',
      '-50.000₫',
      '-50.000d',
      '\u22122.000.000đ',
      '- 2.000.000 ₫',
      '\u201350.000đ',
      '\u201450.000đ',
      '\ufe6350.000đ',
      '\uff0d50.000đ',
      '₫-50.000',
      '-₫50.000',
      'đ -50.000',
      'VND -2.000.000',
      'Voucher -50.000đ',
      '~ -50.000đ',
      -50_000,
    ] as const) {
      assert.equal(parseVndPriceText(neg), null, `must reject ${String(neg)}`);
    }
    assert.equal(parseVndPriceText('~ 28.990.000₫'), 28_990_000);
    assert.equal(parseVndPriceText('28.990.000₫ - 34.990.000₫'), 28_990_000);

    // 2. Token-safe bidirectional pickVariantOffer.
    const fullTitleOffers = [
      { sku: '8', name: 'iPhone 16 Pro Max 128GB Titan Đen' },
      { sku: '16', name: 'iPhone 16 Pro Max 256GB Titan Tự Nhiên' },
      { sku: '32', name: 'iPhone 16 Pro Max 512GB Titan Tự Nhiên' },
    ];
    assert.equal(
      pickVariantOffer(fullTitleOffers, '256GB'),
      fullTitleOffers[1]
    );
    assert.equal(
      pickVariantOffer(fullTitleOffers, '256 GB'),
      fullTitleOffers[1]
    );
    assert.equal(
      pickVariantOffer(fullTitleOffers, 'Titan Tự Nhiên - 256GB'),
      fullTitleOffers[1]
    );
    assert.equal(pickVariantOffer(fullTitleOffers, '8'), fullTitleOffers[0]);
    assert.equal(
      pickVariantOffer(
        [
          { sku: '8', name: '8GB' },
          { sku: '128', name: '128GB' },
        ],
        '128GB'
      )?.name,
      '128GB',
      'bare "8" or "8GB" must never match "128GB"'
    );
    assert.equal(
      pickVariantOffer(
        [
          { sku: '16', name: 'iPhone 16 128GB' },
          { sku: '17', name: 'iPhone 16 512GB' },
        ],
        'iPhone 16 - 256GB'
      ),
      null,
      'bare numeric SKU "16" must not match model number in selectedVariant'
    );
    const colorOffers = [{ name: 'Đen' }, { name: 'Đen Nhám' }];
    assert.equal(pickVariantOffer(colorOffers, 'Đen'), colorOffers[0]);
    assert.equal(pickVariantOffer(colorOffers, 'Đen Nhám'), colorOffers[1]);
    assert.equal(
      pickVariantOffer(colorOffers, 'Đen Nhám - 256GB'),
      colorOffers[1]
    );
    const multiAttrSkuOffers = [
      { sku: 'black', name: 'Galaxy S25 128GB Black' },
      { sku: 'silver', name: 'Galaxy S25 128GB Silver' },
      { sku: 'black-256', name: 'Galaxy S25 256GB Black' },
    ];
    assert.equal(
      pickVariantOffer(multiAttrSkuOffers, 'Black - 256GB'),
      multiAttrSkuOffers[2],
      'partial SKU token must not override conflicting offer.name storage'
    );
    const partialSkuColorOffers = [
      { sku: '256GB', name: 'iPhone 16 256GB Đen' },
      { sku: '256GB-WHT', name: 'iPhone 16 256GB Trắng' },
    ];
    assert.equal(
      pickVariantOffer(partialSkuColorOffers, 'Trắng - 256GB'),
      partialSkuColorOffers[1],
      'partial SKU "256GB" must not match wrong color offer'
    );
    const nfdSkuOffers = [
      { sku: 'Đen'.normalize('NFD') },
      { sku: 'Trắng'.normalize('NFD') },
    ];
    assert.equal(
      pickVariantOffer(nfdSkuOffers, 'Đen'.normalize('NFC')),
      nfdSkuOffers[0],
      'NFC normalization must match decomposed Vietnamese SKU'
    );

    // 3. Variant picker null-storage check, aria-pressed & sparkline aria-hidden.
    const nullStorageHtml = renderVariantPickerHtml({
      detectedStorageGb: null,
      selectedVariant: null,
      variantCandidates: [
        {
          storageGb: null,
          label: 'Tiêu chuẩn',
          slug: 'earbuds-std',
          minPrice: 1_990_000,
          maxPrice: 2_190_000,
        },
        {
          storageGb: null,
          label: 'Bản ANC',
          slug: 'earbuds-anc',
          minPrice: 2_990_000,
          maxPrice: 3_190_000,
        },
      ],
    });
    assert.ok(
      !/class="variant-btn[^"]*\bactive\b/.test(nullStorageHtml),
      'null storageGb must not mark all variant buttons .active'
    );
    assert.equal(
      (nullStorageHtml.match(/aria-pressed="false"/g) || []).length,
      2
    );
    const chosenNullStorageHtml = renderVariantPickerHtml({
      detectedStorageGb: null,
      selectedVariant: 'Bản ANC',
      matchStatus: 'canonical_model',
      variantCandidates: [
        {
          storageGb: null,
          label: 'Tiêu chuẩn',
          slug: 'earbuds-std',
          minPrice: 1_990_000,
          maxPrice: 2_190_000,
        },
        {
          storageGb: null,
          label: 'Bản ANC',
          slug: 'earbuds-anc',
          minPrice: 2_990_000,
          maxPrice: 3_190_000,
        },
      ],
    });
    assert.equal(
      (chosenNullStorageHtml.match(/class="variant-btn active"/g) || []).length,
      1
    );
    assert.equal(
      (chosenNullStorageHtml.match(/aria-pressed="true"/g) || []).length,
      1
    );
    assert.equal(
      (chosenNullStorageHtml.match(/aria-pressed="false"/g) || []).length,
      1
    );
    const sizedHtml = renderVariantPickerHtml({
      detectedStorageGb: 256,
      selectedVariant: null,
      matchStatus: 'canonical_model',
      variantCandidates: [
        {
          storageGb: 256,
          label: '256GB',
          slug: 'p-256',
          minPrice: 28_990_000,
          maxPrice: 29_990_000,
        },
        {
          storageGb: 512,
          label: '512GB',
          slug: 'p-512',
          minPrice: 33_990_000,
          maxPrice: 34_990_000,
        },
      ],
    });
    assert.ok(
      /class="variant-btn active"\s+aria-pressed="true"\s+data-variant="256GB"/.test(
        sizedHtml
      )
    );
    const sparkSvg = buildSvgSparkline([
      {
        id: '1',
        product_id: 'p',
        merchant_name: 'Shop A',
        platform: 'shopee',
        price: 28_990_000,
        price_original: null,
        recorded_at: '2026-11-01T00:00:00Z',
      },
      {
        id: '2',
        product_id: 'p',
        merchant_name: 'Shop A',
        platform: 'shopee',
        price: 27_990_000,
        price_original: null,
        recorded_at: '2026-11-02T00:00:00Z',
      },
    ]);
    assert.match(sparkSvg, /<svg\b[^>]*\baria-hidden="true"/);

    // 4. Hydration signature includes normalized originalPrice and title.
    const baseSigInput = {
      platform: 'shopee' as const,
      canonicalUrl: 'https://shopee.vn/iphone-16-pro-max-i.88.99',
      externalItemId: '99',
      externalShopId: '88',
      title: 'Shopee',
      selectedVariant: '256GB',
      price: 29_500_000,
      originalPrice: null as number | null,
      ratingStar: null,
      ratingCount: null,
    };
    const sigInitial = buildProductSignalSignature(baseSigInput);
    const sigHydratedTitle = buildProductSignalSignature({
      ...baseSigInput,
      title: 'iPhone 16 Pro Max 256GB VN/A',
    });
    const sigHydratedOriginal = buildProductSignalSignature({
      ...baseSigInput,
      title: 'iPhone 16 Pro Max 256GB VN/A',
      originalPrice: 39_990_000,
    });
    assert.notEqual(sigInitial, sigHydratedTitle, 'hydrated title changes sig');
    assert.notEqual(
      sigHydratedTitle,
      sigHydratedOriginal,
      'hydrated originalPrice changes sig'
    );
    assert.equal(
      buildProductSignalSignature({
        ...baseSigInput,
        title: '  iPhone 16\n  Pro Max 256GB VN/A  ',
        originalPrice: 29_500_000,
      }),
      sigHydratedTitle,
      'whitespace churn or non-discount originalPrice <= price keeps sig stable'
    );
    assert.notEqual(
      buildProductSignalSignature({
        ...baseSigInput,
        selectedVariant: 'A|B',
        title: 'C',
      }),
      buildProductSignalSignature({
        ...baseSigInput,
        selectedVariant: 'A',
        title: 'B|C',
      }),
      'pipe characters inside fields must not collide across field boundaries'
    );

    // 5. WCAG 2.5.3 Label in Name + live content-script SPA hydration re-lookup.
    const removeParens = (v: string): string => {
      let prev = '';
      let cur = v;
      while (cur !== prev) {
        prev = cur;
        cur = cur.replace(/\([^()]*\)/g, '');
      }
      return cur;
    };
    const axeTokens = (v: string): string[] =>
      removeParens(v.toLowerCase().normalize('NFKD'))
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim()
        .split(/\s+/)
        .filter(Boolean);
    const isLabelInName = (visible: string, ariaName: string): boolean => {
      const needle = axeTokens(visible);
      if (needle.length === 0) return true;
      const hay = axeTokens(ariaName);
      for (let i = 0; i + needle.length <= hay.length; i++) {
        if (needle.every((w, j) => w === hay[i + j])) return true;
      }
      return false;
    };
    const catalogues = readLocaleCatalogues();
    {
      const g = globalThis as Record<string, unknown>;
      const restoreI18nChrome = snapshotGlobals(g, ['chrome']);
      try {
        for (const locale of ['vi', 'en'] as const) {
          const cat = catalogues[locale];
          g.chrome = {
            i18n: {
              getUILanguage: () => locale,
              getMessage: (key: string, subs?: string | string[]) => {
                const entry = cat[key];
                if (!entry) return '';
                const list = Array.isArray(subs)
                  ? subs
                  : subs !== undefined
                    ? [subs]
                    : [];
                return formatCatalogueEntry(entry, list);
              },
            },
          };
          const detailsCta = formatCatalogueEntry(cat.pillDetails!);
          const radarTrap = formatCatalogueEntry(cat.pillRadarTrap!, ['35']);
          const authentic = formatCatalogueEntry(cat.pillAuthentic!, ['89']);
          const expertLabel = formatCatalogueEntry(cat.pillExpertLabel!);
          const unratedLabel = formatCatalogueEntry(cat.pillBuyerUnrated!);
          const ratingChip = `4.4 ${authentic}`;
          const expertChip = `${expertLabel} 4.2`;
          const summary = formatCatalogueEntry(cat.pillCheaperAt!, [
            '3',
            '-1.500.000 ₫',
          ]);
          const aria = buildPillAriaLabel('Fake sale', summary, [
            radarTrap,
            ratingChip,
            expertChip,
          ]);
          const visible = `Rate Fake sale ${radarTrap} ${ratingChip} ${expertChip} ${summary} ${detailsCta}`;
          assert.equal(
            isLabelInName(visible, aria),
            true,
            `buildPillAriaLabel must satisfy WCAG 2.5.3 in locale ${locale}`
          );
          const unratedAria = buildPillAriaLabel('Fair', summary, [
            null,
            unratedLabel,
            null,
          ]);
          const unratedVisible = `Rate Fair ${unratedLabel} ${summary} ${detailsCta}`;
          assert.equal(
            isLabelInName(unratedVisible, unratedAria),
            true,
            `buildPillAriaLabel (unrated) must satisfy WCAG 2.5.3 in locale ${locale}`
          );
        }
      } finally {
        restoreI18nChrome();
      }
    }

    // Live content-script hydration & rendered Shadow DOM pill WCAG 2.5.3 check.
    {
      const g = globalThis as Record<string, unknown>;
      const hadWindowBefore = Object.prototype.hasOwnProperty.call(g, 'window');
      const restoreDomGlobals = snapshotGlobals(g, [
        'window',
        'document',
        'MutationObserver',
        'requestAnimationFrame',
        'setTimeout',
        'clearTimeout',
        'chrome',
      ]);
      let h1Text = 'iPhone 16';
      let delText = '';
      let shadowHtml = '';
      let mutationCb: (() => void) | null = null;
      const rafQ: Array<() => unknown> = [];
      const timerQ: Array<() => unknown> = [];
      const sentSignals: Array<Record<string, unknown>> = [];
      const flush = async () => {
        while (timerQ.length > 0 || rafQ.length > 0) {
          while (timerQ.length > 0) await timerQ.shift()!();
          while (rafQ.length > 0) await rafQ.shift()!();
        }
      };
      const shadowRoot = {
        get innerHTML() {
          return shadowHtml;
        },
        set innerHTML(v: string) {
          shadowHtml = v;
        },
        getElementById: () => ({ addEventListener() {} }),
      };
      let hostMounted = false;
      const hostEl = {
        id: '',
        shadowRoot: null as typeof shadowRoot | null,
        attachShadow() {
          this.shadowRoot = shadowRoot;
          return shadowRoot;
        },
        remove() {
          hostMounted = false;
        },
      };
      try {
        g.window = {
          location: { href: 'https://shopee.vn/iphone-16-pro-max-i.88.99' },
        };
        g.document = {
          title: 'Shopee',
          body: {
            appendChild() {
              hostMounted = true;
            },
          },
          getElementById: (id: string) =>
            id === 'rate-vn-trust-pill-host' && hostMounted ? hostEl : null,
          createElement: () => hostEl,
          querySelectorAll: () => [],
          querySelector: (sel: string) => {
            if (sel === 'h1') return { textContent: h1Text };
            if (sel === '.pqTWkA') return { textContent: '29.500.000₫' };
            if (sel === 'del' && delText) return { textContent: delText };
            return null;
          },
        };
        g.MutationObserver = class {
          constructor(cb: () => void) {
            mutationCb = cb;
          }
          observe() {}
        };
        g.requestAnimationFrame = (cb: () => unknown) => {
          rafQ.push(cb);
          return rafQ.length;
        };
        g.setTimeout = ((cb: () => unknown) => {
          timerQ.push(cb);
          return timerQ.length;
        }) as unknown;
        g.clearTimeout = () => {};
        g.chrome = {
          runtime: {
            sendMessage: async (msg: { signal?: Record<string, unknown> }) => {
              if (msg.signal) sentSignals.push(msg.signal);
              const orig = Number(msg.signal?.originalPrice ?? 0);
              return {
                ok: true,
                data: {
                  matchStatus: 'exact_listing',
                  isAccessoryOrPart: false,
                  priceAssessment: {
                    verdict:
                      orig > 29_500_000 ? 'inflated_fake_sale' : 'above_market',
                    badgeLabel:
                      orig > 29_500_000 ? 'Giảm giá ảo' : 'Cao hơn thị trường',
                    explanation: 'Test',
                    cheaperOfferCount: 2,
                    maxSavingsAmount: 1_000_000,
                    marketMinPrice: 28_500_000,
                  },
                  masterProduct: { rating_score_5: 4.5 },
                  reviewSummary: { total_analyzed: 20, authentic_pct: 90 },
                  radarSignal:
                    orig > 29_500_000
                      ? {
                          verdict: 'fake_sale_trap',
                          savingsPct: 0,
                          fakeMarkupPct: 35,
                          spreadPct: 12,
                        }
                      : null,
                },
              };
            },
          },
        };
        await import('./content/content-script.js');
        await flush();
        assert.equal(sentSignals.length, 1);
        assert.equal(sentSignals[0]!.originalPrice, null);
        mutationCb!();
        await flush();
        assert.equal(
          sentSignals.length,
          1,
          'unchanged DOM must not re-trigger'
        );
        delText = '39.990.000₫';
        mutationCb!();
        await flush();
        assert.equal(
          sentSignals.length,
          2,
          'hydrated originalPrice must re-lookup'
        );
        assert.equal(sentSignals[1]!.originalPrice, 39_990_000);
        const triggerStart = shadowHtml.indexOf('id="rate-pill-trigger"');
        const triggerClose = shadowHtml.indexOf('</button>', triggerStart);
        assert.ok(triggerStart >= 0 && triggerClose > triggerStart);
        const pillMarkup = shadowHtml.slice(triggerStart, triggerClose);
        const ariaMatch = pillMarkup.match(/aria-label="([^"]+)"/);
        assert.ok(ariaMatch?.[1], 'pill trigger must carry aria-label');
        const visibleDomText = pillMarkup
          .replace(/^[^>]*>/, '')
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        assert.ok(visibleDomText.includes('Chi tiết'));
        assert.equal(isLabelInName(visibleDomText, ariaMatch![1]!), true);
        assert.ok(
          shadowHtml.includes('id="rate-pill-dismiss"'),
          'pill must render a sibling dismiss button'
        );
        h1Text = 'Điện thoại Apple iPhone 16 Pro Max 256GB VN/A';
        mutationCb!();
        await flush();
        assert.equal(sentSignals.length, 3, 'hydrated title must re-lookup');
      } finally {
        restoreDomGlobals();
      }
      assert.equal(
        Object.prototype.hasOwnProperty.call(g, 'window'),
        hadWindowBefore,
        'globalThis.window presence must be cleanly restored'
      );
    }

    // 6. Service worker: clear stale lookup_tab_<id> & update badge after variant fetch.
    {
      const g = globalThis as Record<string, unknown>;
      const restoreSwGlobals = snapshotGlobals(g, ['chrome', 'fetch']);
      const sessionMap = new Map<string, unknown>();
      const localMap = new Map<string, unknown>([
        ['apiBaseUrl', 'https://rate.vn'],
        ['crowdContributeOptIn', false],
      ]);
      const badges = new Map<number, { text: string; color?: string }>();
      let delayLocalGetOnce = false;
      let onLocalGetBlocked: (() => void) | null = null;
      let releaseLocalGet: (() => void) | null = null;
      let delayBadgeTextOnce = false;
      let onBadgeTextBlocked: (() => void) | null = null;
      let releaseBadgeText: (() => void) | null = null;
      let onMsg:
        | ((
            m: Record<string, unknown>,
            s: Record<string, unknown>,
            cb: (r: unknown) => void
          ) => boolean | void)
        | null = null;
      let activeTabId = 42;
      let fetchResponder: (url: string) => Response | Promise<Response> = () =>
        new Response(JSON.stringify({ ok: true, data: null }), { status: 200 });
      try {
        g.chrome = {
          runtime: {
            id: 'rate-test-ext',
            getURL: (p: string) => `chrome-extension://rate-test-ext/${p}`,
            getManifest: () => ({ version: '2.0.0' }),
            onStartup: { addListener() {} },
            onInstalled: { addListener() {} },
            onMessage: {
              addListener(fn: typeof onMsg) {
                onMsg = fn;
              },
            },
          },
          storage: {
            local: {
              get: async (k?: string | string[]) => {
                if (delayLocalGetOnce) {
                  delayLocalGetOnce = false;
                  const gate = new Promise<void>((r) => {
                    releaseLocalGet = r;
                  });
                  onLocalGetBlocked?.();
                  await gate;
                }
                const keys = Array.isArray(k) ? k : k ? [k] : [];
                return Object.fromEntries(
                  keys
                    .filter((x) => localMap.has(x))
                    .map((x) => [x, localMap.get(x)])
                );
              },
              set: async (items: Record<string, unknown>) => {
                for (const [k, v] of Object.entries(items)) localMap.set(k, v);
              },
              remove: async (k: string | string[]) => {
                for (const x of Array.isArray(k) ? k : [k]) localMap.delete(x);
              },
            },
            session: {
              get: async (k?: string | string[]) => {
                const keys = Array.isArray(k) ? k : k ? [k] : [];
                return Object.fromEntries(
                  keys
                    .filter((x) => sessionMap.has(x))
                    .map((x) => [x, sessionMap.get(x)])
                );
              },
              set: async (items: Record<string, unknown>) => {
                for (const [k, v] of Object.entries(items)) {
                  sessionMap.set(k, v);
                }
              },
            },
          },
          sidePanel: { setPanelBehavior: async () => {}, open: async () => {} },
          action: {
            setBadgeText: async ({
              text,
              tabId,
            }: {
              text: string;
              tabId?: number;
            }) => {
              if (tabId) badges.set(tabId, { ...badges.get(tabId), text });
              if (delayBadgeTextOnce) {
                delayBadgeTextOnce = false;
                const gate = new Promise<void>((r) => {
                  releaseBadgeText = r;
                });
                onBadgeTextBlocked?.();
                await gate;
              }
            },
            setBadgeBackgroundColor: async ({
              color,
              tabId,
            }: {
              color: string;
              tabId?: number;
            }) => {
              if (tabId) {
                badges.set(tabId, {
                  text: badges.get(tabId)?.text ?? '',
                  color,
                });
              }
            },
            onClicked: { addListener() {} },
          },
          tabs: {
            query: async () => [{ id: activeTabId, active: true }],
            create: async () => ({ id: 1 }),
          },
        };
        g.fetch = (async (input: string | URL) =>
          fetchResponder(String(input))) as unknown;
        await import('./background/service-worker.js');
        assert.ok(onMsg, 'service worker registered onMessage listener');
        const callSw = (
          msg: Record<string, unknown>,
          sender: Record<string, unknown>
        ) =>
          new Promise<Record<string, unknown>>((resolve) => {
            onMsg!(msg, sender, (res) =>
              resolve(res as Record<string, unknown>)
            );
          });
        const mkLookup = (
          matchStatus: string,
          verdict: string
        ): Record<string, unknown> => ({
          matchStatus,
          isAccessoryOrPart: false,
          priceAssessment: { verdict },
        });

        // (a) Active tab 42 populates lookup_tab_42, then clears it on null and on 503.
        fetchResponder = () =>
          new Response(
            JSON.stringify({
              ok: true,
              data: mkLookup('exact_listing', 'fair_market_price'),
            }),
            { status: 200 }
          );
        await callSw(
          { type: 'RATE_PRODUCT_DETECTED', signal: baseSigInput },
          { tab: { id: 42, active: true } }
        );
        assert.ok(sessionMap.get('lookup_tab_42'));
        assert.equal(badges.get(42)?.text, 'OK');

        fetchResponder = () =>
          new Response(JSON.stringify({ ok: true, data: null }), {
            status: 200,
          });
        await callSw(
          { type: 'RATE_PRODUCT_DETECTED', signal: baseSigInput },
          { tab: { id: 42, active: true } }
        );
        assert.equal(
          sessionMap.get('lookup_tab_42'),
          null,
          'lookup_tab_<id> must clear when lookup data is null'
        );
        assert.equal(sessionMap.get('lookup_tab_latest'), null);
        assert.equal(badges.get(42)?.text, '');

        fetchResponder = () =>
          new Response(
            JSON.stringify({
              ok: true,
              data: mkLookup('ambiguous_variant', 'insufficient_data'),
            }),
            { status: 200 }
          );
        await callSw(
          {
            type: 'RATE_PRODUCT_DETECTED',
            signal: { ...baseSigInput, selectedVariant: null },
          },
          { tab: { id: 42, active: true } }
        );
        assert.equal(badges.get(42)?.text, '?');

        // Background tab 99 failure clears lookup_tab_99 without touching lookup_tab_latest.
        sessionMap.set(
          'lookup_tab_99',
          mkLookup('exact_listing', 'genuine_deal')
        );
        fetchResponder = () => new Response('err', { status: 503 });
        await callSw(
          { type: 'RATE_PRODUCT_DETECTED', signal: baseSigInput },
          { tab: { id: 99, active: false } }
        );
        assert.equal(sessionMap.get('lookup_tab_99'), null);
        assert.ok(
          sessionMap.get('lookup_tab_latest'),
          'background tab failure must not clobber active lookup_tab_latest'
        );

        // (b) Variant selection in RATE_SIDEPANEL_FETCH_FULL updates tab 42 badge from '?' -> 'TỐT'.
        fetchResponder = () =>
          new Response(
            JSON.stringify({
              ok: true,
              data: mkLookup('canonical_model', 'genuine_deal'),
            }),
            { status: 200 }
          );
        const panelSender = {
          id: 'rate-test-ext',
          url: 'chrome-extension://rate-test-ext/sidepanel/sidepanel.html',
        };
        const fullRes = await callSw(
          { type: 'RATE_SIDEPANEL_FETCH_FULL', selectedVariant: '256GB' },
          panelSender
        );
        assert.equal(fullRes.ok, true);
        assert.equal(
          badges.get(42)?.text,
          'TỐT',
          'RATE_SIDEPANEL_FETCH_FULL must update action badge once variant resolves'
        );

        // (c) Non-product active tab 77 falling back to tab_latest must NOT get tab 42's badge/cache.
        activeTabId = 77;
        await callSw(
          { type: 'RATE_SIDEPANEL_FETCH_FULL', selectedVariant: '512GB' },
          panelSender
        );
        assert.equal(
          badges.has(77),
          false,
          'unrelated non-product tab must not inherit previous tab badge'
        );
        assert.equal(sessionMap.has('tab_77'), false);
        assert.equal(sessionMap.has('lookup_tab_77'), false);

        // (d) Overlapping full lookups on tab 42 reject slower superseded responses.
        activeTabId = 42;
        const pendingResolvers: Array<(r: Response) => void> = [];
        fetchResponder = () =>
          new Promise<Response>((resolve) => {
            pendingResolvers.push(resolve);
          });
        const firstFull = callSw(
          { type: 'RATE_SIDEPANEL_FETCH_FULL', selectedVariant: '256GB' },
          panelSender
        );
        while (pendingResolvers.length < 1) {
          await new Promise((r) => setTimeout(r, 0));
        }
        const secondFull = callSw(
          { type: 'RATE_SIDEPANEL_FETCH_FULL', selectedVariant: '512GB' },
          panelSender
        );
        while (pendingResolvers.length < 2) {
          await new Promise((r) => setTimeout(r, 0));
        }
        pendingResolvers[1]!(
          new Response(
            JSON.stringify({
              ok: true,
              data: mkLookup('canonical_model', 'inflated_fake_sale'),
            }),
            { status: 200 }
          )
        );
        const secondDone = await secondFull;
        assert.equal(secondDone.stale, undefined);
        assert.equal(badges.get(42)?.text, 'ẢO!');
        pendingResolvers[0]!(
          new Response(
            JSON.stringify({
              ok: true,
              data: mkLookup('canonical_model', 'genuine_deal'),
            }),
            { status: 200 }
          )
        );
        const firstDone = await firstFull;
        assert.equal(firstDone.stale, true);
        assert.equal(
          badges.get(42)?.text,
          'ẢO!',
          'superseded earlier variant lookup must not overwrite newer badge'
        );
        assert.equal(
          (
            sessionMap.get('lookup_tab_42') as {
              priceAssessment?: { verdict?: string };
            }
          )?.priceAssessment?.verdict,
          'inflated_fake_sale'
        );

        // (e) New RATE_PRODUCT_DETECTED arriving while RATE_SIDEPANEL_FETCH_FULL awaits settings must not be overwritten.
        fetchResponder = (url: string) => {
          const parsed = new URL(url);
          const isProductB = parsed.searchParams.get('title') === 'Product B';
          return new Response(
            JSON.stringify({
              ok: true,
              data: mkLookup(
                'canonical_model',
                isProductB ? 'inflated_fake_sale' : 'genuine_deal'
              ),
            }),
            { status: 200 }
          );
        };
        await callSw(
          {
            type: 'RATE_PRODUCT_DETECTED',
            signal: { ...baseSigInput, title: 'Product A' },
          },
          { tab: { id: 42, active: true } }
        );
        assert.equal(badges.get(42)?.text, 'TỐT');
        delayLocalGetOnce = true;
        const blockedAtSettings = new Promise<void>((r) => {
          onLocalGetBlocked = r;
        });
        const inFlightFullA = callSw(
          { type: 'RATE_SIDEPANEL_FETCH_FULL', selectedVariant: '256GB' },
          panelSender
        );
        await blockedAtSettings;
        await callSw(
          {
            type: 'RATE_PRODUCT_DETECTED',
            signal: {
              ...baseSigInput,
              canonicalUrl: 'https://shopee.vn/galaxy-s25-ultra-i.88.100',
              title: 'Product B',
              selectedVariant: null,
            },
          },
          { tab: { id: 42, active: true } }
        );
        assert.equal(badges.get(42)?.text, 'ẢO!');
        releaseLocalGet!();
        const staleFullA = await inFlightFullA;
        assert.equal(
          staleFullA.stale,
          true,
          'full lookup started before newer tab detection must be marked stale'
        );
        assert.equal(
          badges.get(42)?.text,
          'ẢO!',
          'stale full lookup must not overwrite newer product badge'
        );
        assert.equal(
          (
            sessionMap.get('lookup_tab_42') as {
              priceAssessment?: { verdict?: string };
            }
          )?.priceAssessment?.verdict,
          'inflated_fake_sale'
        );
        assert.equal(
          (
            sessionMap.get('tab_42') as {
              signal?: { title?: string; selectedVariant?: string | null };
            }
          )?.signal?.title,
          'Product B',
          'stale overrideVariant write must not clobber newer tab_42 signal'
        );

        // (f) Newer detection completing while updateActionBadge awaits setBadgeText must keep newer badge color & cache.
        await callSw(
          {
            type: 'RATE_PRODUCT_DETECTED',
            signal: { ...baseSigInput, title: 'Product A' },
          },
          { tab: { id: 42, active: true } }
        );
        delayBadgeTextOnce = true;
        const blockedAtBadge = new Promise<void>((r) => {
          onBadgeTextBlocked = r;
        });
        const badgeBlockedFullA = callSw(
          { type: 'RATE_SIDEPANEL_FETCH_FULL' },
          panelSender
        );
        await blockedAtBadge;
        await callSw(
          {
            type: 'RATE_PRODUCT_DETECTED',
            signal: {
              ...baseSigInput,
              canonicalUrl: 'https://shopee.vn/galaxy-s25-ultra-i.88.100',
              title: 'Product B',
            },
          },
          { tab: { id: 42, active: true } }
        );
        assert.equal(badges.get(42)?.text, 'ẢO!');
        assert.equal(badges.get(42)?.color, '#d83030');
        releaseBadgeText!();
        const staleBadgeFullA = await badgeBlockedFullA;
        assert.equal(staleBadgeFullA.stale, true);
        assert.equal(
          badges.get(42)?.color,
          '#d83030',
          'superseded badge write must not overwrite newer badge color'
        );
        assert.equal(
          (
            sessionMap.get('lookup_tab_42') as {
              priceAssessment?: { verdict?: string };
            }
          )?.priceAssessment?.verdict,
          'inflated_fake_sale',
          'superseded lookup after badge await must not overwrite lookup_tab_42'
        );

        // (g) DOS/Rate#1682: RATE_UPDATE_SETTINGS changing apiBaseUrl rotates
        // the old server's submitter id immediately even when the old server is held.
        const heldOriginId = '77777777-8888-4999-8aaa-bbbbbbbbbbbb';
        localMap.set('apiBaseUrl', 'https://rate.vn');
        localMap.set('crowdContributeOptIn', true);
        localMap.set('crowdConsentVersion', 2);
        localMap.set('observationSubmitter', {
          id: heldOriginId,
          apiBaseUrl: 'https://rate.vn',
        });
        localMap.set('observationHoldUntil', {
          'https://rate.vn': Date.now() + 1_800_000,
        });
        const eraseCallsOnHeld: string[] = [];
        fetchResponder = (url: string) => {
          eraseCallsOnHeld.push(url);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        };
        const settingsRes = await callSw(
          { type: 'RATE_UPDATE_SETTINGS', apiBaseUrl: 'http://localhost:3000' },
          panelSender
        );
        assert.equal(settingsRes.ok, true);
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(
          localMap.has('observationSubmitter'),
          false,
          'server change in RATE_UPDATE_SETTINGS must evict previous origin submitter id'
        );
        assert.deepEqual(localMap.get('observationPendingErasure'), [
          { id: heldOriginId, apiBaseUrl: 'https://rate.vn' },
        ]);
        assert.equal(
          eraseCallsOnHeld.length,
          0,
          'held previous origin must not receive DELETE during its hold window'
        );

        // Once opted out and the hold expires, the next product visit flushes
        // the pending erasure automatically even while crowdContributeOptIn=false.
        localMap.set('crowdContributeOptIn', false);
        localMap.set('observationHoldUntil', {});
        await callSw(
          { type: 'RATE_PRODUCT_DETECTED', signal: baseSigInput },
          { tab: { id: 42, active: true } }
        );
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(
          eraseCallsOnHeld.some((u) => {
            const parsed = new URL(u);
            return (
              parsed.origin === 'https://rate.vn' &&
              parsed.pathname === '/api/v1/rate/extension/submitter'
            );
          }),
          true,
          'opted-out page visit must flush pending erasure once hold expires'
        );
        assert.equal(localMap.has('observationPendingErasure'), false);
      } finally {
        restoreSwGlobals();
      }
    }
    console.log(
      '  ✅ [Hydration sig, negative VND, variant tokens, picker/badge & WCAG 2.5.3 (#1664)] Verified'
    );
  }

  // DOS/Rate#1710: a stale full lookup is fetched again when no newer panel
  // load started, because a newer detection that resolves to the same product
  // writes an unchanged lookup_tab_latest and Chrome fires no onChanged.
  {
    const g = globalThis as Record<string, unknown>;
    const previousGlobals = ['chrome', 'document'].map(
      (key) => [key, Object.getOwnPropertyDescriptor(g, key)] as const
    );
    type Reply = Record<string, unknown>;
    const sent: Array<Record<string, unknown>> = [];
    let replies: Array<Reply | Promise<Reply>> = [];
    const storageListeners: Array<
      (changes: Record<string, unknown>, area: string) => void
    > = [];
    let pickVariant: (() => void) | undefined;
    const variantButton = {
      getAttribute: () => 'Red',
      addEventListener: (_type: string, fn: () => void) => {
        pickVariant = fn;
      },
    };
    const root = {
      innerHTML: '',
      querySelector: () => null,
      querySelectorAll: (selector: string) =>
        selector === '.variant-btn' ? [variantButton] : [],
    };
    let onReady: (() => void) | undefined;
    const settle = () => new Promise((r) => setTimeout(r, 5));
    try {
      g.chrome = {
        runtime: {
          sendMessage: (msg: Record<string, unknown>) => {
            sent.push(msg);
            if (msg.type !== 'RATE_SIDEPANEL_FETCH_FULL') {
              return Promise.resolve({ ok: false });
            }
            return Promise.resolve(
              replies.shift() ?? { ok: false, status: 500 }
            );
          },
        },
        storage: {
          onChanged: {
            addListener: (
              fn: (changes: Record<string, unknown>, area: string) => void
            ) => storageListeners.push(fn),
          },
        },
      };
      g.document = {
        documentElement: {},
        title: '',
        querySelectorAll: () => [],
        getElementById: (id: string) => (id === 'panel-root' ? root : null),
        addEventListener: (type: string, fn: () => void) => {
          if (type === 'DOMContentLoaded') onReady = fn;
        },
      };
      await import('./sidepanel/sidepanel.js');
      assert.ok(onReady, 'the panel waits for DOMContentLoaded');

      const fullLookups = () =>
        sent.filter((m) => m.type === 'RATE_SIDEPANEL_FETCH_FULL').length;
      const failed = { ok: false, status: 500 };

      // (a) Stale reply, no newer panel load: the panel fetches again once
      // and renders the fresh reply instead of staying on the old state.
      replies = [{ ok: true, stale: true, signal: null, data: null }, failed];
      onReady!();
      await settle();
      assert.equal(
        fullLookups(),
        2,
        'a stale reply with no newer panel load must be fetched again'
      );
      assert.ok(
        root.innerHTML.length > 0,
        'the panel renders the reply fetched after the stale one'
      );

      // (b) The retry is bounded: two stale replies in a row stop after one
      // extra fetch, so two panels cannot keep invalidating each other.
      sent.length = 0;
      root.innerHTML = '';
      replies = [
        { ok: true, stale: true, signal: null, data: null },
        { ok: true, stale: true, signal: null, data: null },
        failed,
      ];
      storageListeners.forEach((fn) =>
        fn({ lookup_tab_latest: { newValue: null } }, 'session')
      );
      await settle();
      assert.equal(fullLookups(), 2, 'at most one retry per panel load');
      assert.equal(root.innerHTML, '', 'a stale reply is never rendered');

      // (c) A stale reply superseded by a newer panel load is dropped, not
      // retried: the newer load already fetches the current product.
      sent.length = 0;
      let releaseFirst: (reply: Reply) => void = () => {};
      replies = [
        new Promise<Reply>((resolve) => {
          releaseFirst = resolve;
        }),
        failed,
      ];
      const reload = () =>
        storageListeners.forEach((fn) =>
          fn({ lookup_tab_latest: { newValue: null } }, 'session')
        );
      reload();
      await settle();
      reload();
      await settle();
      releaseFirst({ ok: true, stale: true, signal: null, data: null });
      await settle();
      assert.equal(
        fullLookups(),
        2,
        'a stale reply from a superseded panel load must not be retried'
      );

      // (d) A stale variant load is retried without the variant, as the
      // onChanged reload would be: the newer detection may be another product,
      // and the service worker saves a requested variant onto the tab signal.
      replies = [
        {
          ok: true,
          signal: {
            title: 'Phone A',
            platform: 'shopee',
            url: 'https://shopee.vn/phone-a-i.1.2',
          },
          data: {
            matchStatus: 'matched',
            platform: 'shopee',
            canonicalUrl: null,
            detectedStorageGb: null,
            isAccessoryOrPart: false,
            accessoryReason: null,
            variantCandidates: [],
            masterProduct: null,
            matchedOffer: null,
            topCheaperOffers: [],
            allOffers: [],
            merchantProfile: null,
            reviewSummary: null,
            priceHistory: null,
            compareUrl: null,
            productDetailUrl: null,
            priceAssessment: {
              verdict: 'fair_price',
              badgeLabel: 'Giá hợp lý',
              explanation: '',
              observedPrice: 10_000_000,
              observedOriginalPrice: null,
              claimedDiscountPct: 0,
              marketMedianPrice: 10_000_000,
            },
          },
        },
      ];
      reload();
      await settle();
      assert.ok(pickVariant, 'the product card offers a variant');
      sent.length = 0;
      replies = [{ ok: true, stale: true, signal: null, data: null }, failed];
      pickVariant!();
      await settle();
      assert.deepEqual(
        sent
          .filter((m) => m.type === 'RATE_SIDEPANEL_FETCH_FULL')
          .map((m) => m.selectedVariant),
        ['Red', null],
        'the retry after a stale variant load must not resend the variant'
      );
    } finally {
      for (const [key, descriptor] of previousGlobals) {
        if (descriptor) Object.defineProperty(g, key, descriptor);
        else delete g[key];
      }
    }
    console.log(
      '  ✅ [Side panel refetches a stale full lookup once (#1710)] Verified'
    );
  }

  // DOS/Rate#1720: canonical merchant trust colours, positive bounded VND
  // verdict params, and aria-hidden brand-dot in sidepanel.html.
  {
    const { merchantTrustColor } = await import('./sidepanel/panel-view.js');
    const { MAX_VALID_EXTENSION_VND_PRICE } =
      await import('./security-guards.js');
    const { verdictTexts } = await import('./verdict-display.js');

    assert.equal(
      merchantTrustColor({ risk_score: 0, trust_score: 100 }),
      'var(--green-text)'
    );
    assert.equal(
      merchantTrustColor({ risk_score: 19.9, trust_score: 80 }),
      'var(--green-text)'
    );
    assert.equal(
      merchantTrustColor({ risk_score: null, trust_score: 81 }),
      'var(--green-text)'
    );
    assert.equal(merchantTrustColor({ trust_score: 84 }), 'var(--green-text)');
    assert.equal(
      merchantTrustColor({ risk_score: 20, trust_score: 80 }),
      'var(--amber-text)'
    );
    assert.equal(
      merchantTrustColor({ risk_score: 35, trust_score: 65 }),
      'var(--amber-text)'
    );
    assert.equal(
      merchantTrustColor({ risk_score: 49.9, trust_score: 50 }),
      'var(--amber-text)'
    );
    assert.equal(
      merchantTrustColor({ risk_score: null, trust_score: 80 }),
      'var(--amber-text)'
    );
    assert.equal(
      merchantTrustColor({ risk_score: null, trust_score: 60 }),
      'var(--amber-text)'
    );
    assert.equal(
      merchantTrustColor({ risk_score: null, trust_score: 51 }),
      'var(--amber-text)'
    );
    assert.equal(
      merchantTrustColor({ risk_score: 50, trust_score: 50 }),
      'var(--danger-text)'
    );
    assert.equal(
      merchantTrustColor({ risk_score: 80, trust_score: 20 }),
      'var(--danger-text)'
    );
    assert.equal(
      merchantTrustColor({ risk_score: null, trust_score: 50 }),
      'var(--danger-text)'
    );
    assert.equal(
      merchantTrustColor({ risk_score: null, trust_score: 0 }),
      'var(--danger-text)'
    );
    assert.equal(
      merchantTrustColor({ risk_score: 55, trust_score: 90 }),
      'var(--danger-text)'
    );
    assert.equal(
      merchantTrustColor({ risk_score: 12, trust_score: 40 }),
      'var(--green-text)'
    );
    for (const unknown of [
      null,
      undefined,
      {},
      { risk_score: null, trust_score: null },
      { risk_score: Number.NaN, trust_score: Number.POSITIVE_INFINITY },
    ]) {
      assert.equal(merchantTrustColor(unknown), 'var(--text-muted)');
    }

    const fallback = {
      badgeLabel: 'Server fallback label',
      explanation: 'Server fallback explanation',
    };
    const expectedFallback = {
      label: fallback.badgeLabel,
      explanation: fallback.explanation,
    };
    for (const badPrice of [
      0,
      -0,
      -50_000,
      0.0001,
      MAX_VALID_EXTENSION_VND_PRICE + 1,
      Number.POSITIVE_INFINITY,
    ]) {
      const rendered = verdictTexts({
        ...fallback,
        messageKey: 'fair_market',
        messageParams: {
          effectivePrice: badPrice,
          marketMedianPrice: 20_000_000,
        },
      });
      assert.deepEqual(rendered, expectedFallback);
      assert.equal(rendered.explanation.includes('0 ₫'), false);
      assert.deepEqual(
        verdictTexts({
          ...fallback,
          messageKey: 'accessory_price_floor',
          messageParams: { observedPrice: 50_000, minimumPrice: badPrice },
        }),
        expectedFallback
      );
      assert.deepEqual(
        verdictTexts({
          ...fallback,
          messageKey: 'fake_discount',
          messageParams: {
            originalPrice: 25_000_000,
            claimedDiscountPct: 10,
            effectivePrice: 22_500_000,
            marketMedianPrice: 21_000_000,
            histMax: badPrice,
          },
        }),
        expectedFallback
      );
    }
    const maxEdge = verdictTexts({
      ...fallback,
      messageKey: 'fair_market',
      messageParams: {
        effectivePrice: 1,
        marketMedianPrice: MAX_VALID_EXTENSION_VND_PRICE,
      },
    });
    assert.ok(maxEdge.explanation.includes('1 ₫'));
    assert.ok(maxEdge.explanation.includes('1.000.000.000 ₫'));

    const panelHtml = fs.readFileSync(
      path.resolve(__dirname, 'sidepanel/sidepanel.html'),
      'utf8'
    );
    assert.ok(
      panelHtml.includes('<span class="brand-dot" aria-hidden="true"></span>')
    );
    assert.equal(
      /<span class="brand-dot"(?!\s+aria-hidden="true")/.test(panelHtml),
      false
    );

    // Runtime check of Side Panel Merchant card + Merchant Trust Directory feed.
    const g = globalThis as Record<string, unknown>;
    const previousGlobals = ['chrome', 'document', 'fetch'].map(
      (key) => [key, Object.getOwnPropertyDescriptor(g, key)] as const
    );
    const root = {
      innerHTML: '',
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const trustSlot = { innerHTML: '' };
    const storageListeners: Array<
      (c: Record<string, unknown>, a: string) => void
    > = [];
    let currentMerchant: ExtensionLookupData['merchantProfile'] = {
      id: 'm-scam',
      name: 'Scam Flagged Shop',
      is_official: false,
      trust_score: 20,
      risk_score: 80,
      dosafe_risk_score: 80,
      review_risk_score: 10,
    };
    let onReady: (() => void) | undefined;
    const settle = () => new Promise((r) => setTimeout(r, 10));
    try {
      g.fetch = (url: unknown) => {
        if (String(url).includes('/api/v1/rate/merchants')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              ok: true,
              data: [
                {
                  id: 'd1',
                  platform: 'shopee',
                  name: 'Clean 84',
                  slug: 'c84',
                  is_official: true,
                  dosafe_risk_score: 16,
                  review_risk_score: 10,
                  risk_score: 16,
                  trust_score: 84,
                  product_count: 5,
                },
                {
                  id: 'd2',
                  platform: 'shopee',
                  name: 'Caution 60',
                  slug: 'c60',
                  is_official: false,
                  dosafe_risk_score: 40,
                  review_risk_score: 20,
                  risk_score: 40,
                  trust_score: 60,
                  product_count: 4,
                },
                {
                  id: 'd3',
                  platform: 'shopee',
                  name: 'Alert 50',
                  slug: 'a50',
                  is_official: false,
                  dosafe_risk_score: 50,
                  review_risk_score: null,
                  risk_score: 50,
                  trust_score: 50,
                  product_count: 3,
                },
                {
                  id: 'd4',
                  platform: 'shopee',
                  name: 'Unknown',
                  slug: 'unk',
                  is_official: false,
                  dosafe_risk_score: null,
                  review_risk_score: null,
                  risk_score: null,
                  trust_score: null,
                  product_count: 1,
                },
              ],
            }),
          });
        }
        return Promise.resolve({ ok: false });
      };
      g.chrome = {
        runtime: {
          sendMessage: () =>
            Promise.resolve({
              ok: true,
              signal: {
                title: 'Phone B',
                platform: 'shopee',
                canonicalUrl: 'https://shopee.vn/p-i.1.2',
                externalItemId: '2',
                externalShopId: '1',
                selectedVariant: null,
                price: 15_000_000,
                originalPrice: null,
                ratingStar: null,
                ratingCount: null,
              },
              data: {
                matchStatus: 'exact_listing',
                platform: 'shopee',
                canonicalUrl: 'https://shopee.vn/p-i.1.2',
                detectedStorageGb: 128,
                isAccessoryOrPart: false,
                accessoryReason: null,
                variantCandidates: [],
                masterProduct: {
                  id: 'mp1',
                  slug: 'phone-b',
                  name: 'Phone B',
                  brand: 'Brand',
                  model: 'Phone B',
                  storage_gb: 128,
                  ram_gb: 8,
                  min_price: 15_000_000,
                  max_price: 16_000_000,
                  merchant_count: 2,
                  average_rating: 4.8,
                  user_rating_weighted: 4.8,
                  expert_rating: null,
                  authentic_review_count: 10,
                  total_reviews: 12,
                },
                matchedOffer: null,
                topCheaperOffers: [],
                allOffers: [],
                merchantProfile: currentMerchant,
                reviewSummary: null,
                priceHistory: null,
                compareUrl: '/compare',
                productDetailUrl: '/smartphones/phone-b',
                priceAssessment: {
                  verdict: 'fair_market_price',
                  badgeLabel: 'Fair',
                  explanation: 'Fair',
                  observedPrice: 15_000_000,
                  observedOriginalPrice: null,
                  claimedDiscountPct: 0,
                  vsMarketMedianPct: 0,
                  marketMinPrice: 15_000_000,
                  marketMedianPrice: 15_000_000,
                  marketMaxPrice: 16_000_000,
                  historicalMinPrice: null,
                  historicalMaxPrice: null,
                  cheaperOfferCount: 0,
                  maxSavingsAmount: 0,
                },
              },
            }),
        },
        storage: {
          onChanged: {
            addListener: (
              fn: (c: Record<string, unknown>, a: string) => void
            ) => storageListeners.push(fn),
          },
        },
      };
      g.document = {
        documentElement: {},
        title: '',
        querySelectorAll: () => [],
        getElementById: (id: string) =>
          id === 'panel-root'
            ? root
            : id === 'merchant-trust-slot'
              ? trustSlot
              : null,
        addEventListener: (type: string, fn: () => void) => {
          if (type === 'DOMContentLoaded') onReady = fn;
        },
      };
      await import(
        new URL('./sidepanel/sidepanel.js?case=1720', import.meta.url).href
      );
      onReady!();
      await settle();
      assert.ok(
        root.innerHTML.includes('style="color: var(--danger-text);">20/100</div>')
      );
      assert.ok(
        trustSlot.innerHTML.includes(
          'href="https://rate.vn/merchants/c84" target="_blank" rel="noopener noreferrer" class="offer-price" style="text-decoration:none;color:var(--green-text);"'
        )
      );
      assert.ok(
        trustSlot.innerHTML.includes(
          'href="https://rate.vn/merchants/c60" target="_blank" rel="noopener noreferrer" class="offer-price" style="text-decoration:none;color:var(--amber-text);"'
        )
      );
      assert.ok(
        trustSlot.innerHTML.includes(
          'href="https://rate.vn/merchants/a50" target="_blank" rel="noopener noreferrer" class="offer-price" style="text-decoration:none;color:var(--danger-text);"'
        )
      );
      assert.ok(
        trustSlot.innerHTML.includes(
          'href="https://rate.vn/merchants/unk" target="_blank" rel="noopener noreferrer" class="offer-price" style="text-decoration:none;color:var(--text-muted);"'
        )
      );

      currentMerchant = {
        ...currentMerchant!,
        trust_score: 65,
        risk_score: 35,
      };
      storageListeners.forEach((fn) =>
        fn({ lookup_tab_latest: { newValue: 1 } }, 'session')
      );
      await settle();
      assert.ok(
        root.innerHTML.includes('style="color: var(--amber-text);">65/100</div>')
      );
    } finally {
      for (const [key, descriptor] of previousGlobals) {
        if (descriptor) Object.defineProperty(g, key, descriptor);
        else delete g[key];
      }
    }
    console.log(
      '  ✅ [Side panel merchant trust colors, positive VND verdict params & brand-dot a11y (#1720)] Verified'
    );
  }

  // DOS/Rate#1734: variant switch/checkbox exclusion, onboarding hydration, pill stale/price guards & quick-query bare URLs.
  {
    const mkBtn = (textContent: string, role?: string, propOnly = false) => ({
      textContent,
      role: propOnly ? role : undefined,
      getAttribute: (n: string) =>
        !propOnly && n === 'role' && role ? role : null,
    });
    assert.equal(
      extractSelectedVariantFromDom({
        querySelectorAll: (sel: string) =>
          sel === 'button[aria-checked="true"]'
            ? [
                mkBtn('Dark Mode', 'switch'),
                mkBtn('Autoplay', 'CHECKBOX'),
                mkBtn('Alerts', 'Switch', true),
                mkBtn('256GB', 'radio'),
                mkBtn('Natural Titanium'),
              ]
            : [],
      } as unknown as Document),
      '256GB - Natural Titanium'
    );
    assert.equal(
      extractSelectedVariantFromDom({
        querySelectorAll: (sel: string) =>
          sel === 'button[aria-checked="true"]'
            ? [mkBtn('Dark Mode', 'Switch'), mkBtn('Agree', 'Checkbox')]
            : [],
      } as unknown as Document),
      null
    );
    assert.equal(
      extractSelectedVariantFromDom({
        querySelectorAll: (sel: string) =>
          sel === 'button[aria-checked="true"]'
            ? [
                mkBtn('Custom Toggle', 'custom-toggle switch'),
                mkBtn('512GB', 'radio checkbox'),
              ]
            : [],
      } as unknown as Document),
      '512GB'
    );

    const onboardingHtml = fs.readFileSync(
      path.resolve(__dirname, 'onboarding/onboarding.html'),
      'utf8'
    );
    assert.match(
      onboardingHtml,
      /id="btn-no"[\s\S]*?class="primary"[\s\S]*?aria-pressed="true"/
    );
    assert.match(onboardingHtml, /id="btn-yes"[\s\S]*?aria-pressed="false"/);
    const g = globalThis as Record<string, unknown>;
    const saved = [
      'chrome',
      'document',
      'window',
      'fetch',
      'MutationObserver',
      'requestAnimationFrame',
      'setTimeout',
      'clearTimeout',
    ].map((k) => [k, Object.getOwnPropertyDescriptor(g, k)] as const);
    try {
      const mkChoiceBtn = (initialPrimary: boolean, initialPressed: string) => {
        const attrs = new Map<string, string>([
          ['aria-pressed', initialPressed],
        ]);
        const classes = new Set<string>(initialPrimary ? ['primary'] : []);
        const clicks: Array<() => void> = [];
        return {
          attrs,
          classes,
          clicks,
          setAttribute: (k: string, v: string) => attrs.set(k, v),
          classList: {
            toggle: (c: string, force?: boolean) => {
              const on = force ?? !classes.has(c);
              if (on) classes.add(c);
              else classes.delete(c);
              return on;
            },
          },
          addEventListener: (ev: string, cb: () => void) => {
            if (ev === 'click') clicks.push(cb);
          },
        };
      };
      const btnNo = mkChoiceBtn(true, 'true');
      const btnYes = mkChoiceBtn(false, 'false');
      const statusEl = { textContent: '' };
      let onDomReady: (() => void) | undefined;
      let storedConsent: Record<string, unknown> = {
        crowdContributeOptIn: true,
        crowdConsentVersion: 2,
      };
      const onChangedListeners: Array<
        (c: Record<string, unknown>, a: string) => void
      > = [];
      g.document = {
        documentElement: {},
        title: '',
        querySelectorAll: () => [],
        getElementById: (id: string) =>
          id === 'btn-no'
            ? btnNo
            : id === 'btn-yes'
              ? btnYes
              : id === 'status'
                ? statusEl
                : null,
        addEventListener: (ev: string, cb: () => void) => {
          if (ev === 'DOMContentLoaded') onDomReady = cb;
        },
      };
      let sendMessageImpl = async (m: { crowdContributeOptIn: boolean }) => ({
        ok: true,
        settings: { crowdContributeOptIn: m.crowdContributeOptIn },
      });
      let localGetImpl = async () => storedConsent;
      g.chrome = {
        runtime: {
          sendMessage: (m: { crowdContributeOptIn: boolean }) =>
            sendMessageImpl(m),
        },
        storage: {
          local: { get: () => localGetImpl() },
          onChanged: {
            addListener: (
              fn: (c: Record<string, unknown>, a: string) => void
            ) => onChangedListeners.push(fn),
          },
        },
      };
      await import(
        new URL('./onboarding/onboarding.js?case=1734a', import.meta.url).href
      );
      onDomReady!();
      assert.equal(btnNo.attrs.get('aria-pressed'), 'true');
      assert.equal(btnNo.classes.has('primary'), true);
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(btnYes.attrs.get('aria-pressed'), 'true');
      assert.equal(btnYes.classes.has('primary'), true);
      assert.equal(btnNo.attrs.get('aria-pressed'), 'false');
      assert.equal(btnNo.classes.has('primary'), false);
      btnNo.clicks[0]!();
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(btnNo.attrs.get('aria-pressed'), 'true');
      assert.equal(btnNo.classes.has('primary'), true);
      assert.equal(btnYes.classes.has('primary'), false);
      onChangedListeners[0]!(
        {
          crowdContributeOptIn: { newValue: true },
          crowdConsentVersion: { newValue: 2 },
        },
        'local'
      );
      const savedYesText = statusEl.textContent;
      assert.ok(savedYesText.length > 0);
      assert.equal(btnYes.classes.has('primary'), true);
      assert.equal(btnNo.classes.has('primary'), false);
      onChangedListeners[0]!({ crowdConsentVersion: { newValue: 1 } }, 'local');
      assert.equal(btnNo.attrs.get('aria-pressed'), 'true');
      assert.equal(btnNo.classes.has('primary'), true);
      assert.equal(btnYes.classes.has('primary'), false);
      const statusAfterRevoke = statusEl.textContent;
      assert.ok(statusAfterRevoke.length > 0);
      assert.notEqual(statusAfterRevoke, savedYesText);
      onChangedListeners[0]!({ crowdConsentVersion: { newValue: 2 } }, 'local');
      assert.equal(btnYes.attrs.get('aria-pressed'), 'true');
      assert.equal(btnYes.classes.has('primary'), true);
      assert.equal(statusEl.textContent, savedYesText);

      storedConsent = { crowdContributeOptIn: true, crowdConsentVersion: 1 };
      await import(
        new URL('./onboarding/onboarding.js?case=1734b', import.meta.url).href
      );
      onDomReady!();
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(btnNo.classes.has('primary'), true);
      assert.equal(btnYes.classes.has('primary'), false);

      // Partial storage.onChanged before hydration finishes reconciles buttons + status (#1734).
      statusEl.textContent = '';
      btnNo.clicks.length = 0;
      btnYes.clicks.length = 0;
      let resolveHydrationC!: (v: Record<string, unknown>) => void;
      localGetImpl = () =>
        new Promise<Record<string, unknown>>((resolve) => {
          resolveHydrationC = resolve;
        });
      await import(
        new URL('./onboarding/onboarding.js?case=1734c', import.meta.url).href
      );
      onDomReady!();
      const listenerC = onChangedListeners.at(-1)!;
      listenerC({ crowdContributeOptIn: { newValue: true } }, 'local');
      assert.equal(
        statusEl.textContent,
        '',
        'buffered pre-hydration partial update must not write stale No status'
      );
      resolveHydrationC({
        crowdContributeOptIn: false,
        crowdConsentVersion: 2,
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(btnYes.attrs.get('aria-pressed'), 'true');
      assert.equal(btnYes.classes.has('primary'), true);
      assert.equal(btnNo.attrs.get('aria-pressed'), 'false');
      assert.equal(btnNo.classes.has('primary'), false);
      assert.equal(statusEl.textContent, savedYesText);

      // Concurrent storage.onChanged during pending choose() preserves newer listener state (#1734).
      statusEl.textContent = '';
      btnNo.clicks.length = 0;
      btnYes.clicks.length = 0;
      localGetImpl = async () => ({
        crowdContributeOptIn: false,
        crowdConsentVersion: 0,
      });
      let resolvePendingSave!: (v: {
        ok: boolean;
        settings: { crowdContributeOptIn: boolean };
      }) => void;
      sendMessageImpl = () =>
        new Promise((resolve) => {
          resolvePendingSave = resolve;
        });
      await import(
        new URL('./onboarding/onboarding.js?case=1734d', import.meta.url).href
      );
      onDomReady!();
      await new Promise((r) => setTimeout(r, 10));
      const listenerD = onChangedListeners.at(-1)!;
      btnYes.clicks[0]!();
      listenerD(
        {
          crowdContributeOptIn: { newValue: false },
          crowdConsentVersion: { newValue: null },
        },
        'local'
      );
      assert.equal(btnNo.classes.has('primary'), true);
      assert.equal(statusEl.textContent, statusAfterRevoke);
      resolvePendingSave({
        ok: true,
        settings: { crowdContributeOptIn: true },
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(btnNo.attrs.get('aria-pressed'), 'true');
      assert.equal(btnNo.classes.has('primary'), true);
      assert.equal(btnYes.attrs.get('aria-pressed'), 'false');
      assert.equal(btnYes.classes.has('primary'), false);
      assert.equal(statusEl.textContent, statusAfterRevoke);

      // Content-script pill VND bounds + response.stale guard (#1734-3).
      let pillHost: { shadowRoot?: { innerHTML: string } } | null = null;
      let shadowHtml = '';
      let mutCb: (() => void) | undefined;
      let h1Title = 'iPhone 16 Pro 256GB';
      const rafs: Array<() => unknown> = [];
      const timers: Array<() => unknown> = [];
      const flushPill = async () => {
        for (let i = 0; i < 6; i++) {
          while (rafs.length) await rafs.shift()!();
          await Promise.resolve();
        }
      };
      g.window = {
        location: { href: 'https://shopee.vn/p-i.101.202' },
      };
      g.document = {
        body: {
          appendChild: (el: { shadowRoot?: { innerHTML: string } }) => {
            pillHost = el;
          },
        },
        getElementById: (id: string) =>
          id === 'rate-vn-trust-pill-host' ? pillHost : null,
        createElement: () => {
          const shadow = {
            get innerHTML() {
              return shadowHtml;
            },
            set innerHTML(v: string) {
              shadowHtml = v;
            },
            getElementById: () => ({ addEventListener() {} }),
          };
          const el = {
            id: '',
            shadowRoot: null as typeof shadow | null,
            attachShadow() {
              el.shadowRoot = shadow;
              return shadow;
            },
            remove() {
              pillHost = null;
            },
          };
          return el;
        },
        querySelectorAll: () => [],
        querySelector: (s: string) =>
          s === 'h1'
            ? { textContent: h1Title }
            : s === '.pqTWkA'
              ? { textContent: '28.990.000₫' }
              : null,
      };
      g.MutationObserver = class {
        constructor(cb: () => void) {
          mutCb = cb;
        }
        observe() {}
      };
      g.requestAnimationFrame = (cb: () => unknown) => {
        rafs.push(cb);
        return rafs.length;
      };
      g.setTimeout = ((cb: () => unknown) => {
        timers.push(cb);
        return timers.length;
      }) as unknown;
      g.clearTimeout = () => {};
      let lookupCall = 0;
      let pillReply: Record<string, unknown> = {};
      g.chrome = {
        runtime: {
          sendMessage: async (msg: { type?: string }) => {
            if (msg.type === 'RATE_PRODUCT_DETECTED') lookupCall++;
            return pillReply;
          },
        },
      };
      pillReply = {
        ok: true,
        data: {
          matchStatus: 'exact_listing',
          isAccessoryOrPart: false,
          priceAssessment: {
            verdict: 'fair_market_price',
            badgeLabel: 'Fair',
            explanation: 'Fair',
            cheaperOfferCount: 2,
            maxSavingsAmount: 1_500_000_000,
            marketMinPrice: 0.4,
          },
          masterProduct: { rating_score_5: 4.7 },
          reviewSummary: null,
          radarSignal: null,
        },
      };
      await import(
        new URL('./content/content-script.js?case=1734', import.meta.url).href
      );
      await flushPill();
      assert.ok(pillHost, 'pill rendered');
      assert.ok(!shadowHtml.includes('0 ₫'));
      assert.ok(!shadowHtml.includes('Price updating'));
      assert.ok(!shadowHtml.includes('Đang cập nhật'));

      h1Title = 'iPhone 16 Pro 512GB';
      pillReply = {
        ok: true,
        data: {
          matchStatus: 'exact_listing',
          isAccessoryOrPart: false,
          priceAssessment: {
            verdict: 'above_market',
            badgeLabel: 'High',
            explanation: 'High',
            cheaperOfferCount: 3,
            maxSavingsAmount: -500,
            marketMinPrice: 31_990_000,
          },
          masterProduct: { rating_score_5: 4.8 },
          reviewSummary: null,
          radarSignal: null,
        },
      };
      mutCb!();
      while (timers.length) timers.shift()!();
      await flushPill();
      assert.ok(shadowHtml.includes('31.990.000 ₫'));
      assert.ok(!shadowHtml.includes('Price updating'));
      assert.ok(!shadowHtml.includes('Đang cập nhật'));

      const activeHtmlBeforeStale = shadowHtml;
      h1Title = 'iPhone 16 Pro 1TB';
      pillReply = {
        ok: false,
        stale: true,
        data: null,
        status: 429,
        retryAfterSeconds: 1,
      };
      mutCb!();
      while (timers.length) timers.shift()!();
      await flushPill();
      assert.ok(pillHost, 'stale reply must not remove active pill');
      assert.equal(shadowHtml, activeHtmlBeforeStale);
      const callsBeforeTimers = lookupCall;
      while (timers.length) timers.shift()!();
      await flushPill();
      assert.equal(
        lookupCall,
        callsBeforeTimers,
        'stale 429 reply must not schedule a retry'
      );
      // Service-worker RATE_SIDEPANEL_QUICK_QUERY bare URLs + lookup_tab_latest (#1734-4).
      let swMsg:
        | ((
            m: Record<string, unknown>,
            s: Record<string, unknown>,
            cb: (r: unknown) => void
          ) => boolean | void)
        | undefined;
      const sessionStore = new Map<string, unknown>([
        ['lookup_tab_latest', { staleOld: true }],
      ]);
      const fetchedUrls: string[] = [];
      let swLocalGetImpl: () => Promise<
        Record<string, unknown>
      > = async () => ({
        apiBaseUrl: 'https://rate.vn',
        crowdContributeOptIn: false,
      });
      let swFetchImpl: (u: string) => Promise<Response> = async (u) => {
        fetchedUrls.push(u);
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              matchStatus: 'exact_listing',
              queryCount: fetchedUrls.length,
            },
          }),
          { status: 200 }
        );
      };
      g.chrome = {
        runtime: {
          id: 'abcdefghijklmnop',
          getManifest: () => ({ version: '2.0.0' }),
          onInstalled: { addListener() {} },
          onMessage: {
            addListener(fn: NonNullable<typeof swMsg>) {
              swMsg = fn;
            },
          },
          getURL: (p: string) => `chrome-extension://abcdefghijklmnop/${p}`,
        },
        sidePanel: { setPanelBehavior: async () => {} },
        storage: {
          local: {
            get: () => swLocalGetImpl(),
            set: async () => {},
          },
          session: {
            get: async (keys?: string | string[]) => {
              const list = Array.isArray(keys) ? keys : keys ? [keys] : [];
              return Object.fromEntries(
                list.map((k) => [k, sessionStore.get(k)])
              );
            },
            set: async (obj: Record<string, unknown>) => {
              for (const [k, v] of Object.entries(obj)) sessionStore.set(k, v);
            },
          },
        },
        action: {
          setBadgeText: async () => {},
          setBadgeBackgroundColor: async () => {},
          onClicked: { addListener() {} },
        },
        tabs: { query: async () => [], create: async () => ({ id: 1 }) },
      };
      g.fetch = ((u: string | URL) => swFetchImpl(String(u))) as unknown;
      await import(
        new URL('./background/service-worker.js?case=1734', import.meta.url)
          .href
      );
      const panelSender = {
        tab: undefined,
        url: 'chrome-extension://abcdefghijklmnop/sidepanel/sidepanel.html',
      };
      const callQuick = (query: string) =>
        new Promise<Record<string, unknown>>((resolve) => {
          swMsg!(
            { type: 'RATE_SIDEPANEL_QUICK_QUERY', query },
            panelSender,
            (r) => resolve(r as Record<string, unknown>)
          );
        });
      const bareCases: Array<[string, string, string, string?]> = [
        ['shopee.vn/Dien-thoai-i.111.222', 'shopee', '222'],
        ['lazada.vn/products/p-i333444-s555.html', 'lazada', '333444'],
        ['tiki.vn/sp-p777888.html', 'tiki', '777888'],
        ['tiktok.com/@apple/product/999111', 'tiktok', '999111'],
        ['thegioididong.com/dtdd/iphone-16-pro', 'tgdd', 'iphone-16-pro'],
        ['topzone.vn/iphone/iphone-16-pro', 'topzone', 'iphone-16-pro'],
        [
          'www.topzone.vn/iphone/iphone-16-pro?utm_source=fb#specs',
          'topzone',
          'iphone-16-pro',
          'https://www.topzone.vn/iphone/iphone-16-pro',
        ],
        ['dienmayxanh.com/dtdd/iphone-16-pro', 'dienmayxanh', 'iphone-16-pro'],
        [
          '//www.dienmayxanh.com/dtdd/iphone-16-pro',
          'dienmayxanh',
          'iphone-16-pro',
          'https://www.dienmayxanh.com/dtdd/iphone-16-pro',
        ],
        ['fptshop.com.vn/dien-thoai/iphone-16-pro', 'fptshop', 'iphone-16-pro'],
        ['cellphones.com.vn/iphone-16-pro.html', 'cellphones', 'iphone-16-pro'],
        [
          'hoanghamobile.com/dien-thoai/iphone-16-pro',
          'hoangha',
          'iphone-16-pro',
        ],
        [
          'didongviet.vn/dien-thoai/iphone-16-pro.html',
          'didongviet',
          'iphone-16-pro',
        ],
        [
          'phongvu.vn/apple-iphone-16-pro--s2502001',
          'phongvu',
          'apple-iphone-16-pro--s2502001',
        ],
        [
          'gearvn.com/products/laptop-asus-rog-strix',
          'gearvn',
          'laptop-asus-rog-strix',
        ],
        [
          'www.nguyenkim.com/dien-thoai-iphone-16-pro.html',
          'nguyenkim',
          'dien-thoai-iphone-16-pro',
        ],
        ['shopdunk.com/iphone-16-pro', 'shopdunk', 'iphone-16-pro'],
        [
          'hacom.vn/laptop-apple-macbook-air-m3',
          'hacom',
          'laptop-apple-macbook-air-m3',
        ],
        [
          'clickbuy.com.vn/apple-iphone-16-pro.html',
          'clickbuy',
          'apple-iphone-16-pro',
        ],
        [
          'viettelstore.vn/dien-thoai/iphone-16-pro-pid341098.html',
          'viettelstore',
          'iphone-16-pro-pid341098',
        ],
        [
          'pico.vn/39870-dien-thoai-iphone-16-pro',
          'pico',
          '39870-dien-thoai-iphone-16-pro',
        ],
        [
          'mediamart.vn/smartphones/iphone-16-pro',
          'mediamart',
          'iphone-16-pro',
        ],
        [
          'memoryzone.com.vn/products/macbook-pro-14-m4',
          'memoryzone',
          'macbook-pro-14-m4',
        ],
        [
          'www.anphatpc.com.vn/laptop-apple-macbook-air-m3_id49201.html',
          'anphatpc',
          'laptop-apple-macbook-air-m3_id49201',
        ],
      ];
      for (const [
        bareUrl,
        expectedPlatform,
        expectedId,
        expectedCanonical,
      ] of bareCases) {
        const res = await callQuick(bareUrl);
        assert.equal(res.ok, true);
        const expectedHref = expectedCanonical ?? `https://${bareUrl}`;
        const lastUrl = new URL(fetchedUrls.at(-1)!);
        assert.equal(lastUrl.searchParams.get('platform'), expectedPlatform);
        assert.equal(lastUrl.searchParams.get('url'), expectedHref);
        assert.equal(lastUrl.searchParams.get('externalId'), expectedId);
        assert.deepEqual(sessionStore.get('lookup_tab_latest'), res.data);
        assert.equal(
          (
            sessionStore.get('tab_latest') as {
              signal: { canonicalUrl: string };
            }
          ).signal.canonicalUrl,
          expectedHref
        );
      }
      for (const lookalikeBare of [
        'eviltopzone.vn/iphone/iphone-16-pro',
        'evildienmayxanh.com/dtdd/iphone-16-pro',
        'evilthegioididong.com/dtdd/iphone-16-pro',
        'topzone.vn.evil.com/iphone/iphone-16-pro',
      ]) {
        const lookalikeRes = await callQuick(lookalikeBare);
        assert.equal(lookalikeRes.ok, true);
        const lookalikeUrl = new URL(fetchedUrls.at(-1)!);
        assert.equal(
          lookalikeUrl.searchParams.get('url'),
          null,
          `lookalike bare query ${lookalikeBare} must not resolve as a URL`
        );
        assert.equal(lookalikeUrl.searchParams.get('platform'), null);
        assert.equal(lookalikeUrl.searchParams.get('externalId'), null);
        assert.equal(
          (
            sessionStore.get('tab_latest') as {
              signal: { canonicalUrl: string };
            }
          ).signal.canonicalUrl,
          ''
        );
      }
      const plainRes = await callQuick('iPhone 16 Pro Max');
      const plainUrl = new URL(fetchedUrls.at(-1)!);
      assert.equal(plainUrl.searchParams.get('url'), null);
      assert.equal(plainUrl.searchParams.get('platform'), null);
      const countAfterQuick = fetchedUrls.length;
      const callFull = () =>
        new Promise<Record<string, unknown>>((resolve) => {
          swMsg!(
            { type: 'RATE_SIDEPANEL_FETCH_FULL', selectedVariant: null },
            panelSender,
            (r) => resolve(r as Record<string, unknown>)
          );
        });
      const cachedFull = await callFull();
      assert.equal(fetchedUrls.length, countAfterQuick);
      assert.deepEqual(cachedFull.data, plainRes.data);
      await callFull();
      assert.equal(fetchedUrls.length, countAfterQuick + 1);

      // Overlapping full reloads: stale request must not consume pendingQuickQueryReceipt (#1734).
      const overlapQuickRes = await callQuick('Galaxy S25 Ultra');
      const countBeforeOverlap = fetchedUrls.length;
      const pendingSettingsResolvers: Array<
        (v: Record<string, unknown>) => void
      > = [];
      swLocalGetImpl = () =>
        new Promise<Record<string, unknown>>((resolve) => {
          pendingSettingsResolvers.push(resolve);
        });
      const staleFullPromise = callFull();
      const currentFullPromise = callFull();
      await new Promise((r) => setImmediate(r));
      assert.equal(pendingSettingsResolvers.length, 2);
      pendingSettingsResolvers[0]!({
        apiBaseUrl: 'https://rate.vn',
        crowdContributeOptIn: false,
      });
      const staleFullRes = await staleFullPromise;
      assert.equal(staleFullRes.ok, true);
      assert.equal(staleFullRes.stale, true);
      assert.deepEqual(staleFullRes.data, overlapQuickRes.data);
      assert.equal(fetchedUrls.length, countBeforeOverlap);
      pendingSettingsResolvers[1]!({
        apiBaseUrl: 'https://rate.vn',
        crowdContributeOptIn: false,
      });
      const currentFullRes = await currentFullPromise;
      assert.equal(currentFullRes.ok, true);
      assert.equal(currentFullRes.stale, undefined);
      assert.deepEqual(currentFullRes.data, overlapQuickRes.data);
      assert.equal(fetchedUrls.length, countBeforeOverlap);
      swLocalGetImpl = async () => ({
        apiBaseUrl: 'https://rate.vn',
        crowdContributeOptIn: false,
      });
      await callFull();
      assert.equal(fetchedUrls.length, countBeforeOverlap + 1);

      // Older page lookup A finishing after quick query B keeps per-tab cache without clobbering lookup_tab_latest (#1734).
      let resolveDelayedPageLookup!: (res: Response) => void;
      swFetchImpl = (u) => {
        fetchedUrls.push(u);
        if (u.includes('mode=pill')) {
          return new Promise<Response>((resolve) => {
            resolveDelayedPageLookup = resolve;
          });
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              data: {
                matchStatus: 'exact_listing',
                queryCount: fetchedUrls.length,
              },
            }),
            { status: 200 }
          )
        );
      };
      const pageLookupAPromise = new Promise<Record<string, unknown>>(
        (resolve) => {
          swMsg!(
            {
              type: 'RATE_PRODUCT_DETECTED',
              signal: {
                platform: 'shopee',
                canonicalUrl: 'https://shopee.vn/Phone-A-i.10.20',
                externalItemId: '20',
                externalShopId: '10',
                title: 'Phone A',
                selectedVariant: null,
                price: 15_000_000,
                originalPrice: null,
                ratingStar: null,
                ratingCount: null,
              },
            },
            { tab: { id: 77, active: true } },
            (r) => resolve(r as Record<string, unknown>)
          );
        }
      );
      await new Promise((r) => setImmediate(r));
      const quickQueryBRes = await callQuick('Pixel 9 Pro XL');
      assert.equal(quickQueryBRes.ok, true);
      assert.deepEqual(
        sessionStore.get('lookup_tab_latest'),
        quickQueryBRes.data
      );
      const pageALookupData = {
        matchStatus: 'exact_listing',
        fromPageA: true,
      };
      resolveDelayedPageLookup(
        new Response(JSON.stringify({ ok: true, data: pageALookupData }), {
          status: 200,
        })
      );
      const pageARes = await pageLookupAPromise;
      assert.equal(pageARes.ok, true);
      assert.equal(pageARes.stale, undefined);
      assert.deepEqual(sessionStore.get('lookup_tab_77'), pageALookupData);
      assert.deepEqual(
        sessionStore.get('lookup_tab_latest'),
        quickQueryBRes.data,
        'older page lookup finishing after quick query must not overwrite lookup_tab_latest'
      );
      assert.equal(
        (
          sessionStore.get('tab_latest') as {
            source: string;
            signal: { title: string };
          }
        ).source,
        'quick_query'
      );
      console.log(
        '  ✅ [Variant switch/checkbox exclusion, onboarding hydration, pill stale/VND & quick-query bare URLs (#1734)] Verified'
      );
    } finally {
      const { setUiLocale: resetUiLocale1734 } = await import('./i18n.js');
      resetUiLocale1734(null);
      for (const [key, desc] of saved) {
        if (desc) Object.defineProperty(g, key, desc);
        else delete g[key];
      }
    }
  }

  // DOS/Rate#1809: clear stale pill, badge, and session lookup state on SPA exit,
  // catch chrome.sidePanel.open rejections, and validate sender.url on content-script messages.
  {
    const g = globalThis as Record<string, unknown>;
    const saved = [
      'chrome',
      'document',
      'window',
      'fetch',
      'MutationObserver',
      'requestAnimationFrame',
      'setTimeout',
      'clearTimeout',
    ].map((k) => [k, Object.getOwnPropertyDescriptor(g, k)] as const);
    try {
      // 1. Content-script SPA exit: in-flight PDP lookup discarded, pill removed, and RATE_PRODUCT_CLEARED emitted once.
      let pillHost: { shadowRoot?: { innerHTML: string } } | null = null;
      let shadowHtml = '';
      let mutCb: (() => void) | undefined;
      let popstateCb: (() => void) | undefined;
      let navEntryChangeCb: (() => void) | undefined;
      let prerenderChangeCb: (() => void) | undefined;
      let isPrerendering = false;
      let currentHref = 'https://shopee.vn/Dien-thoai-iPhone-16-Pro-i.101.202';
      const h1Title = 'iPhone 16 Pro 256GB';
      const rafs: Array<() => unknown> = [];
      let nextTimerId = 1;
      const plannedTimers = new Map<number, () => unknown>();
      const drainTimers = () => {
        const cbs = [...plannedTimers.values()];
        plannedTimers.clear();
        for (const cb of cbs) cb();
      };
      const sentMessages: Array<{ type?: string; signal?: unknown }> = [];
      const pendingDetectResolvers: Array<
        (res: Record<string, unknown>) => void
      > = [];
      const flushContent = async () => {
        for (let i = 0; i < 6; i++) {
          while (rafs.length) void rafs.shift()!();
          await Promise.resolve();
        }
      };
      g.window = {
        location: {
          get href() {
            return currentHref;
          },
          set href(v: string) {
            currentHref = v;
          },
        },
        addEventListener: (ev: string, cb: () => void) => {
          if (ev === 'popstate') popstateCb = cb;
        },
        navigation: {
          addEventListener: (ev: string, cb: () => void) => {
            if (ev === 'currententrychange') navEntryChangeCb = cb;
          },
        },
      };
      g.document = {
        get prerendering() {
          return isPrerendering;
        },
        addEventListener: (ev: string, cb: () => void) => {
          if (ev === 'prerenderingchange') prerenderChangeCb = cb;
        },
        body: {
          appendChild: (el: { shadowRoot?: { innerHTML: string } }) => {
            pillHost = el;
          },
        },
        getElementById: (id: string) =>
          id === 'rate-vn-trust-pill-host' ? pillHost : null,
        createElement: () => {
          const shadow = {
            get innerHTML() {
              return shadowHtml;
            },
            set innerHTML(v: string) {
              shadowHtml = v;
            },
            getElementById: () => ({ addEventListener() {} }),
          };
          const el = {
            id: '',
            shadowRoot: null as typeof shadow | null,
            attachShadow() {
              el.shadowRoot = shadow;
              return shadow;
            },
            remove() {
              pillHost = null;
            },
          };
          return el;
        },
        querySelectorAll: () => [],
        querySelector: (s: string) =>
          s === 'h1'
            ? { textContent: h1Title }
            : s === '.pqTWkA'
              ? { textContent: '28.990.000₫' }
              : null,
      };
      g.MutationObserver = class {
        constructor(cb: () => void) {
          mutCb = cb;
        }
        observe() {}
      };
      g.requestAnimationFrame = (cb: () => unknown) => {
        rafs.push(cb);
        return rafs.length;
      };
      g.setTimeout = ((cb: () => unknown) => {
        const id = nextTimerId++;
        plannedTimers.set(id, cb);
        return id;
      }) as unknown;
      g.clearTimeout = ((id: number) => {
        plannedTimers.delete(id);
      }) as unknown;
      g.chrome = {
        runtime: {
          sendMessage: (msg: { type?: string; signal?: unknown }) => {
            sentMessages.push(msg);
            if (msg.type === 'RATE_PRODUCT_DETECTED') {
              return new Promise<Record<string, unknown>>((resolve) => {
                pendingDetectResolvers.push(resolve);
              });
            }
            return Promise.resolve({ ok: true });
          },
        },
      };

      const dealPayload = {
        ok: true,
        data: {
          matchStatus: 'exact_listing',
          isAccessoryOrPart: false,
          priceAssessment: {
            verdict: 'genuine_deal',
            badgeLabel: 'Good deal',
            explanation: 'Good deal',
            cheaperOfferCount: 0,
            maxSavingsAmount: 0,
            marketMinPrice: 28_990_000,
          },
          masterProduct: { rating_score_5: 4.9 },
          reviewSummary: null,
          radarSignal: null,
        },
      };

      await import(
        new URL('./content/content-script.js?case=1809', import.meta.url).href
      );
      await flushContent();
      assert.equal(pendingDetectResolvers.length, 1);
      assert.equal(
        sentMessages.filter((m) => m.type === 'RATE_PRODUCT_CLEARED').length,
        0
      );

      // Navigate SPA away via pushState BEFORE the 700ms MutationObserver timer fires,
      // then resolve the in-flight PDP lookup during the debounce window:
      // canonicalUrl mismatch must discard the pill and immediately emit RATE_PRODUCT_CLEARED.
      currentHref = 'https://shopee.vn/search?keyword=iphone';
      mutCb!();
      assert.equal(
        plannedTimers.size,
        1,
        '700ms MutationObserver debounce timer still pending'
      );
      pendingDetectResolvers.shift()!(dealPayload);
      await flushContent();
      assert.equal(
        pillHost,
        null,
        'in-flight PDP lookup resolving during pushState debounce window must never render a pill'
      );
      assert.equal(
        sentMessages.filter((m) => m.type === 'RATE_PRODUCT_CLEARED').length,
        1,
        'URL mismatch on late lookup resolution must immediately inspect and emit RATE_PRODUCT_CLEARED'
      );

      // Extra DOM mutations while remaining on /search must NOT spam duplicate RATE_PRODUCT_CLEARED messages.
      drainTimers();
      mutCb!();
      drainTimers();
      await flushContent();
      assert.equal(
        sentMessages.filter((m) => m.type === 'RATE_PRODUCT_CLEARED').length,
        1,
        'repeated non-PDP mutations must not re-send RATE_PRODUCT_CLEARED'
      );

      // Navigating back to the same PDP renders the pill, and Navigation API currententrychange to / clears it immediately.
      currentHref = 'https://shopee.vn/Dien-thoai-iPhone-16-Pro-i.101.202';
      navEntryChangeCb!();
      await flushContent();
      assert.equal(pendingDetectResolvers.length, 1);
      pendingDetectResolvers.shift()!(dealPayload);
      await flushContent();
      assert.ok(pillHost, 'pill renders when returning to PDP');

      currentHref = 'https://shopee.vn/';
      navEntryChangeCb!();
      await flushContent();
      assert.equal(pillHost, null, 'SPA exit to / must remove rendered pill');
      assert.equal(
        sentMessages.filter((m) => m.type === 'RATE_PRODUCT_CLEARED').length,
        2,
        'transitioning away from rendered PDP to / must emit RATE_PRODUCT_CLEARED'
      );

      // Already-scheduled 429 rateLimitRetry timer is genuinely cancelled via clearTimeout on SPA exit to /cart.
      currentHref = 'https://shopee.vn/Dien-thoai-iPhone-16-Pro-i.101.202';
      popstateCb!();
      await flushContent();
      assert.equal(pendingDetectResolvers.length, 1);
      pendingDetectResolvers.shift()!({
        ok: false,
        status: 429,
        retryAfterSeconds: 5,
      });
      await flushContent();
      assert.equal(
        plannedTimers.size,
        1,
        '429 on PDP schedules one retry timer'
      );
      currentHref = 'https://shopee.vn/cart';
      popstateCb!();
      await flushContent();
      assert.equal(
        plannedTimers.size,
        0,
        'SPA exit to /cart must cancel already-scheduled 429 retry timer via clearTimeout'
      );
      drainTimers();
      await flushContent();
      assert.equal(pendingDetectResolvers.length, 0);

      // Speculation Rules prerendering defers detection until prerenderingchange fires.
      isPrerendering = true;
      currentHref = 'https://shopee.vn/Dien-thoai-Galaxy-S25-i.101.303';
      navEntryChangeCb!();
      await flushContent();
      assert.equal(
        pendingDetectResolvers.length,
        0,
        'prerendered document must defer RATE_PRODUCT_DETECTED until activated'
      );
      assert.ok(prerenderChangeCb, 'must attach prerenderingchange listener');
      isPrerendering = false;
      prerenderChangeCb!();
      await flushContent();
      assert.equal(
        pendingDetectResolvers.length,
        1,
        'activating prerendered PDP must run inspectCurrentPage'
      );
      pendingDetectResolvers.shift()!(dealPayload);
      await flushContent();
      assert.ok(pillHost, 'pill renders after prerender activation');
    } finally {
      const { setUiLocale: resetUiLocale1734 } = await import('./i18n.js');
      resetUiLocale1734(null);
      for (const [key, desc] of saved) {
        if (desc) Object.defineProperty(g, key, desc);
        else delete g[key];
      }
    }

    const savedSw = ['chrome', 'fetch'].map(
      (k) => [k, Object.getOwnPropertyDescriptor(g, k)] as const
    );
    try {
      // 2. Service worker: RATE_PRODUCT_CLEARED, sidePanel.open rejection handling, and sender.url validation.
      let swOnMsg:
        | ((
            m: Record<string, unknown>,
            s: Record<string, unknown>,
            cb: (r: unknown) => void
          ) => boolean | void)
        | undefined;
      const sessionStore = new Map<string, unknown>();
      const sessionChangedEvents: Array<
        Record<string, { oldValue?: unknown; newValue?: unknown }>
      > = [];
      const badges = new Map<number, { text: string; color?: string }>();
      const sidePanelCalls: Array<Record<string, unknown>> = [];
      let sidePanelShouldReject = false;
      let activeTabId = 42;
      let allowSessionRemove = true;
      let delaySessionGetOnce = false;
      let onSessionGetBlocked: (() => void) | null = null;
      let releaseSessionGet: (() => void) | null = null;
      let delayLocalGetOnce = false;
      let onLocalGetBlocked: (() => void) | null = null;
      let releaseLocalGet: (() => void) | null = null;
      const fetchedUrls: string[] = [];
      let swFetchImpl: (u: string) => Promise<Response> = async (u) => {
        fetchedUrls.push(u);
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              matchStatus: 'exact_listing',
              isAccessoryOrPart: false,
              priceAssessment: { verdict: 'genuine_deal' },
              queryIndex: fetchedUrls.length,
            },
          }),
          { status: 200 }
        );
      };
      g.chrome = {
        runtime: {
          id: 'rate-ext-1809',
          getManifest: () => ({ version: '2.0.0' }),
          onStartup: { addListener() {} },
          onInstalled: { addListener() {} },
          onMessage: {
            addListener(fn: NonNullable<typeof swOnMsg>) {
              swOnMsg = fn;
            },
          },
          getURL: (p: string) => `chrome-extension://rate-ext-1809/${p}`,
        },
        sidePanel: {
          setPanelBehavior: async () => {},
          open: (opts: Record<string, unknown>) => {
            sidePanelCalls.push(opts);
            if (sidePanelShouldReject) {
              return Promise.reject(
                new Error(
                  'sidePanel.open() may only be called in response to a user gesture'
                )
              );
            }
            return Promise.resolve();
          },
        },
        storage: {
          local: {
            get: async () => {
              if (delayLocalGetOnce) {
                delayLocalGetOnce = false;
                const gate = new Promise<void>((r) => {
                  releaseLocalGet = r;
                });
                onLocalGetBlocked?.();
                await gate;
              }
              return {
                apiBaseUrl: 'https://rate.vn',
                crowdContributeOptIn: false,
              };
            },
            set: async () => {},
            remove: async () => {},
          },
          session: {
            get: async (keys?: string | string[]) => {
              if (delaySessionGetOnce) {
                delaySessionGetOnce = false;
                const gate = new Promise<void>((r) => {
                  releaseSessionGet = r;
                });
                onSessionGetBlocked?.();
                await gate;
              }
              const list = Array.isArray(keys) ? keys : keys ? [keys] : [];
              return Object.fromEntries(
                list
                  .filter((k) => sessionStore.has(k))
                  .map((k) => [k, sessionStore.get(k)])
              );
            },
            set: async (obj: Record<string, unknown>) => {
              const changes: Record<
                string,
                { oldValue?: unknown; newValue?: unknown }
              > = {};
              for (const [k, v] of Object.entries(obj)) {
                const hadOld = sessionStore.has(k);
                const oldVal = sessionStore.get(k);
                sessionStore.set(k, v);
                if (!hadOld || oldVal !== v) {
                  changes[k] = {
                    ...(hadOld ? { oldValue: oldVal } : {}),
                    newValue: v,
                  };
                }
              }
              if (Object.keys(changes).length > 0) {
                sessionChangedEvents.push(changes);
              }
            },
            get remove() {
              if (!allowSessionRemove) return undefined;
              return async (keys: string | string[]) => {
                const changes: Record<
                  string,
                  { oldValue?: unknown; newValue?: unknown }
                > = {};
                for (const k of Array.isArray(keys) ? keys : [keys]) {
                  if (sessionStore.has(k)) {
                    changes[k] = { oldValue: sessionStore.get(k) };
                    sessionStore.delete(k);
                  }
                }
                if (Object.keys(changes).length > 0) {
                  sessionChangedEvents.push(changes);
                }
              };
            },
          },
        },
        action: {
          setBadgeText: async ({
            text,
            tabId,
          }: {
            text: string;
            tabId?: number;
          }) => {
            if (tabId) badges.set(tabId, { ...badges.get(tabId), text });
          },
          setBadgeBackgroundColor: async ({
            color,
            tabId,
          }: {
            color: string;
            tabId?: number;
          }) => {
            if (tabId) {
              badges.set(tabId, {
                text: badges.get(tabId)?.text ?? '',
                color,
              });
            }
          },
          onClicked: { addListener() {} },
        },
        tabs: {
          query: async () => [{ id: activeTabId, active: true }],
          create: async () => ({ id: 1 }),
        },
      };
      g.fetch = ((u: string | URL) => swFetchImpl(String(u))) as unknown;
      await import(
        new URL('./background/service-worker.js?case=1809', import.meta.url)
          .href
      );
      assert.ok(swOnMsg, 'service worker registered onMessage');

      const callSw = (
        msg: Record<string, unknown>,
        sender: Record<string, unknown>
      ) =>
        new Promise<Record<string, unknown>>((resolve) => {
          swOnMsg!(msg, sender, (r) => resolve(r as Record<string, unknown>));
        });
      const panelSender = {
        id: 'rate-ext-1809',
        tab: undefined,
        url: 'chrome-extension://rate-ext-1809/sidepanel/sidepanel.html',
      };
      const shopeeSignal = {
        platform: 'shopee',
        canonicalUrl: 'https://shopee.vn/Phone-A-i.10.20',
        externalItemId: '20',
        externalShopId: '10',
        title: 'Phone A 256GB',
        selectedVariant: '256GB',
        price: 25_990_000,
        originalPrice: 29_990_000,
        ratingStar: 4.9,
        ratingCount: 100,
      };

      // (a) PDP -> /search clears badge, tab_42, lookup_tab_42, tab_latest, and lookup_tab_latest.
      const detectRes = await callSw(
        { type: 'RATE_PRODUCT_DETECTED', signal: shopeeSignal },
        {
          id: 'rate-ext-1809',
          tab: { id: 42, active: true },
          url: 'https://shopee.vn/Phone-A-i.10.20?sp_atk=abc',
        }
      );
      assert.equal(detectRes.ok, true);
      assert.equal(badges.get(42)?.text, 'TỐT');
      assert.ok(sessionStore.get('tab_42'));
      assert.ok(sessionStore.get('lookup_tab_42'));
      assert.ok(sessionStore.get('tab_latest'));
      assert.ok(sessionStore.get('lookup_tab_latest'));

      const clearRes = await callSw(
        { type: 'RATE_PRODUCT_CLEARED' },
        {
          id: 'rate-ext-1809',
          tab: { id: 42, active: true },
          url: 'https://shopee.vn/search?keyword=phone',
        }
      );
      assert.equal(clearRes.ok, true);
      assert.equal(badges.get(42)?.text, '');
      assert.equal(sessionStore.has('tab_42'), false);
      assert.equal(sessionStore.has('lookup_tab_42'), false);
      assert.equal(sessionStore.has('tab_latest'), false);
      assert.equal(sessionStore.has('lookup_tab_latest'), false);

      const fullAfterClear = await callSw(
        { type: 'RATE_SIDEPANEL_FETCH_FULL', selectedVariant: null },
        panelSender
      );
      assert.equal(fullAfterClear.ok, true);
      assert.equal(fullAfterClear.signal, null);
      assert.equal(fullAfterClear.data, null);

      // (b) PDP -> manual quick_query -> /search clears tab_42 & badge while preserving newer quick_query tab_latest.
      await callSw(
        { type: 'RATE_PRODUCT_DETECTED', signal: shopeeSignal },
        {
          id: 'rate-ext-1809',
          tab: { id: 42, active: true },
          url: 'https://shopee.vn/Phone-A-i.10.20',
        }
      );
      assert.equal(badges.get(42)?.text, 'TỐT');
      const quickRes = await callSw(
        { type: 'RATE_SIDEPANEL_QUICK_QUERY', query: 'Galaxy S25 Ultra' },
        panelSender
      );
      assert.equal(quickRes.ok, true);
      const fetchCountAfterQuick = fetchedUrls.length;

      const clearAfterQuick = await callSw(
        { type: 'RATE_PRODUCT_CLEARED' },
        {
          id: 'rate-ext-1809',
          tab: { id: 42, active: true },
          url: 'https://shopee.vn/',
        }
      );
      assert.equal(clearAfterQuick.ok, true);
      assert.equal(
        badges.get(42)?.text,
        '',
        'tab badge must still clear on SPA exit even when quick_query owns tab_latest'
      );
      assert.equal(sessionStore.has('tab_42'), false);
      assert.equal(sessionStore.has('lookup_tab_42'), false);
      assert.equal(
        (sessionStore.get('tab_latest') as { source?: string })?.source,
        'quick_query',
        'newer quick_query tab_latest must be preserved across SPA exit'
      );
      assert.deepEqual(sessionStore.get('lookup_tab_latest'), quickRes.data);

      const fullUsingPreservedQuick = await callSw(
        { type: 'RATE_SIDEPANEL_FETCH_FULL', selectedVariant: null },
        panelSender
      );
      assert.equal(fullUsingPreservedQuick.ok, true);
      assert.deepEqual(fullUsingPreservedQuick.data, quickRes.data);
      assert.equal(
        fetchedUrls.length,
        fetchCountAfterQuick,
        'pendingQuickQueryReceipt must remain intact when SPA exit preserves quick_query'
      );

      // (c) Minimal storage mock without session.remove clears keys to null cleanly.
      allowSessionRemove = false;
      await callSw(
        { type: 'RATE_PRODUCT_DETECTED', signal: shopeeSignal },
        {
          id: 'rate-ext-1809',
          tab: { id: 42, active: true },
          url: 'https://shopee.vn/Phone-A-i.10.20',
        }
      );
      await callSw(
        { type: 'RATE_PRODUCT_CLEARED' },
        {
          id: 'rate-ext-1809',
          tab: { id: 42, active: true },
          url: 'https://shopee.vn/cart',
        }
      );
      assert.equal(sessionStore.get('tab_42'), null);
      assert.equal(sessionStore.get('lookup_tab_42'), null);
      assert.equal(sessionStore.get('tab_latest'), null);
      assert.equal(sessionStore.get('lookup_tab_latest'), null);
      allowSessionRemove = true;
      sessionStore.clear();

      // (d) Background tab RATE_PRODUCT_CLEARED clears only its own tab state without wiping active tab_latest.
      await callSw(
        { type: 'RATE_PRODUCT_DETECTED', signal: shopeeSignal },
        {
          id: 'rate-ext-1809',
          tab: { id: 42, active: true },
          url: 'https://shopee.vn/Phone-A-i.10.20',
        }
      );
      const lazadaSignal = {
        ...shopeeSignal,
        platform: 'lazada',
        canonicalUrl: 'https://www.lazada.vn/products/Phone-B-i30-s40.html',
        externalItemId: '30',
        externalShopId: '40',
        title: 'Phone B',
      };
      await callSw(
        { type: 'RATE_PRODUCT_DETECTED', signal: lazadaSignal },
        {
          id: 'rate-ext-1809',
          tab: { id: 99, active: false },
          url: 'https://www.lazada.vn/products/Phone-B-i30-s40.html',
        }
      );
      assert.equal(badges.get(99)?.text, 'TỐT');
      assert.ok(sessionStore.get('tab_99'));

      await callSw(
        { type: 'RATE_PRODUCT_CLEARED' },
        {
          id: 'rate-ext-1809',
          tab: { id: 99, active: false },
          url: 'https://www.lazada.vn/cart',
        }
      );
      assert.equal(badges.get(99)?.text, '');
      assert.equal(sessionStore.has('tab_99'), false);
      assert.equal(sessionStore.has('lookup_tab_99'), false);
      assert.equal(
        (
          sessionStore.get('tab_latest') as {
            signal?: { canonicalUrl?: string };
          }
        )?.signal?.canonicalUrl,
        shopeeSignal.canonicalUrl,
        'background tab SPA exit must not wipe active tab_latest'
      );
      assert.ok(sessionStore.get('lookup_tab_latest'));

      // (e) In-flight RATE_PRODUCT_DETECTED resolving after RATE_PRODUCT_CLEARED stays stale and writes nothing,
      // and cold-session lookup_tab_latest === undefined still fires lookup_tab_latest storage.onChanged.
      sessionStore.delete('lookup_tab_latest');
      sessionChangedEvents.length = 0;
      let resolveSlowPill!: (res: Response) => void;
      swFetchImpl = () =>
        new Promise<Response>((resolve) => {
          resolveSlowPill = resolve;
        });
      const slowDetectPromise = callSw(
        { type: 'RATE_PRODUCT_DETECTED', signal: shopeeSignal },
        {
          id: 'rate-ext-1809',
          tab: { id: 42, active: true },
          url: 'https://shopee.vn/Phone-A-i.10.20',
        }
      );
      await new Promise((r) => setImmediate(r));
      await callSw(
        { type: 'RATE_PRODUCT_CLEARED' },
        {
          id: 'rate-ext-1809',
          tab: { id: 42, active: true },
          url: 'https://shopee.vn/search?keyword=phone',
        }
      );
      assert.equal(badges.get(42)?.text, '');
      assert.equal(sessionStore.has('lookup_tab_42'), false);
      assert.equal(sessionStore.has('lookup_tab_latest'), false);
      assert.equal(
        sessionChangedEvents.some((ev) => 'lookup_tab_latest' in ev),
        true,
        'SPA exit before lookup_tab_latest was ever written must still fire lookup_tab_latest storage.onChanged'
      );

      resolveSlowPill(
        new Response(
          JSON.stringify({
            ok: true,
            data: {
              matchStatus: 'exact_listing',
              isAccessoryOrPart: false,
              priceAssessment: { verdict: 'inflated_fake_sale' },
            },
          }),
          { status: 200 }
        )
      );
      const slowDetectRes = await slowDetectPromise;
      assert.equal(slowDetectRes.stale, true);
      assert.equal(
        badges.get(42)?.text,
        '',
        'superseded PDP lookup must not restore stale badge after RATE_PRODUCT_CLEARED'
      );
      assert.equal(sessionStore.has('lookup_tab_42'), false);
      assert.equal(sessionStore.has('lookup_tab_latest'), false);

      swFetchImpl = async (u) => {
        fetchedUrls.push(u);
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              matchStatus: 'exact_listing',
              isAccessoryOrPart: false,
              priceAssessment: { verdict: 'genuine_deal' },
            },
          }),
          { status: 200 }
        );
      };

      // (e2) In-flight RATE_PRODUCT_CLEARED superseded by a newer RATE_PRODUCT_DETECTED must not wipe newer state.
      delaySessionGetOnce = true;
      const clearBlockedOnGet = new Promise<void>((r) => {
        onSessionGetBlocked = r;
      });
      const supersededClearPromise = callSw(
        { type: 'RATE_PRODUCT_CLEARED' },
        {
          id: 'rate-ext-1809',
          tab: { id: 42, active: true },
          url: 'https://shopee.vn/search?keyword=phone',
        }
      );
      await clearBlockedOnGet;
      const newerDetectRes = await callSw(
        { type: 'RATE_PRODUCT_DETECTED', signal: shopeeSignal },
        {
          id: 'rate-ext-1809',
          tab: { id: 42, active: true },
          url: 'https://shopee.vn/Phone-A-i.10.20',
        }
      );
      assert.equal(newerDetectRes.ok, true);
      releaseSessionGet!();
      const supersededClearRes = await supersededClearPromise;
      assert.equal(supersededClearRes.stale, true);
      assert.equal(badges.get(42)?.text, 'TỐT');
      assert.ok(sessionStore.get('tab_42'));
      assert.ok(sessionStore.get('tab_latest'));
      assert.ok(sessionStore.get('lookup_tab_42'));
      assert.ok(sessionStore.get('lookup_tab_latest'));

      // (e3) In-flight RATE_SIDEPANEL_FETCH_FULL fallback (reading tab_latest from non-product active tab)
      // superseded by RATE_PRODUCT_CLEARED must return stale: true and never resurrect tab_latest.
      activeTabId = 88;
      delayLocalGetOnce = true;
      const fullBlockedOnSettings = new Promise<void>((r) => {
        onLocalGetBlocked = r;
      });
      const fallbackFullPromise = callSw(
        { type: 'RATE_SIDEPANEL_FETCH_FULL', selectedVariant: '512GB' },
        panelSender
      );
      await fullBlockedOnSettings;
      await callSw(
        { type: 'RATE_PRODUCT_CLEARED' },
        {
          id: 'rate-ext-1809',
          tab: { id: 42, active: true },
          url: 'https://shopee.vn/',
        }
      );
      assert.equal(sessionStore.has('tab_latest'), false);
      releaseLocalGet!();
      const fallbackFullRes = await fallbackFullPromise;
      assert.equal(
        fallbackFullRes.stale,
        true,
        'fallback full lookup superseded by RATE_PRODUCT_CLEARED must be marked stale'
      );
      assert.equal(
        sessionStore.has('tab_latest'),
        false,
        'superseded fallback overrideVariant write must not resurrect cleared tab_latest'
      );
      activeTabId = 42;

      // (f) chrome.sidePanel.open rejections on RATE_OPEN_SIDE_PANEL are caught cleanly without unhandledRejection.
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);
      try {
        sidePanelShouldReject = true;
        sidePanelCalls.length = 0;
        const openTabRes = await callSw(
          { type: 'RATE_OPEN_SIDE_PANEL' },
          {
            id: 'rate-ext-1809',
            tab: { id: 42, windowId: 7 },
            url: 'https://shopee.vn/Phone-A-i.10.20',
          }
        );
        const openWindowRes = await callSw(
          { type: 'RATE_OPEN_SIDE_PANEL' },
          {
            id: 'rate-ext-1809',
            tab: { windowId: 7 },
            url: 'https://www.topzone.vn/iphone/iphone-16-pro-max',
          }
        );
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(openTabRes.ok, true);
        assert.equal(openWindowRes.ok, true);
        assert.deepEqual(sidePanelCalls, [{ tabId: 42 }, { windowId: 7 }]);
        assert.equal(
          unhandled.length,
          0,
          'rejected chrome.sidePanel.open must never trigger unhandledRejection'
        );
      } finally {
        sidePanelShouldReject = false;
        process.off('unhandledRejection', onUnhandled);
      }

      // (g) sender.url origin & platform validation on RATE_PRODUCT_DETECTED, RATE_PRODUCT_CLEARED, and RATE_OPEN_SIDE_PANEL.
      await callSw(
        { type: 'RATE_PRODUCT_DETECTED', signal: shopeeSignal },
        {
          id: 'rate-ext-1809',
          tab: { id: 42, active: true },
          url: 'https://shopee.vn/Phone-A-i.10.20',
        }
      );
      assert.equal(badges.get(42)?.text, 'TỐT');
      const fetchesBeforeUntrusted = fetchedUrls.length;
      sidePanelCalls.length = 0;

      for (const badUrl of [
        'https://evil.example.com/Phone-A-i.10.20',
        'https://shopee.vn.evil.com/Phone-A-i.10.20',
        'https://evilshopee.vn/Phone-A-i.10.20',
        'https://rate.vn/smartphones/iphone-16',
        'https://www.rate.vn/',
        'http://shopee.vn/Phone-A-i.10.20',
        'https://shopee.vn:8443/Phone-A-i.10.20',
        'https://user:pass@shopee.vn/Phone-A-i.10.20',
        'https://m.tiktok.com/v/12345',
        'chrome-extension://rate-ext-1809/onboarding/onboarding.html',
        'chrome-extension://rate-ext-1809/sidepanel/sidepanel.html',
        'about:blank',
        '',
      ]) {
        const badSender = {
          id: 'rate-ext-1809',
          tab: { id: 42, windowId: 7, active: true },
          url: badUrl,
        };
        const rejDetect = await callSw(
          { type: 'RATE_PRODUCT_DETECTED', signal: shopeeSignal },
          badSender
        );
        const rejClear = await callSw(
          { type: 'RATE_PRODUCT_CLEARED' },
          badSender
        );
        const rejOpen = await callSw(
          { type: 'RATE_OPEN_SIDE_PANEL' },
          badSender
        );
        assert.equal(rejDetect.ok, false, `must reject detect from ${badUrl}`);
        assert.equal(rejClear.ok, false, `must reject clear from ${badUrl}`);
        assert.equal(rejOpen.ok, false, `must reject open from ${badUrl}`);
      }

      // Platform-mismatched and cross-origin sister-domain/subdomain sender.url on RATE_PRODUCT_DETECTED.
      for (const [mismatchSenderUrl, mismatchSignal] of [
        ['https://www.lazada.vn/products/p-i1-s2.html', shopeeSignal],
        ['https://shopee.vn/Phone-A-i.10.20', lazadaSignal],
        [
          'https://shopee.vn/Phone-A-i.10.20',
          {
            ...shopeeSignal,
            canonicalUrl: 'https://www.lazada.vn/products/p-i1-s2.html',
          },
        ],
        [
          'https://shopee.vn/Phone-A-i.10.20',
          {
            ...shopeeSignal,
            canonicalUrl: 'https://evil.example.com/p-i.10.20',
          },
        ],
        [
          'https://shopee.vn/Phone-A-i.10.20',
          { ...shopeeSignal, canonicalUrl: '' },
        ],
        [
          'https://topzone.vn/iphone/iphone-16-pro-max',
          {
            ...shopeeSignal,
            platform: 'tgdd',
            canonicalUrl:
              'https://www.thegioididong.com/dtdd/iphone-16-pro-max',
          },
        ],
        ['https://pages.lazada.vn/wow/gcp/vn', lazadaSignal],
        [
          'https://www.tiktok.com/@apple/product/12345',
          {
            ...shopeeSignal,
            platform: 'tiktok',
            canonicalUrl: 'https://shop.tiktok.com/view/product/12345',
          },
        ],
      ] as const) {
        const mismatchRes = await callSw(
          { type: 'RATE_PRODUCT_DETECTED', signal: mismatchSignal },
          {
            id: 'rate-ext-1809',
            tab: { id: 42, active: true },
            url: mismatchSenderUrl,
          }
        );
        assert.equal(
          mismatchRes.ok,
          false,
          `must reject mismatched sender ${mismatchSenderUrl}`
        );
      }

      // Missing/undefined signal, tabless sender, TAB_ID_NONE (-1), non-active documentLifecycle,
      // subframe sender (frameId !== 0), opaque origin, and foreign extension id must all be rejected.
      assert.equal(
        (
          await callSw(
            { type: 'RATE_PRODUCT_DETECTED' },
            {
              id: 'rate-ext-1809',
              tab: { id: 42, active: true },
              url: 'https://www.lazada.vn/products/Phone-B-i30-s40.html',
            }
          )
        ).ok,
        false,
        'RATE_PRODUCT_DETECTED without signal must be rejected'
      );
      assert.equal(
        (
          await callSw(
            { type: 'RATE_PRODUCT_CLEARED' },
            { id: 'rate-ext-1809' }
          )
        ).ok,
        false,
        'tabless sender must be rejected'
      );
      assert.equal(
        (
          await callSw(
            { type: 'RATE_PRODUCT_CLEARED' },
            {
              id: 'rate-ext-1809',
              tab: { id: -1, active: true },
              url: 'https://shopee.vn/search',
            }
          )
        ).ok,
        false,
        'TAB_ID_NONE (-1) sender must be rejected'
      );
      for (const lifecycle of ['prerender', 'cached', 'pending_deletion']) {
        assert.equal(
          (
            await callSw(
              { type: 'RATE_PRODUCT_CLEARED' },
              {
                id: 'rate-ext-1809',
                documentLifecycle: lifecycle,
                tab: { id: 42, active: true },
                url: 'https://shopee.vn/search',
              }
            )
          ).ok,
          false,
          `inactive documentLifecycle ${lifecycle} must be rejected`
        );
      }
      assert.equal(
        (
          await callSw(
            { type: 'RATE_PRODUCT_CLEARED' },
            {
              id: 'rate-ext-1809',
              frameId: 1,
              tab: { id: 42, active: true },
              url: 'https://shopee.vn/search',
            }
          )
        ).ok,
        false
      );
      assert.equal(
        (
          await callSw(
            { type: 'RATE_OPEN_SIDE_PANEL' },
            {
              id: 'foreign-ext-id',
              tab: { id: 42, windowId: 7 },
              url: 'https://shopee.vn/Phone-A-i.10.20',
            }
          )
        ).ok,
        false
      );
      assert.equal(
        (
          await callSw(
            { type: 'RATE_PRODUCT_CLEARED' },
            {
              id: 'rate-ext-1809',
              origin: 'null',
              tab: { id: 42, active: true },
              url: 'https://shopee.vn/search',
            }
          )
        ).ok,
        false
      );

      assert.equal(
        fetchedUrls.length,
        fetchesBeforeUntrusted,
        'rejected senders must never trigger lookup network requests'
      );
      assert.equal(
        sidePanelCalls.length,
        0,
        'rejected senders must never invoke chrome.sidePanel.open'
      );
      assert.equal(
        badges.get(42)?.text,
        'TỐT',
        'rejected RATE_PRODUCT_CLEARED/DETECTED must not mutate existing badge or session state'
      );
      assert.ok(sessionStore.get('tab_42'));
      assert.ok(sessionStore.get('lookup_tab_42'));

      // Valid TikTok SPA exit to /foryou on www.tiktok.com is accepted on RATE_PRODUCT_CLEARED.
      const tiktokClearRes = await callSw(
        { type: 'RATE_PRODUCT_CLEARED' },
        {
          id: 'rate-ext-1809',
          tab: { id: 42, active: true },
          url: 'https://www.tiktok.com/foryou',
        }
      );
      assert.equal(tiktokClearRes.ok, true);
      assert.equal(badges.get(42)?.text, '');

      console.log(
        '  ✅ [SPA exit stale pill/badge/session cleanup, sidePanel.open catch & sender.url checks (#1809)] Verified'
      );
    } finally {
      for (const [key, desc] of savedSw) {
        if (desc) Object.defineProperty(g, key, desc);
        else delete g[key];
      }
    }
  }

  // DOS/Rate#1812: surrogate-safe code-point truncation, side panel consent version sync,
  // settings UI rollback + cleared inpApiBase default restore, and Deal Radar UI/a11y fixes.
  {
    const {
      encodeSurrogateSafeUriComponent,
      sliceCodePoints,
      stripLoneSurrogates,
    } = await import('./surrogate-safe.js');
    const {
      buildExtensionObservationV1,
      buildLookupParams,
      sanitizeExtensionProductSignal,
    } = await import('./security-guards.js');
    const { renderActionRowsHtml, renderLookupErrorHtml, renderNotFoundHtml } =
      await import('./sidepanel/panel-view.js');
    const { t } = await import('./i18n.js');

    const hasLoneSurrogate = (s: string) =>
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
        s
      );

    // 1. Surrogate-safe helpers & astral boundary truncation (200 / 500 limits).
    assert.equal(stripLoneSurrogates(null), '');
    assert.equal(stripLoneSurrogates(42), '');
    assert.equal(
      stripLoneSurrogates('\uD83DiPhone \uDC00🔥\uDC00\uD800 16\uD83D'),
      'iPhone 🔥 16'
    );
    assert.equal(sliceCodePoints('abc', 0), '');
    assert.equal(sliceCodePoints('abc', -5), '');
    assert.equal(sliceCodePoints('abc', Number.NaN), '');

    const titleStraddling500 = `${'a'.repeat(499)}🔥 extra`;
    // Verify raw UTF-16 .slice(0, 500) would split the surrogate pair and throw URIError.
    assert.equal(hasLoneSurrogate(titleStraddling500.slice(0, 500)), true);
    assert.throws(
      () => encodeURIComponent(titleStraddling500.slice(0, 500)),
      URIError
    );

    const safe500 = sliceCodePoints(titleStraddling500, 500);
    assert.equal(safe500, `${'a'.repeat(499)}🔥`);
    assert.equal(Array.from(safe500).length, 500);
    assert.equal(hasLoneSurrogate(safe500), false);
    assert.doesNotThrow(() => encodeURIComponent(safe500));
    assert.equal(
      encodeSurrogateSafeUriComponent(titleStraddling500, 500),
      `${'a'.repeat(499)}%F0%9F%94%A5`
    );

    const boldMathTitle = `${'𝗶'.repeat(505)} | Shopee VN`;
    const cleanedMathTitle = cleanExtractedProductTitle(boldMathTitle);
    assert.equal(Array.from(cleanedMathTitle).length, 500);
    assert.equal(hasLoneSurrogate(cleanedMathTitle), false);
    assert.doesNotThrow(() => encodeURIComponent(cleanedMathTitle));

    const cleanedStraddleNoPipe = cleanExtractedProductTitle(
      `${'x'.repeat(499)}🔥 tail | Lazada VN`
    );
    assert.equal(cleanedStraddleNoPipe, `${'x'.repeat(499)}🔥`);
    assert.equal(hasLoneSurrogate(cleanedStraddleNoPipe), false);
    assert.doesNotThrow(() => encodeURIComponent(cleanedStraddleNoPipe));

    const cleanedStraddleWithPipe = cleanExtractedProductTitle(
      `${'y'.repeat(493)} | 256GB🔥 | Tiki.vn`
    );
    // 'y'*493 + ' 256GB' = 499 BMP chars + '🔥' = 500 code points (straddling UTF-16 index 500).
    assert.equal(cleanedStraddleWithPipe, `${'y'.repeat(493)} 256GB🔥`);
    assert.equal(hasLoneSurrogate(cleanedStraddleWithPipe), false);
    assert.doesNotThrow(() => encodeURIComponent(cleanedStraddleWithPipe));

    const cleanedLoneSurrogateTitle = cleanExtractedProductTitle(
      'Điện thoại \uD83D iPhone 16 Pro \uDC00 | Shopee'
    );
    assert.equal(cleanedLoneSurrogateTitle, 'Điện thoại iPhone 16 Pro');

    // Variant straddling the 200-char limit in extractSelectedVariantFromDom & security-guards.
    const variantDomStraddle = {
      querySelectorAll: (sel: string) =>
        sel === 'button.product-variation--selected'
          ? [
              { textContent: 'A'.repeat(55) },
              { textContent: 'B'.repeat(55) },
              { textContent: 'C'.repeat(55) },
              { textContent: `${'D'.repeat(25)}🔥X` },
            ]
          : [],
    } as unknown as Document;
    // Joined: 55 + 3 + 55 + 3 + 55 + 3 + 25 = 199 BMP chars + '🔥' at 200th code point!
    const extractedVariant = extractSelectedVariantFromDom(variantDomStraddle);
    assert.ok(extractedVariant && extractedVariant.endsWith('🔥'));
    assert.equal(Array.from(extractedVariant!).length, 200);
    assert.equal(hasLoneSurrogate(extractedVariant!), false);
    assert.doesNotThrow(() => encodeURIComponent(extractedVariant!));

    const loneOnlyVariantDom = {
      querySelectorAll: (sel: string) =>
        sel === 'button.product-variation--selected'
          ? [{ textContent: '\uD800\uDC00'.slice(0, 1) }]
          : [],
    } as unknown as Document;
    assert.equal(extractSelectedVariantFromDom(loneOnlyVariantDom), null);

    const sanitizedStraddle = sanitizeExtensionProductSignal({
      platform: 'shopee',
      canonicalUrl: 'https://shopee.vn/p-i.1.2',
      externalItemId: '2',
      externalShopId: '1',
      title: `${'a'.repeat(499)}🔥 extra`,
      selectedVariant: `${'v'.repeat(199)}🔥 extra`,
      price: 20_000_000,
      originalPrice: null,
      ratingStar: null,
      ratingCount: null,
    });
    assert.equal(sanitizedStraddle.title, `${'a'.repeat(499)}🔥`);
    assert.equal(sanitizedStraddle.selectedVariant, `${'v'.repeat(199)}🔥`);
    assert.equal(hasLoneSurrogate(sanitizedStraddle.title), false);
    assert.equal(
      hasLoneSurrogate(sanitizedStraddle.selectedVariant ?? ''),
      false
    );
    const lookupParams = buildLookupParams(sanitizedStraddle, 'full');
    assert.equal(lookupParams.get('title'), `${'a'.repeat(499)}🔥`);
    assert.equal(lookupParams.get('selectedVariant'), `${'v'.repeat(199)}🔥`);
    assert.equal(lookupParams.get('title')?.includes('\uFFFD'), false);

    const obsWithLoneVariant = buildExtensionObservationV1(
      {
        ...sanitizedStraddle,
        selectedVariant: '256GB \uD83D Natural 🔥',
      },
      new Date('2026-11-21T12:00:00Z'),
      '2.1.0'
    );
    assert.ok(obsWithLoneVariant);
    assert.equal(obsWithLoneVariant.variant_label, '256GB Natural 🔥');

    // panel-view renderNotFoundHtml & renderLookupErrorHtml never throw URIError on lone surrogates or straddling emoji.
    const notFoundStraddleHtml = renderNotFoundHtml(
      { title: `${'z'.repeat(499)}🔥\uD83D` },
      'https://rate.vn',
      false
    );
    assert.ok(
      notFoundStraddleHtml.includes(
        `href="https://rate.vn/inspect?q=${'z'.repeat(499)}%F0%9F%94%A5"`
      )
    );
    assert.equal(hasLoneSurrogate(notFoundStraddleHtml), false);

    const notFoundLoneOnlyHtml = renderNotFoundHtml(
      { title: '\uD83D' },
      'https://rate.vn',
      false
    );
    assert.ok(notFoundLoneOnlyHtml.includes('href="https://rate.vn/inspect"'));
    assert.equal(hasLoneSurrogate(notFoundLoneOnlyHtml), false);

    const errLoneHtml = renderLookupErrorHtml('network', 'Phone \uD83D 16');
    assert.equal(hasLoneSurrogate(errLoneHtml), false);

    const actionIconRows = renderActionRowsHtml([
      {
        href: 'https://rate.vn/inspect?q=test',
        icon: '🔬',
        label: 'Kiểm tra chi tiết',
      },
    ]);
    assert.ok(
      actionIconRows.includes(
        '<span aria-hidden="true">🔬 </span>Kiểm tra chi tiết'
      )
    );

    // 2. Runtime verification of sidepanel.ts:
    //    - surrogate-safe inspect/watchlist/radar/merchant URL encoding (no false lookupErrorNetwork)
    //    - crowdConsentVersion === 2 gating on hydration & storage.onChanged
    //    - try/catch + UI rollback on chkOptIn and inpApiBase change handlers
    //    - cleared inpApiBase reset to DEFAULT_API_BASE_URL
    //    - Deal Radar hiding radarDealsTitle when deals.length === 0, json.ok === false, null platform guards, and aria-hidden emojis.
    const g = globalThis as Record<string, unknown>;
    const savedGlobals = ['chrome', 'document', 'fetch'].map(
      (key) => [key, Object.getOwnPropertyDescriptor(g, key)] as const
    );
    const unhandled1812: unknown[] = [];
    const onUnhandled1812 = (reason: unknown) => {
      unhandled1812.push(reason);
    };
    process.on('unhandledRejection', onUnhandled1812);
    const settle = () => new Promise((r) => setTimeout(r, 15));

    try {
      const root = {
        innerHTML: '',
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      const radarSlot = { innerHTML: '' };
      const trustSlot = { innerHTML: '' };
      const chkHandlers: Array<() => unknown> = [];
      const apiHandlers: Array<() => unknown> = [];
      const submitHandlers: Array<(e: { preventDefault: () => void }) => void> =
        [];
      const chkOptIn = {
        checked: false,
        addEventListener: (ev: string, cb: () => unknown) => {
          if (ev === 'change') chkHandlers.push(cb);
        },
      };
      const inpApiBase = {
        value: '',
        addEventListener: (ev: string, cb: () => unknown) => {
          if (ev === 'change') apiHandlers.push(cb);
        },
      };
      const inpQuickQuery = { value: '' };
      const formQuickInspect = {
        addEventListener: (
          ev: string,
          cb: (e: { preventDefault: () => void }) => void
        ) => {
          if (ev === 'submit') submitHandlers.push(cb);
        },
      };

      let onDomReady: (() => void) | undefined;
      const storageListeners: Array<
        (changes: Record<string, unknown>, areaName: string) => void
      > = [];
      const sentMessages: Array<Record<string, unknown>> = [];
      const fetchedRadarUrls: string[] = [];

      const storedLocalState: Record<string, unknown> = {
        apiBaseUrl: 'http://localhost:3000',
        crowdContributeOptIn: true,
        crowdConsentVersion: 1,
      };
      let localGetImpl = async () => ({ ...storedLocalState });

      let dealsJsonPayload: unknown = {
        ok: true,
        data: {
          genuineDeals: [],
          priceSpreadLeaders: [
            {
              id: 'sp-1',
              productSlug: 'iphone-16',
              productName: 'iPhone 16\uD83D',
              productHref: '/smartphones/iphone-16',
              minPrice: 19_990_000,
              maxPrice: 22_990_000,
              spreadVnd: 3_000_000,
              spreadPct: 15,
              cheapestPlatform: null,
              cheapestOfferUrl: 'https://shopee.vn/p-i.1.2',
              priciestPlatform: undefined,
            },
          ],
          fakeSaleTraps: [
            {
              id: 'tr-1',
              verdict: 'fake_sale_trap',
              verdictBadgeVi: 'Bẫy sale ảo',
              productSlug: 'galaxy-s25',
              productName: 'Galaxy S25',
              categorySlug: 'smartphones',
              productHref: '/smartphones/galaxy-s25',
              platform: null,
              merchantName: 'Trap Shop',
              offerUrl: 'https://shopee.vn/t-i.3.4',
              priceCurrent: 24_990_000,
              priceOriginal: 35_990_000,
              savingsVsMedianVnd: 0,
              savingsVsMedianPct: 0,
              fakeMarkupPct: 44,
              explanationVi: 'Nâng khống',
            },
          ],
        },
      };
      let merchantsJsonPayload: unknown = {
        ok: true,
        data: [
          {
            id: 'm-lone-\uD83D',
            platform: null,
            name: 'Official Store\uD83D',
            slug: 'official-\uD83D-store',
            is_official: true,
            dosafe_risk_score: 5,
            review_risk_score: 8,
            risk_score: 8,
            trust_score: 92,
            product_count: 12,
          },
        ],
      };

      const matchedLookupWithAstral: ExtensionLookupData = {
        matchStatus: 'exact_listing',
        platform: 'shopee',
        canonicalUrl: null,
        detectedStorageGb: 256,
        isAccessoryOrPart: false,
        accessoryReason: null,
        variantCandidates: [],
        masterProduct: {
          id: 'mp-1812',
          slug: '',
          name: 'iPhone 16 Pro 256GB',
          brand: 'Apple',
          model: 'iPhone 16 Pro',
          storage_gb: 256,
          ram_gb: 8,
          min_price: 25_990_000,
          max_price: 28_990_000,
          merchant_count: 4,
          average_rating: 4.9,
          user_rating_weighted: 4.9,
          expert_rating: null,
          authentic_review_count: 25,
          total_reviews: 30,
        },
        matchedOffer: null,
        topCheaperOffers: [],
        allOffers: [],
        merchantProfile: null,
        reviewSummary: null,
        priceHistory: null,
        categorySlug: 'smartphones',
        compareUrl: '/compare?category=smartphones',
        productDetailUrl: '/smartphones/iphone-16-pro',
        versusUrl: '/compare?category=smartphones&ids=a,b',
        leaderboardStandings: [
          {
            criterion: 'combined',
            rank: 1,
            totalInCategory: 20,
            score5: 4.8,
            score10: 9.6,
            categorySlug: 'smartphones',
          },
          {
            criterion: 'camera',
            rank: 2,
            totalInCategory: 20,
            score5: 4.7,
            score10: 9.4,
            categorySlug: 'smartphones',
          },
        ],
        radarSignal: {
          verdict: 'genuine_deal',
          savingsPct: 8,
          fakeMarkupPct: 0,
          spreadPct: 12,
          genuineDeal: { verdict: 'genuine_all_time_low' },
        },
        priceAssessment: {
          verdict: 'genuine_deal',
          badgeLabel: 'Giá tốt',
          explanation: 'Thấp hơn trung vị',
          observedPrice: 25_990_000,
          observedOriginalPrice: 28_990_000,
          claimedDiscountPct: 10,
          vsMarketMedianPct: -8,
          marketMinPrice: 25_990_000,
          marketMedianPrice: 28_200_000,
          marketMaxPrice: 28_990_000,
          historicalMinPrice: 25_990_000,
          historicalMaxPrice: 29_990_000,
          cheaperOfferCount: 0,
          maxSavingsAmount: 0,
        },
      };

      let sendMessageImpl = async (
        msg: Record<string, unknown>
      ): Promise<unknown> => {
        if (msg.type === 'RATE_SIDEPANEL_FETCH_FULL') {
          return {
            ok: true,
            settings: {
              apiBaseUrl: String(
                storedLocalState.apiBaseUrl ?? DEFAULT_API_BASE_URL
              ),
              crowdContributeOptIn:
                storedLocalState.crowdContributeOptIn === true &&
                storedLocalState.crowdConsentVersion === 2,
            },
            signal: {
              platform: 'shopee',
              canonicalUrl: '',
              externalItemId: '2',
              externalShopId: '1',
              // Raw lone surrogate + straddling emoji when canonicalUrl and master.slug are empty!
              title: `${'q'.repeat(499)}\uD83D`,
              selectedVariant: null,
              price: 25_990_000,
              originalPrice: null,
              ratingStar: null,
              ratingCount: null,
            },
            data: matchedLookupWithAstral,
          };
        }
        if (msg.type === 'RATE_SIDEPANEL_QUICK_QUERY') {
          return {
            ok: true,
            settings: {
              apiBaseUrl: String(
                storedLocalState.apiBaseUrl ?? DEFAULT_API_BASE_URL
              ),
              crowdContributeOptIn: false,
            },
            signal: {
              platform: 'shopee',
              canonicalUrl: '',
              externalItemId: null,
              externalShopId: null,
              title: `${'m'.repeat(499)}\uD83D`,
              selectedVariant: null,
              price: null,
              originalPrice: null,
              ratingStar: null,
              ratingCount: null,
            },
            data: null,
          };
        }
        if (msg.type === 'RATE_UPDATE_SETTINGS') {
          if (typeof msg.apiBaseUrl === 'string') {
            storedLocalState.apiBaseUrl = normalizeAllowedApiBaseUrl(
              msg.apiBaseUrl
            );
          }
          if (typeof msg.crowdContributeOptIn === 'boolean') {
            storedLocalState.crowdContributeOptIn = msg.crowdContributeOptIn;
            storedLocalState.crowdConsentVersion = msg.crowdContributeOptIn
              ? 2
              : null;
          }
          return {
            ok: true,
            settings: {
              apiBaseUrl: String(
                storedLocalState.apiBaseUrl ?? DEFAULT_API_BASE_URL
              ),
              crowdContributeOptIn:
                storedLocalState.crowdContributeOptIn === true &&
                storedLocalState.crowdConsentVersion === 2,
            },
          };
        }
        return { ok: false };
      };

      g.fetch = async (url: unknown) => {
        const u = String(url);
        if (u.includes('/api/v1/rate/deals')) {
          fetchedRadarUrls.push(u);
          return {
            ok: true,
            json: async () => dealsJsonPayload,
          };
        }
        if (u.includes('/api/v1/rate/merchants')) {
          return {
            ok: true,
            json: async () => merchantsJsonPayload,
          };
        }
        return { ok: false };
      };
      g.chrome = {
        runtime: {
          sendMessage: (msg: Record<string, unknown>) => {
            sentMessages.push(msg);
            return sendMessageImpl(msg);
          },
        },
        storage: {
          local: { get: () => localGetImpl() },
          onChanged: {
            addListener: (
              fn: (c: Record<string, unknown>, a: string) => void
            ) => storageListeners.push(fn),
          },
        },
      };
      g.document = {
        documentElement: {},
        title: '',
        querySelectorAll: () => [],
        getElementById: (id: string) => {
          switch (id) {
            case 'panel-root':
              return root;
            case 'deal-radar-slot':
              return radarSlot;
            case 'merchant-trust-slot':
              return trustSlot;
            case 'chk-crowd-optin':
              return chkOptIn;
            case 'inp-api-base':
              return inpApiBase;
            case 'inp-quick-query':
              return inpQuickQuery;
            case 'form-quick-inspect':
              return formQuickInspect;
            default:
              return null;
          }
        },
        addEventListener: (ev: string, cb: () => void) => {
          if (ev === 'DOMContentLoaded') onDomReady = cb;
        },
      };

      await import(
        new URL('./sidepanel/sidepanel.js?case=1812a', import.meta.url).href
      );
      onDomReady!();
      await settle();

      // (a) Product card with lone-surrogate title did NOT throw URIError into lookupErrorNetwork.
      assert.equal(
        root.innerHTML.includes(t('lookupErrorNetwork')),
        false,
        'lone surrogate in signal.title must never trigger false lookupErrorNetwork'
      );
      assert.ok(
        root.innerHTML.includes(
          `href="http://localhost:3000/inspect?q=${'q'.repeat(499)}"`
        ),
        'inspectUrl strips lone surrogate cleanly'
      );
      // Decorative emojis in product card, leaderboard sub-badge, radar pill, and action links have aria-hidden="true".
      for (const expectedIcon of ['🏆', '⚔️', '🔬', '🔔', '🔥']) {
        assert.ok(
          root.innerHTML.includes(
            `<span aria-hidden="true">${expectedIcon} </span>`
          ),
          `icon ${expectedIcon} must be wrapped with aria-hidden="true"`
        );
      }

      // (b) Deal Radar with deals.length === 0 hides radarDealsTitle, guards null platforms, and marks emojis aria-hidden.
      assert.equal(
        radarSlot.innerHTML.includes(t('radarDealsTitle')),
        false,
        'radarDealsTitle must be hidden when genuineDeals is empty'
      );
      assert.ok(radarSlot.innerHTML.includes(t('radarSpreadTitle')));
      const spreadAnchorMatch =
        /<a\b([^>]*class="offer-price"[^>]*)>([\s\S]*?)<\/a>/.exec(
          radarSlot.innerHTML
        );
      assert.ok(
        spreadAnchorMatch,
        'Deal Radar spread section must render an outbound offer-price anchor'
      );
      const spreadAriaMatch = /aria-label="([^"]+)"/.exec(
        spreadAnchorMatch[1]!
      );
      assert.ok(
        spreadAriaMatch &&
          spreadAriaMatch[1]!.startsWith(spreadAnchorMatch[2]!.trim()),
        'Deal Radar spread outbound link aria-label must satisfy WCAG 2.5.3 Label-in-Name'
      );
      assert.ok(radarSlot.innerHTML.includes(t('radarTrapsTitle')));
      assert.ok(
        radarSlot.innerHTML.includes('<span aria-hidden="true">📊 </span>')
      );
      assert.ok(
        radarSlot.innerHTML.includes('<span aria-hidden="true">⚠️ </span>')
      );
      assert.equal(
        radarSlot.innerHTML.indexOf('border-top:1px solid var(--border);') >
          radarSlot.innerHTML.indexOf(t('radarSpreadTitle')),
        true,
        'first rendered radar section must not carry a leading separator border'
      );
      assert.match(
        radarSlot.innerHTML,
        /<div class="card">\s*<div>\s*<div class="card-title"/,
        'first rendered radar section must be wrapped in a <div> so .offer-item:last-child prevents double borders'
      );
      assert.ok(
        trustSlot.innerHTML.includes('<span aria-hidden="true">🛡️ </span>')
      );
      assert.ok(
        trustSlot.innerHTML.includes(
          'href="http://localhost:3000/merchants/official--store"'
        )
      );

      // (c) Deal Radar & Merchant Trust Directory guard json.ok === false, and deals.length > 0 shows radarDealsTitle with aria-hidden 🔥.
      dealsJsonPayload = {
        ok: false,
        data: {
          genuineDeals: [
            {
              id: 'd-ignored',
              productName: 'Should Not Render',
            },
          ],
        },
      };
      merchantsJsonPayload = {
        ok: false,
        data: [{ id: 'm-ignored', name: 'Should Not Render' }],
      };
      storageListeners.forEach((fn) =>
        fn({ lookup_tab_latest: { newValue: 2 } }, 'session')
      );
      await settle();
      assert.equal(
        radarSlot.innerHTML,
        '',
        'Deal Radar must render nothing when json.ok === false'
      );
      assert.equal(
        trustSlot.innerHTML,
        '',
        'Merchant directory must render nothing when json.ok === false'
      );

      dealsJsonPayload = {
        ok: true,
        data: {
          genuineDeals: [
            {
              id: 'd-1',
              verdict: 'genuine_deal',
              verdictBadgeVi: 'Giá tốt',
              productSlug: 'ipad-air',
              productName: 'iPad Air M2',
              categorySlug: 'tablets',
              productHref: '/tablets/ipad-air',
              platform: null,
              merchantName: 'Apple Store',
              offerUrl: 'https://shopee.vn/ipad-i.1.2',
              priceCurrent: 14_990_000,
              priceOriginal: 16_990_000,
              savingsVsMedianVnd: 1_500_000,
              savingsVsMedianPct: 9,
              fakeMarkupPct: 0,
              explanationVi: 'Tốt',
            },
          ],
          priceSpreadLeaders: [],
          fakeSaleTraps: [],
        },
      };
      storageListeners.forEach((fn) =>
        fn({ lookup_tab_latest: { newValue: 3 } }, 'session')
      );
      await settle();
      assert.ok(radarSlot.innerHTML.includes(t('radarDealsTitle')));
      assert.ok(
        radarSlot.innerHTML.includes('<span aria-hidden="true">🔥 </span>')
      );
      const dealAnchorMatch =
        /<a\b([^>]*class="offer-price"[^>]*)>([\s\S]*?)<\/a>/.exec(
          radarSlot.innerHTML
        );
      assert.ok(
        dealAnchorMatch,
        'Deal Radar genuine deals section must render an outbound offer-price anchor'
      );
      const dealAriaMatch = /aria-label="([^"]+)"/.exec(dealAnchorMatch[1]!);
      assert.ok(
        dealAriaMatch &&
          dealAriaMatch[1]!.startsWith(dealAnchorMatch[2]!.trim()) &&
          dealAriaMatch[1]!.includes('Apple Store'),
        'Deal Radar genuine deal outbound link aria-label must satisfy WCAG 2.5.3 Label-in-Name'
      );

      // Quick query with lone-surrogate not-found signal renders notFoundTitle instead of lookupErrorNetwork.
      inpQuickQuery.value = `${'m'.repeat(499)}🔥 tail`;
      submitHandlers[0]!({ preventDefault() {} });
      await settle();
      assert.ok(root.innerHTML.includes(t('notFoundTitle')));
      assert.equal(root.innerHTML.includes(t('lookupErrorNetwork')), false);

      // (d) Consent gating on crowdConsentVersion === 2 in hydration and storage.onChanged.
      // Stored local had { crowdContributeOptIn: true, crowdConsentVersion: 1 }, so chkOptIn MUST be false!
      assert.equal(
        chkOptIn.checked,
        false,
        'v1 consent must leave chkOptIn unchecked'
      );
      const emitLocalChange = (changes: Record<string, unknown>) =>
        storageListeners.forEach((fn) => fn(changes, 'local'));

      // crowdContributeOptIn: true alone while storedConsentVersion === 1 stays false!
      emitLocalChange({ crowdContributeOptIn: { newValue: true } });
      assert.equal(
        chkOptIn.checked,
        false,
        'crowdContributeOptIn without crowdConsentVersion === 2 must stay unchecked'
      );

      // Upgrading crowdConsentVersion to 2 while crowdContributeOptIn is true turns chkOptIn true!
      emitLocalChange({ crowdConsentVersion: { newValue: 2 } });
      assert.equal(chkOptIn.checked, true);

      // Downgrading or clearing crowdConsentVersion revokes chkOptIn back to false!
      emitLocalChange({ crowdConsentVersion: { newValue: 1 } });
      assert.equal(chkOptIn.checked, false);
      emitLocalChange({
        crowdContributeOptIn: { newValue: true },
        crowdConsentVersion: { newValue: 2 },
      });
      assert.equal(chkOptIn.checked, true);
      emitLocalChange({ crowdConsentVersion: { newValue: null } });
      assert.equal(chkOptIn.checked, false);

      // (e) chkOptIn change handler rollback on rejected sendMessage AND { ok: false }.
      const baseImpl = sendMessageImpl;
      // Turning ON fails with rejection -> rolls back to false.
      sendMessageImpl = async (msg) => {
        if (msg.type === 'RATE_UPDATE_SETTINGS') {
          throw new Error('storage quota exceeded');
        }
        return baseImpl(msg);
      };
      chkOptIn.checked = true;
      await chkHandlers[0]!();
      assert.equal(
        chkOptIn.checked,
        false,
        'chkOptIn must roll back to false when RATE_UPDATE_SETTINGS throws'
      );

      // Turning ON succeeds -> checked === true; then turning OFF fails with { ok: false } -> rolls back to true!
      sendMessageImpl = baseImpl;
      chkOptIn.checked = true;
      await chkHandlers[0]!();
      assert.equal(chkOptIn.checked, true);

      sendMessageImpl = async (msg) => {
        if (msg.type === 'RATE_UPDATE_SETTINGS') {
          return { ok: false, error: 'write failed' };
        }
        return baseImpl(msg);
      };
      chkOptIn.checked = false;
      await chkHandlers[0]!();
      assert.equal(
        chkOptIn.checked,
        true,
        'chkOptIn must roll back to true when disabling fails with ok: false'
      );

      // (f) inpApiBase rollback on failure & cleared inpApiBase reset to DEFAULT_API_BASE_URL.
      assert.equal(inpApiBase.value, 'http://localhost:3000');
      // Changing to https://www.rate.vn fails -> rolls back to http://localhost:3000.
      inpApiBase.value = 'https://www.rate.vn';
      await apiHandlers[0]!();
      assert.equal(
        inpApiBase.value,
        'http://localhost:3000',
        'inpApiBase must roll back to previous confirmed URL when RATE_UPDATE_SETTINGS returns ok: false'
      );

      sendMessageImpl = async (msg) => {
        if (msg.type === 'RATE_UPDATE_SETTINGS') {
          throw new Error('worker unavailable');
        }
        return baseImpl(msg);
      };
      inpApiBase.value = '';
      await apiHandlers[0]!();
      assert.equal(
        inpApiBase.value,
        'http://localhost:3000',
        'clearing inpApiBase when storage update throws must roll back to previous confirmed URL'
      );

      // Now restore working sendMessage and clear inpApiBase -> persists & restores DEFAULT_API_BASE_URL!
      sendMessageImpl = baseImpl;
      sentMessages.length = 0;
      inpApiBase.value = '   ';
      await apiHandlers[0]!();
      await settle();
      assert.equal(
        inpApiBase.value,
        DEFAULT_API_BASE_URL,
        'clearing inpApiBase must restore DEFAULT_API_BASE_URL'
      );
      assert.equal(storedLocalState.apiBaseUrl, DEFAULT_API_BASE_URL);
      assert.ok(
        sentMessages.some(
          (m) =>
            m.type === 'RATE_UPDATE_SETTINGS' &&
            m.apiBaseUrl === DEFAULT_API_BASE_URL
        ),
        'clearing inpApiBase must persist DEFAULT_API_BASE_URL via RATE_UPDATE_SETTINGS'
      );
      assert.ok(
        sentMessages.some((m) => m.type === 'RATE_SIDEPANEL_FETCH_FULL'),
        'clearing inpApiBase must reload the side panel against DEFAULT_API_BASE_URL'
      );

      // (g) Pre-hydration partial storage.onChanged buffering in sidepanel.ts.
      let resolveSlowHydration!: (v: Record<string, unknown>) => void;
      localGetImpl = () =>
        new Promise<Record<string, unknown>>((resolve) => {
          resolveSlowHydration = resolve;
        });
      await import(
        new URL('./sidepanel/sidepanel.js?case=1812b', import.meta.url).href
      );
      onDomReady!();
      const latestStorageListener = storageListeners.at(-1)!;
      // Partial opt-in true before hydration finishes must NOT turn chkOptIn true until version === 2 is confirmed!
      latestStorageListener(
        { crowdContributeOptIn: { newValue: true } },
        'local'
      );
      assert.equal(
        chkOptIn.checked,
        false,
        'pre-hydration partial opt-in must stay unchecked until crowdConsentVersion === 2 is confirmed'
      );
      resolveSlowHydration({
        crowdContributeOptIn: false,
        crowdConsentVersion: 2,
        apiBaseUrl: DEFAULT_API_BASE_URL,
      });
      await settle();
      assert.equal(
        chkOptIn.checked,
        true,
        'buffered opt-in true + hydrated crowdConsentVersion === 2 must reconcile chkOptIn to true'
      );

      // (h) Whitespace/lone-surrogate-only canonicalUrl, master.slug, and m.slug fall back cleanly without trailing %20.
      merchantsJsonPayload = {
        ok: true,
        data: [
          {
            id: 'merchant-fallback-id',
            platform: 'shopee',
            name: 'Fallback Shop',
            slug: ' \uD83D \uDC00 '.slice(0, 3),
            is_official: false,
            dosafe_risk_score: 10,
            review_risk_score: 10,
            risk_score: 10,
            trust_score: 90,
            product_count: 5,
          },
        ],
      };
      sendMessageImpl = async (msg) => {
        if (msg.type === 'RATE_SIDEPANEL_FETCH_FULL') {
          return {
            ok: true,
            settings: {
              apiBaseUrl: DEFAULT_API_BASE_URL,
              crowdContributeOptIn: false,
            },
            signal: {
              platform: 'shopee',
              canonicalUrl: ' \uD83D ',
              externalItemId: '2',
              externalShopId: '1',
              title: 'Phone 16 \uD83D',
              selectedVariant: null,
              price: 25_990_000,
              originalPrice: null,
              ratingStar: null,
              ratingCount: null,
            },
            data: {
              ...matchedLookupWithAstral,
              masterProduct: {
                ...matchedLookupWithAstral.masterProduct!,
                slug: ' \uDC00 ',
              },
            },
          };
        }
        return baseImpl(msg);
      };
      latestStorageListener({ lookup_tab_latest: { newValue: 9 } }, 'session');
      await settle();
      assert.ok(
        root.innerHTML.includes('href="https://rate.vn/inspect?q=Phone%2016"'),
        'whitespace/lone-surrogate canonicalUrl and master.slug must fall back to trimmed signal.title without trailing %20'
      );
      assert.ok(
        root.innerHTML.includes('href="https://rate.vn/watchlist"'),
        'lone-surrogate-only master.slug must fall back to /watchlist without ?add=%20'
      );
      assert.ok(
        trustSlot.innerHTML.includes(
          'href="https://rate.vn/merchants/merchant-fallback-id"'
        ),
        'lone-surrogate-only m.slug must fall back to m.id'
      );

      // (i) Fail-closed v2 consent when local.get rejects or returns {}: unversioned res.settings.crowdContributeOptIn
      //     and partial storage.onChanged without crowdConsentVersion === 2 must NEVER check chkOptIn.
      localGetImpl = async () => {
        throw new Error('storage read error');
      };
      sendMessageImpl = async (msg) => {
        if (msg.type === 'RATE_SIDEPANEL_FETCH_FULL') {
          return {
            ok: true,
            settings: {
              apiBaseUrl: DEFAULT_API_BASE_URL,
              crowdContributeOptIn: true,
            },
            signal: null,
            data: null,
          };
        }
        return baseImpl(msg);
      };
      await import(
        new URL('./sidepanel/sidepanel.js?case=1812c', import.meta.url).href
      );
      onDomReady!();
      await settle();
      const listener1812c = storageListeners.at(-1)!;
      assert.equal(
        chkOptIn.checked,
        false,
        'rejected storage.local.get must fail closed even if res.settings claims crowdContributeOptIn: true'
      );
      listener1812c({ crowdContributeOptIn: { newValue: true } }, 'local');
      assert.equal(
        chkOptIn.checked,
        false,
        'partial crowdContributeOptIn without crowdConsentVersion === 2 after rejected hydration must remain unchecked'
      );

      // (j) Overlapping inpApiBase and chkOptIn saves reconcile to latest persisted value without mid-flight flicker.
      localGetImpl = async () => ({
        apiBaseUrl: DEFAULT_API_BASE_URL,
        crowdContributeOptIn: false,
        crowdConsentVersion: 0,
      });
      sendMessageImpl = baseImpl;
      storedLocalState.apiBaseUrl = DEFAULT_API_BASE_URL;
      storedLocalState.crowdContributeOptIn = false;
      storedLocalState.crowdConsentVersion = 0;
      chkHandlers.length = 0;
      apiHandlers.length = 0;
      await import(
        new URL('./sidepanel/sidepanel.js?case=1812d', import.meta.url).href
      );
      onDomReady!();
      await settle();
      const listener1812d = storageListeners.at(-1)!;

      // Overlapping inpApiBase saves: Save #1 (http://localhost:3000) succeeds while Save #2 (https://www.rate.vn) fails.
      let resolveApiSave1!: (v: unknown) => void;
      let rejectApiSave2!: (e: Error) => void;
      let apiCallIdx = 0;
      sendMessageImpl = (msg) => {
        if (msg.type === 'RATE_UPDATE_SETTINGS' && 'apiBaseUrl' in msg) {
          apiCallIdx += 1;
          if (apiCallIdx === 1) {
            return new Promise((r) => {
              resolveApiSave1 = r;
            });
          }
          return new Promise((_, rej) => {
            rejectApiSave2 = rej;
          });
        }
        return baseImpl(msg);
      };
      sentMessages.length = 0;
      inpApiBase.value = 'http://localhost:3000';
      const pApi1 = apiHandlers[0]!();
      inpApiBase.value = 'https://www.rate.vn';
      const pApi2 = apiHandlers[0]!();
      storedLocalState.apiBaseUrl = 'http://localhost:3000';
      listener1812d(
        { apiBaseUrl: { newValue: 'http://localhost:3000' } },
        'local'
      );
      assert.equal(
        inpApiBase.value,
        'https://www.rate.vn',
        'in-flight second inpApiBase edit must not flicker when first save fires onChanged'
      );
      resolveApiSave1({
        ok: true,
        settings: {
          apiBaseUrl: 'http://localhost:3000',
          crowdContributeOptIn: false,
        },
      });
      await pApi1;
      assert.equal(
        sentMessages.filter((m) => m.type === 'RATE_SIDEPANEL_FETCH_FULL')
          .length,
        0,
        'superseded first inpApiBase save must not trigger premature reload while second save is in flight'
      );
      rejectApiSave2(new Error('save 2 failed'));
      await pApi2;
      await settle();
      assert.equal(
        inpApiBase.value,
        'http://localhost:3000',
        'failed second inpApiBase save must roll back to Save #1 persisted URL, not pre-Save-#1 URL'
      );
      assert.equal(
        sentMessages.filter((m) => m.type === 'RATE_SIDEPANEL_FETCH_FULL')
          .length,
        1,
        'panel must reload once against Save #1 persisted URL after Save #2 settles'
      );

      // Overlapping chkOptIn saves: Toggle #1 (true) succeeds while Toggle #2 (false) fails -> reconciles to true without mid-flight flicker.
      let resolveChk1!: (v: unknown) => void;
      let resolveChk2!: (v: unknown) => void;
      let chkCallIdx = 0;
      sendMessageImpl = (msg) => {
        if (
          msg.type === 'RATE_UPDATE_SETTINGS' &&
          'crowdContributeOptIn' in msg
        ) {
          chkCallIdx += 1;
          if (chkCallIdx === 1) {
            return new Promise((r) => {
              resolveChk1 = r;
            });
          }
          return new Promise((r) => {
            resolveChk2 = r;
          });
        }
        return baseImpl(msg);
      };
      chkOptIn.checked = true;
      const pChk1 = chkHandlers[0]!();
      chkOptIn.checked = false;
      const pChk2 = chkHandlers[0]!();
      listener1812d(
        {
          crowdContributeOptIn: { newValue: true },
          crowdConsentVersion: { newValue: 2 },
        },
        'local'
      );
      assert.equal(
        chkOptIn.checked,
        false,
        'chkOptIn must not flicker back to true while Toggle #2 (false) is still in flight'
      );
      resolveChk1({
        ok: true,
        settings: {
          apiBaseUrl: 'http://localhost:3000',
          crowdContributeOptIn: true,
        },
      });
      await pChk1;
      resolveChk2({ ok: false, error: 'toggle 2 failed' });
      await pChk2;
      assert.equal(
        chkOptIn.checked,
        true,
        'failed Toggle #2 must reconcile chkOptIn to Toggle #1 persisted true state'
      );

      assert.equal(
        unhandled1812.length,
        0,
        'side panel settings failures must never trigger unhandledRejection'
      );

      // 3. Service worker serialization of concurrent RATE_UPDATE_SETTINGS & astral 200/500 bounds.
      {
        let swMsgHandler:
          | ((
              msg: Record<string, unknown>,
              sender: Record<string, unknown>,
              sendResponse: (res: unknown) => void
            ) => unknown)
          | undefined;
        const swLocal = new Map<string, unknown>([
          ['apiBaseUrl', 'https://rate.vn'],
          ['crowdContributeOptIn', false],
        ]);
        const swSession = new Map<string, unknown>();
        let delayCooldownClearOnce = true;
        let releaseCooldownClear!: () => void;
        let onCooldownPaused: (() => void) | undefined;

        g.chrome = {
          runtime: {
            id: 'rate-ext-1812-sw',
            getURL: (p: string) => `chrome-extension://rate-ext-1812-sw/${p}`,
            getManifest: () => ({ version: '2.1.0' }),
            onInstalled: { addListener() {} },
            onStartup: { addListener() {} },
            onMessage: {
              addListener: (fn: typeof swMsgHandler) => {
                swMsgHandler = fn;
              },
            },
          },
          sidePanel: {
            setPanelBehavior: async () => {},
            open: async () => {},
          },
          storage: {
            local: {
              get: async (keys?: string | string[]) => {
                const list = Array.isArray(keys) ? keys : keys ? [keys] : [];
                return Object.fromEntries(
                  list
                    .filter((k) => swLocal.has(k))
                    .map((k) => [k, swLocal.get(k)])
                );
              },
              set: async (obj: Record<string, unknown>) => {
                for (const [k, v] of Object.entries(obj)) swLocal.set(k, v);
              },
              remove: async (keys: string | string[]) => {
                for (const k of Array.isArray(keys) ? keys : [keys]) {
                  swLocal.delete(k);
                }
              },
            },
            session: {
              get: async (keys?: string | string[]) => {
                const list = Array.isArray(keys) ? keys : keys ? [keys] : [];
                return Object.fromEntries(
                  list
                    .filter((k) => swSession.has(k))
                    .map((k) => [k, swSession.get(k)])
                );
              },
              set: async (obj: Record<string, unknown>) => {
                if (
                  delayCooldownClearOnce &&
                  obj.lookup_rate_limited_until === 0
                ) {
                  delayCooldownClearOnce = false;
                  const gate = new Promise<void>((r) => {
                    releaseCooldownClear = r;
                  });
                  onCooldownPaused?.();
                  await gate;
                }
                for (const [k, v] of Object.entries(obj)) swSession.set(k, v);
              },
            },
          },
          action: {
            setBadgeText: async () => {},
            setBadgeBackgroundColor: async () => {},
            onClicked: { addListener() {} },
          },
          tabs: {
            query: async () => [{ id: 1, active: true }],
            create: async () => ({ id: 2 }),
          },
        };
        g.fetch = async () =>
          new Response(JSON.stringify({ ok: true, data: null }), {
            status: 200,
          });

        await import(
          new URL('./background/service-worker.js?case=1812sw', import.meta.url)
            .href
        );
        const callSw1812 = (msg: Record<string, unknown>) =>
          new Promise<Record<string, unknown>>((resolve) => {
            swMsgHandler!(
              msg,
              {
                id: 'rate-ext-1812-sw',
                tab: undefined,
                url: 'chrome-extension://rate-ext-1812-sw/sidepanel/sidepanel.html',
              },
              (r) => resolve(r as Record<string, unknown>)
            );
          });

        // Concurrent RATE_UPDATE_SETTINGS: Request 1 (localhost) pauses at lookupCooldown.clear() while Request 2 (reset to https://rate.vn) is queued behind it.
        const pausedOnClear = new Promise<void>((r) => {
          onCooldownPaused = r;
        });
        const req1 = callSw1812({
          type: 'RATE_UPDATE_SETTINGS',
          apiBaseUrl: 'http://localhost:3000',
          crowdContributeOptIn: true,
        });
        const req2 = callSw1812({
          type: 'RATE_UPDATE_SETTINGS',
          apiBaseUrl: DEFAULT_API_BASE_URL,
          crowdContributeOptIn: false,
        });
        await pausedOnClear;
        releaseCooldownClear();
        const [res1, res2] = await Promise.all([req1, req2]);
        assert.equal(res1.ok, true);
        assert.equal(res2.ok, true);
        assert.equal(
          swLocal.get('apiBaseUrl'),
          DEFAULT_API_BASE_URL,
          'serialized RATE_UPDATE_SETTINGS must preserve later reset to DEFAULT_API_BASE_URL'
        );
        assert.equal(
          swLocal.get('crowdContributeOptIn'),
          false,
          'serialized RATE_UPDATE_SETTINGS must preserve later opt-out'
        );
        assert.equal(swLocal.get('crowdConsentVersion'), null);

        // Service worker quick query (500 limit) & selectedVariant override (200 limit) preserve astral pairs cleanly.
        const quickAstralRes = await callSw1812({
          type: 'RATE_SIDEPANEL_QUICK_QUERY',
          query: `${'k'.repeat(499)}🔥 extra`,
        });
        assert.equal(quickAstralRes.ok, true);
        const quickSig = quickAstralRes.signal as { title: string };
        assert.equal(quickSig.title, `${'k'.repeat(499)}🔥`);
        assert.equal(hasLoneSurrogate(quickSig.title), false);

        const fullAstralRes = await callSw1812({
          type: 'RATE_SIDEPANEL_FETCH_FULL',
          selectedVariant: `${'s'.repeat(199)}🔥 extra`,
        });
        assert.equal(fullAstralRes.ok, true);
        const fullSig = fullAstralRes.signal as { selectedVariant: string };
        assert.equal(fullSig.selectedVariant, `${'s'.repeat(199)}🔥`);
        assert.equal(hasLoneSurrogate(fullSig.selectedVariant), false);
      }

      console.log(
        '  ✅ [Surrogate-safe URL encoding, consent v2 sync, settings rollback & Deal Radar UI/a11y (#1812)] Verified'
      );
    } finally {
      process.off('unhandledRejection', onUnhandled1812);
      for (const [key, desc] of savedGlobals) {
        if (desc) Object.defineProperty(g, key, desc);
        else delete g[key];
      }
    }
  }

  // --- DOS/Rate#1839: Locale VND grouping & decimal formatting across pill and sidepanel ---
  {
    const {
      buildCrowdIngestPayload,
      buildExtensionObservationV1,
      buildLookupParams,
      buildProductSignalSignature,
      formatSafeExtensionVnd,
      formatSafeNumber,
    } = await import('./security-guards.js');
    const {
      buildSvgSparkline,
      ratingStarText,
      renderOffersCardHtml,
      renderReviewCardHtml,
      renderVariantPickerHtml,
    } = await import('./sidepanel/panel-view.js');
    const { verdictTexts } = await import('./verdict-display.js');
    const { formatCatalogueEntry } = await import('./i18n.js');
    const { formatPriceVnd } =
      await import('../../web/src/lib/locale-format.js');

    const NBSP = '\u00A0';
    const catalogues = readLocaleCatalogues();

    // 1. Direct helper checks across omitted, vi, en, and unknown locales + parity with locale-format.ts.
    for (const loc of [
      undefined,
      'vi',
      'vi-VN',
      'en',
      'en-US',
      'cs',
      'de',
    ] as const) {
      // en groups with commas like the site (DOS/Rate#2441), vi and unknown locales keep dots.
      assert.equal(
        formatSafeExtensionVnd(15_990_000, 'N/A', loc),
        loc === 'en' || loc === 'en-US' ? '15,990,000 ₫' : '15.990.000 ₫'
      );
      assert.equal(
        formatSafeExtensionVnd(15_990_000, 'N/A', loc),
        formatPriceVnd(
          15_990_000,
          loc === 'en' || loc === 'en-US' ? 'en' : 'vi'
        )
      );
      assert.equal(
        formatSafeNumber(4.5, { min: 0, max: 5, decimals: 1 }, loc),
        loc?.startsWith('vi') ? '4,5' : '4.5'
      );
      assert.equal(
        formatSafeNumber(8.8, { min: 0, max: 10, decimals: 1 }, loc),
        loc?.startsWith('vi') ? '8,8' : '8.8'
      );
      assert.equal(formatSafeNumber(1250, { min: 0 }, loc), '1250');
    }

    // Invalid inputs still return fallback across locales.
    for (const badVnd of [
      0,
      0.2,
      -5000,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      2_000_000_000,
    ]) {
      assert.equal(formatSafeExtensionVnd(badVnd, 'N/A', 'en'), 'N/A');
      assert.equal(formatSafeExtensionVnd(badVnd, 'N/A', 'vi'), 'N/A');
    }
    assert.equal(
      formatSafeNumber('<script>', { decimals: 1, fallback: 0 }, 'vi'),
      '0,0'
    );

    // 2. Machine-readable outputs, SVG coordinates, data-* attributes, and URLs remain locale-invariant.
    const rawSignal1839 = {
      platform: 'shopee' as const,
      canonicalUrl: 'https://shopee.vn/item-i.88.99',
      externalItemId: '99',
      externalShopId: '88',
      title: 'Phone 4.5G 256GB',
      selectedVariant: '256GB - 4.5G',
      price: 15_990_000,
      originalPrice: 18_990_000,
      ratingStar: 4.5,
      ratingCount: 1250,
      skuId: 'sku-4.5',
      stockState: 'in_stock' as const,
      stockQty: 12,
      extractorSource: 'dom' as const,
    };

    const g = globalThis as Record<string, unknown>;
    const savedGlobals1839 = (
      [
        'chrome',
        'window',
        'document',
        'fetch',
        'MutationObserver',
        'requestAnimationFrame',
        'setTimeout',
        'clearTimeout',
      ] as const
    ).map((k) => [k, Object.getOwnPropertyDescriptor(g, k)] as const);

    const makeI18n = (locale: 'vi' | 'en') => ({
      getMessage: (key: string, subs?: string | string[]) => {
        const entry = catalogues[locale][key];
        if (!entry) return '';
        const list = Array.isArray(subs)
          ? subs
          : subs !== undefined
            ? [subs]
            : [];
        return formatCatalogueEntry(entry, list);
      },
    });

    try {
      g.chrome = { i18n: makeI18n('en') };

      const lookupParamsEn = buildLookupParams(rawSignal1839, 'full');
      assert.equal(lookupParamsEn.get('price'), '15990000');
      assert.equal(lookupParamsEn.get('originalPrice'), '18990000');
      assert.equal(lookupParamsEn.get('selectedVariant'), '256GB - 4.5G');
      const obsEn = buildExtensionObservationV1(
        rawSignal1839,
        new Date('2026-11-22T00:00:00.000Z'),
        '2.0.0'
      );
      assert.equal(obsEn?.price_vnd, 15_990_000);
      assert.equal(obsEn?.variant_label, '256GB - 4.5G');
      const crowdEn = buildCrowdIngestPayload(rawSignal1839);
      assert.equal(crowdEn.price, 15_990_000);
      assert.equal(crowdEn.ratingStar, 4.5);
      assert.ok(
        buildProductSignalSignature(rawSignal1839).includes('15990000')
      );
      const sparkEn = buildSvgSparkline([
        { date: '2026-11-01', price: 15_990_000 },
        { date: '2026-11-02', price: 16_990_000 },
      ]);
      assert.ok(!sparkEn.includes(NBSP) && sparkEn.includes('points="'));

      // 3. Pure UI builders (panel-view.ts & verdict-display.ts) across vi and en.
      const variantLookup = {
        matchStatus: 'exact_listing' as const,
        detectedStorageGb: 256,
        selectedVariant: '256GB - 4.5G',
        variantCandidates: [
          {
            slug: 'phone-256',
            label: '256GB - 4.5G',
            storageGb: 256,
            minPrice: 15_990_000,
          },
          {
            slug: 'phone-512',
            label: '512GB - 4.5G',
            storageGb: 512,
            minPrice: 18_990_000,
          },
        ],
      };
      const offers1839: ExtensionOfferItem[] = [
        {
          id: 'off-cs-1',
          platform: 'shopee',
          title: 'Phone 256GB',
          price_current: 15_990_000,
          price_original: 18_990_000,
          rating_star: 4.5,
          rating_count: 120,
          historical_sold: 300,
          url: 'https://shopee.vn/item-i.88.99',
          merchant: {
            id: 'm-cs-1',
            name: 'Official Flagship',
            is_official: true,
            risk_score: 12,
            dosafe_risk_score: 4,
            review_risk_score: 12,
          },
        },
      ];
      const reviewSummary1839 = {
        total_analyzed: 1250,
        authentic_pct: 92,
        suspicious_pct: 5,
        fake_pct: 3,
        pros: [],
        cons: [],
        ai_summary: null,
      };
      const verdictInput1839 = {
        badgeLabel: 'Fallback',
        explanation: 'Fallback',
        messageKey: 'above_market',
        messageParams: {
          effectivePrice: 15_990_000,
          marketMedianPrice: 14_500_000,
          vsMarketMedianPct: 10.3,
        },
      };

      const { setUiLocale: resetUiLocaleBefore1839 } = await import('./i18n.js');
      resetUiLocaleBefore1839(null);
      for (const loc of ['vi', 'en'] as const) {
        g.chrome = { i18n: makeI18n(loc) };
        const varHtml = renderVariantPickerHtml(variantLookup);
        assert.ok(varHtml.includes('data-variant="256GB - 4.5G"'));
        const vnd1839 = loc === 'vi' ? '15.990.000 ₫' : '15,990,000 ₫';
        assert.ok(varHtml.includes(`(${vnd1839})`));
        const star1839 = loc === 'vi' ? '4,5' : '4.5';
        assert.equal(ratingStarText(4.5), `★ ${star1839}`);
        const offHtml = renderOffersCardHtml(offers1839);
        assert.ok(offHtml.includes(vnd1839));
        assert.ok(offHtml.includes('data-offer-rating="true"'));
        assert.ok(offHtml.includes('data-offer-stars="4.5"'));
        assert.ok(offHtml.includes('data-offer-stars-fill="true"'));
        assert.ok(offHtml.includes(`data-offer-stars-value="true"`));
        assert.ok(offHtml.includes(`>${star1839}</span>`));
        assert.equal(offHtml.includes(`★ ${star1839}`), false);
        assert.ok(offHtml.includes('href="https://shopee.vn/item-i.88.99"'));
        const revHtml = renderReviewCardHtml(reviewSummary1839, {
          rating_score_5: 4.5,
        });
        assert.ok(revHtml.includes('data-buyer-stars="4.5"'));
        assert.ok(revHtml.includes(`>${star1839}</span>`));
        assert.ok(revHtml.includes('1250'));
        const vTexts = verdictTexts(verdictInput1839);
        assert.ok(vTexts.explanation.includes(vnd1839));
        assert.ok(vTexts.label.includes(loc === 'vi' ? '10,3%' : '10.3%'));
      }

      g.chrome = { i18n: makeI18n('en') };
      assert.equal(
        renderReviewCardHtml(
          { ...reviewSummary1839, ai_summary: 'Pin tốt' },
          { rating_score_5: 4.5 },
          'vi'
        ).includes('Pin tốt'),
        false,
        'Vietnamese ai_summary must stay hidden when catalogue langCode is en even if explicit locale is vi'
      );
      g.chrome = { i18n: makeI18n('vi') };
      assert.equal(
        renderReviewCardHtml(
          { ...reviewSummary1839, ai_summary: 'Pin tốt' },
          { rating_score_5: 4.5 },
          'vi-VN'
        ).includes('Pin tốt'),
        true,
        'normalized vi-VN locale under vi catalogue must keep ai_summary'
      );

      // 4. Content-script Shadow DOM Trust Pill rendered UI across vi and en.
      {
        let pillHost1839: { shadowRoot?: { innerHTML: string } } | null = null;
        let shadowHtml1839 = '';
        let mutCb1839: (() => void) | undefined;
        let h1Title1839 = 'iPhone 16 Pro 256GB';
        let activeLocale1839: 'vi' | 'en' = 'vi';
        const rafs1839: Array<() => unknown> = [];
        const timers1839: Array<() => unknown> = [];
        const sentPayloads1839: Array<Record<string, unknown>> = [];
        const flushPill1839 = async () => {
          for (let i = 0; i < 6; i++) {
            while (rafs1839.length) await rafs1839.shift()!();
            await Promise.resolve();
          }
        };

        g.window = {
          location: { href: 'https://shopee.vn/iphone-i.1839.2026' },
        };
        g.document = {
          body: {
            appendChild: (el: { shadowRoot?: { innerHTML: string } }) => {
              pillHost1839 = el;
            },
          },
          getElementById: (id: string) =>
            id === 'rate-vn-trust-pill-host' ? pillHost1839 : null,
          createElement: () => {
            const shadow = {
              get innerHTML() {
                return shadowHtml1839;
              },
              set innerHTML(v: string) {
                shadowHtml1839 = v;
              },
              getElementById: () => ({ addEventListener() {} }),
            };
            const el = {
              id: '',
              shadowRoot: null as typeof shadow | null,
              attachShadow() {
                el.shadowRoot = shadow;
                return shadow;
              },
              remove() {
                pillHost1839 = null;
              },
            };
            return el;
          },
          querySelectorAll: () => [],
          querySelector: (s: string) =>
            s === 'h1'
              ? { textContent: h1Title1839 }
              : s === '.pqTWkA'
                ? { textContent: '15.990.000₫' }
                : null,
        };
        g.MutationObserver = class {
          constructor(cb: () => void) {
            mutCb1839 = cb;
          }
          observe() {}
        };
        g.requestAnimationFrame = (cb: () => unknown) => {
          rafs1839.push(cb);
          return rafs1839.length;
        };
        g.setTimeout = ((cb: () => unknown) => {
          timers1839.push(cb);
          return timers1839.length;
        }) as unknown;
        g.clearTimeout = () => {};
        g.chrome = {
          i18n: {
            getMessage: (key: string, subs?: string | string[]) =>
              makeI18n(activeLocale1839).getMessage(key, subs),
          },
          runtime: {
            sendMessage: async (msg: Record<string, unknown>) => {
              sentPayloads1839.push(msg);
              return {
                ok: true,
                data: {
                  matchStatus: 'exact_listing',
                  isAccessoryOrPart: false,
                  priceAssessment: {
                    verdict: 'genuine_deal',
                    badgeLabel: 'Giá tốt',
                    explanation: 'Giá tốt',
                    messageKey: 'genuine_deal',
                    messageParams: {
                      effectivePrice: 15_990_000,
                      marketMedianPrice: 17_490_000,
                    },
                    cheaperOfferCount: 3,
                    maxSavingsAmount: 1_500_000,
                    marketMinPrice: 14_490_000,
                  },
                  masterProduct: { rating_score_5: 4.5 },
                  reviewSummary: {
                    total_analyzed: 80,
                    authentic_pct: 91,
                    suspicious_pct: 5,
                    fake_pct: 4,
                    pros: [],
                    cons: [],
                    ai_summary: null,
                  },
                  radarSignal: {
                    verdict: 'genuine_deal',
                    savingsPct: 9,
                    fakeMarkupPct: 0,
                    spreadPct: 12,
                    genuineDeal: { verdict: 'genuine_all_time_low' },
                  },
                },
              };
            },
          },
        };

        await import(
          new URL('./content/content-script.js?case=1839pill', import.meta.url)
            .href
        );
        await flushPill1839();
        assert.ok(shadowHtml1839.includes('4,5 (91% thật)'));
        assert.ok(shadowHtml1839.includes('(-1.500.000 ₫)'));

        activeLocale1839 = 'en';
        const { saveUiLocale: saveUiLocale1839 } = await import('./i18n.js');
        await saveUiLocale1839('en');
        h1Title1839 = 'iPhone 16 Pro 512GB';
        mutCb1839!();
        while (timers1839.length) timers1839.shift()!();
        await flushPill1839();
        assert.ok(shadowHtml1839.includes('4.5 (91% genuine)'));
        assert.ok(shadowHtml1839.includes('(-1,500,000 ₫)'));
        const enSentSignal = (
          sentPayloads1839.at(-1) as { signal?: { price?: number } }
        )?.signal;
        assert.equal(enSentSignal?.price, 15_990_000);
      }

      // 5. Side panel (sidepanel.ts) full rendered UI across vi and en.
      {
        let activePanelLocale: 'vi' | 'en' = 'vi';
        const root1839 = {
          innerHTML: '',
          querySelectorAll: () => [],
          querySelector: () => null,
        };
        const radarSlot1839 = { innerHTML: '' };
        const trustSlot1839 = { innerHTML: '' };
        const storageListeners1839: Array<
          (changes: Record<string, unknown>, area: string) => void
        > = [];
        let onDomReady1839: (() => void) | undefined;
        const settle1839 = async () => {
          for (let i = 0; i < 8; i++) await Promise.resolve();
        };

        const fullLookup1839: ExtensionLookupData = {
          matchStatus: 'exact_listing',
          platform: 'shopee',
          canonicalUrl: 'https://shopee.vn/iphone-i.1839.99',
          detectedStorageGb: 256,
          selectedVariant: '256GB - 4.5G',
          isAccessoryOrPart: false,
          accessoryReason: null,
          variantCandidates: variantLookup.variantCandidates,
          masterProduct: {
            id: 'mp-1839',
            slug: 'iphone-16-pro-256gb',
            name: 'iPhone 16 Pro 256GB',
            brand: 'Apple',
            model: 'iPhone 16 Pro',
            storage_gb: 256,
            ram_gb: 8,
            min_price: 15_990_000,
            max_price: 18_990_000,
            merchant_count: 4,
            rating_score_5: 4.5,
            average_rating: 4.5,
            user_rating_weighted: 4.5,
            expert_rating: 8.8,
            authentic_review_count: 1150,
            total_reviews: 1250,
          },
          matchedOffer: offers1839[0]!,
          topCheaperOffers: offers1839,
          allOffers: offers1839,
          merchantProfile: {
            id: 'm-cs-1',
            name: 'Official Flagship',
            is_official: true,
            trust_score: 92,
            risk_score: 8,
            dosafe_risk_score: 4,
            review_risk_score: 8,
          },
          reviewSummary: reviewSummary1839,
          priceHistory: {
            lowestEverPrice: 14_990_000,
            highestEverPrice: 19_990_000,
            points: [
              { date: '2026-11-01', price: 16_990_000 },
              { date: '2026-11-15', price: 15_990_000 },
            ],
          },
          categorySlug: 'smartphones',
          compareUrl: '/compare?category=smartphones',
          productDetailUrl: '/smartphones/iphone-16-pro-256gb',
          versusUrl: '/compare?category=smartphones&ids=a,b',
          leaderboardStandings: [
            {
              criterion: 'combined',
              rank: 2,
              totalInCategory: 45,
              score5: 4.4,
              score10: 8.8,
              categorySlug: 'smartphones',
            },
            {
              criterion: 'camera',
              rank: 3,
              totalInCategory: 45,
              score5: 4.3,
              score10: 8.6,
              categorySlug: 'smartphones',
            },
          ],
          radarSignal: {
            verdict: 'genuine_deal',
            savingsPct: 8,
            fakeMarkupPct: 0,
            spreadPct: 12,
            genuineDeal: { verdict: 'genuine_all_time_low' },
          },
          priceAssessment: {
            verdict: 'genuine_deal',
            badgeLabel: 'Giá tốt',
            explanation: 'Giá tốt',
            messageKey: 'genuine_deal',
            messageParams: {
              effectivePrice: 15_990_000,
              marketMedianPrice: 17_490_000,
            },
            observedPrice: 15_990_000,
            observedOriginalPrice: 18_990_000,
            claimedDiscountPct: 16,
            vsMarketMedianPct: -8.6,
            marketMinPrice: 15_990_000,
            marketMedianPrice: 17_490_000,
            marketMaxPrice: 18_990_000,
            historicalMinPrice: 14_990_000,
            historicalMaxPrice: 19_990_000,
            cheaperOfferCount: 0,
            maxSavingsAmount: 0,
          },
        };

        g.fetch = async (url: unknown) => {
          const u = String(url);
          if (u.includes('/api/v1/rate/deals')) {
            return {
              ok: true,
              json: async () => ({
                ok: true,
                data: {
                  genuineDeals: [
                    {
                      id: 'd-cs',
                      verdict: 'genuine_deal',
                      verdictBadgeVi: 'Giá tốt',
                      productSlug: 'ipad-air',
                      productName: 'iPad Air',
                      categorySlug: 'tablets',
                      productHref: '/tablets/ipad-air',
                      platform: 'shopee',
                      merchantName: 'Apple Store',
                      offerUrl: 'https://shopee.vn/ipad-i.1.2',
                      priceCurrent: 13_990_000,
                      priceOriginal: 15_990_000,
                      savingsVsMedianVnd: 1_500_000,
                      savingsVsMedianPct: 10,
                      fakeMarkupPct: 0,
                      explanationVi: 'Tốt',
                    },
                  ],
                  priceSpreadLeaders: [
                    {
                      id: 'sp-cs',
                      productSlug: 'iphone-16',
                      productName: 'iPhone 16',
                      productHref: '/smartphones/iphone-16',
                      minPrice: 15_990_000,
                      maxPrice: 18_490_000,
                      spreadVnd: 2_500_000,
                      spreadPct: 16,
                      cheapestPlatform: 'shopee',
                      cheapestOfferUrl: 'https://shopee.vn/p-i.1.2',
                      priciestPlatform: 'tiki',
                    },
                  ],
                  fakeSaleTraps: [
                    {
                      id: 'tr-cs',
                      verdict: 'fake_sale_trap',
                      verdictBadgeVi: 'Bẫy',
                      productSlug: 's25',
                      productName: 'Galaxy S25',
                      categorySlug: 'smartphones',
                      productHref: '/smartphones/s25',
                      platform: 'lazada',
                      merchantName: 'Trap Shop',
                      offerUrl: 'https://lazada.vn/s25',
                      priceCurrent: 19_990_000,
                      priceOriginal: 29_990_000,
                      savingsVsMedianVnd: 0,
                      savingsVsMedianPct: 0,
                      fakeMarkupPct: 50,
                      explanationVi: 'Ảo',
                    },
                  ],
                },
              }),
            };
          }
          if (u.includes('/api/v1/rate/merchants')) {
            return {
              ok: true,
              json: async () => ({
                ok: true,
                data: [
                  {
                    id: 'm-dir-1',
                    platform: 'shopee',
                    name: 'Mega Official',
                    slug: 'mega-official',
                    is_official: true,
                    dosafe_risk_score: 3,
                    review_risk_score: 7,
                    risk_score: 7,
                    trust_score: 93,
                    product_count: 1250,
                  },
                ],
              }),
            };
          }
          return { ok: false };
        };

        g.chrome = {
          i18n: {
            getMessage: (key: string, subs?: string | string[]) =>
              makeI18n(activePanelLocale).getMessage(key, subs),
          },
          runtime: {
            sendMessage: async (msg: Record<string, unknown>) => {
              if (msg.type === 'RATE_SIDEPANEL_FETCH_FULL') {
                return {
                  ok: true,
                  settings: {
                    apiBaseUrl: DEFAULT_API_BASE_URL,
                    crowdContributeOptIn: false,
                  },
                  signal: rawSignal1839,
                  data: fullLookup1839,
                };
              }
              return { ok: false };
            },
          },
          storage: {
            local: {
              get: async () => ({
                apiBaseUrl: DEFAULT_API_BASE_URL,
                crowdContributeOptIn: false,
                crowdConsentVersion: 0,
              }),
            },
            onChanged: {
              addListener: (
                fn: (c: Record<string, unknown>, a: string) => void
              ) => storageListeners1839.push(fn),
            },
          },
        };
        g.document = {
          documentElement: { lang: '' },
          title: '',
          querySelectorAll: () => [],
          getElementById: (id: string) => {
            if (id === 'panel-root') return root1839;
            if (id === 'deal-radar-slot') return radarSlot1839;
            if (id === 'merchant-trust-slot') return trustSlot1839;
            return null;
          },
          addEventListener: (ev: string, cb: () => void) => {
            if (ev === 'DOMContentLoaded') onDomReady1839 = cb;
          },
        };

        await import(
          new URL('./sidepanel/sidepanel.js?case=1839panel', import.meta.url)
            .href
        );
        onDomReady1839!();
        await settle1839();

        // Switch across vi and en: dot-grouped VND in vi, comma-grouped in en,
        // scores take the locale's decimal sign (comma in vi, dot in en; DOS/Rate#2425).
        const { setUiLocale: setUiLocale1839Panel } = await import('./i18n.js');
        for (const loc of ['vi', 'en'] as const) {
          const dec = (n: string) => (loc === 'vi' ? n.replace('.', ',') : n);
          activePanelLocale = loc;
          setUiLocale1839Panel(loc);
          storageListeners1839.at(-1)!(
            { lookup_tab_latest: { newValue: loc } },
            'session'
          );
          await settle1839();
          const grouped1839 = (dotted: string) =>
            loc === 'vi' ? dotted : dotted.replace(/\./g, ',');
          assert.ok(root1839.innerHTML.includes(grouped1839('15.990.000 ₫')));
          assert.ok(root1839.innerHTML.includes(`★ ${dec('4.4')} / 5`));
          assert.ok(root1839.innerHTML.includes(`(★ ${dec('4.3')})`));
          assert.equal(root1839.innerHTML.includes('/ 10'), false);
          assert.ok(root1839.innerHTML.includes('data-buyer-stars="4.5"'));
          assert.ok(root1839.innerHTML.includes(`>${dec('4.5')}</span>`));
          assert.ok(
            radarSlot1839.innerHTML.includes(grouped1839('13.990.000 ₫'))
          );
          assert.ok(trustSlot1839.innerHTML.includes('1250'));
        }
      }

      console.log(
        '  ✅ [Locale VND grouping & decimal formatting across pill and sidepanel (#1839)] Verified'
      );
    } finally {
      const { setUiLocale: resetUiLocale1839 } = await import('./i18n.js');
      resetUiLocale1839(null);
      for (const [key, desc] of savedGlobals1839) {
        if (desc) Object.defineProperty(g, key, desc);
        else delete g[key];
      }
    }
  }
  // --- DOS/Rate#1850: 12 Wave 1-3 retail platforms across detector, lookup & SQL boundary ---
  {
    const { cleanExtractedProductTitle, extractProductSignalFromDom } =
      await import('./extractors/ecommerce-detector.js');
    const { buildCandidateExternalItemIds } =
      await import('../../web/src/server/rate/extension.js');

    // 1. Positive PDP detection & ID extraction across all 12 Wave 1-3 platforms
    for (const [url, expectedPlatform, expectedId] of [
      [
        'https://www.dienmayxanh.com/dtdd/iphone-16-pro-max',
        'dienmayxanh',
        'iphone-16-pro-max',
      ],
      [
        'https://www.topzone.vn/iphone/iphone-16-pro-max',
        'topzone',
        'iphone-16-pro-max',
      ],
      [
        'https://gearvn.com/products/laptop-gaming-asus-rog-strix',
        'gearvn',
        'laptop-gaming-asus-rog-strix',
      ],
      [
        'https://gearvn.com/collections/laptop-gaming/products/asus-tuf-a15',
        'gearvn',
        'asus-tuf-a15',
      ],
      [
        'https://www.nguyenkim.com/dien-thoai-iphone-16-pro-max.html',
        'nguyenkim',
        'dien-thoai-iphone-16-pro-max',
      ],
      [
        'https://shopdunk.com/iphone-16-pro-max',
        'shopdunk',
        'iphone-16-pro-max',
      ],
      [
        'https://hacom.vn/laptop-apple-macbook-air-m3',
        'hacom',
        'laptop-apple-macbook-air-m3',
      ],
      [
        'https://clickbuy.com.vn/apple-iphone-16-pro-max.html',
        'clickbuy',
        'apple-iphone-16-pro-max',
      ],
      [
        'https://viettelstore.vn/dien-thoai/iphone-16-pro-max-pid341099.html',
        'viettelstore',
        'iphone-16-pro-max-pid341099',
      ],
      [
        'https://pico.vn/39871-dien-thoai-apple-iphone-16-pro-max',
        'pico',
        '39871-dien-thoai-apple-iphone-16-pro-max',
      ],
      [
        'https://mediamart.vn/smartphones/apple-iphone-16-pro-max',
        'mediamart',
        'apple-iphone-16-pro-max',
      ],
      [
        'https://memoryzone.com.vn/products/macbook-pro-14-m4',
        'memoryzone',
        'macbook-pro-14-m4',
      ],
      [
        'https://memoryzone.com.vn/ssd-samsung-990-pro-1tb',
        'memoryzone',
        'ssd-samsung-990-pro-1tb',
      ],
      [
        'https://www.anphatpc.com.vn/laptop-apple-macbook-air-m3_id49201.html',
        'anphatpc',
        'laptop-apple-macbook-air-m3_id49201',
      ],
    ] as const) {
      assert.equal(detectEcommercePlatform(url), expectedPlatform, url);
      assert.deepEqual(
        extractIdsFromUrl(expectedPlatform, url),
        { externalItemId: expectedId, externalShopId: null },
        url
      );
    }

    // 2. Non-product category, brand, auth, policy, static-asset, and desk-phone rejections
    for (const [platform, badUrl] of [
      ['dienmayxanh', 'https://www.dienmayxanh.com/dtdd'],
      ['topzone', 'https://www.topzone.vn/iphone'],
      ['gearvn', 'https://gearvn.com/collections/laptop-gaming'],
      ['gearvn', 'https://gearvn.com/pages/chinh-sach-bao-hanh'],
      ['nguyenkim', 'https://www.nguyenkim.com/dien-thoai-di-dong.c'],
      ['nguyenkim', 'https://www.nguyenkim.com/apple.b'],
      ['shopdunk', 'https://shopdunk.com/iphone'],
      ['shopdunk', 'https://shopdunk.com/iphone-16-series'],
      ['hacom', 'https://hacom.vn/buildpc'],
      ['hacom', 'https://hacom.vn/chinh-sach-bao-hanh'],
      ['clickbuy', 'https://clickbuy.com.vn/sua-chua'],
      ['viettelstore', 'https://viettelstore.vn/dien-thoai'],
      ['viettelstore', 'https://viettelstore.vn/tin-tuc/iphone-16-ra-mat'],
      ['pico', 'https://pico.vn/dien-thoai.c'],
      ['mediamart', 'https://mediamart.vn/smartphones'],
      ['memoryzone', 'https://memoryzone.com.vn/collections/ssd'],
      [
        'anphatpc',
        'https://www.anphatpc.com.vn/may-tinh-xach-tay-laptop_dm1013.html',
      ],
      [
        'anphatpc',
        'https://www.anphatpc.com.vn/dien-thoai-ban-panasonic-kx-ts500_id1234.html',
      ],
      [
        'anphatpc',
        'https://www.anphatpc.com.vn/iphone-16-pro-max_id49201.html',
      ],
      [
        'anphatpc',
        'https://www.anphatpc.com.vn/dien-thoai-apple-iphone-16-pro-max_id49201.html',
      ],
      ['anphatpc', 'https://www.anphatpc.com.vn/laptop-asus-without-html-ext'],
    ] as const) {
      assert.equal(
        extractIdsFromUrl(platform, badUrl).externalItemId,
        null,
        `must reject non-product URL ${badUrl}`
      );
    }

    // 3. Title suffix cleaning across Wave 1-3 chains
    for (const [rawTitle, expectedClean] of [
      ['Laptop ASUS ROG Strix G16 | GearVN.com', 'Laptop ASUS ROG Strix G16'],
      ['iPhone 16 Pro Max 256GB - Nguyễn Kim', 'iPhone 16 Pro Max 256GB'],
      ['iPhone 16 Pro Max 256GB | ShopDunk.com', 'iPhone 16 Pro Max 256GB'],
      ['MacBook Air M3 13 inch | HACOM', 'MacBook Air M3 13 inch'],
      [
        'Samsung Galaxy S25 Ultra - Clickbuy.com.vn',
        'Samsung Galaxy S25 Ultra',
      ],
      ['iPhone 16 Pro 128GB | Viettel Store', 'iPhone 16 Pro 128GB'],
      ['iPhone 16 Pro Max - Siêu thị điện máy Pico', 'iPhone 16 Pro Max'],
      ['iPhone 16 Pro Max 256GB | MediaMart', 'iPhone 16 Pro Max 256GB'],
      ['MacBook Pro 14 M4 - MemoryZone', 'MacBook Pro 14 M4'],
      ['Laptop MacBook Air M3 | An Phát Computer', 'Laptop MacBook Air M3'],
    ] as const) {
      assert.equal(
        cleanExtractedProductTitle(rawTitle),
        expectedClean,
        rawTitle
      );
    }

    // 4. DOM extraction with MediaMart .product-price-regular strikethrough original price
    const mediamartDoc = {
      title: 'Apple iPhone 16 Pro Max 256GB | MediaMart',
      querySelectorAll: (sel: string) =>
        sel === 'script[type="application/ld+json"]'
          ? [
              {
                textContent: JSON.stringify({
                  '@type': 'Product',
                  name: 'Apple iPhone 16 Pro Max 256GB | MediaMart',
                  offers: {
                    '@type': 'Offer',
                    price: '29990000',
                    availability: 'https://schema.org/InStock',
                  },
                }),
              },
            ]
          : [],
      querySelector: (sel: string) =>
        sel.startsWith('.product-price-regular')
          ? { textContent: '34.990.000₫' }
          : null,
    } as unknown as Document;
    const mediamartSignal = extractProductSignalFromDom(
      mediamartDoc,
      'https://mediamart.vn/smartphones/apple-iphone-16-pro-max?utm_source=zalo'
    );
    assert.ok(mediamartSignal);
    assert.equal(mediamartSignal.platform, 'mediamart');
    assert.equal(
      mediamartSignal.canonicalUrl,
      'https://mediamart.vn/smartphones/apple-iphone-16-pro-max'
    );
    assert.equal(mediamartSignal.externalItemId, 'apple-iphone-16-pro-max');
    assert.equal(mediamartSignal.price, 29_990_000);
    assert.equal(mediamartSignal.originalPrice, 34_990_000);

    // 5. Server lookup candidate item ID prefixes across all 12 Wave 1-3 platforms
    const dmxIds = buildCandidateExternalItemIds({
      platform: 'dienmayxanh',
      externalId: 'iphone-16-pro-max',
    });
    assert.ok(
      dmxIds.includes('dmx-iphone-16-pro-max') &&
        dmxIds.includes('tgdd-iphone-16-pro-max')
    );
    const tzIds = buildCandidateExternalItemIds({
      platform: 'topzone',
      externalId: 'iphone-16-pro-max',
    });
    assert.ok(
      tzIds.includes('tz-iphone-16-pro-max') &&
        tzIds.includes('tgdd-iphone-16-pro-max')
    );
    assert.ok(
      buildCandidateExternalItemIds({
        platform: 'anphatpc',
        externalId: 'laptop_id49201',
      }).includes('ap-laptop_5fid49201')
    );
    assert.ok(
      buildCandidateExternalItemIds({
        platform: 'nguyenkim',
        externalId: 'iphone_16',
      }).includes('nk-iphone_5f16')
    );

    // 6. Service-worker sender validation & M2 crowd observation across all 12 Wave 1-3 platforms (#1762)
    const g1850 = globalThis as Record<string, unknown>;
    const savedChrome1850 = Object.getOwnPropertyDescriptor(g1850, 'chrome');
    const savedFetch1850 = Object.getOwnPropertyDescriptor(g1850, 'fetch');
    try {
      const local1850 = new Map<string, unknown>([
        ['apiBaseUrl', 'https://rate.vn'],
        ['crowdContributeOptIn', true],
        ['crowdConsentVersion', 2],
      ]);
      const session1850 = new Map<string, unknown>();
      const swFetchCalls1850: string[] = [];
      const swObservationPayloads1850: Array<{
        submitterId: string;
        observation: Record<string, unknown>;
      }> = [];
      let swHandler1850:
        | ((
            msg: Record<string, unknown>,
            sender: Record<string, unknown>,
            sendResponse: (res: unknown) => void
          ) => boolean | void)
        | null = null;

      Object.defineProperty(g1850, 'chrome', {
        configurable: true,
        writable: true,
        value: {
          runtime: {
            id: 'rate-ext-1850',
            getManifest: () => ({ version: '2.0.0' }),
            getURL: (p: string) => `chrome-extension://rate-ext-1850/${p}`,
            onInstalled: { addListener: () => {} },
            onStartup: { addListener: () => {} },
            onMessage: {
              addListener: (cb: typeof swHandler1850) => {
                swHandler1850 = cb;
              },
            },
          },
          storage: {
            local: {
              get: async (keys?: string | string[]) => {
                const list = Array.isArray(keys)
                  ? keys
                  : typeof keys === 'string'
                    ? [keys]
                    : [...local1850.keys()];
                return Object.fromEntries(
                  list
                    .filter((k) => local1850.has(k))
                    .map((k) => [k, local1850.get(k)])
                );
              },
              set: async (items: Record<string, unknown>) => {
                for (const [k, v] of Object.entries(items)) local1850.set(k, v);
              },
              remove: async (keys: string | string[]) => {
                for (const k of Array.isArray(keys) ? keys : [keys]) {
                  local1850.delete(k);
                }
              },
            },
            session: {
              get: async (keys?: string | string[]) => {
                const list = Array.isArray(keys)
                  ? keys
                  : typeof keys === 'string'
                    ? [keys]
                    : [...session1850.keys()];
                return Object.fromEntries(
                  list
                    .filter((k) => session1850.has(k))
                    .map((k) => [k, session1850.get(k)])
                );
              },
              set: async (items: Record<string, unknown>) => {
                for (const [k, v] of Object.entries(items))
                  session1850.set(k, v);
              },
              remove: async (keys: string | string[]) => {
                for (const k of Array.isArray(keys) ? keys : [keys]) {
                  session1850.delete(k);
                }
              },
            },
          },
          sidePanel: {
            setPanelBehavior: async () => {},
            open: async () => {},
          },
          action: {
            setBadgeText: async () => {},
            setBadgeBackgroundColor: async () => {},
          },
          tabs: {
            query: async () => [{ id: 88, active: true }],
            create: async () => ({ id: 89 }),
          },
        },
      });
      Object.defineProperty(g1850, 'fetch', {
        configurable: true,
        writable: true,
        value: async (input: string | URL, init?: RequestInit) => {
          const href = String(input);
          swFetchCalls1850.push(href);
          if (href.includes('/api/v1/rate/extension/submitter')) {
            return new Response(
              JSON.stringify({
                ok: true,
                submitterId: '11111111-1111-4111-8111-111111111111',
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            );
          }
          if (href.includes('/api/v1/rate/extension/observation')) {
            if (typeof init?.body === 'string') {
              swObservationPayloads1850.push(
                JSON.parse(init.body) as {
                  submitterId: string;
                  observation: Record<string, unknown>;
                }
              );
            }
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                matchStatus: 'exact_listing',
                platform: 'gearvn',
                canonicalUrl: 'https://gearvn.com/products/asus-rog-strix',
                detectedStorageGb: 512,
                isAccessoryOrPart: false,
                accessoryReason: null,
                variantCandidates: [],
                priceAssessment: {
                  verdict: 'genuine_deal',
                  badgeLabel: 'Giá Tốt Thực Sự',
                  explanation: 'Giá tốt',
                  observedPrice: 28_990_000,
                  observedOriginalPrice: 32_990_000,
                  claimedDiscountPct: 12,
                  vsMarketMedianPct: -6,
                  marketMinPrice: 28_990_000,
                  marketMedianPrice: 30_990_000,
                  marketMaxPrice: 32_990_000,
                  historicalMinPrice: 28_990_000,
                  historicalMaxPrice: 33_990_000,
                  cheaperOfferCount: 0,
                  maxSavingsAmount: 0,
                },
                masterProduct: null,
                matchedOffer: null,
                topCheaperOffers: [],
                allOffers: [],
                merchantProfile: null,
                reviewSummary: null,
                priceHistory: null,
                compareUrl: null,
                productDetailUrl: null,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        },
      });

      await import(
        new URL('./background/service-worker.js?case=1850sw', import.meta.url)
          .href
      );
      const callSw1850 = (
        msg: Record<string, unknown>,
        sender: Record<string, unknown>
      ) =>
        new Promise<Record<string, unknown>>((resolve) => {
          const asyncReply = swHandler1850!(msg, sender, (r) =>
            resolve(r as Record<string, unknown>)
          );
          if (asyncReply === false) {
            // sendResponse already called synchronously
          }
        });

      const wave1To3Cases1850 = [
        [
          'dienmayxanh',
          'https://www.dienmayxanh.com/dtdd/iphone-16-pro-max',
          'iphone-16-pro-max',
        ],
        [
          'topzone',
          'https://www.topzone.vn/iphone/iphone-16-pro-max',
          'iphone-16-pro-max',
        ],
        [
          'gearvn',
          'https://gearvn.com/products/asus-rog-strix',
          'asus-rog-strix',
        ],
        [
          'nguyenkim',
          'https://www.nguyenkim.com/iphone-16-pro-max.html',
          'iphone-16-pro-max',
        ],
        [
          'shopdunk',
          'https://shopdunk.com/iphone-16-pro-max',
          'iphone-16-pro-max',
        ],
        ['hacom', 'https://hacom.vn/macbook-air-m3', 'macbook-air-m3'],
        [
          'clickbuy',
          'https://clickbuy.com.vn/iphone-16-pro-max.html',
          'iphone-16-pro-max',
        ],
        [
          'viettelstore',
          'https://viettelstore.vn/dien-thoai/iphone-16-pro-max.html',
          'iphone-16-pro-max',
        ],
        [
          'pico',
          'https://pico.vn/39871-iphone-16-pro-max',
          '39871-iphone-16-pro-max',
        ],
        [
          'mediamart',
          'https://mediamart.vn/smartphones/iphone-16-pro-max',
          'iphone-16-pro-max',
        ],
        [
          'memoryzone',
          'https://memoryzone.com.vn/products/macbook-pro-14-m4',
          'macbook-pro-14-m4',
        ],
        [
          'anphatpc',
          'https://www.anphatpc.com.vn/macbook-air-m3_id49201.html',
          'macbook-air-m3_id49201',
        ],
      ] as const;

      for (const [platform, pageUrl, itemId] of wave1To3Cases1850) {
        const res = await callSw1850(
          {
            type: 'RATE_PRODUCT_DETECTED',
            signal: {
              platform,
              canonicalUrl: pageUrl,
              externalItemId: itemId,
              externalShopId: null,
              title: 'iPhone 16 Pro Max 256GB',
              selectedVariant: '256GB',
              price: 28_990_000,
              originalPrice: 32_990_000,
              ratingStar: 4.9,
              ratingCount: 25,
            },
          },
          {
            id: 'rate-ext-1850',
            tab: { id: 88, windowId: 1, active: true },
            url: pageUrl,
          }
        );
        assert.equal(
          res.ok,
          true,
          `Wave 1-3 lookup must succeed for ${platform}`
        );
      }
      const obsDeadline1850 = Date.now() + 2_000;
      while (
        swObservationPayloads1850.length < wave1To3Cases1850.length &&
        Date.now() < obsDeadline1850
      ) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(
        swFetchCalls1850.filter((u) =>
          u.includes('/api/v1/rate/extension/submitter')
        ).length,
        1,
        'Wave 1-3 opt-in detections must register one submitter id'
      );
      assert.equal(
        swObservationPayloads1850.length,
        wave1To3Cases1850.length,
        'Wave 1-3 detections must emit M2 observations for all 12 platforms'
      );
      for (const [platform, pageUrl, itemId] of wave1To3Cases1850) {
        const emitted = swObservationPayloads1850.find(
          (entry) => entry.observation.marketplace === platform
        );
        assert.ok(emitted, `M2 observation must be emitted for ${platform}`);
        assert.equal(
          emitted.submitterId,
          '11111111-1111-4111-8111-111111111111'
        );
        assert.equal(emitted.observation.schema_version, 1);
        assert.equal(emitted.observation.listing_url, pageUrl);
        assert.equal(emitted.observation.external_item_id, itemId);
        assert.equal(emitted.observation.price_vnd, 28_990_000);
        assert.equal(emitted.observation.list_price_vnd, 32_990_000);
      }

      // Cross-store sender spoofing on Wave 1-3 origins must be rejected without emitting observations
      const spoofRes = await callSw1850(
        {
          type: 'RATE_PRODUCT_DETECTED',
          signal: {
            platform: 'gearvn',
            canonicalUrl: 'https://gearvn.com/products/asus-rog-strix',
            externalItemId: 'asus-rog-strix',
            externalShopId: null,
            title: 'ASUS ROG Strix',
            selectedVariant: null,
            price: 28_990_000,
            originalPrice: null,
            ratingStar: null,
            ratingCount: null,
          },
        },
        {
          id: 'rate-ext-1850',
          tab: { id: 88, windowId: 1, active: true },
          url: 'https://shopdunk.com/iphone-16-pro-max',
        }
      );
      assert.equal(spoofRes.ok, false, 'cross-store sender spoofing must fail');
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(
        swObservationPayloads1850.length,
        wave1To3Cases1850.length,
        'rejected spoofed sender must not emit M2 observation'
      );

      // Long retail (120 chars) and anphatpc (128 chars) slugs emit M2 observations (#1890).
      const longTopzoneSlug = `iphone-16-pro-max-${'a'.repeat(102)}`;
      const longTopzoneUrl = `https://www.topzone.vn/iphone/${longTopzoneSlug}`;
      const longAnPhatPath1890 =
        'laptop-apple-macbook-air-mdhf4sa/a-mba-13.6-m5/10c/10gpu/16g/1t/35w/midnight-vietnam-edition-special-config-2026-ultra-extended-sku';
      const longAnPhatUrl1890 = `https://www.anphatpc.com.vn/${longAnPhatPath1890}.html`;
      const longAnPhatId1890 = extractIdsFromUrl(
        'anphatpc',
        longAnPhatUrl1890
      ).externalItemId;
      assert.ok(longAnPhatId1890 && longAnPhatId1890.length === 128);

      const longObservationCases = [
        ['topzone', longTopzoneUrl, longTopzoneSlug],
        ['anphatpc', longAnPhatUrl1890, longAnPhatId1890],
      ] as const;
      for (const [platform, pageUrl, itemId] of longObservationCases) {
        const res = await callSw1850(
          {
            type: 'RATE_PRODUCT_DETECTED',
            signal: {
              platform,
              canonicalUrl: pageUrl,
              externalItemId: itemId,
              externalShopId: null,
              title: 'Apple MacBook Air M5 16GB 1TB',
              selectedVariant: '1TB',
              price: 28_990_000,
              originalPrice: 32_990_000,
              ratingStar: 4.9,
              ratingCount: 25,
            },
          },
          {
            id: 'rate-ext-1850',
            tab: { id: 88, windowId: 1, active: true },
            url: pageUrl,
          }
        );
        assert.equal(
          res.ok,
          true,
          `long slug lookup must succeed for ${platform}`
        );
      }
      const expectedTotalObs =
        wave1To3Cases1850.length + longObservationCases.length;
      const longObsDeadline = Date.now() + 2_000;
      while (
        swObservationPayloads1850.length < expectedTotalObs &&
        Date.now() < longObsDeadline
      ) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(
        swObservationPayloads1850.length,
        expectedTotalObs,
        '120-char retail and 128-char anphatpc slugs must emit M2 observations'
      );
      for (const [platform, pageUrl, itemId] of longObservationCases) {
        const emitted = swObservationPayloads1850.find(
          (entry) =>
            entry.observation.marketplace === platform &&
            entry.observation.external_item_id === itemId
        );
        assert.ok(emitted, `long-slug M2 observation missing for ${platform}`);
        assert.equal(emitted.observation.listing_url, pageUrl);
      }
    } finally {
      if (savedChrome1850)
        Object.defineProperty(g1850, 'chrome', savedChrome1850);
      else delete g1850.chrome;
      if (savedFetch1850) Object.defineProperty(g1850, 'fetch', savedFetch1850);
      else delete g1850.fetch;
    }

    console.log(
      '  ✅ [Wave 1-3 12 retail platforms across detector, lookup & M2 observations (#1850, #1762)] Verified'
    );

    // Round 1 review hardening (#1850): An Phat multi-segment Apple URLs + SHA-1 truncation,
    // prefix-collision candidates, category/editorial guards, O(N) title cleaning & An Phát lang="vi"
    const { createHash } = await import('node:crypto');
    const { sanitizeAnPhatItemId } =
      await import('./extractors/ecommerce-detector.js');
    const { isVietnameseText } = await import('./i18n.js');

    assert.deepEqual(
      extractIdsFromUrl(
        'anphatpc',
        'https://www.anphatpc.com.vn/apple-ipad-11-inch-ipad-wi-fi-128gb-blue-md4a4za/a.html'
      ),
      {
        externalItemId:
          'ap-apple-ipad-11-inch-ipad-wi-fi-128gb-blue-md4a4za_2fa',
        externalShopId: null,
      }
    );
    const longAnPhatPath =
      'laptop-apple-macbook-air-mdhf4sa/a-mba-13.6-m5/10c/10gpu/16g/1t/35w/midnight-vietnam-edition-special-config-2026-ultra-extended-sku';
    const expectedNormalized = longAnPhatPath.replace(/[^a-z0-9-]/g, (ch) => {
      const hex = ch.codePointAt(0)?.toString(16).padStart(2, '0') ?? '00';
      return `_${hex}`;
    });
    const expectedSha1 = createHash('sha1')
      .update(expectedNormalized)
      .digest('hex')
      .slice(0, 10);
    const expectedTrimmed = expectedNormalized
      .slice(0, 114)
      .replace(/[-_]+$/g, '');
    const expectedLongApId = `ap-${expectedTrimmed}-${expectedSha1}`;
    assert.equal(sanitizeAnPhatItemId(longAnPhatPath), expectedLongApId);
    assert.equal(
      extractIdsFromUrl(
        'anphatpc',
        `https://www.anphatpc.com.vn/${longAnPhatPath}.html`
      ).externalItemId,
      expectedLongApId
    );
    assert.ok(expectedLongApId.length <= 128);

    // Prefix-starting slugs & pre-prefixed unencoded IDs, plus non-leaking numeric underscore suffixes
    const mzSelfPrefixed = buildCandidateExternalItemIds({
      platform: 'memoryzone',
      externalId: 'mz-v9p1t0bw',
    });
    assert.ok(
      mzSelfPrefixed.includes('mz-mz-v9p1t0bw'),
      'raw slug starting with mz- must still produce mz-mz-...'
    );
    const apPrePrefixed = buildCandidateExternalItemIds({
      platform: 'anphatpc',
      externalId: 'ap-laptop_id49201',
    });
    assert.ok(
      apPrePrefixed.includes('ap-laptop_5fid49201') &&
        apPrePrefixed.includes('ap-ap-laptop_5fid49201')
    );
    const nkNumericUnderscore = buildCandidateExternalItemIds({
      platform: 'nguyenkim',
      externalId: 'laptop_274819201',
    });
    assert.equal(
      nkNumericUnderscore.includes('274819201'),
      false,
      'retail underscore slugs must not leak bare numeric suffixes across platforms'
    );

    // Editorial / brand-category / used-hub rejections on MediaMart, HACOM, Clickbuy, Viettel Store
    for (const [plat, nonPdp] of [
      ['mediamart', 'https://mediamart.vn/tu-van-tieu-dung/top-5-iphone-16'],
      ['hacom', 'https://hacom.vn/laptop-asus'],
      ['hacom', 'https://hacom.vn/laptop-asus-vivobook'],
      ['clickbuy', 'https://clickbuy.com.vn/dien-thoai-iphone'],
      ['clickbuy', 'https://clickbuy.com.vn/iphone-cu'],
      ['clickbuy', 'https://clickbuy.com.vn/thay-pin'],
      ['viettelstore', 'https://viettelstore.vn/chuyen-muc-tin/iphone-16'],
      ['viettelstore', 'https://viettelstore.vn/dtdd-apple-iphone'],
    ] as const) {
      assert.equal(
        extractIdsFromUrl(plat, nonPdp).externalItemId,
        null,
        nonPdp
      );
    }
    assert.equal(
      extractIdsFromUrl(
        'hacom',
        'https://hacom.vn/laptop-asus-vivobook-x1407ca-ly008w-ltau1066'
      ).externalItemId,
      'laptop-asus-vivobook-x1407ca-ly008w-ltau1066'
    );
    assert.equal(
      extractIdsFromUrl(
        'anphatpc',
        'https://www.anphatpc.com.vn/tai-nghe-bluetooth-airpods-4-dung-cho-iphone-16_id49202.html'
      ).externalItemId,
      'tai-nghe-bluetooth-airpods-4-dung-cho-iphone-16_id49202'
    );

    // Long-input title cleaning, PicoPix model preservation & An Phát Vietnamese detection
    const cleanedAdversarial = cleanExtractedProductTitle(
      `iPhone 16 Pro${' '.repeat(20_000)}|NotAStore`
    );
    assert.ok(cleanedAdversarial.startsWith('iPhone 16 Pro'));
    assert.equal(
      cleanExtractedProductTitle('Máy chiếu Philips - PicoPix Max | ShopDunk'),
      'Máy chiếu Philips - PicoPix Max'
    );
    assert.equal(
      cleanExtractedProductTitle('Kính thực tế ảo - Pico 4 Ultra | CellphoneS'),
      'Kính thực tế ảo - Pico 4 Ultra'
    );
    assert.equal(isVietnameseText('An Phát Computer'), true);

    // Clickbuy hidden ancestor price container skipped in favor of visible container
    const hiddenClickbuyPriceNode = {
      textContent: '19.990.000₫',
      parentElement: {
        hidden: true,
        hasAttribute: (attr: string) => attr === 'hidden',
      },
      closest: (sel: string) => (sel.includes('[hidden]') ? {} : null),
    };
    const visibleClickbuyPriceNode = {
      textContent: '24.990.000₫',
      parentElement: { hidden: false, hasAttribute: () => false },
      closest: () => null,
    };
    const clickbuyHiddenFixtureDoc = {
      title: 'iPhone 16 128GB Chính hãng - Clickbuy.com.vn',
      querySelectorAll: (sel: string) => {
        if (sel === 'script[type="application/ld+json"]') return [];
        if (sel.includes('.cb-pbox__now')) {
          return [hiddenClickbuyPriceNode, visibleClickbuyPriceNode];
        }
        return [];
      },
      querySelector: (sel: string) => {
        if (sel === 'h1') {
          return { textContent: 'iPhone 16 128GB Chính hãng' };
        }
        if (sel.includes('.cb-pbox__now')) return hiddenClickbuyPriceNode;
        return null;
      },
    } as unknown as Document;
    const clickbuyHiddenSig = extractProductSignalFromDom(
      clickbuyHiddenFixtureDoc,
      'https://clickbuy.com.vn/apple-iphone-16-128gb.html'
    );
    assert.ok(clickbuyHiddenSig);
    assert.equal(
      clickbuyHiddenSig.price,
      24_990_000,
      'must skip hidden Clickbuy price container and read active visible price'
    );

    // Related-product .pro-price-del must never overwrite structured JSON-LD originalPrice
    const relatedDelNode = {
      textContent: '24.990.000₫',
      closest: (sel: string) => (sel.includes('.related-products') ? {} : null),
    };
    const structuredListPriceDoc = {
      title: 'iPad Gen 10 64GB | GearVN.com',
      querySelectorAll: (sel: string) => {
        if (sel === 'script[type="application/ld+json"]') {
          return [
            {
              textContent: JSON.stringify({
                '@type': 'Product',
                name: 'iPad Gen 10 64GB',
                offers: {
                  '@type': 'AggregateOffer',
                  lowPrice: '12990000',
                  highPrice: '14990000',
                  availability: 'https://schema.org/InStock',
                },
              }),
            },
          ];
        }
        if (sel.includes('.pro-price-del')) return [relatedDelNode];
        return [];
      },
      querySelector: (sel: string) =>
        sel.includes('.pro-price-del') ? relatedDelNode : null,
    } as unknown as Document;
    const structuredListSig = extractProductSignalFromDom(
      structuredListPriceDoc,
      'https://gearvn.com/products/ipad-gen-10-64gb'
    );
    assert.ok(structuredListSig);
    assert.equal(structuredListSig.price, 12_990_000);
    assert.equal(
      structuredListSig.originalPrice,
      14_990_000,
      'related-product .pro-price-del must not replace JSON-LD originalPrice'
    );
  }

  // --- DOS/Rate#1876: MV3 22-Store Checkout Price-Trap Guard & 1-Click Side Panel Alert Pin ---
  {
    const {
      CHECKOUT_MIN_MARKUP_PCT,
      CHECKOUT_MIN_SAVINGS_PCT,
      CHECKOUT_MIN_SAVINGS_VND,
      CheckoutLookupCoordinator,
      MAX_CART_LINE_ITEMS,
      detectCheckoutPlatform,
      evaluateCheckoutItemTrap,
      extractCartLineItems,
      isCheckoutOrCartUrl,
      looksLikePiiText,
      sanitizeCartLineItems,
      sanitizeRateComparisonUrl,
    } = await import('./extractors/checkout-detector.js');
    const {
      MAX_PINNED_ALERTS,
      PINNED_ALERTS_STORAGE_KEY,
      buildWatchlistEmailAlertUrl,
      computeDefaultAlertTargetVnd,
      renderPinnedAlertsCardHtml,
      sanitizePinnedAlerts,
      togglePinnedAlert,
    } = await import('./sidepanel/panel-view.js');
    const { DEFAULT_API_BASE_URL } = await import('./security-guards.js');

    // 1. Zero manifest.json permission expansion & PDP /cart cancellation preserved.
    const manifestJson = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../manifest.json'), 'utf8')
    ) as {
      permissions: string[];
      content_scripts: Array<{ matches: string[] }>;
    };
    assert.deepEqual(
      manifestJson.permissions,
      ['storage', 'sidePanel'],
      'manifest.json permissions must remain strictly storage + sidePanel'
    );
    const csMatches = manifestJson.content_scripts[0]?.matches ?? [];
    assert.equal(
      csMatches.includes('https://www.tiktok.com/*'),
      false,
      'www.tiktok.com wildcard must never be added to content_scripts (#1601)'
    );
    assert.equal(csMatches.includes('https://shop.tiktok.com/*'), true);

    for (const cartPdpCheckUrl of [
      'https://shopee.vn/cart',
      'https://cellphones.com.vn/cart',
      'https://www.thegioididong.com/cart',
      'https://fptshop.com.vn/gio-hang',
      'https://gearvn.com/cart',
      'https://hacom.vn/gio-hang',
      'https://www.anphatpc.com.vn/send-order',
    ]) {
      const emptyCartDoc = {
        title: 'iPhone 16 Pro 256GB',
        querySelectorAll: () => [],
        querySelector: () => ({ textContent: '28.990.000₫' }),
      } as unknown as Document;
      assert.equal(
        extractProductSignalFromDom(emptyCartDoc, cartPdpCheckUrl),
        null,
        `PDP extractor must keep returning null on cart/checkout route: ${cartPdpCheckUrl}`
      );
    }

    // 2. 22-platform cart/checkout URL detection + www.tiktok.com exclusion (#1601).
    const positiveCheckoutCases: ReadonlyArray<
      readonly [SupportedEcommercePlatform, string]
    > = [
      ['shopee', 'https://shopee.vn/cart'],
      ['shopee', 'https://shopee.vn/checkout'],
      ['lazada', 'https://cart.lazada.vn/cart'],
      ['lazada', 'https://checkout.lazada.vn/shipping'],
      ['lazada', 'https://www.lazada.vn/checkout'],
      ['tiki', 'https://tiki.vn/checkout/cart'],
      ['tiki', 'https://tiki.vn/checkout/payment'],
      ['tiktok', 'https://shop.tiktok.com/view/cart'],
      ['tiktok', 'https://shop.tiktok.com/checkout'],
      ['cellphones', 'https://cellphones.com.vn/cart'],
      ['cellphones', 'https://cellphones.com.vn/checkout'],
      ['tgdd', 'https://www.thegioididong.com/cart'],
      ['dienmayxanh', 'https://www.dienmayxanh.com/gio-hang'],
      ['topzone', 'https://www.topzone.vn/cart'],
      ['fptshop', 'https://fptshop.com.vn/gio-hang'],
      ['hoangha', 'https://hoanghamobile.com/gio-hang'],
      ['didongviet', 'https://didongviet.vn/checkout'],
      ['phongvu', 'https://phongvu.vn/cart'],
      ['gearvn', 'https://gearvn.com/cart'],
      ['nguyenkim', 'https://www.nguyenkim.com/gio-hang.html'],
      ['shopdunk', 'https://shopdunk.com/onepagecheckout'],
      ['hacom', 'https://hacom.vn/gio-hang'],
      ['clickbuy', 'https://clickbuy.com.vn/thanh-toan'],
      ['viettelstore', 'https://viettelstore.vn/gio-hang'],
      ['pico', 'https://pico.vn/cart'],
      ['mediamart', 'https://mediamart.vn/gio-hang'],
      ['memoryzone', 'https://memoryzone.com.vn/cart'],
      ['anphatpc', 'https://www.anphatpc.com.vn/send-order'],
    ];
    const coveredPlatforms = new Set<SupportedEcommercePlatform>();
    for (const [expectedPlatform, url] of positiveCheckoutCases) {
      assert.equal(
        detectCheckoutPlatform(url),
        expectedPlatform,
        `expected ${expectedPlatform} on ${url}`
      );
      assert.equal(isCheckoutOrCartUrl(url), true, url);
      coveredPlatforms.add(expectedPlatform);
    }
    assert.equal(
      coveredPlatforms.size,
      22,
      'all 22 supported platforms must be covered by cart/checkout URL detection'
    );

    for (const negativeUrl of [
      // #1601: www.tiktok.com only matches PDP paths and must NEVER trigger cart/checkout guard
      'https://www.tiktok.com/cart',
      'https://www.tiktok.com/checkout',
      'https://www.tiktok.com/view/cart',
      'https://www.tiktok.com/view/product/1729384950',
      // Valid PDPs across platforms
      'https://shopee.vn/iPhone-16-Pro-i.101.202',
      'https://cellphones.com.vn/iphone-16-pro.html',
      'https://hacom.vn/laptop-asus-vivobook-x1407ca-ly008w-ltau1066',
      // Order history, tracking, confirmation, login, non-HTTPS, lookalike origins, static assets
      'https://shopee.vn/user/account/profile',
      'https://tiki.vn/order/history',
      'https://cellphones.com.vn/checkout/success',
      'https://fptshop.com.vn/kiem-tra-don-hang',
      'http://shopee.vn/cart',
      'https://shopee.vn:8443/cart',
      'https://user:pass@shopee.vn/cart',
      'https://evilshopee.vn/cart',
      'https://shopee.vn/cart/bundle.js',
    ]) {
      assert.equal(
        isCheckoutOrCartUrl(negativeUrl),
        false,
        `must reject non-checkout or excluded URL: ${negativeUrl}`
      );
    }

    // 3. Privacy-first cart extraction: zero .value reads, zero PII/form/payment leaks, <= 5 items cap.
    assert.equal(MAX_CART_LINE_ITEMS, 5);
    let piiValueAccessed = false;
    const makePoisonedInput = (tagName: string) => {
      const node: Record<string, unknown> = {
        tagName,
        textContent: 'Nguyen Van A 0912345678 secret@example.com 29.990.000₫',
      };
      Object.defineProperty(node, 'value', {
        get() {
          piiValueAccessed = true;
          throw new Error('PII input.value must NEVER be accessed');
        },
      });
      return node;
    };

    const poisonedCouponForm = {
      tagName: 'FORM',
      className: 'cart-item coupon-form',
      querySelectorAll: () => [makePoisonedInput('INPUT')],
    };
    const poisonedAddressRow = {
      tagName: 'DIV',
      className: 'cart-item shipping-address',
      querySelectorAll: (sel: string) =>
        sel.includes('item-name')
          ? [{ tagName: 'DIV', textContent: '123 Le Loi, Quan 1, TP HCM' }]
          : sel.includes('item-price')
            ? [{ tagName: 'SPAN', textContent: '25.000.000₫' }]
            : [],
    };
    const poisonedPaymentRow = {
      tagName: 'DIV',
      className: 'cart-item payment-method',
      querySelectorAll: (sel: string) =>
        sel.includes('item-name')
          ? [{ tagName: 'DIV', textContent: 'Visa 4111 1111 1111 9999' }]
          : sel.includes('item-price')
            ? [{ tagName: 'SPAN', textContent: '25.000.000₫' }]
            : [],
    };
    const poisonedPiiTextRow = {
      tagName: 'DIV',
      className: 'cart-item',
      querySelectorAll: (sel: string) =>
        sel.includes('item-name')
          ? [
              {
                tagName: 'DIV',
                textContent: 'Lien he buyer@example.com 0912345678',
              },
            ]
          : sel.includes('item-price')
            ? [{ tagName: 'SPAN', textContent: '25.000.000₫' }]
            : [],
    };

    const makeValidCartRow = (
      idx: number,
      title: string,
      url: string,
      unitPriceText: string
    ) => {
      const anchor = {
        tagName: 'A',
        textContent: title,
        getAttribute: (n: string) => (n === 'href' ? url : null),
      };
      const qtyInput = makePoisonedInput('INPUT');
      const strikeOldPrice = {
        tagName: 'DEL',
        className: 'old-price',
        textContent: '39.990.000₫',
      };
      const unitPriceSpan = {
        tagName: 'SPAN',
        className: 'unit-price',
        textContent: unitPriceText,
      };
      const priceWrap = {
        tagName: 'DIV',
        className: 'cart-item-price',
        childNodes: [strikeOldPrice, unitPriceSpan, qtyInput],
      };
      return {
        tagName: 'DIV',
        className: 'cart-item',
        id: `row-${idx}`,
        querySelectorAll: (sel: string) => {
          if (sel === 'a[href]') return [anchor];
          if (sel === '.cart-item-price') return [priceWrap];
          return [];
        },
      };
    };

    const cartRows = [
      poisonedCouponForm,
      poisonedAddressRow,
      poisonedPaymentRow,
      poisonedPiiTextRow,
      makeValidCartRow(
        1,
        'iPhone 16 Pro 256GB',
        '/iPhone-16-Pro-256GB-i.100.201',
        '28.990.000₫'
      ),
      // Duplicate product URL must be deduplicated
      makeValidCartRow(
        2,
        'iPhone 16 Pro 256GB',
        'https://shopee.vn/iPhone-16-Pro-256GB-i.100.201?sp_atk=xyz',
        '28.990.000₫'
      ),
      makeValidCartRow(
        3,
        'Samsung Galaxy S25 Ultra 256GB',
        '/Samsung-Galaxy-S25-Ultra-i.100.202',
        '29.490.000₫'
      ),
      makeValidCartRow(
        4,
        'Xiaomi 15 Ultra 512GB',
        '/Xiaomi-15-Ultra-i.100.203',
        '26.990.000₫'
      ),
      makeValidCartRow(
        5,
        'MacBook Air M3 13 inch 16GB 256GB',
        '/MacBook-Air-M3-i.100.204',
        '25.490.000₫'
      ),
      makeValidCartRow(
        6,
        'iPad Air M2 11 inch WiFi 128GB',
        '/iPad-Air-M2-i.100.205',
        '15.990.000₫'
      ),
      makeValidCartRow(
        7,
        'Sony WH-1000XM5 Wireless',
        '/Sony-WH-1000XM5-i.100.206',
        '6.990.000₫'
      ),
    ];
    const mockCartDoc = {
      querySelectorAll: (sel: string) => (sel === '.cart-item' ? cartRows : []),
    } as unknown as Document;

    const extractedItems = extractCartLineItems(
      mockCartDoc,
      'https://shopee.vn/cart'
    );
    assert.equal(piiValueAccessed, false, 'input.value must never be touched');
    assert.equal(
      extractedItems.length,
      5,
      'cart extraction must deduplicate and cap at <= 5 distinct items'
    );
    assert.equal(extractedItems[0]?.title, 'iPhone 16 Pro 256GB');
    assert.equal(
      extractedItems[0]?.productUrl,
      'https://shopee.vn/iPhone-16-Pro-256GB-i.100.201'
    );
    assert.equal(
      extractedItems[0]?.unitPriceVnd,
      28_990_000,
      'strikethrough <del> price and input subtree must be ignored in favor of active unit price'
    );
    assert.equal(
      extractCartLineItems(mockCartDoc, 'https://www.tiktok.com/cart').length,
      0,
      'www.tiktok.com must never extract cart items'
    );
    assert.equal(
      sanitizeCartLineItems(extractedItems, 'https://shopee.vn/cart').length,
      5
    );

    // 4. Savings (>= 5% AND >= 200k VND official in_stock) & markup (>= 15% vs median) thresholds + URL guard.
    assert.equal(CHECKOUT_MIN_SAVINGS_PCT, 5);
    assert.equal(CHECKOUT_MIN_SAVINGS_VND, 200_000);
    assert.equal(CHECKOUT_MIN_MARKUP_PCT, 15);

    assert.equal(
      sanitizeRateComparisonUrl('/smartphones/iphone-16-pro', {
        strictProdHttpsOnly: true,
      }),
      'https://rate.vn/smartphones/iphone-16-pro'
    );
    assert.equal(
      sanitizeRateComparisonUrl('https://www.rate.vn/laptops/macbook-air-m3', {
        strictProdHttpsOnly: true,
      }),
      'https://www.rate.vn/laptops/macbook-air-m3'
    );
    for (const unsafeUrl of [
      'https://evil.example/smartphones/iphone-16-pro',
      'http://rate.vn/smartphones/iphone-16-pro',
      'javascript:alert(1)',
      '//evil.example/phish',
      '/\\evil.example',
      'https://user:pw@rate.vn/smartphones/iphone-16-pro',
    ]) {
      assert.equal(
        sanitizeRateComparisonUrl(unsafeUrl, { strictProdHttpsOnly: true }),
        'https://rate.vn',
        `URL guard must neutralize ${unsafeUrl}`
      );
    }

    const baseLookupFixture = (
      overrides: Partial<ExtensionLookupData>
    ): ExtensionLookupData => ({
      matchStatus: 'exact_listing',
      platform: 'shopee',
      canonicalUrl: null,
      detectedStorageGb: 256,
      isAccessoryOrPart: false,
      accessoryReason: null,
      variantCandidates: [],
      masterProduct: {
        id: 'mp-1876',
        slug: 'iphone-16-pro-256gb\uD800',
        name: 'iPhone 16 Pro 256GB',
        brand: 'Apple',
        model: 'iPhone 16 Pro',
        storage_gb: 256,
        ram_gb: 8,
        min_price: 25_000_000,
        max_price: 29_000_000,
        merchant_count: 3,
        average_rating: 4.9,
        user_rating_weighted: 4.9,
        expert_rating: null,
        authentic_review_count: 10,
        total_reviews: 12,
      },
      matchedOffer: null,
      topCheaperOffers: [],
      allOffers: [],
      merchantProfile: null,
      reviewSummary: null,
      priceHistory: null,
      categorySlug: 'smartphones',
      compareUrl: '/compare?category=smartphones',
      productDetailUrl: '',
      priceAssessment: {
        verdict: 'fair_market',
        badgeLabel: 'Fair',
        explanation: 'Fair',
        observedPrice: 20_000_000,
        observedOriginalPrice: null,
        claimedDiscountPct: null,
        vsMarketMedianPct: 0,
        marketMinPrice: 19_000_000,
        marketMedianPrice: 20_000_000,
        marketMaxPrice: 21_000_000,
        historicalMinPrice: 19_000_000,
        historicalMaxPrice: 21_000_000,
        cheaperOfferCount: 1,
        maxSavingsAmount: 1_000_000,
      },
      ...overrides,
    });

    const makeOffer = (
      overrides: Partial<ExtensionLookupData['allOffers'][number]>
    ): ExtensionLookupData['allOffers'][number] => ({
      id: 'off-1',
      platform: 'cellphones',
      url: 'https://cellphones.com.vn/iphone-16-pro.html',
      affiliate_url: null,
      price_current: 19_000_000,
      price_original: 20_990_000,
      discount_percent: 9,
      availability: 'in_stock',
      merchant: {
        id: 'm-cps',
        name: 'CellphoneS Official',
        platform: 'cellphones',
        is_official: true,
        trust_score: 95,
        risk_score: 4,
        dosafe_risk_score: 3,
        review_risk_score: 5,
      },
      ...overrides,
    });

    // Exact boundary hit: 20,000,000 vs 19,000,000 -> 1,000,000 VND (5.0%) official in_stock
    const cheaperHit = evaluateCheckoutItemTrap(
      {
        title: 'iPhone 16 Pro 256GB',
        productUrl: 'https://shopee.vn/iPhone-16-Pro-i.1.2',
        unitPriceVnd: 20_000_000,
      },
      baseLookupFixture({ allOffers: [makeOffer({})] }),
      { currentPlatform: 'shopee' }
    );
    assert.ok(cheaperHit);
    assert.equal(cheaperHit.reason, 'cheaper_official');
    assert.equal(cheaperHit.savingsVnd, 1_000_000);
    assert.equal(cheaperHit.savingsPct, 5);
    assert.equal(
      cheaperHit.comparisonUrl,
      'https://rate.vn/smartphones/iphone-16-pro-256gb',
      'lone surrogate in fallback slug must be stripped without throwing URIError'
    );

    // Below 200,000 VND threshold (6% on 3,000,000 = 180,000 VND) -> null
    assert.equal(
      evaluateCheckoutItemTrap(
        { title: 'Earbuds Pro', productUrl: null, unitPriceVnd: 3_000_000 },
        baseLookupFixture({
          allOffers: [makeOffer({ price_current: 2_820_000 })],
          priceAssessment: {
            ...baseLookupFixture({}).priceAssessment,
            marketMedianPrice: 3_000_000,
          },
        }),
        { currentPlatform: 'shopee' }
      ),
      null,
      'savings < 200,000 VND must not warn even when >= 5%'
    );

    // Below 5% threshold (900,000 VND on 20,000,000 = 4.5%) -> null
    assert.equal(
      evaluateCheckoutItemTrap(
        {
          title: 'iPhone 16 Pro 256GB',
          productUrl: null,
          unitPriceVnd: 20_000_000,
        },
        baseLookupFixture({
          allOffers: [makeOffer({ price_current: 19_100_000 })],
        }),
        { currentPlatform: 'shopee' }
      ),
      null,
      'savings < 5% must not warn even when >= 200,000 VND'
    );

    // Non-official, out_of_stock, implausiblyLow, isNonNew, or non-new-title
    // offers must never trigger cheaper_official (DOS/Rate#4842)
    for (const disqualifiedOffer of [
      makeOffer({
        merchant: { ...makeOffer({}).merchant!, is_official: false },
      }),
      makeOffer({ availability: 'out_of_stock' }),
      makeOffer({ implausiblyLow: true }),
      makeOffer({ isNonNew: true }),
      makeOffer({
        title: '(kích t12) Điện thoại iPhone 16 Pro 256GB - Hàng Chính Hãng',
      }),
    ]) {
      assert.equal(
        evaluateCheckoutItemTrap(
          {
            title: 'iPhone 16 Pro 256GB',
            productUrl: null,
            unitPriceVnd: 20_000_000,
          },
          baseLookupFixture({ allOffers: [disqualifiedOffer] }),
          { currentPlatform: 'shopee' }
        ),
        null
      );
    }

    // When a cheaper activated-title offer (without isNonNew: true) sits next
    // to a valid new-unit official offer, checkout must ignore the activated
    // listing and recommend the new-unit offer instead.
    const filteredNonNewHit = evaluateCheckoutItemTrap(
      {
        title: 'iPhone 16 Pro 256GB',
        productUrl: 'https://shopee.vn/iPhone-16-Pro-i.1.2',
        unitPriceVnd: 20_000_000,
      },
      baseLookupFixture({
        allOffers: [
          makeOffer({
            id: 'off-activated-title-only',
            title: '(kích t12) iPhone 16 Pro 256GB Chính Hãng',
            price_current: 16_500_000,
          }),
          makeOffer({
            id: 'off-new-official',
            title: 'iPhone 16 Pro 256GB Chính Hãng VN/A',
            price_current: 18_800_000,
          }),
        ],
      }),
      { currentPlatform: 'shopee' }
    );
    assert.ok(filteredNonNewHit);
    assert.equal(filteredNonNewHit.reason, 'cheaper_official');
    assert.equal(filteredNonNewHit.referencePriceVnd, 18_800_000);
    assert.equal(filteredNonNewHit.savingsVnd, 1_200_000);

    // Markup trap: exact +15.0% over verified median triggers markup_trap; +14.9% stays silent
    const markupHit = evaluateCheckoutItemTrap(
      {
        title: 'iPhone 16 Pro 256GB',
        productUrl: null,
        unitPriceVnd: 23_000_000,
      },
      baseLookupFixture({ allOffers: [] }),
      { currentPlatform: 'shopee' }
    );
    assert.ok(markupHit);
    assert.equal(markupHit.reason, 'markup_trap');
    assert.equal(markupHit.markupPct, 15);
    assert.equal(markupHit.referencePriceVnd, 20_000_000);

    assert.equal(
      evaluateCheckoutItemTrap(
        {
          title: 'iPhone 16 Pro 256GB',
          productUrl: null,
          unitPriceVnd: 22_980_000,
        },
        baseLookupFixture({ allOffers: [] }),
        { currentPlatform: 'shopee' }
      ),
      null,
      '14.9% above median must not trigger markup_trap'
    );

    // Coordinator unit check: TTL expiration & maxConcurrency <= 3
    let fakeClock = 1_000;
    const coord = new CheckoutLookupCoordinator({
      ttlMs: 10_000,
      maxConcurrency: 3,
      now: () => fakeClock,
    });
    let coordCalls = 0;
    const firstCoord = await coord.lookupItem('k1', async () => {
      coordCalls += 1;
      return { ok: true, data: baseLookupFixture({}) };
    });
    assert.equal(firstCoord.cached, false);
    const secondCoord = await coord.lookupItem('k1', async () => {
      coordCalls += 1;
      return { ok: true, data: baseLookupFixture({}) };
    });
    assert.equal(secondCoord.cached, true);
    assert.equal(coordCalls, 1);
    fakeClock += 11_000;
    const expiredCoord = await coord.lookupItem('k1', async () => {
      coordCalls += 1;
      return { ok: true, data: baseLookupFixture({}) };
    });
    assert.equal(expiredCoord.cached, false);
    assert.equal(coordCalls, 2);

    // 5. Service worker RATE_CHECKOUT_GUARD_LOOKUP: <= 3 concurrency, TTL cache, opt-out, zero M2 ingest.
    const g = globalThis as Record<string, unknown>;
    const savedSwGlobals = ['chrome', 'fetch'].map(
      (k) => [k, Object.getOwnPropertyDescriptor(g, k)] as const
    );
    try {
      let swHandler:
        | ((
            m: Record<string, unknown>,
            s: Record<string, unknown>,
            cb: (r: unknown) => void
          ) => boolean | void)
        | undefined;
      const swLocalMap = new Map<string, unknown>([
        ['apiBaseUrl', DEFAULT_API_BASE_URL],
        ['crowdContributeOptIn', true],
        ['crowdConsentVersion', 2],
        ['checkoutGuardEnabled', true],
      ]);
      const swSessionMap = new Map<string, unknown>();
      let inFlightFetches = 0;
      let peakConcurrentFetches = 0;
      let lookupFetchCount = 0;
      const allFetchedUrls: string[] = [];
      let releaseBarrier!: () => void;
      const barrier = new Promise<void>((r) => {
        releaseBarrier = r;
      });
      let notifyThreeInFlight: (() => void) | null = null;
      const threeInFlightReady = new Promise<void>((r) => {
        notifyThreeInFlight = r;
      });

      g.chrome = {
        runtime: {
          id: 'rate-ext-1876-sw',
          getManifest: () => ({ version: '2.0.0' }),
          getURL: (p: string) => `chrome-extension://rate-ext-1876-sw/${p}`,
          onInstalled: { addListener() {} },
          onMessage: {
            addListener(fn: NonNullable<typeof swHandler>) {
              swHandler = fn;
            },
          },
        },
        storage: {
          local: {
            get: async (keys?: string | string[]) => {
              const ks = Array.isArray(keys)
                ? keys
                : typeof keys === 'string'
                  ? [keys]
                  : [...swLocalMap.keys()];
              return Object.fromEntries(ks.map((k) => [k, swLocalMap.get(k)]));
            },
            set: async (obj: Record<string, unknown>) => {
              for (const [k, v] of Object.entries(obj)) swLocalMap.set(k, v);
            },
            remove: async (keys: string | string[]) => {
              for (const k of Array.isArray(keys) ? keys : [keys]) {
                swLocalMap.delete(k);
              }
            },
          },
          session: {
            get: async (keys?: string | string[]) => {
              const ks = Array.isArray(keys)
                ? keys
                : typeof keys === 'string'
                  ? [keys]
                  : [...swSessionMap.keys()];
              return Object.fromEntries(
                ks.map((k) => [k, swSessionMap.get(k)])
              );
            },
            set: async (obj: Record<string, unknown>) => {
              for (const [k, v] of Object.entries(obj)) swSessionMap.set(k, v);
            },
            remove: async (keys: string | string[]) => {
              for (const k of Array.isArray(keys) ? keys : [keys]) {
                swSessionMap.delete(k);
              }
            },
          },
        },
        sidePanel: { setPanelBehavior: async () => {}, open: async () => {} },
        action: {
          setBadgeText: async () => {},
          setBadgeBackgroundColor: async () => {},
          setTitle: async () => {},
          onClicked: { addListener() {} },
        },
        tabs: {
          query: async () => [{ id: 10, active: true }],
          create: async () => ({ id: 11 }),
        },
      };

      g.fetch = async (input: unknown) => {
        const urlStr = String(input);
        allFetchedUrls.push(urlStr);
        if (urlStr.includes('/api/v1/rate/extension/lookup')) {
          lookupFetchCount += 1;
          inFlightFetches += 1;
          if (inFlightFetches > peakConcurrentFetches) {
            peakConcurrentFetches = inFlightFetches;
          }
          if (inFlightFetches === 3 && notifyThreeInFlight) {
            const fn = notifyThreeInFlight;
            notifyThreeInFlight = null;
            fn();
          }
          await barrier;
          inFlightFetches -= 1;
          return new Response(
            JSON.stringify({
              ok: true,
              data: baseLookupFixture({ allOffers: [makeOffer({})] }),
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      };

      await import(
        new URL('./background/service-worker.js?case=1876sw', import.meta.url)
          .href
      );

      const callSw = (
        msg: Record<string, unknown>,
        sender: Record<string, unknown>
      ) =>
        new Promise<Record<string, unknown>>((resolve) => {
          swHandler!(msg, sender, (r) => resolve(r as Record<string, unknown>));
        });

      // Spoofed www.tiktok.com/cart or mismatched sender.url must be rejected immediately.
      const tiktokBlocked = await callSw(
        {
          type: 'RATE_CHECKOUT_GUARD_LOOKUP',
          pageUrl: 'https://www.tiktok.com/cart',
          items: extractedItems,
        },
        {
          id: 'rate-ext-1876-sw',
          tab: { id: 10, active: true },
          url: 'https://www.tiktok.com/cart',
        }
      );
      assert.equal(tiktokBlocked.ok, false);

      const mismatchBlocked = await callSw(
        {
          type: 'RATE_CHECKOUT_GUARD_LOOKUP',
          pageUrl: 'https://shopee.vn/cart',
          items: extractedItems,
        },
        {
          id: 'rate-ext-1876-sw',
          tab: { id: 10, active: true },
          url: 'https://shopee.vn/iPhone-16-Pro-i.100.201',
        }
      );
      assert.equal(mismatchBlocked.ok, false);

      const missingSenderUrlBlocked = await callSw(
        {
          type: 'RATE_CHECKOUT_GUARD_LOOKUP',
          pageUrl: 'https://shopee.vn/cart',
          items: extractedItems,
        },
        {
          id: 'rate-ext-1876-sw',
          tab: { id: 10, active: true },
        }
      );
      assert.equal(missingSenderUrlBlocked.ok, false);

      const mismatchOriginBlocked = await callSw(
        {
          type: 'RATE_CHECKOUT_GUARD_LOOKUP',
          pageUrl: 'https://shopee.vn/cart',
          items: extractedItems,
        },
        {
          id: 'rate-ext-1876-sw',
          tab: { id: 10, active: true },
          url: 'https://shopee.vn/cart',
          origin: 'https://tiki.vn',
        }
      );
      assert.equal(mismatchOriginBlocked.ok, false);

      // 5 distinct cart items -> bounded to <= 3 concurrent lookups, zero M2 ingest calls!
      const fiveItemLookupPromise = callSw(
        {
          type: 'RATE_CHECKOUT_GUARD_LOOKUP',
          pageUrl: 'https://shopee.vn/cart',
          items: extractedItems,
        },
        {
          id: 'rate-ext-1876-sw',
          tab: { id: 10, active: true },
          url: 'https://shopee.vn/cart',
        }
      );
      await threeInFlightReady;
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(
        inFlightFetches,
        3,
        'at most 3 cart lookups may run concurrently while 2 wait in queue'
      );
      releaseBarrier();
      const fiveItemRes = await fiveItemLookupPromise;
      assert.equal(fiveItemRes.ok, true);
      assert.equal(peakConcurrentFetches, 3);
      assert.equal(lookupFetchCount, 5);
      assert.equal(
        (fiveItemRes.warnings as unknown[]).length,
        4,
        '4 overpriced items warn while the 15.99M bargain item (< 19M official offer) stays silent'
      );
      assert.equal(
        allFetchedUrls.some(
          (u) => u.includes('/submitter') || u.includes('/observation')
        ),
        false,
        'cart lookups must NEVER touch M2 submitter or observation ingest endpoints'
      );

      // Repeat identical cart lookup -> 100% served from in-memory TTL cache (0 new fetches).
      const cachedRes = await callSw(
        {
          type: 'RATE_CHECKOUT_GUARD_LOOKUP',
          pageUrl: 'https://shopee.vn/cart',
          items: extractedItems,
        },
        {
          id: 'rate-ext-1876-sw',
          tab: { id: 10, active: true },
          url: 'https://shopee.vn/cart',
        }
      );
      assert.equal(cachedRes.ok, true);
      assert.equal(
        lookupFetchCount,
        5,
        'TTL cache must prevent duplicate network lookups for identical cart items'
      );

      // Opting out via RATE_UPDATE_SETTINGS disables checkout guard lookups.
      const optOutRes = await callSw(
        {
          type: 'RATE_UPDATE_SETTINGS',
          checkoutGuardEnabled: false,
        },
        {
          id: 'rate-ext-1876-sw',
          tab: undefined,
          url: 'chrome-extension://rate-ext-1876-sw/sidepanel/sidepanel.html',
        }
      );
      assert.equal(optOutRes.ok, true);
      assert.equal(swLocalMap.get('checkoutGuardEnabled'), false);

      const disabledGuardRes = await callSw(
        {
          type: 'RATE_CHECKOUT_GUARD_LOOKUP',
          pageUrl: 'https://shopee.vn/cart',
          items: extractedItems,
        },
        {
          id: 'rate-ext-1876-sw',
          tab: { id: 10, active: true },
          url: 'https://shopee.vn/cart',
        }
      );
      assert.equal(disabledGuardRes.ok, true);
      assert.equal(disabledGuardRes.enabled, false);
      assert.deepEqual(disabledGuardRes.warnings, []);
    } finally {
      for (const [key, desc] of savedSwGlobals) {
        if (desc) Object.defineProperty(g, key, desc);
        else delete g[key];
      }
    }

    // 6. Content script Shadow DOM checkout warning banner: safe DOM APIs (0 innerHTML), dismissal, URL guard & vi formatting.
    const savedCsGlobals = [
      'window',
      'document',
      'MutationObserver',
      'requestAnimationFrame',
      'setTimeout',
      'clearTimeout',
      'chrome',
    ].map((k) => [k, Object.getOwnPropertyDescriptor(g, k)] as const);
    try {
      let csHref = 'https://shopee.vn/cart';
      const csUiLang: 'vi' | 'en' = 'vi';
      const csRafs: Array<() => unknown> = [];
      const csStorageListeners: Array<
        (changes: Record<string, unknown>, area: string) => void
      > = [];
      const csMessages: Array<Record<string, unknown>> = [];
      let guardHostEl: MockElement | null = null;
      let innerHtmlTouchedOnShadow = false;

      interface MockElement {
        tagName: string;
        id: string;
        className: string;
        type?: string;
        href?: string;
        target?: string;
        rel?: string;
        textContent: string;
        attrs: Map<string, string>;
        children: MockElement[];
        listeners: Map<string, Array<(ev?: unknown) => void>>;
        shadowRoot: MockShadow | null;
        setAttribute: (k: string, v: string) => void;
        getAttribute: (k: string) => string | null;
        appendChild: (child: MockElement) => MockElement;
        addEventListener: (ev: string, fn: (ev?: unknown) => void) => void;
        attachShadow: () => MockShadow;
        remove: () => void;
      }
      interface MockShadow {
        children: MockElement[];
        appendChild: (child: MockElement) => MockElement;
        replaceChildren: () => void;
        innerHTML?: string;
      }

      const makeMockElement = (tag: string): MockElement => {
        const el: MockElement = {
          tagName: tag.toUpperCase(),
          id: '',
          className: '',
          textContent: '',
          attrs: new Map(),
          children: [],
          listeners: new Map(),
          shadowRoot: null,
          setAttribute(k, v) {
            el.attrs.set(k, v);
          },
          getAttribute(k) {
            return el.attrs.get(k) ?? null;
          },
          appendChild(child) {
            el.children.push(child);
            return child;
          },
          addEventListener(ev, fn) {
            const arr = el.listeners.get(ev) ?? [];
            arr.push(fn);
            el.listeners.set(ev, arr);
          },
          attachShadow() {
            const shadow: MockShadow = {
              children: [],
              appendChild(child) {
                shadow.children.push(child);
                return child;
              },
              replaceChildren() {
                shadow.children = [];
              },
            };
            Object.defineProperty(shadow, 'innerHTML', {
              get() {
                return '';
              },
              set() {
                innerHtmlTouchedOnShadow = true;
                throw new Error(
                  'Checkout guard ShadowRoot must NEVER assign innerHTML'
                );
              },
            });
            el.shadowRoot = shadow;
            return shadow;
          },
          remove() {
            if (guardHostEl === el) guardHostEl = null;
          },
        };
        return el;
      };

      const csCartRow = makeValidCartRow(
        1,
        'iPhone 16 Pro 256GB',
        '/iPhone-16-Pro-256GB-i.100.201',
        '28.990.000₫'
      );
      const csLocalState: Record<string, unknown> = {
        checkoutGuardEnabled: true,
      };
      const csCatalogues = readLocaleCatalogues();
      const { formatCatalogueEntry: fmtCat } = await import('./i18n.js');

      let csPopstate: (() => void) | undefined;
      g.window = {
        location: {
          get href() {
            return csHref;
          },
          set href(v: string) {
            csHref = v;
          },
        },
        addEventListener: (ev: string, cb: () => void) => {
          if (ev === 'popstate') csPopstate = cb;
        },
      };
      g.document = {
        body: {
          appendChild: (el: MockElement) => {
            if (el.id === 'rate-vn-checkout-guard-host') guardHostEl = el;
            return el;
          },
        },
        getElementById: (id: string) =>
          id === 'rate-vn-checkout-guard-host' ? guardHostEl : null,
        createElement: (tag: string) => makeMockElement(tag),
        querySelectorAll: (sel: string) =>
          sel === '.cart-item' ? [csCartRow] : [],
        querySelector: () => null,
      };
      g.MutationObserver = class {
        observe() {}
      };
      g.requestAnimationFrame = (cb: () => unknown) => {
        csRafs.push(cb);
        return csRafs.length;
      };
      g.setTimeout = (() => 1) as unknown;
      g.clearTimeout = (() => {}) as unknown;
      g.chrome = {
        i18n: {
          getMessage: (key: string, subs?: string | string[]) => {
            const cat = csCatalogues[csUiLang];
            const entry = cat?.[key];
            return entry ? fmtCat(entry, subs) : '';
          },
        },
        storage: {
          local: {
            get: async () => ({ ...csLocalState }),
          },
          onChanged: {
            addListener: (
              fn: (c: Record<string, unknown>, a: string) => void
            ) => csStorageListeners.push(fn),
          },
        },
        runtime: {
          sendMessage: async (msg: Record<string, unknown>) => {
            csMessages.push(msg);
            if (msg.type === 'RATE_CHECKOUT_GUARD_LOOKUP') {
              return {
                ok: true,
                enabled: true,
                warnings: [
                  {
                    reason: 'cheaper_official',
                    itemTitle: '<img src=x onerror=alert(1)> iPhone 16 Pro',
                    cartUnitPriceVnd: 28_990_000,
                    referencePriceVnd: 27_490_000,
                    savingsVnd: 1_500_000,
                    savingsPct: 5.2,
                    markupPct: 0,
                    cheaperMerchantName: 'CellphoneS Official',
                    cheaperPlatform: 'CELLPHONES',
                    comparisonUrl: 'javascript:alert(1)',
                  },
                ],
              };
            }
            return { ok: true };
          },
        },
      };

      const flushCs = async () => {
        for (let i = 0; i < 6; i += 1) {
          while (csRafs.length) void csRafs.shift()!();
          await Promise.resolve();
        }
      };

      await import(
        new URL('./content/content-script.js?case=1876cs', import.meta.url).href
      );
      await flushCs();

      assert.equal(innerHtmlTouchedOnShadow, false);
      assert.ok(guardHostEl?.shadowRoot, 'Shadow DOM checkout banner rendered');
      const cardNode = guardHostEl!.shadowRoot!.children.find(
        (c) => c.className === 'guard-card'
      );
      assert.ok(cardNode);
      assert.equal(cardNode.getAttribute('role'), 'region');

      const findInTree = (
        node: MockElement,
        pred: (el: MockElement) => boolean
      ): MockElement | null => {
        if (pred(node)) return node;
        for (const ch of node.children) {
          const hit = findInTree(ch, pred);
          if (hit) return hit;
        }
        return null;
      };

      const itemTitleNode = findInTree(
        cardNode,
        (el) => el.className === 'guard-item-title'
      );
      assert.equal(
        itemTitleNode?.textContent,
        '<img src=x onerror=alert(1)> iPhone 16 Pro',
        'untrusted HTML in itemTitle is rendered inertly via textContent'
      );
      const itemBodyNode = findInTree(
        cardNode,
        (el) => el.className === 'guard-item-body'
      );
      assert.ok(
        itemBodyNode?.textContent.includes('1.500.000 ₫') &&
          itemBodyNode?.textContent.includes('5,2%'),
        `Vietnamese checkout banner must format dot-grouped VND and comma decimals, got: ${itemBodyNode?.textContent}`
      );
      const ctaLinkNode = findInTree(
        cardNode,
        (el) => el.className === 'guard-cta-link'
      );
      assert.equal(
        ctaLinkNode?.href,
        'https://rate.vn',
        'unsafe javascript: comparisonUrl must be neutralized to https://rate.vn'
      );

      // Clicking Dismiss removes banner and suppresses re-render on identical cart state.
      const dismissBtnNode = findInTree(
        cardNode,
        (el) => el.id === 'rate-checkout-guard-dismiss'
      );
      assert.ok(dismissBtnNode);
      dismissBtnNode.listeners.get('click')?.[0]?.();
      assert.equal(guardHostEl, null, 'dismiss button removes banner host');

      const msgCountAfterDismiss = csMessages.length;
      csPopstate?.();
      await flushCs();
      assert.equal(
        guardHostEl,
        null,
        'dismissed cart signature stays suppressed'
      );
      assert.equal(csMessages.length, msgCountAfterDismiss);

      // Re-enabling via storage.onChanged clears dismissal, re-renders, Escape dismisses, and opt-out removes.
      csStorageListeners[0]?.(
        { checkoutGuardEnabled: { newValue: true } },
        'local'
      );
      await flushCs();
      assert.ok(
        guardHostEl,
        'toggling checkoutGuardEnabled true re-evaluates cart'
      );
      const reRenderedCard = guardHostEl!.shadowRoot!.children.find(
        (c) => c.className === 'guard-card'
      );
      assert.ok(reRenderedCard);
      let escPrevented = false;
      reRenderedCard.listeners.get('keydown')?.[0]?.({
        key: 'Escape',
        preventDefault: () => {
          escPrevented = true;
        },
      });
      assert.equal(escPrevented, true, 'Escape keydown calls preventDefault');
      assert.equal(
        guardHostEl,
        null,
        'Escape keydown dismisses checkout banner'
      );

      csStorageListeners[0]?.(
        { checkoutGuardEnabled: { newValue: true } },
        'local'
      );
      await flushCs();
      assert.ok(guardHostEl);

      csStorageListeners[0]?.(
        { checkoutGuardEnabled: { newValue: false } },
        'local'
      );
      await flushCs();
      assert.equal(
        guardHostEl,
        null,
        'toggling checkoutGuardEnabled false immediately removes checkout banner'
      );
    } finally {
      for (const [key, desc] of savedCsGlobals) {
        if (desc) Object.defineProperty(g, key, desc);
        else delete g[key];
      }
    }

    // 7. Side Panel 1-click Pin Price Alert, <= 50 cap, prototype safety, cloud handoff URL & locale parity.
    assert.equal(MAX_PINNED_ALERTS, 50);
    assert.equal(computeDefaultAlertTargetVnd(25_990_000), 24_690_000);
    assert.equal(computeDefaultAlertTargetVnd(10_000), 10_000);
    assert.equal(computeDefaultAlertTargetVnd(Number.NaN), null);
    assert.equal(computeDefaultAlertTargetVnd(5_000), null);

    // Prototype-inherited properties and invalid slugs must be rejected.
    const protoInherited = Object.create({
      slug: 'iphone-16',
      productName: 'Inherited',
      categorySlug: 'smartphones',
      targetPriceVnd: 20_000_000,
      bestPriceAtPinVnd: 21_000_000,
      pinnedAt: '2026-11-23T00:00:00.000Z',
    });
    const sixtyRawAlerts = [
      protoInherited,
      {
        slug: '../admin',
        productName: 'Traversal',
        categorySlug: 'smartphones',
        targetPriceVnd: 20_000_000,
        bestPriceAtPinVnd: 21_000_000,
        pinnedAt: '2026-11-23T00:00:00.000Z',
      },
      {
        slug: '__proto__',
        productName: 'ProtoSlug',
        categorySlug: 'smartphones',
        targetPriceVnd: 20_000_000,
        bestPriceAtPinVnd: 21_000_000,
        pinnedAt: '2026-11-23T00:00:00.000Z',
      },
      ...Array.from({ length: 60 }, (_, idx) => ({
        slug: `iphone-model-${idx + 1}`,
        productName: `iPhone Model ${idx + 1}`,
        categorySlug: 'smartphones' as const,
        targetPriceVnd: 20_000_000 + idx * 10_000,
        bestPriceAtPinVnd: 21_000_000 + idx * 10_000,
        pinnedAt: '2026-11-23T00:00:00.000Z',
      })),
    ];
    const sanitizedFifty = sanitizePinnedAlerts(sixtyRawAlerts);
    assert.equal(
      sanitizedFifty.length,
      50,
      'sanitizePinnedAlerts must reject prototype/traversal entries and cap at <= 50 items'
    );
    assert.equal(sanitizedFifty[0]?.slug, 'iphone-model-1');

    const toggledFiftyFirst = togglePinnedAlert(sanitizedFifty, {
      slug: 'galaxy-s25-ultra',
      productName: 'Galaxy S25 Ultra',
      categorySlug: 'smartphones',
      targetPriceVnd: 27_500_000,
      bestPriceAtPinVnd: 29_000_000,
      pinnedAt: '2026-11-23T01:00:00.000Z',
    });
    assert.equal(toggledFiftyFirst.pinned, true);
    assert.equal(toggledFiftyFirst.alerts.length, 50);
    assert.equal(toggledFiftyFirst.alerts[0]?.slug, 'galaxy-s25-ultra');

    assert.equal(
      buildWatchlistEmailAlertUrl(
        'https://rate.vn',
        'iphone-16-pro-256gb',
        24_690_000,
        'vi'
      ),
      'https://rate.vn/vi/watchlist?add=iphone-16-pro-256gb&amp;target=24690000'
    );
    assert.equal(
      buildWatchlistEmailAlertUrl(
        'https://rate.vn',
        'iphone-16-pro-256gb',
        24_690_000,
        'en-US'
      ),
      'https://rate.vn/en/watchlist?add=iphone-16-pro-256gb&amp;target=24690000'
    );
    assert.equal(
      buildWatchlistEmailAlertUrl(
        'https://rate.vn',
        'iphone-16-pro-256gb',
        24_690_000,
        'cs-CZ'
      ),
      'https://rate.vn/vi/watchlist?add=iphone-16-pro-256gb&amp;target=24690000'
    );

    const renderedPinCardEn = renderPinnedAlertsCardHtml(
      [
        {
          slug: 'iphone-16-pro-256gb',
          productName: 'iPhone 16 Pro 256GB',
          categorySlug: 'smartphones',
          targetPriceVnd: 24_690_000,
          bestPriceAtPinVnd: 25_990_000,
          pinnedAt: '2026-11-23T01:00:00.000Z',
        },
      ],
      {
        apiBaseUrl: 'https://rate.vn',
        livePriceBySlug: new Map([['iphone-16-pro-256gb', 24_500_000]]),
        locale: 'en',
      }
    );
    assert.ok(
      renderedPinCardEn.includes(
        'href="https://rate.vn/en/watchlist?add=iphone-16-pro-256gb&amp;target=24690000"'
      ),
      'Pinned Alerts card must render 1-click localized watchlist ?add=&target= link'
    );
    assert.ok(renderedPinCardEn.includes('24,500,000 ₫'));

    // Interactive Side Panel integration check: pin button click, unpin button click, and #chk-checkout-guard rollback.
    const savedSpGlobals = ['chrome', 'document', 'fetch'].map(
      (k) => [k, Object.getOwnPropertyDescriptor(g, k)] as const
    );
    try {
      let spDomReady: (() => void) | undefined;
      const spStoredLocal: Record<string, unknown> = {
        apiBaseUrl: 'https://rate.vn',
        crowdContributeOptIn: false,
        crowdConsentVersion: 0,
        checkoutGuardEnabled: true,
        [PINNED_ALERTS_STORAGE_KEY]: [],
      };
      let pinToggleClickCb: (() => void) | undefined;
      let unpinRowClickCb: (() => void) | undefined;
      const pinBtnMock = {
        className: '',
        innerHTML: '',
        setAttribute() {},
        addEventListener(ev: string, cb: () => void) {
          if (ev === 'click') pinToggleClickCb = cb;
        },
      };
      const unpinBtnMock = {
        getAttribute: (n: string) =>
          n === 'data-unpin-slug' ? 'iphone-16-pro-256gb' : null,
        addEventListener(ev: string, cb: () => void) {
          if (ev === 'click') unpinRowClickCb = cb;
        },
      };
      const spRoot = {
        innerHTML: '',
        querySelector: () => null,
        querySelectorAll: (sel: string) =>
          sel === '[data-pin-alert-toggle="true"]' ? [pinBtnMock] : [],
      };
      const spPinnedSlot = {
        innerHTML: '',
        querySelectorAll: (sel: string) =>
          sel === '[data-unpin-slug]' &&
          spPinnedSlot.innerHTML.includes('data-unpin-slug')
            ? [unpinBtnMock]
            : [],
      };
      let chkGuardChangeCb: (() => Promise<void>) | undefined;
      const chkCheckoutGuardMock = {
        checked: true,
        addEventListener(ev: string, cb: () => Promise<void>) {
          if (ev === 'change') chkGuardChangeCb = cb;
        },
      };
      let failSettingsSave = false;

      g.fetch = async () => ({
        ok: true,
        json: async () => ({ ok: true, data: [] }),
      });
      g.chrome = {
        runtime: {
          sendMessage: async (msg: Record<string, unknown>) => {
            if (msg.type === 'RATE_SIDEPANEL_FETCH_FULL') {
              return {
                ok: true,
                settings: {
                  apiBaseUrl: 'https://rate.vn',
                  crowdContributeOptIn: false,
                  checkoutGuardEnabled: true,
                },
                signal: {
                  platform: 'shopee',
                  canonicalUrl: 'https://shopee.vn/iPhone-16-Pro-i.1.2',
                  externalItemId: '2',
                  externalShopId: '1',
                  title: 'iPhone 16 Pro 256GB',
                  selectedVariant: null,
                  price: 25_990_000,
                  originalPrice: null,
                  ratingStar: null,
                  ratingCount: null,
                },
                data: baseLookupFixture({
                  masterProduct: {
                    ...baseLookupFixture({}).masterProduct!,
                    slug: 'iphone-16-pro-256gb',
                  },
                  priceAssessment: {
                    ...baseLookupFixture({}).priceAssessment,
                    marketMinPrice: 25_990_000,
                  },
                }),
              };
            }
            if (msg.type === 'RATE_UPDATE_SETTINGS') {
              if (failSettingsSave) return { ok: false };
              if (typeof msg.checkoutGuardEnabled === 'boolean') {
                spStoredLocal.checkoutGuardEnabled = msg.checkoutGuardEnabled;
              }
              return {
                ok: true,
                settings: {
                  apiBaseUrl: 'https://rate.vn',
                  crowdContributeOptIn: false,
                  checkoutGuardEnabled: Boolean(
                    spStoredLocal.checkoutGuardEnabled
                  ),
                },
              };
            }
            return { ok: false };
          },
        },
        storage: {
          local: {
            get: async () => ({ ...spStoredLocal }),
            set: async (obj: Record<string, unknown>) => {
              Object.assign(spStoredLocal, obj);
            },
          },
          onChanged: { addListener() {} },
        },
      };
      g.document = {
        documentElement: {},
        title: '',
        querySelectorAll: () => [],
        getElementById: (id: string) => {
          if (id === 'panel-root') return spRoot;
          if (id === 'pinned-alerts-slot') return spPinnedSlot;
          if (id === 'chk-checkout-guard') return chkCheckoutGuardMock;
          return null;
        },
        addEventListener: (ev: string, cb: () => void) => {
          if (ev === 'DOMContentLoaded') spDomReady = cb;
        },
      };

      await import(
        new URL('./sidepanel/sidepanel.js?case=1876sp', import.meta.url).href
      );
      spDomReady!();
      await new Promise((r) => setTimeout(r, 20));

      assert.ok(
        spRoot.innerHTML.includes('data-pin-alert-toggle="true"'),
        'matched product card must render 1-click Pin Price Alert button'
      );
      assert.ok(pinToggleClickCb, 'pin button click listener attached');

      // Click Pin -> saves default 5%-below-best rounded to 10k (24,690,000 VND) and renders Pinned Alerts card
      pinToggleClickCb!();
      await new Promise((r) => setTimeout(r, 15));
      const savedPins = spStoredLocal[PINNED_ALERTS_STORAGE_KEY] as Array<{
        slug: string;
        targetPriceVnd: number;
      }>;
      assert.equal(savedPins.length, 1);
      assert.equal(savedPins[0]?.slug, 'iphone-16-pro-256gb');
      assert.equal(savedPins[0]?.targetPriceVnd, 24_690_000);
      assert.ok(
        spPinnedSlot.innerHTML.includes(
          'href="https://rate.vn/vi/watchlist?add=iphone-16-pro-256gb&amp;target=24690000"'
        ),
        'Pinned Alerts slot renders watchlist cloud handoff URL immediately on pin'
      );

      // Click Unpin inside Pinned Alerts slot -> removes item from storage and clears slot
      assert.ok(unpinRowClickCb);
      unpinRowClickCb!();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(
        (spStoredLocal[PINNED_ALERTS_STORAGE_KEY] as unknown[]).length,
        0
      );
      assert.equal(spPinnedSlot.innerHTML, '');

      // Toggle #chk-checkout-guard off -> persists false; failed update rolls checkbox back!
      chkCheckoutGuardMock.checked = false;
      await chkGuardChangeCb!();
      assert.equal(spStoredLocal.checkoutGuardEnabled, false);
      assert.equal(chkCheckoutGuardMock.checked, false);

      failSettingsSave = true;
      chkCheckoutGuardMock.checked = true;
      await chkGuardChangeCb!();
      assert.equal(
        chkCheckoutGuardMock.checked,
        false,
        'failed RATE_UPDATE_SETTINGS for checkoutGuardEnabled must roll checkbox back to lastConfirmedCheckoutGuard'
      );
    } finally {
      for (const [key, desc] of savedSpGlobals) {
        if (desc) Object.defineProperty(g, key, desc);
        else delete g[key];
      }
    }

    // 8. Locale key & placeholder parity across vi and en for all 14 #1876 keys + zero em/en-dashes.
    const required1876Keys = [
      'checkoutGuardRegionAria',
      'checkoutGuardTitle',
      'checkoutGuardDismiss',
      'checkoutGuardCheaperOfficial',
      'checkoutGuardMarkupTrap',
      'checkoutGuardCompareCta',
      'checkoutGuardToggleTitle',
      'checkoutGuardToggleBody',
      'pinAlertBtn',
      'unpinAlertBtn',
      'pinnedAlertsTitle',
      'pinnedAlertTargetVsLive',
      'pinnedAlertEmailCta',
      'pinnedAlertUnpinShort',
    ] as const;
    const allCats = readLocaleCatalogues();
    for (const key of required1876Keys) {
      for (const loc of ['vi', 'en'] as const) {
        const entry = allCats[loc][key];
        assert.ok(
          entry?.message,
          `missing ${key} in _locales/${loc}/messages.json`
        );
        assert.equal(
          /[\u2013\u2014]/.test(entry.message),
          false,
          `zero em/en-dashes allowed in ${loc}.${key}`
        );
      }
      assert.deepEqual(
        Object.keys(allCats.vi[key]?.placeholders ?? {}).sort(),
        Object.keys(allCats.en[key]?.placeholders ?? {}).sort(),
        `placeholder parity vi vs en on ${key}`
      );
    }

    // 9. Round-1 Adversarial Security & Race Regression Coverage (P1-1..3, P2-1..2, P3-1..3).
    // (a) looksLikePiiText catches word-adjacent VN phones, punctuated/2nd-@ emails, and cards while sparing Dell SKUs, EAN-13, and CPU GHz.
    for (const piiSample of [
      'Nguyen Van A - 0912 345 678',
      'Lien he 0912345678',
      '0912 345 678 Nguyen Van A',
      '(+84) 912.345.678',
      '+84 28 3822 1234',
      'Mua tai @Shopee - (buyer@example.com),',
      'Email:buyer@example.co.vn.',
      'Visa 4111 1111 1111 9999',
      'Amex 3782-822463-10005',
      '4111222233334444',
    ]) {
      assert.equal(
        looksLikePiiText(piiSample),
        true,
        `looksLikePiiText must flag PII sample: ${piiSample}`
      );
    }
    for (const benignProductSample of [
      'Laptop Dell Inspiron 15 3520 71027003',
      'Laptop Dell Vostro 15 3530 71043885',
      'Sony WH-1000XM5 (4548736132610)',
      'Laptop Intel Core i5-1235U@4.4GHz',
      'iPhone 16 Pro Max 256GB',
    ]) {
      assert.equal(
        looksLikePiiText(benignProductSample),
        false,
        `looksLikePiiText must spare legitimate product title: ${benignProductSample}`
      );
    }

    // (b) >256-char Shopee Vietnamese percent-encoded href, >256-char Tailwind line-through class,
    //     smartPhoneItem camelCase, promo aria-label, Comment node (nodeType 8), and nested .cart-item.recommend.
    const longPercentSlug = `/Dien-thoai-${'%E1%BB%87'.repeat(35)}-iPhone-16-Pro-Max-i.888999.777666`;
    assert.ok(longPercentSlug.length > 320);
    const longTailwindStrikeClass = `${'flex items-center justify-between text-xs font-medium '.repeat(6)}line-through`;
    assert.ok(longTailwindStrikeClass.length > 300);

    const commentNode = {
      nodeType: 8,
      nodeName: '#comment',
      textContent: ' 9 ',
    };
    const activePriceTextNode = {
      nodeType: 3,
      nodeValue: '27.990.000₫',
    };
    const crossedOutTailwindPrice = {
      tagName: 'SPAN',
      className: longTailwindStrikeClass,
      textContent: '34.990.000₫',
    };
    const validPriceWithComment = {
      tagName: 'SPAN',
      className: 'item-price',
      childNodes: [commentNode, activePriceTextNode],
    };
    const promoAnchor = {
      tagName: 'A',
      className: 'smartPhoneItemTitle',
      textContent: 'Laptop Dell Inspiron 15 3520 71027003',
      getAttribute: (n: string) => {
        if (n === 'href') return longPercentSlug;
        if (n === 'aria-label') return '[Tra gop 0%] Laptop Dell Inspiron 15';
        if (n === 'class') return 'smartPhoneItemTitle';
        return null;
      },
    };
    const outerValidRow: Record<string, unknown> = {
      tagName: 'DIV',
      className: 'cart-item smartPhoneItemCard',
    };
    const nestedUpsellChild = {
      tagName: 'DIV',
      className: 'cart-item recommend',
      parentElement: outerValidRow,
      querySelectorAll: () => [],
    };
    outerValidRow.querySelectorAll = (sel: string) => {
      if (sel === 'a[href]') return [promoAnchor];
      if (sel === '.item-price') {
        return [crossedOutTailwindPrice, validPriceWithComment];
      }
      return [];
    };

    const longTailwindPiiRow = {
      tagName: 'DIV',
      className: `${'px-4 py-2 border rounded-lg bg-white '.repeat(8)}shipping-address`,
      querySelectorAll: () => [promoAnchor, validPriceWithComment],
    };

    const edgeCartDoc = {
      querySelectorAll: (sel: string) =>
        sel === '.cart-item'
          ? [longTailwindPiiRow, outerValidRow, nestedUpsellChild]
          : [],
    } as unknown as Document;

    const edgeExtracted = extractCartLineItems(
      edgeCartDoc,
      'https://shopee.vn/cart'
    );
    assert.equal(edgeExtracted.length, 1);
    assert.equal(
      edgeExtracted[0]?.title,
      'Laptop Dell Inspiron 15 3520 71027003'
    );
    assert.ok(
      edgeExtracted[0]?.productUrl?.endsWith('-i.888999.777666'),
      'Shopee >256-char percent-encoded href must keep trailing -i.<shop>.<item>'
    );
    assert.equal(
      edgeExtracted[0]?.unitPriceVnd,
      27_990_000,
      'Tailwind >256-char line-through price and HTML Comment node must be ignored'
    );

    // (c) Side Panel pre-hydration Pin click preserves existing stored pinnedAlerts (zero data loss).
    const savedPreHydrateGlobals = ['chrome', 'document', 'fetch'].map(
      (k) => [k, Object.getOwnPropertyDescriptor(g, k)] as const
    );
    try {
      let preDomReady: (() => void) | undefined;
      let resolveDelayedLocalGet!: (val: Record<string, unknown>) => void;
      const delayedLocalGet = new Promise<Record<string, unknown>>((r) => {
        resolveDelayedLocalGet = r;
      });
      const preStoredLocal: Record<string, unknown> = {
        apiBaseUrl: 'https://rate.vn',
        crowdContributeOptIn: false,
        crowdConsentVersion: 0,
        checkoutGuardEnabled: true,
        [PINNED_ALERTS_STORAGE_KEY]: [
          {
            slug: 'galaxy-s25-ultra',
            productName: 'Galaxy S25 Ultra',
            categorySlug: 'smartphones',
            targetPriceVnd: 27_500_000,
            bestPriceAtPinVnd: 29_000_000,
            pinnedAt: '2026-11-23T00:00:00.000Z',
          },
        ],
      };
      let prePinClickCb: (() => void) | undefined;
      const prePinBtn = {
        className: '',
        innerHTML: '',
        setAttribute() {},
        addEventListener(ev: string, cb: () => void) {
          if (ev === 'click') prePinClickCb = cb;
        },
      };
      const preRoot = {
        innerHTML: '',
        querySelector: () => null,
        querySelectorAll: (sel: string) =>
          sel === '[data-pin-alert-toggle="true"]' ? [prePinBtn] : [],
      };
      const preSlot = { innerHTML: '', querySelectorAll: () => [] };

      g.fetch = async () => ({
        ok: true,
        json: async () => ({ ok: true, data: [] }),
      });
      g.chrome = {
        runtime: {
          sendMessage: async () => ({
            ok: true,
            settings: {
              apiBaseUrl: 'https://rate.vn',
              crowdContributeOptIn: false,
              checkoutGuardEnabled: true,
            },
            signal: {
              platform: 'shopee',
              canonicalUrl: 'https://shopee.vn/iPhone-16-Pro-i.1.2',
              externalItemId: '2',
              externalShopId: '1',
              title: 'iPhone 16 Pro 256GB',
              selectedVariant: null,
              price: 25_990_000,
              originalPrice: null,
              ratingStar: null,
              ratingCount: null,
            },
            data: baseLookupFixture({
              masterProduct: {
                ...baseLookupFixture({}).masterProduct!,
                slug: 'iphone-16-pro-256gb',
              },
            }),
          }),
        },
        storage: {
          local: {
            get: () => delayedLocalGet,
            set: async (obj: Record<string, unknown>) => {
              Object.assign(preStoredLocal, obj);
            },
          },
          onChanged: { addListener() {} },
        },
      };
      g.document = {
        documentElement: {},
        title: '',
        querySelectorAll: () => [],
        getElementById: (id: string) => {
          if (id === 'panel-root') return preRoot;
          if (id === 'pinned-alerts-slot') return preSlot;
          return null;
        },
        addEventListener: (ev: string, cb: () => void) => {
          if (ev === 'DOMContentLoaded') preDomReady = cb;
        },
      };

      await import(
        new URL('./sidepanel/sidepanel.js?case=1876prehydrate', import.meta.url)
          .href
      );
      preDomReady!();
      await new Promise((r) => setTimeout(r, 15));
      assert.ok(
        prePinClickCb,
        'panel rendered before storage.local.get resolved'
      );

      // User clicks Pin BEFORE storage.local.get resolves!
      prePinClickCb!();
      resolveDelayedLocalGet({ ...preStoredLocal });
      await new Promise((r) => setTimeout(r, 20));

      const mergedPins = preStoredLocal[PINNED_ALERTS_STORAGE_KEY] as Array<{
        slug: string;
      }>;
      assert.deepEqual(
        mergedPins.map((p) => p.slug),
        ['iphone-16-pro-256gb', 'galaxy-s25-ultra'],
        'pre-hydration Pin click must merge onto hydrated pinnedAlerts without wiping stored alerts'
      );
    } finally {
      for (const [key, desc] of savedPreHydrateGlobals) {
        if (desc) Object.defineProperty(g, key, desc);
        else delete g[key];
      }
    }

    console.log(
      '  ✅ [MV3 22-store checkout price-trap guard & 1-click Side Panel alert pin (#1876)] Verified'
    );
  }

  // --- DOS/Rate#1897 (8D.3): MV3 3.1 Side Panel VN/A Origin, Seller Channel Badges & 1-Click Combo Cart Bridge ---
  {
    const {
      EXTENSION_COMBO_MAX_ITEMS,
      EXTENSION_COMBO_MIN_ITEMS,
      PINNED_ALERTS_STORAGE_KEY,
      buildWatchlistComboCartUrl,
      extractValidPinnedComboSlugs,
      merchantTrustColor,
      renderOfferChannelBadgeHtml,
      renderOfferOriginBadgeHtml,
      renderOffersCardHtml,
      renderPinnedAlertsCardHtml,
    } = await import('./sidepanel/panel-view.js');
    const { formatCatalogueEntry } = await import('./i18n.js');

    assert.equal(EXTENSION_COMBO_MAX_ITEMS, 5);
    assert.equal(EXTENSION_COMBO_MIN_ITEMS, 2);

    // 1. Pure @repo/shared-data/rules imports & zero apps/web imports or zodiac/supabase bloat in sidepanel bundle.
    const panelViewSrc = fs.readFileSync(
      path.resolve(__dirname, 'sidepanel/panel-view.ts'),
      'utf8'
    );
    const sidepanelSrc = fs.readFileSync(
      path.resolve(__dirname, 'sidepanel/sidepanel.ts'),
      'utf8'
    );
    assert.ok(
      panelViewSrc.includes("from '@repo/shared-data/rules'"),
      'panel-view.ts must import rules strictly from @repo/shared-data/rules'
    );
    for (const src of [panelViewSrc, sidepanelSrc]) {
      const importLines = src
        .split('\n')
        .filter((line) => /\bfrom\s+['"]|\bimport\s*\(/.test(line))
        .join('\n');
      assert.equal(
        /apps\/web|rate-domain|supabase|\bzod\b/.test(importLines),
        false,
        'extension sidepanel modules must never import apps/web, zod, or supabase'
      );
    }

    const builtSidepanelPath = path.resolve(
      __dirname,
      '../dist/sidepanel/sidepanel.js'
    );
    if (fs.existsSync(builtSidepanelPath)) {
      const builtBundle = fs.readFileSync(builtSidepanelPath, 'utf8');
      assert.equal(
        builtBundle.includes('createClient') ||
          builtBundle.includes('ZodError'),
        false,
        'built sidepanel bundle must not pull in supabase or zod'
      );
    }

    // 2. Origin & Seller Channel Badges, Deduplication against officialBadgeHtml(), and Truthful High-Trust Indicator.
    const allCats1897 = readLocaleCatalogues();
    const make1897I18n = (locale: 'vi' | 'en') => ({
      getMessage: (name: string, subs?: string[]) => {
        const entry = allCats1897[locale][name];
        return entry ? formatCatalogueEntry(entry, subs ?? []) : '';
      },
    });
    const g = globalThis as Record<string, unknown>;
    const savedChromeDesc = Object.getOwnPropertyDescriptor(g, 'chrome');

    const makeOffer1897 = (
      id: string,
      overrides: Partial<ExtensionOfferItem> = {}
    ): ExtensionOfferItem => ({
      id,
      platform: 'shopee',
      title: 'iPhone 16 Pro Max 256GB',
      price_current: 28_990_000,
      price_original: null,
      rating_star: 4.9,
      rating_count: 100,
      historical_sold: 250,
      url: `https://shopee.vn/${id}-i.1.2`,
      availability: 'in_stock',
      merchant: {
        id: `m-${id}`,
        name: `Shop ${id}`,
        is_official: false,
        risk_score: 25,
        dosafe_risk_score: 5,
        review_risk_score: 25,
      },
      ...overrides,
    });

    try {
      const expectedByLocale = {
        vi: {
          vat: 'Ủy quyền VAT',
          mall: 'Official Mall',
          vna: 'VN/A',
          imported: 'Xách tay',
          highTrust: 'Tin cậy cao',
          officialGeneric: 'Chính hãng',
          combo3: 'Tối ưu giỏ combo (3 món đã ghim)',
          comboCapped: 'Tối ưu 5 món mới ghim nhất',
        },
        en: {
          vat: 'Authorized VAT',
          mall: 'Official Mall',
          vna: 'VN/A',
          imported: 'Imported',
          highTrust: 'High Trust',
          officialGeneric: 'Official',
          combo3: 'Optimize combo cart (3 pinned items)',
          comboCapped: 'Optimize 5 newest pinned items',
        },
      } as const;

      const { setUiLocale: resetUiLocale1897 } = await import('./i18n.js');
      resetUiLocale1897(null);
      for (const loc of ['vi', 'en'] as const) {
        g.chrome = { i18n: make1897I18n(loc) };
        const copy = expectedByLocale[loc];

        // (a) Direct VAT retail chain + VN/A + risk_score 4 (High Trust) + is_official: true -> deduplicated!
        const cpsOffer = makeOffer1897('cps', {
          platform: 'cellphones',
          title: 'Apple iPhone 16 Pro Max 256GB Chính hãng VN/A',
          url: 'https://cellphones.com.vn/iphone-16-pro-max.html',
          merchant: {
            id: 'm-cps',
            name: 'CellphoneS',
            is_official: true,
            risk_score: 4,
            dosafe_risk_score: 0,
            review_risk_score: 4,
          },
        });
        assert.equal(merchantTrustColor(cpsOffer.merchant), 'var(--green-text)');
        const cpsHtml = renderOffersCardHtml([cpsOffer], loc);
        assert.ok(
          cpsHtml.includes(copy.vat),
          `${loc}: CellphoneS shows VAT badge`
        );
        assert.ok(cpsHtml.includes(copy.vna), `${loc}: CellphoneS shows VN/A`);
        assert.ok(
          cpsHtml.includes(copy.highTrust),
          `${loc}: risk_score 4 (var(--green-text)) shows truthful high-trust indicator`
        );
        assert.equal(
          cpsHtml.includes(copy.officialGeneric),
          false,
          `${loc}: must deduplicate generic officialBadgeHtml() against VAT channel badge`
        );
        assert.equal(
          /Verified Safe|verified_safe|Gian hàng chuẩn an toàn/i.test(cpsHtml),
          false,
          `${loc}: must NEVER fabricate Verified Safe without server activeFakeDiscountCount`
        );

        // (b) Marketplace Official Mall + VN/A + boundary risk_score 19 -> no "Chính hãng Official Mall"
        const mallOffer = makeOffer1897('mall', {
          platform: 'shopee',
          title: 'iPhone 16 Pro Max 256GB VN/A',
          merchant: {
            id: 'm-mall',
            name: 'Apple Flagship Store',
            is_official: true,
            risk_score: 19,
            dosafe_risk_score: 0,
            review_risk_score: 19,
          },
        });
        const mallHtml = renderOffersCardHtml([mallOffer], loc);
        assert.ok(
          mallHtml.includes(copy.mall),
          `${loc}: Mall shows Official Mall`
        );
        assert.ok(mallHtml.includes(copy.vna), `${loc}: Mall shows VN/A`);
        assert.ok(
          mallHtml.includes(copy.highTrust),
          `${loc}: boundary risk_score 19 (var(--green-text)) shows high-trust`
        );
        assert.equal(
          mallHtml.includes(`${copy.officialGeneric} ${copy.mall}`) ||
            mallHtml.includes(`${copy.officialGeneric}<`) ||
            mallHtml.includes(`>${copy.officialGeneric}<`),
          false,
          `${loc}: must never duplicate generic official pill alongside Official Mall`
        );

        // (c) Parallel-import listing with risk_score 20 (var(--amber-text)) -> Xách tay only, NO high-trust, NO VN/A
        const importOffer = makeOffer1897('imp', {
          platform: 'shopee',
          title: 'iPhone 16 Pro Max 256GB LL/A Xách tay',
          merchant: {
            id: 'm-imp',
            name: 'Shop Tech Import HN',
            is_official: false,
            risk_score: 20,
            dosafe_risk_score: 10,
            review_risk_score: 20,
          },
        });
        assert.equal(merchantTrustColor(importOffer.merchant), 'var(--amber-text)');
        const impHtml = renderOffersCardHtml([importOffer], loc);
        assert.ok(
          impHtml.includes(copy.imported),
          `${loc}: shows imported badge`
        );
        assert.equal(impHtml.includes(copy.vna), false);
        assert.equal(impHtml.includes(copy.vat), false);
        assert.equal(impHtml.includes(copy.mall), false);
        assert.equal(
          impHtml.includes(copy.highTrust),
          false,
          `${loc}: risk_score 20 (var(--amber-text)) must NOT show high-trust`
        );

        // (d) Imported listing even with is_official: true -> downgraded to Xách tay, NO Official Mall / generic official pill
        const importedMallOffer = makeOffer1897('imp-mall', {
          platform: 'tiktok',
          title: 'iPhone 16 Bản Nhật J/A Xách tay',
          merchant: {
            id: 'm-imp-mall',
            name: 'Demo Mall',
            is_official: true,
            risk_score: null,
            dosafe_risk_score: null,
            review_risk_score: null,
          },
        });
        assert.equal(renderOfferChannelBadgeHtml(importedMallOffer), '');
        assert.ok(
          renderOfferOriginBadgeHtml(importedMallOffer).includes(copy.imported)
        );
        const importedMallHtml = renderOffersCardHtml([importedMallOffer], loc);
        assert.equal(importedMallHtml.includes(copy.mall), false);
        assert.equal(importedMallHtml.includes(copy.officialGeneric), false);
        assert.equal(importedMallHtml.includes(copy.highTrust), false);

        // (e) Official store with null risk_score -> Official Mall only, NO High Trust, NO VN/A when unknown
        const nullRiskMall = makeOffer1897('null-risk', {
          platform: 'lazada',
          title: 'Samsung Galaxy S25 Ultra 256GB',
          merchant: {
            id: 'm-null',
            name: 'Samsung Official Store',
            is_official: true,
            risk_score: null,
            dosafe_risk_score: null,
            review_risk_score: null,
          },
        });
        const nullRiskHtml = renderOffersCardHtml([nullRiskMall], loc);
        assert.ok(nullRiskHtml.includes(copy.mall));
        assert.equal(nullRiskHtml.includes(copy.vna), false);
        assert.equal(nullRiskHtml.includes(copy.imported), false);
        assert.equal(nullRiskHtml.includes(copy.highTrust), false);

        // 3. Combo Cart Optimizer URL builder & Pinned Alerts card CTA across locales.
        const makePin1897 = (slug: string, name?: string) => ({
          slug,
          productName: name ?? slug,
          categorySlug: 'smartphones' as const,
          targetPriceVnd: 20_000_000,
          bestPriceAtPinVnd: 21_500_000,
          pinnedAt: '2026-11-24T00:00:00.000Z',
        });

        const threePins = [
          makePin1897('iphone-16-pro-max-256gb', 'iPhone 16 Pro Max 256GB'),
          makePin1897('airpods-pro-2-usb-c', 'AirPods Pro 2 USB-C'),
          makePin1897('apple-watch-s10-42mm', 'Apple Watch Series 10 42mm'),
        ];
        const threeCardHtml = renderPinnedAlertsCardHtml(threePins, {
          apiBaseUrl: 'https://rate.vn',
          locale: loc,
        });
        assert.ok(
          threeCardHtml.includes(
            `href="https://rate.vn/${loc}/watchlist?items=iphone-16-pro-max-256gb,airpods-pro-2-usb-c,apple-watch-s10-42mm"`
          ),
          `${loc}: 3 pinned items must build localized combo bridge URL`
        );
        assert.ok(
          threeCardHtml.includes('data-combo-cart-bridge="true"'),
          `${loc}: combo CTA must have data-combo-cart-bridge`
        );
        assert.ok(
          threeCardHtml.includes('target="_blank" rel="noopener noreferrer"'),
          `${loc}: combo CTA must open safely in new tab`
        );
        assert.ok(
          threeCardHtml.includes(copy.combo3),
          `${loc}: expected localized 3-item CTA copy "${copy.combo3}"`
        );

        const sevenPins = Array.from({ length: 7 }, (_, i) =>
          makePin1897(`device-slug-${i + 1}`, `Device ${i + 1}`)
        );
        const sevenCardHtml = renderPinnedAlertsCardHtml(sevenPins, {
          apiBaseUrl: 'https://rate.vn',
          locale: loc,
        });
        assert.ok(
          sevenCardHtml.includes(
            `href="https://rate.vn/${loc}/watchlist?items=device-slug-1,device-slug-2,device-slug-3,device-slug-4,device-slug-5"`
          ),
          `${loc}: >5 pinned items must cap combo URL at 5 newest items`
        );
        assert.equal(sevenCardHtml.includes('device-slug-6'), true); // still shown in pinned list
        assert.equal(
          sevenCardHtml.includes(
            'items=device-slug-1,device-slug-2,device-slug-3,device-slug-4,device-slug-5,device-slug-6'
          ),
          false,
          `${loc}: 6th item must not appear in ?items= query`
        );
        assert.ok(
          sevenCardHtml.includes(copy.comboCapped),
          `${loc}: >5 pinned items must show capped copy "${copy.comboCapped}"`
        );
      }
    } finally {
      if (savedChromeDesc) Object.defineProperty(g, 'chrome', savedChromeDesc);
      else delete g.chrome;
    }

    // 4. Security & edge-case tests for buildWatchlistComboCartUrl / extractValidPinnedComboSlugs.
    assert.equal(buildWatchlistComboCartUrl('https://rate.vn', [], 'vi'), null);
    assert.equal(
      buildWatchlistComboCartUrl(
        'https://rate.vn',
        [{ slug: 'iphone-16' }],
        'vi'
      ),
      null,
      'single pinned item must not emit a combo URL'
    );
    assert.equal(
      buildWatchlistComboCartUrl(
        'https://rate.vn',
        [{ slug: 'iPhone-16' }, { slug: 'iphone-16' }],
        'vi'
      ),
      null,
      'case-insensitive duplicates collapsing to 1 unique slug must return null'
    );
    const protoComboObj = Object.create({ slug: 'inherited-slug' });
    assert.equal(
      buildWatchlistComboCartUrl(
        'https://rate.vn',
        [
          protoComboObj,
          { slug: '../admin' },
          { slug: '__proto__' },
          { slug: 'valid-one' },
        ],
        'vi'
      ),
      null,
      'prototype-inherited and invalid slugs must be filtered before >= 2 check'
    );
    assert.equal(
      buildWatchlistComboCartUrl(
        'https://evil.example.com/steal',
        [
          { slug: 'iphone-16\uD800' },
          { slug: 'IPHONE-16' },
          { slug: 'galaxy-s25' },
        ],
        'en-US\uDFFF'
      ),
      'https://rate.vn/en/watchlist?items=iphone-16,galaxy-s25',
      'untrusted apiBaseUrl falls back to https://rate.vn, lone surrogates stripped, case-insensitive dedupe preserved'
    );
    assert.equal(
      buildWatchlistComboCartUrl(
        'http://localhost:3000/',
        [{ slug: 'item-1' }, { slug: 'item-2' }],
        'cs-CZ'
      ),
      'http://localhost:3000/vi/watchlist?items=item-1,item-2'
    );
    assert.deepEqual(
      extractValidPinnedComboSlugs([
        { slug: 's1' },
        { slug: 'S1' },
        { slug: 's2' },
        { slug: 's3' },
        { slug: 's4' },
        { slug: 's5' },
        { slug: 's6' },
      ]),
      ['s1', 's2', 's3', 's4', 's5']
    );

    // Web Combo Cart contract parity: <= 120-char slug limit, UNSAFE_SLUG_TOKENS parity,
    // <= 1000-char joined ?items= limit, and CTA count coupling against eligible slugs.
    const exact120Slug = `p-${'a'.repeat(118)}`;
    const over120Slug = `p-${'a'.repeat(119)}`;
    assert.equal(exact120Slug.length, 120);
    assert.equal(over120Slug.length, 121);
    assert.deepEqual(
      extractValidPinnedComboSlugs([
        { slug: over120Slug },
        { slug: 'none' },
        { slug: 'na' },
        { slug: 'hasOwnProperty' },
        { slug: 'toLocaleString' },
        { slug: 'isPrototypeOf' },
        { slug: exact120Slug },
        { slug: 'valid-second-slug' },
      ]),
      [exact120Slug, 'valid-second-slug'],
      'combo slug extractor must drop >120-char slugs and web UNSAFE_SLUG_TOKENS'
    );
    assert.equal(
      buildWatchlistComboCartUrl(
        'https://rate.vn',
        [
          { slug: over120Slug },
          { slug: 'none' },
          { slug: 'valid-second-slug' },
        ],
        'vi'
      ),
      null,
      'fewer than 2 web-combo-eligible slugs must return null'
    );
    const mixedPinCard = renderPinnedAlertsCardHtml(
      [
        {
          slug: over120Slug,
          productName: 'Very Long Slug Product',
          categorySlug: 'smartphones',
          targetPriceVnd: 20_000_000,
          bestPriceAtPinVnd: 21_000_000,
          pinnedAt: '2026-11-24T00:00:00.000Z',
        },
        {
          slug: 'iphone-16-pro-256gb',
          productName: 'iPhone 16 Pro 256GB',
          categorySlug: 'smartphones',
          targetPriceVnd: 24_690_000,
          bestPriceAtPinVnd: 25_990_000,
          pinnedAt: '2026-11-24T00:00:00.000Z',
        },
        {
          slug: 'airpods-pro-2-usb-c',
          productName: 'AirPods Pro 2 USB-C',
          categorySlug: 'earbuds',
          targetPriceVnd: 5_200_000,
          bestPriceAtPinVnd: 5_490_000,
          pinnedAt: '2026-11-24T00:00:00.000Z',
        },
      ],
      { apiBaseUrl: 'https://rate.vn', locale: 'vi' }
    );
    assert.ok(
      mixedPinCard.includes(
        'href="https://rate.vn/vi/watchlist?items=iphone-16-pro-256gb,airpods-pro-2-usb-c"'
      ),
      'combo bridge URL must exclude >120-char slug'
    );
    assert.ok(
      mixedPinCard.includes('Tối ưu giỏ combo (2 món đã ghim)'),
      'combo CTA count must match eligible URL slugs (2), not raw pinned alerts (3)'
    );

    const singlePinCard = renderPinnedAlertsCardHtml(
      [
        {
          slug: 'iphone-16-pro-256gb',
          productName: 'iPhone 16 Pro 256GB',
          categorySlug: 'smartphones',
          targetPriceVnd: 24_690_000,
          bestPriceAtPinVnd: 25_990_000,
          pinnedAt: '2026-11-24T00:00:00.000Z',
        },
      ],
      { apiBaseUrl: 'https://rate.vn', locale: 'vi' }
    );
    assert.equal(
      singlePinCard.includes('data-combo-cart-bridge'),
      false,
      '1 pinned item must not render the combo optimizer CTA'
    );

    // 5. Interactive Side Panel combo bridge integration: 1 -> 2 pinned alerts shows bridge, unpin back to 1 removes it.
    const savedComboGlobals = ['chrome', 'document', 'fetch'].map(
      (k) => [k, Object.getOwnPropertyDescriptor(g, k)] as const
    );
    try {
      let spDomReady: (() => void) | undefined;
      const spStoredLocal: Record<string, unknown> = {
        apiBaseUrl: 'https://rate.vn',
        crowdContributeOptIn: false,
        crowdConsentVersion: 0,
        checkoutGuardEnabled: true,
        [PINNED_ALERTS_STORAGE_KEY]: [
          {
            slug: 'airpods-pro-2-usb-c',
            productName: 'AirPods Pro 2 USB-C',
            categorySlug: 'earbuds',
            targetPriceVnd: 5_200_000,
            bestPriceAtPinVnd: 5_490_000,
            pinnedAt: '2026-11-24T00:00:00.000Z',
          },
        ],
      };
      let pinToggleClickCb: (() => void) | undefined;
      let unpinClickCb: (() => void) | undefined;
      const pinBtnMock = {
        className: '',
        innerHTML: '',
        setAttribute() {},
        addEventListener(ev: string, cb: () => void) {
          if (ev === 'click') pinToggleClickCb = cb;
        },
      };
      const unpinBtnMock = {
        getAttribute: (n: string) =>
          n === 'data-unpin-slug' ? 'iphone-16-pro-max-256gb' : null,
        addEventListener(ev: string, cb: () => void) {
          if (ev === 'click') unpinClickCb = cb;
        },
      };
      const spRoot = {
        innerHTML: '',
        querySelector: () => null,
        querySelectorAll: (sel: string) =>
          sel === '[data-pin-alert-toggle="true"]' ? [pinBtnMock] : [],
      };
      const spPinnedSlot = {
        innerHTML: '',
        querySelectorAll: (sel: string) =>
          sel === '[data-unpin-slug]' &&
          spPinnedSlot.innerHTML.includes('iphone-16-pro-max-256gb')
            ? [unpinBtnMock]
            : [],
      };

      g.fetch = async () => ({
        ok: true,
        json: async () => ({ ok: true, data: [] }),
      });
      g.chrome = {
        runtime: {
          sendMessage: async (msg: Record<string, unknown>) => {
            if (msg.type === 'RATE_SIDEPANEL_FETCH_FULL') {
              return {
                ok: true,
                settings: {
                  apiBaseUrl: 'https://rate.vn',
                  crowdContributeOptIn: false,
                  checkoutGuardEnabled: true,
                },
                signal: {
                  platform: 'cellphones',
                  canonicalUrl:
                    'https://cellphones.com.vn/iphone-16-pro-max.html',
                  externalItemId: 'iphone-16-pro-max',
                  externalShopId: null,
                  title: 'iPhone 16 Pro Max 256GB Chính hãng VN/A',
                  selectedVariant: null,
                  price: 28_990_000,
                  originalPrice: null,
                  ratingStar: null,
                  ratingCount: null,
                },
                data: {
                  matchStatus: 'exact_listing',
                  platform: 'cellphones',
                  canonicalUrl: null,
                  detectedStorageGb: 256,
                  isAccessoryOrPart: false,
                  accessoryReason: null,
                  variantCandidates: [],
                  masterProduct: {
                    id: 'mp-1897',
                    slug: 'iphone-16-pro-max-256gb',
                    name: 'iPhone 16 Pro Max 256GB',
                    brand: 'Apple',
                    model: 'iPhone 16 Pro Max',
                    storage_gb: 256,
                    ram_gb: 8,
                    min_price: 28_990_000,
                    max_price: 30_990_000,
                    merchant_count: 2,
                    average_rating: 4.9,
                    user_rating_weighted: 4.9,
                    expert_rating: null,
                    authentic_review_count: 10,
                    total_reviews: 12,
                  },
                  matchedOffer: null,
                  topCheaperOffers: [],
                  allOffers: [
                    makeOffer1897('cps', {
                      platform: 'cellphones',
                      title: 'iPhone 16 Pro Max 256GB Chính hãng VN/A',
                      url: 'https://cellphones.com.vn/iphone-16-pro-max.html',
                      price_current: 28_990_000,
                      merchant: {
                        id: 'm-cps',
                        name: 'CellphoneS',
                        is_official: true,
                        risk_score: 4,
                        dosafe_risk_score: 0,
                        review_risk_score: 4,
                      },
                    }),
                  ],
                  merchantProfile: null,
                  reviewSummary: null,
                  priceHistory: null,
                  categorySlug: 'smartphones',
                  compareUrl: '/compare?category=smartphones',
                  productDetailUrl: '/smartphones/iphone-16-pro-max-256gb',
                  priceAssessment: {
                    verdict: 'fair_market_price',
                    badgeLabel: 'Fair',
                    explanation: 'Fair',
                    observedPrice: 28_990_000,
                    observedOriginalPrice: null,
                    claimedDiscountPct: 0,
                    vsMarketMedianPct: 0,
                    marketMinPrice: 28_990_000,
                    marketMedianPrice: 29_990_000,
                    marketMaxPrice: 30_990_000,
                    historicalMinPrice: 28_990_000,
                    historicalMaxPrice: 31_990_000,
                    cheaperOfferCount: 0,
                    maxSavingsAmount: 0,
                  },
                } satisfies ExtensionLookupData,
              };
            }
            return { ok: false };
          },
        },
        storage: {
          local: {
            get: async () => ({ ...spStoredLocal }),
            set: async (obj: Record<string, unknown>) => {
              Object.assign(spStoredLocal, obj);
            },
          },
          onChanged: { addListener() {} },
        },
      };
      g.document = {
        documentElement: {},
        title: '',
        querySelectorAll: () => [],
        getElementById: (id: string) => {
          if (id === 'panel-root') return spRoot;
          if (id === 'pinned-alerts-slot') return spPinnedSlot;
          return null;
        },
        addEventListener: (ev: string, cb: () => void) => {
          if (ev === 'DOMContentLoaded') spDomReady = cb;
        },
      };

      await import(
        new URL('./sidepanel/sidepanel.js?case=1897combo', import.meta.url).href
      );
      spDomReady!();
      await new Promise((r) => setTimeout(r, 20));

      assert.ok(
        spRoot.innerHTML.includes('Ủy quyền VAT') &&
          spRoot.innerHTML.includes('VN/A') &&
          spRoot.innerHTML.includes('Tin cậy cao'),
        'sidepanel offer card must display VAT channel, VN/A origin, and High Trust badges'
      );
      assert.equal(
        spPinnedSlot.innerHTML.includes('data-combo-cart-bridge'),
        false,
        '1 hydrated pinned alert must not show combo bridge yet'
      );

      // Pin 2nd product -> immediately renders 2-item combo cart URL
      pinToggleClickCb!();
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(
        spPinnedSlot.innerHTML.includes(
          'href="https://rate.vn/vi/watchlist?items=iphone-16-pro-max-256gb,airpods-pro-2-usb-c"'
        ),
        'pinning 2nd alert must render 1-click combo cart bridge URL'
      );

      // Unpin back to 1 item -> combo bridge disappears
      assert.ok(unpinClickCb);
      unpinClickCb!();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(
        spPinnedSlot.innerHTML.includes('data-combo-cart-bridge'),
        false,
        'unpinning down to 1 alert must hide combo bridge CTA'
      );
    } finally {
      for (const [key, desc] of savedComboGlobals) {
        if (desc) Object.defineProperty(g, key, desc);
        else delete g[key];
      }
    }

    // 6. Locale key & placeholder parity across vi/en for all 7 #1897 keys + zero em/en-dashes + manifest permissions unchanged.
    const manifest1897 = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../manifest.json'), 'utf8')
    ) as { permissions?: string[] };
    assert.deepEqual(
      manifest1897.permissions,
      ['storage', 'sidePanel'],
      'manifest.json must keep strictly storage + sidePanel permissions for #1897'
    );
    const required1897Keys = [
      'offerChannelAuthorizedVat',
      'offerChannelOfficialMall',
      'offerOriginOfficialVna',
      'offerOriginImported',
      'offerHighTrust',
      'pinnedAlertsComboCta',
      'pinnedAlertsComboCtaCapped',
    ] as const;
    const cats1897 = readLocaleCatalogues();
    for (const key of required1897Keys) {
      for (const loc of ['vi', 'en'] as const) {
        const entry = cats1897[loc][key];
        assert.ok(
          entry?.message,
          `missing ${key} in _locales/${loc}/messages.json`
        );
        assert.equal(
          /[\u2013\u2014]/.test(entry.message),
          false,
          `zero em/en-dashes allowed in ${loc}.${key}`
        );
      }
      assert.deepEqual(
        Object.keys(cats1897.vi[key]?.placeholders ?? {}).sort(),
        Object.keys(cats1897.en[key]?.placeholders ?? {}).sort(),
        `placeholder parity vi vs en on ${key}`
      );
    }

    console.log(
      '  ✅ [MV3 3.1 Side Panel VN/A origin, seller channel badges & 1-click combo cart bridge (#1897)] Verified'
    );
  }

  // --- DOS/Rate#2092: 33 canonical categories, organization suppression, PCT pricing & 5-star scores ---
  {
    const { ALL_CANONICAL_CATEGORY_SLUGS } =
      await import('../../web/src/lib/rate-domain-core.js');
    const { RATE_ROUTES } = await import('@repo/shared-data');
    const { CANONICAL_CATEGORY_SLUGS } = await import('./types.js');
    const {
      formatSafeExtensionPrice,
      isOrganizationEntity,
      isValidExtensionPrice,
      resolveLookupPriceCurrency,
    } = await import('./security-guards.js');
    const {
      renderOffersCardHtml,
      renderPinnedAlertsCardHtml,
      renderVariantPickerHtml,
      resolveLookupBestPriceVnd,
      sanitizePinnedAlerts,
    } = await import('./sidepanel/panel-view.js');
    const { verdictTexts } = await import('./verdict-display.js');
    const { formatCatalogueEntry } = await import('./i18n.js');

    // 1. Exact parity against ALL_CANONICAL_CATEGORY_SLUGS (36 categories) and @repo/shared-data RATE_ROUTES
    assert.equal(CANONICAL_CATEGORY_SLUGS.length, 38);
    assert.deepEqual(
      [...CANONICAL_CATEGORY_SLUGS],
      [...ALL_CANONICAL_CATEGORY_SLUGS],
      'Extension CANONICAL_CATEGORY_SLUGS must match web ALL_CANONICAL_CATEGORY_SLUGS'
    );
    const sharedRoutePaths = new Set<string>(Object.values(RATE_ROUTES));
    for (const slug of ALL_CANONICAL_CATEGORY_SLUGS) {
      assert.ok(
        sharedRoutePaths.has(`/${slug}`),
        `RATE_ROUTES must contain /${slug}`
      );
    }

    // 2. Locale key parity across vi/en for all 33 category names + non-storage variant titles + neutral insufficient_history
    const cats2092 = readLocaleCatalogues();
    const expectedCategoryMsgKeys = [
      'categorySmartphones',
      'categoryTablets',
      'categoryLaptops',
      'categorySmartwatches',
      'categoryEarbuds',
      'categoryTvs',
      'categoryAirConditioners',
      'categoryRefrigerators',
      'categoryWashingMachines',
      'categoryAirPurifiers',
      'categoryBankSavings',
      'categoryInternetTelecom',
      'categorySupplements',
      'categoryCosmetics',
      'categoryMotherBaby',
      'categoryRestaurants',
      'categoryCafes',
      'categoryHotels',
      'categoryHomestays',
      'categoryDentalClinics',
      'categoryGymsFitness',
      'categorySpasAesthetics',
      'categoryEnglishCenters',
      'categoryCreditCards',
      'categoryMonitors',
      'categoryCameras',
      'categoryVpsHosting',
      'categoryRealEstateProjects',
      'categoryRealEstateDevelopers',
      'categoryRealEstateContractors',
      'categoryPropertyManagement',
      'categoryChains',
      'categoryBanks',
      'categoryBankBranches',
      'categoryHostingProviders',
      'categoryTelecomProviders',
      'variantPickerTitlePlans',
      'variantPickerTitleOptions',
    ] as const;
    for (const key of expectedCategoryMsgKeys) {
      for (const loc of ['vi', 'en'] as const) {
        const entry = cats2092[loc][key];
        assert.ok(
          entry?.message,
          `Missing ${key} in _locales/${loc}/messages.json`
        );
        assert.equal(
          /[\u2013\u2014]/.test(entry.message),
          false,
          `Zero em/en-dashes allowed in ${loc}.${key}`
        );
      }
    }
    for (const loc of ['vi', 'en'] as const) {
      const msg =
        cats2092[loc].verdictExplanation_insufficient_history?.message ?? '';
      assert.ok(msg.length > 0);
      assert.equal(
        /(?:storage version|phiên bản bộ nhớ)/i.test(msg),
        false,
        `${loc}.verdictExplanation_insufficient_history must avoid storage-variant wording`
      );
    }

    // 3. Pinned alerts preserve all 36 canonical categories without coercing to smartphones
    const pinInputAll33 = ALL_CANONICAL_CATEGORY_SLUGS.map((slug, idx) => ({
      slug: `item-${slug}-${idx}`,
      productName: `Item ${slug}`,
      categorySlug: slug,
      targetPriceVnd: 1_500_000,
      bestPriceAtPinVnd: 1_600_000,
      pinnedAt: '2026-12-01T00:00:00.000Z',
    }));
    const sanitizedAll33 = sanitizePinnedAlerts(pinInputAll33);
    assert.equal(sanitizedAll33.length, 38);
    for (let i = 0; i < ALL_CANONICAL_CATEGORY_SLUGS.length; i += 1) {
      const slug = ALL_CANONICAL_CATEGORY_SLUGS[i]!;
      assert.equal(sanitizedAll33[i]!.categorySlug, slug);
      const renderedPin = renderPinnedAlertsCardHtml([sanitizedAll33[i]!], {
        apiBaseUrl: 'https://rate.vn',
        locale: 'en',
      });
      assert.ok(
        renderedPin.includes(
          `href="https://rate.vn/${slug}/item-${slug}-${i}"`
        ),
        `Pinned alert link for ${slug} must not coerce to /smartphones/`
      );
    }

    // 4. PCT formatting (no ₫ appended) across formatter, verdictTexts, offers, and variant picker
    assert.equal(
      formatSafeExtensionPrice(5.4, { currency: 'PCT', locale: 'vi' }),
      '5,4%'
    );
    assert.equal(
      formatSafeExtensionPrice(5.4, { currency: 'PCT', locale: 'en' }),
      '5.4%'
    );
    assert.equal(isValidExtensionPrice(0.45, 'PCT'), true);
    assert.equal(isValidExtensionPrice(5_000_000, 'PCT'), false);

    const g2092 = globalThis as Record<string, unknown>;
    const savedGlobals2092 = ['chrome', 'document', 'fetch'].map(
      (k) => [k, Object.getOwnPropertyDescriptor(g2092, k)] as const
    );
    try {
      let activeLocale2092: 'vi' | 'en' = 'en';
      g2092.chrome = {
        i18n: {
          getMessage: (key: string, subs?: string | string[]) => {
            const entry = cats2092[activeLocale2092][key];
            if (!entry) return '';
            const list = Array.isArray(subs)
              ? subs
              : subs !== undefined
                ? [subs]
                : [];
            return formatCatalogueEntry(entry, list);
          },
        },
      };

      const pctLookup = {
        matchStatus: 'canonical_model' as const,
        platform: null,
        canonicalUrl: null,
        detectedStorageGb: null,
        isAccessoryOrPart: false,
        accessoryReason: null,
        variantCandidates: [
          {
            storageGb: null,
            label: '12 tháng',
            slug: 'vcb-12m',
            minPrice: 5.4,
            maxPrice: 5.4,
          },
          {
            storageGb: null,
            label: '24 tháng',
            slug: 'vcb-24m',
            minPrice: 5.8,
            maxPrice: 5.8,
          },
        ],
        priceAssessment: {
          verdict: 'genuine_deal' as const,
          badgeLabel: 'Giá Tốt Thực Sự',
          explanation: 'Giá tốt',
          messageKey: 'genuine_deal',
          messageParams: { effectivePrice: 5.8, marketMedianPrice: 5.2 },
          currency: 'PCT' as const,
          observedPrice: 5.8,
          observedOriginalPrice: null,
          claimedDiscountPct: 0,
          vsMarketMedianPct: 11.5,
          marketMinPrice: 4.9,
          marketMedianPrice: 5.2,
          marketMaxPrice: 5.8,
          historicalMinPrice: 4.8,
          historicalMaxPrice: 6.0,
          cheaperOfferCount: 0,
          maxSavingsAmount: 0,
        },
        masterProduct: {
          id: 'mp-pct',
          slug: 'vietcombank-savings',
          name: 'Vietcombank Savings',
          brand: 'Vietcombank',
          model: 'Savings',
          storage_gb: null,
          ram_gb: null,
          min_price: 4.9,
          max_price: 5.8,
          merchant_count: 2,
          average_rating: 4.5,
          user_rating_weighted: 4.5,
          expert_rating: null,
          authentic_review_count: 10,
          total_reviews: 12,
        },
        matchedOffer: null,
        topCheaperOffers: [],
        allOffers: [
          {
            id: 'off-pct',
            platform: 'tiki',
            title: 'Gói 12 tháng',
            currency: 'PCT',
            price_current: 5.4,
            price_original: null,
            rating_star: 4.6,
            rating_count: 10,
            historical_sold: 0,
            url: 'https://tiki.vn/p123.html',
            merchant: {
              id: 'm-pct',
              name: 'Vietcombank',
              is_official: true,
              risk_score: 5,
              dosafe_risk_score: 2,
              review_risk_score: 5,
            },
          },
        ],
        merchantProfile: null,
        reviewSummary: null,
        priceHistory: null,
        categorySlug: 'bank-savings' as const,
        entityType: 'service' as const,
        currency: 'PCT' as const,
        compareUrl: '/compare?cat=bank-savings&slugs=vietcombank-savings',
        productDetailUrl: '/bank-savings/vietcombank-savings',
      } satisfies ExtensionLookupData;

      assert.equal(resolveLookupPriceCurrency(pctLookup), 'PCT');
      assert.equal(resolveLookupBestPriceVnd(pctLookup, null), null);
      const pctVerdictEn = verdictTexts(
        pctLookup.priceAssessment,
        resolveLookupPriceCurrency(pctLookup)
      );
      assert.ok(pctVerdictEn.explanation.includes('5.8%'));
      assert.ok(pctVerdictEn.explanation.includes('5.2%'));
      assert.equal(pctVerdictEn.explanation.includes('₫'), false);

      const pctOffersHtml = renderOffersCardHtml(
        pctLookup.allOffers,
        'en',
        'PCT'
      );
      assert.ok(pctOffersHtml.includes('5.4%'));
      assert.equal(pctOffersHtml.includes('₫'), false);

      const pctPickerHtml = renderVariantPickerHtml(pctLookup, 'en');
      assert.ok(pctPickerHtml.includes('Choose the Plan You Are Viewing'));
      assert.ok(pctPickerHtml.includes('(5.4%)'));
      assert.equal(pctPickerHtml.includes('Storage'), false);
      assert.equal(pctPickerHtml.includes('₫'), false);

      const tvPickerHtml = renderVariantPickerHtml(
        {
          ...pctLookup,
          categorySlug: 'tvs',
          currency: 'VND',
          priceAssessment: { ...pctLookup.priceAssessment, currency: 'VND' },
          allOffers: [],
          variantCandidates: [
            {
              storageGb: null,
              label: '55 inch',
              slug: 'tv-55',
              minPrice: 12_990_000,
              maxPrice: 14_990_000,
            },
            {
              storageGb: null,
              label: '65 inch',
              slug: 'tv-65',
              minPrice: 16_990_000,
              maxPrice: 18_990_000,
            },
          ],
        },
        'en'
      );
      assert.ok(tvPickerHtml.includes('Choose the Option You Are Viewing'));
      assert.equal(tvPickerHtml.includes('Storage'), false);

      // 5. Organization detection & sidepanel integration (32 categories, Deal Radar, organization suppression, 5-star scores)
      assert.equal(
        isOrganizationEntity({
          entityType: 'organization',
          categorySlug: 'real-estate-developers',
        }),
        true
      );
      assert.equal(
        isOrganizationEntity({
          entityType: null,
          categorySlug: 'property-management',
        }),
        true
      );
      assert.equal(
        isOrganizationEntity({
          entityType: 'place',
          categorySlug: 'real-estate-projects',
        }),
        false
      );

      let spDomReady2092: (() => void) | undefined;
      let activeLookup2092: ExtensionLookupData = {
        ...pctLookup,
        categorySlug: 'tvs',
        entityType: 'product',
        currency: 'VND',
        masterProduct: {
          ...pctLookup.masterProduct!,
          slug: 'lg-oled-c4-55',
          name: 'LG OLED C4 55 inch',
        },
        variantCandidates: [],
        allOffers: [],
        priceHistory: {
          lowestEverPrice: 24_990_000,
          highestEverPrice: 31_990_000,
          currentMinPrice: 25_990_000,
          points: [
            {
              id: 'p1',
              product_id: 'mp-tv',
              merchant_name: 'Shop A',
              platform: 'shopee',
              price: 26_990_000,
              price_original: null,
              recorded_at: '2026-11-01',
            },
            {
              id: 'p2',
              product_id: 'mp-tv',
              merchant_name: 'Shop A',
              platform: 'shopee',
              price: 25_990_000,
              price_original: null,
              recorded_at: '2026-11-15',
            },
          ],
        },
        compareUrl: null,
        productDetailUrl: null,
        leaderboardUrl: null,
        leaderboardStandings: [
          {
            criterion: 'combined',
            rank: 1,
            totalInCategory: 14,
            score5: 4.7,
            score10: 9.4,
            categorySlug: 'tvs',
          },
          {
            criterion: 'screen',
            rank: 1,
            totalInCategory: 14,
            score5: 4.9,
            score10: 9.8,
            categorySlug: 'tvs',
          },
        ],
        priceAssessment: {
          ...pctLookup.priceAssessment,
          currency: 'VND',
          observedPrice: 25_990_000,
          marketMinPrice: 25_990_000,
          marketMedianPrice: 27_990_000,
          marketMaxPrice: 29_990_000,
        },
      };
      const radarUrls2092: string[] = [];
      const merchantUrls2092: string[] = [];
      const root2092 = {
        innerHTML: '',
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      const radarSlot2092 = { innerHTML: '' };
      const merchantSlot2092 = { innerHTML: '' };
      const spStorageListeners2092: Array<
        (c: Record<string, unknown>, a: string) => void
      > = [];

      g2092.fetch = async (url: unknown) => {
        const u = String(url);
        if (u.includes('/api/v1/rate/deals')) {
          radarUrls2092.push(u);
          return {
            ok: true,
            json: async () => ({
              ok: true,
              data: {
                genuineDeals: [
                  {
                    id: 'deal-pct',
                    verdict: 'genuine_deal',
                    verdictBadgeVi: 'Giá tốt',
                    productSlug: 'vcb-12m',
                    productName: 'VCB 12M',
                    categorySlug: 'bank-savings',
                    productHref: '/bank-savings/vcb-12m',
                    platform: 'web',
                    merchantName: 'VCB',
                    offerUrl: 'https://rate.vn/bank-savings/vcb-12m',
                    currency: '',
                    priceCurrent: 5.4,
                    priceOriginal: null,
                    savingsVsMedianVnd: 0.4,
                    savingsVsMedianPct: 7.4,
                    fakeMarkupPct: 0,
                    explanationVi: 'Tốt',
                  },
                ],
                fakeSaleTraps: [],
                priceSpreadLeaders: [],
              },
            }),
          };
        }
        if (u.includes('/api/v1/rate/merchants')) {
          merchantUrls2092.push(u);
          return { ok: true, json: async () => ({ ok: true, data: [] }) };
        }
        return { ok: true, json: async () => ({ ok: true, data: [] }) };
      };
      g2092.chrome = {
        i18n: {
          getMessage: (key: string, subs?: string | string[]) => {
            const entry = cats2092[activeLocale2092][key];
            if (!entry) return '';
            const list = Array.isArray(subs)
              ? subs
              : subs !== undefined
                ? [subs]
                : [];
            return formatCatalogueEntry(entry, list);
          },
        },
        runtime: {
          sendMessage: async (msg: Record<string, unknown>) => {
            if (msg.type === 'RATE_SIDEPANEL_FETCH_FULL') {
              return {
                ok: true,
                settings: {
                  apiBaseUrl: DEFAULT_API_BASE_URL,
                  crowdContributeOptIn: false,
                },
                signal: {
                  platform: 'dienmayxanh',
                  canonicalUrl: 'https://www.dienmayxanh.com/tivi/lg-oled-c4',
                  externalItemId: 'lg-oled-c4',
                  externalShopId: null,
                  title: 'LG OLED C4 55 inch',
                  selectedVariant: null,
                  price: 25_990_000,
                  originalPrice: null,
                  ratingStar: null,
                  ratingCount: null,
                },
                data: activeLookup2092,
              };
            }
            return { ok: false };
          },
        },
        storage: {
          local: {
            get: async () => ({
              apiBaseUrl: DEFAULT_API_BASE_URL,
              crowdContributeOptIn: false,
              crowdConsentVersion: 0,
              uiLocale: 'en',
            }),
          },
          onChanged: {
            addListener: (
              fn: (c: Record<string, unknown>, a: string) => void
            ) => spStorageListeners2092.push(fn),
          },
        },
      };
      g2092.document = {
        documentElement: { lang: '' },
        title: '',
        querySelectorAll: () => [],
        getElementById: (id: string) => {
          if (id === 'panel-root') return root2092;
          if (id === 'deal-radar-slot') return radarSlot2092;
          if (id === 'merchant-trust-slot') return merchantSlot2092;
          return null;
        },
        addEventListener: (ev: string, cb: () => void) => {
          if (ev === 'DOMContentLoaded') spDomReady2092 = cb;
        },
      };

      await import(
        new URL('./sidepanel/sidepanel.js?case=2092panel', import.meta.url).href
      );
      spDomReady2092!();
      await new Promise((r) => setTimeout(r, 20));

      assert.ok(
        root2092.innerHTML.includes('In-Depth Ranking (Smart TVs)'),
        'sidepanel must render localized Smart TVs category title instead of Smartphones'
      );
      assert.ok(root2092.innerHTML.includes('★ 4.7 / 5'));
      assert.ok(root2092.innerHTML.includes('(★ 4.9)'));
      assert.equal(root2092.innerHTML.includes('/ 10'), false);
      assert.ok(root2092.innerHTML.includes('href="https://rate.vn/tvs"'));
      assert.ok(
        root2092.innerHTML.includes(
          'href="https://rate.vn/compare?category=tvs"'
        )
      );
      assert.ok(
        root2092.innerHTML.includes(
          'href="https://rate.vn/leaderboard?cat=tvs"'
        )
      );
      assert.ok(
        radarUrls2092.some((u) => u.includes('&category=tvs')),
        'Deal Radar query must use category=tvs, never coerce to smartphones'
      );
      assert.ok(
        merchantUrls2092.some((u) => u.includes('/api/v1/rate/merchants')),
        'Product lookup must fetch merchant trust directory'
      );
      assert.ok(root2092.innerHTML.includes('id="deal-radar-slot"'));
      assert.ok(root2092.innerHTML.includes('id="merchant-trust-slot"'));
      assert.ok(
        radarSlot2092.innerHTML.includes('5.4%') &&
          radarSlot2092.innerHTML.includes('0.4%') &&
          !radarSlot2092.innerHTML.includes('₫'),
        'Deal Radar PCT items must format without ₫'
      );

      // Switch rendered entity to organization -> suppress retail price, compare, pin-alert, watchlist, merchant risk, Deal Radar, and merchant directory
      radarUrls2092.length = 0;
      merchantUrls2092.length = 0;
      radarSlot2092.innerHTML = '';
      merchantSlot2092.innerHTML = '';
      assert.deepEqual(verdictTexts(null), { label: '', explanation: '' });
      activeLookup2092 = {
        ...activeLookup2092,
        categorySlug: 'real-estate-developers',
        entityType: 'organization',
        priceAssessment: null,
        masterProduct: {
          ...activeLookup2092.masterProduct!,
          slug: 'vinhomes',
          name: 'Vinhomes',
          min_price: 0,
          max_price: 0,
        },
        merchantProfile: {
          id: 'm-org',
          name: 'Vinhomes Official',
          is_official: true,
          trust_score: 88,
          risk_score: 5,
          dosafe_risk_score: 5,
          review_risk_score: 4,
        },
        compareUrl: null,
        versusUrl: null,
        productDetailUrl: '/real-estate-developers/vinhomes',
        leaderboardUrl: '/leaderboard?cat=real-estate-developers',
        leaderboardStandings: [
          {
            criterion: 'combined',
            rank: 1,
            totalInCategory: 8,
            score5: 4.6,
            score10: 9.2,
            categorySlug: 'real-estate-developers',
          },
        ],
        reviewSummary: {
          total_analyzed: 40,
          authentic_pct: 90,
          suspicious_pct: 5,
          fake_pct: 5,
          pros: [],
          cons: [],
          ai_summary: null,
        },
        radarSignal: {
          verdict: 'none',
          savingsPct: 0,
          fakeMarkupPct: 0,
          spreadPct: 0,
        },
      };
      spStorageListeners2092.at(-1)!(
        { lookup_tab_latest: { newValue: 'refresh-org' } },
        'session'
      );
      await new Promise((r) => setTimeout(r, 20));

      assert.ok(root2092.innerHTML.includes('Vinhomes'));
      assert.ok(root2092.innerHTML.includes('Real estate developers'));
      assert.ok(
        root2092.innerHTML.includes(
          'href="https://rate.vn/real-estate-developers/vinhomes"'
        )
      );
      assert.ok(
        root2092.innerHTML.includes(
          'href="https://rate.vn/leaderboard?cat=real-estate-developers"'
        )
      );
      assert.ok(root2092.innerHTML.includes('★ 4.6 / 5'));
      assert.equal(root2092.innerHTML.includes('Price You Are Viewing'), false);
      assert.equal(root2092.innerHTML.includes('Market Median'), false);
      assert.equal(root2092.innerHTML.includes('Price History'), false);
      assert.equal(
        root2092.innerHTML.includes('Store Price Comparison'),
        false
      );
      assert.equal(root2092.innerHTML.includes('Compare Specs'), false);
      assert.equal(root2092.innerHTML.includes('Watch Price'), false);
      assert.equal(root2092.innerHTML.includes('data-pin-alert-toggle'), false);
      assert.equal(root2092.innerHTML.includes('/compare'), false);
      assert.equal(root2092.innerHTML.includes('/watchlist'), false);
      assert.equal(radarUrls2092.length, 0);
      assert.equal(merchantUrls2092.length, 0);
      assert.equal(root2092.innerHTML.includes('deal-radar-slot'), false);
      assert.equal(root2092.innerHTML.includes('merchant-trust-slot'), false);
      assert.equal(
        root2092.innerHTML.includes(cats2092.en.merchantCardTitle!.message),
        false
      );
      assert.equal(root2092.innerHTML.includes('88/100'), false);

      // Verify Vietnamese locale rendering for non-smartphones category & 5-star scores
      const { setUiLocale: setUiLocale2092 } = await import('./i18n.js');
      activeLocale2092 = 'vi';
      setUiLocale2092('vi');
      spStorageListeners2092.at(-1)!(
        { lookup_tab_latest: { newValue: 'refresh-vi' } },
        'session'
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(root2092.innerHTML.includes('★ 4,6 / 5'));
      assert.equal(radarUrls2092.length, 0);
      assert.equal(merchantUrls2092.length, 0);
      assert.equal(root2092.innerHTML.includes('deal-radar-slot'), false);
      assert.equal(root2092.innerHTML.includes('merchant-trust-slot'), false);
      assert.equal(
        root2092.innerHTML.includes(cats2092.vi.merchantCardTitle!.message),
        false
      );

      // Also verify suppression on `chains` and `banks` organization entities
      activeLocale2092 = 'en';
      setUiLocale2092('en');
      activeLookup2092 = {
        ...activeLookup2092,
        categorySlug: 'chains',
        entityType: 'organization',
        masterProduct: {
          ...activeLookup2092.masterProduct!,
          slug: 'highlands-coffee',
          name: 'Highlands Coffee',
        },
        productDetailUrl: '/chains/highlands-coffee',
        leaderboardUrl: '/leaderboard?cat=chains',
        leaderboardStandings: [
          {
            criterion: 'combined',
            rank: 2,
            totalInCategory: 12,
            score5: 4.3,
            score10: 8.6,
            categorySlug: 'chains',
          },
        ],
      };
      spStorageListeners2092.at(-1)!(
        { lookup_tab_latest: { newValue: 'refresh-chains' } },
        'session'
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(root2092.innerHTML.includes('Highlands Coffee'));
      assert.equal(radarUrls2092.length, 0);
      assert.equal(merchantUrls2092.length, 0);
      assert.equal(root2092.innerHTML.includes('deal-radar-slot'), false);
      assert.equal(root2092.innerHTML.includes('merchant-trust-slot'), false);
      assert.equal(
        root2092.innerHTML.includes(cats2092.en.merchantCardTitle!.message),
        false
      );
      assert.equal(root2092.innerHTML.includes('88/100'), false);

      activeLookup2092 = {
        ...activeLookup2092,
        categorySlug: 'banks',
        entityType: 'organization',
        masterProduct: {
          ...activeLookup2092.masterProduct!,
          slug: 'vietcombank',
          name: 'Vietcombank',
        },
        productDetailUrl: '/banks/vietcombank',
        leaderboardUrl: '/leaderboard?cat=banks',
        leaderboardStandings: [
          {
            criterion: 'combined',
            rank: 1,
            totalInCategory: 15,
            score5: 4.4,
            score10: 8.8,
            categorySlug: 'banks',
          },
        ],
      };
      spStorageListeners2092.at(-1)!(
        { lookup_tab_latest: { newValue: 'refresh-banks' } },
        'session'
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(root2092.innerHTML.includes('Vietcombank'));
      assert.equal(radarUrls2092.length, 0);
      assert.equal(merchantUrls2092.length, 0);
      assert.equal(root2092.innerHTML.includes('deal-radar-slot'), false);
      assert.equal(root2092.innerHTML.includes('merchant-trust-slot'), false);
    } finally {
      for (const [key, desc] of savedGlobals2092) {
        if (desc) Object.defineProperty(g2092, key, desc);
        else delete g2092[key];
      }
    }

    console.log(
      '  ✅ [DOS/Rate#2092: 33 canonical categories, organization suppression, PCT pricing & 5-star scores] Verified'
    );
  }

  // --- DOS/Rate#2174: Place exclusion from pin/combo & pinned alerts live price refresh ---
  {
    const { PLACE_CATEGORY_SLUGS, ORGANIZATION_CATEGORY_SLUGS } =
      await import('./types.js');
    const { isOrganizationEntity, isPinExcludedEntity, isPlaceEntity } =
      await import('./security-guards.js');
    const {
      PINNED_ALERTS_STORAGE_KEY,
      applyLivePricesToPinnedAlerts,
      buildWatchlistComboCartUrl,
      extractLivePricesFromWatchlistResponse,
      extractValidPinnedComboSlugs,
      renderPinAlertButtonHtml,
      renderPinnedAlertsCardHtml,
      resolveLookupBestPriceVnd,
      resolvePinEligibleProductSlug,
      resolvePinnedAlertLivePriceVnd,
    } = await import('./sidepanel/panel-view.js');
    const { formatCatalogueEntry } = await import('./i18n.js');

    // 1. Place and organization entity classification & pinSlug / combo URL guards
    assert.equal(PLACE_CATEGORY_SLUGS.length, 12);
    for (const slug of PLACE_CATEGORY_SLUGS) {
      assert.equal(
        isPlaceEntity({ categorySlug: slug }),
        true,
        `${slug} must be classified as place`
      );
      assert.equal(
        isPinExcludedEntity({ categorySlug: slug }),
        true,
        `${slug} must be excluded from pin and combo cart`
      );
      assert.equal(isOrganizationEntity({ categorySlug: slug }), false);
    }
    for (const slug of ORGANIZATION_CATEGORY_SLUGS) {
      assert.equal(isOrganizationEntity({ categorySlug: slug }), true);
      assert.equal(isPinExcludedEntity({ categorySlug: slug }), true);
      assert.equal(isPlaceEntity({ categorySlug: slug }), false);
    }
    assert.equal(
      isPinExcludedEntity({ entityType: 'place', categorySlug: 'smartphones' }),
      true
    );
    assert.equal(
      isPinExcludedEntity({
        entity_type: 'place',
        categorySlug: 'smartphones',
      }),
      true
    );
    assert.equal(
      isPinExcludedEntity({
        entityType: 'product',
        categorySlug: 'smartphones',
      }),
      false
    );

    const makeLookup2174 = (
      overrides: Partial<ExtensionLookupData> = {}
    ): ExtensionLookupData => ({
      matchStatus: 'exact_listing',
      platform: 'shopee',
      canonicalUrl: null,
      detectedStorageGb: null,
      isAccessoryOrPart: false,
      accessoryReason: null,
      variantCandidates: [],
      priceAssessment: {
        verdict: 'fair_market_price',
        badgeLabel: 'Fair',
        explanation: 'Fair',
        observedPrice: 5_000_000,
        observedOriginalPrice: null,
        claimedDiscountPct: 0,
        vsMarketMedianPct: 0,
        marketMinPrice: 5_000_000,
        marketMedianPrice: 5_200_000,
        marketMaxPrice: 5_500_000,
        historicalMinPrice: 4_900_000,
        historicalMaxPrice: 5_600_000,
        cheaperOfferCount: 0,
        maxSavingsAmount: 0,
      },
      masterProduct: {
        id: 'mp-2174',
        slug: 'fusion-suites-saigon',
        name: 'Fusion Suites Saigon',
        brand: 'Fusion',
        model: 'Suites',
        storage_gb: null,
        ram_gb: null,
        min_price: 5_000_000,
        max_price: 6_000_000,
        merchant_count: 2,
        average_rating: 4.6,
        user_rating_weighted: 4.6,
        expert_rating: null,
        authentic_review_count: 15,
        total_reviews: 18,
      },
      matchedOffer: null,
      topCheaperOffers: [],
      allOffers: [
        {
          id: 'off-2174-1',
          platform: 'shopee',
          title: 'Fusion Suites Saigon',
          price_current: 5_000_000,
          price_original: null,
          rating_star: 4.6,
          rating_count: 15,
          historical_sold: 20,
          url: 'https://shopee.vn/item-i.1.2',
          availability: 'in_stock',
          merchant: {
            id: 'm-2174',
            name: 'Direct',
            is_official: true,
            risk_score: 5,
            dosafe_risk_score: 0,
            review_risk_score: 5,
          },
        },
      ],
      merchantProfile: null,
      reviewSummary: null,
      priceHistory: null,
      categorySlug: 'hotels',
      entityType: 'place',
      compareUrl: null,
      productDetailUrl: '/hotels/fusion-suites-saigon',
      ...overrides,
    });

    const placeLookup = makeLookup2174();
    assert.equal(resolvePinEligibleProductSlug(placeLookup), '');
    assert.equal(
      resolvePinEligibleProductSlug(
        makeLookup2174({ entityType: 'place', categorySlug: 'smartphones' })
      ),
      ''
    );
    assert.equal(
      resolvePinEligibleProductSlug(
        makeLookup2174({ entityType: null, categorySlug: 'restaurants' })
      ),
      ''
    );
    assert.equal(
      resolvePinEligibleProductSlug(
        makeLookup2174({
          entityType: 'organization',
          categorySlug: 'chains',
        })
      ),
      ''
    );
    assert.equal(
      resolveLookupBestPriceVnd(placeLookup, { price: 5_000_000 }),
      null
    );
    assert.equal(
      renderPinAlertButtonHtml({
        pinnedAlert: {
          slug: 'fusion-suites-saigon',
          productName: 'Fusion Suites Saigon',
          categorySlug: 'hotels',
          targetPriceVnd: 4_500_000,
          bestPriceAtPinVnd: 5_000_000,
          pinnedAt: '2026-12-01T00:00:00.000Z',
        },
        defaultTargetVnd: 4_500_000,
        entityType: 'place',
        categorySlug: 'hotels',
        locale: 'en',
      }),
      ''
    );

    const retailLookup = makeLookup2174({
      entityType: 'product',
      categorySlug: 'smartphones',
      masterProduct: {
        ...placeLookup.masterProduct!,
        slug: 'iphone-16-pro-256gb',
        name: 'iPhone 16 Pro 256GB',
        min_price: 24_990_000,
        max_price: 26_990_000,
      },
      allOffers: [
        {
          ...placeLookup.allOffers[0]!,
          id: 'off-retail',
          price_current: 24_500_000,
        },
      ],
    });
    assert.equal(
      resolvePinEligibleProductSlug(retailLookup),
      'iphone-16-pro-256gb'
    );
    assert.equal(resolveLookupBestPriceVnd(retailLookup, null), 24_500_000);

    // Build watchlist combo URL excludes place & organization alongside bank-savings
    const mixedEntityAlerts = [
      {
        slug: 'fusion-suites-saigon',
        productName: 'Fusion Suites Saigon',
        categorySlug: 'hotels' as const,
        targetPriceVnd: 4_500_000,
        bestPriceAtPinVnd: 5_000_000,
        pinnedAt: '2026-12-01T00:00:00.000Z',
      },
      {
        slug: 'mystery-venue',
        entityType: 'place' as const,
      },
      {
        slug: 'vinhomes-dev',
        productName: 'Vinhomes',
        categorySlug: 'real-estate-developers' as const,
        targetPriceVnd: 1_000_000,
        bestPriceAtPinVnd: 1_000_000,
        pinnedAt: '2026-12-01T00:00:00.000Z',
      },
      {
        slug: 'vcb-12m',
        productName: 'VCB 12M',
        categorySlug: 'bank-savings' as const,
        targetPriceVnd: 1_000_000,
        bestPriceAtPinVnd: 1_000_000,
        pinnedAt: '2026-12-01T00:00:00.000Z',
      },
      {
        slug: 'iphone-16-pro-256gb',
        productName: 'iPhone 16 Pro 256GB',
        categorySlug: 'smartphones' as const,
        targetPriceVnd: 24_690_000,
        bestPriceAtPinVnd: 25_990_000,
        pinnedAt: '2026-12-01T00:00:00.000Z',
      },
    ];
    assert.deepEqual(extractValidPinnedComboSlugs(mixedEntityAlerts), [
      'iphone-16-pro-256gb',
    ]);
    assert.equal(
      buildWatchlistComboCartUrl('https://rate.vn', mixedEntityAlerts, 'en'),
      null,
      '1 retail + place/organization/bank-savings must return null combo URL'
    );
    const withSecondRetail = [
      ...mixedEntityAlerts,
      {
        slug: 'airpods-pro-2-usb-c',
        productName: 'AirPods Pro 2 USB-C',
        categorySlug: 'earbuds' as const,
        targetPriceVnd: 5_200_000,
        bestPriceAtPinVnd: 5_490_000,
        pinnedAt: '2026-12-01T00:00:00.000Z',
      },
    ];
    assert.equal(
      buildWatchlistComboCartUrl('https://rate.vn', withSecondRetail, 'en'),
      'https://rate.vn/en/watchlist?items=iphone-16-pro-256gb,airpods-pro-2-usb-c'
    );
    const mixedCardHtml2174 = renderPinnedAlertsCardHtml(
      withSecondRetail.filter(
        (
          item
        ): item is Parameters<typeof renderPinnedAlertsCardHtml>[0][number] =>
          'categorySlug' in item
      ),
      { apiBaseUrl: 'https://rate.vn', locale: 'en' }
    );
    assert.ok(
      mixedCardHtml2174.includes('Tối ưu giỏ combo (2 món đã ghim)'),
      'combo CTA count must exclude place, organization, and bank-savings items'
    );
    assert.ok(
      mixedCardHtml2174.includes(
        'href="https://rate.vn/en/watchlist?items=iphone-16-pro-256gb,airpods-pro-2-usb-c"'
      )
    );

    // 2. Empty / unavailable offers edge cases & pure live price refresh helpers
    assert.equal(
      resolveLookupBestPriceVnd(
        makeLookup2174({
          entityType: 'product',
          categorySlug: 'smartphones',
          allOffers: [],
          topCheaperOffers: [],
          masterProduct: {
            ...placeLookup.masterProduct!,
            min_price: 0,
            max_price: 0,
          },
          priceAssessment: {
            ...placeLookup.priceAssessment!,
            observedPrice: null,
            marketMinPrice: null,
            marketMedianPrice: null,
            marketMaxPrice: null,
          },
        }),
        null
      ),
      null,
      'empty offers with zero/null fallback prices must return null'
    );
    assert.equal(
      resolveLookupBestPriceVnd(
        makeLookup2174({
          entityType: 'product',
          categorySlug: 'smartphones',
          allOffers: [
            {
              ...placeLookup.allOffers[0]!,
              id: 'off-oos',
              price_current: 19_000_000,
              availability: 'out_of_stock',
            },
            {
              ...placeLookup.allOffers[0]!,
              id: 'off-disc',
              price_current: 18_500_000,
              availability: 'discontinued',
            },
            {
              ...placeLookup.allOffers[0]!,
              id: 'off-bait',
              price_current: 5_000_000,
              availability: 'in_stock',
              implausiblyLow: true,
            },
          ],
        }),
        { price: 20_000_000 }
      ),
      null,
      'lookup with only out_of_stock/discontinued/bait offers must return null'
    );
    assert.equal(
      resolveLookupBestPriceVnd(
        makeLookup2174({
          entityType: 'product',
          categorySlug: 'smartphones',
          allOffers: [
            {
              ...placeLookup.allOffers[0]!,
              id: 'off-oos',
              price_current: 18_000_000,
              availability: 'out_of_stock',
            },
            {
              ...placeLookup.allOffers[0]!,
              id: 'off-live',
              price_current: 23_990_000,
              availability: 'in_stock',
            },
          ],
        }),
        null
      ),
      23_990_000,
      'mixed unavailable + in_stock offers must pick lowest buyable offer'
    );

    // Immutability & drop threshold calculations in applyLivePricesToPinnedAlerts
    const originalAlert = Object.freeze({
      slug: 'iphone-16-pro-256gb',
      productName: 'iPhone 16 Pro 256GB',
      categorySlug: 'smartphones' as const,
      targetPriceVnd: 24_690_000,
      bestPriceAtPinVnd: 25_990_000,
      pinnedAt: '2026-12-01T00:00:00.000Z',
    });
    const originalArray = Object.freeze([originalAlert]);
    const dropApplied = applyLivePricesToPinnedAlerts(
      originalArray,
      new Map<string, number | null>([['iphone-16-pro-256gb', 24_500_000]])
    );
    assert.equal(dropApplied.changed, true);
    assert.equal(dropApplied.alerts[0]?.currentPriceVnd, 24_500_000);
    assert.equal(dropApplied.alerts[0]?.bestPriceAtPinVnd, 25_990_000);
    assert.equal(
      resolvePinnedAlertLivePriceVnd(dropApplied.alerts[0]!),
      24_500_000
    );
    assert.equal(
      'currentPriceVnd' in originalAlert,
      false,
      'caller alert object must never be mutated'
    );

    const noChange = applyLivePricesToPinnedAlerts(
      dropApplied.alerts,
      new Map<string, number | null>([['iphone-16-pro-256gb', 24_500_000]])
    );
    assert.equal(noChange.changed, false);

    const clearedOnUnavailable = applyLivePricesToPinnedAlerts(
      dropApplied.alerts,
      new Map<string, number | null>([['iphone-16-pro-256gb', null]])
    );
    assert.equal(clearedOnUnavailable.changed, true);
    assert.equal(clearedOnUnavailable.alerts[0]?.currentPriceVnd, undefined);
    assert.equal(
      resolvePinnedAlertLivePriceVnd(clearedOnUnavailable.alerts[0]!),
      25_990_000
    );

    const parsedWatchlist = extractLivePricesFromWatchlistResponse({
      ok: true,
      items: {
        'airpods-pro-2-usb-c': {
          best_offer: { price: 4_990_000 },
          current_min_price: 5_100_000,
        },
        'sold-out-item': {
          best_offer: null,
          current_min_price: 20_000_000,
        },
        '../bad': { best_offer: { price: 100_000 } },
      },
    });
    assert.equal(parsedWatchlist.get('airpods-pro-2-usb-c'), 4_990_000);
    assert.equal(parsedWatchlist.get('sold-out-item'), null);
    assert.equal(parsedWatchlist.has('../bad'), false);

    // 3. Sidepanel integration: place pin suppression, live price refresh, out-of-order response guard, and unpin-during-fetch race
    const g2174 = globalThis as Record<string, unknown>;
    const savedGlobals2174 = ['chrome', 'document', 'fetch'].map(
      (k) => [k, Object.getOwnPropertyDescriptor(g2174, k)] as const
    );
    const cats2174 = readLocaleCatalogues();
    try {
      let spDomReady2174: (() => void) | undefined;
      let btnRefreshClick2174: (() => void) | undefined;
      let unpinClick2174: (() => void) | undefined;
      let activeLookup2174: ExtensionLookupData = placeLookup;
      const storedLocal2174: Record<string, unknown> = {
        apiBaseUrl: 'https://rate.vn',
        crowdContributeOptIn: false,
        crowdConsentVersion: 0,
        checkoutGuardEnabled: true,
        uiLocale: 'en',
        [PINNED_ALERTS_STORAGE_KEY]: [
          {
            slug: 'iphone-16-pro-256gb',
            productName: 'iPhone 16 Pro 256GB',
            categorySlug: 'smartphones',
            targetPriceVnd: 24_690_000,
            bestPriceAtPinVnd: 25_990_000,
            pinnedAt: '2026-12-01T00:00:00.000Z',
          },
          {
            slug: 'airpods-pro-2-usb-c',
            productName: 'AirPods Pro 2 USB-C',
            categorySlug: 'earbuds',
            targetPriceVnd: 5_200_000,
            bestPriceAtPinVnd: 5_490_000,
            pinnedAt: '2026-12-01T00:00:00.000Z',
          },
          {
            slug: 'fusion-suites-saigon',
            productName: 'Fusion Suites Saigon',
            categorySlug: 'hotels',
            targetPriceVnd: 4_500_000,
            bestPriceAtPinVnd: 5_000_000,
            pinnedAt: '2026-12-01T00:00:00.000Z',
          },
        ],
      };

      const root2174 = {
        innerHTML: '',
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      const pinnedSlot2174 = {
        innerHTML: '',
        querySelectorAll: (sel: string) =>
          sel === '[data-unpin-slug]' &&
          pinnedSlot2174.innerHTML.includes('airpods-pro-2-usb-c')
            ? [
                {
                  getAttribute: (n: string) =>
                    n === 'data-unpin-slug' ? 'airpods-pro-2-usb-c' : null,
                  addEventListener: (ev: string, cb: () => void) => {
                    if (ev === 'click') unpinClick2174 = cb;
                  },
                },
              ]
            : [],
      };
      const btnRefresh2174 = {
        addEventListener: (ev: string, cb: () => void) => {
          if (ev === 'click') btnRefreshClick2174 = cb;
        },
      };
      const storageListeners2174: Array<
        (c: Record<string, unknown>, a: string) => void
      > = [];

      const watchlistUrls2174: string[] = [];
      let watchlistMode: 'auto' | 'manual' = 'auto';
      const pendingWatchlistResolvers: Array<
        (res: { ok: boolean; json: () => Promise<unknown> }) => void
      > = [];
      const autoAirpodsPrice = 4_990_000;

      g2174.fetch = async (url: unknown) => {
        const u = String(url);
        if (u.includes('/api/v1/rate/watchlist')) {
          watchlistUrls2174.push(u);
          if (watchlistMode === 'manual') {
            return await new Promise((resolve) => {
              pendingWatchlistResolvers.push(resolve);
            });
          }
          return {
            ok: true,
            json: async () => ({
              ok: true,
              items: {
                'airpods-pro-2-usb-c': {
                  best_offer: { price: autoAirpodsPrice },
                  current_min_price: autoAirpodsPrice,
                },
                'iphone-16-pro-256gb': {
                  best_offer: { price: 25_500_000 },
                  current_min_price: 25_500_000,
                },
              },
            }),
          };
        }
        return { ok: true, json: async () => ({ ok: true, data: [] }) };
      };

      g2174.chrome = {
        i18n: {
          getMessage: (key: string, subs?: string | string[]) => {
            const entry = cats2174.en[key];
            if (!entry) return '';
            const list = Array.isArray(subs)
              ? subs
              : subs !== undefined
                ? [subs]
                : [];
            return formatCatalogueEntry(entry, list);
          },
        },
        runtime: {
          sendMessage: async (msg: Record<string, unknown>) => {
            if (msg.type === 'RATE_SIDEPANEL_FETCH_FULL') {
              return {
                ok: true,
                settings: {
                  apiBaseUrl: 'https://rate.vn',
                  crowdContributeOptIn: false,
                  checkoutGuardEnabled: true,
                },
                signal: {
                  platform: 'shopee',
                  canonicalUrl: 'https://shopee.vn/item-i.1.2',
                  externalItemId: '2',
                  externalShopId: '1',
                  title:
                    activeLookup2174.masterProduct?.name ?? 'Product Title',
                  selectedVariant: null,
                  price: activeLookup2174.allOffers[0]?.price_current ?? null,
                  originalPrice: null,
                  ratingStar: null,
                  ratingCount: null,
                },
                data: activeLookup2174,
              };
            }
            return { ok: false };
          },
        },
        storage: {
          local: {
            get: async () => ({ ...storedLocal2174 }),
            set: async (obj: Record<string, unknown>) => {
              Object.assign(storedLocal2174, obj);
            },
          },
          onChanged: {
            addListener: (
              fn: (c: Record<string, unknown>, a: string) => void
            ) => storageListeners2174.push(fn),
          },
        },
      };
      g2174.document = {
        documentElement: { lang: 'en' },
        title: '',
        querySelectorAll: () => [],
        getElementById: (id: string) => {
          if (id === 'panel-root') return root2174;
          if (id === 'pinned-alerts-slot') return pinnedSlot2174;
          if (id === 'btn-refresh') return btnRefresh2174;
          return null;
        },
        addEventListener: (ev: string, cb: () => void) => {
          if (ev === 'DOMContentLoaded') spDomReady2174 = cb;
        },
      };

      await import(
        new URL('./sidepanel/sidepanel.js?case=2174panel', import.meta.url).href
      );
      spDomReady2174!();
      await new Promise((r) => setTimeout(r, 30));

      // Place entity lookup must NOT render pin button, and combo URL must exclude place item
      assert.equal(
        root2174.innerHTML.includes('data-pin-alert-toggle'),
        false,
        'place entity must not render Pin Price Alert button in sidepanel'
      );
      assert.equal(
        pinnedSlot2174.innerHTML.includes('data-combo-cart-bridge'),
        true,
        '2 retail pinned alerts still build combo cart bridge even when a legacy place alert exists'
      );
      assert.ok(
        pinnedSlot2174.innerHTML.includes(
          'href="https://rate.vn/en/watchlist?items=iphone-16-pro-256gb,airpods-pro-2-usb-c"'
        ),
        'combo cart bridge must exclude place item fusion-suites-saigon'
      );
      assert.ok(
        watchlistUrls2174.some(
          (u) =>
            u.includes('airpods-pro-2-usb-c') &&
            !u.includes('fusion-suites-saigon')
        ),
        'watchlist live refresh must query retail slugs and skip place slugs'
      );
      assert.ok(
        pinnedSlot2174.innerHTML.includes('4,990,000 ₫') &&
          pinnedSlot2174.innerHTML.includes('color:var(--green-text);'),
        'watchlist live price drop below target must update pinned alert display and green hit state'
      );

      // Switch to active retail lookup at 24,500,000 VND (beats target 24,690,000) -> updates active pin & skips redundant watchlist query for active slug
      watchlistUrls2174.length = 0;
      activeLookup2174 = retailLookup;
      btnRefreshClick2174!();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(
        root2174.innerHTML.includes('data-pin-alert-toggle="true"'),
        true,
        'retail entity must still render pin button'
      );
      assert.ok(
        pinnedSlot2174.innerHTML.includes('24,500,000 ₫'),
        'active retail lookup live offer must refresh matching pinned alert'
      );
      assert.ok(
        watchlistUrls2174.every((u) => !u.includes('iphone-16-pro-256gb')),
        'active retail slug covered by lookup should not trigger redundant watchlist query'
      );
      const persisted2174 = storedLocal2174[
        PINNED_ALERTS_STORAGE_KEY
      ] as PinnedPriceAlert[];
      assert.equal(
        persisted2174.find((a) => a.slug === 'iphone-16-pro-256gb')
          ?.currentPriceVnd,
        24_500_000
      );
      assert.equal(
        persisted2174.find((a) => a.slug === 'airpods-pro-2-usb-c')
          ?.currentPriceVnd,
        4_990_000
      );

      // Out-of-order in-flight watchlist responses: older response resolving last must be discarded
      watchlistMode = 'manual';
      pendingWatchlistResolvers.length = 0;
      btnRefreshClick2174!();
      await new Promise((r) => setTimeout(r, 15));
      btnRefreshClick2174!();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(pendingWatchlistResolvers.length, 2);

      // Resolve newer (2nd) request first with 4,850,000, then stale (1st) request with 5,990,000
      pendingWatchlistResolvers[1]!({
        ok: true,
        json: async () => ({
          ok: true,
          items: {
            'airpods-pro-2-usb-c': { best_offer: { price: 4_850_000 } },
          },
        }),
      });
      await new Promise((r) => setTimeout(r, 20));
      pendingWatchlistResolvers[0]!({
        ok: true,
        json: async () => ({
          ok: true,
          items: {
            'airpods-pro-2-usb-c': { best_offer: { price: 5_990_000 } },
          },
        }),
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(
        pinnedSlot2174.innerHTML.includes('4,850,000 ₫'),
        'newer watchlist response must win over stale out-of-order response'
      );
      assert.equal(
        pinnedSlot2174.innerHTML.includes('5,990,000 ₫'),
        false,
        'stale out-of-order response must never overwrite newer live price'
      );

      // Unavailable offer clears stale currentPriceVnd back to baseline
      watchlistMode = 'auto';
      activeLookup2174 = {
        ...retailLookup,
        allOffers: [
          {
            ...retailLookup.allOffers[0]!,
            availability: 'out_of_stock',
            price_current: 24_000_000,
          },
        ],
      };
      btnRefreshClick2174!();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(
        pinnedSlot2174.innerHTML.includes('24,500,000 ₫'),
        false,
        'unavailable offers must clear stale lower currentPriceVnd'
      );
      assert.ok(
        pinnedSlot2174.innerHTML.includes('25,990,000 ₫'),
        'clearing stale currentPriceVnd must fall back to bestPriceAtPinVnd'
      );

      // Unpin while watchlist fetch is in flight must not resurrect unpinned alert
      watchlistMode = 'manual';
      pendingWatchlistResolvers.length = 0;
      btnRefreshClick2174!();
      await new Promise((r) => setTimeout(r, 15));
      assert.ok(unpinClick2174);
      unpinClick2174!();
      await new Promise((r) => setTimeout(r, 15));
      pendingWatchlistResolvers[0]!({
        ok: true,
        json: async () => ({
          ok: true,
          items: {
            'airpods-pro-2-usb-c': { best_offer: { price: 4_700_000 } },
          },
        }),
      });
      await new Promise((r) => setTimeout(r, 20));
      const finalPersisted2174 = storedLocal2174[
        PINNED_ALERTS_STORAGE_KEY
      ] as PinnedPriceAlert[];
      assert.equal(
        finalPersisted2174.some((a) => a.slug === 'airpods-pro-2-usb-c'),
        false,
        'in-flight watchlist response must never resurrect an unpinned alert'
      );
    } finally {
      for (const [key, desc] of savedGlobals2174) {
        if (desc) Object.defineProperty(g2174, key, desc);
        else delete g2174[key];
      }
    }

    console.log(
      '  ✅ [DOS/Rate#2174: Place guard on pin/combo & pinned alerts live price refresh] Verified'
    );
  }

  // --- DOS/Rate#2192: Non-retail guard for place entities in content-script pill & sidepanel ---
  {
    const { isNonRetailEntity, isPinExcludedEntity, DEFAULT_API_BASE_URL } =
      await import('./security-guards.js');
    const { PLACE_CATEGORY_SLUGS, ORGANIZATION_CATEGORY_SLUGS } =
      await import('./types.js');
    const { formatCatalogueEntry } = await import('./i18n.js');

    // 1. Shared isNonRetailEntity classification covers both place and organization
    for (const slug of PLACE_CATEGORY_SLUGS) {
      assert.equal(
        isNonRetailEntity({ categorySlug: slug }),
        true,
        `${slug} must match isNonRetailEntity`
      );
      assert.equal(
        isPinExcludedEntity({ categorySlug: slug }),
        true,
        `${slug} must match isPinExcludedEntity`
      );
    }
    for (const slug of ORGANIZATION_CATEGORY_SLUGS) {
      assert.equal(isNonRetailEntity({ categorySlug: slug }), true);
    }
    assert.equal(
      isNonRetailEntity({ entityType: 'place', categorySlug: 'smartphones' }),
      true
    );
    assert.equal(
      isNonRetailEntity({ entity_type: 'place', categorySlug: null }),
      true
    );
    assert.equal(
      isNonRetailEntity({
        entityType: 'product',
        categorySlug: 'smartphones',
      }),
      false
    );
    assert.equal(
      isNonRetailEntity({
        entityType: 'service',
        categorySlug: 'bank-savings',
      }),
      false
    );

    const cats2192 = readLocaleCatalogues();
    const g2192 = globalThis as Record<string, unknown>;

    // 2. Content-script Shadow DOM pill suppresses retail verdicts & radar chips on place lookups
    {
      const savedCsGlobals = [
        'window',
        'document',
        'MutationObserver',
        'requestAnimationFrame',
        'setTimeout',
        'clearTimeout',
        'chrome',
      ].map((k) => [k, Object.getOwnPropertyDescriptor(g2192, k)] as const);

      let csShadowHtml = '';
      let csTitle = 'Highlands Coffee Le Loi';
      let csUrl = 'https://shopee.vn/highlands-coffee-le-loi-i.11.22';
      let csMutationCb: (() => void) | null = null;
      const csRafQ: Array<() => unknown> = [];
      const csTimerQ: Array<() => unknown> = [];
      const flushCs2192 = async () => {
        while (csTimerQ.length > 0 || csRafQ.length > 0) {
          while (csTimerQ.length > 0) await csTimerQ.shift()!();
          while (csRafQ.length > 0) await csRafQ.shift()!();
        }
      };
      let activeCsLookup2192: Record<string, unknown> = {
        matchStatus: 'canonical_model',
        isAccessoryOrPart: false,
        entityType: 'place',
        categorySlug: 'cafes',
        priceAssessment: {
          verdict: 'genuine_deal',
          badgeLabel: 'Genuine Deal',
          explanation: 'Deal',
          cheaperOfferCount: 2,
          maxSavingsAmount: 20_000,
          marketMinPrice: 35_000,
        },
        masterProduct: { rating_score_5: 4.4 },
        reviewSummary: { total_analyzed: 42, authentic_pct: 90 },
        radarSignal: {
          verdict: 'genuine_deal',
          savingsPct: 15,
          fakeMarkupPct: 0,
          spreadPct: 20,
          genuineDeal: { verdict: 'genuine_all_time_low' },
        },
      };
      const csShadowRoot = {
        get innerHTML() {
          return csShadowHtml;
        },
        set innerHTML(v: string) {
          csShadowHtml = v;
        },
        getElementById: () => ({ addEventListener() {} }),
      };
      let csHostMounted = false;
      const csHostEl = {
        id: '',
        shadowRoot: null as typeof csShadowRoot | null,
        attachShadow() {
          this.shadowRoot = csShadowRoot;
          return csShadowRoot;
        },
        remove() {
          csHostMounted = false;
        },
      };

      try {
        g2192.window = {
          location: {
            get href() {
              return csUrl;
            },
          },
        };
        g2192.document = {
          title: 'Shopee',
          body: {
            appendChild() {
              csHostMounted = true;
            },
          },
          getElementById: (id: string) =>
            id === 'rate-vn-trust-pill-host' && csHostMounted ? csHostEl : null,
          createElement: () => csHostEl,
          querySelectorAll: () => [],
          querySelector: (sel: string) => {
            if (sel === 'h1') return { textContent: csTitle };
            if (sel === '.pqTWkA') return { textContent: '45.000₫' };
            return null;
          },
        };
        g2192.MutationObserver = class {
          constructor(cb: () => void) {
            csMutationCb = cb;
          }
          observe() {}
        };
        g2192.requestAnimationFrame = (cb: () => unknown) => {
          csRafQ.push(cb);
          return csRafQ.length;
        };
        g2192.setTimeout = ((cb: () => unknown) => {
          csTimerQ.push(cb);
          return csTimerQ.length;
        }) as unknown;
        g2192.clearTimeout = () => {};
        g2192.chrome = {
          i18n: {
            getMessage: (key: string, subs?: string | string[]) => {
              const entry = cats2192.en[key];
              if (!entry) return '';
              const list = Array.isArray(subs)
                ? subs
                : subs !== undefined
                  ? [subs]
                  : [];
              return formatCatalogueEntry(entry, list);
            },
          },
          runtime: {
            sendMessage: async () => ({
              ok: true,
              data: activeCsLookup2192,
            }),
          },
        };

        await import(
          new URL('./content/content-script.js?case=2192cs', import.meta.url)
            .href
        );
        await flushCs2192();

        assert.ok(csShadowHtml.includes('<span>Rate</span>'));
        assert.equal(csShadowHtml.includes('Rate.vn'), false);
        assert.ok(csShadowHtml.includes('data-pill-buyer-state="rated"'));
        assert.ok(csShadowHtml.includes('data-pill-buyer-stars="4.4"'));
        assert.ok(csShadowHtml.includes('4.4 (90% genuine)'));
        assert.ok(
          csShadowHtml.includes(
            cats2192.en.pillPrompt!.message.replace(/&/g, '&amp;')
          )
        );
        assert.equal(
          csShadowHtml.includes('class="verdict-badge"'),
          false,
          'place entity pill must suppress retail verdict badge'
        );
        assert.equal(
          csShadowHtml.includes('class="radar-chip'),
          false,
          'place entity pill must suppress retail Deal Radar chip'
        );
        assert.equal(
          csShadowHtml.includes('35.000'),
          false,
          'place entity pill must suppress market low price'
        );
        assert.equal(
          csShadowHtml.includes('20.000'),
          false,
          'place entity pill must suppress cheaper savings amount'
        );

        // Also check place category slug (`restaurants`) with entityType=null
        csTitle = 'Nha Hang Ngon';
        csUrl = 'https://shopee.vn/nha-hang-ngon-i.33.44';
        activeCsLookup2192 = {
          ...activeCsLookup2192,
          entityType: null,
          categorySlug: 'restaurants',
          masterProduct: { rating_score_5: 4.7 },
        };
        csMutationCb!();
        await flushCs2192();
        assert.ok(csShadowHtml.includes('data-pill-buyer-state="rated"'));
        assert.ok(csShadowHtml.includes('data-pill-buyer-stars="4.7"'));
        assert.ok(csShadowHtml.includes('4.7 (90% genuine)'));
        assert.equal(csShadowHtml.includes('class="verdict-badge"'), false);
        assert.equal(csShadowHtml.includes('class="radar-chip'), false);
        assert.equal(csShadowHtml.includes('35.000'), false);
      } finally {
        for (const [key, desc] of savedCsGlobals) {
          if (desc) Object.defineProperty(g2192, key, desc);
          else delete g2192[key];
        }
      }
    }

    // 3. Sidepanel hides retail Deal Radar, variant picker, offers, history, and merchant trust card on place lookups
    {
      const savedSpGlobals = ['chrome', 'document', 'fetch'].map(
        (k) => [k, Object.getOwnPropertyDescriptor(g2192, k)] as const
      );
      let spDomReady2192: (() => void) | undefined;
      const radarUrls2192: string[] = [];
      const merchantUrls2192: string[] = [];
      const root2192 = {
        innerHTML: '',
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      const spStorageListeners2192: Array<
        (c: Record<string, unknown>, a: string) => void
      > = [];

      let activePlaceLookup2192: ExtensionLookupData = {
        matchStatus: 'canonical_model',
        platform: 'shopee',
        canonicalUrl: null,
        detectedStorageGb: null,
        isAccessoryOrPart: false,
        accessoryReason: null,
        variantCandidates: [
          {
            storageGb: null,
            label: 'Standard',
            slug: 'nha-hang-ngon-std',
            minPrice: 200_000,
            maxPrice: 300_000,
          },
          {
            storageGb: null,
            label: 'VIP',
            slug: 'nha-hang-ngon-vip',
            minPrice: 500_000,
            maxPrice: 700_000,
          },
        ],
        priceAssessment: {
          verdict: 'genuine_deal',
          badgeLabel: 'Genuine Deal',
          explanation: 'Deal',
          observedPrice: 250_000,
          observedOriginalPrice: null,
          claimedDiscountPct: 0,
          vsMarketMedianPct: 0,
          marketMinPrice: 200_000,
          marketMedianPrice: 250_000,
          marketMaxPrice: 300_000,
          historicalMinPrice: 180_000,
          historicalMaxPrice: 320_000,
          cheaperOfferCount: 1,
          maxSavingsAmount: 50_000,
        },
        masterProduct: {
          id: 'mp-place-2192',
          slug: 'nha-hang-ngon',
          name: 'Nha Hang Ngon',
          brand: 'Ngon',
          model: 'Saigon',
          storage_gb: null,
          ram_gb: null,
          min_price: 200_000,
          max_price: 300_000,
          merchant_count: 1,
          average_rating: 4.6,
          user_rating_weighted: 4.6,
          expert_rating: null,
          authentic_review_count: 18,
          total_reviews: 20,
        },
        matchedOffer: null,
        topCheaperOffers: [],
        allOffers: [
          {
            id: 'off-place-1',
            platform: 'shopee',
            title: 'Nha Hang Ngon',
            price_current: 250_000,
            price_original: null,
            rating_star: 4.6,
            rating_count: 20,
            historical_sold: 10,
            url: 'https://shopee.vn/item-i.1.2',
            availability: 'in_stock',
            merchant: {
              id: 'm-place',
              name: 'Ngon Direct',
              is_official: true,
              risk_score: 5,
              dosafe_risk_score: 5,
              review_risk_score: 5,
            },
          },
        ],
        merchantProfile: {
          id: 'm-place',
          name: 'Ngon Direct',
          is_official: true,
          trust_score: 88,
          risk_score: 5,
          dosafe_risk_score: 5,
          review_risk_score: 4,
        },
        reviewSummary: {
          total_analyzed: 20,
          authentic_pct: 90,
          suspicious_pct: 5,
          fake_pct: 5,
          pros: [],
          cons: [],
          ai_summary: null,
        },
        priceHistory: {
          lowestEverPrice: 180_000,
          highestEverPrice: 320_000,
          currentMinPrice: 200_000,
          points: [
            {
              id: 'p1',
              product_id: 'mp-place-2192',
              merchant_name: 'Ngon Direct',
              platform: 'shopee',
              price: 250_000,
              price_original: null,
              recorded_at: '2026-11-01',
            },
            {
              id: 'p2',
              product_id: 'mp-place-2192',
              merchant_name: 'Ngon Direct',
              platform: 'shopee',
              price: 200_000,
              price_original: null,
              recorded_at: '2026-11-15',
            },
          ],
        },
        categorySlug: 'restaurants',
        entityType: 'place',
        compareUrl: '/compare?cat=restaurants&slugs=nha-hang-ngon',
        productDetailUrl: '/restaurants/nha-hang-ngon',
        leaderboardUrl: '/leaderboard?cat=restaurants',
        leaderboardStandings: [
          {
            criterion: 'combined',
            rank: 1,
            totalInCategory: 10,
            score5: 4.6,
            score10: 9.2,
            categorySlug: 'restaurants',
          },
        ],
        radarSignal: {
          verdict: 'genuine_deal',
          savingsPct: 15,
          fakeMarkupPct: 0,
          spreadPct: 20,
          genuineDeal: { verdict: 'genuine_all_time_low' },
        },
      };

      try {
        g2192.fetch = async (url: unknown) => {
          const u = String(url);
          if (u.includes('/api/v1/rate/deals')) radarUrls2192.push(u);
          if (u.includes('/api/v1/rate/merchants')) merchantUrls2192.push(u);
          return { ok: true, json: async () => ({ ok: true, data: [] }) };
        };
        g2192.chrome = {
          i18n: {
            getMessage: (key: string, subs?: string | string[]) => {
              const entry = cats2192.en[key];
              if (!entry) return '';
              const list = Array.isArray(subs)
                ? subs
                : subs !== undefined
                  ? [subs]
                  : [];
              return formatCatalogueEntry(entry, list);
            },
          },
          runtime: {
            sendMessage: async (msg: Record<string, unknown>) => {
              if (msg.type === 'RATE_SIDEPANEL_FETCH_FULL') {
                return {
                  ok: true,
                  settings: {
                    apiBaseUrl: DEFAULT_API_BASE_URL,
                    crowdContributeOptIn: false,
                  },
                  signal: {
                    platform: 'shopee',
                    canonicalUrl: 'https://shopee.vn/nha-hang-ngon-i.1.2',
                    externalItemId: '1_2',
                    externalShopId: '1',
                    title: 'Nha Hang Ngon',
                    selectedVariant: null,
                    price: 250_000,
                    originalPrice: null,
                    ratingStar: null,
                    ratingCount: null,
                  },
                  data: activePlaceLookup2192,
                };
              }
              return { ok: false };
            },
          },
          storage: {
            local: {
              get: async () => ({
                apiBaseUrl: DEFAULT_API_BASE_URL,
                crowdContributeOptIn: false,
                crowdConsentVersion: 0,
                uiLocale: 'en',
              }),
            },
            onChanged: {
              addListener: (
                fn: (c: Record<string, unknown>, a: string) => void
              ) => spStorageListeners2192.push(fn),
            },
          },
        };
        g2192.document = {
          documentElement: { lang: '' },
          title: '',
          querySelectorAll: () => [],
          getElementById: (id: string) =>
            id === 'panel-root' ? root2192 : null,
          addEventListener: (ev: string, cb: () => void) => {
            if (ev === 'DOMContentLoaded') spDomReady2192 = cb;
          },
        };

        await import(
          new URL('./sidepanel/sidepanel.js?case=2192panel', import.meta.url)
            .href
        );
        spDomReady2192!();
        await new Promise((r) => setTimeout(r, 20));

        const assertPlacePanelSuppressed = (
          expectedName: string,
          expectedCatLabel: string,
          expectedSlug: string,
          expectedCatSlug: string
        ) => {
          assert.ok(root2192.innerHTML.includes(expectedName));
          assert.ok(root2192.innerHTML.includes(expectedCatLabel));
          assert.ok(
            root2192.innerHTML.includes(
              `href="https://rate.vn/${expectedCatSlug}/${expectedSlug}"`
            )
          );
          assert.ok(
            root2192.innerHTML.includes(
              `href="https://rate.vn/leaderboard?cat=${expectedCatSlug}"`
            )
          );
          assert.ok(root2192.innerHTML.includes('★ 4.6 / 5'));
          assert.equal(
            root2192.innerHTML.includes('Price You Are Viewing'),
            false
          );
          assert.equal(root2192.innerHTML.includes('Market Median'), false);
          assert.equal(root2192.innerHTML.includes('Price History'), false);
          assert.equal(
            root2192.innerHTML.includes('Store Price Comparison'),
            false
          );
          assert.equal(root2192.innerHTML.includes('variant-btn'), false);
          assert.equal(root2192.innerHTML.includes('Compare Specs'), false);
          assert.equal(root2192.innerHTML.includes('Watch Price'), false);
          assert.equal(
            root2192.innerHTML.includes('data-pin-alert-toggle'),
            false
          );
          assert.equal(root2192.innerHTML.includes('/compare'), false);
          assert.equal(root2192.innerHTML.includes('/watchlist'), false);
          assert.equal(root2192.innerHTML.includes('deal-radar-slot'), false);
          assert.equal(
            root2192.innerHTML.includes('merchant-trust-slot'),
            false
          );
          assert.equal(
            root2192.innerHTML.includes(cats2192.en.merchantCardTitle!.message),
            false
          );
          assert.equal(root2192.innerHTML.includes('88/100'), false);
          assert.equal(radarUrls2192.length, 0);
          assert.equal(merchantUrls2192.length, 0);
        };

        assertPlacePanelSuppressed(
          'Nha Hang Ngon',
          'Restaurants',
          'nha-hang-ngon',
          'restaurants'
        );

        // Also check `real-estate-projects` with entityType=null and `cafes`
        activePlaceLookup2192 = {
          ...activePlaceLookup2192,
          entityType: null,
          categorySlug: 'real-estate-projects',
          masterProduct: {
            ...activePlaceLookup2192.masterProduct!,
            slug: 'vinhomes-grand-park',
            name: 'Vinhomes Grand Park',
          },
          productDetailUrl: '/real-estate-projects/vinhomes-grand-park',
          leaderboardUrl: '/leaderboard?cat=real-estate-projects',
        };
        spStorageListeners2192.at(-1)!(
          { lookup_tab_latest: { newValue: 'refresh-re-project' } },
          'session'
        );
        await new Promise((r) => setTimeout(r, 20));
        assertPlacePanelSuppressed(
          'Vinhomes Grand Park',
          'Real estate projects',
          'vinhomes-grand-park',
          'real-estate-projects'
        );
      } finally {
        for (const [key, desc] of savedSpGlobals) {
          if (desc) Object.defineProperty(g2192, key, desc);
          else delete g2192[key];
        }
      }
    }

    console.log(
      '  ✅ [DOS/Rate#2192: Non-retail place pill suppression & sidepanel retail UI hiding] Verified'
    );
  }

  // Verify DOS/Rate#2372: Multi-category spec segments preserved in cleanExtractedProductTitle
  {
    assert.equal(
      cleanExtractedProductTitle(
        'Smart Tivi Samsung QLED | 65 inch | 120Hz | 4K | Điện Máy Xanh'
      ),
      'Smart Tivi Samsung QLED 65 inch 120Hz 4K',
      'TV spec segments (inch, Hz, 4K) must be preserved while platform suffix is stripped'
    );
    assert.equal(
      cleanExtractedProductTitle(
        'Máy lạnh Daikin | 1.5 HP | 12000 BTU | Inverter | Nguyễn Kim'
      ),
      'Máy lạnh Daikin 1.5 HP 12000 BTU Inverter',
      'AC spec segments (HP, BTU, Inverter) must be preserved'
    );
    assert.equal(
      cleanExtractedProductTitle('Tủ lạnh Toshiba | 417 lít | Inverter'),
      'Tủ lạnh Toshiba 417 lít Inverter',
      'Refrigerator spec segments (lit, Inverter) must be preserved'
    );
    assert.equal(
      cleanExtractedProductTitle('Máy giặt LG AI DD | 10 kg'),
      'Máy giặt LG AI DD 10 kg',
      'Washer spec segment (kg) must be preserved'
    );
    assert.equal(
      cleanExtractedProductTitle('Máy lọc không khí Xiaomi | 400 m3/h'),
      'Máy lọc không khí Xiaomi 400 m3/h',
      'Air purifier CADR segment (m3/h) must be preserved'
    );
    assert.equal(
      cleanExtractedProductTitle(
        'Màn hình LG UltraGear | 27 inch | 180Hz | QHD | GearVN'
      ),
      'Màn hình LG UltraGear 27 inch 180Hz QHD',
      'Monitor spec segments (inch, Hz, QHD) must be preserved'
    );
    assert.equal(
      cleanExtractedProductTitle('Máy ảnh Sony Alpha A6700 | 24.2MP'),
      'Máy ảnh Sony Alpha A6700 24.2MP',
      'Camera sensor resolution segment (MP) must be preserved'
    );
    assert.equal(
      cleanExtractedProductTitle(
        'Kem chống nắng La Roche-Posay | 50ml | SPF50+ PA++++'
      ),
      'Kem chống nắng La Roche-Posay 50ml SPF50+ PA++++',
      'Cosmetics volume and sun protection segments must be preserved'
    );
    assert.equal(
      cleanExtractedProductTitle('Vitamin C DHC | 60 viên | 1000mg'),
      'Vitamin C DHC 60 viên 1000mg',
      'Supplement count and dosage segments must be preserved'
    );
    assert.equal(
      cleanExtractedProductTitle('iPhone 16 Pro | 256GB'),
      'iPhone 16 Pro 256GB',
      'Smartphone storage segment (GB) must be preserved'
    );

    // Boilerplate and price rejection
    assert.equal(
      cleanExtractedProductTitle(
        'Tai nghe Sony WH-1000XM5 | Chính hãng | Trả góp 0% | Bảo hành 24 tháng | Giá rẻ 15.990.000₫ | Giao nhanh 2h'
      ),
      'Tai nghe Sony WH-1000XM5',
      'Promo, warranty, shipping, and price boilerplate segments must all be dropped'
    );

    // Direct helper coverage across additional units, boundaries, NFD->NFC, and rejections
    for (const validSeg of [
      '2TB',
      '512 MB',
      '27 in',
      '65"',
      '8K',
      'WQHD',
      'FHD',
      'UHD',
      'OLED',
      'QLED',
      'Neo QLED',
      'Mini LED',
      'AMOLED',
      'IPS',
      'VA',
      '1.5 ngựa',
      '300 lit',
      '417L',
      '400 m³/h',
      '1200W',
      '50mm',
      '200g',
      '500 mcg',
      '2000 IU',
      '30 gói',
      '50 miếng',
      '48 tã',
      'Small 50ml',
      '417 l\u0069\u0301t',
    ]) {
      assert.equal(
        isUsefulTitleSpecSegment(validSeg),
        true,
        `Expected useful spec segment to be accepted: ${validSeg}`
      );
    }

    for (const invalidSeg of [
      '',
      '   ',
      'a'.repeat(49),
      '15.990.000₫',
      '15.990.000đ',
      '15.990.000 VND',
      '15990000 vnđ',
      'In màu tốc độ cao',
      'May giat va say',
      'Ch\u0069\u0301nh h\u0061\u0303ng',
      'Giá tốt',
      'Giá sốc',
      'Giảm giá 50%',
      'Ưu đãi đặc biệt',
      'Khuyến mãi lớn',
      'Freeship toàn quốc',
      'Miễn phí vận chuyển',
      'Mua ngay',
      'Đặt trước',
      'Hàng mới về',
      'Quà tặng kèm',
      'Tặng kèm bao da',
      'Nhập khẩu 50ml',
      'Nhà thuốc Long Châu',
      'Cửa hàng chính thức',
      'Official Store',
      'Shopee Mall',
    ]) {
      assert.equal(
        isUsefulTitleSpecSegment(invalidSeg),
        false,
        `Expected non-spec/boilerplate segment to be rejected: ${invalidSeg}`
      );
    }

    // Cap kept post-pipe spec segments at 5
    assert.equal(
      cleanExtractedProductTitle(
        'TV Pro | 65 inch | 120Hz | 4K | QLED | Mini LED | 256GB'
      ),
      'TV Pro 65 inch 120Hz 4K QLED Mini LED',
      'At most 5 post-pipe spec segments should be kept'
    );

    // ReDoS linear-time guard on adversarial repeated pipe strings
    const adversarialRepeatedPipes = `Product${' | Chính hãng 256GB 120Hz giá rẻ'.repeat(200)}`;
    const redosStartMs = performance.now();
    const adversarialResult = cleanExtractedProductTitle(
      adversarialRepeatedPipes
    );
    const redosElapsedMs = performance.now() - redosStartMs;
    assert.equal(adversarialResult, 'Product');
    assert.ok(
      redosElapsedMs < 20,
      `Adversarial repeated pipe input took ${redosElapsedMs.toFixed(2)}ms (must be < 20ms)`
    );

    console.log(
      '  ✅ [DOS/Rate#2372: Multi-category title spec segment preservation] Verified'
    );
  }
  // Verify DOS/Rate#2576: linear-time ReDoS hardening in ecommerce-detector & checkout-detector
  {
    const {
      sanitizeAnPhatItemId,
      trimOuterSlashes,
      trimTrailingSlugSeparators,
    } = await import('./extractors/ecommerce-detector.js');
    const { looksLikePiiText, trimTrailingEmailPunctuation } =
      await import('./extractors/checkout-detector.js');

    const slashSamples: Array<[string, string]> = [
      ['', ''],
      ['/', ''],
      ['///', ''],
      ['abc', 'abc'],
      ['/abc', 'abc'],
      ['abc/', 'abc'],
      ['/abc/def/', 'abc/def'],
      ['///a/b///', 'a/b'],
      [' /a/ ', ' /a/ '],
    ];
    for (const [input, expected] of slashSamples) {
      assert.equal(trimOuterSlashes(input), expected);
    }

    const separatorSamples: Array<[string, string]> = [
      ['', ''],
      ['-', ''],
      ['_', ''],
      ['---___', ''],
      ['abc', 'abc'],
      ['-abc', '-abc'],
      ['abc-', 'abc'],
      ['abc_', 'abc'],
      ['abc-_--_', 'abc'],
      ['a-b_c', 'a-b_c'],
    ];
    for (const [input, expected] of separatorSamples) {
      assert.equal(trimTrailingSlugSeparators(input), expected);
    }

    const emailPunctSamples: Array<[string, string]> = [
      ['', ''],
      ['example.com', 'example.com'],
      ['example.com).!?', 'example.com'],
      ['test.vn"\',;:', 'test.vn'],
      ['domain.org<>[]{}()', 'domain.org'],
      ['...!!!???', ''],
      ['4.4GHz', '4.4GHz'],
    ];
    for (const [input, expected] of emailPunctSamples) {
      assert.equal(trimTrailingEmailPunctuation(input), expected);
    }
    assert.equal(looksLikePiiText('Contact <buyer@example.com>.!'), true);
    assert.equal(looksLikePiiText('Laptop Core i5-1235U@4.4GHz'), false);

    assert.equal(
      sanitizeAnPhatItemId('///laptop-asus-rog/strix///'),
      'ap-laptop-asus-rog_2fstrix'
    );
    assert.equal(sanitizeAnPhatItemId('///'), '');

    const hugeSlashPrefix = `/${'a'.repeat(50_000)}`;
    const hugeSlashAdversarial = `a${'/'.repeat(50_000)}x`;
    const hugeAllSlashes = '/'.repeat(50_000);
    const hugeHyphenAdversarial = `a${'-'.repeat(50_000)}x`;
    const hugeUnderscoreAdversarial = `${'_'.repeat(50_000)}x`;
    const hugeAltSep = `${'-_'.repeat(25_000)}`;
    const hugeParenAdversarial = `${'('.repeat(50_000)}x`;
    const hugeDotAdversarial = `${'.'.repeat(50_000)}a`;

    const redosStartMs = performance.now();
    assert.equal(trimOuterSlashes(hugeSlashPrefix).length, 50_000);
    assert.equal(trimOuterSlashes(hugeSlashAdversarial), hugeSlashAdversarial);
    assert.equal(trimOuterSlashes(hugeAllSlashes), '');
    assert.equal(
      trimTrailingSlugSeparators(hugeHyphenAdversarial),
      hugeHyphenAdversarial
    );
    assert.equal(
      trimTrailingSlugSeparators(hugeUnderscoreAdversarial),
      hugeUnderscoreAdversarial
    );
    assert.equal(trimTrailingSlugSeparators(hugeAltSep), '');
    assert.equal(
      trimTrailingEmailPunctuation(hugeParenAdversarial),
      hugeParenAdversarial
    );
    assert.equal(
      trimTrailingEmailPunctuation(hugeDotAdversarial),
      hugeDotAdversarial
    );
    assert.ok(sanitizeAnPhatItemId(hugeSlashPrefix).startsWith('ap-aaaa'));
    assert.ok(sanitizeAnPhatItemId(hugeSlashAdversarial).startsWith('ap-a_2f'));
    assert.match(
      sanitizeAnPhatItemId(hugeHyphenAdversarial),
      /^ap-a-[0-9a-f]{10}$/
    );
    assert.equal(looksLikePiiText(`a@${hugeParenAdversarial}`), false);
    const redosElapsedMs = performance.now() - redosStartMs;
    assert.ok(
      redosElapsedMs < 50,
      `50,000-char ReDoS guard suite took ${redosElapsedMs.toFixed(2)}ms (must be < 50ms)`
    );

    console.log(
      '  ✅ [DOS/Rate#2576: Linear-time ReDoS hardening in ecommerce-detector & checkout-detector] Verified'
    );
  }
  {
    // DOS/Rate#2620: Enforce redirect: 'error' and unread !res.ok stream cleanup
    // across service-worker requestLookup and sidepanel deals/merchants/watchlist fetches.
    const workerSource2620 = fs.readFileSync(
      path.resolve(__dirname, 'background/service-worker.ts'),
      'utf8'
    );
    const requestLookupSlice = workerSource2620.slice(
      workerSource2620.indexOf('async function requestLookup('),
      workerSource2620.indexOf('async function fetchExtensionLookup(')
    );
    assert.ok(
      requestLookupSlice.includes("redirect: 'error'"),
      'service-worker requestLookup must enforce redirect: error'
    );
    assert.ok(
      requestLookupSlice.includes('releaseResponseBody(response)') &&
        requestLookupSlice.includes('lookupCooldown.hold('),
      'service-worker requestLookup must release unread non-OK response bodies while preserving 429 cooldown'
    );

    const g2620 = globalThis as Record<string, unknown>;
    const savedGlobals2620 = ['chrome', 'document', 'fetch'].map(
      (key) => [key, Object.getOwnPropertyDescriptor(g2620, key)] as const
    );
    const unhandledSidepanel2620: unknown[] = [];
    const onUnhandledSidepanel2620 = (reason: unknown) => {
      unhandledSidepanel2620.push(reason);
    };
    process.on('unhandledRejection', onUnhandledSidepanel2620);

    try {
      const fetchCalls2620: Array<{
        url: string;
        redirect: RequestRedirect | undefined;
        canceled: boolean;
      }> = [];
      const root2620 = {
        innerHTML: '',
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      const radarSlot2620 = { innerHTML: '' };
      const trustSlot2620 = { innerHTML: '' };
      const pinnedSlot2620 = {
        innerHTML: '',
        querySelectorAll: () => [],
      };
      let onDomReady2620: (() => void) | undefined;

      g2620.fetch = async (url: unknown, init?: RequestInit) => {
        const entry = {
          url: String(url),
          redirect: init?.redirect,
          canceled: false,
        };
        fetchCalls2620.push(entry);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"ok":false}'));
            controller.close();
          },
          cancel() {
            entry.canceled = true;
          },
        });
        return new Response(stream, {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      };

      const cats2620 = readLocaleCatalogues();
      g2620.chrome = {
        i18n: {
          getMessage: (key: string) => cats2620.en[key]?.message ?? '',
        },
        runtime: {
          sendMessage: async (msg: Record<string, unknown>) => {
            if (msg.type === 'RATE_SIDEPANEL_FETCH_FULL') {
              return {
                ok: true,
                settings: {
                  apiBaseUrl: 'https://rate.vn',
                  crowdContributeOptIn: false,
                  checkoutGuardEnabled: true,
                },
                signal: {
                  platform: 'shopee',
                  canonicalUrl: 'https://shopee.vn/item-i.1.2',
                  externalItemId: '2',
                  externalShopId: '1',
                  title: 'Test Product',
                  selectedVariant: null,
                  price: 10_000_000,
                  originalPrice: null,
                  ratingStar: null,
                  ratingCount: null,
                },
                data: null,
              };
            }
            return { ok: false };
          },
        },
        storage: {
          local: {
            get: async () => ({
              apiBaseUrl: 'https://rate.vn',
              crowdContributeOptIn: false,
              pinnedAlerts: [
                {
                  slug: 'iphone-16-pro-256gb',
                  productName: 'iPhone 16 Pro 256GB',
                  categorySlug: 'smartphones',
                  targetPriceVnd: 24_690_000,
                  bestPriceAtPinVnd: 25_990_000,
                  pinnedAt: '2026-12-01T00:00:00.000Z',
                },
              ],
            }),
          },
          onChanged: {
            addListener: () => {},
          },
        },
      };

      g2620.document = {
        documentElement: {},
        title: '',
        querySelectorAll: () => [],
        getElementById: (id: string) => {
          switch (id) {
            case 'panel-root':
              return root2620;
            case 'deal-radar-slot':
              return radarSlot2620;
            case 'merchant-trust-slot':
              return trustSlot2620;
            case 'pinned-alerts-slot':
              return pinnedSlot2620;
            default:
              return null;
          }
        },
        addEventListener: (ev: string, cb: () => void) => {
          if (ev === 'DOMContentLoaded') onDomReady2620 = cb;
        },
      };

      await import(
        new URL('./sidepanel/sidepanel.js?case=2620', import.meta.url).href
      );
      onDomReady2620!();
      await new Promise((r) => setTimeout(r, 30));

      for (const pathPart of [
        '/api/v1/rate/deals',
        '/api/v1/rate/merchants',
        '/api/v1/rate/watchlist',
      ]) {
        const matched = fetchCalls2620.filter((c) => c.url.includes(pathPart));
        assert.ok(
          matched.length >= 1,
          `expected sidepanel fetch for ${pathPart}`
        );
        assert.ok(
          matched.every((c) => c.redirect === 'error'),
          `${pathPart} must set redirect: 'error'`
        );
        assert.ok(
          matched.every((c) => c.canceled),
          `${pathPart} !res.ok must cancel unread response body`
        );
      }
      assert.equal(unhandledSidepanel2620.length, 0);
    } finally {
      process.off('unhandledRejection', onUnhandledSidepanel2620);
      for (const [key, desc] of savedGlobals2620) {
        if (desc) Object.defineProperty(g2620, key, desc);
        else delete g2620[key];
      }
    }
    console.log(
      '  ✅ [DOS/Rate#2620: redirect: error and unread !res.ok body cleanup across extension fetches] Verified'
    );
  }
  {
    // DOS/Rate#2671: Recursive static guard for redirect: 'error' across all non-test
    // extension .ts files and synchronous-throw + rejected-promise hardening in releaseResponseBody.
    const skipQuoted2671 = (
      src: string,
      start: number,
      quote: string
    ): number => {
      let i = start + 1;
      while (i < src.length) {
        const ch = src[i];
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (quote === '`' && ch === '$' && src[i + 1] === '{') {
          i += 2;
          let braceDepth = 1;
          while (i < src.length && braceDepth > 0) {
            const inner = src[i];
            if (inner === '/' && src[i + 1] === '/') {
              const nl = src.indexOf('\n', i + 2);
              i = nl === -1 ? src.length : nl + 1;
              continue;
            }
            if (inner === '/' && src[i + 1] === '*') {
              const end = src.indexOf('*/', i + 2);
              i = end === -1 ? src.length : end + 2;
              continue;
            }
            if (inner === "'" || inner === '"' || inner === '`') {
              i = skipQuoted2671(src, i, inner);
              continue;
            }
            if (inner === '{') braceDepth += 1;
            else if (inner === '}') braceDepth -= 1;
            i += 1;
          }
          continue;
        }
        if (ch === quote) return i + 1;
        i += 1;
      }
      return src.length;
    };

    const extractCalls2671 = (
      source: string,
      callees: readonly string[]
    ): string[] => {
      const calls: string[] = [];
      let i = 0;
      while (i < source.length) {
        const ch = source[i];
        if (ch === '/' && source[i + 1] === '/') {
          const nl = source.indexOf('\n', i + 2);
          i = nl === -1 ? source.length : nl + 1;
          continue;
        }
        if (ch === '/' && source[i + 1] === '*') {
          const end = source.indexOf('*/', i + 2);
          i = end === -1 ? source.length : end + 2;
          continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {
          i = skipQuoted2671(source, i, ch);
          continue;
        }
        const matchedCallee = callees.find(
          (callee) =>
            source.startsWith(`${callee}(`, i) &&
            (i === 0 || !/[A-Za-z0-9_$.]/.test(source[i - 1] ?? ''))
        );
        if (matchedCallee) {
          const openIdx = i + matchedCallee.length;
          let depth = 0;
          let j = openIdx;
          while (j < source.length) {
            const c = source[j];
            if (c === '/' && source[j + 1] === '/') {
              const nl = source.indexOf('\n', j + 2);
              j = nl === -1 ? source.length : nl + 1;
              continue;
            }
            if (c === '/' && source[j + 1] === '*') {
              const end = source.indexOf('*/', j + 2);
              j = end === -1 ? source.length : end + 2;
              continue;
            }
            if (c === "'" || c === '"' || c === '`') {
              j = skipQuoted2671(source, j, c);
              continue;
            }
            if (c === '(') depth += 1;
            else if (c === ')') {
              depth -= 1;
              if (depth === 0) {
                calls.push(source.slice(i, j + 1));
                i = j + 1;
                break;
              }
            }
            j += 1;
          }
          if (depth !== 0) break;
          continue;
        }
        i += 1;
      }
      return calls;
    };

    const nonTestTsFiles = listExtensionSourceFiles().filter((filePath) => {
      const base = path.basename(filePath);
      return (
        base.endsWith('.ts') &&
        !base.endsWith('.test.ts') &&
        !base.endsWith('-test.ts') &&
        !base.startsWith('test-')
      );
    });
    assert.ok(
      nonTestTsFiles.length > 0,
      'expected non-test .ts files under apps/extension/src'
    );

    let guardedFetchCount = 0;
    let forwardingAdapterCount = 0;
    const filesWithRuntimeFetch = new Set<string>();
    for (const filePath of nonTestTsFiles) {
      const source = fs.readFileSync(filePath, 'utf8');
      const rel = path.relative(__dirname, filePath).replace(/\\/g, '/');
      const calls = extractCalls2671(source, ['this.deps.fetch', 'fetch']);
      if (calls.length === 0) continue;
      filesWithRuntimeFetch.add(rel);
      for (const [idx, call] of calls.entries()) {
        if (
          rel === 'background/service-worker.ts' &&
          call === 'fetch(url, init)' &&
          source.includes('fetch: (url, init) => fetch(url, init)')
        ) {
          forwardingAdapterCount += 1;
          continue;
        }
        guardedFetchCount += 1;
        assert.match(
          call,
          /\bredirect\s*:\s*['"]error['"]/,
          `${rel} fetch call #${idx + 1} must pass redirect: 'error':\n${call}`
        );
      }
    }

    assert.equal(
      forwardingAdapterCount,
      1,
      'expected exactly one ObservationClient fetch forwarding adapter in background/service-worker.ts'
    );
    assert.ok(
      guardedFetchCount >= 7,
      `expected at least 7 guarded runtime fetch calls, found ${guardedFetchCount}`
    );
    for (const expectedRel of [
      'background/observation-client.ts',
      'background/service-worker.ts',
      'sidepanel/sidepanel.ts',
    ]) {
      assert.ok(
        filesWithRuntimeFetch.has(expectedRel),
        `expected ${expectedRel} to contain runtime fetch calls`
      );
    }

    const { releaseResponseBody: releaseObservationBody2671 } =
      await import('./background/observation-client.js');
    const unhandled2671: unknown[] = [];
    const onUnhandled2671 = (reason: unknown) => {
      unhandled2671.push(reason);
    };
    process.on('unhandledRejection', onUnhandled2671);
    try {
      assert.doesNotThrow(
        () => releaseObservationBody2671(null),
        'observation-client null'
      );
      assert.doesNotThrow(
        () => releaseObservationBody2671(undefined),
        'observation-client undefined'
      );
      assert.doesNotThrow(
        () => releaseObservationBody2671({}),
        'observation-client missing body'
      );
      assert.doesNotThrow(
        () => releaseObservationBody2671({ body: null }),
        'observation-client null body'
      );
      assert.doesNotThrow(
        () => releaseObservationBody2671({ body: {} }),
        'observation-client missing cancel'
      );

      let syncThrowCalls = 0;
      assert.doesNotThrow(() => {
        releaseObservationBody2671({
          body: {
            cancel() {
              syncThrowCalls += 1;
              throw new Error('sync cancel throw');
            },
          },
        });
      }, 'observation-client releaseResponseBody must swallow synchronous throw from body.cancel()');
      assert.equal(syncThrowCalls, 1);

      let rejectCalls = 0;
      assert.doesNotThrow(() => {
        releaseObservationBody2671({
          body: {
            cancel() {
              rejectCalls += 1;
              return Promise.reject(new Error('async cancel reject'));
            },
          },
        });
      }, 'observation-client releaseResponseBody must swallow rejected promise from body.cancel()');
      assert.equal(rejectCalls, 1);

      let happyCalls = 0;
      assert.doesNotThrow(() => {
        releaseObservationBody2671({
          body: {
            cancel() {
              happyCalls += 1;
              return Promise.resolve();
            },
          },
        });
      }, 'observation-client releaseResponseBody happy path');
      assert.equal(happyCalls, 1);

      // Exercise sidepanel.ts releaseResponseBody when body.cancel() throws synchronously
      // and when it returns a rejected promise across non-OK sidepanel fetches.
      const g2671 = globalThis as Record<string, unknown>;
      const savedGlobals2671 = ['chrome', 'document', 'fetch'].map(
        (key) => [key, Object.getOwnPropertyDescriptor(g2671, key)] as const
      );
      try {
        let sidepanelSyncCancelCalls = 0;
        let sidepanelRejectCancelCalls = 0;
        let onDomReady2671: (() => void) | undefined;
        const root2671 = {
          innerHTML: '',
          querySelector: () => null,
          querySelectorAll: () => [],
        };
        const radarSlot2671 = { innerHTML: '' };
        const trustSlot2671 = { innerHTML: '' };
        const pinnedSlot2671 = {
          innerHTML: '',
          querySelectorAll: () => [],
        };

        g2671.fetch = async (url: unknown) => {
          const urlStr = String(url);
          if (urlStr.includes('/api/v1/rate/deals')) {
            return {
              ok: false,
              status: 503,
              body: {
                cancel() {
                  sidepanelSyncCancelCalls += 1;
                  throw new Error('sidepanel sync cancel throw');
                },
              },
            } as unknown as Response;
          }
          return {
            ok: false,
            status: 503,
            body: {
              cancel() {
                sidepanelRejectCancelCalls += 1;
                return Promise.reject(
                  new Error('sidepanel async cancel reject')
                );
              },
            },
          } as unknown as Response;
        };

        const cats2671 = readLocaleCatalogues();
        g2671.chrome = {
          i18n: {
            getMessage: (key: string) => cats2671.en[key]?.message ?? '',
          },
          runtime: {
            sendMessage: async () => ({
              ok: true,
              settings: {
                apiBaseUrl: 'https://rate.vn',
                crowdContributeOptIn: false,
                checkoutGuardEnabled: true,
              },
              signal: null,
              data: null,
            }),
          },
          storage: {
            local: {
              get: async () => ({
                apiBaseUrl: 'https://rate.vn',
                crowdContributeOptIn: false,
                pinnedAlerts: [
                  {
                    slug: 'iphone-16-pro-256gb',
                    productName: 'iPhone 16 Pro 256GB',
                    categorySlug: 'smartphones',
                    targetPriceVnd: 24_690_000,
                    bestPriceAtPinVnd: 25_990_000,
                    pinnedAt: '2026-12-01T00:00:00.000Z',
                  },
                ],
              }),
            },
            onChanged: {
              addListener: () => {},
            },
          },
        };
        g2671.document = {
          documentElement: {},
          title: '',
          querySelectorAll: () => [],
          getElementById: (id: string) => {
            switch (id) {
              case 'panel-root':
                return root2671;
              case 'deal-radar-slot':
                return radarSlot2671;
              case 'merchant-trust-slot':
                return trustSlot2671;
              case 'pinned-alerts-slot':
                return pinnedSlot2671;
              default:
                return null;
            }
          },
          addEventListener: (ev: string, cb: () => void) => {
            if (ev === 'DOMContentLoaded') onDomReady2671 = cb;
          },
        };

        await import(
          new URL('./sidepanel/sidepanel.js?case=2671', import.meta.url).href
        );
        onDomReady2671!();
        await new Promise((r) => setTimeout(r, 30));

        assert.ok(
          sidepanelSyncCancelCalls >= 1,
          'sidepanel deals !res.ok must invoke body.cancel() and swallow sync throw'
        );
        assert.ok(
          sidepanelRejectCancelCalls >= 1,
          'sidepanel merchants/watchlist !res.ok must invoke body.cancel() and swallow rejected promise'
        );
      } finally {
        for (const [key, desc] of savedGlobals2671) {
          if (desc) Object.defineProperty(g2671, key, desc);
          else delete g2671[key];
        }
      }

      await new Promise((r) => setTimeout(r, 20));
      assert.equal(
        unhandled2671.length,
        0,
        'releaseResponseBody must not emit unhandled rejections'
      );
    } finally {
      process.off('unhandledRejection', onUnhandled2671);
    }

    console.log(
      '  ✅ [DOS/Rate#2671: recursive extension fetch redirect guard and releaseResponseBody sync-throw hardening] Verified'
    );
  }

  // DOS/Rate#2677: malformed/invalid canonicalUrl must not throw TypeError in ecommerce-detector
  {
    const malformedUrls = [
      '',
      'not-a-valid-url',
      '/relative/path/only',
      'https://[invalid-host',
      'http://:80',
      'shopee.vn/item-i.1.2',
    ];
    for (const badUrl of malformedUrls) {
      assert.doesNotThrow(() => {
        const parsedPath = extractSafePathnameFromCanonicalUrl(badUrl);
        assert.equal(
          parsedPath,
          null,
          `Malformed canonicalUrl should return null pathname: ${badUrl}`
        );
      });
      assert.doesNotThrow(() => {
        const signal = extractProductSignalFromDom(
          {
            querySelectorAll: () => [],
            querySelector: () => null,
            title: '',
          } as unknown as Document,
          badUrl
        );
        assert.equal(
          signal,
          null,
          `extractProductSignalFromDom must return null on malformed URL: ${badUrl}`
        );
      });
    }
    assert.equal(
      extractSafePathnameFromCanonicalUrl('https://shopee.vn/item-i.1.2'),
      '/item-i.1.2',
      'Valid canonicalUrl must return its parsed pathname'
    );
    console.log(
      '  ✅ [DOS/Rate#2677: safe canonicalUrl pathname parsing in ecommerce-detector] Verified'
    );
  }

  // DOS/Rate#2696: validate lookup JSON payload shape and own-property checks in onboarding storage listener
  {
    assert.deepEqual(parseLookupJsonPayload(null), { ok: false });
    assert.deepEqual(parseLookupJsonPayload([]), { ok: false });
    assert.deepEqual(parseLookupJsonPayload(42), { ok: false });
    assert.deepEqual(parseLookupJsonPayload('str'), { ok: false });
    assert.deepEqual(parseLookupJsonPayload({ ok: false }), { ok: false });
    assert.deepEqual(parseLookupJsonPayload({ ok: true, data: null }), {
      ok: true,
      data: null,
    });
    assert.deepEqual(parseLookupJsonPayload({ ok: true }), {
      ok: true,
      data: null,
    });
    assert.deepEqual(parseLookupJsonPayload({ ok: true, data: [] }), {
      ok: false,
    });
    assert.deepEqual(parseLookupJsonPayload({ ok: true, data: 'bad' }), {
      ok: false,
    });
    assert.deepEqual(
      parseLookupJsonPayload({ ok: true, data: { matched: true } }),
      {
        ok: true,
        data: { matched: true },
      }
    );

    const inheritedProto = { ok: false, data: { matched: true } };
    const inheritedPayload = Object.create(inheritedProto) as Record<
      string,
      unknown
    >;
    assert.deepEqual(
      parseLookupJsonPayload(inheritedPayload),
      { ok: true, data: null },
      'parseLookupJsonPayload must ignore inherited ok/data properties'
    );

    const onboardingSrc = fs.readFileSync(
      path.resolve(__dirname, 'onboarding/onboarding.ts'),
      'utf8'
    );
    assert.ok(
      onboardingSrc.includes(
        "Object.prototype.hasOwnProperty.call(\n      changes,\n      'crowdContributeOptIn'"
      ) ||
        onboardingSrc.includes(
          "Object.prototype.hasOwnProperty.call(changes, 'crowdContributeOptIn')"
        ),
      'onboarding.ts must check crowdContributeOptIn via Object.prototype.hasOwnProperty.call'
    );
    assert.ok(
      onboardingSrc.includes(
        "Object.prototype.hasOwnProperty.call(\n      changes,\n      'crowdConsentVersion'"
      ) ||
        onboardingSrc.includes(
          "Object.prototype.hasOwnProperty.call(changes, 'crowdConsentVersion')"
        ),
      'onboarding.ts must check crowdConsentVersion via Object.prototype.hasOwnProperty.call'
    );
    assert.ok(
      !onboardingSrc.includes('in changes'),
      'onboarding.ts must not use `in changes` for storage change keys'
    );

    console.log(
      '  ✅ [DOS/Rate#2696: parseLookupJsonPayload validation and onboarding own-property storage guard] Verified'
    );
  }

  // DOS/Rate#2708: harden sidepanel Deal Radar & Merchant Trust feed parsers and sorting
  {
    const {
      parseDealRadarFeedPayload,
      parseMerchantTrustFeedPayload,
      sortMerchantTrustFeed,
    } = await import('./sidepanel/panel-view.js');

    // 1. parseDealRadarFeedPayload rejects null, primitives, arrays, ok:false, non-object data
    for (const badPayload of [
      null,
      undefined,
      false,
      42,
      'str',
      [],
      { ok: false, data: { genuineDeals: [{ id: 'd1' }] } },
      { ok: true },
      { ok: true, data: null },
      { ok: true, data: [] },
      { ok: true, data: 'bad' },
      { ok: true, data: 123 },
      {
        ok: true,
        data: { genuineDeals: [], fakeSaleTraps: [], priceSpreadLeaders: [] },
      },
      { ok: true, data: { genuineDeals: [null, 'x', 1, []] } },
    ]) {
      assert.equal(
        parseDealRadarFeedPayload(badPayload),
        null,
        'parseDealRadarFeedPayload must return null for malformed or empty payload'
      );
    }

    // Inherited Object.prototype / prototype-chain keys must be ignored
    const inheritedRadarProto = {
      ok: false,
      data: { genuineDeals: [{ id: 'proto-deal' }] },
    };
    assert.equal(
      parseDealRadarFeedPayload(Object.create(inheritedRadarProto)),
      null,
      'parseDealRadarFeedPayload must ignore inherited ok and data keys'
    );
    const inheritedDataProto = {
      genuineDeals: [{ id: 'proto-deal' }],
      fakeSaleTraps: [{ id: 'proto-trap' }],
      priceSpreadLeaders: [{ id: 'proto-spread' }],
    };
    assert.equal(
      parseDealRadarFeedPayload({
        ok: true,
        data: Object.create(inheritedDataProto),
      }),
      null,
      'parseDealRadarFeedPayload must ignore inherited genuineDeals/fakeSaleTraps/priceSpreadLeaders keys'
    );

    // Filters nested arrays, primitives, and null inside feed arrays while keeping valid plain records
    const parsedRadar = parseDealRadarFeedPayload({
      data: {
        genuineDeals: [null, 1, 'bad', ['nested'], { id: 'deal-1' }],
        fakeSaleTraps: ['bad', [], { id: 'trap-1' }],
        priceSpreadLeaders: [false, { id: 'spread-1' }, null],
      },
    });
    assert.deepEqual(parsedRadar, {
      genuineDeals: [{ id: 'deal-1' }] as unknown as never[],
      fakeSaleTraps: [{ id: 'trap-1' }] as unknown as never[],
      priceSpreadLeaders: [{ id: 'spread-1' }] as unknown as never[],
    });

    // 2. parseMerchantTrustFeedPayload rejects malformed shapes and nested arrays
    for (const badTrustPayload of [
      null,
      undefined,
      true,
      0,
      'merchants',
      [],
      { ok: false, data: [{ id: 'm1' }] },
      { ok: true },
      { ok: true, data: null },
      { ok: true, data: {} },
      { ok: true, data: 'bad' },
      { ok: true, data: [null, 123, 'str', ['nested-array']] },
    ]) {
      assert.deepEqual(
        parseMerchantTrustFeedPayload(badTrustPayload),
        [],
        'parseMerchantTrustFeedPayload must return [] for malformed payload'
      );
    }

    const inheritedTrustProto = {
      ok: true,
      data: [{ id: 'proto-merchant' }],
    };
    assert.deepEqual(
      parseMerchantTrustFeedPayload(Object.create(inheritedTrustProto)),
      [],
      'parseMerchantTrustFeedPayload must ignore inherited ok and data keys'
    );
    assert.deepEqual(
      parseMerchantTrustFeedPayload({
        ok: true,
        data: [null, ['nested'], 'x', { id: 'm1', trust_score: 90 }],
      }),
      [{ id: 'm1', trust_score: 90 }] as unknown as never[]
    );

    // 3. sortMerchantTrustFeed handles non-finite scores/counts, platform priority, and immutability
    const makeMerchant = (
      id: string,
      platform: string,
      trustScore: unknown,
      productCount: unknown
    ) =>
      ({
        id,
        platform,
        name: `Merchant ${id}`,
        slug: id,
        is_official: false,
        dosafe_risk_score: null,
        review_risk_score: null,
        risk_score: null,
        trust_score: trustScore as number | null,
        product_count: productCount as number,
      }) as const;

    const unsorted = [
      makeMerchant('m-nan', 'lazada', Number.NaN, 999),
      makeMerchant('m-inf-score', 'lazada', Number.POSITIVE_INFINITY, 500),
      makeMerchant('m-str-score', 'lazada', '95', 300),
      makeMerchant('m-null-score', 'lazada', null, 200),
      makeMerchant('m-undef-score', 'lazada', undefined, 100),
      makeMerchant('m-zero-score', 'lazada', 0, 'abc'),
      makeMerchant('m-tie-inf-count', 'lazada', 80, Number.POSITIVE_INFINITY),
      makeMerchant('m-tie-neg-count', 'lazada', 80, -5),
      makeMerchant('m-tie-valid-low', 'lazada', 80, 12),
      makeMerchant('m-tie-valid-high', 'lazada', 80, 50),
      makeMerchant('m-shopee-low', 'Shopee', 40, 10),
      makeMerchant('m-shopee-high', 'shopee', 85, 5),
    ];
    const snapshotBeforeSort = unsorted.map((m) => m.id);

    const sortedShopeeFirst = sortMerchantTrustFeed(unsorted, ' SHOPEE ');
    assert.deepEqual(
      unsorted.map((m) => m.id),
      snapshotBeforeSort,
      'sortMerchantTrustFeed must not mutate the input array'
    );
    assert.notEqual(
      sortedShopeeFirst,
      unsorted,
      'sortMerchantTrustFeed must return a shallow copy'
    );
    assert.deepEqual(
      sortedShopeeFirst.slice(0, 7).map((m) => m.id),
      [
        'm-shopee-high',
        'm-shopee-low',
        'm-tie-valid-high',
        'm-tie-valid-low',
        'm-tie-inf-count',
        'm-tie-neg-count',
        'm-zero-score',
      ],
      'sortMerchantTrustFeed must rank matching platform first, then finite trust_score desc, then finite product_count desc'
    );
    // All non-finite / null / undefined / string trust_score items sort after finite trust_score=0
    const nonFiniteIds = new Set([
      'm-nan',
      'm-inf-score',
      'm-str-score',
      'm-null-score',
      'm-undef-score',
    ]);
    assert.deepEqual(
      new Set(sortedShopeeFirst.slice(7).map((m) => m.id)),
      nonFiniteIds,
      'All non-finite trust_score entries must sort last behind trust_score=0'
    );
    // Among equal non-finite trust_score (-1), product_count desc still orders finite counts ahead of 0
    assert.deepEqual(
      sortedShopeeFirst.slice(7).map((m) => m.id),
      ['m-nan', 'm-inf-score', 'm-str-score', 'm-null-score', 'm-undef-score']
    );

    // Without platform filter, higher trust_score wins regardless of platform
    const sortedNoPlatform = sortMerchantTrustFeed(unsorted, null);
    assert.equal(sortedNoPlatform[0]?.id, 'm-shopee-high');
    assert.equal(sortedNoPlatform[1]?.id, 'm-tie-valid-high');

    // Sidepanel loaders handle malformed res.json() safely without crashing or mutating slots
    const sidepanelSrc = fs.readFileSync(
      path.resolve(__dirname, 'sidepanel/sidepanel.ts'),
      'utf8'
    );
    assert.ok(
      sidepanelSrc.includes('parseDealRadarFeedPayload('),
      'sidepanel.ts must parse deal radar payload via parseDealRadarFeedPayload'
    );
    assert.ok(
      sidepanelSrc.includes('parseMerchantTrustFeedPayload('),
      'sidepanel.ts must parse merchant trust payload via parseMerchantTrustFeedPayload'
    );
    const panelViewSrc2708 = fs.readFileSync(
      path.resolve(__dirname, 'sidepanel/panel-view.ts'),
      'utf8'
    );
    assert.ok(
      sidepanelSrc.includes('renderMerchantTrustDirectoryCardHtml('),
      'sidepanel.ts must render merchant trust directory via renderMerchantTrustDirectoryCardHtml'
    );
    assert.ok(
      panelViewSrc2708.includes('sortMerchantTrustFeed('),
      'panel-view.ts must sort merchant trust feed via sortMerchantTrustFeed'
    );
    assert.ok(
      sidepanelSrc.includes('readJsonResponseSafely('),
      'sidepanel.ts must guard res.json() parsing via readJsonResponseSafely'
    );

    console.log(
      '  ✅ [DOS/Rate#2708: sidepanel deal radar and merchant trust feed parsers and sorting] Verified'
    );
  }

  // --- DOS/Rate#2726: array priceSpecification & JSON-LD plain-record / ownProp hardening ---
  {
    // Array priceSpecification: single entry and multi-entry fallback
    assert.deepEqual(
      extractPriceFromJsonLdOffers({
        '@type': 'Offer',
        priceSpecification: [
          { '@type': 'UnitPriceSpecification', price: 19_990_000 },
        ],
      }),
      { price: 19_990_000, originalPrice: null },
      'Array priceSpecification must resolve price from UnitPriceSpecification entry'
    );

    assert.deepEqual(
      extractPriceFromJsonLdOffers({
        '@type': 'Offer',
        highPrice: 22_990_000,
        priceSpecification: [
          { '@type': 'UnitPriceSpecification', priceCurrency: 'VND' },
          { '@type': 'UnitPriceSpecification', price: '19.990.000 VND' },
        ],
      }),
      { price: 19_990_000, originalPrice: 22_990_000 },
      'Multi-entry priceSpecification must fall through entry without price and preserve highPrice'
    );

    // Single object priceSpecification
    assert.deepEqual(
      extractPriceFromJsonLdOffers({
        '@type': 'Offer',
        priceSpecification: { price: 15_990_000 },
      }),
      { price: 15_990_000, originalPrice: null },
      'Single object priceSpecification must resolve price'
    );

    // Own offer price takes precedence over priceSpecification
    assert.deepEqual(
      extractPriceFromJsonLdOffers({
        '@type': 'Offer',
        price: 14_990_000,
        priceSpecification: [{ price: 19_990_000 }],
      }),
      { price: 14_990_000, originalPrice: null },
      'Direct offer.price must take precedence over priceSpecification'
    );

    // Nested arrays inside offers / priceSpecification / @graph skipped cleanly
    assert.deepEqual(
      extractPriceFromJsonLdOffers([
        [{ price: 12_000_000 }],
        { price: 15_000_000 },
      ]),
      { price: 15_000_000, originalPrice: null },
      'Nested array inside offers array must be skipped cleanly'
    );

    assert.deepEqual(
      extractPriceFromJsonLdOffers({
        '@type': 'AggregateOffer',
        offers: [[{ price: 12_000_000 }], { price: 18_000_000 }],
      }),
      { price: 18_000_000, originalPrice: null },
      'Nested array inside AggregateOffer.offers must be skipped cleanly'
    );

    assert.deepEqual(
      extractPriceFromJsonLdOffers({
        '@type': 'Offer',
        priceSpecification: [[{ price: 12_000_000 }], { price: 15_990_000 }],
      }),
      { price: 15_990_000, originalPrice: null },
      'Nested array inside priceSpecification must be skipped cleanly'
    );

    const filteredOfferList = jsonLdOfferList([
      [{ availability: 'InStock' }],
      { availability: 'InStock' },
    ]);
    assert.equal(filteredOfferList.length, 1);
    assert.equal(filteredOfferList[0]?.availability, 'InStock');

    const graphWithNestedArray = flattenJsonLdEntities({
      '@graph': [['not-a-record'], { '@type': 'Product', name: 'Valid Item' }],
    });
    assert.equal(graphWithNestedArray.length, 2);
    assert.ok(
      graphWithNestedArray.every(
        (entity) =>
          typeof entity === 'object' &&
          entity !== null &&
          !Array.isArray(entity)
      )
    );
    assert.equal(graphWithNestedArray[1]?.name, 'Valid Item');

    assert.equal(
      isJsonLdProductEntity([{ '@type': 'Product' }] as unknown as Record<
        string,
        unknown
      >),
      false
    );
    assert.deepEqual(
      extractRatingFromJsonLd([{ ratingValue: 4.5, reviewCount: 10 }]),
      { ratingStar: null, ratingCount: null }
    );

    // Inherited Object.prototype keys must be ignored cleanly
    const pollutedKeys: Array<[string, unknown]> = [
      ['@graph', [{ '@type': 'Product', name: 'Polluted' }]],
      ['@type', 'Product'],
      ['offers', [{ price: 11_110_000, availability: 'InStock' }]],
      ['price', 11_110_000],
      ['lowPrice', 11_110_000],
      ['highPrice', 22_220_000],
      ['priceSpecification', [{ price: 11_110_000 }]],
      ['availability', 'InStock'],
      ['inventoryLevel', 42],
      ['value', 42],
      ['ratingValue', 4.9],
      ['ratingCount', 99],
      ['reviewCount', 99],
    ];
    for (const [key, value] of pollutedKeys) {
      Object.defineProperty(Object.prototype, key, {
        value,
        configurable: true,
        writable: true,
      });
    }
    try {
      assert.equal(flattenJsonLdEntities({}).length, 1);
      assert.equal(isJsonLdProductEntity({}), false);
      assert.deepEqual(extractPriceFromJsonLdOffers({}), {
        price: null,
        originalPrice: null,
      });
      assert.deepEqual(jsonLdOfferList({}), [{}]);
      assert.deepEqual(extractStockFromJsonLdOffers({}), {
        stockState: null,
        stockQty: null,
      });
      assert.deepEqual(
        extractStockFromJsonLdOffers({
          availability: 'InStock',
          inventoryLevel: {},
        }),
        { stockState: 'in_stock', stockQty: null }
      );
      assert.deepEqual(extractRatingFromJsonLd({}), {
        ratingStar: null,
        ratingCount: null,
      });
    } finally {
      for (const [key] of pollutedKeys) {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }

    console.log(
      '  ✅ [DOS/Rate#2726: array priceSpecification & JSON-LD prototype/array hardening] Verified'
    );
  }

  // --- DOS/Rate#2734: plain-record & own-property guards in security-guards.ts ---
  {
    const {
      filterValidSparklinePrices,
      formatSafeExtensionPrice,
      formatSafeNumber,
      isOnboardingSender,
      isPrivilegedExtensionSender,
      resolveLookupPriceCurrency,
      sanitizeExtensionProductSignal,
      shouldRenderTrustPill,
    } = await import('./security-guards.js');

    const expectedDefaultSignal = {
      platform: 'shopee',
      canonicalUrl: '',
      externalItemId: null,
      externalShopId: null,
      title: '',
      selectedVariant: null,
      price: null,
      originalPrice: null,
      ratingStar: null,
      ratingCount: null,
      skuId: null,
      stockState: 'unknown',
      stockQty: null,
      extractorSource: 'dom',
    };

    // Array inputs fall back cleanly to safe defaults without leaking indices
    assert.deepEqual(
      sanitizeExtensionProductSignal([] as never),
      expectedDefaultSignal
    );
    const arraySignalWithProps = Object.assign(['lazada', 'extra'], {
      platform: 'lazada',
      title: 'Array Signal',
      price: 15_000_000,
    });
    const sanitizedArraySignal = sanitizeExtensionProductSignal(
      arraySignalWithProps as never
    );
    assert.deepEqual(sanitizedArraySignal, expectedDefaultSignal);
    assert.equal(Object.hasOwn(sanitizedArraySignal, '0'), false);

    assert.equal(formatSafeNumber('not-a-number', [] as never), '0');
    const arrayOptsWithProps = Object.assign([], {
      decimals: 2,
      min: 50,
      max: 60,
      fallback: 42,
      locale: 'vi',
    });
    assert.equal(formatSafeNumber(12.345, arrayOptsWithProps as never), '12');
    assert.equal(formatSafeNumber('bad', arrayOptsWithProps as never), '0');
    assert.equal(resolveLookupPriceCurrency([] as never), 'VND');
    assert.equal(shouldRenderTrustPill([] as never), false);
    assert.equal(
      formatSafeExtensionPrice(25_000_000, [] as never),
      `${(25_000_000).toLocaleString('vi-VN')} ₫`
    );

    // Inherited Object.prototype keys must be ignored cleanly
    const pollutedSignalAndOptionKeys: Array<[string, unknown]> = [
      ['platform', 'lazada'],
      ['url', 'https://lazada.vn/polluted-item-i123.html'],
      ['canonicalUrl', 'https://shopee.vn/polluted-item-i.1.2'],
      ['externalItemId', '999'],
      ['externalShopId', '888'],
      ['title', 'Polluted Product'],
      ['selectedVariant', 'Polluted Variant'],
      ['price', 19_990_000],
      ['originalPrice', 25_990_000],
      ['ratingStar', 4.9],
      ['ratingCount', 123],
      ['skuId', 'sku-polluted'],
      ['stockState', 'in_stock'],
      ['stockQty', 55],
      ['extractorSource', 'json_ld'],
      ['min', 50],
      ['max', 60],
      ['decimals', 2],
      ['fallback', 42],
      ['locale', 'vi'],
      ['currency', 'PCT'],
      ['fallbackText', 'Polluted Fallback'],
      ['categorySlug', 'bank-savings'],
      ['matchStatus', 'exact_listing'],
    ];
    for (const [key, value] of pollutedSignalAndOptionKeys) {
      Object.defineProperty(Object.prototype, key, {
        value,
        configurable: true,
        writable: true,
      });
    }
    try {
      assert.deepEqual(
        sanitizeExtensionProductSignal({} as never),
        expectedDefaultSignal,
        'sanitizeExtensionProductSignal must ignore inherited Object.prototype keys'
      );
      assert.equal(
        formatSafeNumber('not-a-number', {}),
        '0',
        'formatSafeNumber must ignore inherited fallback/min/max/decimals/locale keys'
      );
      assert.equal(
        formatSafeNumber(12.345, {}),
        '12',
        'formatSafeNumber must ignore inherited clamping and decimals options'
      );
      assert.equal(resolveLookupPriceCurrency({}), 'VND');
      assert.equal(shouldRenderTrustPill({}), false);
      assert.equal(
        formatSafeExtensionPrice(25_000_000, {}),
        `${(25_000_000).toLocaleString('vi-VN')} ₫`
      );
      assert.deepEqual(filterValidSparklinePrices([{} as never]), []);
      assert.equal(isOnboardingSender({}, 'ext-own'), false);
      assert.equal(isPrivilegedExtensionSender({}, 'ext-own'), true);
    } finally {
      for (const [key] of pollutedSignalAndOptionKeys) {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }

    // Valid product signals and safe number formatting keep exact parity
    const validSanitizedSignal = sanitizeExtensionProductSignal({
      platform: '  TIKI ',
      canonicalUrl: 'https://tiki.vn/iphone-16-p123.html?spid=456',
      externalItemId: '123',
      externalShopId: 'shop-1',
      title: '  Apple iPhone 16 128GB  ',
      selectedVariant: '  Black  ',
      price: 19_990_000,
      originalPrice: 22_990_000,
      ratingStar: 4.856,
      ratingCount: 250,
      skuId: 'SKU_16_BLK',
      stockState: 'in_stock',
      stockQty: 12,
      extractorSource: 'json_ld',
    });
    assert.deepEqual(validSanitizedSignal, {
      platform: 'tiki',
      canonicalUrl: 'https://tiki.vn/iphone-16-p123.html',
      externalItemId: '123',
      externalShopId: 'shop-1',
      title: 'Apple iPhone 16 128GB',
      selectedVariant: 'Black',
      price: 19_990_000,
      originalPrice: 22_990_000,
      ratingStar: 4.86,
      ratingCount: 250,
      skuId: 'SKU_16_BLK',
      stockState: 'in_stock',
      stockQty: 12,
      extractorSource: 'json_ld',
    });
    assert.equal(
      formatSafeNumber(4.567, { min: 0, max: 5, decimals: 2 }, 'vi'),
      '4,57'
    );
    assert.equal(
      formatSafeNumber(1250.5, {
        min: 0,
        max: 5000,
        decimals: 1,
        locale: 'en',
      }),
      '1250.5'
    );
    assert.equal(
      formatSafeNumber('invalid', {
        min: 1,
        max: 10,
        decimals: 1,
        fallback: 5,
      }),
      '5.0'
    );

    console.log(
      '  ✅ [DOS/Rate#2734: plain-record & own-property guards in security-guards] Verified'
    );
  }

  // --- DOS/Rate#2772: plain-record & own-property guards in verdict-display.ts ---
  {
    const { verdictTexts, resolveActionBadge } =
      await import('./verdict-display.js');
    const { formatCatalogueEntry } = await import('./i18n.js');
    const catalogues2772 = readLocaleCatalogues();
    const globalWithChrome2772 = globalThis as { chrome?: unknown };
    const previousChrome2772 = globalWithChrome2772.chrome;
    globalWithChrome2772.chrome = {
      i18n: {
        getMessage: (name: string, subs?: string | string[]) => {
          const entry = catalogues2772.en[name];
          if (!entry) return '';
          const list = Array.isArray(subs)
            ? subs
            : subs !== undefined
              ? [subs]
              : [];
          return formatCatalogueEntry(entry, list);
        },
      },
    };

    try {
      // 1. Array-shaped assessment, messageParams, lookup, and priceAssessment (including expando arrays)
      assert.deepEqual(verdictTexts([] as never), {
        label: '',
        explanation: '',
      });
      const expandoAssessment = Object.assign([], {
        badgeLabel: 'Array badge',
        explanation: 'Array explanation',
        messageKey: 'genuine_deal',
        messageParams: {
          effectivePrice: 20_000_000,
          marketMedianPrice: 21_000_000,
        },
        currency: 'VND',
      });
      assert.deepEqual(verdictTexts(expandoAssessment as never), {
        label: '',
        explanation: '',
      });
      const expandoParams = Object.assign([], {
        effectivePrice: 20_000_000,
        marketMedianPrice: 21_000_000,
      });
      assert.deepEqual(
        verdictTexts({
          badgeLabel: 'Server label',
          explanation: 'Server explanation',
          messageKey: 'genuine_deal',
          messageParams: expandoParams as never,
          currency: 'VND',
        }),
        { label: 'Server label', explanation: 'Server explanation' }
      );
      assert.deepEqual(
        verdictTexts({
          badgeLabel: 'Server label',
          explanation: 'Server explanation',
          messageKey: 'fair_market',
          messageParams: [] as never,
        }),
        { label: 'Server label', explanation: 'Server explanation' }
      );

      assert.deepEqual(resolveActionBadge([] as never), {
        text: '',
        color: null,
      });
      const expandoLookup = Object.assign([], {
        matchStatus: 'exact_listing',
        isAccessoryOrPart: false,
        priceAssessment: { verdict: 'genuine_deal', implausiblyLow: true },
      });
      assert.deepEqual(resolveActionBadge(expandoLookup as never), {
        text: '',
        color: null,
      });
      const expandoPriceAssessment = Object.assign([], {
        verdict: 'genuine_deal',
        implausiblyLow: true,
      });
      assert.deepEqual(
        resolveActionBadge({
          matchStatus: 'exact_listing',
          isAccessoryOrPart: false,
          priceAssessment: expandoPriceAssessment as never,
        }),
        { text: '?', color: '#6b7280' }
      );

      // 2. Prototype-inherited properties ignored cleanly (Object.create + Object.prototype pollution)
      const protoAssessment = Object.create({
        badgeLabel: 'Inherited label',
        explanation: 'Inherited explanation',
        messageKey: 'genuine_deal',
        messageParams: {
          effectivePrice: 20_000_000,
          marketMedianPrice: 21_000_000,
        },
        currency: 'VND',
      });
      assert.deepEqual(verdictTexts(protoAssessment), {
        label: '',
        explanation: '',
      });

      const protoMessageKeyAssessment = Object.create({
        messageKey: 'genuine_deal',
        messageParams: {
          effectivePrice: 20_000_000,
          marketMedianPrice: 21_000_000,
        },
      });
      protoMessageKeyAssessment.badgeLabel = 'Own label';
      protoMessageKeyAssessment.explanation = 'Own explanation';
      assert.deepEqual(verdictTexts(protoMessageKeyAssessment), {
        label: 'Own label',
        explanation: 'Own explanation',
      });

      const protoParams = Object.create({
        effectivePrice: 20_000_000,
        marketMedianPrice: 21_000_000,
      });
      assert.deepEqual(
        verdictTexts({
          badgeLabel: 'Fallback label',
          explanation: 'Fallback explanation',
          messageKey: 'genuine_deal',
          messageParams: protoParams,
          currency: 'VND',
        }),
        { label: 'Fallback label', explanation: 'Fallback explanation' }
      );

      const protoCurrencyAssessment = Object.create({ currency: 'PCT' });
      protoCurrencyAssessment.badgeLabel = 'Fallback label';
      protoCurrencyAssessment.explanation = 'Fallback explanation';
      protoCurrencyAssessment.messageKey = 'genuine_deal';
      protoCurrencyAssessment.messageParams = {
        effectivePrice: 5,
        marketMedianPrice: 6,
      };
      assert.deepEqual(verdictTexts(protoCurrencyAssessment), {
        label: 'Genuinely good price',
        explanation:
          'The current price (5 ₫) is near its historic low (market median: 6 ₫).',
      });

      assert.deepEqual(
        resolveActionBadge(Object.create({ matchStatus: 'not_found' })),
        { text: '?', color: '#6b7280' }
      );
      assert.deepEqual(
        resolveActionBadge(
          Object.create({
            matchStatus: 'exact_listing',
            isAccessoryOrPart: true,
            priceAssessment: { verdict: 'genuine_deal', implausiblyLow: true },
          })
        ),
        { text: '?', color: '#6b7280' }
      );
      assert.deepEqual(
        resolveActionBadge({
          matchStatus: 'exact_listing',
          isAccessoryOrPart: false,
          priceAssessment: Object.create({
            verdict: 'genuine_deal',
            implausiblyLow: true,
          }),
        }),
        { text: '?', color: '#6b7280' }
      );
      assert.deepEqual(
        resolveActionBadge({
          matchStatus: 'exact_listing',
          isAccessoryOrPart: false,
          priceAssessment: Object.create({ verdict: 'accessory_skip' }),
        }),
        { text: '?', color: '#6b7280' }
      );

      const pollutedVerdictKeys: Array<[string, unknown]> = [
        ['badgeLabel', 'Polluted label'],
        ['explanation', 'Polluted explanation'],
        ['messageKey', 'genuine_deal'],
        [
          'messageParams',
          { effectivePrice: 20_000_000, marketMedianPrice: 21_000_000 },
        ],
        ['currency', 'PCT'],
        ['effectivePrice', 20_000_000],
        ['marketMedianPrice', 21_000_000],
        ['matchStatus', 'not_found'],
        ['isAccessoryOrPart', true],
        ['priceAssessment', { verdict: 'genuine_deal', implausiblyLow: true }],
        ['verdict', 'genuine_deal'],
        ['implausiblyLow', true],
      ];
      for (const [key, value] of pollutedVerdictKeys) {
        Object.defineProperty(Object.prototype, key, {
          value,
          configurable: true,
          writable: true,
        });
      }
      try {
        assert.deepEqual(verdictTexts({} as never), {
          label: '',
          explanation: '',
        });
        assert.deepEqual(
          verdictTexts({
            badgeLabel: 'Own fallback',
            explanation: 'Own fallback explanation',
            messageKey: 'genuine_deal',
            messageParams: {},
          }),
          { label: 'Own fallback', explanation: 'Own fallback explanation' }
        );
        assert.deepEqual(resolveActionBadge({} as never), {
          text: '?',
          color: '#6b7280',
        });
        assert.deepEqual(
          resolveActionBadge({
            matchStatus: 'exact_listing',
            priceAssessment: {} as never,
          } as never),
          { text: '?', color: '#6b7280' }
        );
      } finally {
        for (const [key] of pollutedVerdictKeys) {
          delete (Object.prototype as Record<string, unknown>)[key];
        }
      }

      // 3. Valid Object.create(null) assessment, messageParams, lookup, and priceAssessment
      const nullProtoParams = Object.create(null) as Record<string, unknown>;
      nullProtoParams.effectivePrice = 23_000_000;
      nullProtoParams.marketMedianPrice = 21_000_000;
      nullProtoParams.vsMarketMedianPct = 9.5;
      const nullProtoAssessment = Object.create(null) as Record<
        string,
        unknown
      >;
      nullProtoAssessment.badgeLabel = 'Fallback';
      nullProtoAssessment.explanation = 'Fallback';
      nullProtoAssessment.messageKey = 'above_market';
      nullProtoAssessment.currency = 'VND';
      nullProtoAssessment.messageParams = nullProtoParams;
      assert.deepEqual(verdictTexts(nullProtoAssessment as never), {
        label: 'Above market +9.5%',
        explanation:
          'The price shown (23,000,000 ₫) is about 9.5% above the market median (21,000,000 ₫), but the store shows no inflated list price.',
      });

      const nullProtoPctParams = Object.create(null) as Record<string, unknown>;
      nullProtoPctParams.effectivePrice = 3.5;
      nullProtoPctParams.marketMedianPrice = 4.5;
      const nullProtoPctAssessment = Object.create(null) as Record<
        string,
        unknown
      >;
      nullProtoPctAssessment.badgeLabel = 'Fallback';
      nullProtoPctAssessment.explanation = 'Fallback';
      nullProtoPctAssessment.messageKey = 'genuine_deal';
      nullProtoPctAssessment.currency = 'PCT';
      nullProtoPctAssessment.messageParams = nullProtoPctParams;
      assert.deepEqual(verdictTexts(nullProtoPctAssessment as never), {
        label: 'Genuinely good price',
        explanation:
          'The current price (3.5%) is near its historic low (market median: 4.5%).',
      });

      const nullProtoBadgePriceAssessment = Object.create(null) as Record<
        string,
        unknown
      >;
      nullProtoBadgePriceAssessment.verdict = 'genuine_deal';
      nullProtoBadgePriceAssessment.implausiblyLow = false;
      const nullProtoLookup = Object.create(null) as Record<string, unknown>;
      nullProtoLookup.matchStatus = 'exact_listing';
      nullProtoLookup.isAccessoryOrPart = false;
      nullProtoLookup.priceAssessment = nullProtoBadgePriceAssessment;
      assert.deepEqual(resolveActionBadge(nullProtoLookup as never), {
        text: 'DEAL',
        color: '#2dba69',
      });

      nullProtoBadgePriceAssessment.implausiblyLow = true;
      assert.deepEqual(resolveActionBadge(nullProtoLookup as never), {
        text: '!',
        color: '#f59e0b',
      });

      nullProtoLookup.isAccessoryOrPart = true;
      assert.deepEqual(resolveActionBadge(nullProtoLookup as never), {
        text: '',
        color: null,
      });
    } finally {
      globalWithChrome2772.chrome = previousChrome2772;
    }

    console.log(
      '  ✅ [DOS/Rate#2772: plain-record & own-property guards in verdict-display] Verified'
    );
  }

  // --- DOS/Rate#2814: plain-record, own-property & safe-key guards in rate-limit ---
  {
    const {
      parseRetryAfterSeconds,
      rateLimitedUntilMs,
      cooldownSecondsLeft,
      DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS,
      MAX_RATE_LIMIT_COOLDOWN_SECONDS,
      RateLimitRetry,
      LookupCooldown,
    } = await import('./rate-limit.js');

    const now = Date.parse('2026-10-30T10:00:00Z');

    // 1. parseRetryAfterSeconds: null-prototype parity, array/non-plain rejection, polluted Object.prototype
    const nullProtoOpts = Object.create(null) as Record<string, unknown>;
    nullProtoOpts.minSeconds = 5;
    nullProtoOpts.maxSeconds = 120;
    nullProtoOpts.maxLength = 4;
    assert.equal(parseRetryAfterSeconds('2', now, nullProtoOpts as never), 5);
    assert.equal(
      parseRetryAfterSeconds('300', now, nullProtoOpts as never),
      120
    );
    assert.equal(
      parseRetryAfterSeconds('12345', now, nullProtoOpts as never),
      null
    );

    const arrayWithProps = Object.assign([], {
      minSeconds: 10,
      maxSeconds: 12,
      maxLength: 1,
    });
    assert.equal(
      parseRetryAfterSeconds('30', now, arrayWithProps as never),
      30
    );
    assert.equal(parseRetryAfterSeconds('30', now, [] as never), 30);
    assert.equal(parseRetryAfterSeconds('30', now, 'bad' as never), 30);
    assert.equal(parseRetryAfterSeconds('30', now, 123 as never), 30);
    assert.equal(
      parseRetryAfterSeconds(
        '30',
        now,
        Object.create({ minSeconds: 50, maxSeconds: 55 }) as never
      ),
      30
    );
    assert.equal(parseRetryAfterSeconds('30', now, new Date() as never), 30);
    assert.equal(
      parseRetryAfterSeconds('30', now, {
        minSeconds: Number.NaN,
        maxSeconds: -5,
        maxLength: -1,
      }),
      30
    );
    assert.equal(parseRetryAfterSeconds(123 as never, now), null);
    assert.equal(
      parseRetryAfterSeconds('Fri, 30 Oct 2026 10:01:30 GMT', Number.NaN),
      null
    );

    // 2. rateLimitedUntilMs & cooldownSecondsLeft bounds
    assert.equal(rateLimitedUntilMs('60', Number.NaN), 0);
    assert.equal(rateLimitedUntilMs('60', Number.POSITIVE_INFINITY), 0);
    assert.equal(cooldownSecondsLeft(Number.NaN, now), 0);
    assert.equal(cooldownSecondsLeft(Number.POSITIVE_INFINITY, now), 0);
    assert.equal(cooldownSecondsLeft([now + 10_000], now), 0);
    assert.equal(cooldownSecondsLeft({ untilMs: now + 10_000 }, now), 0);
    assert.equal(cooldownSecondsLeft(Object.create(null), now), 0);
    assert.equal(cooldownSecondsLeft(now + 10_000, Number.NaN), 0);

    // 3. RateLimitRetry: null-prototype timers & responses, array/inherited rejection, prototype-key signatures
    {
      const planned = new Map<number, () => void>();
      let nextHandle = 1;
      const nullProtoTimers = Object.create(null) as Record<string, unknown>;
      nullProtoTimers.set = (run: () => void) => {
        const id = nextHandle++;
        planned.set(id, run);
        return id;
      };
      nullProtoTimers.clear = (handle: unknown) => {
        planned.delete(handle as number);
      };

      const retry = new RateLimitRetry(nullProtoTimers as never);
      const retried: string[] = [];
      for (const protoSig of [
        '__proto__',
        'constructor',
        'toString',
        'hasOwnProperty',
      ]) {
        retry.track(protoSig);
        const nullProtoRes = Object.create(null) as Record<string, unknown>;
        nullProtoRes.ok = false;
        nullProtoRes.status = 429;
        nullProtoRes.retryAfterSeconds = 5;
        assert.equal(
          retry.after(protoSig, nullProtoRes as never, () =>
            retried.push(protoSig)
          ),
          6_000
        );
        const fn = [...planned.values()][0];
        planned.clear();
        fn?.();
      }
      assert.deepEqual(retried, [
        '__proto__',
        'constructor',
        'toString',
        'hasOwnProperty',
      ]);

      // Array / primitive / non-plain response rejected and resets attempts
      retry.track('prod-1');
      assert.equal(
        retry.after(
          'prod-1',
          Object.assign([], { ok: false, status: 429 }) as never,
          () => {}
        ),
        null
      );
      assert.equal(
        retry.after(
          'prod-1',
          Object.create({ ok: false, status: 429 }) as never,
          () => {}
        ),
        null
      );
      assert.equal(
        retry.after('prod-1', 'bad' as never, () => {}),
        null
      );
      assert.equal(
        retry.after('prod-1', { ok: false, status: 429 }, 'not-fn' as never),
        null
      );
      assert.equal(
        retry.after(
          'prod-1',
          { ok: false, status: 429, retryAfterSeconds: 2 },
          () => retried.push('prod-1')
        ),
        3_000
      );
      retry.cancel();
      assert.equal(planned.size, 0);

      // Malformed timers fall back cleanly without throwing
      for (const badTimers of [
        null,
        'bad',
        [],
        Object.assign([], {
          set: () => 1,
          clear: () => {},
        }),
        Object.create({ set: () => 1, clear: () => {} }),
        { set: 'not-fn', clear: () => {} },
      ]) {
        const fallbackRetry = new RateLimitRetry(badTimers as never);
        fallbackRetry.track('sig');
        const delay = fallbackRetry.after(
          'sig',
          { ok: false, status: 429, retryAfterSeconds: 10 },
          () => {}
        );
        assert.equal(delay, 11_000);
        fallbackRetry.cancel();
      }
    }

    // 4. LookupCooldown: null-prototype store/state, malformed stores/state, safe keys & restart parity
    {
      const clock = now;
      let stored: unknown;
      const nullProtoStore = Object.create(null) as Record<string, unknown>;
      nullProtoStore.get = async () => stored;
      nullProtoStore.set = async (v: number) => {
        stored = v;
      };

      const cooldown = new LookupCooldown(nullProtoStore as never, () => clock);
      // Persisted null-prototype { untilMs } state object
      const nullProtoState = Object.create(null) as Record<string, unknown>;
      nullProtoState.untilMs = clock + 25_000;
      stored = nullProtoState;
      assert.equal(await cooldown.secondsLeft(), 25);

      // Persisted plain { untilMs } state object
      stored = { untilMs: clock + 40_000 };
      assert.equal(await cooldown.secondsLeft(), 40);

      // Rejected persisted values: arrays, prototypes, non-finite numbers
      for (const badStored of [
        [clock + 50_000],
        Object.assign([], { untilMs: clock + 50_000 }),
        Object.create({ untilMs: clock + 50_000 }),
        new Map([['untilMs', clock + 50_000]]),
        { untilMs: Number.NaN },
        { untilMs: '50000' },
        'bad',
      ]) {
        const fresh = new LookupCooldown(nullProtoStore as never, () => clock);
        stored = badStored;
        assert.equal(await fresh.secondsLeft(), 0);
      }

      // Safe key handling for prototype-colliding keys and whitespace normalization
      stored = undefined;
      const keyed = new LookupCooldown(nullProtoStore as never, () => clock);
      assert.equal(await keyed.hold('15', '__proto__'), 15);
      assert.equal(await keyed.hold('25', 'constructor'), 25);
      assert.equal(await keyed.hold('35', 'toString'), 35);
      assert.equal(await keyed.hold('45', 'hasOwnProperty'), 45);
      assert.equal(await keyed.hold('55', '  api.rate.vn  '), 55);
      assert.equal(await keyed.hold('20', ''), 0);
      assert.equal(await keyed.hold('20', '   '), 0);
      assert.equal(await keyed.hold('20', 123 as never), 0);
      assert.equal(await keyed.secondsLeft(''), 0);
      assert.equal(await keyed.secondsLeft(null as never), 0);

      // Restarted instance reads persisted JSON-deserialized state with "__proto__" own key
      stored = JSON.parse(JSON.stringify(stored));
      const restarted = new LookupCooldown(
        {
          get: async () => stored,
          set: async (v: number) => {
            stored = v;
          },
        },
        () => clock
      );
      assert.equal(await restarted.secondsLeft('__proto__'), 15);
      assert.equal(await restarted.secondsLeft('constructor'), 25);
      assert.equal(await restarted.secondsLeft('toString'), 35);
      assert.equal(await restarted.secondsLeft('hasOwnProperty'), 45);
      assert.equal(await restarted.secondsLeft('api.rate.vn'), 55);
      assert.equal(await restarted.secondsLeft('other.example'), 0);
      assert.equal(
        Object.prototype.hasOwnProperty.call(Object.prototype, 'api.rate.vn'),
        false
      );

      // Clearing one key preserves sibling keys
      await restarted.clear('__proto__');
      assert.equal(await restarted.secondsLeft('__proto__'), 0);
      assert.equal(await restarted.secondsLeft('constructor'), 25);
      assert.equal(await restarted.secondsLeft('toString'), 35);

      // Global clear() clears all keys
      await restarted.clear();
      assert.equal(await restarted.secondsLeft('constructor'), 0);
      assert.equal(await restarted.secondsLeft('toString'), 0);

      // Concurrent clear(key) prevents stale store read during hold(otherKey) from resurrecting cleared key
      const resolvers: Array<(v: unknown) => void> = [];
      let lastWritten: unknown;
      const slowKeyed = new LookupCooldown(
        {
          get: () => new Promise((resolve) => resolvers.push(resolve)),
          set: async (v: number) => {
            lastWritten = v;
          },
        },
        () => clock
      );
      const pendingHold = slowKeyed.hold('40', 'constructor');
      const pendingSeconds = slowKeyed.secondsLeft('toString');
      const pendingClear = slowKeyed.clear('toString');
      assert.equal(resolvers.length, 3);
      resolvers[2]!({ toString: clock + 50_000 });
      await pendingClear;
      resolvers[1]!({ toString: clock + 50_000 });
      assert.equal(await pendingSeconds, 0);
      resolvers[0]!({
        toString: clock + 50_000,
        hasOwnProperty: clock + 30_000,
      });
      assert.equal(await pendingHold, 40);
      assert.ok(
        typeof lastWritten === 'object' &&
          lastWritten !== null &&
          !Object.prototype.hasOwnProperty.call(lastWritten, 'toString') &&
          Object.prototype.hasOwnProperty.call(lastWritten, 'constructor')
      );

      // Concurrent clear(key) followed by hold(header, key) where clear's readStore() resolves after hold finishes
      const clearHoldResolvers: Array<(v: unknown) => void> = [];
      let clearHoldWritten: unknown;
      const clearThenHold = new LookupCooldown(
        {
          get: () => new Promise((resolve) => clearHoldResolvers.push(resolve)),
          set: async (v: number) => {
            clearHoldWritten = v;
          },
        },
        () => clock
      );
      const slowClearSameKey = clearThenHold.clear('__proto__');
      const fasterHoldSameKey = clearThenHold.hold('25', '__proto__');
      assert.equal(clearHoldResolvers.length, 2);
      clearHoldResolvers[1]!(Object.create(null));
      assert.equal(await fasterHoldSameKey, 25);
      clearHoldResolvers[0]!(
        JSON.parse(`{"__proto__":${String(clock + 60_000)}}`)
      );
      await slowClearSameKey;
      const pendingVerify = clearThenHold.secondsLeft('__proto__');
      assert.equal(clearHoldResolvers.length, 3);
      clearHoldResolvers[2]!(clearHoldWritten);
      assert.equal(await pendingVerify, 25);
      assert.ok(
        typeof clearHoldWritten === 'object' &&
          clearHoldWritten !== null &&
          Object.prototype.hasOwnProperty.call(clearHoldWritten, '__proto__') &&
          (clearHoldWritten as Record<string, unknown>)['__proto__'] ===
            clock + 25_000
      );

      // Malformed stores and now callbacks never throw
      for (const badStore of [
        null,
        'bad',
        [],
        Object.assign([], {
          get: async () => clock + 30_000,
          set: async () => {},
        }),
        Object.create({
          get: async () => clock + 30_000,
          set: async () => {},
        }),
        { get: 'not-fn', set: 'not-fn' },
      ]) {
        const safeCooldown = new LookupCooldown(
          badStore as never,
          (() => Number.NaN) as never
        );
        assert.equal(await safeCooldown.secondsLeft(), 0);
        assert.equal(await safeCooldown.hold('12'), 12);
        assert.equal(await safeCooldown.secondsLeft(), 12);
        await safeCooldown.clear();
        assert.equal(await safeCooldown.secondsLeft(), 0);
      }
    }

    // 5. Polluted Object.prototype guard verification across all rate-limit exports
    const fixedNow = () => now;
    const noopRetry = () => {};
    let persistedUnderPollution: unknown = {};
    const emptyObjStore = {
      get: async () => ({}),
      set: async () => {},
    };
    const validPollutedStore = {
      get: async () => persistedUnderPollution,
      set: async (v: number) => {
        persistedUnderPollution = v;
      },
    };
    const pollutedRateLimitKeys: Array<[string, unknown]> = [
      ['minSeconds', 99],
      ['maxSeconds', 5],
      ['maxLength', 1],
      ['ok', false],
      ['status', 429],
      ['retryAfterSeconds', 3],
      ['set', () => 999],
      ['clear', () => {}],
      ['get', async () => now + 55_000],
      ['untilMs', now + 55_000],
      ['keys', { 'api.rate.vn': now + 55_000 }],
      ['api.rate.vn', now + 55_000],
    ];
    for (const [k, v] of pollutedRateLimitKeys) {
      const desc = Object.create(null) as PropertyDescriptor;
      desc.value = v;
      desc.configurable = true;
      desc.writable = true;
      Object.defineProperty(Object.prototype, k, desc);
    }
    try {
      assert.equal(parseRetryAfterSeconds('30', now), 30);
      assert.equal(parseRetryAfterSeconds('30', now, {}), 30);
      assert.equal(
        rateLimitedUntilMs(null, now),
        now + DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS * 1000
      );

      // RateLimitRetry ignores inherited timers/response properties
      const pollutedRetry = new RateLimitRetry({} as never);
      pollutedRetry.track('sig-polluted');
      assert.equal(
        pollutedRetry.after('sig-polluted', {} as never, noopRetry),
        null
      );
      assert.equal(
        pollutedRetry.after(
          'sig-polluted',
          { ok: false, status: 429 },
          noopRetry
        ),
        (DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS + 1) * 1000
      );
      pollutedRetry.cancel();

      // LookupCooldown ignores inherited store methods & inherited persisted fields
      const emptyStoreCooldown = new LookupCooldown({} as never, fixedNow);
      assert.equal(await emptyStoreCooldown.secondsLeft(), 0);
      assert.equal(await emptyStoreCooldown.secondsLeft('api.rate.vn'), 0);

      const emptyObjStoreCooldown = new LookupCooldown(emptyObjStore, fixedNow);
      assert.equal(await emptyObjStoreCooldown.secondsLeft(), 0);
      assert.equal(await emptyObjStoreCooldown.secondsLeft('api.rate.vn'), 0);
      assert.equal(await emptyObjStoreCooldown.secondsLeft('toString'), 0);
      assert.equal(await emptyObjStoreCooldown.secondsLeft('constructor'), 0);

      const validPollutedStoreCooldown = new LookupCooldown(
        validPollutedStore,
        fixedNow
      );
      assert.equal(
        await validPollutedStoreCooldown.hold('30', 'api.rate.vn'),
        30
      );
      assert.equal(
        await validPollutedStoreCooldown.secondsLeft('api.rate.vn'),
        30
      );

      assert.equal(
        parseRetryAfterSeconds('999999', now, {}),
        MAX_RATE_LIMIT_COOLDOWN_SECONDS
      );
    } finally {
      for (const [k] of pollutedRateLimitKeys) {
        delete (Object.prototype as Record<string, unknown>)[k];
      }
    }

    console.log(
      '  ✅ [DOS/Rate#2814: plain-record, own-property & safe-key guards in rate-limit] Verified'
    );
  }
  // --- Wave BX-2 (DOS/Rate#2880): checkout-detector prototype-pollution, bounds, sparse-array & clear() race guards ---
  {
    const {
      CheckoutLookupCoordinator,
      DEFAULT_CHECKOUT_MAX_CONCURRENCY,
      buildCartItemLookupSignal,
      buildCartItemsSignature,
      buildCartLookupCacheKey,
      detectCheckoutPlatform,
      evaluateCheckoutItemTrap,
      extractCartLineItems,
      foldCheckoutAscii,
      isCheckoutOrCartUrl,
      isForbiddenCheckoutNode,
      looksLikePiiText,
      sanitizeCartLineItems,
      sanitizeRateComparisonUrl,
      trimTrailingEmailPunctuation,
    } = await import('./extractors/checkout-detector.js');

    // 1. Non-string runtime guards on string helpers
    assert.equal(foldCheckoutAscii(null as unknown as string), '');
    assert.equal(foldCheckoutAscii(123 as unknown as string), '');
    assert.equal(
      trimTrailingEmailPunctuation(undefined as unknown as string),
      ''
    );
    assert.equal(looksLikePiiText({} as unknown as string), false);
    assert.equal(detectCheckoutPlatform(123 as unknown as string), null);
    assert.equal(isCheckoutOrCartUrl(null as unknown as string), false);
    assert.equal(sanitizeRateComparisonUrl(123), 'https://rate.vn');

    // 2. CheckoutLookupCoordinator numeric bounds (NaN, Infinity, -Infinity, <= 0, non-numbers)
    const measurePeakConcurrency = async (
      rawMaxConcurrency: unknown
    ): Promise<number> => {
      const coord = new CheckoutLookupCoordinator({
        maxConcurrency: rawMaxConcurrency as number,
      });
      let active = 0;
      let peak = 0;
      let releaseAll!: () => void;
      const barrier = new Promise<void>((resolve) => {
        releaseAll = resolve;
      });
      const lookups = ['a', 'b', 'c', 'd', 'e'].map((k) =>
        coord.lookupItem(k, async () => {
          active += 1;
          if (active > peak) peak = active;
          await barrier;
          active -= 1;
          return { ok: true, data: null };
        })
      );
      await new Promise((r) => setTimeout(r, 15));
      releaseAll();
      await Promise.all(lookups);
      return peak;
    };

    assert.equal(DEFAULT_CHECKOUT_MAX_CONCURRENCY, 3);
    assert.equal(await measurePeakConcurrency(Number.NaN), 3);
    assert.equal(await measurePeakConcurrency(Number.POSITIVE_INFINITY), 3);
    assert.equal(await measurePeakConcurrency(Number.NEGATIVE_INFINITY), 3);
    assert.equal(await measurePeakConcurrency(-5), 3);
    assert.equal(await measurePeakConcurrency(0), 3);
    assert.equal(await measurePeakConcurrency('2'), 3);

    // Throwing and NaN custom clocks fall back to Date.now()
    const throwingClockCoord = new CheckoutLookupCoordinator({
      ttlMs: Number.NaN,
      maxEntries: Number.POSITIVE_INFINITY,
      now: () => {
        throw new Error('broken clock');
      },
    });
    let throwingClockCalls = 0;
    const tc1 = await throwingClockCoord.lookupItem('clock-k', async () => {
      throwingClockCalls += 1;
      return { ok: true, data: null };
    });
    const tc2 = await throwingClockCoord.lookupItem('clock-k', async () => {
      throwingClockCalls += 1;
      return { ok: true, data: null };
    });
    assert.equal(tc1.cached, false);
    assert.equal(tc2.cached, true);
    assert.equal(throwingClockCalls, 1);

    const nanClockCoord = new CheckoutLookupCoordinator({
      ttlMs: -10,
      maxEntries: 0,
      now: () => Number.NaN,
    });
    const nc1 = await nanClockCoord.lookupItem('nan-k', async () => ({
      ok: true,
      data: null,
    }));
    const nc2 = await nanClockCoord.lookupItem('nan-k', async () => ({
      ok: true,
      data: null,
    }));
    assert.equal(nc1.cached, false);
    assert.equal(nc2.cached, true);

    // Non-function fetcher & malformed outcomes + key normalization
    const malformedCoord = new CheckoutLookupCoordinator();
    assert.deepEqual(
      await malformedCoord.lookupItem(
        'bad-fetcher',
        null as unknown as () => Promise<{ ok: boolean; data: null }>
      ),
      { ok: false, data: null, cached: false }
    );
    assert.deepEqual(
      await malformedCoord.lookupItem(
        null as unknown as string,
        async () => null as unknown as { ok: boolean; data: null }
      ),
      { ok: false, data: null, cached: false }
    );
    assert.deepEqual(
      await malformedCoord.lookupItem(
        'bad-outcome-ok',
        async () =>
          ({
            ok: 'true',
            data: { matchStatus: 'exact_listing' },
          }) as unknown as {
            ok: boolean;
            data: null;
          }
      ),
      { ok: false, data: null, cached: false }
    );
    assert.deepEqual(
      await malformedCoord.lookupItem(
        'bad-outcome-data',
        async () =>
          ({ ok: true, data: 'not-an-object' }) as unknown as {
            ok: boolean;
            data: null;
          }
      ),
      { ok: true, data: null, cached: false }
    );

    const sampleItem = {
      title: 'Apple iPhone 16 Pro 256GB Chinh Hang',
      productUrl: 'https://shopee.vn/iPhone-16-Pro-256GB-i.100.201',
      unitPriceVnd: 28_990_000,
    };
    const generatedKey = buildCartLookupCacheKey(
      'https://rate.vn',
      'shopee',
      sampleItem
    );
    assert.ok(generatedKey.length <= 512);
    assert.equal(
      buildCartLookupCacheKey(
        123 as unknown as string,
        'invalid-platform' as unknown as 'shopee',
        new Date() as unknown as typeof sampleItem
      ),
      '["https://rate.vn","","","",""]'
    );

    // 3. Mid-flight clear() race: prevents stale cache write AND prevents newer inFlight deletion
    const raceCoord = new CheckoutLookupCoordinator({ maxConcurrency: 2 });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let fetch2Count = 0;

    const p1 = raceCoord.lookupItem('race-key', async () => {
      await firstGate;
      return {
        ok: true,
        data: {
          matchStatus: 'exact_listing',
          categorySlug: 'smartphones',
        } as never,
      };
    });
    await new Promise((r) => setTimeout(r, 10));
    raceCoord.clear();

    const p2 = raceCoord.lookupItem('race-key', async () => {
      fetch2Count += 1;
      await secondGate;
      return {
        ok: true,
        data: {
          matchStatus: 'canonical_model',
          categorySlug: 'laptops',
        } as never,
      };
    });
    await new Promise((r) => setTimeout(r, 10));

    // Resolve p1 while p2 is still in-flight: must NOT cache stale data or delete p2's inFlight entry
    releaseFirst();
    const res1 = await p1;
    assert.equal(res1.ok, true);
    assert.equal(
      raceCoord.size,
      0,
      'stale lookup after clear() must not populate cache'
    );

    // A third lookup during p2 must coalesce onto p2 rather than starting another fetch
    const p3 = raceCoord.lookupItem('race-key', async () => {
      fetch2Count += 1;
      return { ok: true, data: null };
    });
    releaseSecond();
    const [res2, res3] = await Promise.all([p2, p3]);
    assert.equal(
      fetch2Count,
      1,
      'newer inFlight entry must survive stale finally'
    );
    assert.equal(res2.cached, false);
    assert.equal(res3.cached, true);
    assert.equal(
      (res3.data as { categorySlug?: string } | null)?.categorySlug,
      'laptops'
    );
    assert.equal(raceCoord.size, 1);

    // 4. Prototype pollution + sparse arrays + non-plain records across checkout helpers & DOM guards
    const pollutedCheckoutEntries: Array<[string, unknown]> = [
      ['ttlMs', 1_000],
      ['maxEntries', 10],
      ['maxConcurrency', 5],
      ['now', () => 999_999],
      ['ok', true],
      ['data', { matchStatus: 'exact_listing' }],
      ['title', 'Polluted Product Title 12345'],
      ['unitPriceVnd', 25_000_000],
      ['productUrl', 'https://shopee.vn/Polluted-i.1.2'],
      ['quantity', 9],
      [
        'masterProduct',
        { name: 'Polluted Master', display_name: 'Polluted Display' },
      ],
      ['priceAssessment', { marketMedianPrice: 10_000_000 }],
      ['matchStatus', 'exact_listing'],
      ['allOffers', []],
      ['topCheaperOffers', []],
      ['hidden', true],
      ['isContentEditable', true],
      ['nodeType', 8],
      ['getAttribute', () => 'coupon-form'],
      ['closest', () => ({})],
      ['querySelectorAll', () => []],
      ['0', { title: 'Polluted Sparse Slot', unitPriceVnd: 25_000_000 }],
    ];
    for (const [k, v] of pollutedCheckoutEntries) {
      const desc = Object.create(null) as PropertyDescriptor;
      desc.value = v;
      desc.configurable = true;
      desc.writable = true;
      Object.defineProperty(Object.prototype, k, desc);
    }
    try {
      // Polluted coordinator options & outcomes must be ignored
      const pollutedCoord = new CheckoutLookupCoordinator({});
      const pollutedOutcomeRes = await pollutedCoord.lookupItem(
        'polluted-outcome',
        async () => ({}) as unknown as { ok: boolean; data: null }
      );
      assert.deepEqual(pollutedOutcomeRes, {
        ok: false,
        data: null,
        cached: false,
      });

      // sanitizeCartLineItems: rejects non-plain objects (Date, Map), ignores polluted fields & sparse holes
      const sparseItems: unknown[] = [];
      sparseItems[1] = {
        title: 'Samsung Galaxy S25 Ultra 256GB',
        productUrl: 'https://shopee.vn/Galaxy-S25-Ultra-i.11.22',
        unitPriceVnd: 29_990_000,
      };
      sparseItems[2] = new Date();
      sparseItems[3] = new Map([['title', 'Map Item']]);
      sparseItems[4] = {};
      const sanitizedSparse = sanitizeCartLineItems(
        sparseItems,
        'https://shopee.vn/cart'
      );
      assert.equal(sanitizedSparse.length, 1);
      assert.equal(sanitizedSparse[0]?.title, 'Samsung Galaxy S25 Ultra 256GB');

      // buildCartItemsSignature & buildCartItemLookupSignal ignore non-plain objects & polluted props
      assert.equal(
        buildCartItemsSignature('https://shopee.vn/cart', [
          new Date(),
          new Map(),
          {},
        ] as unknown as typeof sanitizedSparse),
        '["https://shopee.vn/cart",[]]'
      );
      const pollutedSignal = buildCartItemLookupSignal(
        'shopee',
        new Date() as unknown as typeof sampleItem
      );
      assert.equal(pollutedSignal.title, '');
      assert.equal(pollutedSignal.price, null);
      assert.equal(pollutedSignal.canonicalUrl, '');

      // evaluateCheckoutItemTrap ignores polluted masterProduct, priceAssessment, matchStatus & non-plain inputs
      assert.equal(
        evaluateCheckoutItemTrap(
          sampleItem,
          {} as unknown as Parameters<typeof evaluateCheckoutItemTrap>[1]
        ),
        null
      );
      assert.equal(
        evaluateCheckoutItemTrap(
          new Date() as unknown as typeof sampleItem,
          {
            matchStatus: 'exact_listing',
            isAccessoryOrPart: false,
            allOffers: [],
            topCheaperOffers: [],
            masterProduct: null,
            priceAssessment: { marketMedianPrice: 10_000_000 },
          } as unknown as Parameters<typeof evaluateCheckoutItemTrap>[1]
        ),
        null
      );
      const trapWithPollutedMaster = evaluateCheckoutItemTrap(
        {
          title: 'Local Item Title 256GB',
          productUrl: null,
          unitPriceVnd: 23_000_000,
        },
        {
          matchStatus: 'exact_listing',
          isAccessoryOrPart: false,
          allOffers: [],
          topCheaperOffers: [],
          priceAssessment: { marketMedianPrice: 20_000_000 },
        } as unknown as Parameters<typeof evaluateCheckoutItemTrap>[1]
      );
      assert.ok(trapWithPollutedMaster);
      assert.equal(trapWithPollutedMaster.itemTitle, 'Local Item Title 256GB');

      // Prototype-based DOM class works while Object.prototype DOM pollution is ignored
      class MockProtoElement {
        tagName: string;
        className: string;
        private readonly attrs: Record<string, string>;
        private readonly childrenMap: Record<string, MockProtoElement[]>;
        textContent: string;
        constructor(
          tagName: string,
          className: string,
          attrs: Record<string, string> = {},
          textContent = '',
          childrenMap: Record<string, MockProtoElement[]> = {}
        ) {
          this.tagName = tagName;
          this.className = className;
          this.attrs = attrs;
          this.textContent = textContent;
          this.childrenMap = childrenMap;
        }
        getAttribute(name: string): string | null {
          return Object.prototype.hasOwnProperty.call(this.attrs, name)
            ? this.attrs[name]!
            : null;
        }
        hasAttribute(name: string): boolean {
          return Object.prototype.hasOwnProperty.call(this.attrs, name);
        }
        querySelectorAll(sel: string): MockProtoElement[] {
          return Object.prototype.hasOwnProperty.call(this.childrenMap, sel)
            ? this.childrenMap[sel]!
            : [];
        }
        closest(): null {
          return null;
        }
      }
      const protoAnchor = new MockProtoElement(
        'A',
        'cart-link',
        { href: '/iPhone-16-Pro-Max-i.301.402' },
        'iPhone 16 Pro Max 256GB VN/A'
      );
      const protoPrice = new MockProtoElement(
        'SPAN',
        'unit-price',
        {},
        '31.990.000₫'
      );
      const protoRow = new MockProtoElement('DIV', 'cart-item', {}, '', {
        'a[href]': [protoAnchor],
        '.unit-price': [protoPrice],
      });
      const protoDoc = new MockProtoElement('DOCUMENT', '', {}, '', {
        '.cart-item': [protoRow],
      });
      assert.equal(isForbiddenCheckoutNode(protoRow), false);
      const protoExtracted = extractCartLineItems(
        protoDoc as unknown as Document,
        'https://shopee.vn/cart'
      );
      assert.equal(protoExtracted.length, 1);
      assert.equal(protoExtracted[0]?.title, 'iPhone 16 Pro Max 256GB VN/A');
      assert.equal(protoExtracted[0]?.unitPriceVnd, 31_990_000);
    } finally {
      for (const [k] of pollutedCheckoutEntries) {
        delete (Object.prototype as Record<string, unknown>)[k];
      }
    }

    console.log(
      '  ✅ [Wave BX-2 (DOS/Rate#2880): checkout-detector prototype-pollution, bounds, sparse-array & clear() race guards] Verified'
    );
  }

  // --- Wave BY-3 (DOS/Rate#2887): i18n prototype-pollution, sparse-array, non-string & throwing-getter guards ---
  {
    const {
      applyDocumentMessages,
      contentLangAttr,
      contentTextHtml,
      escapeHtml,
      formatCatalogueEntry,
      isForeignVietnamese,
      isVietnameseText,
      resolveExtensionMasterDisplayName,
      t,
      tHtml,
    } = await import('./i18n.js');

    const g = globalThis as Record<string, unknown>;
    const hadOwnChrome = Object.prototype.hasOwnProperty.call(g, 'chrome');
    const previousChrome = g.chrome;
    const objProto = Object.prototype as Record<string, unknown>;
    const arrProto = Array.prototype as unknown as Record<
      string | number,
      unknown
    >;
    const pollutedObjKeys = [
      'content',
      'tostring',
      'display_name',
      'name',
      'i18n',
      'getMessage',
      'querySelectorAll',
    ] as const;

    try {
      // 1. escapeHtml with non-string runtime inputs
      assert.equal(escapeHtml(null as unknown as string), '');
      assert.equal(escapeHtml(undefined as unknown as string), '');
      assert.equal(escapeHtml(123 as unknown as string), '');
      assert.equal(escapeHtml({} as unknown as string), '');
      assert.equal(escapeHtml(Symbol('x') as unknown as string), '');
      assert.equal(
        escapeHtml('<b>&"\'</b>'),
        '&lt;b&gt;&amp;&quot;&#39;&lt;/b&gt;'
      );

      // 2. Pollute Object.prototype & Array.prototype for pollution regression checks
      objProto.content = 'POLLUTED_CONTENT';
      objProto.tostring = { content: 'POLLUTED_TOSTRING' };
      objProto.display_name = 'POLLUTED_DISPLAY_NAME';
      objProto.name = 'POLLUTED_NAME';
      objProto.i18n = { getMessage: () => 'POLLUTED_I18N' };
      objProto.getMessage = () => 'POLLUTED_GET_MESSAGE';
      objProto.querySelectorAll = () => [];
      arrProto[0] = 'POLLUTED_ARR_0';
      arrProto[-1] = 'POLLUTED_ARR_NEG1';

      // formatCatalogueEntry: non-plain entries & non-string message
      assert.equal(formatCatalogueEntry(null as unknown as never), '');
      assert.equal(formatCatalogueEntry(undefined as unknown as never), '');
      assert.equal(formatCatalogueEntry('hello' as unknown as never), '');
      assert.equal(formatCatalogueEntry([] as unknown as never), '');
      assert.equal(formatCatalogueEntry(new Date() as unknown as never), '');
      assert.equal(
        formatCatalogueEntry({ message: 42 } as unknown as never),
        ''
      );

      // formatCatalogueEntry: throwing getters on message, placeholders, and content
      const throwingMessageEntry = {};
      Object.defineProperty(throwingMessageEntry, 'message', {
        get() {
          throw new Error('throwing message getter');
        },
      });
      assert.equal(formatCatalogueEntry(throwingMessageEntry as never), '');

      const throwingPlaceholdersEntry = { message: 'Hi $USER$' };
      Object.defineProperty(throwingPlaceholdersEntry, 'placeholders', {
        get() {
          throw new Error('throwing placeholders getter');
        },
      });
      assert.equal(
        formatCatalogueEntry(throwingPlaceholdersEntry as never, ['Alice']),
        'Hi $USER$'
      );

      const throwingContentPlaceholder = {};
      Object.defineProperty(throwingContentPlaceholder, 'content', {
        get() {
          throw new Error('throwing content getter');
        },
      });
      assert.equal(
        formatCatalogueEntry(
          {
            message: 'Hi $USER$',
            placeholders: {
              user: throwingContentPlaceholder as { content: string },
            },
          },
          ['Alice']
        ),
        'Hi $USER$'
      );

      // formatCatalogueEntry: $constructor$, $toString$, polluted Object.prototype.content
      assert.equal(
        formatCatalogueEntry({
          message: 'Safe $constructor$ $toString$ $missing$',
          placeholders: {
            constructor: { content: 'SHOULD_NOT_RESOLVE' },
            missing: {} as { content: string },
          },
        }),
        'Safe $constructor$ $toString$ $missing$'
      );

      // formatCatalogueEntry: sparse array + Array.prototype pollution + $0 out-of-bounds
      const sparseSubs: string[] = [];
      sparseSubs[1] = 'Second';
      assert.equal(
        formatCatalogueEntry(
          {
            message: 'A=$A$ B=$B$ Z=$Z$',
            placeholders: {
              a: { content: '$1' },
              b: { content: '$2' },
              z: { content: '$0' },
            },
          },
          sparseSubs
        ),
        'A= B=Second Z='
      );

      // formatCatalogueEntry: non-array substitutions & unsafe value types
      assert.equal(
        formatCatalogueEntry(
          {
            message: 'Val=$V$',
            placeholders: { v: { content: '$1' } },
          },
          'not-an-array' as unknown as string[]
        ),
        'Val='
      );
      const nullProtoVal = Object.create(null) as unknown as string;
      const throwingToStringVal = {
        toString() {
          throw new Error('cannot stringify');
        },
      } as unknown as string;
      assert.equal(
        formatCatalogueEntry(
          {
            message: '$A$|$B$|$C$|$D$|$E$|$F$|$G$',
            placeholders: {
              a: { content: '$1' },
              b: { content: '$2' },
              c: { content: '$3' },
              d: { content: '$4' },
              e: { content: '$5' },
              f: { content: '$6' },
              g: { content: '$7' },
            },
          },
          [
            null as unknown as string,
            undefined as unknown as string,
            42 as unknown as string,
            true as unknown as string,
            Symbol('sym') as unknown as string,
            nullProtoVal,
            throwingToStringVal,
          ]
        ),
        '||42|true|||'
      );

      // 3. t(): non-string, prototype, unknown, chrome.i18n guards, and valid fallbacks
      delete g.chrome;
      assert.equal(t(null as unknown as never), '');
      assert.equal(t(undefined as unknown as never), '');
      assert.equal(t(123 as unknown as never), '');
      assert.equal(t('' as unknown as never), '');
      assert.equal(t('constructor' as unknown as never), '');
      assert.equal(t('__proto__' as unknown as never), '');
      assert.equal(t('toString' as unknown as never), '');
      assert.equal(t('valueOf' as unknown as never), '');
      assert.equal(t('unknownWaveBy3Key' as unknown as never), '');
      assert.equal(t('offerOutOfStock'), 'H\u1ebft h\u00e0ng');
      assert.equal(
        t('pillCheaperAt', [2, '500.000 \u20ab']),
        'R\u1ebb h\u01a1n t\u1ea1i 2 n\u01a1i (-500.000 \u20ab)'
      );
      assert.equal(
        t('pillCheaperAt', [
          Symbol('s') as unknown as string,
          throwingToStringVal,
        ]),
        'R\u1ebb h\u01a1n t\u1ea1i  n\u01a1i (-)'
      );

      // chrome.i18n polluted / malformed / non-string returns
      g.chrome = null;
      assert.equal(t('offerOutOfStock'), 'H\u1ebft h\u00e0ng');
      g.chrome = {};
      assert.equal(t('offerOutOfStock'), 'H\u1ebft h\u00e0ng');
      g.chrome = { i18n: {} };
      assert.equal(t('offerOutOfStock'), 'H\u1ebft h\u00e0ng');
      g.chrome = {
        i18n: {
          getMessage: () => 999,
        },
      };
      assert.equal(t('offerOutOfStock'), 'H\u1ebft h\u00e0ng');
      g.chrome = {
        i18n: {
          getMessage: () => {
            throw new Error('chrome.i18n exploded');
          },
        },
      };
      assert.equal(t('offerOutOfStock'), 'H\u1ebft h\u00e0ng');

      // 4. resolveExtensionMasterDisplayName: pollution, non-string fields, Date/Map, precedence
      assert.equal(resolveExtensionMasterDisplayName({}), '');
      assert.equal(
        resolveExtensionMasterDisplayName(new Date() as unknown as never),
        ''
      );
      assert.equal(
        resolveExtensionMasterDisplayName(new Map() as unknown as never),
        ''
      );
      assert.equal(
        resolveExtensionMasterDisplayName([] as unknown as never),
        ''
      );
      assert.equal(
        resolveExtensionMasterDisplayName({
          display_name: 123 as unknown as string,
          name: { toString: () => 'bad' } as unknown as string,
        }),
        ''
      );
      assert.equal(
        resolveExtensionMasterDisplayName({
          display_name: 123 as unknown as string,
          name: '  Valid Name  ',
        }),
        'Valid Name'
      );
      const throwingMaster = {};
      Object.defineProperty(throwingMaster, 'display_name', {
        get() {
          throw new Error('throwing display_name');
        },
      });
      Object.defineProperty(throwingMaster, 'name', {
        get() {
          throw new Error('throwing name');
        },
      });
      assert.equal(
        resolveExtensionMasterDisplayName(throwingMaster as never),
        ''
      );
      assert.equal(
        resolveExtensionMasterDisplayName({
          display_name: '  Localized Pro  ',
          name: 'Raw Pro',
        }),
        'Localized Pro'
      );

      // 5. tHtml: non-array, sparse holes, non-string elements, unknown keys
      assert.equal(
        tHtml('noProductBody', 'bad' as unknown as string[]),
        'H\u00e3y m\u1edf m\u1ed9t trang chi ti\u1ebft s\u1ea3n ph\u1ea9m tr\u00ean  ho\u1eb7c , ho\u1eb7c d\u00e1n link/t\u00ean m\u00e1y v\u00e0o \u00f4  ph\u00eda tr\u00ean.'
      );
      const sparseHtmlParts: string[] = [];
      sparseHtmlParts[1] = '<b>Lazada</b>';
      sparseHtmlParts[2] = throwingToStringVal;
      assert.equal(
        tHtml('noProductBody', sparseHtmlParts),
        'H\u00e3y m\u1edf m\u1ed9t trang chi ti\u1ebft s\u1ea3n ph\u1ea9m tr\u00ean  ho\u1eb7c <b>Lazada</b>, ho\u1eb7c d\u00e1n link/t\u00ean m\u00e1y v\u00e0o \u00f4  ph\u00eda tr\u00ean.'
      );
      assert.equal(tHtml('toString' as unknown as never, ['<b>x</b>']), '');

      // 6. Remaining i18n helpers with non-string / malformed inputs
      assert.equal(isVietnameseText(null as unknown as string), false);
      assert.equal(isVietnameseText(123 as unknown as string), false);
      assert.equal(isVietnameseText('Camera k\u00e9p'), true);
      assert.equal(isForeignVietnamese(undefined as unknown as string), false);
      assert.equal(contentLangAttr({} as unknown as string), '');
      assert.equal(contentTextHtml(null as unknown as string), '');
      assert.equal(contentTextHtml(Symbol('x') as unknown as string), '');

      const { setUiLocale: resetUiLocale21341 } = await import('./i18n.js');
      resetUiLocale21341(null);
      g.chrome = {
        i18n: {
          getMessage: (k: string) =>
            k === 'langCode' ? 'en' : k === 'panelTitle' ? 'Rate Panel' : '',
        },
      };
      assert.equal(isForeignVietnamese('Camera k\u00e9p'), true);
      assert.equal(contentLangAttr('Camera k\u00e9p'), ' lang="vi"');
      assert.equal(
        contentTextHtml('Gi\u00e1 <t\u1ed1t>'),
        '<span lang="vi">Gi\u00e1 &lt;t\u1ed1t&gt;</span>'
      );

      // applyDocumentMessages: malformed docs & valid document mock
      applyDocumentMessages(null as unknown as Document);
      applyDocumentMessages(undefined as unknown as Document);
      applyDocumentMessages({} as unknown as Document);
      applyDocumentMessages({
        documentElement: null,
        querySelectorAll: () => {
          throw new Error('dom query failed');
        },
      } as unknown as Document);

      const docEl = { lang: '' };
      const elValid = {
        textContent: '',
        attrs: { 'data-i18n': 'offerOutOfStock' } as Record<string, string>,
        getAttribute(name: string) {
          return this.attrs[name] ?? null;
        },
        setAttribute(name: string, val: string) {
          this.attrs[name] = val;
        },
      };
      const elUnsafeKey = {
        textContent: 'keep',
        getAttribute: () => 'constructor',
        setAttribute() {
          throw new Error('should not be called');
        },
      };
      const elPlaceholder = {
        attrs: { 'data-i18n-placeholder': 'quickLookupPlaceholder' } as Record<
          string,
          string
        >,
        getAttribute(name: string) {
          return this.attrs[name] ?? null;
        },
        setAttribute(name: string, val: string) {
          this.attrs[name] = val;
        },
      };
      const mockDoc = {
        documentElement: docEl,
        title: '',
        querySelectorAll(selector: string) {
          if (selector === '[data-i18n]') {
            return [null, elValid, elUnsafeKey];
          }
          if (selector === '[data-i18n-placeholder]') {
            return [elPlaceholder];
          }
          return null;
        },
      };
      delete g.chrome;
      applyDocumentMessages(mockDoc as unknown as Document);
      assert.equal(docEl.lang, 'vi');
      assert.equal(elValid.textContent, 'H\u1ebft h\u00e0ng');
      assert.equal(elUnsafeKey.textContent, 'keep');
      assert.ok((elPlaceholder.attrs.placeholder ?? '').length > 0);
    } finally {
      if (hadOwnChrome) {
        g.chrome = previousChrome;
      } else {
        delete g.chrome;
      }
      for (const k of pollutedObjKeys) {
        delete objProto[k];
      }
      delete arrProto[0];
      delete arrProto[-1];
    }

    console.log(
      '  ✅ [Wave BY-3 (DOS/Rate#2887): i18n prototype-pollution, sparse-array, non-string & throwing-getter guards] Verified'
    );
  }

  // --- DOS/Rate#3228: content-script and ecommerce-detector MV3 guards ---
  {
    const {
      extractSkuId,
      pickVariantOffer,
      stockOfOffer,
      stockStateFromAvailability,
    } = await import('./extractors/ecommerce-detector.js');

    // Deterministic Proxy hole-watch helper (no wall-clock timing thresholds).
    const INDEX_KEY_3228 = /^(?:0|[1-9]\d*)$/;
    const createHoleWatch3228 = () => {
      let tracked = 0;
      let reads = 0;
      const count = (key: string | symbol): void => {
        if (typeof key === 'string' && INDEX_KEY_3228.test(key)) reads += 1;
      };
      const handler = Object.assign(
        Object.create(null) as ProxyHandler<unknown[]>,
        {
          get(target: unknown[], key: string | symbol, receiver: unknown) {
            count(key);
            return Reflect.get(target, key, receiver);
          },
          has(target: unknown[], key: string | symbol) {
            count(key);
            return Reflect.has(target, key);
          },
          getOwnPropertyDescriptor(target: unknown[], key: string | symbol) {
            count(key);
            const found = Reflect.getOwnPropertyDescriptor(target, key);
            if (found === undefined) return undefined;
            const copy = Object.create(null) as PropertyDescriptor;
            if ('value' in found) copy.value = found.value;
            if ('writable' in found) copy.writable = found.writable;
            if ('get' in found) copy.get = found.get;
            if ('set' in found) copy.set = found.set;
            copy.enumerable = found.enumerable;
            copy.configurable = found.configurable;
            return copy;
          },
        }
      );
      return {
        track<T extends unknown[]>(array: T): T {
          tracked += 1;
          return new Proxy(array, handler as ProxyHandler<T>);
        },
        assertNoHoleScan(maxIndexReads = 200) {
          const limit = maxIndexReads * Math.max(tracked, 1);
          assert.ok(
            reads <= limit,
            `Expected own-key scan of sparse arrays, saw ${reads} index reads (limit ${limit})`
          );
        },
      };
    };

    const makeRevokedProxy = <T extends object>(target: T = {} as T): T => {
      const { proxy, revoke } = Proxy.revocable(target, {});
      revoke();
      return proxy;
    };

    // 1. Static MV3 guard: zero node:* imports in runtime files
    for (const relPath of [
      'content/content-script.ts',
      'content/trust-pill-view.ts',
      'extractors/ecommerce-detector.ts',
    ]) {
      const src = fs.readFileSync(path.resolve(__dirname, relPath), 'utf8');
      assert.equal(
        /from\s+['"]node:/.test(src),
        false,
        `${relPath} must not import node:* modules in MV3 runtime`
      );
    }

    // 2. URL validation, lone surrogates, and non-finite / -0 price guards
    for (const badUrl of [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'https://user:pass@shopee.vn/iphone-i.1.2',
      `https://shopee.vn/${'a'.repeat(5000)}-i.1.2`,
    ]) {
      assert.equal(sanitizeProductUrl(badUrl), null, badUrl);
      assert.equal(detectEcommercePlatform(badUrl), null, badUrl);
      assert.equal(extractSafePathnameFromCanonicalUrl(badUrl), null, badUrl);
      assert.deepEqual(extractIdsFromUrl('shopee', badUrl), {
        externalItemId: null,
        externalShopId: null,
      });
    }
    assert.equal(
      sanitizeProductUrl('https://shopee.vn/item\uD800-i.11.22?utm_source=x'),
      'https://shopee.vn/item-i.11.22'
    );
    assert.equal(
      extractSkuId('tiki', 'javascript:alert(1)?spid=12345', 'SKU-OK'),
      'SKU-OK'
    );
    assert.equal(
      extractSkuId('tiki', 'https://u:p@tiki.vn/p-p1.html?spid=12345', null),
      null
    );
    assert.equal(parseVndPriceText(Number.NaN), null);
    assert.equal(parseVndPriceText(Number.POSITIVE_INFINITY), null);
    assert.equal(parseVndPriceText(Number.NEGATIVE_INFINITY), null);
    assert.equal(parseVndPriceText(-0), null);
    assert.equal(parseVndPriceText('9'.repeat(600)), null);
    assert.equal(parseVndPriceText('28.990.000\uD800\u20ab'), 28990000);
    assert.deepEqual(
      extractRatingFromJsonLd({
        ratingValue: Number.NaN,
        reviewCount: Number.POSITIVE_INFINITY,
      }),
      { ratingStar: null, ratingCount: null }
    );
    assert.deepEqual(
      extractRatingFromJsonLd({
        ratingValue: -0,
        reviewCount: -0,
      }),
      { ratingStar: null, ratingCount: null }
    );
    assert.deepEqual(
      extractRatingFromJsonLd({
        ratingValue: '4.8'.repeat(40),
        reviewCount: '9'.repeat(80),
      }),
      { ratingStar: null, ratingCount: null }
    );

    // 3. Deterministic Proxy hole-watch on sparse arrays (no timing thresholds)
    const holeWatch = createHoleWatch3228();

    const sparseGraph = new Array<unknown>(10_000_000);
    sparseGraph[9_999_999] = {
      '@type': 'Product',
      name: 'Sparse Graph Phone 256GB',
    };
    const trackedGraph = holeWatch.track(sparseGraph);
    const flatSparse = flattenJsonLdEntities({ '@graph': trackedGraph });
    assert.equal(flatSparse.length, 2);

    const sparseTypes = new Array<unknown>(10_000_000);
    sparseTypes[9_999_999] = 'https://schema.org/Product';
    assert.equal(
      isJsonLdProductEntity({ '@type': holeWatch.track(sparseTypes) }),
      true
    );

    const sparseSpecs = new Array<unknown>(10_000_000);
    sparseSpecs[9_999_999] = { price: '21.990.000\u20ab' };
    const sparseOffers = new Array<unknown>(10_000_000);
    sparseOffers[9_999_999] = {
      priceSpecification: holeWatch.track(sparseSpecs),
      highPrice: '25.990.000\u20ab',
      availability: (() => {
        const a = new Array<unknown>(10_000_000);
        a[9_999_999] = 'https://schema.org/InStock';
        return holeWatch.track(a);
      })(),
      sku: 'SKU-SPARSE-256',
      name: '256GB Titan',
    };
    const trackedOffers = holeWatch.track(sparseOffers);
    assert.deepEqual(extractPriceFromJsonLdOffers(trackedOffers), {
      price: 21990000,
      originalPrice: 25990000,
    });
    const listedOffers = jsonLdOfferList(trackedOffers);
    assert.equal(listedOffers.length, 1);
    assert.equal(
      stockStateFromAvailability(
        (listedOffers[0] as Record<string, unknown>).availability
      ),
      'in_stock'
    );
    assert.equal(
      pickVariantOffer(
        trackedOffers as unknown as readonly Record<string, unknown>[],
        '256GB Titan'
      )?.sku,
      'SKU-SPARSE-256'
    );

    // Sparse DOM querySelectorAll results
    const sparseVariantNodes = new Array<unknown>(10_000_000);
    sparseVariantNodes[9_999_999] = {
      getAttribute: () => null,
      textContent: '512GB',
    };
    const trackedVariantNodes = holeWatch.track(sparseVariantNodes);
    const sparseDomDoc = {
      title: 'iPhone 16 Pro Max 512GB',
      querySelectorAll(sel: string) {
        if (sel === 'button.product-variation--selected') {
          return trackedVariantNodes;
        }
        if (sel === 'script[type="application/ld+json"]') {
          const arr = new Array<unknown>(10_000_000);
          arr[9_999_999] = {
            textContent: JSON.stringify({
              '@type': 'Product',
              name: 'iPhone 16 Pro Max 512GB',
              offers: { price: 31990000, availability: 'InStock' },
            }),
          };
          return holeWatch.track(arr);
        }
        return [];
      },
      querySelector: () => null,
    } as unknown as Document;
    const sparseSig = extractProductSignalFromDom(
      sparseDomDoc,
      'https://shopee.vn/iphone-16-pro-max-i.101.202'
    );
    assert.equal(sparseSig?.price, 31990000);
    assert.equal(sparseSig?.selectedVariant, '512GB');
    holeWatch.assertNoHoleScan();

    // 4. Cyclic graphs, depth caps, oversized JSON-LD, revoked Proxies, throwing getters & Object.prototype pollution
    const cyclicNode: Record<string, unknown> = { '@type': 'Product' };
    cyclicNode['@graph'] = [cyclicNode];
    assert.equal(flattenJsonLdEntities(cyclicNode).length, 1);

    let deepNode: Record<string, unknown> = {
      '@type': 'Product',
      name: 'Deep',
    };
    for (let i = 0; i < 8; i += 1) {
      deepNode = { '@graph': [deepNode] };
    }
    assert.ok(flattenJsonLdEntities(deepNode).length <= 4);

    const revoked = makeRevokedProxy();
    assert.deepEqual(flattenJsonLdEntities(revoked), []);
    assert.equal(isJsonLdProductEntity(revoked as never), false);
    assert.deepEqual(extractPriceFromJsonLdOffers(revoked), {
      price: null,
      originalPrice: null,
    });
    assert.deepEqual(jsonLdOfferList(revoked), []);
    assert.deepEqual(stockOfOffer(revoked as never), {
      stockState: null,
      stockQty: null,
    });
    assert.equal(pickVariantOffer(revoked as never, '256GB'), null);
    assert.deepEqual(extractRatingFromJsonLd(revoked), {
      ratingStar: null,
      ratingCount: null,
    });
    assert.equal(extractSelectedVariantFromDom(revoked as never), null);
    assert.equal(
      extractProductSignalFromDom(
        revoked as never,
        'https://shopee.vn/item-i.1.2'
      ),
      null
    );

    // Non-plain objects rejected
    for (const nonPlain of [new Date(), new Map(), new Set(), /re/]) {
      assert.deepEqual(flattenJsonLdEntities(nonPlain), []);
      assert.equal(isJsonLdProductEntity(nonPlain as never), false);
      assert.deepEqual(extractPriceFromJsonLdOffers(nonPlain), {
        price: null,
        originalPrice: null,
      });
      assert.deepEqual(extractRatingFromJsonLd(nonPlain), {
        ratingStar: null,
        ratingCount: null,
      });
    }

    // Throwing getters isolated
    const throwingJsonLd = {};
    for (const k of ['@type', '@graph', 'offers', 'price', 'availability']) {
      Object.defineProperty(throwingJsonLd, k, {
        enumerable: true,
        get() {
          throw new Error(`boom:${k}`);
        },
      });
    }
    assert.equal(isJsonLdProductEntity(throwingJsonLd as never), false);
    assert.deepEqual(extractPriceFromJsonLdOffers(throwingJsonLd), {
      price: null,
      originalPrice: null,
    });
    assert.deepEqual(stockOfOffer(throwingJsonLd as never), {
      stockState: null,
      stockQty: null,
    });

    // Oversized JSON-LD script (> 256 KB) skipped safely, falling back to DOM H1
    const hugeJsonLdDoc = {
      title: 'Fallback Phone 256GB',
      querySelectorAll(sel: string) {
        if (sel === 'script[type="application/ld+json"]') {
          return [{ textContent: `{"name":"${'x'.repeat(300_000)}"}` }];
        }
        return [];
      },
      querySelector(sel: string) {
        if (sel === 'h1') return { textContent: 'Fallback Phone 256GB' };
        return null;
      },
    } as unknown as Document;
    const hugeSig = extractProductSignalFromDom(
      hugeJsonLdDoc,
      'https://shopee.vn/fallback-phone-i.11.22'
    );
    assert.equal(hugeSig?.title, 'Fallback Phone 256GB');

    // Object.prototype pollution (including .get/.set descriptor traps) + live content-script.ts test
    const objProto3228 = Object.prototype as Record<string, unknown>;
    const pollutedKeys3228 = [
      '@type',
      '@graph',
      'offers',
      'price',
      'availability',
      'sku',
      'name',
      'hidden',
      'textContent',
      'prerendering',
      'checkoutGuardEnabled',
      'stale',
      'get',
      'set',
    ];
    const savedGlobals3228 = new Map<string, PropertyDescriptor | undefined>();
    const g3228 = globalThis as unknown as Record<string, unknown>;
    for (const k of [
      'window',
      'document',
      'chrome',
      'MutationObserver',
      'requestAnimationFrame',
      'setTimeout',
      'clearTimeout',
    ]) {
      savedGlobals3228.set(k, Object.getOwnPropertyDescriptor(g3228, k));
    }

    let csUrl3228 = 'https://shopee.vn/cart';
    let csBannerHtml3228 = '';
    let csHostMounted3228 = false;
    let csStorageListener:
      ((changes: unknown, areaName: string) => void) | null = null;
    const csRafQ3228: Array<() => unknown> = [];
    const createdLinks3228: Array<{ href: string; textContent: string }> = [];
    const createdTexts3228: string[] = [];

    const makeMockEl3228 = (tag: string) => {
      const el: Record<string, unknown> = {
        tagName: tag.toUpperCase(),
        className: '',
        id: '',
        type: '',
        href: '',
        target: '',
        rel: '',
        _text: '',
        children: [] as unknown[],
        attrs: Object.create(null) as Record<string, string>,
        setAttribute(n: string, v: string) {
          (this.attrs as Record<string, string>)[n] = v;
        },
        getAttribute(n: string) {
          return (this.attrs as Record<string, string>)[n] ?? null;
        },
        appendChild(child: unknown) {
          (this.children as unknown[]).push(child);
          return child;
        },
        replaceChildren() {
          (this.children as unknown[]).length = 0;
        },
        addEventListener() {},
        remove() {
          csHostMounted3228 = false;
        },
        attachShadow() {
          const shadow = makeMockEl3228('shadow');
          this.shadowRoot = shadow;
          return shadow;
        },
      };
      const textDesc = Object.create(null) as PropertyDescriptor;
      textDesc.get = function () {
        return el._text;
      };
      textDesc.set = function (v: string) {
        el._text = v;
        createdTexts3228.push(v);
        csBannerHtml3228 += `${v}|`;
      };
      textDesc.enumerable = true;
      textDesc.configurable = true;
      Object.defineProperty(el, 'textContent', textDesc);
      if (tag === 'a') {
        createdLinks3228.push(
          el as unknown as { href: string; textContent: string }
        );
      }
      return el;
    };

    const checkoutHost3228 = makeMockEl3228('div');
    const sparseWarnings3228 = new Array<unknown>(10_000_000);
    sparseWarnings3228[9_999_998] = makeRevokedProxy();
    sparseWarnings3228[9_999_999] = {
      reason: 'cheaper_official',
      itemTitle: 'iPhone 16 Pro\uD800 Max',
      cheaperMerchantName: {
        toString() {
          throw new Error('throwing toString');
        },
      },
      savingsVnd: Number.NaN,
      savingsPct: Number.POSITIVE_INFINITY,
      comparisonUrl: 'javascript:alert(1)',
    };
    const trackedWarnings3228 = holeWatch.track(sparseWarnings3228);

    const mockMutationObserver3228 = class {
      observe() {}
    };

    try {
      objProto3228['@type'] = 'Product';
      objProto3228['@graph'] = [{ '@type': 'Product', name: 'Polluted' }];
      objProto3228.offers = { price: 99999999, availability: 'InStock' };
      objProto3228.price = 88888888;
      objProto3228.availability = 'InStock';
      objProto3228.sku = 'POLLUTED-SKU';
      objProto3228.name = 'Polluted Name';
      objProto3228.hidden = true;
      objProto3228.textContent = '99.999.000\u20ab';
      objProto3228.prerendering = true;
      objProto3228.checkoutGuardEnabled = false;
      objProto3228.stale = true;
      objProto3228.get = () => 'polluted-getter';
      objProto3228.set = () => {};

      assert.equal(isJsonLdProductEntity({}), false);
      assert.deepEqual(extractPriceFromJsonLdOffers({}), {
        price: null,
        originalPrice: null,
      });
      assert.deepEqual(stockOfOffer({}), { stockState: null, stockQty: null });
      assert.equal(
        pickVariantOffer([{ other: 1 }, { other: 2 }], 'Polluted Name'),
        null
      );

      // Remove .get/.set before dynamic import() of content-script.ts (esbuild __name
      // defines function names via Object.defineProperty during module evaluation)
      delete objProto3228.get;
      delete objProto3228.set;

      g3228.window = {
        location: {
          get href() {
            return csUrl3228;
          },
        },
      };
      g3228.document = {
        title: 'Shopee Cart',
        body: {
          appendChild() {
            csHostMounted3228 = true;
          },
        },
        getElementById: (id: string) =>
          id === 'rate-vn-checkout-guard-host' && csHostMounted3228
            ? checkoutHost3228
            : null,
        createElement: (tag: string) => makeMockEl3228(tag),
        querySelectorAll(sel: string) {
          if (sel === '.cart-item') {
            return [
              {
                tagName: 'DIV',
                className: 'cart-item',
                id: 'row-3228',
                querySelectorAll(s: string) {
                  if (s === 'a[href]') {
                    return [
                      {
                        tagName: 'A',
                        textContent: 'Apple iPhone 16 Pro Max 256GB',
                        getAttribute: (n: string) =>
                          n === 'href' ? '/iphone-16-pro-max-i.111.222' : null,
                      },
                    ];
                  }
                  if (s === '.cart-item-price') {
                    return [
                      {
                        tagName: 'DIV',
                        className: 'cart-item-price',
                        textContent: '32.990.000\u20ab',
                      },
                    ];
                  }
                  return [];
                },
              },
            ];
          }
          return [];
        },
        querySelector: () => null,
      };
      g3228.MutationObserver = mockMutationObserver3228;
      g3228.requestAnimationFrame = (cb: () => unknown) => {
        csRafQ3228.push(cb);
        return csRafQ3228.length;
      };
      g3228.setTimeout = (() => 1) as unknown;
      g3228.clearTimeout = () => {};
      g3228.chrome = {
        storage: {
          local: {
            get: async () => ({}),
          },
          onChanged: {
            addListener: (fn: (changes: unknown, areaName: string) => void) => {
              csStorageListener = fn;
            },
          },
        },
        runtime: {
          sendMessage: async () => ({
            ok: true,
            warnings: trackedWarnings3228,
          }),
        },
      };

      await import(
        new URL('./content/content-script.js?case=3228cs', import.meta.url).href
      );
      for (let i = 0; i < 6; i += 1) {
        while (csRafQ3228.length > 0) {
          const fn = csRafQ3228.shift()!;
          await fn();
        }
        await Promise.resolve();
      }

      holeWatch.assertNoHoleScan();
      assert.equal(
        csHostMounted3228,
        true,
        'content-script must not be blocked by polluted Object.prototype.prerendering'
      );
      assert.ok(
        createdLinks3228.length >= 1,
        'checkout guard banner must render sanitized link'
      );
      assert.equal(
        createdLinks3228[0]!.href,
        'https://rate.vn',
        'javascript: comparisonUrl must fall back to https://rate.vn'
      );
      assert.ok(
        csBannerHtml3228.includes('iPhone 16 Pro Max'),
        'lone surrogate in warning title must be stripped cleanly'
      );

      // Storage listener ignores revoked Proxy and polluted Object.prototype.checkoutGuardEnabled
      assert.ok(csStorageListener);
      csStorageListener!(makeRevokedProxy(), 'local');
      csStorageListener!({}, 'local');
      assert.equal(csHostMounted3228, true);

      // Non-plain lookup response does not crash content-script
      csUrl3228 = 'https://shopee.vn/iphone-16-pro-max-i.111.222';
      (
        g3228.chrome as {
          runtime: { sendMessage: () => Promise<unknown> };
        }
      ).runtime.sendMessage = async () => makeRevokedProxy();
      csStorageListener!(
        { checkoutGuardEnabled: { newValue: false } },
        'local'
      );
      assert.equal(csHostMounted3228, false);
    } finally {
      const { setUiLocale: resetUiLocale3228 } = await import('./i18n.js');
      resetUiLocale3228(null);
      for (const k of pollutedKeys3228) {
        delete objProto3228[k];
      }
      for (const [k, desc] of savedGlobals3228) {
        if (desc) {
          Object.defineProperty(g3228, k, desc);
        } else {
          delete g3228[k];
        }
      }
    }

    console.log(
      '  ✅ [DOS/Rate#3228: content-script and ecommerce-detector MV3 guards & Proxy hole-watch] Verified'
    );
  }

  // DOS/Rate#3234: service-worker, sidepanel, and panel-view MV3 guards & Proxy hole-watch
  {
    const makeRevokedProxy3234 = (): unknown => {
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      return proxy;
    };

    const makeSparseHoleWatchArray3234 = <T>(
      length: number,
      entries: Array<[number, T]>
    ): { arr: T[]; assertNoHoleScan: () => void } => {
      const raw: T[] = [];
      raw.length = length;
      const populated = new Set<string>();
      for (const [idx, val] of entries) {
        raw[idx] = val;
        populated.add(String(idx));
      }
      const holeAccesses: string[] = [];
      const proxy = new Proxy(raw, {
        get(target, prop, receiver) {
          if (
            typeof prop === 'string' &&
            /^(?:0|[1-9]\d*)$/.test(prop) &&
            !populated.has(prop)
          ) {
            holeAccesses.push(prop);
          }
          return Reflect.get(target, prop, receiver);
        },
        has(target, prop) {
          if (
            typeof prop === 'string' &&
            /^(?:0|[1-9]\d*)$/.test(prop) &&
            !populated.has(prop)
          ) {
            holeAccesses.push(prop);
          }
          return Reflect.has(target, prop);
        },
      });
      return {
        arr: proxy,
        assertNoHoleScan: () => {
          assert.equal(
            holeAccesses.length,
            0,
            `Expected zero sparse-array hole accesses, got ${holeAccesses.length}`
          );
        },
      };
    };

    // 0. Static check: zero node:* imports in MV3 runtime files
    for (const relPath of [
      'background/service-worker.ts',
      'sidepanel/sidepanel.ts',
      'sidepanel/panel-view.ts',
    ]) {
      const src = fs.readFileSync(path.resolve(__dirname, relPath), 'utf8');
      assert.equal(
        /from\s+['"]node:/.test(src),
        false,
        `${relPath} must never import node:* modules in MV3 runtime`
      );
    }

    // 1. panel-view.ts guards: sparse Proxy hole-watch, revoked Proxies, throwing getters,
    //    Object.prototype pollution, lone surrogates, NaN/Infinity/-0, and URL validation
    {
      const pv = await import('./sidepanel/panel-view.js');
      const objProto = Object.prototype as Record<string, unknown>;
      const pollutedKeys = [
        'price',
        'recordedAt',
        'variantCandidates',
        'selectedVariant',
        'matchStatus',
        'price_current',
        'availability',
        'implausiblyLow',
        'risk_score',
        'trust_score',
        'ai_summary',
        'total_analyzed',
        'href',
        'label',
        'slug',
        'productName',
        'targetPriceVnd',
        'ok',
        'data',
        'items',
        'best_offer',
      ];
      try {
        for (const k of pollutedKeys) {
          objProto[k] = 'polluted';
        }
        objProto.price = 19_000_000;
        objProto.price_current = 19_000_000;
        objProto.total_analyzed = 999;
        objProto.trust_score = 99;

        // buildSvgSparkline: sparse array Proxy hole-watch + revoked Proxy + throwing getter + NaN/Infinity/-0
        const throwingPoint: Record<string, unknown> = {};
        Object.defineProperty(throwingPoint, 'price', {
          enumerable: true,
          get() {
            throw new Error('boom price');
          },
        });
        const sparkWatch = makeSparseHoleWatchArray3234<unknown>(100_000, [
          [0, { recordedAt: '2026-12-01', price: 20_000_000 }],
          [5, makeRevokedProxy3234()],
          [10, throwingPoint],
          [15, { recordedAt: '2026-12-02', price: Number.NaN }],
          [20, { recordedAt: '2026-12-03', price: Number.POSITIVE_INFINITY }],
          [25, { recordedAt: '2026-12-04', price: -0 }],
          [99_999, { recordedAt: '2026-12-05', price: 18_500_000 }],
        ]);
        const svgHtml = pv.buildSvgSparkline(
          sparkWatch.arr as Parameters<typeof pv.buildSvgSparkline>[0]
        );
        sparkWatch.assertNoHoleScan();
        assert.ok(svgHtml.includes('<svg'), 'sparkline renders valid points');
        assert.ok(
          pv
            .buildSvgSparkline(
              makeRevokedProxy3234() as Parameters<
                typeof pv.buildSvgSparkline
              >[0]
            )
            .includes('historyAccumulating') ||
            pv
              .buildSvgSparkline(
                makeRevokedProxy3234() as Parameters<
                  typeof pv.buildSvgSparkline
                >[0]
              )
              .includes('<div'),
          'sparkline isolates revoked Proxy'
        );

        // renderVariantPickerHtml: sparse array hole-watch + lone surrogate + revoked Proxy
        const variantWatch = makeSparseHoleWatchArray3234<unknown>(100_000, [
          [0, { label: '256GB \uD800', slug: '256gb', minPrice: 20_000_000 }],
          [2, makeRevokedProxy3234()],
          [99_999, { label: '512GB', slug: '512gb', minPrice: 24_000_000 }],
        ]);
        const variantHtml = pv.renderVariantPickerHtml({
          variantCandidates: variantWatch.arr as never,
          detectedStorageGb: null,
          selectedVariant: '256GB',
        });
        variantWatch.assertNoHoleScan();
        assert.ok(variantHtml.includes('256GB'));
        assert.equal(/[\uD800-\uDFFF]/.test(variantHtml), false);
        assert.equal(
          pv.renderVariantPickerHtml(makeRevokedProxy3234() as never),
          ''
        );

        // orderOffersForPanel / cheapestBuyableOfferId / renderOffersCardHtml
        const throwingOffer: Record<string, unknown> = {};
        Object.defineProperty(throwingOffer, 'price_current', {
          enumerable: true,
          get() {
            throw new Error('boom offer');
          },
        });
        const offersWatch = makeSparseHoleWatchArray3234<unknown>(100_000, [
          [
            0,
            {
              id: 'o1',
              platform: 'shopee',
              title: 'iPhone 16 Pro \uD800 VN/A',
              price_current: 28_000_000,
              availability: 'in_stock',
              url: 'https://shopee.vn/item-1',
              merchant: { name: 'Shop \uDC00 One', risk_score: 12 },
            },
          ],
          [3, makeRevokedProxy3234()],
          [4, throwingOffer],
          [
            99_999,
            {
              id: 'o2',
              platform: 'tiki',
              title: 'iPhone 16 Pro',
              price_current: 26_500_000,
              availability: 'in_stock',
              url: 'javascript:alert(1)',
              merchant: { name: 'Shop Two', risk_score: Number.NaN },
            },
          ],
        ]);
        const ordered = pv.orderOffersForPanel(offersWatch.arr as never);
        offersWatch.assertNoHoleScan();
        assert.equal(ordered.length, 3);
        assert.equal(pv.cheapestBuyableOfferId(offersWatch.arr as never), 'o2');
        const offersCardHtml = pv.renderOffersCardHtml(
          offersWatch.arr as never
        );
        offersWatch.assertNoHoleScan();
        assert.equal(/[\uD800-\uDFFF]/.test(offersCardHtml), false);
        assert.equal(offersCardHtml.includes('javascript:'), false);

        // renderReviewCardHtml: revoked Proxy & polluted Object.prototype
        assert.equal(
          pv.renderReviewCardHtml(makeRevokedProxy3234() as never, null),
          ''
        );
        const reviewHtml = pv.renderReviewCardHtml(
          {
            total_analyzed: 10,
            authentic_pct: 88,
            ai_summary: 'Tot \uD800',
          } as never,
          makeRevokedProxy3234() as never
        );
        assert.equal(/[\uD800-\uDFFF]/.test(reviewHtml), false);

        // renderActionRowsHtml: sparse hole-watch + strict http/https no-credentials href
        const actionWatch = makeSparseHoleWatchArray3234<unknown>(100_000, [
          [
            0,
            {
              href: 'https://rate.vn/inspect?q=a&amp;b=1',
              label: 'Inspect \uD800',
            },
          ],
          [5, { href: 'javascript:alert(1)', label: 'Bad JS' }],
          [
            10,
            { href: 'https://user:pass@rate.vn/secret', label: 'Bad Creds' },
          ],
          [99_999, makeRevokedProxy3234()],
        ]);
        const actionsHtml = pv.renderActionRowsHtml(actionWatch.arr as never);
        actionWatch.assertNoHoleScan();
        assert.equal(actionsHtml.includes('javascript:'), false);
        assert.equal(actionsHtml.includes('user:pass'), false);
        assert.equal(/[\uD800-\uDFFF]/.test(actionsHtml), false);
        assert.ok(actionsHtml.includes('https://rate.vn/inspect?q=a&amp;b=1'));

        // sanitizePinnedAlerts + extractValidPinnedComboSlugs + sortMerchantTrustFeed
        const pinWatch = makeSparseHoleWatchArray3234<unknown>(100_000, [
          [
            0,
            {
              slug: 'iphone-16-pro',
              productName: 'iPhone 16 Pro \uD800',
              categorySlug: 'smartphones',
              targetPriceVnd: 25_000_000,
              bestPriceAtPinVnd: 26_000_000,
              pinnedAt: '2026-12-01T00:00:00.000Z',
            },
          ],
          [10, makeRevokedProxy3234()],
          [
            99_999,
            {
              slug: 'galaxy-s25',
              productName: 'Galaxy S25',
              categorySlug: 'smartphones',
              targetPriceVnd: 20_000_000,
              bestPriceAtPinVnd: 21_000_000,
              pinnedAt: '2026-12-01T00:00:00.000Z',
            },
          ],
        ]);
        const safePins = pv.sanitizePinnedAlerts(pinWatch.arr);
        pinWatch.assertNoHoleScan();
        assert.equal(safePins.length, 2);
        assert.equal(/[\uD800-\uDFFF]/.test(safePins[0]!.productName), false);
        const comboSlugs = pv.extractValidPinnedComboSlugs(pinWatch.arr);
        pinWatch.assertNoHoleScan();
        assert.deepEqual(comboSlugs, ['iphone-16-pro', 'galaxy-s25']);

        const merchantWatch = makeSparseHoleWatchArray3234<unknown>(100_000, [
          [
            0,
            { id: 'm1', platform: 'shopee', trust_score: 70, product_count: 5 },
          ],
          [50, makeRevokedProxy3234()],
          [
            99_999,
            { id: 'm2', platform: 'tiki', trust_score: 95, product_count: 10 },
          ],
        ]);
        const sortedMerchants = pv.sortMerchantTrustFeed(
          merchantWatch.arr as never,
          'shopee'
        );
        merchantWatch.assertNoHoleScan();
        assert.equal(sortedMerchants.length, 2);
        assert.equal(sortedMerchants[0]!.id, 'm1');

        // extractLivePricesFromWatchlistResponse with throwing getter key
        const watchlistItems: Record<string, unknown> = {
          'iphone-16-pro': {
            best_offer: { price: 24_500_000, currency: 'VND' },
          },
        };
        Object.defineProperty(watchlistItems, 'galaxy-s25', {
          enumerable: true,
          get() {
            throw new Error('boom watchlist');
          },
        });
        const extractedPrices = pv.extractLivePricesFromWatchlistResponse({
          ok: true,
          items: watchlistItems,
        });
        assert.equal(extractedPrices.get('iphone-16-pro'), 24_500_000);
        assert.equal(extractedPrices.has('galaxy-s25'), false);
        assert.equal(
          pv.extractLivePricesFromWatchlistResponse(makeRevokedProxy3234())
            .size,
          0
        );

        // Numeric guards: NaN, Infinity, -0
        assert.equal(pv.classifyLookupFailure(Number.NaN), 'network');
        assert.equal(
          pv.classifyLookupFailure(Number.POSITIVE_INFINITY),
          'network'
        );
        assert.equal(pv.classifyLookupFailure(-0), 'network');
        assert.equal(
          pv.merchantTrustColor(makeRevokedProxy3234() as never),
          'var(--text-muted)'
        );
        assert.equal(pv.trustText(Number.NaN).includes('/100'), false);
        assert.equal(
          pv
            .renderLookupErrorHtml('other', 'Title \uD800', Number.NaN)
            .includes('\uD800'),
          false
        );
      } finally {
        for (const k of pollutedKeys) {
          delete objProto[k];
        }
      }
    }

    // 2. sidepanel.ts guards: polluted Object.prototype, revoked Proxy responses,
    //    sparse standings/offers Proxy hole-watch, lone surrogates
    {
      const g3234 = globalThis as Record<string, unknown>;
      const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
      for (const k of ['document', 'chrome', 'fetch']) {
        savedGlobals.set(k, Object.getOwnPropertyDescriptor(g3234, k));
      }
      const objProto = Object.prototype as Record<string, unknown>;
      const pollutedKeys = [
        'stale',
        'ok',
        'settings',
        'apiBaseUrl',
        'crowdContributeOptIn',
        'checkoutGuardEnabled',
        'newValue',
        'lookup_tab_latest',
        'leaderboardStandings',
        'allOffers',
        'radarSignal',
        'merchantProfile',
      ];
      try {
        for (const k of pollutedKeys) {
          objProto[k] = 'polluted';
        }
        objProto.stale = true;
        objProto.ok = false;

        let domReadyCb: (() => void) | null = null;
        let storageChangeCb:
          ((changes: unknown, areaName: string) => void) | null = null;
        const fakeElements = new Map<string, Record<string, unknown>>();
        const makeEl = (id: string) => {
          const el: Record<string, unknown> = {
            id,
            innerHTML: '',
            value: '',
            checked: false,
            className: '',
            setAttribute() {},
            getAttribute() {
              return null;
            },
            addEventListener() {},
            querySelector() {
              return null;
            },
            querySelectorAll() {
              return [];
            },
          };
          fakeElements.set(id, el);
          return el;
        };
        const panelRoot = makeEl('panel-root');
        makeEl('pinned-alerts-slot');
        makeEl('deal-radar-slot');
        makeEl('merchant-trust-slot');
        makeEl('chk-crowd-optin');
        makeEl('chk-checkout-guard');
        makeEl('inp-api-base');

        const standingsWatch = makeSparseHoleWatchArray3234<unknown>(100_000, [
          [
            0,
            {
              criterion: 'combined',
              rank: 2,
              totalInCategory: 50,
              score5: 4.6,
            },
          ],
          [5, makeRevokedProxy3234()],
          [
            99_999,
            {
              criterion: 'camera',
              rank: 1,
              totalInCategory: 50,
              score5: 4.8,
            },
          ],
        ]);
        const offersWatch = makeSparseHoleWatchArray3234<unknown>(100_000, [
          [
            0,
            {
              id: 'sp-1',
              platform: 'shopee',
              title: 'iPhone 16 Pro \uD800',
              price_current: 27_990_000,
              availability: 'in_stock',
              url: 'https://shopee.vn/item-1',
              merchant: { name: 'Official Shop', risk_score: 10 },
            },
          ],
          [99_999, makeRevokedProxy3234()],
        ]);

        g3234.document = {
          documentElement: { lang: 'vi' },
          addEventListener: (ev: string, fn: () => void) => {
            if (ev === 'DOMContentLoaded') domReadyCb = fn;
          },
          getElementById: (id: string) => fakeElements.get(id) ?? null,
          querySelectorAll: () => [],
        };
        g3234.fetch = async () => ({
          ok: true,
          status: 200,
          json: async () => ({ ok: true, data: [] }),
          body: { cancel: () => {} },
        });
        g3234.chrome = {
          i18n: {
            getUILanguage: () => 'vi',
            getMessage: () => '',
          },
          storage: {
            local: {
              get: async () => makeRevokedProxy3234(),
              set: async () => {},
            },
            onChanged: {
              addListener: (
                fn: (changes: unknown, areaName: string) => void
              ) => {
                storageChangeCb = fn;
              },
            },
          },
          runtime: {
            sendMessage: async () => ({
              ok: true,
              settings: {
                apiBaseUrl: 'https://rate.vn',
                crowdContributeOptIn: false,
                checkoutGuardEnabled: true,
              },
              signal: {
                platform: 'shopee',
                canonicalUrl: 'https://shopee.vn/iphone-16-pro-i.1.2',
                externalItemId: '2',
                externalShopId: '1',
                title: 'iPhone 16 Pro \uD800',
                selectedVariant: null,
                price: 27_990_000,
                originalPrice: null,
                ratingStar: 4.8,
                ratingCount: 100,
              },
              data: {
                platform: 'shopee',
                matchStatus: 'exact_listing',
                isAccessoryOrPart: false,
                categorySlug: 'smartphones',
                masterProduct: {
                  slug: 'iphone-16-pro',
                  name: 'iPhone 16 Pro \uD800',
                  rating_score_5: 4.7,
                  key_specs: { screen: '6.3 inch \uD800' },
                },
                priceAssessment: {
                  verdict: 'fair_market_price',
                  observedPrice: 27_990_000,
                  marketMedianPrice: 28_000_000,
                },
                allOffers: offersWatch.arr,
                topCheaperOffers: [],
                variantCandidates: [],
                leaderboardStandings: standingsWatch.arr,
                reviewSummary: null,
                merchantProfile: {
                  trust_score: 90,
                  dosafe_risk_score: 8,
                  review_risk_score: 10,
                },
                priceHistory: null,
                productDetailUrl: '/smartphones/iphone-16-pro',
                compareUrl: '/compare?category=smartphones',
                leaderboardUrl: '/leaderboard?cat=smartphones',
              },
            }),
          },
        };

        await import(
          new URL('./sidepanel/sidepanel.js?case=3234sp', import.meta.url).href
        );
        assert.ok(domReadyCb);
        domReadyCb!();
        for (let i = 0; i < 6; i += 1) {
          await Promise.resolve();
        }
        standingsWatch.assertNoHoleScan();
        offersWatch.assertNoHoleScan();
        assert.ok(
          String(panelRoot.innerHTML).includes('iPhone 16 Pro'),
          'sidepanel renders product despite polluted Object.prototype.stale'
        );
        assert.equal(
          /(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?:[^\uDC00-\uDFFF]|$)/.test(
            String(panelRoot.innerHTML)
          ),
          false,
          'sidepanel output must not contain lone surrogates'
        );

        // Revoked Proxy in storage.onChanged does not throw
        assert.ok(storageChangeCb);
        storageChangeCb!(makeRevokedProxy3234(), 'local');
        storageChangeCb!({}, 'session');
      } finally {
        for (const k of pollutedKeys) {
          delete objProto[k];
        }
        for (const [k, desc] of savedGlobals) {
          if (desc) {
            Object.defineProperty(g3234, k, desc);
          } else {
            delete g3234[k];
          }
        }
      }
    }

    // 3. service-worker.ts guards: polluted Object.prototype, revoked Proxy message/sender,
    //    sparse pending-erasure array Proxy hole-watch, credentialed bare URL rejection,
    //    and lone surrogate stripping
    {
      const g3234 = globalThis as Record<string, unknown>;
      const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
      for (const k of ['chrome', 'fetch']) {
        savedGlobals.set(k, Object.getOwnPropertyDescriptor(g3234, k));
      }
      const objProto = Object.prototype as Record<string, unknown>;
      const pollutedKeys = [
        'type',
        'signal',
        'platform',
        'canonicalUrl',
        'selectedVariant',
        'query',
        'apiBaseUrl',
        'crowdContributeOptIn',
        'crowdConsentVersion',
        'checkoutGuardEnabled',
        'tab',
        'frameId',
        'url',
        'origin',
        'reason',
      ];
      try {
        let msgListener:
          | ((
              msg: unknown,
              sender: unknown,
              sendResponse: (res: unknown) => void
            ) => boolean)
          | null = null;
        let installedListener: ((details: unknown) => Promise<void>) | null =
          null;
        const erasureWatch = makeSparseHoleWatchArray3234<unknown>(100_000, [
          [99_999, { apiBaseUrl: 'https://rate.vn', submitterId: 'sub-1' }],
        ]);
        const fetchUrls: string[] = [];

        g3234.fetch = async (url: string) => {
          fetchUrls.push(url);
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({ ok: true, data: null }),
            body: { cancel: () => {} },
          };
        };
        g3234.chrome = {
          i18n: {
            getUILanguage: () => 'vi',
            getMessage: () => '',
          },
          runtime: {
            id: 'rate-ext-3234',
            getManifest: () => ({ version: '2.1.0' }),
            getURL: (p: string) => `chrome-extension://rate-ext-3234/${p}`,
            onStartup: { addListener: () => {} },
            onInstalled: {
              addListener: (fn: (details: unknown) => Promise<void>) => {
                installedListener = fn;
              },
            },
            onMessage: {
              addListener: (
                fn: (
                  msg: unknown,
                  sender: unknown,
                  sendResponse: (res: unknown) => void
                ) => boolean
              ) => {
                msgListener = fn;
              },
            },
          },
          sidePanel: {
            setPanelBehavior: async () => {},
            open: async () => {},
          },
          action: {
            setBadgeText: async () => {},
            setBadgeBackgroundColor: async () => {},
          },
          tabs: {
            create: async () => {},
            query: async () => [],
          },
          storage: {
            local: {
              get: async () => ({
                rate_pending_erasures_v1: erasureWatch.arr,
              }),
              set: async () => {},
              remove: async () => {},
            },
            session: {
              get: async () => ({}),
              set: async () => {},
              remove: async () => {},
            },
          },
        };

        await import(
          new URL('./background/service-worker.js?case=3234sw', import.meta.url)
            .href
        );
        assert.ok(msgListener);
        assert.ok(installedListener);

        for (const k of pollutedKeys) {
          objProto[k] = 'polluted';
        }
        objProto.crowdContributeOptIn = true;
        objProto.crowdConsentVersion = 2;
        objProto.frameId = 99;

        // Revoked Proxy in onInstalled does not throw
        await installedListener!(makeRevokedProxy3234());

        // Revoked Proxy / empty object with polluted Object.prototype.type rejected
        let respCalled = false;
        assert.equal(
          msgListener!(makeRevokedProxy3234(), {}, () => {
            respCalled = true;
          }),
          false
        );
        assert.equal(
          msgListener!({}, {}, () => {
            respCalled = true;
          }),
          false
        );
        assert.equal(respCalled, false);

        // Revoked Proxy sender rejected cleanly
        const senderErr = await new Promise<Record<string, unknown>>(
          (resolve) => {
            msgListener!(
              { type: 'RATE_OPEN_SIDE_PANEL' },
              makeRevokedProxy3234(),
              (res) => resolve(res as Record<string, unknown>)
            );
          }
        );
        assert.equal(senderErr.ok, false);

        // RATE_SIDEPANEL_QUICK_QUERY: credentialed bare URL does not become canonicalUrl,
        // lone surrogates stripped, sparse pending-erasure array does not scan holes,
        // and polluted Object.prototype.crowdContributeOptIn stays false!
        const quickResp = await new Promise<Record<string, unknown>>(
          (resolve) => {
            msgListener!(
              {
                type: 'RATE_SIDEPANEL_QUICK_QUERY',
                query: 'user:pass@shopee.vn/iphone-16-pro-i.1.2 \uD800',
              },
              {
                id: 'rate-ext-3234',
                url: 'chrome-extension://rate-ext-3234/sidepanel/sidepanel.html',
              },
              (res) => resolve(res as Record<string, unknown>)
            );
          }
        );
        erasureWatch.assertNoHoleScan();
        assert.equal(quickResp.ok, true);
        const quickSettings = quickResp.settings as {
          crowdContributeOptIn: boolean;
        };
        assert.equal(
          quickSettings.crowdContributeOptIn,
          false,
          'polluted Object.prototype.crowdContributeOptIn must not enable opt-in'
        );
        const quickSignal = quickResp.signal as {
          canonicalUrl: string;
          title: string;
        };
        assert.equal(
          quickSignal.canonicalUrl,
          '',
          'credentialed bare marketplace URL must be rejected'
        );
        assert.equal(
          /[\uD800-\uDFFF]/.test(quickSignal.title),
          false,
          'lone surrogates must be stripped from quick query title'
        );
        assert.ok(fetchUrls.length >= 1);
      } finally {
        for (const k of pollutedKeys) {
          delete objProto[k];
        }
        for (const [k, desc] of savedGlobals) {
          if (desc) {
            Object.defineProperty(g3234, k, desc);
          } else {
            delete g3234[k];
          }
        }
      }
    }

    console.log(
      '  ✅ [DOS/Rate#3234: service-worker, sidepanel, and panel-view MV3 guards & Proxy hole-watch] Verified'
    );
  }

  // DOS/Rate#3819: Real merchant logo & official/verified store badge parity in sidepanel
  {
    const pv3819 = await import('./sidepanel/panel-view.js');

    // Minimal mock DOM asserting strictly safe DOM APIs (NEVER innerHTML)
    type MockListener = (event?: unknown) => void;
    class MockDomNode {
      nodeType: number;
      tagName: string;
      textContent: string;
      children: MockDomNode[] = [];
      parentElement: MockDomNode | null = null;
      attrs = new Map<string, string>();
      style: Record<string, string> = {};
      listeners = new Map<string, MockListener[]>();
      private _src = '';
      srcAssignedSnapshot: {
        loading: string;
        decoding: string;
        referrerPolicy: string;
        hasErrorListener: boolean;
      } | null = null;
      alt = '';
      loading = '';
      decoding = '';
      referrerPolicy = '';
      href = '';
      target = '';
      rel = '';
      complete = false;
      naturalWidth = 0;

      constructor(tagName: string, nodeType = 1, text = '') {
        this.tagName = tagName.toUpperCase();
        this.nodeType = nodeType;
        this.textContent = text;
      }

      get src(): string {
        return this._src;
      }
      set src(v: string) {
        this.srcAssignedSnapshot = {
          loading: this.loading,
          decoding: this.decoding,
          referrerPolicy: this.referrerPolicy,
          hasErrorListener: (this.listeners.get('error')?.length ?? 0) > 0,
        };
        this._src = v;
      }

      get innerHTML(): string {
        throw new Error('innerHTML getter forbidden in safe DOM builder');
      }
      set innerHTML(_v: string) {
        throw new Error('innerHTML setter forbidden in safe DOM builder');
      }
      get className(): string {
        return this.attrs.get('class') ?? '';
      }
      set className(v: string) {
        this.attrs.set('class', v);
      }
      get title(): string {
        return this.attrs.get('title') ?? '';
      }
      set title(v: string) {
        this.attrs.set('title', v);
      }
      setAttribute(name: string, value: string): void {
        if (name.toLowerCase().startsWith('on')) {
          throw new Error(`Inline event handler attribute forbidden: ${name}`);
        }
        this.attrs.set(name, String(value));
      }
      getAttribute(name: string): string | null {
        return this.attrs.get(name) ?? null;
      }
      appendChild<T extends MockDomNode>(child: T): T {
        child.parentElement = this;
        this.children.push(child);
        return child;
      }
      addEventListener(type: string, fn: MockListener): void {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      querySelector(selector: string): MockDomNode | null {
        if (selector === '[data-merchant-avatar-fallback="true"]') {
          for (const child of this.children) {
            if (
              child.getAttribute('data-merchant-avatar-fallback') === 'true'
            ) {
              return child;
            }
            const nested = child.querySelector(selector);
            if (nested) return nested;
          }
        }
        return null;
      }
      querySelectorAll(selector: string): MockDomNode[] {
        const out: MockDomNode[] = [];
        const walk = (node: MockDomNode) => {
          for (const child of node.children) {
            if (
              selector === 'img[data-merchant-logo-img="true"]' &&
              child.tagName === 'IMG' &&
              child.getAttribute('data-merchant-logo-img') === 'true'
            ) {
              out.push(child);
            }
            walk(child);
          }
        };
        walk(this);
        return out;
      }
      findByTag(tag: string): MockDomNode[] {
        const upper = tag.toUpperCase();
        const out: MockDomNode[] = [];
        const walk = (node: MockDomNode) => {
          if (node.tagName === upper) out.push(node);
          for (const child of node.children) walk(child);
        };
        walk(this);
        return out;
      }
      collectText(): string {
        if (this.nodeType === 3) return this.textContent;
        return this.children.map((c) => c.collectText()).join('');
      }
      dispatch(type: string, event: unknown): void {
        for (const fn of this.listeners.get(type) ?? []) {
          fn(event);
        }
      }
    }

    const mockDoc = {
      createElement: (tag: string) => new MockDomNode(tag, 1),
      createTextNode: (text: string) => new MockDomNode('#text', 3, text),
    } as unknown as Document;

    // 1. Platform brand resolution parity & fallback monogram
    const shopeeBrand = pv3819.resolveExtensionStoreBrand('shopee', 'Shopee');
    assert.equal(shopeeBrand.monogram, 'S');
    assert.equal(shopeeBrand.bg, '#c2410c');
    const cellphonesBrand = pv3819.resolveExtensionStoreBrand(
      'cellphones',
      'CellphoneS'
    );
    assert.equal(cellphonesBrand.monogram, 'S');
    assert.equal(cellphonesBrand.bg, '#b91c1c');
    const customBrand = pv3819.resolveExtensionStoreBrand(
      'unknown_shop',
      'Minh Tuan Mobile'
    );
    assert.equal(customBrand.monogram, 'MT');
    const xssBrand = pv3819.resolveExtensionStoreBrand(
      'other',
      '<img onerror=1>'
    );
    assert.equal(/[<>"'&]/.test(xssBrand.monogram), false);

    // 2. HTML path: real HTTPS merchant logo + official & verified badges + ZERO inline onerror
    const validLogoUrl =
      'https://cf.shopee.vn/file/vn-11134207-7r98o-official-avatar_tn?w=64&q=80';
    const htmlWithLogo = pv3819.renderOffersCardHtml(
      [
        {
          id: 'off-logo-1',
          platform: 'shopee',
          title: 'iPhone 16 Pro Max 256GB',
          price_current: 28_990_000,
          rating_star: 4.9,
          url: 'https://shopee.vn/item-i.1.2',
          merchant: {
            name: 'Apple Flagship Store',
            is_official: true,
            is_verified: true,
            logo_url: validLogoUrl,
            risk_score: 5,
          },
        },
        {
          id: 'off-logo-2',
          platform: 'tiki',
          title: 'iPhone 16 Pro Max 256GB',
          price_current: 29_500_000,
          rating_star: 4.7,
          url: 'https://tiki.vn/iphone-p123.html',
          merchant: {
            name: 'Tiki Verified Shop',
            is_official: false,
            verified: true,
            logo_url: 'javascript:alert(1)',
            risk_score: 12,
          },
        },
        {
          id: 'off-logo-3',
          platform: 'lazada',
          title: 'iPhone 16 Pro Max 256GB',
          price_current: 29_900_000,
          url: 'https://www.lazada.vn/products/p-i123.html',
          merchant: {
            name: 'SVG Evil Store',
            is_official: false,
            is_verified: false,
            logo_url: 'https://cdn.example.com/evil.svg',
            risk_score: 20,
          },
        },
      ],
      'en',
      'VND'
    );
    assert.ok(
      htmlWithLogo.includes('data-merchant-logo-img="true"'),
      'valid HTTPS merchant logo must render an <img>'
    );
    assert.ok(
      htmlWithLogo.includes(
        'src="https://cf.shopee.vn/file/vn-11134207-7r98o-official-avatar_tn?w=64&amp;q=80"'
      ),
      'HTML attribute src must properly escape query ampersands'
    );
    assert.ok(htmlWithLogo.includes('loading="lazy"'));
    assert.ok(htmlWithLogo.includes('decoding="async"'));
    assert.ok(htmlWithLogo.includes('referrerpolicy="no-referrer"'));
    assert.equal(
      /\sonerror\s*=/i.test(htmlWithLogo),
      false,
      'MV3 CSP forbids inline onerror handlers in rendered HTML'
    );
    assert.equal(
      (htmlWithLogo.match(/<img\b/gi) ?? []).length,
      1,
      'hostile javascript: and .svg logo URLs must NOT render <img> tags'
    );
    assert.ok(
      htmlWithLogo.includes('data-merchant-badge="official_mall"'),
      'official Shopee Mall merchant must render deduplicated official mall badge pill'
    );
    assert.ok(
      htmlWithLogo.includes('data-merchant-badge="verified"'),
      'verified non-official merchant must render verified store badge pill'
    );
    assert.equal(
      /\/10(?!\d)/.test(htmlWithLogo),
      false,
      'sidepanel offer list must stay strictly 5-star ratings only'
    );

    // 3. Official + Verified badge rendering, deduplication, and imported suppression
    const verifiedBadge = pv3819.verifiedStoreBadgeHtml();
    assert.ok(verifiedBadge.includes('Verified'));
    assert.ok(verifiedBadge.includes('data-merchant-badge="verified"'));
    assert.ok(verifiedBadge.includes('data-merchant-verified="true"'));
    const officialBadge = pv3819.officialBadgeHtml();
    assert.ok(officialBadge.includes('data-merchant-badge="official"'));
    assert.ok(officialBadge.includes('✓ '));

    const importedWithFlags = pv3819.renderOfferChannelBadgeHtml({
      id: 'imp-1',
      platform: 'shopee',
      title: 'iPhone 16 Pro Max Xách tay Mỹ',
      price_current: 20_000_000,
      merchant: {
        name: 'Grey Shop',
        is_official: true,
        is_verified: true,
      },
    });
    assert.equal(
      importedWithFlags,
      '',
      'imported listings must never show official or verified store badges'
    );

    const vatWithVerified = pv3819.renderOfferChannelBadgeHtml({
      id: 'vat-1',
      platform: 'cellphones',
      title: 'iPhone 16 Pro Max 256GB VN/A',
      price_current: 28_990_000,
      merchant: {
        name: 'CellphoneS',
        is_official: true,
        is_verified: true,
      },
    });
    assert.ok(vatWithVerified.includes('data-merchant-badge="authorized_vat"'));
    assert.ok(vatWithVerified.includes('data-merchant-verified="true"'));
    assert.equal(
      vatWithVerified.includes('data-merchant-badge="official"'),
      false,
      'authorized_vat channel pill must deduplicate standalone official badge (#1897)'
    );
    assert.equal(
      vatWithVerified.includes('data-merchant-badge="verified"'),
      false,
      'authorized_vat channel pill must not stack a redundant verified pill'
    );
    for (const rendered of [htmlWithLogo, verifiedBadge, vatWithVerified]) {
      assert.equal(
        /verified safe|verified_safe/i.test(rendered),
        false,
        'must never fabricate Verified Safe'
      );
    }

    // 4. Safe DOM builder renderOfferItem (ZERO innerHTML, safe URLs, attribute ordering, error fallback)
    const offerNode = pv3819.renderOfferItem(
      {
        id: 'dom-1',
        platform: 'shopee',
        title: 'iPhone 16 Pro Max 256GB',
        price_current: 28_990_000,
        rating_star: 4.9,
        url: 'https://shopee.vn/item?a=1&b=2',
        merchant: {
          name: '<script>alert(1)</script> Apple Store',
          is_official: true,
          is_verified: true,
          logo_url: validLogoUrl,
          risk_score: 5,
        },
      },
      { doc: mockDoc, cheapest: true, fallbackCurrency: 'VND', locale: 'en' }
    ) as unknown as MockDomNode | null;
    assert.ok(offerNode, 'renderOfferItem must return a DOM element');
    assert.equal(offerNode.tagName, 'DIV');
    const priceLinks = offerNode.findByTag('A');
    assert.equal(priceLinks.length, 1);
    const priceLink = priceLinks[0]!;
    assert.equal(
      priceLink.href,
      'https://shopee.vn/item?a=1&b=2',
      'DOM href must not double-escape query ampersands'
    );
    assert.equal(priceLink.target, '_blank');
    assert.equal(priceLink.rel, 'noopener noreferrer');

    const imgs = offerNode.findByTag('IMG');
    assert.equal(imgs.length, 1);
    const logoImg = imgs[0]!;
    assert.equal(
      logoImg.src,
      validLogoUrl,
      'DOM img.src must carry the raw sanitized HTTPS URL without &amp; double-encoding'
    );
    assert.deepEqual(
      logoImg.srcAssignedSnapshot,
      {
        loading: 'lazy',
        decoding: 'async',
        referrerPolicy: 'no-referrer',
        hasErrorListener: true,
      },
      'img.src must be assigned AFTER loading, decoding, referrerPolicy, and error listener'
    );
    assert.equal(logoImg.loading, 'lazy');
    assert.equal(logoImg.decoding, 'async');
    assert.equal(logoImg.referrerPolicy, 'no-referrer');
    assert.equal(logoImg.getAttribute('data-merchant-logo-img'), 'true');
    assert.equal(logoImg.getAttribute('onerror'), null);

    const avatarWrapper = logoImg.parentElement!;
    const fallbackEl = avatarWrapper.querySelector(
      '[data-merchant-avatar-fallback="true"]'
    )!;
    assert.ok(fallbackEl, 'fallback monogram span must sit beside logo img');
    assert.equal(fallbackEl.style.display, 'none');

    // Simulate broken remote logo image -> hides img, reveals monogram fallback
    logoImg.dispatch('error', { target: logoImg });
    assert.equal(logoImg.style.display, 'none');
    assert.equal(logoImg.getAttribute('data-merchant-logo-failed'), 'true');
    assert.equal(fallbackEl.style.display, 'inline-flex');
    assert.equal(
      avatarWrapper.getAttribute('data-merchant-avatar'),
      'fallback'
    );

    // Verify rendered text escapes/neutralizes script tag (textNode only) and includes cheapest + badges + 5-star SVG chip
    const textContent = offerNode.collectText();
    assert.ok(textContent.includes('<script>alert(1)</script> Apple Store'));
    assert.equal(
      textContent.includes('★ 4.9'),
      false,
      'offer card must render boxed 5-star SVG chip instead of bare star text'
    );
    assert.ok(textContent.includes('4.9'));
    const offerSvgs = offerNode.findByTag('SVG');
    assert.equal(
      offerSvgs.length,
      2,
      'offer rating chip must render track and fill 5-star SVGs'
    );
    const offerLinks = offerNode.findByTag('A');
    assert.equal(offerLinks.length, 1);
    const offerLinkAria = offerLinks[0]!.getAttribute('aria-label') ?? '';
    assert.ok(
      offerLinkAria.startsWith(offerLinks[0]!.textContent),
      'outbound offer link aria-label must satisfy WCAG 2.5.3 Label-in-Name'
    );
    assert.ok(
      textContent.includes('Rẻ nhất') || textContent.includes('Cheapest'),
      'cheapest: true must render the cheapest pill in renderOfferItem'
    );
    assert.equal(/\/10(?!\d)/.test(textContent), false);
    assert.equal(/verified safe|verified_safe/i.test(textContent), false);

    // Pre-broken image + capture-phase error listener + idempotency in bindMerchantLogoErrorFallback
    const preBrokenWrap = new MockDomNode('div');
    const preBrokenImg = new MockDomNode('img');
    preBrokenImg.setAttribute('data-merchant-logo-img', 'true');
    preBrokenImg.complete = true;
    preBrokenImg.naturalWidth = 0;
    const preBrokenFb = new MockDomNode('span');
    preBrokenFb.setAttribute('data-merchant-avatar-fallback', 'true');
    preBrokenFb.style.display = 'none';
    preBrokenWrap.appendChild(preBrokenImg);
    preBrokenWrap.appendChild(preBrokenFb);

    const liveContainer = new MockDomNode('div');
    const liveAvatar = new MockDomNode('span');
    const liveImg = new MockDomNode('img');
    liveImg.setAttribute('data-merchant-logo-img', 'true');
    const liveFb = new MockDomNode('span');
    liveFb.setAttribute('data-merchant-avatar-fallback', 'true');
    liveFb.style.display = 'none';
    liveAvatar.appendChild(liveFb);
    liveAvatar.appendChild(liveImg);
    liveContainer.appendChild(preBrokenWrap);
    liveContainer.appendChild(liveAvatar);

    assert.equal(
      pv3819.bindMerchantLogoErrorFallback(
        liveContainer as unknown as ParentNode
      ),
      true
    );
    // Pre-broken image flipped immediately
    assert.equal(preBrokenImg.style.display, 'none');
    assert.equal(preBrokenFb.style.display, 'inline-flex');
    // Live image flips on capture-phase error dispatch
    assert.equal(liveFb.style.display, 'none');
    liveContainer.dispatch('error', { target: liveImg });
    assert.equal(liveImg.style.display, 'none');
    assert.equal(liveFb.style.display, 'inline-flex');
    assert.equal(liveAvatar.getAttribute('data-merchant-avatar'), 'fallback');
    // Binding a second time is idempotent (no duplicate listener attached)
    const listenerCountBefore =
      liveContainer.listeners.get('error')?.length ?? 0;
    assert.equal(
      pv3819.bindMerchantLogoErrorFallback(
        liveContainer as unknown as ParentNode
      ),
      true
    );
    assert.equal(
      liveContainer.listeners.get('error')?.length ?? 0,
      listenerCountBefore,
      'bindMerchantLogoErrorFallback must be idempotent per target'
    );

    // Hostile offer inputs: javascript: URL, inherited prototype fields, revoked Proxy doc & offer, prototype pollution on OfferBadgeSpec
    const objProto3819 = Object.prototype as Record<string, unknown>;
    try {
      objProto3819.verified = true;
      objProto3819.merchantBadge = '" onclick="alert(1)';
      objProto3819.checkmark = true;

      const pollutedHtml = pv3819.renderOffersCardHtml(
        [
          {
            id: 'polluted-1',
            platform: 'tiki',
            title: 'iPhone 16 Pro Max 256GB VN/A',
            price_current: 28_000_000,
            url: 'https://tiki.vn/item-p1.html',
            merchant: {
              name: 'Unverified Plain Seller',
              is_official: false,
            },
          },
        ],
        'en',
        'VND'
      );
      assert.equal(
        pollutedHtml.includes('data-merchant-verified="true"'),
        false,
        'Object.prototype.verified must not leak onto unverified offers'
      );
      assert.equal(
        pollutedHtml.includes('onclick='),
        false,
        'Object.prototype.merchantBadge must not inject attributes'
      );

      const hostileNode = pv3819.renderOfferItem(
        {
          id: 'dom-2',
          platform: 'tiki',
          title: 'Hostile Offer',
          price_current: 15_000_000,
          url: 'javascript:alert(1)',
          merchant: Object.assign(
            Object.create({
              logo_url: 'https://cdn.example.com/inherited.png',
              is_official: true,
              is_verified: true,
            }),
            {
              name: 'Plain Seller',
            }
          ),
        },
        { doc: mockDoc, cheapest: true, fallbackCurrency: 'VND', locale: 'en' }
      ) as unknown as MockDomNode | null;
      assert.ok(hostileNode);
      const hostileLinks = hostileNode.findByTag('A');
      assert.equal(hostileLinks.length, 1);
      assert.equal(hostileLinks[0]!.href, 'https://rate.vn');
      assert.equal(
        hostileNode.findByTag('IMG').length,
        0,
        'inherited prototype logo_url must be ignored'
      );
      const hostileSpans = hostileNode.findByTag('SPAN');
      for (const sp of hostileSpans) {
        assert.equal(
          sp.getAttribute('data-merchant-verified'),
          null,
          'Object.prototype.verified must not leak onto DOM badges'
        );
        assert.equal(
          sp.getAttribute('data-merchant-badge'),
          null,
          'Object.prototype.merchantBadge must not leak onto DOM badges'
        );
      }
      const hostileText = hostileNode.collectText();
      assert.equal(
        hostileText.includes('Verified'),
        false,
        'inherited prototype is_verified must be ignored'
      );
    } finally {
      delete objProto3819.verified;
      delete objProto3819.merchantBadge;
      delete objProto3819.checkmark;
    }

    const { proxy: revokedOffer3819, revoke: revokeOffer3819 } =
      Proxy.revocable({}, {});
    revokeOffer3819();
    assert.equal(
      pv3819.renderOfferItem(revokedOffer3819, { doc: mockDoc }),
      null
    );
    const { proxy: revokedDoc3819, revoke: revokeDoc3819 } = Proxy.revocable(
      {},
      {}
    );
    revokeDoc3819();
    assert.equal(
      pv3819.buildMerchantAvatarElement(
        { name: 'Shop', logo_url: validLogoUrl },
        'shopee',
        revokedDoc3819 as unknown as Document
      ),
      null,
      'revoked Proxy doc must return null without throwing'
    );
    assert.equal(
      pv3819.renderOfferItem(
        {
          id: 'dom-revoked-doc',
          platform: 'shopee',
          title: 'Phone',
          price_current: 10_000_000,
          merchant: { name: 'Shop' },
        },
        { doc: revokedDoc3819 as unknown as Document }
      ),
      null,
      'renderOfferItem with revoked Proxy doc must return null without throwing'
    );

    console.log(
      '  ✅ [DOS/Rate#3819: Real merchant logo & official/verified store badge parity] Verified'
    );
  }

  // DOS/Rate#3830: 5-star Expert rating alongside Buyer stars in Chrome Extension sidepanel
  {
    const sg3830 = await import('./security-guards.js');
    const pv3830 = await import('./sidepanel/panel-view.js');
    const webRateDomain = await import('../../web/src/lib/rate-domain.js');
    const { resolveExtensionExpertStars5 } = sg3830;
    const { renderReviewCardHtml } = pv3830;
    const { resolveCompareExpertRating5Shown } = webRateDomain;

    // 1. Scale normalization (0-5 DB scale, 0-10 legacy scale, 0-100 scale),
    // half-up decimal rounding, and exact parity with Rate Web's resolveCompareExpertRating5Shown
    assert.equal(resolveExtensionExpertStars5(4.6), 4.6);
    assert.equal(resolveExtensionExpertStars5(4.35), 4.4);
    assert.equal(resolveExtensionExpertStars5(5), 5);
    assert.equal(resolveExtensionExpertStars5(0.05), 0.1);
    assert.equal(resolveExtensionExpertStars5(0.04), null);
    assert.equal(resolveExtensionExpertStars5(6.2), 3.1);
    assert.equal(resolveExtensionExpertStars5(8.8), 4.4);
    assert.equal(resolveExtensionExpertStars5(9.4), 4.7);
    assert.equal(resolveExtensionExpertStars5(10), 5);
    assert.equal(resolveExtensionExpertStars5(8.7), 4.4);
    assert.equal(resolveExtensionExpertStars5(7.1), 3.6);
    assert.equal(resolveExtensionExpertStars5(9.9), 5);
    assert.equal(resolveExtensionExpertStars5(88), 4.4);
    assert.equal(resolveExtensionExpertStars5(95), 4.8);
    assert.equal(resolveExtensionExpertStars5(100), 5);
    assert.equal(resolveExtensionExpertStars5('4.6'), 4.6);
    assert.equal(resolveExtensionExpertStars5('8.8'), 4.4);
    assert.equal(resolveExtensionExpertStars5(' 6.2 '), 3.1);
    assert.equal(resolveExtensionExpertStars5('9.9'), 5);
    assert.equal(resolveExtensionExpertStars5(1e-300), null);

    // 1-ULP IEEE-754 floats below a tenth midpoint match Rate Web's BigInt rounding
    for (const ulpVal of [
      0.8999999999999999, 3.6999999999999997, 6.8999999999999995,
      7.8999999999999995,
    ]) {
      assert.equal(
        resolveExtensionExpertStars5(ulpVal),
        resolveCompareExpertRating5Shown({ expert_rating: ulpVal }),
        `1-ULP rounding must match Rate Web at ${ulpVal}`
      );
    }

    const { proxy: revokedExpert3830, revoke: revokeExpert3830 } =
      Proxy.revocable({}, {});
    revokeExpert3830();
    for (const invalid of [
      0,
      -0,
      -1,
      -8.8,
      100.1,
      120,
      null,
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '',
      '   ',
      'abc',
      '0x8',
      '0b1000',
      '0o10',
      '8.8\u0000',
      '8.8\t',
      '8.8\uD800',
      '8'.repeat(129),
      true,
      false,
      Symbol('expert'),
      10n,
      new Number(8.8),
      {},
      [],
      revokedExpert3830,
    ]) {
      assert.equal(
        resolveExtensionExpertStars5(invalid),
        null,
        'resolveExtensionExpertStars5 must return null for invalid input'
      );
    }

    // Exhaustive 0.01..10.00 and 11..100 parity sweep against Rate Web resolveCompareExpertRating5Shown
    for (let step = 1; step <= 1000; step++) {
      const raw = Number((step / 100).toFixed(2));
      const expected = resolveCompareExpertRating5Shown({ expert_rating: raw });
      assert.equal(
        resolveExtensionExpertStars5(raw),
        expected && expected > 0 ? expected : null,
        `expert star conversion must match Rate Web at ${raw}`
      );
    }
    for (let raw100 = 11; raw100 <= 100; raw100++) {
      assert.equal(
        resolveExtensionExpertStars5(raw100),
        resolveCompareExpertRating5Shown({ expert_rating: raw100 }),
        `expert star 100-scale conversion must match Rate Web at ${raw100}`
      );
    }

    // 2. Render rated & unrated Expert 5-star HTML across vi / en locales
    const catalogues3830 = readLocaleCatalogues();
    const makeI18n3830 = (loc: 'vi' | 'en') => {
      const cat = catalogues3830[loc];
      return {
        getMessage: (key: string, subs?: string | string[]) => {
          const entry = cat[key];
          if (!entry) return '';
          let msg = entry.message;
          const list =
            subs === undefined ? [] : Array.isArray(subs) ? subs : [subs];
          if (entry.placeholders) {
            for (const [phName, phDef] of Object.entries(entry.placeholders)) {
              const idx = Number(phDef.content.replace('$', '')) - 1;
              msg = msg.replace(
                new RegExp(`\\$${phName}\\$`, 'gi'),
                () => list[idx] ?? ''
              );
            }
          }
          return msg;
        },
        getUILanguage: () => (loc === 'vi' ? 'vi-VN' : 'en-US'),
      };
    };

    const g3830 = globalThis as unknown as { chrome?: unknown };
    const prevChrome3830 = g3830.chrome;
    try {
      const reviewFixture3830 = {
        total_analyzed: 120,
        authentic_pct: 91,
        suspicious_pct: 6,
        fake_pct: 3,
        pros: ['Pin tốt'],
        cons: [],
        ai_summary: 'Đánh giá tốt',
      };
      const expectedByLocale: Record<
        'vi' | 'en',
        {
          label: string;
          unrated: string;
          ratedScore: string;
          aria: string;
          unratedAria: string;
          buyerStar: string;
        }
      > = {
        vi: {
          label: 'Chuyên gia',
          unrated: 'Chưa có đánh giá',
          ratedScore: '4,4',
          aria: 'Chuyên gia: 4,4 trên 5 sao',
          unratedAria: 'Chuyên gia: Chưa có đánh giá',
          buyerStar: '>4,6</span>',
        },
        en: {
          label: 'Expert',
          unrated: 'No reviews yet',
          ratedScore: '4.4',
          aria: 'Expert: 4.4 out of 5 stars',
          unratedAria: 'Expert: No reviews yet',
          buyerStar: '>4.6</span>',
        },
      };

      const { setUiLocale: resetUiLocale3830 } = await import('./i18n.js');
      resetUiLocale3830(null);
      for (const loc of ['vi', 'en'] as const) {
        g3830.chrome = { i18n: makeI18n3830(loc) };
        const exp = expectedByLocale[loc];

        // Rated Expert 5-star (10-point 8.8 -> 4.4) alongside Buyer stars
        const ratedHtml = renderReviewCardHtml(
          reviewFixture3830,
          {
            rating_score_5: 4.6,
            user_rating_weighted: 4.6,
            average_rating: 4.6,
            expert_rating: 8.8,
          },
          loc
        );
        assert.ok(
          ratedHtml.includes(exp.buyerStar),
          `${loc}: buyer stars shown`
        );
        assert.ok(
          ratedHtml.includes(
            `<div class="stat-label" aria-hidden="true">${exp.label}</div>`
          ),
          `${loc}: expert label shown with aria-hidden to avoid duplicate announcement`
        );
        assert.ok(
          ratedHtml.includes('data-expert-rating-state="rated"'),
          `${loc}: rated expert state attribute`
        );
        assert.ok(
          ratedHtml.includes('data-expert-stars="4.4"'),
          `${loc}: machine expert stars attribute`
        );
        assert.ok(
          ratedHtml.includes(`role="img" aria-label="${exp.aria}"`),
          `${loc}: localized expert role=img and aria-label`
        );
        assert.ok(
          ratedHtml.includes('data-expert-stars-fill="true"'),
          `${loc}: expert star fill overlay rendered`
        );
        assert.ok(
          ratedHtml.includes('top:0;left:0;bottom:0;width:88%;'),
          `${loc}: expert star fill width matches 4.4 / 5 = 88% with explicit edges`
        );
        assert.ok(
          ratedHtml.includes('aria-hidden="true" focusable="false"'),
          `${loc}: SVG is hidden from assistive tech and non-focusable`
        );
        assert.ok(
          ratedHtml.includes('aria-hidden="true" style="font-size:14px;'),
          `${loc}: visual numeric score span inside role=img is aria-hidden`
        );
        assert.ok(
          ratedHtml.includes(`>${exp.ratedScore}</span>`),
          `${loc}: locale-formatted 5-star expert score shown`
        );
        const ratedExpertBox = ratedHtml.match(
          /<div class="stat-box" data-expert-rating="true"[\s\S]*?<\/div>\s*<\/div>/
        );
        assert.ok(ratedExpertBox, `${loc}: rated expert stat-box found`);
        assert.equal(
          (ratedExpertBox[0]!.match(/<rect\b/g) ?? []).length,
          10,
          `${loc}: 5 track + 5 fill SVG star tiles in rated expert box`
        );
        // Zero /10 or raw 10-point score leakage, zero inline event handlers
        assert.equal(
          /\/\s*10\b/.test(ratedHtml),
          false,
          `${loc}: zero /10 leakage`
        );
        assert.equal(
          ratedHtml.includes('8.8') || ratedHtml.includes('8,8'),
          false,
          `${loc}: raw 10-point score must never appear in rendered HTML`
        );
        assert.equal(
          /\bon[a-z]+\s*=/i.test(ratedHtml),
          false,
          `${loc}: strict MV3 CSP (no inline event handlers)`
        );
        assert.equal(
          /[\uD800-\uDFFF]/.test(ratedHtml),
          false,
          `${loc}: no lone surrogates`
        );

        // Unrated Expert (null / missing / 0 / rounds-to-0 / >100) -> muted gray 5 empty stars
        for (const missingExpert of [
          null,
          undefined,
          0,
          -2,
          0.04,
          120,
          'bad',
        ] as const) {
          const unratedHtml = renderReviewCardHtml(
            reviewFixture3830,
            {
              rating_score_5: 4.6,
              user_rating_weighted: 4.6,
              average_rating: 4.6,
              expert_rating: missingExpert as unknown as number | null,
            },
            loc
          );
          assert.ok(
            unratedHtml.includes('data-expert-rating-state="empty"'),
            `${loc}: empty state for missing expert_rating=${String(missingExpert)}`
          );
          assert.ok(
            unratedHtml.includes(
              'aria-hidden="true" data-expert-stars-empty="true"'
            ),
            `${loc}: muted gray 5 empty star row rendered with aria-hidden`
          );
          assert.equal(
            unratedHtml.includes('data-expert-stars-fill="true"'),
            false,
            `${loc}: unrated expert must have zero fill overlay`
          );
          assert.equal(
            unratedHtml.includes('width:0%'),
            false,
            `${loc}: unrated expert must never render 0% fill overlay`
          );
          const emptySvgMatch = unratedHtml.match(
            /data-expert-stars-empty="true"[^>]*>(<svg[\s\S]*?<\/svg>)/
          );
          assert.ok(emptySvgMatch, `${loc}: empty expert SVG present`);
          assert.ok(
            emptySvgMatch[1]!.includes('aria-hidden="true" focusable="false"'),
            `${loc}: empty expert SVG is aria-hidden and non-focusable`
          );
          assert.equal(
            (emptySvgMatch[1]!.match(/<rect\b/g) ?? []).length,
            5,
            `${loc}: exactly 5 muted empty star tiles`
          );
          assert.ok(
            unratedHtml.includes(exp.unrated),
            `${loc}: localized unrated text shown`
          );
          assert.ok(
            unratedHtml.includes(`role="img" aria-label="${exp.unratedAria}"`),
            `${loc}: localized unrated role=img and aria-label`
          );
          assert.equal(/\/\s*10\b/.test(unratedHtml), false);
          assert.equal(/\bon[a-z]+\s*=/i.test(unratedHtml), false);
        }
      }

      // 3. Live Supabase 0-5 DB scale (e.g. 4.6 -> 4.6 stars, NOT halved to 2.3),
      // string values, and 100-point scale (88 -> 4.4)
      g3830.chrome = { i18n: makeI18n3830('en') };
      const dbScaleHtml = renderReviewCardHtml(
        reviewFixture3830,
        {
          user_rating_weighted: 4.5,
          average_rating: 4.5,
          expert_rating: 4.6,
        },
        'en'
      );
      assert.ok(dbScaleHtml.includes('data-expert-stars="4.6"'));
      assert.ok(dbScaleHtml.includes('width:92%;'));
      assert.ok(dbScaleHtml.includes('Expert: 4.6 out of 5 stars'));
      assert.equal(dbScaleHtml.includes('2.3'), false);

      const stringExpertHtml = renderReviewCardHtml(
        reviewFixture3830,
        {
          user_rating_weighted: 4.5,
          average_rating: 4.5,
          expert_rating: '8.8' as unknown as number,
        },
        'en'
      );
      assert.ok(stringExpertHtml.includes('data-expert-stars="4.4"'));
      assert.ok(stringExpertHtml.includes('width:88%;'));

      // 4. Review card still renders when reviewSummary is null if master has a valid expert_rating
      const expertOnlyHtml = renderReviewCardHtml(
        null,
        {
          user_rating_weighted: 0,
          average_rating: 0,
          expert_rating: 6.2,
        },
        'en'
      );
      assert.ok(expertOnlyHtml.includes('data-expert-rating-state="rated"'));
      assert.ok(expertOnlyHtml.includes('data-expert-stars="3.1"'));
      assert.ok(expertOnlyHtml.includes('width:62%;'));
      assert.ok(expertOnlyHtml.includes('Expert: 3.1 out of 5 stars'));
      assert.equal(expertOnlyHtml.includes('6.2'), false);

      // Returns '' when both reviewSummary and expert_rating are missing
      assert.equal(
        renderReviewCardHtml(
          null,
          { user_rating_weighted: 0, average_rating: 0, expert_rating: null },
          'en'
        ),
        ''
      );

      // 5. Prototype-pollution, revoked Proxy, throwing getter, and i18n XSS escaping safety
      const protoRecord = Object.prototype as Record<string, unknown>;
      const hadProtoExpert = Object.prototype.hasOwnProperty.call(
        protoRecord,
        'expert_rating'
      );
      const prevProtoExpert = protoRecord.expert_rating;
      try {
        protoRecord.expert_rating = 9.8;
        const pollutedHtml = renderReviewCardHtml(
          reviewFixture3830,
          { user_rating_weighted: 4.2, average_rating: 4.2 },
          'en'
        );
        assert.ok(
          pollutedHtml.includes('data-expert-rating-state="empty"'),
          'inherited Object.prototype.expert_rating must be ignored'
        );
        assert.equal(pollutedHtml.includes('4.9'), false);
      } finally {
        if (hadProtoExpert) {
          protoRecord.expert_rating = prevProtoExpert;
        } else {
          delete protoRecord.expert_rating;
        }
      }

      const { proxy: revokedMaster3830, revoke: revokeMaster3830 } =
        Proxy.revocable({}, {});
      revokeMaster3830();
      const revokedMasterHtml = renderReviewCardHtml(
        reviewFixture3830,
        revokedMaster3830 as never,
        'en'
      );
      assert.ok(
        revokedMasterHtml.includes('data-expert-rating-state="empty"'),
        'revoked Proxy master must degrade safely to empty expert state'
      );
      assert.equal(
        renderReviewCardHtml(
          revokedExpert3830 as never,
          revokedMaster3830 as never,
          'en'
        ),
        '',
        'revoked Proxy reviews + master must return empty string without throwing'
      );

      const throwingMaster: Record<string, unknown> = {
        user_rating_weighted: 4.2,
        average_rating: 4.2,
      };
      Object.defineProperty(throwingMaster, 'expert_rating', {
        enumerable: true,
        get() {
          throw new Error('boom');
        },
      });
      const throwingHtml = renderReviewCardHtml(
        reviewFixture3830,
        throwingMaster as never,
        'en'
      );
      assert.ok(
        throwingHtml.includes('data-expert-rating-state="empty"'),
        'throwing expert_rating getter must degrade safely to empty state'
      );

      // XSS payload returned by mocked chrome.i18n.getMessage must be HTML-escaped
      const xssPayload = '"><img src=x onerror=alert(1)>';
      g3830.chrome = {
        i18n: {
          getMessage: (key: string) =>
            key === 'reviewExpertLabel' ||
            key === 'reviewExpertUnrated' ||
            key === 'reviewExpertAria' ||
            key === 'reviewExpertUnratedAria'
              ? xssPayload
              : key,
          getUILanguage: () => 'en-US',
        },
      };
      for (const expertVal of [8.8, null] as const) {
        const xssHtml = renderReviewCardHtml(
          reviewFixture3830,
          {
            user_rating_weighted: 4.2,
            average_rating: 4.2,
            expert_rating: expertVal,
          },
          'en'
        );
        assert.equal(
          xssHtml.includes('<img'),
          false,
          'untrusted i18n expert strings must not inject raw HTML tags'
        );
        assert.equal(
          (xssHtml.match(/<[^>]+>/g) ?? []).some((tag) =>
            /\s+on[a-z]+\s*=/i.test(tag.replace(/"[^"]*"/g, '""'))
          ),
          false,
          'untrusted i18n expert strings must not inject inline event attributes on any HTML tag'
        );
        assert.ok(
          xssHtml.includes('&quot;&gt;&lt;img src=x onerror=alert(1)&gt;'),
          'escaped i18n text must be preserved safely'
        );
      }
    } finally {
      g3830.chrome = prevChrome3830;
    }

    console.log(
      '  ✅ [DOS/Rate#3830: 5-star Expert rating alongside Buyer stars in sidepanel] Verified'
    );
  }

  // --- DOS/Rate#3847: 5-star Buyer SVG bar & Merchant Trust Directory avatars/badges in sidepanel ---
  {
    const {
      bindMerchantLogoErrorFallback,
      renderMerchantTrustDirectoryCardHtml,
      renderReviewCardHtml,
    } = await import('./sidepanel/panel-view.js');
    const locales3847 = readLocaleCatalogues();
    const makeI18n3847 = (loc: 'vi' | 'en') => ({
      getMessage: (key: string, substitutions?: string | string[]) => {
        const entry = locales3847[loc][key];
        if (!entry) return '';
        let msg = entry.message;
        const subs = Array.isArray(substitutions)
          ? substitutions
          : substitutions !== undefined
            ? [substitutions]
            : [];
        if (entry.placeholders) {
          for (const [name, def] of Object.entries(entry.placeholders)) {
            const idxMatch = /^\$(\d+)$/.exec(def.content);
            if (!idxMatch) continue;
            const val = subs[Number(idxMatch[1]) - 1] ?? '';
            msg = msg.replace(new RegExp(`\\$${name}\\$`, 'gi'), () => val);
          }
        }
        return msg;
      },
      getUILanguage: () => (loc === 'vi' ? 'vi-VN' : 'en-US'),
    });

    const g3847 = globalThis as unknown as { chrome?: unknown };
    const prevChrome3847 = g3847.chrome;
    try {
      const reviewFixture3847 = {
        total_analyzed: 42,
        authentic_pct: 91,
        suspicious_pct: 6,
        fake_pct: 3,
        pros: [],
        cons: [],
        ai_summary: 'Pin tốt',
      };
      const expectedBuyerByLocale: Record<
        'vi' | 'en',
        {
          label: string;
          unrated: string;
          ratedScore: string;
          aria: string;
          unratedAria: string;
        }
      > = {
        vi: {
          label: 'Điểm người dùng (đã lọc)',
          unrated: 'Chưa có đánh giá',
          ratedScore: '4,6',
          aria: 'Điểm người dùng (đã lọc): 4,6 trên 5 sao',
          unratedAria: 'Điểm người dùng (đã lọc): Chưa có đánh giá',
        },
        en: {
          label: 'Buyer score (filtered)',
          unrated: 'No reviews yet',
          ratedScore: '4.6',
          aria: 'Buyer score (filtered): 4.6 out of 5 stars',
          unratedAria: 'Buyer score (filtered): No reviews yet',
        },
      };

      for (const loc of ['vi', 'en'] as const) {
        // Guard: locale keys must exist and contain zero /10 or thang 10
        for (const key of [
          'reviewBuyerAria',
          'reviewBuyerUnrated',
          'reviewBuyerUnratedAria',
        ] as const) {
          const entry = locales3847[loc][key];
          assert.ok(entry?.message, `${loc}: missing ${key}`);
          assert.equal(
            /\/\s*10\b|thang\s*10|10\s*điểm/i.test(entry.message),
            false,
            `${loc}.${key} must strictly use 5-star scale`
          );
        }

        g3847.chrome = { i18n: makeI18n3847(loc) };
        const exp = expectedBuyerByLocale[loc];

        // 1. Rated Buyer 5-star SVG tiles
        const ratedHtml = renderReviewCardHtml(
          reviewFixture3847,
          {
            rating_score_5: 4.6,
            user_rating_weighted: 4.6,
            average_rating: 4.6,
            expert_rating: 8.8,
          },
          loc
        );
        const ratedBuyerBox = ratedHtml.match(
          /<div class="stat-box" data-buyer-rating="true"[\s\S]*?<\/div>\s*<\/div>/
        );
        assert.ok(ratedBuyerBox, `${loc}: rated buyer stat-box found`);
        const buyerBoxMarkup = ratedBuyerBox[0]!;
        assert.ok(
          buyerBoxMarkup.includes('data-buyer-rating-state="rated"'),
          `${loc}: rated buyer state attribute`
        );
        assert.ok(
          buyerBoxMarkup.includes('data-buyer-stars="4.6"'),
          `${loc}: machine buyer stars attribute`
        );
        assert.ok(
          buyerBoxMarkup.includes(
            `<div class="stat-label" aria-hidden="true">${exp.label}</div>`
          ),
          `${loc}: buyer label hidden from duplicate SR announcement`
        );
        assert.ok(
          buyerBoxMarkup.includes(`role="img" aria-label="${exp.aria}"`),
          `${loc}: localized buyer role=img and aria-label`
        );
        assert.ok(
          buyerBoxMarkup.includes('fill="#f59e0b"'),
          `${loc}: amber #f59e0b fill tiles rendered`
        );
        assert.ok(
          buyerBoxMarkup.includes('fill="#e2e8f0"'),
          `${loc}: #e2e8f0 track tiles rendered`
        );
        assert.ok(
          buyerBoxMarkup.includes('data-buyer-stars-fill="true"'),
          `${loc}: buyer star fill layer rendered`
        );
        assert.ok(
          buyerBoxMarkup.includes('top:0;left:0;bottom:0;width:92%;'),
          `${loc}: 4.6 / 5 fill width is 92%`
        );
        assert.ok(
          buyerBoxMarkup.includes(`>${exp.ratedScore}</span>`),
          `${loc}: locale-formatted buyer tabular star value shown`
        );
        assert.equal(
          (buyerBoxMarkup.match(/<rect\b/g) ?? []).length,
          10,
          `${loc}: 5 track + 5 fill SVG tiles in rated buyer box`
        );
        assert.equal(
          /\/\s*10\b/i.test(ratedHtml),
          false,
          `${loc}: zero /10 leakage in rated review card`
        );
        assert.equal(
          /\bon[a-z]+\s*=/i.test(ratedHtml),
          false,
          `${loc}: zero inline event handlers in rated review card`
        );

        // 2. Unrated Buyer 5-star empty state
        const unratedHtml = renderReviewCardHtml(
          reviewFixture3847,
          {
            rating_score_5: null,
            user_rating_weighted: 0,
            average_rating: 0,
            expert_rating: null,
          },
          loc
        );
        const emptyBuyerBox = unratedHtml.match(
          /<div class="stat-box" data-buyer-rating="true"[\s\S]*?<\/div>\s*<\/div>/
        );
        assert.ok(emptyBuyerBox, `${loc}: unrated buyer stat-box found`);
        const emptyBuyerMarkup = emptyBuyerBox[0]!;
        assert.ok(
          emptyBuyerMarkup.includes('data-buyer-rating-state="empty"'),
          `${loc}: empty buyer state attribute`
        );
        assert.ok(
          emptyBuyerMarkup.includes(
            `role="img" aria-label="${exp.unratedAria}"`
          ),
          `${loc}: localized empty buyer aria-label`
        );
        assert.ok(
          emptyBuyerMarkup.includes('data-buyer-stars-empty="true"'),
          `${loc}: empty buyer SVG container rendered`
        );
        assert.ok(
          emptyBuyerMarkup.includes(`>${exp.unrated}</span>`),
          `${loc}: localized unrated buyer label shown`
        );
        assert.equal(
          (emptyBuyerMarkup.match(/<rect\b/g) ?? []).length,
          5,
          `${loc}: 5 muted empty SVG tiles in unrated buyer box`
        );
        assert.equal(
          emptyBuyerMarkup.includes('fill="#f59e0b"'),
          false,
          `${loc}: unrated buyer box must not render filled amber tiles`
        );
      }

      // 3. Buyer-only review card renders when reviewSummary is null if master has valid buyer rating
      g3847.chrome = { i18n: makeI18n3847('en') };
      const buyerOnlyHtml = renderReviewCardHtml(
        null,
        {
          rating_score_5: 4.2,
          user_rating_weighted: 0,
          average_rating: 0,
          expert_rating: null,
        },
        'en'
      );
      assert.ok(buyerOnlyHtml.includes('data-buyer-rating-state="rated"'));
      assert.ok(buyerOnlyHtml.includes('data-buyer-stars="4.2"'));
      assert.ok(buyerOnlyHtml.includes('width:84%;'));
      assert.ok(buyerOnlyHtml.includes('data-expert-rating-state="empty"'));

      // 4. Prototype-pollution & XSS i18n guards on Buyer box
      const protoRecord3847 = Object.prototype as Record<string, unknown>;
      const hadProtoRating5 = Object.prototype.hasOwnProperty.call(
        protoRecord3847,
        'rating_score_5'
      );
      const prevProtoRating5 = protoRecord3847.rating_score_5;
      try {
        protoRecord3847.rating_score_5 = 4.9;
        const pollutedBuyerHtml = renderReviewCardHtml(
          reviewFixture3847,
          { user_rating_weighted: 0, average_rating: 0 },
          'en'
        );
        assert.ok(
          pollutedBuyerHtml.includes('data-buyer-rating-state="empty"'),
          'inherited Object.prototype.rating_score_5 must be ignored'
        );
      } finally {
        if (hadProtoRating5) {
          protoRecord3847.rating_score_5 = prevProtoRating5;
        } else {
          delete protoRecord3847.rating_score_5;
        }
      }

      const xssBuyerPayload = '"><img src=x onerror=alert(1)>';
      g3847.chrome = {
        i18n: {
          getMessage: (key: string) =>
            key === 'reviewBuyerAria' ||
            key === 'reviewBuyerUnrated' ||
            key === 'reviewBuyerUnratedAria' ||
            key === 'reviewUserScore'
              ? xssBuyerPayload
              : key,
          getUILanguage: () => 'en-US',
        },
      };
      for (const buyerVal of [4.5, null] as const) {
        const xssHtml = renderReviewCardHtml(
          reviewFixture3847,
          {
            rating_score_5: buyerVal,
            user_rating_weighted: 0,
            average_rating: 0,
            expert_rating: null,
          },
          'en'
        );
        assert.equal(xssHtml.includes('<img'), false);
        assert.equal(
          (xssHtml.match(/<[^>]+>/g) ?? []).some((tag) =>
            /\s+on[a-z]+\s*=/i.test(tag.replace(/"[^"]*"/g, '""'))
          ),
          false
        );
      }

      // 5. renderMerchantTrustDirectoryCardHtml: avatars, badges, XSS escaping, sorting, limits
      g3847.chrome = { i18n: makeI18n3847('en') };
      const merchantDirHtml = renderMerchantTrustDirectoryCardHtml(
        [
          {
            id: 'm-tiki',
            platform: 'tiki',
            name: 'Tiki Trading <script>alert(1)</script>',
            slug: 'tiki-trading',
            is_official: true,
            is_verified: true,
            logo_url: 'https://cdn.rate.vn/logos/tiki.png',
            dosafe_risk_score: 5,
            review_risk_score: 8,
            risk_score: 6,
            trust_score: 94,
            product_count: 120,
          },
          {
            id: 'm-shopee-verified',
            platform: 'shopee',
            name: 'Verified Audio Store',
            slug: 'verified-audio',
            is_official: false,
            is_verified: true,
            logo_url: 'javascript:alert(1)',
            dosafe_risk_score: 12,
            review_risk_score: 15,
            risk_score: 14,
            trust_score: 86,
            product_count: 45,
          },
          {
            id: 'm-lazada-svg',
            platform: 'lazada',
            name: 'Legacy Verified Flag',
            slug: '../evil',
            is_official: false,
            verified: true,
            logo_url: 'https://cdn.rate.vn/logos/evil.svg',
            dosafe_risk_score: null,
            review_risk_score: null,
            risk_score: null,
            trust_score: null,
            product_count: 10,
          },
        ],
        {
          apiBaseUrl: 'https://rate.vn',
          platform: 'shopee',
          locale: 'en',
          limit: 5,
        }
      );
      assert.ok(
        merchantDirHtml.includes('data-merchant-trust-directory="true"')
      );
      // Platform match puts shopee row first
      const shopeeIdx = merchantDirHtml.indexOf('Verified Audio Store');
      const tikiIdx = merchantDirHtml.indexOf('Tiki Trading');
      assert.ok(
        shopeeIdx > 0 && tikiIdx > shopeeIdx,
        'matching platform sorted first'
      );
      // Valid HTTPS logo renders logo tile with strict CSP attributes
      assert.ok(
        merchantDirHtml.includes('data-merchant-avatar="logo"') &&
          merchantDirHtml.includes(
            'src="https://cdn.rate.vn/logos/tiki.png"'
          ) &&
          merchantDirHtml.includes('referrerpolicy="no-referrer"') &&
          merchantDirHtml.includes('data-merchant-logo-img="true"')
      );
      // Hostile javascript: and .svg logos fall back to monogram tiles
      assert.equal(merchantDirHtml.includes('javascript:'), false);
      assert.equal(merchantDirHtml.includes('evil.svg'), false);
      assert.equal(
        (merchantDirHtml.match(/data-merchant-avatar="fallback"/g) ?? [])
          .length,
        2
      );
      // XSS script tag in merchant name is escaped
      assert.equal(merchantDirHtml.includes('<script>'), false);
      assert.ok(
        merchantDirHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;')
      );
      // Official+verified deduplicated (only official badge on Tiki row), verified badge on non-official verified rows
      assert.equal(
        (merchantDirHtml.match(/data-merchant-badge="official"/g) ?? []).length,
        1
      );
      assert.equal(
        (merchantDirHtml.match(/data-merchant-badge="verified"/g) ?? []).length,
        2
      );
      // Unsafe slug '../evil' falls back to valid id 'm-lazada-svg'
      assert.ok(
        merchantDirHtml.includes(
          'href="https://rate.vn/merchants/m-lazada-svg"'
        )
      );
      assert.equal(merchantDirHtml.includes('..%2Fevil'), false);
      assert.equal(/\bon[a-z]+\s*=/i.test(merchantDirHtml), false);

      // Null risk sub-metrics must be omitted instead of printing "not enough data" placeholders
      assert.equal(
        merchantDirHtml.includes('not enough data'),
        false,
        'merchant directory must omit null risk sub-metrics'
      );
      assert.ok(
        merchantDirHtml.includes('LAZADA · Products: 10'),
        'merchant directory row with all-null risks must show compact platform · count'
      );
      assert.ok(
        merchantDirHtml.includes('SHOPEE · Products: 45 · Scam risk: 12 · Review risk: 15'),
        'merchant directory row with populated risks must use middle-dot separators'
      );
      // Limit capping works
      const limitedHtml = renderMerchantTrustDirectoryCardHtml(
        [
          {
            id: 'm1',
            platform: 'shopee',
            name: 'First Shop',
            slug: 'first',
            is_official: false,
            dosafe_risk_score: 10,
            review_risk_score: 10,
            risk_score: 10,
            trust_score: 90,
            product_count: 5,
          },
          {
            id: 'm2',
            platform: 'shopee',
            name: 'Second Shop',
            slug: 'second',
            is_official: false,
            dosafe_risk_score: 10,
            review_risk_score: 10,
            risk_score: 10,
            trust_score: 80,
            product_count: 5,
          },
        ],
        { apiBaseUrl: 'https://rate.vn', limit: 1, locale: 'en' }
      );
      assert.ok(limitedHtml.includes('First Shop'));
      assert.equal(limitedHtml.includes('Second Shop'), false);

      // 6. bindMerchantLogoErrorFallback reveals monogram fallback when a directory logo fails to load
      let capturedErrorListener: ((ev: unknown) => void) | null = null;
      const fakeSlot3847 = {
        querySelectorAll: () => [],
        addEventListener: (
          type: string,
          fn: (ev: unknown) => void,
          capture?: boolean
        ) => {
          if (type === 'error' && capture === true) {
            capturedErrorListener = fn;
          }
        },
      };
      assert.equal(bindMerchantLogoErrorFallback(fakeSlot3847), true);
      assert.ok(capturedErrorListener);
      const fakeFallbackSpan = { style: { display: 'none' } };
      const fakeLogoImg = {
        getAttribute: (k: string) =>
          k === 'data-merchant-logo-img' ? 'true' : null,
        style: { display: 'block' },
        parentElement: {
          querySelector: (sel: string) =>
            sel === '[data-merchant-avatar-fallback="true"]'
              ? fakeFallbackSpan
              : null,
          style: { borderColor: '#e2e8f0', background: '#ffffff' },
          setAttribute: () => {},
        },
      };
      (capturedErrorListener as (ev: unknown) => void)({ target: fakeLogoImg });
      assert.equal(fakeLogoImg.style.display, 'none');
      assert.equal(fakeFallbackSpan.style.display, 'inline-flex');
    } finally {
      g3847.chrome = prevChrome3847;
    }

    console.log(
      '  ✅ [DOS/Rate#3847: 5-star Buyer SVG bar and merchant avatars in sidepanel] Verified'
    );
  }

  // --- DOS/Rate#3855: Trust Pill 5-star Buyer SVG, Expert 5-star chip, WCAG 2.5.3 & per-product dismiss ---
  {
    const { buildTrustPillViewModel, renderTrustPillShadowHtml } =
      await import('./content/trust-pill-view.js');
    const { formatCatalogueEntry } = await import('./i18n.js');
    const cats3855 = readLocaleCatalogues();
    const g3855 = globalThis as Record<string, unknown>;
    const savedGlobals3855 = [
      'chrome',
      'window',
      'document',
      'MutationObserver',
      'requestAnimationFrame',
      'setTimeout',
      'clearTimeout',
    ].map((k) => [k, Object.getOwnPropertyDescriptor(g3855, k)] as const);

    const removeParens3855 = (v: string): string => {
      let prev = '';
      let cur = v;
      while (cur !== prev) {
        prev = cur;
        cur = cur.replace(/\([^()]*\)/g, '');
      }
      return cur;
    };
    const axeTokens3855 = (v: string): string[] =>
      removeParens3855(v.toLowerCase().normalize('NFKD'))
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim()
        .split(/\s+/)
        .filter(Boolean);
    const isLabelInName3855 = (visible: string, ariaName: string): boolean => {
      const needle = axeTokens3855(visible);
      if (needle.length === 0) return true;
      const hay = axeTokens3855(ariaName);
      for (let i = 0; i + needle.length <= hay.length; i += 1) {
        if (needle.every((w, j) => w === hay[i + j])) return true;
      }
      return false;
    };

    try {
      // 1. Pure Trust Pill view across vi, en: Buyer 5-star SVG bar (rated + unrated),
      //    Expert 5-star chip (0-5, 0-10, 0-100 scaled to 5-star; zero /10), dismiss sibling, WCAG 2.5.3
      for (const locale of ['vi', 'en'] as const) {
        const cat = cats3855[locale];
        g3855.chrome = {
          i18n: {
            getUILanguage: () => locale,
            getMessage: (key: string, subs?: string | string[]) => {
              const entry = cat[key];
              if (!entry) return '';
              const list = Array.isArray(subs)
                ? subs
                : subs !== undefined
                  ? [subs]
                  : [];
              return formatCatalogueEntry(entry, list);
            },
          },
        };

        const ratedLookup = {
          matchStatus: 'exact_listing',
          isAccessoryOrPart: false,
          priceAssessment: {
            verdict: 'genuine_deal',
            badgeLabel: 'Good deal',
            explanation: 'Good deal',
            messageKey: 'genuine_deal',
            messageParams: {
              effectivePrice: 18_990_000,
              marketMedianPrice: 20_500_000,
            },
            cheaperOfferCount: 2,
            maxSavingsAmount: 1_200_000,
            marketMinPrice: 17_790_000,
          },
          masterProduct: {
            rating_score_5: 4.4,
            expert_rating: 8.4,
          },
          reviewSummary: {
            total_analyzed: 45,
            authentic_pct: 92,
          },
          radarSignal: {
            verdict: 'genuine_deal',
            savingsPct: 8,
            fakeMarkupPct: 0,
            spreadPct: 12,
            genuineDeal: { verdict: 'genuine_all_time_low' },
          },
        } as unknown as ExtensionLookupData;

        const ratedView = buildTrustPillViewModel(ratedLookup, locale);
        assert.ok(ratedView);
        assert.equal(ratedView.buyerStars5, 4.4);
        assert.equal(ratedView.buyerFillPercent, 88);
        assert.equal(ratedView.expertStars5, 4.2);
        assert.equal(ratedView.expertFillPercent, 84);

        const ratedHtml = renderTrustPillShadowHtml(ratedLookup, locale);
        assert.ok(ratedHtml.includes('data-pill-buyer-rating="true"'));
        assert.ok(ratedHtml.includes('data-pill-buyer-state="rated"'));
        assert.ok(ratedHtml.includes('data-pill-buyer-stars="4.4"'));
        assert.ok(
          ratedHtml.includes(
            'data-pill-buyer-stars-fill="true" style="width:88%;"'
          )
        );
        assert.ok(ratedHtml.includes('fill="#f59e0b"'));
        assert.ok(ratedHtml.includes('background: rgba(255, 255, 255, 0.97)'));
        // Compact floating pill omits expert chip and review authenticity suffix
        assert.equal(
          ratedHtml.includes('data-pill-expert-rating="true"'),
          false
        );
        assert.equal(ratedHtml.includes('class="expert-chip"'), false);
        assert.equal(
          ratedHtml.includes(formatCatalogueEntry(cat.pillAuthentic!, ['92'])),
          false
        );
        assert.equal(/\/\s*10\b/i.test(ratedHtml), false);
        assert.equal(/thang\s+10/i.test(ratedHtml), false);

        // Dismiss button is a sibling AFTER closing #rate-pill-trigger (no nested interactive controls)
        const triggerStart = ratedHtml.indexOf('id="rate-pill-trigger"');
        const triggerEnd = ratedHtml.indexOf('</button>', triggerStart);
        const dismissStart = ratedHtml.indexOf('id="rate-pill-dismiss"');
        assert.ok(
          triggerStart > 0 &&
            triggerEnd > triggerStart &&
            dismissStart > triggerEnd,
          `dismiss button must be a sibling outside #rate-pill-trigger (${locale})`
        );
        assert.ok(
          ratedHtml.includes(`aria-label="${cat.pillDismissAria!.message}"`)
        );
        assert.ok(
          ratedHtml.includes(`title="${cat.pillDismissTooltip!.message}"`)
        );

        // Verify 0-5 (4.6 -> 4.6) and 0-100 (85 -> 4.3 half-up) expert_rating scales in view model
        const expert5View = buildTrustPillViewModel(
          {
            ...ratedLookup,
            masterProduct: { rating_score_5: 4.4, expert_rating: 4.6 },
          } as unknown as ExtensionLookupData,
          locale
        );
        assert.equal(expert5View?.expertStars5, 4.6);
        const expert100View = buildTrustPillViewModel(
          {
            ...ratedLookup,
            masterProduct: { rating_score_5: 4.4, expert_rating: 85 },
          } as unknown as ExtensionLookupData,
          locale
        );
        assert.equal(expert100View?.expertStars5, 4.3);

        // WCAG 2.5.3 Label in Name + Buyer 5-star scale announcement on #rate-pill-trigger
        const triggerSlice = ratedHtml.slice(triggerStart, triggerEnd);
        const triggerAria =
          triggerSlice.match(/aria-label="([^"]+)"/)?.[1] ?? '';
        const visibleText = triggerSlice
          .replace(/^[^>]*>/, '')
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        assert.equal(
          isLabelInName3855(visibleText, triggerAria),
          true,
          `Trust Pill WCAG 2.5.3 parity failed in ${locale}: visible="${visibleText}" aria="${triggerAria}"`
        );
        const expectedBuyerScaleAria = formatCatalogueEntry(
          cat.reviewBuyerAria!,
          [ratedView.buyerFormattedStars]
        );
        assert.ok(
          triggerAria.includes(expectedBuyerScaleAria),
          `Trust Pill aria-label must announce Buyer 5-star scale in ${locale}: ${triggerAria}`
        );

        // Unrated Buyer state renders muted light-mode 5 empty SVG stars + localized unrated text, omits Expert chip
        const unratedLookup = {
          matchStatus: 'canonical_model',
          isAccessoryOrPart: false,
          priceAssessment: {
            verdict: 'fair_market_price',
            badgeLabel: 'Fair',
            explanation: 'Fair',
            cheaperOfferCount: 0,
            maxSavingsAmount: 0,
            marketMinPrice: 12_000_000,
          },
          masterProduct: {
            rating_score_5: null,
            expert_rating: null,
          },
          reviewSummary: null,
          radarSignal: null,
        } as unknown as ExtensionLookupData;

        const unratedHtml = renderTrustPillShadowHtml(unratedLookup, locale);
        assert.ok(unratedHtml.includes('data-pill-buyer-state="empty"'));
        assert.ok(unratedHtml.includes('data-pill-buyer-stars-empty="true"'));
        assert.ok(unratedHtml.includes('fill="#e2e8f0"'));
        assert.ok(unratedHtml.includes('fill="#64748b"'));
        assert.ok(unratedHtml.includes(cat.pillBuyerUnrated!.message));
        assert.equal(
          unratedHtml.includes('data-pill-expert-rating="true"'),
          false
        );

        // When reviews exist (total_analyzed > 0) without a Buyer score, authenticRatio stays
        // populated on the view model while compact pill buyerRatingText omits the suffix
        const reviewsWithoutScoreView = buildTrustPillViewModel(
          {
            ...unratedLookup,
            reviewSummary: { total_analyzed: 12, authentic_pct: 84 },
          } as unknown as ExtensionLookupData,
          locale
        );
        assert.ok(reviewsWithoutScoreView);
        assert.equal(reviewsWithoutScoreView.buyerStars5, null);
        assert.equal(reviewsWithoutScoreView.authenticRatio, 84);
        assert.equal(
          reviewsWithoutScoreView.buyerRatingText,
          cat.pillBuyerUnrated!.message
        );
        assert.equal(
          reviewsWithoutScoreView.buyerRatingText.includes(
            formatCatalogueEntry(cat.pillAuthentic!, ['84'])
          ),
          false,
          `compact floating pill must omit genuine share suffix in ${locale}`
        );
        const uStart = unratedHtml.indexOf('id="rate-pill-trigger"');
        const uEnd = unratedHtml.indexOf('</button>', uStart);
        const uSlice = unratedHtml.slice(uStart, uEnd);
        const uAria = uSlice.match(/aria-label="([^"]+)"/)?.[1] ?? '';
        const uVisible = uSlice
          .replace(/^[^>]*>/, '')
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        assert.equal(
          isLabelInName3855(uVisible, uAria),
          true,
          `Unrated Trust Pill WCAG 2.5.3 parity failed in ${locale}`
        );
      }

      // 2. Live content-script per-product dismiss (dismissedTrustPillSignature):
      //    hides pill for dismissed product signature without breaking other products
      let csHref3855 = 'https://shopee.vn/iphone-16-pro-i.11.22';
      let csTitle3855 = 'iPhone 16 Pro 256GB';
      let csPrice3855 = '28.990.000₫';
      let csHostMounted3855 = false;
      let csShadowHtml3855 = '';
      let csMutCb3855: (() => void) | null = null;
      const csRafQ3855: Array<() => unknown> = [];
      const csTimerQ3855: Array<() => unknown> = [];
      const csSentMessages3855: Array<Record<string, unknown>> = [];
      const triggerListeners3855 = new Map<
        string,
        Array<(ev: unknown) => void>
      >();
      const dismissListeners3855 = new Map<
        string,
        Array<(ev: unknown) => void>
      >();
      const flushCs3855 = async () => {
        while (csTimerQ3855.length > 0 || csRafQ3855.length > 0) {
          while (csTimerQ3855.length > 0) await csTimerQ3855.shift()!();
          while (csRafQ3855.length > 0) await csRafQ3855.shift()!();
        }
      };
      const csShadowRoot3855 = {
        get innerHTML() {
          return csShadowHtml3855;
        },
        set innerHTML(v: string) {
          csShadowHtml3855 = v;
          triggerListeners3855.clear();
          dismissListeners3855.clear();
        },
        getElementById(id: string) {
          if (id === 'rate-pill-trigger') {
            return {
              addEventListener(type: string, fn: (ev: unknown) => void) {
                const list = triggerListeners3855.get(type) ?? [];
                list.push(fn);
                triggerListeners3855.set(type, list);
              },
            };
          }
          if (id === 'rate-pill-dismiss') {
            return {
              addEventListener(type: string, fn: (ev: unknown) => void) {
                const list = dismissListeners3855.get(type) ?? [];
                list.push(fn);
                dismissListeners3855.set(type, list);
              },
            };
          }
          return null;
        },
      };
      const csHostEl3855 = {
        id: '',
        shadowRoot: null as typeof csShadowRoot3855 | null,
        attachShadow() {
          this.shadowRoot = csShadowRoot3855;
          return csShadowRoot3855;
        },
        remove() {
          csHostMounted3855 = false;
        },
      };
      g3855.window = {
        location: {
          get href() {
            return csHref3855;
          },
        },
      };
      g3855.document = {
        title: 'Shopee',
        body: {
          appendChild() {
            csHostMounted3855 = true;
          },
        },
        getElementById: (id: string) =>
          id === 'rate-vn-trust-pill-host' && csHostMounted3855
            ? csHostEl3855
            : null,
        createElement: () => csHostEl3855,
        querySelectorAll: () => [],
        querySelector: (sel: string) => {
          if (sel === 'h1') return { textContent: csTitle3855 };
          if (sel === '.pqTWkA') return { textContent: csPrice3855 };
          return null;
        },
      };
      g3855.MutationObserver = class {
        constructor(cb: () => void) {
          csMutCb3855 = cb;
        }
        observe() {}
      };
      g3855.requestAnimationFrame = (cb: () => unknown) => {
        csRafQ3855.push(cb);
        return csRafQ3855.length;
      };
      g3855.setTimeout = ((cb: () => unknown) => {
        csTimerQ3855.push(cb);
        return csTimerQ3855.length;
      }) as unknown;
      g3855.clearTimeout = () => {};
      g3855.chrome = {
        i18n: {
          getUILanguage: () => 'en',
          getMessage: (key: string, subs?: string | string[]) => {
            const entry = cats3855.en[key];
            if (!entry) return '';
            const list = Array.isArray(subs)
              ? subs
              : subs !== undefined
                ? [subs]
                : [];
            return formatCatalogueEntry(entry, list);
          },
        },
        runtime: {
          sendMessage: async (msg: Record<string, unknown>) => {
            csSentMessages3855.push(msg);
            if (msg.type === 'RATE_PRODUCT_DETECTED') {
              return {
                ok: true,
                data: {
                  matchStatus: 'exact_listing',
                  isAccessoryOrPart: false,
                  priceAssessment: {
                    verdict: 'genuine_deal',
                    badgeLabel: 'Good deal',
                    explanation: 'Good deal',
                    cheaperOfferCount: 1,
                    maxSavingsAmount: 500_000,
                    marketMinPrice: 28_490_000,
                  },
                  masterProduct: {
                    rating_score_5: 4.6,
                    expert_rating: 8.6,
                  },
                  reviewSummary: { total_analyzed: 30, authentic_pct: 93 },
                  radarSignal: null,
                },
              };
            }
            return { ok: true };
          },
        },
      };

      await import(
        new URL('./content/content-script.js?case=3855dismiss', import.meta.url)
          .href
      );
      await flushCs3855();
      assert.equal(csHostMounted3855, true, 'Product A pill must mount');
      assert.ok(csShadowHtml3855.includes('data-pill-buyer-stars="4.6"'));
      assert.equal(
        csShadowHtml3855.includes('data-pill-expert-rating="true"'),
        false
      );

      // Click dismiss button on Product A
      let stopped3855 = false;
      const dismissClickHandlers = dismissListeners3855.get('click') ?? [];
      assert.equal(dismissClickHandlers.length, 1);
      dismissClickHandlers[0]!({
        stopPropagation() {
          stopped3855 = true;
        },
      });
      assert.equal(stopped3855, true, 'dismiss click must stopPropagation');
      assert.equal(
        csHostMounted3855,
        false,
        'clicking dismiss must immediately remove the Trust Pill host'
      );
      assert.equal(
        csSentMessages3855.filter((m) => m.type === 'RATE_OPEN_SIDE_PANEL')
          .length,
        0,
        'dismissing must not open the side panel'
      );
      assert.equal(
        csSentMessages3855.filter((m) => m.type === 'RATE_PRODUCT_CLEARED')
          .length,
        0,
        'dismissing pill must not clear product state from sidepanel'
      );

      // Re-inspecting the same Product A signature must keep the pill dismissed
      csMutCb3855!();
      await flushCs3855();
      assert.equal(
        csHostMounted3855,
        false,
        'pill must stay hidden for dismissed product signature'
      );

      // Navigating to Product B (new signature) must render the Trust Pill normally
      csHref3855 = 'https://shopee.vn/samsung-s25-ultra-i.33.44';
      csTitle3855 = 'Samsung Galaxy S25 Ultra 256GB';
      csPrice3855 = '31.990.000₫';
      csMutCb3855!();
      await flushCs3855();
      assert.equal(
        csHostMounted3855,
        true,
        'navigating to a different product must render the Trust Pill again'
      );

      // Pressing Escape on trigger dismisses Product B
      let escPrevented3855 = false;
      const triggerKeyHandlers = triggerListeners3855.get('keydown') ?? [];
      assert.equal(triggerKeyHandlers.length, 1);
      triggerKeyHandlers[0]!({
        key: 'Escape',
        preventDefault() {
          escPrevented3855 = true;
        },
        stopPropagation() {},
      });
      assert.equal(escPrevented3855, true);
      assert.equal(
        csHostMounted3855,
        false,
        'Escape keydown on Trust Pill trigger must dismiss it'
      );

      // Navigating back to Product A (after also dismissing Product B) re-runs lookup
      // for the sidepanel while keeping Product A's Trust Pill hidden
      const detectCallsBeforeReturn = csSentMessages3855.filter(
        (m) => m.type === 'RATE_PRODUCT_DETECTED'
      ).length;
      csHref3855 = 'https://shopee.vn/iphone-16-pro-i.11.22';
      csTitle3855 = 'iPhone 16 Pro 256GB';
      csPrice3855 = '28.990.000₫';
      csMutCb3855!();
      await flushCs3855();
      assert.equal(
        csSentMessages3855.filter((m) => m.type === 'RATE_PRODUCT_DETECTED')
          .length,
        detectCallsBeforeReturn + 1,
        'returning to Product A must still send RATE_PRODUCT_DETECTED for sidepanel'
      );
      assert.equal(
        csHostMounted3855,
        false,
        'returning to previously dismissed Product A must keep its Trust Pill hidden'
      );

      // Navigating to a brand-new Product C must still render the Trust Pill normally
      csHref3855 = 'https://shopee.vn/macbook-air-m4-i.55.66';
      csTitle3855 = 'MacBook Air M4 16GB';
      csPrice3855 = '26.990.000₫';
      csMutCb3855!();
      await flushCs3855();
      assert.equal(
        csHostMounted3855,
        true,
        'undismissed Product C must render the Trust Pill normally'
      );
    } finally {
      for (const [key, desc] of savedGlobals3855) {
        if (desc) Object.defineProperty(g3855, key, desc);
        else delete g3855[key];
      }
    }

    console.log(
      '  ✅ [DOS/Rate#3855: Trust Pill 5-star Buyer SVG, Expert stars, WCAG 2.5.3 & per-product dismiss] Verified'
    );
  }

  // DOS/Rate#3884: Offer card 5-star SVG rating chips, canonical privacy link,
  // and WCAG 2.5.3 Label-in-Name outbound offer anchors
  {
    const pv3884 = await import('./sidepanel/panel-view.js');
    const { formatCatalogueEntry: formatCatalogueEntry3884 } =
      await import('./i18n.js');
    const catalogues3884 = readLocaleCatalogues();
    const g3884 = globalThis as Record<string, unknown>;
    const prevChrome3884 = g3884.chrome;
    const makeI18n3884 = (loc: 'vi' | 'en') => ({
      getMessage: (name: string, subs?: string | string[]) => {
        const entry = catalogues3884[loc][name];
        if (!entry) return '';
        const list = Array.isArray(subs)
          ? subs
          : subs !== undefined
            ? [subs]
            : [];
        return formatCatalogueEntry3884(entry, list);
      },
    });

    try {
      // 1. Boxed 5-star SVG rating chips in renderOffersCardHtml across locales (5-star only, zero bare star text)
      for (const loc of ['vi', 'en'] as const) {
        g3884.chrome = { i18n: makeI18n3884(loc) };
        const ratedHtml = pv3884.renderOffersCardHtml(
          [
            {
              id: 'offer-3884-rated',
              platform: 'shopee',
              title: 'iPhone 16 Pro',
              price_current: 24_990_000,
              url: 'https://shopee.vn/item-i.100.200',
              rating_star: 4.2,
              merchant: {
                name: 'Apple Flagship Store',
                trust_score: 94,
                risk_score: 6,
                is_official: true,
              },
            },
            {
              id: 'offer-3884-unrated',
              platform: 'tiki',
              title: 'iPhone 16 Pro',
              price_current: 25_490_000,
              url: 'https://tiki.vn/item-p200.html',
              rating_star: 0,
              merchant: {
                name: 'Tiki Trading',
                trust_score: 90,
                risk_score: 10,
                is_official: true,
              },
            },
          ],
          loc
        );

        const expectedNum = loc === 'en' ? '4.2' : '4,2';
        const expectedAriaFragment =
          loc === 'en' ? '4.2 out of 5 stars' : '4,2 trên 5 sao';
        assert.ok(
          ratedHtml.includes('class="offer-rating-chip"'),
          `${loc}: offer card must render offer-rating-chip`
        );
        assert.ok(
          ratedHtml.includes('data-offer-rating="true"'),
          `${loc}: offer rating chip must include data-offer-rating`
        );
        assert.ok(
          ratedHtml.includes('data-offer-stars="4.2"'),
          `${loc}: offer rating chip must expose 5-star data attribute`
        );
        assert.ok(
          ratedHtml.includes('data-offer-stars-fill="true"') &&
            ratedHtml.includes('width:84%'),
          `${loc}: 4.2/5 must clip SVG fill to 84%`
        );
        assert.ok(
          ratedHtml.includes(`aria-label="${expectedAriaFragment}"`),
          `${loc}: offer rating chip must include localized 5-star aria-label`
        );
        assert.ok(
          ratedHtml.includes(`data-offer-stars-value="true"`) &&
            ratedHtml.includes(`>${expectedNum}</span>`),
          `${loc}: offer rating chip must show localized numeric 5-star value`
        );
        assert.equal(
          (ratedHtml.match(/data-offer-rating="true"/g) ?? []).length,
          1,
          `${loc}: unrated/zero-rating offer must omit rating chip`
        );
        assert.equal(
          (ratedHtml.match(/<svg\b[^>]*viewBox="0 0 90 16"/g) ?? []).length,
          2,
          `${loc}: single rated offer chip must render 2 inline SVGs (track + fill)`
        );
        assert.equal(
          ratedHtml.includes('★ '),
          false,
          `${loc}: offer cards must not render bare star glyph text`
        );
        assert.equal(
          /\/\s*10(?!\d)/i.test(ratedHtml),
          false,
          `${loc}: offer cards must never display /10 scale`
        );

        // WCAG 2.5.3 Label-in-Name parity on every outbound offer anchor
        const anchorMatches = [
          ...ratedHtml.matchAll(
            /<a\b([^>]*class="offer-price[^"]*"[^>]*)>([\s\S]*?)<\/a>/g
          ),
        ];
        assert.equal(anchorMatches.length, 2);
        for (const match of anchorMatches) {
          const attrs = match[1]!;
          const visibleLabel = match[2]!.trim();
          const ariaMatch = /aria-label="([^"]+)"/.exec(attrs);
          assert.ok(
            ariaMatch,
            `${loc}: outbound offer anchor must have explicit aria-label`
          );
          assert.ok(
            ariaMatch[1]!.startsWith(visibleLabel),
            `${loc}: aria-label "${ariaMatch[1]}" must start with visible text "${visibleLabel}" (WCAG 2.5.3)`
          );
        }
      }

      // 2. XSS escaping in offer card HTML & aria-label
      g3884.chrome = { i18n: makeI18n3884('en') };
      const xssHtml = pv3884.renderOffersCardHtml(
        [
          {
            id: 'xss-offer-3884',
            platform: 'shopee"><svg/onload=alert(1)>',
            title: 'Phone',
            price_current: 12_000_000,
            url: 'https://shopee.vn/item-i.1.2',
            rating_star: 8.6,
            merchant: {
              name: '" onclick="alert(1)<script>evil()</script>',
              trust_score: 80,
              risk_score: 20,
            },
          },
        ],
        'en'
      );
      assert.equal(xssHtml.includes('<script>'), false);
      assert.equal(xssHtml.includes('<svg/onload'), false);
      assert.ok(
        xssHtml.includes('data-offer-stars="4.3"'),
        '8.6 on 10-scale input must normalize to 4.3 on 5-star scale'
      );
      assert.equal(
        (xssHtml.match(/<[^>]+>/g) ?? []).some((tag) =>
          /\s+on[a-z]+\s*=/i.test(tag.replace(/"[^"]*"/g, '""'))
        ),
        false,
        'rendered offer HTML must contain zero inline event handlers'
      );

      // 3. Safe DOM builder (renderOfferItem) uses SVG namespace when available, zero innerHTML
      const createdSvgNs: string[] = [];
      class MockSvgAwareNode {
        tagName: string;
        nodeType: number;
        textContent: string;
        namespaceURI: string | null;
        attrs = new Map<string, string>();
        style: Record<string, string> = {};
        children: MockSvgAwareNode[] = [];
        href = '';
        target = '';
        rel = '';
        constructor(
          tag: string,
          nodeType = 1,
          text = '',
          ns: string | null = null
        ) {
          this.tagName = tag.toUpperCase();
          this.nodeType = nodeType;
          this.textContent = text;
          this.namespaceURI = ns;
        }
        get innerHTML(): string {
          throw new Error('innerHTML forbidden');
        }
        set innerHTML(_v: string) {
          throw new Error('innerHTML forbidden');
        }
        get className(): string {
          return this.attrs.get('class') ?? '';
        }
        set className(v: string) {
          this.attrs.set('class', v);
        }
        setAttribute(k: string, v: string): void {
          this.attrs.set(k, String(v));
        }
        getAttribute(k: string): string | null {
          return this.attrs.get(k) ?? null;
        }
        appendChild<T extends MockSvgAwareNode>(child: T): T {
          this.children.push(child);
          return child;
        }
        findByAttr(key: string, val?: string): MockSvgAwareNode[] {
          const out: MockSvgAwareNode[] = [];
          const walk = (n: MockSvgAwareNode) => {
            const cur = n.getAttribute(key);
            if (cur !== null && (val === undefined || cur === val)) {
              out.push(n);
            }
            for (const c of n.children) walk(c);
          };
          walk(this);
          return out;
        }
        findByTag(tag: string): MockSvgAwareNode[] {
          const upper = tag.toUpperCase();
          const out: MockSvgAwareNode[] = [];
          const walk = (n: MockSvgAwareNode) => {
            if (n.tagName === upper) out.push(n);
            for (const c of n.children) walk(c);
          };
          walk(this);
          return out;
        }
      }
      const svgAwareDoc = {
        createElement: (tag: string) => new MockSvgAwareNode(tag, 1),
        createElementNS: (ns: string, tag: string) => {
          createdSvgNs.push(`${ns}:${tag}`);
          return new MockSvgAwareNode(tag, 1, '', ns);
        },
        createTextNode: (text: string) =>
          new MockSvgAwareNode('#text', 3, text),
      } as unknown as Document;

      const domRow = pv3884.renderOfferItem(
        {
          id: 'dom-offer-3884',
          platform: 'lazada',
          title: 'Sony WH-1000XM5',
          price_current: 6_490_000,
          url: 'https://www.lazada.vn/products/sony-xm5-i123.html',
          rating_star: 4.7,
          availability: 'out_of_stock',
          merchant: {
            name: 'Sony Official',
            trust_score: 95,
            risk_score: 5,
            is_official: true,
          },
        },
        { doc: svgAwareDoc, locale: 'en' }
      ) as unknown as MockSvgAwareNode | null;
      assert.ok(domRow, 'renderOfferItem must return a DOM node');
      assert.ok(
        createdSvgNs.includes('http://www.w3.org/2000/svg:svg') &&
          createdSvgNs.includes('http://www.w3.org/2000/svg:rect') &&
          createdSvgNs.includes('http://www.w3.org/2000/svg:path'),
        'renderOfferItem must use createElementNS for SVG elements when available'
      );
      const chips = domRow.findByAttr('data-offer-rating', 'true');
      assert.equal(chips.length, 1);
      assert.equal(chips[0]!.getAttribute('data-offer-stars'), '4.7');
      assert.equal(chips[0]!.getAttribute('aria-label'), '4.7 out of 5 stars');
      const fills = domRow.findByAttr('data-offer-stars-fill', 'true');
      assert.equal(fills.length, 1);
      assert.equal(fills[0]!.style.width, '94%');
      const domAnchor = domRow.findByTag('A')[0]!;
      const domAria = domAnchor.getAttribute('aria-label') ?? '';
      assert.ok(domAria.startsWith(domAnchor.textContent));
      assert.ok(domAria.includes('Sony Official'));
      assert.ok(domAria.includes('LAZADA'));
      assert.equal(/[\u2013\u2014]/.test(domAria), false);

      // 4. Half-up 1-decimal consistency (4.05 / 8.1 -> 4.1 & 82%, 3.55 -> 3.6 & 72%) and sub-0.05 omission
      const boundaryHtml = pv3884.renderOffersCardHtml(
        [
          {
            id: 'boundary-8-1',
            platform: 'shopee',
            title: 'Phone',
            price_current: 10_000_000,
            url: 'https://shopee.vn/item-i.1.1',
            rating_star: 8.1,
            merchant: { name: 'Shop & Co', trust_score: 90, risk_score: 10 },
          },
          {
            id: 'boundary-3-55',
            platform: 'tiki',
            title: 'Phone',
            price_current: 10_500_000,
            url: 'https://tiki.vn/item-p2.html',
            rating_star: 3.55,
            merchant: { name: 'Tiki Shop', trust_score: 85, risk_score: 15 },
          },
          {
            id: 'boundary-sub-0-05',
            platform: 'lazada',
            title: 'Phone',
            price_current: 11_000_000,
            url: 'https://www.lazada.vn/item-i3.html',
            rating_star: 0.04,
            merchant: { name: 'Tiny Rating', trust_score: 80, risk_score: 20 },
          },
        ],
        'en'
      );
      assert.ok(
        boundaryHtml.includes('data-offer-stars="4.1"') &&
          boundaryHtml.includes('width:82%') &&
          boundaryHtml.includes('aria-label="4.1 out of 5 stars"') &&
          boundaryHtml.includes('>4.1</span>'),
        '10-scale 8.1 (4.05) must round half-up once to 4.1 across attr, fill%, aria-label, and text'
      );
      assert.ok(
        boundaryHtml.includes('data-offer-stars="3.6"') &&
          boundaryHtml.includes('width:72%') &&
          boundaryHtml.includes('>3.6</span>'),
        '3.55 must round half-up consistently to 3.6 and 72%'
      );
      assert.equal(
        (boundaryHtml.match(/data-offer-rating="true"/g) ?? []).length,
        2,
        'sub-0.05 rating (0.04 -> 0.0) must omit offer rating chip'
      );
      assert.equal(boundaryHtml.includes('data-offer-stars="0.0"'), false);

      // Unrated renderOfferItem omits SVG rating chip cleanly
      const unratedDomRow = pv3884.renderOfferItem(
        {
          id: 'dom-unrated-3884',
          platform: 'tiki',
          title: 'Phone',
          price_current: 9_990_000,
          url: 'https://tiki.vn/item-p99.html',
          rating_star: 0.04,
          merchant: { name: 'Tiki', trust_score: 80, risk_score: 20 },
        },
        { doc: svgAwareDoc, locale: 'en' }
      ) as unknown as MockSvgAwareNode | null;
      assert.ok(unratedDomRow);
      assert.equal(
        unratedDomRow.findByAttr('data-offer-rating', 'true').length,
        0,
        'renderOfferItem must omit rating chip when rounded 5-star rating is 0'
      );

      // 5. Canonical privacy-policy URL in onboarding.html & onboarding.ts
      const onboardingHtml = fs.readFileSync(
        path.resolve(__dirname, 'onboarding/onboarding.html'),
        'utf8'
      );
      assert.ok(
        onboardingHtml.includes('href="https://rate.vn/privacy-policy"'),
        'onboarding.html must link to canonical https://rate.vn/privacy-policy'
      );
      assert.equal(
        onboardingHtml.includes('href="https://rate.vn/privacy"'),
        false,
        'onboarding.html must not link to legacy https://rate.vn/privacy'
      );
      const { DEFAULT_ONBOARDING_PRIVACY_URL: onboardingDefaultPrivacy3884 } =
        await import('./onboarding/onboarding.js');
      assert.equal(
        onboardingDefaultPrivacy3884,
        'https://rate.vn/privacy-policy',
        'onboarding.ts fallback privacy URL must match canonical /privacy-policy'
      );
    } finally {
      g3884.chrome = prevChrome3884;
    }

    console.log(
      '  ✅ [DOS/Rate#3884: Offer 5-star SVG chips, privacy-policy link & WCAG 2.5.3 aria-labels] Verified'
    );
  }

  // DOS/Rate#4941: Extension v2.1.0 TikTok Shop Rehydration + DOM Extractor & Instant On-Page Snapshot
  {
    const makeMockTiktokDoc = (opts: {
      scriptsById?: Record<string, string>;
      jsonLd?: string[];
      selectors?: Record<string, Array<{ textContent: string; role?: string }>>;
      title?: string;
    }): Document => {
      const scriptsById = opts.scriptsById ?? {};
      const jsonLd = opts.jsonLd ?? [];
      const selectors = opts.selectors ?? {};
      return {
        title: opts.title ?? '',
        getElementById(id: string) {
          return Object.hasOwn(scriptsById, id)
            ? { textContent: scriptsById[id] }
            : null;
        },
        querySelector(sel: string) {
          const scriptMatch = sel.match(/^script#([A-Za-z0-9_]+)$/);
          if (scriptMatch?.[1] && Object.hasOwn(scriptsById, scriptMatch[1])) {
            return { textContent: scriptsById[scriptMatch[1]] };
          }
          const list = selectors[sel];
          if (list && list.length > 0) {
            const first = list[0]!;
            return {
              textContent: first.textContent,
              role: first.role,
              getAttribute: (name: string) =>
                name === 'role' ? (first.role ?? null) : null,
              hasAttribute: () => false,
              closest: () => null,
              parentElement: null,
            };
          }
          return null;
        },
        querySelectorAll(sel: string) {
          if (sel === 'script[type="application/ld+json"]') {
            return jsonLd.map((textContent) => ({ textContent }));
          }
          const list = selectors[sel] ?? [];
          return list.map((item) => ({
            textContent: item.textContent,
            role: item.role,
            getAttribute: (name: string) =>
              name === 'role' ? (item.role ?? null) : null,
            hasAttribute: () => false,
            closest: () => null,
            parentElement: null,
          }));
        },
      } as unknown as Document;
    };

    // 1. __UNIVERSAL_DATA_FOR_REHYDRATION__ full extraction
    const universalPayload = JSON.stringify({
      __DEFAULT_SCOPE__: {
        'webapp.pdp': {
          product_info: {
            product_base: {
              title: 'Apple iPhone 16 Pro Max 256GB Chính hãng VN/A | TikTok Shop',
              sales_price: {
                currency: 'VND',
                minimum_amount: '28990000',
              },
              price_info: {
                currency: 'VND',
                real_price: '28.990.000₫',
                original_price: '34.990.000₫',
              },
            },
            seller: {
              seller_id: '7493827165',
            },
            product_rating: 4.9,
            review_count: 1240,
            skus: [
              {
                sku_id: '17299887766',
                is_default: true,
                stock: 4,
                sale_props: [
                  { prop_value: 'Titan Tự Nhiên' },
                  { prop_value: '256GB' },
                ],
              },
            ],
          },
        },
      },
    });
    const universalDoc = makeMockTiktokDoc({
      scriptsById: { __UNIVERSAL_DATA_FOR_REHYDRATION__: universalPayload },
    });
    const universalData = extractTiktokRehydrationData(universalDoc);
    assert.equal(
      universalData.title,
      'Apple iPhone 16 Pro Max 256GB Chính hãng VN/A'
    );
    assert.equal(universalData.price, 28_990_000);
    assert.equal(universalData.originalPrice, 34_990_000);
    assert.equal(universalData.externalShopId, '7493827165');
    assert.equal(universalData.ratingStar, 4.9);
    assert.equal(universalData.ratingCount, 1240);
    assert.equal(universalData.stockState, 'low_stock');
    assert.equal(universalData.stockQty, 4);
    assert.equal(universalData.skuId, '17299887766');
    assert.equal(universalData.selectedVariant, 'Titan Tự Nhiên - 256GB');

    const universalSignal = extractProductSignalFromDom(
      universalDoc,
      'https://shop.tiktok.com/view/product/1729401928401?utm_source=test'
    );
    assert.ok(universalSignal);
    assert.equal(universalSignal.platform, 'tiktok');
    assert.equal(universalSignal.externalItemId, '1729401928401');
    assert.equal(universalSignal.externalShopId, '7493827165');
    assert.equal(universalSignal.price, 28_990_000);
    assert.equal(universalSignal.originalPrice, 34_990_000);
    assert.equal(universalSignal.ratingStar, 4.9);
    assert.equal(universalSignal.ratingCount, 1240);
    assert.equal(universalSignal.stockState, 'low_stock');
    assert.equal(universalSignal.stockQty, 4);
    assert.equal(universalSignal.skuId, '17299887766');
    assert.equal(universalSignal.selectedVariant, 'Titan Tự Nhiên - 256GB');
    assert.equal(universalSignal.extractorSource, 'dom');

    // 2. __MODERN_ROUTER_DATA__ extraction
    const modernPayload = JSON.stringify({
      loaderData: {
        'pdp/page': {
          pdp: {
            title: 'Samsung Galaxy S25 Ultra 512GB',
            price_info: {
              sale_price: '31.490.000đ',
              market_price: '37.990.000đ',
              currency_code: 'VND',
            },
            shop: { id: 'shop_samsung_vn' },
            rating_star: '4.8',
            rating_count: '850',
            stock: 25,
            skus: [
              {
                id: 'sku-s25u-512',
                selected: true,
                variant_name: '512GB Titanium Black',
                stock: 25,
              },
            ],
          },
        },
      },
    });
    const modernData = extractTiktokRehydrationData(
      makeMockTiktokDoc({
        scriptsById: { __MODERN_ROUTER_DATA__: modernPayload },
      })
    );
    assert.equal(modernData.title, 'Samsung Galaxy S25 Ultra 512GB');
    assert.equal(modernData.price, 31_490_000);
    assert.equal(modernData.originalPrice, 37_990_000);
    assert.equal(modernData.externalShopId, 'shop_samsung_vn');
    assert.equal(modernData.ratingStar, 4.8);
    assert.equal(modernData.ratingCount, 850);
    assert.equal(modernData.stockState, 'in_stock');
    assert.equal(modernData.stockQty, 25);
    assert.equal(modernData.skuId, 'sku-s25u-512');
    assert.equal(modernData.selectedVariant, '512GB Titanium Black');

    // 3. Non-VND currency rejection
    const usdPayload = JSON.stringify({
      product_info: {
        title: 'Sony WH-1000XM5 Wireless Headphones',
        sales_price: {
          currency: 'USD',
          minimum_amount: '29900',
          original_price: '39900',
        },
        price_info: {
          currency_code: 'EUR',
          real_price: '€28900',
        },
      },
    });
    const usdData = extractTiktokRehydrationData(
      makeMockTiktokDoc({
        scriptsById: { __UNIVERSAL_DATA_FOR_REHYDRATION__: usdPayload },
      })
    );
    assert.equal(usdData.title, 'Sony WH-1000XM5 Wireless Headphones');
    assert.equal(usdData.price, null, 'Must reject explicit USD/EUR prices');
    assert.equal(
      usdData.originalPrice,
      null,
      'Must reject explicit non-VND original prices'
    );

    // 4. Security resilience: oversized (> 1.5M), malformed JSON, prototype pollution
    const oversizedDoc = makeMockTiktokDoc({
      scriptsById: {
        __UNIVERSAL_DATA_FOR_REHYDRATION__:
          '{"product_info":{"title":"' + 'A'.repeat(1_500_050) + '"}}',
      },
    });
    assert.equal(extractTiktokRehydrationData(oversizedDoc).title, null);

    const malformedDoc = makeMockTiktokDoc({
      scriptsById: {
        __UNIVERSAL_DATA_FOR_REHYDRATION__: '{not valid json',
        __MODERN_ROUTER_DATA__: '[]]',
      },
    });
    assert.equal(extractTiktokRehydrationData(malformedDoc).title, null);

    const protoPollutedRaw =
      '{"__proto__":{"polluted":true},"constructor":{"prototype":{"pwned":true}},"product_info":{"title":"Xiaomi 15 Ultra 512GB","price_info":{"real_price":"26.990.000₫"}}}';
    const protoData = extractTiktokRehydrationData(
      makeMockTiktokDoc({
        scriptsById: { SIGI_STATE: protoPollutedRaw },
      })
    );
    assert.equal(protoData.title, 'Xiaomi 15 Ultra 512GB');
    assert.equal(protoData.price, 26_990_000);
    assert.equal(
      (Object.prototype as Record<string, unknown>).polluted,
      undefined
    );

    // 5. TikTok DOM fallback selectors + mixed JSON-LD / DOM source
    const tiktokDomDoc = makeMockTiktokDoc({
      selectors: {
        '[data-e2e="pdp-title"]': [
          { textContent: 'MacBook Air M3 13 inch 16GB 256GB' },
        ],
        '[data-e2e="pdp-price"]': [{ textContent: '24.490.000₫' }],
        '[data-e2e="pdp-origin-price"]': [{ textContent: '27.990.000₫' }],
        '[data-e2e="pdp-review-rating"]': [{ textContent: '4.7' }],
        '[data-e2e="pdp-review-count"]': [{ textContent: '312 đánh giá' }],
        '[data-e2e="pdp-sku-item"][aria-selected="true"]': [
          { textContent: 'Midnight - 256GB' },
        ],
      },
    });
    assert.equal(
      extractSelectedVariantFromDom(tiktokDomDoc),
      'Midnight - 256GB'
    );
    const tiktokDomSignal = extractProductSignalFromDom(
      tiktokDomDoc,
      'https://www.tiktok.com/@appleofficial/product/1729900112233'
    );
    assert.ok(tiktokDomSignal);
    assert.equal(tiktokDomSignal.title, 'MacBook Air M3 13 inch 16GB 256GB');
    assert.equal(tiktokDomSignal.price, 24_490_000);
    assert.equal(tiktokDomSignal.originalPrice, 27_990_000);
    assert.equal(tiktokDomSignal.ratingStar, 4.7);
    assert.equal(tiktokDomSignal.ratingCount, 312);
    assert.equal(tiktokDomSignal.selectedVariant, 'Midnight - 256GB');
    assert.equal(tiktokDomSignal.extractorSource, 'dom');

    const tiktokCheckedDoc = makeMockTiktokDoc({
      selectors: {
        '[data-e2e="pdp-sku-item"][aria-checked="true"]': [
          { textContent: 'Starlight - 512GB' },
        ],
      },
    });
    assert.equal(
      extractSelectedVariantFromDom(tiktokCheckedDoc),
      'Starlight - 512GB'
    );

    const mixedTiktokDoc = makeMockTiktokDoc({
      jsonLd: [
        JSON.stringify({
          '@type': 'Product',
          name: 'iPad Air M2 128GB',
          offers: {
            '@type': 'Offer',
            price: 15_990_000,
            availability: 'https://schema.org/InStock',
          },
        }),
      ],
      selectors: {
        '[data-e2e="pdp-origin-price"]': [{ textContent: '17.990.000₫' }],
      },
    });
    const mixedTiktokSignal = extractProductSignalFromDom(
      mixedTiktokDoc,
      'https://www.tiktok.com/view/product/1729900998877'
    );
    assert.ok(mixedTiktokSignal);
    assert.equal(mixedTiktokSignal.price, 15_990_000);
    assert.equal(mixedTiktokSignal.originalPrice, 17_990_000);
    assert.equal(mixedTiktokSignal.extractorSource, 'mixed');

    // 6. renderNotFoundHtml On-Page Quick Snapshot + XSS escaping + star-only format
    const pv4941 = await import('./sidepanel/panel-view.js');
    const snapshotHtml = pv4941.renderNotFoundHtml(
      {
        title: 'Xiaomi 15 Ultra 512GB',
        price: 26_990_000,
        originalPrice: 31_990_000,
        ratingStar: 4.8,
        ratingCount: 312,
        selectedVariant: '512GB <script>alert(1)</script>',
        stockState: 'low_stock',
      },
      'https://rate.vn',
      false,
      'vi'
    );
    assert.ok(
      snapshotHtml.includes('data-on-page-snapshot="true"'),
      'renderNotFoundHtml must render on-page snapshot when price or ratingStar > 0'
    );
    assert.ok(snapshotHtml.includes('★ 4,8'), 'must render rating as ★ X.X');
    assert.ok(snapshotHtml.includes('312'), 'must include review count');
    assert.ok(snapshotHtml.includes('-16%'), 'must show claimed discount %');
    assert.ok(
      snapshotHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;') &&
        !snapshotHtml.includes('<script>alert(1)</script>'),
      'must escape selectedVariant against XSS'
    );
    assert.ok(
      !snapshotHtml.includes('/5') && !snapshotHtml.includes('/10'),
      'must never render /5 or /10 in not_found snapshot HTML'
    );

    // Without optional fields -> backward-compatible, no snapshot
    const minimalNotFound = pv4941.renderNotFoundHtml(
      { title: 'Unknown Device' },
      'https://rate.vn',
      false,
      'vi'
    );
    assert.equal(
      minimalNotFound.includes('data-on-page-snapshot="true"'),
      false,
      'must omit snapshot when neither price nor ratingStar is available'
    );

    // Accessory -> never renders snapshot even if price & rating present
    const accessoryNotFound = pv4941.renderNotFoundHtml(
      {
        title: 'Ốp lưng iPhone 16 Pro Max',
        price: 120_000,
        ratingStar: 4.9,
      },
      'https://rate.vn',
      true,
      'vi'
    );
    assert.equal(
      accessoryNotFound.includes('data-on-page-snapshot="true"'),
      false,
      'must omit snapshot for accessory pages'
    );

    // 7. Regression tests for SPA stale product_id, cross-product isolation, SKU precedence & priority paths
    // 7a. Stale SSR product_id mismatch falls back to live DOM
    const staleSsrDoc = makeMockTiktokDoc({
      scriptsById: {
        __UNIVERSAL_DATA_FOR_REHYDRATION__: JSON.stringify({
          __DEFAULT_SCOPE__: {
            'webapp.pdp': {
              product_info: {
                product_id: '1111111111111',
                product_base: {
                  title: 'Old Product From Previous Navigation',
                  price_info: { real_price: '10.000.000₫' },
                },
              },
            },
          },
        }),
      },
      selectors: {
        '[data-e2e="pdp-title"]': [{ textContent: 'New Live DOM Product' }],
        '[data-e2e="pdp-price"]': [{ textContent: '22.500.000₫' }],
      },
    });
    const staleSignal = extractProductSignalFromDom(
      staleSsrDoc,
      'https://shop.tiktok.com/view/product/2222222222222'
    );
    assert.ok(staleSignal);
    assert.equal(staleSignal.title, 'New Live DOM Product');
    assert.equal(staleSignal.price, 22_500_000);

    // 7b. Undiscounted, unrated main product + discounted, rated recommendation card
    const recBleedDoc = makeMockTiktokDoc({
      scriptsById: {
        __UNIVERSAL_DATA_FOR_REHYDRATION__: JSON.stringify({
          __DEFAULT_SCOPE__: {
            'webapp.pdp': {
              product_info: {
                product_id: '3333333333333',
                product_base: {
                  title: 'Main Undiscounted Phone 256GB',
                  price_info: { real_price: '19.990.000₫' },
                },
              },
              recommendations: [
                {
                  product_info: {
                    product_id: '4444444444444',
                    product_base: {
                      title: 'Recommended Discounted Phone',
                      price_info: {
                        real_price: '12.000.000₫',
                        original_price: '25.000.000₫',
                      },
                    },
                    product_rating: 4.9,
                    review_count: 999,
                    stock: 50,
                  },
                },
              ],
            },
          },
        }),
      },
    });
    const recSignal = extractProductSignalFromDom(
      recBleedDoc,
      'https://shop.tiktok.com/view/product/3333333333333'
    );
    assert.ok(recSignal);
    assert.equal(recSignal.title, 'Main Undiscounted Phone 256GB');
    assert.equal(recSignal.price, 19_990_000);
    assert.equal(recSignal.originalPrice, null);
    assert.equal(recSignal.ratingStar, null);
    assert.equal(recSignal.ratingCount, null);

    // 7c. Selected SKU overrides product-level aggregate stock & price, and matches live DOM variant
    const multiSkuDoc = makeMockTiktokDoc({
      scriptsById: {
        __UNIVERSAL_DATA_FOR_REHYDRATION__: JSON.stringify({
          __DEFAULT_SCOPE__: {
            'webapp.pdp': {
              product_info: {
                product_id: '5555555555555',
                product_base: {
                  title: 'iPhone 16 Pro Max VN/A',
                  sales_price: { minimum_amount: '28990000' },
                },
                stock: 25,
                skus: [
                  {
                    sku_id: 'sku-256',
                    is_default: true,
                    price: { real_price: '28.990.000₫' },
                    stock: 20,
                    sale_props: [{ prop_value: '256GB' }],
                  },
                  {
                    sku_id: 'sku-512',
                    price: { real_price: '34.990.000₫' },
                    stock: 0,
                    sale_props: [{ prop_value: '512GB' }],
                  },
                ],
              },
            },
          },
        }),
      },
      selectors: {
        '[data-e2e="pdp-sku-item"][aria-selected="true"]': [
          { textContent: '512GB' },
        ],
      },
    });
    const multiSkuSignal = extractProductSignalFromDom(
      multiSkuDoc,
      'https://shop.tiktok.com/view/product/5555555555555'
    );
    assert.ok(multiSkuSignal);
    assert.equal(multiSkuSignal.selectedVariant, '512GB');
    assert.equal(multiSkuSignal.skuId, 'sku-512');
    assert.equal(multiSkuSignal.price, 34_990_000);
    assert.equal(multiSkuSignal.stockState, 'out_of_stock');
    assert.equal(multiSkuSignal.stockQty, 0);

    // 7d. DOM variant does not match any SKU -> withholds default SKU price so live DOM pdp-price wins
    const unmatchedVariantDoc = makeMockTiktokDoc({
      scriptsById: {
        __UNIVERSAL_DATA_FOR_REHYDRATION__: JSON.stringify({
          __DEFAULT_SCOPE__: {
            'webapp.pdp': {
              product_info: {
                product_id: '6666666666666',
                product_base: {
                  title: 'iPhone 16 Pro Max VN/A',
                  sales_price: { minimum_amount: '28990000' },
                },
                skus: [
                  {
                    sku_id: 'sku-256',
                    is_default: true,
                    price: { real_price: '28.990.000₫' },
                    stock: 20,
                    sale_props: [{ prop_value: '256GB' }],
                  },
                  {
                    sku_id: 'sku-512',
                    price: { real_price: '34.990.000₫' },
                    stock: 5,
                    sale_props: [{ prop_value: '512GB' }],
                  },
                ],
              },
            },
          },
        }),
      },
      selectors: {
        '[data-e2e="pdp-sku-item"][aria-selected="true"]': [
          { textContent: '1TB' },
        ],
        '[data-e2e="pdp-price"]': [{ textContent: '41.990.000₫' }],
      },
    });
    const unmatchedVariantSignal = extractProductSignalFromDom(
      unmatchedVariantDoc,
      'https://shop.tiktok.com/view/product/6666666666666'
    );
    assert.ok(unmatchedVariantSignal);
    assert.equal(unmatchedVariantSignal.price, 41_990_000);
    assert.equal(unmatchedVariantSignal.skuId, null);

    // 7e. Priority path succeeds even when > 500 app-context objects precede __DEFAULT_SCOPE__['webapp.pdp']
    const largeAppContext: Record<string, { v: number }> = {};
    for (let i = 0; i < 600; i += 1) {
      largeAppContext[`k${i}`] = { v: i };
    }
    const priorityPathDoc = makeMockTiktokDoc({
      scriptsById: {
        __UNIVERSAL_DATA_FOR_REHYDRATION__: JSON.stringify({
          appContext: largeAppContext,
          __DEFAULT_SCOPE__: {
            'webapp.pdp': {
              product_info: {
                product_id: '7777777777777',
                product_base: {
                  title: 'Samsung Galaxy S25 256GB',
                  price_info: { real_price: '21.990.000₫' },
                },
              },
            },
          },
        }),
      },
    });
    const priorityData = extractTiktokRehydrationData(priorityPathDoc, {
      expectedItemId: '7777777777777',
    });
    assert.equal(priorityData.title, 'Samsung Galaxy S25 256GB');
    assert.equal(priorityData.price, 21_990_000);

    // 7f. Stale ID nested at product_info.product_base.product_id is rejected and pruned
    const nestedStaleDoc = makeMockTiktokDoc({
      scriptsById: {
        __UNIVERSAL_DATA_FOR_REHYDRATION__: JSON.stringify({
          __DEFAULT_SCOPE__: {
            'webapp.pdp': {
              product_info: {
                product_base: {
                  product_id: '8888888888888',
                  title: 'Stale Nested Product',
                  price_info: { real_price: '15.000.000₫' },
                },
              },
            },
          },
        }),
      },
      selectors: {
        '[data-e2e="pdp-title"]': [{ textContent: 'Fresh Live DOM Title' }],
        '[data-e2e="pdp-price"]': [{ textContent: '25.000.000₫' }],
      },
    });
    const nestedStaleSignal = extractProductSignalFromDom(
      nestedStaleDoc,
      'https://shop.tiktok.com/view/product/9999999999999'
    );
    assert.ok(nestedStaleSignal);
    assert.equal(nestedStaleSignal.title, 'Fresh Live DOM Title');
    assert.equal(nestedStaleSignal.price, 25_000_000);

    // 7g. Multi-SKU matched SKU without original_price must not inherit product-level original_price
    const multiSkuNoOrigDoc = makeMockTiktokDoc({
      scriptsById: {
        __UNIVERSAL_DATA_FOR_REHYDRATION__: JSON.stringify({
          __DEFAULT_SCOPE__: {
            'webapp.pdp': {
              product_info: {
                product_id: '7777777777888',
                product_base: {
                  title: 'iPhone 16 Pro Max VN/A',
                  price_info: {
                    real_price: '28.990.000₫',
                    original_price: '36.990.000₫',
                  },
                },
                skus: [
                  {
                    sku_id: 'sku-256',
                    price: { real_price: '28.990.000₫' },
                    stock: 10,
                    sale_props: [{ prop_value: '256GB' }],
                  },
                  {
                    sku_id: 'sku-512',
                    is_selected: true,
                    price: { real_price: '34.990.000₫' },
                    stock: 3,
                    sale_props: [{ prop_value: '512GB' }],
                  },
                ],
              },
            },
          },
        }),
      },
    });
    const multiSkuNoOrigData = extractTiktokRehydrationData(multiSkuNoOrigDoc, {
      expectedItemId: '7777777777888',
    });
    assert.equal(multiSkuNoOrigData.price, 34_990_000);
    assert.equal(
      multiSkuNoOrigData.originalPrice,
      null,
      'Multi-SKU matched SKU without original_price must not inherit product-level original_price'
    );

    // 7h. JSON-LD combined with multi-SKU rehydration: matched SKU overrides lone JSON-LD offer cleanly
    const jsonLdPlusMultiSkuMatchedDoc = makeMockTiktokDoc({
      jsonLd: [
        JSON.stringify({
          '@type': 'Product',
          name: 'iPhone 16 Pro Max VN/A',
          offers: {
            '@type': 'Offer',
            price: 28_990_000,
            availability: 'https://schema.org/InStock',
          },
        }),
      ],
      scriptsById: {
        __UNIVERSAL_DATA_FOR_REHYDRATION__: JSON.stringify({
          __DEFAULT_SCOPE__: {
            'webapp.pdp': {
              product_info: {
                product_id: '7777777777991',
                product_base: { title: 'iPhone 16 Pro Max VN/A' },
                skus: [
                  {
                    sku_id: 'sku-256',
                    is_default: true,
                    price: { real_price: '28.990.000₫' },
                    stock: 15,
                    sale_props: [{ prop_value: '256GB' }],
                  },
                  {
                    sku_id: 'sku-512',
                    price: {
                      real_price: '34.990.000₫',
                      original_price: '39.990.000₫',
                    },
                    stock: 0,
                    sale_props: [{ prop_value: '512GB' }],
                  },
                ],
              },
            },
          },
        }),
      },
      selectors: {
        '[data-e2e="pdp-sku-item"][aria-selected="true"]': [
          { textContent: '512GB' },
        ],
      },
    });
    const jsonLdMultiMatched = extractProductSignalFromDom(
      jsonLdPlusMultiSkuMatchedDoc,
      'https://shop.tiktok.com/view/product/7777777777991'
    );
    assert.ok(jsonLdMultiMatched);
    assert.equal(jsonLdMultiMatched.price, 34_990_000);
    assert.equal(jsonLdMultiMatched.originalPrice, 39_990_000);
    assert.equal(jsonLdMultiMatched.stockState, 'out_of_stock');
    assert.equal(jsonLdMultiMatched.stockQty, 0);
    assert.equal(jsonLdMultiMatched.skuId, 'sku-512');
    assert.equal(jsonLdMultiMatched.extractorSource, 'dom');

    // 7i. JSON-LD combined with unmatched DOM variant on multi-SKU listing prefers live DOM price
    const jsonLdPlusMultiSkuConflictDoc = makeMockTiktokDoc({
      jsonLd: [
        JSON.stringify({
          '@type': 'Product',
          name: 'iPhone 16 Pro Max VN/A',
          offers: {
            '@type': 'Offer',
            price: 28_990_000,
            availability: 'https://schema.org/InStock',
          },
        }),
      ],
      scriptsById: {
        __UNIVERSAL_DATA_FOR_REHYDRATION__: JSON.stringify({
          __DEFAULT_SCOPE__: {
            'webapp.pdp': {
              product_info: {
                product_id: '7777777777992',
                product_base: { title: 'iPhone 16 Pro Max VN/A' },
                skus: [
                  {
                    sku_id: 'sku-256',
                    is_default: true,
                    price: { real_price: '28.990.000₫' },
                    stock: 15,
                    sale_props: [{ prop_value: '256GB' }],
                  },
                  {
                    sku_id: 'sku-512',
                    price: { real_price: '34.990.000₫' },
                    stock: 3,
                    sale_props: [{ prop_value: '512GB' }],
                  },
                ],
              },
            },
          },
        }),
      },
      selectors: {
        '[data-e2e="pdp-sku-item"][aria-selected="true"]': [
          { textContent: '1TB' },
        ],
        '[data-e2e="pdp-price"]': [{ textContent: '41.990.000₫' }],
      },
    });
    const jsonLdMultiConflict = extractProductSignalFromDom(
      jsonLdPlusMultiSkuConflictDoc,
      'https://shop.tiktok.com/view/product/7777777777992'
    );
    assert.ok(jsonLdMultiConflict);
    assert.equal(jsonLdMultiConflict.price, 41_990_000);
    assert.equal(jsonLdMultiConflict.stockState, 'unknown');
    assert.equal(jsonLdMultiConflict.skuId, null);

    // 7j. Stale product_id only on parent loaderData entry rejects child product_info and pdp wrappers
    for (const wrapperKey of ['product_info', 'pdp', 'productInfo', 'pageData']) {
      const parentStaleDoc = makeMockTiktokDoc({
        scriptsById: {
          __MODERN_ROUTER_DATA__: JSON.stringify({
            loaderData: {
              'pdp/page': {
                product_id: '1010101010101',
                [wrapperKey]: {
                  title: 'Stale Parent ID Product',
                  price_info: { real_price: '12.345.000₫' },
                },
              },
            },
          }),
        },
      });
      assert.equal(
        extractTiktokRehydrationData(parentStaleDoc, {
          expectedItemId: '2020202020202',
        }).title,
        null,
        `Stale parent product_id must prune ${wrapperKey} subtree in both Phase 1 and Phase 2`
      );
    }

    // 7k. Intermediate wrapper non-VND currency propagates through Phase 1 priority roots (numeric & string prices)
    const wrapperCurrencyDoc = makeMockTiktokDoc({
      scriptsById: {
        __MODERN_ROUTER_DATA__: JSON.stringify({
          loaderData: {
            'pdp/page': {
              currency: 'USD',
              pdp: {
                title: 'US Market Product',
                price_info: { real_price: 29900 },
              },
            },
          },
        }),
      },
    });
    const wrapperCurrencyData = extractTiktokRehydrationData(wrapperCurrencyDoc);
    assert.equal(wrapperCurrencyData.title, 'US Market Product');
    assert.equal(
      wrapperCurrencyData.price,
      null,
      'Wrapper-level USD currency must reject child numeric price in Phase 1'
    );

    // 7l. Enclosing product record with product_base + sibling seller/skus/price_info preserves all sibling fields
    const enclosingRootDoc = makeMockTiktokDoc({
      scriptsById: {
        SIGI_STATE: JSON.stringify({
          product_base: {
            title: 'OPPO Find X8 Pro 512GB',
          },
          price_info: {
            real_price: '29.990.000₫',
            original_price: '32.990.000₫',
          },
          seller: {
            seller_id: 'shop_oppo_vn',
          },
          skus: [
            {
              sku_id: 'sku-x8p-512',
              stock: 8,
              sale_props: [{ prop_value: '512GB' }],
            },
          ],
        }),
      },
    });
    const enclosingRootData = extractTiktokRehydrationData(enclosingRootDoc);
    assert.equal(enclosingRootData.title, 'OPPO Find X8 Pro 512GB');
    assert.equal(enclosingRootData.price, 29_990_000);
    assert.equal(enclosingRootData.originalPrice, 32_990_000);
    assert.equal(enclosingRootData.externalShopId, 'shop_oppo_vn');
    assert.equal(enclosingRootData.skuId, 'sku-x8p-512');
    assert.equal(enclosingRootData.stockState, 'in_stock');
    assert.equal(enclosingRootData.stockQty, 8);

    // 7m. Single-SKU SSR variant mismatch with live DOM treats mismatch as conflict so live DOM price wins
    const singleSkuConflictDoc = makeMockTiktokDoc({
      jsonLd: [
        JSON.stringify({
          '@type': 'Product',
          name: 'iPhone 16 Pro Max VN/A',
          offers: {
            '@type': 'Offer',
            price: 28_990_000,
            availability: 'https://schema.org/InStock',
          },
        }),
      ],
      scriptsById: {
        __UNIVERSAL_DATA_FOR_REHYDRATION__: JSON.stringify({
          __DEFAULT_SCOPE__: {
            'webapp.pdp': {
              product_info: {
                product_id: '7777777777993',
                product_base: {
                  title: 'iPhone 16 Pro Max VN/A',
                  price_info: { real_price: '28.990.000₫' },
                },
                stock: 15,
                skus: [
                  {
                    sku_id: 'sku-256',
                    price: { real_price: '28.990.000₫' },
                    stock: 15,
                    sale_props: [{ prop_value: '256GB' }],
                  },
                ],
              },
            },
          },
        }),
      },
      selectors: {
        '[data-e2e="pdp-sku-item"][aria-selected="true"]': [
          { textContent: '512GB' },
        ],
        '[data-e2e="pdp-price"]': [{ textContent: '34.990.000₫' }],
      },
    });
    const singleSkuConflictSignal = extractProductSignalFromDom(
      singleSkuConflictDoc,
      'https://shop.tiktok.com/view/product/7777777777993'
    );
    assert.ok(singleSkuConflictSignal);
    assert.equal(singleSkuConflictSignal.price, 34_990_000);
    assert.equal(singleSkuConflictSignal.stockState, 'unknown');
    assert.equal(singleSkuConflictSignal.skuId, null);

    // 7n. Single-SKU SSR matching selected variant takes coherent precedence over conflicting JSON-LD
    const singleSkuMatchedDoc = makeMockTiktokDoc({
      jsonLd: [
        JSON.stringify({
          '@type': 'Product',
          name: 'iPhone 16 Pro Max VN/A',
          sku: 'jsonld-sku-256',
          offers: {
            '@type': 'Offer',
            price: 28_990_000,
            availability: 'https://schema.org/InStock',
          },
        }),
      ],
      scriptsById: {
        __UNIVERSAL_DATA_FOR_REHYDRATION__: JSON.stringify({
          __DEFAULT_SCOPE__: {
            'webapp.pdp': {
              product_info: {
                product_id: '7777777777994',
                product_base: { title: 'iPhone 16 Pro Max VN/A' },
                skus: [
                  {
                    sku_id: 'ssr-sku-512',
                    price: {
                      real_price: '34.990.000₫',
                      original_price: '39.990.000₫',
                    },
                    stock: 0,
                    sale_props: [{ prop_value: '512GB' }],
                  },
                ],
              },
            },
          },
        }),
      },
      selectors: {
        '[data-e2e="pdp-sku-item"][aria-selected="true"]': [
          { textContent: '512GB' },
        ],
      },
    });
    const singleSkuMatchedSignal = extractProductSignalFromDom(
      singleSkuMatchedDoc,
      'https://shop.tiktok.com/view/product/7777777777994'
    );
    assert.ok(singleSkuMatchedSignal);
    assert.equal(singleSkuMatchedSignal.price, 34_990_000);
    assert.equal(singleSkuMatchedSignal.originalPrice, 39_990_000);
    assert.equal(singleSkuMatchedSignal.stockState, 'out_of_stock');
    assert.equal(singleSkuMatchedSignal.stockQty, 0);
    assert.equal(singleSkuMatchedSignal.skuId, 'ssr-sku-512');
    assert.equal(singleSkuMatchedSignal.extractorSource, 'dom');

    // 8. Version parity 2.1.3 across manifest.json, package.json & CHROMEWEBSTORE.md
    const manifestV21 = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../manifest.json'), 'utf8')
    ) as { version: string };
    const pkgV21 = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8')
    ) as { version: string };
    const cwsV21 = fs.readFileSync(
      path.resolve(__dirname, '../CHROMEWEBSTORE.md'),
      'utf8'
    );
    assert.equal(manifestV21.version, '2.1.3');
    assert.equal(pkgV21.version, '2.1.3');
    assert.ok(cwsV21.includes('**Current Version:** 2.1.3'));

    // 9. DOS/Rate#5184: Default Vietnamese override, VI/EN switcher & 4-step onboarding HTML structure
    const {
      getUiLocale,
      hydrateUiLocale,
      parseUiLocale,
      saveUiLocale,
      setUiLocale,
      t: tOverride,
      UI_LOCALE_STORAGE_KEY,
    } = await import('./i18n.js');
    const savedChromeDesc = Object.getOwnPropertyDescriptor(
      globalThis as Record<string, unknown>,
      'chrome'
    );
    try {
      const storageState: Record<string, unknown> = {};
      (globalThis as Record<string, unknown>).chrome = {
        i18n: {
          getMessage: () => 'ENGLISH_BROWSER_OVERRIDE',
        },
        storage: {
          local: {
            get: async (keys: string[]) => {
              const out: Record<string, unknown> = {};
              for (const k of keys) {
                if (Object.prototype.hasOwnProperty.call(storageState, k)) {
                  out[k] = storageState[k];
                }
              }
              return out;
            },
            set: async (items: Record<string, unknown>) => {
              Object.assign(storageState, items);
            },
          },
        },
      };
      assert.equal(parseUiLocale('vi'), 'vi');
      assert.equal(parseUiLocale('en'), 'en');
      assert.equal(parseUiLocale('fr'), null);
      assert.equal(parseUiLocale(null), null);

      const defaultLocale = await hydrateUiLocale('vi');
      assert.equal(defaultLocale, 'vi');
      assert.equal(getUiLocale(), 'vi');
      assert.equal(tOverride('langCode'), 'vi');
      assert.equal(
        tOverride('onboardingTitle'),
        'Chào mừng đến với Rate',
        'vi override must win over English chrome.i18n.getMessage'
      );

      await saveUiLocale('en');
      assert.equal(storageState[UI_LOCALE_STORAGE_KEY], 'en');
      assert.equal(tOverride('langCode'), 'en');
      assert.equal(tOverride('onboardingTitle'), 'Welcome to Rate');

      setUiLocale(null);
      assert.equal(tOverride('onboardingTitle'), 'ENGLISH_BROWSER_OVERRIDE');
    } finally {
      setUiLocale(null);
      if (savedChromeDesc) {
        Object.defineProperty(globalThis, 'chrome', savedChromeDesc);
      } else {
        delete (globalThis as Record<string, unknown>).chrome;
      }
    }

    const onboardingV211Html = fs.readFileSync(
      path.resolve(__dirname, 'onboarding/onboarding.html'),
      'utf8'
    );
    for (const step of [1, 2, 3, 4]) {
      assert.ok(
        onboardingV211Html.includes(`data-step="${step}"`),
        `onboarding.html must contain step ${step}`
      );
      assert.ok(
        onboardingV211Html.includes(`data-step-dot="${step}"`),
        `onboarding.html must contain step dot ${step}`
      );
    }
    assert.ok(onboardingV211Html.includes('id="btn-lang-vi"'));
    assert.ok(onboardingV211Html.includes('id="btn-lang-en"'));
    assert.ok(onboardingV211Html.includes('data-i18n="onboardingStep2Badge"'));
    assert.ok(onboardingV211Html.includes('data-i18n="onboardingStep3Badge"'));
    assert.ok(onboardingV211Html.includes('data-i18n="onboardingStep4Badge"'));
    assert.ok(
      onboardingV211Html.includes('data-i18n-aria-label="onboardingStepsAria"')
    );
    assert.ok(
      !onboardingV211Html.includes('role="tablist"'),
      'step dots nav must not misuse role="tablist"'
    );
    assert.match(
      onboardingV211Html,
      /<details[\s\S]*?data-i18n="onboardingOptInBody"[\s\S]*?<\/details>/
    );
    assert.equal(onboardingV211Html.includes('v2.1.3'), true);
    assert.ok(
      onboardingV211Html.includes('id="step-counter" aria-live="polite"'),
      'step counter must announce step transitions via aria-live'
    );
    assert.ok(
      onboardingV211Html.includes('--accent-bg:') &&
        onboardingV211Html.includes('--accent-text:'),
      'onboarding.html must define separate WCAG AA accent tokens'
    );
    assert.ok(
      onboardingV211Html.includes('--bg: #f8fafc;') &&
        onboardingV211Html.includes('--card: #ffffff;') &&
        !onboardingV211Html.includes('prefers-color-scheme: light'),
      'onboarding.html must default to the crisp Light Theme'
    );
    const sidepanelLightHtml = fs.readFileSync(
      path.resolve(__dirname, 'sidepanel/sidepanel.html'),
      'utf8'
    );
    assert.equal(
      sidepanelLightHtml.includes('class="dark"'),
      false,
      'sidepanel.html must not hardcode class="dark" on <html>'
    );
    assert.ok(
      sidepanelLightHtml.includes('content="light dark"') &&
        sidepanelLightHtml.includes('--bg-base: #f8fafc;') &&
        sidepanelLightHtml.includes('html.dark {') &&
        sidepanelLightHtml.includes('id="btn-theme-toggle"'),
      'sidepanel.html must default to light tokens and provide optional dark theme toggle'
    );
    assert.match(
      sidepanelLightHtml,
      /<details class="card settings-drawer">[\s\S]*?id="chk-crowd-optin"[\s\S]*?id="chk-checkout-guard"[\s\S]*?<details class="settings-advanced">[\s\S]*?id="inp-api-base"[\s\S]*?<\/details>[\s\S]*?<\/details>/,
      'sidepanel.html must collapse privacy settings and nest API base URL under Advanced'
    );
    const cats5213 = readLocaleCatalogues();
    assert.ok(
      cats5213.en.onboardingStep1Card3Body!.message.includes('Prioritizes') &&
        !cats5213.en.onboardingStep1Card3Body!.message.includes('Filters out'),
      'en onboardingStep1Card3Body must describe prioritization, not removal'
    );
    assert.ok(
      cats5213.vi.onboardingStep1Card3Body!.message.includes('Ưu tiên') &&
        cats5213.vi.onboardingStep1Card3Body!.message.includes('cảnh báo'),
      'vi onboardingStep1Card3Body must describe prioritization and warning labels'
    );
    assert.equal(
      (onboardingV211Html.match(/<h[12][^>]*tabindex="-1"/g) ?? []).length,
      4,
      'all 4 step headings must accept programmatic focus'
    );

    // Behavioral check: onboarding step nav + error status survives VI/EN switch
    const savedOnbDesc = ['chrome', 'document'].map(
      (k) =>
        [
          k,
          Object.getOwnPropertyDescriptor(
            globalThis as Record<string, unknown>,
            k
          ),
        ] as const
    );
    try {
      const panels = [1, 2, 3, 4].map((n) => ({
        hidden: n !== 1,
        getAttribute: (a: string) => (a === 'data-step' ? String(n) : null),
      }));
      const dots = [1, 2, 3, 4].map((n) => ({
        attrs: new Map<string, string>(
          n === 1 ? [['aria-current', 'step']] : []
        ),
        classes: new Set<string>(n === 1 ? ['active'] : []),
        clicks: [] as Array<() => void>,
        getAttribute(a: string) {
          return a === 'data-step-dot' ? String(n) : (this.attrs.get(a) ?? null);
        },
        setAttribute(a: string, v: string) {
          this.attrs.set(a, v);
        },
        removeAttribute(a: string) {
          this.attrs.delete(a);
        },
        classList: {
          toggle(c: string, force?: boolean) {
            void c;
            return Boolean(force);
          },
        },
        addEventListener(ev: string, cb: () => void) {
          if (ev === 'click') this.clicks.push(cb);
        },
      }));
      const mkBtn = () => ({
        hidden: false,
        disabled: false,
        attrs: new Map<string, string>(),
        clicks: [] as Array<() => void>,
        setAttribute(a: string, v: string) {
          this.attrs.set(a, v);
        },
        classList: { toggle: () => false },
        addEventListener(ev: string, cb: () => void) {
          if (ev === 'click') this.clicks.push(cb);
        },
      });
      const elMap: Record<string, ReturnType<typeof mkBtn> & { textContent?: string }> = {
        'btn-no': mkBtn(),
        'btn-yes': mkBtn(),
        'btn-next': mkBtn(),
        'btn-prev': mkBtn(),
        'btn-skip': mkBtn(),
        'btn-lang-vi': mkBtn(),
        'btn-lang-en': mkBtn(),
        'step-counter': Object.assign(mkBtn(), { textContent: '' }),
        status: Object.assign(mkBtn(), { textContent: '' }),
      };
      let onReady5184: (() => void) | undefined;
      (globalThis as Record<string, unknown>).document = {
        documentElement: { lang: '' },
        title: '',
        querySelectorAll: (sel: string) =>
          sel === '[data-step]'
            ? panels
            : sel === '[data-step-dot]'
              ? dots
              : [],
        getElementById: (id: string) => elMap[id] ?? null,
        addEventListener: (ev: string, cb: () => void) => {
          if (ev === 'DOMContentLoaded') onReady5184 = cb;
        },
      };
      (globalThis as Record<string, unknown>).chrome = {
        runtime: { sendMessage: async () => ({ ok: false }) },
        storage: {
          local: {
            get: async () => ({
              crowdContributeOptIn: false,
              crowdConsentVersion: 0,
            }),
            set: async () => undefined,
          },
          onChanged: { addListener: () => undefined },
        },
      };
      await import(
        new URL('./onboarding/onboarding.js?case=5184', import.meta.url).href
      );
      onReady5184!();
      assert.equal(panels[0]?.hidden, false);
      assert.equal(panels[1]?.hidden, true);
      elMap['btn-next']!.clicks[0]!();
      assert.equal(panels[0]?.hidden, true);
      assert.equal(panels[1]?.hidden, false);
      assert.equal(elMap['step-counter']!.textContent, 'Bước 2/4');

      // Failed save status stays an error message (never flips to "saved") on VI -> EN switch
      elMap['btn-yes']!.clicks[0]!();
      await new Promise((r) => setTimeout(r, 10));
      assert.match(elMap.status!.textContent ?? '', /Chưa lưu được/);
      elMap['btn-lang-en']!.clicks[0]!();
      assert.equal(elMap['step-counter']!.textContent, 'Step 2 of 4');
      assert.match(elMap.status!.textContent ?? '', /Not saved/);
    } finally {
      setUiLocale(null);
      for (const [k, desc] of savedOnbDesc) {
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete (globalThis as Record<string, unknown>)[k];
      }
    }

    console.log(
      '  ✅ [DOS/Rate#4941/#5184/#5213: Extension v2.1.2 TikTok Shop extractor, 4-step onboarding & VI/EN polish] Verified'
    );
  }

  // DOS/Rate#5213: v2.1.2 regression tests (quick-query/empty locale replay, onboarding race & focus, content-script generation guard)
  {
    const { setUiLocale: setUiLocale5213 } = await import('./i18n.js');
    const g5213 = globalThis as Record<string, unknown>;
    const saved5213 = ['chrome', 'document'].map(
      (k) => [k, Object.getOwnPropertyDescriptor(g5213, k)] as const
    );

    // 1. Sidepanel preserves failed & pending quick query across VI/EN toggle and hydrates empty view to saved 'en'
    try {
      const makeBtn = () => {
        const listeners: Record<string, Array<(e?: unknown) => void>> = {};
        const attrs = new Map<string, string>();
        return {
          attrs,
          setAttribute: (k: string, v: string) => attrs.set(k, v),
          getAttribute: (k: string) => attrs.get(k) ?? null,
          addEventListener: (ev: string, cb: (e?: unknown) => void) => {
            (listeners[ev] ??= []).push(cb);
          },
          click: () => {
            for (const cb of listeners.click ?? []) cb();
          },
          submit: () => {
            for (const cb of listeners.submit ?? [])
              cb({ preventDefault: () => undefined });
          },
        };
      };
      const btnVi = makeBtn();
      const btnEn = makeBtn();
      const formQuick = makeBtn();
      const inpQuick = { value: 'iphone 16 pro' };
      let retryBtn = makeBtn();
      let panelHtml = '';
      const panelRoot = {
        get innerHTML() {
          return panelHtml;
        },
        set innerHTML(next: string) {
          panelHtml = next;
          retryBtn = makeBtn();
        },
        querySelector: (sel: string) =>
          sel === '[data-action="retry"]' ? retryBtn : null,
        querySelectorAll: () => [],
      };
      let fullFetchCalls = 0;
      let quickQueryCalls = 0;
      let resolveQuickQuery: ((v: unknown) => void) | null = null;
      let quickQueryMode: 'pending' | 'fail' = 'pending';
      let domReady5213: (() => void) | undefined;

      g5213.document = {
        documentElement: { lang: 'vi' },
        title: '',
        querySelectorAll: () => [],
        getElementById: (id: string) => {
          if (id === 'panel-root') return panelRoot;
          if (id === 'btn-lang-vi') return btnVi;
          if (id === 'btn-lang-en') return btnEn;
          if (id === 'form-quick-inspect') return formQuick;
          if (id === 'inp-quick-query') return inpQuick;
          return null;
        },
        addEventListener: (ev: string, cb: () => void) => {
          if (ev === 'DOMContentLoaded') domReady5213 = cb;
        },
      };
      g5213.chrome = {
        storage: {
          local: {
            get: async () => ({ uiLocale: 'en' }),
            set: async () => undefined,
          },
          onChanged: { addListener: () => undefined },
        },
        runtime: {
          sendMessage: async (msg: Record<string, unknown>) => {
            if (msg.type === 'RATE_SIDEPANEL_FETCH_FULL') {
              fullFetchCalls += 1;
              return {
                ok: true,
                settings: {
                  apiBaseUrl: 'https://rate.vn',
                  crowdContributeOptIn: false,
                },
                signal: null,
                data: null,
              };
            }
            if (msg.type === 'RATE_SIDEPANEL_QUICK_QUERY') {
              quickQueryCalls += 1;
              if (quickQueryMode === 'pending') {
                return await new Promise((resolve) => {
                  resolveQuickQuery = resolve;
                });
              }
              return {
                ok: false,
                status: 500,
                settings: {
                  apiBaseUrl: 'https://rate.vn',
                  crowdContributeOptIn: false,
                },
                signal: null,
                data: null,
              };
            }
            return { ok: false };
          },
        },
      };

      await import(
        new URL('./sidepanel/sidepanel.js?case=5213', import.meta.url).href
      );
      domReady5213!();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(fullFetchCalls, 1);
      assert.ok(
        panelRoot.innerHTML.includes('Open a product page'),
        'hydrated saved en locale must rerender the empty/no-product view'
      );

      // Pending quick query survives EN -> VI switch without firing RATE_SIDEPANEL_FETCH_FULL
      formQuick.submit();
      assert.ok(panelRoot.innerHTML.includes('Checking data for'));
      btnVi.click();
      assert.equal(fullFetchCalls, 1, 'must not call full fetch while quick query pending');
      assert.ok(
        panelRoot.innerHTML.includes('Đang kiểm tra nhanh'),
        'pending quick query loading text must translate to Vietnamese'
      );

      // Resolve pending quick query as error, then switch VI -> EN and verify Retry re-runs quick query
      resolveQuickQuery!({
        ok: false,
        status: 503,
        settings: { apiBaseUrl: 'https://rate.vn', crowdContributeOptIn: false },
        signal: null,
        data: null,
      });
      await new Promise((r) => setTimeout(r, 15));
      assert.ok(panelRoot.innerHTML.includes('iphone 16 pro'));
      btnEn.click();
      assert.equal(fullFetchCalls, 1, 'must not call full fetch on failed quick query locale switch');
      assert.ok(panelRoot.innerHTML.includes('iphone 16 pro'));
      quickQueryMode = 'fail';
      retryBtn.click();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(quickQueryCalls, 2, 'Retry button must re-run quick query after locale switch');
    } finally {
      setUiLocale5213(null);
      for (const [k, desc] of saved5213) {
        if (desc) Object.defineProperty(g5213, k, desc);
        else delete g5213[k];
      }
    }

    // 2. Onboarding applies stored 'en' uiLocale even if consent response resolves first & focuses new step heading only on step change
    try {
      let focusedHeadingStep = 0;
      let focusCount = 0;
      const headings = [1, 2, 3, 4].map((n) => ({
        focus: () => {
          focusedHeadingStep = n;
          focusCount += 1;
        },
      }));
      const panels = [1, 2, 3, 4].map((n) => ({
        hidden: n !== 1,
        getAttribute: (a: string) => (a === 'data-step' ? String(n) : null),
        querySelector: (sel: string) =>
          sel === 'h1, h2' ? headings[n - 1] : null,
      }));
      const mkBtn = () => {
        const clicks: Array<() => void> = [];
        return {
          hidden: false,
          disabled: false,
          textContent: '',
          setAttribute: () => undefined,
          removeAttribute: () => undefined,
          classList: { toggle: () => false },
          addEventListener: (ev: string, cb: () => void) => {
            if (ev === 'click') clicks.push(cb);
          },
          click: () => {
            for (const cb of clicks) cb();
          },
        };
      };
      const elMap: Record<string, ReturnType<typeof mkBtn>> = {
        'btn-no': mkBtn(),
        'btn-yes': mkBtn(),
        'btn-next': mkBtn(),
        'btn-prev': mkBtn(),
        'btn-skip': mkBtn(),
        'btn-lang-vi': mkBtn(),
        'btn-lang-en': mkBtn(),
        'step-counter': mkBtn(),
        status: mkBtn(),
      };
      let resolveStorageGet: ((v: unknown) => void) | undefined;
      let domReadyOnb5213: (() => void) | undefined;
      g5213.document = {
        documentElement: { lang: 'vi' },
        title: '',
        querySelectorAll: (sel: string) =>
          sel === '[data-step]' ? panels : [],
        getElementById: (id: string) => elMap[id] ?? null,
        addEventListener: (ev: string, cb: () => void) => {
          if (ev === 'DOMContentLoaded') domReadyOnb5213 = cb;
        },
      };
      g5213.chrome = {
        runtime: {
          sendMessage: async () => ({
            ok: true,
            settings: { crowdContributeOptIn: true },
          }),
        },
        storage: {
          local: {
            get: async () =>
              await new Promise((resolve) => {
                resolveStorageGet = resolve;
              }),
            set: async () => undefined,
          },
          onChanged: { addListener: () => undefined },
        },
      };
      await import(
        new URL('./onboarding/onboarding.js?case=5213', import.meta.url).href
      );
      domReadyOnb5213!();
      assert.equal(focusCount, 0, 'initial load must not move focus');
      elMap['btn-next']!.click();
      assert.equal(focusedHeadingStep, 2);
      assert.equal(focusCount, 1);

      // Consent finishes BEFORE storage.get resolves (sets hydrated = true)
      elMap['btn-yes']!.click();
      await new Promise((r) => setTimeout(r, 15));
      // Now storage.get resolves with saved uiLocale: 'en' -> must still switch to English without moving focus
      resolveStorageGet!({
        crowdContributeOptIn: true,
        crowdConsentVersion: 2,
        uiLocale: 'en',
      });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(
        elMap['step-counter']!.textContent,
        'Step 2 of 4',
        'saved uiLocale must still apply after consent sets hydrated = true'
      );
      assert.match(
        elMap.status!.textContent ?? '',
        /Anonymous contribution enabled/i,
        'saved consent status must translate to English after hydration race'
      );
      assert.equal(focusCount, 1, 'locale refresh must not steal focus');
    } finally {
      setUiLocale5213(null);
      for (const [k, desc] of saved5213) {
        if (desc) Object.defineProperty(g5213, k, desc);
        else delete g5213[k];
      }
    }

    // 3. Content script guards overlay locale replay with stored generation
    const csSrc5213 = fs.readFileSync(
      path.resolve(__dirname, 'content/content-script.ts'),
      'utf8'
    );
    assert.ok(
      csSrc5213.includes('lastRenderedPillData.generation === detectGeneration') &&
        csSrc5213.includes(
          'lastRenderedCheckoutWarnings.generation === checkoutGeneration'
        ),
      'content-script must guard locale replays against stale generations'
    );

    console.log(
      '  ✅ [DOS/Rate#5213: quick-query/empty locale replay, onboarding race/focus & content-script generation guard] Verified'
    );
  }
  console.log('🎉 All Rate Browser Extension MV3 v2 tests passed!');
}

interface LocaleMessage {
  message: string;
  placeholders?: Record<string, { content: string }>;
}

function readLocaleCatalogues(): Record<
  'vi' | 'en',
  Record<string, LocaleMessage>
> {
  const read = (locale: string) =>
    JSON.parse(
      fs.readFileSync(
        path.resolve(__dirname, `_locales/${locale}/messages.json`),
        'utf8'
      )
    ) as Record<string, LocaleMessage>;
  return { vi: read('vi'), en: read('en') };
}

/** The extension's own .ts and .html sources under src. */
function listExtensionSourceFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|html)$/.test(entry.name)) files.push(full);
    }
  };
  walk(__dirname);
  return files;
}

runTests().catch((err) => {
  console.error('❌ Extension test suite failed:', err);
  process.exit(1);
});
