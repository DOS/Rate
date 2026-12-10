#!/usr/bin/env node
// Replays the DOS-Me search rating zero-authentic PROPOSAL (DOS/Rate#3525) on the migration replay
// stack (every file in supabase/migrations, which holds the deployed function bodies): the old
// order and filter put a marketplace average with no review behind it first, the proposal twice,
// the new order, filter and grants for rate.search_master_products and rate.search_items_v1, every
// verification query, the rollback twice and the proposal again. Nothing touches a real database.
//
// Usage: node scripts/test-search-rating-zero-authentic-proposal.mjs   (needs Docker)

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { repoRoot, startRateDb } from './lib/rate-db.mjs';

const read = (name) =>
  readFileSync(path.join(repoRoot, 'Docs', 'Proposals', name), 'utf8');
const base = '2026-12-10-dos-me-search-rating-zero-authentic';
const proposal = read(`${base}.sql`);
const rollback = read(`${base}-rollback.sql`);
const verify = read(`${base}-verify.sql`);

const container = `rate-search-zero-authentic-${process.pid}`;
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

const PHONES = 'c0000000-0000-4000-8000-000000000001';
// name: [rating_score, user_rating_weighted, average_rating, total_reviews, authentic_review_count]
const PRODUCTS = {
  a: [null, null, '5.00', 12, 0], // marketplace 5 stars, every review filtered out: unrated
  b: [null, null, '4.50', 20, 20], // marketplace average with authentic reviews: 4.5
  c: [null, null, '5.00', 0, 0], // a star with no review at all (#2872): unrated
  d: [null, null, '4.00', 5, 5], // 4.0
  e: ['4.200', null, '5.00', 0, 0], // the stored score wins whatever the counts say: 4.2
  f: [null, '3.00', '5.00', 3, 0], // the weighted user rating wins: 3.0
  g: [null, null, '4.80', 9, 9], // 4.8
  h: [null, null, '4.90', 4, null], // authentic count missing (masters only): keeps the old result
  i: [null, null, '4.95', 0, null], // no review and no authentic count (masters only): unrated
  j: [null, null, '4.95', 0, 5], // total_reviews 0 whatever the authentic count says: unrated
  k: [null, null, '4.95', null, 5], // total_reviews missing (masters only): unrated
};
const id = (name) =>
  `a0000000-0000-4000-8000-0000000000${name.charCodeAt(0).toString(16)}`;
const nameOf = Object.fromEntries(
  Object.keys(PRODUCTS).map((name) => [id(name), name])
);

try {
  const { sql, asRole } = startRateDb({ name: container });
  const verifyResults = () =>
    Object.fromEntries(checks.map(({ id: v, query }) => [v, sql(query)]));
  const checkAll = (when) => {
    for (const [v, result] of Object.entries(verifyResults()))
      assert.equal(result, '0', `${v} ${when}`);
  };
  const flat = (out) =>
    out
      .split('\n')
      .filter(Boolean)
      .join('')
      .split(',')
      .filter(Boolean)
      .map((x) => nameOf[x])
      .join('');
  const listedMasters = (args, role = 'anon') =>
    flat(
      asRole(
        role,
        `SELECT string_agg(s.id::text, ',' ORDER BY s.ordinality)
         FROM rate.search_master_products(${args}) WITH ORDINALITY AS s`
      )
    );
  const listedItems = (args, role = 'anon') =>
    flat(
      asRole(
        role,
        `SELECT string_agg(i.metadata ->> 'probe', ',' ORDER BY s.ordinality)
         FROM rate.search_items_v1(${args}) WITH ORDINALITY AS s
         JOIN rate.items i ON i.id = s.item_id`
      )
    );

  const row = ([score, weighted, average, total, authentic]) =>
    `${score ?? 'NULL'}, ${weighted ?? 'NULL'}, ${average}, ${total ?? 'NULL'}, ${authentic ?? 'NULL'}`;
  sql(`
    INSERT INTO rate.categories (id, name, slug) VALUES ('${PHONES}', 'Điện thoại', 'smartphones');
    INSERT INTO rate.master_products (id, brand, model, model_key, name, slug, category_id, status,
                                      rating_score, user_rating_weighted, average_rating,
                                      total_reviews, authentic_review_count)
    VALUES ${Object.entries(PRODUCTS)
      .map(
        ([name, values]) =>
          `('${id(name)}', 'Acme', 'P${name}', 'acme:p${name}:unknown', 'Acme P${name}', 'acme-p${name}',
            '${PHONES}', 'published', ${row(values)})`
      )
      .join(',\n')};
  `);
  // Each master created its Item; give the Item the same ratings (the item function reads the Item).
  for (const [
    name,
    [score, weighted, average, total, authentic],
  ] of Object.entries(PRODUCTS)) {
    sql(`UPDATE rate.items SET status = 'published', rating_score = ${score ?? 'NULL'},
           user_rating_weighted = ${weighted ?? 'NULL'}, average_rating = ${average},
           total_reviews = ${total ?? 0}, authentic_review_count = ${authentic ?? 0},
           metadata = jsonb_build_object('probe', '${id(name)}')
         WHERE item_key = 'acme:p${name}'`);
  }

  const rowsOf = (extra = '') =>
    `p_sort => 'rating_desc', p_limit => 50${extra}`;
  // Items cannot hold a missing authentic count (NOT NULL DEFAULT 0), so h is 0 there: unrated.

  // Old behaviour (the deployed bodies are the rollback file): every average counts, so a (5.0,
  // authentic 0), c (5.0, no review) and h sort above the real ratings.
  sql(rollback);
  const oldMasters = listedMasters(rowsOf());
  assert.ok(
    oldMasters.indexOf('a') < oldMasters.indexOf('g') &&
      oldMasters.indexOf('c') < oldMasters.indexOf('g'),
    `the old order ranks a and c above g: ${oldMasters}`
  );
  assert.ok(
    listedMasters(rowsOf(', p_min_rating => 4.9')).includes('a'),
    'the old filter lets a (5.0, every review filtered out) pass a 4.9 minimum'
  );
  assert.ok(
    listedItems(rowsOf(', p_min_rating => 4.9')).includes('a'),
    'the old item filter lets a pass a 4.9 minimum'
  );
  const before = verifyResults();
  assert.equal(before.V1, '0', 'V1 holds for the deployed bodies');
  assert.equal(before.V3, '0', 'V3 holds for the deployed bodies');
  for (const v of ['V2', 'V4', 'V5'])
    assert.notEqual(before[v], '0', `${v} catches the deployed bodies`);

  const checkProposal = (when) => {
    // Masters: 4.9 (h, authentic missing), 4.8 g, 4.5 b, 4.2 e, 4.0 d, 3.0 f; a and c are unrated
    // and sort last with i, j and k (ties: created_at then id).
    assert.equal(
      listedMasters(rowsOf()),
      'hgbedfacijk',
      `master order ${when}`
    );
    assert.equal(
      listedMasters(rowsOf(), 'authenticated'),
      'hgbedfacijk',
      `authenticated ${when}`
    );
    assert.equal(listedMasters(rowsOf(), 'service_role'), 'hgbedfacijk');
    assert.equal(
      listedMasters(rowsOf(', p_min_rating => 4')),
      'hgbed',
      `master minimum 4 ${when}`
    );
    assert.equal(
      listedMasters(rowsOf(', p_min_rating => 4.9')),
      'h',
      `a 5.0 with every review filtered out does not pass 4.9 ${when}`
    );
    // Items: the same, h has authentic 0 there (NOT NULL), so it is unrated too.
    const itemOrder = listedItems(rowsOf());
    assert.equal(
      itemOrder.slice(0, 5),
      'gbedf',
      `item rated rows first ${when}`
    );
    assert.equal(
      [...itemOrder.slice(5)].sort().join(''),
      'achijk',
      `item unrated rows last ${when}`
    );
    assert.equal(
      listedItems(rowsOf(', p_min_rating => 4')),
      'gbed',
      `item minimum 4 ${when}`
    );
    assert.equal(
      listedItems(rowsOf(', p_min_rating => 4.9')),
      '',
      `item minimum 4.9 ${when}`
    );
    // The item search branch has its own copy of the rating.
    assert.equal(
      listedItems(`p_search => 'Acme', p_min_rating => 4.9`),
      '',
      `item search minimum 4.9 ${when}`
    );
    assert.equal(
      listedItems(`p_search => 'Acme', ${rowsOf(', p_min_rating => 4')}`),
      'gbed',
      `item search minimum 4 ${when}`
    );
    assert.equal(
      listedItems(`p_search => 'Acme', ${rowsOf()}`).slice(0, 5),
      'gbedf',
      `item search order ${when}`
    );
    assert.equal(
      listedMasters(`p_search => 'Acme Pa'`),
      'a',
      `search still finds an unrated row ${when}`
    );
    checkAll(when);
  };

  sql(proposal);
  sql(proposal);
  checkProposal('after the proposal (applied twice)');

  sql(rollback);
  sql(rollback);
  assert.ok(
    listedMasters(rowsOf(', p_min_rating => 4.9')).includes('a'),
    'the rollback restores the deployed filter'
  );
  assert.notEqual(verifyResults().V2, '0', 'V2 after the rollback');

  sql(proposal);
  checkProposal('after the proposal again');

  console.log(
    'search rating zero-authentic proposal: deployed bodies, apply, order, filter, grants, verify and rollback replayed'
  );
} finally {
  removeContainer();
}
