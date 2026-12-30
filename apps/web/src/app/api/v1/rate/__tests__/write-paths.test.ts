/**
 * Behaviour tests for the public write endpoints (issue #155):
 * POST /api/v1/rate/reviews and POST /api/v1/rate/watchlist must act as the
 * signed-in user, never as service_role, and must report failures honestly.
 *
 * The route handlers run for real; only the network is stubbed, so the test sees
 * exactly which Supabase endpoints are called and with which credentials.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const SUPABASE_URL = 'https://stub.supabase.test';
const ANON_KEY = 'anon-test-key';
const SERVICE_KEY = 'service-role-test-key';
const GOOD_TOKEN = 'good-user-token';
const VOTER_TOKEN = 'eligible-voter-token';
// An eligible voter whose stored vote is already "up" (DOS/Rate#1306).
const SAME_VOTE_TOKEN = 'same-vote-token';
// What the stubbed PostgREST answers a VOTER_TOKEN vote with (code 42501).
let voteRejectionMessage =
  'review_votes: account is not eligible to vote on reviews';
// Its SQLSTATE: 42501 (eligibility), or 54000 (the hourly vote limit).
let voteRejectionCode = '42501';
// A JWT-shaped access token for the cookie session (supabase-js reads its exp).
const b64url = (o: unknown) =>
  Buffer.from(JSON.stringify(o)).toString('base64url');
const COOKIE_JWT = [
  b64url({ alg: 'HS256', typ: 'JWT' }),
  b64url({
    sub: '11111111-2222-4333-8444-555555555555',
    role: 'authenticated',
    email: 'owner@rate.test',
    exp: Math.floor(Date.now() / 1000) + 3600,
  }),
  'test-signature',
].join('.');
const USER = {
  id: '11111111-2222-4333-8444-555555555555',
  email: 'owner@rate.test',
};
const MASTER_ID = '99999999-8888-4777-8666-555555555555';
const DRAFT_MASTER_ID = '99999999-8888-4777-8666-444444444444';
// A published product with no category row (DOS/Rate#1544).
const NO_CATEGORY_MASTER_ID = '99999999-8888-4777-8666-333333333333';
const HIDE_FAKE_MASTER_ID = '99999999-8888-4777-8666-222222222222';
const HIDE_FAKE_SLUG = 'samsung-galaxy-s25-256gb';
const HIDE_FAKE_LISTING_ID = '88888888-7777-4666-8555-111111111111';
const PHONES_CATEGORY_ID = '77777777-8888-4777-8666-555555555555';
const DEV_ORG_CATEGORY_ID = '77777777-8888-4777-8666-208220822082';
const DEV_ORG_MASTER_ID = '99999999-8888-4777-8666-208220822082';
const DEV_ORG_ITEM_ID = '55555555-8888-4777-8666-208220822082';

const HIDE_FAKE_REVIEW_ROWS = [
  {
    id: 'rev-authentic-good',
    author_name: 'Buyer 1',
    rating_star: 5,
    comment: 'Máy dùng ổn định, pin khỏe cả ngày.',
    created_at: '2026-11-16T14:00:00Z',
    reviewer_type: 'user',
    helpfulness_weight: 1.2,
    review_flags: {
      verdict: 'authentic',
      flag_category: 'authentic',
      include_in_rating: true,
    },
  },
  {
    id: 'rev-pending-null-flag',
    author_name: 'Community 1',
    rating_star: 4,
    comment: 'Đánh giá mới gửi đang chờ phân tích.',
    created_at: '2026-11-16T13:00:00Z',
    reviewer_type: 'user',
    helpfulness_weight: 0,
    review_flags: {
      verdict: 'unanalyzed',
      flag_category: null,
      include_in_rating: false,
    },
  },
  {
    id: 'rev-pending-authentic-flag',
    author_name: 'Community 2',
    rating_star: 4,
    comment: 'Đánh giá cộng đồng chưa phân tích.',
    created_at: '2026-11-16T12:00:00Z',
    reviewer_type: 'user',
    helpfulness_weight: 0,
    review_flags: {
      verdict: 'unanalyzed',
      flag_category: 'authentic',
      include_in_rating: false,
    },
  },
  {
    id: 'rev-unflagged-marketplace',
    author_name: 'Shopee Buyer',
    rating_star: 5,
    comment: 'Màn hình sáng rõ, giao hàng đúng hẹn.',
    created_at: '2026-11-16T11:00:00Z',
    reviewer_type: 'user',
    helpfulness_weight: 1,
    review_flags: null,
  },
  {
    id: 'rev-sabotage-suspicious',
    author_name: 'Saboteur 1',
    rating_star: 1,
    comment: 'Hàng giả lừa đảo đừng mua shop này.',
    created_at: '2026-11-16T10:00:00Z',
    reviewer_type: 'user',
    helpfulness_weight: 1,
    review_flags: {
      verdict: 'suspicious',
      flag_category: 'competitor_sabotage',
      include_in_rating: true,
    },
  },
  {
    id: 'rev-sabotage-null-verdict',
    author_name: 'Saboteur 2',
    rating_star: 1,
    comment: 'Phá hoại shop đối thủ.',
    created_at: '2026-11-16T09:00:00Z',
    reviewer_type: 'user',
    helpfulness_weight: 1,
    review_flags: {
      verdict: null,
      flag_category: 'competitor_sabotage',
      include_in_rating: true,
    },
  },
  {
    id: 'rev-bombing-suspicious',
    author_name: 'Bomber 1',
    rating_star: 1,
    comment: 'Spam 1 sao hàng loạt.',
    created_at: '2026-11-16T08:00:00Z',
    reviewer_type: 'user',
    helpfulness_weight: 1,
    review_flags: {
      verdict: 'suspicious',
      flag_category: 'review_bombing',
      include_in_rating: true,
    },
  },
  {
    id: 'rev-bombing-null-verdict',
    author_name: 'Bomber 2',
    rating_star: 1,
    comment: 'Đánh sập điểm sản phẩm.',
    created_at: '2026-11-16T07:00:00Z',
    reviewer_type: 'user',
    helpfulness_weight: 1,
    review_flags: {
      verdict: null,
      flag_category: 'review_bombing',
      include_in_rating: true,
    },
  },
  {
    id: 'rev-seeding-fake',
    author_name: 'Seeder',
    rating_star: 5,
    comment: 'Sản phẩm tuyệt vời nhất thế giới mua ngay.',
    created_at: '2026-11-16T06:00:00Z',
    reviewer_type: 'user',
    helpfulness_weight: 0,
    review_flags: {
      verdict: 'suspicious',
      flag_category: 'seeding_fake',
      include_in_rating: false,
    },
  },
  {
    id: 'rev-coin-spam',
    author_name: 'Coin Hunter',
    rating_star: 5,
    comment: 'Hình ảnh chỉ mang tính chất nhận xu.',
    created_at: '2026-11-16T05:00:00Z',
    reviewer_type: 'user',
    helpfulness_weight: 0,
    review_flags: {
      verdict: 'suspicious',
      flag_category: 'low_value_coin_spam',
      include_in_rating: false,
    },
  },
  {
    id: 'rev-verdict-fake',
    author_name: 'Fake Verdict',
    rating_star: 5,
    comment: 'Đánh giá ảo đã gắn verdict fake.',
    created_at: '2026-11-16T04:00:00Z',
    reviewer_type: 'user',
    helpfulness_weight: 1,
    review_flags: {
      verdict: 'fake',
      flag_category: 'authentic',
      include_in_rating: true,
    },
  },
  {
    id: 'rev-excluded-rating',
    author_name: 'Excluded Buyer',
    rating_star: 5,
    comment: 'Đã phân tích nhưng bị loại khỏi điểm.',
    created_at: '2026-11-16T03:00:00Z',
    reviewer_type: 'user',
    helpfulness_weight: 1,
    review_flags: {
      verdict: 'authentic',
      flag_category: 'authentic',
      include_in_rating: false,
    },
  },
  {
    id: 'rev-zero-weight',
    author_name: 'Zero Weight',
    rating_star: 5,
    comment: 'Trọng số hữu ích bằng 0.',
    created_at: '2026-11-16T02:00:00Z',
    reviewer_type: 'user',
    helpfulness_weight: 0,
    review_flags: {
      verdict: 'authentic',
      flag_category: 'authentic',
      include_in_rating: true,
    },
  },
  {
    id: 'rev-requeued-sabotage',
    author_name: 'Requeued Saboteur',
    rating_star: 1,
    comment: 'Đặt lại unanalyzed để phân tích lại nhưng cờ cũ vẫn là sabotage.',
    created_at: '2026-11-16T01:00:00Z',
    reviewer_type: 'user',
    helpfulness_weight: 0,
    review_flags: {
      verdict: 'unanalyzed',
      flag_category: 'competitor_sabotage',
      include_in_rating: false,
    },
  },
];

process.env.NEXT_PUBLIC_SUPABASE_URL = SUPABASE_URL;
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = ANON_KEY;
// eslint-disable-next-line no-restricted-syntax -- a fake key, set so the test can prove no request carries it
process.env.SUPABASE_SECRET_KEY = SERVICE_KEY;

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

let calls: RecordedCall[] = [];
let rpcResponder: (
  name: string,
  body: unknown
) => { status: number; json: unknown } = () => ({
  status: 500,
  json: { message: 'no responder' },
});

function jsonResponse(status: number, json: unknown): Response {
  return new Response(JSON.stringify(json), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  const headers: Record<string, string> = {};
  new Headers(init?.headers).forEach((v, k) => {
    headers[k.toLowerCase()] = v;
  });
  let body: unknown = null;
  if (typeof init?.body === 'string') {
    try {
      body = JSON.parse(init.body);
    } catch {
      body = init.body;
    }
  }
  calls.push({ url, method: init?.method || 'GET', headers, body });

  const { pathname } = new URL(url);
  // A voter the route accepts but the database guard rejects (DOS/Rate#771).
  if (
    pathname === '/rest/v1/review_votes' &&
    (init?.method ?? 'GET') === 'GET' &&
    headers.authorization === `Bearer ${SAME_VOTE_TOKEN}`
  ) {
    return jsonResponse(200, [
      { vote: 'up', reported: false, report_reason: null },
    ]);
  }
  if (
    pathname === '/auth/v1/user' &&
    (headers.authorization === `Bearer ${VOTER_TOKEN}` ||
      headers.authorization === `Bearer ${SAME_VOTE_TOKEN}`)
  ) {
    return jsonResponse(200, {
      ...USER,
      aud: 'authenticated',
      role: 'authenticated',
      created_at: '2026-01-01T00:00:00Z',
      email_confirmed_at: '2026-01-01T00:00:00Z',
    });
  }
  if (
    pathname === '/rest/v1/review_votes' &&
    init?.method === 'POST' &&
    headers.authorization === `Bearer ${VOTER_TOKEN}`
  ) {
    return jsonResponse(403, {
      code: voteRejectionCode,
      message: voteRejectionMessage,
    });
  }
  if (pathname === '/auth/v1/user') {
    return headers.authorization === `Bearer ${GOOD_TOKEN}` ||
      headers.authorization === `Bearer ${COOKIE_JWT}`
      ? jsonResponse(200, {
          ...USER,
          aud: 'authenticated',
          role: 'authenticated',
        })
      : jsonResponse(401, { code: 401, msg: 'invalid JWT' });
  }
  if (pathname.startsWith('/rest/v1/rpc/')) {
    const r = rpcResponder(pathname.slice('/rest/v1/rpc/'.length), body);
    return jsonResponse(r.status, r.json);
  }
  // A draft product: a status-filtered read finds nothing (DOS/Rate#1309).
  if (
    pathname === '/rest/v1/master_products' &&
    new URL(url).searchParams.get('id') === `eq.${DRAFT_MASTER_ID}`
  ) {
    return jsonResponse(
      200,
      new URL(url).searchParams.get('status') === 'eq.published'
        ? null
        : { id: DRAFT_MASTER_ID, status: 'draft' }
    );
  }
  if (pathname === '/rest/v1/categories') {
    const slugFilter = new URL(url).searchParams.get('slug');
    const allCats = [
      { id: PHONES_CATEGORY_ID, slug: 'smartphones' },
      { id: DEV_ORG_CATEGORY_ID, slug: 'real-estate-developers' },
    ];
    const filtered = slugFilter
      ? allCats.filter((c) => `eq.${c.slug}` === slugFilter)
      : allCats;
    return jsonResponse(
      200,
      headers.accept?.includes('application/vnd.pgrst.object+json')
        ? (filtered[0] ?? null)
        : filtered
    );
  }
  if (
    pathname === '/rest/v1/master_products' &&
    new URL(url).searchParams.get('id') === `eq.${DEV_ORG_MASTER_ID}`
  ) {
    const orgRow = {
      id: DEV_ORG_MASTER_ID,
      item_id: DEV_ORG_ITEM_ID,
      category_id: DEV_ORG_CATEGORY_ID,
      slug: 'vinhomes',
      name: 'Vinhomes',
      brand: 'Vinhomes',
      entity_type: 'organization',
      status: 'published',
      min_price: 0,
      max_price: 0,
      merchant_count: 0,
      specifications: {},
      key_specs: {},
    };
    return jsonResponse(
      200,
      headers.accept?.includes('application/vnd.pgrst.object+json')
        ? orgRow
        : [orgRow]
    );
  }
  if (
    pathname === '/rest/v1/master_products' &&
    new URL(url).searchParams.get('id') === `eq.${NO_CATEGORY_MASTER_ID}`
  ) {
    return jsonResponse(200, [
      { id: NO_CATEGORY_MASTER_ID, category_id: null, status: 'published' },
    ]);
  }
  if (
    pathname === '/rest/v1/master_products' &&
    (new URL(url).searchParams.get('id') === `eq.${HIDE_FAKE_MASTER_ID}` ||
      new URL(url).searchParams.get('slug') === `eq.${HIDE_FAKE_SLUG}`)
  ) {
    const masterRow = {
      id: HIDE_FAKE_MASTER_ID,
      category_id: PHONES_CATEGORY_ID,
      slug: HIDE_FAKE_SLUG,
      name: 'Samsung Galaxy S25 256GB',
      brand: 'Samsung',
      status: 'published',
      min_price: 20000000,
      max_price: 22000000,
      merchant_count: 1,
      specifications: {},
      key_specs: {},
    };
    return jsonResponse(
      200,
      headers.accept?.includes('application/vnd.pgrst.object+json')
        ? masterRow
        : [masterRow]
    );
  }
  if (
    pathname === '/rest/v1/products' &&
    new URL(url).searchParams.get('cluster_id') === `eq.${HIDE_FAKE_MASTER_ID}`
  ) {
    const page =
      !headers.range || headers.range === '0-999'
        ? [{ id: HIDE_FAKE_LISTING_ID }]
        : [];
    return new Response(JSON.stringify(page), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Content-Range': '0-0/1',
      },
    });
  }
  if (pathname === '/rest/v1/reviews' && url.includes(HIDE_FAKE_LISTING_ID)) {
    return jsonResponse(200, HIDE_FAKE_REVIEW_ROWS);
  }
  if (
    pathname === '/rest/v1/master_products' &&
    new URL(url).searchParams.get('slug') === 'eq.vcb-online-12m'
  ) {
    return jsonResponse(200, [
      {
        id: '99999999-1111-4111-8111-000000000101',
        category_id: null,
        slug: 'vcb-online-12m',
        name: 'Vietcombank Online Savings 12M',
        brand: 'Vietcombank',
        status: 'published',
        min_price: 5.4,
        max_price: 5.8,
        merchant_count: 2,
        metadata: { category_slug: 'bank-savings', currency: 'PCT' },
        specifications: {},
        key_specs: {},
      },
    ]);
  }
  if (pathname === '/rest/v1/master_products') {
    return jsonResponse(200, [
      {
        id: MASTER_ID,
        category_id: PHONES_CATEGORY_ID,
        slug: 'apple-iphone-16-128gb',
        name: 'Apple iPhone 16 128GB',
        brand: 'Apple',
        status: 'published',
        min_price: 20000000,
        max_price: 22000000,
        merchant_count: 0,
        specifications: {},
        key_specs: {},
      },
    ]);
  }
  return jsonResponse(200, []);
}) as typeof fetch;

function rpcCalls(name: string) {
  return calls.filter((c) => c.url.includes(`/rest/v1/rpc/${name}`));
}

function post(url: string, body: unknown, token?: string) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return new Request(`http://localhost${url}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

const validReview = {
  masterProductId: MASTER_ID,
  authorName: 'Tester',
  comment: 'Màn hình đẹp, pin dùng được hơn một ngày, camera chụp đêm khá tốt.',
  ratingStar: 5,
  reviewerType: 'expert',
  criteriaRatings: {
    screen: 5,
    performance: 4,
    camera: 4,
    battery: 5,
    value: 4,
  },
};

async function testReviews() {
  const { POST } = await import('../reviews/route');
  type Req = Parameters<typeof POST>[0];
  const prevV2 = process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;
  process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = '0';
  try {
    calls = [];
    let res = await POST(post('/api/v1/rate/reviews', validReview) as Req);
    assert.equal(res.status, 401);
    assert.equal((await res.json()).code, 'AUTH_REQUIRED');
    assert.equal(rpcCalls('submit_community_review').length, 0);

    calls = [];
    res = await POST(
      post('/api/v1/rate/reviews', validReview, 'forged-token') as Req
    );
    assert.equal(res.status, 401);
    assert.equal((await res.json()).code, 'AUTH_INVALID');
    assert.equal(rpcCalls('submit_community_review').length, 0);

    calls = [];
    res = await POST(
      post(
        '/api/v1/rate/reviews',
        { ...validReview, comment: 'quá ngắn' },
        GOOD_TOKEN
      ) as Req
    );
    assert.equal(res.status, 400);
    assert.equal(rpcCalls('submit_community_review').length, 0);

    calls = [];
    rpcResponder = (_name, body) => ({
      status: 200,
      json: {
        id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        author_name: 'Tester',
        rating_star: (body as { p_rating_star: number }).p_rating_star,
        comment: validReview.comment,
        reviewer_type: 'user',
        criteria_ratings: validReview.criteriaRatings,
        verdict: 'authentic',
        flag_category: 'authentic',
        fake_probability: 0.05,
        include_in_rating: true,
        helpfulness_weight: 1,
        reason: 'ok',
        created_at: '2026-10-17T00:00:00Z',
      },
    });
    res = await POST(
      post('/api/v1/rate/reviews', validReview, GOOD_TOKEN) as Req
    );
    assert.equal(res.status, 200);
    const okPayload = await res.json();
    assert.equal(okPayload.ok, true);
    assert.equal(okPayload.mode, 'supabase_rpc');
    assert.equal(okPayload.review.reviewer_type, 'user');
    assert.equal(okPayload.review.helpfulness_weight, 1);
    // Only this product's caches are flushed (#1962): its page tag needs the
    // master's slug, read as the reviewer.
    const slugRead = calls.find(
      (c) =>
        c.method === 'GET' &&
        c.url.includes('/rest/v1/master_products') &&
        c.url.includes(`id=eq.${MASTER_ID}`) &&
        c.url.includes('select=slug')
    );
    assert.ok(slugRead, 'an accepted review reads its master slug (#1962)');
    assert.equal(slugRead.headers.authorization, `Bearer ${GOOD_TOKEN}`);
    const [reviewRpc] = rpcCalls('submit_community_review');
    assert.ok(reviewRpc, 'review RPC must be called');
    assert.equal(reviewRpc.headers.authorization, `Bearer ${GOOD_TOKEN}`);
    assert.equal(reviewRpc.headers.apikey, ANON_KEY);
    assert.equal(
      (reviewRpc.body as { p_reviewer_type: string }).p_reviewer_type,
      'user'
    );
    assert.ok(
      calls
        .filter(
          (c) =>
            !c.url.includes('/rest/v1/review_flags') &&
            !c.url.includes('/rest/v1/rpc/commit_community_review_verdict')
        )
        .every((c) => !JSON.stringify(c.headers).includes(SERVICE_KEY)),
      'no user-scoped request may carry the service-role key'
    );

    calls = [];
    rpcResponder = () => ({
      status: 500,
      json: { code: 'XX000', message: 'boom' },
    });
    res = await POST(
      post('/api/v1/rate/reviews', validReview, GOOD_TOKEN) as Req
    );
    assert.equal(res.status, 502);
    const failPayload = await res.json();
    assert.equal(failPayload.ok, false);
    assert.equal(failPayload.code, 'PERSIST_FAILED');

    calls = [];
    rpcResponder = () => ({
      status: 404,
      json: { code: 'PGRST202', message: 'Could not find the function' },
    });
    res = await POST(
      post('/api/v1/rate/reviews', validReview, GOOD_TOKEN) as Req
    );
    assert.equal(res.status, 503);
    assert.equal((await res.json()).ok, false);

    // Deliberate RPC rejections from the DOS-Me auth gate keep their meaning.
    for (const [sqlstate, status, code] of [
      ['42501', 403, 'FORBIDDEN'],
      ['23505', 409, 'DUPLICATE_REVIEW'],
      ['54000', 429, 'RATE_LIMIT_EXCEEDED'],
      ['22023', 400, 'REJECTED'],
    ] as const) {
      rpcResponder = () => ({
        status: 400,
        json: { code: sqlstate, message: 'rejected by rpc' },
      });
      res = await POST(
        post('/api/v1/rate/reviews', validReview, GOOD_TOKEN) as Req
      );
      assert.equal(res.status, status, `SQLSTATE ${sqlstate}`);
      // The 24-hour review limit carries its window as Retry-After (#1400).
      assert.equal(
        res.headers.get('retry-after'),
        status === 429 ? '86400' : null,
        `SQLSTATE ${sqlstate}`
      );
      const rejected = await res.json();
      assert.equal(rejected.ok, false);
      assert.equal(rejected.code, code);
      assert.notEqual(
        rejected.error,
        'rejected by rpc',
        'database error text must never be echoed'
      );
    }

    // The auth-gated RPC stores new reviews unanalyzed and excluded from ratings.
    rpcResponder = () => ({
      status: 200,
      json: {
        id: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
        author_name: 'Tester',
        rating_star: 5,
        comment: validReview.comment,
        reviewer_type: 'user',
        criteria_ratings: {},
        verdict: 'unanalyzed',
        flag_category: null,
        fake_probability: null,
        include_in_rating: false,
        helpfulness_weight: 0,
        reason: null,
        created_at: '2026-10-17T00:00:00Z',
      },
    });
    res = await POST(
      post('/api/v1/rate/reviews', validReview, GOOD_TOKEN) as Req
    );
    assert.equal(res.status, 200);
    const unanalyzed = (await res.json()).review;
    assert.equal(unanalyzed.verdict, 'unanalyzed');
    assert.equal(unanalyzed.include_in_rating, false);
    assert.equal(unanalyzed.helpfulness_weight, 0);
    assert.equal(unanalyzed.fake_probability, null);
  } finally {
    if (prevV2 === undefined)
      delete process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;
    else process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = prevV2;
  }

  console.log(
    '  ✅ POST /api/v1/rate/reviews requires a user, runs as that user and never fakes success'
  );
}

// Review form v2 (DOS/Rate#1544): behind NEXT_PUBLIC_RATE_REVIEW_FORM_V2,
// checked against the product's category, and never stored until the DOS-Me
// v2 RPC exists.
async function testReviewsV2() {
  const { POST } = await import('../reviews/route');
  type Req = Parameters<typeof POST>[0];
  const v2Review = {
    masterProductId: MASTER_ID,
    formVersion: 2,
    authorName: 'Tester',
    ratingStar: 5,
    criteriaRatings: {
      performance: 4.5,
      camera: 4,
      battery: 5,
      display: 4,
      value: 3.5,
    },
    verdict: 'Hợp người chụp ảnh nhiều, không hợp người chơi game nặng.',
    pros: ['Pin dùng được 8 tiếng mỗi ngày'],
    cons: ['Giá hơi cao so với cấu hình'],
  };
  rpcResponder = () => ({ status: 200, json: { id: 'stored' } });

  // Flag explicitly off: the body takes the legacy v1 path, which needs a comment.
  process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2 = '0';
  calls = [];
  let res = await POST(
    post('/api/v1/rate/reviews', v2Review, GOOD_TOKEN) as Req
  );
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, 'INVALID_BODY');
  assert.equal(rpcCalls('submit_community_review').length, 0);

  // Flag still off: listing-less / organization items auto-route formVersion 2
  // to submit_community_review_v2 so they never fail v1's NO_LINKED_LISTING (#2082).
  calls = [];
  rpcResponder = () => ({
    status: 200,
    json: {
      id: 'org-v2-stored',
      item_id: DEV_ORG_ITEM_ID,
      author_name: 'Resident',
      rating_star: 5,
      comment: 'Pháp lý minh bạch, bàn giao đúng tiến độ.',
      created_at: '2026-12-01T00:00:00Z',
    },
  });
  res = await POST(
    post(
      '/api/v1/rate/reviews',
      {
        masterProductId: DEV_ORG_MASTER_ID,
        formVersion: 2,
        authorName: 'Resident',
        ratingStar: 5,
        criteriaRatings: {
          legal_track_record: 5,
          delivery_timeliness: 4.5,
          handover_quality: 4,
        },
        verdict: 'Chủ đầu tư bàn giao sổ hồng rõ ràng và tiến độ ổn định.',
        pros: ['Bàn giao đúng cam kết hợp đồng mua bán'],
        cons: ['Phí quản lý cao hơn mặt bằng khu vực'],
      },
      GOOD_TOKEN
    ) as Req
  );
  assert.equal(res.status, 200);
  assert.equal(rpcCalls('submit_community_review_v2').length, 1);
  rpcResponder = () => ({ status: 200, json: { id: 'stored' } });

  delete process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;
  try {
    // With v2 on by default, a v1 body is refused: no verdict, pros or cons.
    calls = [];
    res = await POST(
      post('/api/v1/rate/reviews', validReview, GOOD_TOKEN) as Req
    );
    assert.equal(res.status, 400);
    assert.equal((await res.json()).code, 'INVALID_BODY');
    calls = [];
    res = await POST(
      post(
        '/api/v1/rate/reviews',
        { ...v2Review, formVersion: '2' },
        GOOD_TOKEN
      ) as Req
    );
    assert.equal(res.status, 400);
    assert.equal(rpcCalls('submit_community_review').length, 0);

    // Still signed-in only.
    calls = [];
    res = await POST(post('/api/v1/rate/reviews', v2Review) as Req);
    assert.equal(res.status, 401);

    // No verdict, no pro, no con: rejected per field.
    calls = [];
    res = await POST(
      post(
        '/api/v1/rate/reviews',
        { ...v2Review, verdict: '', pros: [], cons: ['không có'] },
        GOOD_TOKEN
      ) as Req
    );
    assert.equal(res.status, 400);
    const invalid = await res.json();
    assert.equal(invalid.code, 'INVALID_REVIEW');
    assert.deepEqual(
      invalid.fieldErrors.map((e: { field: string }) => e.field),
      ['verdict', 'pros', 'cons.0']
    );
    assert.equal(rpcCalls('submit_community_review').length, 0);

    // A criterion of another category is rejected, not dropped.
    calls = [];
    res = await POST(
      post(
        '/api/v1/rate/reviews',
        {
          ...v2Review,
          criteriaRatings: { ...v2Review.criteriaRatings, anc: 5 },
        },
        GOOD_TOKEN
      ) as Req
    );
    assert.equal(res.status, 400);
    assert.deepEqual((await res.json()).fieldErrors, [
      { field: 'criterion.anc', key: 'v2ErrCriterion' },
    ]);

    // An oversized body is refused before any check.
    calls = [];
    res = await POST(
      post(
        '/api/v1/rate/reviews',
        { ...v2Review, pros: Array.from({ length: 21 }, () => 'Pin trâu') },
        GOOD_TOKEN
      ) as Req
    );
    assert.equal(res.status, 400);
    assert.equal((await res.json()).code, 'INVALID_BODY');

    // A draft product is not found.
    calls = [];
    res = await POST(
      post(
        '/api/v1/rate/reviews',
        { ...v2Review, masterProductId: DRAFT_MASTER_ID },
        GOOD_TOKEN
      ) as Req
    );
    assert.equal(res.status, 404);

    // A product with no category row has no criteria list: refused here,
    // as the RPC would refuse it.
    calls = [];
    res = await POST(
      post(
        '/api/v1/rate/reviews',
        { ...v2Review, masterProductId: NO_CATEGORY_MASTER_ID },
        GOOD_TOKEN
      ) as Req
    );
    assert.equal(res.status, 400);
    assert.deepEqual((await res.json()).fieldErrors, [
      { field: 'criteria', key: 'v2ErrCriterion' },
    ]);
    assert.equal(
      calls.filter((c) => c.url.includes('/rest/v1/rpc/')).length,
      0
    );

    // A valid review goes to rate.submit_community_review_v2 as the user,
    // with blank criteria left out; the stored analysis verdict, not the
    // writer's verdict text, reaches the review list.
    calls = [];
    rpcResponder = (name, rpcBody) =>
      name === 'submit_community_review_v2'
        ? {
            status: 200,
            json: {
              id: 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee',
              author_name: 'Tester',
              rating_star: 4,
              rating_exact: 4.3,
              criteria_ratings: (rpcBody as { p_criteria_ratings: unknown })
                .p_criteria_ratings,
              verdict: v2Review.verdict,
              comment: null,
              reviewer_type: 'user',
              points: 2,
              flag_verdict: 'unanalyzed',
              flag_category: null,
              include_in_rating: false,
              created_at: '2026-11-02T00:00:00Z',
            },
          }
        : { status: 500, json: { message: 'unexpected rpc' } };
    res = await POST(
      post(
        '/api/v1/rate/reviews',
        {
          ...v2Review,
          criteriaRatings: { ...v2Review.criteriaRatings, design: null },
        },
        GOOD_TOKEN
      ) as Req
    );
    assert.equal(res.status, 200);
    const stored = await res.json();
    assert.equal(stored.ok, true);
    assert.equal(stored.review.verdict, 'unanalyzed');
    assert.equal(stored.review.include_in_rating, false);
    assert.deepEqual(
      stored.review.criteria_ratings,
      v2Review.criteriaRatings,
      'the new criteria keys survive on the stored item'
    );
    assert.equal(
      stored.review.signals.criteria_count,
      Object.keys(v2Review.criteriaRatings).length
    );
    // The new card's trust reads the verdict and the pros and cons, not the
    // empty comment alone (DOS/Rate#1583).
    assert.ok(stored.review.trust_assessment, 'the card carries its trust');
    // Only the pro measures the battery, so expert depth proves the lines
    // reached the classifier.
    assert.equal(stored.review.trust_assessment.depth, 'expert_depth');
    const [v2Rpc] = rpcCalls('submit_community_review_v2');
    assert.ok(v2Rpc, 'the v2 RPC must be called');
    // v1 is never called on the v2 path.
    assert.equal(
      calls.filter((c) => c.url.endsWith('/rpc/submit_community_review'))
        .length,
      0
    );
    assert.equal(v2Rpc.headers.authorization, `Bearer ${GOOD_TOKEN}`);
    const v2Args = v2Rpc.body as Record<string, unknown>;
    assert.equal(v2Args.p_master_product_id, MASTER_ID);
    assert.deepEqual(v2Args.p_criteria_ratings, v2Review.criteriaRatings);
    assert.equal(v2Args.p_verdict, v2Review.verdict);
    assert.deepEqual(v2Args.p_pros, v2Review.pros);
    assert.deepEqual(v2Args.p_cons, v2Review.cons);
    assert.equal(v2Args.p_reviewer_type, undefined);
    assert.equal(v2Args.p_rating_star, undefined);
    assert.ok(
      calls
        .filter(
          (c) =>
            !c.url.includes('/rest/v1/review_flags') &&
            !c.url.includes('/rest/v1/rpc/commit_community_review_verdict')
        )
        .every((c) => !JSON.stringify(c.headers).includes(SERVICE_KEY)),
      'no user-scoped request may carry the service-role key'
    );

    // A field the database refuses is marked on that field of the form.
    for (const [details, field] of [
      ['pros.0', 'pros.0'],
      ['criteria.battery', 'criterion.battery'],
      ['criterion_points.battery.cons.0', 'points.battery.cons.0'],
    ]) {
      calls = [];
      rpcResponder = () => ({
        status: 400,
        json: { code: '22023', message: 'Dòng này bị trùng', details },
      });
      res = await POST(
        post('/api/v1/rate/reviews', v2Review, GOOD_TOKEN) as Req
      );
      assert.equal(res.status, 400);
      const refused = await res.json();
      assert.equal(refused.code, 'INVALID_REVIEW');
      assert.deepEqual(refused.fieldErrors, [{ field, key: 'v2ErrRejected' }]);
    }

    // The other rejections keep their semantic status; P0002 without
    // master_product_id means no linked listing/place record -> 422 NO_LINKED_LISTING.
    for (const [sqlstate, status, code] of [
      ['42501', 403, 'FORBIDDEN'],
      ['23505', 409, 'DUPLICATE_REVIEW'],
      ['54000', 429, 'RATE_LIMIT_EXCEEDED'],
      ['P0002', 422, 'NO_LINKED_LISTING'],
      ['22023', 400, 'REJECTED'],
    ] as const) {
      calls = [];
      rpcResponder = () => ({
        status: 400,
        json: { code: sqlstate, message: 'rejected by rpc' },
      });
      res = await POST(
        post('/api/v1/rate/reviews', v2Review, GOOD_TOKEN) as Req
      );
      assert.equal(res.status, status, sqlstate);
      assert.equal((await res.json()).code, code, sqlstate);
    }

    // Place or product with no linked retail listing raises P0002 -> 422 NO_LINKED_LISTING.
    calls = [];
    rpcResponder = () => ({
      status: 400,
      json: {
        code: 'P0002',
        message: 'Linked listing not found for canonical product entry',
      },
    });
    res = await POST(post('/api/v1/rate/reviews', v2Review, GOOD_TOKEN) as Req);
    assert.equal(res.status, 422);
    const noListingBody = await res.json();
    assert.equal(noListingBody.ok, false);
    assert.equal(noListingBody.code, 'NO_LINKED_LISTING');
    assert.equal(
      noListingBody.error.includes('canonical product entry'),
      false,
      'raw postgres message must not be echoed to clients'
    );

    // No product behind the id: a 404, not "no listing".
    calls = [];
    rpcResponder = () => ({
      status: 400,
      json: {
        code: 'P0002',
        message: 'Không tìm thấy sản phẩm',
        details: 'master_product_id',
      },
    });
    res = await POST(post('/api/v1/rate/reviews', v2Review, GOOD_TOKEN) as Req);
    assert.equal(res.status, 404);

    // An environment without the v2 RPC says so.
    calls = [];
    rpcResponder = () => ({
      status: 404,
      json: { code: 'PGRST202', message: 'Could not find the function' },
    });
    res = await POST(post('/api/v1/rate/reviews', v2Review, GOOD_TOKEN) as Req);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, 'REVIEWS_UNAVAILABLE');

    // Any other failure is reported, never faked.
    calls = [];
    rpcResponder = () => ({
      status: 500,
      json: { code: 'XX000', message: 'boom' },
    });
    res = await POST(post('/api/v1/rate/reviews', v2Review, GOOD_TOKEN) as Req);
    assert.equal(res.status, 502);
    assert.equal((await res.json()).code, 'PERSIST_FAILED');
  } finally {
    delete process.env.NEXT_PUBLIC_RATE_REVIEW_FORM_V2;
  }

  // The stored star is computed from the criteria (the test product is a
  // phone): the body's ratingStar 5 is never read. Lines are single lines.
  const { buildReviewV2Submission, reviewV2FieldFromRpcDetail } =
    await import('@/server/rate/review-v2');
  // DETAIL names the database field; the form's names differ for criteria.
  assert.equal(reviewV2FieldFromRpcDetail('verdict'), 'verdict');
  assert.equal(reviewV2FieldFromRpcDetail('cons.4'), 'cons.4');
  assert.equal(reviewV2FieldFromRpcDetail('criteria'), 'criteria');
  assert.equal(reviewV2FieldFromRpcDetail('criteria.value'), 'criterion.value');
  assert.equal(reviewV2FieldFromRpcDetail('criterion_points'), 'criteria');
  // A whole entry has no field of its own in the form.
  assert.equal(reviewV2FieldFromRpcDetail('criterion_points.anc'), 'criteria');
  assert.equal(
    reviewV2FieldFromRpcDetail('criterion_points.anc.pros'),
    'points.anc.pros'
  );
  assert.equal(reviewV2FieldFromRpcDetail('master_product_id'), null);
  assert.equal(reviewV2FieldFromRpcDetail('criteria.__proto__x'), null);
  assert.equal(reviewV2FieldFromRpcDetail(null), null);
  const built = buildReviewV2Submission('smartphones', v2Review);
  assert.ok(built.ok);
  // (4.5*14 + 4*22 + 5*16 + 4*14 + 3.5*20) / 86 = 4.15
  assert.equal(built.submission.ratingStar, 4.2);
  assert.equal(built.submission.criteriaVersion, 7);
  assert.equal(
    buildReviewV2Submission('smartphones', { ...v2Review, verdict: '' }).ok,
    false
  );
  console.warn(
    '  ✅ POST review form v2 is flagged, checked per field and stored through the v2 RPC (#1544)'
  );
}

// GET reviews by id serves published products only, like the slug path (DOS/Rate#1309).
async function testReviewsByIdPublishedOnly() {
  const { GET } = await import('../reviews/route');
  type Req = Parameters<typeof GET>[0];
  const get = (id: string) =>
    GET({
      nextUrl: new URL(
        `http://localhost/api/v1/rate/reviews?masterProductId=${id}`
      ),
      headers: new Headers(),
    } as unknown as Req);

  calls = [];
  let res = await get(DRAFT_MASTER_ID);
  assert.equal(res.status, 404);
  assert.equal((await res.json()).code, 'NOT_FOUND');
  const statusRead = calls.find((c) =>
    c.url.includes('/rest/v1/master_products')
  );
  assert.ok(
    statusRead?.url.includes('status=eq.published'),
    'the id is checked against published products'
  );
  assert.equal(
    calls.filter(
      (c) => c.url.includes('/rest/v1/products') || c.url.includes('/reviews')
    ).length,
    0,
    'no listing or review is read for a draft product'
  );

  calls = [];
  res = await get(MASTER_ID);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).masterProductId, MASTER_ID);
  console.log(
    '  ✅ GET /api/v1/rate/reviews?masterProductId= serves published products only (#1309)'
  );
}

async function testReviewsHideFakeAnd413Cors() {
  const { GET, OPTIONS, POST } = await import('../reviews/route');
  const { MAX_JSON_BODY_BYTES } = await import('@/server/rate/api-handler');
  type GetReq = Parameters<typeof GET>[0];
  type PostReq = Parameters<typeof POST>[0];

  const getReviews = (query: string) =>
    GET({
      nextUrl: new URL(`http://localhost/api/v1/rate/reviews?${query}`),
      headers: new Headers(),
    } as unknown as GetReq);

  const expectedKeptIds = [
    'rev-authentic-good',
    'rev-pending-null-flag',
    'rev-pending-authentic-flag',
    'rev-unflagged-marketplace',
  ];

  // Unfiltered GET returns every review row.
  for (const query of [
    `masterProductId=${HIDE_FAKE_MASTER_ID}`,
    `masterProductId=${HIDE_FAKE_MASTER_ID}&hideFake=0`,
    `slug=${HIDE_FAKE_SLUG}&hideFake=false`,
  ]) {
    const unfilteredRes = await getReviews(query);
    assert.equal(unfilteredRes.status, 200, query);
    const unfilteredBody = await unfilteredRes.json();
    assert.equal(unfilteredBody.totalCount, HIDE_FAKE_REVIEW_ROWS.length);
    assert.equal(unfilteredBody.count, HIDE_FAKE_REVIEW_ROWS.length);
    assert.equal(unfilteredBody.data.length, HIDE_FAKE_REVIEW_ROWS.length);
  }

  // ?hideFake=1 and ?hideFake=true exclude sabotage, bombing, seeding, coin
  // spam, verdict==='fake', and rating-excluded analyzed reviews while keeping
  // authentic and pending community reviews (DOS/Rate#1685).
  for (const query of [
    `masterProductId=${HIDE_FAKE_MASTER_ID}&hideFake=1`,
    `slug=${HIDE_FAKE_SLUG}&hideFake=true`,
    `slug=${HIDE_FAKE_SLUG}&hideFake=TRUE`,
  ]) {
    const filteredRes = await getReviews(query);
    assert.equal(filteredRes.status, 200, query);
    const filteredBody = await filteredRes.json();
    assert.equal(filteredBody.totalCount, HIDE_FAKE_REVIEW_ROWS.length, query);
    assert.equal(filteredBody.count, expectedKeptIds.length, query);
    assert.deepEqual(
      filteredBody.data.map((r: { id: string }) => r.id),
      expectedKeptIds,
      query
    );
  }

  // limit applies after hideFake filtering while totalCount stays pre-filter.
  const limitedRes = await getReviews(
    `masterProductId=${HIDE_FAKE_MASTER_ID}&hideFake=1&limit=2`
  );
  assert.equal(limitedRes.status, 200);
  const limitedBody = await limitedRes.json();
  assert.equal(limitedBody.totalCount, HIDE_FAKE_REVIEW_ROWS.length);
  assert.equal(limitedBody.count, 2);
  assert.deepEqual(
    limitedBody.data.map((r: { id: string }) => r.id),
    expectedKeptIds.slice(0, 2)
  );

  // POST 413 returns REVIEWS_CORS_HEADERS (including POST in Allow-Methods),
  // matching OPTIONS() both via declared Content-Length and via streamed body.
  const optionsRes = await OPTIONS();
  const expectedAllowOrigin = optionsRes.headers.get(
    'access-control-allow-origin'
  );
  const expectedAllowMethods = optionsRes.headers.get(
    'access-control-allow-methods'
  );
  const expectedAllowHeaders = optionsRes.headers.get(
    'access-control-allow-headers'
  );
  assert.equal(expectedAllowMethods, 'GET, POST, OPTIONS');

  calls = [];
  const oversizeDeclaredRes = await POST(
    new Request('http://localhost/api/v1/rate/reviews', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(MAX_JSON_BODY_BYTES + 1),
      },
      body: '{}',
    }) as unknown as PostReq
  );
  assert.equal(oversizeDeclaredRes.status, 413);
  assert.equal((await oversizeDeclaredRes.json()).code, 'PAYLOAD_TOO_LARGE');
  assert.equal(
    oversizeDeclaredRes.headers.get('access-control-allow-origin'),
    expectedAllowOrigin
  );
  assert.equal(
    oversizeDeclaredRes.headers.get('access-control-allow-methods'),
    'GET, POST, OPTIONS'
  );
  assert.equal(
    oversizeDeclaredRes.headers.get('access-control-allow-headers'),
    expectedAllowHeaders
  );
  assert.equal(
    calls.length,
    0,
    'oversized body is rejected before auth or RPC'
  );

  const streamedBytes = new Uint8Array(MAX_JSON_BODY_BYTES + 64).fill(0x61);
  const streamedBody = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(streamedBytes);
      controller.close();
    },
  });
  calls = [];
  const oversizeStreamRes = await POST(
    new Request('http://localhost/api/v1/rate/reviews', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: streamedBody,
      duplex: 'half',
    } as RequestInit) as unknown as PostReq
  );
  assert.equal(oversizeStreamRes.status, 413);
  assert.equal((await oversizeStreamRes.json()).code, 'PAYLOAD_TOO_LARGE');
  assert.equal(
    oversizeStreamRes.headers.get('access-control-allow-origin'),
    expectedAllowOrigin
  );
  assert.equal(
    oversizeStreamRes.headers.get('access-control-allow-methods'),
    'GET, POST, OPTIONS'
  );
  assert.equal(
    oversizeStreamRes.headers.get('access-control-allow-headers'),
    expectedAllowHeaders
  );
  assert.equal(calls.length, 0);

  // The OpenAPI text says what hideFake and no_stock now mean (DOS/Rate#1711).
  const { buildRateOpenApiSpec } = await import('@/server/rate/openapi');
  const spec = buildRateOpenApiSpec('https://rate.vn');
  assert.equal(spec.info.version, '1.10.1');
  const hideFakeDoc = String(
    spec.paths['/api/v1/rate/reviews']!.get!.parameters!.find(
      (p) => p.name === 'hideFake'
    )?.description ?? ''
  );
  for (const phrase of [
    '`authentic`',
    'competitor sabotage',
    'review bombing',
    'excluded from the rating',
    '`unanalyzed`) stay',
  ]) {
    assert.ok(hideFakeDoc.includes(phrase), `hideFake doc: ${phrase}`);
  }
  assert.ok(!hideFakeDoc.includes('Filter out reviews flagged as AI'));
  const saleStateDoc = String(
    (spec.components.schemas.ProductSaleState as { description?: string })
      .description ?? ''
  );
  assert.ok(!saleStateDoc.includes('as in list bodies'));
  assert.ok(
    saleStateDoc.includes('`sold_out` or `not_listed` there') &&
      saleStateDoc.includes('in-stock listing but no current price'),
    'ProductSaleState doc names when no_stock is still returned'
  );

  console.log(
    '  ✅ GET /api/v1/rate/reviews?hideFake=1 excludes sabotage/bombing/excluded reviews and POST 413 carries REVIEWS_CORS_HEADERS (#1685)'
  );
}

async function testMyReviewValues() {
  const { POST, OPTIONS } = await import('../reviews/my-values/route');
  const MINE = 'aaaaaaaa-1111-4222-8333-444444444444';
  const OTHER = 'aaaaaaaa-1111-4222-8333-555555555555';
  const breakdown = {
    version: 1,
    gated: false,
    score: 62,
    tier: 'complete',
    gaps: ['photo', 'not_a_gap', 'verified', 'photo'],
  };
  const assertMyValuesHeaders = (response: Response) => {
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    assert.equal(
      response.headers.get('access-control-allow-methods'),
      'POST, OPTIONS'
    );
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  };

  const preflight = await OPTIONS();
  assert.equal(preflight.status, 204);
  assertMyValuesHeaders(preflight);

  // Nobody signed in: no call to the database.
  calls = [];
  let res = await POST(post('/api/v1/rate/reviews/my-values', { ids: [MINE] }));
  assert.equal(res.status, 401);
  assertMyValuesHeaders(res);
  assert.equal(rpcCalls('my_review_values').length, 0);

  // Empty ids still require auth, and skip the RPC when authenticated.
  calls = [];
  res = await POST(post('/api/v1/rate/reviews/my-values', { ids: [] }));
  assert.equal(res.status, 401);
  assertMyValuesHeaders(res);
  assert.equal(calls.length, 0);

  calls = [];
  res = await POST(
    post('/api/v1/rate/reviews/my-values', { ids: [] }, GOOD_TOKEN)
  );
  assert.equal(res.status, 200);
  assertMyValuesHeaders(res);
  assert.deepEqual(await res.json(), { ok: true, values: [] });
  assert.equal(rpcCalls('my_review_values').length, 0);

  // Oversized and malformed payloads are rejected before authenticateRateRequest (#1811).
  calls = [];
  const oversizeRes = await POST(
    new Request('http://localhost/api/v1/rate/reviews/my-values', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(8 * 1024 + 1),
        Authorization: `Bearer ${GOOD_TOKEN}`,
      },
      body: '{}',
    })
  );
  assert.equal(oversizeRes.status, 413);
  assert.equal((await oversizeRes.json()).code, 'PAYLOAD_TOO_LARGE');
  assertMyValuesHeaders(oversizeRes);
  assert.equal(
    calls.length,
    0,
    'oversized payload must not call Supabase auth or RPC'
  );

  calls = [];
  const malformedRes = await POST(
    new Request('http://localhost/api/v1/rate/reviews/my-values', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${GOOD_TOKEN}`,
      },
      body: '{not-json',
    })
  );
  assert.equal(malformedRes.status, 400);
  assert.equal((await malformedRes.json()).code, 'INVALID_IDS');
  assertMyValuesHeaders(malformedRes);
  assert.equal(
    calls.length,
    0,
    'malformed JSON must not call Supabase auth or RPC'
  );

  // Bad ids are refused before auth and before the database.
  for (const ids of [
    'x',
    [MINE, 'not-a-uuid'],
    Array.from(
      { length: 101 },
      (_, i) => `aaaaaaaa-1111-4222-8333-${String(i).padStart(12, '0')}`
    ),
  ]) {
    calls = [];
    res = await POST(
      post('/api/v1/rate/reviews/my-values', { ids }, GOOD_TOKEN)
    );
    assert.equal(res.status, 400);
    assertMyValuesHeaders(res);
    assert.equal(
      calls.length,
      0,
      'invalid ids must be rejected before auth and RPC'
    );
  }

  // The writer's call goes out with their own token; the answer keeps only
  // asked ids with a valid score, the known gaps, and is never cached.
  calls = [];
  rpcResponder = (name) =>
    name === 'my_review_values'
      ? {
          status: 200,
          json: [
            { review_id: MINE, value_score: 61.6, value_breakdown: breakdown },
            {
              review_id: 'aaaaaaaa-1111-4222-8333-666666666666',
              value_score: 90,
              value_breakdown: breakdown,
            },
            { review_id: OTHER, value_score: 'NaN', value_breakdown: null },
          ],
        }
      : { status: 500, json: { message: 'unexpected rpc' } };
  res = await POST(
    post(
      '/api/v1/rate/reviews/my-values',
      { ids: [MINE, MINE.toUpperCase(), OTHER] },
      GOOD_TOKEN
    )
  );
  assert.equal(res.status, 200);
  assertMyValuesHeaders(res);
  assert.deepEqual(await res.json(), {
    ok: true,
    values: [{ id: MINE, score: 62, gaps: ['photo', 'verified'] }],
  });
  const [call] = rpcCalls('my_review_values');
  assert.ok(call, 'my_review_values must be called');
  assert.equal(call.headers.authorization, `Bearer ${GOOD_TOKEN}`);
  assert.deepEqual(call.body, { p_review_ids: [MINE, OTHER] });
  assert.ok(
    calls.every((c) => !JSON.stringify(c.headers).includes(SERVICE_KEY)),
    'no request may carry the service-role key'
  );

  // A missing function and other failures are reported, not faked.
  rpcResponder = () => ({
    status: 404,
    json: { code: 'PGRST202', message: 'Could not find the function' },
  });
  res = await POST(
    post('/api/v1/rate/reviews/my-values', { ids: [MINE] }, GOOD_TOKEN)
  );
  assert.equal(res.status, 503);
  assertMyValuesHeaders(res);
  rpcResponder = () => ({ status: 500, json: { code: 'XX000' } });
  res = await POST(
    post('/api/v1/rate/reviews/my-values', { ids: [MINE] }, GOOD_TOKEN)
  );
  assert.equal(res.status, 502);
  assertMyValuesHeaders(res);

  // Unexpected runtime failure (e.g. an aborted/errored body stream) inside POST
  // preserves MY_VALUES_HEADERS and hides internal details (#1811).
  const brokenBody = new ReadableStream<Uint8Array>({
    pull() {
      throw new Error('internal socket ECONNRESET');
    },
  });
  res = await POST(
    new Request('http://localhost/api/v1/rate/reviews/my-values', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${GOOD_TOKEN}`,
      },
      body: brokenBody,
      duplex: 'half',
    } as RequestInit)
  );
  assert.equal(res.status, 500);
  assertMyValuesHeaders(res);
  const body500 = await res.json();
  assert.equal(body500.ok, false);
  assert.equal(body500.code, 'INTERNAL_ERROR');
  assert.ok(!JSON.stringify(body500).includes('ECONNRESET'));
}

async function testExtensionObservations() {
  const submitterRoute = await import('../extension/submitter/route');
  const observationRoute = await import('../extension/observation/route');
  const obsMod = await import('@/server/rate/extension-observations');
  const SUBMITTER = 'cccccccc-1111-4222-8333-444444444444';
  const observation = {
    schema_version: 1,
    marketplace: 'shopee',
    listing_url: 'https://shopee.vn/iphone-16-i.123.456',
    external_item_id: '456',
    external_shop_id: '123',
    sku_id: '789',
    variant_label: 'Đen',
    price_vnd: 19_990_000,
    list_price_vnd: 22_990_000,
    stock_state: 'in_stock',
    stock_qty: 5,
    observed_at: new Date(Date.now() - 60_000).toISOString(),
    extractor: { source: 'json_ld', extension_version: '2.1.0' },
  };
  const withIp = (req: Request, ip: string) => {
    req.headers.set('x-forwarded-for', ip);
    return req;
  };
  const del = (body: unknown) =>
    new Request('http://localhost/api/v1/rate/extension/submitter', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  // Off by default: 404 and no database call on any route.
  delete process.env.RATE_EXTENSION_OBSERVATIONS;
  calls = [];
  for (const res of [
    await submitterRoute.POST(post('/api/v1/rate/extension/submitter', {})),
    await submitterRoute.DELETE(del({ submitterId: SUBMITTER })),
    await observationRoute.POST(
      post('/api/v1/rate/extension/observation', {
        submitterId: SUBMITTER,
        observation,
      })
    ),
  ]) {
    assert.equal(res.status, 404);
    assert.equal((await res.json()).code, 'NOT_ENABLED');
  }
  assert.equal(calls.length, 0, 'a disabled route touches nothing');

  // A preflight is a 404 too while off.
  assert.equal(
    observationRoute.OPTIONS(
      new Request('http://localhost/api/v1/rate/extension/observation', {
        method: 'OPTIONS',
      })
    ).status,
    404
  );

  process.env.RATE_EXTENSION_OBSERVATIONS = '1';
  const savedSalt = process.env.RATE_NETWORK_HASH_SALT;
  const savedKey = process.env.RATE_EXTENSION_INGEST_KEY;
  // A test value built at run time, so it never reads as a secret.
  const INGEST_KEY = ['ingest', 'test', 'key'].join('-').padEnd(40, 'x');
  try {
    // On, but without the salt or the ingest key: writes are refused before
    // the database, since its limits and key check would not hold.
    for (const [salt, key] of [
      [undefined, INGEST_KEY],
      ['test-salt-0123456789', undefined],
      ['test-salt-0123456789', 'too-short'],
    ] as const) {
      if (salt) process.env.RATE_NETWORK_HASH_SALT = salt;
      else delete process.env.RATE_NETWORK_HASH_SALT;
      if (key) process.env.RATE_EXTENSION_INGEST_KEY = key;
      else delete process.env.RATE_EXTENSION_INGEST_KEY;
      calls = [];
      for (const res of [
        await submitterRoute.POST(post('/api/v1/rate/extension/submitter', {})),
        await observationRoute.POST(
          post('/api/v1/rate/extension/observation', {
            submitterId: SUBMITTER,
            observation,
          })
        ),
      ]) {
        assert.equal(res.status, 503);
      }
      assert.equal(calls.length, 0);
    }
    process.env.RATE_NETWORK_HASH_SALT = 'test-salt-0123456789';
    process.env.RATE_EXTENSION_INGEST_KEY = INGEST_KEY;

    // A web page cannot call the routes; an extension origin gets CORS; a
    // body that is not JSON is refused.
    calls = [];
    const fromSite = post('/api/v1/rate/extension/submitter', {});
    fromSite.headers.set('origin', 'https://evil.example');
    assert.equal((await submitterRoute.POST(fromSite)).status, 403);
    const asText = new Request(
      'http://localhost/api/v1/rate/extension/observation',
      {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({ submitterId: SUBMITTER, observation }),
      }
    );
    assert.equal((await observationRoute.POST(asText)).status, 415);
    assert.equal(calls.length, 0);
    const preflight = observationRoute.OPTIONS(
      new Request('http://localhost/api/v1/rate/extension/observation', {
        method: 'OPTIONS',
        headers: { origin: 'chrome-extension://abcdefghijklmnop' },
      })
    );
    assert.equal(preflight.status, 204);
    assert.equal(
      preflight.headers.get('access-control-allow-origin'),
      'chrome-extension://abcdefghijklmnop'
    );

    // A submitter id comes from the RPC, as anon, never the service key.
    calls = [];
    rpcResponder = (name) =>
      name === 'register_extension_submitter'
        ? { status: 200, json: SUBMITTER }
        : { status: 500, json: { message: 'unexpected rpc' } };
    let res = await submitterRoute.POST(
      post('/api/v1/rate/extension/submitter', {})
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, submitterId: SUBMITTER });
    assert.deepEqual(rpcCalls('register_extension_submitter')[0]?.body, {
      p_ingest_key: INGEST_KEY,
      p_network_hash: obsMod.networkHashFor('anon', 'test-salt-0123456789'),
    });
    assert.equal(res.headers.get('access-control-allow-origin'), null);
    assert.match(res.headers.get('cache-control') ?? '', /no-store/);
    assert.ok(
      calls.every((c) => !JSON.stringify(c.headers).includes(SERVICE_KEY))
    );

    // A valid observation goes to the RPC with a hash of the /24, not the IP.
    calls = [];
    rpcResponder = (name) =>
      name === 'submit_extension_observation'
        ? {
            status: 200,
            json: { id: 1, status: 'quarantined', received_at: 'now' },
          }
        : { status: 500, json: { message: 'unexpected rpc' } };
    res = await observationRoute.POST(
      withIp(
        post('/api/v1/rate/extension/observation', {
          submitterId: SUBMITTER.toUpperCase(),
          observation,
        }),
        '203.0.113.77'
      )
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, status: 'quarantined' });
    const [call] = rpcCalls('submit_extension_observation');
    assert.ok(call, 'submit_extension_observation must be called');
    const args = call.body as Record<string, unknown>;
    assert.equal(args.p_ingest_key, INGEST_KEY);
    assert.equal(args.p_submitter_id, SUBMITTER);
    assert.deepEqual(args.p_observation, observation);
    assert.equal(
      args.p_network_hash,
      obsMod.networkHashFor('203.0.113.1', 'test-salt-0123456789')
    );
    assert.match(String(args.p_network_hash), /^[0-9a-f]{64}$/);
    assert.ok(
      !JSON.stringify(calls).includes('203.0.113.77'),
      'the raw IP is never sent on'
    );

    // Wave 1-3 retail observations pass parseExtensionObservationV1 and reach the RPC (#1762).
    const waveObservation = {
      ...observation,
      marketplace: 'topzone',
      listing_url: 'https://www.topzone.vn/iphone/iphone-16-pro-max',
      external_item_id: 'iphone-16-pro-max',
      external_shop_id: null,
    };
    calls = [];
    res = await observationRoute.POST(
      withIp(
        post('/api/v1/rate/extension/observation', {
          submitterId: SUBMITTER,
          observation: waveObservation,
        }),
        '203.0.113.77'
      )
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, status: 'quarantined' });
    const [waveCall] = rpcCalls('submit_extension_observation');
    assert.ok(
      waveCall,
      'Wave 1-3 observation must call submit_extension_observation'
    );
    assert.deepEqual(
      (waveCall.body as Record<string, unknown>).p_observation,
      waveObservation
    );

    // 120-char retail slugs and 128-char anphatpc item ids reach the RPC (#1890).
    for (const longObs of [
      {
        ...waveObservation,
        external_item_id: `iphone-16-pro-max-${'a'.repeat(102)}`,
      },
      {
        ...observation,
        marketplace: 'anphatpc',
        listing_url:
          'https://www.anphatpc.com.vn/laptop-apple-macbook-air-m5.html',
        external_item_id: `ap-${'a'.repeat(114)}-0123456789`,
        external_shop_id: null,
      },
    ]) {
      calls = [];
      res = await observationRoute.POST(
        withIp(
          post('/api/v1/rate/extension/observation', {
            submitterId: SUBMITTER,
            observation: longObs,
          }),
          '203.0.113.77'
        )
      );
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true, status: 'quarantined' });
      const [longCall] = rpcCalls('submit_extension_observation');
      assert.ok(longCall, 'long external_item_id must reach the RPC');
      assert.deepEqual(
        (longCall.body as Record<string, unknown>).p_observation,
        longObs
      );
    }

    // Bad input is refused before the database (including tgdd/topzone host isolation
    // and 129-char item id / 65-char shop & sku id bounds).
    for (const [body, code, field] of [
      [{ submitterId: 'x', observation }, 'INVALID_SUBMITTER', undefined],
      [
        {
          submitterId: SUBMITTER,
          observation: { ...observation, rating_star: 5 },
        },
        'INVALID_OBSERVATION',
        'observation',
      ],
      [
        {
          submitterId: SUBMITTER,
          observation: { ...observation, external_item_id: 'a'.repeat(129) },
        },
        'INVALID_OBSERVATION',
        'external_item_id',
      ],
      [
        {
          submitterId: SUBMITTER,
          observation: { ...observation, external_shop_id: 's'.repeat(65) },
        },
        'INVALID_OBSERVATION',
        'external_shop_id',
      ],
      [
        {
          submitterId: SUBMITTER,
          observation: { ...observation, sku_id: 'k'.repeat(65) },
        },
        'INVALID_OBSERVATION',
        'sku_id',
      ],
      [
        {
          submitterId: SUBMITTER,
          observation: { ...observation, listing_url: 'https://evil.com/x' },
        },
        'INVALID_OBSERVATION',
        'listing_url',
      ],
      [
        {
          submitterId: SUBMITTER,
          observation: {
            ...observation,
            marketplace: 'tgdd',
            listing_url: 'https://www.topzone.vn/iphone/iphone-16-pro-max',
          },
        },
        'INVALID_OBSERVATION',
        'listing_url',
      ],
    ] as const) {
      calls = [];
      res = await observationRoute.POST(
        post('/api/v1/rate/extension/observation', body)
      );
      assert.equal(res.status, 400);
      const json = await res.json();
      assert.equal(json.code, code);
      if (field) assert.equal(json.field, field);
      assert.equal(calls.length, 0);
    }

    // Database answers map to fixed codes, never a faked success.
    for (const [error, status, code] of [
      [{ code: '22023', details: 'price_vnd' }, 400, 'INVALID_OBSERVATION'],
      [{ code: 'P0002', details: 'submitter_id' }, 404, 'UNKNOWN_SUBMITTER'],
      [{ code: '54000' }, 429, 'RATE_LIMIT_EXCEEDED'],
      [
        { code: '42501', details: 'ingest_key' },
        503,
        'OBSERVATIONS_UNAVAILABLE',
      ],
      [
        { code: 'PGRST202', message: 'Could not find' },
        503,
        'OBSERVATIONS_UNAVAILABLE',
      ],
      [{ code: 'XX000', message: 'boom' }, 502, 'PERSIST_FAILED'],
    ] as const) {
      rpcResponder = () => ({
        status: error.code === 'PGRST202' ? 404 : 400,
        json: error,
      });
      res = await observationRoute.POST(
        post('/api/v1/rate/extension/observation', {
          submitterId: SUBMITTER,
          observation,
        })
      );
      assert.equal(res.status, status, error.code);
      const json = await res.json();
      assert.equal(json.code, code, error.code);
      if (error.code === '22023') assert.equal(json.field, 'price_vnd');
      if (error.code === '54000') {
        assert.equal(res.headers.get('retry-after'), '3600');
      }
    }
    // The global register brake is per minute.
    rpcResponder = () => ({
      status: 400,
      json: { code: '54000', details: 'submitter' },
    });
    const brake = await submitterRoute.POST(
      post('/api/v1/rate/extension/submitter', {})
    );
    assert.equal(brake.status, 429);
    assert.equal(brake.headers.get('retry-after'), '60');

    // Deleting answers the same for any id and calls the delete RPC.
    calls = [];
    rpcResponder = (name) =>
      name === 'delete_extension_submitter'
        ? { status: 200, json: 0 }
        : { status: 500, json: { message: 'unexpected rpc' } };
    res = await submitterRoute.DELETE(del({ submitterId: SUBMITTER }));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    assert.deepEqual(rpcCalls('delete_extension_submitter')[0]?.body, {
      p_submitter_id: SUBMITTER,
    });
    res = await submitterRoute.DELETE(del({ submitterId: 'nope' }));
    assert.equal(res.status, 400);

    // Network ranges: /24 for IPv4, /48 for IPv6, nothing otherwise.
    assert.equal(obsMod.networkPrefixOf('203.0.113.77'), '203.0.113.0/24');
    assert.equal(
      obsMod.networkPrefixOf('2001:db8:abcd:12::1'),
      '2001:db8:abcd::/48'
    );
    assert.equal(
      obsMod.networkPrefixOf('2001:0db8:0000::1'),
      '2001:db8:0::/48'
    );
    assert.equal(obsMod.networkPrefixOf('::1'), '0:0:0::/48');
    assert.equal(
      obsMod.networkPrefixOf('::ffff:203.0.113.9'),
      '203.0.113.0/24'
    );
    for (const bad of [
      'anon',
      '999.1.1.1',
      '1.2.3',
      'a::b::c',
      'fe80::1%eth0',
      '',
    ]) {
      assert.equal(obsMod.networkPrefixOf(bad), null, bad);
    }
    assert.equal(obsMod.networkHashFor('203.0.113.77', 'short'), null);
    // An unusable address still lands in one shared bucket.
    assert.match(
      String(obsMod.networkHashFor('anon', 'test-salt-0123456789')),
      /^[0-9a-f]{64}$/
    );
    assert.equal(
      obsMod.networkHashFor('anon', 'test-salt-0123456789'),
      obsMod.networkHashFor('1.2.3', 'test-salt-0123456789')
    );
    assert.equal(
      obsMod.networkHashFor('203.0.113.5', 'test-salt-0123456789'),
      obsMod.networkHashFor('203.0.113.200', 'test-salt-0123456789')
    );
    assert.notEqual(
      obsMod.networkHashFor('203.0.113.5', 'test-salt-0123456789'),
      obsMod.networkHashFor('203.0.114.5', 'test-salt-0123456789')
    );
  } finally {
    delete process.env.RATE_EXTENSION_OBSERVATIONS;
    if (savedSalt === undefined) delete process.env.RATE_NETWORK_HASH_SALT;
    else process.env.RATE_NETWORK_HASH_SALT = savedSalt;
    if (savedKey === undefined) delete process.env.RATE_EXTENSION_INGEST_KEY;
    else process.env.RATE_EXTENSION_INGEST_KEY = savedKey;
  }
}

async function testWatchlist() {
  const { POST } = await import('../watchlist/route');
  type Req = Parameters<typeof POST>[0];
  const body = {
    slug: 'apple-iphone-16-128gb',
    targetPrice: 19000000,
    subscriberEmail: 'victim@example.com',
    clientFingerprint: 'attacker-chosen',
    locale: 'vi',
  };

  calls = [];
  let res = await POST(post('/api/v1/rate/watchlist', body) as Req);
  assert.equal(res.status, 401);
  assert.equal(rpcCalls('upsert_price_alert').length, 0);

  calls = [];
  res = await POST(
    post(
      '/api/v1/rate/watchlist',
      { ...body, targetPrice: -5 },
      GOOD_TOKEN
    ) as Req
  );
  assert.equal(res.status, 400);
  assert.equal(rpcCalls('upsert_price_alert').length, 0);

  calls = [];
  rpcResponder = () => ({
    status: 200,
    json: { id: 'alert-1', target_price: 19000000 },
  });
  res = await POST(post('/api/v1/rate/watchlist', body, GOOD_TOKEN) as Req);
  assert.equal(res.status, 200);
  const okPayload = await res.json();
  assert.equal(okPayload.ok, true);
  assert.equal(okPayload.persistedInCloud, true);
  const [alertRpc] = rpcCalls('upsert_price_alert');
  assert.ok(alertRpc, 'price alert RPC must be called');
  assert.equal(alertRpc.headers.authorization, `Bearer ${GOOD_TOKEN}`);
  assert.equal(alertRpc.headers.apikey, ANON_KEY);
  const sent = alertRpc.body as Record<string, unknown>;
  assert.equal(
    sent.p_subscriber_email,
    USER.email,
    'recipient must be the account email'
  );
  assert.equal(sent.p_client_fingerprint, `user:${USER.id}`);
  assert.ok(
    calls.every((c) => !JSON.stringify(c.headers).includes(SERVICE_KEY)),
    'no request may carry the service-role key'
  );

  calls = [];
  rpcResponder = () => ({
    status: 500,
    json: { code: 'XX000', message: 'boom' },
  });
  res = await POST(post('/api/v1/rate/watchlist', body, GOOD_TOKEN) as Req);
  assert.equal(res.status, 502);
  assert.equal((await res.json()).ok, false);

  calls = [];
  rpcResponder = () => ({
    status: 404,
    json: { code: 'PGRST202', message: 'Could not find the function' },
  });
  res = await POST(post('/api/v1/rate/watchlist', body, GOOD_TOKEN) as Req);
  assert.equal(res.status, 200);
  const pending = await res.json();
  assert.equal(pending.ok, true);
  assert.equal(pending.persistedInCloud, false);

  // Deliberate rejections from the DOS-Me price alert auth gate.
  for (const [sqlstate, status, code] of [
    ['22023', 422, 'EMAIL_NOT_VERIFIED'],
    ['42501', 403, 'FORBIDDEN'],
    ['54000', 429, 'RATE_LIMITED'],
    ['P0002', 404, 'NOT_FOUND'],
  ] as const) {
    rpcResponder = () => ({
      status: 400,
      json: { code: sqlstate, message: 'rejected by rpc' },
    });
    res = await POST(post('/api/v1/rate/watchlist', body, GOOD_TOKEN) as Req);
    assert.equal(res.status, status, `SQLSTATE ${sqlstate}`);
    const rejected = await res.json();
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, code);
    assert.notEqual(rejected.error, 'rejected by rpc');
  }

  console.log(
    '  ✅ POST /api/v1/rate/watchlist requires a user, ignores client-chosen email and reports failures'
  );
}

function testSharedDataClients() {
  const distDir = path.resolve(
    __dirname,
    '../../../../../../../../packages/shared-data/dist'
  );
  const script = `
    const root = await import(${JSON.stringify(`file:///${distDir.replace(/\\/g, '/')}/index.js`)});
    const server = await import(${JSON.stringify(`file:///${distDir.replace(/\\/g, '/')}/server.js`)});
    let threw = false;
    try { root.getPublicClient(); } catch { threw = true; }
    console.log(JSON.stringify({
      rootHasAdmin: ['getAdminClient', 'getRateClient', 'getDosafeClient'].some((k) => k in root),
      serverHasAdmin: typeof server.getRateClient === 'function',
      publicThrowsWithoutAnon: threw,
    }));
  `;
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  delete env.SUPABASE_ANON_KEY;
  env.SUPABASE_URL = SUPABASE_URL;
  // eslint-disable-next-line no-restricted-syntax -- a fake key, set so the test can prove no request carries it
  env.SUPABASE_SECRET_KEY = SERVICE_KEY;
  const out = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', script],
    {
      env,
      encoding: 'utf-8',
    }
  );
  assert.equal(out.status, 0, out.stderr);
  const result = JSON.parse(out.stdout.trim().split('\n').pop() || '{}');
  assert.equal(
    result.rootHasAdmin,
    false,
    '@repo/shared-data root must not export service-role clients'
  );
  assert.equal(
    result.serverHasAdmin,
    true,
    '@repo/shared-data/server must export service-role clients'
  );
  assert.equal(
    result.publicThrowsWithoutAnon,
    true,
    'getPublicClient must throw instead of falling back to the service-role key'
  );
  console.log(
    '  ✅ @repo/shared-data keeps service-role clients behind /server and never falls back to them'
  );
}

/** Builds the Cookie header the web app's @supabase/ssr browser client would send. */
async function cookieSessionHeader(): Promise<string> {
  const { createServerClient } = await import('@supabase/ssr');
  const jar = new Map<string, string>();
  const client = createServerClient(SUPABASE_URL, ANON_KEY, {
    cookies: {
      getAll: () => [...jar].map(([name, value]) => ({ name, value })),
      setAll: (cookies) => {
        for (const { name, value } of cookies) jar.set(name, value);
      },
    },
  });
  const { error } = await client.auth.setSession({
    access_token: COOKIE_JWT,
    refresh_token: 'test-refresh-token',
  });
  assert.equal(error, null, 'setSession must store the cookie session');
  assert.ok(
    jar.size > 0,
    'the session must be written to sb-*-auth-token cookies'
  );
  return [...jar].map(([n, v]) => `${n}=${v}`).join('; ');
}

function postWithCookies(
  url: string,
  body: unknown,
  cookie: string,
  origin?: string
) {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Cookie: cookie,
    Host: 'localhost',
  };
  if (origin) headers.Origin = origin;
  return new Request(`http://localhost${url}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

async function testCookieSessions() {
  const { POST } = await import('../watchlist/route');
  type Req = Parameters<typeof POST>[0];
  const body = { slug: 'apple-iphone-16-128gb', targetPrice: 19000000 };
  const cookie = await cookieSessionHeader();
  rpcResponder = () => ({
    status: 200,
    json: { id: 'alert-2', target_price: 19000000 },
  });

  calls = [];
  let res = await POST(
    postWithCookies(
      '/api/v1/rate/watchlist',
      body,
      cookie,
      'http://localhost'
    ) as Req
  );
  assert.equal(res.status, 200, 'a same-origin cookie session is accepted');
  assert.equal(
    res.headers.get('access-control-allow-origin'),
    '*',
    'POST /api/v1/rate/watchlist 200 response must include Access-Control-Allow-Origin: * (#402)'
  );
  const [rpc] = rpcCalls('upsert_price_alert');
  assert.ok(rpc, 'the RPC runs for the cookie session');
  assert.equal(
    rpc.headers.authorization,
    `Bearer ${COOKIE_JWT}`,
    'the RPC carries the cookie session JWT'
  );
  assert.equal(rpc.headers.apikey, ANON_KEY);
  assert.ok(
    calls.every((c) => !c.url.includes('/auth/v1/token')),
    'route handlers never refresh (and burn) the cookie session refresh token'
  );

  for (const origin of ['https://evil.example', undefined]) {
    calls = [];
    res = await POST(
      postWithCookies('/api/v1/rate/watchlist', body, cookie, origin) as Req
    );
    assert.equal(
      res.status,
      403,
      `cookie session from origin ${origin ?? '(none)'} is rejected`
    );
    assert.equal(
      res.headers.get('access-control-allow-origin'),
      '*',
      'authenticateRateRequest 403 rejection must include CORS headers (#402)'
    );
    assert.equal((await res.json()).code, 'CROSS_SITE');
    assert.equal(rpcCalls('upsert_price_alert').length, 0);
  }

  // Over MAX_VALID_VND_PRICE (1_000_000_000) must be rejected with 400 + CORS headers (#402)
  const overMaxPriceRes = await POST(
    postWithCookies(
      '/api/v1/rate/watchlist',
      { slug: 'apple-iphone-16-128gb', targetPrice: 1_500_000_000 },
      cookie,
      'http://localhost'
    ) as Req
  );
  assert.equal(
    overMaxPriceRes.status,
    400,
    'targetPrice > MAX_VALID_VND_PRICE must return 400 (#402)'
  );
  assert.equal(overMaxPriceRes.headers.get('access-control-allow-origin'), '*');

  // Canonical slugs with dots or underscores must pass PriceAlertBodySchema (#402)
  const dotSlugRes = await POST(
    postWithCookies(
      '/api/v1/rate/watchlist',
      { slug: 'ipad-pro-12.9-m2_wifi', targetPrice: 22_000_000 },
      cookie,
      'http://localhost'
    ) as Req
  );
  assert.equal(
    dotSlugRes.status,
    200,
    'PriceAlertBodySchema must accept slugs with dots and underscores (#402)'
  );

  // Decimal PCT targetPrice (e.g. 5.15%) must preserve 2 decimals on bank-savings alerts
  calls = [];
  rpcResponder = (_fn, rpcBody) => ({
    status: 200,
    json: {
      id: 'alert-pct-1',
      target_price: (rpcBody as { p_target_price: number }).p_target_price,
    },
  });
  const pctAlertRes = await POST(
    postWithCookies(
      '/api/v1/rate/watchlist',
      { slug: 'vcb-online-12m', targetPrice: 5.15 },
      cookie,
      'http://localhost'
    ) as Req
  );
  assert.equal(pctAlertRes.status, 200);
  const [pctAlertRpc] = rpcCalls('upsert_price_alert');
  assert.equal(
    (pctAlertRpc?.body as { p_target_price?: number })?.p_target_price,
    5.15,
    'PCT watchlist alert must preserve 2-decimal precision instead of Math.round'
  );

  // Sub-0.5 VND targetPrice still rejects cleanly on VND products
  const subVndAlertRes = await POST(
    postWithCookies(
      '/api/v1/rate/watchlist',
      { slug: 'apple-iphone-16-128gb', targetPrice: 0.4 },
      cookie,
      'http://localhost'
    ) as Req
  );
  assert.equal(
    subVndAlertRes.status,
    400,
    'Sub-0.5 VND targetPrice rounds to 0 and must return 400'
  );

  // POST /api/reviews/[id]/vote also accepts same-origin @supabase/ssr cookies and rejects cross-site cookies (#402)
  const {
    POST: postVote,
    evaluateVoterEligibility: evaluateVoterEligibilityForTest,
  } = await import('@/app/api/reviews/[id]/vote/route');
  type VoteReq = Parameters<typeof postVote>[0];
  const reviewId = '11111111-2222-4333-8444-666666666666';

  const crossSiteVoteRes = await postVote(
    postWithCookies(
      `/api/reviews/${reviewId}/vote`,
      { voteType: 'up' },
      cookie,
      'https://evil.example'
    ) as VoteReq,
    { params: Promise.resolve({ id: reviewId }) }
  );
  assert.equal(
    crossSiteVoteRes.status,
    403,
    'POST /api/reviews/[id]/vote must reject cross-site cookie sessions with 403 (#402)'
  );
  assert.equal((await crossSiteVoteRes.json()).code, 'CROSS_SITE');

  // The database guard's 42501 is a 403 with the eligibility code, not a
  // generic 400 (DOS/Rate#771).
  const dbRejectedVoteRes = await postVote(
    new Request(`https://rate.vn/api/reviews/${reviewId}/vote`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${VOTER_TOKEN}`,
      },
      body: JSON.stringify({ voteType: 'up' }),
    }) as VoteReq,
    { params: Promise.resolve({ id: reviewId }) }
  );
  assert.equal(
    dbRejectedVoteRes.status,
    403,
    'POST /api/reviews/[id]/vote must answer 403 when the database rejects the voter (#771)'
  );
  assert.equal((await dbRejectedVoteRes.json()).code, 'VOTER_NOT_ELIGIBLE');

  // Another 42501 (say, a missing grant) is not blamed on the voter.
  voteRejectionMessage = 'permission denied for table review_votes';
  const grantErrorVoteRes = await postVote(
    new Request(`https://rate.vn/api/reviews/${reviewId}/vote`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${VOTER_TOKEN}`,
      },
      body: JSON.stringify({ voteType: 'up' }),
    }) as VoteReq,
    { params: Promise.resolve({ id: reviewId }) }
  );
  assert.equal(
    grantErrorVoteRes.status,
    400,
    'a 42501 that is not the eligibility guard must not answer VOTER_NOT_ELIGIBLE (#771)'
  );
  assert.equal((await grantErrorVoteRes.json()).code, 'VOTE_REJECTED');

  // The hourly vote limit answers like the other rate limits: a code and
  // Retry-After, the limit's one-hour window (DOS/Rate#1400).
  voteRejectionCode = '54000';
  voteRejectionMessage =
    'review_votes: rate limit exceeded (60 vote actions per hour)';
  const limitedVoteRes = await postVote(
    new Request(`https://rate.vn/api/reviews/${reviewId}/vote`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${VOTER_TOKEN}`,
      },
      body: JSON.stringify({ voteType: 'up' }),
    }) as VoteReq,
    { params: Promise.resolve({ id: reviewId }) }
  );
  assert.equal(limitedVoteRes.status, 429);
  assert.equal(limitedVoteRes.headers.get('retry-after'), '3600');
  assert.equal(limitedVoteRes.headers.get('ratelimit-limit'), '60');
  assert.equal(limitedVoteRes.headers.get('ratelimit-policy'), '60;w=3600');
  assert.equal((await limitedVoteRes.json()).code, 'RATE_LIMIT_EXCEEDED');
  voteRejectionCode = '42501';

  // The same vote again writes nothing, so it cannot flush caches (#1306).
  calls.length = 0;
  await postVote(
    new Request(`https://rate.vn/api/reviews/${reviewId}/vote`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${SAME_VOTE_TOKEN}`,
      },
      body: JSON.stringify({ voteType: 'up' }),
    }) as VoteReq,
    { params: Promise.resolve({ id: reviewId }) }
  );
  assert.ok(
    calls.some(
      (c) => c.method === 'GET' && c.url.includes('/rest/v1/review_votes')
    ),
    'the stored vote is read first (#1306)'
  );
  assert.ok(
    !calls.some(
      (c) => c.method === 'POST' && c.url.includes('/rest/v1/review_votes')
    ),
    'an unchanged vote is not written again (#1306)'
  );
  // A report over a stored up-vote changes the vote (it clears it): written.
  calls.length = 0;
  await postVote(
    new Request(`https://rate.vn/api/reviews/${reviewId}/vote`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${SAME_VOTE_TOKEN}`,
      },
      body: JSON.stringify({ voteType: 'report', reportReason: 'spam' }),
    }) as VoteReq,
    { params: Promise.resolve({ id: reviewId }) }
  );
  assert.ok(
    calls.some(
      (c) => c.method === 'POST' && c.url.includes('/rest/v1/review_votes')
    ),
    'a report over an up-vote is written (#1306)'
  );

  // A report with a reason that is present but unknown is refused, not
  // stored as spam (#1963); nothing is read or written.
  for (const badBody of [
    { voteType: 'report', reportReason: 'not-a-reason' },
    { voteType: 'report', reason: 'typo' },
    { voteType: 'report', reportReason: '' },
    { voteType: 'report', reportReason: 42 },
  ]) {
    calls.length = 0;
    const badReasonRes = await postVote(
      new Request(`https://rate.vn/api/reviews/${reviewId}/vote`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${SAME_VOTE_TOKEN}`,
        },
        body: JSON.stringify(badBody),
      }) as VoteReq,
      { params: Promise.resolve({ id: reviewId }) }
    );
    assert.equal(
      badReasonRes.status,
      400,
      `an invalid report reason must answer 400 (#1963): ${JSON.stringify(badBody)}`
    );
    assert.equal((await badReasonRes.json()).code, 'INVALID_REPORT_REASON');
    assert.ok(
      !calls.some((c) => c.url.includes('/rest/v1/review_votes')),
      'an invalid report reason must not touch review_votes (#1963)'
    );
  }
  // An absent reason keeps the spam default, and a valid one is stored as is.
  for (const [body, expected] of [
    [{ voteType: 'report' }, 'spam'],
    [{ voteType: 'report', reportReason: ' FAKE ' }, 'fake'],
  ] as const) {
    calls.length = 0;
    const okReportRes = await postVote(
      new Request(`https://rate.vn/api/reviews/${reviewId}/vote`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${SAME_VOTE_TOKEN}`,
        },
        body: JSON.stringify(body),
      }) as VoteReq,
      { params: Promise.resolve({ id: reviewId }) }
    );
    assert.notEqual(okReportRes.status, 400, JSON.stringify(body));
    const reportWrite = calls.find(
      (c) => c.method === 'POST' && c.url.includes('/rest/v1/review_votes')
    );
    assert.equal(
      (reportWrite?.body as { report_reason?: string } | null)?.report_reason,
      expected,
      `report_reason stored for ${JSON.stringify(body)} (#1963)`
    );
  }

  // An ineligible voter (no created_at, no confirmation) can still clear a vote.
  const clearRes = await postVote(
    new Request(`https://rate.vn/api/reviews/${reviewId}/vote`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${GOOD_TOKEN}`,
      },
      body: JSON.stringify({ voteType: 'clear' }),
    }) as VoteReq,
    { params: Promise.resolve({ id: reviewId }) }
  );
  assert.notEqual(
    (await clearRes.clone().json()).code,
    'VOTER_NOT_ELIGIBLE',
    'clearing a vote must not be refused for eligibility (#771)'
  );
  const clearCall = calls.find(
    (c) => c.method === 'DELETE' && c.url.includes('/rest/v1/review_votes')
  );
  assert.ok(clearCall, 'clear must reach the review_votes delete (#771)');
  assert.ok(
    clearCall.url.includes(`voter_id=eq.${USER.id}`) &&
      clearCall.url.includes(`review_id=eq.${reviewId}`),
    'clear must delete only the caller own vote on that review (#771)'
  );
  assert.match(
    clearCall.headers.prefer ?? '',
    /count=exact/,
    'clear must count deleted rows, so an empty clear does not flush caches (#771)'
  );
  voteRejectionMessage =
    'review_votes: account is not eligible to vote on reviews';

  // The route's own gate: a missing confirmation field or created_at fails
  // closed (the auth server omits null fields).
  assert.equal(
    evaluateVoterEligibilityForTest({ created_at: '2026-01-01T00:00:00Z' })
      .eligible,
    false,
    'evaluateVoterEligibility must reject an account with no confirmation field (#771)'
  );
  assert.equal(
    evaluateVoterEligibilityForTest({
      email_confirmed_at: '2026-01-01T00:00:00Z',
    }).eligible,
    false,
    'evaluateVoterEligibility must reject an account with no created_at (#771)'
  );
  assert.equal(
    evaluateVoterEligibilityForTest({
      created_at: '2026-01-01T00:00:00Z',
      phone_confirmed_at: '2026-01-01T00:00:00Z',
    }).eligible,
    true,
    'evaluateVoterEligibility must accept a phone-confirmed account older than 7 days (#771)'
  );

  console.log(
    '  ✅ Cookie sessions (@supabase/ssr) work same-origin and are rejected cross-site'
  );
}

async function testFilterBoundsAndWatchlistPrices() {
  const {
    parseBoundedPositiveIntArrayParam,
    resolveWatchlistMasterPriceBounds,
  } = await import('@/server/rate/api-handler');

  assert.deepEqual(
    parseBoundedPositiveIntArrayParam(
      '8, 12, 16, 16.4, 8, -4, 0, NaN, 99999',
      2048,
      10
    ),
    [8, 12, 16],
    'parseBoundedPositiveIntArrayParam must deduplicate positive integers and filter out floats, non-positive, or > maxValue entries (#535)'
  );
  assert.deepEqual(
    parseBoundedPositiveIntArrayParam('1,2,3,4,5', 100, 3),
    [1, 2, 3],
    'parseBoundedPositiveIntArrayParam must cap output length at maxItems (#535)'
  );
  assert.equal(
    parseBoundedPositiveIntArrayParam('0,-5,99999,abc', 2048, 10),
    undefined,
    'parseBoundedPositiveIntArrayParam must return undefined when no valid numbers remain (#535)'
  );

  assert.deepEqual(
    resolveWatchlistMasterPriceBounds({
      min_price: 20_000_000,
      max_price: 25_000_000,
    }),
    { currentMinPrice: 20_000_000, currentMaxPrice: 25_000_000 },
    'resolveWatchlistMasterPriceBounds must preserve valid min_price and max_price (#535)'
  );
  assert.deepEqual(
    resolveWatchlistMasterPriceBounds({
      min_price: 25_000_000,
      max_price: 5_000_000_000, // corrupted > 1B VND
    }),
    { currentMinPrice: 25_000_000, currentMaxPrice: 25_000_000 },
    'resolveWatchlistMasterPriceBounds must fall back currentMaxPrice to currentMinPrice when max_price > MAX_VALID_VND_PRICE (#535)'
  );
  assert.deepEqual(
    resolveWatchlistMasterPriceBounds({
      min_price: 25_000_000,
      max_price: 19_000_000, // inverted < min_price
    }),
    { currentMinPrice: 25_000_000, currentMaxPrice: 25_000_000 },
    'resolveWatchlistMasterPriceBounds must clamp inverted max_price < min_price to currentMinPrice (#535)'
  );
  assert.deepEqual(
    resolveWatchlistMasterPriceBounds(
      {
        min_price: 0,
        max_price: -100,
      },
      21_500_000
    ),
    { currentMinPrice: 21_500_000, currentMaxPrice: 21_500_000 },
    'resolveWatchlistMasterPriceBounds must fall back to bestOfferPrice when master prices are non-positive (#535)'
  );
  assert.deepEqual(
    resolveWatchlistMasterPriceBounds({
      min_price: 0,
      max_price: -100,
    }),
    { currentMinPrice: 0, currentMaxPrice: 0 },
    'resolveWatchlistMasterPriceBounds must return 0 for non-positive prices without bestOfferPrice (#535)'
  );

  console.log(
    '  ✅ Product filter positive-int array bounds & watchlist master price clamping verified (#535)'
  );
}

async function testDealRadarAndApiRouteGuards() {
  const { computeCrossPlatformDealRadarFromData } =
    await import('@/server/rate/deals');
  const { buildRadarIndex, radarExportFields, selectMerchantRadar } =
    await import('@/lib/deal-radar');
  const { GET: getLookup } = await import('@/app/api/v1/rate/lookup/route');

  const radarResponse = computeCrossPlatformDealRadarFromData(
    [
      {
        master: {
          id: MASTER_ID,
          slug: 'galaxy-s24-ultra',
          name: 'Samsung Galaxy S24 Ultra',
          brand: 'Samsung',
          model: 'Galaxy S24 Ultra',
          expert_rating: 99,
          user_rating_weighted: Number.NaN,
          average_rating: 0,
        } as unknown as Parameters<
          typeof computeCrossPlatformDealRadarFromData
        >[0][number]['master'],
        offers: [
          {
            id: 'offer-1',
            platform: 'shopee',
            url: 'https://shopee.vn/product/100/200',
            price_current: 24_000_000,
            price_original: 28_000_000,
            merchant: {
              id: 'shop-1',
              name: 'Official Store',
              is_official: true,
              risk_score: -50,
            },
          },
          {
            id: 'offer-2',
            platform: 'lazada',
            url: 'https://www.lazada.vn/products/s24-i123.html',
            price_current: 26_000_000,
            price_original: 32_000_000,
            merchant: {
              id: 'shop-2',
              name: 'Retail Store',
              is_official: false,
              risk_score: 500,
            },
          },
        ] as unknown as Parameters<
          typeof computeCrossPlatformDealRadarFromData
        >[0][number]['offers'],
      },
    ],
    { limit: 2.9 }
  );
  assert.equal(radarResponse.genuineDeals.length, 1);
  assert.equal(
    radarResponse.genuineDeals[0]!.jreviewsScore10,
    null,
    'computeCrossPlatformDealRadarFromData must sanitize out-of-range (>10) or NaN ratings to null (#544)'
  );
  assert.equal(
    radarResponse.genuineDeals[0]!.merchantRiskScore,
    0,
    'resolveEffectiveMerchantRisk must clamp negative merchant risk scores to 0 (#544)'
  );
  assert.equal(
    radarResponse.fakeSaleTraps.length,
    1,
    'computeCrossPlatformDealRadarFromData must detect inflated fake sale trap (#544)'
  );
  assert.equal(
    radarResponse.fakeSaleTraps[0]!.merchantRiskScore,
    100,
    'resolveEffectiveMerchantRisk must clamp merchant risk scores >100 to 100 (#544)'
  );

  // Deal radar UI helpers must guard against NaN/Infinity/out-of-bounds percentages (#544)
  const malformedPayload: typeof radarResponse = {
    ...radarResponse,
    genuineDeals: [
      {
        ...radarResponse.genuineDeals[0]!,
        savingsVsMedianPct: Number.POSITIVE_INFINITY,
      },
    ],
    priceSpreadLeaders: [
      {
        ...radarResponse.priceSpreadLeaders[0]!,
        spreadPct: Number.NaN,
      },
    ],
  };
  const index = buildRadarIndex(malformedPayload);
  const sig = index.get('galaxy-s24-ultra');
  assert.ok(sig);
  assert.equal(
    sig.savingsPct,
    0,
    'buildRadarIndex must clamp non-finite savingsVsMedianPct to 0 (#544)'
  );
  assert.equal(
    sig.spreadPct,
    0,
    'buildRadarIndex must clamp NaN spreadPct to 0 (#544)'
  );
  const exportFields = radarExportFields({
    ...sig,
    savingsPct: Number.NaN,
    fakeMarkupPct: Number.POSITIVE_INFINITY,
    spreadPct: 99_999,
  });
  assert.equal(exportFields.savingsPct, 0);
  assert.equal(exportFields.fakeMarkupPct, 0);
  assert.equal(exportFields.spreadPct, 10_000);
  assert.equal(
    selectMerchantRadar(malformedPayload, {
      id: 'shop-1',
      name: 'Official Store',
    }).bestSavingsPct,
    0,
    'selectMerchantRadar must clamp non-finite savingsVsMedianPct to 0 (#544)'
  );

  // GET /api/v1/rate/lookup 400 response must include PUBLIC_API_CORS_HEADERS (#544)
  type LookupReq = Parameters<typeof getLookup>[0];
  const badLookupRes = await getLookup({
    nextUrl: new URL('http://localhost/api/v1/rate/lookup'),
    headers: new Headers(),
  } as unknown as LookupReq);
  assert.equal(badLookupRes.status, 400);
  assert.equal(
    badLookupRes.headers.get('Access-Control-Allow-Origin'),
    '*',
    'GET /api/v1/rate/lookup 400 response must include CORS headers (#544)'
  );

  console.log(
    '  ✅ Deal Radar numeric bounds & lookup 400 CORS headers verified (#544)'
  );
}

async function testLeaderboardEngineAndMerchantDirectoryGuards() {
  const {
    scoreMasterProductForLeaderboard,
    rankMasterProductsForLeaderboard,
    comparePositiveMinPrices,
  } = await import('@/lib/leaderboard-engine');
  const {
    DEFAULT_MERCHANT_DIRECTORY_FILTERS,
    summarizeMerchantDirectory,
    pageMerchantDirectory,
  } = await import('@/lib/merchant-directory');

  const scored = scoreMasterProductForLeaderboard({
    id: MASTER_ID,
    slug: 'iphone-16-pro-max',
    name: 'iPhone 16 Pro Max',
    brand: 'Apple',
    model: 'iPhone 16 Pro Max',
    user_rating_weighted: 999,
    expert_rating: Number.POSITIVE_INFINITY,
    authentic_review_count: -5,
    total_reviews: 12,
    min_price: 30_000_000,
    max_price: 20_000_000,
    merchant_count: -3,
  } as unknown as Parameters<typeof scoreMasterProductForLeaderboard>[0]);

  assert.equal(
    scored.userScore5,
    0,
    'scoreMasterProductForLeaderboard must reject user_rating_weighted > 10 (#552)'
  );
  assert.equal(
    scored.expertScore10,
    null,
    'scoreMasterProductForLeaderboard must reject non-finite expert_rating (#552)'
  );
  assert.equal(
    scored.authenticReviewCount,
    12,
    'scoreMasterProductForLeaderboard must fall back to safeTotal when authentic_review_count <= 0 (#552)'
  );
  assert.equal(
    scored.maxPrice,
    30_000_000,
    'scoreMasterProductForLeaderboard must clamp maxPrice >= minPrice (#552)'
  );
  assert.equal(
    scored.merchantCount,
    0,
    'scoreMasterProductForLeaderboard must clamp negative merchant_count to 0 (#552)'
  );

  const ranked = rankMasterProductsForLeaderboard(
    [
      {
        id: 'm-1',
        slug: 'p-1',
        name: 'Phone 1',
        brand: 'Apple',
        model: 'P1',
        user_rating_weighted: 4.8,
        min_price: 20_000_000,
        max_price: 22_000_000,
      },
      {
        id: 'm-2',
        slug: 'p-2',
        name: 'Phone 2',
        brand: 'Apple',
        model: 'P2',
        user_rating_weighted: 4.6,
        min_price: 18_000_000,
        max_price: 19_000_000,
      },
    ] as unknown as Parameters<typeof rankMasterProductsForLeaderboard>[0],
    { limit: 1.9 }
  );
  assert.equal(
    ranked.length,
    1,
    'rankMasterProductsForLeaderboard must floor fractional limit (#552)'
  );
  assert.equal(
    comparePositiveMinPrices(5_000_000_000, 20_000_000),
    'B',
    'comparePositiveMinPrices must treat prices > 1B VND as invalid (#552)'
  );

  const merchants = [
    {
      id: 's-1',
      platform: 'shopee',
      platform_shop_id: 'shop-1',
      name: 'Store 1',
      is_official: true,
      trust_score: Number.NaN,
      review_risk_score: -10,
      product_count: 5,
      follower_count: 1000,
    },
    {
      id: 's-2',
      platform: 'lazada',
      platform_shop_id: 'shop-2',
      name: 'Store 2',
      is_official: false,
      trust_score: 90,
      review_risk_score: 5,
      product_count: 10,
      follower_count: 500,
    },
  ] as unknown as Parameters<typeof summarizeMerchantDirectory>[0];

  const dirSummary = summarizeMerchantDirectory(merchants);
  assert.equal(
    dirSummary.avgTrust,
    45,
    'summarizeMerchantDirectory must clamp NaN trust_score to 0 instead of returning NaN avgTrust (#552)'
  );
  const pagedNan = pageMerchantDirectory(
    merchants,
    DEFAULT_MERCHANT_DIRECTORY_FILTERS,
    Number.NaN,
    Number.NaN
  );
  assert.equal(
    pagedNan.items.length,
    2,
    'pageMerchantDirectory must fall back to offset=0 and MERCHANT_PAGE_SIZE when offset/limit are NaN (#552)'
  );

  console.log(
    '  ✅ Leaderboard engine score/price bounds & merchant directory NaN/pagination guards verified (#552)'
  );
}

async function testRateApiTrustAndOfferBounds() {
  console.log(
    '→ Rate API review trust, dual score, star anomaly, and offer mapping bounds (#557)'
  );
  const {
    computeWilsonLowerBound,
    evaluateReviewTrustAssessment,
    computeCombinedDualScore,
    detectStarDistributionAnomaly,
    computeJReviewsWeight,
    computeBayesianRatingSummary,
    mapTrustViewRowToMerchantOffer,
    mapOfferRowToMerchantOffer,
    filterAndSortMerchants,
  } = await import('../../../../../lib/rate-api');

  assert.equal(
    Number.isFinite(computeWilsonLowerBound(10, 2, Number.NaN)),
    true,
    'computeWilsonLowerBound must fall back to z=1.96 when z is NaN (#557)'
  );
  assert.equal(
    Number.isFinite(computeWilsonLowerBound(10, 2, -5)),
    true,
    'computeWilsonLowerBound must fall back to z=1.96 when z <= 0 (#557)'
  );

  const trustNanVotes = evaluateReviewTrustAssessment({
    rating_star: 5,
    comment: 'Máy dùng rất mượt, pin 5000mAh trụ tốt cả ngày.',
    reviewer_type: 'user',
    upvotes: Number.POSITIVE_INFINITY,
    downvotes: Number.POSITIVE_INFINITY,
    report_count: Number.NaN,
    flag_category: 'authentic',
    verdict: 'authentic',
    include_in_rating: true,
    signals: null,
  });
  assert.equal(
    Number.isFinite(trustNanVotes.breakdown.community),
    true,
    'evaluateReviewTrustAssessment must clamp non-finite vote counts so community factor stays finite (#557)'
  );
  assert.equal(
    Number.isFinite(trustNanVotes.breakdown.weight),
    true,
    'evaluateReviewTrustAssessment must produce finite weight on non-finite vote counts (#557)'
  );

  const dualInf = computeCombinedDualScore({
    userScore: Number.POSITIVE_INFINITY,
    expertScore: 99,
    userConfidence: Number.NaN,
    fallbackAverage: -5,
  });
  assert.equal(
    dualInf.overall,
    0,
    'computeCombinedDualScore must reject non-finite or >10 scores and negative fallbackAverage (#557)'
  );

  const anomalyWithZeroStarRow = detectStarDistributionAnomaly([
    { rating_star: 0, comment: '', flag_category: 'authentic' },
    { rating_star: 5, comment: 'Ok', flag_category: 'authentic' },
    { rating_star: 5, comment: 'Tốt', flag_category: 'authentic' },
    { rating_star: 5, comment: 'Tuyệt vời', flag_category: 'authentic' },
    { rating_star: 5, comment: 'Rất hài lòng', flag_category: 'authentic' },
    { rating_star: 5, comment: '', flag_category: 'authentic' },
  ]);
  assert.equal(
    anomalyWithZeroStarRow.isAnomalous,
    true,
    'detectStarDistributionAnomaly must ignore unrated (0-star) rows instead of counting them as <=3 critical reviews (#557)'
  );
  assert.equal(anomalyWithZeroStarRow.fiveStarRatioPct, 100);

  assert.equal(
    computeJReviewsWeight({
      upvotes: Number.POSITIVE_INFINITY,
      downvotes: Number.POSITIVE_INFINITY,
      reports: Number.NaN,
      flagCategory: 'authentic',
      verdict: 'authentic',
      includeInRating: true,
    }),
    1,
    'computeJReviewsWeight must clamp non-finite vote/report counts instead of returning NaN (#557)'
  );

  const bayesInf = computeBayesianRatingSummary(
    [
      {
        rating_star: 5,
        helpfulness_weight: Number.POSITIVE_INFINITY,
        include_in_rating: true,
      },
    ],
    99
  );
  assert.equal(
    bayesInf.bayesianRating,
    0,
    'computeBayesianRatingSummary must ignore non-finite weights and reject fallbackWeightedRating > 5 (#557)'
  );

  const mappedTrustOffer = mapTrustViewRowToMerchantOffer({
    id: 'off-1',
    merchant_id: 'm-1',
    platform: 'shopee',
    title: 'iPhone 16 Pro 256GB',
    price_current: 5_000_000_000,
    price_original: 6_000_000_000,
    stock: -5,
    rating_star: 9,
    rating_count: -10,
    url: 'https://shopee.vn/product/1/2',
    threat_risk_score: 250,
    threat_source: 'dosafe',
    dosafe_risk_score: -20,
    review_risk_score: Number.NaN,
  });
  assert.equal(mappedTrustOffer.price_current, 0);
  assert.equal(mappedTrustOffer.rating_star, 5);
  assert.equal(mappedTrustOffer.stock, 0);
  // Clamping: negative dosafe_risk_score clamps to 0, and leaky threat_risk_score
  // is ignored so combined risk falls back to non-official baseline (15) (#4817).
  assert.equal(mappedTrustOffer.merchant.dosafe_risk_score, 0);
  assert.equal(mappedTrustOffer.merchant.risk_score, 15);

  const mappedTrustOfferHigh = mapTrustViewRowToMerchantOffer({
    id: 'off-1b',
    merchant_id: 'm-1b',
    platform: 'shopee',
    title: 'iPhone 16 Pro 256GB',
    price_current: 25_000_000,
    price_original: 27_000_000,
    stock: 2,
    rating_star: 4.5,
    rating_count: 10,
    url: 'https://shopee.vn/product/1/3',
    threat_source: 'dosafe',
    dosafe_risk_score: 250,
    review_risk_score: Number.NaN,
  });
  assert.equal(mappedTrustOfferHigh.merchant.dosafe_risk_score, 100);
  assert.equal(mappedTrustOfferHigh.merchant.risk_score, 100);

  const mappedRawOfferUnverified = mapOfferRowToMerchantOffer({
    id: 'off-2',
    platform: 'lazada',
    title: 'Galaxy S24 Ultra',
    price_current: 25_990_000,
    price_original: 29_990_000,
    stock: 10,
    rating_star: 4.8,
    rating_count: 20,
    url: 'https://www.lazada.vn/products/p-i123.html',
    merchants: {
      id: 'm-2',
      name: 'Mall',
      platform: 'lazada',
      is_official: true,
      rating_star: 8,
      follower_count: -50,
      risk_score: 180,
    },
  });
  assert.equal(mappedRawOfferUnverified.merchant.rating_star, 5);
  assert.equal(mappedRawOfferUnverified.merchant.follower_count, 0);
  // Strict DOSafe provenance gate (#4817): stale merchants.risk_score without
  // threat_source must never be promoted to DOSafe or combined risk.
  assert.equal(mappedRawOfferUnverified.merchant.dosafe_risk_score, null);
  assert.equal(mappedRawOfferUnverified.merchant.risk_score, null);

  const mappedRawOfferVerified = mapOfferRowToMerchantOffer({
    id: 'off-2b',
    platform: 'lazada',
    title: 'Galaxy S24 Ultra',
    price_current: 25_990_000,
    price_original: 29_990_000,
    stock: 10,
    rating_star: 4.8,
    rating_count: 20,
    url: 'https://www.lazada.vn/products/p-i123.html',
    merchants: {
      id: 'm-2b',
      name: 'Mall',
      platform: 'lazada',
      is_official: true,
      rating_star: 8,
      follower_count: -50,
      threat_source: 'dosafe',
      risk_score: 180,
    },
  });
  assert.equal(mappedRawOfferVerified.merchant.dosafe_risk_score, 100);
  assert.equal(mappedRawOfferVerified.merchant.risk_score, 100);

  const slicedMerchants = filterAndSortMerchants(
    [
      {
        id: 'm1',
        platform: 'shopee',
        platform_shop_id: 's1',
        name: 'Shop 1',
        slug: null,
        url: null,
        is_official: true,
        rating_star: 4.9,
        follower_count: 100,
        location: null,
        dosafe_risk_score: 0,
        review_risk_score: 0,
        risk_score: 0,
        trust_score: 100,
        product_count: 5,
        min_price: 1000,
        max_price: 2000,
        review_risk_breakdown: {
          total_reviews: 0,
          authentic_count: 0,
          coin_spam_count: 0,
          seeding_fake_count: 0,
          sabotage_or_bombing_count: 0,
          suspicious_ratio_pct: 0,
        },
        updated_at: null,
      },
      {
        id: 'm2',
        platform: 'shopee',
        platform_shop_id: 's2',
        name: 'Shop 2',
        slug: null,
        url: null,
        is_official: false,
        rating_star: 4.8,
        follower_count: 50,
        location: null,
        dosafe_risk_score: 0,
        review_risk_score: 0,
        risk_score: 0,
        trust_score: 90,
        product_count: 3,
        min_price: 1000,
        max_price: 2000,
        review_risk_breakdown: {
          total_reviews: 0,
          authentic_count: 0,
          coin_spam_count: 0,
          seeding_fake_count: 0,
          sabotage_or_bombing_count: 0,
          suspicious_ratio_pct: 0,
        },
        updated_at: null,
      },
    ],
    { limit: 1.8 }
  );
  assert.equal(
    slicedMerchants.length,
    1,
    'filterAndSortMerchants must floor fractional limit (#557)'
  );

  console.log(
    '  ✅ Rate API review trust, dual score, star anomaly, and offer mapping bounds verified (#557)'
  );
}

async function testRequestAuthAndRouteBounds() {
  console.log(
    '→ Request auth Bearer/Origin parsing, voter eligibility, and review/OpenAPI bounds (#578)'
  );
  const { readBearerToken, isSameOriginRequest } =
    await import('@/server/rate/request-auth');
  const { evaluateVoterEligibility } =
    await import('@/app/api/reviews/[id]/vote/route');
  const { toReviewItem } = await import('@/app/api/v1/rate/reviews/route');
  const { normalizeOpenApiServerOrigin, buildRateOpenApiSpec } =
    await import('@/server/rate/openapi');

  assert.equal(
    readBearerToken(
      new Request('https://rate.vn/api/v1/rate/reviews', {
        headers: { Authorization: 'bearer eyJhbGciOiJIUzI1NiJ9.payload.sig' },
      })
    ),
    'eyJhbGciOiJIUzI1NiJ9.payload.sig',
    'readBearerToken must accept case-insensitive Bearer prefix per RFC 6750 (#578)'
  );
  assert.equal(
    readBearerToken(
      new Request('https://rate.vn/api/v1/rate/reviews', {
        headers: { Authorization: `Bearer ${'a'.repeat(5000)}` },
      })
    ),
    '',
    'readBearerToken must reject oversized tokens > 4096 chars (#578)'
  );
  assert.equal(
    readBearerToken(
      new Request('https://rate.vn/api/v1/rate/reviews', {
        headers: { Authorization: 'Bearer tok with space' },
      })
    ),
    '',
    'readBearerToken must reject tokens containing inner whitespace (#578)'
  );

  assert.equal(
    isSameOriginRequest(
      new Request('https://rate.vn/api/v1/rate/reviews', {
        headers: {
          Origin: 'https://RATE.VN',
          'X-Forwarded-Host': 'rate.vn, proxy.internal',
        },
      })
    ),
    true,
    'isSameOriginRequest must extract the first host from comma-separated X-Forwarded-Host and compare case-insensitively (#578)'
  );

  assert.equal(
    evaluateVoterEligibility({
      created_at: 'not-a-valid-timestamp',
      email_confirmed_at: '2026-01-01T00:00:00Z',
    }).eligible,
    false,
    'evaluateVoterEligibility must reject unparseable non-empty created_at strings (#578)'
  );

  const sanitizedReview = toReviewItem(
    {
      id: 'rev-1',
      author_name: 'Tester',
      rating_star: 99,
      comment: 'Đánh giá chi tiết sản phẩm dùng tốt.',
      helpfulness_weight: 50,
      fake_probability: 9.5,
      criteria_ratings: ['invalid-array'],
    },
    { screen: 4.5, performance: 5 }
  );
  assert.equal(sanitizedReview.rating_star, 5);
  assert.equal(sanitizedReview.helpfulness_weight, 10);
  assert.equal(sanitizedReview.fake_probability, 1);
  assert.deepEqual(sanitizedReview.criteria_ratings, {
    screen: 4.5,
    performance: 5,
  });

  assert.equal(
    normalizeOpenApiServerOrigin('javascript:alert(1)'),
    'https://rate.vn',
    'normalizeOpenApiServerOrigin must reject non-http(s) protocols (#578)'
  );
  assert.equal(
    buildRateOpenApiSpec('https://api.rate.vn/some/path?x=1').servers[0]?.url,
    'https://api.rate.vn',
    'buildRateOpenApiSpec must normalize server url to clean origin (#578)'
  );

  console.log(
    '  ✅ Request auth Bearer/Origin parsing, voter eligibility, and review/OpenAPI bounds verified (#578)'
  );
}

async function testExtensionAndInspectBounds() {
  const { extractStorageAndAmbiguity, ingestExtensionCrowdSignal } =
    await import('@/server/rate/extension');

  const tupleParsed = extractStorageAndAmbiguity({
    title: 'Laptop Asus Zenbook S 14 (Ultra 7, 32GB, 1TB)',
    selectedVariant: null,
  });
  assert.equal(tupleParsed.storageGb, 1024);
  assert.equal(tupleParsed.hasMultipleStorageInTitle, false);

  const rejectedPrice = await ingestExtensionCrowdSignal({
    platform: 'shopee',
    externalItemId: '29512841920',
    externalShopId: '88201679',
    url: 'https://shopee.vn/Dien-thoai-iPhone-16-i.88201679.29512841920',
    title: 'Điện thoại iPhone 16 Pro Max 256GB',
    price: 5_000_000_000,
    userConsentOptIn: true,
  });
  assert.equal(rejectedPrice.accepted, false);
  assert.equal(rejectedPrice.jobState, 'rejected_invalid_price');

  console.log(
    '  ✅ Extension RAM/ROM disambiguation and crowd ingest bounds verified (#580)'
  );
}

async function testMerchantCacheRevalidateAndDomainBounds() {
  const { isSafeRevalidationPath } = await import('@/server/rate/cache-tags');
  const { verifyRevalidateSecret } =
    await import('@/app/api/v1/rate/revalidate/route');
  const {
    resolveCompareDisplaySizeInch,
    resolveCompareRamGb,
    resolveCompareStorageGb,
    resolveCompareBatteryMah,
  } = await import('@/lib/rate-domain');
  const { discountVerdictCopy } = await import('@/lib/discount-verdict-copy');

  // 1. isSafeRevalidationPath control chars, query/fragment, and dot-dot segment guards
  assert.equal(
    isSafeRevalidationPath('/smartphones/apple-iphone-16-256gb'),
    true
  );
  assert.equal(isSafeRevalidationPath('/smartphones/../admin'), false);
  assert.equal(isSafeRevalidationPath('/smartphones?foo=1'), false);
  assert.equal(isSafeRevalidationPath('/smartphones#hash'), false);
  assert.equal(isSafeRevalidationPath('/smartphones\u0007bell'), false);
  assert.equal(isSafeRevalidationPath(null as unknown as string), false);

  // 2. verifyRevalidateSecret token length and inner whitespace guards
  assert.equal(
    verifyRevalidateSecret('valid-secret-token', 'valid-secret-token'),
    true
  );
  assert.equal(
    verifyRevalidateSecret('token with spaces', 'token with spaces'),
    false,
    'Token with inner whitespace must be rejected'
  );
  assert.equal(
    verifyRevalidateSecret('a'.repeat(513), 'a'.repeat(513)),
    false,
    'Token exceeding 512 chars must be rejected'
  );

  // 3. Compare spec resolvers upper domain bounds
  assert.equal(
    resolveCompareDisplaySizeInch({
      screen_size_inch: 999,
      specifications: {},
      key_specs: { screen: '6.7 inch' },
    }),
    6.7,
    'Over-ceiling screen_size_inch must fall back to valid key_specs.screen'
  );
  assert.equal(
    resolveCompareRamGb({
      ram_gb: 99999,
      specifications: {},
      key_specs: { ram: '12GB' },
    }),
    12,
    'Over-ceiling ram_gb must fall back to valid key_specs.ram'
  );
  assert.equal(
    resolveCompareStorageGb({
      storage_gb: 999999,
      specifications: {},
      key_specs: { storage: '2TB' },
    }),
    2048,
    'Over-ceiling storage_gb must fall back to valid key_specs.storage'
  );
  assert.equal(
    resolveCompareBatteryMah({
      battery_mah: 9999999,
      specifications: {},
      key_specs: { battery: '5000 mAh' },
    }),
    5000,
    'Over-ceiling battery_mah must fall back to valid key_specs.battery'
  );

  // 4. discountVerdictCopy Infinity / over-ceiling price & percentage clamping
  const copy = discountVerdictCopy(
    (key, vals) => `${key}:${JSON.stringify(vals ?? {})}`,
    {
      product_id: 'p1',
      merchant_name: 'Shop',
      platform: 'shopee',
      price_current: Number.POSITIVE_INFINITY,
      price_original: 9_000_000_000,
      claimed_discount_pct: Number.POSITIVE_INFINITY,
      real_discount_vs_median_pct: -20,
      historical_min_price: 0,
      historical_max_price: 10_000_000,
      historical_median_price: 9_000_000,
      observation_count: 3,
      verdict: 'suspicious_discount',
      badge_label: '',
      explanation: '',
    }
  );
  assert.ok(!copy.explanation.includes('Infinity'), copy.explanation);
  assert.ok(!copy.explanation.includes('∞'), copy.explanation);
  assert.ok(copy.explanation.includes('"claimed":"0"'), copy.explanation);
  assert.ok(copy.explanation.includes('"real":"0"'), copy.explanation);

  console.log(
    '  ✅ Merchant cache key deduplication, revalidate path/token guards, and compare/verdict bounds verified (#584)'
  );
}

async function testLeaderboardAllCategoryCompareUrl() {
  const { NextRequest } = await import('next/server');
  const { GET, OPTIONS } = await import('../leaderboard/route');

  const optRes = await OPTIONS();
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get('access-control-allow-origin'), '*');

  const CAT_PHONES = '77777777-8888-4777-8666-000000000001';
  const CAT_LAPTOPS = '77777777-8888-4777-8666-000000000002';
  const CAT_TABLETS = '77777777-8888-4777-8666-000000000003';
  const mkMaster = (
    idSuffix: string,
    slug: string,
    brand: string,
    categorySlug: 'smartphones' | 'laptops' | 'tablets',
    categoryId: string,
    rating: number
  ) => ({
    id: `99999999-8888-4777-8666-${idSuffix}`,
    category_id: categoryId,
    slug,
    name: slug,
    brand,
    model: slug,
    status: 'published',
    rating_score: rating,
    user_rating_weighted: rating,
    expert_rating: rating * 2,
    authentic_review_count: 10,
    total_reviews: 10,
    min_price: 20_000_000,
    max_price: 22_000_000,
    merchant_count: 2,
    metadata: { category_slug: categorySlug },
    specifications: { category_slug: categorySlug },
    key_specs: {},
  });

  const rows = [
    mkMaster(
      '000000000101',
      'alpha-phone-1',
      'AlphaBrand1811',
      'smartphones',
      CAT_PHONES,
      4.9
    ),
    mkMaster(
      '000000000102',
      'alpha-laptop-1',
      'AlphaBrand1811',
      'laptops',
      CAT_LAPTOPS,
      4.8
    ),
    mkMaster(
      '000000000103',
      'alpha-phone-2',
      'AlphaBrand1811',
      'smartphones',
      CAT_PHONES,
      4.7
    ),
    mkMaster(
      '000000000104',
      'alpha-phone-3',
      'AlphaBrand1811',
      'smartphones',
      CAT_PHONES,
      4.6
    ),
    mkMaster(
      '000000000201',
      'beta-laptop-1',
      'BetaBrand1811',
      'laptops',
      CAT_LAPTOPS,
      4.9
    ),
    mkMaster(
      '000000000202',
      'beta-phone-1',
      'BetaBrand1811',
      'smartphones',
      CAT_PHONES,
      4.8
    ),
    mkMaster(
      '000000000203',
      'beta-tablet-1',
      'BetaBrand1811',
      'tablets',
      CAT_TABLETS,
      4.7
    ),
    mkMaster(
      '000000000204',
      'beta-laptop-2',
      'BetaBrand1811',
      'laptops',
      CAT_LAPTOPS,
      4.6
    ),
    {
      ...mkMaster(
        '000000000301',
        'gamma-phone-256gb',
        'GammaBrand1811',
        'smartphones',
        CAT_PHONES,
        4.9
      ),
      item_id: '11111111-1111-4111-8111-000000001811',
    },
    mkMaster(
      '000000000302',
      'gamma-laptop-1',
      'GammaBrand1811',
      'laptops',
      CAT_LAPTOPS,
      4.8
    ),
    {
      ...mkMaster(
        '000000000303',
        'gamma-phone-128gb',
        'GammaBrand1811',
        'smartphones',
        CAT_PHONES,
        4.7
      ),
      item_id: '11111111-1111-4111-8111-000000001811',
    },
  ];

  const savedRpcResponder = rpcResponder;
  const savedItemFlag = process.env.RATE_ITEM_MODEL;
  try {
    rpcResponder = (name, rpcBody) => {
      if (name === 'search_master_products') {
        const args = (rpcBody ?? {}) as { p_offset?: number };
        return Number(args.p_offset ?? 0) > 0
          ? { status: 200, json: [] }
          : { status: 200, json: rows };
      }
      return { status: 200, json: [] };
    };

    // 1. category=all where #1 and #3 are smartphones and #2 is laptops:
    // compare_top_3_url filters out cross-category #2 instead of sending a laptop slug to /compare?cat=smartphones.
    let res = await GET(
      new NextRequest(
        'http://localhost/api/v1/rate/leaderboard?category=all&brand=AlphaBrand1811'
      )
    );
    assert.equal(res.status, 200);
    let body = await res.json();
    assert.deepEqual(
      body.podium_top_3.map((x: { slug: string }) => x.slug),
      ['alpha-phone-1', 'alpha-laptop-1', 'alpha-phone-2']
    );
    assert.equal(
      body.compare_top_3_url,
      '/compare?cat=smartphones&slugs=alpha-phone-1,alpha-phone-2'
    );
    assert.equal(body.data.compare_top_3_url, body.compare_top_3_url);

    // 2. category=all where #1, #2, #3 are all distinct categories:
    // fewer than 2 podium items match compareCategory, so compare_top_3_url is null.
    res = await GET(
      new NextRequest(
        'http://localhost/api/v1/rate/leaderboard?category=all&brand=BetaBrand1811'
      )
    );
    assert.equal(res.status, 200);
    body = await res.json();
    assert.deepEqual(
      body.podium_top_3.map((x: { slug: string }) => x.slug),
      ['beta-laptop-1', 'beta-phone-1', 'beta-tablet-1']
    );
    assert.equal(body.compare_top_3_url, null);
    assert.equal(body.data.compare_top_3_url, null);

    // 3. Single-category leaderboard keeps all 3 same-category podium slugs.
    res = await GET(
      new NextRequest(
        'http://localhost/api/v1/rate/leaderboard?category=smartphones&brand=AlphaBrand1811'
      )
    );
    assert.equal(res.status, 200);
    body = await res.json();
    assert.equal(
      body.compare_top_3_url,
      '/compare?cat=smartphones&slugs=alpha-phone-1,alpha-phone-2,alpha-phone-3'
    );

    // 4. Under RATE_ITEM_MODEL, same-Item podium variants are deduplicated so /compare does not collapse to 1 Item.
    process.env.RATE_ITEM_MODEL = 'item';
    res = await GET(
      new NextRequest(
        'http://localhost/api/v1/rate/leaderboard?category=all&brand=GammaBrand1811'
      )
    );
    assert.equal(res.status, 200);
    body = await res.json();
    assert.equal(body.compare_top_3_url, null);
  } finally {
    rpcResponder = savedRpcResponder;
    if (savedItemFlag === undefined) delete process.env.RATE_ITEM_MODEL;
    else process.env.RATE_ITEM_MODEL = savedItemFlag;
  }

  console.log(
    '  ✅ Leaderboard category=all filters compare_top_3_url to compareCategory (#1811)'
  );
}

// A new review flushes its product's caches only, at most 6 times a minute
// per reviewer (DOS/Rate#1962).
async function testReviewSubmissionRevalidation() {
  const { masterReviewsCacheTag, productCacheTag, RATE_CACHE_TAGS } =
    await import('@/server/rate/cache-tags');
  const { revalidateSubmittedReview, masterReviewCacheTags } =
    await import('@/server/rate/review-revalidation');
  const clientWith = (slug: string | null, fail = false) =>
    ({
      from: (table: string) => {
        assert.equal(table, 'master_products');
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => {
                if (fail) throw new Error('boom');
                return { data: slug ? { slug } : null, error: null };
              },
            }),
          }),
        };
      },
    }) as unknown as Parameters<typeof revalidateSubmittedReview>[0];

  const flushed: string[] = [];
  const spy = (tag: string, profile: 'max') => {
    assert.equal(profile, 'max');
    flushed.push(tag);
  };
  const expected = [
    masterReviewsCacheTag(MASTER_ID),
    productCacheTag('apple-iphone-16-128gb'),
  ];

  const tags = await revalidateSubmittedReview(
    clientWith('apple-iphone-16-128gb'),
    'reviewer-1962-a',
    MASTER_ID,
    spy
  );
  assert.deepEqual(tags, expected);
  assert.deepEqual(flushed, expected);
  for (const global of [
    RATE_CACHE_TAGS.REVIEWS,
    RATE_CACHE_TAGS.PRODUCTS,
    RATE_CACHE_TAGS.STATS,
  ]) {
    assert.ok(
      !flushed.includes(global),
      `a review must not flush the site-wide ${global} tag (#1962)`
    );
  }

  // The slug read failing or finding nothing keeps the reviews tag.
  assert.deepEqual(await masterReviewCacheTags(clientWith(null), MASTER_ID), [
    masterReviewsCacheTag(MASTER_ID),
  ]);
  assert.deepEqual(
    await masterReviewCacheTags(clientWith('x', true), MASTER_ID),
    [masterReviewsCacheTag(MASTER_ID)]
  );

  // A throwing revalidateTag (outside Next.js) never fails the submission.
  assert.deepEqual(
    await revalidateSubmittedReview(
      clientWith('apple-iphone-16-128gb'),
      'reviewer-1962-b',
      MASTER_ID,
      () => {
        throw new Error('outside request context');
      }
    ),
    expected
  );

  // The same reviewer is past the limit after 6 flushes in a minute; another
  // reviewer is not.
  flushed.length = 0;
  for (let i = 0; i < 6; i++) {
    await revalidateSubmittedReview(
      clientWith('apple-iphone-16-128gb'),
      'reviewer-1962-c',
      MASTER_ID,
      spy
    );
  }
  assert.equal(flushed.length, 12);
  assert.deepEqual(
    await revalidateSubmittedReview(
      clientWith('apple-iphone-16-128gb'),
      'reviewer-1962-c',
      MASTER_ID,
      spy
    ),
    []
  );
  assert.equal(flushed.length, 12, 'a 7th flush in a minute is skipped');
  assert.deepEqual(
    await revalidateSubmittedReview(
      clientWith('apple-iphone-16-128gb'),
      'reviewer-1962-d',
      MASTER_ID,
      spy
    ),
    expected
  );

  console.log(
    '  ✅ A new review flushes its own product caches only, limited per reviewer (#1962)'
  );
}

async function testMyReviewIds() {
  const { POST, OPTIONS } = await import('../reviews/my-ids/route');
  const MINE = 'aaaaaaaa-1111-4222-8333-444444444444';
  const OTHER = 'aaaaaaaa-1111-4222-8333-555555555555';
  const assertHeaders = (response: Response) => {
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    assert.equal(
      response.headers.get('access-control-allow-methods'),
      'POST, OPTIONS'
    );
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  };

  const preflight = await OPTIONS();
  assert.equal(preflight.status, 204);
  assertHeaders(preflight);

  // Unauthenticated caller must not reach RPC.
  calls = [];
  let res = await POST(post('/api/v1/rate/reviews/my-ids', { ids: [MINE] }));
  assert.equal(res.status, 401);
  assertHeaders(res);
  assert.equal(rpcCalls('my_review_ids').length, 0);

  // Empty ids still require auth and skip RPC when authenticated.
  calls = [];
  res = await POST(
    post('/api/v1/rate/reviews/my-ids', { ids: [] }, GOOD_TOKEN)
  );
  assert.equal(res.status, 200);
  assertHeaders(res);
  assert.deepEqual(await res.json(), { ok: true, ids: [] });
  assert.equal(rpcCalls('my_review_ids').length, 0);

  // Oversized, malformed, invalid UUID, and >200 IDs fail before auth/RPC.
  calls = [];
  const oversize = await POST(
    new Request('http://localhost/api/v1/rate/reviews/my-ids', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(16 * 1024 + 1),
        Authorization: `Bearer ${GOOD_TOKEN}`,
      },
      body: '{}',
    })
  );
  assert.equal(oversize.status, 413);
  assert.equal(calls.length, 0);

  for (const ids of [
    'bad',
    [MINE, 'not-a-uuid'],
    Array.from(
      { length: 201 },
      (_, i) => `aaaaaaaa-1111-4222-8333-${String(i).padStart(12, '0')}`
    ),
  ]) {
    calls = [];
    res = await POST(post('/api/v1/rate/reviews/my-ids', { ids }, GOOD_TOKEN));
    assert.equal(res.status, 400);
    assertHeaders(res);
    assert.equal(calls.length, 0);
  }

  // Authenticated caller receives only owned IDs within asked IDs, never service key.
  calls = [];
  rpcResponder = (name) =>
    name === 'my_review_ids'
      ? {
          status: 200,
          json: [
            { review_id: MINE.toUpperCase() },
            { review_id: 'aaaaaaaa-1111-4222-8333-666666666666' },
          ],
        }
      : { status: 500, json: { message: 'unexpected rpc' } };
  res = await POST(
    post('/api/v1/rate/reviews/my-ids', { ids: [MINE, OTHER] }, GOOD_TOKEN)
  );
  assert.equal(res.status, 200);
  assertHeaders(res);
  assert.deepEqual(await res.json(), { ok: true, ids: [MINE] });
  const [call] = rpcCalls('my_review_ids');
  assert.ok(call);
  assert.equal(call.headers.authorization, `Bearer ${GOOD_TOKEN}`);
  assert.deepEqual(call.body, { p_review_ids: [MINE, OTHER] });
  assert.ok(
    calls.every((c) => !JSON.stringify(c.headers).includes(SERVICE_KEY)),
    'no request may carry the service-role key'
  );

  // Anonymous/forbidden -> 403, missing RPC -> 503, DB failure -> 502.
  rpcResponder = () => ({
    status: 400,
    json: { code: '42501', message: 'anon' },
  });
  res = await POST(
    post('/api/v1/rate/reviews/my-ids', { ids: [MINE] }, GOOD_TOKEN)
  );
  assert.equal(res.status, 403);

  rpcResponder = () => ({ status: 404, json: { code: 'PGRST202' } });
  res = await POST(
    post('/api/v1/rate/reviews/my-ids', { ids: [MINE] }, GOOD_TOKEN)
  );
  assert.equal(res.status, 503);

  rpcResponder = () => ({ status: 500, json: { code: 'XX000' } });
  res = await POST(
    post('/api/v1/rate/reviews/my-ids', { ids: [MINE] }, GOOD_TOKEN)
  );
  assert.equal(res.status, 502);

  console.log(
    '  ✅ POST /api/v1/rate/reviews/my-ids verifies ownership safely'
  );
}

async function testEditAndDeleteCommunityReview() {
  const { PATCH, DELETE, OPTIONS } = await import('../reviews/[id]/route');
  const { buildEditCommunityReviewRpcArgs } =
    await import('@/server/rate/review-v2');
  type PatchReq = Parameters<typeof PATCH>[0];
  type DeleteReq = Parameters<typeof DELETE>[0];

  const REVIEW_ID = 'aaaaaaaa-1111-4222-8333-444444444444';
  const ctx = (id = REVIEW_ID) => ({ params: Promise.resolve({ id }) });

  const patchReq = (
    id: string,
    body: unknown,
    token?: string,
    extraHeaders?: Record<string, string>
  ) => {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...extraHeaders,
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    return new Request(`http://localhost/api/v1/rate/reviews/${id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify(body),
    }) as PatchReq;
  };
  const deleteReq = (
    id: string,
    token?: string,
    extraHeaders?: Record<string, string>
  ) => {
    const headers: Record<string, string> = { ...extraHeaders };
    if (token) headers.Authorization = `Bearer ${token}`;
    return new Request(`http://localhost/api/v1/rate/reviews/${id}`, {
      method: 'DELETE',
      headers,
    }) as DeleteReq;
  };

  // Critical Contract 2 (omit vs clear) helper checks.
  const v2PreserveArgs = buildEditCommunityReviewRpcArgs(REVIEW_ID, {
    mode: 'v2',
    criteriaRatings: {
      display: 5,
      performance: 4,
      camera: 4,
      battery: 5,
      value: 4,
    },
    verdict: 'Máy mượt, pin khỏe dùng trọn ngày.',
    pros: ['Pin dùng lâu'],
    cons: ['Sạc hơi chậm'],
  });
  assert.equal('p_comment' in v2PreserveArgs, false);
  assert.equal('p_variation' in v2PreserveArgs, false);
  assert.equal('p_criterion_points' in v2PreserveArgs, false);

  const v2ClearArgs = buildEditCommunityReviewRpcArgs(REVIEW_ID, {
    mode: 'v2',
    criteriaRatings: {
      display: 5,
      performance: 4,
      camera: 4,
      battery: 5,
      value: 4,
    },
    verdict: 'Máy mượt, pin khỏe dùng trọn ngày.',
    pros: ['Pin dùng lâu'],
    cons: ['Sạc hơi chậm'],
    comment: null,
    variation: '',
    criterionPoints: {},
  });
  assert.equal(v2ClearArgs.p_comment, '');
  assert.equal(v2ClearArgs.p_variation, '');
  assert.deepEqual(v2ClearArgs.p_criterion_points, {});

  const preflight = await OPTIONS();
  assert.equal(preflight.status, 204);
  assert.equal(
    preflight.headers.get('access-control-allow-methods'),
    'PATCH, DELETE, OPTIONS'
  );
  assert.equal(preflight.headers.get('cache-control'), 'private, no-store');

  // Invalid UUID rejected before auth.
  calls = [];
  let res = await PATCH(
    patchReq(
      'not-a-uuid',
      { ratingStar: 5, comment: 'a'.repeat(20) },
      GOOD_TOKEN
    ),
    ctx('not-a-uuid')
  );
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, 'INVALID_REVIEW_ID');
  assert.equal(calls.length, 0);

  res = await DELETE(deleteReq('not-a-uuid', GOOD_TOKEN), ctx('not-a-uuid'));
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, 'INVALID_REVIEW_ID');
  assert.equal(calls.length, 0);

  // Auth required & cross-site cookie rejection.
  res = await PATCH(
    patchReq(REVIEW_ID, { ratingStar: 5, comment: 'a'.repeat(20) }),
    ctx()
  );
  assert.equal(res.status, 401);
  res = await DELETE(deleteReq(REVIEW_ID), ctx());
  assert.equal(res.status, 401);

  res = await DELETE(
    deleteReq(REVIEW_ID, undefined, {
      cookie: `sb-test-auth-token=${encodeURIComponent(JSON.stringify({ access_token: COOKIE_JWT }))}`,
      origin: 'https://evil.example',
      host: 'rate.vn',
    }),
    ctx()
  );
  assert.equal(res.status, 403);
  assert.equal((await res.json()).code, 'CROSS_SITE');

  // PATCH v2 edit preserving omitted optional fields and returning edited_at.
  const v2EditBody = {
    masterProductId: MASTER_ID,
    formVersion: 2,
    criteriaRatings: {
      display: 4.5,
      performance: 4.5,
      camera: 4,
      battery: 5,
      value: 4,
    },
    verdict: 'Pin dùng cả ngày rưỡi, màn hình rất sáng.',
    pros: ['Pin dùng hơn một ngày rưỡi'],
    cons: ['Máy hơi nặng tay'],
  };
  calls = [];
  rpcResponder = (name, rpcBody) => {
    if (name !== 'edit_community_review') {
      return { status: 500, json: { message: 'unexpected rpc' } };
    }
    const args = rpcBody as Record<string, unknown>;
    assert.equal('p_comment' in args, false, 'omitted comment keeps SQL NULL');
    assert.equal(
      'p_variation' in args,
      false,
      'omitted variation keeps SQL NULL'
    );
    assert.equal(
      'p_criterion_points' in args,
      false,
      'omitted criterionPoints keeps SQL NULL'
    );
    return {
      status: 200,
      json: {
        id: REVIEW_ID,
        product_id: HIDE_FAKE_LISTING_ID,
        master_product_id: MASTER_ID,
        author_name: 'Tester',
        rating_star: 4,
        rating_exact: 4.4,
        criteria_ratings: args.p_criteria_ratings,
        criteria_version: 1,
        verdict: v2EditBody.verdict,
        comment: v2EditBody.verdict,
        variation: '256GB',
        reviewer_type: 'user',
        points: 2,
        flag_verdict: 'unanalyzed',
        flag_category: null,
        include_in_rating: false,
        reason: 'Pending moderation',
        created_at: '2026-11-28T00:00:00Z',
        edited_at: '2026-11-29T02:00:00Z',
      },
    };
  };
  res = await PATCH(patchReq(REVIEW_ID, v2EditBody, GOOD_TOKEN), ctx());
  assert.equal(res.status, 200);
  const patched = await res.json();
  assert.equal(patched.ok, true);
  assert.equal(patched.review.edited_at, '2026-11-29T02:00:00Z');
  assert.equal(patched.review.verdict, 'unanalyzed');
  assert.equal(patched.review.writer_verdict, v2EditBody.verdict);
  assert.deepEqual(patched.review.writer_pros, v2EditBody.pros);
  assert.equal(patched.review.writer_criterion_points, undefined);
  assert.equal(patched.review.helpfulness_weight, 0);
  assert.ok(
    calls.some(
      (c) =>
        c.method === 'GET' &&
        c.url.includes('/rest/v1/master_products') &&
        c.url.includes(`id=eq.${MASTER_ID}`)
    ),
    'PATCH revalidates the master product cache'
  );

  // PATCH v2 explicit clear of comment, variation, and criterionPoints.
  calls = [];
  rpcResponder = (name, rpcBody) => {
    if (name !== 'edit_community_review') {
      return { status: 500, json: { message: 'unexpected rpc' } };
    }
    const args = rpcBody as Record<string, unknown>;
    assert.equal(args.p_comment, '');
    assert.equal(args.p_variation, '');
    assert.deepEqual(args.p_criterion_points, {});
    return {
      status: 200,
      json: {
        id: REVIEW_ID,
        master_product_id: MASTER_ID,
        author_name: 'Tester',
        rating_star: 4,
        criteria_ratings: args.p_criteria_ratings,
        criteria_version: 1,
        verdict: v2EditBody.verdict,
        comment: v2EditBody.verdict,
        variation: null,
        reviewer_type: 'user',
        flag_verdict: 'unanalyzed',
        created_at: '2026-11-28T00:00:00Z',
        edited_at: '2026-11-29T02:10:00Z',
      },
    };
  };
  res = await PATCH(
    patchReq(
      REVIEW_ID,
      { ...v2EditBody, comment: '', variation: null, criterionPoints: {} },
      GOOD_TOKEN
    ),
    ctx()
  );
  assert.equal(res.status, 200);
  const clearedPatched = await res.json();
  assert.equal(clearedPatched.review.variation, null);
  assert.deepEqual(clearedPatched.review.writer_criterion_points, {});

  // PATCH SQLSTATE 22023 detail mapping & 403/404 mappings.
  rpcResponder = () => ({
    status: 400,
    json: { code: '22023', message: 'bad line', details: 'cons.0' },
  });
  res = await PATCH(patchReq(REVIEW_ID, v2EditBody, GOOD_TOKEN), ctx());
  assert.equal(res.status, 400);
  const fieldErrBody = await res.json();
  assert.equal(fieldErrBody.code, 'INVALID_REVIEW');
  assert.deepEqual(fieldErrBody.fieldErrors, [
    { field: 'cons.0', key: 'v2ErrRejected' },
  ]);

  for (const [sqlstate, status, code] of [
    ['42501', 403, 'FORBIDDEN'],
    ['P0002', 404, 'NOT_FOUND'],
  ] as const) {
    rpcResponder = () => ({
      status: 400,
      json: { code: sqlstate, message: 'rejected' },
    });
    res = await PATCH(patchReq(REVIEW_ID, v2EditBody, GOOD_TOKEN), ctx());
    assert.equal(res.status, status);
    assert.equal((await res.json()).code, code);
  }

  // DELETE success + error mappings.
  calls = [];
  rpcResponder = (name, rpcBody) => {
    assert.equal(name, 'delete_community_review');
    assert.deepEqual(rpcBody, { p_review_id: REVIEW_ID });
    return {
      status: 200,
      json: { ok: true, id: REVIEW_ID, master_product_id: MASTER_ID },
    };
  };
  res = await DELETE(deleteReq(REVIEW_ID, GOOD_TOKEN), ctx());
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    ok: true,
    mode: 'supabase_rpc',
    id: REVIEW_ID,
    masterProductId: MASTER_ID,
  });

  for (const [sqlstate, status, code] of [
    ['42501', 403, 'FORBIDDEN'],
    ['P0002', 404, 'NOT_FOUND'],
  ] as const) {
    rpcResponder = () => ({
      status: 400,
      json: { code: sqlstate, message: 'rejected' },
    });
    res = await DELETE(deleteReq(REVIEW_ID, GOOD_TOKEN), ctx());
    assert.equal(res.status, status);
    assert.equal((await res.json()).code, code);
  }

  // Critical Contract 3: POST after DELETE still enforces 5/24h quota (SQLSTATE 54000 -> 429).
  const { POST } = await import('../reviews/route');
  rpcResponder = () => ({
    status: 400,
    json: { code: '54000', message: 'quota exceeded including deleted' },
  });
  res = await POST(
    post(
      '/api/v1/rate/reviews',
      {
        masterProductId: MASTER_ID,
        formVersion: 2,
        authorName: 'Tester',
        criteriaRatings: {
          performance: 4.5,
          camera: 4,
          battery: 5,
          display: 4,
          value: 3.5,
        },
        verdict: 'Hợp người chụp ảnh nhiều, không hợp người chơi game nặng.',
        pros: ['Pin dùng được 8 tiếng mỗi ngày'],
        cons: ['Giá hơi cao so với cấu hình'],
      },
      GOOD_TOKEN
    ) as Parameters<typeof POST>[0]
  );
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('retry-after'), '86400');
  assert.equal((await res.json()).code, 'RATE_LIMIT_EXCEEDED');

  console.log(
    '  ✅ PATCH & DELETE /api/v1/rate/reviews/[id] enforce auth, omit-vs-clear, and 24h quota'
  );
}

async function testNonRetailSkipOffersAndWatchlistGuard() {
  const { NextRequest } = await import('next/server');
  const { GET: getWatchlist, POST: postWatchlist } =
    await import('../watchlist/route');
  const { GET: getProduct } = await import('../products/[slug]/route');
  const { GET: getLeaderboard } = await import('../leaderboard/route');
  const { GET: getCompare } = await import('../compare/route');
  const { getCrossPlatformDealRadar } = await import('@/server/rate/deals');

  const ORG_CAT_ID = '77777777-8888-4777-8666-219100000001';
  const PLACE_CAT_ID = '77777777-8888-4777-8666-219100000002';
  const ORG_A_ID = '99999999-8888-4777-8666-219100000011';
  const ORG_B_ID = '99999999-8888-4777-8666-219100000012';
  const PLACE_A_ID = '99999999-8888-4777-8666-219100000021';
  const PLACE_B_ID = '99999999-8888-4777-8666-219100000022';

  const makeRow = (
    id: string,
    slug: string,
    categoryId: string,
    categorySlug: string,
    entityType: 'product' | 'place' | 'organization',
    minPrice = 0
  ) => ({
    id,
    category_id: categoryId,
    slug,
    name: slug,
    brand: 'Brand',
    model: slug,
    entity_type: entityType,
    status: 'published',
    rating_score: 4.5,
    user_rating_weighted: 4.5,
    average_rating: 4.5,
    expert_rating: 8.6,
    total_reviews: 24,
    authentic_review_count: 20,
    min_price: minPrice,
    max_price: minPrice,
    merchant_count: minPrice > 0 ? 2 : 0,
    metadata: { category_slug: categorySlug },
    specifications: { category_slug: categorySlug },
    key_specs: {},
    thumbnail: null,
    images: [],
  });

  const orgA = makeRow(
    ORG_A_ID,
    'vinhomes-org-2191',
    ORG_CAT_ID,
    'real-estate-developers',
    'organization'
  );
  const orgB = makeRow(
    ORG_B_ID,
    'masterise-org-2191',
    ORG_CAT_ID,
    'real-estate-developers',
    'organization'
  );
  const placeA = makeRow(
    PLACE_A_ID,
    'pho-thin-2191',
    PLACE_CAT_ID,
    'restaurants',
    'place',
    65_000
  );
  const placeB = makeRow(
    PLACE_B_ID,
    'bun-cha-2191',
    PLACE_CAT_ID,
    'restaurants',
    'place',
    55_000
  );
  const retailPhone = makeRow(
    MASTER_ID,
    'apple-iphone-16-128gb',
    PHONES_CATEGORY_ID,
    'smartphones',
    'product',
    20_000_000
  );

  const allMasters = [orgA, orgB, placeA, placeB, retailPhone];
  const allCats = [
    { id: PHONES_CATEGORY_ID, slug: 'smartphones' },
    { id: ORG_CAT_ID, slug: 'real-estate-developers' },
    { id: PLACE_CAT_ID, slug: 'restaurants' },
  ];

  const prevFetch = globalThis.fetch;
  const recorded: Array<{ pathname: string; search: string; body?: unknown }> =
    [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const parsed = new URL(rawUrl);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    let reqBody: Record<string, unknown> | null = null;
    if (typeof init?.body === 'string') {
      try {
        reqBody = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        reqBody = null;
      }
    }
    recorded.push({
      pathname: parsed.pathname,
      search: decodeURIComponent(parsed.search),
    });

    if (parsed.pathname === '/rest/v1/rpc/search_master_products') {
      const offset = Number(reqBody?.p_offset ?? 0);
      if (offset > 0) return jsonResponse(200, []);
      const cat =
        typeof reqBody?.p_category_slug === 'string' &&
        reqBody.p_category_slug !== 'all'
          ? reqBody.p_category_slug
          : null;
      return jsonResponse(
        200,
        cat
          ? allMasters.filter((m) => m.metadata.category_slug === cat)
          : allMasters
      );
    }

    if (parsed.pathname === '/auth/v1/user') {
      return jsonResponse(200, {
        ...USER,
        aud: 'authenticated',
        role: 'authenticated',
      });
    }
    if (parsed.pathname === '/rest/v1/categories') {
      const slugFilter = parsed.searchParams.get('slug');
      const filtered = slugFilter
        ? allCats.filter((c) => `eq.${c.slug}` === slugFilter)
        : allCats;
      return jsonResponse(
        200,
        headers.accept?.includes('application/vnd.pgrst.object+json')
          ? (filtered[0] ?? null)
          : filtered
      );
    }
    if (parsed.pathname === '/rest/v1/master_products') {
      const idFilter = parsed.searchParams.get('id');
      const slugFilter = parsed.searchParams.get('slug');
      const catFilter = parsed.searchParams.get('category_id');
      let rows = allMasters;
      if (idFilter?.startsWith('eq.')) {
        const wantedId = idFilter.slice(3);
        rows = rows.filter((r) => r.id === wantedId);
      } else if (slugFilter?.startsWith('eq.')) {
        const wanted = slugFilter.slice(3);
        rows = rows.filter((r) => r.slug === wanted);
      } else if (slugFilter?.startsWith('in.(') && slugFilter.endsWith(')')) {
        const wanted = new Set(
          slugFilter
            .slice(4, -1)
            .split(',')
            .map((s) => s.replace(/^"|"$/g, ''))
        );
        rows = rows.filter((r) => wanted.has(r.slug));
      } else if (catFilter?.startsWith('eq.')) {
        const wantedCat = catFilter.slice(3);
        rows = rows.filter((r) => r.category_id === wantedCat);
      }
      return jsonResponse(
        200,
        headers.accept?.includes('application/vnd.pgrst.object+json')
          ? (rows[0] ?? null)
          : rows
      );
    }
    if (parsed.pathname === '/rest/v1/v_products_with_merchant_trust') {
      const isFirstPage =
        (!headers.range || headers.range.startsWith('0-')) &&
        (!parsed.searchParams.get('offset') ||
          parsed.searchParams.get('offset') === '0');
      const rows = isFirstPage
        ? [
            {
              id: 'listing-retail-2191',
              cluster_id: MASTER_ID,
              merchant_id: 'merchant-2191',
              platform: 'shopee',
              url: 'https://shopee.vn/product/1/2',
              price_current: 20_000_000,
              price_original: 22_000_000,
              merchants: {
                id: 'merchant-2191',
                name: 'Official Store',
                platform: 'shopee',
                is_official: true,
                review_risk_score: 5,
              },
            },
          ]
        : [];
      return new Response(JSON.stringify(rows), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Content-Range': '0-0/1',
        },
      });
    }
    return new Response(
      JSON.stringify(
        headers.accept?.includes('application/vnd.pgrst.object+json')
          ? null
          : []
      ),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Content-Range': '0-0/*',
        },
      }
    );
  }) as typeof fetch;

  const offersQueries = () =>
    recorded.filter(
      (c) => c.pathname === '/rest/v1/v_products_with_merchant_trust'
    );
  const priceHistoryQueries = () =>
    recorded.filter((c) => c.pathname === '/rest/v1/price_history');

  try {
    // 1. POST /api/v1/rate/watchlist rejects non-retail org and place with 422 NON_RETAIL_ENTITY before offers or RPC.
    for (const nonRetailSlug of [orgA.slug, placeA.slug]) {
      recorded.length = 0;
      const res = await postWatchlist(
        post(
          '/api/v1/rate/watchlist',
          { slug: nonRetailSlug, targetPrice: 100_000 },
          GOOD_TOKEN
        ) as Parameters<typeof postWatchlist>[0]
      );
      assert.equal(res.status, 422, `${nonRetailSlug} must return 422`);
      const payload = (await res.json()) as { ok: boolean; code?: string };
      assert.equal(payload.ok, false);
      assert.equal(payload.code, 'NON_RETAIL_ENTITY');
      assert.equal(
        offersQueries().length,
        0,
        `POST /watchlist (${nonRetailSlug}) must skip offers query`
      );
      assert.equal(
        recorded.filter((c) => c.pathname.startsWith('/rest/v1/rpc/')).length,
        0,
        `POST /watchlist (${nonRetailSlug}) must not call upsert_price_alert RPC`
      );
    }

    // 2. GET /api/v1/rate/watchlist skips offers for non-retail masters and keeps only retail IDs in mixed batches.
    recorded.length = 0;
    const wlNonRetailRes = await getWatchlist(
      new NextRequest(
        `http://localhost/api/v1/rate/watchlist?slugs=${orgA.slug},${placeA.slug}`
      )
    );
    assert.equal(wlNonRetailRes.status, 200);
    const wlNonRetailBody = (await wlNonRetailRes.json()) as {
      ok: boolean;
      count: number;
    };
    assert.equal(wlNonRetailBody.ok, true);
    assert.equal(wlNonRetailBody.count, 2);
    assert.equal(
      offersQueries().length,
      0,
      'GET /watchlist with only org/place slugs must skip offers query'
    );

    recorded.length = 0;
    const wlMixedRes = await getWatchlist(
      new NextRequest(
        `http://localhost/api/v1/rate/watchlist?slugs=${orgA.slug},${retailPhone.slug}`
      )
    );
    assert.equal(wlMixedRes.status, 200);
    const mixedOffers = offersQueries();
    assert.ok(mixedOffers.length >= 1);
    assert.ok(
      mixedOffers.every(
        (q) => q.search.includes(MASTER_ID) && !q.search.includes(ORG_A_ID)
      ),
      'GET /watchlist mixed batch must only query offers for retail master IDs'
    );

    // 3. GET /api/v1/rate/products/[slug] skips offers and price_history for org and place masters, while retail still reads them.
    for (const nonRetailSlug of [orgA.slug, placeA.slug]) {
      recorded.length = 0;
      const prodRes = await getProduct(
        new NextRequest(
          `http://localhost/api/v1/rate/products/${nonRetailSlug}`
        ),
        { params: Promise.resolve({ slug: nonRetailSlug }) }
      );
      assert.equal(prodRes.status, 200);
      const prodBody = (await prodRes.json()) as {
        ok: boolean;
        data: {
          offers: unknown[];
          priceHistory: { points: unknown[] };
          radarSignal: { verdict: unknown };
        };
      };
      assert.equal(prodBody.ok, true);
      assert.deepEqual(prodBody.data.offers, []);
      assert.deepEqual(prodBody.data.priceHistory.points, []);
      assert.equal(prodBody.data.radarSignal.verdict, 'none');
      assert.equal(offersQueries().length, 0);
      assert.equal(priceHistoryQueries().length, 0);
    }

    recorded.length = 0;
    const retailProdRes = await getProduct(
      new NextRequest(
        `http://localhost/api/v1/rate/products/${retailPhone.slug}`
      ),
      { params: Promise.resolve({ slug: retailPhone.slug }) }
    );
    assert.equal(retailProdRes.status, 200);
    assert.ok(
      offersQueries().length > 0 && priceHistoryQueries().length > 0,
      'GET /products/[slug] for retail phone must still query offers and price_history'
    );

    // 4. GET /api/v1/rate/leaderboard skips offers for org and place categories.
    for (const cat of ['real-estate-developers', 'restaurants']) {
      recorded.length = 0;
      const lbRes = await getLeaderboard(
        new NextRequest(
          `http://localhost/api/v1/rate/leaderboard?category=${cat}`
        )
      );
      assert.equal(lbRes.status, 200);
      const lbBody = (await lbRes.json()) as { ok: boolean };
      assert.equal(lbBody.ok, true);
      assert.equal(
        offersQueries().length,
        0,
        `GET /leaderboard?category=${cat} must skip offers query`
      );
    }

    // 5. GET /api/v1/rate/compare skips offers for org and place pairs.
    for (const slugs of [
      `${orgA.slug},${orgB.slug}`,
      `${placeA.slug},${placeB.slug}`,
    ]) {
      recorded.length = 0;
      const cmpRes = await getCompare(
        new NextRequest(`http://localhost/api/v1/rate/compare?slugs=${slugs}`)
      );
      assert.equal(cmpRes.status, 200);
      const cmpBody = (await cmpRes.json()) as { ok: boolean; count: number };
      assert.equal(cmpBody.ok, true);
      assert.equal(cmpBody.count, 2);
      assert.equal(
        offersQueries().length,
        0,
        `GET /compare?slugs=${slugs} must skip offers query`
      );
    }

    // 6. getCrossPlatformDealRadar short-circuits non-retail categories and filters non-retail IDs out of category=all.
    for (const cat of ['banks', 'chains', 'restaurants'] as const) {
      recorded.length = 0;
      const radar = await getCrossPlatformDealRadar({ categorySlug: cat });
      assert.equal(radar.categoryFilter, cat);
      assert.equal(radar.totalClustersAnalyzed, 0);
      assert.deepEqual(radar.genuineDeals, []);
      assert.deepEqual(radar.fakeSaleTraps, []);
      assert.deepEqual(radar.priceSpreadLeaders, []);
      assert.equal(
        recorded.length,
        0,
        `getCrossPlatformDealRadar(${cat}) must short-circuit with zero DB queries`
      );
    }

    recorded.length = 0;
    await getCrossPlatformDealRadar({ categorySlug: 'all', limit: 12 });
    const allRadarOffers = offersQueries();
    assert.ok(allRadarOffers.length >= 1);
    assert.ok(
      allRadarOffers.every(
        (q) =>
          q.search.includes(MASTER_ID) &&
          !q.search.includes(ORG_A_ID) &&
          !q.search.includes(PLACE_A_ID)
      ),
      'getCrossPlatformDealRadar(all) must exclude org/place master IDs from offers batch'
    );
  } finally {
    globalThis.fetch = prevFetch;
  }

  console.log(
    '  ✅ Non-retail place/organization entities skip offers/price_history across REST routes and reject POST /watchlist with 422 NON_RETAIL_ENTITY (#2191)'
  );
}

async function main() {
  console.log('🧪 Public write-path security suite (#155)');
  await testReviews();
  await testReviewSubmissionRevalidation();
  await testReviewsV2();
  await testReviewsByIdPublishedOnly();
  await testReviewsHideFakeAnd413Cors();
  await testMyReviewValues();
  await testMyReviewIds();
  await testEditAndDeleteCommunityReview();
  await testExtensionObservations();
  await testWatchlist();
  await testCookieSessions();
  await testFilterBoundsAndWatchlistPrices();
  await testDealRadarAndApiRouteGuards();
  await testLeaderboardEngineAndMerchantDirectoryGuards();
  await testRateApiTrustAndOfferBounds();
  await testRequestAuthAndRouteBounds();
  await testExtensionAndInspectBounds();
  await testMerchantCacheRevalidateAndDomainBounds();
  await testLeaderboardAllCategoryCompareUrl();
  await testNonRetailSkipOffersAndWatchlistGuard();
  testSharedDataClients();
  console.log('✅ Public write-path security suite passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
