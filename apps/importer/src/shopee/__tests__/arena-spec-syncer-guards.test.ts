import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import {
  ArenaSpecSyncer,
  MAX_ARENA_CATALOG_ITEMS,
  MAX_ARENA_HTML_LENGTH,
  UPSTREAM_2026_ARENA_REFERENCE_URLS,
  biometricsFromSensors,
  countPopulatedFieldGroups,
  extractGsmArenaDataSpecs,
  extractPhoneArenaTableSpecs,
  hasMissingExpectedSpecGroups,
  parseArenaMemoryVariants,
  parseGsmArenaBrandCatalogHtml,
  parseGsmArenaHtmlToSpecs,
  parsePhoneArenaCatalogHtml,
  splitCameraModulesToPhoneArenaFormat,
  syncArenaSpecsToItem,
  type ArenaSyncedDeviceSpec,
} from '../arena-spec-syncer.js';
import type { RateSupabaseClient } from '../types.js';

async function withPollutedPrototypes<T>(
  objectEntries: Record<string, PropertyDescriptor | unknown>,
  arrayEntries: Record<string | number, PropertyDescriptor | unknown>,
  fn: () => Promise<T> | T
): Promise<T> {
  const prevObj = new Map<PropertyKey, PropertyDescriptor | undefined>();
  const prevArr = new Map<PropertyKey, PropertyDescriptor | undefined>();

  for (const key of Reflect.ownKeys(objectEntries)) {
    if (key === 'then') {
      throw new Error('Never define Object.prototype.then across async/node:test execution');
    }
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
    for (const key of Reflect.ownKeys(arrayEntries)) {
      Object.defineProperty(
        Array.prototype,
        key,
        toSafeDescriptor((arrayEntries as Record<PropertyKey, unknown>)[key])
      );
    }
    for (const key of Reflect.ownKeys(objectEntries)) {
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
      throw new Error(`getter ${key} exploded`);
    },
  });
  return target;
}

function nullProto<T extends object>(obj: T): T {
  return Object.assign(Object.create(null) as object, obj) as T;
}

const FULL_SPECS = Object.fromEntries(
  [
    'display',
    'hardware',
    'camera',
    'battery',
    'design',
    'cellular',
    'connectivity',
    'multimedia',
    'availability',
    'regulatory',
  ].map(group => [group, { value: 'x' }])
);

interface QueryOperation {
  op: 'select' | 'update';
  table: string;
  columns?: string;
  filters: Array<[string, string, unknown]>;
  orderCol?: string;
  rangeArgs?: [number, number];
  payload?: unknown;
  single?: boolean;
}

class MockClassFilterBuilder {
  private readonly filters: Array<[string, string, unknown]>;
  private orderCol?: string;

  constructor(
    private readonly op: 'select' | 'update',
    private readonly table: string,
    private readonly handler: (op: QueryOperation) => { data?: unknown; error?: unknown },
    private readonly columns?: string,
    filters: Array<[string, string, unknown]> = [],
    private readonly payload?: unknown
  ) {
    this.filters = [...filters];
  }

  private next(opName: string, col: string, val: unknown): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      this.op,
      this.table,
      this.handler,
      this.columns,
      [...this.filters, [opName, col, val]],
      this.payload
    );
  }

  eq(col: string, val: unknown): MockClassFilterBuilder {
    return this.next('eq', col, val);
  }

  neq(col: string, val: unknown): MockClassFilterBuilder {
    return this.next('neq', col, val);
  }

  is(col: string, val: unknown): MockClassFilterBuilder {
    return this.next('is', col, val);
  }

  select(columns: string): MockClassFilterBuilder {
    return new MockClassFilterBuilder(
      this.op,
      this.table,
      this.handler,
      columns,
      this.filters,
      this.payload
    );
  }

  order(col: string): MockClassFilterBuilder {
    const next = new MockClassFilterBuilder(
      this.op,
      this.table,
      this.handler,
      this.columns,
      this.filters,
      this.payload
    );
    next.orderCol = col;
    return next;
  }

  range(from: number, to: number): Promise<{ data?: unknown; error?: unknown }> {
    return Promise.resolve(
      this.handler({
        op: this.op,
        table: this.table,
        columns: this.columns,
        filters: this.filters,
        orderCol: this.orderCol,
        rangeArgs: [from, to],
        payload: this.payload,
      })
    );
  }

  maybeSingle(): Promise<{ data?: unknown; error?: unknown }> {
    return Promise.resolve(
      this.handler({
        op: this.op,
        table: this.table,
        columns: this.columns,
        filters: this.filters,
        orderCol: this.orderCol,
        payload: this.payload,
        single: true,
      })
    );
  }

  then<TResult1 = { data?: unknown; error?: unknown }, TResult2 = never>(
    onFulfilled?:
      ((value: { data?: unknown; error?: unknown }) => TResult1 | PromiseLike<TResult1>) | null,
    onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve(
      this.handler({
        op: this.op,
        table: this.table,
        columns: this.columns,
        filters: this.filters,
        orderCol: this.orderCol,
        payload: this.payload,
      })
    ).then(onFulfilled, onRejected);
  }
}

class MockClassQueryBuilder {
  constructor(
    private readonly table: string,
    private readonly handler: (op: QueryOperation) => { data?: unknown; error?: unknown }
  ) {}

  select(columns: string): MockClassFilterBuilder {
    return new MockClassFilterBuilder('select', this.table, this.handler, columns);
  }

  update(payload: unknown): MockClassFilterBuilder {
    return new MockClassFilterBuilder('update', this.table, this.handler, undefined, [], payload);
  }
}

class MockClassSupabaseClient {
  public readonly ops: QueryOperation[] = [];

  constructor(
    private readonly handler: (op: QueryOperation) => { data?: unknown; error?: unknown }
  ) {}

  from(table: string): MockClassQueryBuilder {
    return new MockClassQueryBuilder(table, op => {
      this.ops.push(op);
      return this.handler(op);
    });
  }
}

class MockClassResponse {
  private readonly _status: number;
  private readonly _bodyText: string;
  private readonly _headers: Headers;

  constructor(status: number, bodyText: string) {
    this._status = status;
    this._bodyText = bodyText;
    this._headers = new Headers({ 'content-type': 'application/json' });
  }

  get status(): number {
    return this._status;
  }

  get ok(): boolean {
    return this._status >= 200 && this._status < 300;
  }

  get statusText(): string {
    return this.ok ? 'OK' : 'Error';
  }

  get headers(): Headers {
    return this._headers;
  }

  async text(): Promise<string> {
    return this._bodyText;
  }

  async json(): Promise<unknown> {
    return JSON.parse(this._bodyText);
  }

  clone(): MockClassResponse {
    return new MockClassResponse(this._status, this._bodyText);
  }
}

test('exported constants and @repo/crawlers/shopee/arena-spec-syncer dist exports stay intact', async () => {
  assert.equal(MAX_ARENA_HTML_LENGTH, 2_000_000);
  assert.equal(MAX_ARENA_CATALOG_ITEMS, 500);
  assert.ok(Array.isArray(UPSTREAM_2026_ARENA_REFERENCE_URLS));
  assert.ok(UPSTREAM_2026_ARENA_REFERENCE_URLS.length > 0);
  assert.equal(new ArenaSpecSyncer() instanceof ArenaSpecSyncer, true);

  const resolved = import.meta.resolve('@repo/crawlers/shopee/arena-spec-syncer');
  assert.ok(resolved.endsWith('/dist/shopee/arena-spec-syncer.js'));

  const require = createRequire(import.meta.url);
  const pkgDir = require.resolve('@repo/crawlers/package.json').replace(/package\.json$/, '');
  const distJsPath = `${pkgDir}dist/shopee/arena-spec-syncer.js`;
  const distDtsPath = `${pkgDir}dist/shopee/arena-spec-syncer.d.ts`;

  if (fs.existsSync(distJsPath)) {
    assert.ok(
      fs.existsSync(distDtsPath),
      'Missing type declarations: dist/shopee/arena-spec-syncer.d.ts'
    );
    const distMod = await import('@repo/crawlers/shopee/arena-spec-syncer');
    assert.equal(distMod.MAX_ARENA_HTML_LENGTH, MAX_ARENA_HTML_LENGTH);
    assert.equal(distMod.MAX_ARENA_CATALOG_ITEMS, MAX_ARENA_CATALOG_ITEMS);
    assert.equal(
      distMod.UPSTREAM_2026_ARENA_REFERENCE_URLS.length,
      UPSTREAM_2026_ARENA_REFERENCE_URLS.length
    );
    for (const fnName of [
      'ArenaSpecSyncer',
      'parseArenaMemoryVariants',
      'biometricsFromSensors',
      'extractGsmArenaDataSpecs',
      'splitCameraModulesToPhoneArenaFormat',
      'parseGsmArenaHtmlToSpecs',
      'extractPhoneArenaTableSpecs',
      'parseGsmArenaBrandCatalogHtml',
      'parsePhoneArenaCatalogHtml',
      'countPopulatedFieldGroups',
      'hasMissingExpectedSpecGroups',
      'syncArenaSpecsToItem',
    ] as const) {
      assert.equal(typeof distMod[fnName], 'function', `dist export missing ${fnName}`);
    }
  }
});

test('parseArenaMemoryVariants, biometricsFromSensors, and splitCameraModulesToPhoneArenaFormat guard non-strings and prototype pollution', async () => {
  const throwingToString = {
    toString() {
      throw new Error('toString boom');
    },
  } as unknown as string;

  assert.deepEqual(parseArenaMemoryVariants(null as unknown as string), []);
  assert.deepEqual(parseArenaMemoryVariants(throwingToString), []);
  assert.equal(biometricsFromSensors(123 as unknown as string), undefined);
  assert.equal(biometricsFromSensors(throwingToString), undefined);
  assert.deepEqual(splitCameraModulesToPhoneArenaFormat(throwingToString), {});

  await withPollutedPrototypes(
    {
      second_camera: '99 MP polluted',
    },
    {
      0: 'Polluted First Camera',
      1: 'Polluted Second Camera',
      2: 'Polluted Third Camera',
      3: 'Polluted Fourth Camera',
    },
    () => {
      assert.deepEqual(parseArenaMemoryVariants('256GB 12GB RAM, 512GB 16GB RAM'), [
        { storageGb: 256, ramGb: 12 },
        { storageGb: 512, ramGb: 16 },
      ]);
      assert.equal(
        biometricsFromSensors('Accelerometer, Fingerprint (under display, ultrasonic)'),
        'Fingerprint (under display, ultrasonic)'
      );
      assert.deepEqual(splitCameraModulesToPhoneArenaFormat('50 MP, f/1.8 (wide)'), {
        main_camera: '50 MP, f/1.8 (wide)',
        second_camera: undefined,
        third_camera: undefined,
        fourth_camera: undefined,
      });
    }
  );
});

test('extractGsmArenaDataSpecs and extractPhoneArenaTableSpecs reject unsafe keys and survive Object.prototype setter pollution', async () => {
  await withPollutedPrototypes(
    {
      modelname: {
        configurable: true,
        set() {
          throw new Error('Object.prototype.modelname setter boom');
        },
        get() {
          return 'Polluted Model';
        },
      },
      'device name': {
        configurable: true,
        set() {
          throw new Error('Object.prototype["device name"] setter boom');
        },
        get() {
          return 'Polluted Device';
        },
      },
      toJSON: () => ({ hijacked: true }),
    },
    {},
    () => {
      const gsm = extractGsmArenaDataSpecs(
        `<td data-spec="__proto__">bad</td>
         <td data-spec="constructor">bad</td>
         <td data-spec="prototype">bad</td>
         <td data-spec="toString">Proto Value</td>
         <td data-spec="toJSON">bad</td>
         <td data-spec="modelname">Xiaomi 18 Pro Max</td>`
      );
      assert.equal(Object.hasOwn(gsm, '__proto__'), false);
      assert.equal(Object.hasOwn(gsm, 'constructor'), false);
      assert.equal(Object.hasOwn(gsm, 'prototype'), false);
      assert.equal(Object.hasOwn(gsm, 'toString'), true);
      assert.equal(gsm.toString, 'Proto Value');
      assert.equal(Object.hasOwn(gsm, 'toJSON'), false);
      assert.equal(gsm.modelname, 'Xiaomi 18 Pro Max');

      const pa = extractPhoneArenaTableSpecs(
        `<table>
           <tr><th>__proto__</th><td>bad</td></tr>
           <tr><th>constructor</th><td>bad</td></tr>
           <tr><th>prototype</th><td>bad</td></tr>
           <tr><th>toString:</th><td>Proto Value</td></tr>
           <tr><th>toJSON</th><td>bad</td></tr>
           <tr><th>Device Name:</th><td>Xiaomi 18 Pro Max</td></tr>
         </table>`
      );
      assert.equal(Object.hasOwn(pa, '__proto__'), false);
      assert.equal(Object.hasOwn(pa, 'constructor'), false);
      assert.equal(Object.hasOwn(pa, 'prototype'), false);
      assert.equal(Object.hasOwn(pa, 'tostring'), true);
      assert.equal(pa.tostring, 'Proto Value');
      assert.equal(Object.hasOwn(pa, 'toJSON'), false);
      assert.equal(pa['device name'], 'Xiaomi 18 Pro Max');
    }
  );
});

test('parseGsmArenaHtmlToSpecs guards meta, prototype pollution across spec/Zod keys, and catalog parsers resist Array.prototype pollution', async () => {
  await withPollutedPrototypes(
    {
      modelname: 'Polluted Model',
      displaysize: '9.9 inches',
      internalmemory: '999GB 99GB RAM',
      chipset: 'PollutedChip',
      category_slug: 'tvs',
      ram: '999GB',
      size_inch: 99,
      ram_polluted: '999GB',
      phonearenaHtml: '<table><tr><th>Device Name</th><td>Polluted PA</td></tr></table>',
      gsmarenaUrl: 'https://www.gsmarena.com/polluted-1.php',
      phonearenaUrl: 'https://www.phonearena.com/phones/Polluted',
    },
    {
      0: 'Polluted First Camera',
      1: 'Polluted Second Camera',
    },
    () => {
      // Non-plain meta and throwing getters on meta fall back safely without throwing or reading Object.prototype.
      const throwingMeta = withThrowingGetter(
        withThrowingGetter({} as Record<string, unknown>, 'phonearenaHtml'),
        'gsmarenaUrl'
      );
      const parsedThrowingMeta = parseGsmArenaHtmlToSpecs(
        '<h1 data-spec="modelname">Clean Phone</h1>',
        throwingMeta as never
      );
      assert.equal(parsedThrowingMeta.modelName, 'Clean Phone');
      assert.equal(parsedThrowingMeta.gsmarenaUrl, undefined);
      assert.equal(parsedThrowingMeta.phonearenaUrl, undefined);
      assert.equal(parsedThrowingMeta.source, 'gsmarena');
      assert.equal(parsedThrowingMeta.ramGb, null);
      assert.equal(parsedThrowingMeta.screenSizeInch, null);
      assert.equal(
        Object.hasOwn(
          parsedThrowingMeta.specifications as Record<string, unknown>,
          'category_slug'
        ),
        false
      );
      assert.equal(
        Object.hasOwn(parsedThrowingMeta.specifications as Record<string, unknown>, 'ram_polluted'),
        false
      );
      assert.equal(
        Object.hasOwn(parsedThrowingMeta.keySpecs as Record<string, unknown>, 'ram'),
        false
      );

      // Inherited non-plain meta is ignored.
      const inheritedMeta = Object.create({
        gsmarenaUrl: 'https://www.gsmarena.com/inherited-1.php',
        phonearenaHtml: '<table><tr><th>Processor</th><td>InheritedCPU</td></tr></table>',
      });
      const parsedInheritedMeta = parseGsmArenaHtmlToSpecs(
        '<h1 data-spec="modelname">Own Phone</h1>',
        inheritedMeta
      );
      assert.equal(parsedInheritedMeta.gsmarenaUrl, undefined);
      assert.equal(parsedInheritedMeta.specifications.hardware?.cpu, undefined);

      // Null-prototype meta works normally.
      const nullMeta = nullProto({
        gsmarenaUrl: 'https://www.gsmarena.com/own-1.php',
      });
      const parsedNullMeta = parseGsmArenaHtmlToSpecs(
        '<h1 data-spec="modelname">Own Phone</h1>',
        nullMeta
      );
      assert.equal(parsedNullMeta.gsmarenaUrl, 'https://www.gsmarena.com/own-1.php');

      // Catalog HTML parsers resist Array.prototype[0] setter/getter pollution.
      const gsmCatalog = parseGsmArenaBrandCatalogHtml(
        '<ul><li><a href="xiaomi_18_pro-14288.php"><span>18 Pro</span></a></li></ul>',
        'Xiaomi'
      );
      assert.equal(gsmCatalog.length, 1);
      assert.equal(gsmCatalog[0]?.name, 'Xiaomi 18 Pro');

      const paCatalog = parsePhoneArenaCatalogHtml(
        '<div><a href="/phones/Xiaomi-18-Pro_id12894">Xiaomi 18 Pro</a></div>'
      );
      assert.equal(paCatalog.length, 1);
      assert.equal(paCatalog[0]?.name, 'Xiaomi 18 Pro');
    }
  );
});

test('countPopulatedFieldGroups and hasMissingExpectedSpecGroups guard throwing getters, sparse arrays, non-plain values, and unsafe keys', async () => {
  await withPollutedPrototypes(
    {
      display: { size_inch: 6.9 },
      category_slug: 'tvs',
    },
    {
      0: 'polluted-array-entry',
    },
    () => {
      // Throwing getters on top-level group or nested value or category_slug do not throw.
      const throwingGroup = withThrowingGetter({} as Record<string, unknown>, 'display');
      assert.equal(countPopulatedFieldGroups(throwingGroup), 0);
      assert.equal(hasMissingExpectedSpecGroups(throwingGroup), true);

      const throwingNested = {
        display: withThrowingGetter({ size_inch: 6.7 } as Record<string, unknown>, 'broken'),
      };
      assert.equal(countPopulatedFieldGroups(throwingNested), 1);

      const throwingCat = withThrowingGetter(
        { display: { size_inch: 6.7 } } as Record<string, unknown>,
        'category_slug'
      );
      assert.equal(hasMissingExpectedSpecGroups(throwingCat), true);

      // Sparse arrays and throwing index getters do not read Array.prototype[0] or crash.
      const sparseGroupArray = new Array<unknown>(3);
      assert.equal(countPopulatedFieldGroups({ display: { items: sparseGroupArray } }), 0);

      const throwingIdxArray = [1];
      Object.defineProperty(throwingIdxArray, 0, {
        configurable: true,
        get() {
          throw new Error('index 0 boom');
        },
      });
      assert.equal(countPopulatedFieldGroups({ display: { items: throwingIdxArray } }), 0);

      // Non-plain nested values (Date, Map, class instance) and unsafe keys are ignored.
      class CustomSpecObj {
        panel = 'OLED';
      }
      assert.equal(
        countPopulatedFieldGroups({
          display: { d: new Date(), m: new Map([['a', 1]]), c: new CustomSpecObj() },
        }),
        0
      );
      const unsafeGroup = JSON.parse('{"__proto__":"x","constructor":"y","toString":"z"}');
      assert.equal(countPopulatedFieldGroups({ display: unsafeGroup }), 0);

      // Null-prototype spec trees work identically.
      const nullTree = nullProto({
        category_slug: 'tvs',
        display: nullProto({ size_inch: 65 }),
      });
      assert.equal(countPopulatedFieldGroups(nullTree), 1);
      assert.equal(hasMissingExpectedSpecGroups(nullTree), false);
    }
  );
});

test('ArenaSpecSyncer.auditCatalogAgainstArenaRegistry supports class/real Supabase clients, guards polluted prototypes and throwing getters, processes > 50_000 rows, and fails closed at 2_000_001', async () => {
  const [first, second] = UPSTREAM_2026_ARENA_REFERENCE_URLS;
  assert.ok(first && second);

  await withPollutedPrototypes(
    {
      from: () => {
        throw new Error('polluted Object.prototype.from called');
      },
      select: () => {
        throw new Error('polluted Object.prototype.select called');
      },
      order: () => {
        throw new Error('polluted Object.prototype.order called');
      },
      range: () => {
        throw new Error('polluted Object.prototype.range called');
      },
      data: [{ id: 'polluted-id', name: 'Polluted', model_key: 'polluted:k:1gb' }],
      error: { message: 'polluted Object.prototype.error' },
      message: 'polluted Object.prototype.message',
      id: 'polluted-row-id',
      name: 'Polluted Name',
      slug: 'polluted-slug',
      model_key: first.model_key,
      item_key: 'polluted:item',
      specifications: FULL_SPECS,
    },
    {
      0: { id: 'polluted-hole', name: 'Hole', model_key: 'hole:1:1gb', specifications: null },
    },
    async () => {
      const syncer = new ArenaSpecSyncer();

      // Plain {} client without own/class `from` fails closed even with Object.prototype.from.
      await assert.rejects(
        () => syncer.auditCatalogAgainstArenaRegistry({} as never),
        /method "from" is not available/
      );

      // Non-plain rows, sparse holes, null-prototype rows, unsafe keys, and throwing getters.
      class NonPlainDbRow {
        id = 'non-plain';
        name = 'Non Plain';
        model_key = second.model_key;
        specifications = FULL_SPECS;
      }
      const throwingMasterRow = withThrowingGetter(
        withThrowingGetter(
          withThrowingGetter(
            {
              id: 'm-throw',
              name: 'Throwing Master',
            } as Record<string, unknown>,
            'model_key'
          ),
          'slug'
        ),
        'specifications'
      );
      const unsafeMasterRow = {
        id: 'toJSON',
        name: 'Unsafe Token Master',
        model_key: 'toString',
        slug: 'constructor',
        specifications: {},
      };
      const sparseMasters = new Array<unknown>(6);
      sparseMasters[1] = new Date();
      sparseMasters[2] = new NonPlainDbRow();
      sparseMasters[3] = nullProto({
        id: 'm-null',
        name: first.name,
        model_key: first.model_key,
        specifications: FULL_SPECS,
      });
      sparseMasters[4] = throwingMasterRow;
      sparseMasters[5] = unsafeMasterRow;

      const sparseItems = new Array<unknown>(3);
      sparseItems[1] = new NonPlainDbRow();
      sparseItems[2] = withThrowingGetter(
        {
          id: 'i-throw',
          name: 'Throwing Item',
          item_key: 'acme:throw-item',
        } as Record<string, unknown>,
        'specifications'
      );

      const classClient = new MockClassSupabaseClient(op => {
        const fromOffset = op.rangeArgs?.[0] ?? 0;
        if (fromOffset > 0) return { data: [], error: null };
        if (op.table === 'master_products') {
          return { data: sparseMasters, error: null };
        }
        return { data: sparseItems, error: null };
      });

      const classReport = await syncer.auditCatalogAgainstArenaRegistry(classClient as never);
      assert.equal(classReport.presentInDatabase, 1);
      assert.deepEqual(classReport.incompleteSpecMasters, [
        { id: 'm-throw', name: 'Throwing Master', model_key: '', populatedGroups: 0 },
        { id: '', name: 'Unsafe Token Master', model_key: '', populatedGroups: 0 },
      ]);
      assert.deepEqual(classReport.incompleteSpecItems, [
        { id: 'i-throw', name: 'Throwing Item', item_key: 'acme:throw-item', populatedGroups: 0 },
      ]);

      // Error object missing `message` or having throwing `message` getter fails safely.
      const throwingErrClient = new MockClassSupabaseClient(() => ({
        data: null,
        error: withThrowingGetter({} as Record<string, unknown>, 'message'),
      }));
      await assert.rejects(
        () => syncer.auditCatalogAgainstArenaRegistry(throwingErrClient as never),
        /Arena catalog audit: failed to read master_products: unknown error/
      );

      // Real @supabase/supabase-js createClient with custom fetch and class-based Response prototype mock.
      const realMasterRow = {
        id: 'real-m1',
        name: first.name,
        model_key: first.model_key,
        specifications: FULL_SPECS,
      };
      const realItemRow = {
        id: 'real-i1',
        name: second.name,
        item_key: second.model_key.split(':').slice(0, 2).join(':'),
        specifications: FULL_SPECS,
      };
      const seenPaths: string[] = [];
      const realClient = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async input => {
            const reqUrl = typeof input === 'string' ? input : (input as Request).url;
            const parsed = new URL(reqUrl);
            seenPaths.push(parsed.pathname);
            const rangeHeader = '';
            void rangeHeader;
            const offsetParam = parsed.searchParams.get('offset');
            if (offsetParam && Number(offsetParam) > 0) {
              return new MockClassResponse(200, JSON.stringify([])) as unknown as Response;
            }
            if (parsed.pathname.endsWith('/master_products')) {
              return new Response(JSON.stringify([realMasterRow]), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            return new MockClassResponse(200, JSON.stringify([realItemRow])) as unknown as Response;
          },
        },
      }).schema('rate');

      const realReport = await syncer.auditCatalogAgainstArenaRegistry(realClient as never);
      assert.equal(realReport.presentInDatabase, 2);
      assert.ok(seenPaths.some(p => p.endsWith('/master_products')));
      assert.ok(seenPaths.some(p => p.endsWith('/items')));

      // > 50_000 paged master_products and items rows are processed without silent truncation.
      const largeMasters = Array.from({ length: 50_005 }, (_, i) => ({
        id: `lm-${String(i + 1).padStart(6, '0')}`,
        name: i === 50_004 ? first.name : `Filler Master ${i + 1}`,
        model_key: i === 50_004 ? first.model_key : `filler:m-${i + 1}:128gb`,
        specifications: FULL_SPECS,
      }));
      const largeItems = Array.from({ length: 50_005 }, (_, i) => ({
        id: `li-${String(i + 1).padStart(6, '0')}`,
        name: i === 50_004 ? second.name : `Filler Item ${i + 1}`,
        item_key:
          i === 50_004 ? second.model_key.split(':').slice(0, 2).join(':') : `filler:i-${i + 1}`,
        specifications: FULL_SPECS,
      }));
      const largeClient = new MockClassSupabaseClient(op => {
        const [from, to] = op.rangeArgs ?? [0, 999];
        const source = op.table === 'master_products' ? largeMasters : largeItems;
        return { data: source.slice(from, to + 1), error: null };
      });
      const largeReport = await syncer.auditCatalogAgainstArenaRegistry(largeClient as never);
      assert.equal(largeReport.presentInDatabase, 2);

      // 2_000_001 rows in master_products or items fail closed.
      const oversizedMastersClient = new MockClassSupabaseClient(op => {
        if (op.table === 'master_products') {
          return { data: new Array<never>(2_000_001), error: null };
        }
        return { data: [], error: null };
      });
      await assert.rejects(
        () => syncer.auditCatalogAgainstArenaRegistry(oversizedMastersClient as never),
        /Catalog array exceeds maximum length 2000000/
      );

      const oversizedItemsClient = new MockClassSupabaseClient(op => {
        if (op.table === 'items') {
          return { data: new Array<never>(2_000_001), error: null };
        }
        return { data: [], error: null };
      });
      await assert.rejects(
        () => syncer.auditCatalogAgainstArenaRegistry(oversizedItemsClient as never),
        /Catalog array exceeds maximum length 2000000/
      );
    }
  );
});

test('syncArenaSpecsToItem guards prototype pollution, throwing getters, toJSON payloads, class/real Supabase clients, > 50_000 variants, and 2_000_001 fail-closed cap', async () => {
  const spec = parseGsmArenaHtmlToSpecs(
    `<h1 data-spec="modelname">Xiaomi 18 Pro Max</h1>
     <td data-spec="nettech">GSM / HSPA / LTE / 5G</td>
     <td data-spec="chipset">Snapdragon 8 Elite Gen 6</td>
     <td data-spec="internalmemory">256GB 12GB RAM, 512GB 16GB RAM</td>
     <td data-spec="batdescription1">Si/C 7500 mAh</td>`
  );

  await withPollutedPrototypes(
    {
      apply: true,
      key: 'xiaomi:18-pro-max',
      from: () => {
        throw new Error('polluted Object.prototype.from called');
      },
      select: () => {
        throw new Error('polluted Object.prototype.select called');
      },
      update: () => {
        throw new Error('polluted Object.prototype.update called');
      },
      eq: () => {
        throw new Error('polluted Object.prototype.eq called');
      },
      neq: () => {
        throw new Error('polluted Object.prototype.neq called');
      },
      is: () => {
        throw new Error('polluted Object.prototype.is called');
      },
      maybeSingle: () => {
        throw new Error('polluted Object.prototype.maybeSingle called');
      },
      data: [{ id: 'polluted-row' }],
      error: { message: 'polluted Object.prototype.error' },
      retract_spec_fields: ['hardware.chipset', 'battery.capacity_mah'],
      ram_polluted: '999GB',
      category_slug: 'tvs',
      custom_fields: { hacked: '1' },
      ram: '999GB',
      storage: '999GB',
      updated_at: '1999-01-01T00:00:00Z',
    },
    {
      0: { id: 'polluted-variant', variant_key: '128gb', status: 'published' },
    },
    async () => {
      // Plain {} client without own/class `from` fails closed.
      await assert.rejects(
        () =>
          syncArenaSpecsToItem({} as RateSupabaseClient, spec, {
            key: 'xiaomi:18-pro-max',
            apply: true,
          }),
        /method "from" is not available/
      );

      // Empty options {} ignores polluted Object.prototype.apply and Object.prototype.key.
      const unusedClient = new MockClassSupabaseClient(() => {
        throw new Error('should not query DB when options.key is missing');
      });
      const skipped = await syncArenaSpecsToItem(
        unusedClient as unknown as RateSupabaseClient,
        spec,
        {} as { key: string }
      );
      assert.deepEqual(skipped, {
        status: 'skipped',
        apply: false,
        itemKey: null,
        itemUpdated: false,
        variantsUpdated: 0,
        conflicts: 0,
      });

      // Non-plain spec returns skipped without querying DB.
      const nonPlainSpecRes = await syncArenaSpecsToItem(
        unusedClient as unknown as RateSupabaseClient,
        new Date() as unknown as ArenaSyncedDeviceSpec,
        { key: 'xiaomi:18-pro-max', apply: true }
      );
      assert.equal(nonPlainSpecRes.status, 'skipped');

      // Throwing getters on spec.modelName cause safe model_mismatch instead of throwing.
      const throwingModelSpec = withThrowingGetter(
        { ...spec } as unknown as Record<string, unknown>,
        'modelName'
      );
      const mismatchRes = await syncArenaSpecsToItem(
        unusedClient as unknown as RateSupabaseClient,
        throwingModelSpec as unknown as ArenaSyncedDeviceSpec,
        { key: 'xiaomi:18-pro-max' }
      );
      assert.equal(mismatchRes.status, 'model_mismatch');

      // Non-plain item row fails closed instead of silently reporting item_missing.
      const badItemClient = new MockClassSupabaseClient(() => ({
        data: new Date(),
        error: null,
      }));
      await assert.rejects(
        () =>
          syncArenaSpecsToItem(badItemClient as unknown as RateSupabaseClient, spec, {
            key: 'xiaomi:18-pro-max',
          }),
        /Failed to look up Item xiaomi:18-pro-max: PostgREST returned a malformed response envelope/
      );

      // Class-based Supabase client with null-prototype item/variant rows, sparse variant holes,
      // throwing getters, and > 50_000 sparse variants without truncation.
      const largeSparseVariants = new Array<unknown>(50_005);
      largeSparseVariants[0] = new Date();
      largeSparseVariants[1] = withThrowingGetter(
        {
          id: 'v-throw',
          variant_key: '128gb',
          status: 'published',
        } as Record<string, unknown>,
        'key_specs'
      );
      largeSparseVariants[50_004] = nullProto({
        id: 'v-tail-256',
        variant_key: '256gb',
        status: 'published',
        storage_gb: null,
        ram_gb: null,
      });

      const classClient = new MockClassSupabaseClient(op => {
        if (op.op === 'update') {
          const idVal = op.filters.find(([, col]) => col === 'id')?.[2];
          return { data: [{ id: idVal }], error: null };
        }
        if (op.table === 'items') {
          return {
            data: nullProto({
              id: 'item-x18',
              specifications: nullProto({ design: { weight_g: 220 } }),
              key_specs: nullProto({ screen: '6.9" OLED' }),
              updated_at: null,
            }),
            error: null,
          };
        }
        if (op.table === 'master_products') {
          return { data: largeSparseVariants, error: null };
        }
        return { data: null, error: null };
      });

      const syncRes = await syncArenaSpecsToItem(
        classClient as unknown as RateSupabaseClient,
        spec,
        nullProto({ key: 'xiaomi:18-pro-max', apply: true })
      );
      assert.deepEqual(syncRes, {
        status: 'synced',
        apply: true,
        itemKey: 'xiaomi:18-pro-max',
        itemUpdated: true,
        variantsUpdated: 2,
        conflicts: 0,
      });

      // Verify polluted Object.prototype.retract_spec_fields and Object.prototype.ram_polluted did not taint item update.
      const itemUpdateOp = classClient.ops.find(op => op.op === 'update' && op.table === 'items');
      const writtenItemPayload = itemUpdateOp?.payload as Record<string, unknown>;
      const writtenSpecs = writtenItemPayload.specifications as Record<string, unknown>;
      assert.equal(Object.hasOwn(writtenSpecs, 'ram_polluted'), false);
      assert.equal(Object.hasOwn(writtenSpecs, 'category_slug'), false);
      assert.equal(Object.hasOwn(writtenSpecs, 'custom_fields'), false);
      assert.equal(
        (writtenSpecs.hardware as Record<string, unknown>)?.chipset,
        'Snapdragon 8 Elite Gen 6'
      );

      // 2_000_001 variants fail closed.
      const oversizedVariantsClient = new MockClassSupabaseClient(op => {
        if (op.table === 'items') {
          return {
            data: { id: 'item-x18', specifications: {}, key_specs: {}, updated_at: null },
            error: null,
          };
        }
        if (op.table === 'master_products') {
          return { data: new Array<never>(2_000_001), error: null };
        }
        return { data: null, error: null };
      });
      await assert.rejects(
        () =>
          syncArenaSpecsToItem(oversizedVariantsClient as unknown as RateSupabaseClient, spec, {
            key: 'xiaomi:18-pro-max',
          }),
        /Catalog array exceeds maximum length 2000000/
      );

      // Real @supabase/supabase-js createClient with custom fetch.
      const seenReqs: Array<{ method: string; path: string; body: string | null }> = [];
      const realClient = createClient('https://example.supabase.co', 'anon-test-key', {
        auth: { autoRefreshToken: false, persistSession: false },
        global: {
          fetch: async (input, init) => {
            const reqUrl = typeof input === 'string' ? input : (input as Request).url;
            const parsed = new URL(reqUrl);
            const method = (init?.method ?? 'GET').toUpperCase();
            const body = typeof init?.body === 'string' ? init.body : null;
            seenReqs.push({ method, path: parsed.pathname, body });

            if (method === 'PATCH') {
              return new MockClassResponse(
                200,
                JSON.stringify([
                  { id: parsed.pathname.endsWith('/items') ? 'item-real' : 'v-real' },
                ])
              ) as unknown as Response;
            }
            if (parsed.pathname.endsWith('/items')) {
              return new Response(
                JSON.stringify({
                  id: 'item-real',
                  specifications: {},
                  key_specs: {},
                  updated_at: null,
                }),
                { status: 200, headers: { 'content-type': 'application/json' } }
              );
            }
            if (parsed.pathname.endsWith('/master_products')) {
              return new MockClassResponse(
                200,
                JSON.stringify([
                  {
                    id: 'v-real',
                    variant_key: '256gb',
                    status: 'published',
                    storage_gb: null,
                    ram_gb: null,
                    key_specs: {},
                    updated_at: null,
                  },
                ])
              ) as unknown as Response;
            }
            return new Response(JSON.stringify([]), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        },
      }).schema('rate');

      const realSyncRes = await syncArenaSpecsToItem(
        realClient as unknown as RateSupabaseClient,
        spec,
        { key: 'xiaomi:18-pro-max', apply: true }
      );
      assert.deepEqual(realSyncRes, {
        status: 'synced',
        apply: true,
        itemKey: 'xiaomi:18-pro-max',
        itemUpdated: true,
        variantsUpdated: 1,
        conflicts: 0,
      });
      assert.ok(seenReqs.some(r => r.method === 'PATCH' && r.path.endsWith('/items')));
      assert.ok(seenReqs.some(r => r.method === 'PATCH' && r.path.endsWith('/master_products')));
    }
  );

  // Supabase update payloads remain toJSON-safe under Object.prototype.toJSON and Array.prototype.toJSON pollution.
  await withPollutedPrototypes(
    { toJSON: () => ({ hijacked: true }) },
    { toJSON: () => ['hijacked-array'] },
    async () => {
      const capturedPayloads: string[] = [];
      const toJsonClient = new MockClassSupabaseClient(op => {
        if (op.op === 'update') {
          capturedPayloads.push(JSON.stringify(op.payload));
          return { data: [{ id: 'ok' }], error: null };
        }
        if (op.table === 'items') {
          return {
            data: { id: 'item-tojson', specifications: {}, key_specs: {}, updated_at: null },
            error: null,
          };
        }
        if (op.table === 'master_products') {
          return {
            data: [
              {
                id: 'v-tojson',
                variant_key: '256gb',
                status: 'published',
                storage_gb: null,
                ram_gb: null,
                key_specs: {},
                updated_at: null,
              },
            ],
            error: null,
          };
        }
        return { data: null, error: null };
      });

      const toJsonRes = await syncArenaSpecsToItem(
        toJsonClient as unknown as RateSupabaseClient,
        spec,
        { key: 'xiaomi:18-pro-max', apply: true }
      );
      assert.equal(toJsonRes.itemUpdated, true);
      assert.equal(toJsonRes.variantsUpdated, 1);
      assert.equal(capturedPayloads.length, 2);
      for (const jsonStr of capturedPayloads) {
        assert.equal(jsonStr.includes('hijacked'), false);
      }
    }
  );
});
