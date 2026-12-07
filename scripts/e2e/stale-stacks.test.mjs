import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isProcessAlive,
  pruneStaleStacks,
  staleStackPids,
} from './stale-stacks.mjs';

const alive = (pids) => (pid) => pids.includes(pid);

test('finds stacks whose owner is gone, once per PID', () => {
  const names = [
    'rate-e2e-111-db',
    'rate-e2e-111-rest',
    'rate-e2e-111',
    'rate-e2e-222-db',
    'rate-e2e-222-rest',
  ];
  assert.deepEqual(staleStackPids(names, alive([222]), 1), [111]);
});

test('keeps stacks of live runs and of this run', () => {
  const names = ['rate-e2e-5-db', 'rate-e2e-6-rest', 'rate-e2e-7'];
  assert.deepEqual(staleStackPids(names, alive([5, 6]), 7), []);
});

test('ignores names that are not E2E stacks', () => {
  const names = [
    'rate-migration-replay-1',
    'rate-e2e-abc-db',
    'rate-e2e-12-web',
    'other-rate-e2e-3-db',
    'postgres',
  ];
  assert.deepEqual(staleStackPids(names, alive([]), 1), []);
});

test('tolerates whitespace from docker output', () => {
  assert.deepEqual(staleStackPids(['rate-e2e-9-db\r'], alive([]), 1), [9]);
});

test('this process is alive', () => {
  assert.equal(isProcessAlive(process.pid), true);
});

test('staleStackPids rejects non-array, sparse, hostile, non-string, and control-char names', () => {
  for (const badNames of [null, undefined, 'rate-e2e-9-db', 123, {}]) {
    assert.deepEqual(staleStackPids(badNames, alive([]), 1), []);
  }

  const revoked = Proxy.revocable(['rate-e2e-9-db'], {});
  revoked.revoke();
  assert.deepEqual(staleStackPids(revoked.proxy, alive([]), 1), []);

  // eslint-disable-next-line no-sparse-arrays
  const sparse = [, 'rate-e2e-10-db', , null, 42, {}];
  Object.defineProperty(sparse, 6, {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });
  assert.deepEqual(staleStackPids(sparse, alive([]), 1), [10]);

  const badEntries = [
    'rate-e2e-11-db\u0000',
    'rate-e2e-12-db\n',
    '\nrate-e2e-13-db',
    'rate-e2e-14\r-db',
    'rate-e2e-15\u001b-db',
    'rate-e2e-16-db\uD800',
    'rate-e2e-17-db\uDC00',
  ];
  assert.deepEqual(staleStackPids(badEntries, alive([]), 1), []);
});

test('staleStackPids rejects invalid PIDs (<= 1, leading zero, overflow) and fails closed on throwing isAlive', () => {
  const names = [
    'rate-e2e-0-db',
    'rate-e2e-1-db',
    'rate-e2e-007-db',
    'rate-e2e-0111-rest',
    'rate-e2e--5-db',
    `rate-e2e-${Number.MAX_SAFE_INTEGER + 1}-db`,
    'rate-e2e-999999999999999999999-db',
    'rate-e2e-42-db',
  ];
  assert.deepEqual(staleStackPids(names, alive([]), 1), [42]);

  assert.deepEqual(staleStackPids(['rate-e2e-42-db'], null, 1), []);
  assert.deepEqual(
    staleStackPids(
      ['rate-e2e-42-db', 'rate-e2e-43-db'],
      (pid) => {
        if (pid === 42) throw new Error('probe failed');
        return false;
      },
      1
    ),
    [43]
  );
});

test('staleStackPids fails closed on malformed selfPid', () => {
  const names = ['rate-e2e-42-db'];
  const badSelfPids = [
    null,
    undefined,
    NaN,
    0,
    -0,
    -1,
    1.5,
    Infinity,
    -Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    '42',
    {},
  ];
  for (const selfPid of badSelfPids) {
    assert.deepEqual(staleStackPids(names, alive([]), selfPid), []);
  }
});

test('isProcessAlive rejects non-safe-integer, <= 1, -0, and overflow PIDs', () => {
  const invalidPids = [
    null,
    undefined,
    '123',
    NaN,
    Infinity,
    -Infinity,
    -1,
    -process.pid,
    0,
    -0,
    1,
    1.5,
    Number.MAX_SAFE_INTEGER + 1,
  ];
  for (const pid of invalidPids) {
    assert.equal(isProcessAlive(pid), false, String(pid));
  }
});

test('pruneStaleStacks filters noisy docker output and removes only exact stale stack resources', () => {
  const calls = [];
  const logs = [];
  const runner = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (args[0] === 'ps') {
      return {
        status: 0,
        stdout: [
          'WARNING: noisy header',
          'rate-e2e-111-db\r',
          'rate-e2e-111-rest',
          'rate-e2e-111-other',
          'rate-e2e-111---flag',
          'rate-e2e-111-db\u0000',
          'rate-e2e-007-db',
          'rate-e2e-1-db',
          'rate-e2e-222-db',
          'rate-e2e-999999999999999999999-db',
          'postgres',
        ].join('\n'),
        stderr: '',
      };
    }
    if (args[0] === 'network' && args[1] === 'ls') {
      return {
        status: 0,
        stdout: [
          'rate-e2e-111\r',
          'rate-e2e-111-extra',
          'rate-e2e-222',
          'rate-e2e-0-net',
          'bridge',
        ].join('\n'),
        stderr: '',
      };
    }
    return { status: 0, stdout: '', stderr: '' };
  };

  const removed = pruneStaleStacks({
    log: (msg) => logs.push(msg),
    runner,
    isAlive: alive([222]),
    selfPid: 999,
  });

  assert.deepEqual(removed, [111]);
  assert.deepEqual(logs, [
    'Removing E2E stack rate-e2e-111: the run that started it is gone',
  ]);
  assert.deepEqual(calls.slice(2), [
    ['docker', 'rm', '--force', 'rate-e2e-111-db', 'rate-e2e-111-rest'],
    ['docker', 'network', 'rm', 'rate-e2e-111'],
  ]);
});

test('pruneStaleStacks handles failing/throwing docker, throwing log, and malformed options safely', () => {
  // Failing docker ps/network ls
  assert.deepEqual(
    pruneStaleStacks({
      runner: () => ({ status: 1, stdout: 'rate-e2e-111-db\n', stderr: 'err' }),
      isAlive: alive([]),
      selfPid: 999,
    }),
    []
  );

  // Docker returning error object or null
  assert.deepEqual(
    pruneStaleStacks({
      runner: () => ({ status: 0, stdout: 'rate-e2e-111-db\n', error: new Error('ENOENT') }),
      isAlive: alive([]),
      selfPid: 999,
    }),
    []
  );
  assert.deepEqual(
    pruneStaleStacks({
      runner: () => null,
      isAlive: alive([]),
      selfPid: 999,
    }),
    []
  );

  // Throwing docker runner on list
  assert.deepEqual(
    pruneStaleStacks({
      runner: () => {
        throw new Error('docker exploded');
      },
      isAlive: alive([]),
      selfPid: 999,
    }),
    []
  );

  // Throwing docker rm and throwing log still complete for subsequent PIDs
  const rmCalls = [];
  const removed = pruneStaleStacks({
    log: () => {
      throw new Error('log failed');
    },
    runner: (_cmd, args) => {
      if (args[0] === 'ps') {
        return { status: 0, stdout: 'rate-e2e-111-db\nrate-e2e-333-db\n' };
      }
      if (args[0] === 'network' && args[1] === 'ls') {
        return { status: 0, stdout: 'rate-e2e-111\nrate-e2e-333\n' };
      }
      rmCalls.push(args);
      if (args.includes('rate-e2e-111-db')) {
        throw new Error('rm failed');
      }
      return { status: 0, stdout: '' };
    },
    isAlive: alive([]),
    selfPid: 999,
  });
  assert.deepEqual(removed, [111, 333]);
  assert.equal(rmCalls.length, 4);

  // Malformed selfPid or revoked Proxy options fail closed without invoking docker
  let invoked = false;
  assert.deepEqual(
    pruneStaleStacks({
      runner: () => {
        invoked = true;
        return { status: 0, stdout: '' };
      },
      selfPid: -0,
    }),
    []
  );
  assert.equal(invoked, false);

  const revokedOpts = Proxy.revocable({}, {});
  revokedOpts.revoke();
  assert.deepEqual(pruneStaleStacks(revokedOpts.proxy), []);
});
