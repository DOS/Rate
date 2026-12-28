/// <reference types="node" />
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setUiLocale } from '../i18n.js';
import { MAX_VALID_EXTENSION_VND_PRICE } from '../security-guards.js';
import {
  AI_DEAL_HUNT_WATCHLIST_HASH,
  MAX_AI_DEAL_HUNT_INTENT_LEN,
  SMART_TARGET_MIN_FLOOR_VND,
  buildExtensionAiDealHuntHref,
  buildExtensionCompareAlternativesHref,
  getBuyOrWaitHandoffCopy,
  isSmartTargetReached,
  resolveBuyOrWaitHandoffLocale,
  sanitizeCompareSlug,
  stepSmartTargetPriceVnd,
} from './buy-or-wait-handoff.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function decodeHtmlAttr(href: string): string {
  return href
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function testCopyAndLocaleResolution(): void {
  try {
    setUiLocale('vi');
    assert.equal(resolveBuyOrWaitHandoffLocale(undefined), 'vi');
    assert.equal(resolveBuyOrWaitHandoffLocale('en-US'), 'en');
    assert.equal(resolveBuyOrWaitHandoffLocale('vi_VN'), 'vi');

    const viCopy = getBuyOrWaitHandoffCopy();
    assert.equal(
      viCopy.targetReachedPill,
      '\u0110\u00e3 ch\u1ea1m m\u1ee5c ti\u00eau'
    );
    assert.equal(
      viCopy.aiDealHuntLabel,
      'AI s\u0103n deal t\u01b0\u01a1ng t\u1ef1'
    );
    assert.equal(
      viCopy.aiDealHuntProminentLabel,
      'AI s\u0103n deal r\u1ebb h\u01a1n'
    );
    assert.equal(viCopy.formatCompactVnd(27_900_000), '27,9 tri\u1ec7u');
    assert.equal(viCopy.formatCompactVnd(850_000), '850k');
    assert.equal(viCopy.compareAlternativesLabel, 'So s\u00e1nh thay th\u1ebf');
    assert.equal(viCopy.stepperDownLabel, '-5%');
    assert.equal(viCopy.stepperUpLabel, '+5%');
    assert.ok(viCopy.stepperDownAria.startsWith(viCopy.stepperDownLabel));
    assert.ok(viCopy.stepperUpAria.startsWith(viCopy.stepperUpLabel));

    setUiLocale('en');
    assert.equal(resolveBuyOrWaitHandoffLocale(undefined), 'en');
    const enCopy = getBuyOrWaitHandoffCopy();
    assert.equal(enCopy.targetReachedPill, 'Target Reached');
    assert.equal(enCopy.aiDealHuntLabel, 'AI Deal Hunt');
    assert.equal(enCopy.aiDealHuntProminentLabel, 'Hunt a Better Deal with AI');
    assert.equal(enCopy.formatCompactVnd(27_900_000), '27.9M VND');
    assert.equal(enCopy.formatCompactVnd(850_000), '850k VND');
    assert.equal(enCopy.compareAlternativesLabel, 'Compare Alternatives');
    assert.equal(enCopy.stepperDownLabel, '-5%');
    assert.equal(enCopy.stepperUpLabel, '+5%');
    assert.ok(enCopy.stepperDownAria.startsWith(enCopy.stepperDownLabel));
    assert.ok(enCopy.stepperUpAria.startsWith(enCopy.stepperUpLabel));

    for (const copy of [viCopy, enCopy]) {
      const sample = [
        copy.aiDealHuntLabel,
        copy.aiDealHuntProminentLabel,
        copy.aiDealHuntAriaPrefix,
        copy.compareAlternativesLabel,
        copy.stepperGroupAria,
        copy.stepperDownLabel,
        copy.stepperUpLabel,
        copy.stepperDownAria,
        copy.stepperUpAria,
        copy.hitBadgeTitle,
        copy.targetReachedPill,
        copy.defaultProductLabel,
        copy.formatSingleQuery('iPhone 16', copy.formatPriceHint('25M VND')),
      ].join(' | ');
      assert.equal(/[\u2013\u2014]/.test(sample), false);
      assert.equal(/\/10\b|thang 10/i.test(sample), false);
    }
  } finally {
    setUiLocale(null);
  }
}

function testBuildExtensionAiDealHuntHref(): void {
  // Canonical URL in English with explicit suggestedTargetPriceVnd
  const enHref = buildExtensionAiDealHuntHref({
    apiBaseUrl: 'https://rate.vn',
    productName: 'Apple iPhone 16 Pro 256GB',
    categorySlug: 'smartphones',
    suggestedTargetPriceVnd: 27_990_000,
    lowestInStockPriceVnd: 29_500_000,
    locale: 'en',
  });
  const enParsed = new URL(decodeHtmlAttr(enHref));
  assert.equal(enParsed.origin, 'https://rate.vn');
  assert.equal(enParsed.pathname, '/watchlist');
  assert.equal(enParsed.hash, AI_DEAL_HUNT_WATCHLIST_HASH);
  assert.equal(enParsed.searchParams.get('edited'), '1');
  assert.equal(enParsed.searchParams.get('cat'), 'smartphones');
  assert.equal(enParsed.searchParams.get('maxPrice'), '27990000');
  assert.equal(enParsed.searchParams.get('trusted'), '1');
  assert.equal(enParsed.searchParams.get('genuine'), '1');
  assert.deepEqual(
    [...enParsed.searchParams.keys()],
    ['intent', 'edited', 'cat', 'maxPrice', 'trusted', 'genuine']
  );
  assert.ok(
    enParsed.searchParams.get('intent')!.includes('Apple iPhone 16 Pro 256GB')
  );
  assert.ok(enParsed.searchParams.get('intent')!.includes('28M VND'));
  assert.equal(enHref.includes('&amp;edited=1'), true);

  // Fallback to 5% discounted lowestInStockPriceVnd when suggestedTargetPriceVnd is null
  const viHref = buildExtensionAiDealHuntHref({
    apiBaseUrl: 'http://localhost:3000/',
    productName: 'Samsung Galaxy S25 Ultra',
    categorySlug: 'smartphones',
    suggestedTargetPriceVnd: null,
    lowestInStockPriceVnd: 30_000_000,
    locale: 'vi',
  });
  const viParsed = new URL(decodeHtmlAttr(viHref));
  assert.equal(viParsed.origin, 'http://localhost:3000');
  assert.equal(viParsed.pathname, '/watchlist');
  assert.equal(viParsed.searchParams.get('maxPrice'), '28500000');
  assert.ok(viParsed.searchParams.get('intent')!.includes('28,5 tri\u1ec7u'));

  // Disallowed origin falls back to https://rate.vn, legacy www canonicalizes
  const evilOrigin = new URL(
    decodeHtmlAttr(
      buildExtensionAiDealHuntHref({
        apiBaseUrl: 'https://evil.example',
        productName: 'MacBook Air M3',
        categorySlug: 'laptops',
        suggestedTargetPriceVnd: 24_000_000,
        locale: 'en',
      })
    )
  );
  assert.equal(evilOrigin.origin, 'https://rate.vn');

  const wwwOrigin = new URL(
    decodeHtmlAttr(
      buildExtensionAiDealHuntHref({
        apiBaseUrl: 'https://www.rate.vn/',
        productName: 'MacBook Air M3',
        locale: 'en',
      })
    )
  );
  assert.equal(wwwOrigin.origin, 'https://rate.vn');

  // Non-retail / unknown / injection category slugs are omitted
  for (const badCat of [
    'bank-savings',
    'banks',
    'restaurants',
    'hotels',
    '../admin',
    '__proto__',
    'unknown-cat',
    '',
  ]) {
    const parsed = new URL(
      decodeHtmlAttr(
        buildExtensionAiDealHuntHref({
          apiBaseUrl: 'https://rate.vn',
          productName: 'Widget',
          categorySlug: badCat,
          suggestedTargetPriceVnd: 500_000,
          locale: 'en',
        })
      )
    );
    assert.equal(
      parsed.searchParams.has('cat'),
      false,
      `cat must be omitted for ${badCat}`
    );
  }

  // Non-VND currency and invalid / out-of-range prices omit maxPrice
  for (const caseInput of [
    { currency: 'PCT', suggestedTargetPriceVnd: 5_000 },
    { currency: 'USD', suggestedTargetPriceVnd: 5_000 },
    { suggestedTargetPriceVnd: 999 },
    { suggestedTargetPriceVnd: 0 },
    { suggestedTargetPriceVnd: -5_000 },
    { suggestedTargetPriceVnd: -0 },
    { suggestedTargetPriceVnd: Number.NaN },
    { suggestedTargetPriceVnd: Number.POSITIVE_INFINITY },
    { suggestedTargetPriceVnd: MAX_VALID_EXTENSION_VND_PRICE + 1 },
    { suggestedTargetPriceVnd: '20000000' as unknown as number },
  ]) {
    const parsed = new URL(
      decodeHtmlAttr(
        buildExtensionAiDealHuntHref({
          apiBaseUrl: 'https://rate.vn',
          productName: 'Widget',
          locale: 'en',
          ...caseInput,
        })
      )
    );
    assert.equal(parsed.searchParams.has('maxPrice'), false);
  }

  // XSS, control chars, em/en-dashes, /10, lone surrogates, and long emoji strings
  const xssHref = buildExtensionAiDealHuntHref({
    apiBaseUrl: 'https://rate.vn',
    productName:
      '<img src=x onerror=alert(1)> \u2014 "pro"\u0000 9/10 \uD800' +
      ' \uD83D\uDE80'.repeat(100),
    categorySlug: 'smartphones',
    suggestedTargetPriceVnd: 10_000_000.4,
    locale: 'en',
  });
  assert.equal(xssHref.includes('<img'), false);
  assert.equal(xssHref.includes('javascript:'), false);
  assert.equal(/[\u2013\u2014]/.test(xssHref), false);
  assert.ok(xssHref.length <= 2_100);
  const xssParsed = new URL(decodeHtmlAttr(xssHref));
  assert.equal(xssParsed.origin, 'https://rate.vn');
  assert.equal(xssParsed.hash, AI_DEAL_HUNT_WATCHLIST_HASH);
  assert.equal(xssParsed.searchParams.get('maxPrice'), '10000000');
  const intent = xssParsed.searchParams.get('intent') ?? '';
  assert.ok(Array.from(intent).length <= MAX_AI_DEAL_HUNT_INTENT_LEN);
  assert.equal(/\/10\b/.test(intent), false);
  assert.equal(/[\u2013\u2014]/.test(intent), false);
  assert.equal(
    /[\uD800-\uDFFF]/.test(
      intent.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, '')
    ),
    false
  );

  // Prototype-poisoned / null inputs safely fall back to canonical Rate URL
  const protoInput = Object.create({
    apiBaseUrl: 'https://evil.example',
    productName: 'Poisoned',
    categorySlug: 'smartphones',
    suggestedTargetPriceVnd: 10_000_000,
  }) as Record<string, unknown>;
  for (const badInput of [null, undefined, [], protoInput]) {
    const parsed = new URL(
      decodeHtmlAttr(
        buildExtensionAiDealHuntHref(
          badInput as Parameters<typeof buildExtensionAiDealHuntHref>[0]
        )
      )
    );
    assert.equal(parsed.origin, 'https://rate.vn');
    assert.equal(parsed.pathname, '/watchlist');
    assert.equal(parsed.hash, AI_DEAL_HUNT_WATCHLIST_HASH);
  }
}

function testIsSmartTargetReached(): void {
  // Positive cases: live <= target for finite positive VND
  assert.equal(
    isSmartTargetReached({
      livePriceVnd: 25_000_000,
      pinnedTargetVnd: 26_000_000,
      currency: 'VND',
    }),
    true
  );
  assert.equal(
    isSmartTargetReached({
      livePriceVnd: 26_000_000,
      pinnedTargetVnd: 26_000_000,
      currency: 'vnd',
    }),
    true
  );
  assert.equal(
    isSmartTargetReached({
      livePriceVnd: 100_000,
      pinnedTargetVnd: 100_000,
    }),
    true
  );

  // Above target
  assert.equal(
    isSmartTargetReached({
      livePriceVnd: 26_000_001,
      pinnedTargetVnd: 26_000_000,
      currency: 'VND',
    }),
    false
  );
  assert.equal(
    isSmartTargetReached({
      livePriceVnd: 1_000.5,
      pinnedTargetVnd: 1_000,
      currency: 'VND',
    }),
    false
  );

  // Null, undefined, NaN, Infinity, <= 0, -0, non-number, out-of-range
  for (const bad of [
    null,
    undefined,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    0,
    -0,
    -1,
    '100000',
    MAX_VALID_EXTENSION_VND_PRICE + 1,
  ]) {
    assert.equal(
      isSmartTargetReached({
        livePriceVnd: bad,
        pinnedTargetVnd: 26_000_000,
        currency: 'VND',
      }),
      false
    );
    assert.equal(
      isSmartTargetReached({
        livePriceVnd: 10_000_000,
        pinnedTargetVnd: bad,
        currency: 'VND',
      }),
      false
    );
  }

  // Non-VND currencies
  for (const badCurrency of ['PCT', 'USD', 'EUR', 123, {}]) {
    assert.equal(
      isSmartTargetReached({
        livePriceVnd: 10_000_000,
        pinnedTargetVnd: 20_000_000,
        currency: badCurrency,
      }),
      false
    );
  }

  // Prototype-poisoned / malformed inputs
  const protoInput = Object.create({
    livePriceVnd: 10_000_000,
    pinnedTargetVnd: 20_000_000,
    currency: 'VND',
  }) as Record<string, unknown>;
  assert.equal(isSmartTargetReached(protoInput), false);
  assert.equal(isSmartTargetReached(null), false);
  assert.equal(isSmartTargetReached(undefined), false);
}

function testBuildExtensionCompareAlternativesHref(): void {
  const href = buildExtensionCompareAlternativesHref({
    apiBaseUrl: 'https://rate.vn',
    categorySlug: 'smartphones',
    slug: 'iphone-16-pro-256gb',
  });
  assert.ok(href);
  assert.equal(
    href,
    'https://rate.vn/compare?cat=smartphones&amp;slugs=iphone-16-pro-256gb'
  );
  const parsed = new URL(decodeHtmlAttr(href!));
  assert.equal(parsed.origin, 'https://rate.vn');
  assert.equal(parsed.pathname, '/compare');
  assert.equal(parsed.searchParams.get('cat'), 'smartphones');
  assert.equal(parsed.searchParams.get('slugs'), 'iphone-16-pro-256gb');

  // Disallowed origin falls back to https://rate.vn; localhost allowed
  const evil = buildExtensionCompareAlternativesHref({
    apiBaseUrl: 'https://evil.example',
    categorySlug: 'laptops',
    slug: 'macbook-air-m3',
  });
  assert.equal(
    evil,
    'https://rate.vn/compare?cat=laptops&amp;slugs=macbook-air-m3'
  );
  const local = buildExtensionCompareAlternativesHref({
    apiBaseUrl: 'http://localhost:3000/',
    categorySlug: 'laptops',
    slug: 'macbook-air-m3',
  });
  assert.equal(
    local,
    'http://localhost:3000/compare?cat=laptops&amp;slugs=macbook-air-m3'
  );

  // Exclude non-retail, place, org, bank-savings, and unknown categories
  for (const badCat of [
    'bank-savings',
    'banks',
    'bank-branches',
    'restaurants',
    'cafes',
    'hotels',
    'chains',
    'unknown-cat',
    '../admin',
    '__proto__',
    '',
  ]) {
    assert.equal(
      buildExtensionCompareAlternativesHref({
        apiBaseUrl: 'https://rate.vn',
        categorySlug: badCat,
        slug: 'iphone-16-pro-256gb',
      }),
      null,
      `compare link must be null for category ${badCat}`
    );
  }

  // Reject unsafe slugs
  for (const badSlug of [
    '',
    'a',
    '../etc/passwd',
    'foo..bar',
    'foo/bar',
    'bad slug',
    '__proto__',
    'constructor',
    'prototype',
    'null',
    'undefined',
    'x'.repeat(121),
    'bad\u0000slug',
    'bad\uD800slug',
    'a,b',
  ]) {
    assert.equal(sanitizeCompareSlug(badSlug), null);
    assert.equal(
      buildExtensionCompareAlternativesHref({
        apiBaseUrl: 'https://rate.vn',
        categorySlug: 'smartphones',
        slug: badSlug,
      }),
      null,
      `compare link must be null for slug ${badSlug}`
    );
  }

  // Prototype-poisoned / null inputs return null
  const protoInput = Object.create({
    apiBaseUrl: 'https://rate.vn',
    categorySlug: 'smartphones',
    slug: 'iphone-16-pro-256gb',
  }) as Record<string, unknown>;
  assert.equal(buildExtensionCompareAlternativesHref(protoInput), null);
  assert.equal(buildExtensionCompareAlternativesHref(null), null);
  assert.equal(buildExtensionCompareAlternativesHref(undefined), null);
}

function testStepSmartTargetPriceVnd(): void {
  // Deterministic -5% / +5% rounding across tiers
  assert.equal(stepSmartTargetPriceVnd(20_000_000, -5), 19_000_000);
  assert.equal(stepSmartTargetPriceVnd(20_000_000, 5), 21_000_000);
  assert.equal(stepSmartTargetPriceVnd(26_500_000, -5), 25_200_000);
  assert.equal(stepSmartTargetPriceVnd(26_500_000, 5), 27_800_000);
  assert.equal(stepSmartTargetPriceVnd(1_000_000, -5), 950_000);
  assert.equal(stepSmartTargetPriceVnd(1_000_000, 5), 1_100_000);
  assert.equal(stepSmartTargetPriceVnd(100_000, -5), 95_000);
  assert.equal(stepSmartTargetPriceVnd(100_000, 5), 110_000);
  assert.equal(stepSmartTargetPriceVnd(20_000_000, 0), 20_000_000);

  // Clamps cleanly at floor and max valid VND price
  assert.equal(
    stepSmartTargetPriceVnd(10_500, -5, SMART_TARGET_MIN_FLOOR_VND),
    10_000
  );
  assert.equal(stepSmartTargetPriceVnd(10_000, -5), 10_000);
  assert.equal(stepSmartTargetPriceVnd(10_000, -150, 10_000), 10_000);
  assert.equal(stepSmartTargetPriceVnd(5_000, -5, 4_000), 5_000);
  assert.equal(
    stepSmartTargetPriceVnd(MAX_VALID_EXTENSION_VND_PRICE, 5),
    MAX_VALID_EXTENSION_VND_PRICE
  );
  assert.equal(
    stepSmartTargetPriceVnd(990_000_000, 5),
    MAX_VALID_EXTENSION_VND_PRICE
  );

  // Reject invalid currentVnd / deltaPct
  for (const badPrice of [
    null,
    undefined,
    0,
    -0,
    -10_000,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    MAX_VALID_EXTENSION_VND_PRICE + 1,
    '20000000',
  ]) {
    assert.equal(stepSmartTargetPriceVnd(badPrice, 5), null);
  }
  for (const badDelta of [
    null,
    undefined,
    -0,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    '-5',
  ]) {
    assert.equal(stepSmartTargetPriceVnd(20_000_000, badDelta), null);
  }
}

function testSourceHygiene(): void {
  const src = fs.readFileSync(
    path.resolve(__dirname, 'buy-or-wait-handoff.ts'),
    'utf8'
  );
  const vietnameseLetter =
    /[\u00e0\u00e1\u00e2\u00e3\u00e8\u00e9\u00ea\u00ec\u00ed\u00f2\u00f3\u00f4\u00f5\u00f9\u00fa\u00fd\u0103\u0111\u0129\u0169\u01a1\u01b0\u00c0\u00c1\u00c2\u00c3\u00c8\u00c9\u00ca\u00cc\u00cd\u00d2\u00d3\u00d4\u00d5\u00d9\u00da\u00dd\u0102\u0110\u0128\u0168\u01a0\u01af\u1ea0-\u1ef9]/;
  assert.equal(
    vietnameseLetter.test(src),
    false,
    'buy-or-wait-handoff.ts must use \\uXXXX escapes instead of raw Vietnamese letters'
  );
  assert.equal(
    /[\u2013\u2014]/.test(src),
    false,
    'buy-or-wait-handoff.ts must not contain Unicode en/em dashes'
  );
  assert.equal(
    /\/10\b|thang 10/i.test(src),
    false,
    'buy-or-wait-handoff.ts must not contain /10 rating strings'
  );
}

function main(): void {
  testCopyAndLocaleResolution();
  testBuildExtensionAiDealHuntHref();
  testIsSmartTargetReached();
  testBuildExtensionCompareAlternativesHref();
  testStepSmartTargetPriceVnd();
  testSourceHygiene();
  process.stdout.write('All buy-or-wait-handoff tests passed (6 groups).\n');
}

main();
