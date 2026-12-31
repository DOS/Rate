import assert from 'node:assert/strict';
import Module from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  AppRouterContext,
  type AppRouterInstance,
} from 'next/dist/shared/lib/app-router-context.shared-runtime';
import {
  PathnameContext,
  SearchParamsContext,
} from 'next/dist/shared/lib/hooks-client-context.shared-runtime';
import enMessages from '../../../../../locales/en.json';

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeThrowingPropObject(
  propName: string,
  base: Record<string, unknown> = {}
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...base };
  Object.defineProperty(obj, propName, {
    enumerable: true,
    get() {
      throw new Error(`hostile getter: ${propName}`);
    },
  });
  return obj;
}

async function main() {
  console.warn('Running catalog controls runtime guards suite (DOS/Rate#3389)');

  const origLoad = (
    Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    }
  )._load;

  (
    Module as unknown as {
      _load: (req: string, parent: unknown, isMain: boolean) => unknown;
    }
  )._load = function (req: string, parent: unknown, isMain: boolean) {
    if (req.endsWith('.module.css')) {
      return new Proxy(
        {},
        {
          get: (_target, prop) =>
            typeof prop === 'string' && prop !== '__esModule'
              ? prop
              : undefined,
        }
      );
    }
    if (req.endsWith('.css') || req.endsWith('.scss')) return {};
    if (req === '@/lib/navigation') {
      return {
        Link: ({
          href,
          prefetch: _prefetch,
          children,
          ...rest
        }: {
          href: string;
          prefetch?: boolean;
          children?: React.ReactNode;
          [key: string]: unknown;
        }) => {
          void _prefetch;
          return React.createElement('a', { href, ...rest }, children);
        },
        usePathname: () => '/smartphones',
        useRouter: () => ({
          back: () => {},
          forward: () => {},
          refresh: () => {},
          push: () => {},
          replace: () => {},
          prefetch: () => {},
          bfcacheId: 'test-catalog-controls',
        }),
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const {
      default: RangeSlider,
      sanitizeSliderBounds,
      sanitizeSliderTuple,
    } = await import('../range-slider');
    const {
      default: CatalogSortDropdown,
      resolveActiveCatalogSortItem,
      resolveCatalogSortKeyTarget,
      sanitizeCatalogSortHref,
      sanitizeCatalogSortItems,
    } = await import('../catalog-sort-dropdown');
    const {
      default: ListSidebarOne,
      applySidebarBrandToggle,
      resolveSidebarActiveBrands,
      sanitizeSidebarBankTypeFacets,
      sanitizeSidebarBrandFacets,
      sanitizeSidebarBrands,
      sanitizeSidebarCategories,
      sanitizeSidebarHostingProviderTypeFacets,
      sanitizeSidebarKeyword,
      sanitizeSidebarLocationFacets,
      sanitizeSidebarPositiveInts,
      sanitizeSidebarPriceMillion,
      sanitizeSidebarRating,
      sanitizeSidebarRelationFacets,
      sanitizeSidebarSectorFacets,
      sanitizeSidebarTelecomProviderTypeFacets,
    } = await import('../list-sidebar-one');

    // =========================================================================
    // 1. range-slider.tsx guards
    // =========================================================================
    assert.deepEqual(sanitizeSliderBounds(5, 60, 2), {
      min: 5,
      max: 60,
      step: 2,
    });
    // Prevent division by zero when max <= min.
    assert.deepEqual(sanitizeSliderBounds(10, 10, 1), {
      min: 10,
      max: 110,
      step: 1,
    });
    assert.deepEqual(sanitizeSliderBounds(50, 10, -1), {
      min: 50,
      max: 150,
      step: 1,
    });
    // Reject step <= 0 or step > span.
    assert.deepEqual(sanitizeSliderBounds(0, 10, 0), {
      min: 0,
      max: 10,
      step: 1,
    });
    assert.deepEqual(sanitizeSliderBounds(0, 10, -5), {
      min: 0,
      max: 10,
      step: 1,
    });
    assert.deepEqual(sanitizeSliderBounds(0, 10, 50), {
      min: 0,
      max: 10,
      step: 1,
    });
    // Sub-1 span defaults step to span when invalid.
    assert.deepEqual(sanitizeSliderBounds(0, 0.5, 0), {
      min: 0,
      max: 0.5,
      step: 0.5,
    });
    // Normalize -0 -> 0.
    const negZeroBounds = sanitizeSliderBounds(-0, 10, 1);
    assert.equal(Object.is(negZeroBounds.min, 0), true);
    assert.equal(Object.is(negZeroBounds.min, -0), false);
    // Overflow trap when min is Number.MAX_VALUE.
    const overflowBounds = sanitizeSliderBounds(
      Number.MAX_VALUE,
      Number.MAX_VALUE,
      1
    );
    assert.equal(overflowBounds.min, 0);
    assert.equal(overflowBounds.max, 100);
    assert.equal(overflowBounds.step, 1);
    // Reject NaN, Infinity, Symbols, booleans, radix strings, control chars, lone surrogates.
    assert.deepEqual(
      sanitizeSliderBounds(Number.NaN, Number.POSITIVE_INFINITY, Symbol('s')),
      { min: 0, max: 100, step: 1 }
    );
    assert.deepEqual(sanitizeSliderBounds(true, false, '0x10'), {
      min: 0,
      max: 100,
      step: 1,
    });
    assert.deepEqual(sanitizeSliderBounds('0b101', '0o77', '1\u0000'), {
      min: 0,
      max: 100,
      step: 1,
    });
    assert.deepEqual(sanitizeSliderBounds('5\uD800', '20\uDC00', '2'), {
      min: 0,
      max: 100,
      step: 2,
    });

    // sanitizeSliderTuple: normal, clamping, -0, revoked Proxy, sparse array, throwing getter.
    assert.deepEqual(sanitizeSliderTuple([45, 15], 10, 60), [15, 45]);
    assert.deepEqual(sanitizeSliderTuple([-10, 999], 10, 60), [10, 60]);
    const negZeroTuple = sanitizeSliderTuple([-0, -0], 0, 100);
    assert.equal(Object.is(negZeroTuple[0], 0), true);
    assert.equal(Object.is(negZeroTuple[1], 0), true);
    assert.deepEqual(
      sanitizeSliderTuple([Symbol('a'), '0x20'], 10, 60),
      [10, 60]
    );
    assert.deepEqual(sanitizeSliderTuple([true, false], 10, 60), [10, 60]);
    assert.deepEqual(
      sanitizeSliderTuple(makeRevokedProxy([20, 40]), 10, 60),
      [10, 60]
    );
    const sparseTuple = new Array<number>(2);
    sparseTuple[1] = 40;
    assert.deepEqual(sanitizeSliderTuple(sparseTuple, 10, 60), [10, 40]);
    const throwingTuple = [20, 40];
    Object.defineProperty(throwingTuple, '0', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    assert.deepEqual(sanitizeSliderTuple(throwingTuple, 10, 60), [10, 40]);

    // =========================================================================
    // 2. catalog-sort-dropdown.tsx guards
    // =========================================================================
    assert.equal(
      sanitizeCatalogSortHref('/smartphones?sort=price_asc'),
      '/smartphones?sort=price_asc'
    );
    assert.equal(sanitizeCatalogSortHref('?sort=newest'), '?sort=newest');
    assert.equal(sanitizeCatalogSortHref('//evil.example/x'), null);
    assert.equal(sanitizeCatalogSortHref('/\\evil.example/x'), null);
    assert.equal(sanitizeCatalogSortHref('javascript:alert(1)'), null);
    assert.equal(sanitizeCatalogSortHref('data:text/html,hi'), null);
    assert.equal(sanitizeCatalogSortHref('/bad path'), null);
    assert.equal(sanitizeCatalogSortHref('\uD800\u0000\uDC00'), null);
    assert.equal(sanitizeCatalogSortHref(Symbol('href')), null);

    // sanitizeCatalogSortItems: revoked Proxy, sparse array, throwing getter, prototype keys,
    // lone surrogates before control chars, valid emoji pairs, back-to-back control chars.
    assert.deepEqual(sanitizeCatalogSortItems(makeRevokedProxy([])), []);
    const sparseSortItems = new Array<unknown>(6);
    sparseSortItems[1] = {
      href: '/smartphones?sort=rating',
      label: '🔥 Best\u0000\u0001\u0002 rated',
      active: true,
    };
    sparseSortItems[2] = makeRevokedProxy({
      href: '/smartphones?sort=revoked',
      label: 'Revoked',
      active: false,
    });
    sparseSortItems[3] = makeThrowingPropObject('label', {
      href: '/smartphones?sort=throw',
      active: false,
    });
    sparseSortItems[4] = {
      href: '/smartphones?sort=surrogate',
      label: '\uD800\u0000\uDC00',
      active: false,
    };
    sparseSortItems[5] = {
      href: '/smartphones?sort=rating',
      label: 'Duplicate href should be dropped',
      active: false,
    };
    const sanitizedSortItems = sanitizeCatalogSortItems(sparseSortItems);
    assert.deepEqual(sanitizedSortItems, [
      {
        href: '/smartphones?sort=rating',
        label: '🔥 Best rated',
        active: true,
      },
    ]);

    // Bounded cap at 32 items.
    const manySortItems = Array.from({ length: 50 }, (_, i) => ({
      href: `/smartphones?sort=s${i}`,
      label: `Sort ${i}`,
      active: i === 0,
    }));
    assert.equal(sanitizeCatalogSortItems(manySortItems).length, 32);

    // Prototype-key safe active item lookup & keyboard navigation target lookup.
    assert.equal(
      resolveActiveCatalogSortItem(sanitizedSortItems, '__proto__'),
      null
    );
    assert.equal(
      resolveActiveCatalogSortItem(sanitizedSortItems, 'constructor'),
      null
    );
    assert.equal(
      resolveActiveCatalogSortItem(sanitizedSortItems, 'toString'),
      null
    );
    assert.deepEqual(resolveActiveCatalogSortItem(sanitizedSortItems), {
      href: '/smartphones?sort=rating',
      label: '🔥 Best rated',
      active: true,
    });
    assert.equal(resolveCatalogSortKeyTarget('ArrowDown', 0, 4), 1);
    assert.equal(resolveCatalogSortKeyTarget('ArrowUp', 0, 4), -1);
    assert.equal(resolveCatalogSortKeyTarget('Home', 2, 4), 0);
    assert.equal(resolveCatalogSortKeyTarget('End', 0, 4), 3);
    assert.equal(resolveCatalogSortKeyTarget('toString', 0, 4), null);
    assert.equal(resolveCatalogSortKeyTarget('constructor', 0, 4), null);
    assert.equal(resolveCatalogSortKeyTarget('__proto__', 0, 4), null);
    assert.equal(resolveCatalogSortKeyTarget('valueOf', 0, 4), null);
    assert.equal(resolveCatalogSortKeyTarget('ArrowDown', 0, 0), null);
    assert.equal(resolveCatalogSortKeyTarget(Symbol('k'), 0, 4), null);

    // =========================================================================
    // 3. list-sidebar-one.tsx guards
    // =========================================================================
    // Rating: strict 5-star scale, -0 -> 0, reject Symbols/booleans/radix/NaN/Infinity.
    assert.equal(sanitizeSidebarRating('4.5'), 4.5);
    assert.equal(sanitizeSidebarRating('9.9'), 5);
    assert.equal(Object.is(sanitizeSidebarRating(-0), 0), true);
    assert.equal(sanitizeSidebarRating(Symbol('r')), 0);
    assert.equal(sanitizeSidebarRating(true), 0);
    assert.equal(sanitizeSidebarRating('0x4'), 0);
    assert.equal(sanitizeSidebarRating('0b11'), 0);
    assert.equal(sanitizeSidebarRating('4\u0000'), 0);
    assert.equal(sanitizeSidebarRating('4\uD800'), 0);

    // Positive ints: reject radix strings, control chars, lone surrogates, cap count.
    assert.deepEqual(
      sanitizeSidebarPositiveInts('8, 0x10, 0b100, 0o10, 12, -0, NaN, 16', 64),
      [8, 12, 16]
    );
    assert.deepEqual(sanitizeSidebarPositiveInts(Symbol('ram')), []);
    assert.deepEqual(sanitizeSidebarPositiveInts('\uD800\u0000\uDC00'), []);

    // Brands & keywords: lone surrogates stripped before control chars, valid emoji preserved.
    assert.deepEqual(
      sanitizeSidebarBrands(
        'Apple\u0000\u0001\u0002, \uD800\u0000\uDC00, 📱 PhoneBrand'
      ),
      ['Apple', '📱 PhoneBrand']
    );
    assert.deepEqual(
      resolveSidebarActiveBrands(null, '\uD800\u0000\uDC00'),
      []
    );
    assert.equal(sanitizeSidebarKeyword('\uD800\u0000\uDC00'), '');
    assert.equal(sanitizeSidebarKeyword('Phone 📱 Pro'), 'Phone 📱 Pro');
    assert.equal(sanitizeSidebarKeyword('a\u0000\u0001\u0002b'), 'ab');
    assert.equal(sanitizeSidebarKeyword(Symbol('q')), '');

    // applySidebarBrandToggle tolerates hostile URLSearchParams.
    const hostileParams = {
      get() {
        throw new Error('hostile get');
      },
      set() {},
      delete() {},
    } as unknown as URLSearchParams;
    assert.doesNotThrow(() => applySidebarBrandToggle(hostileParams, 'Apple'));

    // Price million: -0 -> 0, reject Symbols/booleans/radix/NaN/Infinity.
    assert.equal(
      Object.is(sanitizeSidebarPriceMillion(-0, -0, 80, -0, 1), 0),
      true
    );
    assert.equal(sanitizeSidebarPriceMillion(Symbol('p'), 1, 80, 1), 1);
    assert.equal(sanitizeSidebarPriceMillion(true, 1, 80, 1), 1);
    assert.equal(sanitizeSidebarPriceMillion('0x1000000', 1, 80, 1), 1);
    assert.equal(sanitizeSidebarPriceMillion('15000000', 1, 80, 1), 15);

    // Bounded own-key facet sanitizers against hostile inputs.
    assert.deepEqual(sanitizeSidebarCategories(makeRevokedProxy([])), []);
    const hostileCategories = new Array<unknown>(5);
    hostileCategories[0] = {
      id: 'c1',
      slug: 'smartphones',
      name: '📱 Smart\u0000\u0001phones',
      display_order: 1,
    };
    hostileCategories[1] = {
      id: 'c2',
      slug: '__proto__',
      name: 'Pollute',
    };
    hostileCategories[2] = makeThrowingPropObject('slug', {
      id: 'c3',
      name: 'Thrower',
    });
    hostileCategories[3] = {
      id: 'c4',
      slug: 'empty-surrogate',
      name: '\uD800\u0000\uDC00',
    };
    assert.deepEqual(sanitizeSidebarCategories(hostileCategories), [
      {
        id: 'c1',
        parent_id: null,
        name: '📱 Smartphones',
        slug: 'smartphones',
        icon: null,
        display_order: 1,
      },
    ]);

    assert.deepEqual(sanitizeSidebarBrandFacets(makeRevokedProxy([])), []);
    assert.deepEqual(
      sanitizeSidebarBrandFacets([
        { name: 'Apple', count: 12 },
        { name: '__proto__', count: 5 },
        { name: 'Bad,Comma', count: 3 },
        { name: '\uD800\u0000\uDC00', count: 2 },
        makeThrowingPropObject('name', { count: 9 }),
        { name: 'Samsung', count: -5 },
      ]),
      [
        { name: 'Apple', count: 12 },
        { name: 'Samsung', count: 0 },
      ]
    );

    assert.deepEqual(sanitizeSidebarSectorFacets(makeRevokedProxy([])), []);
    assert.deepEqual(
      sanitizeSidebarSectorFacets([
        {
          sector_slug: 'coffee',
          sector_name: 'Coffee ☕',
          chain_count: 4,
          branch_count: -0,
        },
        { sector_slug: 'constructor', sector_name: 'Bad', chain_count: 1 },
        makeThrowingPropObject('sector_slug'),
      ]),
      [
        {
          sector_slug: 'coffee',
          sector_name: 'Coffee ☕',
          chain_count: 4,
          branch_count: 0,
        },
      ]
    );

    assert.deepEqual(sanitizeSidebarBankTypeFacets(makeRevokedProxy([])), []);
    assert.deepEqual(
      sanitizeSidebarBankTypeFacets([
        { bank_type: 'commercial', bank_count: 10 },
        { bank_type: 'prototype', bank_count: 2 },
        makeThrowingPropObject('bank_type'),
      ]),
      [{ bank_type: 'commercial', bank_count: 10 }]
    );

    assert.deepEqual(
      sanitizeSidebarHostingProviderTypeFacets([
        { hosting_provider_type: 'cloud_vps', provider_count: 7 },
        { hosting_provider_type: '__proto__', provider_count: 1 },
      ]),
      [{ hosting_provider_type: 'cloud_vps', provider_count: 7 }]
    );

    assert.deepEqual(
      sanitizeSidebarTelecomProviderTypeFacets([
        { telecom_provider_type: 'mobile_mno', provider_count: 3 },
        { telecom_provider_type: 'constructor', provider_count: 1 },
      ]),
      [{ telecom_provider_type: 'mobile_mno', provider_count: 3 }]
    );

    assert.deepEqual(sanitizeSidebarRelationFacets(makeRevokedProxy([])), []);
    assert.deepEqual(
      sanitizeSidebarRelationFacets([
        {
          relation_type: 'developed_by',
          forward_label_vi: 'Chủ đầu tư',
          forward_label_en: 'Developer',
          display_order: 1,
          targets: [
            {
              item_id: 'item-1',
              slug: 'vinhomes',
              name: 'Vinhomes',
              count: 8,
            },
            {
              item_id: 'item-2',
              slug: '__proto__',
              name: 'Bad',
              count: 1,
            },
            makeThrowingPropObject('name', { item_id: 'item-3', slug: 'bad' }),
          ],
        },
        {
          relation_type: 'invalid_rel_code',
          forward_label_vi: 'X',
          forward_label_en: 'X',
          targets: [{ item_id: 'x', slug: 'x', name: 'X', count: 1 }],
        },
      ]),
      [
        {
          relation_type: 'developed_by',
          forward_label_vi: 'Chủ đầu tư',
          forward_label_en: 'Developer',
          display_order: 1,
          targets: [
            {
              item_id: 'item-1',
              slug: 'vinhomes',
              name: 'Vinhomes',
              category_slug: null,
              expert_rating: null,
              rating_score: null,
              count: 8,
            },
          ],
        },
      ]
    );

    assert.equal(
      sanitizeSidebarLocationFacets(makeRevokedProxy({})),
      undefined
    );
    assert.deepEqual(
      sanitizeSidebarLocationFacets({
        provinces: [
          { code: 'hn', count: 20 },
          { code: '__proto__', count: 1 },
          makeThrowingPropObject('code'),
        ],
        districts: [
          { code: 'cau-giay', province_code: 'hn', count: 5 },
          makeThrowingPropObject('province_code', { code: 'bad' }),
        ],
      }),
      {
        provinces: [{ code: 'hn', count: 20 }],
        districts: [{ code: 'cau-giay', province_code: 'hn', count: 5 }],
      }
    );

    // =========================================================================
    // 4. SSR smoke rendering under hostile props
    // =========================================================================
    const stubRouter: AppRouterInstance = {
      bfcacheId: 'test-guards',
      back: () => {},
      forward: () => {},
      refresh: () => {},
      push: () => {},
      replace: () => {},
      prefetch: () => {},
    };
    const Provider = NextIntlClientProvider as unknown as React.ComponentType<{
      locale: string;
      messages: Record<string, unknown>;
      timeZone: string;
      children?: React.ReactNode;
    }>;

    const sliderHtml = renderToStaticMarkup(
      React.createElement(
        Provider,
        {
          locale: 'en',
          messages: enMessages as unknown as Record<string, unknown>,
          timeZone: 'Asia/Ho_Chi_Minh',
        },
        React.createElement(RangeSlider, {
          min: Number.NaN,
          max: Number.NEGATIVE_INFINITY,
          step: -0,
          value: makeRevokedProxy([10, 50]) as unknown as [number, number],
          unitSuffix: 'M\u0000\u0001₫',
          spokenUnit: '\uD800\u0000\uDC00million',
        })
      )
    );
    assert.ok(sliderHtml.includes('M₫'), 'RangeSlider renders sanitized unit');

    const sortHtml = renderToStaticMarkup(
      React.createElement(CatalogSortDropdown, {
        label: 'Sort\u0000\u0001 🔥',
        items: makeRevokedProxy([]) as never,
      })
    );
    assert.ok(
      sortHtml.includes('Sort 🔥'),
      'CatalogSortDropdown renders safely'
    );

    const sortWithItemsHtml = renderToStaticMarkup(
      React.createElement(CatalogSortDropdown, {
        label: 'Sort by',
        items: [
          {
            href: '/smartphones?sort=rating',
            label: 'Top rated',
            active: true,
          },
          {
            href: '/smartphones?sort=price_asc',
            label: 'Lowest price',
            active: false,
          },
        ],
      })
    );
    assert.match(sortWithItemsHtml, /<button\b[^>]*id="shortfilter"/);
    assert.match(sortWithItemsHtml, /aria-labelledby="shortfilter"/);
    assert.match(sortWithItemsHtml, /popover="auto"/);
    assert.match(sortWithItemsHtml, /data-slot="dropdown-menu-content"/);
    assert.match(sortWithItemsHtml, /data-slot="dropdown-menu-link"/);
    assert.match(sortWithItemsHtml, /aria-current="true"/);
    assert.equal(
      (sortWithItemsHtml.match(/\brel="nofollow"/g) ?? []).length,
      2,
      'CatalogSortDropdown must emit rel="nofollow" on every sort link'
    );

    const sidebarHtml = renderToStaticMarkup(
      React.createElement(
        AppRouterContext.Provider,
        { value: stubRouter },
        React.createElement(
          PathnameContext.Provider,
          { value: '/smartphones' },
          React.createElement(
            SearchParamsContext.Provider,
            { value: new URLSearchParams('q=test&rating=4.5') },
            React.createElement(
              Provider,
              {
                locale: 'en',
                messages: enMessages as unknown as Record<string, unknown>,
                timeZone: 'Asia/Ho_Chi_Minh',
              },
              React.createElement(ListSidebarOne, {
                categorySlug: 'smartphones',
                categories: makeRevokedProxy([]) as never,
                brandFacets: makeRevokedProxy([]) as never,
                relationFacets: makeRevokedProxy([]) as never,
                locationFacets: makeRevokedProxy({}) as never,
                sectorFacets: makeRevokedProxy([]) as never,
                bankTypeFacets: makeRevokedProxy([]) as never,
                hostingProviderTypeFacets: makeRevokedProxy([]) as never,
                telecomProviderTypeFacets: makeRevokedProxy([]) as never,
              })
            )
          )
        )
      )
    );
    assert.ok(
      sidebarHtml.includes('id="filterSlider"'),
      'ListSidebarOne renders safely under revoked Proxy props'
    );

    console.warn('Catalog controls runtime guards suite passed');
  } finally {
    (
      Module as unknown as {
        _load: (req: string, parent: unknown, isMain: boolean) => unknown;
      }
    )._load = origLoad;
  }
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
