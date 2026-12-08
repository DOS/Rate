import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
} from '@/lib/client-guards';
import {
  resolveSocialIconKind,
  sanitizeFooterCopyright,
  sanitizeFooterHref,
  sanitizeFooterLink,
  sanitizeFooterLinks,
  sanitizeFooterLocale,
  sanitizeFooterSection,
  sanitizeFooterSections,
  sanitizePopulatedCategorySlugs,
} from '../footer/FooterDynamic';
import {
  MAIN_CONTENT_ID,
  sanitizeMainClassName,
  sanitizePageShellCategorySlugs,
  sanitizePageShellLocale,
  sanitizeSkipLinkLabel,
} from '../page-shell';

const testDir = dirname(fileURLToPath(import.meta.url));
const componentsDir = join(testDir, '..');

function assertCleanText(value: string, context: string): void {
  assert.equal(
    HAS_LONE_SURROGATE_RE.test(value),
    false,
    `${context}: must not contain lone UTF-16 surrogates`
  );
  assert.equal(
    HAS_CONTROL_CHAR_RE.test(value),
    false,
    `${context}: must not contain control characters`
  );
}

function testServerComponentBoundary(): void {
  const footerSrc = readFileSync(
    join(componentsDir, 'footer/FooterDynamic.tsx'),
    'utf8'
  );
  const pageShellSrc = readFileSync(
    join(componentsDir, 'page-shell.tsx'),
    'utf8'
  );
  for (const [name, src] of [
    ['FooterDynamic.tsx', footerSrc],
    ['page-shell.tsx', pageShellSrc],
  ] as const) {
    assert.equal(
      /^\s*['"]use client['"]/.test(src),
      false,
      `${name} must remain a Server Component with 0 client JS`
    );
  }
  assert.equal(MAIN_CONTENT_ID, 'main-content');
}

function testFooterHrefGuards(): void {
  for (const valid of [
    '/',
    '/smartphones',
    '/api/v1/rate/health',
    '/compare?a=1&b=2#top',
    '/img/logo.png',
    'https://github.com/DOS/Rate',
    'https://rate.vn/smartphones',
    'http://localhost:3000/docs',
  ]) {
    const out = sanitizeFooterHref(valid);
    assert.ok(out, `sanitizeFooterHref must accept ${valid}`);
    assertCleanText(out, `sanitizeFooterHref(${valid})`);
  }

  const { proxy: revokedStrObj, revoke: revokeStrObj } = Proxy.revocable(
    {},
    {}
  );
  revokeStrObj();

  for (const unsafe of [
    '',
    '   ',
    '//evil.com/phish',
    '/\\evil.com/phish',
    '/smartphones\\evil',
    '/../etc/passwd',
    '/smartphones/../../secret',
    '/./smartphones',
    '/%2e%2e/secret',
    '/%2e%2e%5csecret',
    '/%ZZ/bad-encoding',
    '/__proto__/test',
    '/constructor/test',
    '/prototype/test',
    'javascript:alert(1)',
    'JAVASCRIPT:void(0)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'ftp://rate.vn/file',
    'mailto:ops@rate.vn',
    'https://user:pass@rate.vn/',
    'https://user@rate.vn/',
    'http://admin:secret@localhost:3000/',
    'https://__proto__/path',
    'https://constructor/path',
    'https://prototype/path',
    'https://rate.vn/\r\nX-Evil: 1',
    '/smartphones\0',
    '/smartphones\uD800',
    '\uDC00/smartphones',
    'https://rate.vn/\uD800\u0000\uDC00',
    '/smartphones with space',
    `/${'a'.repeat(2100)}`,
    null,
    undefined,
    42,
    {},
  ]) {
    assert.equal(
      sanitizeFooterHref(unsafe),
      null,
      `sanitizeFooterHref must reject ${String(unsafe)}`
    );
  }
  assert.equal(
    sanitizeFooterHref(revokedStrObj),
    null,
    'sanitizeFooterHref must reject a revoked Proxy'
  );
}

function testFooterCollectionGuards(): void {
  const { proxy: revokedArray, revoke: revokeArray } = Proxy.revocable(
    [] as unknown[],
    {}
  );
  revokeArray();
  const { proxy: revokedRecord, revoke: revokeRecord } = Proxy.revocable(
    { label: 'Revoked', href: '/revoked' },
    {}
  );
  revokeRecord();

  assert.deepEqual(sanitizeFooterLinks(revokedArray), []);
  assert.equal(sanitizeFooterLink(revokedRecord, 'fallback-0'), null);
  assert.deepEqual(sanitizeFooterSections(revokedArray, 3), [null, null, null]);
  assert.equal(sanitizeFooterSection(revokedRecord, 0), null);
  assert.equal(sanitizePopulatedCategorySlugs(revokedArray).size, 0);

  // Sparse arrays: holes are skipped without throwing or reading prototype.
  const sparseLinks: unknown[] = [];
  sparseLinks[2] = { id: -0, label: '  Smartphones  ', href: '/smartphones' };
  sparseLinks[5] = {
    id: '__proto__',
    label: 'GitHub',
    href: 'https://github.com/DOS/Rate',
    newTab: true,
  };
  const cleanSparseLinks = sanitizeFooterLinks(sparseLinks, 10, 'sp');
  assert.deepEqual(cleanSparseLinks, [
    { id: '0', label: 'Smartphones', href: '/smartphones', newTab: false },
    {
      id: 'sp-5',
      label: 'GitHub',
      href: 'https://github.com/DOS/Rate',
      newTab: true,
    },
  ]);

  // Throwing getters on array elements and object properties.
  const throwingLink = Object.defineProperties(
    {},
    {
      href: {
        enumerable: true,
        get() {
          throw new Error('boom-href');
        },
      },
      label: {
        enumerable: true,
        get() {
          throw new Error('boom-label');
        },
      },
    }
  );
  const throwingIdLink = Object.defineProperties(
    { label: 'Compare', href: '/compare', newTab: false },
    {
      id: {
        enumerable: true,
        get() {
          throw new Error('boom-id');
        },
      },
    }
  );
  const hostileArray: unknown[] = [
    revokedRecord,
    throwingLink,
    throwingIdLink,
    { label: 'Evil JS', href: 'javascript:alert(1)' },
    { label: 'Evil Data', href: 'data:text/html,hi' },
    { label: 'Cred URL', href: 'https://u:p@rate.vn' },
    // Prototype-inherited properties must not be accepted as own properties.
    Object.create({ label: 'Inherited', href: '/inherited' }),
  ];
  Object.defineProperty(hostileArray, 7, {
    enumerable: true,
    get() {
      throw new Error('boom-index');
    },
  });

  const guardedLinks = sanitizeFooterLinks(hostileArray, 16, 'safe');
  assert.deepEqual(guardedLinks, [
    { id: 'safe-2', label: 'Compare', href: '/compare', newTab: false },
  ]);

  // Lone-surrogate coalescing: \uD800\u0000\uDC00 must NOT coalesce into U+10000.
  const coalescingLink = sanitizeFooterLink(
    {
      id: 'c\uD800\u0000\uDC001',
      label: 'Rate\uD800\u0000\uDC00News',
      href: '/deals',
    },
    'fallback'
  );
  assert.ok(coalescingLink);
  assert.equal(coalescingLink.id, 'c1');
  assert.equal(coalescingLink.label, 'RateNews');
  assert.equal(coalescingLink.label.includes('\uD800\uDC00'), false);
  assertCleanText(coalescingLink.label, 'coalescingLink.label');

  // Pure \uD800\u0000\uDC00 label becomes empty and link is dropped.
  assert.equal(
    sanitizeFooterLink({ label: '\uD800\u0000\uDC00', href: '/deals' }, 'f'),
    null
  );

  // Sections: sparse positional slots, throwing getters, lone-surrogate coalescing.
  const sparseSections: unknown[] = [];
  sparseSections[1] = {
    id: 'constructor',
    title: 'Explore\uD800\u0000\uDC00Tools',
    links: [
      { label: 'Inspect', href: '/inspect' },
      { label: 'Bad', href: 'javascript:alert(1)' },
    ],
  };
  sparseSections[2] = revokedRecord;
  const cleanSections = sanitizeFooterSections(sparseSections, 3);
  assert.equal(cleanSections[0], null);
  assert.deepEqual(cleanSections[1], {
    id: 'section-1',
    title: 'ExploreTools',
    links: [
      { id: 'sec-1-0', label: 'Inspect', href: '/inspect', newTab: false },
    ],
  });
  assert.equal(cleanSections[2], null);

  // Populated category slugs: sparse array + throwing getter + prototype keys.
  const sparseSlugs: unknown[] = [];
  sparseSlugs[1] = 'tvs';
  sparseSlugs[3] = '__proto__';
  sparseSlugs[4] = 'constructor';
  sparseSlugs[5] = 'unknown-slug';
  sparseSlugs[6] = 'cafes\uD800\u0000\uDC00';
  Object.defineProperty(sparseSlugs, 7, {
    enumerable: true,
    get() {
      throw new Error('boom-slug');
    },
  });
  const slugSet = sanitizePopulatedCategorySlugs(sparseSlugs);
  assert.deepEqual([...slugSet].sort(), ['cafes', 'tvs']);

  // Copyright & locale & social icon resolution.
  assert.equal(
    sanitizeFooterCopyright(
      '© {YEAR} Rate\uD800\u0000\uDC00.vn',
      '© {YEAR} Fallback',
      '2026'
    ),
    '© 2026 Rate.vn'
  );
  assert.equal(
    sanitizeFooterCopyright('\uD800\u0000\uDC00', '© {YEAR} Fallback', '2026'),
    '© 2026 Fallback'
  );

  assert.equal(sanitizeFooterLocale('vi'), 'vi');
  assert.equal(sanitizeFooterLocale('en-US'), 'en-US');
  for (const badLocale of [
    '',
    '__proto__',
    'constructor',
    'prototype',
    'en\uD800',
    'en\0',
    '../../etc',
    null,
    123,
  ]) {
    assert.equal(sanitizeFooterLocale(badLocale), undefined);
  }

  assert.equal(resolveSocialIconKind('https://github.com/DOS/Rate'), 'github');
  assert.equal(resolveSocialIconKind('https://x.com/ratevn'), 'twitter');
  assert.equal(resolveSocialIconKind('https://fox.com/x.com'), null);
  assert.equal(resolveSocialIconKind('javascript:alert("x.com")'), null);
  assert.equal(resolveSocialIconKind('Facebook\uD800\u0000\uDC00'), 'facebook');
  assert.equal(resolveSocialIconKind(null), null);
}

function testPageShellGuards(): void {
  const { proxy: revokedArray, revoke: revokeArray } = Proxy.revocable(
    [] as unknown[],
    {}
  );
  revokeArray();

  // Locale guard
  assert.equal(sanitizePageShellLocale('vi'), 'vi');
  assert.equal(sanitizePageShellLocale('en'), 'en');
  assert.equal(sanitizePageShellLocale('cs'), 'cs');
  for (const badLocale of [
    '',
    '__proto__',
    'constructor',
    'prototype',
    'vi\r\n',
    'vi\uD800',
    'en\uD800\u0000\uDC00',
    null,
    undefined,
    {},
  ]) {
    assert.equal(sanitizePageShellLocale(badLocale), undefined);
  }

  // Skip-link labels: lone-surrogate coalescing & control chars
  assert.equal(
    sanitizeSkipLinkLabel('Skip\uD800\u0000\uDC00 to content', 'Fallback'),
    'Skip to content'
  );
  assert.equal(
    sanitizeSkipLinkLabel('\uD800\u0000\uDC00\r\n\t', 'Skip to main content'),
    'Skip to main content'
  );
  assert.equal(
    sanitizeSkipLinkLabel(null, 'Jump to compare tray'),
    'Jump to compare tray'
  );

  // mainClassName sanitization
  assert.equal(
    sanitizeMainClassName(
      'min-[576px]:block! bg-[var(--rate-bg)] px-[16px] rate-main'
    ),
    'min-[576px]:block! bg-[var(--rate-bg)] px-[16px] rate-main'
  );
  assert.equal(
    sanitizeMainClassName(
      'rate-main\uD800\u0000\uDC00 __proto__ constructor prototype "onclick=alert(1)" <script> foo;bar valid-cls'
    ),
    'rate-main valid-cls'
  );
  assert.equal(
    sanitizeMainClassName('__proto__ "bad" <tag> \uD800\u0000\uDC00'),
    undefined
  );
  assert.equal(sanitizeMainClassName(null), undefined);
  assert.equal(sanitizeMainClassName(123), undefined);

  // populatedCategorySlugs sanitization
  assert.deepEqual(sanitizePageShellCategorySlugs(revokedArray), []);
  const sparseSlugs: unknown[] = [];
  sparseSlugs[0] = 'smartphones';
  sparseSlugs[2] = 'laptops\uD800\u0000\uDC00';
  sparseSlugs[3] = 'smartphones'; // duplicate
  sparseSlugs[4] = '__proto__';
  sparseSlugs[5] = 'constructor';
  sparseSlugs[6] = 'prototype';
  sparseSlugs[7] = '../etc/passwd';
  sparseSlugs[8] = 'Bad_Slug!';
  Object.defineProperty(sparseSlugs, 9, {
    enumerable: true,
    get() {
      throw new Error('boom-shell-slug');
    },
  });
  assert.deepEqual(sanitizePageShellCategorySlugs(sparseSlugs), [
    'smartphones',
    'laptops',
  ]);
}

function main(): void {
  testServerComponentBoundary();
  testFooterHrefGuards();
  testFooterCollectionGuards();
  testPageShellGuards();
  console.warn('  ✅ footer & page-shell runtime guards suite passed');
}

main();
