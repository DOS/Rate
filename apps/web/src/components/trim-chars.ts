/**
 * Linear-time single-character trimming helpers for UI components.
 * Replaces outer/trailing regex quantifiers (`/^-+|-+$/g`, `/-+$/`,
 * `/^\/+|\/+$/g`) that exhibit polynomial O(n^2) backtracking on adversarial
 * inputs.
 */

/**
 * Trims all leading and trailing occurrences of a single character from `value`
 * in O(n) linear time using index slicing.
 */
export function trimOuterChars(value: string, char: string): string {
  if (!value || char.length !== 1) return value;
  const code = char.charCodeAt(0);
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === code) {
    start += 1;
  }
  while (end > start && value.charCodeAt(end - 1) === code) {
    end -= 1;
  }
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

/**
 * Trims all trailing occurrences of a single character from `value` in O(n)
 * linear time using index slicing.
 */
export function trimTrailingChars(value: string, char: string): string {
  if (!value || char.length !== 1) return value;
  const code = char.charCodeAt(0);
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === code) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}
