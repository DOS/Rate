import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  CATALOG_UI_ICON_NAMES,
  CatalogUiIcon,
  type CatalogUiIconName,
} from '../CatalogUiIcon';
import ExportMenu from '../ExportMenu';
import InfoTip from '../InfoTip';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');

const ANY_REACT_ICONS_RE =
  /\bfrom\s+['"]react-icons(?:\/[^'"]+)?['"]|\bimport\s*\(\s*['"]react-icons(?:\/[^'"]+)?['"]\s*\)/;
const EAGER_LINK_IMPORT_RE =
  /import\s+\{[^}]*\bLink\b[^}]*\}\s+from\s+['"]@\/lib\/navigation['"]/;
const INTENT_LINK_IMPORT_RE =
  /import\s+\{[^}]*\bIntentLink\b[^}]*\}\s+from\s+['"]@\/components\/elementary\/IntentLink['"]/;

const SHARED_SPRITE_NAMES = new Set<CatalogUiIconName>([
  'arrowLeftRight',
  'arrowRight',
  'bell',
  'chevronDown',
  'shieldCheck',
]);

const INLINE_NAMES = new Set<CatalogUiIconName>([
  'checkCircle',
  'download',
  'funnel',
  'infoCircle',
  'lightningCharge',
  'plus',
  'x',
]);

test('CatalogUiIcon renders every icon with expected sprite or inline markup and default ARIA', () => {
  assert.equal(CATALOG_UI_ICON_NAMES.length, 25);

  for (const name of CATALOG_UI_ICON_NAMES) {
    const html = renderToStaticMarkup(
      React.createElement(CatalogUiIcon, { name })
    );
    assert.match(html, /^<svg\b[^>]*viewBox="0 0 16 16"/, `${name} svg root`);
    assert.match(html, /\bwidth="1em"/, `${name} default width`);
    assert.match(html, /\bheight="1em"/, `${name} default height`);
    assert.match(html, /\baria-hidden="true"/, `${name} default aria-hidden`);

    if (SHARED_SPRITE_NAMES.has(name)) {
      assert.match(
        html,
        new RegExp(`<use href="/img/icons\\.svg\\?v=\\d+#rate-icon-${name}"`),
        `${name} must use cached /img/icons.svg sprite`
      );
    } else if (INLINE_NAMES.has(name)) {
      assert.match(
        html,
        /<path d="[^"]+"(?:\/|><\/path)>/,
        `${name} must render inline SVG path`
      );
    } else {
      assert.match(
        html,
        new RegExp(
          `<use href="/img/home-icons\\.svg\\?v=\\d+#home-icon-${name}"`
        ),
        `${name} must use cached /img/home-icons.svg sprite`
      );
    }
  }
});

test('CatalogUiIcon fails closed on unknown or prototype property names', () => {
  for (const badName of [
    '__proto__',
    'constructor',
    'toString',
    'valueOf',
    'hasOwnProperty',
    'unknownIcon',
    null,
    undefined,
    123,
  ]) {
    const html = renderToStaticMarkup(
      React.createElement(CatalogUiIcon, {
        name: badName as unknown as CatalogUiIconName,
      })
    );
    assert.equal(
      html,
      '',
      `Unknown icon "${String(badName)}" must render null`
    );
  }
});

test('CatalogUiIcon preserves explicit ARIA labels, roles, aria-hidden, and sizing', () => {
  const labeledHtml = renderToStaticMarkup(
    React.createElement(CatalogUiIcon, {
      name: 'download',
      'aria-label': 'Download CSV',
      size: 16,
      className: 'shrink-0',
    })
  );
  assert.doesNotMatch(labeledHtml, /\baria-hidden=/);
  assert.match(labeledHtml, /\baria-label="Download CSV"/);
  assert.match(labeledHtml, /\bwidth="16"/);
  assert.match(labeledHtml, /\bheight="16"/);
  assert.match(labeledHtml, /\bclass="shrink-0"/);

  const labelledByHtml = renderToStaticMarkup(
    React.createElement(CatalogUiIcon, {
      name: 'bell',
      'aria-labelledby': 'bell-title',
      width: 20,
      height: 18,
      size: 14,
    })
  );
  assert.doesNotMatch(labelledByHtml, /\baria-hidden=/);
  assert.match(labelledByHtml, /\baria-labelledby="bell-title"/);
  assert.match(labelledByHtml, /\bwidth="20"/);
  assert.match(labelledByHtml, /\bheight="18"/);

  const roleImgHtml = renderToStaticMarkup(
    React.createElement(CatalogUiIcon, {
      name: 'starFill',
      role: 'img',
    })
  );
  assert.doesNotMatch(roleImgHtml, /\baria-hidden=/);
  assert.match(roleImgHtml, /\brole="img"/);

  const emptyLabelHtml = renderToStaticMarkup(
    React.createElement(CatalogUiIcon, {
      name: 'infoCircle',
      'aria-label': '',
    })
  );
  assert.match(emptyLabelHtml, /\baria-hidden="true"/);

  const blankLabelSpriteHtml = renderToStaticMarkup(
    React.createElement(CatalogUiIcon, {
      name: 'starFill',
      'aria-label': '   ',
    })
  );
  assert.match(blankLabelSpriteHtml, /\baria-hidden="true"/);

  const nonStringLabelHtml = renderToStaticMarkup(
    React.createElement(CatalogUiIcon, {
      name: 'infoCircle',
      'aria-label': 42 as unknown as string,
      'aria-labelledby': true as unknown as string,
    })
  );
  assert.match(nonStringLabelHtml, /\baria-hidden="true"/);

  const explicitVisibleHtml = renderToStaticMarkup(
    React.createElement(CatalogUiIcon, {
      name: 'x',
      'aria-hidden': false,
    })
  );
  assert.match(explicitVisibleHtml, /\baria-hidden="false"/);

  const explicitVisibleSpriteHtml = renderToStaticMarkup(
    React.createElement(CatalogUiIcon, {
      name: 'starFill',
      'aria-hidden': false,
    })
  );
  assert.match(explicitVisibleSpriteHtml, /\baria-hidden="false"/);
});

test('ExportMenu and InfoTip SSR render with CatalogUiIcon and preserve ARIA', () => {
  const exportMenuProps: React.ComponentProps<typeof ExportMenu> = {
    label: 'Export data',
    children: () => React.createElement('button', { type: 'button' }, 'CSV'),
  };
  const exportHtml = renderToStaticMarkup(
    React.createElement(ExportMenu, exportMenuProps)
  );
  assert.match(exportHtml, /<summary\b[^>]*data-slot="button"/);
  assert.match(
    exportHtml,
    /<svg\b[^>]*viewBox="0 0 16 16"[^>]*aria-hidden="true"[^>]*class="shrink-0"/
  );
  assert.match(exportHtml, /Export data/);

  const infoHtml = renderToStaticMarkup(
    React.createElement(InfoTip, {
      label: 'More information',
      text: 'Weighted average of verified buyer ratings.',
      testId: 'score-info',
    })
  );
  assert.match(infoHtml, /data-testid="score-info"/);
  assert.match(infoHtml, /aria-label="More information"/);
  assert.match(infoHtml, /role="tooltip"/);
  assert.match(
    infoHtml,
    /<svg\b[^>]*viewBox="0 0 16 16"[^>]*aria-hidden="true"/
  );
});

test('DOS/Rate#3896 target files have zero react-icons imports and zero eager Link prefetches', () => {
  const iconMigratedFiles = [
    'components/elementary/CatalogUiIcon.tsx',
    'components/elementary/ExportMenu.tsx',
    'components/elementary/InfoTip.tsx',
    'app/[locale]/components/catalog-sort-dropdown.tsx',
    'app/[locale]/components/list-sidebar-one.tsx',
    'app/[locale]/smartphones/page.tsx',
    'components/watchlist/WatchlistWorkspace.tsx',
    'components/watchlist/WatchlistComboOptimizer.tsx',
  ] as const;

  for (const relPath of iconMigratedFiles) {
    const src = readFileSync(join(webSrcDir, relPath), 'utf8');
    assert.doesNotMatch(
      src,
      ANY_REACT_ICONS_RE,
      `${relPath} must not import any react-icons pack (DOS/Rate#3896)`
    );
    assert.doesNotMatch(
      src,
      /[\u2013\u2014]/,
      `${relPath} must not contain em-dashes or en-dashes`
    );
  }

  const intentLinkFiles = [
    'app/[locale]/components/catalog-sort-dropdown.tsx',
    'app/[locale]/smartphones/page.tsx',
    'components/watchlist/WatchlistWorkspace.tsx',
    'components/watchlist/WatchlistComboOptimizer.tsx',
  ] as const;

  for (const relPath of intentLinkFiles) {
    const src = readFileSync(join(webSrcDir, relPath), 'utf8');
    assert.doesNotMatch(
      src,
      EAGER_LINK_IMPORT_RE,
      `${relPath} must not import eager Link from @/lib/navigation (DOS/Rate#3896)`
    );
    assert.match(
      src,
      INTENT_LINK_IMPORT_RE,
      `${relPath} must import IntentLink from @/components/elementary/IntentLink`
    );
    assert.match(src, /<IntentLink\b/, `${relPath} must render <IntentLink>`);
  }

  const selfSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.doesNotMatch(
    selfSrc,
    /[\u2013\u2014]/,
    'catalog-ui-icon.test.ts must not contain em-dashes or en-dashes'
  );
});
