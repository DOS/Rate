import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';

import { cn } from '@/lib/utils';

const MAX_REF_PROTO_DEPTH = 32;

const FORBIDDEN_BUTTON_PROP_KEYS = new Set<string>([
  '__proto__',
  'constructor',
  'prototype',
]);

const CONTROLLED_BUTTON_PROP_KEYS = new Set<string>(['data-slot']);
const CANONICAL_BUTTON_PROP_KEYS = new Set<string>(['type']);

const BUTTON_VARIANT_STYLES = {
  primary: 'bg-brand text-brand-fg hover:bg-brand-hover hover:text-brand-fg',
  secondary:
    'bg-fg-primary text-canvas border-fg-primary hover:bg-fg-primary/90 hover:text-canvas',
  'outline-primary':
    'bg-surface dark:bg-[transparent] text-ink-primary border-ink-primary dark:border-crimson/70 hover:bg-brand-bg hover:text-ink-primary',
  'outline-success':
    'bg-surface dark:bg-[transparent] text-ink-success border-ink-success hover:bg-status-good-bg hover:text-status-good-fg',
  outline:
    'bg-surface text-fg-primary border-border-strong hover:bg-elevated hover:text-fg-primary',
  ghost:
    'bg-[transparent] text-fg-secondary hover:bg-elevated hover:text-fg-primary',
  success:
    'bg-success-bg text-success-fg hover:bg-success-hover hover:text-success-fg',
  warning:
    'bg-status-warn-bg text-status-warn-fg border-status-warn-fg/40 hover:bg-status-warn-bg hover:text-status-warn-fg',
} as const;

const BUTTON_SIZE_STYLES = {
  sm: 'px-3.5 text-[13px] leading-tight',
  default: 'px-[16px] text-[14px] leading-tight',
  icon: 'h-9 w-9 shrink-0 p-[0px] text-[14px]',
} as const;

const BUTTON_WRAP_STYLES = {
  false: '',
  true: 'h-auto max-w-full whitespace-normal py-1.5 text-center',
} as const;

export type ButtonVariant = keyof typeof BUTTON_VARIANT_STYLES;
export type ButtonSize = keyof typeof BUTTON_SIZE_STYLES;
export type ButtonType = NonNullable<React.ComponentProps<'button'>['type']>;

const VALID_BUTTON_VARIANTS = new Set<string>(
  Object.keys(BUTTON_VARIANT_STYLES)
);
const VALID_BUTTON_SIZES = new Set<string>(Object.keys(BUTTON_SIZE_STYLES));

// DESIGN.md Principle #5: every button uses var(--rate-radius-btn) (8px),
// never 999px / rounded-full. Structural display/border/focus rules live in
// tailwind.css @layer components ([data-slot='button']) so utility overrides
// win cleanly while keeping SSR HTML and RSC payloads compact.
const rawButtonVariants = cva('rounded-[var(--rate-radius-btn)]', {
  variants: {
    variant: BUTTON_VARIANT_STYLES,
    size: BUTTON_SIZE_STYLES,
    wrap: BUTTON_WRAP_STYLES,
  },
  compoundVariants: [
    { size: 'sm', wrap: false, className: 'h-9' },
    { size: 'default', wrap: false, className: 'h-10' },
    { size: 'sm', wrap: true, className: 'min-h-9' },
    { size: 'default', wrap: true, className: 'min-h-10' },
  ],
  defaultVariants: {
    variant: 'primary',
    size: 'default',
    wrap: false,
  },
});

export function omitControlledButtonProps(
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
    const lower = key.toLowerCase();
    if (
      FORBIDDEN_BUTTON_PROP_KEYS.has(key) ||
      CONTROLLED_BUTTON_PROP_KEYS.has(key) ||
      CONTROLLED_BUTTON_PROP_KEYS.has(lower) ||
      (CANONICAL_BUTTON_PROP_KEYS.has(lower) && key !== lower)
    ) {
      continue;
    }
    try {
      next[key] = props[key];
    } catch {
      // Skip hostile throwing property getters.
    }
  }
  return next;
}

export function resolveButtonVariant(variant: unknown): ButtonVariant {
  if (typeof variant === 'string' && VALID_BUTTON_VARIANTS.has(variant)) {
    return variant as ButtonVariant;
  }
  return 'primary';
}

export function resolveButtonSize(size: unknown): ButtonSize {
  if (typeof size === 'string' && VALID_BUTTON_SIZES.has(size)) {
    return size as ButtonSize;
  }
  return 'default';
}

export function resolveButtonWrap(wrap: unknown): boolean {
  return wrap === true;
}

export function resolveButtonAsChild(asChild: unknown): boolean {
  return asChild === true;
}

export function resolveButtonType(type: unknown, asChild?: false): ButtonType;
export function resolveButtonType(
  type: unknown,
  asChild: boolean
): ButtonType | undefined;
export function resolveButtonType(
  type: unknown,
  asChild = false
): ButtonType | undefined {
  if (typeof type === 'string') {
    const normalized = type.trim();
    if (
      normalized === 'button' ||
      normalized === 'submit' ||
      normalized === 'reset'
    ) {
      return normalized;
    }
  }
  return asChild === true ? undefined : 'button';
}

export function sanitizeButtonRef<T = HTMLButtonElement>(
  ref: unknown
): React.Ref<T> | undefined {
  if (ref === null || ref === undefined) return undefined;
  if (typeof ref === 'function') return ref as React.Ref<T>;
  if (typeof ref !== 'object') return undefined;

  try {
    if (Array.isArray(ref)) return undefined;

    const ownDescriptor = Object.getOwnPropertyDescriptor(ref, 'current');
    if (ownDescriptor) {
      if (Object.isFrozen(ref)) return undefined;
      if (
        typeof ownDescriptor.set === 'function' ||
        ownDescriptor.writable === true
      ) {
        return ref as React.Ref<T>;
      }
      return undefined;
    }

    const extensible = Object.isExtensible(ref);
    let proto: unknown = Object.getPrototypeOf(ref);
    for (
      let depth = 0;
      depth < MAX_REF_PROTO_DEPTH && proto !== null && proto !== undefined;
      depth += 1
    ) {
      const protoDescriptor = Object.getOwnPropertyDescriptor(proto, 'current');
      if (protoDescriptor) {
        if (typeof protoDescriptor.set === 'function') {
          return ref as React.Ref<T>;
        }
        if (protoDescriptor.writable === true && extensible) {
          return ref as React.Ref<T>;
        }
        return undefined;
      }
      proto = Object.getPrototypeOf(proto);
    }

    return undefined;
  } catch {
    return undefined;
  }
}

type ButtonVariantsInput = Parameters<typeof rawButtonVariants>[0];

function buttonVariants(props?: ButtonVariantsInput): string {
  if (props === null || props === undefined || typeof props !== 'object') {
    return rawButtonVariants();
  }

  let safeVariant: unknown;
  let safeSize: unknown;
  let safeWrap: unknown;
  let safeClass: unknown;
  let safeClassName: unknown;

  try {
    if (Array.isArray(props)) {
      return rawButtonVariants();
    }
    const record = props as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(record, 'variant')) {
      try {
        safeVariant = record.variant;
      } catch {
        // Skip hostile throwing property getters.
      }
    }
    if (Object.prototype.hasOwnProperty.call(record, 'size')) {
      try {
        safeSize = record.size;
      } catch {
        // Skip hostile throwing property getters.
      }
    }
    if (Object.prototype.hasOwnProperty.call(record, 'wrap')) {
      try {
        safeWrap = record.wrap;
      } catch {
        // Skip hostile throwing property getters.
      }
    }
    if (Object.prototype.hasOwnProperty.call(record, 'class')) {
      try {
        safeClass = record.class;
      } catch {
        // Skip hostile throwing property getters.
      }
    }
    if (Object.prototype.hasOwnProperty.call(record, 'className')) {
      try {
        safeClassName = record.className;
      } catch {
        // Skip hostile throwing property getters.
      }
    }
  } catch {
    return rawButtonVariants();
  }

  return rawButtonVariants({
    variant: resolveButtonVariant(safeVariant),
    size: resolveButtonSize(safeSize),
    wrap: resolveButtonWrap(safeWrap),
    ...(safeClass !== undefined ? { class: safeClass } : {}),
    ...(safeClassName !== undefined ? { className: safeClassName } : {}),
  } as ButtonVariantsInput);
}

export type ButtonProps = React.ComponentProps<'button'> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
  };

function Button(rawProps: ButtonProps) {
  const sanitized = omitControlledButtonProps(
    rawProps as Record<string, unknown>
  );
  const {
    className,
    variant,
    size,
    wrap,
    asChild,
    type,
    ref: callerRef,
    ...safeProps
  } = sanitized as ButtonProps;

  const isAsChild = resolveButtonAsChild(asChild);
  const resolvedVariant = resolveButtonVariant(variant);
  const resolvedSize = resolveButtonSize(size);
  const resolvedWrap = resolveButtonWrap(wrap);
  const ref = sanitizeButtonRef(callerRef);
  const resolvedClassName = cn(
    buttonVariants({
      variant: resolvedVariant,
      size: resolvedSize,
      wrap: resolvedWrap,
    }),
    className
  );

  if (isAsChild) {
    const slotType = resolveButtonType(type, true);
    // Controlled props (ref, data-slot, type, className) are placed ahead of
    // {...safeProps} to preserve byte-identical SSR attribute ordering with
    // existing consumers and lazy SSR facades; omitControlledButtonProps and
    // the destructuring above guarantee safeProps never carries any of them.
    return (
      <Slot
        ref={ref as React.Ref<HTMLElement> | undefined}
        data-slot="button"
        {...(slotType !== undefined ? { type: slotType } : {})}
        className={resolvedClassName}
        {...safeProps}
      />
    );
  }

  const buttonType = resolveButtonType(type, false);
  return (
    <button
      ref={ref}
      data-slot="button"
      type={buttonType}
      className={resolvedClassName}
      {...safeProps}
    />
  );
}

export { Button, buttonVariants };
