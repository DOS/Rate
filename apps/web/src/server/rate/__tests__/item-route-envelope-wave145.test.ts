import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  RateDataUnavailableError,
  type CatalogSlugResolution,
  type RateItem,
  type RateItemVariant,
} from '@/lib/rate-api';
import {
  getCachedCatalogSlugResolution,
  getCachedCategorySlugById,
  getCachedItemBySlug,
  getCachedItemVariants,
  parseEnvelopeHttpStatus,
  readDbResponse,
  resolveItemRoute,
  validateCachedCatalogSlugResolution,
  validateCachedRateItem,
  validateCachedVariantList,
  type ItemRouteDeps,
} from '../item-route';

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const ITEM_ID = '11111111-1111-4111-8111-111111115334';
const V128_ID = '22222222-2222-4222-8222-222222220128';
const CAT_PHONES = '55555555-5555-4555-8555-000000000001';
const CAT_NEW = '55555555-5555-4555-8555-000000000004';

function makeItem(overrides: Record<string, unknown> = {}): RateItem {
  return {
    id: ITEM_ID,
    item_key: 'apple:iphone-16',
    slug: 'apple-iphone-16',
    name: 'Apple iPhone 16',
    brand: 'Apple',
    model: 'iPhone 16',
    category_id: CAT_PHONES,
    default_variant_id: V128_ID,
    min_price: 21990000,
    max_price: 25990000,
    price_variant_count: 1,
    merchant_count: 2,
    listing_count: 3,
    unknown_variant_listing_count: 0,
    updated_at: '2026-12-26T00:00:00Z',
    ...overrides,
  } as RateItem;
}

function makeVariant(overrides: Record<string, unknown> = {}): RateItemVariant {
  return {
    id: V128_ID,
    item_id: ITEM_ID,
    slug: 'apple-iphone-16-128gb',
    name: 'Apple iPhone 16 128GB',
    variant_key: '128gb',
    variant_name: '128GB',
    sort_order: 1,
    storage_gb: 128,
    min_price: 21990000,
    max_price: 22990000,
    merchant_count: 2,
    ...overrides,
  } as RateItemVariant;
}

function makeThrowingOwnKeysProxy<T extends object>(target: T): T {
  return new Proxy(target, {
    ownKeys() {
      throw new Error('hostile ownKeys trap');
    },
  });
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeStubClient(
  listResponse: () => unknown,
  singleResponse: () => unknown = () => ({ data: null, error: null })
): NonNullable<ItemRouteDeps['client']> {
  return {
    from(table: string) {
      assert.equal(table, 'categories');
      return {
        select(cols: string) {
          if (cols === 'id, slug') {
            return Promise.resolve(listResponse());
          }
          return {
            eq(col: string) {
              assert.equal(col, 'id');
              return {
                maybeSingle() {
                  return Promise.resolve(singleResponse());
                },
              };
            },
          };
        },
      };
    },
  } as unknown as NonNullable<ItemRouteDeps['client']>;
}

describe('parseEnvelopeHttpStatus (Wave 145 / DOS/Rate#5334)', () => {
  it('classifies undefined, +0, string 0, and valid 3-digit HTTP codes cleanly', () => {
    assert.deepEqual(parseEnvelopeHttpStatus(undefined), {
      kind: 'absent',
      status: undefined,
    });
    assert.deepEqual(parseEnvelopeHttpStatus(0), {
      kind: 'transport_zero',
      status: 0,
    });
    assert.deepEqual(parseEnvelopeHttpStatus('0'), {
      kind: 'transport_zero',
      status: 0,
    });
    assert.deepEqual(parseEnvelopeHttpStatus(' 0 '), {
      kind: 'transport_zero',
      status: 0,
    });

    for (const code of [
      100, 101, 103, 199, 200, 201, 204, 205, 206, 300, 301, 304, 308, 399, 400,
      404, 429, 500, 503, 599,
    ]) {
      assert.deepEqual(parseEnvelopeHttpStatus(code), {
        kind: 'http',
        status: code,
      });
      assert.deepEqual(parseEnvelopeHttpStatus(String(code)), {
        kind: 'http',
        status: code,
      });
      assert.deepEqual(parseEnvelopeHttpStatus(`  ${code}  `), {
        kind: 'http',
        status: code,
      });
    }
  });

  it('rejects -0, malformed zero variants, out-of-range numbers, and non-numeric types', () => {
    for (const invalid of [
      -0,
      '-0',
      ' -0 ',
      '+0',
      '00',
      '000',
      '0200',
      99,
      600,
      -200,
      200.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '',
      '   ',
      '200.0',
      '200abc',
      '99',
      '600',
      null,
      true,
      false,
      {},
      [],
      200n,
      Symbol('200'),
    ]) {
      assert.deepEqual(
        parseEnvelopeHttpStatus(invalid),
        { kind: 'invalid', status: undefined },
        `expected invalid for ${String(invalid)}`
      );
    }
  });

  it('rejects control chars, lone surrogates, non-ASCII spaces, and unbounded strings before trimming', () => {
    for (const hostile of [
      '200\n',
      '\r200',
      '200\r\n',
      '200\0',
      '\u0000200',
      '\t200',
      '200\v',
      '200\f',
      '200\x07',
      '200\x7f',
      '200\u0085',
      '0\n',
      '0\r',
      '0\0',
      '\t0',
      '200\uD800',
      '\uDC00200',
      '0\uD800',
      '\uD800',
      '\uDC00',
      '\u00A0200',
      '200\uFEFF',
      '\u2000200',
      `${' '.repeat(14)}200`,
      `${' '.repeat(100_000)}200`,
      `${' '.repeat(100_000)}0`,
    ]) {
      assert.deepEqual(
        parseEnvelopeHttpStatus(hostile),
        { kind: 'invalid', status: undefined },
        `expected hostile status string rejected: ${JSON.stringify(hostile.slice(0, 24))}`
      );
    }
  });
});

describe('readDbResponse (Wave 145 / DOS/Rate#5334)', () => {
  it('accepts error-less 200/201/206 and absent status envelopes', () => {
    for (const status of [undefined, 200, 201, 206, '200', ' 206 ']) {
      const env =
        status === undefined
          ? { data: [{ id: CAT_PHONES, slug: 'smartphones' }], error: null }
          : {
              data: [{ id: CAT_PHONES, slug: 'smartphones' }],
              error: null,
              status,
            };
      const res = readDbResponse(env);
      assert.equal(res.hasError, false);
      assert.equal(res.error, null);
      assert.ok(Array.isArray(res.data));
    }
  });

  it('rejects 1xx, 204, 205, 3xx, 4xx, and 5xx statuses even when error is null', () => {
    for (const status of [
      100,
      101,
      103,
      199,
      '100',
      '199',
      204,
      '204',
      205,
      '205',
      300,
      301,
      302,
      304,
      307,
      308,
      399,
      '304',
      400,
      401,
      403,
      404,
      429,
      499,
      '429',
      500,
      502,
      503,
      599,
      '503',
    ]) {
      const res = readDbResponse({
        data: [{ id: CAT_PHONES, slug: 'smartphones' }],
        error: null,
        status,
      });
      assert.equal(
        res.hasError,
        true,
        `expected status ${String(status)} to fail closed`
      );
      assert.equal(res.data, null);
      assert.equal(res.status, Number(status));
      assert.deepEqual(res.error, {
        status: Number(status),
        message: `HTTP ${Number(status)}`,
      });
    }
  });

  it('distinguishes +0 and string "0" transport failures from invalid -0 and hostile status strings', () => {
    for (const zeroStatus of [0, '0', ' 0 ']) {
      const res = readDbResponse({
        data: [],
        error: null,
        status: zeroStatus,
      });
      assert.equal(res.hasError, true);
      assert.equal(res.status, 0);
      assert.deepEqual(res.error, { status: 0, message: 'HTTP 0' });

      const withErr = readDbResponse({
        data: null,
        error: { message: 'socket closed' },
        status: zeroStatus,
      });
      assert.equal(withErr.hasError, true);
      assert.equal(withErr.status, 0);
      assert.deepEqual(withErr.error, { status: 0, message: 'socket closed' });
    }

    for (const badStatus of [
      -0,
      '-0',
      '200\n',
      '200\0',
      '200\uD800',
      `${' '.repeat(64)}200`,
    ]) {
      const res = readDbResponse({
        data: [],
        error: null,
        status: badStatus,
      });
      assert.equal(res.hasError, true);
      assert.equal(res.status, undefined);
      assert.deepEqual(res.error, {
        message: 'Invalid database response HTTP status',
      });
    }
  });

  it('fails closed on Proxy envelopes with throwing ownKeys traps, revoked proxies, and empty envelopes', () => {
    const hostileOwnKeysEnvelope = makeThrowingOwnKeysProxy({
      data: [{ id: CAT_PHONES, slug: 'smartphones' }],
      error: null,
      status: 200,
    });
    const ownKeysRes = readDbResponse(hostileOwnKeysEnvelope);
    assert.equal(ownKeysRes.hasError, true);
    assert.deepEqual(ownKeysRes.error, {
      message: 'Unreadable database response envelope',
    });

    const revokedRes = readDbResponse(
      makeRevokedProxy({ data: [], error: null, status: 200 })
    );
    assert.equal(revokedRes.hasError, true);
    assert.deepEqual(revokedRes.error, {
      message: 'Malformed database response envelope',
    });

    const emptyRes = readDbResponse({});
    assert.equal(emptyRes.hasError, true);
    assert.deepEqual(emptyRes.error, {
      message: 'Empty database response envelope',
    });

    const missingDataRes = readDbResponse({ error: null, status: 200 });
    assert.equal(missingDataRes.hasError, true);
    assert.deepEqual(missingDataRes.error, {
      message: 'Malformed database response envelope',
    });
  });
});

describe('Category envelope hardening in getCachedCategorySlugById and resolveItemRoute', () => {
  it('rejects 1xx, 204, 205, 3xx, >= 400, 0, "0", -0, hostile strings, and hostile proxies in list & uncached lookups', async () => {
    const newCatItem = makeItem({ category_id: CAT_NEW });
    const rejectedEnvelopes: ReadonlyArray<unknown> = [
      { data: [], error: null, status: 100 },
      { data: [], error: null, status: 103 },
      { data: [], error: null, status: 199 },
      { data: [], error: null, status: 204 },
      { data: [], error: null, status: 205 },
      { data: [], error: null, status: 300 },
      { data: [], error: null, status: 302 },
      { data: [], error: null, status: 304 },
      { data: [], error: null, status: 308 },
      { data: [], error: null, status: 400 },
      { data: [], error: null, status: 429 },
      { data: [], error: null, status: 500 },
      { data: [], error: null, status: 0 },
      { data: [], error: null, status: '0' },
      { data: [], error: null, status: -0 },
      { data: [], error: null, status: '200\n' },
      { data: [], error: null, status: '200\0' },
      { data: [], error: null, status: '200\uD800' },
      { data: [], error: null, status: `${' '.repeat(32)}200` },
      makeThrowingOwnKeysProxy({
        data: [{ id: CAT_PHONES, slug: 'smartphones' }],
        error: null,
        status: 200,
      }),
      {
        data: makeThrowingOwnKeysProxy([
          { id: CAT_PHONES, slug: 'smartphones' },
        ]),
        error: null,
        status: 200,
      },
    ];

    for (const envelope of rejectedEnvelopes) {
      await assert.rejects(
        () =>
          getCachedCategorySlugById({
            client: makeStubClient(() => envelope),
          }),
        RateDataUnavailableError
      );
    }

    const rejectedSingleEnvelopes: ReadonlyArray<unknown> = [
      { data: { slug: 'tablets' }, error: null, status: 100 },
      { data: { slug: 'tablets' }, error: null, status: 204 },
      { data: { slug: 'tablets' }, error: null, status: 205 },
      { data: { slug: 'tablets' }, error: null, status: 304 },
      { data: { slug: 'tablets' }, error: null, status: 429 },
      { data: { slug: 'tablets' }, error: null, status: 0 },
      { data: { slug: 'tablets' }, error: null, status: '0' },
      { data: { slug: 'tablets' }, error: null, status: -0 },
      { data: { slug: 'tablets' }, error: null, status: '200\r' },
      makeThrowingOwnKeysProxy({
        data: { slug: 'tablets' },
        error: null,
        status: 200,
      }),
      {
        data: makeThrowingOwnKeysProxy({ slug: 'tablets' }),
        error: null,
        status: 200,
      },
    ];

    for (const singleEnv of rejectedSingleEnvelopes) {
      await assert.rejects(
        () =>
          resolveItemRoute(
            { slug: 'apple-iphone-16', categoryBasePath: '/smartphones' },
            {
              client: makeStubClient(
                () => ({ data: [], error: null, status: 200 }),
                () => singleEnv
              ),
              resolveCatalogSlug: async () => ({
                kind: 'item',
                item: newCatItem,
                variant: null,
              }),
              getItemVariants: async () => [makeVariant()],
            }
          ),
        RateDataUnavailableError
      );
    }
  });

  it('preserves legacy invariants for empty {}, uncached { data: {} }, and sparse rows', async () => {
    await assert.rejects(
      () =>
        getCachedCategorySlugById({
          client: makeStubClient(() => ({})),
        }),
      (err: unknown) =>
        err instanceof RateDataUnavailableError &&
        /Empty database response envelope/i.test(err.message)
    );

    const sparse = new Array<unknown>(4);
    sparse[1] = { id: CAT_PHONES, slug: 'smartphones' };
    sparse[2] = { id: '__proto__', slug: 'bad' };
    sparse[3] = null;
    const map = await getCachedCategorySlugById({
      client: makeStubClient(() => ({
        data: sparse,
        error: null,
        status: 200,
      })),
    });
    assert.deepEqual([...map.entries()], [[CAT_PHONES, 'smartphones']]);

    const notFoundPlan = await resolveItemRoute(
      { slug: 'apple-iphone-16', categoryBasePath: '/smartphones' },
      {
        client: makeStubClient(
          () => ({ data: [], error: null, status: 200 }),
          () => ({ data: {}, error: null, status: 200 })
        ),
        resolveCatalogSlug: async () => ({
          kind: 'item',
          item: makeItem({ category_id: CAT_NEW }),
          variant: null,
        }),
        getItemVariants: async () => [makeVariant()],
      }
    );
    assert.deepEqual(notFoundPlan, { kind: 'not_found' });
  });
});

describe('Data Cache poisoning guards (Wave 145 / DOS/Rate#5334)', () => {
  const validItem = makeItem();
  const validVariant = makeVariant();

  it('validateCachedCatalogSlugResolution allows null and valid resolutions, throws on malformed non-null payloads', () => {
    assert.equal(validateCachedCatalogSlugResolution(null), null);
    assert.deepEqual(
      validateCachedCatalogSlugResolution({
        kind: 'unlinked',
        item: null,
        variant: null,
      }),
      { kind: 'unlinked', item: null, variant: null }
    );
    assert.deepEqual(
      validateCachedCatalogSlugResolution({
        kind: 'item',
        item: validItem,
        variant: null,
      }),
      { kind: 'item', item: validItem, variant: null }
    );
    assert.deepEqual(
      validateCachedCatalogSlugResolution({
        kind: 'variant',
        item: validItem,
        variant: validVariant,
        retired: true,
      }),
      { kind: 'variant', item: validItem, variant: validVariant, retired: true }
    );

    for (const malformed of [
      undefined,
      'item',
      123,
      [],
      {},
      new Date(),
      Object.create({ kind: 'item', item: validItem, variant: null }),
      { kind: 'unknown', item: validItem, variant: null },
      { kind: 'item', item: null, variant: null },
      { kind: 'item', item: { ...validItem, id: '__proto__' }, variant: null },
      { kind: 'variant', item: validItem, variant: null, retired: false },
      {
        kind: 'variant',
        item: validItem,
        variant: { ...validVariant, variant_key: 'constructor' },
        retired: false,
      },
      makeRevokedProxy({ kind: 'item', item: validItem, variant: null }),
      makeThrowingOwnKeysProxy({
        kind: 'item',
        item: validItem,
        variant: null,
      }),
      {
        kind: 'item',
        item: makeThrowingOwnKeysProxy(validItem),
        variant: null,
      },
      {
        kind: 'variant',
        item: validItem,
        variant: makeThrowingOwnKeysProxy(validVariant),
        retired: false,
      },
    ]) {
      assert.throws(
        () => validateCachedCatalogSlugResolution(malformed),
        RateDataUnavailableError
      );
    }
  });

  it('validateCachedRateItem allows null and valid items, throws on malformed non-null payloads', () => {
    assert.equal(validateCachedRateItem(null), null);
    assert.deepEqual(validateCachedRateItem(validItem), validItem);

    for (const malformed of [
      undefined,
      'apple-iphone-16',
      42,
      [],
      {},
      Object.create(validItem),
      { ...validItem, id: '' },
      { ...validItem, id: 'prototype' },
      { ...validItem, slug: 'toString' },
      makeRevokedProxy(validItem),
      makeThrowingOwnKeysProxy(validItem),
    ]) {
      assert.throws(
        () => validateCachedRateItem(malformed),
        RateDataUnavailableError
      );
    }
  });

  it('validateCachedVariantList allows valid arrays (including empty []), throws on non-array, proxy-hostile, or all-malformed payloads', () => {
    assert.deepEqual(validateCachedVariantList([]), []);
    assert.deepEqual(validateCachedVariantList([validVariant]), [validVariant]);

    for (const malformed of [
      null,
      undefined,
      '[]',
      123,
      {},
      new Date(),
      makeRevokedProxy([validVariant]),
      makeThrowingOwnKeysProxy([validVariant]),
      [null],
      [{}],
      new Array(3),
      [{ ...validVariant, id: '__proto__' }],
      [{ ...validVariant, variant_key: 'hasOwnProperty' }],
    ]) {
      assert.throws(
        () => validateCachedVariantList(malformed),
        RateDataUnavailableError
      );
    }
  });

  it('preserves direct deps-injected normalization to null/[] without throwing', async () => {
    assert.equal(
      await getCachedCatalogSlugResolution('apple-iphone-16', {
        resolveCatalogSlug: async () =>
          ({ kind: 'corrupted' }) as unknown as CatalogSlugResolution,
      }),
      null
    );
    assert.equal(
      await getCachedItemBySlug('apple-iphone-16', {
        getItemBySlug: async () => ({ id: '' }) as unknown as RateItem,
      }),
      null
    );
    assert.deepEqual(
      await getCachedItemVariants(validItem, {
        getItemVariants: async () =>
          'not-an-array' as unknown as RateItemVariant[],
      }),
      []
    );
  });

  it('fails closed on uncached default cache paths when upstream PostgREST returns non-200 failure statuses', async () => {
    const prevFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ message: 'upstream failure' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch;

      await assert.rejects(
        () => getCachedCatalogSlugResolution('apple-iphone-16-wave145'),
        RateDataUnavailableError
      );
      await assert.rejects(
        () => getCachedItemBySlug('apple-iphone-16-wave145'),
        RateDataUnavailableError
      );
      await assert.rejects(
        () => getCachedItemVariants(validItem),
        RateDataUnavailableError
      );
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});
