import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');
const webRootDir = join(webSrcDir, '..');

const SOURCE_FILE_EXT_RE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const ANY_REACT_ICONS_RE =
  /\bfrom\s+['"]react-icons(?:\/[^'"]+)?['"]|\bimport\s+['"]react-icons(?:\/[^'"]+)?['"]|\b(?:import|require(?:\.resolve)?|import\.meta\.resolve)\s*\(\s*['"`]react-icons(?:\/[^'"`]+)?['"`]/;
const USE_CLIENT_DIRECTIVE_RE = /^(?:'use client'|"use client")\s*;?(?:\s|$)/;

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(fullPath));
    } else if (entry.isFile() && SOURCE_FILE_EXT_RE.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

function stripLeadingCommentsAndWhitespace(src: string): string {
  let text = src.startsWith('\uFEFF') ? src.slice(1) : src;
  let progressed = true;
  while (progressed) {
    progressed = false;
    const trimmed = text.trimStart();
    if (trimmed.length !== text.length) {
      text = trimmed;
      progressed = true;
    }
    if (text.startsWith('//')) {
      const newlineIdx = text.indexOf('\n');
      text = newlineIdx === -1 ? '' : text.slice(newlineIdx + 1);
      progressed = true;
    } else if (text.startsWith('/*')) {
      const endIdx = text.indexOf('*/', 2);
      text = endIdx === -1 ? '' : text.slice(endIdx + 2);
      progressed = true;
    }
  }
  return text;
}

function isUseClientModule(src: string): boolean {
  const leading = stripLeadingCommentsAndWhitespace(src);
  return USE_CLIENT_DIRECTIVE_RE.test(leading);
}

function main() {
  console.warn(
    'Testing zero-react-icons guard (DOS/Rate#3372, #3904: zero react-icons across apps/web/src and package.json)'
  );

  const sourceFiles = collectSourceFiles(webSrcDir);
  assert.ok(
    sourceFiles.length > 0,
    'Expected TypeScript source files under apps/web/src'
  );

  let clientModuleCount = 0;
  const reactIconsViolations: string[] = [];

  for (const filePath of sourceFiles) {
    const src = readFileSync(filePath, 'utf8');
    if (isUseClientModule(src)) {
      clientModuleCount += 1;
    }
    if (ANY_REACT_ICONS_RE.test(stripComments(src))) {
      reactIconsViolations.push(relative(webSrcDir, filePath));
    }
  }

  assert.ok(
    clientModuleCount > 0,
    'Expected at least one use-client module under apps/web/src'
  );
  assert.deepEqual(
    reactIconsViolations,
    [],
    `No non-test module under apps/web/src may import react-icons (DOS/Rate#3904): ${reactIconsViolations.join(', ')}`
  );

  const webPackageJson = JSON.parse(
    readFileSync(join(webRootDir, 'package.json'), 'utf8')
  ) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  };
  for (const field of [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
  ] as const) {
    assert.equal(
      webPackageJson[field]?.['react-icons'],
      undefined,
      `apps/web/package.json ${field} must not include react-icons (DOS/Rate#3904)`
    );
  }

  const homePageSrc = stripComments(
    readFileSync(join(webSrcDir, 'app/[locale]/page.tsx'), 'utf8')
  );
  assert.doesNotMatch(
    homePageSrc,
    ANY_REACT_ICONS_RE,
    'app/[locale]/page.tsx must not import react-icons (DOS/Rate#3904)'
  );
  assert.doesNotMatch(
    homePageSrc,
    /<Bs[A-Z]\w*/,
    'app/[locale]/page.tsx must not render react-icons/bs components (DOS/Rate#3904)'
  );
  const homeIconTags = homePageSrc.match(/<HomeIcon\b[^>]*>/g) ?? [];
  assert.ok(
    homeIconTags.some(
      (tag) =>
        /\bname="shieldCheck"/.test(tag) && /\btext-ink-success\b/.test(tag)
    ),
    'app/[locale]/page.tsx hero badge must render <HomeIcon name="shieldCheck" className="text-ink-success" /> (DOS/Rate#3904)'
  );
  assert.doesNotMatch(
    homePageSrc,
    /\bimport\s*\{[^}]*\bLink\b[^}]*\}\s*from\s+['"]@\/lib\/navigation['"]/,
    'app/[locale]/page.tsx must not import eager Link from @/lib/navigation (DOS/Rate#3904)'
  );
  assert.doesNotMatch(
    homePageSrc,
    /<Link\b/,
    'app/[locale]/page.tsx must use <IntentLink> instead of eager <Link> (DOS/Rate#3904)'
  );
  assert.match(
    homePageSrc,
    /\bimport\s*\{[^}]*\bIntentLink\b[^}]*\}\s*from\s+['"]@\/components\/elementary\/IntentLink['"]/,
    'app/[locale]/page.tsx must import IntentLink from @/components/elementary/IntentLink (DOS/Rate#3904)'
  );

  const SPRITE_ICON_IMPORT_RE =
    /import\s+\{[^}]*\bSpriteIcon\b[^}]*\}\s+from\s+['"]@\/components\/elementary\/IconSprite['"]/;

  const spriteShellTargets = [
    'components/elementary/LocaleSwitcher.tsx',
    'app/[locale]/components/back-to-top.tsx',
    'app/[locale]/components/catalog-sort-dropdown.tsx',
  ] as const;

  for (const relPath of spriteShellTargets) {
    const src = readFileSync(join(webSrcDir, relPath), 'utf8');
    assert.ok(
      isUseClientModule(src),
      `${relPath} must remain a 'use client' module`
    );
    assert.match(
      src,
      SPRITE_ICON_IMPORT_RE,
      `${relPath} must render icons via SpriteIcon from @/components/elementary/IconSprite`
    );
    assert.doesNotMatch(
      src,
      ANY_REACT_ICONS_RE,
      `${relPath} must not import any react-icons pack (DOS/Rate#3848, #3896)`
    );
  }

  const backToTopSrc = readFileSync(
    join(webSrcDir, 'app/[locale]/components/back-to-top.tsx'),
    'utf8'
  );
  assert.match(
    backToTopSrc,
    /try\s*\{[\s\S]*?window\.matchMedia[\s\S]*?\}\s*catch\b/,
    'back-to-top.tsx must wrap window.matchMedia in try/catch'
  );
  assert.match(
    backToTopSrc,
    /try\s*\{[\s\S]*?window\.scrollTo[\s\S]*?\}\s*catch\b/,
    'back-to-top.tsx must wrap window.scrollTo in try/catch'
  );

  console.warn(
    `All client icon pack guard assertions passed (${sourceFiles.length} source files, ${clientModuleCount} client modules scanned)`
  );
}

main();
