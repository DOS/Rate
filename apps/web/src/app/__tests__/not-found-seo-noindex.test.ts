import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Metadata, Viewport } from 'next';
import enMessages from '../../../locales/en.json';
import viMessages from '../../../locales/vi.json';

const testDir = dirname(fileURLToPath(import.meta.url));
const appDir = join(testDir, '..');
const rootNotFoundPath = join(appDir, 'not-found.tsx');
const localeNotFoundPath = join(appDir, '[locale]', 'not-found.tsx');
const robotsPath = join(appDir, 'robots.ts');
const termsPagePath = join(appDir, '[locale]', 'terms', 'page.tsx');

type ModuleLoader = (
  request: string,
  parent: unknown,
  isMain: boolean
) => unknown;

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

async function importNotFoundModules(): Promise<{
  rootMod: {
    default: unknown;
    metadata?: Metadata;
    viewport?: Viewport;
  } & Record<string, unknown>;
  localeMod: { default: unknown; metadata?: Metadata } & Record<
    string,
    unknown
  >;
}> {
  const modWithLoader = Module as unknown as { _load: ModuleLoader };
  const origLoad = modWithLoader._load;

  modWithLoader._load = function patchedLoad(
    req: string,
    parent: unknown,
    isMain: boolean
  ) {
    if (req === '@/lib/fonts' || req === 'next/font/local') {
      return {
        fontFaces: [{ variable: '--font-inter' }],
      };
    }
    if (req === 'next-intl/server') {
      return {
        getTranslations: async () => (key: string) => key,
      };
    }
    if (
      req === './components/page-shell' ||
      req.endsWith('/components/page-shell')
    ) {
      return {
        __esModule: true,
        default: ({ children }: { children?: unknown }) => children ?? null,
      };
    }
    if (req === '@/components/elementary/IntentLink') {
      return {
        IntentLink: ({ children }: { children?: unknown }) => children ?? null,
      };
    }
    if (req === '@/components/ui/badge') {
      return {
        Badge: ({ children }: { children?: unknown }) => children ?? null,
      };
    }
    if (req === '@/components/ui/card') {
      return {
        Card: ({ children }: { children?: unknown }) => children ?? null,
        CardContent: ({ children }: { children?: unknown }) => children ?? null,
      };
    }
    return origLoad.call(this, req, parent, isMain);
  };

  try {
    const [rootMod, localeMod] = await Promise.all([
      import('../not-found'),
      import('../[locale]/not-found'),
    ]);
    return {
      rootMod: rootMod as {
        default: unknown;
        metadata?: Metadata;
        viewport?: Viewport;
      } & Record<string, unknown>,
      localeMod: localeMod as {
        default: unknown;
        metadata?: Metadata;
      } & Record<string, unknown>,
    };
  } finally {
    modWithLoader._load = origLoad;
  }
}

describe('404 not-found SEO noindex & /terms canonical /privacy-policy guards (DOS/Rate#4047)', () => {
  it('exports static robots: { index: false, follow: false } metadata from both root and locale not-found.tsx at runtime', async () => {
    const { rootMod, localeMod } = await importNotFoundModules();

    assert.deepEqual(
      Object.keys(rootMod).sort(),
      ['default', 'metadata', 'viewport'],
      'app/not-found.tsx must export only default, static metadata, and static viewport'
    );
    assert.deepEqual(
      rootMod.viewport,
      {
        themeColor: [
          { media: '(prefers-color-scheme: light)', color: '#f8fafc' },
          { media: '(prefers-color-scheme: dark)', color: '#0b0d11' },
        ],
      },
      'app/not-found.tsx must export static viewport.themeColor matching light/dark canvas tokens'
    );
    assert.ok(rootMod.metadata, 'app/not-found.tsx must export metadata');
    assert.deepEqual(
      rootMod.metadata.robots,
      { index: false, follow: false },
      'app/not-found.tsx must set robots: { index: false, follow: false }'
    );
    assert.equal(
      rootMod.metadata.title,
      `${viMessages.errors.notFound.title} | ${enMessages.errors.notFound.title} | Rate.vn`,
      'app/not-found.tsx must preserve bilingual 404 title'
    );
    assert.equal(
      rootMod.metadata.description,
      `${viMessages.errors.notFound.description} ${enMessages.errors.notFound.description}`,
      'app/not-found.tsx must preserve bilingual 404 description'
    );
    assert.equal(
      rootMod.metadata.alternates,
      undefined,
      'app/not-found.tsx must not emit alternates metadata'
    );
    assert.equal(
      rootMod.metadata.openGraph,
      undefined,
      'app/not-found.tsx must not emit openGraph metadata'
    );
    assert.equal(
      rootMod.metadata.twitter,
      undefined,
      'app/not-found.tsx must not emit twitter metadata'
    );

    assert.deepEqual(
      Object.keys(localeMod).sort(),
      ['default', 'metadata'],
      'app/[locale]/not-found.tsx must export only default and static metadata'
    );
    assert.ok(
      localeMod.metadata,
      'app/[locale]/not-found.tsx must export metadata'
    );
    assert.deepEqual(
      localeMod.metadata.robots,
      { index: false, follow: false },
      'app/[locale]/not-found.tsx must set robots: { index: false, follow: false }'
    );
    assert.equal(
      localeMod.metadata.title,
      undefined,
      'app/[locale]/not-found.tsx must leave title unset so route generateMetadata 404 titles are preserved'
    );
    assert.equal(
      localeMod.metadata.alternates,
      undefined,
      'app/[locale]/not-found.tsx must not emit alternates metadata'
    );
    assert.equal(
      localeMod.metadata.openGraph,
      undefined,
      'app/[locale]/not-found.tsx must not emit openGraph metadata'
    );
    assert.equal(
      localeMod.metadata.twitter,
      undefined,
      'app/[locale]/not-found.tsx must not emit twitter metadata'
    );
  });

  it('keeps both not-found.tsx boundaries static and lightweight with explicit noindex source declarations', () => {
    for (const [label, filePath] of [
      ['app/not-found.tsx', rootNotFoundPath],
      ['app/[locale]/not-found.tsx', localeNotFoundPath],
    ] as const) {
      const src = readFileSync(filePath, 'utf8');
      const codeOnly = stripComments(src);

      assert.match(
        codeOnly,
        /export const metadata:\s*Metadata\s*=/,
        `${label} must declare static export const metadata: Metadata`
      );
      assert.match(
        codeOnly,
        /robots:\s*\{\s*index:\s*false,\s*follow:\s*false,?\s*\}/,
        `${label} must explicitly declare robots: { index: false, follow: false }`
      );
      assert.doesNotMatch(
        codeOnly,
        /\b(?:generateMetadata|cookies\s*\(|headers\s*\(|searchParams|force-dynamic)\b/,
        `${label} must stay static without dynamic request APIs`
      );
    }
  });

  it('links /terms directly to canonical /privacy-policy without /privacy alias and keeps all touched files free of dashes and /10 ratings', () => {
    const termsSrc = readFileSync(termsPagePath, 'utf8');
    const termsCodeOnly = stripComments(termsSrc);

    assert.ok(
      termsCodeOnly.includes('<IntentLink href="/privacy-policy">'),
      'app/[locale]/terms/page.tsx must link directly to canonical /privacy-policy'
    );
    assert.doesNotMatch(
      termsCodeOnly,
      /href=["']\/privacy["']/,
      'app/[locale]/terms/page.tsx must not link to the /privacy alias'
    );

    const testSelfSrc = readFileSync(fileURLToPath(import.meta.url), 'utf8');
    for (const [label, content] of [
      ['app/not-found.tsx', readFileSync(rootNotFoundPath, 'utf8')],
      ['app/[locale]/not-found.tsx', readFileSync(localeNotFoundPath, 'utf8')],
      ['app/robots.ts', readFileSync(robotsPath, 'utf8')],
      ['app/[locale]/terms/page.tsx', termsSrc],
      ['not-found-seo-noindex.test.ts', testSelfSrc],
    ] as const) {
      assert.equal(
        /[\u2013\u2014]|&[mn]dash;/i.test(content),
        false,
        `${label} must contain zero em-dashes, en-dashes, or HTML dash entities`
      );
      assert.equal(
        /\d\s*\/\s*10\b/.test(content),
        false,
        `${label} must contain zero /10 ratings`
      );
    }
  });
});
