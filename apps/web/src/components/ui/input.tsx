import * as React from 'react';

import { cn } from '@/lib/utils';

const MAX_REF_PROTO_DEPTH = 32;

const INPUT_BASE_CLASSNAME =
  'flex h-10 w-full min-w-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-input-border)] bg-surface px-[12px] py-[8px] text-[14px] text-fg-primary transition-colors placeholder:text-fg-muted focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring disabled:cursor-not-allowed disabled:opacity-50';

const FORBIDDEN_INPUT_PROP_KEYS = new Set<string>([
  '__proto__',
  'constructor',
  'prototype',
]);

const CONTROLLED_INPUT_PROP_KEYS = new Set<string>([
  'data-slot',
  'class',
  'children',
  'dangerouslysetinnerhtml',
]);

const CANONICAL_INPUT_PROP_KEYS = new Map<string, string>([
  ['type', 'type'],
  ['classname', 'className'],
  ['ref', 'ref'],
]);

const INPUT_TYPES = [
  'text',
  'search',
  'email',
  'password',
  'url',
  'tel',
  'number',
  'date',
  'datetime-local',
  'month',
  'time',
  'week',
  'color',
  'file',
  'hidden',
  'range',
  'checkbox',
  'radio',
  'button',
  'submit',
  'reset',
  'image',
] as const;

export type InputType = (typeof INPUT_TYPES)[number];

const VALID_INPUT_TYPES: ReadonlySet<string> = new Set<string>(INPUT_TYPES);

function safeReadOwnProp(obj: unknown, key: string): unknown {
  if (obj === null || obj === undefined || typeof obj !== 'object') {
    return undefined;
  }
  if (FORBIDDEN_INPUT_PROP_KEYS.has(key)) {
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

function collectSafeInputProps(
  props: Record<string, unknown> | null | undefined,
  omitCanonicalKeys: boolean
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
    const canonicalKey = CANONICAL_INPUT_PROP_KEYS.get(lower);
    if (
      FORBIDDEN_INPUT_PROP_KEYS.has(key) ||
      CONTROLLED_INPUT_PROP_KEYS.has(key) ||
      CONTROLLED_INPUT_PROP_KEYS.has(lower) ||
      (canonicalKey !== undefined &&
        (omitCanonicalKeys || key !== canonicalKey))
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

export function omitControlledInputProps(
  props: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  return collectSafeInputProps(props, false);
}

export function resolveInputType(type: unknown): InputType {
  if (typeof type === 'string' && VALID_INPUT_TYPES.has(type)) {
    return type as InputType;
  }
  return 'text';
}

export function resolveInputClassName(className: unknown): string | undefined {
  return typeof className === 'string' ? className : undefined;
}

export function sanitizeInputRef<T = HTMLInputElement>(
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

export type InputProps = React.ComponentProps<'input'>;

function Input(rawProps: InputProps) {
  const rawClassName = safeReadOwnProp(rawProps, 'className');
  const rawType = safeReadOwnProp(rawProps, 'type');
  const rawRef = safeReadOwnProp(rawProps, 'ref');
  const safeProps = collectSafeInputProps(
    rawProps as Record<string, unknown>,
    true
  );

  const resolvedType = resolveInputType(rawType);
  const ref = sanitizeInputRef<HTMLInputElement>(rawRef);
  const resolvedClassName = cn(
    INPUT_BASE_CLASSNAME,
    resolveInputClassName(rawClassName)
  );

  // Controlled props (ref, data-slot, type, className) are placed ahead of
  // {...safeProps} to preserve byte-identical SSR attribute ordering with
  // existing consumers; collectSafeInputProps guarantees safeProps never
  // carries controlled, void-forbidden, non-canonical, or prototype keys.
  return (
    <input
      ref={ref}
      data-slot="input"
      type={resolvedType}
      className={resolvedClassName}
      {...safeProps}
    />
  );
}

export { Input };
