import assert from 'node:assert/strict';
import test from 'node:test';
import {
  fetchResendUnsubscribedEmails,
  parseResendContactsPage,
  parseResendSendEmailId,
} from '../alert-mailer.js';

const STUB_RESEND_KEY = ['re', 'json', 'guard', 'stub'].join('_');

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

test('parseResendSendEmailId strips CR/LF, accepts non-JSON 2xx bodies as null, and rejects non-record or inherited ids', () => {
  assert.equal(
    parseResendSendEmailId(JSON.stringify({ id: '  re_msg_1\r\n_clean\t' })),
    're_msg_1 _clean'
  );
  assert.equal(parseResendSendEmailId(JSON.stringify({ id: '\r\n\u2028  ' })), null);
  assert.equal(parseResendSendEmailId(''), null);
  assert.equal(parseResendSendEmailId('   \n  '), null);
  assert.equal(parseResendSendEmailId('OK'), null);
  assert.equal(parseResendSendEmailId(JSON.stringify(['re_arr_id'])), null);
  assert.equal(parseResendSendEmailId(JSON.stringify(42)), null);
  assert.equal(parseResendSendEmailId(JSON.stringify(null)), null);
  assert.equal(parseResendSendEmailId(JSON.stringify({ id: 12345 })), null);

  const fromProtoId = withPrototypeKey('id', 're_proto_spoof', () =>
    parseResendSendEmailId(JSON.stringify({ status: 'queued' }))
  );
  assert.equal(fromProtoId, null);
});

test('parseResendContactsPage validates shape, ignores non-record items and inherited prototype keys', () => {
  assert.throws(
    () => parseResendContactsPage('not-json{'),
    /Resend GET \/audiences\/contacts returned invalid JSON\./
  );
  assert.throws(
    () => parseResendContactsPage(JSON.stringify(['array-root'])),
    /Resend GET \/audiences\/contacts returned non-object payload\./
  );
  assert.throws(
    () => parseResendContactsPage(JSON.stringify(null)),
    /Resend GET \/audiences\/contacts returned non-object payload\./
  );
  assert.throws(
    () => parseResendContactsPage(JSON.stringify({ has_more: false })),
    /Resend GET \/audiences\/contacts payload is missing data array\./
  );
  assert.throws(
    () => parseResendContactsPage(JSON.stringify({ data: [], has_more: 'true' })),
    /Resend GET \/audiences\/contacts payload is missing boolean has_more\./
  );

  // Inherited prototype `data` and `has_more` must be ignored
  withPrototypeKey(
    'data',
    [{ id: 'c_proto', email: 'proto@example.com', unsubscribed: true }],
    () => {
      assert.throws(
        () => parseResendContactsPage(JSON.stringify({ has_more: false })),
        /missing data array/
      );
    }
  );
  withPrototypeKey('has_more', false, () => {
    assert.throws(
      () => parseResendContactsPage(JSON.stringify({ data: [] })),
      /missing boolean has_more/
    );
  });

  // Nested arrays/primitives in `data` and inherited contact fields are skipped cleanly
  const parsed = withPrototypeKey('unsubscribed', true, () =>
    withPrototypeKey('email', 'inherited@example.com', () =>
      withPrototypeKey('id', 'proto_tail_id', () =>
        parseResendContactsPage(
          JSON.stringify({
            has_more: true,
            data: [
              ['nested-array-item'],
              null,
              'scalar-item',
              { id: 'c_1', email: '  BuyerOne@Example.COM ', unsubscribed: true },
              { id: 'c_2', email: 'active@example.com', unsubscribed: false },
              { id: 'c_3', unsubscribed: true },
              {},
            ],
          })
        )
      )
    )
  );
  assert.deepEqual(parsed, {
    unsubscribedEmails: ['buyerone@example.com'],
    hasMore: true,
    lastId: null,
  });

  const validCursorPage = parseResendContactsPage(
    JSON.stringify({
      has_more: true,
      data: [
        ['nested-array-item'],
        { id: '  c_tail_10  ', email: 'sub@example.com', unsubscribed: true },
      ],
    })
  );
  assert.deepEqual(validCursorPage, {
    unsubscribedEmails: ['sub@example.com'],
    hasMore: true,
    lastId: 'c_tail_10',
  });
});

test('fetchResendUnsubscribedEmails handles multi-page cursors and rejects stalled, array-tail, or inherited cursors', async () => {
  const afterCursors: Array<string | null> = [];
  const multiPageFetch = (async (input: string | URL | Request) => {
    const parsedUrl = new URL(String(input));
    const after = parsedUrl.searchParams.get('after');
    afterCursors.push(after);
    if (after === null) {
      return new Response(
        JSON.stringify({
          has_more: true,
          data: [['ignored-array'], { id: 'cur_1', email: 'One@Example.com', unsubscribed: true }],
        }),
        { status: 200 }
      );
    }
    return new Response(
      JSON.stringify({
        has_more: false,
        data: [{ id: 'cur_2', email: 'Two@Example.com', unsubscribed: true }],
      }),
      { status: 200 }
    );
  }) as typeof fetch;

  const emails = await fetchResendUnsubscribedEmails({
    resendApiKey: STUB_RESEND_KEY,
    audienceId: 'aud_123',
    fetchImpl: multiPageFetch,
  });
  assert.deepEqual(afterCursors, [null, 'cur_1']);
  assert.deepEqual([...emails].sort(), ['one@example.com', 'two@example.com']);

  // Stalled cursor (repeats previous id)
  let callCount = 0;
  await assert.rejects(
    fetchResendUnsubscribedEmails({
      resendApiKey: STUB_RESEND_KEY,
      audienceId: 'aud_123',
      fetchImpl: (async () => {
        callCount += 1;
        return new Response(
          JSON.stringify({
            has_more: true,
            data: [{ id: 'same_cur', email: `u${callCount}@example.com`, unsubscribed: true }],
          }),
          { status: 200 }
        );
      }) as typeof fetch,
    }),
    /without an advancing cursor id/
  );

  // Nested array tail when has_more is true must reject
  await assert.rejects(
    fetchResendUnsubscribedEmails({
      resendApiKey: STUB_RESEND_KEY,
      audienceId: 'aud_123',
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            has_more: true,
            data: [{ id: 'cur_ok' }, ['nested-tail']],
          }),
          { status: 200 }
        )) as typeof fetch,
    }),
    /without an advancing cursor id/
  );

  // Control characters in cursor id must reject
  await assert.rejects(
    fetchResendUnsubscribedEmails({
      resendApiKey: STUB_RESEND_KEY,
      audienceId: 'aud_123',
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            has_more: true,
            data: [{ id: 'cur\nbad' }],
          }),
          { status: 200 }
        )) as typeof fetch,
    }),
    /without an advancing cursor id/
  );

  // Inherited Object.prototype.id must not advance pagination
  await withPrototypeKey('id', 'proto_cur', () =>
    assert.rejects(
      fetchResendUnsubscribedEmails({
        resendApiKey: STUB_RESEND_KEY,
        audienceId: 'aud_123',
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              has_more: true,
              data: [{}],
            }),
            { status: 200 }
          )) as typeof fetch,
      }),
      /without an advancing cursor id/
    )
  );
});
