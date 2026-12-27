import { AsyncLocalStorage } from 'node:async_hooks';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChainBranchesPayload } from '@repo/shared-data/rules';
import { createHoleWatch } from '@/lib/__tests__/sparse-guard';
import { withQuietConsole } from '@/lib/__tests__/quiet-console';
import {
  handleChainBranchesGet,
  parseChainBranchesQueryParams,
} from '../chain-branches-api';
import {
  callObservationRpc,
  isJsonRequest,
  isWebPageOrigin,
  observationHeaders,
  observationOptions,
  observationResponse,
  rpcFailureResponse,
  type LooseRpcClient,
  type ObservationRpcError,
} from '../extension-observations';
import {
  canonicalizeCacheParams,
  categoryCacheTag,
  isSafeRevalidationPath,
  productCacheTag,
  resolveRevalidationTargets,
  withRateDataCache,
  type RateDataCacheOptions,
  type RevalidationTargetsInput,
} from '../cache-tags';
import {
  masterReviewCacheTags,
  revalidateSubmittedReview,
  type RevalidateSubmittedReviewOptions,
  type ReviewRevalidationDeps,
} from '../review-revalidation';

Object.assign(globalThis, { AsyncLocalStorage });

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://stub.supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon-test-key';

const CHAIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MASTER_ID = '11111111-1111-4111-8111-111111110001';
const SIBLING_ID = '11111111-1111-4111-8111-111111110002';
const ITEM_ID = '22222222-2222-4222-8222-222222220002';

function makeRevokedProxy(): Record<string, unknown> {
  const { proxy, revoke } = Proxy.revocable<Record<string, unknown>>({}, {});
  revoke();
  return proxy;
}

function makeRevokedArrayProxy(): unknown[] {
  const { proxy, revoke } = Proxy.revocable<unknown[]>([], {});
  revoke();
  return proxy;
}

function withThrowingGetter<T extends object>(target: T, key: string): T {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.enumerable = true;
  desc.configurable = true;
  desc.get = () => {
    throw new Error(`Throwing getter accessed for ${key}`);
  };
  Object.defineProperty(target, key, desc);
  return target;
}

function hasLoneSurrogate(str: string): boolean {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

test('chain-branches-api: revoked Proxies, throwing getters, -0/overflow, and lone surrogates', async () => {
  await withQuietConsole(async () => {
    const revoked = makeRevokedProxy();

    // 1. Revoked Proxy as query input returns defaults cleanly.
    const fromRevoked = parseChainBranchesQueryParams(revoked);
    assert.equal(fromRevoked.ok, true);
    if (fromRevoked.ok) {
      assert.equal(fromRevoked.params.limit, 24);
      assert.equal(Object.is(fromRevoked.params.offset, 0), true);
    }

    // 2. Throwing getters on query input are ignored safely.
    const throwingQuery: Record<string, unknown> = { limit: '12', offset: -0 };
    withThrowingGetter(throwingQuery, 'province');
    withThrowingGetter(throwingQuery, 'district');
    withThrowingGetter(throwingQuery, 'sort');
    const parsedThrowing = parseChainBranchesQueryParams(throwingQuery);
    assert.equal(parsedThrowing.ok, true);
    if (parsedThrowing.ok) {
      assert.equal(parsedThrowing.params.limit, 12);
      assert.equal(Object.is(parsedThrowing.params.offset, 0), true);
    }

    // 3. Lone surrogates and oversized strings in query params are rejected.
    assert.equal(
      parseChainBranchesQueryParams({ province: 'ha-noi\uD800' }).ok,
      false
    );
    assert.equal(
      parseChainBranchesQueryParams({ district: 'quan-1\uDC00' }).ok,
      false
    );
    assert.equal(
      parseChainBranchesQueryParams({ sort: 'rating_desc\uD800' }).ok,
      false
    );
    assert.equal(
      parseChainBranchesQueryParams({ province: 'a'.repeat(300) }).ok,
      false
    );

    // 4. Revoked Proxies as request, context, deps, resolved chain, payload, or thrown error.
    const revokedReqRes = await handleChainBranchesGet(
      revoked as unknown as Request,
      { params: Promise.resolve({ slug: 'highlands-coffee' }) }
    );
    assert.equal(revokedReqRes.status, 400);

    const revokedCtxRes = await handleChainBranchesGet(
      new Request(
        'https://rate.vn/api/v1/rate/chains/highlands-coffee/branches'
      ),
      revoked as unknown as { params: Promise<{ slug: string }> }
    );
    assert.equal(revokedCtxRes.status, 400);

    const loneSurrogateSlugRes = await handleChainBranchesGet(
      new Request(
        'https://rate.vn/api/v1/rate/chains/highlands-coffee/branches'
      ),
      { params: Promise.resolve({ slug: 'highlands\uD800' }) }
    );
    assert.equal(loneSurrogateSlugRes.status, 400);

    // Resolving a revoked Proxy through `await` rejects on `.then` lookup;
    // handleChainBranchesGet must catch it cleanly and return 500.
    const revokedChainRes = await handleChainBranchesGet(
      new Request(
        'https://rate.vn/api/v1/rate/chains/highlands-coffee/branches'
      ),
      { params: Promise.resolve({ slug: 'highlands-coffee' }) },
      { resolveChain: async () => revoked as never }
    );
    assert.equal(revokedChainRes.status, 500);

    const revokedPayloadRes = await handleChainBranchesGet(
      new Request(
        'https://rate.vn/api/v1/rate/chains/highlands-coffee/branches?limit=10&offset=0'
      ),
      { params: Promise.resolve({ slug: 'highlands-coffee' }) },
      {
        resolveChain: async () => ({
          id: CHAIN_ID,
          slug: 'highlands-coffee',
          name: 'Highlands Coffee',
          categorySlug: 'chains',
        }),
        readBranches: async () =>
          ({
            total: 1,
            filtered_total: 1,
            limit: 10,
            offset: 0,
            provinces: revoked,
            districts: revoked,
            branches: revoked,
          }) as unknown as ChainBranchesPayload,
      }
    );
    assert.equal(revokedPayloadRes.status, 200);
    const revokedPayloadBody = (await revokedPayloadRes.json()) as {
      data: { provinces: unknown[]; districts: unknown[]; branches: unknown[] };
    };
    assert.deepEqual(revokedPayloadBody.data.provinces, []);
    assert.deepEqual(revokedPayloadBody.data.districts, []);
    assert.deepEqual(revokedPayloadBody.data.branches, []);

    const revokedErrRes = await handleChainBranchesGet(
      new Request(
        'https://rate.vn/api/v1/rate/chains/highlands-coffee/branches'
      ),
      { params: Promise.resolve({ slug: 'highlands-coffee' }) },
      {
        resolveChain: async () => {
          throw revoked;
        },
      }
    );
    assert.equal(revokedErrRes.status, 500);

    // 5. Error subclass with throwing code/status/message getters never crashes catch block.
    class HostileError extends Error {
      get code(): string {
        throw new Error('boom code');
      }
      get status(): number {
        throw new Error('boom status');
      }
      override get message(): string {
        throw new Error('boom message');
      }
    }
    const hostileErrRes = await handleChainBranchesGet(
      new Request(
        'https://rate.vn/api/v1/rate/chains/highlands-coffee/branches'
      ),
      { params: Promise.resolve({ slug: 'highlands-coffee' }) },
      {
        resolveChain: async () => {
          throw new HostileError();
        },
      }
    );
    assert.equal(hostileErrRes.status, 500);

    // 6. Throwing getters & -0/overflow numbers in payload and branch rows.
    const branchWithTrap: Record<string, unknown> = {
      item_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
      slug: 'branch-1',
      name: 'Branch \uD800 One',
      category_slug: 'cafes',
      price_min: -0,
    };
    withThrowingGetter(branchWithTrap, 'address');

    const payloadWithTraps: Record<string, unknown> = {
      total: -0,
      filtered_total: Number.MAX_SAFE_INTEGER + 1000,
      limit: Number.POSITIVE_INFINITY,
      offset: -0,
      provinces: [withThrowingGetter({ code: 'ho-chi-minh', count: 1 }, 'bad')],
      districts: [],
      branches: [branchWithTrap],
    };
    withThrowingGetter(payloadWithTraps, 'extra_trap');

    const trappedRes = await handleChainBranchesGet(
      new Request(
        'https://rate.vn/api/v1/rate/chains/highlands-coffee/branches?limit=15&offset=0'
      ),
      { params: Promise.resolve({ slug: 'highlands-coffee' }) },
      {
        resolveChain: async () => ({
          id: CHAIN_ID,
          slug: 'highlands-coffee',
          name: 'Highlands Coffee',
          categorySlug: 'chains',
        }),
        readBranches: async () =>
          payloadWithTraps as unknown as ChainBranchesPayload,
      }
    );
    assert.equal(trappedRes.status, 200);
    const trappedBody = (await trappedRes.json()) as {
      data: {
        total: number;
        filtered_total: number;
        limit: number;
        offset: number;
        branches: Array<{ display_name: string }>;
      };
    };
    assert.equal(Object.is(trappedBody.data.total, 0), true);
    assert.equal(trappedBody.data.filtered_total, 1);
    assert.equal(trappedBody.data.limit, 15);
    assert.equal(Object.is(trappedBody.data.offset, 0), true);
    assert.equal(
      hasLoneSurrogate(trappedBody.data.branches[0]?.display_name ?? ''),
      false
    );
  });
});

test('chain-branches-api: sparse arrays never probe holes', async () => {
  const holeWatch = createHoleWatch();
  const sparseBranches = new Array<unknown>(10_000_000);
  sparseBranches[9_999_999] = {
    item_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
    slug: 'tail-branch',
    name: 'Tail Branch',
    category_slug: 'cafes',
  };
  const sparseProvinces = new Array<unknown>(10_000_000);
  sparseProvinces[9_999_999] = { code: 'ho-chi-minh', count: 1 };
  const sparseDistricts = new Array<unknown>(10_000_000);
  sparseDistricts[9_999_999] = {
    code: 'quan-1',
    province_code: 'ho-chi-minh',
    count: 1,
  };

  const res = await handleChainBranchesGet(
    new Request('https://rate.vn/api/v1/rate/chains/highlands-coffee/branches'),
    { params: Promise.resolve({ slug: 'highlands-coffee' }) },
    {
      resolveChain: async () => ({
        id: CHAIN_ID,
        slug: 'highlands-coffee',
        name: 'Highlands Coffee',
        categorySlug: 'chains',
      }),
      readBranches: async () =>
        ({
          total: 1,
          filtered_total: 1,
          limit: 24,
          offset: 0,
          provinces: holeWatch.track(sparseProvinces),
          districts: holeWatch.track(sparseDistricts),
          branches: holeWatch.track(sparseBranches),
        }) as unknown as ChainBranchesPayload,
    }
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    data: { branches: Array<{ slug: string }> };
  };
  assert.deepEqual(
    body.data.branches.map((b) => b.slug),
    ['tail-branch']
  );
  holeWatch.assertNoHoleScan();
});

test('extension-observations: revoked Proxies, throwing getters, sparse arrays, -0, and UTF-16 truncation', async () => {
  await withQuietConsole(async () => {
    const revoked = makeRevokedProxy();
    const revokedArr = makeRevokedArrayProxy();

    // 1. Revoked Proxy inputs never throw.
    assert.equal(isWebPageOrigin(revoked as unknown as Request), false);
    assert.equal(isJsonRequest(revoked as unknown as Request), false);
    const revHeaders = observationHeaders(
      revoked as unknown as Request,
      revoked
    );
    assert.equal(revHeaders['Cache-Control'], 'no-store');
    assert.equal(revHeaders['Access-Control-Allow-Origin'], undefined);

    const revResp = observationResponse(
      revoked as unknown as Request,
      Number.NaN,
      revoked,
      revoked
    );
    assert.equal(revResp.status, 500);
    assert.deepEqual(await revResp.json(), { ok: false });

    const revRpcArgs = await callObservationRpc(
      'register_extension_submitter',
      revoked,
      revoked as unknown as LooseRpcClient
    );
    assert.equal(revRpcArgs.error?.code, 'INVALID_RPC_PARAMS');

    const revRpcClient = await callObservationRpc(
      'register_extension_submitter',
      undefined,
      revoked as unknown as LooseRpcClient
    );
    assert.equal(revRpcClient.error?.code, 'INVALID_RPC_CLIENT');

    const revFailure = rpcFailureResponse(
      revoked as unknown as Request,
      revoked as unknown as ObservationRpcError
    );
    assert.equal(revFailure.status, 502);

    const revOptions = observationOptions(revoked as unknown as Request);
    assert.equal(revOptions.status === 404 || revOptions.status === 204, true);

    // 2. Throwing getters & lone surrogates in headers.
    const extraWithTrap: Record<string, unknown> = {
      'X-Good': 'ok',
      'X-Lone': 'bad\uD800val',
      'X-Long': 'a'.repeat(3000),
    };
    withThrowingGetter(extraWithTrap, 'X-Boom');
    const safeHeaders = observationHeaders(null, extraWithTrap);
    assert.equal(safeHeaders['X-Good'], 'ok');
    assert.equal(safeHeaders['X-Lone'], undefined);
    assert.equal(safeHeaders['X-Long'], undefined);
    assert.equal(safeHeaders['X-Boom'], undefined);

    // 3. Sparse array hole-watch + -0/NaN/Infinity + throwing getters + surrogate-pair-safe error truncation.
    const holeWatch = createHoleWatch();
    const sparseInput = new Array<unknown>(10_000_000);
    sparseInput[9_999_999] = 'tail';
    const sparseOutput = new Array<unknown>(10_000_000);
    sparseOutput[9_999_999] = -0;

    let capturedArgs: Record<string, unknown> | undefined;
    const paramsWithTrap: Record<string, unknown> = {
      items: holeWatch.track(sparseInput),
      zero: -0,
      nanVal: Number.NaN,
      infVal: Number.POSITIVE_INFINITY,
      text: 'hi\uD800there',
      revokedList: revokedArr,
    };
    withThrowingGetter(paramsWithTrap, 'boom');

    const rpcRes = await callObservationRpc(
      'submit_extension_observation',
      paramsWithTrap,
      {
        async rpc(_fn, args) {
          capturedArgs = args;
          return {
            data: { rows: holeWatch.track(sparseOutput) },
            error: null,
          };
        },
      }
    );
    assert.equal(rpcRes.error, null);
    assert.deepEqual(capturedArgs?.items, ['tail']);
    assert.equal(Object.is(capturedArgs?.zero, 0), true);
    assert.equal(capturedArgs?.nanVal, null);
    assert.equal(capturedArgs?.infVal, null);
    assert.equal(capturedArgs?.text, 'hithere');
    assert.equal(
      Object.is((rpcRes.data as { rows: number[] }).rows[0], 0),
      true
    );
    holeWatch.assertNoHoleScan();

    // 4. Surrogate-pair-safe truncation on valid error status & -0 rejection.
    const emoji = '\uD83D\uDE00';
    const errWithBoundaryEmoji: Record<string, unknown> = {
      code: `${'a'.repeat(63)}${emoji}`,
      message: `${'b'.repeat(499)}${emoji}`,
      details: `${'c'.repeat(255)}${emoji}`,
      hint: `${'d'.repeat(255)}${emoji}`,
      status: 400,
    };
    withThrowingGetter(errWithBoundaryEmoji, 'extra');
    const errRes = await callObservationRpc(
      'register_extension_submitter',
      undefined,
      {
        async rpc() {
          return {
            data: null,
            error: errWithBoundaryEmoji as ObservationRpcError,
          };
        },
      }
    );
    assert.ok(errRes.error);
    assert.equal(hasLoneSurrogate(errRes.error.code ?? ''), false);
    assert.equal(errRes.error.code?.length, 63);
    assert.equal(hasLoneSurrogate(errRes.error.message ?? ''), false);
    assert.equal(errRes.error.message?.length, 499);
    assert.equal(hasLoneSurrogate(errRes.error.details ?? ''), false);
    assert.equal(errRes.error.details?.length, 255);
    assert.equal(hasLoneSurrogate(errRes.error.hint ?? ''), false);
    assert.equal(errRes.error.hint?.length, 255);
    assert.equal(errRes.error.status, 400);

    const negZeroErrRes = await callObservationRpc(
      'register_extension_submitter',
      undefined,
      {
        async rpc() {
          return {
            data: null,
            error: {
              code: '22023',
              details: 'price_vnd',
              status: -0,
            },
          };
        },
      }
    );
    assert.equal(negZeroErrRes.data, null);
    assert.equal(negZeroErrRes.error?.code, 'INVALID_RPC_ERROR');
  });
});

test('cache-tags: revoked Proxies, throwing getters, sparse arrays, UTF-16 truncation, and safe error handling', async () => {
  const revoked = makeRevokedProxy();
  const revokedArr = makeRevokedArrayProxy();

  // 1. Revoked Proxies never throw.
  assert.equal(
    canonicalizeCacheParams(revoked, 0, revoked as unknown as WeakSet<object>),
    '{}'
  );
  assert.deepEqual(
    resolveRevalidationTargets(revoked as unknown as RevalidationTargetsInput),
    { tags: [], paths: [] }
  );

  // 2. Throwing getters on objects and arrays are skipped cleanly.
  const objWithTrap: Record<string, unknown> = { ok: 1, negZero: -0 };
  withThrowingGetter(objWithTrap, 'trap');
  assert.equal(canonicalizeCacheParams(objWithTrap), '{"negZero":0,"ok":1}');

  // 3. Sparse-array hole-watch assertions across canonicalizeCacheParams, resolveRevalidationTargets, withRateDataCache.
  const holeWatch = createHoleWatch();
  const sparseParams = new Array<unknown>(10_000_000);
  sparseParams[2] = 'present';
  const canonSparse = canonicalizeCacheParams(holeWatch.track(sparseParams));
  assert.equal(canonSparse.startsWith('[null,null,"present",null'), true);

  const sparseTags = new Array<string>(10_000_000);
  sparseTags[9_999_999] = 'rate:deals';
  const sparseSlugs = new Array<string>(10_000_000);
  sparseSlugs[9_999_999] = 'iphone-16';
  const sparsePaths = new Array<string>(10_000_000);
  sparsePaths[9_999_999] = '/smartphones/iphone-16';

  const resolved = resolveRevalidationTargets({
    tags: holeWatch.track(sparseTags),
    slugs: holeWatch.track(sparseSlugs),
    paths: holeWatch.track(sparsePaths),
  });
  assert.equal(resolved.tags.includes('rate:deals'), true);
  assert.equal(resolved.tags.includes('rate:product:iphone-16'), true);
  assert.deepEqual(resolved.paths, ['/smartphones/iphone-16']);

  const sparseKeys = new Array<string>(10_000_000);
  sparseKeys[9_999_999] = 'k1';
  const wrappedSparse = withRateDataCache(
    async () => 'ok',
    holeWatch.track(sparseKeys),
    {
      revalidate: Number.POSITIVE_INFINITY,
      tags: holeWatch.track(sparseTags),
    }
  );
  assert.equal(await wrappedSparse(), 'ok');
  holeWatch.assertNoHoleScan();

  // 4. UTF-16 surrogate-pair-safe truncation & lone-surrogate healing/rejection.
  const emoji = '\uD83D\uDE00';
  const pTag = productCacheTag(`${'a'.repeat(119)}${emoji}`);
  assert.equal(hasLoneSurrogate(pTag), false);
  assert.equal(pTag, `rate:product:${'a'.repeat(119)}`);

  const cTag = categoryCacheTag(`${'b'.repeat(59)}${emoji}`);
  assert.equal(hasLoneSurrogate(cTag), false);
  assert.equal(cTag, `rate:category:${'b'.repeat(59)}`);

  const canonStr = canonicalizeCacheParams(`${'x'.repeat(499)}${emoji}`);
  assert.equal(hasLoneSurrogate(canonStr), false);
  assert.equal(canonStr, JSON.stringify('x'.repeat(499)));

  const healedStr = canonicalizeCacheParams('good\uD800bad\uDC00end');
  assert.equal(hasLoneSurrogate(healedStr), false);
  assert.equal(healedStr, '"goodbadend"');

  assert.equal(isSafeRevalidationPath('/smartphones/\uD800bad'), false);
  assert.equal(isSafeRevalidationPath('/smartphones/\uDC00bad'), false);

  // 5. withRateDataCache handles revoked Proxies as keyParts/options and Object.create(null) thrown errors.
  const wrappedNullThrow = withRateDataCache(
    async () => {
      throw Object.create(null);
    },
    revokedArr as unknown as string[],
    revoked as unknown as RateDataCacheOptions
  );
  await assert.rejects(wrappedNullThrow(), (err: unknown) => {
    assert.equal(typeof err, 'object');
    return true;
  });
});

test('review-revalidation: revoked Proxies, throwing getters, sparse arrays, and UTF-16 safety', async () => {
  const revoked = makeRevokedProxy();

  // 1. Revoked Proxy inputs never throw.
  assert.deepEqual(
    await masterReviewCacheTags(
      revoked as unknown as Parameters<typeof masterReviewCacheTags>[0],
      MASTER_ID,
      revoked as unknown as ReviewRevalidationDeps,
      revoked as unknown as ReviewRevalidationDeps
    ),
    [`rate:reviews:${MASTER_ID}`]
  );

  assert.deepEqual(
    await revalidateSubmittedReview(
      revoked as unknown as Parameters<typeof revalidateSubmittedReview>[0],
      'revoked-proxy-user',
      MASTER_ID,
      revoked as unknown as RevalidateSubmittedReviewOptions,
      null,
      revoked as unknown as RevalidateSubmittedReviewOptions
    ),
    [`rate:reviews:${MASTER_ID}`]
  );

  // 2. Sparse-array hole-watch + throwing getters on sibling rows.
  const holeWatch = createHoleWatch();
  const sparseSiblings = new Array<unknown>(10_000_000);
  const trappedSibling: Record<string, unknown> = {
    id: SIBLING_ID,
    slug: 'clean-sibling',
  };
  withThrowingGetter(trappedSibling, 'extra');
  sparseSiblings[9_999_999] = trappedSibling;

  const client = {
    from(table: string) {
      return {
        select() {
          return {
            eq(col: string) {
              return {
                maybeSingle: async () => {
                  if (table === 'master_products' && col === 'id') {
                    return {
                      data: { slug: 'master-slug', item_id: ITEM_ID },
                      error: null,
                    };
                  }
                  if (table === 'items') {
                    return { data: { slug: 'item-slug' }, error: null };
                  }
                  return { data: null, error: null };
                },
                then(
                  onfulfilled?: ((value: unknown) => unknown) | null,
                  onrejected?: ((reason: unknown) => unknown) | null
                ) {
                  return Promise.resolve({
                    data: holeWatch.track(sparseSiblings),
                    error: null,
                  }).then(onfulfilled ?? undefined, onrejected ?? undefined);
                },
              };
            },
          };
        },
      };
    },
  } as unknown as Parameters<typeof masterReviewCacheTags>[0];

  const flushed: string[] = [];
  const emoji = '\uD83D\uDE00';
  const tags = await revalidateSubmittedReview(
    client,
    `${'u'.repeat(127)}${emoji}\uD800`,
    MASTER_ID,
    (tag) => {
      flushed.push(tag);
    }
  );
  assert.equal(tags.includes(`rate:reviews:${MASTER_ID}`), true);
  assert.equal(tags.includes(`rate:reviews:${SIBLING_ID}`), true);
  assert.equal(tags.includes('rate:product:clean-sibling'), true);
  assert.deepEqual(flushed, tags);
  holeWatch.assertNoHoleScan();
});
