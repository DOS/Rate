import assert from 'node:assert/strict';
import test from 'node:test';

import { gh, isRetryableGhArgs, isTransientGhError } from './lib.mjs';

test('isTransientGhError matches transient gateway and transport failures (case-insensitive)', () => {
  const transient = [
    'gh: Bad Gateway (HTTP 502)',
    'HTTP 503 Service Unavailable',
    '504 Gateway Timeout',
    'error connecting to api.github.com: bad gateway',
    'SERVICE UNAVAILABLE',
    'gateway timeout',
    'read tcp: ECONNRESET',
    'connect ETIMEDOUT 140.82.114.6:443',
    'getaddrinfo EAI_AGAIN api.github.com',
    'read: Connection Reset By Peer',
    'net/http: TLS handshake timeout',
    'Post "https://api.github.com/graphql": unexpected EOF',
    'dial tcp 140.82.114.6:443: i/o timeout',
    'http2: stream error: stream ID 1; INTERNAL_ERROR',
  ];
  for (const stderr of transient) {
    assert.equal(isTransientGhError(stderr), true, stderr);
  }
});

test('isTransientGhError rejects 4xx client errors and empty or non-string inputs', () => {
  const nonTransient = [
    'gh: Bad Request (HTTP 400)',
    'gh: Unauthorized (HTTP 401)',
    'gh: Forbidden (HTTP 403)',
    'gh: Not Found (HTTP 404)',
    'gh: Conflict (HTTP 409)',
    'gh: Reference already exists (HTTP 422)',
    'GraphQL: Could not resolve to an Issue with the number of 502 (HTTP 404)',
    '400 Bad Request',
    '401 Unauthorized',
    '403 Forbidden',
    '404 Not Found',
    '409 Conflict',
    '422 Unprocessable Entity',
    '',
    null,
    undefined,
    502,
    {},
  ];
  for (const stderr of nonTransient) {
    assert.equal(isTransientGhError(stderr), false, String(stderr));
  }
});

test('isRetryableGhArgs allows read-only CLI queries and idempotent board writes', () => {
  const retryable = [
    ['pr', 'view', '12'],
    ['pr', 'list', '--state', 'open'],
    ['pr', 'checks', '12'],
    ['pr', 'status'],
    ['pr', 'diff', '12'],
    ['issue', 'view', '42'],
    ['issue', 'list', '-R', 'DOS/Rate'],
    ['issue', 'status'],
    ['issue', 'edit', '42', '--add-label', 'status:in-progress'],
    ['run', 'list'],
    ['run', 'view', '12345'],
    ['repo', 'view', 'DOS/Rate'],
    ['label', 'create', 'agent:core', '--force'],
    ['label', 'create', 'incident', '-R', 'DOS/Rate'],
    ['project', 'item-edit', '--project-id', 'PVT_1', '--id', 'ITEM_1'],
    ['project', 'item-add', '9', '--owner', 'DOS', '--url', 'https://x'],
    ['api', 'repos/DOS/Rate/pulls/41'],
    ['api', '--paginate', 'repos/DOS/Rate/commits/abc/check-runs', '--jq', '.'],
    ['api', '-X', 'GET', 'repos/DOS/Rate/issues', '-f', 'state=open'],
    ['api', '-XGET', 'repos/DOS/Rate/issues'],
    ['api', '--method', 'get', 'repos/DOS/Rate/issues'],
    ['api', '--method=GET', 'repos/DOS/Rate/issues'],
  ];
  for (const args of retryable) {
    assert.equal(isRetryableGhArgs(args), true, args.join(' '));
  }
});

test('isRetryableGhArgs refuses non-idempotent CLI and REST mutations and invalid inputs', () => {
  const nonRetryable = [
    null,
    undefined,
    'issue list',
    [],
    ['issue'],
    ['issue', 'create', '--title', 'Bug'],
    ['issue', 'comment', '42', '--body', 'hi'],
    ['issue', 'close', '42'],
    ['issue', 'reopen', '42'],
    ['pr', 'create', '--title', 'Fix'],
    ['pr', 'comment', '12', '--body', 'hi'],
    ['pr', 'merge', '12', '--squash'],
    ['pr', 'edit', '12', '--body', 'x'],
    ['release', 'create', 'v1.0.0'],
    ['workflow', 'run', 'ci.yml'],
    ['project', 'item-delete', '--id', 'ITEM_1'],
    ['api', '-X', 'POST', 'repos/DOS/Rate/issues/1/comments', '-f', 'body=hi'],
    ['api', '-XPOST', 'repos/DOS/Rate/issues/1/comments'],
    ['api', '--method=POST', 'repos/DOS/Rate/issues/1/comments'],
    ['api', '--method', 'PUT', 'repos/DOS/Rate/pulls/1/merge'],
    ['api', '-XPATCH', 'repos/DOS/Rate/issues/1'],
    ['api', '--method=PATCH', 'repos/DOS/Rate/issues/1'],
    ['api', '-X', 'DELETE', 'repos/DOS/Rate/git/refs/heads/feat'],
    // Implicit POST in `gh api` when -f/-F/--input is given without -X GET.
    [
      'api',
      'repos/DOS/Rate/git/refs',
      '-f',
      'ref=refs/claims/7',
      '-f',
      'sha=a',
    ],
    ['api', 'repos/DOS/Rate/git/trees', '--input', '-'],
    ['api', 'repos/DOS/Rate/git/blobs', '-fcontent=hello'],
  ];
  for (const args of nonRetryable) {
    assert.equal(
      isRetryableGhArgs(args),
      false,
      Array.isArray(args) ? args.join(' ') : String(args)
    );
  }
});

test('isRetryableGhArgs distinguishes GraphQL queries from mutations (flags and stdin input)', () => {
  const queryDoc =
    'query($owner: String!, $mutation: String) { repository(owner: $owner) { issue(number: 1) { title } } }';
  const shorthandDoc = '{ repository(owner: "DOS", name: "Rate") { id } }';
  const mutationDoc =
    'mutation($id: ID!) { updateRefs(input: {repositoryId: $id}) { clientMutationId } }';
  const commentedMutationDoc =
    '# update lock\nfragment F on Issue { id }\nmutation { addComment(input: {}) { clientMutationId } }';

  assert.equal(
    isRetryableGhArgs(['api', 'graphql', '-f', `query=${queryDoc}`]),
    true
  );
  assert.equal(
    isRetryableGhArgs(['api', 'graphql', '-F', `query=${shorthandDoc}`]),
    true
  );
  assert.equal(
    isRetryableGhArgs(['api', 'graphql', `--raw-field=query=${shorthandDoc}`]),
    true
  );
  assert.equal(
    isRetryableGhArgs(
      ['api', 'graphql', '--input', '-'],
      JSON.stringify({ query: queryDoc, variables: { owner: 'DOS' } })
    ),
    true
  );
  assert.equal(
    isRetryableGhArgs(['api', 'graphql', '--input', '-'], shorthandDoc),
    true
  );

  assert.equal(
    isRetryableGhArgs(['api', 'graphql', '-f', `query=${mutationDoc}`]),
    false
  );
  assert.equal(
    isRetryableGhArgs([
      'api',
      'graphql',
      '--raw-field',
      `query=${commentedMutationDoc}`,
    ]),
    false
  );
  assert.equal(
    isRetryableGhArgs(
      ['api', 'graphql', '--input', '-'],
      JSON.stringify({ query: mutationDoc })
    ),
    false
  );
  assert.equal(
    isRetryableGhArgs(['api', 'graphql', '--input', '-'], mutationDoc),
    false
  );
  assert.equal(isRetryableGhArgs(['api', 'graphql']), false);
});

test('isRetryableGhArgs hardens GraphQL comment/delimiter parsing and @file/--input handling', () => {
  // Unmatched quotes in `#` comments must not mask a later mutation.
  assert.equal(
    isRetryableGhArgs([
      'api',
      'graphql',
      '-f',
      'query=# comment with unmatched " quote\nmutation { deleteThing { id } } # "',
    ]),
    false
  );
  assert.equal(
    isRetryableGhArgs([
      'api',
      'graphql',
      '-f',
      'query=# comment with "unmatched\nquery { viewer { login } }',
    ]),
    true
  );

  // Escaped triple-quotes (`\"""`) inside block strings must not end the block early.
  assert.equal(
    isRetryableGhArgs([
      'api',
      'graphql',
      '-f',
      'query=fragment F on Query { field(arg: """hello \\""" world""") } mutation M { deleteThing(note: """bye""") { id } }',
    ]),
    false
  );
  assert.equal(
    isRetryableGhArgs([
      'api',
      'graphql',
      '-f',
      'query=query { a(x: """hello \\""" world""", y: """""", z: """a " b""") }',
    ]),
    true
  );

  // Require at least one top-level `{ ... }` selection block and balanced delimiters.
  for (const invalidDoc of [
    'query',
    'query Viewer',
    'query { viewer { login }',
    'query viewer { login } }',
    'query ($a: Int { viewer { login } }',
    'query $a: Int) { viewer { login } }',
  ]) {
    assert.equal(
      isRetryableGhArgs(['api', 'graphql', '-f', `query=${invalidDoc}`]),
      false,
      invalidDoc
    );
  }

  // `-F` / `--field` treat `@<path>` as a file read, which cannot be inspected.
  for (const args of [
    ['api', 'graphql', '-F', 'query=@mutation.graphql'],
    ['api', 'graphql', '--field', 'query=@query.graphql'],
    ['api', 'graphql', '--field=query=@{}'],
    ['api', 'graphql', '-Fquery=@foo.gql'],
    ['api', 'graphql', '-F'],
    ['api', 'graphql', '-f'],
    ['api', 'graphql', '--input'],
  ]) {
    assert.equal(isRetryableGhArgs(args), false, args.join(' '));
  }

  // `-f` / `--raw-field` sends a literal string, so read-only queries still pass.
  assert.equal(
    isRetryableGhArgs(['api', 'graphql', '-f', 'query={ viewer { login } }']),
    true
  );

  // `--input <path>` other than `-` fails closed even if `input` is provided.
  assert.equal(
    isRetryableGhArgs(
      ['api', 'graphql', '--input', 'query.graphql'],
      JSON.stringify({ query: '{ viewer { login } }' })
    ),
    false
  );
  assert.equal(
    isRetryableGhArgs(
      ['api', 'graphql', '--input=query.graphql'],
      JSON.stringify({ query: '{ viewer { login } }' })
    ),
    false
  );
  assert.equal(
    isRetryableGhArgs(
      ['api', 'graphql', '--input', '-'],
      JSON.stringify({ query: 'query { viewer { login } }' })
    ),
    true
  );
  assert.equal(
    isRetryableGhArgs(
      ['api', 'graphql', '--input', '-'],
      JSON.stringify({ query: 'mutation { deleteThing { id } }' })
    ),
    false
  );
  // Combining `--input -` with `-f query=...` fails closed so stdin mutations
  // cannot hide behind `-f`.
  assert.equal(
    isRetryableGhArgs(
      ['api', 'graphql', '--input', '-', '-f', 'query={ viewer { login } }'],
      JSON.stringify({ query: 'mutation { deleteThing { id } }' })
    ),
    false
  );
  assert.equal(
    isRetryableGhArgs(
      ['api', 'graphql', '--input=-', '-f', 'query={ viewer { login } }'],
      JSON.stringify({ query: '{ viewer { login } }' })
    ),
    false
  );
});

test('gh retries transient 502 on retryable calls and returns success', () => {
  let attempts = 0;
  const result = gh(['project', 'item-edit', '--id', 'ITEM_1'], {
    retryDelayMs: 0,
    runner: () => {
      attempts += 1;
      if (attempts < 3) {
        return {
          status: 1,
          stdout: '',
          stderr: 'gh: Bad Gateway (HTTP 502)\n',
        };
      }
      return { status: 0, stdout: 'ok\n', stderr: '' };
    },
  });
  assert.equal(attempts, 3);
  assert.deepEqual(result, { status: 0, stdout: 'ok\n', stderr: '' });

  let apiAttempts = 0;
  const apiResult = gh(['api', 'repos/DOS/Rate/pulls/41'], {
    retryDelayMs: 0,
    runner: () => {
      apiAttempts += 1;
      if (apiAttempts === 1) {
        return {
          status: 1,
          stdout: '',
          stderr: 'Post "https://api.github.com": TLS handshake timeout',
        };
      }
      return { status: 0, stdout: '{"number":41}', stderr: '' };
    },
  });
  assert.equal(apiAttempts, 2);
  assert.equal(apiResult.stdout, '{"number":41}');
});

test('gh retries read-only GraphQL queries on 502 but never GraphQL mutations', () => {
  let queryAttempts = 0;
  const queryRes = gh(['api', 'graphql', '-f', 'query={ viewer { login } }'], {
    retryDelayMs: 0,
    runner: () => {
      queryAttempts += 1;
      return queryAttempts === 1
        ? { status: 1, stdout: '', stderr: 'HTTP 502 Bad Gateway' }
        : { status: 0, stdout: '{"data":{}}', stderr: '' };
    },
  });
  assert.equal(queryAttempts, 2);
  assert.equal(queryRes.stdout, '{"data":{}}');

  let mutationAttempts = 0;
  assert.throws(
    () =>
      gh(
        [
          'api',
          'graphql',
          '-f',
          'query=mutation { addComment(input: {}) { clientMutationId } }',
        ],
        {
          retryDelayMs: 0,
          runner: () => {
            mutationAttempts += 1;
            return {
              status: 1,
              stdout: '',
              stderr: 'gh: Bad Gateway (HTTP 502)',
            };
          },
        }
      ),
    /gh api graphql failed: gh: Bad Gateway \(HTTP 502\)/
  );
  assert.equal(mutationAttempts, 1);
});

test('gh stops immediately on 422, non-retryable mutations, or runner error', () => {
  let attempts422 = 0;
  assert.throws(
    () =>
      gh(['issue', 'edit', '42', '--add-label', 'x'], {
        retryDelayMs: 0,
        runner: () => {
          attempts422 += 1;
          return {
            status: 1,
            stdout: '',
            stderr: 'gh: Validation Failed (HTTP 422)\n',
          };
        },
      }),
    /gh issue edit failed: gh: Validation Failed \(HTTP 422\)/
  );
  assert.equal(attempts422, 1);

  for (const args of [
    ['issue', 'comment', '42', '--body', 'hello'],
    ['pr', 'create', '--title', 'feat: x'],
  ]) {
    let attempts = 0;
    assert.throws(
      () =>
        gh(args, {
          retryDelayMs: 0,
          runner: () => {
            attempts += 1;
            return {
              status: 1,
              stdout: '',
              stderr: 'gh: Bad Gateway (HTTP 502)',
            };
          },
        }),
      /failed: gh: Bad Gateway \(HTTP 502\)/
    );
    assert.equal(attempts, 1, args.join(' '));
  }

  let spawnErrorAttempts = 0;
  assert.throws(
    () =>
      gh(['pr', 'view', '12'], {
        retryDelayMs: 0,
        runner: () => {
          spawnErrorAttempts += 1;
          return {
            status: null,
            stdout: '',
            stderr: '',
            error: new Error('spawnSync gh ENOENT'),
          };
        },
      }),
    /ENOENT/
  );
  assert.equal(spawnErrorAttempts, 1);
});

test('gh throws after maxRetries and honors allowFailure', () => {
  let attempts = 0;
  assert.throws(
    () =>
      gh(['api', 'repos/DOS/Rate/issues/1'], {
        maxRetries: 2,
        retryDelayMs: 0,
        runner: () => {
          attempts += 1;
          return {
            status: 1,
            stdout: '',
            stderr: 'gh: Service Unavailable (HTTP 503)\n',
          };
        },
      }),
    /^Error: gh api repos\/DOS\/Rate\/issues\/1 failed: gh: Service Unavailable \(HTTP 503\)$/
  );
  assert.equal(attempts, 3);

  let allowedAttempts = 0;
  const res = gh(['issue', 'edit', '1', '--add-label', 'x'], {
    allowFailure: true,
    maxRetries: 1,
    retryDelayMs: 0,
    runner: () => {
      allowedAttempts += 1;
      return {
        status: 1,
        stdout: '',
        stderr: 'gh: Gateway Timeout (HTTP 504)',
      };
    },
  });
  assert.equal(allowedAttempts, 2);
  assert.deepEqual(res, {
    status: 1,
    stdout: '',
    stderr: 'gh: Gateway Timeout (HTTP 504)',
  });
});
