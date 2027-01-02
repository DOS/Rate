/**
 * Official logos for organizations, their services, and the places of a chain (DOS/Rate#3554).
 *
 * All 97 published organizations and all 290 published services had no picture, so their pages
 * show the default icon. This job takes each organization's logo from its OWN website (the
 * `source_url` the importer stored; see logo-picker.ts for the order of the sources and what is
 * rejected), never from a logo site or an image search. Pictures are hotlinked, as product pictures
 * are: the URL goes into `images` and `thumbnail` of `rate.master_products` and of its `rate.items`
 * row, and the source into `metadata.image_source`.
 *
 * - An organization takes its own logo.
 * - A service takes the logo of the organization that offers it (the model key's first part names
 *   the provider; a brand that begins with the service's brand is the fallback).
 * - A published place that belongs to a chain (the brand or the branch group names the
 *   organization) takes the chain's logo until it has a photo of its own: only a place with no
 *   picture is touched, and `metadata.image_source.kind = 'official_logo'` marks the logo so a later
 *   photo job can replace it.
 * - A master that already has a picture is never changed. An organization with no official site, an
 *   unreachable site or no usable logo is listed, not guessed.
 *
 * Usage (from apps/importer, with the target database's env loaded):
 *   pnpm exec tsx src/shopee/jobs/set-official-logos.ts                          (dry run: counts, samples, the lists)
 *   pnpm exec tsx src/shopee/jobs/set-official-logos.ts --apply --expect <n>     (n = masters to change; snapshot first)
 *   ... --only <model_key,...>   Plans only these masters (the dry run prints the list to paste); a key that is no published organization, service or place fails.
 *   pnpm exec tsx src/shopee/jobs/set-official-logos.ts --revert <snapshot>      (dry run of the revert)
 *   pnpm exec tsx src/shopee/jobs/set-official-logos.ts --revert <snapshot> --apply --expect <n>
 *       [--snapshot-dir <dir>]
 *
 * An apply fetches the sites again, so it can differ from the dry run: `--expect` must match the
 * plan it just made, and the job stops before the first write when it does not. Every write is
 * guarded by the state the plan read (the master's `updated_at`, an empty `thumbnail`), so a row
 * that changed since is skipped and reported. A revert puts back each row's snapshot only where
 * the row still holds the logo this job wrote: its `metadata.image_source` records that logo write,
 * and its Item is put back only while it still belongs to the master. A snapshot whose previous
 * pictures are not https URLs is refused. Unknown, repeated or `--flag=value` arguments fail, and
 * so does a snapshot or report path that goes through a symbolic link.
 */
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import { createImporterLogger } from '../logger.js';
import { assertOnlyKnown, onlyHint, parseOnlyList } from '../only-filter.js';
import {
  brandTokensOf,
  extractLogoCandidates,
  hitsBrand,
  isAggregatorHost,
  pickLogo,
  pickPinnedLogo,
  type LogoPickResult,
  type LogoRejection,
  type LogoSource,
  type PickedLogo,
} from '../logo-picker.js';
import { fetchImageBytes, fetchPage } from '../official-site-fetch.js';
import type { RateSupabaseClient } from '../types.js';
import {
  DEFAULT_SNAPSHOT_DIR,
  createRateSupabaseClientFromEnv,
  describeDbError,
} from './rekey-previous-slugs.js';

const logger = createImporterLogger('SetOfficialLogosJob');

const PAGE_SIZE = 1000;
export const MAX_OFFICIAL_LOGO_PAGES = 1_000;
const IN_CHUNK = 100;
const FETCH_CONCURRENCY = 4;
const MAX_FETCH_CONCURRENCY = 32;
const MAX_CLI_ARG_LENGTH = 4096;
/** A pinned plan lists every model_key it approves, so `--only` may be long. */
const MAX_ONLY_ARG_LENGTH = 65_536;
const MAX_CREATED_AT_LENGTH = 64;
const MAX_SNAPSHOT_DEPTH = 64;
const MAX_SAMPLES = 10;

export type LogoEntity = 'organization' | 'service' | 'place';

/** A C0/C1 control character, or a UTF-16 surrogate without its pair (`\p{Cs}` under the `u` flag). */
const UNSAFE_TEXT = /[\p{Cc}\p{Cs}]/u;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The table's own entry: a key such as `toString` never finds what `Object.prototype` holds. */
function ownEntry<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/* ------------------------------------------------------------------------------------------ */
/* Arguments                                                                                  */
/* ------------------------------------------------------------------------------------------ */

export interface LogoArgs {
  readonly apply: boolean;
  readonly expect?: number;
  readonly snapshotDir?: string;
  readonly revert?: string;
  /** Dry run only: also write every organization's pick (and why the others failed) as JSON here. */
  readonly reportJson?: string;
  /** Plans only the published masters with these model_keys (the keys a dry run printed). */
  readonly only?: readonly string[];
}

export function parseLogoArgs(argv: readonly string[]): LogoArgs {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const valued = new Set(['--expect', '--snapshot-dir', '--revert', '--report-json', '--only']);
  const paths = new Set(['--snapshot-dir', '--revert', '--report-json']);
  for (let i = 0; i < argv.length; i++) {
    if (typeof argv[i] !== 'string') throw new Error(`argument ${i + 1} is not a string`);
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--apply') {
      if (flags.has(arg)) throw new Error(`${arg} is repeated`);
      flags.add(arg);
    } else if (valued.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      const maxLength = arg === '--only' ? MAX_ONLY_ARG_LENGTH : MAX_CLI_ARG_LENGTH;
      if (value.length > maxLength || UNSAFE_TEXT.test(value)) {
        throw new Error(
          `${arg} has a value that is too long or holds a control character or a lone surrogate`
        );
      }
      if (paths.has(arg) && value.trim() === '') throw new Error(`${arg} needs a path`);
      if (values.has(arg)) throw new Error(`${arg} is repeated`);
      values.set(arg, value);
      i++;
    } else {
      throw new Error(`unknown or malformed argument ${JSON.stringify(arg)}`);
    }
  }
  const apply = flags.has('--apply');
  let expect: number | undefined;
  const expectRaw = values.get('--expect');
  if (expectRaw !== undefined) {
    if (!/^\d+$/.test(expectRaw) || !Number.isSafeInteger(Number(expectRaw))) {
      throw new Error(`--expect needs a whole number, got ${JSON.stringify(expectRaw)}`);
    }
    expect = Number(expectRaw);
  }
  if (apply && expect === undefined) throw new Error('--apply needs --expect <masters>');
  if (!apply && expect !== undefined) throw new Error('--expect only goes with --apply');
  if (!apply && values.has('--snapshot-dir')) {
    throw new Error('--snapshot-dir only goes with --apply');
  }
  const revert = values.get('--revert');
  if (revert !== undefined && values.has('--snapshot-dir')) {
    throw new Error('--revert reads a snapshot: it takes no --snapshot-dir');
  }
  if (values.has('--report-json') && (apply || revert !== undefined)) {
    throw new Error('--report-json only goes with a dry run of the plan');
  }
  if (values.has('--only') && revert !== undefined) {
    throw new Error('--revert reads a snapshot: it takes no --only');
  }
  const only = values.has('--only') ? parseOnlyList(values.get('--only')!) : undefined;
  return {
    apply,
    ...(only !== undefined ? { only } : {}),
    ...(values.has('--report-json') ? { reportJson: values.get('--report-json')! } : {}),
    ...(expect !== undefined ? { expect } : {}),
    ...(values.has('--snapshot-dir') ? { snapshotDir: values.get('--snapshot-dir')! } : {}),
    ...(revert !== undefined ? { revert } : {}),
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Store                                                                                      */
/* ------------------------------------------------------------------------------------------ */

export interface LogoMasterRow {
  readonly id: string;
  readonly model_key: string;
  readonly name: string;
  readonly brand: string;
  readonly entity_type: LogoEntity;
  readonly item_id: string | null;
  readonly images: readonly string[];
  readonly thumbnail: string | null;
  readonly metadata: Record<string, unknown>;
  readonly updated_at: string;
  /** Places only: the chain's branch group and the place's own website. */
  readonly branch_group_key: string | null;
  readonly website: string | null;
}

export interface LogoItemRow {
  readonly id: string;
  readonly images: readonly string[];
  readonly thumbnail: string | null;
}

export interface LogoWrite {
  readonly masterId: string;
  readonly itemId: string | null;
  readonly entityType: LogoEntity;
  readonly modelKey: string;
  readonly name: string;
  readonly ownerKey: string;
  readonly logoUrl: string;
  readonly imageSource: Record<string, unknown>;
  readonly previous: {
    readonly master: {
      readonly images: readonly string[];
      readonly thumbnail: string | null;
      readonly metadata: Record<string, unknown>;
      readonly updated_at: string;
    };
    readonly item: { readonly images: readonly string[]; readonly thumbnail: string | null } | null;
  };
}

export interface LogoStore {
  listMasters(): Promise<LogoMasterRow[]>;
  listItems(ids: readonly string[]): Promise<Map<string, LogoItemRow>>;
  /** Returns how many master rows and item rows changed (a guard that no longer holds changes none). */
  writeLogo(w: LogoWrite): Promise<{ master: number; item: number }>;
  restoreLogo(w: LogoWrite): Promise<{ master: number; item: number }>;
}

/* ------------------------------------------------------------------------------------------ */
/* Matching                                                                                   */
/* ------------------------------------------------------------------------------------------ */

/** Lower case, no accents, only letters and digits: "Wayne's Coffee" and "Waynes Coffee" agree. */
export function compactName(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

const MIN_PREFIX_LEN = 5;

interface OrgIndex {
  /** Compact full names (brand, name, chain key, key part) to organizations. */
  readonly byKey: Map<string, LogoMasterRow[]>;
  /** Compact LEADING WORDS of a name ("hsbc" for "HSBC Việt Nam") to organizations, whole words only. */
  readonly byLeadingWords: Map<string, LogoMasterRow[]>;
  readonly orgs: readonly LogoMasterRow[];
}

/** Lower case, no accents, split into words. */
function wordsOf(value: string): string[] {
  return value
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function orgRawNames(org: LogoMasterRow): string[] {
  const chain = org.metadata.chain_cluster_key;
  const second = org.model_key.split(':')[1] ?? '';
  return [org.brand, org.name, typeof chain === 'string' ? chain : '', second.replace(/-/g, ' ')];
}

export function buildOrgIndex(orgs: readonly LogoMasterRow[]): OrgIndex {
  const byKey = new Map<string, LogoMasterRow[]>();
  const byLeadingWords = new Map<string, LogoMasterRow[]>();
  const put = (map: Map<string, LogoMasterRow[]>, key: string, org: LogoMasterRow): void => {
    const rows = map.get(key) ?? [];
    if (!rows.includes(org)) map.set(key, [...rows, org]);
  };
  for (const org of orgs) {
    for (const name of orgRawNames(org)) {
      const words = wordsOf(name);
      if (words.length === 0) continue;
      put(byKey, words.join(''), org);
      for (let n = 1; n < words.length; n += 1)
        put(byLeadingWords, words.slice(0, n).join(''), org);
    }
  }
  return { byKey, byLeadingWords, orgs };
}

function modelKeyPrefix(modelKey: string): string {
  const colon = modelKey.indexOf(':');
  return colon > 0 ? modelKey.slice(0, colon).trim().toLowerCase() : '';
}

function modelKeySecond(modelKey: string): string {
  const parts = modelKey.split(':');
  return (parts[1] ?? '').trim().toLowerCase();
}

function isRealEstateProjectPlace(place: LogoMasterRow): boolean {
  return modelKeyPrefix(place.model_key) === 're-prj';
}

function isBankBranchPlace(place: LogoMasterRow): boolean {
  const prefix = modelKeyPrefix(place.model_key);
  if (!prefix || prefix === 'place' || prefix === 're-prj') return false;
  return modelKeySecond(place.model_key).startsWith('bank-branch-');
}

/**
 * Explicit, fail-closed domain compatibility between a place and an organization (DOS/Rate#3554).
 * Prevents cross-domain false matches such as a primary school (`place:*`) inheriting the logo of
 * a construction contractor (`re-con:*`) that shares a common name ("Hoa Binh").
 *
 * - `re-dev:*` (real estate developers) -> `re-prj:*` project places only.
 * - `banks:*` (banks) -> `<bank>:bank-branch-*` bank branch places only.
 * - `chains:*` (retail/F&B/clinic/gym/school chains) -> general `place:*` and `<chain>:*` places
 *   (never `re-prj:*` or `<bank>:bank-branch-*`).
 * - `re-con:*`, `re-pm:*`, `hosting-providers:*`, `telecom-providers:*`, and any unknown
 *   organization domain -> never supply a logo to a place.
 */
export function isPlaceOrgCompatible(place: LogoMasterRow, org: LogoMasterRow): boolean {
  const placePrefix = modelKeyPrefix(place.model_key);
  if (!placePrefix) return false;
  const orgDomain = modelKeyPrefix(org.model_key);
  if (orgDomain === 're-dev') return isRealEstateProjectPlace(place);
  if (orgDomain === 'banks') return isBankBranchPlace(place);
  if (orgDomain === 'chains') return !isRealEstateProjectPlace(place) && !isBankBranchPlace(place);
  return false;
}

const SERVICE_ORG_DOMAINS: ReadonlySet<string> = new Set([
  'banks',
  'telecom-providers',
  'hosting-providers',
  'chains',
]);

/**
 * Explicit, fail-closed domain compatibility between a service and an organization (DOS/Rate#3554).
 * Real estate contractors (`re-con:*`), developers (`re-dev:*`), property managers (`re-pm:*`),
 * and unknown organization domains never supply a logo to a service.
 */
export function isServiceOrgCompatible(service: LogoMasterRow, org: LogoMasterRow): boolean {
  if (!modelKeyPrefix(service.model_key)) return false;
  return SERVICE_ORG_DOMAINS.has(modelKeyPrefix(org.model_key));
}

type MatchCandidate =
  | { readonly kind: 'none' }
  | { readonly kind: 'one'; readonly org: LogoMasterRow }
  | { readonly kind: 'ambiguous' };

function matchCandidate(
  rows: readonly LogoMasterRow[] | undefined,
  allowed: (org: LogoMasterRow) => boolean
): MatchCandidate {
  if (!rows) return { kind: 'none' };
  const filtered = rows.filter(allowed);
  const ids = new Set(filtered.map(r => r.id));
  if (ids.size === 0) return { kind: 'none' };
  if (ids.size === 1) return { kind: 'one', org: filtered[0]! };
  return { kind: 'ambiguous' };
}

/** How an organization was found: by a stored key (sure), or by a name that merely begins like it (listed for review). */
export type MatchHow = 'key' | 'exact' | 'leading-words';

export interface OrgMatch {
  readonly org: LogoMasterRow;
  readonly how: MatchHow;
}

/**
 * The organization a place belongs to, or null (a place of no chain, an incompatible domain, or an
 * ambiguous brand). Besides the stored branch group key and an exact name, a brand that BEGINS WITH
 * the whole words of a domain-compatible organization's name ("HSBC Việt Nam" for "HSBC") counts;
 * the plan lists every such match.
 */
export function chainMatchOfPlace(place: LogoMasterRow, index: OrgIndex): OrgMatch | null {
  const compatible = (org: LogoMasterRow): boolean => isPlaceOrgCompatible(place, org);
  const group = compactName(place.branch_group_key ?? '');
  if (group) {
    const hit = matchCandidate(index.byKey.get(group), compatible);
    if (hit.kind === 'one') return { org: hit.org, how: 'key' };
    if (hit.kind === 'ambiguous') return null;
  }
  if (!place.brand || place.brand === 'Independent') return null;
  const words = wordsOf(place.brand);
  if (words.length === 0) return null;
  const exact = matchCandidate(index.byKey.get(words.join('')), compatible);
  if (exact.kind === 'one') return { org: exact.org, how: 'exact' };
  if (exact.kind === 'ambiguous') return null;
  for (let n = words.length - 1; n >= 1; n -= 1) {
    const key = words.slice(0, n).join('');
    if (key.length < MIN_PREFIX_LEN) continue;
    const lead = matchCandidate(index.byKey.get(key), compatible);
    if (lead.kind === 'one') return { org: lead.org, how: 'leading-words' };
    if (lead.kind === 'ambiguous') return null;
  }
  return null;
}

export function chainOrgOfPlace(place: LogoMasterRow, index: OrgIndex): LogoMasterRow | null {
  return chainMatchOfPlace(place, index)?.org ?? null;
}

/**
 * The organization a service belongs to: the model key's provider part, else a brand that begins
 * its name, restricted to domain-compatible service organizations.
 */
export function providerMatchOfService(service: LogoMasterRow, index: OrgIndex): OrgMatch | null {
  const compatible = (org: LogoMasterRow): boolean => isServiceOrgCompatible(service, org);
  const provider = compactName(service.model_key.split(':')[0] ?? '');
  if (provider) {
    const hit = matchCandidate(index.byKey.get(provider), compatible);
    if (hit.kind === 'one') return { org: hit.org, how: 'key' };
    if (hit.kind === 'ambiguous') return null;
  }
  const brand = compactName(service.brand);
  if (brand.length >= 4) {
    const exact = matchCandidate(index.byKey.get(brand), compatible);
    if (exact.kind === 'one') return { org: exact.org, how: 'exact' };
    if (exact.kind === 'ambiguous') return null;
    const lead = matchCandidate(index.byLeadingWords.get(brand), compatible);
    if (lead.kind === 'one') return { org: lead.org, how: 'leading-words' };
  }
  return null;
}

export function providerOrgOfService(
  service: LogoMasterRow,
  index: OrgIndex
): LogoMasterRow | null {
  return providerMatchOfService(service, index)?.org ?? null;
}

/* ------------------------------------------------------------------------------------------ */
/* Plan                                                                                       */
/* ------------------------------------------------------------------------------------------ */

export type OrgOutcome =
  'logo' | 'no-site' | 'site-unreachable' | 'no-usable-logo' | 'has-image' | 'excluded';

/**
 * Organizations whose automatic pick was checked by eye (2026-12-10 visual QA of the Production
 * dry run) and found wrong. They get no logo until one is sourced by hand. Each reason says why.
 */
export const EXCLUDED_ORGS: Readonly<Record<string, string>> = {
  're-dev:dat-xanh-group:standard':
    'its stored site is a sub-brand (bluemarq.com): the logo is BLUEMARQ GROUP, pale on transparent',
  're-pm:masterise-property-management:standard':
    'its page offers the logo of its sibling Masterise Homes, the same file',
  're-dev:van-phu-invest:standard': 'the header logo is white on transparent: invisible on white',
};

/**
 * Logos picked by hand for organizations whose site gives the picker nothing right (DOS/Rate#3665):
 * the key is the organization's model key, the URL an https picture on the organization's own site
 * that a person looked at. It is judged like any candidate (https, a safe image, no aggregator, no
 * placeholder; its size is not refused) and recorded with `via: pinned`. An organization that
 * already has a picture keeps it.
 */
export const PINNED_LOGOS: Readonly<
  Record<string, { readonly url: string; readonly note: string }>
> = {
  'banks:hdbank:standard': {
    url: 'https://hdbank.com.vn/asset/images/logo.svg',
    note: 'the site header logo (206x72); the page declares only a campaign banner as og:image',
  },
  'hosting-providers:tinohost:standard': {
    url: 'https://tino.vn/apple-icon.png?apple-icon.0x7lakmm9nkac.png',
    note: "the site's own apple-touch icon (TinoHost cloud mark)",
  },
  'chains:trung-nguyen-legend:standard': {
    url: 'https://trungnguyenlegend.com/wp-content/uploads/2025/05/logo_sp_trungnguyenlegend.png',
    note: 'the header logo of trungnguyenlegend.com',
  },
  'chains:vus:standard': {
    url: 'https://vus.edu.vn/webroot/css/images/apple-touch-icon.png?v=2',
    note: "the site's own apple-touch icon (VUS red disc)",
  },
  'banks:shinhan-bank-vietnam:standard': {
    url: 'https://shinhan.com.vn/public/themes/shinhan/img/2-apple-icon-180x180.png',
    note: "the site's own apple-touch icon (Shinhan symbol)",
  },
  'chains:the-coffee-house:standard': {
    url: 'https://thecoffeehouse.com/icon/tch-app-icon.png',
    note: "the site's own app icon (The Coffee House wordmark tile)",
  },
  'chains:ielts-fighter:standard': {
    url: 'https://static.ebomb.edu.vn/ielts-fighter/images/apple-touch-icon.png',
    note: "the apple-touch icon the IELTS Fighter page declares, on its operator's CDN",
  },
  'telecom-providers:vnpt:standard': {
    url: 'https://vnpt.vn/apple-touch-icon.png',
    note: "the site's own apple-touch icon (VNPT symbol)",
  },
  're-pm:pmc-viet-nam:standard': {
    url: 'https://pmcweb.vn/wp-content/uploads/Logo-PMC.jpg',
    note: 'the logo the site declares in its JSON-LD',
  },
  'chains:starbucks:standard': {
    url: 'https://starbucks.vn/assets/images/touch-icon-iphone4.png',
    note: "the site's own touch icon (the siren)",
  },
  'chains:westcoast-dental:standard': {
    url: 'https://westcoastinternational.com/wp-content/uploads/revslider/SAC-2020/westcoast-logo1.png',
    note: 'the logo the site declares in its JSON-LD',
  },
  'hosting-providers:vinahost:standard': {
    url: 'https://static.vinahost.vn/wp-content/uploads/2021/06/vinahost.png',
    note: 'the site header logo',
  },
  're-pm:visaho:standard': {
    url: 'https://visaho.vn/images/config/vsh-logo_1768528070.png',
    note: 'the site header logo',
  },
  're-dev:phat-dat-pdr:standard': {
    url: 'https://www.phatdat.com.vn/wp-content/logo-footer.png',
    note: 'the site footer logo',
  },
  'chains:lobster-bay:standard': {
    url: 'https://cdn.hstatic.net/themes/1000166699/1001421643/14/logo.png',
    note: 'the header logo of lobsterbay.vn, on its shop platform CDN',
  },
  'chains:elite-fitness:standard': {
    url: 'https://elitefitness.com.vn/wp-content/uploads/2026/03/Logo-Elite-Fitness.png',
    note: 'the logo the site declares in its JSON-LD',
  },
  'chains:de-re-song-duong:standard': {
    url: 'https://songduong.com/wp-content/uploads/2024/05/Logo-SD.png',
    note: 'the site header logo',
  },
  're-con:sol-ec:standard': {
    url: 'https://solenc.vn/assets/images/SOL_EnC-Logo(RGB).png',
    note: 'the site header logo',
  },
};

export interface OrgReport {
  readonly modelKey: string;
  readonly name: string;
  readonly site: string | null;
  /** Where the site came from: the organization's stored `source_url`, or the websites of its own branches. */
  readonly siteSource?: 'source_url' | 'branch-websites' | 'pinned';
  readonly outcome: OrgOutcome;
  readonly logo?: PickedLogo;
  readonly rejected: LogoPickResult['rejected'];
}

export interface TypeCounts {
  /** Masters of this type that get a logo. */
  planned: number;
  /** Masters of this type that already have a picture and are left alone. */
  hasImage: number;
  /** Masters of this type whose organization has no logo (or none was found). */
  noLogo: number;
}

export interface LogoPlan {
  readonly writes: readonly LogoWrite[];
  readonly orgs: readonly OrgReport[];
  readonly byType: Record<LogoEntity, TypeCounts>;
  /** Published services with no organization to take a logo from. */
  readonly servicesWithoutOrg: readonly string[];
  /** Places of a chain, counted per organization. */
  readonly placesByOrg: ReadonlyMap<string, number>;
  /** Every place brand and service brand matched by its leading words, not by a key: for a human to check. */
  readonly fuzzyMatches: ReadonlyArray<{
    kind: 'place' | 'service';
    brand: string;
    org: string;
    masters: number;
  }>;
  /** Brands with 2 or more published places that match no organization: candidates for an alias. */
  readonly unmatchedBrands: ReadonlyArray<{ brand: string; places: number }>;
}

export interface PlanDeps {
  readonly pickForSite: (
    siteUrl: string,
    brandTokens: readonly string[]
  ) => Promise<{
    readonly result: LogoPickResult;
    /** The page could be read. */
    readonly reachable: boolean;
  }>;
  /** Judges a hand-pinned logo URL (PINNED_LOGOS); without it the pins are ignored. */
  readonly pickPinned?: (
    logoUrl: string,
    siteUrl: string | null,
    brandTokens: readonly string[]
  ) => Promise<LogoPickResult>;
  readonly now?: () => Date;
}

function siteOf(org: LogoMasterRow): string | null {
  const raw = org.metadata.source_url;
  if (typeof raw !== 'string') return null;
  try {
    const u = new URL(raw.trim());
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password)
      return null;
    return u.toString();
  } catch {
    return null;
  }
}

const NOT_A_SITE_HOSTS: readonly string[] = [
  'facebook.com',
  'fb.com',
  'fb.me',
  'instagram.com',
  'tiktok.com',
  'youtube.com',
  'youtu.be',
  'zalo.me',
  'twitter.com',
  'x.com',
  'linkedin.com',
  'pinterest.com',
  'bit.ly',
  'linktr.ee',
  'goo.gl',
  'g.page',
  'google.com',
  'maps.app.goo.gl',
  'shopee.vn',
  'grab.com',
  'foody.vn',
  'tripadvisor.com',
  'booking.com',
  'agoda.com',
  'wordpress.com',
  'blogspot.com',
  'wixsite.com',
  'business.site',
  'sites.google.com',
  'tinyurl.com',
  'shopeefood.vn',
  'baemin.vn',
  'now.vn',
  'lazada.vn',
  'tiki.vn',
  'm.me',
  'wa.me',
  'zaloapp.com',
];

/**
 * The official site of a chain that has none stored: the host most of its own branches name as
 * their website. Two branches at least must agree, and that host must be at least 60% of the
 * branch websites that are not a social page, a map or a delivery app. Returns the site's root.
 */
export function chainSiteFromBranches(
  websites: readonly (string | null)[],
  brandTokens: readonly string[] = []
): string | null {
  const counts = new Map<string, number>();
  let total = 0;
  for (const raw of websites) {
    if (!raw) continue;
    let host: string;
    try {
      const u = new URL(/^https?:\/\//i.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`);
      host = u.hostname.toLowerCase().replace(/^www\./, '');
    } catch {
      continue;
    }
    if (
      NOT_A_SITE_HOSTS.some(h => host === h || host.endsWith(`.${h}`)) ||
      isAggregatorHost(host)
    ) {
      continue;
    }
    total += 1;
    counts.set(host, (counts.get(host) ?? 0) + 1);
  }
  let best: [string, number] | null = null;
  for (const [host, n] of counts) if (!best || n > best[1]) best = [host, n];
  if (!best || best[1] < 2 || best[1] / total < 0.6) return null;
  // The host has to carry the organization's own name: a mall, a shortener or a delivery app does not.
  if (!hitsBrand(best[0].replace(/[^a-z0-9]+/g, ''), brandTokens)) return null;
  return `https://${best[0]}/`;
}

/** The picture a row already shows: its thumbnail, else its first image. */
function pictureOf(row: { images: readonly string[]; thumbnail: string | null }): string | null {
  const t = (row.thumbnail ?? '').trim();
  if (t) return t;
  return row.images.map(i => (i ?? '').trim()).find(Boolean) ?? null;
}

function hasImage(row: { images: readonly string[]; thumbnail: string | null }): boolean {
  return (row.thumbnail ?? '').trim() !== '' || row.images.some(i => (i ?? '').trim() !== '');
}

/**
 * Runs `fn` over the items, at most `limit` at a time, and returns the results in order. A hole in
 * `items` is skipped, and a `limit` that is no whole number from 1 up counts as 1: with NaN or 0 no
 * worker would start and the result would be nothing but holes.
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  // `filter` never visits a hole, so this is dense.
  const dense = items.filter(() => true);
  const workers = Number.isSafeInteger(limit) && limit >= 1 ? limit : 1;
  const out: R[] = new Array(dense.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(workers, MAX_FETCH_CONCURRENCY, dense.length) }, async () => {
      while (next < dense.length) {
        const i = next++;
        out[i] = await fn(dense[i]!);
      }
    })
  );
  return out;
}

/** A row the plan can read: a hole, a null or a row of another entity type is not planned. */
function isPlannableMaster(row: unknown): row is LogoMasterRow {
  return (
    isPlainRecord(row) &&
    ['id', 'model_key', 'name', 'brand'].every(k => typeof row[k] === 'string') &&
    typeof row.entity_type === 'string' &&
    VALID_LOGO_ENTITIES.has(row.entity_type) &&
    safeIsArray(row.images) &&
    [...row.images, row.thumbnail].every(v => v == null || typeof v === 'string') &&
    isPlainRecord(row.metadata)
  );
}

export async function planLogos(
  store: LogoStore,
  deps: PlanDeps,
  only?: readonly string[]
): Promise<LogoPlan> {
  const masters = (await store.listMasters()).filter(isPlannableMaster);
  if (only !== undefined) {
    assertOnlyKnown(
      only,
      masters.map(m => m.model_key),
      'published organization, service or place'
    );
  }
  const onlySet = only === undefined ? undefined : new Set(only);
  /** A pinned run: masters outside the approved set are not planned, counted or reported. */
  const outside = (m: LogoMasterRow): boolean => onlySet !== undefined && !onlySet.has(m.model_key);
  const orgs = masters.filter(m => m.entity_type === 'organization');
  const services = masters.filter(m => m.entity_type === 'service');
  const places = masters.filter(m => m.entity_type === 'place');
  const index = buildOrgIndex(orgs);

  const itemIds = [...new Set(masters.map(m => m.item_id).filter((v): v is string => !!v))];
  const items = await store.listItems(itemIds);
  const itemOf = (m: LogoMasterRow): LogoItemRow | null =>
    m.item_id ? (items.get(m.item_id) ?? null) : null;
  const masterHasPicture = (m: LogoMasterRow): boolean => {
    const item = itemOf(m);
    return hasImage(m) || (item !== null && hasImage(item));
  };

  // A chain with no stored site: the site its branches name.
  const branchWebsites = new Map<string, Array<string | null>>();
  for (const p of places) {
    const owner = chainOrgOfPlace(p, index);
    if (owner) branchWebsites.set(owner.id, [...(branchWebsites.get(owner.id) ?? []), p.website]);
  }

  // A pinned run fetches only the sites it needs: the pinned organizations and the owners of the
  // pinned services and places.
  let neededOrgs: readonly LogoMasterRow[] = orgs;
  if (onlySet !== undefined) {
    const ids = new Set<string>();
    for (const o of orgs) if (!outside(o)) ids.add(o.id);
    for (const sv of services) {
      const owner = outside(sv) ? null : providerMatchOfService(sv, index)?.org;
      if (owner) ids.add(owner.id);
    }
    for (const pl of places) {
      const owner = outside(pl) ? null : chainMatchOfPlace(pl, index)?.org;
      if (owner) ids.add(owner.id);
    }
    neededOrgs = orgs.filter(o => ids.has(o.id));
  }
  // The logo of each organization: its own picture if it has one, else the one found on its site.
  const reports = await mapLimit(neededOrgs, FETCH_CONCURRENCY, async (org): Promise<OrgReport> => {
    const pin = ownEntry(PINNED_LOGOS, org.model_key);
    if (pin && deps.pickPinned && !pictureOf(org)?.startsWith('https://')) {
      const pinTokens = brandTokensOf(org.name, org.brand, org.model_key.split(':')[1] ?? '');
      const result = await deps.pickPinned(pin.url, siteOf(org), pinTokens);
      if (result.logo) {
        return {
          modelKey: org.model_key,
          name: org.name,
          site: siteOf(org),
          siteSource: 'pinned',
          outcome: 'logo',
          logo: result.logo,
          rejected: result.rejected,
        };
      }
      return {
        modelKey: org.model_key,
        name: org.name,
        site: siteOf(org),
        siteSource: 'pinned',
        outcome: 'no-usable-logo',
        rejected: result.rejected,
      };
    }
    if (ownEntry(EXCLUDED_ORGS, org.model_key)) {
      return {
        modelKey: org.model_key,
        name: org.name,
        site: siteOf(org),
        outcome: 'excluded',
        rejected: [],
      };
    }
    const stored = siteOf(org);
    const tokens = brandTokensOf(org.name, org.brand, org.model_key.split(':')[1] ?? '');
    const site = stored ?? chainSiteFromBranches(branchWebsites.get(org.id) ?? [], tokens);
    const siteSource: OrgReport['siteSource'] = stored ? 'source_url' : 'branch-websites';
    if (pictureOf(org)?.startsWith('https://')) {
      return { modelKey: org.model_key, name: org.name, site, outcome: 'has-image', rejected: [] };
    }
    if (!site)
      return { modelKey: org.model_key, name: org.name, site, outcome: 'no-site', rejected: [] };
    const { result, reachable } = await deps.pickForSite(site, tokens);
    if (result.logo) {
      return {
        modelKey: org.model_key,
        name: org.name,
        site,
        siteSource,
        outcome: 'logo',
        logo: result.logo,
        rejected: result.rejected,
      };
    }
    return {
      modelKey: org.model_key,
      name: org.name,
      site,
      siteSource,
      outcome: reachable ? 'no-usable-logo' : 'site-unreachable',
      rejected: result.rejected,
    };
  });
  const reportOf = new Map(reports.map(r => [r.modelKey, r]));
  const logoOfOrg = (org: LogoMasterRow): { url: string; picked: PickedLogo | null } | null => {
    const r = reportOf.get(org.model_key);
    if (r?.outcome === 'logo' && r.logo) return { url: r.logo.url, picked: r.logo };
    if (r?.outcome === 'has-image') {
      const own = pictureOf(org);
      if (own) return { url: own, picked: null };
    }
    return null;
  };

  const byType: Record<LogoEntity, TypeCounts> = {
    organization: { planned: 0, hasImage: 0, noLogo: 0 },
    service: { planned: 0, hasImage: 0, noLogo: 0 },
    place: { planned: 0, hasImage: 0, noLogo: 0 },
  };
  const writes: LogoWrite[] = [];
  const pickedAt = (deps.now ?? (() => new Date()))().toISOString();

  const consider = (m: LogoMasterRow, owner: LogoMasterRow | null): void => {
    if (outside(m) || !Object.hasOwn(byType, m.entity_type)) return;
    const counts = byType[m.entity_type];
    const item = itemOf(m);
    const logo = owner ? logoOfOrg(owner) : null;
    // If an earlier run applied the official logo to master_products but failed ambiguously on
    // writing items (leaving master intact so --revert stays valid), repair the empty Item on
    // re-run without touching master_products.
    const needsItemOnlyRepair =
      logo !== null &&
      m.thumbnail === logo.url &&
      hasOfficialLogoMarker(m.metadata, logo.url) &&
      m.item_id !== null &&
      item !== null &&
      !hasImage(item);
    if (masterHasPicture(m) && !needsItemOnlyRepair) {
      counts.hasImage += 1;
      return;
    }
    if (!owner || !logo) {
      counts.noLogo += 1;
      return;
    }
    const picked = logo.picked ?? reportOf.get(owner.model_key)?.logo ?? null;
    writes.push({
      masterId: m.id,
      itemId: m.item_id,
      entityType: m.entity_type,
      modelKey: m.model_key,
      name: m.name,
      ownerKey: owner.model_key,
      logoUrl: logo.url,
      imageSource: {
        kind: 'official_logo',
        url: logo.url,
        page: reportOf.get(owner.model_key)?.site ?? null,
        site_source: reportOf.get(owner.model_key)?.siteSource ?? null,
        via: picked?.source ?? 'existing',
        format: picked?.format ?? null,
        width: picked?.width ?? null,
        height: picked?.height ?? null,
        owner: owner.model_key,
        inherited: m.id !== owner.id,
        picked_at: pickedAt,
      },
      previous: {
        master: {
          images: [...m.images],
          thumbnail: m.thumbnail,
          metadata: m.metadata,
          updated_at: m.updated_at,
        },
        item: item ? { images: [...item.images], thumbnail: item.thumbnail } : null,
      },
    });
    counts.planned += 1;
  };

  for (const org of orgs) consider(org, org);
  const servicesWithoutOrg: string[] = [];
  const fuzzy = new Map<
    string,
    { kind: 'place' | 'service'; brand: string; org: string; masters: number }
  >();
  const noteFuzzy = (kind: 'place' | 'service', brand: string, match: OrgMatch | null): void => {
    if (match?.how !== 'leading-words') return;
    const key = `${kind}|${brand}|${match.org.model_key}`;
    const row = fuzzy.get(key) ?? { kind, brand, org: match.org.model_key, masters: 0 };
    row.masters += 1;
    fuzzy.set(key, row);
  };
  for (const s of services) {
    if (outside(s)) continue;
    const match = providerMatchOfService(s, index);
    if (!match) servicesWithoutOrg.push(s.model_key);
    noteFuzzy('service', s.brand, match);
    consider(s, match?.org ?? null);
  }
  const placesByOrg = new Map<string, number>();
  const unmatched = new Map<string, number>();
  for (const p of places) {
    if (outside(p)) continue;
    const match = chainMatchOfPlace(p, index);
    const owner = match?.org ?? null;
    noteFuzzy('place', p.brand, match);
    if (!owner) {
      if (p.brand && p.brand !== 'Independent')
        unmatched.set(p.brand, (unmatched.get(p.brand) ?? 0) + 1);
      continue;
    }
    placesByOrg.set(owner.model_key, (placesByOrg.get(owner.model_key) ?? 0) + 1);
    consider(p, owner);
  }
  return {
    writes,
    orgs: reports,
    byType,
    servicesWithoutOrg,
    placesByOrg,
    fuzzyMatches: [...fuzzy.values()].sort(
      (a, b) => a.org.localeCompare(b.org) || a.brand.localeCompare(b.brand)
    ),
    unmatchedBrands: [...unmatched.entries()]
      .filter(([, n]) => n >= 2)
      .map(([brand, places]) => ({ brand, places }))
      .sort((a, b) => b.places - a.places || a.brand.localeCompare(b.brand)),
  };
}

/** The line a dry run prints so its plan can be pinned: `--only a,b,c`, or null for an empty plan. */
export function logoPinHint(plan: LogoPlan): string | null {
  return onlyHint(plan.writes.map(w => w.modelKey));
}

/** The dry-run report: counts by type, samples, and the organizations that got no logo. */
export function formatLogoPlan(plan: LogoPlan): string {
  const lines: string[] = [];
  const t = plan.byType;
  lines.push(`masters to change: ${plan.writes.length}`);
  for (const e of ['organization', 'service', 'place'] as const) {
    lines.push(
      `  ${e}: ${t[e].planned} get a logo, ${t[e].hasImage} already have a picture (left alone), ${t[e].noLogo} have no logo to take`
    );
  }
  const by = new Map<OrgOutcome, number>();
  for (const o of plan.orgs) by.set(o.outcome, (by.get(o.outcome) ?? 0) + 1);
  lines.push(
    `organizations: ${[...by.entries()].map(([k, v]) => `${v} ${k}`).join(', ') || 'none'}`
  );
  const sources = new Map<string, number>();
  let offSite = 0;
  for (const o of plan.orgs) {
    if (o.logo) {
      sources.set(o.logo.source, (sources.get(o.logo.source) ?? 0) + 1);
      if (!o.logo.sameSite) offSite += 1;
    }
  }
  lines.push(
    `logo sources: ${[...sources.entries()].map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}; ${offSite} on a host other than the site's own (a CDN the page declares)`
  );
  const placeKinds = new Map<string, number>();
  for (const w of plan.writes) {
    if (w.entityType === 'place') {
      const kind = w.ownerKey.split(':')[0] ?? '?';
      placeKinds.set(kind, (placeKinds.get(kind) ?? 0) + 1);
    }
  }
  lines.push(
    `places by the kind of organization they take the logo of: ${[...placeKinds.entries()].map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`
  );
  const derived = plan.orgs.filter(o => o.siteSource === 'branch-websites' && o.site);
  lines.push(
    `organizations whose site was taken from their own branches' websites (no source_url): ${derived.length}${derived.length ? ` (${derived.map(o => `${o.name} ${o.site}`).join('; ')})` : ''}`
  );
  lines.push('samples:');
  const sampleOf = (e: LogoEntity): LogoWrite[] => plan.writes.filter(w => w.entityType === e);
  const perType = Math.max(1, Math.floor(MAX_SAMPLES / 3));
  const samples = [
    ...sampleOf('organization').slice(0, perType + 1),
    ...sampleOf('service').slice(0, perType),
    ...sampleOf('place').slice(0, perType),
  ].slice(0, MAX_SAMPLES);
  for (const w of samples) {
    lines.push(
      `  ${w.entityType} ${w.modelKey} "${w.name}" <- ${w.logoUrl} (via ${String(w.imageSource.via)}, owner ${w.ownerKey})`
    );
  }
  const missing = plan.orgs.filter(o => o.outcome !== 'logo' && o.outcome !== 'has-image');
  lines.push(`organizations without a logo (${missing.length}):`);
  for (const o of missing) {
    const excluded = ownEntry(EXCLUDED_ORGS, o.modelKey);
    const why = excluded
      ? `; excluded after review: ${excluded}`
      : o.rejected.length
        ? `; tried ${o.rejected.length}: ${[...new Set(o.rejected.map(r => r.reason))].join(', ')}`
        : '';
    lines.push(
      `  ${o.outcome}: ${o.modelKey} "${o.name}" ${o.site ?? '(no official site stored)'}${why}`
    );
  }
  if (plan.servicesWithoutOrg.length > 0) {
    lines.push(
      `services with no organization (${plan.servicesWithoutOrg.length}): ${plan.servicesWithoutOrg.join(', ')}`
    );
  }
  if (plan.fuzzyMatches.length > 0) {
    lines.push(
      `matched by the leading words of a name, not a key (${plan.fuzzyMatches.length}; check each): ${plan.fuzzyMatches
        .map(f => `${f.kind} "${f.brand}" -> ${f.org} (${f.masters})`)
        .join('; ')}`
    );
  }
  if (plan.unmatchedBrands.length > 0) {
    lines.push(
      `place brands with 2+ places and no organization (not touched): ${plan.unmatchedBrands
        .slice(0, 25)
        .map(b => `${b.brand} (${b.places})`)
        .join(', ')}`
    );
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------------------------------ */
/* Snapshot                                                                                   */
/* ------------------------------------------------------------------------------------------ */

export interface LogoSnapshot {
  readonly version: 1;
  readonly createdAt: string;
  readonly writes: readonly LogoWrite[];
}

export type LogoSnapshotWriter = (snapshot: LogoSnapshot) => Promise<string>;

export function buildLogoSnapshot(plan: LogoPlan, now: Date = new Date()): LogoSnapshot {
  return { version: 1, createdAt: now.toISOString(), writes: plan.writes };
}

/** Throws unless `file` lies strictly inside `dir` (both are resolved first). */
function assertPathWithinDir(dir: string, file: string): void {
  const rel = path.relative(path.resolve(dir), path.resolve(file));
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`${file} is outside ${dir}`);
  }
}

/**
 * Throws when `file`, or a directory on the way to it, is a symbolic link: the job would then read
 * or write somewhere other than the path says. A link directly under the filesystem root is
 * allowed, because only the system can put one there (macOS links `/tmp` and `/var`). Parts that
 * do not exist yet are fine.
 */
async function assertNoSymlink(file: string): Promise<void> {
  // Not `path.resolve`: it drops `link/..` as text, while the system follows the link first.
  const full = path.isAbsolute(file) ? file : `${process.cwd()}${path.sep}${file}`;
  const { root } = path.parse(full);
  const parts = full
    .slice(root.length)
    .split(path.sep === '\\' ? /[\\/]/ : '/')
    .filter(part => part !== '' && part !== '.');
  let current = root;
  for (const [i, part] of parts.entries()) {
    if (part === '..') {
      current = path.dirname(current);
      continue;
    }
    const parent = current;
    current = path.join(parent, part);
    try {
      if (!(await lstat(current)).isSymbolicLink()) continue;
      if (parent !== root || i === parts.length - 1) {
        throw new Error(`${current} is a symbolic link: use the real path`);
      }
      current = await realpath(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
  }
}

/** `createdAt` names the snapshot file, so it must be one plain path segment. */
function assertSafeCreatedAt(value: unknown): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.length > MAX_CREATED_AT_LENGTH ||
    !/^[0-9A-Za-z][0-9A-Za-z.:+-]*$/.test(value) ||
    value.includes('..')
  ) {
    throw new Error('createdAt is not a plain timestamp');
  }
}

export function createLogoSnapshotWriter(dir: string = DEFAULT_SNAPSHOT_DIR): LogoSnapshotWriter {
  return async snapshot => {
    assertSafeCreatedAt(snapshot.createdAt);
    const file = path.resolve(
      dir,
      `set-official-logos-${snapshot.createdAt.replace(/[:.]/g, '-')}.json`
    );
    assertPathWithinDir(dir, file);
    await assertNoSymlink(file);
    const text = `${JSON.stringify(snapshot, null, 2)}\n`;
    await mkdir(path.dirname(file), { recursive: true });
    // `wx` also refuses a link that appeared at the file since the check.
    await writeFile(file, text, { flag: 'wx', encoding: 'utf8' });
    const back = await readFile(file, 'utf8');
    if (back !== text) throw new Error(`snapshot ${file} does not read back as written`);
    return file;
  };
}

/** Reads and checks the snapshot a `--revert` names; a symbolic link is refused. */
export async function readLogoSnapshot(file: string): Promise<LogoSnapshot> {
  await assertNoSymlink(file);
  // O_NOFOLLOW (absent on Windows) closes the gap between the check and the read.
  const flag = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  return parseLogoSnapshot(JSON.parse(await readFile(file, { encoding: 'utf8', flag })));
}

/** Writes the `--report-json` file: a new file only, never through a symbolic link. */
export async function writeLogoReport(file: string, orgs: readonly OrgReport[]): Promise<void> {
  await assertNoSymlink(file);
  await writeFile(file, `${JSON.stringify(orgs, null, 2)}\n`, { flag: 'wx', encoding: 'utf8' });
}

function isRestorableHttpsUrl(value: unknown): value is string {
  return typeof value === 'string' && /^https:\/\/[^\s]+$/.test(value) && !UNSAFE_TEXT.test(value);
}

function isRestorableSourceUrl(value: unknown): boolean {
  return value === null || isRestorableHttpsUrl(value);
}

/** A picture a revert may put back: an https URL, or a blank entry (a row that had no picture). */
function isRestorablePicture(value: unknown): boolean {
  return typeof value === 'string' && (value.trim() === '' || isRestorableHttpsUrl(value));
}

const POLLUTING_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * What is wrong with the shape of a snapshot value at any depth, or null: only plain objects with
 * plain data properties, no key that reaches a prototype, and no hole in an array.
 */
function snapshotShapeProblem(value: unknown, at: string, depth = 0): string | null {
  if (typeof value !== 'object' || value === null) return null;
  if (depth > MAX_SNAPSHOT_DEPTH) return `${at} is nested too deeply`;
  const isArray = safeIsArray(value);
  if (!isArray) {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return `${at} is not a plain object`;
  }
  const keys = isArray ? value.keys() : Object.getOwnPropertyNames(value);
  for (const key of keys) {
    const name = String(key);
    if (!isArray && POLLUTING_KEYS.has(name)) return `${at} has the unsafe key ${name}`;
    const prop = Object.getOwnPropertyDescriptor(value, name);
    if (!prop) return `${at} is a sparse array`;
    if (!('value' in prop)) return `${at} has the accessor ${name}`;
    const problem = snapshotShapeProblem(prop.value, `${at}.${name}`, depth + 1);
    if (problem) return problem;
  }
  return null;
}

export function parseLogoSnapshot(raw: unknown): LogoSnapshot {
  const fail = (why: string): never => {
    throw new Error(`not a logo snapshot: ${why}`);
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('not an object');
  const rec = raw as Record<string, unknown>;
  if (rec.version !== 1) return fail('version is not 1');
  const shapeProblem = snapshotShapeProblem(rec, 'snapshot');
  if (shapeProblem) return fail(shapeProblem);
  const createdAt = rec.createdAt;
  try {
    assertSafeCreatedAt(createdAt);
  } catch (err) {
    return fail(errorText(err));
  }
  if (!Array.isArray(rec.writes)) return fail('writes');
  const isObj = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === 'object' && !Array.isArray(v);
  const writes = rec.writes.map((w, i) => {
    if (!isObj(w)) return fail(`write ${i}`);
    for (const k of ['masterId', 'entityType', 'modelKey', 'name', 'ownerKey', 'logoUrl']) {
      if (typeof w[k] !== 'string' || !w[k]) return fail(`write ${i} ${k}`);
    }
    if (w.itemId !== null && typeof w.itemId !== 'string') return fail(`write ${i} itemId`);
    if (!['organization', 'service', 'place'].includes(w.entityType as string)) {
      return fail(`write ${i} entityType`);
    }
    const prev = w.previous;
    if (!isObj(prev) || !isObj(prev.master)) return fail(`write ${i} previous`);
    const pm = prev.master;
    // A revert writes these back into the database, so a `javascript:` or `data:` URL a doctored
    // snapshot carries must never reach it.
    if (!Array.isArray(pm.images) || !pm.images.every(isRestorablePicture)) {
      return fail(`write ${i} previous images must be https URLs`);
    }
    if (pm.thumbnail !== null && !isRestorablePicture(pm.thumbnail))
      return fail(`write ${i} previous thumbnail must be an https URL`);
    if (!isObj(pm.metadata)) return fail(`write ${i} metadata`);
    // The metadata is written back as it is, and the web app reads `image_source.url` as the logo
    // address: a stored one must be an object whose url, if any, is https.
    if (Object.hasOwn(pm.metadata, 'image_source')) {
      const src = pm.metadata.image_source;
      if (
        src !== null &&
        (!isObj(src) || (Object.hasOwn(src, 'url') && !isRestorableSourceUrl(src.url)))
      ) {
        return fail(`write ${i} previous metadata.image_source url must be https`);
      }
    }
    if (typeof pm.updated_at !== 'string') return fail(`write ${i} updated_at`);
    if (prev.item !== null) {
      if (
        !isObj(prev.item) ||
        !Array.isArray(prev.item.images) ||
        !prev.item.images.every(isRestorablePicture) ||
        (prev.item.thumbnail !== null && !isRestorablePicture(prev.item.thumbnail))
      ) {
        return fail(`write ${i} previous item pictures must be https URLs`);
      }
    }
    if (!isRestorableHttpsUrl(w.logoUrl)) return fail(`write ${i} logoUrl is not https`);
    return w as unknown as LogoWrite;
  });
  return { version: 1, createdAt, writes };
}

/* ------------------------------------------------------------------------------------------ */
/* Run                                                                                        */
/* ------------------------------------------------------------------------------------------ */

export interface LogoResult {
  readonly dryRun: boolean;
  readonly plan: LogoPlan;
  readonly written: number;
  /** Plan rows whose guard no longer held at the write: left as they were. */
  readonly skipped: readonly string[];
  readonly snapshotPath?: string;
}

export interface LogoRunDeps extends PlanDeps {
  readonly writeSnapshot?: LogoSnapshotWriter;
  readonly announce?: (line: string) => void;
}

export async function runLogos(
  store: LogoStore,
  args: LogoArgs,
  deps: LogoRunDeps
): Promise<LogoResult> {
  const plan = await planLogos(store, deps, args.only);
  if (!args.apply) return { dryRun: true, plan, written: 0, skipped: [] };
  if (args.expect === undefined) throw new Error('apply needs expect: nothing written');
  if (args.expect !== plan.writes.length) {
    throw new Error(
      `--expect ${args.expect} does not match the plan (${plan.writes.length} master(s)): nothing written`
    );
  }
  let snapshotPath: string | undefined;
  if (plan.writes.length > 0) {
    if (!deps.writeSnapshot) throw new Error('apply needs a snapshot writer: nothing written');
    try {
      const snapshot = buildLogoSnapshot(plan);
      // A snapshot that --revert could not read would leave no way back: stop before the first write.
      parseLogoSnapshot(JSON.parse(JSON.stringify(snapshot)));
      snapshotPath = await deps.writeSnapshot(snapshot);
    } catch (err) {
      throw new Error(`snapshot could not be written, nothing changed: ${errorText(err)}`);
    }
    deps.announce?.(`snapshot: ${snapshotPath}`);
  }
  let written = 0;
  const skipped: string[] = [];
  for (const w of plan.writes) {
    let changed: { master: number; item: number };
    try {
      changed = await store.writeLogo(w);
    } catch (err) {
      throw new Error(
        `write failed at ${w.modelKey}: ${errorText(err)} (written so far: ${written}; snapshot ${snapshotPath ?? 'none'})`
      );
    }
    if (changed.master === 1 || changed.item === 1) written += 1;
    else skipped.push(`${w.modelKey} (the row changed since the plan)`);
  }
  return { dryRun: false, plan, written, skipped, ...(snapshotPath ? { snapshotPath } : {}) };
}

export interface RevertResult {
  readonly dryRun: boolean;
  readonly restored: number;
  readonly skipped: readonly string[];
}

/** Puts a snapshot back where a row still holds the logo this job wrote. */
export async function runRevert(
  store: LogoStore,
  snapshot: LogoSnapshot,
  args: LogoArgs
): Promise<RevertResult> {
  if (!args.apply) return { dryRun: true, restored: 0, skipped: [] };
  if (args.expect !== snapshot.writes.length) {
    throw new Error(
      `--expect ${args.expect ?? 'missing'} does not match the snapshot (${snapshot.writes.length} master(s)): nothing written`
    );
  }
  let restored = 0;
  const skipped: string[] = [];
  for (const w of snapshot.writes) {
    let changed: { master: number; item: number };
    try {
      changed = await store.restoreLogo(w);
    } catch (err) {
      throw new Error(
        `revert failed at ${w.modelKey}: ${errorText(err)} (restored so far: ${restored})`
      );
    }
    if (changed.master === 1) restored += 1;
    else skipped.push(`${w.modelKey} (no longer holds the logo this job wrote)`);
  }
  return { dryRun: false, restored, skipped };
}

export function formatRevert(snapshot: LogoSnapshot): string {
  const lines = [
    `revert of ${snapshot.createdAt}: ${snapshot.writes.length} master(s) would be put back where they still hold the logo this job wrote (nothing written)`,
  ];
  for (const w of snapshot.writes.slice(0, 50)) {
    lines.push(
      `  ${w.entityType} ${w.modelKey}: ${w.logoUrl} -> ${w.previous.master.thumbnail ?? 'no picture'}`
    );
  }
  if (snapshot.writes.length > 50) lines.push(`  ... and ${snapshot.writes.length - 50} more`);
  return lines.join('\n');
}

/* ------------------------------------------------------------------------------------------ */
/* Supabase store                                                                             */
/* ------------------------------------------------------------------------------------------ */

const VALID_LOGO_ENTITIES: ReadonlySet<string> = new Set<LogoEntity>([
  'organization',
  'service',
  'place',
]);

const OWN_PROP_THREW = Symbol('official-logo-own-prop-threw');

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
    if (proto !== Object.prototype && proto !== null) {
      return false;
    }
    return !Object.hasOwn(value, '__proto__');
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
    return Object.hasOwn(record, key) ? (record as Record<string, unknown>)[key] : undefined;
  } catch {
    return OWN_PROP_THREW;
  }
}

function snapshotPlainRow(row: Record<string, unknown>): Record<string, unknown> | null {
  let keys: string[];
  try {
    keys = Object.getOwnPropertyNames(row);
  } catch {
    return null;
  }
  const copy = Object.create(null) as Record<string, unknown>;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    const value = readOwnPropStrict(row, key);
    if (value === OWN_PROP_THREW) {
      return null;
    }
    copy[key] = value;
  }
  return copy;
}

function formatLogoDbError(rawError: unknown): string {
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

type LogoPostgrestStatusResult =
  | { readonly ok: true; readonly status: number | undefined }
  | { readonly ok: false; readonly problem: string };

function validateLogoPostgrestStatus(envelope: Record<string, unknown>): LogoPostgrestStatusResult {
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
  if (status === 0 || status < 200 || status === 204 || status === 205 || status >= 300) {
    return { ok: false, problem: `PostgREST returned HTTP status ${status}` };
  }
  return { ok: true, status };
}

function validateLogoPostgrestEnvelope(
  raw: unknown,
  action: string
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
    throw new Error(`${action}: ${formatLogoDbError(rawError)}`);
  }
  const statusResult = validateLogoPostgrestStatus(raw);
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
  if (!hasData || data === undefined) {
    throw new Error(`${action}: PostgREST returned a response without data`);
  }
  return { data, status: statusResult.status };
}

/**
 * Validates a PostgREST array-returning envelope (DOS/Rate#5219): fails closed on non-plain
 * envelopes, throwing getters / revoked proxies, own `__proto__`, missing data/error, non-null
 * errors, invalid/0/1xx/204/205/3xx/4xx/5xx HTTP statuses, non-array or sparse `data`, and
 * malformed/throwing rows.
 */
function readLogoPostgrestArray(raw: unknown, action: string): Record<string, unknown>[] {
  const { data } = validateLogoPostgrestEnvelope(raw, action);
  if (!safeIsArray(data)) {
    throw new Error(`${action}: PostgREST returned non-array data`);
  }
  let len: unknown;
  try {
    len = data.length;
  } catch {
    throw new Error(`${action}: PostgREST returned unreadable array data`);
  }
  if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) {
    throw new Error(`${action}: PostgREST returned unreadable array data`);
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
    const safeRow = snapshotPlainRow(row);
    if (!safeRow) {
      throw new Error(`${action}: PostgREST returned an unreadable row at index ${i}`);
    }
    rows.push(safeRow);
  }
  return rows;
}

/**
 * Validates a PostgREST `.maybeSingle()` envelope (DOS/Rate#5219): allows `data === null` or a
 * plain record with readable own properties, while failing closed on non-plain envelopes/payloads,
 * throwing getters / revoked proxies, own `__proto__`, non-null errors, and
 * invalid/0/1xx/204/205/3xx/4xx/5xx HTTP statuses.
 */
function readLogoPostgrestMaybeSingle(
  raw: unknown,
  action: string
): Record<string, unknown> | null {
  const { data } = validateLogoPostgrestEnvelope(raw, action);
  if (data === null) {
    return null;
  }
  if (!isPlainRecord(data)) {
    throw new Error(`${action}: PostgREST returned non-object maybeSingle data`);
  }
  const safeRow = snapshotPlainRow(data);
  if (!safeRow) {
    throw new Error(`${action}: PostgREST returned an unreadable maybeSingle row`);
  }
  return safeRow;
}

function readRequiredId(
  row: Record<string, unknown>,
  field: string,
  action: string,
  index: number
): string {
  const value = readOwnPropStrict(row, field);
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(
      `${action}: PostgREST returned a malformed row at index ${index} (missing ${field})`
    );
  }
  return value;
}

function readSafeStrings(value: unknown, action: string): string[] {
  if (value === null || value === undefined) return [];
  if (!safeIsArray(value)) return [];
  let len: unknown;
  try {
    len = value.length;
  } catch {
    throw new Error(`${action}: PostgREST returned an unreadable images field`);
  }
  if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0) {
    throw new Error(`${action}: PostgREST returned an unreadable images field`);
  }
  const out: string[] = [];
  for (let i = 0; i < len; i += 1) {
    const indexKey = String(i);
    const present = hasOwnStrict(value, indexKey);
    if (present === OWN_PROP_THREW) {
      throw new Error(`${action}: PostgREST returned an unreadable images field`);
    }
    if (!present) continue;
    const item = readOwnPropStrict(value, indexKey);
    if (item === OWN_PROP_THREW) {
      throw new Error(`${action}: PostgREST returned an unreadable images field`);
    }
    if (typeof item === 'string') out.push(item);
  }
  return out;
}

function readSafePlainRecord(value: unknown, action: string): Record<string, unknown> {
  if (value === null || value === undefined || typeof value !== 'object' || safeIsArray(value)) {
    return {};
  }
  if (!isPlainRecord(value)) {
    throw new Error(`${action}: PostgREST returned malformed row metadata`);
  }
  const snap = snapshotPlainRow(value);
  if (!snap) {
    throw new Error(`${action}: PostgREST returned an unreadable row metadata`);
  }
  return { ...snap };
}

function assertExpectedUpdateId(
  row: Record<string, unknown>,
  expectedId: string,
  action: string
): void {
  const actualId = readRequiredId(row, 'id', action, 0);
  if (actualId !== expectedId) {
    throw new Error(
      `${action}: PostgREST updated unexpected row id ${actualId} (expected ${expectedId})`
    );
  }
}

function readReturnedUpdatedAt(row: Record<string, unknown>, fallback: string): string {
  const value = readOwnPropStrict(row, 'updated_at');
  return typeof value === 'string' && value.trim() !== '' ? value : fallback;
}

function hasOfficialLogoMarker(metadata: Record<string, unknown>, url: string): boolean {
  const rawSource = readOwnPropStrict(metadata, 'image_source');
  if (!isPlainRecord(rawSource)) return false;
  return (
    readOwnPropStrict(rawSource, 'kind') === 'official_logo' &&
    readOwnPropStrict(rawSource, 'url') === url
  );
}

async function applyLogoToEmptyItem(
  supabase: RateSupabaseClient,
  itemId: string,
  logoUrl: string,
  onBeforeUpdate?: () => void
): Promise<number> {
  const curRaw = await supabase
    .from('items')
    .select('images, thumbnail')
    .eq('id', itemId)
    .maybeSingle();
  const row = readLogoPostgrestMaybeSingle(curRaw, 'read items');
  // A picture that arrived since the plan is never overwritten.
  if (!row) return 0;
  const rawThumb = readOwnPropStrict(row, 'thumbnail');
  const curImages = readSafeStrings(readOwnPropStrict(row, 'images'), 'read items');
  if (rawThumb || !curImages.every(x => x.trim() === '')) return 0;
  onBeforeUpdate?.();
  const iRaw = await supabase
    .from('items')
    .update({ images: [logoUrl], thumbnail: logoUrl })
    .eq('id', itemId)
    .is('thumbnail', null)
    .select('id');
  const iRows = readLogoPostgrestArray(iRaw, 'write items');
  if (iRows.length > 1) {
    throw new Error(
      `write items: PostgREST updated ${iRows.length} rows for single item ${itemId}`
    );
  }
  if (iRows.length === 1) {
    assertExpectedUpdateId(iRows[0]!, itemId, 'write items');
  }
  return iRows.length;
}

type MasterRollbackOutcome = 'rolled_back' | 'cas_miss' | 'error';

async function rollbackMasterLogo(
  supabase: RateSupabaseClient,
  masterId: string,
  restorePatch: {
    readonly images: string[];
    readonly thumbnail: string | null;
    readonly metadata: Record<string, unknown>;
    readonly updated_at: string;
  },
  expectedUpdatedAt: string,
  expectedThumbnail: string | null
): Promise<MasterRollbackOutcome> {
  try {
    let query = supabase
      .from('master_products')
      .update(restorePatch)
      .eq('id', masterId)
      .eq('updated_at', expectedUpdatedAt);
    query =
      expectedThumbnail === null
        ? query.is('thumbnail', null)
        : query.eq('thumbnail', expectedThumbnail);
    const rbRaw = await query.select('id');
    const rbRows = readLogoPostgrestArray(rbRaw, 'rollback master_products');
    if (rbRows.length > 1) {
      throw new Error(
        `rollback master_products: PostgREST updated ${rbRows.length} rows for single master ${masterId}`
      );
    }
    if (rbRows.length === 1) {
      assertExpectedUpdateId(rbRows[0]!, masterId, 'rollback master_products');
      return 'rolled_back';
    }
    return 'cas_miss';
  } catch {
    // Best-effort compensating rollback: never clobber a concurrent writer, never mask the
    // primary item error, and never leak rollback error internals.
    return 'error';
  }
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function createSupabaseLogoStore(supabase: RateSupabaseClient): LogoStore {
  return {
    async listMasters() {
      const rows: LogoMasterRow[] = [];
      const seenMasterIds = new Set<string>();
      for (let pageIndex = 0; ; pageIndex += 1) {
        if (pageIndex >= MAX_OFFICIAL_LOGO_PAGES) {
          throw new Error(
            `read master_products: exceeded maximum pagination limit (${MAX_OFFICIAL_LOGO_PAGES} pages)`
          );
        }
        const from = pageIndex * PAGE_SIZE;
        const raw = await supabase
          .from('master_products')
          .select(
            'id, model_key, name, brand, entity_type, item_id, images, thumbnail, metadata, updated_at'
          )
          .in('entity_type', ['organization', 'service', 'place'])
          .eq('status', 'published')
          .order('id')
          .range(from, from + PAGE_SIZE - 1);
        const page = readLogoPostgrestArray(raw, 'read master_products');
        if (page.length > PAGE_SIZE) {
          throw new Error(
            `read master_products: PostgREST returned oversized page (${page.length} rows, max ${PAGE_SIZE})`
          );
        }
        const pageIds = new Set<string>();
        let newInPage = 0;
        for (let i = 0; i < page.length; i += 1) {
          const r = page[i]!;
          const id = readRequiredId(r, 'id', 'read master_products', i);
          if (pageIds.has(id)) {
            throw new Error(
              `read master_products: PostgREST returned duplicate master id ${id} within page ${pageIndex}`
            );
          }
          pageIds.add(id);
          const rawEntityType = readOwnPropStrict(r, 'entity_type');
          if (typeof rawEntityType !== 'string' || !VALID_LOGO_ENTITIES.has(rawEntityType)) {
            throw new Error(
              `read master_products: PostgREST returned a malformed row at index ${i} (invalid entity_type)`
            );
          }
          const rawModelKey = readOwnPropStrict(r, 'model_key');
          const rawName = readOwnPropStrict(r, 'name');
          const rawBrand = readOwnPropStrict(r, 'brand');
          const rawItemId = readOwnPropStrict(r, 'item_id');
          const rawThumbnail = readOwnPropStrict(r, 'thumbnail');
          const rawUpdatedAt = readOwnPropStrict(r, 'updated_at');
          const images = readSafeStrings(readOwnPropStrict(r, 'images'), 'read master_products');
          const metadata = readSafePlainRecord(
            readOwnPropStrict(r, 'metadata'),
            'read master_products'
          );
          if (seenMasterIds.has(id)) {
            continue;
          }
          seenMasterIds.add(id);
          newInPage += 1;
          rows.push({
            id,
            model_key: typeof rawModelKey === 'string' ? rawModelKey : '',
            name: typeof rawName === 'string' ? rawName : '',
            brand: typeof rawBrand === 'string' ? rawBrand : '',
            entity_type: rawEntityType as LogoEntity,
            item_id: typeof rawItemId === 'string' ? rawItemId : null,
            images,
            thumbnail: typeof rawThumbnail === 'string' ? rawThumbnail : null,
            metadata,
            updated_at: typeof rawUpdatedAt === 'string' ? rawUpdatedAt : '',
            branch_group_key: null,
            website: null,
          });
        }
        if (page.length === PAGE_SIZE && newInPage === 0) {
          throw new Error(
            `read master_products: PostgREST pagination stalled on a repeated page (page ${pageIndex})`
          );
        }
        if (page.length < PAGE_SIZE) break;
      }
      const placeIds = rows.filter(r => r.entity_type === 'place').map(r => r.id);
      const details = new Map<
        string,
        { branch_group_key: string | null; website: string | null }
      >();
      for (const part of chunks(placeIds, IN_CHUNK)) {
        const raw = await supabase
          .from('place_details')
          .select('master_id, branch_group_key, website')
          .in('master_id', part);
        const detailRows = readLogoPostgrestArray(raw, 'read place_details');
        for (let i = 0; i < detailRows.length; i += 1) {
          const d = detailRows[i]!;
          const masterId = readRequiredId(d, 'master_id', 'read place_details', i);
          const rawBranchGroupKey = readOwnPropStrict(d, 'branch_group_key');
          const rawWebsite = readOwnPropStrict(d, 'website');
          details.set(masterId, {
            branch_group_key: typeof rawBranchGroupKey === 'string' ? rawBranchGroupKey : null,
            website: typeof rawWebsite === 'string' ? rawWebsite : null,
          });
        }
      }
      return rows.map(r => {
        const d = details.get(r.id);
        return d ? { ...r, branch_group_key: d.branch_group_key, website: d.website } : r;
      });
    },
    async listItems(ids) {
      const out = new Map<string, LogoItemRow>();
      for (const part of chunks(ids, IN_CHUNK)) {
        const raw = await supabase.from('items').select('id, images, thumbnail').in('id', part);
        const itemRows = readLogoPostgrestArray(raw, 'read items');
        for (let i = 0; i < itemRows.length; i += 1) {
          const r = itemRows[i]!;
          const id = readRequiredId(r, 'id', 'read items', i);
          const rawThumbnail = readOwnPropStrict(r, 'thumbnail');
          out.set(id, {
            id,
            images: readSafeStrings(readOwnPropStrict(r, 'images'), 'read items'),
            thumbnail: typeof rawThumbnail === 'string' ? rawThumbnail : null,
          });
        }
      }
      return out;
    },
    async writeLogo(w) {
      const isItemOnlyRepair =
        w.previous.master.thumbnail === w.logoUrl &&
        hasOfficialLogoMarker(w.previous.master.metadata, w.logoUrl);

      if (isItemOnlyRepair) {
        if (!w.itemId || !w.previous.item || w.previous.item.thumbnail) {
          return { master: 0, item: 0 };
        }
        // Verify master_products still holds this official logo and still links to the same Item.
        const curMasterRaw = await supabase
          .from('master_products')
          .select('thumbnail, metadata, updated_at, item_id')
          .eq('id', w.masterId)
          .maybeSingle();
        const curMaster = readLogoPostgrestMaybeSingle(curMasterRaw, 'read master_products');
        if (!curMaster) {
          return { master: 0, item: 0 };
        }
        const curThumb = readOwnPropStrict(curMaster, 'thumbnail');
        const curUpdatedAt = readOwnPropStrict(curMaster, 'updated_at');
        const curItemId = readOwnPropStrict(curMaster, 'item_id');
        if (
          curThumb !== w.logoUrl ||
          curUpdatedAt !== w.previous.master.updated_at ||
          curItemId !== w.itemId
        ) {
          return { master: 0, item: 0 };
        }
        const curMasterMetadata = readSafePlainRecord(
          readOwnPropStrict(curMaster, 'metadata'),
          'read master_products'
        );
        if (!hasOfficialLogoMarker(curMasterMetadata, w.logoUrl)) {
          return { master: 0, item: 0 };
        }
        const item = await applyLogoToEmptyItem(supabase, w.itemId, w.logoUrl);
        return { master: 0, item };
      }

      const metadata = { ...w.previous.master.metadata, image_source: w.imageSource };
      const nextUpdatedAt = new Date().toISOString();
      // Select `updated_at` back because rate.master_products has a BEFORE UPDATE trigger
      // (`trg_rate_master_products_set_updated_at`) that stamps server `now()` with microseconds.
      const mRaw = await supabase
        .from('master_products')
        .update({
          images: [w.logoUrl],
          thumbnail: w.logoUrl,
          metadata,
          updated_at: nextUpdatedAt,
        })
        .eq('id', w.masterId)
        .eq('updated_at', w.previous.master.updated_at)
        .is('thumbnail', null)
        .select('id, updated_at');
      const mRows = readLogoPostgrestArray(mRaw, 'write master_products');
      if (mRows.length > 1) {
        throw new Error(
          `write master_products: PostgREST updated ${mRows.length} rows for single master ${w.masterId}`
        );
      }
      let casUpdatedAt = nextUpdatedAt;
      if (mRows.length === 1) {
        assertExpectedUpdateId(mRows[0]!, w.masterId, 'write master_products');
        casUpdatedAt = readReturnedUpdatedAt(mRows[0]!, nextUpdatedAt);
      }
      const master = mRows.length;
      let item = 0;
      // The Item is only touched when its master was, and only while the Item has no picture.
      if (master === 1 && w.itemId && w.previous.item && !w.previous.item.thumbnail) {
        let itemWriteAttempted = false;
        try {
          item = await applyLogoToEmptyItem(supabase, w.itemId, w.logoUrl, () => {
            itemWriteAttempted = true;
          });
        } catch (itemErr) {
          // Only roll back master_products when items was never written (read failure). Once an
          // items update has been issued, it may have committed on the database despite a 5xx or
          // lost response: keep master_products intact so --revert can always remove the logo
          // from both rows, while a subsequent --apply re-run repairs the empty Item if the write
          // did not commit (without ever touching concurrent items.metadata or shared Items).
          if (!itemWriteAttempted) {
            const outcome = await rollbackMasterLogo(
              supabase,
              w.masterId,
              {
                images: [...w.previous.master.images],
                thumbnail: w.previous.master.thumbnail,
                metadata: { ...w.previous.master.metadata },
                updated_at: w.previous.master.updated_at,
              },
              casUpdatedAt,
              w.logoUrl
            );
            if (outcome !== 'rolled_back') {
              try {
                logger.warn(
                  'logos.master_rollback_unconfirmed',
                  'Compensating master_products rollback was not confirmed after items read failure; inspect row or run --revert.',
                  { masterId: w.masterId, stage: 'write', outcome }
                );
              } catch {
                // Never mask the primary items error.
              }
            }
          }
          throw itemErr;
        }
      }
      return { master, item };
    },
    async restoreLogo(w) {
      const prev = w.previous.master;
      // Only the logo comes off: whatever else changed on the row since the apply stays.
      const curRaw = await supabase
        .from('master_products')
        .select('images, metadata, updated_at, thumbnail, item_id')
        .eq('id', w.masterId)
        .maybeSingle();
      const row = readLogoPostgrestMaybeSingle(curRaw, 'read master_products');
      if (!row) {
        return { master: 0, item: 0 };
      }
      const curThumbnail = readOwnPropStrict(row, 'thumbnail');
      const curUpdatedAt = readOwnPropStrict(row, 'updated_at');
      const curItemId = readOwnPropStrict(row, 'item_id');
      if (curThumbnail !== w.logoUrl || typeof curUpdatedAt !== 'string') {
        return { master: 0, item: 0 };
      }
      // Only a master whose `metadata.image_source` records THIS logo write is reverted: a thumbnail
      // that merely equals the URL (a hand-set picture, a doctored snapshot) is left alone.
      const curMetadata = readSafePlainRecord(
        readOwnPropStrict(row, 'metadata'),
        'read master_products'
      );
      const source = readSafePlainRecord(
        readOwnPropStrict(curMetadata, 'image_source'),
        'read master_products'
      );
      if (
        readOwnPropStrict(source, 'kind') !== 'official_logo' ||
        readOwnPropStrict(source, 'url') !== w.logoUrl
      ) {
        return { master: 0, item: 0 };
      }
      const rawImages =
        hasOwnStrict(row, 'images') === true ? readOwnPropStrict(row, 'images') : undefined;
      const curImages =
        rawImages === undefined ? [w.logoUrl] : readSafeStrings(rawImages, 'read master_products');
      const metadata: Record<string, unknown> = { ...curMetadata };
      if (Object.hasOwn(prev.metadata, 'image_source')) {
        metadata.image_source = prev.metadata.image_source;
      } else {
        delete metadata.image_source;
      }
      const restoreUpdatedAt = new Date().toISOString();
      let masterUpdate = supabase
        .from('master_products')
        .update({
          images: [...prev.images],
          thumbnail: prev.thumbnail,
          metadata,
          updated_at: restoreUpdatedAt,
        })
        .eq('id', w.masterId)
        .eq('updated_at', curUpdatedAt)
        .eq('thumbnail', w.logoUrl);
      // The Item is put back below only while it is the one this read saw: a master re-linked in
      // between is not touched.
      if (typeof curItemId === 'string') masterUpdate = masterUpdate.eq('item_id', curItemId);
      // Select `updated_at` back because rate.master_products BEFORE UPDATE trigger stamps now().
      const mRaw = await masterUpdate.select('id, updated_at');
      const mRows = readLogoPostgrestArray(mRaw, 'restore master_products');
      if (mRows.length > 1) {
        throw new Error(
          `restore master_products: PostgREST updated ${mRows.length} rows for single master ${w.masterId}`
        );
      }
      let casUpdatedAt = restoreUpdatedAt;
      if (mRows.length === 1) {
        assertExpectedUpdateId(mRows[0]!, w.masterId, 'restore master_products');
        casUpdatedAt = readReturnedUpdatedAt(mRows[0]!, restoreUpdatedAt);
      }
      const master = mRows.length;
      let item = 0;
      // The Item is put back only while it still belongs to the master: a snapshot (or a row)
      // naming another master's Item never reaches it.
      if (master === 1 && w.itemId && w.previous.item && curItemId === w.itemId) {
        try {
          const iRaw = await supabase
            .from('items')
            .update({ images: [...w.previous.item.images], thumbnail: w.previous.item.thumbnail })
            .eq('id', w.itemId)
            .eq('thumbnail', w.logoUrl)
            .select('id');
          const iRows = readLogoPostgrestArray(iRaw, 'restore items');
          if (iRows.length > 1) {
            throw new Error(
              `restore items: PostgREST updated ${iRows.length} rows for single item ${w.itemId}`
            );
          }
          if (iRows.length === 1) {
            assertExpectedUpdateId(iRows[0]!, w.itemId, 'restore items');
          }
          item = iRows.length;
        } catch (itemErr) {
          const outcome = await rollbackMasterLogo(
            supabase,
            w.masterId,
            {
              images: [...curImages],
              thumbnail: curThumbnail,
              metadata: { ...curMetadata },
              updated_at: curUpdatedAt,
            },
            casUpdatedAt,
            prev.thumbnail
          );
          if (outcome !== 'rolled_back') {
            try {
              logger.warn(
                'logos.master_rollback_unconfirmed',
                'Compensating master_products rollback was not confirmed after items restore failure; item may still hold the logo and needs manual inspection because re-running --revert skips rows whose master no longer holds the logo.',
                { masterId: w.masterId, itemId: w.itemId, stage: 'restore', outcome }
              );
            } catch {
              // Never mask the primary items error.
            }
          }
          throw itemErr;
        }
      }
      return { master, item };
    },
  };
}

/* ------------------------------------------------------------------------------------------ */
/* The network picker                                                                         */
/* ------------------------------------------------------------------------------------------ */

/** Reads the site, extracts the candidates and judges their pictures, over the real network. */
export async function pickForSiteOverNetwork(
  siteUrl: string,
  brandTokens: readonly string[] = []
): Promise<{
  result: LogoPickResult;
  reachable: boolean;
}> {
  // The stored URL is often a deep page that moved ("/gioi-thieu"): try it, then the site's root,
  // each with and without "www.".
  const tryUrls: string[] = [];
  const addUrl = (u: URL): void => {
    const text = u.toString();
    if (!tryUrls.includes(text)) tryUrls.push(text);
  };
  try {
    const stored = new URL(siteUrl);
    const root = new URL('/', stored);
    for (const base of [stored, root]) {
      addUrl(base);
      const alt = new URL(base.toString());
      alt.hostname = base.hostname.startsWith('www.')
        ? base.hostname.slice(4)
        : `www.${base.hostname}`;
      addUrl(alt);
    }
  } catch {
    tryUrls.push(siteUrl);
  }
  let page: { url: string; html: string } | null = null;
  for (const url of tryUrls) {
    page = await fetchPage(url);
    if (page) break;
  }
  if (!page) return { result: { logo: null, rejected: [], candidates: 0 }, reachable: false };
  const candidates = extractLogoCandidates(page.html, page.url, brandTokens);
  const result = await pickLogo(candidates, siteUrl, {
    brandTokens,
    fetchImage: async url => {
      const got = await fetchImageBytes(url);
      return got ? { url: got.url, contentType: got.contentType, bytes: got.bytes } : null;
    },
  });
  return { result, reachable: true };
}

/** Judges a hand-pinned logo URL over the real network. */
export async function pickPinnedOverNetwork(
  logoUrl: string,
  siteUrl: string | null,
  brandTokens: readonly string[] = []
): Promise<LogoPickResult> {
  return pickPinnedLogo(logoUrl, siteUrl ?? logoUrl, {
    brandTokens,
    fetchImage: async url => {
      const got = await fetchImageBytes(url);
      return got ? { url: got.url, contentType: got.contentType, bytes: got.bytes } : null;
    },
  });
}

export async function setOfficialLogos(args: LogoArgs): Promise<LogoResult> {
  const snapshotDir = path.resolve(args.snapshotDir ?? DEFAULT_SNAPSHOT_DIR);
  // A bad path fails here, not after minutes of fetching. (The file name is checked at the write.)
  if (args.apply) await assertNoSymlink(path.join(snapshotDir, 'snapshot.json'));
  if (args.reportJson !== undefined) await assertNoSymlink(args.reportJson);
  const store = createSupabaseLogoStore(await createRateSupabaseClientFromEnv());
  return runLogos(store, args, {
    pickForSite: pickForSiteOverNetwork,
    pickPinned: pickPinnedOverNetwork,
    writeSnapshot: createLogoSnapshotWriter(snapshotDir),
    announce: line => process.stdout.write(`${line}\n`),
  });
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]!).href;

if (isDirectExecution) {
  (async () => {
    dotenv.config({ quiet: true });
    dotenv.config({ path: '../../.env', quiet: true });
    const args = parseLogoArgs(process.argv.slice(2));
    if (args.revert !== undefined) {
      const snapshot = await readLogoSnapshot(args.revert);
      if (!args.apply) {
        process.stdout.write(`${formatRevert(snapshot)}\n`);
        return;
      }
      const store = createSupabaseLogoStore(await createRateSupabaseClientFromEnv());
      const result = await runRevert(store, snapshot, args);
      process.stdout.write(
        `reverted: ${result.restored} master(s)${result.skipped.length ? `; skipped ${result.skipped.join('; ')}` : ''}\n`
      );
      return;
    }
    const result = await setOfficialLogos(args);
    if (args.reportJson !== undefined) await writeLogoReport(args.reportJson, result.plan.orgs);
    process.stdout.write(`${formatLogoPlan(result.plan)}\n`);
    if (result.dryRun) {
      process.stdout.write(
        `dry run: nothing written; to apply: --apply --expect ${result.plan.writes.length}\n`
      );
      const pin = logoPinHint(result.plan);
      if (pin !== null) process.stdout.write(`To pin this plan: ${pin}\n`);
    } else {
      process.stdout.write(
        `applied: ${result.written} master(s) changed${result.skipped.length ? `; skipped ${result.skipped.join('; ')}` : ''}\n`
      );
    }
  })().catch((err: unknown) => {
    logger.error('logos.fatal', `Logo run failed: ${errorText(err)}`);
    process.exit(1);
  });
}

export type { LogoRejection, LogoSource };
