import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  Sheet,
  SheetTitle,
  omitControlledSheetProps,
  type SheetProps,
} from '../sheet';

const HERE = dirname(fileURLToPath(import.meta.url));
const SHEET_PATH = join(HERE, '..', 'sheet.tsx');
const TEST_PATH = fileURLToPath(import.meta.url);

// Compile-time guard: SheetProps must omit role, aria-modal, closedby, and closedBy.
type AssertTrue<T extends true> = T;
type _NoRole = AssertTrue<'role' extends keyof SheetProps ? false : true>;
type _NoAriaModal = AssertTrue<
  'aria-modal' extends keyof SheetProps ? false : true
>;
type _NoClosedByLower = AssertTrue<
  'closedby' extends keyof SheetProps ? false : true
>;
type _NoClosedByCamel = AssertTrue<
  'closedBy' extends keyof SheetProps ? false : true
>;

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

describe('Sheet Wave 177 controlled prop guard parity (DOS/Rate#5755)', () => {
  describe('static hygiene guards', () => {
    it('contains zero em-dashes, en-dashes, HTML dash entities, or 10-point scale strings', () => {
      const tenScaleRe = new RegExp(`/${'10'}`);
      for (const filePath of [SHEET_PATH, TEST_PATH]) {
        const src = readFileSync(filePath, 'utf8');
        assert.equal(
          /[\u2013\u2014]|&[mn]dash;/i.test(src),
          false,
          `${filePath} must contain zero Unicode em-dashes, en-dashes, or HTML dash entities`
        );
        assert.equal(
          tenScaleRe.test(src),
          false,
          `${filePath} must contain zero 10-point scale strings`
        );
      }
    });
  });

  describe('omitControlledSheetProps', () => {
    it('strips open, role, and aria-modal without mutating caller input', () => {
      const input: Record<string, unknown> = {
        open: true,
        role: 'alert',
        'aria-modal': 'false',
        id: 'kept',
      };

      const filtered = omitControlledSheetProps(input);
      assert.notEqual(filtered, input);
      assert.deepEqual(filtered, { id: 'kept' });
      assert.equal(input.open, true);
      assert.equal(input.role, 'alert');
      assert.equal(input['aria-modal'], 'false');
      assert.equal(input.id, 'kept');
    });

    it('strips open, role, and aria-modal alongside closedby, closedBy, data-slot, and data-side', () => {
      const onKeyDown = () => {};
      const input: Record<string, unknown> = {
        id: 'sheet-all',
        'data-testid': 'all-guarded',
        open: true,
        role: 'region',
        'aria-modal': 'true',
        closedby: 'any',
        closedBy: 'any',
        'data-slot': 'spoofed',
        'data-side': 'left',
        onKeyDown,
      };

      const filtered = omitControlledSheetProps(input);
      assert.notEqual(filtered, input);
      assert.deepEqual(filtered, {
        id: 'sheet-all',
        'data-testid': 'all-guarded',
        onKeyDown,
      });
    });

    it('strips each newly guarded key individually, including falsy and undefined values', () => {
      const cases: Array<Record<string, unknown>> = [
        { open: false, id: 'a' },
        { open: undefined, id: 'b' },
        { role: '', id: 'c' },
        { role: 'alert', id: 'd' },
        { 'aria-modal': false, id: 'e' },
        { 'aria-modal': 'false', id: 'f' },
      ];

      for (const input of cases) {
        const filtered = omitControlledSheetProps(input);
        assert.notEqual(filtered, input);
        assert.deepEqual(filtered, { id: input.id });
        assert.equal(Object.hasOwn(filtered, 'open'), false);
        assert.equal(Object.hasOwn(filtered, 'role'), false);
        assert.equal(Object.hasOwn(filtered, 'aria-modal'), false);
      }
    });

    it('preserves fast-path reference return when no controlled key is present', () => {
      const clean: Record<string, unknown> = {
        id: 'clean-sheet',
        'data-testid': 'clean',
        'aria-describedby': 'sheet-desc',
      };
      assert.equal(omitControlledSheetProps(clean), clean);
    });

    it('preserves hostile getter, null-prototype, revoked proxy, and __proto__ safety when new keys trigger filtering', () => {
      const nullProto = Object.create(null) as Record<string, unknown>;
      nullProto.id = 'np';
      nullProto.open = true;
      nullProto.role = 'alert';
      nullProto['aria-modal'] = 'false';
      assert.deepEqual(omitControlledSheetProps(nullProto), { id: 'np' });

      const hostile: Record<string, unknown> = {
        id: 'safe-prop',
        role: 'alert',
        'aria-modal': 'false',
      };
      Object.defineProperty(hostile, 'explosive', {
        enumerable: true,
        get() {
          throw new Error('getter exploded');
        },
      });
      assert.deepEqual(omitControlledSheetProps(hostile), { id: 'safe-prop' });

      const revoked = makeRevokedProxy({
        id: 'x',
        open: true,
        role: 'alert',
        'aria-modal': 'false',
      });
      assert.deepEqual(omitControlledSheetProps(revoked), {});

      const parsedWithProto = JSON.parse(
        '{"__proto__":{"polluted":true},"open":true,"role":"alert","aria-modal":"false","id":"safe"}'
      ) as Record<string, unknown>;
      const sanitized = omitControlledSheetProps(parsedWithProto);
      assert.equal(Object.getPrototypeOf(sanitized), Object.prototype);
      assert.equal((sanitized as { polluted?: unknown }).polluted, undefined);
      assert.equal(sanitized.id, 'safe');
      assert.equal(Object.hasOwn(sanitized, 'open'), false);
      assert.equal(Object.hasOwn(sanitized, 'role'), false);
      assert.equal(Object.hasOwn(sanitized, 'aria-modal'), false);
    });
  });

  describe('Sheet SSR markup runtime guard', () => {
    it('omits spoofed role="alert" and aria-modal="false" from <dialog>', () => {
      const spoofed = {
        role: 'alert',
        'aria-modal': 'false',
        'data-testid': 'alert-spoofed-sheet',
      } as unknown as Partial<SheetProps>;

      const html = renderToStaticMarkup(
        React.createElement(
          Sheet,
          {
            open: true,
            onOpenChange: () => {},
            ...spoofed,
          },
          React.createElement(SheetTitle, null, 'Filters')
        )
      );

      assert.match(html, /^<dialog\b/);
      assert.doesNotMatch(html, /\brole=/i);
      assert.doesNotMatch(html, /\baria-modal=/i);
      assert.doesNotMatch(html, /^<dialog\b[^>]*\bopen(?=[=\s>])/i);
      assert.match(html, /\bdata-slot="sheet"/);
      assert.match(html, /\bdata-testid="alert-spoofed-sheet"/);
    });

    it('omits spoofed role="region" and aria-modal="false" from <dialog>', () => {
      const spoofed = {
        role: 'region',
        'aria-modal': 'false',
      } as unknown as Partial<SheetProps>;

      const html = renderToStaticMarkup(
        React.createElement(
          Sheet,
          {
            open: true,
            onOpenChange: () => {},
            ...spoofed,
          },
          React.createElement(SheetTitle, null, 'Details')
        )
      );

      assert.match(html, /^<dialog\b/);
      assert.doesNotMatch(html, /\brole=/i);
      assert.doesNotMatch(html, /\baria-modal=/i);
      assert.match(html, /\bdata-slot="sheet"/);
    });

    it('omits all spoofed controlled attributes together while enforcing Sheet managed attributes', () => {
      const spoofedAll = {
        role: 'dialog',
        'aria-modal': 'true',
        closedby: 'any',
        closedBy: 'any',
        'data-slot': 'spoofed',
        'data-side': 'left',
        id: 'kept-sheet-id',
      } as unknown as Partial<SheetProps>;

      const html = renderToStaticMarkup(
        React.createElement(
          Sheet,
          {
            open: false,
            onOpenChange: () => {},
            dismissible: false,
            side: 'bottom',
            ...spoofedAll,
          },
          React.createElement(SheetTitle, null, 'Locked drawer')
        )
      );

      assert.match(html, /^<dialog\b/);
      assert.doesNotMatch(html, /\brole=/i);
      assert.doesNotMatch(html, /\baria-modal=/i);
      assert.doesNotMatch(html, /^<dialog\b[^>]*\bopen(?=[=\s>])/i);
      assert.match(html, /\bclosedby="none"/);
      assert.doesNotMatch(html, /\bclosedby="any"/i);
      assert.match(html, /\bdata-slot="sheet"/);
      assert.doesNotMatch(html, /\bdata-slot="spoofed"/);
      assert.match(html, /\bdata-side="bottom"/);
      assert.doesNotMatch(html, /\bdata-side="left"/);
      assert.match(html, /\bid="kept-sheet-id"/);
    });
  });
});
