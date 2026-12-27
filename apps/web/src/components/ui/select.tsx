import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';

import { cn } from '@/lib/utils';
import styles from './select.module.css';

export type SelectSize = 'sm' | 'default';

const SELECT_SIZE_ALLOWLIST: Record<SelectSize, true> = {
  sm: true,
  default: true,
};

const CONTROLLED_SELECT_PROP_KEYS = new Set<string>(['data-slot', 'data-size']);

function normalizeNonEmptyAttr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function resolveSelectSize(size: unknown): SelectSize {
  if (typeof size === 'string' && Object.hasOwn(SELECT_SIZE_ALLOWLIST, size)) {
    return size as SelectSize;
  }
  return 'default';
}

export function omitControlledSelectProps(
  props: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  if (props === null || props === undefined || typeof props !== 'object') {
    return {};
  }

  let keys: string[];
  try {
    if (Array.isArray(props)) {
      return {};
    }
    keys = Object.keys(props);
  } catch {
    return {};
  }

  const next: Record<string, unknown> = {};
  for (const key of keys) {
    if (CONTROLLED_SELECT_PROP_KEYS.has(key)) {
      continue;
    }
    try {
      const value = props[key];
      if (key === '__proto__') {
        Object.defineProperty(next, key, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        next[key] = value;
      }
    } catch {
      // Skip hostile throwing property getters.
    }
  }
  return next;
}

const baseSelectVariants = cva(
  'w-full min-w-0 truncate whitespace-nowrap rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-input-border)] bg-surface text-fg-primary transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring aria-invalid:border-[var(--rate-status-bad-fg)] disabled:cursor-not-allowed disabled:opacity-50',
  {
    variants: {
      size: {
        sm: 'h-9 px-[10px] text-[13px]',
        default: 'h-10 px-[12px] text-[14px]',
      },
    },
    defaultVariants: {
      size: 'default',
    },
  }
);

type BaseSelectVariantOptions = Parameters<typeof baseSelectVariants>[0];

function selectVariants(options?: BaseSelectVariantOptions): string {
  if (
    options === null ||
    options === undefined ||
    typeof options !== 'object'
  ) {
    return baseSelectVariants({ size: 'default' });
  }

  let rawSize: unknown;
  let classProp: unknown;
  let classNameProp: unknown;
  try {
    rawSize = options.size;
  } catch {
    rawSize = undefined;
  }
  try {
    classProp = options.class;
  } catch {
    classProp = undefined;
  }
  try {
    classNameProp = options.className;
  } catch {
    classNameProp = undefined;
  }

  const normalized: Record<string, unknown> = {
    size: resolveSelectSize(rawSize),
  };
  if (classProp !== undefined) {
    normalized.class = classProp;
  }
  if (classNameProp !== undefined) {
    normalized.className = classNameProp;
  }

  return baseSelectVariants(normalized as BaseSelectVariantOptions);
}

export type SelectProps = Omit<React.ComponentProps<'select'>, 'size'> &
  VariantProps<typeof selectVariants> & {
    size?: SelectSize;
  };

function Select(rawProps: SelectProps) {
  const sanitized = omitControlledSelectProps(
    rawProps as Record<string, unknown>
  );
  const {
    className,
    size,
    'aria-label': ariaLabel,
    'aria-labelledby': ariaLabelledBy,
    'aria-describedby': ariaDescribedBy,
    ...safeProps
  } = sanitized as SelectProps;

  const resolvedSize = resolveSelectSize(size);
  const resolvedAriaLabel = normalizeNonEmptyAttr(ariaLabel);
  const resolvedAriaLabelledBy = normalizeNonEmptyAttr(ariaLabelledBy);
  const resolvedAriaDescribedBy = normalizeNonEmptyAttr(ariaDescribedBy);

  return (
    <select
      {...safeProps}
      data-slot="select"
      data-size={resolvedSize}
      aria-label={resolvedAriaLabel}
      aria-labelledby={resolvedAriaLabelledBy}
      aria-describedby={resolvedAriaDescribedBy}
      className={cn(
        selectVariants({ size: resolvedSize }),
        styles.select,
        className
      )}
    />
  );
}

export { Select, selectVariants };
