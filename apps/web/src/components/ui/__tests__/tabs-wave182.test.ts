import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  NavTabLink,
  NavTabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  omitControlledNavTabLinkProps,
  omitControlledNavTabsProps,
  omitControlledTabsContentProps,
  omitControlledTabsListProps,
  omitControlledTabsTriggerProps,
  resolveTabsActive,
  resolveTabsTriggerButtonType,
  sanitizeNavTabHref,
  sanitizeTabsTriggerRef,
  type NavTabLinkProps,
  type NavTabsProps,
  type TabsContentProps,
  type TabsListProps,
  type TabsTriggerProps,
} from '../tabs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TABS_PATH = join(HERE, '..', 'tabs.tsx');
const TEST_PATH = fileURLToPath(import.meta.url);

// Compile-time type guards: managed ARIA attributes are omitted from props
// while React 19 ref forwarding and standard element props remain intact.
type AssertTrue<T extends true> = T;
type _ListNoRole = AssertTrue<
  'role' extends keyof TabsListProps ? false : true
>;
type _TriggerNoRole = AssertTrue<
  'role' extends keyof TabsTriggerProps ? false : true
>;
type _TriggerNoAriaSelected = AssertTrue<
  'aria-selected' extends keyof TabsTriggerProps ? false : true
>;
type _TriggerNoTabIndex = AssertTrue<
  'tabIndex' extends keyof TabsTriggerProps ? false : true
>;
type _TriggerHasRef = AssertTrue<
  'ref' extends keyof TabsTriggerProps ? true : false
>;
type _TriggerHasActive = AssertTrue<
  'active' extends keyof TabsTriggerProps ? true : false
>;
type _ContentNoRole = AssertTrue<
  'role' extends keyof TabsContentProps ? false : true
>;
type _ContentHasActive = AssertTrue<
  'active' extends keyof TabsContentProps ? true : false
>;
type _NavTabsHasAriaLabel = AssertTrue<
  'aria-label' extends keyof NavTabsProps ? true : false
>;
type _NavTabLinkHasHref = AssertTrue<
  'href' extends keyof NavTabLinkProps ? true : false
>;

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

describe('Tabs Wave 182 hardening (DOS/Rate#5822)', () => {
  describe('static source hygiene, RSC invariants, and prop precedence', () => {
    it('keeps tabs.tsx and tests free of em/en-dashes, hex literals, 10-point strings, client directives, and hooks', () => {
      const tenScaleRe = new RegExp(`/${'10'}`);
      for (const filePath of [TABS_PATH, TEST_PATH]) {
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

      const tabsSrc = readFileSync(TABS_PATH, 'utf8');
      const tabsCode = stripComments(tabsSrc);

      assert.doesNotMatch(
        tabsCode,
        /#[0-9a-f]{3,8}/i,
        'tabs.tsx must contain zero hardcoded hex colors'
      );
      assert.doesNotMatch(
        tabsSrc,
        /['"]use client['"]/,
        'tabs.tsx must stay strictly server-compatible without a use client directive'
      );
      assert.doesNotMatch(
        tabsSrc,
        /\bReact\.use[A-Z]\w*|\buse(?:State|Effect|LayoutEffect|Ref|Memo|Callback|Context|Reducer|Id|Transition|DeferredValue|SyncExternalStore|InsertionEffect|ImperativeHandle)\s*\(/,
        'tabs.tsx must not invoke React hooks'
      );
      assert.match(
        tabsCode,
        /FORBIDDEN_TABS_PROP_KEYS\s*=\s*new Set<string>\(\[[\s\S]*?'__proto__'[\s\S]*?'constructor'[\s\S]*?'prototype'[\s\S]*?\]\)/,
        'tabs.tsx must declare FORBIDDEN_TABS_PROP_KEYS for __proto__, constructor, and prototype'
      );
      assert.doesNotMatch(
        tabsCode,
        /Object\.defineProperty\(next,\s*key,/,
        'tabs.tsx must strip __proto__ instead of forwarding it via Object.defineProperty'
      );
      assert.ok(
        tabsSrc.includes('ref={ref}'),
        'tabs.tsx must preserve ref={ref} forwarding on TabsTrigger button'
      );
    });

    it('spreads sanitized props before all managed attributes across all 5 exports', () => {
      const tabsSrc = readFileSync(TABS_PATH, 'utf8');

      const checks: Array<{
        readonly fnName: string;
        readonly omitCall: RegExp;
        readonly managedTokens: readonly string[];
      }> = [
        {
          fnName: 'function NavTabs(',
          omitCall: /omitControlledNavTabsProps\(/,
          managedTokens: ['data-slot="nav-tabs"', 'className={cn('],
        },
        {
          fnName: 'function NavTabLink(',
          omitCall: /omitControlledNavTabLinkProps\(/,
          managedTokens: [
            'href={resolvedHref}',
            'data-slot="nav-tab"',
            'className={cn(',
          ],
        },
        {
          fnName: 'function TabsList(',
          omitCall: /omitControlledTabsListProps\(/,
          managedTokens: [
            'role="tablist"',
            'data-slot="tabs-list"',
            'className={cn(',
          ],
        },
        {
          fnName: 'function TabsTrigger(',
          omitCall: /omitControlledTabsTriggerProps\(/,
          managedTokens: [
            'ref={ref}',
            'role="tab"',
            'type={resolvedType}',
            'data-slot="tabs-trigger"',
            "data-state={isActive ? 'active' : 'inactive'}",
            'aria-selected={isActive}',
            'tabIndex={isActive ? 0 : -1}',
            'className={cn(',
          ],
        },
        {
          fnName: 'function TabsContent(',
          omitCall: /omitControlledTabsContentProps\(/,
          managedTokens: [
            'role="tabpanel"',
            'data-slot="tabs-content"',
            'className={cn(',
          ],
        },
      ];

      for (const { fnName, omitCall, managedTokens } of checks) {
        const start = tabsSrc.indexOf(fnName);
        assert.ok(start !== -1, `tabs.tsx must define ${fnName}`);
        const nextFn = tabsSrc.indexOf('\nfunction ', start + fnName.length);
        const body = tabsSrc.slice(
          start,
          nextFn === -1 ? tabsSrc.length : nextFn
        );
        assert.match(
          body,
          omitCall,
          `${fnName} must sanitize caller props via its omitControlled* helper`
        );
        const spreadIdx = body.indexOf('{...safeProps}');
        assert.ok(spreadIdx !== -1, `${fnName} must spread {...safeProps}`);
        for (const token of managedTokens) {
          const tokenIdx = body.indexOf(token);
          assert.ok(
            tokenIdx > spreadIdx,
            `${fnName} must place ${token} after {...safeProps}`
          );
        }
      }
    });
  });

  describe('prototype pollution and controlled attribute stripping', () => {
    it('strips own __proto__, constructor, prototype, and controlled keys without mutating caller input', () => {
      const parsed = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof","DATA-SLOT":"SPOOF","role":"alert","ROLE":"ALERT","data-state":"hacked","DATA-STATE":"HACKED","aria-selected":"true","ARIA-SELECTED":"true","tabIndex":99,"tabindex":99,"HREF":"javascript:alert(1)","TYPE":"submit","id":"kept-id","data-testid":"kept-testid","href":"/specs","type":"reset"}'
      ) as Record<string, unknown>;

      const navTabsSafe = omitControlledNavTabsProps(parsed);
      assert.equal(Object.getPrototypeOf(navTabsSafe), Object.prototype);
      assert.equal((navTabsSafe as { polluted?: unknown }).polluted, undefined);
      assert.equal(Object.hasOwn(navTabsSafe, '__proto__'), false);
      assert.equal(Object.hasOwn(navTabsSafe, 'constructor'), false);
      assert.equal(Object.hasOwn(navTabsSafe, 'prototype'), false);
      assert.equal(Object.hasOwn(navTabsSafe, 'data-slot'), false);
      assert.equal(Object.hasOwn(navTabsSafe, 'DATA-SLOT'), false);
      assert.equal(navTabsSafe.id, 'kept-id');

      const navLinkSafe = omitControlledNavTabLinkProps(parsed);
      assert.equal(Object.hasOwn(navLinkSafe, 'data-slot'), false);
      assert.equal(Object.hasOwn(navLinkSafe, 'HREF'), false);
      assert.equal(navLinkSafe.href, '/specs');
      assert.equal(navLinkSafe.id, 'kept-id');

      const listSafe = omitControlledTabsListProps(parsed);
      assert.equal(Object.hasOwn(listSafe, 'data-slot'), false);
      assert.equal(Object.hasOwn(listSafe, 'role'), false);
      assert.equal(Object.hasOwn(listSafe, 'ROLE'), false);
      assert.equal(listSafe.id, 'kept-id');

      const triggerSafe = omitControlledTabsTriggerProps(parsed);
      for (const stripped of [
        '__proto__',
        'constructor',
        'prototype',
        'data-slot',
        'DATA-SLOT',
        'role',
        'ROLE',
        'data-state',
        'DATA-STATE',
        'aria-selected',
        'ARIA-SELECTED',
        'tabIndex',
        'tabindex',
        'TYPE',
      ]) {
        assert.equal(
          Object.hasOwn(triggerSafe, stripped),
          false,
          `omitControlledTabsTriggerProps must strip ${stripped}`
        );
      }
      assert.equal(triggerSafe.type, 'reset');
      assert.equal(triggerSafe.id, 'kept-id');

      const contentSafe = omitControlledTabsContentProps(parsed);
      assert.equal(Object.hasOwn(contentSafe, 'data-slot'), false);
      assert.equal(Object.hasOwn(contentSafe, 'role'), false);
      assert.equal(Object.hasOwn(contentSafe, 'ROLE'), false);
      assert.equal(contentSafe.id, 'kept-id');

      // Caller object must remain untouched.
      assert.equal(Object.hasOwn(parsed, '__proto__'), true);
      assert.deepEqual(parsed['__proto__'], { polluted: true });
      assert.equal(parsed.constructor, 'x');
      assert.equal(parsed.prototype, 'y');
      assert.equal(parsed['data-slot'], 'spoof');
    });

    it('filters skipped keys before invoking getters and tolerates throwing sibling getters, arrays, primitives, and revoked proxies', () => {
      const invoked: string[] = [];
      const hostile = Object.create(null) as Record<string, unknown>;
      hostile.id = 'safe-tab';

      for (const skippedKey of [
        '__proto__',
        'constructor',
        'prototype',
        'data-slot',
        'DATA-SLOT',
        'role',
        'ROLE',
        'data-state',
        'aria-selected',
        'tabIndex',
        'tabindex',
        'TYPE',
      ]) {
        Object.defineProperty(hostile, skippedKey, {
          enumerable: true,
          get() {
            invoked.push(skippedKey);
            throw new Error(`must not read skipped key: ${skippedKey}`);
          },
        });
      }

      Object.defineProperty(hostile, 'explosiveSibling', {
        enumerable: true,
        get() {
          throw new Error('throwing sibling getter');
        },
      });

      const sanitized = omitControlledTabsTriggerProps(hostile);
      assert.deepEqual(sanitized, { id: 'safe-tab' });
      assert.equal(Object.getPrototypeOf(sanitized), Object.prototype);
      assert.deepEqual(
        invoked,
        [],
        'skipped prototype and controlled keys must be filtered before reading props[key]'
      );

      const revoked = makeRevokedProxy({ id: 'ok', role: 'button' });
      for (const omitFn of [
        omitControlledNavTabsProps,
        omitControlledNavTabLinkProps,
        omitControlledTabsListProps,
        omitControlledTabsTriggerProps,
        omitControlledTabsContentProps,
      ]) {
        assert.deepEqual(omitFn(null), {});
        assert.deepEqual(omitFn(undefined), {});
        assert.deepEqual(omitFn([] as unknown as Record<string, unknown>), {});
        assert.deepEqual(
          omitFn('bad' as unknown as Record<string, unknown>),
          {}
        );
        assert.deepEqual(omitFn(revoked), {});
      }

      // Direct invocations with revoked/null props must not throw.
      assert.match(
        renderToStaticMarkup(NavTabs(revoked as unknown as NavTabsProps)),
        /^<nav\b[^>]*data-slot="nav-tabs"/
      );
      assert.match(
        renderToStaticMarkup(NavTabLink(null as unknown as NavTabLinkProps)),
        /^<a\b[^>]*data-slot="nav-tab"/
      );
      assert.match(
        renderToStaticMarkup(TabsList(revoked as unknown as TabsListProps)),
        /^<div\b[^>]*role="tablist"[^>]*data-slot="tabs-list"/
      );
      assert.match(
        renderToStaticMarkup(
          TabsTrigger(revoked as unknown as TabsTriggerProps)
        ),
        /^<button\b[^>]*role="tab"[^>]*type="button"[^>]*data-slot="tabs-trigger"[^>]*data-state="inactive"[^>]*aria-selected="false"[^>]*tabindex="-1"/
      );
      assert.match(
        renderToStaticMarkup(
          TabsContent(revoked as unknown as TabsContentProps)
        ),
        /^<div\b[^>]*role="tabpanel"[^>]*data-slot="tabs-content"/
      );
    });

    it('prevents trailing-spread ARIA and slot overwrites across all 5 exports during SSR', () => {
      const navTabsHtml = renderToStaticMarkup(
        NavTabs(
          JSON.parse(
            '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof","aria-label":"Sections"}'
          ) as NavTabsProps
        )
      );
      assert.match(navTabsHtml, /\bdata-slot="nav-tabs"/);
      assert.match(navTabsHtml, /\baria-label="Sections"/);
      assert.doesNotMatch(
        navTabsHtml,
        /spoof|polluted|constructor=|prototype=/
      );

      const navTabLinkHtml = renderToStaticMarkup(
        NavTabLink(
          JSON.parse(
            '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof","HREF":"javascript:alert(1)","href":"#specs"}'
          ) as NavTabLinkProps
        )
      );
      assert.match(navTabLinkHtml, /\bdata-slot="nav-tab"/);
      assert.match(navTabLinkHtml, /\bhref="#specs"/);
      assert.doesNotMatch(navTabLinkHtml, /javascript:|spoof|polluted/);

      const tabsListHtml = renderToStaticMarkup(
        TabsList(
          JSON.parse(
            '{"__proto__":{"polluted":true},"data-slot":"spoof","role":"menu","aria-label":"Workspace"}'
          ) as TabsListProps
        )
      );
      assert.match(tabsListHtml, /\brole="tablist"/);
      assert.match(tabsListHtml, /\bdata-slot="tabs-list"/);
      assert.doesNotMatch(tabsListHtml, /role="menu"|spoof|polluted/);

      const tabsTriggerHtml = renderToStaticMarkup(
        TabsTrigger(
          JSON.parse(
            '{"__proto__":{"polluted":true},"data-slot":"spoof","role":"button","data-state":"active","aria-selected":"true","tabIndex":0,"tabindex":0,"active":false,"id":"t-1"}'
          ) as TabsTriggerProps
        )
      );
      assert.match(tabsTriggerHtml, /\bid="t-1"/);
      assert.match(tabsTriggerHtml, /\brole="tab"/);
      assert.match(tabsTriggerHtml, /\btype="button"/);
      assert.match(tabsTriggerHtml, /\bdata-slot="tabs-trigger"/);
      assert.match(tabsTriggerHtml, /\bdata-state="inactive"/);
      assert.match(tabsTriggerHtml, /\baria-selected="false"/);
      assert.match(tabsTriggerHtml, /\btabindex="-1"/);
      assert.doesNotMatch(
        tabsTriggerHtml,
        /role="button"|data-state="active"|aria-selected="true"|tabindex="0"|spoof|polluted/
      );

      const tabsContentHtml = renderToStaticMarkup(
        TabsContent(
          JSON.parse(
            '{"__proto__":{"polluted":true},"data-slot":"spoof","role":"region","active":true,"id":"p-1"}'
          ) as TabsContentProps
        )
      );
      assert.match(tabsContentHtml, /\bid="p-1"/);
      assert.match(tabsContentHtml, /\brole="tabpanel"/);
      assert.match(tabsContentHtml, /\bdata-slot="tabs-content"/);
      assert.doesNotMatch(tabsContentHtml, /role="region"|spoof|polluted/);
    });
  });

  describe('strict runtime active boolean normalization', () => {
    it('normalizes active strictly in resolveTabsActive, TabsTrigger, and TabsContent', () => {
      assert.equal(resolveTabsActive(true, false), true);
      assert.equal(resolveTabsActive(false, false), false);
      assert.equal(resolveTabsActive(undefined, false), false);
      assert.equal(resolveTabsActive(true, true), true);
      assert.equal(resolveTabsActive(false, true), false);
      assert.equal(resolveTabsActive(undefined, true), true);

      const nonBooleanValues: unknown[] = [
        'true',
        'false',
        '1',
        '',
        1,
        0,
        NaN,
        null,
        {},
        [],
        new Boolean(true),
      ];

      for (const badActive of nonBooleanValues) {
        assert.equal(
          resolveTabsActive(badActive, false),
          false,
          `TabsTrigger active must normalize non-boolean ${String(badActive)} to false`
        );
        assert.equal(
          resolveTabsActive(badActive, true),
          false,
          `TabsContent active must fail closed for non-boolean ${String(badActive)}`
        );

        const triggerHtml = renderToStaticMarkup(
          React.createElement(
            TabsTrigger,
            { active: badActive as boolean },
            'Reviews'
          )
        );
        assert.match(triggerHtml, /\bdata-state="inactive"/);
        assert.match(triggerHtml, /\baria-selected="false"/);
        assert.match(triggerHtml, /\btabindex="-1"/);
        assert.doesNotMatch(triggerHtml, /\bbg-brand\b/);

        const contentHtml = renderToStaticMarkup(
          React.createElement(
            TabsContent,
            { active: badActive as boolean },
            'Hidden panel'
          )
        );
        assert.equal(contentHtml, '');
      }

      const activeTriggerHtml = renderToStaticMarkup(
        React.createElement(TabsTrigger, { active: true }, 'Reviews')
      );
      assert.match(activeTriggerHtml, /\bdata-state="active"/);
      assert.match(activeTriggerHtml, /\baria-selected="true"/);
      assert.match(activeTriggerHtml, /\btabindex="0"/);
      assert.match(activeTriggerHtml, /\bbg-brand\b/);

      const defaultContentHtml = renderToStaticMarkup(
        React.createElement(TabsContent, null, 'Default visible panel')
      );
      assert.match(defaultContentHtml, /\brole="tabpanel"/);
      assert.match(defaultContentHtml, /Default visible panel/);

      const inactiveContentHtml = renderToStaticMarkup(
        React.createElement(TabsContent, { active: false }, 'Hidden panel')
      );
      assert.equal(inactiveContentHtml, '');
    });
  });

  describe('TabsTrigger button type normalization', () => {
    it('allows only button, submit, and reset and defaults malformed values to button', () => {
      assert.equal(resolveTabsTriggerButtonType(undefined), 'button');
      assert.equal(resolveTabsTriggerButtonType('button'), 'button');
      assert.equal(resolveTabsTriggerButtonType('submit'), 'submit');
      assert.equal(resolveTabsTriggerButtonType('reset'), 'reset');
      assert.equal(resolveTabsTriggerButtonType('  submit  '), 'submit');
      assert.equal(resolveTabsTriggerButtonType('  reset\t'), 'reset');

      for (const invalidType of [
        '',
        '   ',
        'SUBMIT',
        'Button',
        'menu',
        '__proto__',
        null,
        123,
        true,
        {},
        [],
      ]) {
        assert.equal(
          resolveTabsTriggerButtonType(invalidType),
          'button',
          `Invalid type ${String(invalidType)} must fall back to button`
        );

        const html = renderToStaticMarkup(
          React.createElement(
            TabsTrigger,
            { type: invalidType as TabsTriggerProps['type'] },
            'Tab'
          )
        );
        assert.match(html, /\btype="button"/);
      }

      const submitHtml = renderToStaticMarkup(
        React.createElement(TabsTrigger, { type: 'submit' }, 'Submit tab')
      );
      assert.match(submitHtml, /\btype="submit"/);

      const resetHtml = renderToStaticMarkup(
        React.createElement(TabsTrigger, { type: 'reset' }, 'Reset tab')
      );
      assert.match(resetHtml, /\btype="reset"/);

      const upperTypeHtml = renderToStaticMarkup(
        TabsTrigger({
          TYPE: 'submit',
          children: 'Upper type',
        } as unknown as TabsTriggerProps)
      );
      assert.match(upperTypeHtml, /\btype="button"/);
      assert.doesNotMatch(upperTypeHtml, /\bTYPE=/);
    });
  });

  describe('TabsTrigger ref sanitization', () => {
    it('preserves valid callback refs and writable ref objects with identical references', () => {
      const callbackRef: React.RefCallback<HTMLButtonElement> = () => () => {};
      const createRefObj = React.createRef<HTMLButtonElement>();
      const mutableObjRef: React.MutableRefObject<HTMLButtonElement | null> = {
        current: null,
      };
      const undefinedCurrentRef: {
        current: HTMLButtonElement | null | undefined;
      } = { current: undefined };
      const nullProtoRef = Object.create(null) as {
        current: HTMLButtonElement | null;
      };
      nullProtoRef.current = null;
      const accessorRef = {};
      let stored: HTMLButtonElement | null = null;
      Object.defineProperty(accessorRef, 'current', {
        get() {
          return stored;
        },
        set(next: HTMLButtonElement | null) {
          stored = next;
        },
      });
      const inheritedWritableProto = {
        current: null as HTMLButtonElement | null,
      };
      const inheritedWritableRef = Object.create(inheritedWritableProto);
      const inheritedSetterProto = {};
      Object.defineProperty(inheritedSetterProto, 'current', {
        set(next: HTMLButtonElement | null) {
          stored = next;
        },
      });
      const inheritedSetterRef = Object.preventExtensions(
        Object.create(inheritedSetterProto)
      );

      for (const validRef of [
        callbackRef,
        createRefObj,
        mutableObjRef,
        undefinedCurrentRef,
        nullProtoRef,
        accessorRef,
        inheritedWritableRef,
        inheritedSetterRef,
      ]) {
        assert.equal(
          sanitizeTabsTriggerRef(validRef),
          validRef,
          'valid ref must pass through with identical reference'
        );

        const el = TabsTrigger({
          ref: validRef as React.Ref<HTMLButtonElement>,
          children: 'Tab',
        });
        assert.equal(
          (el.props as { ref?: unknown }).ref,
          validRef,
          'TabsTrigger must forward valid ref unchanged'
        );
      }
    });

    it('drops frozen, read-only, getter-only, non-extensible, non-ref, primitive, and hostile proxy refs', () => {
      const frozenRef = Object.freeze({ current: null });
      const nonWritableRef = {};
      Object.defineProperty(nonWritableRef, 'current', {
        value: null,
        writable: false,
        configurable: false,
      });
      const getterOnlyRef = {};
      Object.defineProperty(getterOnlyRef, 'current', {
        get() {
          return null;
        },
      });
      const emptyAccessorRef = {};
      Object.defineProperty(emptyAccessorRef, 'current', {
        get: undefined,
        set: undefined,
      });
      const inheritedNonWritable = Object.create(nonWritableRef);
      const inheritedGetterOnly = Object.create(getterOnlyRef);
      const inheritedEmptyAccessor = Object.create(emptyAccessorRef);
      const nonExtensibleInheritedData = Object.preventExtensions(
        Object.create({ current: null })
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
        Object.seal({}),
        Object.preventExtensions({}),
        nonWritableRef,
        getterOnlyRef,
        emptyAccessorRef,
        inheritedNonWritable,
        inheritedGetterOnly,
        inheritedEmptyAccessor,
        nonExtensibleInheritedData,
        makeRevokedProxy({ current: null }),
        throwingProxy,
      ];

      for (const badRef of invalidRefs) {
        assert.equal(
          sanitizeTabsTriggerRef(badRef),
          undefined,
          'malformed or frozen ref must be sanitized to undefined'
        );

        const el = TabsTrigger({
          ref: badRef as React.Ref<HTMLButtonElement>,
          children: 'Safe tab',
        });
        assert.equal(
          (el.props as { ref?: unknown }).ref,
          undefined,
          'TabsTrigger must not pass malformed or frozen ref to <button>'
        );
        const html = renderToStaticMarkup(el);
        assert.match(html, /^<button\b[^>]*data-slot="tabs-trigger"/);
      }
    });
  });

  describe('NavTabLink href sanitization', () => {
    it('blocks javascript:, vbscript:, and data: schemes including whitespace and control-char obfuscation', () => {
      let toStringCalled = false;
      const hostileHrefObj = {
        toString() {
          toStringCalled = true;
          return 'javascript:alert(1)';
        },
      };

      const unsafeHrefs: unknown[] = [
        'javascript:alert(1)',
        'JAVASCRIPT:alert(1)',
        'JaVaScRiPt:void(0)',
        'javascript:',
        '   javascript:alert(1)',
        `${' '.repeat(64)}javascript:alert(1)`,
        '\t\n\r javascript:alert(1)',
        'java\tscript:alert(1)',
        'java\nscript:alert(1)',
        'java\rscript:alert(1)',
        '\u0000javascript:alert(1)',
        '\u0001\u0008\u000b\u000c\u001f\u007fJaVa\u0000ScRiPt:alert(1)',
        '\u00a0\ufeffjavascript:alert(1)',
        'vbscript:msgbox(1)',
        'VbScRiPt:msgbox(1)',
        'vbscript:',
        ' \x00v\tb\ns\rcript:msgbox(1)',
        'data:text/html,<script>alert(1)</script>',
        'DATA:text/html;base64,PHNjcmlwdD4=',
        'data:',
        '\t\u0000d\ta\nt\ra :text/html,hi',
        123,
        true,
        {},
        [],
        hostileHrefObj,
      ];

      for (const unsafeHref of unsafeHrefs) {
        assert.equal(
          sanitizeNavTabHref(unsafeHref),
          '#',
          `Unsafe href (${typeof unsafeHref}) must fall back to '#'`
        );

        const html = renderToStaticMarkup(
          React.createElement(
            NavTabLink,
            { href: unsafeHref as string },
            'Specs'
          )
        );
        assert.match(html, /\bhref="#"/);
        assert.doesNotMatch(html, /javascript:|vbscript:|data:/i);
      }

      assert.equal(
        toStringCalled,
        false,
        'sanitizeNavTabHref must reject non-string href objects without invoking toString()'
      );
    });

    it('preserves healthy hrefs verbatim and omits href when undefined or null (0-byte SSR growth)', () => {
      assert.equal(sanitizeNavTabHref(undefined), undefined);
      assert.equal(sanitizeNavTabHref(null), undefined);

      const noHrefHtml = renderToStaticMarkup(
        React.createElement(NavTabLink, null, 'Disabled tab')
      );
      assert.doesNotMatch(noHrefHtml, /\bhref=/);

      const healthyHrefs = [
        '#specs-section',
        '/vi/smartphones?sort=score#list',
        'https://rate.vn/smartphones',
        'http://localhost:3000/tabs',
        '?tab=reviews',
        'specs',
        '/javascript:not-a-scheme',
        '#javascript:anchor',
        'mailto:support@rate.vn',
        '',
      ];

      for (const href of healthyHrefs) {
        assert.equal(
          sanitizeNavTabHref(href),
          href,
          `Healthy href ${JSON.stringify(href)} must be preserved verbatim`
        );
      }

      const healthySpecsHtml = renderToStaticMarkup(
        React.createElement(NavTabLink, { href: '#specs-section' }, 'Specs')
      );
      assert.match(healthySpecsHtml, /\bhref="#specs-section"/);
      assert.match(healthySpecsHtml, /\bdata-slot="nav-tab"/);
    });
  });
});
