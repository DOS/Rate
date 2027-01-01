import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  MAX_ASSISTANT_API_FILTER_VALUE_LEN,
  areAssistantContextsEqual,
  extractAssistantPageContext,
  getAssistantQuickPrompts,
  subscribeAssistantLocationChange,
  toAssistantRequestPageContext,
  type AssistantPageContext,
} from '../assistant-context';

const EM_OR_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\/\s?10(?![\d])/;
const RATE_DOMAIN_RE = /\brate\.vn\b/i;
const RETAIL_EN_RE =
  /\bbuy\b.*\bwait\b|\bwait for\b|\bbelow median\b|\breal deals?\b|\bprice drop\b|\bcombo\b|\bshipping\b|\bbetter value\b/i;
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

describe('Wave 273: Filter-aware contextual quick prompts for Ask Rate AI', () => {
  it('preserves exact baseline prompts when ctx.filters is omitted or empty', () => {
    const pages = [
      { pageType: 'category', pathname: '/smartphones', category: 'smartphones' },
      { pageType: 'deals', pathname: '/deals', category: 'laptops' },
      { pageType: 'leaderboard', pathname: '/leaderboard/earbuds', category: 'earbuds' },
      { pageType: 'watchlist', pathname: '/watchlist' },
      { pageType: 'inspect', pathname: '/inspect' },
    ] as const;

    for (const locale of ['en', 'vi'] as const) {
      for (const page of pages) {
        const withoutFilters = getAssistantQuickPrompts({ ...page, locale });
        const withEmptyFilters = getAssistantQuickPrompts({
          ...page,
          locale,
          filters: {},
        });
        assertPromptHygiene(withoutFilters, `${locale}/${page.pageType}/omitted`);
        assert.deepEqual(withEmptyFilters, withoutFilters);
      }
    }
  });

  it('incorporates brand and VND budget bounds on retail category, deals, and leaderboard routes', () => {
    const enCategory = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/smartphones',
        search: '?brand=apple&maxprice=15000000',
        locale: 'en',
      })
    );
    assertPromptHygiene(enCategory, 'en/category/brand+max');
    assert.match(enCategory[0], /Apple/);
    assert.match(enCategory[0], /smartphones/i);
    assert.match(enCategory[0], /under 15M VND/);

    const viCategoryRange = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi/smartphones',
        search: '?brand=samsung&minprice=10000000&maxprice=15000000',
        locale: 'vi',
      })
    );
    assertPromptHygiene(viCategoryRange, 'vi/category/brand+range');
    assert.match(viCategoryRange[0], /Samsung/);
    assert.match(viCategoryRange[0], /từ 10 đến 15 triệu/);

    const enMinOnly = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/laptops',
        search: '?minprice=20000000',
        locale: 'en',
      })
    );
    assertPromptHygiene(enMinOnly, 'en/category/minOnly');
    assert.match(enMinOnly[0], /from 20M VND/);

    const enThousands = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/earbuds',
        search: '?minprice=500000&maxprice=2000000',
        locale: 'en',
      })
    );
    assertPromptHygiene(enThousands, 'en/category/mixedKandM');
    assert.match(enThousands[0], /from 500K to 2M VND/);

    const viThousands = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi/earbuds',
        search: '?maxprice=500000',
        locale: 'vi',
      })
    );
    assertPromptHygiene(viThousands, 'vi/category/maxK');
    assert.match(viThousands[0], /dưới 500 nghìn/);

    const enDeals = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/deals',
        search: '?cat=laptops&brand=lg&budget=25000000&verdict=buy_now&sort=price_asc',
        locale: 'en',
      })
    );
    assertPromptHygiene(enDeals, 'en/deals/filters');
    assert.match(enDeals[0], /LG/);
    assert.match(enDeals[0], /under 25M VND/);
    assert.match(enDeals[0], /buy-now/);
    assert.match(enDeals[1], /lowest price/);
    assert.ok(enDeals.some((p) => /combo/i.test(p)));

    const viDeals = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi/deals',
        search: '?cat=smartphones&budget=12500000&verdict=wait_for_drop',
        locale: 'vi',
      })
    );
    assertPromptHygiene(viDeals, 'vi/deals/filters');
    assert.match(viDeals[0], /dưới 12\.5 triệu/);
    assert.match(viDeals[0], /chờ giảm giá/);
    assert.ok(viDeals.some((p) => /combo/i.test(p)));

    // Default /deals 65M budget ceiling is omitted cleanly.
    const defaultDealsBudget = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/deals',
        search: '?cat=laptops&budget=65000000',
        locale: 'en',
      })
    );
    assert.deepEqual(
      defaultDealsBudget,
      getAssistantQuickPrompts({
        pageType: 'deals',
        locale: 'en',
        pathname: '/deals',
        category: 'laptops',
      })
    );

    // /deals persona param maps into preset wording (including endurance).
    const dealsPersona = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/deals',
        search: '?cat=smartphones&persona=endurance',
        locale: 'en',
      })
    );
    assertPromptHygiene(dealsPersona, 'en/deals/persona-endurance');
    assert.match(dealsPersona[0], /endurance & battery/);

    const enLeaderboard = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/leaderboard/laptops',
        search: '?brand=asus&preset=gaming&sort=rating_desc',
        locale: 'en',
      })
    );
    assertPromptHygiene(enLeaderboard, 'en/leaderboard/filters');
    assert.match(enLeaderboard[0], /Asus/);
    assert.match(enLeaderboard[0], /gaming/);
    assert.match(enLeaderboard[0], /highest 5-star rating/);

    // Avoid duplicate "Mẫu mẫu" in Vietnamese leaderboard/category without catLabel.
    const viLeaderboardNoCat = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi/leaderboard',
        search: '?brand=apple',
        locale: 'vi',
      })
    );
    assertPromptHygiene(viLeaderboardNoCat, 'vi/leaderboard/no-cat-brand');
    assert.doesNotMatch(viLeaderboardNoCat.join(' '), /mẫu\s+mẫu/i);
  });

  it('handles compact VND formats and ignores invalid or inverted budget bounds', () => {
    const compactEn = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/smartphones',
        search: '?minprice=10m&maxprice=15.5m',
        locale: 'en',
      })
    );
    assert.match(compactEn[0], /from 10M to 15\.5M VND/);

    const compactVi = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi/smartphones',
        search: '?maxprice=15tr',
        locale: 'vi',
      })
    );
    assert.match(compactVi[0], /dưới 15 triệu/);

    const baseEn = getAssistantQuickPrompts({
      pageType: 'category',
      locale: 'en',
      pathname: '/smartphones',
      category: 'smartphones',
    });

    for (const badSearch of [
      '?maxprice=not-a-number',
      '?maxprice=-5000000',
      '?maxprice=0',
      '?maxprice=15',
      '?minprice=20000000&maxprice=10000000',
      '?maxprice=99999999999999999',
      '?maxprice=Infinity',
    ]) {
      const result = getAssistantQuickPrompts(
        extractAssistantPageContext({
          pathname: '/en/smartphones',
          search: badSearch,
          locale: 'en',
        })
      );
      assert.deepEqual(result, baseEn, `expected fallback for ${badSearch}`);
    }
  });

  it('uses province, district, brand, and q safely on non-retail routes with zero retail wording', () => {
    const enPlaces = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/dental-clinics',
        search: '?district=district-1&province=ho-chi-minh&verdict=buy_now&sort=price_asc',
        locale: 'en',
      })
    );
    assertPromptHygiene(enPlaces, 'en/non-retail/dental-clinics');
    assert.match(enPlaces[0], /District 1, Ho Chi Minh/);
    assert.match(enPlaces[0], /5-star/);
    assert.doesNotMatch(enPlaces.join(' '), RETAIL_EN_RE);
    assert.doesNotMatch(enPlaces.join(' '), /buy-now|lowest price/i);

    const viPlaces = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi/restaurants',
        search: '?province=da-nang&sort=most_reviewed&verdict=real_deal',
        locale: 'vi',
      })
    );
    assertPromptHygiene(viPlaces, 'vi/non-retail/restaurants');
    assert.match(viPlaces[0], /Đà Nẵng/);
    assert.match(viPlaces[2], /nhiều đánh giá nhất/);
    assert.doesNotMatch(viPlaces.join(' '), RETAIL_VI_RE);
    assert.doesNotMatch(viPlaces.join(' '), /deal thật|nên mua/i);

    const enDealsNonRetail = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/deals',
        search: '?cat=hotels&province=ha-noi&q=boutique&budget=5000000',
        locale: 'en',
      })
    );
    assertPromptHygiene(enDealsNonRetail, 'en/non-retail/deals');
    assert.match(enDealsNonRetail[0], /under 5M VND/);
    assert.match(enDealsNonRetail[0], /Hanoi/);
    assert.doesNotMatch(enDealsNonRetail.join(' '), RETAIL_EN_RE);

    const viLeaderboardNonRetail = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi/leaderboard/dental-clinics',
        search: '?province=ho-chi-minh&sort=rating_desc',
        locale: 'vi',
      })
    );
    assertPromptHygiene(viLeaderboardNonRetail, 'vi/non-retail/leaderboard');
    assert.match(viLeaderboardNonRetail[0], /Hồ Chí Minh|TP\.?\s?HCM/i);
    assert.match(viLeaderboardNonRetail[0], /điểm 5 sao cao nhất/);
    assert.doesNotMatch(viLeaderboardNonRetail.join(' '), RETAIL_VI_RE);
  });

  it('supports filter-aware watchlist and inspect prompts in en and vi', () => {
    const enWatchlist = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/watchlist',
        search: '?cat=smartphones&maxprice=18000000',
        locale: 'en',
      })
    );
    assertPromptHygiene(enWatchlist, 'en/watchlist/cat+max');
    assert.match(enWatchlist[0], /smartphones/i);
    assert.match(enWatchlist[0], /under 18M VND/);
    assert.match(enWatchlist[0], /buy-now.*wait/i);
    assert.doesNotMatch(enWatchlist.join(' '), /\bwatched items\b|\bmy list\b/i);

    const viWatchlistQ = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi/watchlist',
        search: '?q=iPhone+16&cat=smartphones',
        locale: 'vi',
      })
    );
    assertPromptHygiene(viWatchlistQ, 'vi/watchlist/q+cat');
    assert.match(viWatchlistQ[0], /iPhone 16/);
    assert.match(viWatchlistQ[0], /mua ngay hay chờ giảm/i);
    assert.doesNotMatch(
      viWatchlistQ.join(' '),
      /trong danh sách theo dõi|danh sách của tôi/i
    );

    // Directly constructed watchlist with filters.cat (without ctx.category) also resolves non-retail safely.
    const directNonRetailWatchlist = getAssistantQuickPrompts({
      pageType: 'watchlist',
      locale: 'en',
      pathname: '/watchlist',
      filters: { cat: 'dental-clinics', province: 'da-nang' },
    });
    assertPromptHygiene(directNonRetailWatchlist, 'en/watchlist/direct-non-retail');
    assert.match(directNonRetailWatchlist[0], /dental clinics/i);
    assert.match(directNonRetailWatchlist[0], /Da Nang/);
    assert.doesNotMatch(directNonRetailWatchlist.join(' '), RETAIL_EN_RE);

    const enInspect = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/inspect',
        search: '?q=Sony+WH-1000XM5',
        locale: 'en',
      })
    );
    assertPromptHygiene(enInspect, 'en/inspect/q');
    assert.match(enInspect[0], /Sony WH-1000XM5/);
    assert.match(enInspect[2], /Rate/);

    const viInspect = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi/inspect',
        search: '?q=AirPods+Pro',
        locale: 'vi',
      })
    );
    assertPromptHygiene(viInspect, 'vi/inspect/q');
    assert.match(viInspect[0], /AirPods Pro/);
    assert.match(viInspect[2], /Rate/);
  });

  it('ignores prototype-pollution keys and hostile getters in ctx.filters', () => {
    const proto = { brand: 'EvilProto', maxprice: '9000000' };
    const inheritedFilters = Object.create(proto) as Record<string, string>;

    const baseEn = getAssistantQuickPrompts({
      pageType: 'category',
      locale: 'en',
      pathname: '/smartphones',
      category: 'smartphones',
    });

    const fromInherited = getAssistantQuickPrompts({
      pageType: 'category',
      locale: 'en',
      pathname: '/smartphones',
      category: 'smartphones',
      filters: inheritedFilters,
    });
    assert.deepEqual(fromInherited, baseEn);

    const unsafeOwn = JSON.parse(
      '{"__proto__":"pwn","constructor":"bad","prototype":"evil","brand":"__proto__"}'
    ) as Record<string, string>;
    const fromUnsafeOwn = getAssistantQuickPrompts({
      pageType: 'category',
      locale: 'en',
      pathname: '/smartphones',
      category: 'smartphones',
      filters: unsafeOwn,
    });
    assert.deepEqual(fromUnsafeOwn, baseEn);

    const hostileFilters: Record<string, string> = {};
    Object.defineProperty(hostileFilters, 'brand', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    const ctx: AssistantPageContext = {
      pageType: 'category',
      locale: 'en',
      pathname: '/smartphones',
      category: 'smartphones',
      filters: hostileFilters,
    };
    assert.deepEqual(getAssistantQuickPrompts(ctx), baseEn);
  });

  it('strips /10, em/en-dashes, control chars, and bounds prompts to 140 chars', () => {
    const dirtyQ = `Ultra\u2014Pro 9.5/10\u2013Max\u0000\uD800 ${'X'.repeat(80)}`;
    const prompts = getAssistantQuickPrompts({
      pageType: 'inspect',
      locale: 'en',
      pathname: '/inspect',
      filters: { q: dirtyQ },
    });
    assertPromptHygiene(prompts, 'en/inspect/dirty');
    assert.ok(prompts[0].includes('Ultra-Pro'));
    assert.ok(prompts[0].length <= 140);

    const longCatPrompts = getAssistantQuickPrompts({
      pageType: 'deals',
      locale: 'vi',
      pathname: '/deals',
      category: 'real-estate-developers',
      filters: {
        brand: `Brand\u2014${'A'.repeat(60)} 8/10`,
        province: `Province\u2013${'B'.repeat(60)}`,
        district: `District ${'C'.repeat(60)}`,
        q: `Search ${'D'.repeat(60)} 10/10`,
        maxprice: '50000000000',
      },
    });
    assertPromptHygiene(longCatPrompts, 'vi/deals/long-non-retail');
    assert.doesNotMatch(longCatPrompts.join(' '), RETAIL_VI_RE);

    const longRetailPrompts = getAssistantQuickPrompts({
      pageType: 'deals',
      locale: 'en',
      pathname: '/deals',
      category: 'air-conditioners',
      filters: {
        brand: `SuperBrand\u2014${'Z'.repeat(60)} 9/10`,
        minprice: '10000000',
        maxprice: '25000000',
        province: `Ho Chi Minh ${'H'.repeat(40)}`,
        q: `Inverter\u2013Quiet ${'Q'.repeat(40)} 10/10`,
        verdict: 'avoid_inflated',
        sort: 'spread_desc',
      },
    });
    assertPromptHygiene(longRetailPrompts, 'en/deals/long-retail');
  });

  it('reads comma-joined brands= before legacy brand= and deduplicates safely', () => {
    const single = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/smartphones',
        search: '?brands=Apple',
        locale: 'en',
      })
    );
    assertPromptHygiene(single, 'en/category/brands-single');
    assert.match(single[0], /Apple smartphones/i);

    const multi = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi/smartphones',
        search: '?brands=apple,samsung,apple&brand=LegacyBrand',
        locale: 'vi',
      })
    );
    assertPromptHygiene(multi, 'vi/category/brands-multi');
    assert.match(multi[0], /Apple, Samsung/);
    assert.doesNotMatch(multi[0], /LegacyBrand/);

    const fallbackUnsafe = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/smartphones',
        search: '?brands=__proto__,Samsung',
        locale: 'en',
      })
    );
    assertPromptHygiene(fallbackUnsafe, 'en/category/brands-unsafe');
    assert.match(fallbackUnsafe[0], /Samsung smartphones/i);
    assert.doesNotMatch(fallbackUnsafe[0], /__proto__/);
  });

  it('never truncates URLs or leaks domains like rate.vn in /inspect or category q filters', () => {
    const baseEnInspect = getAssistantQuickPrompts({
      pageType: 'inspect',
      locale: 'en',
      pathname: '/inspect',
    });
    const baseViInspect = getAssistantQuickPrompts({
      pageType: 'inspect',
      locale: 'vi',
      pathname: '/inspect',
    });

    for (const url of [
      'https://shopee.vn/product/88201679/27110898667',
      'https://rate.vn/smartphones/iphone-16',
      'shopee.vn/product/123',
      'www.lazada.vn/products/test',
    ]) {
      assert.deepEqual(
        getAssistantQuickPrompts(
          extractAssistantPageContext({
            pathname: '/en/inspect',
            search: `?q=${encodeURIComponent(url)}`,
            locale: 'en',
          })
        ),
        baseEnInspect,
        `expected base inspect prompts for ${url}`
      );
      assert.deepEqual(
        getAssistantQuickPrompts(
          extractAssistantPageContext({
            pathname: '/vi/inspect',
            search: `?q=${encodeURIComponent(url)}`,
            locale: 'vi',
          })
        ),
        baseViInspect,
        `expected base vi inspect prompts for ${url}`
      );
    }

    const catWithRateDomain = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/smartphones',
        search: '?q=https%3A%2F%2Frate.vn%2Fsmartphones',
        locale: 'en',
      })
    );
    assertPromptHygiene(catWithRateDomain, 'en/category/rate-domain-q');

    // Non-domain dots in product names stay intact.
    const dotVersion = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/inspect',
        search: '?q=Model+v2.0',
        locale: 'en',
      })
    );
    assertPromptHygiene(dotVersion, 'en/inspect/dot-version');
    assert.match(dotVersion[0], /Model v2\.0/);
  });

  it('supports merchants_desc (retail only) and newest (retail and non-retail) sorts', () => {
    const retailMerchants = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/smartphones',
        search: '?sort=merchants_desc',
        locale: 'en',
      })
    );
    assertPromptHygiene(retailMerchants, 'en/category/merchants_desc');
    assert.match(retailMerchants[0], /most stores/);

    const nonRetailMerchants = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/dental-clinics',
        search: '?sort=merchants_desc',
        locale: 'en',
      })
    );
    assertPromptHygiene(nonRetailMerchants, 'en/non-retail/merchants_desc');
    assert.doesNotMatch(nonRetailMerchants.join(' '), /stores/i);

    const viNewestRetail = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi/smartphones',
        search: '?sort=newest',
        locale: 'vi',
      })
    );
    assertPromptHygiene(viNewestRetail, 'vi/category/newest');
    assert.match(viNewestRetail[0], /mới nhất/);

    const enNewestNonRetail = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/restaurants',
        search: '?sort=newest',
        locale: 'en',
      })
    );
    assertPromptHygiene(enNewestNonRetail, 'en/non-retail/newest');
    assert.match(enNewestNonRetail[2], /newest/);
  });

  it('restricts location filters to place categories and requires province before district', () => {
    // Retail category ignores province/district.
    const retailLoc = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/smartphones',
        search: '?province=da-nang&district=hai-chau',
        locale: 'en',
      })
    );
    assertPromptHygiene(retailLoc, 'en/retail/location-ignored');
    assert.doesNotMatch(retailLoc.join(' '), /Da Nang|Hai Chau/i);

    // Place category with district alone (no province) ignores district.
    const districtOnly = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/dental-clinics',
        search: '?district=district-1',
        locale: 'en',
      })
    );
    assertPromptHygiene(districtOnly, 'en/place/district-only');
    assert.doesNotMatch(districtOnly.join(' '), /District 1/i);

    // Place category with province + district includes localized names.
    const placeBothEn = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/dental-clinics',
        search: '?province=ho-chi-minh&district=quan-1',
        locale: 'en',
      })
    );
    assertPromptHygiene(placeBothEn, 'en/place/province-and-district');
    assert.match(placeBothEn[0], /District 1, Ho Chi Minh/i);

    const placeBothVi = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi/dental-clinics',
        search: '?province=ho-chi-minh&district=quan-1',
        locale: 'vi',
      })
    );
    assertPromptHygiene(placeBothVi, 'vi/place/province-and-district');
    assert.match(placeBothVi[0], /Quận 1, .*Hồ Chí Minh|Quận 1, TP\.?\s?HCM/i);
  });

  it('shows +N remainder when more than 2 brands are selected, including lists over 80 chars', () => {
    const threeBrands = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/smartphones',
        search: '?brands=apple,samsung,xiaomi',
        locale: 'en',
      })
    );
    assertPromptHygiene(threeBrands, 'en/category/3-brands');
    assert.match(threeBrands[0], /Apple, Samsung \+1/);

    const fourBrandsVi = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi/laptops',
        search: '?brands=apple,asus,lenovo,dell',
        locale: 'vi',
      })
    );
    assertPromptHygiene(fourBrandsVi, 'vi/category/4-brands');
    assert.match(fourBrandsVi[0], /Apple, Asus \+2/);

    const longBrands = [
      'Apple',
      'Samsung',
      'Xiaomi',
      'OnePlus',
      'Google Pixel',
      'Motorola',
      'Nothing',
      'Realme',
      'Honor',
      'Huawei',
      'Sony Xperia',
    ].join(',');
    assert.ok(longBrands.length > 80);
    const over80 = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/smartphones',
        search: `?brands=${encodeURIComponent(longBrands)}`,
        locale: 'en',
      })
    );
    assertPromptHygiene(over80, 'en/category/long-brands');
    assert.match(over80[0], /Apple, Samsung \+9/);
  });

  it('supports expanded use-case presets, aliases, segment=, and saleMode=', () => {
    const presets: readonly [string, RegExp][] = [
      ['value', /best value/i],
      ['value_hunter', /best value/i],
      ['commute_anc', /commute & ANC/i],
      ['anc', /commute & ANC/i],
      ['calls_work', /calls & work/i],
      ['audiophile', /audiophile sound/i],
      ['fitness', /fitness/i],
      ['office', /office work/i],
      ['smart_daily', /daily wear/i],
    ];
    for (const [preset, expected] of presets) {
      const prompts = getAssistantQuickPrompts(
        extractAssistantPageContext({
          pathname: '/en/leaderboard/earbuds',
          search: `?preset=${preset}`,
          locale: 'en',
        })
      );
      assertPromptHygiene(prompts, `en/leaderboard/preset=${preset}`);
      assert.match(prompts[0], expected, `preset=${preset}: ${prompts[0]}`);
    }

    for (const [seg, expected] of [
      ['budget', /under 15M VND/],
      ['mid', /from 15M to 25M VND/],
      ['flagship', /over 25M VND/],
      ['15to25m', /from 15M to 25M VND/],
    ] as const) {
      const prompts = getAssistantQuickPrompts(
        extractAssistantPageContext({
          pathname: '/en/leaderboard/smartphones',
          search: `?segment=${seg}`,
          locale: 'en',
        })
      );
      assertPromptHygiene(prompts, `en/leaderboard/segment=${seg}`);
      assert.match(prompts[0], expected);
    }

    for (const [seg, expected] of [
      ['budget', /dưới 15 triệu/],
      ['mid', /từ 15 đến 25 triệu/],
      ['flagship', /trên 25 triệu/],
      ['under15m', /dưới 15 triệu/],
    ] as const) {
      const prompts = getAssistantQuickPrompts(
        extractAssistantPageContext({
          pathname: '/vi/leaderboard/smartphones',
          search: `?segment=${seg}`,
          locale: 'vi',
        })
      );
      assertPromptHygiene(prompts, `vi/leaderboard/segment=${seg}`);
      assert.match(prompts[0], expected);
    }

    assert.deepEqual(
      getAssistantQuickPrompts(
        extractAssistantPageContext({
          pathname: '/en/leaderboard/smartphones',
          search: '?segment=all',
          locale: 'en',
        })
      ),
      getAssistantQuickPrompts({
        pageType: 'leaderboard',
        locale: 'en',
        pathname: '/leaderboard/smartphones',
        category: 'smartphones',
      })
    );

    const saleModeEn = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/deals',
        search: '?cat=laptops&saleMode=genuine_sale_drops',
        locale: 'en',
      })
    );
    assertPromptHygiene(saleModeEn, 'en/deals/saleMode-genuine');
    assert.match(saleModeEn[0], /genuine drops/);

    const saleModeVi = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi/deals',
        search: '?cat=smartphones&saleMode=inflated_presale_warnings',
        locale: 'vi',
      })
    );
    assertPromptHygiene(saleModeVi, 'vi/deals/saleMode-inflated');
    assert.match(saleModeVi[0], /cảnh báo kê giá ảo/);
  });

  it('compares assistant contexts structurally and ignores redundant updates', () => {
    const a = extractAssistantPageContext({
      pathname: '/en/smartphones',
      search: '?brands=Apple&maxprice=15000000',
      locale: 'en',
    });
    const b = extractAssistantPageContext({
      pathname: '/en/smartphones',
      search: '?brands=Apple&maxprice=15000000',
      locale: 'en',
    });
    const c = extractAssistantPageContext({
      pathname: '/en/smartphones',
      search: '?brands=Samsung&maxprice=15000000',
      locale: 'en',
    });
    assert.equal(areAssistantContextsEqual(a, b), true);
    assert.equal(areAssistantContextsEqual(a, c), false);
  });

  it('subscribes to pushState, replaceState, popstate, restores history on last unsubscribe, and tolerates frozen history', async () => {
    const origWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    try {
      const listeners = new Map<string, Set<() => void>>();
      const nativePush = function pushState(
        _data: unknown,
        _unused: string,
        _url?: string | URL | null
      ) {
        return undefined;
      };
      const nativeReplace = function replaceState(
        _data: unknown,
        _unused: string,
        _url?: string | URL | null
      ) {
        return undefined;
      };
      const mockHistory = {
        pushState: nativePush,
        replaceState: nativeReplace,
      };
      const mockWindow = {
        history: mockHistory,
        addEventListener: (event: string, fn: () => void) => {
          const set = listeners.get(event) ?? new Set();
          set.add(fn);
          listeners.set(event, set);
        },
        removeEventListener: (event: string, fn: () => void) => {
          listeners.get(event)?.delete(fn);
        },
      };
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: mockWindow,
      });

      let countA = 0;
      let countB = 0;
      const unsubA = subscribeAssistantLocationChange(() => {
        countA += 1;
        throw new Error('listener boom');
      });
      const unsubB = subscribeAssistantLocationChange(() => {
        countB += 1;
      });

      assert.notEqual(mockHistory.pushState, nativePush);
      assert.notEqual(mockHistory.replaceState, nativeReplace);

      // pushState notifies asynchronously and tolerates a throwing listener.
      mockHistory.pushState({}, '', '/smartphones?brands=Apple');
      assert.equal(countB, 0);
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(countA, 1);
      assert.equal(countB, 1);

      // replaceState notifies.
      mockHistory.replaceState({}, '', '/smartphones?brands=Samsung');
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(countA, 2);
      assert.equal(countB, 2);

      // popstate notifies.
      for (const fn of listeners.get('popstate') ?? []) fn();
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(countB, 3);

      // First unsubscribe keeps hooks alive for second subscriber.
      unsubA();
      unsubA(); // idempotent double unsubscribe
      assert.notEqual(mockHistory.pushState, nativePush);

      // Last unsubscribe restores original history methods cleanly.
      unsubB();
      assert.equal(mockHistory.pushState, nativePush);
      assert.equal(mockHistory.replaceState, nativeReplace);
      assert.equal(listeners.get('popstate')?.size ?? 0, 0);

      // Frozen/read-only history fails gracefully without throwing.
      const frozenHistory = Object.freeze({
        pushState: nativePush,
        replaceState: nativeReplace,
      });
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: {
          history: frozenHistory,
          addEventListener: mockWindow.addEventListener,
          removeEventListener: mockWindow.removeEventListener,
        },
      });
      let frozenCalls = 0;
      const unsubFrozen = subscribeAssistantLocationChange(() => {
        frozenCalls += 1;
      });
      for (const fn of listeners.get('popstate') ?? []) fn();
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(frozenCalls, 1);
      unsubFrozen();
    } finally {
      if (origWindow) {
        Object.defineProperty(globalThis, 'window', origWindow);
      } else {
        Reflect.deleteProperty(globalThis, 'window');
      }
    }
  });

  it('caps API pageContext filter values at 120 chars while keeping local +N brand counts intact', () => {
    assert.equal(MAX_ASSISTANT_API_FILTER_VALUE_LEN, 120);

    // Fast path: returns exact same reference when all filter values are <= 120 chars.
    const smallCtx = extractAssistantPageContext({
      pathname: '/en/smartphones',
      search: '?brands=Apple,Samsung&maxprice=15000000',
      locale: 'en',
    });
    assert.equal(toAssistantRequestPageContext(smallCtx), smallCtx);

    // 20+ brands (> 120 chars): local prompts retain full +N count; API copy trims at comma boundary.
    const twentyTwoBrands = [
      'Apple',
      'Samsung',
      'Xiaomi',
      'OnePlus',
      'Google Pixel',
      'Motorola',
      'Nothing',
      'Realme',
      'Honor',
      'Huawei',
      'Sony Xperia',
      'Oppo',
      'Vivo',
      'Asus ROG',
      'Lenovo',
      'Nokia',
      'Meizu',
      'Nubia',
      'Sharp',
      'BlackBerry',
      'Tecno',
      'Infinix',
    ];
    const joined = twentyTwoBrands.join(',');
    assert.ok(joined.length > 120);

    const rawCtx = extractAssistantPageContext({
      pathname: '/en/smartphones',
      search: `?brands=${encodeURIComponent(joined)}&maxprice=25000000`,
      locale: 'en',
    });
    const rawBrandsLen = rawCtx.filters?.brands?.length ?? 0;
    assert.ok(rawBrandsLen > 120, `expected >120 chars, got ${rawBrandsLen}`);
    assert.match(getAssistantQuickPrompts(rawCtx)[0], /Apple, Samsung \+20\b/);

    const reqCtx = toAssistantRequestPageContext(rawCtx);
    const reqBrands = reqCtx.filters?.brands ?? '';
    assert.ok(reqBrands.length > 0 && reqBrands.length <= 120);
    // Every kept item must be a complete brand name (no mid-brand truncation).
    for (const kept of reqBrands.split(',')) {
      assert.ok(
        twentyTwoBrands.includes(kept),
        `unexpected truncated brand token: ${kept}`
      );
    }
    assert.equal(reqCtx.filters?.maxprice, '25000000');

    // Single >120-char brand falls back to UTF-16 safe slice <= 120 chars.
    const giantBrand = 'A'.repeat(160);
    const singleLongCtx: AssistantPageContext = {
      pageType: 'category',
      locale: 'en',
      pathname: '/smartphones',
      category: 'smartphones',
      filters: {
        brands: giantBrand,
        q: `query ${'B'.repeat(140)}`,
      },
    };
    const cappedSingle = toAssistantRequestPageContext(singleLongCtx);
    assert.equal(cappedSingle.filters?.brands?.length, 120);
    assert.equal(cappedSingle.filters?.q?.length, 120);

    // Unsafe own keys are stripped, and empty filters key is omitted cleanly.
    const unsafeOnly = JSON.parse(
      '{"__proto__":"evil","constructor":"bad"}'
    ) as Record<string, string>;
    const strippedCtx = toAssistantRequestPageContext({
      pageType: 'category',
      locale: 'en',
      pathname: '/smartphones',
      filters: unsafeOnly,
    });
    assert.equal(Object.hasOwn(strippedCtx, 'filters'), false);
  });

  it('preserves the +N suffix when truncating long brand names', () => {
    const longFirstTwo = [
      'Google Pixel',
      'Sony Xperia',
      'Apple',
      'Samsung',
      'Xiaomi',
      'OnePlus',
      'Motorola',
      'Nothing',
      'Realme',
      'Honor',
      'Huawei',
      'Oppo',
    ].join(',');
    const prompts = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/smartphones',
        search: `?brands=${encodeURIComponent(longFirstTwo)}`,
        locale: 'en',
      })
    );
    assertPromptHygiene(prompts, 'en/category/long-brand-names-plus-10');
    assert.match(prompts[0], /Google Pixel, Sony.*\+10\b/);

    const veryLongFirstTwo = [
      'International Brand One',
      'Global Manufacturer Two',
      'Apple',
      'Samsung',
      'Xiaomi',
      'OnePlus',
      'Motorola',
      'Nothing',
      'Realme',
      'Honor',
      'Huawei',
      'Oppo',
    ].join(',');
    const veryLongPrompts = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/smartphones',
        search: `?brands=${encodeURIComponent(veryLongFirstTwo)}`,
        locale: 'en',
      })
    );
    assertPromptHygiene(
      veryLongPrompts,
      'en/category/very-long-brand-names-plus-10'
    );
    assert.match(veryLongPrompts[0], /\.\.\. \+10\b/);
    assert.doesNotMatch(veryLongPrompts[0], /,\.\.\./);
  });
});
