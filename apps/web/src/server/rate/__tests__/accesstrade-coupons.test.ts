import assert from 'node:assert/strict';
import {
  getCachedLiveCoupons,
  getCachedLiveCouponsWithStatus,
  parseAccesstradeCouponsPayload,
} from '../accesstrade-coupons';

const NOW = new Date('2026-12-08T12:00:00Z');
const AFF_ENV = {
  shopeeAffiliateId: '17301930654',
  accesstradePubId: '4765292249722849072',
};

async function runTests(): Promise<void> {
  // 1. Parses active coupons, drops expired, deduplicates, and routes Shopee Direct vs Accesstrade
  const parsed = parseAccesstradeCouponsPayload(
    {
      data: [
        {
          id: 'shopee-1',
          domain: 'shopee.vn',
          content: 'Giam 10% toi da 250K',
          link: 'https://shopee.vn/search?promotionId=123',
          aff_link:
            'https://go.isclix.com/deep_link/4765292249722849072?url=https%3A%2F%2Fshopee.vn',
          end_time: '2026-12-31',
          coupons: [
            { coupon_code: 'ANHDOYV2Q', coupon_desc: 'Giam 10% don tu 2M' },
            { coupon_code: 'anhdoyv2q', coupon_desc: 'Duplicate case' },
          ],
        },
        {
          id: 'tiki-1',
          domain: 'tiki.vn',
          content: 'Giam 15K',
          link: 'https://tiki.vn/deal',
          aff_link:
            'https://go.isclix.com/deep_link/4765292249722849072?url=https%3A%2F%2Ftiki.vn%2Fdeal',
          end_time: '2026-12-31',
          coupons: [
            { coupon_code: 'Z5QTDXO5EW', coupon_desc: 'Giam 15K don 350K' },
          ],
        },
        {
          id: 'expired-1',
          domain: 'tiki.vn',
          content: 'Expired',
          link: 'https://tiki.vn/old',
          aff_link: null,
          end_time: '2026-11-01',
          coupons: [{ coupon_code: 'EXPIRED99', coupon_desc: 'Old' }],
        },
        {
          id: 'shopee-no-link',
          domain: 'shopee.vn',
          content: 'Missing clean link',
          link: null,
          aff_link:
            'https://go.isclix.com/deep_link/4765292249722849072?url=https%3A%2F%2Fshopee.vn',
          end_time: '2026-12-31',
          coupons: [
            {
              coupon_code: 'SHOPEE_NO_LINK',
              coupon_desc: 'Should not route to Accesstrade',
            },
          ],
        },
        {
          id: 'unsafe-1',
          domain: 'shopee.vn',
          content: 'Bad url',
          link: 'javascript:alert(1)',
          aff_link: null,
          end_time: '2026-12-31',
          coupons: [{ coupon_code: 'BADURL', coupon_desc: 'Unsafe' }],
        },
      ],
    },
    { now: NOW, affiliateEnv: AFF_ENV }
  );

  assert.equal(parsed.length, 2);
  const [first, second] = parsed;
  assert.ok(first && second);

  // Shopee coupon uses Tier 1 Shopee Direct Affiliate
  assert.equal(first.storeName, 'Shopee');
  assert.equal(first.code, 'ANHDOYV2Q');
  assert.equal(first.expiresDateLabel, '31/12/2026');
  assert.ok(
    first.outboundUrl.startsWith('https://shopee.vn/universal-link?url=')
  );
  assert.ok(first.outboundUrl.includes('utm_source=an_17301930654'));

  // Tiki coupon uses Tier 2 Accesstrade Deep Link
  assert.equal(second.storeName, 'Tiki');
  assert.equal(second.code, 'Z5QTDXO5EW');
  assert.ok(
    second.outboundUrl.startsWith(
      'https://go.isclix.com/deep_link/4765292249722849072?url='
    )
  );

  // 2. Fail-open when API key is missing
  const emptyNoKey = await getCachedLiveCoupons({ apiKey: '' });
  assert.deepEqual(emptyNoKey, []);

  // 3. Fail-open when upstream returns HTTP 500
  const emptyErr = await getCachedLiveCoupons({
    apiKey: 'TestKey123',
    fetchFn: async () => new Response('error', { status: 500 }),
  });
  assert.deepEqual(emptyErr, []);

  // 4. Multi-store interleaving (Shopee Direct + Tiki Accesstrade) & partial-failure resilience
  const multiCoupons = await getCachedLiveCoupons({
    apiKey: 'TestKey123',
    limit: 6,
    affiliateEnv: AFF_ENV,
    fetchFn: async (input) => {
      const url = String(input);
      if (url.includes('domain=tiki.vn')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'tiki-live-1',
                domain: 'tiki.vn',
                content: 'Giam 20K Tiki',
                link: 'https://tiki.vn/deal-hot',
                end_time: '2099-12-31',
                coupons: [
                  { coupon_code: 'TIKI20K', coupon_desc: 'Giam 20K don 300K' },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          data: [
            {
              id: 'shopee-live-1',
              domain: 'shopee.vn',
              content: 'Giam 50K Shopee',
              link: 'https://shopee.vn/voucher',
              end_time: '2099-12-31',
              coupons: [
                { coupon_code: 'SHOPEE50K', coupon_desc: 'Giam 50K don 500K' },
              ],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    },
  });
  assert.equal(multiCoupons.length, 2);
  assert.equal(multiCoupons[0]?.domain, 'shopee.vn');
  assert.ok(
    multiCoupons[0]?.outboundUrl.startsWith(
      'https://shopee.vn/universal-link?url='
    )
  );
  assert.equal(multiCoupons[1]?.domain, 'tiki.vn');
  assert.ok(
    multiCoupons[1]?.outboundUrl.startsWith(
      'https://go.isclix.com/deep_link/4765292249722849072?url='
    )
  );

  // Partial failure: if Tiki request rejects, Shopee coupons still return cleanly
  const partialCoupons = await getCachedLiveCoupons({
    apiKey: 'TestKey123',
    limit: 6,
    affiliateEnv: AFF_ENV,
    fetchFn: async (input) => {
      if (String(input).includes('domain=tiki.vn')) {
        throw new Error('network timeout');
      }
      return new Response(
        JSON.stringify({
          data: [
            {
              id: 'shopee-only-1',
              domain: 'shopee.vn',
              content: 'Giam 30K',
              link: 'https://shopee.vn/sale',
              end_time: '2099-12-31',
              coupons: [{ coupon_code: 'SHOPEE30K', coupon_desc: 'Giam 30K' }],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    },
  });
  assert.equal(partialCoupons.length, 1);
  assert.equal(partialCoupons[0]?.code, 'SHOPEE30K');

  // 5. getCachedLiveCouponsWithStatus distinguishes transient outages from empty lists (DOS/Rate#7081)
  const unconfiguredStatus = await getCachedLiveCouponsWithStatus({
    apiKey: '',
  });
  assert.deepEqual(unconfiguredStatus.coupons, []);
  assert.equal(unconfiguredStatus.degraded, false);

  const legitEmptyStatus = await getCachedLiveCouponsWithStatus({
    apiKey: 'TestKey123',
    fetchFn: async () =>
      new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.deepEqual(legitEmptyStatus.coupons, []);
  assert.equal(legitEmptyStatus.degraded, false);
  assert.equal(legitEmptyStatus.expiresAtMsById?.size, 0);

  const totalOutageStatus = await getCachedLiveCouponsWithStatus({
    apiKey: 'TestKey123',
    fetchFn: async () => new Response('down', { status: 503 }),
  });
  assert.deepEqual(totalOutageStatus.coupons, []);
  assert.equal(totalOutageStatus.degraded, true);

  const timeoutStatus = await getCachedLiveCouponsWithStatus({
    apiKey: 'TestKey123',
    timeoutMs: 20,
    fetchFn: async () =>
      new Promise<Response>(() => {
        // Intentionally hang past timeoutMs
      }),
  });
  assert.deepEqual(timeoutStatus.coupons, []);
  assert.equal(timeoutStatus.degraded, true);

  const partialEmptyDegradedStatus = await getCachedLiveCouponsWithStatus({
    apiKey: 'TestKey123',
    fetchFn: async (input) => {
      if (String(input).includes('domain=tiki.vn')) {
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('bad gateway', { status: 502 });
    },
  });
  assert.deepEqual(partialEmptyDegradedStatus.coupons, []);
  assert.equal(partialEmptyDegradedStatus.degraded, true);

  const malformedJsonStatus = await getCachedLiveCouponsWithStatus({
    apiKey: 'TestKey123',
    fetchFn: async () =>
      new Response('{not-json', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.deepEqual(malformedJsonStatus.coupons, []);
  assert.equal(malformedJsonStatus.degraded, true);

  // HTTP 200 payloads with missing, non-array, top-level-array, primitive, or
  // own-__proto__ payloads must report degraded: true so the 6h last-good
  // fallback activates instead of caching an empty list (DOS/Rate#7091).
  const malformedPayloadBodies = [
    '{}',
    '{"data":null}',
    '{"data":{}}',
    '{"data":"oops"}',
    '{"data":123}',
    '{"data":true}',
    '[]',
    'null',
    '"ok"',
    '{"__proto__":{"polluted":true},"data":[]}',
  ];
  for (const body of malformedPayloadBodies) {
    const status = await getCachedLiveCouponsWithStatus({
      apiKey: 'TestKey123',
      fetchFn: async () =>
        new Response(body, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    assert.deepEqual(
      status.coupons,
      [],
      `Expected empty coupons for malformed body ${body}`
    );
    assert.equal(
      status.degraded,
      true,
      `Expected degraded: true for malformed body ${body}`
    );
  }

  // Partial malformed 200 + healthy empty 200 must still report degraded: true.
  const partialMalformedAndEmptyStatus = await getCachedLiveCouponsWithStatus({
    apiKey: 'TestKey123',
    fetchFn: async (input) => {
      if (String(input).includes('domain=tiki.vn')) {
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ data: { notAnArray: true } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  assert.deepEqual(partialMalformedAndEmptyStatus.coupons, []);
  assert.equal(partialMalformedAndEmptyStatus.degraded, true);

  // Partial malformed 200 + healthy non-empty 200 returns the healthy coupons.
  const partialMalformedAndHealthyStatus = await getCachedLiveCouponsWithStatus(
    {
      apiKey: 'TestKey123',
      limit: 6,
      affiliateEnv: AFF_ENV,
      fetchFn: async (input) => {
        if (String(input).includes('domain=tiki.vn')) {
          return new Response(JSON.stringify({}), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 'shopee-after-malformed-1',
                domain: 'shopee.vn',
                content: 'Giam 25K',
                link: 'https://shopee.vn/sale',
                end_time: '2099-12-31',
                coupons: [
                  { coupon_code: 'SHOPEE25K', coupon_desc: 'Giam 25K' },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      },
    }
  );
  assert.equal(partialMalformedAndHealthyStatus.degraded, false);
  assert.equal(partialMalformedAndHealthyStatus.coupons.length, 1);
  assert.equal(partialMalformedAndHealthyStatus.coupons[0]?.code, 'SHOPEE25K');

  const partialHealthyStatus = await getCachedLiveCouponsWithStatus({
    apiKey: 'TestKey123',
    limit: 6,
    affiliateEnv: AFF_ENV,
    fetchFn: async (input) => {
      if (String(input).includes('domain=tiki.vn')) {
        return new Response('down', { status: 503 });
      }
      return new Response(
        JSON.stringify({
          data: [
            {
              id: 'shopee-healthy-1',
              domain: 'shopee.vn',
              content: 'Giam 30K',
              link: 'https://shopee.vn/sale',
              end_time: '2099-12-31T10:15:00Z',
              coupons: [{ coupon_code: 'SHOPEE30K', coupon_desc: 'Giam 30K' }],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    },
  });
  assert.equal(partialHealthyStatus.degraded, false);
  assert.equal(partialHealthyStatus.coupons.length, 1);
  assert.equal(partialHealthyStatus.coupons[0]?.code, 'SHOPEE30K');
  assert.equal(
    partialHealthyStatus.expiresAtMsById?.get(
      partialHealthyStatus.coupons[0]!.id
    ),
    Date.parse('2099-12-31T10:15:00Z')
  );

  console.log('✅ accesstrade-coupons unit tests passed');
}

runTests().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
