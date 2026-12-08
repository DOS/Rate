import assert from 'node:assert/strict';
import Module from 'node:module';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import {
  extractSafeAuthErrorMessage,
  sanitizeAuthEmail,
  sanitizeAuthFullName,
  sanitizeAuthOtp,
  sanitizeAuthRedirectTarget,
} from '../RateAuthPortal';
import {
  sanitizePlaceBranchHref,
  sanitizePlaceBranchSlug,
  sanitizePlaceBranches,
  sanitizePlaceCategorySlug,
  sanitizePlaceLocale,
  sanitizePlaceSectionCoordinates,
  sanitizePlaceSectionPhone,
  sanitizePlaceSectionText,
  sanitizePlaceSectionWebsiteUrl,
} from '../../product/PlaceDetailsSection';

function createRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeThrowingGetterObject(key: string): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  Object.defineProperty(obj, key, {
    enumerable: true,
    get() {
      throw new Error(`hostile getter for ${key}`);
    },
  });
  return obj;
}

describe('RateAuthPortal runtime guards', () => {
  it('blocks open-redirect payloads and preserves safe internal redirect targets', () => {
    const blockedPayloads: unknown[] = [
      null,
      undefined,
      123,
      {},
      '',
      '   ',
      '//evil.com',
      '//evil.com/login',
      '/\\evil.com',
      '/account\\evil.com',
      'https://evil.com',
      'http://evil.com/path',
      'javascript:alert(1)',
      'data:text/html,<script>1</script>',
      '/.//evil.com',
      '/a/..//evil.com',
      '/%5cevil.com',
      '/%2fevil.com',
      '/account with spaces',
      '/account\u00A0next',
      `/${'a'.repeat(512)}`,
    ];

    for (const payload of blockedPayloads) {
      assert.equal(
        sanitizeAuthRedirectTarget(payload),
        '/',
        `expected blocked redirect target for ${String(payload)}`
      );
    }

    assert.equal(sanitizeAuthRedirectTarget('/account'), '/account');
    assert.equal(
      sanitizeAuthRedirectTarget('/watchlist?sort=price#alerts'),
      '/watchlist?sort=price#alerts'
    );
    // Lone surrogates are stripped BEFORE control chars so \uD800\u0000\uDC00
    // cannot coalesce into a surrogate pair.
    assert.equal(
      sanitizeAuthRedirectTarget('\uD800\u0000\uDC00/account'),
      '/account'
    );
    assert.equal(
      sanitizeAuthRedirectTarget('/account/\uD800\u0000\u0007\uDC00profile'),
      '/account/profile'
    );
    assert.equal(
      sanitizeAuthRedirectTarget('\u0000\u0001/smartphones?page=2'),
      '/smartphones?page=2'
    );
  });

  it('sanitizes auth email, full name, and OTP inputs safely', () => {
    assert.equal(sanitizeAuthEmail(null), '');
    assert.equal(sanitizeAuthEmail(42), '');
    assert.equal(
      sanitizeAuthEmail('  \uD800\u0000\uDC00user@rate.vn\u0007  '),
      'user@rate.vn'
    );
    const longEmojiEmail = `${'a'.repeat(253)}\uD83D\uDE00@rate.vn`;
    const boundedEmail = sanitizeAuthEmail(longEmojiEmail);
    assert.equal(boundedEmail.length, 253);

    assert.equal(
      sanitizeAuthFullName('  \uD800\u0000\uDC00Alice\u0000\u0007  Nguyen  '),
      'Alice Nguyen'
    );
    assert.equal(sanitizeAuthFullName('   ', '  bob@rate.vn  '), 'bob');
    assert.equal(sanitizeAuthFullName(null, null), '');
    const longEmojiName = `${'A'.repeat(119)}\uD83D\uDE00Z`;
    assert.equal(sanitizeAuthFullName(longEmojiName).length, 119);

    assert.equal(sanitizeAuthOtp(null), '');
    assert.equal(sanitizeAuthOtp('12\uD800\u0000\uDC0034 56-ab'), '123456');
    assert.equal(sanitizeAuthOtp('123456789012'), '12345678');
  });

  it('extracts safe error messages without crashing on hostile error objects', () => {
    assert.equal(
      extractSafeAuthErrorMessage(new Error('Invalid credentials'), 'Fallback'),
      'Invalid credentials'
    );
    assert.equal(
      extractSafeAuthErrorMessage(
        { message: '\uD800\u0000\uDC00Rate\u0000\u0007 limit' },
        'Fallback'
      ),
      'Rate limit'
    );
    assert.equal(
      extractSafeAuthErrorMessage(createRevokedProxy({ message: 'x' }), 'Safe'),
      'Safe'
    );
    assert.equal(
      extractSafeAuthErrorMessage(
        makeThrowingGetterObject('message'),
        'Safe fallback'
      ),
      'Safe fallback'
    );
    const protoOnly = Object.create({ message: 'leaked proto message' });
    assert.equal(
      extractSafeAuthErrorMessage(protoOnly, 'Safe fallback'),
      'Safe fallback'
    );
    const longMsg = `${'x'.repeat(299)}\uD83D\uDE00tail`;
    const extracted = extractSafeAuthErrorMessage(longMsg, 'Fallback');
    assert.equal(extracted.length, 299);
  });
});

describe('PlaceDetailsSection runtime guards', () => {
  it('guards locale, categorySlug, and text fields against hostile inputs', () => {
    assert.equal(sanitizePlaceLocale(null), 'vi');
    assert.equal(sanitizePlaceLocale(123), 'vi');
    assert.equal(sanitizePlaceLocale('en'), 'en');
    assert.equal(sanitizePlaceLocale('en-US'), 'en');
    assert.equal(sanitizePlaceLocale('cs'), 'cs');
    assert.equal(sanitizePlaceLocale('\uD800\u0000\uDC00en'), 'en');
    assert.equal(sanitizePlaceLocale('fr'), 'vi');

    assert.equal(sanitizePlaceCategorySlug('restaurants'), 'restaurants');
    assert.equal(sanitizePlaceCategorySlug('__proto__'), '');
    assert.equal(sanitizePlaceCategorySlug('constructor'), '');
    assert.equal(sanitizePlaceCategorySlug('prototype'), '');
    assert.equal(sanitizePlaceCategorySlug('../admin'), '');
    assert.equal(sanitizePlaceCategorySlug(null), '');

    assert.equal(
      sanitizePlaceSectionText('\uD800\u0000\u0007\uDC00Pho Thin  13 Lo Duc'),
      'Pho Thin 13 Lo Duc'
    );
    assert.equal(sanitizePlaceSectionText('\uD800\u0000\uDC00'), null);
    assert.equal(
      sanitizePlaceSectionText(`${'a'.repeat(9)}\uD83D\uDE00z`, 10),
      'a'.repeat(9)
    );
  });

  it('validates external URLs, phone links, and coordinates strictly', () => {
    const validSite = sanitizePlaceSectionWebsiteUrl(
      'https://pho-thin.vn/menu'
    );
    assert.ok(validSite);
    assert.equal(new URL(validSite).origin, 'https://pho-thin.vn');

    for (const badUrl of [
      null,
      '',
      'javascript:alert(1)',
      'data:text/html,<script>1</script>',
      'https://user:pass@rate.vn/place',
      'https://rate.vn:8443/place',
      'http://localhost/place',
      'http://127.0.0.1/place',
      'https://internal.local/place',
      'https://rate.vn/bad path',
      'https://rate.vn/\uD800\u0000\uDC00',
    ]) {
      assert.equal(sanitizePlaceSectionWebsiteUrl(badUrl), null);
    }

    assert.deepEqual(sanitizePlaceSectionPhone('+84 28 3823 6688'), {
      display: '+84 28 3823 6688',
      href: 'tel:+842838236688',
    });
    assert.deepEqual(
      sanitizePlaceSectionPhone('+84\uD800\u0000\uDC002838236688'),
      {
        display: '+84 2838236688',
        href: 'tel:+842838236688',
      }
    );
    assert.equal(sanitizePlaceSectionPhone('javascript:alert(1)'), null);
    assert.equal(sanitizePlaceSectionPhone('+84 28 3823 6688;evil'), null);
    assert.equal(
      sanitizePlaceSectionPhone(createRevokedProxy({ display: '+841234567' })),
      null
    );

    const negZeroCoords = sanitizePlaceSectionCoordinates(-0, -0);
    assert.ok(negZeroCoords);
    assert.equal(Object.is(negZeroCoords.lat, 0), true);
    assert.equal(Object.is(negZeroCoords.lng, 0), true);
    assert.equal(negZeroCoords.latText, '0.000000');
    assert.equal(negZeroCoords.lngText, '0.000000');
    const parsedMapUrl = new URL(negZeroCoords.mapUrl);
    assert.equal(parsedMapUrl.origin, 'https://www.openstreetmap.org');
    assert.equal(parsedMapUrl.searchParams.get('mlat'), '0.000000');
    assert.equal(parsedMapUrl.searchParams.get('mlon'), '0.000000');

    for (const [lat, lng] of [
      [Number.NaN, 106],
      [10, Number.POSITIVE_INFINITY],
      [Number.NEGATIVE_INFINITY, 106],
      [90.0001, 106],
      [-90.0001, 106],
      [10, 180.0001],
      [10, -180.0001],
      ['\uD80010', '106'],
      [null, 106],
    ] as const) {
      assert.equal(sanitizePlaceSectionCoordinates(lat, lng), null);
    }
  });

  it('guards branch slugs, hrefs, sparse arrays, revoked Proxies, throwing getters, and 100-item cap', () => {
    for (const badSlug of [
      null,
      '',
      'a/b',
      'a\\b',
      '..',
      'branch..one',
      'branch?x=1',
      'branch#top',
      'branch name',
      'branch\u0000id',
      'branch\uD800id',
      '__proto__',
      'constructor',
      'prototype',
    ]) {
      assert.equal(sanitizePlaceBranchSlug(badSlug), null);
    }
    assert.equal(sanitizePlaceBranchSlug('katinat-q1'), 'katinat-q1');

    for (const badHref of [
      null,
      '',
      '//evil.com/x',
      '/\\evil.com/x',
      'https://evil.com/x',
      '/cafes/../admin',
      '/%5cevil.com',
      '/cafes/bad path',
    ]) {
      assert.equal(sanitizePlaceBranchHref(badHref), null);
    }
    assert.equal(
      sanitizePlaceBranchHref('/cafes/katinat-q1'),
      '/cafes/katinat-q1'
    );

    assert.deepEqual(sanitizePlaceBranches(null, 'vi'), []);
    assert.deepEqual(sanitizePlaceBranches(createRevokedProxy([]), 'vi'), []);

    const throwingLenArr = new Proxy([], {
      get(_target, prop) {
        if (prop === 'length') throw new Error('length threw');
        return undefined;
      },
    });
    assert.deepEqual(sanitizePlaceBranches(throwingLenArr, 'vi'), []);

    // Sparse array with huge length and mixed hostile/valid entries.
    const sparse = new Array<unknown>(1_000_000);
    sparse[5] = {
      master_id: 'm-1',
      slug: 'katinat-q1',
      name: '\uD800\u0000\uDC00Katinat Q1',
      href: '/cafes/katinat-q1',
      address: '101 Dong Khoi',
      province_code: 'ho-chi-minh',
      district_code: 'quan-1',
      rating_score: 4.5,
    };
    sparse[6] = createRevokedProxy({ master_id: 'm-revoked' });
    sparse[7] = makeThrowingGetterObject('slug');
    sparse[8] = {
      master_id: 'm-bad-slug',
      slug: '../escape',
      name: 'Bad Slug',
      href: '/cafes/escape',
    };
    sparse[9] = {
      master_id: 'm-bad-href',
      slug: 'good-slug',
      name: 'Bad Href',
      href: '//evil.com',
    };
    sparse[10] = {
      master_id: 'm-neg-zero',
      slug: 'katinat-q3',
      name: 'Katinat Q3',
      href: '/cafes/katinat-q3',
      rating_score: -0,
    };

    const sanitizedSparse = sanitizePlaceBranches(sparse, 'en');
    assert.equal(sanitizedSparse.length, 2);
    assert.equal(sanitizedSparse[0]?.name, 'Katinat Q1');
    assert.equal(sanitizedSparse[0]?.scoreText, '4.5');
    assert.equal(sanitizedSparse[1]?.slug, 'katinat-q3');
    assert.equal(sanitizedSparse[1]?.scoreText, null);

    // Bounded to 100 entries maximum.
    const manyBranches = Array.from({ length: 130 }, (_, idx) => ({
      master_id: `id-${idx}`,
      slug: `branch-${idx}`,
      name: `Branch ${idx}`,
      href: `/cafes/branch-${idx}`,
      address: null,
      province_code: 'ho-chi-minh',
      district_code: 'quan-1',
      rating_score: 4.2,
    }));
    const boundedBranches = sanitizePlaceBranches(manyBranches, 'vi');
    assert.equal(boundedBranches.length, 100);
  });

  it('renders PlaceDetailsSection safely even when getTranslations throws or inputs are hostile', async () => {
    const IntlProvider = NextIntlClientProvider as React.ComponentType<{
      locale: string;
      messages: Record<string, unknown>;
      timeZone: string;
      children?: React.ReactNode;
    }>;

    const origLoad = (
      Module as unknown as {
        _load: (req: string, parent: unknown, isMain: boolean) => unknown;
      }
    )._load;

    const resolvedSectionPath =
      require.resolve('../../product/PlaceDetailsSection');
    const cachedSection = require.cache[resolvedSectionPath];
    delete require.cache[resolvedSectionPath];

    (
      Module as unknown as {
        _load: (req: string, parent: unknown, isMain: boolean) => unknown;
      }
    )._load = function patchedLoad(
      req: string,
      parent: unknown,
      isMain: boolean
    ) {
      if (req === 'next-intl/server') {
        return {
          getTranslations: async () => {
            throw new Error('simulated i18n outage');
          },
        };
      }
      if (req === '@/lib/navigation') {
        return {
          Link: ({
            href,
            children,
            ...rest
          }: {
            href: string;
            children?: React.ReactNode;
            [key: string]: unknown;
          }) => React.createElement('a', { href, ...rest }, children),
        };
      }
      return origLoad.call(this, req, parent, isMain);
    };

    try {
      const { default: PlaceDetailsSection } =
        await import('../../product/PlaceDetailsSection');

      // Hostile empty/revoked inputs return null cleanly.
      const emptyEl = await PlaceDetailsSection({
        locale: null as unknown as string,
        categorySlug: '__proto__',
        placeDetail: createRevokedProxy({}) as never,
        branches: createRevokedProxy([]) as never,
      });
      assert.equal(emptyEl, null);

      // Valid branch renders with fallback English labels when getTranslations throws.
      const renderedEl = await PlaceDetailsSection({
        locale: null as unknown as string,
        categorySlug: 'cafes',
        placeDetail: null,
        branches: [
          {
            master_id: 'b-1',
            slug: 'katinat-q1',
            name: '\uD800\u0000\uDC00Katinat Q1',
            href: '/cafes/katinat-q1',
            address: '101 Dong Khoi',
            province_code: 'ho-chi-minh',
            district_code: 'quan-1',
            price_min: null,
            price_max: null,
            price_tier: null,
            price_unit: null,
            rating_score: 4.6,
            total_reviews: 12,
          },
        ],
      });
      assert.ok(renderedEl);
      const html = renderToStaticMarkup(
        React.createElement(
          IntlProvider,
          { locale: 'en', messages: {}, timeZone: 'Asia/Ho_Chi_Minh' },
          renderedEl
        )
      );
      assert.ok(html.includes('Place details'));
      assert.ok(html.includes('Other branches'));
      assert.ok(html.includes('Katinat Q1'));
      assert.ok(html.includes('href="/cafes/katinat-q1"'));
    } finally {
      (
        Module as unknown as {
          _load: (req: string, parent: unknown, isMain: boolean) => unknown;
        }
      )._load = origLoad;
      if (cachedSection) {
        require.cache[resolvedSectionPath] = cachedSection;
      } else {
        delete require.cache[resolvedSectionPath];
      }
    }
  });
});
