'use client';

import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import ExportMenu from '@/components/elementary/ExportMenu';
import type { KeySpecs, ProductSpecifications } from '@repo/shared-data';
import {
  applyCategorySpecTemplate,
  getCategorySpecTemplate,
  sanitizeCustomFields,
  specFieldApplies,
  type CategorySpecTemplate,
  type SpecGroupKey,
} from '@repo/shared-data/rules';
import {
  RADAR_CSV_HEADERS,
  radarCsvCells,
  radarExportFields,
  radarMarkdownCell,
  type RadarSignal,
} from '@/lib/deal-radar-format';
import { escapeCsvCell } from '@/lib/csv-safe';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;
const SPEC_CONTROL_CHARS_RE = /\p{Cc}+/gu;
const ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/;
const RADIX_PREFIX_RE = /^[+-]?0[xbo]/i;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function sliceUtf16Safe(value: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (value.length <= maxLen) return value;
  const last = value.charCodeAt(maxLen - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? maxLen - 1 : maxLen;
  return value.slice(0, end);
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || safeIsArray(value)) {
    return false;
  }
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function safeOwn(obj: unknown, key: string): unknown {
  if (!isPlainRecord(obj) || UNSAFE_KEYS.has(key)) return undefined;
  try {
    return Object.hasOwn(obj, key) ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function readOwnArrayBounded(raw: unknown, maxItems: number): unknown[] {
  if (!safeIsArray(raw) || maxItems <= 0) return [];
  let length: number;
  try {
    const len = raw.length;
    if (typeof len !== 'number' || !Number.isSafeInteger(len) || len <= 0) {
      return [];
    }
    length = len;
  } catch {
    return [];
  }
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return [];
  }
  const out: unknown[] = [];
  for (let i = 0; i < keys.length && out.length < maxItems; i += 1) {
    const key = keys[i]!;
    if (!ARRAY_INDEX_RE.test(key)) continue;
    const index = Number(key);
    if (!Number.isSafeInteger(index) || index < 0 || index >= length) continue;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      out.push(raw[index]);
    } catch {
      // Skip throwing array slot getters.
    }
  }
  return out;
}

function cloneSafeSpecValue(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === undefined) return undefined;
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined;
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === 'string') {
    return sliceUtf16Safe(value, 2048)
      .replace(LONE_SURROGATE_RE, '')
      .replace(SPEC_CONTROL_CHARS_RE, ' ');
  }
  if (safeIsArray(value)) {
    const items = readOwnArrayBounded(value, 64);
    const out: unknown[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const cloned = cloneSafeSpecValue(items[i], depth + 1);
      if (cloned !== undefined) out.push(cloned);
    }
    return out;
  }
  if (isPlainRecord(value)) {
    return cloneSafeRecord(value, depth + 1);
  }
  return undefined;
}

function cloneSafeRecord(
  raw: unknown,
  depth = 0,
  maxKeys = 64
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (depth > 4 || !isPlainRecord(raw)) return out;
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return out;
  }
  let count = 0;
  for (let i = 0; i < keys.length && count < maxKeys; i += 1) {
    const key = keys[i]!;
    if (UNSAFE_KEYS.has(key)) continue;
    let val: unknown;
    try {
      if (!Object.hasOwn(raw, key)) continue;
      val = raw[key];
    } catch {
      continue;
    }
    const cloned = cloneSafeSpecValue(val, depth + 1);
    if (cloned !== undefined) {
      out[key] = cloned;
      count += 1;
    }
  }
  return out;
}

function trimOuterSlugEdgeChars(value: string): string {
  let start = 0;
  let end = value.length;
  while (
    start < end &&
    (value.charCodeAt(start) === 45 || value.charCodeAt(start) === 46)
  ) {
    start += 1;
  }
  while (
    end > start &&
    (value.charCodeAt(end - 1) === 45 || value.charCodeAt(end - 1) === 46)
  ) {
    end -= 1;
  }
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

export function sanitizeSpecExportText(
  value: unknown,
  fallback = '',
  maxLen = 240
): string {
  const safeFallback = typeof fallback === 'string' ? fallback : '';
  if (typeof value !== 'string') return safeFallback;
  const safeMax =
    typeof maxLen === 'number' && Number.isFinite(maxLen) && maxLen > 0
      ? Math.floor(maxLen)
      : 240;
  const bounded = sliceUtf16Safe(value, Math.max(safeMax * 4, 2048));
  const cleaned = bounded
    .replace(LONE_SURROGATE_RE, '')
    .replace(SPEC_CONTROL_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return safeFallback;
  return sliceUtf16Safe(cleaned, safeMax).trim() || safeFallback;
}

export function formatPositiveSpecMetric(
  value: unknown,
  suffix: string,
  maxVal = 1_000_000
): string | null {
  const safeMax =
    typeof maxVal === 'number' && Number.isFinite(maxVal) && maxVal > 0
      ? maxVal
      : 1_000_000;
  let num: number;
  if (typeof value === 'number') {
    num = value;
  } else if (typeof value === 'string') {
    const noSurrogates = value.replace(LONE_SURROGATE_RE, '');
    if (noSurrogates !== value || HAS_CONTROL_CHAR_RE.test(noSurrogates)) {
      return null;
    }
    const trimmed = noSurrogates.trim();
    if (!trimmed || trimmed.length > 32 || RADIX_PREFIX_RE.test(trimmed)) {
      return null;
    }
    num = Number(trimmed);
  } else {
    return null;
  }
  if (!Number.isFinite(num) || num <= 0 || num > safeMax) return null;
  const rounded = Number(num.toFixed(2));
  if (rounded <= 0) return null;
  const safeSuffix =
    typeof suffix === 'string'
      ? suffix.replace(LONE_SURROGATE_RE, '').replace(SPEC_CONTROL_CHARS_RE, '')
      : '';
  return `${Object.is(rounded, -0) ? 0 : rounded}${safeSuffix}`;
}

export function sanitizeSpecDownloadSlug(
  value: unknown,
  fallback = 'product'
): string {
  const safeFallback =
    typeof fallback === 'string' && fallback.length > 0 ? fallback : 'product';
  if (typeof value !== 'string') return safeFallback;
  const normalized = value
    .replace(LONE_SURROGATE_RE, '')
    .replace(SPEC_CONTROL_CHARS_RE, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-');
  const trimmed = trimOuterSlugEdgeChars(normalized);
  const slug = trimOuterSlugEdgeChars(trimmed.slice(0, 80));
  return slug || safeFallback;
}

function joinSpecParts(parts: Array<string | null | undefined>): string {
  const valid = parts
    .map((p) => (p ? sanitizeSpecExportText(p, '', 160) : ''))
    .filter(Boolean);
  return valid.join(' | ') || '-';
}

export type SpecExportRow = [string, string, string];

function fallbackCustomFieldLabel(key: string): string {
  const parts = key.split('_').filter(Boolean);
  if (parts.length === 0) return key;
  return parts
    .map((part, idx) =>
      idx === 0 ? part.charAt(0).toUpperCase() + part.slice(1) : part
    )
    .join(' ');
}

function fallbackCustomFieldValue(
  value: string | number | boolean | string[]
): string {
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'number') {
    return Number.isFinite(value)
      ? String(Object.is(value, -0) ? 0 : value)
      : '';
  }
  if (safeIsArray(value)) {
    return readOwnArrayBounded(value, 32)
      .filter((v): v is string => typeof v === 'string')
      .join(', ');
  }
  return typeof value === 'string' ? value : '';
}

// The template group each row reads, and the fields that make it a row the
// category has (any one of them is enough).
const EXPORT_ROW_FIELDS: ReadonlyArray<[SpecGroupKey, readonly string[]]> = [
  ['display', ['size_inch', 'type', 'refresh_rate_hz']],
  ['display', ['resolution', 'protection']],
  ['hardware', ['chipset', 'cpu', 'gpu']],
  ['hardware', ['ram_gb', 'storage_gb', 'os']],
  ['camera', ['main_camera']],
  ['camera', ['video_recording', 'front_camera']],
  ['battery', ['capacity_mah']],
  ['design', ['dimensions', 'weight_g', 'resistance']],
  ['cellular', ['technology', 'sim_type', 'data_speed']],
  ['connectivity', ['wlan', 'bluetooth', 'usb']],
  ['multimedia', ['loudspeaker', 'audio_features']],
  ['availability', ['announced']],
  ['regulatory', ['certifications']],
];

const exportRowApplies = (
  template: CategorySpecTemplate,
  index: number
): boolean => {
  const entry = EXPORT_ROW_FIELDS[index];
  // A row added without an entry stays visible rather than vanishing.
  if (!entry) return true;
  const [group, fields] = entry;
  return fields.some((field) => specFieldApplies(template, group, field));
};

function readText(obj: unknown, key: string): string | null {
  const val = safeOwn(obj, key);
  return typeof val === 'string' && val.trim() ? val : null;
}

function readSafeCategorySlug(categorySlug: unknown): string | null {
  if (typeof categorySlug !== 'string') return null;
  const cleaned = sanitizeSpecExportText(categorySlug, '', 80);
  return cleaned || null;
}

/**
 * The spec rows a product exports. With a category, only the rows and values
 * its spec template has, as on the product page: no screen, RAM, ROM or
 * camera for earbuds and no 5G for a watch (DOS/Rate#1166).
 */
export function buildProductSpecExportRows(
  specifications?: ProductSpecifications | null,
  keySpecs?: KeySpecs | null,
  categorySlug?: string | null,
  customExportRows?: readonly SpecExportRow[] | null
): SpecExportRow[] {
  const safeCategory = readSafeCategorySlug(categorySlug);
  const safeSpecsInput = cloneSafeRecord(specifications);
  const safeKeysInput = cloneSafeRecord(keySpecs);
  const scoped = applyCategorySpecTemplate(safeCategory, {
    specifications: safeSpecsInput as ProductSpecifications,
    key_specs: safeKeysInput as KeySpecs,
  });
  const template = getCategorySpecTemplate(safeCategory);
  const specs = cloneSafeRecord(scoped.specifications);
  const keys = cloneSafeRecord(scoped.key_specs);
  const display = safeOwn(specs, 'display');
  const hardware = safeOwn(specs, 'hardware');
  const camera = safeOwn(specs, 'camera');
  const battery = safeOwn(specs, 'battery');
  const design = safeOwn(specs, 'design');
  const cellular = safeOwn(specs, 'cellular');
  const connectivity = safeOwn(specs, 'connectivity');
  const multimedia = safeOwn(specs, 'multimedia');
  const availability = safeOwn(specs, 'availability');
  const regulatory = safeOwn(specs, 'regulatory');

  const rows: SpecExportRow[] = [
    [
      '1. Display',
      'Size & Panel',
      joinSpecParts([
        formatPositiveSpecMetric(safeOwn(display, 'size_inch'), '"', 100),
        readText(display, 'type') || readText(keys, 'screen'),
        formatPositiveSpecMetric(
          safeOwn(display, 'refresh_rate_hz'),
          'Hz',
          1000
        ),
      ]),
    ],
    [
      '1. Display',
      'Resolution & Protection',
      joinSpecParts([
        readText(display, 'resolution'),
        readText(display, 'protection'),
      ]),
    ],
    [
      '2. Hardware',
      'Chipset & CPU/GPU',
      joinSpecParts([
        readText(hardware, 'chipset') || readText(keys, 'chip'),
        readText(hardware, 'cpu'),
        readText(hardware, 'gpu'),
      ]),
    ],
    [
      '2. Hardware',
      'Memory & OS',
      joinSpecParts([
        formatPositiveSpecMetric(safeOwn(hardware, 'ram_gb'), 'GB RAM', 2048) ||
          readText(keys, 'ram'),
        formatPositiveSpecMetric(
          safeOwn(hardware, 'storage_gb'),
          'GB ROM',
          65536
        ) || readText(keys, 'storage'),
        readText(hardware, 'os'),
      ]),
    ],
    [
      '3. Camera',
      'Main & Multi-Camera',
      joinSpecParts([
        readText(camera, 'main_camera') || readText(keys, 'camera'),
        readText(camera, 'second_camera'),
        readText(camera, 'third_camera'),
      ]),
    ],
    [
      '3. Camera',
      'Video & Front Camera',
      joinSpecParts([
        readText(camera, 'video_recording'),
        readText(camera, 'front_camera'),
      ]),
    ],
    [
      '4. Battery',
      'Capacity & Fast Charging',
      joinSpecParts([
        formatPositiveSpecMetric(
          safeOwn(battery, 'capacity_mah'),
          ' mAh',
          200_000
        ) || readText(keys, 'battery'),
        formatPositiveSpecMetric(
          safeOwn(battery, 'fast_charging_w'),
          'W',
          2000
        ),
        readText(battery, 'charging'),
      ]),
    ],
    [
      '5. Design',
      'Dimensions, Weight & IP Rating',
      joinSpecParts([
        readText(design, 'dimensions'),
        formatPositiveSpecMetric(safeOwn(design, 'weight_g'), 'g', 50_000),
        readText(design, 'resistance'),
      ]),
    ],
    [
      '6. Cellular',
      'Network & SIM',
      joinSpecParts([
        readText(cellular, 'technology'),
        readText(cellular, 'sim_type'),
        readText(cellular, 'data_speed'),
      ]),
    ],
    [
      '7. Connectivity',
      'WLAN, Bluetooth & USB',
      joinSpecParts([
        readText(connectivity, 'wlan'),
        readText(connectivity, 'bluetooth'),
        readText(connectivity, 'usb'),
      ]),
    ],
    [
      '8. Multimedia',
      'Audio & Speakers',
      joinSpecParts([
        readText(multimedia, 'loudspeaker'),
        readText(multimedia, 'audio_features'),
      ]),
    ],
    [
      '9. Availability',
      'Release & MSRP',
      joinSpecParts([
        readText(availability, 'announced'),
        readText(availability, 'status'),
        readText(availability, 'prices_msrp'),
      ]),
    ],
    [
      '10. Regulatory',
      'Certifications & SAR',
      joinSpecParts([
        readText(regulatory, 'certifications'),
        readText(regulatory, 'fcc_approval'),
        readText(regulatory, 'sar_head'),
        readText(regulatory, 'sar_body'),
      ]),
    ],
  ];
  const baseRows = rows.filter((_, index) => exportRowApplies(template, index));
  if (customExportRows !== undefined && customExportRows !== null) {
    const rawCustom = readOwnArrayBounded(customExportRows, 200);
    const safeCustomRows: SpecExportRow[] = [];
    for (let i = 0; i < rawCustom.length; i += 1) {
      const tuple = readOwnArrayBounded(rawCustom[i], 3);
      if (tuple.length < 3) continue;
      const grp = sanitizeSpecExportText(tuple[0], '', 120);
      const attr = sanitizeSpecExportText(tuple[1], '', 120);
      const val = sanitizeSpecExportText(tuple[2], '', 240);
      if (grp && attr && val) safeCustomRows.push([grp, attr, val]);
    }
    return safeCustomRows.length > 0
      ? [...baseRows, ...safeCustomRows]
      : baseRows;
  }
  if (customExportRows === undefined) {
    const safeCustom = sanitizeCustomFields(safeOwn(specs, 'custom_fields'));
    if (isPlainRecord(safeCustom)) {
      const fallbackRows: SpecExportRow[] = [];
      let customKeys: string[];
      try {
        customKeys = Object.keys(safeCustom);
      } catch {
        customKeys = [];
      }
      for (
        let i = 0;
        i < customKeys.length && fallbackRows.length < 100;
        i += 1
      ) {
        const k = customKeys[i]!;
        if (UNSAFE_KEYS.has(k)) continue;
        const v = safeOwn(safeCustom, k);
        if (v === undefined) continue;
        const label = sanitizeSpecExportText(
          fallbackCustomFieldLabel(k),
          sanitizeSpecExportText(k, '', 120),
          120
        );
        if (!label) continue;
        fallbackRows.push([
          'Category specifications',
          label,
          sanitizeSpecExportText(
            fallbackCustomFieldValue(v as string | number | boolean | string[]),
            '-',
            240
          ),
        ]);
      }
      return fallbackRows.length > 0
        ? [...baseRows, ...fallbackRows]
        : baseRows;
    }
  }
  return baseRows;
}

export function formatSpecsMarkdownTable(
  productName: string,
  brand: string,
  priceSignal: string,
  rows: readonly SpecExportRow[]
): string {
  const safeName = sanitizeSpecExportText(productName, 'Unknown', 160);
  const safeBrand = sanitizeSpecExportText(brand, '-', 80);
  const safeSignal = sanitizeSpecExportText(priceSignal, '-', 160);
  const escapePipe = (cell: unknown) =>
    sanitizeSpecExportText(cell, '-', 240).replace(/\|/g, '/');
  const safeRows = readOwnArrayBounded(rows, 500);
  const rowLines: string[] = [];
  for (let i = 0; i < safeRows.length; i += 1) {
    const tuple = readOwnArrayBounded(safeRows[i], 3);
    if (tuple.length < 3) continue;
    rowLines.push(
      `| ${escapePipe(tuple[0])} | ${escapePipe(tuple[1])} | ${escapePipe(tuple[2])} |`
    );
  }
  return [
    `### 📋 Rate.vn Technical Specifications: ${safeName} (${safeBrand})`,
    `- **Price signal:** ${safeSignal}`,
    '',
    '| Field Group | Attribute | Specification |',
    '| --- | --- | --- |',
    ...rowLines,
  ].join('\n');
}

export function buildSpecsCsvContent(
  productSlug: unknown,
  productName: unknown,
  brand: unknown,
  rows: unknown,
  radarSignal?: RadarSignal | null
): string {
  const safeSlug = sanitizeSpecDownloadSlug(productSlug, 'product');
  const safeName = sanitizeSpecExportText(productName, 'Unknown', 160);
  const safeBrand = sanitizeSpecExportText(brand, '-', 80);
  const safeRows = readOwnArrayBounded(rows, 500);
  const radarCells = radarCsvCells(radarSignal);
  const headers = [
    'Slug',
    'Product',
    'Brand',
    ...RADAR_CSV_HEADERS,
    'FieldGroup',
    'Attribute',
    'Value',
  ];
  const csvLines: string[] = [headers.map(escapeCsvCell).join(',')];
  for (let i = 0; i < safeRows.length; i += 1) {
    const tuple = readOwnArrayBounded(safeRows[i], 3);
    if (tuple.length < 3) continue;
    csvLines.push(
      [
        safeSlug,
        safeName,
        safeBrand,
        ...radarCells,
        sanitizeSpecExportText(tuple[0], '-', 120),
        sanitizeSpecExportText(tuple[1], '-', 120),
        sanitizeSpecExportText(tuple[2], '-', 240),
      ]
        .map(escapeCsvCell)
        .join(',')
    );
  }
  return '\uFEFF' + csvLines.join('\n');
}

export function buildSpecsJsonPayload(
  productSlug: unknown,
  productName: unknown,
  brand: unknown,
  specifications: unknown,
  keySpecs: unknown,
  categorySlug?: unknown,
  radarSignal?: RadarSignal | null,
  exportedAt?: string
): Record<string, unknown> {
  const safeCategory = readSafeCategorySlug(categorySlug);
  const scoped = applyCategorySpecTemplate(safeCategory, {
    specifications: cloneSafeRecord(specifications) as ProductSpecifications,
    key_specs: cloneSafeRecord(keySpecs) as KeySpecs,
  });
  return {
    slug: sanitizeSpecDownloadSlug(productSlug, 'product'),
    name: sanitizeSpecExportText(productName, 'Unknown', 160),
    brand: sanitizeSpecExportText(brand, '-', 80),
    schema: 'Rate.vn standardized spec field groups',
    exported_at:
      typeof exportedAt === 'string' && exportedAt.trim()
        ? sanitizeSpecExportText(exportedAt, '', 64)
        : new Date().toISOString(),
    deal_radar: radarExportFields(radarSignal),
    key_specs: cloneSafeRecord(scoped.key_specs),
    specifications: cloneSafeRecord(scoped.specifications),
  };
}

function triggerTextDownload(
  filename: string,
  content: string,
  mimeType: string
): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  let url: string | null = null;
  let anchor: HTMLAnchorElement | null = null;
  try {
    const blob = new Blob([content], { type: mimeType });
    url = URL.createObjectURL(blob);
    anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
  } catch {
    // Ignore Blob/download/DOM failures in restricted environments.
  } finally {
    if (anchor && anchor.parentNode) {
      try {
        anchor.parentNode.removeChild(anchor);
      } catch {
        // Ignore cleanup failure.
      }
    }
    if (url) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore revoke failure.
      }
    }
  }
}

interface ProductSpecsExportToolbarProps {
  readonly productName: string;
  readonly productSlug: string;
  readonly brand: string;
  readonly specifications: ProductSpecifications;
  readonly keySpecs: KeySpecs;
  /** Scopes the rows and the JSON to the category's spec template. */
  readonly categorySlug?: string | null;
  readonly radarSignal?: RadarSignal | null;
  /** Pre-formatted localized custom_fields rows computed on the server (omitted when empty). */
  readonly customExportRows?: readonly SpecExportRow[];
}

export default function ProductSpecsExportToolbar({
  productName,
  productSlug,
  brand,
  specifications,
  keySpecs,
  categorySlug,
  radarSignal,
  customExportRows,
}: ProductSpecsExportToolbarProps) {
  const t = useTranslations('productDetail');
  const locale = useLocale();
  const [copiedSpecsMd, setCopiedSpecsMd] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const safeProductName = sanitizeSpecExportText(productName, 'Unknown', 160);
  const safeBrand = sanitizeSpecExportText(brand, '-', 80);
  const safeSlug = sanitizeSpecDownloadSlug(productSlug, 'product');

  const handleCopySpecsMarkdown = async () => {
    try {
      if (
        typeof navigator === 'undefined' ||
        !navigator.clipboard ||
        typeof navigator.clipboard.writeText !== 'function'
      ) {
        return;
      }
      const rows = buildProductSpecExportRows(
        specifications,
        keySpecs,
        categorySlug,
        customExportRows
      );

      const md = formatSpecsMarkdownTable(
        safeProductName,
        safeBrand,
        radarMarkdownCell(radarSignal, locale),
        rows
      );

      await navigator.clipboard.writeText(md);
      setCopiedSpecsMd(true);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedSpecsMd(false);
      }, 2500);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleDownloadSpecsCsv = () => {
    try {
      const rows = buildProductSpecExportRows(
        specifications,
        keySpecs,
        categorySlug,
        customExportRows
      );
      const csv = buildSpecsCsvContent(
        safeSlug,
        safeProductName,
        safeBrand,
        rows,
        radarSignal
      );
      triggerTextDownload(
        `rate-specs-${safeSlug}.csv`,
        csv,
        'text/csv;charset=utf-8;'
      );
    } catch {
      // Ignore CSV export failure
    }
  };

  const handleDownloadSpecsJson = () => {
    try {
      const payload = buildSpecsJsonPayload(
        safeSlug,
        safeProductName,
        safeBrand,
        specifications,
        keySpecs,
        categorySlug,
        radarSignal
      );
      triggerTextDownload(
        `rate-specs-${safeSlug}.json`,
        JSON.stringify(payload, null, 2),
        'application/json;charset=utf-8;'
      );
    } catch {
      // Ignore JSON export failure
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-[8px]">
      <ExportMenu label={t('exportMenu')}>
        {(close) => (
          <>
            <button
              type="button"
              onClick={handleCopySpecsMarkdown}
              data-testid="copy-specs-md-btn"
            >
              {copiedSpecsMd
                ? t('specsToolbarCopiedMd')
                : t('specsToolbarCopyMd')}
            </button>
            <button
              type="button"
              onClick={() => {
                handleDownloadSpecsCsv();
                close();
              }}
              data-testid="download-specs-csv-btn"
            >
              {t('specsToolbarExportCsv')}
            </button>
            <button
              type="button"
              onClick={() => {
                handleDownloadSpecsJson();
                close();
              }}
              data-testid="download-specs-json-btn"
            >
              {t('specsToolbarExportJson')}
            </button>
          </>
        )}
      </ExportMenu>
    </div>
  );
}
