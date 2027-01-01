import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MAX_ACCESSTRADE_API_KEY_LENGTH,
  MAX_ACCESSTRADE_COUPONS_PER_OFFER,
  MAX_ACCESSTRADE_COUPON_URL_LENGTH,
  MAX_ACCESSTRADE_OFFER_ENTRIES,
  getCachedLiveCoupons,
  getCachedLiveCouponsWithStatus,
  parseAccesstradeCouponsPayload,
} from '../accesstrade-coupons';

const NOW = new Date('2026-12-08T12:00:00Z');
const AFF_ENV = {
  shopeeAffiliateId: '17301930654',
  accesstradePubId: '4765292249722849072',
};
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const HAS_BIDI_OR_CONTROL_RE =
  /[\p{Cc}\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/u;

function makeOffer(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: 'tiki-1',
    domain: 'tiki.vn',
    content: 'Fallback content',
    link: 'https://tiki.vn/deal',
    aff_link:
      'https://go.isclix.com/deep_link/4765292249722849072?url=https%3A%2F%2Ftiki.vn%2Fdeal',
    end_time: '2026-12-31',
    coupons: [{ coupon_code: 'SAVE10', coupon_desc: 'Save 10K' }],
    ...overrides,
  };
}

function makeValidJsonPayload(domain: string, code: string): string {
  return JSON.stringify({
    data: [
      {
        id: `${domain}-live`,
        domain,
        content: `Promo ${code}`,
        link: `https://${domain}/deal`,
        end_time: '2099-12-31',
        coupons: [{ coupon_code: code, coupon_desc: `Save with ${code}` }],
      },
    ],
  });
}

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timed out after ${ms}ms waiting for ${label}`));
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

describe('Wave 155: DOMAIN_STORE_LABELS / resolveStoreName prototype hardening (DOS/Rate#5465)', () => {
  it('never leaks Object.prototype properties for constructor, __proto__, toString, or valueOf domains', () => {
    const protoDomains = [
      'constructor',
      '__proto__',
      'toString',
      'valueOf',
      'hasOwnProperty',
      'isPrototypeOf',
      'propertyIsEnumerable',
      'www.constructor',
    ];

    const parsed = parseAccesstradeCouponsPayload(
      {
        data: protoDomains.map((domain, idx) =>
          makeOffer({
            id: `proto-${idx}`,
            domain,
            link: `https://example.com/offer-${idx}`,
            aff_link: null,
            coupons: [
              {
                coupon_code: `PROTO${idx}AA`,
                coupon_desc: `Offer for ${domain}`,
              },
            ],
          })
        ),
      },
      { now: NOW }
    );

    assert.equal(parsed.length, protoDomains.length);
    for (const item of parsed) {
      assert.equal(typeof item.storeName, 'string');
      assert.equal(item.storeName, item.domain);
    }
  });

  it('ignores runtime Object.prototype pollution when resolving store names', () => {
    const pollutedKey = 'polluted-wave155.vn';
    Object.defineProperty(Object.prototype, pollutedKey, {
      value: 'Hijacked Store',
      configurable: true,
      writable: true,
      enumerable: false,
    });
    try {
      const parsed = parseAccesstradeCouponsPayload(
        {
          data: [
            makeOffer({
              id: 'polluted-1',
              domain: pollutedKey,
              link: 'https://polluted-wave155.vn/deal',
              aff_link: null,
              coupons: [{ coupon_code: 'POLLUTED1', coupon_desc: 'Safe desc' }],
            }),
            makeOffer({
              id: 'known-1',
              domain: 'www.tiki.vn',
              link: 'https://tiki.vn/deal',
              coupons: [{ coupon_code: 'TIKI100', coupon_desc: 'Known store' }],
            }),
          ],
        },
        { now: NOW, affiliateEnv: AFF_ENV }
      );
      assert.equal(parsed.length, 2);
      assert.equal(parsed[0]?.storeName, pollutedKey);
      assert.equal(parsed[1]?.storeName, 'Tiki');
    } finally {
      delete (Object.prototype as Record<string, unknown>)[pollutedKey];
    }
  });
});

describe('Wave 155: apiKey validation and safe options reads (DOS/Rate#5465)', () => {
  it('rejects invalid apiKey values without invoking fetchFn', async () => {
    const invalidKeys: unknown[] = [
      '',
      '   ',
      ' leadingSpace',
      'trailingSpace ',
      'has space',
      'has\ttab',
      'has\nnewline',
      'has\rcarriage',
      'has\x00nul',
      'has\x1fctrl',
      'has\x7fdel',
      'lone\uD800high',
      'lone\uDC00low',
      'a'.repeat(MAX_ACCESSTRADE_API_KEY_LENGTH + 1),
      12345,
      null,
      {},
    ];

    const prevEnv = process.env.ACCESSTRADE_API_KEY;
    process.env.ACCESSTRADE_API_KEY = 'ValidEnvFallbackKey';
    try {
      for (const badKey of invalidKeys) {
        let called = 0;
        const result = await getCachedLiveCoupons({
          apiKey: badKey as string,
          fetchFn: (async () => {
            called += 1;
            return new Response(makeValidJsonPayload('tiki.vn', 'SHOULDNOT'), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }) as typeof fetch,
        });
        assert.deepEqual(result, []);
        assert.equal(
          called,
          0,
          `fetchFn must not run for invalid apiKey ${JSON.stringify(badKey)}`
        );
      }
    } finally {
      if (prevEnv === undefined) delete process.env.ACCESSTRADE_API_KEY;
      else process.env.ACCESSTRADE_API_KEY = prevEnv;
    }
  });

  it('rejects invalid process.env.ACCESSTRADE_API_KEY when options.apiKey is omitted and accepts 512-char keys', async () => {
    const prevEnv = process.env.ACCESSTRADE_API_KEY;
    try {
      process.env.ACCESSTRADE_API_KEY = 'bad\nenv-key';
      let called = 0;
      const badEnvResult = await getCachedLiveCoupons({
        fetchFn: (async () => {
          called += 1;
          return new Response(makeValidJsonPayload('tiki.vn', 'NOPE1'), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }) as typeof fetch,
      });
      assert.deepEqual(badEnvResult, []);
      assert.equal(called, 0);

      // Surrounding whitespace/newline on env secret is trimmed before validation
      process.env.ACCESSTRADE_API_KEY = '  test-env-key\n';
      let envAuth: string | null = null;
      const trimmedEnvResult = await getCachedLiveCoupons({
        fetchFn: (async (input, init) => {
          const headers = init?.headers as Record<string, string> | undefined;
          envAuth = headers?.Authorization ?? null;
          const domain = String(input).includes('tiki.vn')
            ? 'tiki.vn'
            : 'shopee.vn';
          return new Response(
            makeValidJsonPayload(
              domain,
              domain === 'tiki.vn' ? 'ENVTIKI' : 'ENVSHP'
            ),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }
          );
        }) as typeof fetch,
      });
      assert.equal(envAuth, 'Token test-env-key');
      assert.equal(trimmedEnvResult.length, 2);

      const exactMaxKey = 'K'.repeat(MAX_ACCESSTRADE_API_KEY_LENGTH);
      let seenAuth: string | null = null;
      const okResult = await getCachedLiveCoupons({
        apiKey: exactMaxKey,
        fetchFn: (async (input, init) => {
          const headers = init?.headers as Record<string, string> | undefined;
          seenAuth = headers?.Authorization ?? null;
          const domain = String(input).includes('tiki.vn')
            ? 'tiki.vn'
            : 'shopee.vn';
          return new Response(
            makeValidJsonPayload(
              domain,
              domain === 'tiki.vn' ? 'MAXTIKI' : 'MAXSHP'
            ),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }
          );
        }) as typeof fetch,
      });
      assert.equal(seenAuth, `Token ${exactMaxKey}`);
      assert.equal(okResult.length, 2);
    } finally {
      if (prevEnv === undefined) delete process.env.ACCESSTRADE_API_KEY;
      else process.env.ACCESSTRADE_API_KEY = prevEnv;
    }
  });

  it('fails closed on hostile options objects, throwing getters, write-only accessors, and invalid option values', async () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();

    const withOwnProto = {};
    Object.defineProperty(withOwnProto, '__proto__', {
      value: { apiKey: 'ValidKey123' },
      enumerable: true,
      configurable: true,
    });

    const hostileOptionInputs: unknown[] = [
      null,
      'options',
      123,
      [],
      revoked.proxy,
      withOwnProto,
      Object.create({ apiKey: 'InheritedKey' }),
      Object.defineProperty({ apiKey: 'ValidKey' }, 'limit', {
        get() {
          throw new Error('limit getter boom');
        },
        enumerable: true,
      }),
      Object.defineProperty({ apiKey: 'ValidKey' }, 'timeoutMs', {
        set() {},
        enumerable: true,
      }),
      Object.defineProperty({}, 'apiKey', {
        get() {
          throw new Error('apiKey getter boom');
        },
        enumerable: true,
      }),
      Object.defineProperty({ apiKey: 'ValidKey' }, 'fetchFn', {
        set() {},
        enumerable: true,
      }),
      { apiKey: 'ValidKey', fetchFn: 'not-a-function' },
      {
        apiKey: 'ValidKey',
        affiliateEnv: Object.defineProperty({}, 'shopeeAffiliateId', {
          get() {
            throw new Error('env getter boom');
          },
          enumerable: true,
        }),
      },
      {
        apiKey: 'ValidKey',
        affiliateEnv: Object.defineProperty({}, 'accesstradePubId', {
          set() {},
          enumerable: true,
        }),
      },
    ];

    for (const hostile of hostileOptionInputs) {
      const res = await getCachedLiveCoupons(hostile as never);
      assert.deepEqual(res, []);
    }

    // parseAccesstradeCouponsPayload also guards hostile options and invalid Date
    const validPayload = { data: [makeOffer()] };
    assert.deepEqual(
      parseAccesstradeCouponsPayload(validPayload, null as never),
      []
    );
    assert.deepEqual(
      parseAccesstradeCouponsPayload(validPayload, {
        now: new Date('invalid'),
      }),
      []
    );
    assert.deepEqual(
      parseAccesstradeCouponsPayload(
        validPayload,
        Object.defineProperty({}, 'limit', {
          set() {},
          enumerable: true,
        }) as never
      ),
      []
    );
    assert.deepEqual(
      parseAccesstradeCouponsPayload(
        validPayload,
        Object.defineProperty({}, 'now', {
          get() {
            throw new Error('now boom');
          },
          enumerable: true,
        }) as never
      ),
      []
    );

    // Non-finite limit defaults cleanly instead of turning into NaN unbounded loop
    const nanLimitParsed = parseAccesstradeCouponsPayload(validPayload, {
      now: NOW,
      limit: Number.NaN,
    });
    assert.equal(nanLimitParsed.length, 1);
  });
});

describe('Wave 155: per-request AbortController timeouts, guarded Response/status/Content-Type & unread body cleanup (DOS/Rate#5465)', () => {
  it('assigns distinct AbortSignals per upstream URL and isolates per-request timeouts without hanging or leaking late bodies', async () => {
    const signals: AbortSignal[] = [];
    let lateBodyCancelled = 0;
    const lateHolder: { resolve: ((res: Response) => void) | null } = {
      resolve: null,
    };

    const result = await withTimeout(
      getCachedLiveCoupons({
        apiKey: 'ValidKey123',
        timeoutMs: 40,
        fetchFn: (async (input, init) => {
          assert.ok(init?.signal instanceof AbortSignal);
          signals.push(init.signal);
          if (String(input).includes('domain=tiki.vn')) {
            return new Response(makeValidJsonPayload('tiki.vn', 'FASTTIKI'), {
              status: 200,
              headers: { 'content-type': 'application/json; charset=utf-8' },
            });
          }
          // Intentionally ignore init.signal to verify timeout race still resolves
          return new Promise<Response>((resolve) => {
            lateHolder.resolve = resolve;
          });
        }) as typeof fetch,
      }),
      600,
      'per-request isolated timeout'
    );

    assert.equal(signals.length, 2);
    assert.notEqual(
      signals[0],
      signals[1],
      'each upstream URL must receive its own AbortSignal'
    );
    assert.equal(signals[0]?.aborted, true, 'timed-out URL signal is aborted');
    assert.equal(
      signals[1]?.aborted,
      false,
      'fast URL signal stays unaborted after timer cleanup'
    );
    assert.equal(result.length, 1);
    assert.equal(result[0]?.code, 'FASTTIKI');

    // Late resolution after timeout cancels unread body non-blockingly
    lateHolder.resolve?.({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: {
        cancel() {
          lateBodyCancelled += 1;
          return new Promise(() => {});
        },
      },
    } as unknown as Response);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(lateBodyCancelled, 1);
  });

  it('fails closed and cancels unread bodies on 204, 205, non-2xx, non-integer, -0, and invalid ok responses', async () => {
    const badStatusCases: Array<{
      readonly label: string;
      readonly ok: unknown;
      readonly status: unknown;
    }> = [
      { label: '204 No Content', ok: true, status: 204 },
      { label: '205 Reset Content', ok: true, status: 205 },
      { label: '199 Informational', ok: true, status: 199 },
      { label: '300 Redirect', ok: true, status: 300 },
      { label: '304 Not Modified', ok: true, status: 304 },
      { label: '400 Bad Request', ok: false, status: 400 },
      { label: '429 Rate Limited', ok: false, status: 429 },
      { label: '503 Service Unavailable', ok: false, status: 503 },
      { label: '200.5 float status', ok: true, status: 200.5 },
      { label: '-0 status', ok: true, status: -0 },
      { label: 'NaN status', ok: true, status: Number.NaN },
      { label: 'Infinity status', ok: true, status: Number.POSITIVE_INFINITY },
      { label: 'string 200 status', ok: true, status: '200' },
      { label: 'null status', ok: true, status: null },
      { label: 'ok=false with 200', ok: false, status: 200 },
      { label: 'ok=1 truthy non-bool with 200', ok: 1, status: 200 },
    ];

    for (const tc of badStatusCases) {
      let cancelCalls = 0;
      let getReaderCalls = 0;
      const result = await withTimeout(
        getCachedLiveCoupons({
          apiKey: 'ValidKey123',
          fetchFn: (async () =>
            ({
              ok: tc.ok,
              status: tc.status,
              headers: new Headers({ 'content-type': 'application/json' }),
              body: {
                getReader() {
                  getReaderCalls += 1;
                  return {};
                },
                cancel() {
                  cancelCalls += 1;
                  return new Promise(() => {});
                },
              },
            }) as unknown as Response) as typeof fetch,
        }),
        300,
        tc.label
      );
      assert.deepEqual(result, [], `${tc.label} must fail closed`);
      assert.equal(
        cancelCalls,
        2,
        `${tc.label} must cancel both unread bodies`
      );
      assert.equal(getReaderCalls, 0, `${tc.label} must not read stream body`);
    }
  });

  it('fails closed and cancels unread bodies on non-JSON Content-Type and unreadable headers/response getters', async () => {
    const badContentTypes: unknown[] = [
      'text/html',
      'text/html; charset=utf-8',
      'text/plain; charset=utf-8',
      'application/xml',
      'application/octet-stream',
      '',
      '   ',
      'application/json, text/html',
      `application/json; pad=${'a'.repeat(520)}`,
      'application/json\r\nX-Evil: 1',
      'application/json\uD800',
      123,
      {},
    ];

    for (const ct of badContentTypes) {
      let cancelCalls = 0;
      let getReaderCalls = 0;
      const result = await withTimeout(
        getCachedLiveCoupons({
          apiKey: 'ValidKey123',
          fetchFn: (async () =>
            ({
              ok: true,
              status: 200,
              headers: {
                get(name: string) {
                  return name.toLowerCase() === 'content-type' ? ct : null;
                },
              },
              body: {
                getReader() {
                  getReaderCalls += 1;
                  return {};
                },
                cancel() {
                  cancelCalls += 1;
                  return new Promise(() => {});
                },
              },
            }) as unknown as Response) as typeof fetch,
        }),
        300,
        `bad content-type ${String(ct)}`
      );
      assert.deepEqual(result, [], `must reject content-type ${String(ct)}`);
      assert.equal(cancelCalls, 2);
      assert.equal(getReaderCalls, 0);
    }

    // Native Response without explicit JSON header defaults to text/plain -> rejected
    const defaultTextPlainRes = await getCachedLiveCoupons({
      apiKey: 'ValidKey123',
      fetchFn: (async () =>
        new Response(makeValidJsonPayload('tiki.vn', 'TEXTPLAIN'), {
          status: 200,
        })) as typeof fetch,
    });
    assert.deepEqual(defaultTextPlainRes, []);

    // Accepts valid +json media types (case-insensitive with charset)
    const plusJsonRes = await getCachedLiveCoupons({
      apiKey: 'ValidKey123',
      fetchFn: (async (input) =>
        new Response(
          makeValidJsonPayload(
            String(input).includes('tiki.vn') ? 'tiki.vn' : 'shopee.vn',
            String(input).includes('tiki.vn') ? 'PLUSJSON1' : 'PLUSJSON2'
          ),
          {
            status: 200,
            headers: {
              'content-type': 'APPLICATION/VND.ACCESSTRADE+JSON; charset=utf-8',
            },
          }
        )) as typeof fetch,
    });
    assert.equal(plusJsonRes.length, 2);

    // Guard throwing response/ok/status/headers getters, write-only accessors, own __proto__, and non-object responses
    const revokedRes = Proxy.revocable({}, {});
    revokedRes.revoke();

    const makeThrowingResponse = (
      mode:
        | 'ok-throw'
        | 'status-throw'
        | 'headers-throw'
        | 'headers-get-throw'
        | 'status-write-only'
        | 'own-proto'
        | 'inherited-status'
        | 'null-headers',
      onCancel: () => void,
      onGetReader: () => void
    ): Response => {
      const body = {
        getReader() {
          onGetReader();
          return {};
        },
        cancel() {
          onCancel();
          return Promise.resolve();
        },
      };
      const base: Record<string, unknown> = {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        body,
      };
      if (mode === 'ok-throw') {
        Object.defineProperty(base, 'ok', {
          get() {
            throw new Error('ok getter threw');
          },
        });
      } else if (mode === 'status-throw') {
        Object.defineProperty(base, 'status', {
          get() {
            throw new Error('status getter threw');
          },
        });
      } else if (mode === 'headers-throw') {
        Object.defineProperty(base, 'headers', {
          get() {
            throw new Error('headers getter threw');
          },
        });
      } else if (mode === 'headers-get-throw') {
        base.headers = {
          get() {
            throw new Error('headers.get threw');
          },
        };
      } else if (mode === 'status-write-only') {
        delete base.status;
        Object.defineProperty(base, 'status', { set() {} });
      } else if (mode === 'own-proto') {
        Object.defineProperty(base, '__proto__', {
          value: {},
          enumerable: true,
        });
      } else if (mode === 'inherited-status') {
        const inherited = Object.create({ status: 200 });
        inherited.ok = true;
        inherited.headers = new Headers({ 'content-type': 'application/json' });
        inherited.body = body;
        return inherited as Response;
      } else if (mode === 'null-headers') {
        base.headers = null;
      }
      return base as unknown as Response;
    };

    for (const mode of [
      'ok-throw',
      'status-throw',
      'headers-throw',
      'headers-get-throw',
      'status-write-only',
      'own-proto',
      'inherited-status',
      'null-headers',
    ] as const) {
      let totalCancels = 0;
      let totalReaderCalls = 0;
      const res = await getCachedLiveCoupons({
        apiKey: 'ValidKey123',
        fetchFn: (async () =>
          makeThrowingResponse(
            mode,
            () => {
              totalCancels += 1;
            },
            () => {
              totalReaderCalls += 1;
            }
          )) as typeof fetch,
      });
      assert.deepEqual(res, [], `${mode} must fail closed`);
      assert.equal(totalCancels, 2, `${mode} must cancel unread bodies`);
      assert.equal(totalReaderCalls, 0, `${mode} must not read stream body`);
    }

    for (const weird of [null, undefined, 'string', 42, [], revokedRes.proxy]) {
      const res = await getCachedLiveCoupons({
        apiKey: 'ValidKey123',
        fetchFn: (async () => weird as unknown as Response) as typeof fetch,
      });
      assert.deepEqual(res, []);
    }
  });
});

describe('Wave 155: payload record/array/accessor/ID/text/URL hardening (DOS/Rate#5465)', () => {
  it('rejects non-plain records, own __proto__, write-only accessors, and throwing getters without bypassing expiry', () => {
    class CustomPayload {
      data = [makeOffer()];
    }
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();

    assert.deepEqual(
      parseAccesstradeCouponsPayload(new CustomPayload(), { now: NOW }),
      []
    );
    assert.deepEqual(
      parseAccesstradeCouponsPayload(Object.create({ data: [makeOffer()] }), {
        now: NOW,
      }),
      []
    );
    assert.deepEqual(
      parseAccesstradeCouponsPayload(revoked.proxy, { now: NOW }),
      []
    );

    const payloadWithOwnProto = { data: [makeOffer()] };
    Object.defineProperty(payloadWithOwnProto, '__proto__', {
      value: {},
      enumerable: true,
    });
    assert.deepEqual(
      parseAccesstradeCouponsPayload(payloadWithOwnProto, { now: NOW }),
      []
    );

    const payloadWriteOnlyData = {};
    Object.defineProperty(payloadWriteOnlyData, 'data', { set() {} });
    assert.deepEqual(
      parseAccesstradeCouponsPayload(payloadWriteOnlyData, { now: NOW }),
      []
    );

    const payloadThrowingData = {};
    Object.defineProperty(payloadThrowingData, 'data', {
      get() {
        throw new Error('data boom');
      },
    });
    assert.deepEqual(
      parseAccesstradeCouponsPayload(payloadThrowingData, { now: NOW }),
      []
    );

    // Offer-level hostile shapes
    const offerWithOwnProto = makeOffer({
      coupons: [{ coupon_code: 'PROTOOFF', coupon_desc: 'bad' }],
    });
    Object.defineProperty(offerWithOwnProto, '__proto__', {
      value: {},
      enumerable: true,
    });

    const offerWriteOnlyEndTime = makeOffer({
      coupons: [{ coupon_code: 'WOEND1', coupon_desc: 'bad' }],
    });
    delete offerWriteOnlyEndTime.end_time;
    Object.defineProperty(offerWriteOnlyEndTime, 'end_time', { set() {} });

    const offerThrowingEndTime = makeOffer({
      coupons: [{ coupon_code: 'THROWEND', coupon_desc: 'bad' }],
    });
    delete offerThrowingEndTime.end_time;
    Object.defineProperty(offerThrowingEndTime, 'end_time', {
      get() {
        throw new Error('end_time boom');
      },
    });

    const couponWithOwnProto: Record<string, unknown> = {
      coupon_code: 'PROTOCPN',
      coupon_desc: 'bad coupon',
    };
    Object.defineProperty(couponWithOwnProto, '__proto__', {
      value: {},
      enumerable: true,
    });

    const couponWriteOnlyCode: Record<string, unknown> = {
      code: 'FALLBACKCODE',
      coupon_desc: 'must reject write-only coupon_code',
    };
    Object.defineProperty(couponWriteOnlyCode, 'coupon_code', { set() {} });

    const couponThrowingDesc: Record<string, unknown> = {
      coupon_code: 'THROWDESC',
    };
    Object.defineProperty(couponThrowingDesc, 'coupon_desc', {
      get() {
        throw new Error('desc boom');
      },
    });

    const parsed = parseAccesstradeCouponsPayload(
      {
        data: [
          offerWithOwnProto,
          offerWriteOnlyEndTime,
          offerThrowingEndTime,
          Object.create(makeOffer()),
          makeOffer({
            id: 'mixed-coupons',
            coupons: [
              couponWithOwnProto,
              couponWriteOnlyCode,
              couponThrowingDesc,
              Object.create({ coupon_code: 'INHERITED', coupon_desc: 'bad' }),
              { coupon_code: 'GOODONE', coupon_desc: 'Legitimate coupon' },
            ],
          }),
        ],
      },
      { now: NOW }
    );

    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]?.code, 'GOODONE');
  });

  it('enforces plain bounded dense array scans for data and coupons and resists Array.prototype pollution', () => {
    class SubArray extends Array<unknown> {}
    const subData = new SubArray();
    subData.push(makeOffer());
    assert.deepEqual(
      parseAccesstradeCouponsPayload({ data: subData }, { now: NOW }),
      []
    );

    const dataWithOwnProto = [makeOffer()];
    Object.defineProperty(dataWithOwnProto, '__proto__', {
      value: {},
      enumerable: true,
    });
    assert.deepEqual(
      parseAccesstradeCouponsPayload({ data: dataWithOwnProto }, { now: NOW }),
      []
    );

    const subCoupons = new SubArray();
    subCoupons.push({ coupon_code: 'SUBCPN', coupon_desc: 'sub' });
    assert.deepEqual(
      parseAccesstradeCouponsPayload(
        { data: [makeOffer({ coupons: subCoupons })] },
        { now: NOW }
      ),
      []
    );

    // Cap on data entries: entry beyond MAX_ACCESSTRADE_OFFER_ENTRIES is never scanned
    let beyondDataAccessed = false;
    const hugeData: unknown[] = new Array(MAX_ACCESSTRADE_OFFER_ENTRIES + 5);
    Object.defineProperty(hugeData, String(MAX_ACCESSTRADE_OFFER_ENTRIES), {
      get() {
        beyondDataAccessed = true;
        return makeOffer({
          coupons: [
            { coupon_code: 'BEYOND200', coupon_desc: 'Should not scan' },
          ],
        });
      },
      enumerable: true,
    });
    hugeData[0] = makeOffer({
      coupons: [{ coupon_code: 'WITHIN200', coupon_desc: 'In bounds' }],
    });
    const cappedDataRes = parseAccesstradeCouponsPayload(
      { data: hugeData },
      { now: NOW }
    );
    assert.equal(beyondDataAccessed, false);
    assert.equal(cappedDataRes.length, 1);
    assert.equal(cappedDataRes[0]?.code, 'WITHIN200');

    // Cap on coupons per offer: coupon beyond MAX_ACCESSTRADE_COUPONS_PER_OFFER is never scanned
    let beyondCouponAccessed = false;
    const hugeCoupons: unknown[] = new Array(
      MAX_ACCESSTRADE_COUPONS_PER_OFFER + 5
    );
    Object.defineProperty(
      hugeCoupons,
      String(MAX_ACCESSTRADE_COUPONS_PER_OFFER),
      {
        get() {
          beyondCouponAccessed = true;
          return { coupon_code: 'BEYOND50', coupon_desc: 'Should not scan' };
        },
        enumerable: true,
      }
    );
    hugeCoupons[0] = { coupon_code: 'WITHIN50', coupon_desc: 'In bounds' };
    const cappedCouponsRes = parseAccesstradeCouponsPayload(
      { data: [makeOffer({ coupons: hugeCoupons })] },
      { now: NOW }
    );
    assert.equal(beyondCouponAccessed, false);
    assert.equal(cappedCouponsRes.length, 1);
    assert.equal(cappedCouponsRes[0]?.code, 'WITHIN50');

    // Sparse array holes must NOT read polluted Array.prototype[0]; throwing index is skipped cleanly
    let setterCalls = 0;
    Object.defineProperty(Array.prototype, '0', {
      get() {
        return makeOffer({
          coupons: [{ coupon_code: 'EVILPROTO', coupon_desc: 'Polluted hole' }],
        });
      },
      set() {
        setterCalls += 1;
      },
      configurable: true,
    });
    try {
      const sparse: unknown[] = [];
      sparse[1] = makeOffer({
        coupons: [{ coupon_code: 'SPARSEOK', coupon_desc: 'Safe item' }],
      });
      Object.defineProperty(sparse, '2', {
        get() {
          throw new Error('index 2 boom');
        },
        enumerable: true,
      });
      const sparseRes = parseAccesstradeCouponsPayload(
        { data: sparse },
        { now: NOW }
      );
      assert.equal(sparseRes.length, 1);
      assert.equal(sparseRes[0]?.code, 'SPARSEOK');
      assert.equal(setterCalls, 0);
    } finally {
      delete (Array.prototype as unknown as Record<string, unknown>)['0'];
    }
  });

  it('requires Number.isFinite(r.id) for numeric offer IDs and normalizes -0', () => {
    const parsed = parseAccesstradeCouponsPayload(
      {
        data: [
          makeOffer({
            id: 42001,
            coupons: [{ coupon_code: 'FINITE1', coupon_desc: 'Finite int' }],
          }),
          makeOffer({
            id: -0,
            coupons: [
              { coupon_code: 'NEGZERO', coupon_desc: 'Normalized zero' },
            ],
          }),
          makeOffer({
            id: Number.NaN,
            coupons: [{ coupon_code: 'NANID1', coupon_desc: 'NaN fallback' }],
          }),
          makeOffer({
            id: Number.POSITIVE_INFINITY,
            coupons: [
              { coupon_code: 'INFID1', coupon_desc: 'Infinity fallback' },
            ],
          }),
          makeOffer({
            id: Number.NEGATIVE_INFINITY,
            coupons: [
              { coupon_code: 'NINFID', coupon_desc: '-Infinity fallback' },
            ],
          }),
        ],
      },
      { now: NOW }
    );

    assert.equal(parsed.length, 5);
    assert.equal(parsed[0]?.id, '42001-FINITE1');
    assert.equal(parsed[1]?.id, '0-NEGZERO');
    assert.equal(parsed[2]?.id, 'tiki.vn-NANID1');
    assert.equal(parsed[3]?.id, 'tiki.vn-INFID1');
    assert.equal(parsed[4]?.id, 'tiki.vn-NINFID');
  });

  it('strips lone surrogates and bidi controls and truncates safely at UTF-16 surrogate boundaries in cleanText', () => {
    const boundaryDesc = `${'a'.repeat(219)}😀overflow`;
    const intactDesc = `${'b'.repeat(218)}😀overflow`;
    const smuggledDesc =
      'Save\uD800\u202E\uDC00 50%\u2066\u2069\u200F\uFEFF\u0007\nnow';
    const boundaryCode = `${'A'.repeat(47)}🔥ZZ`;

    const parsed = parseAccesstradeCouponsPayload(
      {
        data: [
          makeOffer({
            id: 'utf16-1',
            domain: '  \u202Ewww.tiki\uD800.vn\x00 ',
            coupons: [
              { coupon_code: 'SURR1', coupon_desc: boundaryDesc },
              { coupon_code: 'SURR2', coupon_desc: intactDesc },
              { coupon_code: 'BIDI1', coupon_desc: smuggledDesc },
              { coupon_code: boundaryCode, coupon_desc: 'Code boundary' },
            ],
          }),
        ],
      },
      { now: NOW }
    );

    assert.equal(parsed.length, 4);
    assert.equal(parsed[0]?.domain, 'tiki.vn');
    assert.equal(parsed[0]?.storeName, 'Tiki');
    assert.equal(parsed[0]?.description, 'a'.repeat(219));
    assert.equal(HAS_LONE_SURROGATE_RE.test(parsed[0]!.description), false);

    assert.equal(parsed[1]?.description, `${'b'.repeat(218)}😀`);
    assert.equal(HAS_LONE_SURROGATE_RE.test(parsed[1]!.description), false);

    assert.equal(parsed[2]?.description, 'Save 50% now');
    assert.equal(HAS_LONE_SURROGATE_RE.test(parsed[2]!.description), false);
    assert.equal(HAS_BIDI_OR_CONTROL_RE.test(parsed[2]!.description), false);

    assert.equal(parsed[3]?.code, 'A'.repeat(47));
    assert.equal(HAS_LONE_SURROGATE_RE.test(parsed[3]!.code), false);
  });

  it('enforces max URL length, .localhost, private/internal hosts, and lone-surrogate/bidi guards in sanitizeSafeHttpUrl', () => {
    const unsafeUrls = [
      'https://localhost/deal',
      'https://localhost./deal',
      'https://shop.localhost/deal',
      'https://sub.shop.localhost./deal',
      'https://printer.local/deal',
      'https://service.internal/deal',
      'https://intranet/deal',
      'https://127.0.0.1/deal',
      'https://2130706433/deal',
      'https://0x7f000001/deal',
      'http://[::1]/deal',
      'https://user:pass@tiki.vn/deal',
      'https://@tiki.vn/deal',
      'https://tiki.vn/deal\uD800',
      'https://tiki.vn/deal\u202E',
      'https://tiki.vn/deal\r\n',
      `https://tiki.vn/${'a'.repeat(MAX_ACCESSTRADE_COUPON_URL_LENGTH)}`,
      // Raw length < 2048, but percent-encoded normalized length exceeds 2048
      `https://tiki.vn/${'é'.repeat(400)}`,
      'javascript:alert(1)',
      'ftp://tiki.vn/deal',
    ];

    const parsed = parseAccesstradeCouponsPayload(
      {
        data: [
          ...unsafeUrls.map((url, idx) =>
            makeOffer({
              id: `bad-url-${idx}`,
              domain: 'example.com',
              link: url,
              aff_link: null,
              coupons: [
                { coupon_code: `BADU${idx}`, coupon_desc: 'Should drop' },
              ],
            })
          ),
          makeOffer({
            id: 'good-url',
            domain: 'example.com',
            link: 'https://example.com/@store/deal?ref=rate@vn',
            aff_link: null,
            coupons: [
              {
                coupon_code: 'GOODURL',
                coupon_desc: 'Allowed @ in path/query',
              },
            ],
          }),
        ],
      },
      { now: NOW }
    );

    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]?.code, 'GOODURL');
    assert.equal(
      parsed[0]?.outboundUrl,
      'https://example.com/@store/deal?ref=rate@vn'
    );
  });

  it('drops expired end_time with surrounding newline/BOM and fails closed on unparseable or over-length end_time while allowing absent/null/blank', () => {
    const parsed = parseAccesstradeCouponsPayload(
      {
        data: [
          makeOffer({
            id: 'exp-newline',
            end_time: '2026-11-01\n',
            coupons: [{ coupon_code: 'EXPNL1', coupon_desc: 'Expired NL' }],
          }),
          makeOffer({
            id: 'exp-crlf',
            end_time: '2026-11-01\r\n',
            coupons: [{ coupon_code: 'EXPCRLF', coupon_desc: 'Expired CRLF' }],
          }),
          makeOffer({
            id: 'exp-bom',
            end_time: '\uFEFF2026-11-01',
            coupons: [{ coupon_code: 'EXPBOM', coupon_desc: 'Expired BOM' }],
          }),
          makeOffer({
            id: 'overlen-end',
            end_time: `2026-11-01-${'x'.repeat(80)}`,
            coupons: [
              { coupon_code: 'OVERLEN', coupon_desc: 'Over-length end_time' },
            ],
          }),
          makeOffer({
            id: 'bidi-end',
            end_time: '2026-12-31\u202E',
            coupons: [{ coupon_code: 'BIDIEND', coupon_desc: 'Bidi end_time' }],
          }),
          makeOffer({
            id: 'malformed-end',
            end_time: 'not-a-date',
            coupons: [
              { coupon_code: 'BADDATE', coupon_desc: 'Malformed end_time' },
            ],
          }),
          makeOffer({
            id: 'non-string-end',
            end_time: 1234567890,
            coupons: [
              { coupon_code: 'NUMDATE', coupon_desc: 'Numeric end_time' },
            ],
          }),
          makeOffer({
            id: 'active-nl',
            end_time: ' 2026-12-31\n',
            coupons: [
              { coupon_code: 'ACTIVENL', coupon_desc: 'Active with NL' },
            ],
          }),
          makeOffer({
            id: 'ongoing-null',
            end_time: null,
            coupons: [{ coupon_code: 'ONGOING1', coupon_desc: 'Ongoing null' }],
          }),
          makeOffer({
            id: 'ongoing-blank',
            end_time: '   ',
            coupons: [
              { coupon_code: 'ONGOING2', coupon_desc: 'Ongoing blank' },
            ],
          }),
        ],
      },
      { now: NOW }
    );

    assert.equal(parsed.length, 3);
    assert.equal(parsed[0]?.code, 'ACTIVENL');
    assert.equal(parsed[0]?.expiresDateLabel, '31/12/2026');
    assert.equal(parsed[1]?.code, 'ONGOING1');
    assert.equal(parsed[1]?.expiresDateLabel, null);
    assert.equal(parsed[2]?.code, 'ONGOING2');
    assert.equal(parsed[2]?.expiresDateLabel, null);
  });

  it('marks HTTP 200 responses with prototype-polluted or malformed own data as degraded (DOS/Rate#7091)', async () => {
    const malformedBodies = [
      '{"__proto__":{"isAdmin":true},"data":[]}',
      '{}',
      '{"data":null}',
      '{"data":{"0":{},"length":1}}',
      '{"data":"not-an-array"}',
      '[]',
    ];
    for (const body of malformedBodies) {
      const status = await getCachedLiveCouponsWithStatus({
        apiKey: 'TestKey123',
        fetchFn: async () =>
          new Response(body, {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      });
      assert.deepEqual(status.coupons, [], `Expected empty for ${body}`);
      assert.equal(status.degraded, true, `Expected degraded for ${body}`);
    }

    // Positive control: a valid empty payload and a valid non-empty payload
    // stay healthy (degraded: false) through readBoundedJsonResponse.
    const validEmpty = await getCachedLiveCouponsWithStatus({
      apiKey: 'TestKey123',
      fetchFn: async () =>
        new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    assert.deepEqual(validEmpty.coupons, []);
    assert.equal(validEmpty.degraded, false);

    const validPopulated = await getCachedLiveCouponsWithStatus({
      apiKey: 'TestKey123',
      affiliateEnv: AFF_ENV,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            data: [
              makeOffer({
                end_time: '2099-12-31',
                coupons: [
                  { coupon_code: 'CTRL200', coupon_desc: 'Control coupon' },
                ],
              }),
            ],
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }
        ),
    });
    assert.equal(validPopulated.degraded, false);
    assert.equal(validPopulated.coupons.length, 1);
    assert.equal(validPopulated.coupons[0]?.code, 'CTRL200');
  });
});
