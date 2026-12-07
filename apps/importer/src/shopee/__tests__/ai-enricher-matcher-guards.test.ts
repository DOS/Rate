import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import {
  AiSpecEnricher,
  cloneAiEnrichmentResponse,
  extractEnrichPayloadFields,
  extractJsonObjectString,
  extractSpecEnrichCompletion,
  extractSpecEnrichUsage,
  mergeProductSpecifications,
  resolveValidHttpBaseUrl,
  sanitizeSpecifications,
  type AiEnrichmentResponse,
} from '../ai-spec-enricher.js';
import {
  EntityMatcher,
  itemSlugFromExplicitItemKey,
  sanitizeHttpUrl,
  sanitizeHttpUrlList,
  sanitizeMatcherEntityId,
  toBoundedPositiveInt,
  toBoundedPositiveNumber,
} from '../entity-matcher.js';
import type { NormalizedProductCandidate } from '../product-normalizer.js';
import type { RateSupabaseClient } from '../types.js';

const CANONICAL_INDEX_RE = /^(?:0|[1-9]\d{0,9})$/;

function isWellFormed(value: string): boolean {
  return (value as string & { isWellFormed(): boolean }).isWellFormed();
}

function createHoleWatchSparseArray<T>(
  entries: ReadonlyArray<readonly [number, T]>,
  length: number
): { proxy: T[]; touchedHoles: string[] } {
  const populated = new Set<string>();
  const target: T[] = new Array<T>(length);
  for (const [idx, val] of entries) {
    target[idx] = val;
    populated.add(String(idx));
  }
  const touchedHoles: string[] = [];
  const recordIfHole = (prop: PropertyKey): void => {
    if (typeof prop === 'string' && CANONICAL_INDEX_RE.test(prop) && !populated.has(prop)) {
      touchedHoles.push(prop);
    }
  };
  const proxy = new Proxy(target, {
    get(obj, prop, receiver) {
      recordIfHole(prop);
      return Reflect.get(obj, prop, receiver);
    },
    has(obj, prop) {
      recordIfHole(prop);
      return Reflect.has(obj, prop);
    },
    getOwnPropertyDescriptor(obj, prop) {
      recordIfHole(prop);
      return Reflect.getOwnPropertyDescriptor(obj, prop);
    },
  });
  return { proxy, touchedHoles };
}

async function withPollutedPrototypes<T>(
  objectEntries: Record<string, PropertyDescriptor | unknown>,
  arrayEntries: Record<number, PropertyDescriptor | unknown>,
  fn: () => Promise<T> | T
): Promise<T> {
  const objectProto = Object.prototype as Record<string, unknown>;
  const arrayProto = Array.prototype as unknown as Record<number, unknown>;
  const savedObj = new Map<string, PropertyDescriptor | undefined>();
  const savedArr = new Map<number, PropertyDescriptor | undefined>();

  const toNullProtoDesc = (raw: unknown): PropertyDescriptor => {
    const desc = Object.create(null) as PropertyDescriptor;
    if (
      raw &&
      typeof raw === 'object' &&
      (Object.hasOwn(raw, 'value') || Object.hasOwn(raw, 'get') || Object.hasOwn(raw, 'set'))
    ) {
      const src = raw as PropertyDescriptor;
      if (Object.hasOwn(src, 'configurable')) desc.configurable = src.configurable;
      if (Object.hasOwn(src, 'enumerable')) desc.enumerable = src.enumerable;
      if (Object.hasOwn(src, 'writable')) desc.writable = src.writable;
      if (Object.hasOwn(src, 'value')) desc.value = src.value;
      if (Object.hasOwn(src, 'get')) desc.get = src.get;
      if (Object.hasOwn(src, 'set')) desc.set = src.set;
      return desc;
    }
    desc.value = raw;
    desc.configurable = true;
    desc.writable = true;
    desc.enumerable = false;
    return desc;
  };

  for (const [key, value] of Object.entries(objectEntries)) {
    savedObj.set(key, Object.getOwnPropertyDescriptor(objectProto, key));
    Object.defineProperty(objectProto, key, toNullProtoDesc(value));
  }
  for (const [idxStr, value] of Object.entries(arrayEntries)) {
    const idx = Number(idxStr);
    savedArr.set(idx, Object.getOwnPropertyDescriptor(arrayProto, idx));
    Object.defineProperty(arrayProto, idx, toNullProtoDesc(value));
  }

  try {
    return await fn();
  } finally {
    for (const [key, desc] of savedObj.entries()) {
      if (desc) {
        Object.defineProperty(objectProto, key, toNullProtoDesc(desc));
      } else {
        delete objectProto[key];
      }
    }
    for (const [idx, desc] of savedArr.entries()) {
      if (desc) {
        Object.defineProperty(arrayProto, idx, toNullProtoDesc(desc));
      } else {
        delete arrayProto[idx];
      }
    }
  }
}

function makeThrowingGetterObject(
  base: Record<string, unknown>,
  throwingKeys: readonly string[]
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const key of throwingKeys) {
    const desc = Object.create(null) as PropertyDescriptor;
    desc.enumerable = true;
    desc.configurable = true;
    desc.get = () => {
      throw new Error(`boom on ${key}`);
    };
    Object.defineProperty(out, key, desc);
  }
  return out;
}

function makeRevokedObjectProxy(): Record<string, unknown> {
  const { proxy, revoke } = Proxy.revocable<Record<string, unknown>>({ a: 1 }, {});
  revoke();
  return proxy;
}

function makeRevokedArrayProxy(): unknown[] {
  const { proxy, revoke } = Proxy.revocable<unknown[]>(['a'], {});
  revoke();
  return proxy;
}

function makeCandidate(
  overrides: Partial<NormalizedProductCandidate> = {}
): NormalizedProductCandidate {
  return {
    category_slug: 'smartphones',
    entity_type: 'product',
    brand: 'Apple',
    model: 'iPhone 16 Pro',
    variant_name: '256GB',
    model_key: 'apple:iphone-16-pro:256gb',
    item_key: 'apple:iphone-16-pro',
    variant_key: '256gb',
    name: 'Apple iPhone 16 Pro 256GB',
    slug: 'apple-iphone-16-pro-256gb',
    storage_gb: 256,
    ram_gb: 8,
    screen_size_inch: 6.3,
    battery_mah: 3582,
    has_5g: true,
    needs_review: false,
    condition: 'new',
    origin: 'official_vna',
    colors: ['Natural Titanium'],
    images: ['https://rate.vn/img/iphone-16-pro.png'],
    specifications: { category_slug: 'smartphones' },
    key_specs: { storage: '256GB' },
    is_benchmark_enriched: true,
    spec_source: 'benchmark_registry',
    ...overrides,
  };
}

class MockQueryBuilder {
  private op: 'select' | 'upsert' | 'update' = 'select';
  private filters: Array<[string, unknown]> = [];
  private payload: Record<string, unknown> | undefined;

  constructor(
    private readonly table: string,
    private readonly handler: (call: {
      table: string;
      op: 'select' | 'upsert' | 'update';
      filters: Array<[string, unknown]>;
      payload?: Record<string, unknown>;
    }) => { data: unknown; error: { message: string; code?: string } | null; count?: number }
  ) {}

  select() {
    return this;
  }

  upsert(payload: Record<string, unknown>) {
    this.op = 'upsert';
    this.payload = payload;
    return this;
  }

  update(payload: Record<string, unknown>) {
    this.op = 'update';
    this.payload = payload;
    return this;
  }

  eq(col: string, val: unknown) {
    this.filters.push([col, val]);
    return this;
  }

  limit() {
    return Promise.resolve(this.run());
  }

  maybeSingle() {
    return Promise.resolve(this.run());
  }

  then(
    resolve: (res: {
      data: unknown;
      error: { message: string; code?: string } | null;
      count?: number;
    }) => unknown,
    reject?: (err: unknown) => unknown
  ) {
    return Promise.resolve(this.run()).then(resolve, reject);
  }

  private run() {
    return this.handler({
      table: this.table,
      op: this.op,
      filters: this.filters,
      payload: this.payload,
    });
  }
}

class MockSupabaseClient {
  public readonly capturedPayloads: Array<{
    table: string;
    op: 'upsert' | 'update';
    payload: Record<string, unknown>;
  }> = [];

  constructor(
    private readonly queryHandler: (call: {
      table: string;
      op: 'select' | 'upsert' | 'update';
      filters: Array<[string, unknown]>;
      payload?: Record<string, unknown>;
    }) => { data: unknown; error: { message: string; code?: string } | null; count?: number },
    private readonly rpcHandler: (
      fn: string,
      args: Record<string, unknown>
    ) => { data: unknown; error: { message: string; code?: string } | null } = () => ({
      data: [],
      error: null,
    })
  ) {}

  from(table: string) {
    return new MockQueryBuilder(table, call => {
      if ((call.op === 'upsert' || call.op === 'update') && call.payload) {
        this.capturedPayloads.push({ table: call.table, op: call.op, payload: call.payload });
      }
      return this.queryHandler(call);
    });
  }

  rpc(fn: string, args: Record<string, unknown>) {
    return Promise.resolve(this.rpcHandler(fn, args));
  }
}

test('ai-spec-enricher isolates non-plain objects, throwing getters, revoked Proxies, and prototype pollution', async () => {
  class CustomClass {
    ram_gb = 16;
    hardware = { chipset: 'Spoofed' };
  }

  const revokedObj = makeRevokedObjectProxy();
  const revokedArr = makeRevokedArrayProxy();

  for (const bad of [
    null,
    undefined,
    'str',
    42,
    true,
    [],
    new Date(),
    new Map(),
    new Set(),
    /re/,
    new CustomClass(),
    revokedObj,
    revokedArr,
  ]) {
    assert.deepEqual(sanitizeSpecifications(bad), {});
    assert.deepEqual(extractSpecEnrichUsage(bad), { promptTokens: 0, completionTokens: 0 });
    assert.equal(extractSpecEnrichCompletion(bad), null);
    assert.equal(extractEnrichPayloadFields(bad), null);
    const cloned = cloneAiEnrichmentResponse(bad as unknown as AiEnrichmentResponse);
    assert.equal(cloned.ram_gb, null);
    assert.deepEqual(cloned.specifications, {});
    assert.deepEqual(cloned.key_specs, {});
  }

  await withPollutedPrototypes(
    {
      apiKey: 'leaked-proto-key',
      baseUrl: 'https://evil.example/v1',
      model: 'evil-model',
      provider: 'ollama',
      perItem: true,
      hardware: { chipset: 'LeakedProtoChip' },
      chip: 'LeakedProtoKeySpec',
    },
    {
      0: { message: { content: '{"ram_gb":16}' } },
      1: 'PollutedColor',
    },
    async () => {
      // Null-prototype config and polluted Object.prototype must not leak.
      const nullProtoCfg = Object.assign(Object.create(null), {
        provider: 'openai',
        apiKey: '',
        temperature: -0,
      });
      const enricher = new AiSpecEnricher(nullProtoCfg);
      const info = enricher.getProviderInfo();
      assert.equal(info.provider, 'openai');
      assert.equal(info.configured, false);
      assert.equal(info.baseUrl, 'https://api.openai.com/v1');

      // Throwing getters and revoked Proxies in config / params / specs must not throw.
      const throwingCfg = makeThrowingGetterObject({}, [
        'provider',
        'apiKey',
        'baseUrl',
        'model',
        'timeoutMs',
        'temperature',
      ]);
      const safeEnricher = new AiSpecEnricher(throwingCfg);
      assert.equal(safeEnricher.getProviderInfo().provider, 'openai');

      const revokedEnricher = new AiSpecEnricher(revokedObj as Record<string, unknown>);
      assert.equal(revokedEnricher.getProviderInfo().provider, 'openai');

      assert.equal(await safeEnricher.fetchSpecsFromAi(revokedObj as never), null);
      assert.equal(
        await safeEnricher.fetchSpecsFromAi(
          makeThrowingGetterObject({ brand: 'Apple', model: 'iPhone 16' }, [
            'rawTitle',
            'rawDescription',
            'categorySlug',
          ]) as never
        ),
        null
      );

      // Throwing getters on specs and unsafe keys must be skipped cleanly.
      const hostileSpecs = makeThrowingGetterObject(
        {
          hardware: makeThrowingGetterObject({ chipset: 'A18 Pro' }, ['cpu', 'gpu']),
          design: { colors: ['Black', 'White'] },
          extra_group: {
            ok_field: 'safe',
            constructor: 'pollute',
            prototype: 'pollute',
            toString: 'pollute',
            valueOf: 'pollute',
          },
        },
        ['display', 'battery']
      );
      const protoDesc = Object.create(null) as PropertyDescriptor;
      protoDesc.value = { injected: true };
      protoDesc.enumerable = true;
      protoDesc.configurable = true;
      Object.defineProperty(hostileSpecs, '__proto__', protoDesc);

      const cleaned = sanitizeSpecifications(hostileSpecs) as Record<string, unknown>;
      assert.equal((cleaned.hardware as Record<string, unknown>)?.chipset, 'A18 Pro');
      assert.deepEqual((cleaned.design as Record<string, unknown>)?.colors, ['Black', 'White']);
      assert.equal(Object.hasOwn(cleaned, 'constructor'), false);
      assert.equal(Object.hasOwn(cleaned, 'toString'), false);

      // Literal __proto__ shifts the prototype to a plain object; own extra groups still survive while inherited keys are ignored.
      const literalProtoPayload = {
        category_slug: 'air-conditioners',
        cooling: { capacity_btu: 9000, refrigerant: 'R32' },
        __proto__: { polluted: true, leaked_group: { x: 1 } },
      } as unknown;
      const fromLiteralProto = sanitizeSpecifications(literalProtoPayload) as Record<
        string,
        unknown
      >;
      assert.equal(fromLiteralProto.category_slug, 'air-conditioners');
      assert.deepEqual(fromLiteralProto.cooling, { capacity_btu: 9000, refrigerant: 'R32' });
      assert.equal(Object.hasOwn(fromLiteralProto, 'polluted'), false);
      assert.equal(Object.hasOwn(fromLiteralProto, 'leaked_group'), false);

      // Sparse choices array must not read Array.prototype[0].
      const sparseChoices: unknown[] = [];
      sparseChoices[1] = { message: { content: '{"ram_gb":8}' } };
      assert.equal(extractSpecEnrichCompletion({ choices: sparseChoices }), null);

      // enrichCandidate rejects non-plain objects / revoked Proxy and survives throwing getters.
      await assert.rejects(
        () => safeEnricher.enrichCandidate(revokedObj as unknown as NormalizedProductCandidate),
        /candidate must be a non-null object/
      );
      await assert.rejects(
        () => safeEnricher.enrichCandidate(new Date() as unknown as NormalizedProductCandidate),
        /candidate must be a non-null object/
      );

      const throwingCandidate = makeThrowingGetterObject(
        makeCandidate({ is_benchmark_enriched: true }) as unknown as Record<string, unknown>,
        ['description', 'metadata']
      );
      const enriched = await safeEnricher.enrichCandidate(
        throwingCandidate as unknown as NormalizedProductCandidate,
        undefined,
        revokedObj as unknown as { perItem?: boolean }
      );
      assert.equal(enriched.brand, 'Apple');
      assert.equal(enriched.spec_source, 'benchmark_registry');
    }
  );
});

test('dense own-index array iteration never probes sparse holes (deterministic Proxy hole-watch)', async () => {
  // 1. ai-spec-enricher: sanitizeSpecifications colors
  const colorsWatch = createHoleWatchSparseArray<string>(
    [
      [0, 'Black'],
      [5000, 'Silver'],
    ],
    10_000
  );
  const specOut = sanitizeSpecifications({ design: { colors: colorsWatch.proxy } });
  assert.deepEqual(specOut.design?.colors, ['Black', 'Silver']);
  assert.deepEqual(colorsWatch.touchedHoles, []);

  // 2. ai-spec-enricher: mergeProductSpecifications colorsOverride
  const overrideWatch = createHoleWatchSparseArray<string>(
    [
      [0, 'Gold'],
      [8000, 'Blue'],
    ],
    10_000
  );
  const merged = mergeProductSpecifications(
    { design: { materials: 'Titanium' } },
    {},
    overrideWatch.proxy
  );
  assert.deepEqual(merged.design?.colors, ['Gold', 'Blue']);
  assert.deepEqual(overrideWatch.touchedHoles, []);

  // 3. entity-matcher: sanitizeHttpUrlList
  const urlWatch = createHoleWatchSparseArray<string>(
    [
      [0, 'https://rate.vn/img/a.png'],
      [7500, 'https://rate.vn/img/b.png'],
    ],
    10_000
  );
  const cleanUrls = sanitizeHttpUrlList(urlWatch.proxy);
  assert.deepEqual(cleanUrls, ['https://rate.vn/img/a.png', 'https://rate.vn/img/b.png']);
  assert.deepEqual(urlWatch.touchedHoles, []);

  // 4. entity-matcher: RPC fuzzy results + candidate images/colors sparse arrays
  const rpcWatch = createHoleWatchSparseArray<Record<string, unknown>>(
    [
      [
        4096,
        {
          master_id: 'master-sparse-1',
          name: 'Apple iPhone 16 Pro 256GB',
          model_key: 'apple:iphone-16-pro:256gb',
          similarity: 0.91,
        },
      ],
    ],
    10_000
  );
  const supabase = new MockSupabaseClient(
    () => ({ data: null, error: null }),
    () => ({ data: rpcWatch.proxy, error: null })
  );
  const matcher = new EntityMatcher(supabase as unknown as RateSupabaseClient);
  const res = await matcher.resolveOrCreateMasterProduct(makeCandidate());
  assert.equal(res.masterId, 'master-sparse-1');
  assert.equal(res.isNew, false);
  assert.deepEqual(rpcWatch.touchedHoles, []);

  // 5. entity-matcher: listItemVariants sparse DB response
  const variantsWatch = createHoleWatchSparseArray<Record<string, unknown>>(
    [
      [
        2048,
        {
          id: 'master-var-256',
          variant_key: '256gb',
          variant_name: '256GB',
          sort_order: -0,
          status: 'published',
        },
      ],
    ],
    10_000
  );
  const itemSupabase = new MockSupabaseClient(call => {
    if (call.table === 'items') {
      return {
        data: { id: 'item-1', item_key: 'apple:iphone-16-pro', category_id: 'cat-1' },
        error: null,
      };
    }
    if (call.table === 'master_products') {
      return { data: variantsWatch.proxy, error: null };
    }
    return { data: null, error: null };
  });
  const itemMatcher = new EntityMatcher(itemSupabase as unknown as RateSupabaseClient, undefined, {
    itemModel: 'item',
  });
  const itemRes = await itemMatcher.resolveItemAndVariant(makeCandidate(), 'cat-1');
  assert.equal(itemRes.itemId, 'item-1');
  assert.equal(itemRes.masterId, 'master-var-256');
  assert.deepEqual(variantsWatch.touchedHoles, []);
});

test('UTF-16 lone surrogate sanitization, surrogate-pair-preserving slicing, and NaN/Infinity/-0 numeric guards', async () => {
  // Lone surrogates in ai-spec-enricher
  const loneHigh = 'Chip \uD800 Pro';
  const loneLow = 'Screen \uDC00 OLED';
  const astral = '\uD83D\uDE00'; // 2 UTF-16 code units

  const specs = sanitizeSpecifications({
    hardware: { chipset: loneHigh },
    display: { type: loneLow },
    design: { colors: [`${'c'.repeat(79)}${astral}`] },
    battery: { fast_charging_w: -0 },
    custom_extra: {
      negZero: -0,
      badNan: Number.NaN,
      badInf: Number.POSITIVE_INFINITY,
      badNegInf: Number.NEGATIVE_INFINITY,
    },
  }) as Record<string, unknown>;

  assert.equal(isWellFormed((specs.hardware as Record<string, string>).chipset!), true);
  assert.equal(isWellFormed((specs.display as Record<string, string>).type!), true);
  const color0 = (specs.design as { colors: string[] }).colors[0]!;
  assert.equal(color0.length <= 80, true);
  assert.equal(isWellFormed(color0), true);
  assert.equal(Object.is((specs.battery as { fast_charging_w: number }).fast_charging_w, 0), true);
  const customExtra = specs.custom_extra as Record<string, unknown>;
  assert.equal(Object.is(customExtra.negZero, 0), true);
  assert.equal(Object.hasOwn(customExtra, 'badNan'), false);
  assert.equal(Object.hasOwn(customExtra, 'badInf'), false);
  assert.equal(Object.hasOwn(customExtra, 'badNegInf'), false);

  // -0 and NaN/Infinity in extractSpecEnrichUsage
  const usage = extractSpecEnrichUsage({
    usage: { prompt_tokens: -0, completion_tokens: Number.POSITIVE_INFINITY },
  });
  assert.equal(Object.is(usage.promptTokens, 0), true);
  assert.equal(Object.is(usage.completionTokens, 0), true);

  // Lone surrogates in extractSpecEnrichCompletion and extractJsonObjectString
  const comp = extractSpecEnrichCompletion({
    choices: [{ message: { content: `prefix {"a":"\uD800"} suffix` } }],
  });
  assert.ok(comp);
  assert.equal(isWellFormed(comp.content), true);
  assert.equal(isWellFormed(extractJsonObjectString('{"a":"\uDC00"}')), true);

  // resolveValidHttpBaseUrl rejects lone surrogates
  assert.equal(
    resolveValidHttpBaseUrl('https://api.example.com/\uD800', 'https://api.openai.com/v1'),
    'https://api.openai.com/v1'
  );

  // entity-matcher: lone surrogates rejected in URLs & entity IDs, sanitized in slugs & candidate fields
  assert.equal(sanitizeHttpUrl('https://rate.vn/\uD800'), null);
  assert.equal(sanitizeMatcherEntityId('id-\uD800-1'), '');
  assert.equal(isWellFormed(itemSlugFromExplicitItemKey('brand-\uD800-name')), true);

  // entity-matcher: NaN/Infinity/-0 in bounded numbers
  for (const badNum of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0, 0]) {
    assert.equal(toBoundedPositiveInt(badNum, 2048), null);
    assert.equal(toBoundedPositiveNumber(badNum, 120), null);
  }

  // entity-matcher: seedMasterProduct normalizes -0 sort_order, drops NaN/Inf, preserves surrogate pairs when slicing
  const supabase = new MockSupabaseClient(call => {
    if (call.table === 'master_products' && call.op === 'upsert') {
      return { data: [{ id: 'seeded-guard-1' }], error: null };
    }
    return { data: null, error: null };
  });
  const matcher = new EntityMatcher(supabase as unknown as RateSupabaseClient);
  const result = await matcher.resolveOrCreateMasterProduct(
    makeCandidate({
      brand: `${'B'.repeat(99)}${astral}`,
      name: `Phone \uD800 ${'N'.repeat(290)}${astral}`,
      sort_order: -0,
      ram_gb: Number.NaN,
      storage_gb: Number.POSITIVE_INFINITY,
      screen_size_inch: Number.NEGATIVE_INFINITY,
      battery_mah: -0,
    })
  );
  assert.equal(result.masterId, 'seeded-guard-1');
  const upsert = supabase.capturedPayloads.find(p => p.op === 'upsert');
  assert.ok(upsert);
  const payload = upsert.payload;
  assert.equal(isWellFormed(payload.brand as string), true);
  assert.equal((payload.brand as string).length <= 100, true);
  assert.equal(isWellFormed(payload.name as string), true);
  assert.equal((payload.name as string).length <= 300, true);
  assert.equal(Object.is(payload.sort_order, 0), true);
  assert.equal(payload.ram_gb, null);
  assert.equal(payload.storage_gb, null);
  assert.equal(payload.screen_size_inch, null);
  assert.equal(payload.battery_mah, null);

  // entity-matcher: revoked Proxy candidate and options are rejected cleanly
  await assert.rejects(
    () =>
      matcher.resolveOrCreateMasterProduct(
        makeRevokedObjectProxy() as unknown as NormalizedProductCandidate
      ),
    /candidate must be a non-null object/
  );
});

test('source files contain zero Math.min/Math.max spread calls', () => {
  const enricherSrc = fs.readFileSync(new URL('../ai-spec-enricher.ts', import.meta.url), 'utf8');
  const matcherSrc = fs.readFileSync(new URL('../entity-matcher.ts', import.meta.url), 'utf8');
  assert.equal(/Math\.(?:min|max)\s*\(\s*\.\.\./.test(enricherSrc), false);
  assert.equal(/Math\.(?:min|max)\s*\(\s*\.\.\./.test(matcherSrc), false);
});
