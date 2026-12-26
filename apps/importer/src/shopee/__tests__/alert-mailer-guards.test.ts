import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import {
  DEFAULT_RATE_SITE_ORIGIN,
  DEFAULT_RESEND_TIMEOUT_MS,
  MAX_RESEND_SUPPRESSION_PAGES,
  RESEND_API_BASE_URL,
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

const STUB_RESEND_KEY = ['re', 'mailer', 'guard', 'stub'].join('_');
const VALID_UNSUB_TOKEN =
  'v1.eyJ2IjoxLCJhaWQiOiIxMTExMTExMS0yMjIyLTQzMzMtODQ0NC01NTU1NTU1NTU1NTUiLCJlbWFpbCI6ImJ1eWVyQGV4YW1wbGUuY29tIiwibWlkIjoiYWFhYWFhYWEtYmJiYi00Y2NjLThkZGQtZWVlZWVlZWVlZWVlIiwiaWF0IjoxNzk1MzkyMDAwLCJleHAiOjE4MDMxNjgwMDB9.haDExk57Wy2MRQQnS4OKsQE_aZSabI0M0vqP6EcnJT8';

const BASE_RENDER_INPUT: RenderPriceAlertEmailInput = {
  locale: 'vi',
  productName: 'iPhone 17 256GB',
  targetPrice: 25_000_000,
  bestPrice: 24_000_000,
  merchantName: 'ShopDunk',
  productUrl: 'https://rate.vn/smartphones/iphone-17-256gb',
  unsubscribeToken: VALID_UNSUB_TOKEN,
  isAllTimeLow90d: true,
};

async function withPollutedPrototypes<T>(
  objectEntries: Record<string | symbol, PropertyDescriptor | unknown>,
  arrayEntries: Record<string | number | symbol, PropertyDescriptor | unknown>,
  fn: () => Promise<T> | T
): Promise<T> {
  assert.equal(
    Object.prototype.hasOwnProperty.call(objectEntries, 'then'),
    false,
    'Never define "then" on Object.prototype during async tests'
  );

  const prevObj = new Map<PropertyKey, PropertyDescriptor | undefined>();
  const prevArr = new Map<PropertyKey, PropertyDescriptor | undefined>();

  for (const key of Reflect.ownKeys(objectEntries)) {
    prevObj.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
  }
  for (const key of Reflect.ownKeys(arrayEntries)) {
    prevArr.set(key, Object.getOwnPropertyDescriptor(Array.prototype, key));
  }

  const toSafeDescriptor = (raw: unknown): PropertyDescriptor => {
    const d = Object.create(null) as PropertyDescriptor;
    if (
      raw &&
      typeof raw === 'object' &&
      (Object.hasOwn(raw, 'value') || Object.hasOwn(raw, 'get') || Object.hasOwn(raw, 'set'))
    ) {
      const src = raw as PropertyDescriptor;
      if (Object.hasOwn(src, 'configurable')) d.configurable = src.configurable;
      if (Object.hasOwn(src, 'enumerable')) d.enumerable = src.enumerable;
      if (Object.hasOwn(src, 'writable')) d.writable = src.writable;
      if (Object.hasOwn(src, 'value')) d.value = src.value;
      if (Object.hasOwn(src, 'get')) d.get = src.get;
      if (Object.hasOwn(src, 'set')) d.set = src.set;
      return d;
    }
    d.value = raw;
    d.configurable = true;
    d.writable = true;
    return d;
  };

  try {
    const arrKeys = Reflect.ownKeys(arrayEntries);
    for (let i = 0; i < arrKeys.length; i += 1) {
      const key = arrKeys[i]!;
      Object.defineProperty(
        Array.prototype,
        key,
        toSafeDescriptor((arrayEntries as Record<PropertyKey, unknown>)[key])
      );
    }
    const objKeys = Reflect.ownKeys(objectEntries);
    for (let i = 0; i < objKeys.length; i += 1) {
      const key = objKeys[i]!;
      Object.defineProperty(
        Object.prototype,
        key,
        toSafeDescriptor((objectEntries as Record<PropertyKey, unknown>)[key])
      );
    }
    return await fn();
  } finally {
    for (const key of prevObj.keys()) {
      const prev = prevObj.get(key);
      if (prev) {
        Object.defineProperty(Object.prototype, key, toSafeDescriptor(prev));
      } else {
        Reflect.deleteProperty(Object.prototype, key);
      }
    }
    for (const key of prevArr.keys()) {
      const prev = prevArr.get(key);
      if (prev) {
        Object.defineProperty(Array.prototype, key, toSafeDescriptor(prev));
      } else {
        Reflect.deleteProperty(Array.prototype, key);
      }
    }
  }
}

function withThrowingGetter<T extends object>(target: T, key: string): T {
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`raw getter boom on ${key}`);
    },
  });
  return target;
}

test('renderPriceAlertEmail rejects non-plain objects, survives throwing getters, accepts null-prototype inputs, and blocks prototype pollution', async () => {
  const protoThrowProxy = new Proxy(
    {},
    {
      getPrototypeOf() {
        throw new Error('getPrototypeOf trap boom');
      },
    }
  );

  for (const badInput of [
    undefined,
    null,
    'render',
    123,
    true,
    [],
    Object.assign([], BASE_RENDER_INPUT),
    new Date(),
    Object.assign(new Date(), BASE_RENDER_INPUT),
    new Map(),
    new Set(),
    /regex/,
    Object.create(BASE_RENDER_INPUT),
    protoThrowProxy,
  ]) {
    assert.throws(
      () => renderPriceAlertEmail(badInput as RenderPriceAlertEmailInput),
      /Email render input must be an object\./
    );
  }

  // Null-prototype inputs render cleanly with exact locale, UTF-16, escaping, and https:// headers.
  const nullProtoInput = Object.assign(Object.create(null), {
    ...BASE_RENDER_INPUT,
    locale: 'en',
    productName: 'Phone \uD800 <script>alert(1)</script>\r\nBcc:x@evil.example',
    merchantName: 'Shop "Best" & \'True\'',
  }) as RenderPriceAlertEmailInput;
  const renderedNullProto = renderPriceAlertEmail(nullProtoInput);
  assert.equal(renderedNullProto.locale, 'en');
  assert.equal(renderedNullProto.subject.includes('\r'), false);
  assert.equal(renderedNullProto.subject.includes('\n'), false);
  assert.equal(
    (renderedNullProto.html as string & { isWellFormed(): boolean }).isWellFormed(),
    true
  );
  assert.equal(
    (renderedNullProto.text as string & { isWellFormed(): boolean }).isWellFormed(),
    true
  );
  assert.equal(renderedNullProto.html.includes('<script>'), false);
  assert.ok(renderedNullProto.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(renderedNullProto.unsubscribeUrl.startsWith(`${DEFAULT_RATE_SITE_ORIGIN}/`));
  assert.equal(
    renderedNullProto.headers['List-Unsubscribe'],
    `<${renderedNullProto.unsubscribeUrl}>`
  );

  // Throwing getters on required fields throw canonical validation errors without leaking raw getter errors.
  for (const [field, expectedMsg] of [
    ['productUrl', 'productUrl must be an https:// URL.'],
    ['unsubscribeToken', 'unsubscribeToken is missing or malformed.'],
    ['bestPrice', 'bestPrice must be a finite positive VND amount.'],
    ['targetPrice', 'targetPrice must be a finite positive VND amount.'],
  ] as const) {
    const obj: Record<string, unknown> = { ...BASE_RENDER_INPUT };
    withThrowingGetter(obj, field);
    assert.throws(() => renderPriceAlertEmail(obj as unknown as RenderPriceAlertEmailInput), {
      message: expectedMsg,
    });
  }

  // Throwing getters on optional/defaulted fields fall back safely.
  const optionalGetterInput: Record<string, unknown> = {
    productUrl: BASE_RENDER_INPUT.productUrl,
    unsubscribeToken: BASE_RENDER_INPUT.unsubscribeToken,
    bestPrice: BASE_RENDER_INPUT.bestPrice,
    targetPrice: BASE_RENDER_INPUT.targetPrice,
  };
  for (const optField of [
    'locale',
    'siteOrigin',
    'productName',
    'merchantName',
    'isAllTimeLow90d',
  ]) {
    withThrowingGetter(optionalGetterInput, optField);
  }
  const renderedFallback = renderPriceAlertEmail(
    optionalGetterInput as unknown as RenderPriceAlertEmailInput
  );
  assert.equal(renderedFallback.locale, 'vi');
  assert.ok(renderedFallback.unsubscribeUrl.startsWith('https://rate.vn/'));
  assert.ok(renderedFallback.html.includes('Rate Product'));
  assert.ok(renderedFallback.html.includes('Verified Merchant'));
  assert.equal(renderedFallback.html.includes('ATL'), false);

  // Prototype pollution on Object.prototype and Array.prototype cannot inject fields or break rendering.
  await withPollutedPrototypes(
    {
      locale: 'en',
      siteOrigin: 'https://evil.example',
      productUrl: 'https://evil.example/phish',
      unsubscribeToken: VALID_UNSUB_TOKEN,
      productName: 'Polluted Product',
      merchantName: 'Polluted Merchant',
      bestPrice: 1_000,
      targetPrice: 2_000,
      isAllTimeLow90d: true,
    },
    {
      0: 'polluted-array-elem',
      1: 'polluted-array-elem-1',
    },
    () => {
      assert.throws(
        () =>
          renderPriceAlertEmail({
            unsubscribeToken: VALID_UNSUB_TOKEN,
            bestPrice: 100_000,
            targetPrice: 200_000,
          } as unknown as RenderPriceAlertEmailInput),
        { message: 'productUrl must be an https:// URL.' }
      );
      assert.throws(
        () =>
          renderPriceAlertEmail({
            productUrl: BASE_RENDER_INPUT.productUrl,
            bestPrice: 100_000,
            targetPrice: 200_000,
          } as unknown as RenderPriceAlertEmailInput),
        { message: 'unsubscribeToken is missing or malformed.' }
      );
      assert.throws(
        () =>
          renderPriceAlertEmail({
            productUrl: BASE_RENDER_INPUT.productUrl,
            unsubscribeToken: VALID_UNSUB_TOKEN,
            targetPrice: 200_000,
          } as unknown as RenderPriceAlertEmailInput),
        { message: 'bestPrice must be a finite positive VND amount.' }
      );
      assert.throws(
        () =>
          renderPriceAlertEmail({
            productUrl: BASE_RENDER_INPUT.productUrl,
            unsubscribeToken: VALID_UNSUB_TOKEN,
            bestPrice: 100_000,
          } as unknown as RenderPriceAlertEmailInput),
        { message: 'targetPrice must be a finite positive VND amount.' }
      );

      const cleanMinimal = renderPriceAlertEmail({
        productUrl: BASE_RENDER_INPUT.productUrl,
        unsubscribeToken: VALID_UNSUB_TOKEN,
        bestPrice: 100_000,
        targetPrice: 200_000,
        productName: 'Clean Item',
        merchantName: 'Clean Merchant',
      });
      assert.equal(cleanMinimal.locale, 'vi');
      assert.ok(cleanMinimal.unsubscribeUrl.startsWith('https://rate.vn/'));
      assert.equal(cleanMinimal.html.includes('ATL'), false);
    }
  );
});

test('renderPriceAlertEmail preserves exact HTTPS, CRLF, UTF-16, and locale formatting guards', () => {
  assert.throws(
    () =>
      renderPriceAlertEmail({
        ...BASE_RENDER_INPUT,
        siteOrigin: 'http://rate.vn',
      }),
    /siteOrigin must use https:\/\//
  );
  assert.throws(
    () =>
      renderPriceAlertEmail({
        ...BASE_RENDER_INPUT,
        productUrl: 'http://rate.vn/smartphones/iphone-17',
      }),
    /productUrl must use https:\/\//
  );
  assert.throws(
    () =>
      renderPriceAlertEmail({
        ...BASE_RENDER_INPUT,
        siteOrigin: 'https://rate.vn\uD800',
      }),
    /invalid UTF-16 surrogates/
  );
  assert.throws(
    () =>
      renderPriceAlertEmail({
        ...BASE_RENDER_INPUT,
        bestPrice: 0,
      }),
    /bestPrice must be at least 1 VND\./
  );

  assert.equal(normalizeAlertLocale('EN'), 'en');
  assert.equal(normalizeAlertLocale('CS'), 'vi');
  assert.equal(normalizeAlertLocale('fr'), 'vi');
  assert.equal(formatAlertVndPrice(1234567, 'vi'), '1.234.567 ₫');
  assert.equal(formatAlertVndPrice(1234567, 'en'), '1,234,567 VND');
  assert.equal(formatAlertVndPrice(1234567, 'cs' as 'vi'), '1.234.567 ₫');
  assert.equal(sanitizeUtf16WellFormed('hi\uD800there', 50), 'hi\uFFFDthere');
  assert.equal(stripHeaderCrLf('a\r\nb\u2028c\u0007d'), 'a b c d');
  assert.equal(
    escapeHtml('<a href="x">\'&\'</a>'),
    '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;'
  );

  const throwingCoercer = {
    toString() {
      throw new Error('toString trap');
    },
  };
  assert.equal(validateHttpsSiteOrigin('https://rate.vn///'), 'https://rate.vn');
  assert.equal(
    validateHttpsUrl('https://rate.vn/smartphones/p1'),
    'https://rate.vn/smartphones/p1'
  );
  assert.equal(validateResendApiKey(`  ${STUB_RESEND_KEY}  `), STUB_RESEND_KEY);
  assert.equal(validateResendAudienceId('  aud_guard_123  '), 'aud_guard_123');
  assert.equal(validateSenderFromAddress('Rate.vn <ALERTS@rate.vn>'), 'Rate.vn <alerts@rate.vn>');
  assert.throws(
    () => validateHttpsSiteOrigin(throwingCoercer),
    /siteOrigin must be an https:\/\/ URL origin/
  );
  assert.throws(() => validateHttpsUrl(throwingCoercer), /URL must be an https:\/\/ URL/);
  assert.throws(() => validateResendApiKey(throwingCoercer), /RESEND_API_KEY is required/);
  assert.throws(
    () => validateResendAudienceId(throwingCoercer),
    /RESEND_AUDIENCE_ID must be a non-empty/
  );
  assert.throws(() => validateSenderFromAddress(throwingCoercer), /ALERT_EMAIL_FROM is required/);
});

test('parseResendSendEmailId and parseResendContactsPage resist prototype pollution, sparse holes, throwing getters, and malformed JSON', async () => {
  const throwingStrObj = {
    toString() {
      throw new Error('toString boom');
    },
  };
  for (const nonStr of [null, undefined, 123, true, {}, [], throwingStrObj]) {
    assert.equal(parseResendSendEmailId(nonStr as unknown as string), null);
    assert.throws(
      () => parseResendContactsPage(nonStr as unknown as string),
      /returned invalid JSON\./
    );
  }

  // Oversized payloads fail closed cleanly.
  const oversized = 'a'.repeat(4_000_001);
  assert.equal(parseResendSendEmailId(oversized), null);
  assert.throws(() => parseResendContactsPage(oversized), /returned invalid JSON\./);

  // __proto__ member in JSON never sets id or pollutes Object.prototype.
  assert.equal(parseResendSendEmailId('{"__proto__":{"id":"re_evil"}}'), null);
  assert.equal(({} as Record<string, unknown>).id, undefined);

  await withPollutedPrototypes(
    {
      id: {
        configurable: true,
        get() {
          throw new Error('Object.prototype.id getter boom');
        },
      },
      data: {
        configurable: true,
        get() {
          throw new Error('Object.prototype.data getter boom');
        },
      },
      has_more: {
        configurable: true,
        get() {
          throw new Error('Object.prototype.has_more getter boom');
        },
      },
      email: 'proto@example.com',
      unsubscribed: true,
      0: { id: 'c_obj_proto', email: 'obj0@example.com', unsubscribed: true },
    },
    {
      0: { id: 'arr0', email: 'arr0@example.com', unsubscribed: true },
      1: { id: 'arr1', email: 'arr1@example.com', unsubscribed: true },
    },
    () => {
      assert.equal(parseResendSendEmailId('{"status":"ok"}'), null);
      assert.equal(parseResendSendEmailId(JSON.stringify({ id: 're_clean_1\r\n' })), 're_clean_1');

      assert.throws(() => parseResendContactsPage('{"has_more":false}'), /missing data array/);
      assert.throws(() => parseResendContactsPage('{"data":[]}'), /missing boolean has_more/);

      const page = parseResendContactsPage(
        JSON.stringify({
          has_more: true,
          data: [
            { __proto__: { email: 'evil@example.com', unsubscribed: true } },
            {},
            { id: 'c_ok', email: 'User@Example.COM', unsubscribed: true },
          ],
        })
      );
      assert.deepEqual(page, {
        unsubscribedEmails: ['user@example.com'],
        hasMore: true,
        lastId: 'c_ok',
      });
    }
  );
});

test('sendPriceAlertEmail guards non-plain inputs, throwing getters, polluted prototypes, and hostile Response objects', async () => {
  const baseSendInput: SendPriceAlertEmailInput = {
    ...BASE_RENDER_INPUT,
    toEmail: 'Buyer@Example.com',
    fromEmail: 'Rate.vn <alerts@rate.vn>',
    resendApiKey: STUB_RESEND_KEY,
  };

  for (const badInput of [
    null,
    undefined,
    [],
    new Date(),
    new Map(),
    Object.create(baseSendInput),
  ]) {
    await assert.rejects(
      sendPriceAlertEmail(badInput as SendPriceAlertEmailInput),
      /Email send input must be a plain object\./
    );
  }

  // Throwing getter on fetchImpl fails closed cleanly without calling global fetch.
  const throwingFetchInput: Record<string, unknown> = { ...baseSendInput };
  withThrowingGetter(throwingFetchInput, 'fetchImpl');
  await assert.rejects(
    sendPriceAlertEmail(throwingFetchInput as unknown as SendPriceAlertEmailInput),
    /input\.fetchImpl must be a plain data property\./
  );

  // Non-function fetchImpl fails closed cleanly.
  await assert.rejects(
    sendPriceAlertEmail({
      ...baseSendInput,
      fetchImpl: 'not-a-fn' as unknown as typeof fetch,
    }),
    /input\.fetchImpl must be a function\./
  );

  // Hostile Response cases (non-object, invalid/throwing status, ok=false, non-2xx, body cleanup).
  for (const [label, badRes, expectedErr] of [
    ['null response', null, /returned non-object HTTP response/],
    ['array response', [], /returned non-object HTTP response/],
    ['invalid status NaN', { status: Number.NaN, text: async () => '' }, /invalid status code/],
    ['invalid status string', { status: '200', text: async () => '' }, /invalid status code/],
    [
      'status 200 with ok=false',
      { status: 200, ok: false, text: async () => 'denied\r\nnow' },
      /Resend POST \/emails failed with HTTP 200: denied now/,
    ],
    [
      'status 503 with throwing text()',
      {
        status: 503,
        text: async () => {
          throw new Error('body already consumed');
        },
      },
      { message: 'Resend POST /emails failed with HTTP 503' },
    ],
  ] as const) {
    let cancelCalls = 0;
    const responseWithBody =
      badRes && typeof badRes === 'object' && !Array.isArray(badRes)
        ? Object.assign(badRes, {
            body: {
              cancel() {
                cancelCalls += 1;
                return Promise.reject(new Error('cancel rejection should be swallowed'));
              },
            },
          })
        : badRes;
    await assert.rejects(
      sendPriceAlertEmail({
        ...baseSendInput,
        fetchImpl: (async () => responseWithBody) as unknown as typeof fetch,
      }),
      expectedErr,
      label
    );
    if (badRes && typeof badRes === 'object' && !Array.isArray(badRes)) {
      assert.equal(cancelCalls, 1, `${label} must release response body`);
    }
  }

  // Post-2xx body-read failures on POST /emails resolve as delivered ({ id: null, status: 200 })
  // after releasing the body (DOS/Rate#4981), while GET /audiences/contacts still rejects.
  for (const [label, makeBad200, expectedGetErr] of [
    ['missing text method', () => ({ status: 200 }), /missing a text\(\) method/],
    [
      'throwing text getter',
      () => withThrowingGetter({ status: 200 }, 'text'),
      /missing a text\(\) method/,
    ],
    [
      'sync throwing text()',
      () => ({
        status: 200,
        text() {
          throw new Error('raw sync text boom');
        },
      }),
      /response body could not be read\./,
    ],
    [
      'async rejecting text()',
      () => ({
        status: 200,
        text: async () => {
          throw new Error('raw async text boom');
        },
      }),
      /response body could not be read\./,
    ],
    [
      'non-string text() return',
      () => ({ status: 200, text: async () => ({ id: 're_obj' }) }),
      /text\(\) must return a string\./,
    ],
  ] as const) {
    let postCancelCalls = 0;
    const postRes = Object.assign(makeBad200(), {
      body: {
        cancel() {
          postCancelCalls += 1;
          return Promise.reject(new Error('cancel rejection should be swallowed'));
        },
      },
    });
    const delivered = await sendPriceAlertEmail({
      ...baseSendInput,
      fetchImpl: (async () => postRes) as unknown as typeof fetch,
    });
    assert.deepEqual(delivered, { id: null, status: 200 }, label);
    assert.ok(postCancelCalls >= 1, `${label} must release response body on POST /emails`);

    let getCancelCalls = 0;
    const getRes = Object.assign(makeBad200(), {
      body: {
        cancel() {
          getCancelCalls += 1;
          return Promise.reject(new Error('cancel rejection should be swallowed'));
        },
      },
    });
    await assert.rejects(
      fetchResendUnsubscribedEmails({
        resendApiKey: STUB_RESEND_KEY,
        audienceId: 'aud_guard_123',
        fetchImpl: (async () => getRes) as unknown as typeof fetch,
      }),
      expectedGetErr,
      `${label} (GET /audiences/contacts)`
    );
    assert.equal(getCancelCalls, 1, `${label} must release response body on GET`);
  }

  // Throwing status getter fails closed without leaking raw getter exception.
  const throwingStatusRes: Record<string, unknown> = { text: async () => '{}' };
  withThrowingGetter(throwingStatusRes, 'status');
  await assert.rejects(
    sendPriceAlertEmail({
      ...baseSendInput,
      fetchImpl: (async () => throwingStatusRes) as unknown as typeof fetch,
    }),
    { message: 'Resend POST /emails response status could not be read.' }
  );

  // fetchImpl rejecting with throwing error.message getter is safely normalized.
  const hostileErr: Record<string, unknown> = {};
  withThrowingGetter(hostileErr, 'message');
  await assert.rejects(
    sendPriceAlertEmail({
      ...baseSendInput,
      fetchImpl: (async () => {
        throw hostileErr;
      }) as unknown as typeof fetch,
    }),
    { message: 'Resend POST /emails request failed.' }
  );

  // Throwing getters on ok, headers, and body on an otherwise valid 200 Response do not crash.
  const noisyButValidRes: Record<string, unknown> = {
    status: 200,
    text: async () => '{"id":"re_noisy_ok"}',
  };
  withThrowingGetter(noisyButValidRes, 'ok');
  withThrowingGetter(noisyButValidRes, 'headers');
  withThrowingGetter(noisyButValidRes, 'body');

  await withPollutedPrototypes(
    {
      resendApiKey: 're_evil_proto',
      fromEmail: 'Evil <evil@evil.example>',
      toEmail: 'evil@evil.example',
      fetchImpl: () => {
        throw new Error('polluted fetchImpl must never be called');
      },
      timeoutMs: 100,
      status: 500,
      ok: false,
      text: async () => 'polluted text',
      id: 're_proto_id',
      toJSON: () => ({ hacked: true }),
    },
    {
      0: 'polluted-arr-0',
      1: 'polluted-arr-1',
    },
    async () => {
      let sentBodyJson = '';
      const result = await sendPriceAlertEmail({
        ...baseSendInput,
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          sentBodyJson = String(init?.body ?? '');
          return noisyButValidRes as unknown as Response;
        }) as typeof fetch,
      });
      assert.equal(result.status, 200);
      assert.equal(result.id, 're_noisy_ok');
      const parsedBody = JSON.parse(sentBodyJson) as { to: string[]; from: string };
      assert.deepEqual(parsedBody.to, ['buyer@example.com']);
      assert.equal(parsedBody.from, 'Rate.vn <alerts@rate.vn>');

      // Missing status on response cannot fall back to Object.prototype.status.
      await assert.rejects(
        sendPriceAlertEmail({
          ...baseSendInput,
          fetchImpl: (async () =>
            ({
              text: async () => JSON.stringify({ id: 're_spoof' }),
            }) as unknown as Response) as typeof fetch,
        }),
        /invalid status code/
      );

      // Missing own resendApiKey cannot fall back to Object.prototype.resendApiKey.
      await assert.rejects(
        sendPriceAlertEmail({
          ...BASE_RENDER_INPUT,
          toEmail: 'buyer@example.com',
          fromEmail: 'Rate.vn <alerts@rate.vn>',
        } as unknown as SendPriceAlertEmailInput),
        /RESEND_API_KEY is required\./
      );
    }
  );
});

test('fetchResendUnsubscribedEmails guards options, pagination bounds, cursor validation, hostile Responses, and prototype pollution', async () => {
  const baseOpts: FetchResendUnsubscribedOptions = {
    resendApiKey: STUB_RESEND_KEY,
    audienceId: 'aud_guard_123',
  };

  for (const badOpts of [null, undefined, [], new Date(), new Map(), Object.create(baseOpts)]) {
    await assert.rejects(
      fetchResendUnsubscribedEmails(badOpts as FetchResendUnsubscribedOptions),
      /Resend unsubscribe fetch options must be a plain object\./
    );
  }

  const throwingFetchOpts: Record<string, unknown> = { ...baseOpts };
  withThrowingGetter(throwingFetchOpts, 'fetchImpl');
  await assert.rejects(
    fetchResendUnsubscribedEmails(throwingFetchOpts as unknown as FetchResendUnsubscribedOptions),
    /options\.fetchImpl must be a plain data property\./
  );

  // maxPages = 1 rejects on 2nd page when page 1 has has_more = true.
  await assert.rejects(
    fetchResendUnsubscribedEmails({
      ...baseOpts,
      maxPages: 1,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            has_more: true,
            data: [{ id: 'cur_1', email: 'one@example.com', unsubscribed: true }],
          }),
          { status: 200 }
        )) as typeof fetch,
    }),
    /exceeded maxPages \(1\)/
  );

  // Lone UTF-16 surrogate in cursor fails closed.
  await assert.rejects(
    fetchResendUnsubscribedEmails({
      ...baseOpts,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            has_more: true,
            data: [{ id: 'cur_\uD800bad', email: 'one@example.com', unsubscribed: true }],
          }),
          { status: 200 }
        )) as typeof fetch,
    }),
    /without an advancing cursor id/
  );

  // Overlong (>128) cursor fails closed.
  await assert.rejects(
    fetchResendUnsubscribedEmails({
      ...baseOpts,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            has_more: true,
            data: [{ id: 'c'.repeat(129), email: 'one@example.com', unsubscribed: true }],
          }),
          { status: 200 }
        )) as typeof fetch,
    }),
    /without an advancing cursor id/
  );

  // Null-prototype options with throwing timeoutMs/maxPages getters survive and ignore polluted prototypes.
  await withPollutedPrototypes(
    {
      resendApiKey: 're_evil_proto',
      audienceId: 'aud_evil_proto',
      maxPages: 1,
      timeoutMs: 100,
      fetchImpl: () => {
        throw new Error('polluted fetchImpl must never be called');
      },
      data: [{ id: 'proto_c', email: 'proto@example.com', unsubscribed: true }],
      has_more: true,
      email: 'proto@example.com',
      unsubscribed: true,
      id: 'proto_id',
      status: 200,
    },
    {
      0: { id: 'arr_proto', email: 'arrproto@example.com', unsubscribed: true },
      1: { id: 'arr_proto_1', email: 'arrproto1@example.com', unsubscribed: true },
    },
    async () => {
      const nullProtoOpts = Object.assign(Object.create(null), {
        resendApiKey: STUB_RESEND_KEY,
        audienceId: 'aud_guard_123',
        fetchImpl: (async (url: string | URL | Request) => {
          const parsed = new URL(String(url));
          const after = parsed.searchParams.get('after');
          if (after === null) {
            return new Response(
              JSON.stringify({
                has_more: true,
                data: [{ id: 'c_p1', email: 'First@Example.com', unsubscribed: true }],
              }),
              { status: 200 }
            );
          }
          assert.equal(after, 'c_p1');
          return new Response(
            JSON.stringify({
              has_more: false,
              data: [{ id: 'c_p2', email: 'Second@Example.com', unsubscribed: true }],
            }),
            { status: 200 }
          );
        }) as typeof fetch,
      }) as Record<string, unknown>;
      withThrowingGetter(nullProtoOpts, 'timeoutMs');
      withThrowingGetter(nullProtoOpts, 'maxPages');

      const result = await fetchResendUnsubscribedEmails(
        nullProtoOpts as unknown as FetchResendUnsubscribedOptions
      );
      assert.equal(result.size, 2);
      assert.equal(result.has('first@example.com'), true);
      assert.equal(result.has('second@example.com'), true);
    }
  );
});

test('alert-mailer subpath export and built dist artifacts preserve all expected exports', async () => {
  assert.equal(DEFAULT_RATE_SITE_ORIGIN, 'https://rate.vn');
  assert.equal(RESEND_API_BASE_URL, 'https://api.resend.com');
  assert.equal(DEFAULT_RESEND_TIMEOUT_MS, 10_000);
  assert.equal(MAX_RESEND_SUPPRESSION_PAGES, 1000);

  const resolved = import.meta.resolve('@repo/crawlers/shopee/alert-mailer');
  assert.ok(resolved.endsWith('/dist/shopee/alert-mailer.js'));

  const require = createRequire(import.meta.url);
  const pkgDir = require.resolve('@repo/crawlers/package.json').replace(/package\.json$/, '');
  const distJsPath = `${pkgDir}dist/shopee/alert-mailer.js`;
  const distDtsPath = `${pkgDir}dist/shopee/alert-mailer.d.ts`;

  if (fs.existsSync(distJsPath)) {
    assert.ok(
      fs.existsSync(distDtsPath),
      'Missing type declarations: dist/shopee/alert-mailer.d.ts'
    );
    const distMailer = await import('@repo/crawlers/shopee/alert-mailer');
    assert.equal(distMailer.DEFAULT_RATE_SITE_ORIGIN, DEFAULT_RATE_SITE_ORIGIN);
    assert.equal(distMailer.RESEND_API_BASE_URL, RESEND_API_BASE_URL);
    assert.equal(distMailer.DEFAULT_RESEND_TIMEOUT_MS, DEFAULT_RESEND_TIMEOUT_MS);
    assert.equal(distMailer.MAX_RESEND_SUPPRESSION_PAGES, MAX_RESEND_SUPPRESSION_PAGES);
    for (const fnName of [
      'sanitizeUtf16WellFormed',
      'stripHeaderCrLf',
      'escapeHtml',
      'normalizeAlertLocale',
      'validateHttpsSiteOrigin',
      'validateHttpsUrl',
      'validateSenderFromAddress',
      'validateResendApiKey',
      'validateResendAudienceId',
      'formatAlertVndPrice',
      'renderPriceAlertEmail',
      'parseResendSendEmailId',
      'parseResendContactsPage',
      'sendPriceAlertEmail',
      'fetchResendUnsubscribedEmails',
    ] as const) {
      assert.equal(typeof distMailer[fnName], 'function', `dist export missing ${fnName}`);
    }
  }
});
