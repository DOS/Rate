import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';

import { cn } from '@/lib/utils';

const MAX_REF_PROTO_DEPTH = 32;

const FORBIDDEN_BADGE_PROP_KEYS = new Set<string>([
  '__proto__',
  'constructor',
  'prototype',
]);

const CONTROLLED_BADGE_PROP_KEYS = new Set<string>(['data-slot']);

const BADGE_VARIANT_STYLES = {
  default: 'bg-elevated text-fg-primary border-border-strong',
  secondary: 'bg-surface text-fg-secondary border-border-strong',
  brand: 'bg-brand-bg text-ink-primary border-ink-primary/25',
  info: 'bg-status-info-bg text-status-info-fg border-status-info-fg/25',
  success: 'bg-status-good-bg text-status-good-fg border-status-good-fg/25',
  warning: 'bg-status-warn-bg text-status-warn-fg border-status-warn-fg/25',
  danger: 'bg-status-bad-bg text-status-bad-fg border-status-bad-fg/25',
  outline: 'bg-[transparent] text-fg-paragraph border-border-strong',
} as const;

export type BadgeVariant = keyof typeof BADGE_VARIANT_STYLES;

const VALID_BADGE_VARIANTS = new Set<string>(Object.keys(BADGE_VARIANT_STYLES));

const rawBadgeVariants = cva('rounded-[6px]', {
  variants: {
    variant: BADGE_VARIANT_STYLES,
  },
  defaultVariants: {
    variant: 'default',
  },
});

export function omitControlledBadgeProps(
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
      FORBIDDEN_BADGE_PROP_KEYS.has(key) ||
      CONTROLLED_BADGE_PROP_KEYS.has(key) ||
      CONTROLLED_BADGE_PROP_KEYS.has(lower)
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

export function resolveBadgeVariant(variant: unknown): BadgeVariant {
  if (typeof variant === 'string' && VALID_BADGE_VARIANTS.has(variant)) {
    return variant as BadgeVariant;
  }
  return 'default';
}

export function resolveBadgeAsChild(asChild: unknown): boolean {
  return asChild === true;
}

export function sanitizeBadgeRef<T = HTMLSpanElement>(
  ref: unknown
): React.Ref<T> | undefined {
  if (ref === null || ref === undefined) return undefined;
  if (typeof ref === 'function') return ref as React.Ref<T>;
  if (typeof ref !== 'object') return undefined;

  try {
    if (Array.isArray(ref)) return undefined;

    const ownDescriptor = Object.getOwnPropertyDescriptor(ref, 'current');
    if (ownDescriptor) {
      if (typeof ownDescriptor.set === 'function') {
        return ref as React.Ref<T>;
      }
      if (ownDescriptor.writable === true && !Object.isFrozen(ref)) {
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

type BadgeVariantsInput = Parameters<typeof rawBadgeVariants>[0];

function badgeVariants(props?: BadgeVariantsInput): string {
  if (props === null || props === undefined || typeof props !== 'object') {
    return rawBadgeVariants();
  }

  let safeVariant: unknown;
  let safeClass: unknown;
  let safeClassName: unknown;

  try {
    if (Array.isArray(props)) {
      return rawBadgeVariants();
    }
    const record = props as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(record, 'variant')) {
      try {
        safeVariant = record.variant;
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
    return rawBadgeVariants();
  }

  return rawBadgeVariants({
    variant: resolveBadgeVariant(safeVariant),
    ...(safeClass !== undefined ? { class: safeClass } : {}),
    ...(safeClassName !== undefined ? { className: safeClassName } : {}),
  } as BadgeVariantsInput);
}

export type BadgeProps = React.ComponentProps<'span'> &
  VariantProps<typeof badgeVariants> & {
    asChild?: boolean;
  };

function Badge(rawProps: BadgeProps) {
  const sanitized = omitControlledBadgeProps(
    rawProps as Record<string, unknown>
  );
  const {
    className,
    variant,
    asChild,
    ref: callerRef,
    ...safeProps
  } = sanitized as BadgeProps;

  const isAsChild = resolveBadgeAsChild(asChild);
  const resolvedVariant = resolveBadgeVariant(variant);
  const ref = sanitizeBadgeRef(callerRef);
  const resolvedClassName = cn(
    badgeVariants({ variant: resolvedVariant }),
    className
  );

  if (isAsChild) {
    // Controlled props (data-slot, className) are guaranteed absent from
    // safeProps by omitControlledBadgeProps and the destructuring above,
    // preserving exact SSR attribute ordering (data-slot, ...safeProps, className).
    return (
      <Slot
        ref={ref as React.Ref<HTMLElement> | undefined}
        data-slot="badge"
        {...safeProps}
        className={resolvedClassName}
      />
    );
  }

  return (
    <span
      ref={ref}
      data-slot="badge"
      {...safeProps}
      className={resolvedClassName}
    />
  );
}

export { Badge, badgeVariants };
