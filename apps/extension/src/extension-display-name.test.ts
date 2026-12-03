/// <reference types="node" />
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateCheckoutItemTrap } from './extractors/checkout-detector.js';
import { resolveExtensionMasterDisplayName } from './i18n.js';
import type { ExtensionLookupData, ExtensionOfferItem } from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function testResolveExtensionMasterDisplayName(): void {
  assert.equal(resolveExtensionMasterDisplayName(null), '');
  assert.equal(resolveExtensionMasterDisplayName(undefined), '');
  assert.equal(resolveExtensionMasterDisplayName({}), '');
  assert.equal(
    resolveExtensionMasterDisplayName({ name: '   ', display_name: '   ' }),
    ''
  );
  assert.equal(
    resolveExtensionMasterDisplayName({
      name: 'Dien thoai Apple iPhone 16',
      display_name: '  Apple iPhone 16  ',
    }),
    'Apple iPhone 16'
  );
  assert.equal(
    resolveExtensionMasterDisplayName({
      name: '  Dien thoai Apple iPhone 16  ',
      display_name: '   ',
    }),
    'Dien thoai Apple iPhone 16'
  );
  assert.equal(
    resolveExtensionMasterDisplayName({
      name: 'Samsung Galaxy S25',
      display_name: null,
    }),
    'Samsung Galaxy S25'
  );
  assert.equal(
    resolveExtensionMasterDisplayName({
      name: null,
      display_name: 'Sony WH-1000XM5',
    }),
    'Sony WH-1000XM5'
  );
}

function testSourceContracts(): void {
  const typesSource = fs.readFileSync(
    path.resolve(__dirname, 'types.ts'),
    'utf8'
  );
  assert.match(typesSource, /display_name\?:\s*string;/);

  const workerSource = fs.readFileSync(
    path.resolve(__dirname, 'background/service-worker.ts'),
    'utf8'
  );
  const i18nSource = fs.readFileSync(
    path.resolve(__dirname, 'i18n.ts'),
    'utf8'
  );
  const sidepanelSource = fs.readFileSync(
    path.resolve(__dirname, 'sidepanel/sidepanel.ts'),
    'utf8'
  );
  const panelViewSource = fs.readFileSync(
    path.resolve(__dirname, 'sidepanel/panel-view.ts'),
    'utf8'
  );
  const contentScriptSource = fs.readFileSync(
    path.resolve(__dirname, 'content/content-script.ts'),
    'utf8'
  );
  const checkoutDetectorSource = fs.readFileSync(
    path.resolve(__dirname, 'extractors/checkout-detector.ts'),
    'utf8'
  );

  // Privacy guard (#1175 / #1326): extension lookup must not forward a locale query param.
  for (const [label, source] of [
    ['service-worker.ts', workerSource],
    ['types.ts', typesSource],
    ['i18n.ts', i18nSource],
    ['sidepanel.ts', sidepanelSource],
  ] as const) {
    assert.equal(
      /params\.set\(\s*['"]locale['"]/.test(source),
      false,
      `${label} must not set a locale query param`
    );
  }

  assert.ok(
    sidepanelSource.includes('resolveExtensionMasterDisplayName(master)')
  );
  assert.ok(
    checkoutDetectorSource.includes(
      'resolveExtensionMasterDisplayName(lookup.masterProduct)'
    )
  );
  assert.equal(
    /master\??\.name\b/.test(sidepanelSource),
    false,
    'sidepanel.ts must not render raw master.name directly'
  );
  assert.equal(
    /master(?:Product)?\??\.name\b/.test(panelViewSource),
    false,
    'panel-view.ts must not render raw master.name directly'
  );
  assert.equal(
    /master(?:Product)?\??\.name\b/.test(contentScriptSource),
    false,
    'content-script.ts must not render raw master.name directly'
  );
  assert.equal(
    /master(?:Product)?\??\.name\b/.test(checkoutDetectorSource),
    false,
    'checkout-detector.ts must not render raw masterProduct.name directly'
  );

  const ownSource = fs.readFileSync(
    path.resolve(__dirname, 'extension-display-name.test.ts'),
    'utf8'
  );
  assert.equal(
    /[\u2013\u2014]/.test(ownSource),
    false,
    'test file must not contain en-dashes or em-dashes'
  );
}

function makeCheckoutLookup(
  overrides: Partial<ExtensionLookupData>
): ExtensionLookupData {
  return {
    matchStatus: 'exact_listing',
    platform: 'shopee',
    canonicalUrl: null,
    detectedStorageGb: 256,
    isAccessoryOrPart: false,
    accessoryReason: null,
    variantCandidates: [],
    masterProduct: {
      id: 'mp-2490',
      slug: 'iphone-16-pro-256gb',
      name: 'Dien thoai Apple iPhone 16 Pro 256GB Chinh Hang',
      display_name: 'Apple iPhone 16 Pro 256GB',
      brand: 'Apple',
      model: 'iPhone 16 Pro',
      storage_gb: 256,
      ram_gb: 8,
      min_price: 19_000_000,
      max_price: 25_000_000,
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
      verdict: 'fair_market_price',
      badgeLabel: 'Fair',
      explanation: 'Fair',
      observedPrice: 20_000_000,
      observedOriginalPrice: null,
      claimedDiscountPct: 0,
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
  };
}

function makeOfficialOffer(
  overrides: Partial<ExtensionOfferItem> = {}
): ExtensionOfferItem {
  return {
    id: 'off-2490',
    platform: 'cellphones',
    title: 'Apple iPhone 16 Pro 256GB',
    price_current: 19_000_000,
    price_original: 20_990_000,
    rating_star: 4.9,
    rating_count: 50,
    historical_sold: 100,
    url: 'https://cellphones.com.vn/iphone-16-pro.html',
    availability: 'in_stock',
    merchant: {
      id: 'm-cps',
      name: 'CellphoneS Official',
      is_official: true,
      risk_score: 4,
      dosafe_risk_score: 3,
      review_risk_score: 5,
    },
    ...overrides,
  };
}

function testEvaluateCheckoutItemTrapDisplayName(): void {
  const cartItem = {
    title: 'Raw Seller Listing Title iPhone 16 Pro 256GB',
    productUrl: 'https://shopee.vn/iPhone-16-Pro-i.1.2',
    unitPriceVnd: 20_000_000,
  };

  // 1. cheaper_official: prefers trimmed display_name over raw masterProduct.name and item.title
  const cheaperWarning = evaluateCheckoutItemTrap(
    cartItem,
    makeCheckoutLookup({
      allOffers: [makeOfficialOffer()],
      masterProduct: {
        ...makeCheckoutLookup({}).masterProduct!,
        name: 'Raw Vietnamese Master Name',
        display_name: '  Localized Display Name 256GB  ',
      },
    }),
    { currentPlatform: 'shopee' }
  );
  assert.ok(cheaperWarning);
  assert.equal(cheaperWarning.reason, 'cheaper_official');
  assert.equal(cheaperWarning.itemTitle, 'Localized Display Name 256GB');

  // 2. markup_trap: prefers display_name over raw masterProduct.name and item.title
  const markupWarning = evaluateCheckoutItemTrap(
    { ...cartItem, unitPriceVnd: 23_000_000 },
    makeCheckoutLookup({
      allOffers: [],
      masterProduct: {
        ...makeCheckoutLookup({}).masterProduct!,
        name: 'Raw Vietnamese Master Name',
        display_name: 'Localized Markup Display Name',
      },
    }),
    { currentPlatform: 'shopee' }
  );
  assert.ok(markupWarning);
  assert.equal(markupWarning.reason, 'markup_trap');
  assert.equal(markupWarning.itemTitle, 'Localized Markup Display Name');

  // 3. Missing or whitespace display_name falls back to masterProduct.name
  const missingDisplayNameWarning = evaluateCheckoutItemTrap(
    cartItem,
    makeCheckoutLookup({
      allOffers: [makeOfficialOffer()],
      masterProduct: {
        ...makeCheckoutLookup({}).masterProduct!,
        name: '  Fallback Master Name  ',
        display_name: undefined,
      },
    }),
    { currentPlatform: 'shopee' }
  );
  assert.ok(missingDisplayNameWarning);
  assert.equal(missingDisplayNameWarning.itemTitle, 'Fallback Master Name');

  const whitespaceDisplayNameWarning = evaluateCheckoutItemTrap(
    { ...cartItem, unitPriceVnd: 23_000_000 },
    makeCheckoutLookup({
      allOffers: [],
      masterProduct: {
        ...makeCheckoutLookup({}).masterProduct!,
        name: 'Fallback Markup Master Name',
        display_name: '   \t  ',
      },
    }),
    { currentPlatform: 'shopee' }
  );
  assert.ok(whitespaceDisplayNameWarning);
  assert.equal(
    whitespaceDisplayNameWarning.itemTitle,
    'Fallback Markup Master Name'
  );

  // 4. Missing/whitespace display_name and name (or null masterProduct) falls back to item.title
  const emptyMasterWarning = evaluateCheckoutItemTrap(
    cartItem,
    makeCheckoutLookup({
      allOffers: [makeOfficialOffer()],
      masterProduct: {
        ...makeCheckoutLookup({}).masterProduct!,
        name: '   ',
        display_name: '   ',
      },
    }),
    { currentPlatform: 'shopee' }
  );
  assert.ok(emptyMasterWarning);
  assert.equal(emptyMasterWarning.itemTitle, cartItem.title);

  const nullMasterWarning = evaluateCheckoutItemTrap(
    { ...cartItem, unitPriceVnd: 23_000_000 },
    makeCheckoutLookup({
      allOffers: [],
      masterProduct: null,
    }),
    { currentPlatform: 'shopee' }
  );
  assert.ok(nullMasterWarning);
  assert.equal(nullMasterWarning.itemTitle, cartItem.title);
}

testResolveExtensionMasterDisplayName();
testSourceContracts();
testEvaluateCheckoutItemTrapDisplayName();
process.stdout.write('All extension-display-name tests passed (3 groups).\n');
