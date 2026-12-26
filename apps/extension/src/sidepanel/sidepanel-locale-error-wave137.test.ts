/// <reference types="node" />
import assert from 'node:assert/strict';
import viMessages from '../_locales/vi/messages.json';
import enMessages from '../_locales/en/messages.json';
import {
  escapeHtml,
  formatCatalogueEntry,
  setUiLocale,
  UI_LOCALE_STORAGE_KEY,
  type ExtensionUiLocale,
  type MessageKey,
} from '../i18n.js';

function msg(
  locale: ExtensionUiLocale,
  key: MessageKey,
  substitutions: readonly string[] = []
): string {
  const catalogue = locale === 'en' ? enMessages : viMessages;
  return formatCatalogueEntry(catalogue[key], substitutions);
}

interface FakeNode {
  id: string;
  tagName: string;
  innerHTML: string;
  textContent: string;
  value: string;
  checked: boolean;
  disabled: boolean;
  className: string;
  style: Record<string, string>;
  attrs: Map<string, string>;
  listeners: Map<string, Array<(e?: unknown) => void>>;
  addEventListener: (ev: string, fn: (e?: unknown) => void) => void;
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  querySelector: (sel: string) => FakeNode | null;
  querySelectorAll: (sel: string) => FakeNode[];
  click: () => void;
}

function createFakeNode(id: string, tagName = 'div'): FakeNode {
  const attrs = new Map<string, string>();
  const listeners = new Map<string, Array<(e?: unknown) => void>>();
  let html = '';
  let retryBtn: FakeNode | null = null;
  let variantBtns: FakeNode[] = [];

  const node: FakeNode = {
    id,
    tagName,
    get innerHTML() {
      return html;
    },
    set innerHTML(next: string) {
      html = next;
      retryBtn = next.includes('data-action="retry"')
        ? createFakeNode(`${id}-retry`, 'button')
        : null;
      variantBtns = [];
      for (const match of next.matchAll(
        /<button\b[^>]*\bclass="[^"]*\bvariant-btn\b[^"]*"[^>]*\bdata-variant="([^"]+)"/g
      )) {
        const variantVal = match[1] ?? '';
        if (variantVal) {
          const btn = createFakeNode(`${id}-variant-${variantVal}`, 'button');
          btn.setAttribute('data-variant', variantVal);
          variantBtns.push(btn);
        }
      }
    },
    textContent: '',
    value: '',
    checked: false,
    disabled: false,
    className: '',
    style: {},
    attrs,
    listeners,
    addEventListener(ev: string, fn: (e?: unknown) => void) {
      const list = listeners.get(ev) ?? [];
      list.push(fn);
      listeners.set(ev, list);
    },
    setAttribute(k: string, v: string) {
      attrs.set(k, v);
    },
    getAttribute(k: string) {
      return attrs.get(k) ?? null;
    },
    querySelector(sel: string) {
      if (sel === '[data-action="retry"]') {
        return retryBtn;
      }
      return null;
    },
    querySelectorAll(sel: string) {
      if (sel === '.variant-btn') {
        return variantBtns;
      }
      return [];
    },
    click() {
      for (const fn of listeners.get('click') ?? []) {
        fn();
      }
    },
  };
  return node;
}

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

async function flushMicrotasks(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

interface SidepanelHarnessOptions {
  caseTag: string;
  initialStorageLocale?: ExtensionUiLocale;
  deferLocaleStorageGet?: boolean;
  onFetchFull: (msg: Record<string, unknown>) => Promise<unknown> | unknown;
  onQuickQuery?: (msg: Record<string, unknown>) => Promise<unknown> | unknown;
}

interface SidepanelHarness {
  panelRoot: FakeNode;
  btnLangVi: FakeNode;
  btnLangEn: FakeNode;
  btnRefresh: FakeNode;
  formQuickInspect: FakeNode;
  inpQuickQuery: FakeNode;
  documentElement: { lang: string };
  sentMessages: Array<Record<string, unknown>>;
  savedLocales: ExtensionUiLocale[];
  emitStorageChange: (
    changes: Record<string, unknown>,
    areaName?: string
  ) => void;
  resolveLocaleHydration: (locale?: ExtensionUiLocale) => void;
  submitQuickQuery: (query: string) => void;
}

async function mountSidepanel(
  options: SidepanelHarnessOptions
): Promise<SidepanelHarness> {
  const g = globalThis as Record<string, unknown>;
  const elements = new Map<string, FakeNode>();
  const makeEl = (id: string, tagName = 'div') => {
    const el = createFakeNode(id, tagName);
    elements.set(id, el);
    return el;
  };

  const panelRoot = makeEl('panel-root');
  makeEl('pinned-alerts-slot');
  makeEl('deal-radar-slot');
  makeEl('merchant-trust-slot');
  const btnLangVi = makeEl('btn-lang-vi', 'button');
  const btnLangEn = makeEl('btn-lang-en', 'button');
  const btnRefresh = makeEl('btn-refresh', 'button');
  const formQuickInspect = makeEl('form-quick-inspect', 'form');
  const inpQuickQuery = makeEl('inp-quick-query', 'input');
  makeEl('chk-crowd-optin', 'input');
  makeEl('chk-checkout-guard', 'input');
  makeEl('inp-api-base', 'input');

  const domReadyListeners: Array<() => void> = [];
  const storageListeners: Array<
    (changes: Record<string, unknown>, areaName: string) => void
  > = [];
  const sentMessages: Array<Record<string, unknown>> = [];
  const savedLocales: ExtensionUiLocale[] = [];
  const documentElement = { lang: 'vi' };

  const localeHydrationDeferred = options.deferLocaleStorageGet
    ? createDeferred<Record<string, unknown>>()
    : null;

  g.document = {
    documentElement,
    title: '',
    addEventListener: (ev: string, fn: () => void) => {
      if (ev === 'DOMContentLoaded') domReadyListeners.push(fn);
    },
    getElementById: (id: string) => elements.get(id) ?? null,
    querySelectorAll: () => [],
    createElement: (tag: string) => createFakeNode(`created-${tag}`, tag),
  };

  g.fetch = async () =>
    new Response(null, {
      status: 204,
    });

  g.chrome = {
    i18n: {
      getMessage: () => '',
    },
    storage: {
      local: {
        get: async (keys: unknown) => {
          const isLocaleOnlyQuery =
            Array.isArray(keys) &&
            keys.length === 1 &&
            keys[0] === UI_LOCALE_STORAGE_KEY;
          if (isLocaleOnlyQuery) {
            if (localeHydrationDeferred) {
              return localeHydrationDeferred.promise;
            }
            return options.initialStorageLocale
              ? { [UI_LOCALE_STORAGE_KEY]: options.initialStorageLocale }
              : {};
          }
          return {
            apiBaseUrl: 'https://rate.vn',
            checkoutGuardEnabled: true,
          };
        },
        set: async (items: Record<string, unknown>) => {
          const saved = items[UI_LOCALE_STORAGE_KEY];
          if (saved === 'vi' || saved === 'en') {
            savedLocales.push(saved);
          }
        },
      },
      onChanged: {
        addListener: (
          fn: (changes: Record<string, unknown>, areaName: string) => void
        ) => {
          storageListeners.push(fn);
        },
      },
    },
    runtime: {
      sendMessage: async (msg: Record<string, unknown>) => {
        sentMessages.push(msg);
        if (msg.type === 'RATE_SIDEPANEL_FETCH_FULL') {
          return options.onFetchFull(msg);
        }
        if (msg.type === 'RATE_SIDEPANEL_QUICK_QUERY') {
          if (options.onQuickQuery) {
            return options.onQuickQuery(msg);
          }
          return { ok: false, status: 503 };
        }
        return { ok: false };
      },
    },
  };

  setUiLocale(null);
  await import(
    new URL(`./sidepanel.js?case=${options.caseTag}`, import.meta.url).href
  );
  const domReadyCb = domReadyListeners[0];
  assert.ok(domReadyCb, `${options.caseTag}: DOMContentLoaded must register`);
  domReadyCb();
  await flushMicrotasks();

  return {
    panelRoot,
    btnLangVi,
    btnLangEn,
    btnRefresh,
    formQuickInspect,
    inpQuickQuery,
    documentElement,
    sentMessages,
    savedLocales,
    emitStorageChange(changes: Record<string, unknown>, areaName = 'local') {
      for (const listener of storageListeners) {
        listener(changes, areaName);
      }
    },
    resolveLocaleHydration(locale?: ExtensionUiLocale) {
      if (!localeHydrationDeferred) return;
      localeHydrationDeferred.resolve(
        locale ? { [UI_LOCALE_STORAGE_KEY]: locale } : {}
      );
    },
    submitQuickQuery(query: string) {
      inpQuickQuery.value = query;
      for (const fn of formQuickInspect.listeners.get('submit') ?? []) {
        fn({ preventDefault() {} });
      }
    },
  };
}

const DEFAULT_SETTINGS = {
  apiBaseUrl: 'https://rate.vn',
  crowdContributeOptIn: false,
  checkoutGuardEnabled: true,
};

function countMessageType(
  sentMessages: ReadonlyArray<Record<string, unknown>>,
  type: string
): number {
  return sentMessages.filter((m) => m.type === type).length;
}

export async function runSidepanelLocaleErrorWave137Tests(): Promise<void> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);

  const g = globalThis as Record<string, unknown>;
  const prevChrome = g.chrome;
  const prevDocument = g.document;
  const prevFetch = g.fetch;

  const viErrorTitle = msg('vi', 'lookupErrorTitle');
  const enErrorTitle = msg('en', 'lookupErrorTitle');
  const viRetry = msg('vi', 'retry');
  const enRetry = msg('en', 'retry');
  const enServerError = msg('en', 'lookupErrorServer');
  const viNoProduct = msg('vi', 'noProductTitle');
  const enNoProduct = msg('en', 'noProductTitle');
  const viNotFound = msg('vi', 'notFoundTitle');
  const enNotFound = msg('en', 'notFoundTitle');
  const enNotFoundSearch = msg('en', 'notFoundSearch');
  const viObservedPrice = msg('vi', 'observedPrice');
  const enObservedPrice = msg('en', 'observedPrice');

  try {
    // -------------------------------------------------------------------------
    // 1. Failed quick-query error card: VI <-> EN re-renders in place, preserves
    //    quick-query Retry callback (sends RATE_SIDEPANEL_QUICK_QUERY, not
    //    RATE_SIDEPANEL_FETCH_FULL), and does not call RATE_SIDEPANEL_FETCH_FULL
    //    on toggle.
    // -------------------------------------------------------------------------
    {
      let quickQueryCalls = 0;
      const h = await mountSidepanel({
        caseTag: '5232_quick_query_error_locale',
        initialStorageLocale: 'vi',
        onFetchFull: () => ({
          ok: true,
          settings: DEFAULT_SETTINGS,
          signal: null,
          data: null,
        }),
        onQuickQuery: () => {
          quickQueryCalls += 1;
          return {
            ok: false,
            status: 503,
            settings: DEFAULT_SETTINGS,
            signal: { title: 'iPhone 16 Pro Max' },
          };
        },
      });

      assert.equal(
        countMessageType(h.sentMessages, 'RATE_SIDEPANEL_FETCH_FULL'),
        1
      );

      h.submitQuickQuery('iPhone 16 Pro Max');
      await flushMicrotasks();

      assert.equal(quickQueryCalls, 1);
      assert.ok(h.panelRoot.innerHTML.includes(viErrorTitle));
      assert.ok(h.panelRoot.innerHTML.includes(viRetry));
      assert.ok(h.panelRoot.innerHTML.includes('iPhone 16 Pro Max'));

      const fetchCountBeforeToggle = countMessageType(
        h.sentMessages,
        'RATE_SIDEPANEL_FETCH_FULL'
      );

      // Toggle VI -> EN
      h.btnLangEn.click();
      await flushMicrotasks();

      assert.equal(h.documentElement.lang, 'en');
      assert.equal(h.btnLangEn.getAttribute('aria-pressed'), 'true');
      assert.equal(h.btnLangVi.getAttribute('aria-pressed'), 'false');
      assert.ok(
        h.panelRoot.innerHTML.includes(enErrorTitle),
        'Quick-query error card must re-render in English'
      );
      assert.ok(
        h.panelRoot.innerHTML.includes(enServerError),
        'Quick-query server error message must re-render in English'
      );
      assert.ok(
        h.panelRoot.innerHTML.includes(enRetry),
        'Retry button text must re-render in English'
      );
      assert.ok(h.panelRoot.innerHTML.includes('iPhone 16 Pro Max'));
      assert.equal(
        countMessageType(h.sentMessages, 'RATE_SIDEPANEL_FETCH_FULL'),
        fetchCountBeforeToggle,
        'Switching VI -> EN on error card must not call RATE_SIDEPANEL_FETCH_FULL'
      );

      // Click Retry while in EN -> must resend RATE_SIDEPANEL_QUICK_QUERY
      const retryBtnEn = h.panelRoot.querySelector('[data-action="retry"]');
      assert.ok(retryBtnEn, 'Retry button must exist after VI -> EN switch');
      retryBtnEn.click();
      await flushMicrotasks();

      assert.equal(quickQueryCalls, 2);
      assert.equal(
        countMessageType(h.sentMessages, 'RATE_SIDEPANEL_FETCH_FULL'),
        fetchCountBeforeToggle,
        'Quick-query Retry must not send RATE_SIDEPANEL_FETCH_FULL'
      );
      const lastQuickMsg = h.sentMessages[h.sentMessages.length - 1];
      assert.equal(lastQuickMsg?.type, 'RATE_SIDEPANEL_QUICK_QUERY');
      assert.equal(lastQuickMsg?.query, 'iPhone 16 Pro Max');

      // Toggle EN -> VI and verify Retry still triggers RATE_SIDEPANEL_QUICK_QUERY
      h.btnLangVi.click();
      await flushMicrotasks();

      assert.equal(h.documentElement.lang, 'vi');
      assert.ok(h.panelRoot.innerHTML.includes(viErrorTitle));
      assert.ok(h.panelRoot.innerHTML.includes(viRetry));
      assert.equal(
        countMessageType(h.sentMessages, 'RATE_SIDEPANEL_FETCH_FULL'),
        fetchCountBeforeToggle,
        'Switching EN -> VI on error card must not call RATE_SIDEPANEL_FETCH_FULL'
      );

      const retryBtnVi = h.panelRoot.querySelector('[data-action="retry"]');
      assert.ok(retryBtnVi, 'Retry button must exist after EN -> VI switch');
      retryBtnVi.click();
      await flushMicrotasks();
      assert.equal(quickQueryCalls, 3);
      assert.equal(
        countMessageType(h.sentMessages, 'RATE_SIDEPANEL_FETCH_FULL'),
        fetchCountBeforeToggle
      );
    }

    // -------------------------------------------------------------------------
    // 2. Failed tab lookup error card: VI <-> EN preserves error card, Retry
    //    button/callback, and retryAfterSeconds; recovering to content clears
    //    error state so subsequent toggles re-render content.
    // -------------------------------------------------------------------------
    {
      const viWait45 = msg('vi', 'lookupErrorRateLimitedWait', ['45']);
      const enWait45 = msg('en', 'lookupErrorRateLimitedWait', ['45']);
      let shouldFailTabLookup = true;
      const h = await mountSidepanel({
        caseTag: '5232_tab_lookup_error_locale',
        initialStorageLocale: 'vi',
        onFetchFull: () => {
          if (shouldFailTabLookup) {
            return {
              ok: false,
              status: 429,
              retryAfterSeconds: 45,
              settings: DEFAULT_SETTINGS,
              signal: { title: 'Galaxy S25 Ultra' },
            };
          }
          return {
            ok: true,
            settings: DEFAULT_SETTINGS,
            signal: {
              platform: 'shopee',
              canonicalUrl: 'https://shopee.vn/item-i.1.2',
              title: 'Galaxy S25 Ultra 256GB',
              price: 25_000_000,
            },
            data: {
              matchStatus: 'exact_listing',
              categorySlug: 'smartphones',
              masterProduct: {
                id: '11111111-1111-4111-8111-111111111111',
                slug: 'galaxy-s25-ultra',
                name: 'Galaxy S25 Ultra',
              },
              priceAssessment: {
                verdict: 'fair_price',
                badgeLabel: 'Fair',
                explanation: 'Fair price',
                observedPrice: 25_000_000,
                marketMedianPrice: 26_000_000,
              },
              selectedVariant: '256GB',
              variantCandidates: [
                { label: '256GB', minPrice: 25_000_000 },
                { label: '512GB', minPrice: 29_000_000 },
              ],
              allOffers: [],
            },
          };
        },
      });

      assert.equal(
        countMessageType(h.sentMessages, 'RATE_SIDEPANEL_FETCH_FULL'),
        1
      );
      assert.ok(h.panelRoot.innerHTML.includes(viErrorTitle));
      assert.ok(h.panelRoot.innerHTML.includes(viWait45));
      assert.ok(h.panelRoot.innerHTML.includes('Galaxy S25 Ultra'));

      // Toggle VI -> EN
      h.btnLangEn.click();
      await flushMicrotasks();

      assert.equal(
        countMessageType(h.sentMessages, 'RATE_SIDEPANEL_FETCH_FULL'),
        1,
        'Toggling locale on tab lookup error must not trigger RATE_SIDEPANEL_FETCH_FULL'
      );
      assert.ok(h.panelRoot.innerHTML.includes(enErrorTitle));
      assert.ok(
        h.panelRoot.innerHTML.includes(enWait45),
        'retryAfterSeconds must be preserved when re-rendering in English'
      );
      assert.ok(h.panelRoot.innerHTML.includes('Galaxy S25 Ultra'));
      assert.ok(h.panelRoot.innerHTML.includes(enRetry));

      // Toggle EN -> VI
      h.btnLangVi.click();
      await flushMicrotasks();
      assert.equal(
        countMessageType(h.sentMessages, 'RATE_SIDEPANEL_FETCH_FULL'),
        1
      );
      assert.ok(h.panelRoot.innerHTML.includes(viErrorTitle));
      assert.ok(h.panelRoot.innerHTML.includes(viWait45));

      // Click Retry -> now succeeds and clears error state
      shouldFailTabLookup = false;
      const retryBtn = h.panelRoot.querySelector('[data-action="retry"]');
      assert.ok(retryBtn);
      retryBtn.click();
      await flushMicrotasks();

      assert.equal(
        countMessageType(h.sentMessages, 'RATE_SIDEPANEL_FETCH_FULL'),
        2
      );
      assert.ok(h.panelRoot.innerHTML.includes(viObservedPrice));
      assert.equal(h.panelRoot.innerHTML.includes(viErrorTitle), false);

      // Toggle VI -> EN now re-renders product content in place (error state was cleared)
      h.btnLangEn.click();
      await flushMicrotasks();
      assert.equal(
        countMessageType(h.sentMessages, 'RATE_SIDEPANEL_FETCH_FULL'),
        2,
        'Locale switch on rendered product card must not trigger RATE_SIDEPANEL_FETCH_FULL'
      );
      assert.ok(h.panelRoot.innerHTML.includes(enObservedPrice));
      assert.equal(h.panelRoot.innerHTML.includes(enErrorTitle), false);

      // Preserved onSelectVariant still works after locale re-render
      const variantBtns = h.panelRoot.querySelectorAll('.variant-btn');
      const btn512 = variantBtns.find(
        (b) => b.getAttribute('data-variant') === '512GB'
      );
      assert.ok(btn512, 'Variant button must exist after locale re-render');
      btn512.click();
      await flushMicrotasks();
      assert.equal(
        countMessageType(h.sentMessages, 'RATE_SIDEPANEL_FETCH_FULL'),
        3
      );
      assert.equal(
        h.sentMessages[h.sentMessages.length - 1]?.selectedVariant,
        '512GB'
      );
    }

    // -------------------------------------------------------------------------
    // 3a. Non-product page (signal === null): VI <-> EN re-renders in place
    //     without sending redundant RATE_SIDEPANEL_FETCH_FULL.
    // -------------------------------------------------------------------------
    {
      const h = await mountSidepanel({
        caseTag: '5232_non_product_locale',
        initialStorageLocale: 'vi',
        onFetchFull: () => ({
          ok: true,
          settings: DEFAULT_SETTINGS,
          signal: null,
          data: null,
        }),
      });

      assert.equal(
        countMessageType(h.sentMessages, 'RATE_SIDEPANEL_FETCH_FULL'),
        1
      );
      assert.ok(h.panelRoot.innerHTML.includes(viNoProduct));

      h.btnLangEn.click();
      await flushMicrotasks();
      assert.equal(
        countMessageType(h.sentMessages, 'RATE_SIDEPANEL_FETCH_FULL'),
        1,
        'Non-product locale switch VI -> EN must not re-fetch'
      );
      assert.ok(h.panelRoot.innerHTML.includes(enNoProduct));

      h.btnLangVi.click();
      await flushMicrotasks();
      assert.equal(
        countMessageType(h.sentMessages, 'RATE_SIDEPANEL_FETCH_FULL'),
        1,
        'Non-product locale switch EN -> VI must not re-fetch'
      );
      assert.ok(h.panelRoot.innerHTML.includes(viNoProduct));
    }

    // -------------------------------------------------------------------------
    // 3b. Not-found / accessory card (lookup === null or accessory_skip):
    //     VI <-> EN re-renders in place without redundant RATE_SIDEPANEL_FETCH_FULL.
    // -------------------------------------------------------------------------
    {
      const h = await mountSidepanel({
        caseTag: '5232_not_found_locale',
        initialStorageLocale: 'vi',
        onFetchFull: () => ({
          ok: true,
          settings: DEFAULT_SETTINGS,
          signal: {
            platform: 'shopee',
            canonicalUrl: 'https://shopee.vn/item-i.1.99',
            title: 'Obscure Device X1',
            price: 4_500_000,
          },
          data: null,
        }),
      });

      assert.equal(
        countMessageType(h.sentMessages, 'RATE_SIDEPANEL_FETCH_FULL'),
        1
      );
      assert.ok(h.panelRoot.innerHTML.includes(viNotFound));

      h.btnLangEn.click();
      await flushMicrotasks();
      assert.equal(
        countMessageType(h.sentMessages, 'RATE_SIDEPANEL_FETCH_FULL'),
        1,
        'Not-found locale switch VI -> EN must not re-fetch'
      );
      assert.ok(h.panelRoot.innerHTML.includes(enNotFound));
      assert.ok(h.panelRoot.innerHTML.includes(enNotFoundSearch));

      h.btnLangVi.click();
      await flushMicrotasks();
      assert.equal(
        countMessageType(h.sentMessages, 'RATE_SIDEPANEL_FETCH_FULL'),
        1,
        'Not-found locale switch EN -> VI must not re-fetch'
      );
      assert.ok(h.panelRoot.innerHTML.includes(viNotFound));
    }

    // -------------------------------------------------------------------------
    // 4a. Manual EN click before hydrateUiLocale resolves (with stored 'vi'):
    //     late hydration must not overwrite the user's manual toggle.
    // -------------------------------------------------------------------------
    {
      const h = await mountSidepanel({
        caseTag: '5232_hydration_race_manual_en',
        deferLocaleStorageGet: true,
        onFetchFull: () => ({
          ok: false,
          status: 500,
          settings: DEFAULT_SETTINGS,
          signal: { title: 'Pixel 10 Pro' },
        }),
      });

      assert.ok(h.panelRoot.innerHTML.includes(viErrorTitle));

      // User manually clicks EN before hydration resolves
      h.btnLangEn.click();
      await flushMicrotasks();

      assert.equal(h.documentElement.lang, 'en');
      assert.ok(h.panelRoot.innerHTML.includes(enErrorTitle));
      assert.equal(h.savedLocales[h.savedLocales.length - 1], 'en');

      // Now delayed hydration settles with old stored value 'vi'
      h.resolveLocaleHydration('vi');
      await flushMicrotasks();

      assert.equal(
        h.documentElement.lang,
        'en',
        'Late hydration returning vi must not overwrite manual EN click'
      );
      assert.equal(h.btnLangEn.getAttribute('aria-pressed'), 'true');
      assert.ok(h.panelRoot.innerHTML.includes(enErrorTitle));
      assert.equal(
        countMessageType(h.sentMessages, 'RATE_SIDEPANEL_FETCH_FULL'),
        1
      );
    }

    // -------------------------------------------------------------------------
    // 4b. Manual VI click before hydrateUiLocale resolves (with stored 'en'):
    //     explicit VI click must also win over late hydration returning 'en'.
    // -------------------------------------------------------------------------
    {
      const h = await mountSidepanel({
        caseTag: '5232_hydration_race_manual_vi',
        deferLocaleStorageGet: true,
        onFetchFull: () => ({
          ok: false,
          status: 500,
          settings: DEFAULT_SETTINGS,
          signal: { title: 'Xiaomi 15 Ultra' },
        }),
      });

      assert.ok(h.panelRoot.innerHTML.includes(viErrorTitle));

      // User explicitly clicks VI while hydration (which will return 'en') is still pending
      h.btnLangVi.click();
      await flushMicrotasks();
      assert.equal(h.savedLocales[h.savedLocales.length - 1], 'vi');

      // Delayed hydration settles with stored 'en'
      h.resolveLocaleHydration('en');
      await flushMicrotasks();

      assert.equal(
        h.documentElement.lang,
        'vi',
        'Late hydration returning en must not overwrite manual VI click'
      );
      assert.equal(h.btnLangVi.getAttribute('aria-pressed'), 'true');
      assert.ok(h.panelRoot.innerHTML.includes(viErrorTitle));
      assert.equal(
        countMessageType(h.sentMessages, 'RATE_SIDEPANEL_FETCH_FULL'),
        1
      );
    }

    // -------------------------------------------------------------------------
    // 4c. No manual click: error card renders in 'vi' first, then
    //     hydrateUiLocale('vi') resolves to 'en' -> error card re-renders in
    //     English without calling RATE_SIDEPANEL_FETCH_FULL and keeps Retry.
    // -------------------------------------------------------------------------
    {
      const enWait30 = msg('en', 'lookupErrorRateLimitedWait', ['30']);
      const h = await mountSidepanel({
        caseTag: '5232_hydration_en_updates_error',
        deferLocaleStorageGet: true,
        onFetchFull: () => ({
          ok: false,
          status: 429,
          retryAfterSeconds: 30,
          settings: DEFAULT_SETTINGS,
          signal: { title: 'MacBook Air M4' },
        }),
      });

      assert.equal(
        countMessageType(h.sentMessages, 'RATE_SIDEPANEL_FETCH_FULL'),
        1
      );
      assert.ok(h.panelRoot.innerHTML.includes(viErrorTitle));
      assert.ok(h.panelRoot.innerHTML.includes('30'));

      // Hydration resolves to 'en' after error card is already on screen
      h.resolveLocaleHydration('en');
      await flushMicrotasks();

      assert.equal(h.documentElement.lang, 'en');
      assert.equal(h.btnLangEn.getAttribute('aria-pressed'), 'true');
      assert.ok(
        h.panelRoot.innerHTML.includes(enErrorTitle),
        'Late hydration to en must re-render existing error card in English'
      );
      assert.ok(h.panelRoot.innerHTML.includes(enWait30));
      assert.ok(h.panelRoot.innerHTML.includes('MacBook Air M4'));
      assert.equal(
        countMessageType(h.sentMessages, 'RATE_SIDEPANEL_FETCH_FULL'),
        1,
        'Hydration re-render of error card must not re-fetch'
      );

      const retryBtn = h.panelRoot.querySelector('[data-action="retry"]');
      assert.ok(
        retryBtn,
        'Retry button must stay bound after hydration re-render'
      );
      retryBtn.click();
      await flushMicrotasks();
      assert.equal(
        countMessageType(h.sentMessages, 'RATE_SIDEPANEL_FETCH_FULL'),
        2
      );
    }

    // -------------------------------------------------------------------------
    // 5. External chrome.storage.onChanged updates to UI_LOCALE_STORAGE_KEY
    //    re-render an active error card in place without dropping it or
    //    re-fetching, and advance localeMutationSeq against late hydration.
    // -------------------------------------------------------------------------
    {
      const enWait60 = msg('en', 'lookupErrorRateLimitedWait', ['60']);
      let quickCalls = 0;
      const h = await mountSidepanel({
        caseTag: '5232_storage_onchanged_error',
        deferLocaleStorageGet: true,
        onFetchFull: () => ({
          ok: true,
          settings: DEFAULT_SETTINGS,
          signal: null,
          data: null,
        }),
        onQuickQuery: () => {
          quickCalls += 1;
          return {
            ok: false,
            status: 429,
            retryAfterSeconds: 60,
            settings: DEFAULT_SETTINGS,
            signal: { title: 'Sony WH-1000XM6' },
          };
        },
      });

      h.submitQuickQuery('Sony WH-1000XM6');
      await flushMicrotasks();
      assert.equal(quickCalls, 1);
      assert.ok(h.panelRoot.innerHTML.includes(viErrorTitle));

      const fetchCountBeforeStorageEvent = countMessageType(
        h.sentMessages,
        'RATE_SIDEPANEL_FETCH_FULL'
      );

      // External tab switches locale to 'en' via chrome.storage.local
      h.emitStorageChange({
        [UI_LOCALE_STORAGE_KEY]: { oldValue: 'vi', newValue: 'en' },
      });
      await flushMicrotasks();

      assert.equal(h.documentElement.lang, 'en');
      assert.equal(h.btnLangEn.getAttribute('aria-pressed'), 'true');
      assert.ok(
        h.panelRoot.innerHTML.includes(enErrorTitle),
        'storage.onChanged locale update must re-render active error card in English'
      );
      assert.ok(h.panelRoot.innerHTML.includes(enWait60));
      assert.ok(h.panelRoot.innerHTML.includes('Sony WH-1000XM6'));
      assert.equal(
        countMessageType(h.sentMessages, 'RATE_SIDEPANEL_FETCH_FULL'),
        fetchCountBeforeStorageEvent,
        'storage.onChanged locale update on error card must not call RATE_SIDEPANEL_FETCH_FULL'
      );

      // Late hydration returning 'vi' must NOT clobber the storage.onChanged 'en' update
      h.resolveLocaleHydration('vi');
      await flushMicrotasks();
      assert.equal(h.documentElement.lang, 'en');
      assert.ok(h.panelRoot.innerHTML.includes(enErrorTitle));

      // Retry button still re-sends quick query (not tab lookup)
      const retryBtn = h.panelRoot.querySelector('[data-action="retry"]');
      assert.ok(retryBtn);
      retryBtn.click();
      await flushMicrotasks();
      assert.equal(quickCalls, 2);
      assert.equal(
        countMessageType(h.sentMessages, 'RATE_SIDEPANEL_FETCH_FULL'),
        fetchCountBeforeStorageEvent
      );
    }

    // -------------------------------------------------------------------------
    // 6. Toggling locale while RATE_SIDEPANEL_QUICK_QUERY is still in flight
    //    repaints the translated loading card without reverting to the prior
    //    view or cancelling the pending query via loadSidePanel.
    // -------------------------------------------------------------------------
    {
      const viLoading = escapeHtml(
        msg('vi', 'quickLookupLoading', ['iPad Pro M4'])
      );
      const enLoading = escapeHtml(
        msg('en', 'quickLookupLoading', ['iPad Pro M4'])
      );
      const quickDeferred = createDeferred<unknown>();
      const h = await mountSidepanel({
        caseTag: '5232_quick_query_loading_locale',
        initialStorageLocale: 'vi',
        onFetchFull: () => ({
          ok: false,
          status: 500,
          settings: DEFAULT_SETTINGS,
          signal: { title: 'Old Error Item' },
        }),
        onQuickQuery: () => quickDeferred.promise,
      });

      assert.equal(
        countMessageType(h.sentMessages, 'RATE_SIDEPANEL_FETCH_FULL'),
        1
      );
      assert.ok(h.panelRoot.innerHTML.includes(viErrorTitle));

      // Start quick query and keep it in flight
      h.submitQuickQuery('iPad Pro M4');
      await flushMicrotasks(4);
      assert.ok(h.panelRoot.innerHTML.includes(viLoading));

      // Toggle VI -> EN while quick query is still pending
      h.btnLangEn.click();
      await flushMicrotasks(4);
      assert.ok(
        h.panelRoot.innerHTML.includes(enLoading),
        'Locale switch during quick query loading must repaint translated loading card'
      );
      assert.equal(
        h.panelRoot.innerHTML.includes(enErrorTitle),
        false,
        'Locale switch during quick query loading must not revert to prior error card'
      );
      assert.equal(
        countMessageType(h.sentMessages, 'RATE_SIDEPANEL_FETCH_FULL'),
        1,
        'Locale switch during quick query loading must not trigger loadSidePanel'
      );

      // Now pending quick query resolves with an error -> renders in EN (not dropped!)
      quickDeferred.resolve({
        ok: false,
        status: 503,
        settings: DEFAULT_SETTINGS,
        signal: { title: 'iPad Pro M4' },
      });
      await flushMicrotasks();
      assert.ok(h.panelRoot.innerHTML.includes(enErrorTitle));
      assert.ok(h.panelRoot.innerHTML.includes('iPad Pro M4'));
    }

    // -------------------------------------------------------------------------
    // 7. Same-locale storage.onChanged ('vi' while displaying 'vi') still bumps
    //    i18n uiLocaleRevision so late conflicting hydration ('en') cannot
    //    desync activeUiLocale from displayedUiLocale.
    // -------------------------------------------------------------------------
    {
      const h = await mountSidepanel({
        caseTag: '5232_same_locale_storage_beats_hydration',
        deferLocaleStorageGet: true,
        onFetchFull: () => ({
          ok: false,
          status: 500,
          settings: DEFAULT_SETTINGS,
          signal: { title: 'Nothing Phone 3' },
        }),
      });

      assert.equal(h.documentElement.lang, 'vi');
      assert.ok(h.panelRoot.innerHTML.includes(viErrorTitle));

      // External same-locale 'vi' update arrives before stale 'en' hydration resolves
      h.emitStorageChange({
        [UI_LOCALE_STORAGE_KEY]: { oldValue: 'en', newValue: 'vi' },
      });
      await flushMicrotasks();

      // Stale hydration now resolves with 'en'
      h.resolveLocaleHydration('en');
      await flushMicrotasks();

      // Trigger a fresh lookup via Retry and verify it STILL renders in Vietnamese
      const retryBtn = h.panelRoot.querySelector('[data-action="retry"]');
      assert.ok(retryBtn);
      retryBtn.click();
      await flushMicrotasks();

      assert.equal(h.documentElement.lang, 'vi');
      assert.ok(
        h.panelRoot.innerHTML.includes(viErrorTitle),
        'Subsequent renders must remain in Vietnamese after same-locale storage update'
      );
      assert.equal(h.panelRoot.innerHTML.includes(enErrorTitle), false);
    }

    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(
      unhandled,
      [],
      `Expected zero unhandled rejections, got: ${unhandled.map(String).join('; ')}`
    );
  } finally {
    process.off('unhandledRejection', onUnhandled);
    setUiLocale(null);
    if (prevChrome === undefined) {
      delete g.chrome;
    } else {
      g.chrome = prevChrome;
    }
    if (prevDocument === undefined) {
      delete g.document;
    } else {
      g.document = prevDocument;
    }
    if (prevFetch === undefined) {
      delete g.fetch;
    } else {
      g.fetch = prevFetch;
    }
  }
}
