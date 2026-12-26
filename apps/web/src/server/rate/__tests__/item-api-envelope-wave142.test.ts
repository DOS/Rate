import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ItemModelUnavailableError,
  RateDataUnavailableError,
  type RateItem,
  type RateItemVariant,
} from '@/lib/rate-api';
import { withQuietConsole } from '@/lib/__tests__/quiet-console';
import {
  listApiItems,
  resolveApiItemContext,
  resolveListingItemContext,
  type ItemApiDeps,
} from '../item-api';

const ITEM_ID = '11111111-1111-4111-8111-111111115296';
const VARIANT_ID = '22222222-2222-4222-8222-222222225296';
const CATEGORY_ID = '33333333-3333-4333-8333-333333335296';

function makeItem(): RateItem {
  return {
    id: ITEM_ID,
    item_key: 'acme:wave142-phone',
    slug: 'wave142-phone',
    name: 'Wave142 Phone',
    brand: 'Acme',
    model: 'Wave142',
    category_id: CATEGORY_ID,
    default_variant_id: VARIANT_ID,
    min_price: 15_000_000,
    max_price: 18_000_000,
    price_variant_count: 1,
    merchant_count: 3,
    listing_count: 4,
    unknown_variant_listing_count: 0,
    updated_at: '2026-12-26T00:00:00Z',
  };
}

function makeVariant(): RateItemVariant {
  return {
    id: VARIANT_ID,
    item_id: ITEM_ID,
    slug: 'wave142-phone-128gb',
    name: 'Wave142 Phone 128GB',
    variant_key: '128gb',
    variant_name: '128GB',
    sort_order: 1,
    storage_gb: 128,
    min_price: 15_000_000,
    max_price: 16_000_000,
    merchant_count: 3,
  };
}

function makeStubClient(
  handler: (table: string) => unknown
): NonNullable<ItemApiDeps['client']> {
  return {
    from(table: string) {
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        in: () => builder,
        is: () => builder,
        not: () => builder,
        limit: () => Promise.resolve(handler(table)),
        maybeSingle: () => Promise.resolve(handler(table)),
      };
      return builder;
    },
  } as unknown as NonNullable<ItemApiDeps['client']>;
}

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable(
    {},
    {
      get(_target, prop) {
        if (prop === 'then') {
          revoke();
          return undefined;
        }
        return undefined;
      },
    }
  );
  return proxy;
}

function makeRevokedValueProxy(target: object): unknown {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeOwnKeysThrowingProxy(target: object): unknown {
  return new Proxy(target, {
    ownKeys() {
      throw new Error('hostile ownKeys trap');
    },
  });
}

function makeThrowingProp(
  key: 'status' | 'error' | 'data' | 'code' | 'message' | 'name' | 'id',
  base: Record<string, unknown>
): Record<string, unknown> {
  const obj: Record<string, unknown> = { ...base };
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`hostile getter on ${key}`);
    },
  });
  return obj;
}

describe('server/rate/item-api envelope & data-shape hardening (DOS/Rate#5296)', () => {
  it('fails closed on errorless 1xx, 204, 205, 3xx, 429, 0, -0, 5xx, and invalid statuses in resolveListingItemContext and listApiItems', async () => {
    const nonActionableAndInvalidStatuses: Array<[string, unknown]> = [
      ['100', 100],
      ['101', 101],
      ['102', 102],
      ['103', 103],
      ['"100"', '100'],
      ['" 103 "', ' 103 '],
      ['204', 204],
      ['"204"', '204'],
      ['205', 205],
      ['"205"', '205'],
      ['" 205 "', ' 205 '],
      ['300', 300],
      ['301', 301],
      ['302', 302],
      ['304', 304],
      ['307', 307],
      ['308', 308],
      ['"301"', '301'],
      ['"302"', '302'],
      ['"304"', '304'],
      ['"308"', '308'],
      ['429', 429],
      ['"429"', '429'],
      ['0', 0],
      ['-0', -0],
      ['500', 500],
      ['502', 502],
      ['503', 503],
      ['"503"', '503'],
      ['99', 99],
      ['600', 600],
      ['200.5', 200.5],
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
      ['null', null],
      ['"0"', '0'],
      ['"-0"', '-0'],
      ['"0200"', '0200'],
      ['"200\\n"', '200\n'],
      ['"\\t200"', '\t200'],
      ['"200\\uD800"', '200\uD800'],
      ['oversized padded string', `${' '.repeat(17)}200`],
      ['object status', {}],
    ];

    await withQuietConsole(async () => {
      for (const [label, status] of nonActionableAndInvalidStatuses) {
        const listingClient = makeStubClient(() => ({
          data: [
            {
              item_id: ITEM_ID,
              platform: 'shopee',
              platform_item_id: 'p-1',
            },
          ],
          error: null,
          status,
        }));
        await assert.rejects(
          () =>
            resolveListingItemContext(['p-1'], 'shopee', {
              client: listingClient,
              getItemById: async () => makeItem(),
              getItemVariants: async () => [makeVariant()],
            }),
          RateDataUnavailableError,
          `resolveListingItemContext must fail closed on status=${label}`
        );

        let listItemsCalled = 0;
        const categoryClient = makeStubClient(() => ({
          data: { id: CATEGORY_ID },
          error: null,
          status,
        }));
        await assert.rejects(
          () =>
            listApiItems(
              'smartphones',
              { limit: 10, offset: 0 },
              {
                client: categoryClient,
                listItems: async () => {
                  listItemsCalled += 1;
                  return [makeItem()];
                },
                getItemVariantsBatch: async () =>
                  new Map([[ITEM_ID, [makeVariant()]]]),
              }
            ),
          RateDataUnavailableError,
          `listApiItems must fail closed on status=${label}`
        );
        assert.equal(
          listItemsCalled,
          0,
          `listApiItems must not fall back to listItems on status=${label}`
        );
      }
    });
  });

  it('rejects missing-schema codes paired with 1xx, 204, 205, 3xx, 429, 0, -0, 5xx, or invalid status on envelope or error.status', async () => {
    const blockedStatuses: Array<[string, unknown]> = [
      ['100', 100],
      ['"103"', '103'],
      ['204', 204],
      ['"204"', '204'],
      ['205', 205],
      ['"205"', '205'],
      ['301', 301],
      ['302', 302],
      ['304', 304],
      ['"307"', '307'],
      ['429', 429],
      ['"429"', '429'],
      ['0', 0],
      ['-0', -0],
      ['500', 500],
      ['503', 503],
      ['"503"', '503'],
      ['999', 999],
      ['NaN', Number.NaN],
      ['null', null],
      ['"bad"', 'bad'],
      ['"200\\n"', '200\n'],
      ['"200\\uD800"', '200\uD800'],
    ];

    const codes = ['PGRST205', '42P01', '42703', 'PGRST204'] as const;

    await withQuietConsole(async () => {
      for (const [label, status] of blockedStatuses) {
        const code =
          codes[
            blockedStatuses.findIndex(([l]) => l === label) % codes.length
          ]!;
        const outerClient = makeStubClient(() => ({
          data: null,
          error: { code, message: 'masked outage' },
          status,
        }));
        await assert.rejects(
          () =>
            resolveListingItemContext(['p-1'], 'shopee', {
              client: outerClient,
            }),
          RateDataUnavailableError,
          `outer status=${label} + ${code} must throw RateDataUnavailableError`
        );

        const innerClient = makeStubClient(() => ({
          data: null,
          error: { code, status, message: 'masked inner outage' },
        }));
        await assert.rejects(
          () =>
            resolveListingItemContext(['p-1'], 'shopee', {
              client: innerClient,
            }),
          RateDataUnavailableError,
          `error.status=${label} + ${code} must throw RateDataUnavailableError`
        );
      }
    });
  });

  it('rejects non-plain error objects, own __proto__ envelopes/errors, and throwing error getters from missing-schema fallback', async () => {
    class CustomErrorLike {
      code = 'PGRST205';
      message = 'custom class error';
    }

    const ownProtoEnvelope = JSON.parse(
      '{"__proto__":{},"data":[],"error":null,"status":200}'
    ) as unknown;
    const ownProtoError = JSON.parse(
      '{"__proto__":{},"code":"PGRST205","message":"table missing"}'
    ) as unknown;

    const hostileErrors: Array<[string, unknown]> = [
      [
        'Object.create delegated error',
        Object.create({ code: 'PGRST205', message: 'delegated' }),
      ],
      [
        'Date with code',
        Object.assign(new Date(), { code: 'PGRST205', message: 'date' }),
      ],
      [
        'Map with code',
        Object.assign(new Map(), { code: '42P01', message: 'map' }),
      ],
      [
        'Set with code',
        Object.assign(new Set(), { code: '42703', message: 'set' }),
      ],
      [
        'RegExp with code',
        Object.assign(/err/, { code: 'PGRST204', message: 're' }),
      ],
      ['custom class instance', new CustomErrorLike()],
      [
        'Array with code',
        Object.assign([], { code: 'PGRST205', message: 'arr' }),
      ],
      ['own __proto__ error', ownProtoError],
      [
        'revoked Proxy error',
        makeRevokedValueProxy({ code: 'PGRST205', message: 'revoked' }),
      ],
      [
        'ownKeys-throwing Proxy error',
        makeOwnKeysThrowingProxy({ code: 'PGRST205', message: 'proxy' }),
      ],
      ['throwing code getter', makeThrowingProp('code', { message: 'boom' })],
      [
        'throwing message getter',
        makeThrowingProp('message', { code: 'PGRST205' }),
      ],
      [
        'throwing name getter',
        makeThrowingProp('name', { code: 'PGRST205', message: 'boom' }),
      ],
      [
        'throwing status getter',
        makeThrowingProp('status', { code: 'PGRST205', message: 'boom' }),
      ],
      [
        'RateDataUnavailableError with PGRST205',
        Object.assign(
          new RateDataUnavailableError('products', { message: 'outage' }),
          {
            code: 'PGRST205',
          }
        ),
      ],
    ];

    await withQuietConsole(async () => {
      for (const [label, err] of hostileErrors) {
        await assert.rejects(
          () =>
            resolveListingItemContext(['p-1'], 'shopee', {
              client: makeStubClient(() => ({
                data: null,
                error: err,
                status: 404,
              })),
            }),
          RateDataUnavailableError,
          `${label} must throw RateDataUnavailableError instead of returning null`
        );
      }

      for (const [label, buildEnvelope] of [
        ['own __proto__ envelope', () => ownProtoEnvelope],
        [
          'ownKeys-throwing Proxy envelope',
          () =>
            makeOwnKeysThrowingProxy({ data: [], error: null, status: 200 }),
        ],
        ['revoked Proxy envelope', () => makeRevokedProxy()],
      ] as Array<[string, () => unknown]>) {
        await assert.rejects(
          () =>
            resolveListingItemContext(['p-1'], 'shopee', {
              client: makeStubClient(() => buildEnvelope()),
            }),
          RateDataUnavailableError,
          `resolveListingItemContext must reject ${label}`
        );
        await assert.rejects(
          () =>
            listApiItems(
              'smartphones',
              { limit: 10, offset: 0 },
              { client: makeStubClient(() => buildEnvelope()) }
            ),
          RateDataUnavailableError,
          `listApiItems must reject ${label}`
        );
      }
    });
  });

  it('handles Error instances safely in readErrorDetails (Error.prototype.message, own code only, outage status, throwing getters)', async () => {
    await withQuietConsole(async () => {
      // 1. Genuine Error instance with own missing-schema code and < 500 non-429 status returns null
      for (const code of ['PGRST205', '42P01', '42703', 'PGRST204']) {
        const err = Object.assign(new Error('relation missing'), { code });
        const res = await resolveListingItemContext(['p-1'], 'shopee', {
          client: makeStubClient(() => ({
            data: null,
            error: err,
            status: 404,
          })),
        });
        assert.equal(res, null);
      }

      // 2. Error subclass with prototype message (no own message) preserves prototype message without reading Object.prototype
      class ProtoMsgError extends Error {}
      ProtoMsgError.prototype.message = 'prototype failure message';
      const protoErr = Object.assign(Object.create(ProtoMsgError.prototype), {
        code: '57014',
      }) as Error;

      const savedObjMsg = Object.getOwnPropertyDescriptor(
        Object.prototype,
        'message'
      );
      try {
        Object.defineProperty(Object.prototype, 'message', {
          value: 'POLLUTED_OBJECT_PROTO_MESSAGE',
          configurable: true,
          writable: true,
        });

        await assert.rejects(
          () =>
            resolveListingItemContext(['p-1'], 'shopee', {
              client: makeStubClient(() => ({
                data: null,
                error: protoErr,
                status: 400,
              })),
            }),
          (caught: unknown) => {
            assert.ok(caught instanceof RateDataUnavailableError);
            assert.equal(
              caught.message.includes('prototype failure message'),
              true
            );
            assert.equal(
              caught.message.includes('POLLUTED_OBJECT_PROTO_MESSAGE'),
              false
            );
            return true;
          }
        );

        // Plain new Error() has Error.prototype.message === '' and must NOT read polluted Object.prototype.message
        const bareErr = new Error();
        await assert.rejects(
          () =>
            listApiItems(
              'smartphones',
              { limit: 10, offset: 0 },
              {
                client: makeStubClient(() => ({
                  data: null,
                  error: bareErr,
                  status: 500,
                })),
              }
            ),
          (caught: unknown) => {
            assert.ok(caught instanceof RateDataUnavailableError);
            assert.equal(
              caught.message.includes('POLLUTED_OBJECT_PROTO_MESSAGE'),
              false
            );
            return true;
          }
        );
      } finally {
        if (savedObjMsg) {
          Object.defineProperty(Object.prototype, 'message', savedObjMsg);
        } else {
          delete (Object.prototype as Record<string, unknown>).message;
        }
      }

      // 3. Error subclass with inherited code (NOT own code) must NOT match missing-schema fallback
      class InheritedCodeError extends Error {}
      (
        InheritedCodeError.prototype as unknown as Record<string, unknown>
      ).code = 'PGRST205';
      await assert.rejects(
        () =>
          resolveListingItemContext(['p-1'], 'shopee', {
            client: makeStubClient(() => ({
              data: null,
              error: new InheritedCodeError('inherited code'),
              status: 404,
            })),
          }),
        RateDataUnavailableError
      );

      // 4. Error instance with own PGRST205 paired with outage status 429 / 205 / 302 / -0 fails closed
      for (const badStatus of [429, 205, 302, 100, -0, 503]) {
        const errWithBadStatus = Object.assign(new Error('masked'), {
          code: 'PGRST205',
          status: badStatus,
        });
        await assert.rejects(
          () =>
            resolveListingItemContext(['p-1'], 'shopee', {
              client: makeStubClient(() => ({
                data: null,
                error: errWithBadStatus,
              })),
            }),
          RateDataUnavailableError
        );
      }

      // 5. Error instance with throwing message getter or own __proto__ fails closed
      const throwingMsgErr = Object.assign(new Error('base'), {
        code: 'PGRST205',
      });
      Object.defineProperty(throwingMsgErr, 'message', {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error('hostile message getter');
        },
      });
      await assert.rejects(
        () =>
          resolveListingItemContext(['p-1'], 'shopee', {
            client: makeStubClient(() => ({
              data: null,
              error: throwingMsgErr,
              status: 404,
            })),
          }),
        RateDataUnavailableError
      );

      const ownProtoErrInstance = Object.assign(new Error('base'), {
        code: 'PGRST205',
      });
      Object.defineProperty(ownProtoErrInstance, '__proto__', {
        value: {},
        enumerable: true,
        configurable: true,
      });
      await assert.rejects(
        () =>
          resolveListingItemContext(['p-1'], 'shopee', {
            client: makeStubClient(() => ({
              data: null,
              error: ownProtoErrInstance,
              status: 404,
            })),
          }),
        RateDataUnavailableError
      );

      // 6. ItemModelUnavailableError in orUnavailable degrades to null cleanly
      const unavailableRes = await resolveApiItemContext(
        'wave142-phone',
        undefined,
        {
          resolveCatalogSlug: async () => {
            throw new ItemModelUnavailableError('items', {
              code: 'PGRST205',
              message: 'items table not yet migrated',
            });
          },
        }
      );
      assert.equal(unavailableRes, null);
    });
  });

  it('requires plain Array.prototype data in resolveListingItemContext and fails closed on non-array or hostile array shapes', async () => {
    class SubArray extends Array<unknown> {}
    const nullProtoArray = Object.setPrototypeOf([], null) as unknown;
    const ownProtoArray: unknown[] = [];
    Object.defineProperty(ownProtoArray, '__proto__', {
      value: {},
      enumerable: true,
      configurable: true,
    });
    const throwingElementArray = new Proxy(
      [{ item_id: ITEM_ID, platform: 'shopee', platform_item_id: 'p-1' }],
      {
        get(target, prop, receiver) {
          if (prop === '0') {
            throw new Error('hostile element getter');
          }
          return Reflect.get(target, prop, receiver);
        },
      }
    );
    const badLengthArray = new Proxy([], {
      get(target, prop, receiver) {
        if (prop === 'length') return Number.NaN;
        return Reflect.get(target, prop, receiver);
      },
    });
    const negZeroLengthArray = new Proxy([], {
      get(target, prop, receiver) {
        if (prop === 'length') return -0;
        return Reflect.get(target, prop, receiver);
      },
    });

    const invalidDataPayloads: Array<[string, unknown]> = [
      ['null', null],
      ['undefined', undefined],
      ['empty object', {}],
      [
        'row object',
        { item_id: ITEM_ID, platform: 'shopee', platform_item_id: 'p-1' },
      ],
      ['string primitive', 'not-array'],
      ['number primitive', 42],
      ['boolean primitive', true],
      ['Map', new Map()],
      ['Set', new Set()],
      ['Array subclass', new SubArray()],
      ['null-prototype array', nullProtoArray],
      ['array with own __proto__', ownProtoArray],
      ['revoked Proxy array', makeRevokedValueProxy([])],
      ['ownKeys-throwing Proxy array', makeOwnKeysThrowingProxy([])],
      ['throwing element Proxy array', throwingElementArray],
      ['NaN length Proxy array', badLengthArray],
      ['-0 length Proxy array', negZeroLengthArray],
    ];

    await withQuietConsole(async () => {
      for (const [label, badData] of invalidDataPayloads) {
        await assert.rejects(
          () =>
            resolveListingItemContext(['p-1'], 'shopee', {
              client: makeStubClient(() => ({
                data: badData,
                error: null,
                status: 200,
              })),
              getItemById: async () => makeItem(),
              getItemVariants: async () => [makeVariant()],
            }),
          RateDataUnavailableError,
          `resolveListingItemContext must fail closed on data=${label}`
        );
      }
    });

    // Empty plain array returns null cleanly
    const emptyRes = await resolveListingItemContext(['p-1'], 'shopee', {
      client: makeStubClient(() => ({ data: [], error: null, status: 200 })),
      getItemById: async () => makeItem(),
      getItemVariants: async () => [makeVariant()],
    });
    assert.equal(emptyRes, null);

    // Valid plain array with status '200' or 206 resolves cleanly
    for (const status of [
      200,
      '200',
      ' 200 ',
      206,
      '206',
      undefined,
    ] as const) {
      const okRes = await resolveListingItemContext(['p-1'], 'shopee', {
        client: makeStubClient(() => ({
          data: [
            {
              item_id: ITEM_ID,
              platform: 'shopee',
              platform_item_id: 'p-1',
            },
          ],
          error: null,
          ...(status !== undefined ? { status } : {}),
        })),
        getItemById: async () => makeItem(),
        getItemVariants: async () => [makeVariant()],
      });
      assert.ok(okRes && okRes !== 'no_variant');
      assert.equal(okRes.item.id, ITEM_ID);
    }
  });

  it('requires data === null or a plain record in listApiItems category maybeSingle lookup', async () => {
    const ownProtoCategory = JSON.parse(
      `{"__proto__":{},"id":"${CATEGORY_ID}"}`
    ) as unknown;

    const invalidCategoryPayloads: Array<[string, unknown]> = [
      ['undefined', undefined],
      ['empty array', []],
      ['row array', [{ id: CATEGORY_ID }]],
      ['string primitive', CATEGORY_ID],
      ['number primitive', 123],
      ['boolean primitive', false],
      ['Date', new Date()],
      ['Map', new Map([['id', CATEGORY_ID]])],
      ['Set', new Set([CATEGORY_ID])],
      ['delegated prototype record', Object.create({ id: CATEGORY_ID })],
      ['own __proto__ record', ownProtoCategory],
      ['revoked Proxy record', makeRevokedValueProxy({ id: CATEGORY_ID })],
      [
        'ownKeys-throwing Proxy record',
        makeOwnKeysThrowingProxy({ id: CATEGORY_ID }),
      ],
      ['throwing id getter', makeThrowingProp('id', {})],
    ];

    await withQuietConsole(async () => {
      for (const [label, badData] of invalidCategoryPayloads) {
        let probeCalled = 0;
        await assert.rejects(
          () =>
            listApiItems(
              'smartphones',
              { limit: 10, offset: 0 },
              {
                client: makeStubClient(() => ({
                  data: badData,
                  error: null,
                  status: 200,
                })),
                listItems: async () => {
                  probeCalled += 1;
                  return [];
                },
                getItemVariantsBatch: async () => new Map(),
              }
            ),
          RateDataUnavailableError,
          `listApiItems must fail closed on category data=${label}`
        );
        assert.equal(
          probeCalled,
          0,
          `listApiItems must not fall back to listItems probe on category data=${label}`
        );
      }
    });

    // Valid data: null triggers schema probe and returns []
    let probeCount = 0;
    const missingCatRes = await listApiItems(
      'unknown-slug',
      { limit: 10, offset: 0 },
      {
        client: makeStubClient(() => ({
          data: null,
          error: null,
          status: 200,
        })),
        listItems: async () => {
          probeCount += 1;
          return [];
        },
        getItemVariantsBatch: async () => new Map(),
      }
    );
    assert.deepEqual(missingCatRes, []);
    assert.equal(probeCount, 1);

    // Valid plain record and null-prototype record with 200 / '200' / 206 succeed
    const nullProtoCat = Object.assign(Object.create(null), {
      id: CATEGORY_ID,
    }) as Record<string, unknown>;
    for (const [catRow, status] of [
      [{ id: CATEGORY_ID }, 200],
      [{ id: CATEGORY_ID }, '200'],
      [{ id: CATEGORY_ID }, ' 200 '],
      [nullProtoCat, 206],
      [nullProtoCat, undefined],
    ] as const) {
      const listed = await listApiItems(
        'smartphones',
        { limit: 10, offset: 0 },
        {
          client: makeStubClient(() => ({
            data: catRow,
            error: null,
            ...(status !== undefined ? { status } : {}),
          })),
          listItems: async (params) => {
            assert.equal(params.categoryId, CATEGORY_ID);
            return [makeItem()];
          },
          getItemVariantsBatch: async () =>
            new Map([[ITEM_ID, [makeVariant()]]]),
        }
      );
      assert.equal(listed?.length, 1);
      assert.equal(listed?.[0]?.id, ITEM_ID);
    }
  });

  it('preserves genuine < 500 non-429 missing-schema null fallback in resolveListingItemContext', async () => {
    await withQuietConsole(async () => {
      const validMissingCases: Array<[string, unknown]> = [
        [
          '404 + PGRST205',
          {
            data: null,
            error: { code: 'PGRST205', message: 'table missing' },
            status: 404,
          },
        ],
        [
          '"404" + 42P01',
          {
            data: null,
            error: { code: '42P01', message: 'relation missing' },
            status: '404',
          },
        ],
        [
          '400 + 42703',
          {
            data: null,
            error: { code: '42703', message: 'column missing' },
            status: 400,
          },
        ],
        [
          '"400" + PGRST204',
          {
            data: null,
            error: { code: 'PGRST204', message: 'column missing' },
            status: '400',
          },
        ],
        [
          'omitted status + padded lowercase code',
          {
            data: null,
            error: { code: ' pgrst205 ', message: 'table missing' },
          },
        ],
        [
          'error.status 404 + 42P01',
          {
            data: null,
            error: { code: '42P01', status: 404, message: 'relation missing' },
          },
        ],
      ];

      for (const [label, envelope] of validMissingCases) {
        const res = await resolveListingItemContext(['p-1'], 'shopee', {
          client: makeStubClient(() => envelope),
        });
        assert.equal(res, null, `${label} must degrade to null`);
      }
    });
  });
});
