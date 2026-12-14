import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcDir = join(here, '..', '..', '..');

const DISALLOWED_CLIENT_ICON_PACKS_RE =
  /\bfrom\s+['"]react-icons\/(?:fa6?|fi)['"]|\bimport\s*\(\s*['"]react-icons\/(?:fa6?|fi)['"]\s*\)/;
const BS_ICON_IMPORT_RE = /\bfrom\s+['"]react-icons\/bs['"]/;
const USE_CLIENT_DIRECTIVE_RE = /^(?:'use client'|"use client")\s*;?(?:\s|$)/;

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(fullPath));
    } else if (
      entry.isFile() &&
      (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))
    ) {
      results.push(fullPath);
    }
  }
  return results;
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
    'Testing client icon pack guard (DOS/Rate#3372: no react-icons/fa, fa6, fi in client modules)'
  );

  const sourceFiles = collectSourceFiles(webSrcDir);
  assert.ok(
    sourceFiles.length > 0,
    'Expected TypeScript source files under apps/web/src'
  );

  let clientModuleCount = 0;
  const violations: string[] = [];

  for (const filePath of sourceFiles) {
    const src = readFileSync(filePath, 'utf8');
    if (!isUseClientModule(src)) continue;
    clientModuleCount += 1;
    if (DISALLOWED_CLIENT_ICON_PACKS_RE.test(src)) {
      violations.push(relative(webSrcDir, filePath));
    }
  }

  assert.ok(
    clientModuleCount > 0,
    'Expected at least one use-client module under apps/web/src'
  );
  assert.deepEqual(
    violations,
    [],
    `Client modules must not import react-icons/fa, react-icons/fa6, or react-icons/fi: ${violations.join(', ')}`
  );

  const ANY_REACT_ICONS_RE =
    /\bfrom\s+['"]react-icons(?:\/[^'"]+)?['"]|\bimport\s*\(\s*['"]react-icons(?:\/[^'"]+)?['"]\s*\)/;
  const SPRITE_ICON_IMPORT_RE =
    /import\s+\{[^}]*\bSpriteIcon\b[^}]*\}\s+from\s+['"]@\/components\/elementary\/IconSprite['"]/;

  const spriteShellTargets = [
    'components/elementary/LocaleSwitcher.tsx',
    'app/[locale]/components/back-to-top.tsx',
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
      `${relPath} must not import any react-icons pack (DOS/Rate#3848)`
    );
  }

  const bsIconTargets = [
    'app/[locale]/components/catalog-sort-dropdown.tsx',
  ] as const;

  for (const relPath of bsIconTargets) {
    const src = readFileSync(join(webSrcDir, relPath), 'utf8');
    assert.ok(
      isUseClientModule(src),
      `${relPath} must remain a 'use client' module`
    );
    assert.match(
      src,
      BS_ICON_IMPORT_RE,
      `${relPath} must import its icon from react-icons/bs`
    );
    assert.doesNotMatch(
      src,
      DISALLOWED_CLIENT_ICON_PACKS_RE,
      `${relPath} must not import from react-icons/fa, react-icons/fa6, or react-icons/fi`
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
    `All client icon pack guard assertions passed (${clientModuleCount} client modules scanned)`
  );
}

main();
