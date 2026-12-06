/**
 * Linear-time O(n) single-character trimming helpers using index slicing.
 *
 * Replaces unanchored leading/trailing regexes such as `/^_+|_+$/g` or `/\/+$/`
 * that can degrade to quadratic O(n^2) backtracking on long adversarial inputs.
 */

const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function sanitizeLoneSurrogates(value: string): string {
  if (!HAS_LONE_SURROGATE_RE.test(value)) return value;
  return value.replace(LONE_SURROGATE_GLOBAL_RE, '');
}

function isSurrogateCodeUnit(code: number): boolean {
  return code >= 0xd800 && code <= 0xdfff;
}

/**
 * Trims all leading and trailing occurrences of a single UTF-16 code unit
 * `char` from `value` in O(n) time.
 *
 * Returns `value` unchanged when `value` is empty, `char.length !== 1`, or
 * neither end contains `char`. Lone UTF-16 surrogates are sanitized and
 * surrogate code units are never trimmed to avoid splitting valid pairs.
 */
export function trimOuterChars(value: string, char: string): string {
  if (typeof value !== 'string') return '';
  const safe = sanitizeLoneSurrogates(value);
  if (safe.length === 0 || typeof char !== 'string' || char.length !== 1) {
    return safe;
  }
  const code = char.charCodeAt(0);
  if (isSurrogateCodeUnit(code)) return safe;
  let start = 0;
  let end = safe.length;
  while (start < end && safe.charCodeAt(start) === code) start++;
  while (end > start && safe.charCodeAt(end - 1) === code) end--;
  return start === 0 && end === safe.length ? safe : safe.slice(start, end);
}

/**
 * Trims all trailing occurrences of a single UTF-16 code unit `char` from
 * `value` in O(n) time.
 *
 * Returns `value` unchanged when `value` is empty, `char.length !== 1`, or
 * `value` does not end with `char`. Lone UTF-16 surrogates are sanitized and
 * surrogate code units are never trimmed to avoid splitting valid pairs.
 */
export function trimTrailingChars(value: string, char: string): string {
  if (typeof value !== 'string') return '';
  const safe = sanitizeLoneSurrogates(value);
  if (safe.length === 0 || typeof char !== 'string' || char.length !== 1) {
    return safe;
  }
  const code = char.charCodeAt(0);
  if (isSurrogateCodeUnit(code)) return safe;
  let end = safe.length;
  while (end > 0 && safe.charCodeAt(end - 1) === code) end--;
  return end === safe.length ? safe : safe.slice(0, end);
}
