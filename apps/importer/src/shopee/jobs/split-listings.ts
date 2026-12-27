/**
 * Moves named listings from one master to other existing masters chosen by model key
 * (DOS/Rate#3073), so a master that mixed variants can be split without hand-written SQL.
 * `rekey-previous-slugs.ts` renames or merges whole masters; it has no "move these listings"
 * step. First uses: DOS/Rate#3026 (Galaxy Watch8/9) and DOS/Rate#2535 (Apple Watch Series 12,
 * NAN stage 4).
 *
 * - `--from <old key> --moves <listing id>=<new key>,...`: the listings and where they go.
 * - `--from <old key> --suggest`: reads every listing of the old master, asks today's
 *   `ProductNormalizer` for the key of its title and prints a ready `--moves` argument for the
 *   listings whose key names an existing master. It writes nothing and cannot be applied. The
 *   key comes from the title alone (no platform, category or stored pack), so it is right for
 *   watches and wrong for formula milk: build a formula `--moves` list by hand.
 *
 * Dry run is the default: one line per listing with its id, merchant, price, `variant_source`,
 * the old master (key, slug, status) and the new master (key, slug, status), and the masters and
 * Items whose stats are refreshed afterwards. A listing that does not exist, is not on the
 * `--from` master, is a `manual` listing, or whose target master does not exist, is archived,
 * is not published (`--allow-draft` also takes a draft one), is another category or is an unkeyed placeholder is BLOCKED with the reason; a listing
 * already on its target is skipped.
 *
 * `--apply --expect <n>`: n is the number of listings the plan moves; the job stops before the
 * first write unless it matches and nothing is blocked. Every update repeats the old master as
 * a condition (`cluster_id = old`), so a listing that moved since the read is not overwritten
 * and the run stops; exactly the planned rows must change. Before the first write a JSON
 * snapshot (`split-listings-<timestamp>.json` in `--snapshot-dir`, default `purge-backup`,
 * never overwritten, read back) holds each listing's id, `variant_source`, old and new master
 * and Item. When a write fails midway, what already moved is refreshed and reported. The stats
 * of the old and new masters and Items are refreshed after every apply (also an apply that
 * plans 0 moves, which repairs the stats of an earlier run that stopped midway); a refresh
 * that fails does not stop the others, and the run fails at the end listing them.
 * The snapshot lists the planned moves; a real revert checks `cluster_id = to_cluster_id` per row.
 * `--revert <snapshot>` prints the reverse plan and writes nothing. Idempotent. Without
 * `--create-targets` it never creates, renames, archives or deletes a master or Item; it never
 * writes a `products` field other than `cluster_id`, `item_id` and `updated_at`, and never moves
 * price alerts.
 *
 * `--create-targets` (DOS/Rate#3660, `--moves` only): a target key that no master holds is
 * created as a DRAFT master instead of blocking its listings. The dry run prints every master it
 * would create (key, slug, name, category, the Item it joins or creates); a title that does not
 * normalize to that very key cannot name it, so such a key stays BLOCKED (a mistyped key never
 * creates a master). The master is what the crawler would seed from that title: the same brand,
 * model, name, slug and specs, with the source master's category. Its Item is found or created by
 * the `trg_master_products_sync_item` trigger from the first two key parts; an archived Item, an
 * Item with no category or another category or entity type, a published Item with no published
 * master (the trigger would draft it), a slug another master holds (or two created masters share),
 * another brand, and a key that is already held block. After a run that stopped midway, a re-run
 * finds the created drafts: add `--allow-draft` to move onto them. Existing masters and Items are never renamed, archived or deleted. The snapshot
 * (written first, with the planned master ids) lists `created_masters`, so a revert deletes the
 * created drafts (and the Items they created, when no other master uses them) and moves the
 * listings back. Publishing a created master stays with the publish-on-content flow.
 *
 * Usage (from apps/importer, with the target database's env loaded; service role key):
 *   pnpm exec tsx src/shopee/jobs/split-listings.ts --from <key> --suggest
 *   pnpm exec tsx src/shopee/jobs/split-listings.ts --from <key> --moves <id>=<key>,<id>=<key>
 *   pnpm exec tsx src/shopee/jobs/split-listings.ts --from <key> --moves ... --apply --expect <n>
 *       [--expect-creates <n>] [--snapshot-dir <dir>] [--create-targets]
 *   pnpm exec tsx src/shopee/jobs/split-listings.ts --revert <snapshot.json>
 *
 * Unknown, repeated or `--flag=value` arguments fail.
 */
import { randomUUID } from 'node:crypto';
import { constants as fsConstants, realpathSync } from 'node:fs';
import { lstat, mkdir, open, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyCategorySpecTemplate } from '@repo/shared-data/rules';
import dotenv from 'dotenv';
import { createImporterLogger } from '../logger.js';
import { ProductNormalizer } from '../product-normalizer.js';
import type { RateSupabaseClient } from '../types.js';
import { normalizedCandidateOf, normalizedKeyOf } from './item-inventory-report.js';
import {
  DEFAULT_SNAPSHOT_DIR,
  MODEL_KEY_PATTERN,
  createRateSupabaseClientFromEnv,
  describeDbError,
} from './rekey-previous-slugs.js';

const logger = createImporterLogger('SplitListingsJob');

const MAX_LISTINGS = 500;
const IN_CHUNK = 100;
const MAX_CLI_ARG_LENGTH = 64 * 1024;
const MAX_CLI_ARGS = 256;
const MAX_PATH_ARG_LENGTH = 1024;
const MAX_KEY_LENGTH = 256;
export const MAX_SNAPSHOT_ENTRIES = 10_000;
const MAX_SNAPSHOT_CREATED_AT_LENGTH = 128;
const MAX_SNAPSHOT_STRING_LENGTH = 4096;
export const MAX_SNAPSHOT_FILE_BYTES = 16 * 1024 * 1024;
const MAX_MODULE_URL_LENGTH = 4096;
export const MAX_POSTGREST_ROWS = 10_000;
const MAX_JSONB_DEPTH = 8;
const MAX_JSONB_ENTRIES = 200;
const ID_PATTERN = /^[0-9a-zA-Z_-]{1,64}$/;

const UNSAFE_OWN_KEYS = ['__proto__', 'constructor', 'prototype'] as const;
const UNSAFE_JSONB_KEYS: ReadonlySet<string> = new Set(UNSAFE_OWN_KEYS);

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function sanitizeUtf16(value: string): string {
  if (!hasLoneSurrogate(value)) return value;
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value.slice(i, i + 2);
        i += 1;
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      out += value[i]!;
    }
  }
  return out;
}

function formatUnexpectedValue(value: unknown): string {
  if (Object.is(value, -0)) return '-0';
  try {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? String(value) : encoded;
  } catch {
    return typeof value;
  }
}

function safeErrorMessage(err: unknown): string {
  try {
    if (err instanceof Error && typeof err.message === 'string') {
      return err.message;
    }
  } catch {
    return 'unknown error';
  }
  try {
    return String(err);
  } catch {
    return 'unknown error';
  }
}

function safeIsValidDate(value: unknown): value is Date {
  try {
    return value instanceof Date && Number.isFinite(value.getTime());
  } catch {
    return false;
  }
}

function isPlainEnvelope(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  try {
    Reflect.ownKeys(value);
    return !Object.prototype.hasOwnProperty.call(value, '__proto__');
  } catch {
    return false;
  }
}

function hasUnsafeOwnKey(record: object): boolean | typeof OWN_PROP_THREW {
  for (const key of UNSAFE_OWN_KEYS) {
    const has = hasOwnStrict(record, key);
    if (has === OWN_PROP_THREW) return OWN_PROP_THREW;
    if (has) return true;
  }
  return false;
}

function isHexDigit(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

function parseJsonUnicodeEscape(value: string, backslashIndex: number): number {
  if (backslashIndex + 5 >= value.length || value.charCodeAt(backslashIndex + 1) !== 0x75) {
    return -1;
  }
  for (let j = backslashIndex + 2; j < backslashIndex + 6; j += 1) {
    if (!isHexDigit(value.charCodeAt(j))) return -1;
  }
  return Number.parseInt(value.slice(backslashIndex + 2, backslashIndex + 6), 16);
}

function hasJsonEscapedLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length;) {
    if (value.charCodeAt(i) !== 0x5c) {
      i += 1;
      continue;
    }
    if (i + 1 >= value.length) break;
    const next = value.charCodeAt(i + 1);
    if (next === 0x5c) {
      i += 2;
      continue;
    }
    if (next === 0x75) {
      const code = parseJsonUnicodeEscape(value, i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const pairCode =
          i + 6 < value.length && value.charCodeAt(i + 6) === 0x5c
            ? parseJsonUnicodeEscape(value, i + 6)
            : -1;
        if (pairCode >= 0xdc00 && pairCode <= 0xdfff) {
          i += 12;
          continue;
        }
        return true;
      }
      if (code >= 0xdc00 && code <= 0xdfff) {
        return true;
      }
      if (code >= 0) {
        i += 6;
        continue;
      }
    }
    i += 2;
  }
  return false;
}

function isErrnoCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && readOwnPropStrict(err, 'code') === code;
}

async function isAllowedSystemRootSymlink(
  cur: string,
  segmentIndex: number,
  realpathFn: typeof realpath
): Promise<boolean> {
  if (
    process.platform !== 'darwin' ||
    segmentIndex !== 0 ||
    (cur !== '/var' && cur !== '/tmp' && cur !== '/etc')
  ) {
    return false;
  }
  try {
    return (await realpathFn(cur)) === `/private${cur}`;
  } catch {
    return false;
  }
}

async function assertNoSymlinkPath(
  resolvedPath: string,
  lstatFn: typeof lstat,
  realpathFn: typeof realpath,
  label: string
): Promise<void> {
  const { root } = path.parse(resolvedPath);
  const rest = resolvedPath.slice(root.length);
  const segments = rest.split(path.sep).filter(seg => seg.length > 0);
  let cur = root;
  for (let i = 0; i < segments.length; i += 1) {
    cur = path.join(cur, segments[i]!);
    let st: Awaited<ReturnType<typeof lstat>>;
    try {
      st = await lstatFn(cur);
    } catch (err) {
      if (isErrnoCode(err, 'ENOENT')) {
        return;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      if (await isAllowedSystemRootSymlink(cur, i, realpathFn)) {
        continue;
      }
      throw new Error(`${label} must not traverse a symbolic link: ${cur}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`${label} is not a directory: ${cur}`);
    }
  }
}

async function readRegularFileUtf8NoFollow(
  resolvedPath: string,
  maxBytes: number,
  label: string,
  openFn: typeof open = open
): Promise<string> {
  const flags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await openFn(resolvedPath, flags);
  } catch (err) {
    if (isErrnoCode(err, 'ELOOP')) {
      throw new Error(`${label} must not be a symbolic link: ${resolvedPath}`);
    }
    if (isErrnoCode(err, 'EISDIR')) {
      throw new Error(`${label} is not a regular file: ${resolvedPath}`);
    }
    throw err;
  }
  let decoded = '';
  let hasErr = false;
  let hasPendingCloseErr = false;
  let pendingCloseErr: unknown;
  try {
    const st = await handle.stat();
    if (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) {
      throw new Error(`${label} must not be a symbolic link: ${resolvedPath}`);
    }
    if (!st.isFile()) {
      throw new Error(`${label} is not a regular file: ${resolvedPath}`);
    }
    if (!Number.isSafeInteger(st.size) || st.size < 0 || Object.is(st.size, -0)) {
      throw new Error(`${label} has invalid file size (${st.size} bytes)`);
    }
    if (st.size > maxBytes) {
      throw new Error(
        `${label} exceeds maximum allowed size (${st.size} bytes > ${maxBytes} bytes)`
      );
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = 65_536;
    while (true) {
      const remaining = maxBytes - total + 1;
      const toRead = Math.min(chunkSize, remaining);
      const buf = Buffer.allocUnsafe(toRead);
      const readResult = await handle.read(buf, 0, toRead, null);
      const bytesRead =
        typeof readResult === 'object' && readResult !== null
          ? readOwnPropStrict(readResult, 'bytesRead')
          : undefined;
      if (
        bytesRead === OWN_PROP_THREW ||
        typeof bytesRead !== 'number' ||
        Object.is(bytesRead, -0) ||
        !Number.isSafeInteger(bytesRead) ||
        bytesRead < 0 ||
        bytesRead > toRead
      ) {
        throw new Error(
          `${label} read returned invalid byte count (${
            bytesRead === OWN_PROP_THREW ? 'unreadable' : formatUnexpectedValue(bytesRead)
          })`
        );
      }
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new Error(`${label} exceeds maximum allowed size (max ${maxBytes} bytes)`);
      }
      chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
    }
    const combined = Buffer.concat(chunks, total);
    try {
      decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(combined);
    } catch {
      throw new Error(`${label} contains invalid UTF-8 or lone UTF-16 surrogates`);
    }
  } catch (err) {
    hasErr = true;
    throw err;
  } finally {
    try {
      await handle.close();
    } catch (closeErr) {
      if (hasErr) {
        logger.warn(
          'split.snapshot_close',
          `Failed to close snapshot handle for ${resolvedPath}: ${safeErrorMessage(closeErr)}`
        );
      } else {
        hasPendingCloseErr = true;
        pendingCloseErr = closeErr;
      }
    }
  }
  if (hasPendingCloseErr) {
    throw pendingCloseErr;
  }
  return decoded;
}

function readOptionalDep<T extends (...args: never[]) => unknown>(
  deps: Record<string, unknown>,
  key: string,
  owner: string
): T | undefined {
  const val = readOwnPropStrict(deps, key);
  if (val === OWN_PROP_THREW) {
    throw new Error(`${owner} deps.${key} could not be read`);
  }
  if (val === undefined) return undefined;
  if (typeof val !== 'function') {
    throw new Error(`${owner} deps.${key} must be a function`);
  }
  return val as T;
}

function validateSafePathArg(value: unknown, flagName: string): string {
  if (typeof value !== 'string') {
    throw new Error(`${flagName} must be a non-empty path`);
  }
  if (
    !value.trim() ||
    value.length > MAX_PATH_ARG_LENGTH ||
    /\p{Cc}/u.test(value) ||
    hasLoneSurrogate(value)
  ) {
    throw new Error(`${flagName} contains invalid characters or exceeds length bounds`);
  }
  if (value === '..' || /(?:^|[\\/])\.\.(?:$|[\\/])/.test(value)) {
    throw new Error(`${flagName} must not contain path traversal segments (..)`);
  }
  return value;
}

function parseWholeNumberFlag(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${flag} needs a whole number, got ${JSON.stringify(raw)}`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || Object.is(parsed, -0)) {
    throw new Error(`${flag} needs a whole number, got ${JSON.stringify(raw)}`);
  }
  return parsed;
}

export interface SplitMove {
  readonly listingId: string;
  readonly newKey: string;
}

export interface SplitArgs {
  readonly from: string;
  readonly moves?: readonly SplitMove[];
  readonly suggest: boolean;
  readonly allowDraft?: boolean;
  readonly createTargets?: boolean;
  readonly apply: boolean;
  readonly expect?: number;
  readonly expectCreates?: number;
  readonly snapshotDir?: string;
  readonly revert?: string;
}

function parseMoves(raw: string): SplitMove[] {
  if (
    typeof raw !== 'string' ||
    raw.length > MAX_CLI_ARG_LENGTH ||
    /\p{Cc}/u.test(raw) ||
    hasLoneSurrogate(raw)
  ) {
    throw new Error('--moves has a value that is too long or holds an invalid character');
  }
  const moves: SplitMove[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const piece = part.trim();
    if (!piece) continue;
    const pieces = piece.split('=');
    if (pieces.length !== 2) {
      throw new Error(
        `--moves entries look like <listing id>=<model key>, got ${JSON.stringify(piece)}`
      );
    }
    const listingId = pieces[0]!.trim();
    const newKey = pieces[1]!.trim();
    if (!ID_PATTERN.test(listingId))
      throw new Error(`--moves has a malformed listing id ${listingId}`);
    if (newKey.length > MAX_KEY_LENGTH || !MODEL_KEY_PATTERN.test(newKey)) {
      throw new Error(`--moves has a malformed key ${newKey}`);
    }
    if (seen.has(listingId)) throw new Error(`--moves names listing ${listingId} twice`);
    seen.add(listingId);
    moves.push({ listingId, newKey });
    if (moves.length > MAX_LISTINGS) {
      throw new Error(
        `--moves names more than ${MAX_LISTINGS} listings; at most ${MAX_LISTINGS} per run`
      );
    }
  }
  if (moves.length === 0) throw new Error('--moves needs at least one <listing id>=<model key>');
  return moves;
}

export function parseSplitArgs(argv: readonly string[]): SplitArgs {
  if (!safeIsArray(argv)) {
    throw new Error('argv must be an array of strings');
  }
  let argvLen: unknown;
  try {
    argvLen = argv.length;
  } catch {
    throw new Error('argv length is unreadable');
  }
  if (
    typeof argvLen !== 'number' ||
    Object.is(argvLen, -0) ||
    !Number.isSafeInteger(argvLen) ||
    argvLen < 0 ||
    argvLen > MAX_CLI_ARGS
  ) {
    throw new Error(`argv length is invalid or exceeds limit (${MAX_CLI_ARGS})`);
  }
  const safeArgv: string[] = [];
  for (let i = 0; i < argvLen; i += 1) {
    const indexKey = String(i);
    const present = hasOwnStrict(argv, indexKey);
    if (present === OWN_PROP_THREW || !present) {
      throw new Error(`argv contains a missing or unreadable element at index ${i}`);
    }
    const item = readOwnPropStrict(argv, indexKey);
    if (item === OWN_PROP_THREW || typeof item !== 'string') {
      throw new Error(`argv element at index ${i} must be a string`);
    }
    safeArgv.push(item);
  }
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const valued = new Set([
    '--from',
    '--moves',
    '--expect',
    '--expect-creates',
    '--snapshot-dir',
    '--revert',
  ]);
  const plain = new Set(['--apply', '--suggest', '--allow-draft', '--create-targets']);
  for (let i = 0; i < safeArgv.length; i++) {
    const arg = safeArgv[i]!;
    if (plain.has(arg)) {
      if (flags.has(arg)) throw new Error(`${arg} is repeated`);
      flags.add(arg);
    } else if (valued.has(arg)) {
      const value = safeArgv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      if (value.length > MAX_CLI_ARG_LENGTH || /\p{Cc}/u.test(value) || hasLoneSurrogate(value)) {
        throw new Error(
          `${arg} has a value that is too long or holds a control character or lone surrogate`
        );
      }
      if (values.has(arg)) throw new Error(`${arg} is repeated`);
      values.set(arg, value);
      i++;
    } else {
      throw new Error(`unknown or malformed argument ${JSON.stringify(arg)}`);
    }
  }
  const apply = flags.has('--apply');
  const suggest = flags.has('--suggest');
  const revertRaw = values.get('--revert');
  if (revertRaw !== undefined) {
    if (flags.size > 0 || values.size > 1) {
      throw new Error('--revert is a dry run on its own: it takes no other flag');
    }
    const revert = validateSafePathArg(revertRaw, '--revert');
    return { from: '', suggest: false, apply: false, revert };
  }
  const from = values.get('--from');
  if (from === undefined) throw new Error('--from <model_key> is required');
  if (from.length > MAX_KEY_LENGTH || !MODEL_KEY_PATTERN.test(from)) {
    throw new Error(`--from has a malformed key ${from}`);
  }
  const movesRaw = values.get('--moves');
  if ((movesRaw === undefined) === !suggest) {
    throw new Error('give exactly one of --moves <id>=<key>,... or --suggest');
  }
  const expectRaw = values.get('--expect');
  const expect = expectRaw !== undefined ? parseWholeNumberFlag(expectRaw, '--expect') : undefined;
  const expectCreatesRaw = values.get('--expect-creates');
  const expectCreates =
    expectCreatesRaw !== undefined
      ? parseWholeNumberFlag(expectCreatesRaw, '--expect-creates')
      : undefined;
  if (
    suggest &&
    (apply || expect !== undefined || expectCreates !== undefined || values.has('--snapshot-dir'))
  ) {
    throw new Error(
      '--suggest only prints a plan: it takes no --apply, --expect, --expect-creates or --snapshot-dir'
    );
  }
  if (apply && expect === undefined) throw new Error('--apply needs --expect <listings>');
  if (!apply && expect !== undefined) throw new Error('--expect only goes with --apply');
  if (!apply && expectCreates !== undefined) {
    throw new Error('--expect-creates only goes with --apply');
  }
  if (!apply && values.has('--snapshot-dir')) {
    throw new Error('--snapshot-dir only goes with --apply');
  }
  if (flags.has('--create-targets') && (suggest || movesRaw === undefined)) {
    throw new Error('--create-targets goes with --moves (not --suggest or --revert)');
  }
  const snapshotDirRaw = values.get('--snapshot-dir');
  const snapshotDir =
    snapshotDirRaw !== undefined
      ? validateSafePathArg(snapshotDirRaw, '--snapshot-dir')
      : undefined;
  return {
    from,
    ...(movesRaw !== undefined ? { moves: parseMoves(movesRaw) } : {}),
    suggest,
    ...(flags.has('--allow-draft') ? { allowDraft: true } : {}),
    ...(flags.has('--create-targets') ? { createTargets: true } : {}),
    apply,
    ...(expect !== undefined ? { expect } : {}),
    ...(expectCreates !== undefined ? { expectCreates } : {}),
    ...(snapshotDir !== undefined ? { snapshotDir } : {}),
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Store                                                                                      */
/* ------------------------------------------------------------------------------------------ */

export interface SplitMaster {
  readonly id: string;
  readonly model_key: string;
  readonly slug: string;
  readonly status: string;
  readonly item_id: string | null;
  readonly category_id: string | null;
  readonly entity_type?: string | null;
}

export interface SplitItem {
  readonly id: string;
  readonly item_key: string;
  readonly slug: string;
  readonly name: string;
  readonly status: string;
  readonly category_id: string | null;
  readonly entity_type?: string | null;
}

/** The master the crawler would seed from a title: what a created target is named from. */
export interface SplitSeed {
  readonly model_key: string;
  readonly brand: string;
  readonly model: string;
  readonly variant_name: string | null;
  readonly name: string;
  readonly slug: string;
  readonly ram_gb: number | null;
  readonly storage_gb: number | null;
  readonly screen_size_inch: number | null;
  readonly battery_mah: number | null;
  readonly has_5g: boolean | null;
  readonly specifications: Record<string, unknown>;
  readonly key_specs: Record<string, unknown>;
}

/** A draft master to insert (its Item is found or created by the database trigger). */
export interface NewMasterRow {
  readonly id: string;
  readonly category_id: string | null;
  readonly category_slug: string | null;
  readonly entity_type: string;
  readonly seed: SplitSeed;
}

export interface SplitListing {
  readonly id: string;
  readonly title: string | null;
  readonly platform: string | null;
  readonly merchant_id: string | null;
  readonly category_id: string | null;
  readonly price_current: number | string | null;
  readonly cluster_id: string | null;
  readonly item_id: string | null;
  readonly variant_source: string | null;
}

export interface SplitStore {
  findMasterByKey(modelKey: string): Promise<SplitMaster | null>;
  /** The listings with these ids that exist (an id that does not exist is absent). */
  listListingsByIds(ids: readonly string[]): Promise<SplitListing[]>;
  /** At most `limit + 1` listings of the master, so a caller can tell there are more. */
  listListings(masterId: string, limit: number): Promise<SplitListing[]>;
  merchantNames(ids: readonly string[]): Promise<Map<string, string>>;
  /**
   * Moves the listings that still sit on `fromMasterId` and are not manual; returns how many
   * rows changed (fewer than `ids.length` when a listing moved or changed meanwhile).
   */
  moveListings(
    ids: readonly string[],
    fromMasterId: string,
    toMasterId: string,
    toItemId: string
  ): Promise<number>;
  /** Refreshes the master's market stats and, when it has an Item, the Item's stats. */
  refreshStats(masterId: string, itemId: string | null): Promise<void>;
  /** The slug of a category ('' when unknown), for the normalizer. */
  categorySlug(categoryId: string): Promise<string | null>;
  findItemByKey(itemKey: string): Promise<SplitItem | null>;
  /** Whether the Item has a published master (the trigger drafts an Item that has none). */
  itemHasPublishedMaster(itemId: string): Promise<boolean>;
  findMasterBySlug(slug: string): Promise<SplitMaster | null>;
  /**
   * Inserts the draft master (never an upsert: a master that appeared since the plan fails the
   * insert) and returns it with the Item the trigger gave it.
   */
  createMaster(row: NewMasterRow): Promise<SplitMaster>;
}

/** The key today's normalizer gives a title; '' when it gives none. Injected for tests. */
export type KeyOfTitle = (title: string) => string;

/** The master today's normalizer would seed from a title in a category (null: none). */
export type SeedOfTitle = (title: string, categorySlug: string | null) => SplitSeed | null;

/* ------------------------------------------------------------------------------------------ */
/* Plan                                                                                       */
/* ------------------------------------------------------------------------------------------ */

export type SplitVerdict = 'move' | 'skipped' | 'blocked';

export interface SplitListingPlan {
  readonly listingId: string;
  readonly listing: SplitListing | null;
  readonly merchant: string | null;
  readonly oldMaster: SplitMaster;
  readonly verdict: SplitVerdict;
  readonly newKey: string;
  readonly newMaster: SplitMaster | null;
  readonly reason?: string;
}

/** A draft master `--create-targets` would insert; `master` carries its planned id. */
export interface PlannedMaster {
  readonly master: SplitMaster;
  readonly seed: SplitSeed;
  readonly categorySlug: string | null;
  readonly itemKey: string;
  /** The Item it joins; null = the trigger creates it. */
  readonly item: SplitItem | null;
}

export interface SplitPlan {
  readonly from: SplitMaster;
  /** The draft masters the moves need, in the order of the moves. */
  readonly creates: readonly PlannedMaster[];
  readonly listings: readonly SplitListingPlan[];
  readonly moves: readonly SplitListingPlan[];
  readonly skipped: readonly SplitListingPlan[];
  readonly blocked: readonly SplitListingPlan[];
  /** Masters (with their Item) whose stats are refreshed after an apply. */
  readonly refresh: ReadonlyMap<string, SplitMaster>;
}

function targetProblem(
  listing: SplitListing,
  from: SplitMaster,
  target: SplitMaster | null,
  key: string,
  allowDraft: boolean,
  planned = false
) {
  if (!target) return `no master holds the key ${key} (--create-targets would create it)`;
  if (target.status === 'archived') return `the master ${key} is archived`;
  if (target.status !== 'published' && !(allowDraft && target.status === 'draft')) {
    return `the master ${key} is ${target.status}, not published (--allow-draft takes a draft one)`;
  }
  if (key.includes(':unkeyed:')) return `the master ${key} is an unkeyed placeholder`;
  const category = listing.category_id ?? from.category_id;
  if (category && target.category_id && category !== target.category_id) {
    return `the master ${key} is in another category`;
  }
  if ((typeof target.item_id !== 'string' || !target.item_id.trim()) && !planned) {
    return `the master ${key} has no Item`;
  }
  return undefined;
}

export interface SplitPlanDeps {
  /** Names a created master from a title; without it `--create-targets` blocks every create. */
  readonly seedOf?: SeedOfTitle;
  /** The id of a created master, chosen before the write so the snapshot can name it. */
  readonly newId?: () => string;
}

export async function planSplit(
  store: SplitStore,
  keyOf: KeyOfTitle,
  args: Pick<SplitArgs, 'from' | 'moves' | 'suggest'> & {
    readonly allowDraft?: boolean;
    readonly createTargets?: boolean;
  },
  deps: SplitPlanDeps = {}
): Promise<SplitPlan> {
  const from = await store.findMasterByKey(args.from);
  if (!from) throw new Error(`no master holds the old key ${args.from}`);
  const masters = new Map<string, SplitMaster | null>([[from.model_key, from]]);
  const master = async (key: string): Promise<SplitMaster | null> => {
    if (!masters.has(key)) masters.set(key, await store.findMasterByKey(key));
    return masters.get(key) ?? null;
  };

  // The listings to look at, and where each is meant to go ('' = not decided yet).
  const intents: Array<{ listingId: string; listing: SplitListing | null; newKey: string }> = [];
  if (args.moves) {
    const rows = new Map<string, SplitListing>();
    for (const row of await store.listListingsByIds(args.moves.map(m => m.listingId))) {
      rows.set(row.id, row);
    }
    for (const move of args.moves) {
      intents.push({
        listingId: move.listingId,
        listing: rows.get(move.listingId) ?? null,
        newKey: move.newKey,
      });
    }
  } else {
    const rows = await store.listListings(from.id, MAX_LISTINGS);
    if (rows.length > MAX_LISTINGS) {
      throw new Error(`more than ${MAX_LISTINGS} listings on ${from.model_key}: narrow it by hand`);
    }
    for (const row of rows) {
      let newKey = '';
      try {
        newKey = row.title ? keyOf(row.title) : '';
      } catch {
        newKey = '';
      }
      intents.push({ listingId: row.id, listing: row, newKey });
    }
  }

  // `--create-targets`: the draft master a missing key would get, or why it cannot.
  const created = new Map<string, PlannedMaster | string>();
  let sourceCategorySlug: string | null | undefined;
  const planCreate = async (key: string): Promise<PlannedMaster | string> => {
    const known = created.get(key);
    if (known !== undefined) return known;
    const result = await (async (): Promise<PlannedMaster | string> => {
      if (!deps.seedOf) return 'this run cannot name a new master (no normalizer)';
      if (key.includes(':unkeyed:')) return `the key ${key} is an unkeyed placeholder`;
      const brand = key.split(':')[0];
      if (brand !== from.model_key.split(':')[0]) {
        return `the new master ${key} has another brand than ${from.model_key}`;
      }
      if (sourceCategorySlug === undefined) {
        sourceCategorySlug = from.category_id ? await store.categorySlug(from.category_id) : null;
      }
      let seed: SplitSeed | null = null;
      for (const i of intents) {
        if (i.newKey !== key || !i.listing?.title) continue;
        try {
          const candidate = deps.seedOf(i.listing.title, sourceCategorySlug);
          if (candidate && candidate.model_key === key) {
            seed = candidate;
            break;
          }
        } catch {
          // a title the normalizer cannot read does not name a master
        }
      }
      if (!seed) {
        return `no listing title normalizes to ${key}, so a new master cannot be named from it`;
      }
      const slugHolder = await store.findMasterBySlug(seed.slug);
      if (slugHolder) return `the slug ${seed.slug} is held by ${slugHolder.model_key}`;
      const itemKey = key.split(':').slice(0, 2).join(':');
      const item = await store.findItemByKey(itemKey);
      if (item?.status === 'archived') return `the Item ${itemKey} is archived`;
      if (item) {
        // The trigger rewrites an Item a new draft master joins when its category is empty, its
        // entity type differs, or it has no published master: none of that is allowed.
        if (!item.category_id) return `the Item ${itemKey} has no category`;
        if (from.category_id && item.category_id !== from.category_id) {
          return `the Item ${itemKey} is in another category`;
        }
        if ((item.entity_type ?? 'product') !== (from.entity_type ?? 'product')) {
          return `the Item ${itemKey} has another entity type than ${from.model_key}`;
        }
        if (item.status === 'published' && !(await store.itemHasPublishedMaster(item.id))) {
          return `the Item ${itemKey} is published without a published master: joining it would draft it`;
        }
      }
      for (const other of created.values()) {
        if (typeof other !== 'string' && other.seed.slug === seed.slug) {
          return `the slug ${seed.slug} is also planned for ${other.master.model_key}`;
        }
      }
      const master: SplitMaster = {
        id: (deps.newId ?? randomUUID)(),
        model_key: key,
        slug: seed.slug,
        status: 'draft',
        item_id: item?.id ?? null,
        category_id: from.category_id,
        entity_type: from.entity_type ?? 'product',
      };
      return { master, seed, categorySlug: sourceCategorySlug ?? null, itemKey, item };
    })();
    created.set(key, result);
    return result;
  };

  const names = await store.merchantNames([
    ...new Set(intents.flatMap(i => (i.listing?.merchant_id ? [i.listing.merchant_id] : []))),
  ]);
  const plans: SplitListingPlan[] = [];
  for (const { listingId, listing, newKey } of intents) {
    const base = {
      listingId,
      listing,
      merchant: listing?.merchant_id ? (names.get(listing.merchant_id) ?? null) : null,
      oldMaster: from,
    };
    const blockedWith = (
      reason: string,
      newMaster: SplitMaster | null = null
    ): SplitListingPlan => ({
      ...base,
      verdict: 'blocked',
      newKey,
      newMaster,
      reason,
    });
    if (!listing) {
      plans.push(blockedWith('the listing does not exist'));
      continue;
    }
    if (!MODEL_KEY_PATTERN.test(newKey)) {
      plans.push(blockedWith('the title gives no usable key'));
      continue;
    }
    let target = await master(newKey);
    let planned: PlannedMaster | undefined;
    if (!target && args.createTargets) {
      const made = await planCreate(newKey);
      if (typeof made === 'string') {
        plans.push(blockedWith(made));
        continue;
      }
      planned = made;
      target = made.master;
    }
    if (target && listing.cluster_id === target.id) {
      plans.push({
        ...base,
        verdict: 'skipped',
        newKey,
        newMaster: target,
        reason: 'already on the target',
      });
      continue;
    }
    if (listing.cluster_id !== from.id) {
      plans.push(
        blockedWith(
          `not on the --from master (it is on ${listing.cluster_id ?? 'no master'})`,
          target
        )
      );
      continue;
    }
    const problem = targetProblem(
      listing,
      from,
      target,
      newKey,
      args.allowDraft === true || planned !== undefined,
      planned !== undefined
    );
    if (problem) {
      plans.push(blockedWith(problem, target));
      continue;
    }
    if (listing.variant_source === 'manual') {
      plans.push(blockedWith('variant_source is manual: never moved', target));
      continue;
    }
    plans.push({ ...base, verdict: 'move', newKey, newMaster: target });
  }
  const creates = [...created.values()].filter(
    (c): c is PlannedMaster =>
      typeof c !== 'string' && plans.some(p => p.verdict === 'move' && p.newMaster === c.master)
  );
  const refresh = new Map<string, SplitMaster>([[from.id, from]]);
  for (const p of plans) {
    if (p.newMaster && (p.verdict === 'move' || p.verdict === 'skipped')) {
      refresh.set(p.newMaster.id, p.newMaster);
    }
  }
  return {
    from,
    creates,
    listings: plans,
    moves: plans.filter(p => p.verdict === 'move'),
    skipped: plans.filter(p => p.verdict === 'skipped'),
    blocked: plans.filter(p => p.verdict === 'blocked'),
    refresh,
  };
}

/** A scraped string as one printable line: no control, format or lone-surrogate characters. */
function printable(value: string): string {
  return sanitizeUtf16(value).replace(/[\p{Cc}\p{Cf}]/gu, ' ');
}

function describeMaster(m: SplitMaster | null, key: string): string {
  return m ? `${m.model_key} [${m.slug}, ${m.status}]` : key || '-';
}

function describePlanned(c: PlannedMaster): string {
  return `${c.master.model_key} slug ${c.seed.slug} name "${printable(c.seed.name)}" category ${
    c.categorySlug ?? c.master.category_id ?? '-'
  } status draft; Item ${c.itemKey} ${
    c.item ? `existing [${c.item.slug}, ${c.item.status}]` : 'NEW (created with the master)'
  }`;
}

export function formatSplitPlan(plan: SplitPlan): string {
  const lines = [
    `from ${describeMaster(plan.from, '')}: ${plan.listings.length} listing(s) (move ${plan.moves.length}, skipped ${plan.skipped.length}, blocked ${plan.blocked.length}${
      plan.creates.length > 0 ? `, new draft master(s) ${plan.creates.length}` : ''
    })`,
  ];
  if (plan.creates.length > 0) {
    lines.push(`creates ${plan.creates.length} draft master(s), none of these keys exists yet:`);
    for (const c of plan.creates) lines.push(`  create  ${describePlanned(c)}`);
  }
  const plannedIds = new Set(plan.creates.map(c => c.master.id));
  for (const p of plan.listings) {
    const l = p.listing;
    const what = l
      ? `${printable(p.merchant ?? l.merchant_id ?? '?')} ${l.price_current ?? '?'} VND ${l.variant_source ?? 'no source'} "${printable(l.title ?? '').slice(0, 70)}"`
      : '(no such listing)';
    const end =
      p.verdict === 'move'
        ? `-> ${p.newMaster && plannedIds.has(p.newMaster.id) ? 'NEW ' : ''}${describeMaster(p.newMaster, p.newKey)}`
        : `${p.verdict.toUpperCase()}: ${p.reason}`;
    lines.push(`  ${p.verdict.padEnd(7)} ${p.listingId} ${what} ${end}`);
  }
  const masters = [...plan.refresh.values()];
  lines.push(
    `stats refreshed after an apply: masters ${masters.map(m => m.model_key).join(', ')}; Items ${
      [
        ...new Set([
          ...masters.flatMap(m => (m.item_id ? [m.item_id] : [])),
          ...plan.creates.flatMap(c => (c.item ? [] : [`${c.itemKey} (new)`])),
        ]),
      ].join(', ') || 'none'
    }`
  );
  lines.push(`expect_creates=${plan.creates.length}`);
  return lines.join('\n');
}

/** The `--moves` argument for the listings a title key places on an existing master. */
export function formatSuggestedMoves(plan: SplitPlan): string {
  return plan.moves.map(p => `${p.listingId}=${p.newKey}`).join(',');
}

/* ------------------------------------------------------------------------------------------ */
/* Snapshot                                                                                   */
/* ------------------------------------------------------------------------------------------ */

export interface SplitSnapshotMove {
  readonly listing_id: string;
  readonly variant_source: string | null;
  readonly from_cluster_id: string;
  readonly from_item_id: string | null;
  readonly from_key: string;
  readonly to_cluster_id: string;
  /** Null for a move to a created master whose Item the trigger creates. */
  readonly to_item_id: string | null;
  readonly to_key: string;
}

/** A draft master the run creates; its id is chosen before the write. */
export interface SplitSnapshotCreated {
  readonly id: string;
  readonly model_key: string;
  readonly slug: string;
  readonly name: string;
  readonly item_key: string;
  /** The Item it joins, null when the trigger creates it (then `item_existed` is false). */
  readonly item_id: string | null;
  readonly item_existed: boolean;
}

export interface SplitSnapshot {
  readonly version: 1;
  readonly createdAt: string;
  readonly moves: readonly SplitSnapshotMove[];
  readonly created_masters?: readonly SplitSnapshotCreated[];
}

export function buildSplitSnapshot(plan: SplitPlan, now: Date = new Date()): SplitSnapshot {
  if (!safeIsValidDate(now)) {
    throw new Error('now must be a valid Date');
  }
  return {
    version: 1,
    createdAt: now.toISOString(),
    moves: plan.moves.map(p => ({
      listing_id: p.listingId,
      variant_source: p.listing!.variant_source,
      from_cluster_id: p.oldMaster.id,
      from_item_id: p.listing!.item_id,
      from_key: p.oldMaster.model_key,
      to_cluster_id: p.newMaster!.id,
      to_item_id: p.newMaster!.item_id,
      to_key: p.newKey,
    })),
    ...(plan.creates.length > 0
      ? {
          created_masters: plan.creates.map(c => ({
            id: c.master.id,
            model_key: c.master.model_key,
            slug: c.seed.slug,
            name: c.seed.name,
            item_key: c.itemKey,
            item_id: c.item?.id ?? null,
            item_existed: c.item !== null,
          })),
        }
      : {}),
  };
}

export type SplitSnapshotWriter = (snapshot: SplitSnapshot) => Promise<string>;

export interface SplitSnapshotReadDeps {
  readonly openFn?: typeof open;
  readonly lstatFn?: typeof lstat;
  readonly realpathFn?: typeof realpath;
}

export interface SplitSnapshotWriterDeps {
  readonly mkdirFn?: typeof mkdir;
  readonly writeFileFn?: typeof writeFile;
  readonly openFn?: typeof open;
  readonly lstatFn?: typeof lstat;
  readonly realpathFn?: typeof realpath;
}

function validateSnapshotCreatedAt(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value !== value.trim() ||
    value.length > MAX_SNAPSHOT_CREATED_AT_LENGTH ||
    /[\p{Cc}\p{Cf}]/u.test(value) ||
    hasLoneSurrogate(value) ||
    /[\\/]/.test(value) ||
    value.includes('..')
  ) {
    throw new Error(`${label} has an invalid createdAt timestamp`);
  }
  return value;
}

/**
 * Reads a snapshot file from disk via symlink-free parent validation, regular-file `lstat` check,
 * `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` open, `fstat` regular-file/size check, bounded chunked read,
 * and raw / JSON-escaped lone UTF-16 surrogate rejection before `JSON.parse`.
 */
export async function readSplitSnapshotFileBounded(
  filePath: string,
  deps?: SplitSnapshotReadDeps
): Promise<string> {
  const safePath = validateSafePathArg(filePath, '--revert');
  let openFn = open;
  let lstatFn = lstat;
  let realpathFn = realpath;
  if (deps !== undefined) {
    if (!isPlainEnvelope(deps)) {
      throw new Error('readSplitSnapshotFileBounded deps must be a plain object');
    }
    const unsafeDepsKey = hasUnsafeOwnKey(deps);
    if (unsafeDepsKey === OWN_PROP_THREW || unsafeDepsKey) {
      throw new Error('readSplitSnapshotFileBounded deps contains an unsafe property key');
    }
    openFn = readOptionalDep<typeof open>(deps, 'openFn', 'readSplitSnapshotFileBounded') ?? open;
    lstatFn =
      readOptionalDep<typeof lstat>(deps, 'lstatFn', 'readSplitSnapshotFileBounded') ?? lstat;
    realpathFn =
      readOptionalDep<typeof realpath>(deps, 'realpathFn', 'readSplitSnapshotFileBounded') ??
      realpath;
  }
  const resolvedPath = path.resolve(safePath);
  await assertNoSymlinkPath(path.dirname(resolvedPath), lstatFn, realpathFn, 'snapshot directory');
  const st = await lstatFn(resolvedPath);
  if (st.isSymbolicLink()) {
    throw new Error(`snapshot file must not be a symbolic link: ${safePath}`);
  }
  if (!st.isFile()) {
    throw new Error(`snapshot file is not a regular file: ${safePath}`);
  }
  if (!Number.isSafeInteger(st.size) || st.size < 0 || Object.is(st.size, -0)) {
    throw new Error(`snapshot file has invalid file size (${st.size} bytes)`);
  }
  if (st.size > MAX_SNAPSHOT_FILE_BYTES) {
    throw new Error(
      `snapshot file exceeds maximum allowed size (${st.size} bytes > ${MAX_SNAPSHOT_FILE_BYTES} bytes)`
    );
  }
  const text = await readRegularFileUtf8NoFollow(
    resolvedPath,
    MAX_SNAPSHOT_FILE_BYTES,
    'snapshot file',
    openFn
  );
  if (hasLoneSurrogate(text) || hasJsonEscapedLoneSurrogate(text)) {
    throw new Error('snapshot file contains lone UTF-16 surrogates');
  }
  return text;
}

export function createSplitSnapshotWriter(
  dir: string = DEFAULT_SNAPSHOT_DIR,
  deps?: SplitSnapshotWriterDeps
): SplitSnapshotWriter {
  const safeDir = validateSafePathArg(dir, '--snapshot-dir');
  const resolvedDir = path.resolve(safeDir);
  let mkdirFn = mkdir;
  let writeFileFn = writeFile;
  let openFn = open;
  let lstatFn = lstat;
  let realpathFn = realpath;
  if (deps !== undefined) {
    if (!isPlainEnvelope(deps)) {
      throw new Error('createSplitSnapshotWriter deps must be a plain object');
    }
    const unsafeDepsKey = hasUnsafeOwnKey(deps);
    if (unsafeDepsKey === OWN_PROP_THREW || unsafeDepsKey) {
      throw new Error('createSplitSnapshotWriter deps contains an unsafe property key');
    }
    mkdirFn = readOptionalDep<typeof mkdir>(deps, 'mkdirFn', 'createSplitSnapshotWriter') ?? mkdir;
    writeFileFn =
      readOptionalDep<typeof writeFile>(deps, 'writeFileFn', 'createSplitSnapshotWriter') ??
      writeFile;
    openFn = readOptionalDep<typeof open>(deps, 'openFn', 'createSplitSnapshotWriter') ?? open;
    lstatFn = readOptionalDep<typeof lstat>(deps, 'lstatFn', 'createSplitSnapshotWriter') ?? lstat;
    realpathFn =
      readOptionalDep<typeof realpath>(deps, 'realpathFn', 'createSplitSnapshotWriter') ?? realpath;
  }

  return async snapshot => {
    if (!isPlainRecord(snapshot)) {
      throw new Error('snapshot must be a plain object');
    }
    try {
      Reflect.ownKeys(snapshot);
    } catch {
      throw new Error('snapshot must be a plain object');
    }
    const unsafeKey = hasUnsafeOwnKey(snapshot);
    if (unsafeKey === OWN_PROP_THREW || unsafeKey) {
      throw new Error('snapshot contains an unsafe property key');
    }
    const rawCreatedAt = readOwnPropStrict(snapshot, 'createdAt');
    if (rawCreatedAt === OWN_PROP_THREW) {
      throw new Error('snapshot createdAt is unreadable');
    }
    const createdAt = validateSnapshotCreatedAt(rawCreatedAt, 'snapshot');
    const fileName = `split-listings-${createdAt.replace(/[:.]/g, '-')}.json`;
    if (
      !fileName ||
      path.basename(fileName) !== fileName ||
      /[\\/]/.test(fileName) ||
      fileName.includes('..') ||
      /\p{Cc}/u.test(fileName) ||
      hasLoneSurrogate(fileName)
    ) {
      throw new Error('snapshot createdAt produces an invalid filename');
    }
    const file = path.resolve(resolvedDir, fileName);
    const rel = path.relative(resolvedDir, file);
    if (
      !rel ||
      rel === '.' ||
      rel === '..' ||
      rel !== fileName ||
      rel.startsWith(`..${path.sep}`) ||
      rel.includes(path.sep) ||
      rel.includes('/') ||
      rel.includes('\\') ||
      path.isAbsolute(rel) ||
      path.dirname(file) !== resolvedDir
    ) {
      throw new Error('snapshot path escapes the snapshot directory');
    }
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(snapshot, null, 2);
    } catch (err) {
      throw new Error(`snapshot could not be serialized: ${safeErrorMessage(err)}`);
    }
    if (typeof serialized !== 'string') {
      throw new Error('snapshot could not be serialized');
    }
    const text = `${serialized}\n`;
    const byteLength = Buffer.byteLength(text, 'utf8');
    if (byteLength > MAX_SNAPSHOT_FILE_BYTES) {
      throw new Error(
        `snapshot exceeds maximum allowed size (${byteLength} bytes > ${MAX_SNAPSHOT_FILE_BYTES} bytes)`
      );
    }
    if (hasLoneSurrogate(text) || hasJsonEscapedLoneSurrogate(text)) {
      throw new Error('snapshot contains lone UTF-16 surrogates');
    }
    // Verify the serialized snapshot round-trips through the strict parser before writing to disk.
    parseSplitSnapshot(JSON.parse(text));
    await assertNoSymlinkPath(resolvedDir, lstatFn, realpathFn, 'snapshot directory');
    await mkdirFn(resolvedDir, { recursive: true, mode: 0o700 });
    await assertNoSymlinkPath(resolvedDir, lstatFn, realpathFn, 'snapshot directory');
    const dirStat = await lstatFn(resolvedDir);
    const allowedRootSymlink =
      dirStat.isSymbolicLink() && (await isAllowedSystemRootSymlink(resolvedDir, 0, realpathFn));
    if (!allowedRootSymlink && (dirStat.isSymbolicLink() || !dirStat.isDirectory())) {
      throw new Error('snapshot directory must be a real directory, not a symbolic link');
    }
    const realDir = await realpathFn(resolvedDir);
    const resolvedRealFile = path.resolve(realDir, fileName);
    if (
      path.dirname(resolvedRealFile) !== realDir ||
      path.basename(resolvedRealFile) !== fileName
    ) {
      throw new Error(`snapshot path escapes the snapshot directory: ${fileName}`);
    }
    let existingStat: Awaited<ReturnType<typeof lstat>> | null = null;
    try {
      existingStat = await lstatFn(file);
    } catch (err) {
      if (!isErrnoCode(err, 'ENOENT')) {
        throw err;
      }
    }
    if (existingStat !== null && existingStat.isSymbolicLink()) {
      throw new Error(`snapshot ${file} must not be a symbolic link`);
    }
    await writeFileFn(file, text, { flag: 'wx', mode: 0o600, encoding: 'utf8' });
    const fileStat = await lstatFn(file);
    if (fileStat.isSymbolicLink()) {
      throw new Error(`snapshot ${file} must not be a symbolic link`);
    }
    if (!fileStat.isFile()) {
      throw new Error(`snapshot ${file} is not a regular file`);
    }
    const realFile = await realpathFn(file);
    if (path.dirname(realFile) !== realDir || path.basename(realFile) !== fileName) {
      throw new Error(`snapshot path escapes the snapshot directory: ${fileName}`);
    }
    const back = await readRegularFileUtf8NoFollow(
      file,
      MAX_SNAPSHOT_FILE_BYTES,
      'snapshot',
      openFn
    );
    if (back !== text) throw new Error(`snapshot ${file} does not read back as written`);
    return file;
  };
}

function readStrictSnapshotArray(
  value: unknown,
  name: string,
  maxLen: number,
  fail: (why: string) => never
): unknown[] {
  if (!safeIsArray(value)) return fail(name);
  let len: unknown;
  try {
    len = value.length;
  } catch {
    return fail(`${name} length is unreadable`);
  }
  if (typeof len !== 'number' || Object.is(len, -0) || !Number.isSafeInteger(len) || len < 0) {
    return fail(`${name} has an invalid length`);
  }
  if (len > maxLen) {
    return fail(`${name} exceeds maximum length (${maxLen})`);
  }
  const out: unknown[] = [];
  for (let i = 0; i < len; i += 1) {
    const indexKey = String(i);
    const present = hasOwnStrict(value, indexKey);
    if (present === OWN_PROP_THREW) return fail(`${name} entry ${i} is unreadable`);
    if (!present) return fail(`${name} has a sparse hole at index ${i}`);
    const item = readOwnPropStrict(value, indexKey);
    if (item === OWN_PROP_THREW) return fail(`${name} entry ${i} is unreadable`);
    out.push(item);
  }
  return out;
}

function hasUnsafePrototypeKey(record: Record<string, unknown>): boolean {
  for (const key of UNSAFE_JSONB_KEYS) {
    if (hasOwnStrict(record, key) !== false) return true;
  }
  return false;
}

export function parseSplitSnapshot(raw: unknown): SplitSnapshot {
  const fail = (why: string): never => {
    throw new Error(`not a split snapshot: ${why}`);
  };
  if (!isPlainRecord(raw)) return fail('not an object');
  if (hasUnsafePrototypeKey(raw)) return fail('unsafe prototype key');
  const version = readOwnPropStrict(raw, 'version');
  if (version !== 1) return fail('version is not 1');
  const createdAtRaw = readOwnPropStrict(raw, 'createdAt');
  if (
    createdAtRaw === OWN_PROP_THREW ||
    typeof createdAtRaw !== 'string' ||
    !createdAtRaw.trim() ||
    createdAtRaw !== createdAtRaw.trim() ||
    createdAtRaw.length > MAX_SNAPSHOT_CREATED_AT_LENGTH ||
    /[\p{Cc}\p{Cf}]/u.test(createdAtRaw) ||
    hasLoneSurrogate(createdAtRaw) ||
    /[\\/]/.test(createdAtRaw) ||
    createdAtRaw.includes('..')
  ) {
    return fail('createdAt');
  }
  const rawMoves = readOwnPropStrict(raw, 'moves');
  if (rawMoves === OWN_PROP_THREW) return fail('moves');
  const safeMoves = readStrictSnapshotArray(rawMoves, 'moves', MAX_SNAPSHOT_ENTRIES, fail);
  const str = (v: unknown, name: string): string => {
    if (
      v === OWN_PROP_THREW ||
      typeof v !== 'string' ||
      !v.trim() ||
      v.length > MAX_SNAPSHOT_STRING_LENGTH ||
      /[\p{Cc}\p{Cf}]/u.test(v) ||
      hasLoneSurrogate(v)
    ) {
      return fail(`${name} is not a valid string`);
    }
    return v;
  };
  const orNull = (v: unknown, name: string): string | null => (v === null ? null : str(v, name));
  const moves: SplitSnapshotMove[] = safeMoves.map((m, i) => {
    if (!isPlainRecord(m)) return fail(`move ${i}`);
    if (hasUnsafePrototypeKey(m)) return fail(`move ${i} has unsafe prototype key`);
    return {
      listing_id: str(readOwnPropStrict(m, 'listing_id'), 'listing_id'),
      variant_source: orNull(readOwnPropStrict(m, 'variant_source'), 'variant_source'),
      from_cluster_id: str(readOwnPropStrict(m, 'from_cluster_id'), 'from_cluster_id'),
      from_item_id: orNull(readOwnPropStrict(m, 'from_item_id'), 'from_item_id'),
      from_key: str(readOwnPropStrict(m, 'from_key'), 'from_key'),
      to_cluster_id: str(readOwnPropStrict(m, 'to_cluster_id'), 'to_cluster_id'),
      to_item_id: orNull(readOwnPropStrict(m, 'to_item_id'), 'to_item_id'),
      to_key: str(readOwnPropStrict(m, 'to_key'), 'to_key'),
    };
  });
  let created: SplitSnapshotCreated[] | undefined;
  const rawCreated = readOwnPropStrict(raw, 'created_masters');
  if (rawCreated === OWN_PROP_THREW) return fail('created_masters');
  if (rawCreated !== undefined) {
    const safeCreated = readStrictSnapshotArray(
      rawCreated,
      'created_masters',
      MAX_SNAPSHOT_ENTRIES,
      fail
    );
    created = safeCreated.map((c, i) => {
      if (!isPlainRecord(c)) return fail(`created master ${i}`);
      if (hasUnsafePrototypeKey(c)) return fail(`created master ${i} has unsafe prototype key`);
      const itemExisted = readOwnPropStrict(c, 'item_existed');
      if (typeof itemExisted !== 'boolean') return fail('item_existed is not a boolean');
      return {
        id: str(readOwnPropStrict(c, 'id'), 'created id'),
        model_key: str(readOwnPropStrict(c, 'model_key'), 'created model_key'),
        slug: str(readOwnPropStrict(c, 'slug'), 'created slug'),
        name: str(readOwnPropStrict(c, 'name'), 'created name'),
        item_key: str(readOwnPropStrict(c, 'item_key'), 'created item_key'),
        item_id: orNull(readOwnPropStrict(c, 'item_id'), 'created item_id'),
        item_existed: itemExisted,
      };
    });
  }
  return {
    version: 1,
    createdAt: createdAtRaw,
    moves,
    ...(created && created.length > 0 ? { created_masters: created } : {}),
  };
}

/** The reverse of a snapshot as text: which listing goes back to which master. Writes nothing. */
export function formatSplitRevert(snapshot: SplitSnapshot): string {
  const lines = [
    `revert of ${printable(snapshot.createdAt)}: ${snapshot.moves.length} listing(s) would go back (nothing written); refresh the stats of every master and Item named here afterwards`,
  ];
  for (const m of snapshot.moves) {
    lines.push(
      `  ${printable(m.listing_id)}: ${printable(m.to_key)} (${printable(m.to_cluster_id)}) -> ${printable(m.from_key)} (${printable(m.from_cluster_id)}, item ${m.from_item_id !== null ? printable(m.from_item_id) : 'none'}, variant_source ${m.variant_source !== null ? printable(m.variant_source) : 'null'})`
    );
  }
  for (const c of snapshot.created_masters ?? []) {
    lines.push(
      `  created by this run: draft master ${printable(c.model_key)} (${printable(c.id)}, slug ${printable(c.slug)}): after the listings above are back, delete it only if it holds no listing; ${
        c.item_existed
          ? `its Item ${printable(c.item_key)} existed before: keep it`
          : `its Item ${printable(c.item_key)} was created with it: delete the Item only if no other master uses it`
      }`
    );
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------------------------------ */
/* Run                                                                                        */
/* ------------------------------------------------------------------------------------------ */

export interface SplitResult {
  readonly dryRun: boolean;
  readonly plan: SplitPlan;
  readonly written: number;
  readonly snapshotPath?: string;
  /** The draft masters created (with the Item the trigger gave each). */
  readonly createdMasters?: readonly SplitMaster[];
}

export interface SplitDeps extends SplitPlanDeps {
  readonly writeSnapshot?: SplitSnapshotWriter;
  /** Told the plan and the snapshot path before the first write. */
  readonly announce?: (line: string) => void;
}

export async function runSplit(
  store: SplitStore,
  keyOf: KeyOfTitle,
  args: SplitArgs,
  deps: SplitDeps = {}
): Promise<SplitResult> {
  if (!isPlainRecord(args)) {
    throw new Error('runSplit requires a plain args object: nothing written');
  }
  try {
    Reflect.ownKeys(args);
  } catch {
    throw new Error('runSplit requires a plain args object: nothing written');
  }
  const unsafeArgsKey = hasUnsafeOwnKey(args);
  if (unsafeArgsKey === OWN_PROP_THREW || unsafeArgsKey) {
    throw new Error('runSplit args contains an unsafe property key: nothing written');
  }
  const rawRevert = readOwnPropStrict(args, 'revert');
  if (rawRevert === OWN_PROP_THREW) {
    throw new Error('runSplit received unreadable args.revert: nothing written');
  }
  if (rawRevert !== undefined) {
    throw new Error(
      'runSplit does not run --revert: read the snapshot with readSplitSnapshotFileBounded, parseSplitSnapshot, and formatSplitRevert instead (nothing written)'
    );
  }
  const rawFrom = readOwnPropStrict(args, 'from');
  const rawSuggest = readOwnPropStrict(args, 'suggest');
  const rawApply = readOwnPropStrict(args, 'apply');
  const rawAllowDraft = readOwnPropStrict(args, 'allowDraft');
  const rawCreateTargets = readOwnPropStrict(args, 'createTargets');
  const rawMoves = readOwnPropStrict(args, 'moves');
  const rawExpect = readOwnPropStrict(args, 'expect');
  const rawExpectCreates = readOwnPropStrict(args, 'expectCreates');
  if (
    rawFrom === OWN_PROP_THREW ||
    rawSuggest === OWN_PROP_THREW ||
    rawApply === OWN_PROP_THREW ||
    rawAllowDraft === OWN_PROP_THREW ||
    rawCreateTargets === OWN_PROP_THREW ||
    rawMoves === OWN_PROP_THREW ||
    rawExpect === OWN_PROP_THREW ||
    rawExpectCreates === OWN_PROP_THREW
  ) {
    throw new Error('runSplit received unreadable args properties: nothing written');
  }
  if (typeof rawFrom !== 'string') {
    throw new Error('runSplit requires args.from to be a string: nothing written');
  }
  if (typeof rawSuggest !== 'boolean') {
    throw new Error('runSplit requires args.suggest to be a boolean: nothing written');
  }
  if (typeof rawApply !== 'boolean') {
    throw new Error('runSplit requires args.apply to be a boolean: nothing written');
  }
  if (rawAllowDraft !== undefined && typeof rawAllowDraft !== 'boolean') {
    throw new Error('runSplit requires args.allowDraft to be a boolean: nothing written');
  }
  if (rawCreateTargets !== undefined && typeof rawCreateTargets !== 'boolean') {
    throw new Error('runSplit requires args.createTargets to be a boolean: nothing written');
  }
  if (rawMoves !== undefined && !safeIsArray(rawMoves)) {
    throw new Error('runSplit requires args.moves to be an array: nothing written');
  }
  if (rawExpect !== undefined) {
    if (
      typeof rawExpect !== 'number' ||
      Object.is(rawExpect, -0) ||
      !Number.isSafeInteger(rawExpect) ||
      rawExpect < 0
    ) {
      throw new Error(
        `--expect needs a whole number, got ${formatUnexpectedValue(rawExpect)}: nothing written`
      );
    }
  }
  if (rawExpectCreates !== undefined) {
    if (
      typeof rawExpectCreates !== 'number' ||
      Object.is(rawExpectCreates, -0) ||
      !Number.isSafeInteger(rawExpectCreates) ||
      rawExpectCreates < 0
    ) {
      throw new Error(
        `--expect-creates needs a whole number, got ${formatUnexpectedValue(rawExpectCreates)}: nothing written`
      );
    }
  }
  if (rawSuggest && (rawApply || rawExpect !== undefined || rawExpectCreates !== undefined)) {
    throw new Error(
      'runSplit --suggest only prints a plan: it takes no apply, expect, or expectCreates (nothing written)'
    );
  }
  if (rawCreateTargets === true && (rawSuggest || rawMoves === undefined)) {
    throw new Error('runSplit createTargets goes with moves (not suggest): nothing written');
  }
  if ((rawMoves === undefined) === !rawSuggest) {
    throw new Error('runSplit requires exactly one of moves or suggest: nothing written');
  }
  const safeArgs: SplitArgs = {
    from: rawFrom,
    ...(rawMoves !== undefined ? { moves: rawMoves as readonly SplitMove[] } : {}),
    suggest: rawSuggest,
    ...(rawAllowDraft === true ? { allowDraft: true } : {}),
    ...(rawCreateTargets === true ? { createTargets: true } : {}),
    apply: rawApply,
    ...(rawExpect !== undefined ? { expect: rawExpect } : {}),
    ...(rawExpectCreates !== undefined ? { expectCreates: rawExpectCreates } : {}),
  };
  const plan = await planSplit(store, keyOf, safeArgs, deps);
  if (rawSuggest || !rawApply) {
    if (rawExpect !== undefined && rawExpect !== plan.moves.length) {
      throw new Error(
        `--expect ${rawExpect} does not match the plan (${plan.moves.length} move(s)): nothing written`
      );
    }
    if (rawExpectCreates !== undefined && rawExpectCreates !== plan.creates.length) {
      throw new Error(
        `--expect-creates ${rawExpectCreates} does not match the plan (${plan.creates.length} create(s)): nothing written`
      );
    }
    return { dryRun: true, plan, written: 0 };
  }
  if (rawExpect === undefined) {
    throw new Error('apply needs expect (the number of listings the plan moves): nothing written');
  }
  deps.announce?.(formatSplitPlan(plan));
  if (rawExpect !== plan.moves.length) {
    throw new Error(
      `--expect ${rawExpect} does not match the plan (${plan.moves.length} move(s)): nothing written`
    );
  }
  if (rawExpectCreates !== undefined && rawExpectCreates !== plan.creates.length) {
    throw new Error(
      `--expect-creates ${rawExpectCreates} does not match the plan (${plan.creates.length} create(s)): nothing written`
    );
  }
  if (plan.blocked.length > 0) {
    throw new Error(
      `${plan.blocked.length} listing(s) blocked, nothing written: ${plan.blocked
        .map(b => `${b.listingId} (${b.reason})`)
        .join('; ')}`
    );
  }
  let snapshotPath: string | undefined;
  if (plan.moves.length > 0) {
    if (!deps.writeSnapshot) throw new Error('apply needs a snapshot writer: nothing written');
    try {
      snapshotPath = await deps.writeSnapshot(buildSplitSnapshot(plan));
    } catch (err) {
      throw new Error(
        `snapshot could not be written, nothing changed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    logger.info('split.snapshot', `snapshot written: ${snapshotPath}`);
    deps.announce?.(`snapshot: ${snapshotPath}`);
  }
  // The draft masters first (their Items come from the trigger), then the moves.
  let written = 0;
  let failure: Error | undefined;
  const createdMasters: SplitMaster[] = [];
  const actual = new Map<string, SplitMaster>();
  for (const c of plan.creates) {
    try {
      const row = await store.createMaster({
        id: c.master.id,
        category_id: c.master.category_id,
        category_slug: c.categorySlug,
        entity_type: c.master.entity_type ?? 'product',
        seed: c.seed,
      });
      if (!isPlainRecord(row)) {
        throw new Error(
          `the created master ${c.master.model_key} came back as a malformed record (item none)`
        );
      }
      const rowId = readOwnPropStrict(row, 'id');
      const rowModelKey = readOwnPropStrict(row, 'model_key');
      const rowItemId = readOwnPropStrict(row, 'item_id');
      if (
        rowId === OWN_PROP_THREW ||
        rowModelKey === OWN_PROP_THREW ||
        rowItemId === OWN_PROP_THREW
      ) {
        throw new Error(
          `the created master ${c.master.model_key} came back as an unreadable record (item none)`
        );
      }
      const validId = typeof rowId === 'string' && rowId.trim().length > 0 && rowId === c.master.id;
      const validKey =
        typeof rowModelKey === 'string' &&
        rowModelKey.trim().length > 0 &&
        rowModelKey === c.master.model_key;
      const validItemId =
        typeof rowItemId === 'string' &&
        rowItemId.trim().length > 0 &&
        !/\p{Cc}/u.test(rowItemId) &&
        !hasLoneSurrogate(rowItemId);
      if (!validId || !validKey || !validItemId) {
        const gotKey = typeof rowModelKey === 'string' && rowModelKey ? rowModelKey : 'invalid';
        const gotId = typeof rowId === 'string' && rowId ? rowId : 'invalid';
        const gotItem = typeof rowItemId === 'string' && rowItemId.trim() ? rowItemId : 'none';
        throw new Error(
          `the created master ${c.master.model_key} came back as ${gotKey} (${gotId}, item ${gotItem})`
        );
      }
      const verifiedRow = row as unknown as SplitMaster;
      actual.set(c.master.id, verifiedRow);
      createdMasters.push(verifiedRow);
      logger.info(
        'split.created',
        `created draft master ${verifiedRow.model_key} (${verifiedRow.id})`
      );
    } catch (err) {
      failure = new Error(
        `create master ${c.master.model_key}: ${err instanceof Error ? err.message : String(err)} (created so far: ${createdMasters.map(m => m.model_key).join(', ') || 'none'}; no listing moved)`
      );
      break;
    }
  }
  // One write per target master, guarded by the old master.
  const groups = new Map<string, SplitListingPlan[]>();
  if (!failure) {
    for (const p of plan.moves) {
      groups.set(p.newMaster!.id, [...(groups.get(p.newMaster!.id) ?? []), p]);
    }
  }
  for (const group of groups.values()) {
    const target = actual.get(group[0]!.newMaster!.id) ?? group[0]!.newMaster!;
    if (
      typeof target.item_id !== 'string' ||
      !target.item_id.trim() ||
      /\p{Cc}/u.test(target.item_id) ||
      hasLoneSurrogate(target.item_id)
    ) {
      failure = new Error(
        `${plan.from.model_key} -> ${target.model_key} has no valid target item_id`
      );
      break;
    }
    try {
      const changed = await store.moveListings(
        group.map(p => p.listingId),
        plan.from.id,
        target.id,
        target.item_id
      );
      if (
        typeof changed !== 'number' ||
        Object.is(changed, -0) ||
        !Number.isSafeInteger(changed) ||
        changed < 0 ||
        changed > group.length
      ) {
        failure = new Error(
          `${plan.from.model_key} -> ${target.model_key} returned an invalid moved count (${formatUnexpectedValue(changed)}) for ${group.length} listing(s)`
        );
        break;
      }
      written += changed;
      if (changed !== group.length) {
        failure = new Error(
          `${plan.from.model_key} -> ${target.model_key} moved ${changed} of ${group.length} listing(s): the rows changed after the plan; re-run to re-plan`
        );
        break;
      }
      logger.info('split.moved', `${plan.from.model_key} -> ${target.model_key}: ${changed}`);
    } catch (err) {
      failure = err instanceof Error ? err : new Error(String(err));
      break;
    }
  }
  // Every touched master and Item is refreshed, also after a failure and also when nothing
  // moved (a re-run after a run that stopped midway repairs the stats this way).
  const refreshFailures: string[] = [];
  const toRefresh = new Map<string, SplitMaster>(
    [...plan.refresh.values()].map(m => [m.id, actual.get(m.id) ?? m] as const)
  );
  for (const [id, m] of toRefresh) {
    if (!actual.has(id) && plan.creates.some(c => c.master.id === id)) continue; // never created
    try {
      await store.refreshStats(m.id, m.item_id);
    } catch (err) {
      refreshFailures.push(`${m.model_key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const problems = [
    ...(failure
      ? [`${failure.message} (moved so far: ${written}; snapshot ${snapshotPath ?? 'none'})`]
      : []),
    ...(refreshFailures.length > 0
      ? [`stats refresh failed for ${refreshFailures.join('; ')}`]
      : []),
  ];
  if (problems.length > 0) throw new Error(problems.join(' | '));
  return {
    dryRun: false,
    plan,
    written,
    ...(snapshotPath ? { snapshotPath } : {}),
    ...(createdMasters.length > 0 ? { createdMasters } : {}),
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Supabase store                                                                             */
/* ------------------------------------------------------------------------------------------ */

const MASTER_COLUMNS = 'id, model_key, slug, status, item_id, category_id, entity_type';
const LISTING_COLUMNS =
  'id, title, platform, merchant_id, category_id, price_current, cluster_id, item_id, variant_source';

const OWN_PROP_THREW = Symbol('split-own-prop-threw');

function safeIsArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function hasOwnStrict(record: object, key: string): boolean | typeof OWN_PROP_THREW {
  try {
    return Object.hasOwn(record, key);
  } catch {
    return OWN_PROP_THREW;
  }
}

function readOwnPropStrict(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    const desc = Object.getOwnPropertyDescriptor(record, key);
    if (!desc) return OWN_PROP_THREW;
    if (
      (Object.prototype.hasOwnProperty.call(desc, 'get') ||
        Object.prototype.hasOwnProperty.call(desc, 'set')) &&
      typeof desc.get !== 'function'
    ) {
      return OWN_PROP_THREW;
    }
    return (record as Record<string, unknown>)[key];
  } catch {
    return OWN_PROP_THREW;
  }
}

function hasThrowingOwnProp(record: Record<string, unknown>): boolean {
  let keys: string[];
  try {
    keys = Object.getOwnPropertyNames(record);
  } catch {
    return true;
  }
  for (let i = 0; i < keys.length; i += 1) {
    if (readOwnPropStrict(record, keys[i]!) === OWN_PROP_THREW) {
      return true;
    }
  }
  return false;
}

function formatSplitDbError(rawError: unknown): string {
  if (rawError === OWN_PROP_THREW) {
    return 'PostgREST response error getter threw';
  }
  if (typeof rawError === 'string') {
    const clean = rawError
      .replace(/\p{Cc}+/gu, ' ')
      .trim()
      .slice(0, 500);
    return clean || 'no error detail returned by the API';
  }
  if (typeof rawError === 'object' && rawError !== null && !safeIsArray(rawError)) {
    try {
      const described = describeDbError(rawError as Parameters<typeof describeDbError>[0]);
      if (described !== 'no error detail returned by the API') {
        return described;
      }
      if (rawError instanceof Error && typeof rawError.message === 'string') {
        const clean = rawError.message
          .replace(/\p{Cc}+/gu, ' ')
          .trim()
          .slice(0, 500);
        if (clean) return clean;
      }
      return described;
    } catch {
      return 'no error detail returned by the API';
    }
  }
  return 'no error detail returned by the API';
}

type SplitPostgrestStatusResult =
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false; readonly problem: string };

function validateSplitPostgrestStatus(
  envelope: Record<string, unknown>,
  allowNoContent: boolean
): SplitPostgrestStatusResult {
  const hasStatus = hasOwnStrict(envelope, 'status');
  if (hasStatus === OWN_PROP_THREW) {
    return { ok: false, problem: 'PostgREST response status getter threw' };
  }
  if (!hasStatus) return { ok: true, status: undefined };
  const status = readOwnPropStrict(envelope, 'status');
  if (status === undefined) return { ok: true, status: undefined };
  if (status === OWN_PROP_THREW) {
    return { ok: false, problem: 'PostgREST response status getter threw' };
  }
  if (typeof status !== 'number' || !Number.isInteger(status) || Object.is(status, -0)) {
    const described = Object.is(status, -0)
      ? '-0'
      : typeof status === 'number'
        ? String(status)
        : typeof status;
    return { ok: false, problem: `PostgREST returned invalid HTTP status (${described})` };
  }
  if (status < 200 || status >= 300 || status === 205 || (status === 204 && !allowNoContent)) {
    return { ok: false, problem: `PostgREST returned HTTP status ${status}` };
  }
  return { ok: true, status };
}

function validateSplitPostgrestEnvelope(
  raw: unknown,
  action: string,
  options: { readonly allowNoContent: boolean }
): { readonly data: unknown; readonly status: number | undefined } {
  if (!isPlainRecord(raw)) {
    throw new Error(`${action}: PostgREST returned a malformed response envelope`);
  }
  const hasData = hasOwnStrict(raw, 'data');
  const hasError = hasOwnStrict(raw, 'error');
  if (hasData === OWN_PROP_THREW || hasError === OWN_PROP_THREW) {
    throw new Error(`${action}: PostgREST returned an unreadable response envelope`);
  }
  const rawError = hasError ? readOwnPropStrict(raw, 'error') : undefined;
  if (rawError !== null && rawError !== undefined) {
    throw new Error(`${action}: ${formatSplitDbError(rawError)}`);
  }
  const statusResult = validateSplitPostgrestStatus(raw, options.allowNoContent);
  if (!statusResult.ok) {
    throw new Error(`${action}: ${statusResult.problem}`);
  }
  if (!hasData && !hasError) {
    throw new Error(`${action}: PostgREST returned an empty response envelope`);
  }
  const data = hasData ? readOwnPropStrict(raw, 'data') : undefined;
  if (data === OWN_PROP_THREW) {
    throw new Error(`${action}: PostgREST response data getter threw`);
  }
  if (statusResult.status === 204 && data !== null && data !== undefined) {
    throw new Error(`${action}: PostgREST returned HTTP status 204 with unexpected data`);
  }
  if (!options.allowNoContent && (!hasData || data === undefined)) {
    throw new Error(`${action}: PostgREST returned a response without data`);
  }
  return { data: data ?? null, status: statusResult.status };
}

/**
 * Validates a PostgREST array-returning envelope (DOS/Rate#5191): fails closed on non-plain
 * envelopes, throwing getters, truthy/non-null errors, non-2xx/204/205/0/non-integer statuses,
 * non-array `data`, and malformed or throwing row elements.
 */
function readSplitPostgrestArrayResponse(raw: unknown, action: string): Record<string, unknown>[] {
  const { data } = validateSplitPostgrestEnvelope(raw, action, { allowNoContent: false });
  if (!safeIsArray(data)) {
    throw new Error(`${action}: PostgREST returned non-array data`);
  }
  let len: unknown;
  try {
    len = data.length;
  } catch {
    throw new Error(`${action}: PostgREST returned unreadable array data`);
  }
  if (typeof len !== 'number' || Object.is(len, -0) || !Number.isSafeInteger(len) || len < 0) {
    throw new Error(`${action}: PostgREST returned unreadable array data`);
  }
  if (len > MAX_POSTGREST_ROWS) {
    throw new Error(
      `${action}: PostgREST returned too many rows (${len} exceeds limit ${MAX_POSTGREST_ROWS})`
    );
  }
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < len; i += 1) {
    const indexKey = String(i);
    const present = hasOwnStrict(data, indexKey);
    if (present === OWN_PROP_THREW) {
      throw new Error(`${action}: PostgREST returned an unreadable row at index ${i}`);
    }
    if (!present) {
      throw new Error(`${action}: PostgREST returned a malformed row at index ${i}`);
    }
    const row = readOwnPropStrict(data, indexKey);
    if (row === OWN_PROP_THREW) {
      throw new Error(`${action}: PostgREST returned an unreadable row at index ${i}`);
    }
    if (!isPlainRecord(row)) {
      throw new Error(`${action}: PostgREST returned a malformed row at index ${i}`);
    }
    if (hasThrowingOwnProp(row)) {
      throw new Error(`${action}: PostgREST returned an unreadable row at index ${i}`);
    }
    rows.push(row);
  }
  return rows;
}

/**
 * Validates a void PostgREST RPC envelope (DOS/Rate#5191): allows 200/204 (and omitted status on
 * unit-test mocks) while failing closed on non-plain envelopes, throwing getters, errors, and
 * 0/1xx/205/3xx/4xx/5xx/malformed statuses.
 */
function assertSplitPostgrestRpcResponse(raw: unknown, action: string): void {
  validateSplitPostgrestEnvelope(raw, action, { allowNoContent: true });
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function createSupabaseSplitStore(supabase: RateSupabaseClient): SplitStore {
  return {
    async findMasterByKey(modelKey) {
      const raw = await supabase
        .from('master_products')
        .select(MASTER_COLUMNS)
        .eq('model_key', modelKey)
        .limit(2);
      const rows = readSplitPostgrestArrayResponse(
        raw,
        'read master_products'
      ) as unknown as SplitMaster[];
      if (rows.length > 1) throw new Error(`master_products has more than one row for ${modelKey}`);
      return rows[0] ?? null;
    },
    async listListingsByIds(ids) {
      const out: SplitListing[] = [];
      for (const part of chunks(ids, IN_CHUNK)) {
        const raw = await supabase.from('products').select(LISTING_COLUMNS).in('id', part);
        const rows = readSplitPostgrestArrayResponse(
          raw,
          'read products'
        ) as unknown as SplitListing[];
        out.push(...rows);
      }
      return out;
    },
    async listListings(masterId, limit) {
      if (
        typeof limit !== 'number' ||
        Object.is(limit, -0) ||
        !Number.isSafeInteger(limit) ||
        limit <= 0 ||
        limit >= MAX_POSTGREST_ROWS
      ) {
        throw new Error(`read products: invalid limit (${formatUnexpectedValue(limit)})`);
      }
      const raw = await supabase
        .from('products')
        .select(LISTING_COLUMNS)
        .eq('cluster_id', masterId)
        .order('id')
        .limit(limit + 1);
      return readSplitPostgrestArrayResponse(raw, 'read products') as unknown as SplitListing[];
    },
    async merchantNames(ids) {
      const out = new Map<string, string>();
      for (const part of chunks(ids, IN_CHUNK)) {
        const raw = await supabase.from('merchants').select('id, name').in('id', part);
        const rows = readSplitPostgrestArrayResponse(raw, 'read merchants');
        for (const row of rows) {
          const id = readOwnPropStrict(row, 'id');
          const name = readOwnPropStrict(row, 'name');
          if (typeof id === 'string' && typeof name === 'string') {
            out.set(id, name);
          }
        }
      }
      return out;
    },
    async moveListings(ids, fromMasterId, toMasterId, toItemId) {
      let changed = 0;
      const seenMovedIds = new Set<string>();
      for (const part of chunks(ids, IN_CHUNK)) {
        const raw = await supabase
          .from('products')
          .update({
            cluster_id: toMasterId,
            item_id: toItemId,
            updated_at: new Date().toISOString(),
          })
          .in('id', part)
          .eq('cluster_id', fromMasterId)
          .or('variant_source.is.null,variant_source.neq.manual')
          .select('id, cluster_id');
        let rows: Record<string, unknown>[];
        try {
          rows = readSplitPostgrestArrayResponse(raw, 'move listings');
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(
            `${msg}${changed > 0 ? ` (after ${changed} listing(s) of this group moved)` : ''}`
          );
        }
        // Only count rows with a unique string id belonging to this requested chunk whose
        // resulting cluster_id matches toMasterId (ignores duplicate, spoofed, or rewritten rows).
        const partIds = new Set(part);
        const landedIds = new Set<string>();
        for (const row of rows) {
          const rowId = readOwnPropStrict(row, 'id');
          const rowClusterId = readOwnPropStrict(row, 'cluster_id');
          if (
            typeof rowId !== 'string' ||
            rowId.length === 0 ||
            !partIds.has(rowId) ||
            seenMovedIds.has(rowId) ||
            rowClusterId !== toMasterId
          ) {
            continue;
          }
          landedIds.add(rowId);
          seenMovedIds.add(rowId);
        }
        const landed = landedIds.size;
        changed += landed;
        // A short chunk means a listing changed after the plan: stop, the caller reports it.
        if (landed !== part.length) return changed;
      }
      return changed;
    },
    async categorySlug(categoryId) {
      const raw = await supabase.from('categories').select('slug').eq('id', categoryId).limit(1);
      const rows = readSplitPostgrestArrayResponse(raw, 'read categories');
      const row = rows[0];
      if (!row) return null;
      const slug = readOwnPropStrict(row, 'slug');
      return typeof slug === 'string' ? slug : null;
    },
    async findItemByKey(itemKey) {
      const raw = await supabase
        .from('items')
        .select('id, item_key, slug, name, status, category_id, entity_type')
        .eq('item_key', itemKey)
        .limit(2);
      const rows = readSplitPostgrestArrayResponse(raw, 'read items') as unknown as SplitItem[];
      if (rows.length > 1) throw new Error(`items has more than one row for ${itemKey}`);
      return rows[0] ?? null;
    },
    async itemHasPublishedMaster(itemId) {
      const raw = await supabase
        .from('master_products')
        .select('id')
        .eq('item_id', itemId)
        .eq('status', 'published')
        .limit(1);
      const rows = readSplitPostgrestArrayResponse(raw, 'read master_products');
      return rows.length > 0;
    },
    async findMasterBySlug(slug) {
      const raw = await supabase
        .from('master_products')
        .select(MASTER_COLUMNS)
        .eq('slug', slug)
        .limit(2);
      const rows = readSplitPostgrestArrayResponse(
        raw,
        'read master_products'
      ) as unknown as SplitMaster[];
      return rows[0] ?? null;
    },
    async createMaster(row) {
      const { seed } = row;
      // The same row the crawler seeds (only the spec fields the category has), as a draft with
      // no description or images: publishing stays with the publish-on-content flow.
      const insert = applyCategorySpecTemplate(
        row.category_slug,
        {
          id: row.id,
          category_id: row.category_id,
          brand: seed.brand,
          model: seed.model,
          variant_name: seed.variant_name,
          model_key: seed.model_key,
          name: seed.name,
          slug: seed.slug,
          description: '',
          ram_gb: seed.ram_gb,
          storage_gb: seed.storage_gb,
          screen_size_inch: seed.screen_size_inch,
          battery_mah: seed.battery_mah,
          has_5g: seed.has_5g,
          specifications: seed.specifications,
          key_specs: seed.key_specs,
          entity_type: row.entity_type,
          images: [] as string[],
          thumbnail: null,
          colors: [] as string[],
          status: 'draft',
        },
        { forStorage: true }
      );
      const raw = await supabase.from('master_products').insert(insert).select(MASTER_COLUMNS);
      const rows = readSplitPostgrestArrayResponse(
        raw,
        'insert master_products'
      ) as unknown as SplitMaster[];
      if (rows.length !== 1) throw new Error(`insert master_products returned ${rows.length} rows`);
      return rows[0]!;
    },
    async refreshStats(masterId, itemId) {
      const market = await supabase.rpc('refresh_master_market_stats', { p_master_id: masterId });
      assertSplitPostgrestRpcResponse(market, 'refresh_master_market_stats');
      if (!itemId) return;
      const item = await supabase.rpc('refresh_item_stats', { p_item_id: itemId });
      assertSplitPostgrestRpcResponse(item, 'refresh_item_stats');
    },
  };
}

const str = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const cleaned = sanitizeUtf16(v)
    .replace(/\p{Cf}+/gu, '')
    .replace(/\p{Cc}+/gu, ' ')
    .trim();
  return cleaned ? cleaned : null;
};
const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;

function sanitizeJsonbValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (depth > MAX_JSONB_DEPTH) return undefined;
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined;
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === 'string') {
    return sanitizeUtf16(value).replace(/\p{Cc}+/gu, ' ');
  }
  if (safeIsArray(value)) {
    if (seen.has(value)) return undefined;
    let len: unknown;
    try {
      len = value.length;
    } catch {
      return undefined;
    }
    if (typeof len !== 'number' || Object.is(len, -0) || !Number.isSafeInteger(len) || len < 0) {
      return undefined;
    }
    const capped = Math.min(len, MAX_JSONB_ENTRIES);
    seen.add(value);
    const out: unknown[] = [];
    for (let i = 0; i < capped; i += 1) {
      const indexKey = String(i);
      if (hasOwnStrict(value, indexKey) !== true) continue;
      const item = readOwnPropStrict(value, indexKey);
      if (item === OWN_PROP_THREW) continue;
      const clean = sanitizeJsonbValue(item, depth + 1, seen);
      if (clean !== undefined) out.push(clean);
    }
    seen.delete(value);
    return out;
  }
  if (isPlainRecord(value)) {
    return sanitizeJsonbRecord(value, depth, seen);
  }
  return undefined;
}

function sanitizeJsonbRecord(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet<object>()
): Record<string, unknown> {
  if (depth > MAX_JSONB_DEPTH || !isPlainRecord(value) || seen.has(value)) {
    return {};
  }
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return {};
  }
  seen.add(value);
  const out: Record<string, unknown> = {};
  let added = 0;
  for (let i = 0; i < keys.length && added < MAX_JSONB_ENTRIES; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_JSONB_KEYS.has(key) || /\p{Cc}/u.test(key) || hasLoneSurrogate(key)) {
      continue;
    }
    const propVal = readOwnPropStrict(value, key);
    if (propVal === OWN_PROP_THREW) continue;
    const clean = sanitizeJsonbValue(propVal, depth + 1, seen);
    if (clean === undefined) continue;
    Object.defineProperty(out, key, {
      value: clean,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    added += 1;
  }
  seen.delete(value);
  return out;
}

/** The seed fields of a normalizer candidate (null when it has no key, name or slug). */
export function seedFromCandidate(candidate: unknown): SplitSeed | null {
  if (!isPlainRecord(candidate)) return null;
  const keyable = readOwnPropStrict(candidate, 'keyable');
  if (keyable === OWN_PROP_THREW || keyable === false) return null;
  const rawModelKey = readOwnPropStrict(candidate, 'model_key');
  const rawName = readOwnPropStrict(candidate, 'name');
  const rawSlug = readOwnPropStrict(candidate, 'slug');
  const rawBrand = readOwnPropStrict(candidate, 'brand');
  const rawModel = readOwnPropStrict(candidate, 'model');
  const rawVariantName = readOwnPropStrict(candidate, 'variant_name');
  const rawRamGb = readOwnPropStrict(candidate, 'ram_gb');
  const rawStorageGb = readOwnPropStrict(candidate, 'storage_gb');
  const rawScreenSize = readOwnPropStrict(candidate, 'screen_size_inch');
  const rawBattery = readOwnPropStrict(candidate, 'battery_mah');
  const rawHas5g = readOwnPropStrict(candidate, 'has_5g');
  const rawSpecs = readOwnPropStrict(candidate, 'specifications');
  const rawKeySpecs = readOwnPropStrict(candidate, 'key_specs');
  if (
    rawModelKey === OWN_PROP_THREW ||
    rawName === OWN_PROP_THREW ||
    rawSlug === OWN_PROP_THREW ||
    rawBrand === OWN_PROP_THREW ||
    rawModel === OWN_PROP_THREW ||
    rawVariantName === OWN_PROP_THREW ||
    rawRamGb === OWN_PROP_THREW ||
    rawStorageGb === OWN_PROP_THREW ||
    rawScreenSize === OWN_PROP_THREW ||
    rawBattery === OWN_PROP_THREW ||
    rawHas5g === OWN_PROP_THREW ||
    rawSpecs === OWN_PROP_THREW ||
    rawKeySpecs === OWN_PROP_THREW
  ) {
    return null;
  }
  const model_key = str(rawModelKey);
  const name = str(rawName);
  const slug = str(rawSlug);
  const brand = str(rawBrand);
  const model = str(rawModel);
  if (!model_key || !name || !slug || !brand || !model) return null;
  return {
    model_key,
    brand,
    model,
    variant_name: str(rawVariantName),
    name,
    slug,
    ram_gb: num(rawRamGb),
    storage_gb: num(rawStorageGb),
    screen_size_inch: num(rawScreenSize),
    battery_mah: num(rawBattery),
    has_5g: typeof rawHas5g === 'boolean' ? rawHas5g : null,
    specifications: sanitizeJsonbRecord(rawSpecs),
    key_specs: sanitizeJsonbRecord(rawKeySpecs),
  };
}

function validateSplitMovesArg(rawMoves: unknown): SplitMove[] {
  if (!safeIsArray(rawMoves)) {
    throw new Error('splitListings requires args.moves to be an array');
  }
  let len: unknown;
  try {
    len = rawMoves.length;
  } catch {
    throw new Error('splitListings received unreadable args.moves');
  }
  if (
    typeof len !== 'number' ||
    Object.is(len, -0) ||
    !Number.isSafeInteger(len) ||
    len < 0 ||
    len > MAX_LISTINGS
  ) {
    throw new Error(
      `splitListings args.moves length is invalid or exceeds limit (${MAX_LISTINGS})`
    );
  }
  if (len === 0) {
    throw new Error('splitListings args.moves needs at least one move');
  }
  const seen = new Set<string>();
  const validated: SplitMove[] = [];
  for (let i = 0; i < len; i += 1) {
    const indexKey = String(i);
    const present = hasOwnStrict(rawMoves, indexKey);
    if (present === OWN_PROP_THREW || !present) {
      throw new Error(`splitListings args.moves has a missing or unreadable entry at index ${i}`);
    }
    const entry = readOwnPropStrict(rawMoves, indexKey);
    if (entry === OWN_PROP_THREW || !isPlainRecord(entry)) {
      throw new Error(`splitListings args.moves[${i}] must be a plain object`);
    }
    const unsafeEntryKey = hasUnsafeOwnKey(entry);
    if (unsafeEntryKey === OWN_PROP_THREW || unsafeEntryKey) {
      throw new Error(`splitListings args.moves[${i}] contains an unsafe property key`);
    }
    const listingId = readOwnPropStrict(entry, 'listingId');
    const newKey = readOwnPropStrict(entry, 'newKey');
    if (
      listingId === OWN_PROP_THREW ||
      typeof listingId !== 'string' ||
      !ID_PATTERN.test(listingId)
    ) {
      throw new Error(`splitListings args.moves[${i}] has a malformed listingId`);
    }
    if (
      newKey === OWN_PROP_THREW ||
      typeof newKey !== 'string' ||
      newKey.length > MAX_KEY_LENGTH ||
      !MODEL_KEY_PATTERN.test(newKey)
    ) {
      throw new Error(`splitListings args.moves[${i}] has a malformed newKey`);
    }
    if (seen.has(listingId)) {
      throw new Error(`splitListings args.moves names listing ${listingId} twice`);
    }
    seen.add(listingId);
    validated.push({ listingId, newKey });
  }
  return validated;
}

/** The job against the database the environment names, keyed by today's normalizer. */
export async function splitListings(args: SplitArgs): Promise<SplitResult> {
  if (!isPlainRecord(args)) {
    throw new Error('splitListings requires a plain args object');
  }
  try {
    Reflect.ownKeys(args);
  } catch {
    throw new Error('splitListings requires a plain args object');
  }
  const unsafeArgsKey = hasUnsafeOwnKey(args);
  if (unsafeArgsKey === OWN_PROP_THREW || unsafeArgsKey) {
    throw new Error('splitListings args contains an unsafe property key');
  }
  const rawRevert = readOwnPropStrict(args, 'revert');
  if (rawRevert === OWN_PROP_THREW) {
    throw new Error('splitListings received unreadable args.revert');
  }
  if (rawRevert !== undefined) {
    throw new Error(
      'splitListings does not run --revert: read the snapshot with readSplitSnapshotFileBounded, parseSplitSnapshot, and formatSplitRevert instead (nothing written)'
    );
  }
  const rawFrom = readOwnPropStrict(args, 'from');
  if (
    rawFrom === OWN_PROP_THREW ||
    typeof rawFrom !== 'string' ||
    rawFrom.length > MAX_KEY_LENGTH ||
    !MODEL_KEY_PATTERN.test(rawFrom)
  ) {
    throw new Error('splitListings requires a valid args.from model_key');
  }
  const rawSuggest = readOwnPropStrict(args, 'suggest');
  if (rawSuggest === OWN_PROP_THREW || typeof rawSuggest !== 'boolean') {
    throw new Error('splitListings requires args.suggest to be a boolean');
  }
  const rawApply = readOwnPropStrict(args, 'apply');
  if (rawApply === OWN_PROP_THREW || typeof rawApply !== 'boolean') {
    throw new Error('splitListings requires args.apply to be a boolean');
  }
  const rawAllowDraft = readOwnPropStrict(args, 'allowDraft');
  if (
    rawAllowDraft === OWN_PROP_THREW ||
    (rawAllowDraft !== undefined && typeof rawAllowDraft !== 'boolean')
  ) {
    throw new Error('splitListings requires args.allowDraft to be a boolean');
  }
  const rawCreateTargets = readOwnPropStrict(args, 'createTargets');
  if (
    rawCreateTargets === OWN_PROP_THREW ||
    (rawCreateTargets !== undefined && typeof rawCreateTargets !== 'boolean')
  ) {
    throw new Error('splitListings requires args.createTargets to be a boolean');
  }
  const rawExpect = readOwnPropStrict(args, 'expect');
  if (rawExpect === OWN_PROP_THREW) {
    throw new Error('splitListings received unreadable args.expect');
  }
  if (
    rawExpect !== undefined &&
    (typeof rawExpect !== 'number' ||
      Object.is(rawExpect, -0) ||
      !Number.isSafeInteger(rawExpect) ||
      rawExpect < 0)
  ) {
    throw new Error('splitListings requires args.expect to be a non-negative safe integer');
  }
  const rawExpectCreates = readOwnPropStrict(args, 'expectCreates');
  if (rawExpectCreates === OWN_PROP_THREW) {
    throw new Error('splitListings received unreadable args.expectCreates');
  }
  if (
    rawExpectCreates !== undefined &&
    (typeof rawExpectCreates !== 'number' ||
      Object.is(rawExpectCreates, -0) ||
      !Number.isSafeInteger(rawExpectCreates) ||
      rawExpectCreates < 0)
  ) {
    throw new Error('splitListings requires args.expectCreates to be a non-negative safe integer');
  }
  const rawSnapshotDir = readOwnPropStrict(args, 'snapshotDir');
  if (rawSnapshotDir === OWN_PROP_THREW) {
    throw new Error('splitListings received unreadable args.snapshotDir');
  }
  const safeSnapshotDir =
    rawSnapshotDir !== undefined
      ? validateSafePathArg(rawSnapshotDir, '--snapshot-dir')
      : DEFAULT_SNAPSHOT_DIR;
  const rawMoves = readOwnPropStrict(args, 'moves');
  if (rawMoves === OWN_PROP_THREW) {
    throw new Error('splitListings received unreadable args.moves');
  }
  const validatedMoves = rawMoves !== undefined ? validateSplitMovesArg(rawMoves) : undefined;
  if (
    rawSuggest &&
    (rawApply ||
      rawExpect !== undefined ||
      rawExpectCreates !== undefined ||
      rawSnapshotDir !== undefined)
  ) {
    throw new Error(
      'splitListings --suggest only prints a plan: it takes no apply, expect, expectCreates, or snapshotDir (nothing written)'
    );
  }
  if (rawCreateTargets === true && (rawSuggest || validatedMoves === undefined)) {
    throw new Error(
      'splitListings args.createTargets goes with args.moves (not suggest): nothing written'
    );
  }
  if ((validatedMoves === undefined) === !rawSuggest) {
    throw new Error(
      'splitListings requires exactly one of args.moves or args.suggest: nothing written'
    );
  }
  if (rawApply && rawExpect === undefined) {
    throw new Error(
      'splitListings apply needs expect (the number of listings the plan moves): nothing written'
    );
  }
  if (!rawApply && rawExpect !== undefined) {
    throw new Error('splitListings args.expect only goes with args.apply: nothing written');
  }
  if (!rawApply && rawExpectCreates !== undefined) {
    throw new Error('splitListings args.expectCreates only goes with args.apply: nothing written');
  }
  if (!rawApply && rawSnapshotDir !== undefined) {
    throw new Error('splitListings args.snapshotDir only goes with args.apply: nothing written');
  }
  const safeArgs: SplitArgs = {
    from: rawFrom,
    ...(validatedMoves !== undefined ? { moves: validatedMoves } : {}),
    suggest: rawSuggest,
    ...(rawAllowDraft === true ? { allowDraft: true } : {}),
    ...(rawCreateTargets === true ? { createTargets: true } : {}),
    apply: rawApply,
    ...(rawExpect !== undefined ? { expect: rawExpect } : {}),
    ...(rawExpectCreates !== undefined ? { expectCreates: rawExpectCreates } : {}),
    ...(rawSnapshotDir !== undefined ? { snapshotDir: safeSnapshotDir } : {}),
  };
  const writeSnapshot = createSplitSnapshotWriter(safeSnapshotDir);
  const store = createSupabaseSplitStore(await createRateSupabaseClientFromEnv());
  const normalizer = new ProductNormalizer();
  return runSplit(store, title => normalizedKeyOf(normalizer, title), safeArgs, {
    seedOf: (title, categorySlug) =>
      seedFromCandidate(normalizedCandidateOf(normalizer, title, categorySlug)),
    writeSnapshot,
    announce: line => process.stdout.write(`${line}\n`),
  });
}

function readEntryArgv1(argv: unknown): string | null {
  if (!safeIsArray(argv)) return null;
  try {
    if (!Object.prototype.hasOwnProperty.call(argv, 1)) return null;
    const desc = Object.getOwnPropertyDescriptor(argv, 1);
    if (!desc) return null;
    if (
      (Object.prototype.hasOwnProperty.call(desc, 'get') ||
        Object.prototype.hasOwnProperty.call(desc, 'set')) &&
      typeof desc.get !== 'function'
    ) {
      return null;
    }
    const value = (argv as unknown[])[1];
    if (
      typeof value !== 'string' ||
      value.length === 0 ||
      value.length > MAX_PATH_ARG_LENGTH ||
      /\p{Cc}/u.test(value) ||
      hasLoneSurrogate(value)
    ) {
      return null;
    }
    return value;
  } catch {
    return null;
  }
}

export function isDirectExecution(...args: [argv?: unknown, moduleUrl?: unknown]): boolean {
  const argv =
    args.length >= 1 ? args[0] : typeof process !== 'undefined' ? process.argv : undefined;
  const moduleUrl = args.length >= 2 ? args[1] : import.meta.url;
  const entryArg = readEntryArgv1(argv);
  if (entryArg === null) return false;
  if (
    typeof moduleUrl !== 'string' ||
    !moduleUrl.startsWith('file://') ||
    moduleUrl.length > MAX_MODULE_URL_LENGTH ||
    /\p{Cc}/u.test(moduleUrl) ||
    hasLoneSurrogate(moduleUrl)
  ) {
    return false;
  }
  try {
    const resolved = path.resolve(entryArg);
    const realEntry = realpathSync(resolved);
    const realModule = realpathSync(fileURLToPath(moduleUrl));
    return realEntry === realModule;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  (async () => {
    dotenv.config({ quiet: true });
    dotenv.config({ path: '../../.env', quiet: true });
    const rawArgv = typeof process !== 'undefined' && safeIsArray(process.argv) ? process.argv : [];
    const args = parseSplitArgs(rawArgv.slice(2));
    if (args.revert) {
      const rawText = await readSplitSnapshotFileBounded(args.revert);
      const snapshot = parseSplitSnapshot(JSON.parse(rawText));
      process.stdout.write(`${formatSplitRevert(snapshot)}\n`);
      return;
    }
    const result = await splitListings(args);
    if (result.dryRun) {
      process.stdout.write(`${formatSplitPlan(result.plan)}\n`);
      if (args.suggest) {
        process.stdout.write(
          result.plan.moves.length > 0
            ? `--moves ${formatSuggestedMoves(result.plan)}\n`
            : 'no listing can move to an existing master\n'
        );
      } else {
        process.stdout.write(
          result.plan.blocked.length > 0
            ? `dry run: nothing written; ${result.plan.blocked.length} listing(s) are blocked: fix them before an apply\n`
            : `dry run: nothing written; to apply: --apply --expect ${result.plan.moves.length}${
                args.createTargets || result.plan.creates.length > 0
                  ? ` --expect-creates ${result.plan.creates.length}`
                  : ''
              }\n`
        );
      }
    } else {
      process.stdout.write(
        `applied: ${result.written} listing(s) moved${
          result.createdMasters ? `, ${result.createdMasters.length} draft master(s) created` : ''
        }\n`
      );
    }
  })().catch((err: unknown) => {
    logger.error('split.fatal', `Split run failed: ${safeErrorMessage(err)}`);
    process.exit(1);
  });
}
