// Fails requests to the placeholder Supabase host at once in unit tests
// (DOS/Rate#4181). CI sets NEXT_PUBLIC_SUPABASE_URL to a host that serves
// nothing, so a read that a test does not stub is expected to fail. supabase-js
// retries a rejected GET after 1s, 2s and 4s, so each of those reads cost 7
// seconds of idle waiting, and a few files spent over a minute that way.
//
// The error keeps undici's shape (`TypeError: fetch failed`), so the code under
// test takes the same path. `ABORT_ERR` is the code postgrest-js reads as "do
// not retry". Every other host goes to the real fetch, and a test that assigns
// its own `globalThis.fetch` replaces this one as before.
export const PLACEHOLDER_SUPABASE_HOST = 'example.supabase.co';

function requestHost(input) {
  try {
    const url =
      typeof input === 'string' || input instanceof URL ? input : input.url;
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

export function withOfflineSupabase(realFetch) {
  return async function fetch(input, init) {
    if (requestHost(input) !== PLACEHOLDER_SUPABASE_HOST) {
      return realFetch(input, init);
    }
    // As with the real fetch, an aborted request rejects with its own reason.
    (init?.signal ?? input?.signal)?.throwIfAborted();
    throw Object.assign(new TypeError('fetch failed'), {
      code: 'ABORT_ERR',
      cause: new Error(`${PLACEHOLDER_SUPABASE_HOST} is offline in unit tests`),
    });
  };
}

globalThis.fetch = withOfflineSupabase(globalThis.fetch);
