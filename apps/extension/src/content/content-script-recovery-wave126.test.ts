/// <reference types="node" />
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

interface FakeElement {
  tagName: string;
  id: string;
  className: string;
  type: string;
  href: string;
  target: string;
  rel: string;
  textContent: string;
  innerHTML: string;
  attrs: Record<string, string>;
  children: FakeElement[];
  shadowRoot: FakeElement | null;
  parent: FakeElement | null;
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  hasAttribute: (k: string) => boolean;
  appendChild: (child: FakeElement) => FakeElement;
  replaceChildren: () => void;
  attachShadow: () => FakeElement;
  addEventListener: (ev: string, fn: (...args: unknown[]) => void) => void;
  getElementById: (id: string) => FakeElement | null;
  remove: () => void;
}

function makeFakeElement(tag: string): FakeElement {
  const el: FakeElement = {
    tagName: tag.toUpperCase(),
    id: '',
    className: '',
    type: '',
    href: '',
    target: '',
    rel: '',
    textContent: '',
    innerHTML: '',
    attrs: {},
    children: [],
    shadowRoot: null,
    parent: null,
    setAttribute(k: string, v: string) {
      this.attrs[k] = v;
    },
    getAttribute(k: string) {
      return Object.hasOwn(this.attrs, k) ? this.attrs[k]! : null;
    },
    hasAttribute(k: string) {
      return Object.hasOwn(this.attrs, k);
    },
    appendChild(child: FakeElement) {
      child.parent = this;
      this.children.push(child);
      return child;
    },
    replaceChildren() {
      for (const child of this.children) {
        child.parent = null;
      }
      this.children.length = 0;
    },
    attachShadow() {
      if (!this.shadowRoot) {
        this.shadowRoot = makeFakeElement('#shadow-root');
      }
      return this.shadowRoot;
    },
    addEventListener() {},
    getElementById(targetId: string): FakeElement | null {
      for (const child of this.children) {
        if (child.id === targetId) return child;
        const nested = child.getElementById(targetId);
        if (nested) return nested;
      }
      return null;
    },
    remove() {
      if (!this.parent) return;
      const idx = this.parent.children.indexOf(this);
      if (idx >= 0) {
        this.parent.children.splice(idx, 1);
      }
      this.parent = null;
    },
  };
  return el;
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

export function makeValidLookupData(name = 'iPhone 16 Pro Max 256GB') {
  return {
    matchStatus: 'exact_listing',
    isAccessoryOrPart: false,
    master: {
      id: 'master-1',
      name,
      slug: 'iphone-16-pro-max',
      canonicalUrl: 'https://rate.vn/smartphones/iphone-16-pro-max',
      averageRating: 4.8,
      reviewCount: 120,
    },
    priceAssessment: {
      verdict: 'genuine_deal',
      badgeLabel: 'Genuine deal',
      explanation: 'Good price vs 90-day median',
      currentPrice: 29_990_000,
      marketMedianPrice: 31_990_000,
      currency: 'VND',
    },
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface ContentScriptHarnessOptions {
  caseTag: string;
  initialUrl: string;
  initialTitle?: string;
  initialBody?: FakeElement | null | 'throw';
  sendMessageImpl: (msg: Record<string, unknown>) => unknown;
}

export interface ContentScriptHarness {
  bodyEl: FakeElement;
  setBody: (next: FakeElement | null) => void;
  setUrl: (url: string, title?: string) => void;
  setCartItemTitle: (title: string) => void;
  setSendMessageImpl: (fn: (msg: Record<string, unknown>) => unknown) => void;
  sentMessages: Array<Record<string, unknown>>;
  observeCalls: Array<{ target: unknown; options: unknown }>;
  docListeners: Map<string, Array<{ fn: () => void; opts: unknown }>>;
  windowListeners: Map<string, () => void>;
  fireStorageChange: (changes: Record<string, unknown>) => void;
  triggerMutation: () => void;
  fireDomContentLoaded: () => void;
  flushRaf: () => Promise<void>;
  flushTimersAndRaf: () => Promise<void>;
  restore: () => void;
}

export async function mountContentScript(
  options: ContentScriptHarnessOptions
): Promise<ContentScriptHarness> {
  const g = globalThis as Record<string, unknown>;
  const savedKeys = [
    'chrome',
    'window',
    'document',
    'MutationObserver',
    'requestAnimationFrame',
    'setTimeout',
    'clearTimeout',
  ] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of savedKeys) {
    saved.set(key, Object.getOwnPropertyDescriptor(g, key));
  }
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;

  const bodyEl =
    options.initialBody && options.initialBody !== 'throw'
      ? options.initialBody
      : makeFakeElement('body');
  let bodyState: FakeElement | null | 'throw' =
    options.initialBody === undefined ? bodyEl : options.initialBody;
  let currentHref = options.initialUrl;
  let currentTitle = options.initialTitle ?? 'iPhone 16 Pro Max 256GB | Shopee';
  let cartItemTitle = 'iPhone 16 Pro Max 256GB';
  let sendMessageFn = options.sendMessageImpl;

  const sentMessages: Array<Record<string, unknown>> = [];
  const observeCalls: Array<{ target: unknown; options: unknown }> = [];
  const observerCallbacks: Array<() => void> = [];
  const docListeners = new Map<
    string,
    Array<{ fn: () => void; opts: unknown }>
  >();
  const windowListeners = new Map<string, () => void>();
  const storageListeners: Array<(changes: unknown, area: string) => void> = [];
  const rafQueue: Array<() => unknown> = [];
  const pendingTimers = new Map<number, () => void>();
  let nextTimerId = 1;

  g.setTimeout = (fn: () => void) => {
    const id = nextTimerId++;
    pendingTimers.set(id, fn);
    return id;
  };
  g.clearTimeout = (id: unknown) => {
    if (typeof id === 'number') {
      pendingTimers.delete(id);
    }
  };
  g.requestAnimationFrame = (cb: () => unknown) => {
    rafQueue.push(cb);
    return rafQueue.length;
  };
  g.MutationObserver = class {
    private readonly cb: () => void;
    constructor(cb: () => void) {
      this.cb = cb;
      observerCallbacks.push(cb);
    }
    observe(target: unknown, opts: unknown) {
      observeCalls.push({ target, options: opts });
    }
    disconnect() {}
  };
  g.window = {
    location: {
      get href() {
        return currentHref;
      },
    },
    addEventListener: (event: string, fn: () => void) => {
      windowListeners.set(event, fn);
    },
  };
  g.document = {
    get body() {
      if (bodyState === 'throw') {
        throw new Error('host document.body getter boom');
      }
      return bodyState;
    },
    prerendering: false,
    get title() {
      return currentTitle;
    },
    addEventListener: (event: string, fn: () => void, opts?: unknown) => {
      const list = docListeners.get(event) ?? [];
      list.push({ fn, opts });
      docListeners.set(event, list);
    },
    getElementById: (id: string) =>
      bodyState && bodyState !== 'throw' ? bodyState.getElementById(id) : null,
    createElement: (tag: string) => makeFakeElement(tag),
    querySelector: (selector: string) => {
      if (currentHref.includes('/cart')) return null;
      if (selector === 'h1') {
        return { textContent: currentTitle.replace(/\s*\|\s*Shopee$/, '') };
      }
      return null;
    },
    querySelectorAll: (selector: string) => {
      if (currentHref.includes('/cart') && selector === '.cart-item') {
        const anchorNode = {
          nodeType: 1,
          tagName: 'A',
          textContent: cartItemTitle,
          getAttribute: (attr: string) =>
            attr === 'href' ? 'https://shopee.vn/iphone-16-i.1.2' : null,
          hasAttribute: () => false,
          querySelector: () => null,
          querySelectorAll: () => [],
        };
        const priceNode = {
          nodeType: 1,
          tagName: 'SPAN',
          textContent: '29.990.000\u20ab',
          getAttribute: () => null,
          hasAttribute: () => false,
          querySelector: () => null,
          querySelectorAll: () => [],
        };
        return [
          {
            nodeType: 1,
            tagName: 'DIV',
            textContent: `${cartItemTitle} 29.990.000\u20ab`,
            querySelector: (sub: string) =>
              sub.includes('a') ? anchorNode : priceNode,
            querySelectorAll: (sub: string) =>
              sub.includes('a') ? [anchorNode] : [priceNode],
            getAttribute: () => null,
            hasAttribute: () => false,
          },
        ];
      }
      return [];
    },
  };
  g.chrome = {
    i18n: { getMessage: () => '' },
    runtime: {
      sendMessage: (msg: Record<string, unknown>) => {
        sentMessages.push(msg);
        return sendMessageFn(msg);
      },
    },
    storage: {
      local: {
        get: async () => ({ checkoutGuardEnabled: true }),
      },
      onChanged: {
        addListener: (fn: (changes: unknown, area: string) => void) => {
          storageListeners.push(fn);
        },
      },
    },
  };

  const restore = () => {
    pendingTimers.clear();
    rafQueue.length = 0;
    g.setTimeout = realSetTimeout;
    g.clearTimeout = realClearTimeout;
    for (const key of savedKeys) {
      const desc = saved.get(key);
      if (desc) {
        Object.defineProperty(g, key, desc);
      } else {
        delete g[key];
      }
    }
  };

  try {
    await import(
      new URL(`./content-script.js?case=${options.caseTag}`, import.meta.url)
        .href
    );
  } catch (err) {
    restore();
    throw err;
  }

  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i += 1) {
      await new Promise<void>((resolve) => realSetTimeout(resolve, 0));
    }
  };

  const flushRaf = async () => {
    for (let i = 0; i < 10; i += 1) {
      const batch = rafQueue.splice(0, rafQueue.length);
      for (const cb of batch) {
        // Call the callback exactly like browser requestAnimationFrame does:
        // do NOT await its return value so any unhandled rejection in an async
        // rAF callback surfaces on process 'unhandledRejection'.
        cb();
      }
      await flushMicrotasks();
      if (rafQueue.length === 0 && i >= 2) break;
    }
  };

  const flushTimersAndRaf = async () => {
    for (let i = 0; i < 6; i += 1) {
      const entries = [...pendingTimers.entries()];
      pendingTimers.clear();
      for (const [, fn] of entries) {
        fn();
      }
      await flushRaf();
      if (pendingTimers.size === 0 && rafQueue.length === 0) break;
    }
  };

  return {
    bodyEl,
    setBody(next: FakeElement | null) {
      bodyState = next;
    },
    setUrl(url: string, title?: string) {
      currentHref = url;
      if (title !== undefined) currentTitle = title;
    },
    setCartItemTitle(title: string) {
      cartItemTitle = title;
    },
    setSendMessageImpl(fn: (msg: Record<string, unknown>) => unknown) {
      sendMessageFn = fn;
    },
    sentMessages,
    observeCalls,
    docListeners,
    windowListeners,
    fireStorageChange(changes: Record<string, unknown>) {
      for (const fn of storageListeners) {
        fn(changes, 'local');
      }
    },
    triggerMutation() {
      for (const cb of observerCallbacks) {
        cb();
      }
    },
    fireDomContentLoaded() {
      const list = docListeners.get('DOMContentLoaded') ?? [];
      for (const entry of list) {
        entry.fn();
      }
    },
    flushRaf,
    flushTimersAndRaf,
    restore,
  };
}

export async function runContentScriptRecoveryWave126Tests(): Promise<void> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);

  try {
    // 1. Async rejection and synchronous throw from chrome.runtime.sendMessage
    //    reset lastProcessedSignature so DOM mutations and navigation retry cleanly.
    {
      let mode: 'reject' | 'sync-throw' | 'ok' = 'reject';
      const harness = await mountContentScript({
        caseTag: '5083-send-throw',
        initialUrl: 'https://shopee.vn/iphone-16-pro-max-256gb-i.111.222',
        sendMessageImpl: () => {
          if (mode === 'reject') {
            return Promise.reject(new Error('Extension context invalidated'));
          }
          if (mode === 'sync-throw') {
            throw new Error('Synchronous sendMessage failure');
          }
          return Promise.resolve({ ok: true, data: makeValidLookupData() });
        },
      });
      try {
        await harness.flushRaf();
        assert.equal(harness.sentMessages.length, 1);
        assert.equal(
          harness.bodyEl.getElementById('rate-vn-trust-pill-host'),
          null,
          'Rejected lookup must not render trust pill'
        );

        // Next mutation retries because lastProcessedSignature was reset on rejection
        mode = 'sync-throw';
        harness.triggerMutation();
        await harness.flushTimersAndRaf();
        assert.equal(
          harness.sentMessages.length,
          2,
          'DOM mutation must retry lookup after async sendMessage rejection'
        );
        assert.equal(
          harness.bodyEl.getElementById('rate-vn-trust-pill-host'),
          null
        );

        // Next navigation retries because lastProcessedSignature was reset on sync throw
        mode = 'ok';
        harness.windowListeners.get('popstate')?.();
        await harness.flushRaf();
        assert.equal(
          harness.sentMessages.length,
          3,
          'Navigation must retry lookup after synchronous sendMessage throw'
        );
        assert.ok(
          harness.bodyEl.getElementById('rate-vn-trust-pill-host'),
          'Recovered lookup must mount trust pill'
        );

        // Subsequent mutation on the same already-succeeded signature must NOT spam retries
        harness.triggerMutation();
        await harness.flushTimersAndRaf();
        assert.equal(
          harness.sentMessages.length,
          3,
          'Succeeded signature must remain deduplicated'
        );

        // Navigating to a non-product page after a failed lookup on another product
        // must still emit RATE_PRODUCT_CLEARED so service-worker state does not go stale.
        harness.setUrl(
          'https://shopee.vn/second-product-i.333.444',
          'Second Product | Shopee'
        );
        mode = 'reject';
        harness.windowListeners.get('popstate')?.();
        await harness.flushRaf();
        assert.equal(harness.sentMessages.length, 4);

        harness.setUrl('https://shopee.vn/', 'Shopee Home');
        harness.windowListeners.get('popstate')?.();
        await harness.flushRaf();
        const clearedMessages = harness.sentMessages.filter(
          (m) => m.type === 'RATE_PRODUCT_CLEARED'
        );
        assert.equal(
          clearedMessages.length,
          1,
          'Navigating to a non-product page after sendMessage throw must still emit RATE_PRODUCT_CLEARED'
        );
      } finally {
        harness.restore();
      }
    }

    // 2. Generation guard on throw: a stale lookup rejection must NOT clobber
    //    a newer product's pill or lastProcessedSignature.
    {
      const firstDeferred = createDeferred<unknown>();
      let callCount = 0;
      const harness = await mountContentScript({
        caseTag: '5083-gen-guard',
        initialUrl: 'https://shopee.vn/product-a-i.10.20',
        initialTitle: 'Product A Phone | Shopee',
        sendMessageImpl: () => {
          callCount += 1;
          if (callCount === 1) {
            return firstDeferred.promise;
          }
          return Promise.resolve({
            ok: true,
            data: makeValidLookupData('Product B Laptop'),
          });
        },
      });
      try {
        await harness.flushRaf();
        assert.equal(harness.sentMessages.length, 1);

        // Navigate to Product B before Product A settles
        harness.setUrl(
          'https://shopee.vn/product-b-i.30.40',
          'Product B Laptop | Shopee'
        );
        harness.windowListeners.get('popstate')?.();
        await harness.flushRaf();
        assert.equal(harness.sentMessages.length, 2);
        assert.ok(
          harness.bodyEl.getElementById('rate-vn-trust-pill-host'),
          'Product B pill must be mounted'
        );

        // Now Product A's stale lookup rejects late
        firstDeferred.reject(new Error('Late worker restart error'));
        await harness.flushRaf();

        assert.ok(
          harness.bodyEl.getElementById('rate-vn-trust-pill-host'),
          'Stale rejection must not remove newer product pill'
        );

        // Product B's signature must remain intact (no duplicate lookup on popstate)
        harness.windowListeners.get('popstate')?.();
        await harness.flushRaf();
        assert.equal(
          harness.sentMessages.length,
          2,
          'Stale rejection must not reset newer product signature'
        );
      } finally {
        harness.restore();
      }
    }

    // 3. Malformed / non-record lookup responses reset lastProcessedSignature
    //    and allow retry, while valid { ok: true, data: null } stays deduplicated.
    {
      const malformedResponses: Array<{ label: string; value: unknown }> = [
        { label: 'null', value: null },
        { label: 'undefined', value: undefined },
        { label: 'string primitive', value: 'bad-response' },
        { label: 'number primitive', value: 42 },
        { label: 'array', value: [] },
        { label: 'Date instance', value: new Date() },
        { label: 'revoked Proxy', value: makeRevokedProxy({}) },
        { label: 'empty object missing ok', value: {} },
        { label: 'non-boolean ok', value: { ok: 'true', data: {} } },
        {
          label: 'invalid status type when ok=false',
          value: { ok: false, status: 'bad' },
        },
        {
          label: 'primitive data when ok=true',
          value: { ok: true, data: 'x' },
        },
        { label: 'array data when ok=true', value: { ok: true, data: [] } },
        {
          label: 'revoked Proxy data when ok=true',
          value: { ok: true, data: makeRevokedProxy({}) },
        },
      ];

      let nextResponse: unknown = malformedResponses[0]!.value;
      const harness = await mountContentScript({
        caseTag: '5083-malformed-responses',
        initialUrl: 'https://shopee.vn/samsung-s25-ultra-i.555.666',
        initialTitle: 'Samsung Galaxy S25 Ultra 256GB | Shopee',
        sendMessageImpl: () => Promise.resolve(nextResponse),
      });
      try {
        await harness.flushRaf();
        assert.equal(
          harness.sentMessages.length,
          1,
          `Initial malformed (${malformedResponses[0]!.label}) sends lookup`
        );
        assert.equal(
          harness.bodyEl.getElementById('rate-vn-trust-pill-host'),
          null
        );

        let expectedCalls = 1;
        for (let i = 1; i < malformedResponses.length; i += 1) {
          const entry = malformedResponses[i]!;
          nextResponse = entry.value;
          harness.triggerMutation();
          await harness.flushTimersAndRaf();
          expectedCalls += 1;
          assert.equal(
            harness.sentMessages.length,
            expectedCalls,
            `Retry must proceed after malformed response: ${malformedResponses[i - 1]!.label}`
          );
          assert.equal(
            harness.bodyEl.getElementById('rate-vn-trust-pill-host'),
            null,
            `Malformed response (${entry.label}) must not mount trust pill`
          );
        }

        // Finally recover with a valid lookup response
        nextResponse = {
          ok: true,
          data: makeValidLookupData('Samsung Galaxy S25 Ultra 256GB'),
        };
        harness.windowListeners.get('popstate')?.();
        await harness.flushRaf();
        expectedCalls += 1;
        assert.equal(
          harness.sentMessages.length,
          expectedCalls,
          'Recovery lookup must execute after final malformed response'
        );
        assert.ok(
          harness.bodyEl.getElementById('rate-vn-trust-pill-host'),
          'Trust pill must render after recovery'
        );

        // Switch to another product where service worker returns valid { ok: true, data: null }
        harness.setUrl(
          'https://shopee.vn/unmatched-item-i.777.888',
          'Unmatched Gadget | Shopee'
        );
        nextResponse = { ok: true, data: null };
        harness.windowListeners.get('popstate')?.();
        await harness.flushRaf();
        expectedCalls += 1;
        assert.equal(harness.sentMessages.length, expectedCalls);
        assert.equal(
          harness.bodyEl.getElementById('rate-vn-trust-pill-host'),
          null
        );

        // Valid unmatched response keeps signature deduplicated on further mutations
        harness.triggerMutation();
        await harness.flushTimersAndRaf();
        assert.equal(
          harness.sentMessages.length,
          expectedCalls,
          'Valid { ok: true, data: null } must not cause infinite retry loop'
        );
      } finally {
        harness.restore();
      }
    }

    // 4. Checkout cart malformed plain-object response (missing boolean ok)
    //    resets lastCheckoutSignature so retry works.
    {
      let checkoutAttempt = 0;
      const harness = await mountContentScript({
        caseTag: '5083-checkout-malformed',
        initialUrl: 'https://shopee.vn/cart',
        initialTitle: 'Shopee Cart',
        sendMessageImpl: () => {
          checkoutAttempt += 1;
          if (checkoutAttempt === 1) {
            return Promise.resolve({ warnings: [] });
          }
          return Promise.resolve({
            ok: true,
            enabled: true,
            warnings: [
              {
                itemTitle: 'iPhone 16 Pro Max 256GB',
                reason: 'markup_trap',
                markupPct: 25,
                referencePriceVnd: 24_000_000,
                comparisonUrl: 'https://rate.vn/smartphones/iphone-16-pro-max',
              },
            ],
          });
        },
      });
      try {
        await harness.flushRaf();
        assert.equal(harness.sentMessages.length, 1);
        assert.equal(
          harness.bodyEl.getElementById('rate-vn-checkout-guard-host'),
          null
        );

        harness.windowListeners.get('popstate')?.();
        await harness.flushRaf();
        assert.equal(
          harness.sentMessages.length,
          2,
          'Checkout lookup must retry after malformed plain-object response'
        );
        assert.ok(
          harness.bodyEl.getElementById('rate-vn-checkout-guard-host'),
          'Checkout guard banner must render on retry'
        );
      } finally {
        harness.restore();
      }
    }

    // 5. Async requestAnimationFrame callback catches unexpected errors outside
    //    the sendMessage try/catch without surfacing unhandled promise rejections.
    {
      const origJsonStringify = JSON.stringify;
      let throwOnce = true;
      const harness = await mountContentScript({
        caseTag: '5083-raf-try-catch',
        initialUrl: 'https://shopee.vn/macbook-air-m4-i.901.902',
        initialTitle: 'MacBook Air M4 16GB | Shopee',
        sendMessageImpl: () =>
          Promise.resolve({
            ok: true,
            data: makeValidLookupData('MacBook Air M4 16GB'),
          }),
      });
      try {
        JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
          if (throwOnce) {
            throwOnce = false;
            throw new Error('Unexpected serialization boom inside rAF');
          }
          return origJsonStringify(...args);
        }) as typeof JSON.stringify;

        await harness.flushRaf();
        assert.equal(throwOnce, false, 'Simulated throw must have triggered');
        assert.equal(
          harness.sentMessages.length,
          0,
          'Lookup must not fire when pre-send signature computation throws'
        );
        assert.deepEqual(
          unhandled,
          [],
          'Unexpected throw inside async rAF callback must not cause unhandledRejection'
        );

        // Subsequent navigation recovers cleanly once the transient error clears
        harness.windowListeners.get('popstate')?.();
        await harness.flushRaf();
        assert.equal(harness.sentMessages.length, 1);
        assert.ok(harness.bodyEl.getElementById('rate-vn-trust-pill-host'));
      } finally {
        JSON.stringify = origJsonStringify;
        harness.restore();
      }
    }

    // 6. Deferred DOMContentLoaded MutationObserver registration when
    //    document.body is null at init (and one-time guard + still-null safety).
    {
      const harness = await mountContentScript({
        caseTag: '5083-deferred-body-null',
        initialUrl: 'https://shopee.vn/airpods-pro-3-i.201.202',
        initialTitle: 'AirPods Pro 3 | Shopee',
        initialBody: null,
        sendMessageImpl: () =>
          Promise.resolve({
            ok: true,
            data: makeValidLookupData('AirPods Pro 3'),
          }),
      });
      try {
        assert.equal(
          harness.observeCalls.length,
          0,
          'MutationObserver.observe must not run while document.body is null'
        );
        const domReadyListeners =
          harness.docListeners.get('DOMContentLoaded') ?? [];
        assert.equal(
          domReadyListeners.length,
          1,
          'One DOMContentLoaded listener must be registered when document.body is null'
        );
        assert.deepEqual(
          domReadyListeners[0]!.opts,
          { once: true },
          'DOMContentLoaded listener must request { once: true }'
        );

        // Flush rAF BEFORE document.body exists: initial lookup resolves early
        // while body is null, so renderShadowTrustPill must reset lastProcessedSignature
        // instead of stranding the page once DOMContentLoaded attaches body.
        await harness.flushRaf();
        assert.equal(harness.sentMessages.length, 1);
        assert.equal(
          harness.bodyEl.getElementById('rate-vn-trust-pill-host'),
          null,
          'Trust pill cannot mount while document.body is null'
        );

        // Attach body and fire DOMContentLoaded
        harness.setBody(harness.bodyEl);
        harness.fireDomContentLoaded();
        assert.equal(
          harness.observeCalls.length,
          1,
          'MutationObserver.observe must attach once document.body is ready'
        );
        assert.equal(harness.observeCalls[0]!.target, harness.bodyEl);
        assert.deepEqual(harness.observeCalls[0]!.options, {
          childList: true,
          subtree: true,
        });

        // Firing DOMContentLoaded a second time (e.g. non-compliant EventTarget)
        // must remain a strict no-op.
        harness.fireDomContentLoaded();
        assert.equal(
          harness.observeCalls.length,
          1,
          'DOMContentLoaded handler must guard against duplicate invocations'
        );

        // Flush rAF and verify the retry triggered by DOMContentLoaded mounts the pill
        await harness.flushRaf();
        assert.equal(
          harness.sentMessages.length,
          2,
          'DOMContentLoaded must retry lookup when initial render skipped due to null body'
        );
        assert.ok(
          harness.bodyEl.getElementById('rate-vn-trust-pill-host'),
          'Trust pill must mount once document.body exists'
        );

        // Trigger a mutation for a new SPA product via the deferred observer
        const countBefore = harness.sentMessages.length;
        harness.setUrl(
          'https://shopee.vn/airpods-max-2-i.203.204',
          'AirPods Max 2 | Shopee'
        );
        harness.triggerMutation();
        await harness.flushTimersAndRaf();
        assert.equal(
          harness.sentMessages.length,
          countBefore + 1,
          'Deferred MutationObserver must observe subsequent DOM mutations'
        );
      } finally {
        harness.restore();
      }
    }

    // 7. When document.body is STILL null at DOMContentLoaded, observer stays
    //    unattached without throwing.
    {
      const harness = await mountContentScript({
        caseTag: '5083-deferred-body-still-null',
        initialUrl: 'https://shopee.vn/empty-xml-i.301.302',
        initialBody: null,
        sendMessageImpl: () => Promise.resolve({ ok: true, data: null }),
      });
      try {
        assert.equal(harness.observeCalls.length, 0);
        harness.fireDomContentLoaded();
        assert.equal(
          harness.observeCalls.length,
          0,
          'MutationObserver.observe must be skipped if document.body is still null at DOMContentLoaded'
        );
      } finally {
        harness.restore();
      }
    }

    // 8. When document.body getter throws at init, defer cleanly to DOMContentLoaded;
    //    when document.body is already present at init, observe immediately without
    //    registering a DOMContentLoaded listener.
    {
      const throwingHarness = await mountContentScript({
        caseTag: '5083-body-getter-throws',
        initialUrl: 'https://shopee.vn/throw-body-i.401.402',
        initialBody: 'throw',
        sendMessageImpl: () => Promise.resolve({ ok: true, data: null }),
      });
      try {
        assert.equal(throwingHarness.observeCalls.length, 0);
        assert.equal(
          (throwingHarness.docListeners.get('DOMContentLoaded') ?? []).length,
          1
        );
        throwingHarness.setBody(throwingHarness.bodyEl);
        throwingHarness.fireDomContentLoaded();
        assert.equal(throwingHarness.observeCalls.length, 1);
        assert.equal(
          throwingHarness.observeCalls[0]!.target,
          throwingHarness.bodyEl
        );
      } finally {
        throwingHarness.restore();
      }

      const immediateHarness = await mountContentScript({
        caseTag: '5083-body-present-immediately',
        initialUrl: 'https://shopee.vn/ready-body-i.501.502',
        sendMessageImpl: () => Promise.resolve({ ok: true, data: null }),
      });
      try {
        assert.equal(immediateHarness.observeCalls.length, 1);
        assert.equal(
          immediateHarness.observeCalls[0]!.target,
          immediateHarness.bodyEl
        );
        assert.equal(
          (immediateHarness.docListeners.get('DOMContentLoaded') ?? []).length,
          0,
          'DOMContentLoaded listener is unnecessary when document.body exists at init'
        );
      } finally {
        immediateHarness.restore();
      }
    }

    // 9. Static MV3 IIFE & source guards on content-script.ts
    {
      const contentScriptSrc = fs.readFileSync(
        path.resolve(__dirname, 'content-script.ts'),
        'utf8'
      );
      assert.equal(
        /^\s*export\s/m.test(contentScriptSrc),
        false,
        'content-script.ts must remain export-free for MV3 IIFE bundling'
      );
      assert.equal(
        /from\s+['"]node:/.test(contentScriptSrc),
        false,
        'content-script.ts must not import node:* modules'
      );
      assert.ok(
        /requestAnimationFrame\(\s*async\s*\(\)\s*=>\s*\{\s*try\s*\{/.test(
          contentScriptSrc
        ),
        'Async requestAnimationFrame callback must open a top-level try/catch'
      );
    }

    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(
      unhandled,
      [],
      `Expected zero unhandled rejections, got: ${unhandled.map(String).join('; ')}`
    );
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
}

const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  process.argv[1].trim().length > 0 &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectEntry) {
  runContentScriptRecoveryWave126Tests()
    .then(() => {
      process.stdout.write(
        'All content-script-recovery-wave126 tests passed.\n'
      );
    })
    .catch((err) => {
      process.stderr.write(
        `content-script-recovery-wave126.test.ts failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`
      );
      process.exit(1);
    });
}
