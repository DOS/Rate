import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const webSrcRoot = join(here, '../..');

const SCANNED_DIRS = [
  join(webSrcRoot, 'app'),
  join(webSrcRoot, 'components'),
] as const;

const SOURCE_FILE_RE = /\.(?:[cm]?[jt]sx?|css|scss|mdx?)$/i;
const TEST_FILE_RE = /\.test\.[^/\\]+$/i;
const FORBIDDEN_CLASS = '[scrollbar-width:thin]';

const HIDDEN_SCROLLBAR_FILES = [
  'components/business/BusinessDirectorySsrFacade.tsx',
  'components/business/BusinessDirectoryView.tsx',
  'components/categories/CategoriesDirectoryClient.tsx',
  'components/categories/CategoriesDirectorySsrFacade.tsx',
  'components/developers/ApiPlaygroundClient.tsx',
  'components/inspect/DeepInspectSsrFacade.tsx',
  'components/inspect/DeepInspectWorkspace.tsx',
  'components/leaderboard/LeaderboardExplorer.tsx',
] as const;

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') continue;
      collectSourceFiles(fullPath, out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (TEST_FILE_RE.test(entry.name)) continue;
    if (!SOURCE_FILE_RE.test(entry.name)) continue;
    out.push(fullPath);
  }
  return out;
}

function findThinScrollbarOffenders(files: readonly string[]): string[] {
  const offenders: string[] = [];
  for (const file of files) {
    const content = readFileSync(file, 'utf8');
    if (content.includes(FORBIDDEN_CLASS)) {
      offenders.push(relative(webSrcRoot, file));
    }
  }
  return offenders;
}

describe('site-wide hidden horizontal scrollbar guard (#7207)', () => {
  it('leaves zero [scrollbar-width:thin] occurrences under apps/web/src/app and apps/web/src/components', () => {
    const files = SCANNED_DIRS.flatMap((dir) => collectSourceFiles(dir));
    assert.ok(
      files.length > 100,
      `Expected >100 source files under app/ and components/, found ${files.length}`
    );

    const offenders = findThinScrollbarOffenders(files);
    assert.deepEqual(
      offenders,
      [],
      `Expected zero ${FORBIDDEN_CLASS} occurrences across app/ and components/, found: ${offenders.join(', ')}`
    );
  });

  it('uses hidden scrollbar classes on the final 8 migrated components (#7207)', () => {
    for (const relPath of HIDDEN_SCROLLBAR_FILES) {
      const content = readFileSync(join(webSrcRoot, relPath), 'utf8');
      assert.equal(
        content.includes(FORBIDDEN_CLASS),
        false,
        `${relPath} must not contain ${FORBIDDEN_CLASS}`
      );
      assert.equal(
        content.includes('[scrollbar-width:none]'),
        true,
        `${relPath} must contain [scrollbar-width:none]`
      );
      assert.equal(
        content.includes('[&::-webkit-scrollbar]:hidden'),
        true,
        `${relPath} must contain [&::-webkit-scrollbar]:hidden`
      );
    }
  });
});
