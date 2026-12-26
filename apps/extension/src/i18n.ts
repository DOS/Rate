/**
 * UI strings through chrome.i18n, with the Vietnamese catalogue as the
 * fallback where chrome.i18n is missing, e.g. in tests (DOS/Rate#1304).
 * Server text (verdict labels, explanations, product names) is never
 * translated here.
 */
import viMessages from './_locales/vi/messages.json';
import enMessages from './_locales/en/messages.json';
import { stripLoneSurrogates } from './surrogate-safe.js';

export type MessageKey = keyof typeof viMessages;
export type ExtensionUiLocale = 'vi' | 'en';
export const UI_LOCALE_STORAGE_KEY = 'uiLocale';

let activeUiLocale: ExtensionUiLocale | null = null;
let activeUiLocaleChromeRef: unknown = null;
let uiLocaleRevision = 0;

function currentChromeRuntimeRef(): unknown {
  try {
    return typeof chrome !== 'undefined' ? chrome : null;
  } catch {
    return null;
  }
}

export function parseUiLocale(raw: unknown): ExtensionUiLocale | null {
  if (raw === 'vi' || raw === 'en') return raw;
  return null;
}

export function setUiLocale(locale: ExtensionUiLocale | null): void {
  uiLocaleRevision += 1;
  activeUiLocale = locale === 'vi' || locale === 'en' ? locale : null;
  activeUiLocaleChromeRef =
    activeUiLocale !== null ? currentChromeRuntimeRef() : null;
}

export function getUiLocale(): ExtensionUiLocale | null {
  if (activeUiLocale === null) return null;
  return activeUiLocaleChromeRef === currentChromeRuntimeRef()
    ? activeUiLocale
    : null;
}

export async function hydrateUiLocale(
  defaultLocale: ExtensionUiLocale = 'vi'
): Promise<ExtensionUiLocale> {
  const safeDefault: ExtensionUiLocale =
    defaultLocale === 'en' ? 'en' : 'vi';
  const revisionAtStart = uiLocaleRevision;
  const chromeAtStart = currentChromeRuntimeRef();
  let resolved: ExtensionUiLocale = safeDefault;
  try {
    if (typeof chrome !== 'undefined') {
      const storage = resolveObjectProp(chrome, 'storage');
      const local = resolveObjectProp(storage, 'local');
      const getFn = resolveObjectMethod<(keys: string[]) => unknown>(
        local,
        'get'
      );
      if (getFn) {
        const stored = await Promise.resolve(getFn([UI_LOCALE_STORAGE_KEY]));
        const parsed = parseUiLocale(ownProp(stored, UI_LOCALE_STORAGE_KEY));
        if (parsed) {
          resolved = parsed;
        }
      }
    }
  } catch {
    resolved = safeDefault;
  }
  if (
    uiLocaleRevision !== revisionAtStart ||
    currentChromeRuntimeRef() !== chromeAtStart
  ) {
    return getUiLocale() ?? resolved;
  }
  activeUiLocale = resolved;
  activeUiLocaleChromeRef = chromeAtStart;
  return resolved;
}

export async function saveUiLocale(locale: ExtensionUiLocale): Promise<void> {
  const safeLocale: ExtensionUiLocale = locale === 'en' ? 'en' : 'vi';
  uiLocaleRevision += 1;
  activeUiLocale = safeLocale;
  activeUiLocaleChromeRef = currentChromeRuntimeRef();
  try {
    if (typeof chrome !== 'undefined') {
      const storage = resolveObjectProp(chrome, 'storage');
      const local = resolveObjectProp(storage, 'local');
      const setFn = resolveObjectMethod<
        (items: Record<string, unknown>) => unknown
      >(local, 'set');
      if (setFn) {
        await Promise.resolve(setFn({ [UI_LOCALE_STORAGE_KEY]: safeLocale }));
      }
    }
  } catch {
    // Keep in-memory override active even if storage write fails.
  }
}

export interface CatalogueEntry {
  message: string;
  placeholders?: Record<string, { content: string }>;
}

const UNSAFE_OBJECT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'toLocaleString',
  'isPrototypeOf',
  'propertyIsEnumerable',
]);

const MAX_I18N_SUBSTITUTIONS = 128;

function sanitizeI18nText(raw: string): string {
  return stripLoneSurrogates(raw).replace(/\p{Cc}+/gu, '');
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isUnsafeObjectKey(key: string): boolean {
  return UNSAFE_OBJECT_KEYS.has(key);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function ownProp(obj: unknown, key: string): unknown {
  if (
    typeof obj !== 'object' ||
    obj === null ||
    safeIsArray(obj) ||
    isUnsafeObjectKey(key)
  ) {
    return undefined;
  }
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      return undefined;
    }
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function resolveObjectProp(obj: unknown, propName: string): unknown {
  if (
    typeof obj !== 'object' ||
    obj === null ||
    safeIsArray(obj) ||
    isUnsafeObjectKey(propName)
  ) {
    return undefined;
  }
  try {
    let current: object | null = obj as object;
    let depth = 0;
    while (current && current !== Object.prototype && depth < 16) {
      const desc = Object.getOwnPropertyDescriptor(current, propName);
      if (desc) {
        if ('value' in desc) return desc.value;
        if (typeof desc.get === 'function') return desc.get.call(obj);
        return undefined;
      }
      current = Object.getPrototypeOf(current) as object | null;
      depth += 1;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function resolveObjectMethod<T extends (...args: never[]) => unknown>(
  obj: unknown,
  methodName: string
): T | null {
  const fn = resolveObjectProp(obj, methodName);
  if (typeof fn !== 'function') return null;
  try {
    return Function.prototype.bind.call(fn, obj) as T;
  } catch {
    return null;
  }
}

function safeStringifySubstitution(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') return sanitizeI18nText(val);
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return '';
    return Object.is(val, -0) || val === 0 ? '0' : String(val);
  }
  if (typeof val === 'boolean' || typeof val === 'bigint') {
    return String(val);
  }
  return '';
}

function safeArrayAt(arr: readonly unknown[], index: number): unknown {
  if (index < 0) return undefined;
  try {
    if (!Object.prototype.hasOwnProperty.call(arr, index)) {
      return undefined;
    }
    return arr[index];
  } catch {
    return undefined;
  }
}

function sanitizeSubstitutions(substitutions: unknown): string[] {
  if (!safeIsArray(substitutions)) return [];
  let rawLen = 0;
  try {
    rawLen = substitutions.length;
  } catch {
    return [];
  }
  if (!Number.isSafeInteger(rawLen) || rawLen <= 0) return [];
  const len = Math.min(rawLen, MAX_I18N_SUBSTITUTIONS);
  const out: string[] = [];
  for (let i = 0; i < len; i += 1) {
    out.push(safeStringifySubstitution(safeArrayAt(substitutions, i)));
  }
  return out;
}

export function escapeHtml(raw: string): string {
  if (typeof raw !== 'string') return '';
  return sanitizeI18nText(raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Fills a catalogue entry the way chrome.i18n.getMessage does. */
export function formatCatalogueEntry(
  entry: CatalogueEntry,
  substitutions: readonly string[] = []
): string {
  if (!isPlainRecord(entry)) return '';
  const rawMessage = ownProp(entry, 'message');
  if (typeof rawMessage !== 'string') return '';
  const message = sanitizeI18nText(rawMessage);

  const safeSubs = sanitizeSubstitutions(substitutions);
  const rawPlaceholders = ownProp(entry, 'placeholders');
  const placeholders = isPlainRecord(rawPlaceholders) ? rawPlaceholders : null;

  const fill = (text: string) =>
    sanitizeI18nText(text).replace(/\$(\d)/g, (_, digit: string) => {
      const idx = Number(digit) - 1;
      return idx >= 0 && Object.prototype.hasOwnProperty.call(safeSubs, idx)
        ? safeSubs[idx]!
        : '';
    });

  return message.replace(
    /\$([A-Za-z0-9_@]+)\$|\$\$/g,
    (whole, name: string | undefined) => {
      if (!name) return '$';
      if (!placeholders) return whole;
      const placeholder = ownProp(placeholders, name.toLowerCase());
      if (!isPlainRecord(placeholder)) return whole;
      const content = ownProp(placeholder, 'content');
      return typeof content === 'string' ? fill(content) : whole;
    }
  );
}

/**
 * The message for `key` in the active UI locale override (`vi`/`en`), else
 * the browser's language via `chrome.i18n`, else bundled Vietnamese.
 */
export function t(
  key: MessageKey,
  substitutions: ReadonlyArray<string | number> = []
): string {
  if (
    typeof key !== 'string' ||
    key.length === 0 ||
    isUnsafeObjectKey(key) ||
    sanitizeI18nText(key) !== key
  ) {
    return '';
  }
  const subs = sanitizeSubstitutions(substitutions);
  const effectiveLocale = getUiLocale();
  if (effectiveLocale === 'vi' || effectiveLocale === 'en') {
    const catalogue = (
      effectiveLocale === 'en' ? enMessages : viMessages
    ) as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(catalogue, key)) {
      const entry = catalogue[key];
      const formatted = formatCatalogueEntry(entry as CatalogueEntry, subs);
      if (formatted.length > 0) return formatted;
    }
    if (Object.prototype.hasOwnProperty.call(viMessages, key)) {
      const fallbackEntry = (viMessages as Record<string, unknown>)[key];
      return formatCatalogueEntry(fallbackEntry as CatalogueEntry, subs);
    }
    return '';
  }
  try {
    if (typeof chrome !== 'undefined') {
      const i18nObj = resolveObjectProp(chrome, 'i18n');
      const getMessage = resolveObjectMethod<
        (messageName: string, substitutions?: string | string[]) => unknown
      >(i18nObj, 'getMessage');
      if (getMessage) {
        const translated = getMessage(key, subs.length > 0 ? subs : undefined);
        if (typeof translated === 'string' && translated.length > 0) {
          const cleaned = sanitizeI18nText(translated);
          if (cleaned.length > 0) return cleaned;
        }
      }
    }
  } catch {
    // Fall through to the bundled Vietnamese text.
  }
  if (!Object.prototype.hasOwnProperty.call(viMessages, key)) {
    return '';
  }
  const entry = (viMessages as Record<string, unknown>)[key];
  return formatCatalogueEntry(entry as CatalogueEntry, subs);
}

/**
 * Returns the localized `display_name` of a master product when present and non-blank,
 * falling back to `name` or an empty string.
 */
export function resolveExtensionMasterDisplayName(
  master:
    { name?: string | null; display_name?: string | null } | null | undefined
): string {
  if (!isPlainRecord(master)) return '';
  const rawDisplayName = ownProp(master, 'display_name');
  if (typeof rawDisplayName === 'string') {
    const trimmed = sanitizeI18nText(rawDisplayName).trim();
    if (trimmed.length > 0) return trimmed;
  }
  const rawName = ownProp(master, 'name');
  if (typeof rawName === 'string') {
    const trimmed = sanitizeI18nText(rawName).trim();
    if (trimmed.length > 0) return trimmed;
  }
  return '';
}

/**
 * The message as HTML: its own text is escaped, and each substitution is
 * HTML the caller built and escaped already.
 */
export function tHtml(key: MessageKey, htmlParts: readonly string[]): string {
  if (
    typeof key !== 'string' ||
    key.length === 0 ||
    isUnsafeObjectKey(key) ||
    sanitizeI18nText(key) !== key
  ) {
    return '';
  }
  const safeParts = sanitizeSubstitutions(htmlParts);
  // Private-use marks survive escaping and never occur in a message.
  const tokens = safeParts.map((_, i) => `\uE000${i}\uE001`);
  return escapeHtml(t(key, tokens)).replace(
    /\uE000(\d+)\uE001/g,
    (_, index: string) => {
      const idx = Number(index);
      return idx >= 0 && Object.prototype.hasOwnProperty.call(safeParts, idx)
        ? safeParts[idx]!
        : '';
    }
  );
}

// Marks that occur in Vietnamese and not in English, once the text
// is decomposed: grave, circumflex, tilde, breve, hook, horn, dot below.
// French, Spanish or Slovak names ("Lancôme", "São") carry them too.
const VIETNAMESE_MARKS =
  /\u0111|\u0110|\u0300|\u0302|\u0303|\u0306|\u0309|\u031b|\u0323/g;

// Common Vietnamese words with no such mark (acute only or
// none), so "Camera kép" or "Giá khá cao" is still recognised.
const VIETNAMESE_WORDS = new Set([
  'gi\u00e1',
  'kh\u00e1',
  'm\u00e1y',
  'k\u00e9p',
  'c\u00f3',
  'b\u00e1n',
  'n\u00f3ng',
  'ph\u00e1t',
  'nhanh',
  'nghe',
]);

function vietnameseEvidence(text: string): { marks: number; word: boolean } {
  const marks = (text.normalize('NFD').match(VIETNAMESE_MARKS) ?? []).length;
  const word = text
    .normalize('NFC')
    .toLowerCase()
    .split(/[^\p{L}]+/u)
    .some((w) => VIETNAMESE_WORDS.has(w));
  return { marks, word };
}

/**
 * Whether server text looks Vietnamese, as marketplace data does. It only
 * decides a lang attribute, where a miss or a stray match costs little; it
 * never decides what is shown.
 */
export function isVietnameseText(text: string): boolean {
  if (typeof text !== 'string' || text.length === 0) return false;
  const safe = sanitizeI18nText(text);
  if (safe.length === 0) return false;
  const { marks, word } = vietnameseEvidence(safe);
  return marks > 0 || word;
}

/**
 * ` lang="vi"` for Vietnamese server text shown in an English panel,
 * so screen readers read it as Vietnamese (DOS/Rate#1374); empty otherwise.
 */
export function contentLangAttr(text: string): string {
  return isForeignVietnamese(text) ? ' lang="vi"' : '';
}

/** Vietnamese server text in a panel shown in another language. */
export function isForeignVietnamese(text: string): boolean {
  if (typeof text !== 'string' || text.length === 0) return false;
  return t('langCode') !== 'vi' && isVietnameseText(text);
}

/** Server text as escaped HTML, in a `lang="vi"` span when it needs one. */
export function contentTextHtml(text: string): string {
  if (typeof text !== 'string') return '';
  const safe = sanitizeI18nText(text);
  const html = escapeHtml(safe);
  return isForeignVietnamese(safe) ? `<span lang="vi">${html}</span>` : html;
}

/** Fills `data-i18n*` attributes of a static page (DOS/Rate#1304). */
export function applyDocumentMessages(root: Document): void {
  if (!root || typeof root !== 'object') return;
  const docEl = resolveObjectProp(root, 'documentElement');
  if (docEl && typeof docEl === 'object') {
    try {
      (docEl as HTMLElement).lang = t('langCode');
    } catch {
      // Ignore read-only documentElement mocks.
    }
  }
  try {
    root.title = t('panelTitle');
  } catch {
    // Ignore read-only title mocks.
  }

  const queryAll = resolveObjectMethod<(selector: string) => unknown>(
    root,
    'querySelectorAll'
  );
  if (!queryAll) return;

  const setAttr = (el: unknown, attr: string, value: string): void => {
    const setAttribute = resolveObjectMethod<
      (name: string, val: string) => void
    >(el, 'setAttribute');
    if (setAttribute) {
      try {
        setAttribute(attr, value);
      } catch {
        // Ignore DOM write errors on malformed elements.
      }
    }
  };

  const bindings: Array<[string, (el: HTMLElement, text: string) => void]> = [
    [
      'data-i18n',
      (el, text) => {
        try {
          el.textContent = text;
        } catch {
          // Ignore read-only textContent mocks.
        }
      },
    ],
    ['data-i18n-placeholder', (el, text) => setAttr(el, 'placeholder', text)],
    ['data-i18n-aria-label', (el, text) => setAttr(el, 'aria-label', text)],
  ];

  for (const [attribute, apply] of bindings) {
    let nodes: unknown;
    try {
      nodes = queryAll(`[${attribute}]`);
    } catch {
      continue;
    }
    if (!nodes || typeof nodes !== 'object') continue;
    let list: unknown[];
    try {
      list = safeIsArray(nodes)
        ? [...nodes]
        : typeof (nodes as Iterable<unknown>)[Symbol.iterator] === 'function'
          ? Array.from(nodes as Iterable<unknown>)
          : [];
    } catch {
      continue;
    }
    for (const el of list) {
      if (!el || typeof el !== 'object') continue;
      const getAttribute = resolveObjectMethod<(name: string) => unknown>(
        el,
        'getAttribute'
      );
      if (!getAttribute) continue;
      let key: unknown;
      try {
        key = getAttribute(attribute);
      } catch {
        continue;
      }
      if (
        typeof key === 'string' &&
        !isUnsafeObjectKey(key) &&
        Object.prototype.hasOwnProperty.call(viMessages, key)
      ) {
        apply(el as HTMLElement, t(key as MessageKey));
      }
    }
  }
}
