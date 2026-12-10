import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  CatalogRouteSkeleton,
  DirectoryRouteSkeleton,
  LeaderboardRouteSkeleton,
} from '../route-skeletons';

const ROUTE_LOADING_FILES = [
  {
    route: 'smartphones',
    expectedImport: 'CatalogRouteSkeleton',
  },
  {
    route: 'laptops',
    expectedImport: 'CatalogRouteSkeleton',
  },
  {
    route: 'tablets',
    expectedImport: 'CatalogRouteSkeleton',
  },
  {
    route: 'smartwatches',
    expectedImport: 'CatalogRouteSkeleton',
  },
  {
    route: 'earbuds',
    expectedImport: 'CatalogRouteSkeleton',
  },
  {
    route: 'cameras',
    expectedImport: 'CatalogRouteSkeleton',
  },
  {
    route: 'leaderboard',
    expectedImport: 'LeaderboardRouteSkeleton',
  },
  {
    route: 'deals',
    expectedImport: 'DirectoryRouteSkeleton',
  },
  {
    route: 'merchants',
    expectedImport: 'DirectoryRouteSkeleton',
  },
  {
    route: 'compare',
    expectedImport: 'DirectoryRouteSkeleton',
  },
] as const;

function main(): void {
  // 1. SSR HTML markup for all 3 route skeleton components
  const variants = [
    {
      name: 'CatalogRouteSkeleton',
      Component: CatalogRouteSkeleton,
      slot: 'catalog-route-skeleton',
    },
    {
      name: 'LeaderboardRouteSkeleton',
      Component: LeaderboardRouteSkeleton,
      slot: 'leaderboard-route-skeleton',
    },
    {
      name: 'DirectoryRouteSkeleton',
      Component: DirectoryRouteSkeleton,
      slot: 'directory-route-skeleton',
    },
  ] as const;

  for (const { name, Component, slot } of variants) {
    const html = renderToStaticMarkup(React.createElement(Component));
    assert.match(
      html,
      new RegExp(`data-slot="${slot}"`),
      `${name} must render data-slot="${slot}"`
    );
    assert.match(
      html,
      /data-slot="skeleton"/,
      `${name} must render shadcn Skeleton elements`
    );
    assert.match(html, /role="status"/, `${name} must declare role="status"`);
    assert.match(
      html,
      /aria-busy="true"/,
      `${name} must declare aria-busy="true"`
    );
    assert.match(
      html,
      /aria-label="Loading"/,
      `${name} must declare aria-label="Loading"`
    );
    assert.match(
      html,
      /aria-hidden="true"/,
      `${name} decorative skeleton placeholders must be aria-hidden="true"`
    );
  }

  // 2. route-skeletons.tsx is a pure Server Component with zero hardcoded hex colors
  const skeletonsUrl = new URL('../route-skeletons.tsx', import.meta.url);
  const skeletonsSrc = readFileSync(skeletonsUrl, 'utf8');
  assert.equal(
    /['"]use client['"]/.test(skeletonsSrc),
    false,
    'route-skeletons.tsx must be a pure Server Component with no "use client" directive'
  );
  assert.equal(
    /#[0-9a-f]{3,8}\b/i.test(skeletonsSrc),
    false,
    'route-skeletons.tsx must contain zero hardcoded hex colors'
  );
  assert.equal(
    /[\u2013\u2014]|&[mn]dash;/i.test(skeletonsSrc),
    false,
    'route-skeletons.tsx must contain zero em-dashes, en-dashes, or HTML dash entities'
  );

  // 3. All 10 route loading.tsx files exist and import from @/components/ui/route-skeletons
  for (const { route, expectedImport } of ROUTE_LOADING_FILES) {
    const loadingUrl = new URL(
      `../../../app/[locale]/${route}/loading.tsx`,
      import.meta.url
    );
    assert.ok(
      existsSync(loadingUrl),
      `apps/web/src/app/[locale]/${route}/loading.tsx must exist`
    );
    const src = readFileSync(loadingUrl, 'utf8');
    assert.ok(
      src.includes("from '@/components/ui/route-skeletons'"),
      `${route}/loading.tsx must import from @/components/ui/route-skeletons`
    );
    assert.ok(
      src.includes(expectedImport),
      `${route}/loading.tsx must render ${expectedImport}`
    );
    assert.equal(
      /['"]use client['"]/.test(src),
      false,
      `${route}/loading.tsx must remain a Server Component`
    );
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      `${route}/loading.tsx must contain zero em-dashes or en-dashes`
    );
  }

  console.warn('  ✅ route-skeletons suite passed');
}

main();
