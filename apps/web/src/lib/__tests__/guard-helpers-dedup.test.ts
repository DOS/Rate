import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// DOS/Rate#4605: Guard ratchet preventing new local copies of the 7 shared
// defensive helper functions defined canonically in `src/lib/client-guards.ts`.
// Phase 1 consolidated `components/` and `proxy.ts` to 0.
// Phase 2 (`app/`, `server/`) and Phase 3 (`lib/`) will drive the remaining
// bucket caps down to 0.

const GUARD_HELPER_NAMES = [
  'isPlainRecord',
  'safeIsArray',
  'setOwnProperty',
  'normalizeZero',
  'sanitizeLoneSurrogates',
  'appendItem',
  'safeIsError',
] as const;

const BUCKET_CAPS: Readonly<Record<string, number>> = {
  components: 0,
  proxy: 0,
  app: 222,
  lib: 381,
  server: 84,
  other: 0,
};

const CANONICAL_GUARD_FILE = 'lib/client-guards.ts';
const SOURCE_FILE_RE = /\.(ts|tsx|js|mjs|cjs)$/;
const TEST_FILE_RE = /\.(test|spec)\./;

const FN_DEF_PATTERNS = GUARD_HELPER_NAMES.map((name) => ({
  name,
  re: new RegExp(
    `(?:^|\\n)[ \\t]*(?:export\\s+)?function\\s+${name}\\s*(?:<[^>]*>)?\\s*\\(`,
    'g'
  ),
}));

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') {
        continue;
      }
      walkSourceFiles(fullPath, out);
    } else if (
      SOURCE_FILE_RE.test(entry.name) &&
      !TEST_FILE_RE.test(entry.name)
    ) {
      out.push(fullPath);
    }
  }
  return out;
}

function classifyBucket(relPath: string): keyof typeof BUCKET_CAPS {
  if (relPath.startsWith('components/')) return 'components';
  if (relPath === 'proxy.ts') return 'proxy';
  if (relPath.startsWith('app/')) return 'app';
  if (relPath.startsWith('lib/')) return 'lib';
  if (relPath.startsWith('server/')) return 'server';
  return 'other';
}

test('no new local copies of shared guard helpers exist outside lib/client-guards.ts', () => {
  const srcRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const files = walkSourceFiles(srcRoot);

  const counts: Record<string, number> = {
    components: 0,
    proxy: 0,
    app: 0,
    lib: 0,
    server: 0,
    other: 0,
  };
  const zeroBucketViolations: string[] = [];

  for (const filePath of files) {
    const relPath = relative(srcRoot, filePath).replaceAll('\\', '/');
    if (relPath === CANONICAL_GUARD_FILE) continue;

    const source = readFileSync(filePath, 'utf8');
    const bucket = classifyBucket(relPath);

    for (const { name, re } of FN_DEF_PATTERNS) {
      re.lastIndex = 0;
      const matches = source.match(re);
      if (matches && matches.length > 0) {
        counts[bucket] = (counts[bucket] ?? 0) + matches.length;
        if (BUCKET_CAPS[bucket] === 0) {
          zeroBucketViolations.push(`${relPath}: ${name} (${matches.length}x)`);
        }
      }
    }
  }

  assert.deepEqual(
    zeroBucketViolations,
    [],
    `Found forbidden local guard helper definitions in consolidated directories:\n${zeroBucketViolations.join('\n')}`
  );

  for (const [bucket, cap] of Object.entries(BUCKET_CAPS)) {
    const actual = counts[bucket] ?? 0;
    assert.ok(
      actual <= cap,
      `Bucket "${bucket}" has ${actual} local guard helper definitions (cap: ${cap}). Import from '@/lib/client-guards' instead of duplicating.`
    );
  }
});
