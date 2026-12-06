import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import {
  CACHED_DETAIL_PAGE_SEGMENTS,
  CACHED_STATIC_PAGE_SEGMENTS,
  isCachedPagePath,
} from '../csp-routes';

// DOS/Rate#1348: a cached (ISR or static) page has no CSP nonce in its HTML, so the
// proxy must not send it a nonce policy. This test keeps the route lists in step with
// the page files: `force-dynamic` pages render per request, every other page is cached.

const localeDir = join(import.meta.dirname, '..', '..', 'app', '[locale]');
const pageFile = (dir: string) => join(localeDir, dir, 'page.tsx');
const isForceDynamic = (file: string) =>
  /export const dynamic = ['"]force-dynamic['"]/.test(
    readFileSync(file, 'utf8')
  );

/**
 * Why a source file cannot be a cached page: it reads the request (`cookies()`,
 * `headers()`, `draftMode`, `connection()`, `noStore()`), opts out of the cache
 * (`revalidate = 0`, `fetchCache = 'force-no-store'`), or exports a `dynamic` or
 * `revalidate` this check cannot read as a literal. Fails closed: anything it cannot
 * prove cached is reported, and then the route does not belong in the cached lists.
 * Limit: it reads one file at a time, so a request read hidden in an imported
 * component or helper is not seen (today only `lib/i18n.ts` uses `next/headers`, and
 * only when the locale segment is missing). Review such imports by hand.
 */
export function dynamicSignals(source: string): string[] {
  const found: string[] = [];
  if (
    /import\s*(?:type\s*)?\{[^}]*\b(?:cookies|headers|draftMode)\b[^}]*\}\s*from\s*['"]next\/headers['"]/.test(
      source
    )
  ) {
    found.push('imports cookies, headers or draftMode from next/headers');
  }
  if (
    /import\s*\*\s*as\s+\w+\s*from\s*['"]next\/headers['"]|import\s*\(\s*['"]next\/headers['"]\s*\)|require\s*\(\s*['"]next\/headers['"]\s*\)/.test(
      source
    )
  ) {
    found.push('imports next/headers as a namespace or dynamically');
  }
  if (
    /export\s*\{[^}]*\b(?:dynamic|revalidate|fetchCache)\b[^}]*\}/.test(source)
  ) {
    found.push('re-exports dynamic, revalidate or fetchCache');
  }
  if (/\bconnection\s*\(\s*\)/.test(source)) found.push('calls connection()');
  if (/\b(?:unstable_)?noStore\s*\(\s*\)/.test(source))
    found.push('calls noStore()');
  if (/\bdraftMode\b/.test(source)) found.push('mentions draftMode');
  if (/export\s+const\s+revalidate\s*=\s*0\b/.test(source)) {
    found.push('revalidate = 0');
  }
  if (
    /export\s+(?:const|let|var)\s+revalidate\b/.test(source) &&
    !/export\s+const\s+revalidate\s*=\s*(?:[1-9]\d*|false)\s*;/.test(source)
  ) {
    found.push('revalidate is not a positive number or false literal');
  }
  if (
    /export\s+(?:const|let|var)\s+dynamic\b/.test(source) &&
    !/export\s+const\s+dynamic\s*=\s*['"](?:auto|force-static|error)['"]\s*;/.test(
      source
    )
  ) {
    found.push('dynamic is not a literal auto, force-static or error');
  }
  if (/export\s+const\s+fetchCache\s*=\s*['"]force-no-store['"]/.test(source)) {
    found.push("fetchCache = 'force-no-store'");
  }
  return found;
}

function main() {
  console.log('🧪 CSP cached-page routes suite (DOS/Rate#1348)');

  // Classification by example.
  for (const p of [
    '/',
    '/about-us',
    '/about-us/',
    '/ABOUT-US',
    '/vi/about-us',
    '/en',
    '/cs/faq',
    '/leaderboard',
    '/merchants',
    '/merchants/anker.vn',
    '/smartphones/apple-iphone-17-pro-max',
    '/en/smartphones/apple-iphone-17-pro-max/',
    '/compare/iphone-16-vs-iphone-17',
    '/real-estate-projects/some-project',
  ]) {
    assert.equal(isCachedPagePath(p), true, `${p} is cached`);
  }
  for (const p of [
    '/smartphones',
    '/en/smartphones',
    '/inspect',
    '/login',
    '/register',
    '/forgot-password',
    '/two-factor-auth',
    '/deals',
    '/compare',
    '/tvs',
    '/smartphones/a/b',
    '/smartphones//a',
    '//smartphones',
    '/unknown-page',
    '/unknown/slug',
    '/about-us/team',
    '/api/v1/rate/health',
    '',
    'smartphones/a',
  ]) {
    assert.equal(
      isCachedPagePath(p),
      false,
      `${p || '(empty)'} is per request`
    );
  }
  for (const bad of [undefined, null, 7, {}, [], '/'.repeat(600)]) {
    assert.equal(
      isCachedPagePath(bad),
      false,
      `${String(bad).slice(0, 8)} is not a path`
    );
  }
  // A locale-looking word that is not a locale is a segment like any other.
  assert.equal(isCachedPagePath('/viet'), false);
  assert.equal(isCachedPagePath('/english-centers/x'), true);

  // No duplicates in the lists.
  for (const list of [
    CACHED_STATIC_PAGE_SEGMENTS,
    CACHED_DETAIL_PAGE_SEGMENTS,
  ]) {
    assert.equal(new Set(list).size, list.length);
  }

  // The lists match the page files.
  const topDirs = readdirSync(localeDir, { withFileTypes: true })
    .filter(
      (d) =>
        d.isDirectory() && d.name !== '__tests__' && d.name !== 'components'
    )
    .map((d) => d.name);
  const pagesWithPage = topDirs.filter((d) => existsSync(pageFile(d)));
  assert.ok(pagesWithPage.length > 30, 'the page directories were found');

  const expectedStatic = pagesWithPage
    .filter((d) => !isForceDynamic(pageFile(d)))
    .sort();
  assert.deepEqual(
    [...CACHED_STATIC_PAGE_SEGMENTS].sort(),
    expectedStatic,
    'single-segment cached pages = the pages that are not force-dynamic'
  );
  for (const d of pagesWithPage.filter((d) => isForceDynamic(pageFile(d)))) {
    assert.equal(
      isCachedPagePath(`/${d}`),
      false,
      `/${d} is force-dynamic: per request`
    );
  }
  assert.equal(existsSync(join(localeDir, 'page.tsx')), true);
  assert.equal(
    isForceDynamic(join(localeDir, 'page.tsx')),
    false,
    'the home page is cached'
  );

  const expectedDetail = topDirs
    .filter((d) =>
      readdirSync(join(localeDir, d), { withFileTypes: true }).some(
        (e) =>
          e.isDirectory() &&
          /^\[[^\]]+\]$/.test(e.name) &&
          existsSync(join(localeDir, d, e.name, 'page.tsx'))
      )
    )
    .sort();
  assert.deepEqual(
    [...CACHED_DETAIL_PAGE_SEGMENTS].sort(),
    expectedDetail,
    'every /<segment>/[param] page is listed as cached'
  );
  for (const d of expectedDetail) {
    for (const entry of readdirSync(join(localeDir, d), {
      withFileTypes: true,
    })) {
      if (!entry.isDirectory() || !/^\[[^\]]+\]$/.test(entry.name)) continue;
      const file = join(localeDir, d, entry.name, 'page.tsx');
      if (existsSync(file)) {
        assert.equal(
          isForceDynamic(file),
          false,
          `${d}/${entry.name} must be cached`
        );
      }
      // No deeper page under a detail page, which the 2-segment rule would not cover.
      const deeper = readdirSync(join(localeDir, d, entry.name), {
        withFileTypes: true,
      }).filter((e) => e.isDirectory() && e.name !== '__tests__');
      assert.deepEqual(
        deeper.map((e) => e.name),
        [],
        `${d}/${entry.name} has no nested route`
      );
    }
  }

  // The scanner itself: each signal is caught, a plain ISR page is clean.
  const clean =
    'export const revalidate = 300;\nexport default function P() { return null; }';
  assert.deepEqual(dynamicSignals(clean), []);
  assert.deepEqual(
    dynamicSignals("export const dynamic = 'force-static';"),
    []
  );
  for (const bad of [
    "import { cookies } from 'next/headers';",
    "import { headers, cookies } from 'next/headers';",
    "import {\n  draftMode,\n} from 'next/headers';",
    "import * as h from 'next/headers';",
    "const { cookies } = await import('next/headers');",
    "export { dynamic } from './config';",
    "import { connection } from 'next/server';\nawait connection();",
    "import { unstable_noStore as x } from 'next/cache';\nunstable_noStore();",
    'export const revalidate = 0;',
    'export const revalidate = REVALIDATE;',
    'export const revalidate = 300 * 2;',
    "export const dynamic = 'force-dynamic';",
    'export const dynamic = DYNAMIC;',
    "export let dynamic = 'auto';",
    "export const fetchCache = 'force-no-store';",
    'const d = await draftMode();',
  ]) {
    assert.notDeepEqual(dynamicSignals(bad), [], bad);
  }

  // Fail closed: no page or layout of a cached route may read the request or leave
  // the cache, or the strict-free policy would be sent to HTML that has a nonce.
  const layoutChain = (dir: string) =>
    [
      join(localeDir, '..', 'layout.tsx'),
      join(localeDir, 'layout.tsx'),
      join(localeDir, 'template.tsx'),
      join(localeDir, dir, 'layout.tsx'),
      join(localeDir, dir, 'template.tsx'),
    ].filter((f) => existsSync(f));
  const cachedFiles = new Map<string, string[]>();
  cachedFiles.set('home', [
    join(localeDir, 'page.tsx'),
    join(localeDir, 'layout.tsx'),
  ]);
  for (const d of CACHED_STATIC_PAGE_SEGMENTS) {
    cachedFiles.set(d, [pageFile(d), ...layoutChain(d)]);
  }
  for (const d of CACHED_DETAIL_PAGE_SEGMENTS) {
    for (const entry of readdirSync(join(localeDir, d), {
      withFileTypes: true,
    })) {
      if (!entry.isDirectory() || !/^\[[^\]]+\]$/.test(entry.name)) continue;
      cachedFiles.set(`${d}/${entry.name}`, [
        join(localeDir, d, entry.name, 'page.tsx'),
        join(localeDir, d, entry.name, 'layout.tsx'),
        ...layoutChain(d),
      ]);
    }
  }
  const offenders: string[] = [];
  for (const [route, files] of cachedFiles) {
    for (const file of new Set(files)) {
      if (!existsSync(file)) continue;
      for (const signal of dynamicSignals(readFileSync(file, 'utf8'))) {
        offenders.push(
          `${route} (${file.slice(localeDir.length + 1)}): ${signal}`
        );
      }
    }
  }
  assert.deepEqual(
    offenders,
    [],
    'a listed cached page reads the request or opts out of the cache'
  );

  console.log('✅ CSP cached-page routes suite passed (DOS/Rate#1348)');
}

main();
