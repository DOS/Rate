import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { cancelUnreadResponseBody } from '../fetch-response';

describe('cancelUnreadResponseBody', () => {
  test('ignores null, undefined, missing body, and missing cancel', () => {
    assert.doesNotThrow(() => cancelUnreadResponseBody(null));
    assert.doesNotThrow(() => cancelUnreadResponseBody(undefined));
    assert.doesNotThrow(() => cancelUnreadResponseBody({}));
    assert.doesNotThrow(() => cancelUnreadResponseBody({ body: null }));
    assert.doesNotThrow(() => cancelUnreadResponseBody({ body: {} }));
  });

  test('calls body.cancel() on happy path', () => {
    let calls = 0;
    const response = {
      body: {
        cancel() {
          calls += 1;
          return Promise.resolve();
        },
      },
    };
    cancelUnreadResponseBody(response);
    assert.equal(calls, 1);
  });

  test('preserves body as this-binding when invoking cancel()', () => {
    let preservedThis = false;
    const body = {
      cancel(this: unknown) {
        preservedThis = this === body;
        return Promise.resolve();
      },
    };
    cancelUnreadResponseBody({ body });
    assert.equal(preservedThis, true);
  });

  test('catches synchronous throws from cancel()', () => {
    let calls = 0;
    const response = {
      body: {
        cancel() {
          calls += 1;
          throw new Error('stream already locked');
        },
      },
    };
    assert.doesNotThrow(() => cancelUnreadResponseBody(response));
    assert.equal(calls, 1);
  });

  test('attaches rejection handler to rejected promise from cancel()', async () => {
    let calls = 0;
    let unhandledRejection: unknown = null;
    const onUnhandled = (reason: unknown) => {
      unhandledRejection = reason;
    };
    process.once('unhandledRejection', onUnhandled);

    try {
      const response = {
        body: {
          cancel() {
            calls += 1;
            return Promise.reject(new Error('stream already closed'));
          },
        },
      };
      assert.doesNotThrow(() => cancelUnreadResponseBody(response));
      assert.equal(calls, 1);
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      assert.equal(unhandledRejection, null);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
