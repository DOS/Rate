import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const testDir = dirname(fileURLToPath(import.meta.url));
const merchantsDir = join(testDir, '..');
const webSrcDir = join(merchantsDir, '..', '..');
const modalPath = join(merchantsDir, 'BaitPriceReportModal.tsx');

const SOURCE_FILE_RE = /\.(?:[cm]?[jt]sx?)$/;

function collectProductionSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__') continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectProductionSourceFiles(fullPath));
    } else if (entry.isFile() && SOURCE_FILE_RE.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

function main() {
  console.warn(
    'Running BaitPriceReportModal native dialog suite (DOS/Rate#3587)...'
  );

  const source = readFileSync(modalPath, 'utf8');

  // 1. Imports and uses shadcn/ui native <Dialog> primitives.
  assert.ok(
    source.includes("from '@/components/ui/dialog'"),
    'BaitPriceReportModal.tsx must import from @/components/ui/dialog'
  );
  for (const tag of [
    '<Dialog',
    '<DialogHeader',
    '<DialogTitle',
    '<DialogDescription',
    '<DialogFooter',
    '<DialogClose',
  ]) {
    assert.ok(
      source.includes(tag),
      `BaitPriceReportModal.tsx must render ${tag}`
    );
  }
  assert.match(
    source,
    /onOpenChange=\{\(nextOpen\)\s*=>\s*\{\s*if\s*\(!nextOpen\)\s*onClose\(\);\s*\}\}/,
    'BaitPriceReportModal.tsx must wire onOpenChange to call onClose() when closed'
  );
  assert.ok(
    source.includes('min-h-0 flex-1 overflow-y-auto'),
    'BaitPriceReportModal.tsx body container must include min-h-0 flex-1 overflow-y-auto so header/footer stay pinned on short viewports'
  );

  // 2. Preserves all existing data-testid hooks and trigger focus restoration.
  for (const testId of [
    'bait-report-modal',
    'bait-report-feedback',
    'bait-report-submit-btn',
    'merchant-report-bait-btn',
    'offer-report-bait-btn',
  ]) {
    assert.ok(
      source.includes(testId),
      `BaitPriceReportModal.tsx must preserve data-testid "${testId}"`
    );
  }
  assert.ok(
    source.includes('triggerButtonRef.current?.focus()'),
    'BaitPriceReportModal.tsx must preserve focus return to triggerButtonRef on close'
  );

  // 3. Zero legacy hand-rolled modal ARIA attributes or manual Escape keydown listeners.
  assert.doesNotMatch(
    source,
    /role="dialog"/,
    'BaitPriceReportModal.tsx must not use role="dialog"'
  );
  assert.doesNotMatch(
    source,
    /aria-modal="true"/,
    'BaitPriceReportModal.tsx must not use aria-modal="true"'
  );
  assert.doesNotMatch(
    source,
    /addEventListener\(\s*['"]keydown['"]/,
    'BaitPriceReportModal.tsx must not attach a manual keydown listener'
  );
  assert.doesNotMatch(
    source,
    /event\.key\s*===\s*['"]Escape['"]/,
    'BaitPriceReportModal.tsx must rely on native <dialog> Escape handling'
  );

  // 4. Zero em-dashes, en-dashes, or HTML dash entities in touched files.
  for (const filePath of [modalPath, fileURLToPath(import.meta.url)]) {
    const content = readFileSync(filePath, 'utf8');
    assert.equal(
      /[\u2013\u2014]|&[mn]dash;/i.test(content),
      false,
      `${filePath} must contain zero em-dashes, en-dashes, or HTML dash entities`
    );
  }

  // 5. Site-wide regression guard: zero role="dialog" or aria-modal="true" in apps/web/src (excluding __tests__).
  const prodFiles = collectProductionSourceFiles(webSrcDir);
  assert.ok(
    prodFiles.length > 0,
    'Site-wide regression guard must scan production source files'
  );
  const offenders: string[] = [];
  for (const filePath of prodFiles) {
    const content = readFileSync(filePath, 'utf8');
    if (/role="dialog"|aria-modal="true"/.test(content)) {
      offenders.push(relative(webSrcDir, filePath));
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `Production files in apps/web/src must not contain role="dialog" or aria-modal="true": ${offenders.join(', ')}`
  );

  console.warn('  ✅ BaitPriceReportModal native dialog suite passed');
}

main();
