import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import {
  DEFAULT_RICH_SNIPPET_DIRECTIVES,
  SITE_URL,
  SUPPORTED_SEO_LOCALES,
  buildAggregateRatingJsonLd,
  buildBreadcrumbListNode,
  buildCompareVersusWebPageNode,
  buildHreflangAlternates,
  buildMerchantDetailJsonLd,
  buildProductDetailJsonLd,
  buildRobotsMetadata,
  buildVerifiedReviewJsonLdNodes,
  computeOfferPriceValidUntil,
  isPhysicalProductCategory,
  normalizeCanonicalSiteUrl,
  resolveProductJsonLdIdentifiers,
  sanitizeJsonLdOffers,
  sanitizeVerifiedReviewJsonLdNodes,
  serializeJsonLd,
  siteJsonLd,
  staticPageJsonLd,
} from '../seo';

describe('SEO 2026 best practices (DOS/Rate#3284)', () => {
  describe('buildRobotsMetadata rich snippet and AI Overview directives', () => {
    it('enables full rich snippet directives by default for indexable pages', () => {
      const defaults = buildRobotsMetadata();
      assert.deepEqual(defaults, {
        index: true,
        follow: true,
        'max-snippet': -1,
        'max-image-preview': 'large',
        'max-video-preview': -1,
        googleBot: {
          index: true,
          follow: true,
          'max-snippet': -1,
          'max-image-preview': 'large',
          'max-video-preview': -1,
        },
      });
      assert.deepEqual(DEFAULT_RICH_SNIPPET_DIRECTIVES, {
        'max-snippet': -1,
        'max-image-preview': 'large',
        'max-video-preview': -1,
      });

      const explicitIndex = buildRobotsMetadata({ index: true });
      assert.deepEqual(explicitIndex, defaults);

      const noFollowIndexable = buildRobotsMetadata({
        index: true,
        follow: false,
      });
      assert.equal(noFollowIndexable.index, true);
      assert.equal(noFollowIndexable.follow, false);
      assert.equal(noFollowIndexable['max-snippet'], -1);
      assert.equal(noFollowIndexable['max-image-preview'], 'large');
      assert.equal(noFollowIndexable['max-video-preview'], -1);
      assert.equal(noFollowIndexable.googleBot?.follow, false);
    });

    it('preserves noindex and nofollow without rich snippet overrides', () => {
      assert.deepEqual(buildRobotsMetadata({ noIndex: true }), {
        index: false,
        follow: false,
      });
      assert.deepEqual(buildRobotsMetadata({ index: false }), {
        index: false,
        follow: false,
      });
      assert.deepEqual(buildRobotsMetadata({ index: false, follow: true }), {
        index: false,
        follow: true,
      });
      assert.deepEqual(buildRobotsMetadata({ noIndex: true, follow: true }), {
        index: false,
        follow: true,
      });
    });

    it('handles hostile, prototype-polluted, and revoked inputs safely', () => {
      const protoNoIndex = Object.create({ noIndex: true });
      assert.equal(buildRobotsMetadata(protoNoIndex).index, true);

      const throwingOpts = {};
      Object.defineProperty(throwingOpts, 'noIndex', {
        enumerable: true,
        get() {
          throw new Error('getter explosion');
        },
      });
      assert.equal(buildRobotsMetadata(throwingOpts).index, true);

      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      assert.equal(buildRobotsMetadata(proxy as never).index, true);
      assert.equal(buildRobotsMetadata(null as never).index, true);
    });
  });

  describe('serializeJsonLd XSS escaping and hostile input safety', () => {
    it('escapes HTML delimiters, ampersands, and Unicode line separators', () => {
      const lineSep = String.fromCharCode(0x2028);
      const paraSep = String.fromCharCode(0x2029);
      const payload = {
        '@context': 'https://schema.org',
        '@type': 'Product',
        name: `</script><script>alert("xss")</script> & <!-- --> ${lineSep}${paraSep}`,
      };
      const serialized = serializeJsonLd(payload);
      assert.doesNotMatch(serialized, /[<>&]/);
      assert.equal(serialized.includes(lineSep), false);
      assert.equal(serialized.includes(paraSep), false);
      assert.ok(serialized.includes('\\u003c/script\\u003e'));
      assert.ok(serialized.includes('\\u0026'));
      assert.ok(serialized.includes('\\u2028'));
      assert.ok(serialized.includes('\\u2029'));
      assert.deepEqual(JSON.parse(serialized), payload);
    });

    it('returns empty JSON object fallback on unserializable or hostile inputs', () => {
      const circular: Record<string, unknown> = { name: 'loop' };
      circular.self = circular;
      assert.equal(serializeJsonLd(circular), '{}');

      const throwingObj = {};
      Object.defineProperty(throwingObj, 'bad', {
        enumerable: true,
        get() {
          throw new Error('hostile getter');
        },
      });
      assert.equal(serializeJsonLd(throwingObj), '{}');

      const { proxy, revoke } = Proxy.revocable({ ok: true }, {});
      revoke();
      assert.equal(serializeJsonLd(proxy), '{}');

      assert.equal(serializeJsonLd(undefined), '{}');
      assert.equal(
        serializeJsonLd(() => 'fn'),
        '{}'
      );
      assert.equal(serializeJsonLd(Symbol('sym')), '{}');
      assert.equal(serializeJsonLd(BigInt(42)), '{}');
    });
  });

  describe('Structured Data invariants (Organization, WebSite, AggregateRating, FAQPage, BreadcrumbList)', () => {
    it('emits clear Organization and WebSite entity identity across supported locales', () => {
      assert.deepEqual(SUPPORTED_SEO_LOCALES, ['vi', 'en']);
      for (const locale of SUPPORTED_SEO_LOCALES) {
        const graph = siteJsonLd(locale, 'Independent price and review truth');
        assert.equal(graph['@context'], 'https://schema.org');
        const [org, web] = graph['@graph'];
        assert.equal(org!['@type'], 'Organization');
        assert.equal(org!['@id'], `${SITE_URL}/#organization`);
        assert.equal(org!.url, SITE_URL);
        assert.equal(org!.name, 'Rate');
        assert.equal(org!.description, 'Independent price and review truth');
        assert.deepEqual(org!.address, {
          '@type': 'PostalAddress',
          addressCountry: 'VN',
        });
        assert.deepEqual(org!.contactPoint, {
          '@type': 'ContactPoint',
          contactType: 'customer support',
          email: 'hi@rate.vn',
          url: `${SITE_URL}/contact-us`,
        });
        assert.ok(
          Array.isArray(org!.knowsAbout) && org!.knowsAbout.length >= 4,
          `${locale}: Organization knowsAbout must be populated`
        );

        assert.equal(web!['@type'], 'WebSite');
        assert.equal(web!['@id'], `${SITE_URL}/#website`);
        assert.notEqual(
          org!['@id'],
          web!['@id'],
          'Organization and WebSite must have distinct @id values'
        );
        assert.equal(web!.url, SITE_URL);
        assert.equal(web!.name, 'Rate');
        assert.equal(web!.inLanguage, locale);
        assert.deepEqual(web!.publisher, {
          '@id': `${SITE_URL}/#organization`,
        });
        assert.deepEqual(web!.potentialAction, {
          '@type': 'SearchAction',
          target: {
            '@type': 'EntryPoint',
            urlTemplate: `${SITE_URL}/inspect?q={search_term_string}`,
          },
          'query-input': 'required name=search_term_string',
        });
      }

      const emptyDescSite = siteJsonLd('en', '');
      const emptyDescOrg = emptyDescSite['@graph'][0] as Record<
        string,
        unknown
      >;
      assert.ok(
        typeof emptyDescOrg.description === 'string' &&
          emptyDescOrg.description.length > 20,
        'Organization description falls back to truthful non-empty copy when input is blank'
      );

      const fallback = siteJsonLd('fr', 'Fallback locale check');
      assert.equal(fallback['@graph'][1]!.inLanguage, 'vi');
    });

    it('enforces strict 5-star scale on AggregateRating and Review JSON-LD', () => {
      assert.deepEqual(buildAggregateRatingJsonLd(4.654, 128), {
        '@type': 'AggregateRating',
        ratingValue: 4.65,
        reviewCount: 128,
        bestRating: 5,
        worstRating: 1,
      });
      assert.equal(buildAggregateRatingJsonLd(0, 10), undefined);
      assert.equal(buildAggregateRatingJsonLd(0.5, 10), undefined);
      assert.equal(buildAggregateRatingJsonLd(-1, 10), undefined);
      assert.equal(buildAggregateRatingJsonLd(5.1, 10), undefined);
      assert.equal(buildAggregateRatingJsonLd(8.5, 10), undefined);
      assert.equal(buildAggregateRatingJsonLd(Number.NaN, 10), undefined);
      assert.equal(buildAggregateRatingJsonLd(4.5, 0), undefined);
      assert.equal(buildAggregateRatingJsonLd(4.5, -3), undefined);
      assert.equal(buildAggregateRatingJsonLd(4.5, 2.5), undefined);
      assert.equal(buildAggregateRatingJsonLd('4.5', 10), undefined);

      const merchantGraph = buildMerchantDetailJsonLd({
        id: 'shop-official',
        name: 'Official Flagship',
        homeLabel: 'Home',
        merchantsLabel: 'Merchants',
        ratingStar: 4.8,
        totalReviews: 42,
      });
      const storeNode = merchantGraph['@graph'].find(
        (n) => n['@type'] === 'OnlineStore'
      ) as {
        aggregateRating?: {
          bestRating: number;
          worstRating: number;
          ratingValue: number;
          reviewCount: number;
        };
      };
      assert.deepEqual(storeNode?.aggregateRating, {
        '@type': 'AggregateRating',
        ratingValue: 4.8,
        reviewCount: 42,
        bestRating: 5,
        worstRating: 1,
      });

      const reviews = buildVerifiedReviewJsonLdNodes([
        {
          include_in_rating: true,
          verdict: 'authentic',
          author_name: 'Minh',
          rating_star: 4.5,
          comment: 'Solid battery life and accurate price history.',
        },
        {
          include_in_rating: true,
          verdict: 'authentic',
          author_name: 'Out of range',
          rating_star: 9,
          comment: 'Should be rejected because rating exceeds 5.',
        },
      ]);
      assert.equal(reviews.length, 1);
      assert.equal(reviews[0]!.reviewRating.bestRating, 5);
      assert.equal(reviews[0]!.reviewRating.worstRating, 1);

      const sanitized = sanitizeVerifiedReviewJsonLdNodes([
        {
          '@type': 'Review',
          author: { '@type': 'Person', name: 'Bad Scale' },
          reviewRating: {
            '@type': 'Rating',
            ratingValue: 4,
            bestRating: 10,
            worstRating: 1,
          },
          reviewBody: 'Rejected because bestRating is not 5.',
        },
      ]);
      assert.equal(sanitized.length, 0);

      assert.equal(isPhysicalProductCategory('smartphones'), true);
      assert.equal(isPhysicalProductCategory('banks'), false);
      const physicalOffers = sanitizeJsonLdOffers(
        [
          {
            price_current: 15_990_000,
            currency: 'VND',
            availability: 'in_stock',
            platform: 'tiki',
            observed_at: new Date().toISOString(),
            url: 'https://tiki.vn/product-p123.html',
            merchant: { name: 'Tiki Trading' },
          },
        ],
        true
      );
      assert.equal(
        physicalOffers[0]?.itemCondition,
        'https://schema.org/NewCondition'
      );
    });

    it('builds valid BreadcrumbList and FAQPage JSON-LD nodes', () => {
      const breadcrumb = buildBreadcrumbListNode([
        { name: 'Home', item: SITE_URL },
        { name: 'Smartphones', item: `${SITE_URL}/smartphones` },
        { name: 'Untrusted', item: 'https://evil.example/smartphones' },
      ]);
      assert.deepEqual(breadcrumb, {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'Home', item: SITE_URL },
          {
            '@type': 'ListItem',
            position: 2,
            name: 'Smartphones',
            item: `${SITE_URL}/smartphones`,
          },
        ],
      });

      const faq = staticPageJsonLd({
        type: 'FAQPage',
        path: '/faq',
        name: 'FAQ',
        description: 'Common questions',
        locale: 'en',
        faq: [
          {
            question: 'How does Rate detect fake reviews?',
            answer: 'Multi-signal checks.',
          },
          { question: '', answer: 'Ignored empty question.' },
        ],
      });
      assert.equal(faq['@type'], 'FAQPage');
      assert.equal(faq['@id'], `${SITE_URL}/faq#webpage`);
      assert.equal(faq.inLanguage, 'en');
      assert.deepEqual(faq.isPartOf, {
        '@type': 'WebSite',
        '@id': `${SITE_URL}/#website`,
        name: 'Rate',
        url: SITE_URL,
      });
      assert.deepEqual(faq.publisher, {
        '@type': 'Organization',
        '@id': `${SITE_URL}/#organization`,
        name: 'Rate',
        url: SITE_URL,
      });
      assert.equal(faq.mainEntity?.length, 1);

      const emptyFaq = staticPageJsonLd({
        type: 'FAQPage',
        path: '/faq',
        name: 'FAQ',
        description: 'Common questions',
        locale: 'vi',
        faq: [],
      });
      assert.equal(emptyFaq['@type'], 'WebPage');
    });
  });

  describe('buildHreflangAlternates canonical and locale consistency', () => {
    it('emits clean canonical URLs without duplicate same-URL hreflang languages (DOS/Rate#765)', () => {
      const root = buildHreflangAlternates('/');
      assert.deepEqual(root, { canonical: SITE_URL });
      assert.equal(root.languages, undefined);
      assert.equal('languages' in root, false);

      const nested = buildHreflangAlternates('/smartphones///iphone-16-pro//');
      assert.deepEqual(nested, {
        canonical: `${SITE_URL}/smartphones/iphone-16-pro`,
      });
      assert.equal(nested.languages, undefined);
      assert.equal('languages' in nested, false);

      const absoluteDup = buildHreflangAlternates(
        'https://rate.vn///deals//laptops/'
      );
      assert.equal(absoluteDup.canonical, `${SITE_URL}/deals/laptops`);
      assert.equal(absoluteDup.languages, undefined);
      assert.equal('languages' in absoluteDup, false);

      const localePrefixed = buildHreflangAlternates('/en/businesses/');
      assert.deepEqual(localePrefixed, {
        canonical: `${SITE_URL}/businesses`,
      });
      assert.equal(localePrefixed.languages, undefined);
      assert.equal('languages' in localePrefixed, false);
    });

    it('strips lone surrogates and rejects external or traversal paths', () => {
      const withSurrogate = buildHreflangAlternates(
        '/smartphones/\uD800iphone'
      );
      assert.equal(withSurrogate.canonical, `${SITE_URL}/smartphones/iphone`);
      assert.equal(withSurrogate.languages, undefined);
      assert.equal('languages' in withSurrogate, false);

      for (const hostile of [
        'https://evil.example/smartphones',
        '//evil.example/smartphones',
        '/smartphones/../admin',
        '/smartphones/%2e%2e/admin',
        '\\smartphones',
        'javascript:alert(1)',
        'https://user:pass@rate.vn/smartphones',
        'https://rate.vn:8443/smartphones',
      ]) {
        const res = buildHreflangAlternates(hostile);
        assert.equal(res.canonical, SITE_URL, `must reject ${hostile}`);
        assert.equal(res.languages, undefined);
        assert.equal('languages' in res, false);
      }

      const fromUndefined = buildHreflangAlternates(undefined);
      assert.equal(fromUndefined.canonical, SITE_URL);
      assert.equal(fromUndefined.languages, undefined);
      assert.equal('languages' in fromUndefined, false);

      const fromNull = buildHreflangAlternates(null as never);
      assert.equal(fromNull.canonical, SITE_URL);
      assert.equal(fromNull.languages, undefined);
      assert.equal('languages' in fromNull, false);
    });

    it('guards all app/[locale]/**/page.tsx files against /en/ or /cs/ hreflang redirect leaks (DOS/Rate#3728)', () => {
      const localeAppDir = fileURLToPath(
        new URL('../../app/[locale]', import.meta.url)
      );
      const pageFiles: string[] = [];
      const walk = (dir: string) => {
        for (const entry of readdirSync(dir)) {
          const full = join(dir, entry);
          const stat = statSync(full);
          if (stat.isDirectory()) {
            walk(full);
          } else if (entry === 'page.tsx') {
            pageFiles.push(full);
          }
        }
      };
      walk(localeAppDir);
      assert.ok(
        pageFiles.length > 0,
        'must discover page.tsx files under app/[locale]'
      );

      const leakedPrefixRe =
        /(?:SITE_URL|rate\.vn)\}?\/(?:en|cs|\$\{[^}]*locale[^}]*\})\//i;
      for (const file of pageFiles) {
        const src = readFileSync(file, 'utf8');
        assert.equal(
          leakedPrefixRe.test(src),
          false,
          `${file} must not emit /en/, /cs/, or /\${locale}/ URL prefixes (cookie-only locale rule)`
        );
      }

      const requestsSrc = readFileSync(
        join(localeAppDir, 'requests/page.tsx'),
        'utf8'
      );
      assert.ok(
        requestsSrc.includes('buildHreflangAlternates'),
        'requests/page.tsx must use buildHreflangAlternates'
      );
      assert.ok(
        requestsSrc.includes('buildRobotsMetadata'),
        'requests/page.tsx must use buildRobotsMetadata'
      );
    });
  });

  describe('buildProductDetailJsonLd enrichment and 5-star invariants (DOS/Rate#3728)', () => {
    it('emits WebPage dateModified, SpeakableSpecification, sanitized sameAs, and strict 5-star rating', () => {
      const doc = buildProductDetailJsonLd({
        canonicalUrl: `${SITE_URL}/smartphones/iphone-16-pro-max`,
        locale: 'vi',
        name: 'iPhone 16 Pro Max',
        description: 'Verified prices and reviews for iPhone 16 Pro Max.',
        breadcrumbs: [
          { name: 'Home', item: SITE_URL },
          { name: 'Smartphones', item: `${SITE_URL}/smartphones` },
          {
            name: 'iPhone 16 Pro Max',
            item: `${SITE_URL}/smartphones/iphone-16-pro-max`,
          },
        ],
        updatedAtCandidates: [
          '1970-01-01T00:00:00.000Z',
          '2026-11-10T08:00:00.000Z',
          '2026-12-09T12:30:00.000Z',
          '2099-01-01T00:00:00.000Z',
          'foo 2026',
          'not-a-date',
        ],
        speakableSelectors: [
          'h1',
          '.rate-pdv-hero-score',
          '.rate-pdv-price-line',
          '<script>alert(1)</script>',
        ],
        sameAs: [
          'https://www.apple.com/iphone-16-pro/',
          'https://www.apple.com/iphone-16-pro/',
          'https://en.wikipedia.org/wiki/IPhone_16_Pro',
          'https://rate.vn/smartphones/iphone-16-pro-max',
          'https://rate.vn./smartphones/iphone-16-pro-max',
          'https://www.rate.vn./about-us',
          'https://www.rate.vn/about-us',
          'https://example.com:8443/non-standard-port',
          'http://1.2.3.4/raw-ip',
          'http://127.0.0.1/internal',
          'javascript:alert(1)',
        ],
        brand: 'Apple',
        category: 'Smartphones',
        ratingValue: 4.82,
        reviewCount: 42,
      });

      assert.equal(doc['@context'], 'https://schema.org');
      const graph = doc['@graph'] as Array<Record<string, unknown>>;
      const breadcrumb = graph.find((n) => n['@type'] === 'BreadcrumbList');
      const webPage = graph.find((n) => n['@type'] === 'WebPage');
      const product = graph.find((n) => n['@type'] === 'Product');

      assert.ok(breadcrumb, 'BreadcrumbList must be included');
      assert.ok(webPage, 'WebPage node must be included');
      assert.ok(product, 'Product node must be included');

      assert.equal(
        webPage['@id'],
        `${SITE_URL}/smartphones/iphone-16-pro-max#webpage`
      );
      assert.equal(webPage.inLanguage, 'vi');
      assert.equal(webPage.dateModified, '2026-12-09T12:30:00.000Z');
      assert.deepEqual(webPage.isPartOf, {
        '@type': 'WebSite',
        '@id': `${SITE_URL}/#website`,
        name: 'Rate',
        url: SITE_URL,
      });
      assert.deepEqual(webPage.publisher, {
        '@type': 'Organization',
        '@id': `${SITE_URL}/#organization`,
        name: 'Rate',
        url: SITE_URL,
      });
      assert.deepEqual(webPage.mainEntity, {
        '@id': `${SITE_URL}/smartphones/iphone-16-pro-max#product`,
      });
      assert.deepEqual(webPage.speakable, {
        '@type': 'SpeakableSpecification',
        cssSelector: ['h1', '.rate-pdv-hero-score', '.rate-pdv-price-line'],
      });

      assert.equal(
        product['@id'],
        `${SITE_URL}/smartphones/iphone-16-pro-max#product`
      );
      assert.deepEqual(product.sameAs, [
        'https://www.apple.com/iphone-16-pro/',
        'https://en.wikipedia.org/wiki/IPhone_16_Pro',
      ]);
      assert.deepEqual(product.aggregateRating, {
        '@type': 'AggregateRating',
        ratingValue: 4.82,
        reviewCount: 42,
        bestRating: 5,
        worstRating: 1,
      });
    });

    it('omits aggregateRating for zero reviews and strips non-5-star ratings on passed entityNode', () => {
      const zeroReviewDoc = buildProductDetailJsonLd({
        canonicalUrl: `${SITE_URL}/smartphones/unreviewed-phone`,
        name: 'Unreviewed Phone',
        ratingValue: 4.5,
        reviewCount: 0,
      });
      const zeroGraph = zeroReviewDoc['@graph'] as Array<
        Record<string, unknown>
      >;
      const zeroProduct = zeroGraph.find((n) => n['@type'] === 'Product')!;
      assert.equal(zeroProduct.aggregateRating, undefined);
      assert.equal(zeroProduct.sameAs, undefined);

      const zeroWebPage = zeroGraph.find((n) => n['@type'] === 'WebPage')!;
      assert.equal(zeroWebPage.dateModified, undefined);
      assert.deepEqual(zeroWebPage.speakable, {
        '@type': 'SpeakableSpecification',
        cssSelector: ['h1'],
      });

      const nonFiveStarDoc = buildProductDetailJsonLd({
        canonicalUrl: `${SITE_URL}/smartphones/bad-scale`,
        name: 'Bad Scale Phone',
        entityNode: {
          '@context': 'https://schema.org',
          '@type': 'Product',
          '@id': 'https://evil.example/hijack#id',
          name: 'Bad Scale Phone',
          url: `${SITE_URL}/smartphones/bad-scale`,
          aggregateRating: {
            '@type': 'AggregateRating',
            ratingValue: 8.6,
            reviewCount: 15,
            bestRating: 10,
            worstRating: 1,
          },
          review: [
            {
              '@type': 'Review',
              author: { '@type': 'Person', name: 'Bad Reviewer' },
              reviewRating: {
                '@type': 'Rating',
                ratingValue: 9,
                bestRating: 10,
                worstRating: 1,
              },
              reviewBody: 'Invalid 10-scale review.',
            },
          ],
          sameAs: ['https://example.com/official'],
        },
        sameAs: ['https://en.wikipedia.org/wiki/Example'],
      });
      const nonFiveGraph = nonFiveStarDoc['@graph'] as Array<
        Record<string, unknown>
      >;
      const badScaleProduct = nonFiveGraph.find(
        (n) => n['@type'] === 'Product'
      )!;
      assert.equal(
        badScaleProduct['@context'],
        undefined,
        'must strip nested @context from entityNode inside @graph'
      );
      assert.equal(
        badScaleProduct['@id'],
        `${SITE_URL}/smartphones/bad-scale#product`,
        'must reject off-origin entityNode @id'
      );
      assert.equal(
        badScaleProduct.aggregateRating,
        undefined,
        'must strip any aggregateRating violating the strict 5-star scale'
      );
      assert.equal(
        badScaleProduct.review,
        undefined,
        'must strip any review violating the strict 5-star scale'
      );
      assert.deepEqual(badScaleProduct.sameAs, [
        'https://example.com/official',
        'https://en.wikipedia.org/wiki/Example',
      ]);

      // Preserves ratingCount on Place/Organization nodes even when reviewCount is 0
      const placeDoc = buildProductDetailJsonLd({
        canonicalUrl: `${SITE_URL}/restaurants/pho-10`,
        name: 'Pho 10',
        entityNode: {
          '@type': 'Restaurant',
          '@id': `${SITE_URL}/restaurants/pho-10#webpage`,
          name: 'Pho 10',
          url: `${SITE_URL}/restaurants/pho-10`,
          aggregateRating: {
            '@type': 'AggregateRating',
            ratingValue: 4.7,
            reviewCount: 0,
            ratingCount: 18,
            bestRating: 5,
            worstRating: 1,
          },
        },
      });
      const placeGraph = placeDoc['@graph'] as Array<Record<string, unknown>>;
      const placeNode = placeGraph.find((n) => n['@type'] === 'Restaurant')!;
      assert.equal(
        placeNode['@id'],
        `${SITE_URL}/restaurants/pho-10#entity`,
        'must reject @id colliding with #webpage'
      );
      assert.deepEqual(placeNode.aggregateRating, {
        '@type': 'AggregateRating',
        ratingValue: 4.7,
        ratingCount: 18,
        bestRating: 5,
        worstRating: 1,
      });

      // Empty {} entityNode falls back cleanly to a typed Product node
      const emptyEntityDoc = buildProductDetailJsonLd({
        canonicalUrl: `${SITE_URL}/smartphones/fallback-product`,
        name: 'Fallback Product',
        entityNode: {},
        images: [
          'https://cdn.example.com/phone.webp',
          'https://user:pass@evil.example/x.png',
          {
            '@type': 'ImageObject',
            url: 'https://cdn.example.com/hero.png',
            get boom() {
              throw new Error('image getter');
            },
          },
        ],
      });
      const emptyEntityGraph = emptyEntityDoc['@graph'] as Array<
        Record<string, unknown>
      >;
      const fallbackProduct = emptyEntityGraph.find(
        (n) => n['@type'] === 'Product'
      )!;
      assert.ok(fallbackProduct, 'empty entityNode must fall back to Product');
      assert.deepEqual(fallbackProduct.image, [
        'https://cdn.example.com/phone.webp',
        {
          '@type': 'ImageObject',
          url: 'https://cdn.example.com/hero.png',
        },
      ]);
    });

    it('survives hostile inputs (revoked proxy, sparse arrays, throwing getters, lone surrogates)', () => {
      const { proxy: revoked, revoke } = Proxy.revocable({}, {});
      revoke();
      const sparseSameAs = new Array<string>(5);
      sparseSameAs[2] = 'https://www.samsung.com/vn/smartphones/';

      const throwingEntity = {
        '@type': 'Product',
        name: 'Safe \uD800 Product',
        get boom() {
          throw new Error('hostile getter');
        },
      };

      const doc = buildProductDetailJsonLd({
        canonicalUrl: '/smartphones/galaxy-s25',
        locale: 'en',
        name: 'Galaxy S25 \uD800',
        dateModified: revoked as unknown as Date,
        updatedAtCandidates: [revoked as unknown as string],
        speakableSelectors: ['<bad>'],
        sameAs: sparseSameAs,
        entityNode: throwingEntity as unknown as Record<string, unknown>,
      });

      const graph = doc['@graph'] as Array<Record<string, unknown>>;
      const webPage = graph.find((n) => n['@type'] === 'WebPage')!;
      const product = graph.find((n) => n['@type'] === 'Product')!;

      assert.equal(webPage.dateModified, undefined);
      assert.deepEqual(webPage.speakable, {
        '@type': 'SpeakableSpecification',
        cssSelector: ['h1'],
      });
      assert.deepEqual(product.sameAs, [
        'https://www.samsung.com/vn/smartphones/',
      ]);
      assert.equal(
        product.name,
        'Safe Product',
        'must strip lone surrogates from entityNode.name'
      );
      assert.equal(
        serializeJsonLd(doc).includes('</script>'),
        false,
        'serialized JSON-LD must remain XSS-safe'
      );
    });
  });

  describe('Product/Offer JSON-LD & Compare Versus enrichment (DOS/Rate#3748)', () => {
    it('emits verifiable sku and mpn strictly for entity_type === product without fabricating values', () => {
      assert.deepEqual(
        resolveProductJsonLdIdentifiers({
          entityType: 'product',
          slug: 'iphone-16-pro-max-256gb',
          modelKey: 'apple:iphone-16-pro-max:256gb',
          model: 'iPhone 16 Pro Max',
        }),
        { sku: 'iphone-16-pro-max-256gb' }
      );

      assert.deepEqual(
        resolveProductJsonLdIdentifiers({
          entityType: 'product',
          slug: 'samsung-galaxy-s24-ultra-256gb',
          model: 'SM-S928B',
          metadata: { sku: 'VN-SMS928B-256', mpn: 'SM-S928BZKCXXV' },
        }),
        { sku: 'VN-SMS928B-256', mpn: 'SM-S928BZKCXXV' }
      );

      assert.deepEqual(
        resolveProductJsonLdIdentifiers({
          entityType: 'product',
          slug: 'casper-jc-09iu36',
          model: 'JC-09IU36',
        }),
        { sku: 'casper-jc-09iu36', mpn: 'JC-09IU36' }
      );

      assert.deepEqual(
        resolveProductJsonLdIdentifiers({
          entityType: 'product',
          slug: 'sony-wh-1000xm5',
          model: 'WH-1000XM5',
          specifications: { custom_fields: { model_number: 'YY2954' } },
        }),
        { sku: 'sony-wh-1000xm5', mpn: 'YY2954' }
      );

      // Never emits sku or mpn for non-product entity types or missing entityType
      for (const nonProduct of [
        'place',
        'service',
        'organization',
        null,
        undefined,
      ]) {
        assert.deepEqual(
          resolveProductJsonLdIdentifiers({
            entityType: nonProduct,
            slug: 'pho-10-ly-quoc-su',
            model: 'SM-S928B',
            metadata: { sku: 'SKU-123', mpn: 'MPN-123' },
          }),
          {}
        );
      }

      // Rejects placeholder, UUID, URL, lowercase slugs, marketing names, and bare unit tokens
      for (const badModel of [
        'iPhone16',
        'iphone-16-pro-max',
        'iPhone-16',
        'Galaxy-S24',
        'AirPods-4',
        '16-inch',
      ]) {
        assert.deepEqual(
          resolveProductJsonLdIdentifiers({
            entityType: 'product',
            slug: 'unknown',
            model: badModel,
          }),
          {},
          `marketing/lowercase model "${badModel}" must not be inferred as MPN`
        );
      }

      // Accepts genuine uppercase manufacturer part numbers from model
      for (const goodModel of ['SM-S928B', 'JC-09IU36', 'A3296', 'MYWY3VN/A']) {
        assert.deepEqual(
          resolveProductJsonLdIdentifiers({
            entityType: 'product',
            slug: 'valid-sku',
            model: goodModel,
          }),
          { sku: 'valid-sku', mpn: goodModel },
          `uppercase part code "${goodModel}" should be accepted as MPN`
        );
      }

      assert.deepEqual(
        resolveProductJsonLdIdentifiers({
          entityType: 'product',
          slug: 'unknown',
          modelKey: 'apple:iphone-16:256gb',
          model: 'iPhone16',
          metadata: {
            sku: '550e8400-e29b-41d4-a716-446655440000',
            mpn: '256GB',
          },
          specifications: {
            custom_fields: {
              sku: 'n/a',
              mpn: '5G',
              part_number: 'https://example.com/mpn',
            },
          },
        }),
        {}
      );

      // Survives hostile objects, prototype-inherited keys, and revoked proxies
      const { proxy: revoked, revoke } = Proxy.revocable({}, {});
      revoke();
      assert.deepEqual(resolveProductJsonLdIdentifiers(revoked as never), {});

      const inherited = Object.create({
        entityType: 'product',
        slug: 'inherited-sku',
      });
      assert.deepEqual(resolveProductJsonLdIdentifiers(inherited), {});
    });

    it('derives deterministic UTC priceValidUntil (+30d) on Offer and AggregateOffer and omits expired dates', () => {
      const pinnedNowMs = Date.UTC(2026, 11, 13, 0, 0, 0);
      const fixedTs = '2026-12-01T10:30:00.000Z';
      const first = computeOfferPriceValidUntil(fixedTs, pinnedNowMs);
      const second = computeOfferPriceValidUntil(
        [
          '2026-11-15T00:00:00.000Z',
          fixedTs,
          '1999-01-01T00:00:00.000Z',
          '2099-01-01T00:00:00.000Z',
        ],
        pinnedNowMs
      );
      assert.equal(first, '2026-12-31');
      assert.equal(second, '2026-12-31');
      // Expired priceValidUntil (< today UTC) must be omitted to avoid Google snippet suppression
      assert.equal(
        computeOfferPriceValidUntil('2025-01-01T00:00:00.000Z', pinnedNowMs),
        undefined
      );
      assert.equal(
        computeOfferPriceValidUntil('2026-10-01T00:00:00.000Z', pinnedNowMs),
        undefined
      );
      assert.equal(computeOfferPriceValidUntil(null, pinnedNowMs), undefined);
      assert.equal(
        computeOfferPriceValidUntil(['not-a-date'], pinnedNowMs),
        undefined
      );

      const recentOfferTs = new Date(
        Date.now() - 2 * 24 * 60 * 60 * 1000
      ).toISOString();
      const expectedRecentValidUntil = new Date(
        Date.parse(recentOfferTs) + 30 * 24 * 60 * 60 * 1000
      )
        .toISOString()
        .slice(0, 10);
      const recentFallbackTs = new Date(
        Date.now() - 5 * 24 * 60 * 60 * 1000
      ).toISOString();
      const expectedFallbackValidUntil = new Date(
        Date.parse(recentFallbackTs) + 30 * 24 * 60 * 60 * 1000
      )
        .toISOString()
        .slice(0, 10);

      const offersWithTs = sanitizeJsonLdOffers(
        [
          {
            price_current: 28_990_000,
            currency: 'VND',
            availability: 'in_stock',
            platform: 'tgdd',
            observed_at: recentOfferTs,
            url: 'https://www.thegioididong.com/dtdd/iphone-16-pro-max',
            merchant: { name: 'The Gioi Di Dong' },
          },
          {
            price_current: 29_490_000,
            currency: 'VND',
            availability: 'in_stock',
            platform: 'cellphones',
            url: 'https://cellphones.com.vn/iphone-16-pro-max.html',
            merchant: { name: 'CellphoneS' },
          },
        ],
        true,
        5,
        recentFallbackTs
      );

      assert.equal(offersWithTs.length, 2);
      assert.equal(offersWithTs[0]!.priceValidUntil, expectedRecentValidUntil);
      assert.equal(
        offersWithTs[1]!.priceValidUntil,
        expectedFallbackValidUntil
      );
      // Never fabricates shipping or merchant return policies
      for (const offer of offersWithTs) {
        assert.equal('shippingDetails' in offer, false);
        assert.equal('hasMerchantReturnPolicy' in offer, false);
      }

      // Propagates deterministic priceValidUntil to ProductGroup variants and sanitizes variant sku/mpn
      const groupDoc = buildProductDetailJsonLd({
        canonicalUrl: `${SITE_URL}/smartphones/iphone-16-pro`,
        name: 'iPhone 16 Pro',
        dateModified: recentFallbackTs,
        defaultOfferPriceValidUntil: expectedFallbackValidUntil,
        entityNode: {
          '@type': 'ProductGroup',
          name: 'iPhone 16 Pro',
          sku: 'should-not-leak-on-group',
          mpn: 'SM-9999',
          hasVariant: [
            {
              '@type': 'Product',
              name: 'iPhone 16 Pro 256GB',
              sku: 'unknown',
              mpn: 'https://evil.example/mpn',
              offers: {
                '@type': 'AggregateOffer',
                priceCurrency: 'VND',
                lowPrice: 27_990_000,
                highPrice: 29_990_000,
                offerCount: 3,
                availability: 'https://schema.org/InStock',
              },
            },
            {
              '@type': 'Product',
              name: 'iPhone 16 Pro 512GB',
              sku: 'apple:iphone-16-pro:512gb',
              mpn: 'MYWY3VN/A',
              offers: [
                {
                  '@type': 'Offer',
                  priceCurrency: 'VND',
                  price: 32_990_000,
                  priceValidUntil: '2024-05-01',
                },
              ],
            },
          ],
        },
      });
      const groupNode = (
        groupDoc['@graph'] as Array<Record<string, unknown>>
      ).find((n) => n['@type'] === 'ProductGroup')!;
      assert.equal(groupNode.sku, undefined);
      assert.equal(groupNode.mpn, undefined);
      const variants = groupNode.hasVariant as Array<Record<string, unknown>>;
      const variant0 = variants[0]!;
      assert.equal(variant0.sku, undefined);
      assert.equal(variant0.mpn, undefined);
      const variantOffer0 = variant0.offers as Record<string, unknown>;
      assert.equal(variantOffer0.priceValidUntil, expectedFallbackValidUntil);
      const variant1 = variants[1]!;
      assert.equal(variant1.sku, 'apple:iphone-16-pro:512gb');
      assert.equal(variant1.mpn, 'MYWY3VN/A');
      const variantOfferList = variant1.offers as Array<
        Record<string, unknown>
      >;
      assert.equal(
        variantOfferList[0]!.priceValidUntil,
        expectedFallbackValidUntil
      );

      // Sanitizes sku/mpn, strips invalid/past priceValidUntil, handles Offer[], and survives cyclic/hostile offers
      const cyclicAgg: Record<string, unknown> = {
        '@type': 'AggregateOffer',
        priceCurrency: 'VND',
        lowPrice: 24_990_000,
        highPrice: 26_990_000,
        offerCount: 4,
        priceValidUntil: '2026-02-31',
      };
      cyclicAgg.offers = [cyclicAgg];

      const prodDoc = buildProductDetailJsonLd({
        canonicalUrl: `${SITE_URL}/smartphones/galaxy-s24-ultra`,
        name: 'Galaxy S24 Ultra',
        dateModified: recentFallbackTs,
        defaultOfferPriceValidUntil: expectedFallbackValidUntil,
        entityNode: {
          '@type': 'Product',
          name: 'Galaxy S24 Ultra',
          sku: 'galaxy-s24-ultra',
          mpn: 'SM-S928B',
          offers: cyclicAgg,
        },
      });
      const prodNode = (
        prodDoc['@graph'] as Array<Record<string, unknown>>
      ).find((n) => n['@type'] === 'Product')!;
      assert.equal(prodNode.sku, 'galaxy-s24-ultra');
      assert.equal(prodNode.mpn, 'SM-S928B');
      assert.equal(
        (prodNode.offers as Record<string, unknown>).priceValidUntil,
        expectedFallbackValidUntil
      );
      assert.equal(
        (prodNode.offers as Record<string, unknown>).offers,
        undefined,
        'cyclic AggregateOffer child must be dropped without stack overflow'
      );

      // Direct Offer[] array on Product.offers and revoked Proxy offers deletion
      const { proxy: revokedOffers, revoke: revokeOffers } = Proxy.revocable(
        {},
        {}
      );
      revokeOffers();
      const revokedOffersDoc = buildProductDetailJsonLd({
        canonicalUrl: `${SITE_URL}/smartphones/revoked-offers`,
        name: 'Revoked Offers Phone',
        entityNode: {
          '@type': 'Product',
          name: 'Revoked Offers Phone',
          offers: revokedOffers,
        },
      });
      const revokedNode = (
        revokedOffersDoc['@graph'] as Array<Record<string, unknown>>
      ).find((n) => n['@type'] === 'Product')!;
      assert.equal(revokedNode.offers, undefined);
      assert.notEqual(serializeJsonLd(revokedOffersDoc), '{}');

      const offerArrayDoc = buildProductDetailJsonLd({
        canonicalUrl: `${SITE_URL}/smartphones/offer-array-phone`,
        name: 'Offer Array Phone',
        defaultOfferPriceValidUntil: expectedFallbackValidUntil,
        entityNode: {
          '@type': 'Product',
          name: 'Offer Array Phone',
          offers: [
            {
              '@type': 'Offer',
              priceCurrency: 'VND',
              price: 19_990_000,
              priceValidUntil: '2024-01-01',
            },
          ],
        },
      });
      const offerArrayNode = (
        offerArrayDoc['@graph'] as Array<Record<string, unknown>>
      ).find((n) => n['@type'] === 'Product')!;
      const normalizedOfferArr = offerArrayNode.offers as Array<
        Record<string, unknown>
      >;
      assert.equal(normalizedOfferArr.length, 1);
      assert.equal(
        normalizedOfferArr[0]!.priceValidUntil,
        expectedFallbackValidUntil
      );
    });

    it('normalizes canonical cookie-only URLs and builds Compare Versus WebPage nodes', () => {
      assert.equal(
        normalizeCanonicalSiteUrl(
          'https://rate.vn/en/smartphones/iphone-16-pro-max'
        ),
        'https://rate.vn/smartphones/iphone-16-pro-max'
      );
      assert.equal(
        normalizeCanonicalSiteUrl(
          'https://rate.vn/en/cs/vi/compare/iphone-16-vs-galaxy-s25/'
        ),
        'https://rate.vn/compare/iphone-16-vs-galaxy-s25'
      );
      assert.equal(
        normalizeCanonicalSiteUrl('/english-centers/ila-vietnam'),
        'https://rate.vn/english-centers/ila-vietnam'
      );

      const webPage = buildCompareVersusWebPageNode({
        canonicalPath: '/en/compare/iphone-16-pro-max-vs-samsung-galaxy-s25',
        name: 'iPhone 16 Pro Max vs Samsung Galaxy S25',
        description: 'Side-by-side price and verified review comparison.',
        locale: 'en',
        mainEntityId:
          'https://rate.vn/cs/compare/iphone-16-pro-max-vs-samsung-galaxy-s25#itemlist',
      });
      assert.deepEqual(webPage, {
        '@type': 'WebPage',
        '@id':
          'https://rate.vn/compare/iphone-16-pro-max-vs-samsung-galaxy-s25#webpage',
        url: 'https://rate.vn/compare/iphone-16-pro-max-vs-samsung-galaxy-s25',
        name: 'iPhone 16 Pro Max vs Samsung Galaxy S25',
        description: 'Side-by-side price and verified review comparison.',
        inLanguage: 'en',
        isPartOf: {
          '@type': 'WebSite',
          '@id': `${SITE_URL}/#website`,
          name: 'Rate',
          url: SITE_URL,
        },
        publisher: {
          '@type': 'Organization',
          '@id': `${SITE_URL}/#organization`,
          name: 'Rate',
          url: SITE_URL,
        },
        breadcrumb: {
          '@id':
            'https://rate.vn/compare/iphone-16-pro-max-vs-samsung-galaxy-s25#breadcrumb',
        },
        mainEntity: {
          '@id':
            'https://rate.vn/compare/iphone-16-pro-max-vs-samsung-galaxy-s25#itemlist',
        },
      });
    });

    it('emits validated SpeakableSpecification on staticPageJsonLd only when non-empty safe selectors are provided (#3763)', () => {
      const withoutSpeakable = staticPageJsonLd({
        type: 'FAQPage',
        path: '/faq',
        name: 'FAQ',
        description: 'Frequently asked questions',
        locale: 'vi',
        faq: [{ question: 'Q1', answer: 'A1' }],
      });
      assert.equal('speakable' in withoutSpeakable, false);

      const withValidSpeakable = staticPageJsonLd({
        type: 'FAQPage',
        path: '/faq',
        name: 'FAQ',
        description: 'Frequently asked questions',
        locale: 'en',
        faq: [{ question: 'Q1', answer: 'A1' }],
        speakableSelectors: [
          'h1',
          '.rate-faq-question',
          '.rate-faq-answer',
          '.rate-faq-question',
          '<script>alert(1)</script>',
          'div > span',
          '   ',
        ],
      });
      assert.deepEqual(withValidSpeakable.speakable, {
        '@type': 'SpeakableSpecification',
        cssSelector: ['h1', '.rate-faq-question', '.rate-faq-answer'],
      });

      for (const badSelectors of [
        [],
        null,
        [
          '<bad>',
          'div > p',
          '   ',
          'x'.repeat(121),
          '.',
          '#',
          ',',
          '---',
          '[]',
          '[[[',
          '"""',
          '===',
          '123',
          '.123',
          'h1,',
          ',h1',
          'h1\u0000',
          '.rate-\uD800faq',
        ],
      ] as const) {
        const doc = staticPageJsonLd({
          type: 'FAQPage',
          path: '/faq',
          name: 'FAQ',
          description: 'Frequently asked questions',
          locale: 'en',
          faq: [{ question: 'Q1', answer: 'A1' }],
          speakableSelectors: badSelectors,
        });
        assert.equal(
          'speakable' in doc,
          false,
          `Expected speakable to be omitted for ${JSON.stringify(badSelectors)}`
        );
      }

      // Prototype-inherited speakableSelectors and throwing getters must be ignored.
      const inheritedInput = Object.assign(
        Object.create({ speakableSelectors: ['h1'] }),
        {
          type: 'WebPage' as const,
          path: '/about-us',
          name: 'About',
          description: 'About Rate',
          locale: 'vi',
        }
      );
      assert.equal('speakable' in staticPageJsonLd(inheritedInput), false);

      const throwingInput = {
        type: 'WebPage' as const,
        path: '/about-us',
        name: 'About',
        description: 'About Rate',
        locale: 'vi',
      };
      Object.defineProperty(throwingInput, 'speakableSelectors', {
        enumerable: true,
        get() {
          throw new Error('boom-speakable');
        },
      });
      assert.equal('speakable' in staticPageJsonLd(throwingInput), false);

      // Sparse arrays and revoked Proxies must never throw or leak invalid entries.
      const sparseSelectors: string[] = [];
      sparseSelectors[3] = '.rate-faq-answer';
      const sparseDoc = staticPageJsonLd({
        type: 'FAQPage',
        path: '/faq',
        name: 'FAQ',
        description: 'Frequently asked questions',
        locale: 'vi',
        faq: [{ question: 'Q1', answer: 'A1' }],
        speakableSelectors: sparseSelectors,
      });
      assert.deepEqual(sparseDoc.speakable, {
        '@type': 'SpeakableSpecification',
        cssSelector: ['.rate-faq-answer'],
      });

      const { proxy: revokedStatic, revoke: revokeStatic } = Proxy.revocable(
        {
          type: 'FAQPage' as const,
          path: '/faq',
          name: 'FAQ',
          description: 'FAQ',
          locale: 'vi',
          speakableSelectors: ['h1'],
        },
        {}
      );
      revokeStatic();
      assert.doesNotThrow(() => staticPageJsonLd(revokedStatic));
      assert.equal('speakable' in staticPageJsonLd(revokedStatic), false);
    });

    it('enriches buildMerchantDetailJsonLd OnlineStore with strictly validated HTTPS logo/image without LocalBusiness-only currenciesAccepted (#3763)', () => {
      // Absent logoUrl/imageUrl: omits logo/image and LocalBusiness-only currenciesAccepted.
      const plainDoc = buildMerchantDetailJsonLd({
        id: 'merchant-no-logo',
        name: 'Plain Merchant',
        homeLabel: 'Home',
        merchantsLabel: 'Merchants',
      });
      const plainStore = plainDoc['@graph'].find(
        (n) => n['@type'] === 'OnlineStore'
      ) as Record<string, unknown>;
      assert.equal(plainStore.areaServed, 'VN');
      assert.equal('currenciesAccepted' in plainStore, false);
      assert.equal('logo' in plainStore, false);
      assert.equal('image' in plainStore, false);

      // Valid HTTPS logoUrl only: populates both logo and image.
      const logoOnlyDoc = buildMerchantDetailJsonLd({
        id: 'merchant-logo-only',
        name: 'Logo Merchant',
        homeLabel: 'Home',
        merchantsLabel: 'Merchants',
        logoUrl: 'https://cdn.example.vn/stores/logo.png',
      });
      const logoOnlyStore = logoOnlyDoc['@graph'].find(
        (n) => n['@type'] === 'OnlineStore'
      ) as Record<string, unknown>;
      assert.equal(logoOnlyStore.areaServed, 'VN');
      assert.equal('currenciesAccepted' in logoOnlyStore, false);
      assert.equal(
        logoOnlyStore.logo,
        'https://cdn.example.vn/stores/logo.png'
      );
      assert.equal(
        logoOnlyStore.image,
        'https://cdn.example.vn/stores/logo.png'
      );

      // Valid HTTPS imageUrl only: populates image without fabricating logo.
      const imageOnlyDoc = buildMerchantDetailJsonLd({
        id: 'merchant-image-only',
        name: 'Image Merchant',
        homeLabel: 'Home',
        merchantsLabel: 'Merchants',
        imageUrl: 'https://cdn.example.vn/stores/hero.webp',
      });
      const imageOnlyStore = imageOnlyDoc['@graph'].find(
        (n) => n['@type'] === 'OnlineStore'
      ) as Record<string, unknown>;
      assert.equal('logo' in imageOnlyStore, false);
      assert.equal(
        imageOnlyStore.image,
        'https://cdn.example.vn/stores/hero.webp'
      );

      // Both valid logoUrl and imageUrl: preserves distinct values.
      const bothDoc = buildMerchantDetailJsonLd({
        id: 'merchant-both',
        name: 'Both Merchant',
        homeLabel: 'Home',
        merchantsLabel: 'Merchants',
        logoUrl: 'https://rate.vn/img/merchant-logo.png',
        imageUrl: 'https://cdn.example.vn/stores/cover.jpg',
      });
      const bothStore = bothDoc['@graph'].find(
        (n) => n['@type'] === 'OnlineStore'
      ) as Record<string, unknown>;
      assert.equal(bothStore.logo, 'https://rate.vn/img/merchant-logo.png');
      assert.equal(bothStore.image, 'https://cdn.example.vn/stores/cover.jpg');

      // Explicit invalid imageUrl is rejected and omitted even when logoUrl is valid,
      // while empty/whitespace-only imageUrl is treated as absent and falls back to logoUrl.
      const badImageDoc = buildMerchantDetailJsonLd({
        id: 'merchant-bad-img',
        name: 'Bad Image Merchant',
        homeLabel: 'Home',
        merchantsLabel: 'Merchants',
        logoUrl: 'https://cdn.example.vn/stores/logo.png',
        imageUrl: 'javascript:alert(1)',
      });
      const badImageStore = badImageDoc['@graph'].find(
        (n) => n['@type'] === 'OnlineStore'
      ) as Record<string, unknown>;
      assert.equal(
        badImageStore.logo,
        'https://cdn.example.vn/stores/logo.png'
      );
      assert.equal('image' in badImageStore, false);

      for (const blankImage of ['', '   ']) {
        const blankImgDoc = buildMerchantDetailJsonLd({
          id: 'merchant-blank-img',
          name: 'Blank Image Merchant',
          homeLabel: 'Home',
          merchantsLabel: 'Merchants',
          logoUrl: 'https://cdn.example.vn/stores/logo.png',
          imageUrl: blankImage,
        });
        const blankImgStore = blankImgDoc['@graph'].find(
          (n) => n['@type'] === 'OnlineStore'
        ) as Record<string, unknown>;
        assert.equal(
          blankImgStore.logo,
          'https://cdn.example.vn/stores/logo.png'
        );
        assert.equal(
          blankImgStore.image,
          'https://cdn.example.vn/stores/logo.png'
        );
      }

      // Rejects HTTP, relative, protocol-relative, private IPs, credentials, ports, control chars, lone surrogates, overlong URLs.
      for (const unsafe of [
        'http://cdn.example.vn/logo.png',
        '/img/logo.png',
        '//cdn.example.vn/logo.png',
        'javascript:alert(1)',
        'data:image/png;base64,AAAA',
        'https://localhost/logo.png',
        'https://127.0.0.1/logo.png',
        'https://10.0.0.1/logo.png',
        'https://192.168.1.1/logo.png',
        'https://169.254.169.254/logo.png',
        'https://8.8.8.8/logo.png',
        'https://[::1]/logo.png',
        'https://user:pass@cdn.example.vn/logo.png',
        'https://cdn.example.vn:8443/logo.png',
        'https://cdn.example.vn/logo\u0000.png',
        'https://cdn.example.vn/logo\uD800.png',
        `https://cdn.example.vn/${'a'.repeat(500)}.png`,
        `https://cdn.example.vn/${'ế'.repeat(60)}.png`,
      ]) {
        const doc = buildMerchantDetailJsonLd({
          id: 'merchant-unsafe',
          name: 'Unsafe Merchant',
          homeLabel: 'Home',
          merchantsLabel: 'Merchants',
          logoUrl: unsafe,
          imageUrl: unsafe,
        });
        const store = doc['@graph'].find(
          (n) => n['@type'] === 'OnlineStore'
        ) as Record<string, unknown>;
        assert.equal(
          'logo' in store,
          false,
          `Expected unsafe logoUrl ${JSON.stringify(unsafe)} to be omitted`
        );
        assert.equal(
          'image' in store,
          false,
          `Expected unsafe imageUrl ${JSON.stringify(unsafe)} to be omitted`
        );
      }

      // Prototype-inherited logoUrl/imageUrl and throwing getters must be ignored.
      const protoInput = Object.assign(
        Object.create({
          logoUrl: 'https://inherited.example/logo.png',
          imageUrl: 'https://inherited.example/image.png',
        }),
        {
          id: 'merchant-proto',
          name: 'Proto Merchant',
          homeLabel: 'Home',
          merchantsLabel: 'Merchants',
        }
      );
      const protoStore = buildMerchantDetailJsonLd(protoInput)['@graph'].find(
        (n) => n['@type'] === 'OnlineStore'
      ) as Record<string, unknown>;
      assert.equal('logo' in protoStore, false);
      assert.equal('image' in protoStore, false);

      const getterInput: Record<string, unknown> = {
        id: 'merchant-getter',
        name: 'Getter Merchant',
        homeLabel: 'Home',
        merchantsLabel: 'Merchants',
      };
      Object.defineProperty(getterInput, 'logoUrl', {
        enumerable: true,
        get() {
          throw new Error('boom-logo');
        },
      });
      Object.defineProperty(getterInput, 'imageUrl', {
        enumerable: true,
        get() {
          throw new Error('boom-image');
        },
      });
      const getterStore = buildMerchantDetailJsonLd(getterInput as never)[
        '@graph'
      ].find((n) => n['@type'] === 'OnlineStore') as Record<string, unknown>;
      assert.equal('logo' in getterStore, false);
      assert.equal('image' in getterStore, false);
      assert.equal(getterStore.areaServed, 'VN');
      assert.equal('currenciesAccepted' in getterStore, false);

      const { proxy: revokedMerchant, revoke: revokeMerchant } =
        Proxy.revocable(
          {
            id: 'merchant-revoked',
            name: 'Revoked Merchant',
            homeLabel: 'Home',
            merchantsLabel: 'Merchants',
            logoUrl: 'https://cdn.example.vn/stores/logo.png',
          },
          {}
        );
      revokeMerchant();
      assert.doesNotThrow(() => buildMerchantDetailJsonLd(revokedMerchant));
    });
  });
});
