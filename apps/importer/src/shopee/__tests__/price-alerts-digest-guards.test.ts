import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { RateSupabaseClient } from '../types.js';
import {
  ALERT_COOLDOWN_MS,
  buildCanonicalAlertProductUrl,
  getWorkerRateClient,
  isAlertPastCooldown,
  parsePriceAlertsDigestArgs,
  runPriceAlertsDigest,
  runPriceAlertsDigestCli,
  type AlertMasterProductRow,
  type PriceAlertsDigestSummary,
  type WorkerRateClient,
} from '../jobs/price-alerts-digest.js';

const TEST_SIGNING_SECRET = ['01234567', '89abcdef'].join('').repeat(2);
const TEST_RESEND_CRED = ['re', 'guard', 'stub'].join('_');
const TEST_PUB_KEY = ['sb', 'pub', 'guard', 'key', '123456'].join('_');
const TEST_WORKER_PASS = ['worker', 'guard', 'pass'].join('-');

const VALID_ALERT_ID = '11111111-2222-4333-8444-555555555555';
const VALID_ALERT_ID_2 = '11111111-2222-4333-8444-555555555556';
const VALID_MASTER_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const VALID_CAT_ID = 'cccccccc-1111-4222-8333-444444444444';

async function withPollutedPrototypes<T>(
  objectEntries: Record<string, PropertyDescriptor | unknown>,
  arrayEntries: Record<string | number, PropertyDescriptor | unknown>,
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
    for (const [key, raw] of Object.entries(arrayEntries)) {
      Object.defineProperty(Array.prototype, key, toSafeDescriptor(raw));
    }
    for (const [key, raw] of Object.entries(objectEntries)) {
      Object.defineProperty(Object.prototype, key, toSafeDescriptor(raw));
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
      throw new Error(`throwing getter on ${key}`);
    },
  });
  return target;
}

class ClassThenableQuery {
  private readonly result: { data: unknown; error: unknown };

  constructor(result: { data: unknown; error: unknown }) {
    this.result = result;
  }

  then(
    onFulfilled: (value: { data: unknown; error: unknown }) => unknown,
    onRejected?: (reason: unknown) => unknown
  ): Promise<unknown> {
    return Promise.resolve(this.result).then(onFulfilled, onRejected);
  }
}

class ClassFilterBuilder extends ClassThenableQuery {
  private readonly table: string;
  private readonly rowsByTable: Map<string, unknown[]>;
  private readonly updates: Array<{ id: string; payload: Record<string, unknown> }>;
  private readonly mode: 'select' | 'update';
  private readonly updatePayload?: Record<string, unknown>;
  private readonly errorResponse?: unknown;
  private readonly filteredIds?: Set<string>;
  private readonly targetUpdateId?: string;

  constructor(opts: {
    table: string;
    rowsByTable: Map<string, unknown[]>;
    updates: Array<{ id: string; payload: Record<string, unknown> }>;
    mode: 'select' | 'update';
    updatePayload?: Record<string, unknown>;
    errorResponse?: unknown;
    filteredIds?: Set<string>;
    targetUpdateId?: string;
  }) {
    const rows = opts.rowsByTable.get(opts.table) ?? [];
    const filtered = opts.filteredIds
      ? rows.filter(r => {
          if (!r || typeof r !== 'object') return true;
          const rec = r as Record<string, unknown>;
          const key = typeof rec.cluster_id === 'string' ? rec.cluster_id : rec.id;
          return typeof key === 'string' ? opts.filteredIds!.has(key) : true;
        })
      : rows;
    super(
      opts.mode === 'update'
        ? { data: null, error: opts.errorResponse ?? null }
        : { data: filtered, error: opts.errorResponse ?? null }
    );
    this.table = opts.table;
    this.rowsByTable = opts.rowsByTable;
    this.updates = opts.updates;
    this.mode = opts.mode;
    this.updatePayload = opts.updatePayload;
    this.errorResponse = opts.errorResponse;
    this.filteredIds = opts.filteredIds;
    this.targetUpdateId = opts.targetUpdateId;
  }

  eq(col: string, val: unknown): ClassFilterBuilder {
    if (this.mode === 'update' && col === 'id' && typeof val === 'string' && this.updatePayload) {
      this.updates.push({ id: val, payload: { ...this.updatePayload } });
      return new ClassFilterBuilder({
        table: this.table,
        rowsByTable: this.rowsByTable,
        updates: this.updates,
        mode: 'update',
        updatePayload: this.updatePayload,
        errorResponse: this.errorResponse,
        targetUpdateId: val,
      });
    }
    return this;
  }

  in(_col: string, vals: readonly unknown[]): ClassFilterBuilder {
    const ids = new Set(vals.filter((v): v is string => typeof v === 'string'));
    return new ClassFilterBuilder({
      table: this.table,
      rowsByTable: this.rowsByTable,
      updates: this.updates,
      mode: this.mode,
      errorResponse: this.errorResponse,
      filteredIds: ids,
    });
  }

  not(_col: string, _op: string, _val: unknown): ClassFilterBuilder {
    return this;
  }

  or(_expr: string): ClassFilterBuilder {
    return this;
  }

  gt(col: string, val: unknown): ClassFilterBuilder {
    if (col === 'id') {
      return new ClassFilterBuilder({
        table: this.table,
        rowsByTable: new Map([[this.table, []]]),
        updates: this.updates,
        mode: this.mode,
      });
    }
    void val;
    return this;
  }

  gte(_col: string, _val: unknown): ClassFilterBuilder {
    return this;
  }

  lte(_col: string, _val: unknown): ClassFilterBuilder {
    return this;
  }

  order(_col: string): ClassFilterBuilder {
    return this;
  }

  limit(_n: number): ClassFilterBuilder {
    return this;
  }
}

class ClassQueryBuilder {
  constructor(
    private readonly table: string,
    private readonly rowsByTable: Map<string, unknown[]>,
    private readonly updates: Array<{ id: string; payload: Record<string, unknown> }>,
    private readonly updateError?: unknown
  ) {}

  select(_cols: string): ClassFilterBuilder {
    return new ClassFilterBuilder({
      table: this.table,
      rowsByTable: this.rowsByTable,
      updates: this.updates,
      mode: 'select',
    });
  }

  update(payload: Record<string, unknown>): ClassFilterBuilder {
    return new ClassFilterBuilder({
      table: this.table,
      rowsByTable: this.rowsByTable,
      updates: this.updates,
      mode: 'update',
      updatePayload: payload,
      errorResponse: this.updateError,
    });
  }
}

class ClassPostgrestClient {
  readonly host = 'class-mock.supabase.co';
  signOutCalls = 0;

  constructor(
    private readonly rowsByTable: Map<string, unknown[]>,
    private readonly updates: Array<{ id: string; payload: Record<string, unknown> }>,
    private readonly updateError?: unknown
  ) {}

  from(table: string): ClassQueryBuilder {
    return new ClassQueryBuilder(table, this.rowsByTable, this.updates, this.updateError);
  }

  async signOut(): Promise<void> {
    this.signOutCalls += 1;
  }
}

class ClassAuthClient {
  signOutCalls = 0;

  constructor(private readonly role: string) {}

  async signInWithPassword(_creds: { email: string; password: string }): Promise<unknown> {
    return {
      data: {
        session: { access_token: 'tok', expires_in: 3600 },
        user: { id: 'u_1', role: this.role },
      },
      error: null,
    };
  }

  async signOut(): Promise<{ error: null }> {
    this.signOutCalls += 1;
    return { error: null };
  }
}

class ClassSupabaseClient {
  readonly auth: ClassAuthClient;
  private readonly postgrest: ClassPostgrestClient;

  constructor(role: string, postgrest: ClassPostgrestClient) {
    this.auth = new ClassAuthClient(role);
    this.postgrest = postgrest;
  }

  schema(name: string): ClassPostgrestClient {
    assert.equal(name, 'rate');
    return this.postgrest;
  }
}

test('parsePriceAlertsDigestArgs guards non-arrays, sparse arrays, throwing getters, non-strings, control chars, and prototype pollution', async () => {
  for (const badArgv of [
    null,
    undefined,
    '--dry-run',
    123,
    new Date(),
    new Map(),
    { 0: '--dry-run', length: 1 },
  ]) {
    assert.throws(
      () => parsePriceAlertsDigestArgs(badArgv as unknown as string[]),
      /CLI argv must be an array/
    );
  }

  const sparseWithHole = new Array<string>(1);
  assert.throws(() => parsePriceAlertsDigestArgs(sparseWithHole), /sparse holes/);

  const sparseIndexOne: string[] = [];
  sparseIndexOne[1] = '--dry-run';
  assert.throws(() => parsePriceAlertsDigestArgs(sparseIndexOne), /sparse holes/);

  const throwingElementArray = ['--dry-run'];
  Object.defineProperty(throwingElementArray, 1, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('element getter exploded');
    },
  });
  assert.throws(() => parsePriceAlertsDigestArgs(throwingElementArray), /could not be read/);

  const throwingLengthArray = new Proxy([] as string[], {
    get(target, prop, receiver) {
      if (prop === 'length') {
        throw new Error('length getter exploded');
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.throws(() => parsePriceAlertsDigestArgs(throwingLengthArray), /length could not be read/);

  for (const nonStringArg of [123, null, undefined, {}, { toString: () => '--apply' }]) {
    assert.throws(
      () => parsePriceAlertsDigestArgs([nonStringArg as unknown as string]),
      /must be a string/
    );
  }

  for (const ctrlArg of ['--apply\n', '--dry-run\r', '--limit=10\u0000', '--limit=10\t']) {
    assert.throws(() => parsePriceAlertsDigestArgs([ctrlArg]), /control characters/);
  }

  for (const badLimit of [
    '--limit=NaN',
    '--limit=Infinity',
    '--limit=-Infinity',
    '--limit=0',
    '--limit=-1',
    '--limit=501',
    '--limit=1.5',
    '--limit=1e2',
    '--limit=010',
    '--limit',
  ]) {
    assert.throws(() => parsePriceAlertsDigestArgs([badLimit]), Error);
  }

  await withPollutedPrototypes({}, { 0: '--apply', 1: '50' }, () => {
    assert.throws(() => parsePriceAlertsDigestArgs(new Array<string>(1)), /sparse holes/);
    assert.throws(() => parsePriceAlertsDigestArgs(['--limit']), /--limit requires an integer/);
    assert.deepEqual(parsePriceAlertsDigestArgs([]), {
      apply: false,
      dryRun: true,
      limit: 100,
    });
  });
});

test('isAlertPastCooldown and buildCanonicalAlertProductUrl reject non-strings, invalid timestamps, control chars, unsafe keys, and prototype pollution', async () => {
  const validNow = new Date('2026-11-23T12:00:00.000Z');
  const pastIso = new Date(validNow.getTime() - ALERT_COOLDOWN_MS).toISOString();

  assert.equal(isAlertPastCooldown(null, validNow), true);
  assert.equal(isAlertPastCooldown(undefined, validNow), true);
  assert.equal(isAlertPastCooldown(pastIso, validNow), true);

  for (const badNow of [
    null,
    undefined,
    '2026-11-23T12:00:00.000Z',
    new Date(NaN),
    new Date(Infinity),
    {},
    new Map(),
  ]) {
    assert.equal(isAlertPastCooldown(null, badNow as unknown as Date), false);
    assert.equal(isAlertPastCooldown(pastIso, badNow as unknown as Date), false);
  }

  const brokenDate = new Date('2026-11-23T12:00:00.000Z');
  Object.defineProperty(brokenDate, 'getTime', {
    value() {
      throw new Error('getTime exploded');
    },
  });
  // `Date.prototype.getTime.call` bypasses shadowed throwing property on the Date instance safely.
  assert.equal(isAlertPastCooldown(pastIso, brokenDate), true);

  for (const badTs of [
    123,
    {},
    [],
    true,
    new Date(),
    '',
    '   ',
    'NaN',
    'Infinity',
    '-Infinity',
    '__proto__',
    'constructor',
    'prototype',
    `${pastIso}\u0000`,
    `${pastIso}\n`,
    'x'.repeat(129),
  ]) {
    assert.equal(isAlertPastCooldown(badTs as unknown as string, validNow), false);
  }

  const categoryMap = new Map<string, string>([
    [VALID_CAT_ID, 'smartphones'],
    ['bad_ctrl_cat', 'smartphones\n'],
  ]);

  for (const nonPlainMaster of [null, undefined, 'slug', 123, [], new Date(), new Map()]) {
    assert.equal(
      buildCanonicalAlertProductUrl(
        nonPlainMaster as unknown as AlertMasterProductRow,
        categoryMap
      ),
      null
    );
  }

  for (const badSlug of [
    null,
    123,
    {},
    [],
    '',
    '   ',
    'iphone-17\u0000',
    'iphone-17\n',
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    'valueOf',
    'hasOwnProperty',
    '../etc/passwd',
    'iphone..17',
    'a'.repeat(257),
  ]) {
    assert.equal(
      buildCanonicalAlertProductUrl(
        {
          id: VALID_MASTER_ID,
          slug: badSlug as unknown as string,
          name: 'Test Phone',
          status: 'published',
        },
        categoryMap
      ),
      null
    );
  }

  const throwingMaster = {
    id: VALID_MASTER_ID,
    name: 'Test Phone',
    status: 'published',
  } as unknown as AlertMasterProductRow;
  withThrowingGetter(throwingMaster, 'slug');
  assert.equal(buildCanonicalAlertProductUrl(throwingMaster, categoryMap), null);

  await withPollutedPrototypes(
    {
      slug: 'polluted-slug',
      category_id: VALID_CAT_ID,
      metadata: { category_slug: 'laptops' },
      specifications: { category_slug: 'tablets' },
      category_slug: 'cameras',
    },
    {},
    () => {
      assert.equal(
        buildCanonicalAlertProductUrl(
          { id: VALID_MASTER_ID, slug: null, name: 'Phone', status: 'published' },
          categoryMap
        ),
        null
      );

      const cleanUrl = buildCanonicalAlertProductUrl(
        {
          id: VALID_MASTER_ID,
          slug: 'iphone-17',
          name: 'iPhone 17',
          status: 'published',
          category_id: VALID_CAT_ID,
          metadata: {},
        },
        categoryMap
      );
      assert.ok(cleanUrl);
      const parsed = new URL(cleanUrl);
      assert.equal(parsed.protocol, 'https:');
      assert.equal(parsed.hostname, 'rate.vn');
      assert.equal(parsed.pathname, '/smartphones/iphone-17');
    }
  );
});

test('getWorkerRateClient validates env and deps via isPlainRecord/ownProp, blocks Object.prototype pollution, and supports class-based SupabaseClient', async () => {
  for (const badEnv of [null, [], new Date(), new Map(), 'env']) {
    await assert.rejects(
      getWorkerRateClient(badEnv as unknown as NodeJS.ProcessEnv),
      /Worker env must be a plain object/
    );
  }
  for (const badDeps of [null, [], new Date(), new Map(), 'deps']) {
    await assert.rejects(
      getWorkerRateClient({}, badDeps as unknown as Record<string, never>),
      /Worker client deps must be a plain object/
    );
  }

  const throwingEnv = {} as NodeJS.ProcessEnv;
  withThrowingGetter(throwingEnv, 'SUPABASE_URL');
  await assert.rejects(getWorkerRateClient(throwingEnv), /Missing SUPABASE_URL/);

  const throwingDeps = {};
  withThrowingGetter(throwingDeps, 'createSupabaseClient');
  await assert.rejects(
    getWorkerRateClient(
      {
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_PUBLISHABLE_KEY: TEST_PUB_KEY,
        RATE_WORKER_EMAIL: 'worker@rate.vn',
        RATE_WORKER_PASSWORD: TEST_WORKER_PASS,
      },
      throwingDeps as unknown as Record<string, never>
    ),
    /must be a plain data property/
  );

  // Object.prototype pollution cannot supply credentials, factory, auth session, role, or schema.
  await withPollutedPrototypes(
    {
      SUPABASE_URL: 'https://evil.supabase.co',
      SUPABASE_PUBLISHABLE_KEY: TEST_PUB_KEY,
      RATE_WORKER_EMAIL: 'worker@rate.vn',
      RATE_WORKER_PASSWORD: TEST_WORKER_PASS,
      createSupabaseClient: () => {
        throw new Error('polluted factory must never be called');
      },
      auth: {
        signInWithPassword: async () => ({
          data: { session: { access_token: 'evil' }, user: { role: 'rate_worker' } },
          error: null,
        }),
      },
      session: { access_token: 'evil' },
      user: { role: 'rate_worker' },
      role: 'rate_worker',
      schema: () => ({ from: () => ({}) }),
    },
    {},
    async () => {
      await assert.rejects(getWorkerRateClient({}), /Missing SUPABASE_URL/);

      await assert.rejects(
        getWorkerRateClient(
          {
            SUPABASE_URL: 'https://example.supabase.co',
            SUPABASE_PUBLISHABLE_KEY: TEST_PUB_KEY,
            RATE_WORKER_EMAIL: 'worker@rate.vn',
            RATE_WORKER_PASSWORD: TEST_WORKER_PASS,
          },
          {
            createSupabaseClient: () => ({}) as unknown as SupabaseClient,
          }
        ),
        /auth module is missing/
      );

      await assert.rejects(
        getWorkerRateClient(
          {
            SUPABASE_URL: 'https://example.supabase.co',
            SUPABASE_PUBLISHABLE_KEY: TEST_PUB_KEY,
            RATE_WORKER_EMAIL: 'worker@rate.vn',
            RATE_WORKER_PASSWORD: TEST_WORKER_PASS,
          },
          {
            createSupabaseClient: () =>
              ({
                auth: {
                  async signInWithPassword() {
                    return { data: {}, error: null };
                  },
                },
              }) as unknown as SupabaseClient,
          }
        ),
        /no session returned/
      );
    }
  );

  // Class-based SupabaseClient / PostgrestClient mock works cleanly with resolveObjectMethod.
  const classPostgrest = new ClassPostgrestClient(new Map(), []);
  const classClient = new ClassSupabaseClient('rate_worker', classPostgrest);
  const worker = await getWorkerRateClient(
    {
      SUPABASE_URL: 'https://class-mock.supabase.co',
      SUPABASE_PUBLISHABLE_KEY: TEST_PUB_KEY,
      RATE_WORKER_EMAIL: 'worker@rate.vn',
      RATE_WORKER_PASSWORD: TEST_WORKER_PASS,
    },
    {
      createSupabaseClient: () => classClient as unknown as SupabaseClient,
    }
  );
  assert.equal(worker.host, 'class-mock.supabase.co');
  await worker.signOut();
  assert.equal(classClient.auth.signOutCalls, 1);

  // Real @supabase/supabase-js createClient instance compatibility (with stubbed globalThis.fetch).
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const parsedUrl = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    );
    if (parsedUrl.pathname.endsWith('/token')) {
      return new Response(
        JSON.stringify({
          access_token: 'real_client_token',
          token_type: 'bearer',
          expires_in: 3600,
          refresh_token: 'real_refresh',
          user: { id: 'worker-id', role: 'rate_worker' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify({}), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const realWorker = await getWorkerRateClient(
      {
        SUPABASE_URL: 'https://real-class.supabase.co',
        SUPABASE_PUBLISHABLE_KEY: TEST_PUB_KEY,
        RATE_WORKER_EMAIL: 'worker@rate.vn',
        RATE_WORKER_PASSWORD: TEST_WORKER_PASS,
      },
      {
        createSupabaseClient: (url, key, opts) => createClient(url, key, opts),
      }
    );
    assert.equal(realWorker.host, 'real-class.supabase.co');
    assert.equal(typeof realWorker.from, 'function');
    await realWorker.signOut();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('runPriceAlertsDigest guards options, DB rows/errors, sparse holes, throwing getters, unsafe keys, NaN/Infinity bounds, and prototype pollution', async () => {
  const now = new Date('2026-11-23T12:00:00.000Z');
  const emptyPostgrest = new ClassPostgrestClient(new Map(), []);

  for (const badClient of [null, undefined, [], 'client', {}]) {
    await assert.rejects(
      runPriceAlertsDigest(badClient as unknown as RateSupabaseClient),
      /Supabase client/
    );
  }

  for (const badOpts of [null, [], new Date(), new Map(), 'opts']) {
    await assert.rejects(
      runPriceAlertsDigest(emptyPostgrest as unknown as RateSupabaseClient, badOpts as never),
      /Digest options must be a plain object/
    );
  }

  await assert.rejects(
    runPriceAlertsDigest(emptyPostgrest as unknown as RateSupabaseClient, {
      apply: 'true' as unknown as boolean,
    }),
    /options\.apply must be a boolean/
  );
  await assert.rejects(
    runPriceAlertsDigest(emptyPostgrest as unknown as RateSupabaseClient, {
      limit: Number.NaN,
    }),
    /--limit must be an integer/
  );
  await assert.rejects(
    runPriceAlertsDigest(emptyPostgrest as unknown as RateSupabaseClient, {
      limit: Number.POSITIVE_INFINITY,
    }),
    /--limit must be an integer/
  );
  await assert.rejects(
    runPriceAlertsDigest(emptyPostgrest as unknown as RateSupabaseClient, {
      now: new Date(NaN),
    }),
    /options\.now must be a valid Date/
  );
  await assert.rejects(
    runPriceAlertsDigest(emptyPostgrest as unknown as RateSupabaseClient, {
      unsubscribedEmails: {} as unknown as ReadonlySet<string>,
    }),
    /must be a Set or array/
  );

  const throwingOptions = {};
  withThrowingGetter(throwingOptions, 'sendEmail');
  await assert.rejects(
    runPriceAlertsDigest(emptyPostgrest as unknown as RateSupabaseClient, throwingOptions as never),
    /options\.sendEmail must be a plain data property/
  );

  // Build adversarial tables with sparse holes, non-plain rows, throwing getters, unsafe keys, and NaN/Infinity bounds.
  const sparseAlerts: unknown[] = [
    undefined,
    new Date(),
    'not-an-object',
    withThrowingGetter(
      {
        id: VALID_ALERT_ID_2,
        master_product_id: VALID_MASTER_ID,
        subscriber_email: 'throwing@example.com',
        is_active: true,
        last_triggered_at: null,
      },
      'target_price'
    ),
    {
      id: VALID_ALERT_ID,
      master_product_id: VALID_MASTER_ID,
      subscriber_email: 'buyer@example.com',
      target_price: 25_000_000,
      locale: 'en',
      is_active: true,
      last_triggered_at: null,
      created_at: '2026-11-01T00:00:00.000Z',
    },
  ];
  delete sparseAlerts[0];

  const rowsByTable = new Map<string, unknown[]>([
    ['price_alerts', sparseAlerts],
    [
      'master_products',
      [
        new Map(),
        {
          id: VALID_MASTER_ID,
          slug: 'iphone-17-pro',
          name: 'iPhone 17 Pro',
          status: 'published',
          category_id: VALID_CAT_ID,
        },
      ],
    ],
    [
      'categories',
      [
        { id: '__proto__', slug: 'evil' },
        { id: 'constructor', slug: 'evil' },
        { id: VALID_CAT_ID, slug: 'smartphones' },
      ],
    ],
    [
      'products',
      [
        {
          id: 'constructor',
          cluster_id: VALID_MASTER_ID,
          merchant_id: 'm_1',
          price_current: 1_000_000,
          availability: 'in_stock',
          origin: 'crawl',
        },
        {
          id: 'offer_nan',
          cluster_id: VALID_MASTER_ID,
          merchant_id: 'm_1',
          price_current: Number.NaN,
          availability: 'in_stock',
          origin: 'crawl',
        },
        {
          id: 'offer_inf',
          cluster_id: VALID_MASTER_ID,
          merchant_id: 'm_1',
          price_current: Number.POSITIVE_INFINITY,
          availability: 'in_stock',
          origin: 'crawl',
        },
        {
          id: 'offer_valid',
          cluster_id: VALID_MASTER_ID,
          merchant_id: 'm_1',
          price_current: 24_000_000,
          availability: 'in_stock',
          origin: 'crawl',
        },
      ],
    ],
    [
      'merchants',
      [
        { id: 'm_1', name: 'ShopDunk', platform: 'shopdunk', is_official: true },
        { id: '__proto__', name: 'PollutedShop', is_official: false },
      ],
    ],
    [
      'price_history',
      [
        {
          id: 1,
          product_id: 'offer_valid',
          price: Number.POSITIVE_INFINITY,
          recorded_at: '2026-11-10T00:00:00.000Z',
          origin: 'crawl',
        },
        {
          id: 2,
          product_id: 'offer_valid',
          price: 25_000_000,
          recorded_at: '2026-11-10T00:00:00.000Z',
          origin: 'crawl',
        },
      ],
    ],
  ]);

  const updates: Array<{ id: string; payload: Record<string, unknown> }> = [];
  const throwingErr = {};
  withThrowingGetter(throwingErr, 'message');
  const classClientWithUpdateErr = new ClassPostgrestClient(rowsByTable, updates, throwingErr);

  await withPollutedPrototypes(
    {
      apply: true,
      limit: 1,
      sendEmail: async () => {
        throw new Error('polluted sendEmail must never be called');
      },
      fetchUnsubscribed: async () => {
        throw new Error('polluted fetchUnsubscribed must never be called');
      },
      is_active: true,
      target_price: 99_999_999,
      archived_at: '2026-01-01T00:00:00.000Z',
      error: { message: 'polluted error must be ignored' },
    },
    { 0: { id: 'polluted' } },
    async () => {
      // Dry-run ignores polluted Object.prototype.apply and Object.prototype.error.
      const drySummary = await runPriceAlertsDigest(
        classClientWithUpdateErr as unknown as RateSupabaseClient,
        { now }
      );
      assert.equal(drySummary.mode, 'dry-run');
      assert.equal(drySummary.apply, false);
      assert.equal(drySummary.scannedAlerts, 4);
      assert.equal(drySummary.skippedInactiveOrInvalid, 3);
      assert.equal(drySummary.eligibleAlerts, 1);
      assert.equal(drySummary.plannedAlerts, 1);
      assert.equal(drySummary.emailsSent, 0);
      assert.equal(drySummary.candidates[0]?.alertId, VALID_ALERT_ID);
      assert.equal(drySummary.candidates[0]?.bestPrice, 24_000_000);
      assert.equal(drySummary.candidates[0]?.isAllTimeLow90d, true);

      // Apply mode survives throwing getter on DB update error.message and records dbUpdatesFailed.
      let sendCalled = 0;
      const applyErrSummary = await runPriceAlertsDigest(
        classClientWithUpdateErr as unknown as RateSupabaseClient,
        {
          apply: true,
          now,
          unsubscribeSecret: TEST_SIGNING_SECRET,
          resendApiKey: TEST_RESEND_CRED,
          fromEmail: 'Rate.vn <alerts@rate.vn>',
          sendEmail: async () => {
            sendCalled += 1;
            return { id: 're_guard_1', status: 200 };
          },
        }
      );
      assert.equal(sendCalled, 1);
      assert.equal(applyErrSummary.emailsSent, 1);
      assert.equal(applyErrSummary.dbUpdatesFailed, 1);
      assert.equal(applyErrSummary.dbUpdatesSucceeded, 0);
      assert.equal(updates.length, 1);
    }
  );

  // Clean class-based update succeeds under clean response.
  const okUpdates: Array<{ id: string; payload: Record<string, unknown> }> = [];
  const okClient = new ClassPostgrestClient(rowsByTable, okUpdates);
  const okSummary = await runPriceAlertsDigest(okClient as unknown as RateSupabaseClient, {
    apply: true,
    now,
    unsubscribeSecret: TEST_SIGNING_SECRET,
    resendApiKey: TEST_RESEND_CRED,
    fromEmail: 'Rate.vn <alerts@rate.vn>',
    sendEmail: async () => ({ id: 're_guard_2', status: 200 }),
  });
  assert.equal(okSummary.emailsSent, 1);
  assert.equal(okSummary.dbUpdatesSucceeded, 1);
  assert.equal(okSummary.dbUpdatesFailed, 0);
  assert.equal(okUpdates.length, 1);
});

test('runPriceAlertsDigestCli guards runners/env/workerClient/summary and supports class-based WorkerRateClient', async () => {
  for (const badRunners of [null, [], new Date(), new Map()]) {
    await assert.rejects(
      runPriceAlertsDigestCli(['--dry-run'], badRunners as never),
      /CLI runners must be a plain object/
    );
  }
  for (const badEnv of [null, [], new Date(), new Map()]) {
    await assert.rejects(
      runPriceAlertsDigestCli(['--dry-run'], { env: badEnv as unknown as NodeJS.ProcessEnv }),
      /CLI runners\.env must be a plain object/
    );
  }

  const throwingRunners = {};
  withThrowingGetter(throwingRunners, 'getClient');
  await assert.rejects(
    runPriceAlertsDigestCli(['--dry-run'], throwingRunners as never),
    /runners\.getClient must be a plain data property/
  );

  const classWorker = new ClassPostgrestClient(new Map(), []);
  let receivedHostSeen = false;

  await withPollutedPrototypes(
    {
      RATE_SITE_ORIGIN: 'http://evil.example',
      RATE_ALERT_UNSUBSCRIBE_SECRET: 'evil_secret_that_is_over_32_bytes_long',
      getClient: async () => {
        throw new Error('polluted getClient must never run');
      },
      runDigest: async () => {
        throw new Error('polluted runDigest must never run');
      },
      signOut: async () => {
        throw new Error('polluted signOut must never run');
      },
      emailsFailed: 99,
      dbUpdatesFailed: 99,
    },
    {},
    async () => {
      const summary = await runPriceAlertsDigestCli(['--dry-run', '--limit=5'], {
        env: {},
        getClient: async () => classWorker as unknown as WorkerRateClient,
        runDigest: async (client, opts): Promise<PriceAlertsDigestSummary> => {
          receivedHostSeen =
            (client as unknown as ClassPostgrestClient).host === 'class-mock.supabase.co';
          const originUrl = new URL(opts.siteOrigin ?? '');
          assert.equal(originUrl.protocol, 'https:');
          assert.equal(originUrl.hostname, 'rate.vn');
          assert.equal(opts.apply, false);
          assert.equal(opts.limit, 5);
          return {
            mode: 'dry-run',
            apply: false,
            limit: 5,
            scannedAlerts: 0,
            skippedInactiveOrInvalid: 0,
            skippedCooldown: 0,
            skippedUnpublishedOrNoOffer: 0,
            skippedAboveTarget: 0,
            skippedUnsubscribed: 0,
            eligibleAlerts: 0,
            plannedAlerts: 0,
            emailsSent: 0,
            emailsFailed: 0,
            dbUpdatesSucceeded: 0,
            dbUpdatesFailed: 0,
            atl90dCount: 0,
            candidates: [],
          };
        },
      });
      assert.equal(receivedHostSeen, true);
      assert.equal(summary.limit, 5);
      assert.equal(classWorker.signOutCalls, 1);
    }
  );
});
