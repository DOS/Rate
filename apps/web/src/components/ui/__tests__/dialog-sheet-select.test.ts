import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../dialog';
import {
  Sheet,
  SheetBody,
  SheetClose,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '../sheet';
import { Select, selectVariants } from '../select';

const testDir = dirname(fileURLToPath(import.meta.url));
const uiDir = join(testDir, '..');
const webSrcDir = join(uiDir, '..', '..');

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

function main() {
  console.warn(
    'Running shadcn/ui Dialog, Sheet & Select suite (DOS/Rate#3548)...'
  );

  // 1. Dialog SSR markup: native <dialog>, zero role="dialog" / aria-modal,
  //    closedby="any" by default, closedby="none" when non-dismissible, and wired aria-labelledby.
  const dialogHtml = renderToStaticMarkup(
    React.createElement(
      Dialog,
      { open: true, onOpenChange: () => {} },
      React.createElement(
        DialogHeader,
        null,
        React.createElement(DialogTitle, null, 'Confirm action'),
        React.createElement(
          DialogDescription,
          null,
          'Review before continuing.'
        )
      ),
      React.createElement(
        DialogFooter,
        null,
        React.createElement(DialogClose, { 'aria-label': 'Close dialog' }, 'X')
      )
    )
  );

  assert.match(dialogHtml, /^<dialog\b/);
  assert.match(dialogHtml, /\bdata-slot="dialog"/);
  assert.match(dialogHtml, /\bclosedby="any"/);
  assert.doesNotMatch(dialogHtml, /\brole="dialog"/);
  assert.doesNotMatch(dialogHtml, /\baria-modal=/);

  const dialogLabelledByMatch = dialogHtml.match(/\baria-labelledby="([^"]+)"/);
  assert.ok(
    dialogLabelledByMatch,
    'Dialog must wire aria-labelledby to its DialogTitle id'
  );
  const dialogTitleId = dialogLabelledByMatch[1];
  assert.ok(
    dialogHtml.includes(`id="${dialogTitleId}"`),
    'DialogTitle id must match Dialog aria-labelledby'
  );
  assert.match(dialogHtml, /\bdata-slot="dialog-header"/);
  assert.match(dialogHtml, /\bdata-slot="dialog-title"/);
  assert.match(dialogHtml, /\bdata-slot="dialog-description"/);
  assert.match(dialogHtml, /\bdata-slot="dialog-footer"/);
  assert.match(dialogHtml, /\bdata-slot="dialog-close"/);

  const nonDismissibleDialogHtml = renderToStaticMarkup(
    React.createElement(
      Dialog,
      {
        open: true,
        onOpenChange: () => {},
        dismissible: false,
        'aria-label': 'Unsaved changes',
      },
      'Body'
    )
  );
  assert.match(nonDismissibleDialogHtml, /\bclosedby="none"/);
  assert.match(nonDismissibleDialogHtml, /\baria-label="Unsaved changes"/);
  assert.doesNotMatch(nonDismissibleDialogHtml, /\baria-labelledby=/);

  // 2. Sheet SSR markup: native <dialog>, side variants, zero role="dialog" / aria-modal.
  for (const side of ['right', 'left', 'bottom'] as const) {
    const sheetHtml = renderToStaticMarkup(
      React.createElement(
        Sheet,
        { open: true, onOpenChange: () => {}, side },
        React.createElement(
          SheetHeader,
          null,
          React.createElement(SheetTitle, null, 'Filters'),
          React.createElement(SheetDescription, null, 'Narrow down results.')
        ),
        React.createElement(SheetBody, null, 'Options'),
        React.createElement(
          SheetFooter,
          null,
          React.createElement(SheetClose, { 'aria-label': 'Close sheet' }, 'X')
        )
      )
    );

    assert.match(sheetHtml, /^<dialog\b/);
    assert.match(sheetHtml, /\bdata-slot="sheet"/);
    assert.match(sheetHtml, new RegExp(`\\bdata-side="${side}"`));
    assert.match(sheetHtml, /\bclosedby="any"/);
    assert.doesNotMatch(sheetHtml, /\brole="dialog"/);
    assert.doesNotMatch(sheetHtml, /\baria-modal=/);

    const sheetLabelledBy = sheetHtml.match(/\baria-labelledby="([^"]+)"/);
    assert.ok(sheetLabelledBy, `Sheet (${side}) must wire aria-labelledby`);
    assert.ok(
      sheetHtml.includes(`id="${sheetLabelledBy[1]}"`),
      `SheetTitle id must match Sheet (${side}) aria-labelledby`
    );
    assert.match(sheetHtml, /\bdata-slot="sheet-body"/);
  }

  // 3. Select SSR markup & variants.
  for (const size of ['sm', 'default'] as const) {
    const classes = selectVariants({ size });
    assert.ok(
      classes.includes('rounded-[var(--rate-radius-btn)]'),
      `Select (${size}) must enforce var(--rate-radius-btn)`
    );
    assert.ok(
      classes.includes('border-[var(--rate-input-border)]'),
      `Select (${size}) must use --rate-input-border`
    );
    assert.ok(
      classes.includes('truncate') && classes.includes('whitespace-nowrap'),
      `Select (${size}) must enforce single-line truncation (truncate whitespace-nowrap)`
    );
    assert.doesNotMatch(
      classes,
      /#[0-9a-f]{3,8}/i,
      `Select (${size}) must not contain hardcoded hex colors`
    );
  }

  const selectHtml = renderToStaticMarkup(
    React.createElement(
      Select,
      { size: 'sm', 'aria-label': 'Pick device', defaultValue: 'a' },
      React.createElement('option', { value: 'a' }, 'Device A'),
      React.createElement('option', { value: 'b' }, 'Device B')
    )
  );
  assert.match(selectHtml, /^<select\b/);
  assert.match(selectHtml, /\bdata-slot="select"/);
  assert.match(selectHtml, /\baria-label="Pick device"/);
  assert.match(selectHtml, /\bh-9\b/);
  assert.match(selectHtml, /\btruncate\b/);
  assert.match(selectHtml, /\bwhitespace-nowrap\b/);
  assert.match(selectHtml, /rounded-\[var\(--rate-radius-btn\)\]/);

  // 4. CSS module guards: dialog-sheet.module.css
  const dialogSheetCss = readFileSync(
    join(uiDir, 'dialog-sheet.module.css'),
    'utf8'
  );
  const dialogSheetCode = stripComments(dialogSheetCss);

  assert.match(
    dialogSheetCode,
    /\.dialog\s*\{[^}]*overflow:\s*hidden;/,
    'dialog-sheet.module.css must set overflow: hidden on .dialog to avoid double scrollbars'
  );
  assert.match(
    dialogSheetCode,
    /\.sheet\s*\{[^}]*overflow:\s*hidden;/,
    'dialog-sheet.module.css must set overflow: hidden on .sheet to avoid double scrollbars'
  );
  assert.match(
    dialogSheetCode,
    /:modal\s*\{[^}]*overscroll-behavior:\s*contain;/,
    'dialog-sheet.module.css must set overscroll-behavior: contain on :modal'
  );
  assert.match(
    dialogSheetCode,
    /::backdrop\s*\{[^}]*overflow:\s*hidden;[^}]*overscroll-behavior:\s*contain;/,
    'dialog-sheet.module.css must set overflow: hidden and overscroll-behavior: contain on ::backdrop'
  );
  assert.match(
    dialogSheetCode,
    /@media\s*\(prefers-reduced-motion:\s*no-preference\)/,
    'dialog-sheet.module.css must gate motion transforms behind prefers-reduced-motion: no-preference'
  );
  assert.match(
    dialogSheetCode,
    /@starting-style\s*\{/,
    'dialog-sheet.module.css must define @starting-style entry animations'
  );
  assert.match(
    dialogSheetCode,
    /transition-behavior:\s*allow-discrete;/,
    'dialog-sheet.module.css must set transition-behavior: allow-discrete'
  );

  // Ensure display is NEVER set unconditionally on dialog (only inside [open] rules).
  const displaySelectors: string[] = [];
  const stack: string[] = [];
  let token = '';
  for (let i = 0; i < dialogSheetCode.length; i += 1) {
    const ch = dialogSheetCode[i];
    if (ch === '{') {
      stack.push(token.trim());
      token = '';
    } else if (ch === '}') {
      if (/\bdisplay\s*:/.test(token)) {
        displaySelectors.push(stack.at(-1) ?? '');
      }
      stack.pop();
      token = '';
    } else if (ch === ';') {
      if (/\bdisplay\s*:/.test(token)) {
        displaySelectors.push(stack.at(-1) ?? '');
      }
      token = '';
    } else {
      token += ch;
    }
  }
  assert.ok(
    displaySelectors.length > 0,
    'dialog-sheet.module.css must scope display on [open] rules'
  );
  for (const selector of displaySelectors) {
    assert.ok(
      selector.includes('[open]'),
      `dialog-sheet.module.css must scope display to [open], found selector: "${selector}"`
    );
  }

  assert.doesNotMatch(
    dialogSheetCode,
    /#[0-9a-f]{3,8}/i,
    'dialog-sheet.module.css must contain zero hardcoded hex colors'
  );

  // 4b. Unlayered surface opacity & heading scale guards (DOS/Rate#3654).
  assert.match(
    dialogSheetCode,
    /dialog\.surface\[open\]::backdrop\s*\{[^}]*rgb\(0\s+0\s+0\s*\/\s*0\.72\)/,
    'dialog-sheet.module.css must darken dialog.surface[open]::backdrop to rgb(0 0 0 / 0.72)'
  );

  const layerComponentsStart = dialogSheetCode.indexOf('@layer components');
  assert.ok(
    layerComponentsStart !== -1,
    'dialog-sheet.module.css must keep @layer components block'
  );
  let layerDepth = 0;
  let layerEnd = -1;
  for (
    let i = dialogSheetCode.indexOf('{', layerComponentsStart);
    i < dialogSheetCode.length;
    i += 1
  ) {
    if (dialogSheetCode[i] === '{') layerDepth += 1;
    else if (dialogSheetCode[i] === '}') {
      layerDepth -= 1;
      if (layerDepth === 0) {
        layerEnd = i;
        break;
      }
    }
  }
  assert.ok(
    layerEnd > layerComponentsStart,
    'dialog-sheet.module.css @layer components block must be balanced'
  );
  const unlayeredDialogCss = dialogSheetCode.slice(layerEnd + 1);
  assert.match(
    unlayeredDialogCss,
    /dialog\.surface,\s*dialog\.surface\[open\]\s*\{[^}]*background-color:\s*var\(--rate-bg-surface\);[^}]*background-image:\s*none;[^}]*isolation:\s*isolate;/,
    'dialog-sheet.module.css must enforce opaque var(--rate-bg-surface) and isolation: isolate on unlayered dialog.surface / dialog.surface[open]'
  );
  assert.match(
    unlayeredDialogCss,
    /\.title\s*\{[^}]*margin:\s*0;[^}]*font-size:\s*1\.125rem;[^}]*color:\s*var\(--rate-fg-primary\);/,
    'dialog-sheet.module.css must define unlayered .title with 1.125rem (18px) font-size to beat legacy style.scss h2'
  );
  assert.match(
    readFileSync(join(uiDir, 'dialog.tsx'), 'utf8'),
    /data-slot="dialog-title"[\s\S]*?styles\.title/,
    'dialog.tsx DialogTitle must apply styles.title'
  );
  assert.match(
    readFileSync(join(uiDir, 'sheet.tsx'), 'utf8'),
    /data-slot="sheet-title"[\s\S]*?styles\.title/,
    'sheet.tsx SheetTitle must apply styles.title'
  );

  // 5. CSS module guards: select.module.css
  const selectCss = readFileSync(join(uiDir, 'select.module.css'), 'utf8');
  const selectCssCode = stripComments(selectCss);

  assert.match(
    selectCssCode,
    /\.select\s*\{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/,
    'select.module.css must enforce single-line ellipsis truncation on .select'
  );
  assert.match(
    selectCssCode,
    /\.select\s+selectedcontent\s*\{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/,
    'select.module.css must enforce single-line ellipsis truncation on .select selectedcontent'
  );
  assert.match(
    selectCssCode,
    /appearance:\s*base-select;/,
    'select.module.css must opt in to appearance: base-select'
  );
  assert.match(
    selectCssCode,
    /::picker\(select\)/,
    'select.module.css must style ::picker(select)'
  );
  assert.match(
    selectCssCode,
    /::picker-icon/,
    'select.module.css must style ::picker-icon'
  );
  assert.match(
    selectCssCode,
    /option::checkmark/,
    'select.module.css must style option::checkmark'
  );
  assert.doesNotMatch(
    selectCssCode,
    /#[0-9a-f]{3,8}/i,
    'select.module.css must contain zero hardcoded hex colors'
  );

  // 6. Modern Web Guidance & source-hygiene checks across all touched/new files.
  const dialogTsx = readFileSync(join(uiDir, 'dialog.tsx'), 'utf8');
  assert.match(
    dialogTsx,
    /'closedBy'\s+in\s+HTMLDialogElement\.prototype/,
    'dialog.tsx must feature-detect closedBy on HTMLDialogElement.prototype'
  );
  assert.doesNotMatch(
    dialogTsx,
    /document\.body\.style\.overflow/,
    'dialog.tsx must never lock body overflow'
  );

  const filesToCheckForDashes = [
    join(uiDir, 'dialog.tsx'),
    join(uiDir, 'sheet.tsx'),
    join(uiDir, 'select.tsx'),
    join(uiDir, 'dialog-sheet.module.css'),
    join(uiDir, 'select.module.css'),
    join(webSrcDir, 'components/leaderboard/CategoryCatalogToolbar.tsx'),
    join(webSrcDir, 'components/leaderboard/LeaderboardExplorer.tsx'),
    join(webSrcDir, 'components/compare/VersusMatchupSwitcher.tsx'),
    join(webSrcDir, 'components/merchants/MerchantDirectoryExplorer.tsx'),
    join(webSrcDir, 'components/watchlist/WatchlistComboOptimizer.tsx'),
    fileURLToPath(import.meta.url),
  ];

  for (const filePath of filesToCheckForDashes) {
    const content = readFileSync(filePath, 'utf8');
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(content),
      false,
      `${filePath} must contain zero em-dashes, en-dashes, or HTML dash entities`
    );
  }

  // Verify consumer files use the new <Select> primitive.
  for (const rel of [
    'components/leaderboard/CategoryCatalogToolbar.tsx',
    'components/leaderboard/LeaderboardExplorer.tsx',
    'components/compare/VersusMatchupSwitcher.tsx',
    'components/developers/ApiPlaygroundClient.tsx',
    'components/merchants/MerchantDirectoryExplorer.tsx',
    'components/watchlist/WatchlistComboOptimizer.tsx',
  ]) {
    const src = readFileSync(join(webSrcDir, rel), 'utf8');
    assert.ok(
      src.includes("from '@/components/ui/select'"),
      `${rel} must import Select from @/components/ui/select`
    );
    assert.ok(src.includes('<Select'), `${rel} must render <Select>`);
    assert.equal(
      /<select[\s>]/.test(src),
      false,
      `${rel} must not contain raw <select> elements`
    );
  }

  console.warn('  ✅ shadcn/ui Dialog, Sheet & Select suite passed');
}

main();
