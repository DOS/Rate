/**
 * DOS/Rate#5739 (Wave 176): hardening tests for `strip-locale-url-prefix.ts`.
 * Covers safe path validation, snapshot filename/directory containment and symlink rejection,
 * bounded `loadStripSnapshotFile`, adversarial `parseStripArgs`, hardened `parseStripSnapshot`
 * (prototype pollution, own unsafe keys, throwing getters, revoked proxies, sparse arrays),
 * `stripLocalePrefix` control-char/lone-surrogate guards, and programmatic entrypoint guards
 * (`planStrip`, `runStrip`, `planRevert`, `runRevert`, `buildStripSnapshot`).
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  MAX_SNAPSHOT_FILE_BYTES,
  buildStripSnapshot,
  createStripSnapshotWriter,
  loadStripSnapshotFile,
  parseStripArgs,
  parseStripSnapshot,
  planRevert,
  planStrip,
  runRevert,
  runStrip,
  stripLocalePrefix,
  validateSafePathArg,
  type StripArgs,
  type StripDeps,
  type StripSnapshot,
  type StripStore,
  type UrlRow,
  type UrlTarget,
} from '../jobs/strip-locale-url-prefix.js';

const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const own = (p: string) => `https://rate.vn${p}`;

function makeValidSnapshot(overrides: Partial<StripSnapshot> = {}): StripSnapshot {
  return {
    kind: 'strip-locale-url-prefix',
    createdAt: '2026-12-27T12:34:56.789Z',
    rows: [
      {
        table: 'item_relations',
        column: 'source_url',
        id: ID(1),
        old_url: own('/vi/chains/starbucks'),
        new_url: own('/chains/starbucks'),
      },
    ],
    ...overrides,
  };
}

function makeMemoryStore(rows: Partial<Record<UrlTarget['table'], UrlRow[]>> = {}): StripStore {
  const byTable = {
    expert_citations: rows.expert_citations ?? [],
    item_relations: rows.item_relations ?? [],
  };
  return {
    async listCandidateRows(target) {
      return byTable[target.table].map(r => ({ ...r }));
    },
    async findIdByUrl(target, url) {
      return byTable[target.table].find(r => r.url === url)?.id ?? null;
    },
    async readUrl(target, id) {
      return byTable[target.table].find(r => r.id === id)?.url ?? null;
    },
    async updateUrl(target, id, oldUrl, newUrl) {
      const found = byTable[target.table].find(r => r.id === id);
      if (!found || found.url !== oldUrl) return false;
      (found as { url: string }).url = newUrl;
      return true;
    },
  };
}

function revokedProxy(): unknown {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function throwingGetter<T extends object>(target: T, key: string, secret = 'SECRET_GETTER'): T {
  return Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error(`${secret}_${key}`);
    },
  });
}

function assertThrowsNoSecret(fn: () => unknown, pattern: RegExp, label: string): void {
  assert.throws(
    fn,
    err => {
      assert.ok(err instanceof Error, `${label}: expected Error`);
      assert.match(err.message, pattern, `${label}: unexpected message "${err.message}"`);
      assert.ok(!err.message.includes('SECRET_'), `${label}: leaked secret message`);
      return true;
    },
    label
  );
}

/* ------------------------------------------------------------------------------------------ */
/* validateSafePathArg & parseStripArgs                                                       */
/* ------------------------------------------------------------------------------------------ */

test('#5739 validateSafePathArg and parseStripArgs reject unsafe paths and adversarial argv', () => {
  const badPaths: unknown[] = [
    null,
    undefined,
    42,
    {},
    '',
    '   ',
    'a'.repeat(1025),
    '..',
    '../evil',
    '/tmp/../snap.json',
    'a/../b.json',
    'a/b/..',
    'a\\..\\b.json',
    'snap\x00.json',
    'snap\n.json',
    'snap\r.json',
    'snap\u0085.json',
    'snap\uD800.json',
    'snap\uDC00.json',
  ];

  for (const bad of badPaths) {
    assert.throws(
      () => validateSafePathArg(bad, '--snapshot-dir'),
      /--snapshot-dir/,
      `validateSafePathArg should reject ${String(bad).slice(0, 40)}`
    );
    if (typeof bad === 'string') {
      assert.throws(
        () => parseStripArgs(['--apply', '--expect', '1', '--snapshot-dir', bad]),
        /--snapshot-dir/,
        `--snapshot-dir should reject ${JSON.stringify(bad).slice(0, 40)}`
      );
      assert.throws(
        () => parseStripArgs(['--revert', bad]),
        /--revert/,
        `--revert should reject ${JSON.stringify(bad).slice(0, 40)}`
      );
    }
  }

  // Max boundary (1024 chars) and valid emoji surrogate pair accepted
  assert.equal(validateSafePathArg('a'.repeat(1024), '--revert').length, 1024);
  assert.equal(
    validateSafePathArg('backup/\uD83D\uDE00.json', '--revert'),
    'backup/\uD83D\uDE00.json'
  );

  // Lone surrogates rejected on all valued flags
  for (const flag of ['--expect', '--plan-hash', '--snapshot-dir', '--revert', '--only']) {
    assert.throws(
      () => parseStripArgs([flag, 'abc\uD800def']),
      new RegExp(flag),
      `${flag} must reject lone high surrogate`
    );
    assert.throws(
      () => parseStripArgs([flag, 'abc\uDC00def']),
      new RegExp(flag),
      `${flag} must reject lone low surrogate`
    );
  }

  // Surrounding whitespace on --expect rejected
  for (const badExpect of [' 1', '1 ', ' 1 ', '\t1']) {
    assert.throws(
      () => parseStripArgs(['--apply', '--expect', badExpect]),
      /--expect/,
      `--expect must reject ${JSON.stringify(badExpect)}`
    );
  }

  // Adversarial argv containers: non-array, sparse holes, non-string elements, throwing getters
  for (const [label, badArgv] of [
    ['null', null],
    ['undefined', undefined],
    ['string', '--apply'],
    ['number', 123],
    ['object', {}],
    ['revokedProxy', revokedProxy()],
  ] as const) {
    assert.throws(
      () => parseStripArgs(badArgv as unknown as readonly string[]),
      /argv/,
      `non-array argv ${label}`
    );
  }

  const sparseArgv = new Array<string>(2);
  sparseArgv[1] = '--apply';
  assert.throws(() => parseStripArgs(sparseArgv), /sparse/);

  assert.throws(() => parseStripArgs([123 as unknown as string]), /must be a string/);
  assert.throws(() => parseStripArgs([null as unknown as string]), /must be a string/);

  const throwingElementArgv = ['--apply'];
  throwingGetter(throwingElementArgv, '0');
  assertThrowsNoSecret(
    () => parseStripArgs(throwingElementArgv),
    /argv\[0\] could not be read/,
    'throwing argv[0]'
  );

  const throwingLengthArgv = new Proxy([] as string[], {
    get(_target, prop) {
      if (prop === 'length') throw new Error('SECRET_ARGV_LEN');
      return undefined;
    },
  });
  assertThrowsNoSecret(
    () => parseStripArgs(throwingLengthArgv),
    /argv length could not be read/,
    'throwing argv.length'
  );
});

/* ------------------------------------------------------------------------------------------ */
/* createStripSnapshotWriter                                                                  */
/* ------------------------------------------------------------------------------------------ */

test('#5739 createStripSnapshotWriter rejects unsafe dirs, crafted createdAt, and symlinks', async () => {
  for (const badDir of [
    '',
    '   ',
    '..',
    '../evil',
    '/tmp/../evil',
    'dir\x00x',
    'dir\uD800x',
    'd'.repeat(1025),
  ]) {
    assert.throws(
      () => createStripSnapshotWriter(badDir),
      /snapshotDir/,
      `writer constructor should reject ${JSON.stringify(badDir).slice(0, 40)}`
    );
  }

  assert.throws(
    () => createStripSnapshotWriter('purge-backup', null as unknown as Record<string, never>),
    /deps must be a plain object/
  );
  assert.throws(
    () =>
      createStripSnapshotWriter('purge-backup', {
        lstatFn: 'nope' as unknown as typeof import('node:fs/promises').lstat,
      }),
    /deps\.lstatFn must be a function/
  );

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5739-writer-'));
  try {
    const nestedDir = path.join(tmpRoot, 'uncreated-subdir');
    const writer = createStripSnapshotWriter(nestedDir);

    // Non-plain snapshot objects
    for (const badSnap of [
      null,
      undefined,
      [],
      Object.create(makeValidSnapshot()),
      JSON.parse('{"__proto__":{"polluted":true},"createdAt":"2026-12-27T12:00:00.000Z"}'),
      revokedProxy(),
    ]) {
      await assert.rejects(
        () => writer(badSnap as StripSnapshot),
        /snapshot must be a plain object/
      );
    }

    // Throwing createdAt getter
    const throwingSnap = throwingGetter(
      { kind: 'strip-locale-url-prefix', rows: [] } as Record<string, unknown>,
      'createdAt'
    );
    await assert.rejects(
      () => writer(throwingSnap as unknown as StripSnapshot),
      err =>
        err instanceof Error &&
        /createdAt getter threw/.test(err.message) &&
        !err.message.includes('SECRET_')
    );

    // Crafted createdAt values must fail before mkdir/writeFile
    const badCreatedAtValues = [
      '',
      '   ',
      '../escape',
      '2026-12-27/evil',
      '2026-12-27\\evil',
      '2026..27',
      '2026-12-27T12:00:00.000Z\x00',
      '2026-12-27T12:00:00.000Z\n',
      '2026-12-27T12:00:00.000Z\uD800',
      'yesterday',
      '2026-12-27 12:00:00',
      '2026-99-99T00:00:00.000Z',
      `2026-12-27T12:00:00.${'0'.repeat(120)}Z`,
    ];
    for (const badCreatedAt of badCreatedAtValues) {
      await assert.rejects(
        () => writer(makeValidSnapshot({ createdAt: badCreatedAt })),
        /createdAt/,
        `writer should reject createdAt=${JSON.stringify(badCreatedAt).slice(0, 40)}`
      );
    }
    assert.equal(existsSync(nestedDir), false, 'rejected writes must not create directory');

    // Symlinked snapshot directory is rejected before writing
    const realTargetDir = path.join(tmpRoot, 'real-target');
    const symlinkDir = path.join(tmpRoot, 'symlink-dir');
    await mkdir(realTargetDir);
    await symlink(realTargetDir, symlinkDir);
    const symlinkWriter = createStripSnapshotWriter(symlinkDir);
    await assert.rejects(() => symlinkWriter(makeValidSnapshot()), /symbolic link/);

    // Symlink on readback is rejected (deterministic via lstatFn)
    const readbackDir = path.join(tmpRoot, 'readback-dir');
    const fakeSymlinkReadbackWriter = createStripSnapshotWriter(readbackDir, {
      lstatFn: (async targetPath => {
        if (String(targetPath).endsWith('.json')) {
          return {
            isSymbolicLink: () => true,
            isFile: () => false,
            isDirectory: () => false,
          } as Awaited<ReturnType<typeof import('node:fs/promises').lstat>>;
        }
        return (await import('node:fs/promises')).lstat(targetPath);
      }) as typeof import('node:fs/promises').lstat,
    });
    await assert.rejects(
      () => fakeSymlinkReadbackWriter(makeValidSnapshot()),
      /must not be a symbolic link/
    );

    // Oversized serialized snapshot (> MAX_SNAPSHOT_FILE_BYTES) is rejected before mkdir/writeFile
    const oversizedDir = path.join(tmpRoot, 'oversized-subdir');
    const oversizedWriter = createStripSnapshotWriter(oversizedDir);
    const longPath = `/p/${'a'.repeat(2000)}`;
    const oversizedRows = Array.from({ length: 4200 }, (_, i) => ({
      table: 'item_relations' as const,
      column: 'source_url',
      id: ID(i + 1),
      old_url: own(`/vi${longPath}`),
      new_url: own(longPath),
    }));
    await assert.rejects(
      () => oversizedWriter(makeValidSnapshot({ rows: oversizedRows })),
      /exceeds maximum allowed size/
    );
    assert.equal(existsSync(oversizedDir), false, 'oversized snapshot must not create directory');

    // Valid snapshot writes strictly inside resolvedDir and loads cleanly
    const validSnap = makeValidSnapshot({ createdAt: '2026-12-27T12:34:56.789Z' });
    const writtenPath = await writer(validSnap);
    assert.equal(path.dirname(writtenPath), path.resolve(nestedDir));
    const loaded = await loadStripSnapshotFile(writtenPath);
    assert.deepEqual(loaded, validSnap);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------------------------------ */
/* loadStripSnapshotFile                                                                      */
/* ------------------------------------------------------------------------------------------ */

test('#5739 loadStripSnapshotFile rejects unsafe paths, symlinks, non-regular files, oversized files, and bad JSON', async () => {
  // Unsafe paths rejected before filesystem access
  for (const bad of [
    '',
    '   ',
    '../snap.json',
    'snap\x00.json',
    'snap\uD800.json',
    'a'.repeat(1025),
  ]) {
    await assert.rejects(() => loadStripSnapshotFile(bad), /--revert/);
  }
  await assert.rejects(() => loadStripSnapshotFile(null as unknown as string), /--revert/);

  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'rate-5739-loader-'));
  try {
    const validSnap = makeValidSnapshot();
    const validFile = path.join(tmpRoot, 'valid.json');
    await writeFile(validFile, `${JSON.stringify(validSnap, null, 2)}\n`, 'utf8');

    // Valid snapshot loads cleanly
    assert.deepEqual(await loadStripSnapshotFile(validFile), validSnap);

    // Symlink to valid snapshot is rejected
    const fileLink = path.join(tmpRoot, 'link-to-valid.json');
    await symlink(validFile, fileLink);
    await assert.rejects(() => loadStripSnapshotFile(fileLink), /symbolic link/);

    // Dangling symlink is rejected
    const danglingLink = path.join(tmpRoot, 'dangling.json');
    await symlink(path.join(tmpRoot, 'does-not-exist.json'), danglingLink);
    await assert.rejects(() => loadStripSnapshotFile(danglingLink), /symbolic link/);

    // File inside symlinked parent directory is rejected
    const realSub = path.join(tmpRoot, 'real-sub');
    await mkdir(realSub);
    await writeFile(path.join(realSub, 'snap.json'), JSON.stringify(validSnap), 'utf8');
    const dirLink = path.join(tmpRoot, 'dir-link');
    await symlink(realSub, dirLink);
    await assert.rejects(
      () => loadStripSnapshotFile(path.join(dirLink, 'snap.json')),
      /symbolic link/
    );

    // Directory (non-regular file) is rejected
    await assert.rejects(() => loadStripSnapshotFile(realSub), /not a regular file/);

    // Oversized file (> MAX_SNAPSHOT_FILE_BYTES) is rejected before parsing
    const hugeFile = path.join(tmpRoot, 'huge.json');
    await writeFile(hugeFile, '{}', 'utf8');
    await truncate(hugeFile, MAX_SNAPSHOT_FILE_BYTES + 1);
    await assert.rejects(() => loadStripSnapshotFile(hugeFile), /exceeds maximum allowed size/);

    // Invalid JSON is rejected
    const badJsonFile = path.join(tmpRoot, 'broken.json');
    await writeFile(badJsonFile, '{not-json', 'utf8');
    await assert.rejects(() => loadStripSnapshotFile(badJsonFile), /not valid JSON/);

    // Valid JSON with prototype-polluting payload fails parseStripSnapshot
    const protoFile = path.join(tmpRoot, 'proto.json');
    await writeFile(
      protoFile,
      '{"__proto__":{"polluted":true},"kind":"strip-locale-url-prefix","createdAt":"2026-12-27T12:00:00.000Z","rows":[]}',
      'utf8'
    );
    await assert.rejects(
      () => loadStripSnapshotFile(protoFile),
      /^Error: not a strip-locale-url-prefix snapshot:/
    );
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------------------------------ */
/* parseStripSnapshot                                                                         */
/* ------------------------------------------------------------------------------------------ */

test('#5739 parseStripSnapshot fails closed on prototype pollution, unsafe own keys, throwing getters, revoked proxies, sparse rows, and bad URLs', () => {
  const valid = makeValidSnapshot();
  const validRow = valid.rows[0]!;

  // Null-prototype snapshot and rows are accepted
  const nullProtoRow = Object.assign(Object.create(null) as Record<string, unknown>, validRow);
  const nullProtoSnap = Object.assign(Object.create(null) as Record<string, unknown>, {
    kind: valid.kind,
    createdAt: valid.createdAt,
    rows: [nullProtoRow],
  });
  assert.deepEqual(parseStripSnapshot(nullProtoSnap), valid);

  // Non-plain objects and revoked proxies
  class CustomSnapshot {
    kind = valid.kind;
    createdAt = valid.createdAt;
    rows = valid.rows;
  }
  for (const [label, bad] of [
    ['null', null],
    ['undefined', undefined],
    ['string', 'snap'],
    ['number', 42],
    ['array', []],
    ['Date', new Date()],
    ['Map', new Map()],
    ['CustomSnapshot', new CustomSnapshot()],
    ['Object.create(valid)', Object.create(valid)],
    ['revokedProxy', revokedProxy()],
  ] as const) {
    assertThrowsNoSecret(
      () => parseStripSnapshot(bad),
      /^not a strip-locale-url-prefix snapshot:/,
      `non-plain root ${label}`
    );
  }

  // Own __proto__, constructor, prototype at root and on row
  const unsafeJsonPayloads = [
    '{"__proto__":{"polluted":true},"kind":"strip-locale-url-prefix","createdAt":"2026-12-27T12:00:00.000Z","rows":[]}',
    '{"constructor":{"bad":1},"kind":"strip-locale-url-prefix","createdAt":"2026-12-27T12:00:00.000Z","rows":[]}',
    '{"prototype":{"bad":1},"kind":"strip-locale-url-prefix","createdAt":"2026-12-27T12:00:00.000Z","rows":[]}',
    `{"kind":"strip-locale-url-prefix","createdAt":"2026-12-27T12:00:00.000Z","rows":[{"__proto__":{"polluted":true},"table":"item_relations","column":"source_url","id":"${ID(1)}","old_url":"https://rate.vn/vi/x","new_url":"https://rate.vn/x"}]}`,
    `{"kind":"strip-locale-url-prefix","createdAt":"2026-12-27T12:00:00.000Z","rows":[{"constructor":{"bad":1},"table":"item_relations","column":"source_url","id":"${ID(1)}","old_url":"https://rate.vn/vi/x","new_url":"https://rate.vn/x"}]}`,
    `{"kind":"strip-locale-url-prefix","createdAt":"2026-12-27T12:00:00.000Z","rows":[{"prototype":{"bad":1},"table":"item_relations","column":"source_url","id":"${ID(1)}","old_url":"https://rate.vn/vi/x","new_url":"https://rate.vn/x"}]}`,
  ];
  for (const payload of unsafeJsonPayloads) {
    assertThrowsNoSecret(
      () => parseStripSnapshot(JSON.parse(payload)),
      /^not a strip-locale-url-prefix snapshot:/,
      payload.slice(0, 60)
    );
  }

  // Sparse rows array
  const sparseRows = new Array<unknown>(2);
  sparseRows[1] = validRow;
  assertThrowsNoSecret(
    () => parseStripSnapshot({ ...valid, rows: sparseRows }),
    /^not a strip-locale-url-prefix snapshot: row 0 is missing/,
    'sparse rows'
  );

  // Throwing getters on root, rows array, and row fields must never leak secrets
  for (const key of ['kind', 'createdAt', 'rows'] as const) {
    const obj = throwingGetter({ ...valid } as Record<string, unknown>, key);
    assertThrowsNoSecret(
      () => parseStripSnapshot(obj),
      /^not a strip-locale-url-prefix snapshot:/,
      `throwing root.${key}`
    );
  }

  const throwingLenRows = new Proxy([] as unknown[], {
    get(_target, prop) {
      if (prop === 'length') throw new Error('SECRET_ROWS_LEN');
      return undefined;
    },
  });
  assertThrowsNoSecret(
    () => parseStripSnapshot({ ...valid, rows: throwingLenRows }),
    /^not a strip-locale-url-prefix snapshot: rows length is unreadable/,
    'throwing rows.length'
  );

  const throwingIndexRows = [validRow];
  throwingGetter(throwingIndexRows, '0');
  assertThrowsNoSecret(
    () => parseStripSnapshot({ ...valid, rows: throwingIndexRows }),
    /^not a strip-locale-url-prefix snapshot: row 0 is unreadable/,
    'throwing rows[0]'
  );

  for (const field of ['table', 'column', 'id', 'old_url', 'new_url'] as const) {
    const badRow = throwingGetter({ ...validRow } as Record<string, unknown>, field);
    assertThrowsNoSecret(
      () => parseStripSnapshot({ ...valid, rows: [badRow] }),
      /^not a strip-locale-url-prefix snapshot: row 0/,
      `throwing row.${field}`
    );
  }

  // Bad createdAt formats
  for (const badCreatedAt of [
    '../evil',
    '2026-12-27/evil',
    '2026-12-27T12:00:00.000Z\n',
    '2026-12-27T12:00:00.000Z\uD800',
    `2026-12-27T12:00:00.${'0'.repeat(120)}Z`,
    '2026-12-27',
  ]) {
    assertThrowsNoSecret(
      () => parseStripSnapshot({ ...valid, createdAt: badCreatedAt }),
      /^not a strip-locale-url-prefix snapshot: bad createdAt/,
      `bad createdAt ${JSON.stringify(badCreatedAt).slice(0, 40)}`
    );
  }

  // Control characters and lone surrogates in URLs
  for (const badSuffix of ['\x00', '\n', '\u0085', '\uD800', '\uDC00']) {
    assertThrowsNoSecret(
      () =>
        parseStripSnapshot({
          ...valid,
          rows: [
            {
              ...validRow,
              old_url: own(`/vi/x${badSuffix}`),
              new_url: own(`/x${badSuffix}`),
            },
          ],
        }),
      /^not a strip-locale-url-prefix snapshot: row 0 has an invalid URL/,
      `bad URL suffix ${JSON.stringify(badSuffix)}`
    );
  }

  // Immunity to Object.prototype pollution
  const proto = Object.prototype as Record<string, unknown>;
  const pollutedKeys = [
    'kind',
    'createdAt',
    'rows',
    'table',
    'column',
    'id',
    'old_url',
    'new_url',
    '0',
  ];
  try {
    proto.kind = 'strip-locale-url-prefix';
    proto.createdAt = '2026-12-27T12:00:00.000Z';
    proto.rows = [];
    proto.table = 'item_relations';
    proto.column = 'source_url';
    proto.id = ID(1);
    proto.old_url = own('/vi/x');
    proto.new_url = own('/x');
    proto['0'] = validRow;

    // Empty root object must not inherit kind/createdAt/rows
    assertThrowsNoSecret(
      () => parseStripSnapshot({}),
      /^not a strip-locale-url-prefix snapshot: wrong kind/,
      'polluted root'
    );
    // Empty row object must not inherit table/column/id/old_url/new_url
    assertThrowsNoSecret(
      () => parseStripSnapshot({ ...valid, rows: [{}] }),
      /^not a strip-locale-url-prefix snapshot: row 0 names a table/,
      'polluted row'
    );
    // Sparse array must not inherit element 0 from Object.prototype
    const sparse = new Array<unknown>(1);
    assertThrowsNoSecret(
      () => parseStripSnapshot({ ...valid, rows: sparse }),
      /^not a strip-locale-url-prefix snapshot: row 0 is missing/,
      'polluted sparse array'
    );
  } finally {
    for (const k of pollutedKeys) {
      delete proto[k];
    }
  }
});

/* ------------------------------------------------------------------------------------------ */
/* stripLocalePrefix                                                                          */
/* ------------------------------------------------------------------------------------------ */

test('#5739 stripLocalePrefix returns null on non-strings, control chars, and lone surrogates', () => {
  for (const nonString of [null, undefined, 123, true, {}, [], Symbol('url')]) {
    assert.equal(stripLocalePrefix(nonString as unknown as string), null);
  }
  for (const bad of [
    'https://rate.vn/vi/x\x00',
    'https://rate.vn/vi/x\n',
    'https://rate.vn/vi/x\r',
    'https://rate.vn/vi/x\t',
    'https://rate.vn/vi/x\u0085',
    'https://rate.vn/vi/x\uD800',
    'https://rate.vn/vi/x\uDC00',
  ]) {
    assert.equal(stripLocalePrefix(bad), null, JSON.stringify(bad));
  }
  // Valid surrogate pair (emoji) still strips cleanly
  assert.equal(
    stripLocalePrefix('https://rate.vn/vi/cafe-\uD83D\uDE00'),
    'https://rate.vn/cafe-\uD83D\uDE00'
  );
});

/* ------------------------------------------------------------------------------------------ */
/* Programmatic entrypoints: planStrip, runStrip, planRevert, runRevert, buildStripSnapshot   */
/* ------------------------------------------------------------------------------------------ */

test('#5739 runStrip, runRevert, and planStrip reject non-plain args/deps, invalid expect, and malformed custom store rows', async () => {
  const store = makeMemoryStore({
    item_relations: [{ table: 'item_relations', id: ID(1), url: own('/vi/a') }],
  });
  const snap = makeValidSnapshot();

  // Non-plain args
  for (const badArgs of [
    null,
    undefined,
    [],
    Object.create({ apply: false }),
    JSON.parse('{"__proto__":{"p":1},"apply":false}'),
    revokedProxy(),
    { apply: 'yes' },
  ]) {
    await assert.rejects(() => runStrip(store, badArgs as unknown as StripArgs), /runStrip: args/);
    await assert.rejects(
      () => runRevert(store, snap, badArgs as unknown as StripArgs),
      /runRevert: args/
    );
  }

  // Invalid expect (negative, float, NaN, Infinity, -0, string) even when apply is false
  for (const badExpect of [
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -0,
    '1',
    null,
  ]) {
    await assert.rejects(
      () => runStrip(store, { apply: false, expect: badExpect as unknown as number }),
      /args\.expect must be a non-negative safe integer/
    );
    await assert.rejects(
      () => runRevert(store, snap, { apply: true, expect: badExpect as unknown as number }),
      /args\.expect must be a non-negative safe integer/
    );
  }

  // Non-plain deps and non-function dep handlers
  for (const badDeps of [
    null,
    [],
    Object.create({}),
    JSON.parse('{"__proto__":{"p":1}}'),
    revokedProxy(),
    { writeSnapshot: 'not-a-fn' },
    { announce: 123 },
  ]) {
    await assert.rejects(
      () => runStrip(store, { apply: false }, badDeps as unknown as StripDeps),
      /runStrip: deps/
    );
  }
  await assert.rejects(
    () => runRevert(store, snap, { apply: false }, { announce: 'bad' as unknown as () => void }),
    /runRevert: deps\.announce must be a function/
  );

  // Malformed rows from custom StripStore.listCandidateRows
  const badCandidatePayloads: ReadonlyArray<{ label: string; value: unknown }> = [
    { label: 'non-array', value: { rows: [] } },
    {
      label: 'sparse array',
      value: (() => {
        const arr = new Array<UrlRow>(1);
        return arr;
      })(),
    },
    { label: 'null row', value: [null] },
    {
      label: 'own __proto__ row',
      value: [
        JSON.parse(
          `{"__proto__":{"p":1},"table":"expert_citations","id":"${ID(1)}","url":"https://rate.vn/vi/a"}`
        ),
      ],
    },
    { label: 'blank id', value: [{ table: 'expert_citations', id: '   ', url: own('/vi/a') }] },
    {
      label: 'control char id',
      value: [{ table: 'expert_citations', id: 'id\n1', url: own('/vi/a') }],
    },
    {
      label: 'lone surrogate id',
      value: [{ table: 'expert_citations', id: 'id\uD800', url: own('/vi/a') }],
    },
    { label: 'non-string url', value: [{ table: 'expert_citations', id: ID(1), url: null }] },
    {
      label: 'mismatched table',
      value: [{ table: 'item_relations', id: ID(1), url: own('/vi/a') }],
    },
    {
      label: 'duplicate id',
      value: [
        { table: 'expert_citations', id: ID(1), url: own('/vi/a') },
        { table: 'expert_citations', id: ID(1), url: own('/vi/b') },
      ],
    },
    {
      label: 'throwing url getter',
      value: [
        throwingGetter({ table: 'expert_citations', id: ID(1) } as Record<string, unknown>, 'url'),
      ],
    },
  ];
  for (const tc of badCandidatePayloads) {
    const badStore: StripStore = {
      ...store,
      async listCandidateRows(target) {
        if (target.table === 'expert_citations') {
          return tc.value as UrlRow[];
        }
        return [];
      },
    };
    await assert.rejects(
      () => planStrip(badStore),
      /planStrip: store\.listCandidateRows\(expert_citations\)/,
      `custom store malformed rows: ${tc.label}`
    );
  }

  // Class-instance custom StripStore still works cleanly
  class CustomClassStore implements StripStore {
    async listCandidateRows(target: UrlTarget): Promise<UrlRow[]> {
      return target.table === 'item_relations'
        ? [{ table: 'item_relations', id: ID(5), url: own('/vi/class-ok') }]
        : [];
    }
    async findIdByUrl(): Promise<string | null> {
      return null;
    }
    async readUrl(): Promise<string | null> {
      return null;
    }
    async updateUrl(): Promise<boolean> {
      return true;
    }
  }
  const classPlan = await planStrip(new CustomClassStore());
  assert.equal(classPlan.changes.length, 1);
  assert.equal(classPlan.changes[0]!.newUrl, own('/class-ok'));

  // Malformed findIdByUrl / readUrl / updateUrl return values fail closed
  await assert.rejects(
    () =>
      planStrip({
        ...store,
        async listCandidateRows(target) {
          return target.table === 'expert_citations'
            ? [{ table: 'expert_citations', id: ID(1), url: own('/vi/a') }]
            : [];
        },
        async findIdByUrl() {
          return 123 as unknown as string;
        },
      }),
    /store\.findIdByUrl\(expert_citations\) returned an invalid row id/
  );

  await assert.rejects(
    () =>
      planRevert(
        {
          ...store,
          async readUrl() {
            return 42 as unknown as string;
          },
        },
        snap
      ),
    /store\.readUrl\(item_relations\) returned a non-string url/
  );

  await assert.rejects(
    () =>
      runStrip(
        {
          ...store,
          async updateUrl() {
            return 'yes' as unknown as boolean;
          },
        },
        { apply: true, expect: 1 },
        { writeSnapshot: async () => 'snap.json' }
      ),
    /non-boolean result.*changed so far: 0/
  );

  // Invalid snapshot passed directly to planRevert and invalid Date passed to buildStripSnapshot
  await assert.rejects(
    () => planRevert(store, { kind: 'wrong' } as unknown as StripSnapshot),
    /^Error: not a strip-locale-url-prefix snapshot:/
  );
  assert.throws(
    () => buildStripSnapshot({ rows: [], changes: [], blocked: [] }, new Date('invalid')),
    /valid Date/
  );
});
