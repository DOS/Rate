import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  Input,
  omitControlledInputProps,
  resolveInputClassName,
  resolveInputType,
  sanitizeInputRef,
  type InputProps,
  type InputType,
} from '../input';

const HERE = dirname(fileURLToPath(import.meta.url));
const INPUT_PATH = join(HERE, '..', 'input.tsx');
const TEST_PATH = fileURLToPath(import.meta.url);

const EXPECTED_BASE_CLASS =
  'flex h-10 w-full min-w-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-input-border)] bg-surface px-[12px] py-[8px] text-[14px] text-fg-primary transition-colors placeholder:text-fg-muted focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring disabled:cursor-not-allowed disabled:opacity-50';

const ALL_22_INPUT_TYPES: readonly InputType[] = [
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
];

// Compile-time type guards: React 19 ref forwarding and standard input props
// remain intact on exported InputProps.
type AssertTrue<T extends true> = T;
type _InputHasRef = AssertTrue<'ref' extends keyof InputProps ? true : false>;
type _InputHasType = AssertTrue<'type' extends keyof InputProps ? true : false>;
type _InputHasClassName = AssertTrue<
  'className' extends keyof InputProps ? true : false
>;
type _InputHasPlaceholder = AssertTrue<
  'placeholder' extends keyof InputProps ? true : false
>;
type _InputTypeCountGuard = AssertTrue<
  'datetime-local' extends InputType ? true : false
>;

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

describe('Input Wave 186 hardening (DOS/Rate#5873)', () => {
  describe('static source hygiene, RSC invariants, and attribute ordering', () => {
    it('keeps input.tsx and tests free of em/en-dashes, hex literals, 10-point strings, client directives, and hooks', () => {
      const tenScaleRe = new RegExp(`/${'10'}`);
      for (const filePath of [INPUT_PATH, TEST_PATH]) {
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

      const inputSrc = readFileSync(INPUT_PATH, 'utf8');
      const inputCode = stripComments(inputSrc);

      assert.doesNotMatch(
        inputCode,
        /#[0-9a-f]{3,8}/i,
        'input.tsx must contain zero hardcoded hex colors'
      );
      assert.doesNotMatch(
        inputSrc,
        /['"]use client['"]/,
        'input.tsx must stay strictly server-compatible without a use client directive'
      );
      assert.doesNotMatch(
        inputSrc,
        /\bReact\.use[A-Z]\w*|\buse(?:State|Effect|LayoutEffect|Ref|Memo|Callback|Context|Reducer|Id|Transition|DeferredValue|SyncExternalStore|InsertionEffect|ImperativeHandle)\s*\(/,
        'input.tsx must not invoke React hooks'
      );
      assert.match(
        inputCode,
        /FORBIDDEN_INPUT_PROP_KEYS\s*=\s*new Set<string>\(\[[\s\S]*?'__proto__'[\s\S]*?'constructor'[\s\S]*?'prototype'[\s\S]*?\]\)/,
        'input.tsx must declare FORBIDDEN_INPUT_PROP_KEYS for __proto__, constructor, and prototype'
      );
      assert.doesNotMatch(
        inputCode,
        /Object\.defineProperty\(next,\s*key,/,
        'input.tsx must strip __proto__ instead of forwarding it via Object.defineProperty'
      );
      assert.ok(
        inputSrc.includes('rounded-[var(--rate-radius-btn)]'),
        'input.tsx must preserve --rate-radius-btn design token'
      );
    });

    it('preserves exact JSX attribute order on <input>', () => {
      const inputSrc = readFileSync(INPUT_PATH, 'utf8');
      const start = inputSrc.indexOf('function Input(');
      assert.ok(start !== -1, 'input.tsx must define function Input');
      const end = inputSrc.indexOf('\n}', start);
      const body = inputSrc.slice(start, end);
      const jsxStart = body.indexOf('<input');
      const jsxEnd = body.indexOf('/>', jsxStart);
      assert.ok(
        jsxStart !== -1 && jsxEnd !== -1,
        'Input must render <input />'
      );
      const jsx = body.slice(jsxStart, jsxEnd);
      const refIdx = jsx.indexOf('ref={ref}');
      const slotIdx = jsx.indexOf('data-slot="input"');
      const typeIdx = jsx.indexOf('type={resolvedType}');
      const classIdx = jsx.indexOf('className={resolvedClassName}');
      const spreadIdx = jsx.indexOf('{...safeProps}');
      assert.ok(
        refIdx !== -1 &&
          slotIdx > refIdx &&
          typeIdx > slotIdx &&
          classIdx > typeIdx &&
          spreadIdx > classIdx,
        'Input must emit ref, data-slot="input", type, className, and {...safeProps} in exact order'
      );
    });
  });

  describe('prototype keys, controlled attrs, void-element guard, and throwing getters', () => {
    it('strips own __proto__, constructor, prototype, case-insensitive data-slot/class/children/dangerouslySetInnerHTML, and non-canonical TYPE/CLASSNAME/REF without mutating caller input', () => {
      const parsed = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof","DATA-SLOT":"SPOOF","Data-Slot":"Spoof","dAtA-sLoT":"sPoOf","class":"spoof-cls","CLASS":"SPOOF-CLS","children":"bad-child","CHILDREN":"BAD-CHILD","Children":"Bad-Child","dangerouslySetInnerHTML":{"__html":"<b>xss</b>"},"DANGEROUSLYSETINNERHTML":{"__html":"<b>xss2</b>"},"dangerouslysetinnerhtml":{"__html":"<b>xss3</b>"},"TYPE":"password","Type":"email","type":"search","CLASSNAME":"bad-cn","classname":"bad-cn2","ClassName":"bad-cn3","className":"kept-cn","REF":"bad-ref","Ref":"bad-ref2","id":"kept-id","name":"q","placeholder":"Search","data-testid":"kept-testid","aria-label":"Query"}'
      ) as Record<string, unknown>;

      const safe = omitControlledInputProps(parsed);
      assert.equal(Object.getPrototypeOf(safe), Object.prototype);
      assert.equal((safe as { polluted?: unknown }).polluted, undefined);
      for (const stripped of [
        '__proto__',
        'constructor',
        'prototype',
        'data-slot',
        'DATA-SLOT',
        'Data-Slot',
        'dAtA-sLoT',
        'class',
        'CLASS',
        'children',
        'CHILDREN',
        'Children',
        'dangerouslySetInnerHTML',
        'DANGEROUSLYSETINNERHTML',
        'dangerouslysetinnerhtml',
        'TYPE',
        'Type',
        'CLASSNAME',
        'classname',
        'ClassName',
        'REF',
        'Ref',
      ]) {
        assert.equal(
          Object.hasOwn(safe, stripped),
          false,
          `omitControlledInputProps must strip ${stripped}`
        );
      }

      assert.equal(safe.type, 'search');
      assert.equal(safe.className, 'kept-cn');
      assert.equal(safe.id, 'kept-id');
      assert.equal(safe.name, 'q');
      assert.equal(safe.placeholder, 'Search');
      assert.equal(safe['data-testid'], 'kept-testid');
      assert.equal(safe['aria-label'], 'Query');

      // Caller input must remain untouched.
      assert.equal(Object.hasOwn(parsed, '__proto__'), true);
      assert.deepEqual(parsed['__proto__'], { polluted: true });
      assert.equal(parsed.constructor, 'x');
      assert.equal(parsed.prototype, 'y');
      assert.equal(parsed['data-slot'], 'spoof');
      assert.equal(parsed.class, 'spoof-cls');
      assert.equal(parsed.children, 'bad-child');
      assert.equal(parsed.type, 'search');
      assert.equal(parsed.TYPE, 'password');
    });

    it('filters skipped keys before invoking getters and tolerates throwing getters, symbol keys, arrays, primitives, built-ins, and revoked proxies', () => {
      const invoked: string[] = [];
      const hostile = Object.create(null) as Record<string | symbol, unknown>;
      hostile.id = 'safe-input';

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
        'children',
        'CHILDREN',
        'Children',
        'dangerouslySetInnerHTML',
        'DANGEROUSLYSETINNERHTML',
        'dangerouslysetinnerhtml',
        'TYPE',
        'Type',
        'CLASSNAME',
        'classname',
        'ClassName',
        'REF',
        'Ref',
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
        'type',
        'ref',
        'className',
      ]) {
        Object.defineProperty(hostile, throwingKey, {
          enumerable: true,
          get() {
            throw new Error(`throwing getter on ${throwingKey}`);
          },
        });
      }

      const sanitized = omitControlledInputProps(
        hostile as Record<string, unknown>
      );
      assert.deepEqual(sanitized, { id: 'safe-input' });
      assert.equal(Object.getPrototypeOf(sanitized), Object.prototype);
      assert.deepEqual(
        invoked,
        [],
        'skipped prototype, controlled, void-forbidden, and non-canonical keys must be filtered before reading props[key]'
      );

      const hostileHtml = renderToStaticMarkup(
        Input(hostile as unknown as InputProps)
      );
      assert.equal(
        hostileHtml,
        `<input data-slot="input" type="text" class="${EXPECTED_BASE_CLASS}" id="safe-input"/>`
      );
      assert.deepEqual(
        invoked,
        [],
        'Input must not invoke getters on skipped keys during render'
      );

      const revoked = makeRevokedProxy({
        id: 'ok',
        type: 'password',
        className: 'secret',
      });
      for (const badProps of [
        null,
        undefined,
        [],
        'bad',
        42,
        true,
        Symbol('props'),
        () => {},
        new Date(),
        new Map([['a', 1]]),
        revoked,
      ]) {
        assert.deepEqual(
          omitControlledInputProps(
            badProps as unknown as Record<string, unknown>
          ),
          {}
        );

        const html = renderToStaticMarkup(
          Input(badProps as unknown as InputProps)
        );
        assert.equal(
          html,
          `<input data-slot="input" type="text" class="${EXPECTED_BASE_CLASS}"/>`
        );
      }
    });

    it('reads className, type, and ref via own properties only, ignores inherited prototype properties, and invokes canonical getters at most once', () => {
      const inheritedRef = React.createRef<HTMLInputElement>();
      const inheritedProps = Object.create({
        type: 'password',
        className: 'inherited-cls',
        ref: inheritedRef,
        placeholder: 'inherited-placeholder',
        children: 'inherited-child',
        dangerouslySetInnerHTML: { __html: '<b>bad</b>' },
      }) as InputProps;

      const el = Input(inheritedProps);
      assert.equal((el.props as { ref?: unknown }).ref, undefined);
      assert.equal(
        renderToStaticMarkup(el),
        `<input data-slot="input" type="text" class="${EXPECTED_BASE_CLASS}"/>`
      );

      // Canonical getters on rawProps must each be evaluated exactly once.
      const calls = {
        type: 0,
        className: 0,
        ref: 0,
      };
      const ownRef = React.createRef<HTMLInputElement>();
      const getterProps: Record<string, unknown> = { id: 'once' };
      Object.defineProperty(getterProps, 'type', {
        enumerable: true,
        get() {
          calls.type += 1;
          return 'email';
        },
      });
      Object.defineProperty(getterProps, 'className', {
        enumerable: true,
        get() {
          calls.className += 1;
          return 'mt-2';
        },
      });
      Object.defineProperty(getterProps, 'ref', {
        enumerable: true,
        get() {
          calls.ref += 1;
          return ownRef;
        },
      });

      const onceEl = Input(getterProps as unknown as InputProps);
      assert.deepEqual(calls, { type: 1, className: 1, ref: 1 });
      assert.equal((onceEl.props as { ref?: unknown }).ref, ownRef);
      assert.equal(
        renderToStaticMarkup(onceEl),
        `<input data-slot="input" type="email" class="${EXPECTED_BASE_CLASS} mt-2" id="once"/>`
      );
    });

    it('strips void-element children and dangerouslySetInnerHTML without throwing and blocks data-slot/class/case-variant spoofing during SSR', () => {
      // Passing children via React.createElement third argument must not crash React void-element rendering.
      const withChildHtml = renderToStaticMarkup(
        React.createElement(
          Input,
          { id: 'void-child', type: 'search' },
          'Unexpected child text' as unknown as undefined
        )
      );
      assert.equal(
        withChildHtml,
        `<input data-slot="input" type="search" class="${EXPECTED_BASE_CLASS}" id="void-child"/>`
      );

      // Passing dangerouslySetInnerHTML and hostile attributes must not throw or leak.
      const hostile = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof","DATA-SLOT":"SPOOF","Data-Slot":"Spoof","class":"spoof-cls","CLASS":"SPOOF-CLS","children":"void-text","CHILDREN":"VOID-TEXT","dangerouslySetInnerHTML":{"__html":"<script>alert(1)</script>"},"DANGEROUSLYSETINNERHTML":{"__html":"<b>bad</b>"},"TYPE":"password","Type":"hidden","CLASSNAME":"bad-cn","classname":"bad-cn2","REF":"bad-ref","id":"safe-void","placeholder":"Enter value"}'
      ) as Record<string, unknown>;

      const html = renderToStaticMarkup(
        Input(hostile as unknown as InputProps)
      );
      assert.equal(
        html,
        `<input data-slot="input" type="text" class="${EXPECTED_BASE_CLASS}" id="safe-void" placeholder="Enter value"/>`
      );
      assert.equal(
        (html.match(/\bclass="/g) ?? []).length,
        1,
        'Input must emit exactly one class attribute'
      );
      assert.equal(
        (html.match(/\bdata-slot="/g) ?? []).length,
        1,
        'Input must emit exactly one protected data-slot attribute'
      );
      assert.equal(
        (html.match(/\btype=/gi) ?? []).length,
        1,
        'Input must emit exactly one type attribute'
      );
      assert.doesNotMatch(
        html,
        /spoof|bad-cn|bad-ref|void-text|alert\(1\)|polluted|constructor=|prototype=|\bCLASSNAME=|\bREF=/i
      );
      assert.doesNotMatch(html, /\b(?:TYPE|Type)=/);
    });
  });

  describe('type 22-value allowlist and className string validation', () => {
    it('accepts all 22 HTML Living Standard input types and falls back to text for invalid, whitespace, control-char, uppercase, prototype, and non-string types', () => {
      assert.equal(ALL_22_INPUT_TYPES.length, 22);
      for (const validType of ALL_22_INPUT_TYPES) {
        assert.equal(
          resolveInputType(validType),
          validType,
          `resolveInputType must accept ${validType}`
        );
      }

      const invalidTypes: unknown[] = [
        undefined,
        null,
        '',
        ' ',
        ' text',
        'text ',
        'email\n',
        'search\t',
        'text\u0000',
        'password\r',
        'TEXT',
        'Search',
        'Email',
        'PASSWORD',
        'datetime',
        'unknown',
        'javascript:alert(1)',
        'toString',
        'constructor',
        'valueOf',
        '__proto__',
        'hasOwnProperty',
        'isPrototypeOf',
        'prototype',
        123,
        true,
        false,
        Symbol('type'),
        {},
        [],
        new String('email'),
      ];

      for (const badType of invalidTypes) {
        assert.equal(
          resolveInputType(badType),
          'text',
          `resolveInputType must fall back to text for ${String(badType)}`
        );

        const html = renderToStaticMarkup(
          React.createElement(Input, {
            type: badType as InputProps['type'],
          })
        );
        assert.equal(
          html,
          `<input data-slot="input" type="text" class="${EXPECTED_BASE_CLASS}"/>`
        );
      }
    });

    it('keeps className strictly string | undefined and ignores non-string values safely', () => {
      assert.equal(resolveInputClassName('mt-2 h-11'), 'mt-2 h-11');
      assert.equal(resolveInputClassName(''), '');

      const throwingDict: Record<string, unknown> = { 'p-2': true };
      Object.defineProperty(throwingDict, 'boom', {
        enumerable: true,
        get() {
          throw new Error('className getter boom');
        },
      });

      const hostileClassNames: unknown[] = [
        null,
        undefined,
        123,
        0,
        Number.NaN,
        true,
        false,
        Symbol('cls'),
        ['arr-cls'],
        { injected: true },
        throwingDict,
        makeRevokedProxy({ injected: true }),
      ];

      for (const badClass of hostileClassNames) {
        assert.equal(resolveInputClassName(badClass), undefined);

        const html = renderToStaticMarkup(
          React.createElement(Input, {
            className: badClass as string,
          })
        );
        assert.equal(
          html,
          `<input data-slot="input" type="text" class="${EXPECTED_BASE_CLASS}"/>`
        );
      }
    });
  });

  describe('React 19 ref sanitization and forwarding', () => {
    it('preserves valid callback refs, writable ref objects, and setter-backed frozen refs with identical references', () => {
      const callbackRef: React.RefCallback<HTMLInputElement> = () => () => {};
      const createRefObj = React.createRef<HTMLInputElement>();
      const mutableObjRef: React.MutableRefObject<HTMLInputElement | null> = {
        current: null,
      };
      const undefinedCurrentRef: {
        current: HTMLInputElement | null | undefined;
      } = { current: undefined };
      const sealedObjRef = Object.seal({
        current: null as HTMLInputElement | null,
      });
      const nullProtoRef = Object.create(null) as {
        current: HTMLInputElement | null;
      };
      nullProtoRef.current = null;

      let stored: HTMLInputElement | null = null;
      const accessorRef = {};
      Object.defineProperty(accessorRef, 'current', {
        get() {
          return stored;
        },
        set(next: HTMLInputElement | null) {
          stored = next;
        },
      });

      const frozenSetterRef = {};
      Object.defineProperty(frozenSetterRef, 'current', {
        get() {
          return stored;
        },
        set(next: HTMLInputElement | null) {
          stored = next;
        },
      });
      Object.freeze(frozenSetterRef);

      const inheritedWritableProto = {
        current: null as HTMLInputElement | null,
      };
      const inheritedWritableRef = Object.create(inheritedWritableProto);

      const inheritedSetterProto = {};
      Object.defineProperty(inheritedSetterProto, 'current', {
        set(next: HTMLInputElement | null) {
          stored = next;
        },
      });
      const inheritedSetterRef = Object.preventExtensions(
        Object.create(inheritedSetterProto)
      );
      const frozenInheritedSetterRef = Object.freeze(
        Object.create(inheritedSetterProto)
      );

      // Prototype chain at exact depth 32 is accepted.
      let depth32Proto: object = { current: null };
      for (let i = 0; i < 31; i += 1) {
        depth32Proto = Object.create(depth32Proto);
      }
      const depth32Ref = Object.create(depth32Proto);

      const validRefs = [
        callbackRef,
        createRefObj,
        mutableObjRef,
        undefinedCurrentRef,
        sealedObjRef,
        nullProtoRef,
        accessorRef,
        frozenSetterRef,
        inheritedWritableRef,
        inheritedSetterRef,
        frozenInheritedSetterRef,
        depth32Ref,
      ];

      for (const validRef of validRefs) {
        assert.equal(
          sanitizeInputRef<HTMLInputElement>(validRef),
          validRef,
          'valid ref must pass through with identical reference'
        );

        const el = Input({
          ref: validRef as React.Ref<HTMLInputElement>,
          type: 'search',
          placeholder: 'Find product',
        });
        assert.equal(
          (el.props as { ref?: unknown }).ref,
          validRef,
          'Input must forward valid ref unchanged'
        );
      }
    });

    it('drops frozen data, non-writable, getter-only, non-extensible-inherited, primitive, array, deep/cyclic-proto, and hostile/revoked proxy refs', () => {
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
      const frozenGetterOnlyRef = Object.freeze(
        Object.defineProperty({}, 'current', {
          get() {
            return null;
          },
        })
      );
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
      const frozenInheritedData = Object.freeze(
        Object.create({ current: null })
      );

      // Prototype chain deeper than MAX_REF_PROTO_DEPTH (32) must be rejected.
      let deepProto: object = { current: null };
      for (let i = 0; i < 32; i += 1) {
        deepProto = Object.create(deepProto);
      }
      const depth33Ref = Object.create(deepProto);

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

      const throwingFnProxy = new Proxy(() => {}, {
        getPrototypeOf() {
          throw new Error('fn proto trap boom');
        },
      });

      const arrayWithCurrent = Object.assign([], { current: null });

      const invalidRefs: unknown[] = [
        null,
        undefined,
        'legacy-string-ref',
        42,
        true,
        Symbol('ref'),
        [],
        arrayWithCurrent,
        {},
        { foo: 'bar' },
        new Date(),
        frozenRef,
        Object.seal({}),
        Object.preventExtensions({}),
        nonWritableRef,
        getterOnlyRef,
        frozenGetterOnlyRef,
        emptyAccessorRef,
        inheritedNonWritable,
        inheritedGetterOnly,
        inheritedEmptyAccessor,
        nonExtensibleInheritedData,
        frozenInheritedData,
        depth33Ref,
        cyclicProto,
        makeRevokedProxy({ current: null }),
        makeRevokedProxy(() => {}),
        throwingProxy,
        throwingFnProxy,
      ];

      for (const badRef of invalidRefs) {
        assert.equal(
          sanitizeInputRef<HTMLInputElement>(badRef),
          undefined,
          'malformed, revoked, cyclic, deep, or frozen data ref must be sanitized to undefined'
        );

        const el = Input({
          ref: badRef as React.Ref<HTMLInputElement>,
          id: 'safe-ref',
        });
        assert.equal(
          (el.props as { ref?: unknown }).ref,
          undefined,
          'Input must not forward malformed or frozen ref'
        );
        assert.equal(
          renderToStaticMarkup(el),
          `<input data-slot="input" type="text" class="${EXPECTED_BASE_CLASS}" id="safe-ref"/>`
        );
      }
    });
  });

  describe('0-byte SSR HTML parity across existing caller types and props', () => {
    it('emits byte-identical SSR HTML across text, search, email, password, url, tel, and number inputs', () => {
      const callerTypes = [
        'text',
        'search',
        'email',
        'password',
        'url',
        'tel',
        'number',
      ] as const;

      for (const inputType of callerTypes) {
        const props = {
          id: `field-${inputType}`,
          name: inputType,
          type: inputType,
          placeholder: `Enter ${inputType}`,
          autoComplete: 'off',
          required: true,
        } as const;
        const html = renderToStaticMarkup(React.createElement(Input, props));
        const baselineHtml = renderToStaticMarkup(
          React.createElement('input', {
            'data-slot': 'input',
            type: inputType,
            className: EXPECTED_BASE_CLASS,
            id: props.id,
            name: props.name,
            placeholder: props.placeholder,
            autoComplete: props.autoComplete,
            required: props.required,
          })
        );
        assert.equal(
          html,
          baselineHtml,
          `Input (${inputType}) must preserve 0-byte SSR HTML parity`
        );
        assert.equal(
          html,
          `<input data-slot="input" type="${inputType}" class="${EXPECTED_BASE_CLASS}" id="field-${inputType}" placeholder="Enter ${inputType}" autoComplete="off" required="" name="${inputType}"/>`
        );
      }

      // Default type when omitted is "text", and Tailwind class merge overrides work identically.
      const defaultHtml = renderToStaticMarkup(
        React.createElement(Input, {
          placeholder: '/api/v1/rate/products',
          'aria-label': 'Endpoint path',
        })
      );
      assert.equal(
        defaultHtml,
        `<input data-slot="input" type="text" class="${EXPECTED_BASE_CLASS}" placeholder="/api/v1/rate/products" aria-label="Endpoint path"/>`
      );

      const overrideHtml = renderToStaticMarkup(
        React.createElement(Input, {
          id: 'community-quarantine-sku',
          type: 'text',
          maxLength: 160,
          defaultValue: '',
          className: 'h-[44px] sm:h-10',
        })
      );
      assert.equal(
        overrideHtml,
        '<input data-slot="input" type="text" class="flex w-full min-w-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-input-border)] bg-surface px-[12px] py-[8px] text-[14px] text-fg-primary transition-colors placeholder:text-fg-muted focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring disabled:cursor-not-allowed disabled:opacity-50 h-[44px] sm:h-10" id="community-quarantine-sku" maxLength="160" value=""/>'
      );
    });
  });
});
