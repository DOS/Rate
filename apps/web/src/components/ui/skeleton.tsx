import * as React from 'react';

import { cn } from '@/lib/utils';

const MAX_REF_PROTO_DEPTH = 32;

const SKELETON_BASE_CLASSNAME =
  'rounded-[var(--rate-radius-btn)] bg-elevated motion-safe:animate-pulse';

const FORBIDDEN_SKELETON_PROP_KEYS = new Set<string>([
  '__proto__',
  'constructor',
  'prototype',
]);

const CONTROLLED_SKELETON_PROP_KEYS = new Set<string>(['data-slot', 'class']);

const CANONICAL_SKELETON_PROP_KEYS = new Map<string, string>([
  ['aria-hidden', 'aria-hidden'],
  ['classname', 'className'],
  ['ref', 'ref'],
  ['children', 'children'],
]);

const OMITTED_SKELETON_CANONICAL_KEYS = new Set<string>([
  'aria-hidden',
  'className',
  'ref',
]);

export type SkeletonAriaHidden = boolean | 'true' | 'false';

function safeReadOwnProp(obj: unknown, key: string): unknown {
  if (obj === null || obj === undefined || typeof obj !== 'object') {
    return undefined;
  }
  if (FORBIDDEN_SKELETON_PROP_KEYS.has(key)) {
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

function collectSafeSkeletonProps(
  props: Record<string, unknown> | null | undefined,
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
    const canonicalKey = CANONICAL_SKELETON_PROP_KEYS.get(lower);
    if (
      FORBIDDEN_SKELETON_PROP_KEYS.has(key) ||
      CONTROLLED_SKELETON_PROP_KEYS.has(key) ||
      CONTROLLED_SKELETON_PROP_KEYS.has(lower) ||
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

export function omitControlledSkeletonProps(
  props: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  return collectSafeSkeletonProps(props);
}

export function resolveSkeletonAriaHidden(
  ariaHidden: unknown
): SkeletonAriaHidden {
  if (
    ariaHidden === true ||
    ariaHidden === false ||
    ariaHidden === 'true' ||
    ariaHidden === 'false'
  ) {
    return ariaHidden;
  }
  return true;
}

export function resolveSkeletonClassName(
  className: unknown
): string | undefined {
  return typeof className === 'string' ? className : undefined;
}

export function sanitizeSkeletonRef<T = HTMLDivElement>(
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

export type SkeletonProps = React.ComponentProps<'div'>;

function Skeleton(rawProps: SkeletonProps) {
  const rawClassName = safeReadOwnProp(rawProps, 'className');
  const rawAriaHidden = safeReadOwnProp(rawProps, 'aria-hidden');
  const rawRef = safeReadOwnProp(rawProps, 'ref');
  const safeProps = collectSafeSkeletonProps(
    rawProps as Record<string, unknown>,
    OMITTED_SKELETON_CANONICAL_KEYS
  );

  const resolvedAriaHidden = resolveSkeletonAriaHidden(rawAriaHidden);
  const ref = sanitizeSkeletonRef<HTMLDivElement>(rawRef);
  const resolvedClassName = cn(
    SKELETON_BASE_CLASSNAME,
    resolveSkeletonClassName(rawClassName)
  );

  // Controlled props (ref, data-slot, aria-hidden, className) are placed ahead
  // of {...safeProps} to preserve byte-identical SSR attribute ordering with
  // existing consumers; collectSafeSkeletonProps guarantees safeProps never
  // carries controlled, non-canonical, or prototype keys.
  return (
    <div
      ref={ref}
      data-slot="skeleton"
      aria-hidden={resolvedAriaHidden}
      className={resolvedClassName}
      {...safeProps}
    />
  );
}

export { Skeleton };
