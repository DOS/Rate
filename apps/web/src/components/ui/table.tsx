import * as React from 'react';

import { cn } from '@/lib/utils';
import scrollStyles from '@/components/elementary/scroll-affordance.module.css';
import styles from './table.module.css';

const MAX_REF_PROTO_DEPTH = 32;

const FORBIDDEN_TABLE_PROP_KEYS = new Set<string>([
  '__proto__',
  'constructor',
  'prototype',
]);

const CONTROLLED_TABLE_CONTAINER_PROP_KEYS = new Set<string>([
  'data-slot',
  'class',
  'scope',
]);

const CANONICAL_TABLE_CONTAINER_PROP_KEYS = new Map<string, string>([
  ['classname', 'className'],
  ['ref', 'ref'],
  ['tabindex', 'tabIndex'],
  ['role', 'role'],
  ['stacked', 'stacked'],
]);

const OMITTED_TABLE_CONTAINER_CANONICAL_KEYS = new Set<string>([
  'className',
  'ref',
  'tabIndex',
  'role',
  'stacked',
]);

const CONTROLLED_TABLE_HEAD_PROP_KEYS = new Set<string>([
  'data-slot',
  'class',
  'stacked',
]);

const CANONICAL_TABLE_HEAD_PROP_KEYS = new Map<string, string>([
  ['classname', 'className'],
  ['ref', 'ref'],
  ['scope', 'scope'],
  ['tabindex', 'tabIndex'],
  ['role', 'role'],
]);

const OMITTED_TABLE_HEAD_CANONICAL_KEYS = new Set<string>([
  'className',
  'ref',
  'scope',
]);

const CONTROLLED_TABLE_ELEMENT_PROP_KEYS = new Set<string>([
  'data-slot',
  'class',
  'stacked',
  'scope',
]);

const CANONICAL_TABLE_ELEMENT_PROP_KEYS = new Map<string, string>([
  ['classname', 'className'],
  ['ref', 'ref'],
  ['tabindex', 'tabIndex'],
  ['role', 'role'],
]);

const OMITTED_TABLE_ELEMENT_CANONICAL_KEYS = new Set<string>([
  'className',
  'ref',
]);

const TABLE_SCOPES = ['col', 'row', 'colgroup', 'rowgroup'] as const;

export type TableScope = (typeof TABLE_SCOPES)[number];

const VALID_TABLE_SCOPES: ReadonlySet<string> = new Set<string>(TABLE_SCOPES);

function hasControlCharsOrLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        return true;
      }
      i += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function safeReadOwnProp(obj: unknown, key: string): unknown {
  if (obj === null || obj === undefined || typeof obj !== 'object') {
    return undefined;
  }
  if (FORBIDDEN_TABLE_PROP_KEYS.has(key)) {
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

function collectSafeTableProps(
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
      FORBIDDEN_TABLE_PROP_KEYS.has(key) ||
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

export function omitControlledTableContainerProps(
  props: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  return collectSafeTableProps(
    props,
    CONTROLLED_TABLE_CONTAINER_PROP_KEYS,
    CANONICAL_TABLE_CONTAINER_PROP_KEYS
  );
}

export function omitControlledTableHeadProps(
  props: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  return collectSafeTableProps(
    props,
    CONTROLLED_TABLE_HEAD_PROP_KEYS,
    CANONICAL_TABLE_HEAD_PROP_KEYS
  );
}

export function omitControlledTableProps(
  props: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  return collectSafeTableProps(
    props,
    CONTROLLED_TABLE_ELEMENT_PROP_KEYS,
    CANONICAL_TABLE_ELEMENT_PROP_KEYS
  );
}

export function resolveTableClassName(className: unknown): string | undefined {
  return typeof className === 'string' ? className : undefined;
}

export function resolveTableStacked(stacked: unknown): boolean {
  return stacked === true;
}

export function resolveTableTabIndex(tabIndex: unknown): number {
  if (typeof tabIndex === 'number' && Number.isSafeInteger(tabIndex)) {
    return tabIndex === 0 ? 0 : tabIndex;
  }
  return 0;
}

export function resolveTableRole(role: unknown): string {
  if (typeof role !== 'string' || hasControlCharsOrLoneSurrogate(role)) {
    return 'region';
  }
  const trimmed = role.trim();
  return trimmed.length > 0 ? trimmed : 'region';
}

export function resolveTableScope(
  scope: unknown,
  fallback: TableScope = 'col'
): TableScope {
  if (typeof scope === 'string' && VALID_TABLE_SCOPES.has(scope)) {
    return scope as TableScope;
  }
  return VALID_TABLE_SCOPES.has(fallback) ? fallback : 'col';
}

export function sanitizeTableRef<T = HTMLElement>(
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

export type TableContainerProps = React.ComponentProps<'div'> & {
  stacked?: boolean;
};
export type TableProps = React.ComponentProps<'table'>;
export type TableCaptionProps = React.ComponentProps<'caption'>;
export type TableHeaderProps = React.ComponentProps<'thead'>;
export type TableBodyProps = React.ComponentProps<'tbody'>;
export type TableRowProps = React.ComponentProps<'tr'>;
export type TableHeadProps = React.ComponentProps<'th'>;
export type TableCellProps = React.ComponentProps<'td'>;
export type TableRowHeadProps = React.ComponentProps<'th'>;

function TableContainer(rawProps: TableContainerProps) {
  const rawClassName = safeReadOwnProp(rawProps, 'className');
  const rawTabIndex = safeReadOwnProp(rawProps, 'tabIndex');
  const rawRole = safeReadOwnProp(rawProps, 'role');
  const rawStacked = safeReadOwnProp(rawProps, 'stacked');
  const rawRef = safeReadOwnProp(rawProps, 'ref');
  const safeProps = collectSafeTableProps(
    rawProps as Record<string, unknown>,
    CONTROLLED_TABLE_CONTAINER_PROP_KEYS,
    CANONICAL_TABLE_CONTAINER_PROP_KEYS,
    OMITTED_TABLE_CONTAINER_CANONICAL_KEYS
  );

  const resolvedStacked = resolveTableStacked(rawStacked);
  const resolvedTabIndex = resolveTableTabIndex(rawTabIndex);
  const resolvedRole = resolveTableRole(rawRole);
  const ref = sanitizeTableRef<HTMLDivElement>(rawRef);
  const resolvedClassName = cn(
    styles.container,
    !resolvedStacked && scrollStyles.scrollFadeX,
    resolvedStacked && styles.stacked,
    resolveTableClassName(rawClassName)
  );

  // Controlled props (ref, data-slot, tabIndex, role, className) are placed
  // ahead of {...safeProps} to preserve byte-identical SSR attribute ordering;
  // collectSafeTableProps guarantees safeProps never carries controlled,
  // non-canonical, or prototype keys.
  return (
    <div
      ref={ref}
      data-slot="table-container"
      tabIndex={resolvedTabIndex}
      role={resolvedRole}
      className={resolvedClassName}
      {...safeProps}
    />
  );
}

function Table(rawProps: TableProps) {
  const rawClassName = safeReadOwnProp(rawProps, 'className');
  const rawRef = safeReadOwnProp(rawProps, 'ref');
  const safeProps = collectSafeTableProps(
    rawProps as Record<string, unknown>,
    CONTROLLED_TABLE_ELEMENT_PROP_KEYS,
    CANONICAL_TABLE_ELEMENT_PROP_KEYS,
    OMITTED_TABLE_ELEMENT_CANONICAL_KEYS
  );

  const ref = sanitizeTableRef<HTMLTableElement>(rawRef);
  const resolvedClassName = cn(
    styles.table,
    resolveTableClassName(rawClassName)
  );

  return (
    <table
      ref={ref}
      data-slot="table"
      className={resolvedClassName}
      {...safeProps}
    />
  );
}

function TableCaption(rawProps: TableCaptionProps) {
  const rawClassName = safeReadOwnProp(rawProps, 'className');
  const rawRef = safeReadOwnProp(rawProps, 'ref');
  const safeProps = collectSafeTableProps(
    rawProps as Record<string, unknown>,
    CONTROLLED_TABLE_ELEMENT_PROP_KEYS,
    CANONICAL_TABLE_ELEMENT_PROP_KEYS,
    OMITTED_TABLE_ELEMENT_CANONICAL_KEYS
  );

  const ref = sanitizeTableRef<HTMLTableCaptionElement>(rawRef);
  const resolvedClassName = cn(
    styles.caption,
    resolveTableClassName(rawClassName)
  );

  return (
    <caption
      ref={ref}
      data-slot="table-caption"
      className={resolvedClassName}
      {...safeProps}
    />
  );
}

function TableHeader(rawProps: TableHeaderProps) {
  const rawClassName = safeReadOwnProp(rawProps, 'className');
  const rawRef = safeReadOwnProp(rawProps, 'ref');
  const safeProps = collectSafeTableProps(
    rawProps as Record<string, unknown>,
    CONTROLLED_TABLE_ELEMENT_PROP_KEYS,
    CANONICAL_TABLE_ELEMENT_PROP_KEYS,
    OMITTED_TABLE_ELEMENT_CANONICAL_KEYS
  );

  const ref = sanitizeTableRef<HTMLTableSectionElement>(rawRef);
  const resolvedClassName = cn(
    styles.header,
    resolveTableClassName(rawClassName)
  );

  return (
    <thead
      ref={ref}
      data-slot="table-header"
      className={resolvedClassName}
      {...safeProps}
    />
  );
}

function TableBody(rawProps: TableBodyProps) {
  const rawClassName = safeReadOwnProp(rawProps, 'className');
  const rawRef = safeReadOwnProp(rawProps, 'ref');
  const safeProps = collectSafeTableProps(
    rawProps as Record<string, unknown>,
    CONTROLLED_TABLE_ELEMENT_PROP_KEYS,
    CANONICAL_TABLE_ELEMENT_PROP_KEYS,
    OMITTED_TABLE_ELEMENT_CANONICAL_KEYS
  );

  const ref = sanitizeTableRef<HTMLTableSectionElement>(rawRef);
  const resolvedClassName = cn(
    styles.body,
    resolveTableClassName(rawClassName)
  );

  return (
    <tbody
      ref={ref}
      data-slot="table-body"
      className={resolvedClassName}
      {...safeProps}
    />
  );
}

function TableRow(rawProps: TableRowProps) {
  const rawClassName = safeReadOwnProp(rawProps, 'className');
  const rawRef = safeReadOwnProp(rawProps, 'ref');
  const safeProps = collectSafeTableProps(
    rawProps as Record<string, unknown>,
    CONTROLLED_TABLE_ELEMENT_PROP_KEYS,
    CANONICAL_TABLE_ELEMENT_PROP_KEYS,
    OMITTED_TABLE_ELEMENT_CANONICAL_KEYS
  );

  const ref = sanitizeTableRef<HTMLTableRowElement>(rawRef);
  const resolvedClassName = cn(styles.row, resolveTableClassName(rawClassName));

  return (
    <tr
      ref={ref}
      data-slot="table-row"
      className={resolvedClassName}
      {...safeProps}
    />
  );
}

function TableHead(rawProps: TableHeadProps) {
  const rawClassName = safeReadOwnProp(rawProps, 'className');
  const rawScope = safeReadOwnProp(rawProps, 'scope');
  const rawRef = safeReadOwnProp(rawProps, 'ref');
  const safeProps = collectSafeTableProps(
    rawProps as Record<string, unknown>,
    CONTROLLED_TABLE_HEAD_PROP_KEYS,
    CANONICAL_TABLE_HEAD_PROP_KEYS,
    OMITTED_TABLE_HEAD_CANONICAL_KEYS
  );

  const resolvedScope = resolveTableScope(rawScope, 'col');
  const ref = sanitizeTableRef<HTMLTableCellElement>(rawRef);
  const resolvedClassName = cn(
    styles.head,
    resolveTableClassName(rawClassName)
  );

  return (
    <th
      ref={ref}
      data-slot="table-head"
      scope={resolvedScope}
      className={resolvedClassName}
      {...safeProps}
    />
  );
}

function TableCell(rawProps: TableCellProps) {
  const rawClassName = safeReadOwnProp(rawProps, 'className');
  const rawRef = safeReadOwnProp(rawProps, 'ref');
  const safeProps = collectSafeTableProps(
    rawProps as Record<string, unknown>,
    CONTROLLED_TABLE_ELEMENT_PROP_KEYS,
    CANONICAL_TABLE_ELEMENT_PROP_KEYS,
    OMITTED_TABLE_ELEMENT_CANONICAL_KEYS
  );

  const ref = sanitizeTableRef<HTMLTableCellElement>(rawRef);
  const resolvedClassName = cn(
    styles.cell,
    resolveTableClassName(rawClassName)
  );

  return (
    <td
      ref={ref}
      data-slot="table-cell"
      className={resolvedClassName}
      {...safeProps}
    />
  );
}

function TableRowHead(rawProps: TableRowHeadProps) {
  const rawClassName = safeReadOwnProp(rawProps, 'className');
  const rawScope = safeReadOwnProp(rawProps, 'scope');
  const rawRef = safeReadOwnProp(rawProps, 'ref');
  const safeProps = collectSafeTableProps(
    rawProps as Record<string, unknown>,
    CONTROLLED_TABLE_HEAD_PROP_KEYS,
    CANONICAL_TABLE_HEAD_PROP_KEYS,
    OMITTED_TABLE_HEAD_CANONICAL_KEYS
  );

  const resolvedScope = resolveTableScope(rawScope, 'row');
  const ref = sanitizeTableRef<HTMLTableCellElement>(rawRef);
  const resolvedClassName = cn(
    styles.rowHead,
    resolveTableClassName(rawClassName)
  );

  return (
    <th
      ref={ref}
      data-slot="table-row-head"
      scope={resolvedScope}
      className={resolvedClassName}
      {...safeProps}
    />
  );
}

export {
  TableContainer,
  Table,
  TableCaption,
  TableHeader,
  TableBody,
  TableRow,
  TableHead,
  TableCell,
  TableRowHead,
};
