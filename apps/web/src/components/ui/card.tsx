import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';

import { cn } from '@/lib/utils';

const MAX_REF_PROTO_DEPTH = 32;
const MAX_CLASS_VALUE_DEPTH = 16;
const MAX_CLASS_VALUE_NODES = 128;
const MAX_CLASS_VALUE_PARTS = 64;
const MAX_ARRAY_INDEX = 0xfffffffe;

const FORBIDDEN_CARD_PROP_KEYS = new Set<string>([
  '__proto__',
  'constructor',
  'prototype',
]);

const CONTROLLED_CARD_PROP_KEYS = new Set<string>(['data-slot', 'class']);
const CANONICAL_CARD_PROP_KEYS = new Map<string, string>([
  ['tone', 'tone'],
  ['classname', 'className'],
  ['ref', 'ref'],
]);

const CONTROLLED_SUBCOMPONENT_PROP_KEYS = new Set<string>([
  'data-slot',
  'class',
  'tone',
]);
const CANONICAL_SUBCOMPONENT_PROP_KEYS = new Map<string, string>([
  ['classname', 'className'],
  ['ref', 'ref'],
]);

const CARD_TONE_STYLES = {
  surface: 'bg-surface',
  elevated: 'bg-elevated',
  success: 'border-status-good-fg/25 bg-status-good-bg',
  danger: 'border-status-bad-fg/25 bg-status-bad-bg',
} as const;

export type CardTone = keyof typeof CARD_TONE_STYLES;

const VALID_CARD_TONES = new Set<string>(Object.keys(CARD_TONE_STYLES));

const rawCardVariants = cva('rounded-[14px]', {
  variants: {
    tone: CARD_TONE_STYLES,
  },
  defaultVariants: {
    tone: 'surface',
  },
});

function omitControlledProps(
  props: Record<string, unknown> | null | undefined,
  controlledKeys: ReadonlySet<string>,
  canonicalCaseKeys?: ReadonlyMap<string, string>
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
    const canonicalKey = canonicalCaseKeys?.get(lower);
    if (
      FORBIDDEN_CARD_PROP_KEYS.has(key) ||
      controlledKeys.has(key) ||
      controlledKeys.has(lower) ||
      (canonicalKey !== undefined && key !== canonicalKey)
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

export function omitControlledCardProps(
  props: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  return omitControlledProps(
    props,
    CONTROLLED_CARD_PROP_KEYS,
    CANONICAL_CARD_PROP_KEYS
  );
}

export function omitControlledPriceStripProps(
  props: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  return omitControlledProps(
    props,
    CONTROLLED_SUBCOMPONENT_PROP_KEYS,
    CANONICAL_SUBCOMPONENT_PROP_KEYS
  );
}

export function resolveCardTone(tone: unknown): CardTone {
  if (
    typeof tone === 'string' &&
    Object.hasOwn(CARD_TONE_STYLES, tone) &&
    VALID_CARD_TONES.has(tone)
  ) {
    return tone as CardTone;
  }
  return 'surface';
}

export function resolveCardClassName(className: unknown): string | undefined {
  return typeof className === 'string' ? className : undefined;
}

type CardClassSanitizeState = {
  readonly active: Set<object>;
  visitedNodes: number;
  emittedParts: number;
};

function parseArrayIndexKey(key: string): number | null {
  if (key.length === 0 || key.length > 10) return null;
  if (key.length > 1 && key.charCodeAt(0) === 48) return null;
  for (let i = 0; i < key.length; i += 1) {
    const code = key.charCodeAt(i);
    if (code < 48 || code > 57) return null;
  }
  const index = Number(key);
  return index <= MAX_ARRAY_INDEX ? index : null;
}

function sanitizeCardClassValue(
  value: unknown,
  depth = 0,
  state: CardClassSanitizeState = {
    active: new Set<object>(),
    visitedNodes: 0,
    emittedParts: 0,
  }
): string | undefined {
  if (
    depth > MAX_CLASS_VALUE_DEPTH ||
    state.visitedNodes >= MAX_CLASS_VALUE_NODES ||
    state.emittedParts >= MAX_CLASS_VALUE_PARTS
  ) {
    return undefined;
  }
  state.visitedNodes += 1;

  if (value === null || value === undefined || typeof value === 'boolean') {
    return undefined;
  }
  if (typeof value === 'string') {
    if (value.length === 0) return undefined;
    state.emittedParts += 1;
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value === 0) return undefined;
    state.emittedParts += 1;
    return String(value);
  }
  if (typeof value !== 'object') {
    return undefined;
  }
  if (state.active.has(value)) {
    return undefined;
  }

  state.active.add(value);
  try {
    if (Array.isArray(value)) {
      if (depth >= MAX_CLASS_VALUE_DEPTH) {
        return undefined;
      }
      const indices: number[] = [];
      for (const key of Object.getOwnPropertyNames(value)) {
        const index = parseArrayIndexKey(key);
        if (index !== null) {
          indices.push(index);
        }
      }
      indices.sort((a, b) => a - b);

      const parts: string[] = [];
      for (const index of indices) {
        if (
          state.visitedNodes >= MAX_CLASS_VALUE_NODES ||
          state.emittedParts >= MAX_CLASS_VALUE_PARTS
        ) {
          break;
        }
        let item: unknown;
        try {
          item = value[index];
        } catch {
          // Skip hostile throwing array element getters and charge budget.
          state.visitedNodes += 1;
          continue;
        }
        const nested = sanitizeCardClassValue(item, depth + 1, state);
        if (nested) parts.push(nested);
      }
      return parts.length > 0 ? parts.join(' ') : undefined;
    }

    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    const parts: string[] = [];
    for (const key of keys) {
      if (
        state.visitedNodes >= MAX_CLASS_VALUE_NODES ||
        state.emittedParts >= MAX_CLASS_VALUE_PARTS
      ) {
        break;
      }
      state.visitedNodes += 1;
      if (key.length === 0 || FORBIDDEN_CARD_PROP_KEYS.has(key)) {
        continue;
      }
      try {
        if (record[key]) {
          parts.push(key);
          state.emittedParts += 1;
        }
      } catch {
        // Skip hostile throwing dictionary getters.
      }
    }
    return parts.length > 0 ? parts.join(' ') : undefined;
  } catch {
    return undefined;
  } finally {
    state.active.delete(value);
  }
}

export function sanitizeCardRef<T = HTMLDivElement>(
  ref: unknown
): React.Ref<T> | undefined {
  if (ref === null || ref === undefined) return undefined;
  if (typeof ref === 'function') {
    try {
      Object.getPrototypeOf(ref);
      return ref as React.Ref<T>;
    } catch {
      return undefined;
    }
  }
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

type CardVariantsInput = Parameters<typeof rawCardVariants>[0];

function cardVariants(props?: CardVariantsInput): string {
  if (props === null || props === undefined || typeof props !== 'object') {
    return rawCardVariants();
  }

  let safeTone: unknown;
  let safeClass: unknown;
  let safeClassName: unknown;

  try {
    if (Array.isArray(props)) {
      return rawCardVariants();
    }
    const record = props as Record<string, unknown>;
    if (Object.hasOwn(record, 'tone')) {
      try {
        safeTone = record.tone;
      } catch {
        // Skip hostile throwing property getters.
      }
    }
    if (Object.hasOwn(record, 'class')) {
      try {
        safeClass = record.class;
      } catch {
        // Skip hostile throwing property getters.
      }
    }
    if (Object.hasOwn(record, 'className')) {
      try {
        safeClassName = record.className;
      } catch {
        // Skip hostile throwing property getters.
      }
    }
  } catch {
    return rawCardVariants();
  }

  const resolvedClass = sanitizeCardClassValue(safeClass);
  const resolvedClassName = sanitizeCardClassValue(safeClassName);

  return rawCardVariants({
    tone: resolveCardTone(safeTone),
    ...(resolvedClass !== undefined ? { class: resolvedClass } : {}),
    ...(resolvedClassName !== undefined
      ? { className: resolvedClassName }
      : {}),
  } as CardVariantsInput);
}

export type CardProps = React.ComponentProps<'div'> &
  VariantProps<typeof cardVariants>;
export type CardHeaderProps = React.ComponentProps<'div'>;
export type CardContentProps = React.ComponentProps<'div'>;
export type CardFooterProps = React.ComponentProps<'div'>;
export type PriceStripProps = React.ComponentProps<'div'>;
export type PriceStripHeaderProps = React.ComponentProps<'div'>;
export type PriceStripLabelProps = React.ComponentProps<'div'>;
export type PriceStripRowProps = React.ComponentProps<'div'>;
export type PriceStripValueProps = React.ComponentProps<'span'>;
export type PriceStripRangeProps = React.ComponentProps<'span'>;
export type PriceStripActionsProps = React.ComponentProps<'div'>;

function Card(rawProps: CardProps) {
  const sanitized = omitControlledCardProps(
    rawProps as Record<string, unknown>
  );
  const {
    className,
    tone,
    ref: callerRef,
    ...safeProps
  } = sanitized as CardProps;

  const resolvedTone = resolveCardTone(tone);
  const ref = sanitizeCardRef<HTMLDivElement>(callerRef);
  const resolvedClassName = cn(
    cardVariants({ tone: resolvedTone }),
    resolveCardClassName(className)
  );

  // Controlled props (ref, data-slot, className) are placed ahead of
  // {...safeProps} to preserve byte-identical SSR attribute ordering with
  // existing consumers; omitControlledCardProps and destructuring guarantee
  // safeProps never carries any of them.
  return (
    <div
      ref={ref}
      data-slot="card"
      className={resolvedClassName}
      {...safeProps}
    />
  );
}

function CardHeader(rawProps: CardHeaderProps) {
  const sanitized = omitControlledPriceStripProps(
    rawProps as Record<string, unknown>
  );
  const {
    className,
    ref: callerRef,
    ...safeProps
  } = sanitized as CardHeaderProps;

  const ref = sanitizeCardRef<HTMLDivElement>(callerRef);
  const resolvedClassName = cn(
    'flex flex-col gap-1.5 p-[16px]',
    resolveCardClassName(className)
  );

  return (
    <div
      ref={ref}
      data-slot="card-header"
      className={resolvedClassName}
      {...safeProps}
    />
  );
}

function CardContent(rawProps: CardContentProps) {
  const sanitized = omitControlledPriceStripProps(
    rawProps as Record<string, unknown>
  );
  const {
    className,
    ref: callerRef,
    ...safeProps
  } = sanitized as CardContentProps;

  const ref = sanitizeCardRef<HTMLDivElement>(callerRef);
  const resolvedClassName = cn('p-[16px]', resolveCardClassName(className));

  return (
    <div
      ref={ref}
      data-slot="card-content"
      className={resolvedClassName}
      {...safeProps}
    />
  );
}

function CardFooter(rawProps: CardFooterProps) {
  const sanitized = omitControlledPriceStripProps(
    rawProps as Record<string, unknown>
  );
  const {
    className,
    ref: callerRef,
    ...safeProps
  } = sanitized as CardFooterProps;

  const ref = sanitizeCardRef<HTMLDivElement>(callerRef);
  const resolvedClassName = cn(
    'flex items-center p-[16px] pt-[0px]',
    resolveCardClassName(className)
  );

  return (
    <div
      ref={ref}
      data-slot="card-footer"
      className={resolvedClassName}
      {...safeProps}
    />
  );
}

function PriceStrip(rawProps: PriceStripProps) {
  const sanitized = omitControlledPriceStripProps(
    rawProps as Record<string, unknown>
  );
  const {
    className,
    ref: callerRef,
    ...safeProps
  } = sanitized as PriceStripProps;

  const ref = sanitizeCardRef<HTMLDivElement>(callerRef);
  const resolvedClassName = cn(
    'mb-2 flex flex-col gap-[12px] p-[16px]',
    resolveCardClassName(className)
  );

  return (
    <Card
      ref={ref}
      tone="surface"
      className={resolvedClassName}
      {...safeProps}
    />
  );
}

function PriceStripHeader(rawProps: PriceStripHeaderProps) {
  const sanitized = omitControlledPriceStripProps(
    rawProps as Record<string, unknown>
  );
  const {
    className,
    ref: callerRef,
    ...safeProps
  } = sanitized as PriceStripHeaderProps;

  const ref = sanitizeCardRef<HTMLDivElement>(callerRef);
  const resolvedClassName = cn(
    'flex flex-col gap-1',
    resolveCardClassName(className)
  );

  return <div ref={ref} className={resolvedClassName} {...safeProps} />;
}

function PriceStripLabel(rawProps: PriceStripLabelProps) {
  const sanitized = omitControlledPriceStripProps(
    rawProps as Record<string, unknown>
  );
  const {
    className,
    ref: callerRef,
    ...safeProps
  } = sanitized as PriceStripLabelProps;

  const ref = sanitizeCardRef<HTMLDivElement>(callerRef);
  const resolvedClassName = cn(
    'text-[13px] font-medium text-fg-secondary',
    resolveCardClassName(className)
  );

  return <div ref={ref} className={resolvedClassName} {...safeProps} />;
}

function PriceStripRow(rawProps: PriceStripRowProps) {
  const sanitized = omitControlledPriceStripProps(
    rawProps as Record<string, unknown>
  );
  const {
    className,
    ref: callerRef,
    ...safeProps
  } = sanitized as PriceStripRowProps;

  const ref = sanitizeCardRef<HTMLDivElement>(callerRef);
  const resolvedClassName = cn(
    'flex flex-wrap items-center gap-2',
    resolveCardClassName(className)
  );

  return <div ref={ref} className={resolvedClassName} {...safeProps} />;
}

function PriceStripValue(rawProps: PriceStripValueProps) {
  const sanitized = omitControlledPriceStripProps(
    rawProps as Record<string, unknown>
  );
  const {
    className,
    ref: callerRef,
    ...safeProps
  } = sanitized as PriceStripValueProps;

  const ref = sanitizeCardRef<HTMLSpanElement>(callerRef);
  const resolvedClassName = cn(
    'rate-tabular text-[1.25rem] leading-tight font-bold text-fg-primary',
    resolveCardClassName(className)
  );

  return <span ref={ref} className={resolvedClassName} {...safeProps} />;
}

function PriceStripRange(rawProps: PriceStripRangeProps) {
  const sanitized = omitControlledPriceStripProps(
    rawProps as Record<string, unknown>
  );
  const {
    className,
    ref: callerRef,
    ...safeProps
  } = sanitized as PriceStripRangeProps;

  const ref = sanitizeCardRef<HTMLSpanElement>(callerRef);
  const resolvedClassName = cn(
    'rate-tabular text-[13px] font-normal text-fg-secondary',
    resolveCardClassName(className)
  );

  return <span ref={ref} className={resolvedClassName} {...safeProps} />;
}

function PriceStripActions(rawProps: PriceStripActionsProps) {
  const sanitized = omitControlledPriceStripProps(
    rawProps as Record<string, unknown>
  );
  const {
    className,
    ref: callerRef,
    ...safeProps
  } = sanitized as PriceStripActionsProps;

  const ref = sanitizeCardRef<HTMLDivElement>(callerRef);
  const resolvedClassName = cn(
    'flex flex-wrap items-center gap-2',
    resolveCardClassName(className)
  );

  return <div ref={ref} className={resolvedClassName} {...safeProps} />;
}

export {
  Card,
  CardHeader,
  CardContent,
  CardFooter,
  PriceStrip,
  PriceStripHeader,
  PriceStripLabel,
  PriceStripRow,
  PriceStripValue,
  PriceStripRange,
  PriceStripActions,
  cardVariants,
};
