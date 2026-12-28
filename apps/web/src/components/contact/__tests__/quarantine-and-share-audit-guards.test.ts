import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  outcomeFromJobState,
  parseQuarantineIngestResponse,
  sanitizeQuarantinePriceVnd,
  sanitizeQuarantineTextField,
  sanitizeQuarantineUrl,
  submitCommunityQuarantine,
} from '../CommunityQuarantineSubmitForm';
import {
  buildShareAuditMarkdown,
  normalizeShareAuditFields,
  resolveShareAuditOgDownloadUrl,
  sanitizeShareAuditCodeSpan,
  sanitizeShareAuditText,
  sanitizeShareAuditUrl,
} from '../../leaderboard/ProductShareAuditButton';
import {
  buildMerchantAuditCsv,
  buildMerchantAuditJson,
  buildMerchantAuditMarkdown,
  computeAuthenticReviewPercentage,
  sanitizeMerchantAuditProfileUrl,
  sanitizeMerchantAuditText,
  sanitizeMerchantCount,
  sanitizeMerchantDownloadSlug,
  sanitizeMerchantScore100,
  sanitizeNullableMerchantScore100,
  type MerchantShareAuditButtonProps,
} from '../../merchants/merchant-audit-export';
import { MAX_VALID_VND_PRICE } from '../../../lib/rate-domain';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const componentsDir = path.resolve(testDir, '../..');

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeThrowingGetterObject(
  keys: readonly string[]
): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  for (const key of keys) {
    Object.defineProperty(obj, key, {
      enumerable: true,
      get() {
        throw new Error(`hostile getter: ${key}`);
      },
    });
  }
  return obj;
}

describe('CommunityQuarantineSubmitForm guards', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('sanitizeQuarantinePriceVnd rejects hostile types, radix strings, control chars, lone surrogates, and -0', () => {
    const revoked = makeRevokedProxy({ valueOf: () => 50_000 });
    const valueOfObj = { valueOf: () => 50_000 };
    const hostileValues: unknown[] = [
      Symbol('price'),
      true,
      false,
      null,
      undefined,
      '',
      '   ',
      '\t\n',
      valueOfObj,
      revoked,
      () => 50_000,
      '0x10000',
      '+0x10000',
      '-0x10000',
      '0b11111010000',
      '0o200000',
      '1e6',
      '50_000',
      '50,000',
      '50000\u0000',
      '50000\n',
      '50000\uD800',
      '\uD800\u0000\uDC00',
      -0,
      '-0',
      '-0.0',
      -1,
      '-50000',
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      'NaN',
      'Infinity',
      999,
      MAX_VALID_VND_PRICE + 1,
      '9'.repeat(33),
    ];

    for (const v of hostileValues) {
      assert.equal(
        sanitizeQuarantinePriceVnd(v, 1000),
        null,
        `expected null for hostile price input: ${String(typeof v)}`
      );
    }

    assert.equal(sanitizeQuarantinePriceVnd(50_000, 50_000), 50_000);
    assert.equal(
      sanitizeQuarantinePriceVnd('  18990000.4  ', 50_000),
      18_990_000
    );
    assert.equal(
      sanitizeQuarantinePriceVnd(MAX_VALID_VND_PRICE, 1000),
      MAX_VALID_VND_PRICE
    );
  });

  test('sanitizeQuarantinePriceVnd validates minVnd (finite >= 0 else 1000, -0 -> 0)', () => {
    assert.equal(Object.is(sanitizeQuarantinePriceVnd(0, 0), 0), true);
    assert.equal(Object.is(sanitizeQuarantinePriceVnd(0, -0), 0), true);
    assert.equal(sanitizeQuarantinePriceVnd(-0, 0), null);
    assert.equal(sanitizeQuarantinePriceVnd(-0.1, 0), null);
    assert.equal(sanitizeQuarantinePriceVnd(500, -10), null);
    assert.equal(sanitizeQuarantinePriceVnd(1000, -10), 1000);
    assert.equal(sanitizeQuarantinePriceVnd(500, Number.NaN), null);
    assert.equal(
      sanitizeQuarantinePriceVnd(1000, Number.POSITIVE_INFINITY),
      1000
    );
    assert.equal(
      sanitizeQuarantinePriceVnd(500, Symbol('min') as unknown as number),
      null
    );
  });

  test('sanitizeQuarantineTextField strips lone surrogates before control chars and slices UTF-16 safely', () => {
    assert.equal(sanitizeQuarantineTextField('\uD800\u0000\uDC00', 320), '');
    assert.equal(
      sanitizeQuarantineTextField('  iPhone 🔥 Pro\u0000  ', 320),
      'iPhone 🔥 Pro'
    );
    // 'ab' (2 units) + '🔥' (2 units) sliced at 3 must back off to 'ab'
    assert.equal(sanitizeQuarantineTextField('ab🔥cd', 3), 'ab');
    assert.equal(sanitizeQuarantineTextField('ab🔥cd', 4), 'ab🔥');
    assert.equal(sanitizeQuarantineTextField(Symbol('text'), 320), '');
    assert.equal(sanitizeQuarantineTextField(makeRevokedProxy({}), 320), '');
  });

  test('sanitizeQuarantineUrl enforces http/https without credentials and strips surrogates before control chars', () => {
    assert.equal(
      sanitizeQuarantineUrl('https://shopee.vn/product-i.1.2'),
      'https://shopee.vn/product-i.1.2'
    );
    assert.equal(
      sanitizeQuarantineUrl('http://tiki.vn/item-123'),
      'http://tiki.vn/item-123'
    );
    assert.equal(
      sanitizeQuarantineUrl('https://rate.vn/p/\uD800\u0000\uDC00ok'),
      'https://rate.vn/p/ok'
    );
    for (const bad of [
      'javascript:alert(1)',
      'data:text/html,<h1>hi</h1>',
      'file:///etc/passwd',
      'ftp://rate.vn/file',
      'https://user:pass@rate.vn/p',
      'https://user@rate.vn/p',
      'https://rate.vn/a b',
      'https://rate.vn/a\\b',
      '/relative/path',
      '',
      Symbol('url'),
      makeRevokedProxy({}),
    ]) {
      assert.equal(
        sanitizeQuarantineUrl(bad),
        '',
        `expected empty for ${String(typeof bad)}`
      );
    }
  });

  test('parseQuarantineIngestResponse guards revoked Proxies, throwing getters, and inherited prototype keys', () => {
    assert.deepEqual(parseQuarantineIngestResponse(null), {
      accepted: false,
      outcome: 'failed',
      jobId: null,
    });
    assert.deepEqual(
      parseQuarantineIngestResponse(makeRevokedProxy({ ok: true })),
      { accepted: false, outcome: 'failed', jobId: null }
    );
    assert.deepEqual(
      parseQuarantineIngestResponse(makeThrowingGetterObject(['ok', 'data'])),
      { accepted: false, outcome: 'failed', jobId: null }
    );
    assert.deepEqual(
      parseQuarantineIngestResponse({
        ok: true,
        data: makeThrowingGetterObject(['accepted', 'jobState', 'jobId']),
      }),
      { accepted: false, outcome: 'failed', jobId: null }
    );

    const inherited = Object.create({
      ok: true,
      data: { accepted: true, jobState: 'queued', jobId: 'proto-job' },
    });
    assert.deepEqual(parseQuarantineIngestResponse(inherited), {
      accepted: false,
      outcome: 'failed',
      jobId: null,
    });

    const inheritedData = {
      ok: true,
      data: Object.create({ accepted: true, jobId: 'proto-data-job' }),
    };
    assert.deepEqual(parseQuarantineIngestResponse(inheritedData), {
      accepted: false,
      outcome: 'failed',
      jobId: null,
    });

    assert.deepEqual(
      parseQuarantineIngestResponse({
        ok: true,
        data: {
          accepted: true,
          jobState: 'queued',
          jobId: '  job-\uD800\u0000\uDC00123  ',
        },
      }),
      { accepted: true, outcome: 'accepted', jobId: 'job-123' }
    );
    assert.deepEqual(
      parseQuarantineIngestResponse({
        ok: true,
        data: {
          accepted: true,
          jobState: 'quarantined_dry_run',
          jobId: 'dry-1',
        },
      }),
      { accepted: false, outcome: 'failed', jobId: null }
    );
    assert.equal(outcomeFromJobState('rejected_invalid_url'), 'invalidUrl');
  });

  test('submitCommunityQuarantine cancels non-JSON or oversized 200 bodies and survives revoked Proxy errors', async () => {
    const samplePayload = {
      url: 'https://shopee.vn/item-1',
      title: 'Phone 16 Pro',
      price: 15_000_000,
      userConsentOptIn: true,
    };

    // 1. Non-JSON 200 response cancels unread body and fails safely.
    let cancelled = false;
    let textCalled = false;
    const results1: unknown[] = [];
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
        body: {
          cancel: () => {
            cancelled = true;
            return Promise.resolve();
          },
        },
        text: async () => {
          textCalled = true;
          return '<html>oops</html>';
        },
      }) as unknown as Response) as typeof fetch;

    await submitCommunityQuarantine(
      samplePayload,
      { current: null },
      {
        isMounted: () => true,
        onResult: (r) => results1.push(r),
        onClearSubmitting: () => {},
      }
    );
    assert.equal(cancelled, true);
    assert.equal(textCalled, false);
    assert.deepEqual(results1, [
      { accepted: false, outcome: 'failed', jobId: null },
    ]);

    // 2. Oversized payload (> 64 KB) is rejected safely.
    const results2: unknown[] = [];
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => `{"ok":true,"pad":"${'a'.repeat(70_000)}"}`,
      }) as unknown as Response) as typeof fetch;

    await submitCommunityQuarantine(
      samplePayload,
      { current: null },
      {
        isMounted: () => true,
        onResult: (r) => results2.push(r),
        onClearSubmitting: () => {},
      }
    );
    assert.deepEqual(results2, [
      { accepted: false, outcome: 'failed', jobId: null },
    ]);

    // 3. Revoked Proxy thrown by fetch does not throw inside catch handler.
    const results3: unknown[] = [];
    globalThis.fetch = (async () => {
      throw makeRevokedProxy(new Error('network boom'));
    }) as typeof fetch;

    await submitCommunityQuarantine(
      samplePayload,
      { current: null },
      {
        isMounted: () => true,
        onResult: (r) => results3.push(r),
        onClearSubmitting: () => {},
      }
    );
    assert.deepEqual(results3, [
      { accepted: false, outcome: 'failed', jobId: null },
    ]);
  });
});

describe('ProductShareAuditButton guards', () => {
  test('sanitizeShareAuditText and sanitizeShareAuditCodeSpan strip lone surrogates before control chars and slice safely', () => {
    assert.equal(sanitizeShareAuditText('\uD800\u0000\uDC00', 160), '');
    assert.equal(
      sanitizeShareAuditText('iPhone 🔥 16\u0000', 160),
      'iPhone 🔥 16'
    );
    assert.equal(sanitizeShareAuditText('ab🔥cd', 3), 'ab');
    assert.equal(sanitizeShareAuditText('ab🔥cd', 4), 'ab🔥');
    assert.equal(sanitizeShareAuditText(Symbol('x'), 160), '');
    assert.equal(sanitizeShareAuditText(makeRevokedProxy({}), 160), '');
    assert.equal(
      sanitizeShareAuditCodeSpan('apple`iphone\uD800\u0000\uDC00`16', 120),
      "apple'iphone '16"
    );
  });

  test('sanitizeShareAuditUrl allows relative / and http/https without credentials and rejects unsafe schemes', () => {
    assert.equal(
      sanitizeShareAuditUrl('https://rate.vn/smartphones/iphone-16?v=256gb'),
      'https://rate.vn/smartphones/iphone-16?v=256gb'
    );
    assert.equal(
      sanitizeShareAuditUrl('/smartphones/iphone-16?v=256gb'),
      '/smartphones/iphone-16?v=256gb'
    );
    for (const bad of [
      'javascript:alert(1)',
      'data:text/html,1',
      '//evil.example/x',
      '/../etc/passwd',
      'https://user:pass@rate.vn/p',
      'https://rate.vn/p\u0000',
      'https://rate.vn/p\uD800',
      'https://rate.vn/p\\x',
      '',
      Symbol('url'),
      makeRevokedProxy({}),
    ]) {
      assert.equal(sanitizeShareAuditUrl(bad), 'https://rate.vn');
    }
  });

  test('normalizeShareAuditFields and resolveShareAuditOgDownloadUrl resist hostile objects, Symbols, radix strings, and -0', () => {
    const revokedFields = normalizeShareAuditFields(
      makeRevokedProxy({
        modelKey: 'a',
        userScore5: 4,
        expertScore10: 8,
        authenticReviews: 10,
        minPriceVnd: 1_000_000,
        offerCount: 2,
      })
    );
    assert.deepEqual(revokedFields, {
      safeUserScore5: 0,
      safeExpertScore10: null,
      safeAuthenticReviews: 0,
      safeMinPriceVnd: 0,
      safeOfferCount: 0,
      safeModelKeyToken: 'audit',
    });

    const throwingFields = normalizeShareAuditFields(
      makeThrowingGetterObject([
        'modelKey',
        'userScore5',
        'expertScore10',
        'authenticReviews',
        'minPriceVnd',
        'currency',
        'offerCount',
      ]) as unknown as Parameters<typeof normalizeShareAuditFields>[0]
    );
    assert.equal(throwingFields.safeUserScore5, 0);
    assert.equal(throwingFields.safeExpertScore10, null);
    assert.equal(throwingFields.safeModelKeyToken, 'audit');

    const inheritedFields = normalizeShareAuditFields(
      Object.create({
        modelKey: 'inherited-key',
        userScore5: 4.8,
        expertScore10: 8.6,
        authenticReviews: 50,
        minPriceVnd: 10_000_000,
        offerCount: 5,
      })
    );
    assert.equal(inheritedFields.safeUserScore5, 0);
    assert.equal(inheritedFields.safeExpertScore10, null);
    assert.equal(inheritedFields.safeModelKeyToken, 'audit');

    const hostileScalarFields = normalizeShareAuditFields({
      modelKey: '  Apple:\uD800\u0000\uDC00iPhone-16  ',
      userScore5: Symbol('u') as unknown as number,
      expertScore10: '0x8' as unknown as number,
      authenticReviews: true as unknown as number,
      minPriceVnd: -0,
      offerCount: Number.POSITIVE_INFINITY,
    });
    assert.equal(Object.is(hostileScalarFields.safeUserScore5, 0), true);
    assert.equal(hostileScalarFields.safeExpertScore10, null);
    assert.equal(Object.is(hostileScalarFields.safeAuthenticReviews, 0), true);
    assert.equal(Object.is(hostileScalarFields.safeMinPriceVnd, 0), true);
    assert.equal(Object.is(hostileScalarFields.safeOfferCount, 0), true);
    assert.equal(hostileScalarFields.safeModelKeyToken, 'apple-iphone-16');

    assert.equal(
      resolveShareAuditOgDownloadUrl(makeRevokedProxy({ slug: 'iphone-16' })),
      null
    );
    assert.equal(
      resolveShareAuditOgDownloadUrl(
        makeThrowingGetterObject(['slug', 'pathname', 'search', 'locale'])
      ),
      null
    );
    assert.match(
      resolveShareAuditOgDownloadUrl({
        slug: 'iphone-\uD800\u0000\uDC0016-pro',
        locale: 'en',
      }) ?? '',
      /slug=iphone-16-pro/
    );
  });

  test('buildShareAuditMarkdown sanitizes unsafe URLs, resists revoked Proxies, and uses 5-star format only', () => {
    assert.equal(
      buildShareAuditMarkdown(
        makeRevokedProxy({} as Parameters<typeof buildShareAuditMarkdown>[0])
      ),
      ''
    );

    const md = buildShareAuditMarkdown({
      name: 'iPhone 🔥 \uD800\u0000\uDC0016 Pro',
      brand: 'Apple\u0000',
      modelKey: 'apple`iphone-16',
      userScore5: 4.6,
      expertScore10: 8.6,
      authenticReviews: 25,
      minPriceVnd: 20_000_000,
      offerCount: 4,
      url: 'javascript:alert(1)',
      locale: 'en',
      t: (key, values) => `${key}:${JSON.stringify(values ?? {})}`,
    });

    const urls = md.match(/https?:\/\/[^\s)\]"'}]+/g) ?? [];
    assert.ok(urls.some((u) => new URL(u).origin === 'https://rate.vn'));
    assert.ok(!md.includes('javascript:'));
    assert.ok(md.includes('★ 4.3'));
    assert.ok(!md.includes('8.6'));
    assert.ok(md.includes("apple'iphone-16"));
  });
});

describe('MerchantShareAuditButton guards', () => {
  test('sanitizeMerchantAuditText, sanitizeMerchantDownloadSlug, and sanitizeMerchantAuditProfileUrl harden hostile inputs', () => {
    assert.equal(
      sanitizeMerchantAuditText('\uD800\u0000\uDC00', 'Fallback'),
      'Fallback'
    );
    assert.equal(
      sanitizeMerchantAuditText('Shop 🔥 | Mall\u0000', 'Fallback'),
      'Shop 🔥 - Mall'
    );
    assert.equal(sanitizeMerchantAuditText('ab🔥cd', 'Fallback', 3), 'ab');
    assert.equal(
      sanitizeMerchantAuditText(Symbol('m'), 'Fallback'),
      'Fallback'
    );

    assert.equal(
      sanitizeMerchantDownloadSlug('\uD800\u0000\uDC00', 'shop'),
      'shop'
    );
    assert.equal(
      sanitizeMerchantDownloadSlug('Shopee\uD800\u0000\uDC00_VN', 'shop'),
      'shopee_vn'
    );
    assert.equal(sanitizeMerchantDownloadSlug(Symbol('s'), 'shop'), 'shop');

    assert.equal(
      sanitizeMerchantAuditProfileUrl('https://rate.vn/merchants/shopee-123'),
      'https://rate.vn/merchants/shopee-123'
    );
    for (const bad of [
      'javascript:alert(1)',
      'https://user:pass@rate.vn/merchants/1',
      'https://rate.vn/merchants/\uD800',
      'https://rate.vn/merchants/a\u0000b',
      '//evil.example/merchants/1',
      '/../merchants/1',
      Symbol('url'),
    ]) {
      assert.equal(
        sanitizeMerchantAuditProfileUrl(bad),
        'https://rate.vn/merchants'
      );
    }
  });

  test('merchant numeric sanitizers reject Symbols, booleans, radix strings, revoked Proxies, and normalize -0 to 0', () => {
    const revoked = makeRevokedProxy({ valueOf: () => 50 });
    const hostile: unknown[] = [
      Symbol('n'),
      true,
      false,
      {},
      { valueOf: () => 50 },
      revoked,
      '0x20',
      '0b1010',
      '0o77',
      '50\u0000',
      '50\uD800',
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ];

    for (const v of hostile) {
      assert.equal(Object.is(sanitizeMerchantScore100(v), 0), true);
      assert.equal(sanitizeNullableMerchantScore100(v), null);
      assert.equal(Object.is(sanitizeMerchantCount(v), 0), true);
    }

    assert.equal(Object.is(sanitizeMerchantScore100(-0), 0), true);
    assert.equal(Object.is(sanitizeNullableMerchantScore100(-0), 0), true);
    assert.equal(Object.is(sanitizeMerchantCount(-0), 0), true);
    assert.equal(
      computeAuthenticReviewPercentage(Symbol('a'), Symbol('t')),
      100
    );
    assert.equal(computeAuthenticReviewPercentage(50, 100), 50);
  });

  test('buildMerchantAuditMarkdown/Csv/Json resist revoked Proxies, throwing getters, and inherited prototype properties', () => {
    const t = (key: string, values?: Record<string, string | number>) =>
      `${key}:${JSON.stringify(values ?? {})}`;

    const revokedProps = makeRevokedProxy({} as MerchantShareAuditButtonProps);
    const throwingProps = makeThrowingGetterObject([
      'merchantName',
      'platform',
      'platformShopId',
      'isOfficial',
      'trustScore',
      'trustLevelLabel',
      'dosafeRiskScore',
      'reviewSeedingRiskScore',
      'authenticReviews',
      'totalReviews',
      'flaggedReviews',
      'productCount',
      'genuineDealCount',
      'fakeSaleTrapCount',
    ]) as unknown as MerchantShareAuditButtonProps;
    const inheritedProps = Object.create({
      merchantName: 'Proto Mall',
      platform: 'lazada',
      platformShopId: 'proto-99',
      isOfficial: true,
      trustScore: 99,
      trustLevelLabel: 'Trusted',
      dosafeRiskScore: 5,
      reviewSeedingRiskScore: 1,
      authenticReviews: 100,
      totalReviews: 100,
      flaggedReviews: 0,
      productCount: 50,
    }) as MerchantShareAuditButtonProps;

    for (const hostileProps of [revokedProps, throwingProps, inheritedProps]) {
      const json = buildMerchantAuditJson(
        hostileProps,
        '2026-12-08T00:00:00.000Z'
      );
      assert.equal(json.merchant.name, 'Unknown');
      assert.equal(json.merchant.platform, 'shopee');
      assert.equal(json.merchant.platformShopId, 'shop');
      assert.equal(json.merchant.isOfficial, false);
      assert.equal(json.merchant.trustScore, null);
      assert.equal(json.merchant.dosafeRiskScore, null);
      assert.equal(json.merchant.reviewSeedingRiskScore, null);
      assert.equal(json.merchant.totalReviews, 0);

      const csv = buildMerchantAuditCsv(hostileProps);
      assert.ok(csv.includes('Unknown'));
      assert.ok(!csv.includes('Proto Mall'));

      const md = buildMerchantAuditMarkdown(
        hostileProps,
        t,
        'javascript:alert(1)'
      );
      const urls = md.match(/https?:\/\/[^\s)\]"'}]+/g) ?? [];
      assert.ok(
        urls.some((u) => {
          const parsed = new URL(u);
          return (
            parsed.origin === 'https://rate.vn' &&
            parsed.pathname === '/merchants'
          );
        })
      );
      assert.ok(!md.includes('javascript:'));
    }
  });
});

describe('ShareAuditButton and QuarantineForm lifecycle source guards', () => {
  test('ProductShareAuditButton and MerchantShareAuditButton track and clear feedback timers on re-click and unmount and guard downloads in try/finally', () => {
    for (const relPath of [
      'leaderboard/ProductShareAuditButton.tsx',
      'merchants/MerchantShareAuditButton.tsx',
    ]) {
      const source = fs.readFileSync(path.join(componentsDir, relPath), 'utf8');
      if (relPath === 'merchants/MerchantShareAuditButton.tsx') {
        assert.match(
          source,
          /copiedMdTimerRef\s*=\s*useRef</,
          `${relPath} must track copiedMdTimerRef`
        );
        assert.match(
          source,
          /clearTimeout\(copiedMdTimerRef\.current\)/,
          `${relPath} must clear copiedMdTimerRef`
        );
      }
      assert.match(
        source,
        /copiedUrlTimerRef\s*=\s*useRef</,
        `${relPath} must track copiedUrlTimerRef`
      );
      assert.match(
        source,
        /clearTimeout\(copiedUrlTimerRef\.current\)/,
        `${relPath} must clear copiedUrlTimerRef`
      );
      assert.match(
        source,
        /mountedRef\.current\s*=\s*false/,
        `${relPath} must track unmount`
      );
      assert.match(
        source,
        /URL\.revokeObjectURL\(objectUrl\)/,
        `${relPath} must revoke objectUrl in finally`
      );
    }
  });
});
