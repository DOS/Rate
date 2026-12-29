import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sanitizeLoneSurrogates } from '@/lib/client-guards';
import { extractMcpPayloadFreshness } from '../agent-telemetry';
import { BoundedSlidingWindowRateLimiter } from '../api-handler';
import {
  executeBuyOrWaitAdvice,
  isBuyOrWaitTransientOutageError,
  type BuyOrWaitDataReaders,
} from '../buy-or-wait';
import {
  handleItemViewTelemetryPost,
  resetItemViewTelemetryStateForTests,
  type ItemViewRateSchemaClient,
} from '../item-view-telemetry';
import { sanitizeOpenApiValue } from '../openapi-route';
import { isValidReviewerSlug } from '../reviewer-profiles';
import { validateShoppingIntentCriteria } from '../shopping-intent';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(testDir, '../../../..');

const TARGET_FILES = [
  'src/server/rate/agent-telemetry.ts',
  'src/server/rate/buy-or-wait.ts',
  'src/server/rate/item-view-telemetry.ts',
  'src/server/rate/openapi-route.ts',
  'src/server/rate/reviewer-profiles.ts',
  'src/server/rate/shopping-intent.ts',
] as const;

const EXTENDED_UNSAFE_FILES = new Set<string>([
  'src/server/rate/item-view-telemetry.ts',
  'src/server/rate/shopping-intent.ts',
]);

const LOWER_UNSAFE_KEYS = ['__proto__', 'constructor', 'prototype'] as const;
const MIXED_UNSAFE_KEYS = ['__PROTO__', 'Constructor', 'Prototype'] as const;
const LONE_SURROGATE_UNSAFE_KEYS = [
  '__PRO\uD800TO__',
  'Con\uD800structor',
  'Proto\uDFFFtype',
  '__pro\uDC00to__',
  'cOn\uDBFFStRuCtOr',
  '\uD800__proto__',
  '__proto__\uDFFF',
  '\uDC00prototype\uDBFF',
] as const;

const PROTO_METHOD_MIXED_AND_SURROGATE = [
  'toString',
  'TOSTRING',
  'to\uD800String',
  'toLocaleString',
  'TOLOCALESTRING',
  'toLocale\uDFFFString',
  'valueOf',
  'VALUEOF',
  'Value\uDC00Of',
  'hasOwnProperty',
  'HASOWNPROPERTY',
  'has\uDBFFOwnProperty',
  'isPrototypeOf',
  'ISPROTOTYPEOF',
  'isProto\uD800typeOf',
  'propertyIsEnumerable',
  'PROPERTYISENUMERABLE',
  'propertyIs\uDFFFEnumerable',
] as const;

const ALL_CORE_UNSAFE_VARIANTS = [
  ...LOWER_UNSAFE_KEYS,
  ...MIXED_UNSAFE_KEYS,
  ...LONE_SURROGATE_UNSAFE_KEYS,
] as const;

const SAFE_KEYS = [
  'price_observed_at',
  'status',
  'itemId',
  'categorySlug',
  'apple',
  'iphone-16',
  '__PRO\uD800\uDC00TO__',
] as const;

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SAMPLE_ITEM_ID = '11111111-2222-4333-8444-555555556325';

function escapeLoneSurrogatesForJson(value: string): string {
  return value.replace(/[\uD800-\uDFFF]/g, (ch) => {
    return `\\u${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
  });
}

function extractUnsafeKeysSet(source: string, relPath: string): Set<string> {
  const match = source.match(
    /const\s+UNSAFE_KEYS\s*:\s*ReadonlySet<string>\s*=\s*new\s+Set\s*\(\s*\[([\s\S]*?)\]\s*\)/
  );
  assert.ok(match, `${relPath}: expected UNSAFE_KEYS set declaration`);
  const rawList = match[1];
  assert.ok(rawList !== undefined, `${relPath}: empty UNSAFE_KEYS body`);
  const entries: string[] = [];
  for (const m of rawList.matchAll(/'([^']+)'/g)) {
    if (m[1] !== undefined) entries.push(m[1]);
  }
  assert.ok(
    entries.length >= 3,
    `${relPath}: expected at least 3 entries in UNSAFE_KEYS`
  );
  return new Set(entries);
}

function extractIsUnsafeKeyFn(
  source: string,
  unsafeKeys: Set<string>,
  relPath: string
): (key: string) => boolean {
  const match = source.match(
    /function\s+isUnsafeKey\s*\(\s*key\s*:\s*string\s*\)\s*:\s*boolean\s*\{([\s\S]*?)\n\}/
  );
  assert.ok(match, `${relPath}: expected isUnsafeKey function declaration`);
  const body = match[1];
  assert.ok(body !== undefined, `${relPath}: empty isUnsafeKey body`);
  return new Function(
    'UNSAFE_KEYS',
    'sanitizeLoneSurrogates',
    `return function isUnsafeKey(key) {${body}};`
  )(unsafeKeys, sanitizeLoneSurrogates) as (key: string) => boolean;
}

function defineOwnProps(
  entries: ReadonlyArray<readonly [string, unknown]>
): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    Object.defineProperty(obj, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return obj;
}

describe('Surrogate-folded isUnsafeKey hardening across 6 server/rate modules (DOS/Rate#6325)', () => {
  it('folds sanitizeLoneSurrogates(key) inside canonical isUnsafeKey matching PR #6313', () => {
    for (const relPath of TARGET_FILES) {
      const absPath = path.join(webRoot, relPath);
      const source = fs.readFileSync(absPath, 'utf8');

      assert.match(
        source,
        /import\s*\{[\s\S]*?\bsanitizeLoneSurrogates\b[\s\S]*?\}\s*from\s*'@\/lib\/client-guards'/,
        `${relPath}: must import sanitizeLoneSurrogates from @/lib/client-guards`
      );

      const directCalls = [...source.matchAll(/UNSAFE_KEYS\.has\(/g)];
      assert.equal(
        directCalls.length,
        2,
        `${relPath}: expected exactly 2 UNSAFE_KEYS.has(...) calls inside isUnsafeKey, found ${directCalls.length}`
      );

      assert.match(
        source,
        /function\s+isUnsafeKey\s*\(\s*key\s*:\s*string\s*\)\s*:\s*boolean\s*\{\s*if\s*\(\s*UNSAFE_KEYS\.has\(key\.toLowerCase\(\)\)\s*\)\s*\{\s*return\s+true;\s*\}\s*const\s+cleaned\s*=\s*sanitizeLoneSurrogates\(key\);\s*return\s+cleaned\s*!==\s*key\s*&&\s*UNSAFE_KEYS\.has\(cleaned\.toLowerCase\(\)\);\s*\}/,
        `${relPath}: isUnsafeKey does not mirror PR #6313 helper`
      );

      const unsafeSet = extractUnsafeKeysSet(source, relPath);
      for (const entry of unsafeSet) {
        assert.equal(
          entry,
          entry.toLowerCase(),
          `${relPath}: UNSAFE_KEYS entry "${entry}" must be lowercase`
        );
      }

      const isUnsafeKey = extractIsUnsafeKeyFn(source, unsafeSet, relPath);
      for (const variant of ALL_CORE_UNSAFE_VARIANTS) {
        assert.equal(
          isUnsafeKey(variant),
          true,
          `${relPath}: expected isUnsafeKey("${escapeLoneSurrogatesForJson(variant)}") to be true`
        );
      }

      if (EXTENDED_UNSAFE_FILES.has(relPath)) {
        for (const variant of PROTO_METHOD_MIXED_AND_SURROGATE) {
          assert.equal(
            isUnsafeKey(variant),
            true,
            `${relPath}: expected isUnsafeKey("${escapeLoneSurrogatesForJson(variant)}") to be true`
          );
        }
      }

      for (const safeKey of SAFE_KEYS) {
        assert.equal(
          isUnsafeKey(safeKey),
          false,
          `${relPath}: expected isUnsafeKey("${escapeLoneSurrogatesForJson(safeKey)}") to be false`
        );
      }
    }
  });

  it('agent-telemetry extractMcpPayloadFreshness skips mixed-case and lone-surrogate-wrapped unsafe keys', () => {
    const safeTs = '2026-01-15T08:00:00.000Z';
    const poisonTs = '2026-12-28T12:00:00.000Z';

    const entries: Array<[string, unknown]> = [
      ['data', { price_observed_at: safeTs }],
    ];
    for (const variant of ALL_CORE_UNSAFE_VARIANTS) {
      entries.push([variant, { price_observed_at: poisonTs }]);
    }

    assert.equal(extractMcpPayloadFreshness(defineOwnProps(entries)), safeTs);

    const onlyUnsafe = defineOwnProps(
      [...MIXED_UNSAFE_KEYS, ...LONE_SURROGATE_UNSAFE_KEYS].map((variant) => [
        variant,
        { observed_at: poisonTs, price_observed_at: poisonTs },
      ])
    );
    assert.equal(extractMcpPayloadFreshness(onlyUnsafe), 'unknown');
  });

  it('buy-or-wait ignores mixed-case and lone-surrogate-wrapped unsafe own keys on errors', async () => {
    const errWithUnsafeKeys = new Error('transient');
    Object.assign(errWithUnsafeKeys, { status: 503 });
    for (const variant of ALL_CORE_UNSAFE_VARIANTS) {
      Object.defineProperty(errWithUnsafeKeys, variant, {
        value: { polluted: true },
        enumerable: true,
        configurable: true,
      });
    }
    assert.equal(isBuyOrWaitTransientOutageError(errWithUnsafeKeys), true);

    const nonTransient = new Error('not transient');
    for (const variant of LONE_SURROGATE_UNSAFE_KEYS) {
      Object.defineProperty(nonTransient, variant, {
        value: { status: 503 },
        enumerable: true,
        configurable: true,
      });
    }
    assert.equal(isBuyOrWaitTransientOutageError(nonTransient), false);

    const readers: BuyOrWaitDataReaders = {
      getCachedMasterProductBySlug: async () => null,
      getCachedMasterProductOffers: async () => [],
      getCachedMasterProductPriceHistoryWindow: async () => ({
        points: [],
        byOffer: {},
        lowestEverPrice: null,
        lowestEverDate: null,
        lowestEverMerchant: null,
        highestEverPrice: null,
        currentMinPrice: null,
        fakeDiscountCount: 0,
        genuineDealCount: 0,
        windowTruncated: false,
      }),
      getCachedMasterProductReviewSummary: async () => ({
        total_analyzed: 0,
        authentic_pct: 0,
        suspicious_pct: 0,
        fake_pct: 0,
        pros: [],
        cons: [],
        ai_summary: '',
      }),
      now: () => Date.parse('2026-12-28T00:00:00.000Z'),
    };
    const result = await executeBuyOrWaitAdvice(
      { slug: 'missing-product' },
      readers
    );
    assert.equal(result.ok, false);
  });

  it('item-view-telemetry rejects mixed-case and lone-surrogate-wrapped unsafe JSON keys with 400', async () => {
    resetItemViewTelemetryStateForTests();
    const rateSchema = {
      from: () => {
        throw new Error('should not query DB for unsafe payload');
      },
      rpc: async () => {
        throw new Error('should not call RPC for unsafe payload');
      },
    } as unknown as ItemViewRateSchemaClient;

    const variants = [
      ...ALL_CORE_UNSAFE_VARIANTS,
      'TOSTRING',
      'to\uD800String',
      'HASOWNPROPERTY',
      'has\uDFFFownProperty',
    ];

    for (let i = 0; i < variants.length; i += 1) {
      const variant = variants[i]!;
      const escaped = escapeLoneSurrogatesForJson(variant);
      const rawBody = `{"itemId":"${SAMPLE_ITEM_ID}","categorySlug":"smartphones","${escaped}":1}`;
      const req = new Request(
        'https://rate.vn/api/v1/rate/telemetry/item-view',
        {
          method: 'POST',
          headers: {
            Origin: 'https://rate.vn',
            'Sec-Fetch-Site': 'same-origin',
            'Content-Type': 'application/json',
            'User-Agent': BROWSER_UA,
            'X-Forwarded-For': `198.51.103.${i + 10}`,
          },
          body: rawBody,
        }
      );
      const res = await handleItemViewTelemetryPost(req, {
        getAdminClient: () => ({ schema: () => rateSchema }),
        rateLimiter: new BoundedSlidingWindowRateLimiter({
          maxRequests: 100,
          windowMs: 60_000,
          maxBuckets: 100,
        }),
      });
      assert.equal(res.status, 400, `${escaped}: expected HTTP 400`);
      const body = (await res.json()) as { ok: boolean; error: string };
      assert.equal(body.ok, false);
      assert.equal(body.error, 'Request body contains unknown properties.');
    }
  });

  it('openapi-route sanitizeOpenApiValue drops mixed-case and lone-surrogate-wrapped unsafe keys', () => {
    const entries: Array<[string, unknown]> = [['safe', 'ok']];
    for (const variant of ALL_CORE_UNSAFE_VARIANTS) {
      entries.push([variant, { polluted: true }]);
    }
    const sanitized = sanitizeOpenApiValue(defineOwnProps(entries)) as Record<
      string,
      unknown
    >;
    assert.deepEqual(Object.keys(sanitized), ['safe']);
    assert.equal(sanitized.safe, 'ok');
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });

  it('reviewer-profiles isValidReviewerSlug rejects mixed-case and lone-surrogate-wrapped unsafe slugs', () => {
    for (const variant of ALL_CORE_UNSAFE_VARIANTS) {
      assert.equal(
        isValidReviewerSlug(variant),
        false,
        `expected isValidReviewerSlug("${escapeLoneSurrogatesForJson(variant)}") to be false`
      );
    }
    assert.equal(isValidReviewerSlug('valid-reviewer-slug'), true);
  });

  it('shopping-intent validateShoppingIntentCriteria rejects mixed-case and lone-surrogate-wrapped unsafe tokens', () => {
    const variants = [
      ...ALL_CORE_UNSAFE_VARIANTS,
      'TOSTRING',
      'to\uD800String',
      'HASOWNPROPERTY',
      'has\uDFFFOwnProperty',
    ];
    for (const variant of variants) {
      assert.throws(
        () => validateShoppingIntentCriteria({ brands: [variant] }),
        /invalid or overlong token/,
        `brands: expected "${escapeLoneSurrogatesForJson(variant)}" to throw`
      );
      assert.throws(
        () => validateShoppingIntentCriteria({ keywords: [variant] }),
        /invalid or overlong token/,
        `keywords: expected "${escapeLoneSurrogatesForJson(variant)}" to throw`
      );
    }
    const valid = validateShoppingIntentCriteria({
      brands: ['Apple'],
      keywords: ['oled'],
    });
    assert.deepEqual(valid.brands, ['Apple']);
    assert.deepEqual(valid.keywords, ['oled']);
  });
});
