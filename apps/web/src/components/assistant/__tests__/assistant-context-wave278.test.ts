import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  MAX_ASSISTANT_API_FILTER_VALUE_LEN,
  areAssistantContextsEqual,
  extractAssistantPageContext,
  getAssistantQuickPrompts,
  toAssistantRequestPageContext,
  type AssistantPageContext,
} from '../assistant-context';

const EM_OR_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\/\s?10(?![\d])/;
const RATE_DOMAIN_RE = /\brate\.vn\b/i;
const RETAIL_EN_RE =
  /\bbuy\b.*\bwait\b|\bwait for\b|\bbelow median\b|\breal deals?\b|\bgenuine deals?\b|\bprice drop\b|\bcombo\b|\bshipping\b|\bbetter value\b|\bbest value\b/i;
const RETAIL_VI_RE =
  /\bmua\b.*\bchờ\b|\bchờ giảm\b|\bdeal thật\b|\bgiá trung vị\b|\bđáng mua\b|\bđáng tiền\b|\bcombo\b|\bgiỏ\b|\bmáy nào\b|\bmáy tốt nhất\b/i;

function assertPromptHygiene(
  prompts: readonly [string, string, string],
  label: string
) {
  assert.equal(prompts.length, 3, label);
  for (const prompt of prompts) {
    assert.ok(prompt.length > 5 && prompt.length <= 140, `${label}: ${prompt}`);
    assert.equal(EM_OR_EN_DASH_RE.test(prompt), false, `${label}: ${prompt}`);
    assert.equal(TEN_POINT_RE.test(prompt), false, `${label}: ${prompt}`);
    assert.equal(RATE_DOMAIN_RE.test(prompt), false, `${label}: ${prompt}`);
  }
}

function assertNonRetailPrompts(
  prompts: readonly [string, string, string],
  locale: 'vi' | 'en',
  label: string
) {
  assertPromptHygiene(prompts, label);
  const joined = prompts.join(' ');
  const retailRe = locale === 'vi' ? RETAIL_VI_RE : RETAIL_EN_RE;
  assert.doesNotMatch(
    joined,
    retailRe,
    `${label}: retail wording leaked in ${joined}`
  );
  assert.match(joined, /5[\s-]?(?:star|sao)/i, `${label}: missing 5-star`);
  assert.match(
    joined,
    locale === 'vi' ? /uy tín|tin cậy/i : /trust/i,
    `${label}: missing trust`
  );
  assert.match(
    joined,
    locale === 'vi' ? /ưu nhược điểm/i : /pros and cons/i,
    `${label}: missing pros/cons`
  );
}

describe('Wave 278: State-aware Ask Rate AI quick prompts for home and compare', () => {
  it('preserves base home prompts when tray and filters are empty or unsafe', () => {
    for (const locale of ['en', 'vi'] as const) {
      const base = getAssistantQuickPrompts({
        pageType: 'home',
        locale,
        pathname: '/',
      });
      assertPromptHygiene(base, `${locale}/home/base`);

      const empty = getAssistantQuickPrompts({
        pageType: 'home',
        locale,
        pathname: '/',
        traySlugs: [],
        filters: {},
      });
      assert.deepEqual(empty, base);

      const singleTray = getAssistantQuickPrompts({
        pageType: 'home',
        locale,
        pathname: '/',
        traySlugs: ['iphone-16'],
      });
      assert.deepEqual(singleTray, base);

      const duplicateSingleTray = getAssistantQuickPrompts({
        pageType: 'home',
        locale,
        pathname: '/',
        traySlugs: ['iphone-16', 'iphone-16'],
      });
      assert.deepEqual(duplicateSingleTray, base);

      const unsafeFilters = getAssistantQuickPrompts(
        extractAssistantPageContext({
          pathname: `/${locale}`,
          search:
            '?q=https%3A%2F%2Fshopee.vn%2Fproduct%2F123&cat=not-a-real-category',
          locale,
        })
      );
      assert.deepEqual(unsafeFilters, base);

      const rateDomainQuery = getAssistantQuickPrompts(
        extractAssistantPageContext({
          pathname: `/${locale}`,
          search: '?q=rate.vn',
          locale,
        })
      );
      assert.deepEqual(rateDomainQuery, base);
    }
  });

  it('tailors home compare prompt to active tray labels (2 items) or item count (> 2)', () => {
    const enPair = getAssistantQuickPrompts({
      pageType: 'home',
      locale: 'en',
      pathname: '/',
      traySlugs: ['iphone-16', 'galaxy-s25'],
    });
    assertPromptHygiene(enPair, 'en/home/tray-2');
    assert.match(enPair[2], /iPhone 16/);
    assert.match(enPair[2], /Galaxy S25/);
    assert.doesNotMatch(enPair[2], /iPhone 16 Pro Max|Galaxy S25 Ultra/);

    const viPair = getAssistantQuickPrompts({
      pageType: 'home',
      locale: 'vi',
      pathname: '/',
      traySlugs: ['iphone-16', 'galaxy-s25'],
    });
    assertPromptHygiene(viPair, 'vi/home/tray-2');
    assert.match(viPair[2], /iPhone 16/);
    assert.match(viPair[2], /Galaxy S25/);
    assert.doesNotMatch(viPair[2], /iPhone 16 Pro Max|Galaxy S25 Ultra/);

    const enThree = getAssistantQuickPrompts({
      pageType: 'home',
      locale: 'en',
      pathname: '/',
      traySlugs: ['iphone-16', 'galaxy-s25', 'xiaomi-15'],
    });
    assertPromptHygiene(enThree, 'en/home/tray-3');
    assert.match(enThree[2], /\b3 items\b/);
    assert.doesNotMatch(enThree[2], /iPhone 16 Pro Max|Galaxy S25 Ultra/);

    const viFour = getAssistantQuickPrompts({
      pageType: 'home',
      locale: 'vi',
      pathname: '/',
      traySlugs: ['a', 'b', 'c', 'd'],
    });
    assertPromptHygiene(viFour, 'vi/home/tray-4');
    assert.match(viFour[2], /\b4 lựa chọn\b/);

    // Deduplicates and drops unsafe/URL tray entries before choosing pair labels.
    const dedupedPair = getAssistantQuickPrompts({
      pageType: 'home',
      locale: 'en',
      pathname: '/',
      traySlugs: [
        '__proto__',
        'https://rate.vn/bad',
        'iphone-16',
        'iphone-16',
        'galaxy-s25',
      ],
    });
    assertPromptHygiene(dedupedPair, 'en/home/tray-deduped');
    assert.match(dedupedPair[2], /iPhone 16/);
    assert.match(dedupedPair[2], /Galaxy S25/);

    // 2 normal slugs + 1 valid-shape >100-char slug must count as 3, not a 2-item pair.
    const threeWithLong = getAssistantQuickPrompts({
      pageType: 'home',
      locale: 'en',
      pathname: '/',
      traySlugs: ['iphone-16', 'galaxy-s25', `long-${'x'.repeat(110)}`],
    });
    assertPromptHygiene(threeWithLong, 'en/home/tray-3-with-long');
    assert.match(threeWithLong[2], /\b3 items\b/);

    // Un-disambiguatable collision falls back cleanly to count 2.
    const colliding = getAssistantQuickPrompts({
      pageType: 'home',
      locale: 'en',
      pathname: '/',
      traySlugs: ['iphone-16', 'iphone_16'],
    });
    assertPromptHygiene(colliding, 'en/home/tray-colliding');
    assert.match(colliding[2], /\b2 items\b/);

    // Distinguishing suffixes preserved when 36-char truncation would collide.
    const disambiguated = getAssistantQuickPrompts({
      pageType: 'home',
      locale: 'vi',
      pathname: '/',
      traySlugs: [
        'asus-rog-strix-scar-18-gaming-laptop-2025',
        'asus-rog-strix-scar-18-gaming-laptop-2026',
      ],
    });
    assertPromptHygiene(disambiguated, 'vi/home/tray-disambiguated');
    assert.ok(disambiguated[2].includes('2025'));
    assert.ok(disambiguated[2].includes('2026'));

    // Variant pins formatted cleanly.
    const pinned = getAssistantQuickPrompts({
      pageType: 'home',
      locale: 'en',
      pathname: '/',
      traySlugs: ['iphone-17-pro@256gb', 'iphone-17-pro@512gb'],
    });
    assertPromptHygiene(pinned, 'en/home/tray-variant-pins');
    assert.match(pinned[2], /256GB/);
    assert.match(pinned[2], /512GB/);
  });

  it('tailors home prompts for safe q, cat/category, and budget filters in en and vi', () => {
    const enQueryOnly = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en',
        search: '?q=OLED+monitor',
        locale: 'en',
      })
    );
    assertPromptHygiene(enQueryOnly, 'en/home/q');
    assert.match(enQueryOnly[0], /OLED monitor/);
    assert.match(enQueryOnly[1], /Rate/);
    assert.doesNotMatch(enQueryOnly[2], /iPhone 16 Pro Max|Galaxy S25 Ultra/);

    const viQueryOnly = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi',
        search: '?q=màn+hình+OLED',
        locale: 'vi',
      })
    );
    assertPromptHygiene(viQueryOnly, 'vi/home/q');
    assert.match(viQueryOnly[0], /màn hình OLED/);
    assert.match(viQueryOnly[1], /Rate/);
    assert.doesNotMatch(viQueryOnly[2], /iPhone 16 Pro Max|Galaxy S25 Ultra/);

    const enCatBudget = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en',
        search: '?cat=laptops&maxprice=20000000',
        locale: 'en',
      })
    );
    assertPromptHygiene(enCatBudget, 'en/home/cat+maxprice');
    assert.match(enCatBudget[0], /laptops/i);
    assert.match(enCatBudget[0], /under 20M VND/);
    assert.match(enCatBudget[1], /laptops/i);
    assert.match(enCatBudget[1], /under 20M VND/);

    const viCategoryRange = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi',
        search: '?category=smartphones&minprice=5000000&maxprice=15000000',
        locale: 'vi',
      })
    );
    assertPromptHygiene(viCategoryRange, 'vi/home/category+range');
    assert.match(viCategoryRange[0], /điện thoại/i);
    assert.match(viCategoryRange[0], /từ 5 đến 15 triệu/);

    // Combines active filters (prompts 0/1) with active tray pair (prompt 2).
    const combined = getAssistantQuickPrompts({
      pageType: 'home',
      locale: 'en',
      pathname: '/',
      filters: { cat: 'laptops', q: 'ThinkPad X1', maxprice: '35000000' },
      traySlugs: ['thinkpad-x1', 'macbook-air-m4'],
    });
    assertPromptHygiene(combined, 'en/home/filters+tray');
    assert.match(combined[0], /laptops/i);
    assert.match(combined[0], /35M VND/);
    assert.match(combined[2], /Thinkpad X1/);
    assert.match(combined[2], /MacBook Air M4/);
  });

  it('respects isNonRetail on home for non-retail filters and tray slugs while keeping look-alikes retail', () => {
    const enNonRetailCat = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en',
        search: '?cat=dental-clinics&province=ho-chi-minh',
        locale: 'en',
      })
    );
    assertNonRetailPrompts(enNonRetailCat, 'en', 'en/home/non-retail-cat');
    assert.match(enNonRetailCat[0], /dental clinics/i);
    assert.match(enNonRetailCat[0], /Ho Chi Minh/i);

    const viNonRetailTray = getAssistantQuickPrompts({
      pageType: 'home',
      locale: 'vi',
      pathname: '/',
      traySlugs: ['nha-khoa-kim', 'nha-khoa-paris'],
    });
    assertNonRetailPrompts(viNonRetailTray, 'vi', 'vi/home/non-retail-tray');
    assert.match(viNonRetailTray[2], /Nha Khoa Kim/);
    assert.match(viNonRetailTray[2], /Nha Khoa Paris/);

    const enNonRetailThree = getAssistantQuickPrompts({
      pageType: 'home',
      locale: 'en',
      pathname: '/',
      traySlugs: ['nha-khoa-kim', 'nha-khoa-paris', 'nha-khoa-sai-gon'],
    });
    assertNonRetailPrompts(enNonRetailThree, 'en', 'en/home/non-retail-tray-3');
    assert.match(enNonRetailThree[2], /\b3 items\b/);

    // Retail look-alikes stay retail.
    const lookAlike = getAssistantQuickPrompts({
      pageType: 'home',
      locale: 'en',
      pathname: '/',
      traySlugs: ['oral-b-dental-floss', 'waterpik-dental-flosser'],
    });
    assertPromptHygiene(lookAlike, 'en/home/retail-lookalike');
    assert.match(lookAlike[2], /better value/i);

    // Mixed home filter category + tray category keep independent retail/non-retail tones.
    const retailFilterNonRetailTray = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en',
        search: '?cat=laptops',
        traySlugs: ['nha-khoa-kim', 'nha-khoa-paris'],
        locale: 'en',
      })
    );
    assertPromptHygiene(
      retailFilterNonRetailTray,
      'en/home/retail-filter-non-retail-tray'
    );
    assert.match(retailFilterNonRetailTray[0], /laptops/i);
    assert.match(retailFilterNonRetailTray[1], /genuine deals/i);
    assert.match(retailFilterNonRetailTray[2], /quality and trust/i);
    assert.doesNotMatch(retailFilterNonRetailTray[2], /better value/i);

    const nonRetailFilterRetailTray = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en',
        search: '?cat=dental-clinics',
        traySlugs: ['iphone-16', 'galaxy-s25'],
        locale: 'en',
      })
    );
    assertPromptHygiene(
      nonRetailFilterRetailTray,
      'en/home/non-retail-filter-retail-tray'
    );
    assert.match(nonRetailFilterRetailTray[0], /dental clinics/i);
    assert.match(nonRetailFilterRetailTray[0], /5-star/);
    assert.match(nonRetailFilterRetailTray[2], /iPhone 16/);
    assert.match(nonRetailFilterRetailTray[2], /better value/i);
    assert.doesNotMatch(nonRetailFilterRetailTray[2], /quality and trust/i);

    // Sort-only or verdict-only filters on home preserve base prompts instead of
    // degrading into vague "Best picks right now?".
    for (const locale of ['en', 'vi'] as const) {
      const base = getAssistantQuickPrompts({
        pageType: 'home',
        locale,
        pathname: '/',
      });
      assert.deepEqual(
        getAssistantQuickPrompts(
          extractAssistantPageContext({
            pathname: `/${locale}`,
            search: '?sort=price_asc',
            locale,
          })
        ),
        base
      );
      assert.deepEqual(
        getAssistantQuickPrompts(
          extractAssistantPageContext({
            pathname: `/${locale}`,
            search: '?verdict=buy_now',
            locale,
          })
        ),
        base
      );
    }
  });

  it('derives pair labels on compare when versusPair is null from traySlugs, ids, or slugs', () => {
    const fromTrayEn = getAssistantQuickPrompts({
      pageType: 'compare',
      locale: 'en',
      pathname: '/compare',
      category: 'smartphones',
      traySlugs: ['iphone-16', 'galaxy-s25'],
    });
    assertPromptHygiene(fromTrayEn, 'en/compare/tray-2');
    for (const prompt of fromTrayEn) {
      assert.match(prompt, /iPhone 16/);
      assert.match(prompt, /Galaxy S25/);
    }

    const fromIdsVi = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi/compare',
        search: '?cat=laptops&ids=macbook-air-m4,thinkpad-x1',
        locale: 'vi',
      })
    );
    assertPromptHygiene(fromIdsVi, 'vi/compare/ids-2');
    for (const prompt of fromIdsVi) {
      assert.match(prompt, /MacBook Air M4/);
      assert.match(prompt, /Thinkpad X1/);
    }

    // Handles variant pins (`slug@variantKey`) and slugs containing `-vs-`.
    const fromVariantSlugs = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/compare',
        search:
          '?cat=smartphones&slugs=iphone-17-pro%40512gb%2Csamsung-galaxy-s24-ultra-256gb',
        locale: 'en',
      })
    );
    assertPromptHygiene(fromVariantSlugs, 'en/compare/slugs-variant');
    assert.match(fromVariantSlugs[0], /iPhone 17 Pro 512GB/);
    assert.match(fromVariantSlugs[0], /Samsung Galaxy S24 Ultra 256GB/);

    const withInternalVs = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/compare',
        search: '?cat=smartphones&slugs=special-vs-edition%2Ciphone-16-pro',
        locale: 'en',
      })
    );
    assertPromptHygiene(withInternalVs, 'en/compare/slugs-internal-vs');
    assert.match(withInternalVs[0], /Special Vs Edition/);
    assert.match(withInternalVs[0], /iPhone 16 Pro/);

    // Collision disambiguation across >80 chars in ?ids=.
    const collidingIds = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/compare',
        search:
          '?ids=asus-rog-strix-scar-18-gaming-laptop-2025,asus-rog-strix-scar-18-gaming-laptop-2026',
        locale: 'en',
      })
    );
    assertPromptHygiene(collidingIds, 'en/compare/ids-colliding');
    assert.ok(collidingIds[0].includes('2025'));
    assert.ok(collidingIds[0].includes('2026'));

    // 3 distinct slugs stay count-based.
    const threeOptions = getAssistantQuickPrompts({
      pageType: 'compare',
      locale: 'en',
      pathname: '/compare',
      traySlugs: ['iphone-16', 'galaxy-s25', 'xiaomi-15'],
    });
    assertPromptHygiene(threeOptions, 'en/compare/tray-3');
    assert.match(threeOptions[0], /\bthese 3 options\b/);

    // Un-disambiguatable collision falls back to count-based 2 options.
    const unDisambiguatable = getAssistantQuickPrompts({
      pageType: 'compare',
      locale: 'en',
      pathname: '/compare',
      traySlugs: ['iphone-16', 'iphone_16'],
    });
    assertPromptHygiene(unDisambiguatable, 'en/compare/colliding-fallback');
    assert.match(unDisambiguatable[0], /\bthese 2 options\b/);

    // Valid -vs- route slug still takes precedence over traySlugs/ids.
    const slugWins = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/compare/lg-oled-c4-vs-samsung-qled-s90d',
        traySlugs: ['iphone-16', 'galaxy-s25'],
        locale: 'en',
      })
    );
    assertPromptHygiene(slugWins, 'en/compare/slug-wins');
    assert.match(slugWins[0], /LG OLED C4/);
    assert.match(slugWins[0], /Samsung QLED S90D/);
    assert.doesNotMatch(slugWins[0], /iPhone 16|Galaxy S25/);

    // Shared ?slugs= / ?ids= URL must win over a stale saved tray.
    const urlSlugsBeatTray = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/compare',
        search: '?cat=laptops&slugs=macbook-air-m4,thinkpad-x1',
        traySlugs: ['iphone-16', 'galaxy-s25'],
        locale: 'en',
      })
    );
    assertPromptHygiene(urlSlugsBeatTray, 'en/compare/url-slugs-beat-tray');
    for (const prompt of urlSlugsBeatTray) {
      assert.match(prompt, /MacBook Air M4/);
      assert.match(prompt, /Thinkpad X1/);
      assert.doesNotMatch(prompt, /iPhone 16|Galaxy S25/);
    }

    const urlIdsBeatTray = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi/compare',
        search: '?ids=dell-xps-13,asus-zenbook-14',
        traySlugs: ['iphone-16', 'galaxy-s25'],
        locale: 'vi',
      })
    );
    assertPromptHygiene(urlIdsBeatTray, 'vi/compare/url-ids-beat-tray');
    assert.match(urlIdsBeatTray[0], /Dell Xps 13/);
    assert.match(urlIdsBeatTray[0], /Asus Zenbook 14/);
    assert.doesNotMatch(urlIdsBeatTray.join(' '), /iPhone 16|Galaxy S25/);

    // Single valid URL slug blocks fallback to an unrelated 2-item saved tray.
    const singleUrlBlocksTray = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/compare',
        search: '?cat=laptops&slugs=macbook-air-m4',
        traySlugs: ['iphone-16', 'galaxy-s25'],
        locale: 'en',
      })
    );
    assertPromptHygiene(singleUrlBlocksTray, 'en/compare/single-url-blocks-tray');
    assert.doesNotMatch(singleUrlBlocksTray.join(' '), /iPhone 16|Galaxy S25/);

    // Unparseable /compare/[versus] slug falls back to generic prompts, never tray.
    const genericEnCompare = getAssistantQuickPrompts({
      pageType: 'compare',
      locale: 'en',
      pathname: '/compare',
    });
    const unparseableRouteWithTray = getAssistantQuickPrompts({
      pageType: 'compare',
      locale: 'en',
      pathname: '/compare/iphone-16-vs-iphone_16',
      slug: 'iphone-16-vs-iphone_16',
      traySlugs: ['macbook-air-m4', 'thinkpad-x1'],
    });
    assert.deepEqual(unparseableRouteWithTray, genericEnCompare);
    assert.doesNotMatch(
      unparseableRouteWithTray.join(' '),
      /MacBook Air M4|Thinkpad X1/
    );

    const overlongSideWithTray = getAssistantQuickPrompts({
      pageType: 'compare',
      locale: 'en',
      pathname: `/compare/${'a'.repeat(105)}-vs-galaxy-s25`,
      slug: `${'a'.repeat(105)}-vs-galaxy-s25`,
      traySlugs: ['macbook-air-m4', 'thinkpad-x1'],
    });
    assert.deepEqual(overlongSideWithTray, genericEnCompare);

    // Parseable retail /compare/[versus] route with NO category must not inherit
    // non-retail tone or labels from a saved non-retail tray.
    const retailRouteNonRetailTray = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/compare/iphone-16-vs-galaxy-s25',
        traySlugs: ['nha-khoa-kim', 'nha-khoa-paris'],
        locale: 'en',
      })
    );
    assertPromptHygiene(
      retailRouteNonRetailTray,
      'en/compare/retail-route-non-retail-tray'
    );
    assert.match(retailRouteNonRetailTray[0], /iPhone 16/);
    assert.match(retailRouteNonRetailTray[0], /Galaxy S25/);
    assert.match(retailRouteNonRetailTray[0], /better value/i);
    assert.doesNotMatch(
      retailRouteNonRetailTray.join(' '),
      /Nha Khoa|trust/i
    );

    // /compare?category=<other> ignores a saved tray from a different category.
    const crossCategoryLaptops = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/compare',
        search: '?category=laptops',
        traySlugs: ['iphone-16', 'galaxy-s25'],
        trayCategory: 'smartphones',
        locale: 'en',
      })
    );
    assertPromptHygiene(crossCategoryLaptops, 'en/compare/cross-cat-laptops');
    assert.doesNotMatch(
      crossCategoryLaptops.join(' '),
      /iPhone 16|Galaxy S25/
    );
    assert.match(crossCategoryLaptops[2], /laptops/i);

    const crossCategoryNonRetail = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/compare',
        search: '?cat=dental-clinics',
        traySlugs: ['iphone-16', 'galaxy-s25'],
        trayCategory: 'smartphones',
        locale: 'en',
      })
    );
    assertNonRetailPrompts(
      crossCategoryNonRetail,
      'en',
      'en/compare/cross-cat-dental'
    );
    assert.doesNotMatch(
      crossCategoryNonRetail.join(' '),
      /iPhone 16|Galaxy S25/
    );

    // Matching trayCategory still uses the saved tray pair labels.
    const matchingCategoryTray = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/compare',
        search: '?category=smartphones',
        traySlugs: ['iphone-16', 'galaxy-s25'],
        trayCategory: 'smartphones',
        locale: 'en',
      })
    );
    assertPromptHygiene(matchingCategoryTray, 'en/compare/matching-cat-tray');
    assert.match(matchingCategoryTray[0], /iPhone 16/);
    assert.match(matchingCategoryTray[0], /Galaxy S25/);

    // Explicit ?empty=1 / ?empty=true suppresses saved tray fallback.
    for (const emptySearch of ['?empty=1', '?empty=true']) {
      const emptyCompare = getAssistantQuickPrompts(
        extractAssistantPageContext({
          pathname: '/en/compare',
          search: emptySearch,
          traySlugs: ['iphone-16', 'galaxy-s25'],
          trayCategory: 'smartphones',
          locale: 'en',
        })
      );
      assert.deepEqual(emptyCompare, genericEnCompare);
      assert.doesNotMatch(emptyCompare.join(' '), /iPhone 16|Galaxy S25/);
    }
  });

  it('detects non-retail cues on compare from ids/slugs/traySlugs when ?cat= is absent', () => {
    const enIdsNonRetail = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/compare',
        search: '?ids=nha-khoa-kim,nha-khoa-paris',
        locale: 'en',
      })
    );
    assertNonRetailPrompts(enIdsNonRetail, 'en', 'en/compare/ids-non-retail');
    assert.match(enIdsNonRetail[0], /Nha Khoa Kim/);
    assert.match(enIdsNonRetail[0], /Nha Khoa Paris/);

    const viTrayNonRetail = getAssistantQuickPrompts({
      pageType: 'compare',
      locale: 'vi',
      pathname: '/compare',
      traySlugs: ['vietcombank-12m', 'bidv-12m'],
    });
    assertNonRetailPrompts(viTrayNonRetail, 'vi', 'vi/compare/tray-non-retail');
    assert.match(viTrayNonRetail[0], /Vietcombank 12m/);
    assert.match(viTrayNonRetail[0], /Bidv 12m/);

    // Explicit retail ?cat= takes precedence over slug cues.
    const retailCatWins = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/compare',
        search: '?cat=smartphones&ids=nha-khoa-kim,nha-khoa-paris',
        locale: 'en',
      })
    );
    assertPromptHygiene(retailCatWins, 'en/compare/retail-cat-wins');
    assert.match(retailCatWins[0], /better value/i);

    // Home tray with non-retail trayCategory uses trust/quality tone even when
    // slugs contain no listed non-retail cue words.
    const homeNonRetailTrayCatEn = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en',
        traySlugs: ['pho-thin', 'com-tam-ba-ghien'],
        trayCategory: 'restaurants',
        locale: 'en',
      })
    );
    assertNonRetailPrompts(
      homeNonRetailTrayCatEn,
      'en',
      'en/home/non-retail-tray-category'
    );
    assert.match(homeNonRetailTrayCatEn[2], /Pho Thin/);
    assert.match(homeNonRetailTrayCatEn[2], /Com Tam Ba Ghien/);
    assert.match(homeNonRetailTrayCatEn[2], /quality and trust/i);

    const homeNonRetailTrayCatVi = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi',
        traySlugs: ['pho-thin', 'com-tam-ba-ghien'],
        trayCategory: 'restaurants',
        locale: 'vi',
      })
    );
    assertNonRetailPrompts(
      homeNonRetailTrayCatVi,
      'vi',
      'vi/home/non-retail-tray-category'
    );
    assert.match(homeNonRetailTrayCatVi[2], /uy tín và chất lượng/i);

    // Compare tray without category also respects non-retail trayCategory.
    const compareNonRetailTrayCat = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/compare',
        traySlugs: ['pho-thin', 'com-tam-ba-ghien'],
        trayCategory: 'restaurants',
        locale: 'en',
      })
    );
    assertNonRetailPrompts(
      compareNonRetailTrayCat,
      'en',
      'en/compare/non-retail-tray-category'
    );

    // Equality check tracks trayCategory and API request copy strips it.
    const ctxPhone = extractAssistantPageContext({
      pathname: '/en/compare',
      traySlugs: ['a', 'b'],
      trayCategory: 'smartphones',
      locale: 'en',
    });
    const ctxLaptop = extractAssistantPageContext({
      pathname: '/en/compare',
      traySlugs: ['a', 'b'],
      trayCategory: 'laptops',
      locale: 'en',
    });
    assert.equal(areAssistantContextsEqual(ctxPhone, ctxLaptop), false);
    const reqCtx = toAssistantRequestPageContext(ctxPhone);
    assert.equal(Object.hasOwn(reqCtx, 'trayCategory'), false);
    assert.deepEqual(reqCtx.traySlugs, ['a', 'b']);
  });

  it('caps ids and slugs at comma boundaries in toAssistantRequestPageContext', () => {
    assert.equal(MAX_ASSISTANT_API_FILTER_VALUE_LEN, 120);
    const items = [
      'apple-iphone-16-pro-max-256gb',
      'samsung-galaxy-s25-ultra-512gb',
      'xiaomi-15-ultra-photography-kit-512gb',
      'google-pixel-9-pro-xl-256gb-obsidian',
    ];
    const joined = items.join(',');
    assert.ok(joined.length > 120);

    const ctx: AssistantPageContext = {
      pageType: 'compare',
      locale: 'en',
      pathname: '/compare',
      filters: { ids: joined, slugs: joined },
    };
    const reqCtx = toAssistantRequestPageContext(ctx);
    for (const key of ['ids', 'slugs'] as const) {
      const value = reqCtx.filters?.[key] ?? '';
      assert.ok(value.length > 0 && value.length <= 120);
      for (const token of value.split(',')) {
        assert.ok(items.includes(token), `mid-slug truncation in ${key}: ${token}`);
      }
    }

    // 4 long slugs totaling > 200 chars must still count as 4 locally on /compare.
    const fourLong = [
      `product-alpha-${'a'.repeat(55)}`,
      `product-beta-${'b'.repeat(55)}`,
      `product-gamma-${'c'.repeat(55)}`,
      `product-delta-${'d'.repeat(55)}`,
    ].join(',');
    assert.ok(fourLong.length > 200);
    const fourLongPrompts = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/compare',
        search: `?ids=${fourLong}`,
        locale: 'en',
      })
    );
    assertPromptHygiene(fourLongPrompts, 'en/compare/4-long-ids');
    assert.match(fourLongPrompts[0], /\bthese 4 options\b/);
  });
});
