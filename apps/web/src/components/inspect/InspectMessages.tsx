import { getMessages } from 'next-intl/server';
import { pickClientMessages } from '@/lib/client-messages';
import {
  isPlainOrDelegatedRecord,
  safeIsArray,
  setOwnProperty,
} from '@/lib/client-guards';
import InspectMessagesProvider from './InspectMessagesProvider';

type Messages = Record<string, unknown>;

const MAX_DIFF_DEPTH = 16;

const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function safeOwnEntries(obj: Messages): Array<[string, unknown]> {
  let keys: string[];
  try {
    keys = Object.keys(obj);
  } catch {
    return [];
  }
  const entries: Array<[string, unknown]> = [];
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key)) continue;
    try {
      if (!Object.hasOwn(obj, key)) continue;
      entries.push([key, obj[key]]);
    } catch {
      continue;
    }
  }
  return entries;
}

function safeOwnProp(
  obj: Messages,
  key: string
): { has: boolean; value: unknown } {
  if (UNSAFE_KEYS.has(key)) return { has: false, value: undefined };
  try {
    if (!Object.hasOwn(obj, key)) return { has: false, value: undefined };
    return { has: true, value: obj[key] };
  } catch {
    return { has: false, value: undefined };
  }
}

function deepValuesEqual(
  a: unknown,
  b: unknown,
  depth = 0,
  seenA: Set<object> = new Set(),
  seenB: Set<object> = new Set()
): boolean {
  if (Object.is(a, b)) return true;
  if (depth >= MAX_DIFF_DEPTH) return false;
  if (safeIsArray(a) && safeIsArray(b)) {
    if (seenA.has(a) || seenB.has(b)) return false;
    let aLen = 0;
    let bLen = 0;
    try {
      aLen = a.length;
      bLen = b.length;
    } catch {
      return false;
    }
    if (aLen !== bLen) return false;
    seenA.add(a);
    seenB.add(b);
    try {
      for (let i = 0; i < aLen; i += 1) {
        let aHas = false;
        let bHas = false;
        let aItem: unknown;
        let bItem: unknown;
        try {
          aHas = Object.hasOwn(a, i);
          bHas = Object.hasOwn(b, i);
          if (aHas !== bHas) return false;
          if (!aHas) continue;
          aItem = a[i];
          bItem = b[i];
        } catch {
          return false;
        }
        if (!deepValuesEqual(aItem, bItem, depth + 1, seenA, seenB)) {
          return false;
        }
      }
      return true;
    } finally {
      seenA.delete(a);
      seenB.delete(b);
    }
  }
  if (isPlainOrDelegatedRecord(a) && isPlainOrDelegatedRecord(b)) {
    if (seenA.has(a) || seenB.has(b)) return false;
    const aEntries = safeOwnEntries(a);
    const bEntries = safeOwnEntries(b);
    if (aEntries.length !== bEntries.length) return false;
    seenA.add(a);
    seenB.add(b);
    try {
      for (let i = 0; i < aEntries.length; i += 1) {
        const [key, aVal] = aEntries[i]!;
        const bProp = safeOwnProp(b, key);
        if (
          !bProp.has ||
          !deepValuesEqual(aVal, bProp.value, depth + 1, seenA, seenB)
        ) {
          return false;
        }
      }
      return true;
    } finally {
      seenA.delete(a);
      seenB.delete(b);
    }
  }
  return false;
}

function subtractSharedMessages(
  source: Messages,
  shared?: Messages | null,
  depth = 0,
  seen: Set<object> = new Set()
): Messages {
  if (
    !isPlainOrDelegatedRecord(source) ||
    depth >= MAX_DIFF_DEPTH ||
    seen.has(source)
  ) {
    return {};
  }
  const hasShared = isPlainOrDelegatedRecord(shared);
  const out: Messages = {};
  seen.add(source);
  try {
    for (const [key, val] of safeOwnEntries(source)) {
      const inherited = hasShared
        ? safeOwnProp(shared, key)
        : { has: false, value: undefined };
      if (isPlainOrDelegatedRecord(val)) {
        if (seen.has(val) || depth + 1 >= MAX_DIFF_DEPTH) continue;
        if (inherited.has && isPlainOrDelegatedRecord(inherited.value)) {
          const nestedDelta = subtractSharedMessages(
            val,
            inherited.value,
            depth + 1,
            seen
          );
          if (Object.keys(nestedDelta).length > 0) {
            setOwnProperty(out, key, nestedDelta);
          }
        } else {
          setOwnProperty(
            out,
            key,
            subtractSharedMessages(val, undefined, depth + 1, seen)
          );
        }
        continue;
      }
      if (inherited.has && deepValuesEqual(val, inherited.value, depth)) {
        continue;
      }
      setOwnProperty(out, key, val);
    }
  } finally {
    seen.delete(source);
  }
  return out;
}

// Verified server-only (SEO metadata) and unused keys in `inspect` that are
// never read by `DeepInspectWorkspace`, `DeepInspectSsrFacade`,
// `OriginCodeVerifierPanel`, `OriginCatalogMatchCard`, or
// `CameraBarcodeScannerModal` (DOS/Rate#4804).
// Note: all 36 `priceVerdict` keys (11 `discountVerdictCopy` + 25 EU Omnibus
// `o*` keys read by `formatOmnibusAuditCopy` in `DeepInspectWorkspace` and
// `DeepInspectSsrFacade`), plus all `originCatalog*`, `originCatalogDosChain*`,
// and `originImageError*` keys, are actively read on `/inspect` and preserved.
export const INSPECT_SERVER_ONLY_KEYS: ReadonlySet<string> = new Set([
  'metaTitle',
  'metaDescription',
  'sabotageLabel',
  'totalAuditedLabel',
  'originQrUrlProtocolLabel',
]);

/**
 * Picks ONLY the `/inspect` client message delta by subtracting
 * `CLIENT_MESSAGE_SCOPES.shared` (`rate.nav`, `rate.assistant`,
 * `errors.global`, `compare.*`, `deals.radarBadge*`, `watchlist.quickToggle*`,
 * `starRating`) already serialized by `LocaleLayout`, and omitting verified
 * server-only/unused `inspect` keys (DOS/Rate#4626, DOS/Rate#4804).
 */
export function pickInspectClientMessages(messages: Messages): Messages {
  if (!isPlainOrDelegatedRecord(messages)) return {};
  const picked = pickClientMessages(messages, 'inspect');
  const shared = pickClientMessages(messages, 'shared');
  const delta = subtractSharedMessages(picked, shared);

  const inspectProp = safeOwnProp(delta, 'inspect');
  if (inspectProp.has && isPlainOrDelegatedRecord(inspectProp.value)) {
    const prunedInspect: Messages = {};
    let count = 0;
    for (const [key, val] of safeOwnEntries(inspectProp.value)) {
      if (INSPECT_SERVER_ONLY_KEYS.has(key)) continue;
      setOwnProperty(prunedInspect, key, val);
      count += 1;
    }
    if (count > 0) {
      setOwnProperty(delta, 'inspect', prunedInspect);
    } else {
      delete delta.inspect;
    }
  }

  return delta;
}

/**
 * Scoped delta message provider for `/inspect`. Avoids re-serializing
 * `LocaleLayout`'s ~7.4 KB `shared` message bundle in RSC Flight HTML while
 * supplying `inspect`, `priceVerdict`, `analyzerCopy`, `watchlist` button
 * keys, and `productDetail.offersUnavailable*`/`offersDiscontinued*` merged
 * on the client via `InspectMessagesProvider` (DOS/Rate#4626).
 */
export default async function InspectMessages({
  children,
}: {
  readonly children: React.ReactNode;
}) {
  const messages = (await getMessages()) as Record<string, unknown>;
  const delta = pickInspectClientMessages(messages);
  return (
    <InspectMessagesProvider messages={delta}>
      {children}
    </InspectMessagesProvider>
  );
}
