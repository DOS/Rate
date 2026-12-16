import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ITEM_VIEW_BEACON_ENDPOINT,
  buildItemViewSessionKey,
  dispatchItemViewBeaconOnce,
  normalizeItemViewBeaconInput,
  scheduleIdleItemViewBeacon,
  type ItemViewStorageLike,
} from '../ItemViewBeacon';

const SAMPLE_ITEM_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_ITEM_ID = '22222222-3333-4444-8555-666666666666';

function createMemoryStorage(): ItemViewStorageLike & {
  readonly data: Map<string, string>;
} {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

test('normalizeItemViewBeaconInput validates non-nil UUIDs and slug shapes', () => {
  assert.deepEqual(
    normalizeItemViewBeaconInput(
      `  ${SAMPLE_ITEM_ID.toUpperCase()} `,
      ' Smartphones '
    ),
    {
      itemId: SAMPLE_ITEM_ID,
      categorySlug: 'smartphones',
    }
  );

  assert.equal(normalizeItemViewBeaconInput(null, 'smartphones'), null);
  assert.equal(normalizeItemViewBeaconInput('not-a-uuid', 'smartphones'), null);
  assert.equal(
    normalizeItemViewBeaconInput(
      '00000000-0000-0000-0000-000000000000',
      'smartphones'
    ),
    null
  );
  assert.equal(normalizeItemViewBeaconInput(SAMPLE_ITEM_ID, ''), null);
  assert.equal(
    normalizeItemViewBeaconInput(SAMPLE_ITEM_ID, '../smartphones'),
    null
  );
});

test('dispatchItemViewBeaconOnce fires keepalive POST once per sessionStorage itemId and skips refreshes', () => {
  const storage = createMemoryStorage();
  const calls: Array<{ url: string; init: RequestInit }> = [];

  const firstSent = dispatchItemViewBeaconOnce(SAMPLE_ITEM_ID, 'smartphones', {
    storage,
    memorySeen: new Set(),
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response(null, { status: 202 });
    },
  });

  assert.equal(firstSent, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, ITEM_VIEW_BEACON_ENDPOINT);
  assert.equal(calls[0]?.init.method, 'POST');
  assert.equal(calls[0]?.init.keepalive, true);
  assert.equal(calls[0]?.init.credentials, 'same-origin');
  assert.equal(calls[0]?.init.redirect, 'error');
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), {
    itemId: SAMPLE_ITEM_ID,
    categorySlug: 'smartphones',
  });
  assert.equal(storage.getItem(buildItemViewSessionKey(SAMPLE_ITEM_ID)), '1');

  // Simulating a full-page refresh: new in-memory Set, same tab sessionStorage -> skipped!
  const afterRefreshSent = dispatchItemViewBeaconOnce(
    SAMPLE_ITEM_ID,
    'smartphones',
    {
      storage,
      memorySeen: new Set(),
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return new Response(null, { status: 202 });
      },
    }
  );
  assert.equal(afterRefreshSent, false);
  assert.equal(calls.length, 1);

  // Visiting a different item in the same session still fires once.
  const secondItemSent = dispatchItemViewBeaconOnce(OTHER_ITEM_ID, 'laptops', {
    storage,
    memorySeen: new Set(),
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return new Response(null, { status: 202 });
    },
  });
  assert.equal(secondItemSent, true);
  assert.equal(calls.length, 2);

  // Automated WebDriver / headless browser sessions skip beacon dispatch completely.
  const automatedSent = dispatchItemViewBeaconOnce(
    '33333333-4444-4555-8666-777777777777',
    'tablets',
    {
      storage,
      memorySeen: new Set(),
      isAutomated: true,
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return new Response(null, { status: 202 });
      },
    }
  );
  assert.equal(automatedSent, false);
  assert.equal(calls.length, 2);
});

test('dispatchItemViewBeaconOnce degrades gracefully when sessionStorage throws or fetch rejects', async () => {
  const throwingStorage: ItemViewStorageLike = {
    getItem: () => {
      throw new Error('SecurityError: storage disabled');
    },
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
  };
  const memorySeen = new Set<string>();
  let fetchCount = 0;

  // Storage throw + network rejection must never throw or spam duplicate calls in-memory.
  const first = dispatchItemViewBeaconOnce(SAMPLE_ITEM_ID, 'smartphones', {
    storage: throwingStorage,
    memorySeen,
    maxMemoryEntries: 2,
    fetchImpl: async () => {
      fetchCount += 1;
      throw new Error('Network offline');
    },
  });
  assert.equal(first, true);
  assert.equal(fetchCount, 1);

  const duplicate = dispatchItemViewBeaconOnce(SAMPLE_ITEM_ID, 'smartphones', {
    storage: throwingStorage,
    memorySeen,
    maxMemoryEntries: 2,
    fetchImpl: async () => {
      fetchCount += 1;
    },
  });
  assert.equal(duplicate, false);
  assert.equal(fetchCount, 1);

  // Wait a microtask to ensure the rejected fetch promise causes no unhandledRejection.
  await new Promise((resolve) => setTimeout(resolve, 5));
});

test('dispatchItemViewBeaconOnce does not mark item as viewed when fetchImpl throws synchronously', () => {
  const storage = createMemoryStorage();
  const memorySeen = new Set<string>();

  const failedSync = dispatchItemViewBeaconOnce(SAMPLE_ITEM_ID, 'smartphones', {
    storage,
    memorySeen,
    fetchImpl: () => {
      throw new TypeError('Synchronous fetch failure');
    },
  });

  assert.equal(failedSync, false);
  assert.equal(memorySeen.has(SAMPLE_ITEM_ID), false);
  assert.equal(storage.getItem(buildItemViewSessionKey(SAMPLE_ITEM_ID)), null);

  let retriedCalls = 0;
  const retried = dispatchItemViewBeaconOnce(SAMPLE_ITEM_ID, 'smartphones', {
    storage,
    memorySeen,
    fetchImpl: async () => {
      retriedCalls += 1;
      return new Response(null, { status: 202 });
    },
  });

  assert.equal(retried, true);
  assert.equal(retriedCalls, 1);
  assert.equal(memorySeen.has(SAMPLE_ITEM_ID), true);
  assert.equal(storage.getItem(buildItemViewSessionKey(SAMPLE_ITEM_ID)), '1');
});

test('scheduleIdleItemViewBeacon rechecks visibility before firing when tab hides mid-schedule', () => {
  let timerCb: (() => void) | null = null;
  const listeners = new Map<string, () => void>();
  let fired = 0;

  const mockWin = {
    setTimeout: (cb: () => void) => {
      timerCb = cb;
      return 1 as unknown as ReturnType<typeof globalThis.setTimeout>;
    },
    clearTimeout: () => {
      timerCb = null;
    },
  };

  const mockDoc = {
    visibilityState: 'visible',
    prerendering: false,
    addEventListener: (type: string, fn: () => void) => {
      listeners.set(type, fn);
    },
    removeEventListener: (type: string) => {
      listeners.delete(type);
    },
  };

  const cleanup = scheduleIdleItemViewBeacon(
    () => {
      fired += 1;
    },
    mockWin,
    mockDoc
  );

  // Initially visible -> fallback timer scheduled.
  assert.equal(typeof timerCb, 'function');

  // User switches tabs before timer runs -> timer fires while hidden, must NOT dispatch!
  mockDoc.visibilityState = 'hidden';
  const runFirstTimer: () => void = timerCb ?? (() => undefined);
  timerCb = null;
  runFirstTimer();
  assert.equal(fired, 0);
  assert.equal(listeners.has('visibilitychange'), true);

  // User returns to tab -> re-schedules and fires once visible.
  mockDoc.visibilityState = 'visible';
  listeners.get('visibilitychange')?.();
  assert.equal(typeof timerCb, 'function');
  const runSecondTimer: () => void = timerCb ?? (() => undefined);
  runSecondTimer();
  assert.equal(fired, 1);
  cleanup();
});

test('scheduleIdleItemViewBeacon defers hidden/prerendered tabs until visible and cleans up on unmount', () => {
  let idleCb: (() => void) | null = null;
  let cancelledIdleHandle: number | null = null;
  const listeners = new Map<string, () => void>();
  let fired = 0;

  const mockWin = {
    requestIdleCallback: (cb: () => void) => {
      idleCb = cb;
      return 42;
    },
    cancelIdleCallback: (handle: number) => {
      cancelledIdleHandle = handle;
      idleCb = null;
    },
    setTimeout: (cb: () => void, ms: number) => globalThis.setTimeout(cb, ms),
    clearTimeout: (h: ReturnType<typeof globalThis.setTimeout>) =>
      globalThis.clearTimeout(h),
  };

  const mockDoc = {
    visibilityState: 'hidden',
    prerendering: false,
    addEventListener: (type: string, fn: () => void) => {
      listeners.set(type, fn);
    },
    removeEventListener: (type: string) => {
      listeners.delete(type);
    },
  };

  const cleanup = scheduleIdleItemViewBeacon(
    () => {
      fired += 1;
    },
    mockWin,
    mockDoc
  );

  // Hidden tab has not scheduled idle work yet.
  assert.equal(idleCb, null);
  assert.equal(listeners.has('visibilitychange'), true);

  // User brings tab to foreground -> visibilitychange schedules requestIdleCallback.
  mockDoc.visibilityState = 'visible';
  listeners.get('visibilitychange')?.();
  assert.equal(listeners.has('visibilitychange'), false);
  assert.equal(typeof idleCb, 'function');
  assert.equal(fired, 0);

  // Idle callback fires once.
  const runIdle: () => void = idleCb ?? (() => undefined);
  runIdle();
  assert.equal(fired, 1);

  // Cleanup when unmounted before idle cancels idle handle cleanly.
  const cleanupEarly = scheduleIdleItemViewBeacon(
    () => {
      fired += 1;
    },
    mockWin,
    mockDoc
  );
  cleanupEarly();
  assert.equal(cancelledIdleHandle, 42);
  cleanup();
});

test('ProductDetailView mounts ItemViewBeacon without importing server-only modules in client component', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const beaconSrc = readFileSync(
    join(here, '..', 'ItemViewBeacon.tsx'),
    'utf8'
  );
  assert.ok(beaconSrc.startsWith("'use client';"));
  assert.equal(beaconSrc.includes('@/lib/rate-api'), false);
  assert.equal(beaconSrc.includes('@/server/rate'), false);

  const pdvSrc = readFileSync(
    join(
      here,
      '..',
      '..',
      '..',
      'app',
      '[locale]',
      'smartphones',
      '[slug]',
      'page.tsx'
    ),
    'utf8'
  );
  assert.ok(
    pdvSrc.includes('<ItemViewBeacon'),
    'ProductDetailView must mount <ItemViewBeacon /> on item detail pages'
  );
});
