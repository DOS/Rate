'use client';

import { Button } from '@/components/ui/button';
import { selectVariant, useSelectedVariant } from './selected-variant';

export interface ItemVariantOption {
  key: string;
  label: string;
  /** The size's "from" price, already formatted, or its no-price note. */
  priceLabel: string;
}

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const CONTROL_CHAR_RE = /\p{Cc}/gu;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const MAX_VARIANT_OPTIONS = 100;

export function sanitizeItemVariantText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(LONE_SURROGATE_RE, '').replace(CONTROL_CHAR_RE, '');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  try {
    if (Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function safeOwn(obj: Record<string, unknown>, key: string): unknown {
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

export function sanitizeItemVariantOptions(
  options: unknown
): ItemVariantOption[] {
  let isArr = false;
  try {
    isArr = Array.isArray(options);
  } catch {
    return [];
  }
  if (!isArr) return [];

  let keys: string[];
  try {
    keys = Object.keys(options as readonly unknown[]);
  } catch {
    return [];
  }

  const out: ItemVariantOption[] = [];
  const seen = new Set<string>();
  let scanned = 0;

  for (const idx of keys) {
    if (!ARRAY_INDEX_RE.test(idx)) continue;
    if (scanned >= MAX_VARIANT_OPTIONS) break;
    scanned += 1;

    let raw: unknown;
    try {
      raw = (options as Record<string, unknown>)[idx];
    } catch {
      continue;
    }
    if (!isPlainObject(raw)) continue;

    const key = sanitizeItemVariantText(safeOwn(raw, 'key')).trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);

    out.push({
      key,
      label: sanitizeItemVariantText(safeOwn(raw, 'label')),
      priceLabel: sanitizeItemVariantText(safeOwn(raw, 'priceLabel')),
    });
  }

  return out;
}

/** Size chips of an Item page; each shows its own "from" price (#1154). */
export default function ItemVariantPicker({
  options,
  defaultKey,
  label,
}: {
  options: readonly ItemVariantOption[];
  defaultKey: string;
  label: string;
}) {
  const safeOptions = sanitizeItemVariantOptions(options);
  const safeDefaultKey = sanitizeItemVariantText(defaultKey).trim();
  const safeLabel = sanitizeItemVariantText(label);
  const selected = useSelectedVariant(
    safeOptions.map((o) => o.key),
    safeDefaultKey
  );
  const current = safeOptions.find((o) => o.key === selected);
  const isMultiOption = safeOptions.length > 1;
  return (
    <>
      <div
        className={
          isMultiOption
            ? 'mb-[0px] grid grid-cols-2 gap-[6px] sm:flex sm:flex-wrap'
            : 'mb-[0px] flex flex-wrap gap-[6px]'
        }
        role="group"
        aria-label={safeLabel}
        data-testid="pdv-variant-picker"
      >
        {safeOptions.map((option) => {
          const active = option.key === selected;
          return (
            <Button
              key={option.key}
              type="button"
              variant={active ? 'secondary' : 'outline'}
              size="sm"
              wrap
              className={
                isMultiOption
                  ? 'w-full min-w-0 flex-col items-start gap-[2px] px-[12px] py-[4px] text-left sm:w-auto'
                  : 'min-w-0 flex-col items-start gap-[2px] px-[12px] py-[4px] text-left'
              }
              aria-pressed={active}
              data-variant={option.key}
              onClick={() => selectVariant(option.key)}
            >
              <span className="max-w-full font-semibold">{option.label}</span>
              <span className="rate-tabular max-w-full overflow-hidden text-ellipsis whitespace-nowrap text-[13px] font-normal">
                {option.priceLabel}
              </span>
            </Button>
          );
        })}
      </div>
      {/* The price history and offers below switch with the size. */}
      <span className="sr-only" aria-live="polite">
        {current ? `${current.label}: ${current.priceLabel}` : ''}
      </span>
    </>
  );
}
