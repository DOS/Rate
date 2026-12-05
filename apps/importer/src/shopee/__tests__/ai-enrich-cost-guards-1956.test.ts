import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { categoryNeedsAiSpecs, specificationsCompleteForCategory } from '../ai-enrich-guards.js';
import { AiSpecEnricher, buildSchemaHint } from '../ai-spec-enricher.js';
import { AiReviewAnalyzer, extractAiChatCompletionContent } from '../ai-review-analyzer.js';
import { EntityMatcher } from '../entity-matcher.js';
import type { RateSupabaseClient } from '../types.js';

// DOS/Rate#1956: AI spec enrichment must not pay for calls that cannot add a value.

type PromptBuilder = {
  buildPrompts(...args: unknown[]): { systemPrompt: string; userPrompt: string };
};
const promptFor = (category: string) =>
  (new AiSpecEnricher({ apiKey: 'k' }) as unknown as PromptBuilder).buildPrompts(
    'Brand',
    'Model X',
    128,
    8,
    'Brand Model X',
    undefined,
    category
  );

test('categoryNeedsAiSpecs: only categories with a device spec group', () => {
  for (const slug of ['smartphones', 'laptops', 'earbuds', 'tvs', 'air-purifiers', 'unknown-x']) {
    assert.equal(categoryNeedsAiSpecs(slug), true, slug);
  }
  for (const slug of ['supplements', 'cosmetics', 'bank-savings', 'restaurants', 'hotels']) {
    assert.equal(categoryNeedsAiSpecs(slug), false, slug);
  }
  assert.equal(categoryNeedsAiSpecs(undefined), true, 'no category keeps the phone template');
});

test('specificationsCompleteForCategory: every non-optional group needs a value', () => {
  const earbuds = {
    multimedia: { audio_features: 'ANC' },
    battery: { capacity_mah: 500 },
    connectivity: { bluetooth: '5.3' },
    hardware: { chipset: 'H2' },
    design: { colors: ['White'] },
  };
  // availability and regulatory are optional: the sources rarely state them.
  assert.equal(specificationsCompleteForCategory(earbuds, 'earbuds'), true);
  assert.equal(
    specificationsCompleteForCategory({ ...earbuds, hardware: { chipset: '  ' } }, 'earbuds'),
    false
  );
  assert.equal(specificationsCompleteForCategory({ ...earbuds, battery: {} }, 'earbuds'), false);
  assert.equal(specificationsCompleteForCategory(null, 'earbuds'), false);
  assert.equal(specificationsCompleteForCategory({}, 'smartphones'), false);
});

test('the phone, tablet and laptop prompt is byte-identical to the pre-#1956 prompt', () => {
  // sha256 of the system prompt as built before the schema was narrowed.
  const before = '0d380fb4dde170396c9ca51c67e97d79a371f80c6e7fdc9aead4fa1145185fd4';
  for (const slug of ['smartphones', 'tablets', 'laptops']) {
    const hash = createHash('sha256').update(promptFor(slug).systemPrompt).digest('hex');
    assert.equal(hash, before, slug);
  }
});

test('a phone master with a minor field per group is not complete', () => {
  const phone = {
    availability: {},
    design: { colors: ['Black'] },
    display: { size_inch: 6.1 },
    hardware: { chipset: 'A18' },
    battery: { capacity_mah: 3500 },
    camera: { main_camera: '48 MP', second_camera: '12 MP' },
    connectivity: { nfc: true },
    cellular: { has_5g: true },
    multimedia: { loudspeaker: 'Stereo' },
  };
  assert.equal(specificationsCompleteForCategory(phone, 'smartphones'), true);
  // The audit fails these when the AI never fills them.
  assert.equal(
    specificationsCompleteForCategory(
      { ...phone, camera: { rear_setup: 'Triple Camera' } },
      'smartphones'
    ),
    false
  );
  assert.equal(
    specificationsCompleteForCategory(
      { ...phone, camera: { main_camera: '48 MP' } },
      'smartphones'
    ),
    false
  );
  assert.equal(
    specificationsCompleteForCategory(
      { ...phone, camera: { rear_setup: 'Single Camera', main_camera: '48 MP' } },
      'smartphones'
    ),
    true
  );
  assert.equal(
    specificationsCompleteForCategory({ ...phone, hardware: { os: 'iOS' } }, 'smartphones'),
    false
  );
  assert.equal(
    specificationsCompleteForCategory({ ...phone, design: { colors: [] } }, 'smartphones'),
    false
  );
});

test('the prompt schema keeps the phone schema and narrows the other categories', () => {
  for (const slug of ['smartphones', 'tablets', 'laptops']) {
    const hint = buildSchemaHint(slug);
    for (const key of ['"ram_gb"', '"has_5g"', '"camera": {', '"cellular": {', '"key_specs"']) {
      assert.ok(hint.includes(key), `${slug}: ${key}`);
    }
    JSON.parse(hint.replace(/: (number|boolean)/g, ': 0').replace(/\[("string")\]/g, '[]'));
  }
  const earbuds = buildSchemaHint('earbuds');
  for (const gone of ['"display": {', '"camera": {', '"cellular": {', '"ram_gb"', '"has_5g"']) {
    assert.ok(!earbuds.includes(gone), `earbuds: ${gone}`);
  }
  assert.ok(earbuds.includes('"multimedia": {') && earbuds.includes('"hardware": {'));
  for (const gone of ['"cpu"', '"gpu"', '"storage_expansion"', '"os"', '"biometrics"']) {
    assert.ok(!earbuds.includes(gone), `earbuds hidden field ${gone}`);
  }
  assert.ok(earbuds.includes('"chipset"'), 'the audio chip stays');
  // Whatever is narrowed still parses as JSON once the hints are values.
  for (const slug of ['earbuds', 'tvs', 'smartwatches', 'air-conditioners', 'cosmetics']) {
    const json = buildSchemaHint(slug)
      .replace(/: number|: boolean/g, ': 0')
      .replace(/: "string[^\n]*?"(,?)$/gm, ': "s"$1')
      .replace(/\["string"\]/g, '[]');
    JSON.parse(json);
  }
  assert.ok(!earbuds.includes('"screen":'), 'earbuds have no screen key spec');
  const ac = buildSchemaHint('air-conditioners');
  assert.ok(!ac.includes('"key_specs"'), 'a category without key specs asks for none');
  assert.ok(!ac.includes('"display": {') && !ac.includes('"battery_mah"'));

  const phone = promptFor('smartphones');
  const watch = promptFor('smartwatches');
  assert.ok(watch.systemPrompt.length < phone.systemPrompt.length);
  assert.ok(!watch.systemPrompt.includes('"camera": {'));
  assert.ok(promptFor('air-purifiers').systemPrompt.length < phone.systemPrompt.length * 0.6);
});

/** A fetch stand-in that counts provider calls and reports token usage. */
function stubFetch(counter: { calls: number }): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    counter.calls += 1;
    await new Promise(r => setTimeout(r, 5));
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                specifications: { hardware: { chipset: 'Apple A18' } },
                key_specs: { chip: 'A18' },
              }),
            },
          },
        ],
        usage: { prompt_tokens: 1600, completion_tokens: 300 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

test('fetchSpecsFromAi makes no call for a category with no device spec groups', async () => {
  const counter = { calls: 0 };
  const restore = stubFetch(counter);
  try {
    const enricher = new AiSpecEnricher({ apiKey: 'k' });
    for (const categorySlug of ['supplements', 'cosmetics', 'bank-savings']) {
      const res = await enricher.fetchSpecsFromAi({
        brand: 'Brand',
        model: 'Thing',
        storageGb: null,
        ramGb: null,
        categorySlug,
      });
      assert.equal(res, null, categorySlug);
    }
    assert.equal(counter.calls, 0);
    assert.equal(enricher.getUsage().skippedNotApplicable, 3);
    assert.equal(enricher.getUsage().calls, 0);
  } finally {
    restore();
  }
});

test('identical concurrent and repeated requests share one provider call', async () => {
  const counter = { calls: 0 };
  const restore = stubFetch(counter);
  try {
    const enricher = new AiSpecEnricher({ apiKey: 'k' });
    const params = {
      brand: 'Apple',
      model: 'iPhone 16',
      storageGb: 128,
      ramGb: 8,
      categorySlug: 'smartphones',
    };
    const [a, b, c] = await Promise.all([
      enricher.fetchSpecsFromAi(params),
      enricher.fetchSpecsFromAi(params),
      enricher.fetchSpecsFromAi(params),
    ]);
    assert.equal(counter.calls, 1, 'three concurrent requests, one call');
    assert.ok(a && b && c);
    assert.notEqual(a, b, 'each caller gets its own copy');
    a.specifications.hardware = { chipset: 'mutated' };
    assert.equal(b.specifications.hardware?.chipset, 'Apple A18');
    await enricher.fetchSpecsFromAi(params);
    assert.equal(counter.calls, 1, 'a later request is a cache hit');
    // A different variant is a different question.
    await enricher.fetchSpecsFromAi({ ...params, storageGb: 256 });
    assert.equal(counter.calls, 2);
    const usage = enricher.getUsage();
    assert.equal(usage.calls, 2);
    assert.equal(usage.sharedInflight, 2);
    assert.equal(usage.cacheHits, 1);
    assert.equal(usage.promptTokens, 3200);
    assert.equal(usage.completionTokens, 600);
  } finally {
    restore();
  }
});

/** A client whose master row is `row`; counts reads and updates. */
function masterClient(row: Record<string, unknown>, state: { updates: number }) {
  return {
    from() {
      return {
        select() {
          return {
            eq() {
              return { maybeSingle: async () => ({ data: row, error: null }) };
            },
          };
        },
        update() {
          state.updates += 1;
          return { eq: async () => ({ data: null, error: null }) };
        },
      };
    },
  } as unknown as RateSupabaseClient;
}

const baseRow = {
  id: 'm1',
  brand: 'Sony',
  model: 'WF-1000XM6',
  storage_gb: null,
  ram_gb: null,
  screen_size_inch: null,
  battery_mah: null,
  has_5g: null,
  name: 'Sony WF-1000XM6',
  description: null,
  colors: [],
  key_specs: {},
};

async function enrichWith(row: Record<string, unknown>) {
  let aiCalls = 0;
  const enricher = new AiSpecEnricher({ apiKey: '' });
  enricher.fetchSpecsFromAi = async () => {
    aiCalls += 1;
    return {
      ram_gb: null,
      storage_gb: null,
      screen_size_inch: null,
      battery_mah: null,
      specifications: { hardware: { chipset: 'QN3' } },
      key_specs: {},
    };
  };
  const state = { updates: 0 };
  const ok = await new EntityMatcher(masterClient(row, state), enricher).enrichMasterProductById(
    'm1'
  );
  return { ok, aiCalls, updates: state.updates };
}

test('enrichMasterProductById skips a master that cannot gain anything', async () => {
  // Not applicable: a supplement has no device groups.
  const supplement = await enrichWith({
    ...baseRow,
    specifications: { category_slug: 'supplements' },
  });
  assert.deepEqual(supplement, { ok: false, aiCalls: 0, updates: 0 });

  // Unchanged input: every group an earbuds master has already holds a value.
  const complete = await enrichWith({
    ...baseRow,
    specifications: {
      category_slug: 'earbuds',
      multimedia: { audio_features: 'ANC' },
      battery: { capacity_mah: 500 },
      connectivity: { bluetooth: '5.3' },
      hardware: { chipset: 'QN2' },
      design: { colors: ['Black'] },
    },
  });
  assert.deepEqual(complete, { ok: false, aiCalls: 0, updates: 0 });

  // A real gap (no hardware group) still gets its call and its write.
  const gap = await enrichWith({
    ...baseRow,
    specifications: {
      category_slug: 'earbuds',
      multimedia: { audio_features: 'ANC' },
      battery: { capacity_mah: 500 },
      connectivity: { bluetooth: '5.3' },
      design: { colors: ['Black'] },
    },
  });
  assert.deepEqual(gap, { ok: true, aiCalls: 1, updates: 1 });
});

test('a failed shared call returns null to every waiter and is retried later', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    await new Promise(r => setTimeout(r, 5));
    return new Response('boom', { status: 400 });
  }) as typeof fetch;
  try {
    const enricher = new AiSpecEnricher({ apiKey: 'k' });
    const params = {
      brand: 'Apple',
      model: 'iPhone 16',
      storageGb: 128,
      ramGb: 8,
      categorySlug: 'smartphones',
    };
    const results = await Promise.all([
      enricher.fetchSpecsFromAi(params),
      enricher.fetchSpecsFromAi(params),
    ]);
    assert.deepEqual(results, [null, null]);
    assert.equal(calls, 1);
    await enricher.fetchSpecsFromAi(params);
    assert.equal(calls, 2, 'a failure is not cached');
  } finally {
    globalThis.fetch = original;
  }
});

test('a category guessed from the title never skips the call', async () => {
  const counter = { calls: 0 };
  const restore = stubFetch(counter);
  try {
    const enricher = new AiSpecEnricher({ apiKey: 'k' });
    const params = {
      brand: 'Viettel',
      model: 'Goi cuoc 5G',
      storageGb: null,
      ramGb: null,
      categorySlug: 'internet-telecom',
    };
    assert.equal(
      (await enricher.fetchSpecsFromAi({ ...params, categoryGuessed: true })) !== null,
      true
    );
    assert.equal(counter.calls, 1);
    assert.equal(await enricher.fetchSpecsFromAi({ ...params, model: 'Other' }), null);
    assert.equal(counter.calls, 1, 'a stored category still skips');
  } finally {
    restore();
  }
});

test('enrichMasterProductById trusts only a stored category to skip', async () => {
  // No stored category_slug and a title that reads as a bank product: no skip.
  const guessed = await enrichWith({
    ...baseRow,
    brand: 'Techcombank',
    model: 'Tiet kiem',
    name: 'Techcombank gui tiet kiem',
    specifications: {},
  });
  assert.equal(guessed.aiCalls, 1);
  // A phone master with a partial camera group still gets its call.
  const partial = await enrichWith({
    ...baseRow,
    brand: 'Apple',
    model: 'iPhone 16',
    name: 'Apple iPhone 16',
    specifications: {
      category_slug: 'smartphones',
      design: { colors: ['Black'] },
      display: { size_inch: 6.1 },
      hardware: { chipset: 'A18' },
      battery: { capacity_mah: 3500 },
      camera: { rear_setup: 'Dual Camera' },
      connectivity: { nfc: true },
      cellular: { has_5g: true },
      multimedia: { loudspeaker: 'Stereo' },
    },
  });
  assert.equal(partial.aiCalls, 1);
});

function spyResponseCancel(
  bodyText: string,
  status: number
): {
  response: Response;
  getCancelCount: () => number;
} {
  const response = new Response(bodyText, { status });
  let cancelCount = 0;
  const stream = response.body;
  if (stream) {
    const origCancel = stream.cancel.bind(stream);
    stream.cancel = (reason?: unknown) => {
      cancelCount += 1;
      return origCancel(reason);
    };
  }
  return { response, getCancelCount: () => cancelCount };
}

test('AiSpecEnricher enforces redirect: error, cancels retryable response bodies, and reads final error text', async () => {
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  const seenRedirects: Array<RequestRedirect | undefined> = [];
  const warnMessages: string[] = [];
  const attempt0Spy = spyResponseCancel('transient-503-retry', 503);
  const attempt1Spy = spyResponseCancel('final-502-detail', 502);
  let callIndex = 0;

  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    seenRedirects.push(init?.redirect);
    const idx = callIndex;
    callIndex += 1;
    return idx === 0 ? attempt0Spy.response : attempt1Spy.response;
  }) as typeof fetch;
  console.warn = (...args: unknown[]) => {
    warnMessages.push(args.map(a => String(a)).join(' '));
  };

  try {
    const enricher = new AiSpecEnricher({ provider: 'openai', apiKey: 'k' });
    const res = await enricher.fetchSpecsFromAi({
      brand: 'Apple',
      model: 'iPhone 16',
      storageGb: 128,
      ramGb: 8,
      categorySlug: 'smartphones',
    });
    assert.equal(res, null);
    assert.deepEqual(seenRedirects, ['error', 'error']);
    assert.equal(attempt0Spy.getCancelCount(), 1, 'retryable first 503 body is cancelled');
    assert.equal(attempt1Spy.getCancelCount(), 0, 'final 502 body is read instead of cancelled');
    assert.equal(attempt1Spy.response.bodyUsed, true);
    assert.ok(
      warnMessages.some(
        msg => msg.includes('spec_enrich.http_error') && msg.includes('final-502-detail')
      ),
      'final failure log preserves response.text() body snippet'
    );
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
  }
});

test('AiReviewAnalyzer enforces redirect: error and cancels unread non-OK response streams', async () => {
  const originalFetch = globalThis.fetch;
  const seenRedirects: Array<RequestRedirect | undefined> = [];
  const bad400Spy = spyResponseCancel('strict-schema-unsupported', 400);
  const retry429Spy = spyResponseCancel('rate-limited', 429);
  const ok200Spy = spyResponseCancel(
    JSON.stringify({
      choices: [
        {
          message: {
            content: JSON.stringify({
              reviews: [
                {
                  review_id: 'rev-1',
                  flag_category: 'authentic',
                  verdict: 'authentic',
                  fake_probability: 0.05,
                  reason: 'Danh gia thuc te tu nguoi mua.',
                },
              ],
              pros: ['Pin ben'],
              cons: [],
              ai_summary: 'Nguoi dung danh gia pin on.',
            }),
          },
        },
      ],
    }),
    200
  );
  let callIndex = 0;

  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    seenRedirects.push(init?.redirect);
    const idx = callIndex;
    callIndex += 1;
    if (idx === 0) return bad400Spy.response;
    if (idx === 1) return retry429Spy.response;
    return ok200Spy.response;
  }) as typeof fetch;

  try {
    const analyzer = new AiReviewAnalyzer({ provider: 'openai', apiKey: 'k' });
    const result = await analyzer.analyzeReviews([
      { id: 'rev-1', rating_star: 5, comment: 'Pin dung ca ngay van con nhieu.' },
    ]);
    assert.equal(result.results[0]?.reason, 'Danh gia thuc te tu nguoi mua.');
    assert.deepEqual(seenRedirects, ['error', 'error', 'error']);
    assert.equal(bad400Spy.getCancelCount(), 1, '400 strict-schema fallback body cancelled');
    assert.equal(retry429Spy.getCancelCount(), 1, '429 retryable body cancelled');
    assert.equal(ok200Spy.getCancelCount(), 0, '200 response body consumed by json()');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Skipped non-retryable non-OK response (e.g. 404) must also cancel its unread body stream.
  const skipped404Spy = spyResponseCancel('not-found', 404);
  const skippedRedirects: Array<RequestRedirect | undefined> = [];
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    skippedRedirects.push(init?.redirect);
    return skipped404Spy.response;
  }) as typeof fetch;
  try {
    const analyzer = new AiReviewAnalyzer({ provider: 'openai', apiKey: 'k' });
    const result = await analyzer.analyzeReviews([
      { id: 'rev-2', rating_star: 4, comment: 'San pham tam on trong tam gia.' },
    ]);
    assert.equal(result.results.length, 1);
    assert.deepEqual(skippedRedirects, ['error']);
    assert.equal(skipped404Spy.getCancelCount(), 1, 'skipped 404 body cancelled');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('extractAiChatCompletionContent rejects malformed payloads and returns valid content', () => {
  const validJson = '{"reviews":[],"pros":[],"cons":[],"ai_summary":"Good"}';
  const paddedJson = `  \n${validJson}\n  `;

  for (const invalid of [
    null,
    undefined,
    'string',
    42,
    true,
    [],
    [{ message: { content: validJson } }],
    {},
    { choices: null },
    { choices: 'not-array' },
    { choices: {} },
    { choices: [] },
    { choices: [null] },
    { choices: ['bad'] },
    { choices: [123] },
    { choices: [[]] },
    { choices: [{}] },
    { choices: [{ message: null }] },
    { choices: [{ message: 'bad' }] },
    { choices: [{ message: [] }] },
    { choices: [{ message: {} }] },
    { choices: [{ message: { content: null } }] },
    { choices: [{ message: { content: 123 } }] },
    { choices: [{ message: { content: { reviews: [] } } }] },
    { choices: [{ message: { content: ['reviews'] } }] },
    { choices: [{ message: { content: '' } }] },
    { choices: [{ message: { content: '   \n\t  ' } }] },
    Object.create({ choices: [{ message: { content: '{}' } }] }),
    { choices: [Object.create({ message: { content: '{}' } })] },
    { choices: [{ message: Object.create({ content: '{}' }) }] },
    new Date(),
    new Map(),
  ]) {
    assert.equal(extractAiChatCompletionContent(invalid), null);
  }

  assert.equal(
    extractAiChatCompletionContent({ choices: [{ message: { content: validJson } }] }),
    validJson
  );
  assert.equal(
    extractAiChatCompletionContent({ choices: [{ message: { content: paddedJson } }] }),
    paddedJson
  );
});

test('AiReviewAnalyzer continues to next batch when HTTP 200 has malformed JSON or non-string content (#2697)', async () => {
  const originalFetch = globalThis.fetch;
  const reviews = Array.from({ length: 26 }, (_, idx) => ({
    id: `rev-${idx + 1}`,
    rating_star: 5,
    comment: `Danh gia chi tiet so ${idx + 1} ve pin va man hinh san pham.`,
  }));

  const chunk2Payload = JSON.stringify({
    choices: [
      {
        message: {
          content: JSON.stringify({
            reviews: [
              {
                review_id: 'rev-26',
                flag_category: 'authentic',
                verdict: 'authentic',
                fake_probability: 0.04,
                reason: 'Chunk 2 van duoc phan tich binh thuong.',
              },
            ],
            pros: ['Man hinh dep'],
            cons: [],
            ai_summary: 'Nguoi dung hai long voi man hinh.',
          }),
        },
      },
    ],
  });

  // Case A: Chunk 1 returns HTTP 200 with invalid JSON body (response.json() rejects).
  let fetchCalls = 0;
  let chunk1CancelCount = 0;
  globalThis.fetch = (async () => {
    const idx = fetchCalls;
    fetchCalls += 1;
    if (idx === 0) {
      return {
        ok: true,
        status: 200,
        body: {
          cancel() {
            chunk1CancelCount += 1;
            return Promise.resolve();
          },
        },
        json() {
          return Promise.reject(new SyntaxError('Unexpected token < in JSON'));
        },
      } as unknown as Response;
    }
    return new Response(chunk2Payload, { status: 200 });
  }) as typeof fetch;

  try {
    const analyzer = new AiReviewAnalyzer({ provider: 'openai', apiKey: 'k' });
    const res = await analyzer.analyzeReviews(reviews);
    assert.equal(fetchCalls, 2, 'must continue from failed chunk 1 to chunk 2');
    assert.equal(chunk1CancelCount, 1, 'must release response body when response.json() throws');
    assert.equal(res.results.length, 26);
    assert.equal(res.results[25]?.reason, 'Chunk 2 van duoc phan tich binh thuong.');
    assert.deepEqual(res.summary.pros, ['Man hinh dep']);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Case B: Chunk 1 returns HTTP 200 with non-string message.content; chunk 2 still succeeds.
  fetchCalls = 0;
  globalThis.fetch = (async () => {
    const idx = fetchCalls;
    fetchCalls += 1;
    if (idx === 0) {
      return new Response(
        JSON.stringify({ choices: [{ message: { content: { nested: 'object' } } }] }),
        { status: 200 }
      );
    }
    return new Response(chunk2Payload, { status: 200 });
  }) as typeof fetch;

  try {
    const analyzer = new AiReviewAnalyzer({ provider: 'openai', apiKey: 'k' });
    const res = await analyzer.analyzeReviews(reviews);
    assert.equal(fetchCalls, 2, 'must continue from invalid payload chunk 1 to chunk 2');
    assert.equal(res.results[25]?.reason, 'Chunk 2 van duoc phan tich binh thuong.');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

async function withPollutedPrototypes<T>(
  objectEntries: Record<string, PropertyDescriptor | unknown>,
  arrayEntries: Record<string | number, PropertyDescriptor | unknown>,
  fn: () => Promise<T> | T
): Promise<T> {
  const prevObj = new Map<PropertyKey, PropertyDescriptor | undefined>();
  const prevArr = new Map<PropertyKey, PropertyDescriptor | undefined>();

  for (const key of Reflect.ownKeys(objectEntries)) {
    if (key === 'then') {
      throw new Error('Never define Object.prototype.then across async/node:test execution');
    }
    prevObj.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
  }
  for (const key of Reflect.ownKeys(arrayEntries)) {
    prevArr.set(key, Object.getOwnPropertyDescriptor(Array.prototype, key));
  }

  const toSafeDescriptor = (raw: unknown): PropertyDescriptor => {
    const d = Object.create(null) as PropertyDescriptor;
    if (
      raw &&
      typeof raw === 'object' &&
      (Object.hasOwn(raw, 'value') || Object.hasOwn(raw, 'get') || Object.hasOwn(raw, 'set'))
    ) {
      const src = raw as PropertyDescriptor;
      if (Object.hasOwn(src, 'configurable')) d.configurable = src.configurable;
      if (Object.hasOwn(src, 'enumerable')) d.enumerable = src.enumerable;
      if (Object.hasOwn(src, 'writable')) d.writable = src.writable;
      if (Object.hasOwn(src, 'value')) d.value = src.value;
      if (Object.hasOwn(src, 'get')) d.get = src.get;
      if (Object.hasOwn(src, 'set')) d.set = src.set;
      return d;
    }
    d.value = raw;
    d.configurable = true;
    d.writable = true;
    return d;
  };

  try {
    for (const [key, raw] of Object.entries(arrayEntries)) {
      Object.defineProperty(Array.prototype, key, toSafeDescriptor(raw));
    }
    for (const [key, raw] of Object.entries(objectEntries)) {
      Object.defineProperty(Object.prototype, key, toSafeDescriptor(raw));
    }
    return await fn();
  } finally {
    for (const key of prevObj.keys()) {
      const prev = prevObj.get(key);
      if (prev) {
        Object.defineProperty(Object.prototype, key, toSafeDescriptor(prev));
      } else {
        Reflect.deleteProperty(Object.prototype, key);
      }
    }
    for (const key of prevArr.keys()) {
      const prev = prevArr.get(key);
      if (prev) {
        Object.defineProperty(Array.prototype, key, toSafeDescriptor(prev));
      } else {
        Reflect.deleteProperty(Array.prototype, key);
      }
    }
  }
}

test('ai-enrich-guards resist Object.prototype and Array.prototype pollution', async () => {
  const earbuds = {
    multimedia: { audio_features: 'ANC' },
    battery: { capacity_mah: 500 },
    connectivity: { bluetooth: '5.3' },
    hardware: { chipset: 'H2' },
    design: { colors: ['White'] },
  };
  const phone = {
    design: { colors: ['Black'] },
    display: { size_inch: 6.1 },
    hardware: { chipset: 'A18' },
    battery: { capacity_mah: 3500 },
    camera: { rear_setup: 'Dual Camera', main_camera: '48 MP', second_camera: '12 MP' },
    connectivity: { nfc: true },
    cellular: { has_5g: true },
    multimedia: { loudspeaker: 'Stereo' },
  };

  await withPollutedPrototypes(
    {
      groups: ['hardware'],
      hardware: { chipset: 'Polluted' },
      battery: { capacity_mah: 999 },
      connectivity: { bluetooth: '5.4' },
      multimedia: { audio_features: 'Polluted' },
      design: { colors: ['Polluted'] },
      chipset: 'Polluted',
      size_inch: 6.9,
      capacity_mah: 5000,
      main_camera: '48 MP',
      second_camera: '12 MP',
      rear_setup: 'Single Camera',
      colors: ['Polluted'],
    },
    {
      0: 'PollutedColor',
      some: () => true,
      every: () => true,
      filter: () => [],
    },
    () => {
      assert.equal(categoryNeedsAiSpecs('supplements'), false);
      assert.equal(categoryNeedsAiSpecs('earbuds'), true);
      assert.equal(specificationsCompleteForCategory({}, 'earbuds'), false);
      assert.equal(
        specificationsCompleteForCategory({ ...earbuds, hardware: {} }, 'earbuds'),
        false
      );
      assert.equal(
        specificationsCompleteForCategory({ ...earbuds, design: { colors: [] } }, 'earbuds'),
        false
      );
      // Sparse array holes must not resolve through Array.prototype[0].
      assert.equal(
        specificationsCompleteForCategory(
          { ...earbuds, design: { colors: new Array(2) } },
          'earbuds'
        ),
        false
      );
      assert.equal(specificationsCompleteForCategory(earbuds, 'earbuds'), true);
      assert.equal(
        specificationsCompleteForCategory(
          { ...phone, camera: { rear_setup: 'Dual Camera', main_camera: '48 MP' } },
          'smartphones'
        ),
        false
      );
      assert.equal(
        specificationsCompleteForCategory(
          { ...phone, camera: { rear_setup: 'Dual Camera' } },
          'smartphones'
        ),
        false
      );
      assert.equal(specificationsCompleteForCategory(phone, 'smartphones'), true);
    }
  );
});

test('ai-enrich-guards reject inherited fields and non-plain objects while allowing null-prototype plain records', () => {
  const earbuds = {
    multimedia: { audio_features: 'ANC' },
    battery: { capacity_mah: 500 },
    connectivity: { bluetooth: '5.3' },
    hardware: { chipset: 'H2' },
    design: { colors: ['White'] },
  };

  class CustomSpecs {
    multimedia = { audio_features: 'ANC' };
    battery = { capacity_mah: 500 };
    connectivity = { bluetooth: '5.3' };
    hardware = { chipset: 'H2' };
    design = { colors: ['White'] };
  }

  for (const bad of [
    null,
    undefined,
    'smartphones',
    123,
    true,
    [],
    new Date(),
    new Map([['hardware', { chipset: 'H2' }]]),
    new Set(['hardware']),
    new CustomSpecs(),
    Object.create(earbuds),
  ]) {
    assert.equal(specificationsCompleteForCategory(bad, 'earbuds'), false);
  }

  assert.equal(
    specificationsCompleteForCategory(
      { ...earbuds, hardware: Object.create({ chipset: 'H2' }) },
      'earbuds'
    ),
    false
  );
  assert.equal(
    specificationsCompleteForCategory(
      { ...earbuds, design: Object.create({ colors: ['White'] }) },
      'earbuds'
    ),
    false
  );

  // Own unsafe key in a group does not count as a valid field value.
  const unsafeDesign = Object.defineProperty({}, '__proto__', {
    value: 'White',
    enumerable: true,
    configurable: true,
  });
  assert.equal(
    specificationsCompleteForCategory({ ...earbuds, design: unsafeDesign }, 'earbuds'),
    false
  );

  // Null-prototype plain objects are valid.
  const nullProtoEarbuds = Object.assign(Object.create(null) as Record<string, unknown>, {
    multimedia: Object.assign(Object.create(null), { audio_features: 'ANC' }),
    battery: Object.assign(Object.create(null), { capacity_mah: 500 }),
    connectivity: Object.assign(Object.create(null), { bluetooth: '5.3' }),
    hardware: Object.assign(Object.create(null), { chipset: 'H2' }),
    design: Object.assign(Object.create(null), { colors: ['White'] }),
  });
  assert.equal(specificationsCompleteForCategory(nullProtoEarbuds, 'earbuds'), true);

  // Revoked Proxy inputs never throw.
  const revokedObj = Proxy.revocable({}, {});
  revokedObj.revoke();
  assert.equal(specificationsCompleteForCategory(revokedObj.proxy, 'earbuds'), false);

  const revokedArr = Proxy.revocable([], {});
  revokedArr.revoke();
  assert.equal(
    specificationsCompleteForCategory(
      { ...earbuds, design: { colors: revokedArr.proxy } },
      'earbuds'
    ),
    false
  );
});

test('ai-enrich-guards survive throwing getters and malformed spec values', () => {
  const earbuds = {
    multimedia: { audio_features: 'ANC' },
    battery: { capacity_mah: 500 },
    connectivity: { bluetooth: '5.3' },
    hardware: { chipset: 'H2' },
    design: { colors: ['White'] },
  };
  const phone = {
    design: { colors: ['Black'] },
    display: { size_inch: 6.1 },
    hardware: { chipset: 'A18' },
    battery: { capacity_mah: 3500 },
    camera: { rear_setup: 'Single Camera', main_camera: '48 MP' },
    connectivity: { nfc: true },
    cellular: { has_5g: true },
    multimedia: { loudspeaker: 'Stereo' },
  };

  // Top-level throwing getter on a required group fails closed without throwing.
  const throwingRequired = Object.defineProperty({ ...earbuds }, 'hardware', {
    enumerable: true,
    get() {
      throw new Error('hardware getter exploded');
    },
  });
  assert.equal(specificationsCompleteForCategory(throwingRequired, 'earbuds'), false);

  // Top-level throwing getter on an optional group does not block completeness.
  const throwingOptional = Object.defineProperty({ ...earbuds }, 'availability', {
    enumerable: true,
    get() {
      throw new Error('availability getter exploded');
    },
  });
  assert.equal(specificationsCompleteForCategory(throwingOptional, 'earbuds'), true);

  // Throwing getter on a key field fails closed.
  const throwingChipset = Object.defineProperty({}, 'chipset', {
    enumerable: true,
    get() {
      throw new Error('chipset getter exploded');
    },
  });
  assert.equal(
    specificationsCompleteForCategory({ ...earbuds, hardware: throwingChipset }, 'earbuds'),
    false
  );

  // Throwing getter inside a non-key group is skipped when another valid field exists.
  const throwingDesignOnly = Object.defineProperty({}, 'colors', {
    enumerable: true,
    get() {
      throw new Error('colors getter exploded');
    },
  });
  assert.equal(
    specificationsCompleteForCategory({ ...earbuds, design: throwingDesignOnly }, 'earbuds'),
    false
  );
  const throwingDesignWithBackup = Object.defineProperty({ material: 'Plastic' }, 'colors', {
    enumerable: true,
    get() {
      throw new Error('colors getter exploded');
    },
  });
  assert.equal(
    specificationsCompleteForCategory({ ...earbuds, design: throwingDesignWithBackup }, 'earbuds'),
    true
  );

  // Camera group with throwing getters on optional rear cameras vs required second_camera.
  const throwingThirdCamera = Object.defineProperty(
    { rear_setup: 'Single Camera', main_camera: '48 MP' },
    'third_camera',
    {
      enumerable: true,
      get() {
        throw new Error('third_camera getter exploded');
      },
    }
  );
  assert.equal(
    specificationsCompleteForCategory({ ...phone, camera: throwingThirdCamera }, 'smartphones'),
    true
  );
  const throwingSecondCamera = Object.defineProperty(
    { rear_setup: 'Dual Camera', main_camera: '48 MP' },
    'second_camera',
    {
      enumerable: true,
      get() {
        throw new Error('second_camera getter exploded');
      },
    }
  );
  assert.equal(
    specificationsCompleteForCategory({ ...phone, camera: throwingSecondCamera }, 'smartphones'),
    false
  );

  // Array with throwing element getter and throwing length getter.
  const throwingIndexArr: unknown[] = [];
  Object.defineProperty(throwingIndexArr, 0, {
    enumerable: true,
    get() {
      throw new Error('index 0 exploded');
    },
  });
  assert.equal(
    specificationsCompleteForCategory(
      { ...earbuds, design: { colors: throwingIndexArr } },
      'earbuds'
    ),
    false
  );
  throwingIndexArr[1] = 'Black';
  assert.equal(
    specificationsCompleteForCategory(
      { ...earbuds, design: { colors: throwingIndexArr } },
      'earbuds'
    ),
    true
  );

  const throwingLengthArr = new Proxy([] as unknown[], {
    get(target, prop, receiver) {
      if (prop === 'length') throw new Error('length exploded');
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.equal(
    specificationsCompleteForCategory(
      { ...earbuds, design: { colors: throwingLengthArr } },
      'earbuds'
    ),
    false
  );

  // Cyclic arrays, deeply nested arrays, huge sparse arrays, and non-finite/control values.
  const cyclicArr: unknown[] = [];
  cyclicArr.push(cyclicArr, cyclicArr);
  assert.equal(
    specificationsCompleteForCategory({ ...earbuds, design: { colors: cyclicArr } }, 'earbuds'),
    false
  );

  const cyclicWithValue: unknown[] = [];
  cyclicWithValue.push(cyclicWithValue, 'Black');
  assert.equal(
    specificationsCompleteForCategory(
      { ...earbuds, design: { colors: cyclicWithValue } },
      'earbuds'
    ),
    true
  );

  let deepArr: unknown[] = ['Black'];
  for (let i = 0; i < 12; i += 1) {
    deepArr = [deepArr];
  }
  assert.equal(
    specificationsCompleteForCategory({ ...earbuds, design: { colors: deepArr } }, 'earbuds'),
    false
  );

  assert.equal(
    specificationsCompleteForCategory(
      { ...earbuds, design: { colors: new Array(1_000_000) } },
      'earbuds'
    ),
    false
  );

  for (const emptyVal of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    '\u0000\u0007 \n\t',
    Symbol('x'),
    123n,
    () => 'Black',
    { nested: 'Black' },
  ]) {
    assert.equal(
      specificationsCompleteForCategory({ ...earbuds, design: { colors: emptyVal } }, 'earbuds'),
      false
    );
  }

  // Zero and boolean false count as present values.
  assert.equal(
    specificationsCompleteForCategory({ ...earbuds, battery: { capacity_mah: 0 } }, 'earbuds'),
    true
  );
  assert.equal(
    specificationsCompleteForCategory({ ...phone, cellular: { has_5g: false } }, 'smartphones'),
    true
  );

  // Malformed category slugs fall back safely without throwing.
  for (const slug of [
    null,
    undefined,
    '',
    '   ',
    '__proto__',
    'constructor',
    'toString',
    123 as unknown as string,
    Symbol('slug') as unknown as string,
    {
      toString() {
        throw new Error('toString exploded');
      },
    } as unknown as string,
  ]) {
    assert.equal(categoryNeedsAiSpecs(slug), true);
    assert.equal(specificationsCompleteForCategory({}, slug), false);
  }
});
