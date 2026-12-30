import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { Skeleton } from '../skeleton';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableContainer,
  TableHead,
  TableHeader,
  TableRow,
  TableRowHead,
} from '../table';

function main(): void {
  // 1. TableContainer & Table semantic SSR markup
  const tableHtml = renderToStaticMarkup(
    React.createElement(
      TableContainer,
      { 'aria-labelledby': 'sample-table-caption' },
      React.createElement(
        Table,
        null,
        React.createElement(
          TableCaption,
          { id: 'sample-table-caption' },
          'Price comparison table'
        ),
        React.createElement(
          TableHeader,
          null,
          React.createElement(
            TableRow,
            null,
            React.createElement(TableHead, null, 'Merchant'),
            React.createElement(TableHead, null, 'Price')
          )
        ),
        React.createElement(
          TableBody,
          null,
          React.createElement(
            TableRow,
            null,
            React.createElement(TableRowHead, null, 'CellphoneS'),
            React.createElement(
              TableCell,
              { 'data-label': 'Price' } as React.ComponentProps<'td'>,
              '24,990,000 VND'
            )
          )
        )
      )
    )
  );

  assert.match(tableHtml, /data-slot="table-container"/);
  assert.match(tableHtml, /tabindex="0"/i);
  assert.match(tableHtml, /role="region"/);
  assert.match(tableHtml, /aria-labelledby="sample-table-caption"/);
  assert.match(tableHtml, /<table\b[^>]*data-slot="table"/);
  assert.match(tableHtml, /<caption\b[^>]*data-slot="table-caption"/);
  assert.match(tableHtml, /<thead\b[^>]*data-slot="table-header"/);
  assert.match(tableHtml, /<tbody\b[^>]*data-slot="table-body"/);
  assert.match(tableHtml, /<tr\b[^>]*data-slot="table-row"/);
  assert.match(tableHtml, /<th\b[^>]*data-slot="table-head"[^>]*scope="col"/);
  assert.match(
    tableHtml,
    /<th\b[^>]*data-slot="table-row-head"[^>]*scope="row"/
  );
  assert.match(tableHtml, /<td\b[^>]*data-slot="table-cell"/);

  // 2. table.module.css enforces Modern Web Guidance responsive-table & pure --rate-* tokens
  const tableCss = readFileSync(
    new URL('../table.module.css', import.meta.url),
    'utf8'
  );
  for (const token of [
    'overflow: auto',
    'max-inline-size: 100%',
    'container-type: inline-size',
    'border-collapse: separate',
    'border-spacing: 0',
    'inset-block-start: 0',
    'inset-inline-start: 0',
    'z-index: 1',
    'var(--rate-bg-surface)',
    'var(--rate-bg-elevated)',
    'var(--rate-border-subtle)',
    'var(--rate-fg-primary)',
    '@container',
  ]) {
    assert.ok(
      tableCss.includes(token),
      `table.module.css must include ${token}`
    );
  }
  assert.equal(
    /#[0-9a-f]{3,8}/i.test(tableCss),
    false,
    'table.module.css must contain zero hardcoded hex colors'
  );

  // 3. Skeleton renders accessible decorative shimmer with --rate-* tokens
  const skeletonHtml = renderToStaticMarkup(
    React.createElement(Skeleton, { className: 'h-4 w-32' })
  );
  assert.match(skeletonHtml, /<div\b/);
  assert.match(skeletonHtml, /data-slot="skeleton"/);
  assert.match(skeletonHtml, /aria-hidden="true"/);
  assert.match(skeletonHtml, /rounded-\[var\(--rate-radius-btn\)\]/);
  assert.match(skeletonHtml, /\bbg-elevated\b/);
  assert.match(skeletonHtml, /motion-safe:animate-pulse/);
  assert.match(skeletonHtml, /\bh-4\b/);
  assert.match(skeletonHtml, /\bw-32\b/);

  // 4. Wired consumers use TableContainer + Table
  const rewardsSrc = readFileSync(
    new URL('../../rewards/RewardsHubClient.tsx', import.meta.url),
    'utf8'
  );
  assert.ok(
    rewardsSrc.includes('<TableContainer') && rewardsSrc.includes('<Table'),
    'RewardsHubClient.tsx must use TableContainer and Table primitives'
  );
  assert.ok(
    rewardsSrc.includes('aria-labelledby="rewards-ledger-heading"'),
    'RewardsHubClient.tsx must label TableContainer via rewards-ledger-heading'
  );

  const developersSrc = readFileSync(
    new URL('../../../app/[locale]/developers/page.tsx', import.meta.url),
    'utf8'
  );
  assert.ok(
    developersSrc.includes('<TableContainer') &&
      developersSrc.includes('<Table'),
    'developers/page.tsx must use TableContainer and Table primitives'
  );
  assert.ok(
    developersSrc.includes('aria-labelledby="developers-endpoints-heading"') ||
      /aria-labelledby=\{[\s\S]*?'developers-endpoints-heading'/.test(
        developersSrc
      ),
    'developers/page.tsx must label TableContainer via developers-endpoints-heading'
  );

  const compareSrc = readFileSync(
    new URL('../../compare/CompareWorkspace.tsx', import.meta.url),
    'utf8'
  );
  assert.ok(
    compareSrc.includes("from '@/components/ui/table'") &&
      compareSrc.includes('<TableContainer'),
    'CompareWorkspace.tsx must import and render TableContainer'
  );

  const inspectSrc = readFileSync(
    new URL('../../inspect/DeepInspectWorkspace.tsx', import.meta.url),
    'utf8'
  );
  assert.ok(
    inspectSrc.includes("from '@/components/ui/table'") &&
      inspectSrc.includes('<TableContainer') &&
      inspectSrc.includes('aria-labelledby="inspect-offers-heading"'),
    'DeepInspectWorkspace.tsx must import and render labeled TableContainer'
  );

  // 5. Zero em-dashes or en-dashes across all created and edited files
  for (const rel of [
    '../table.tsx',
    '../table.module.css',
    '../skeleton.tsx',
    './table-skeleton.test.ts',
    '../../rewards/RewardsHubClient.tsx',
    '../../../app/[locale]/developers/page.tsx',
  ] as const) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      `${rel} must contain zero em-dashes, en-dashes, or HTML dash entities`
    );
  }

  console.warn('  ✅ table & skeleton primitives suite passed');
}

main();
