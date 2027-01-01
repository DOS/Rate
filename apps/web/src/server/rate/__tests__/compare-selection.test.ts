import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { resetRateClientForTests } from '@/lib/rate-api';
import {
  getComparePageSelection,
  getRequestedComparison,
  parseCompareSlugs,
} from '../compare-selection';

function master(
  slug: string,
  model_key: string,
  status = 'published',
  category = 'smartphones'
) {
  return {
    id: slug,
    slug,
    name: slug,
    model_key,
    status,
    metadata: { category_slug: category },
  };
}

// Deliberately out of URL order. Published siblings need not share a slug prefix.
const longAlias = 'a'.repeat(118);
const catalogue = [
  master('last', 'brand:last:standard'),
  master('acme-128gb', 'brand:acme:128gb'),
  master('other-retail-1tb', 'brand:mixed:1024gb'),
  master('peer-128gb', 'brand:peer:128gb'),
  master('peer-512gb', 'brand:peer:512gb', 'draft'),
  master('peer-pro-256gb', 'brand:peer-pro:256gb'),
  master('acme-256gb', 'brand:acme:256gb'),
  master('mixed-128gb', 'brand:mixed:128gb'),
  master('pad-1tb', 'brand:pad:1024gb', 'published', 'tablets'),
  master('tab', 'brand:tab:standard', 'published', 'tablets'),
  master('first', 'brand:first:standard'),
  master('_retail-1tb', 'brand:retail:1024gb'),
  master('base', 'brand:base:256gb'),
  master('base-512gb', 'brand:base:512gb'),
  master('v2.1-unknown', 'brand:v2.1:unknown'),
  master('v2x1-standard', 'brand:v2x1:standard'),
  master('old-128gb', 'old_phone_128gb'),
  master('duo-128gb', 'brand:duo:128gb'),
  master('boxed-duo', 'brand:duo'),
  master(`${longAlias}-128gb`, 'brand:long:128gb'),
  master(`${longAlias}-1`, 'brand:different:standard'),
];

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';
const requests: URL[] = [];
const acmeItem = {
  id: 'acme-item',
  slug: 'acme',
  default_variant_id: 'acme-128gb',
};
type StubItem = {
  id: string;
  slug: string;
  default_variant_id: string | null;
  name?: string;
  merchant_count?: number;
  modelPrefix?: string;
};
type StubMasterRow = ReturnType<typeof master> & Record<string, unknown>;
let publishedItems: StubItem[] | null;
let catalogOverride: StubMasterRow[] | null;

beforeEach(() => {
  delete process.env.RATE_ITEM_MODEL;
  resetRateClientForTests();
  requests.length = 0;
  publishedItems = null;
  catalogOverride = null;
  mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    requests.push(url);
    const query = url.searchParams;
    if (url.pathname.endsWith('/categories')) return Response.json([]);
    const sourceRows = catalogOverride ?? catalogue;
    const published = sourceRows
      .filter((row) => row.status === 'published')
      .map((row) => {
        const modelKey = String(row.model_key ?? '');
        const matchedItem = publishedItems?.find((item) => {
          const prefix =
            item.modelPrefix ??
            (item.id === acmeItem.id ? 'brand:acme:' : `brand:${item.slug}:`);
          return modelKey.startsWith(prefix);
        });
        return matchedItem
          ? {
              ...row,
              item_id: matchedItem.id,
              variant_key: modelKey.split(':')[2],
            }
          : row;
      });
    if (url.pathname.endsWith('/rpc/search_master_products')) {
      return Response.json(published);
    }
    if (url.pathname.endsWith('/items')) {
      if (publishedItems) {
        const idFilter = query.get('id') ?? '';
        const inIds = idFilter.startsWith('in.(')
          ? new Set(
              idFilter
                .slice(4, -1)
                .split(',')
                .map((s) => s.replace(/^"|"$/g, ''))
            )
          : null;
        return Response.json(
          publishedItems.filter(
            (item) =>
              query.get('slug') === `eq.${item.slug}` ||
              query.get('id') === `eq.${item.id}` ||
              Boolean(inIds?.has(item.id))
          )
        );
      }
      return Response.json(
        { code: 'PGRST205', message: 'Item table unavailable' },
        { status: 404 }
      );
    }
    assert.equal(url.pathname, '/rest/v1/master_products');
    if (query.get('select') === 'id,item_id') {
      if (!publishedItems) {
        return Response.json(
          { code: 'PGRST205', message: 'Item table unavailable' },
          { status: 404 }
        );
      }
      const idFilter = query.get('id') ?? '';
      assert.ok(idFilter.startsWith('in.('));
      const wantedIds = new Set(
        idFilter
          .slice(4, -1)
          .split(',')
          .map((s) => s.replace(/^"|"$/g, ''))
      );
      return Response.json(
        published
          .filter((row) => wantedIds.has(String(row.id)))
          .map((row) => {
            const itemId = Object.prototype.hasOwnProperty.call(row, 'item_id')
              ? (row as Record<string, unknown>).item_id
              : null;
            return {
              id: row.id,
              item_id: typeof itemId === 'string' ? itemId : null,
            };
          })
      );
    }
    const slugFilter = query.get('slug') ?? '';
    if (slugFilter.startsWith('eq.')) {
      assert.equal(query.get('status'), 'in.(published,archived)');
      return Response.json(
        published.filter((row) => row.slug === slugFilter.slice(3))
      );
    }
    assert.equal(query.get('status'), 'eq.published');
    const itemIdFilter = query.get('item_id') ?? '';
    if (itemIdFilter.startsWith('eq.') || itemIdFilter.startsWith('in.(')) {
      const wantedItems = itemIdFilter.startsWith('eq.')
        ? new Set([itemIdFilter.slice(3)])
        : new Set(
            itemIdFilter
              .slice(4, -1)
              .split(',')
              .map((s) => s.replace(/^"|"$/g, ''))
          );
      const variants = published.filter((row) => {
        const itemId = Object.prototype.hasOwnProperty.call(row, 'item_id')
          ? (row as Record<string, unknown>).item_id
          : null;
        return typeof itemId === 'string' && wantedItems.has(itemId);
      });
      return Response.json(Number(query.get('offset')) > 0 ? [] : variants);
    }
    if (slugFilter.startsWith('in.(')) {
      const slugs = slugFilter.slice(4, -1).split(',');
      return Response.json(published.filter((row) => slugs.includes(row.slug)));
    }
    if (slugFilter.startsWith('match.')) {
      if (slugFilter.includes('offline')) {
        return Response.json(
          { message: 'Fixture alias read failed' },
          { status: 400 }
        );
      }
      const pattern = new RegExp(slugFilter.slice('match.'.length));
      const rows = published.filter((row) => pattern.test(row.slug));
      return Response.json(rows.slice(0, 1), {
        headers: {
          'content-range': rows.length ? `0-0/${rows.length}` : '*/0',
        },
      });
    }
    assert.ok(slugFilter.startsWith('neq.'));
    const modelFilter = query.get('model_key') ?? '';
    assert.ok(modelFilter.startsWith('match.'));
    const family = new RegExp(modelFilter.slice('match.'.length));
    return Response.json(
      published
        .filter(
          (row) =>
            row.slug !== slugFilter.slice(4) && family.test(row.model_key)
        )
        .slice(0, 1)
    );
  });
});

afterEach(() => {
  mock.restoreAll();
  resetRateClientForTests();
});

async function openSharedLink(link: string) {
  const query = new URL(link, 'https://rate.test').searchParams;
  const { products, resolvedSelection } = await getRequestedComparison(
    query.get('slugs')!.split(','),
    Object.fromEntries(query)
  );
  assert.equal(resolvedSelection, null);
  return products.map((row) => row.slug);
}

test('a cold pinned and bare link keeps the selected size and all four columns in URL order', async () => {
  const link = '/compare?slugs=first,acme@256gb,peer,last';
  const expected = ['first', 'acme-256gb', 'peer-128gb', 'last'];
  assert.deepEqual(await openSharedLink(link), expected);
  assert.ok(requests.some((url) => url.pathname.endsWith('/items')));
  process.env.RATE_ITEM_MODEL = 'nullable_variant';
  assert.deepEqual(await openSharedLink(link), expected);
});

test('bare-only links recover unique masters and skip ambiguous Items without shifting their peers', async () => {
  assert.deepEqual(
    await openSharedLink('/compare?slugs=peer,acme,mixed,v2.1'),
    ['peer-128gb', 'v2.1-unknown']
  );
  assert.deepEqual(await openSharedLink('/compare?slugs=mixed,acme'), []);
  assert.deepEqual(
    await openSharedLink('/compare?slugs=base,peer,peer-128gb'),
    ['base', 'peer-128gb']
  );
});

test('a recovered first master locks the category in URL order', async () => {
  assert.deepEqual(await openSharedLink('/compare?slugs=pad,first,tab,peer'), [
    'pad-1tb',
    'tab',
  ]);
});

test('legacy model keys use the same Item family as the backfill', async () => {
  assert.deepEqual(await openSharedLink('/compare?slugs=old,duo'), [
    'old-128gb',
  ]);
});

test('a failed alias lookup or an overlong master cannot replace a column with another product', async () => {
  assert.deepEqual(
    await openSharedLink(`/compare?slugs=first,${longAlias},offline,last`),
    ['first', 'last']
  );
});

test('a working Item lookup selects the pin or default before any fallback hint', async () => {
  publishedItems = [acmeItem];
  process.env.RATE_ITEM_MODEL = 'item';
  for (const [token, expected] of [
    ['acme@256gb', 'acme-256gb'],
    ['acme', 'acme-128gb'],
  ] as const) {
    const selection = await getRequestedComparison([token], {
      [`variant.${token}`]: '_retail-1tb',
    });
    assert.deepEqual(selection.resolvedSelection, [expected]);
    assert.deepEqual(
      selection.products.map((row) => row.slug),
      [expected]
    );
  }
  assert.ok(
    requests.every((url) => !url.searchParams.get('slug')?.startsWith('match.'))
  );
});

test('an unknown explicit token keeps the matrix empty and tokenless URLs keep category defaults', async () => {
  process.env.RATE_ITEM_MODEL = 'item';
  publishedItems = [];
  const requested = await getComparePageSelection({ slugs: 'missing-phone' });
  assert.deepEqual(requested.resolvedSelection, ['missing-phone']);
  assert.equal(requested.hasExplicitSlugs, true);
  assert.deepEqual(requested.initialProducts, []);

  for (const slugs of [undefined, '', ' , , ']) {
    const defaults = await getComparePageSelection({ slugs, cat: 'tablets' });
    assert.equal(defaults.hasExplicitSlugs, false);
    assert.deepEqual(
      defaults.initialProducts.map((row) => row.slug),
      ['pad-1tb', 'tab']
    );
  }
});

test('working Item reads keep unlinked pins and Item-backed pins in URL order', async () => {
  process.env.RATE_ITEM_MODEL = 'item';
  const tokens = ['first', 'acme@256gb', 'base@512gb', 'last'];
  const expected = ['first', 'acme-256gb', 'base-512gb', 'last'];
  for (const items of [[], [acmeItem]]) {
    publishedItems = items;
    const selection = await getRequestedComparison(tokens, {});
    assert.deepEqual(selection.resolvedSelection, expected);
    assert.deepEqual(
      selection.products.map((row) => row.slug),
      expected
    );
  }
});

test('an inferred master and a renamed Item keep only the first requested size', async () => {
  process.env.RATE_ITEM_MODEL = 'item';
  publishedItems = [{ ...acmeItem, slug: 'acme-new' }];
  for (const [tokens, expected] of [
    [
      ['acme@128gb', 'last', 'acme-new@256gb'],
      ['acme-128gb', 'last'],
    ],
    [
      ['acme-new@256gb', 'last', 'acme@128gb'],
      ['acme-256gb', 'last'],
    ],
  ] as const) {
    const selection = await getRequestedComparison(tokens, {});
    assert.deepEqual(selection.resolvedSelection, expected);
    assert.deepEqual(
      selection.products.map((row) => row.slug),
      expected
    );
  }
  assert.ok(
    requests.every(
      (url) => !url.pathname.endsWith('/items') || !url.searchParams.has('id')
    )
  );
  const aliases = await getRequestedComparison(['old@128gb', 'other@256gb'], {
    'variant.old@128gb': 'acme-128gb',
    'variant.other@256gb': 'acme-256gb',
  });
  assert.deepEqual(aliases.resolvedSelection, ['acme-128gb']);
});

test('an overlong unlinked token cannot select a different master by its truncated slug', async () => {
  process.env.RATE_ITEM_MODEL = 'item';
  publishedItems = [];
  const selection = await getComparePageSelection({ slugs: `${longAlias}-1x` });
  assert.deepEqual(selection.initialProducts, []);
});

test('unlinked pins honor represented masters, keep the first size, and drop unpublished sizes', async () => {
  process.env.RATE_ITEM_MODEL = 'item';
  publishedItems = [];
  const selection = await getRequestedComparison(
    ['acme@1024gb', 'last', 'acme@128gb', 'base@256gb'],
    { 'variant.acme@1024gb': '_retail-1tb' }
  );
  assert.deepEqual(
    selection.products.map((row) => row.slug),
    ['_retail-1tb', 'last']
  );
});

test('pins and explicit hints keep their represented master even for legacy slugs', async () => {
  assert.deepEqual(
    await openSharedLink(
      '/compare?slugs=Acme@256GB,acme@128gb,peer-128gb@128gb,base@standard&variant.acme@256gb=bad,extra'
    ),
    ['acme-256gb', 'peer-128gb', 'base']
  );
  assert.deepEqual(
    await openSharedLink(
      '/compare?slugs=acme@1024gb,base@256gb,peer&variant.acme@1024gb=_retail-1tb&variant.base@256gb=base'
    ),
    ['_retail-1tb', 'base', 'peer-128gb']
  );
  assert.deepEqual(
    await openSharedLink(
      '/compare?slugs=mixed,acme&variant.mixed=other-retail-1tb&variant.acme=acme-256gb'
    ),
    ['other-retail-1tb', 'acme-256gb']
  );
  assert.deepEqual(await openSharedLink('/compare?slugs=peer@512gb,last'), [
    'last',
  ]);
});

test('tokenless /compare deduplicates multiple variants of the same Item under RATE_ITEM_MODEL (#1820)', async () => {
  catalogOverride = [
    {
      ...master('acme-256gb', 'brand:acme:256gb'),
      name: 'Acme Phone 256GB',
      min_price: 24_990_000,
      max_price: 26_990_000,
      merchant_count: 3,
      storage_gb: 256,
    },
    {
      ...master('acme-128gb', 'brand:acme:128gb'),
      name: 'Acme Phone 128GB',
      min_price: 19_990_000,
      max_price: 20_990_000,
      merchant_count: 2,
      storage_gb: 128,
    },
    master('peer-128gb', 'brand:peer:128gb'),
    master('last', 'brand:last:standard'),
  ];
  publishedItems = [
    {
      ...acmeItem,
      name: 'Acme Phone',
      merchant_count: 9,
      modelPrefix: 'brand:acme:',
    },
  ];

  // Default (unset) and 'off' both behave as active Item model, collapsing
  // acme-256gb and acme-128gb to one standing variant in both initialProducts
  // and catalogCandidates while preserving that variant's own name, price range,
  // and merchant count and attaching item_slug.
  for (const mode of [undefined, 'off', 'item'] as const) {
    if (mode === undefined) delete process.env.RATE_ITEM_MODEL;
    else process.env.RATE_ITEM_MODEL = mode;
    const itemDefaults = await getComparePageSelection({});
    assert.equal(itemDefaults.hasExplicitSlugs, false);
    assert.deepEqual(
      itemDefaults.initialProducts.map((row) => row.slug),
      ['acme-128gb', 'peer-128gb', 'last']
    );
    assert.deepEqual(
      itemDefaults.catalogCandidates.map((row) => row.slug),
      ['acme-128gb', 'peer-128gb', 'last']
    );
    assert.deepEqual(itemDefaults.rawCandidateSlugs, [
      'acme-256gb',
      'acme-128gb',
      'peer-128gb',
      'last',
    ]);
    const standingAcme = itemDefaults.initialProducts[0] as Record<
      string,
      unknown
    >;
    assert.equal(standingAcme.name, 'Acme Phone 128GB');
    assert.equal(standingAcme.min_price, 19_990_000);
    assert.equal(standingAcme.max_price, 20_990_000);
    assert.equal(standingAcme.merchant_count, 2);
    assert.equal(standingAcme.item_slug, 'acme');
  }

  // Flag on, Item table unavailable: graceful fallback to variant rows.
  publishedItems = null;
  const fallbackDefaults = await getComparePageSelection({});
  assert.deepEqual(
    fallbackDefaults.initialProducts.map((row) => row.slug),
    ['acme-256gb', 'acme-128gb', 'peer-128gb']
  );
});

test('parseCompareSlugs rejects malformed inputs, sparse holes, Array.prototype[0], and prototype keys', () => {
  assert.deepEqual(
    parseCompareSlugs(' first , acme@256gb , first , peer , last , extra '),
    ['first', 'acme@256gb', 'peer', 'last']
  );
  assert.deepEqual(parseCompareSlugs(['first,last', 'ignored']), [
    'first',
    'last',
  ]);
  assert.deepEqual(parseCompareSlugs(undefined), []);
  assert.deepEqual(parseCompareSlugs(null as never), []);
  assert.deepEqual(parseCompareSlugs(123 as never), []);
  assert.deepEqual(parseCompareSlugs({ slugs: 'first' } as never), []);
  assert.deepEqual(parseCompareSlugs(new Map([['0', 'first']]) as never), []);
  assert.deepEqual(parseCompareSlugs([123 as never]), []);
  assert.deepEqual(
    parseCompareSlugs(
      '__proto__,constructor,prototype,toString,valueOf,hasOwnProperty,CONSTRUCTOR,ToString,__proto__@128gb,toString@256gb,first,last'
    ),
    ['first', 'last']
  );

  const sparseInput: string[] = [];
  sparseInput[1] = 'first,last';
  const hadProtoZero = Object.prototype.hasOwnProperty.call(Array.prototype, 0);
  const prevProtoZero = Object.getOwnPropertyDescriptor(Array.prototype, 0);
  try {
    Object.defineProperty(Array.prototype, 0, {
      value: 'evil-slug',
      configurable: true,
      writable: true,
    });
    assert.deepEqual(parseCompareSlugs(sparseInput), []);
  } finally {
    if (hadProtoZero && prevProtoZero) {
      Object.defineProperty(Array.prototype, 0, prevProtoZero);
    } else {
      delete (Array.prototype as unknown as Record<number, unknown>)[0];
    }
  }
});

test('getRequestedComparison and getComparePageSelection guard malformed, non-plain, and sparse inputs', async () => {
  const malformedParams = [
    null,
    undefined,
    123,
    ['first'],
    new Date(),
    new Map([['slugs', 'first']]),
  ];
  for (const bad of malformedParams) {
    const page = await getComparePageSelection(bad as never);
    assert.equal(page.hasExplicitSlugs, false);
    assert.equal(page.activeCategory, 'smartphones');
    assert.deepEqual(
      page.initialProducts.map((row) => row.slug),
      ['last', 'acme-128gb', 'other-retail-1tb']
    );
  }

  for (const badTokens of [
    null,
    undefined,
    'first',
    { 0: 'first', length: 1 },
  ]) {
    const res = await getRequestedComparison(badTokens as never, {});
    assert.deepEqual(res, { products: [], resolvedSelection: undefined });
  }

  const unsafeTokens = await getRequestedComparison(
    [
      '__proto__',
      'constructor',
      'prototype',
      'toString',
      'valueOf',
      'hasOwnProperty',
      '__proto__@128gb',
      'toString@256gb',
      123 as never,
      null as never,
    ],
    {}
  );
  assert.deepEqual(unsafeTokens, {
    products: [],
    resolvedSelection: undefined,
  });

  const sparseTokens: string[] = [];
  sparseTokens[1] = 'first';
  sparseTokens[3] = 'last';
  const sparseHint: string[] = [];
  sparseHint[1] = 'acme-256gb';
  const sparseSlugs: string[] = [];
  sparseSlugs[1] = 'acme-256gb';
  const sparseCat: string[] = [];
  sparseCat[1] = 'tablets';

  const hadProtoZero = Object.prototype.hasOwnProperty.call(Array.prototype, 0);
  const prevProtoZero = Object.getOwnPropertyDescriptor(Array.prototype, 0);
  try {
    Object.defineProperty(Array.prototype, 0, {
      value: 'acme-256gb',
      configurable: true,
      writable: true,
    });
    const comparison = await getRequestedComparison(sparseTokens, {
      'variant.first': sparseHint,
    });
    assert.deepEqual(
      comparison.products.map((row) => row.slug),
      ['first', 'last']
    );

    const page = await getComparePageSelection({
      slugs: sparseSlugs,
      cat: sparseCat,
    });
    assert.equal(page.hasExplicitSlugs, false);
    assert.equal(page.activeCategory, 'smartphones');
  } finally {
    if (hadProtoZero && prevProtoZero) {
      Object.defineProperty(Array.prototype, 0, prevProtoZero);
    } else {
      delete (Array.prototype as unknown as Record<number, unknown>)[0];
    }
  }
});

test('Object.create(null) params achieve parity with plain objects and ignore unsafe own keys', async () => {
  const plainParams = {
    slugs: 'first,acme@1024gb,__proto__,toString',
    cat: 'tablets',
    'variant.acme@1024gb': '_retail-1tb',
  };
  const nullProtoParams = Object.assign(
    Object.create(null),
    plainParams
  ) as Record<string, string | string[] | undefined>;
  Object.defineProperty(nullProtoParams, '__proto__', {
    value: 'evil',
    enumerable: true,
    configurable: true,
  });
  Object.defineProperty(nullProtoParams, 'constructor', {
    value: 'evil',
    enumerable: true,
    configurable: true,
  });
  Object.defineProperty(nullProtoParams, 'toString', {
    value: 'evil',
    enumerable: true,
    configurable: true,
  });

  const plainPage = await getComparePageSelection(plainParams);
  const nullProtoPage = await getComparePageSelection(nullProtoParams);
  assert.deepEqual(nullProtoPage, plainPage);
  assert.deepEqual(
    nullProtoPage.initialProducts.map((row) => row.slug),
    ['first', '_retail-1tb']
  );

  const plainReq = await getRequestedComparison(
    ['acme@1024gb', 'last'],
    plainParams
  );
  const nullProtoReq = await getRequestedComparison(
    ['acme@1024gb', 'last'],
    nullProtoParams
  );
  assert.deepEqual(nullProtoReq, plainReq);

  const tokenlessPlain = await getComparePageSelection({ cat: 'tablets' });
  const tokenlessNullProto = await getComparePageSelection(
    Object.assign(Object.create(null), { cat: 'tablets' })
  );
  assert.deepEqual(tokenlessNullProto, tokenlessPlain);
  assert.equal(tokenlessNullProto.activeCategory, 'tablets');
});

test('Object.prototype and Array.prototype pollution cannot leak into compare selection', async () => {
  const pollutedKeys = [
    'slugs',
    'cat',
    'category',
    'empty',
    'variant.first',
    'variant.acme@256gb',
    'error',
    'item_id',
    'item_slug',
    'id',
    'metadata',
    'specifications',
  ] as const;
  const prevDescriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const key of pollutedKeys) {
    prevDescriptors.set(
      key,
      Object.getOwnPropertyDescriptor(Object.prototype, key)
    );
  }
  const hadProtoZero = Object.prototype.hasOwnProperty.call(Array.prototype, 0);
  const prevProtoZero = Object.getOwnPropertyDescriptor(Array.prototype, 0);

  try {
    Object.defineProperty(Object.prototype, 'slugs', {
      value: 'acme',
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'cat', {
      value: 'tablets',
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'category', {
      value: 'tablets',
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'empty', {
      value: '1',
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'variant.first', {
      value: 'acme-256gb',
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'variant.acme@256gb', {
      value: '_retail-1tb',
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'error', {
      value: { message: 'polluted-error' },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'item_id', {
      value: 'acme-item',
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'item_slug', {
      value: 'polluted-item-slug',
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'id', {
      value: 'acme-128gb',
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'metadata', {
      value: { category_slug: 'tablets' },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Object.prototype, 'specifications', {
      value: { category_slug: 'tablets' },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(Array.prototype, 0, {
      value: 'acme-256gb',
      configurable: true,
      writable: true,
    });

    // Legacy mode: ignores Object.prototype.slugs, cat, category, variant.*, error
    const legacyPage = await getComparePageSelection({});
    assert.equal(legacyPage.hasExplicitSlugs, false);
    assert.equal(legacyPage.activeCategory, 'smartphones');
    assert.deepEqual(
      legacyPage.initialProducts.map((row) => row.slug),
      ['last', 'acme-128gb', 'other-retail-1tb']
    );

    const legacyReq = await getRequestedComparison(
      ['first', 'peer', 'last'],
      {}
    );
    assert.deepEqual(
      legacyReq.products.map((row) => row.slug),
      ['first', 'peer-128gb', 'last']
    );

    // Item model mode: ignores Object.prototype.item_id (no false duplicate
    // suppression) and ignores Object.prototype.item_slug on unlinked rows.
    process.env.RATE_ITEM_MODEL = 'item';
    publishedItems = [acmeItem];
    const itemReq = await getRequestedComparison(['first', 'last'], {});
    assert.deepEqual(itemReq.resolvedSelection, ['first', 'last']);
    assert.deepEqual(
      itemReq.products.map((row) => row.slug),
      ['first', 'last']
    );

    const itemPage = await getComparePageSelection({});
    assert.equal(itemPage.activeCategory, 'smartphones');
    const firstRow = itemPage.initialProducts[0] as Record<string, unknown>;
    assert.equal(
      Object.prototype.hasOwnProperty.call(firstRow, 'item_slug'),
      false
    );
  } finally {
    for (const key of pollutedKeys) {
      const prev = prevDescriptors.get(key);
      if (prev) {
        Object.defineProperty(Object.prototype, key, prev);
      } else {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    }
    if (hadProtoZero && prevProtoZero) {
      Object.defineProperty(Array.prototype, 0, prevProtoZero);
    } else {
      delete (Array.prototype as unknown as Record<number, unknown>)[0];
    }
  }
});

test('explicit empty=1 preserves cleared state without auto-seeding while tokenless visits auto-seed top 3 (DOS/Rate#3723)', async () => {
  const cleared = await getComparePageSelection({
    category: 'smartphones',
    empty: '1',
  });
  assert.equal(cleared.hasExplicitSlugs, false);
  assert.equal(cleared.hasExplicitEmpty, true);
  assert.equal(cleared.activeCategory, 'smartphones');
  assert.deepEqual(cleared.initialProducts, []);

  const clearedTrue = await getComparePageSelection({
    category: 'tablets',
    empty: 'true',
  });
  assert.equal(clearedTrue.hasExplicitEmpty, true);
  assert.equal(clearedTrue.activeCategory, 'tablets');
  assert.deepEqual(clearedTrue.initialProducts, []);

  // Explicit slugs always override empty=1.
  const explicitOverride = await getComparePageSelection({
    slugs: 'first,last',
    empty: '1',
  });
  assert.equal(explicitOverride.hasExplicitSlugs, true);
  assert.equal(explicitOverride.hasExplicitEmpty, false);
  assert.deepEqual(
    explicitOverride.initialProducts.map((row) => row.slug),
    ['first', 'last']
  );

  // When default smartphones category has 0 items and no explicit category was requested,
  // auto-seed falls back gracefully to the first populated category (fails open if < 3).
  catalogOverride = [
    master('pad-1tb', 'brand:pad:1024gb', 'published', 'tablets'),
    master('tab', 'brand:tab:standard', 'published', 'tablets'),
  ];
  const fallbackPopulated = await getComparePageSelection({});
  assert.equal(fallbackPopulated.hasExplicitEmpty, false);
  assert.equal(fallbackPopulated.activeCategory, 'tablets');
  assert.deepEqual(
    fallbackPopulated.initialProducts.map((row) => row.slug),
    ['pad-1tb', 'tab']
  );

  // When an explicit category has 0 items, keep that category and fail open with [].
  const explicitEmptyCategory = await getComparePageSelection({
    category: 'laptops',
  });
  assert.equal(explicitEmptyCategory.activeCategory, 'laptops');
  assert.deepEqual(explicitEmptyCategory.initialProducts, []);

  // When entire catalog is empty, fail open cleanly with [].
  catalogOverride = [];
  const emptyCatalog = await getComparePageSelection({});
  assert.equal(emptyCatalog.activeCategory, 'smartphones');
  assert.deepEqual(emptyCatalog.initialProducts, []);
});

test('bare /compare fetches target category defaults when global top-50 contains zero smartphones (DOS/Rate#7101)', async () => {
  const monitors = [
    {
      ...master(
        'gigabyte-gs25f14',
        'gigabyte:gs25f14:standard',
        'published',
        'monitors'
      ),
      name: 'Gigabyte GS25F14',
      category_id: 'cat-monitors',
    },
    {
      ...master(
        'hatek-ht3225s',
        'hatek:ht3225s:standard',
        'published',
        'monitors'
      ),
      name: 'Hatek HT3225S',
      category_id: 'cat-monitors',
    },
    {
      ...master(
        'gigabyte-g25f2a',
        'gigabyte:g25f2a:standard',
        'published',
        'monitors'
      ),
      name: 'Gigabyte G25F2A',
      category_id: 'cat-monitors',
    },
  ];
  const smartphones = [
    {
      ...master('acme-256gb', 'brand:acme:256gb', 'published', 'smartphones'),
      name: 'Acme Phone 256GB',
      category_id: 'cat-smartphones',
      item_id: 'acme-item',
      variant_key: '256gb',
      min_price: 24_990_000,
      max_price: 26_990_000,
      merchant_count: 3,
    },
    {
      ...master('acme-128gb', 'brand:acme:128gb', 'published', 'smartphones'),
      name: 'Acme Phone 128GB',
      category_id: 'cat-smartphones',
      item_id: 'acme-item',
      variant_key: '128gb',
      min_price: 19_990_000,
      max_price: 20_990_000,
      merchant_count: 2,
    },
    {
      ...master('peer-128gb', 'brand:peer:128gb', 'published', 'smartphones'),
      name: 'Peer Phone 128GB',
      category_id: 'cat-smartphones',
    },
    {
      ...master(
        'last-phone',
        'brand:last:standard',
        'published',
        'smartphones'
      ),
      name: 'Last Phone',
      category_id: 'cat-smartphones',
    },
  ];
  const tablets = [
    {
      ...master('tab-one', 'brand:tab-one:standard', 'published', 'tablets'),
      name: 'Tab One',
      category_id: 'cat-tablets',
    },
  ];
  const itemsById = new Map([
    [
      'acme-item',
      {
        id: 'acme-item',
        slug: 'acme',
        default_variant_id: 'acme-128gb',
        name: 'Acme Phone',
      },
    ],
  ]);
  const rpcCategoryCalls: Array<string | null> = [];

  mock.restoreAll();
  resetRateClientForTests();
  mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const query = url.searchParams;
      if (url.pathname.endsWith('/categories')) {
        const categories = [
          { id: 'cat-monitors', slug: 'monitors' },
          { id: 'cat-smartphones', slug: 'smartphones' },
          { id: 'cat-tablets', slug: 'tablets' },
        ];
        const slugFilter = query.get('slug') ?? '';
        if (slugFilter.startsWith('eq.')) {
          const found = categories.find(
            (cat) => cat.slug === slugFilter.slice(3)
          );
          return Response.json(found ?? null);
        }
        return Response.json(categories);
      }
      if (url.pathname.endsWith('/rpc/search_master_products')) {
        let body: Record<string, unknown> = {};
        if (typeof init?.body === 'string') {
          body = JSON.parse(init.body) as Record<string, unknown>;
        } else if (input instanceof Request) {
          body = (await input.clone().json()) as Record<string, unknown>;
        }
        const categoryId =
          typeof body.p_category_id === 'string' ? body.p_category_id : null;
        rpcCategoryCalls.push(categoryId);
        if (categoryId === 'cat-smartphones') {
          return Response.json(smartphones);
        }
        if (categoryId === 'cat-tablets') {
          return Response.json(tablets);
        }
        // Simulate live top-50 global window filled exclusively with monitors.
        return Response.json(monitors);
      }
      if (url.pathname.endsWith('/items')) {
        const idFilter = query.get('id') ?? '';
        const slugFilter = query.get('slug') ?? '';
        const wantedIds = idFilter.startsWith('in.(')
          ? idFilter
              .slice(4, -1)
              .split(',')
              .map((s) => s.replace(/^"|"$/g, ''))
          : idFilter.startsWith('eq.')
            ? [idFilter.slice(3)]
            : [];
        const rows = [...itemsById.values()].filter(
          (item) =>
            wantedIds.includes(item.id) ||
            (slugFilter.startsWith('eq.') && item.slug === slugFilter.slice(3))
        );
        return Response.json(rows);
      }
      if (url.pathname === '/rest/v1/master_products') {
        const allRows = [...monitors, ...smartphones, ...tablets];
        if (query.get('select') === 'id,item_id') {
          const idFilter = query.get('id') ?? '';
          const wantedIds = new Set(
            idFilter
              .slice(4, -1)
              .split(',')
              .map((s) => s.replace(/^"|"$/g, ''))
          );
          return Response.json(
            allRows
              .filter((row) => wantedIds.has(String(row.id)))
              .map((row) => ({
                id: row.id,
                item_id:
                  'item_id' in row && typeof row.item_id === 'string'
                    ? row.item_id
                    : null,
              }))
          );
        }
        const itemIdFilter = query.get('item_id') ?? '';
        if (itemIdFilter.startsWith('eq.') || itemIdFilter.startsWith('in.(')) {
          const wantedItems = itemIdFilter.startsWith('eq.')
            ? new Set([itemIdFilter.slice(3)])
            : new Set(
                itemIdFilter
                  .slice(4, -1)
                  .split(',')
                  .map((s) => s.replace(/^"|"$/g, ''))
              );
          const variants = allRows.filter(
            (row) =>
              'item_id' in row &&
              typeof row.item_id === 'string' &&
              wantedItems.has(row.item_id)
          );
          return Response.json(Number(query.get('offset')) > 0 ? [] : variants);
        }
      }
      return Response.json([]);
    }
  );

  // Bare /compare must fetch smartphones instead of falling back to monitors.
  const bareSelection = await getComparePageSelection({});
  assert.equal(bareSelection.activeCategory, 'smartphones');
  assert.deepEqual(rpcCategoryCalls, [null, 'cat-smartphones']);
  assert.deepEqual(
    bareSelection.initialProducts.map((row) => row.slug),
    ['acme-128gb', 'peer-128gb', 'last-phone']
  );
  const standingAcme = bareSelection.initialProducts[0] as Record<
    string,
    unknown
  >;
  assert.equal(standingAcme.name, 'Acme Phone 128GB');
  assert.equal(standingAcme.min_price, 19_990_000);
  assert.equal(standingAcme.merchant_count, 2);
  assert.equal(standingAcme.item_slug, 'acme');
  assert.deepEqual(
    bareSelection.catalogCandidates.map((row) => row.slug),
    [
      'gigabyte-gs25f14',
      'hatek-ht3225s',
      'gigabyte-g25f2a',
      'acme-128gb',
      'peer-128gb',
      'last-phone',
    ]
  );
  assert.ok(bareSelection.rawCandidateSlugs.includes('acme-256gb'));
  assert.ok(bareSelection.rawCandidateSlugs.includes('acme-128gb'));
  assert.equal(
    new Set(bareSelection.rawCandidateSlugs).size,
    bareSelection.rawCandidateSlugs.length
  );

  // Explicit category param also fetches its target category when absent from top-50.
  rpcCategoryCalls.length = 0;
  const tabletSelection = await getComparePageSelection({
    category: 'tablets',
  });
  assert.equal(tabletSelection.activeCategory, 'tablets');
  assert.deepEqual(rpcCategoryCalls, [null, 'cat-tablets']);
  assert.deepEqual(
    tabletSelection.initialProducts.map((row) => row.slug),
    ['tab-one']
  );
});

test('bare /compare tops up when global top-50 has fewer than 3 smartphones and dedupes by item_slug (DOS/Rate#7101)', async () => {
  const top50WithOnePhone = [
    {
      ...master(
        'gigabyte-gs25f14',
        'gigabyte:gs25f14:standard',
        'published',
        'monitors'
      ),
      name: 'Gigabyte GS25F14',
      category_id: 'cat-monitors',
    },
    {
      ...master('acme-256gb', 'brand:acme:256gb', 'published', 'smartphones'),
      name: 'Acme Phone 256GB',
      category_id: 'cat-smartphones',
      item_id: 'acme-item',
      variant_key: '256gb',
    },
  ];
  const smartphones = [
    {
      ...master('acme-128gb', 'brand:acme:128gb', 'published', 'smartphones'),
      name: 'Acme Phone 128GB',
      category_id: 'cat-smartphones',
      item_id: 'acme-item',
      variant_key: '128gb',
    },
    {
      ...master('peer-128gb', 'brand:peer:128gb', 'published', 'smartphones'),
      name: 'Peer Phone 128GB',
      category_id: 'cat-smartphones',
    },
    {
      ...master(
        'last-phone',
        'brand:last:standard',
        'published',
        'smartphones'
      ),
      name: 'Last Phone',
      category_id: 'cat-smartphones',
    },
  ];
  const rpcCategoryCalls: Array<string | null> = [];

  mock.restoreAll();
  resetRateClientForTests();
  mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const query = url.searchParams;
      if (url.pathname.endsWith('/categories')) {
        const categories = [
          { id: 'cat-monitors', slug: 'monitors' },
          { id: 'cat-smartphones', slug: 'smartphones' },
        ];
        const slugFilter = query.get('slug') ?? '';
        if (slugFilter.startsWith('eq.')) {
          return Response.json(
            categories.find((cat) => cat.slug === slugFilter.slice(3)) ?? null
          );
        }
        return Response.json(categories);
      }
      if (url.pathname.endsWith('/rpc/search_master_products')) {
        let body: Record<string, unknown> = {};
        if (typeof init?.body === 'string') {
          body = JSON.parse(init.body) as Record<string, unknown>;
        } else if (input instanceof Request) {
          body = (await input.clone().json()) as Record<string, unknown>;
        }
        const categoryId =
          typeof body.p_category_id === 'string' ? body.p_category_id : null;
        rpcCategoryCalls.push(categoryId);
        return Response.json(
          categoryId === 'cat-smartphones' ? smartphones : top50WithOnePhone
        );
      }
      if (url.pathname.endsWith('/items')) {
        return Response.json([
          {
            id: 'acme-item',
            slug: 'acme',
            default_variant_id: 'acme-128gb',
            name: 'Acme Phone',
          },
        ]);
      }
      if (url.pathname === '/rest/v1/master_products') {
        const allRows = [...top50WithOnePhone, ...smartphones];
        if (query.get('select') === 'id,item_id') {
          const idFilter = query.get('id') ?? '';
          const wantedIds = new Set(
            idFilter
              .slice(4, -1)
              .split(',')
              .map((s) => s.replace(/^"|"$/g, ''))
          );
          return Response.json(
            allRows
              .filter((row) => wantedIds.has(String(row.id)))
              .map((row) => ({
                id: row.id,
                item_id:
                  'item_id' in row && typeof row.item_id === 'string'
                    ? row.item_id
                    : null,
              }))
          );
        }
        return Response.json(
          Number(query.get('offset')) > 0
            ? []
            : allRows.filter(
                (row) => 'item_id' in row && row.item_id === 'acme-item'
              )
        );
      }
      return Response.json([]);
    }
  );

  const selection = await getComparePageSelection({});
  assert.equal(selection.activeCategory, 'smartphones');
  assert.deepEqual(rpcCategoryCalls, [null, 'cat-smartphones']);
  // acme-256gb (standing from top-50) wins, acme-128gb (same item_slug 'acme')
  // is deduplicated, and peer-128gb + last-phone top the defaults up to 3.
  assert.deepEqual(
    selection.initialProducts.map((row) => row.slug),
    ['acme-256gb', 'peer-128gb', 'last-phone']
  );
  assert.deepEqual(
    selection.catalogCandidates.map((row) => row.slug),
    ['gigabyte-gs25f14', 'acme-256gb', 'peer-128gb', 'last-phone']
  );
});
