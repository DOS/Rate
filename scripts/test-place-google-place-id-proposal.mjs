#!/usr/bin/env node
// Replays the DOS-Me place google_place_id PROPOSAL (DOS/Rate#3575) on the migration replay stack
// (every file in supabase/migrations): the column is absent first, the proposal twice (idempotent),
// every verification query, the format check, the grants the readers and the importer role need, the
// rollback twice and the proposal again. Nothing touches a real database.
//
// Usage: node scripts/test-place-google-place-id-proposal.mjs   (needs Docker)

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { repoRoot, startRateDb } from './lib/rate-db.mjs';

const read = (name) =>
  readFileSync(path.join(repoRoot, 'Docs', 'Proposals', name), 'utf8');
const base = '2026-12-11-dos-me-place-google-place-id';
const proposal = read(`${base}.sql`);
const rollback = read(`${base}-rollback.sql`);
const verify = read(`${base}-verify.sql`);

const container = `rate-place-google-id-${process.pid}`;
const removeContainer = () =>
  spawnSync('docker', ['rm', '--force', container], { timeout: 30_000 });
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    removeContainer();
    process.exit(130);
  });
}

const checks = [
  ...verify.matchAll(
    /^-- (V\d+) [^\n]*expect 0\n(?:--[^\n]*\n)*((?:SELECT|WITH)[\s\S]*?;)/gm
  ),
].map(([, id, query]) => ({ id, query }));
assert.deepEqual(
  checks.map((c) => c.id),
  ['V1', 'V2', 'V3', 'V4', 'V5'],
  'the verification lists its expect-0 queries'
);

const PLACE = 'a0000000-0000-4000-8000-0000000000a1';

try {
  const { sql } = startRateDb({ name: container });
  const results = () =>
    Object.fromEntries(checks.map(({ id, query }) => [id, sql(query)]));
  const columnCount = () =>
    sql(`SELECT count(*) FROM information_schema.columns
         WHERE table_schema = 'rate' AND table_name = 'place_details'
           AND column_name = 'google_place_id'`);

  assert.equal(columnCount(), '0', 'the column is not there before the proposal');
  assert.notEqual(sql(checks[0].query), '0', 'V1 catches the missing column');

  sql(proposal);
  sql(proposal); // idempotent
  assert.equal(columnCount(), '1');
  for (const [v, result] of Object.entries(results()))
    assert.equal(result, '0', `${v} after the proposal`);

  // A place to write on: the replay stack seeds no place.
  sql(`
    INSERT INTO rate.master_products (id, brand, model, model_key, name, slug, category_id, status, entity_type)
    VALUES ('${PLACE}', 'Acme', 'Cafe', 'acme:cafe:unknown', 'Acme Cafe', 'acme-cafe', (SELECT id FROM rate.categories WHERE slug = 'cafes'), 'published', 'place');
    INSERT INTO rate.place_details (master_id, place_key, branch_group_key, province_code)
    VALUES ('${PLACE}', 'acme:cafe:1', 'acme', 'ho-chi-minh');
  `);
  sql(
    `UPDATE rate.place_details SET google_place_id = 'ChIJN1t_tDeuEmsRUsoyG83frY4' WHERE master_id = '${PLACE}'`
  );
  assert.equal(
    sql(`SELECT google_place_id FROM rate.place_details WHERE master_id = '${PLACE}'`),
    'ChIJN1t_tDeuEmsRUsoyG83frY4'
  );
  sql(`UPDATE rate.place_details SET google_place_id = NULL WHERE master_id = '${PLACE}'`);
  for (const bad of ['short', '../../x', 'has space in the id', `${'a'.repeat(256)}`]) {
    assert.throws(
      () =>
        sql(
          `UPDATE rate.place_details SET google_place_id = '${bad}' WHERE master_id = '${PLACE}'`
        ),
      /ck_rate_place_details_google_place_id|violates check/,
      `the check rejects ${bad.slice(0, 20)}`
    );
  }
  sql(
    `UPDATE rate.place_details SET google_place_id = 'ChIJN1t_tDeuEmsRUsoyG83frY4' WHERE master_id = '${PLACE}'`
  );

  sql(rollback);
  sql(rollback); // idempotent
  assert.equal(columnCount(), '0', 'the rollback drops the column');
  assert.equal(
    sql(`SELECT count(*) FROM rate.place_details WHERE master_id = '${PLACE}'`),
    '1',
    'the rollback keeps every place row'
  );
  sql(proposal);
  for (const [v, result] of Object.entries(results()))
    assert.equal(result, '0', `${v} after the proposal again`);
  console.log('✅ place google_place_id proposal replay passed');
} finally {
  removeContainer();
}
