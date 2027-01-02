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

const HIDDEN_SCROLLBAR_CSS_MODULES = [
  'components/assistant/AssistantSidebar.module.css',
  'components/compare/CompareWorkspace.module.css',
  'components/leaderboard/CategoryPickerPopover.module.css',
  'components/reviewers/ReviewerProfile.module.css',
  'components/reviews/JReviewsSection.module.css',
] as const;

type CssBlock = {
  prelude: string;
  body: string;
  directDeclarations: string;
};

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function parseCssBlocks(css: string): CssBlock[] {
  const source = stripCssComments(css);
  const blocks: CssBlock[] = [];
  const stack: Array<{
    prelude: string;
    bodyStart: number;
    directDeclarations: string;
  }> = [];
  let cursor = 0;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') {
      const segment = source.slice(cursor, i);
      if (stack.length > 0) {
        const lastBoundary = Math.max(
          segment.lastIndexOf(';'),
          segment.lastIndexOf('}')
        );
        const parent = stack[stack.length - 1];
        if (parent) {
          parent.directDeclarations += segment.slice(0, lastBoundary + 1);
        }
        stack.push({
          prelude: segment.slice(lastBoundary + 1).trim(),
          bodyStart: i + 1,
          directDeclarations: '',
        });
      } else {
        stack.push({
          prelude: segment.trim(),
          bodyStart: i + 1,
          directDeclarations: '',
        });
      }
      cursor = i + 1;
    } else if (ch === '}') {
      const frame = stack.pop();
      if (frame) {
        frame.directDeclarations += source.slice(cursor, i);
        blocks.push({
          prelude: frame.prelude,
          body: source.slice(frame.bodyStart, i),
          directDeclarations: frame.directDeclarations,
        });
      }
      cursor = i + 1;
    }
  }

  return blocks;
}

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

describe('CSS module hidden horizontal scrollbar guard (#7215)', () => {
  it('leaves zero overflow-x: auto blocks with scrollbar-width: thin in the 5 migrated CSS modules', () => {
    for (const relPath of HIDDEN_SCROLLBAR_CSS_MODULES) {
      const content = readFileSync(join(webSrcRoot, relPath), 'utf8');
      const blocks = parseCssBlocks(content);
      const offenders = blocks
        .filter(
          (block) =>
            /(?:^|;)\s*overflow-x\s*:\s*auto\b/i.test(
              block.directDeclarations
            ) &&
            /(?:^|;)\s*scrollbar-width\s*:\s*thin\b/i.test(
              block.directDeclarations
            )
        )
        .map((block) => block.prelude);

      assert.deepEqual(
        offenders,
        [],
        `${relPath} must not combine overflow-x: auto with scrollbar-width: thin, found in: ${offenders.join(', ')}`
      );
    }
  });

  it('declares scrollbar-width: none and @supports not (scrollbar-width: none) WebKit fallback on all 5 CSS modules', () => {
    for (const relPath of HIDDEN_SCROLLBAR_CSS_MODULES) {
      const content = readFileSync(join(webSrcRoot, relPath), 'utf8');
      const blocks = parseCssBlocks(content);

      const hasHiddenHorizontalRule = blocks.some(
        (block) =>
          /(?:^|;)\s*overflow-x\s*:\s*auto\b/i.test(block.directDeclarations) &&
          /(?:^|;)\s*scrollbar-width\s*:\s*none\b/i.test(
            block.directDeclarations
          )
      );
      assert.equal(
        hasHiddenHorizontalRule,
        true,
        `${relPath} must declare scrollbar-width: none inside an overflow-x: auto rule`
      );

      const hasWebkitFallback = blocks.some(
        (block) =>
          /^@supports\s+not\s*\(\s*scrollbar-width\s*:\s*none\s*\)$/i.test(
            block.prelude
          ) &&
          /::-webkit-scrollbar\b/i.test(block.body) &&
          /(?:^|[;{])\s*display\s*:\s*none\b/i.test(block.body)
      );
      assert.equal(
        hasWebkitFallback,
        true,
        `${relPath} must wrap a ::-webkit-scrollbar { display: none; } fallback inside @supports not (scrollbar-width: none)`
      );
    }
  });
});
