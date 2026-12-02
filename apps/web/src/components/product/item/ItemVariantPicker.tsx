'use client';

import { Button } from '@/components/ui/button';
import { selectVariant, useSelectedVariant } from './selected-variant';

export interface ItemVariantOption {
  key: string;
  label: string;
  /** The size's "from" price, already formatted, or its no-price note. */
  priceLabel: string;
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
  const selected = useSelectedVariant(
    options.map((o) => o.key),
    defaultKey
  );
  const current = options.find((o) => o.key === selected);
  return (
    <>
      <div
        className="mb-[0px] flex flex-wrap gap-[6px]"
        role="group"
        aria-label={label}
        data-testid="pdv-variant-picker"
      >
        {options.map((option) => {
          const active = option.key === selected;
          return (
            <Button
              key={option.key}
              type="button"
              variant={active ? 'secondary' : 'outline'}
              size="sm"
              wrap
              className="flex-col items-start gap-[2px] px-[12px] py-[4px] text-left"
              aria-pressed={active}
              data-variant={option.key}
              onClick={() => selectVariant(option.key)}
            >
              <span className="font-semibold">{option.label}</span>
              <span className="rate-tabular text-[13px] font-normal">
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
