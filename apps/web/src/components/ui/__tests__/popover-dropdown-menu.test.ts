import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLink,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '../popover';

function main() {
  console.warn('🧪 Popover and DropdownMenu primitives suite (DOS/Rate#3549)');

  // 1. Plain Popover uses native popover="auto" + popovertarget, with NO menu ARIA roles or aria-haspopup.
  const popoverHtml = renderToStaticMarkup(
    React.createElement(
      Popover,
      { 'data-testid': 'test-popover' } as Record<string, string>,
      React.createElement(PopoverTrigger, null, 'More info'),
      React.createElement(
        PopoverContent,
        { align: 'end' },
        React.createElement('p', null, 'Details panel')
      )
    )
  );
  assert.match(popoverHtml, /data-slot="popover"/);
  assert.match(popoverHtml, /data-slot="popover-trigger"/);
  assert.match(popoverHtml, /data-slot="popover-content"/);
  assert.match(popoverHtml, /popover="auto"/);
  assert.match(popoverHtml, /popovertarget="rate-popover-[^"]+"/i);
  assert.match(popoverHtml, /data-align="end"/);
  assert.doesNotMatch(
    popoverHtml,
    /\brole="menu"\b/,
    'Plain Popover must not emit role="menu"'
  );
  assert.doesNotMatch(
    popoverHtml,
    /\brole="menuitem"\b/,
    'Plain Popover must not emit role="menuitem"'
  );
  assert.doesNotMatch(
    popoverHtml,
    /\baria-haspopup\b/,
    'Plain Popover must not emit aria-haspopup'
  );
  assert.doesNotMatch(popoverHtml, /#[0-9a-f]{3,8}/i);

  // Trigger must appear immediately before its [popover] sibling (no wrapper between them).
  assert.match(
    popoverHtml,
    /<button\b[^>]*data-slot="popover-trigger"[^>]*>More info<\/button><div\b[^>]*popover="auto"/
  );

  // 2. DropdownMenu uses popover="auto", nested focusgroup="menu nomemory", and <hr aria-hidden="true">.
  const menuHtml = renderToStaticMarkup(
    React.createElement(
      DropdownMenu,
      { 'data-testid': 'test-dropdown' } as Record<string, string>,
      React.createElement(DropdownMenuTrigger, null, 'Export'),
      React.createElement(
        DropdownMenuContent,
        { align: 'end' },
        React.createElement(
          DropdownMenuItem,
          { variant: 'primary' },
          'Copy Markdown'
        ),
        React.createElement(DropdownMenuSeparator, null),
        React.createElement(
          DropdownMenuLink,
          { href: '/deals.csv' },
          'Download CSV'
        )
      )
    )
  );
  assert.match(menuHtml, /data-slot="dropdown-menu"/);
  assert.match(menuHtml, /data-slot="dropdown-menu-trigger"/);
  assert.match(menuHtml, /data-slot="dropdown-menu-content"/);
  assert.match(menuHtml, /data-slot="dropdown-menu-item"/);
  assert.match(menuHtml, /data-slot="dropdown-menu-link"/);
  assert.match(menuHtml, /data-slot="dropdown-menu-separator"/);
  assert.match(menuHtml, /popover="auto"/);
  assert.match(menuHtml, /focusgroup="menu nomemory"/);
  assert.match(menuHtml, /aria-labelledby="rate-menu-trigger-[^"]+"/);
  assert.match(menuHtml, /aria-haspopup="menu"/);
  assert.match(menuHtml, /<hr\b[^>]*aria-hidden="true"[^>]*\/>/);
  // Shared SSR markup must not hardcode role="menu" or role="menuitem" (added only in JS fallback).
  assert.doesNotMatch(menuHtml, /\brole="menu"\b/);
  assert.doesNotMatch(menuHtml, /\brole="menuitem"\b/);
  assert.doesNotMatch(menuHtml, /#[0-9a-f]{3,8}/i);

  // Trigger appears immediately before its [popover] sibling.
  assert.match(
    menuHtml,
    /<button\b[^>]*data-slot="dropdown-menu-trigger"[^>]*>Export<\/button><div\b[^>]*popover="auto"/
  );

  // 2b. Custom triggerId keeps trigger id and menu aria-labelledby synchronized.
  const customIdHtml = renderToStaticMarkup(
    React.createElement(
      DropdownMenu,
      { triggerId: 'shortfilter' },
      React.createElement(DropdownMenuTrigger, null, 'Sort'),
      React.createElement(
        DropdownMenuContent,
        { align: 'end' },
        React.createElement(
          DropdownMenuLink,
          { href: '/smartphones?sort=rating' },
          'Top rated'
        )
      )
    )
  );
  assert.match(customIdHtml, /<button\b[^>]*id="shortfilter"/);
  assert.match(customIdHtml, /aria-labelledby="shortfilter"/);

  // 2c. Zero legacy Bootstrap .dropdown-menu class remaining across apps/web/src (excluding __tests__).
  const srcRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../..'
  );
  const scanForLegacyDropdownMenu = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '__tests__') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        scanForLegacyDropdownMenu(full);
      } else if (/\.(tsx?|jsx?|scss|css)$/.test(entry.name)) {
        const content = readFileSync(full, 'utf8')
          .replace(/@\/components\/ui\/dropdown-menu/g, '')
          .replace(/data-slot="dropdown-menu[^"]*"/g, '');
        assert.doesNotMatch(
          content,
          /(?:^|[\s'"`.])dropdown-menu(?:$|[\s'"`.,:{])/,
          `${path.relative(srcRoot, full)} must not use legacy Bootstrap .dropdown-menu class`
        );
      }
    }
  };
  scanForLegacyDropdownMenu(srcRoot);

  // 3. popover-menu.module.css guards: @supports (position-area: block-end), position-try-fallbacks,
  // @starting-style inside prefers-reduced-motion: no-preference, zero hardcoded hex colors,
  // and no unconditional inset: auto / margin: 0 outside @supports.
  const css = readFileSync(
    new URL('../popover-menu.module.css', import.meta.url),
    'utf8'
  );
  const cssWithoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(
    cssWithoutComments.includes('@supports (position-area: block-end)'),
    'popover-menu.module.css must gate CSS anchor positioning inside @supports (position-area: block-end)'
  );
  assert.match(
    cssWithoutComments,
    /\bposition-try-fallbacks:\s*flip-block,\s*flip-inline,\s*flip-block flip-inline;/,
    'popover-menu.module.css must declare position-try-fallbacks'
  );
  assert.ok(
    cssWithoutComments.includes(
      '@media (prefers-reduced-motion: no-preference)'
    ),
    'popover-menu.module.css must gate animations inside prefers-reduced-motion: no-preference'
  );
  assert.ok(
    cssWithoutComments.includes('@starting-style'),
    'popover-menu.module.css must use @starting-style for entry animation'
  );
  assert.equal(
    /#[0-9a-f]{3,8}/i.test(cssWithoutComments),
    false,
    'popover-menu.module.css must contain zero hardcoded hex colors'
  );

  // Verify inset: auto and margin: 0 never appear before the first @supports block.
  const firstSupportsIndex = cssWithoutComments.indexOf('@supports');
  assert.ok(firstSupportsIndex > 0);
  const preSupportsCss = cssWithoutComments.slice(0, firstSupportsIndex);
  assert.doesNotMatch(
    preSupportsCss,
    /\binset\s*:\s*auto\b/,
    'popover-menu.module.css must never set inset: auto unconditionally outside @supports'
  );
  assert.doesNotMatch(
    preSupportsCss,
    /\bmargin\s*:\s*0\b/,
    'popover-menu.module.css must never set margin: 0 unconditionally outside @supports'
  );

  // 4. Zero em-dashes or en-dashes across all new and edited files.
  for (const rel of [
    '../popover-menu.module.css',
    '../popover.tsx',
    '../dropdown-menu.tsx',
    '../../deals/DealFinderWorkspace.tsx',
    './popover-dropdown-menu.test.ts',
  ] as const) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.equal(
      /[\u2013\u2014]/.test(src),
      false,
      `${rel} must contain zero em-dashes or en-dashes`
    );
  }

  console.log('✅ popover and dropdown-menu primitives suite passed');
}

main();
