import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ImporterStructuredLogger,
  computeImporterAlgorithmMetadata,
  computeRetryDelayMs,
  createImporterLogger,
  errorDetail,
  redactSensitiveString,
  sanitizeAiGeneratedText,
  sanitizeImporterIdentifier,
  sanitizeLogMeta,
} from '../logger.js';
import {
  PAGE_ROWS,
  fetchAllPages,
  fetchByKey,
  parseShopeeEnqueueUrl,
  parseStrictMasterUuid,
  resolveBackfillSupabaseTarget,
} from '../paging.js';
import {
  findStaleItemRollups,
  parseItemRollupArgs,
  repairItemRollupsWith,
} from '../jobs/refresh-item-rollups.js';
import type { RateSupabaseClient } from '../types.js';

function makeRevokedObjectProxy(): Record<string, unknown> {
  const { proxy, revoke } = Proxy.revocable<Record<string, unknown>>({ a: 1 }, {});
  revoke();
  return proxy;
}

function makeRevokedArrayProxy(): unknown[] {
  const { proxy, revoke } = Proxy.revocable<unknown[]>(['x'], {});
  revoke();
  return proxy;
}

function makeSparseHoleWatcher<T>(
  sparseIndex: number,
  value: T
): {
  proxy: T[];
  getProbedHoles: () => string[];
} {
  const arr: T[] = [];
  arr[sparseIndex] = value;
  const probedHoles: string[] = [];
  const isHoleProp = (prop: PropertyKey): prop is string =>
    typeof prop === 'string' && /^(?:0|[1-9]\d*)$/.test(prop) && Number(prop) !== sparseIndex;

  const proxy = new Proxy(arr, {
    get(target, prop, receiver) {
      if (isHoleProp(prop)) probedHoles.push(`get:${prop}`);
      return Reflect.get(target, prop, receiver);
    },
    has(target, prop) {
      if (isHoleProp(prop)) probedHoles.push(`has:${prop}`);
      return Reflect.has(target, prop);
    },
    getOwnPropertyDescriptor(target, prop) {
      if (isHoleProp(prop)) probedHoles.push(`desc:${prop}`);
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  return { proxy, getProbedHoles: () => probedHoles };
}

test('logger.ts survives revoked Proxy objects and arrays across all exported functions', () => {
  const revokedObj = makeRevokedObjectProxy();
  const revokedArr = makeRevokedArrayProxy();

  assert.equal(sanitizeImporterIdentifier(revokedObj), '');
  assert.equal(sanitizeImporterIdentifier(revokedArr), '');

  const metaFromRevokedObj = computeImporterAlgorithmMetadata('algo', '1.0.0', revokedObj);
  const metaFromRevokedArr = computeImporterAlgorithmMetadata(
    'algo',
    '1.0.0',
    revokedArr as unknown as Record<string, unknown>
  );
  assert.equal(metaFromRevokedObj.algo, 'algo');
  assert.equal(metaFromRevokedObj.paramsHash, metaFromRevokedArr.paramsHash);

  assert.equal(errorDetail(revokedObj), ': unknown error');
  assert.equal(errorDetail(revokedArr), ': unknown error');

  assert.equal(sanitizeAiGeneratedText(revokedObj), '');
  assert.equal(redactSensitiveString(revokedObj), '');

  assert.equal(sanitizeLogMeta(revokedObj), '[NonPlainObject]');
  assert.equal(sanitizeLogMeta(revokedArr), '[NonPlainObject]');
  assert.deepEqual(sanitizeLogMeta({ nestedObj: revokedObj, nestedArr: revokedArr }), {
    nestedObj: '[NonPlainObject]',
    nestedArr: '[NonPlainObject]',
  });

  const loggerFromRevoked = new ImporterStructuredLogger(
    revokedObj as unknown as { component: string }
  );
  const childFromRevoked = loggerFromRevoked.child(revokedObj as unknown as { component: string });
  const entry = childFromRevoked.formatEntry('info', 'test.event', 'hello', revokedObj);
  assert.equal(entry.component, 'Importer');
  assert.equal(entry.meta, undefined);

  const created = createImporterLogger(
    'Worker',
    revokedObj as unknown as { runId?: string | null }
  );
  const createdEntry = created.formatEntry('warn', 'test.warn', 'msg', revokedArr as never);
  assert.equal(createdEntry.component, 'Worker');
  assert.equal(createdEntry.meta, undefined);
});

test('logger.ts iterates sparse [1e7] arrays without probing holes', () => {
  const watcherMeta = makeSparseHoleWatcher<unknown>(10_000_000, 'sparse-hit');
  const sanitized = sanitizeLogMeta({ items: watcherMeta.proxy }) as { items: unknown[] };
  assert.deepEqual(watcherMeta.getProbedHoles(), []);
  assert.deepEqual(sanitized.items, ['sparse-hit']);

  const watcherAlgo = makeSparseHoleWatcher<unknown>(10_000_000, 'algo-hit');
  const res = computeImporterAlgorithmMetadata('score', '1.0.0', { items: watcherAlgo.proxy });
  assert.deepEqual(watcherAlgo.getProbedHoles(), []);
  const denseRes = computeImporterAlgorithmMetadata('score', '1.0.0', { items: ['algo-hit'] });
  assert.equal(res.paramsHash, denseRes.paramsHash);
});

test('logger.ts heals lone surrogates, truncates surrogate pairs safely, normalizes -0, and redacts secret edge cases', () => {
  const loneHigh = '\uD800';
  const loneLow = '\uDC00';
  const emoji = '\uD83D\uDE80';

  const id = sanitizeImporterIdentifier(`abc${emoji}`, 4);
  assert.equal(id, 'abc');
  assert.equal(sanitizeImporterIdentifier(`id${loneHigh}x`), 'id\uFFFDx');

  const redactedShort = redactSensitiveString(`prefix ${loneHigh} mid ${loneLow} suffix`);
  assert.equal(redactedShort.includes(loneHigh), false);
  assert.equal(redactedShort.includes(loneLow), false);
  assert.equal(redactedShort, 'prefix \uFFFD mid \uFFFD suffix');

  assert.equal(
    redactSensitiveString('socks5://alice:s3cr3t@proxy.example.com:1080'),
    'socks5://u***:p***@proxy.example.com:1080'
  );
  assert.equal(
    redactSensitiveString('postgres://dbuser:dbpass@db.example.com:5432/app'),
    'postgres://u***:p***@db.example.com:5432/app'
  );
  assert.equal(
    redactSensitiveString('Authorization: Basic dXNlcjpwYXNzMTIzNDU='),
    'Authorization: Basic [REDACTED]'
  );
  assert.equal(
    redactSensitiveString(
      'https://api.example.com/cb?refresh_token=rt_secret&client_secret=cs_123'
    ),
    'https://api.example.com/cb?refresh_token=[REDACTED]&client_secret=[REDACTED]'
  );

  assert.equal(errorDetail({ message: `bad${loneHigh}`, code: -0 }), ': bad\uFFFD (code 0)');
  assert.equal(Object.is(sanitizeLogMeta(-0), 0), true);
  assert.equal(sanitizeLogMeta('ok', Number.NaN), 'ok');
  assert.equal(sanitizeLogMeta('ok', -5), 'ok');
  assert.equal(
    Object.is(
      computeRetryDelayMs(0, 1, 1, () => -0),
      -0
    ),
    false
  );

  const prevDesc = Object.getOwnPropertyDescriptor(Object.prototype, 'hostileSetterKey');
  let setterTriggered = false;
  Object.defineProperty(Object.prototype, 'hostileSetterKey', {
    configurable: true,
    set() {
      setterTriggered = true;
      throw new Error('prototype setter invoked');
    },
  });
  try {
    const out = sanitizeLogMeta({ hostileSetterKey: 'safe-value' }) as Record<string, unknown>;
    assert.equal(setterTriggered, false);
    assert.equal(out.hostileSetterKey, 'safe-value');
  } finally {
    if (prevDesc) {
      Object.defineProperty(Object.prototype, 'hostileSetterKey', prevDesc);
    } else {
      Reflect.deleteProperty(Object.prototype, 'hostileSetterKey');
    }
  }
});

test('paging.ts survives revoked Proxy inputs and sparse [1e7] arrays without probing holes', async () => {
  const revokedObj = makeRevokedObjectProxy();
  const revokedArr = makeRevokedArrayProxy();

  assert.throws(
    () => parseStrictMasterUuid(revokedObj, revokedObj as unknown as string),
    /^Error: --master must be a valid UUID\.$/
  );
  assert.equal(
    parseShopeeEnqueueUrl(
      'https://shopee.vn/product/88201679/27110898667',
      revokedObj as unknown as { maxLength?: number }
    ),
    null
  );
  assert.equal(
    parseShopeeEnqueueUrl(
      'https://shopee.vn/product/88201679/27110898667',
      revokedArr as unknown as { maxLength?: number }
    ),
    null
  );
  assert.equal(parseShopeeEnqueueUrl(revokedObj as unknown as string), null);
  assert.throws(
    () => resolveBackfillSupabaseTarget(revokedObj as unknown as string),
    /Missing or malformed SUPABASE_URL/
  );

  // fetchAllPages with revoked Proxy response or data fails closed with sanitized messages (#5121).
  await assert.rejects(
    () => fetchAllPages('revoked_page', () => revokedObj as never),
    /^Error: revoked_page: PostgREST returned a malformed response envelope$/
  );
  await assert.rejects(
    () =>
      fetchAllPages('revoked_data', () =>
        Promise.resolve({ data: revokedArr as never, error: null })
      ),
    /^Error: revoked_data: PostgREST returned non-array data \(object\)$/
  );

  // fetchAllPages with sparse [1e7] array does not probe holes.
  const watcherAll = makeSparseHoleWatcher<{ id: string }>(10_000_000, { id: 'row-sparse' });
  let pageCalls = 0;
  const rowsAll = await fetchAllPages<{ id: string }>('sparse_all', () => {
    pageCalls += 1;
    if (pageCalls === 1) {
      return Promise.resolve({ data: watcherAll.proxy, error: null });
    }
    return Promise.resolve({ data: [], error: null });
  });
  assert.deepEqual(watcherAll.getProbedHoles(), []);
  assert.deepEqual(rowsAll, [{ id: 'row-sparse' }]);

  // fetchByKey with sparse [1e7] array does not probe holes and normalizes -0 cursor.
  const watcherKey = makeSparseHoleWatcher<{ id: number }>(10_000_000, { id: -0 });
  let keyCalls = 0;
  const seenGt: unknown[] = [];
  const keyClient = {
    from: () => {
      const builder = {
        select: () => builder,
        gt: (_col: string, val: unknown) => {
          seenGt.push(val);
          return builder;
        },
        order: () => builder,
        limit: (n: number) => {
          assert.equal(n, PAGE_ROWS);
          keyCalls += 1;
          return Promise.resolve({
            data: keyCalls === 1 ? watcherKey.proxy : [],
            error: null,
          });
        },
      };
      return builder;
    },
  };
  const keyRows = await fetchByKey<{ id: number }>(
    keyClient as unknown as RateSupabaseClient,
    'items',
    'id',
    'id',
    q => q,
    -0
  );
  assert.deepEqual(watcherKey.getProbedHoles(), []);
  assert.equal(keyRows.length, 1);
  assert.deepEqual(seenGt, ['0']);

  await assert.rejects(
    () => fetchByKey(revokedObj as unknown as RateSupabaseClient, 'items', 'id', 'id'),
    /method "from" is not available/
  );
  await assert.rejects(
    () => fetchByKey(keyClient as unknown as RateSupabaseClient, 'items\uD800', 'id', 'id'),
    /table must be a non-empty table name/
  );
});

test('paging.ts rejects SSRF, private-host, non-HTTPS remote, mismatched-port, and lone-surrogate URLs', () => {
  for (const ssrfUrl of [
    'https://169.254.169.254/latest/meta-data',
    'https://10.0.0.1:54321',
    'https://172.16.0.5:54321',
    'https://192.168.1.10:54321',
    'https://100.64.0.1:54321',
    'https://[::ffff:169.254.169.254]',
    'https://[fe80::1]:54321',
    'https://[fc00::1]:54321',
    'https://[fd12:3456::1]:54321',
    'https://metadata.google.internal',
    'https://db.internal:54321',
    'https://supabase.local:54321',
  ]) {
    assert.throws(
      () => resolveBackfillSupabaseTarget(ssrfUrl),
      /SUPABASE_URL is missing or has an invalid hostname\./,
      `must reject SSRF/private URL ${ssrfUrl}`
    );
  }

  assert.throws(
    () => resolveBackfillSupabaseTarget('http://example.supabase.co'),
    /must use https:\/\/ for non-loopback hosts/
  );
  assert.throws(
    () => resolveBackfillSupabaseTarget('https://example.supabase.co/\uD800'),
    /Missing or malformed SUPABASE_URL/
  );

  // Local loopback dev targets and remote HTTPS targets stay valid.
  assert.equal(resolveBackfillSupabaseTarget('http://localhost:54321').host, 'localhost:54321');
  assert.equal(resolveBackfillSupabaseTarget('http://127.0.0.1:54321').host, '127.0.0.1:54321');
  assert.equal(resolveBackfillSupabaseTarget('http://[::1]:54321').host, '[::1]:54321');
  assert.equal(
    resolveBackfillSupabaseTarget('https://example.supabase.co').host,
    'example.supabase.co'
  );

  // parseShopeeEnqueueUrl rejects mismatched scheme/port and lone surrogates.
  assert.equal(parseShopeeEnqueueUrl('https://shopee.vn:80/product/88201679/27110898667'), null);
  assert.equal(parseShopeeEnqueueUrl('http://shopee.vn:443/product/88201679/27110898667'), null);
  assert.equal(parseShopeeEnqueueUrl('https://shopee.vn/product/88201679/27110898667\uD800'), null);
});

test('refresh-item-rollups.ts survives revoked Proxy, sparse arrays without hole probes, lone surrogates, and -0', async () => {
  const revokedObj = makeRevokedObjectProxy();
  const revokedArr = makeRevokedArrayProxy();

  assert.throws(() => parseItemRollupArgs(revokedArr as unknown as string[]), /array/);
  assert.throws(() => parseItemRollupArgs(revokedObj as unknown as string[]), /array/);
  assert.throws(() => parseItemRollupArgs(['--expect', '1\uD800']), /invalid characters/);

  // Sparse argv fails closed without probing holes.
  const sparseArgv = makeSparseHoleWatcher<string>(100, '--apply');
  assert.throws(() => parseItemRollupArgs(sparseArgv.proxy), /sparse/);
  assert.deepEqual(sparseArgv.getProbedHoles(), []);

  // findStaleItemRollups handles sparse page arrays without probing holes and normalizes -0 / lone surrogates.
  const itemWatcher = makeSparseHoleWatcher<Record<string, unknown>>(100_000, {
    id: 'item-1',
    slug: 'phone-\uD800-slug',
    min_price: -0,
    max_price: Number.NaN,
    price_variant_count: Number.POSITIVE_INFINITY,
  });
  const variantWatcher = makeSparseHoleWatcher<Record<string, unknown>>(100_000, {
    id: 'var-1',
    item_id: 'item-1',
    min_price: 250,
    max_price: 500,
  });

  const sparseClient = {
    from(table: string) {
      const builder = {
        select: () => builder,
        eq: () => builder,
        gt: () => builder,
        not: () => builder,
        order: () => builder,
        range: () =>
          Promise.resolve({
            data: table === 'items' ? itemWatcher.proxy : variantWatcher.proxy,
            error: null,
          }),
      };
      return builder;
    },
    rpc: () => Promise.resolve({ error: null }),
  };

  const res = await findStaleItemRollups(sparseClient as unknown as RateSupabaseClient);
  assert.deepEqual(itemWatcher.getProbedHoles(), []);
  assert.deepEqual(variantWatcher.getProbedHoles(), []);
  assert.equal(res.scanned, 1);
  assert.equal(res.stale.length, 1);
  assert.equal(res.stale[0]!.slug, 'phone-\uFFFD-slug');
  assert.equal(Object.is(res.stale[0]!.stored.min, 0), true);
  assert.equal(res.stale[0]!.stored.max, 0);
  assert.equal(res.stale[0]!.stored.variants, 0);
  assert.deepEqual(res.stale[0]!.expected, { min: 250, max: 500, variants: 1 });

  await assert.rejects(
    () =>
      repairItemRollupsWith(
        sparseClient as unknown as RateSupabaseClient,
        revokedObj as unknown as { apply: boolean }
      ),
    /requires a plain args object/
  );
  await assert.rejects(
    () =>
      repairItemRollupsWith(revokedObj as unknown as RateSupabaseClient, {
        apply: false,
        expect: -0,
      }),
    /method "from" is not available/
  );
});
