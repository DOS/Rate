/**
 * DOS/Rate#5904 (Wave 188): linear-time URL-userinfo redaction, overlapping secret span union,
 * escaped-quote redaction, and pre-truncation redaction of recovery snapshot/place labels in
 * `set-free-place-photos.ts`.
 */
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import {
  formatErrorMessage,
  redactSecrets,
  runPlacePhotoRevert,
  runPlacePhotos,
  type PlacePhotoSnapshot,
  type PlacePhotoStore,
  type PlacePhotoWrite,
} from '../jobs/set-free-place-photos.js';

function makeWrite(overrides: Partial<PlacePhotoWrite> = {}): PlacePhotoWrite {
  const photoUrl = overrides.photoUrl ?? 'https://rexhotelsaigon.com/media/facade.jpg';
  return {
    masterId: 'm1',
    itemId: 'item-m1',
    slug: 'rex-hotel',
    modelKey: 'place:rex-hotel:standard',
    name: 'Rex Hotel Saigon',
    categorySlug: 'hotels',
    photoUrl,
    source: 'official_og_image',
    imageSource: {
      kind: 'free_place_photo',
      url: photoUrl,
      via: 'official_og_image',
      picked_at: '2026-12-27T00:00:00.000Z',
    },
    previous: {
      master: {
        images: [],
        thumbnail: null,
        metadata: { existing: true },
        updated_at: '2026-12-26T00:00:00.000Z',
      },
      item: { images: [], thumbnail: null },
    },
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<PlacePhotoSnapshot> = {}): PlacePhotoSnapshot {
  return {
    version: 1,
    createdAt: '2026-12-27T12:00:00.000Z',
    writes: [makeWrite()],
    ...overrides,
  };
}

function makeNoopStore(): PlacePhotoStore {
  return {
    async listPlaces() {
      return [];
    },
    async listItems() {
      return new Map();
    },
    async writePhoto() {
      return { master: 0, item: 0 };
    },
    async restorePhoto() {
      return { master: 0, item: 0 };
    },
  };
}

// CI-safe upper bound on synthetic 150k-char / 256 KiB ReDoS inputs: still orders of
// magnitude tighter than quadratic/exponential backtracking while avoiding flaky failures
// under shared runner contention (DOS/Rate#7129).
const LINEAR_TIME_CI_MAX_MS = 1500;

test(`#5904 URL-userinfo redaction runs in strictly linear time (< ${LINEAR_TIME_CI_MAX_MS} ms) on 150k-char inputs and preserves RFC 3986 semantics`, () => {
  // 1. Primary ReDoS regression: 150,000 'a' chars with no '://'
  const t0 = performance.now();
  const outLong = formatErrorMessage(new Error('a'.repeat(150_000)), {});
  const elapsedMs = performance.now() - t0;
  assert.ok(
    elapsedMs < LINEAR_TIME_CI_MAX_MS,
    `formatErrorMessage(150k 'a') took ${elapsedMs.toFixed(1)} ms (expected < ${LINEAR_TIME_CI_MAX_MS} ms)`
  );
  assert.equal(outLong.length, 500);
  assert.equal(outLong, 'a'.repeat(500));

  // 2. Adversarial inputs with many '://' separators and long scheme-like runs
  const adversarialInputs = [
    'a://'.repeat(35_000),
    `a${'1'.repeat(150_000)}://user:pass@host/path`,
    `${'1'.repeat(150_000)}://user:pass@host/path`,
    `${'1'.repeat(100)}://`.repeat(1500),
  ];
  for (const payload of adversarialInputs) {
    const start = performance.now();
    formatErrorMessage(new Error(payload), {});
    const dt = performance.now() - start;
    assert.ok(
      dt < LINEAR_TIME_CI_MAX_MS,
      `adversarial URL payload took ${dt.toFixed(1)} ms (expected < ${LINEAR_TIME_CI_MAX_MS} ms)`
    );
  }

  // 3. Output parity across RFC 3986 schemes and userinfo shapes
  assert.equal(
    redactSecrets('https://admin:topSecret@db.example.com:5432/app'),
    'https://[REDACTED]:[REDACTED]@db.example.com:5432/app'
  );
  assert.equal(
    redactSecrets('https://user:p:a:s@host/path'),
    'https://[REDACTED]:[REDACTED]@host/path'
  );
  assert.equal(
    redactSecrets('postgres+async-1.0://tokenOnly@db.example.com/app'),
    'postgres+async-1.0://[REDACTED]@db.example.com/app'
  );
  assert.equal(
    redactSecrets('HTTPS://:passOnly@db.example.com/app'),
    'HTTPS://[REDACTED]@db.example.com/app'
  );
  assert.equal(
    redactSecrets('https://userOnly:@db.example.com/app'),
    'https://[REDACTED]@db.example.com/app'
  );
  assert.equal(redactSecrets('https://@db.example.com/app'), 'https://@db.example.com/app');
  assert.equal(
    redactSecrets('123://user:pass@db.example.com/app'),
    '123://user:pass@db.example.com/app'
  );
  assert.equal(redactSecrets('://user:pass@db.example.com/app'), '://user:pass@db.example.com/app');
  assert.equal(
    redactSecrets('https://db.example.com/users/alice@example.com'),
    'https://db.example.com/users/alice@example.com'
  );
  assert.equal(
    redactSecrets('https://db.example.com mail alice@example.com'),
    'https://db.example.com mail alice@example.com'
  );
  assert.equal(
    redactSecrets('foo://a.b.c://u:p@host/p'),
    'foo://a.b.c://[REDACTED]:[REDACTED]@host/p'
  );
  assert.equal(
    redactSecrets('https://u1:p1@h1 and postgres://tok@h2/db'),
    'https://[REDACTED]:[REDACTED]@h1 and postgres://[REDACTED]@h2/db'
  );
  assert.equal(
    redactSecrets('https://[REDACTED]:[REDACTED]@host/p'),
    'https://[REDACTED]:[REDACTED]@host/p'
  );
  assert.equal(redactSecrets('https://u:p@extra@host/p'), 'https://[REDACTED]:[REDACTED]@host/p');
  // #5926: '@' inside URL password tracks the last '@' before the authority terminator
  assert.equal(
    redactSecrets('postgres://admin:p@ssword123@db.internal:5432/app'),
    'postgres://[REDACTED]:[REDACTED]@db.internal:5432/app'
  );
  // #5926: RFC 3986 authority terminators prevent over-redaction of query/fragment/delimited emails
  assert.equal(
    redactSecrets('https://rate.vn?contact=alice@example.com'),
    'https://rate.vn?contact=alice@example.com'
  );
  assert.equal(
    redactSecrets('https://rate.vn#mailto:alice@example.com'),
    'https://rate.vn#mailto:alice@example.com'
  );
  assert.equal(
    redactSecrets('{"url":"https://rate.vn","email":"alice@example.com"}'),
    '{"url":"https://rate.vn","email":"alice@example.com"}'
  );
  assert.equal(
    redactSecrets('{\\"url\\":\\"https://rate.vn\\",\\"email\\":\\"alice@example.com\\"}'),
    '{\\"url\\":\\"https://rate.vn\\",\\"email\\":\\"alice@example.com\\"}'
  );
  assert.equal(
    redactSecrets('<https://rate.vn> alice@example.com `https://rate.vn`alice@example.com'),
    '<https://rate.vn> alice@example.com `https://rate.vn`alice@example.com'
  );
  // #5926: RFC 3986 sub-delims and [REDACTED] markers remain valid inside userinfo
  assert.equal(
    redactSecrets("postgres://admin:p,a;s(s)'w@rd@db.internal:5432/app"),
    'postgres://[REDACTED]:[REDACTED]@db.internal:5432/app'
  );
  assert.equal(
    redactSecrets('https://[REDACTED]:p@ssword@db.internal/app'),
    'https://[REDACTED]:[REDACTED]@db.internal/app'
  );
  assert.equal(
    redactSecrets('https://tokenOnly@db.internal:5432/app'),
    'https://[REDACTED]@db.internal:5432/app'
  );
});

test('#5904 overlapping secrets union cleanly in one pass without leaking tail fragments or drifting safeLimit', () => {
  // 1. Direct overlapping pair in both orders
  assert.equal(redactSecrets('abcdefghIJ', ['abcdefgh', 'cdefghIJ']), '[REDACTED]');
  assert.equal(redactSecrets('abcdefghIJ', ['cdefghIJ', 'abcdefgh']), '[REDACTED]');

  // 2. Three-way chained overlap and nested secret
  assert.equal(
    redactSecrets('prefix aaaaaa11bbbb2222 suffix', ['aaaaaa11', 'aa11bbbb', 'bbbb2222', '11bbbb']),
    'prefix [REDACTED] suffix'
  );

  // 3. Self-overlapping single secret leaves zero unredacted tail
  assert.equal(redactSecrets('xxababababxx', ['ababab']), 'xx[REDACTED]xx');

  // 4. Non-overlapping adjacent secrets stay redacted without leaking
  assert.equal(redactSecrets('secretAAsecretBB', ['secretAA', 'secretBB']), '[REDACTED][REDACTED]');

  // 5. 16 periodic 4 KiB candidate secrets against 256 KiB input stay strictly linear (#5927)
  const haystack = 'a'.repeat(256 * 1024);
  const periodicCandidates = Array.from({ length: 16 }, (_, idx) => 'a'.repeat(4096 - idx));
  const start = performance.now();
  const repeatOut = redactSecrets(haystack, periodicCandidates);
  const elapsed = performance.now() - start;
  assert.ok(
    elapsed < LINEAR_TIME_CI_MAX_MS,
    `expected KMP candidate scan < ${LINEAR_TIME_CI_MAX_MS} ms on 16x4KiB periodic candidates over 256 KiB, took ${elapsed.toFixed(2)} ms`
  );
  assert.equal(repeatOut, '[REDACTED]');

  // 6. Overlapping secrets straddling the 256 KiB safeLimit cut boundary leak zero fragments
  const overlapA = 'OVERLAP_SEC_AAA111';
  const overlapB = 'SEC_AAA111_BBB222';
  const mergedText = 'OVERLAP_SEC_AAA111_BBB222';
  const env = {
    SUPABASE_SECRET_KEY: overlapA,
    SUPABASE_SERVICE_ROLE_KEY: overlapB,
  };
  const straddlingPayload = `msg ${'x'.repeat(262_136)}${mergedText}${'y'.repeat(10_000)}`;
  const straddlingOut = formatErrorMessage(new Error(straddlingPayload), env);
  assert.equal(straddlingOut.includes('OVERLAP'), false, 'leading fragment leaked');
  assert.equal(straddlingOut.includes('BBB222'), false, 'trailing fragment leaked');
  assert.match(straddlingOut, /\[truncated\]/);

  // 7. Overlapping secrets before safeLimit in a >256 KiB payload preserve safe prefix accurately
  const beforeCutPayload = `ok ${mergedText} zzz ${'z'.repeat(270_000)}`;
  const beforeCutOut = formatErrorMessage(new Error(beforeCutPayload), env);
  assert.equal(beforeCutOut.startsWith('ok [REDACTED] zzz'), true, `got: ${beforeCutOut}`);
  assert.equal(beforeCutOut.includes('OVERLAP'), false);
  assert.equal(beforeCutOut.includes('BBB222'), false);
  assert.match(beforeCutOut, /\[truncated\]/);
});

test('#5904 quoted-secret redaction consumes escaped quotes in linear time and handles unclosed/trailing backslashes', () => {
  // 1. Escaped double and single quotes inside password, api_key, and authorization
  assert.equal(redactSecrets('err password="foo\\"bar" ok'), 'err password=[REDACTED] ok');
  assert.equal(redactSecrets("err password='foo\\'bar' ok"), 'err password=[REDACTED] ok');
  assert.equal(redactSecrets('err api_key="part1\\"part2" ok'), 'err api_key=[REDACTED] ok');
  assert.equal(
    redactSecrets('err authorization="Bearer tok\\"tail" ok'),
    'err authorization=[REDACTED] ok'
  );
  assert.equal(
    redactSecrets("err authorization='Basic tok\\'tail' ok"),
    'err authorization=[REDACTED] ok'
  );
  assert.equal(
    redactSecrets('err authorization: Bearer "tok\\"tail" ok'),
    'err authorization: [REDACTED] ok'
  );
  // Cross-embedded key-value pairs with escaped quotes must not corrupt enclosing quotes
  assert.equal(
    redactSecrets('authorization="Bearer foo password=\\"secret_tail\\" end" ok'),
    'authorization=[REDACTED] ok'
  );
  assert.equal(
    redactSecrets("authorization='Basic user:password=\\'secret_tail\\'' ok"),
    'authorization=[REDACTED] ok'
  );
  assert.equal(
    redactSecrets('password="foo authorization=\\"secret_tail\\" end" ok'),
    'password=[REDACTED] ok'
  );

  // 2. Escaped backslash immediately before closing quote does not swallow subsequent text
  assert.equal(redactSecrets('password="foo\\\\" visible=ok'), 'password=[REDACTED] visible=ok');
  assert.equal(redactSecrets("api_key='foo\\\\' visible=ok"), 'api_key=[REDACTED] visible=ok');

  // 3. Unclosed quoted values and trailing lone/double backslashes at EOF
  assert.equal(redactSecrets('db password="unclosed secret'), 'db password=[REDACTED]');
  assert.equal(redactSecrets('db password="unclosed secret\\'), 'db password=[REDACTED]');
  assert.equal(redactSecrets('db password="top_secret_123\\\\'), 'db password=[REDACTED]');
  assert.equal(redactSecrets("db authorization='unclosed secret\\"), 'db authorization=[REDACTED]');

  // #5926: Auth-scheme values on api_key/apikey/password/authorization redact both scheme and token
  assert.equal(redactSecrets('api_key=Basic fakeToken123'), 'api_key=[REDACTED]');
  assert.equal(redactSecrets('apikey=Bearer fakeToken123'), 'apikey=[REDACTED]');
  assert.equal(redactSecrets('password=Basic fakeToken123'), 'password=[REDACTED]');
  assert.equal(redactSecrets('authorization=Bearer fakeToken123'), 'authorization=[REDACTED]');
  assert.equal(redactSecrets('authorization: Basic fakeToken123'), 'authorization: [REDACTED]');
  assert.equal(redactSecrets('api_key=Basic "tok\\"tail" ok'), 'api_key=[REDACTED] ok');
  assert.equal(redactSecrets('api_key=Basic, visible=ok'), 'api_key=[REDACTED], visible=ok');

  // #5926: JSON-quoted and escaped-quote keys with triple-backslash sequences and trailing backslashes
  assert.equal(
    redactSecrets('{"password":"secret\\"value","ok":true}'),
    '{"password":[REDACTED],"ok":true}'
  );
  assert.equal(
    redactSecrets('{\\"password\\":\\"secret\\\\\\nvalue\\"}'),
    '{\\"password\\":[REDACTED]}'
  );
  assert.equal(
    redactSecrets('{\\"password\\":\\"secret\\\\\\tvalue\\"}'),
    '{\\"password\\":[REDACTED]}'
  );
  assert.equal(
    redactSecrets(String.raw`{\"password\":\"secret\\\nvalue\"}`),
    String.raw`{\"password\":[REDACTED]}`
  );
  assert.equal(
    redactSecrets(String.raw`{\"password\":\"secret\\\"inner\"}`),
    String.raw`{\"password\":[REDACTED]}`
  );
  assert.equal(
    redactSecrets(String.raw`{\"password\":\"secret\\\\\"}"ok":1`),
    String.raw`{\"password\":[REDACTED]}"ok":1`
  );
  assert.equal(
    redactSecrets('{\\"password\\":\\"top_secret_123\\\\'),
    '{\\"password\\":[REDACTED]'
  );
  assert.equal(
    redactSecrets(String.raw`{\"password\":\"top_secret_123\\`),
    String.raw`{\"password\":[REDACTED]`
  );
  assert.equal(
    redactSecrets('{\\"authorization\\":\\"Bearer tok\\\\\\"tail\\"}'),
    '{\\"authorization\\":[REDACTED]}'
  );
  assert.equal(
    redactSecrets(String.raw`{\'password\':\'secret\\\'tail\'}`),
    String.raw`{\'password\':[REDACTED]}`
  );

  // 4. Linear-time behavior on 150k-char unclosed quoted values with escapes
  const quotedPayloads = [
    `password="${'a'.repeat(150_000)}`,
    `password="${'\\a'.repeat(75_000)}`,
    `authorization='Bearer ${'\\"'.repeat(75_000)}`,
    `{\\"password\\":\\"${'\\'.repeat(150_000)}`,
    `{\\"password\\":\\"${'\\'.repeat(150_000)}"`,
  ];
  for (const payload of quotedPayloads) {
    const start = performance.now();
    const out = formatErrorMessage(new Error(payload), {});
    const dt = performance.now() - start;
    assert.ok(
      dt < LINEAR_TIME_CI_MAX_MS,
      `quoted payload took ${dt.toFixed(1)} ms (expected < ${LINEAR_TIME_CI_MAX_MS} ms)`
    );
    assert.equal(out.includes('aaaaaa'), false);
  }
});

test('#5904 formatBoundedSnapshotPath and formatBoundedPlaceLabel redact env + run secrets BEFORE truncation', async () => {
  const runSecret = 'RUN_RECOVERY_SECRET_887766';
  const envSecret = 'ENV_RECOVERY_SECRET_554433';
  const prevEnvKey = process.env.SUPABASE_SECRET_KEY;
  process.env.SUPABASE_SECRET_KEY = envSecret;

  try {
    // 1. runPlacePhotos: runSecret spans place-label 77-char cut AND envSecret spans snapshot tail cut
    const longSlugWithRunSecret = `${'p'.repeat(70)}${runSecret}-tail-slug`;
    // Basename > 120 chars so formatBoundedSnapshotPath falls back to tail slicing (-117 chars),
    // with envSecret straddling the exact -117 boundary.
    const longSnapshotWithEnvSecret = `/tmp/snaps/${'x'.repeat(20)}${envSecret}${'y'.repeat(110)}.json`;

    const store = makeNoopStore();
    store.listPlaces = async () => [
      {
        id: 'm1',
        slug: longSlugWithRunSecret,
        model_key: 'place:fallback:standard',
        name: 'Test Hotel',
        category_id: 'cat-1',
        category_slug: 'hotels',
        item_id: null,
        images: [],
        thumbnail: null,
        metadata: {},
        updated_at: '2026-12-27T00:00:00.000Z',
        website: null,
        province_code: 'hcm',
        address: null,
        geo_lat: null,
        geo_lng: null,
      },
    ];
    store.writePhoto = async () => {
      throw new Error('db write failed');
    };

    await assert.rejects(
      () =>
        runPlacePhotos(
          store,
          { apply: true, expect: 1 },
          {
            resolvePhoto: async () => ({
              photo: {
                url: 'https://rexhotelsaigon.com/hero.jpg',
                source: 'official_og_image',
                format: 'jpeg',
                width: 1200,
                height: 800,
                sameSite: true,
              },
              rejected: [],
              candidates: 1,
            }),
            writeSnapshot: async () => longSnapshotWithEnvSecret,
            extraSecrets: [runSecret],
          }
        ),
      err => {
        assert.ok(err instanceof Error);
        assert.ok(err.message.length <= 500, `error exceeded 500 chars: ${err.message.length}`);
        assert.equal(err.message.includes(runSecret), false, 'full runSecret leaked in label');
        assert.equal(
          err.message.includes(runSecret.slice(0, 7)),
          false,
          `runSecret prefix leaked across label cut: ${err.message}`
        );
        assert.equal(err.message.includes(envSecret), false, 'full envSecret leaked in snapshot');
        assert.equal(
          err.message.includes(envSecret.slice(-8)),
          false,
          `envSecret suffix leaked across snapshot tail cut: ${err.message}`
        );
        // Both markers straddled the truncation boundaries after pre-truncation redaction
        assert.equal(
          err.message.includes('...D]y') || err.message.includes('[REDACTED]'),
          true,
          `expected redacted snapshot tail marker, got: ${err.message}`
        );
        assert.equal(
          err.message.includes('[REDACT...') || err.message.includes('[REDACTED]'),
          true,
          `expected redacted place label marker, got: ${err.message}`
        );
        return true;
      }
    );

    // 2. runPlacePhotos: secret spanning directory/basename slash boundary in snapshotPath
    const slashSecret = 'dir/SNAP_SLASH_SECRET_9900';
    const slashSnapshot = `/${'nested-dir/'.repeat(15)}${slashSecret}-snap.json`;
    await assert.rejects(
      () =>
        runPlacePhotos(
          store,
          { apply: true, expect: 1 },
          {
            resolvePhoto: async () => ({
              photo: {
                url: 'https://rexhotelsaigon.com/hero.jpg',
                source: 'official_og_image',
                format: 'jpeg',
                width: 1200,
                height: 800,
                sameSite: true,
              },
              rejected: [],
              candidates: 1,
            }),
            writeSnapshot: async () => slashSnapshot,
            extraSecrets: [runSecret, slashSecret],
          }
        ),
      err => {
        assert.ok(err instanceof Error);
        assert.equal(
          err.message.includes('SNAP_SLASH_SECRET'),
          false,
          `secret spanning basename slash leaked: ${err.message}`
        );
        assert.match(err.message, /\.\.\.\/\[REDACTED\]-snap\.json/);
        return true;
      }
    );

    // 3. runPlacePhotoRevert: secret and built-in URL credential spanning 77-char place label cut
    const revertStore = makeNoopStore();
    revertStore.restorePhoto = async () => {
      throw new Error('revert db failed');
    };

    await assert.rejects(
      () =>
        runPlacePhotoRevert(
          revertStore,
          makeSnapshot({
            writes: [makeWrite({ slug: `${'r'.repeat(70)}${runSecret}-revert-tail` })],
          }),
          { apply: true, expect: 1 },
          { extraSecrets: [runSecret] }
        ),
      err => {
        assert.ok(err instanceof Error);
        assert.equal(err.message.includes(runSecret), false);
        assert.equal(
          err.message.includes(runSecret.slice(0, 7)),
          false,
          `revert place label leaked runSecret prefix: ${err.message}`
        );
        return true;
      }
    );

    await assert.rejects(
      () =>
        runPlacePhotoRevert(
          revertStore,
          makeSnapshot({
            writes: [
              makeWrite({
                slug: `${'q'.repeat(55)}https://user:TOPSECRET99@host.example/x`,
              }),
            ],
          }),
          { apply: true, expect: 1 }
        ),
      err => {
        assert.ok(err instanceof Error);
        assert.equal(
          err.message.includes('TOPSEC'),
          false,
          `revert place label leaked built-in URL credential prefix: ${err.message}`
        );
        return true;
      }
    );
  } finally {
    if (prevEnvKey === undefined) {
      delete process.env.SUPABASE_SECRET_KEY;
    } else {
      process.env.SUPABASE_SECRET_KEY = prevEnvKey;
    }
  }
});
