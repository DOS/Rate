import { getCategorySpecTemplate, type SpecGroupKey } from '@repo/shared-data/rules';
import { hasSingleRearCamera, statesRearCamera } from './jobs/backfill-specs.js';

/**
 * Guards that keep the AI spec enricher from paying for calls that cannot add a value
 * (DOS/Rate#1956). Plain functions, so the matcher, the enricher and the tests share them.
 */

/** Groups a source rarely states for a listing; an empty one never makes a master "incomplete". */
const OPTIONAL_GROUPS: ReadonlySet<SpecGroupKey> = new Set(['availability', 'regulatory']);

const MAX_ARRAY_DEPTH = 8;
const MAX_DENSE_ARRAY_ITEMS = 50_000;
const OWN_PROP_THREW = Symbol('OWN_PROP_THREW');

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

function isArraySafe(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  try {
    if (Array.isArray(value)) {
      return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function readOwnPropStrict(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || isUnsafeObjectKey(key)) {
    return undefined;
  }
  try {
    return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
  } catch {
    return OWN_PROP_THREW;
  }
}

function ownProp(obj: unknown, key: string): unknown {
  const value = readOwnPropStrict(obj, key);
  return value === OWN_PROP_THREW ? undefined : value;
}

function ownSafeKeys(obj: unknown): string[] {
  if (!isPlainRecord(obj)) return [];
  let rawKeys: string[];
  try {
    rawKeys = Object.keys(obj);
  } catch {
    return [];
  }
  const safe: string[] = [];
  for (let i = 0; i < rawKeys.length; i += 1) {
    const key = rawKeys[i];
    if (typeof key === 'string' && !isUnsafeObjectKey(key)) {
      safe.push(key);
    }
  }
  return safe;
}

function hasValue(v: unknown, seen?: Set<unknown>, depth = 0): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v === 'boolean') return true;
  if (typeof v === 'string') return v.replace(/\p{Cc}+/gu, '').trim() !== '';
  if (!isArraySafe(v)) return false;
  if (depth >= MAX_ARRAY_DEPTH) return false;
  const visited = seen ?? new Set<unknown>();
  if (visited.has(v)) return false;
  visited.add(v);

  let rawLength = 0;
  try {
    rawLength = v.length;
  } catch {
    return false;
  }
  const limit =
    typeof rawLength === 'number' && Number.isInteger(rawLength) && rawLength > 0
      ? Math.min(rawLength, MAX_DENSE_ARRAY_ITEMS)
      : 0;
  for (let i = 0; i < limit; i += 1) {
    try {
      if (Object.prototype.hasOwnProperty.call(v, i) && hasValue(v[i], visited, depth + 1)) {
        return true;
      }
    } catch {
      // Skip elements whose index getter throws.
    }
  }
  return false;
}

/** Whether a stored spec group holds at least one value. */
function groupHasValue(group: unknown): boolean {
  const keys = ownSafeKeys(group);
  for (let i = 0; i < keys.length; i += 1) {
    const val = readOwnPropStrict(group, keys[i]!);
    if (val !== OWN_PROP_THREW && hasValue(val)) {
      return true;
    }
  }
  return false;
}

function requiredGroupsForCategory(categorySlug: string | null | undefined): SpecGroupKey[] {
  const template = getCategorySpecTemplate(categorySlug);
  const groups = isPlainRecord(template) ? ownProp(template, 'groups') : undefined;
  if (!isArraySafe(groups)) return [];
  let rawLength = 0;
  try {
    rawLength = groups.length;
  } catch {
    return [];
  }
  const limit =
    typeof rawLength === 'number' && Number.isInteger(rawLength) && rawLength > 0
      ? Math.min(rawLength, MAX_DENSE_ARRAY_ITEMS)
      : 0;
  const required: SpecGroupKey[] = [];
  for (let i = 0; i < limit; i += 1) {
    try {
      if (Object.prototype.hasOwnProperty.call(groups, i)) {
        const group = groups[i];
        if (typeof group === 'string' && !OPTIONAL_GROUPS.has(group as SpecGroupKey)) {
          required.push(group as SpecGroupKey);
        }
      }
    } catch {
      // Ignore throwing index accessors.
    }
  }
  return required;
}

/**
 * Whether an AI call can add anything for the category. The model answers a device
 * schema, and the importer then drops every group the category lacks, so a category whose
 * template keeps only `availability` and `regulatory` (bank products, cosmetics,
 * restaurants, ...) paid for an answer that was thrown away.
 */
export function categoryNeedsAiSpecs(categorySlug: string | null | undefined): boolean {
  return requiredGroupsForCategory(categorySlug).length > 0;
}

/**
 * The field the spec audit and the page need most in a group: a group with only a label
 * or the colours `mergeProductSpecifications` injects is not complete.
 */
const KEY_FIELD: ReadonlyMap<SpecGroupKey, string> = new Map([
  ['hardware', 'chipset'],
  ['display', 'size_inch'],
  ['battery', 'capacity_mah'],
]);

function keyFieldPresent(group: SpecGroupKey, value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  if (group === 'camera') {
    // The audit's rule: a stated rear camera needs main_camera, and second_camera unless
    // it is a single-camera device.
    if (!statesRearCamera(value)) return groupHasValue(value);
    if (!hasValue(ownProp(value, 'main_camera'))) return false;
    return hasSingleRearCamera(value) || hasValue(ownProp(value, 'second_camera'));
  }
  const key = KEY_FIELD.get(group);
  return key === undefined ? groupHasValue(value) : hasValue(ownProp(value, key));
}

/**
 * Whether the stored specifications already hold the key value of every group the category
 * has, except the optional ones. Asking the model again then costs a call and can only
 * replace stored values with unverified ones. A group holding only a minor field (a camera
 * with just `rear_setup`) is not complete, so the master still gets its call.
 */
export function specificationsCompleteForCategory(
  specifications: unknown,
  categorySlug: string | null | undefined
): boolean {
  if (!isPlainRecord(specifications)) return false;
  const required = requiredGroupsForCategory(categorySlug);
  if (required.length === 0) return false;
  for (let i = 0; i < required.length; i += 1) {
    const group = required[i]!;
    if (!keyFieldPresent(group, ownProp(specifications, group))) {
      return false;
    }
  }
  return true;
}
