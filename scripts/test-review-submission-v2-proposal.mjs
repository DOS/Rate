#!/usr/bin/env node
// Replays the DOS-Me review submission v2 PROPOSAL (DOS/Rate#1544, phase P3 of #1531) on the
// migration replay stack with the P2 proposal applied: the proposal twice, the criteria lists
// and the line rules against @repo/shared-data (the same lists, the same dodge pattern, the same
// verdicts on a corpus of lines, the same weighted star), a v2 review end to end, every refusal
// with its field, the v1 gates, the grants, every verification query, and the rollback twice.
// Nothing touches a real database.
//
// Usage: pnpm --filter @repo/shared-data build && node scripts/test-review-submission-v2-proposal.mjs
// (needs Docker)

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { repoRoot, startRateDb } from './lib/rate-db.mjs';

const rules = await import(
  pathToFileURL(
    path.join(repoRoot, 'packages', 'shared-data', 'dist', 'rules', 'index.js')
  ).href
);
const read = (name) =>
  readFileSync(path.join(repoRoot, 'Docs', 'Proposals', name), 'utf8');
const p2 = read('2026-10-31-dos-me-criteria-ratings.sql');
const proposal = read('2026-11-01-dos-me-review-submission-v2.sql');
const rollback = read('2026-11-01-dos-me-review-submission-v2-rollback.sql');
const verify = read('2026-11-01-dos-me-review-submission-v2-verify.sql');

const container = `rate-review-v2-proposal-${process.pid}`;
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
    /^-- (V\d+) [^\n]*expect 0\n(?:--[^\n]*\n)*(SELECT[\s\S]*?;)/gm
  ),
].map(([, id, query]) => ({ id, query }));
assert.equal(checks.length, 7, 'the verification lists its expect-0 queries');

// The proposal carries the dodge pattern of shared-data, character for character.
const patternInSql = proposal.match(
  /review_point_compare\(p_text\) ~ '((?:[^']|'')*)'/
)?.[1];
assert.equal(
  patternInSql?.replaceAll("''", "'"),
  rules.EVASIVE_CON_PATTERN,
  'rate.review_point_is_evasive_con uses EVASIVE_CON_PATTERN'
);

const PHONES = 'c0000000-0000-4000-8000-000000000001';
const EARBUDS = 'c0000000-0000-4000-8000-000000000002';
const GADGETS = 'c0000000-0000-4000-8000-000000000003';
const MERCHANT = 'e0000000-0000-4000-8000-000000000001';
const phone = 'a0000000-0000-4000-8000-000000000001';
const phone2 = 'a0000000-0000-4000-8000-000000000002';
const buds = 'a0000000-0000-4000-8000-000000000003';
const gadget = 'a0000000-0000-4000-8000-000000000004';
const noListing = 'a0000000-0000-4000-8000-000000000005';
const userA = 'f0000000-0000-4000-8000-00000000000a';
const userB = 'f0000000-0000-4000-8000-00000000000b';
const RPC =
  'rate.submit_community_review_v2(uuid, jsonb, text, jsonb, jsonb, jsonb, text, text, text, text)';

const q = (value) => `'${String(value).replaceAll("'", "''")}'`;
const j = (value) => `${q(JSON.stringify(value))}::jsonb`;

try {
  const { sql, asRole } = startRateDb({ name: container });
  const checkAll = (when) => {
    for (const { id, query } of checks)
      assert.equal(sql(query), '0', `${id} ${when}`);
  };
  sql(p2);
  sql(proposal);
  sql(proposal);

  // 1. The criteria lists equal rating-criteria.ts (v1 and every version in the migrations).
  const stored = sql(
    `SELECT string_agg(category_slug || ':' || key || ':' || weight || ':' || required || ':' || position,
       ',' ORDER BY category_slug COLLATE "C", position) FROM rate.rating_criteria WHERE criteria_version = ${rules.RATING_CRITERIA_VERSION}`
  );
  const expected = [...rules.RATING_CRITERIA_CATEGORIES]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .flatMap((slug) =>
      rules
        .getRatingCriteria(slug, rules.RATING_CRITERIA_VERSION)
        .map((c, i) => `${slug}:${c.key}:${c.weight}:${c.required}:${i}`)
    )
    .join(',');
  assert.equal(
    stored,
    expected,
    'rate.rating_criteria v1 equals rating-criteria.ts'
  );
  const storedAll = sql(
    `SELECT string_agg(criteria_version || ':' || category_slug || ':' || key || ':' || weight || ':' || required || ':' || position,
       ',' ORDER BY category_slug COLLATE "C", criteria_version, position) FROM rate.rating_criteria`
  );
  const expectedAll = [...rules.RATING_CRITERIA_ALL_CATEGORIES]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .flatMap((slug) =>
      rules.getRatingCriteriaVersions(slug).flatMap((version) =>
        rules
          .getRatingCriteria(slug, version)
          .map(
            (c, i) =>
              `${version}:${slug}:${c.key}:${c.weight}:${c.required}:${i}`
          )
      )
    )
    .join(',');
  assert.equal(
    storedAll,
    expectedAll,
    'every rate.rating_criteria version equals rating-criteria.ts'
  );

  // 2. The line rules agree with review-form.ts on a corpus of real and tricky lines.
  const corpus = [
    'Pin trâu, dùng cả ngày',
    'không có',
    'Không có nhược điểm nào cả',
    'khong co gi de che',
    'chưa thấy ạ',
    'mình không thấy gì để chê',
    'Chả có gì',
    'khum có',
    'không chê được gì',
    'chưa gặp vấn đề gì',
    'không có ý kiến',
    'Mọi thứ đều ổn',
    'none',
    '10/10',
    'ok',
    'giá hơi cao',
    'không có jack 3.5mm',
    'chưa có gì nổi bật',
    'hỏng luôn',
    'aaaaa',
    '.....',
    '🔥🔥🔥🔥🔥',
    'ＫＨÔＮＧ CÓ',
    'không​ có',
    'Sạc nhanh!!!',
    'sắc nét',
    'Không có nhược điểm',
    'Tất cả đều tốt',
    'nothing to complain about',
    'Camera chụp đêm hơi nhiễu',
    'KHÔNG CÓ',
    'Không có gì ☺️',
    'không có gì ❤️',
    '10/10 ❤️',
    'Pin tốt ❤️',
    '1️⃣ màn hình hơi ám vàng',
    'Loa to 🏴󠁧󠁢󠁳󠁣󠁴󠁿 rõ',
    'khô\u{E0020}ng có',
    'a̲b̲c̲ d',
    'Ổn định lắm',
    '\u{F0000}'.repeat(76),
    'ước mơ'.normalize('NFD'),
  ];
  for (const line of corpus) {
    const row = sql(
      `SELECT rate.review_point_compare(${q(line)}) || '|' || rate.review_point_is_evasive_con(${q(line)})
         || '|' || rate.review_text_stored(${q(line)}) || '|' || rate.review_text_length(${q(line)})`
    );
    assert.equal(
      row,
      `${rules.comparablePoint(line)}|${rules.isEvasiveCon(line)}|${rules.storedPoint(line)}|${[...rules.storedPoint(line)].length}`,
      `compare, dodge and stored form for ${JSON.stringify(line)}`
    );
  }
  // Every invisible code point of review-form.ts is invisible to the SQL helpers too.
  const invisible = [];
  for (let c = 0; c < 0x110000; c += 1)
    if (
      (c < 0xd800 || c > 0xdfff) &&
      /[\p{Cf}︀-️⃣\u{E0100}-\u{E01EF}]/u.test(String.fromCodePoint(c))
    )
      invisible.push(String.fromCodePoint(c));
  assert.ok(invisible.length > 300, 'the invisible set is the full one');
  assert.equal(
    sql(
      `SELECT rate.review_text_stored(${q(`a${invisible.join('')}b`)}) || '|' || rate.review_point_compare(${q(`A${invisible.join('')}B`)})`
    ),
    'ab|ab'
  );
  assert.notEqual(
    sql(`SELECT rate.review_point_compare('sạc')`),
    sql(`SELECT rate.review_point_compare('sắc')`),
    'diacritics stay'
  );

  // 3. The weighted star equals weightedReviewStar on many random sets.
  sql(`
    INSERT INTO rate.categories (id, name, slug) VALUES
      ('${PHONES}', 'Điện thoại', 'smartphones'),
      ('${EARBUDS}', 'Tai nghe', 'earbuds'),
      ('${GADGETS}', 'Đồ chơi', 'gadgets');
    INSERT INTO rate.merchants (id, platform, platform_shop_id, name, slug)
    VALUES ('${MERCHANT}', 'shopee', 's1', 'Shop 1', 'shop-1');
    INSERT INTO rate.master_products (id, brand, model, model_key, name, slug, category_id, status)
    VALUES
      ('${phone}', 'Acme', 'Phone X', 'acme:phone-x', 'Acme Phone X', 'acme-phone-x', '${PHONES}', 'published'),
      ('${phone2}', 'Acme', 'Phone Y', 'acme:phone-y', 'Acme Phone Y', 'acme-phone-y', '${PHONES}', 'published'),
      ('${buds}', 'Acme', 'Buds', 'acme:buds', 'Acme Buds', 'acme-buds', '${EARBUDS}', 'published'),
      ('${gadget}', 'Acme', 'Toy', 'acme:toy', 'Acme Toy', 'acme-toy', '${GADGETS}', 'published'),
      ('${noListing}', 'Acme', 'Phone Z', 'acme:phone-z', 'Acme Phone Z', 'acme-phone-z', '${PHONES}', 'published');
    INSERT INTO rate.products (id, merchant_id, platform, platform_item_id, title, price_current, url, cluster_id)
    VALUES
      ('b0000000-0000-4000-8000-000000000001', '${MERCHANT}', 'shopee', 'p1', 'Acme Phone X', 10000000, 'https://shopee.vn/p1', '${phone}'),
      ('b0000000-0000-4000-8000-000000000002', '${MERCHANT}', 'shopee', 'p2', 'Acme Phone Y', 9000000, 'https://shopee.vn/p2', '${phone2}'),
      ('b0000000-0000-4000-8000-000000000003', '${MERCHANT}', 'shopee', 'p3', 'Acme Buds', 1000000, 'https://shopee.vn/p3', '${buds}'),
      ('b0000000-0000-4000-8000-000000000004', '${MERCHANT}', 'shopee', 'p4', 'Acme Toy', 100000, 'https://shopee.vn/p4', '${gadget}');
    INSERT INTO auth.users (id, email, email_confirmed_at, created_at) VALUES
      ('${userA}', 'a@example.test', now(), now() - interval '30 days'),
      ('${userB}', 'b@example.test', now(), now() - interval '30 days');
  `);
  const call = (claims, args) =>
    sql(`SET ROLE authenticated; SET request.jwt.claims = ${q(JSON.stringify(claims))};
      SELECT rate.submit_community_review_v2(${args})::text; RESET ROLE;`);
  const asA = { sub: userA, role: 'authenticated' };
  const asB = { sub: userB, role: 'authenticated' };
  const good = {
    criteria: {
      performance: 5,
      camera: 4,
      battery: 3,
      display: 5,
      design: 4,
      value: 4,
    },
    verdict: 'Máy mạnh, camera ổn, pin chỉ vừa đủ một ngày.',
    pros: ['Hiệu năng mạnh, chơi game mượt', 'Màn hình sáng rõ ngoài nắng'],
    cons: ['Pin chỉ đủ một ngày dùng vừa'],
    points: {
      battery: {
        pros: ['Sạc nhanh 30 phút được 60%'],
        cons: ['Máy hơi nóng khi sạc'],
      },
    },
  };
  const args = (r, master = phone) =>
    [
      q(master),
      j(r.criteria),
      q(r.verdict),
      j(r.pros),
      j(r.cons),
      j(r.points ?? {}),
    ].join(', ');
  const fails = (claims, r, pattern, detail, master = phone) => {
    assert.throws(
      () => call(claims, args(r, master)),
      (err) => {
        assert.match(err.message, pattern);
        if (detail)
          assert.match(
            err.message,
            new RegExp(`DETAIL:\\s+${detail.replaceAll('.', '\\.')}`)
          );
        return true;
      },
      `${pattern} ${detail ?? ''}`
    );
  };

  // Refusals, each with its field. Nothing is written by a refused call.
  fails(
    asA,
    { ...good, criteria: { ...good.criteria, value: undefined } },
    /bắt buộc/,
    'criteria.value'
  );
  fails(
    asA,
    { ...good, criteria: { value: 4, performance: 5, camera: 4 } },
    /tối đa 2 tiêu chí/,
    'criteria'
  );
  fails(
    asA,
    { ...good, criteria: { ...good.criteria, camera: 4.3 } },
    /bước 0,5/,
    'criteria.camera'
  );
  fails(
    asA,
    { ...good, criteria: { ...good.criteria, camera: '4' } },
    /bước 0,5/,
    'criteria.camera'
  );
  fails(
    asA,
    { ...good, criteria: { ...good.criteria, anc: 4 } },
    /không thuộc danh mục/,
    'criteria.anc'
  );
  fails(asA, { ...good, verdict: 'Ngắn quá' }, /20 đến 300/, 'verdict');
  fails(asA, { ...good, pros: [] }, /Cần từ 1 đến 5 ưu điểm/, 'pros');
  fails(
    asA,
    {
      ...good,
      cons: Array(6)
        .fill(0)
        .map((_, i) => `Nhược điểm số ${i}`),
    },
    /Cần từ 1 đến 5 nhược điểm/,
    'cons'
  );
  fails(
    asA,
    { ...good, cons: ['Không có nhược điểm nào cả'] },
    /cụ thể/,
    'cons.0'
  );
  fails(
    asA,
    { ...good, pros: ['Pin trâu', 'Màn hình đẹp', 'pin   trâu!'] },
    /trùng/,
    'pros.2'
  );
  fails(asA, { ...good, pros: ['Tốt'] }, /5 đến 150/, 'pros.0');
  fails(asA, { ...good, pros: ['aaaaaaa'] }, /chưa có nội dung/, 'pros.0');
  fails(
    asA,
    { ...good, cons: ['Màn hình sáng rõ ngoài nắng!'] },
    /vừa là ưu điểm vừa là nhược điểm/,
    'cons.0'
  );
  fails(
    asA,
    { ...good, points: { anc: { pros: ['Chống ồn tốt lắm'] } } },
    /không thuộc danh mục/,
    'criterion_points.anc'
  );
  fails(
    asA,
    {
      ...good,
      points: {
        battery: {
          cons: ['a1', 'b', 'c', 'd'].map((x) => `Pin tụt nhanh ${x}`),
        },
      },
    },
    /Cần từ 0 đến 3 nhược điểm/,
    'criterion_points.battery.cons'
  );
  fails(
    asA,
    { ...good, points: { battery: { cons: ['chưa thấy gì'] } } },
    /cụ thể/,
    'criterion_points.battery.cons.0'
  );
  fails(asA, good, /chưa có tiêu chí/, 'criteria', gadget);
  fails(asA, good, /Không tìm thấy listing/, null, noListing);
  fails({ role: 'anon' }, good, /đăng nhập/, null);
  fails(
    { sub: userA, role: 'authenticated', is_anonymous: true },
    good,
    /tài khoản thật/,
    null
  );
  assert.equal(
    sql(`SELECT count(*) FROM rate.reviews`),
    '0',
    'refused calls write nothing'
  );
  assert.throws(
    () => asRole('anon', `SELECT ${RPC.replace(/\(.*\)/, '')}(${args(good)})`),
    /permission denied/,
    'anon cannot call v2'
  );

  // A good review: the star, the 0.1 star, the verdict, the version and every line.
  const result = JSON.parse(call(asA, args(good)));
  const exact = rules.weightedReviewStar('smartphones', good.criteria);
  assert.equal(Number(result.rating_exact), exact);
  assert.equal(result.rating_star, Math.round(exact));
  assert.equal(
    result.criteria_version,
    rules.getRatingCriteriaVersion('smartphones')
  );
  assert.equal(result.points, 5);
  assert.equal(result.include_in_rating, false);
  assert.equal(
    sql(`SELECT string_agg(coalesce(criterion_key, '-') || ':' || kind || ':' || position || ':' || body, ' / '
           ORDER BY criterion_key NULLS FIRST, kind DESC, position)
         FROM rate.review_points WHERE review_id = '${result.id}'`),
    '-:pro:0:Hiệu năng mạnh, chơi game mượt / -:pro:1:Màn hình sáng rõ ngoài nắng / -:con:0:Pin chỉ đủ một ngày dùng vừa / battery:pro:0:Sạc nhanh 30 phút được 60% / battery:con:0:Máy hơi nóng khi sạc'
  );
  assert.equal(
    sql(`SELECT comment = verdict FROM rate.reviews WHERE id = '${result.id}'`),
    't',
    'without free text the verdict is the comment'
  );
  // One review per user and master; v1 and v2 share that rule.
  fails(asA, good, /đã gửi đánh giá/, null);
  // The RPC's star equals weightedReviewStar on random earbud sets. The service role has no
  // per-user limit, so it submits them all to one master.
  const asService = { role: 'service_role' };
  let seed = 7;
  const next = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  let checked = 0;
  for (let n = 0; n < 30; n += 1) {
    const criteria = {};
    for (const c of rules.getRatingCriteria('earbuds'))
      if (c.required || next() > 0.3)
        criteria[c.key] = 1 + Math.round(next() * 8) / 2;
    const skipped =
      rules.getRatingCriteria('earbuds').length - Object.keys(criteria).length;
    if (skipped > rules.MAX_SKIPPED_CRITERIA) continue;
    const r = JSON.parse(
      call(asService, args({ ...good, criteria, points: {} }, buds))
    );
    const exact = rules.weightedReviewStar('earbuds', criteria);
    assert.equal(Number(r.rating_exact), exact, JSON.stringify(criteria));
    assert.equal(r.rating_star, Math.round(exact), JSON.stringify(criteria));
    checked += 1;
  }
  assert.ok(checked >= 10, `${checked} random sets went through the RPC`);
  // A stored line is counted as stored: 150 decomposed letters are 150 composed ones and fit
  // the review_points length check.
  const decomposed = 'ướ'.repeat(75).normalize('NFD');
  assert.ok(decomposed.length > 150);
  const long = JSON.parse(
    call(
      asService,
      args(
        {
          ...good,
          criteria: { sound: 4, anc: 4, battery: 4, comfort: 4, value: 4 },
          pros: [decomposed],
          points: {},
        },
        buds
      )
    )
  );
  assert.equal(
    sql(
      `SELECT char_length(body) FROM rate.review_points WHERE review_id = '${long.id}' AND kind = 'pro'`
    ),
    '150'
  );
  // A criterion star is stored at 0.1, whatever scale the caller sent.
  const scaled = JSON.parse(
    call(
      asService,
      `${q(buds)}, '{"sound": 4.50000, "anc": 3.0, "battery": 4, "comfort": 5, "value": 4}'::jsonb, ${q(good.verdict)}, ${j(good.pros)}, ${j(good.cons)}, '{}'::jsonb`
    )
  );
  assert.equal(JSON.stringify(scaled.criteria_ratings.sound), '4.5');
  const budsReview = JSON.parse(
    call(
      asB,
      args(
        {
          ...good,
          criteria: { sound: 4.5, anc: 3, battery: 4, comfort: 5, value: 4 },
          points: {},
        },
        buds
      )
    )
  );
  assert.equal(
    Number(budsReview.rating_exact),
    rules.weightedReviewStar('earbuds', {
      sound: 4.5,
      anc: 3,
      battery: 4,
      comfort: 5,
      value: 4,
    })
  );
  // Keyword rules still exclude, now over the lines too.
  const spam = JSON.parse(
    call(
      asB,
      args({ ...good, pros: ['Inbox zalo để được giá tốt hơn'] }, phone2)
    )
  );
  assert.equal(spam.flag_category, 'seeding_fake');
  const criterionSpam = JSON.parse(
    call(
      asService,
      args(
        {
          ...good,
          points: { battery: { pros: ['Nhắn zalo để mua pin giá rẻ'] } },
        },
        phone2
      )
    )
  );
  assert.equal(
    criterionSpam.flag_category,
    'seeding_fake',
    'a criterion line is checked too'
  );
  checkAll('after v2 reviews');
  const linesBefore = sql(`SELECT count(*) FROM rate.review_points`);

  // 4. The rollback twice; reviews and their lines stay; the proposal applies again.
  sql(rollback);
  sql(rollback);
  assert.equal(
    sql(`SELECT count(*) FROM pg_proc WHERE pronamespace = 'rate'::regnamespace
         AND proname IN ('submit_community_review_v2', 'review_point_list', 'review_point_compare',
           'review_point_has_content', 'review_point_is_evasive_con', 'review_text_length', 'review_text_stored')`),
    '0'
  );
  assert.equal(sql(`SELECT to_regclass('rate.rating_criteria') IS NULL`), 't');
  assert.equal(
    sql(`SELECT count(*) FROM rate.review_points`),
    linesBefore,
    'lines stay'
  );
  assert.equal(
    sql(
      `SELECT has_function_privilege('authenticated', 'rate.submit_community_review(uuid, text, integer, text, text, text, jsonb)', 'EXECUTE')`
    ),
    't',
    'v1 is untouched'
  );
  sql(proposal);
  checkAll('after the rollback and a re-apply');

  console.log(
    'review submission v2 proposal: shared-data parity, refusals, a review end to end, verify and rollback replayed'
  );
} finally {
  removeContainer();
}
