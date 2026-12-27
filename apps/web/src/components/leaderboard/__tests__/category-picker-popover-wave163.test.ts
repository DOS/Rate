import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
} from '@/lib/client-guards';
import type { CanonicalCategorySlug } from '@/lib/rate-domain-shell';
import CategoryPickerPopover, {
  MAX_CATEGORY_PICKER_COPY_LENGTH,
  MAX_CATEGORY_PICKER_HOT_CATEGORIES,
  MAX_CATEGORY_PICKER_LABEL_LENGTH,
  MAX_CATEGORY_PICKER_OPTIONS,
  MAX_CATEGORY_PICKER_PREFETCH_CACHE,
  MAX_CATEGORY_PICKER_QUERY_LENGTH,
  MAX_CATEGORY_PICKER_SLUG_LENGTH,
  MAX_CATEGORY_PICKER_VIEWS_TEXT_LENGTH,
  buildGroupedCategoryOptions,
  formatCategoryPickerViewsShort,
  getSafeCategoryGroupLabel,
  invokeSafeCategoryPrefetch,
  invokeSafeCategorySelect,
  invokeSafeHubSelect,
  isEscapeKeyEvent,
  isPointerDownOutsideContainer,
  normalizeCategoryPickerCopy,
  normalizeCategoryPickerCount,
  normalizeCategoryPickerIconName,
  normalizeCategoryPickerOptions,
  normalizeCategoryPickerSearchQuery,
  normalizeCategoryPickerViewCount,
  resolveSafeCategoryMacroGroup,
  safeFocusElement,
  sanitizeCategoryPickerLabel,
  sanitizeCategoryPickerQuery,
  sanitizeCategoryPickerSlug,
  sanitizeCategoryPickerText,
  subscribeCategoryPickerDismiss,
  type CategoryPickerEventTargetLike,
  type CategoryPickerOption,
  type CategoryPickerPopoverCopy,
} from '../CategoryPickerPopover';

const HERE = dirname(fileURLToPath(import.meta.url));
const COMPONENT_PATH = join(HERE, '..', 'CategoryPickerPopover.tsx');

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function makeBaseCopy(): CategoryPickerPopoverCopy {
  return {
    ariaLabel: 'Categories',
    popoverRegionAria: 'Category picker',
    triggerLabel: 'More categories',
    allHubLabel: 'All leaderboards',
    categoriesCountLabel: '3 categories',
    searchPlaceholder: 'Search category',
    closeAria: 'Close picker',
    mostViewedTitle: 'Most viewed',
    allHubBtn: 'View all leaderboards',
    emptySearch: 'No match',
    rankHint: 'Ranked by views',
    formatViewsShort: (v) => `${v} views`,
    groupLabels: {
      tech: 'Tech',
      appliances: 'Appliances',
      foodStays: 'Food & Stays',
      financeTelecom: 'Finance & Telecom',
      healthEducation: 'Health & Education',
      realEstateLifestyle: 'Real Estate & Lifestyle',
    },
  };
}

function renderWithZeroConsoleErrors(element: React.ReactElement): string {
  const errors: unknown[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args);
    origError(...args);
  };
  try {
    return renderToStaticMarkup(element);
  } finally {
    console.error = origError;
    assert.equal(
      errors.length,
      0,
      `Expected zero console.error warnings during SSR render (got ${errors.length})`
    );
  }
}

describe('CategoryPickerPopover Wave 163 DOM listener, containment, and focus guards (DOS/Rate#5571)', () => {
  it('wraps document addEventListener/removeEventListener safely and isolates partial failures', () => {
    const added: Array<{
      type: string;
      fn: EventListenerOrEventListenerObject;
    }> = [];
    const removed: Array<{
      type: string;
      fn: EventListenerOrEventListenerObject;
    }> = [];

    const doc: CategoryPickerEventTargetLike = {
      addEventListener(type, fn) {
        added.push({ type, fn });
      },
      removeEventListener(type, fn) {
        removed.push({ type, fn });
      },
    };

    const pointerEvents: unknown[] = [];
    const keyEvents: unknown[] = [];
    const unsubscribe = subscribeCategoryPickerDismiss(doc, {
      onPointerDown: (e) => pointerEvents.push(e),
      onKeyDown: (e) => keyEvents.push(e),
    });

    assert.equal(added.length, 2);
    assert.equal(added[0]?.type, 'mousedown');
    assert.equal(added[1]?.type, 'keydown');

    const fakeMouseEvt = { target: {} } as unknown as Event;
    const fakeKeyEvt = { key: 'Escape' } as unknown as Event;
    (added[0]!.fn as EventListener)(fakeMouseEvt);
    (added[1]!.fn as EventListener)(fakeKeyEvt);
    assert.deepEqual(pointerEvents, [fakeMouseEvt]);
    assert.deepEqual(keyEvents, [fakeKeyEvt]);

    // Cleanup is idempotent
    unsubscribe();
    unsubscribe();
    assert.equal(removed.length, 2);
    assert.equal(removed[0]?.type, 'mousedown');
    assert.equal(removed[1]?.type, 'keydown');

    // Throwing handler inside listener never escapes dispatch
    const throwingDocAdded: Array<{
      type: string;
      fn: EventListenerOrEventListenerObject;
    }> = [];
    const unsubThrowHandler = subscribeCategoryPickerDismiss(
      {
        addEventListener(type, fn) {
          throwingDocAdded.push({ type, fn });
        },
        removeEventListener() {},
      },
      {
        onPointerDown: () => {
          throw new Error('pointer handler crash');
        },
        onKeyDown: () => {
          throw new Error('key handler crash');
        },
      }
    );
    assert.doesNotThrow(() => {
      (throwingDocAdded[0]!.fn as EventListener)({} as Event);
      (throwingDocAdded[1]!.fn as EventListener)({} as Event);
    });
    unsubThrowHandler();

    // Partial failure on mousedown still registers and cleans up keydown
    const partialRemoved: string[] = [];
    const partialUnsub = subscribeCategoryPickerDismiss(
      {
        addEventListener(type) {
          if (type === 'mousedown') throw new Error('blocked mousedown');
        },
        removeEventListener(type) {
          partialRemoved.push(type);
        },
      },
      { onPointerDown: () => {}, onKeyDown: () => {} }
    );
    partialUnsub();
    assert.deepEqual(partialRemoved, ['keydown']);

    // Partial failure removing mousedown still removes keydown
    const teardownCalls: string[] = [];
    const teardownUnsub = subscribeCategoryPickerDismiss(
      {
        addEventListener() {},
        removeEventListener(type) {
          teardownCalls.push(type);
          if (type === 'mousedown') throw new Error('remove mousedown failed');
        },
      },
      { onPointerDown: () => {}, onKeyDown: () => {} }
    );
    assert.doesNotThrow(() => teardownUnsub());
    assert.deepEqual(teardownCalls, ['mousedown', 'keydown']);

    // Null, undefined, revoked Proxy, and throwing getter documents never throw
    const throwingGetterDoc = Object.defineProperties(
      {},
      {
        addEventListener: {
          get() {
            throw new Error('hostile addEventListener getter');
          },
        },
        removeEventListener: {
          get() {
            throw new Error('hostile removeEventListener getter');
          },
        },
      }
    ) as unknown as CategoryPickerEventTargetLike;

    for (const hostileDoc of [
      null,
      undefined,
      'not-a-doc' as unknown as CategoryPickerEventTargetLike,
      makeRevokedProxy({}),
      throwingGetterDoc,
    ]) {
      assert.doesNotThrow(() => {
        const clean = subscribeCategoryPickerDismiss(hostileDoc, {
          onPointerDown: () => {},
          onKeyDown: () => {},
        });
        clean();
      });
    }
  });

  it('guards wrapRef.current.contains against non-Node/cross-realm targets, throwing event.target, and revoked proxies', () => {
    const insideNode = { nodeType: 1, id: 'inside' };
    const outsideNode = { nodeType: 1, id: 'outside' };
    const crossRealmNode = { nodeType: 1, id: 'iframe-child' };

    const strictContainer = {
      contains(other: unknown): boolean {
        if (other === insideNode) return true;
        if (other === outsideNode || other === crossRealmNode) return false;
        throw new TypeError("parameter 1 is not of type 'Node'");
      },
    };

    // Inside and self targets keep popover open
    assert.equal(
      isPointerDownOutsideContainer(strictContainer, { target: insideNode }),
      false
    );
    assert.equal(
      isPointerDownOutsideContainer(strictContainer, {
        target: strictContainer,
      }),
      false
    );

    // Same-realm outside and cross-realm outside nodes dismiss popover
    assert.equal(
      isPointerDownOutsideContainer(strictContainer, { target: outsideNode }),
      true
    );
    assert.equal(
      isPointerDownOutsideContainer(strictContainer, {
        target: crossRealmNode,
      }),
      true
    );

    // composedPath inside vs outside vs throwing fallback
    assert.equal(
      isPointerDownOutsideContainer(strictContainer, {
        composedPath: () => [insideNode, strictContainer],
      }),
      false
    );
    assert.equal(
      isPointerDownOutsideContainer(strictContainer, {
        composedPath: () => [outsideNode],
      }),
      true
    );
    assert.equal(
      isPointerDownOutsideContainer(strictContainer, {
        composedPath: () => {
          throw new Error('composedPath blocked');
        },
        target: outsideNode,
      }),
      true
    );

    // Non-Node objects, primitives, null/undefined, throwing event.target, revoked proxies fail closed without throwing
    const throwingTargetEvent = Object.defineProperty({}, 'target', {
      get() {
        throw new Error('hostile event.target');
      },
    });
    const throwingContainsContainer = Object.defineProperty({}, 'contains', {
      get() {
        throw new Error('hostile container.contains');
      },
    });

    for (const [container, evt] of [
      [null, { target: outsideNode }],
      [undefined, { target: outsideNode }],
      [strictContainer, null],
      [strictContainer, undefined],
      [strictContainer, { target: null }],
      [strictContainer, { target: undefined }],
      [strictContainer, { target: 'text-primitive' }],
      [strictContainer, { target: 42 }],
      [strictContainer, { target: Symbol('non-node') }],
      [strictContainer, { target: { notANode: true } }],
      [strictContainer, throwingTargetEvent],
      [strictContainer, makeRevokedProxy({})],
      [throwingContainsContainer, { target: outsideNode }],
      [makeRevokedProxy({}), { target: outsideNode }],
      [{ contains: 'not-a-function' }, { target: outsideNode }],
    ] as const) {
      assert.equal(isPointerDownOutsideContainer(container, evt), false);
    }
  });

  it('guards event.key reads and element.focus() calls in try/catch', () => {
    assert.equal(isEscapeKeyEvent({ key: 'Escape' }), true);
    assert.equal(isEscapeKeyEvent({ key: 'Enter' }), false);
    assert.equal(isEscapeKeyEvent({ key: Symbol('Escape') }), false);
    assert.equal(isEscapeKeyEvent(null), false);
    assert.equal(isEscapeKeyEvent(undefined), false);
    assert.equal(isEscapeKeyEvent('Escape'), false);
    assert.equal(isEscapeKeyEvent(makeRevokedProxy({})), false);

    const throwingKeyEvent = Object.defineProperty({}, 'key', {
      get() {
        throw new Error('hostile event.key');
      },
    });
    assert.equal(isEscapeKeyEvent(throwingKeyEvent), false);

    let focused = 0;
    assert.equal(
      safeFocusElement({
        focus() {
          focused += 1;
        },
      }),
      true
    );
    assert.equal(focused, 1);

    assert.equal(
      safeFocusElement({
        focus() {
          throw new Error('focus blocked');
        },
      }),
      false
    );
    const throwingFocusGetter = Object.defineProperty({}, 'focus', {
      get() {
        throw new Error('hostile focus getter');
      },
    });
    assert.equal(safeFocusElement(throwingFocusGetter), false);
    assert.equal(safeFocusElement(null), false);
    assert.equal(safeFocusElement(undefined), false);
    assert.equal(safeFocusElement({ focus: 'not-a-fn' }), false);
    assert.equal(safeFocusElement(makeRevokedProxy({})), false);
  });
});

describe('CategoryPickerPopover Wave 163 options, hotCategories, and copy normalization (DOS/Rate#5571)', () => {
  it('normalizes options with dense-array, plain-record, throwing-getter, length-cap, and slug-dedup guards', () => {
    // Non-arrays and revoked Proxy arrays return []
    for (const bad of [
      null,
      undefined,
      'smartphones',
      123,
      {},
      makeRevokedProxy([]),
    ]) {
      assert.deepEqual(normalizeCategoryPickerOptions(bad), []);
    }

    // Sparse huge array only visits own entries without O(length) iteration
    const sparse = new Array<unknown>(1_000_000);
    sparse[0] = {
      slug: 'smartphones',
      iconName: 'phone',
      label: 'Smartphones',
      count: 12,
      viewCount: 1800,
    };
    sparse[999_999] = {
      slug: 'laptops',
      iconName: 'laptop',
      label: 'Laptops',
      count: 9,
    };
    const sparseNormalized = normalizeCategoryPickerOptions(sparse);
    assert.equal(sparseNormalized.length, 2);
    assert.equal(sparseNormalized[0]?.slug, 'smartphones');
    assert.equal(sparseNormalized[1]?.slug, 'laptops');

    // Throwing array index getter, non-plain records, throwing field getters, duplicate slugs
    const hostileList: unknown[] = [
      null,
      'string-entry',
      new Date(),
      new Map(),
      ['array-entry'],
      makeRevokedProxy({ slug: 'revoked' }),
      Object.defineProperty({}, 'slug', {
        enumerable: true,
        get() {
          throw new Error('hostile slug getter');
        },
      }),
      {
        slug: 'smartphones',
        iconName: 'phone',
        label: 'First Smartphones',
        count: 15,
        viewCount: 2500,
      },
      // Duplicate slug must be dropped to avoid duplicate React keys
      {
        slug: 'smartphones',
        iconName: 'tablet',
        label: 'Duplicate Smartphones',
        count: 99,
        viewCount: 9999,
      },
      // Throwing non-slug getters fall back cleanly while keeping valid slug
      Object.defineProperties(
        { slug: 'earbuds' },
        {
          label: {
            enumerable: true,
            get() {
              throw new Error('hostile label getter');
            },
          },
          iconName: {
            enumerable: true,
            get() {
              throw new Error('hostile iconName getter');
            },
          },
          count: {
            enumerable: true,
            get() {
              throw new Error('hostile count getter');
            },
          },
          viewCount: {
            enumerable: true,
            get() {
              throw new Error('hostile viewCount getter');
            },
          },
        }
      ),
      // Unsafe object keys rejected as slugs
      { slug: '__proto__', iconName: 'phone', label: 'Proto', count: 1 },
      { slug: 'constructor', iconName: 'phone', label: 'Ctor', count: 1 },
      { slug: 'prototype', iconName: 'phone', label: 'Proto2', count: 1 },
      { slug: '../escape', iconName: 'phone', label: 'Traversal', count: 1 },
    ];
    Object.defineProperty(hostileList, 1, {
      enumerable: true,
      get() {
        throw new Error('hostile index getter');
      },
    });

    const normalized = normalizeCategoryPickerOptions(hostileList);
    assert.equal(normalized.length, 2);
    assert.deepEqual(normalized[0], {
      slug: 'smartphones',
      iconName: 'phone',
      label: 'First Smartphones',
      count: 15,
      viewCount: 2500,
    });
    assert.deepEqual(normalized[1], {
      slug: 'earbuds',
      iconName: 'trophy',
      label: 'earbuds',
      count: 0,
    });

    // Length cap enforcement for options (256) and hotCategories (32)
    const many = Array.from({ length: 400 }, (_, i) => ({
      slug: `cat-${i}`,
      iconName: 'phone',
      label: `Category ${i}`,
      count: i,
      viewCount: i + 1,
    }));
    assert.equal(
      normalizeCategoryPickerOptions(many, MAX_CATEGORY_PICKER_OPTIONS).length,
      MAX_CATEGORY_PICKER_OPTIONS
    );
    assert.equal(
      normalizeCategoryPickerOptions(many, MAX_CATEGORY_PICKER_HOT_CATEGORIES)
        .length,
      MAX_CATEGORY_PICKER_HOT_CATEGORIES
    );
  });

  it('guards copy fields, prototype-walking groupLabels, and formatViewsShort safely', () => {
    // Non-plain records (custom prototype chain) are rejected completely by plain-record guard
    const inheritedGroupLabels = Object.create({
      tech: 'Polluted Tech From Prototype',
      appliances: 'Polluted Appliances',
    }) as Record<string, string>;
    inheritedGroupLabels.foodStays = 'Own Food & Stays';

    assert.equal(getSafeCategoryGroupLabel(inheritedGroupLabels, 'tech'), '');
    assert.equal(
      getSafeCategoryGroupLabel(inheritedGroupLabels, 'foodStays'),
      ''
    );

    // Null-prototype and plain records return only own properties
    const nullProtoGroupLabels = Object.create(null) as Record<string, string>;
    nullProtoGroupLabels.foodStays = 'Own Food & Stays';
    assert.equal(getSafeCategoryGroupLabel(nullProtoGroupLabels, 'tech'), '');
    assert.equal(
      getSafeCategoryGroupLabel(nullProtoGroupLabels, 'foodStays'),
      'Own Food & Stays'
    );

    // Plain object never walks Object.prototype even if polluted
    const origProtoTech = Object.getOwnPropertyDescriptor(
      Object.prototype,
      'tech'
    );
    try {
      Object.defineProperty(Object.prototype, 'tech', {
        value: 'Polluted On Object.prototype',
        configurable: true,
        writable: true,
      });
      const plainPartialLabels = { foodStays: 'Own Food & Stays' };
      assert.equal(getSafeCategoryGroupLabel(plainPartialLabels, 'tech'), '');
      assert.equal(
        getSafeCategoryGroupLabel(plainPartialLabels, 'foodStays'),
        'Own Food & Stays'
      );
    } finally {
      if (origProtoTech) {
        Object.defineProperty(Object.prototype, 'tech', origProtoTech);
      } else {
        delete (Object.prototype as Record<string, unknown>).tech;
      }
    }

    assert.equal(getSafeCategoryGroupLabel(null, 'tech'), '');
    assert.equal(getSafeCategoryGroupLabel(makeRevokedProxy({}), 'tech'), '');

    // Malformed / throwing copy object produces clean defaults without crashing
    const hostileCopy = Object.defineProperties(
      {
        ariaLabel: 'Categories\u0000\uD800',
        triggerLabel: 'A'.repeat(MAX_CATEGORY_PICKER_COPY_LENGTH + 100),
        allHubLabel: 12345,
        formatViewsShort: () => {
          throw new Error('formatter exploded');
        },
        groupLabels: nullProtoGroupLabels,
      },
      {
        searchPlaceholder: {
          enumerable: true,
          get() {
            throw new Error('hostile searchPlaceholder getter');
          },
        },
      }
    );

    const safeCopy = normalizeCategoryPickerCopy(hostileCopy);
    assert.equal(safeCopy.ariaLabel, 'Categories');
    assert.equal(safeCopy.triggerLabel.length, MAX_CATEGORY_PICKER_COPY_LENGTH);
    assert.equal(safeCopy.allHubLabel, '');
    assert.equal(safeCopy.searchPlaceholder, '');
    assert.equal(safeCopy.groupLabels.tech, '');
    assert.equal(safeCopy.groupLabels.foodStays, 'Own Food & Stays');
    assert.equal(Object.getPrototypeOf(safeCopy.groupLabels), null);

    // Null / revoked proxy copy never throws
    const emptyCopy = normalizeCategoryPickerCopy(makeRevokedProxy({}));
    assert.equal(emptyCopy.ariaLabel, '');
    assert.equal(emptyCopy.formatViewsShort, null);
    assert.equal(emptyCopy.groupLabels.tech, '');

    // formatCategoryPickerViewsShort: valid, throwing, non-function, non-string, control chars, non-finite
    assert.equal(
      formatCategoryPickerViewsShort(1800, 'en', (v: string) => `${v} views`),
      '1.8K views'
    );
    assert.equal(
      formatCategoryPickerViewsShort(1800, 'vi', () => {
        throw new Error('boom');
      }),
      '1,8K'
    );
    assert.equal(
      formatCategoryPickerViewsShort(1800, 'en', 'not-a-function'),
      '1.8K'
    );
    assert.equal(
      formatCategoryPickerViewsShort(1800, 'en', () => 999),
      '1.8K'
    );
    assert.equal(
      formatCategoryPickerViewsShort(1800, 'en', () => ''),
      null
    );
    const sanitizedViews = formatCategoryPickerViewsShort(
      1800,
      'en',
      (v: string) => `${v}\u0000\uD800 ${'x'.repeat(200)}`
    );
    assert.ok(sanitizedViews !== null);
    assert.equal(sanitizedViews.length, MAX_CATEGORY_PICKER_VIEWS_TEXT_LENGTH);
    assert.equal(HAS_CONTROL_CHAR_RE.test(sanitizedViews), false);
    assert.equal(HAS_LONE_SURROGATE_RE.test(sanitizedViews), false);

    for (const badViewCount of [
      0,
      -0,
      -500,
      0.2,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '1800',
      true,
      null,
      undefined,
      Symbol('views'),
    ]) {
      assert.equal(
        formatCategoryPickerViewsShort(
          badViewCount,
          'en',
          (v: string) => `${v} views`
        ),
        null
      );
    }
  });

  it('caps and sanitizes query, label, slug, iconName, count, viewCount, and macro-group lookups', () => {
    // Query sanitization preserves typing spaces and valid emojis, strips control chars & lone surrogates, caps length
    assert.equal(sanitizeCategoryPickerQuery('real estate '), 'real estate ');
    assert.equal(
      sanitizeCategoryPickerQuery('🔥\uD800\u0000phone\n\t'),
      '🔥phone '
    );
    assert.equal(
      sanitizeCategoryPickerQuery('a'.repeat(500)).length,
      MAX_CATEGORY_PICKER_QUERY_LENGTH
    );
    assert.equal(sanitizeCategoryPickerQuery(null), '');
    assert.equal(sanitizeCategoryPickerQuery(123), '');
    assert.equal(sanitizeCategoryPickerQuery(Symbol('q')), '');
    assert.equal(
      normalizeCategoryPickerSearchQuery('  Điện Thoại\u0000\uD800  '),
      'dien thoai'
    );

    // Slug sanitization
    assert.equal(sanitizeCategoryPickerSlug('smartphones'), 'smartphones');
    assert.equal(
      sanitizeCategoryPickerSlug('  smart\u0000\uD800\u200Bphones  '),
      'smartphones'
    );
    assert.equal(
      sanitizeCategoryPickerSlug('a'.repeat(300))?.length,
      MAX_CATEGORY_PICKER_SLUG_LENGTH
    );
    for (const badSlug of [
      '',
      '   ',
      '\u0000\uD800',
      '__proto__',
      'constructor',
      'prototype',
      '../etc/passwd',
      'a/b',
      'has space',
      null,
      undefined,
      42,
      Symbol('slug'),
    ]) {
      assert.equal(sanitizeCategoryPickerSlug(badSlug), null);
    }

    // Label & text sanitization
    const cleanLabel = sanitizeCategoryPickerLabel(
      `Điện thoại\u0000\uD800 ${'z'.repeat(300)}`
    );
    assert.equal(cleanLabel.length, MAX_CATEGORY_PICKER_LABEL_LENGTH);
    assert.equal(HAS_CONTROL_CHAR_RE.test(cleanLabel), false);
    assert.equal(HAS_LONE_SURROGATE_RE.test(cleanLabel), false);
    assert.equal(sanitizeCategoryPickerText(Symbol('text')), '');

    // Icon name validation
    assert.equal(normalizeCategoryPickerIconName('phone'), 'phone');
    assert.equal(normalizeCategoryPickerIconName('__proto__'), 'trophy');
    assert.equal(normalizeCategoryPickerIconName('bad icon!'), 'trophy');
    assert.equal(normalizeCategoryPickerIconName(123), 'trophy');

    // Numeric bounds for count & viewCount
    assert.equal(normalizeCategoryPickerCount(0), 0);
    assert.equal(Object.is(normalizeCategoryPickerCount(-0), 0), true);
    assert.equal(normalizeCategoryPickerCount(12.9), 12);
    assert.equal(normalizeCategoryPickerCount(1e30), Number.MAX_SAFE_INTEGER);
    for (const badCount of [
      -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '12',
      true,
      null,
      undefined,
      Symbol('c'),
    ]) {
      assert.equal(normalizeCategoryPickerCount(badCount), 0);
    }

    assert.equal(normalizeCategoryPickerViewCount(1800), 1800);
    assert.equal(
      normalizeCategoryPickerViewCount(1e30),
      Number.MAX_SAFE_INTEGER
    );
    for (const badView of [
      0,
      -0,
      -5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '1800',
      true,
      null,
      undefined,
    ]) {
      assert.equal(normalizeCategoryPickerViewCount(badView), undefined);
    }

    // Prototype-key slug like "toString" never crashes or walks Object.prototype in macro-group lookup
    assert.equal(
      resolveSafeCategoryMacroGroup('toString' as CanonicalCategorySlug),
      'realEstateLifestyle'
    );
    assert.equal(
      resolveSafeCategoryMacroGroup('valueOf' as CanonicalCategorySlug),
      'realEstateLifestyle'
    );

    const copy = normalizeCategoryPickerCopy(makeBaseCopy());
    const grouped = buildGroupedCategoryOptions(
      [
        {
          slug: 'smartphones',
          iconName: 'phone',
          label: 'Điện thoại',
          count: 12,
        },
        {
          slug: 'toString' as CanonicalCategorySlug,
          iconName: 'trophy',
          label: 'Custom Object Key',
          count: 3,
        },
      ],
      '',
      copy.groupLabels
    );
    assert.equal(grouped.length, 2);
    assert.equal(grouped[0]?.id, 'tech');
    assert.equal(grouped[1]?.id, 'realEstateLifestyle');
    assert.equal(grouped[1]?.items[0]?.slug, 'toString');

    const filtered = buildGroupedCategoryOptions(
      [
        {
          slug: 'smartphones',
          iconName: 'phone',
          label: 'Điện thoại',
          count: 12,
        },
        { slug: 'laptops', iconName: 'laptop', label: 'Laptop', count: 5 },
      ],
      'dien thoai',
      copy.groupLabels
    );
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0]?.items[0]?.slug, 'smartphones');
  });
});

describe('CategoryPickerPopover Wave 163 callbacks, prefetch dedup, and SSR guards (DOS/Rate#5571)', () => {
  it('wraps onSelectCategory, onSelectHub, and onPrefetchCategory in try/catch and deduplicates prefetch with a bounded set', async () => {
    const selected: string[] = [];
    assert.equal(
      invokeSafeCategorySelect(
        (slug: CanonicalCategorySlug) => selected.push(slug),
        'smartphones'
      ),
      true
    );
    assert.deepEqual(selected, ['smartphones']);

    assert.equal(
      invokeSafeCategorySelect(() => {
        throw new Error('select crash');
      }, 'smartphones'),
      false
    );
    assert.equal(invokeSafeCategorySelect('not-a-fn', 'smartphones'), false);
    assert.equal(
      invokeSafeCategorySelect(() => {}, '__proto__'),
      false
    );

    let hubClicks = 0;
    assert.equal(
      invokeSafeHubSelect(() => {
        hubClicks += 1;
      }),
      true
    );
    assert.equal(hubClicks, 1);
    assert.equal(
      invokeSafeHubSelect(() => {
        throw new Error('hub crash');
      }),
      false
    );
    assert.equal(invokeSafeHubSelect(null), false);

    // Prefetch dedup & error isolation
    const prefetched: string[] = [];
    const seen = new Set<string>();
    const onPrefetch = (slug: CanonicalCategorySlug) => prefetched.push(slug);

    assert.equal(
      invokeSafeCategoryPrefetch(onPrefetch, 'smartphones', seen, 3),
      true
    );
    // Duplicate hover/focus does not re-trigger
    assert.equal(
      invokeSafeCategoryPrefetch(onPrefetch, 'smartphones', seen, 3),
      false
    );
    assert.deepEqual(prefetched, ['smartphones']);

    // Non-function callback does not pollute dedup set
    assert.equal(
      invokeSafeCategoryPrefetch(undefined, 'laptops', seen, 3),
      false
    );
    assert.equal(seen.has('laptops'), false);

    // Invalid slug ignored
    assert.equal(
      invokeSafeCategoryPrefetch(onPrefetch, '__proto__', seen, 3),
      false
    );
    assert.equal(seen.size, 1);

    // Throwing prefetch is caught and recorded so repeated hovers do not storm errors
    let throwCount = 0;
    const throwingPrefetch = () => {
      throwCount += 1;
      throw new Error('prefetch failed');
    };
    assert.equal(
      invokeSafeCategoryPrefetch(throwingPrefetch, 'earbuds', seen, 3),
      false
    );
    assert.equal(
      invokeSafeCategoryPrefetch(throwingPrefetch, 'earbuds', seen, 3),
      false
    );
    assert.equal(throwCount, 1);

    // Bounded cache evicts oldest entry once maxSize is reached
    assert.equal(
      invokeSafeCategoryPrefetch(onPrefetch, 'tablets', seen, 3),
      true
    );
    assert.equal(seen.size, 3);
    assert.equal(
      invokeSafeCategoryPrefetch(onPrefetch, 'monitors', seen, 3),
      true
    );
    assert.equal(seen.size, 3);
    assert.equal(seen.has('smartphones'), false);
    assert.equal(seen.has('monitors'), true);

    // Async rejection clears the slug so subsequent hover/focus can retry
    const asyncSeen = new Set<string>();
    let asyncCalls = 0;
    const rejectingPrefetch = () => {
      asyncCalls += 1;
      return Promise.reject(new Error('transient network error'));
    };
    assert.equal(
      invokeSafeCategoryPrefetch(rejectingPrefetch, 'cameras', asyncSeen, 3),
      true
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(asyncSeen.has('cameras'), false);
    assert.equal(
      invokeSafeCategoryPrefetch(
        (slug: CanonicalCategorySlug) => prefetched.push(slug),
        'cameras',
        asyncSeen,
        3
      ),
      true
    );
    assert.equal(asyncCalls, 1);
    assert.equal(asyncSeen.has('cameras'), true);

    // Default bound caps large loops
    const defaultSeen = new Set<string>();
    for (let i = 0; i < MAX_CATEGORY_PICKER_PREFETCH_CACHE + 50; i += 1) {
      invokeSafeCategoryPrefetch(() => {}, `cat-${i}`, defaultSeen);
    }
    assert.equal(defaultSeen.size, MAX_CATEGORY_PICKER_PREFETCH_CACHE);
  });

  it('renders cleanly during SSR with hostile props, zero console.error warnings, and preserves static CWV guards', () => {
    const hostileOptions = [
      {
        slug: 'smartphones',
        iconName: 'phone',
        label: 'Smartphones\u0000\uD800',
        count: 12,
        viewCount: 1800,
      },
      // Duplicate slug should be deduplicated (zero React duplicate-key console.error)
      {
        slug: 'smartphones',
        iconName: 'phone',
        label: 'Duplicate Smartphones',
        count: 99,
        viewCount: Number.POSITIVE_INFINITY,
      },
      {
        slug: 'laptops',
        iconName: '__proto__',
        label: 'Laptops',
        count: -5,
        viewCount: Number.NaN,
      },
      null,
      'invalid-entry',
    ] as unknown as readonly CategoryPickerOption[];

    const inheritedGroupLabels = Object.create({
      tech: 'Inherited Tech Must Not Appear',
    }) as Record<string, string>;
    inheritedGroupLabels.tech = 'Tech';

    const hostileCopy = {
      ...makeBaseCopy(),
      formatViewsShort: () => {
        throw new Error('SSR formatViewsShort crash');
      },
      groupLabels: inheritedGroupLabels,
    } as unknown as CategoryPickerPopoverCopy;

    // Open popover SSR with hostile props succeeds with zero console errors
    const openHtml = renderWithZeroConsoleErrors(
      React.createElement(CategoryPickerPopover, {
        options: hostileOptions,
        hotCategories: hostileOptions,
        activeCategory: 'smartphones',
        showHubToggle: true,
        locale: 'en',
        copy: hostileCopy,
        onSelectCategory: () => {},
        onSelectHub: () => {},
        defaultOpen: true,
      })
    );
    assert.match(openHtml, /data-testid="category-picker-grid"/);
    assert.match(openHtml, /data-testid="category-picker-opt-smartphones"/);
    assert.match(openHtml, /data-testid="category-picker-opt-laptops"/);
    // Deduplicated: only 1 option button for smartphones
    assert.equal(
      openHtml.match(/data-testid="category-picker-opt-smartphones"/g)?.length,
      1
    );
    // Throwing formatViewsShort falls back cleanly to compact count "1.8K"
    assert.match(openHtml, /1\.8K/);
    // Negative count normalized to 0
    const laptopsBtn = openHtml.match(
      /<button[^>]*data-testid="category-picker-opt-laptops"[^>]*>[\s\S]*?<\/button>/
    );
    assert.ok(laptopsBtn?.[0].includes('>0<'));
    assert.equal(HAS_CONTROL_CHAR_RE.test(openHtml), false);
    assert.equal(HAS_LONE_SURROGATE_RE.test(openHtml), false);

    // Closed popover SSR with revoked Proxy copy still preserves popover container & skips grid/search
    const closedHtml = renderWithZeroConsoleErrors(
      React.createElement(CategoryPickerPopover, {
        options: makeRevokedProxy([]) as unknown as CategoryPickerOption[],
        hotCategories: makeRevokedProxy(
          []
        ) as unknown as CategoryPickerOption[],
        activeCategory: null,
        showHubToggle: true,
        copy: makeRevokedProxy({}) as unknown as CategoryPickerPopoverCopy,
        onSelectCategory: () => {},
        onSelectHub: () => {},
        defaultOpen: false,
      })
    );
    assert.match(closedHtml, /data-testid="category-picker-popover"/);
    assert.doesNotMatch(closedHtml, /data-testid="category-picker-grid"/);
    assert.doesNotMatch(closedHtml, /data-testid="category-picker-search"/);

    // Source hygiene & CWV static invariants
    const src = readFileSync(COMPONENT_PATH, 'utf8');
    const testSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');
    const forbiddenTenScaleRe = new RegExp(`/${'10'}\\b|thang ${'10'}`, 'i');
    for (const [label, content] of [
      ['CategoryPickerPopover.tsx', src],
      ['category-picker-popover-wave163.test.ts', testSrc],
    ] as const) {
      assert.doesNotMatch(
        content,
        /[\u2013\u2014]|&[mn]dash;/i,
        `${label} must contain zero em-dashes or en-dashes`
      );
      assert.doesNotMatch(
        content,
        forbiddenTenScaleRe,
        `${label} must contain zero ten-point score strings`
      );
    }
    assert.match(
      src,
      /if\s*\(\s*!isOpen\s*\)\s*return\s*\[\s*\]\s*;/,
      'CategoryPickerPopover.tsx must preserve closed-state short-circuit guard'
    );
  });
});
