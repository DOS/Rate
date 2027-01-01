'use client';

import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import styles from '@/app/[locale]/merchants/[id]/merchant-profile.module.css';
import {
  CONTROL_CHARS_RE,
  appendItem,
  normalizeZero,
  parseSafeDecimalNumber,
  safeIsArray,
  sanitizeInlineText,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';
import { cn } from '@/lib/utils';
import {
  MERCHANT_REVIEW_FILTER_KEYS,
  matchesMerchantReviewFilter,
  type MerchantReviewFilterKey,
} from './merchant-review-filters';

export const DEFAULT_MERCHANT_REVIEW_LIST_ID = 'merchant-review-list';
export const MAX_MERCHANT_REVIEW_LIST_ID_LENGTH = 128;
export const MAX_MERCHANT_REVIEW_LABEL_LENGTH = 200;
export const MAX_MERCHANT_REVIEW_DOM_NODES = 10_000;

const MERCHANT_REVIEW_FILTER_KEY_SET: ReadonlySet<string> = new Set(
  MERCHANT_REVIEW_FILTER_KEYS
);
const NOOP = () => {};

/** Compact tuple: [tablistAria, allLabel, withReplyLabel, emptyTitle, resetBtn] */
export type MerchantReviewFilterLabelsTuple = readonly [
  string,
  string,
  string,
  string,
  string,
];

/** Compact tuple matching MERCHANT_REVIEW_FILTER_KEYS order: [all, 5, 4, 3, 2, 1, reply] */
export type MerchantReviewFilterCountsTuple = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

export interface MerchantReviewFilterTabsProps {
  readonly listId: string;
  readonly counts: MerchantReviewFilterCountsTuple;
  readonly labels: MerchantReviewFilterLabelsTuple;
}

export interface MerchantReviewDatasetLike {
  readonly rs?: unknown;
  readonly rr?: unknown;
}

export interface MerchantReviewNodeLike {
  readonly dataset?: MerchantReviewDatasetLike | null;
  hidden?: boolean | 'until-found';
}

export interface MerchantReviewNodeListLike {
  readonly length?: number;
  readonly [index: number]: MerchantReviewNodeLike | undefined;
  readonly forEach?: (
    callback: (node: MerchantReviewNodeLike | undefined) => void
  ) => void;
}

export interface MerchantReviewListElementLike {
  hidden?: boolean | 'until-found';
  readonly setAttribute?: (name: string, value: string) => void;
  readonly querySelectorAll?: (
    selector: string
  ) => MerchantReviewNodeListLike | null | undefined;
}

export interface MerchantReviewDocumentLike {
  readonly getElementById?: (
    id: string
  ) => MerchantReviewListElementLike | null | undefined;
}

export interface MerchantReviewDomFilterResult {
  readonly applied: boolean;
  readonly noMatches: boolean | null;
  readonly cleanup: () => void;
}

export interface MerchantReviewKeyboardEventLike {
  readonly key?: unknown;
  readonly altKey?: unknown;
  readonly ctrlKey?: unknown;
  readonly metaKey?: unknown;
  readonly shiftKey?: unknown;
  readonly preventDefault?: () => void;
}

export interface MerchantReviewFocusableLike {
  readonly focus?: () => void;
}

function readSafeOwnArraySlot(arr: unknown, index: number): unknown {
  if (!safeIsArray(arr)) {
    return undefined;
  }
  try {
    const len = arr.length;
    if (
      typeof len !== 'number' ||
      !Number.isSafeInteger(len) ||
      index < 0 ||
      index >= len
    ) {
      return undefined;
    }
    if (!Object.hasOwn(arr, index)) {
      return undefined;
    }
    return arr[index];
  } catch {
    return undefined;
  }
}

export function sanitizeMerchantReviewListId(raw: unknown): string {
  if (typeof raw !== 'string') {
    return '';
  }
  const bounded = sliceUtf16Safe(raw, MAX_MERCHANT_REVIEW_LIST_ID_LENGTH * 4);
  const cleaned = stripLoneSurrogates(bounded)
    .replace(CONTROL_CHARS_RE, '')
    .replace(/\s+/g, '')
    .trim();
  return sliceUtf16Safe(cleaned, MAX_MERCHANT_REVIEW_LIST_ID_LENGTH);
}

export function sanitizeMerchantReviewLabel(raw: unknown): string {
  return sanitizeInlineText(raw, MAX_MERCHANT_REVIEW_LABEL_LENGTH, true);
}

export function normalizeMerchantReviewCount(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
    return 0;
  }
  const bounded = Math.min(raw, Number.MAX_SAFE_INTEGER);
  const floored = Math.floor(bounded);
  return floored <= 0 ? 0 : normalizeZero(floored);
}

export function normalizeMerchantReviewCounts(
  raw: unknown
): MerchantReviewFilterCountsTuple {
  return [
    normalizeMerchantReviewCount(readSafeOwnArraySlot(raw, 0)),
    normalizeMerchantReviewCount(readSafeOwnArraySlot(raw, 1)),
    normalizeMerchantReviewCount(readSafeOwnArraySlot(raw, 2)),
    normalizeMerchantReviewCount(readSafeOwnArraySlot(raw, 3)),
    normalizeMerchantReviewCount(readSafeOwnArraySlot(raw, 4)),
    normalizeMerchantReviewCount(readSafeOwnArraySlot(raw, 5)),
    normalizeMerchantReviewCount(readSafeOwnArraySlot(raw, 6)),
  ];
}

export function normalizeMerchantReviewLabels(
  raw: unknown
): MerchantReviewFilterLabelsTuple {
  return [
    sanitizeMerchantReviewLabel(readSafeOwnArraySlot(raw, 0)),
    sanitizeMerchantReviewLabel(readSafeOwnArraySlot(raw, 1)),
    sanitizeMerchantReviewLabel(readSafeOwnArraySlot(raw, 2)),
    sanitizeMerchantReviewLabel(readSafeOwnArraySlot(raw, 3)),
    sanitizeMerchantReviewLabel(readSafeOwnArraySlot(raw, 4)),
  ];
}

export function normalizeMerchantReviewFilterKey(
  raw: unknown
): MerchantReviewFilterKey {
  if (typeof raw === 'string' && MERCHANT_REVIEW_FILTER_KEY_SET.has(raw)) {
    return raw as MerchantReviewFilterKey;
  }
  return 'all';
}

export function parseMerchantReviewNodeStar(raw: unknown): number | null {
  if (typeof raw === 'string' && raw.trim().startsWith('-')) {
    return null;
  }
  const parsed = parseSafeDecimalNumber(raw);
  if (parsed === null || !Number.isFinite(parsed) || parsed < 0) {
    return null;
  }
  return normalizeZero(parsed);
}

export function clampMerchantReviewTabIndex(
  index: unknown,
  total = MERCHANT_REVIEW_FILTER_KEYS.length
): number {
  const safeTotal =
    typeof total === 'number' && Number.isSafeInteger(total) && total > 0
      ? total
      : MERCHANT_REVIEW_FILTER_KEYS.length;
  if (typeof index !== 'number' || !Number.isFinite(index)) {
    return 0;
  }
  const truncated = Math.trunc(index);
  if (truncated <= 0) {
    return 0;
  }
  if (truncated >= safeTotal) {
    return safeTotal - 1;
  }
  return normalizeZero(truncated);
}

export function resolveMerchantReviewTabKeyNavigation(
  event: unknown,
  index: unknown,
  total = MERCHANT_REVIEW_FILTER_KEYS.length
): number | null {
  if (
    event === null ||
    event === undefined ||
    (typeof event !== 'object' && typeof event !== 'function')
  ) {
    return null;
  }

  let hasModifier = false;
  try {
    const evt = event as MerchantReviewKeyboardEventLike;
    hasModifier = Boolean(
      evt.altKey || evt.ctrlKey || evt.metaKey || evt.shiftKey
    );
  } catch {
    return null;
  }
  if (hasModifier) {
    return null;
  }

  let key: unknown;
  try {
    key = (event as MerchantReviewKeyboardEventLike).key;
  } catch {
    return null;
  }
  if (typeof key !== 'string') {
    return null;
  }

  const safeTotal =
    typeof total === 'number' && Number.isSafeInteger(total) && total > 0
      ? total
      : MERCHANT_REVIEW_FILTER_KEYS.length;
  const safeIndex = clampMerchantReviewTabIndex(index, safeTotal);

  if (key === 'ArrowRight') {
    return normalizeZero((safeIndex + 1) % safeTotal);
  }
  if (key === 'ArrowLeft') {
    return normalizeZero((safeIndex - 1 + safeTotal) % safeTotal);
  }
  if (key === 'Home') {
    return 0;
  }
  if (key === 'End') {
    return safeTotal - 1;
  }
  return null;
}

export function focusSafeMerchantReviewTab(
  tabs: unknown,
  index: unknown
): boolean {
  if (!safeIsArray(tabs)) {
    return false;
  }
  let len: number;
  try {
    const rawLen = tabs.length;
    if (
      typeof rawLen !== 'number' ||
      !Number.isSafeInteger(rawLen) ||
      rawLen <= 0
    ) {
      return false;
    }
    len = rawLen;
  } catch {
    return false;
  }

  const safeIndex = clampMerchantReviewTabIndex(
    index,
    MERCHANT_REVIEW_FILTER_KEYS.length
  );
  if (safeIndex >= len) {
    return false;
  }

  let el: unknown;
  try {
    if (!Object.hasOwn(tabs, safeIndex)) {
      return false;
    }
    el = tabs[safeIndex];
  } catch {
    return false;
  }

  if (
    el === null ||
    el === undefined ||
    (typeof el !== 'object' && typeof el !== 'function')
  ) {
    return false;
  }

  try {
    const focus = (el as MerchantReviewFocusableLike).focus;
    if (typeof focus !== 'function') {
      return false;
    }
    focus.call(el);
    return true;
  } catch {
    return false;
  }
}

export function handleMerchantReviewTabKeyDown(
  event: unknown,
  index: unknown,
  callbacks: {
    readonly selectTab?: (nextIndex: number) => void;
    readonly focusTab?: (nextIndex: number) => boolean;
    readonly total?: number;
  }
): boolean {
  let total: number | undefined;
  let selectTab: ((nextIndex: number) => void) | undefined;
  let focusTab: ((nextIndex: number) => boolean) | undefined;
  try {
    if (callbacks && typeof callbacks === 'object') {
      total = callbacks.total;
      selectTab = callbacks.selectTab;
      focusTab = callbacks.focusTab;
    }
  } catch {
    return false;
  }

  const nextIndex = resolveMerchantReviewTabKeyNavigation(event, index, total);
  if (nextIndex === null) {
    return false;
  }

  try {
    const preventDefault = (event as MerchantReviewKeyboardEventLike)
      .preventDefault;
    if (typeof preventDefault === 'function') {
      preventDefault.call(event);
    }
  } catch {
    // Ignore preventDefault errors
  }

  try {
    if (typeof selectTab === 'function') {
      selectTab(nextIndex);
    }
  } catch {
    // Ignore tab selection errors
  }

  try {
    if (typeof focusTab === 'function') {
      focusTab(nextIndex);
    }
  } catch {
    // Ignore focus callback errors
  }

  return true;
}

function readSafeDatasetAttr(
  node: MerchantReviewNodeLike,
  key: 'rs' | 'rr'
): unknown {
  try {
    const dataset = node.dataset;
    if (
      dataset === null ||
      dataset === undefined ||
      (typeof dataset !== 'object' && typeof dataset !== 'function')
    ) {
      return undefined;
    }
    return Object.hasOwn(dataset, key) ? dataset[key] : undefined;
  } catch {
    return undefined;
  }
}

function collectSafeReviewNodes(rawNodes: unknown): {
  readonly ok: boolean;
  readonly nodes: MerchantReviewNodeLike[];
} {
  if (
    rawNodes === null ||
    rawNodes === undefined ||
    (typeof rawNodes !== 'object' && typeof rawNodes !== 'function')
  ) {
    return { ok: false, nodes: [] };
  }

  const nodes: MerchantReviewNodeLike[] = [];
  const isArr = safeIsArray(rawNodes);
  let rawLen: unknown;
  let hasNumericLen = false;
  try {
    rawLen = (rawNodes as MerchantReviewNodeListLike).length;
    hasNumericLen =
      typeof rawLen === 'number' && Number.isSafeInteger(rawLen) && rawLen >= 0;
  } catch {
    hasNumericLen = false;
  }

  if (hasNumericLen) {
    const count = Math.min(rawLen as number, MAX_MERCHANT_REVIEW_DOM_NODES);
    for (let i = 0; i < count; i += 1) {
      try {
        if (isArr && !Object.hasOwn(rawNodes, i)) {
          continue;
        }
        const node = (rawNodes as MerchantReviewNodeListLike)[i];
        if (
          node !== null &&
          node !== undefined &&
          (typeof node === 'object' || typeof node === 'function')
        ) {
          appendItem(nodes, node);
        }
      } catch {
        // Skip failing node entry without aborting collection
      }
    }
    return { ok: true, nodes };
  }

  try {
    const forEachFn = (rawNodes as MerchantReviewNodeListLike).forEach;
    if (typeof forEachFn !== 'function') {
      return { ok: false, nodes: [] };
    }
    forEachFn.call(rawNodes, (node: MerchantReviewNodeLike | undefined) => {
      if (nodes.length >= MAX_MERCHANT_REVIEW_DOM_NODES) {
        return;
      }
      if (
        node !== null &&
        node !== undefined &&
        (typeof node === 'object' || typeof node === 'function')
      ) {
        appendItem(nodes, node);
      }
    });
    return { ok: true, nodes };
  } catch {
    return { ok: nodes.length > 0, nodes };
  }
}

export function applyMerchantReviewDomFilter(params: {
  readonly doc?: MerchantReviewDocumentLike | null;
  readonly listId: unknown;
  readonly activeKey: unknown;
  readonly activeTabId?: unknown;
}): MerchantReviewDomFilterResult {
  let doc: MerchantReviewDocumentLike | null | undefined;
  let rawListId: unknown;
  let rawActiveKey: unknown;
  let rawActiveTabId: unknown;
  try {
    if (!params || typeof params !== 'object') {
      return { applied: false, noMatches: null, cleanup: NOOP };
    }
    doc = params.doc;
    rawListId = params.listId;
    rawActiveKey = params.activeKey;
    rawActiveTabId = params.activeTabId;
  } catch {
    return { applied: false, noMatches: null, cleanup: NOOP };
  }

  const safeListId = sanitizeMerchantReviewListId(rawListId);
  if (
    !safeListId ||
    doc === null ||
    doc === undefined ||
    (typeof doc !== 'object' && typeof doc !== 'function')
  ) {
    return { applied: false, noMatches: null, cleanup: NOOP };
  }

  const safeActiveKey = normalizeMerchantReviewFilterKey(rawActiveKey);
  const sanitizedActiveTabId = sanitizeMerchantReviewListId(rawActiveTabId);
  const safeActiveTabId =
    sanitizedActiveTabId || `${safeListId}-t-${safeActiveKey}`;
  const defaultTabId = `${safeListId}-t-all`;

  let listEl: MerchantReviewListElementLike | null = null;
  try {
    const getById = doc.getElementById;
    if (typeof getById !== 'function') {
      return { applied: false, noMatches: null, cleanup: NOOP };
    }
    const found = getById.call(doc, safeListId);
    if (
      found !== null &&
      found !== undefined &&
      (typeof found === 'object' || typeof found === 'function')
    ) {
      listEl = found;
    }
  } catch {
    return { applied: false, noMatches: null, cleanup: NOOP };
  }
  if (!listEl) {
    return { applied: false, noMatches: null, cleanup: NOOP };
  }

  try {
    const setAttr = listEl.setAttribute;
    if (typeof setAttr === 'function') {
      setAttr.call(listEl, 'aria-labelledby', safeActiveTabId);
    }
  } catch {
    // Ignore aria-labelledby update error and continue filtering
  }

  let rawNodes: unknown = null;
  let queryFailed = false;
  try {
    const queryAll = listEl.querySelectorAll;
    if (typeof queryAll === 'function') {
      rawNodes = queryAll.call(listEl, '[data-rs]');
    } else {
      queryFailed = true;
    }
  } catch {
    queryFailed = true;
  }

  const collected = queryFailed
    ? { ok: false, nodes: [] as MerchantReviewNodeLike[] }
    : collectSafeReviewNodes(rawNodes);
  const nodes = collected.nodes;

  const cleanup = () => {
    try {
      listEl.hidden = false;
    } catch {
      // Ignore listEl.hidden restore failure so remaining restores run
    }
    try {
      const setAttr = listEl.setAttribute;
      if (typeof setAttr === 'function') {
        setAttr.call(listEl, 'aria-labelledby', defaultTabId);
      }
    } catch {
      // Ignore aria-labelledby restore failure so node restores run
    }
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      if (!node) continue;
      try {
        node.hidden = false;
      } catch {
        // Never let one failing node abort restoring remaining nodes
      }
    }
  };

  if (!collected.ok) {
    return { applied: false, noMatches: null, cleanup };
  }

  let visibleCount = 0;
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (!node) continue;

    const rawStar = readSafeDatasetAttr(node, 'rs');
    const rawReply = readSafeDatasetAttr(node, 'rr');
    const parsedStar = parseMerchantReviewNodeStar(rawStar);
    const star = parsedStar ?? 0;
    const hasReply = rawReply === '1';

    let show = false;
    try {
      show = Boolean(
        matchesMerchantReviewFilter(star, hasReply, safeActiveKey)
      );
    } catch {
      show = safeActiveKey === 'all';
    }

    try {
      node.hidden = !show;
    } catch {
      // Ignore single node hidden mutation failure and continue filtering
    }

    if (show) {
      visibleCount += 1;
    }
  }

  const noMatches = visibleCount === 0;
  try {
    listEl.hidden = noMatches;
  } catch {
    // Ignore listEl.hidden mutation failure
  }

  return {
    applied: true,
    noMatches,
    cleanup,
  };
}

/**
 * Lightweight, keyboard-accessible review filter tabs (`All` / `5★`..`1★` /
 * `With Seller Reply`). Controls server-rendered review `<article>` items in
 * `#${listId}` without duplicating review JSX in the RSC flight payload,
 * staying well under `perf-budget.spec.ts` caps (DOS/Rate#3725).
 */
export default function MerchantReviewFilterTabs({
  listId,
  counts,
  labels,
}: MerchantReviewFilterTabsProps) {
  const [activeIndex, setActiveIndex] = useState(0);
  const [domEmpty, setDomEmpty] = useState<boolean | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const safeListId = sanitizeMerchantReviewListId(listId);
  const safeCounts = normalizeMerchantReviewCounts(counts);
  const safeLabels = normalizeMerchantReviewLabels(labels);
  const domIdPrefix = safeListId || DEFAULT_MERCHANT_REVIEW_LIST_ID;

  const safeActiveIndex = clampMerchantReviewTabIndex(activeIndex);
  const activeKey = MERCHANT_REVIEW_FILTER_KEYS[safeActiveIndex] ?? 'all';
  const activeCount = safeCounts[safeActiveIndex] ?? 0;
  const activeTabId = `${domIdPrefix}-t-${activeKey}`;
  const emptyPanelId = `${domIdPrefix}-empty`;
  const isEmpty = domEmpty ?? activeCount === 0;

  useEffect(() => {
    const result = applyMerchantReviewDomFilter({
      doc: typeof document !== 'undefined' ? document : null,
      listId: safeListId,
      activeKey,
      activeTabId,
    });
    if (result.applied && result.noMatches !== null) {
      setDomEmpty(result.noMatches);
    }
    return result.cleanup;
  }, [activeKey, activeTabId, safeListId]);

  const getTabLabel = (key: MerchantReviewFilterKey): string => {
    if (key === 'all') return safeLabels[1];
    if (key === 'reply') return safeLabels[2];
    return `${key}★`;
  };

  const selectTab = (nextIndex: number) => {
    const clamped = clampMerchantReviewTabIndex(nextIndex);
    setDomEmpty(null);
    setActiveIndex(clamped);
  };

  const handleKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number
  ) => {
    handleMerchantReviewTabKeyDown(event, index, {
      selectTab,
      focusTab: (nextIndex) =>
        focusSafeMerchantReviewTab(tabRefs.current, nextIndex),
    });
  };

  const handleReset = () => {
    selectTab(0);
    focusSafeMerchantReviewTab(tabRefs.current, 0);
  };

  return (
    <>
      <div
        role="tablist"
        aria-label={safeLabels[0] || undefined}
        className={cn(
          styles.tabBar,
          'flex-nowrap! overflow-x-auto snap-x snap-proximity pb-[4px] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:flex-wrap! sm:overflow-visible sm:pb-[0px]'
        )}
        data-testid="merchant-review-filter-tabs"
      >
        {MERCHANT_REVIEW_FILTER_KEYS.map((key, index) => {
          const isSelected = safeActiveIndex === index;
          const count = safeCounts[index] ?? 0;
          const tabId = `${domIdPrefix}-t-${key}`;
          const controlsId = isSelected && isEmpty ? emptyPanelId : domIdPrefix;
          return (
            <button
              key={key}
              ref={(el) => {
                tabRefs.current[index] = el;
              }}
              id={tabId}
              type="button"
              role="tab"
              aria-selected={isSelected}
              aria-controls={controlsId}
              tabIndex={isSelected ? 0 : -1}
              className="shrink-0 snap-start transition-colors hover:border-border-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none"
              data-testid={`merchant-review-tab-${key}`}
              onClick={() => selectTab(index)}
              onKeyDown={(e) => handleKeyDown(e, index)}
            >
              {getTabLabel(key)} ({count})
            </button>
          );
        })}
      </div>

      <div
        id={emptyPanelId}
        role="tabpanel"
        aria-labelledby={activeTabId}
        aria-live="polite"
        className={styles.filterEmpty}
        data-testid="merchant-review-filter-empty"
        hidden={!isEmpty}
      >
        {isEmpty && (
          <>
            <span>{safeLabels[3]}</span>
            <button
              type="button"
              className={cn(
                styles.filterReset,
                'transition-colors hover:bg-elevated focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none'
              )}
              data-testid="merchant-review-filter-reset"
              onClick={handleReset}
            >
              {safeLabels[4]}
            </button>
          </>
        )}
      </div>
    </>
  );
}
