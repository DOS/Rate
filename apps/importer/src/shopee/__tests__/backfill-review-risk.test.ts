import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AiReviewAnalyzer } from '../ai-review-analyzer.js';
import {
  extractGsmArenaDataSpecs,
  MAX_ARENA_CATALOG_ITEMS,
  parseGsmArenaBrandCatalogHtml,
  parseGsmArenaHtmlToSpecs,
  parsePhoneArenaCatalogHtml,
} from '../arena-spec-syncer.js';
import { MAX_CLUSTER_PEER_ROWS, resolveClusterPeerFloorPrice } from '../cluster-peer-floor.js';
import { MAX_ENTITY_IMAGES, sanitizeHttpUrl, sanitizeHttpUrlList } from '../entity-matcher.js';
import { computeRetryDelayMs, redactSensitiveString, sanitizeLogMeta } from '../logger.js';
import {
  loadAndScoreMerchant,
  scoreSellerReviewRisk,
  toValidPrice,
  uniqueIds,
} from '../merchant-review-risk.js';
import { mergeKeySpecs } from '../jobs/backfill-specs.js';
import {
  mapStoredReview,
  parseReviewRiskBackfillArgs,
  REVIEW_RISK_OWNER_MESSAGE,
  runReviewRiskBackfill,
  scoreMerchants,
  type MerchantRow,
  type ProductRow,
  type ReviewRow,
} from '../jobs/backfill-review-risk.js';

const review = (
  id: string,
  product_id: string,
  flags: ReviewRow['review_flags'],
  rating_star = 5,
  comment = 'Máy chạy mượt, pin tốt'
): ReviewRow => ({ id, product_id, rating_star, comment, review_flags: flags });

async function run() {
  console.log('🧪 Review risk backfill suite (#691)');

  // Mapping mirrors the web: unanalyzed is skipped, a missing flag is a
  // genuine review, a 'fake' verdict is seeding unless sabotage or bombing.
  assert.equal(mapStoredReview(review('r', 'p', { verdict: 'unanalyzed' })), null);
  const noFlag = mapStoredReview(review('r', 'p', null))!;
  assert.equal(noFlag.result.flag_category, 'authentic');
  assert.equal(noFlag.result.include_in_rating, true);
  assert.equal(
    mapStoredReview(review('r', 'p', { verdict: 'fake', flag_category: 'authentic' }))!.result
      .flag_category,
    'seeding_fake'
  );
  assert.equal(
    mapStoredReview(review('r', 'p', { verdict: 'fake', flag_category: 'competitor_sabotage' }))!
      .result.flag_category,
    'competitor_sabotage'
  );
  assert.equal(
    mapStoredReview(review('r', 'p', { verdict: 'suspicious' }))!.result.flag_category,
    'low_value_coin_spam'
  );
  assert.equal(
    mapStoredReview({ ...review('r', 'p', null), rating_star: null })!.raw.rating_star,
    5
  );

  const merchants: MerchantRow[] = [
    {
      id: 'm-seed',
      platform: 'shopee',
      is_official: false,
      follower_count: 0,
      review_risk_score: 0,
    },
    {
      id: 'm-off',
      platform: 'shopee',
      is_official: true,
      follower_count: 90000,
      review_risk_score: 4,
    },
    {
      id: 'm-cheap',
      platform: 'lazada',
      is_official: false,
      follower_count: 0,
      review_risk_score: 20,
    },
    {
      id: 'm-none',
      platform: 'shopee',
      is_official: false,
      follower_count: 0,
      review_risk_score: 0,
    },
  ];
  const products: ProductRow[] = [
    { id: 'p-seed', merchant_id: 'm-seed', cluster_id: 'c1', price_current: 30_000_000 },
    { id: 'p-off', merchant_id: 'm-off', cluster_id: 'c1', price_current: 29_000_000 },
    { id: 'p-cheap', merchant_id: 'm-cheap', cluster_id: 'c1', price_current: 9_000_000 },
    { id: 'p-none', merchant_id: 'm-none', cluster_id: 'c1', price_current: 31_000_000 },
  ];
  const reviews: ReviewRow[] = [
    review('s1', 'p-seed', { verdict: 'fake', flag_category: 'seeding_fake' }),
    review('s2', 'p-seed', {
      verdict: 'authentic',
      flag_category: 'authentic',
      include_in_rating: true,
    }),
    review(
      's3',
      'p-seed',
      { verdict: 'authentic', flag_category: 'authentic', include_in_rating: true },
      1,
      'Máy lỗi sau 2 ngày'
    ),
    review(
      's4',
      'p-seed',
      { verdict: 'fake', flag_category: 'competitor_sabotage' },
      1,
      'Shop lừa đảo'
    ),
    review('o1', 'p-off', {
      verdict: 'authentic',
      flag_category: 'authentic',
      include_in_rating: true,
    }),
    review('c1', 'p-cheap', {
      verdict: 'authentic',
      flag_category: 'authentic',
      include_in_rating: true,
    }),
    review('n1', 'p-none', { verdict: 'unanalyzed' }),
  ];
  const scores = scoreMerchants(
    new AiReviewAnalyzer(),
    merchants,
    products,
    reviews,
    new Map([['c1', 29_000_000]])
  );
  const byId = new Map(scores.map(s => [s.merchantId, s]));

  // A seller with only unanalyzed reviews is not scored.
  assert.equal(byId.has('m-none'), false);
  // 1/4 seeding: 15 + round(0.25 x 75) = 34; 1/4 genuine complaint is 25%:
  // + round(0.25 x 45) = 11; sabotage adds nothing.
  assert.equal(byId.get('m-seed')!.risk.risk_score, 45);
  assert.equal(byId.get('m-seed')!.risk.sabotage_or_bombing_count, 1);
  // Official store with 90k followers: 15 - 15 - 5, clamped to 0.
  assert.equal(byId.get('m-off')!.risk.risk_score, 0);
  // 9M against the official 29M floor is under 58%: price anomaly +45.
  assert.equal(byId.get('m-cheap')!.risk.price_anomaly_detected, true);
  assert.equal(byId.get('m-cheap')!.risk.risk_score, 60);

  // The job only reports: Rate Services' MerchantRiskAuditor is the single
  // writer of the merchant review risk (DOS/Rate#1341). --apply is refused.
  const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const table = (rows: unknown[]) => {
    let current = [...rows];
    const builder = {
      select: () => builder,
      gt: (col: string, val: string) => {
        current = current.filter(r => {
          const rec = r && typeof r === 'object' ? (r as Record<string, unknown>) : null;
          return String(rec?.[col] ?? '') > val;
        });
        return builder;
      },
      order: (col: string) => {
        current = [...current].sort((a, b) => {
          const ak =
            a && typeof a === 'object' ? String((a as Record<string, unknown>)[col] ?? '') : '';
          const bk =
            b && typeof b === 'object' ? String((b as Record<string, unknown>)[col] ?? '') : '';
          return ak < bk ? -1 : ak > bk ? 1 : 0;
        });
        return builder;
      },
      limit: (n: number) =>
        Promise.resolve({ data: current.slice(0, Math.min(n, 1000)), error: null }),
      range: () => {
        throw new Error('Unexpected OFFSET .range() call in backfill-review-risk');
      },
      update: (patch: Record<string, unknown>) => ({
        eq: (_col: string, id: string) => {
          updates.push({ id, patch });
          return Promise.resolve({ error: null });
        },
      }),
    };
    return builder;
  };
  const tables: Record<string, unknown[]> = {
    merchants,
    products,
    reviews,
    master_products: [{ id: 'c1', min_price: 29_000_000 }],
  };
  const fakeClient = { from: (name: string) => table(tables[name] ?? []) } as never;

  const dry = await runReviewRiskBackfill(fakeClient, {});
  assert.equal(dry.apply, false);
  assert.equal(dry.scored, 3);
  assert.equal(updates.length, 0, 'dry-run writes nothing');

  await assert.rejects(
    () => runReviewRiskBackfill(fakeClient, { apply: true }),
    (err: unknown) => err instanceof Error && err.message === REVIEW_RISK_OWNER_MESSAGE
  );
  assert.equal(updates.length, 0, '--apply writes nothing either');

  // DOS/Rate#698: ingestion rescores one seller from a scoped read. It must
  // store exactly the seller's score from a full-table run, even with listings
  // of other sellers, other clusters and unrelated reviews in the tables.
  const wideMerchants: MerchantRow[] = [
    ...merchants,
    { id: 'm-other', platform: 'shopee', is_official: true, follower_count: 0 },
  ];
  const wideProducts: ProductRow[] = [
    ...products,
    { id: 'p-seed-2', merchant_id: 'm-seed', cluster_id: 'c2', price_current: 4_000_000 },
    { id: 'p-other', merchant_id: 'm-other', cluster_id: 'c2', price_current: 9_000_000 },
    { id: 'p-other-3', merchant_id: 'm-other', cluster_id: 'c3', price_current: 1_000_000 },
  ];
  const wideReviews: ReviewRow[] = [
    ...reviews,
    review('s5', 'p-seed-2', { verdict: 'fake', flag_category: 'seeding_fake' }),
    review('s6', 'p-seed-2', null, 2, 'Giao chậm'),
    review('x1', 'p-other-3', { verdict: 'fake', flag_category: 'seeding_fake' }),
  ];
  const wideMasters = [
    { id: 'c1', min_price: 29_000_000 },
    { id: 'c2', min_price: 9_500_000 },
    { id: 'c3', min_price: 1_000_000 },
  ];
  const full = new Map(
    scoreMerchants(
      new AiReviewAnalyzer(),
      wideMerchants,
      wideProducts,
      wideReviews,
      new Map(wideMasters.map(m => [m.id, m.min_price]))
    ).map(s => [s.merchantId, s])
  );
  // m-seed's 4M listing is under 58% of the official 9M peer: price anomaly.
  assert.equal(full.get('m-seed')!.risk.price_anomaly_detected, true);

  // A PostgREST stand-in for the filters the scoped read uses. It embeds
  // `merchants(is_official)` like PostgREST, caps each response at `maxRows`
  // via keyset gt/order/limit, and records every read so an unfiltered one shows.
  const makeScopedClient = (
    tables: Record<string, ReadonlyArray<Record<string, unknown>>>,
    maxRows = 1000
  ) => {
    const reads: string[] = [];
    const writes: Array<{ id: string; patch: Record<string, unknown> }> = [];
    const query = (name: string) => {
      let rows = [...(tables[name] ?? [])];
      const filters: string[] = [];
      const builder = {
        select: (cols: string) => {
          if (cols.includes('merchants(is_official)')) {
            rows = rows.map(r => {
              const m = (tables.merchants ?? []).find(x => x.id === r.merchant_id);
              return { ...r, merchants: m ? { is_official: m.is_official } : null };
            });
          }
          return builder;
        },
        eq: (col: string, val: unknown) => {
          filters.push(`${col}=`);
          rows = rows.filter(r => r[col] === val);
          return builder;
        },
        in: (col: string, vals: unknown[]) => {
          assert.equal(vals.length <= 100, true, `${name}.${col} in() chunk of ${vals.length}`);
          filters.push(`${col} in`);
          rows = rows.filter(r => vals.includes(r[col]));
          return builder;
        },
        gt: (col: string, val: string) => {
          filters.push(`gt(${col})`);
          rows = rows.filter(r => String(r[col] ?? '') > val);
          return builder;
        },
        order: (col: string) => {
          rows.sort((a, b) => (String(a[col] ?? '') < String(b[col] ?? '') ? -1 : 1));
          return builder;
        },
        limit: (n: number) => {
          reads.push(`${name}[${filters.join(',')}]`);
          return Promise.resolve({ data: rows.slice(0, Math.min(n, maxRows)), error: null });
        },
        range: () => {
          throw new Error(`Unexpected OFFSET .range() call on ${name}`);
        },
        maybeSingle: () => {
          reads.push(`${name}[${filters.join(',')}]`);
          return Promise.resolve({ data: rows[0] ?? null, error: null });
        },
        update: (patch: Record<string, unknown>) => ({
          eq: (_col: string, id: string) => {
            writes.push({ id, patch });
            return Promise.resolve({ error: null });
          },
        }),
      };
      return builder;
    };
    return { client: { from: query } as never, reads, writes };
  };

  const scoped = makeScopedClient({
    merchants: wideMerchants as unknown as Array<Record<string, unknown>>,
    products: wideProducts as unknown as Array<Record<string, unknown>>,
    reviews: wideReviews as unknown as Array<Record<string, unknown>>,
    master_products: wideMasters,
  });

  for (const merchantId of ['m-seed', 'm-off', 'm-cheap', 'm-other']) {
    const one = await loadAndScoreMerchant(scoped.client, new AiReviewAnalyzer(), merchantId);
    assert.deepEqual(one, full.get(merchantId), `${merchantId}: scoped == full-table score`);
  }
  assert.equal(
    await loadAndScoreMerchant(scoped.client, new AiReviewAnalyzer(), 'm-none'),
    null,
    'a seller with only unanalyzed reviews is not scored'
  );
  assert.equal(
    scoped.reads.every(r => /\[.+\]/.test(r)),
    true,
    `every scoped read is filtered: ${scoped.reads.join(' ')}`
  );
  assert.equal(
    scoped.reads.some(r => r.startsWith('merchants[id in')),
    false,
    'peer official flags come embedded, not from a merchants read'
  );

  // Ingestion scores the seller-wide risk for its log and stores nothing, so
  // an ingest after an audit leaves the auditor's values as they are
  // (DOS/Rate#1341).
  const scored = await scoreSellerReviewRisk(scoped.client, new AiReviewAnalyzer(), 'm-seed');
  assert.equal(scored!.risk.risk_score, full.get('m-seed')!.risk.risk_score);
  assert.equal(scored!.risk.total_reviews, 6, 'all six analyzed reviews of both listings');
  assert.equal(await scoreSellerReviewRisk(scoped.client, new AiReviewAnalyzer(), 'm-none'), null);
  assert.equal(scoped.writes.length, 0, 'scoring a seller writes nothing');

  // A large seller: 230 listings over 120 clusters (several in() chunks), 6 reviews
  // per listing (1,380 reviews total -> multi-page keyset fetchByKey past 1,000 rows),
  // a peer without a merchant, and an official peer setting one cluster's floor (#1665).
  const bigMerchants: MerchantRow[] = [
    { id: 'm-big', platform: 'shopee', is_official: false, follower_count: 1200 },
    { id: 'm-mall', platform: 'shopee', is_official: true, follower_count: 0 },
  ];
  const bigProducts: ProductRow[] = [];
  const bigReviews: ReviewRow[] = [];
  const bigMasters: Array<{ id: string; min_price: number }> = [];
  for (let i = 0; i < 230; i += 1) {
    const cluster = `bc${String(i % 120).padStart(3, '0')}`;
    const id = `bp${String(i).padStart(3, '0')}`;
    bigProducts.push({ id, merchant_id: 'm-big', cluster_id: cluster, price_current: 3_000_000 });
    for (let k = 0; k < 6; k += 1) {
      const idx = String(i).padStart(3, '0');
      bigReviews.push(
        k % 2 === 0
          ? review(
              `br-${idx}-${k}`,
              id,
              i % 7 === 0 ? { verdict: 'fake', flag_category: 'seeding_fake' } : null
            )
          : review(
              `br-${idx}-${k}`,
              id,
              null,
              i % 5 === 0 ? 1 : 5,
              i % 5 === 0 ? 'Hàng lỗi' : 'Tốt'
            )
      );
    }
  }
  for (let c = 0; c < 120; c += 1) {
    const cluster = `bc${String(c).padStart(3, '0')}`;
    bigMasters.push({ id: cluster, min_price: 3_100_000 });
    bigProducts.push({
      id: `peer${String(c).padStart(3, '0')}`,
      merchant_id: c === 7 ? null : 'm-mall',
      cluster_id: cluster,
      price_current: c === 99 ? 9_000_000 : 3_200_000,
    });
  }
  const bigFull = scoreMerchants(
    new AiReviewAnalyzer(),
    bigMerchants,
    bigProducts,
    bigReviews,
    new Map(bigMasters.map(m => [m.id, m.min_price]))
  ).find(s => s.merchantId === 'm-big')!;
  // 3M against the official 9M peer of cluster bc099: price anomaly.
  assert.equal(bigFull.risk.price_anomaly_detected, true);
  assert.equal(bigFull.risk.total_reviews, 1380);
  const big = makeScopedClient(
    {
      merchants: bigMerchants as unknown as Array<Record<string, unknown>>,
      products: bigProducts as unknown as Array<Record<string, unknown>>,
      reviews: bigReviews as unknown as Array<Record<string, unknown>>,
      master_products: bigMasters,
    },
    37
  );
  assert.deepEqual(
    await loadAndScoreMerchant(big.client, new AiReviewAnalyzer(), 'm-big'),
    bigFull,
    'large seller: scoped == full-table score across chunks and keyset pages'
  );
  assert.ok(
    big.reads.some(r => r.includes('gt(id)')),
    'loadAndScoreMerchant paginates chunks via keyset gt(id) when max-rows < chunk rows'
  );
  // Also verify full-table backfill-review-risk keyset pagination across > 1,000 reviews (#1665)
  const bigBackfillTables: Record<string, unknown[]> = {
    merchants: bigMerchants,
    products: bigProducts,
    reviews: bigReviews,
    master_products: bigMasters,
  };
  const bigBackfillRes = await runReviewRiskBackfill(
    { from: (name: string) => table(bigBackfillTables[name] ?? []) } as never,
    {}
  );
  assert.equal(bigBackfillRes.scored, 1);
  assert.deepEqual(parseReviewRiskBackfillArgs([]), { apply: false });
  assert.deepEqual(parseReviewRiskBackfillArgs(['--apply']), { apply: true });
  assert.throws(() => parseReviewRiskBackfillArgs(['--unknown']), /Unknown CLI argument/);

  // The pipeline awaits the rescore for the product's seller after the
  // per-product analysis (comments stripped, so a commented-out call fails).
  const pipelineSrc = readFileSync(
    fileURLToPath(new URL('../shopee-to-supabase.ts', import.meta.url)),
    'utf8'
  )
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const persistAt = pipelineSrc.indexOf('.persistAnalysisToSupabase(');
  const rescoreCall =
    /await scoreSellerReviewRisk\(\s*this\.supabase,\s*this\.reviewAnalyzer,\s*merchantId\s*\)/g;
  rescoreCall.lastIndex = Math.max(persistAt, 0);
  const rescoreMatch = rescoreCall.exec(pipelineSrc);
  assert.equal(
    persistAt > 0 && rescoreMatch !== null && rescoreMatch.index > persistAt,
    true,
    'ingestion awaits the seller rescore after persistAnalysisToSupabase'
  );

  // No engine source writes the review risk the RS auditor owns (DOS/Rate#1341):
  // no update or upsert payload carries review_risk_score, review_risk_breakdown
  // or review_risk_updated_at, and no merchants.metadata write remains.
  const { readdirSync, statSync } = await import('node:fs');
  const srcRoot = fileURLToPath(new URL('../', import.meta.url));
  const engineFiles: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = `${dir}/${name}`;
      if (statSync(full).isDirectory()) {
        if (name !== '__tests__') walk(full);
      } else if (name.endsWith('.ts') && !name.startsWith('test-')) {
        engineFiles.push(full);
      }
    }
  };
  walk(srcRoot.replace(/[\\/]$/, ''));
  for (const file of engineFiles) {
    const src = readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    // Any object key review_risk_score / _breakdown / _updated_at (a type's
    // optional `review_risk_score?:` is not a write).
    assert.doesNotMatch(
      src,
      /\breview_risk_(?:score|breakdown|updated_at)\s*:/,
      `${file} writes the merchant review risk`
    );
    assert.doesNotMatch(
      src,
      /from\('merchants'\)[\s\S]{0,600}?\bmetadata\s*:/,
      `${file} writes merchants.metadata`
    );
  }
  assert.ok(engineFiles.length > 10, 'the scan saw the engine sources');

  // DOS/Rate#838: mapStoredReview vocabulary validation, follower_count ceiling, and mergeKeySpecs sanitization
  const badVocab = mapStoredReview({
    id: 'r-838',
    product_id: 'p-1',
    rating_star: -10,
    comment: 'Tốt',
    review_flags: { verdict: 'unknown_verdict', flag_category: 'unknown_category' },
  })!;
  assert.equal(badVocab.result.verdict, 'authentic');
  assert.equal(badVocab.result.flag_category, 'authentic');
  assert.equal(badVocab.raw.rating_star, 5);

  const overflowMerchants: MerchantRow[] = [
    {
      id: 'm-overflow',
      platform: 'shopee',
      is_official: false,
      follower_count: 999_999_999,
      review_risk_score: 0,
    },
  ];
  const overflowScores = scoreMerchants(
    new AiReviewAnalyzer(),
    overflowMerchants,
    [{ id: 'p-ov', merchant_id: 'm-overflow', cluster_id: 'c1', price_current: 10_000_000 }],
    [review('r-ov', 'p-ov', { verdict: 'authentic', flag_category: 'authentic' })],
    new Map()
  );
  assert.equal(
    overflowScores[0]?.risk.risk_score,
    15,
    'scoreMerchants must ignore overflowed follower_count > 100M rather than granting the 50k+ follower discount'
  );

  const mergedSpecs = mergeKeySpecs(
    {
      screen: '  6.9"\u0007 OLED  ',
      price_spread_audit: {
        verdict: '  tight_market_consensus  ',
        spread_vnd: Number.NaN,
        platform_count: 3,
      },
    },
    {
      chip: 'A'.repeat(600),
      ram: '   ',
    }
  );
  assert.equal(mergedSpecs.screen, '6.9" OLED');
  assert.equal((mergedSpecs.chip as string).length, 500);
  assert.equal('ram' in mergedSpecs, false);
  assert.deepEqual(mergedSpecs.price_spread_audit, {
    verdict: 'tight_market_consensus',
    platform_count: 3,
  });

  // DOS/Rate#840: computeRetryDelayMs bounds, redactSensitiveString & sanitizeLogMeta hardening, and mergeKeySpecs key safety
  assert.equal(
    Number.isInteger(computeRetryDelayMs(Number.NaN, Number.NaN, Number.NaN, () => Number.NaN)),
    true,
    'computeRetryDelayMs must return a finite integer when inputs are NaN'
  );
  assert.equal(
    computeRetryDelayMs(0, 400, 400, () => 1.0),
    400,
    'computeRetryDelayMs must never exceed maxDelayMs when randomFn returns 1.0'
  );

  const fakeGeminiToken = `AIza${'x'.repeat(24)}`;
  const fakeGhToken = `ghp_${'y'.repeat(24)}`;
  const redacted = redactSensitiveString(
    `GET https://api.example.com/v1?api_key=${'s'.repeat(12)}&token=${'t'.repeat(12)} ${fakeGeminiToken} ${fakeGhToken}`
  );
  assert.equal(redacted.includes('s'.repeat(12)), false);
  assert.equal(redacted.includes('t'.repeat(12)), false);
  assert.equal(redacted.includes(fakeGeminiToken), false);
  assert.equal(redacted.includes(fakeGhToken), false);

  const circularObj: Record<string, unknown> = {
    ok: 'fine',
    nanVal: Number.NaN,
    apiKey: 'secret-val',
  };
  circularObj.self = circularObj;
  const sharedChild = { status: 'active' };
  circularObj.firstRef = sharedChild;
  circularObj.secondRef = sharedChild;
  circularObj.d1 = {
    d2: {
      d3: {
        d4: {
          leafNote: `Bearer ${'z'.repeat(24)}`,
          tooDeepObj: { nope: true },
        },
      },
    },
  };
  const sanitizedMeta = sanitizeLogMeta(circularObj) as Record<string, unknown>;
  assert.equal(sanitizedMeta.ok, 'fine');
  assert.equal(sanitizedMeta.nanVal, null);
  assert.equal(sanitizedMeta.apiKey, '[REDACTED]');
  assert.equal(sanitizedMeta.self, '[Circular]');
  assert.deepEqual(sanitizedMeta.firstRef, { status: 'active' });
  assert.deepEqual(
    sanitizedMeta.secondRef,
    { status: 'active' },
    'Shared non-circular DAG object references must not be marked [Circular]'
  );
  const d4Out = (
    ((sanitizedMeta.d1 as Record<string, unknown>).d2 as Record<string, unknown>).d3 as Record<
      string,
      unknown
    >
  ).d4 as Record<string, unknown>;
  assert.equal(d4Out.leafNote, 'Bearer [REDACTED]');
  assert.equal(d4Out.tooDeepObj, '[MaxDepth]');

  const boundaryStraddle = `${'a'.repeat(7990)} http://admin:${'p'.repeat(16)}@proxy.example.com`;
  const redactedBoundary = redactSensitiveString(boundaryStraddle);
  assert.equal(redactedBoundary.includes('p'.repeat(16)), false);
  assert.equal(redactedBoundary.length <= 8000, true);

  const keyBoundedSpecs = mergeKeySpecs(
    {
      ['  display   type  ']: 'LTPO OLED',
      ['constructor']: 'polluted',
      ['K'.repeat(120)]: 'too-long-key',
    },
    {
      nested: {
        ['prototype']: 'blocked',
        ['  refresh   rate  ']: '120Hz',
      },
    }
  );
  assert.equal(keyBoundedSpecs['display type'], 'LTPO OLED');
  assert.equal(Object.hasOwn(keyBoundedSpecs, 'constructor'), false);
  assert.equal(Object.hasOwn(keyBoundedSpecs, 'K'.repeat(120)), false);
  assert.deepEqual(keyBoundedSpecs.nested, { 'refresh rate': '120Hz' });

  // DOS/Rate#862: resolveClusterPeerFloorPrice, merchant-review-risk, and Arena/Entity URL bounds
  assert.equal(
    resolveClusterPeerFloorPrice(null as unknown as never[], 'p-1', 25_000_000),
    25_000_000,
    'Non-array peerRows falls back to fallbackMasterMinPrice instead of throwing'
  );
  assert.equal(
    resolveClusterPeerFloorPrice(
      [
        null as unknown as never,
        { id: '  p-self  ', price_current: 15_000_000, merchants: { is_official: true } },
        { id: 'p-bool', price_current: true, merchants: { is_official: true } },
        { id: 'p-peer', price_current: 28_990_000, merchants: { is_official: false } },
      ],
      'p-self',
      true as unknown as number
    ),
    28_990_000,
    'Self-exclusion trims IDs and boolean prices/fallbacks are rejected'
  );
  assert.equal(MAX_CLUSTER_PEER_ROWS, 2_000_000);

  assert.equal(toValidPrice(true), 0, 'toValidPrice rejects boolean true');
  assert.equal(mapStoredReview(null as unknown as ReviewRow), null);
  assert.equal(mapStoredReview({ ...review('   ', 'p', null) }), null);
  assert.equal(
    mapStoredReview({
      ...review('  r-trim  ', 'p', null),
      rating_star: true as unknown as number,
    })?.raw.rating_star,
    5,
    'boolean rating_star falls back to 5 instead of coercing true -> 1'
  );

  const boundedScoreMerchants = scoreMerchants(
    new AiReviewAnalyzer(),
    [
      {
        id: 'm-prev-bad',
        platform: 'shopee',
        is_official: false,
        follower_count: true as unknown as number,
        review_risk_score: 999,
      },
    ],
    [{ id: 'p-prev', merchant_id: 'm-prev-bad', cluster_id: 'c1', price_current: 10_000_000 }],
    [review('r-prev', 'p-prev', { verdict: 'authentic', flag_category: 'authentic' })],
    new Map()
  );
  assert.equal(
    boundedScoreMerchants[0]?.previousScore,
    null,
    'Out-of-range previousScore > 100 is normalized to null'
  );

  assert.deepEqual(uniqueIds(['  m-2  ', '', '   ', 'm-1\u0000bad', 'm-1', 'm-2']), ['m-1', 'm-2']);
  assert.equal(await loadAndScoreMerchant(scoped.client, new AiReviewAnalyzer(), '   '), null);
  assert.equal(await scoreSellerReviewRisk(scoped.client, new AiReviewAnalyzer(), '   '), null);

  assert.equal(sanitizeHttpUrl('https://user:pass@example.com/a.jpg'), null);
  const cappedImgs = sanitizeHttpUrlList(
    Array.from({ length: 70 }, (_, i) => `https://cdn.example.com/img-${i}.jpg`)
  );
  assert.equal(cappedImgs.length, MAX_ENTITY_IMAGES);

  const parsedArenaCreds = parseGsmArenaHtmlToSpecs('<h1 data-spec="modelname">Test Phone</h1>', {
    gsmarenaUrl: 'https://user:pass@www.gsmarena.com/test-1.php',
    phonearenaUrl: 'https://admin:secret@www.phonearena.com/phones/Test_id1',
  });
  assert.equal(parsedArenaCreds.gsmarenaUrl, undefined);
  assert.equal(parsedArenaCreds.phonearenaUrl, undefined);
  assert.deepEqual(extractGsmArenaDataSpecs(null as unknown as string), {});
  assert.deepEqual(parseGsmArenaBrandCatalogHtml(null as unknown as string), []);
  assert.deepEqual(parsePhoneArenaCatalogHtml(null as unknown as string), []);
  assert.equal(MAX_ARENA_CATALOG_ITEMS, 500);

  // DOS/Rate#910: loadAndScore trims master_products.id & skips nullish master rows, and runReviewRiskBackfill tolerates nullish options
  const tablesWithUntrimmedMaster: Record<string, unknown[]> = {
    merchants: [
      {
        id: 'm-cheap',
        platform: 'lazada',
        is_official: false,
        follower_count: 0,
        review_risk_score: 20,
      },
    ],
    products: [
      { id: 'p-cheap', merchant_id: 'm-cheap', cluster_id: 'c1', price_current: 9_000_000 },
    ],
    reviews: [
      review('c1', 'p-cheap', {
        verdict: 'authentic',
        flag_category: 'authentic',
        include_in_rating: true,
      }),
    ],
    master_products: [null, { id: '  c1\u0000  ', min_price: 29_000_000 }],
  };
  const untrimmedMasterClient = {
    from: (name: string) => table(tablesWithUntrimmedMaster[name] ?? []),
  } as never;
  const nullOptsRes = await runReviewRiskBackfill(untrimmedMasterClient, undefined as never);
  assert.equal(nullOptsRes.apply, false);
  assert.equal(nullOptsRes.scored, 1);
  assert.equal(
    nullOptsRes.changed,
    1,
    'Master min_price keyed by trimmed c1 detects price anomaly (score 60 != previousScore 20)'
  );

  // DOS/Rate#912: EntityMatcher, AiSpecEnricher, ShopeeToSupabase & MerchantReviewRisk bounds
  const { EntityMatcher } = await import('../entity-matcher.js');
  const { AiSpecEnricher } = await import('../ai-spec-enricher.js');
  const { hasPopulatedSpecificationGroups, normalizeScrapedProductPrices } =
    await import('../shopee-to-supabase.js');
  const enricher912 = new AiSpecEnricher(null as unknown as never);
  assert.equal(enricher912.getProviderInfo().provider.length > 0, true);
  const enricherBool912 = new AiSpecEnricher({
    timeoutMs: true as unknown as number,
    temperature: true as unknown as number,
  });
  assert.equal(await enricherBool912.fetchSpecsFromAi(null as unknown as never), null);
  assert.equal(
    await enricherBool912.fetchSpecsFromAi({
      brand: '  \u0000  ',
      model: 'S25',
      storageGb: 256,
      ramGb: 12,
    }),
    null
  );
  await assert.rejects(
    () => enricherBool912.enrichCandidate(null as unknown as never),
    /candidate must be a non-null object/
  );

  const matcher912 = new EntityMatcher({} as never, enricher912);
  await assert.rejects(
    () => matcher912.resolveOrCreateMasterProduct(null as unknown as never),
    /candidate must be a non-null object/
  );
  await assert.rejects(
    () =>
      matcher912.resolveOrCreateMasterProduct({
        model_key: '  \u0000  ',
      } as never),
    /candidate\.model_key must be a non-empty string/
  );
  await assert.rejects(
    () => matcher912.enrichMasterProductById('  \u0000  '),
    /masterId must be a non-empty string/
  );

  assert.equal(
    hasPopulatedSpecificationGroups({
      display: { type: '\u0000\t\n ' },
    }),
    false
  );
  assert.equal(
    hasPopulatedSpecificationGroups({
      cellular: { has_5g: true },
    }),
    true
  );
  assert.throws(
    () => normalizeScrapedProductPrices(null as unknown as never),
    /requires a non-null product object/
  );

  // DOS/Rate#914: RATE_API_V1_ENDPOINTS, scopeSupabaseToRate, resolveClusterPeerFloorPrice & platformReviewIdFor bounds
  const { RATE_API_V1_ENDPOINTS } = await import('@repo/shared-data');
  const { scopeSupabaseToRate } = await import('../types.js');
  const { platformReviewIdFor } = await import('../shopee-to-supabase.js');

  assert.equal(
    RATE_API_V1_ENDPOINTS.PRODUCT_DETAIL('  iphone-16-pro\u0000  '),
    '/api/v1/rate/products/iphone-16-pro'
  );
  assert.equal(
    RATE_API_V1_ENDPOINTS.MERCHANT_DETAIL('  m-123\u0000  '),
    '/api/v1/rate/merchants/m-123'
  );
  assert.equal(RATE_API_V1_ENDPOINTS.REVIEW_VOTE('  rev-1\u0000  '), '/api/reviews/rev-1/vote');

  assert.throws(
    () => scopeSupabaseToRate(null as unknown as never),
    /requires a valid SupabaseClient/
  );
  assert.throws(
    () => scopeSupabaseToRate({} as unknown as never),
    /requires a valid SupabaseClient/
  );

  assert.equal(
    resolveClusterPeerFloorPrice(
      [
        { id: '  p-self\u0000  ', price_current: 5_000_000, merchants: { is_official: true } },
        { id: 'p-peer', price_current: 20_000_000, merchants: { is_official: true } },
      ],
      'p-self'
    ),
    20_000_000
  );

  const fallbackRevHash = platformReviewIdFor({
    reviewId: '  \u0000  ',
    author: 'Alice',
    ratingStar: true as unknown as number,
    comment: 'Great phone',
    images: [],
  });
  assert.equal(
    fallbackRevHash,
    platformReviewIdFor({
      reviewId: '',
      author: 'Alice',
      ratingStar: undefined as unknown as number,
      comment: 'Great phone',
      images: [],
    })
  );

  // DOS/Rate#916: ScrapedProductSchema, ScrapedReviewSchema, and SortSchema bounds
  const {
    KeySpecsSchema,
    ListingFilterSchema,
    ListingSchema,
    MasterProductSchema,
    ProductSpecificationsSchema,
    ReviewReactionSchema,
    ReviewSchema,
    ScrapedProductSchema,
    ScrapedReviewSchema,
    SortSchema,
    UserAuthResponseSchema,
    UserLoginSchema,
  } = await import('@repo/shared-data');
  assert.equal(SortSchema.safeParse({ field: '   ', order: 'asc' }).success, false);
  assert.equal(SortSchema.safeParse({ field: 'a'.repeat(65), order: 'desc' }).success, false);
  assert.equal(SortSchema.safeParse({ field: 'price_min', order: 'asc' }).success, true);

  assert.equal(
    ScrapedReviewSchema.safeParse({
      reviewId: 'r-1',
      author: 'Alice',
      ratingStar: 5,
      comment: 'x'.repeat(10_001),
      images: [],
    }).success,
    false
  );
  assert.equal(
    ScrapedProductSchema.safeParse({
      itemId: '123',
      shopId: '456',
      url: 'https://shopee.vn/item-i.456.123',
      title: 'x'.repeat(1001),
      priceMin: 25_000_000,
      priceMax: 25_000_000,
      shop: { shopId: '456', name: 'Shop', isMall: true },
    }).success,
    false
  );

  // DOS/Rate#918: User, Listing, Review, KeySpecs, and MasterProduct bounds
  assert.equal(UserLoginSchema.safeParse({ identifier: '   ', password: 'secret' }).success, false);
  assert.equal(UserLoginSchema.safeParse({ identifier: 'alice', password: '' }).success, false);
  assert.equal(
    UserAuthResponseSchema.safeParse({
      jwt: '',
      user: {
        id: '018f1234-5678-7abc-9def-0123456789ab',
        username: 'alice',
        email: 'alice@example.com',
        role: 'user',
        isActive: true,
        emailConfirmed: true,
        createdAt: '2026-10-24T00:00:00.000Z',
        updatedAt: '2026-10-24T00:00:00.000Z',
      },
    }).success,
    false
  );
  assert.equal(ListingFilterSchema.safeParse({ search: 's'.repeat(201) }).success, false);
  assert.equal(ListingSchema.shape.tags.safeParse(['t'.repeat(65)]).success, false);
  assert.equal(ReviewSchema.shape.pros.safeParse(['p'.repeat(301)]).success, false);
  assert.equal(
    ReviewReactionSchema.safeParse({
      reviewId: '018f1234-5678-7abc-9def-0123456789ab',
      userId: '018f1234-5678-7abc-9def-0123456789ac',
      type: 'report',
      reason: 'r'.repeat(1001),
    }).success,
    false
  );
  assert.equal(KeySpecsSchema.safeParse({ screen: 's'.repeat(201) }).success, false);
  assert.equal(
    MasterProductSchema.safeParse({
      id: '018f1234-5678-7abc-9def-0123456789ab',
      brand: 'b'.repeat(121),
      model: 'iPhone 16',
      model_key: 'apple_iphone_16',
      name: 'Apple iPhone 16',
      slug: 'apple-iphone-16',
    }).success,
    false
  );

  // DOS/Rate#920: ProductSpecificationsSchema 10-field-groups bounds
  assert.equal(
    ProductSpecificationsSchema.safeParse({
      category_slug: 'c'.repeat(65),
    }).success,
    false
  );
  assert.equal(
    ProductSpecificationsSchema.safeParse({
      hardware: { chipset: 'x'.repeat(501) },
    }).success,
    false
  );
  assert.equal(
    ProductSpecificationsSchema.safeParse({
      design: { colors: ['c'.repeat(81)] },
    }).success,
    false
  );
  const { sanitizeSpecifications } = await import('../ai-spec-enricher.js');
  const sanitizedSpecs = sanitizeSpecifications({
    category_slug: 's'.repeat(70),
    design: { colors: ['c'.repeat(95)] },
  });
  assert.equal(sanitizedSpecs.category_slug?.length, 64);
  assert.equal(sanitizedSpecs.design?.colors?.[0]?.length, 80);

  // DOS/Rate#922: EntityMatcher & ShopeeIngestionPipeline bounds
  const clampedProduct = normalizeScrapedProductPrices({
    platform: 'shopee',
    itemId: '1',
    shopId: '2',
    url: 'https://shopee.vn/product/2/1',
    title: 'Apple iPhone 16 128GB',
    priceMin: 20_000_000,
    priceMax: 20_000_000,
    currency: 'VND',
    historicalSold: 9_999_999_999,
    ratingStar: 9.5,
    ratingCount: -10,
    images: [],
    models: [],
    attributes: [],
    shop: { shopId: '2', name: 'Shop', isMall: true },
    reviews: [],
  });
  assert.equal(clampedProduct.historicalSold, 1_000_000_000);
  assert.equal(clampedProduct.ratingStar, 0);
  assert.equal(clampedProduct.ratingCount, 0);

  // DOS/Rate#924: AiReviewAnalyzer & AiSpecEnricher bounds and persistence guards
  const { AiReviewBatchItemSchema, AiReviewBatchResponseSchema, merchantRiskBreakdown } =
    await import('../ai-review-analyzer.js');

  const enricherWithProtoProvider = new AiSpecEnricher({
    provider: 'toString' as unknown as 'openai',
    model: '   \u0007   ',
    apiKey: '  sk-test\u0000\u001f  ',
  });
  assert.equal(enricherWithProtoProvider.getProviderInfo().provider, 'openai');
  assert.equal(enricherWithProtoProvider.getProviderInfo().model, 'gpt-4o-mini');
  assert.equal(enricherWithProtoProvider.isConfigured(), true);

  const analyzerWithProtoProvider = new AiReviewAnalyzer({
    provider: 'constructor' as unknown as 'openai',
    model: '   \u0007   ',
    apiKey: '  sk-test\u0000  ',
  });
  assert.equal(analyzerWithProtoProvider.isConfigured(), true);

  assert.equal(
    AiReviewBatchItemSchema.safeParse({
      review_id: 'r'.repeat(129),
      flag_category: 'authentic',
      verdict: 'authentic',
      fake_probability: 0.1,
      reason: 'ok',
    }).success,
    false
  );
  assert.equal(
    AiReviewBatchResponseSchema.safeParse({
      reviews: [],
      pros: ['p'.repeat(201)],
      cons: [],
      ai_summary: 'ok',
    }).success,
    false
  );

  const breakdown = merchantRiskBreakdown({
    risk_score: 50,
    trust_score: 150,
    risk_level: 'invalid' as unknown as 'low',
    seeding_ratio: 5,
    coin_spam_ratio: -1,
    sabotage_ratio: Number.NaN,
    total_reviews: -10,
    authentic_count: 2_000_000_000,
    coin_spam_count: 1.9,
    seeding_fake_count: 0,
    sabotage_or_bombing_count: 0,
    suspicious_ratio_pct: 999,
    price_anomaly_detected: 1 as unknown as boolean,
    reasons: ['ok\u0000reason', '', 'r'.repeat(500)],
  });
  assert.equal(breakdown.risk_level, 'low');
  assert.equal(breakdown.trust_score, 100);
  assert.equal(breakdown.seeding_ratio, 1);
  assert.equal(breakdown.coin_spam_ratio, 0);
  assert.equal(breakdown.total_reviews, 0);
  assert.equal(breakdown.authentic_count, 1_000_000_000);
  assert.equal(breakdown.suspicious_ratio_pct, 100);
  assert.equal(breakdown.reasons.length, 2);
  assert.equal(breakdown.reasons[0], 'ok reason');
  assert.equal(breakdown.reasons[1].length, 400);

  await assert.rejects(
    () =>
      analyzerWithProtoProvider.castReviewVote({} as never, {
        reviewId: 'bad\u0000id',
        voterId: 'user-1',
        vote: 'up',
      }),
    /reviewId and voterId must be non-empty strings/
  );
  await assert.rejects(
    () =>
      analyzerWithProtoProvider.persistAnalysisToSupabase({} as never, {
        productId: 'bad\u0000prod',
        reviews: [],
      }),
    /productId must be a valid non-empty string/
  );

  // DOS/Rate#926: ProductNormalizer & ArenaSpecSyncer input and output bounds
  const { ProductNormalizer: ProductNormalizer926 } = await import('../product-normalizer.js');

  const normalizer926 = new ProductNormalizer926();
  const normalizedNullish = normalizer926.normalize(null as unknown as never);
  assert.equal(normalizedNullish.brand, 'Khác');
  assert.equal(normalizedNullish.slug, 'khac');

  const normalizedLongToken = normalizer926.normalize({
    itemId: '1',
    shopId: '2',
    title: `Xiaomi\u0000 ${'X'.repeat(300)} - 256GB`,
    price: 10_000_000,
    priceMin: 10_000_000,
    priceMax: 10_000_000,
    currency: 'VND',
    url: 'https://shopee.vn/item-i.2.1',
  } as never);
  assert.ok(normalizedLongToken.model.length <= 120);
  assert.ok(!normalizedLongToken.slug.startsWith('-') && !normalizedLongToken.slug.endsWith('-'));
  assert.ok(!normalizedLongToken.model.includes('\u0000'));

  const arenaParsed = parseGsmArenaHtmlToSpecs(
    `<h1 data-spec="modelname">Samsung<br/>Galaxy ${'S'.repeat(300)}</h1>
     <td data-spec="announced">2026<br/>January ${'A'.repeat(600)}</td>
     <td data-spec="status">Available<br/>Now</td>`
  );
  assert.ok(!arenaParsed.modelName.includes('\n'));
  assert.ok(arenaParsed.modelName.length <= 200);
  assert.ok(arenaParsed.model.length <= 160);
  assert.ok(!arenaParsed.announced?.includes('\n'));
  assert.ok((arenaParsed.announced?.length ?? 0) <= 500);
  assert.equal(arenaParsed.status, 'Available Now');

  const gsmCatalog = parseGsmArenaBrandCatalogHtml(
    `<ul><li><a href="samsung_s26-1.php"><span>Galaxy<br/>${'U'.repeat(250)}</span></a></li></ul>`,
    '  Samsung\u0000  '
  );
  assert.equal(gsmCatalog.length, 1);
  assert.ok(!gsmCatalog[0]!.name.includes('\n'));
  assert.ok(!gsmCatalog[0]!.name.includes('\u0000'));
  assert.ok(gsmCatalog[0]!.name.length <= 200);

  const paCatalog = parsePhoneArenaCatalogHtml(
    `<a href="/phones/Samsung-Galaxy-S26_id1">Galaxy<br/>${'Z'.repeat(250)}</a>`
  );
  assert.equal(paCatalog.length, 1);
  assert.ok(!paCatalog[0]!.name.includes('\n'));
  assert.ok(paCatalog[0]!.name.length <= 200);

  // DOS/Rate#928: merchant-review-risk ID normalization & comment sanitization
  assert.equal(mapStoredReview(review('bad\u0000id', 'p-1', { verdict: 'authentic' })), null);
  assert.equal(mapStoredReview(review('r'.repeat(130), 'p-1', { verdict: 'authentic' })), null);
  const mapped928 = mapStoredReview(
    review('  rev-928  ', 'p-1', { verdict: 'authentic' }, 5, 'Good\u0000phone\u0007\nYes')
  );
  assert.equal(mapped928?.result.review_id, 'rev-928');
  assert.equal(mapped928?.raw.id, 'rev-928');
  assert.equal(mapped928?.raw.comment, 'Good phone \nYes');

  const scores928 = scoreMerchants(
    new AiReviewAnalyzer(),
    [
      {
        id: '  merch-928  ',
        platform: '  shopee\u0007 ',
        is_official: false,
        follower_count: 100,
      },
      {
        id: 'bad\u0000merch',
        platform: 'shopee',
        is_official: false,
        follower_count: 100,
      },
    ],
    [
      {
        id: '  prod-928  ',
        merchant_id: 'merch-928',
        cluster_id: '  clus-928  ',
        price_current: 20_000_000,
      },
    ],
    [review('  rev-928-1  ', 'prod-928', { verdict: 'authentic' }, 5, 'Pin khoe\u0000')],
    new Map([['clus-928', 20_000_000]])
  );
  assert.equal(scores928.length, 1);
  assert.equal(scores928[0]?.merchantId, 'merch-928');

  // DOS/Rate#930: EntityMatcher fuzzy master_id bounds & ShopeeIngestionPipeline init/review guards
  const { EntityMatcher: EntityMatcher930 } = await import('../entity-matcher.js');
  const { ShopeeIngestionPipeline: ShopeeIngestionPipeline930 } =
    await import('../shopee-to-supabase.js');

  const matcher930 = new EntityMatcher930({
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: null, error: null }),
        }),
      }),
    }),
    rpc: async () => ({
      data: [
        { master_id: 'bad\u0000master', similarity: 0.99, name: 'Bad' },
        { master_id: 'm'.repeat(130), similarity: 0.99, name: 'TooLong' },
        { master_id: '  good-master-930  ', similarity: 0.85, name: 'Good Master' },
      ],
      error: null,
    }),
  } as never);
  const resolved930 = await matcher930.resolveOrCreateMasterProduct({
    brand: 'Samsung',
    model: 'Galaxy S24 Ultra',
    variant_name: '256GB',
    model_key: 'samsung:galaxy-s24-ultra:256gb',
    name: 'Samsung Galaxy S24 Ultra 256GB',
    slug: 'samsung-galaxy-s24-ultra-256gb',
    description: '',
    ram_gb: 12,
    storage_gb: 256,
    screen_size_inch: 6.8,
    battery_mah: 5000,
    has_5g: true,
    specifications: {},
    key_specs: {},
    images: [],
    colors: [],
    category_slug: 'smartphones',
    is_benchmark_enriched: true,
    needs_review: false,
  });
  assert.equal(resolved930.masterId, 'good-master-930');
  assert.equal(resolved930.isNew, false);

  const pipeline930 = new ShopeeIngestionPipeline930({
    supabaseClient: {
      from: (table: string) => {
        if (table === 'categories') {
          return {
            select: async () => ({
              data: [
                null,
                { id: 'bad\u0000cat', slug: 'smartphones' },
                { id: '  cat-smartphones-930  ', slug: '  smartphones\u0007 ' },
              ],
              error: null,
            }),
          };
        }
        throw new Error(`Unexpected table: ${table}`);
      },
    } as never,
  });
  await pipeline930.init();

  // DOS/Rate#932: cluster-peer-floor ID bounds, backfill master IDs & logger BigInt/proto serialization
  const { resolveClusterPeerFloorPrice: resolveClusterPeerFloorPrice932 } =
    await import('../cluster-peer-floor.js');
  const { computeImporterAlgorithmMetadata: computeImporterAlgorithmMetadata932 } =
    await import('../logger.js');

  assert.equal(
    resolveClusterPeerFloorPrice932(
      [
        { id: '  prod-self\u0007 ', price_current: 16_000_000, merchants: { is_official: true } },
        { id: 'prod-peer', price_current: 24_000_000, merchants: { is_official: true } },
      ],
      '  prod-self\u0000 '
    ),
    24_000_000
  );
  assert.equal(
    resolveClusterPeerFloorPrice932(
      [{ id: Number.NaN, price_current: 15_000_000, merchants: { is_official: true } }],
      'NaN'
    ),
    15_000_000
  );

  const metaWithBigInt = computeImporterAlgorithmMetadata932('test-algo', '1.0.0', {
    big: 9007199254740993n,
    badNum: Number.NaN,
    ['__proto__']: { polluted: true },
  });
  assert.equal(metaWithBigInt.algo, 'test-algo');
  assert.equal(metaWithBigInt.version, '1.0.0');
  assert.equal(metaWithBigInt.paramsHash.length, 12);

  console.log('✅ Review risk backfill suite passed');
}

run().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
