import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sanitizeBrowserAccessToken } from '../auth/access-token';
import {
  buildComboTruthCardFilename,
  buildWatchlistComboHref,
  isValidComboSlugToken,
  sanitizeSlugFileToken,
} from '../combo-cart-links';
import { buildSafeCsvContent, escapeCsvCell } from '../csv-safe';
import {
  clampScore100,
  MAX_HERO_MERCHANTS,
  sanitizeMerchantIdentifier,
  toHeroMerchantSuggestions,
} from '../hero-merchants';
import { createLogger, redact, serializeError } from '../logger';
import {
  buildReverseRelatedTabHistoryUrl,
  hasReverseRelatedTabParam,
  mergeReverseRelatedTabSearchParams,
  parseReverseRelatedTabParam,
  sanitizeReverseRelatedTab,
  syncReverseRelatedTabHistory,
  type ReverseRelatedHistoryLike,
  type ReverseRelatedLocationLike,
} from '../reverse-related-url';
import {
  listingCountForSaleState,
  masterSaleState,
  saleStateLabelKey,
  saleStateOfMaster,
  type SaleState,
  type SaleStateInput,
} from '../sale-state';
import { formatSoldCount, hasSoldCount } from '../sold-count';
import {
  createCookieSupabase,
  hasSupabaseAuthCookie,
  type CookieAdapter,
  type CookieRecord,
} from '../supabase/cookies';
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

function withPollutedObjectPrototype<T>(
  keys: readonly string[],
  fn: () => T
): T {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    defineRaw(Object.prototype, key, {
      configurable: true,
      enumerable: false,
      get() {
        throw new Error(`polluted Object.prototype.${key} getter`);
      },
      set() {
        throw new Error(`polluted Object.prototype.${key} setter`);
      },
    });
  }
  try {
    return fn();
  } finally {
    for (const [key, prev] of saved) {
      if (prev) {
        defineRaw(Object.prototype, key, prev);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
  }
}

describe('links, logging, cookies, and auth guards (DOS/Rate#3279)', () => {
  it('enforces source hygiene across all 10 hardened modules', () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const files = [
      '../logger.ts',
      '../csv-safe.ts',
      '../sale-state.ts',
      '../combo-cart-links.ts',
      '../reverse-related-url.ts',
      '../hero-merchants.ts',
      '../sold-count.ts',
      '../navigation.ts',
      '../supabase/cookies.ts',
      '../auth/access-token.ts',
    ];
    for (const rel of files) {
      const src = readFileSync(path.resolve(dir, rel), 'utf8');
      assert.doesNotMatch(src, /['"]node:/, `${rel} must not import node:*`);
      assert.equal(
        src.includes('\u2014'),
        false,
        `${rel} must not contain em-dash`
      );
      assert.equal(
        src.includes('\u2013'),
        false,
        `${rel} must not contain en-dash`
      );
      assert.equal(
        src.includes('&mdash;'),
        false,
        `${rel} must not contain &mdash;`
      );
      assert.equal(src.includes('/10'), false, `${rel} must not contain /10`);
      assert.doesNotMatch(
        src,
        /thang\s*10/i,
        `${rel} must not contain thang 10`
      );
      assert.doesNotMatch(
        src,
        /Math\.(?:min|max)\(\s*\.\.\./,
        `${rel} must not use unbounded Math.min/max spread`
      );
      assert.doesNotMatch(
        src,
        /\.push\(\s*\.\.\./,
        `${rel} must not use unbounded .push(...arr) spread`
      );
    }

    const navSrc = readFileSync(path.resolve(dir, '../navigation.ts'), 'utf8');
    assert.match(navSrc, /defineRouting\(/);
    assert.match(navSrc, /createNavigation\(routing\)/);
    assert.match(navSrc, /export const redirect:/);
  });

  it('hardens hero-merchants against sparse arrays, revoked Proxies, polluted prototypes, and bad scores', () => {
    const watch = createHoleWatch();
    const sparse = new Array<unknown>(10_000_000);
    sparse[9_999_999] = {
      id: 'shop-1',
      name: '  Flagship\uD800 Store  ',
      platform: 'shopee',
      platform_shop_id: 'sp-123',
      is_official: true,
      trust_score: 92,
      dosafe_risk_score: 8,
      dosafe_risk_known: true,
    };
    const tracked = watch.track(sparse);

    const res = toHeroMerchantSuggestions(
      tracked as unknown as Parameters<typeof toHeroMerchantSuggestions>[0]
    );
    watch.assertNoHoleScan();
    assert.deepEqual(res, [
      {
        id: 'shop-1',
        name: 'Flagship Store',
        platform: 'shopee',
        platform_shop_id: 'sp-123',
        is_official: true,
        trust_score: 92,
        dosafe_risk_score: 8,
      },
    ]);

    // Revoked Proxy and throwing getters
    const revArr = Proxy.revocable([], {});
    revArr.revoke();
    assert.deepEqual(
      toHeroMerchantSuggestions(
        revArr.proxy as unknown as Parameters<
          typeof toHeroMerchantSuggestions
        >[0]
      ),
      []
    );

    const revItem = Proxy.revocable({ id: 'm1' }, {});
    revItem.revoke();
    const throwingItem: Record<string, unknown> = { id: 'm2', name: 'Ok' };
    defineRaw(throwingItem, 'trust_score', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('getter boom');
      },
    });
    const mixed = toHeroMerchantSuggestions([
      revItem.proxy,
      new Date(),
      new Map(),
      throwingItem,
    ] as unknown as Parameters<typeof toHeroMerchantSuggestions>[0]);
    assert.equal(mixed.length, 1);
    assert.equal(mixed[0]?.id, 'm2');
    assert.equal(mixed[0]?.trust_score, null);

    // Polluted Object.prototype throwing accessors
    const pollutedOut = withPollutedObjectPrototype(
      [
        '0',
        '1',
        'id',
        'name',
        'platform',
        'platform_shop_id',
        'is_official',
        'trust_score',
        'dosafe_risk_score',
        'dosafe_risk_known',
      ],
      () =>
        toHeroMerchantSuggestions([
          {
            id: 'm-safe',
            name: 'Safe Store',
            platform: 'tiki',
            platform_shop_id: 'tk-1',
            is_official: false,
            trust_score: 75,
            dosafe_risk_score: 12,
          },
        ])
    );
    assert.equal(pollutedOut.length, 1);
    assert.equal(pollutedOut[0]?.id, 'm-safe');

    // Identifier and surrogate-pair truncation guards
    assert.equal(sanitizeMerchantIdentifier('__proto__', 64), '');
    assert.equal(sanitizeMerchantIdentifier('constructor', 64), '');
    assert.equal(sanitizeMerchantIdentifier('prototype', 64), '');
    assert.equal(sanitizeMerchantIdentifier('toString', 64), '');
    assert.equal(sanitizeMerchantIdentifier('valueOf', 64), '');
    assert.equal(sanitizeMerchantIdentifier('valid-1', Number.NaN), '');
    assert.equal(sanitizeMerchantIdentifier('valid-1', -5), '');
    assert.equal(
      sanitizeMerchantIdentifier('valid-1', Number.POSITIVE_INFINITY),
      ''
    );

    const boundaryEmoji = `${'a'.repeat(199)}\uD83D\uDE00tail`;
    const truncated = toHeroMerchantSuggestions([
      {
        id: 'm-emoji',
        name: boundaryEmoji,
        platform: 'lazada',
        platform_shop_id: 'lz-1',
        is_official: true,
        trust_score: -0,
        dosafe_risk_score: null,
      },
    ]);
    assert.equal(LONE_SURROGATE_RE.test(truncated[0]!.name), false);
    assert.equal(truncated[0]!.name.length, 199);
    assert.equal(Object.is(truncated[0]!.trust_score, 0), true);

    // clampScore100 numeric safety
    assert.equal(Object.is(clampScore100(-0), 0), true);
    assert.equal(clampScore100(Number.NaN), 0);
    assert.equal(clampScore100(Number.POSITIVE_INFINITY), 0);
    assert.equal(clampScore100(Number.NEGATIVE_INFINITY), 0);
    assert.equal(clampScore100('0x10'), 0);
    assert.equal(clampScore100('85\uD800'), 0);
    assert.equal(clampScore100('85'), 85);
    assert.equal(MAX_HERO_MERCHANTS, 50);
  });

  it('hardens navigation helpers against hostile hrefs, lone surrogates, and throwing window.location', async () => {
    const prevAppUrl = process.env.APP_PUBLIC_URL;
    process.env.APP_PUBLIC_URL = 'https://rate.vn';
    const nav = await import('../navigation');
    try {
      assert.equal(
        nav.formatHref('/products/iphone-17'),
        '/products/iphone-17'
      );
      assert.equal(nav.formatHref('products/iphone-17'), '/products/iphone-17');
      assert.equal(nav.formatHref('#specs'), '#specs');
      assert.equal(
        nav.formatHref('https://rate.vn/deals'),
        'https://rate.vn/deals'
      );
      assert.equal(nav.formatHref('mailto:hi@rate.vn'), 'mailto:hi@rate.vn');
      assert.equal(nav.formatHref('tel:+84901234567'), 'tel:+84901234567');

      for (const bad of [
        '',
        '#',
        null,
        undefined,
        'javascript:alert(1)',
        'java\u0000script:alert(1)',
        'data:text/html,<h1>x</h1>',
        '//evil.example/path',
        '/\\evil.example',
        '\\evil.example',
        '/products/../admin',
        '/products/foo\\bar',
        'https://user:pass@rate.vn/x',
        'https://rate.vn:8443/x',
        `/products/\uD800bad`,
        `/${'a'.repeat(3000)}`,
        123 as unknown as string,
      ]) {
        assert.equal(nav.formatHref(bad), '#', `expected # for ${String(bad)}`);
      }

      const rev = Proxy.revocable({}, {});
      rev.revoke();
      assert.equal(nav.formatHref(rev.proxy as unknown as string), '#');
      assert.equal(nav.isAppLink(rev.proxy as unknown as string), false);
      assert.equal(nav.isAppLink('/products/iphone-\uD800'), false);
      assert.equal(nav.isAppLink('javascript:alert(1)'), false);
      assert.equal(nav.isAppLink('//evil.example'), false);
      assert.equal(nav.isAppLink('/products/../secret'), false);
      assert.equal(nav.isAppLink('https://evil.example/a'), false);
      assert.equal(nav.isAppLink('/products/iphone-17'), true);
      assert.equal(nav.isAppLink('https://rate.vn/products/iphone-17'), true);

      // Throwing window.location getter fails closed in getAppPublicUrl
      const hadWindow = Object.hasOwn(globalThis, 'window');
      const prevWindowDesc = hadWindow
        ? Object.getOwnPropertyDescriptor(globalThis, 'window')
        : undefined;
      const hostileWindow = {};
      defineRaw(hostileWindow, 'location', {
        configurable: true,
        get() {
          throw new Error('location blocked');
        },
      });
      defineRaw(globalThis, 'window', {
        value: hostileWindow,
        configurable: true,
        writable: true,
      });
      try {
        assert.equal(nav.getAppPublicUrl(), '');
        assert.equal(nav.isAppLink('/products/iphone-17'), false);
      } finally {
        if (hadWindow && prevWindowDesc) {
          defineRaw(globalThis, 'window', prevWindowDesc);
        } else {
          delete (globalThis as { window?: unknown }).window;
        }
      }
    } finally {
      if (prevAppUrl === undefined) delete process.env.APP_PUBLIC_URL;
      else process.env.APP_PUBLIC_URL = prevAppUrl;
    }
  });

  it('hardens logger against tampered Set, non-string Error.stack secrets, and sparse arrays', () => {
    const tamperedSet = new Set<object>();
    defineRaw(tamperedSet, 'has', {
      value() {
        throw new Error('tampered has');
      },
      configurable: true,
    });
    assert.deepEqual(redact({ ok: 1 }, 0, tamperedSet), { ok: 1 });

    // Non-string hostile Error.stack is redacted
    const err = new Error('fail');
    defineRaw(err, 'stack', {
      value: { password: 'top-secret', email: 'victim@example.com' },
      configurable: true,
      writable: true,
    });
    const serialized = serializeError(err);
    assert.deepEqual(serialized.stack, {
      password: '[redacted]',
      email: '[redacted]',
    });

    const watch = createHoleWatch();
    const sparse = new Array<unknown>(10_000_000);
    sparse[9_999_999] = 'Bearer secretToken123456';
    const tracked = watch.track(sparse);
    assert.deepEqual(redact(tracked), ['Bearer [redacted]']);
    watch.assertNoHoleScan();

    // Oversized scope stays bounded and clean
    const lines: string[] = [];
    const origLog = console.log;
    console.log = (line: string) => lines.push(line);
    try {
      createLogger(`${'s'.repeat(1000)}\uD800`).info('hello', {
        token: 'abc',
      });
    } finally {
      console.log = origLog;
    }
    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.equal(String(parsed.scope).length, 128);
    assert.equal(parsed.token, '[redacted]');
  });

  it('hardens csv-safe formula neutralization, sparse arrays, and surrogate-pair truncation', () => {
    assert.equal(escapeCsvCell('=SUM(A1:A2)'), "'=SUM(A1:A2)");
    assert.equal(escapeCsvCell('+cmd|calc'), "'+cmd|calc");
    assert.equal(escapeCsvCell('-cmd|calc'), "'-cmd|calc");
    assert.equal(escapeCsvCell('@SUM(1,2)'), `"'@SUM(1,2)"`);
    assert.equal(escapeCsvCell('\t=1+1'), "'\t=1+1");
    assert.equal(escapeCsvCell('\r=1+1'), `"'` + '\n=1+1"');
    assert.equal(escapeCsvCell(-15.4), '-15.4');
    assert.equal(escapeCsvCell('-15.4'), '-15.4');
    assert.equal(escapeCsvCell(-0), '0');
    assert.equal(escapeCsvCell(Number.NaN), '');
    assert.equal(escapeCsvCell(Number.POSITIVE_INFINITY), '');

    // Surrogate-pair truncation at MAX_CSV_CELL_LENGTH (10,000)
    const boundary = `${'x'.repeat(9_999)}\uD83D\uDE00tail`;
    const escaped = escapeCsvCell(boundary);
    assert.equal(LONE_SURROGATE_RE.test(escaped), false);
    assert.equal(escaped.length, 9_999);

    // Sparse arrays for headers and rows
    const watch = createHoleWatch();
    const sparseHeaders = new Array<unknown>(10_000_000);
    sparseHeaders[9_999_999] = 'Name';
    const sparseRow = new Array<unknown>(10_000_000);
    sparseRow[9_999_999] = '=1+1';
    const sparseRows = new Array<unknown>(10_000_000);
    sparseRows[9_999_999] = watch.track(sparseRow);

    const csv = buildSafeCsvContent(
      watch.track(sparseHeaders),
      watch.track(sparseRows) as unknown as readonly (readonly unknown[])[],
      '\n'
    );
    watch.assertNoHoleScan();
    assert.equal(csv, "\uFEFFName\n'=1+1");
  });

  it('hardens sale-state against radix strings, revoked Proxies, and hostile metadata', () => {
    assert.equal(
      masterSaleState({
        minPrice: '0x100' as unknown as number,
        listingCount: 0,
      }),
      'not_listed'
    );
    assert.equal(
      masterSaleState({
        minPrice: '100\u0000' as unknown as number,
        listingCount: 0,
      }),
      'not_listed'
    );
    assert.equal(
      masterSaleState({
        minPrice: Number.NaN,
        listingCount: -5,
        availabilityStatus: 'Discontinued',
      }),
      'discontinued'
    );

    const rev = Proxy.revocable({}, {});
    rev.revoke();
    assert.equal(
      masterSaleState(rev.proxy as unknown as SaleStateInput),
      'no_stock'
    );
    assert.equal(
      saleStateOfMaster(rev.proxy as unknown as { min_price?: number }),
      'no_stock'
    );

    assert.equal(listingCountForSaleState(Number.NaN, 0), undefined);
    assert.equal(listingCountForSaleState(-1, 0), undefined);
    assert.equal(Object.is(listingCountForSaleState(-0, -0), 0), true);
    assert.equal(
      saleStateLabelKey(
        '__proto__' as unknown as Exclude<SaleState, 'on_sale'>
      ),
      'noStock'
    );
  });

  it('hardens combo-cart-links against sparse arrays, unsafe tokens, and invalid options', () => {
    assert.equal(isValidComboSlugToken('iphone-17'), true);
    assert.equal(isValidComboSlugToken('__proto__'), false);
    assert.equal(isValidComboSlugToken('toString'), false);
    assert.equal(isValidComboSlugToken('iphone-\uD800'), false);
    assert.equal(isValidComboSlugToken('a'.repeat(121)), false);

    const watch = createHoleWatch();
    const sparse = new Array<string>(10_000_000);
    sparse[0] = 'iphone-17';
    sparse[9_999_999] = 'airpods-4';
    const tracked = watch.track(sparse);

    assert.equal(
      buildWatchlistComboHref(tracked, {
        minItems: Number.NaN,
        maxItems: Number.POSITIVE_INFINITY,
      }),
      '/watchlist?items=iphone-17,airpods-4'
    );
    assert.equal(
      buildComboTruthCardFilename(tracked, 'social'),
      'rate-truth-card-combo-iphone-17-airpods-4-4x5.png'
    );
    watch.assertNoHoleScan();

    assert.equal(
      sanitizeSlugFileToken('  Hello\uD800 World  ', 'combo', -0),
      'combo'
    );
    assert.equal(
      sanitizeSlugFileToken('  Hello\uD800 World  ', 'combo', 10),
      'hello-worl'
    );
  });

  it('hardens reverse-related-url against sparse slug arrays, oversized params, and revoked Proxies', () => {
    assert.equal(sanitizeReverseRelatedTab('smartphones'), 'smartphones');
    assert.equal(sanitizeReverseRelatedTab('all'), null);
    assert.equal(sanitizeReverseRelatedTab('__proto__'), null);
    assert.equal(sanitizeReverseRelatedTab('smartphones\uD800'), null);
    assert.equal(sanitizeReverseRelatedTab('a'.repeat(300)), null);

    const watch = createHoleWatch();
    const sparseSlugs = new Array<string>(10_000_000);
    sparseSlugs[9_999_999] = 'smartphones';
    const trackedSlugs = watch.track(sparseSlugs);
    assert.equal(
      parseReverseRelatedTabParam('?tab=smartphones', trackedSlugs),
      'smartphones'
    );
    watch.assertNoHoleScan();

    // Bounded mergeReverseRelatedTabSearchParams (> 512 params capped cleanly)
    const many = new URLSearchParams();
    for (let i = 0; i < 600; i += 1) {
      many.append(`k${i}`, String(i));
    }
    const merged = mergeReverseRelatedTabSearchParams(many, 'laptops');
    assert.equal(merged.get('tab'), 'laptops');
    assert.ok(Array.from(merged.keys()).length <= 513);

    const rev = Proxy.revocable({}, {});
    rev.revoke();
    assert.equal(
      hasReverseRelatedTabParam(rev.proxy as unknown as string),
      false
    );
    assert.equal(
      buildReverseRelatedTabHistoryUrl(
        rev.proxy as unknown as ReverseRelatedLocationLike,
        'laptops'
      ),
      '?tab=laptops'
    );
    assert.equal(
      syncReverseRelatedTabHistory(
        rev.proxy as unknown as ReverseRelatedLocationLike,
        rev.proxy as unknown as ReverseRelatedHistoryLike,
        'laptops'
      ),
      false
    );
  });

  it('hardens sold-count against surrogate-pair boundary truncation and hostile inputs', () => {
    const boundaryDisplay = `1${'k'.repeat(38)}\uD83D\uDE00+`;
    const formatted = formatSoldCount(1500, boundaryDisplay, 'vi-VN');
    assert.equal(LONE_SURROGATE_RE.test(formatted), false);
    assert.equal(formatted.length, 39);

    assert.equal(formatSoldCount(-0, null, 'en-US'), '0');
    assert.equal(formatSoldCount(Number.NaN, '20k+', 'vi-VN'), '0');
    assert.equal(
      formatSoldCount(Number.POSITIVE_INFINITY, '20k+', 'vi-VN'),
      '0'
    );
    assert.equal(hasSoldCount(100), true);
    assert.equal(hasSoldCount(0), false);
    assert.equal(hasSoldCount(-5), false);
    assert.equal(hasSoldCount('0x10'), false);
    assert.equal(hasSoldCount(200_000_000), false);
  });

  it('hardens supabase/cookies and auth/access-token against sparse arrays, unsafe keys, and revoked Proxies', () => {
    const watch = createHoleWatch();
    const sparseCookies = new Array<CookieRecord>(10_000_000);
    sparseCookies[9_999_999] = {
      name: 'sb-demo-auth-token.0',
      value: 'chunk-payload',
    };
    const trackedCookies = watch.track(sparseCookies);
    assert.equal(hasSupabaseAuthCookie(trackedCookies), true);
    watch.assertNoHoleScan();

    const rev = Proxy.revocable({}, {});
    rev.revoke();
    assert.equal(
      hasSupabaseAuthCookie(rev.proxy as unknown as CookieRecord[]),
      false
    );
    assert.equal(
      createCookieSupabase(rev.proxy as unknown as CookieAdapter),
      null
    );

    // auth/access-token rejects unsafe keys, placeholders, whitespace, and oversized strings
    assert.equal(
      sanitizeBrowserAccessToken('eyJhbGciOiJIUzI1NiJ9.a.b'),
      'eyJhbGciOiJIUzI1NiJ9.a.b'
    );
    assert.equal(sanitizeBrowserAccessToken('__proto__'), null);
    assert.equal(sanitizeBrowserAccessToken('constructor'), null);
    assert.equal(sanitizeBrowserAccessToken('prototype'), null);
    assert.equal(sanitizeBrowserAccessToken('toString'), null);
    assert.equal(sanitizeBrowserAccessToken('valueOf'), null);
    assert.equal(sanitizeBrowserAccessToken('null'), null);
    assert.equal(sanitizeBrowserAccessToken('undefined'), null);
    assert.equal(sanitizeBrowserAccessToken('a b'), null);
    assert.equal(sanitizeBrowserAccessToken('a'.repeat(40_000)), null);
    assert.equal(sanitizeBrowserAccessToken(rev.proxy), null);
  });
});
