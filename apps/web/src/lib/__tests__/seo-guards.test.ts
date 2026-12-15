import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SHARE_IMAGE,
  SITE_URL,
  absoluteUrl,
  buildBreadcrumbListNode,
  buildMerchantDetailJsonLd,
  buildOgTruthCardImage,
  buildOgTruthCardPath,
  buildProductNotesItemList,
  buildSummaryItemListNode,
  buildVerifiedReviewJsonLdNodes,
  cleanJsonLdText,
  defaultOpenGraph,
  defaultTwitterCard,
  developersWebApiJsonLd,
  fitDescription,
  fitNamesTitle,
  fitTitle,
  isOgComboMaxStores,
  isOgComboMinTrust,
  isOgComboShippingPreset,
  isPhysicalProductCategory,
  isValidOgSlug,
  isValidOgVariantKey,
  normalizeOgLocale,
  pageOpenGraph,
  parseOgVersusPair,
  productJsonLdImagesOrCard,
  resolveEntityMetadataTitles,
  safeExternalHttpUrl,
  sanitizeJsonLdOffers,
  sanitizeProductNotesItemList,
  sanitizeVerifiedReviewJsonLdNodes,
  shortenName,
  siteJsonLd,
  staticPageJsonLd,
  type BreadcrumbListInputItem,
  type EntityMetadataTitleInput,
  type FaqEntry,
  type JsonLdOfferInput,
  type JsonLdReviewInput,
  type MerchantDetailJsonLdInput,
  type OgTruthCardTarget,
  type SummaryItemListInputItem,
} from '../seo';
import { createHoleWatch } from './sparse-guard';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function defineRaw(
  target: object,
  key: PropertyKey,
  attrs: PropertyDescriptor
): void {
  const desc = Object.create(null) as Record<string, unknown>;
  for (const k of Object.keys(attrs) as (keyof PropertyDescriptor)[]) {
    desc[k] = attrs[k];
  }
  Object.defineProperty(target, key, desc as PropertyDescriptor);
}

class CustomEntityInput {
  categorySlug = 'laptops';
  name = 'Custom Class Laptop';
  productOgTitle = 'Custom OG';
}

class CustomOgTarget {
  type = 'product' as const;
  slug = 'iphone-16-pro';
  locale = 'vi';
}

class CustomReview {
  include_in_rating = true;
  verdict = 'authentic';
  author_name = 'Custom Reviewer';
  rating_star = 5;
  comment = 'Custom class comment';
}

class CustomOffer {
  price_current = 15_000_000;
  currency = 'VND';
  availability = 'in_stock' as const;
  url = 'https://shopee.vn/item/1';
  merchant = { name: 'Custom Store' };
}

function validReview(
  overrides: Record<string, unknown> = {}
): JsonLdReviewInput {
  return {
    include_in_rating: true,
    verdict: 'authentic',
    helpfulness_weight: 1,
    author_name: 'Minh Nguyen',
    rating_star: 4.5,
    comment: 'Solid build quality and fair price.',
    created_at: '2026-10-15T00:00:00Z',
    writer_pros: ['Fast charging', 'Bright screen'],
    writer_cons: ['Warm under load'],
    ...overrides,
  };
}

function validOffer(overrides: Record<string, unknown> = {}): JsonLdOfferInput {
  return {
    price_current: 18_990_000,
    currency: 'VND',
    availability: 'in_stock',
    platform: 'shopee',
    observed_at: new Date().toISOString(),
    url: 'https://shopee.vn/product/12345',
    merchant: { name: 'Shopee Mall' },
    ...overrides,
  };
}

describe('seo metadata and json-ld guards (DOS/Rate#3136)', () => {
  it('stays client-safe with zero node:* imports, server imports, or non-ASCII dashes', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(path.resolve(dir, '../seo.ts'), 'utf8');
    assert.doesNotMatch(src, /['"]node:/, 'seo.ts must not import node:*');
    assert.doesNotMatch(
      src,
      /\bfrom\s+['"][^'"]*server\/rate/,
      'seo.ts must not import server/rate'
    );
    assert.equal(
      src.includes('\u2014'),
      false,
      'seo.ts must not contain em-dash'
    );
    assert.equal(
      src.includes('\u2013'),
      false,
      'seo.ts must not contain en-dash'
    );
    assert.equal(
      src.includes('&mdash;'),
      false,
      'seo.ts must not contain &mdash;'
    );
  });

  it('resists prototype pollution and accessor traps on Object.prototype', () => {
    const pollutedKeys = [
      'get',
      'set',
      '0',
      'placeTitle',
      'categorySlug',
      'type',
      'slug',
      'variant',
      'download',
      'alt',
      'include_in_rating',
      'author_name',
      'rating_star',
      'price_current',
      'url',
      'name',
      'item',
      'question',
      'answer',
      'externalUrl',
      'ratingStar',
      'totalReviews',
      'listings',
    ];

    const throwGet = () => {
      throw new Error('polluted Object.prototype getter');
    };
    const throwSet = () => {
      throw new Error('polluted Object.prototype setter');
    };

    const reviewMissingInclude = { ...validReview() } as Record<
      string,
      unknown
    >;
    delete reviewMissingInclude.include_in_rating;
    const offerMissingUrl = { ...validOffer() } as Record<string, unknown>;
    delete offerMissingUrl.url;
    const entityInput: EntityMetadataTitleInput = {
      categorySlug: 'smartphones',
      name: 'Apple iPhone 16 Pro 256GB',
      locale: 'vi',
      productOgTitle: 'iPhone 16 Pro | Rate.vn',
    };
    const ogTarget: OgTruthCardTarget & { alt?: string } = {
      type: 'combo',
      items: ['iphone-16-pro', 'airpods-pro-2'],
      locale: 'en',
      alt: 'Combo Truth Card',
    };
    const faqInput = {
      type: 'FAQPage' as const,
      path: '/faq',
      name: 'FAQ',
      description: 'Frequently asked questions',
      locale: 'en',
      faq: [{ question: 'How does Rate work?', answer: 'Tracks prices.' }],
    };
    const merchantInput: MerchantDetailJsonLdInput = {
      id: 'cellphones',
      name: 'CellphoneS',
      homeLabel: 'Home',
      merchantsLabel: 'Merchants',
      ratingStar: 4.6,
      totalReviews: 120,
      recentReviews: [validReview()],
    };

    for (const key of pollutedKeys) {
      defineRaw(Object.prototype, key, {
        configurable: true,
        get: key === 'get' ? () => 'polluted' : throwGet,
        set: throwSet,
      });
    }

    try {
      assert.equal(
        fitTitle(
          ['Apple MacBook Air M4 | Rate.vn', 'MacBook Air M4'],
          40,
          'en'
        ),
        'Apple MacBook Air M4 | Rate.vn'
      );
      assert.equal(
        shortenName('Laptop Apple MacBook Pro 14 inch 16GB', 28, 'vi'),
        'Apple MacBook… 14 inch 16GB'
      );
      const namesTitle = fitNamesTitle(
        ['Apple MacBook Air M4 13 inch', 'Apple MacBook Air M4 15 inch'],
        50,
        'en'
      );
      assert.ok(namesTitle.length <= 50);
      assert.match(namesTitle, /13 inch.*vs.*15 inch/);

      const resolved = resolveEntityMetadataTitles(entityInput);
      assert.equal(resolved.title, 'Apple iPhone 16 Pro 256GB | Rate.vn');
      assert.equal(resolved.openGraphTitle, 'iPhone 16 Pro | Rate.vn');

      const site = siteJsonLd('en', 'Rate price verification', ['Phones']);
      assert.equal(site['@graph'].length, 2);

      const ogPath = buildOgTruthCardPath(ogTarget);
      assert.match(ogPath, /^\/api\/v1\/rate\/og\?type=combo/);
      const ogImg = buildOgTruthCardImage(ogTarget);
      assert.equal(ogImg.alt, 'Combo Truth Card');

      assert.deepEqual(
        productJsonLdImagesOrCard(['https://rate.vn/a.png'], SHARE_IMAGE.url),
        ['https://rate.vn/a.png']
      );
      assert.equal(defaultOpenGraph('cs').locale, 'cs_CZ');
      assert.equal(defaultTwitterCard().card, 'summary_large_image');

      const notes = buildProductNotesItemList(['Fast', 'Quiet']);
      assert.equal(notes?.itemListElement.length, 2);
      const sanitizedNotes = sanitizeProductNotesItemList(notes);
      assert.equal(sanitizedNotes?.itemListElement.length, 2);

      const builtReviews = buildVerifiedReviewJsonLdNodes([
        reviewMissingInclude as JsonLdReviewInput,
        validReview(),
      ]);
      assert.equal(builtReviews.length, 1);
      const sanitizedReviews = sanitizeVerifiedReviewJsonLdNodes(builtReviews);
      assert.equal(sanitizedReviews.length, 1);

      const sanitizedOffers = sanitizeJsonLdOffers(
        [
          offerMissingUrl as JsonLdOfferInput,
          validOffer({ price_current: 20_000_000 }),
          validOffer({ price_current: 15_000_000 }),
        ],
        true,
        5
      );
      assert.equal(sanitizedOffers.length, 2);
      assert.equal(sanitizedOffers[0]!.price, 15_000_000);
      assert.equal(sanitizedOffers[1]!.price, 20_000_000);

      const page = staticPageJsonLd(faqInput);
      assert.equal(page['@type'], 'FAQPage');

      const crumbs = buildBreadcrumbListNode([
        { name: 'Home', item: SITE_URL },
        { name: 'Laptops', item: `${SITE_URL}/laptops` },
      ]);
      assert.equal(crumbs?.itemListElement.length, 2);

      const devGraph = developersWebApiJsonLd({
        locale: 'en',
        name: 'Rate API',
        description: 'Open API',
        homeLabel: 'Home',
        developersLabel: 'Developers',
      });
      assert.equal(devGraph['@graph'].length, 3);
      assert.equal(devGraph['@graph'][0]?.['@type'], 'BreadcrumbList');
      assert.equal(devGraph['@graph'][1]?.['@type'], 'WebPage');
      assert.equal(devGraph['@graph'][2]?.['@type'], 'WebAPI');

      const summary = buildSummaryItemListNode({
        name: 'Top Deals',
        items: [{ name: 'iPhone', url: `${SITE_URL}/smartphones/iphone-16` }],
      });
      assert.equal(summary.numberOfItems, 1);

      const merchant = buildMerchantDetailJsonLd(merchantInput);
      assert.equal(merchant['@graph'].length, 3);
      assert.equal(merchant['@graph'][0]?.['@type'], 'BreadcrumbList');
      assert.equal(merchant['@graph'][1]?.['@type'], 'ProfilePage');
      assert.equal(merchant['@graph'][2]?.['@type'], 'OnlineStore');

      const merchantWithListings = buildMerchantDetailJsonLd({
        ...merchantInput,
        listings: [
          {
            name: 'iPhone 16 Pro',
            url: `${SITE_URL}/smartphones/iphone-16-pro`,
          },
          {} as SummaryItemListInputItem,
        ],
      });
      assert.equal(merchantWithListings['@graph'].length, 4);
      assert.equal(merchantWithListings['@graph'][3]?.['@type'], 'ItemList');
    } finally {
      for (const key of pollutedKeys) {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
  });

  it('rejects dangerous keys (__proto__, constructor, prototype) in slugs and variants', () => {
    for (const bad of [
      '__proto__',
      'constructor',
      'prototype',
      'toString',
      'valueOf',
      'hasOwnProperty',
    ]) {
      assert.equal(isValidOgSlug(bad), false, `slug should reject ${bad}`);
      assert.equal(
        isValidOgVariantKey(bad.toLowerCase()),
        false,
        `variant should reject ${bad}`
      );
    }
    const protoPayload = JSON.parse(
      '{"__proto__":{"type":"deals"},"constructor":{"slug":"bad"}}'
    ) as unknown as OgTruthCardTarget;
    assert.equal(buildOgTruthCardPath(protoPayload), SHARE_IMAGE.url);
  });

  it('handles revoked Proxies and non-plain instances without throwing', () => {
    const revArray = Proxy.revocable<string[]>(['Valid Title'], {});
    revArray.revoke();
    const revObj = Proxy.revocable<Record<string, unknown>>(
      { type: 'deals', name: 'Valid' },
      {}
    );
    revObj.revoke();

    assert.equal(fitTitle(revArray.proxy), '');
    assert.equal(fitNamesTitle(revArray.proxy), '');
    assert.deepEqual(
      productJsonLdImagesOrCard(revArray.proxy, 'https://rate.vn/card.png'),
      ['https://rate.vn/card.png']
    );
    assert.equal(buildProductNotesItemList(revArray.proxy), undefined);
    assert.deepEqual(
      buildVerifiedReviewJsonLdNodes(
        revArray.proxy as unknown as JsonLdReviewInput[]
      ),
      []
    );
    assert.deepEqual(sanitizeVerifiedReviewJsonLdNodes(revArray.proxy), []);
    assert.deepEqual(
      sanitizeJsonLdOffers(
        revArray.proxy as unknown as JsonLdOfferInput[],
        true
      ),
      []
    );
    assert.equal(
      buildBreadcrumbListNode(
        revArray.proxy as unknown as BreadcrumbListInputItem[]
      ),
      undefined
    );

    assert.deepEqual(
      resolveEntityMetadataTitles(
        revObj.proxy as unknown as EntityMetadataTitleInput
      ),
      { title: '', openGraphTitle: '' }
    );
    assert.deepEqual(
      resolveEntityMetadataTitles(
        new CustomEntityInput() as unknown as EntityMetadataTitleInput
      ),
      { title: '', openGraphTitle: '' }
    );
    assert.equal(
      buildOgTruthCardPath(revObj.proxy as unknown as OgTruthCardTarget),
      SHARE_IMAGE.url
    );
    assert.equal(
      buildOgTruthCardPath(
        new CustomOgTarget() as unknown as OgTruthCardTarget
      ),
      SHARE_IMAGE.url
    );
    assert.equal(
      buildOgTruthCardImage(revObj.proxy as unknown as OgTruthCardTarget),
      SHARE_IMAGE
    );
    assert.equal(
      defaultTwitterCard(revObj.proxy as unknown as { url: string }).images[0],
      SHARE_IMAGE
    );
    assert.equal(sanitizeProductNotesItemList(revObj.proxy), undefined);
    assert.equal(sanitizeProductNotesItemList(new Date()), undefined);
    assert.deepEqual(
      buildVerifiedReviewJsonLdNodes([
        new CustomReview() as unknown as JsonLdReviewInput,
        revObj.proxy as unknown as JsonLdReviewInput,
      ]),
      []
    );
    assert.deepEqual(
      sanitizeJsonLdOffers(
        [
          new CustomOffer() as unknown as JsonLdOfferInput,
          revObj.proxy as unknown as JsonLdOfferInput,
        ],
        true
      ),
      []
    );
    assert.equal(
      staticPageJsonLd(
        revObj.proxy as unknown as Parameters<typeof staticPageJsonLd>[0]
      )['@type'],
      'WebPage'
    );
    assert.equal(
      developersWebApiJsonLd(
        revObj.proxy as unknown as Parameters<typeof developersWebApiJsonLd>[0]
      )['@graph'].length,
      2
    );
    assert.equal(
      buildSummaryItemListNode(
        revObj.proxy as unknown as Parameters<
          typeof buildSummaryItemListNode
        >[0]
      ).numberOfItems,
      0
    );
    assert.equal(
      buildMerchantDetailJsonLd(
        revObj.proxy as unknown as MerchantDetailJsonLdInput
      )['@graph'].length,
      2
    );
  });

  it('skips throwing getters on objects and array slots while keeping valid siblings', () => {
    const throwingArray: string[] = [];
    Object.defineProperty(throwingArray, 0, {
      enumerable: true,
      get() {
        throw new Error('boom slot 0');
      },
    });
    throwingArray[1] = 'Safe Title | Rate.vn';
    assert.equal(fitTitle(throwingArray), 'Safe Title | Rate.vn');
    assert.equal(fitNamesTitle(throwingArray), 'Safe Title | Rate.vn');

    const throwingReview: Record<string, unknown> = { ...validReview() };
    Object.defineProperty(throwingReview, 'author_name', {
      enumerable: true,
      get() {
        throw new Error('boom author');
      },
    });
    const reviews = buildVerifiedReviewJsonLdNodes([
      throwingReview as JsonLdReviewInput,
      validReview({ author_name: 'Lan Tran' }),
    ]);
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0]!.author.name, 'Lan Tran');

    const throwingOffer: Record<string, unknown> = { ...validOffer() };
    Object.defineProperty(throwingOffer, 'price_current', {
      enumerable: true,
      get() {
        throw new Error('boom price');
      },
    });
    const offers = sanitizeJsonLdOffers(
      [throwingOffer as JsonLdOfferInput, validOffer()],
      true
    );
    assert.equal(offers.length, 1);
    assert.equal(offers[0]!.price, 18_990_000);
  });

  it('iterates huge sparse arrays without scanning holes', () => {
    const watch = createHoleWatch();

    const sparseStrings = new Array<string>(10_000_000);
    sparseStrings[0] = 'Sparse First';
    sparseStrings[9_999_999] = 'Sparse Last';
    const trackedStrings = watch.track(sparseStrings);

    assert.equal(fitTitle(trackedStrings, 40, 'en'), 'Sparse First');
    assert.equal(
      fitNamesTitle(trackedStrings, 60, 'en'),
      'Sparse First vs Sparse Last'
    );
    const site = siteJsonLd('en', 'Desc', trackedStrings);
    assert.deepEqual(site['@graph'][0]?.knowsAbout, [
      'Sparse First',
      'Sparse Last',
    ]);
    assert.deepEqual(
      productJsonLdImagesOrCard(trackedStrings, SHARE_IMAGE.url),
      ['Sparse First', 'Sparse Last']
    );
    const notes = buildProductNotesItemList(trackedStrings, 5);
    assert.equal(notes?.itemListElement.length, 2);

    const sparseCombo = new Array<string>(10_000_000);
    sparseCombo[0] = 'iphone-16-pro';
    sparseCombo[9_999_999] = 'airpods-pro-2';
    const trackedCombo = watch.track(sparseCombo);
    assert.match(
      buildOgTruthCardPath({ type: 'combo', items: trackedCombo }),
      /items=iphone-16-pro%2Cairpods-pro-2/
    );

    const sparseReviews = new Array<JsonLdReviewInput>(10_000_000);
    sparseReviews[5_000_000] = validReview({ author_name: 'Sparse Author' });
    const trackedReviews = watch.track(sparseReviews);
    const builtReviews = buildVerifiedReviewJsonLdNodes(trackedReviews, 3);
    assert.equal(builtReviews.length, 1);
    assert.equal(builtReviews[0]!.author.name, 'Sparse Author');

    const sparseSanitizedReviews = new Array<unknown>(10_000_000);
    sparseSanitizedReviews[7_000_000] = builtReviews[0]!;
    const trackedSanitizedReviews = watch.track(sparseSanitizedReviews);
    assert.equal(
      sanitizeVerifiedReviewJsonLdNodes(trackedSanitizedReviews, 3).length,
      1
    );

    const sparseOffers = new Array<JsonLdOfferInput>(10_000_000);
    sparseOffers[3_000_000] = validOffer({ price_current: 12_000_000 });
    const trackedOffers = watch.track(sparseOffers);
    const offers = sanitizeJsonLdOffers(trackedOffers, true, 5);
    assert.equal(offers.length, 1);
    assert.equal(offers[0]!.price, 12_000_000);

    const sparseFaq = new Array<FaqEntry>(10_000_000);
    sparseFaq[4_000_000] = { question: 'Q?', answer: 'A.' };
    const trackedFaq = watch.track(sparseFaq);
    const faqPage = staticPageJsonLd({
      type: 'FAQPage',
      path: '/faq',
      name: 'FAQ',
      description: 'Desc',
      locale: 'en',
      faq: trackedFaq,
    });
    assert.equal(faqPage['@type'], 'FAQPage');

    const sparseCrumbs = new Array<BreadcrumbListInputItem>(10_000_000);
    sparseCrumbs[8_000_000] = { name: 'Home', item: SITE_URL };
    const trackedCrumbs = watch.track(sparseCrumbs);
    assert.equal(
      buildBreadcrumbListNode(trackedCrumbs)?.itemListElement.length,
      1
    );

    const sparseSummary = new Array<SummaryItemListInputItem>(10_000_000);
    sparseSummary[6_000_000] = {
      name: 'Laptop',
      url: `${SITE_URL}/laptops/macbook-air`,
    };
    const trackedSummary = watch.track(sparseSummary);
    assert.equal(
      buildSummaryItemListNode({ name: 'List', items: trackedSummary })
        .numberOfItems,
      1
    );
    const sparseMerchantDoc = buildMerchantDetailJsonLd({
      id: 'sparse-shop',
      name: 'Sparse Shop',
      homeLabel: 'Home',
      merchantsLabel: 'Merchants',
      listings: trackedSummary,
    });
    assert.equal(sparseMerchantDoc['@graph'].length, 4);
    assert.equal(
      (sparseMerchantDoc['@graph'][3] as { numberOfItems: number })
        .numberOfItems,
      1
    );

    watch.assertNoHoleScan();
  });

  it('guards -0, NaN, and Infinity while enforcing the 5-star rating scale', () => {
    assert.equal(fitTitle(['Short'], Number.NaN), 'Short');
    assert.equal(fitTitle(['Short'], -0), '…');
    assert.equal(shortenName('MacBook Air', Number.POSITIVE_INFINITY), '…');
    assert.equal(fitNamesTitle(['MacBook Air'], Number.NaN), 'MacBook Air');
    assert.equal(cleanJsonLdText('Hello', -0), '');
    assert.equal(cleanJsonLdText('Hello', Number.NaN), '');

    assert.equal(isOgComboShippingPreset(-0), true);
    assert.equal(isOgComboShippingPreset(Number.NaN), false);
    assert.equal(isOgComboMinTrust(-0), true);
    assert.equal(isOgComboMinTrust(Number.POSITIVE_INFINITY), false);
    assert.equal(isOgComboMaxStores(-0), false);
    assert.equal(isOgComboMaxStores(Number.NaN), false);

    const comboPath = buildOgTruthCardPath({
      type: 'combo',
      items: ['iphone-16-pro', 'airpods-pro-2'],
      minTrust: -0,
      shippingVnd: -0,
    });
    assert.match(comboPath, /minTrust=0/);
    assert.match(comboPath, /shippingVnd=0/);
    assert.doesNotMatch(comboPath, /-0/);

    const reviews = buildVerifiedReviewJsonLdNodes([
      validReview({ rating_star: Number.NaN }),
      validReview({ rating_star: Number.POSITIVE_INFINITY }),
      validReview({ rating_star: 8.5 }),
      validReview({ rating_star: -0 }),
      validReview({ rating_star: 4.5 }),
    ]);
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0]!.reviewRating.ratingValue, 4.5);
    assert.equal(reviews[0]!.reviewRating.bestRating, 5);
    assert.equal(reviews[0]!.reviewRating.worstRating, 1);

    const offers = sanitizeJsonLdOffers(
      [
        validOffer({ price_current: -0 }),
        validOffer({ price_current: Number.NaN }),
        validOffer({ price_current: Number.POSITIVE_INFINITY }),
        validOffer({ price_current: 9_990_000 }),
      ],
      true,
      Number.NaN
    );
    assert.equal(offers.length, 1);
    assert.equal(Object.is(offers[0]!.price, -0), false);

    const merchant = buildMerchantDetailJsonLd({
      id: 'm1',
      name: 'Merchant 1',
      homeLabel: 'Home',
      merchantsLabel: 'Merchants',
      ratingStar: -0,
      totalReviews: -0,
    });
    const storeNode = merchant['@graph'].find(
      (n) => n['@type'] === 'OnlineStore'
    );
    assert.equal('aggregateRating' in (storeNode ?? {}), false);
  });

  it('sanitizes lone UTF-16 surrogates including truncation boundaries', () => {
    const emojiPair = '😀'; // 2 UTF-16 code units
    const atBoundary2000 = `${'a'.repeat(1999)}${emojiPair} tail`;
    const fittedBoundary = fitTitle([atBoundary2000], 40, 'en');
    assert.equal(LONE_SURROGATE_RE.test(fittedBoundary), false);

    const loneTitle = fitTitle(['MacBook\uD800 Pro \uDC00M4'], 40, 'en');
    assert.equal(loneTitle, 'MacBook Pro M4');
    assert.equal(LONE_SURROGATE_RE.test(loneTitle), false);

    const loneShort = shortenName(
      'Apple\uD800 MacBook \uDC00Pro 14 inch',
      20,
      'en'
    );
    assert.equal(LONE_SURROGATE_RE.test(loneShort), false);

    const loneDesc = fitDescription(`${'x'.repeat(159)}${emojiPair}`);
    assert.equal(LONE_SURROGATE_RE.test(loneDesc), false);

    const loneJsonLd = cleanJsonLdText(
      `${'a'.repeat(9)}${emojiPair}\uD800`,
      10
    );
    assert.equal(loneJsonLd, 'aaaaaaaaa');
    assert.equal(LONE_SURROGATE_RE.test(loneJsonLd), false);

    assert.equal(isValidOgSlug('iphone-16\uD800'), false);
    assert.equal(isValidOgVariantKey('256gb\uDC00'), false);
    assert.equal(parseOgVersusPair('iphone-16\uD800-vs-galaxy-s25'), null);
    assert.equal(safeExternalHttpUrl('https://example.com/\uD800'), null);
    assert.equal(normalizeOgLocale('en\uD800'), 'en');
    assert.equal(
      LONE_SURROGATE_RE.test(absoluteUrl('/laptops/macbook\uD800-pro')),
      false
    );
    assert.equal(
      LONE_SURROGATE_RE.test(pageOpenGraph('vi', '/laptops/\uD800').url),
      false
    );

    const img = buildOgTruthCardImage({
      type: 'deals',
      alt: `${'a'.repeat(159)}${emojiPair}\uD800`,
    });
    assert.equal(LONE_SURROGATE_RE.test(img.alt), false);
    assert.ok(img.alt.length <= 160);
  });

  it('keeps regex checks stateless across consecutive calls', () => {
    for (let i = 0; i < 5; i += 1) {
      assert.equal(isValidOgSlug('iphone-16-pro-max'), true);
      assert.equal(isValidOgVariantKey('256gb-titan'), true);
      assert.deepEqual(parseOgVersusPair('iphone-16-pro-vs-galaxy-s25-ultra'), [
        'iphone-16-pro',
        'galaxy-s25-ultra',
      ]);
      assert.equal(
        absoluteUrl('/smartphones/iphone-16-pro'),
        'https://rate.vn/smartphones/iphone-16-pro'
      );
      assert.equal(
        safeExternalHttpUrl('https://cellphones.com.vn/'),
        'https://cellphones.com.vn/'
      );
      assert.equal(isPhysicalProductCategory('smartphones'), true);
      assert.equal(isPhysicalProductCategory('cafes'), false);
      assert.equal(
        fitNamesTitle(
          [
            'Apple MacBook Pro 14 M4 16-core GPU 16GB',
            'Apple MacBook Pro 16 M4 16-core GPU 16GB',
          ],
          55,
          'en'
        ).includes('vs'),
        true
      );
    }
  });
});
