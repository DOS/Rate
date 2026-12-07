import { z } from 'zod';

/**
 * Common schemas and hostile-input guard helpers used across the application.
 */

const UNSAFE_OBJECT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const ARRAY_INDEX_KEY_RE = /^(?:0|[1-9]\d*)$/;
// Unpaired UTF-16 surrogate halves (rejected by PostgreSQL JSONB and encodeURIComponent).
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

export function hasNoLoneSurrogates(value: string): boolean {
  if (typeof value !== 'string') return false;
  LONE_SURROGATE_RE.lastIndex = 0;
  return !LONE_SURROGATE_RE.test(value);
}

export function stripLoneSurrogates(value: string): string {
  if (typeof value !== 'string') return '';
  LONE_SURROGATE_RE.lastIndex = 0;
  return value.replace(LONE_SURROGATE_RE, '');
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isRevokedProxy(value: unknown): boolean {
  if (
    value === null ||
    (typeof value !== 'object' && typeof value !== 'function')
  ) {
    return false;
  }
  try {
    Object.getPrototypeOf(value);
    return false;
  } catch {
    return true;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
}

function setOwnProperty<T extends object>(
  target: T,
  key: PropertyKey,
  value: unknown
): void {
  const desc = Object.create(null) as PropertyDescriptor;
  desc.value = value;
  desc.writable = true;
  desc.enumerable = true;
  desc.configurable = true;
  Object.defineProperty(target, key, desc);
}

function isArrayIndexKey(key: string, length: number): boolean {
  if (!ARRAY_INDEX_KEY_RE.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index >= 0 && index < length;
}

interface ZodRunPayload {
  value: unknown;
}

interface ZodInternalRuntime {
  run: (payload: ZodRunPayload, ctx: unknown) => unknown;
}

function getZodInternal(schema: z.ZodType): ZodInternalRuntime {
  return (schema as unknown as { _zod: ZodInternalRuntime })._zod;
}

/**
 * Hardens a Zod object schema against revoked Proxies, non-plain objects
 * (Date, Map, Set, class instances), throwing getters, oversized key maps,
 * and prototype-pollution keys (__proto__, constructor, prototype).
 * Copies safe own keys into a null-prototype object before Zod reads fields,
 * preventing inherited Object.prototype properties from leaking into output.
 */
export function hardenObjectSchema<T extends z.ZodType>(
  schema: T,
  maxKeys = 256
): T {
  const internal = getZodInternal(schema);
  const origRun = internal.run.bind(internal);
  internal.run = (payload, ctx) => {
    const raw = payload.value;
    if (!isPlainRecord(raw)) {
      payload.value = null;
      return origRun(payload, ctx);
    }
    let keys: string[];
    try {
      keys = Object.keys(raw);
    } catch {
      payload.value = null;
      return origRun(payload, ctx);
    }
    if (keys.length > maxKeys) {
      payload.value = null;
      return origRun(payload, ctx);
    }
    const clean = Object.create(null) as Record<string, unknown>;
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!;
      if (UNSAFE_OBJECT_KEYS.has(key)) continue;
      let val: unknown;
      try {
        val = raw[key];
      } catch {
        payload.value = null;
        return origRun(payload, ctx);
      }
      if (isRevokedProxy(val)) {
        payload.value = null;
        return origRun(payload, ctx);
      }
      setOwnProperty(clean, key, val);
    }
    payload.value = clean;
    return origRun(payload, ctx);
  };
  return schema;
}

/**
 * Hardens a Zod record schema against revoked Proxies, non-plain objects,
 * throwing getters, oversized key maps, and prototype-pollution keys.
 */
export function hardenRecordSchema<T extends z.ZodType>(
  schema: T,
  options?: { maxKeys?: number; rejectUnsafeKeys?: boolean }
): T {
  const maxKeys = options?.maxKeys ?? 128;
  const rejectUnsafeKeys = options?.rejectUnsafeKeys ?? false;
  const internal = getZodInternal(schema);
  const origRun = internal.run.bind(internal);
  internal.run = (payload, ctx) => {
    const raw = payload.value;
    if (!isPlainRecord(raw)) {
      payload.value = null;
      return origRun(payload, ctx);
    }
    let keys: string[];
    try {
      keys = Object.keys(raw);
    } catch {
      payload.value = null;
      return origRun(payload, ctx);
    }
    if (keys.length > maxKeys) {
      payload.value = null;
      return origRun(payload, ctx);
    }
    const clean = Object.create(null) as Record<string, unknown>;
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!;
      if (key === '__proto__') {
        continue;
      }
      if (UNSAFE_OBJECT_KEYS.has(key)) {
        if (rejectUnsafeKeys) {
          payload.value = null;
          return origRun(payload, ctx);
        }
        continue;
      }
      let val: unknown;
      try {
        val = raw[key];
      } catch {
        payload.value = null;
        return origRun(payload, ctx);
      }
      if (isRevokedProxy(val)) {
        payload.value = null;
        return origRun(payload, ctx);
      }
      setOwnProperty(clean, key, val);
    }
    payload.value = clean;
    return origRun(payload, ctx);
  };
  return schema;
}

/**
 * Hardens a Zod array schema against revoked Proxies, sparse arrays (without
 * reading missing holes), throwing element getters, oversized lengths, and
 * Array.prototype setter pollution.
 */
export function hardenArraySchema<T extends z.ZodType>(
  schema: T,
  maxLen = 500
): T {
  const internal = getZodInternal(schema);
  const origRun = internal.run.bind(internal);
  internal.run = (payload, ctx) => {
    const raw = payload.value;
    if (!safeIsArray(raw)) {
      payload.value = null;
      return origRun(payload, ctx);
    }
    let len: number;
    try {
      len = raw.length;
    } catch {
      payload.value = null;
      return origRun(payload, ctx);
    }
    if (!Number.isSafeInteger(len) || len < 0 || len > maxLen) {
      payload.value = null;
      return origRun(payload, ctx);
    }
    let keys: string[];
    try {
      keys = Object.keys(raw);
    } catch {
      payload.value = null;
      return origRun(payload, ctx);
    }
    let indexKeyCount = 0;
    for (let i = 0; i < keys.length; i += 1) {
      if (isArrayIndexKey(keys[i]!, len)) {
        indexKeyCount += 1;
      }
    }
    if (indexKeyCount !== len) {
      // Sparse array (contains holes): reject without touching missing indices.
      payload.value = null;
      return origRun(payload, ctx);
    }
    const clean: unknown[] = [];
    for (let i = 0; i < len; i += 1) {
      let item: unknown;
      try {
        item = raw[i];
      } catch {
        payload.value = null;
        return origRun(payload, ctx);
      }
      if (isRevokedProxy(item)) {
        payload.value = null;
        return origRun(payload, ctx);
      }
      setOwnProperty(clean, i, item);
    }
    payload.value = clean;
    return origRun(payload, ctx);
  };
  return schema;
}

export function hardenStringSchema<T extends z.ZodType>(schema: T): T {
  const internal = getZodInternal(schema);
  const origRun = internal.run.bind(internal);
  internal.run = (payload, ctx) => {
    if (typeof payload.value !== 'string') {
      payload.value = null;
    }
    return origRun(payload, ctx);
  };
  return schema;
}

export function hardenRevokedProxySchema<T extends z.ZodType>(schema: T): T {
  const internal = getZodInternal(schema);
  const origRun = internal.run.bind(internal);
  internal.run = (payload, ctx) => {
    if (isRevokedProxy(payload.value)) {
      payload.value = null;
    }
    return origRun(payload, ctx);
  };
  return schema;
}

export function safeUnknownRecordSchema(maxKeys = 128) {
  return hardenRecordSchema(
    z.record(z.string().max(256).refine(hasNoLoneSurrogates), z.unknown()),
    { maxKeys, rejectUnsafeKeys: false }
  );
}

export const HttpUrlSchema = hardenStringSchema(
  z
    .string()
    .min(1)
    .max(2048)
    .url()
    .refine(
      (val) => {
        if (
          !hasNoLoneSurrogates(val) ||
          /\p{Cc}/u.test(val) ||
          /\s/.test(val)
        ) {
          return false;
        }
        try {
          const parsed = new URL(val);
          const bareHost = parsed.hostname
            .toLowerCase()
            .replace(/^\[|\]$/g, '');
          const isLoopback =
            bareHost === 'localhost' ||
            bareHost === '127.0.0.1' ||
            bareHost === '::1';
          return (
            (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
            parsed.username === '' &&
            parsed.password === '' &&
            Boolean(parsed.hostname) &&
            !parsed.hostname.startsWith('.') &&
            !parsed.hostname.endsWith('.') &&
            !parsed.hostname.includes('..') &&
            (isLoopback ||
              parsed.port === '' ||
              parsed.port === '80' ||
              parsed.port === '443')
          );
        } catch {
          return false;
        }
      },
      {
        message:
          'URL must use http:// or https:// protocol without credentials or control chars',
      }
    )
);

// Pagination
export const PaginationSchema = hardenObjectSchema(
  z.object({
    page: z.number().int().min(1).default(1),
    pageSize: z.number().int().min(1).max(100).default(25),
    pageCount: z.number().int().nonnegative().optional(),
    total: z.number().int().nonnegative().optional(),
  }),
  16
);

// API Response wrapper
export const ApiResponseSchema = <T extends z.ZodType>(dataSchema: T) =>
  hardenObjectSchema(
    z.object({
      data: dataSchema,
      meta: hardenObjectSchema(
        z.object({
          pagination: PaginationSchema.optional(),
          timestamp: z.string().datetime(),
          version: z.string().max(64).refine(hasNoLoneSurrogates).optional(),
        }),
        16
      ).optional(),
      error: hardenObjectSchema(
        z.object({
          status: z.number().int().min(0).max(999),
          name: z.string().max(200).refine(hasNoLoneSurrogates),
          message: z.string().max(5000).refine(hasNoLoneSurrogates),
          details: safeUnknownRecordSchema(128).optional(),
        }),
        16
      ).optional(),
    }),
    16
  );

// Common filters
export const DateRangeSchema = hardenObjectSchema(
  z
    .object({
      from: z.string().datetime().optional(),
      to: z.string().datetime().optional(),
    })
    .refine(
      (range) => {
        if (range.from === undefined || range.to === undefined) return true;
        const fromMs = Date.parse(range.from);
        const toMs = Date.parse(range.to);
        return (
          Number.isFinite(fromMs) && Number.isFinite(toMs) && fromMs <= toMs
        );
      },
      { message: 'from must be less than or equal to to' }
    ),
  16
);

export const SortSchema = hardenObjectSchema(
  z.object({
    field: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .refine(
        (v) =>
          hasNoLoneSurrogates(v) &&
          !/\p{Cc}/u.test(v) &&
          !UNSAFE_OBJECT_KEYS.has(v),
        { message: 'Invalid sort field' }
      ),
    order: z.enum(['asc', 'desc']).default('asc'),
  }),
  16
);

// UUID v7 validation
export const UUIDv7Schema = hardenStringSchema(z.string().uuid());

// Status enums
export const StatusSchema = z.enum(['draft', 'published', 'archived']);

// Language codes
export const LanguageSchema = z.enum(['vi', 'en', 'cs']);

export type Pagination = z.infer<typeof PaginationSchema>;
export type DateRange = z.infer<typeof DateRangeSchema>;
export type Sort = z.infer<typeof SortSchema>;
export type Status = z.infer<typeof StatusSchema>;
export type Language = z.infer<typeof LanguageSchema>;
