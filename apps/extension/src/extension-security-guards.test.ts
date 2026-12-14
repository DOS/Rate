/// <reference types="node" />
import assert from 'node:assert/strict';
import {
  encodeSurrogateSafeUriComponent,
  sliceCodePoints,
  stripLoneSurrogates,
} from './surrogate-safe.js';
import {
  DEFAULT_API_BASE_URL,
  MAX_MERCHANT_LOGO_URL_LENGTH,
  MAX_VALID_EXTENSION_VND_PRICE,
  buildCrowdIngestPayload,
  buildExtensionObservationV1,
  buildLookupParams,
  buildProductSignalSignature,
  escapeSafeExternalHref,
  filterValidSparklinePrices,
  formatSafeExtensionPrice,
  formatSafeExtensionVnd,
  formatSafeNumber,
  groupCzechIntegerString,
  isNonRetailEntity,
  isOnboardingSender,
  isOrganizationEntity,
  isPinExcludedEntity,
  isPlaceEntity,
  isPrivilegedExtensionSender,
  isValidExtensionPrice,
  normalizeAllowedApiBaseUrl,
  normalizeExtensionPriceCurrency,
  normalizeFiveStarRating,
  parseLookupJsonPayload,
  resolveExtensionMasterRating,
  resolveLookupPriceCurrency,
  resolveSafeApiRelativeUrl,
  roundHalfUpDecimal,
  sanitizeExtensionProductSignal,
  sanitizeMerchantLogoUrl,
  sanitizeVerdictClassSuffix,
  selectFreshestSessionSignal,
  shouldRenderTrustPill,
} from './security-guards.js';
import {
  DEFAULT_ONBOARDING_PRIVACY_URL,
  isValidUpdateSettingsResponse,
  parseConsentStorageChanges,
  parseOnboardingConsentVersion,
  parseStoredConsentSnapshot,
  sanitizeOnboardingDocumentLinks,
  sanitizeOnboardingHref,
  sanitizeOnboardingText,
} from './onboarding/onboarding.js';
import { t } from './i18n.js';
import type { ExtractedPageProductSignal } from './types.js';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONTROL_CHAR_RE = /\p{Cc}/u;

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeThrowingObject(keys: readonly string[]): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  for (const key of keys) {
    Object.defineProperty(obj, key, {
      enumerable: true,
      get() {
        throw new Error(`throwing getter: ${key}`);
      },
    });
  }
  return obj;
}

function makeThrowingArray(): unknown[] {
  const arr: unknown[] = [];
  Object.defineProperty(arr, 0, {
    enumerable: true,
    get() {
      throw new Error('throwing array element');
    },
  });
  arr.length = 1;
  return arr;
}

function testSurrogateSafeGuards(): void {
  const revokedObj = makeRevokedProxy({});

  // Non-string inputs return empty string without throwing.
  for (const bad of [
    null,
    undefined,
    0,
    -0,
    42,
    true,
    Symbol('x'),
    {},
    [],
    revokedObj,
  ]) {
    assert.equal(stripLoneSurrogates(bad), '');
    assert.equal(sliceCodePoints(bad, 10), '');
    assert.equal(encodeSurrogateSafeUriComponent(bad), '');
    assert.equal(encodeSurrogateSafeUriComponent(bad, 10), '');
  }

  // Lone high and low surrogates are stripped while valid astral pairs remain.
  const mixed = '\uD83DHello \uDC00🔥\uD800 World\uDC00 😀\uD83D';
  const stripped = stripLoneSurrogates(mixed);
  assert.equal(stripped, 'Hello 🔥 World 😀');
  assert.equal(LONE_SURROGATE_RE.test(stripped), false);

  // Invalid maxCodePoints bounds: -0, 0, negative, NaN, Infinity, floats, non-safe-integers, non-numbers.
  for (const badLimit of [
    -0,
    0,
    -1,
    -999,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    0.5,
    2.9,
    Number.MAX_SAFE_INTEGER + 1,
    1e20,
    null as unknown as number,
    '5' as unknown as number,
    revokedObj as unknown as number,
  ]) {
    assert.equal(sliceCodePoints('abc🔥def', badLimit), '');
    assert.equal(encodeSurrogateSafeUriComponent('abc🔥def', badLimit), '');
  }

  // Valid surrogate-pair-safe truncation.
  assert.equal(sliceCodePoints('a🔥b😀c', 2), 'a🔥');
  assert.equal(sliceCodePoints('\uD800🔥\uDC00x', 2), '🔥x');
  assert.equal(encodeSurrogateSafeUriComponent('a🔥b', 2), 'a%F0%9F%94%A5');
  assert.equal(
    encodeSurrogateSafeUriComponent('a\uD800🔥\uDC00b'),
    'a%F0%9F%94%A5b'
  );
  process.stdout.write('  ✅ [surrogate-safe.ts] Guards verified\n');
}

function testSecurityGuards(): void {
  const revokedObj = makeRevokedProxy({});
  const revokedArr = makeRevokedProxy([]);
  const revokedDate = makeRevokedProxy(new Date());

  // 1. Entity classification: revoked proxy, throwing getters, prototype inheritance, control chars/surrogates.
  assert.equal(isOrganizationEntity(revokedObj as never), false);
  assert.equal(isPlaceEntity(revokedObj as never), false);
  assert.equal(isNonRetailEntity(revokedObj as never), false);
  assert.equal(isPinExcludedEntity(revokedObj as never), false);
  assert.equal(
    isOrganizationEntity(
      makeThrowingObject(['entityType', 'entity_type', 'categorySlug']) as never
    ),
    false
  );
  assert.equal(
    isOrganizationEntity(
      Object.create({ entityType: 'organization', categorySlug: 'banks' })
    ),
    false
  );
  assert.equal(
    isOrganizationEntity({ entityType: ' \u0000organization\uD800 ' }),
    true
  );

  // 2. normalizeAllowedApiBaseUrl: lone surrogates, control chars, non-strings, revoked proxy.
  for (const badBase of [
    null,
    undefined,
    123,
    revokedObj,
    'https://rate.vn\uD800',
    'https://rate.vn/\u0000',
    'https://rate.vn/\u0007',
    'https://user:pass@rate.vn',
    'javascript:alert(1)',
    'https://evil.example',
  ]) {
    assert.equal(
      normalizeAllowedApiBaseUrl(badBase as never),
      DEFAULT_API_BASE_URL
    );
  }
  assert.equal(
    normalizeAllowedApiBaseUrl('https://rate.vn/'),
    DEFAULT_API_BASE_URL
  );

  // 3. Sender guards: revoked proxy, throwing getters, malformed runtime IDs, control chars, lone surrogates.
  assert.equal(isOnboardingSender(revokedObj as never, 'ext-id'), false);
  assert.equal(
    isOnboardingSender(
      makeThrowingObject(['id', 'tab', 'url']) as never,
      'ext-id'
    ),
    false
  );
  assert.equal(
    isOnboardingSender(
      Object.create({
        url: 'chrome-extension://ext-id/onboarding/onboarding.html',
      }),
      'ext-id'
    ),
    false
  );
  for (const badRuntimeId of [
    '',
    'ext/evil',
    'ext?x=1',
    'ext#x',
    'ext@evil',
    'ext\u0000id',
    'ext\uD800id',
    123 as unknown as string,
  ]) {
    assert.equal(
      isOnboardingSender(
        {
          url: `chrome-extension://${String(badRuntimeId)}/onboarding/onboarding.html`,
        },
        badRuntimeId
      ),
      false
    );
    assert.equal(
      isPrivilegedExtensionSender(
        { url: 'chrome-extension://ext-id/sidepanel/sidepanel.html' },
        badRuntimeId
      ),
      false
    );
  }
  assert.equal(
    isPrivilegedExtensionSender(revokedObj as never, 'ext-id'),
    false
  );
  assert.equal(
    isPrivilegedExtensionSender(
      makeThrowingObject(['id', 'tab', 'url']) as never,
      'ext-id'
    ),
    false
  );
  assert.equal(
    isPrivilegedExtensionSender(
      { url: 'chrome-extension://ext-id/sidepanel/sidepanel.html\u0000' },
      'ext-id'
    ),
    false
  );
  assert.equal(
    isPrivilegedExtensionSender(
      { url: 'chrome-extension://ext-id/sidepanel/sidepanel.html\uD800' },
      'ext-id'
    ),
    false
  );

  // Revoked global chrome must not throw in sender checks.
  const g = globalThis as Record<string, unknown>;
  const savedChrome = Object.getOwnPropertyDescriptor(g, 'chrome');
  try {
    g.chrome = makeRevokedProxy({});
    assert.equal(
      isOnboardingSender({
        url: 'chrome-extension://ext-id/onboarding/onboarding.html',
      }),
      false
    );
    assert.equal(
      isPrivilegedExtensionSender({
        url: 'chrome-extension://ext-id/sidepanel/sidepanel.html',
      }),
      true
    );
  } finally {
    if (savedChrome) {
      Object.defineProperty(g, 'chrome', savedChrome);
    } else {
      delete g.chrome;
    }
  }

  // 4. Numeric & rounding guards: -0, negative, NaN, Infinity, non-number decimals.
  const negZeroRounded = roundHalfUpDecimal(-0, 2);
  assert.equal(negZeroRounded, 0);
  assert.equal(Object.is(negZeroRounded, -0), false);
  assert.equal(roundHalfUpDecimal(Number.NaN, 2), 0);
  assert.equal(roundHalfUpDecimal(Number.POSITIVE_INFINITY, 2), 0);
  assert.equal(roundHalfUpDecimal(3.7, Number.NaN), 4);
  assert.equal(roundHalfUpDecimal(3.7, Number.POSITIVE_INFINITY), 4);
  assert.equal(roundHalfUpDecimal(3.7, -0), 4);
  assert.equal(roundHalfUpDecimal(3.7, -3), 4);
  assert.equal(Object.is(roundHalfUpDecimal(-0.0001, 2), -0), false);

  assert.equal(normalizeFiveStarRating(-0), null);
  assert.equal(normalizeFiveStarRating(-1), null);
  assert.equal(normalizeFiveStarRating(Number.NaN), null);
  assert.equal(normalizeFiveStarRating(Number.POSITIVE_INFINITY), null);
  assert.equal(normalizeFiveStarRating('4.5\uD800'), null);
  assert.equal(normalizeFiveStarRating('0x4'), null);
  assert.equal(resolveExtensionMasterRating(revokedObj as never), null);
  assert.equal(
    resolveExtensionMasterRating(
      makeThrowingObject([
        'rating_score_5',
        'rating_score',
        'user_rating_weighted',
        'average_rating',
      ]) as never
    ),
    null
  );
  assert.equal(
    resolveExtensionMasterRating(Object.create({ rating_score_5: 4.9 })),
    null
  );

  // 5. selectFreshestSessionSignal: revoked proxy, throwing getters, invalid timestamps.
  const tabSig = {
    platform: 'shopee',
    title: 'Tab',
  } as ExtractedPageProductSignal;
  const quickSig = {
    platform: 'shopee',
    title: 'Quick',
  } as ExtractedPageProductSignal;
  assert.equal(
    selectFreshestSessionSignal(revokedObj as never, revokedObj as never),
    null
  );
  assert.equal(
    selectFreshestSessionSignal(
      makeThrowingObject(['signal', 'updatedAt', 'source']) as never,
      makeThrowingObject(['signal', 'updatedAt', 'source']) as never
    ),
    null
  );
  assert.equal(
    selectFreshestSessionSignal(
      { signal: tabSig, updatedAt: 1000, source: 'page' },
      {
        signal: quickSig,
        updatedAt: Number.POSITIVE_INFINITY,
        source: 'quick_query',
      }
    ),
    tabSig
  );
  assert.equal(
    selectFreshestSessionSignal(
      { signal: tabSig, updatedAt: Number.NaN, source: 'page' },
      { signal: quickSig, updatedAt: 500, source: 'quick_query' }
    ),
    quickSig
  );
  assert.equal(
    selectFreshestSessionSignal(
      { signal: tabSig, updatedAt: -0, source: 'page' },
      { signal: quickSig, updatedAt: -5, source: 'quick_query' }
    ),
    tabSig
  );

  // 6. sanitizeExtensionProductSignal: prototype-pollution keys, -0/bounds, lone surrogates, revoked proxies.
  const fromRevoked = sanitizeExtensionProductSignal(revokedObj as never);
  assert.equal(fromRevoked.platform, 'shopee');
  assert.equal(fromRevoked.canonicalUrl, '');
  assert.equal(fromRevoked.price, null);

  const fromThrowing = sanitizeExtensionProductSignal(
    makeThrowingObject([
      'platform',
      'canonicalUrl',
      'externalItemId',
      'externalShopId',
      'title',
      'selectedVariant',
      'price',
      'originalPrice',
      'ratingStar',
      'ratingCount',
      'skuId',
      'stockState',
      'stockQty',
      'extractorSource',
    ]) as never
  );
  assert.equal(fromThrowing.platform, 'shopee');
  assert.equal(fromThrowing.title, '');

  for (const protoKey of [
    '__proto__',
    'constructor',
    'prototype',
    'PROTOTYPE',
  ]) {
    const protoSanitized = sanitizeExtensionProductSignal({
      platform: 'shopee',
      canonicalUrl: 'https://shopee.vn/item-i.1.2\uD800\u0000',
      externalItemId: protoKey,
      externalShopId: protoKey,
      skuId: protoKey,
      title: `${'a'.repeat(499)}🔥\uD800\u0007 extra`,
      selectedVariant: `${'b'.repeat(199)}😀\uDC00\u0000 extra`,
      price: -0,
      originalPrice: -0,
      ratingStar: -0,
      ratingCount: -0,
      stockState: 'in_stock',
      stockQty: -0,
      extractorSource: 'dom',
    });
    assert.equal(protoSanitized.externalItemId, null);
    assert.equal(protoSanitized.externalShopId, null);
    assert.equal(protoSanitized.skuId, null);
    assert.equal(protoSanitized.price, null);
    assert.equal(protoSanitized.originalPrice, null);
    assert.equal(protoSanitized.ratingStar, null);
    assert.equal(protoSanitized.ratingCount, null);
    assert.equal(protoSanitized.stockQty, null);
    assert.equal(LONE_SURROGATE_RE.test(protoSanitized.canonicalUrl), false);
    assert.equal(LONE_SURROGATE_RE.test(protoSanitized.title), false);
    assert.equal(CONTROL_CHAR_RE.test(protoSanitized.title), false);
    assert.equal(Array.from(protoSanitized.title).length, 500);
    assert.equal(
      LONE_SURROGATE_RE.test(protoSanitized.selectedVariant ?? ''),
      false
    );
    assert.equal(Array.from(protoSanitized.selectedVariant ?? '').length, 200);
  }

  // Sub-1-VND price rounds to 0 and becomes null; non-safe-integer stockQty becomes null.
  const boundSanitized = sanitizeExtensionProductSignal({
    platform: 'shopee',
    canonicalUrl: 'https://shopee.vn/item-i.1.2',
    externalItemId: '123',
    externalShopId: '456',
    title: 'Phone',
    selectedVariant: null,
    price: 0.2,
    originalPrice: MAX_VALID_EXTENSION_VND_PRICE + 1,
    ratingStar: Number.NaN,
    ratingCount: Number.POSITIVE_INFINITY,
    stockState: 'in_stock',
    stockQty: Number.MAX_SAFE_INTEGER + 1,
    extractorSource: 'dom',
  });
  assert.equal(boundSanitized.price, null);
  assert.equal(boundSanitized.originalPrice, null);
  assert.equal(boundSanitized.ratingStar, null);
  assert.equal(boundSanitized.ratingCount, null);
  assert.equal(boundSanitized.stockQty, null);

  // buildProductSignalSignature, buildLookupParams, buildExtensionObservationV1, buildCrowdIngestPayload.
  assert.doesNotThrow(() => buildProductSignalSignature(revokedObj as never));
  const invalidModeParams = buildLookupParams(
    revokedObj as never,
    '__proto__' as unknown as 'pill'
  );
  assert.equal(invalidModeParams.get('mode'), 'pill');
  const crowdPayload = buildCrowdIngestPayload(revokedObj as never);
  assert.equal(crowdPayload.platform, 'shopee');
  assert.equal(crowdPayload.userConsentOptIn, true);

  assert.equal(
    buildExtensionObservationV1(
      revokedObj as never,
      new Date(Number.NaN),
      '2.0.0'
    ),
    null
  );
  assert.equal(
    buildExtensionObservationV1(revokedObj as never, revokedDate, '2.0.0'),
    null
  );
  assert.equal(
    buildExtensionObservationV1(
      revokedObj as never,
      null as unknown as Date,
      '2.0.0'
    ),
    null
  );
  assert.equal(
    buildExtensionObservationV1(
      {
        platform: 'shopee',
        canonicalUrl: 'https://shopee.vn/item-i.1.2',
        externalItemId: '2',
        externalShopId: '1',
        title: 'Phone',
        selectedVariant: null,
        price: 1_000_000,
        originalPrice: null,
        ratingStar: 4.8,
        ratingCount: 10,
      },
      new Date('2026-12-01T00:00:00.000Z'),
      '\u0000\uD800'
    ),
    null
  );

  // 7. escapeSafeExternalHref & resolveSafeApiRelativeUrl: bad fallbackUrl, lone surrogates, control chars.
  assert.equal(
    escapeSafeExternalHref('javascript:alert(1)', 'javascript:evil(2)'),
    DEFAULT_API_BASE_URL
  );
  assert.equal(
    escapeSafeExternalHref('javascript:alert(1)', 'https://rate.vn/\uD800'),
    DEFAULT_API_BASE_URL
  );
  assert.equal(
    escapeSafeExternalHref('javascript:alert(1)', revokedObj as never),
    DEFAULT_API_BASE_URL
  );
  const cleanExternal = escapeSafeExternalHref(
    'https://shopee.vn/item\uD800\u0000'
  );
  assert.equal(LONE_SURROGATE_RE.test(cleanExternal), false);
  assert.equal(new URL(cleanExternal).hostname, 'shopee.vn');

  const safeRel = resolveSafeApiRelativeUrl(
    'https://rate.vn',
    '/products/phone\uD800\u0007',
    '/fallback\uD800'
  );
  assert.equal(LONE_SURROGATE_RE.test(safeRel), false);
  assert.equal(new URL(safeRel).origin, DEFAULT_API_BASE_URL);
  assert.equal(new URL(safeRel).pathname, '/products/phone');

  // 8. Formatting & sparkline guards: -0, revoked proxies, throwing getters, control chars/surrogates.
  assert.equal(groupCzechIntegerString(null as unknown as string), '');
  assert.equal(groupCzechIntegerString('abc\uD800\u0000'), 'abc');
  assert.equal(normalizeExtensionPriceCurrency(' \u0000pct\uD800 '), 'PCT');
  assert.equal(resolveLookupPriceCurrency(revokedObj as never), 'VND');
  assert.equal(
    resolveLookupPriceCurrency({
      allOffers: makeThrowingArray() as never,
      topCheaperOffers: revokedArr as never,
    }),
    'VND'
  );
  assert.equal(isValidExtensionPrice(-0), false);
  assert.equal(isValidExtensionPrice(-0, 'PCT'), false);
  assert.equal(formatSafeExtensionVnd(-0, 'N/A\uD800\u0007'), 'N/A');
  assert.equal(
    formatSafeExtensionPrice(-0, { fallbackText: 'Empty\uD800\u0000' }),
    'Empty'
  );
  assert.equal(
    formatSafeExtensionPrice(-0, revokedObj as never),
    t('notAvailable')
  );
  assert.equal(formatSafeNumber(-0, { decimals: 1 }), '0.0');
  assert.equal(formatSafeNumber(-0, { decimals: -0 }), '0');
  assert.equal(formatSafeNumber('0x10', { fallback: 5 }), '5');
  assert.equal(formatSafeNumber('4.5\uD800', { fallback: 3 }), '3');
  assert.equal(formatSafeNumber(12, revokedObj as never), '12');
  assert.equal(
    sanitizeVerdictClassSuffix(' \u0000genuine_deal\uD800 '),
    'genuine_deal'
  );
  assert.equal(
    sanitizeVerdictClassSuffix(revokedObj as never),
    'insufficient_data'
  );

  assert.deepEqual(filterValidSparklinePrices(revokedArr as never), []);
  assert.deepEqual(
    filterValidSparklinePrices(makeThrowingArray() as never),
    []
  );
  assert.deepEqual(
    filterValidSparklinePrices([
      revokedObj as never,
      makeThrowingObject(['price']) as never,
      { price: Symbol('p') as unknown as number },
      { price: -0 },
      { price: Number.NaN },
      { price: Number.POSITIVE_INFINITY },
      { price: 120_000 },
    ]),
    [120_000]
  );

  // 9. Trust pill & lookup JSON payload guards.
  assert.equal(shouldRenderTrustPill(revokedObj as never), false);
  assert.equal(
    shouldRenderTrustPill(
      makeThrowingObject(['isAccessoryOrPart', 'matchStatus']) as never
    ),
    false
  );
  assert.equal(
    shouldRenderTrustPill(Object.create({ matchStatus: 'exact_listing' })),
    false
  );
  assert.deepEqual(parseLookupJsonPayload(revokedObj), { ok: false });
  assert.deepEqual(parseLookupJsonPayload(new Date()), { ok: false });
  assert.deepEqual(parseLookupJsonPayload({ ok: true, data: revokedObj }), {
    ok: false,
  });
  assert.deepEqual(parseLookupJsonPayload(makeThrowingObject(['ok', 'data'])), {
    ok: false,
  });

  // 10. sanitizeMerchantLogoUrl (DOS/Rate#3819): strict HTTPS-only MV3 CSP & SSRF guards.
  assert.equal(MAX_MERCHANT_LOGO_URL_LENGTH, 1_024);
  for (const [input, expected] of [
    [
      'https://cf.shopee.vn/file/vn-11134207-7r98o-shop-avatar_tn',
      'https://cf.shopee.vn/file/vn-11134207-7r98o-shop-avatar_tn',
    ],
    [
      '  https://salt.tikicdn.com/cache/w100/ts/seller/ab/cd/logo.png?w=64&q=80  ',
      'https://salt.tikicdn.com/cache/w100/ts/seller/ab/cd/logo.png?w=64&q=80',
    ],
    [
      'https://cdn.cellphones.com.vn:443/media/logo.webp',
      'https://cdn.cellphones.com.vn/media/logo.webp',
    ],
    [
      'https://img.lazcdn.com/g/p/store-logo.jpg#badge',
      'https://img.lazcdn.com/g/p/store-logo.jpg#badge',
    ],
  ] as const) {
    assert.equal(
      sanitizeMerchantLogoUrl(input),
      expected,
      `valid merchant logo URL must be accepted: ${input}`
    );
  }

  for (const badLogoUrl of [
    null,
    undefined,
    '',
    '   ',
    42,
    true,
    Symbol('logo'),
    {},
    [],
    revokedObj,
    // Non-HTTPS protocols
    'http://cf.shopee.vn/file/logo.png',
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'data:image/png;base64,iVBORw0KGgo=',
    'data:image/svg+xml,<svg onload=alert(1)>',
    'blob:https://rate.vn/1234',
    'file:///etc/passwd',
    'ftp://cdn.example.com/logo.png',
    'chrome-extension://abcdefghijklmnop/logo.png',
    '//cf.shopee.vn/file/logo.png',
    '/relative/logo.png',
    // Credentials & non-default ports
    'https://user:pass@cdn.example.com/logo.png',
    'https://user@cdn.example.com/logo.png',
    'https://@cdn.example.com/logo.png',
    'https://cdn.example.com:8443/logo.png',
    'https://cdn.example.com:80/logo.png',
    // Private, local, reserved, IP literals, single-label, trailing-dot hosts
    'https://localhost/logo.png',
    'https://sub.localhost/logo.png',
    'https://printer.local/logo.png',
    'https://api.internal/logo.png',
    'https://router.home.arpa/logo.png',
    'https://corp.lan/logo.png',
    'https://127.0.0.1/logo.png',
    'https://10.0.0.1/logo.png',
    'https://172.16.0.1/logo.png',
    'https://192.168.1.1/logo.png',
    'https://169.254.169.254/latest/meta-data/',
    'https://100.64.0.1/logo.png',
    'https://8.8.8.8/logo.png',
    'https://0x7f000001/logo.png',
    'https://2130706433/logo.png',
    'https://[::1]/logo.png',
    'https://[::ffff:127.0.0.1]/logo.png',
    'https://[fc00::1]/logo.png',
    'https://intranet/logo.png',
    'https://cdn.example.com./logo.png',
    // Active / vector document extensions (raw, uppercase, trailing slash, percent-encoded)
    'https://cdn.example.com/logo.svg',
    'https://cdn.example.com/logo.SVG',
    'https://cdn.example.com/logo.svgz',
    'https://cdn.example.com/logo.svg/preview',
    'https://cdn.example.com/logo.%73vg',
    'https://cdn.example.com/logo%2esvg',
    'https://cdn.example.com/logo%252esvg',
    'https://cdn.example.com/logo.%2573vg',
    'https://cdn.example.com/logo.%2553VG',
    'https://cdn.example.com/logo.svg,w=100',
    'https://cdn.example.com/logo.svg:large',
    'https://cdn.example.com/logo.svg.',
    'https://cdn.example.com/logo.svg%20',
    'https://cdn.example.com/logo.svg%23x',
    'https://cdn.example.com/logo.svg%00.png',
    'https://cdn.example.com/logo.png%00',
    'https://cdn.example.com/logo.png%0d%0a',
    'https://cdn.example.com/logo.svg?v=1',
    'https://cdn.example.com/logo.html',
    'https://cdn.example.com/logo.xhtml',
    'https://cdn.example.com/logo.xml',
    'https://cdn.example.com/logo.js',
    'https://cdn.example.com/logo.mjs',
    'https://cdn.example.com/logo.css',
    'https://cdn.example.com/logo.pdf',
    // SVG negotiation query parameters & encoded query attacks
    'https://cdn.example.com/img?format=svg',
    'https://cdn.example.com/img?format=svg,auto',
    'https://cdn.example.com/img?f=auto,svg',
    'https://cdn.example.com/img?fm=SVGZ',
    'https://cdn.example.com/img?ext=svg',
    'https://cdn.example.com/img?type=image%2Fsvg%2Bxml',
    'https://cdn.example.com/img?format=image%252Fsvg%252Bxml',
    'https://cdn.example.com/img?%2566ormat=svg',
    'https://cdn.example.com/img?mime=image/svg+xml',
    'https://cdn.example.com/img?output=svg',
    'https://cdn.example.com/img?q=ok%00',
    // Path traversal (including matrix params & double/triple encoding), malformed percent-encoding, backslashes, whitespace, control/format/surrogate chars
    'https://cdn.example.com/../secret.png',
    'https://cdn.example.com/a/%2e%2e/secret.png',
    'https://cdn.example.com/a/%25252e%25252e/secret.png',
    'https://cdn.example.com/a/..;/secret.png',
    'https://cdn.example.com/a/%2e%2e;/secret.png',
    'https://cdn.example.com/a/..%3b/secret.png',
    'https://cdn.example.com/a/%ZZ/logo.png',
    'https://cdn.example.com\\logo.png',
    'https://cdn.example.com/logo 1.png',
    'https://cdn.example.com/logo\n.png',
    'https://cdn.example.com/logo\u0000.png',
    'https://cdn.example.com/logo\u202E.png',
    'https://cdn.example.com/logo\uD800.png',
    // Oversized URLs
    `https://cdn.example.com/${'a'.repeat(MAX_MERCHANT_LOGO_URL_LENGTH)}.png`,
    `https://cdn.example.com/${'a'.repeat(4096)}.png`,
  ]) {
    assert.equal(
      sanitizeMerchantLogoUrl(badLogoUrl),
      null,
      `hostile merchant logo URL must be rejected: ${
        typeof badLogoUrl === 'string'
          ? badLogoUrl.slice(0, 80)
          : typeof badLogoUrl
      }`
    );
  }

  process.stdout.write('  ✅ [security-guards.ts] Guards verified\n');
}

async function testOnboardingGuards(): Promise<void> {
  const revokedObj = makeRevokedProxy({});

  // 1. sanitizeOnboardingText
  assert.equal(sanitizeOnboardingText(null), '');
  assert.equal(sanitizeOnboardingText(revokedObj), '');
  assert.equal(
    sanitizeOnboardingText('Hello\u0000\uD800 🔥\uDC00 world', 7),
    'Hello 🔥'
  );
  assert.equal(sanitizeOnboardingText('Hello', -0), '');
  assert.equal(sanitizeOnboardingText('Hello', Number.NaN), '');

  // 2. sanitizeOnboardingHref: only http:/https: without credentials/control chars/surrogates.
  for (const badHref of [
    null,
    undefined,
    123,
    revokedObj,
    '',
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'ftp://rate.vn/privacy',
    'chrome://settings',
    'https://user:pass@rate.vn/privacy-policy',
    'https://rate.vn/privacy\uD800',
    'https://rate.vn/privacy\u0000',
    'not a url',
  ]) {
    assert.equal(
      sanitizeOnboardingHref(badHref),
      DEFAULT_ONBOARDING_PRIVACY_URL
    );
  }
  assert.equal(
    DEFAULT_ONBOARDING_PRIVACY_URL,
    'https://rate.vn/privacy-policy'
  );
  assert.equal(
    sanitizeOnboardingHref('javascript:alert(1)', 'javascript:evil(2)'),
    DEFAULT_ONBOARDING_PRIVACY_URL
  );
  const validHttps = sanitizeOnboardingHref('https://rate.vn/privacy-policy');
  assert.equal(new URL(validHttps).protocol, 'https:');
  assert.equal(new URL(validHttps).hostname, 'rate.vn');
  assert.equal(new URL(validHttps).pathname, '/privacy-policy');
  const validHttp = sanitizeOnboardingHref('http://localhost:3000/privacy');
  assert.equal(new URL(validHttp).protocol, 'http:');
  assert.equal(new URL(validHttp).hostname, 'localhost');

  // 3. parseOnboardingConsentVersion
  for (const badVersion of [
    -0,
    0,
    -2,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    1.5,
    Number.MAX_SAFE_INTEGER + 1,
    '2',
    null,
    revokedObj,
  ]) {
    assert.equal(parseOnboardingConsentVersion(badVersion), 0);
  }
  assert.equal(parseOnboardingConsentVersion(2), 2);

  // 4. parseStoredConsentSnapshot
  assert.equal(parseStoredConsentSnapshot(null), null);
  assert.equal(parseStoredConsentSnapshot(revokedObj), null);
  assert.equal(parseStoredConsentSnapshot([]), null);
  assert.deepEqual(
    parseStoredConsentSnapshot(
      makeThrowingObject(['crowdContributeOptIn', 'crowdConsentVersion'])
    ),
    { optIn: false, consentVersion: 0 }
  );
  assert.deepEqual(
    parseStoredConsentSnapshot(
      Object.create({ crowdContributeOptIn: true, crowdConsentVersion: 2 })
    ),
    { optIn: false, consentVersion: 0 }
  );
  assert.deepEqual(
    parseStoredConsentSnapshot({
      crowdContributeOptIn: true,
      crowdConsentVersion: 2,
    }),
    { optIn: true, consentVersion: 2 }
  );

  // 5. parseConsentStorageChanges
  assert.equal(
    parseConsentStorageChanges(
      { crowdContributeOptIn: { newValue: true } },
      'sync'
    ),
    null
  );
  assert.equal(parseConsentStorageChanges(revokedObj, 'local'), null);
  assert.equal(
    parseConsentStorageChanges(
      Object.create({ crowdContributeOptIn: { newValue: true } }),
      'local'
    ),
    null
  );
  assert.deepEqual(
    parseConsentStorageChanges(
      {
        crowdContributeOptIn: revokedObj,
        crowdConsentVersion: { newValue: -0 },
      },
      'local'
    ),
    {
      hasOptIn: true,
      optIn: false,
      hasVersion: true,
      consentVersion: 0,
    }
  );
  assert.deepEqual(
    parseConsentStorageChanges(
      {
        crowdContributeOptIn: { newValue: true },
        crowdConsentVersion: { newValue: 2 },
      },
      'local'
    ),
    {
      hasOptIn: true,
      optIn: true,
      hasVersion: true,
      consentVersion: 2,
    }
  );

  // 6. isValidUpdateSettingsResponse
  assert.equal(isValidUpdateSettingsResponse(null, true), false);
  assert.equal(isValidUpdateSettingsResponse(revokedObj, true), false);
  assert.equal(
    isValidUpdateSettingsResponse(makeThrowingObject(['ok', 'settings']), true),
    false
  );
  assert.equal(
    isValidUpdateSettingsResponse(
      Object.create({ ok: true, settings: { crowdContributeOptIn: true } }),
      true
    ),
    false
  );
  assert.equal(
    isValidUpdateSettingsResponse({ ok: true, settings: revokedObj }, true),
    false
  );
  assert.equal(
    isValidUpdateSettingsResponse(
      { ok: true, settings: { crowdContributeOptIn: true } },
      false
    ),
    false
  );
  assert.equal(
    isValidUpdateSettingsResponse(
      { ok: true, settings: { crowdContributeOptIn: true } },
      true
    ),
    true
  );

  // 7. sanitizeOnboardingDocumentLinks
  const attrs = new Map<string, string>([['href', 'javascript:alert(1)']]);
  const goodAttrs = new Map<string, string>([
    ['href', 'https://rate.vn/privacy-policy'],
  ]);
  const badLink = {
    getAttribute: (k: string) => attrs.get(k) ?? null,
    setAttribute: (k: string, v: string) => attrs.set(k, v),
  };
  const goodLink = {
    getAttribute: (k: string) => goodAttrs.get(k) ?? null,
    setAttribute: (k: string, v: string) => goodAttrs.set(k, v),
  };
  const throwingLink = {
    getAttribute: () => {
      throw new Error('throwing link');
    },
    setAttribute: () => {
      throw new Error('throwing link');
    },
  };
  sanitizeOnboardingDocumentLinks({
    querySelectorAll: () => [badLink, goodLink, throwingLink, revokedObj],
  } as unknown as Document);
  assert.equal(attrs.get('href'), DEFAULT_ONBOARDING_PRIVACY_URL);
  assert.equal(goodAttrs.get('href'), 'https://rate.vn/privacy-policy');
  assert.doesNotThrow(() =>
    sanitizeOnboardingDocumentLinks(revokedObj as unknown as Document)
  );

  // 8. End-to-end onboarding runtime with hostile/revoked DOM and storage responses.
  const g = globalThis as Record<string, unknown>;
  const saved = ['chrome', 'document'].map(
    (k) => [k, Object.getOwnPropertyDescriptor(g, k)] as const
  );
  try {
    let onDomReady: (() => void) | undefined;
    const clicks: Array<() => void> = [];
    const statusEl = { textContent: '' };
    const linkHref = { value: 'javascript:alert(1)' };
    g.document = {
      documentElement: {},
      title: '',
      querySelectorAll: (sel: string) =>
        sel === 'a[href]'
          ? [
              {
                getAttribute: () => linkHref.value,
                setAttribute: (_k: string, v: string) => {
                  linkHref.value = v;
                },
              },
            ]
          : [],
      getElementById: (id: string) => {
        if (id === 'btn-yes') {
          return {
            setAttribute: () => {
              throw new Error('throwing setAttribute');
            },
            classList: revokedObj,
            addEventListener: (ev: string, cb: () => void) => {
              if (ev === 'click') clicks.push(cb);
            },
          };
        }
        if (id === 'btn-no') return revokedObj;
        if (id === 'status') return statusEl;
        return null;
      },
      addEventListener: (ev: string, cb: () => void) => {
        if (ev === 'DOMContentLoaded') onDomReady = cb;
      },
    };
    g.chrome = {
      runtime: {
        sendMessage: async () => revokedObj,
      },
      storage: {
        local: {
          get: async () => revokedObj,
        },
        onChanged: {
          addListener: () => {
            throw new Error('throwing addListener');
          },
        },
      },
    };

    await import(
      new URL('./onboarding/onboarding.js?case=3322', import.meta.url).href
    );
    assert.ok(onDomReady, 'DOMContentLoaded listener must be registered');
    assert.doesNotThrow(() => onDomReady!());
    assert.equal(linkHref.value, DEFAULT_ONBOARDING_PRIVACY_URL);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(clicks.length, 1);
    clicks[0]!();
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(statusEl.textContent.length > 0);
    assert.equal(LONE_SURROGATE_RE.test(statusEl.textContent), false);
    assert.equal(CONTROL_CHAR_RE.test(statusEl.textContent), false);
  } finally {
    for (const [k, desc] of saved) {
      if (desc) Object.defineProperty(g, k, desc);
      else delete g[k];
    }
  }
  process.stdout.write('  ✅ [onboarding/onboarding.ts] Guards verified\n');
}

async function main(): Promise<void> {
  process.stdout.write(
    '🛡️ Running Extension Security Guards Hardening Suite (#3322)...\n'
  );
  testSurrogateSafeGuards();
  testSecurityGuards();
  await testOnboardingGuards();
  process.stdout.write(
    '✅ Extension Security Guards Hardening Suite passed!\n'
  );
}

main().catch((err: unknown) => {
  process.stderr.write(
    `${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`
  );
  process.exit(1);
});
