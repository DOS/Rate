import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import type { RateSupabaseClient } from '../types.js';
import {
  escapeHtml,
  fetchResendUnsubscribedEmails,
  formatAlertVndPrice,
  normalizeAlertLocale,
  parseResendContactsPage,
  parseResendSendEmailId,
  renderPriceAlertEmail,
  sanitizeUtf16WellFormed,
  sendPriceAlertEmail,
  stripHeaderCrLf,
  validateHttpsSiteOrigin,
  validateHttpsUrl,
  validateResendApiKey,
  validateResendAudienceId,
  validateSenderFromAddress,
  type FetchResendUnsubscribedOptions,
  type RenderPriceAlertEmailInput,
  type SendPriceAlertEmailInput,
} from '../alert-mailer.js';
import {
  ALERT_UNSUBSCRIBE_SIGNING_PREFIX,
  assertValidAlertUnsubscribeSecret,
  normalizeAlertSubscriberEmail,
  signAlertUnsubscribeToken,
  verifyAlertUnsubscribeToken,
  type SignAlertUnsubscribeTokenInput,
} from '../alert-unsubscribe-token.js';
import {
  ALERT_COOLDOWN_MS,
  buildCanonicalAlertProductUrl,
  getWorkerRateClient,
  isAlertPastCooldown,
  parsePriceAlertsDigestArgs,
  runPriceAlertsDigest,
  runPriceAlertsDigestCli,
  type AlertMasterProductRow,
} from '../jobs/price-alerts-digest.js';

const TEST_SECRET = ['01234567', '89abcdef'].join('').repeat(2);
const TEST_RESEND_KEY = ['re', 'price', 'alert', 'guard'].join('_');
const TEST_ALERT_ID = '11111111-2222-4333-8444-555555555555';
const TEST_MASTER_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const TEST_OFFER_ID = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
const TEST_MERCHANT_ID = 'cccccccc-dddd-4eee-8fff-111111111111';
const TEST_CATEGORY_ID = 'dddddddd-eeee-4fff-8aaa-222222222222';
const TEST_EMAIL = 'buyer@example.com';
const TEST_NOW_SEC = 1_795_392_000;
const TEST_NOW_DATE = new Date(TEST_NOW_SEC * 1000);

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function makeSparseHoleWatchProxy<T>(
  length: number,
  populated: ReadonlyMap<number, T>
): { readonly proxy: T[]; readonly holeReads: string[] } {
  const target: T[] = [];
  target.length = length;
  for (const [idx, val] of populated.entries()) {
    Object.defineProperty(target, idx, {
      value: val,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  const holeReads: string[] = [];
  const proxy = new Proxy(target, {
    get(obj, prop, receiver) {
      if (
        typeof prop === 'string' &&
        /^(?:0|[1-9]\d*)$/.test(prop) &&
        !Object.prototype.hasOwnProperty.call(obj, prop)
      ) {
        holeReads.push(`get:${prop}`);
      }
      return Reflect.get(obj, prop, receiver);
    },
    has(obj, prop) {
      if (
        typeof prop === 'string' &&
        /^(?:0|[1-9]\d*)$/.test(prop) &&
        !Object.prototype.hasOwnProperty.call(obj, prop)
      ) {
        holeReads.push(`has:${prop}`);
      }
      return Reflect.has(obj, prop);
    },
    getOwnPropertyDescriptor(obj, prop) {
      if (
        typeof prop === 'string' &&
        /^(?:0|[1-9]\d*)$/.test(prop) &&
        !Object.prototype.hasOwnProperty.call(obj, prop)
      ) {
        holeReads.push(`desc:${prop}`);
      }
      return Reflect.getOwnPropertyDescriptor(obj, prop);
    },
  });
  return { proxy, holeReads };
}

class CustomBox {
  readonly locale = 'en';
  readonly productName = 'Custom Box Product';
  readonly targetPrice = 10_000_000;
  readonly bestPrice = 9_000_000;
  readonly merchantName = 'Custom Store';
  readonly productUrl = 'https://rate.vn/smartphones/custom-box';
  readonly unsubscribeToken = signAlertUnsubscribeToken(
    {
      alertId: TEST_ALERT_ID,
      email: TEST_EMAIL,
      masterProductId: TEST_MASTER_ID,
      issuedAtUnixSec: TEST_NOW_SEC,
    },
    TEST_SECRET
  );
}

function makeValidToken(): string {
  return signAlertUnsubscribeToken(
    {
      alertId: TEST_ALERT_ID,
      email: TEST_EMAIL,
      masterProductId: TEST_MASTER_ID,
      issuedAtUnixSec: TEST_NOW_SEC,
    },
    TEST_SECRET
  );
}

function makeBaseRenderInput(): RenderPriceAlertEmailInput {
  return {
    locale: 'vi',
    productName: 'iPhone 17 Pro 256GB',
    targetPrice: 28_000_000,
    bestPrice: 26_500_000,
    merchantName: 'CellphoneS',
    productUrl: 'https://rate.vn/smartphones/iphone-17-pro-256gb',
    unsubscribeToken: makeValidToken(),
    isAllTimeLow90d: true,
  };
}

function withThrowingGetter<T extends object>(obj: T, key: string): T {
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`hostile getter on ${key}`);
    },
  });
  return obj;
}

function withPollutedArrayIndexSetter<T>(fn: () => T): T {
  const prev = Object.getOwnPropertyDescriptor(Array.prototype, '0');
  Object.defineProperty(Array.prototype, '0', {
    configurable: true,
    enumerable: false,
    get() {
      return undefined;
    },
    set() {
      throw new Error('Array.prototype[0] setter must not be triggered');
    },
  });
  try {
    return fn();
  } finally {
    if (prev) {
      Object.defineProperty(Array.prototype, '0', prev);
    } else {
      Reflect.deleteProperty(Array.prototype, '0');
    }
  }
}

function createTableMockSupabase(tables: Record<string, unknown>): RateSupabaseClient {
  const served = new Set<string>();
  const makeQuery = (tableName: string) => {
    const query: Record<string, unknown> = {
      select() {
        return query;
      },
      eq() {
        return query;
      },
      not() {
        return query;
      },
      or() {
        return query;
      },
      in() {
        return query;
      },
      gt() {
        return query;
      },
      gte() {
        return query;
      },
      lte() {
        return query;
      },
      order() {
        return query;
      },
      limit() {
        return query;
      },
      update() {
        return {
          eq: async () => ({ error: null }),
        };
      },
      then(
        onFulfilled: (value: { data: unknown; error: null }) => unknown,
        onRejected?: (reason: unknown) => unknown
      ) {
        const rows =
          !served.has(tableName) && Object.prototype.hasOwnProperty.call(tables, tableName)
            ? tables[tableName]
            : [];
        served.add(tableName);
        return Promise.resolve({ data: rows, error: null }).then(onFulfilled, onRejected);
      },
    };
    return query;
  };
  return {
    from(tableName: string) {
      return makeQuery(tableName);
    },
  } as unknown as RateSupabaseClient;
}

test('alert-mailer rejects revoked Proxies and non-plain objects without leaking Proxy TypeError', async () => {
  const revoked = makeRevokedProxy();
  const nonPlainObjects: unknown[] = [
    revoked,
    new Date(),
    new Map(),
    new Set(),
    /regex/,
    new CustomBox(),
    null,
    undefined,
    42,
    'string',
    [],
  ];

  for (const bad of nonPlainObjects) {
    assert.throws(
      () => renderPriceAlertEmail(bad as RenderPriceAlertEmailInput),
      /Email render input must be an object\./
    );
    await assert.rejects(
      () => sendPriceAlertEmail(bad as SendPriceAlertEmailInput),
      /Email send input must be a plain object\./
    );
    await assert.rejects(
      () => fetchResendUnsubscribedEmails(bad as FetchResendUnsubscribedOptions),
      /Resend unsubscribe fetch options must be a plain object\./
    );
  }

  assert.equal(escapeHtml(revoked), '');
  assert.equal(stripHeaderCrLf(revoked), '');
  assert.equal(sanitizeUtf16WellFormed(revoked), '');
  assert.equal(normalizeAlertLocale(revoked), 'vi');
  assert.throws(() => validateHttpsSiteOrigin(revoked), /siteOrigin must be an https:\/\//);
  assert.throws(() => validateHttpsUrl(revoked, 'bad\r\nlabel'), /bad label must be an https:\/\//);
  assert.throws(() => validateSenderFromAddress(revoked), /ALERT_EMAIL_FROM is required/);
  assert.throws(() => validateResendApiKey(revoked), /RESEND_API_KEY is required/);
  assert.throws(() => validateResendAudienceId(revoked), /RESEND_AUDIENCE_ID must be/);
});

test('alert-mailer survives revoked Proxy thrown from fetchImpl and throwing getters on input', async () => {
  const base = makeBaseRenderInput();
  const revoked = makeRevokedProxy();

  await assert.rejects(
    () =>
      sendPriceAlertEmail({
        ...base,
        toEmail: TEST_EMAIL,
        fromEmail: 'alerts@rate.vn',
        resendApiKey: TEST_RESEND_KEY,
        fetchImpl: async () => {
          throw revoked;
        },
      }),
    /Resend POST \/emails request failed\./
  );

  await assert.rejects(
    () =>
      fetchResendUnsubscribedEmails({
        resendApiKey: TEST_RESEND_KEY,
        audienceId: 'aud_12345',
        fetchImpl: async () => {
          throw revoked;
        },
      }),
    /Resend GET \/audiences\/contacts request failed\./
  );

  const throwingProductName = withThrowingGetter({ ...base }, 'productName');
  const rendered = renderPriceAlertEmail(throwingProductName);
  assert.equal(rendered.locale, 'vi');
  assert.ok(rendered.subject.includes('Rate.vn Product'));
  const parsedUnsub = new URL(rendered.unsubscribeUrl);
  assert.equal(parsedUnsub.protocol, 'https:');
  assert.equal(parsedUnsub.pathname, '/api/v1/rate/watchlist/unsubscribe');

  const throwingBestPrice = withThrowingGetter({ ...base }, 'bestPrice');
  assert.throws(
    () => renderPriceAlertEmail(throwingBestPrice),
    /bestPrice must be a finite positive VND amount/
  );
});

test('alert-mailer UTF-16 surrogate-pair truncation, numeric normalization, CRLF and HTML escaping', () => {
  // Surrogate pair straddling index 32767..32768 must not split into a lone surrogate.
  const padded = `${'a'.repeat(32_767)}\u{1F680}tail`;
  const escaped = escapeHtml(padded);
  assert.equal(escaped.length, 32_767);
  assert.equal(escaped.includes('\uFFFD'), false);

  // Lone surrogates are healed to U+FFFD without throwing.
  assert.equal(escapeHtml('bad\uD800<tag>'), 'bad\uFFFD&lt;tag&gt;');
  assert.equal(
    stripHeaderCrLf('Line1\r\nBcc: evil@example.com\u2028Line2'),
    'Line1 Bcc: evil@example.com Line2'
  );

  // Numeric edge cases for formatAlertVndPrice: -0, NaN, Infinity, huge values, invalid locale.
  assert.equal(formatAlertVndPrice(-0, 'vi'), '0 ₫');
  assert.equal(formatAlertVndPrice(Number.NaN, 'en'), '0 VND');
  assert.equal(formatAlertVndPrice(Number.POSITIVE_INFINITY, 'cs' as 'vi'), '0 ₫');
  assert.equal(formatAlertVndPrice(Number.NEGATIVE_INFINITY, 'vi'), '0 ₫');
  assert.equal(formatAlertVndPrice(1e30, 'en'), '9,007,199,254,740,991 VND');
  assert.equal(formatAlertVndPrice(1234567, 'invalid-locale' as 'vi'), '1.234.567 ₫');

  // Non-finite / negative / -0 prices rejected in renderPriceAlertEmail.
  for (const badPrice of [
    -0,
    0,
    -100,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ]) {
    assert.throws(
      () => renderPriceAlertEmail({ ...makeBaseRenderInput(), bestPrice: badPrice }),
      /bestPrice/
    );
  }

  // Strict HTTPS origin and URL validation.
  for (const badOrigin of [
    'http://rate.vn',
    'https://localhost',
    'https://127.0.0.1',
    'https://user:pass@rate.vn',
    'https://rate.vn:8443',
    'https://rate.vn/path',
    'https://rate.vn?x=1',
    'https://rate.vn#frag',
  ]) {
    assert.throws(() => validateHttpsSiteOrigin(badOrigin));
  }
});

test('alert-mailer resists Array.prototype numeric setter pollution and parses Resend JSON safely', () => {
  withPollutedArrayIndexSetter(() => {
    const rendered = renderPriceAlertEmail(makeBaseRenderInput());
    assert.ok(rendered.html.includes('iPhone 17 Pro 256GB'));
    assert.ok(rendered.headers['List-Unsubscribe'].startsWith('<https://'));

    const page = parseResendContactsPage(
      JSON.stringify({
        data: [
          { id: 'c1', email: 'STOP@Example.com', unsubscribed: true },
          { id: 'c2', email: 'keep@example.com', unsubscribed: false },
        ],
        has_more: false,
      })
    );
    assert.deepEqual(page.unsubscribedEmails, ['stop@example.com']);
    assert.equal(page.lastId, 'c2');
    assert.equal(parseResendSendEmailId('{"id":"msg_1\\r\\n2"}'), 'msg_1 2');
    const parsedArgs = parsePriceAlertsDigestArgs(['--dry-run', '--limit=25']);
    assert.deepEqual(parsedArgs, { apply: false, dryRun: true, limit: 25 });
  });
});

test('alert-unsubscribe-token rejects revoked Proxies, non-plain objects, -0, lone surrogates, and case-variant unsafe keys', () => {
  const revoked = makeRevokedProxy();
  const validToken = makeValidToken();

  assert.equal(normalizeAlertSubscriberEmail(revoked), null);
  assert.equal(normalizeAlertSubscriberEmail('user\uD800@example.com'), null);
  assert.throws(() => assertValidAlertUnsubscribeSecret(revoked));
  assert.throws(() => assertValidAlertUnsubscribeSecret(`${'a'.repeat(32)}\uD800`));

  for (const bad of [revoked, new Date(), new Map(), new Set(), /x/, new CustomBox(), null, []]) {
    assert.throws(
      () => signAlertUnsubscribeToken(bad as SignAlertUnsubscribeTokenInput, TEST_SECRET),
      /Token input must be a plain object\./
    );
    assert.throws(
      () => verifyAlertUnsubscribeToken(validToken, TEST_SECRET, bad as { nowUnixSec?: number }),
      /Verify options must be a plain object\./
    );
  }

  assert.deepEqual(verifyAlertUnsubscribeToken(revoked, TEST_SECRET), {
    ok: false,
    reason: 'malformed_token',
  });

  // -0 in issuedAtUnixSec is rejected; -0 in nowUnixSec is normalized to 0.
  assert.throws(
    () =>
      signAlertUnsubscribeToken(
        {
          alertId: TEST_ALERT_ID,
          email: TEST_EMAIL,
          masterProductId: TEST_MASTER_ID,
          issuedAtUnixSec: -0,
        },
        TEST_SECRET
      ),
    /issuedAtUnixSec must be a positive safe integer\./
  );

  const verifiedAtNegZero = verifyAlertUnsubscribeToken(validToken, TEST_SECRET, {
    nowUnixSec: -0,
  });
  assert.equal(verifiedAtNegZero.ok, true);

  for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.throws(
      () => verifyAlertUnsubscribeToken(validToken, TEST_SECRET, { nowUnixSec: badNow }),
      /nowUnixSec must be a finite number\./
    );
  }

  // Case-variant unsafe payload key is rejected even with valid HMAC signature.
  const hostileJson =
    '{"v":1,"aid":"11111111-2222-4333-8444-555555555555","email":"buyer@example.com","mid":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee","iat":1795392000,"exp":1803168000,"__PROTO__":{}}';
  const payloadB64 = Buffer.from(hostileJson, 'utf8').toString('base64url');
  const sigB64 = createHmac('sha256', Buffer.from(TEST_SECRET, 'utf8'))
    .update(`${ALERT_UNSUBSCRIBE_SIGNING_PREFIX}${payloadB64}`, 'utf8')
    .digest('base64url');
  assert.deepEqual(verifyAlertUnsubscribeToken(`v1.${payloadB64}.${sigB64}`, TEST_SECRET), {
    ok: false,
    reason: 'invalid_payload',
  });

  // Throwing getter on input fails closed.
  const throwingEmailInput = withThrowingGetter(
    {
      alertId: TEST_ALERT_ID,
      email: TEST_EMAIL,
      masterProductId: TEST_MASTER_ID,
      issuedAtUnixSec: TEST_NOW_SEC,
    },
    'email'
  );
  assert.throws(
    () => signAlertUnsubscribeToken(throwingEmailInput, TEST_SECRET),
    /Invalid subscriber email/
  );
});

test('price-alerts-digest parsePriceAlertsDigestArgs rejects revoked Proxy, sparse arrays without probing holes, lone surrogates, and bad limits', () => {
  const revoked = makeRevokedProxy();
  assert.throws(
    () => parsePriceAlertsDigestArgs(revoked as readonly string[]),
    /CLI argv must be an array\./
  );

  // Sparse array with 1e7 length must fail without probing any hole.
  const hugeSparse = makeSparseHoleWatchProxy<string>(
    10_000_001,
    new Map([[10_000_000, '--dry-run']])
  );
  assert.throws(
    () => parsePriceAlertsDigestArgs(hugeSparse.proxy),
    /CLI argv must be a valid bounded array\./
  );
  assert.deepEqual(hugeSparse.holeReads, []);

  // Smaller sparse array within MAX_DENSE_ARRAY_ITEMS must also reject without probing any hole.
  const smallSparse = makeSparseHoleWatchProxy<string>(500, new Map([[499, '--dry-run']]));
  assert.throws(
    () => parsePriceAlertsDigestArgs(smallSparse.proxy),
    /CLI argv must not contain sparse holes\./
  );
  assert.deepEqual(smallSparse.holeReads, []);

  // Throwing element getter and lone surrogate are rejected cleanly.
  const throwingArgv = ['--dry-run'];
  Object.defineProperty(throwingArgv, 0, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('argv getter boom');
    },
  });
  assert.throws(
    () => parsePriceAlertsDigestArgs(throwingArgv),
    /CLI argument at index 0 could not be read\./
  );
  assert.throws(
    () => parsePriceAlertsDigestArgs(['--limit=10\uD800']),
    /contains control characters/
  );
  assert.throws(() => parsePriceAlertsDigestArgs(['--limit=0']), /--limit must be an integer/);
  assert.throws(() => parsePriceAlertsDigestArgs(['--limit=999999']), /--limit must be an integer/);
});

test('price-alerts-digest guards revoked Proxies on cooldown, URL builder, worker client, and CLI runners', async () => {
  const revoked = makeRevokedProxy();

  assert.equal(isAlertPastCooldown(null, revoked as Date), false);
  assert.equal(isAlertPastCooldown(revoked as string, TEST_NOW_DATE), false);
  assert.equal(
    isAlertPastCooldown(
      new Date(TEST_NOW_DATE.getTime() - ALERT_COOLDOWN_MS).toISOString(),
      TEST_NOW_DATE
    ),
    true
  );

  assert.equal(
    buildCanonicalAlertProductUrl(revoked as AlertMasterProductRow, new Map<string, string>()),
    null
  );
  const urlWithRevokedCatMap = buildCanonicalAlertProductUrl(
    {
      id: TEST_MASTER_ID,
      slug: 'iphone-17-pro',
      name: 'iPhone 17 Pro',
      status: 'published',
      category_id: TEST_CATEGORY_ID,
    },
    revoked as ReadonlyMap<string, string>
  );
  assert.ok(urlWithRevokedCatMap !== null);
  assert.equal(new URL(urlWithRevokedCatMap).pathname, '/smartphones/iphone-17-pro');

  await assert.rejects(
    () => getWorkerRateClient(revoked as NodeJS.ProcessEnv),
    /Worker env must be a plain object\./
  );
  await assert.rejects(
    () => getWorkerRateClient({}, revoked as Record<string, never>),
    /Worker client deps must be a plain object\./
  );
  await assert.rejects(
    () => runPriceAlertsDigestCli(['--dry-run'], revoked as Record<string, never>),
    /CLI runners must be a plain object\./
  );
  await assert.rejects(
    () => runPriceAlertsDigest(revoked as RateSupabaseClient),
    /Supabase client method "from" is not available\./
  );
  const mockSupabase = createTableMockSupabase({});
  await assert.rejects(
    () => runPriceAlertsDigest(mockSupabase, revoked as Record<string, never>),
    /Digest options must be a plain object\./
  );
  await assert.rejects(
    () => runPriceAlertsDigest(mockSupabase, { now: revoked as Date }),
    /options\.now must be a valid Date\./
  );
  await assert.rejects(
    () =>
      runPriceAlertsDigest(mockSupabase, {
        unsubscribedEmails: revoked as ReadonlySet<string>,
      }),
    /options\.unsubscribedEmails must be a Set or array of strings\./
  );
});

test('runPriceAlertsDigest handles sparse DB rows without probing holes, skips throwing row objects, and survives revoked Proxy send errors', async () => {
  const validAlert = {
    id: TEST_ALERT_ID,
    master_product_id: TEST_MASTER_ID,
    subscriber_email: TEST_EMAIL,
    target_price: 28_000_000,
    locale: 'vi',
    is_active: true,
    last_triggered_at: null,
    created_at: '2026-11-01T00:00:00.000Z',
  };
  const throwingAlert = withThrowingGetter({ ...validAlert }, 'target_price');
  const badPriceAlert = {
    ...validAlert,
    id: '22222222-2222-4333-8444-555555555555',
    target_price: Number.NaN,
  };
  const negZeroPriceAlert = {
    ...validAlert,
    id: '33333333-2222-4333-8444-555555555555',
    target_price: -0,
  };

  const sparseAlerts = makeSparseHoleWatchProxy<unknown>(
    505,
    new Map<number, unknown>([
      [0, throwingAlert],
      [1, badPriceAlert],
      [2, negZeroPriceAlert],
      [500, validAlert],
    ])
  );

  const validMaster = {
    id: TEST_MASTER_ID,
    slug: 'iphone-17-pro-256gb',
    name: 'iPhone 17 Pro 256GB',
    status: 'published',
    category_id: TEST_CATEGORY_ID,
  };
  const throwingMaster = withThrowingGetter({ ...validMaster }, 'status');
  const sparseMasters = makeSparseHoleWatchProxy<unknown>(
    505,
    new Map<number, unknown>([
      [0, throwingMaster],
      [500, validMaster],
    ])
  );

  const validOffer = {
    id: TEST_OFFER_ID,
    cluster_id: TEST_MASTER_ID,
    merchant_id: TEST_MERCHANT_ID,
    platform: 'cellphones',
    price_current: 26_500_000,
    availability: 'in_stock',
    stock: 10,
    origin: 'crawl',
  };
  const throwingOffer = withThrowingGetter({ ...validOffer }, 'price_current');
  const sparseOffers = makeSparseHoleWatchProxy<unknown>(
    505,
    new Map<number, unknown>([
      [0, throwingOffer],
      [500, validOffer],
    ])
  );

  const validCategory = { id: TEST_CATEGORY_ID, slug: 'smartphones' };
  const throwingCategory = withThrowingGetter({ ...validCategory }, 'slug');
  const sparseCategories = makeSparseHoleWatchProxy<unknown>(
    505,
    new Map<number, unknown>([
      [0, throwingCategory],
      [500, validCategory],
    ])
  );

  const validMerchant = {
    id: TEST_MERCHANT_ID,
    name: 'CellphoneS',
    platform: 'cellphones',
    is_official: true,
    archived_at: null,
  };
  const throwingMerchant = withThrowingGetter({ ...validMerchant }, 'name');
  const sparseMerchants = makeSparseHoleWatchProxy<unknown>(
    505,
    new Map<number, unknown>([
      [0, throwingMerchant],
      [500, validMerchant],
    ])
  );

  const validHistory = {
    id: 1,
    product_id: TEST_OFFER_ID,
    price: 27_000_000,
    recorded_at: new Date(TEST_NOW_DATE.getTime() - 5 * 24 * 60 * 60 * 1000).toISOString(),
    origin: 'crawl',
  };
  const throwingHistory = withThrowingGetter({ ...validHistory }, 'price');
  const sparseHistory = makeSparseHoleWatchProxy<unknown>(
    505,
    new Map<number, unknown>([
      [0, throwingHistory],
      [500, validHistory],
    ])
  );

  const sparseUnsub = makeSparseHoleWatchProxy<unknown>(
    10_000_002,
    new Map<number, unknown>([[10_000_000, 'other@example.com']])
  );

  const supabase = createTableMockSupabase({
    price_alerts: sparseAlerts.proxy,
    master_products: sparseMasters.proxy,
    categories: sparseCategories.proxy,
    products: sparseOffers.proxy,
    merchants: sparseMerchants.proxy,
    price_history: sparseHistory.proxy,
  });

  const revokedErr = makeRevokedProxy();

  const summary = await runPriceAlertsDigest(supabase, {
    apply: true,
    limit: 10,
    now: TEST_NOW_DATE,
    unsubscribeSecret: TEST_SECRET,
    resendApiKey: TEST_RESEND_KEY,
    fromEmail: 'alerts@rate.vn',
    unsubscribedEmails: sparseUnsub.proxy as unknown as ReadonlySet<string>,
    sendEmail: async () => {
      throw revokedErr;
    },
  });

  assert.equal(summary.scannedAlerts, 4);
  assert.equal(summary.skippedInactiveOrInvalid, 3);
  assert.equal(summary.eligibleAlerts, 1);
  assert.equal(summary.plannedAlerts, 1);
  assert.equal(summary.emailsSent, 0);
  assert.equal(summary.emailsFailed, 1);
  assert.equal(summary.atl90dCount, 1);
  assert.equal(summary.candidates.length, 1);
  assert.equal(
    new URL(summary.candidates[0]!.productUrl).pathname,
    '/smartphones/iphone-17-pro-256gb'
  );

  // Deterministic hole-watch assertions:
  // - sparseUnsub (1e7 length) goes directly into price-alerts-digest.ts denseArrayElements: zero hole traps.
  // - DB tables pass through paging.ts fetchByKey (out of scope): zero hole value reads (`get:`).
  assert.deepEqual(sparseUnsub.holeReads, []);
  for (const watcher of [
    sparseAlerts,
    sparseMasters,
    sparseOffers,
    sparseCategories,
    sparseMerchants,
    sparseHistory,
  ]) {
    assert.deepEqual(
      watcher.holeReads.filter(entry => entry.startsWith('get:')),
      []
    );
  }
});
