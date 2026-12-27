import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  PriceStrip,
  PriceStripActions,
  PriceStripHeader,
  PriceStripLabel,
  PriceStripRange,
  PriceStripRow,
  PriceStripValue,
  cardVariants,
  omitControlledCardProps,
  omitControlledPriceStripProps,
  resolveCardClassName,
  resolveCardTone,
  sanitizeCardRef,
  type CardContentProps,
  type CardFooterProps,
  type CardHeaderProps,
  type CardProps,
  type CardTone,
  type PriceStripActionsProps,
  type PriceStripHeaderProps,
  type PriceStripLabelProps,
  type PriceStripProps,
  type PriceStripRangeProps,
  type PriceStripRowProps,
  type PriceStripValueProps,
} from '../card';

const HERE = dirname(fileURLToPath(import.meta.url));
const CARD_PATH = join(HERE, '..', 'card.tsx');
const TEST_PATH = fileURLToPath(import.meta.url);

// Compile-time type guards: React 19 ref forwarding, tone variant props, and
// standard element props remain intact across all 11 exported components.
type AssertTrue<T extends true> = T;
type _CardHasRef = AssertTrue<'ref' extends keyof CardProps ? true : false>;
type _CardHasTone = AssertTrue<'tone' extends keyof CardProps ? true : false>;
type _CardHeaderHasRef = AssertTrue<
  'ref' extends keyof CardHeaderProps ? true : false
>;
type _CardContentHasRef = AssertTrue<
  'ref' extends keyof CardContentProps ? true : false
>;
type _CardFooterHasRef = AssertTrue<
  'ref' extends keyof CardFooterProps ? true : false
>;
type _PriceStripHasRef = AssertTrue<
  'ref' extends keyof PriceStripProps ? true : false
>;
type _PriceStripExcludesTone = AssertTrue<
  'tone' extends keyof PriceStripProps ? false : true
>;
type _PriceStripHeaderHasRef = AssertTrue<
  'ref' extends keyof PriceStripHeaderProps ? true : false
>;
type _PriceStripLabelHasRef = AssertTrue<
  'ref' extends keyof PriceStripLabelProps ? true : false
>;
type _PriceStripRowHasRef = AssertTrue<
  'ref' extends keyof PriceStripRowProps ? true : false
>;
type _PriceStripValueHasRef = AssertTrue<
  'ref' extends keyof PriceStripValueProps ? true : false
>;
type _PriceStripRangeHasRef = AssertTrue<
  'ref' extends keyof PriceStripRangeProps ? true : false
>;
type _PriceStripActionsHasRef = AssertTrue<
  'ref' extends keyof PriceStripActionsProps ? true : false
>;
type _CardToneExact = AssertTrue<
  CardTone extends 'surface' | 'elevated' | 'success' | 'danger' ? true : false
>;

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

type GenericComponentEntry = {
  readonly name: string;
  readonly component: (props: Record<string, unknown>) => React.ReactElement;
  readonly tag: 'div' | 'span';
  readonly expectedSlot: string | null;
  readonly defaultClassToken: string;
};

const ALL_COMPONENTS: readonly GenericComponentEntry[] = [
  {
    name: 'Card',
    component: Card as unknown as (
      props: Record<string, unknown>
    ) => React.ReactElement,
    tag: 'div',
    expectedSlot: 'card',
    defaultClassToken: 'rounded-[14px]',
  },
  {
    name: 'CardHeader',
    component: CardHeader as unknown as (
      props: Record<string, unknown>
    ) => React.ReactElement,
    tag: 'div',
    expectedSlot: 'card-header',
    defaultClassToken: 'gap-1.5',
  },
  {
    name: 'CardContent',
    component: CardContent as unknown as (
      props: Record<string, unknown>
    ) => React.ReactElement,
    tag: 'div',
    expectedSlot: 'card-content',
    defaultClassToken: 'p-[16px]',
  },
  {
    name: 'CardFooter',
    component: CardFooter as unknown as (
      props: Record<string, unknown>
    ) => React.ReactElement,
    tag: 'div',
    expectedSlot: 'card-footer',
    defaultClassToken: 'pt-[0px]',
  },
  {
    name: 'PriceStrip',
    component: PriceStrip as unknown as (
      props: Record<string, unknown>
    ) => React.ReactElement,
    tag: 'div',
    expectedSlot: 'card',
    defaultClassToken: 'gap-[12px]',
  },
  {
    name: 'PriceStripHeader',
    component: PriceStripHeader as unknown as (
      props: Record<string, unknown>
    ) => React.ReactElement,
    tag: 'div',
    expectedSlot: null,
    defaultClassToken: 'gap-1',
  },
  {
    name: 'PriceStripLabel',
    component: PriceStripLabel as unknown as (
      props: Record<string, unknown>
    ) => React.ReactElement,
    tag: 'div',
    expectedSlot: null,
    defaultClassToken: 'text-fg-secondary',
  },
  {
    name: 'PriceStripRow',
    component: PriceStripRow as unknown as (
      props: Record<string, unknown>
    ) => React.ReactElement,
    tag: 'div',
    expectedSlot: null,
    defaultClassToken: 'flex-wrap',
  },
  {
    name: 'PriceStripValue',
    component: PriceStripValue as unknown as (
      props: Record<string, unknown>
    ) => React.ReactElement,
    tag: 'span',
    expectedSlot: null,
    defaultClassToken: 'text-[1.25rem]',
  },
  {
    name: 'PriceStripRange',
    component: PriceStripRange as unknown as (
      props: Record<string, unknown>
    ) => React.ReactElement,
    tag: 'span',
    expectedSlot: null,
    defaultClassToken: 'rate-tabular',
  },
  {
    name: 'PriceStripActions',
    component: PriceStripActions as unknown as (
      props: Record<string, unknown>
    ) => React.ReactElement,
    tag: 'div',
    expectedSlot: null,
    defaultClassToken: 'gap-2',
  },
];

describe('Card and PriceStrip Wave 185 hardening (DOS/Rate#5861)', () => {
  describe('static source hygiene, RSC invariants, and attribute ordering', () => {
    it('keeps card.tsx and tests free of em/en-dashes, hex literals, 10-point strings, client directives, and hooks', () => {
      const tenScaleRe = new RegExp(`/${'10'}`);
      for (const filePath of [CARD_PATH, TEST_PATH]) {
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

      const cardSrc = readFileSync(CARD_PATH, 'utf8');
      const cardCode = stripComments(cardSrc);

      assert.doesNotMatch(
        cardCode,
        /#[0-9a-f]{3,8}/i,
        'card.tsx must contain zero hardcoded hex colors'
      );
      assert.doesNotMatch(
        cardSrc,
        /['"]use client['"]/,
        'card.tsx must stay strictly server-compatible without a use client directive'
      );
      assert.doesNotMatch(
        cardSrc,
        /\bReact\.use[A-Z]\w*|\buse(?:State|Effect|LayoutEffect|Ref|Memo|Callback|Context|Reducer|Id|Transition|DeferredValue|SyncExternalStore|InsertionEffect|ImperativeHandle)\s*\(/,
        'card.tsx must not invoke React hooks'
      );
      assert.match(
        cardCode,
        /FORBIDDEN_CARD_PROP_KEYS\s*=\s*new Set<string>\(\[[\s\S]*?'__proto__'[\s\S]*?'constructor'[\s\S]*?'prototype'[\s\S]*?\]\)/,
        'card.tsx must declare FORBIDDEN_CARD_PROP_KEYS for __proto__, constructor, and prototype'
      );
      assert.doesNotMatch(
        cardCode,
        /Object\.defineProperty\(next,\s*key,/,
        'card.tsx must strip __proto__ instead of forwarding it via Object.defineProperty'
      );
      assert.ok(
        cardSrc.includes('rounded-[14px]'),
        'card.tsx must preserve unified 14px radius'
      );
    });

    it('preserves exact JSX attribute order across Card, CardHeader, CardContent, CardFooter, and PriceStrip*', () => {
      const cardSrc = readFileSync(CARD_PATH, 'utf8');

      for (const [fnName, slotValue] of [
        ['Card', 'card'],
        ['CardHeader', 'card-header'],
        ['CardContent', 'card-content'],
        ['CardFooter', 'card-footer'],
      ] as const) {
        const start = cardSrc.indexOf(`function ${fnName}(`);
        assert.ok(start !== -1, `card.tsx must define function ${fnName}`);
        const end = cardSrc.indexOf('\n}', start);
        const body = cardSrc.slice(start, end);
        const jsxStart = body.indexOf('<div');
        const jsxEnd = body.indexOf('/>', jsxStart);
        assert.ok(
          jsxStart !== -1 && jsxEnd !== -1,
          `${fnName} must render <div>`
        );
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

      const stripStart = cardSrc.indexOf('function PriceStrip(');
      assert.ok(stripStart !== -1, 'card.tsx must define function PriceStrip');
      const stripEnd = cardSrc.indexOf('\n}', stripStart);
      const stripBody = cardSrc.slice(stripStart, stripEnd);
      const stripJsxStart = stripBody.indexOf('<Card');
      const stripJsxEnd = stripBody.indexOf('/>', stripJsxStart);
      assert.ok(
        stripJsxStart !== -1 && stripJsxEnd !== -1,
        'PriceStrip must render <Card>'
      );
      const stripJsx = stripBody.slice(stripJsxStart, stripJsxEnd);
      const stripRefIdx = stripJsx.indexOf('ref={ref}');
      const stripToneIdx = stripJsx.indexOf('tone="surface"');
      const stripClassIdx = stripJsx.indexOf('className={resolvedClassName}');
      const stripSpreadIdx = stripJsx.indexOf('{...safeProps}');
      assert.ok(
        stripRefIdx !== -1 &&
          stripToneIdx > stripRefIdx &&
          stripClassIdx > stripToneIdx &&
          stripSpreadIdx > stripClassIdx,
        'PriceStrip must emit ref, tone="surface", className, and {...safeProps} in exact order'
      );

      for (const [fnName, tag] of [
        ['PriceStripHeader', 'div'],
        ['PriceStripLabel', 'div'],
        ['PriceStripRow', 'div'],
        ['PriceStripValue', 'span'],
        ['PriceStripRange', 'span'],
        ['PriceStripActions', 'div'],
      ] as const) {
        const start = cardSrc.indexOf(`function ${fnName}(`);
        assert.ok(start !== -1, `card.tsx must define function ${fnName}`);
        const end = cardSrc.indexOf('\n}', start);
        const body = cardSrc.slice(start, end);
        assert.equal(
          body.includes('data-slot='),
          false,
          `${fnName} must not add a data-slot attribute`
        );
        const jsxStart = body.indexOf(`<${tag}`);
        const jsxEnd = body.indexOf('/>', jsxStart);
        assert.ok(
          jsxStart !== -1 && jsxEnd !== -1,
          `${fnName} must render <${tag}>`
        );
        const jsx = body.slice(jsxStart, jsxEnd);
        const refIdx = jsx.indexOf('ref={ref}');
        const classIdx = jsx.indexOf('className={resolvedClassName}');
        const spreadIdx = jsx.indexOf('{...safeProps}');
        assert.ok(
          refIdx !== -1 && classIdx > refIdx && spreadIdx > classIdx,
          `${fnName} must emit ref, className, and {...safeProps} in exact order`
        );
      }
    });
  });

  describe('prototype pollution, controlled attribute stripping, and throwing getters', () => {
    it('strips own __proto__, constructor, prototype, data-slot/class (case-insensitive), and non-canonical TONE/CLASSNAME/REF without mutating caller input', () => {
      const parsed = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof","DATA-SLOT":"SPOOF","Data-Slot":"Spoof","dAtA-sLoT":"sPoOf","class":"spoof-cls","CLASS":"SPOOF-CLS","CLASSNAME":"bad-cn","classname":"bad-cn2","ClassName":"bad-cn3","className":"kept-cn","REF":"bad-ref","Ref":"bad-ref2","TONE":"danger","Tone":"elevated","tone":"success","id":"kept-id","data-testid":"kept-testid","aria-label":"Summary"}'
      ) as Record<string, unknown>;

      const safeCard = omitControlledCardProps(parsed);
      assert.equal(Object.getPrototypeOf(safeCard), Object.prototype);
      assert.equal((safeCard as { polluted?: unknown }).polluted, undefined);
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
        'CLASSNAME',
        'classname',
        'ClassName',
        'REF',
        'Ref',
        'TONE',
        'Tone',
      ]) {
        assert.equal(
          Object.hasOwn(safeCard, stripped),
          false,
          `omitControlledCardProps must strip ${stripped}`
        );
      }
      assert.equal(safeCard.tone, 'success');
      assert.equal(safeCard.className, 'kept-cn');
      assert.equal(safeCard.id, 'kept-id');
      assert.equal(safeCard['data-testid'], 'kept-testid');
      assert.equal(safeCard['aria-label'], 'Summary');

      const safeStrip = omitControlledPriceStripProps(parsed);
      assert.equal(Object.getPrototypeOf(safeStrip), Object.prototype);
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
        'CLASSNAME',
        'classname',
        'ClassName',
        'REF',
        'Ref',
        'TONE',
        'Tone',
        'tone',
      ]) {
        assert.equal(
          Object.hasOwn(safeStrip, stripped),
          false,
          `omitControlledPriceStripProps must strip ${stripped}`
        );
      }
      assert.equal(safeStrip.className, 'kept-cn');
      assert.equal(safeStrip.id, 'kept-id');
      assert.equal(safeStrip['data-testid'], 'kept-testid');

      // Caller input must remain untouched.
      assert.equal(Object.hasOwn(parsed, '__proto__'), true);
      assert.deepEqual(parsed['__proto__'], { polluted: true });
      assert.equal(parsed.constructor, 'x');
      assert.equal(parsed.prototype, 'y');
      assert.equal(parsed['data-slot'], 'spoof');
      assert.equal(parsed.class, 'spoof-cls');
      assert.equal(parsed.tone, 'success');
      assert.equal(parsed.TONE, 'danger');
    });

    it('filters skipped keys before invoking getters and tolerates throwing getters, symbol keys, built-ins, arrays, primitives, and revoked proxies across all 11 components', () => {
      const invokedCard: string[] = [];
      const hostileCard = Object.create(null) as Record<
        string | symbol,
        unknown
      >;
      hostileCard.id = 'safe-node';

      const throwingSymbol = Symbol('boom');
      Object.defineProperty(hostileCard, throwingSymbol, {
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
        'TONE',
        'Tone',
      ]) {
        Object.defineProperty(hostileCard, skippedKey, {
          enumerable: true,
          get() {
            invokedCard.push(skippedKey);
            throw new Error(`must not read skipped key: ${skippedKey}`);
          },
        });
      }

      for (const throwingKey of [
        'explosiveSibling',
        'tone',
        'ref',
        'className',
      ]) {
        Object.defineProperty(hostileCard, throwingKey, {
          enumerable: true,
          get() {
            throw new Error(`throwing getter on ${throwingKey}`);
          },
        });
      }

      const sanitizedCard = omitControlledCardProps(
        hostileCard as Record<string, unknown>
      );
      assert.deepEqual(sanitizedCard, { id: 'safe-node' });
      assert.equal(Object.getPrototypeOf(sanitizedCard), Object.prototype);
      assert.deepEqual(
        invokedCard,
        [],
        'skipped prototype, controlled, and non-canonical keys must be filtered before reading props[key]'
      );

      // Subcomponents skip own `tone` getter too without invoking it.
      const invokedStrip: string[] = [];
      const hostileStrip = Object.create(null) as Record<string, unknown>;
      hostileStrip.id = 'safe-strip';
      for (const skippedKey of [
        '__proto__',
        'constructor',
        'prototype',
        'data-slot',
        'DATA-SLOT',
        'class',
        'CLASS',
        'CLASSNAME',
        'REF',
        'tone',
        'TONE',
      ]) {
        Object.defineProperty(hostileStrip, skippedKey, {
          enumerable: true,
          get() {
            invokedStrip.push(skippedKey);
            throw new Error(`must not read skipped key: ${skippedKey}`);
          },
        });
      }
      assert.deepEqual(omitControlledPriceStripProps(hostileStrip), {
        id: 'safe-strip',
      });
      assert.deepEqual(invokedStrip, []);

      const revoked = makeRevokedProxy({ id: 'ok', tone: 'danger' });
      assert.deepEqual(omitControlledCardProps(null), {});
      assert.deepEqual(omitControlledCardProps(undefined), {});
      assert.deepEqual(
        omitControlledCardProps([] as unknown as Record<string, unknown>),
        {}
      );
      assert.deepEqual(
        omitControlledCardProps('bad' as unknown as Record<string, unknown>),
        {}
      );
      assert.deepEqual(
        omitControlledCardProps(
          new Date() as unknown as Record<string, unknown>
        ),
        {}
      );
      assert.deepEqual(
        omitControlledCardProps(
          new Map([['a', 1]]) as unknown as Record<string, unknown>
        ),
        {}
      );
      assert.deepEqual(omitControlledCardProps(revoked), {});
      assert.deepEqual(omitControlledPriceStripProps(revoked), {});

      for (const entry of ALL_COMPONENTS) {
        const hostileHtml = renderToStaticMarkup(
          entry.component(hostileCard as Record<string, unknown>)
        );
        assert.match(
          hostileHtml,
          new RegExp(`^<${entry.tag}\\b`),
          `${entry.name} must render <${entry.tag}> on hostile throwing-getter input`
        );
        assert.match(hostileHtml, /\bid="safe-node"/);
        assert.ok(
          hostileHtml.includes(entry.defaultClassToken),
          `${entry.name} must preserve default class ${entry.defaultClassToken}`
        );
        if (entry.expectedSlot !== null) {
          assert.match(
            hostileHtml,
            new RegExp(`\\bdata-slot="${entry.expectedSlot}"`)
          );
        } else {
          assert.doesNotMatch(hostileHtml, /\bdata-slot=/i);
        }

        for (const badProps of [
          null,
          undefined,
          [],
          'bad',
          42,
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
          assert.ok(html.includes(entry.defaultClassToken));
          if (entry.expectedSlot !== null) {
            assert.match(
              html,
              new RegExp(`\\bdata-slot="${entry.expectedSlot}"`)
            );
          } else {
            assert.doesNotMatch(html, /\bdata-slot=/i);
          }
        }
      }
    });

    it('prevents data-slot overwrites, duplicate class attrs, prototype leaks, and tone injection during SSR across all 11 components', () => {
      for (const entry of ALL_COMPONENTS) {
        const hostile = JSON.parse(
          '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof","DATA-SLOT":"SPOOF","Data-Slot":"Spoof","class":"spoof-cls","CLASS":"SPOOF-CLS","CLASSNAME":"bad-cn","REF":"bad-ref","TONE":"danger","tone":"danger","id":"el-1","children":"Content"}'
        ) as Record<string, unknown>;

        const html = renderToStaticMarkup(entry.component(hostile));
        assert.match(html, new RegExp(`^<${entry.tag}\\b`));
        assert.match(html, /\bid="el-1"/);
        assert.doesNotMatch(
          html,
          /spoof|SPOOF|bad-cn|bad-ref|polluted|constructor=|prototype=|\bTONE=|\bCLASSNAME=|\bREF=/i,
          `${entry.name} must strip hostile attributes and prototype keys`
        );
        // Exactly one class attribute (no duplicate class="spoof-cls").
        assert.equal(
          (html.match(/\bclass="/g) ?? []).length,
          1,
          `${entry.name} must emit exactly one class attribute`
        );
        if (entry.expectedSlot !== null) {
          assert.match(
            html,
            new RegExp(`\\bdata-slot="${entry.expectedSlot}"`),
            `${entry.name} must preserve protected data-slot="${entry.expectedSlot}"`
          );
        } else {
          assert.doesNotMatch(
            html,
            /\bdata-slot=/i,
            `${entry.name} must never emit data-slot`
          );
        }
        if (entry.name !== 'Card') {
          assert.doesNotMatch(
            html,
            /\btone=/i,
            `${entry.name} must never leak a tone attribute to DOM`
          );
        }
        if (entry.name === 'PriceStrip') {
          assert.match(
            html,
            /\bbg-surface\b/,
            'PriceStrip must keep default surface tone when tone is injected via spread'
          );
          assert.doesNotMatch(
            html,
            /\bbg-status-bad-bg\b|\bborder-status-bad-fg\b/,
            'PriceStrip must block unintended tone injection'
          );
        }
      }
    });
  });

  describe('tone own-key allowlist and className validation', () => {
    it('accepts all valid tones and falls back to surface for prototype keys and invalid values', () => {
      const validTones: CardTone[] = [
        'surface',
        'elevated',
        'success',
        'danger',
      ];
      for (const tone of validTones) {
        assert.equal(resolveCardTone(tone), tone);
      }

      const defaultClasses = cardVariants({ tone: 'surface' });
      assert.equal(defaultClasses, 'rounded-[14px] bg-surface');
      assert.equal(
        cardVariants({ tone: 'elevated' }),
        'rounded-[14px] bg-elevated'
      );
      assert.equal(
        cardVariants({ tone: 'success' }),
        'rounded-[14px] border-status-good-fg/25 bg-status-good-bg'
      );
      assert.equal(
        cardVariants({ tone: 'danger' }),
        'rounded-[14px] border-status-bad-fg/25 bg-status-bad-bg'
      );

      const hostileKeys: unknown[] = [
        'toString',
        'constructor',
        'valueOf',
        '__proto__',
        'hasOwnProperty',
        'isPrototypeOf',
        'prototype',
        'unknown-tone',
        'SURFACE',
        '',
        null,
        undefined,
        123,
        true,
        false,
        {},
        [],
      ];

      for (const bad of hostileKeys) {
        assert.equal(
          resolveCardTone(bad),
          'surface',
          `resolveCardTone must fall back to surface for ${String(bad)}`
        );

        const classes = cardVariants({
          tone: bad as CardProps['tone'],
        });
        assert.equal(
          classes,
          defaultClasses,
          `cardVariants must fall back to default classes for ${String(bad)}`
        );

        const html = renderToStaticMarkup(
          React.createElement(
            Card,
            { tone: bad as CardProps['tone'] },
            'Fallback'
          )
        );
        assert.equal(
          html,
          '<div data-slot="card" class="rounded-[14px] bg-surface">Fallback</div>'
        );
      }
    });

    it('supports valid ClassValue arrays/objects in cardVariants while guarding against hostile inputs and keeping component className strict', () => {
      const defaultClasses = cardVariants();

      assert.equal(
        cardVariants(null as unknown as Parameters<typeof cardVariants>[0]),
        defaultClasses
      );
      assert.equal(
        cardVariants(
          undefined as unknown as Parameters<typeof cardVariants>[0]
        ),
        defaultClasses
      );
      assert.equal(
        cardVariants([] as unknown as Parameters<typeof cardVariants>[0]),
        defaultClasses
      );
      assert.equal(
        cardVariants('bad' as unknown as Parameters<typeof cardVariants>[0]),
        defaultClasses
      );
      assert.equal(
        cardVariants(
          new Date() as unknown as Parameters<typeof cardVariants>[0]
        ),
        defaultClasses
      );
      assert.equal(
        cardVariants(
          makeRevokedProxy({ tone: 'danger' }) as unknown as Parameters<
            typeof cardVariants
          >[0]
        ),
        defaultClasses
      );

      // Inherited properties must not override defaults.
      const inherited = Object.create({
        tone: 'danger',
        className: 'inherited-cls',
        class: 'inherited-c',
      }) as Parameters<typeof cardVariants>[0];
      assert.equal(cardVariants(inherited), defaultClasses);

      // Throwing getter on tone falls back to surface without dropping sibling valid className.
      const throwingTone = { className: 'extra-cls' };
      Object.defineProperty(throwingTone, 'tone', {
        enumerable: true,
        get() {
          throw new Error('boom');
        },
      });
      assert.equal(
        cardVariants(throwingTone as Parameters<typeof cardVariants>[0]),
        cardVariants({ tone: 'surface', className: 'extra-cls' })
      );

      // Throwing getter on className preserves valid tone.
      const throwingClass = { tone: 'success' as const };
      Object.defineProperty(throwingClass, 'className', {
        enumerable: true,
        get() {
          throw new Error('boom');
        },
      });
      assert.equal(
        cardVariants(throwingClass as Parameters<typeof cardVariants>[0]),
        cardVariants({ tone: 'success' })
      );

      // Explicit string, array, and dictionary ClassValue options work in cardVariants.
      assert.equal(
        cardVariants({ tone: 'elevated', className: 'extra-cls' }),
        'rounded-[14px] bg-elevated extra-cls'
      );
      assert.equal(
        cardVariants({ tone: 'elevated', class: 'extra-c' }),
        'rounded-[14px] bg-elevated extra-c'
      );
      assert.equal(
        cardVariants({
          tone: 'elevated',
          className: ['mt-2', false, null, ['shadow-sm']],
        }),
        'rounded-[14px] bg-elevated mt-2 shadow-sm'
      );
      const dictWithProto = JSON.parse(
        '{"__proto__":true,"constructor":true,"prototype":true,"mt-2":true,"hidden":false}'
      ) as Record<string, boolean>;
      assert.equal(
        cardVariants({ tone: 'elevated', class: dictWithProto }),
        'rounded-[14px] bg-elevated mt-2'
      );

      // Cyclic array, throwing dictionary getter, and revoked proxy ClassValue do not crash cardVariants.
      const cyclicArr: unknown[] = ['mt-2'];
      cyclicArr.push(cyclicArr);
      assert.match(
        cardVariants({
          tone: 'elevated',
          className: cyclicArr as unknown as string,
        }),
        /^rounded-\[14px\] bg-elevated mt-2\b/
      );

      const throwingDict: Record<string, unknown> = { 'p-2': true };
      Object.defineProperty(throwingDict, 'boom', {
        enumerable: true,
        get() {
          throw new Error('className dict getter boom');
        },
      });
      assert.equal(
        cardVariants({
          tone: 'elevated',
          className: throwingDict as unknown as string,
        }),
        'rounded-[14px] bg-elevated p-2'
      );

      const hostileClassVals: unknown[] = [
        null,
        undefined,
        true,
        false,
        0,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Symbol('cls'),
        makeRevokedProxy({ injected: true }),
      ];
      for (const hostileClassVal of hostileClassVals) {
        assert.equal(
          cardVariants({
            tone: 'elevated',
            className: hostileClassVal as string,
          }),
          'rounded-[14px] bg-elevated'
        );
        assert.equal(
          cardVariants({
            tone: 'elevated',
            class: hostileClassVal as string,
          }),
          'rounded-[14px] bg-elevated'
        );
      }

      // Component className stays strictly string | undefined.
      const hostileComponentClassNames: unknown[] = [
        null,
        undefined,
        123,
        true,
        false,
        Symbol('cls'),
        ['arr-cls'],
        { injected: true },
        throwingDict,
        makeRevokedProxy({ injected: true }),
      ];

      for (const badClass of hostileComponentClassNames) {
        assert.equal(resolveCardClassName(badClass), undefined);

        const cardHtml = renderToStaticMarkup(
          React.createElement(
            Card,
            { className: badClass as string },
            'Safe card'
          )
        );
        assert.equal(
          cardHtml,
          '<div data-slot="card" class="rounded-[14px] bg-surface">Safe card</div>'
        );
      }
    });
  });

  describe('ref sanitization across all 11 components', () => {
    it('preserves valid callback refs, writable ref objects, and setter-backed frozen refs with identical references', () => {
      const callbackRef: React.RefCallback<HTMLElement> = () => () => {};
      const createRefObj = React.createRef<HTMLElement>();
      const mutableObjRef: React.MutableRefObject<HTMLElement | null> = {
        current: null,
      };
      const undefinedCurrentRef: {
        current: HTMLElement | null | undefined;
      } = { current: undefined };
      const sealedObjRef = Object.seal({
        current: null as HTMLElement | null,
      });
      const nullProtoRef = Object.create(null) as {
        current: HTMLElement | null;
      };
      nullProtoRef.current = null;

      let stored: HTMLElement | null = null;
      const accessorRef = {};
      Object.defineProperty(accessorRef, 'current', {
        get() {
          return stored;
        },
        set(next: HTMLElement | null) {
          stored = next;
        },
      });

      const frozenSetterRef = {};
      Object.defineProperty(frozenSetterRef, 'current', {
        get() {
          return stored;
        },
        set(next: HTMLElement | null) {
          stored = next;
        },
      });
      Object.freeze(frozenSetterRef);

      const inheritedWritableProto = {
        current: null as HTMLElement | null,
      };
      const inheritedWritableRef = Object.create(inheritedWritableProto);

      const inheritedSetterProto = {};
      Object.defineProperty(inheritedSetterProto, 'current', {
        set(next: HTMLElement | null) {
          stored = next;
        },
      });
      const inheritedSetterRef = Object.preventExtensions(
        Object.create(inheritedSetterProto)
      );
      const frozenInheritedSetterRef = Object.freeze(
        Object.create(inheritedSetterProto)
      );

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
      ];

      for (const validRef of validRefs) {
        assert.equal(
          sanitizeCardRef(validRef),
          validRef,
          'valid ref must pass through with identical reference'
        );

        for (const entry of ALL_COMPONENTS) {
          const el = entry.component({
            ref: validRef,
            children: 'Node',
          });
          assert.equal(
            (el.props as { ref?: unknown }).ref,
            validRef,
            `${entry.name} must forward valid ref unchanged`
          );

          // Prove end-to-end PriceStrip -> Card -> <div> ref forwarding.
          if (entry.name === 'PriceStrip') {
            const innerDiv = Card(el.props as CardProps);
            assert.equal(
              (innerDiv.props as { ref?: unknown }).ref,
              validRef,
              'PriceStrip must forward valid ref all the way through Card to <div>'
            );
          }
        }
      }
    });

    it('drops frozen data, read-only, getter-only, non-extensible, non-ref, primitive, array, deep/cyclic-proto, and hostile/revoked proxy refs across all 11 components', () => {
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

      const revokedFnProxy = makeRevokedProxy(() => {});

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
        frozenGetterOnlyRef,
        emptyAccessorRef,
        inheritedNonWritable,
        inheritedGetterOnly,
        inheritedEmptyAccessor,
        nonExtensibleInheritedData,
        frozenInheritedData,
        deepProto,
        cyclicProto,
        makeRevokedProxy({ current: null }),
        revokedFnProxy,
        throwingProxy,
      ];

      for (const badRef of invalidRefs) {
        assert.equal(
          sanitizeCardRef(badRef),
          undefined,
          'malformed, revoked, cyclic, or frozen data ref must be sanitized to undefined'
        );

        for (const entry of ALL_COMPONENTS) {
          const el = entry.component({
            ref: badRef,
            children: 'Safe',
          });
          assert.equal(
            (el.props as { ref?: unknown }).ref,
            undefined,
            `${entry.name} must not forward malformed or frozen ref`
          );
          assert.match(
            renderToStaticMarkup(el),
            new RegExp(`^<${entry.tag}\\b`)
          );
        }
      }
    });
  });

  describe('0-byte SSR HTML preservation and exact attribute ordering on valid inputs', () => {
    it('emits byte-identical compact HTML and attribute order for Card, subcomponents, and PriceStrip tree including class overrides', () => {
      const cardTreeHtml = renderToStaticMarkup(
        React.createElement(
          Card,
          {
            tone: 'elevated',
            id: 'card-1',
            ...({ 'data-testid': 'card-elevated' } as Record<string, string>),
            className: 'mt-2',
          },
          React.createElement(
            CardHeader,
            { id: 'hdr-1', className: 'pb-2' },
            'Header'
          ),
          React.createElement(
            CardContent,
            { id: 'cnt-1', className: 'pt-2' },
            'Body'
          ),
          React.createElement(
            CardFooter,
            { id: 'ftr-1', className: 'gap-2' },
            'Footer'
          )
        )
      );
      assert.equal(
        cardTreeHtml,
        '<div data-slot="card" class="rounded-[14px] bg-elevated mt-2" id="card-1" data-testid="card-elevated">' +
          '<div data-slot="card-header" class="flex flex-col gap-1.5 p-[16px] pb-2" id="hdr-1">Header</div>' +
          '<div data-slot="card-content" class="p-[16px] pt-2" id="cnt-1">Body</div>' +
          '<div data-slot="card-footer" class="flex items-center p-[16px] pt-[0px] gap-2" id="ftr-1">Footer</div>' +
          '</div>'
      );

      const priceStripTreeHtml = renderToStaticMarkup(
        React.createElement(
          PriceStrip,
          { id: 'ps-1', className: 'mb-4' },
          React.createElement(
            PriceStripHeader,
            { id: 'psh-1' },
            React.createElement(
              PriceStripLabel,
              { className: 'min-h-[40px]' },
              'Reference price'
            ),
            React.createElement(
              PriceStripRow,
              { id: 'psr-1' },
              React.createElement(
                PriceStripValue,
                { id: 'psv-1' },
                '24.990.000 d'
              ),
              React.createElement(
                PriceStripRange,
                { id: 'psg-1' },
                '24.5M - 26.0M'
              )
            )
          ),
          React.createElement(PriceStripActions, { id: 'psa-1' }, 'Compare')
        )
      );
      assert.equal(
        priceStripTreeHtml,
        '<div data-slot="card" class="rounded-[14px] bg-surface flex flex-col gap-[12px] p-[16px] mb-4" id="ps-1">' +
          '<div class="flex flex-col gap-1" id="psh-1">' +
          '<div class="text-[13px] font-medium text-fg-secondary min-h-[40px]">Reference price</div>' +
          '<div class="flex flex-wrap items-center gap-2" id="psr-1">' +
          '<span class="rate-tabular text-[1.25rem] leading-tight font-bold text-fg-primary" id="psv-1">24.990.000 d</span>' +
          '<span class="rate-tabular text-[13px] font-normal text-fg-secondary" id="psg-1">24.5M - 26.0M</span>' +
          '</div>' +
          '</div>' +
          '<div class="flex flex-wrap items-center gap-2" id="psa-1">Compare</div>' +
          '</div>'
      );

      // Caller className on PriceStrip cleanly overrides Card bg-surface and padding tokens via twMerge.
      const priceStripOverrideHtml = renderToStaticMarkup(
        React.createElement(
          PriceStrip,
          { className: 'bg-elevated p-4 rounded-none' },
          'Custom'
        )
      );
      assert.equal(
        priceStripOverrideHtml,
        '<div data-slot="card" class="mb-2 flex flex-col gap-[12px] bg-elevated p-4 rounded-none">Custom</div>'
      );
    });
  });
});
