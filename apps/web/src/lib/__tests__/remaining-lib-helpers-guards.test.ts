import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { analyzerCopy, listingReviewSummary } from '../analyzer-copy';
import { formatBankTypeLabel, sanitizeBankType } from '../bank-type-format';
import { pickClientMessages } from '../client-messages';
import {
  compareCellSegments,
  plainCompareCell,
  specPart,
} from '../compare-cell';
import { compareCategoryParam } from '../compare-params';
import { contentLang, isVietnamese } from '../content-lang';
import {
  discountVerdictCopy,
  type VerdictTranslator,
} from '../discount-verdict-copy';
import { itemSizePanelPath, shouldLazyLoadSizes } from '../item-size-panel';
import {
  hasReviewRiskEvidence,
  knownDosafeRiskScore,
  merchantRiskTone,
  reviewRiskScoreOrNull,
} from '../merchant-risk-tone';
import {
  bayesianTierKey,
  radarExplanation,
  resolveDisplayVariantName,
} from '../product-detail-copy';
import type { OfferDiscountAnalysis } from '../rate-api';
import { normalizeRateLocale } from '../rate-i18n';
import { startRenderTiming } from '../render-timing';
import { formatServerTiming } from '../server-timing';
import {
  formatHostingProviderTypeLabel,
  formatTelecomProviderTypeLabel,
  sanitizeHostingProviderType,
  sanitizeTelecomProviderType,
} from '../service-provider-type-format';
import {
  applySidebarBankTypeSelect,
  applySidebarDistrictSelect,
  applySidebarProvinceSelect,
  applySidebarProviderTypeSelect,
  applySidebarRelationToggle,
  applySidebarSectorSelect,
  resolveSidebarBrandHeaderKey,
  resolveSidebarKeywordHeaderKey,
  sanitizeSidebarAdminCode,
  sanitizeSidebarRelationValues,
} from '../sidebar-copy';
import { formatSliderNumber, sliderValueText } from '../slider-value-text';
import { trimOuterChars, trimTrailingChars } from '../string-trim';
import {
  applyThemeChoice,
  followSystemTheme,
  readThemeChoice,
  resolveTheme,
  THEME_INIT_SCRIPT,
  THEME_INIT_SCRIPT_HASH,
} from '../theme';
import { localizeVariantLabel } from '../variant-label-locale';
import { isSizeRequiredAnswer, watchlistSizeChoices } from '../watchlist-sizes';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeSparseHoleWatcher(
  length: number,
  entries: Array<[number, unknown]>
): { proxy: unknown[]; holeReads: string[] } {
  const sparse = new Array<unknown>(length);
  const populated = new Set<string>();
  for (const [idx, val] of entries) {
    sparse[idx] = val;
    populated.add(String(idx));
  }
  const holeReads: string[] = [];
  const proxy = new Proxy(sparse, {
    get(target, prop, receiver) {
      if (
        typeof prop === 'string' &&
        /^\d+$/.test(prop) &&
        !populated.has(prop)
      ) {
        holeReads.push(prop);
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return { proxy, holeReads };
}

function main() {
  console.warn('Testing remaining lib helpers guards (#3285)...');

  // 1. sidebar-copy.ts
  {
    assert.equal(
      resolveSidebarKeywordHeaderKey('__proto__'),
      'sidebar.keywordHeader'
    );
    assert.equal(
      resolveSidebarKeywordHeaderKey('constructor'),
      'sidebar.keywordHeader'
    );
    assert.equal(
      resolveSidebarBrandHeaderKey('__proto__'),
      'sidebar.brandHeader'
    );
    assert.equal(
      resolveSidebarBrandHeaderKey('prototype'),
      'sidebar.brandHeader'
    );
    assert.equal(sanitizeSidebarAdminCode('__proto__'), null);
    assert.equal(sanitizeSidebarAdminCode('ha-noi\r\n'), 'ha-noi');
    assert.deepEqual(
      sanitizeSidebarRelationValues(
        `__proto__,constructor,prototype,alpha\uD800,alpha,${' '.repeat(20_000)}`
      ),
      ['alpha']
    );
    const revokedParams = makeRevokedProxy(new URLSearchParams());
    applySidebarRelationToggle(revokedParams, 'rel_brand', 'apple');
    applySidebarProvinceSelect(revokedParams, 'hcm');
    applySidebarDistrictSelect(revokedParams, 'q1');
    applySidebarSectorSelect(revokedParams, 'cafes');
    applySidebarProviderTypeSelect(revokedParams, 'global_cloud');
    applySidebarBankTypeSelect(revokedParams, 'digital_bank');
  }

  // 2. analyzer-copy.ts
  {
    assert.deepEqual(analyzerCopy(null as unknown as string), { text: '' });
    const lone = analyzerCopy('Good\uD800product\uDC00');
    assert.ok('text' in lone);
    assert.ok(!LONE_SURROGATE_RE.test(lone.text));
    const longInput = 'a'.repeat(20_000);
    const bounded = analyzerCopy(longInput);
    assert.ok('text' in bounded && bounded.text.length <= 4_000);
    assert.equal(listingReviewSummary(null), null);
    const longSummary = listingReviewSummary(
      `Great\uD800 ${'x'.repeat(20_000)}`
    );
    assert.ok(
      longSummary === null ||
        (!LONE_SURROGATE_RE.test(longSummary) && longSummary.length <= 4_200)
    );
  }

  // 3. product-detail-copy.ts
  {
    const revoked = makeRevokedProxy({
      confidenceTier: 'high' as const,
      effectiveWeightSum: 10,
    });
    assert.equal(bayesianTierKey(revoked), 'bayesianTierPrior');
    assert.equal(bayesianTierKey(new Date() as never), 'bayesianTierPrior');
    const throwingSummary = Object.defineProperty({}, 'confidenceTier', {
      get() {
        throw new Error('boom');
      },
      enumerable: true,
    });
    assert.equal(
      bayesianTierKey(throwingSummary as never),
      'bayesianTierPrior'
    );

    assert.equal(resolveDisplayVariantName('  Default  '), null);
    const longVariant = resolveDisplayVariantName(`${'A'.repeat(2_000)}\uD800`);
    assert.ok(longVariant !== null);
    assert.ok(longVariant.length <= 512);
    assert.ok(!LONE_SURROGATE_RE.test(longVariant));

    assert.equal(radarExplanation(makeRevokedProxy({}) as never), null);
    const badDeal = {
      verdict: 'genuine_deal' as const,
      genuineDeal: {
        marketOfferCount: 3,
        savingsVsMedianVnd: Number.NaN,
        savingsVsMedianPct: Number.POSITIVE_INFINITY,
        merchantName: `${'Shop'.repeat(200)}\uD800\r\n`,
        platform: 'shopee\uDC00',
      },
    };
    const explained = radarExplanation(badDeal as never, 'en\uD800');
    assert.ok(explained && explained.key === 'radarExplanationGenuineDeal');
    assert.ok(!LONE_SURROGATE_RE.test(explained.values.merchant));
    assert.ok(!LONE_SURROGATE_RE.test(explained.values.platform));
    assert.equal(explained.values.savings, '0');
    assert.equal(explained.values.pct, '0');
  }

  // 4. discount-verdict-copy.ts
  {
    const simpleT: VerdictTranslator = (key, values) =>
      `${key}:${JSON.stringify(values ?? {})}`;
    assert.deepEqual(
      discountVerdictCopy(null as unknown as VerdictTranslator, {} as never),
      { label: '', explanation: '' }
    );
    const revokedAnalysis = makeRevokedProxy({
      verdict: 'fake_discount',
    }) as unknown as OfferDiscountAnalysis;
    const revokedCopy = discountVerdictCopy(simpleT, revokedAnalysis, 'en');
    assert.equal(revokedCopy.label, 'labelNormal:{}');

    const dateCopy = discountVerdictCopy(
      simpleT,
      new Date() as unknown as OfferDiscountAnalysis,
      'en'
    );
    assert.equal(dateCopy.label, 'labelNormal:{}');

    const throwingAnalysis = {};
    for (const key of [
      'verdict',
      'currency',
      'price_current',
      'price_original',
      'historical_median_price',
      'historical_max_price',
      'claimed_discount_pct',
      'real_discount_vs_median_pct',
    ]) {
      Object.defineProperty(throwingAnalysis, key, {
        get() {
          throw new Error(`getter ${key} exploded`);
        },
        enumerable: true,
      });
    }
    const throwingCopy = discountVerdictCopy(
      simpleT,
      throwingAnalysis as OfferDiscountAnalysis,
      'en\uD800\r\n'
    );
    assert.equal(throwingCopy.label, 'labelNormal:{}');

    const weirdNumbers = discountVerdictCopy(
      simpleT,
      {
        verdict: 'suspicious_discount',
        currency: 'VND\uD800\r\n',
        price_current: -0,
        historical_median_price: '0x100',
        claimed_discount_pct: Number.POSITIVE_INFINITY,
        real_discount_vs_median_pct: -0,
      } as unknown as OfferDiscountAnalysis,
      'en'
    );
    assert.equal(weirdNumbers.label, 'labelSuspicious:{}');
    assert.ok(!weirdNumbers.explanation.includes('Infinity'));
    assert.ok(!weirdNumbers.explanation.includes('NaN'));
  }

  // 5. client-messages.ts (including deterministic Proxy sparse-array hole-watch)
  {
    assert.deepEqual(
      pickClientMessages(makeRevokedProxy({}) as Record<string, unknown>),
      {}
    );
    const { proxy: sparseArr, holeReads } = makeSparseHoleWatcher(1_000_000, [
      [0, 'first\uD800'],
      [999_999, 'last'],
    ]);
    const picked = pickClientMessages(
      {
        starRating: {
          items: sparseArr,
          badNum: Number.NaN,
          negZero: -0,
          __proto__: { polluted: true },
        },
      },
      '__proto__' as never
    );
    assert.equal(holeReads.length, 0, 'sparse array holes must never be read');
    const starRating = picked.starRating as Record<string, unknown>;
    assert.deepEqual(starRating.items, ['first', 'last']);
    assert.equal(starRating.badNum, undefined);
    assert.ok(Object.is(starRating.negZero, 0));
    assert.equal(
      ({} as Record<string, unknown>).polluted,
      undefined,
      'Object.prototype must not be polluted'
    );

    const cyclic: Record<string, unknown> = { label: 'ok' };
    cyclic.self = cyclic;
    const cyclicPicked = pickClientMessages({ starRating: cyclic }, 'shared');
    assert.equal(
      (cyclicPicked.starRating as Record<string, unknown>).label,
      'ok'
    );
    assert.equal(
      (cyclicPicked.starRating as Record<string, unknown>).self,
      undefined
    );
  }

  // 6. service-provider-type-format.ts & 7. bank-type-format.ts
  {
    for (const bad of [
      '__proto__',
      'constructor',
      'prototype',
      'global_cloud\r\n',
      'global_cloud\uD800',
      'a'.repeat(500),
      123,
      null,
    ]) {
      assert.equal(sanitizeHostingProviderType(bad), null);
      assert.equal(formatHostingProviderTypeLabel(bad, 'en'), null);
      assert.equal(sanitizeTelecomProviderType(bad), null);
      assert.equal(formatTelecomProviderTypeLabel(bad, 'en'), null);
      assert.equal(sanitizeBankType(bad), null);
      assert.equal(formatBankTypeLabel(bad, 'en'), null);
    }
    assert.equal(
      formatHostingProviderTypeLabel(
        'global_cloud',
        `en-${'x'.repeat(300)}\uD800`
      ),
      'Global Cloud (Hyperscaler)'
    );
    assert.equal(
      formatBankTypeLabel('digital_bank', `cs-${'x'.repeat(300)}\uD800`),
      'Digitální banka'
    );
  }

  // 8. item-size-panel.ts
  {
    assert.equal(shouldLazyLoadSizes(Number.NaN, 200_000), false);
    assert.equal(shouldLazyLoadSizes(Number.POSITIVE_INFINITY, 200_000), false);
    assert.equal(shouldLazyLoadSizes(-0, 200_000), false);
    assert.equal(shouldLazyLoadSizes(2, Number.NaN), false);
    assert.equal(shouldLazyLoadSizes(2, Number.POSITIVE_INFINITY), false);
    const panelUrl = itemSizePanelPath(
      `${'a'.repeat(1_000)}\uD800`,
      `en\uD800${'x'.repeat(300)}`
    );
    assert.ok(!LONE_SURROGATE_RE.test(panelUrl));
    assert.ok(panelUrl.startsWith('/api/v1/rate/item-size/'));
    assert.ok(panelUrl.length < 700);
  }

  // 9. watchlist-sizes.ts (including deterministic Proxy sparse-array hole-watch)
  {
    const { proxy: sparseVariants, holeReads } = makeSparseHoleWatcher(
      1_000_000,
      [
        [
          0,
          {
            slug: 'iphone-16-128gb',
            name: 'iPhone 16\uD800',
            storage_gb: 128,
            min_price: '19990000',
          },
        ],
        [
          500_000,
          {
            slug: '__proto__',
            name: 'bad',
            storage_gb: 256,
            min_price: 100,
          },
        ],
      ]
    );
    const choices = watchlistSizeChoices(sparseVariants, (gb) => `${gb}GB`);
    assert.equal(
      holeReads.length,
      0,
      'sparse variant holes must never be read'
    );
    assert.equal(choices.length, 1);
    assert.equal(choices[0]?.slug, 'iphone-16-128gb');
    assert.equal(choices[0]?.name, 'iPhone 16');

    assert.deepEqual(
      watchlistSizeChoices(makeRevokedProxy([]), (gb) => `${gb}GB`),
      []
    );
    assert.equal(
      isSizeRequiredAnswer(422, makeRevokedProxy({ code: 'SIZE_REQUIRED' })),
      false
    );
    assert.equal(
      isSizeRequiredAnswer(Number.NaN, { code: 'SIZE_REQUIRED' }),
      false
    );
  }

  // 10. compare-cell.ts
  {
    assert.equal(specPart(null), '');
    assert.equal(specPart('8GB\uD800'), '\uE0008GB\uE001');
    assert.equal(plainCompareCell('\uE0008GB\uD800\uE001'), '8GB');
    assert.deepEqual(compareCellSegments('RAM: \uE0008GB\uD800\uE001'), [
      { text: 'RAM: ', spec: false },
      { text: '8GB', spec: true },
    ]);
  }

  // 11. compare-params.ts (including deterministic Proxy sparse-array hole-watch)
  {
    assert.equal(
      compareCategoryParam(makeRevokedProxy({ category: 'laptops' })),
      undefined
    );
    assert.equal(compareCategoryParam({ category: '__proto__' }), undefined);
    assert.equal(compareCategoryParam({ category: 'constructor' }), undefined);
    assert.equal(compareCategoryParam({ category: 'laptops\r\n' }), undefined);
    assert.equal(
      compareCategoryParam({ category: 'a'.repeat(400) }),
      undefined
    );
    const { proxy: sparseCat, holeReads } = makeSparseHoleWatcher(10_000, [
      [5_000, 'laptops'],
    ]);
    assert.equal(
      compareCategoryParam({ category: sparseCat as string[] }),
      undefined
    );
    assert.equal(
      holeReads.length,
      0,
      'sparse category array holes must not be read'
    );
  }

  // 12. server-timing.ts
  {
    const hostileSteps = new Map<string, number>([
      ['ok-step', 12.34],
      ['bad\r\nX-Injected: 1', 1],
      ['a;dur=99', 2],
      ['__proto__', 3],
      ['neg-zero', -0],
      ['nan-step', Number.NaN],
      ['inf-step', Number.POSITIVE_INFINITY],
      ['huge-step', 1e308],
      ['neg-step', -5],
    ]);
    assert.equal(
      formatServerTiming(hostileSteps),
      'ok-step;dur=12.3, neg-zero;dur=0.0'
    );

    const manySteps = new Map<string, number>();
    for (let i = 0; i < 300; i += 1) {
      manySteps.set(`step-${i}`, 1);
    }
    const header = formatServerTiming(manySteps);
    assert.equal(header.split(', ').length, 128);
    assert.equal(formatServerTiming(makeRevokedProxy(new Map())), '');
  }

  // 13. render-timing.ts (UTF-16 surrogate-pair-safe truncation)
  {
    const lines: Record<string, unknown>[] = [];
    const origLog = console.log;
    console.log = (line: unknown) => {
      lines.push(JSON.parse(String(line)));
    };
    try {
      // Place a 2-unit emoji right across the 256-char route limit and 128-char step limit.
      const routeWithEmojiBoundary = `${'r'.repeat(255)}😀tail`;
      const stepWithEmojiBoundary = `${'s'.repeat(127)}😀tail`;
      const timing = startRenderTiming(routeWithEmojiBoundary, 'key\r\n\uD800');
      timing.time(stepWithEmojiBoundary, Promise.resolve('ok'));
      timing.time('__proto__', Promise.resolve('ignored'));
      timing.done();
      assert.equal(lines.length, 1);
      const loggedRoute = String(lines[0]?.route ?? '');
      assert.equal(loggedRoute.length, 255);
      assert.ok(
        !LONE_SURROGATE_RE.test(loggedRoute),
        'route truncation must not leave a lone surrogate'
      );
      const pending = (lines[0]?.pending as string[]) ?? [];
      assert.equal(pending.length, 1);
      assert.equal(pending[0]?.length, 127);
      assert.ok(
        !LONE_SURROGATE_RE.test(pending[0] ?? ''),
        'step name truncation must not leave a lone surrogate'
      );
    } finally {
      console.log = origLog;
    }
  }

  // 14. theme.ts
  {
    assert.ok(THEME_INIT_SCRIPT.length > 0);
    assert.ok(THEME_INIT_SCRIPT_HASH.startsWith("'sha256-"));
    assert.equal(readThemeChoice(), 'system');
    assert.equal(resolveTheme('__proto__' as never), 'light');
    assert.equal(resolveTheme('dark'), 'dark');
    applyThemeChoice('__proto__' as never);
    const unsub = followSystemTheme(null as unknown as () => 'system');
    assert.equal(typeof unsub, 'function');
    unsub();
  }

  // 15. content-lang.ts
  {
    assert.equal(isVietnamese(null as unknown as string), false);
    assert.equal(isVietnamese('Điện thoại\uD800'), true);
    assert.equal(contentLang('Điện thoại', 'en\r\n\uD800'), 'vi');
    assert.equal(contentLang('Điện thoại', 'vi-VN\r\n'), undefined);
  }

  // 16. variant-label-locale.ts
  {
    assert.equal(localizeVariantLabel(null as unknown as string, 'en'), '');
    assert.equal(
      localizeVariantLabel('Ca\u0306n ho\u0323\u0302 studio', 'en'),
      'Studio apartment'
    );
    assert.equal(
      localizeVariantLabel('12 tháng\uD800', `cs-${'x'.repeat(200)}\uD800`),
      '12\u00A0měsíců'
    );
  }

  // 17. string-trim.ts
  {
    assert.equal(trimOuterChars(null as unknown as string, '/'), '');
    assert.equal(trimTrailingChars(null as unknown as string, '/'), '');
    // Surrogate code unit as trim char must never split a valid emoji pair.
    assert.equal(trimOuterChars('😀hello😀', '\uD83D'), '😀hello😀');
    assert.equal(trimTrailingChars('hello😀', '\uDE00'), 'hello😀');
    assert.equal(trimOuterChars('///hi\uD800///', '/'), 'hi');
  }

  // 18. slider-value-text.ts
  {
    assert.equal(formatSliderNumber(-0, 'en'), '0');
    assert.equal(formatSliderNumber(Number.NaN, 'en'), 'NaN');
    assert.equal(
      formatSliderNumber(Number.POSITIVE_INFINITY, 'en'),
      'Infinity'
    );
    assert.equal(formatSliderNumber('5' as unknown as number, 'en'), 'NaN');
    const spoken = sliderValueText(
      2.5,
      `${'đ'.repeat(300)}\uD800`,
      `vi-${'x'.repeat(300)}\uD800`
    );
    assert.ok(spoken.startsWith('2,5 '));
    assert.ok(!LONE_SURROGATE_RE.test(spoken));
    assert.ok(spoken.length <= 140);
  }

  // 19. merchant-risk-tone.ts
  {
    assert.equal(merchantRiskTone(-0), 'good');
    assert.equal(merchantRiskTone(Number.NaN), 'warn');
    assert.equal(merchantRiskTone(Number.POSITIVE_INFINITY), 'warn');
    assert.equal(merchantRiskTone('0x10'), 'warn');
    assert.equal(merchantRiskTone('1'.repeat(200)), 'warn');
    assert.equal(merchantRiskTone({ valueOf: () => 5 }), 'warn');
    assert.equal(typeof hasReviewRiskEvidence, 'function');
    assert.equal(typeof knownDosafeRiskScore, 'function');
    assert.equal(typeof reviewRiskScoreOrNull, 'function');
  }

  // 20. i18n.ts (static invariants: allowlist, no dynamic template import, no em/en-dashes)
  {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const i18nSrc = fs.readFileSync(
      path.resolve(testDir, '../i18n.ts'),
      'utf8'
    );
    assert.ok(
      i18nSrc.includes('UNSAFE_KEYS'),
      'i18n.ts must guard against prototype keys'
    );
    assert.ok(
      i18nSrc.includes('SUPPORTED_LOCALE_SET'),
      'i18n.ts must validate against explicit locale set'
    );
    assert.doesNotMatch(
      i18nSrc,
      /import\(`[^`]*\$\{/,
      'i18n.ts must use static locale imports instead of template interpolation'
    );
    assert.doesNotMatch(
      i18nSrc,
      /[\u2013\u2014]/,
      'i18n.ts must contain zero em-dashes or en-dashes'
    );
  }

  // 21. rate-i18n.ts
  {
    assert.equal(normalizeRateLocale('__proto__'), 'vi');
    assert.equal(normalizeRateLocale('constructor'), 'vi');
    assert.equal(normalizeRateLocale('en-US\r\n\uD800'), 'en');
    assert.equal(normalizeRateLocale('cs_CZ\uD800'), 'cs');
    assert.equal(normalizeRateLocale('e'.repeat(500)), 'vi');
    assert.equal(normalizeRateLocale(null), 'vi');
  }

  console.warn('All remaining lib helpers guards tests passed (#3285)');
}

main();
