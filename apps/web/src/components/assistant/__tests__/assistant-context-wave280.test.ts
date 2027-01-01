import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  MAX_ASSISTANT_API_FILTER_VALUE_LEN,
  MAX_WATCHLIST_FILTER_ITEMS,
  extractAssistantPageContext,
  getAssistantQuickPrompts,
  toAssistantRequestPageContext,
} from '../assistant-context';
import { COMBO_CART_MAX_ITEMS } from '@/lib/combo-cart-optimizer';
import {
  AssistantPageContextSchema,
  sanitizePageContext,
} from '@/server/rate/assistant-dosclaw';

const EM_OR_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\/\s?10(?![\d])/;
const RATE_DOMAIN_RE = /\brate\.vn\b/i;
const RETAIL_EN_RE =
  /\bbuy\b.*\bwait\b|\bwait for\b|\bbelow median\b|\breal deals?\b|\bgenuine deals?\b|\bprice drop\b|\bcombo\b|\btarget prices?\b|\bfake markup\b|\bshipping\b|\bbetter value\b|\bbest value\b/i;
const RETAIL_VI_RE =
  /\bmua\b.*\bchờ\b|\bchờ giảm\b|\bdeal thật\b|\bgiá trung vị\b|\bđáng mua\b|\bđáng tiền\b|\bgiá mục tiêu\b|\bkê giá\b|\bcombo\b|\bgiỏ\b|\bsàn chính hãng\b/i;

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

describe('Wave 280: State-aware watchlist items and directory quick prompts', () => {
  it('keeps MAX_WATCHLIST_FILTER_ITEMS aligned with COMBO_CART_MAX_ITEMS', () => {
    assert.equal(MAX_WATCHLIST_FILTER_ITEMS, COMBO_CART_MAX_ITEMS);
  });

  it('tailors watchlist prompts for 1, 2 (with disambiguation), and 3+ items in EN and VI', () => {
    const enOne = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/watchlist',
        search: '?items=midea-kj300gvn',
        locale: 'en',
      })
    );
    assertPromptHygiene(enOne, 'en/watchlist/1');
    assert.match(enOne[0], /Midea Kj300gvn/);
    assert.match(enOne[1], /target price/i);
    assert.match(enOne[2], /combo cart/i);

    const viOne = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi/watchlist',
        search: '?items=midea-kj300gvn',
        locale: 'vi',
      })
    );
    assertPromptHygiene(viOne, 'vi/watchlist/1');
    assert.match(viOne[0], /Midea Kj300gvn/);
    assert.match(viOne[1], /giá mục tiêu/i);
    assert.match(viOne[2], /combo/i);

    // Duplicate single item collapses to 1-item formatting.
    const enDupOne = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/watchlist',
        search: '?items=midea-kj300gvn,MIDEA-KJ300GVN',
        locale: 'en',
      })
    );
    assert.deepEqual(enDupOne, enOne);

    // 2 distinct items format both labels.
    const enTwo = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/watchlist',
        search: '?items=midea-kj300gvn,electrolux-eum0930ad-vn',
        locale: 'en',
      })
    );
    assertPromptHygiene(enTwo, 'en/watchlist/2');
    assert.match(enTwo[0], /Midea Kj300gvn/);
    assert.match(enTwo[0], /Electrolux Eum0930ad Vn/);
    assert.match(enTwo[1], /target prices/i);

    const viTwo = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi/watchlist',
        search: '?items=midea-kj300gvn,electrolux-eum0930ad-vn',
        locale: 'vi',
      })
    );
    assertPromptHygiene(viTwo, 'vi/watchlist/2');
    assert.match(viTwo[0], /Midea Kj300gvn/);
    assert.match(viTwo[0], /Electrolux Eum0930ad Vn/);

    // Distinguishing suffixes preserved when 36-char truncation would collide.
    const disambiguated = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/watchlist',
        search:
          '?items=asus-rog-strix-scar-18-gaming-laptop-2025,asus-rog-strix-scar-18-gaming-laptop-2026',
        locale: 'en',
      })
    );
    assertPromptHygiene(disambiguated, 'en/watchlist/disambiguated');
    assert.ok(disambiguated[0].includes('2025'));
    assert.ok(disambiguated[0].includes('2026'));

    // Un-disambiguatable collision falls back cleanly to count 2.
    const colliding = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/watchlist',
        search: '?items=iphone-16,iphone_16',
        locale: 'en',
      })
    );
    assertPromptHygiene(colliding, 'en/watchlist/colliding');
    assert.match(colliding[0], /\b2 watched items\b/);

    // 3+ items report watched count (including > 4 distinct slugs).
    const enThree = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/watchlist',
        search: '?items=iphone-16,galaxy-s25,xiaomi-15',
        locale: 'en',
      })
    );
    assertPromptHygiene(enThree, 'en/watchlist/3');
    assert.match(enThree[0], /\b3 watched items\b/);

    const viFive = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi/watchlist',
        search: '?items=a,b,c,d,e',
        locale: 'vi',
      })
    );
    assertPromptHygiene(viFive, 'vi/watchlist/5');
    assert.match(viFive[0], /\b5 sản phẩm đang theo dõi\b/);

    // 6+ distinct items cap at COMBO_CART_MAX_ITEMS (5) in both EN and VI.
    const enSeven = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/watchlist',
        search: '?items=a,b,c,d,e,f,g',
        locale: 'en',
      })
    );
    assertPromptHygiene(enSeven, 'en/watchlist/7-capped');
    assert.match(enSeven[0], /\b5 watched items\b/);

    const viSix = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi/watchlist',
        search: '?items=a,A,b,c,d,e,f',
        locale: 'vi',
      })
    );
    assertPromptHygiene(viSix, 'vi/watchlist/6-dedup-capped');
    assert.match(viSix[0], /\b5 sản phẩm đang theo dõi\b/);
  });

  it('preserves base watchlist prompts for empty/unsafe items and suppresses retail copy for non-retail filters', () => {
    for (const locale of ['en', 'vi'] as const) {
      const base = getAssistantQuickPrompts({
        pageType: 'watchlist',
        locale,
        pathname: '/watchlist',
      });
      assertPromptHygiene(base, `${locale}/watchlist/base`);

      const emptyItems = getAssistantQuickPrompts(
        extractAssistantPageContext({
          pathname: `/${locale}/watchlist`,
          search: '?items=,,,',
          locale,
        })
      );
      assert.deepEqual(emptyItems, base);

      const unsafeItems = getAssistantQuickPrompts(
        extractAssistantPageContext({
          pathname: `/${locale}/watchlist`,
          search: '?items=https%3A%2F%2Frate.vn%2Fbad,__proto__,../secret',
          locale,
        })
      );
      assert.deepEqual(unsafeItems, base);

      // Non-retail category + items must emit strictly non-retail prompts.
      const nonRetailCat = getAssistantQuickPrompts(
        extractAssistantPageContext({
          pathname: `/${locale}/watchlist`,
          search: '?cat=dental-clinics&items=clinic-alpha,clinic-beta',
          locale,
        })
      );
      assertNonRetailPrompts(
        nonRetailCat,
        locale,
        `${locale}/watchlist/cat-non-retail`
      );

      // Non-retail slug cue without cat= also avoids retail wording.
      const nonRetailCue = getAssistantQuickPrompts(
        extractAssistantPageContext({
          pathname: `/${locale}/watchlist`,
          search: '?items=nha-khoa-kim,nha-khoa-paris',
          locale,
        })
      );
      assertNonRetailPrompts(
        nonRetailCue,
        locale,
        `${locale}/watchlist/cue-non-retail`
      );
      assert.match(nonRetailCue[0], /Nha Khoa Kim/);
      assert.match(nonRetailCue[0], /Nha Khoa Paris/);
    }
  });

  it('tailors merchant directory prompts for active filters while leaving empty/unsafe and single-entity intact', () => {
    for (const locale of ['en', 'vi'] as const) {
      const base = getAssistantQuickPrompts({
        pageType: 'merchant',
        locale,
        pathname: '/merchants',
      });
      assertPromptHygiene(base, `${locale}/merchant/base`);

      const unsafe = getAssistantQuickPrompts(
        extractAssistantPageContext({
          pathname: `/${locale}/merchants`,
          search:
            '?q=https%3A%2F%2Frate.vn%2Ffoo&cat=not-a-real-cat&sector=__proto__&type=rate.vn',
          locale,
        })
      );
      assert.deepEqual(unsafe, base);

      // Single-entity branch stays intact.
      const single = getAssistantQuickPrompts({
        pageType: 'merchant',
        locale,
        pathname: '/merchants/cellphones',
        slug: 'cellphones',
        title: 'CellphoneS',
        filters: { q: 'ignored' },
      });
      assertPromptHygiene(single, `${locale}/merchant/single`);
      assert.match(single[0], /CellphoneS/);
      assert.doesNotMatch(single[0], /ignored/);
    }

    const enDir = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/merchants',
        search: '?cat=laptops&brand=asus&province=ho-chi-minh&district=quan-1',
        locale: 'en',
      })
    );
    assertPromptHygiene(enDir, 'en/merchant/dir-full');
    assert.match(enDir[0], /Asus laptops/i);
    assert.match(enDir[0], /Ho Chi Minh/i);
    assert.match(enDir[0], /5-star/i);

    const viQuery = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi/merchants',
        search: '?q=CellphoneS&type=mall',
        locale: 'vi',
      })
    );
    assertPromptHygiene(viQuery, 'vi/merchant/dir-q+type');
    assert.match(viQuery[0], /CellphoneS/);
    assert.match(viQuery[0], /Mall/);
    assert.match(viQuery[0], /5 sao/);

    // Non-retail category on /merchants suppresses retail wording.
    const enNonRetail = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/merchants',
        search: '?cat=dental-clinics&province=da-nang',
        locale: 'en',
      })
    );
    assertNonRetailPrompts(enNonRetail, 'en', 'en/merchant/non-retail-cat');
    assert.match(enNonRetail[0], /Da Nang/i);

    const viNonRetailSector = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi/merchants',
        search: '?sector=real-estate&province=ha-noi',
        locale: 'vi',
      })
    );
    assertNonRetailPrompts(
      viNonRetailSector,
      'vi',
      'vi/merchant/non-retail-sector'
    );
    assert.match(viNonRetailSector[0], /Real Estate/i);
    assert.match(viNonRetailSector[0], /Hà Nội/i);

    // Non-retail q= cue on /merchants suppresses retail wording even without sector/cat.
    const enNonRetailQ = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/merchants',
        search: '?q=nha+khoa+kim',
        heading: 'Shop trust lookup',
        locale: 'en',
      })
    );
    assertNonRetailPrompts(enNonRetailQ, 'en', 'en/merchant/non-retail-q');
    assert.match(enNonRetailQ[0], /nha khoa kim/i);
    assert.doesNotMatch(enNonRetailQ.join(' '), /Shop trust lookup/i);

    // Real browser directory headings with and without filters never trigger single-entity branch.
    for (const locale of ['en', 'vi'] as const) {
      const heading =
        locale === 'en' ? 'Shop trust lookup' : 'Tra cứu độ uy tín gian hàng';
      const base = getAssistantQuickPrompts({
        pageType: 'merchant',
        locale,
        pathname: '/merchants',
      });
      const unfilteredWithHeading = getAssistantQuickPrompts(
        extractAssistantPageContext({
          pathname: `/${locale}/merchants`,
          heading,
          locale,
        })
      );
      assert.deepEqual(unfilteredWithHeading, base);

      const filteredWithHeading = getAssistantQuickPrompts(
        extractAssistantPageContext({
          pathname: `/${locale}/merchants`,
          search: '?platform=shopee&q=CellphoneS',
          heading,
          locale,
        })
      );
      assertPromptHygiene(
        filteredWithHeading,
        `${locale}/merchant/heading+platform+q`
      );
      assert.match(filteredWithHeading[0], /Shopee/);
      assert.match(filteredWithHeading[0], /CellphoneS/);
      assert.doesNotMatch(filteredWithHeading.join(' '), new RegExp(heading));
    }

    // Unsafe platform sentinels are ignored and return exact base.
    const unsafePlatform = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/merchants',
        search: '?platform=all',
        heading: 'Shop trust lookup',
        locale: 'en',
      })
    );
    assert.deepEqual(
      unsafePlatform,
      getAssistantQuickPrompts({
        pageType: 'merchant',
        locale: 'en',
        pathname: '/merchants',
      })
    );
  });

  it('ignores sector and type sentinel values on merchant and business directories in EN and VI', () => {
    const sentinelQueries = [
      '?sector=all',
      '?type=all',
      '?sector=tat-ca',
      '?sector=any&type=none',
      `?sector=${encodeURIComponent('tất cả')}&type=default`,
    ];

    for (const locale of ['en', 'vi'] as const) {
      const merchantBase = getAssistantQuickPrompts({
        pageType: 'merchant',
        locale,
        pathname: '/merchants',
      });
      const businessBase = getAssistantQuickPrompts({
        pageType: 'business',
        locale,
        pathname: '/businesses',
      });
      const merchantHeading =
        locale === 'en' ? 'Shop trust lookup' : 'Tra cứu độ uy tín gian hàng';
      const businessHeading =
        locale === 'en' ? 'Business Directory' : 'Danh bạ doanh nghiệp';

      for (const search of sentinelQueries) {
        const merchantPrompts = getAssistantQuickPrompts(
          extractAssistantPageContext({
            pathname: `/${locale}/merchants`,
            search,
            heading: merchantHeading,
            locale,
          })
        );
        assertPromptHygiene(
          merchantPrompts,
          `${locale}/merchant/sentinel/${search}`
        );
        assert.deepEqual(merchantPrompts, merchantBase);

        const businessPrompts = getAssistantQuickPrompts(
          extractAssistantPageContext({
            pathname: `/${locale}/businesses`,
            search,
            heading: businessHeading,
            locale,
          })
        );
        assertPromptHygiene(
          businessPrompts,
          `${locale}/business/sentinel/${search}`
        );
        assert.deepEqual(businessPrompts, businessBase);
      }
    }
  });

  it('tailors business directory prompts for active filters while leaving empty/unsafe and single-entity intact', () => {
    for (const locale of ['en', 'vi'] as const) {
      const base = getAssistantQuickPrompts({
        pageType: 'business',
        locale,
        pathname: '/businesses',
      });
      assertPromptHygiene(base, `${locale}/business/base`);

      const unsafe = getAssistantQuickPrompts(
        extractAssistantPageContext({
          pathname: `/${locale}/businesses`,
          search:
            '?q=rate.vn&cat=unknown-cat&sector=https%3A%2F%2Fexample.com&type=__proto__&role=all',
          locale,
        })
      );
      assert.deepEqual(unsafe, base);

      // Real browser directory heading without slug uses base when unfiltered and directory prompts when filtered.
      const heading =
        locale === 'en' ? 'Business Directory' : 'Danh bạ doanh nghiệp';
      const unfilteredWithHeading = getAssistantQuickPrompts(
        extractAssistantPageContext({
          pathname: `/${locale}/businesses`,
          heading,
          locale,
        })
      );
      assert.deepEqual(unfilteredWithHeading, base);

      const filteredWithHeading = getAssistantQuickPrompts(
        extractAssistantPageContext({
          pathname: `/${locale}/businesses`,
          search: '?q=FPT&role=manufacturer_brand',
          heading,
          locale,
        })
      );
      assertNonRetailPrompts(
        filteredWithHeading,
        locale,
        `${locale}/business/heading+q+role`
      );
      assert.match(filteredWithHeading[0], /FPT/);
      assert.match(
        filteredWithHeading[0],
        locale === 'en' ? /manufacturers/i : /nhà sản xuất/i
      );
      assert.doesNotMatch(filteredWithHeading.join(' '), new RegExp(heading));

      const multiRole = getAssistantQuickPrompts(
        extractAssistantPageContext({
          pathname: `/${locale}/businesses`,
          search: '?roles=service_provider,place_operator',
          heading,
          locale,
        })
      );
      assertNonRetailPrompts(
        multiRole,
        locale,
        `${locale}/business/multi-role`
      );
      assert.match(multiRole[0], /\+1/);

      const single = getAssistantQuickPrompts({
        pageType: 'business',
        locale,
        pathname: '/businesses/fpt',
        slug: 'fpt',
        title: 'FPT Retail',
        filters: { q: 'ignored' },
      });
      assertPromptHygiene(single, `${locale}/business/single`);
      assert.match(single[0], /FPT Retail/);
      assert.doesNotMatch(single[0], /ignored/);
    }

    const enDir = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/businesses',
        search: '?q=FPT&sector=electronics&type=retailer&province=ha-noi',
        locale: 'en',
      })
    );
    assertNonRetailPrompts(enDir, 'en', 'en/business/dir-filters');
    assert.match(enDir[0], /Electronics/i);
    assert.match(enDir[0], /Hanoi|Ha Noi/i);

    const viDir = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi/businesses',
        search: '?cat=smartphones&brand=apple&province=ho-chi-minh',
        locale: 'vi',
      })
    );
    assertNonRetailPrompts(viDir, 'vi', 'vi/business/dir-cat-brand');
    assert.match(viDir[0], /Apple/i);
    assert.match(viDir[0], /Hồ Chí Minh/i);

    // Very long combined filters still stay bounded within 140 chars cleanly.
    const enLong = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/businesses',
        search: `?cat=air-purifiers&brand=${encodeURIComponent('VeryLongBrandNameOneTwoThreeFour')}&province=ho-chi-minh&district=binh-thanh&sector=${encodeURIComponent('consumer-electronics-and-appliances')}&type=${encodeURIComponent('authorized-distributor')}&q=${encodeURIComponent('ultra quiet hepa filter')}`,
        locale: 'en',
      })
    );
    assertNonRetailPrompts(enLong, 'en', 'en/business/dir-long');
  });

  it('keeps long items lists locally and comma-caps them to 120 chars for API requests', () => {
    const items = [
      'midea-kj300gvn-air-purifier-white-2026',
      'electrolux-eum0930ad-vn-mini-fridge-silver',
      'samsung-galaxy-s25-ultra-512gb-titanium',
      'apple-iphone-16-pro-max-256gb-desert',
    ].join(',');
    assert.ok(items.length > MAX_ASSISTANT_API_FILTER_VALUE_LEN);

    const rawCtx = extractAssistantPageContext({
      pathname: '/en/watchlist',
      search: `?items=${encodeURIComponent(items)}`,
      locale: 'en',
    });
    assert.equal(rawCtx.filters?.items, items);
    assert.equal(AssistantPageContextSchema.safeParse(rawCtx).success, false);

    // Local quick prompts see all 4 items.
    const localPrompts = getAssistantQuickPrompts(rawCtx);
    assertPromptHygiene(localPrompts, 'en/watchlist/4-long');
    assert.match(localPrompts[0], /\b4 watched items\b/);

    // Request payload trims cleanly at comma boundary <= 120 chars.
    const reqCtx = toAssistantRequestPageContext(rawCtx);
    const kept = reqCtx.filters?.items ?? '';
    assert.ok(
      kept.length > 0 && kept.length <= MAX_ASSISTANT_API_FILTER_VALUE_LEN
    );
    const allowed = new Set(items.split(','));
    for (const part of kept.split(',')) {
      assert.ok(allowed.has(part), `unexpected truncated item slug: ${part}`);
    }
    const parsed = AssistantPageContextSchema.safeParse(reqCtx);
    assert.equal(parsed.success, true);
    if (parsed.success) {
      assert.equal(sanitizePageContext(parsed.data).filters?.items, kept);
    }
  });
});
