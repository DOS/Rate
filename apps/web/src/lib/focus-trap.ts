/** Elements that can take keyboard focus, before the visibility check. */
const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const INDEX_KEY_RE = /^(?:0|[1-9]\d*)$/;

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function appendItem<T>(target: T[], item: T): void {
  setOwnProperty(target, target.length, item);
}

function denseArrayItems<T>(items: unknown): T[] {
  if (!safeIsArray(items)) return [];
  let keys: string[];
  try {
    keys = Object.keys(items);
  } catch {
    return [];
  }
  const out: T[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key) || !INDEX_KEY_RE.test(key)) continue;
    try {
      appendItem(out, (items as readonly T[])[key as unknown as number]!);
    } catch {
      // Skip elements whose getter throws.
    }
  }
  return out;
}

function safeCollectionToArray<T>(collection: unknown): T[] {
  if (
    collection === null ||
    (typeof collection !== 'object' && typeof collection !== 'function')
  ) {
    return [];
  }
  if (safeIsArray(collection)) {
    return denseArrayItems<T>(collection);
  }
  let rawItem: unknown;
  try {
    rawItem = (collection as { item?: unknown }).item;
  } catch {
    rawItem = undefined;
  }
  if (typeof rawItem === 'function') {
    let rawLength: unknown;
    try {
      rawLength = (collection as { length?: unknown }).length;
    } catch {
      return [];
    }
    if (
      typeof rawLength !== 'number' ||
      !Number.isFinite(rawLength) ||
      rawLength <= 0
    ) {
      return [];
    }
    const len = Math.trunc(rawLength);
    const out: T[] = [];
    const itemFn = rawItem as (this: unknown, index: number) => T | null;
    for (let i = 0; i < len; i += 1) {
      try {
        const entry = itemFn.call(collection, i);
        if (entry !== null && entry !== undefined) {
          appendItem(out, entry);
        }
      } catch {
        // Skip entries whose lookup throws.
      }
    }
    return out;
  }
  let keys: string[];
  try {
    keys = Object.keys(collection);
  } catch {
    return [];
  }
  const out: T[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key) || !INDEX_KEY_RE.test(key)) continue;
    try {
      appendItem(out, (collection as Record<string, T>)[key]!);
    } catch {
      // Skip entries whose getter throws.
    }
  }
  return out;
}

function isObjectLike(value: unknown): value is object {
  return value !== null && typeof value === 'object';
}

function isAccessibleObject(value: unknown): value is object {
  if (!isObjectLike(value)) return false;
  try {
    Object.getPrototypeOf(value);
    return true;
  } catch {
    return false;
  }
}

function isHtmlElement(value: unknown): value is HTMLElement {
  if (!isObjectLike(value) || typeof HTMLElement !== 'function') return false;
  try {
    return value instanceof HTMLElement;
  } catch {
    return false;
  }
}

function isTabbableElement(el: unknown): el is HTMLElement {
  if (!isAccessibleObject(el)) return false;
  try {
    const candidate = el as HTMLElement;
    const tabIndex = candidate.tabIndex;
    if (
      typeof tabIndex !== 'number' ||
      !Number.isFinite(tabIndex) ||
      tabIndex < 0
    ) {
      return false;
    }
    if (
      typeof candidate.closest !== 'function' ||
      candidate.closest('[inert]')
    ) {
      return false;
    }
    if (typeof candidate.getClientRects !== 'function') return false;
    const rects = candidate.getClientRects();
    if (!rects || typeof rects.length !== 'number' || rects.length <= 0) {
      return false;
    }
    if (typeof getComputedStyle !== 'function') return false;
    const style = getComputedStyle(candidate);
    return Boolean(style && style.visibility !== 'hidden');
  } catch {
    return false;
  }
}

function isElementAfterSpot(spot: Node, el: HTMLElement): boolean {
  try {
    if (typeof spot.contains === 'function' && spot.contains(el)) return true;
    if (typeof spot.compareDocumentPosition === 'function') {
      const followingMask =
        typeof Node !== 'undefined' &&
        typeof Node.DOCUMENT_POSITION_FOLLOWING === 'number'
          ? Node.DOCUMENT_POSITION_FOLLOWING
          : 4;
      return Boolean(spot.compareDocumentPosition(el) & followingMask);
    }
    return false;
  } catch {
    return false;
  }
}

function doesElementContainSpot(el: HTMLElement, spot: Node): boolean {
  try {
    return typeof el.contains === 'function' && el.contains(spot);
  } catch {
    return false;
  }
}

function anyKeptInsideSibling(
  keptList: readonly HTMLElement[],
  sibling: HTMLElement
): boolean {
  for (let i = 0; i < keptList.length; i += 1) {
    try {
      if (
        typeof sibling.contains === 'function' &&
        sibling.contains(keptList[i]!)
      ) {
        return true;
      }
    } catch {
      // Ignore throwing contains() calls on adversarial nodes.
    }
  }
  return false;
}

function noop(): void {}

const CHILD_LIST_OBSERVE_OPTS: MutationObserverInit = (() => {
  const opts = Object.create(null) as MutationObserverInit;
  setOwnProperty(opts, 'childList', true);
  return opts;
})();

const INERT_ATTR_OBSERVE_OPTS: MutationObserverInit = (() => {
  const opts = Object.create(null) as MutationObserverInit;
  const filter: string[] = [];
  appendItem(filter, 'inert');
  setOwnProperty(opts, 'attributeFilter', filter);
  return opts;
})();

/**
 * Where Tab (or Shift+Tab when `backwards`) must send focus to stay inside a
 * trap whose tabbable elements are `items`, in DOM order. Returns null when
 * the browser's own move already stays inside: only the ends wrap, and focus
 * that is outside the trap comes back to its first (or last) element.
 */
export function wrapFocusTarget<T>(
  items: readonly T[],
  active: T | null,
  backwards: boolean
): T | null {
  const dense = denseArrayItems<T>(items);
  if (dense.length === 0) return null;
  const first = dense[0]!;
  const last = dense[dense.length - 1]!;
  let index = -1;
  if (active !== null) {
    for (let i = 0; i < dense.length; i += 1) {
      if (dense[i] === active) {
        index = i;
        break;
      }
    }
  }
  const goBack = Boolean(backwards);
  if (index === -1) return goBack ? last : first;
  if (goBack && index === 0) return last;
  if (!goBack && index === dense.length - 1) return first;
  return null;
}

/** The elements inside `root` that Tab can reach, in DOM order. */
export function tabbableIn(root: HTMLElement): HTMLElement[] {
  if (!isAccessibleObject(root)) return [];
  let candidates: unknown;
  try {
    const qsa = root.querySelectorAll;
    if (typeof qsa !== 'function') return [];
    candidates = qsa.call(root, FOCUSABLE_SELECTOR);
  } catch {
    return [];
  }
  const list = safeCollectionToArray<unknown>(candidates);
  const out: HTMLElement[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const el = list[i];
    if (isTabbableElement(el)) {
      appendItem(out, el);
    }
  }
  return out;
}

/**
 * Where Tab (or Shift+Tab when `backwards`) goes from `spot`, a non-focusable
 * node that was clicked: the first of `items` after it (or the last before
 * it), wrapping to the other end when there is none.
 */
export function tabFromSpot(
  items: readonly HTMLElement[],
  spot: Node,
  backwards: boolean
): HTMLElement | null {
  if (!isAccessibleObject(spot)) return null;
  const dense = denseArrayItems<HTMLElement>(items);
  if (dense.length === 0) return null;
  if (backwards) {
    for (let i = dense.length - 1; i >= 0; i -= 1) {
      const el = dense[i]!;
      if (!isAccessibleObject(el)) continue;
      if (!isElementAfterSpot(spot, el) && !doesElementContainSpot(el, spot)) {
        return el;
      }
    }
    return dense[dense.length - 1] ?? null;
  }
  for (let i = 0; i < dense.length; i += 1) {
    const el = dense[i]!;
    if (!isAccessibleObject(el)) continue;
    if (isElementAfterSpot(spot, el)) {
      return el;
    }
  }
  return dense[0] ?? null;
}

/**
 * How many open `inertOutside` calls hold each element inert. Only elements
 * in this map had their `inert` set by us; anything else that is inert
 * belongs to other code and is never cleared here.
 */
const inertHolds = new Map<HTMLElement, number>();

interface InertSession {
  keptList: readonly HTMLElement[];
  mine: Set<HTMLElement>;
  observer: MutationObserver | null;
}

function releaseInertHold(el: HTMLElement): void {
  const holds = inertHolds.get(el);
  if (holds === undefined) return;
  if (holds > 1) {
    inertHolds.set(el, holds - 1);
  } else {
    inertHolds.delete(el);
    try {
      el.inert = false;
    } catch {
      // Ignore throwing inert setters on detached or proxy nodes.
    }
  }
}

function holdInertOutside(session: InertSession): void {
  const observer = session.observer;
  if (observer === null) return;
  try {
    observer.disconnect();
  } catch {
    // Ignore disconnect errors.
  }
  const { keptList, mine } = session;
  for (let i = 0; i < keptList.length; i += 1) {
    const visited = new Set<HTMLElement>();
    let node: HTMLElement | null = keptList[i]!;
    while (node !== null && !visited.has(node)) {
      visited.add(node);
      let parent: HTMLElement | null = null;
      try {
        if (node === document.body) break;
        parent = node.parentElement;
      } catch {
        break;
      }
      if (!isAccessibleObject(parent)) break;
      try {
        observer.observe(parent, CHILD_LIST_OBSERVE_OPTS);
      } catch {
        // Ignore observe failures on non-Node mocks.
      }
      let siblings: unknown[];
      try {
        siblings = safeCollectionToArray<unknown>(parent.children);
      } catch {
        siblings = [];
      }
      for (let j = 0; j < siblings.length; j += 1) {
        const sibling = siblings[j];
        if (!isHtmlElement(sibling) || mine.has(sibling)) continue;
        if (anyKeptInsideSibling(keptList, sibling)) continue;
        const holds = inertHolds.get(sibling);
        if (holds === undefined) {
          let alreadyInert = false;
          try {
            alreadyInert = Boolean(sibling.inert);
          } catch {
            continue;
          }
          if (alreadyInert) continue;
          // Written only once: a second write would read, to the observer
          // of the call that holds it already, as a change by other code.
          try {
            sibling.inert = true;
          } catch {
            continue;
          }
        }
        inertHolds.set(sibling, (holds ?? 0) + 1);
        mine.add(sibling);
      }
      node = parent;
    }
  }
  for (const el of mine) {
    if (inertHolds.has(el)) {
      try {
        observer.observe(el, INERT_ATTR_OBSERVE_OPTS);
      } catch {
        // Ignore observe failures on detached or proxy nodes.
      }
    }
  }
  try {
    observer.takeRecords();
  } catch {
    // Ignore takeRecords failures.
  }
}

function onInertMutations(
  session: InertSession,
  records: MutationRecord[]
): void {
  const { mine } = session;
  const recordList = safeCollectionToArray<MutationRecord>(records);
  for (let i = 0; i < recordList.length; i += 1) {
    const record = recordList[i];
    if (!isAccessibleObject(record)) continue;
    let recordType: unknown;
    try {
      recordType = record.type;
    } catch {
      continue;
    }
    if (recordType === 'childList') {
      let removed: unknown[];
      try {
        removed = safeCollectionToArray<unknown>(record.removedNodes);
      } catch {
        removed = [];
      }
      // A removed element is no longer held, so it is not kept or watched.
      for (let j = 0; j < removed.length; j += 1) {
        const node = removed[j];
        if (!isHtmlElement(node) || !mine.has(node)) continue;
        releaseInertHold(node);
        mine.delete(node);
      }
      continue;
    }
    // Our own writes are dropped below, so this change is someone else's.
    try {
      if (isHtmlElement(record.target)) {
        inertHolds.delete(record.target);
      }
    } catch {
      // Ignore throwing target getters.
    }
  }
  holdInertOutside(session);
}

function undoInertOutside(session: InertSession): void {
  const observer = session.observer;
  if (observer !== null) {
    try {
      observer.disconnect();
    } catch {
      // Ignore disconnect errors.
    }
  }
  for (const el of session.mine) {
    releaseInertHold(el);
  }
}

/**
 * Makes everything in the page `inert` except `keep` and their ancestors, so
 * the rest of the page leaves the focus order and the accessibility tree.
 * Elements added to the page while it holds (a toast, a portal, new content
 * after a soft navigation) become inert too. Elements that other code made
 * inert are left alone, and so is an element whose `inert` other code
 * changes while this holds. Returns the undo, which clears only the `inert`
 * set here, once no other open call still holds the element.
 */
export function inertOutside(keep: readonly HTMLElement[]): () => void {
  if (
    typeof MutationObserver !== 'function' ||
    typeof HTMLElement !== 'function' ||
    typeof document === 'undefined'
  ) {
    return noop;
  }
  const rawKeep = denseArrayItems<unknown>(keep);
  const keptList: HTMLElement[] = [];
  for (let i = 0; i < rawKeep.length; i += 1) {
    const item = rawKeep[i];
    if (isAccessibleObject(item)) {
      appendItem(keptList, item as HTMLElement);
    }
  }
  if (keptList.length === 0) return noop;

  // Every element this call has held, including ones it gave up because
  // other code took over their `inert`: it does not take those again.
  const session = Object.create(null) as InertSession;
  setOwnProperty(session, 'keptList', keptList);
  setOwnProperty(session, 'mine', new Set<HTMLElement>());
  setOwnProperty(session, 'observer', null);

  let observer: MutationObserver;
  try {
    observer = new MutationObserver(onInertMutations.bind(null, session));
  } catch {
    return noop;
  }
  setOwnProperty(session, 'observer', observer);
  holdInertOutside(session);
  return undoInertOutside.bind(null, session);
}
