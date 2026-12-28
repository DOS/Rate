import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';

import { cn } from '@/lib/utils';

const MAX_REF_PROTO_DEPTH = 32;
const MAX_CLASS_VALUE_DEPTH = 16;
const MAX_CLASS_VALUE_NODES = 128;
const MAX_CLASS_VALUE_PARTS = 64;
const MAX_ARRAY_INDEX = 0xfffffffe;
const RADIX_SLOTTABLE_ID = Symbol.for('radix.slottable');

const FORBIDDEN_LIST_GROUP_PROP_KEYS = new Set<string>([
  '__proto__',
  'constructor',
  'prototype',
]);

const CONTROLLED_LIST_GROUP_PROP_KEYS = new Set<string>([
  'data-slot',
  'class',
  'tone',
  'density',
  'divider',
  'interactive',
  'aschild',
]);

const CANONICAL_LIST_GROUP_PROP_KEYS = new Map<string, string>([
  ['flush', 'flush'],
  ['classname', 'className'],
  ['ref', 'ref'],
  ['children', 'children'],
]);

const OMITTED_LIST_GROUP_CANONICAL_KEYS = new Set<string>([
  'flush',
  'className',
  'ref',
]);

const CONTROLLED_LIST_GROUP_ITEM_PROP_KEYS = new Set<string>([
  'data-slot',
  'class',
  'flush',
]);

const CANONICAL_LIST_GROUP_ITEM_PROP_KEYS = new Map<string, string>([
  ['tone', 'tone'],
  ['density', 'density'],
  ['divider', 'divider'],
  ['interactive', 'interactive'],
  ['aschild', 'asChild'],
  ['classname', 'className'],
  ['ref', 'ref'],
  ['children', 'children'],
]);

const OMITTED_LIST_GROUP_ITEM_CANONICAL_KEYS = new Set<string>([
  'tone',
  'density',
  'divider',
  'interactive',
  'asChild',
  'className',
  'ref',
]);

const LIST_GROUP_FLUSH_STYLES = {
  true: 'rounded-none',
  false:
    'overflow-hidden rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle',
} as const;

const LIST_GROUP_ITEM_TONE_STYLES = {
  default: 'bg-surface hover:bg-elevated focus-visible:bg-elevated',
  active: 'bg-brand-bg hover:bg-brand-bg focus-visible:bg-brand-bg',
  muted: 'bg-elevated opacity-75',
} as const;

const LIST_GROUP_ITEM_DENSITY_STYLES = {
  comfortable: 'gap-3 px-3 py-2',
  compact: 'gap-2 rounded-[var(--rate-radius-btn)] px-2 py-2',
} as const;

const LIST_GROUP_ITEM_DIVIDER_STYLES = {
  true: 'border-x-0 border-t-0 border-b-[1px] border-solid border-border-subtle last:border-b-0',
  false: 'border-0',
} as const;

const LIST_GROUP_ITEM_INTERACTIVE_STYLES = {
  true: 'cursor-pointer disabled:pointer-events-none disabled:bg-elevated disabled:opacity-75',
  false: '',
} as const;

export type ListGroupItemTone = keyof typeof LIST_GROUP_ITEM_TONE_STYLES;
export type ListGroupItemDensity = keyof typeof LIST_GROUP_ITEM_DENSITY_STYLES;

const VALID_LIST_GROUP_ITEM_TONES = new Set<string>(
  Object.keys(LIST_GROUP_ITEM_TONE_STYLES)
);
const VALID_LIST_GROUP_ITEM_DENSITIES = new Set<string>(
  Object.keys(LIST_GROUP_ITEM_DENSITY_STYLES)
);

const rawListGroupVariants = cva('m-[0px]! flex flex-col p-[0px]!', {
  variants: {
    flush: LIST_GROUP_FLUSH_STYLES,
  },
  defaultVariants: {
    flush: true,
  },
});

const rawListGroupItemVariants = cva(
  'flex min-h-[44px] w-full items-center justify-between text-left text-fg-primary transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px]! focus-visible:outline-focus-ring',
  {
    variants: {
      tone: LIST_GROUP_ITEM_TONE_STYLES,
      density: LIST_GROUP_ITEM_DENSITY_STYLES,
      divider: LIST_GROUP_ITEM_DIVIDER_STYLES,
      interactive: LIST_GROUP_ITEM_INTERACTIVE_STYLES,
    },
    defaultVariants: {
      tone: 'default',
      density: 'comfortable',
      divider: false,
      interactive: true,
    },
  }
);

function safeReadOwnProp(obj: unknown, key: string): unknown {
  if (obj === null || obj === undefined || typeof obj !== 'object') {
    return undefined;
  }
  if (FORBIDDEN_LIST_GROUP_PROP_KEYS.has(key)) {
    return undefined;
  }
  try {
    if (Array.isArray(obj)) {
      return undefined;
    }
    if (!Object.hasOwn(obj, key)) {
      return undefined;
    }
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function collectSafeListGroupProps(
  props: Record<string, unknown> | null | undefined,
  controlledKeys: ReadonlySet<string>,
  canonicalCaseKeys: ReadonlyMap<string, string>,
  omitControlledCanonicalKeys?: ReadonlySet<string>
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
    const canonicalKey = canonicalCaseKeys.get(lower);
    if (
      FORBIDDEN_LIST_GROUP_PROP_KEYS.has(key) ||
      controlledKeys.has(key) ||
      controlledKeys.has(lower) ||
      (canonicalKey !== undefined &&
        (key !== canonicalKey || omitControlledCanonicalKeys?.has(key)))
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

export function omitControlledListGroupProps(
  props: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  return collectSafeListGroupProps(
    props,
    CONTROLLED_LIST_GROUP_PROP_KEYS,
    CANONICAL_LIST_GROUP_PROP_KEYS
  );
}

export function omitControlledListGroupItemProps(
  props: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  return collectSafeListGroupProps(
    props,
    CONTROLLED_LIST_GROUP_ITEM_PROP_KEYS,
    CANONICAL_LIST_GROUP_ITEM_PROP_KEYS
  );
}

export function resolveListGroupFlush(flush: unknown): boolean {
  return flush !== false;
}

export function resolveListGroupItemTone(tone: unknown): ListGroupItemTone {
  if (
    typeof tone === 'string' &&
    Object.hasOwn(LIST_GROUP_ITEM_TONE_STYLES, tone) &&
    VALID_LIST_GROUP_ITEM_TONES.has(tone)
  ) {
    return tone as ListGroupItemTone;
  }
  return 'default';
}

export function resolveListGroupItemDensity(
  density: unknown
): ListGroupItemDensity {
  if (
    typeof density === 'string' &&
    Object.hasOwn(LIST_GROUP_ITEM_DENSITY_STYLES, density) &&
    VALID_LIST_GROUP_ITEM_DENSITIES.has(density)
  ) {
    return density as ListGroupItemDensity;
  }
  return 'comfortable';
}

export function resolveListGroupItemDivider(divider: unknown): boolean {
  return divider === true;
}

export function resolveListGroupItemInteractive(interactive: unknown): boolean {
  return interactive !== false;
}

export function resolveListGroupItemAsChild(asChild: unknown): boolean {
  return asChild === true;
}

export function canSlotListGroupItemChild(children: unknown): boolean {
  try {
    if (!React.isValidElement(children)) {
      return false;
    }
    const elementType = children.type;
    if (typeof elementType === 'symbol') {
      return false;
    }
    if (
      typeof elementType === 'function' &&
      '__radixId' in elementType &&
      (elementType as { __radixId?: unknown }).__radixId === RADIX_SLOTTABLE_ID
    ) {
      return false;
    }
    const elementProps = children.props;
    if (
      elementProps === null ||
      elementProps === undefined ||
      typeof elementProps !== 'object' ||
      Array.isArray(elementProps)
    ) {
      return false;
    }
    Object.getPrototypeOf(elementProps);
    Object.getOwnPropertyDescriptor(elementProps, 'ref');
    Object.getOwnPropertyDescriptor(children, 'ref');
    return true;
  } catch {
    return false;
  }
}

export function resolveListGroupClassName(
  className: unknown
): string | undefined {
  return typeof className === 'string' ? className : undefined;
}

type ListGroupClassSanitizeState = {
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

function sanitizeListGroupClassValue(
  value: unknown,
  depth = 0,
  state: ListGroupClassSanitizeState = {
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
        const nested = sanitizeListGroupClassValue(item, depth + 1, state);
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
      if (key.length === 0 || FORBIDDEN_LIST_GROUP_PROP_KEYS.has(key)) {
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

export function sanitizeListGroupRef<T = HTMLDivElement>(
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

type ListGroupVariantsInput = Parameters<typeof rawListGroupVariants>[0];

function listGroupVariants(props?: ListGroupVariantsInput): string {
  if (props === null || props === undefined || typeof props !== 'object') {
    return rawListGroupVariants();
  }

  let safeFlush: unknown;
  let safeClass: unknown;
  let safeClassName: unknown;

  try {
    if (Array.isArray(props)) {
      return rawListGroupVariants();
    }
    const record = props as Record<string, unknown>;
    if (Object.hasOwn(record, 'flush')) {
      try {
        safeFlush = record.flush;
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
    return rawListGroupVariants();
  }

  const resolvedClass = sanitizeListGroupClassValue(safeClass);
  const resolvedClassName = sanitizeListGroupClassValue(safeClassName);

  return rawListGroupVariants({
    flush: resolveListGroupFlush(safeFlush),
    ...(resolvedClass !== undefined ? { class: resolvedClass } : {}),
    ...(resolvedClassName !== undefined
      ? { className: resolvedClassName }
      : {}),
  } as ListGroupVariantsInput);
}

type ListGroupItemVariantsInput = Parameters<
  typeof rawListGroupItemVariants
>[0];

function listGroupItemVariants(props?: ListGroupItemVariantsInput): string {
  if (props === null || props === undefined || typeof props !== 'object') {
    return rawListGroupItemVariants();
  }

  let safeTone: unknown;
  let safeDensity: unknown;
  let safeDivider: unknown;
  let safeInteractive: unknown;
  let safeClass: unknown;
  let safeClassName: unknown;

  try {
    if (Array.isArray(props)) {
      return rawListGroupItemVariants();
    }
    const record = props as Record<string, unknown>;
    if (Object.hasOwn(record, 'tone')) {
      try {
        safeTone = record.tone;
      } catch {
        // Skip hostile throwing property getters.
      }
    }
    if (Object.hasOwn(record, 'density')) {
      try {
        safeDensity = record.density;
      } catch {
        // Skip hostile throwing property getters.
      }
    }
    if (Object.hasOwn(record, 'divider')) {
      try {
        safeDivider = record.divider;
      } catch {
        // Skip hostile throwing property getters.
      }
    }
    if (Object.hasOwn(record, 'interactive')) {
      try {
        safeInteractive = record.interactive;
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
    return rawListGroupItemVariants();
  }

  const resolvedClass = sanitizeListGroupClassValue(safeClass);
  const resolvedClassName = sanitizeListGroupClassValue(safeClassName);

  return rawListGroupItemVariants({
    tone: resolveListGroupItemTone(safeTone),
    density: resolveListGroupItemDensity(safeDensity),
    divider: resolveListGroupItemDivider(safeDivider),
    interactive: resolveListGroupItemInteractive(safeInteractive),
    ...(resolvedClass !== undefined ? { class: resolvedClass } : {}),
    ...(resolvedClassName !== undefined
      ? { className: resolvedClassName }
      : {}),
  } as ListGroupItemVariantsInput);
}

export type ListGroupProps = React.ComponentProps<'div'> &
  VariantProps<typeof listGroupVariants>;

function ListGroup(rawProps: ListGroupProps) {
  const rawClassName = safeReadOwnProp(rawProps, 'className');
  const rawFlush = safeReadOwnProp(rawProps, 'flush');
  const rawRef = safeReadOwnProp(rawProps, 'ref');
  const safeProps = collectSafeListGroupProps(
    rawProps as Record<string, unknown>,
    CONTROLLED_LIST_GROUP_PROP_KEYS,
    CANONICAL_LIST_GROUP_PROP_KEYS,
    OMITTED_LIST_GROUP_CANONICAL_KEYS
  );

  const resolvedFlush = resolveListGroupFlush(rawFlush);
  const ref = sanitizeListGroupRef<HTMLDivElement>(rawRef);
  const resolvedClassName = cn(
    listGroupVariants({ flush: resolvedFlush }),
    resolveListGroupClassName(rawClassName)
  );

  // Controlled props (ref, data-slot, className) are placed ahead of
  // {...safeProps} to preserve byte-identical SSR attribute ordering with
  // existing consumers; collectSafeListGroupProps guarantees safeProps never
  // carries controlled, non-canonical, or prototype keys.
  return (
    <div
      ref={ref}
      data-slot="list-group"
      className={resolvedClassName}
      {...safeProps}
    />
  );
}

export type ListGroupItemProps = React.ComponentProps<'div'> &
  VariantProps<typeof listGroupItemVariants> & {
    asChild?: boolean;
  };

function ListGroupItem(rawProps: ListGroupItemProps) {
  const rawClassName = safeReadOwnProp(rawProps, 'className');
  const rawTone = safeReadOwnProp(rawProps, 'tone');
  const rawDensity = safeReadOwnProp(rawProps, 'density');
  const rawDivider = safeReadOwnProp(rawProps, 'divider');
  const rawInteractive = safeReadOwnProp(rawProps, 'interactive');
  const rawAsChild = safeReadOwnProp(rawProps, 'asChild');
  const rawRef = safeReadOwnProp(rawProps, 'ref');
  const safeProps = collectSafeListGroupProps(
    rawProps as Record<string, unknown>,
    CONTROLLED_LIST_GROUP_ITEM_PROP_KEYS,
    CANONICAL_LIST_GROUP_ITEM_PROP_KEYS,
    OMITTED_LIST_GROUP_ITEM_CANONICAL_KEYS
  );

  const resolvedTone = resolveListGroupItemTone(rawTone);
  const resolvedDensity = resolveListGroupItemDensity(rawDensity);
  const resolvedDivider = resolveListGroupItemDivider(rawDivider);
  const resolvedInteractive = resolveListGroupItemInteractive(rawInteractive);
  const ref = sanitizeListGroupRef<HTMLDivElement>(rawRef);
  const resolvedClassName = cn(
    listGroupItemVariants({
      tone: resolvedTone,
      density: resolvedDensity,
      divider: resolvedDivider,
      interactive: resolvedInteractive,
    }),
    resolveListGroupClassName(rawClassName)
  );

  const useSlot =
    resolveListGroupItemAsChild(rawAsChild) &&
    canSlotListGroupItemChild(safeProps.children);

  if (useSlot) {
    return (
      <Slot
        ref={ref as React.Ref<HTMLElement> | undefined}
        data-slot="list-group-item"
        className={resolvedClassName}
        {...safeProps}
      />
    );
  }

  return (
    <div
      ref={ref}
      data-slot="list-group-item"
      className={resolvedClassName}
      {...safeProps}
    />
  );
}

export { ListGroup, ListGroupItem, listGroupVariants, listGroupItemVariants };
