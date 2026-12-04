import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AiSpecEnricher,
  extractEnrichPayloadFields,
  extractSpecEnrichCompletion,
  extractSpecEnrichUsage,
} from '../ai-spec-enricher.js';

function withPrototypeKey<T>(key: string, value: unknown, fn: () => T): T {
  Object.defineProperty(Object.prototype, key, {
    value,
    configurable: true,
    writable: true,
    enumerable: false,
  });
  try {
    return fn();
  } finally {
    delete (Object.prototype as Record<string, unknown>)[key];
  }
}

test('extractSpecEnrichUsage extracts bounded integer counts and defaults invalid values to zero', () => {
  assert.deepEqual(
    extractSpecEnrichUsage({
      usage: { prompt_tokens: 1250, completion_tokens: 340 },
    }),
    { promptTokens: 1250, completionTokens: 340 }
  );

  assert.deepEqual(
    extractSpecEnrichUsage({
      usage: { prompt_tokens: 0, completion_tokens: 0 },
    }),
    { promptTokens: 0, completionTokens: 0 }
  );

  for (const invalid of [
    null,
    undefined,
    'usage',
    42,
    [],
    {},
    { usage: null },
    { usage: 'bad' },
    { usage: [] },
    { usage: { prompt_tokens: -1, completion_tokens: 1.5 } },
    { usage: { prompt_tokens: 10_000_001, completion_tokens: Number.NaN } },
  ]) {
    assert.deepEqual(extractSpecEnrichUsage(invalid), { promptTokens: 0, completionTokens: 0 });
  }
});

test('extractSpecEnrichCompletion validates structure and preserves usage counts', () => {
  const validContent = '{"specifications":{"hardware":{"chipset":"Snapdragon 8 Gen 3"}}}';
  assert.deepEqual(
    extractSpecEnrichCompletion({
      choices: [{ message: { content: validContent } }],
      usage: { prompt_tokens: 512, completion_tokens: 128 },
    }),
    {
      content: validContent,
      promptTokens: 512,
      completionTokens: 128,
    }
  );

  assert.deepEqual(
    extractSpecEnrichCompletion({
      choices: [{ message: { content: '  {"ram_gb":8}  ' } }],
    }),
    {
      content: '  {"ram_gb":8}  ',
      promptTokens: 0,
      completionTokens: 0,
    }
  );

  for (const invalid of [
    null,
    undefined,
    'text',
    123,
    true,
    [],
    {},
    { choices: null },
    { choices: 'not-an-array' },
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
    { choices: [{ message: { content: 42 } }] },
    { choices: [{ message: { content: { ram_gb: 8 } } }] },
    { choices: [{ message: { content: ['ram_gb'] } }] },
    { choices: [{ message: { content: '' } }] },
    { choices: [{ message: { content: '   \n\t  ' } }] },
  ]) {
    assert.equal(extractSpecEnrichCompletion(invalid), null);
  }
});

test('extractSpecEnrichCompletion and extractSpecEnrichUsage ignore inherited prototype keys', () => {
  assert.deepEqual(
    extractSpecEnrichUsage(Object.create({ usage: { prompt_tokens: 99, completion_tokens: 11 } })),
    { promptTokens: 0, completionTokens: 0 }
  );
  assert.deepEqual(
    extractSpecEnrichUsage({
      usage: Object.create({ prompt_tokens: 99, completion_tokens: 11 }),
    }),
    { promptTokens: 0, completionTokens: 0 }
  );

  for (const inheritedPayload of [
    Object.create({ choices: [{ message: { content: '{"ram_gb":8}' } }] }),
    { choices: [Object.create({ message: { content: '{"ram_gb":8}' } })] },
    { choices: [{ message: Object.create({ content: '{"ram_gb":8}' }) }] },
  ]) {
    assert.equal(extractSpecEnrichCompletion(inheritedPayload), null);
  }

  const fromProtoUsage = withPrototypeKey(
    'usage',
    { prompt_tokens: 777, completion_tokens: 88 },
    () => extractSpecEnrichUsage({})
  );
  assert.deepEqual(fromProtoUsage, { promptTokens: 0, completionTokens: 0 });

  const fromProtoChoices = withPrototypeKey(
    'choices',
    [{ message: { content: '{"ram_gb":8}' } }],
    () => extractSpecEnrichCompletion({})
  );
  assert.equal(fromProtoChoices, null);

  const fromProtoMessage = withPrototypeKey('message', { content: '{"ram_gb":8}' }, () =>
    extractSpecEnrichCompletion({ choices: [{}] })
  );
  assert.equal(fromProtoMessage, null);

  const fromProtoContent = withPrototypeKey('content', '{"ram_gb":8}', () =>
    extractSpecEnrichCompletion({ choices: [{ message: {} }] })
  );
  assert.equal(fromProtoContent, null);
});

test('extractEnrichPayloadFields handles valid payloads, fallback specs, invalid roots, and inherited keys', () => {
  for (const invalid of [null, undefined, 'str', 10, false, []]) {
    assert.equal(extractEnrichPayloadFields(invalid), null);
  }

  const structured = extractEnrichPayloadFields({
    ram_gb: 12,
    storage_gb: 256,
    screen_size_inch: 6.7,
    battery_mah: 5000,
    has_5g: true,
    specifications: {
      hardware: { chipset: 'Dimensity 9300', ram_gb: 12, storage_gb: 256 },
      custom_fields: { injected: 'must-be-dropped' },
    },
    key_specs: { chip: 'Dimensity 9300', screen: '6.7" AMOLED' },
  });
  assert.ok(structured);
  assert.equal(structured.ramGb, 12);
  assert.equal(structured.storageGb, 256);
  assert.equal(structured.screenSizeInch, 6.7);
  assert.equal(structured.batteryMah, 5000);
  assert.equal(structured.has5g, true);
  assert.equal(structured.specifications.hardware?.chipset, 'Dimensity 9300');
  assert.equal(structured.specifications.custom_fields, undefined);
  assert.deepEqual(structured.rawKeySpecs, {
    chip: 'Dimensity 9300',
    screen: '6.7" AMOLED',
  });

  // Falls back to root when own `specifications` is absent or not a plain record.
  const flat = extractEnrichPayloadFields({
    specifications: ['not-a-record'],
    hardware: { chipset: 'Snapdragon 7+ Gen 3' },
    ram_gb: 8,
  });
  assert.ok(flat);
  assert.equal(flat.specifications.hardware?.chipset, 'Snapdragon 7+ Gen 3');
  assert.equal(flat.ramGb, 8);

  // Ignores inherited `specifications`, `ram_gb`, and `key_specs` on prototype.
  const inheritedRoot = Object.create({
    specifications: { hardware: { chipset: 'SpoofedChip' } },
    ram_gb: 64,
    key_specs: { chip: 'SpoofedChip' },
  });
  inheritedRoot.battery_mah = 4500;
  const fromInheritedRoot = extractEnrichPayloadFields(inheritedRoot);
  assert.ok(fromInheritedRoot);
  assert.equal(fromInheritedRoot.ramGb, undefined);
  assert.equal(fromInheritedRoot.batteryMah, 4500);
  assert.equal(fromInheritedRoot.specifications.hardware, undefined);
  assert.deepEqual(fromInheritedRoot.rawKeySpecs, {});

  const fromProtoSpecs = withPrototypeKey(
    'specifications',
    { hardware: { chipset: 'LeakedFromProto' } },
    () => extractEnrichPayloadFields({ ram_gb: 8 })
  );
  assert.ok(fromProtoSpecs);
  assert.equal(fromProtoSpecs.specifications.hardware, undefined);

  const fromProtoRam = withPrototypeKey('ram_gb', 99, () =>
    extractEnrichPayloadFields({ specifications: { hardware: { chipset: 'OwnChip' } } })
  );
  assert.ok(fromProtoRam);
  assert.equal(fromProtoRam.ramGb, undefined);
  assert.equal(fromProtoRam.specifications.hardware?.chipset, 'OwnChip');

  const fromProtoKeySpecs = withPrototypeKey('key_specs', { chip: 'ProtoChip' }, () =>
    extractEnrichPayloadFields({ specifications: {} })
  );
  assert.ok(fromProtoKeySpecs);
  assert.deepEqual(fromProtoKeySpecs.rawKeySpecs, {});
});

test('fetchSpecsFromAi returns null cleanly when response.json() throws SyntaxError', async () => {
  const originalFetch = globalThis.fetch;
  let cancelCalls = 0;

  globalThis.fetch = (async () =>
    ({
      ok: true,
      status: 200,
      body: {
        cancel() {
          cancelCalls += 1;
          return Promise.resolve();
        },
      },
      json() {
        return Promise.reject(new SyntaxError('Unexpected token < in JSON'));
      },
    }) as unknown as Response) as typeof fetch;

  try {
    const enricher = new AiSpecEnricher({ provider: 'openai', apiKey: 'test-key' });
    const result = await enricher.fetchSpecsFromAi({
      brand: 'Acme',
      model: 'Phone One',
      storageGb: 128,
      ramGb: 8,
      categorySlug: 'smartphones',
    });
    assert.equal(result, null);
    assert.equal(cancelCalls, 1);
    assert.equal(enricher.getUsage().calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fetchSpecsFromAi records usage even when message content is empty or invalid JSON', async () => {
  const originalFetch = globalThis.fetch;
  let callIndex = 0;

  globalThis.fetch = (async () => {
    const current = callIndex;
    callIndex += 1;
    if (current === 0) {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '   ' } }],
          usage: { prompt_tokens: 400, completion_tokens: 15 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: 'not valid json at all' } }],
        usage: { prompt_tokens: 250, completion_tokens: 20 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const enricher = new AiSpecEnricher({ provider: 'openai', apiKey: 'test-key' });

    const emptyRes = await enricher.fetchSpecsFromAi({
      brand: 'Acme',
      model: 'Phone Empty',
      storageGb: 128,
      ramGb: 8,
      categorySlug: 'smartphones',
    });
    assert.equal(emptyRes, null);

    const invalidJsonRes = await enricher.fetchSpecsFromAi({
      brand: 'Acme',
      model: 'Phone InvalidJson',
      storageGb: 256,
      ramGb: 12,
      categorySlug: 'smartphones',
    });
    assert.equal(invalidJsonRes, null);

    const usage = enricher.getUsage();
    assert.equal(usage.calls, 2);
    assert.equal(usage.promptTokens, 650);
    assert.equal(usage.completionTokens, 35);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
