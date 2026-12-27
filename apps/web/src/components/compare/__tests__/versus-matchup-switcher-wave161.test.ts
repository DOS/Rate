import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import { SearchParamsContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import enMessages from '../../../../locales/en.json';
import viMessages from '../../../../locales/vi.json';
import { pickClientMessages } from '../../../lib/client-messages';
import { assertLinearTime } from '../../../lib/__tests__/timing';
import type { MasterProduct } from '@repo/shared-data';
import type { ItemCatalogRow } from '../../../lib/item-directory';
import VersusMatchupSwitcher, {
  MAX_PREFETCHED_VERSUS_HREFS,
  MAX_VERSUS_ITEM_SLUG_ENTRIES,
  MAX_VERSUS_PEER_SCAN,
  buildVersusMatchupHref,
  buildVersusPeerItemSlugMap,
  executeVersusMatchupNavigation,
  extractUseCaseSearchInput,
  isSafeVersusHrefSlug,
  isSafeVersusMatchupHref,
  isValidVersusPeerPair,
  isValidVersusPreservedQuery,
  prefetchVersusMatchupHref,
  resolveEffectivePeerSlugs,
  resolveVersusLaunchHref,
  resolveVersusPreservedQuery,
  selectSameCategoryVersusPeers,
} from '../VersusMatchupSwitcher';

const HERE = dirname(fileURLToPath(import.meta.url));
const SWITCHER_PATH = join(HERE, '..', 'VersusMatchupSwitcher.tsx');

const IntlProvider = NextIntlClientProvider as unknown as React.ComponentType<{
  readonly locale: string;
  readonly timeZone: string;
  readonly messages: Record<string, unknown>;
  readonly children?: React.ReactNode;
}>;

const stubRouter: AppRouterInstance = {
  back: () => {},
  forward: () => {},
  refresh: () => {},
  push: () => {},
  replace: () => {},
  prefetch: () => {},
  bfcacheId: 'test-wave161',
};

function makeCandidate(
  slug: string,
  name: string,
  categorySlug: string,
  minPrice: number | null = 15_000_000,
  extra: Record<string, unknown> = {}
): MasterProduct {
  return {
    id: `id-${slug}`,
    slug,
    name,
    brand: 'TestBrand',
    model: name,
    rating_score: 4.5,
    user_rating_weighted: 4.5,
    authentic_review_count: 10,
    total_reviews: 12,
    min_price: minPrice,
    max_price: minPrice,
    merchant_count: 2,
    metadata: { category_slug: categorySlug },
    ...extra,
  } as unknown as MasterProduct;
}

function messagesFor(locale: 'vi' | 'en'): Record<string, unknown> {
  const full = locale === 'en' ? enMessages : viMessages;
  return pickClientMessages(
    full as unknown as Record<string, unknown>,
    'compare'
  ) as unknown as Record<string, unknown>;
}

function renderSwitcher(
  locale: 'vi' | 'en',
  props: React.ComponentProps<typeof VersusMatchupSwitcher>,
  searchParams: URLSearchParams = new URLSearchParams()
): string {
  return renderToStaticMarkup(
    React.createElement(
      AppRouterContext.Provider,
      { value: stubRouter },
      React.createElement(
        SearchParamsContext.Provider,
        { value: searchParams },
        React.createElement(
          IntlProvider,
          {
            locale,
            timeZone: 'Asia/Ho_Chi_Minh',
            messages: messagesFor(locale),
          },
          React.createElement(VersusMatchupSwitcher, props)
        )
      )
    )
  );
}

describe('VersusMatchupSwitcher Wave 161 hardening (DOS/Rate#5547)', () => {
  describe('1. Href & slug sanitization (buildVersusMatchupHref, isSafeVersusHrefSlug, resolveVersusLaunchHref)', () => {
    it('validates safe and unsafe versus href slugs strictly', () => {
      for (const valid of [
        'iphone-16-pro-max',
        'Galaxy-S25_Ultra.2025',
        'a',
        '1'.repeat(120),
      ]) {
        assert.equal(
          isSafeVersusHrefSlug(valid),
          true,
          `expected safe: ${valid}`
        );
      }
      for (const invalid of [
        '',
        null,
        undefined,
        123,
        {},
        '-leading-dash',
        '.leading-dot',
        'trailing-dot.',
        'double..dot',
        '../admin',
        'a/b',
        'a?preset=gaming',
        'a#frag',
        'a\r\nb',
        'a\u0000b',
        'a\uD800b',
        'a\uDC00b',
        'a'.repeat(121),
        '__proto__',
        'constructor',
        'prototype',
        'toString',
        'valueOf',
        'hasOwnProperty',
        'null',
        'undefined',
        'NaN',
        '0',
        'true',
        'false',
      ]) {
        assert.equal(
          isSafeVersusHrefSlug(invalid),
          false,
          `expected unsafe: ${String(invalid)}`
        );
      }
    });

    it('validates full matchup hrefs via isSafeVersusMatchupHref', () => {
      assert.equal(
        isSafeVersusMatchupHref(
          '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max'
        ),
        true
      );
      assert.equal(
        buildVersusMatchupHref(
          'iphone-16-pro-max',
          'galaxy-s25-ultra',
          'smartphones',
          '?preset=gaming&utm_source=fb'
        ),
        '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max?preset=gaming'
      );
      assert.equal(
        buildVersusMatchupHref(
          'iphone-16-pro-max',
          'galaxy-s25-ultra',
          'smartphones',
          '?preset=gaming#evil'
        ),
        '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max'
      );
      assert.equal(
        buildVersusMatchupHref(
          '../admin',
          'galaxy-s25-ultra',
          'smartphones',
          '?preset=gaming'
        ),
        ''
      );
      assert.equal(
        buildVersusMatchupHref(
          'iphone-16-pro-max',
          'galaxy-s25-ultra',
          'smartphones',
          '?preset=gaming',
          { 'iphone-16-pro-max': '../evil' }
        ),
        '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max?preset=gaming'
      );
      assert.equal(
        isSafeVersusMatchupHref(
          '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max?preset=gaming'
        ),
        true
      );
      assert.equal(
        isSafeVersusMatchupHref(
          '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max?weights=camera%3A60%2Cbattery%3A40'
        ),
        true
      );

      for (const unsafe of [
        '',
        null,
        undefined,
        123,
        'javascript:alert(1)',
        'https://evil.example/compare/a-vs-b',
        '//evil.example/compare/a-vs-b',
        '/compare/',
        '/compare/single-slug',
        '/compare/a-vs-a',
        '/compare/a-vs-b-vs-c',
        '/compare/../admin-vs-phone-b',
        '/compare/__proto__-vs-phone-b',
        '/compare/phone-a-vs-phone-b?',
        '/compare/phone-a-vs-phone-b?preset=gaming?extra=1',
        '/compare/phone-a-vs-phone-b#fragment',
        '/compare/phone-a-vs-phone-b?preset=gaming#fragment',
        '/compare/phone-a-vs-phone-b?preset=gaming\r\n',
        '/compare/phone-a-vs-phone-b?preset=gaming\u0000',
        '/compare/phone-a-vs-phone-b?preset=gaming ',
        '/compare/phone-a-vs-phone-b?preset=gaming\uD800',
        `/compare/phone-a-vs-phone-b?preset=${'a'.repeat(9000)}`,
      ]) {
        assert.equal(
          isSafeVersusMatchupHref(unsafe),
          false,
          `expected unsafe href: ${String(unsafe)}`
        );
      }
    });

    it('routes both live-search and fallback launch hrefs through buildVersusMatchupHref', () => {
      assert.equal(
        resolveVersusLaunchHref({
          effectiveSlugA: 'iphone-16-pro-max',
          effectiveSlugB: 'galaxy-s25-ultra',
          categorySlug: 'smartphones',
          fallbackTargetHref:
            '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max?preset=camera',
          readLiveSearch: () => '?preset=gaming&utm_source=fb',
        }),
        '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max?preset=gaming'
      );

      // Unsafe slugs with valid live search never fall back to unsanitized targetHref.
      assert.equal(
        resolveVersusLaunchHref({
          effectiveSlugA: '../admin',
          effectiveSlugB: 'galaxy-s25-ultra',
          categorySlug: 'smartphones',
          fallbackTargetHref: '/compare/../admin-vs-galaxy-s25-ultra',
          readLiveSearch: () => '?preset=gaming',
        }),
        ''
      );

      // Throwing live search falls back safely through buildVersusMatchupHref.
      assert.equal(
        resolveVersusLaunchHref({
          effectiveSlugA: 'iphone-16-pro-max',
          effectiveSlugB: 'galaxy-s25-ultra',
          categorySlug: 'smartphones',
          fallbackTargetHref:
            '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max?preset=camera',
          readLiveSearch: () => {
            throw new Error('restricted location');
          },
        }),
        '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max?preset=camera'
      );

      // Throwing live search with an unsafe fallback href fails closed.
      for (const badFallback of [
        'javascript:alert(1)',
        '/compare/../admin-vs-galaxy-s25-ultra',
        '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max#evil',
        '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max?preset=gaming\r\n',
        'https://evil.example/compare/a-vs-b',
      ]) {
        assert.equal(
          resolveVersusLaunchHref({
            effectiveSlugA: 'iphone-16-pro-max',
            effectiveSlugB: 'galaxy-s25-ultra',
            categorySlug: 'smartphones',
            fallbackTargetHref: badFallback,
            readLiveSearch: () => {
              throw new Error('restricted location');
            },
          }),
          '',
          `expected fail-closed for bad fallback: ${badFallback}`
        );
      }

      // Clean base href when fallback is empty and live search throws.
      assert.equal(
        resolveVersusLaunchHref({
          effectiveSlugA: 'iphone-16-pro-max',
          effectiveSlugB: 'galaxy-s25-ultra',
          categorySlug: 'smartphones',
          fallbackTargetHref: '',
          readLiveSearch: () => {
            throw new Error('restricted location');
          },
        }),
        '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max'
      );
    });

    it('hides switcher when no safe pair exists, but keeps safe pairs when one peer has an unsafe slug', () => {
      const unsafeOnlyCandidates = [
        makeCandidate('../admin', 'Admin', 'smartphones'),
        makeCandidate('galaxy-s25-ultra', 'Galaxy S25 Ultra', 'smartphones'),
      ];
      assert.equal(
        renderSwitcher('en', {
          currentSlugA: '../admin',
          currentSlugB: 'galaxy-s25-ultra',
          categorySlug: 'smartphones',
          catalogCandidates: unsafeOnlyCandidates,
        }),
        ''
      );

      // One unsafe peer alongside two safe peers is dropped instead of hiding the switcher.
      const mixedCandidates = [
        makeCandidate('none', 'Reserved Word Peer', 'smartphones'),
        makeCandidate('../admin', 'Traversal Peer', 'smartphones'),
        makeCandidate('iphone-16-pro-max', 'iPhone 16 Pro Max', 'smartphones'),
        makeCandidate('galaxy-s25-ultra', 'Galaxy S25 Ultra', 'smartphones'),
      ];
      const mixedHtml = renderSwitcher('en', {
        currentSlugA: 'iphone-16-pro-max',
        currentSlugB: 'galaxy-s25-ultra',
        categorySlug: 'smartphones',
        catalogCandidates: mixedCandidates,
      });
      assert.ok(mixedHtml.includes('data-testid="versus-matchup-switcher"'));
      assert.ok(mixedHtml.includes('iPhone 16 Pro Max'));
      assert.ok(mixedHtml.includes('Galaxy S25 Ultra'));
      assert.ok(!mixedHtml.includes('Reserved Word Peer'));
      assert.ok(!mixedHtml.includes('Traversal Peer'));

      // Unsafe Item slug falls back to safe variant slug, matching versusHref.
      const fallbackHtml = renderSwitcher('en', {
        currentSlugA: 'iphone-16-pro-max',
        currentSlugB: 'galaxy-s25-ultra',
        categorySlug: 'smartphones',
        catalogCandidates: [
          makeCandidate(
            'iphone-16-pro-max',
            'iPhone 16 Pro Max',
            'smartphones'
          ),
          makeCandidate('galaxy-s25-ultra', 'Galaxy S25 Ultra', 'smartphones'),
        ],
        itemSlugBySlug: {
          'iphone-16-pro-max': '../unsafe-item',
        },
      });
      assert.ok(fallbackHtml.includes('data-testid="versus-matchup-switcher"'));
    });
  });

  describe('2. Peer map and effective slug hardening + O(N) performance', () => {
    it('hardens buildVersusPeerItemSlugMap against null, non-array, sparse, and throwing inputs', () => {
      for (const badPeers of [
        null,
        undefined,
        123,
        'not-an-array',
        true,
        { slug: 'phone-a', item_slug: 'item-a' },
      ]) {
        const res = buildVersusPeerItemSlugMap(
          badPeers as unknown as readonly ItemCatalogRow[],
          null
        );
        assert.equal(Object.getPrototypeOf(res), null);
        assert.deepEqual({ ...res }, {});
      }

      // Non-plain itemSlugBySlug inputs (primitives, arrays, builtins) are ignored.
      for (const badMap of [
        null,
        undefined,
        'abc',
        42,
        ['phone-a'],
        new Map([['phone-a', 'item-a']]),
        new Date(),
      ]) {
        const res = buildVersusPeerItemSlugMap(
          [{ slug: 'phone-a', item_slug: 'item-a' } as ItemCatalogRow],
          badMap as unknown as Record<string, string>
        );
        assert.deepEqual({ ...res }, { 'phone-a': 'item-a' });
      }

      // Throwing Proxy peers and itemSlugBySlug never crash.
      const throwingArrayProxy = new Proxy([] as ItemCatalogRow[], {
        ownKeys: () => {
          throw new Error('ownKeys boom');
        },
      });
      const throwingMapProxy = new Proxy({} as Record<string, string>, {
        ownKeys: () => {
          throw new Error('map ownKeys boom');
        },
      });
      assert.deepEqual(
        { ...buildVersusPeerItemSlugMap(throwingArrayProxy, throwingMapProxy) },
        {}
      );

      // Throwing getter on one property skips only that property while keeping valid ones.
      const partialBadMap: Record<string, string> = {
        'good-a': 'item-a',
      };
      Object.defineProperty(partialBadMap, 'bad-b', {
        enumerable: true,
        get() {
          throw new Error('getter boom');
        },
      });
      partialBadMap['good-c'] = 'item-c';

      const badPeerEntry = {} as ItemCatalogRow;
      Object.defineProperty(badPeerEntry, 'slug', {
        enumerable: true,
        get() {
          throw new Error('peer slug boom');
        },
      });
      const inheritedPeer = Object.create({
        slug: 'inherited-slug',
        item_slug: 'inherited-item',
      }) as ItemCatalogRow;
      const sparsePeers: ItemCatalogRow[] = [];
      sparsePeers[0] = badPeerEntry;
      sparsePeers[1] = inheritedPeer;
      sparsePeers[50_000] = {
        slug: 'sparse-phone',
        item_slug: 'sparse-item',
      } as ItemCatalogRow;
      Object.defineProperty(sparsePeers, '2', {
        enumerable: true,
        get() {
          throw new Error('slot boom');
        },
      });

      const merged = buildVersusPeerItemSlugMap(sparsePeers, partialBadMap);
      assert.equal(Object.getPrototypeOf(merged), null);
      assert.deepEqual(
        { ...merged },
        {
          'good-a': 'item-a',
          'good-c': 'item-c',
          'sparse-phone': 'sparse-item',
        }
      );

      // Bounds huge peer arrays and slug maps.
      const hugeMap: Record<string, string> = {};
      for (let i = 0; i < MAX_VERSUS_ITEM_SLUG_ENTRIES + 50; i += 1) {
        hugeMap[`k-${i}`] = `v-${i}`;
      }
      const bounded = buildVersusPeerItemSlugMap([], hugeMap);
      assert.equal(Object.keys(bounded).length, MAX_VERSUS_ITEM_SLUG_ENTRIES);
    });

    it('hardens resolveEffectivePeerSlugs against malformed inputs and matches O(N^2) semantics in O(N)', () => {
      for (const badPeers of [
        null,
        undefined,
        'bad',
        123,
        {},
        new Proxy([] as ItemCatalogRow[], {
          get: () => {
            throw new Error('proxy boom');
          },
        }),
      ]) {
        assert.deepEqual(
          resolveEffectivePeerSlugs(
            badPeers as unknown as readonly ItemCatalogRow[],
            'a',
            'b'
          ),
          { effectiveSlugA: '', effectiveSlugB: '' }
        );
      }

      // Handles non-string requested slugs and throwing element getters cleanly.
      const mixedPeers: ItemCatalogRow[] = [
        null as unknown as ItemCatalogRow,
        { slug: 'phone-a' } as ItemCatalogRow,
        { slug: 'phone-b' } as ItemCatalogRow,
      ];
      assert.deepEqual(
        resolveEffectivePeerSlugs(
          mixedPeers,
          123 as unknown as string,
          null as unknown as string
        ),
        { effectiveSlugA: 'phone-a', effectiveSlugB: 'phone-b' }
      );

      // Edge case where first eligible peer ends with '-vs' and cannot pair with anyone,
      // while a later case-variant peer CAN pair with another '-vs'-ending peer.
      const trickyPeers: ItemCatalogRow[] = [
        { slug: 'alpha' } as ItemCatalogRow,
        { slug: 'ALPHA' } as ItemCatalogRow,
        { slug: 'beta' } as ItemCatalogRow,
      ];
      const trickyMap: Record<string, string> = {
        alpha: 'x-vs',
        ALPHA: 'y-clean',
        beta: 'z-vs',
      };
      // Brute-force oracle:
      // alpha <-> ALPHA: same slugLower ('alpha') -> invalid
      // alpha <-> beta: both sides end with '-vs' -> invalid
      // ALPHA <-> beta: side 'y-clean' vs 'z-vs' -> valid!
      assert.equal(isValidVersusPeerPair('alpha', 'ALPHA', trickyMap), false);
      assert.equal(isValidVersusPeerPair('alpha', 'beta', trickyMap), false);
      assert.equal(isValidVersusPeerPair('ALPHA', 'beta', trickyMap), true);
      assert.deepEqual(
        resolveEffectivePeerSlugs(trickyPeers, 'missing', 'missing', trickyMap),
        { effectiveSlugA: 'ALPHA', effectiveSlugB: 'beta' }
      );

      // O(N) performance: 5,000 same-Item peers (worst case for old O(N^2) scan).
      const largeBox: {
        result: ReturnType<typeof resolveEffectivePeerSlugs> | null;
      } = { result: null };
      assertLinearTime(
        'resolveEffectivePeerSlugs (5,000 same-Item peers)',
        (count) => {
          const sameItemPeers: ItemCatalogRow[] = [];
          for (let i = 0; i < count; i += 1) {
            sameItemPeers.push({
              slug: `iphone-16-variant-${i}`,
              item_slug: 'apple-iphone-16',
            } as ItemCatalogRow);
          }
          return () => {
            const res = resolveEffectivePeerSlugs(
              sameItemPeers,
              'missing-a',
              'missing-b'
            );
            if (count === MAX_VERSUS_PEER_SCAN) {
              largeBox.result = res;
            }
            return res;
          };
        },
        MAX_VERSUS_PEER_SCAN
      );
      assert.deepEqual(largeBox.result, {
        effectiveSlugA: 'iphone-16-variant-0',
        effectiveSlugB: '',
      });
    });
  });

  describe('3. Query input isolation and strict preserved-query validation', () => {
    it('copies only safe own properties in extractUseCaseSearchInput and rejects hostile inputs', () => {
      const source = {
        preset: 'gaming',
        weights: 'camera:60,battery:40',
        utm_source: 'evil',
      };
      const copied = extractUseCaseSearchInput(source);
      assert.ok(copied);
      assert.notEqual(copied, source);
      assert.equal(Object.getPrototypeOf(copied), null);
      assert.deepEqual(
        { ...copied },
        { preset: 'gaming', weights: 'camera:60,battery:40' }
      );

      // Mutating original does not affect copied snapshot.
      source.preset = 'camera';
      assert.equal(copied.preset, 'gaming');

      // Throwing getter on preset does not block valid own weights.
      const partialThrow: Record<string, string> = {};
      Object.defineProperty(partialThrow, 'preset', {
        enumerable: true,
        get() {
          throw new Error('preset boom');
        },
      });
      partialThrow.weights = 'camera:60,battery:40';
      assert.deepEqual(
        { ...extractUseCaseSearchInput(partialThrow) },
        { weights: 'camera:60,battery:40' }
      );

      // Inherited properties, arrays, builtins, and throwing proxies return undefined.
      assert.equal(
        extractUseCaseSearchInput(
          Object.create({ preset: 'gaming' }) as Record<string, string>
        ),
        undefined
      );
      assert.equal(
        extractUseCaseSearchInput(['gaming'] as unknown as Record<
          string,
          string
        >),
        undefined
      );
      assert.equal(
        extractUseCaseSearchInput(
          new Date() as unknown as Record<string, string>
        ),
        undefined
      );
      assert.equal(
        extractUseCaseSearchInput(
          new Proxy({} as Record<string, string>, {
            get: () => {
              throw new Error('proxy boom');
            },
          })
        ),
        undefined
      );

      // Array param edge cases: sparse or throwing slot 0 yields undefined.
      const sparseArr: string[] = [];
      sparseArr[1] = 'gaming';
      assert.equal(extractUseCaseSearchInput({ preset: sparseArr }), undefined);
      const throwingArr: string[] = [];
      Object.defineProperty(throwingArr, '0', {
        enumerable: true,
        get() {
          throw new Error('index 0 boom');
        },
      });
      assert.equal(
        extractUseCaseSearchInput({ preset: throwingArr }),
        undefined
      );
    });

    it('enforces strict ?-prefix, non-control, and non-fragment validation', () => {
      assert.equal(isValidVersusPreservedQuery('?preset=gaming'), true);
      assert.equal(
        isValidVersusPreservedQuery('?weights=camera%3A60%2Cbattery%3A40'),
        true
      );
      for (const bad of [
        '',
        '?',
        'preset=gaming',
        '?preset=gaming#frag',
        '?preset=gaming?extra=1',
        '?preset=gaming\r\n',
        '?preset=gaming\n',
        '?preset=gaming\0',
        '?preset=gaming\t',
        '?preset=gaming ',
        '?preset=gaming\uD800',
        `?preset=${'a'.repeat(9000)}`,
        null,
        undefined,
        123,
      ]) {
        assert.equal(
          isValidVersusPreservedQuery(bad),
          false,
          `expected invalid preserved query: ${String(bad)}`
        );
      }

      // Rejects fragment injection and control chars in string, getter, and record inputs.
      for (const hostile of [
        '?preset=gaming#evil',
        '?preset=gaming&utm=1#evil',
        '?preset=gaming\r\n',
        '?preset=gam\ring',
        '?preset=gaming\u0000',
        { preset: 'gam\ring' },
        { preset: 'gaming#evil' },
        { preset: 'gaming\uD800' },
        { preset: ['gaming\r\n'] },
        { get: (k: string) => (k === 'preset' ? 'gaming#evil' : null) },
        { get: (k: string) => (k === 'preset' ? 'gam\ning' : null) },
      ]) {
        assert.equal(
          resolveVersusPreservedQuery('smartphones', hostile),
          '',
          `expected empty preserved query for hostile input`
        );
      }

      // Lone surrogate in unrelated tracking param still preserves valid preset.
      assert.equal(
        resolveVersusPreservedQuery(
          'smartphones',
          '?utm_junk=foo\uD800&preset=gaming'
        ),
        '?preset=gaming'
      );

      // Hostile categorySlug never crashes.
      assert.equal(
        resolveVersusPreservedQuery('smartphones\r\n', '?preset=gaming'),
        '?preset=gaming'
      );
      assert.equal(
        resolveVersusPreservedQuery(
          {
            toString: () => {
              throw new Error('cat boom');
            },
          } as unknown as string,
          '?preset=gaming'
        ),
        '?preset=gaming'
      );
    });
  });

  describe('4. sameCategoryPeers try/catch and slug deduplication', () => {
    it('guards getMasterProductCategorySlug errors and deduplicates peer slugs', () => {
      const throwingCandidate = {
        slug: 'broken-item',
        name: 'Broken Item',
        get metadata() {
          throw new Error('metadata boom');
        },
        get category_slug() {
          throw new Error('category boom');
        },
      } as unknown as MasterProduct;

      const wrongCategorySameSlug = makeCandidate(
        'macbook-pro-14',
        'Wrong Category Copy',
        'smartphones',
        40_000_000
      );
      const validLaptopA = makeCandidate(
        'macbook-pro-14',
        'MacBook Pro 14',
        'laptops',
        42_990_000
      );
      const duplicateExactLaptopA = makeCandidate(
        'macbook-pro-14',
        'MacBook Pro 14 Duplicate',
        'laptops',
        43_990_000
      );
      const duplicateCaseLaptopA = makeCandidate(
        'MACBOOK-PRO-14',
        'MacBook Pro 14 Uppercase',
        'laptops',
        41_990_000
      );
      const validLaptopB = makeCandidate(
        'thinkpad-x1',
        'ThinkPad X1',
        'laptops',
        36_490_000
      );
      const inheritedSlugCandidate = Object.create({
        slug: 'inherited-laptop',
        metadata: { category_slug: 'laptops' },
      }) as MasterProduct;

      // Default resolver: throwing getters and wrong category do not crash or poison dedupe.
      const selected = selectSameCategoryVersusPeers(
        [
          null as unknown as MasterProduct,
          throwingCandidate,
          wrongCategorySameSlug,
          validLaptopA,
          duplicateExactLaptopA,
          duplicateCaseLaptopA,
          inheritedSlugCandidate,
          validLaptopB,
        ],
        'laptops'
      );

      assert.deepEqual(
        selected.map((p) => p.slug),
        ['macbook-pro-14', 'thinkpad-x1']
      );
      assert.equal(selected[0]?.name, 'MacBook Pro 14');

      // Explicit throwing category resolver: try/catch skips the failing candidate
      // without poisoning seenSlugs for a later valid candidate with the same slug.
      const failingFirst = makeCandidate(
        'iphone-16-pro-max',
        'Throwing First',
        'smartphones',
        28_000_000
      );
      const recoveringSecond = makeCandidate(
        'iphone-16-pro-max',
        'Valid Second',
        'smartphones',
        29_000_000
      );
      const siblingPhone = makeCandidate(
        'galaxy-s25-ultra',
        'Galaxy S25 Ultra',
        'smartphones',
        26_490_000
      );
      const withThrowingResolver = selectSameCategoryVersusPeers(
        [failingFirst, recoveringSecond, siblingPhone],
        'smartphones',
        (product) => {
          if (product.name === 'Throwing First') {
            throw new Error('getMasterProductCategorySlug boom');
          }
          return 'smartphones';
        }
      );
      assert.deepEqual(
        withThrowingResolver.map((p) => `${p.slug}:${p.name}`),
        ['iphone-16-pro-max:Valid Second', 'galaxy-s25-ultra:Galaxy S25 Ultra']
      );

      // Handles non-array and throwing proxy inputs safely.
      assert.deepEqual(selectSameCategoryVersusPeers(null, 'smartphones'), []);
      assert.deepEqual(
        selectSameCategoryVersusPeers(
          'bad' as unknown as MasterProduct[],
          'smartphones'
        ),
        []
      );
      assert.deepEqual(
        selectSameCategoryVersusPeers(
          new Proxy([] as MasterProduct[], {
            ownKeys: () => {
              throw new Error('boom');
            },
          }),
          'smartphones'
        ),
        []
      );

      // SSR renders cleanly with deduplicated options and count.
      const html = renderSwitcher('en', {
        currentSlugA: 'macbook-pro-14',
        currentSlugB: 'thinkpad-x1',
        categorySlug: 'laptops',
        catalogCandidates: [
          throwingCandidate,
          validLaptopA,
          duplicateExactLaptopA,
          duplicateCaseLaptopA,
          validLaptopB,
        ],
      });
      assert.ok(html.includes('data-testid="versus-matchup-switcher"'));
      assert.ok(!html.includes('Duplicate'));
      assert.ok(!html.includes('Uppercase'));
      assert.ok(!html.includes('Broken Item'));
      const optionCount = (html.match(/<option\b/g) ?? []).length;
      assert.equal(
        optionCount,
        4,
        '2 deduplicated peers x 2 selects = 4 options'
      );
    });
  });

  describe('5. Guarded navigation (prefetch dedupe/bounds, startNavigationProgress, router.push)', () => {
    it('deduplicates and bounds router.prefetch while rejecting unsafe hrefs and guarding throws', async () => {
      const prefetched: string[] = [];
      const cache = new Set<string>();
      const router = {
        prefetch: (href: string) => {
          prefetched.push(href);
        },
      };

      const validHref =
        '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max?preset=gaming';
      assert.equal(prefetchVersusMatchupHref(router, validHref, cache), true);
      assert.equal(
        prefetchVersusMatchupHref(router, validHref, cache),
        false,
        'duplicate prefetch is skipped'
      );
      assert.deepEqual(prefetched, [validHref]);

      // Rejects unsafe hrefs without touching router.prefetch.
      for (const badHref of [
        '',
        'javascript:alert(1)',
        '/compare/../admin-vs-galaxy-s25-ultra',
        '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max#frag',
        '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max?preset=gaming\r\n',
      ]) {
        assert.equal(
          prefetchVersusMatchupHref(router, badHref, cache),
          false,
          `expected unsafe prefetch rejection for ${badHref}`
        );
      }
      assert.equal(prefetched.length, 1);

      // Bounded FIFO eviction keeps cache size <= maxEntries.
      const boundedCache = new Set<string>();
      const boundedCalls: string[] = [];
      const boundedRouter = {
        prefetch: (href: string) => {
          boundedCalls.push(href);
        },
      };
      const total = MAX_PREFETCHED_VERSUS_HREFS + 5;
      for (let i = 0; i < total; i += 1) {
        const href = `/compare/phone-a-vs-phone-${i}`;
        assert.equal(
          prefetchVersusMatchupHref(boundedRouter, href, boundedCache),
          true
        );
        assert.ok(boundedCache.size <= MAX_PREFETCHED_VERSUS_HREFS);
      }
      assert.equal(boundedCache.size, MAX_PREFETCHED_VERSUS_HREFS);
      assert.equal(boundedCache.has('/compare/phone-a-vs-phone-0'), false);
      assert.equal(
        boundedCache.has(`/compare/phone-a-vs-phone-${total - 1}`),
        true
      );
      // Evicted entry can be prefetched again.
      assert.equal(
        prefetchVersusMatchupHref(
          boundedRouter,
          '/compare/phone-a-vs-phone-0',
          boundedCache
        ),
        true
      );

      // Throwing sync prefetch returns false and does not poison cache.
      const retryCache = new Set<string>();
      let shouldThrow = true;
      const flakyRouter = {
        prefetch: () => {
          if (shouldThrow) throw new Error('prefetch boom');
        },
      };
      assert.equal(
        prefetchVersusMatchupHref(flakyRouter, validHref, retryCache),
        false
      );
      assert.equal(retryCache.has(validHref), false);
      shouldThrow = false;
      assert.equal(
        prefetchVersusMatchupHref(flakyRouter, validHref, retryCache),
        true
      );
      assert.equal(retryCache.has(validHref), true);

      // Null / throwing proxy router and rejected async prefetch never crash or leak unhandled rejections.
      assert.equal(
        prefetchVersusMatchupHref(null, validHref, new Set()),
        false
      );
      const throwingRouterProxy = new Proxy(
        {},
        {
          get: () => {
            throw new Error('router proxy boom');
          },
        }
      );
      assert.equal(
        prefetchVersusMatchupHref(throwingRouterProxy, validHref, new Set()),
        false
      );
      const asyncRejectRouter = {
        prefetch: () => Promise.reject(new Error('async prefetch fail')),
      };
      assert.equal(
        prefetchVersusMatchupHref(asyncRejectRouter, validHref, new Set()),
        true
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    it('guards startNavigationProgress, startTransition, and router.push cleanly', async () => {
      const validHref =
        '/compare/galaxy-s25-ultra-vs-iphone-16-pro-max?preset=camera';

      // Unsafe href never calls startProgress or router.push.
      let progressCalled = 0;
      let pushCalled = 0;
      assert.equal(
        executeVersusMatchupNavigation({
          href: '/compare/../admin-vs-galaxy-s25-ultra',
          router: {
            push: () => {
              pushCalled += 1;
            },
          },
          startProgress: () => {
            progressCalled += 1;
          },
        }),
        false
      );
      assert.equal(progressCalled, 0);
      assert.equal(pushCalled, 0);

      // Throwing startNavigationProgress must NOT block router.push.
      const pushedCalls: Array<{
        href: string;
        options?: { scroll?: boolean };
      }> = [];
      assert.equal(
        executeVersusMatchupNavigation({
          href: validHref,
          router: {
            push: (href, options) => {
              pushedCalls.push({ href, options });
            },
          },
          startProgress: () => {
            throw new Error('progress bar boom');
          },
          scheduleTransition: (cb) => cb(),
        }),
        true
      );
      assert.deepEqual(pushedCalls, [
        { href: validHref, options: { scroll: false } },
      ]);

      // Throwing scheduleTransition falls back to guarded router.push.
      const fallbackPushed: string[] = [];
      assert.equal(
        executeVersusMatchupNavigation({
          href: validHref,
          router: {
            push: (href) => {
              fallbackPushed.push(href);
            },
          },
          scheduleTransition: () => {
            throw new Error('transition boom');
          },
        }),
        true
      );
      assert.deepEqual(fallbackPushed, [validHref]);

      // Throwing router.push, null router, throwing proxy router, and async rejection never crash.
      assert.equal(
        executeVersusMatchupNavigation({
          href: validHref,
          router: {
            push: () => {
              throw new Error('push boom');
            },
          },
          scheduleTransition: (cb) => cb(),
        }),
        false
      );
      assert.equal(
        executeVersusMatchupNavigation({
          href: validHref,
          router: null,
          scheduleTransition: (cb) => cb(),
        }),
        false
      );
      assert.equal(
        executeVersusMatchupNavigation({
          href: validHref,
          router: new Proxy(
            {},
            {
              get: () => {
                throw new Error('router boom');
              },
            }
          ),
          scheduleTransition: (cb) => cb(),
        }),
        false
      );
      assert.equal(
        executeVersusMatchupNavigation({
          href: validHref,
          router: {
            push: () => Promise.reject(new Error('async push fail')),
          },
          scheduleTransition: (cb) => cb(),
        }),
        true
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  });

  describe('6. Preservation invariants (Suspense, Tailwind tokens, zero hex/inline styles/em-dashes)', () => {
    it('preserves Suspense wrapper, Tailwind tokens, and clean source formatting', () => {
      const src = readFileSync(SWITCHER_PATH, 'utf8');
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(src),
        false,
        'VersusMatchupSwitcher.tsx must contain zero em-dashes or en-dashes'
      );
      assert.equal(
        src.includes('/10'),
        false,
        'VersusMatchupSwitcher.tsx must not contain /10 rating strings'
      );

      const jsxSrc = src.slice(
        src.indexOf('export default function VersusMatchupSwitcher')
      );
      const codeOnly = jsxSrc
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.doesNotMatch(
        codeOnly,
        /#[0-9a-f]{3,8}/i,
        'VersusMatchupSwitcher JSX must have zero hardcoded hex colors'
      );
      assert.doesNotMatch(
        codeOnly,
        /\bstyle=\{\{/,
        'VersusMatchupSwitcher JSX must have zero inline style objects'
      );
      assert.ok(
        jsxSrc.includes('<Suspense fallback={null}>') &&
          jsxSrc.includes('<VersusSwitcherQuerySync'),
        'VersusMatchupSwitcher JSX must preserve <Suspense> around VersusSwitcherQuerySync'
      );
      assert.ok(
        src.includes('buildVersusMatchupHref') &&
          src.includes('prefetchVersusMatchupHref') &&
          src.includes('resolveVersusLaunchHref') &&
          src.includes('executeVersusMatchupNavigation'),
        'VersusMatchupSwitcher must route prefetch and launch through hardened helpers'
      );
    });
  });
});
