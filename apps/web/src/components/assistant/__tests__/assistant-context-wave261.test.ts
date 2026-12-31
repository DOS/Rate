import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ALL_CANONICAL_CATEGORY_SLUGS } from '@/lib/canonical-category-slugs';
import { isNonRetailCategoryOrEntity } from '@/lib/category-entity-slugs';

import {
  extractAssistantPageContext,
  getAssistantQuickPrompts,
} from '../assistant-context';

const EM_OR_EN_DASH_RE = /[\u2013\u2014]/;
const TEN_POINT_RE = /\/\s?10(?![\d])/;
const RETAIL_BUY_WAIT_EN_RE =
  /\bbuy\b.*\bwait\b|\bwait for\b|\bbelow median\b|\breal deals?\b|\bprice drop\b/i;
const RETAIL_BUY_WAIT_VI_RE =
  /\bmua\b.*\bchờ\b|\bchờ giảm\b|\bdeal thật\b|\bgiá trung vị\b|\bđáng mua\b/i;

const HYPHENATED_CANONICAL_SLUGS = ALL_CANONICAL_CATEGORY_SLUGS.filter((slug) =>
  slug.includes('-')
);
const NON_RETAIL_SLUGS = ALL_CANONICAL_CATEGORY_SLUGS.filter((slug) =>
  isNonRetailCategoryOrEntity(slug)
);
const RETAIL_SLUGS = ALL_CANONICAL_CATEGORY_SLUGS.filter(
  (slug) => !isNonRetailCategoryOrEntity(slug)
);

describe('Wave 261: Assistant quick prompts for 38 categories, non-retail entities, and /developers', () => {
  it('maps /developers (with or without locale prefix) to pageType mcp with API/MCP prompts', () => {
    for (const [pathname, locale] of [
      ['/developers', 'vi'],
      ['/vi/developers', 'vi'],
      ['/en/developers', 'en'],
    ] as const) {
      const ctx = extractAssistantPageContext({ pathname, locale });
      assert.equal(ctx.pageType, 'mcp', `expected mcp for ${pathname}`);
      assert.equal(ctx.pathname, '/developers');

      const prompts = getAssistantQuickPrompts(ctx);
      assert.equal(prompts.length, 3);
      const joined = prompts.join(' ');
      assert.match(joined, /MCP/);
      assert.doesNotMatch(joined, /iPhone|Galaxy|smartphone|điện thoại/i);

      for (const prompt of prompts) {
        assert.ok(prompt.length > 5 && prompt.length <= 140);
        assert.equal(EM_OR_EN_DASH_RE.test(prompt), false, prompt);
        assert.equal(TEN_POINT_RE.test(prompt), false, prompt);
      }
    }
  });

  it('localizes all 38 canonical categories in VI and EN with zero raw hyphenated slugs leaked', () => {
    assert.equal(ALL_CANONICAL_CATEGORY_SLUGS.length, 38);
    assert.ok(HYPHENATED_CANONICAL_SLUGS.length > 0);

    for (const locale of ['vi', 'en'] as const) {
      for (const slug of ALL_CANONICAL_CATEGORY_SLUGS) {
        const contexts = [
          extractAssistantPageContext({
            pathname: `/${locale}/${slug}`,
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
        ];

        for (const ctx of contexts) {
          const prompts = getAssistantQuickPrompts(ctx);
          assert.equal(prompts.length, 3);
          for (const prompt of prompts) {
            assert.ok(prompt.length > 5 && prompt.length <= 140, prompt);
            assert.equal(EM_OR_EN_DASH_RE.test(prompt), false, prompt);
            assert.equal(TEN_POINT_RE.test(prompt), false, prompt);
            if (slug.includes('-')) {
              assert.equal(
                prompt.toLowerCase().includes(slug),
                false,
                `raw slug "${slug}" leaked in ${ctx.pageType}/${locale}: ${prompt}`
              );
            }
          }
        }
      }
    }

    // Explicitly assert known previously-leaked hyphenated slugs are localized.
    for (const slug of [
      'real-estate-projects',
      'dental-clinics',
      'mother-baby',
    ] as const) {
      const viPrompts = getAssistantQuickPrompts(
        extractAssistantPageContext({ pathname: `/vi/${slug}`, locale: 'vi' })
      );
      const enPrompts = getAssistantQuickPrompts(
        extractAssistantPageContext({ pathname: `/en/${slug}`, locale: 'en' })
      );
      assert.equal(viPrompts.join(' ').includes(slug), false);
      assert.equal(enPrompts.join(' ').includes(slug), false);
    }
  });

  it('emits review authenticity, pros/cons, and trust prompts for non-retail PDV, category, leaderboard, and compare', () => {
    assert.ok(NON_RETAIL_SLUGS.length > 0);
    assert.ok(RETAIL_SLUGS.length > 0);

    for (const locale of ['vi', 'en'] as const) {
      const buyWaitRe =
        locale === 'vi' ? RETAIL_BUY_WAIT_VI_RE : RETAIL_BUY_WAIT_EN_RE;

      for (const slug of NON_RETAIL_SLUGS) {
        const samples = [
          // `/chains` routes to `pageType: 'chain'` in extractAssistantPageContext,
          // so build explicit `category` / `pdv` contexts for `chains` to cover all
          // non-retail prompt branches.
          slug === 'chains'
            ? {
                pageType: 'category' as const,
                locale,
                pathname: `/${slug}`,
                category: slug,
              }
            : extractAssistantPageContext({
                pathname: `/${locale}/${slug}`,
                locale,
              }),
          slug === 'chains'
            ? {
                pageType: 'pdv' as const,
                locale,
                pathname: `/${slug}/sample-entity`,
                category: slug,
                slug: 'sample-entity',
                title: 'Sample Place Name',
              }
            : extractAssistantPageContext({
                pathname: `/${locale}/${slug}/sample-entity`,
                heading: 'Sample Place Name',
                locale,
              }),
          slug === 'chains'
            ? {
                pageType: 'pdv' as const,
                locale,
                pathname: `/${slug}/sample-entity`,
                category: slug,
                slug: 'sample-entity',
              }
            : extractAssistantPageContext({
                pathname: `/${locale}/${slug}/sample-entity`,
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
        ];

        for (const ctx of samples) {
          const prompts = getAssistantQuickPrompts(ctx);
          assert.equal(prompts.length, 3);
          const joined = prompts.join(' ');

          assert.doesNotMatch(
            joined,
            buyWaitRe,
            `retail buy/wait or deal wording leaked for ${slug} ${ctx.pageType}/${locale}: ${joined}`
          );
          assert.match(
            joined,
            /5[\s-]?(?:star|sao)/i,
            `missing 5-star prompt: ${joined}`
          );
          assert.match(
            joined,
            locale === 'vi' ? /uy tín|tin cậy/i : /trust/i,
            `missing trust prompt: ${joined}`
          );
          assert.match(
            joined,
            locale === 'vi' ? /ưu nhược điểm/i : /pros and cons/i,
            `missing pros/cons prompt: ${joined}`
          );

          for (const prompt of prompts) {
            assert.ok(prompt.length > 5 && prompt.length <= 140, prompt);
            assert.equal(EM_OR_EN_DASH_RE.test(prompt), false, prompt);
            assert.equal(TEN_POINT_RE.test(prompt), false, prompt);
          }
        }
      }
    }
  });

  it('keeps retail buy-or-wait and below-median-deal prompts for retail categories', () => {
    const enPdv = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/smartphones/iphone-16',
        heading: 'iPhone 16',
        locale: 'en',
      })
    );
    assert.match(enPdv.join(' '), /buy.*wait for a better price/i);

    const viCat = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/vi/mother-baby',
        locale: 'vi',
      })
    );
    assert.match(viCat.join(' '), /sản phẩm mẹ và bé/);
    assert.match(viCat.join(' '), /deal thật dưới giá trung vị/i);

    const enCat = getAssistantQuickPrompts(
      extractAssistantPageContext({
        pathname: '/en/mother-baby',
        locale: 'en',
      })
    );
    assert.match(enCat.join(' '), /mother and baby items/);
    assert.match(enCat.join(' '), /real deals below median price/i);
  });
});
