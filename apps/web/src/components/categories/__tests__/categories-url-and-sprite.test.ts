import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  CANONICAL_CATEGORIES_PATH,
  DEFAULT_CATEGORIES_URL_STATE,
  MAX_CATEGORIES_QUERY_LENGTH,
  buildCategoriesHref,
  getCategoriesLocationSearchKey,
  isCategoriesPathname,
  parseCategoriesUrlState,
  readCategoriesUrlStateFromLocation,
  sanitizeCategoryGroupParam,
  sanitizeCategorySearchQuery,
  subscribeCategoriesPopState,
  syncCategoriesHistory,
  type CategoriesHistoryLike,
  type CategoriesLocationLike,
  type CategoriesPopStateWindowLike,
  type CategoriesUrlState,
} from '@/lib/categories-url';
import { LEADERBOARD_MACRO_GROUP_ORDER } from '@/lib/leaderboard-hub';
import { ALL_CANONICAL_CATEGORY_SLUGS } from '@/lib/rate-domain-core';
import {
  CATEGORY_ICON_SPRITE_URL,
  CATEGORY_SLUG_ICON_MAP,
  CATEGORY_SPRITE_ICON_IDS,
  CategoryGroupIcon,
  CategoryIcon,
  CategorySpriteIcon,
  MACRO_GROUP_ICON_MAP,
  getCategorySpriteIconId,
  getMacroGroupSpriteIconId,
} from '../CategoryIcon';

const here = dirname(fileURLToPath(import.meta.url));
const webRoot = join(here, '..', '..', '..', '..');
const webSrcDir = join(webRoot, 'src');
const spritePath = join(webRoot, 'public', 'img', 'category-icons.svg');

function testSpriteFileIntegrity() {
  assert.ok(
    existsSync(spritePath) && statSync(spritePath).isFile(),
    'apps/web/public/img/category-icons.svg must exist'
  );
  const spriteBytes = statSync(spritePath).size;
  assert.ok(
    spriteBytes > 1_000 && spriteBytes < 24_000,
    `category-icons.svg size (${spriteBytes} B) should stay compact`
  );

  const svg = readFileSync(spritePath, 'utf8');
  assert.equal(
    /[\u2013\u2014]/.test(svg),
    false,
    'sprite must not contain em/en-dashes'
  );
  assert.equal(
    /<script\b|\bon[a-z]+\s*=|javascript:|https?:\/\//i.test(
      svg.replace('xmlns="http://www.w3.org/2000/svg"', '')
    ),
    false,
    'sprite must contain only clean static SVG symbols without scripts or external URLs'
  );

  const symbolMatches = [
    ...svg.matchAll(
      /<symbol\s+id="category-icon-([A-Za-z0-9]+)"\s+viewBox="([^"]+)">([\s\S]*?)<\/symbol>/g
    ),
  ];
  assert.equal(
    symbolMatches.length,
    25,
    `category-icons.svg must define exactly 25 symbols (got ${symbolMatches.length})`
  );

  const foundIds: string[] = [];
  for (const match of symbolMatches) {
    const [, id, viewBox, inner] = match;
    assert.ok(id, 'symbol must have an id');
    assert.equal(
      viewBox,
      '0 0 16 16',
      `symbol ${id} must use 0 0 16 16 viewBox`
    );
    assert.ok(
      inner && inner.includes('<path '),
      `symbol ${id} must contain path geometry`
    );
    foundIds.push(id);
  }

  assert.equal(
    new Set(foundIds).size,
    foundIds.length,
    'category-icons.svg must not contain duplicate symbol IDs'
  );
  assert.deepEqual(
    [...foundIds].sort(),
    [...CATEGORY_SPRITE_ICON_IDS].sort(),
    'CATEGORY_SPRITE_ICON_IDS must match category-icons.svg symbols 1:1'
  );
}

function testCategoryIconComponentAndSourceGuards() {
  assert.ok(
    CATEGORY_ICON_SPRITE_URL.startsWith('/img/category-icons.svg'),
    'CATEGORY_ICON_SPRITE_URL must point to /img/category-icons.svg'
  );

  const iconComponentSrc = readFileSync(
    join(webSrcDir, 'components/categories/CategoryIcon.tsx'),
    'utf8'
  );
  assert.equal(
    /^\s*['"]use client['"]/.test(iconComponentSrc),
    false,
    'CategoryIcon.tsx must remain server-safe (no use client directive)'
  );

  const zeroReactIconsFiles = [
    'components/categories/CategoryIcon.tsx',
    'components/categories/CategoriesDirectoryClient.tsx',
    'app/[locale]/categories/page.tsx',
  ] as const;
  for (const relPath of zeroReactIconsFiles) {
    const src = readFileSync(join(webSrcDir, relPath), 'utf8');
    assert.equal(
      /\bfrom\s+['"]react-icons(?:\/[^'"]+)?['"]|\bimport\s*\(\s*['"]react-icons/.test(
        src
      ),
      false,
      `${relPath} must not import react-icons`
    );
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      `${relPath} must not contain em/en-dashes`
    );
  }

  for (const extraRelPath of [
    'lib/categories-url.ts',
    'components/categories/__tests__/categories-url-and-sprite.test.ts',
  ] as const) {
    const src = readFileSync(join(webSrcDir, extraRelPath), 'utf8');
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(src),
      false,
      `${extraRelPath} must not contain em/en-dashes`
    );
  }

  const pageSrc = readFileSync(
    join(webSrcDir, 'app/[locale]/categories/page.tsx'),
    'utf8'
  );
  assert.match(
    pageSrc,
    /export\s+const\s+revalidate\s*=\s*300\s*;/,
    'categories/page.tsx must preserve ISR revalidate = 300'
  );
  assert.equal(
    /\b(force-dynamic|useSearchParams|cookies\(|headers\(|noStore\()/.test(
      pageSrc
    ),
    false,
    'categories/page.tsx must not opt out of static/ISR caching'
  );

  const clientSrc = readFileSync(
    join(webSrcDir, 'components/categories/CategoriesDirectoryClient.tsx'),
    'utf8'
  );
  assert.equal(
    /\b(useSearchParams|useRouter|usePathname|router\.replace|Suspense)\b/.test(
      clientSrc
    ),
    false,
    'CategoriesDirectoryClient must use History API helpers instead of next/navigation hooks or Suspense'
  );
  assert.match(
    clientSrc,
    /from\s+['"]@\/lib\/categories-url['"]/,
    'CategoriesDirectoryClient must import URL helpers from @/lib/categories-url'
  );

  // Render all 25 sprite icons and verify `<use href>` and zero inline `<path>`
  for (const id of CATEGORY_SPRITE_ICON_IDS) {
    const markup = renderToStaticMarkup(
      React.createElement(CategorySpriteIcon, { name: id })
    );
    assert.ok(
      markup.includes(`href="${CATEGORY_ICON_SPRITE_URL}#category-icon-${id}"`),
      `CategorySpriteIcon(${id}) must render matching <use href>`
    );
    assert.ok(
      markup.includes('aria-hidden="true"'),
      `CategorySpriteIcon(${id}) must default to aria-hidden="true"`
    );
    assert.equal(
      markup.includes('<path'),
      false,
      `CategorySpriteIcon(${id}) must not inline SVG <path> data`
    );
  }

  // Labeled icon omits aria-hidden="true"
  const labeledMarkup = renderToStaticMarkup(
    React.createElement(CategorySpriteIcon, {
      name: 'search',
      role: 'img',
      'aria-label': 'Search categories',
    })
  );
  assert.equal(labeledMarkup.includes('aria-hidden'), false);
  assert.ok(labeledMarkup.includes('aria-label="Search categories"'));

  // Hostile icon names fall back safely to grid
  for (const hostile of ['__proto__', 'constructor', '../../evil', '']) {
    const markup = renderToStaticMarkup(
      React.createElement(CategorySpriteIcon, {
        name: hostile as never,
      })
    );
    assert.ok(
      markup.includes(`href="${CATEGORY_ICON_SPRITE_URL}#category-icon-grid"`),
      `Hostile icon name "${hostile}" must fall back to grid`
    );
  }

  // Every canonical category slug maps to a valid sprite ID
  assert.equal(
    Object.keys(CATEGORY_SLUG_ICON_MAP).length,
    ALL_CANONICAL_CATEGORY_SLUGS.length,
    'CATEGORY_SLUG_ICON_MAP must cover all 38 canonical slugs'
  );
  for (const slug of ALL_CANONICAL_CATEGORY_SLUGS) {
    const iconId = getCategorySpriteIconId(slug);
    assert.ok(
      CATEGORY_SPRITE_ICON_IDS.includes(iconId),
      `slug ${slug} resolved to invalid icon id ${iconId}`
    );
    const html = renderToStaticMarkup(
      React.createElement(CategoryIcon, { slug })
    );
    assert.ok(
      html.includes(`#category-icon-${iconId}`),
      `CategoryIcon(${slug}) must reference #category-icon-${iconId}`
    );
  }

  // Unknown and prototype-key slugs fall back to grid
  for (const badSlug of [
    'unknown-slug',
    '__proto__',
    'constructor',
    'toString',
  ]) {
    assert.equal(getCategorySpriteIconId(badSlug), 'grid');
  }

  // Every macro group maps to a valid sprite ID
  assert.equal(
    Object.keys(MACRO_GROUP_ICON_MAP).length,
    LEADERBOARD_MACRO_GROUP_ORDER.length
  );
  for (const groupId of LEADERBOARD_MACRO_GROUP_ORDER) {
    const iconId = getMacroGroupSpriteIconId(groupId);
    assert.ok(CATEGORY_SPRITE_ICON_IDS.includes(iconId));
    const html = renderToStaticMarkup(
      React.createElement(CategoryGroupIcon, { groupId })
    );
    assert.ok(html.includes(`#category-icon-${iconId}`));
  }
  for (const badGroup of ['unknown', '__proto__', 'constructor', 'valueOf']) {
    assert.equal(getMacroGroupSpriteIconId(badGroup), 'grid');
  }
}

function testCategoriesUrlParsingAndSanitization() {
  assert.equal(CANONICAL_CATEGORIES_PATH, '/categories');
  assert.deepEqual(DEFAULT_CATEGORIES_URL_STATE, { group: 'all', q: '' });

  // Group sanitization
  for (const group of LEADERBOARD_MACRO_GROUP_ORDER) {
    assert.equal(sanitizeCategoryGroupParam(group), group);
    assert.equal(
      sanitizeCategoryGroupParam(`  ${group.toUpperCase()}  `),
      group
    );
  }
  const onlyTech = new Set(['tech']);
  assert.equal(sanitizeCategoryGroupParam('tech', onlyTech), 'tech');
  assert.equal(sanitizeCategoryGroupParam('foodStays', onlyTech), 'all');

  for (const invalidGroup of [
    null,
    undefined,
    123,
    '',
    '   ',
    'all',
    'ALL',
    'unknown',
    '__proto__',
    'constructor',
    'prototype',
    'tech\u0000',
    'tech\n',
    'tech\u200B',
    'tech\u202E',
    'tech\uD800',
    'a'.repeat(65),
  ]) {
    assert.equal(
      sanitizeCategoryGroupParam(invalidGroup),
      'all',
      `Invalid group ${JSON.stringify(invalidGroup)} must sanitize to "all"`
    );
  }

  // Search query sanitization
  assert.equal(sanitizeCategorySearchQuery('  Điện   thoại  '), 'Điện thoại');
  assert.equal(
    sanitizeCategorySearchQuery('Kavárny\t\nPraha'),
    'Kavárny Praha'
  );
  assert.equal(sanitizeCategorySearchQuery('a\u200B\u202Eb\u0007c'), 'abc');
  // Lone surrogates stripped BEFORE control chars so no coalescing happens
  assert.equal(sanitizeCategorySearchQuery('ok\uD800\u0000\uDC00end'), 'okend');
  // UTF-16 safe truncation does not split surrogate pairs at max length
  const boundaryEmoji = `${'a'.repeat(MAX_CATEGORIES_QUERY_LENGTH - 1)}😀tail`;
  const truncated = sanitizeCategorySearchQuery(boundaryEmoji);
  assert.equal(truncated.length, MAX_CATEGORIES_QUERY_LENGTH - 1);
  assert.equal(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
      truncated
    ),
    false,
    'Truncated query must not end with a lone surrogate'
  );
  assert.equal(sanitizeCategorySearchQuery(null), '');
  assert.equal(sanitizeCategorySearchQuery(42), '');

  // Pathname guard
  for (const validPath of [
    '/categories',
    '/categories/',
    '/vi/categories',
    '/en/categories/',
    '/cs/categories',
    '/EN/Categories',
  ]) {
    assert.equal(
      isCategoriesPathname(validPath),
      true,
      `${validPath} should be valid`
    );
  }
  for (const invalidPath of [
    '',
    '/',
    '/smartphones',
    '/categories/smartphones',
    '/categories?group=tech',
    '/categories#tech',
    '/categories\\x',
    '/categories\u0000',
    '/categories\u200B',
    '/categories\uD800',
    `/${'a'.repeat(2_050)}`,
    null,
    undefined,
  ]) {
    assert.equal(
      isCategoriesPathname(invalidPath),
      false,
      `${JSON.stringify(invalidPath)} must be rejected`
    );
  }

  // Parsing URL state
  assert.deepEqual(parseCategoriesUrlState('?group=foodStays&q=cafe'), {
    group: 'foodStays',
    q: 'cafe',
  });
  assert.deepEqual(
    parseCategoriesUrlState(new URLSearchParams('group=TECH&q=%20laptop%20')),
    { group: 'tech', q: 'laptop' }
  );
  assert.deepEqual(
    parseCategoriesUrlState('?group=foodStays&q=cafe', onlyTech),
    {
      group: 'all',
      q: 'cafe',
    }
  );
  assert.deepEqual(parseCategoriesUrlState('?q=phone\uD800&__proto__=1'), {
    group: 'all',
    q: 'phone',
  });
  assert.deepEqual(parseCategoriesUrlState(''), { group: 'all', q: '' });

  // Oversized search strings (> 16,384 chars) and oversized URLSearchParams
  const hugeSearch = `?group=tech&q=laptop&pad=${'x'.repeat(20_000)}`;
  assert.deepEqual(parseCategoriesUrlState(hugeSearch), {
    group: 'tech',
    q: 'laptop',
  });

  const manyParams = new URLSearchParams();
  for (let i = 0; i < 150; i += 1) {
    manyParams.append(`k${i}`, `v${i}`);
  }
  const builtFromMany = buildCategoriesHref(
    { group: 'tech', q: '' },
    { currentSearch: manyParams }
  );
  const parsedBuiltMany = new URLSearchParams(
    builtFromMany.split('?')[1] ?? ''
  );
  assert.equal(parsedBuiltMany.get('group'), 'tech');
  assert.equal(parsedBuiltMany.get('k0'), 'v0');
  assert.equal(parsedBuiltMany.get('k149'), null);

  // Oversized unrelated param (> 2,048 chars) is skipped; long q near totalChars cap does not drop subsequent group
  const nearCapParams = new URLSearchParams();
  for (let i = 0; i < 8; i += 1) {
    nearCapParams.append(`p${i}`, 'a'.repeat(2_000));
  }
  nearCapParams.append('oversized', 'z'.repeat(2_500));
  nearCapParams.append('q', 'b'.repeat(500));
  nearCapParams.append('group', 'tech');
  assert.deepEqual(parseCategoriesUrlState(nearCapParams), {
    group: 'tech',
    q: '',
  });

  // Building hrefs
  assert.equal(buildCategoriesHref({ group: 'all', q: '' }), '/categories');
  assert.equal(
    buildCategoriesHref({ group: 'tech', q: '' }),
    '/categories?group=tech'
  );
  assert.equal(
    buildCategoriesHref({ group: 'all', q: 'laptop' }),
    '/categories?q=laptop'
  );
  assert.equal(
    buildCategoriesHref(
      { group: 'financeTelecom', q: 'ngân hàng' },
      { currentSearch: '?utm_source=nav&group=tech&q=old', hash: '#list' }
    ),
    '/categories?utm_source=nav&group=financeTelecom&q=ng%C3%A2n+h%C3%A0ng#list'
  );
  assert.equal(
    buildCategoriesHref(
      { group: 'all', q: '' },
      { currentSearch: '?utm_source=nav&group=tech&q=old', hash: '#list' }
    ),
    '/categories?utm_source=nav#list'
  );
  assert.equal(
    buildCategoriesHref(
      { group: 'tech', q: '' },
      {
        currentSearch: '?__proto__=bad&utm=ok',
        hash: '#bad\uD800',
        allowedGroups: onlyTech,
      }
    ),
    '/categories?utm=ok&group=tech'
  );
}

function testHistorySyncAndPopState() {
  // 1. Clean default URL is a no-op (never touches replaceState)
  const historyStateToken = { __NA: true, tree: ['categories'] };
  const calls: Array<{ state: unknown; url: string }> = [];
  const makeHistory = (): CategoriesHistoryLike => ({
    state: historyStateToken,
    replaceState(data, _unused, url) {
      calls.push({ state: data, url: String(url) });
    },
  });

  const lastKeyRef: { current: string | null } = { current: null };
  assert.equal(
    syncCategoriesHistory(
      { pathname: '/categories', search: '', hash: '' },
      makeHistory(),
      { group: 'all', q: '' },
      { lastLocationKeyRef: lastKeyRef }
    ),
    false
  );
  assert.equal(calls.length, 0);
  assert.equal(lastKeyRef.current, '/categories');

  // 2. Updates ?group= and ?q= while preserving window.history.state and unrelated params + hash
  assert.equal(
    syncCategoriesHistory(
      { pathname: '/categories', search: '?utm=1', hash: '#top' },
      makeHistory(),
      { group: 'appliances', q: 'tivi' },
      { lastLocationKeyRef: lastKeyRef }
    ),
    true
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.state, historyStateToken);
  assert.equal(calls[0]?.url, '/categories?utm=1&group=appliances&q=tivi#top');
  assert.equal(lastKeyRef.current, '/categories?utm=1&group=appliances&q=tivi');

  // 3. Matching canonical URL is a no-op (including trailing space while typing)
  assert.equal(
    syncCategoriesHistory(
      {
        pathname: '/categories',
        search: '?utm=1&group=appliances&q=tivi',
        hash: '#top',
      },
      makeHistory(),
      { group: 'appliances', q: 'tivi ' },
      { lastLocationKeyRef: lastKeyRef }
    ),
    false
  );
  assert.equal(calls.length, 1);

  // 3b. Locale-prefixed pathnames preserve their locale prefix while normalizing trailing slashes
  assert.deepEqual(
    readCategoriesUrlStateFromLocation({
      pathname: '/en/categories/',
      search: '?group=tech&q=phone',
    }),
    { group: 'tech', q: 'phone' }
  );
  const beforeLocaleNoopCount = calls.length;
  assert.equal(
    syncCategoriesHistory(
      { pathname: '/en/categories', search: '', hash: '' },
      makeHistory(),
      { group: 'all', q: '' },
      { lastLocationKeyRef: lastKeyRef }
    ),
    false
  );
  assert.equal(calls.length, beforeLocaleNoopCount);
  assert.equal(lastKeyRef.current, '/en/categories');
  assert.equal(
    syncCategoriesHistory(
      { pathname: '/en/categories', search: '?group=tech', hash: '' },
      makeHistory(),
      { group: 'tech', q: '' },
      { lastLocationKeyRef: lastKeyRef }
    ),
    false
  );
  assert.equal(calls.length, beforeLocaleNoopCount);
  assert.equal(
    syncCategoriesHistory(
      { pathname: '/en/categories/', search: '?group=tech', hash: '' },
      makeHistory(),
      { group: 'tech', q: 'phone' },
      { lastLocationKeyRef: lastKeyRef }
    ),
    true
  );
  assert.equal(
    calls[calls.length - 1]?.url,
    '/en/categories?group=tech&q=phone'
  );
  assert.equal(
    syncCategoriesHistory(
      { pathname: '/categories/', search: '?group=tech', hash: '#top\u200B' },
      makeHistory(),
      { group: 'tech', q: '' },
      { lastLocationKeyRef: lastKeyRef }
    ),
    true
  );
  assert.equal(calls[calls.length - 1]?.url, '/categories?group=tech#top');

  // 3c. Rejects lone surrogate in location.hash without calling replaceState
  const beforeBadHash = calls.length;
  assert.equal(
    syncCategoriesHistory(
      { pathname: '/categories', search: '', hash: '#bad\uD800' },
      makeHistory(),
      { group: 'tech', q: '' }
    ),
    false
  );
  assert.equal(calls.length, beforeBadHash);

  // 4. Canonicalizes invalid/corrupted managed params (including lone surrogate in group)
  const beforeCorruptCount = calls.length;
  assert.equal(
    syncCategoriesHistory(
      { pathname: '/categories', search: '?group=bad\uD800&utm=1', hash: '' },
      makeHistory(),
      { group: 'all', q: '' },
      { lastLocationKeyRef: lastKeyRef }
    ),
    true
  );
  assert.equal(calls[beforeCorruptCount]?.url, '/categories?utm=1');

  // 5. Never mutates history when pathname is not /categories
  const beforeOffRouteCount = calls.length;
  assert.equal(
    syncCategoriesHistory(
      { pathname: '/smartphones', search: '', hash: '' },
      makeHistory(),
      { group: 'tech', q: 'iphone' }
    ),
    false
  );
  assert.equal(calls.length, beforeOffRouteCount);

  // 6. Guards SecurityError from sandboxed replaceState and throwing location/history getters
  const throwingHistory: CategoriesHistoryLike = {
    state: null,
    replaceState() {
      throw new DOMException('Blocked by sandbox', 'SecurityError');
    },
  };
  assert.equal(
    syncCategoriesHistory(
      { pathname: '/categories', search: '', hash: '' },
      throwingHistory,
      { group: 'tech', q: 'laptop' }
    ),
    false
  );

  const throwingLocation = {
    get pathname(): string {
      throw new Error('SecurityError');
    },
    get search(): string {
      throw new Error('SecurityError');
    },
  } as unknown as CategoriesLocationLike;
  assert.equal(
    syncCategoriesHistory(throwingLocation, makeHistory(), {
      group: 'tech',
      q: 'a',
    }),
    false
  );
  assert.equal(readCategoriesUrlStateFromLocation(throwingLocation), null);
  assert.equal(getCategoriesLocationSearchKey(throwingLocation), '');

  // 7. readCategoriesUrlStateFromLocation
  assert.deepEqual(
    readCategoriesUrlStateFromLocation({
      pathname: '/categories',
      search: '?group=healthEducation&q=nha+khoa',
    }),
    { group: 'healthEducation', q: 'nha khoa' }
  );
  assert.equal(
    readCategoriesUrlStateFromLocation({
      pathname: '/deals',
      search: '?group=tech',
    }),
    null
  );

  // 8. popstate + Navigation API currententrychange + document click fallback
  const listeners = new Set<() => void>();
  const navListeners = new Set<() => void>();
  const clickListeners = new Set<
    (event: {
      target?: {
        closest?: (
          s: string
        ) => { getAttribute?: (n: string) => string | null } | null;
      };
    }) => void
  >();
  const mockLoc = {
    pathname: '/categories',
    search: '?group=tech',
    hash: '',
    origin: 'https://rate.vn',
  };
  const mockWin: CategoriesPopStateWindowLike = {
    location: mockLoc,
    navigation: {
      addEventListener(_type, fn) {
        navListeners.add(fn);
      },
      removeEventListener(_type, fn) {
        navListeners.delete(fn);
      },
    },
    document: {
      addEventListener(_type, fn) {
        clickListeners.add(fn);
      },
      removeEventListener(_type, fn) {
        clickListeners.delete(fn);
      },
    },
    addEventListener(_type, fn) {
      listeners.add(fn);
    },
    removeEventListener(_type, fn) {
      listeners.delete(fn);
    },
  };

  const popTracker: { current: string | null } = {
    current: '/categories?group=tech',
  };
  const received: CategoriesUrlState[] = [];
  const unsubscribe = subscribeCategoriesPopState({
    win: mockWin,
    allowedGroups: new Set(['tech', 'foodStays']),
    lastLocationKeyRef: popTracker,
    onStateChange: (next) => {
      received.push(next);
    },
  });
  assert.equal(listeners.size, 1);
  assert.equal(navListeners.size, 1);
  assert.equal(clickListeners.size, 1);

  const emitPopState = () => {
    for (const fn of listeners) fn();
  };
  const emitNavEntryChange = () => {
    for (const fn of navListeners) fn();
  };

  // Hash-only popstate must NOT trigger onStateChange
  mockLoc.hash = '#cat-group-heading-tech';
  emitPopState();
  assert.equal(received.length, 0);

  // Back/Forward to a new search updates state
  mockLoc.search = '?group=foodStays&q=cafe';
  emitPopState();
  assert.deepEqual(received, [{ group: 'foodStays', q: 'cafe' }]);

  // Back/Forward to a disallowed group falls back to 'all'
  mockLoc.search = '?group=appliances&q=tv';
  emitPopState();
  assert.deepEqual(received[1], { group: 'all', q: 'tv' });

  // Same-route soft navigation (e.g. Navbar mega-menu pushState -> currententrychange)
  mockLoc.search = '?group=tech';
  emitNavEntryChange();
  assert.deepEqual(received[2], { group: 'tech', q: '' });

  // Our own syncCategoriesHistory must NOT re-trigger synchronous currententrychange
  const syncHistoryWithNav: CategoriesHistoryLike = {
    state: { keep: 1 },
    replaceState(_data, _unused, url) {
      const parsed = new URL(String(url), 'https://rate.vn');
      mockLoc.pathname = parsed.pathname;
      mockLoc.search = parsed.search;
      mockLoc.hash = parsed.hash;
      emitNavEntryChange();
    },
  };
  assert.equal(
    syncCategoriesHistory(
      mockLoc,
      syncHistoryWithNav,
      { group: 'foodStays', q: 'pho' },
      {
        allowedGroups: new Set(['tech', 'foodStays']),
        lastLocationKeyRef: popTracker,
      }
    ),
    true
  );
  assert.equal(
    received.length,
    3,
    'Own replaceState must update lastLocationKeyRef before replaceState so currententrychange is a no-op'
  );

  // Off-route popstate is ignored
  mockLoc.pathname = '/smartphones';
  mockLoc.search = '?q=iphone';
  emitPopState();
  assert.equal(received.length, 3);

  // Unsubscribe removes all listeners
  unsubscribe();
  assert.equal(listeners.size, 0);
  assert.equal(navListeners.size, 0);
  assert.equal(clickListeners.size, 0);
  mockLoc.pathname = '/categories';
  mockLoc.search = '';
  emitPopState();
  emitNavEntryChange();
  assert.equal(received.length, 3);

  // Restricted window that throws on addEventListener returns safe no-op cleanup
  const brokenWin: CategoriesPopStateWindowLike = {
    location: mockLoc,
    addEventListener() {
      throw new Error('Blocked');
    },
    removeEventListener() {
      throw new Error('Blocked');
    },
  };
  const noopCleanup = subscribeCategoriesPopState({
    win: brokenWin,
    onStateChange: () => {},
  });
  assert.doesNotThrow(() => noopCleanup());
}

async function testDocumentClickSoftNavigationFallback() {
  const clickListeners = new Set<
    (event: {
      target?: {
        closest?: (
          s: string
        ) => { getAttribute?: (n: string) => string | null } | null;
      };
    }) => void
  >();
  const mockLoc = {
    pathname: '/categories',
    search: '?group=tech',
    hash: '',
    origin: 'https://rate.vn',
  };
  const mockWin: CategoriesPopStateWindowLike = {
    location: mockLoc,
    document: {
      addEventListener(_type, fn) {
        clickListeners.add(fn);
      },
      removeEventListener(_type, fn) {
        clickListeners.delete(fn);
      },
    },
    addEventListener() {},
    removeEventListener() {},
  };

  const received: CategoriesUrlState[] = [];
  const unsubscribe = subscribeCategoriesPopState({
    win: mockWin,
    allowedGroups: new Set(['tech', 'foodStays']),
    onStateChange: (next) => {
      received.push(next);
    },
  });

  // Simulate clicking a navbar mega-menu link to /categories?group=foodStays
  // where Next.js updates window.location on the next tick via pushState.
  for (const fn of clickListeners) {
    fn({
      target: {
        closest: (selector: string) =>
          selector === 'a[href]'
            ? { getAttribute: () => '/categories?group=foodStays' }
            : null,
      },
    });
  }
  mockLoc.search = '?group=foodStays';
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(received, [{ group: 'foodStays', q: '' }]);

  // Clicking an external link with /categories path does not trigger sync
  for (const fn of clickListeners) {
    fn({
      target: {
        closest: () => ({
          getAttribute: () => 'https://evil.example/categories?group=tech',
        }),
      },
    });
  }
  mockLoc.search = '?group=tech';
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(received.length, 1);

  unsubscribe();
}

async function main() {
  console.warn(
    'Running /categories SVG sprite & History API URL state suite (DOS/Rate#3856)...'
  );
  testSpriteFileIntegrity();
  testCategoryIconComponentAndSourceGuards();
  testCategoriesUrlParsingAndSanitization();
  testHistorySyncAndPopState();
  await testDocumentClickSoftNavigationFallback();
  console.warn('✅ categories-url-and-sprite suite passed');
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
