import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ROUTE_UI_ICON_NAMES,
  RouteUiIcon,
  type RouteUiIconName,
} from '../RouteUiIcon';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');

const ICON_MIGRATED_FILES = [
  'app/[locale]/developers/page.tsx',
  'app/[locale]/mcp/page.tsx',
  'components/developers/ApiPlaygroundClient.tsx',
  'app/[locale]/error.tsx',
  'app/[locale]/merchants/[id]/page.tsx',
  'components/admin/PlaceModerationConsole.tsx',
  'components/auth/RateAuthPortal.tsx',
  'components/item/ChainBranchesSection.tsx',
  'components/item/RelatedItemsFields.tsx',
  'components/item/ReverseRelatedItemsSection.tsx',
  'components/leaderboard/ProductLeaderboardBadges.tsx',
] as const;

const INTENT_LINK_MIGRATED_FILES = [
  'app/[locale]/error.tsx',
  'components/auth/RateAuthPortal.tsx',
  'components/rewards/RewardsHubClient.tsx',
] as const;

const SHARED_SPRITE_NAMES: ReadonlySet<RouteUiIconName> = new Set([
  'arrowRight',
  'bellFill',
  'codeSlash',
  'shieldCheck',
]);

const HOME_SPRITE_NAMES: ReadonlySet<RouteUiIconName> = new Set([
  'building',
  'buildings',
  'checkCircleFill',
  'cpu',
  'exclamationTriangle',
  'exclamationTriangleFill',
  'lightningChargeFill',
  'search',
  'shop',
  'starFill',
]);

const EVENODD_INLINE_NAMES: ReadonlySet<RouteUiIconName> = new Set([
  'arrowClockwise',
  'arrowCounterclockwise',
  'arrowLeft',
  'arrowUpRight',
  'lock',
  'lockFill',
  'patchCheck',
  'shieldLockFill',
]);

describe('RouteUiIcon and final react-icons/bs sweep guards (DOS/Rate#3897)', () => {
  test('zero react-icons imports or <Bs*> tags across all swept route/component files', () => {
    const anyReactIconsRe =
      /\bfrom\s+['"]react-icons(?:\/[^'"]+)?['"]|\bimport\s*\(\s*['"]react-icons(?:\/[^'"]+)?['"]\s*\)/;
    const bsJsxRe = /<Bs[A-Z]\w*\b/;
    const routeUiIconImportRe =
      /import\s+\{[^}]*\bRouteUiIcon\b[^}]*\}\s+from\s+['"]@\/components\/elementary\/RouteUiIcon['"]/;

    const allCheckedFiles = [
      'components/elementary/RouteUiIcon.tsx',
      ...ICON_MIGRATED_FILES,
      'components/rewards/RewardsHubClient.tsx',
    ] as const;

    for (const relPath of allCheckedFiles) {
      const src = readFileSync(join(webSrcDir, relPath), 'utf8');
      assert.doesNotMatch(
        src,
        anyReactIconsRe,
        `${relPath} must not import any react-icons pack (DOS/Rate#3897)`
      );
      assert.doesNotMatch(
        src,
        bsJsxRe,
        `${relPath} must not render legacy <Bs*> components`
      );
    }

    const combinedIconSources = ICON_MIGRATED_FILES.map((relPath) => {
      const src = readFileSync(join(webSrcDir, relPath), 'utf8');
      assert.match(
        src,
        routeUiIconImportRe,
        `${relPath} must import RouteUiIcon from @/components/elementary/RouteUiIcon`
      );
      return src;
    }).join('\n');

    for (const iconName of ROUTE_UI_ICON_NAMES) {
      assert.match(
        combinedIconSources,
        new RegExp(`(?:name="${iconName}"|icon:\\s*'${iconName}')`),
        `Every ROUTE_UI_ICON_NAMES entry must be referenced by a migrated file: ${iconName}`
      );
    }
  });

  test('error.tsx, RateAuthPortal.tsx, and RewardsHubClient.tsx use IntentLink instead of eager Link', () => {
    for (const relPath of INTENT_LINK_MIGRATED_FILES) {
      const src = readFileSync(join(webSrcDir, relPath), 'utf8');
      assert.doesNotMatch(
        src,
        /\bfrom\s+['"]@\/lib\/navigation['"]/,
        `${relPath} must not import eager Link from @/lib/navigation`
      );
      assert.doesNotMatch(
        src,
        /<Link[\s>]/,
        `${relPath} must use <IntentLink> instead of eager <Link>`
      );
      assert.match(
        src,
        /import\s+\{[^}]*\bIntentLink\b[^}]*\}\s+from\s+['"]@\/components\/elementary\/IntentLink['"]/,
        `${relPath} must import IntentLink`
      );
      assert.match(src, /<IntentLink\b/, `${relPath} must render <IntentLink>`);
    }
  });

  test('RouteUiIcon.tsx is server-safe, uses Object.hasOwn(), and has zero dashes or hardcoded hex colors', () => {
    const iconSrc = readFileSync(
      join(webSrcDir, 'components', 'elementary', 'RouteUiIcon.tsx'),
      'utf8'
    );
    assert.doesNotMatch(
      iconSrc,
      /['"]use client['"]/,
      'RouteUiIcon.tsx must remain server-safe without a use client directive'
    );
    assert.match(
      iconSrc,
      /Object\.hasOwn\(/,
      'RouteUiIcon.tsx must guard all icon map lookups with Object.hasOwn()'
    );
    assert.doesNotMatch(
      iconSrc,
      /[\u2013\u2014]|&[mn]dash;/i,
      'RouteUiIcon.tsx must not contain em-dashes, en-dashes, or HTML dash entities'
    );
    assert.doesNotMatch(
      iconSrc,
      /['"]#[0-9a-f]{3,8}['"]/i,
      'RouteUiIcon.tsx must use currentColor instead of hardcoded hex colors'
    );
  });

  test('RouteUiIcon renders accessible 16x16 SVGs across all 49 glyphs and rejects prototype keys', () => {
    assert.equal(
      ROUTE_UI_ICON_NAMES.length,
      49,
      'Expected all 49 migrated glyphs in ROUTE_UI_ICON_NAMES'
    );
    assert.equal(
      new Set(ROUTE_UI_ICON_NAMES).size,
      ROUTE_UI_ICON_NAMES.length,
      'ROUTE_UI_ICON_NAMES must not contain duplicates'
    );

    const sharedSpriteSvg = readFileSync(
      join(webSrcDir, '..', 'public', 'img', 'icons.svg'),
      'utf8'
    );
    const homeSpriteSvg = readFileSync(
      join(webSrcDir, '..', 'public', 'img', 'home-icons.svg'),
      'utf8'
    );

    for (const name of ROUTE_UI_ICON_NAMES) {
      const html = renderToStaticMarkup(
        React.createElement(RouteUiIcon, { name })
      );
      assert.match(
        html,
        /<svg\b[^>]*viewBox="0 0 16 16"[^>]*aria-hidden="true"/,
        `RouteUiIcon(${name}) must default to 16x16 svg with aria-hidden="true"`
      );
      assert.match(
        html,
        /\bwidth="1em"/,
        `RouteUiIcon(${name}) must default width to 1em`
      );
      assert.match(
        html,
        /\bheight="1em"/,
        `RouteUiIcon(${name}) must default height to 1em`
      );

      if (SHARED_SPRITE_NAMES.has(name)) {
        assert.match(
          html,
          new RegExp(`/img/icons\\.svg\\?v=\\d+#rate-icon-${name}`),
          `RouteUiIcon(${name}) must reuse shared /img/icons.svg sprite`
        );
        assert.match(
          sharedSpriteSvg,
          new RegExp(`id="rate-icon-${name}"`),
          `public/img/icons.svg must define symbol rate-icon-${name}`
        );
      } else if (HOME_SPRITE_NAMES.has(name)) {
        assert.match(
          html,
          new RegExp(`/img/home-icons\\.svg\\?v=\\d+#home-icon-${name}`),
          `RouteUiIcon(${name}) must reuse cached /img/home-icons.svg sprite`
        );
        assert.match(
          homeSpriteSvg,
          new RegExp(`id="home-icon-${name}"`),
          `public/img/home-icons.svg must define symbol home-icon-${name}`
        );
      } else {
        assert.match(
          html,
          /<path\s+d="/,
          `RouteUiIcon(${name}) must render inline <path> geometry`
        );
        assert.doesNotMatch(
          html,
          /<use\b/,
          `RouteUiIcon(${name}) inline glyph must not reference external <use>`
        );
        if (EVENODD_INLINE_NAMES.has(name)) {
          assert.match(
            html,
            /fill-rule="evenodd"/,
            `RouteUiIcon(${name}) must preserve fill-rule="evenodd"`
          );
        }
      }
    }

    for (const sampleName of ['arrowRight', 'search', 'shieldLock'] as const) {
      const sizedHtml = renderToStaticMarkup(
        React.createElement(RouteUiIcon, {
          name: sampleName,
          size: 24,
        })
      );
      assert.match(sizedHtml, /width="24"/);
      assert.match(sizedHtml, /height="24"/);

      const overrideDimsHtml = renderToStaticMarkup(
        React.createElement(RouteUiIcon, {
          name: sampleName,
          size: 24,
          width: 18,
          height: 20,
        })
      );
      assert.match(overrideDimsHtml, /width="18"/);
      assert.match(overrideDimsHtml, /height="20"/);

      const labeledHtml = renderToStaticMarkup(
        React.createElement(RouteUiIcon, {
          name: sampleName,
          'aria-label': `Icon ${sampleName}`,
        })
      );
      assert.match(labeledHtml, new RegExp(`aria-label="Icon ${sampleName}"`));
      assert.doesNotMatch(labeledHtml, /aria-hidden="true"/);

      const labelledByHtml = renderToStaticMarkup(
        React.createElement(RouteUiIcon, {
          name: sampleName,
          'aria-labelledby': 'heading-id',
        })
      );
      assert.match(labelledByHtml, /aria-labelledby="heading-id"/);
      assert.doesNotMatch(labelledByHtml, /aria-hidden="true"/);

      const roleImgHtml = renderToStaticMarkup(
        React.createElement(RouteUiIcon, {
          name: sampleName,
          role: 'img',
        })
      );
      assert.match(roleImgHtml, /role="img"/);
      assert.doesNotMatch(roleImgHtml, /aria-hidden="true"/);

      const explicitVisibleHtml = renderToStaticMarkup(
        React.createElement(RouteUiIcon, {
          name: sampleName,
          'aria-hidden': false,
        })
      );
      assert.match(explicitVisibleHtml, /aria-hidden="false"/);
    }

    for (const badKey of [
      '__proto__',
      'constructor',
      'prototype',
      'toString',
      'valueOf',
      'nonexistent',
    ]) {
      const html = renderToStaticMarkup(
        React.createElement(RouteUiIcon, {
          name: badKey as RouteUiIconName,
        })
      );
      assert.equal(
        html,
        '',
        `RouteUiIcon(${badKey}) must return null for unknown or prototype keys`
      );
    }
  });
});
