'use client';

import React, {
  Component,
  Suspense,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import type CommunityQuarantineSubmitForm from './CommunityQuarantineSubmitForm';

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

type CommunityQuarantineSubmitFormModule =
  typeof import('./CommunityQuarantineSubmitForm');

let quarantineFormModulePromise: Promise<CommunityQuarantineSubmitFormModule> | null =
  null;

/**
 * Loads the deferred `CommunityQuarantineSubmitForm` client chunk on demand
 * while allowing retry if a speculative preload fails due to a transient
 * network error (DOS/Rate#4813).
 */
function loadCommunityQuarantineSubmitForm(): Promise<CommunityQuarantineSubmitFormModule> {
  if (!quarantineFormModulePromise) {
    quarantineFormModulePromise =
      import('./CommunityQuarantineSubmitForm').catch((err) => {
        quarantineFormModulePromise = null;
        InnerCommunityQuarantineSubmitForm = React.lazy(
          loadCommunityQuarantineSubmitForm
        );
        throw err;
      });
  }
  return quarantineFormModulePromise;
}

/**
 * Speculatively starts downloading the `CommunityQuarantineSubmitForm` chunk
 * without unmounting the SSR facade mid-tap or mid-keystroke.
 */
export function preloadCommunityQuarantineSubmitForm(): void {
  void loadCommunityQuarantineSubmitForm().catch(() => {
    // Ignore speculative preload errors; mount path keeps SSR facade on failure.
  });
}

let InnerCommunityQuarantineSubmitForm = React.lazy(
  loadCommunityQuarantineSubmitForm
);

const DEFAULT_QUARANTINE_FALLBACK = (
  <div
    className="min-h-[420px]"
    data-lazy-section="community-quarantine-submit-form"
    aria-busy="true"
  />
);

export interface QuarantineFormErrorBoundaryProps {
  readonly fallback: ReactNode;
  readonly children?: ReactNode;
}

interface QuarantineFormErrorBoundaryState {
  readonly hasError: boolean;
}

/**
 * Keeps the server-rendered SSR facade visible if loading or rendering the
 * deferred `CommunityQuarantineSubmitForm` chunk fails (e.g. offline or stale
 * chunk 404).
 */
export class QuarantineFormErrorBoundary extends Component<
  QuarantineFormErrorBoundaryProps,
  QuarantineFormErrorBoundaryState
> {
  state: QuarantineFormErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): QuarantineFormErrorBoundaryState {
    return { hasError: true };
  }

  override render() {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

export type QuarantineFieldKey =
  | 'url'
  | 'title'
  | 'currentPrice'
  | 'originalPrice'
  | 'sku'
  | 'consent'
  | 'submit';

export type QuarantineFocusTarget = QuarantineFieldKey | 'inspectLink';

export interface PendingQuarantineInteraction {
  url: string | null;
  title: string | null;
  currentPrice: string | null;
  originalPrice: string | null;
  sku: string | null;
  consentGranted: boolean | null;
  selectionField: Exclude<QuarantineFieldKey, 'consent' | 'submit'> | null;
  selectionStart: number | null;
  selectionEnd: number | null;
  selectionDirection: 'forward' | 'backward' | 'none' | null;
  focusField: QuarantineFocusTarget | null;
  submitForm: boolean;
}

export function createEmptyPendingQuarantineInteraction(): PendingQuarantineInteraction {
  return {
    url: null,
    title: null,
    currentPrice: null,
    originalPrice: null,
    sku: null,
    consentGranted: null,
    selectionField: null,
    selectionStart: null,
    selectionEnd: null,
    selectionDirection: null,
    focusField: null,
    submitForm: false,
  };
}

const FACADE_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const FACADE_CONTROL_CHARS_RE = /\p{Cc}+/gu;

function sanitizeFacadeInspectQuery(raw: string): string {
  const cleaned = raw
    .replace(FACADE_LONE_SURROGATE_RE, '')
    .replace(FACADE_CONTROL_CHARS_RE, '')
    .trim();
  if (cleaned.length <= 1024) return cleaned;
  const lastCode = cleaned.charCodeAt(1023);
  return lastCode >= 0xd800 && lastCode <= 0xdbff
    ? cleaned.slice(0, 1023)
    : cleaned.slice(0, 1024);
}

/**
 * Formats the `/inspect?q=` URL identically to `CommunityQuarantineSubmitForm`
 * without importing non-React modules into the lazy wrapper.
 */
export function buildQuarantineFacadeInspectHref(rawUrl: string): string {
  return `/inspect?q=${encodeURIComponent(sanitizeFacadeInspectQuery(rawUrl))}`;
}

/**
 * Synchronizes the SSR facade's "Check price history first" anchor `href` with
 * the entered product URL so clicks before chunk resolution preserve `?q=`.
 */
export function syncQuarantineFacadeInspectLink(
  container: HTMLElement | null,
  rawUrl: string
): string | null {
  if (!container || typeof container.querySelector !== 'function') {
    return null;
  }
  const link = container.querySelector<HTMLAnchorElement>(
    'a[data-quarantine-inspect-link="true"], a[href^="/inspect?q="]'
  );
  if (!link || typeof link.setAttribute !== 'function') {
    return null;
  }
  const nextHref = buildQuarantineFacadeInspectHref(rawUrl);
  link.setAttribute('href', nextHref);
  return nextHref;
}

function captureInputSelection(
  input: HTMLInputElement,
  field: Exclude<QuarantineFieldKey, 'consent' | 'submit'>,
  pending: PendingQuarantineInteraction
): void {
  try {
    if (typeof input.selectionStart === 'number') {
      pending.selectionField = field;
      pending.selectionStart = input.selectionStart;
      pending.selectionEnd =
        typeof input.selectionEnd === 'number'
          ? input.selectionEnd
          : input.selectionStart;
      const dir = input.selectionDirection;
      pending.selectionDirection =
        dir === 'forward' || dir === 'backward' || dir === 'none' ? dir : null;
    }
  } catch {
    // Numeric inputs do not expose selectionStart/End/Direction in browsers.
  }
}

function isFacadeFormValid(container: HTMLElement | null): boolean {
  if (!container || typeof container.querySelector !== 'function') {
    return false;
  }
  const facadeForm = container.querySelector<HTMLFormElement>(
    'form[data-quarantine-facade-form="true"]'
  );
  if (!facadeForm) return false;
  if (typeof facadeForm.checkValidity === 'function') {
    try {
      return facadeForm.checkValidity();
    } catch {
      return false;
    }
  }
  if (typeof facadeForm.querySelector === 'function') {
    const urlInput = facadeForm.querySelector<HTMLInputElement>(
      'input[data-quarantine-field="url"]'
    );
    const titleInput = facadeForm.querySelector<HTMLInputElement>(
      'input[data-quarantine-field="title"]'
    );
    const priceInput = facadeForm.querySelector<HTMLInputElement>(
      'input[data-quarantine-field="currentPrice"]'
    );
    const consentInput = facadeForm.querySelector<HTMLInputElement>(
      '#community-quarantine-consent'
    );
    if (!urlInput?.value?.trim()) return false;
    if (!titleInput?.value || titleInput.value.length < 3) {
      return false;
    }
    const rawPrice = priceInput?.value?.trim() ?? '';
    const numericPrice = Number(rawPrice);
    if (!rawPrice || !Number.isFinite(numericPrice) || numericPrice < 50000) {
      return false;
    }
    if (!consentInput?.checked) return false;
  }
  return true;
}

function asElement(target: EventTarget | null): Element | null {
  if (!target || typeof target !== 'object') return null;
  const candidate = target as Element;
  if (typeof candidate.closest === 'function') {
    return candidate;
  }
  const parent = (target as { parentElement?: Element | null }).parentElement;
  return parent && typeof parent.closest === 'function' ? parent : null;
}

function readAttr(el: Element | null | undefined, name: string): string | null {
  if (!el || typeof el.getAttribute !== 'function') return null;
  try {
    return el.getAttribute(name);
  } catch {
    return null;
  }
}

function safeClosest(
  el: Element | null | undefined,
  selector: string
): Element | null {
  if (!el || typeof el.closest !== 'function') return null;
  try {
    return el.closest(selector);
  } catch {
    return null;
  }
}

function parseFieldAttr(raw: string | null): QuarantineFieldKey | null {
  switch (raw) {
    case 'url':
    case 'title':
    case 'currentPrice':
    case 'originalPrice':
    case 'sku':
    case 'consent':
    case 'submit':
      return raw;
    default:
      return null;
  }
}

/**
 * Resolves an interactive control inside the quarantine form SSR facade from
 * an event target. Returns `null` for navigation links (such as `/inspect?q=`)
 * or non-control regions so normal link clicks never force chunk loading.
 */
export function detectQuarantineFacadeField(
  target: EventTarget | null
): QuarantineFieldKey | null {
  const el = asElement(target);
  if (!el) return null;

  if (safeClosest(el, 'a[href]')) {
    return null;
  }

  const directField = parseFieldAttr(readAttr(el, 'data-quarantine-field'));
  if (directField) return directField;

  if (readAttr(el, 'id') === 'community-quarantine-consent') {
    return 'consent';
  }

  const labelEl =
    el.tagName?.toUpperCase() === 'LABEL' ? el : safeClosest(el, 'label');
  if (labelEl) {
    const htmlFor = readAttr(labelEl, 'for');
    if (htmlFor === 'community-quarantine-consent') return 'consent';
    if (htmlFor === 'community-quarantine-url') return 'url';
    if (htmlFor === 'community-quarantine-title') return 'title';
    if (htmlFor === 'community-quarantine-current-price') return 'currentPrice';
    if (htmlFor === 'community-quarantine-original-price') {
      return 'originalPrice';
    }
    if (htmlFor === 'community-quarantine-sku') return 'sku';
  }

  const submitBtn =
    el.tagName?.toUpperCase() === 'BUTTON' ? el : safeClosest(el, 'button');
  if (
    submitBtn &&
    (readAttr(submitBtn, 'data-quarantine-submit') === 'true' ||
      (readAttr(submitBtn, 'type') === 'submit' &&
        safeClosest(submitBtn, 'form[data-quarantine-facade-form="true"]') !==
          null))
  ) {
    return 'submit';
  }

  const matchedField = safeClosest(el, '[data-quarantine-field]');
  if (matchedField) {
    return parseFieldAttr(readAttr(matchedField, 'data-quarantine-field'));
  }

  return null;
}

/**
 * Snapshots all non-default input values, checkbox state, and the active
 * control's live caret/selection range from the SSR facade form before
 * unmounting it so no pre-hydration edits, autofill values, or cursor moves
 * are ever lost.
 */
export function snapshotQuarantineFacadeValues(
  container: HTMLElement | null,
  pending: PendingQuarantineInteraction,
  activeElement?: Element | null
): boolean {
  if (!container || typeof container.querySelector !== 'function') {
    return false;
  }
  const facadeForm = container.querySelector<HTMLFormElement>(
    'form[data-quarantine-facade-form="true"]'
  );
  if (!facadeForm || typeof facadeForm.querySelector !== 'function') {
    return false;
  }

  const active =
    activeElement !== undefined
      ? activeElement
      : typeof document !== 'undefined'
        ? document.activeElement
        : null;

  let hasAnyValue = false;
  const textFields: ReadonlyArray<
    readonly [Exclude<QuarantineFieldKey, 'consent' | 'submit'>, string]
  > = [
    ['url', 'input[data-quarantine-field="url"]'],
    ['title', 'input[data-quarantine-field="title"]'],
    ['currentPrice', 'input[data-quarantine-field="currentPrice"]'],
    ['originalPrice', 'input[data-quarantine-field="originalPrice"]'],
    ['sku', 'input[data-quarantine-field="sku"]'],
  ];

  for (const [key, selector] of textFields) {
    const input = facadeForm.querySelector<HTMLInputElement>(selector);
    if (input && typeof input.value === 'string') {
      if (input.value.length > 0) {
        pending[key] = input.value;
        hasAnyValue = true;
      }
      if (
        input === active &&
        (input.value.length > 0 || pending[key] === null || pending[key] === '')
      ) {
        captureInputSelection(input, key, pending);
      }
    }
  }

  const consent = facadeForm.querySelector<HTMLInputElement>(
    '#community-quarantine-consent'
  );
  if (consent && typeof consent.checked === 'boolean') {
    if (consent.checked) {
      pending.consentGranted = true;
      hasAnyValue = true;
    } else if (pending.consentGranted !== null) {
      pending.consentGranted = false;
    }
  }

  return hasAnyValue;
}

export interface QuarantineFacadeObserverOptions {
  readonly pending: PendingQuarantineInteraction;
  readonly onPreload: () => void;
  readonly onMount: () => void;
  readonly onPointerDownChange?: (active: boolean) => void;
  readonly onComposingChange?: (active: boolean) => void;
}

/**
 * Attaches delegated DOM listeners to the SSR facade container until the lazy
 * `CommunityQuarantineSubmitForm` commits. Preloads on pointer/focus, keeps
 * the price-history link synced with the entered URL, protects pointer presses
 * and active IME composition from mid-gesture unmount, and captures validated
 * form state for seamless replay.
 */
export function observeQuarantineFacadeInteraction(
  container: HTMLElement | null,
  {
    pending,
    onPreload,
    onMount,
    onPointerDownChange,
    onComposingChange,
  }: QuarantineFacadeObserverOptions
): () => void {
  if (!container || typeof container.addEventListener !== 'function') {
    return () => {};
  }

  let pointerDownActive = false;
  let composingActive = false;
  let pointerUpClearTimer: ReturnType<typeof setTimeout> | null = null;
  let compositionEndTimer: ReturnType<typeof setTimeout> | null = null;
  let nullBlurClearTimer: ReturnType<typeof setTimeout> | null = null;

  const cancelPointerUpClearTimer = () => {
    if (pointerUpClearTimer !== null) {
      clearTimeout(pointerUpClearTimer);
      pointerUpClearTimer = null;
    }
  };

  const cancelCompositionEndTimer = () => {
    if (compositionEndTimer !== null) {
      clearTimeout(compositionEndTimer);
      compositionEndTimer = null;
    }
  };

  const cancelNullBlurClearTimer = () => {
    if (nullBlurClearTimer !== null) {
      clearTimeout(nullBlurClearTimer);
      nullBlurClearTimer = null;
    }
  };

  const setPointerDown = (active: boolean) => {
    if (pointerDownActive === active) return;
    pointerDownActive = active;
    onPointerDownChange?.(active);
  };

  const setComposing = (active: boolean) => {
    if (composingActive === active) return;
    composingActive = active;
    onComposingChange?.(active);
  };

  const findFacadeInspectLink = (
    el: Element | null
  ): HTMLAnchorElement | null => {
    const matched = safeClosest(
      el,
      'a[data-quarantine-inspect-link="true"], a[href^="/inspect?q="]'
    );
    return matched as HTMLAnchorElement | null;
  };

  const resolveLatestFacadeUrl = (): string => {
    if (typeof container.querySelector === 'function') {
      const urlInput = container.querySelector<HTMLInputElement>(
        'form[data-quarantine-facade-form="true"] input[data-quarantine-field="url"]'
      );
      if (urlInput && typeof urlInput.value === 'string' && urlInput.value) {
        return urlInput.value;
      }
    }
    return pending.url ?? '';
  };

  const handlePointerUp = () => {
    if (!pointerDownActive) return;
    cancelPointerUpClearTimer();
    pointerUpClearTimer = setTimeout(() => {
      pointerUpClearTimer = null;
      setPointerDown(false);
    }, 0);
  };

  const handlePointerCancel = () => {
    cancelPointerUpClearTimer();
    setPointerDown(false);
  };

  const isFacadeEvent = (el: Element | null): boolean => {
    if (typeof container.querySelector === 'function') {
      const facadeForm = container.querySelector(
        'form[data-quarantine-facade-form="true"]'
      );
      if (!facadeForm) return false;
      if (el && typeof el.closest === 'function') {
        return el.closest('form[data-quarantine-facade-form="true"]') !== null;
      }
    }
    return true;
  };

  const captureTextInput = (
    field: Exclude<QuarantineFieldKey, 'consent' | 'submit'>,
    target: EventTarget | null
  ) => {
    const input = target as HTMLInputElement | null;
    if (!input || typeof input.value !== 'string') return;
    pending[field] = input.value;
    pending.selectionField = field;
    pending.selectionStart = null;
    pending.selectionEnd = null;
    pending.selectionDirection = null;
    captureInputSelection(input, field, pending);
    pending.focusField = field;
    if (field === 'url') {
      syncQuarantineFacadeInspectLink(container, input.value);
    }
  };

  const handlePointerOver = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    if (detectQuarantineFacadeField(el) === null) return;
    onPreload();
  };

  const handlePointerDown = (event: Event) => {
    const el = asElement(event.target);
    if (findFacadeInspectLink(el)) {
      syncQuarantineFacadeInspectLink(container, resolveLatestFacadeUrl());
      const btn = (event as PointerEvent).button;
      // Protect primary/middle link taps from mid-gesture unmount if a form
      // chunk download resolves between pointerdown and click (skip secondary
      // button 2 because context menus can suppress pointerup).
      if (btn === undefined || btn === 0 || btn === 1) {
        cancelPointerUpClearTimer();
        setPointerDown(true);
      }
      return;
    }
    if (!isFacadeEvent(el)) return;
    const field = detectQuarantineFacadeField(el);
    if (!field) return;
    cancelPointerUpClearTimer();
    setPointerDown(true);
    onPreload();
  };

  const handleFocusIn = (event: Event) => {
    cancelNullBlurClearTimer();
    const el = asElement(event.target);
    if (findFacadeInspectLink(el)) {
      if (
        typeof container.querySelector === 'function' &&
        !container.querySelector('form[data-quarantine-facade-form="true"]')
      ) {
        return;
      }
      // Track the inspection link as a replayable focus target WITHOUT
      // triggering preload or hydration so Shift+Tab from the URL input to the
      // link preserves focus across an in-flight chunk swap.
      syncQuarantineFacadeInspectLink(container, resolveLatestFacadeUrl());
      pending.focusField = 'inspectLink';
      return;
    }
    if (!isFacadeEvent(el)) return;
    const field = detectQuarantineFacadeField(el);
    if (!field) return;
    pending.focusField = field;
    if (pointerDownActive) {
      onPreload();
      return;
    }
    onMount();
  };

  const handleFocusOut = (event: Event) => {
    if (pointerDownActive) return;
    const related = (event as FocusEvent).relatedTarget as Node | null;
    if (related) {
      cancelNullBlurClearTimer();
      if (
        typeof container.contains === 'function' &&
        !container.contains(related)
      ) {
        pending.focusField = null;
      }
      return;
    }
    // Chromium fires focusout with relatedTarget === null when React removes
    // the focused facade input during mutation before the layout effect
    // detaches this observer. Defer clearing to a macrotask so cleanup cancels
    // it during a swap while real background blurs still clear focusField.
    cancelNullBlurClearTimer();
    nullBlurClearTimer = setTimeout(() => {
      nullBlurClearTimer = null;
      pending.focusField = null;
    }, 0);
  };

  const handleCompositionStart = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const field = detectQuarantineFacadeField(el);
    if (!field || field === 'consent' || field === 'submit') return;
    cancelCompositionEndTimer();
    setComposing(true);
    pending.focusField = field;
    onPreload();
  };

  const handleCompositionEnd = (event: Event) => {
    const el = asElement(event.target);
    if (isFacadeEvent(el)) {
      const field = detectQuarantineFacadeField(el);
      if (field && field !== 'consent' && field !== 'submit') {
        pending.submitForm = false;
        captureTextInput(field, event.target);
      }
    }
    if (!composingActive) return;
    onMount();
    cancelCompositionEndTimer();
    // Wait one tick so browsers that emit the final `input` event right after
    // `compositionend` commit the composed diacritics before the facade swaps.
    compositionEndTimer = setTimeout(() => {
      compositionEndTimer = null;
      setComposing(false);
    }, 0);
  };

  const handleInputOrChange = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const field = detectQuarantineFacadeField(el);
    if (!field || field === 'submit') return;
    if ((event as { isComposing?: boolean }).isComposing === true) {
      cancelCompositionEndTimer();
      setComposing(true);
    }
    pending.submitForm = false;
    if (field === 'consent') {
      const checkbox = event.target as HTMLInputElement | null;
      if (checkbox && typeof checkbox.checked === 'boolean') {
        pending.consentGranted = checkbox.checked;
      }
      pending.focusField = 'consent';
    } else {
      captureTextInput(field, event.target);
    }
    onMount();
  };

  const handlePaste = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const field = detectQuarantineFacadeField(el);
    if (!field || field === 'consent' || field === 'submit') return;
    pending.submitForm = false;
    const input = event.target as HTMLInputElement | null;
    const clipboardData = (event as ClipboardEvent).clipboardData;
    const pastedText =
      clipboardData && typeof clipboardData.getData === 'function'
        ? clipboardData.getData('text') || clipboardData.getData('text/plain')
        : '';

    if (pastedText && input && typeof input.value === 'string') {
      let start = input.value.length;
      let end = start;
      try {
        if (typeof input.selectionStart === 'number') {
          start = input.selectionStart;
        }
        if (typeof input.selectionEnd === 'number') {
          end = input.selectionEnd;
        }
      } catch {
        // Number inputs do not expose selectionStart/End in browsers.
      }
      const nextValue =
        input.value.slice(0, start) + pastedText + input.value.slice(end);
      const nextCaret = start + pastedText.length;
      pending[field] = nextValue;
      pending.selectionField = field;
      pending.selectionStart = nextCaret;
      pending.selectionEnd = nextCaret;
      pending.selectionDirection = null;
      pending.focusField = field;
      if (field === 'url') {
        syncQuarantineFacadeInspectLink(container, nextValue);
      }
    } else {
      captureTextInput(field, event.target);
    }
    onMount();
  };

  const handleKeyDown = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    const field = detectQuarantineFacadeField(el);
    if (!field) return;
    if ((event as { isComposing?: boolean }).isComposing === true) {
      cancelCompositionEndTimer();
      setComposing(true);
    }
    pending.focusField = field;
    onMount();
  };

  const handleSubmit = (event: Event) => {
    const el = asElement(event.target);
    if (!isFacadeEvent(el)) return;
    if (typeof event.preventDefault === 'function') {
      event.preventDefault();
    }
    snapshotQuarantineFacadeValues(container, pending);
    pending.submitForm = isFacadeFormValid(container);
    cancelPointerUpClearTimer();
    cancelCompositionEndTimer();
    setPointerDown(false);
    setComposing(false);
    onMount();
  };

  const handleClick = (event: Event) => {
    const el = asElement(event.target);
    const inspectLink = findFacadeInspectLink(el);
    if (inspectLink) {
      cancelPointerUpClearTimer();
      setPointerDown(false);
      const nextHref = syncQuarantineFacadeInspectLink(
        container,
        resolveLatestFacadeUrl()
      );
      const mouseEv = event as MouseEvent;
      const isPrimaryUnmodifiedClick =
        !mouseEv.defaultPrevented &&
        (mouseEv.button === undefined || mouseEv.button === 0) &&
        !mouseEv.metaKey &&
        !mouseEv.ctrlKey &&
        !mouseEv.shiftKey &&
        !mouseEv.altKey;
      // Prevent the hydrated IntentLink's stale `/inspect?q=` React click
      // handler from overriding the updated DOM href when a URL was entered.
      if (
        nextHref &&
        nextHref !== '/inspect?q=' &&
        isPrimaryUnmodifiedClick &&
        typeof event.stopPropagation === 'function'
      ) {
        event.stopPropagation();
      }
      return;
    }

    if (!isFacadeEvent(el)) {
      cancelPointerUpClearTimer();
      setPointerDown(false);
      return;
    }
    const field = detectQuarantineFacadeField(el);
    if (!field) {
      cancelPointerUpClearTimer();
      setPointerDown(false);
      return;
    }

    // Clicking the consent <label> fires before the browser's label activation
    // toggles #community-quarantine-consent and dispatches the input's own
    // click/change events. Wait for that synthetic input event so we never
    // unmount the facade while consent.checked is still stale.
    if (
      field === 'consent' &&
      el &&
      el.tagName.toUpperCase() !== 'INPUT' &&
      typeof el.closest === 'function' &&
      el.closest('label[for="community-quarantine-consent"]') !== null
    ) {
      return;
    }

    pending.focusField = field;
    if (field === 'submit') {
      // Do not preventDefault or queue submitForm on button click: let native
      // HTML5 constraint validation run first. Only a validated form emits
      // `submit`, where handleSubmit prevents reload and queues submission.
      snapshotQuarantineFacadeValues(container, pending);
      onPreload();
      return;
    }

    cancelPointerUpClearTimer();
    if (field === 'consent') {
      pending.submitForm = false;
      snapshotQuarantineFacadeValues(container, pending);
    }

    setPointerDown(false);
    onMount();
  };

  const containerListeners: ReadonlyArray<readonly [string, EventListener]> = [
    ['pointerover', handlePointerOver],
    ['pointerdown', handlePointerDown],
    ['focusin', handleFocusIn],
    ['focusout', handleFocusOut],
    ['compositionstart', handleCompositionStart],
    ['compositionend', handleCompositionEnd],
    ['input', handleInputOrChange],
    ['change', handleInputOrChange],
    ['paste', handlePaste],
    ['keydown', handleKeyDown],
    ['submit', handleSubmit],
    ['click', handleClick],
  ];

  const attachedContainer: Array<readonly [string, EventListener]> = [];
  for (const [type, handler] of containerListeners) {
    try {
      container.addEventListener(type, handler);
      attachedContainer.push([type, handler]);
    } catch {
      // Ignore attachment errors in non-standard environments.
    }
  }

  const windowListeners: ReadonlyArray<readonly [string, EventListener]> = [
    ['pointerup', handlePointerUp],
    ['pointercancel', handlePointerCancel],
  ];
  const attachedWindow: Array<readonly [string, EventListener]> = [];
  if (
    typeof window !== 'undefined' &&
    typeof window.addEventListener === 'function'
  ) {
    for (const [type, handler] of windowListeners) {
      try {
        window.addEventListener(type, handler);
        attachedWindow.push([type, handler]);
      } catch {
        // Ignore window attachment errors in non-standard environments.
      }
    }
  }

  // Catch-up for typing, checking consent, or focusing that occurred on the
  // SSR facade before React finished hydrating this wrapper.
  let needsImmediateMount = snapshotQuarantineFacadeValues(container, pending);
  if (pending.url) {
    syncQuarantineFacadeInspectLink(container, pending.url);
  }
  if (typeof document !== 'undefined' && document.activeElement) {
    const activeEl = asElement(document.activeElement);
    if (
      activeEl &&
      typeof container.contains === 'function' &&
      container.contains(activeEl)
    ) {
      if (findFacadeInspectLink(activeEl)) {
        if (
          typeof container.querySelector !== 'function' ||
          container.querySelector(
            'form[data-quarantine-facade-form="true"]'
          ) !== null
        ) {
          pending.focusField = 'inspectLink';
        }
      } else if (isFacadeEvent(activeEl)) {
        const activeField = detectQuarantineFacadeField(activeEl);
        if (activeField) {
          pending.focusField = activeField;
          needsImmediateMount = true;
        }
      }
    }
  }
  if (needsImmediateMount) {
    onMount();
  }

  let cleaned = false;
  return () => {
    if (cleaned) return;
    cleaned = true;
    cancelPointerUpClearTimer();
    cancelCompositionEndTimer();
    cancelNullBlurClearTimer();
    setPointerDown(false);
    setComposing(false);
    if (typeof container.removeEventListener === 'function') {
      for (const [type, handler] of attachedContainer) {
        try {
          container.removeEventListener(type, handler);
        } catch {
          // Ignore cleanup errors in non-standard environments.
        }
      }
    }
    if (
      typeof window !== 'undefined' &&
      typeof window.removeEventListener === 'function'
    ) {
      for (const [type, handler] of attachedWindow) {
        try {
          window.removeEventListener(type, handler);
        } catch {
          // Ignore window cleanup errors in non-standard environments.
        }
      }
    }
  };
}

function applyNativeInputValue(
  input: HTMLInputElement | null,
  nextValue: string
): boolean {
  if (!input) return false;
  if (input.value === nextValue) return false;

  try {
    const proto =
      typeof HTMLInputElement !== 'undefined'
        ? HTMLInputElement.prototype
        : Object.getPrototypeOf(input);
    const setter = proto
      ? Object.getOwnPropertyDescriptor(proto, 'value')?.set
      : undefined;
    if (typeof setter === 'function') {
      setter.call(input, nextValue);
    } else {
      input.value = nextValue;
    }
    if (
      typeof Event === 'function' &&
      typeof input.dispatchEvent === 'function'
    ) {
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return true;
  } catch {
    return false;
  }
}

function queryLiveQuarantineControl(
  container: HTMLElement,
  field: QuarantineFocusTarget
): HTMLElement | null {
  if (typeof container.querySelector !== 'function') return null;

  switch (field) {
    case 'inspectLink':
      return container.querySelector<HTMLAnchorElement>(
        'a[data-quarantine-inspect-link="true"], a[href^="/inspect?q="]'
      );
    case 'url':
      return container.querySelector<HTMLInputElement>(
        'form input[type="url"]'
      );
    case 'title':
      return container.querySelector<HTMLInputElement>(
        'form input[id$="-title"]'
      );
    case 'currentPrice':
      return container.querySelector<HTMLInputElement>(
        'form input[id$="-current-price"]'
      );
    case 'originalPrice':
      return container.querySelector<HTMLInputElement>(
        'form input[id$="-original-price"]'
      );
    case 'sku':
      return container.querySelector<HTMLInputElement>(
        'form input[id$="-sku"]'
      );
    case 'consent':
      return container.querySelector<HTMLInputElement>(
        '#community-quarantine-consent'
      );
    case 'submit':
      return container.querySelector<HTMLButtonElement>(
        'form button[type="submit"]'
      );
  }
}

/**
 * Replays facade interactions captured while `CommunityQuarantineSubmitForm`
 * was still downloading (field values, consent checkbox, submit click, focus,
 * and caret selection) onto the newly committed interactive DOM. Returns a
 * cleanup function that cancels any scheduled deferred timers if unmounted
 * early.
 */
export function replayPendingQuarantineInteraction(
  container: HTMLElement | null,
  pending: PendingQuarantineInteraction
): () => void {
  const snapshot: PendingQuarantineInteraction = { ...pending };
  Object.assign(pending, createEmptyPendingQuarantineInteraction());

  if (!container || container.isConnected === false) {
    return () => {};
  }

  const timers: ReturnType<typeof setTimeout>[] = [];
  let appliedState = false;

  const textFieldKeys: ReadonlyArray<
    Exclude<QuarantineFieldKey, 'consent' | 'submit'>
  > = ['url', 'title', 'currentPrice', 'originalPrice', 'sku'];

  for (const key of textFieldKeys) {
    const val = snapshot[key];
    if (val !== null) {
      const liveInput = queryLiveQuarantineControl(
        container,
        key
      ) as HTMLInputElement | null;
      if (applyNativeInputValue(liveInput, val)) {
        appliedState = true;
      }
    }
  }

  if (snapshot.consentGranted !== null) {
    const liveConsent = queryLiveQuarantineControl(
      container,
      'consent'
    ) as HTMLInputElement | null;
    if (
      liveConsent &&
      liveConsent.checked !== snapshot.consentGranted &&
      typeof liveConsent.click === 'function'
    ) {
      liveConsent.click();
      appliedState = true;
    }
  }

  if (snapshot.submitForm) {
    const triggerSubmit = () => {
      if (container.isConnected === false) return;
      const submitBtn = queryLiveQuarantineControl(
        container,
        'submit'
      ) as HTMLButtonElement | null;
      if (
        submitBtn &&
        !submitBtn.disabled &&
        typeof submitBtn.click === 'function'
      ) {
        submitBtn.click();
        return;
      }
      if (typeof container.querySelector === 'function') {
        const form = container.querySelector<HTMLFormElement>('form');
        if (form && typeof form.requestSubmit === 'function') {
          form.requestSubmit();
        } else if (form && typeof form.dispatchEvent === 'function') {
          form.dispatchEvent(
            new Event('submit', { bubbles: true, cancelable: true })
          );
        }
      }
    };

    if (appliedState) {
      const timer = setTimeout(triggerSubmit, 0);
      timers.push(timer);
    } else {
      triggerSubmit();
    }
  }

  if (
    !snapshot.submitForm &&
    snapshot.focusField !== null &&
    typeof document !== 'undefined'
  ) {
    const active = document.activeElement;
    const focusLost =
      !active ||
      active === document.body ||
      active === document.documentElement ||
      (active as Node).isConnected === false;
    if (focusLost) {
      const targetEl = queryLiveQuarantineControl(
        container,
        snapshot.focusField
      );
      if (targetEl && typeof targetEl.focus === 'function') {
        targetEl.focus();
        const focusTrackedByDom = document.activeElement === targetEl;
        if (
          snapshot.selectionField !== null &&
          snapshot.selectionField === snapshot.focusField &&
          snapshot.selectionStart !== null &&
          typeof (targetEl as HTMLInputElement).setSelectionRange === 'function'
        ) {
          const inputEl = targetEl as HTMLInputElement;
          const selStart = snapshot.selectionStart;
          const selEnd = snapshot.selectionEnd ?? snapshot.selectionStart;
          const selDir = snapshot.selectionDirection;
          const expectedValue = snapshot[snapshot.selectionField] ?? '';

          const restoreSelection = () => {
            if (
              container.isConnected === false ||
              inputEl.isConnected === false
            ) {
              return;
            }
            const currentActive =
              typeof document !== 'undefined' ? document.activeElement : null;
            if (focusTrackedByDom && currentActive !== inputEl) {
              return;
            }
            if (
              currentActive &&
              currentActive !== inputEl &&
              currentActive !== document.body &&
              currentActive !== document.documentElement &&
              (currentActive as Node).isConnected !== false
            ) {
              return;
            }
            if (inputEl.value !== expectedValue) {
              return;
            }
            try {
              if (selDir) {
                inputEl.setSelectionRange(selStart, selEnd, selDir);
              } else {
                inputEl.setSelectionRange(selStart, selEnd);
              }
            } catch {
              // Ignore selection restoration errors on numeric/unsupported inputs.
            }
          };

          if (appliedState) {
            // Defer caret/selection restoration until after React 19 commits
            // controlled input values so selection never runs against an empty
            // pre-commit input or gets reset to the end by value reconciliation.
            const timer = setTimeout(restoreSelection, 0);
            timers.push(timer);
          } else {
            restoreSelection();
          }
        }
      }
    }
  }

  return () => {
    for (const timer of timers) {
      clearTimeout(timer);
    }
    timers.length = 0;
  };
}

function QuarantineMountCommitEffect({
  containerRef,
  pendingRef,
  replayCleanupRef,
  onBeforeReplay,
  onCommitted,
}: {
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly pendingRef: React.RefObject<PendingQuarantineInteraction>;
  readonly replayCleanupRef: React.RefObject<(() => void) | null>;
  readonly onBeforeReplay: () => void;
  readonly onCommitted: () => void;
}) {
  useIsomorphicLayoutEffect(() => {
    // Detach facade listeners BEFORE replaying synthetic events so they never
    // echo back into the facade observer, and replay synchronously before paint
    // so queued keystrokes/submits never observe an un-replayed live DOM.
    onBeforeReplay();
    const cancelDeferred = replayPendingQuarantineInteraction(
      containerRef.current,
      pendingRef.current
    );
    const prevCleanup = replayCleanupRef.current;
    replayCleanupRef.current = cancelDeferred;
    if (prevCleanup && prevCleanup !== cancelDeferred) {
      replayCleanupRef.current = () => {
        prevCleanup();
        cancelDeferred();
      };
    }
    onCommitted();
  }, [containerRef, pendingRef, replayCleanupRef, onBeforeReplay, onCommitted]);

  return null;
}

/**
 * Clears any queued submit intent when the deferred form chunk fails to load,
 * preventing an unintended auto-POST on a later retry, and announces a
 * localized retry notice in the facade's `role="status"` live region.
 */
export function handleQuarantineLoadFailure(
  container: HTMLElement | null,
  pending: PendingQuarantineInteraction,
  loadErrorMessage?: string
): void {
  const wasSubmitting = pending.submitForm;
  pending.submitForm = false;
  if (!wasSubmitting || !loadErrorMessage) return;
  if (!container || typeof container.querySelector !== 'function') return;
  const statusEl = container.querySelector<HTMLElement>('[role="status"]');
  if (statusEl) {
    statusEl.textContent = loadErrorMessage;
  }
}

export type LazyCommunityQuarantineSubmitFormProps = ComponentProps<
  typeof CommunityQuarantineSubmitForm
> & {
  readonly loadErrorMessage?: string;
  readonly ssrFallback?: ReactNode;
  readonly children?: ReactNode;
};

/**
 * Interaction-gated client `React.lazy` loader for
 * `CommunityQuarantineSubmitForm` on `/contact-us` (DOS/Rate#4813).
 *
 * The server renders an exact SSR-parity facade as `children` (or
 * `ssrFallback`) so initial paint ships 0 B of `CommunityQuarantineSubmitForm`
 * and `rate-domain-shell` JS with CLS 0.000, preloads on pointer/focus, and
 * mounts seamlessly on first form interaction while replaying all entered
 * fields, consent state, focus, and submit triggers.
 */
export function LazyCommunityQuarantineSubmitForm({
  loadErrorMessage,
  ssrFallback,
  children,
  ...formProps
}: LazyCommunityQuarantineSubmitFormProps) {
  const [shouldMount, setShouldMount] = useState(false);
  const [hasCommitted, setHasCommitted] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isMountedRef = useRef(true);
  const hasCommittedRef = useRef(false);
  const pointerDownActiveRef = useRef(false);
  const composingActiveRef = useRef(false);
  const deferredMountRef = useRef(false);
  const facadeCleanupRef = useRef<(() => void) | null>(null);
  const replayCleanupRef = useRef<(() => void) | null>(null);
  const pendingRef = useRef<PendingQuarantineInteraction>(
    createEmptyPendingQuarantineInteraction()
  );

  const detachFacadeObserver = useCallback(() => {
    const stop = facadeCleanupRef.current;
    facadeCleanupRef.current = null;
    stop?.();
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      detachFacadeObserver();
      replayCleanupRef.current?.();
      replayCleanupRef.current = null;
    };
  }, [detachFacadeObserver]);

  const handleCommitted = useCallback(() => {
    hasCommittedRef.current = true;
    setHasCommitted(true);
  }, []);

  const commitMount = useCallback(() => {
    if (!isMountedRef.current) return;
    if (pointerDownActiveRef.current || composingActiveRef.current) {
      deferredMountRef.current = true;
      return;
    }
    deferredMountRef.current = false;
    // Capture any latest values and caret selection directly from the SSR
    // facade DOM right before swapping to the live controlled form.
    snapshotQuarantineFacadeValues(containerRef.current, pendingRef.current);
    startTransition(() => {
      setShouldMount(true);
    });
  }, []);

  // Preload the split chunk first so the SSR facade DOM stays mounted and
  // editable while downloading, then swap atomically once the module is ready.
  const requestMount = useCallback(() => {
    void loadCommunityQuarantineSubmitForm()
      .then(() => {
        commitMount();
      })
      .catch(() => {
        handleQuarantineLoadFailure(
          containerRef.current,
          pendingRef.current,
          loadErrorMessage
        );
      });
  }, [commitMount, loadErrorMessage]);

  const handlePointerDownChange = useCallback(
    (active: boolean) => {
      pointerDownActiveRef.current = active;
      if (!active && !composingActiveRef.current && deferredMountRef.current) {
        commitMount();
      }
    },
    [commitMount]
  );

  const handleComposingChange = useCallback(
    (active: boolean) => {
      composingActiveRef.current = active;
      if (
        !active &&
        !pointerDownActiveRef.current &&
        deferredMountRef.current
      ) {
        commitMount();
      }
    },
    [commitMount]
  );

  useEffect(() => {
    if (hasCommitted || hasCommittedRef.current) return;
    const stop = observeQuarantineFacadeInteraction(containerRef.current, {
      pending: pendingRef.current,
      onPreload: preloadCommunityQuarantineSubmitForm,
      onMount: requestMount,
      onPointerDownChange: handlePointerDownChange,
      onComposingChange: handleComposingChange,
    });
    facadeCleanupRef.current = stop;
    return () => {
      if (facadeCleanupRef.current === stop) {
        facadeCleanupRef.current = null;
      }
      stop();
    };
  }, [
    hasCommitted,
    requestMount,
    handlePointerDownChange,
    handleComposingChange,
  ]);

  const resolvedFallback =
    ssrFallback ?? children ?? DEFAULT_QUARANTINE_FALLBACK;

  return (
    <div
      ref={containerRef}
      data-lazy-section="community-quarantine-submit-form"
    >
      {shouldMount ? (
        <QuarantineFormErrorBoundary fallback={resolvedFallback}>
          <Suspense fallback={resolvedFallback}>
            <InnerCommunityQuarantineSubmitForm {...formProps} />
            <QuarantineMountCommitEffect
              containerRef={containerRef}
              pendingRef={pendingRef}
              replayCleanupRef={replayCleanupRef}
              onBeforeReplay={detachFacadeObserver}
              onCommitted={handleCommitted}
            />
          </Suspense>
        </QuarantineFormErrorBoundary>
      ) : (
        resolvedFallback
      )}
    </div>
  );
}

export default LazyCommunityQuarantineSubmitForm;
