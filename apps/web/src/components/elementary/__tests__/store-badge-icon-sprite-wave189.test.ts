import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
} from '@/lib/client-guards';
import { resolveStoreBrand, type StoreBrandMeta } from '@/lib/store-brands';
import {
  SPRITE_ICON_NAMES,
  SingleStarTile,
  SpriteIcon,
  StarRow,
  isSpriteIconName,
  type SpriteIconName,
} from '../IconSprite';
import StoreBadge, {
  StoreLogoIcon,
  resolveStoreBadgeSize,
  resolveStoreLogoIconSize,
  type StoreBadgeProps,
  type StoreLogoIconProps,
  type StoreLogoIconSize,
} from '../StoreBadge';

const HERE = dirname(fileURLToPath(import.meta.url));
const STORE_BADGE_PATH = join(HERE, '..', 'StoreBadge.tsx');
const ICON_SPRITE_PATH = join(HERE, '..', 'IconSprite.tsx');
const TEST_PATH = fileURLToPath(import.meta.url);

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

function makeRevokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

function assertCleanMarkup(html: string, context: string): void {
  assert.equal(
    HAS_LONE_SURROGATE_RE.test(html),
    false,
    `${context}: must not emit lone UTF-16 surrogates`
  );
  assert.equal(
    HAS_CONTROL_CHAR_RE.test(html),
    false,
    `${context}: must not emit ASCII or C1 control characters`
  );
}

describe('StoreBadge and IconSprite Wave 189 hardening (DOS/Rate#5920)', () => {
  describe('static source hygiene and RSC safety invariants', () => {
    it('keeps StoreBadge.tsx, IconSprite.tsx, and tests free of em/en-dashes, client directives, and 10-point strings', () => {
      const tenScaleRe = new RegExp(`/${'10'}`);
      for (const filePath of [STORE_BADGE_PATH, ICON_SPRITE_PATH, TEST_PATH]) {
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
        ['StoreBadge.tsx', STORE_BADGE_PATH],
        ['IconSprite.tsx', ICON_SPRITE_PATH],
      ] as const) {
        const src = readFileSync(filePath, 'utf8');
        const code = stripComments(src);
        assert.doesNotMatch(
          code,
          /['"]use client['"]/,
          `${label} must remain 100% RSC-safe without a use client directive`
        );
        assert.doesNotMatch(
          code,
          /\buse(?:State|Effect|LayoutEffect|Memo|Callback|Ref|Reducer|Context)\s*\(/,
          `${label} must not call client React hooks`
        );
        assert.match(
          code,
          /from\s+['"]@\/lib\/client-guards['"]/,
          `${label} must reuse shared @/lib/client-guards helpers`
        );
      }

      const storeBadgeCode = stripComments(
        readFileSync(STORE_BADGE_PATH, 'utf8')
      );
      assert.match(
        storeBadgeCode,
        /Object\.create\(null\)/,
        'StoreBadge.tsx must use a null-prototype lookup map for size classes'
      );

      assert.equal(
        Object.isFrozen(SPRITE_ICON_NAMES),
        true,
        'SPRITE_ICON_NAMES must be frozen'
      );
    });
  });

  describe('StoreLogoIcon hardening', () => {
    it('renders all 6 allowed sizes cleanly and falls back to xs on prototype keys or invalid values', () => {
      const expectedSizeTokens: Record<StoreLogoIconSize, string> = {
        '2xs': 'h-[16px] w-[16px] rounded-[4px] text-[9px]',
        xs: 'h-[18px] w-[18px] rounded-[5px] text-[9px]',
        sm: 'h-[20px] w-[20px] rounded-[5px] text-[10px]',
        md: 'h-[40px] w-[40px] rounded-[10px] text-[14px]',
        lg: 'h-[56px] w-[56px] rounded-[14px] text-[18px]',
        xl: 'h-[72px] w-[72px] rounded-[16px] text-[24px]',
      };

      for (const [size, expectedClass] of Object.entries(
        expectedSizeTokens
      ) as [StoreLogoIconSize, string][]) {
        assert.equal(resolveStoreLogoIconSize(size), size);
        const html = renderToStaticMarkup(
          React.createElement(StoreLogoIcon, { platform: 'shopee', size })
        );
        assert.ok(
          html.includes(expectedClass),
          `size=${size} must include ${expectedClass}`
        );
        assert.match(html, /\baria-hidden="true"/);
        assert.match(html, /\bdata-store-brand="shopee"/);
        assert.match(html, />S<\/span>$/);
        assertCleanMarkup(html, `StoreLogoIcon(size=${size})`);
      }

      const hostileSizes: unknown[] = [
        'toString',
        '__proto__',
        'constructor',
        'prototype',
        'valueOf',
        'hasOwnProperty',
        'xxl',
        '',
        ' XS ',
        null,
        undefined,
        0,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        {},
        [],
        makeRevokedProxy({}),
      ];

      for (const badSize of hostileSizes) {
        assert.equal(resolveStoreLogoIconSize(badSize), 'xs');
        const html = renderToStaticMarkup(
          React.createElement(StoreLogoIcon, {
            platform: 'shopee',
            size: badSize as StoreLogoIconSize,
          })
        );
        assert.ok(
          html.includes(expectedSizeTokens.xs),
          `hostile size ${typeof badSize === 'string' ? badSize : typeof badSize} must fall back to xs`
        );
        assert.equal(
          html.includes('function'),
          false,
          'prototype method stringification must never leak into className'
        );
        assertCleanMarkup(html, 'StoreLogoIcon(hostileSize)');
      }
    });

    it('validates optional brand safely (plain/null-proto records, throwing getters, revoked Proxies, prototype fields, and sanitization)', () => {
      const validCustomBrand: StoreBrandMeta = {
        key: 'customstore',
        label: 'Custom Store',
        monogram: 'CS',
        badgeClass: 'bg-emerald-700 text-zinc-50',
        isMarketplace: false,
      };
      const customHtml = renderToStaticMarkup(
        React.createElement(StoreLogoIcon, {
          platform: 'shopee',
          brand: validCustomBrand,
        })
      );
      assert.match(customHtml, /\bdata-store-brand="customstore"/);
      assert.ok(customHtml.includes('bg-emerald-700 text-zinc-50'));
      assert.match(customHtml, />CS<\/span>$/);

      // Null-prototype record with valid own string fields is accepted and sanitized.
      const nullProtoBrand = Object.assign(Object.create(null) as object, {
        key: 'mybrand\u0000\uD800',
        label: 'My\u0007 Brand\uDFFF',
        monogram: 'M\u001BB\uD800',
        badgeClass: 'bg-sky-700\n  text-zinc-50\u0000\uDFFF',
        isMarketplace: true,
      }) as StoreBrandMeta;
      const nullProtoHtml = renderToStaticMarkup(
        React.createElement(StoreLogoIcon, {
          platform: 'shopee',
          brand: nullProtoBrand,
        })
      );
      assert.match(nullProtoHtml, /\bdata-store-brand="mybrand"/);
      assert.ok(nullProtoHtml.includes('bg-sky-700 text-zinc-50'));
      assert.match(nullProtoHtml, />MB<\/span>$/);
      assertCleanMarkup(nullProtoHtml, 'StoreLogoIcon(nullProtoBrand)');

      // Inherited (non-own) fields on a prototype-delegated object must fall back.
      const inheritedBrand = Object.create(validCustomBrand) as StoreBrandMeta;

      // Class instance must fail isPlainRecord and fall back.
      class BrandClass {
        key = 'classbrand';
        label = 'Class Brand';
        monogram = 'CB';
        badgeClass = 'bg-red-700';
        isMarketplace = false;
      }

      // Throwing getters on each brand property must fall back without throwing.
      const makeThrowingBrand = (
        field: 'key' | 'label' | 'monogram' | 'badgeClass'
      ): StoreBrandMeta => {
        const obj: Record<string, unknown> = {
          key: 'good',
          label: 'Good',
          monogram: 'GD',
          badgeClass: 'bg-zinc-700',
          isMarketplace: false,
        };
        Object.defineProperty(obj, field, {
          enumerable: true,
          get() {
            throw new Error(`boom:${field}`);
          },
        });
        return obj as unknown as StoreBrandMeta;
      };

      const invalidBrands: unknown[] = [
        null,
        undefined,
        'shopee',
        42,
        true,
        [],
        new Date(),
        new Map(),
        new BrandClass(),
        inheritedBrand,
        makeRevokedProxy(validCustomBrand),
        makeThrowingBrand('key'),
        makeThrowingBrand('label'),
        makeThrowingBrand('monogram'),
        makeThrowingBrand('badgeClass'),
        {
          key: '__proto__',
          label: 'Evil',
          monogram: 'EV',
          badgeClass: 'bg-zinc-700',
          isMarketplace: false,
        },
        {
          key: 'constructor',
          label: 'Evil',
          monogram: 'EV',
          badgeClass: 'bg-zinc-700',
          isMarketplace: false,
        },
        {
          key: 'toString',
          label: 'Evil',
          monogram: 'EV',
          badgeClass: 'bg-zinc-700',
          isMarketplace: false,
        },
        {
          key: '\u0000\uD800   ',
          label: 'Empty Key',
          monogram: 'EK',
          badgeClass: 'bg-zinc-700',
          isMarketplace: false,
        },
        {
          key: 'validkey',
          label: 'Valid',
          monogram: '\u0000\uDFFF',
          badgeClass: 'bg-zinc-700',
          isMarketplace: false,
        },
        {
          key: 123,
          label: 'NonStringKey',
          monogram: 'NS',
          badgeClass: 'bg-zinc-700',
          isMarketplace: false,
        },
        {
          key: 'missing-label',
          monogram: 'ML',
          badgeClass: 'bg-zinc-700',
          isMarketplace: false,
        },
      ];

      for (const badBrand of invalidBrands) {
        const html = renderToStaticMarkup(
          React.createElement(StoreLogoIcon, {
            platform: 'lazada',
            brand: badBrand as StoreBrandMeta,
          })
        );
        assert.match(
          html,
          /\bdata-store-brand="lazada"/,
          'invalid brand must fall back to resolveStoreBrand(platform)'
        );
        assert.match(html, />L<\/span>$/);
        assertCleanMarkup(html, 'StoreLogoIcon(invalidBrand)');
      }
    });

    it('enforces strict boolean semantics (=== true) for withBrandAttr and sanitizes className and hostile props', () => {
      // Omitted (undefined) defaults to true.
      const defaultHtml = renderToStaticMarkup(
        React.createElement(StoreLogoIcon, { platform: 'tiki' })
      );
      assert.match(defaultHtml, /\bdata-store-brand="tiki"/);

      // Explicit true emits data-store-brand.
      const explicitTrueHtml = renderToStaticMarkup(
        React.createElement(StoreLogoIcon, {
          platform: 'tiki',
          withBrandAttr: true,
        })
      );
      assert.match(explicitTrueHtml, /\bdata-store-brand="tiki"/);

      // Explicit false and every non-boolean truthy/falsy runtime value omit data-store-brand.
      for (const nonTrue of [
        false,
        'false',
        'true',
        1,
        0,
        null,
        {},
        [],
        Number.NaN,
      ]) {
        const html = renderToStaticMarkup(
          React.createElement(StoreLogoIcon, {
            platform: 'tiki',
            withBrandAttr: nonTrue as unknown as boolean,
          })
        );
        assert.doesNotMatch(
          html,
          /\bdata-store-brand=/,
          `withBrandAttr=${String(nonTrue)} must not emit data-store-brand`
        );
      }

      // className sanitization against control chars, lone surrogates, and non-strings.
      const dirtyClassHtml = renderToStaticMarkup(
        React.createElement(StoreLogoIcon, {
          platform: 'shopee',
          className: '  mt-1\u0000\n  ring-1\uD800\u001B  \uDFFF ',
        })
      );
      assert.ok(dirtyClassHtml.includes('mt-1 ring-1'));
      assertCleanMarkup(dirtyClassHtml, 'StoreLogoIcon(dirtyClassName)');

      const nonStringClassHtml = renderToStaticMarkup(
        React.createElement(StoreLogoIcon, {
          platform: 'shopee',
          className: 123 as unknown as string,
        })
      );
      assert.equal(nonStringClassHtml.includes('123'), false);

      // Direct invocation with revoked Proxy or throwing getter on props object.
      const revokedPropsHtml = renderToStaticMarkup(
        StoreLogoIcon(makeRevokedProxy({ platform: 'shopee' }))
      );
      assert.match(revokedPropsHtml, /\bdata-store-brand="store"/);
      assert.match(revokedPropsHtml, />ST<\/span>$/);

      const throwingProps = { platform: 'shopee' } as Record<string, unknown>;
      Object.defineProperty(throwingProps, 'brand', {
        enumerable: true,
        get() {
          throw new Error('boom:brand');
        },
      });
      Object.defineProperty(throwingProps, 'className', {
        enumerable: true,
        get() {
          throw new Error('boom:className');
        },
      });
      const throwingPropsHtml = renderToStaticMarkup(
        StoreLogoIcon(throwingProps as unknown as StoreLogoIconProps)
      );
      assert.match(throwingPropsHtml, /\bdata-store-brand="shopee"/);
      assertCleanMarkup(throwingPropsHtml, 'StoreLogoIcon(throwingProps)');
    });
  });

  describe('StoreBadge hardening', () => {
    it('normalizes size to xs|sm, enforces strict boolean showSeller, and sanitizes locale, className, and text', () => {
      assert.equal(resolveStoreBadgeSize('sm'), 'sm');
      assert.equal(resolveStoreBadgeSize('xs'), 'xs');
      for (const badSize of [
        '2xs',
        'md',
        'lg',
        'xl',
        'toString',
        '__proto__',
        'constructor',
        null,
        undefined,
        123,
        makeRevokedProxy({}),
      ]) {
        assert.equal(resolveStoreBadgeSize(badSize), 'xs');
      }

      // Valid marketplace with distinct seller (default showSeller=true).
      const smHtml = renderToStaticMarkup(
        React.createElement(StoreBadge, {
          platform: 'shopee',
          merchantName: 'Cửa Hàng Chính Hãng',
          locale: 'en',
          size: 'sm',
          className: 'custom-badge',
        })
      );
      assert.match(smHtml, /\bdata-store-brand="shopee"/);
      assert.ok(smHtml.includes('text-[13px]'));
      assert.ok(smHtml.includes('h-[20px] w-[20px]'));
      assert.ok(smHtml.includes('custom-badge'));
      assert.ok(smHtml.includes('Cửa Hàng Chính Hãng'));
      assert.match(smHtml, /\blang="vi"/);
      assertCleanMarkup(smHtml, 'StoreBadge(valid sm)');

      // Non-sm sizes normalize to xs (both text and nested icon).
      for (const badSize of [
        'md',
        'xl',
        'toString',
        '__proto__',
        'constructor',
      ]) {
        const html = renderToStaticMarkup(
          React.createElement(StoreBadge, {
            platform: 'shopee',
            size: badSize as 'xs' | 'sm',
          })
        );
        assert.ok(html.includes('text-[12px]'), `size=${badSize} text xs`);
        assert.ok(
          html.includes('h-[18px] w-[18px]'),
          `size=${badSize} nested icon xs`
        );
      }

      // Strict boolean semantics for showSeller: omitted and true show seller;
      // false and non-boolean truthy values hide seller.
      const defaultSellerHtml = renderToStaticMarkup(
        React.createElement(StoreBadge, {
          platform: 'shopee',
          merchantName: 'Flagship Mall',
        })
      );
      assert.ok(defaultSellerHtml.includes('Flagship Mall'));

      const trueSellerHtml = renderToStaticMarkup(
        React.createElement(StoreBadge, {
          platform: 'shopee',
          merchantName: 'Flagship Mall',
          showSeller: true,
        })
      );
      assert.ok(trueSellerHtml.includes('Flagship Mall'));

      for (const nonTrue of [
        false,
        'false',
        'true',
        1,
        0,
        null,
        {},
        [],
        Number.NaN,
      ]) {
        const html = renderToStaticMarkup(
          React.createElement(StoreBadge, {
            platform: 'shopee',
            merchantName: 'Flagship Mall',
            showSeller: nonTrue as unknown as boolean,
          })
        );
        assert.equal(
          html.includes('· Flagship Mall'),
          false,
          `showSeller=${String(nonTrue)} must hide seller span`
        );
      }

      // Locale sanitization: valid vi omits lang="vi", dirty en sanitizes, control-only/non-string omits lang.
      const viLocaleHtml = renderToStaticMarkup(
        React.createElement(StoreBadge, {
          platform: 'tgdd',
          locale: 'vi-VN',
        })
      );
      assert.doesNotMatch(viLocaleHtml, /\blang=/);

      const dirtyEnLocaleHtml = renderToStaticMarkup(
        React.createElement(StoreBadge, {
          platform: 'tgdd',
          locale: ' en\u0000\uD800 ',
        })
      );
      assert.match(dirtyEnLocaleHtml, /\blang="vi"/);
      assertCleanMarkup(dirtyEnLocaleHtml, 'StoreBadge(dirtyEnLocale)');

      for (const badLocale of [
        '',
        '   ',
        '\u0000\u001B\uDFFF\uD800',
        '\uD800',
        '\uDFFF',
        123,
        true,
        {},
        makeRevokedProxy({}),
      ]) {
        const html = renderToStaticMarkup(
          React.createElement(StoreBadge, {
            platform: 'tgdd',
            locale: badLocale as unknown as string,
          })
        );
        assert.doesNotMatch(
          html,
          /\blang=/,
          'invalid or control-only locale must not trigger lang override'
        );
        assertCleanMarkup(html, 'StoreBadge(badLocale)');
      }

      // Control chars, lone surrogates, prototype keys, and hostile props in platform/merchantName/className.
      const hostileTextHtml = renderToStaticMarkup(
        React.createElement(StoreBadge, {
          platform: 'shopee\u0000\uD800',
          merchantName: 'Seller\u0007\nName\uDFFF',
          className: 'px-2\u0000\uD800\tpy-1',
        })
      );
      assert.match(hostileTextHtml, /\bdata-store-brand="shopee"/);
      assert.ok(hostileTextHtml.includes('px-2 py-1'));
      assert.ok(hostileTextHtml.includes('Seller'));
      assertCleanMarkup(hostileTextHtml, 'StoreBadge(hostileText)');

      for (const protoPlatform of ['__proto__', 'constructor', 'toString']) {
        const html = renderToStaticMarkup(
          React.createElement(StoreBadge, { platform: protoPlatform })
        );
        assert.match(html, /\bdata-store-brand="store"/);
        assert.ok(html.includes('>Store<'));
        assertCleanMarkup(html, `StoreBadge(${protoPlatform})`);
      }

      const revokedBadgeHtml = renderToStaticMarkup(
        StoreBadge(makeRevokedProxy({ platform: 'shopee' }))
      );
      assert.match(revokedBadgeHtml, /\bdata-store-brand="store"/);
      assertCleanMarkup(revokedBadgeHtml, 'StoreBadge(revokedProps)');

      // Verify pre-resolved brand from resolveStoreBrand renders cleanly inside StoreLogoIcon.
      const shopeeBrand = resolveStoreBrand('shopee');
      const preResolvedHtml = renderToStaticMarkup(
        React.createElement(StoreLogoIcon, {
          platform: 'shopee',
          brand: shopeeBrand,
          size: 'md',
        })
      );
      assert.match(preResolvedHtml, /\bdata-store-brand="shopee"/);
      assert.ok(preResolvedHtml.includes('h-[40px] w-[40px]'));
    });

    it('ignores throwing getters on StoreBadge props object', () => {
      const hostileProps = { platform: 'tiki' } as Record<string, unknown>;
      Object.defineProperty(hostileProps, 'merchantName', {
        enumerable: true,
        get() {
          throw new Error('boom:merchantName');
        },
      });
      Object.defineProperty(hostileProps, 'locale', {
        enumerable: true,
        get() {
          throw new Error('boom:locale');
        },
      });
      Object.defineProperty(hostileProps, 'showSeller', {
        enumerable: true,
        get() {
          throw new Error('boom:showSeller');
        },
      });
      const html = renderToStaticMarkup(
        StoreBadge(hostileProps as unknown as StoreBadgeProps)
      );
      assert.match(html, /\bdata-store-brand="tiki"/);
      assert.ok(html.includes('>Tiki<'));
      assertCleanMarkup(html, 'StoreBadge(throwingProps)');
    });
  });

  describe('SpriteIcon hardening', () => {
    it('renders every allowlisted sprite icon and returns null for invalid or prototype names', () => {
      for (const name of SPRITE_ICON_NAMES) {
        assert.equal(isSpriteIconName(name), true);
        const html = renderToStaticMarkup(
          React.createElement(SpriteIcon, { name })
        );
        assert.match(html, /^<svg\b[^>]*viewBox="0 0 16 16"/);
        assert.match(html, /\bheight="1em"/);
        assert.match(html, /\bwidth="1em"/);
        assert.match(html, /\baria-hidden="true"/);
        assert.ok(
          html.includes(
            `<use href="/img/icons.svg?v=3#rate-icon-${name}"></use>`
          ) ||
            html.includes(`<use href="/img/icons.svg?v=3#rate-icon-${name}"/>`),
          `${name} must reference /img/icons.svg?v=3#rate-icon-${name}`
        );
        assertCleanMarkup(html, `SpriteIcon(${name})`);
      }

      const invalidNames: unknown[] = [
        'toString',
        '__proto__',
        'constructor',
        'prototype',
        'valueOf',
        'hasOwnProperty',
        '',
        'unknown',
        'star ',
        ' star',
        'star#evil',
        'star\u0000',
        'star\uD800',
        null,
        undefined,
        0,
        123,
        true,
        Symbol('star'),
        {},
        [],
        makeRevokedProxy({}),
      ];

      for (const badName of invalidNames) {
        assert.equal(isSpriteIconName(badName), false);
        const html = renderToStaticMarkup(
          React.createElement(SpriteIcon, {
            name: badName as unknown as SpriteIconName,
          })
        );
        assert.equal(
          html,
          '',
          `invalid name ${typeof badName === 'string' ? JSON.stringify(badName) : typeof badName} must render null`
        );
      }

      // Direct calls with revoked Proxy, null, array, or throwing name getter return null.
      assert.equal(
        SpriteIcon(
          makeRevokedProxy({ name: 'star' }) as { name: SpriteIconName }
        ),
        null
      );
      assert.equal(
        SpriteIcon(null as unknown as { name: SpriteIconName }),
        null
      );
      assert.equal(SpriteIcon([] as unknown as { name: SpriteIconName }), null);
      const throwingNameProps = {};
      Object.defineProperty(throwingNameProps, 'name', {
        enumerable: true,
        get() {
          throw new Error('boom:name');
        },
      });
      assert.equal(
        SpriteIcon(throwingNameProps as unknown as { name: SpriteIconName }),
        null
      );
    });

    it('strips viewBox, children, dangerouslySetInnerHTML, class, prototype keys, and throwing getters', () => {
      // viewBox, dangerouslySetInnerHTML, children, and raw class overrides are blocked.
      const hostileSvgProps: Record<string, unknown> = {
        name: 'star',
        viewBox: '0 0 999 999',
        viewbox: '0 0 888 888',
        VIEWBOX: '0 0 777 777',
        dangerouslySetInnerHTML: { __html: '<script>alert(1)</script>' },
        dangerouslysetinnerhtml: { __html: '<img src=x onerror=alert(1)>' },
        class: 'raw-class-bypass',
        classname: 'wrong-case-class',
        className: 'safe-icon',
        toString: 'evil-to-string',
        valueOf: 'evil-value-of',
        hasOwnProperty: 'evil-has-own',
        constructor: 'evil-constructor',
        prototype: 'evil-prototype',
        'data-testid': 'hardened-icon',
      };
      Object.defineProperty(hostileSvgProps, '__proto__', {
        value: 'evil-proto',
        enumerable: true,
        configurable: true,
      });

      const html = renderToStaticMarkup(
        React.createElement(
          SpriteIcon,
          hostileSvgProps as unknown as React.ComponentProps<typeof SpriteIcon>,
          React.createElement('script', null, 'alert(1)')
        )
      );
      assert.match(html, /\bviewBox="0 0 16 16"/);
      assert.equal(html.includes('999'), false);
      assert.equal(html.includes('888'), false);
      assert.equal(html.includes('777'), false);
      assert.equal(html.includes('<script'), false);
      assert.equal(html.includes('onerror'), false);
      assert.equal(html.includes('raw-class-bypass'), false);
      assert.equal(html.includes('wrong-case-class'), false);
      assert.equal(html.includes('evil-'), false);
      assert.match(html, /\bclass="safe-icon"/);
      assert.match(html, /\bdata-testid="hardened-icon"/);
      assert.ok(html.includes('href="/img/icons.svg?v=3#rate-icon-star"'));
      assertCleanMarkup(html, 'SpriteIcon(hostileOverrides)');

      // Inherited prototype props on direct call are ignored.
      const proto = {
        viewBox: '0 0 500 500',
        dangerouslySetInnerHTML: { __html: '<b>injected</b>' },
        'data-inherited': 'nope',
      };
      const delegated = Object.assign(Object.create(proto) as object, {
        name: 'bell',
        className: 'own-cls',
      });
      const delegatedHtml = renderToStaticMarkup(
        SpriteIcon(
          delegated as unknown as React.ComponentProps<typeof SpriteIcon>
        )
      );
      assert.match(delegatedHtml, /\bviewBox="0 0 16 16"/);
      assert.equal(delegatedHtml.includes('injected'), false);
      assert.equal(delegatedHtml.includes('data-inherited'), false);
      assert.match(delegatedHtml, /\bclass="own-cls"/);

      // Throwing getters on forwarded and controlled props are skipped safely.
      const getterProps: Record<string, unknown> = {
        name: 'shieldCheck',
        'data-ok': 'yes',
      };
      for (const badKey of [
        'className',
        'aria-label',
        'aria-labelledby',
        'aria-hidden',
        'width',
        'height',
        'role',
        'id',
        'style',
        'data-boom',
      ]) {
        Object.defineProperty(getterProps, badKey, {
          enumerable: true,
          get() {
            throw new Error(`boom:${badKey}`);
          },
        });
      }
      const getterHtml = renderToStaticMarkup(
        SpriteIcon(
          getterProps as unknown as React.ComponentProps<typeof SpriteIcon>
        )
      );
      assert.match(getterHtml, /\bviewBox="0 0 16 16"/);
      assert.match(getterHtml, /\bheight="1em"/);
      assert.match(getterHtml, /\bwidth="1em"/);
      assert.match(getterHtml, /\baria-hidden="true"/);
      assert.match(getterHtml, /\bdata-ok="yes"/);
      assertCleanMarkup(getterHtml, 'SpriteIcon(throwingGetters)');

      // Hostile object values (revoked Proxy, throwing toString, non-plain style) do not crash SSR.
      const throwingToString = {
        toString() {
          throw new Error('boom:toString');
        },
      };
      const styleWithHostileField: Record<string, unknown> = {
        opacity: 0.8,
        marginTop: Number.NaN,
        color: 'currentColor\u0000\uD800',
      };
      Object.defineProperty(styleWithHostileField, 'background', {
        enumerable: true,
        get() {
          throw new Error('boom:style');
        },
      });
      const hostileValuesHtml = renderToStaticMarkup(
        React.createElement(SpriteIcon, {
          name: 'bell',
          id: throwingToString as unknown as string,
          style: styleWithHostileField as React.CSSProperties,
          strokeWidth: Number.NaN,
          ...({
            'data-revoked': makeRevokedProxy({}),
            'data-inf': Number.POSITIVE_INFINITY,
          } as Record<string, unknown>),
        })
      );
      assert.match(hostileValuesHtml, /\bstroke-width="0"/);
      assert.equal(hostileValuesHtml.includes('NaN'), false);
      assert.equal(hostileValuesHtml.includes('Infinity'), false);
      assert.match(hostileValuesHtml, /opacity:0\.8/);
      assert.match(hostileValuesHtml, /color:currentColor/);
      assertCleanMarkup(hostileValuesHtml, 'SpriteIcon(hostileValues)');

      const revokedStyleHtml = renderToStaticMarkup(
        React.createElement(SpriteIcon, {
          name: 'bell',
          style: makeRevokedProxy({}) as React.CSSProperties,
        })
      );
      assert.doesNotMatch(revokedStyleHtml, /\bstyle=/);

      // CSS injection and hostile keys/values inside style, plus hostile prop keys and ref edge cases.
      const hostileStyleAndKeysHtml = renderToStaticMarkup(
        React.createElement(SpriteIcon, {
          name: 'bell',
          style: {
            color: 'red; background-image: url(https://evil.com/x)',
            backgroundImage: 'u\u0000rl(https://evil.com/track)',
            fontFamily: 'expression(alert(1))',
            content: '@import url(https://evil.com/a.css)',
            margin: '1px /* comment */',
            padding: '1px { color: red }',
            ['color:red;background:url(https://evil.com);--a']: '1',
            ['color\u0000\uD800']: 'red',
            ['--x\u0007\uDFFF']: '1',
            '--safe-token': '12px',
            opacity: 0.75,
          } as unknown as React.CSSProperties,
          ...({
            ['data-bad\u0000\uD800']: 'nope',
            ['data-evil" onclick="x']: 'nope',
            'data-safe-key': 'ok',
          } as Record<string, unknown>),
        })
      );
      assert.equal(hostileStyleAndKeysHtml.includes('evil.com'), false);
      assert.equal(hostileStyleAndKeysHtml.includes('expression('), false);
      assert.equal(hostileStyleAndKeysHtml.includes('@import'), false);
      assert.equal(hostileStyleAndKeysHtml.includes('background-image'), false);
      assert.equal(hostileStyleAndKeysHtml.includes('onclick'), false);
      assert.match(hostileStyleAndKeysHtml, /--safe-token:12px/);
      assert.match(hostileStyleAndKeysHtml, /opacity:0\.75/);
      assert.match(hostileStyleAndKeysHtml, /\bdata-safe-key="ok"/);
      assertCleanMarkup(
        hostileStyleAndKeysHtml,
        'SpriteIcon(hostileStyleAndKeys)'
      );

      // Ref validation: frozen ref, revoked Proxy ref, and non-object ref do not crash; valid ref/callback ref render cleanly.
      const frozenRef = Object.freeze({ current: null });
      const mutableRef = React.createRef<SVGSVGElement>();
      const callbackRef = () => undefined;
      for (const candidateRef of [
        frozenRef,
        makeRevokedProxy({ current: null }),
        123,
        [],
        mutableRef,
        callbackRef,
      ]) {
        const refHtml = renderToStaticMarkup(
          React.createElement(SpriteIcon, {
            name: 'star',
            ref: candidateRef as React.Ref<SVGSVGElement>,
          })
        );
        assert.match(refHtml, /\bviewBox="0 0 16 16"/);
        assertCleanMarkup(refHtml, 'SpriteIcon(refValidation)');
      }
    });

    it('validates finite positive width/height or safe CSS length strings and falls back to 1em', () => {
      const validCases: ReadonlyArray<
        readonly [number | string, number | string, string, string]
      > = [
        [16, 20, '16', '20'],
        [14.5, 12.25, '14.5', '12.25'],
        ['1.25rem', '20px', '1.25rem', '20px'],
        ['100%', '.5em', '100%', '.5em'],
        [' 18px ', ' 0.875em ', '18px', '0.875em'],
      ];
      for (const [w, h, expectedW, expectedH] of validCases) {
        const html = renderToStaticMarkup(
          React.createElement(SpriteIcon, {
            name: 'grid',
            width: w,
            height: h,
          })
        );
        assert.match(
          html,
          new RegExp(`\\bwidth="${expectedW.replace('.', '\\.')}"`)
        );
        assert.match(
          html,
          new RegExp(`\\bheight="${expectedH.replace('.', '\\.')}"`)
        );
      }

      const invalidDimensions: unknown[] = [
        0,
        -0,
        -16,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        '',
        '   ',
        '0',
        '0px',
        '0.0em',
        '.0px',
        '-1em',
        '-16',
        '+16',
        'NaN',
        'Infinity',
        '1e5px',
        '16px;fill:red',
        'calc(100% - 2px)',
        'url(#evil)',
        '16px\u0000',
        '16px\uD800',
        '1'.repeat(40) + 'px',
        null,
        undefined,
        true,
        {},
        [],
        makeRevokedProxy({}),
      ];

      for (const badDim of invalidDimensions) {
        const html = renderToStaticMarkup(
          React.createElement(SpriteIcon, {
            name: 'grid',
            width: badDim as unknown as number,
            height: badDim as unknown as number,
          })
        );
        assert.match(html, /\bwidth="1em"/);
        assert.match(html, /\bheight="1em"/);
        assertCleanMarkup(html, 'SpriteIcon(invalidDimension)');
      }
    });

    it('sanitizes className/aria-label/aria-labelledby and applies decorative vs labeled ARIA defaults', () => {
      // Unlabeled decorative icon defaults to aria-hidden="true".
      const decorativeHtml = renderToStaticMarkup(
        React.createElement(SpriteIcon, { name: 'bell' })
      );
      assert.match(decorativeHtml, /\baria-hidden="true"/);
      assert.doesNotMatch(decorativeHtml, /\baria-label=/);

      // Labeled via aria-label omits aria-hidden and sanitizes control chars / lone surrogates.
      const labeledHtml = renderToStaticMarkup(
        React.createElement(SpriteIcon, {
          name: 'patchCheckFill',
          'aria-label': '  Verified\u0000\n  merchant\uDFFF\uD800  ',
          className: '  icon-ok\u001B\ttext-sm\uD800 ',
        })
      );
      assert.doesNotMatch(labeledHtml, /\baria-hidden=/);
      assert.match(labeledHtml, /\baria-label="Verified merchant"/);
      assert.match(labeledHtml, /\bclass="icon-ok text-sm"/);
      assertCleanMarkup(labeledHtml, 'SpriteIcon(labeled)');

      // Labeled via aria-labelledby omits aria-hidden and sanitizes value.
      const labelledByHtml = renderToStaticMarkup(
        React.createElement(SpriteIcon, {
          name: 'bellFill',
          'aria-labelledby': '  title-1\u0000  title-2\uD800 ',
        })
      );
      assert.doesNotMatch(labelledByHtml, /\baria-hidden=/);
      assert.match(labelledByHtml, /\baria-labelledby="title-1 title-2"/);
      assertCleanMarkup(labelledByHtml, 'SpriteIcon(labelledBy)');

      // role="img" omits aria-hidden, whereas decorative roles keep aria-hidden="true".
      const roleImgHtml = renderToStaticMarkup(
        React.createElement(SpriteIcon, { name: 'star', role: 'img' })
      );
      assert.doesNotMatch(roleImgHtml, /\baria-hidden=/);
      assert.match(roleImgHtml, /\brole="img"/);

      const rolePresentationHtml = renderToStaticMarkup(
        React.createElement(SpriteIcon, {
          name: 'star',
          role: 'presentation',
        })
      );
      assert.match(rolePresentationHtml, /\baria-hidden="true"/);

      // Empty, whitespace-only, control-only, lone-surrogate-only, or non-string labels fall back to decorative aria-hidden="true".
      for (const emptyLabel of [
        '',
        '   ',
        '\u0000\u0007\uDFFF\uD800',
        '\uD800',
        '\uDFFF',
        42,
        true,
        {},
        makeRevokedProxy({}),
      ]) {
        const html = renderToStaticMarkup(
          React.createElement(SpriteIcon, {
            name: 'bell',
            'aria-label': emptyLabel as unknown as string,
            'aria-labelledby': emptyLabel as unknown as string,
          })
        );
        assert.match(html, /\baria-hidden="true"/);
        assert.doesNotMatch(html, /\baria-label=/);
        assert.doesNotMatch(html, /\baria-labelledby=/);
        assertCleanMarkup(html, 'SpriteIcon(emptyLabel)');
      }

      // Explicit aria-hidden overrides are preserved (false/'false' and true/'true').
      const explicitFalseHtml = renderToStaticMarkup(
        React.createElement(SpriteIcon, {
          name: 'bell',
          'aria-hidden': false,
        })
      );
      assert.match(explicitFalseHtml, /\baria-hidden="false"/);

      const explicitFalseStrHtml = renderToStaticMarkup(
        React.createElement(SpriteIcon, {
          name: 'bell',
          'aria-hidden': 'false',
        })
      );
      assert.match(explicitFalseStrHtml, /\baria-hidden="false"/);

      const explicitTrueOnLabeledHtml = renderToStaticMarkup(
        React.createElement(SpriteIcon, {
          name: 'bell',
          'aria-label': 'Alerts',
          'aria-hidden': 'true',
        })
      );
      assert.match(explicitTrueOnLabeledHtml, /\baria-hidden="true"/);
      assert.match(explicitTrueOnLabeledHtml, /\baria-label="Alerts"/);

      // Invalid aria-hidden values fall back to default decorative/labeled logic.
      const invalidHiddenDecorative = renderToStaticMarkup(
        React.createElement(SpriteIcon, {
          name: 'bell',
          'aria-hidden': 'yes' as unknown as boolean,
        })
      );
      assert.match(invalidHiddenDecorative, /\baria-hidden="true"/);

      const invalidHiddenLabeled = renderToStaticMarkup(
        React.createElement(SpriteIcon, {
          name: 'bell',
          'aria-label': 'Alerts',
          'aria-hidden': 1 as unknown as boolean,
        })
      );
      assert.doesNotMatch(invalidHiddenLabeled, /\baria-hidden=/);
    });
  });

  describe('StarRow and SingleStarTile strict 5-star rendering preservation', () => {
    it('renders identical 5-star StarRow and 1-star SingleStarTile SVG markup', () => {
      const starRowHtml = renderToStaticMarkup(React.createElement(StarRow));
      assert.equal(
        starRowHtml,
        '<svg stroke="currentColor" fill="currentColor" stroke-width="0" viewBox="0 0 90 16" height="1em" width="5.625em" aria-hidden="true">' +
          '<use href="/img/icons.svg?v=3#rate-icon-star" x="1" width="16" height="16"></use>' +
          '<use href="/img/icons.svg?v=3#rate-icon-star" x="19" width="16" height="16"></use>' +
          '<use href="/img/icons.svg?v=3#rate-icon-star" x="37" width="16" height="16"></use>' +
          '<use href="/img/icons.svg?v=3#rate-icon-star" x="55" width="16" height="16"></use>' +
          '<use href="/img/icons.svg?v=3#rate-icon-star" x="73" width="16" height="16"></use>' +
          '</svg>'
      );
      assert.equal((starRowHtml.match(/<use /g) ?? []).length, 5);
      assert.equal(starRowHtml.includes('<path'), false);

      const singleTileHtml = renderToStaticMarkup(
        React.createElement(SingleStarTile)
      );
      assert.equal(
        singleTileHtml,
        '<svg stroke="currentColor" fill="currentColor" stroke-width="0" viewBox="0 0 16 16" height="1em" width="1em" aria-hidden="true">' +
          '<use href="/img/icons.svg?v=3#rate-icon-star" width="16" height="16"></use>' +
          '</svg>'
      );
      assert.equal((singleTileHtml.match(/<use /g) ?? []).length, 1);
      assert.equal(singleTileHtml.includes('<path'), false);
    });
  });
});
