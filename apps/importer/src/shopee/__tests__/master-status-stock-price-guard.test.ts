/**
 * DOS/Rate#3487 guard (JOY 2026-12-09, decision on DOS/Rate#3482): Rate is a review and directory
 * site, so stock, offer count and price never gate a master's publication.
 *
 *   1. Only a short allowlist of importer files may write `status: 'draft'` or `'archived'`.
 *      A new writer fails this test until its author reads the rule in AGENTS.md (0.9) and adds it
 *      here on purpose.
 *   2. No status write in the allowlisted files sits next to stock, availability, offer or price
 *      logic, so a published master or Item is never drafted or archived because it lost its
 *      listings, its stock or its price.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Importer files that write a draft or archived status, and why that is not a stock or price rule.
 * Paths are relative to `apps/importer/src`.
 */
const STATUS_WRITER_ALLOWLIST: Readonly<Record<string, string>> = {
  'shopee/jobs/backfill-specs.ts': 'inserts a missing seed master as a draft (never demotes one)',
  'shopee/jobs/audit-electronics-drafts.ts': 'read-only audit: builds a draft row to explain it',
  'shopee/jobs/rekey-previous-slugs.ts': 'archives the loser of a place or key merge (identity)',
  'shopee/jobs/set-master-status.ts': 'operator names each slug; no rule picks the masters',
  'shopee/jobs/split-listings.ts':
    '--create-targets inserts the missing target of an operator-named move as a draft (never demotes one)',
  'origin/attest-product-origins.ts':
    'updates product_attestations / revocation_outbox lifecycle status only (never writes master_products.status)',
};

/** A status write: an object literal or CLI value that sets a master or Item to draft/archived. */
const STATUS_WRITE_RE =
  /\bstatus\s*:\s*['"](?:draft|archived)['"]|\.update\(\s*\{[^}]*\bstatus\b|\bset\s+status\s*=\s*['"]?(?:draft|archived)\b/i;
/** Words that mean stock, offers or price. */
const STOCK_OR_PRICE_RE =
  /in_stock|out_of_stock|discontinued|\bavailability\b|price_current|\bstock\b|offer_count|priced_listing/i;
const WINDOW_LINES = 15;

function listSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '__tests__' || entry.name === 'dist') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listSourceFiles(full, out);
    else if (/\.(?:ts|tsx|mts|mjs)$/.test(entry.name) && !/\.test\.|\.d\.ts$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function statusWriteLines(source: string): number[] {
  const lines = source.split('\n');
  const hits: number[] = [];
  lines.forEach((line, i) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
    if (STATUS_WRITE_RE.test(line)) hits.push(i);
  });
  return hits;
}

test('only allowlisted importer files write a draft or archived status', () => {
  const offenders: string[] = [];
  for (const file of listSourceFiles(SRC_ROOT)) {
    const rel = path.relative(SRC_ROOT, file).split(path.sep).join('/');
    if (statusWriteLines(fs.readFileSync(file, 'utf8')).length === 0) continue;
    if (!(rel in STATUS_WRITER_ALLOWLIST)) offenders.push(rel);
  }
  assert.deepEqual(
    offenders,
    [],
    'a new importer file writes status draft/archived: stock, offers and price must never gate publication (AGENTS.md 0.9); add it to STATUS_WRITER_ALLOWLIST only if the write is not driven by them'
  );
});

test('every allowlisted file still exists and still writes a status (keep the list honest)', () => {
  for (const rel of Object.keys(STATUS_WRITER_ALLOWLIST)) {
    const full = path.join(SRC_ROOT, rel);
    assert.ok(fs.existsSync(full), `${rel} is allowlisted but missing`);
    const hits = statusWriteLines(fs.readFileSync(full, 'utf8'));
    assert.ok(
      hits.length > 0 || rel.endsWith('set-master-status.ts'),
      `${rel} no longer writes a status: drop it from the allowlist`
    );
  }
});

test('no draft or archived status write sits next to stock, availability, offer or price logic', () => {
  const offenders: string[] = [];
  for (const rel of Object.keys(STATUS_WRITER_ALLOWLIST)) {
    const lines = fs.readFileSync(path.join(SRC_ROOT, rel), 'utf8').split('\n');
    for (const hit of statusWriteLines(lines.join('\n'))) {
      const from = Math.max(0, hit - WINDOW_LINES);
      const to = Math.min(lines.length, hit + WINDOW_LINES + 1);
      lines.slice(from, to).forEach((line, offset) => {
        const trimmed = line.trim();
        if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
        if (STOCK_OR_PRICE_RE.test(line)) {
          offenders.push(`${rel}:${from + offset + 1}: ${trimmed.slice(0, 100)}`);
        }
      });
    }
  }
  assert.deepEqual(offenders, [], 'a status write is next to stock or price logic (AGENTS.md 0.9)');
});

test('set-master-status writes status through a variable, so the whole file stays free of stock and price logic', () => {
  const source = fs.readFileSync(path.join(SRC_ROOT, 'shopee/jobs/set-master-status.ts'), 'utf8');
  const offenders = source
    .split('\n')
    .map((line, i) => ({ line: line.trim(), n: i + 1 }))
    .filter(({ line }) => !/^(?:\/\/|\*|\/\*)/.test(line) && STOCK_OR_PRICE_RE.test(line));
  assert.deepEqual(offenders, []);
});

test('the guard itself flags a stock-driven demotion', () => {
  const bad = `if (listing.availability !== 'in_stock') {\n  await db.update({ status: 'draft' });\n}`;
  const hits = statusWriteLines(bad);
  assert.equal(hits.length, 1);
  assert.ok(
    bad
      .split('\n')
      .slice(0, 2)
      .some(line => STOCK_OR_PRICE_RE.test(line))
  );
  assert.equal(statusWriteLines(`// status: 'draft'\n * status: 'archived'`).length, 0);
  // A raw SQL demotion is a status write too.
  assert.equal(
    statusWriteLines(`UPDATE rate.master_products SET status = 'draft' WHERE id = $1`).length,
    1
  );
});
