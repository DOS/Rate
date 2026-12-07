import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_RICH_SNIPPET_DIRECTIVES,
  SITE_URL,
  SUPPORTED_SEO_LOCALES,
  buildAggregateRatingJsonLd,
  buildBreadcrumbListNode,
  buildHreflangAlternates,
  buildMerchantDetailJsonLd,
  buildRobotsMetadata,
  buildVerifiedReviewJsonLdNodes,
  isPhysicalProductCategory,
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
      assert.deepEqual(SUPPORTED_SEO_LOCALES, ['vi', 'en', 'cs']);
      for (const locale of SUPPORTED_SEO_LOCALES) {
        const graph = siteJsonLd(locale, 'Independent price and review truth');
        assert.equal(graph['@context'], 'https://schema.org');
        const [org, web] = graph['@graph'];
        assert.equal(org!['@type'], 'Organization');
        assert.equal(org!['@id'], `${SITE_URL}/#organization`);
        assert.equal(org!.url, SITE_URL);
        assert.equal(org!.name, 'Rate.vn');

        assert.equal(web!['@type'], 'WebSite');
        assert.equal(web!['@id'], `${SITE_URL}/#website`);
        assert.equal(web!.url, SITE_URL);
        assert.equal(web!.name, 'Rate.vn');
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
      assert.deepEqual(faq.isPartOf, { '@id': `${SITE_URL}/#website` });
      assert.deepEqual(faq.publisher, { '@id': `${SITE_URL}/#organization` });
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
    it('emits vi, en, cs, and x-default canonical URLs without duplicate slashes', () => {
      const root = buildHreflangAlternates('/');
      assert.deepEqual(root, {
        canonical: SITE_URL,
        languages: {
          vi: SITE_URL,
          en: SITE_URL,
          cs: SITE_URL,
          'x-default': SITE_URL,
        },
      });

      const nested = buildHreflangAlternates('/smartphones///iphone-16-pro//');
      assert.deepEqual(nested, {
        canonical: `${SITE_URL}/smartphones/iphone-16-pro`,
        languages: {
          vi: `${SITE_URL}/smartphones/iphone-16-pro`,
          en: `${SITE_URL}/smartphones/iphone-16-pro`,
          cs: `${SITE_URL}/smartphones/iphone-16-pro`,
          'x-default': `${SITE_URL}/smartphones/iphone-16-pro`,
        },
      });

      const absoluteDup = buildHreflangAlternates(
        'https://rate.vn///deals//laptops/'
      );
      assert.equal(absoluteDup.canonical, `${SITE_URL}/deals/laptops`);
      assert.equal(
        absoluteDup.languages['x-default'],
        `${SITE_URL}/deals/laptops`
      );
    });

    it('strips lone surrogates and rejects external or traversal paths', () => {
      const withSurrogate = buildHreflangAlternates(
        '/smartphones/\uD800iphone'
      );
      assert.equal(withSurrogate.canonical, `${SITE_URL}/smartphones/iphone`);
      assert.equal(
        withSurrogate.languages.vi,
        `${SITE_URL}/smartphones/iphone`
      );
      assert.equal(
        withSurrogate.languages.en,
        `${SITE_URL}/smartphones/iphone`
      );
      assert.equal(
        withSurrogate.languages.cs,
        `${SITE_URL}/smartphones/iphone`
      );
      assert.equal(
        withSurrogate.languages['x-default'],
        `${SITE_URL}/smartphones/iphone`
      );

      for (const hostile of [
        'https://evil.example/smartphones',
        '//evil.example/smartphones',
        '/smartphones/../admin',
        '\\smartphones',
        'javascript:alert(1)',
        'https://user:pass@rate.vn/smartphones',
        'https://rate.vn:8443/smartphones',
      ]) {
        const res = buildHreflangAlternates(hostile);
        assert.equal(res.canonical, SITE_URL, `must reject ${hostile}`);
        assert.equal(res.languages['x-default'], SITE_URL);
      }

      assert.equal(buildHreflangAlternates(undefined).canonical, SITE_URL);
      assert.equal(buildHreflangAlternates(null as never).canonical, SITE_URL);
    });
  });
});
