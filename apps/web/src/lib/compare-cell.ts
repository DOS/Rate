/**
 * Compare matrix cells mix catalogue text ("Paměťová karta: ", "Barvy: ",
 * " | ") with spec values from the source data. A row marks each spec value
 * with specPart, so the cell can mark that part's language and leave the
 * page's own text alone (DOS/Rate#1392). Everything else reads the plain
 * text through plainCompareCell.
 */

// Private-use characters: never in catalogue text or spec data.
const OPEN = '\uE000';
const CLOSE = '\uE001';
const MARKERS_GLOBAL_RE = /[\uE000\uE001]/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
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

function createSegment(text: string, spec: boolean): CompareCellSegment {
  const seg = {} as CompareCellSegment;
  setOwnProperty(seg, 'text', text);
  setOwnProperty(seg, 'spec', spec);
  return seg;
}

/** A spec value marked as such; empty values and "-" stay as they are. */
export function specPart(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  const clean = sanitizeLoneSurrogates(value);
  if (clean === '' || clean === '-' || clean.includes(OPEN)) return clean;
  return `${OPEN}${clean}${CLOSE}`;
}

/** The cell as text, without the marks. */
export function plainCompareCell(cell: string): string {
  if (typeof cell !== 'string') return '';
  return sanitizeLoneSurrogates(cell).replace(MARKERS_GLOBAL_RE, '');
}

export interface CompareCellSegment {
  text: string;
  /** A spec value from the source data, not catalogue text. */
  spec: boolean;
}

/** The cell split into catalogue text and marked spec values, in order. */
export function compareCellSegments(cell: string): CompareCellSegment[] {
  if (typeof cell !== 'string') return [];
  const clean = sanitizeLoneSurrogates(cell);
  const segments: CompareCellSegment[] = [];
  let pos = 0;
  while (pos < clean.length) {
    const open = clean.indexOf(OPEN, pos);
    if (open < 0) {
      const tail = clean.slice(pos);
      if (tail.length > 0) appendItem(segments, createSegment(tail, false));
      break;
    }
    if (open > pos) {
      appendItem(segments, createSegment(clean.slice(pos, open), false));
    }
    const close = clean.indexOf(CLOSE, open + 1);
    if (close < 0) {
      const tail = clean.slice(open + 1);
      if (tail.length > 0) appendItem(segments, createSegment(tail, true));
      break;
    }
    const inner = clean.slice(open + 1, close);
    if (inner.length > 0) {
      appendItem(segments, createSegment(inner, true));
    }
    pos = close + 1;
  }
  return segments;
}
