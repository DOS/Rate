// The unit-test preload that fails placeholder Supabase requests at once (DOS/Rate#4181).
//   node scripts/run-unit-tests.mjs register-offline-supabase
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import {
  PLACEHOLDER_SUPABASE_HOST,
  withOfflineSupabase,
} from '../../../scripts/register-offline-supabase.mjs';

const placeholderUrl = `https://${PLACEHOLDER_SUPABASE_HOST}`;

test('a supabase-js read of the placeholder host fails without the retry backoff', async () => {
  let realCalls = 0;
  let attempts = 0;
  const offline = withOfflineSupabase(async () => {
    realCalls += 1;
    return new Response('[]');
  });
  const client = createClient(placeholderUrl, 'placeholder-key', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: (input: RequestInfo | URL, init?: RequestInit) => {
        attempts += 1;
        return offline(input, init);
      },
    },
  });

  const { data, error } = await client.from('items').select('slug');

  assert.equal(data, null);
  assert.equal(error?.message, 'TypeError: fetch failed');
  assert.equal(realCalls, 0, 'the placeholder host must not reach the network');
  // A retried read makes 4 attempts and waits 1s + 2s + 4s between them.
  assert.equal(attempts, 1, 'the read must not be retried');
});

test('other hosts reach the real fetch with their arguments unchanged', async () => {
  const calls: unknown[][] = [];
  const reply = new Response('ok');
  const wrapped = withOfflineSupabase(async (...args: unknown[]) => {
    calls.push(args);
    return reply;
  });
  const init = { method: 'POST' };

  assert.equal(await wrapped('https://rate.vn/api/health', init), reply);
  assert.equal(
    await wrapped(new URL(`https://not-${PLACEHOLDER_SUPABASE_HOST}/`)),
    reply
  );
  assert.deepEqual(calls[0], ['https://rate.vn/api/health', init]);
  assert.equal(calls.length, 2);
});

test('URL and Request inputs for the placeholder host are failed too', async () => {
  const wrapped = withOfflineSupabase(async () => new Response('unexpected'));
  for (const input of [
    new URL(`${placeholderUrl}/rest/v1/items`),
    new Request(`${placeholderUrl}/rest/v1/items`),
  ]) {
    await assert.rejects(wrapped(input), {
      name: 'TypeError',
      message: 'fetch failed',
      code: 'ABORT_ERR',
    });
  }
});

test('an aborted request rejects with its own abort reason', async () => {
  const wrapped = withOfflineSupabase(async () => new Response('unexpected'));
  await assert.rejects(
    wrapped(placeholderUrl, { signal: AbortSignal.abort() }),
    { name: 'AbortError' }
  );
});

test('the runner preloads the stub and CI uses the host it covers', () => {
  const read = (path: string) =>
    readFileSync(new URL(path, import.meta.url), 'utf8');
  assert.match(
    read('../../../scripts/run-unit-tests.mjs'),
    /'--import',\s*'\.\.\/web\/scripts\/register-offline-supabase\.mjs'/
  );
  assert.ok(
    read('../../../../../.github/workflows/ci.yml').includes(
      `NEXT_PUBLIC_SUPABASE_URL: ${placeholderUrl}`
    )
  );
});
