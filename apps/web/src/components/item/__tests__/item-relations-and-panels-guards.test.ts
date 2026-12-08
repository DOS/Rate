import assert from 'node:assert/strict';
import Module from 'node:module';
import { afterEach, describe, test } from 'node:test';

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function stubCssExtension(): void {
  const extMap = (
    Module as unknown as {
      _extensions?: Record<string, (mod: { exports: unknown }) => void>;
    }
  )._extensions;
  if (extMap && !extMap['.css']) {
    extMap['.css'] = (mod) => {
      mod.exports = {};
    };
  }
}

function makeRevokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function makeValidForwardEntry(overrides: Record<string, unknown> = {}) {
  return {
    id: 'rel-1',
    relation_type: 'developed_by',
    forward_label_vi: 'Chu dau tu',
    forward_label_en: 'Developer',
    is_clickable_field: true,
    role_label: 'Lead',
    phase_or_scope: 'Phase 1',
    item: {
      id: 'item-1',
      slug: 'vinhomes-jsc',
      name: 'Vinhomes',
      category_slug: 'real-estate-developers',
      rating_score: 4.5,
      user_rating_weighted: 4.2,
      expert_rating: 4.4,
      authentic_review_count: 12,
    },
    ...overrides,
  };
}

describe('RelatedItemsFields guards (#3361)', () => {
  test('sanitizeRelationText strips lone surrogates before control chars and preserves emoji pairs', async () => {
    const { sanitizeRelationText } = await import('../RelatedItemsFields');

    // Lone surrogates separated by NUL must NOT coalesce into a valid surrogate pair.
    const coalescingTrap = 'Alpha\uD800\u0000\uDC00Beta';
    const cleaned = sanitizeRelationText(coalescingTrap);
    assert.equal(cleaned, 'AlphaBeta');
    assert.equal(HAS_LONE_SURROGATE_RE.test(cleaned), false);

    // Valid surrogate pair (emoji) is preserved.
    assert.equal(sanitizeRelationText('Star \uD83D\uDE00 OK'), 'Star 😀 OK');

    // Surrogate-safe slicing never leaves a dangling high surrogate.
    const emoji = '\uD83D\uDE80';
    const sliced = sanitizeRelationText(`abc${emoji}`, 4);
    assert.equal(sliced, 'abc');
    assert.equal(HAS_LONE_SURROGATE_RE.test(sliced), false);

    // Non-strings return empty string.
    assert.equal(sanitizeRelationText(null), '');
    assert.equal(sanitizeRelationText(123), '');
    assert.equal(sanitizeRelationText(makeRevokedProxy()), '');
  });

  test('sanitizeRelationSlug rejects traversal, delimiters, control chars, lone surrogates, and prototype keys', async () => {
    const { sanitizeRelationSlug } = await import('../RelatedItemsFields');

    assert.equal(sanitizeRelationSlug('vinhomes-jsc'), 'vinhomes-jsc');
    assert.equal(sanitizeRelationSlug('  vinhomes-jsc  '), 'vinhomes-jsc');

    const badSlugs: unknown[] = [
      '',
      '   ',
      '.',
      '..',
      '../etc/passwd',
      'foo/bar',
      'foo\\bar',
      'foo?bar=1',
      'foo#hash',
      'foo\u0000bar',
      'foo\uD800bar',
      'foo\uD800\u0000\uDC00bar',
      '__proto__',
      'constructor',
      'prototype',
      'a'.repeat(201),
      null,
      undefined,
      42,
      makeRevokedProxy(),
    ];
    for (let i = 0; i < badSlugs.length; i += 1) {
      assert.equal(
        sanitizeRelationSlug(badSlugs[i]),
        null,
        `expected reject at index ${i}`
      );
    }
  });

  test('sanitizeForwardRelations handles hostile inputs, sparse arrays, bounds, getters, and ratings', async () => {
    const { sanitizeForwardRelations, buildRelatedItemHref } =
      await import('../RelatedItemsFields');

    // Non-arrays and revoked Proxies return empty.
    assert.deepEqual(sanitizeForwardRelations(null), []);
    assert.deepEqual(sanitizeForwardRelations({}), []);
    assert.deepEqual(sanitizeForwardRelations(makeRevokedProxy()), []);

    // Sparse array only visits own indices.
    const sparse = new Array(5000);
    sparse[42] = makeValidForwardEntry();
    const sparseResult = sanitizeForwardRelations(sparse);
    assert.equal(sparseResult.length, 1);
    assert.equal(sparseResult[0]?.item.slug, 'vinhomes-jsc');

    // Bounded to max 100 entries.
    const many = Array.from({ length: 120 }, (_, i) =>
      makeValidForwardEntry({
        id: `rel-${i}`,
        item: {
          slug: `dev-${i}`,
          name: `Dev ${i}`,
          category_slug: 'real-estate-developers',
          rating_score: 4,
          expert_rating: 4,
          authentic_review_count: 5,
        },
      })
    );
    assert.equal(sanitizeForwardRelations(many).length, 100);

    // Throwing element getter and throwing nested getters are skipped without throwing.
    const hostileArr: unknown[] = [];
    Object.defineProperty(hostileArr, 0, {
      enumerable: true,
      get() {
        throw new Error('boom element');
      },
    });
    const throwingItem: Record<string, unknown> = { slug: 'ok-slug' };
    Object.defineProperty(throwingItem, 'name', {
      enumerable: true,
      get() {
        throw new Error('boom name');
      },
    });
    hostileArr[1] = makeValidForwardEntry({ item: throwingItem });
    hostileArr[2] = makeRevokedProxy();
    hostileArr[3] = makeValidForwardEntry({
      relation_type: '__proto__',
    });
    hostileArr[4] = makeValidForwardEntry({
      is_clickable_field: false,
    });
    hostileArr[5] = makeValidForwardEntry({
      item: {
        slug: '../evil',
        name: 'Evil',
        category_slug: 'banks',
      },
    });
    hostileArr[6] = makeValidForwardEntry({
      id: 'rel-nan',
      item: {
        slug: 'safe-bank',
        name: 'Bank \uD800\u0000\uDC00 Safe',
        category_slug: 'not-a-canonical-cat',
        rating_score: -0,
        user_rating_weighted: Number.NaN,
        expert_rating: Number.POSITIVE_INFINITY,
        authentic_review_count: -5,
      },
    });

    const sanitized = sanitizeForwardRelations(hostileArr);
    assert.equal(sanitized.length, 1);
    const entry = sanitized[0]!;
    assert.equal(entry.item.name, 'Bank  Safe');
    assert.equal(entry.item.category_slug, null);
    assert.equal(Object.is(entry.item.userStars, 0), true);
    assert.equal(entry.item.expertScore10, null);
    assert.equal(entry.item.authentic_review_count, undefined);

    // Invalid category_slug falls back cleanly in buildRelatedItemHref.
    assert.equal(
      buildRelatedItemHref(entry, 'real-estate-projects'),
      '/real-estate-developers/safe-bank'
    );
    assert.equal(
      buildRelatedItemHref(
        {
          relation_type: 'provided_by',
          item: { ...entry.item, category_slug: null },
        },
        'internet-telecom'
      ),
      '/telecom-providers/safe-bank'
    );
    assert.equal(
      buildRelatedItemHref(
        {
          relation_type: 'provided_by',
          item: { ...entry.item, category_slug: null },
        },
        makeRevokedProxy()
      ),
      '/hosting-providers/safe-bank'
    );
  });
});

describe('ItemVariantPanels guards (#3361)', () => {
  test('isSafeVariantPanelKey blocks prototype keys, lone surrogates, and control chars', async () => {
    const { isSafeVariantPanelKey } =
      await import('../../product/item/ItemVariantPanels');

    assert.equal(isSafeVariantPanelKey('256gb'), true);
    assert.equal(isSafeVariantPanelKey('default'), true);

    for (const bad of [
      '',
      '__proto__',
      'constructor',
      'prototype',
      'a\u0000b',
      'a\uD800b',
      'a\uD800\u0000\uDC00b',
      'x'.repeat(129),
      null,
      undefined,
      123,
    ]) {
      assert.equal(isSafeVariantPanelKey(bad), false);
    }
  });

  test('extractSafeVariantPanels and resolveVariantPanel guard sparse arrays, proxies, getters, and prototype keys', async () => {
    const { extractSafeVariantPanels, resolveVariantPanel } =
      await import('../../product/item/ItemVariantPanels');

    assert.deepEqual(extractSafeVariantPanels(null), []);
    assert.deepEqual(extractSafeVariantPanels(makeRevokedProxy()), []);

    const protoEntry = Object.create({ key: 'inherited', node: 'bad' });
    const throwingEntry: Record<string, unknown> = { node: 'x' };
    Object.defineProperty(throwingEntry, 'key', {
      enumerable: true,
      get() {
        throw new Error('boom key');
      },
    });

    const sparse = new Array(2000);
    sparse[0] = protoEntry;
    sparse[1] = throwingEntry;
    sparse[2] = makeRevokedProxy();
    sparse[3] = { key: '__proto__', node: 'evil' };
    sparse[4] = { key: 'constructor', node: 'evil' };
    sparse[10] = { key: '128gb', node: 'node-128' };
    sparse[11] = { key: '256gb', node: 'node-256' };
    sparse[12] = { key: '128gb', node: 'dup-128' };

    const safe = extractSafeVariantPanels(sparse);
    assert.equal(safe.length, 2);
    assert.equal(safe[0]?.key, '128gb');
    assert.equal(safe[0]?.node, 'node-128');
    assert.equal(safe[1]?.key, '256gb');

    assert.equal(resolveVariantPanel(safe, '256gb', '128gb')?.node, 'node-256');
    assert.equal(
      resolveVariantPanel(safe, '__proto__', '128gb')?.node,
      'node-128'
    );
    assert.equal(resolveVariantPanel(safe, 'missing', 'constructor'), null);
  });
});

describe('ItemLazySizePanel guards (#3361)', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('sanitizeSizePanelSlug and sanitizeSizePanelCategorySlug block traversal and protocol injection', async () => {
    stubCssExtension();
    const { sanitizeSizePanelSlug, sanitizeSizePanelCategorySlug } =
      await import('../../product/item/ItemLazySizePanel');

    assert.equal(sanitizeSizePanelSlug('iphone-16-256gb'), 'iphone-16-256gb');
    for (const bad of [
      '',
      ' ',
      '.',
      '..',
      '../secret',
      'a/b',
      'a\\b',
      'a?x=1',
      'a#frag',
      'https://evil.example',
      'javascript:alert(1)',
      'slug\u0000x',
      'slug\uD800\u0000\uDC00x',
      '__proto__',
      'constructor',
      'prototype',
      makeRevokedProxy(),
    ]) {
      assert.equal(sanitizeSizePanelSlug(bad), null);
    }

    assert.equal(sanitizeSizePanelCategorySlug('/smartphones'), 'smartphones');
    assert.equal(sanitizeSizePanelCategorySlug('///banks'), 'banks');
    assert.equal(sanitizeSizePanelCategorySlug('/../etc'), '');
    assert.equal(sanitizeSizePanelCategorySlug('https://evil.example'), '');
    assert.equal(
      sanitizeSizePanelCategorySlug('/smart\uD800\u0000\uDC00phones'),
      'smartphones'
    );
    assert.equal(sanitizeSizePanelCategorySlug(makeRevokedProxy()), '');
  });

  test('extractSafeSizeSlugs and resolveSizePanelName guard proxies, getters, prototype keys, and surrogates', async () => {
    stubCssExtension();
    const { extractSafeSizeSlugs, resolveSizePanelName } =
      await import('../../product/item/ItemLazySizePanel');

    assert.deepEqual(extractSafeSizeSlugs(null).keys, []);
    assert.deepEqual(extractSafeSizeSlugs(makeRevokedProxy()).keys, []);

    const hostileSlugs: Record<string, unknown> = {
      '128gb': 'iphone-16-128gb',
      '256gb': '../traversal',
      'bad\uD800key': 'iphone-16-512gb',
    };
    Object.defineProperty(hostileSlugs, 'constructor', {
      enumerable: true,
      value: 'iphone-16-proto',
    });
    Object.defineProperty(hostileSlugs, '512gb', {
      enumerable: true,
      get() {
        throw new Error('boom getter');
      },
    });
    const { keys, map } = extractSafeSizeSlugs(hostileSlugs);
    assert.deepEqual(keys, ['128gb']);
    assert.equal(map.get('128gb'), 'iphone-16-128gb');
    assert.equal(map.get('constructor'), undefined);

    // resolveSizePanelName strips lone surrogates before control chars and guards hostile objects.
    assert.equal(
      resolveSizePanelName(
        {
          id: '1',
          slug: 'test',
          name: 'Fallback',
          display_name: 'Phone \uD800\u0000\uDC00 \uD83D\uDE00',
          brand: 'Brand',
          model_key: 'b:m',
          image: null,
        },
        'en'
      ),
      'Phone  😀'
    );
    assert.equal(
      resolveSizePanelName(
        makeRevokedProxy() as never,
        makeRevokedProxy() as never
      ),
      ''
    );
  });

  test('parseSizePanelPayload validates structure and loadSize blocks unsafe slugs before fetch', async () => {
    stubCssExtension();
    const { parseSizePanelPayload, loadSize } =
      await import('../../product/item/ItemLazySizePanel');

    const validData = {
      product: {
        id: 'id-1',
        slug: 'iphone-16-256gb',
        name: 'iPhone 16 256GB',
        brand: 'Apple',
        model_key: 'apple:iphone-16:256gb',
        image: null,
      },
      stats: { minPrice: 20_000_000, maxPrice: 22_000_000, sellerCount: 3 },
      offers: [],
      priceHistory: {
        currentMinPrice: 20_000_000,
        lowestEverPrice: null,
        byOffer: {},
      },
      radarSignal: null,
    };

    assert.equal(
      parseSizePanelPayload({ ok: true, data: validData }),
      validData
    );
    assert.equal(parseSizePanelPayload(null), null);
    assert.equal(parseSizePanelPayload(makeRevokedProxy()), null);
    assert.equal(parseSizePanelPayload({ ok: false, data: validData }), null);
    assert.equal(
      parseSizePanelPayload({
        ok: true,
        data: {
          ...validData,
          stats: { minPrice: Number.NaN, maxPrice: 1, sellerCount: 1 },
        },
      }),
      null
    );
    assert.equal(
      parseSizePanelPayload({
        ok: true,
        data: {
          ...validData,
          product: { ...validData.product, slug: '../evil' },
        },
      }),
      null
    );
    assert.equal(
      parseSizePanelPayload({
        ok: true,
        data: { ...validData, offers: new Array(501).fill({}) },
      }),
      null
    );

    // Unsafe slugs must reject immediately without invoking fetch.
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return {
        ok: true,
        json: async () => ({ ok: true, data: validData }),
      } as Response;
    }) as typeof fetch;

    await assert.rejects(loadSize('../etc/passwd', 'vi'), /invalid slug/);
    await assert.rejects(
      loadSize('https://evil.example', 'en'),
      /invalid slug/
    );
    await assert.rejects(
      loadSize('bad\uD800\u0000\uDC00slug', 'vi'),
      /invalid slug/
    );
    assert.equal(fetchCalls, 0);

    // Invalid JSON payload rejects cleanly.
    globalThis.fetch = (async () =>
      ({
        ok: true,
        json: async () => ({ ok: true, data: { product: null } }),
      }) as unknown as Response) as typeof fetch;
    await assert.rejects(loadSize('valid-slug-check', 'vi'), /no data/);
  });
});
