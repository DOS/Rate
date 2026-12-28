/// <reference types="node" />
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import enMessages from '../_locales/en/messages.json';
import viMessages from '../_locales/vi/messages.json';
import { setUiLocale, UI_LOCALE_STORAGE_KEY } from '../i18n.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SMART_TARGET_HIT_STORAGE_KEY = 'smart_target_hit_by_tab';
const SMART_TARGET_PINNED_PRICE_META_KEY = 'smart_target_pinned_price_meta';
const PINNED_ALERTS_KEY = 'pinnedAlerts';

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolveFn!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    resolveFn = resolve;
  });
  return { promise, resolve: resolveFn };
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

interface MockChromeHarness {
  localStore: Record<string, unknown>;
  sessionStore: Record<string, unknown>;
  titleByTab: Map<number, string>;
  badgeTextByTab: Map<number, string>;
  badgeColorByTab: Map<number, string>;
  sessionSetCalls: Array<Record<string, unknown>>;
  sessionRemoveCalls: string[][];
  localGetCalls: unknown[];
  runtimeId: string;
  trustedSender: { id: string; url: string };
  chrome: Record<string, unknown>;
  sendMsg: (
    msg: Record<string, unknown>,
    sender?: Record<string, unknown>
  ) => Promise<Record<string, unknown>>;
  emitOnStartup: () => void;
  emitTabRemoved: (tabId: number) => void;
  emitStorageChanged: (
    changes: Record<string, unknown>,
    areaName: string
  ) => void;
  setLocalGetOverride: (
    fn: ((keys?: unknown) => Promise<Record<string, unknown>>) | null
  ) => void;
}

function createMockChromeHarness(options: {
  runtimeId: string;
  initialLocal?: Record<string, unknown>;
  initialSession?: Record<string, unknown>;
  tabUrls?: Record<number, string>;
  closedTabs?: Set<number>;
}): MockChromeHarness {
  const localStore: Record<string, unknown> = {
    ...(options.initialLocal ?? {}),
  };
  const sessionStore: Record<string, unknown> = {
    ...(options.initialSession ?? {}),
  };
  const titleByTab = new Map<number, string>();
  const badgeTextByTab = new Map<number, string>();
  const badgeColorByTab = new Map<number, string>();
  const sessionSetCalls: Array<Record<string, unknown>> = [];
  const sessionRemoveCalls: string[][] = [];
  const localGetCalls: unknown[] = [];
  const tabUrls = options.tabUrls ?? {};
  const closedTabs = options.closedTabs ?? new Set<number>();

  let localGetOverride:
    ((keys?: unknown) => Promise<Record<string, unknown>>) | null = null;
  let onMessageListener:
    | ((
        message: unknown,
        sender: unknown,
        sendResponse: (res: unknown) => void
      ) => boolean)
    | null = null;
  const onStartupListeners: Array<() => void> = [];
  const onRemovedListeners: Array<(tabId: number) => void> = [];
  const onChangedListeners: Array<
    (changes: Record<string, unknown>, areaName: string) => void
  > = [];

  const readStore = (
    store: Record<string, unknown>,
    keys?: unknown
  ): Record<string, unknown> => {
    if (keys === undefined) {
      return { ...store };
    }
    if (typeof keys === 'string') {
      return Object.hasOwn(store, keys) ? { [keys]: store[keys] } : {};
    }
    if (Array.isArray(keys)) {
      const out: Record<string, unknown> = {};
      for (const key of keys) {
        if (typeof key === 'string' && Object.hasOwn(store, key)) {
          out[key] = store[key];
        }
      }
      return out;
    }
    return { ...store };
  };

  const chrome = {
    i18n: { getMessage: () => '' },
    runtime: {
      id: options.runtimeId,
      getManifest: () => ({ version: '2.1.2' }),
      getURL: (p: string) => `chrome-extension://${options.runtimeId}/${p}`,
      onStartup: {
        addListener: (cb: () => void) => {
          onStartupListeners.push(cb);
        },
      },
      onInstalled: { addListener: () => {} },
      onMessage: {
        addListener: (
          cb: (
            message: unknown,
            sender: unknown,
            sendResponse: (res: unknown) => void
          ) => boolean
        ) => {
          onMessageListener = cb;
        },
      },
    },
    sidePanel: { setPanelBehavior: async () => {}, open: async () => {} },
    tabs: {
      get: async (tabId: number) => {
        if (closedTabs.has(tabId) || !Object.hasOwn(tabUrls, tabId)) {
          throw new Error(`No tab with id: ${tabId}`);
        }
        return { id: tabId, url: tabUrls[tabId] };
      },
      query: async () => [],
      create: async () => ({}),
      onRemoved: {
        addListener: (cb: (tabId: number) => void) => {
          onRemovedListeners.push(cb);
        },
      },
    },
    storage: {
      local: {
        get: async (keys?: unknown) => {
          localGetCalls.push(keys);
          if (localGetOverride) {
            return localGetOverride(keys);
          }
          return readStore(localStore, keys);
        },
        set: async (items: Record<string, unknown>) => {
          Object.assign(localStore, items);
        },
        remove: async (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) {
            delete localStore[k];
          }
        },
      },
      session: {
        get: async (keys?: unknown) => readStore(sessionStore, keys),
        set: async (items: Record<string, unknown>) => {
          sessionSetCalls.push({ ...items });
          Object.assign(sessionStore, items);
        },
        remove: async (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          sessionRemoveCalls.push(list);
          for (const k of list) {
            delete sessionStore[k];
          }
        },
      },
      onChanged: {
        addListener: (
          cb: (changes: Record<string, unknown>, areaName: string) => void
        ) => {
          onChangedListeners.push(cb);
        },
      },
    },
    action: {
      setBadgeText: async ({
        text,
        tabId,
      }: {
        text: string;
        tabId?: number;
      }) => {
        if (typeof tabId === 'number') {
          if (closedTabs.has(tabId)) {
            throw new Error(`No tab with id: ${tabId}`);
          }
          badgeTextByTab.set(tabId, text);
        }
      },
      setBadgeBackgroundColor: async ({
        color,
        tabId,
      }: {
        color: string;
        tabId?: number;
      }) => {
        if (typeof tabId === 'number') {
          if (closedTabs.has(tabId)) {
            throw new Error(`No tab with id: ${tabId}`);
          }
          badgeColorByTab.set(tabId, color);
        }
      },
      setTitle: async ({ title, tabId }: { title: string; tabId?: number }) => {
        if (typeof tabId === 'number') {
          if (closedTabs.has(tabId)) {
            throw new Error(`No tab with id: ${tabId}`);
          }
          titleByTab.set(tabId, title);
        }
      },
    },
  };

  return {
    localStore,
    sessionStore,
    titleByTab,
    badgeTextByTab,
    badgeColorByTab,
    sessionSetCalls,
    sessionRemoveCalls,
    localGetCalls,
    runtimeId: options.runtimeId,
    trustedSender: {
      id: options.runtimeId,
      url: `chrome-extension://${options.runtimeId}/sidepanel/sidepanel.html`,
    },
    chrome,
    sendMsg: (msg, sender) =>
      new Promise<Record<string, unknown>>((resolve) => {
        assert.ok(onMessageListener, 'onMessage listener must be registered');
        const keepOpen = onMessageListener(
          msg,
          sender ?? {
            id: options.runtimeId,
            url: `chrome-extension://${options.runtimeId}/sidepanel/sidepanel.html`,
          },
          (res) => resolve((res ?? {}) as Record<string, unknown>)
        );
        if (!keepOpen) {
          resolve({});
        }
      }),
    emitOnStartup: () => {
      for (const cb of onStartupListeners) {
        cb();
      }
    },
    emitTabRemoved: (tabId) => {
      for (const cb of onRemovedListeners) {
        cb(tabId);
      }
    },
    emitStorageChanged: (changes, areaName) => {
      for (const cb of onChangedListeners) {
        cb(changes, areaName);
      }
    },
    setLocalGetOverride: (fn) => {
      localGetOverride = fn;
    },
  };
}

export async function runServiceWorkerLocaleCleanupWave198Tests(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  const prevChrome = g.chrome;
  try {
    // 1. Worker startup awaits saved uiLocale: 'en' before HIT and default titles.
    {
      setUiLocale(null);
      const startupLocaleRead = createDeferred<Record<string, unknown>>();
      const productUrl = 'https://shopee.vn/iphone-16-pro-i.1.2';
      const harness = createMockChromeHarness({
        runtimeId: 'rate-ext-6097-startup',
        initialLocal: { [UI_LOCALE_STORAGE_KEY]: 'en' },
        initialSession: {
          tab_7: {
            signal: {
              platform: 'shopee',
              canonicalUrl: productUrl,
              price: 27_000_000,
            },
            updatedAt: Date.now(),
            source: 'page',
          },
          lookup_tab_7: {
            matchStatus: 'exact_listing',
            masterProduct: {
              slug: 'iphone-16-pro-256gb',
              min_price: 27_000_000,
            },
            priceAssessment: {
              verdict: 'inflated_fake_sale',
              label: 'Gia ao',
            },
          },
        },
        tabUrls: { 7: productUrl },
      });
      harness.setLocalGetOverride((keys) => {
        if (Array.isArray(keys) && keys[0] === UI_LOCALE_STORAGE_KEY) {
          return startupLocaleRead.promise;
        }
        return Promise.resolve({});
      });
      g.chrome = harness.chrome;

      await import(
        new URL('./service-worker.js?case=6097_en_startup', import.meta.url)
          .href
      );

      // Dispatch HIT status BEFORE startup locale hydration resolves.
      const hitPromise = harness.sendMsg({
        type: 'RATE_SMART_TARGET_STATUS',
        slug: 'iphone-16-pro-256gb',
        reached: true,
      });
      await flushMicrotasks(4);
      assert.equal(
        harness.titleByTab.get(7),
        undefined,
        'worker must wait for uiLocale hydration before setting HIT title'
      );

      startupLocaleRead.resolve({ [UI_LOCALE_STORAGE_KEY]: 'en' });
      const hitResp = await hitPromise;
      assert.equal(hitResp.ok, true);
      assert.equal(hitResp.applied, true);
      assert.equal(harness.badgeTextByTab.get(7), 'HIT');
      assert.equal(harness.titleByTab.get(7), 'Rate: Target price reached');

      // Clearing HIT restores English default actionTitle.
      const clearResp = await harness.sendMsg({
        type: 'RATE_SMART_TARGET_STATUS',
        slug: 'iphone-16-pro-256gb',
        reached: false,
      });
      assert.equal(clearResp.ok, true);
      assert.equal(clearResp.applied, true);
      assert.equal(harness.titleByTab.get(7), enMessages.actionTitle.message);

      // Re-hydrating on onStartup picks up updated stored locale ('vi').
      harness.setLocalGetOverride(null);
      harness.localStore[UI_LOCALE_STORAGE_KEY] = 'vi';
      harness.emitOnStartup();
      await flushMicrotasks();

      const viHitResp = await harness.sendMsg({
        type: 'RATE_SMART_TARGET_STATUS',
        slug: 'iphone-16-pro-256gb',
        reached: true,
      });
      assert.equal(viHitResp.ok, true);
      assert.equal(viHitResp.applied, true);
      assert.equal(
        harness.titleByTab.get(7),
        'Rate: \u0110\u00e3 ch\u1ea1m m\u1ee5c ti\u00eau gi\u00e1'
      );

      const viClearResp = await harness.sendMsg({
        type: 'RATE_SMART_TARGET_STATUS',
        slug: 'iphone-16-pro-256gb',
        reached: false,
      });
      assert.equal(viClearResp.ok, true);
      assert.equal(harness.titleByTab.get(7), viMessages.actionTitle.message);
    }

    // 2. Live chrome.storage.onChanged updates active HIT tab titles without restart
    //    and composes cleanly with a simultaneous pinnedAlerts change.
    {
      setUiLocale(null);
      const url7 = 'https://shopee.vn/iphone-16-pro-i.1.2';
      const url12 = 'https://tiki.vn/macbook-air-m3-p123.html';
      const harness = createMockChromeHarness({
        runtimeId: 'rate-ext-6097-live-toggle',
        initialLocal: {
          [UI_LOCALE_STORAGE_KEY]: 'vi',
          [PINNED_ALERTS_KEY]: [
            {
              slug: 'iphone-16-pro-256gb',
              targetPriceVnd: 28_000_000,
              currentPriceVnd: 27_000_000,
              pinnedAt: '2026-12-28T00:00:00.000Z',
            },
            {
              slug: 'macbook-air-m3',
              targetPriceVnd: 25_000_000,
              currentPriceVnd: 24_000_000,
              pinnedAt: '2026-12-28T00:00:00.000Z',
            },
          ],
        },
        initialSession: {
          [SMART_TARGET_HIT_STORAGE_KEY]: {
            '7': 'iphone-16-pro-256gb',
            '12': 'macbook-air-m3',
          },
          tab_7: {
            signal: {
              platform: 'shopee',
              canonicalUrl: url7,
              price: 27_000_000,
            },
            updatedAt: Date.now(),
            source: 'page',
          },
          lookup_tab_7: {
            matchStatus: 'exact_listing',
            masterProduct: {
              slug: 'iphone-16-pro-256gb',
              min_price: 27_000_000,
            },
            priceAssessment: {
              verdict: 'fair_price',
              label: 'Gia hop ly',
            },
          },
          tab_12: {
            signal: {
              platform: 'tiki',
              canonicalUrl: url12,
              price: 24_000_000,
            },
            updatedAt: Date.now(),
            source: 'page',
          },
          lookup_tab_12: {
            matchStatus: 'exact_listing',
            masterProduct: {
              slug: 'macbook-air-m3',
              min_price: 24_000_000,
            },
            priceAssessment: {
              verdict: 'fair_price',
              label: 'Gia hop ly',
            },
          },
        },
        tabUrls: { 7: url7, 12: url12 },
      });
      g.chrome = harness.chrome;

      await import(
        new URL('./service-worker.js?case=6097_live_toggle', import.meta.url)
          .href
      );
      await flushMicrotasks();

      // Seed tab 9 title to prove non-HIT tab is untouched.
      harness.titleByTab.set(9, 'Existing Tab 9 Title');

      // Non-local area and invalid locale values must be ignored.
      harness.emitStorageChanged(
        { [UI_LOCALE_STORAGE_KEY]: { oldValue: 'vi', newValue: 'en' } },
        'session'
      );
      harness.emitStorageChanged(
        { [UI_LOCALE_STORAGE_KEY]: { oldValue: 'vi', newValue: 'fr' } },
        'local'
      );
      await flushMicrotasks();
      assert.equal(harness.titleByTab.get(7), undefined);
      assert.equal(harness.titleByTab.get(12), undefined);

      // Valid vi -> en toggle refreshes both HIT tabs immediately.
      harness.localStore[UI_LOCALE_STORAGE_KEY] = 'en';
      harness.emitStorageChanged(
        { [UI_LOCALE_STORAGE_KEY]: { oldValue: 'vi', newValue: 'en' } },
        'local'
      );
      await flushMicrotasks();
      assert.equal(harness.titleByTab.get(7), 'Rate: Target price reached');
      assert.equal(harness.titleByTab.get(12), 'Rate: Target price reached');
      assert.equal(harness.titleByTab.get(9), 'Existing Tab 9 Title');

      // Toggle back en -> vi updates both HIT tabs back to Vietnamese.
      harness.localStore[UI_LOCALE_STORAGE_KEY] = 'vi';
      harness.emitStorageChanged(
        { [UI_LOCALE_STORAGE_KEY]: { oldValue: 'en', newValue: 'vi' } },
        'local'
      );
      await flushMicrotasks();
      assert.equal(
        harness.titleByTab.get(7),
        'Rate: \u0110\u00e3 ch\u1ea1m m\u1ee5c ti\u00eau gi\u00e1'
      );
      assert.equal(
        harness.titleByTab.get(12),
        'Rate: \u0110\u00e3 ch\u1ea1m m\u1ee5c ti\u00eau gi\u00e1'
      );

      // Simultaneous uiLocale ('vi' -> 'en') + pinnedAlerts update removing tab 7's pin:
      // tab 7 restores English default actionTitle; tab 12 refreshes to English HIT title.
      const prevPins = harness.localStore[PINNED_ALERTS_KEY];
      const remainingPins = [
        {
          slug: 'macbook-air-m3',
          targetPriceVnd: 25_000_000,
          currentPriceVnd: 24_000_000,
          pinnedAt: '2026-12-28T00:00:00.000Z',
        },
      ];
      harness.localStore[UI_LOCALE_STORAGE_KEY] = 'en';
      harness.localStore[PINNED_ALERTS_KEY] = remainingPins;
      harness.emitStorageChanged(
        {
          [UI_LOCALE_STORAGE_KEY]: { oldValue: 'vi', newValue: 'en' },
          [PINNED_ALERTS_KEY]: { oldValue: prevPins, newValue: remainingPins },
        },
        'local'
      );
      await flushMicrotasks(12);
      assert.equal(harness.titleByTab.get(7), enMessages.actionTitle.message);
      assert.equal(harness.titleByTab.get(12), 'Rate: Target price reached');
      assert.equal(harness.titleByTab.get(9), 'Existing Tab 9 Title');
    }

    // 3. removeClosedTabState prunes String(tabId) from every supersededByTab record
    //    and deletes empty pinnedPriceMeta entries while skipping no-op writes.
    {
      setUiLocale(null);
      const harness = createMockChromeHarness({
        runtimeId: 'rate-ext-6097-prune',
        initialLocal: { [UI_LOCALE_STORAGE_KEY]: 'en' },
        initialSession: {
          [SMART_TARGET_HIT_STORAGE_KEY]: { '7': 'slug-only-7' },
          [SMART_TARGET_PINNED_PRICE_META_KEY]: {
            'slug-multi': {
              supersededByTab: { '7': 29_000_000, '9': 28_000_000 },
            },
            'slug-only-7': {
              supersededByTab: { '7': 15_000_000 },
            },
            'slug-unavailable-7': {
              unavailable: true,
              supersededByTab: { '7': 12_000_000 },
            },
            'slug-other': {
              supersededByTab: { '9': 10_000_000 },
            },
            'slug-unavailable-only': {
              unavailable: true,
            },
          },
          tab_7: { signal: { canonicalUrl: 'https://shopee.vn/item-i.1.7' } },
          lookup_tab_7: { matchStatus: 'exact_listing' },
        },
      });
      g.chrome = harness.chrome;

      await import(
        new URL('./service-worker.js?case=6097_prune', import.meta.url).href
      );
      await flushMicrotasks();

      harness.emitTabRemoved(7);
      await flushMicrotasks(12);

      assert.deepEqual(
        harness.sessionStore[SMART_TARGET_PINNED_PRICE_META_KEY],
        {
          'slug-multi': {
            supersededByTab: { '9': 28_000_000 },
          },
          'slug-unavailable-7': {
            unavailable: true,
          },
          'slug-other': {
            supersededByTab: { '9': 10_000_000 },
          },
          'slug-unavailable-only': {
            unavailable: true,
          },
        }
      );
      assert.deepEqual(harness.sessionStore[SMART_TARGET_HIT_STORAGE_KEY], {});

      // Closing an unrelated tab must NOT write pinnedPriceMeta again.
      const setCountAfterTab7 = harness.sessionSetCalls.length;
      harness.emitTabRemoved(42);
      await flushMicrotasks(12);
      assert.equal(
        harness.sessionSetCalls.length,
        setCountAfterTab7,
        'no-op tab close must skip session.set writes'
      );

      // Closing tab 9 prunes the remaining supersededByTab records and leaves only unavailable entries.
      harness.emitTabRemoved(9);
      await flushMicrotasks(12);
      assert.deepEqual(
        harness.sessionStore[SMART_TARGET_PINNED_PRICE_META_KEY],
        {
          'slug-unavailable-7': {
            unavailable: true,
          },
          'slug-unavailable-only': {
            unavailable: true,
          },
        }
      );

      // Empty pinnedPriceMeta also skips writes cleanly.
      harness.sessionStore[SMART_TARGET_PINNED_PRICE_META_KEY] = {};
      const setCountBeforeEmpty = harness.sessionSetCalls.length;
      harness.emitTabRemoved(99);
      await flushMicrotasks(12);
      assert.equal(
        harness.sessionSetCalls.length,
        setCountBeforeEmpty,
        'empty pinnedPriceMeta close must skip session.set writes'
      );
    }

    // 4. Static hygiene guard: zero Unicode em-dashes / en-dashes.
    for (const fileName of [
      'service-worker.ts',
      'service-worker-locale-cleanup-wave198.test.ts',
    ]) {
      const content = fs.readFileSync(
        path.resolve(__dirname, fileName),
        'utf8'
      );
      assert.equal(
        /[\u2013\u2014]/.test(content),
        false,
        `${fileName} must not contain Unicode en-dash or em-dash characters`
      );
    }
  } finally {
    setUiLocale(null);
    if (prevChrome === undefined) {
      delete g.chrome;
    } else {
      g.chrome = prevChrome;
    }
  }
}

const isMain =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  runServiceWorkerLocaleCleanupWave198Tests()
    .then(() => {
      process.stdout.write(
        'All service-worker-locale-cleanup-wave198 tests passed.\n'
      );
    })
    .catch((err) => {
      process.stderr.write(
        `service-worker-locale-cleanup-wave198.test.ts failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`
      );
      process.exitCode = 1;
    });
}
