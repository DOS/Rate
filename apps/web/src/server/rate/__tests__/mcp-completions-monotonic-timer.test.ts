import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PublicBusinessProfile } from '@/lib/business-directory';
import type { MasterProduct } from '@/lib/rate-api';
import {
  COMPLETION_READER_TIMEOUT_MS,
  createCompletionDeadline,
  resolveMcpCompletion,
} from '../mcp-completions';

function fakeProduct(
  slug: string,
  categorySlug = 'smartphones'
): MasterProduct {
  return {
    id: `prod-${slug}`,
    slug,
    name: slug,
    brand: 'TestBrand',
    category_slug: categorySlug,
  } as unknown as MasterProduct;
}

function fakeBusiness(slug: string): PublicBusinessProfile {
  return {
    id: `biz-${slug}`,
    slug,
    name: slug,
    primary_domain: `${slug}.vn`,
  } as unknown as PublicBusinessProfile;
}

function stubClocks(options: {
  initialWallMs?: number;
  initialPerfMs?: number;
  perfNow?: (() => number) | null;
}) {
  const originalDateNow = Date.now;
  const originalPerformance = globalThis.performance;
  const originalPerfNowDescriptor = originalPerformance
    ? Object.getOwnPropertyDescriptor(originalPerformance, 'now')
    : undefined;

  let wallMs = options.initialWallMs ?? 1_700_000_000_000;
  let perfMs = options.initialPerfMs ?? 1_000;

  Date.now = () => wallMs;

  if (options.perfNow === null) {
    Object.defineProperty(globalThis.performance, 'now', {
      configurable: true,
      writable: true,
      value: undefined,
    });
  } else if (options.perfNow) {
    Object.defineProperty(globalThis.performance, 'now', {
      configurable: true,
      writable: true,
      value: options.perfNow,
    });
  } else {
    Object.defineProperty(globalThis.performance, 'now', {
      configurable: true,
      writable: true,
      value: () => perfMs,
    });
  }

  return {
    setWallMs(next: number) {
      wallMs = next;
    },
    advanceWallMs(delta: number) {
      wallMs += delta;
    },
    setPerfMs(next: number) {
      perfMs = next;
    },
    advancePerfMs(delta: number) {
      perfMs += delta;
    },
    restore() {
      Date.now = originalDateNow;
      if (originalPerformance) {
        if (originalPerfNowDescriptor) {
          Object.defineProperty(
            originalPerformance,
            'now',
            originalPerfNowDescriptor
          );
        } else {
          Reflect.deleteProperty(originalPerformance, 'now');
        }
      }
    },
  };
}

function spySetTimeoutDelays() {
  const originalSetTimeout = globalThis.setTimeout;
  const delays: number[] = [];

  globalThis.setTimeout = ((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    delays.push(Number(delay));
    return originalSetTimeout(callback, delay, ...args);
  }) as typeof globalThis.setTimeout;

  return {
    delays,
    restore() {
      globalThis.setTimeout = originalSetTimeout;
    },
  };
}

describe('DOS/Rate#6217 monotonic timer for mcp-completions query deadlines', () => {
  it('keeps readLiveProductSlugs fallback running across a forward wall-clock jump', async () => {
    const clocks = stubClocks({});
    const timeoutSpy = spySetTimeoutDelays();
    const calls: Array<string | undefined> = [];

    try {
      const outcome = await resolveMcpCompletion(
        {
          ref: {
            type: 'ref/resource',
            uri: 'rate://product/{category}/{slug}',
          },
          argument: { name: 'slug', value: 'galaxy-s24-ultra' },
          context: { arguments: { category: 'smartphones' } },
        },
        {
          timeoutMs: 200,
          getCachedMasterProducts: async (params) => {
            calls.push(params?.search);
            if (calls.length === 1) {
              // Simulate NTP jumping the wall clock far ahead while monotonic time advances 5ms.
              clocks.advanceWallMs(60_000);
              clocks.advancePerfMs(5);
              return [];
            }
            return [fakeProduct('galaxy-s24-ultra')];
          },
        }
      );

      assert.equal(outcome.kind, 'ok');
      assert.deepEqual(outcome.result.completion.values, ['galaxy-s24-ultra']);
      assert.ok(calls.length >= 2, 'expected fallback product query to run');
      assert.deepEqual(timeoutSpy.delays.slice(0, 2), [200, 195]);
    } finally {
      timeoutSpy.restore();
      clocks.restore();
    }
  });

  it('stops readLiveProductSlugs fallback once monotonic budget expires despite backward wall-clock jump', async () => {
    const clocks = stubClocks({});
    const calls: Array<string | undefined> = [];

    try {
      const outcome = await resolveMcpCompletion(
        {
          ref: {
            type: 'ref/resource',
            uri: 'rate://product/{category}/{slug}',
          },
          argument: { name: 'slug', value: 'galaxy-s24-ultra' },
          context: { arguments: { category: 'smartphones' } },
        },
        {
          timeoutMs: 200,
          getCachedMasterProducts: async (params) => {
            calls.push(params?.search);
            // Simulate NTP jumping wall clock backward while monotonic time exceeds budget.
            clocks.advanceWallMs(-60_000);
            clocks.advancePerfMs(250);
            return [];
          },
        }
      );

      assert.equal(outcome.kind, 'ok');
      assert.deepEqual(outcome.result.completion.values, []);
      assert.equal(calls.length, 1);
    } finally {
      clocks.restore();
    }
  });

  it('shares monotonic budget across resolveVersusSibling and candidate fallback queries during forward wall-clock jump', async () => {
    const clocks = stubClocks({});
    const timeoutSpy = spySetTimeoutDelays();
    const calls: Array<string | undefined> = [];

    try {
      const outcome = await resolveMcpCompletion(
        {
          ref: {
            type: 'ref/resource',
            uri: 'rate://versus/{slugA}-vs-{slugB}',
          },
          argument: { name: 'slugB', value: 'pixel-9-pro' },
          context: {
            arguments: { slugA: 'iphone-16-pro', category: 'smartphones' },
          },
        },
        {
          timeoutMs: 200,
          getCachedMasterProducts: async (params) => {
            calls.push(params?.search);
            if (calls.length === 1) {
              // Sibling query 1 misses while wall clock jumps forward 60s and monotonic advances 10ms.
              clocks.advanceWallMs(60_000);
              clocks.advancePerfMs(10);
              return [];
            }
            if (calls.length === 2) {
              // Sibling fallback resolves slugA and consumes 15ms monotonic time.
              clocks.advancePerfMs(15);
              return [fakeProduct('iphone-16-pro')];
            }
            if (calls.length === 3) {
              // Candidate query 1 misses while wall clock jumps forward another 60s.
              clocks.advanceWallMs(60_000);
              clocks.advancePerfMs(25);
              return [];
            }
            return [fakeProduct('pixel-9-pro')];
          },
        }
      );

      assert.equal(outcome.kind, 'ok');
      assert.deepEqual(outcome.result.completion.values, ['pixel-9-pro']);
      assert.equal(calls.length, 4);
      assert.deepEqual(timeoutSpy.delays.slice(0, 4), [200, 190, 175, 150]);
    } finally {
      timeoutSpy.restore();
      clocks.restore();
    }
  });

  it('stops resolveVersusSibling fallback when monotonic budget expires despite backward wall-clock jump', async () => {
    const clocks = stubClocks({});
    const calls: Array<string | undefined> = [];

    try {
      const outcome = await resolveMcpCompletion(
        {
          ref: {
            type: 'ref/resource',
            uri: 'rate://versus/{slugA}-vs-{slugB}',
          },
          argument: { name: 'slugB', value: 'pixel-9-pro' },
          context: {
            arguments: { slugA: 'iphone-16-pro', category: 'smartphones' },
          },
        },
        {
          timeoutMs: 200,
          getCachedMasterProducts: async (params) => {
            calls.push(params?.search);
            clocks.advanceWallMs(-60_000);
            clocks.advancePerfMs(250);
            return [];
          },
        }
      );

      assert.equal(outcome.kind, 'ok');
      assert.deepEqual(outcome.result.completion.values, []);
      assert.equal(calls.length, 1);
    } finally {
      clocks.restore();
    }
  });

  it('stops resolveVersusCompletion candidate fallback when monotonic budget expires despite backward wall-clock jump', async () => {
    const clocks = stubClocks({});
    const calls: Array<string | undefined> = [];

    try {
      const outcome = await resolveMcpCompletion(
        {
          ref: {
            type: 'ref/resource',
            uri: 'rate://versus/{slugA}-vs-{slugB}',
          },
          argument: { name: 'slugB', value: 'pixel-9-pro' },
          context: {
            arguments: { slugA: 'iphone-16-pro', category: 'smartphones' },
          },
        },
        {
          timeoutMs: 200,
          getCachedMasterProducts: async (params) => {
            calls.push(params?.search);
            if (calls.length === 1) {
              clocks.advancePerfMs(10);
              return [fakeProduct('iphone-16-pro')];
            }
            clocks.advanceWallMs(-60_000);
            clocks.advancePerfMs(210);
            return [];
          },
        }
      );

      assert.equal(outcome.kind, 'ok');
      assert.deepEqual(outcome.result.completion.values, []);
      assert.equal(calls.length, 2);
    } finally {
      clocks.restore();
    }
  });

  it('keeps readLiveBusinessSlugs fallback running across forward wall-clock jump and stops on monotonic expiry', async () => {
    const clocks = stubClocks({});
    const timeoutSpy = spySetTimeoutDelays();
    const calls: Array<string | null | undefined> = [];

    try {
      const forwardOutcome = await resolveMcpCompletion(
        {
          ref: { type: 'ref/resource', uri: 'rate://business/{slug}' },
          argument: { name: 'slug', value: 'điện máy' },
        },
        {
          timeoutMs: 200,
          listPublicBusinesses: async (options) => {
            calls.push(options?.q);
            if (calls.length === 1) {
              clocks.advanceWallMs(60_000);
              clocks.advancePerfMs(8);
              return { businesses: [], total: 0, degraded: false };
            }
            return {
              businesses: [fakeBusiness('dien-may-xanh')],
              total: 1,
              degraded: false,
            };
          },
        }
      );

      assert.equal(forwardOutcome.kind, 'ok');
      assert.deepEqual(forwardOutcome.result.completion.values, [
        'dien-may-xanh',
      ]);
      assert.ok(calls.length >= 2, 'expected fallback business query to run');
      assert.deepEqual(timeoutSpy.delays.slice(0, 2), [200, 192]);

      const backwardCalls: Array<string | null | undefined> = [];
      const backwardOutcome = await resolveMcpCompletion(
        {
          ref: { type: 'ref/resource', uri: 'rate://business/{slug}' },
          argument: { name: 'slug', value: 'điện máy' },
        },
        {
          timeoutMs: 200,
          listPublicBusinesses: async (options) => {
            backwardCalls.push(options?.q);
            clocks.advanceWallMs(-60_000);
            clocks.advancePerfMs(250);
            return { businesses: [], total: 0, degraded: false };
          },
        }
      );

      assert.equal(backwardOutcome.kind, 'ok');
      assert.deepEqual(backwardOutcome.result.completion.values, []);
      assert.equal(backwardCalls.length, 1);
    } finally {
      timeoutSpy.restore();
      clocks.restore();
    }
  });

  it('clamps backward wall-clock jumps to configured budget even when performance.now is unavailable', async () => {
    const clocks = stubClocks({ perfNow: null });
    const timeoutSpy = spySetTimeoutDelays();
    let callCount = 0;

    try {
      const outcome = await resolveMcpCompletion(
        {
          ref: {
            type: 'ref/resource',
            uri: 'rate://product/{category}/{slug}',
          },
          argument: { name: 'slug', value: 'galaxy-s24-ultra' },
          context: { arguments: { category: 'smartphones' } },
        },
        {
          timeoutMs: 150,
          getCachedMasterProducts: async () => {
            callCount += 1;
            if (callCount === 1) {
              clocks.advanceWallMs(-60_000);
              return [];
            }
            return [fakeProduct('galaxy-s24-ultra')];
          },
        }
      );

      assert.equal(outcome.kind, 'ok');
      assert.deepEqual(outcome.result.completion.values, ['galaxy-s24-ultra']);
      assert.deepEqual(timeoutSpy.delays.slice(0, 2), [150, 150]);
    } finally {
      timeoutSpy.restore();
      clocks.restore();
    }
  });

  it('handles sub-millisecond elapsed deltas cleanly for 1ms budgets and near-expiry fallback checks', async () => {
    let perfReads = 0;
    const clocks = stubClocks({
      perfNow: () => {
        perfReads += 1;
        // First read starts the timer at 1000.00; second read is 0.05ms later.
        if (perfReads === 1) return 1_000;
        if (perfReads === 2) return 1_000.05;
        return 1_000;
      },
    });
    const timeoutSpy = spySetTimeoutDelays();

    try {
      let callCount = 0;
      const oneMsOutcome = await resolveMcpCompletion(
        {
          ref: {
            type: 'ref/resource',
            uri: 'rate://product/{category}/{slug}',
          },
          argument: { name: 'slug', value: 'iphone-16' },
          context: { arguments: { category: 'smartphones' } },
        },
        {
          timeoutMs: 1,
          getCachedMasterProducts: async () => {
            callCount += 1;
            return [fakeProduct('iphone-16')];
          },
        }
      );

      assert.equal(oneMsOutcome.kind, 'ok');
      assert.equal(callCount, 1);
      assert.deepEqual(oneMsOutcome.result.completion.values, ['iphone-16']);
      assert.equal(timeoutSpy.delays[0], 1);
    } finally {
      timeoutSpy.restore();
      clocks.restore();
    }

    const nearExpiryClocks = stubClocks({});
    let nearExpiryCalls = 0;
    try {
      const nearExpiryOutcome = await resolveMcpCompletion(
        {
          ref: {
            type: 'ref/resource',
            uri: 'rate://product/{category}/{slug}',
          },
          argument: { name: 'slug', value: 'galaxy-s24-ultra' },
          context: { arguments: { category: 'smartphones' } },
        },
        {
          timeoutMs: 50,
          getCachedMasterProducts: async () => {
            nearExpiryCalls += 1;
            // Leaving only 0.4ms rounds to 0 and skips spawning a 0ms fallback query.
            nearExpiryClocks.advancePerfMs(49.6);
            return [];
          },
        }
      );

      assert.equal(nearExpiryOutcome.kind, 'ok');
      assert.deepEqual(nearExpiryOutcome.result.completion.values, []);
      assert.equal(nearExpiryCalls, 1);
    } finally {
      nearExpiryClocks.restore();
    }
  });
});

describe('DOS/Rate#6247 createCompletionDeadline guards non-finite and non-positive timeoutMs', () => {
  const invalidTimeouts: Array<{ label: string; value: number }> = [
    { label: 'NaN', value: Number.NaN },
    { label: 'Infinity', value: Number.POSITIVE_INFINITY },
    { label: '-Infinity', value: Number.NEGATIVE_INFINITY },
    { label: '0', value: 0 },
    { label: 'negative', value: -250 },
  ];

  for (const { label, value } of invalidTimeouts) {
    it(`falls back to COMPLETION_READER_TIMEOUT_MS for ${label} timeoutMs and enforces the shared deadline`, async () => {
      const clocks = stubClocks({});
      const timeoutSpy = spySetTimeoutDelays();
      const calls: Array<string | undefined> = [];

      try {
        const outcome = await resolveMcpCompletion(
          {
            ref: {
              type: 'ref/resource',
              uri: 'rate://product/{category}/{slug}',
            },
            argument: { name: 'slug', value: 'galaxy-s24-ultra' },
            context: { arguments: { category: 'smartphones' } },
          },
          {
            timeoutMs: value,
            getCachedMasterProducts: async (params) => {
              calls.push(params?.search);
              if (calls.length === 1) {
                clocks.advancePerfMs(100);
                return [];
              }
              return [fakeProduct('galaxy-s24-ultra')];
            },
          }
        );

        assert.equal(outcome.kind, 'ok');
        assert.deepEqual(outcome.result.completion.values, [
          'galaxy-s24-ultra',
        ]);
        assert.equal(calls.length, 2);
        assert.deepEqual(timeoutSpy.delays.slice(0, 2), [
          COMPLETION_READER_TIMEOUT_MS,
          COMPLETION_READER_TIMEOUT_MS - 100,
        ]);
      } finally {
        timeoutSpy.restore();
        clocks.restore();
      }
    });

    it(`stops fallback queries after COMPLETION_READER_TIMEOUT_MS elapses for ${label} timeoutMs`, async () => {
      const clocks = stubClocks({});
      const timeoutSpy = spySetTimeoutDelays();
      const calls: Array<string | undefined> = [];

      try {
        const outcome = await resolveMcpCompletion(
          {
            ref: {
              type: 'ref/resource',
              uri: 'rate://product/{category}/{slug}',
            },
            argument: { name: 'slug', value: 'galaxy-s24-ultra' },
            context: { arguments: { category: 'smartphones' } },
          },
          {
            timeoutMs: value,
            getCachedMasterProducts: async (params) => {
              calls.push(params?.search);
              clocks.advancePerfMs(COMPLETION_READER_TIMEOUT_MS);
              return [];
            },
          }
        );

        assert.equal(outcome.kind, 'ok');
        assert.deepEqual(outcome.result.completion.values, []);
        assert.equal(calls.length, 1);
        assert.equal(timeoutSpy.delays[0], COMPLETION_READER_TIMEOUT_MS);
      } finally {
        timeoutSpy.restore();
        clocks.restore();
      }
    });
  }
});

describe('DOS/Rate#6307 createCompletionDeadline fails closed on non-finite remaining time', () => {
  const nonFiniteCases: Array<{
    label: string;
    elapsed: number;
  }> = [
    { label: 'NaN remaining (NaN elapsed)', elapsed: Number.NaN },
    {
      label: '+Infinity remaining (-Infinity elapsed)',
      elapsed: Number.NEGATIVE_INFINITY,
    },
    {
      label: '-Infinity remaining (+Infinity elapsed)',
      elapsed: Number.POSITIVE_INFINITY,
    },
  ];

  for (const { label, elapsed } of nonFiniteCases) {
    it(`returns 0 for ${label}`, () => {
      const getRemainingMs = createCompletionDeadline(200, () => elapsed);
      assert.equal(getRemainingMs(), 0);
    });
  }

  it('rounds finite remaining time normally', () => {
    const getRemainingMs = createCompletionDeadline(200, () => 49.6);
    assert.equal(getRemainingMs(), 150);
  });

  it('triggers deadline expiry across all 4 callers when monotonic delta overflows to +Infinity', async () => {
    const runOverflowCase = async (
      fn: (triggerOverflow: () => void) => Promise<void>
    ) => {
      let overflowed = false;
      const clocks = stubClocks({
        perfNow: () => (overflowed ? Number.MAX_VALUE : -Number.MAX_VALUE),
      });
      const timeoutSpy = spySetTimeoutDelays();
      try {
        await fn(() => {
          overflowed = true;
        });
      } finally {
        timeoutSpy.restore();
        clocks.restore();
      }
      return timeoutSpy.delays;
    };

    // 1. readLiveProductSlugs
    const productCalls: Array<string | undefined> = [];
    const productDelays = await runOverflowCase(async (triggerOverflow) => {
      const outcome = await resolveMcpCompletion(
        {
          ref: {
            type: 'ref/resource',
            uri: 'rate://product/{category}/{slug}',
          },
          argument: { name: 'slug', value: 'galaxy-s24-ultra' },
          context: { arguments: { category: 'smartphones' } },
        },
        {
          timeoutMs: 200,
          getCachedMasterProducts: async (params) => {
            productCalls.push(params?.search);
            triggerOverflow();
            return [];
          },
        }
      );
      assert.equal(outcome.kind, 'ok');
      assert.deepEqual(outcome.result.completion.values, []);
    });
    assert.equal(productCalls.length, 1);
    assert.deepEqual(productDelays, [200]);

    // 2. resolveVersusSibling
    const siblingCalls: Array<string | undefined> = [];
    const siblingDelays = await runOverflowCase(async (triggerOverflow) => {
      const outcome = await resolveMcpCompletion(
        {
          ref: {
            type: 'ref/resource',
            uri: 'rate://versus/{slugA}-vs-{slugB}',
          },
          argument: { name: 'slugB', value: 'pixel-9-pro' },
          context: {
            arguments: { slugA: 'iphone-16-pro', category: 'smartphones' },
          },
        },
        {
          timeoutMs: 200,
          getCachedMasterProducts: async (params) => {
            siblingCalls.push(params?.search);
            triggerOverflow();
            return [];
          },
        }
      );
      assert.equal(outcome.kind, 'ok');
      assert.deepEqual(outcome.result.completion.values, []);
    });
    assert.equal(siblingCalls.length, 1);
    assert.deepEqual(siblingDelays, [200]);

    // 3. resolveVersusCompletion (candidate loop after sibling resolves)
    const versusCalls: Array<string | undefined> = [];
    const versusDelays = await runOverflowCase(async (triggerOverflow) => {
      const outcome = await resolveMcpCompletion(
        {
          ref: {
            type: 'ref/resource',
            uri: 'rate://versus/{slugA}-vs-{slugB}',
          },
          argument: { name: 'slugB', value: 'pixel-9-pro' },
          context: {
            arguments: { slugA: 'iphone-16-pro', category: 'smartphones' },
          },
        },
        {
          timeoutMs: 200,
          getCachedMasterProducts: async (params) => {
            versusCalls.push(params?.search);
            if (versusCalls.length === 1) {
              return [fakeProduct('iphone-16-pro')];
            }
            triggerOverflow();
            return [];
          },
        }
      );
      assert.equal(outcome.kind, 'ok');
      assert.deepEqual(outcome.result.completion.values, []);
    });
    assert.equal(versusCalls.length, 2);
    assert.deepEqual(versusDelays, [200, 200]);

    // 4. readLiveBusinessSlugs
    const businessCalls: Array<string | null | undefined> = [];
    const businessDelays = await runOverflowCase(async (triggerOverflow) => {
      const outcome = await resolveMcpCompletion(
        {
          ref: { type: 'ref/resource', uri: 'rate://business/{slug}' },
          argument: { name: 'slug', value: 'điện máy' },
        },
        {
          timeoutMs: 200,
          listPublicBusinesses: async (options) => {
            businessCalls.push(options?.q);
            triggerOverflow();
            return { businesses: [], total: 0, degraded: false };
          },
        }
      );
      assert.equal(outcome.kind, 'ok');
      assert.deepEqual(outcome.result.completion.values, []);
    });
    assert.equal(businessCalls.length, 1);
    assert.deepEqual(businessDelays, [200]);
  });
});
