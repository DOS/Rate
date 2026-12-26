/// <reference types="node" />
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  makeValidLookupData,
  mountContentScript,
  type ContentScriptHarness,
} from './content/content-script-recovery-wave126.test.js';
import { setUiLocale, UI_LOCALE_STORAGE_KEY } from './i18n.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PILL_ID = 'rate-vn-trust-pill-host';
const GUARD_ID = 'rate-vn-checkout-guard-host';

type Rgb = [number, number, number];

function hexToRgb(hex: string): Rgb {
  return [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
}

function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** The `:root` colour tokens of one theme, in source order dark then light. */
function readThemeTokens(html: string, index: number): Map<string, string> {
  const block = [...html.matchAll(/:root \{([^}]*)\}/g)][index]?.[1];
  assert.ok(block, `theme block ${index} must exist`);
  return new Map(
    [...block.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!])
  );
}

function checkContrast(html: string): void {
  for (const [index, theme] of ['dark', 'light'].entries()) {
    const tokens = readThemeTokens(html, index);
    const solid = (name: string): Rgb => {
      const value = tokens.get(name) ?? '';
      assert.match(value, /^#[0-9a-f]{6}$/i, `${theme} ${name}`);
      return hexToRgb(value);
    };
    const over = (name: string, base: Rgb): Rgb => {
      const m = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/.exec(
        tokens.get(name) ?? ''
      );
      assert.ok(m, `${theme} ${name} must be an rgba() token`);
      const alpha = Number(m[4]);
      return base.map(
        (v, i) => Number(m[i + 1]) * alpha + v * (1 - alpha)
      ) as Rgb;
    };
    const white: Rgb = [255, 255, 255];
    const card = solid('--card');
    const soft = solid('--card-soft');
    const pairs: Array<[string, Rgb, Rgb]> = [
      ['step badge', solid('--accent-text'), over('--accent-soft', card)],
      ['privacy link', solid('--accent-text'), card],
      ['filled button', white, solid('--accent-fill')],
      ['filled button hover', white, solid('--accent-fill-hover')],
      ['status', solid('--green'), card],
      ['check badge', solid('--green'), over('--green-soft', soft)],
      ['muted text', solid('--muted'), soft],
    ];
    for (const [name, fg, bg] of pairs) {
      const ratio = contrast(fg, bg);
      assert.ok(ratio >= 4.5, `${theme} ${name}: ${ratio.toFixed(2)}:1`);
    }
    const focus = contrast(solid('--focus'), card);
    assert.ok(focus >= 3, `${theme} focus ring: ${focus.toFixed(2)}:1`);
  }
  // White text only ever sits on the accessible fill, never on the brand red.
  for (const rule of html.matchAll(/\{([^{}]*color: #ffffff;[^{}]*)\}/g)) {
    assert.match(rule[1]!, /background: var\(--accent-fill\);/);
  }
  const headings = html.match(/<h[12][^>]*>/g) ?? [];
  assert.equal(headings.length, 4);
  for (const tag of headings) {
    assert.match(tag, /tabindex="-1"/, `${tag} must accept scripted focus`);
  }
}

function makeButton() {
  return {
    hidden: false,
    disabled: false,
    textContent: '',
    clicks: [] as Array<() => void>,
    setAttribute() {},
    classList: { toggle: () => false },
    addEventListener(ev: string, cb: () => void) {
      if (ev === 'click') this.clicks.push(cb);
    },
  };
}

interface OnboardingHarness {
  el: (id: string) => ReturnType<typeof makeButton>;
  click: (id: string) => void;
  focusedHeadings: number[];
  resolveStorage: (stored: Record<string, unknown>) => void;
}

/** Loads a fresh onboarding page whose storage read stays pending. */
async function withOnboarding(
  caseTag: string,
  run: (page: OnboardingHarness) => Promise<void>
): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  const saved = ['chrome', 'document'].map(
    (key) => [key, Object.getOwnPropertyDescriptor(g, key)] as const
  );
  const ids = ['no', 'yes', 'next', 'prev', 'skip', 'lang-vi', 'lang-en'];
  const elements = new Map(
    [...ids.map((id) => `btn-${id}`), 'step-counter', 'status'].map((id) => [
      id,
      makeButton(),
    ])
  );
  const el = (id: string) => elements.get(id)!;
  const focusedHeadings: number[] = [];
  let onReady: (() => void) | undefined;
  let resolveStorage!: (stored: Record<string, unknown>) => void;
  const fakeDocument = {
    documentElement: { lang: '' },
    title: '',
    activeElement: null as unknown,
    querySelectorAll: () => [],
    querySelector: (selector: string) => {
      const step = Number(
        /^\[data-step="(\d)"\] :is\(h1, h2\)$/.exec(selector)?.[1]
      );
      return step ? { focus: () => focusedHeadings.push(step) } : null;
    },
    getElementById: (id: string) => elements.get(id) ?? null,
    addEventListener: (ev: string, cb: () => void) => {
      if (ev === 'DOMContentLoaded') onReady = cb;
    },
  };
  try {
    g.document = fakeDocument;
    g.chrome = {
      runtime: {
        sendMessage: async (msg: Record<string, unknown>) => ({
          ok: true,
          settings: { crowdContributeOptIn: msg.crowdContributeOptIn },
        }),
      },
      storage: {
        local: {
          get: () =>
            new Promise((resolve) => {
              resolveStorage = resolve;
            }),
          set: async () => undefined,
        },
        onChanged: { addListener: () => undefined },
      },
    };
    await import(
      new URL(`./onboarding/onboarding.js?case=${caseTag}`, import.meta.url)
        .href
    );
    onReady!();
    await run({
      el,
      click(id) {
        fakeDocument.activeElement = el(id);
        el(id).clicks[0]!();
      },
      focusedHeadings,
      resolveStorage,
    });
  } finally {
    setUiLocale(null);
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(g, key, desc);
      else delete g[key];
    }
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

async function checkOnboardingLocale(): Promise<void> {
  await withOnboarding('5213-locale', async (page) => {
    page.click('btn-yes');
    await settle();
    assert.match(page.el('step-counter').textContent, /1\/4$/);
    page.resolveStorage({ [UI_LOCALE_STORAGE_KEY]: 'en' });
    await settle();
    assert.equal(
      page.el('step-counter').textContent,
      'Step 1 of 4',
      'saved English must apply after a consent choice hydrated the page'
    );
    assert.match(page.el('status').textContent, /^[\x20-\x7e]+$/);
  });
  await withOnboarding('5213-locale-click', async (page) => {
    page.click('btn-yes');
    page.click('btn-lang-vi');
    await settle();
    page.resolveStorage({ [UI_LOCALE_STORAGE_KEY]: 'en' });
    await settle();
    assert.match(
      page.el('step-counter').textContent,
      /1\/4$/,
      'a language picked on the page must win over the late storage read'
    );
  });
}

async function checkOnboardingFocus(): Promise<void> {
  await withOnboarding('5213-focus', async (page) => {
    page.click('btn-next');
    page.click('btn-next');
    assert.deepEqual(page.focusedHeadings, [], 'Next is visible, keep focus');
    page.click('btn-next');
    assert.equal(page.el('btn-next').hidden, true);
    assert.deepEqual(page.focusedHeadings, [4], 'Next hides on step 4');
    page.click('btn-lang-en');
    assert.deepEqual(page.focusedHeadings, [4], 'locale refresh keeps focus');
    page.click('btn-prev');
    page.click('btn-prev');
    assert.deepEqual(page.focusedHeadings, [4], 'Back is enabled, keep focus');
    page.click('btn-prev');
    assert.equal(page.el('btn-prev').disabled, true);
    assert.deepEqual(page.focusedHeadings, [4, 1], 'Back disables on step 1');
    page.click('btn-skip');
    assert.deepEqual(page.focusedHeadings, [4, 1, 4], 'Skip hides on step 4');
  });
}

/**
 * Lookup A draws an overlay, lookup B starts and stays pending: a language
 * switch redraws A before B starts, and never after.
 */
async function checkOverlayReplay(options: {
  caseTag: string;
  hostId: string;
  url: string;
  change: (harness: ContentScriptHarness) => void;
  answer: Record<string, unknown>;
}): Promise<void> {
  let pending = false;
  const harness = await mountContentScript({
    caseTag: options.caseTag,
    initialUrl: options.url,
    sendMessageImpl: () =>
      pending ? new Promise(() => {}) : Promise.resolve(options.answer),
  });
  const host = () => harness.bodyEl.getElementById(options.hostId);
  const switchLocale = async (locale: 'vi' | 'en') => {
    host()?.remove();
    harness.fireStorageChange({
      [UI_LOCALE_STORAGE_KEY]: { newValue: locale },
    });
    await harness.flushRaf();
  };
  try {
    await harness.flushRaf();
    assert.ok(host(), `${options.caseTag}: A must render`);
    await switchLocale('en');
    assert.ok(host(), `${options.caseTag}: current result must be redrawn`);

    pending = true;
    const sentBefore = harness.sentMessages.length;
    options.change(harness);
    harness.triggerMutation();
    await harness.flushTimersAndRaf();
    assert.equal(harness.sentMessages.length, sentBefore + 1, 'B must start');
    await switchLocale('vi');
    assert.equal(
      host(),
      null,
      `${options.caseTag}: a replaced result must not come back`
    );
  } finally {
    harness.restore();
    setUiLocale(null);
  }
}

export async function runExtensionOnboardingPolish5213Tests(): Promise<void> {
  checkContrast(
    fs.readFileSync(
      path.resolve(__dirname, 'onboarding/onboarding.html'),
      'utf8'
    )
  );
  await checkOnboardingLocale();
  await checkOnboardingFocus();

  const productUrl = 'https://shopee.vn/iphone-16-pro-max-256gb-i.111.222';
  await checkOverlayReplay({
    caseTag: '5213-pill',
    hostId: PILL_ID,
    url: productUrl,
    change: (harness) =>
      harness.setUrl(productUrl, 'iPhone 16 Pro Max 512GB | Shopee'),
    answer: { ok: true, data: makeValidLookupData() },
  });
  await checkOverlayReplay({
    caseTag: '5213-checkout',
    hostId: GUARD_ID,
    url: 'https://shopee.vn/cart',
    change: (harness) => harness.setCartItemTitle('iPhone 16 Pro Max 512GB'),
    answer: {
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
    },
  });
}
