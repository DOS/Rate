/**
 * Linear-time O(n) single-character trimming helpers using index slicing.
 *
 * Replaces unanchored leading/trailing regexes such as `/^_+|_+$/g` or `/\/+$/`
 * that can degrade to quadratic O(n^2) backtracking on long adversarial inputs.
 */

/**
 * Trims all leading and trailing occurrences of a single UTF-16 code unit
 * `char` from `value` in O(n) time.
 *
 * Returns `value` unchanged when `value` is empty, `char.length !== 1`, or
 * neither end contains `char`.
 */
export function trimOuterChars(value: string, char: string): string {
  if (!value || char.length !== 1) return value;
  const code = char.charCodeAt(0);
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === code) start++;
  while (end > start && value.charCodeAt(end - 1) === code) end--;
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

/**
 * Trims all trailing occurrences of a single UTF-16 code unit `char` from
 * `value` in O(n) time.
 *
 * Returns `value` unchanged when `value` is empty, `char.length !== 1`, or
 * `value` does not end with `char`.
 */
export function trimTrailingChars(value: string, char: string): string {
  if (!value || char.length !== 1) return value;
  const code = char.charCodeAt(0);
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === code) end--;
  return end === value.length ? value : value.slice(0, end);
}
