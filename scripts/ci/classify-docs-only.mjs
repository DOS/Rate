#!/usr/bin/env node
// Fast-path docs-only classifier for .github/workflows/ci.yml (DOS/Rate#4179).
//
// Branch ruleset `dev-main-light` requires `Typecheck & Build Monorepo` and
// `E2E (Playwright)` on every PR into `dev` and `main`, so top-level workflow
// `paths-ignore` would leave docs-only PRs stuck waiting for status checks.
// Instead, `ci.yml` runs this classifier first:
//   - Only `pull_request` runs targeting `dev` can short-circuit (`push` to
//     `dev`/`main`, `dev -> main` promotions, and `workflow_dispatch` always
//     run the full monorepo build + Playwright E2E, keeping incident recovery
//     in `scripts/ops/incident-report.mjs` accurate).
//   - Fails closed (`docs_only=false`) on missing/invalid commit SHAs, multiple
//     merge bases, git errors, empty diffs, non-regular file modes (symlinks
//     `120000`, gitlinks/submodules `160000`, executables `100755`), `.sql`
//     proposals under `Docs/`, public web assets under `apps/*/public/**`, or
//     extension store docs packaged into the Chrome Web Store archive.
//   - Before approving `docs_only=true`, verifies the repository's lightweight
//     documentation invariants so a docs-only PR cannot break a full `push`
//     run after merging to `dev`.

import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SHA_RE = /^[0-9a-f]{40}$/i;
const RAW_DIFF_META_RE =
  /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]{7,64} [0-9a-f]{7,64} ([A-Z])$/i;
const ALLOWED_TREE_MODES = new Set(['000000', '100644']);
const ALLOWED_DIFF_STATUSES = new Set(['A', 'M', 'D']);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const DASH_OR_ENTITY_RE = /[\u2013\u2014]|&(?:m|n)dash;/i;
const PUBLIC_ASSET_DIR_RE = /^apps\/[^/]+\/public\//i;
const DOCS_ALLOWED_EXT_RE =
  /\.(?:md|html|css|svg|json|png|jpe?g|gif|webp|pdf|txt)$/i;
export const MAX_ROADMAP_BYTES = 60 * 1024;
export const MAX_ROADMAP_LINE_LENGTH = 2000;

/** Markdown files coupled to build artifacts or manifest tests. */
const NON_SKIPPABLE_DOCS = new Set([
  'apps/extension/CHROMEWEBSTORE.md',
  'apps/extension/RELEASE.md',
]);

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

/**
 * Returns true only when `rawPath` is a safe relative documentation path
 * (`Docs/**` excluding `.sql`, or `**\/*.md` excluding public web assets and
 * packaged extension docs).
 */
export function isDocsOnlyPath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) return false;
  if (CONTROL_CHAR_RE.test(rawPath)) return false;
  if (rawPath.includes('\\')) return false;
  if (rawPath.startsWith('/') || rawPath.endsWith('/')) return false;

  const segments = rawPath.split('/');
  if (segments.some((seg) => seg.length === 0 || seg === '.' || seg === '..')) {
    return false;
  }

  // SQL proposals under Docs/Proposals/*.sql are replayed against PostgreSQL 17
  // in CI and must never bypass full verification.
  if (/\.sql$/i.test(rawPath)) return false;
  // Static public assets served by Next.js (and audited by rendition tests) are
  // runtime deliverables, never pure documentation.
  if (PUBLIC_ASSET_DIR_RE.test(rawPath)) return false;
  if (NON_SKIPPABLE_DOCS.has(rawPath)) return false;

  if (rawPath.startsWith('Docs/')) {
    return DOCS_ALLOWED_EXT_RE.test(rawPath);
  }
  if (/\.md$/i.test(rawPath)) return true;

  return false;
}

/**
 * Parses `git diff --raw -z --no-renames` output, failing closed (`null`) if
 * any entry uses a non-regular file mode (symlink `120000`, submodule `160000`,
 * executable `100755`) or unexpected status.
 */
export function parseRawGitDiff(raw) {
  if (typeof raw !== 'string') return null;
  if (raw.length === 0) return [];
  if (!raw.endsWith('\0')) return null;

  const tokens = raw.slice(0, -1).split('\0');
  if (tokens.length % 2 !== 0) return null;

  const paths = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const meta = tokens[i];
    const filePath = tokens[i + 1];
    const match = RAW_DIFF_META_RE.exec(meta);
    if (!match || !filePath) return null;
    const [, oldMode, newMode, status] = match;
    if (
      !ALLOWED_TREE_MODES.has(oldMode) ||
      !ALLOWED_TREE_MODES.has(newMode) ||
      !ALLOWED_DIFF_STATUSES.has(status.toUpperCase())
    ) {
      return null;
    }
    paths.push(filePath);
  }
  return [...new Set(paths)];
}

/**
 * Pure classification over event metadata and changed file paths.
 */
export function classifyChangedPaths({ eventName, baseRef, changedFiles }) {
  if (eventName !== 'pull_request') {
    return {
      docsOnly: false,
      reason: `event is '${eventName || 'unknown'}' (only pull_request into dev uses docs fast-path)`,
    };
  }
  if (baseRef !== 'dev') {
    return {
      docsOnly: false,
      reason: `base branch is '${baseRef || 'unknown'}' (promotions and non-dev bases always run full CI)`,
    };
  }
  if (!Array.isArray(changedFiles) || changedFiles.length === 0) {
    return {
      docsOnly: false,
      reason:
        'changed file list is empty or unavailable (failing closed to full CI)',
    };
  }
  const nonDoc = changedFiles.find((file) => !isDocsOnlyPath(file));
  if (nonDoc !== undefined) {
    return {
      docsOnly: false,
      nonDocsSample: nonDoc,
      reason: `non-docs file changed: ${nonDoc}`,
    };
  }
  return {
    docsOnly: true,
    reason: `all ${changedFiles.length} changed file(s) match Docs/** (non-SQL) or **/*.md`,
  };
}

/**
 * Lists every file touched between the unique `--merge-base` of `baseSha` and
 * `headSha` (plus the merged PR tree `${mergeSha}^1..${mergeSha}` when
 * `mergeSha` is supplied), enforcing `100644`-only tree modes and
 * `--no-renames` so moving a code file into `Docs/` or adding symlinks/gitlinks
 * cannot masquerade as docs-only. Returns `null` on any error.
 */
export function readChangedFilesFromGit({
  cwd = REPO_ROOT,
  baseSha,
  headSha,
  mergeSha,
  execFileSyncFn = execFileSync,
} = {}) {
  if (
    typeof baseSha !== 'string' ||
    typeof headSha !== 'string' ||
    !SHA_RE.test(baseSha) ||
    !SHA_RE.test(headSha)
  ) {
    return null;
  }
  try {
    execFileSyncFn('git', ['cat-file', '-e', `${baseSha}^{commit}`], {
      cwd,
      stdio: 'ignore',
    });
    execFileSyncFn('git', ['cat-file', '-e', `${headSha}^{commit}`], {
      cwd,
      stdio: 'ignore',
    });
    const branchOut = execFileSyncFn(
      'git',
      [
        'diff',
        '--raw',
        '--full-index',
        '-z',
        '--no-renames',
        '--merge-base',
        baseSha,
        headSha,
      ],
      {
        cwd,
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      }
    );
    const branchPaths = parseRawGitDiff(branchOut);
    if (branchPaths === null) return null;

    if (mergeSha !== undefined && mergeSha !== '') {
      if (typeof mergeSha !== 'string' || !SHA_RE.test(mergeSha)) {
        return null;
      }
      const secondParent = execFileSyncFn(
        'git',
        ['rev-parse', '--verify', `${mergeSha}^2^{commit}`],
        { cwd, encoding: 'utf8' }
      ).trim();
      if (secondParent.toLowerCase() !== headSha.toLowerCase()) {
        return null;
      }
      execFileSyncFn('git', ['cat-file', '-e', `${mergeSha}^1^{commit}`], {
        cwd,
        stdio: 'ignore',
      });
      const mergeOut = execFileSyncFn(
        'git',
        [
          'diff',
          '--raw',
          '--full-index',
          '-z',
          '--no-renames',
          `${mergeSha}^1`,
          mergeSha,
        ],
        {
          cwd,
          encoding: 'utf8',
          maxBuffer: 16 * 1024 * 1024,
        }
      );
      const mergedPaths = parseRawGitDiff(mergeOut);
      if (mergedPaths === null) return null;
      return [...new Set([...branchPaths, ...mergedPaths])];
    }

    return branchPaths;
  } catch {
    return null;
  }
}

/**
 * Fast (<100ms, dependency-free) checks mirroring the doc assertions inside
 * `verify-full` so a docs-only PR never merges a broken invariant onto `dev`.
 */
export function verifyDocsInvariants(repoRoot = REPO_ROOT) {
  const claudeMdPath = path.join(repoRoot, 'CLAUDE.md');
  if (!existsSync(claudeMdPath)) {
    throw new Error('CLAUDE.md must exist and reference AGENTS.md');
  }
  const claudeMd = readFileSync(claudeMdPath, 'utf8');
  if (
    !claudeMd.includes('AGENTS.md') ||
    claudeMd.includes('PVTSSF_lADOA388Vc4Bm5MlzhlgSt8')
  ) {
    throw new Error(
      'CLAUDE.md must reference AGENTS.md without duplicating Project #9 field IDs'
    );
  }

  const designMdPath = path.join(repoRoot, 'DESIGN.md');
  if (!existsSync(designMdPath)) {
    throw new Error('DESIGN.md must exist at repository root');
  }
  const designMd = readFileSync(designMdPath, 'utf8');
  if (
    !designMd.includes('Rate.vn Design System') ||
    (!designMd.includes('10-Group Canonical Technical Specifications') &&
      !designMd.includes('10-Group Specification Matrix'))
  ) {
    throw new Error('DESIGN.md is missing required Design System headings');
  }

  const changelogPath = path.join(repoRoot, 'Docs/Resources/CHANGELOG.md');
  const roadmapPath = path.join(repoRoot, 'Docs/Resources/ROADMAP.md');
  if (!existsSync(changelogPath) || !existsSync(roadmapPath)) {
    throw new Error(
      'Docs/Resources/CHANGELOG.md and Docs/Resources/ROADMAP.md must exist'
    );
  }
  const roadmapMd = readFileSync(roadmapPath, 'utf8');
  if (!roadmapMd.includes('CHANGELOG.md')) {
    throw new Error('Docs/Resources/ROADMAP.md must link to CHANGELOG.md');
  }
  if (DASH_OR_ENTITY_RE.test(roadmapMd)) {
    throw new Error(
      'Docs/Resources/ROADMAP.md must contain zero em-dash or en-dash characters'
    );
  }
  const roadmapBytes = Buffer.byteLength(roadmapMd, 'utf8');
  if (roadmapBytes > MAX_ROADMAP_BYTES) {
    throw new Error(
      `Docs/Resources/ROADMAP.md must be at most ${MAX_ROADMAP_BYTES} bytes (got ${roadmapBytes})`
    );
  }
  const roadmapLines = roadmapMd.split('\n');
  for (let i = 0; i < roadmapLines.length; i++) {
    if (roadmapLines[i].length > MAX_ROADMAP_LINE_LENGTH) {
      throw new Error(
        `Docs/Resources/ROADMAP.md line ${i + 1} must be at most ${MAX_ROADMAP_LINE_LENGTH} characters (got ${roadmapLines[i].length})`
      );
    }
  }

  const waveA1ProposalPath = path.join(
    repoRoot,
    'Docs/Proposals/2026-12-16-dai-tu-ui-ux-rate-modern-web.html'
  );
  if (!existsSync(waveA1ProposalPath)) {
    throw new Error(
      'Docs/Proposals/2026-12-16-dai-tu-ui-ux-rate-modern-web.html must exist'
    );
  }
  const waveA1Html = readFileSync(waveA1ProposalPath, 'utf8');
  if (
    !/<meta\s+name=["']color-scheme["']\s+content=["']dark["']\s*\/?>/i.test(
      waveA1Html
    )
  ) {
    throw new Error(
      'Docs/Proposals/2026-12-16-dai-tu-ui-ux-rate-modern-web.html must declare dark color-scheme meta'
    );
  }
  if (/\/10\b/.test(waveA1Html) || DASH_OR_ENTITY_RE.test(waveA1Html)) {
    throw new Error(
      'Docs/Proposals/2026-12-16-dai-tu-ui-ux-rate-modern-web.html violates 5-star or no-dash rules'
    );
  }
}

function writeOutput(outputPath, docsOnly) {
  const line = `docs_only=${docsOnly ? 'true' : 'false'}\n`;
  if (outputPath) {
    appendFileSync(outputPath, line, 'utf8');
  }
}

function main() {
  const eventName = process.env.EVENT_NAME ?? '';
  const baseRef = process.env.BASE_REF ?? '';
  const baseSha = process.env.BASE_SHA ?? '';
  const headSha = process.env.HEAD_SHA ?? '';
  const mergeSha = process.env.MERGE_SHA ?? '';
  const githubOutput = process.env.GITHUB_OUTPUT ?? '';

  const changedFiles =
    eventName === 'pull_request' && baseRef === 'dev'
      ? readChangedFilesFromGit({ baseSha, headSha, mergeSha })
      : null;

  const decision = classifyChangedPaths({
    eventName,
    baseRef,
    changedFiles,
  });

  if (decision.docsOnly) {
    verifyDocsInvariants(REPO_ROOT);
    execFileSync(
      process.execPath,
      ['--test', 'scripts/benchmark/ai-shopping-accuracy/scorer.test.mjs'],
      { cwd: REPO_ROOT, stdio: 'inherit' }
    );
  }

  writeOutput(githubOutput, decision.docsOnly);
  console.log(
    `classify-docs-only: docs_only=${decision.docsOnly} (${decision.reason})`
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main();
}
