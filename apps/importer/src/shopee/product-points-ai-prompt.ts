/**
 * Grounded AI rewording, cluster merging and verdict helper for product pros
 * and cons (DOS/Rate#1623, design #1531 section 5.2, D9).
 *
 * Plain functions only: no client, no network. Every AI rewrite is checked
 * against the cluster's counted review lines and falls back to the deterministic
 * cluster label when ungrounded.
 */
import {
  GENERAL_POINTS,
  POINT_AI_WEIGHT_SHARE,
  POINT_MIN_SUPPORT,
  POINT_MIN_WRITERS,
  POINT_SILENT_MS,
  POINT_WRITER_SHARE_CAP,
  PRODUCT_CRITERION_POINTS_MAX,
  PRODUCT_POINTS_MAX,
  REVIEW_POINT_MAX,
  REVIEW_POINT_MIN,
  decayedWeight,
  getRatingCriteria,
  hasContent,
  hasReviewScoreClaim,
  isEvasiveCon,
  pointTokens,
  storedPoint,
  type PointCluster,
  type PointKind,
  type PointLine,
} from '@repo/shared-data/rules';
import { sanitizeAiGeneratedText } from './logger.js';

const NEGATED_PREFIX = 'không_';
const DIGITS_RE = /\p{N}+/gu;
const REDACTED_MARKER_RE = /\[(?:link|phone)-removed\]/iu;
const MAX_DENSE_ARRAY_ITEMS = 50_000;
const MAX_LLM_RESPONSE_CHARS = 1_000_000;
const MAX_AI_TEXT_SCAN_CHARS = 16_384;
const MAX_JSON_DEPTH = 32;
const MAX_AI_REWRITE_GROUPS = 2_000;
const MAX_AI_CLUSTER_KEYS_PER_GROUP = 500;
const MAX_CLUSTER_KEY_CHARS = 256;
const MAX_LABEL_CHARS = 512;

const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'tolocalestring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  ...Object.getOwnPropertyNames(Object.prototype).map(key => key.toLowerCase()),
]);

function isUnsafeObjectKey(key: unknown): boolean {
  if (typeof key !== 'string') return true;
  return UNSAFE_OBJECT_KEYS.has(key.toLowerCase());
}

function safeIsArray(value: unknown): value is readonly unknown[] {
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

function ownProp(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null || safeIsArray(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    return Object.prototype.hasOwnProperty.call(obj, key)
      ? (obj as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

function defineOwnDataProperty(target: object, key: PropertyKey, value: unknown): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.configurable = true;
  desc.enumerable = true;
  desc.writable = true;
  Object.defineProperty(target, key, desc);
}

function appendArrayElement<T>(arr: T[], value: T): void {
  defineOwnDataProperty(arr, arr.length, value);
}

function denseArrayElements<T = unknown>(value: unknown, maxItems = MAX_DENSE_ARRAY_ITEMS): T[] {
  if (!safeIsArray(value)) {
    return [];
  }
  let rawLength = 0;
  try {
    rawLength = value.length;
  } catch {
    return [];
  }
  const safeMax =
    typeof maxItems === 'number' && Number.isInteger(maxItems) && maxItems >= 0
      ? Math.min(maxItems, MAX_DENSE_ARRAY_ITEMS)
      : MAX_DENSE_ARRAY_ITEMS;
  if (typeof rawLength !== 'number' || !Number.isInteger(rawLength) || rawLength <= 0) {
    return [];
  }
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return [];
  }
  const out: T[] = [];
  for (const key of keys) {
    if (out.length >= safeMax) break;
    const idx = Number(key);
    if (!Number.isInteger(idx) || idx < 0 || idx >= rawLength || String(idx) !== key) {
      continue;
    }
    try {
      appendArrayElement(out, value[idx] as T);
    } catch {
      // Skip elements whose index getter throws.
    }
  }
  return out;
}

function resolveObjectMethod<T extends (...args: never[]) => unknown>(
  obj: unknown,
  methodName: string
): T | null {
  if (
    typeof obj !== 'object' ||
    obj === null ||
    safeIsArray(obj) ||
    isUnsafeObjectKey(methodName)
  ) {
    return null;
  }
  try {
    let cur: object | null = obj;
    while (cur && cur !== Object.prototype) {
      if (Object.prototype.hasOwnProperty.call(cur, methodName)) {
        const desc = Object.getOwnPropertyDescriptor(cur, methodName);
        if (desc && 'value' in desc && typeof desc.value === 'function') {
          return (desc.value as (...args: unknown[]) => unknown).bind(obj) as unknown as T;
        }
        return null;
      }
      cur = Object.getPrototypeOf(cur) as object | null;
    }
    return null;
  } catch {
    return null;
  }
}

function safeMapGet<V>(map: unknown, key: string): V | undefined {
  if (typeof map !== 'object' || map === null) return undefined;
  try {
    if (map instanceof Map) {
      return Map.prototype.get.call(map, key) as V | undefined;
    }
  } catch {
    return undefined;
  }
  const getFn = resolveObjectMethod<(k: string) => unknown>(map, 'get');
  if (!getFn) return undefined;
  try {
    return getFn(key) as V | undefined;
  } catch {
    return undefined;
  }
}

function toWellFormedUtf16(value: string): string {
  const maybe = value as string & { toWellFormed?: () => string };
  if (typeof maybe.toWellFormed === 'function') {
    return maybe.toWellFormed();
  }
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value.slice(i, i + 2);
        i += 1;
      } else {
        out += '\uFFFD';
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\uFFFD';
    } else {
      out += value[i]!;
    }
  }
  return out;
}

function truncateUtf16Safe(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) {
    return toWellFormedUtf16(value);
  }
  if (maxUnits <= 0) return '';
  let end = maxUnits;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return toWellFormedUtf16(value.slice(0, end));
}

function normalizeNonNegativeNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Object.is(value, -0) ? 0 : value;
}

function exceedsJsonDepth(text: string, maxDepth: number): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{' || ch === '[') {
      depth += 1;
      if (depth > maxDepth) return true;
    } else if (ch === '}' || ch === ']') {
      if (depth > 0) depth -= 1;
    }
  }
  return false;
}

function isValidDate(value: unknown): value is Date {
  if (typeof value !== 'object' || value === null) return false;
  try {
    if (!(value instanceof Date)) return false;
    return Number.isFinite(Date.prototype.getTime.call(value));
  } catch {
    return false;
  }
}

const SAFE_CONNECTIVE_TOKENS = new Set([
  'nhưng',
  'tuy',
  'nhiên',
  'và',
  'với',
  'khi',
  'lúc',
  'vẫn',
  'còn',
  'hơn',
  'nên',
  'vì',
  'do',
  'ở',
  'trên',
  'cho',
  'điểm',
  'cộng',
  'trừ',
]);
const SAFE_PRO_POLISH_TOKENS = new Set(['ổn', 'định', 'bền']);

function extractNumbers(text: string): string[] {
  return text.normalize('NFKC').match(DIGITS_RE) ?? [];
}

function validateGroundedSentence(
  aiSentence: unknown,
  rawLines: readonly string[],
  kind: PointKind
): string | null {
  if (kind !== 'pro' && kind !== 'con') return null;
  if (
    typeof aiSentence !== 'string' ||
    aiSentence.length > MAX_AI_TEXT_SCAN_CHARS ||
    REDACTED_MARKER_RE.test(aiSentence)
  ) {
    return null;
  }
  const cleaned = storedPoint(sanitizeAiGeneratedText(toWellFormedUtf16(aiSentence), 200));
  if (REDACTED_MARKER_RE.test(cleaned)) return null;
  const length = [...cleaned].length;
  if (length < REVIEW_POINT_MIN || length > REVIEW_POINT_MAX) return null;
  if (!hasContent(cleaned)) return null;
  if (kind === 'con' && isEvasiveCon(cleaned)) return null;
  if (hasReviewScoreClaim(cleaned)) return null;

  const aiTokens = pointTokens(cleaned);
  if (aiTokens.length === 0) return null;

  const rawTokenSet = new Set<string>();
  const rawDigits = new Set<string>();
  for (const line of denseArrayElements(rawLines)) {
    if (typeof line !== 'string' || !line) continue;
    const bounded = truncateUtf16Safe(line, MAX_AI_TEXT_SCAN_CHARS);
    for (const tok of pointTokens(bounded)) rawTokenSet.add(tok);
    for (const num of extractNumbers(bounded)) rawDigits.add(num);
  }
  if (rawTokenSet.size === 0) return null;

  // Every AI token must come from raw lines (or neutral connectives / safe pro polish),
  // preventing invented secondary claims or antonym swaps ("mát" for "nóng").
  const aiDistinct = [...new Set(aiTokens)];
  const shared = aiDistinct.filter(tok => rawTokenSet.has(tok)).length;
  const minShared = Math.min(2, rawTokenSet.size);
  if (shared < minShared || shared / aiDistinct.length < 0.6) return null;
  for (const tok of aiDistinct) {
    const allowed =
      rawTokenSet.has(tok) ||
      SAFE_CONNECTIVE_TOKENS.has(tok) ||
      (kind === 'pro' && SAFE_PRO_POLISH_TOKENS.has(tok));
    if (!allowed) return null;
  }

  // Reject polarity flip between `không_<w>` and `<w>`.
  for (const tok of aiDistinct) {
    if (tok.startsWith(NEGATED_PREFIX)) {
      if (!rawTokenSet.has(tok)) return null;
    } else if (rawTokenSet.has(`${NEGATED_PREFIX}${tok}`) && !rawTokenSet.has(tok)) {
      return null;
    }
  }

  // Reject any digit sequence not present in the cluster's raw lines.
  for (const num of extractNumbers(cleaned)) {
    if (!rawDigits.has(num)) return null;
  }

  return cleaned;
}

/**
 * Checks one AI-rewritten sentence against its cluster's raw lines. Falls back
 * to `rawClusterLabel` on empty/out-of-range length, filler/evasive con, score
 * claims, insufficient word overlap, `không_<w>` polarity flip, or invented digits.
 */
export function resolveGroundedClusterLabel(
  aiSentence: unknown,
  rawClusterLabel: string,
  rawLines: readonly string[],
  kind: PointKind
): string {
  const safeRawLabel =
    typeof rawClusterLabel === 'string' ? toWellFormedUtf16(rawClusterLabel) : '';
  const fallback = safeRawLabel ? storedPoint(safeRawLabel) || safeRawLabel.trim() : '';
  return validateGroundedSentence(aiSentence, rawLines, kind) ?? fallback;
}

export interface AiClusterRewrite {
  clusterKeys: readonly string[];
  sentence?: string | null;
}

export interface MergedAiProductPoints {
  shown: PointCluster[];
  byCriterion: Record<string, { pros: PointCluster[]; cons: PointCluster[] }>;
  summary: { pros: PointCluster[]; cons: PointCluster[] };
}

function clampDate(value: unknown, now: Date): Date | null {
  if (!isValidDate(now)) return null;
  let d: Date;
  if (isValidDate(value)) {
    d = value;
  } else if (typeof value === 'string') {
    if (!value.trim() || /\p{Cc}/u.test(value)) return null;
    d = new Date(value);
  } else {
    return null;
  }
  if (!isValidDate(d)) return null;
  const ts = Date.prototype.getTime.call(d);
  const nowTs = Date.prototype.getTime.call(now);
  return ts > nowTs ? now : d;
}

function rankClusters(a: PointCluster, b: PointCluster): number {
  const ownA = Number(a.reviewerCount > a.aiReviewerCount);
  const ownB = Number(b.reviewerCount > b.aiReviewerCount);
  const supportA = Number.isFinite(a.support) ? a.support : 0;
  const supportB = Number.isFinite(b.support) ? b.support : 0;
  const countA = Number.isFinite(a.reviewerCount) ? a.reviewerCount : 0;
  const countB = Number.isFinite(b.reviewerCount) ? b.reviewerCount : 0;
  const timeA = isValidDate(a.lastSeen) ? Date.prototype.getTime.call(a.lastSeen) : 0;
  const timeB = isValidDate(b.lastSeen) ? Date.prototype.getTime.call(b.lastSeen) : 0;
  return (
    ownB - ownA ||
    supportB - supportA ||
    countB - countA ||
    Number(Boolean(b.hasExpert)) - Number(Boolean(a.hasExpert)) ||
    timeB - timeA ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  );
}

function sanitizePointCluster(raw: unknown): PointCluster | null {
  if (!isPlainRecord(raw)) return null;
  if (ownProp(raw, 'visible') !== true) return null;
  const rawKey = ownProp(raw, 'key');
  const rawKind = ownProp(raw, 'kind');
  const rawLabel = ownProp(raw, 'label');
  if (
    typeof rawKey !== 'string' ||
    !rawKey ||
    (rawKind !== 'pro' && rawKind !== 'con') ||
    typeof rawLabel !== 'string'
  ) {
    return null;
  }
  const rawCrit = ownProp(raw, 'criterionKey');
  let criterionKey: string | null;
  if (rawCrit === null || rawCrit === undefined) {
    criterionKey = null;
  } else if (typeof rawCrit === 'string') {
    criterionKey = rawCrit;
  } else {
    return null;
  }
  const lineIds: string[] = [];
  for (const id of denseArrayElements(ownProp(raw, 'lineIds'))) {
    if (typeof id === 'string' && id) {
      appendArrayElement(lineIds, id);
    }
  }
  const rawSupport = ownProp(raw, 'support');
  const rawReviewerCount = ownProp(raw, 'reviewerCount');
  const rawAiReviewerCount = ownProp(raw, 'aiReviewerCount');
  const rawFirstSeen = ownProp(raw, 'firstSeen');
  const rawLastSeen = ownProp(raw, 'lastSeen');
  return {
    key: rawKey,
    criterionKey,
    kind: rawKind,
    label: truncateUtf16Safe(rawLabel, MAX_LABEL_CHARS),
    support: normalizeNonNegativeNumber(rawSupport),
    reviewerCount: normalizeNonNegativeNumber(rawReviewerCount),
    aiReviewerCount: normalizeNonNegativeNumber(rawAiReviewerCount),
    hasExpert: ownProp(raw, 'hasExpert') === true,
    firstSeen: isValidDate(rawFirstSeen) ? rawFirstSeen : new Date(0),
    lastSeen: isValidDate(rawLastSeen) ? rawLastSeen : new Date(0),
    lineIds,
    visible: true,
  };
}

function sanitizePointLine(raw: unknown, now: Date): PointLine | null {
  if (!isPlainRecord(raw)) return null;
  const rawId = ownProp(raw, 'id');
  const rawWriterId = ownProp(raw, 'writerId');
  const rawBody = ownProp(raw, 'body');
  const rawWeight = ownProp(raw, 'weight');
  const rawKind = ownProp(raw, 'kind');
  if (
    typeof rawId !== 'string' ||
    !rawId ||
    typeof rawWriterId !== 'string' ||
    !rawWriterId.trim() ||
    typeof rawBody !== 'string' ||
    typeof rawWeight !== 'number' ||
    !Number.isFinite(rawWeight) ||
    rawWeight <= 0 ||
    (rawKind !== 'pro' && rawKind !== 'con')
  ) {
    return null;
  }
  const writtenAt = clampDate(ownProp(raw, 'writtenAt'), now);
  if (!writtenAt) return null;
  const rawMethod = ownProp(raw, 'method');
  if (
    rawMethod !== undefined &&
    rawMethod !== null &&
    rawMethod !== 'writer' &&
    rawMethod !== 'ai'
  ) {
    return null;
  }
  const rawCrit = ownProp(raw, 'criterionKey');
  const rawRevId = ownProp(raw, 'reviewId');
  const boundedBody = truncateUtf16Safe(rawBody, MAX_AI_TEXT_SCAN_CHARS);
  return {
    id: rawId,
    reviewId: typeof rawRevId === 'string' ? rawRevId : '',
    writerId: rawWriterId.trim(),
    kind: rawKind,
    criterionKey: typeof rawCrit === 'string' ? rawCrit : null,
    body: boundedBody,
    weight: rawWeight,
    isExpert: ownProp(raw, 'isExpert') === true,
    writtenAt,
    method: rawMethod === 'ai' ? 'ai' : 'writer',
  };
}

/**
 * Merges clusters of the same `(criterionKey, kind)` grouped by AI, deduplicates
 * each writer via `Math.max` decayed support, re-verifies D9 + freshness, applies
 * criterion/summary caps (preserving cons via separate pro/con slots), and
 * grounds every label against the cluster's raw lines.
 */
export function mergeAndSelectAiProductPoints(
  clusters: readonly PointCluster[],
  lines: readonly PointLine[],
  rewrites: readonly AiClusterRewrite[],
  now: Date
): MergedAiProductPoints {
  const emptyByCriterion = Object.create(null) as Record<
    string,
    { pros: PointCluster[]; cons: PointCluster[] }
  >;
  if (!isValidDate(now)) {
    return { shown: [], byCriterion: emptyByCriterion, summary: { pros: [], cons: [] } };
  }
  const nowTs = Date.prototype.getTime.call(now);

  const visibleByKey = new Map<string, PointCluster>();
  for (const rawCluster of denseArrayElements(clusters)) {
    const cluster = sanitizePointCluster(rawCluster);
    if (cluster) {
      visibleByKey.set(cluster.key, cluster);
    }
  }
  const lineById = new Map<string, PointLine>();
  for (const rawLine of denseArrayElements(lines)) {
    const line = sanitizePointLine(rawLine, now);
    if (line) {
      lineById.set(line.id, line);
    }
  }
  const claimed = new Set<string>();
  const groups: { members: PointCluster[]; sentence: unknown }[] = [];

  for (const item of denseArrayElements(rewrites)) {
    if (!isPlainRecord(item)) continue;
    const byBucket = new Map<string, PointCluster[]>();
    for (const key of denseArrayElements(ownProp(item, 'clusterKeys'))) {
      if (typeof key !== 'string' || !key || claimed.has(key)) continue;
      const cluster = visibleByKey.get(key);
      if (!cluster) continue;
      claimed.add(key);
      const bucketKey = `${cluster.criterionKey ?? GENERAL_POINTS}:${cluster.kind}`;
      const list = byBucket.get(bucketKey) ?? [];
      appendArrayElement(list, cluster);
      byBucket.set(bucketKey, list);
    }
    const buckets = [...byBucket.values()].sort((a, b) => b.length - a.length);
    const hasClearMajority =
      buckets.length === 1 ||
      (buckets.length > 1 && buckets[0]!.length > (buckets[1]?.length ?? 0));
    const itemSentence = ownProp(item, 'sentence');
    buckets.forEach((members, idx) => {
      const candidateSentence = idx === 0 && hasClearMajority ? itemSentence : null;
      if (members.length > 1) {
        const memberInfos = members.map(m => {
          const toks = new Set<string>();
          const digits = new Set<string>();
          for (const id of m.lineIds) {
            const b = lineById.get(id)?.body;
            if (b) {
              for (const t of pointTokens(b)) toks.add(t);
              for (const n of extractNumbers(b)) digits.add(n);
            }
          }
          return { toks, digits };
        });
        let compatible = true;
        for (let i = 0; i < memberInfos.length && compatible; i += 1) {
          for (let j = i + 1; j < memberInfos.length; j += 1) {
            const a = memberInfos[i]!;
            const b = memberInfos[j]!;
            const negConflict =
              [...a.toks].some(
                t => t.startsWith(NEGATED_PREFIX) && b.toks.has(t.slice(NEGATED_PREFIX.length))
              ) ||
              [...b.toks].some(
                t => t.startsWith(NEGATED_PREFIX) && a.toks.has(t.slice(NEGATED_PREFIX.length))
              );
            const numConflict =
              (a.digits.size > 0 || b.digits.size > 0) &&
              (a.digits.size !== b.digits.size || ![...a.digits].every(d => b.digits.has(d)));
            if (negConflict || numConflict) {
              compatible = false;
              break;
            }
          }
        }
        const pooledBodies = members.flatMap(m =>
          m.lineIds.map(id => lineById.get(id)?.body ?? '').filter(Boolean)
        );
        const validated = compatible
          ? validateGroundedSentence(candidateSentence, pooledBodies, members[0]!.kind)
          : null;
        const vTokens = validated ? new Set(pointTokens(validated)) : null;
        const overlapsEveryMember =
          vTokens !== null &&
          memberInfos.every(
            info =>
              info.toks.size > 0 &&
              [...info.toks].filter(t => vTokens.has(t)).length >= Math.min(2, info.toks.size)
          );
        if (overlapsEveryMember) {
          appendArrayElement(groups, { members, sentence: validated });
        } else {
          for (const single of members) {
            appendArrayElement(groups, { members: [single], sentence: null });
          }
        }
      } else {
        appendArrayElement(groups, { members, sentence: candidateSentence });
      }
    });
  }
  for (const cluster of visibleByKey.values()) {
    if (!claimed.has(cluster.key)) {
      appendArrayElement(groups, { members: [cluster], sentence: null });
    }
  }

  const rebuilt: PointCluster[] = [];
  for (const { members, sentence } of groups) {
    const ordered = [...members].sort(rankClusters);
    const leader = ordered[0]!;
    const uniqueLineIds = [...new Set(ordered.flatMap(m => m.lineIds))];
    const writers = new Map<string, number>();
    const ownWords = new Set<string>();
    const rawBodies: string[] = [];
    let hasExpert = false;
    let firstSeen: Date | null = null;
    let lastSeen: Date | null = null;

    for (const id of uniqueLineIds) {
      const line = lineById.get(id);
      if (!line || !Number.isFinite(line.weight) || line.weight <= 0) continue;
      const writer = line.writerId.trim();
      const writtenAt = clampDate(line.writtenAt, now);
      if (!writer || !writtenAt) continue;
      const isAi = line.method === 'ai';
      if (!isAi) ownWords.add(writer);
      const decayed = decayedWeight(line.weight, writtenAt, now);
      if (!Number.isFinite(decayed) || decayed <= 0) continue;
      const eff = isAi
        ? POINT_AI_WEIGHT_SHARE * Math.min(decayed, POINT_WRITER_SHARE_CAP)
        : decayed;
      if (!Number.isFinite(eff) || eff <= 0) continue;
      writers.set(writer, Math.max(writers.get(writer) ?? 0, eff));
      const writtenTs = Date.prototype.getTime.call(writtenAt);
      if (line.isExpert && !isAi && nowTs - writtenTs <= POINT_SILENT_MS) {
        hasExpert = true;
      }
      if (!firstSeen || writtenTs < Date.prototype.getTime.call(firstSeen)) firstSeen = writtenAt;
      if (!lastSeen || writtenTs > Date.prototype.getTime.call(lastSeen)) lastSeen = writtenAt;
      appendArrayElement(rawBodies, line.body);
    }
    if (!firstSeen || !lastSeen || writers.size === 0) continue;

    let rawSupport = 0;
    let shownSupport = 0;
    for (const w of writers.values()) {
      if (!Number.isFinite(w) || w <= 0) continue;
      rawSupport += w;
      shownSupport += Math.min(w, POINT_WRITER_SHARE_CAP);
    }
    if (!Number.isFinite(rawSupport) || !Number.isFinite(shownSupport)) continue;
    const fresh = nowTs - Date.prototype.getTime.call(lastSeen) <= POINT_SILENT_MS;
    const passes =
      (writers.size >= POINT_MIN_WRITERS && shownSupport >= POINT_MIN_SUPPORT) || hasExpert;
    if (!passes || !fresh) continue;

    appendArrayElement(rebuilt, {
      key: leader.key,
      criterionKey: leader.criterionKey,
      kind: leader.kind,
      label: resolveGroundedClusterLabel(sentence, leader.label, rawBodies, leader.kind),
      support: normalizeNonNegativeNumber(Math.round(rawSupport * 100) / 100),
      reviewerCount: writers.size,
      aiReviewerCount: Math.max(0, writers.size - ownWords.size),
      hasExpert,
      firstSeen,
      lastSeen,
      lineIds: uniqueLineIds,
      visible: true,
    });
  }

  rebuilt.sort(rankClusters);
  const pickSides = (list: readonly PointCluster[], max: number) => ({
    pros: list.filter(c => c.kind === 'pro').slice(0, max),
    cons: list.filter(c => c.kind === 'con').slice(0, max),
  });
  const byCriterion: Record<string, { pros: PointCluster[]; cons: PointCluster[] }> = Object.create(
    null
  ) as Record<string, { pros: PointCluster[]; cons: PointCluster[] }>;
  for (const key of new Set(rebuilt.map(c => c.criterionKey ?? GENERAL_POINTS))) {
    defineOwnDataProperty(
      byCriterion,
      key,
      pickSides(
        rebuilt.filter(c => (c.criterionKey ?? GENERAL_POINTS) === key),
        PRODUCT_CRITERION_POINTS_MAX
      )
    );
  }
  const summary = pickSides(rebuilt, PRODUCT_POINTS_MAX);
  const shownMap = new Map<string, PointCluster>();
  for (const s of [...Object.values(byCriterion), summary]) {
    for (const c of [...s.pros, ...s.cons]) shownMap.set(c.key, c);
  }
  return { shown: [...shownMap.values()], byCriterion, summary };
}

function formatUtcDdMmYyyy(date: Date): string {
  const dd = String(Date.prototype.getUTCDate.call(date)).padStart(2, '0');
  const mm = String(Date.prototype.getUTCMonth.call(date) + 1).padStart(2, '0');
  const yyyy = String(Date.prototype.getUTCFullYear.call(date));
  return `${dd}/${mm}/${yyyy}`;
}

function trimTrailingDots(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 46) end -= 1;
  return text.slice(0, end);
}

function stripTrailingVerdictFooter(text: string): string {
  const trimmed = trimTrailingDots(text.trim()).trimEnd();
  const lower = trimmed.toLowerCase();
  const marker = 'tóm tắt từ ';
  const idx = lower.lastIndexOf(marker);
  if (idx < 0 || !lower.endsWith(' review')) return text.trim();
  const digitsPart = lower.slice(idx + marker.length, lower.length - ' review'.length).trim();
  if (!digitsPart || ![...digitsPart].every(ch => ch >= '0' && ch <= '9')) return text.trim();

  let cut = idx;
  const beforeSummary = lower.slice(0, idx).trimEnd();
  const updateIdx = beforeSummary.lastIndexOf('cập nhật');
  if (updateIdx >= 0 && idx - updateIdx <= 40 && !beforeSummary.slice(updateIdx).includes('.')) {
    cut = updateIdx;
  }
  return trimmed.slice(0, cut).trim();
}

function isAsciiDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '0' && ch <= '9';
}

function countVerdictSentences(text: string): number {
  let count = 0;
  let inSentence = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '.' || ch === '!' || ch === '?' || ch === '…') {
      if (ch === '.' && isAsciiDigit(text[i - 1]) && isAsciiDigit(text[i + 1])) {
        inSentence = true;
        continue;
      }
      if (inSentence) {
        count += 1;
        inSentence = false;
      }
    } else if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r') {
      inSentence = true;
    }
  }
  if (inSentence) count += 1;
  return count;
}

function extractSummaryLabels(rawList: unknown): string[] {
  const out: string[] = [];
  for (const item of denseArrayElements(rawList)) {
    if (!isPlainRecord(item)) continue;
    const rawLabel = ownProp(item, 'label');
    if (typeof rawLabel !== 'string') continue;
    const label = truncateUtf16Safe(rawLabel, MAX_LABEL_CHARS);
    if (!label.trim()) continue;
    appendArrayElement(out, label);
  }
  return out;
}

/**
 * Formats a grounded 1-2 sentence product verdict from kept pros/cons, always
 * carrying the `DD/MM/YYYY` update date and ending `"Tóm tắt từ <N> review"`.
 */
export function formatGroundedProductVerdict(input: {
  aiVerdict?: unknown;
  summary: { pros: readonly PointCluster[]; cons: readonly PointCluster[] };
  reviewCount: number;
  updatedAt: Date;
}): string | null {
  if (!isPlainRecord(input)) return null;
  const reviewCount = ownProp(input, 'reviewCount');
  if (typeof reviewCount !== 'number' || !Number.isSafeInteger(reviewCount) || reviewCount <= 0) {
    return null;
  }
  const updatedAt = ownProp(input, 'updatedAt');
  if (!isValidDate(updatedAt)) return null;

  const rawSummary = ownProp(input, 'summary');
  if (!isPlainRecord(rawSummary)) return null;
  const prosLabels = extractSummaryLabels(ownProp(rawSummary, 'pros'));
  const consLabels = extractSummaryLabels(ownProp(rawSummary, 'cons'));
  const shownLabels = [...prosLabels, ...consLabels];
  if (shownLabels.length === 0) return null;

  const dateStr = formatUtcDdMmYyyy(updatedAt);
  const footer = `Cập nhật ${dateStr} - Tóm tắt từ ${reviewCount} review`;

  const defaultLeadParts: string[] = [];
  if (prosLabels.length > 0) appendArrayElement(defaultLeadParts, `Điểm cộng: ${prosLabels[0]!}`);
  if (consLabels.length > 0) appendArrayElement(defaultLeadParts, `Điểm trừ: ${consLabels[0]!}`);
  const fallbackBody = `${trimTrailingDots(defaultLeadParts.join('. '))}.`;

  let body = fallbackBody;
  const aiVerdict = ownProp(input, 'aiVerdict');
  if (
    typeof aiVerdict === 'string' &&
    aiVerdict.length <= MAX_AI_TEXT_SCAN_CHARS &&
    !REDACTED_MARKER_RE.test(aiVerdict)
  ) {
    const cleaned = stripTrailingVerdictFooter(
      sanitizeAiGeneratedText(toWellFormedUtf16(aiVerdict), 320)
    );
    const len = [...cleaned].length;
    const sentenceCount = countVerdictSentences(cleaned);
    if (
      len >= 12 &&
      len <= 280 &&
      sentenceCount >= 1 &&
      sentenceCount <= 2 &&
      !REDACTED_MARKER_RE.test(cleaned) &&
      hasContent(cleaned) &&
      !hasReviewScoreClaim(cleaned)
    ) {
      const allowedTokens = new Set(shownLabels.flatMap(l => pointTokens(l)));
      const allowedDigits = new Set(shownLabels.flatMap(l => extractNumbers(l)));
      const vDistinct = [...new Set(pointTokens(cleaned))];
      const shared = vDistinct.filter(t => allowedTokens.has(t)).length;
      const hasOverlap =
        allowedTokens.size > 0 &&
        shared >= Math.min(2, allowedTokens.size) &&
        vDistinct.length > 0 &&
        shared / vDistinct.length >= 0.6 &&
        vDistinct.every(t => allowedTokens.has(t) || SAFE_CONNECTIVE_TOKENS.has(t));
      const badNegation = vDistinct.some(t =>
        t.startsWith(NEGATED_PREFIX)
          ? !allowedTokens.has(t)
          : allowedTokens.has(`${NEGATED_PREFIX}${t}`) && !allowedTokens.has(t)
      );
      const badDigits = extractNumbers(cleaned).some(n => !allowedDigits.has(n));
      if (hasOverlap && !badNegation && !badDigits) {
        const endsWithPunct =
          cleaned.endsWith('.') || cleaned.endsWith('!') || cleaned.endsWith('?');
        body = endsWithPunct ? cleaned : `${cleaned}.`;
      }
    }
  }

  return `${body} ${footer}`;
}

export const PRODUCT_POINTS_AI_SCHEMA = {
  type: 'json_schema',
  json_schema: {
    name: 'product_points_rewording',
    strict: true,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['groups', 'verdict'],
      properties: {
        groups: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['cluster_keys', 'sentence'],
            properties: {
              cluster_keys: { type: 'array', items: { type: 'string' } },
              sentence: { type: 'string' },
            },
          },
        },
        verdict: { type: 'string' },
      },
    },
  },
} as const;

export function buildProductPointsAiMessages(
  categorySlug: string | null | undefined,
  clusters: readonly PointCluster[],
  linesById: ReadonlyMap<string, PointLine>
): [{ role: 'system'; content: string }, { role: 'user'; content: string }] {
  const safeSlug = typeof categorySlug === 'string' ? toWellFormedUtf16(categorySlug) : null;
  const criteria = getRatingCriteria(safeSlug).map(c => `${c.key}: ${c.label.vi}`);
  const payload: Array<{
    key: string;
    criterion: string;
    kind: PointKind;
    label: string;
    samples: string[];
  }> = [];
  for (const rawCluster of denseArrayElements(clusters)) {
    const c = sanitizePointCluster(rawCluster);
    if (!c) continue;
    const samples: string[] = [];
    for (const id of c.lineIds.slice(0, 5)) {
      const line = safeMapGet<PointLine>(linesById, id);
      if (!isPlainRecord(line)) continue;
      const rawBody = ownProp(line, 'body');
      if (typeof rawBody !== 'string' || !rawBody) continue;
      const bounded = truncateUtf16Safe(rawBody, MAX_AI_TEXT_SCAN_CHARS);
      appendArrayElement(samples, bounded);
    }
    appendArrayElement(payload, {
      key: toWellFormedUtf16(c.key),
      criterion: toWellFormedUtf16(c.criterionKey ?? 'general'),
      kind: c.kind,
      label: c.label,
      samples,
    });
  }
  return [
    {
      role: 'system',
      content:
        'Bạn biên tập lại các cụm ưu/nhược điểm sản phẩm từ câu chữ thật của người mua sang Tiếng Việt ngắn gọn (5-150 ký tự). ' +
        'Chỉ gộp các cụm cùng criterion và cùng kind khi nói cùng một ý. ' +
        'Tuyệt đối không bịa con số, không đảo ngược phủ định, không nhắc điểm sao/thang điểm, không viết câu né tránh cho nhược điểm. ' +
        'Viết thêm verdict 1-2 câu tóm tắt đúng các cụm đã giữ (không ghi ngày hay số lượng review). Trả về JSON theo schema.',
    },
    {
      role: 'user',
      content: JSON.stringify({ criteria, clusters: payload }),
    },
  ];
}

export function parseProductPointsAiResponse(raw: string): {
  rewrites: AiClusterRewrite[];
  verdict: string | null;
} {
  if (typeof raw !== 'string') {
    throw new Error('Invalid product-points AI response: expected a JSON string.');
  }
  if (raw.length > MAX_LLM_RESPONSE_CHARS) {
    throw new Error('Invalid product-points AI response: response exceeds maximum allowed size.');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Invalid product-points AI response: empty response.');
  }
  if (exceedsJsonDepth(trimmed, MAX_JSON_DEPTH)) {
    throw new Error(
      'Invalid product-points AI response: JSON nesting depth exceeds maximum allowed.'
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed, (key, value) =>
      key !== '' && isUnsafeObjectKey(key) ? undefined : value
    );
  } catch (err) {
    throw new Error('Invalid product-points AI response: malformed JSON.', { cause: err });
  }
  if (!isPlainRecord(parsed)) {
    throw new Error('Invalid product-points AI response: expected a JSON object.');
  }
  const rawGroups = ownProp(parsed, 'groups');
  const rawVerdict = ownProp(parsed, 'verdict');
  const rewrites: AiClusterRewrite[] = [];
  for (const g of denseArrayElements(rawGroups, MAX_AI_REWRITE_GROUPS)) {
    if (!isPlainRecord(g)) continue;
    const rawKeys = ownProp(g, 'cluster_keys');
    const rawSentence = ownProp(g, 'sentence');
    const clusterKeys: string[] = [];
    for (const k of denseArrayElements(rawKeys, MAX_AI_CLUSTER_KEYS_PER_GROUP)) {
      if (typeof k === 'string' && !/\p{Cc}/u.test(k)) {
        appendArrayElement(clusterKeys, truncateUtf16Safe(k, MAX_CLUSTER_KEY_CHARS));
      }
    }
    appendArrayElement(rewrites, {
      clusterKeys,
      sentence:
        typeof rawSentence === 'string'
          ? truncateUtf16Safe(rawSentence, MAX_AI_TEXT_SCAN_CHARS)
          : null,
    });
  }
  return {
    rewrites,
    verdict:
      typeof rawVerdict === 'string' ? truncateUtf16Safe(rawVerdict, MAX_AI_TEXT_SCAN_CHARS) : null,
  };
}
