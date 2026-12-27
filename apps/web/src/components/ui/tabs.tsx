import * as React from 'react';

import { cn } from '@/lib/utils';
import scrollStyles from '@/components/elementary/scroll-affordance.module.css';

const MAX_REF_PROTO_DEPTH = 32;
const UNSAFE_NAV_TAB_SCHEMES = ['javascript:', 'vbscript:', 'data:'] as const;
const MAX_UNSAFE_SCHEME_LEN = Math.max(
  ...UNSAFE_NAV_TAB_SCHEMES.map((scheme) => scheme.length)
);

const FORBIDDEN_TABS_PROP_KEYS = new Set<string>([
  '__proto__',
  'constructor',
  'prototype',
]);

const CONTROLLED_NAV_TABS_PROP_KEYS = new Set<string>(['data-slot']);
const CONTROLLED_NAV_TAB_LINK_PROP_KEYS = new Set<string>(['data-slot']);
const CONTROLLED_TABS_LIST_PROP_KEYS = new Set<string>(['data-slot', 'role']);
const CONTROLLED_TABS_TRIGGER_PROP_KEYS = new Set<string>([
  'data-slot',
  'role',
  'data-state',
  'aria-selected',
  'tabindex',
]);
const CONTROLLED_TABS_CONTENT_PROP_KEYS = new Set<string>([
  'data-slot',
  'role',
]);

function omitControlledProps(
  props: Record<string, unknown> | null | undefined,
  controlledKeys: ReadonlySet<string>,
  canonicalCaseKeys?: ReadonlySet<string>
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
      FORBIDDEN_TABS_PROP_KEYS.has(key) ||
      controlledKeys.has(key) ||
      controlledKeys.has(lower) ||
      (canonicalCaseKeys !== undefined &&
        canonicalCaseKeys.has(lower) &&
        key !== lower)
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

const CANONICAL_HREF_KEYS = new Set<string>(['href']);
const CANONICAL_TYPE_KEYS = new Set<string>(['type']);

export function omitControlledNavTabsProps(
  props: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  return omitControlledProps(props, CONTROLLED_NAV_TABS_PROP_KEYS);
}

export function omitControlledNavTabLinkProps(
  props: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  return omitControlledProps(
    props,
    CONTROLLED_NAV_TAB_LINK_PROP_KEYS,
    CANONICAL_HREF_KEYS
  );
}

export function omitControlledTabsListProps(
  props: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  return omitControlledProps(props, CONTROLLED_TABS_LIST_PROP_KEYS);
}

export function omitControlledTabsTriggerProps(
  props: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  return omitControlledProps(
    props,
    CONTROLLED_TABS_TRIGGER_PROP_KEYS,
    CANONICAL_TYPE_KEYS
  );
}

export function omitControlledTabsContentProps(
  props: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  return omitControlledProps(props, CONTROLLED_TABS_CONTENT_PROP_KEYS);
}

export function resolveTabsActive(
  active: unknown,
  defaultActive: boolean
): boolean {
  if (active === undefined) return defaultActive;
  return active === true;
}

export function resolveTabsTriggerButtonType(
  type: unknown
): NonNullable<React.ComponentProps<'button'>['type']> {
  if (typeof type !== 'string') return 'button';
  const normalized = type.trim();
  if (
    normalized === 'button' ||
    normalized === 'submit' ||
    normalized === 'reset'
  ) {
    return normalized;
  }
  return 'button';
}

export function sanitizeTabsTriggerRef<T = HTMLButtonElement>(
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

export function sanitizeNavTabHref(href: unknown): string | undefined {
  if (href === undefined || href === null) return undefined;
  if (typeof href !== 'string') return '#';

  let prefix = '';
  for (
    let i = 0;
    i < href.length && prefix.length < MAX_UNSAFE_SCHEME_LEN;
    i += 1
  ) {
    const code = href.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) continue;
    const ch = href[i]!;
    if (/\s/.test(ch)) continue;
    prefix +=
      code >= 0x41 && code <= 0x5a ? String.fromCharCode(code + 32) : ch;
  }

  for (const scheme of UNSAFE_NAV_TAB_SCHEMES) {
    if (prefix.startsWith(scheme)) {
      return '#';
    }
  }

  return href;
}

export type NavTabsProps = React.ComponentProps<'nav'>;

function NavTabs(rawProps: NavTabsProps) {
  const sanitized = omitControlledNavTabsProps(
    rawProps as Record<string, unknown>
  );
  const { className, ...safeProps } = sanitized as NavTabsProps;

  return (
    <nav
      {...safeProps}
      data-slot="nav-tabs"
      className={cn(
        scrollStyles.scrollFadeX,
        'inline-flex max-w-full items-center gap-1 overflow-x-auto rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface p-[4px] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
        className
      )}
    />
  );
}

export type NavTabLinkProps = React.ComponentProps<'a'>;

function NavTabLink(rawProps: NavTabLinkProps) {
  const sanitized = omitControlledNavTabLinkProps(
    rawProps as Record<string, unknown>
  );
  const { className, href, children, ...safeProps } =
    sanitized as NavTabLinkProps;
  const resolvedHref = sanitizeNavTabHref(href);

  return (
    <a
      {...safeProps}
      href={resolvedHref}
      data-slot="nav-tab"
      className={cn(
        'inline-flex h-9 shrink-0 items-center justify-center rounded-[6px] px-3.5 text-[13px] leading-none font-semibold whitespace-nowrap text-fg-primary no-underline transition-colors hover:bg-elevated hover:text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring',
        className
      )}
    >
      {children}
    </a>
  );
}

export type TabsListProps = Omit<React.ComponentProps<'div'>, 'role'>;

function TabsList(rawProps: TabsListProps) {
  const sanitized = omitControlledTabsListProps(
    rawProps as Record<string, unknown>
  );
  const { className, ...safeProps } = sanitized as TabsListProps;

  return (
    <div
      {...safeProps}
      role="tablist"
      data-slot="tabs-list"
      className={cn(
        scrollStyles.scrollFadeX,
        'inline-flex max-w-full items-center gap-1 overflow-x-auto rounded-[10px] border-[1px] border-solid border-border-subtle bg-surface p-[4px] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
        className
      )}
    />
  );
}

export type TabsTriggerProps = Omit<
  React.ComponentProps<'button'>,
  'role' | 'aria-selected' | 'tabIndex'
> & {
  readonly active?: boolean;
};

function TabsTrigger(rawProps: TabsTriggerProps) {
  const sanitized = omitControlledTabsTriggerProps(
    rawProps as Record<string, unknown>
  );
  const {
    active,
    className,
    type,
    ref: callerRef,
    children,
    ...safeProps
  } = sanitized as TabsTriggerProps;

  const isActive = resolveTabsActive(active, false);
  const resolvedType = resolveTabsTriggerButtonType(type);
  const ref = sanitizeTabsTriggerRef(callerRef);

  return (
    <button
      {...safeProps}
      ref={ref}
      role="tab"
      type={resolvedType}
      data-slot="tabs-trigger"
      data-state={isActive ? 'active' : 'inactive'}
      aria-selected={isActive}
      tabIndex={isActive ? 0 : -1}
      className={cn(
        'inline-flex h-9 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-[6px] px-3.5 text-[13px] leading-none font-semibold whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring',
        isActive
          ? 'bg-brand text-brand-fg'
          : 'bg-[transparent] text-fg-primary hover:bg-elevated hover:text-fg-primary',
        className
      )}
    >
      {children}
    </button>
  );
}

export type TabsContentProps = Omit<React.ComponentProps<'div'>, 'role'> & {
  readonly active?: boolean;
};

function TabsContent(rawProps: TabsContentProps) {
  const sanitized = omitControlledTabsContentProps(
    rawProps as Record<string, unknown>
  );
  const { active, className, ...safeProps } = sanitized as TabsContentProps;
  const isActive = resolveTabsActive(active, true);

  if (!isActive) return null;
  return (
    <div
      {...safeProps}
      role="tabpanel"
      data-slot="tabs-content"
      className={cn('min-w-0', className)}
    />
  );
}

export { NavTabs, NavTabLink, TabsList, TabsTrigger, TabsContent };
