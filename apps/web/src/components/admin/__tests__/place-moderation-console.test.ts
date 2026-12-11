import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import PlaceModerationConsole from '../PlaceModerationConsole';
import {
  dynamic as moderationDynamic,
  generateMetadata as generateModerationMetadata,
} from '../../../app/[locale]/admin/moderation/page';

const testDir = dirname(fileURLToPath(import.meta.url));
const adminDir = join(testDir, '..');
const webSrcDir = join(adminDir, '..', '..');
const consolePath = join(adminDir, 'PlaceModerationConsole.tsx');
const pagePath = join(webSrcDir, 'app/[locale]/admin/moderation/page.tsx');
const tabsPath = join(webSrcDir, 'components/ui/tabs.tsx');
const robotsPath = join(webSrcDir, 'app/robots.ts');
const sitemapPath = join(webSrcDir, 'app/sitemap.ts');

async function main() {
  console.warn(
    'Running PlaceModerationConsole & /admin/moderation suite (DOS/Rate#3654)...'
  );

  // 1. SSR render tests across vi, en, cs: unlock card renders cleanly with full diacritics and zero mojibake.
  const localeExpectations: ReadonlyArray<{
    readonly locale: 'vi' | 'en' | 'cs';
    readonly expectedSnippets: readonly string[];
  }> = [
    {
      locale: 'vi',
      expectedSnippets: [
        'Kiểm duyệt nội bộ Rate',
        'Mở khóa phiên kiểm duyệt',
        'Mã bí mật kiểm duyệt',
        'không ghi vào trình duyệt',
        'Mở khóa bảng kiểm duyệt',
      ],
    },
    {
      locale: 'en',
      expectedSnippets: [
        'Rate Internal Moderation',
        'Unlock Moderation Session',
        'Moderation secret',
        'never written to browser storage',
        'Unlock Console',
      ],
    },
    {
      locale: 'cs',
      expectedSnippets: [
        'Interní moderace Rate',
        'Odemknout moderační relaci',
        'Moderační klíč',
        'neukládá se do úložiště prohlížeče',
        'Odemknout konzoli',
      ],
    },
  ];

  for (const { locale, expectedSnippets } of localeExpectations) {
    const html = renderToStaticMarkup(
      React.createElement(PlaceModerationConsole, { locale })
    );

    assert.ok(
      !html.includes('\uFFFD'),
      `${locale}: SSR output must contain zero replacement characters (mojibake)`
    );
    assert.match(html, /data-testid="moderation-unlock-card"/);
    assert.match(html, /data-testid="moderation-secret-input"/);
    assert.match(html, /type="password"/);
    assert.match(html, /autoComplete="off"|autocomplete="off"/);
    assert.match(html, /data-testid="moderation-memory-hint"/);
    assert.doesNotMatch(
      html,
      /data-testid="moderation-remember-checkbox"/,
      `${locale}: must not persist moderation secret in browser storage`
    );
    assert.match(html, /data-testid="moderation-unlock-submit"/);
    assert.doesNotMatch(
      html,
      /\brole="dialog"|\baria-modal=/,
      `${locale}: SSR output must use native <dialog> without role="dialog" or aria-modal`
    );
    assert.doesNotMatch(
      html,
      /<select[\s>]/,
      `${locale}: SSR output must not render raw <select> elements`
    );

    for (const snippet of expectedSnippets) {
      assert.ok(
        html.includes(snippet),
        `${locale}: SSR output must include localized text "${snippet}"`
      );
    }

    const metadata = await generateModerationMetadata({
      params: Promise.resolve({ locale }),
    });
    assert.equal(
      typeof metadata.title === 'string' && metadata.title.length > 0,
      true,
      `${locale}: generateMetadata must return a non-empty title`
    );
    assert.equal(
      typeof metadata.description === 'string' &&
        metadata.description.length > 0,
      true,
      `${locale}: generateMetadata must return a non-empty description`
    );
    assert.deepEqual(
      metadata.robots,
      { index: false, follow: false },
      `${locale}: /admin/moderation must enforce robots: { index: false, follow: false }`
    );
  }

  assert.equal(
    moderationDynamic,
    'force-dynamic',
    '/admin/moderation page must export dynamic = "force-dynamic"'
  );

  // 2. Source hygiene & security guards on PlaceModerationConsole.tsx and page.tsx.
  const consoleSrc = readFileSync(consolePath, 'utf8');
  const pageSrc = readFileSync(pagePath, 'utf8');
  const tabsSrc = readFileSync(tabsPath, 'utf8');
  const robotsSrc = readFileSync(robotsPath, 'utf8');
  const sitemapSrc = readFileSync(sitemapPath, 'utf8');

  // Every fetch() call in PlaceModerationConsole.tsx must include redirect: 'error' and cache: 'no-store'.
  const fetchMatches = [...consoleSrc.matchAll(/\bfetch\s*\(/g)];
  assert.ok(
    fetchMatches.length >= 4,
    `Expected at least 4 fetch() calls in PlaceModerationConsole.tsx, found ${fetchMatches.length}`
  );
  for (const match of fetchMatches) {
    const start = match.index ?? 0;
    const windowSlice = consoleSrc.slice(start, start + 420);
    assert.match(
      windowSlice,
      /redirect:\s*'error'/,
      `fetch() at offset ${start} must include redirect: 'error'`
    );
    assert.match(
      windowSlice,
      /cache:\s*'no-store'/,
      `fetch() at offset ${start} must include cache: 'no-store'`
    );
  }

  assert.doesNotMatch(
    consoleSrc,
    /\blocalStorage\b|\bsessionStorage\b/,
    'PlaceModerationConsole.tsx must never touch localStorage or sessionStorage'
  );
  assert.ok(
    tabsSrc.includes('ref={ref}'),
    'tabs.tsx TabsTrigger must forward ref to the underlying button element'
  );
  assert.doesNotMatch(
    consoleSrc,
    /\bconsole\.(?:log|debug|info|warn|error)\b/,
    'PlaceModerationConsole.tsx must never log moderation secrets or responses to console'
  );
  assert.doesNotMatch(
    consoleSrc,
    /role="dialog"|aria-modal="true"/,
    'PlaceModerationConsole.tsx must never use role="dialog" or aria-modal="true"'
  );
  assert.doesNotMatch(
    consoleSrc,
    /<select[\s>]/,
    'PlaceModerationConsole.tsx must never use raw <select> elements'
  );
  assert.doesNotMatch(
    consoleSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, ''),
    /#[0-9a-f]{3,8}/i,
    'PlaceModerationConsole.tsx must contain zero hardcoded hex colors'
  );

  for (const requiredToken of [
    "'X-Rate-Moderation-Secret'",
    '/api/v1/rate/admin/place-photos',
    '/api/v1/rate/admin/place-claims',
    'DNS_TXT_NOT_VERIFIED',
    'ALREADY_VERIFIED',
    'INVALID_STATE_TRANSITION',
    "from '@/components/ui/dialog'",
    "from '@/components/ui/tabs'",
  ]) {
    assert.ok(
      consoleSrc.includes(requiredToken),
      `PlaceModerationConsole.tsx must include ${requiredToken}`
    );
  }

  assert.ok(
    pageSrc.includes('robots: { index: false, follow: false }'),
    'admin/moderation/page.tsx must export robots: { index: false, follow: false }'
  );
  assert.ok(
    robotsSrc.includes("'/admin'"),
    'robots.ts must keep /admin in PRIVATE_DISALLOW_PATHS'
  );
  assert.equal(
    sitemapSrc.includes('/admin'),
    false,
    'sitemap.ts must not include /admin routes'
  );

  // Zero em-dashes, en-dashes, or HTML dash entities across all touched/new files.
  for (const [label, content] of [
    ['PlaceModerationConsole.tsx', consoleSrc],
    ['admin/moderation/page.tsx', pageSrc],
    ['tabs.tsx', tabsSrc],
    [
      'place-moderation-console.test.ts',
      readFileSync(fileURLToPath(import.meta.url), 'utf8'),
    ],
  ] as const) {
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(content),
      false,
      `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
    );
  }

  console.warn('  ✅ PlaceModerationConsole & /admin/moderation suite passed');
}

void main();
