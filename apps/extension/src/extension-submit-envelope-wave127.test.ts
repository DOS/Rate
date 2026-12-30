/// <reference types="node" />
import assert from 'node:assert/strict';
import { t } from './i18n.js';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

interface FakeNode {
  id: string;
  tagName: string;
  innerHTML: string;
  textContent: string;
  value: string;
  checked: boolean;
  disabled: boolean;
  href: string;
  target: string;
  rel: string;
  className: string;
  style: Record<string, string>;
  children: FakeNode[];
  listeners: Map<string, Array<(e?: unknown) => void>>;
  addEventListener: (ev: string, fn: (e?: unknown) => void) => void;
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  appendChild: (child: FakeNode) => FakeNode;
  focus: () => void;
  querySelectorAll: (sel: string) => FakeNode[];
  querySelector: (sel: string) => FakeNode | null;
}

function createFakeNode(
  id: string,
  tagName = 'div',
  selectorMap?: Map<string, FakeNode>
): FakeNode {
  const attrs = new Map<string, string>();
  const listeners = new Map<string, Array<(e?: unknown) => void>>();
  const children: FakeNode[] = [];
  return {
    id,
    tagName,
    innerHTML: '',
    textContent: '',
    value: '',
    checked: false,
    disabled: false,
    href: '',
    target: '',
    rel: '',
    className: '',
    style: {},
    children,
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
    appendChild(child: FakeNode) {
      children.push(child);
      return child;
    },
    focus() {},
    querySelectorAll(sel: string) {
      const found = selectorMap?.get(sel);
      return found ? [found] : [];
    },
    querySelector(sel: string) {
      return selectorMap?.get(sel) ?? null;
    },
  };
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

export async function runExtensionSubmitEnvelopeWave127Tests(): Promise<void> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);

  const g = globalThis as Record<string, unknown>;
  const prevChrome = g.chrome;
  const prevFetch = g.fetch;
  const prevDocument = g.document;

  try {
    // -------------------------------------------------------------------------
    // PART 1: service-worker.ts strict 2xx envelope validation for
    //         RATE_SUBMIT_BAIT_REPORT and RATE_SUBMIT_SOCIAL_LINK
    // -------------------------------------------------------------------------
    {
      const onMessageListeners: Array<
        (
          msg: unknown,
          sender: unknown,
          sendResponse: (res: unknown) => void
        ) => boolean
      > = [];

      let nextFetchHandler: (
        url: string,
        init?: RequestInit
      ) => Promise<Response> = async () =>
        new Response(
          JSON.stringify({ ok: true, code: 'OK', data: { id: 1 } }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );

      g.fetch = async (url: string, init?: RequestInit) =>
        nextFetchHandler(url, init);

      g.chrome = {
        i18n: { getMessage: () => '' },
        runtime: {
          id: 'rate-ext-5095',
          getManifest: () => ({ version: '2.1.0' }),
          getURL: (p: string) => `chrome-extension://rate-ext-5095/${p}`,
          onStartup: { addListener: () => {} },
          onInstalled: { addListener: () => {} },
          onMessage: {
            addListener: (
              fn: (
                msg: unknown,
                sender: unknown,
                sendResponse: (res: unknown) => void
              ) => boolean
            ) => {
              onMessageListeners.push(fn);
            },
          },
        },
        sidePanel: { setPanelBehavior: async () => {}, open: async () => {} },
        action: {
          setBadgeText: async () => {},
          setBadgeBackgroundColor: async () => {},
        },
        tabs: { create: async () => {}, query: async () => [] },
        storage: {
          local: {
            get: async () => ({ apiBaseUrl: 'https://rate.vn' }),
            set: async () => {},
            remove: async () => {},
          },
          session: {
            get: async () => ({}),
            set: async () => {},
            remove: async () => {},
          },
        },
      };

      await import(
        new URL(
          './background/service-worker.js?case=5095envelope',
          import.meta.url
        ).href
      );
      const onMessage = onMessageListeners[0];
      assert.ok(
        onMessage,
        'service-worker must register an onMessage listener'
      );

      const dispatch = (
        msg: unknown,
        sender: unknown
      ): Promise<Record<string, unknown>> =>
        new Promise((resolve) => {
          const ret = onMessage(msg, sender, (res) =>
            resolve(res as Record<string, unknown>)
          );
          if (ret === false) {
            queueMicrotask(() => resolve({ __noResponse: true }));
          }
        });

      const privilegedSender = {
        id: 'rate-ext-5095',
        url: 'chrome-extension://rate-ext-5095/sidepanel/sidepanel.html',
      };
      const validUuid = '22222222-2222-4222-8222-222222222222';
      const validSocialUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

      const baitMsg = {
        type: 'RATE_SUBMIT_BAIT_REPORT',
        merchantId: validUuid,
        action: 'report',
        reason: 'messaged_out_of_stock',
      };
      const socialMsg = {
        type: 'RATE_SUBMIT_SOCIAL_LINK',
        masterProductId: validUuid,
        url: validSocialUrl,
      };

      for (const [label, msg] of [
        ['bait-report', baitMsg],
        ['social-link', socialMsg],
      ] as const) {
        // 1a. HTTP 204 No Content must NOT report ok: true
        nextFetchHandler = async () => new Response(null, { status: 204 });
        const res204 = await dispatch(msg, privilegedSender);
        assert.equal(res204.ok, false, `${label}: 204 must return ok: false`);
        assert.equal(res204.status, 204);
        assert.equal(res204.code, 'INVALID_RESPONSE');
        assert.equal(typeof res204.error, 'string');
        assert.ok(String(res204.error).length > 0);
        assert.equal(res204.data, null);

        // 1b. Captive-portal HTTP 200 HTML must NOT report ok: true
        nextFetchHandler = async () =>
          new Response(
            '<!doctype html><html><body><h1>Sign in to Wi-Fi</h1></body></html>',
            { status: 200, headers: { 'Content-Type': 'text/html' } }
          );
        const resHtml = await dispatch(msg, privilegedSender);
        assert.equal(
          resHtml.ok,
          false,
          `${label}: 200 HTML must return ok: false`
        );
        assert.equal(resHtml.status, 200);
        assert.equal(resHtml.code, 'INVALID_RESPONSE');
        assert.equal(typeof resHtml.error, 'string');
        assert.ok(String(resHtml.error).length > 0);
        assert.equal(resHtml.data, null);

        // 1c. Malformed JSON HTTP 200 must NOT report ok: true
        nextFetchHandler = async () =>
          new Response('{"ok":true,', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        const resMalformed = await dispatch(msg, privilegedSender);
        assert.equal(
          resMalformed.ok,
          false,
          `${label}: malformed JSON 200 must return ok: false`
        );
        assert.equal(resMalformed.status, 200);
        assert.equal(resMalformed.code, 'INVALID_RESPONSE');
        assert.equal(resMalformed.data, null);

        // 1d. Oversized > 64 KiB JSON HTTP 200 must NOT report ok: true
        const hugeJson = JSON.stringify({
          ok: true,
          data: { pad: 'x'.repeat(70 * 1024) },
        });
        nextFetchHandler = async () =>
          new Response(hugeJson, {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        const resOversized = await dispatch(msg, privilegedSender);
        assert.equal(
          resOversized.ok,
          false,
          `${label}: oversized >64KiB 200 must return ok: false`
        );
        assert.equal(resOversized.status, 200);
        assert.equal(resOversized.code, 'INVALID_RESPONSE');
        assert.equal(resOversized.data, null);

        // 1e. Valid JSON non-object envelopes (array, primitive, null) on 200
        for (const nonRecordBody of [
          '[1,2,3]',
          '"ok"',
          'true',
          '123',
          'null',
        ]) {
          nextFetchHandler = async () =>
            new Response(nonRecordBody, {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          const resNonRecord = await dispatch(msg, privilegedSender);
          assert.equal(
            resNonRecord.ok,
            false,
            `${label}: 200 ${nonRecordBody} must return ok: false`
          );
          assert.equal(resNonRecord.status, 200);
          assert.equal(resNonRecord.code, 'INVALID_RESPONSE');
          assert.equal(resNonRecord.data, null);
        }

        // 1f. HTTP 200 { ok: false } without code/error
        nextFetchHandler = async () =>
          new Response(JSON.stringify({ ok: false }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        const resOkFalse = await dispatch(msg, privilegedSender);
        assert.equal(resOkFalse.ok, false);
        assert.equal(resOkFalse.status, 200);
        assert.equal(resOkFalse.code, 'INVALID_RESPONSE');
        assert.equal(typeof resOkFalse.error, 'string');
        assert.ok(String(resOkFalse.error).length > 0);
        assert.equal(resOkFalse.data, null);

        // 1g. HTTP 200 { ok: false, code, error, data } preserves sanitized code/error and zeroes data
        nextFetchHandler = async () =>
          new Response(
            JSON.stringify({
              ok: false,
              code: 'CUSTOM_REJECTED',
              error: 'Rejected\u0007 payload\uD800',
              data: { leaked: true },
            }),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }
          );
        const resOkFalseCustom = await dispatch(msg, privilegedSender);
        assert.equal(resOkFalseCustom.ok, false);
        assert.equal(resOkFalseCustom.status, 200);
        assert.equal(resOkFalseCustom.code, 'CUSTOM_REJECTED');
        assert.equal(resOkFalseCustom.error, 'Rejected  payload');
        assert.equal(/\p{Cc}/u.test(String(resOkFalseCustom.error)), false);
        assert.equal(
          LONE_SURROGATE_RE.test(String(resOkFalseCustom.error)),
          false
        );
        assert.equal(resOkFalseCustom.data, null);

        // 1h. HTTP 200 missing ok or non-boolean ok (including __proto__ payload)
        for (const badEnvelope of [
          '{"data":{"id":1}}',
          '{"ok":"true","data":{"id":1}}',
          '{"ok":1,"data":{"id":1}}',
          '{"__proto__":{"ok":true}}',
        ]) {
          nextFetchHandler = async () =>
            new Response(badEnvelope, {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          const resBadEnv = await dispatch(msg, privilegedSender);
          assert.equal(
            resBadEnv.ok,
            false,
            `${label}: 200 ${badEnvelope} must return ok: false`
          );
          assert.equal(resBadEnv.status, 200);
          assert.equal(resBadEnv.code, 'INVALID_RESPONSE');
          assert.equal(resBadEnv.data, null);
        }

        // 1i. Contradictory ok: true + non-2xx status (e.g. 500) must fail closed
        nextFetchHandler = async () =>
          ({
            ok: true,
            status: 500,
            headers: { get: () => null },
            text: async () => JSON.stringify({ ok: true, data: { id: 1 } }),
            body: { cancel: () => {} },
          }) as unknown as Response;
        const resContradictory = await dispatch(msg, privilegedSender);
        assert.equal(resContradictory.ok, false);
        assert.equal(resContradictory.status, 500);

        // 1j. Valid 200 and 201 envelopes with ok: true succeed cleanly
        nextFetchHandler = async () =>
          new Response(
            JSON.stringify({ ok: true, data: { submission: { id: 'sub-1' } } }),
            {
              status: 201,
              headers: { 'Content-Type': 'application/json' },
            }
          );
        const res201 = await dispatch(msg, privilegedSender);
        assert.equal(res201.ok, true);
        assert.equal(res201.status, 201);
        assert.equal(res201.code, '');
        assert.deepEqual(res201.data, { submission: { id: 'sub-1' } });

        // 1k. Non-2xx responses preserve status and error code
        nextFetchHandler = async () =>
          new Response(
            JSON.stringify({
              ok: false,
              code: 'FORBIDDEN_ORIGIN',
              error: 'Origin not allowed',
            }),
            {
              status: 403,
              headers: { 'Content-Type': 'application/json' },
            }
          );
        const res403 = await dispatch(msg, privilegedSender);
        assert.equal(res403.ok, false);
        assert.equal(res403.status, 403);
        assert.equal(res403.code, 'FORBIDDEN_ORIGIN');
      }
    }

    // -------------------------------------------------------------------------
    // PART 2: sidepanel.ts error UI classification for RATE_SUBMIT_SOCIAL_LINK
    //         and malformed 2xx handling for RATE_SUBMIT_BAIT_REPORT
    // -------------------------------------------------------------------------
    {
      const socialToggleBtn = createFakeNode('social-toggle', 'button');
      const socialPanel = createFakeNode('social-panel', 'div');
      socialPanel.style.display = 'none';
      const socialInput = createFakeNode('social-input', 'input');
      const socialSubmitBtn = createFakeNode('social-submit', 'button');
      const socialFeedbackEl = createFakeNode('social-feedback', 'div');

      const baitToggleBtn = createFakeNode('bait-toggle', 'button');
      const baitPanel = createFakeNode('bait-panel', 'div');
      baitPanel.style.display = 'none';
      const baitQuotedInput = createFakeNode('bait-quoted', 'input');
      const baitSubmitBtn = createFakeNode('bait-submit', 'button');
      const baitFeedbackEl = createFakeNode('bait-feedback', 'div');

      const panelSelectorMap = new Map<string, FakeNode>([
        ['[data-social-link-toggle="true"]', socialToggleBtn],
        ['[data-social-link-panel="true"]', socialPanel],
        ['[data-social-link-input="true"]', socialInput],
        ['[data-social-link-submit-btn="true"]', socialSubmitBtn],
        ['[data-social-link-feedback="true"]', socialFeedbackEl],
        ['[data-bait-report-toggle="true"]', baitToggleBtn],
        ['[data-bait-report-panel="true"]', baitPanel],
        ['[data-bait-quoted-input="true"]', baitQuotedInput],
        ['[data-bait-submit-btn="true"]', baitSubmitBtn],
        ['[data-bait-feedback="true"]', baitFeedbackEl],
      ]);

      const elements = new Map<string, FakeNode>();
      const makeEl = (id: string, selectorMap?: Map<string, FakeNode>) => {
        const el = createFakeNode(id, 'div', selectorMap);
        elements.set(id, el);
        return el;
      };

      makeEl('panel-root', panelSelectorMap);
      makeEl('deal-radar-slot');
      makeEl('merchant-trust-slot');
      makeEl('pinned-alerts-slot');
      makeEl('form-quick-inspect');
      makeEl('inp-quick-query');
      makeEl('btn-refresh');
      makeEl('chk-crowd-optin');
      makeEl('chk-checkout-guard');
      makeEl('inp-api-base');

      const domReadyListeners: Array<() => void> = [];
      g.document = {
        documentElement: { lang: 'en' },
        title: '',
        addEventListener: (ev: string, fn: () => void) => {
          if (ev === 'DOMContentLoaded') domReadyListeners.push(fn);
        },
        getElementById: (id: string) => elements.get(id) ?? null,
        querySelectorAll: () => [],
        createElement: (tag: string) => createFakeNode(`created-${tag}`, tag),
      };

      g.fetch = async () =>
        new Response(JSON.stringify({ ok: true, data: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });

      const validMasterId = '33333333-3333-4333-8333-333333333333';
      const validMerchantId = '44444444-4444-4444-8444-444444444444';

      let nextSocialSubmitResponse: () => Promise<unknown> = async () => ({
        ok: true,
        status: 201,
        code: '',
        data: { submission: { id: 'sub-1' } },
      });
      let nextBaitSubmitResponse: () => Promise<unknown> = async () => ({
        ok: false,
        status: 200,
        code: 'INVALID_RESPONSE',
        error: 'Invalid bait report response',
        data: null,
      });

      g.chrome = {
        i18n: { getMessage: () => '' },
        storage: {
          local: {
            get: async () => ({ apiBaseUrl: 'https://rate.vn' }),
            set: async () => {},
          },
          onChanged: { addListener: () => {} },
        },
        runtime: {
          sendMessage: async (msg: Record<string, unknown>) => {
            if (msg.type === 'RATE_SIDEPANEL_FETCH_FULL') {
              return {
                ok: true,
                settings: {
                  apiBaseUrl: 'https://rate.vn',
                  crowdContributeOptIn: false,
                  checkoutGuardEnabled: true,
                },
                signal: {
                  platform: 'shopee',
                  canonicalUrl: 'https://shopee.vn/item-i.1.2',
                  title: 'iPhone 16 Pro 256GB',
                  price: 25_000_000,
                },
                data: {
                  matchStatus: 'exact_listing',
                  masterProduct: {
                    id: validMasterId,
                    slug: 'iphone-16-pro',
                    name: 'iPhone 16 Pro',
                    category_slug: 'smartphones',
                  },
                  merchantProfile: {
                    id: validMerchantId,
                    name: 'Demo Shop',
                  },
                  priceAssessment: {
                    verdict: 'fair_market',
                    badgeLabel: 'Fair',
                    explanation: 'Fair price',
                    observedPrice: 25_000_000,
                    marketMedianPrice: 25_000_000,
                  },
                  offers: [],
                  priceHistory: [],
                },
              };
            }
            if (msg.type === 'RATE_SUBMIT_SOCIAL_LINK') {
              return nextSocialSubmitResponse();
            }
            if (msg.type === 'RATE_SUBMIT_BAIT_REPORT') {
              return nextBaitSubmitResponse();
            }
            return { ok: false };
          },
        },
      };

      await import(
        new URL('./sidepanel/sidepanel.js?case=5095ui', import.meta.url).href
      );
      const domReadyCb = domReadyListeners[0];
      assert.ok(domReadyCb, 'sidepanel must register DOMContentLoaded');
      domReadyCb();
      await flushMicrotasks(12);

      const socialClickHandlers = socialSubmitBtn.listeners.get('click') ?? [];
      assert.equal(
        socialClickHandlers.length,
        1,
        'sidepanel must bind social link submit click handler'
      );
      const triggerSocialSubmit = async (url: string) => {
        socialInput.value = url;
        socialFeedbackEl.textContent = '';
        socialFeedbackEl.style.color = '';
        socialFeedbackEl.children.length = 0;
        socialClickHandlers[0]!();
        await flushMicrotasks(10);
      };

      const sampleUrl = 'https://www.youtube.com/watch?v=abcdefghijk';

      // 2a. 400 -> socialLinkInvalidUrl (ONLY 400 maps to invalid URL)
      nextSocialSubmitResponse = async () => ({
        ok: false,
        status: 400,
        code: 'INVALID_URL',
        data: null,
      });
      await triggerSocialSubmit(sampleUrl);
      assert.equal(socialFeedbackEl.style.color, 'var(--danger-text)');
      assert.equal(socialFeedbackEl.textContent, t('socialLinkInvalidUrl'));
      assert.equal(socialInput.value, sampleUrl);
      assert.equal(socialSubmitBtn.disabled, false);

      // 2b. 403 with allowlisted account eligibility codes -> baitReportEligibilityErr
      for (const eligibilityCode of [
        'ACCOUNT_ANONYMOUS',
        'ACCOUNT_UNCONFIRMED',
        'ACCOUNT_TOO_NEW',
        'ACCOUNT_INELIGIBLE',
      ] as const) {
        nextSocialSubmitResponse = async () => ({
          ok: false,
          status: 403,
          code: eligibilityCode,
          data: null,
        });
        await triggerSocialSubmit(sampleUrl);
        assert.equal(
          socialFeedbackEl.style.color,
          'var(--danger-text)',
          `social-link 403 ${eligibilityCode}: must use error color`
        );
        assert.equal(
          socialFeedbackEl.textContent,
          t('baitReportEligibilityErr'),
          `social-link 403 ${eligibilityCode}: must render baitReportEligibilityErr`
        );
        assert.notEqual(
          socialFeedbackEl.textContent,
          t('socialLinkInvalidUrl'),
          `social-link 403 ${eligibilityCode}: must NOT render invalid URL`
        );
      }

      // 2c. 403 CROSS_SITE renders amber web-fallback CTA; other non-eligibility 403 responses -> socialLinkNetworkError
      nextSocialSubmitResponse = async () => ({
        ok: false,
        status: 403,
        code: 'CROSS_SITE',
        data: null,
      });
      await triggerSocialSubmit(sampleUrl);
      assert.equal(
        socialFeedbackEl.style.color,
        'var(--amber-text)',
        'social-link 403 CROSS_SITE: must use amber fallback color'
      );
      assert.equal(
        socialFeedbackEl.textContent,
        `${t('socialLinkCrossSiteFallback')} `,
        'social-link 403 CROSS_SITE: must render web fallback message'
      );
      assert.equal(socialFeedbackEl.children.length, 1);
      assert.equal(
        socialFeedbackEl.children[0]?.href,
        'https://rate.vn/smartphones'
      );
      assert.equal(socialFeedbackEl.children[0]?.target, '_blank');
      assert.equal(socialFeedbackEl.children[0]?.rel, 'noopener noreferrer');
      assert.equal(
        socialFeedbackEl.children[0]?.textContent,
        `${t('socialLinkOpenWebCta')} ↗`
      );
      assert.notEqual(
        socialFeedbackEl.textContent,
        t('socialLinkNetworkError')
      );
      assert.notEqual(
        socialFeedbackEl.textContent,
        t('baitReportEligibilityErr')
      );

      for (const [desc, resp] of [
        [
          '403 FORBIDDEN_ORIGIN',
          { ok: false, status: 403, code: 'FORBIDDEN_ORIGIN', data: null },
        ],
        [
          '403 ORIGIN_NOT_ALLOWED',
          { ok: false, status: 403, code: 'ORIGIN_NOT_ALLOWED', data: null },
        ],
        [
          '403 empty code (WAF/proxy)',
          { ok: false, status: 403, code: '', data: null },
        ],
        [
          '403 missing code (Unauthorized sender)',
          { ok: false, status: 403, error: 'Unauthorized sender' },
        ],
        [
          '403 REPORTER_NOT_ELIGIBLE (not in social-link allowlist)',
          { ok: false, status: 403, code: 'REPORTER_NOT_ELIGIBLE', data: null },
        ],
      ] as const) {
        nextSocialSubmitResponse = async () => resp;
        await triggerSocialSubmit(sampleUrl);
        assert.equal(
          socialFeedbackEl.style.color,
          'var(--danger-text)',
          `social-link ${desc}: must use error color`
        );
        assert.equal(
          socialFeedbackEl.textContent,
          t('socialLinkNetworkError'),
          `social-link ${desc}: must render socialLinkNetworkError`
        );
        assert.notEqual(
          socialFeedbackEl.textContent,
          t('baitReportEligibilityErr'),
          `social-link ${desc}: must NOT render baitReportEligibilityErr`
        );
        assert.notEqual(
          socialFeedbackEl.textContent,
          t('socialLinkInvalidUrl'),
          `social-link ${desc}: must NOT render socialLinkInvalidUrl`
        );
      }

      // 2d. 500, 502, 503, 0, malformed 200, 204, 404, 409 non-duplicate -> socialLinkNetworkError
      for (const [desc, resp] of [
        [
          'status 500',
          { ok: false, status: 500, code: 'INTERNAL_ERROR', data: null },
        ],
        ['status 502', { ok: false, status: 502, code: '', data: null }],
        ['status 503', { ok: false, status: 503, code: '', data: null }],
        [
          'status 0 network failure',
          { ok: false, status: 0, error: 'Network down' },
        ],
        [
          'malformed 200',
          {
            ok: false,
            status: 200,
            code: 'INVALID_RESPONSE',
            error: 'Invalid social link response',
            data: null,
          },
        ],
        [
          'malformed 204',
          {
            ok: false,
            status: 204,
            code: 'INVALID_RESPONSE',
            error: 'Invalid social link response',
            data: null,
          },
        ],
        [
          'status 404',
          { ok: false, status: 404, code: 'NOT_FOUND', data: null },
        ],
        [
          'status 409 non-duplicate',
          { ok: false, status: 409, code: 'RETRACT_FAILED', data: null },
        ],
      ] as const) {
        nextSocialSubmitResponse = async () => resp;
        await triggerSocialSubmit(sampleUrl);
        assert.equal(
          socialFeedbackEl.style.color,
          'var(--danger-text)',
          `${desc}: must use error color`
        );
        assert.equal(
          socialFeedbackEl.textContent,
          t('socialLinkNetworkError'),
          `${desc}: must render socialLinkNetworkError`
        );
        assert.notEqual(
          socialFeedbackEl.textContent,
          t('socialLinkInvalidUrl'),
          `${desc}: must NOT misreport as invalid URL`
        );
        assert.equal(socialSubmitBtn.disabled, false);
        assert.equal(socialSubmitBtn.textContent, t('socialLinkSubmit'));
      }

      // 2e. Preserved 401 -> yellow auth prompt + sign-in link
      nextSocialSubmitResponse = async () => ({
        ok: false,
        status: 401,
        code: 'AUTH_REQUIRED',
        data: null,
      });
      await triggerSocialSubmit(sampleUrl);
      assert.equal(socialFeedbackEl.style.color, 'var(--amber-text)');
      assert.equal(
        socialFeedbackEl.textContent,
        `${t('socialLinkAuthRequired')} `
      );
      assert.equal(socialFeedbackEl.children.length, 1);
      assert.equal(socialFeedbackEl.children[0]?.href, 'https://rate.vn/login');
      assert.equal(
        socialFeedbackEl.children[0]?.textContent,
        `${t('socialLinkSignInCta')} ↗`
      );

      // 2f. Preserved 409 + DUPLICATE_LINK -> socialLinkDuplicate
      nextSocialSubmitResponse = async () => ({
        ok: false,
        status: 409,
        code: 'DUPLICATE_LINK',
        data: null,
      });
      await triggerSocialSubmit(sampleUrl);
      assert.equal(socialFeedbackEl.style.color, 'var(--danger-text)');
      assert.equal(socialFeedbackEl.textContent, t('socialLinkDuplicate'));

      // 2g. Preserved 429 -> socialLinkRateLimited
      nextSocialSubmitResponse = async () => ({
        ok: false,
        status: 429,
        code: 'RATE_LIMITED',
        data: null,
      });
      await triggerSocialSubmit(sampleUrl);
      assert.equal(socialFeedbackEl.style.color, 'var(--danger-text)');
      assert.equal(socialFeedbackEl.textContent, t('socialLinkRateLimited'));

      // 2h. sendMessage rejection -> socialLinkNetworkError
      nextSocialSubmitResponse = async () => {
        throw new Error('Extension context invalidated');
      };
      await triggerSocialSubmit(sampleUrl);
      assert.equal(socialFeedbackEl.style.color, 'var(--danger-text)');
      assert.equal(socialFeedbackEl.textContent, t('socialLinkNetworkError'));

      // 2i. Valid 201 ok: true -> clears input and shows green socialLinkSuccess
      nextSocialSubmitResponse = async () => ({
        ok: true,
        status: 201,
        code: '',
        data: { submission: { id: 'sub-1' } },
      });
      await triggerSocialSubmit(sampleUrl);
      assert.equal(socialFeedbackEl.style.color, 'var(--green-text)');
      assert.equal(socialFeedbackEl.textContent, t('socialLinkSuccess'));
      assert.equal(socialInput.value, '');

      // 2j. Bait report malformed 200 (ok: false, status: 200) renders generic error, NOT green success
      const baitClickHandlers = baitSubmitBtn.listeners.get('click') ?? [];
      assert.equal(
        baitClickHandlers.length,
        1,
        'sidepanel must bind bait report submit click handler'
      );
      const triggerBaitSubmit = async () => {
        baitFeedbackEl.textContent = '';
        baitFeedbackEl.innerHTML = '';
        baitFeedbackEl.style.color = '';
        baitFeedbackEl.children.length = 0;
        baitClickHandlers[0]!();
        await flushMicrotasks(10);
      };
      nextBaitSubmitResponse = async () => ({
        ok: false,
        status: 200,
        code: 'INVALID_RESPONSE',
        error: 'Invalid bait report response',
        data: null,
      });
      await triggerBaitSubmit();
      assert.equal(baitFeedbackEl.style.color, 'var(--danger-text)');
      assert.equal(baitFeedbackEl.textContent, t('baitReportGenericErr'));
      assert.notEqual(baitFeedbackEl.textContent, t('baitReportSuccess'));
      assert.equal(baitSubmitBtn.disabled, false);

      // 2k. Bait report 403 allowlist: dismissed, eligibility codes, and non-eligibility fallback
      nextBaitSubmitResponse = async () => ({
        ok: false,
        status: 403,
        code: 'REPORT_DISMISSED',
        data: null,
      });
      await triggerBaitSubmit();
      assert.equal(baitFeedbackEl.style.color, 'var(--danger-text)');
      assert.equal(baitFeedbackEl.textContent, t('baitReportDismissedErr'));

      for (const eligibilityCode of [
        'REPORTER_NOT_ELIGIBLE',
        'ACCOUNT_ANONYMOUS',
        'ACCOUNT_UNCONFIRMED',
        'ACCOUNT_TOO_NEW',
        'ACCOUNT_INELIGIBLE',
      ] as const) {
        nextBaitSubmitResponse = async () => ({
          ok: false,
          status: 403,
          code: eligibilityCode,
          data: null,
        });
        await triggerBaitSubmit();
        assert.equal(
          baitFeedbackEl.style.color,
          'var(--danger-text)',
          `bait-report 403 ${eligibilityCode}: must use error color`
        );
        assert.equal(
          baitFeedbackEl.textContent,
          t('baitReportEligibilityErr'),
          `bait-report 403 ${eligibilityCode}: must render baitReportEligibilityErr`
        );
      }

      nextBaitSubmitResponse = async () => ({
        ok: false,
        status: 403,
        code: 'CROSS_SITE',
        data: null,
      });
      await triggerBaitSubmit();
      assert.equal(
        baitFeedbackEl.style.color,
        'var(--amber-text)',
        'bait-report 403 CROSS_SITE: must use amber fallback color'
      );
      assert.equal(
        baitFeedbackEl.innerHTML,
        '',
        'bait-report 403 CROSS_SITE: must use DOM link instead of innerHTML'
      );
      assert.equal(baitFeedbackEl.children.length, 1);
      assert.equal(
        baitFeedbackEl.children[0]?.href,
        `https://rate.vn/merchants/${validMerchantId}?report_bait=1&price=25000000#mer-reviews`
      );
      assert.equal(baitFeedbackEl.children[0]?.target, '_blank');
      assert.equal(baitFeedbackEl.children[0]?.rel, 'noopener noreferrer');
      assert.equal(
        baitFeedbackEl.children[0]?.textContent,
        `${t('baitReportCrossSiteCta')} ↗`
      );
      assert.notEqual(baitFeedbackEl.textContent, t('baitReportGenericErr'));
      assert.notEqual(
        baitFeedbackEl.textContent,
        t('baitReportEligibilityErr')
      );

      for (const [desc, resp] of [
        [
          '403 ORIGIN_NOT_ALLOWED',
          { ok: false, status: 403, code: 'ORIGIN_NOT_ALLOWED', data: null },
        ],
        [
          '403 FORBIDDEN_ORIGIN',
          { ok: false, status: 403, code: 'FORBIDDEN_ORIGIN', data: null },
        ],
        [
          '403 empty code (WAF/proxy)',
          { ok: false, status: 403, code: '', data: null },
        ],
        [
          '403 missing code (Unauthorized sender)',
          { ok: false, status: 403, error: 'Unauthorized sender' },
        ],
      ] as const) {
        nextBaitSubmitResponse = async () => resp;
        await triggerBaitSubmit();
        assert.equal(
          baitFeedbackEl.style.color,
          'var(--danger-text)',
          `bait-report ${desc}: must use error color`
        );
        assert.equal(
          baitFeedbackEl.textContent,
          t('baitReportGenericErr'),
          `bait-report ${desc}: must render baitReportGenericErr`
        );
        assert.notEqual(
          baitFeedbackEl.textContent,
          t('baitReportEligibilityErr'),
          `bait-report ${desc}: must NOT render baitReportEligibilityErr`
        );
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(
      unhandled,
      [],
      `Expected zero unhandled rejections, got: ${unhandled.map(String).join('; ')}`
    );
  } finally {
    process.off('unhandledRejection', onUnhandled);
    if (prevChrome === undefined) {
      delete g.chrome;
    } else {
      g.chrome = prevChrome;
    }
    if (prevFetch === undefined) {
      delete g.fetch;
    } else {
      g.fetch = prevFetch;
    }
    if (prevDocument === undefined) {
      delete g.document;
    } else {
      g.document = prevDocument;
    }
  }
}
