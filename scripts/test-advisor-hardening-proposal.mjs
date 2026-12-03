#!/usr/bin/env node
// Replays the DOS-Me advisor hardening PROPOSAL (DOS/Rate#2514) on the throwaway PostgreSQL 17
// stack of test-migration-replay.mjs: every reference migration, the proposal twice
// (idempotency), its verification queries, the reads that must not change as `anon` and
// `rate_worker`, a trigger that still fires without EXECUTE, then the rollback twice, the
// verification again and the proposal once more. Nothing here touches a real database.
//
// Usage: node scripts/test-advisor-hardening-proposal.mjs   (needs Docker)

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { repoRoot, startRateDb } from './lib/rate-db.mjs';

const read = (name) =>
  readFileSync(path.join(repoRoot, 'Docs', 'Proposals', name), 'utf8');
const proposal = read('2026-12-03-dos-me-advisor-hardening.sql');
const rollback = read('2026-12-03-dos-me-advisor-hardening-rollback.sql');
const verify = read('2026-12-03-dos-me-advisor-hardening-verify.sql');

const container = `rate-advisor-proposal-${process.pid}`;
const removeContainer = () =>
  spawnSync('docker', ['rm', '--force', container], { timeout: 30_000 });
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    removeContainer();
    process.exit(130);
  });
}

// The verification file's queries, by their V number.
const checks = [
  ...verify.matchAll(/^-- (V\d+) [^\n]*\n(?:--[^\n]*\n)*(SELECT[\s\S]*?;)/gm),
].map(([, id, query]) => ({ id, query }));
assert.ok(checks.length >= 6, 'the verification file lists V1 to V6');

try {
  const { sql, asRole, stop } = startRateDb({ name: container });
  const counts = () =>
    Object.fromEntries(checks.map(({ id, query }) => [id, sql(query)]));
  const TEN = 10;

  // The migrations seed the categories; the roles must read the same rows after the proposal.
  const categories = sql(`SELECT count(*) FROM rate.categories`);
  assert.ok(Number(categories) > 0, 'the stack holds categories');

  // Before: ten policies on PUBLIC, both indexes, nothing narrowed.
  const before = counts();
  assert.equal(Number(before.V1) > 0, true, 'policies sit on PUBLIC before');
  assert.equal(before.V4, '1', 'the duplicate index exists before');
  const publicBefore = Number(before.V1);
  assert.ok(publicBefore <= TEN);

  // The proposal applies twice; after it every "expect 0" check is 0.
  sql(proposal);
  sql(proposal);
  const after = counts();
  for (const id of ['V1', 'V2', 'V3', 'V4', 'V5', 'V6']) {
    assert.equal(after[id], '0', `${id} after the proposal`);
  }
  // The twin that stays holds the specs index; the dropped one is gone.
  assert.equal(
    sql(`SELECT to_regclass('rate.idx_master_products_specs_gin') IS NULL`),
    't'
  );

  // Reads do not change for the roles that read through the narrowed policies.
  assert.equal(
    asRole('anon', `SELECT count(*) FROM rate.categories`).split('\n')[0],
    categories,
    'anon still reads categories'
  );
  assert.equal(
    asRole('rate_worker', `SELECT count(*) FROM rate.categories`).split(
      '\n'
    )[0],
    categories,
    'rate_worker reads categories through its own policy'
  );
  assert.equal(
    asRole('authenticated', `SELECT count(*) FROM rate.categories`).split(
      '\n'
    )[0],
    categories,
    'authenticated still reads categories'
  );
  // anon never writes.
  assert.throws(
    () =>
      asRole(
        'anon',
        `INSERT INTO rate.categories (name, slug) VALUES ('x', 'x')`
      ),
    /permission denied|row-level security/
  );

  // A trigger fires without EXECUTE on its function (what B relies on).
  sql(`
    CREATE TABLE public.advisor_probe (id int PRIMARY KEY, seen boolean DEFAULT false);
    CREATE TABLE public.advisor_probe_log (id int);
    GRANT INSERT ON public.advisor_probe TO anon;
    CREATE FUNCTION public.advisor_probe_fn() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = '' AS $$
      BEGIN INSERT INTO public.advisor_probe_log VALUES (NEW.id); RETURN NULL; END $$;
    REVOKE EXECUTE ON FUNCTION public.advisor_probe_fn() FROM PUBLIC, anon, authenticated;
    CREATE TRIGGER advisor_probe_trg AFTER INSERT ON public.advisor_probe
      FOR EACH ROW EXECUTE FUNCTION public.advisor_probe_fn();
  `);
  asRole('anon', `INSERT INTO public.advisor_probe (id) VALUES (1)`);
  assert.equal(sql(`SELECT count(*) FROM public.advisor_probe_log`), '1');

  // Rollback, twice: the verification returns the "before" state.
  sql(rollback);
  sql(rollback);
  const rolledBack = counts();
  assert.equal(rolledBack.V1, String(publicBefore), 'V1 restored');
  assert.equal(rolledBack.V4, '1', 'V4 restored');
  assert.equal(rolledBack.V5, '0', 'V5 holds after the rollback');
  assert.equal(rolledBack.V6, '0', 'V6 holds after the rollback');
  assert.equal(
    sql(
      `SELECT has_function_privilege('anon', 'rate.review_votes_after_change()', 'EXECUTE')`
    ),
    't'
  );

  // And the proposal applies again on the rolled-back stack.
  sql(proposal);
  const again = counts();
  for (const id of ['V1', 'V2', 'V3', 'V4', 'V5', 'V6']) {
    assert.equal(again[id], '0', `${id} after re-applying`);
  }

  console.log('advisor hardening proposal replay tests passed');
  stop();
} finally {
  removeContainer();
}
