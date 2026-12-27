import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableContainer,
  TableHead,
  TableHeader,
  TableRow,
  TableRowHead,
  omitControlledTableContainerProps,
  omitControlledTableHeadProps,
  omitControlledTableProps,
  resolveTableClassName,
  resolveTableRole,
  resolveTableScope,
  resolveTableStacked,
  resolveTableTabIndex,
  sanitizeTableRef,
  type TableBodyProps,
  type TableCaptionProps,
  type TableCellProps,
  type TableContainerProps,
  type TableHeadProps,
  type TableHeaderProps,
  type TableProps,
  type TableRowHeadProps,
  type TableRowProps,
  type TableScope,
} from '../table';
import scrollStyles from '@/components/elementary/scroll-affordance.module.css';
import styles from '../table.module.css';

const HERE = dirname(fileURLToPath(import.meta.url));
const TABLE_PATH = join(HERE, '..', 'table.tsx');
const TEST_PATH = fileURLToPath(import.meta.url);
const STACKED_CLASS = styles.stacked ?? '';
const SCROLL_FADE_X_CLASS = scrollStyles.scrollFadeX ?? '';

// Compile-time type guards: React 19 ref forwarding and standard props remain
// intact across all 9 exported components.
type AssertTrue<T extends true> = T;
type _TableContainerHasRef = AssertTrue<
  'ref' extends keyof TableContainerProps ? true : false
>;
type _TableContainerHasStacked = AssertTrue<
  'stacked' extends keyof TableContainerProps ? true : false
>;
type _TableHasRef = AssertTrue<'ref' extends keyof TableProps ? true : false>;
type _TableCaptionHasRef = AssertTrue<
  'ref' extends keyof TableCaptionProps ? true : false
>;
type _TableHeaderHasRef = AssertTrue<
  'ref' extends keyof TableHeaderProps ? true : false
>;
type _TableBodyHasRef = AssertTrue<
  'ref' extends keyof TableBodyProps ? true : false
>;
type _TableRowHasRef = AssertTrue<
  'ref' extends keyof TableRowProps ? true : false
>;
type _TableHeadHasRef = AssertTrue<
  'ref' extends keyof TableHeadProps ? true : false
>;
type _TableCellHasRef = AssertTrue<
  'ref' extends keyof TableCellProps ? true : false
>;
type _TableRowHeadHasRef = AssertTrue<
  'ref' extends keyof TableRowHeadProps ? true : false
>;
type _TableScopeExact = AssertTrue<
  TableScope extends 'col' | 'row' | 'colgroup' | 'rowgroup' ? true : false
>;

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

type TableComponentEntry = {
  readonly name: string;
  readonly component: (props: Record<string, unknown>) => React.ReactElement;
  readonly tag:
    'div' | 'table' | 'caption' | 'thead' | 'tbody' | 'tr' | 'th' | 'td';
  readonly expectedSlot: string;
  readonly defaultScope?: 'col' | 'row';
};

const ALL_COMPONENTS: readonly TableComponentEntry[] = [
  {
    name: 'TableContainer',
    component: TableContainer as unknown as (
      props: Record<string, unknown>
    ) => React.ReactElement,
    tag: 'div',
    expectedSlot: 'table-container',
  },
  {
    name: 'Table',
    component: Table as unknown as (
      props: Record<string, unknown>
    ) => React.ReactElement,
    tag: 'table',
    expectedSlot: 'table',
  },
  {
    name: 'TableCaption',
    component: TableCaption as unknown as (
      props: Record<string, unknown>
    ) => React.ReactElement,
    tag: 'caption',
    expectedSlot: 'table-caption',
  },
  {
    name: 'TableHeader',
    component: TableHeader as unknown as (
      props: Record<string, unknown>
    ) => React.ReactElement,
    tag: 'thead',
    expectedSlot: 'table-header',
  },
  {
    name: 'TableBody',
    component: TableBody as unknown as (
      props: Record<string, unknown>
    ) => React.ReactElement,
    tag: 'tbody',
    expectedSlot: 'table-body',
  },
  {
    name: 'TableRow',
    component: TableRow as unknown as (
      props: Record<string, unknown>
    ) => React.ReactElement,
    tag: 'tr',
    expectedSlot: 'table-row',
  },
  {
    name: 'TableHead',
    component: TableHead as unknown as (
      props: Record<string, unknown>
    ) => React.ReactElement,
    tag: 'th',
    expectedSlot: 'table-head',
    defaultScope: 'col',
  },
  {
    name: 'TableCell',
    component: TableCell as unknown as (
      props: Record<string, unknown>
    ) => React.ReactElement,
    tag: 'td',
    expectedSlot: 'table-cell',
  },
  {
    name: 'TableRowHead',
    component: TableRowHead as unknown as (
      props: Record<string, unknown>
    ) => React.ReactElement,
    tag: 'th',
    expectedSlot: 'table-row-head',
    defaultScope: 'row',
  },
];

describe('Table primitives Wave 187 hardening (DOS/Rate#5886)', () => {
  describe('static source hygiene, RSC invariants, and attribute ordering', () => {
    it('keeps table.tsx and tests free of em/en-dashes, hex literals, 10-point strings, client directives, and hooks', () => {
      const tenScaleRe = new RegExp(`/${'10'}`);
      for (const filePath of [TABLE_PATH, TEST_PATH]) {
        const src = readFileSync(filePath, 'utf8');
        assert.equal(
          /[\u2013\u2014]|&[mn]dash;/i.test(src),
          false,
          `${filePath} must contain zero Unicode em-dashes, en-dashes, or HTML dash entities`
        );
        assert.equal(
          tenScaleRe.test(src),
          false,
          `${filePath} must contain zero 10-point rating strings`
        );
      }

      const tableSrc = readFileSync(TABLE_PATH, 'utf8');
      const tableCode = stripComments(tableSrc);

      assert.doesNotMatch(
        tableCode,
        /#[0-9a-f]{3,8}/i,
        'table.tsx must contain zero hardcoded hex colors'
      );
      assert.doesNotMatch(
        tableSrc,
        /['"]use client['"]/,
        'table.tsx must stay strictly server-compatible without a use client directive'
      );
      assert.doesNotMatch(
        tableSrc,
        /\bReact\.use[A-Z]\w*|\buse(?:State|Effect|LayoutEffect|Ref|Memo|Callback|Context|Reducer|Id|Transition|DeferredValue|SyncExternalStore|InsertionEffect|ImperativeHandle)\s*\(/,
        'table.tsx must not invoke React hooks'
      );
      assert.match(
        tableCode,
        /FORBIDDEN_TABLE_PROP_KEYS\s*=\s*new Set<string>\(\[[\s\S]*?'__proto__'[\s\S]*?'constructor'[\s\S]*?'prototype'[\s\S]*?\]\)/,
        'table.tsx must declare FORBIDDEN_TABLE_PROP_KEYS for __proto__, constructor, and prototype'
      );
      assert.doesNotMatch(
        tableCode,
        /Object\.defineProperty\(next,\s*key,/,
        'table.tsx must strip __proto__ instead of forwarding it via Object.defineProperty'
      );
    });

    it('preserves exact JSX attribute order across all 9 exported components', () => {
      const tableSrc = readFileSync(TABLE_PATH, 'utf8');

      // TableContainer: ref, data-slot, tabIndex, role, className, {...safeProps}
      {
        const start = tableSrc.indexOf('function TableContainer(');
        assert.ok(start !== -1);
        const end = tableSrc.indexOf('\n}', start);
        const body = tableSrc.slice(start, end);
        const jsxStart = body.indexOf('<div');
        const jsxEnd = body.indexOf('/>', jsxStart);
        const jsx = body.slice(jsxStart, jsxEnd);
        const refIdx = jsx.indexOf('ref={ref}');
        const slotIdx = jsx.indexOf('data-slot="table-container"');
        const tabIdx = jsx.indexOf('tabIndex={resolvedTabIndex}');
        const roleIdx = jsx.indexOf('role={resolvedRole}');
        const classIdx = jsx.indexOf('className={resolvedClassName}');
        const spreadIdx = jsx.indexOf('{...safeProps}');
        assert.ok(
          refIdx !== -1 &&
            slotIdx > refIdx &&
            tabIdx > slotIdx &&
            roleIdx > tabIdx &&
            classIdx > roleIdx &&
            spreadIdx > classIdx,
          'TableContainer must emit ref, data-slot, tabIndex, role, className, and {...safeProps} in exact order'
        );
      }

      // TableHead & TableRowHead: ref, data-slot, scope, className, {...safeProps}
      for (const [fnName, slotValue] of [
        ['TableHead', 'table-head'],
        ['TableRowHead', 'table-row-head'],
      ] as const) {
        const start = tableSrc.indexOf(`function ${fnName}(`);
        assert.ok(start !== -1);
        const end = tableSrc.indexOf('\n}', start);
        const body = tableSrc.slice(start, end);
        const jsxStart = body.indexOf('<th');
        const jsxEnd = body.indexOf('/>', jsxStart);
        const jsx = body.slice(jsxStart, jsxEnd);
        const refIdx = jsx.indexOf('ref={ref}');
        const slotIdx = jsx.indexOf(`data-slot="${slotValue}"`);
        const scopeIdx = jsx.indexOf('scope={resolvedScope}');
        const classIdx = jsx.indexOf('className={resolvedClassName}');
        const spreadIdx = jsx.indexOf('{...safeProps}');
        assert.ok(
          refIdx !== -1 &&
            slotIdx > refIdx &&
            scopeIdx > slotIdx &&
            classIdx > scopeIdx &&
            spreadIdx > classIdx,
          `${fnName} must emit ref, data-slot="${slotValue}", scope, className, and {...safeProps} in exact order`
        );
      }

      // Remaining 6 components: ref, data-slot, className, {...safeProps}
      for (const [fnName, tag, slotValue] of [
        ['Table', 'table', 'table'],
        ['TableCaption', 'caption', 'table-caption'],
        ['TableHeader', 'thead', 'table-header'],
        ['TableBody', 'tbody', 'table-body'],
        ['TableRow', 'tr', 'table-row'],
        ['TableCell', 'td', 'table-cell'],
      ] as const) {
        const start = tableSrc.indexOf(`function ${fnName}(`);
        assert.ok(start !== -1);
        const end = tableSrc.indexOf('\n}', start);
        const body = tableSrc.slice(start, end);
        const jsxStart = body.indexOf(`<${tag}`);
        const jsxEnd = body.indexOf('/>', jsxStart);
        const jsx = body.slice(jsxStart, jsxEnd);
        const refIdx = jsx.indexOf('ref={ref}');
        const slotIdx = jsx.indexOf(`data-slot="${slotValue}"`);
        const classIdx = jsx.indexOf('className={resolvedClassName}');
        const spreadIdx = jsx.indexOf('{...safeProps}');
        assert.ok(
          refIdx !== -1 &&
            slotIdx > refIdx &&
            classIdx > slotIdx &&
            spreadIdx > classIdx,
          `${fnName} must emit ref, data-slot="${slotValue}", className, and {...safeProps} in exact order`
        );
      }
    });
  });

  describe('prototype pollution, controlled attribute stripping, and throwing getters', () => {
    it('strips prototype keys, data-slot/class, and non-canonical case collisions without mutating caller input', () => {
      const parsed = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof","DATA-SLOT":"SPOOF","Data-Slot":"Spoof","class":"spoof-cls","CLASS":"SPOOF-CLS","CLASSNAME":"bad-cn","classname":"bad-cn2","ClassName":"bad-cn3","className":"kept-cn","REF":"bad-ref","Ref":"bad-ref2","TABINDEX":9,"tabindex":8,"TabIndex":7,"tabIndex":-1,"ROLE":"alert","Role":"dialog","role":"group","STACKED":true,"Stacked":true,"stacked":true,"SCOPE":"row","Scope":"colgroup","scope":"colgroup","id":"kept-id","data-testid":"kept-testid","aria-label":"Summary"}'
      ) as Record<string, unknown>;

      const safeContainer = omitControlledTableContainerProps(parsed);
      assert.equal(Object.getPrototypeOf(safeContainer), Object.prototype);
      assert.equal(
        (safeContainer as { polluted?: unknown }).polluted,
        undefined
      );
      for (const stripped of [
        '__proto__',
        'constructor',
        'prototype',
        'data-slot',
        'DATA-SLOT',
        'Data-Slot',
        'class',
        'CLASS',
        'CLASSNAME',
        'classname',
        'ClassName',
        'REF',
        'Ref',
        'TABINDEX',
        'tabindex',
        'TabIndex',
        'ROLE',
        'Role',
        'STACKED',
        'Stacked',
        'SCOPE',
        'Scope',
        'scope',
      ]) {
        assert.equal(
          Object.hasOwn(safeContainer, stripped),
          false,
          `omitControlledTableContainerProps must strip ${stripped}`
        );
      }
      assert.equal(safeContainer.className, 'kept-cn');
      assert.equal(safeContainer.tabIndex, -1);
      assert.equal(safeContainer.role, 'group');
      assert.equal(safeContainer.stacked, true);
      assert.equal(safeContainer.id, 'kept-id');
      assert.equal(safeContainer['data-testid'], 'kept-testid');
      assert.equal(safeContainer['aria-label'], 'Summary');

      const safeHead = omitControlledTableHeadProps(parsed);
      assert.equal(Object.getPrototypeOf(safeHead), Object.prototype);
      for (const stripped of [
        '__proto__',
        'constructor',
        'prototype',
        'data-slot',
        'DATA-SLOT',
        'class',
        'CLASS',
        'CLASSNAME',
        'REF',
        'TABINDEX',
        'ROLE',
        'STACKED',
        'stacked',
        'SCOPE',
        'Scope',
      ]) {
        assert.equal(
          Object.hasOwn(safeHead, stripped),
          false,
          `omitControlledTableHeadProps must strip ${stripped}`
        );
      }
      assert.equal(safeHead.className, 'kept-cn');
      assert.equal(safeHead.scope, 'colgroup');
      assert.equal(safeHead.tabIndex, -1);
      assert.equal(safeHead.role, 'group');
      assert.equal(safeHead.id, 'kept-id');

      const safeElem = omitControlledTableProps(parsed);
      assert.equal(Object.getPrototypeOf(safeElem), Object.prototype);
      for (const stripped of [
        '__proto__',
        'constructor',
        'prototype',
        'data-slot',
        'DATA-SLOT',
        'class',
        'CLASS',
        'CLASSNAME',
        'REF',
        'TABINDEX',
        'ROLE',
        'STACKED',
        'stacked',
        'SCOPE',
        'scope',
      ]) {
        assert.equal(
          Object.hasOwn(safeElem, stripped),
          false,
          `omitControlledTableProps must strip ${stripped}`
        );
      }
      assert.equal(safeElem.className, 'kept-cn');
      assert.equal(safeElem.tabIndex, -1);
      assert.equal(safeElem.role, 'group');
      assert.equal(safeElem.id, 'kept-id');

      // Caller input must remain untouched.
      assert.equal(Object.hasOwn(parsed, '__proto__'), true);
      assert.deepEqual(parsed['__proto__'], { polluted: true });
      assert.equal(parsed['data-slot'], 'spoof');
      assert.equal(parsed.SCOPE, 'row');
      assert.equal(parsed.STACKED, true);
    });

    it('filters skipped keys before invoking getters and tolerates throwing getters, symbol keys, non-plain inputs, and revoked proxies across all 9 components', () => {
      const invoked: string[] = [];
      const hostile = Object.create(null) as Record<string | symbol, unknown>;
      hostile.id = 'safe-node';

      const throwingSymbol = Symbol('boom');
      Object.defineProperty(hostile, throwingSymbol, {
        enumerable: true,
        get() {
          throw new Error('symbol getter must not be invoked');
        },
      });

      for (const skippedKey of [
        '__proto__',
        'constructor',
        'prototype',
        'data-slot',
        'DATA-SLOT',
        'Data-Slot',
        'class',
        'CLASS',
        'CLASSNAME',
        'classname',
        'REF',
        'Ref',
        'TABINDEX',
        'tabindex',
        'ROLE',
        'Role',
        'STACKED',
        'Stacked',
        'SCOPE',
        'Scope',
      ]) {
        Object.defineProperty(hostile, skippedKey, {
          enumerable: true,
          get() {
            invoked.push(skippedKey);
            throw new Error(`must not read skipped key: ${skippedKey}`);
          },
        });
      }

      for (const throwingKey of [
        'explosiveSibling',
        'className',
        'ref',
        'tabIndex',
        'role',
        'stacked',
        'scope',
      ]) {
        Object.defineProperty(hostile, throwingKey, {
          enumerable: true,
          get() {
            throw new Error(`throwing getter on ${throwingKey}`);
          },
        });
      }

      assert.deepEqual(
        omitControlledTableContainerProps(hostile as Record<string, unknown>),
        { id: 'safe-node' }
      );
      assert.deepEqual(
        omitControlledTableHeadProps(hostile as Record<string, unknown>),
        { id: 'safe-node' }
      );
      assert.deepEqual(
        omitControlledTableProps(hostile as Record<string, unknown>),
        { id: 'safe-node' }
      );
      assert.deepEqual(
        invoked,
        [],
        'skipped prototype, controlled, and non-canonical keys must be filtered before reading props[key]'
      );

      const revoked = makeRevokedProxy({
        id: 'ok',
        role: 'alert',
        scope: 'row',
      });

      for (const helper of [
        omitControlledTableContainerProps,
        omitControlledTableHeadProps,
        omitControlledTableProps,
      ]) {
        for (const bad of [
          null,
          undefined,
          [],
          'bad',
          42,
          true,
          Symbol('p'),
          new Date(),
          new Map([['a', 1]]),
          revoked,
        ]) {
          assert.deepEqual(
            helper(bad as unknown as Record<string, unknown>),
            {}
          );
        }
      }

      for (const entry of ALL_COMPONENTS) {
        const hostileHtml = renderToStaticMarkup(
          entry.component(hostile as Record<string, unknown>)
        );
        assert.match(
          hostileHtml,
          new RegExp(`^<${entry.tag}\\b`),
          `${entry.name} must render <${entry.tag}> on hostile throwing-getter input`
        );
        assert.match(hostileHtml, /\bid="safe-node"/);
        assert.match(
          hostileHtml,
          new RegExp(`\\bdata-slot="${entry.expectedSlot}"`)
        );
        if (entry.defaultScope) {
          assert.match(
            hostileHtml,
            new RegExp(`\\bscope="${entry.defaultScope}"`)
          );
        }
        if (entry.name === 'TableContainer') {
          assert.match(hostileHtml, /\btabindex="0"/i);
          assert.match(hostileHtml, /\brole="region"/);
        }

        for (const badProps of [
          null,
          undefined,
          [],
          'bad',
          42,
          true,
          new Date(),
          new Map(),
          revoked,
        ]) {
          const html = renderToStaticMarkup(
            entry.component(badProps as unknown as Record<string, unknown>)
          );
          assert.match(
            html,
            new RegExp(`^<${entry.tag}\\b`),
            `${entry.name} must survive non-plain rawProps`
          );
          assert.match(
            html,
            new RegExp(`\\bdata-slot="${entry.expectedSlot}"`)
          );
        }
      }

      assert.deepEqual(
        invoked,
        [],
        'rendering all 9 components must never invoke skipped-key getters'
      );
    });

    it('reads controlled props from own properties only, ignores inherited prototype props, and evaluates canonical getters at most once', () => {
      const inheritedRef = React.createRef<HTMLDivElement>();
      const inheritedContainer = Object.create({
        className: 'inherited-cls',
        tabIndex: -1,
        role: 'alert',
        stacked: true,
        ref: inheritedRef,
        id: 'inherited-id',
      }) as TableContainerProps;

      const containerEl = TableContainer(inheritedContainer);
      assert.equal((containerEl.props as { ref?: unknown }).ref, undefined);
      const containerHtml = renderToStaticMarkup(containerEl);
      assert.match(containerHtml, /\btabindex="0"/i);
      assert.match(containerHtml, /\brole="region"/);
      assert.doesNotMatch(containerHtml, /inherited-cls|inherited-id/);
      assert.ok(STACKED_CLASS.length > 0);
      assert.equal(containerHtml.includes(STACKED_CLASS), false);

      // Canonical getters on TableContainer must each evaluate exactly once.
      const containerCalls = {
        className: 0,
        tabIndex: 0,
        role: 0,
        stacked: 0,
        ref: 0,
      };
      const containerRef = React.createRef<HTMLDivElement>();
      const containerGetterProps: Record<string, unknown> = { id: 'once-c' };
      Object.defineProperty(containerGetterProps, 'className', {
        enumerable: true,
        get() {
          containerCalls.className += 1;
          return 'mt-2';
        },
      });
      Object.defineProperty(containerGetterProps, 'tabIndex', {
        enumerable: true,
        get() {
          containerCalls.tabIndex += 1;
          return -1;
        },
      });
      Object.defineProperty(containerGetterProps, 'role', {
        enumerable: true,
        get() {
          containerCalls.role += 1;
          return 'group';
        },
      });
      Object.defineProperty(containerGetterProps, 'stacked', {
        enumerable: true,
        get() {
          containerCalls.stacked += 1;
          return true;
        },
      });
      Object.defineProperty(containerGetterProps, 'ref', {
        enumerable: true,
        get() {
          containerCalls.ref += 1;
          return containerRef;
        },
      });

      const onceContainer = TableContainer(
        containerGetterProps as unknown as TableContainerProps
      );
      assert.deepEqual(containerCalls, {
        className: 1,
        tabIndex: 1,
        role: 1,
        stacked: 1,
        ref: 1,
      });
      assert.equal(
        (onceContainer.props as { ref?: unknown }).ref,
        containerRef
      );

      // Canonical getters on TableHead must each evaluate exactly once.
      const headCalls = { className: 0, scope: 0, ref: 0 };
      const headRef = React.createRef<HTMLTableCellElement>();
      const headGetterProps: Record<string, unknown> = { id: 'once-h' };
      Object.defineProperty(headGetterProps, 'className', {
        enumerable: true,
        get() {
          headCalls.className += 1;
          return 'px-2';
        },
      });
      Object.defineProperty(headGetterProps, 'scope', {
        enumerable: true,
        get() {
          headCalls.scope += 1;
          return 'colgroup';
        },
      });
      Object.defineProperty(headGetterProps, 'ref', {
        enumerable: true,
        get() {
          headCalls.ref += 1;
          return headRef;
        },
      });

      const onceHead = TableHead(headGetterProps as unknown as TableHeadProps);
      assert.deepEqual(headCalls, { className: 1, scope: 1, ref: 1 });
      assert.equal((onceHead.props as { ref?: unknown }).ref, headRef);
    });

    it('prevents data-slot overwrites, duplicate class attrs, prototype leaks, and stacked/scope leaks during SSR across all 9 components', () => {
      for (const entry of ALL_COMPONENTS) {
        const hostile = JSON.parse(
          '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof","DATA-SLOT":"SPOOF","class":"spoof-cls","CLASS":"SPOOF-CLS","CLASSNAME":"bad-cn","REF":"bad-ref","TABINDEX":9,"ROLE":"alert","STACKED":true,"stacked":true,"SCOPE":"rowgroup","scope":"bad-scope","id":"el-1"}'
        ) as Record<string, unknown>;

        const html = renderToStaticMarkup(entry.component(hostile));
        assert.match(html, new RegExp(`^<${entry.tag}\\b`));
        assert.match(html, /\bid="el-1"/);
        assert.match(html, new RegExp(`\\bdata-slot="${entry.expectedSlot}"`));
        assert.equal(
          (html.match(/\bclass="/g) ?? []).length,
          1,
          `${entry.name} must emit exactly one class attribute`
        );
        assert.doesNotMatch(
          html,
          /spoof|SPOOF|bad-cn|bad-ref|bad-scope|polluted|constructor=|prototype=|\bstacked=|\bSTACKED=|\bCLASSNAME=|\bREF=|\bTABINDEX=|\bROLE=|\bSCOPE=|tabindex="9"|role="alert"/,
          `${entry.name} must strip hostile attributes and prototype keys`
        );
        if (entry.name === 'TableContainer') {
          assert.match(html, /\btabindex="0"/);
          assert.match(html, /\brole="region"/);
        } else {
          assert.doesNotMatch(
            html,
            /\btabindex=|\brole=/i,
            `${entry.name} must not emit non-canonical TABINDEX or ROLE`
          );
        }
        if (entry.defaultScope) {
          assert.match(
            html,
            new RegExp(`\\bscope="${entry.defaultScope}"`),
            `${entry.name} must fall back to default scope="${entry.defaultScope}"`
          );
        } else {
          assert.doesNotMatch(
            html,
            /\bscope=/i,
            `${entry.name} must never emit scope attribute`
          );
        }
      }
    });
  });

  describe('strict controlled prop validators', () => {
    it('resolveTableClassName accepts only strings', () => {
      assert.equal(resolveTableClassName('px-2'), 'px-2');
      assert.equal(resolveTableClassName(''), '');
      for (const bad of [
        null,
        undefined,
        123,
        true,
        false,
        Symbol('cls'),
        ['a'],
        { a: true },
        makeRevokedProxy({ a: true }),
      ]) {
        assert.equal(resolveTableClassName(bad), undefined);
      }
    });

    it('resolveTableStacked accepts only strict boolean true', () => {
      assert.equal(resolveTableStacked(true), true);
      for (const bad of [
        false,
        null,
        undefined,
        'true',
        '1',
        1,
        {},
        [],
        new Boolean(true),
      ]) {
        assert.equal(resolveTableStacked(bad), false);
      }

      assert.ok(STACKED_CLASS.length > 0 && SCROLL_FADE_X_CLASS.length > 0);
      const stackedHtml = renderToStaticMarkup(
        React.createElement(TableContainer, { stacked: true })
      );
      assert.ok(stackedHtml.includes(STACKED_CLASS));
      assert.equal(stackedHtml.includes(SCROLL_FADE_X_CLASS), false);
      assert.doesNotMatch(stackedHtml, /\bstacked=/i);

      const coercedHtml = renderToStaticMarkup(
        React.createElement(TableContainer, {
          stacked: 'true' as unknown as boolean,
        })
      );
      assert.equal(coercedHtml.includes(STACKED_CLASS), false);
      assert.ok(coercedHtml.includes(SCROLL_FADE_X_CLASS));
    });

    it('resolveTableTabIndex accepts only finite safe integers and defaults to 0', () => {
      assert.equal(resolveTableTabIndex(0), 0);
      assert.equal(Object.is(resolveTableTabIndex(-0), 0), true);
      assert.equal(resolveTableTabIndex(-1), -1);
      assert.equal(resolveTableTabIndex(3), 3);
      assert.equal(
        resolveTableTabIndex(Number.MAX_SAFE_INTEGER),
        Number.MAX_SAFE_INTEGER
      );
      assert.equal(
        resolveTableTabIndex(Number.MIN_SAFE_INTEGER),
        Number.MIN_SAFE_INTEGER
      );

      for (const bad of [
        undefined,
        null,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        1.5,
        -0.5,
        Number.MAX_SAFE_INTEGER + 1,
        Number.MIN_SAFE_INTEGER - 1,
        '0',
        '-1',
        true,
        false,
        {},
        [],
        BigInt(0),
      ]) {
        assert.equal(
          resolveTableTabIndex(bad),
          0,
          `resolveTableTabIndex must fall back to 0 for ${String(bad)}`
        );
      }

      assert.match(
        renderToStaticMarkup(
          React.createElement(TableContainer, { tabIndex: -1 })
        ),
        /\btabindex="-1"/i
      );
      assert.match(
        renderToStaticMarkup(
          React.createElement(TableContainer, {
            tabIndex: Number.NaN,
          })
        ),
        /\btabindex="0"/i
      );
    });

    it('resolveTableRole accepts non-empty trimmed strings without control chars or lone surrogates and defaults to region', () => {
      assert.equal(resolveTableRole('region'), 'region');
      assert.equal(resolveTableRole('group'), 'group');
      assert.equal(resolveTableRole('  presentation  '), 'presentation');
      assert.equal(resolveTableRole('grid'), 'grid');

      for (const bad of [
        undefined,
        null,
        '',
        '   ',
        '\tregion',
        'region\n',
        'region\r\n',
        'reg\u0000ion',
        'reg\u0007ion',
        'reg\u001fion',
        'reg\u007fion',
        'reg\u0080ion',
        'reg\u0085ion',
        'reg\u009fion',
        '\uD800',
        'bad\uD800role',
        '\uDC00',
        'bad\uDFFFrole',
        '\uDC00\uD800',
        123,
        true,
        {},
        [],
        Symbol('role'),
      ]) {
        assert.equal(
          resolveTableRole(bad),
          'region',
          `resolveTableRole must fall back to region for hostile/invalid input`
        );
      }

      assert.match(
        renderToStaticMarkup(
          React.createElement(TableContainer, { role: '  group  ' })
        ),
        /\brole="group"/
      );
      assert.match(
        renderToStaticMarkup(
          React.createElement(TableContainer, { role: 'bad\u0000role' })
        ),
        /\brole="region"/
      );
    });

    it('resolveTableScope enforces the HTML th scope allowlist with component-specific defaults', () => {
      for (const valid of ['col', 'row', 'colgroup', 'rowgroup'] as const) {
        assert.equal(resolveTableScope(valid, 'col'), valid);
        assert.equal(resolveTableScope(valid, 'row'), valid);
      }

      for (const bad of [
        undefined,
        null,
        '',
        'COL',
        'Row',
        ' col ',
        'toString',
        'constructor',
        '__proto__',
        'valueOf',
        'invalid',
        123,
        true,
        {},
        [],
      ]) {
        assert.equal(resolveTableScope(bad), 'col');
        assert.equal(resolveTableScope(bad, 'col'), 'col');
        assert.equal(resolveTableScope(bad, 'row'), 'row');
      }

      // Invalid fallback itself falls back safely to 'col'.
      assert.equal(
        resolveTableScope('invalid', 'invalid' as unknown as TableScope),
        'col'
      );

      assert.match(
        renderToStaticMarkup(
          React.createElement(TableHead, { scope: 'colgroup' }, 'Group')
        ),
        /\bscope="colgroup"/
      );
      assert.match(
        renderToStaticMarkup(
          React.createElement(TableHead, { scope: 'constructor' }, 'Bad')
        ),
        /\bscope="col"/
      );
      assert.match(
        renderToStaticMarkup(
          React.createElement(TableRowHead, { scope: 'rowgroup' }, 'Rows')
        ),
        /\bscope="rowgroup"/
      );
      assert.match(
        renderToStaticMarkup(
          React.createElement(TableRowHead, { scope: 'constructor' }, 'Bad')
        ),
        /\bscope="row"/
      );
    });
  });

  describe('ref sanitization across all 9 components', () => {
    it('preserves valid callback refs, writable ref objects, and setter-backed frozen refs with identical references', () => {
      const callbackRef: React.RefCallback<HTMLElement> = () => () => {};
      const createRefObj = React.createRef<HTMLElement>();
      const mutableObjRef: React.MutableRefObject<HTMLElement | null> = {
        current: null,
      };
      const sealedObjRef = Object.seal({
        current: null as HTMLElement | null,
      });
      const nullProtoRef = Object.create(null) as {
        current: HTMLElement | null;
      };
      nullProtoRef.current = null;

      let stored: HTMLElement | null = null;
      const frozenSetterRef = Object.freeze(
        Object.defineProperty({}, 'current', {
          get() {
            return stored;
          },
          set(next: HTMLElement | null) {
            stored = next;
          },
        })
      );

      const inheritedWritableRef = Object.create({
        current: null as HTMLElement | null,
      });

      const inheritedSetterProto = Object.defineProperty({}, 'current', {
        set(next: HTMLElement | null) {
          stored = next;
        },
      });
      const frozenInheritedSetterRef = Object.freeze(
        Object.create(inheritedSetterProto)
      );

      const validRefs = [
        callbackRef,
        createRefObj,
        mutableObjRef,
        sealedObjRef,
        nullProtoRef,
        frozenSetterRef,
        inheritedWritableRef,
        frozenInheritedSetterRef,
      ];

      for (const validRef of validRefs) {
        assert.equal(sanitizeTableRef(validRef), validRef);
        for (const entry of ALL_COMPONENTS) {
          const el = entry.component({ ref: validRef });
          assert.equal(
            (el.props as { ref?: unknown }).ref,
            validRef,
            `${entry.name} must forward valid ref unchanged`
          );
        }
      }
    });

    it('drops frozen data, non-writable, getter-only, non-extensible, array, primitive, deep/cyclic-proto, and revoked-proxy refs across all 9 components', () => {
      const frozenRef = Object.freeze({ current: null });
      const nonWritableRef = Object.defineProperty({}, 'current', {
        value: null,
        writable: false,
        configurable: false,
      });
      const getterOnlyRef = Object.defineProperty({}, 'current', {
        get() {
          return null;
        },
      });
      const nonExtensibleInheritedData = Object.preventExtensions(
        Object.create({ current: null })
      );

      let deepProto: object = { current: null };
      for (let i = 0; i < 40; i += 1) {
        deepProto = Object.create(deepProto);
      }

      const cyclicProto: object = new Proxy(
        {},
        {
          getPrototypeOf() {
            return cyclicProto;
          },
        }
      );

      const throwingProxy = new Proxy(
        {},
        {
          getOwnPropertyDescriptor() {
            throw new Error('trap boom');
          },
          isExtensible() {
            throw new Error('trap boom');
          },
          getPrototypeOf() {
            throw new Error('trap boom');
          },
        }
      );

      const invalidRefs: unknown[] = [
        null,
        undefined,
        'legacy-string-ref',
        42,
        true,
        Symbol('ref'),
        [],
        {},
        { foo: 'bar' },
        new Date(),
        frozenRef,
        nonWritableRef,
        getterOnlyRef,
        nonExtensibleInheritedData,
        deepProto,
        cyclicProto,
        makeRevokedProxy({ current: null }),
        makeRevokedProxy(() => {}),
        throwingProxy,
      ];

      for (const badRef of invalidRefs) {
        assert.equal(sanitizeTableRef(badRef), undefined);
        for (const entry of ALL_COMPONENTS) {
          const el = entry.component({ ref: badRef });
          assert.equal(
            (el.props as { ref?: unknown }).ref,
            undefined,
            `${entry.name} must drop invalid ref`
          );
        }
      }
    });
  });

  describe('0-byte SSR HTML preservation and exact attribute ordering on valid inputs', () => {
    it('emits byte-identical compact HTML for a complete table tree', () => {
      const html = renderToStaticMarkup(
        React.createElement(
          TableContainer,
          {
            'aria-labelledby': 'tbl-cap',
            className: 'extra-wrap',
          },
          React.createElement(
            Table,
            { className: 'extra-tbl', id: 't-1' },
            React.createElement(
              TableCaption,
              { id: 'tbl-cap', className: 'sr-only' },
              'Offers'
            ),
            React.createElement(
              TableHeader,
              { id: 'th-grp' },
              React.createElement(
                TableRow,
                { id: 'r-head' },
                React.createElement(TableHead, { className: 'w-1/2' }, 'Store'),
                React.createElement(TableHead, { scope: 'colgroup' }, 'Price')
              )
            ),
            React.createElement(
              TableBody,
              { id: 'tb-grp' },
              React.createElement(
                TableRow,
                { id: 'r-1', tabIndex: 0 },
                React.createElement(TableRowHead, null, 'Shop A'),
                React.createElement(
                  TableCell,
                  {
                    className: 'text-right',
                    ...({ 'data-label': 'Price' } as Record<string, string>),
                  },
                  '10,000,000 VND'
                )
              )
            )
          )
        )
      );

      assert.equal(
        html,
        `<div data-slot="table-container" tabindex="0" role="region" class="${styles.container} ${scrollStyles.scrollFadeX} extra-wrap" aria-labelledby="tbl-cap">` +
          `<table data-slot="table" class="${styles.table} extra-tbl" id="t-1">` +
          `<caption data-slot="table-caption" class="${styles.caption} sr-only" id="tbl-cap">Offers</caption>` +
          `<thead data-slot="table-header" class="${styles.header}" id="th-grp">` +
          `<tr data-slot="table-row" class="${styles.row}" id="r-head">` +
          `<th data-slot="table-head" scope="col" class="${styles.head} w-1/2">Store</th>` +
          `<th data-slot="table-head" scope="colgroup" class="${styles.head}">Price</th>` +
          `</tr>` +
          `</thead>` +
          `<tbody data-slot="table-body" class="${styles.body}" id="tb-grp">` +
          `<tr data-slot="table-row" class="${styles.row}" id="r-1" tabindex="0">` +
          `<th data-slot="table-row-head" scope="row" class="${styles.rowHead}">Shop A</th>` +
          `<td data-slot="table-cell" class="${styles.cell} text-right" data-label="Price">10,000,000 VND</td>` +
          `</tr>` +
          `</tbody>` +
          `</table>` +
          `</div>`
      );
    });
  });
});
