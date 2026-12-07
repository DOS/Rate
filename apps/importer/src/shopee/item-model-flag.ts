/**
 * Rollout mode for the Item / variant / listing model (DOS/Rate#1151, #1984; design doc
 * `Docs/Proposals/2026-10-27-item-variant-listing-model.md`, sections 4.5 and 10).
 *
 * `RATE_ITEM_MODEL` selects how the importer resolves and writes a listing:
 * - `item` (default, and any unknown or unset value): item-first matching (`match_item`)
 *   and `item_id`/`variant_source` writes. Every listing still gets a variant: a listing
 *   with no stated size on a multi-size Item goes to that Item's `unknown` variant.
 * - `nullable_variant`: as `item`, and such a listing is written with
 *   `cluster_id = NULL`. Turn on only after DOS/Rate-Services#670 part 1 has
 *   merged, so every consumer treats a NULL variant as "no variant".
 */
const MAX_ITEM_MODEL_ENV_LENGTH = 256;

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return true;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function readDefaultItemModelEnv(): unknown {
  try {
    if (typeof process === 'undefined' || process === null) return undefined;
    const env = process.env;
    if (typeof env !== 'object' || env === null) return undefined;
    return Object.prototype.hasOwnProperty.call(env, ITEM_MODEL_ENV)
      ? env[ITEM_MODEL_ENV]
      : undefined;
  } catch {
    return undefined;
  }
}

export const ITEM_MODEL_ENV = 'RATE_ITEM_MODEL';

export const ITEM_MODEL_MODES = Object.freeze(['item', 'nullable_variant'] as const);
export type ItemModelMode = (typeof ITEM_MODEL_MODES)[number];

export function resolveItemModelMode(raw?: unknown): ItemModelMode {
  const candidate = raw === undefined ? readDefaultItemModelEnv() : raw;
  if (typeof candidate !== 'string') return 'item';
  if (candidate.length === 0 || candidate.length > MAX_ITEM_MODEL_ENV_LENGTH) return 'item';
  const trimmed = candidate.trim();
  if (trimmed.length === 0 || /\p{Cc}/u.test(trimmed) || hasLoneSurrogate(trimmed)) {
    return 'item';
  }
  const value = trimmed.toLowerCase().replace(/-/g, '_');
  return value === 'nullable_variant' ? 'nullable_variant' : 'item';
}
