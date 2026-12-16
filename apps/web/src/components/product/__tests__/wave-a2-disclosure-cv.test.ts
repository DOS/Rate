import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import PhoneCollapsible, {
  FADE_COMPACT_CUTOFF_PX,
  FADE_DEFAULT_CUTOFF_PX,
  PHONE_COLLAPSE_MEDIA_QUERY,
  PHONE_VISIBLE_COUNT,
  bindUntilFoundCollapsible,
  type CollapsibleMediaQueryListLike,
} from '../PhoneCollapsible';
import {
  createEmptyPendingJReviewsInteraction,
  observeJReviewsFacadeInteraction,
} from '../../reviews/LazyJReviewsSection';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '../../..');
const rootLayoutPath = join(webSrcDir, 'app/layout.tsx');
const bootstrapScssPath = join(webSrcDir, 'app/style/scss/bootstrap.scss');
const modernDisclosureCssPath = join(
  webSrcDir,
  'app/style/modern-disclosure.css'
);
const phoneCollapsiblePath = join(
  webSrcDir,
  'components/product/PhoneCollapsible.tsx'
);
const socialSignalsCardPath = join(
  webSrcDir,
  'components/reviews/SocialSignalsCard.tsx'
);
const pdvPagePath = join(webSrcDir, 'app/[locale]/smartphones/[slug]/page.tsx');
const catalogPagePath = join(webSrcDir, 'app/[locale]/smartphones/page.tsx');

interface FakeDomElement {
  readonly tagName: string;
  readonly children: FakeDomElement[];
  rectTop: number;
  rectHeight: number;
  rectWidth: number;
  getAttribute: (name: string) => string | null;
  setAttribute: (name: string, value: string) => void;
  removeAttribute: (name: string) => void;
  getBoundingClientRect: () => DOMRect;
  addEventListener: (type: string, listener: EventListener) => void;
  removeEventListener: (type: string, listener: EventListener) => void;
  dispatch: (type: string, target?: FakeDomElement) => void;
  querySelectorAll: (selector: string) => FakeDomElement[];
  closest: (selector: string) => FakeDomElement | null;
  classListContains: (cls: string) => boolean;
}

function createFakeElement(
  tagName = 'DIV',
  options: {
    top?: number;
    height?: number;
    width?: number;
    classes?: readonly string[];
  } = {}
): FakeDomElement {
  const attrs = new Map<string, string>();
  const listeners = new Map<string, Set<EventListener>>();
  const children: FakeDomElement[] = [];
  const classes = new Set(options.classes ?? []);
  let parent: FakeDomElement | null = null;

  const attachChildParent = (child: FakeDomElement, p: FakeDomElement) => {
    (child as unknown as { __parent: FakeDomElement | null }).__parent = p;
  };

  const el: FakeDomElement & { __parent: FakeDomElement | null } = {
    tagName,
    __parent: null,
    get children() {
      for (const c of children) attachChildParent(c, el);
      return children;
    },
    rectTop: options.top ?? 0,
    rectHeight: options.height ?? 100,
    rectWidth: options.width ?? 320,
    getAttribute(name: string) {
      return attrs.has(name) ? (attrs.get(name) ?? null) : null;
    },
    setAttribute(name: string, value: string) {
      attrs.set(name, String(value));
    },
    removeAttribute(name: string) {
      attrs.delete(name);
    },
    getBoundingClientRect() {
      return {
        top: el.rectTop,
        bottom: el.rectTop + el.rectHeight,
        left: 0,
        right: el.rectWidth,
        width: el.rectWidth,
        height: el.rectHeight,
        x: 0,
        y: el.rectTop,
        toJSON: () => ({}),
      } as DOMRect;
    },
    addEventListener(type: string, listener: EventListener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(listener);
    },
    removeEventListener(type: string, listener: EventListener) {
      listeners.get(type)?.delete(listener);
    },
    dispatch(type: string, target: FakeDomElement = el) {
      const event = { type, target } as unknown as Event;
      let cursor:
        (FakeDomElement & { __parent?: FakeDomElement | null }) | null = el;
      while (cursor) {
        for (const child of cursor.children) {
          attachChildParent(child, cursor);
        }
        const set =
          cursor === el
            ? listeners.get(type)
            : (
                cursor as unknown as {
                  __getListeners?: (
                    t: string
                  ) => Set<EventListener> | undefined;
                }
              ).__getListeners?.(type);
        if (set) {
          for (const fn of [...set]) fn(event);
        }
        parent = cursor.__parent ?? null;
        cursor = parent as
          (FakeDomElement & { __parent?: FakeDomElement | null }) | null;
      }
    },
    classListContains(cls: string) {
      return classes.has(cls);
    },
    closest(selector: string) {
      if (selector.startsWith('.')) {
        const cls = selector.slice(1);
        let cur:
          (FakeDomElement & { __parent?: FakeDomElement | null }) | null = el;
        while (cur) {
          if (cur.classListContains(cls)) return cur;
          cur = cur.__parent ?? null;
        }
      }
      return null;
    },
    querySelectorAll(selector: string) {
      const out: FakeDomElement[] = [];
      const visit = (node: FakeDomElement) => {
        for (const child of node.children) {
          if (
            selector === '[hidden="until-found"]' &&
            child.getAttribute('hidden') === 'until-found'
          ) {
            out.push(child);
          }
          visit(child);
        }
      };
      visit(el);
      return out;
    },
  };

  (
    el as unknown as {
      __getListeners: (t: string) => Set<EventListener> | undefined;
    }
  ).__getListeners = (type: string) => listeners.get(type);

  return el;
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function extractAtRuleBlocks(css: string, headerPattern: RegExp): string[] {
  const blocks: string[] = [];
  const globalRe = new RegExp(
    headerPattern.source,
    headerPattern.flags.includes('g')
      ? headerPattern.flags
      : `${headerPattern.flags}g`
  );
  let match: RegExpExecArray | null;
  while ((match = globalRe.exec(css)) !== null) {
    const start = match.index;
    const openBrace = css.indexOf('{', start + match[0].length);
    if (openBrace === -1) continue;
    let depth = 0;
    for (let i = openBrace; i < css.length; i += 1) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          blocks.push(css.slice(start, i + 1));
          break;
        }
      }
    }
  }
  return blocks;
}

describe('Wave A2 modern disclosures, until-found search & content-visibility (DOS/Rate#4147)', () => {
  it('keeps PhoneCollapsible SSR HTML hydration-safe and complete across phone, fade, and panel modes', () => {
    for (const mode of ['phone', 'fade', 'panel'] as const) {
      const html = renderToStaticMarkup(
        React.createElement(
          PhoneCollapsible,
          {
            mode,
            showMoreLabel: 'Show more items',
            showLessLabel: 'Show fewer items',
            collapsible: true,
          },
          React.createElement('article', { key: 'a' }, 'First item'),
          React.createElement('article', { key: 'b' }, 'Hidden match target')
        )
      );

      assert.ok(
        html.includes('First item') && html.includes('Hidden match target'),
        `${mode} mode must preserve 100% of children in SSR HTML`
      );
      assert.doesNotMatch(
        html,
        /(?<![\w-])hidden=/,
        `${mode} mode must not emit hidden attributes in SSR HTML (zero hydration mismatch)`
      );
      assert.match(
        html,
        /aria-expanded="false"/,
        `${mode} mode must render toggle button with aria-expanded="false"`
      );
      const idMatch = /\bid="([^"]+)"/.exec(html);
      const controlsMatch = /\baria-controls="([^"]+)"/.exec(html);
      assert.ok(
        idMatch && controlsMatch,
        `${mode} mode must wire aria-controls`
      );
      assert.equal(idMatch[1], controlsMatch[1]);
    }

    const nonCollapsiblePanelHtml = renderToStaticMarkup(
      React.createElement(
        PhoneCollapsible,
        {
          mode: 'panel',
          showMoreLabel: 'Show more',
          showLessLabel: 'Show less',
          collapsible: false,
        },
        React.createElement('p', null, 'Short panel content')
      )
    );
    assert.ok(
      nonCollapsiblePanelHtml.includes('data-collapsible-mode="panel"')
    );
    assert.ok(!nonCollapsiblePanelHtml.includes('is-collapsed'));
    assert.ok(!nonCollapsiblePanelHtml.includes('<button'));
  });

  it('stamps hidden="until-found" on phone-collapsed children (>= 3), responds to viewport changes, and expands on beforematch', () => {
    const panel = createFakeElement('DIV', {
      classes: ['rate-phone-collapsible', 'is-collapsed'],
    });
    for (let i = 0; i < 6; i += 1) {
      panel.children.push(createFakeElement('ARTICLE'));
    }
    // Authored boolean hidden on child 1 must never be clobbered.
    panel.children[1]!.setAttribute('hidden', '');

    let isPhone = false;
    const changeListeners = new Set<() => void>();
    const fakeMql: CollapsibleMediaQueryListLike = {
      get matches() {
        return isPhone;
      },
      addEventListener(type: string, fn: () => void) {
        if (type === 'change') changeListeners.add(fn);
      },
      removeEventListener(type: string, fn: () => void) {
        if (type === 'change') changeListeners.delete(fn);
      },
    };
    let queriedMedia = '';
    const fakeWindow = {
      matchMedia(query: string) {
        queriedMedia = query;
        return fakeMql;
      },
    };

    let expandCount = 0;
    const cleanup = bindUntilFoundCollapsible(panel as unknown as HTMLElement, {
      mode: 'phone',
      collapsible: true,
      open: false,
      onExpand: () => {
        expandCount += 1;
      },
      targetWindow: fakeWindow,
    });

    assert.equal(queriedMedia, PHONE_COLLAPSE_MEDIA_QUERY);
    // Desktop viewport: zero children marked until-found.
    for (let i = 0; i < 6; i += 1) {
      assert.notEqual(panel.children[i]!.getAttribute('hidden'), 'until-found');
    }

    // Resize to mobile viewport (< 768px): children 3..5 gain hidden="until-found".
    isPhone = true;
    for (const fn of changeListeners) fn();
    for (let i = 0; i < PHONE_VISIBLE_COUNT; i += 1) {
      assert.notEqual(
        panel.children[i]!.getAttribute('hidden'),
        'until-found',
        `child ${i} must stay visible on phone`
      );
    }
    assert.equal(panel.children[1]!.getAttribute('hidden'), '');
    for (let i = PHONE_VISIBLE_COUNT; i < 6; i += 1) {
      assert.equal(
        panel.children[i]!.getAttribute('hidden'),
        'until-found',
        `child ${i} must carry hidden="until-found" on phone`
      );
    }

    // Browser Find-in-Page match inside child 4 bubbles beforematch to panel.
    panel.children[4]!.dispatch('beforematch');
    assert.equal(expandCount, 1);
    for (let i = PHONE_VISIBLE_COUNT; i < 6; i += 1) {
      assert.equal(
        panel.children[i]!.getAttribute('hidden'),
        null,
        `child ${i} hidden="until-found" must clear immediately on beforematch`
      );
    }
    // Authored boolean hidden on child 1 remains untouched.
    assert.equal(panel.children[1]!.getAttribute('hidden'), '');

    cleanup();
    assert.equal(changeListeners.size, 0);

    // Sorting/reordering keyed children while collapsed (e.g. mobile review sort
    // moving a previously stamped 4th card into slot 0) must clear stale stamps.
    const sortedPanel = createFakeElement('DIV', {
      classes: ['rate-phone-collapsible', 'is-collapsed'],
    });
    const cardA = createFakeElement('ARTICLE');
    const cardB = createFakeElement('ARTICLE');
    const cardC = createFakeElement('ARTICLE');
    const cardD = createFakeElement('ARTICLE');
    sortedPanel.children.push(cardA, cardB, cardC, cardD);

    const cleanupInitialSort = bindUntilFoundCollapsible(
      sortedPanel as unknown as HTMLElement,
      {
        mode: 'phone',
        collapsible: true,
        open: false,
        onExpand: () => {},
        targetWindow: fakeWindow,
      }
    );
    assert.equal(cardD.getAttribute('hidden'), 'until-found');
    assert.equal(cardA.getAttribute('hidden'), null);

    // Simulate React effect re-run after child reorder [cardD, cardA, cardB, cardC].
    cleanupInitialSort();
    // Even if cardD retained a residual DOM stamp before re-sync, re-binding clears it.
    cardD.setAttribute('hidden', 'until-found');
    sortedPanel.children.length = 0;
    sortedPanel.children.push(cardD, cardA, cardB, cardC);

    const cleanupResorted = bindUntilFoundCollapsible(
      sortedPanel as unknown as HTMLElement,
      {
        mode: 'phone',
        collapsible: true,
        open: false,
        onExpand: () => {},
        targetWindow: fakeWindow,
      }
    );
    assert.equal(
      cardD.getAttribute('hidden'),
      null,
      'promoted cardD in slot 0 must no longer carry hidden="until-found"'
    );
    assert.equal(
      cardC.getAttribute('hidden'),
      'until-found',
      'demoted cardC in slot 3 must now carry hidden="until-found"'
    );
    cleanupResorted();
  });

  it('stamps hidden="until-found" only on items clipped below fade cutoffs (460px default, 172px compact) and expands on beforematch', () => {
    const panel = createFakeElement('DIV', { top: 100, height: 460 });
    const gridWrapper = createFakeElement('DIV', { top: 100, height: 900 });
    const rowOffsets = [0, 140, 320, FADE_DEFAULT_CUTOFF_PX, 620];
    for (const offset of rowOffsets) {
      gridWrapper.children.push(
        createFakeElement('DIV', { top: 100 + offset, height: 120 })
      );
    }
    panel.children.push(gridWrapper);

    let expanded = false;
    const cleanupDefault = bindUntilFoundCollapsible(
      panel as unknown as HTMLElement,
      {
        mode: 'fade',
        fadeSize: 'default',
        collapsible: true,
        open: false,
        onExpand: () => {
          expanded = true;
        },
      }
    );

    // Rows starting above 460px stay visible in the preview window.
    assert.equal(gridWrapper.children[0]!.getAttribute('hidden'), null);
    assert.equal(gridWrapper.children[1]!.getAttribute('hidden'), null);
    assert.equal(gridWrapper.children[2]!.getAttribute('hidden'), null);
    // Rows starting at/below 460px are marked until-found.
    assert.equal(
      gridWrapper.children[3]!.getAttribute('hidden'),
      'until-found'
    );
    assert.equal(
      gridWrapper.children[4]!.getAttribute('hidden'),
      'until-found'
    );

    gridWrapper.children[4]!.dispatch('beforematch');
    assert.equal(expanded, true);
    assert.equal(gridWrapper.children[3]!.getAttribute('hidden'), null);
    assert.equal(gridWrapper.children[4]!.getAttribute('hidden'), null);
    cleanupDefault();

    // Compact fade preset (172px cutoff, e.g. PlaceDetailsSection amenities).
    const compactPanel = createFakeElement('DIV', {
      top: 50,
      height: FADE_COMPACT_CUTOFF_PX,
    });
    for (const offset of [0, 80, FADE_COMPACT_CUTOFF_PX, 240]) {
      compactPanel.children.push(
        createFakeElement('DIV', { top: 50 + offset, height: 60 })
      );
    }
    const cleanupCompact = bindUntilFoundCollapsible(
      compactPanel as unknown as HTMLElement,
      {
        mode: 'fade',
        fadeSize: 'compact',
        collapsible: true,
        open: false,
        onExpand: () => {},
      }
    );
    assert.equal(compactPanel.children[0]!.getAttribute('hidden'), null);
    assert.equal(compactPanel.children[1]!.getAttribute('hidden'), null);
    assert.equal(
      compactPanel.children[2]!.getAttribute('hidden'),
      'until-found'
    );
    assert.equal(
      compactPanel.children[3]!.getAttribute('hidden'),
      'until-found'
    );

    cleanupCompact();

    // Widening across a responsive column breakpoint (e.g. 640px 1-col -> 2-col
    // amenities) must refresh fade stamps via ResizeObserver so newly fitting
    // items lose their stale hidden="until-found" attribute.
    const responsivePanel = createFakeElement('DIV', {
      top: 50,
      height: FADE_COMPACT_CUTOFF_PX,
      width: 360,
    });
    for (const offset of [0, 80, FADE_COMPACT_CUTOFF_PX, 240]) {
      responsivePanel.children.push(
        createFakeElement('DIV', { top: 50 + offset, height: 60 })
      );
    }
    let resizeCallback: (() => void) | null = null;
    let disconnected = false;
    class FakeResizeObserver {
      private readonly cb: () => void;
      constructor(cb: () => void) {
        this.cb = cb;
        resizeCallback = cb;
      }
      observe() {}
      disconnect() {
        disconnected = true;
      }
    }
    const cleanupResponsive = bindUntilFoundCollapsible(
      responsivePanel as unknown as HTMLElement,
      {
        mode: 'fade',
        fadeSize: 'compact',
        collapsible: true,
        open: false,
        onExpand: () => {},
        targetWindow: {
          ResizeObserver: FakeResizeObserver,
        },
      }
    );
    assert.equal(
      responsivePanel.children[2]!.getAttribute('hidden'),
      'until-found'
    );
    // Widen container from 360px to 720px: 2-column reflow moves items 2 & 3
    // up to offset 80px (inside the 172px compact preview window).
    responsivePanel.rectWidth = 720;
    responsivePanel.children[2]!.rectTop = 50 + 80;
    responsivePanel.children[3]!.rectTop = 50 + 80;
    assert.ok(resizeCallback, 'fade mode must register a ResizeObserver');
    (resizeCallback as () => void)();
    assert.equal(
      responsivePanel.children[2]!.getAttribute('hidden'),
      null,
      'item 2 fitting inside widened 2-column preview must lose stale until-found'
    );
    assert.equal(
      responsivePanel.children[3]!.getAttribute('hidden'),
      null,
      'item 3 fitting inside widened 2-column preview must lose stale until-found'
    );
    cleanupResponsive();
    assert.equal(disconnected, true);

    // Partially clipped specification groups (including when the very first
    // group crosses 460px) must preserve visible rows while stamping clipped
    // descendant rows below the cutoff so Find-in-Page fires beforematch.
    const specsPanel = createFakeElement('DIV', {
      top: 100,
      height: FADE_DEFAULT_CUTOFF_PX,
    });
    const specsTable = createFakeElement('DIV', { top: 100, height: 920 });
    specsPanel.children.push(specsTable);

    // First group straddles 460px (starts at 0px, extends to 560px).
    const firstStraddlingGroup = createFakeElement('DIV', {
      top: 100,
      height: 560,
    });
    const firstHeading = createFakeElement('H3', { top: 100, height: 32 });
    const firstDl = createFakeElement('DL', { top: 132, height: 528 });
    const visibleRowA = createFakeElement('DIV', { top: 132, height: 280 });
    const straddlingRow = createFakeElement('DIV', { top: 412, height: 168 });
    const straddlingDt = createFakeElement('DT', { top: 412, height: 140 });
    const clippedMobileDd = createFakeElement('DD', {
      top: 100 + FADE_DEFAULT_CUTOFF_PX,
      height: 20,
    });
    straddlingRow.children.push(straddlingDt, clippedMobileDd);
    const clippedGroup0Row = createFakeElement('DIV', {
      top: 100 + FADE_DEFAULT_CUTOFF_PX + 20,
      height: 80,
    });
    firstDl.children.push(visibleRowA, straddlingRow, clippedGroup0Row);
    firstStraddlingGroup.children.push(firstHeading, firstDl);

    // Second group is completely below 460px and should be stamped whole.
    const trailingGroup = createFakeElement('DIV', {
      top: 100 + 570,
      height: 240,
    });
    const trailingDl = createFakeElement('DL', {
      top: 100 + 600,
      height: 210,
    });
    const trailingRow = createFakeElement('DIV', {
      top: 100 + 600,
      height: 60,
    });
    trailingDl.children.push(trailingRow);
    trailingGroup.children.push(trailingDl);

    specsTable.children.push(firstStraddlingGroup, trailingGroup);

    let specsExpanded = false;
    const cleanupSpecs = bindUntilFoundCollapsible(
      specsPanel as unknown as HTMLElement,
      {
        mode: 'fade',
        fadeSize: 'default',
        collapsible: true,
        open: false,
        onExpand: () => {
          specsExpanded = true;
        },
      }
    );

    // Visible preview ancestors and visible rows remain unstamped.
    assert.equal(firstStraddlingGroup.getAttribute('hidden'), null);
    assert.equal(firstHeading.getAttribute('hidden'), null);
    assert.equal(firstDl.getAttribute('hidden'), null);
    assert.equal(visibleRowA.getAttribute('hidden'), null);
    assert.equal(straddlingRow.getAttribute('hidden'), null);
    assert.equal(straddlingDt.getAttribute('hidden'), null);

    // Clipped descendants inside the partially visible first group ARE stamped.
    assert.equal(
      clippedMobileDd.getAttribute('hidden'),
      'until-found',
      'clipped mobile <dd> inside a straddling specification row must gain hidden="until-found"'
    );
    assert.equal(
      clippedGroup0Row.getAttribute('hidden'),
      'until-found',
      'clipped specification row inside a partially visible first group must gain hidden="until-found"'
    );

    // Completely clipped trailing group is stamped as a whole unit.
    assert.equal(trailingGroup.getAttribute('hidden'), 'until-found');
    assert.equal(
      trailingRow.getAttribute('hidden'),
      null,
      'children inside an already-stamped group must not receive redundant stamps'
    );

    // Finding text inside the clipped row of the partially visible group expands the disclosure.
    clippedGroup0Row.dispatch('beforematch');
    assert.equal(specsExpanded, true);
    assert.equal(clippedMobileDd.getAttribute('hidden'), null);
    assert.equal(clippedGroup0Row.getAttribute('hidden'), null);
    assert.equal(trailingGroup.getAttribute('hidden'), null);
    cleanupSpecs();
  });

  it('handles mode="panel", open=true residual cleanup, and hostile DOM environments safely', () => {
    const panel = createFakeElement('DIV', {
      classes: ['rate-disclosure-panel', 'is-collapsed'],
    });
    let expanded = false;
    const stopCollapsed = bindUntilFoundCollapsible(
      panel as unknown as HTMLElement,
      {
        mode: 'panel',
        collapsible: true,
        open: false,
        onExpand: () => {
          expanded = true;
        },
      }
    );
    assert.equal(panel.getAttribute('hidden'), 'until-found');

    // Transitioning to open=true removes residual hidden="until-found".
    panel.setAttribute('hidden', 'until-found');
    const stopOpen = bindUntilFoundCollapsible(
      panel as unknown as HTMLElement,
      {
        mode: 'panel',
        collapsible: true,
        open: true,
        onExpand: () => {},
      }
    );
    assert.equal(panel.getAttribute('hidden'), null);
    stopOpen();

    // Re-collapse and trigger beforematch directly on panel.
    const stopAgain = bindUntilFoundCollapsible(
      panel as unknown as HTMLElement,
      {
        mode: 'panel',
        collapsible: true,
        open: false,
        onExpand: () => {
          expanded = true;
        },
      }
    );
    assert.equal(panel.getAttribute('hidden'), 'until-found');
    panel.dispatch('beforematch');
    assert.equal(expanded, true);
    assert.equal(panel.getAttribute('hidden'), null);
    stopCollapsed();
    stopAgain();

    // Null element and throwing DOM methods must never throw.
    const noop = bindUntilFoundCollapsible(null, {
      mode: 'phone',
      collapsible: true,
      open: false,
      onExpand: () => {},
    });
    noop();

    const hostileEl = {
      setAttribute() {
        throw new Error('blocked setAttribute');
      },
      addEventListener() {
        throw new Error('blocked addEventListener');
      },
      getBoundingClientRect() {
        throw new Error('blocked rect');
      },
      get children() {
        throw new Error('blocked children');
      },
    } as unknown as HTMLElement;

    for (const mode of ['phone', 'fade', 'panel'] as const) {
      const cleanupHostile = bindUntilFoundCollapsible(hostileEl, {
        mode,
        collapsible: true,
        open: false,
        onExpand: () => {},
        targetWindow: {
          matchMedia() {
            throw new Error('blocked matchMedia');
          },
        },
      });
      cleanupHostile();
    }
  });

  it('bridges beforematch inside LazyJReviewsSection SSR facade so Find-in-Page expansion survives hydration', () => {
    const container = createFakeElement('DIV');
    const phoneWrap = createFakeElement('DIV', {
      classes: ['rate-phone-collapsible', 'is-collapsed'],
    });
    const reviewCard = createFakeElement('ARTICLE');
    phoneWrap.children.push(reviewCard);
    container.children.push(phoneWrap);

    // Ensure parent pointers are linked across container -> phoneWrap -> reviewCard.
    void container.children;
    void phoneWrap.children;

    const pending = createEmptyPendingJReviewsInteraction();
    let preloads = 0;
    let mounts = 0;
    const stop = observeJReviewsFacadeInteraction(
      container as unknown as HTMLElement,
      {
        pending,
        onPreload: () => {
          preloads += 1;
        },
        onMount: () => {
          mounts += 1;
        },
      }
    );

    reviewCard.dispatch('beforematch');
    assert.equal(pending.expandPhoneCollapsible, true);
    assert.equal(preloads, 1);
    assert.equal(mounts, 0);
    stop();
  });

  it('enforces interpolate-size, prefers-reduced-motion, @media screen content-visibility, and CSS hygiene in modern-disclosure.css', () => {
    const rootLayoutSrc = readFileSync(rootLayoutPath, 'utf8');
    assert.match(
      rootLayoutSrc,
      /import\s+['"]\.\/style\/modern-disclosure\.css['"]\s*;/,
      'app/layout.tsx must import ./style/modern-disclosure.css'
    );

    // Layered [hidden] !important in bootstrap.scss must exclude until-found so
    // @layer bootstrap-reboot never forces hidden="until-found" to display: none.
    const bootstrapScssSrc = readFileSync(bootstrapScssPath, 'utf8');
    assert.match(
      bootstrapScssSrc,
      /\[hidden\]:not\(\[hidden='until-found'\]\)\s*\{\s*display:\s*none\s*!important;\s*\}/,
      "bootstrap.scss must scope [hidden] reset to :not([hidden='until-found'])"
    );

    const rawCss = readFileSync(modernDisclosureCssPath, 'utf8');
    const cleanCss = stripCssComments(rawCss);

    // Source hygiene guards matching repo-wide CSS tests.
    assert.doesNotMatch(
      rawCss,
      /[\u2013\u2014]|&[mn]dash;/i,
      'modern-disclosure.css must contain zero em-dashes or en-dashes'
    );
    assert.doesNotMatch(
      cleanCss,
      /--bs-/,
      'modern-disclosure.css must contain zero Bootstrap --bs-* tokens'
    );
    assert.doesNotMatch(
      cleanCss,
      /\bsection\b/,
      'modern-disclosure.css must not declare bare section element selectors'
    );

    // 1. Progressive interpolate-size + ::details-content disclosure transition,
    // excluding .rate-export-menu dropdown popovers.
    assert.match(
      cleanCss,
      /@supports\s*\(\s*interpolate-size\s*:\s*allow-keywords\s*\)/,
      'modern-disclosure.css must feature-detect interpolate-size: allow-keywords'
    );
    assert.match(
      cleanCss,
      /details:where\(:not\(\.rate-export-menu\)\)[^{]*\{[^}]*interpolate-size\s*:\s*allow-keywords\s*;/,
      'inline <details> excluding .rate-export-menu must opt into interpolate-size: allow-keywords'
    );
    assert.match(
      cleanCss,
      /details:where\(:not\(\.rate-export-menu\)\)::details-content\s*\{[^}]*transition-behavior\s*:\s*allow-discrete\s*;/,
      '::details-content transition must enable transition-behavior: allow-discrete'
    );

    // 2. Reduced motion guard disables animations/transitions completely.
    const reducedMotionBlocks = extractAtRuleBlocks(
      cleanCss,
      /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/
    );
    assert.equal(
      reducedMotionBlocks.length,
      1,
      'modern-disclosure.css must declare @media (prefers-reduced-motion: reduce)'
    );
    assert.match(
      reducedMotionBlocks[0]!,
      /interpolate-size\s*:\s*numeric-only\s*;/
    );
    assert.match(
      reducedMotionBlocks[0]!,
      /transition\s*:\s*none\s*!important\s*;/
    );

    // 3. Below-the-fold .rate-cv-auto* rules must live strictly inside @media screen.
    const screenBlocks = extractAtRuleBlocks(cleanCss, /@media\s+screen\b/);
    assert.ok(
      screenBlocks.length >= 1,
      'modern-disclosure.css must scope screen rules inside @media screen'
    );
    const screenCss = screenBlocks.join('\n');

    let nonScreenCss = cleanCss;
    for (const block of screenBlocks) {
      nonScreenCss = nonScreenCss.replace(block, '');
    }
    assert.doesNotMatch(
      nonScreenCss,
      /content-visibility\s*:\s*auto/,
      'content-visibility: auto must never leak outside @media screen into @media print'
    );

    // 4. @media print must restore content-visibility: visible on stamped
    // hidden="until-found" items so printing a collapsed page renders full content.
    const printBlocks = extractAtRuleBlocks(cleanCss, /@media\s+print\b/);
    assert.equal(
      printBlocks.length,
      1,
      'modern-disclosure.css must declare @media print visibility restore for until-found items'
    );
    assert.match(
      printBlocks[0]!,
      /\.rate-phone-collapsible\s+\[hidden='until-found'\][\s\S]*\.rate-fc\s+\[hidden='until-found'\][\s\S]*\.rate-disclosure-panel\[hidden='until-found'\][\s\S]*content-visibility\s*:\s*visible\s*!important\s*;/
    );

    for (const [selector, expectedHeight] of [
      ['.rate-cv-auto', '480px'],
      ['.rate-cv-auto-sm', '280px'],
      ['.rate-cv-auto-md', '520px'],
      ['.rate-cv-auto-lg', '840px'],
      ['.rate-cv-auto-desktop-sm', '240px'],
      ['.rate-cv-auto-desktop-md', '520px'],
    ] as const) {
      const escaped = selector.replace('.', '\\.');
      assert.match(
        screenCss,
        new RegExp(
          `${escaped}\\s*\\{[^}]*content-visibility\\s*:\\s*auto\\s*;[^}]*contain-intrinsic-size\\s*:\\s*auto\\s+${expectedHeight}\\s*;[^}]*contain-intrinsic-inline-size\\s*:\\s*none\\s*;`
        ),
        `${selector} must set content-visibility: auto, contain-intrinsic-size: auto ${expectedHeight}, and contain-intrinsic-inline-size: none`
      );
    }
  });

  it('applies .rate-cv-auto selectively to below-the-fold heavy blocks and never on hero/LCP or sticky sections', () => {
    const phoneCollapsibleSrc = readFileSync(phoneCollapsiblePath, 'utf8');
    const socialSignalsSrc = readFileSync(socialSignalsCardPath, 'utf8');
    const pdvPageSrc = readFileSync(pdvPagePath, 'utf8');
    const catalogPageSrc = readFileSync(catalogPagePath, 'utf8');

    for (const [name, src] of [
      ['PhoneCollapsible.tsx', phoneCollapsibleSrc],
      ['SocialSignalsCard.tsx', socialSignalsSrc],
      ['smartphones/[slug]/page.tsx', pdvPageSrc],
      ['smartphones/page.tsx', catalogPageSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /[\u2013\u2014]|&[mn]dash;/i,
        `${name} must contain zero em-dashes or en-dashes`
      );
    }

    assert.match(
      phoneCollapsibleSrc,
      /\[\s*mode\s*,\s*fadeSize\s*,\s*collapsible\s*,\s*open\s*,\s*children\s*\]/,
      'PhoneCollapsible effect must depend on children so sorting/reordering re-syncs stamps'
    );

    // Positive below-the-fold placements: left-column blocks sitting above the
    // mobile-stacked PDV sidebar use desktop-scoped >=1024px deferral so mobile
    // scroll-to-tap on pdv-sidebar-score never jumps, while terminal blocks at
    // the bottom of the DOM use all-screen rate-cv-auto.
    assert.match(
      socialSignalsSrc,
      /data-testid="social-signals-card"[\s\S]{0,160}\brate-cv-auto-desktop-sm\b/,
      'SocialSignalsCard below #jreviews-section must apply rate-cv-auto-desktop-sm'
    );
    assert.match(
      pdvPageSrc,
      /\brate-cv-auto-desktop-md\b[\s\S]{0,160}data-testid="same-category-value-alternatives"/,
      'PDV same-category-value-alternatives grid must apply rate-cv-auto-desktop-md'
    );
    assert.match(
      pdvPageSrc,
      /\brate-sb-card\s+rate-cv-auto\s+rate-cv-auto-sm\b[\s\S]{0,120}data-testid="pdv-sidebar-related"/,
      'PDV bottom sidebar related products card must apply rate-cv-auto rate-cv-auto-sm'
    );
    assert.match(
      catalogPageSrc,
      /<ul className="rate-radar-list rate-cv-auto rate-cv-auto-sm">/,
      'Catalog below-the-fold Deal Radar lists must apply rate-cv-auto rate-cv-auto-sm'
    );

    // Negative guards: never apply .rate-cv-auto to above-the-fold hero/LCP blocks,
    // #offers-table, #offers-unknown-size, or .rate-radar-spread-head.
    assert.doesNotMatch(
      pdvPageSrc,
      /data-testid="pdv-hero-card"[^>]*rate-cv-auto/,
      'Above-the-fold PDV hero card must never apply rate-cv-auto'
    );
    assert.doesNotMatch(
      pdvPageSrc,
      /id="offers-table"[\s\S]{0,160}rate-cv-auto/,
      '#offers-table must never apply rate-cv-auto'
    );
    assert.doesNotMatch(
      pdvPageSrc,
      /id="offers-unknown-size"[\s\S]{0,160}rate-cv-auto/,
      '#offers-unknown-size must never apply rate-cv-auto'
    );
    assert.doesNotMatch(
      catalogPageSrc,
      /data-testid="catalog-hero"[^>]*rate-cv-auto/,
      'Above-the-fold catalog hero must never apply rate-cv-auto'
    );
    assert.doesNotMatch(
      catalogPageSrc,
      /rate-radar-spread-head[^>]*rate-cv-auto/,
      '.rate-radar-spread-head must remain outside rate-cv-auto for touch target visibility'
    );
  });
});
