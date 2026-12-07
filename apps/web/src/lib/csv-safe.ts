const MAX_CSV_CELL_LENGTH = 10_000;
const MAX_CSV_COLUMNS = 200;
const MAX_CSV_ROWS = 10_000;

const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const CRLF_RE = /\r\n/g;
const CR_RE = /\r/g;
const STRIP_CONTROL_RE = /[^\P{Cc}\n\t]+/gu;
const PLAIN_NUMERIC_LITERAL_RE = /^[+-]?\d+(?:\.\d+)?%?$/;
const TAB_OR_CR_START_RE = /^[\t\r]/;
const FORMULA_START_RE = /^[=+\-@\t\r|]/;
const FORMULA_TRIMMED_START_RE = /^[=+\-@|]/;
const NEEDS_QUOTING_RE = /[",\n;]/;
const DOUBLE_QUOTE_RE = /"/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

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

function appendItem<T>(list: T[], item: T): void {
  setOwnProperty(list, list.length, item);
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isSafeInteger(len) && len >= 0
      ? len
      : 0;
  } catch {
    return 0;
  }
}

function readOwnArrayItemsBounded(raw: unknown, maxItems: number): unknown[] {
  const out: unknown[] = [];
  if (!safeIsArray(raw) || maxItems <= 0) return out;
  const length = safeArrayLength(raw);
  if (length === 0) return out;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return out;
  }
  for (let i = 0; i < keys.length && out.length < maxItems; i += 1) {
    const key = keys[i]!;
    if (!isArrayIndexKey(key, length)) continue;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      appendItem(out, raw[Number(key)]);
    } catch {
      // Ignore throwing getters on individual array slots.
    }
  }
  return out;
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_RE, '');
}

function safeDateToIsoString(value: unknown): string | null {
  if (value === null || typeof value !== 'object') return null;
  try {
    if (!(value instanceof Date)) return null;
    const ms = Date.prototype.getTime.call(value);
    return Number.isFinite(ms) ? Date.prototype.toISOString.call(value) : '';
  } catch {
    return null;
  }
}

/**
 * Shared CSV cell escaper that neutralizes spreadsheet formula injection (CSV/Excel DDE)
 * while preserving numeric values (including negative numbers).
 */
export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(normalizeZero(value)) : '';
  }

  let rawStr: string;
  if (typeof value === 'string') {
    rawStr = value;
  } else if (typeof value === 'boolean' || typeof value === 'bigint') {
    rawStr = String(value);
  } else {
    const iso = safeDateToIsoString(value);
    if (iso === null) return '';
    rawStr = iso;
  }

  const boundedRaw =
    rawStr.length > MAX_CSV_CELL_LENGTH * 4
      ? rawStr.slice(0, MAX_CSV_CELL_LENGTH * 4)
      : rawStr;
  let str = sanitizeLoneSurrogates(boundedRaw)
    .replace(CRLF_RE, '\n')
    .replace(CR_RE, '\n')
    .replace(STRIP_CONTROL_RE, '');
  if (str.length > MAX_CSV_CELL_LENGTH) {
    str = sanitizeLoneSurrogates(str.slice(0, MAX_CSV_CELL_LENGTH));
  }

  // Neutralize formula-injection payloads starting with =, +, -, @, |, \t, \r
  // (including payloads with leading whitespace/newlines before =, +, -, @, |)
  // unless the string is a plain numeric literal like "-15.4" or "+12"
  const trimmed = str.trim();
  const isPlainNumericLiteral =
    !TAB_OR_CR_START_RE.test(str) && PLAIN_NUMERIC_LITERAL_RE.test(trimmed);
  if (
    !isPlainNumericLiteral &&
    (FORMULA_START_RE.test(str) || FORMULA_TRIMMED_START_RE.test(trimmed))
  ) {
    str = `'${str}`;
  }

  if (NEEDS_QUOTING_RE.test(str)) {
    return `"${str.replace(DOUBLE_QUOTE_RE, '""')}"`;
  }
  return str;
}

/**
 * Builds a UTF-8 BOM CSV string from headers and rows with formula-injection protection.
 */
export function buildSafeCsvContent(
  headers: readonly unknown[],
  rows: readonly (readonly unknown[])[],
  lineEnding: '\n' | '\r\n' = '\r\n'
): string {
  const safeLineEnding = lineEnding === '\n' ? '\n' : '\r\n';
  const safeHeaders = readOwnArrayItemsBounded(headers, MAX_CSV_COLUMNS);
  const safeRows = readOwnArrayItemsBounded(rows, MAX_CSV_ROWS);

  const escapedHeaders: string[] = [];
  for (let i = 0; i < safeHeaders.length; i += 1) {
    appendItem(escapedHeaders, escapeCsvCell(safeHeaders[i]));
  }
  const headerLine = escapedHeaders.join(',');

  const lines: string[] = [];
  appendItem(lines, headerLine);

  for (let r = 0; r < safeRows.length; r += 1) {
    const cells = readOwnArrayItemsBounded(safeRows[r], MAX_CSV_COLUMNS);
    const escapedCells: string[] = [];
    for (let c = 0; c < cells.length; c += 1) {
      appendItem(escapedCells, escapeCsvCell(cells[c]));
    }
    appendItem(lines, escapedCells.join(','));
  }

  return `\uFEFF${lines.join(safeLineEnding)}`;
}
