#!/usr/bin/env node
// Deterministic zero-LLM CLI that fetches GET /api/v1/rate/ai-digest?format=shorts,
// validates the live AiDailyShortsPack contract (5-star ratings only, ASCII '-'
// hyphens only, safe canonical Rate URLs, no prototype-pollution keys), and
// outputs ready-to-publish Markdown or normalized JSON (DOS/Rate#7151).
//
//   node scripts/ops/daily-shorts.mjs [--base-url https://rate.vn]
//     [--locale vi|en] [--category <slug>] [--limit 1..20]
//     [--min-scripts 0..20] [--out-format md|json] [--timeout 20]
//     [--out <path>] [--out-md <path>] [--out-json <path>] [--dry-run]
//
// Safety:
// - Read-only plain GET request only, redirect: 'manual', credentials omitted.
// - Rejects non-200 responses, redirects, non-JSON content types, oversized
//   bodies, unsafe prototype keys, /10 or 'thang 10' rating copy, and Unicode
//   en/em-dashes.
// - Optional --out, --out-md, and --out-json reject path traversal, absolute
//   paths outside cwd, and symlinks escaping cwd. --out cannot be combined
//   with --out-md or --out-json, and --out-md and --out-json must resolve to
//   distinct paths.
//
// Exit codes:
// - 0 on success (including --dry-run).
// - 1 on fetch, HTTP, redirect, JSON, validation, or file write error.
// - 2 on invalid CLI arguments.

import {
  constants as fsConstants,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { isMain } from './lib.mjs';
import { isJsonContentType } from './verify-live.mjs';
import {
  normalizeTimeoutMs,
  parseBaseUrl,
  parseBoundedInt,
} from './warm-sitemap.mjs';

export const DEFAULT_BASE_URL = 'https://rate.vn';
export const DEFAULT_LOCALE = 'vi';
export const ALLOWED_LOCALES = Object.freeze(['vi', 'en']);
export const DEFAULT_OUT_FORMAT = 'md';
export const ALLOWED_OUT_FORMATS = Object.freeze(['md', 'json']);
export const DEFAULT_TIMEOUT_S = 20;
export const MAX_TIMEOUT_S = 120;
export const MIN_LIMIT = 1;
export const MAX_LIMIT = 20;
export const DEFAULT_MIN_SCRIPTS = 0;
export const MIN_MIN_SCRIPTS = 0;
export const MAX_MIN_SCRIPTS = MAX_LIMIT;
export const MIN_DURATION_SEC = 30;
export const MAX_DURATION_SEC = 45;
export const MAX_CATEGORY_LENGTH = 64;
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const ALLOWED_VERDICT_TYPES = Object.freeze([
  'real_deal',
  'fake_sale_alert',
  'price_check',
]);

const API_PATH = '/api/v1/rate/ai-digest';
const CANONICAL_RATE_ORIGIN = 'https://rate.vn';
const USER_AGENT = 'rate-daily-shorts (+https://github.com/DOS/Rate)';
const ALLOWED_LOCALE_SET = new Set(ALLOWED_LOCALES);
const ALLOWED_OUT_FORMAT_SET = new Set(ALLOWED_OUT_FORMATS);
const ALLOWED_VERDICT_TYPE_SET = new Set(ALLOWED_VERDICT_TYPES);
const CATEGORY_SLUG_RE = /^[a-z0-9-]+$/;
const LABELED_RATING_OUT_OF_10_RE =
  /(?<![\p{L}\p{N}_])(?:rating|score|rated|diem|\u0111i\u1ec3m)(?:\s+(?:is|was|are|la|l\u00e0))?(?:\s*[:=-]\s*|\s+)(?:10(?:[.,]0+)?|[0-9](?:[.,]\d+)?)\s*\/\s*10(?:[.,]0+)?(?![\w/])/iu;
const UNLABELED_RATING_OUT_OF_10_RE =
  /(?<![\w/.,-])(?:10(?:[.,]0+)?|[0-9](?:[.,]\d+)?)\s*\/\s*10(?:[.,]0+)?(?![\w/])/u;
const THANG_TEN_RE = /\bthang\s+(?:(?:\u0111i\u1ec3m|diem)\s+)?10\b/i;
const EM_EN_DASH_RE = /[\u2013\u2014]/;
const MARKDOWN_ESCAPE_RE = /[\\[\]()*_`#|<>]/g;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]/;
const CONTROL_CHAR_GLOBAL_RE = /[\u0000-\u001F\u007F-\u009F]/g;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function stripLoneSurrogates(str) {
  let out = '';
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += str[i] + str[i + 1];
        i += 1;
      }
    } else if (code < 0xdc00 || code > 0xdfff) {
      out += str[i];
    }
  }
  return out;
}

function hasControlOrLoneSurrogate(str) {
  return CONTROL_CHAR_RE.test(str) || hasLoneSurrogate(str);
}

function sanitizeText(value, maxLen = 240) {
  if (typeof value !== 'string') return '';
  return stripLoneSurrogates(value)
    .replace(CONTROL_CHAR_GLOBAL_RE, '')
    .slice(0, maxLen);
}

function isPlainObject(value) {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function parseOrigin(raw) {
  const base = parseBaseUrl(raw);
  if (!base) return null;
  if (base.pathname !== '/' || base.search || base.hash) return null;
  return base;
}

function isSafeCategorySlug(raw) {
  return (
    typeof raw === 'string' &&
    raw.length > 0 &&
    raw.length <= MAX_CATEGORY_LENGTH &&
    !hasControlOrLoneSurrogate(raw) &&
    CATEGORY_SLUG_RE.test(raw)
  );
}

function isNonEmptyCleanString(value) {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    !hasControlOrLoneSurrogate(value)
  );
}

function isValidIsoDate(value) {
  if (!isNonEmptyCleanString(value)) return false;
  return Number.isFinite(Date.parse(value));
}

function normalizeSafeCanonicalUrl(raw, allowedOrigin) {
  if (!isNonEmptyCleanString(raw) || /\s/.test(raw)) return null;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (parsed.origin === CANONICAL_RATE_ORIGIN && parsed.protocol === 'https:') {
    return parsed.href;
  }
  if (allowedOrigin && parsed.origin === allowedOrigin) {
    const safe = parseBaseUrl(parsed.href);
    return safe ? safe.href : null;
  }
  return null;
}

function findUnsafePrototypeKey(value, path = '$', seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') return null;
  if (seen.has(value)) return null;
  seen.add(value);

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (!Object.prototype.hasOwnProperty.call(value, i)) continue;
      const found = findUnsafePrototypeKey(value[i], `${path}[${i}]`, seen);
      if (found) return found;
    }
    return null;
  }

  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      return `${path}.${key}`;
    }
    const found = findUnsafePrototypeKey(value[key], `${path}.${key}`, seen);
    if (found) return found;
  }
  return null;
}

function checkNoEmEnDash(text, fieldPath, errors) {
  if (EM_EN_DASH_RE.test(text)) {
    errors.push(`${fieldPath} must not contain Unicode en/em-dash characters`);
  }
}

function checkProseRules(text, fieldPath, errors, unlabeledSlash10Fields) {
  if (LABELED_RATING_OUT_OF_10_RE.test(text)) {
    errors.push(`${fieldPath} must not contain /10 rating scale text`);
  } else if (UNLABELED_RATING_OUT_OF_10_RE.test(text)) {
    if (Array.isArray(unlabeledSlash10Fields)) {
      unlabeledSlash10Fields.push(fieldPath);
    } else {
      errors.push(`${fieldPath} must not contain /10 rating scale text`);
    }
  }
  if (THANG_TEN_RE.test(text)) {
    errors.push(`${fieldPath} must not contain "thang 10" rating scale text`);
  }
  checkNoEmEnDash(text, fieldPath, errors);
}

function escapeMarkdown(value) {
  return String(value).replace(MARKDOWN_ESCAPE_RE, '\\$&');
}

function escapeMarkdownHashtag(tag) {
  if (tag.startsWith('#')) {
    return `#${escapeMarkdown(tag.slice(1))}`;
  }
  return escapeMarkdown(tag);
}

function isContainedInDir(parentDir, targetPath) {
  const rel = relative(parentDir, targetPath);
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

/**
 * Validates that an output path stays strictly inside `cwd`, contains no
 * traversal segments, and does not traverse or target a symlink escaping `cwd`.
 */
export function resolveSafeOutputPath(
  rawPath,
  cwd = process.cwd(),
  flagName = '--out'
) {
  if (
    typeof rawPath !== 'string' ||
    !rawPath.trim() ||
    hasControlOrLoneSurrogate(rawPath)
  ) {
    return { ok: false, error: `${flagName} must be a non-empty valid file path` };
  }
  if (rawPath.includes('\u0000')) {
    return { ok: false, error: `${flagName} must not contain null bytes` };
  }
  const segments = rawPath.split(/[\\/]+/);
  if (segments.includes('..')) {
    return { ok: false, error: `${flagName} must not contain path traversal (..)` };
  }

  let realCwd;
  try {
    realCwd = realpathSync(cwd);
  } catch (err) {
    return {
      ok: false,
      error: `cannot resolve working directory: ${sanitizeText(err?.message ?? String(err))}`,
    };
  }

  const candidate = isAbsolute(rawPath)
    ? resolve(rawPath)
    : resolve(realCwd, rawPath);

  if (candidate === realCwd || candidate === cwd) {
    return { ok: false, error: `${flagName} must point to a file, not cwd` };
  }

  const inRawCwd = isContainedInDir(resolve(cwd), candidate);
  const inRealCwd = isContainedInDir(realCwd, candidate);
  if (!inRawCwd && !inRealCwd) {
    return { ok: false, error: `${flagName} must stay within the current directory` };
  }

  // Normalize onto realCwd when the caller passed an absolute path using the
  // non-canonical cwd alias (e.g. /var vs /private/var on macOS).
  const normalizedCandidate = inRealCwd
    ? candidate
    : resolve(realCwd, relative(resolve(cwd), candidate));

  if (!isContainedInDir(realCwd, normalizedCandidate)) {
    return { ok: false, error: `${flagName} must stay within the current directory` };
  }

  // Reject if the leaf itself already exists as a symlink or directory.
  try {
    const leafStat = lstatSync(normalizedCandidate);
    if (leafStat.isSymbolicLink()) {
      return { ok: false, error: `${flagName} must not target a symbolic link` };
    }
    if (leafStat.isDirectory()) {
      return { ok: false, error: `${flagName} must point to a file, not a directory` };
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      return {
        ok: false,
        error: `cannot inspect ${flagName} target: ${sanitizeText(err?.message ?? String(err))}`,
      };
    }
  }

  // Walk upward to the deepest existing parent directory and confirm its real
  // path remains within realCwd (or equals realCwd). Also reject dangling
  // symlinks encountered along the way.
  let probe = dirname(normalizedCandidate);
  const missingTail = [];
  for (;;) {
    let stat = null;
    try {
      stat = lstatSync(probe);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        return {
          ok: false,
          error: `cannot inspect ${flagName} parent directory: ${sanitizeText(err?.message ?? String(err))}`,
        };
      }
    }
    if (stat) {
      let realParent;
      try {
        realParent = realpathSync(probe);
      } catch {
        return {
          ok: false,
          error: `${flagName} parent directory contains an invalid or dangling symlink`,
        };
      }
      if (realParent !== realCwd && !isContainedInDir(realCwd, realParent)) {
        return {
          ok: false,
          error: `${flagName} parent directory escapes the current directory via symlink`,
        };
      }
      if (!stat.isDirectory() && !stat.isSymbolicLink()) {
        return { ok: false, error: `${flagName} parent path is not a directory` };
      }
      const finalPath = resolve(realParent, ...missingTail.reverse(), relative(dirname(normalizedCandidate), normalizedCandidate));
      if (!isContainedInDir(realCwd, finalPath)) {
        return {
          ok: false,
          error: `${flagName} must stay within the current directory`,
        };
      }
      return { ok: true, path: finalPath };
    }
    const parent = dirname(probe);
    if (parent === probe) {
      return { ok: false, error: `${flagName} parent directory does not exist` };
    }
    missingTail.push(relative(parent, probe));
    probe = parent;
  }
}

function targetsSameFile(pathA, pathB) {
  const lowerA = pathA.toLowerCase();
  const lowerB = pathB.toLowerCase();
  if (
    lowerA === lowerB ||
    isContainedInDir(lowerA, lowerB) ||
    isContainedInDir(lowerB, lowerA)
  ) {
    return true;
  }
  try {
    const statA = lstatSync(pathA);
    const statB = lstatSync(pathB);
    return statA.dev === statB.dev && statA.ino === statB.ino;
  } catch {
    return false;
  }
}

function validateOutputOptions(
  { out, outMd, outJson },
  cwd,
  invalidSoloOutExitCode = 2
) {
  if (out !== undefined && (outMd !== undefined || outJson !== undefined)) {
    return {
      ok: false,
      exitCode: 2,
      error: '--out cannot be combined with --out-md or --out-json',
    };
  }

  if (out !== undefined) {
    const checkedOut = resolveSafeOutputPath(out, cwd, '--out');
    if (!checkedOut.ok) {
      return {
        ok: false,
        exitCode: invalidSoloOutExitCode,
        error: checkedOut.error,
      };
    }
    return { ok: true, outPath: checkedOut.path };
  }

  let outMdPath;
  if (outMd !== undefined) {
    const checkedMd = resolveSafeOutputPath(outMd, cwd, '--out-md');
    if (!checkedMd.ok) {
      return { ok: false, exitCode: 2, error: checkedMd.error };
    }
    outMdPath = checkedMd.path;
  }

  let outJsonPath;
  if (outJson !== undefined) {
    const checkedJson = resolveSafeOutputPath(outJson, cwd, '--out-json');
    if (!checkedJson.ok) {
      return { ok: false, exitCode: 2, error: checkedJson.error };
    }
    outJsonPath = checkedJson.path;
  }

  if (outMdPath && outJsonPath && targetsSameFile(outMdPath, outJsonPath)) {
    return {
      ok: false,
      exitCode: 2,
      error: '--out-md and --out-json must resolve to distinct paths',
    };
  }

  return { ok: true, outMdPath, outJsonPath };
}

function writeFileSafely(rawPath, content, cwd, flagName = '--out') {
  const checked = resolveSafeOutputPath(rawPath, cwd, flagName);
  if (!checked.ok) return checked;

  const targetDir = dirname(checked.path);
  mkdirSync(targetDir, { recursive: true });

  // Re-verify realpath containment after directory creation.
  const rechecked = resolveSafeOutputPath(checked.path, cwd, flagName);
  if (!rechecked.ok) return rechecked;

  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_TRUNC |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);

  let fd;
  try {
    fd = openSync(rechecked.path, flags, 0o644);
    writeFileSync(fd, content, 'utf8');
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort close.
      }
    }
  }
  return { ok: true, path: rechecked.path };
}

/**
 * Builds the exact GET URL for `/api/v1/rate/ai-digest?format=shorts`.
 * Omits `limit` when not provided so the API default applies.
 */
export function buildShortsRequestUrl({
  baseUrl = DEFAULT_BASE_URL,
  locale = DEFAULT_LOCALE,
  category,
  limit,
} = {}) {
  const base = parseOrigin(baseUrl);
  if (!base) {
    throw new TypeError(
      'baseUrl must be an https origin (or local http host) without credentials, path, query, or hash'
    );
  }
  if (typeof locale !== 'string' || !ALLOWED_LOCALE_SET.has(locale)) {
    throw new TypeError(`locale must be one of: ${ALLOWED_LOCALES.join(', ')}`);
  }
  if (category !== undefined && category !== null) {
    if (!isSafeCategorySlug(category)) {
      throw new TypeError(
        `category must match /^[a-z0-9-]+$/ and be at most ${MAX_CATEGORY_LENGTH} characters`
      );
    }
  }
  if (limit !== undefined && limit !== null) {
    const parsedLimit = parseBoundedInt(limit, MIN_LIMIT, MAX_LIMIT);
    if (parsedLimit === null) {
      throw new TypeError(`limit must be an integer from ${MIN_LIMIT} to ${MAX_LIMIT}`);
    }
    limit = parsedLimit;
  }

  const url = new URL(API_PATH, base.origin);
  url.searchParams.set('format', 'shorts');
  url.searchParams.set('locale', locale);
  if (category !== undefined && category !== null) {
    url.searchParams.set('category', category);
  }
  if (limit !== undefined && limit !== null) {
    url.searchParams.set('limit', String(limit));
  }
  if (url.origin !== base.origin) {
    throw new TypeError('constructed URL origin mismatch');
  }
  return url.href;
}

/**
 * Strictly validates an `AiDailyShortsPack` JSON payload against the Rate
 * contract: plain objects only, no unsafe prototype keys recursively, 5-star
 * scale only, no `/10` or `thang 10`, no Unicode en/em-dashes, bounded
 * `durationSec` in 30..45, valid verdictType, and safe canonical URLs.
 */
export function validateDailyShortsPack(payload, options = {}) {
  const errors = [];
  const rawAllowedOrigin =
    typeof options?.allowedOrigin === 'string'
      ? parseOrigin(options.allowedOrigin)?.origin ?? null
      : null;

  if (!isPlainObject(payload)) {
    return { ok: false, errors: ['payload must be a plain object'] };
  }

  const unsafeKeyPath = findUnsafePrototypeKey(payload);
  if (unsafeKeyPath) {
    return {
      ok: false,
      errors: [`unsafe prototype key rejected at ${unsafeKeyPath}`],
    };
  }

  const hasExpectedLocale =
    options?.expectedLocale !== undefined && options?.expectedLocale !== null;
  if (
    hasExpectedLocale &&
    (typeof options.expectedLocale !== 'string' ||
      !ALLOWED_LOCALE_SET.has(options.expectedLocale))
  ) {
    errors.push('expectedLocale must be "vi" or "en" when provided');
  }

  if (payload.format !== 'shorts') {
    errors.push('format must equal "shorts"');
  }
  if (payload.ratingScale !== '5-star') {
    errors.push('ratingScale must equal "5-star"');
  }
  if (
    typeof payload.locale !== 'string' ||
    !ALLOWED_LOCALE_SET.has(payload.locale)
  ) {
    errors.push('locale must be "vi" or "en"');
  } else if (
    hasExpectedLocale &&
    ALLOWED_LOCALE_SET.has(options.expectedLocale) &&
    payload.locale !== options.expectedLocale
  ) {
    errors.push(
      `locale mismatch: expected "${options.expectedLocale}", got "${payload.locale}"`
    );
  }
  if (payload.schemaVersion !== undefined) {
    if (!isNonEmptyCleanString(payload.schemaVersion)) {
      errors.push('schemaVersion must be a non-empty string when present');
    } else {
      checkNoEmEnDash(payload.schemaVersion, 'schemaVersion', errors);
    }
  }
  if (
    payload.generatedAt !== undefined &&
    payload.generatedAt !== null &&
    !isValidIsoDate(payload.generatedAt)
  ) {
    errors.push('generatedAt must be null or a valid ISO timestamp string');
  }
  if (payload.comparisonScope !== undefined) {
    if (!isNonEmptyCleanString(payload.comparisonScope)) {
      errors.push('comparisonScope must be a non-empty string when present');
    } else {
      checkNoEmEnDash(payload.comparisonScope, 'comparisonScope', errors);
    }
  }
  let normalizedPackCanonicalUrl = `${CANONICAL_RATE_ORIGIN}/deals`;
  if (payload.canonicalUrl !== undefined) {
    const checkedPackUrl = normalizeSafeCanonicalUrl(
      payload.canonicalUrl,
      rawAllowedOrigin
    );
    if (!checkedPackUrl) {
      errors.push('canonicalUrl must be a valid https://rate.vn URL');
    } else {
      normalizedPackCanonicalUrl = checkedPackUrl;
    }
  }

  if (!Array.isArray(payload.scripts)) {
    errors.push('scripts must be an array');
    return { ok: false, errors };
  }

  const normalizedScripts = [];
  const warnings = [];
  for (let i = 0; i < payload.scripts.length; i += 1) {
    const prefix = `scripts[${i}]`;
    const script = payload.scripts[i];
    if (!isPlainObject(script)) {
      errors.push(`${prefix} must be a plain object`);
      continue;
    }

    const scriptErrors = [];
    const unlabeledSlash10Fields = [];

    if (script.id !== undefined) {
      if (!isNonEmptyCleanString(script.id)) {
        scriptErrors.push(`${prefix}.id must be a non-empty string when present`);
      } else {
        checkNoEmEnDash(script.id, `${prefix}.id`, scriptErrors);
      }
    }

    if (
      typeof script.verdictType !== 'string' ||
      !ALLOWED_VERDICT_TYPE_SET.has(script.verdictType)
    ) {
      scriptErrors.push(
        `${prefix}.verdictType must be one of ${ALLOWED_VERDICT_TYPES.join(', ')}`
      );
    }

    if (
      typeof script.durationSec !== 'number' ||
      !Number.isInteger(script.durationSec) ||
      Object.is(script.durationSec, -0) ||
      script.durationSec < MIN_DURATION_SEC ||
      script.durationSec > MAX_DURATION_SEC
    ) {
      scriptErrors.push(
        `${prefix}.durationSec must be an integer between ${MIN_DURATION_SEC} and ${MAX_DURATION_SEC}`
      );
    }

    for (const field of ['title', 'hook', 'cta', 'productSlug']) {
      if (!isNonEmptyCleanString(script[field])) {
        scriptErrors.push(`${prefix}.${field} must be a non-empty string`);
      } else if (field === 'productSlug') {
        checkNoEmEnDash(script[field], `${prefix}.${field}`, scriptErrors);
      } else {
        checkProseRules(
          script[field],
          `${prefix}.${field}`,
          scriptErrors,
          unlabeledSlash10Fields
        );
      }
    }

    const normalizedScriptCanonicalUrl = normalizeSafeCanonicalUrl(
      script.canonicalUrl,
      rawAllowedOrigin
    );
    if (!normalizedScriptCanonicalUrl) {
      scriptErrors.push(
        `${prefix}.canonicalUrl must be a valid https://rate.vn URL`
      );
    }

    if (
      script.observedAt !== undefined &&
      script.observedAt !== null &&
      !isValidIsoDate(script.observedAt)
    ) {
      scriptErrors.push(
        `${prefix}.observedAt must be null or a valid ISO timestamp string`
      );
    }

    const normalizedBeats = [];
    if (!Array.isArray(script.beats) || script.beats.length === 0) {
      scriptErrors.push(`${prefix}.beats must be a non-empty array`);
    } else {
      for (let j = 0; j < script.beats.length; j += 1) {
        const beatPrefix = `${prefix}.beats[${j}]`;
        const beat = script.beats[j];
        if (!isPlainObject(beat)) {
          scriptErrors.push(`${beatPrefix} must be a plain object`);
          continue;
        }
        if (!isNonEmptyCleanString(beat.timeRange)) {
          scriptErrors.push(`${beatPrefix}.timeRange must be a non-empty string`);
        } else {
          checkNoEmEnDash(beat.timeRange, `${beatPrefix}.timeRange`, scriptErrors);
        }
        if (!isNonEmptyCleanString(beat.text)) {
          scriptErrors.push(`${beatPrefix}.text must be a non-empty string`);
        } else {
          checkProseRules(
            beat.text,
            `${beatPrefix}.text`,
            scriptErrors,
            unlabeledSlash10Fields
          );
        }
        if (
          isNonEmptyCleanString(beat.timeRange) &&
          isNonEmptyCleanString(beat.text)
        ) {
          normalizedBeats.push({
            timeRange: beat.timeRange.trim(),
            text: beat.text.trim(),
          });
        }
      }
    }

    const normalizedHashtags = [];
    if (!Array.isArray(script.hashtags)) {
      scriptErrors.push(`${prefix}.hashtags must be an array of strings`);
    } else {
      for (let j = 0; j < script.hashtags.length; j += 1) {
        const tag = script.hashtags[j];
        if (!isNonEmptyCleanString(tag)) {
          scriptErrors.push(`${prefix}.hashtags[${j}] must be a non-empty string`);
        } else {
          checkNoEmEnDash(tag, `${prefix}.hashtags[${j}]`, scriptErrors);
          normalizedHashtags.push(tag.trim());
        }
      }
    }

    if (scriptErrors.length > 0) {
      errors.push(...scriptErrors);
      continue;
    }

    if (unlabeledSlash10Fields.length > 0) {
      const safeId =
        typeof script.id === 'string' ? sanitizeText(script.id.trim(), 80) : '';
      warnings.push(
        `Skipped ${prefix}${safeId ? ` (${safeId})` : ''}: ${unlabeledSlash10Fields.join(', ')} contains standalone /10 text`
      );
      continue;
    }

    normalizedScripts.push({
      id: typeof script.id === 'string' ? script.id.trim() : `${script.verdictType}:${script.productSlug}`,
      verdictType: script.verdictType,
      durationSec: script.durationSec,
      title: typeof script.title === 'string' ? script.title.trim() : '',
      hook: typeof script.hook === 'string' ? script.hook.trim() : '',
      beats: normalizedBeats,
      cta: typeof script.cta === 'string' ? script.cta.trim() : '',
      hashtags: normalizedHashtags,
      productSlug:
        typeof script.productSlug === 'string' ? script.productSlug.trim() : '',
      canonicalUrl: normalizedScriptCanonicalUrl,
      observedAt:
        script.observedAt === undefined ? null : script.observedAt,
    });
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  if (payload.scripts.length > 0 && normalizedScripts.length === 0) {
    return {
      ok: false,
      errors:
        warnings.length > 0
          ? warnings
          : ['all scripts in pack were skipped'],
    };
  }

  const normalizedPack = {
    schemaVersion:
      typeof payload.schemaVersion === 'string'
        ? payload.schemaVersion.trim()
        : '1.0',
    format: 'shorts',
    locale: payload.locale,
    generatedAt: payload.generatedAt === undefined ? null : payload.generatedAt,
    ratingScale: '5-star',
    comparisonScope:
      typeof payload.comparisonScope === 'string'
        ? payload.comparisonScope.trim()
        : 'current_market_offers',
    canonicalUrl: normalizedPackCanonicalUrl,
    scripts: normalizedScripts,
  };

  return { ok: true, pack: normalizedPack, warnings };
}

/**
 * Formats a validated `AiDailyShortsPack` as deterministic, ready-to-publish
 * Markdown using strictly ASCII hyphens.
 */
export function formatDailyShortsMarkdown(pack) {
  const isEn = pack.locale === 'en';
  const lines = [
    isEn ? '# Rate Daily Shorts (EN)' : '# Rate Daily Shorts (VI)',
    '',
    `- Format: ${pack.format}`,
    `- Locale: ${pack.locale}`,
    `- Rating scale: ${pack.ratingScale}`,
    `- Comparison scope: ${escapeMarkdown(pack.comparisonScope)}`,
    `- Generated at: ${escapeMarkdown(pack.generatedAt ?? 'n/a')}`,
    `- Canonical URL: ${pack.canonicalUrl}`,
    `- Scripts: ${pack.scripts.length}`,
    '',
  ];

  if (pack.scripts.length === 0) {
    lines.push(
      isEn
        ? 'No daily short scripts available for the selected filters.'
        : 'Không có kịch bản ngắn nào phù hợp.'
    );
    lines.push('');
    return lines.join('\n');
  }

  for (let i = 0; i < pack.scripts.length; i += 1) {
    const s = pack.scripts[i];
    lines.push(`## ${i + 1}. ${escapeMarkdown(s.title)}`);
    lines.push('');
    lines.push(`- ID: ${escapeMarkdown(s.id)}`);
    lines.push(`- Verdict: ${s.verdictType}`);
    lines.push(`- Duration: ${s.durationSec}s`);
    lines.push(`- Product: ${escapeMarkdown(s.productSlug)}`);
    lines.push(`- URL: ${s.canonicalUrl}`);
    if (s.observedAt) {
      lines.push(`- Observed at: ${escapeMarkdown(s.observedAt)}`);
    }
    lines.push('');
    lines.push(`**Hook:** ${escapeMarkdown(s.hook)}`);
    lines.push('');
    lines.push('**Beats:**');
    for (const beat of s.beats) {
      lines.push(`- [${escapeMarkdown(beat.timeRange)}] ${escapeMarkdown(beat.text)}`);
    }
    lines.push('');
    lines.push(`**CTA:** ${escapeMarkdown(s.cta)}`);
    if (s.hashtags.length > 0) {
      lines.push('');
      lines.push(`**Hashtags:** ${s.hashtags.map(escapeMarkdownHashtag).join(' ')}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * Strictly parses CLI arguments. Returns `{ ok: true, options }` or
 * `{ ok: false, error }` without exiting the process.
 */
export function parseCliArgs(argv, deps = {}) {
  const cwd = typeof deps.cwd === 'string' ? deps.cwd : process.cwd();
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        'base-url': { type: 'string', default: DEFAULT_BASE_URL },
        locale: { type: 'string', default: DEFAULT_LOCALE },
        category: { type: 'string' },
        limit: { type: 'string' },
        'min-scripts': { type: 'string', default: String(DEFAULT_MIN_SCRIPTS) },
        'out-format': { type: 'string', default: DEFAULT_OUT_FORMAT },
        timeout: { type: 'string', default: String(DEFAULT_TIMEOUT_S) },
        out: { type: 'string' },
        'out-md': { type: 'string' },
        'out-json': { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
      },
    }));
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err) };
  }

  const base = parseOrigin(values['base-url']);
  if (!base) {
    return {
      ok: false,
      error: `--base-url must be an https origin (or local http host) without credentials, path, query, or hash: ${sanitizeText(values['base-url'])}`,
    };
  }

  if (!ALLOWED_LOCALE_SET.has(values.locale)) {
    return {
      ok: false,
      error: `--locale must be one of: ${ALLOWED_LOCALES.join(', ')}`,
    };
  }

  let category;
  if (values.category !== undefined) {
    if (!isSafeCategorySlug(values.category)) {
      return {
        ok: false,
        error: `--category must match /^[a-z0-9-]+$/ (max ${MAX_CATEGORY_LENGTH} chars)`,
      };
    }
    category = values.category;
  }

  let limit;
  if (values.limit !== undefined) {
    const parsedLimit = parseBoundedInt(values.limit, MIN_LIMIT, MAX_LIMIT);
    if (parsedLimit === null) {
      return {
        ok: false,
        error: `--limit must be an integer from ${MIN_LIMIT} to ${MAX_LIMIT}`,
      };
    }
    limit = parsedLimit;
  }

  const minScripts = parseBoundedInt(
    values['min-scripts'],
    MIN_MIN_SCRIPTS,
    MAX_MIN_SCRIPTS
  );
  if (minScripts === null) {
    return {
      ok: false,
      error: `--min-scripts must be an integer from ${MIN_MIN_SCRIPTS} to ${MAX_MIN_SCRIPTS}`,
    };
  }

  if (limit !== undefined && minScripts > limit) {
    return {
      ok: false,
      error: `--min-scripts (${minScripts}) must not exceed --limit (${limit})`,
    };
  }

  if (!ALLOWED_OUT_FORMAT_SET.has(values['out-format'])) {
    return {
      ok: false,
      error: `--out-format must be one of: ${ALLOWED_OUT_FORMATS.join(', ')}`,
    };
  }

  const timeoutS = parseBoundedInt(values.timeout, 1, MAX_TIMEOUT_S);
  if (timeoutS === null) {
    return {
      ok: false,
      error: `--timeout must be a whole number of seconds from 1 to ${MAX_TIMEOUT_S}`,
    };
  }

  const outCheck = validateOutputOptions(
    {
      out: values.out,
      outMd: values['out-md'],
      outJson: values['out-json'],
    },
    cwd,
    2
  );
  if (!outCheck.ok) {
    return { ok: false, error: outCheck.error };
  }

  return {
    ok: true,
    options: {
      baseUrl: base.origin,
      locale: values.locale,
      category,
      limit,
      minScripts,
      outFormat: values['out-format'],
      timeoutS,
      out: values.out,
      outMd: values['out-md'],
      outJson: values['out-json'],
      dryRun: Boolean(values['dry-run']),
    },
  };
}

/**
 * Executes the daily-shorts CLI workflow with injectable `fetchImpl` and `cwd`.
 * Returns `{ exitCode, output, error, url, dryRun, pack, outPath, outMdPath, outJsonPath }`.
 */
export async function runDailyShorts(options, deps = {}) {
  const fetchImpl =
    typeof deps.fetchImpl === 'function' ? deps.fetchImpl : fetch;
  const cwd = typeof deps.cwd === 'string' ? deps.cwd : process.cwd();

  const locale = options?.locale ?? DEFAULT_LOCALE;
  let url;
  let baseOrigin;
  try {
    baseOrigin = parseOrigin(options?.baseUrl ?? DEFAULT_BASE_URL)?.origin;
    url = buildShortsRequestUrl({
      baseUrl: options?.baseUrl ?? DEFAULT_BASE_URL,
      locale,
      category: options?.category,
      limit: options?.limit,
    });
  } catch (err) {
    return {
      exitCode: 2,
      error: sanitizeText(err?.message ?? String(err)),
    };
  }

  let minScripts = DEFAULT_MIN_SCRIPTS;
  if (options?.minScripts !== undefined && options?.minScripts !== null) {
    const parsedMinScripts = parseBoundedInt(
      options.minScripts,
      MIN_MIN_SCRIPTS,
      MAX_MIN_SCRIPTS
    );
    if (parsedMinScripts === null) {
      return {
        exitCode: 2,
        error: `--min-scripts must be an integer from ${MIN_MIN_SCRIPTS} to ${MAX_MIN_SCRIPTS}`,
      };
    }
    minScripts = parsedMinScripts;
  }

  const parsedLimit =
    options?.limit !== undefined && options?.limit !== null
      ? parseBoundedInt(options.limit, MIN_LIMIT, MAX_LIMIT)
      : undefined;
  if (parsedLimit !== undefined && minScripts > parsedLimit) {
    return {
      exitCode: 2,
      error: `--min-scripts (${minScripts}) must not exceed --limit (${parsedLimit})`,
    };
  }

  const outFormat = options?.outFormat ?? DEFAULT_OUT_FORMAT;
  if (!ALLOWED_OUT_FORMAT_SET.has(outFormat)) {
    return {
      exitCode: 2,
      error: `--out-format must be one of: ${ALLOWED_OUT_FORMATS.join(', ')}`,
    };
  }

  const timeoutMs = normalizeTimeoutMs(
    (options?.timeoutS ?? DEFAULT_TIMEOUT_S) * 1000,
    DEFAULT_TIMEOUT_S * 1000
  );

  const outCheck = validateOutputOptions(
    {
      out: options?.out,
      outMd: options?.outMd,
      outJson: options?.outJson,
    },
    cwd,
    1
  );
  if (!outCheck.ok) {
    return { exitCode: outCheck.exitCode, error: outCheck.error, url };
  }

  if (options?.dryRun) {
    const summary = {
      dryRun: true,
      url,
      baseUrl: baseOrigin,
      locale: options.locale ?? DEFAULT_LOCALE,
      ...(options.category !== undefined ? { category: options.category } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      minScripts,
      outFormat,
      timeoutS: Math.round(timeoutMs / 1000),
      ...(options.out !== undefined ? { out: options.out } : {}),
      ...(options.outMd !== undefined ? { outMd: options.outMd } : {}),
      ...(options.outJson !== undefined ? { outJson: options.outJson } : {}),
    };
    return {
      exitCode: 0,
      dryRun: true,
      url,
      output: `${JSON.stringify(summary, null, 2)}\n`,
    };
  }

  let res;
  try {
    res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        'user-agent': USER_AGENT,
        accept: 'application/json',
      },
      credentials: 'omit',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const isTimeout = err?.name === 'TimeoutError';
    const detail = isTimeout
      ? `request timed out after ${Math.round(timeoutMs / 1000)}s`
      : sanitizeText(err?.message ?? String(err)) || 'network error';
    return {
      exitCode: 1,
      url,
      error: `failed to fetch ${url}: ${detail}`,
    };
  }

  const status = typeof res?.status === 'number' ? res.status : 0;
  if (status >= 300 && status < 400) {
    const location = sanitizeText(res?.headers?.get?.('location') ?? '');
    return {
      exitCode: 1,
      url,
      error: `unexpected redirect (${status})${location ? ` to ${location}` : ''}; redirects are never followed`,
    };
  }
  if (status !== 200) {
    return {
      exitCode: 1,
      url,
      error: `unexpected HTTP status ${status} from ${url}`,
    };
  }

  const contentType = res?.headers?.get?.('content-type') ?? '';
  if (!isJsonContentType(contentType)) {
    return {
      exitCode: 1,
      url,
      error: `expected JSON content-type, got "${sanitizeText(contentType) || 'missing'}"`,
    };
  }

  const rawContentLength = res?.headers?.get?.('content-length');
  if (typeof rawContentLength === 'string' && /^\d+$/.test(rawContentLength.trim())) {
    if (Number(rawContentLength.trim()) > MAX_RESPONSE_BYTES) {
      return {
        exitCode: 1,
        url,
        error: `response exceeds maximum allowed size (${MAX_RESPONSE_BYTES} bytes)`,
      };
    }
  }

  let bodyText;
  try {
    bodyText = await readBoundedBodyText(res, MAX_RESPONSE_BYTES);
  } catch (err) {
    const msg = sanitizeText(err?.message ?? String(err));
    if (msg.startsWith('response body exceeds maximum allowed size')) {
      return { exitCode: 1, url, error: msg };
    }
    return {
      exitCode: 1,
      url,
      error: `failed to read response body: ${msg}`,
    };
  }

  if (typeof bodyText !== 'string' || Buffer.byteLength(bodyText, 'utf8') > MAX_RESPONSE_BYTES) {
    return {
      exitCode: 1,
      url,
      error: `response body exceeds maximum allowed size (${MAX_RESPONSE_BYTES} bytes)`,
    };
  }
  if (bodyText.includes('\u0000') || hasLoneSurrogate(bodyText)) {
    return {
      exitCode: 1,
      url,
      error: 'response body contains malformed characters',
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch (err) {
    return {
      exitCode: 1,
      url,
      error: `invalid JSON response: ${sanitizeText(err?.message ?? String(err))}`,
    };
  }

  const validation = validateDailyShortsPack(parsed, {
    allowedOrigin: baseOrigin,
    expectedLocale: locale,
  });
  if (!validation.ok) {
    return {
      exitCode: 1,
      url,
      error: `invalid AiDailyShortsPack payload: ${validation.errors.join('; ')}`,
    };
  }

  if (validation.pack.scripts.length < minScripts) {
    return {
      exitCode: 1,
      url,
      error: `expected at least ${minScripts} validated script(s), got ${validation.pack.scripts.length}`,
      ...(validation.warnings.length > 0
        ? { warnings: validation.warnings }
        : {}),
    };
  }

  const hasMultiOut =
    options?.outMd !== undefined || options?.outJson !== undefined;
  const needMd = hasMultiOut ? options?.outMd !== undefined : outFormat === 'md';
  const needJson = hasMultiOut
    ? options?.outJson !== undefined
    : outFormat === 'json';

  const mdOutput = needMd ? formatDailyShortsMarkdown(validation.pack) : undefined;
  const jsonOutput = needJson
    ? `${JSON.stringify(validation.pack, null, 2)}\n`
    : undefined;
  const output =
    outFormat === 'json' && jsonOutput !== undefined
      ? jsonOutput
      : (mdOutput ?? jsonOutput);

  let outPath;
  let outMdPath;
  let outJsonPath;
  if (options?.out !== undefined) {
    try {
      const written = writeFileSafely(options.out, output, cwd, '--out');
      if (!written.ok) {
        return { exitCode: 1, url, error: written.error };
      }
      outPath = written.path;
    } catch (err) {
      return {
        exitCode: 1,
        url,
        error: `failed to write output file: ${sanitizeText(err?.message ?? String(err))}`,
      };
    }
  } else if (hasMultiOut) {
    try {
      if (options?.outMd !== undefined) {
        const writtenMd = writeFileSafely(
          options.outMd,
          mdOutput,
          cwd,
          '--out-md'
        );
        if (!writtenMd.ok) {
          return { exitCode: 1, url, error: writtenMd.error };
        }
        outMdPath = writtenMd.path;
      }
      if (options?.outJson !== undefined) {
        const writtenJson = writeFileSafely(
          options.outJson,
          jsonOutput,
          cwd,
          '--out-json'
        );
        if (!writtenJson.ok) {
          return { exitCode: 1, url, error: writtenJson.error };
        }
        outJsonPath = writtenJson.path;
      }
    } catch (err) {
      return {
        exitCode: 1,
        url,
        error: `failed to write output file: ${sanitizeText(err?.message ?? String(err))}`,
      };
    }
  }

  return {
    exitCode: 0,
    dryRun: false,
    url,
    pack: validation.pack,
    output,
    ...(validation.warnings.length > 0
      ? { warnings: validation.warnings }
      : {}),
    ...(outPath ? { outPath } : {}),
    ...(outMdPath ? { outMdPath } : {}),
    ...(outJsonPath ? { outJsonPath } : {}),
  };
}

async function readBoundedBodyText(res, maxBytes) {
  const body = res?.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk =
          value instanceof Uint8Array
            ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
            : Buffer.from(String(value), 'utf8');
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(
            `response body exceeds maximum allowed size (${maxBytes} bytes)`
          );
        }
        chunks.push(chunk);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, totalBytes).toString('utf8');
  }
  return res.text();
}

function usage(message) {
  console.error(message);
  console.error(
    'usage: node scripts/ops/daily-shorts.mjs [--base-url https://rate.vn] [--locale vi|en] [--category <slug>] [--limit 1..20] [--min-scripts 0..20] [--out-format md|json] [--timeout 20] [--out <path>] [--out-md <path>] [--out-json <path>] [--dry-run]'
  );
  process.exitCode = 2;
}

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (!parsed.ok) {
    usage(parsed.error);
    return;
  }

  const result = await runDailyShorts(parsed.options);
  if (result.exitCode !== 0) {
    if (Array.isArray(result.warnings) && result.warnings.length > 0) {
      for (const warning of result.warnings) {
        console.error(warning);
      }
    }
    console.error(result.error);
    process.exitCode = result.exitCode;
    return;
  }

  if (Array.isArray(result.warnings) && result.warnings.length > 0) {
    for (const warning of result.warnings) {
      console.error(warning);
    }
  }

  const writtenPaths = [
    result.outPath,
    result.outMdPath,
    result.outJsonPath,
  ].filter(Boolean);
  if (writtenPaths.length > 0) {
    for (const p of writtenPaths) {
      console.log(`Wrote ${p}`);
    }
  } else {
    process.stdout.write(result.output);
  }
  process.exitCode = 0;
}

if (isMain(import.meta.url)) {
  await main();
}
