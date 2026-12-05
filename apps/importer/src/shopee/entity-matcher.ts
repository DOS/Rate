import crypto from 'node:crypto';
import {
  UNKNOWN_VARIANT_KEY,
  composeModelKey,
  isItemKey,
  isSizedVariantKey,
  splitModelKey,
  type VariantSource,
} from '@repo/shared-data';
import {
  CANONICAL_CATEGORY_SLUGS,
  EXPLICIT_KEY_CATEGORY_SLUGS,
  EXPLICIT_SERVICE_CATEGORY_SLUGS,
  ORGANIZATION_CATEGORY_SLUGS,
  SIZELESS_CATEGORY_SLUGS,
  UnkeyableProductTitleError,
  SERVICE_CATEGORY_SLUGS,
  PLACE_CATEGORY_SLUGS,
  detectCategorySlug,
  type CanonicalCategorySlug,
  type NormalizedProductCandidate,
} from './product-normalizer.js';
import { applyCategorySpecTemplate, mergeCustomFields } from '@repo/shared-data/rules';
import { categoryNeedsAiSpecs, specificationsCompleteForCategory } from './ai-enrich-guards.js';
import { AiSpecEnricher, mergeProductSpecifications } from './ai-spec-enricher.js';
import { mergeKeySpecs } from './jobs/backfill-specs.js';
import { createImporterLogger, errorDetail } from './logger.js';
import { resolveItemModelMode, type ItemModelMode } from './item-model-flag.js';
import { detectFuzzyIdentityConflict } from './model-code-conflict.js';
import { conflictingVariantAttributes } from './variant-attributes.js';
import { selectWorkingImages, type ImageProbe } from './image-probe.js';
import type { RateSupabaseClient } from './types.js';

const logger = createImporterLogger('EntityMatcher');

const VALID_CATEGORY_SLUGS = CANONICAL_CATEGORY_SLUGS;

/** Minimum pg_trgm similarity returned from RPC so ambiguous near-misses (0.65..0.69) can be flagged as draft */
export const ENTITY_MATCH_CANDIDATE_FLOOR = 0.65;
/** Minimum pg_trgm similarity required to auto-merge into an existing Master Product */
export const ENTITY_MATCH_ACCEPT_THRESHOLD = 0.7;

const MAX_RAM_GB = 2048;
const MAX_STORAGE_GB = 65536;
const MAX_SCREEN_SIZE_INCH = 120;
const MAX_BATTERY_MAH = 500_000;
const MAX_EXPLICIT_SORT_ORDER = 9999;
export const MAX_ENTITY_IMAGES = 50;

function toValidExplicitSortOrder(value: unknown): number | null {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_EXPLICIT_SORT_ORDER
    ? value
    : null;
}

function cleanExplicitText(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > 0 && cleaned.length <= maxLen ? cleaned : null;
}

function trimOuterDashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 45) {
    start += 1;
  }
  while (end > start && value.charCodeAt(end - 1) === 45) {
    end -= 1;
  }
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

export function itemSlugFromExplicitItemKey(itemKey: string): string {
  return trimOuterDashes(
    itemKey
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/-+/g, '-')
  ).slice(0, 200);
}

const SENTINEL_MATCHER_ID_RE =
  /^(?:0+|null|undefined|nan|none|n\/a|unknown|infinity|-infinity|true|false|__proto__|constructor|prototype)$/i;

function hasControlOrSpaceChar(val: string): boolean {
  return /[\p{Cc}\s]/u.test(val);
}

/** True when a model_key's last segment is a storage size ("asus:zenbook-s-14:1024gb"). */
function isStorageKeyed(modelKey: unknown): boolean {
  return typeof modelKey === 'string' && /:\d+(?:gb|tb)$/i.test(modelKey);
}

function filterConflictingFuzzyRows<T>(
  rows: T[],
  candidateInfo: {
    title: string;
    model?: string | null;
    rawTitle?: string | null;
    categorySlug?: string | null;
    modelKey: string;
  },
  getMatchInfo: (row: T) => { name?: string | null; key?: string | null },
  eventName: 'entity_match.item_tier2_conflict_rejected' | 'entity_match.tier2_conflict_rejected'
): T[] {
  return rows.filter(row => {
    const matchInfo = getMatchInfo(row);
    const conflict = detectFuzzyIdentityConflict(
      {
        title: candidateInfo.title,
        model: candidateInfo.model,
        rawTitle: candidateInfo.rawTitle,
        categorySlug: candidateInfo.categorySlug,
      },
      matchInfo
    );
    if (!conflict) return true;
    logger.info(
      eventName,
      `Rejected Tier 2 fuzzy match "${matchInfo.name ?? ''}" for "${candidateInfo.title}" (${conflict.kind}: ${conflict.candidateValue} != ${conflict.matchValue})`,
      {
        kind: conflict.kind,
        candidateValue: conflict.candidateValue,
        matchValue: conflict.matchValue,
        modelKey: candidateInfo.modelKey,
      }
    );
    return false;
  });
}

export function sanitizeMatcherEntityId(raw: unknown, maxLen = 128): string {
  const str =
    typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0
      ? String(raw)
      : typeof raw === 'string'
        ? raw
        : '';
  if (!str) return '';
  const trimmed = str.trim();
  if (
    !trimmed ||
    trimmed.length > maxLen ||
    hasControlOrSpaceChar(trimmed) ||
    !/[a-zA-Z0-9]/.test(trimmed) ||
    SENTINEL_MATCHER_ID_RE.test(trimmed)
  ) {
    return '';
  }
  return trimmed;
}

/** A known boolean, or null when the value says nothing (DOS/Rate#1196). */
function toBooleanOrNull(val: unknown): boolean | null {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val === 1 ? true : val === 0 ? false : null;
  if (typeof val === 'string') {
    const lower = val.trim().toLowerCase();
    if (lower === 'true' || lower === '1') return true;
    if (lower === 'false' || lower === '0') return false;
  }
  return null;
}

export function sanitizeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || hasControlOrSpaceChar(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (!parsed.hostname) return null;
    if (
      parsed.hostname.startsWith('.') ||
      parsed.hostname.endsWith('.') ||
      parsed.hostname.includes('..')
    ) {
      return null;
    }
    if (parsed.port !== '' && parsed.port !== '80' && parsed.port !== '443') return null;
    return trimmed;
  } catch {
    return null;
  }
}

export function sanitizeHttpUrlList(urls: unknown): string[] {
  if (!Array.isArray(urls)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of urls) {
    if (out.length >= MAX_ENTITY_IMAGES) break;
    const valid = sanitizeHttpUrl(item);
    if (valid && !seen.has(valid)) {
      seen.add(valid);
      out.push(valid);
    }
  }
  return out;
}

export function toBoundedPositiveInt(value: unknown, max: number): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  let n: number;
  if (typeof value === 'string') {
    const cleaned = value.replace(/[\s\p{Cc}]+/gu, '');
    if (!cleaned || /^0[xob]/i.test(cleaned)) return null;
    n = Number(cleaned);
  } else {
    n = value;
  }
  return Number.isInteger(n) && n > 0 && n <= max ? n : null;
}

export function toBoundedPositiveNumber(value: unknown, max: number): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  let n: number;
  if (typeof value === 'string') {
    const cleaned = value.replace(/[\s\p{Cc}]+/gu, '');
    if (!cleaned || /^0[xob]/i.test(cleaned)) return null;
    n = Number(cleaned);
  } else {
    n = value;
  }
  return Number.isFinite(n) && n > 0 && n <= max ? n : null;
}

export interface EntityMatcherOptions {
  /** Item model rollout mode; defaults to the `RATE_ITEM_MODEL` env (see item-model-flag.ts). */
  itemModel?: ItemModelMode;
  /**
   * Asks the image CDN whether a picture still loads (DOS/Rate#2868). A new master drops the
   * pictures it reports dead, so the next one becomes its thumbnail. Unset, nothing is probed.
   */
  imageProbe?: ImageProbe;
}

export interface ItemMatchResult {
  /** The listing's Item; null only in mode `off`, where Items are not read. */
  itemId: string | null;
  /** The listing's variant (`cluster_id`); null = no variant, only in mode `nullable_variant`. */
  masterId: string | null;
  isNew: boolean;
  /** `products.variant_source`; null when the listing does not tell its variant. */
  variantSource: VariantSource | null;
}

type MatchedItem = { id: string; itemKey: string; categoryId?: string | null };

/**
 * A variant candidate with its Item's specs, description, key specs and images; the
 * variant keeps its own storage and RAM (design doc 4.1 "overrides only"). Explicit
 * service variants keep their own `custom_fields` isolated from sibling/Item fields
 * (DOS/Rate#2057). The flat columns follow the inherited specs so they never disagree.
 */
function inheritItemProfile(
  candidate: NormalizedProductCandidate,
  profile: ItemSpecProfile
): NormalizedProductCandidate {
  const specifications = mergeProductSpecifications(
    candidate.specifications,
    profile.specifications
  ) as Record<string, unknown>;
  const hardware = (specifications.hardware ?? {}) as Record<string, unknown>;
  const ownHardware = (candidate.specifications?.hardware ?? {}) as Record<string, unknown>;
  specifications.hardware = {
    ...hardware,
    storage_gb: ownHardware.storage_gb,
    ram_gb: ownHardware.ram_gb,
  };
  if (candidate.explicit_service_key) {
    const ownCustomFields = mergeCustomFields(undefined, candidate.specifications?.custom_fields);
    if (ownCustomFields) {
      specifications.custom_fields = ownCustomFields;
    } else {
      delete specifications.custom_fields;
    }
  } else {
    const mergedCustomFields = mergeCustomFields(
      profile.specifications.custom_fields,
      candidate.specifications?.custom_fields
    );
    if (mergedCustomFields) {
      specifications.custom_fields = mergedCustomFields;
    }
  }
  const ownKeySpecs = (candidate.key_specs ?? {}) as Record<string, unknown>;
  const itemKeySpecs = { ...profile.keySpecs };
  delete itemKeySpecs.storage;
  delete itemKeySpecs.ram;
  const display = profile.specifications.display;
  const battery = profile.specifications.battery;
  const cellular = profile.specifications.cellular;
  return {
    ...candidate,
    description: profile.description ?? candidate.description,
    screen_size_inch: display?.size_inch ?? candidate.screen_size_inch,
    battery_mah: battery?.capacity_mah ?? candidate.battery_mah,
    has_5g:
      typeof cellular?.has_5g === 'boolean' ? cellular.has_5g : toBooleanOrNull(candidate.has_5g),
    specifications: specifications as NormalizedProductCandidate['specifications'],
    key_specs: {
      ...itemKeySpecs,
      ...(ownKeySpecs.storage !== undefined ? { storage: ownKeySpecs.storage } : {}),
      ...(ownKeySpecs.ram !== undefined ? { ram: ownKeySpecs.ram } : {}),
    } as NormalizedProductCandidate['key_specs'],
    images: profile.images.length > 0 ? profile.images : candidate.images,
  };
}

/** Item-level specs a new variant inherits (design doc 4.1, DOS/Rate#1152). */
type ItemSpecProfile = {
  description: string | null;
  specifications: ReturnType<typeof mergeProductSpecifications>;
  keySpecs: Record<string, unknown>;
  images: string[];
};

/** The Item a new variant is created under: its status, and its specs when it has any. */
type ParentItem = {
  status: string | null;
  profile: ItemSpecProfile | null;
  variantKnown: boolean;
};

export class EntityMatcher {
  private enricher: AiSpecEnricher;
  private categorySlugCache = new Map<string, CanonicalCategorySlug | null>();
  public readonly itemModel: ItemModelMode;
  private readonly imageProbe: ImageProbe | undefined;

  constructor(
    private supabase: RateSupabaseClient,
    enricher?: AiSpecEnricher,
    options: EntityMatcherOptions = {}
  ) {
    this.enricher = enricher ?? new AiSpecEnricher();
    this.itemModel = options?.itemModel ?? resolveItemModelMode();
    this.imageProbe = options?.imageProbe;
  }

  /**
   * Item-first matching (DOS/Rate#1151, #1984, design doc section 4.5):
   * 1. Item by `itemIdHint`, then by exact `item_key`, then fuzzy on Item names
   *    (`match_item`). Item names carry no storage, so a bare title can no longer
   *    land on a sized variant (#1105).
   * 2. Known size: the variant by exact `(item_id, variant_key)`, created when missing.
   * 3. Size not stated: a single-variant Item's one variant. On a multi-size Item, no
   *    variant in mode `nullable_variant`, the Item's `unknown` variant in mode `item`.
   * 4. No Item: seed a master as today; the M1 sync trigger creates its draft Item.
   */
  public async resolveItemAndVariant(
    candidate: NormalizedProductCandidate,
    categoryId?: string,
    rawTitle?: string,
    options: { itemIdHint?: string | null } = {}
  ): Promise<ItemMatchResult> {
    const input = this.sanitizeCandidateInput(candidate, categoryId, rawTitle);
    candidate = input.candidate;
    const { safeModelKey, safeCategoryId, safeRawTitle } = input;
    const keys = splitModelKey(safeModelKey);
    if (!keys) {
      throw new Error(
        `[EntityMatcher] model_key is not in brand:model:variant shape: ${JSON.stringify(safeModelKey)}`
      );
    }
    const variantKnown =
      typeof candidate.variant_known === 'boolean'
        ? candidate.variant_known
        : keys.variantKey !== UNKNOWN_VARIANT_KEY ||
          SIZELESS_CATEGORY_SLUGS.has(candidate.category_slug);
    const variantSource: VariantSource | null = variantKnown
      ? (candidate.variant_source ??
        (keys.variantKey === UNKNOWN_VARIANT_KEY ? 'single_variant' : 'title'))
      : null;

    if (
      candidate.explicit_service_key &&
      !EXPLICIT_KEY_CATEGORY_SLUGS.has(candidate.category_slug) &&
      !EXPLICIT_SERVICE_CATEGORY_SLUGS.has(candidate.category_slug)
    ) {
      throw new Error(
        `[EntityMatcher] Refusing explicit key ${JSON.stringify(safeModelKey)} for non-service category ${JSON.stringify(candidate.category_slug)}`
      );
    }

    // 1. Item: caller hint, exact item_key, then fuzzy on Item names.
    let item: MatchedItem | null = null;
    let ambiguousFuzzy = false;
    const safeItemIdHint = sanitizeMatcherEntityId(options?.itemIdHint, 128);
    if (safeItemIdHint) {
      item = await this.findItem('id', safeItemIdHint);
      if (item) {
        logger.info('entity_match.item_hint', `Item from caller hint: ${item.itemKey}`, {
          itemId: item.id,
        });
      } else {
        logger.warn('entity_match.item_hint_missing', `itemIdHint ${safeItemIdHint} not found`, {
          itemIdHint: safeItemIdHint,
        });
      }
    }
    if (!item) {
      item = await this.findItem('item_key', keys.itemKey);
      if (item) {
        logger.info('entity_match.item_tier1_exact', `Item Tier 1 exact: ${item.itemKey}`, {
          itemId: item.id,
        });
      }
    }
    if (candidate.explicit_service_key && item) {
      if (item.categoryId && safeCategoryId && item.categoryId !== safeCategoryId) {
        throw new Error(
          `[EntityMatcher] Refusing to bind explicit service key ${JSON.stringify(safeModelKey)} (category ${safeCategoryId}) onto Item ${item.id} (${item.itemKey}, category ${item.categoryId})`
        );
      }
      if (item.itemKey && item.itemKey !== keys.itemKey) {
        throw new Error(
          `[EntityMatcher] Refusing to bind explicit service key ${JSON.stringify(safeModelKey)} onto foreign Item ${item.id} (${item.itemKey})`
        );
      }
    }
    let fuzzyItem = false;
    if (!item && !candidate.explicit_service_key) {
      const fuzzy = await this.fuzzyMatchItem(candidate, safeRawTitle);
      item = fuzzy.item;
      fuzzyItem = Boolean(fuzzy.item);
      ambiguousFuzzy = fuzzy.ambiguous;
    }

    // 4. No Item: seed the master under the candidate's own key. A new Item's one
    // variant (sized or `unknown`) is its only variant until a sized one appears.
    const seedOwnKey = async (): Promise<ItemMatchResult> => {
      const seeded = await this.seedMasterProduct(
        candidate,
        safeModelKey,
        safeCategoryId,
        safeRawTitle,
        ambiguousFuzzy
      );
      const itemId = await this.itemIdOfMaster(seeded.masterId);
      if (!item && seeded.isNew && candidate.explicit_service_key) {
        await this.syncSeededExplicitItem(itemId, keys.itemKey, candidate);
      }
      return { itemId, masterId: seeded.masterId, isNew: seeded.isNew, variantSource };
    };
    if (!item) return seedOwnKey();
    if (!isItemKey(item.itemKey)) {
      throw new Error(
        `[EntityMatcher] Item ${item.id} has no brand:model key (${JSON.stringify(item.itemKey)}); cannot place a variant under it`
      );
    }

    const variants = await this.listItemVariants(item.id);
    let targetVariantKey = keys.variantKey;

    if (variantKnown) {
      // 2. Known size: exact (item_id, variant_key), as Tier 1 matches an exact model_key.
      // A sizeless line keyed `unknown` also takes a live `standard` variant (seed keys).
      const exact =
        variants.find(v => v.variant_key === keys.variantKey) ??
        (keys.variantKey === UNKNOWN_VARIANT_KEY
          ? variants.find(v => v.variant_key === 'standard' && v.status !== 'archived')
          : undefined);
      // An archived variant takes no new listings once variants may be NULL; mode
      // item keeps Tier 1's rule (it links to the existing row).
      if (exact?.status === 'archived' && this.itemModel === 'nullable_variant') {
        logger.info(
          'entity_match.variant_archived',
          `Variant ${exact.variant_key} of ${item.itemKey} is archived: no variant`,
          { itemId: item.id, masterId: exact.id }
        );
        return { itemId: item.id, masterId: null, isNew: false, variantSource: null };
      }
      if (exact) {
        if (candidate.explicit_service_key) {
          await this.syncExplicitVariantFields(exact, candidate);
        }
        logger.info('entity_match.variant_exact', `Variant ${keys.variantKey} of ${item.itemKey}`, {
          itemId: item.id,
          masterId: exact.id,
        });
        return { itemId: item.id, masterId: exact.id, isNew: false, variantSource };
      }
    } else {
      // 3. Size not stated. Multi-size = a live sized variant (design doc 4.2).
      const live = variants.filter(v => v.status !== 'archived');
      const multiSize = live.some(v => isSizedVariantKey(v.variant_key));
      if (multiSize && this.itemModel === 'nullable_variant') {
        logger.info(
          'entity_match.variant_unknown',
          `Size not stated on multi-size Item ${item.itemKey}: no variant`,
          { itemId: item.id }
        );
        return { itemId: item.id, masterId: null, isNew: false, variantSource: null };
      }
      const unknownVariant = live.find(v => v.variant_key === UNKNOWN_VARIANT_KEY);
      const only = multiSize
        ? unknownVariant
        : (unknownVariant ??
          live.find(v => v.variant_key === 'standard') ??
          (live.length === 1 ? live[0] : undefined));
      if (only) {
        logger.info(
          'entity_match.variant_size_not_stated',
          `Size not stated: variant ${only.variant_key} of ${item.itemKey}`,
          { itemId: item.id, masterId: only.id, multiSize }
        );
        return { itemId: item.id, masterId: only.id, isNew: false, variantSource: null };
      }
      targetVariantKey = UNKNOWN_VARIANT_KEY;
      // A retired `unknown` variant (M3) is never seeded again: the upsert would
      // adopt the archived row.
      if (variants.some(v => v.variant_key === UNKNOWN_VARIANT_KEY)) {
        if (this.itemModel === 'nullable_variant') {
          return { itemId: item.id, masterId: null, isNew: false, variantSource: null };
        }
        throw new Error(
          `[EntityMatcher] ${item.itemKey}:unknown is archived; RATE_ITEM_MODEL=item cannot place a listing with no stated size`
        );
      }
    }

    // A fuzzy Item hit only links to variants that exist, as Tier 2 only links to
    // existing masters: the listing's own name and model may not be the Item's
    // ("iPhone 15 Pro Max" ~ "iPhone 15 Pro"), so a new variant gets its own key.
    if (fuzzyItem) return seedOwnKey();

    // Missing variant of a known Item: create it under the Item's own key. It takes the
    // Item's specs (only storage and RAM are its own) and, for a stated size, the
    // Item's publish state: a new size of a published Item is published (design doc
    // 4.5 step 2, DOS/Rate#1152).
    const variantModelKey = composeModelKey(item.itemKey, targetVariantKey);
    const parent = await this.parentItem(item.id, variantKnown);
    const seeded = await this.seedMasterProduct(
      { ...candidate, model_key: variantModelKey },
      variantModelKey,
      safeCategoryId,
      safeRawTitle,
      ambiguousFuzzy,
      parent
    );
    logger.info(
      'entity_match.variant_created',
      `Variant ${targetVariantKey} of ${item.itemKey}: ${seeded.masterId}`,
      { itemId: item.id, masterId: seeded.masterId, isNew: seeded.isNew }
    );
    return { itemId: item.id, masterId: seeded.masterId, isNew: seeded.isNew, variantSource };
  }

  private async findItem(column: 'id' | 'item_key', value: string): Promise<MatchedItem | null> {
    const { data, error } = await this.supabase
      .from('items')
      .select('id, item_key, category_id')
      .eq(column, value)
      .maybeSingle();
    if (error) {
      throw new Error(
        `[EntityMatcher] Item lookup by ${column} ${value} failed${errorDetail(error)}`
      );
    }
    const row = data as { id?: unknown; item_key?: unknown; category_id?: unknown } | null;
    const id = sanitizeMatcherEntityId(row?.id, 128);
    return id
      ? {
          id,
          itemKey: typeof row?.item_key === 'string' ? row.item_key : '',
          categoryId: sanitizeMatcherEntityId(row?.category_id, 128) || null,
        }
      : null;
  }

  /** Item Tier 2: pg_trgm on Item names through `rate.match_item` (design doc 4.5). */
  private async fuzzyMatchItem(
    candidate: NormalizedProductCandidate,
    rawTitle?: string
  ): Promise<{ item: MatchedItem | null; ambiguous: boolean }> {
    const searchTitle =
      typeof candidate.item_name === 'string' && candidate.item_name.trim()
        ? candidate.item_name
        : `${candidate.brand} ${candidate.model}`;
    const { data, error } = await this.supabase.rpc('match_item', {
      search_title: searchTitle,
      p_brand: candidate.brand,
      p_model: candidate.model,
      p_threshold: ENTITY_MATCH_CANDIDATE_FLOOR,
    });
    // As in Tier 2: an RPC failure aborts instead of seeding a duplicate Item.
    if (error) {
      throw new Error(
        `[EntityMatcher] Item Tier 2 fuzzy match failed (model_key ${candidate.model_key})${errorDetail(error)}`
      );
    }
    const rows = Array.isArray(data)
      ? data.filter(m => {
          if (!m || typeof m !== 'object' || Array.isArray(m)) return false;
          if (!sanitizeMatcherEntityId(m.item_id, 128)) return false;
          const sim = typeof m.similarity === 'boolean' ? Number.NaN : Number(m.similarity);
          return Number.isFinite(sim) && sim >= ENTITY_MATCH_CANDIDATE_FLOOR && sim <= 1;
        })
      : [];
    // An Item whose name states another pack size, stage, connectivity or case material is
    // another product, however alike the names score (DOS/Rate#2535).
    const compatible = rows.filter(m => {
      const conflicts = conflictingVariantAttributes(
        searchTitle,
        String(m.name ?? ''),
        candidate.category_slug
      );
      if (conflicts.length > 0) {
        logger.info(
          'entity_match.item_tier2_variant_conflict',
          `Item Tier 2 skipped "${String(m.name ?? '')}" for "${searchTitle}": ${conflicts.join(', ')} differ.`,
          { modelKey: candidate.model_key, conflicts }
        );
      }
      return conflicts.length === 0;
    });
    const compatibleRows = filterConflictingFuzzyRows(
      compatible,
      {
        title: searchTitle,
        model: candidate.model,
        rawTitle: rawTitle ?? (candidate.name !== searchTitle ? candidate.name : undefined),
        categorySlug: candidate.category_slug,
        modelKey: candidate.model_key,
      },
      m => ({
        name: typeof m.name === 'string' ? m.name : '',
        key: typeof m.item_key === 'string' ? m.item_key : '',
      }),
      'entity_match.item_tier2_conflict_rejected'
    );
    const top = compatibleRows[0];
    if (!top) return { item: null, ambiguous: false };
    const sim = Number(top.similarity);
    if (sim < ENTITY_MATCH_ACCEPT_THRESHOLD) {
      logger.warn(
        'entity_match.item_tier2_ambiguous',
        `Item Tier 2 best similarity ${(sim * 100).toFixed(1)}% < ${(ENTITY_MATCH_ACCEPT_THRESHOLD * 100).toFixed(0)}%: seeding as draft if new.`,
        { similarity: sim, modelKey: candidate.model_key }
      );
      return { item: null, ambiguous: true };
    }
    const item = {
      id: sanitizeMatcherEntityId(top.item_id, 128),
      itemKey: typeof top.item_key === 'string' ? top.item_key : '',
    };
    logger.info(
      'entity_match.item_tier2_fuzzy',
      `Item Tier 2: "${searchTitle}" ~= "${top.name}" (similarity: ${(sim * 100).toFixed(1)}%)`,
      { itemId: item.id, similarity: sim }
    );
    return { item, ambiguous: false };
  }

  /**
   * The Item a new variant goes under: its status, and the Item-level fields the variant
   * inherits (design doc 4.1). `profile` is null when the Item has no specs yet (a draft
   * Item the M1 trigger just created): the variant is then enriched as before.
   */
  private async parentItem(itemId: string, variantKnown: boolean): Promise<ParentItem> {
    const { data, error } = await this.supabase
      .from('items')
      .select('id, status, description, specifications, key_specs, images')
      .eq('id', itemId)
      .maybeSingle();
    if (error) {
      throw new Error(`[EntityMatcher] Item profile lookup for ${itemId} failed: ${error.message}`);
    }
    const row = data as Record<string, unknown> | null;
    const status = typeof row?.status === 'string' ? row.status : null;
    const specifications = mergeProductSpecifications(undefined, row?.specifications);
    const hasSpecs = Object.entries(specifications).some(
      ([group, fields]) =>
        group !== 'category_slug' &&
        group !== 'custom_fields' &&
        Boolean(fields) &&
        typeof fields === 'object' &&
        Object.values(fields as Record<string, unknown>).some(v => v !== undefined && v !== null)
    );
    const profile: ItemSpecProfile | null =
      row && hasSpecs
        ? {
            description: typeof row.description === 'string' ? row.description : null,
            specifications,
            keySpecs:
              row.key_specs && typeof row.key_specs === 'object' && !Array.isArray(row.key_specs)
                ? (row.key_specs as Record<string, unknown>)
                : {},
            images: sanitizeHttpUrlList(row.images),
          }
        : null;
    return { status, profile, variantKnown };
  }

  private async listItemVariants(itemId: string): Promise<
    Array<{
      id: string;
      variant_key: string;
      variant_name: string | null;
      sort_order: number | null;
      status: string | null;
    }>
  > {
    const { data, error } = await this.supabase
      .from('master_products')
      .select('id, variant_key, variant_name, sort_order, status')
      .eq('item_id', itemId)
      .limit(200);
    if (error) {
      throw new Error(`[EntityMatcher] Variant lookup for Item ${itemId} failed: ${error.message}`);
    }
    return (Array.isArray(data) ? data : []).flatMap(row => {
      const id = sanitizeMatcherEntityId(row?.id, 128);
      const rawSortOrder = Number(row?.sort_order);
      return id && typeof row.variant_key === 'string'
        ? [
            {
              id,
              variant_key: row.variant_key,
              variant_name: typeof row.variant_name === 'string' ? row.variant_name : null,
              sort_order:
                row.sort_order != null && Number.isInteger(rawSortOrder) ? rawSortOrder : null,
              status: row.status ?? null,
            },
          ]
        : [];
    });
  }

  /**
   * Aligns a newly seeded explicit-key Item's display `name` and clean `slug` derived
   * from `item_key` (DOS/Rate#2057). Never breaks existing rows: retries without `slug`
   * on unique-slug collision and logs non-fatally if the DB role lacks write privileges
   * on `rate.items.name`/`slug`.
   */
  private async syncSeededExplicitItem(
    itemId: string,
    itemKey: string,
    candidate: NormalizedProductCandidate
  ): Promise<void> {
    const desiredName = cleanExplicitText(candidate.explicit_item_name, 200);
    const desiredSlug = itemSlugFromExplicitItemKey(itemKey);
    if (!desiredName && !desiredSlug) return;
    const now = new Date().toISOString();
    const payload: Record<string, unknown> = {
      ...(desiredName ? { name: desiredName } : {}),
      ...(desiredSlug ? { slug: desiredSlug } : {}),
      updated_at: now,
    };
    const { error } = await this.supabase.from('items').update(payload).eq('id', itemId);
    if (!error) return;
    const code = (error as { code?: string }).code ?? '';
    const isSlugCollision =
      code === '23505' || /items_slug_key|duplicate key/i.test(error.message ?? '');
    if (isSlugCollision && desiredName && desiredSlug) {
      const { error: retryErr } = await this.supabase
        .from('items')
        .update({ name: desiredName, updated_at: now })
        .eq('id', itemId);
      if (!retryErr) {
        logger.warn(
          'entity_match.explicit_item_slug_collision',
          `Item ${itemId} (${itemKey}) kept trigger slug after slug collision on "${desiredSlug}"; updated name to "${desiredName}"`,
          { itemId, itemKey, desiredSlug }
        );
        return;
      }
      logger.warn(
        'entity_match.explicit_item_sync_warn',
        `Could not sync explicit Item name for ${itemId} (${itemKey})${errorDetail(retryErr)}`,
        { itemId, itemKey }
      );
      return;
    }
    logger.warn(
      'entity_match.explicit_item_sync_warn',
      `Could not sync explicit Item metadata for ${itemId} (${itemKey})${errorDetail(error)}`,
      { itemId, itemKey, code }
    );
  }

  /**
   * Persists explicit `variant_name` and `sort_order` changes on an existing matched
   * service variant without touching unrelated columns (DOS/Rate#2057).
   */
  private async syncExplicitVariantFields(
    existing: { id: string; variant_name: string | null; sort_order: number | null },
    candidate: NormalizedProductCandidate
  ): Promise<void> {
    const desiredVariantName = cleanExplicitText(candidate.explicit_variant_name, 80);
    const desiredSortOrder = toValidExplicitSortOrder(candidate.sort_order);
    const patch: Record<string, unknown> = {};
    if (desiredVariantName && existing.variant_name !== desiredVariantName) {
      patch.variant_name = desiredVariantName;
    }
    if (desiredSortOrder !== null && existing.sort_order !== desiredSortOrder) {
      patch.sort_order = desiredSortOrder;
    }
    if (Object.keys(patch).length === 0) return;
    const { error } = await this.supabase
      .from('master_products')
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq('id', existing.id);
    if (error) {
      logger.warn(
        'entity_match.explicit_variant_sync_warn',
        `Could not sync explicit variant fields for master ${existing.id}${errorDetail(error)}`,
        { masterId: existing.id }
      );
    }
  }

  /** The Item the M1 sync trigger linked to a master; fails loudly when M1 is missing. */
  private async itemIdOfMaster(masterId: string): Promise<string> {
    const { data, error } = await this.supabase
      .from('master_products')
      .select('item_id')
      .eq('id', masterId)
      .maybeSingle();
    if (error) {
      throw new Error(
        `[EntityMatcher] item_id lookup for master ${masterId} failed: ${error.message}`
      );
    }
    const itemId = sanitizeMatcherEntityId((data as { item_id?: unknown } | null)?.item_id, 128);
    if (!itemId) {
      throw new Error(
        `[EntityMatcher] master ${masterId} has no item_id: the Item migration (DOS/Rate#1150) is not applied`
      );
    }
    return itemId;
  }

  /**
   * Resolves an existing canonical Master Product or creates a new one using 3-tier matching
   */
  public async resolveOrCreateMasterProduct(
    candidate: NormalizedProductCandidate,
    categoryId?: string,
    rawTitle?: string
  ): Promise<{ masterId: string; isNew: boolean }> {
    const input = this.sanitizeCandidateInput(candidate, categoryId, rawTitle);
    candidate = input.candidate;
    const { safeModelKey, safeCategoryId, safeRawTitle } = input;

    // Tier 1: Deterministic model_key matching
    const { data: exactMatch, error: exactErr } = await this.supabase
      .from('master_products')
      .select('id, name, model_key')
      .eq('model_key', candidate.model_key)
      .maybeSingle();

    // Infra errors must abort ingestion (plan v7 §5.1): a failed lookup must
    // never fall through to Tier 3 and silently split the canonical cluster.
    if (exactErr) {
      throw new Error(`[EntityMatcher] Tier 1 exact lookup failed: ${exactErr.message}`);
    }

    if (exactMatch) {
      logger.info(
        'entity_match.tier1_exact',
        `Tier 1 Exact Match found: ${exactMatch.name} (${exactMatch.model_key}) -> ID: ${exactMatch.id}`,
        { masterId: exactMatch.id, modelKey: exactMatch.model_key }
      );
      return { masterId: exactMatch.id, isNew: false };
    }

    // Tier 2: Trigram Fuzzy Match using Postgres pg_trgm (strictly constrained by brand and model series)
    const { data: fuzzyMatches, error: fuzzyErr } = await this.supabase.rpc(
      'match_master_product',
      {
        search_title: candidate.name,
        p_brand: candidate.brand,
        p_model: candidate.model,
        p_storage_gb: candidate.storage_gb,
        p_similarity_threshold: ENTITY_MATCH_CANDIDATE_FLOOR,
      }
    );

    // Same rule for Tier 2: RPC/infra failure aborts; only a genuine
    // "no match above threshold" reaches Tier 3 (plan v7 §5.1).
    if (fuzzyErr) {
      throw new Error(`[EntityMatcher] Tier 2 fuzzy match failed: ${fuzzyErr.message}`);
    }
    let ambiguousFuzzy = false;
    const scoredFuzzyMatches = Array.isArray(fuzzyMatches)
      ? fuzzyMatches.filter(m => {
          if (!m || typeof m !== 'object' || Array.isArray(m)) return false;
          const masterId = sanitizeMatcherEntityId(m.master_id, 128);
          if (!masterId) return false;
          const sim = typeof m.similarity === 'boolean' ? Number.NaN : Number(m.similarity);
          return Number.isFinite(sim) && sim >= ENTITY_MATCH_CANDIDATE_FLOOR && sim <= 1;
        })
      : [];
    // A title that states no storage never links to a master keyed by a storage: the
    // RPC drops its storage filter for a NULL size, so "Asus Zenbook S 14" would score
    // high against "Asus Zenbook S 14 1TB". Such a hit only makes the seed a draft
    // (DOS/Rate#1105 option (a), #1200). The item-first matcher (#1151) handles it with
    // RATE_ITEM_MODEL on. Earbuds and watches are sold in one storage per model, so
    // their legacy `:64gb` seed keys ("apple:watch-series-10-42mm:64gb") still take a
    // size-less title.
    const storageFiltered =
      candidate.storage_gb == null &&
      !SIZELESS_CATEGORY_SLUGS.has(candidate.category_slug) &&
      candidate.category_slug !== 'smartwatches'
        ? scoredFuzzyMatches.filter(m => !isStorageKeyed(m.model_key))
        : scoredFuzzyMatches;
    // A master whose name states another pack size, stage, connectivity or case material is
    // another product, however alike the names score: it is skipped, and with no other hit the
    // listing seeds its own master (DOS/Rate#2535).
    const validFuzzyMatches = storageFiltered.filter(m => {
      const conflicts = conflictingVariantAttributes(
        candidate.name,
        String(m.name ?? ''),
        candidate.category_slug
      );
      if (conflicts.length > 0) {
        logger.info(
          'entity_match.tier2_variant_conflict',
          `Tier 2 skipped "${String(m.name ?? '')}" for "${candidate.name}": ${conflicts.join(', ')} differ.`,
          { modelKey: candidate.model_key, conflicts }
        );
      }
      return conflicts.length === 0;
    });
    const storageSkipped = scoredFuzzyMatches.length - storageFiltered.length;
    if (storageSkipped > 0) {
      ambiguousFuzzy = true;
      logger.warn(
        'entity_match.tier2_storage_less',
        `Tier 2 skipped ${storageSkipped} sized master(s) for a title with no storage: seeding as draft if new.`,
        { modelKey: candidate.model_key }
      );
    }
    const compatibleFuzzyMatches = filterConflictingFuzzyRows(
      validFuzzyMatches,
      {
        title: candidate.name,
        model: candidate.model,
        rawTitle: safeRawTitle,
        categorySlug: candidate.category_slug,
        modelKey: candidate.model_key,
      },
      m => ({
        name: typeof m.name === 'string' ? m.name : '',
        key: typeof m.model_key === 'string' ? m.model_key : '',
      }),
      'entity_match.tier2_conflict_rejected'
    );
    if (compatibleFuzzyMatches.length > 0) {
      const topMatch = compatibleFuzzyMatches[0]!;
      const topMasterId = sanitizeMatcherEntityId(topMatch.master_id, 128);
      const topSim = Number(topMatch.similarity);
      if (topSim >= ENTITY_MATCH_ACCEPT_THRESHOLD) {
        logger.info(
          'entity_match.tier2_fuzzy',
          `Tier 2 Fuzzy Match found: "${candidate.name}" ~= "${topMatch.name}" (similarity: ${(topSim * 100).toFixed(1)}%) -> ID: ${topMasterId}`,
          {
            masterId: topMasterId,
            similarity: topSim,
            candidateName: candidate.name,
          }
        );
        return { masterId: topMasterId, isNew: false };
      }
      // Candidates exist but all below the accept threshold: identity is
      // uncertain -> seed as draft (plan v7 §5.1), never auto-publish.
      ambiguousFuzzy = true;
      logger.warn(
        'entity_match.tier2_ambiguous',
        `Tier 2 best similarity ${(topSim * 100).toFixed(1)}% < ${(ENTITY_MATCH_ACCEPT_THRESHOLD * 100).toFixed(0)}%: seeding as draft if new.`,
        { similarity: topSim, modelKey: candidate.model_key }
      );
    }

    return this.seedMasterProduct(
      candidate,
      safeModelKey,
      safeCategoryId,
      safeRawTitle,
      ambiguousFuzzy
    );
  }

  /** Validates and bounds the matcher input; throws on a missing candidate or key. */
  private sanitizeCandidateInput(
    candidate: NormalizedProductCandidate,
    categoryId?: string,
    rawTitle?: string
  ): {
    candidate: NormalizedProductCandidate;
    safeModelKey: string;
    safeCategoryId: string | undefined;
    safeRawTitle: string | undefined;
  } {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      throw new Error('[EntityMatcher] candidate must be a non-null object');
    }
    const safeModelKey = String(candidate.model_key ?? '')
      .replace(/\p{Cc}+/gu, '')
      .trim()
      .slice(0, 200);
    if (!safeModelKey) {
      throw new Error('[EntityMatcher] candidate.model_key must be a non-empty string');
    }
    if (candidate.keyable === false) {
      throw new UnkeyableProductTitleError(rawTitle ?? candidate.name);
    }
    const safeCategoryId = sanitizeMatcherEntityId(categoryId, 128) || undefined;
    const safeRawTitle =
      typeof rawTitle === 'string'
        ? rawTitle
            .replace(/\p{Cc}+/gu, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 500)
        : undefined;
    candidate = { ...candidate, model_key: safeModelKey };
    return { candidate, safeModelKey, safeCategoryId, safeRawTitle };
  }

  /**
   * Tier 3: no existing master matches. Enriches the candidate (AI Spec Enricher,
   * unless it is in the local benchmark registry) and seeds a new master.
   */
  private async seedMasterProduct(
    candidate: NormalizedProductCandidate,
    safeModelKey: string,
    safeCategoryId: string | undefined,
    safeRawTitle: string | undefined,
    ambiguousFuzzy: boolean,
    parent?: ParentItem
  ): Promise<{ masterId: string; isNew: boolean }> {
    // Tier 3: No existing master product matches -> Enrich with AI Spec Enricher (if not in local benchmark registry)
    // and seed a new Master Product. A variant of a known Item takes the Item's specs
    // instead: no AI call, and only storage and RAM are its own (DOS/Rate#1152).
    const inherited = parent?.profile ?? null;
    candidate = inherited
      ? inheritItemProfile(candidate, inherited)
      : await this.enricher.enrichCandidate(candidate, safeRawTitle, {
          perItem: true,
        });

    // - Upsert on model_key (unique) so a concurrent crawler inserting the same
    //   canonical entity resolves instead of crashing (plan v7 §5.1 / Gemini B3).
    // - Low-confidence identities (unparseable storage, non-new condition,
    //   ambiguous trigram match, or unverified AI/heuristic specs) are seeded as
    //   'draft', never auto-published; the live status CHECK allows only
    //   draft/published/archived, so 'draft' is the needs-review state.
    const isUnverifiedSpec =
      candidate.spec_source === 'ai_unverified' ||
      candidate.spec_source === 'crawled_title' ||
      !candidate.is_benchmark_enriched;
    // A stated size of a published Item is published like its Item, unless the listing
    // itself is not a new device.
    // Under an Item that is not published (draft or archived) a new variant is a draft.
    // Under a published Item, an inherited variant is published for a stated size of a
    // new device; one with no Item specs yet follows the Tier 3 rule.
    const tier3Status =
      candidate.needs_review || ambiguousFuzzy || isUnverifiedSpec ? 'draft' : 'published';
    const seedStatus = !parent
      ? tier3Status
      : parent.status !== 'published'
        ? 'draft'
        : !inherited
          ? tier3Status
          : parent.variantKnown &&
              !candidate.needs_review &&
              (candidate.condition ?? 'new') === 'new'
            ? 'published'
            : 'draft';
    logger.info(
      'entity_match.tier3_create_start',
      `Tier 3: Creating new canonical Master Product: ${candidate.name} (status: ${seedStatus}, spec_source: ${candidate.spec_source ?? 'unknown'})...`,
      {
        modelKey: candidate.model_key,
        seedStatus,
        specSource: candidate.spec_source ?? 'unknown',
      }
    );

    // Insert-only with ignoreDuplicates: the LOSING worker must refetch the
    // winner WITHOUT overwriting its canonical metadata or status (Codex
    // blocker: a re-asserting upsert could re-publish a draft/archived master).
    const candidateImages = sanitizeHttpUrlList(candidate.images);
    const safeImages = this.imageProbe
      ? (await selectWorkingImages(candidateImages, this.imageProbe)).images
      : candidateImages;
    const safeColors = Array.isArray(candidate.colors)
      ? candidate.colors
          .filter((c): c is string => typeof c === 'string')
          .map(c =>
            c
              .replace(/\p{Cc}+/gu, ' ')
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 80)
          )
          .filter(Boolean)
          .slice(0, 50)
      : [];
    const safeSlug =
      String(candidate.slug ?? '')
        .replace(/\p{Cc}+/gu, '')
        .trim()
        .slice(0, 300) ||
      safeModelKey
        .replace(/[^a-z0-9-]+/gi, '-')
        .toLowerCase()
        .slice(0, 300);
    // Only the spec fields the category has: no screen or RAM on earbuds, no
    // 5G on a watch (DOS/Rate#1142).
    const baseInsertRow = applyCategorySpecTemplate(
      candidate.category_slug,
      {
        category_id: safeCategoryId || null,
        brand:
          String(candidate.brand ?? '')
            .replace(/\p{Cc}+/gu, ' ')
            .trim()
            .slice(0, 100) || 'Unknown',
        model:
          String(candidate.model ?? '')
            .replace(/\p{Cc}+/gu, ' ')
            .trim()
            .slice(0, 200) || 'Unknown',
        variant_name: candidate.variant_name
          ? String(candidate.variant_name)
              .replace(/\p{Cc}+/gu, ' ')
              .trim()
              .slice(0, 200) || null
          : null,
        ...(toValidExplicitSortOrder(candidate.sort_order) !== null
          ? { sort_order: toValidExplicitSortOrder(candidate.sort_order) }
          : {}),
        model_key:
          String(candidate.model_key ?? '')
            .replace(/\p{Cc}+/gu, '')
            .trim()
            .slice(0, 200) || safeModelKey,
        name:
          String(candidate.name ?? '')
            .replace(/\p{Cc}+/gu, ' ')
            .trim()
            .slice(0, 300) || safeModelKey,
        slug: safeSlug,
        description:
          typeof candidate.description === 'string'
            ? candidate.description
                .replace(/\p{Cc}+/gu, ' ')
                .trim()
                .slice(0, 10_000)
            : '',
        ram_gb: toBoundedPositiveInt(candidate.ram_gb, MAX_RAM_GB),
        storage_gb: toBoundedPositiveInt(candidate.storage_gb, MAX_STORAGE_GB),
        screen_size_inch: toBoundedPositiveNumber(candidate.screen_size_inch, MAX_SCREEN_SIZE_INCH),
        battery_mah: toBoundedPositiveInt(candidate.battery_mah, MAX_BATTERY_MAH),
        has_5g: toBooleanOrNull(candidate.has_5g),
        specifications: candidate.specifications,
        key_specs: candidate.key_specs,
        entity_type:
          candidate.entity_type === 'service' ||
          candidate.entity_type === 'place' ||
          candidate.entity_type === 'organization' ||
          candidate.entity_type === 'product'
            ? candidate.entity_type
            : SERVICE_CATEGORY_SLUGS.has(candidate.category_slug)
              ? 'service'
              : PLACE_CATEGORY_SLUGS.has(candidate.category_slug)
                ? 'place'
                : ORGANIZATION_CATEGORY_SLUGS.has(candidate.category_slug)
                  ? 'organization'
                  : 'product',
        ...(candidate.metadata &&
        typeof candidate.metadata === 'object' &&
        !Array.isArray(candidate.metadata)
          ? { metadata: candidate.metadata }
          : {}),
        images: safeImages,
        thumbnail: safeImages[0] || null,
        colors: safeColors,
        status: seedStatus,
      },
      { forStorage: true }
    );

    let { data: createdRows, error: createErr } = await this.supabase
      .from('master_products')
      .upsert(baseInsertRow, { onConflict: 'model_key', ignoreDuplicates: true })
      .select('id');

    if (
      createErr &&
      ((createErr as { code?: string }).code === '23505' ||
        /master_products_slug_key|duplicate key/i.test(createErr.message))
    ) {
      const slugSuffix = crypto
        .createHash('sha256')
        .update(candidate.model_key)
        .digest('hex')
        .slice(0, 8);
      const fallbackSlug = `${safeSlug.slice(0, 170)}-${slugSuffix}`;
      const retry = await this.supabase
        .from('master_products')
        .upsert(
          { ...baseInsertRow, slug: fallbackSlug },
          { onConflict: 'model_key', ignoreDuplicates: true }
        )
        .select('id');
      createdRows = retry.data;
      createErr = retry.error;
    }

    if (createErr) {
      throw new Error(
        `Failed to create master product (model_key ${candidate.model_key})${errorDetail(createErr)}`
      );
    }
    if (Array.isArray(createdRows) && createdRows.length > 0) {
      const createdMaster = createdRows[0];
      logger.info(
        'entity_match.tier3_created',
        `Successfully created Master Product ID: ${createdMaster.id}`,
        { masterId: createdMaster.id, modelKey: candidate.model_key, seedStatus }
      );
      return { masterId: createdMaster.id, isNew: true };
    }

    // Lost the race: another worker inserted this model_key first. Adopt the
    // winner as-is (its status/identity decisions stay authoritative).
    const { data: winner, error: winnerErr } = await this.supabase
      .from('master_products')
      .select('id')
      .eq('model_key', candidate.model_key)
      .maybeSingle();
    if (winnerErr || !winner) {
      throw new Error(
        `Master product race lost and winner fetch failed (model_key ${candidate.model_key})${errorDetail(winnerErr)}`
      );
    }
    logger.info(
      'entity_match.tier3_race_winner',
      `Master product already existed (race): ${winner.id}`,
      { masterId: winner.id, modelKey: candidate.model_key }
    );
    return { masterId: winner.id, isNew: false };
  }

  private async resolveCategorySlugById(
    categoryId: unknown
  ): Promise<CanonicalCategorySlug | undefined> {
    const safeCategoryId = sanitizeMatcherEntityId(categoryId, 128);
    if (!safeCategoryId) return undefined;

    if (this.categorySlugCache.has(safeCategoryId)) {
      return this.categorySlugCache.get(safeCategoryId) ?? undefined;
    }

    let catRow: { slug?: unknown } | null = null;
    try {
      const { data, error: catErr } = await this.supabase
        .from('categories')
        .select('slug')
        .eq('id', safeCategoryId)
        .maybeSingle();

      if (catErr) {
        logger.warn(
          'entity_match.category_lookup_failed',
          `Failed to resolve category_id ${safeCategoryId}: ${catErr.message}`,
          { categoryId: safeCategoryId }
        );
        return undefined;
      }
      catRow = (data as { slug?: unknown } | null) ?? null;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn(
        'entity_match.category_lookup_failed',
        `Failed to resolve category_id ${safeCategoryId}: ${msg}`,
        { categoryId: safeCategoryId }
      );
      return undefined;
    }

    const rawSlug =
      catRow && typeof catRow === 'object' && typeof catRow.slug === 'string'
        ? catRow.slug.trim().toLowerCase()
        : '';
    const resolvedSlug = VALID_CATEGORY_SLUGS.has(rawSlug as CanonicalCategorySlug)
      ? (rawSlug as CanonicalCategorySlug)
      : undefined;

    if (this.categorySlugCache.size < 500) {
      this.categorySlugCache.set(safeCategoryId, resolvedSlug ?? null);
    }
    return resolvedSlug;
  }

  /**
   * Enriches an existing Master Product row in Supabase with full 10-Field-Group specs via AI
   */
  public async enrichMasterProductById(masterId: string): Promise<boolean> {
    const safeMasterId = sanitizeMatcherEntityId(masterId, 128);
    if (!safeMasterId) {
      throw new Error('[EntityMatcher] masterId must be a non-empty string');
    }

    const { data: row, error: fetchErr } = await this.supabase
      .from('master_products')
      .select(
        'id, category_id, brand, model, storage_gb, ram_gb, screen_size_inch, battery_mah, has_5g, name, description, colors, specifications, key_specs'
      )
      .eq('id', safeMasterId)
      .maybeSingle();

    if (fetchErr || !row) {
      throw new Error(
        `[EntityMatcher] Master product ${safeMasterId} not found: ${fetchErr?.message}`
      );
    }

    const existingSpecsRecord =
      row.specifications &&
      typeof row.specifications === 'object' &&
      !Array.isArray(row.specifications)
        ? (row.specifications as Record<string, unknown>)
        : undefined;
    const rawExistingCatSlug =
      typeof existingSpecsRecord?.category_slug === 'string'
        ? existingSpecsRecord.category_slug.trim().toLowerCase()
        : '';
    const existingCategorySlug = VALID_CATEGORY_SLUGS.has(
      rawExistingCatSlug as CanonicalCategorySlug
    )
      ? (rawExistingCatSlug as CanonicalCategorySlug)
      : await this.resolveCategorySlugById(row.category_id);
    const inferredCategorySlug =
      existingCategorySlug ??
      detectCategorySlug(`${row.brand || ''} ${row.model || ''} ${row.name || ''}`);

    const existingRamGb = toBoundedPositiveInt(row.ram_gb, MAX_RAM_GB);
    const existingStorageGb = toBoundedPositiveInt(row.storage_gb, MAX_STORAGE_GB);
    const existingScreenInch = toBoundedPositiveNumber(row.screen_size_inch, MAX_SCREEN_SIZE_INCH);
    const existingBatteryMah = toBoundedPositiveInt(row.battery_mah, MAX_BATTERY_MAH);

    const safeRowBrand =
      typeof row.brand === 'string'
        ? row.brand
            .replace(/\p{Cc}+/gu, ' ')
            .trim()
            .slice(0, 100) || 'Unknown'
        : 'Unknown';
    const safeRowModel =
      typeof row.model === 'string'
        ? row.model
            .replace(/\p{Cc}+/gu, ' ')
            .trim()
            .slice(0, 200) || 'Unknown'
        : 'Unknown';
    const safeRowName =
      typeof row.name === 'string'
        ? row.name
            .replace(/\p{Cc}+/gu, ' ')
            .trim()
            .slice(0, 300)
        : undefined;
    const safeRowDescription =
      typeof row.description === 'string'
        ? row.description
            .replace(/\p{Cc}+/gu, ' ')
            .trim()
            .slice(0, 4_000)
        : undefined;

    // No call when it cannot add a value (DOS/Rate#1956): the category has no device
    // spec groups, or the stored specifications already hold a value in every group it has.
    // Only a stored category decides: a guess from the title must not suppress a call.
    if (existingCategorySlug && !categoryNeedsAiSpecs(existingCategorySlug)) {
      logger.info(
        'entity_match.enrich_skipped',
        `Master ${safeMasterId}: category "${existingCategorySlug}" has no device spec groups, no AI call`,
        { masterId: safeMasterId, reason: 'not_applicable', category: existingCategorySlug }
      );
      return false;
    }
    if (
      existingCategorySlug &&
      specificationsCompleteForCategory(existingSpecsRecord, existingCategorySlug)
    ) {
      logger.info(
        'entity_match.enrich_skipped',
        `Master ${safeMasterId}: every key spec of "${existingCategorySlug}" is already stored, no AI call`,
        { masterId: safeMasterId, reason: 'complete', category: existingCategorySlug }
      );
      return false;
    }

    const aiResult = await this.enricher.fetchSpecsFromAi({
      brand: safeRowBrand,
      model: safeRowModel,
      storageGb: existingStorageGb,
      ramGb: existingRamGb,
      rawTitle: safeRowName,
      rawDescription: safeRowDescription,
      categorySlug: inferredCategorySlug,
      categoryGuessed: !existingCategorySlug,
    });

    if (!aiResult) {
      return false;
    }

    const safeRowColors = Array.isArray(row.colors)
      ? row.colors
          .filter((c): c is string => typeof c === 'string')
          .map(c =>
            c
              .replace(/\p{Cc}+/gu, ' ')
              .replace(/\s+/g, ' ')
              .trim()
              .slice(0, 80)
          )
          .filter(Boolean)
          .slice(0, 50)
      : [];

    const mergedSpecifications = mergeProductSpecifications(
      existingSpecsRecord,
      aiResult.specifications,
      safeRowColors.length > 0 ? safeRowColors : undefined
    );
    if (existingCategorySlug) {
      mergedSpecifications.category_slug = existingCategorySlug;
    } else if (
      !mergedSpecifications.category_slug ||
      !VALID_CATEGORY_SLUGS.has(
        String(mergedSpecifications.category_slug).trim().toLowerCase() as CanonicalCategorySlug
      )
    ) {
      mergedSpecifications.category_slug = inferredCategorySlug;
    }

    const mergedKeySpecs = mergeKeySpecs(
      row.key_specs,
      aiResult.key_specs as unknown as Record<string, unknown>
    );

    const { error: updateErr } = await this.supabase
      .from('master_products')
      .update(
        // Only a stored category scopes the write: a guess from the title
        // could strip a phone's real RAM.
        applyCategorySpecTemplate(
          existingCategorySlug,
          {
            ram_gb: existingRamGb ?? toBoundedPositiveInt(aiResult.ram_gb, MAX_RAM_GB),
            storage_gb:
              existingStorageGb ?? toBoundedPositiveInt(aiResult.storage_gb, MAX_STORAGE_GB),
            screen_size_inch:
              existingScreenInch ??
              toBoundedPositiveNumber(aiResult.screen_size_inch, MAX_SCREEN_SIZE_INCH),
            battery_mah:
              existingBatteryMah ?? toBoundedPositiveInt(aiResult.battery_mah, MAX_BATTERY_MAH),
            // Unknown stays null rather than false (DOS/Rate#1196). A stored answer wins
            // like the other columns: the AI only fills a null (DOS/Rate#1451).
            has_5g: toBooleanOrNull(row.has_5g) ?? toBooleanOrNull(aiResult.has_5g),
            specifications: mergedSpecifications,
            key_specs: mergedKeySpecs,
            updated_at: new Date().toISOString(),
          },
          { forStorage: true }
        )
      )
      .eq('id', safeMasterId);

    if (updateErr) {
      throw new Error(
        `[EntityMatcher] Failed to update enriched specs for ${safeMasterId}: ${updateErr.message}`
      );
    }

    return true;
  }
}
