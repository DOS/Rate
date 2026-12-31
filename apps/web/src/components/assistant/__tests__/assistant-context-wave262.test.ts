import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ALL_CANONICAL_CATEGORY_SLUGS } from '@/lib/canonical-category-slugs';
import {
  SERVICE_CATEGORY_SLUGS,
  isNonRetailCategoryOrEntity,
  isServiceCategorySlug,
} from '@/lib/category-entity-slugs';

import {
  extractAssistantPageContext,
  getAssistantQuickPrompts,
} from '../assistant-context';

const EM_OR_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\/\s?10(?![\d])/;
const RETAIL_EN_RE =
  /\bbuy\b.*\bwait\b|\bwait for\b|\bbelow median\b|\breal deals?\b|\bprice drop\b|\bcombo\b|\bshipping\b|\bbetter value\b/i;
const RETAIL_VI_RE =
  /\bmua\b.*\bchờ\b|\bchờ giảm\b|\bdeal thật\b|\bgiá trung vị\b|\bđáng mua\b|\bđáng tiền\b|\bcombo\b|\bgiỏ\b|\bmáy nào\b|\bmáy tốt nhất\b/i;

const NON_RETAIL_AND_SERVICE_SLUGS = ALL_CANONICAL_CATEGORY_SLUGS.filter(
  (slug) => isNonRetailCategoryOrEntity(slug) || isServiceCategorySlug(slug)
);

function assertPromptHygiene(
  prompts: readonly [string, string, string],
  label: string
) {
  assert.equal(prompts.length, 3, label);
  for (const prompt of prompts) {
    assert.ok(prompt.length > 5 && prompt.length <= 140, `${label}: ${prompt}`);
    assert.equal(EM_OR_EN_DASH_RE.test(prompt), false, `${label}: ${prompt}`);
    assert.equal(TEN_POINT_RE.test(prompt), false, `${label}: ${prompt}`);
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

describe('Wave 262: Non-retail /compare without ?cat=, /deals?cat=<non-retail>, and service categories', () => {
  it('detects non-retail /compare/{a}-vs-{b} URLs without ?cat= from slug and heading cues in VI and EN', () => {
    const cases: readonly {
      readonly pathname: string;
      readonly heading?: string;
    }[] = [
      { pathname: '/compare/nha-khoa-kim-vs-nha-khoa-paris' },
      { pathname: '/compare/vietcombank-12m-vs-bidv-12m' },
      { pathname: '/compare/hsbc-visa-signature-vs-vib-cashback' },
      { pathname: '/compare/digitalocean-vps-vs-vultr-vps' },
      { pathname: '/compare/fpt-telecom-vs-vnpt-fiber' },
      { pathname: '/compare/viettel-fiber-vs-vnpt-fiber' },
      { pathname: '/compare/yoga-studio-a-vs-yoga-studio-b' },
      { pathname: '/compare/fitness-center-a-vs-fitness-center-b' },
      { pathname: '/compare/california-fitness-club-vs-elite-fitness-club' },
      { pathname: '/compare/california-fitness-vs-elite-fitness' },
      { pathname: '/compare/california-fitness-yoga-vs-anytime-fitness' },
      { pathname: '/compare/phong-tap-yoga-a-vs-phong-tap-yoga-b' },
      { pathname: '/compare/trung-tam-yoga-a-vs-trung-tam-yoga-b' },
      { pathname: '/compare/dental-clinic-a-vs-dental-clinic-b' },
      { pathname: '/compare/saigon-dental-vs-paris-dental' },
      { pathname: '/compare/highlands-coffee-vs-phuc-long-coffee' },
      { pathname: '/compare/hotel-rex-vs-hotel-majestic' },
      { pathname: '/compare/vinmec-hospital-vs-tam-anh-hospital' },
      {
        pathname: '/compare/kim-vs-paris',
        heading: 'Nha khoa Kim vs Nha khoa Paris',
      },
      {
        pathname: '/compare/pho-thin-vs-pho-ly-quoc-su',
        heading: 'Nhà hàng Phở Thìn vs Phở Lý Quốc Sư',
      },
      {
        pathname: '/compare/card-a-vs-card-b',
        heading: 'So sánh Thẻ tín dụng HSBC vs VIB',
      },
      {
        pathname: '/compare/phuc-long-vs-highlands',
        heading: 'Quán cà phê Phúc Long vs Highlands',
      },
      {
        pathname: '/compare/vcb-vs-acb',
        heading: 'Gói tiết kiệm Vietcombank vs ACB',
      },
    ];

    for (const locale of ['vi', 'en'] as const) {
      for (const sample of cases) {
        const ctx = extractAssistantPageContext({
          pathname: `/${locale}${sample.pathname}`,
          heading: sample.heading,
          locale,
        });
        assert.equal(ctx.pageType, 'compare');
        assert.equal(ctx.category, undefined);
        const prompts = getAssistantQuickPrompts(ctx);
        assertNonRetailPrompts(prompts, locale, `${locale}${sample.pathname}`);
      }
    }
  });

  it('uses optional compare category cue (e.g. from DOM leaderboard link) while letting URL ?cat= win', () => {
    const withCue = extractAssistantPageContext({
      pathname: '/vi/compare/alpha-vs-beta',
      category: 'dental-clinics',
      locale: 'vi',
    });
    assert.equal(withCue.category, 'dental-clinics');
    assertNonRetailPrompts(
      getAssistantQuickPrompts(withCue),
      'vi',
      'vi compare dom cue'
    );

    // URL ?cat= always takes precedence over fallback category cue.
    const urlWins = extractAssistantPageContext({
      pathname: '/en/compare/alpha-vs-beta',
      search: '?cat=smartphones',
      category: 'dental-clinics',
      locale: 'en',
    });
    assert.equal(urlWins.category, 'smartphones');
    assert.match(getAssistantQuickPrompts(urlWins).join(' '), /value|buy now/i);

    // Unknown or unsafe fallback categories are ignored.
    const ignored = extractAssistantPageContext({
      pathname: '/en/compare/alpha-vs-beta',
      category: 'not-a-real-category',
      locale: 'en',
    });
    assert.equal(ignored.category, undefined);
  });

  it('reads /leaderboard?cat=<slug> from DOM lazily on /compare/{a}-vs-{b} without ?cat=', () => {
    const origWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const origDocument = Object.getOwnPropertyDescriptor(
      globalThis,
      'document'
    );
    const setMockDom = (
      href: string,
      pathname = '/vi/compare/kim-vs-paris'
    ) => {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: {
          location: { pathname, search: '' },
          localStorage: undefined,
        },
      });
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: {
          title: 'Kim vs Paris | Rate',
          querySelector: (selector: string) => {
            if (selector === 'main h1, h1') {
              return { textContent: 'Kim vs Paris' };
            }
            if (selector === 'a[href*="/leaderboard?cat="]') {
              return {
                getAttribute: (attr: string) => (attr === 'href' ? href : null),
              };
            }
            return null;
          },
        },
      });
    };

    try {
      setMockDom('/leaderboard?cat=dental-clinics#top');
      const ctx = extractAssistantPageContext(undefined, 'vi');
      assert.equal(ctx.pageType, 'compare');
      assert.equal(ctx.category, 'dental-clinics');
      assertNonRetailPrompts(
        getAssistantQuickPrompts(ctx),
        'vi',
        'dom leaderboard cue'
      );

      // Reject external or non-leaderboard links.
      setMockDom('https://evil.example/leaderboard?cat=dental-clinics');
      const badHost = extractAssistantPageContext(undefined, 'vi');
      assert.equal(badHost.category, undefined);

      // Reject unknown category slugs in DOM href.
      setMockDom('/vi/leaderboard?cat=unknown-slug');
      const badCat = extractAssistantPageContext(undefined, 'vi');
      assert.equal(badCat.category, undefined);
    } finally {
      if (origWindow) {
        Object.defineProperty(globalThis, 'window', origWindow);
      } else {
        Reflect.deleteProperty(globalThis, 'window');
      }
      if (origDocument) {
        Object.defineProperty(globalThis, 'document', origDocument);
      } else {
        Reflect.deleteProperty(globalThis, 'document');
      }
    }
  });

  it('does not trigger false non-retail prompts for retail look-alike compare slugs', () => {
    const retailSlugs = [
      'iphone-16-pro-max-vs-galaxy-s25-ultra',
      'anker-power-bank-20000-vs-ugreen-power-bank-20000',
      'philips-coffee-maker-vs-delonghi-coffee-maker',
      'carbon-fiber-case-a-vs-carbon-fiber-case-b',
      'lenovo-yoga-slim-7-vs-macbook-air',
      'xiaomi-fitness-band-9-vs-garmin',
      'dental-floss-a-vs-dental-floss-b',
      'oral-b-dental-floss-vs-waterpik-dental-flosser',
      'psyllium-fiber-a-vs-psyllium-fiber-b',
      'dietary-fiber-supplement-a-vs-dietary-fiber-supplement-b',
      'fiber-optic-cable-a-vs-fiber-optic-cable-b',
      'fiber-cable-a-vs-fiber-cable-b',
      'may-pha-ca-phe-a-vs-may-pha-ca-phe-b',
      'tu-lanh-a-tiet-kiem-dien-vs-tu-lanh-b',
      'may-lanh-inverter-energy-saving-vs-may-lanh-b',
      'card-alpha-vs-card-beta',
    ] as const;

    for (const slug of retailSlugs) {
      const viPrompts = getAssistantQuickPrompts(
        extractAssistantPageContext({
          pathname: `/vi/compare/${slug}`,
          locale: 'vi',
        })
      );
      assertPromptHygiene(viPrompts, `vi/${slug}`);
      assert.match(viPrompts[0], /đáng tiền hơn/);

      const enPrompts = getAssistantQuickPrompts(
        extractAssistantPageContext({
          pathname: `/en/compare/${slug}`,
          locale: 'en',
        })
      );
      assertPromptHygiene(enPrompts, `en/${slug}`);
      assert.match(enPrompts[0], /better value/i);
    }
  });

  it('emits natural non-retail prompts for /deals?cat=<non-retail|service> in VI and EN without retail combo wording', () => {
    assert.ok(NON_RETAIL_AND_SERVICE_SLUGS.length >= 20);

    for (const locale of ['vi', 'en'] as const) {
      for (const slug of NON_RETAIL_AND_SERVICE_SLUGS) {
        const ctx = extractAssistantPageContext({
          pathname: `/${locale}/deals`,
          search: `?cat=${slug}`,
          locale,
        });
        assert.equal(ctx.pageType, 'deals');
        assert.equal(ctx.category, slug);
        const prompts = getAssistantQuickPrompts(ctx);
        assertNonRetailPrompts(prompts, locale, `${locale}/deals?cat=${slug}`);
        if (slug.includes('-')) {
          for (const prompt of prompts) {
            assert.equal(
              prompt.toLowerCase().includes(slug),
              false,
              `raw slug leaked in ${locale}/deals?cat=${slug}: ${prompt}`
            );
          }
        }
      }

      // Retail /deals?cat=smartphones keeps retail deal + combo wording.
      const retailDeals = getAssistantQuickPrompts(
        extractAssistantPageContext({
          pathname: `/${locale}/deals`,
          search: '?cat=smartphones',
          locale,
        })
      );
      assertPromptHygiene(retailDeals, `${locale}/deals?cat=smartphones`);
      assert.ok(retailDeals.some((p) => /combo/i.test(p)));
    }
  });

  it('handles all canonical service categories as non-retail in assistant prompts without altering isNonRetailCategoryOrEntity', () => {
    assert.deepEqual([...SERVICE_CATEGORY_SLUGS].sort(), [
      'bank-savings',
      'credit-cards',
      'internet-telecom',
      'vps-hosting',
    ]);

    for (const slug of SERVICE_CATEGORY_SLUGS) {
      // Canonical contract for Deals/API callers must remain unchanged.
      assert.equal(isServiceCategorySlug(slug), true);
      assert.equal(isNonRetailCategoryOrEntity(slug), false);

      for (const locale of ['vi', 'en'] as const) {
        const contexts = [
          extractAssistantPageContext({
            pathname: `/${locale}/${slug}`,
            locale,
          }),
          extractAssistantPageContext({
            pathname: `/${locale}/${slug}/sample-service`,
            heading: 'Sample Service Plan',
            locale,
          }),
          extractAssistantPageContext({
            pathname: `/${locale}/${slug}/sample-service`,
            locale,
          }),
          extractAssistantPageContext({
            pathname: `/${locale}/leaderboard/${slug}`,
            locale,
          }),
          extractAssistantPageContext({
            pathname: `/${locale}/compare`,
            search: `?cat=${slug}`,
            locale,
          }),
          extractAssistantPageContext({
            pathname: `/${locale}/deals`,
            search: `?cat=${slug}`,
            locale,
          }),
        ];

        for (const ctx of contexts) {
          assertNonRetailPrompts(
            getAssistantQuickPrompts(ctx),
            locale,
            `${locale}/${slug}/${ctx.pageType}`
          );
        }
      }
    }
  });
});
