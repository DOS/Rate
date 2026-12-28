import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Slottable } from '@radix-ui/react-slot';

import {
  ListGroup,
  ListGroupItem,
  canSlotListGroupItemChild,
  listGroupItemVariants,
  listGroupVariants,
  omitControlledListGroupItemProps,
  omitControlledListGroupProps,
  resolveListGroupClassName,
  resolveListGroupFlush,
  resolveListGroupItemAsChild,
  resolveListGroupItemDensity,
  resolveListGroupItemDivider,
  resolveListGroupItemInteractive,
  resolveListGroupItemTone,
  sanitizeListGroupRef,
  type ListGroupItemDensity,
  type ListGroupItemProps,
  type ListGroupItemTone,
  type ListGroupProps,
} from '../list-group';
import {
  Skeleton,
  omitControlledSkeletonProps,
  resolveSkeletonAriaHidden,
  resolveSkeletonClassName,
  sanitizeSkeletonRef,
  type SkeletonAriaHidden,
  type SkeletonProps,
} from '../skeleton';

const HERE = dirname(fileURLToPath(import.meta.url));
const LIST_GROUP_PATH = join(HERE, '..', 'list-group.tsx');
const SKELETON_PATH = join(HERE, '..', 'skeleton.tsx');
const TEST_PATH = fileURLToPath(import.meta.url);

// Compile-time type guards: React 19 ref forwarding, variants, asChild, and
// standard div element props remain intact on ListGroup, ListGroupItem, and Skeleton.
type AssertTrue<T extends true> = T;
type _ListGroupHasRef = AssertTrue<
  'ref' extends keyof ListGroupProps ? true : false
>;
type _ListGroupHasFlush = AssertTrue<
  'flush' extends keyof ListGroupProps ? true : false
>;
type _ListGroupItemHasRef = AssertTrue<
  'ref' extends keyof ListGroupItemProps ? true : false
>;
type _ListGroupItemHasAsChild = AssertTrue<
  'asChild' extends keyof ListGroupItemProps ? true : false
>;
type _ListGroupItemToneExact = AssertTrue<
  ListGroupItemTone extends 'default' | 'active' | 'muted' ? true : false
>;
type _ListGroupItemDensityExact = AssertTrue<
  ListGroupItemDensity extends 'comfortable' | 'compact' ? true : false
>;
type _SkeletonHasRef = AssertTrue<
  'ref' extends keyof SkeletonProps ? true : false
>;
type _SkeletonHasAriaHidden = AssertTrue<
  'aria-hidden' extends keyof SkeletonProps ? true : false
>;
type _SkeletonAriaHiddenExact = AssertTrue<
  SkeletonAriaHidden extends boolean | 'true' | 'false' ? true : false
>;

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function buildDeepProtoChain(depth: number, tail: object): object {
  let current: object = tail;
  for (let i = 0; i < depth; i += 1) {
    current = Object.create(current) as object;
  }
  return current;
}

describe('ListGroup and Skeleton Wave 188 hardening (DOS/Rate#5903)', () => {
  describe('static source hygiene, RSC invariants, and attribute ordering', () => {
    it('keeps list-group.tsx, skeleton.tsx, and tests free of em/en-dashes, hex literals, 10-point strings, client directives, and hooks', () => {
      const tenScaleRe = new RegExp(`/${'10'}`);
      for (const filePath of [LIST_GROUP_PATH, SKELETON_PATH, TEST_PATH]) {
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

      for (const [label, filePath] of [
        ['list-group.tsx', LIST_GROUP_PATH],
        ['skeleton.tsx', SKELETON_PATH],
      ] as const) {
        const src = readFileSync(filePath, 'utf8');
        const code = stripComments(src);

        assert.doesNotMatch(
          code,
          /#[0-9a-f]{3,8}/i,
          `${label} must contain zero hardcoded hex colors`
        );
        assert.doesNotMatch(
          src,
          /['"]use client['"]/,
          `${label} must stay strictly RSC-safe without a use client directive`
        );
        assert.doesNotMatch(
          src,
          /\bReact\.use[A-Z]\w*|\buse(?:State|Effect|LayoutEffect|Ref|Memo|Callback|Context|Reducer|Id|Transition|DeferredValue|SyncExternalStore|InsertionEffect|ImperativeHandle)\s*\(/,
          `${label} must not invoke React hooks`
        );
        assert.doesNotMatch(
          code,
          /Object\.defineProperty\(next,\s*key,/,
          `${label} must strip __proto__ instead of forwarding it via Object.defineProperty`
        );
      }

      const listGroupSrc = readFileSync(LIST_GROUP_PATH, 'utf8');
      assert.match(
        listGroupSrc,
        /Object\.getOwnPropertyNames\(/,
        'sanitizeListGroupClassValue must scan dense own array indices via Object.getOwnPropertyNames'
      );
      assert.doesNotMatch(
        listGroupSrc,
        /for\s*\(\s*let\s+\w+\s*=\s*0;\s*\w+\s*<\s*value\.length/,
        'sanitizeListGroupClassValue must not iterate sparse arrays using value.length'
      );
    });

    it('preserves exact SSR attribute ordering on ListGroup, ListGroupItem, and Skeleton', () => {
      const listGroupSrc = readFileSync(LIST_GROUP_PATH, 'utf8');

      const lgStart = listGroupSrc.indexOf('function ListGroup(');
      const lgItemStart = listGroupSrc.indexOf('function ListGroupItem(');
      assert.ok(lgStart !== -1 && lgItemStart > lgStart);

      const lgBody = listGroupSrc.slice(lgStart, lgItemStart);
      const lgDivStart = lgBody.indexOf('<div');
      const lgDivEnd = lgBody.indexOf('/>', lgDivStart);
      assert.ok(lgDivStart !== -1 && lgDivEnd !== -1);
      const lgJsx = lgBody.slice(lgDivStart, lgDivEnd);
      const lgRefIdx = lgJsx.indexOf('ref={ref}');
      const lgSlotIdx = lgJsx.indexOf('data-slot="list-group"');
      const lgClassIdx = lgJsx.indexOf('className={resolvedClassName}');
      const lgSpreadIdx = lgJsx.indexOf('{...safeProps}');
      assert.ok(
        lgRefIdx !== -1 &&
          lgSlotIdx > lgRefIdx &&
          lgClassIdx > lgSlotIdx &&
          lgSpreadIdx > lgClassIdx,
        'ListGroup must place ref, data-slot, className ahead of {...safeProps}'
      );

      const lgItemBody = listGroupSrc.slice(lgItemStart);
      const slotStart = lgItemBody.indexOf('<Slot');
      const slotEnd = lgItemBody.indexOf('/>', slotStart);
      assert.ok(slotStart !== -1 && slotEnd !== -1);
      const slotJsx = lgItemBody.slice(slotStart, slotEnd);
      const slotRefIdx = slotJsx.indexOf(
        'ref={ref as React.Ref<HTMLElement> | undefined}'
      );
      const slotDataIdx = slotJsx.indexOf('data-slot="list-group-item"');
      const slotClassIdx = slotJsx.indexOf('className={resolvedClassName}');
      const slotSpreadIdx = slotJsx.indexOf('{...safeProps}');
      assert.ok(
        slotRefIdx !== -1 &&
          slotDataIdx > slotRefIdx &&
          slotClassIdx > slotDataIdx &&
          slotSpreadIdx > slotClassIdx,
        'ListGroupItem <Slot> must preserve exact attribute ordering'
      );

      const divStart = lgItemBody.indexOf('<div', slotEnd);
      const divEnd = lgItemBody.indexOf('/>', divStart);
      assert.ok(divStart !== -1 && divEnd !== -1);
      const divJsx = lgItemBody.slice(divStart, divEnd);
      const divRefIdx = divJsx.indexOf('ref={ref}');
      const divDataIdx = divJsx.indexOf('data-slot="list-group-item"');
      const divClassIdx = divJsx.indexOf('className={resolvedClassName}');
      const divSpreadIdx = divJsx.indexOf('{...safeProps}');
      assert.ok(
        divRefIdx !== -1 &&
          divDataIdx > divRefIdx &&
          divClassIdx > divDataIdx &&
          divSpreadIdx > divClassIdx,
        'ListGroupItem <div> must preserve exact attribute ordering'
      );

      const skeletonSrc = readFileSync(SKELETON_PATH, 'utf8');
      const skStart = skeletonSrc.indexOf('function Skeleton(');
      assert.ok(skStart !== -1);
      const skBody = skeletonSrc.slice(skStart);
      const skDivStart = skBody.indexOf('<div');
      const skDivEnd = skBody.indexOf('/>', skDivStart);
      assert.ok(skDivStart !== -1 && skDivEnd !== -1);
      const skJsx = skBody.slice(skDivStart, skDivEnd);
      const skRefIdx = skJsx.indexOf('ref={ref}');
      const skSlotIdx = skJsx.indexOf('data-slot="skeleton"');
      const skAriaIdx = skJsx.indexOf('aria-hidden={resolvedAriaHidden}');
      const skClassIdx = skJsx.indexOf('className={resolvedClassName}');
      const skSpreadIdx = skJsx.indexOf('{...safeProps}');
      assert.ok(
        skRefIdx !== -1 &&
          skSlotIdx > skRefIdx &&
          skAriaIdx > skSlotIdx &&
          skClassIdx > skAriaIdx &&
          skSpreadIdx > skClassIdx,
        'Skeleton must place ref, data-slot, aria-hidden, className ahead of {...safeProps}'
      );
    });
  });

  describe('0-byte SSR HTML parity for normal callers', () => {
    it('renders byte-identical SSR HTML for ListGroup and ListGroupItem', () => {
      assert.equal(
        renderToStaticMarkup(
          React.createElement(
            ListGroup,
            { id: 'suggestions', role: 'listbox', className: 'max-h-[340px]' },
            React.createElement(ListGroupItem, null, 'Default item'),
            React.createElement(
              ListGroupItem,
              {
                tone: 'active',
                density: 'compact',
                divider: true,
                interactive: false,
                role: 'row',
              },
              'Compact active row'
            ),
            React.createElement(
              ListGroupItem,
              { asChild: true, divider: true, tone: 'muted' },
              React.createElement(
                'button',
                { type: 'button', role: 'option' },
                'Slotted option'
              )
            )
          )
        ),
        '<div data-slot="list-group" class="m-[0px]! flex flex-col p-[0px]! rounded-none max-h-[340px]" id="suggestions" role="listbox">' +
          '<div data-slot="list-group-item" class="flex min-h-[44px] w-full items-center justify-between text-left text-fg-primary transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px]! focus-visible:outline-focus-ring bg-surface hover:bg-elevated focus-visible:bg-elevated gap-3 px-3 py-2 border-0 cursor-pointer disabled:pointer-events-none disabled:bg-elevated disabled:opacity-75">Default item</div>' +
          '<div data-slot="list-group-item" class="flex min-h-[44px] w-full items-center justify-between text-left text-fg-primary transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px]! focus-visible:outline-focus-ring bg-brand-bg hover:bg-brand-bg focus-visible:bg-brand-bg gap-2 rounded-[var(--rate-radius-btn)] px-2 py-2 border-x-0 border-t-0 border-b-[1px] border-solid border-border-subtle last:border-b-0" role="row">Compact active row</div>' +
          '<button type="button" role="option" data-slot="list-group-item" class="flex min-h-[44px] w-full items-center justify-between text-left text-fg-primary transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px]! focus-visible:outline-focus-ring bg-elevated opacity-75 gap-3 px-3 py-2 border-x-0 border-t-0 border-b-[1px] border-solid border-border-subtle last:border-b-0 cursor-pointer disabled:pointer-events-none disabled:bg-elevated disabled:opacity-75">Slotted option</button>' +
          '</div>'
      );

      assert.equal(
        renderToStaticMarkup(
          React.createElement(ListGroup, { flush: false }, 'Bordered')
        ),
        '<div data-slot="list-group" class="m-[0px]! flex flex-col p-[0px]! overflow-hidden rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle">Bordered</div>'
      );
    });

    it('renders byte-identical SSR HTML for Skeleton', () => {
      assert.equal(
        renderToStaticMarkup(React.createElement(Skeleton, null)),
        '<div data-slot="skeleton" aria-hidden="true" class="rounded-[var(--rate-radius-btn)] bg-elevated motion-safe:animate-pulse"></div>'
      );

      assert.equal(
        renderToStaticMarkup(
          React.createElement(Skeleton, {
            className: 'h-4 w-32',
            id: 'sk-1',
          })
        ),
        '<div data-slot="skeleton" aria-hidden="true" class="rounded-[var(--rate-radius-btn)] bg-elevated motion-safe:animate-pulse h-4 w-32" id="sk-1"></div>'
      );

      assert.equal(
        renderToStaticMarkup(
          React.createElement(Skeleton, {
            'aria-hidden': false,
            role: 'status',
          })
        ),
        '<div data-slot="skeleton" aria-hidden="false" class="rounded-[var(--rate-radius-btn)] bg-elevated motion-safe:animate-pulse" role="status"></div>'
      );

      assert.equal(
        renderToStaticMarkup(
          React.createElement(Skeleton, { 'aria-hidden': 'false' })
        ),
        '<div data-slot="skeleton" aria-hidden="false" class="rounded-[var(--rate-radius-btn)] bg-elevated motion-safe:animate-pulse"></div>'
      );
    });
  });

  describe('variant allowlists and Skeleton aria-hidden normalization', () => {
    it('validates ListGroup flush (boolean, default true)', () => {
      assert.equal(resolveListGroupFlush(false), false);
      assert.equal(resolveListGroupFlush(true), true);
      for (const invalid of [
        undefined,
        null,
        'false',
        'true',
        0,
        1,
        '',
        Number.NaN,
        {},
        [],
      ]) {
        assert.equal(
          resolveListGroupFlush(invalid),
          true,
          `flush must default to true for ${String(invalid)}`
        );
      }

      assert.equal(
        listGroupVariants({ flush: null as unknown as boolean }),
        listGroupVariants({ flush: true })
      );
      assert.equal(
        listGroupVariants({ flush: 'false' as unknown as boolean }),
        listGroupVariants({ flush: true })
      );
    });

    it('validates ListGroupItem tone, density, divider, and interactive variants', () => {
      assert.equal(resolveListGroupItemTone('default'), 'default');
      assert.equal(resolveListGroupItemTone('active'), 'active');
      assert.equal(resolveListGroupItemTone('muted'), 'muted');
      for (const invalid of [
        undefined,
        null,
        '',
        'ACTIVE',
        'toString',
        'constructor',
        '__proto__',
        'valueOf',
        123,
        {},
      ]) {
        assert.equal(resolveListGroupItemTone(invalid), 'default');
      }

      assert.equal(resolveListGroupItemDensity('comfortable'), 'comfortable');
      assert.equal(resolveListGroupItemDensity('compact'), 'compact');
      for (const invalid of [
        undefined,
        null,
        '',
        'COMPACT',
        'toString',
        'constructor',
        '__proto__',
        123,
        {},
      ]) {
        assert.equal(resolveListGroupItemDensity(invalid), 'comfortable');
      }

      assert.equal(resolveListGroupItemDivider(true), true);
      for (const invalid of [false, undefined, null, 'true', 1, {}, []]) {
        assert.equal(resolveListGroupItemDivider(invalid), false);
      }

      assert.equal(resolveListGroupItemInteractive(false), false);
      assert.equal(resolveListGroupItemInteractive(true), true);
      for (const invalid of [undefined, null, 'false', 0, '', {}, []]) {
        assert.equal(resolveListGroupItemInteractive(invalid), true);
      }

      // Prototype-inherited variant values are ignored by listGroupVariants / listGroupItemVariants.
      const inheritedListGroup = Object.create({ flush: false }) as Record<
        string,
        unknown
      >;
      assert.equal(
        listGroupVariants(
          inheritedListGroup as Parameters<typeof listGroupVariants>[0]
        ),
        listGroupVariants({ flush: true })
      );

      const inheritedItem = Object.create({
        tone: 'active',
        density: 'compact',
        divider: true,
        interactive: false,
      }) as Record<string, unknown>;
      assert.equal(
        listGroupItemVariants(
          inheritedItem as Parameters<typeof listGroupItemVariants>[0]
        ),
        listGroupItemVariants()
      );
    });

    it('normalizes Skeleton aria-hidden (boolean | "true" | "false", default true)', () => {
      assert.equal(resolveSkeletonAriaHidden(true), true);
      assert.equal(resolveSkeletonAriaHidden(false), false);
      assert.equal(resolveSkeletonAriaHidden('true'), 'true');
      assert.equal(resolveSkeletonAriaHidden('false'), 'false');

      for (const invalid of [
        undefined,
        null,
        '',
        'TRUE',
        'FALSE',
        'yes',
        'no',
        '0',
        '1',
        0,
        1,
        Number.NaN,
        {},
        [],
      ]) {
        assert.equal(
          resolveSkeletonAriaHidden(invalid),
          true,
          `aria-hidden must default to true for ${String(invalid)}`
        );

        const html = renderToStaticMarkup(
          React.createElement(Skeleton, {
            'aria-hidden': invalid as unknown as boolean,
          })
        );
        assert.match(html, /\baria-hidden="true"/);
      }
    });

    it('drops non-string className values passed directly to ListGroup, ListGroupItem, and Skeleton', () => {
      assert.equal(resolveListGroupClassName('px-2'), 'px-2');
      assert.equal(resolveSkeletonClassName('h-4'), 'h-4');

      const cyclic: unknown[] = ['x'];
      cyclic.push(cyclic);

      for (const bad of [null, undefined, 123, true, {}, cyclic]) {
        assert.equal(resolveListGroupClassName(bad), undefined);
        assert.equal(resolveSkeletonClassName(bad), undefined);

        assert.doesNotThrow(() => {
          renderToStaticMarkup(
            React.createElement(ListGroup, {
              className: bad as unknown as string,
            })
          );
          renderToStaticMarkup(
            React.createElement(ListGroupItem, {
              className: bad as unknown as string,
            })
          );
          renderToStaticMarkup(
            React.createElement(Skeleton, {
              className: bad as unknown as string,
            })
          );
        });
      }
    });
  });

  describe('strict asChild === true and single valid element fallback', () => {
    it('treats non-true asChild values as false and renders native div', () => {
      assert.equal(resolveListGroupItemAsChild(true), true);
      for (const nonTrue of [false, undefined, null, 'true', 1, {}, []]) {
        assert.equal(resolveListGroupItemAsChild(nonTrue), false);
        const html = renderToStaticMarkup(
          React.createElement(
            ListGroupItem,
            { asChild: nonTrue as unknown as boolean },
            'Plain text'
          )
        );
        assert.match(html, /^<div\b/);
        assert.match(html, /data-slot="list-group-item"/);
        assert.match(html, />Plain text<\/div>$/);
      }
    });

    it('slots onto single valid React element children and safely falls back to div otherwise', () => {
      const CustomLink = ({ children, ...rest }: React.ComponentProps<'a'>) =>
        React.createElement('a', rest, children);
      const ForwardedBtn = React.forwardRef<
        HTMLButtonElement,
        React.ComponentProps<'button'>
      >(function ForwardedBtn(props, ref) {
        return React.createElement('button', { ...props, ref });
      });
      const MemoSpan = React.memo(function MemoSpan(
        props: React.ComponentProps<'span'>
      ) {
        return React.createElement('span', props);
      });

      for (const validChild of [
        React.createElement('button', { type: 'button' }, 'Btn'),
        React.createElement('a', { href: '/items/1' }, 'Link'),
        React.createElement(CustomLink, { href: '/items/2' }, 'Custom'),
        React.createElement(ForwardedBtn, { type: 'button' }, 'Fwd'),
        React.createElement(MemoSpan, null, 'Memo'),
      ]) {
        assert.equal(canSlotListGroupItemChild(validChild), true);
        const html = renderToStaticMarkup(
          React.createElement(ListGroupItem, { asChild: true }, validChild)
        );
        assert.doesNotMatch(html, /^<div\b/);
        assert.match(html, /data-slot="list-group-item"/);
      }

      // Invalid / multi / primitive / Fragment / Slottable children must fall back to <div>
      // instead of letting @radix-ui/react-slot throw during SSR.
      const fallbackCases: Array<{ label: string; children: React.ReactNode }> =
        [
          { label: 'undefined', children: undefined },
          { label: 'null', children: null },
          { label: 'false', children: false },
          { label: 'true', children: true },
          { label: 'number 0', children: 0 },
          { label: 'plain text', children: 'Plain text' },
          {
            label: 'multiple elements',
            children: [
              React.createElement('span', { key: 'a' }, 'A'),
              React.createElement('span', { key: 'b' }, 'B'),
            ],
          },
          {
            label: 'single-element array',
            children: [React.createElement('span', { key: 'only' }, 'Only')],
          },
          {
            label: 'React.Fragment',
            children: React.createElement(
              React.Fragment,
              null,
              React.createElement('button', { type: 'button' }, 'Inside frag')
            ),
          },
          {
            label: 'bare Radix Slottable with text',
            children: React.createElement(Slottable, null, 'Not an element'),
          },
        ];

      for (const testCase of fallbackCases) {
        assert.equal(
          canSlotListGroupItemChild(testCase.children),
          false,
          `canSlotListGroupItemChild must reject ${testCase.label}`
        );
        const html = renderToStaticMarkup(
          React.createElement(
            ListGroupItem,
            { asChild: true },
            testCase.children
          )
        );
        assert.match(
          html,
          /^<div\b/,
          `ListGroupItem(asChild=true) must fall back to <div> for ${testCase.label}`
        );
        assert.match(html, /data-slot="list-group-item"/);
      }

      // Hostile revoked Proxy, null/undefined/array props, or throwing descriptor traps.
      assert.equal(canSlotListGroupItemChild(makeRevokedProxy({})), false);

      for (const badProps of [null, undefined, [], 'not-object']) {
        const badElement = {
          $$typeof: Symbol.for('react.transitional.element'),
          type: 'button',
          key: null,
          props: badProps,
        };
        assert.equal(canSlotListGroupItemChild(badElement), false);
      }

      const forgedElement = {
        $$typeof: Symbol.for('react.transitional.element'),
        type: 'button',
        key: null,
        props: makeRevokedProxy({}),
      };
      assert.equal(canSlotListGroupItemChild(forgedElement), false);

      const throwingPropsElement = {
        $$typeof: Symbol.for('react.transitional.element'),
        type: 'button',
        key: null,
      };
      Object.defineProperty(throwingPropsElement, 'props', {
        enumerable: true,
        get() {
          throw new Error('hostile props getter');
        },
      });
      assert.equal(canSlotListGroupItemChild(throwingPropsElement), false);

      const throwingPropsDescriptorChild = React.createElement(
        'button',
        null,
        'Trap'
      );
      const proxiedPropsElement = {
        ...throwingPropsDescriptorChild,
        props: new Proxy(
          {},
          {
            getOwnPropertyDescriptor() {
              throw new Error('hostile props descriptor trap');
            },
          }
        ),
      };
      assert.equal(canSlotListGroupItemChild(proxiedPropsElement), false);

      const proxiedElement = new Proxy(
        React.createElement('button', { type: 'button' }, 'Trap'),
        {
          getOwnPropertyDescriptor(_target, prop) {
            if (prop === 'ref') {
              throw new Error('hostile element ref descriptor trap');
            }
            return Reflect.getOwnPropertyDescriptor(_target, prop);
          },
        }
      );
      assert.equal(canSlotListGroupItemChild(proxiedElement), false);
      const trapFallbackHtml = renderToStaticMarkup(
        React.createElement(ListGroupItem, { asChild: true }, proxiedElement)
      );
      assert.match(trapFallbackHtml, /^<div\b[^>]*data-slot="list-group-item"/);
    });
  });

  describe('listGroupVariants and listGroupItemVariants cyclic, sparse, and budgeted class hardening', () => {
    it('handles null, undefined, primitives, arrays, revoked proxies, and throwing getters safely', () => {
      const defaultGroup = listGroupVariants();
      const defaultItem = listGroupItemVariants();

      for (const badInput of [
        undefined,
        null,
        'flush',
        42,
        true,
        ['flush'],
        makeRevokedProxy({ flush: false }),
      ]) {
        assert.equal(
          listGroupVariants(
            badInput as unknown as Parameters<typeof listGroupVariants>[0]
          ),
          defaultGroup
        );
        assert.equal(
          listGroupItemVariants(
            badInput as unknown as Parameters<typeof listGroupItemVariants>[0]
          ),
          defaultItem
        );
      }

      const throwingGroup = {};
      for (const key of ['flush', 'class', 'className']) {
        Object.defineProperty(throwingGroup, key, {
          enumerable: true,
          get() {
            throw new Error(`boom-${key}`);
          },
        });
      }
      assert.equal(
        listGroupVariants(
          throwingGroup as Parameters<typeof listGroupVariants>[0]
        ),
        defaultGroup
      );

      const throwingItem = {};
      for (const key of [
        'tone',
        'density',
        'divider',
        'interactive',
        'class',
        'className',
      ]) {
        Object.defineProperty(throwingItem, key, {
          enumerable: true,
          get() {
            throw new Error(`boom-${key}`);
          },
        });
      }
      assert.equal(
        listGroupItemVariants(
          throwingItem as Parameters<typeof listGroupItemVariants>[0]
        ),
        defaultItem
      );
    });

    it('breaks self-referential and mutual cycles while preserving shared DAG subtrees', () => {
      const cyclic: unknown[] = ['x'];
      cyclic.push(cyclic, cyclic);

      const start = performance.now();
      const groupRes = listGroupVariants({
        flush: true,
        className: cyclic as unknown as string,
      });
      const itemRes = listGroupItemVariants({
        tone: 'muted',
        class: cyclic as unknown as string,
      });
      const elapsedMs = performance.now() - start;

      assert.ok(groupRes.endsWith(' x'));
      assert.ok(itemRes.endsWith(' x'));
      assert.ok(
        elapsedMs < 250,
        `cyclic arrays must terminate immediately (took ${elapsedMs.toFixed(2)}ms)`
      );

      const a: unknown[] = ['alpha'];
      const b: unknown[] = ['beta', a];
      a.push(b, 'gamma');
      assert.ok(
        listGroupVariants({
          flush: true,
          className: a as unknown as string,
        }).endsWith(' alpha beta gamma')
      );

      const sharedLeaf = ['px-2', 'py-1'];
      const sharedDict = { 'shadow-sm': true, hidden: false };
      const dag = [sharedLeaf, sharedDict, sharedLeaf, sharedDict];
      assert.ok(
        listGroupItemVariants({
          className: dag as unknown as string,
        }).endsWith(' px-2 py-1 shadow-sm px-2 py-1 shadow-sm')
      );

      // Exponential DAG terminates within node/part budget.
      let expDag: unknown[] = ['z'];
      for (let i = 0; i < 14; i += 1) {
        expDag = [expDag, expDag];
      }
      const expStart = performance.now();
      const expRes = listGroupVariants({
        className: expDag as unknown as string,
      });
      assert.ok(performance.now() - expStart < 250);
      const zCount = expRes.split(' ').filter((t) => t === 'z').length;
      assert.ok(zCount >= 1 && zCount <= 64);
    });

    it('scans 10M-length sparse arrays with zero hole reads, ascending numeric order, and bounded traversal', () => {
      const sparse = new Array<unknown>(10_000_000);
      sparse[9_999_999] = 'tail-cls';
      sparse[2] = 'second-cls';
      sparse[10] = 'tenth-cls';
      sparse[0] = 'first-cls';
      (sparse as unknown as Record<string, unknown>).nonIndexProp = 'ignored';
      (sparse as unknown as Record<string, unknown>)['01'] = 'leading-zero';
      (sparse as unknown as Record<string, unknown>)['4294967295'] =
        'uint32-max';

      const readKeys: (string | symbol)[] = [];
      const guardedSparse = new Proxy(sparse, {
        get(target, prop, receiver) {
          readKeys.push(prop);
          return Reflect.get(target, prop, receiver);
        },
      });

      const start = performance.now();
      const result = listGroupVariants({
        className: guardedSparse as unknown as string,
      });
      assert.ok(performance.now() - start < 250);
      assert.ok(result.endsWith(' first-cls second-cls tenth-cls tail-cls'));
      assert.deepEqual(readKeys, ['0', '2', '10', '9999999']);

      // Empty 10M sparse array triggers zero reads.
      const emptyReads: (string | symbol)[] = [];
      const emptySparse = new Proxy(new Array<unknown>(10_000_000), {
        get(target, prop, receiver) {
          emptyReads.push(prop);
          return Reflect.get(target, prop, receiver);
        },
      });
      assert.equal(
        listGroupItemVariants({
          className: emptySparse as unknown as string,
        }),
        listGroupItemVariants()
      );
      assert.deepEqual(emptyReads, []);

      // Oversized dense array caps reads and parts.
      const hugeDense = Array.from({ length: 5_000 }, (_, i) => `cls-${i}`);
      let denseReads = 0;
      const trackedDense = new Proxy(hugeDense, {
        get(target, prop, receiver) {
          denseReads += 1;
          return Reflect.get(target, prop, receiver);
        },
      });
      const baseTokens = listGroupVariants().split(' ').length;
      const denseAdded = listGroupVariants({
        className: trackedDense as unknown as string,
      })
        .split(' ')
        .slice(baseTokens);
      assert.equal(denseAdded.length, 64);
      assert.equal(denseAdded[0], 'cls-0');
      assert.equal(denseAdded[63], 'cls-63');
      assert.ok(denseReads <= 128);

      // Depth-16 array short-circuits before reading elements.
      let depth16Reads = 0;
      const depth16Leaf = new Proxy(['leaf-0', 'leaf-1'], {
        get(target, prop, receiver) {
          depth16Reads += 1;
          return Reflect.get(target, prop, receiver);
        },
      });
      let nested: unknown = [depth16Leaf];
      for (let i = 0; i < 15; i += 1) {
        nested = [nested];
      }
      assert.equal(
        listGroupVariants({ className: nested as unknown as string }),
        listGroupVariants()
      );
      assert.equal(depth16Reads, 0);

      // Empty-string dictionary key getter must not run; revoked Proxy in array is skipped.
      let emptyKeyRead = false;
      const dictWithEmptyKey: Record<string, unknown> = { 'px-2': true };
      Object.defineProperty(dictWithEmptyKey, '', {
        enumerable: true,
        get() {
          emptyKeyRead = true;
          throw new Error('empty key getter must not run');
        },
      });
      assert.ok(
        listGroupItemVariants({
          className: [
            dictWithEmptyKey,
            makeRevokedProxy(['secret']),
            'py-1',
          ] as unknown as string,
        }).endsWith(' px-2 py-1')
      );
      assert.equal(emptyKeyRead, false);
    });
  });

  describe('prototype pollution, controlled attribute stripping, and throwing getters', () => {
    it('strips forbidden, controlled, and non-canonical keys without mutating caller input', () => {
      const groupPayload = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof","DATA-SLOT":"SPOOF","class":"spoof-cls","CLASS":"SPOOF-CLS","FLUSH":false,"Flush":false,"flush":false,"TONE":"active","DENSITY":"compact","DIVIDER":true,"INTERACTIVE":false,"ASCHILD":true,"CLASSNAME":"bad","classname":"bad2","className":"kept-cn","REF":"bad-ref","Ref":"bad-ref2","CHILDREN":"bad-child","id":"lg-1","role":"listbox"}'
      ) as Record<string, unknown>;

      const safeGroup = omitControlledListGroupProps(groupPayload);
      assert.equal(Object.getPrototypeOf(safeGroup), Object.prototype);
      assert.equal((safeGroup as { polluted?: unknown }).polluted, undefined);
      for (const stripped of [
        '__proto__',
        'constructor',
        'prototype',
        'data-slot',
        'DATA-SLOT',
        'class',
        'CLASS',
        'FLUSH',
        'Flush',
        'TONE',
        'DENSITY',
        'DIVIDER',
        'INTERACTIVE',
        'ASCHILD',
        'CLASSNAME',
        'classname',
        'REF',
        'Ref',
        'CHILDREN',
      ]) {
        assert.equal(
          Object.hasOwn(safeGroup, stripped),
          false,
          `omitControlledListGroupProps must strip ${stripped}`
        );
      }
      assert.equal(safeGroup.flush, false);
      assert.equal(safeGroup.className, 'kept-cn');
      assert.equal(safeGroup.id, 'lg-1');
      assert.equal(safeGroup.role, 'listbox');
      assert.equal(Object.hasOwn(groupPayload, '__proto__'), true);

      const itemPayload = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof","DATA-SLOT":"SPOOF","class":"spoof-cls","CLASS":"SPOOF-CLS","flush":false,"FLUSH":false,"TONE":"active","Tone":"muted","tone":"active","DENSITY":"compact","density":"compact","DIVIDER":true,"divider":true,"INTERACTIVE":false,"interactive":false,"ASCHILD":true,"aschild":true,"asChild":true,"CLASSNAME":"bad","className":"kept-item","REF":"bad-ref","CHILDREN":"bad-child","id":"li-1"}'
      ) as Record<string, unknown>;

      const safeItem = omitControlledListGroupItemProps(itemPayload);
      assert.equal(Object.getPrototypeOf(safeItem), Object.prototype);
      for (const stripped of [
        '__proto__',
        'constructor',
        'prototype',
        'data-slot',
        'DATA-SLOT',
        'class',
        'CLASS',
        'flush',
        'FLUSH',
        'TONE',
        'Tone',
        'DENSITY',
        'DIVIDER',
        'INTERACTIVE',
        'ASCHILD',
        'aschild',
        'CLASSNAME',
        'REF',
        'CHILDREN',
      ]) {
        assert.equal(
          Object.hasOwn(safeItem, stripped),
          false,
          `omitControlledListGroupItemProps must strip ${stripped}`
        );
      }
      assert.equal(safeItem.tone, 'active');
      assert.equal(safeItem.density, 'compact');
      assert.equal(safeItem.divider, true);
      assert.equal(safeItem.interactive, false);
      assert.equal(safeItem.asChild, true);
      assert.equal(safeItem.className, 'kept-item');
      assert.equal(safeItem.id, 'li-1');

      const skPayload = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof","DATA-SLOT":"SPOOF","class":"spoof-cls","CLASS":"SPOOF-CLS","ARIA-HIDDEN":false,"Aria-Hidden":false,"aria-hidden":false,"CLASSNAME":"bad","className":"h-4","REF":"bad-ref","CHILDREN":"bad-child","id":"sk-1"}'
      ) as Record<string, unknown>;

      const safeSk = omitControlledSkeletonProps(skPayload);
      assert.equal(Object.getPrototypeOf(safeSk), Object.prototype);
      for (const stripped of [
        '__proto__',
        'constructor',
        'prototype',
        'data-slot',
        'DATA-SLOT',
        'class',
        'CLASS',
        'ARIA-HIDDEN',
        'Aria-Hidden',
        'CLASSNAME',
        'REF',
        'CHILDREN',
      ]) {
        assert.equal(
          Object.hasOwn(safeSk, stripped),
          false,
          `omitControlledSkeletonProps must strip ${stripped}`
        );
      }
      assert.equal(safeSk['aria-hidden'], false);
      assert.equal(safeSk.className, 'h-4');
      assert.equal(safeSk.id, 'sk-1');
    });

    it('never invokes getters on skipped keys and survives throwing getters, primitives, arrays, and revoked proxies', () => {
      const invoked: string[] = [];
      const hostile = Object.create(null) as Record<string, unknown>;
      hostile.id = 'safe-id';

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
        'ARIA-HIDDEN',
        'FLUSH',
        'TONE',
        'ASCHILD',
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
        'flush',
        'tone',
        'density',
        'divider',
        'interactive',
        'asChild',
        'aria-hidden',
        'className',
        'ref',
      ]) {
        Object.defineProperty(hostile, throwingKey, {
          enumerable: true,
          get() {
            throw new Error(`throwing getter on ${throwingKey}`);
          },
        });
      }

      assert.deepEqual(omitControlledListGroupProps(hostile), {
        id: 'safe-id',
      });
      assert.deepEqual(omitControlledListGroupItemProps(hostile), {
        id: 'safe-id',
      });
      assert.deepEqual(omitControlledSkeletonProps(hostile), { id: 'safe-id' });

      // Skipped-key getters for each component must not be invoked during SSR.
      const groupSkipped: string[] = [];
      const hostileGroup = Object.create(null) as Record<string, unknown>;
      hostileGroup.id = 'g-safe';
      for (const key of [
        '__proto__',
        'data-slot',
        'DATA-SLOT',
        'class',
        'FLUSH',
        'CLASSNAME',
        'REF',
      ]) {
        Object.defineProperty(hostileGroup, key, {
          enumerable: true,
          get() {
            groupSkipped.push(key);
            throw new Error(`must not read ${key}`);
          },
        });
      }
      const groupHtml = renderToStaticMarkup(
        ListGroup(hostileGroup as unknown as ListGroupProps)
      );
      assert.deepEqual(groupSkipped, []);
      assert.match(groupHtml, /data-slot="list-group"/);
      assert.match(groupHtml, /id="g-safe"/);

      const itemSkipped: string[] = [];
      const hostileItem = Object.create(null) as Record<string, unknown>;
      hostileItem.id = 'li-safe';
      for (const key of [
        '__proto__',
        'constructor',
        'prototype',
        'data-slot',
        'DATA-SLOT',
        'class',
        'CLASS',
        'flush',
        'FLUSH',
        'TONE',
        'DENSITY',
        'DIVIDER',
        'INTERACTIVE',
        'ASCHILD',
        'CLASSNAME',
        'REF',
        'CHILDREN',
      ]) {
        Object.defineProperty(hostileItem, key, {
          enumerable: true,
          get() {
            itemSkipped.push(key);
            throw new Error(`must not read ${key}`);
          },
        });
      }
      const itemHtml = renderToStaticMarkup(
        ListGroupItem(hostileItem as unknown as ListGroupItemProps)
      );
      assert.deepEqual(itemSkipped, []);
      assert.match(itemHtml, /data-slot="list-group-item"/);
      assert.match(itemHtml, /id="li-safe"/);

      const skeletonSkipped: string[] = [];
      const hostileSkeleton = Object.create(null) as Record<string, unknown>;
      hostileSkeleton.id = 'sk-safe';
      for (const key of [
        '__proto__',
        'constructor',
        'prototype',
        'data-slot',
        'DATA-SLOT',
        'class',
        'CLASS',
        'ARIA-HIDDEN',
        'Aria-Hidden',
        'CLASSNAME',
        'REF',
        'CHILDREN',
      ]) {
        Object.defineProperty(hostileSkeleton, key, {
          enumerable: true,
          get() {
            skeletonSkipped.push(key);
            throw new Error(`must not read ${key}`);
          },
        });
      }
      const skHtml = renderToStaticMarkup(
        Skeleton(hostileSkeleton as unknown as SkeletonProps)
      );
      assert.deepEqual(skeletonSkipped, []);
      assert.match(skHtml, /data-slot="skeleton"/);
      assert.match(skHtml, /aria-hidden="true"/);
      assert.match(skHtml, /id="sk-safe"/);

      // Single-invocation getter discipline: each kept canonical prop is read at most once.
      const readCounts: Record<string, number> = {};
      const makeCounted = (entries: Record<string, unknown>) => {
        const obj: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(entries)) {
          readCounts[key] = 0;
          Object.defineProperty(obj, key, {
            enumerable: true,
            get() {
              readCounts[key] = (readCounts[key] ?? 0) + 1;
              return value;
            },
          });
        }
        return obj;
      };

      const lgCounted = makeCounted({
        flush: false,
        className: 'custom-lg',
        ref: { current: null },
        children: 'Group child',
      });
      renderToStaticMarkup(ListGroup(lgCounted as unknown as ListGroupProps));
      assert.deepEqual(readCounts, {
        flush: 1,
        className: 1,
        ref: 1,
        children: 1,
      });

      const liReadCounts: Record<string, number> = {};
      const liCounted: Record<string, unknown> = {};
      for (const [key, value] of Object.entries({
        tone: 'active',
        density: 'compact',
        divider: true,
        interactive: false,
        asChild: false,
        className: 'custom-li',
        ref: { current: null },
        children: 'Item child',
      })) {
        liReadCounts[key] = 0;
        Object.defineProperty(liCounted, key, {
          enumerable: true,
          get() {
            liReadCounts[key] = (liReadCounts[key] ?? 0) + 1;
            return value;
          },
        });
      }
      renderToStaticMarkup(
        ListGroupItem(liCounted as unknown as ListGroupItemProps)
      );
      assert.deepEqual(liReadCounts, {
        tone: 1,
        density: 1,
        divider: 1,
        interactive: 1,
        asChild: 1,
        className: 1,
        ref: 1,
        children: 1,
      });

      const skReadCounts: Record<string, number> = {};
      const skCounted: Record<string, unknown> = {};
      for (const [key, value] of Object.entries({
        'aria-hidden': false,
        className: 'h-4',
        ref: { current: null },
      })) {
        skReadCounts[key] = 0;
        Object.defineProperty(skCounted, key, {
          enumerable: true,
          get() {
            skReadCounts[key] = (skReadCounts[key] ?? 0) + 1;
            return value;
          },
        });
      }
      renderToStaticMarkup(Skeleton(skCounted as unknown as SkeletonProps));
      assert.deepEqual(skReadCounts, {
        'aria-hidden': 1,
        className: 1,
        ref: 1,
      });

      // Null, undefined, primitives, arrays, and revoked Proxy inputs never throw.
      for (const badProps of [
        null,
        undefined,
        'text',
        123,
        ['a'],
        makeRevokedProxy({ id: 'secret' }),
      ]) {
        assert.deepEqual(
          omitControlledListGroupProps(badProps as Record<string, unknown>),
          {}
        );
        assert.deepEqual(
          omitControlledListGroupItemProps(badProps as Record<string, unknown>),
          {}
        );
        assert.deepEqual(
          omitControlledSkeletonProps(badProps as Record<string, unknown>),
          {}
        );
        assert.match(
          renderToStaticMarkup(
            ListGroup(badProps as unknown as ListGroupProps)
          ),
          /^<div data-slot="list-group"/
        );
        assert.match(
          renderToStaticMarkup(
            ListGroupItem(badProps as unknown as ListGroupItemProps)
          ),
          /^<div data-slot="list-group-item"/
        );
        assert.match(
          renderToStaticMarkup(Skeleton(badProps as unknown as SkeletonProps)),
          /^<div data-slot="skeleton" aria-hidden="true"/
        );
      }

      // Note: invoked may include non-skipped keys across sibling checks above;
      // ensure forbidden prototype keys were never invoked anywhere.
      for (const forbidden of [
        '__proto__',
        'constructor',
        'prototype',
        'data-slot',
        'DATA-SLOT',
        'class',
        'CLASS',
      ]) {
        assert.equal(invoked.includes(forbidden), false);
      }
    });

    it('prevents data-slot overwrites and prototype leaks during SSR on native and asChild Slot renders', () => {
      const hostileSlotProps = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"x","prototype":"y","data-slot":"spoof","DATA-SLOT":"SPOOF","class":"spoof-cls","asChild":true,"id":"a-1"}'
      ) as Record<string, unknown>;
      hostileSlotProps.children = React.createElement(
        'a',
        { href: '/p/1' },
        'Product'
      );

      const html = renderToStaticMarkup(
        ListGroupItem(hostileSlotProps as unknown as ListGroupItemProps)
      );
      assert.match(html, /^<a\b/);
      assert.match(html, /data-slot="list-group-item"/);
      assert.doesNotMatch(html, /data-slot="spoof"/);
      assert.doesNotMatch(html, /spoof-cls/);
      assert.match(html, /id="a-1"/);
      assert.match(html, /href="\/p\/1"/);
    });
  });

  describe('React 19 ref sanitization across ListGroup, ListGroupItem, and Skeleton', () => {
    it('accepts valid callback, writable object, setter, and bounded prototype refs', () => {
      const cbRef = (_node: HTMLDivElement | null) => {};
      const writableRef = { current: null as HTMLDivElement | null };

      const frozenSetterRef = Object.freeze(
        Object.defineProperty({}, 'current', {
          enumerable: true,
          get() {
            return null;
          },
          set(_val: HTMLDivElement | null) {},
        })
      );

      const protoWritableBase = { current: null as HTMLDivElement | null };
      const protoWritableRef = buildDeepProtoChain(32, protoWritableBase);

      const protoSetterBase = Object.defineProperty({}, 'current', {
        enumerable: true,
        get() {
          return null;
        },
        set(_val: HTMLDivElement | null) {},
      });
      const nonExtensibleProtoSetterRef = Object.preventExtensions(
        buildDeepProtoChain(32, protoSetterBase)
      );

      for (const validRef of [
        cbRef,
        writableRef,
        frozenSetterRef,
        protoWritableRef,
        nonExtensibleProtoSetterRef,
      ]) {
        assert.equal(sanitizeListGroupRef(validRef), validRef);
        assert.equal(sanitizeSkeletonRef(validRef), validRef);
      }

      // Verify JSX elements forward valid refs on ListGroup, ListGroupItem (native + Slot), and Skeleton.
      const lgEl = ListGroup({ ref: writableRef }) as React.ReactElement<{
        ref?: unknown;
      }>;
      assert.equal(lgEl.props.ref, writableRef);

      const liNativeEl = ListGroupItem({
        ref: writableRef,
      }) as React.ReactElement<{ ref?: unknown }>;
      assert.equal(liNativeEl.props.ref, writableRef);

      const liSlotEl = ListGroupItem({
        asChild: true,
        ref: cbRef,
        children: React.createElement('button', { type: 'button' }, 'Opt'),
      }) as React.ReactElement<{ ref?: unknown }>;
      assert.equal(liSlotEl.props.ref, cbRef);

      const skEl = Skeleton({ ref: writableRef }) as React.ReactElement<{
        ref?: unknown;
      }>;
      assert.equal(skEl.props.ref, writableRef);
    });

    it('drops frozen, non-writable, deep-proto, array, primitive, and revoked Proxy refs', () => {
      const frozenWritable = Object.freeze({ current: null });
      const readOnlyOwn = Object.defineProperty({}, 'current', {
        value: null,
        writable: false,
        enumerable: true,
      });
      const getterOnlyOwn = Object.defineProperty({}, 'current', {
        get() {
          return null;
        },
        enumerable: true,
      });
      const nonExtensibleProtoWritable = Object.preventExtensions(
        Object.create({ current: null })
      );
      const tooDeepProto = buildDeepProtoChain(33, { current: null });
      const revokedObjProxy = makeRevokedProxy({ current: null });
      const revokedFnProxy = makeRevokedProxy(() => {});
      const throwingTrapProxy = new Proxy(
        { current: null },
        {
          getOwnPropertyDescriptor() {
            throw new Error('hostile descriptor trap');
          },
        }
      );

      for (const badRef of [
        null,
        undefined,
        'ref-string',
        123,
        true,
        Symbol('ref'),
        [],
        {},
        frozenWritable,
        readOnlyOwn,
        getterOnlyOwn,
        nonExtensibleProtoWritable,
        tooDeepProto,
        revokedObjProxy,
        revokedFnProxy,
        throwingTrapProxy,
      ]) {
        assert.equal(sanitizeListGroupRef(badRef), undefined);
        assert.equal(sanitizeSkeletonRef(badRef), undefined);
      }

      const lgEl = ListGroup({
        ref: frozenWritable as unknown as React.Ref<HTMLDivElement>,
      }) as React.ReactElement<{ ref?: unknown }>;
      assert.equal(lgEl.props.ref, undefined);

      const liSlotEl = ListGroupItem({
        asChild: true,
        ref: revokedFnProxy as unknown as React.Ref<HTMLDivElement>,
        children: React.createElement('button', { type: 'button' }, 'Opt'),
      }) as React.ReactElement<{ ref?: unknown }>;
      assert.equal(liSlotEl.props.ref, undefined);

      const skEl = Skeleton({
        ref: tooDeepProto as unknown as React.Ref<HTMLDivElement>,
      }) as React.ReactElement<{ ref?: unknown }>;
      assert.equal(skEl.props.ref, undefined);
    });
  });
});
