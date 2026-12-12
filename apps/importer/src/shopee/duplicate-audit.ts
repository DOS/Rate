/**
 * Pure logic of `audit:duplicates` (DOS/Rate#3641): published masters that share a strong source
 * id, grouped, with a survivor proposal and a verdict. No I/O here; `jobs/audit-duplicates.ts`
 * reads the database and prints.
 *
 * Why: 88 shared Overture ids sat in Production for 9 days (DOS/Rate#3636) because the E4 ingest
 * matched on its own `place_key` only. This finds that class of copy within a day, whichever
 * path made it.
 *
 * A strong id is one that names the real-world thing, not its text: the Overture, OSM, Mytour
 * and Pasgo record ids and the Google place_id for places, the GTIN for products, the official
 * site's host for organisations. Two published masters with one strong id are the same thing
 * unless the data says otherwise (a second, different id of the same kind, coordinates over
 * 50 m apart).
 */
import {
  MAX_DUPLICATE_DISTANCE_METERS,
  UNRESOLVED_PROVINCE_CODE,
  distanceMeters,
} from './place-identity.js';

export type EntityKind = 'place' | 'product' | 'organization';
export type StrongIdKind =
  'overture' | 'osm' | 'google_place_id' | 'mytour' | 'pasgo' | 'gtin' | 'domain';

/**
 * The strong id kinds read from `place_details.source_ids`, in report order. The Google place id
 * is a column of its own (`place_details.google_place_id`), read separately.
 */
export const PLACE_SOURCE_ID_KINDS: readonly StrongIdKind[] = [
  'overture',
  'osm',
  'mytour',
  'pasgo',
];

export interface StrongId {
  readonly kind: StrongIdKind;
  /** Normalised: the key two masters are compared by. */
  readonly value: string;
}

export interface AuditMaster {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly entityKind: EntityKind;
  readonly createdAt: string;
  /** Places only; '' for the rest. */
  readonly provinceCode: string;
  readonly address: string | null;
  readonly lat: number | null;
  readonly lng: number | null;
  readonly ids: readonly StrongId[];
  /** Filled for group members only. */
  readonly reviews: number;
  readonly citations: number;
  readonly priceAlerts: number;
  readonly listings: number;
}

export type Verdict = 'clear_cut' | 'has_content' | 'not_provably_same';

export interface DuplicateGroup {
  readonly entityKind: EntityKind;
  readonly sharedIds: readonly StrongId[];
  readonly survivor: AuditMaster;
  readonly copies: readonly AuditMaster[];
  readonly verdict: Verdict;
  readonly reasons: readonly string[];
  /** Largest distance from the survivor to a copy, in metres (places with coordinates). */
  readonly maxDistanceMeters: number | null;
}

const SHARED_HOSTS: ReadonlySet<string> = new Set([
  'facebook.com',
  'fb.com',
  'fb.me',
  'instagram.com',
  'tiktok.com',
  'youtube.com',
  'youtu.be',
  'google.com',
  'goo.gl',
  'g.page',
  'linktr.ee',
  'zalo.me',
  'shopee.vn',
  'lazada.vn',
  'tiki.vn',
  'sendo.vn',
  'wixsite.com',
  'blogspot.com',
  'wordpress.com',
  'vercel.app',
  'github.io',
]);

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F-\u009F]/;

/** The comparable form of a strong id, or null when the raw value cannot serve as one. */
export function normalizeStrongId(kind: StrongIdKind, raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (text === '' || text.length > 300 || CONTROL_CHARS_RE.test(text)) return null;
  if (kind === 'gtin') {
    const digits = text.replace(/[\s-]/g, '');
    if (!/^\d+$/.test(digits) || ![8, 12, 13, 14].includes(digits.length)) return null;
    if (/^0+$/.test(digits)) return null;
    return digits.padStart(14, '0');
  }
  if (kind === 'domain') {
    let host: string;
    try {
      host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`).hostname;
    } catch {
      return null;
    }
    host = host
      .toLowerCase()
      .replace(/\.$/, '')
      .replace(/^www\./, '');
    if (!host.includes('.')) return null;
    for (const shared of SHARED_HOSTS) {
      if (host === shared || host.endsWith(`.${shared}`)) return null;
    }
    return host;
  }
  return kind === 'overture' ? text.toLowerCase() : text;
}

/** Normalised ids from raw values, dropping the unusable and repeated ones. */
export function collectStrongIds(
  raw: ReadonlyArray<{ kind: StrongIdKind; value: unknown }>
): StrongId[] {
  const seen = new Set<string>();
  const out: StrongId[] = [];
  for (const entry of raw) {
    const value = normalizeStrongId(entry.kind, entry.value);
    if (value === null) continue;
    const key = `${entry.kind}\u0000${value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ kind: entry.kind, value });
  }
  return out;
}

const isResolved = (m: AuditMaster): boolean =>
  m.provinceCode !== '' && m.provinceCode !== UNRESOLVED_PROVINCE_CODE;

/**
 * The master that stays: a resolved province first, then the oldest, then the slug. The same
 * rule as `pickPlaceSurvivor` (DOS/Rate#2974), for every kind of master; a test pins the two
 * together. Products and organisations have no province, so they compare on age and slug alone.
 */
export function pickSurvivor(members: readonly AuditMaster[]): AuditMaster {
  if (members.length === 0) throw new Error('pickSurvivor needs at least one master');
  const resolvedMatters = members.some(m => m.entityKind === 'place');
  // A master with no created_at is never the oldest.
  const age = (m: AuditMaster): string => (m.createdAt === '' ? '\uffff' : m.createdAt);
  return [...members].sort(
    (a, b) =>
      (resolvedMatters ? Number(isResolved(b)) - Number(isResolved(a)) : 0) ||
      (age(a) < age(b) ? -1 : age(a) > age(b) ? 1 : 0) ||
      (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0)
  )[0]!;
}

function metersBetween(a: AuditMaster, b: AuditMaster): number | null {
  if (a.lat === null || a.lng === null || b.lat === null || b.lng === null) return null;
  return distanceMeters({ lat: a.lat, lng: a.lng }, { lat: b.lat, lng: b.lng });
}

/**
 * Connected components of masters that share a strong id (same kind of entity, same id kind and
 * value), of 2 or more. Components, not one set per id: a (overture o1), b (o1 and osm n1) and
 * c (osm n1) are one finding with one survivor, so no master is both a copy and a survivor.
 * `sharedIds` are the ids held by two or more members of the component.
 */
export function findSharedIdMemberSets(
  masters: readonly AuditMaster[]
): Array<{ members: AuditMaster[]; sharedIds: StrongId[] }> {
  const byKey = new Map<string, { id: StrongId; members: Map<string, AuditMaster> }>();
  for (const master of masters) {
    for (const id of master.ids) {
      const key = `${master.entityKind}\u0000${id.kind}\u0000${id.value}`;
      let bucket = byKey.get(key);
      if (!bucket) {
        bucket = { id, members: new Map() };
        byKey.set(key, bucket);
      }
      bucket.members.set(master.id, master);
    }
  }
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let root = x;
    while (parent.get(root) !== root) root = parent.get(root)!;
    parent.set(x, root);
    return root;
  };
  const shared = [...byKey.values()].filter(b => b.members.size >= 2);
  for (const { members } of shared) {
    for (const id of members.keys()) if (!parent.has(id)) parent.set(id, id);
    const [first, ...rest] = [...members.keys()];
    for (const other of rest) parent.set(find(other), find(first!));
  }
  const byRoot = new Map<string, { members: Map<string, AuditMaster>; sharedIds: StrongId[] }>();
  for (const { id, members } of shared) {
    const root = find([...members.keys()][0]!);
    let comp = byRoot.get(root);
    if (!comp) {
      comp = { members: new Map(), sharedIds: [] };
      byRoot.set(root, comp);
    }
    for (const [mid, m] of members) comp.members.set(mid, m);
    comp.sharedIds.push(id);
  }
  return [...byRoot.values()].map(c => ({
    members: [...c.members.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    sharedIds: c.sharedIds,
  }));
}

/**
 * The verdict for one group.
 * - `not_provably_same`: a copy sits over 50 m from the survivor (places), or the survivor and a
 *   copy carry two different ids of one kind (two Overture ids): the shared id may be a
 *   coincidence of the source, so nothing is proposed.
 * - `has_content`: a copy has reviews or expert citations of its own. A merge must say what
 *   happens to them (DOS/Rate#3636), so it needs a person.
 * - `clear_cut`: the rest. Listings and price alerts on a copy are shown, not blocking: the
 *   apply job moves them.
 */
export function classifyGroup(
  members: readonly AuditMaster[],
  sharedIds: readonly StrongId[]
): DuplicateGroup {
  const survivor = pickSurvivor(members);
  const copies = members.filter(m => m.id !== survivor.id);
  const reasons: string[] = [];
  let maxDistance: number | null = null;
  let notSame = false;

  for (const copy of copies) {
    const meters = metersBetween(survivor, copy);
    if (meters !== null) {
      maxDistance = maxDistance === null ? meters : Math.max(maxDistance, meters);
      if (meters > MAX_DUPLICATE_DISTANCE_METERS) {
        notSame = true;
        reasons.push(`${copy.slug} is ${Math.round(meters)} m from the survivor`);
      }
    }
    for (const kind of new Set(survivor.ids.map(i => i.kind))) {
      const mine = survivor.ids.filter(i => i.kind === kind).map(i => i.value);
      const theirs = copy.ids.filter(i => i.kind === kind).map(i => i.value);
      if (theirs.length > 0 && !theirs.some(v => mine.includes(v))) {
        notSame = true;
        reasons.push(`${copy.slug} has a different ${kind} id`);
      }
    }
  }
  if (notSame) {
    return {
      entityKind: survivor.entityKind,
      sharedIds,
      survivor,
      copies,
      verdict: 'not_provably_same',
      reasons,
      maxDistanceMeters: maxDistance,
    };
  }
  for (const copy of copies) {
    if (copy.reviews > 0) reasons.push(`${copy.slug} has ${copy.reviews} review(s)`);
    if (copy.citations > 0) reasons.push(`${copy.slug} has ${copy.citations} expert citation(s)`);
  }
  const verdict: Verdict = reasons.length > 0 ? 'has_content' : 'clear_cut';
  return {
    entityKind: survivor.entityKind,
    sharedIds,
    survivor,
    copies,
    verdict,
    reasons,
    maxDistanceMeters: maxDistance,
  };
}

export function planDuplicateGroups(masters: readonly AuditMaster[]): DuplicateGroup[] {
  return findSharedIdMemberSets(masters)
    .map(({ members, sharedIds }) => classifyGroup(members, sharedIds))
    .sort((a, b) =>
      a.survivor.slug < b.survivor.slug ? -1 : a.survivor.slug > b.survivor.slug ? 1 : 0
    );
}

/** A published product master with no listing: where its listing went is what the audit looks for. */
export interface EmptiedMasterCandidate {
  readonly id: string;
  readonly modelKey: string;
  readonly slug: string;
  /** `platform:externalId` of the listing the master was created from (`metadata`), or null. */
  readonly sourceListing: string | null;
  /** `metadata.rekeyed_into`: the model key a re-key moved the master's listings to, or null. */
  readonly rekeyedInto: string | null;
}

/** A product master of any status, with how many listings it holds. */
export interface ProductMasterState {
  readonly id: string;
  readonly modelKey: string;
  readonly slug: string;
  readonly status: string;
  readonly listings: number;
}

export interface EmptiedMaster {
  readonly oldKey: string;
  readonly oldSlug: string;
  readonly survivorKey: string;
  readonly survivorSlug: string;
  /** How the survivor was found: the source listing now sits on it, or a `rekeyed_into` marker. */
  readonly via: 'source_listing' | 'rekeyed_into';
}

export interface EmptiedMasterBlocked {
  readonly oldKey: string;
  readonly survivorKey: string;
  readonly reason: string;
}

export interface EmptiedMasterPlan {
  readonly pairs: readonly EmptiedMaster[];
  readonly blocked: readonly EmptiedMasterBlocked[];
}

/**
 * Published product masters left with no listing because their listing moved to another master
 * (DOS/Rate#3681, found by DOS/Rate#3674: a re-key added a size to the key and left the first
 * master and its Item published and empty). A master with no listing and no sign of a move is not
 * reported: a directory allows a master with no offers. The survivor is the master that now holds
 * the listing (or the `rekeyed_into` key); the survivor is whoever holds the listing, so a listing
 * mis-clustered onto an unrelated master gives a wrong pair: read each pair before `--apply
 * --expect`. A survivor that is not published, or holds no listing
 * itself, blocks the pair, as a merge into it would leave the page empty too.
 */
export function planEmptiedMasters(input: {
  candidates: readonly EmptiedMasterCandidate[];
  masters: readonly ProductMasterState[];
  /** `platform:externalId` -> id of the master that holds that listing now. */
  listingOwner: ReadonlyMap<string, string>;
}): EmptiedMasterPlan {
  const byId = new Map(input.masters.map(m => [m.id, m]));
  const byKey = new Map(input.masters.map(m => [m.modelKey, m]));
  const pairs: EmptiedMaster[] = [];
  const blocked: EmptiedMasterBlocked[] = [];
  for (const c of input.candidates) {
    let survivor: ProductMasterState | undefined;
    let via: EmptiedMaster['via'] = 'source_listing';
    const ownerId = c.sourceListing ? input.listingOwner.get(c.sourceListing) : undefined;
    if (ownerId !== undefined && ownerId !== c.id) survivor = byId.get(ownerId);
    if (!survivor && c.rekeyedInto && c.rekeyedInto !== c.modelKey) {
      survivor = byKey.get(c.rekeyedInto);
      via = 'rekeyed_into';
    }
    if (!survivor || survivor.id === c.id) continue;
    if (survivor.status !== 'published') {
      blocked.push({
        oldKey: c.modelKey,
        survivorKey: survivor.modelKey,
        reason: `the survivor is ${survivor.status || 'not published'}`,
      });
    } else if (survivor.listings === 0) {
      blocked.push({
        oldKey: c.modelKey,
        survivorKey: survivor.modelKey,
        reason: 'the survivor holds no listing either',
      });
    } else {
      pairs.push({
        oldKey: c.modelKey,
        oldSlug: c.slug,
        survivorKey: survivor.modelKey,
        survivorSlug: survivor.slug,
        via,
      });
    }
  }
  const byOld = (a: { oldKey: string }, b: { oldKey: string }) => a.oldKey.localeCompare(b.oldKey);
  return { pairs: pairs.sort(byOld), blocked: blocked.sort(byOld) };
}

export interface OrphanCitations {
  /** Expert citations that point at an archived master. */
  readonly count: number;
  /** Archived masters those citations belong to. */
  readonly masters: number;
}

export interface DuplicateAuditReport {
  readonly generatedAt: string;
  /** Published masters scanned, and how many of them carry each strong id kind. */
  readonly scanned: Readonly<Record<EntityKind, number>>;
  readonly carrying: Readonly<Partial<Record<StrongIdKind, number>>>;
  readonly groups: readonly DuplicateGroup[];
  readonly counts: Readonly<Record<Verdict, number>>;
  /** `copy=survivor` slugs for the places of `clear_cut` groups: the input of place-merges-apply. */
  readonly pairs: readonly string[];
  /** The same for `has_content` groups: needs a decision before it is applied. */
  readonly pairsNeedingDecision: readonly string[];
  readonly orphanCitations: OrphanCitations;
  /** Published masters emptied by a re-key, each with its survivor (DOS/Rate#3681). */
  readonly emptiedMasters: readonly EmptiedMaster[];
  readonly emptiedBlocked: readonly EmptiedMasterBlocked[];
  /** `old_key=survivor_key` for `rekey-previous-slugs --pairs`: the merge path of the re-key job. */
  readonly rekeyPairs: readonly string[];
}

const pairLines = (groups: readonly DuplicateGroup[], verdict: Verdict): string[] =>
  groups
    .filter(g => g.verdict === verdict && g.entityKind === 'place')
    .flatMap(g => g.copies.map(c => `${c.slug}=${g.survivor.slug}`));

export function buildReport(input: {
  generatedAt: string;
  masters: readonly AuditMaster[];
  orphanCitations: OrphanCitations;
  groups?: readonly DuplicateGroup[];
  emptied?: EmptiedMasterPlan;
}): DuplicateAuditReport {
  const groups = input.groups ?? planDuplicateGroups(input.masters);
  const emptied = input.emptied ?? { pairs: [], blocked: [] };
  const scanned: Record<EntityKind, number> = { place: 0, product: 0, organization: 0 };
  const carrying: Partial<Record<StrongIdKind, number>> = {};
  for (const m of input.masters) {
    scanned[m.entityKind] += 1;
    for (const kind of new Set(m.ids.map(i => i.kind))) carrying[kind] = (carrying[kind] ?? 0) + 1;
  }
  const counts: Record<Verdict, number> = { clear_cut: 0, has_content: 0, not_provably_same: 0 };
  for (const g of groups) counts[g.verdict] += 1;
  return {
    generatedAt: input.generatedAt,
    scanned,
    carrying,
    groups,
    counts,
    pairs: pairLines(groups, 'clear_cut'),
    pairsNeedingDecision: pairLines(groups, 'has_content'),
    orphanCitations: input.orphanCitations,
    emptiedMasters: emptied.pairs,
    emptiedBlocked: emptied.blocked,
    rekeyPairs: emptied.pairs.map(p => `${p.oldKey}=${p.survivorKey}`),
  };
}

const describeMaster = (m: AuditMaster): string =>
  `${m.slug} (${m.createdAt.slice(0, 10)}, ${m.reviews} reviews, ${m.citations} citations, ${m.priceAlerts} alerts, ${m.listings} listings)`;

export function formatMarkdown(report: DuplicateAuditReport): string {
  const lines: string[] = [];
  lines.push(`# Duplicate audit (${report.generatedAt.slice(0, 10)})`, '');
  lines.push(
    `Scanned ${report.scanned.place} places, ${report.scanned.product} products, ${report.scanned.organization} organizations (published).`
  );
  const carrying = Object.entries(report.carrying)
    .map(([kind, n]) => `${kind} ${n}`)
    .join(', ');
  lines.push(`Masters carrying a strong id: ${carrying || 'none'}.`, '');
  lines.push(
    `Groups: ${report.groups.length} (clear-cut ${report.counts.clear_cut}, has content ${report.counts.has_content}, not provably the same ${report.counts.not_provably_same}).`
  );
  lines.push(
    `Orphan expert citations (on archived masters): ${report.orphanCitations.count} on ${report.orphanCitations.masters} master(s). Count only.`,
    ''
  );
  const sections: Array<[Verdict, string]> = [
    ['clear_cut', 'Clear-cut'],
    ['has_content', 'Has content on a copy (needs a decision)'],
    ['not_provably_same', 'Not provably the same entity'],
  ];
  for (const [verdict, title] of sections) {
    const groups = report.groups.filter(g => g.verdict === verdict);
    if (groups.length === 0) continue;
    lines.push(`## ${title} (${groups.length})`, '');
    for (const g of groups) {
      const ids = g.sharedIds.map(i => `${i.kind}:${i.value}`).join(', ');
      const meters =
        g.maxDistanceMeters === null ? 'no coordinates' : `${Math.round(g.maxDistanceMeters)} m`;
      lines.push(`- ${g.entityKind}, shared ${ids}; farthest copy ${meters}`);
      lines.push(`  - keep ${describeMaster(g.survivor)}`);
      for (const c of g.copies) lines.push(`  - copy ${describeMaster(c)}`);
      for (const r of g.reasons) lines.push(`  - ${r}`);
    }
    lines.push('');
  }
  lines.push(
    `Published product masters emptied by a re-key: ${report.emptiedMasters.length} (blocked ${report.emptiedBlocked.length}).`,
    ''
  );
  if (report.emptiedMasters.length > 0) {
    lines.push('## Emptied masters (listing moved to another key)', '');
    for (const e of report.emptiedMasters) {
      lines.push(`- ${e.oldSlug} has no listing; it sits on ${e.survivorSlug} (${e.via})`);
    }
    lines.push(
      '',
      '## Pairs for rekey-previous-slugs --pairs (`old_key=survivor_key`)',
      '',
      '```',
      ...report.rekeyPairs,
      '```',
      ''
    );
  }
  for (const b of report.emptiedBlocked) {
    lines.push(`- blocked: ${b.oldKey} -> ${b.survivorKey}: ${b.reason}`);
  }
  if (report.emptiedBlocked.length > 0) lines.push('');
  lines.push('## Pairs for place-merges-apply (clear-cut places, `copy=survivor`)', '', '```');
  lines.push(...report.pairs, '```', '');
  if (report.pairsNeedingDecision.length > 0) {
    lines.push('## Pairs that need a decision first (copy has reviews or citations)', '', '```');
    lines.push(...report.pairsNeedingDecision, '```', '');
  }
  return lines.join('\n');
}

export function formatPairs(report: DuplicateAuditReport): string {
  return report.pairs.join('\n');
}

/** `old_key=survivor_key` per line: the input of `rekey-previous-slugs --pairs` (comma-join it). */
export function formatRekeyPairs(report: DuplicateAuditReport): string {
  return report.rekeyPairs.join('\n');
}
