import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MAX_ROADMAP_BYTES,
  MAX_ROADMAP_LINE_LENGTH,
  classifyChangedPaths,
  isDocsOnlyPath,
  parseRawGitDiff,
  readChangedFilesFromGit,
  verifyDocsInvariants,
} from './classify-docs-only.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SELF_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(THIS_DIR, '../..');

function assertNoExpressionInRunBlocks(yamlText, label) {
  const lines = yamlText.split('\n');
  let inRunBlock = false;
  let runIndent = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const leadingSpaces = line.length - line.trimStart().length;
    const listRunMatch = /^-\s+run:/.exec(trimmed);
    const keyIndent = listRunMatch
      ? line.indexOf('run:', leadingSpaces)
      : leadingSpaces;

    if (inRunBlock && leadingSpaces <= runIndent) {
      inRunBlock = false;
    }
    if (/^(?:-\s+)?run:\s*(?:[|>][-+]?)?\s*$/.test(trimmed)) {
      inRunBlock = true;
      runIndent = keyIndent;
      continue;
    }
    if (/^(?:-\s+)?run:\s*\S/.test(trimmed)) {
      assert.equal(
        /\$\{\{/.test(trimmed),
        false,
        `${label}: expression interpolated directly in inline run: ${trimmed}`
      );
      inRunBlock = false;
      continue;
    }
    if (inRunBlock) {
      assert.equal(
        /\$\{\{/.test(line),
        false,
        `${label}: expression interpolated directly in run block: ${line}`
      );
    }
  }
}

function assertAllExternalUsesPinnedToSha(yamlText, label) {
  const usesLines = [...yamlText.matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)].map(
    (m) => m[1]
  );
  assert.ok(usesLines.length > 0, `${label}: expected at least one uses: line`);
  for (const ref of usesLines) {
    if (ref.startsWith('./')) continue;
    assert.match(
      ref,
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40}$/,
      `${label}: unpinned GitHub Action reference: ${ref}`
    );
  }
}

test('isDocsOnlyPath allows Docs/** (non-SQL) and **/*.md while blocking code, SQL proposals, public web assets, and packaged extension docs', () => {
  for (const allowed of [
    'Docs/Resources/ROADMAP.md',
    'Docs/Resources/CHANGELOG.md',
    'Docs/Proposals/2026-12-16-plan.html',
    'Docs/Platform/diagram.svg',
    'Docs/Reports/audit.json',
    'README.md',
    'AGENTS.md',
    'CLAUDE.md',
    'DESIGN.md',
    'docs/product-owner-config.md',
    'packages/shared-data/README.md',
    'apps/web/README.md',
    '.github/CONTRIBUTING.md',
  ]) {
    assert.equal(isDocsOnlyPath(allowed), true, `expected allowed: ${allowed}`);
  }

  for (const blocked of [
    '',
    '/Docs/Resources/ROADMAP.md',
    'Docs/Resources/',
    'Docs/../package.json',
    'Docs/./ROADMAP.md',
    'Docs\\Resources\\ROADMAP.md',
    'Docs/Resources/ROADMAP.md\u0000.ts',
    'Docs/Proposals/2026-10-31-dos-me-criteria-ratings.sql',
    'Docs/Proposals/2026-12-16-MIGRATION.SQL',
    'Docs/Proposals/helper.mjs',
    'Docs/Proposals/script.py',
    'Docs/Proposals/deploy.sh',
    'Docs/Proposals/workflow.yml',
    'Docs/Proposals/extensionless-binary',
    'apps/web/public/img/devices/CREDITS.md',
    'apps/web/public/img/devices/sized/README.md',
    'apps/extension/CHROMEWEBSTORE.md',
    'apps/extension/RELEASE.md',
    '.github/workflows/ci.yml',
    '.github/workflows/codeql.yml',
    '.github/codeql/codeql-config.yml',
    'apps/web/src/app/page.tsx',
    'packages/shared-data/src/index.ts',
    'scripts/ci/classify-docs-only.mjs',
    'supabase/migrations/20261216_init.sql',
    'package.json',
    'pnpm-lock.yaml',
  ]) {
    assert.equal(
      isDocsOnlyPath(blocked),
      false,
      `expected blocked: ${blocked}`
    );
  }
});

test('parseRawGitDiff accepts regular 100644 files and fails closed on symlinks, submodules, executables, and malformed records', () => {
  const zero = '0'.repeat(40);
  const sha = 'a'.repeat(40);
  assert.deepEqual(parseRawGitDiff(''), []);
  assert.deepEqual(
    parseRawGitDiff(
      `:000000 100644 ${zero} ${sha} A\0Docs/new.md\0:100644 100644 ${sha} ${sha} M\0README.md\0`
    ),
    ['Docs/new.md', 'README.md']
  );

  // Symlink (120000), gitlink/submodule (160000), executable (100755), typechange (T), missing trailing NUL.
  for (const bad of [
    `:000000 120000 ${zero} ${sha} A\0Docs/link.md\0`,
    `:000000 160000 ${zero} ${sha} A\0Docs/sub\0`,
    `:000000 100755 ${zero} ${sha} A\0Docs/exec.md\0`,
    `:100755 000000 ${sha} ${zero} D\0Docs/exec.md\0`,
    `:100644 120000 ${sha} ${sha} T\0Docs/typechange.md\0`,
    `:000000 100644 ${zero} ${sha} A\0Docs/no-trailing-nul`,
  ]) {
    assert.equal(parseRawGitDiff(bad), null);
  }
});

test('classifyChangedPaths restricts docs fast-path strictly to non-empty pull_request diffs into dev', () => {
  assert.equal(
    classifyChangedPaths({
      eventName: 'pull_request',
      baseRef: 'dev',
      changedFiles: ['Docs/Resources/ROADMAP.md', 'README.md'],
    }).docsOnly,
    true
  );

  // Promotions into main must always run full verification.
  assert.equal(
    classifyChangedPaths({
      eventName: 'pull_request',
      baseRef: 'main',
      changedFiles: ['Docs/Resources/ROADMAP.md'],
    }).docsOnly,
    false
  );

  // Branch pushes and workflow_dispatch must always run full verification.
  for (const eventName of ['push', 'workflow_dispatch', '']) {
    assert.equal(
      classifyChangedPaths({
        eventName,
        baseRef: 'dev',
        changedFiles: ['Docs/Resources/ROADMAP.md'],
      }).docsOnly,
      false
    );
  }

  // Empty or null changed file list fails closed.
  assert.equal(
    classifyChangedPaths({
      eventName: 'pull_request',
      baseRef: 'dev',
      changedFiles: [],
    }).docsOnly,
    false
  );
  assert.equal(
    classifyChangedPaths({
      eventName: 'pull_request',
      baseRef: 'dev',
      changedFiles: null,
    }).docsOnly,
    false
  );

  // Mixed docs + SQL or code runs full CI.
  assert.equal(
    classifyChangedPaths({
      eventName: 'pull_request',
      baseRef: 'dev',
      changedFiles: [
        'Docs/Resources/ROADMAP.md',
        'Docs/Proposals/2026-12-16-test.sql',
      ],
    }).docsOnly,
    false
  );
  assert.equal(
    classifyChangedPaths({
      eventName: 'pull_request',
      baseRef: 'dev',
      changedFiles: ['README.md', 'apps/web/src/index.ts'],
    }).docsOnly,
    false
  );
});

test('readChangedFilesFromGit blocks renames, symlinks, executables, submodules, and base-rename merge collisions while working under sparse-checkout', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rate-docs-gate-'));
  try {
    const git = (...args) =>
      execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();

    git('init', '-b', 'dev');
    git('config', 'user.email', 'ci@rate.vn');
    git('config', 'user.name', 'Rate CI');

    mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    mkdirSync(path.join(dir, 'apps/web'), { recursive: true });
    mkdirSync(path.join(dir, 'Docs/Proposals'), { recursive: true });
    writeFileSync(path.join(dir, 'scripts/guard.mjs'), 'export const x = 1;\n');
    writeFileSync(path.join(dir, 'apps/web/app.ts'), 'export const y = 2;\n');
    writeFileSync(path.join(dir, 'Docs/note.md'), 'line 1\nline 2\n');
    writeFileSync(path.join(dir, 'README.md'), '# Rate\n');
    git('add', '.');
    git('commit', '-m', 'chore: base');
    const baseSha = git('rev-parse', 'HEAD');

    // Branch 1: pure docs change including non-ASCII filename + simulated PR merge commit.
    git('checkout', '-b', 'docs/only', baseSha);
    writeFileSync(
      path.join(dir, 'Docs/Proposals/2026-12-16-báo-cáo.html'),
      '<!doctype html>\n'
    );
    writeFileSync(path.join(dir, 'README.md'), '# Rate Platform\n');
    git('add', '.');
    git('commit', '-m', 'docs: update');
    const docsSha = git('rev-parse', 'HEAD');

    git('checkout', '-b', 'pr/docs-merge', baseSha);
    git('merge', '--no-ff', '-m', 'Merge docs/only into dev', docsSha);
    const docsMergeSha = git('rev-parse', 'HEAD');

    const docsDiff = readChangedFilesFromGit({
      cwd: dir,
      baseSha,
      headSha: docsSha,
      mergeSha: docsMergeSha,
    });
    assert.deepEqual(
      [...docsDiff].sort(),
      ['Docs/Proposals/2026-12-16-báo-cáo.html', 'README.md']
    );
    assert.equal(
      classifyChangedPaths({
        eventName: 'pull_request',
        baseRef: 'dev',
        changedFiles: docsDiff,
      }).docsOnly,
      true
    );

    // Mismatched mergeSha^2 fails closed.
    assert.equal(
      readChangedFilesFromGit({
        cwd: dir,
        baseSha,
        headSha: baseSha,
        mergeSha: docsMergeSha,
      }),
      null
    );

    // Branch 2: rename a code file into Docs/ (`git mv scripts/guard.mjs Docs/guard.md`).
    git('checkout', '-b', 'trick/rename', baseSha);
    mkdirSync(path.join(dir, 'Docs'), { recursive: true });
    git('mv', 'scripts/guard.mjs', 'Docs/guard.md');
    git('commit', '-m', 'refactor: rename code into Docs');
    const renameSha = git('rev-parse', 'HEAD');

    const renameDiff = readChangedFilesFromGit({
      cwd: dir,
      baseSha,
      headSha: renameSha,
    });
    assert.ok(renameDiff.includes('scripts/guard.mjs'));
    assert.equal(
      classifyChangedPaths({
        eventName: 'pull_request',
        baseRef: 'dev',
        changedFiles: renameDiff,
      }).docsOnly,
      false
    );

    // Branch 3: symlink under Docs/ (`120000`) fails closed to null.
    git('checkout', '-b', 'trick/symlink', baseSha);
    symlinkSync('../README.md', path.join(dir, 'Docs/link.md'));
    git('add', 'Docs/link.md');
    git('commit', '-m', 'docs: add symlink');
    const symlinkSha = git('rev-parse', 'HEAD');
    assert.equal(
      readChangedFilesFromGit({ cwd: dir, baseSha, headSha: symlinkSha }),
      null
    );

    // Branch 4: executable file under Docs/ (`100755`) fails closed to null.
    git('checkout', '-b', 'trick/exec', baseSha);
    const execDoc = path.join(dir, 'Docs/script.md');
    writeFileSync(execDoc, '#!/bin/sh\necho hi\n');
    chmodSync(execDoc, 0o755);
    git('add', 'Docs/script.md');
    git('commit', '-m', 'docs: add executable');
    const execSha = git('rev-parse', 'HEAD');
    assert.equal(
      readChangedFilesFromGit({ cwd: dir, baseSha, headSha: execSha }),
      null
    );

    // Branch 5: raw gitlink/submodule under Docs/ (`160000`) fails closed to null.
    git('checkout', '-b', 'trick/gitlink', baseSha);
    git(
      'update-index',
      '--add',
      '--cacheinfo',
      `160000,${baseSha},Docs/submodule.md`
    );
    git('commit', '-m', 'docs: add gitlink');
    const gitlinkSha = git('rev-parse', 'HEAD');
    assert.equal(
      readChangedFilesFromGit({ cwd: dir, baseSha, headSha: gitlinkSha }),
      null
    );

    // Branch 6: dev renames Docs/note.md -> scripts/note.mjs after baseSha while PR edits Docs/note.md;
    // merged PR tree (`mergeSha^1..mergeSha`) surfaces `scripts/note.mjs`.
    git('checkout', '-b', 'pr/edit-old-doc', baseSha);
    writeFileSync(path.join(dir, 'Docs/note.md'), 'line 1\nline 2 edited\n');
    git('add', 'Docs/note.md');
    git('commit', '-m', 'docs: edit note');
    const prOldDocSha = git('rev-parse', 'HEAD');

    git('checkout', 'dev');
    git('mv', 'Docs/note.md', 'scripts/note.mjs');
    git('commit', '-m', 'refactor: move note into scripts');
    git('merge', '--no-ff', '-m', 'Merge PR into moved dev', prOldDocSha);
    const movedMergeSha = git('rev-parse', 'HEAD');

    const movedMergedDiff = readChangedFilesFromGit({
      cwd: dir,
      baseSha,
      headSha: prOldDocSha,
      mergeSha: movedMergeSha,
    });
    assert.ok(movedMergedDiff.includes('scripts/note.mjs'));
    assert.equal(
      classifyChangedPaths({
        eventName: 'pull_request',
        baseRef: 'dev',
        changedFiles: movedMergedDiff,
      }).docsOnly,
      false
    );

    // Branch 7: code change outside anchored sparse-checkout is still detected cleanly.
    git('checkout', '-b', 'feat/outside-sparse', baseSha);
    writeFileSync(path.join(dir, 'apps/web/app.ts'), 'export const y = 3;\n');
    git('add', '.');
    git('commit', '-m', 'feat: web update');
    const codeSha = git('rev-parse', 'HEAD');

    git('sparse-checkout', 'init', '--no-cone');
    git('sparse-checkout', 'set', '/README.md');
    const sparseDiff = readChangedFilesFromGit({
      cwd: dir,
      baseSha,
      headSha: codeSha,
    });
    assert.deepEqual(sparseDiff, ['apps/web/app.ts']);

    // Invalid or nonexistent SHAs fail closed to null.
    assert.equal(
      readChangedFilesFromGit({
        cwd: dir,
        baseSha: 'not-a-sha',
        headSha: docsSha,
      }),
      null
    );
    assert.equal(
      readChangedFilesFromGit({
        cwd: dir,
        baseSha: '0'.repeat(40),
        headSha: docsSha,
      }),
      null
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyDocsInvariants passes on repository root and catches broken CLAUDE.md or deduplication invariants', () => {
  assert.doesNotThrow(() => verifyDocsInvariants(REPO_ROOT));

  const badRoot = mkdtempSync(path.join(os.tmpdir(), 'rate-bad-docs-'));
  try {
    writeFileSync(path.join(badRoot, 'CLAUDE.md'), 'missing reference\n');
    assert.throws(() => verifyDocsInvariants(badRoot), /AGENTS\.md/);

    writeFileSync(
      path.join(badRoot, 'CLAUDE.md'),
      'See AGENTS.md and PVTSSF_lADOA388Vc4Bm5MlzhlgSt8\n'
    );
    assert.throws(() => verifyDocsInvariants(badRoot), /Project #9/);

    // Prepare minimal valid CLAUDE.md, DESIGN.md, and CHANGELOG.md to test ROADMAP size/line caps.
    writeFileSync(path.join(badRoot, 'CLAUDE.md'), 'See AGENTS.md\n');
    writeFileSync(
      path.join(badRoot, 'DESIGN.md'),
      '# Rate.vn Design System\n## 10-Group Specification Matrix\n'
    );
    mkdirSync(path.join(badRoot, 'Docs/Resources'), { recursive: true });
    writeFileSync(
      path.join(badRoot, 'Docs/Resources/CHANGELOG.md'),
      '# Changelog\n'
    );

    const oversizedLine = `See CHANGELOG.md ${'a'.repeat(MAX_ROADMAP_LINE_LENGTH)}`;
    writeFileSync(
      path.join(badRoot, 'Docs/Resources/ROADMAP.md'),
      `${oversizedLine}\n`
    );
    assert.throws(
      () => verifyDocsInvariants(badRoot),
      /at most 2000 characters/
    );

    const lineBody = 'a'.repeat(100);
    const lineCount = Math.ceil((MAX_ROADMAP_BYTES + 100) / (lineBody.length + 1));
    const oversizedDoc = [
      'See CHANGELOG.md',
      ...Array.from({ length: lineCount }, () => lineBody),
    ].join('\n');
    writeFileSync(
      path.join(badRoot, 'Docs/Resources/ROADMAP.md'),
      oversizedDoc
    );
    assert.throws(() => verifyDocsInvariants(badRoot), /at most 61440 bytes/);
  } finally {
    rmSync(badRoot, { recursive: true, force: true });
  }
});

test('CodeQL workflow, CodeQL config, CI docs gate, and ROADMAP satisfy security and ruleset contracts', () => {
  const codeqlWorkflow = readFileSync(
    path.join(REPO_ROOT, '.github/workflows/codeql.yml'),
    'utf8'
  );
  const codeqlConfig = readFileSync(
    path.join(REPO_ROOT, '.github/codeql/codeql-config.yml'),
    'utf8'
  );
  const ciWorkflow = readFileSync(
    path.join(REPO_ROOT, '.github/workflows/ci.yml'),
    'utf8'
  );
  const roadmap = readFileSync(
    path.join(REPO_ROOT, 'Docs/Resources/ROADMAP.md'),
    'utf8'
  );
  const classifierSrc = readFileSync(
    path.join(REPO_ROOT, 'scripts/ci/classify-docs-only.mjs'),
    'utf8'
  );
  const selfSrc = readFileSync(SELF_PATH, 'utf8');

  // Zero em-dashes, en-dashes, or HTML dash entities across all 6 touched files.
  for (const [label, content] of [
    ['codeql.yml', codeqlWorkflow],
    ['codeql-config.yml', codeqlConfig],
    ['ci.yml', ciWorkflow],
    ['ROADMAP.md', roadmap],
    ['classify-docs-only.mjs', classifierSrc],
    ['codeql-and-docs-gate.test.mjs', selfSrc],
  ]) {
    assert.equal(
      /[\u2013\u2014]|&(?:m|n)dash;/i.test(content),
      false,
      `${label} must not contain em-dashes or en-dashes`
    );
  }

  // CodeQL workflow triggers on push (main, dev), schedule, workflow_dispatch; NEVER pull_request.
  const codeqlClean = codeqlWorkflow.replace(/^\s*#.*$/gm, '');
  const codeqlOnBlock = codeqlClean.split('\npermissions:')[0];
  assert.ok(codeqlOnBlock.includes('push:'));
  assert.ok(codeqlOnBlock.includes('- main'));
  assert.ok(codeqlOnBlock.includes('- dev'));
  assert.ok(codeqlOnBlock.includes('schedule:'));
  assert.ok(codeqlOnBlock.includes('cron:'));
  assert.ok(codeqlOnBlock.includes('workflow_dispatch:'));
  assert.equal(
    /\bpull_request(?:_target)?\s*:/.test(codeqlOnBlock),
    false,
    'codeql.yml must not run on pull_request or pull_request_target'
  );

  // CodeQL covers all 3 Default Setup language families and uses codeql-config.yml.
  for (const lang of ['actions', 'javascript-typescript', 'python']) {
    assert.ok(
      codeqlClean.includes(`- ${lang}`),
      `codeql.yml must scan language: ${lang}`
    );
  }
  assert.ok(
    codeqlClean.includes('config-file: ./.github/codeql/codeql-config.yml')
  );
  assert.ok(codeqlClean.includes('permissions: {}'));
  assert.ok(codeqlClean.includes('security-events: write'));
  assert.ok(codeqlClean.includes('contents: read'));
  assert.ok(codeqlClean.includes('actions: read'));
  assert.ok(codeqlClean.includes('persist-credentials: false'));

  // CodeQL config excludes E2E, unit tests, and ops scripts.
  for (const excluded of [
    'apps/**/e2e/**',
    '**/__tests__/**',
    '**/*.test.*',
    'scripts/ops/**',
  ]) {
    assert.ok(
      codeqlConfig.includes(excluded),
      `codeql-config.yml must exclude ${excluded}`
    );
  }

  // CI workflow preserves exact required ruleset job names once each (no duplicate names that break incident-report.mjs)
  // and never uses top-level paths-ignore.
  const ciClean = ciWorkflow.replace(/^\s*#.*$/gm, '');
  const ciOnBlock = ciClean.split('\nconcurrency:')[0];
  assert.equal(
    /\bpaths-ignore\s*:/.test(ciOnBlock),
    false,
    'ci.yml must not use top-level paths-ignore (would leave required status checks pending)'
  );
  assert.equal(
    [...ciClean.matchAll(/^\s*name:\s*Typecheck & Build Monorepo\s*$/gm)]
      .length,
    1,
    'ci.yml must define exactly one job named "Typecheck & Build Monorepo"'
  );
  assert.equal(
    [...ciClean.matchAll(/^\s*name:\s*E2E \(Playwright\)\s*$/gm)].length,
    1,
    'ci.yml must define exactly one job named "E2E (Playwright)"'
  );

  // Every checkout step in ci.yml sets persist-credentials: false.
  const ciCheckoutCount = [
    ...ciClean.matchAll(/uses:\s*actions\/checkout@/g),
  ].length;
  const ciPersistFalseCount = [
    ...ciClean.matchAll(/persist-credentials:\s*false/g),
  ].length;
  assert.equal(
    ciPersistFalseCount,
    ciCheckoutCount,
    'every actions/checkout step in ci.yml must set persist-credentials: false'
  );

  assertAllExternalUsesPinnedToSha(codeqlClean, 'codeql.yml');
  assertAllExternalUsesPinnedToSha(ciClean, 'ci.yml');
  assertNoExpressionInRunBlocks(codeqlClean, 'codeql.yml');
  assertNoExpressionInRunBlocks(ciClean, 'ci.yml');

  // Regression tests for assertNoExpressionInRunBlocks parser edge cases:
  // consecutive run blocks at equal/lower indentation and `- run:` list items.
  assert.throws(
    () =>
      assertNoExpressionInRunBlocks(
        [
          '      - name: First',
          '        run: |',
          '          echo safe',
          '      - run: echo ${{ github.event.pull_request.title }}',
        ].join('\n'),
        'fixture-inline-after-multiline'
      ),
    /expression interpolated directly in inline run/
  );
  assert.throws(
    () =>
      assertNoExpressionInRunBlocks(
        [
          '        run: |',
          '          echo safe',
          '        run: |',
          '          echo ${{ github.head_ref }}',
        ].join('\n'),
        'fixture-consecutive-multiline'
      ),
    /expression interpolated directly in run block/
  );
});
