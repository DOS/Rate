'use client';

import React, {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { escapeCsvCell } from '@/lib/csv-safe';
import {
  CONTROL_CHARS_RE,
  HAS_CONTROL_CHAR_RE,
  HAS_LONE_SURROGATE_RE,
  UNSAFE_OBJECT_KEYS,
  forEachOwnArrayEntry,
  isPlainRecord,
  normalizeZero,
  parseSafeDecimalNumber,
  readSafeOwnProp,
  safeIsArray,
  sanitizeInlineText,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';
import {
  cancelStreamReaderBestEffort,
  cancelUnreadResponseBody,
  releaseStreamReaderLockBestEffort,
} from '@/lib/fetch-response';
import { formatNumber } from '@/lib/locale-format';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { RouteUiIcon } from '@/components/elementary/RouteUiIcon';
import scrollStyles from '@/components/elementary/scroll-affordance.module.css';

export interface ApiPresetEndpoint {
  id: string;
  method: 'GET' | 'POST';
  title: string;
  path: string;
  description: string;
  defaultBody?: string;
}

export const MAX_PLAYGROUND_PATH_LENGTH = 2_048;
export const MAX_PLAYGROUND_REQUEST_BODY_CHARS = 65_536;
export const MAX_PLAYGROUND_JSON_DEPTH = 12;
export const MAX_PLAYGROUND_RESPONSE_BYTES = 1_048_576;
export const DEFAULT_PLAYGROUND_REQUEST_TIMEOUT_MS = 15_000;

const MAX_PLAYGROUND_REQUEST_TIMEOUT_MS = 60_000;
const ABORTED_PLAYGROUND_OP = Symbol('aborted_playground_op');

const MAX_PLAYGROUND_PATH_RAW_LENGTH = 4_096;
const MAX_PLAYGROUND_SEARCH_LENGTH = MAX_PLAYGROUND_PATH_RAW_LENGTH * 2;
const MAX_PLAYGROUND_BASE_LOCATION_LENGTH = MAX_PLAYGROUND_PATH_RAW_LENGTH;
const MAX_PLAYGROUND_BASE_URL_LENGTH =
  MAX_PLAYGROUND_BASE_LOCATION_LENGTH + MAX_PLAYGROUND_SEARCH_LENGTH;
const MAX_PLAYGROUND_PRESETS = 64;
const MAX_SNIPPET_ARRAY_ITEMS = 1_024;
const ENCODED_TRAVERSAL_RE = /(?:^|\/)(?:%2e%2e|%2e\.|\.%2e)(?:\/|\?|#|$)|%5c/i;

function trimEdgeHyphens(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) === 0x2d) {
    start += 1;
  }
  while (end > start && value.charCodeAt(end - 1) === 0x2d) {
    end -= 1;
  }
  return value.slice(start, end);
}

export function sanitizePlaygroundMethod(value: unknown): 'GET' | 'POST' {
  return value === 'POST' ? 'POST' : 'GET';
}

export function sanitizePlaygroundSnippetMode(
  value: unknown
): 'curl' | 'fetch' | 'python' {
  if (value === 'fetch' || value === 'python') return value;
  return 'curl';
}

export function sanitizePlaygroundRequestBody(value: unknown): string {
  if (typeof value !== 'string') return '';
  const bounded = sliceUtf16Safe(value, MAX_PLAYGROUND_REQUEST_BODY_CHARS);
  return stripLoneSurrogates(bounded).replace(CONTROL_CHARS_RE, (run) =>
    run.replace(/[^\t\n\r]+/g, '')
  );
}

export function sanitizePlaygroundStatusCode(
  value: unknown,
  fallback = 500
): number {
  const parsed = parseSafeDecimalNumber(value);
  if (
    parsed === null ||
    !Number.isInteger(parsed) ||
    parsed < 100 ||
    parsed > 599
  ) {
    return fallback;
  }
  return normalizeZero(parsed);
}

export function sanitizePlaygroundLatencyMs(value: unknown): number | null {
  const parsed = parseSafeDecimalNumber(value);
  if (parsed === null || parsed < 0 || parsed > 3_600_000) {
    return null;
  }
  return normalizeZero(Math.round(parsed));
}

export function sanitizePlaygroundApiPath(value: unknown): string | null {
  if (
    typeof value !== 'string' ||
    value.length > MAX_PLAYGROUND_PATH_RAW_LENGTH
  ) {
    return null;
  }
  // Strip lone UTF-16 surrogates BEFORE control chars to prevent coalescing
  // sequences such as \uD800\u0000\uDC00 into a surrogate pair.
  const cleaned = stripLoneSurrogates(value)
    .replace(CONTROL_CHARS_RE, '')
    .trim();
  const pathPart = cleaned.split(/[?#]/, 1)[0] ?? '';
  if (
    !cleaned ||
    cleaned.length > MAX_PLAYGROUND_PATH_LENGTH ||
    !cleaned.startsWith('/api/') ||
    cleaned.startsWith('/api//') ||
    cleaned.includes('\\') ||
    /(?:^|\/)\.\.(?:\/|\?|#|$)/.test(pathPart) ||
    ENCODED_TRAVERSAL_RE.test(pathPart)
  ) {
    return null;
  }
  try {
    const parsed = new URL(cleaned, 'https://rate.vn');
    if (
      parsed.origin !== 'https://rate.vn' ||
      parsed.username ||
      parsed.password ||
      !parsed.pathname.startsWith('/api/') ||
      parsed.pathname.startsWith('/api//') ||
      parsed.pathname.includes('//')
    ) {
      return null;
    }
    const sanitized = `${parsed.pathname}${parsed.search}`.replace(
      /['"$`\\]/g,
      (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`
    );
    if (
      sanitized.length > MAX_PLAYGROUND_PATH_LENGTH ||
      HAS_LONE_SURROGATE_RE.test(sanitized) ||
      HAS_CONTROL_CHAR_RE.test(sanitized)
    ) {
      return null;
    }
    return sanitized;
  } catch {
    return null;
  }
}

export function sanitizePlaygroundDownloadId(value: unknown): string {
  if (typeof value !== 'string') return 'endpoint';
  const bounded = sliceUtf16Safe(value, 512);
  // Strip lone UTF-16 surrogates BEFORE control chars to prevent coalescing.
  const collapsed = stripLoneSurrogates(bounded)
    .replace(CONTROL_CHARS_RE, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-');
  const trimmed = trimEdgeHyphens(trimEdgeHyphens(collapsed).slice(0, 80));
  if (!trimmed || UNSAFE_OBJECT_KEYS.has(trimmed)) {
    return 'endpoint';
  }
  return trimmed;
}

export function sanitizePlaygroundMarkdownCell(value: unknown): string {
  if (typeof value !== 'string') return '-';
  const bounded = sliceUtf16Safe(value, 1_024);
  const cleaned = stripLoneSurrogates(bounded)
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(/\|/g, '-')
    .replace(/`/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  const sliced = sliceUtf16Safe(cleaned, 240).trim();
  return sliced || '-';
}

export function extractSafePlaygroundPresets(
  raw: unknown
): ApiPresetEndpoint[] {
  const result: ApiPresetEndpoint[] = [];
  const seenIds = new Set<string>();
  forEachOwnArrayEntry(raw, MAX_PLAYGROUND_PRESETS, (entry) => {
    if (!isPlainRecord(entry)) return;
    const rawId = readSafeOwnProp(entry, 'id');
    const rawMethod = readSafeOwnProp(entry, 'method');
    const rawTitle = readSafeOwnProp(entry, 'title');
    const rawPath = readSafeOwnProp(entry, 'path');
    const rawDesc = readSafeOwnProp(entry, 'description');
    const rawDefaultBody = readSafeOwnProp(entry, 'defaultBody');

    const id = sanitizeInlineText(rawId, 80, true);
    if (!id || UNSAFE_OBJECT_KEYS.has(id.toLowerCase()) || seenIds.has(id)) {
      return;
    }
    if (rawMethod !== 'GET' && rawMethod !== 'POST') {
      return;
    }
    const path = sanitizePlaygroundApiPath(rawPath);
    if (!path) {
      return;
    }
    const title = sanitizeInlineText(rawTitle, 160, true);
    if (!title) {
      return;
    }
    const description = sanitizeInlineText(rawDesc, 400, true);
    seenIds.add(id);

    const preset: ApiPresetEndpoint = {
      id,
      method: rawMethod,
      title,
      path,
      description,
      ...(typeof rawDefaultBody === 'string'
        ? { defaultBody: sanitizePlaygroundRequestBody(rawDefaultBody) }
        : {}),
    };
    result.push(preset);
  });
  return result;
}

export type BoundedJsonParseResult =
  | { ok: true; value: unknown }
  | { ok: false; reason: 'invalid' | 'too_large' | 'too_deep' };

export function parseBoundedPlaygroundJson(
  source: unknown,
  maxChars = MAX_PLAYGROUND_REQUEST_BODY_CHARS,
  maxDepth = MAX_PLAYGROUND_JSON_DEPTH
): BoundedJsonParseResult {
  if (typeof source !== 'string') {
    return { ok: false, reason: 'invalid' };
  }
  const limitChars =
    typeof maxChars === 'number' && Number.isFinite(maxChars) && maxChars > 0
      ? Math.floor(maxChars)
      : MAX_PLAYGROUND_REQUEST_BODY_CHARS;
  const limitDepth =
    typeof maxDepth === 'number' && Number.isFinite(maxDepth) && maxDepth > 0
      ? Math.floor(maxDepth)
      : MAX_PLAYGROUND_JSON_DEPTH;

  const trimmed = source.trim();
  if (!trimmed) {
    return { ok: true, value: {} };
  }
  if (trimmed.length > limitChars) {
    return { ok: false, reason: 'too_large' };
  }

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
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
      continue;
    }
    if (ch === '{' || ch === '[') {
      depth += 1;
      if (depth > limitDepth) {
        return { ok: false, reason: 'too_deep' };
      }
    } else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth < 0) {
        return { ok: false, reason: 'invalid' };
      }
    }
  }

  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false, reason: 'invalid' };
  }
}

export interface ApiPlaygroundClientProps {
  initialMethod?: 'GET' | 'POST';
  initialPath?: string;
  initialBody?: string;
  initialSnippetMode?: 'curl' | 'fetch' | 'python';
}

export interface PlaygroundSnippets {
  safeSnippetPath: string;
  curlSnippet: string;
  fetchSnippet: string;
  pythonSnippet: string;
}

export type PlaygroundOutcomeType =
  'validation_error' | 'network_error' | 'http_response';

export function sanitizePlaygroundOutcomeType(
  value: unknown
): PlaygroundOutcomeType | null {
  if (
    value === 'validation_error' ||
    value === 'network_error' ||
    value === 'http_response'
  ) {
    return value;
  }
  return null;
}

export type PlaygroundResponseMediaType = 'application/json' | 'text/markdown';

export interface PlaygroundRequestResult {
  statusCode: number;
  latencyMs: number | null;
  responseJson: string;
  responseMediaType?: PlaygroundResponseMediaType;
  outcomeType?: PlaygroundOutcomeType;
  aborted?: boolean;
}

export interface PlaygroundAcceptedResponseState {
  statusCode: number | null;
  latencyMs: number | null;
  responseJson: string | null;
  responseDownloadSlug: string;
  responseMediaType?: PlaygroundResponseMediaType | null;
  outcomeType?: PlaygroundOutcomeType | null;
}

export interface PlaygroundUrlState {
  presetId: string | null;
  method: 'GET' | 'POST';
  path: string;
  body: string;
  snippetMode: 'curl' | 'fetch' | 'python';
}

export interface PlaygroundUrlFallback {
  method?: 'GET' | 'POST';
  path?: string;
  body?: string;
  snippetMode?: 'curl' | 'fetch' | 'python';
}

export interface BuildPlaygroundShareUrlOptions {
  baseUrl?: unknown;
  method: 'GET' | 'POST';
  customPath: string;
  requestBody?: string;
  snippetMode: 'curl' | 'fetch' | 'python';
  presets: readonly Pick<
    ApiPresetEndpoint,
    'id' | 'method' | 'path' | 'defaultBody'
  >[];
  hash?: string;
}

const DEFAULT_PLAYGROUND_PATH =
  '/api/v1/rate/products?limit=3&sort=rating_desc';
const MAX_NON_JSON_BODY_CHARS = 16_384;
const MAX_JSON_RESPONSE_CHARS = 256_000;
const MAX_SNIPPET_JSON_DEPTH = 12;
const MAX_SNIPPET_BODY_CHARS = 8_192;

function toPythonStringLiteral(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x5c) {
      out += '\\\\';
    } else if (code === 0x22) {
      out += '\\"';
    } else if (code === 0x0a) {
      out += '\\n';
    } else if (code === 0x0d) {
      out += '\\r';
    } else if (code === 0x09) {
      out += '\\t';
    } else if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      out += `\\u${code.toString(16).padStart(4, '0')}`;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i]! + value[i + 1]!;
        i++;
      } else {
        out += `\\u${code.toString(16).padStart(4, '0')}`;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += `\\u${code.toString(16).padStart(4, '0')}`;
    } else {
      out += value[i]!;
    }
  }
  out += '"';
  return out;
}

function formatPythonLiteralBounded(
  value: unknown,
  indent: number,
  maxDepth: number,
  budget: { remaining: number }
): string | null {
  const consume = (chunk: string): string | null => {
    budget.remaining -= chunk.length;
    return budget.remaining < 0 ? null : chunk;
  };

  const visit = (
    current: unknown,
    currentIndent: number,
    depth: number
  ): string | null => {
    if (current === null || current === undefined) return consume('None');
    if (typeof current === 'boolean') {
      return consume(current ? 'True' : 'False');
    }
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) return consume('None');
      return consume(Object.is(current, -0) ? '-0.0' : String(current));
    }
    if (typeof current === 'string') {
      return consume(toPythonStringLiteral(current));
    }
    if (safeIsArray(current)) {
      let arrLen = 0;
      try {
        arrLen = current.length;
      } catch {
        return null;
      }
      if (arrLen === 0) return consume('[]');
      if (depth >= maxDepth) return null;
      if (consume('[\n') === null) return null;
      const pad = ' '.repeat(currentIndent);
      const childPad = ' '.repeat(currentIndent + 4);
      const items: string[] = [];
      let failed = false;
      let count = 0;
      forEachOwnArrayEntry(current, MAX_SNIPPET_ARRAY_ITEMS + 1, (item) => {
        count += 1;
        if (count > MAX_SNIPPET_ARRAY_ITEMS) {
          failed = true;
          return false;
        }
        if (consume(childPad) === null) {
          failed = true;
          return false;
        }
        const rendered = visit(item, currentIndent + 4, depth + 1);
        if (rendered === null) {
          failed = true;
          return false;
        }
        if (consume(',\n') === null) {
          failed = true;
          return false;
        }
        items.push(`${childPad}${rendered},`);
      });
      if (failed) return null;
      if (items.length === 0) return consume('[]');
      if (consume(`${pad}]`) === null) return null;
      return `[\n${items.join('\n')}\n${pad}]`;
    }
    if (isPlainRecord(current)) {
      let keys: string[];
      try {
        keys = Object.keys(current);
      } catch {
        return null;
      }
      if (keys.length === 0) return consume('{}');
      if (depth >= maxDepth) return null;
      if (consume('{\n') === null) return null;
      const pad = ' '.repeat(currentIndent);
      const childPad = ' '.repeat(currentIndent + 4);
      const lines: string[] = [];
      for (const k of keys) {
        let v: unknown;
        try {
          if (!Object.hasOwn(current, k)) continue;
          v = current[k];
        } catch {
          return null;
        }
        const keyLiteral = toPythonStringLiteral(k);
        if (consume(`${childPad}${keyLiteral}: `) === null) return null;
        const rendered = visit(v, currentIndent + 4, depth + 1);
        if (rendered === null) return null;
        if (consume(',\n') === null) return null;
        lines.push(`${childPad}${keyLiteral}: ${rendered},`);
      }
      if (consume(`${pad}}`) === null) return null;
      return `{\n${lines.join('\n')}\n${pad}}`;
    }
    return consume('None');
  };

  return visit(value, indent, 0);
}

export function toPythonLiteral(value: unknown, indent = 0): string {
  const bounded = formatPythonLiteralBounded(
    value,
    indent,
    MAX_SNIPPET_JSON_DEPTH,
    { remaining: MAX_SNIPPET_BODY_CHARS }
  );
  return bounded ?? 'None';
}

function escapeShellSingleQuoted(value: string): string {
  return value.split('\0').join('').replace(/'/g, "'\\''");
}

function escapeJsStringLiteral(value: string): string {
  return JSON.stringify(value)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function hasOwnProtoKey(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== 'object' || depth > MAX_SNIPPET_JSON_DEPTH) {
    return false;
  }
  if (safeIsArray(value)) {
    let found = false;
    forEachOwnArrayEntry(value, MAX_SNIPPET_ARRAY_ITEMS, (item) => {
      if (hasOwnProtoKey(item, depth + 1)) {
        found = true;
        return false;
      }
    });
    return found;
  }
  if (!isPlainRecord(value)) return false;
  try {
    if (Object.prototype.hasOwnProperty.call(value, '__proto__')) return true;
    const keys = Object.keys(value);
    for (const key of keys) {
      if (!Object.hasOwn(value, key)) continue;
      if (hasOwnProtoKey(value[key], depth + 1)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isLosslessBoundedJsonSource(
  trimmedSource: string,
  maxDepth: number,
  maxChars: number
): boolean {
  let depth = 0;
  let nonWhitespaceChars = 0;
  const maxNonWhitespaceSourceChars = maxChars * 6;
  const objectKeyStack: Array<Set<string> | null> = [];
  let lastStringToken: string | null = null;
  let i = 0;
  const len = trimmedSource.length;

  while (i < len) {
    const ch = trimmedSource[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
      continue;
    }
    nonWhitespaceChars += 1;
    if (nonWhitespaceChars > maxNonWhitespaceSourceChars) {
      return false;
    }
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < len) {
        const c = trimmedSource[i]!;
        if (c === '\\') {
          i += 2;
        } else if (c === '"') {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      nonWhitespaceChars += i - start - 1;
      if (nonWhitespaceChars > maxNonWhitespaceSourceChars) {
        return false;
      }
      lastStringToken = trimmedSource.slice(start, i);
      continue;
    }
    if (ch === ':') {
      const currentKeys = objectKeyStack[objectKeyStack.length - 1];
      if (currentKeys && lastStringToken !== null) {
        let parsedKey: string;
        try {
          parsedKey = JSON.parse(lastStringToken) as string;
        } catch {
          return false;
        }
        if (currentKeys.has(parsedKey)) {
          return false;
        }
        currentKeys.add(parsedKey);
      }
      lastStringToken = null;
      i += 1;
      continue;
    }
    lastStringToken = null;
    if (ch === '{' || ch === '[') {
      depth += 1;
      if (depth > maxDepth) {
        return false;
      }
      objectKeyStack.push(ch === '{' ? new Set<string>() : null);
      i += 1;
      continue;
    }
    if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth < 0) {
        return false;
      }
      objectKeyStack.pop();
      i += 1;
      continue;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      const start = i;
      i += 1;
      while (i < len) {
        const c = trimmedSource[i]!;
        if (
          (c >= '0' && c <= '9') ||
          c === '.' ||
          c === 'e' ||
          c === 'E' ||
          c === '+' ||
          c === '-'
        ) {
          i += 1;
        } else {
          break;
        }
      }
      const numToken = trimmedSource.slice(start, i);
      nonWhitespaceChars += numToken.length - 1;
      if (nonWhitespaceChars > maxNonWhitespaceSourceChars) {
        return false;
      }
      const num = Number(numToken);
      if (
        !Number.isFinite(num) ||
        Object.is(num, -0) ||
        String(num) !== numToken
      ) {
        return false;
      }
      continue;
    }
    i += 1;
  }

  return true;
}

export function isMarkdownPlaygroundPath(safePath: string): boolean {
  try {
    const parsed = new URL(safePath, 'https://rate.vn');
    if (parsed.pathname === '/api/v1/rate/markdown') return true;
    if (parsed.pathname !== '/api/v1/rate/ai-digest') return false;
    return (
      parsed.searchParams.get('format')?.trim().toLowerCase() === 'markdown'
    );
  } catch {
    return false;
  }
}

export function buildPlaygroundSnippets(options: {
  method: 'GET' | 'POST';
  customPath: string;
  requestBody: string;
}): PlaygroundSnippets {
  const safeMethod = sanitizePlaygroundMethod(options?.method);
  const safeCustomPath =
    typeof options?.customPath === 'string' ? options.customPath : '';
  const safeRequestBody =
    typeof options?.requestBody === 'string' ? options.requestBody : '';
  const safeSnippetPath =
    sanitizePlaygroundApiPath(safeCustomPath) ?? '/api/v1/rate/products';

  if (safeMethod !== 'POST') {
    if (isMarkdownPlaygroundPath(safeSnippetPath)) {
      return {
        safeSnippetPath,
        curlSnippet: `curl -X GET "https://rate.vn${safeSnippetPath}" \\\n  -H "Accept: text/markdown"`,
        fetchSnippet: `const res = await fetch("https://rate.vn${safeSnippetPath}", {\n  headers: { Accept: "text/markdown" },\n});\nconst data = await res.text();`,
        pythonSnippet: `import requests\n\nres = requests.get(\n    "https://rate.vn${safeSnippetPath}",\n    headers={"Accept": "text/markdown"},\n    timeout=15,\n)\nprint(res.status_code, res.text)`,
      };
    }
    return {
      safeSnippetPath,
      curlSnippet: `curl -X GET "https://rate.vn${safeSnippetPath}" \\\n  -H "Accept: application/json"`,
      fetchSnippet: `const res = await fetch("https://rate.vn${safeSnippetPath}", {\n  headers: { Accept: "application/json" },\n});\nconst data = await res.json();`,
      pythonSnippet: `import requests\n\nres = requests.get(\n    "https://rate.vn${safeSnippetPath}",\n    headers={"Accept": "application/json"},\n    timeout=15,\n)\nprint(res.status_code, res.json())`,
    };
  }

  const trimmedBody = safeRequestBody.trim();
  const parsedJson = parseBoundedPlaygroundJson(
    trimmedBody,
    MAX_PLAYGROUND_REQUEST_BODY_CHARS,
    MAX_SNIPPET_JSON_DEPTH
  );

  const isLosslessBoundedSource =
    parsedJson.ok &&
    (!trimmedBody ||
      isLosslessBoundedJsonSource(
        trimmedBody,
        MAX_SNIPPET_JSON_DEPTH,
        MAX_SNIPPET_BODY_CHARS
      ));
  const compactJson =
    isLosslessBoundedSource && parsedJson.ok
      ? JSON.stringify(parsedJson.value)
      : null;
  const canUseCompactJson =
    compactJson !== null && compactJson.length <= MAX_SNIPPET_BODY_CHARS;
  const rawFallbackBody = parsedJson.ok ? trimmedBody : safeRequestBody;

  const curlPayload =
    canUseCompactJson && parsedJson.ok && parsedJson.value !== null
      ? compactJson
      : parsedJson.ok && parsedJson.value === null
        ? 'null'
        : rawFallbackBody;
  const curlSnippet = `curl -X POST "https://rate.vn${safeSnippetPath}" \\\n  -H "Accept: application/json" \\\n  -H "Content-Type: application/json" \\\n  --data-raw '${escapeShellSingleQuoted(curlPayload)}'`;

  let fetchBodyExpr: string;
  if (!canUseCompactJson || !parsedJson.ok || parsedJson.value === null) {
    fetchBodyExpr = escapeJsStringLiteral(
      parsedJson.ok && parsedJson.value === null ? 'null' : rawFallbackBody
    );
  } else if (hasOwnProtoKey(parsedJson.value)) {
    fetchBodyExpr = escapeJsStringLiteral(compactJson);
  } else {
    const prettyJson = JSON.stringify(parsedJson.value, null, 2);
    if (prettyJson.length <= MAX_SNIPPET_BODY_CHARS) {
      const formatted = prettyJson
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029')
        .replace(/\n/g, '\n  ');
      fetchBodyExpr = `JSON.stringify(${formatted})`;
    } else {
      fetchBodyExpr = escapeJsStringLiteral(rawFallbackBody);
    }
  }
  const fetchSnippet = `const res = await fetch("https://rate.vn${safeSnippetPath}", {\n  method: "POST",\n  headers: {\n    Accept: "application/json",\n    "Content-Type": "application/json",\n  },\n  body: ${fetchBodyExpr},\n});\nconst data = await res.json();`;

  let pythonSnippet: string;
  if (parsedJson.ok && parsedJson.value === null) {
    pythonSnippet = `import requests\n\nres = requests.post(\n    "https://rate.vn${safeSnippetPath}",\n    headers={"Accept": "application/json", "Content-Type": "application/json"},\n    data=b"null",\n    timeout=15,\n)\nprint(res.status_code, res.json())`;
  } else {
    const pythonLiteral =
      canUseCompactJson && parsedJson.ok
        ? formatPythonLiteralBounded(
            parsedJson.value,
            4,
            MAX_SNIPPET_JSON_DEPTH,
            { remaining: MAX_SNIPPET_BODY_CHARS }
          )
        : null;
    pythonSnippet =
      pythonLiteral !== null
        ? `import requests\n\nres = requests.post(\n    "https://rate.vn${safeSnippetPath}",\n    headers={"Accept": "application/json"},\n    json=${pythonLiteral},\n    timeout=15,\n)\nprint(res.status_code, res.json())`
        : `import requests\n\nres = requests.post(\n    "https://rate.vn${safeSnippetPath}",\n    headers={"Accept": "application/json", "Content-Type": "application/json"},\n    data=${toPythonStringLiteral(rawFallbackBody)}.encode("utf-8"),\n    timeout=15,\n)\nprint(res.status_code, res.json())`;
  }

  return {
    safeSnippetPath,
    curlSnippet,
    fetchSnippet,
    pythonSnippet,
  };
}

const MAX_MATCH_BODY_NODES = 512;

function canonicalizePlaygroundJsonValue(
  value: unknown,
  depth: number,
  budget: { nodes: number; chars: number }
): string | null {
  if (depth > MAX_PLAYGROUND_JSON_DEPTH) return null;
  budget.nodes -= 1;
  if (budget.nodes < 0) return null;
  const consume = (chunk: string): string | null => {
    budget.chars -= chunk.length;
    return budget.chars < 0 ? null : chunk;
  };
  if (value === null || value === undefined) return consume('null');
  if (typeof value === 'boolean') return consume(value ? 'true' : 'false');
  if (typeof value === 'number') {
    return consume(Number.isFinite(value) ? JSON.stringify(value) : 'null');
  }
  if (typeof value === 'string') return consume(JSON.stringify(value));
  if (safeIsArray(value)) {
    let arrLen = 0;
    try {
      arrLen = value.length;
    } catch {
      return null;
    }
    if (arrLen === 0) return consume('[]');
    const items: string[] = [];
    let failed = false;
    forEachOwnArrayEntry(value, MAX_SNIPPET_ARRAY_ITEMS + 1, (item) => {
      if (items.length >= MAX_SNIPPET_ARRAY_ITEMS) {
        failed = true;
        return false;
      }
      const rendered = canonicalizePlaygroundJsonValue(item, depth + 1, budget);
      if (rendered === null) {
        failed = true;
        return false;
      }
      items.push(rendered);
    });
    if (failed) return null;
    return consume(`[${items.join(',')}]`);
  }
  if (isPlainRecord(value)) {
    let keys: string[];
    try {
      keys = Object.keys(value);
    } catch {
      return null;
    }
    if (keys.length === 0) return consume('{}');
    keys.sort();
    const entries: string[] = [];
    for (const key of keys) {
      let ownVal: unknown;
      try {
        if (!Object.hasOwn(value, key)) continue;
        ownVal = value[key];
      } catch {
        return null;
      }
      const rendered = canonicalizePlaygroundJsonValue(
        ownVal,
        depth + 1,
        budget
      );
      if (rendered === null) return null;
      entries.push(`${JSON.stringify(key)}:${rendered}`);
    }
    return consume(`{${entries.join(',')}}`);
  }
  return consume('null');
}

function normalizePlaygroundBodyForMatch(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  const parsed = parseBoundedPlaygroundJson(
    trimmed,
    MAX_PLAYGROUND_REQUEST_BODY_CHARS,
    MAX_PLAYGROUND_JSON_DEPTH
  );
  if (!parsed.ok) return trimmed;
  if (
    !isLosslessBoundedJsonSource(
      trimmed,
      MAX_PLAYGROUND_JSON_DEPTH,
      MAX_PLAYGROUND_REQUEST_BODY_CHARS
    )
  ) {
    return trimmed;
  }
  return (
    canonicalizePlaygroundJsonValue(parsed.value, 0, {
      nodes: MAX_MATCH_BODY_NODES,
      chars: MAX_PLAYGROUND_REQUEST_BODY_CHARS,
    }) ?? trimmed
  );
}

export function findMatchingPlaygroundPreset<
  T extends Pick<ApiPresetEndpoint, 'id' | 'method' | 'path' | 'defaultBody'>,
>(
  presets: readonly T[],
  customMethod: 'GET' | 'POST',
  customPath: string,
  customBody?: string
): T | null {
  if (typeof customPath !== 'string') return null;
  const trimmedPath = customPath.trim();
  const safeMethod = sanitizePlaygroundMethod(customMethod);
  const pathMatches: T[] = [];
  forEachOwnArrayEntry(presets, MAX_PLAYGROUND_PRESETS, (entry) => {
    if (!isPlainRecord(entry)) return;
    const entryMethod = readSafeOwnProp(entry, 'method');
    const entryPath = readSafeOwnProp(entry, 'path');
    if (entryMethod === safeMethod && entryPath === trimmedPath) {
      pathMatches.push(entry as unknown as T);
    }
  });
  if (pathMatches.length === 0) return null;
  if (pathMatches.length === 1) return pathMatches[0]!;
  if (customBody === undefined) return pathMatches[0]!;

  const normalizedTarget = normalizePlaygroundBodyForMatch(customBody);
  for (const candidate of pathMatches) {
    const candidateBody = readSafeOwnProp(candidate, 'defaultBody');
    if (normalizePlaygroundBodyForMatch(candidateBody) === normalizedTarget) {
      return candidate;
    }
  }
  return null;
}

function findPlaygroundPresetById<
  T extends Pick<ApiPresetEndpoint, 'id' | 'method' | 'path'>,
>(presets: readonly T[], rawId: unknown): T | null {
  const safeId = sanitizeInlineText(rawId, 80, true);
  if (!safeId || UNSAFE_OBJECT_KEYS.has(safeId.toLowerCase())) {
    return null;
  }
  let matched: T | null = null;
  forEachOwnArrayEntry(presets, MAX_PLAYGROUND_PRESETS, (entry) => {
    if (!isPlainRecord(entry)) return;
    const entryId = readSafeOwnProp(entry, 'id');
    const entryMethod = readSafeOwnProp(entry, 'method');
    const entryPath = readSafeOwnProp(entry, 'path');
    if (
      entryId === safeId &&
      (entryMethod === 'GET' || entryMethod === 'POST') &&
      typeof entryPath === 'string' &&
      sanitizePlaygroundApiPath(entryPath) !== null
    ) {
      matched = entry as unknown as T;
      return false;
    }
  });
  return matched;
}

export function parsePlaygroundUrlState(
  search: unknown,
  presets: readonly ApiPresetEndpoint[],
  fallback?: PlaygroundUrlFallback
): PlaygroundUrlState | null {
  if (
    typeof search !== 'string' ||
    search.length === 0 ||
    search.length > MAX_PLAYGROUND_SEARCH_LENGTH
  ) {
    return null;
  }

  let params: URLSearchParams;
  try {
    params = new URLSearchParams(search);
  } catch {
    return null;
  }

  const rawPreset = params.get('preset');
  const rawMethod = params.get('method');
  const rawPath = params.get('path');
  const rawLang = params.get('lang');
  const isCustomBody = params.get('body')?.trim().toLowerCase() === 'custom';

  const presetById =
    rawPreset !== null ? findPlaygroundPresetById(presets, rawPreset) : null;

  const trimmedMethod =
    typeof rawMethod === 'string' ? rawMethod.trim().toUpperCase() : '';
  const validMethod: 'GET' | 'POST' | null =
    trimmedMethod === 'GET' || trimmedMethod === 'POST'
      ? sanitizePlaygroundMethod(trimmedMethod)
      : null;

  const validPath =
    rawPath !== null ? sanitizePlaygroundApiPath(rawPath) : null;

  const trimmedLang =
    typeof rawLang === 'string' ? rawLang.trim().toLowerCase() : '';
  const validLang: 'curl' | 'fetch' | 'python' | null =
    trimmedLang === 'curl' ||
    trimmedLang === 'fetch' ||
    trimmedLang === 'python'
      ? sanitizePlaygroundSnippetMode(trimmedLang)
      : null;

  if (!presetById && !validMethod && !validPath && !validLang) {
    return null;
  }

  const fallbackMethod = sanitizePlaygroundMethod(fallback?.method);
  const fallbackPath =
    sanitizePlaygroundApiPath(fallback?.path) ?? DEFAULT_PLAYGROUND_PATH;
  const fallbackBody = sanitizePlaygroundRequestBody(fallback?.body ?? '');
  const fallbackSnippetMode = sanitizePlaygroundSnippetMode(
    fallback?.snippetMode
  );

  let method = presetById ? presetById.method : fallbackMethod;
  let path = presetById
    ? (sanitizePlaygroundApiPath(presetById.path) ?? fallbackPath)
    : fallbackPath;
  let body = presetById
    ? sanitizePlaygroundRequestBody(
        readSafeOwnProp(presetById, 'defaultBody') ?? ''
      )
    : fallbackBody;

  if (validMethod !== null) {
    method = validMethod;
  }
  if (validPath !== null) {
    path = validPath;
  }

  const matchBodyArg = presetById
    ? body
    : isCustomBody
      ? ''
      : fallbackBody
        ? fallbackBody
        : undefined;
  const resolvedPreset =
    isCustomBody && !presetById
      ? null
      : findMatchingPlaygroundPreset(presets, method, path, matchBodyArg);
  if (resolvedPreset) {
    const resolvedBody = readSafeOwnProp(resolvedPreset, 'defaultBody');
    if (
      !presetById ||
      readSafeOwnProp(resolvedPreset, 'id') !==
        readSafeOwnProp(presetById, 'id')
    ) {
      body = sanitizePlaygroundRequestBody(resolvedBody ?? '');
    }
  } else if (validPath !== null || validMethod !== null) {
    if (
      presetById ||
      method === 'GET' ||
      path !== fallbackPath ||
      method !== fallbackMethod
    ) {
      body = '';
    }
  }

  const snippetMode = validLang ?? fallbackSnippetMode;
  const resolvedId = resolvedPreset
    ? sanitizeInlineText(readSafeOwnProp(resolvedPreset, 'id'), 80, true)
    : null;

  return {
    presetId:
      resolvedId && !UNSAFE_OBJECT_KEYS.has(resolvedId.toLowerCase())
        ? resolvedId
        : null,
    method,
    path,
    body,
    snippetMode,
  };
}

function getPlaygroundLocationSearchKey(
  location?: { pathname?: string; search?: string } | null
): string {
  const pathname =
    typeof location?.pathname === 'string' ? location.pathname : '';
  const search = typeof location?.search === 'string' ? location.search : '';
  return `${pathname}\0${search}`;
}

export function buildPlaygroundShareUrl(
  options: BuildPlaygroundShareUrlOptions
): string {
  let url: URL;
  try {
    let candidateBase = '';
    if (typeof options?.baseUrl === 'string') {
      if (options.baseUrl.length <= MAX_PLAYGROUND_BASE_URL_LENGTH) {
        candidateBase = options.baseUrl;
      } else {
        // Preserve a bounded base location (origin + pathname) even when an
        // incoming query string is oversized, without scanning unbounded input.
        const boundedPrefix = options.baseUrl.slice(
          0,
          MAX_PLAYGROUND_BASE_LOCATION_LENGTH
        );
        const queryIdx = boundedPrefix.indexOf('?');
        if (queryIdx > 0) {
          candidateBase = boundedPrefix.slice(0, queryIdx);
        }
      }
    }
    const rawBase =
      candidateBase.trim().length > 0
        ? stripLoneSurrogates(candidateBase)
            .replace(CONTROL_CHARS_RE, '')
            .trim()
        : 'https://rate.vn/developers';
    const parsed = new URL(rawBase, 'https://rate.vn');
    const baseLocationLength =
      parsed.origin.length + parsed.pathname.length + parsed.hash.length;
    if (
      (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
      baseLocationLength > MAX_PLAYGROUND_BASE_LOCATION_LENGTH
    ) {
      url = new URL('https://rate.vn/developers');
    } else {
      parsed.username = '';
      parsed.password = '';
      if (parsed.search.length > MAX_PLAYGROUND_SEARCH_LENGTH) {
        parsed.search = '';
      }
      url = parsed;
    }
  } catch {
    url = new URL('https://rate.vn/developers');
  }

  url.searchParams.delete('preset');
  url.searchParams.delete('method');
  url.searchParams.delete('path');
  url.searchParams.delete('lang');
  url.searchParams.delete('body');

  const safeMethod = sanitizePlaygroundMethod(options?.method);
  const safeSnippetMode = sanitizePlaygroundSnippetMode(options?.snippetMode);
  const safePath = sanitizePlaygroundApiPath(options?.customPath);
  const matchedPreset = safePath
    ? findMatchingPlaygroundPreset(
        options?.presets ?? [],
        safeMethod,
        safePath,
        options?.requestBody
      )
    : null;

  if (matchedPreset) {
    const presetId = sanitizeInlineText(
      readSafeOwnProp(matchedPreset, 'id'),
      80,
      true
    );
    if (presetId && !UNSAFE_OBJECT_KEYS.has(presetId.toLowerCase())) {
      url.searchParams.set('preset', presetId);
    } else if (safePath) {
      url.searchParams.set('method', safeMethod);
      url.searchParams.set('path', safePath);
    }
  } else if (safePath) {
    url.searchParams.set('method', safeMethod);
    url.searchParams.set('path', safePath);
    if (safeMethod === 'POST' && options?.requestBody !== undefined) {
      let pathMatchCount = 0;
      forEachOwnArrayEntry(
        options?.presets ?? [],
        MAX_PLAYGROUND_PRESETS,
        (entry) => {
          if (!isPlainRecord(entry)) return;
          if (
            readSafeOwnProp(entry, 'method') === safeMethod &&
            readSafeOwnProp(entry, 'path') === safePath
          ) {
            pathMatchCount += 1;
            if (pathMatchCount > 1) return false;
          }
        }
      );
      if (pathMatchCount > 1) {
        url.searchParams.set('body', 'custom');
      }
    }
  }

  if (safeSnippetMode !== 'curl') {
    url.searchParams.set('lang', safeSnippetMode);
  }

  if (typeof options?.hash === 'string') {
    const safeHash = sanitizeInlineText(options.hash, 128, true);
    url.hash = safeHash;
  }

  return url.toString();
}

export interface PlaygroundHistoryWindowLike {
  location?: {
    href: string;
    pathname: string;
    search: string;
    hash: string;
  };
  history?: {
    state: unknown;
    replaceState: (
      data: unknown,
      unused: string,
      url?: string | URL | null
    ) => void;
  };
}

export function syncPlaygroundBrowserHistoryUrl(options: {
  win?: PlaygroundHistoryWindowLike | null;
  method: 'GET' | 'POST';
  customPath: string;
  requestBody?: string;
  snippetMode: 'curl' | 'fetch' | 'python';
  presets: readonly Pick<
    ApiPresetEndpoint,
    'id' | 'method' | 'path' | 'defaultBody'
  >[];
  lastLocationKeyRef?: { current: string | null } | null;
}): boolean {
  const target =
    options && 'win' in options
      ? options.win
      : typeof window !== 'undefined'
        ? window
        : null;
  if (!target?.location || !target?.history) return false;
  if (!sanitizePlaygroundApiPath(options.customPath)) return false;

  try {
    const nextFullUrl = buildPlaygroundShareUrl({
      baseUrl: target.location.href,
      method: options.method,
      customPath: options.customPath,
      requestBody: options.requestBody,
      snippetMode: options.snippetMode,
      presets: options.presets,
    });
    const parsedNext = new URL(nextFullUrl);
    if (
      parsedNext.pathname !== target.location.pathname ||
      parsedNext.search.length > MAX_PLAYGROUND_SEARCH_LENGTH
    ) {
      return false;
    }
    const nextRelative = `${parsedNext.pathname}${parsedNext.search}${parsedNext.hash}`;
    const currentRelative = `${target.location.pathname}${target.location.search}${target.location.hash}`;
    if (nextRelative !== currentRelative) {
      target.history.replaceState(target.history.state, '', nextRelative);
      if (options.lastLocationKeyRef) {
        options.lastLocationKeyRef.current = getPlaygroundLocationSearchKey({
          pathname: parsedNext.pathname,
          search: parsedNext.search,
        });
      }
      return true;
    }
    if (options.lastLocationKeyRef) {
      options.lastLocationKeyRef.current = getPlaygroundLocationSearchKey({
        pathname: parsedNext.pathname,
        search: parsedNext.search,
      });
    }
    return false;
  } catch {
    // Ignore History API restrictions in sandboxed browsing contexts.
    return false;
  }
}

export interface PlaygroundPopStateWindowLike {
  location?: {
    pathname?: string;
    search: string;
  };
  addEventListener: (type: 'popstate', listener: () => void) => void;
  removeEventListener: (type: 'popstate', listener: () => void) => void;
}

export function subscribePlaygroundPopState(options: {
  win?: PlaygroundPopStateWindowLike | null;
  presets: readonly ApiPresetEndpoint[];
  fallback?: PlaygroundUrlFallback;
  lastLocationKeyRef?: { current: string | null } | null;
  onApply: (state: PlaygroundUrlState | null, isPopState: boolean) => void;
}): () => void {
  const target =
    options && 'win' in options
      ? options.win
      : typeof window !== 'undefined'
        ? window
        : null;
  if (!target?.location) {
    return () => {};
  }

  const locationTracker = options.lastLocationKeyRef ?? { current: null };

  const dispatchSearch = (isPopState: boolean) => {
    const search =
      typeof target.location?.search === 'string' ? target.location.search : '';
    const parsed = parsePlaygroundUrlState(
      search,
      options.presets,
      options.fallback
    );
    options.onApply(parsed, isPopState);
  };

  locationTracker.current = getPlaygroundLocationSearchKey(target.location);
  dispatchSearch(false);

  const handlePopState = () => {
    const nextLocationKey = getPlaygroundLocationSearchKey(target.location);
    if (locationTracker.current === nextLocationKey) {
      return;
    }
    locationTracker.current = nextLocationKey;
    dispatchSearch(true);
  };
  target.addEventListener('popstate', handlePopState);
  return () => {
    target.removeEventListener('popstate', handlePopState);
  };
}

export async function copyPlaygroundShareLink(options: {
  baseUrl?: unknown;
  method: 'GET' | 'POST';
  customPath: string;
  requestBody?: string;
  snippetMode: 'curl' | 'fetch' | 'python';
  presets: readonly Pick<
    ApiPresetEndpoint,
    'id' | 'method' | 'path' | 'defaultBody'
  >[];
  clipboard?: { writeText?: (value: string) => Promise<void> } | null;
}): Promise<{ ok: boolean; url: string }> {
  const url = buildPlaygroundShareUrl({
    baseUrl: options.baseUrl,
    method: options.method,
    customPath: options.customPath,
    requestBody: options.requestBody,
    snippetMode: options.snippetMode,
    presets: options.presets,
    hash: '#playground',
  });
  const ok = await copyPlaygroundTextSafe(url, options.clipboard);
  return { ok, url };
}

export function resolvePlaygroundDownloadSlug(
  matchedPreset: Pick<ApiPresetEndpoint, 'id'> | null | undefined,
  safeSnippetPath: string
): string {
  const presetId = readSafeOwnProp(matchedPreset, 'id');
  if (typeof presetId === 'string' && presetId.length > 0) {
    return sanitizePlaygroundDownloadId(presetId);
  }
  const safePath = typeof safeSnippetPath === 'string' ? safeSnippetPath : '';
  const stripped = safePath.replace(/^\/api\/(?:v1\/rate\/)?/i, '');
  return sanitizePlaygroundDownloadId(stripped);
}

export function createInitialPlaygroundResponseState(
  presets: readonly Pick<
    ApiPresetEndpoint,
    'id' | 'method' | 'path' | 'defaultBody'
  >[],
  initialMethod: 'GET' | 'POST',
  initialPath: string,
  initialBody?: string
): PlaygroundAcceptedResponseState {
  const safeMethod = sanitizePlaygroundMethod(initialMethod);
  const safePathInput =
    typeof initialPath === 'string' ? initialPath : DEFAULT_PLAYGROUND_PATH;
  const safeInitialPath =
    sanitizePlaygroundApiPath(safePathInput) ?? '/api/v1/rate/products';
  const initialPreset = findMatchingPlaygroundPreset(
    presets,
    safeMethod,
    safePathInput,
    initialBody
  );
  return {
    statusCode: null,
    latencyMs: null,
    responseJson: null,
    responseDownloadSlug: resolvePlaygroundDownloadSlug(
      initialPreset,
      safeInitialPath
    ),
    outcomeType: null,
  };
}

export function selectPresetPlaygroundResponseState(
  preset: Pick<ApiPresetEndpoint, 'id'>
): PlaygroundAcceptedResponseState {
  const presetId = readSafeOwnProp(preset, 'id');
  return {
    statusCode: null,
    latencyMs: null,
    responseJson: null,
    responseDownloadSlug: sanitizePlaygroundDownloadId(presetId),
    outcomeType: null,
  };
}

export function acceptExecutedPlaygroundResponseState(
  presets: readonly Pick<
    ApiPresetEndpoint,
    'id' | 'method' | 'path' | 'defaultBody'
  >[],
  executedMethod: 'GET' | 'POST',
  executedPath: string,
  outcome: PlaygroundRequestResult,
  executedBody?: string
): PlaygroundAcceptedResponseState {
  const safeMethod = sanitizePlaygroundMethod(executedMethod);
  const targetPath = sanitizePlaygroundApiPath(executedPath);
  const matched = targetPath
    ? findMatchingPlaygroundPreset(
        presets,
        safeMethod,
        executedPath,
        executedBody
      )
    : null;
  const rawStatus = readSafeOwnProp(outcome, 'statusCode');
  const rawLatency = readSafeOwnProp(outcome, 'latencyMs');
  const rawJson = readSafeOwnProp(outcome, 'responseJson');
  const rawMediaType = readSafeOwnProp(outcome, 'responseMediaType');
  const rawOutcomeType = readSafeOwnProp(outcome, 'outcomeType');
  return {
    statusCode: sanitizePlaygroundStatusCode(rawStatus, 500),
    latencyMs:
      rawLatency === null || rawLatency === undefined
        ? null
        : sanitizePlaygroundLatencyMs(rawLatency),
    responseJson: typeof rawJson === 'string' ? rawJson : '',
    responseDownloadSlug: targetPath
      ? resolvePlaygroundDownloadSlug(matched, targetPath)
      : 'endpoint',
    responseMediaType:
      rawMediaType === 'text/markdown' || rawMediaType === 'application/json'
        ? rawMediaType
        : null,
    outcomeType:
      sanitizePlaygroundOutcomeType(rawOutcomeType) ?? 'http_response',
  };
}

export function formatPlaygroundResponsePayload(
  rawText: string,
  status: number,
  contentType?: string | null
): string {
  const safeStatus = sanitizePlaygroundStatusCode(status, 500);
  const safeText = typeof rawText === 'string' ? rawText : '';
  if (!safeText.trim()) {
    return JSON.stringify({ status: safeStatus, body: null }, null, 2);
  }
  const mediaType =
    typeof contentType === 'string'
      ? (contentType.split(';')[0]?.trim().toLowerCase() ?? '')
      : '';
  if (mediaType === 'text/markdown') {
    return safeText.length > MAX_NON_JSON_BODY_CHARS
      ? `${sliceUtf16Safe(safeText, MAX_NON_JSON_BODY_CHARS)}\n...`
      : safeText;
  }
  try {
    const parsed: unknown = JSON.parse(safeText);
    const pretty = JSON.stringify(parsed, null, 2);
    return pretty.length > MAX_JSON_RESPONSE_CHARS
      ? `${sliceUtf16Safe(pretty, MAX_JSON_RESPONSE_CHARS)}\n... (truncated)`
      : pretty;
  } catch {
    const boundedBody =
      safeText.length > MAX_NON_JSON_BODY_CHARS
        ? `${sliceUtf16Safe(safeText, MAX_NON_JSON_BODY_CHARS)}...`
        : safeText;
    return JSON.stringify({ status: safeStatus, body: boundedBody }, null, 2);
  }
}

function noopPlayground(): void {}

function resolvePlaygroundTimeoutMs(timeoutMs: unknown): number {
  if (
    typeof timeoutMs === 'number' &&
    Number.isFinite(timeoutMs) &&
    timeoutMs > 0
  ) {
    return Math.max(
      1,
      Math.min(Math.floor(timeoutMs), MAX_PLAYGROUND_REQUEST_TIMEOUT_MS)
    );
  }
  return DEFAULT_PLAYGROUND_REQUEST_TIMEOUT_MS;
}

function stripTrailingIncompleteUtf8(bytes: Uint8Array): Uint8Array {
  const len = bytes.byteLength;
  if (len === 0) return bytes;
  const last = bytes[len - 1]!;
  if (last < 0x80) return bytes;

  let leadIdx = len - 1;
  let continuations = 0;
  while (
    leadIdx > 0 &&
    continuations < 3 &&
    (bytes[leadIdx]! & 0xc0) === 0x80
  ) {
    leadIdx -= 1;
    continuations += 1;
  }

  const lead = bytes[leadIdx]!;
  let expectedLen = 1;
  if (lead >= 0xc2 && lead <= 0xdf) {
    expectedLen = 2;
  } else if (lead >= 0xe0 && lead <= 0xef) {
    expectedLen = 3;
  } else if (lead >= 0xf0 && lead <= 0xf4) {
    expectedLen = 4;
  } else {
    return bytes;
  }

  const available = len - leadIdx;
  if (available < expectedLen) {
    return bytes.subarray(0, leadIdx);
  }
  return bytes;
}

function readSafeHeaderValue(res: Response, headerName: string): string | null {
  try {
    const val = res.headers?.get?.(headerName);
    return typeof val === 'string' ? val : null;
  } catch {
    return null;
  }
}

async function racePlaygroundFetchWithSignal(
  fetchPromise: Promise<Response>,
  signal: AbortSignal
): Promise<
  | { readonly aborted: true }
  | { readonly aborted: false; readonly response: Response }
> {
  let settledAsAborted = false;
  let resolvedRes: Response | undefined;
  let hasResolvedRes = false;
  let cancelledRes = false;
  const cancelOnce = (res: Response | undefined): void => {
    if (cancelledRes || res === undefined) return;
    cancelledRes = true;
    cancelUnreadResponseBody(res);
  };

  fetchPromise.then((lateRes) => {
    resolvedRes = lateRes;
    hasResolvedRes = true;
    if (settledAsAborted || signal.aborted) {
      cancelOnce(lateRes);
    }
  }, noopPlayground);

  if (signal.aborted) {
    settledAsAborted = true;
    if (hasResolvedRes) cancelOnce(resolvedRes);
    return { aborted: true };
  }

  let onAbort: (() => void) | null = null;
  const abortPromise = new Promise<typeof ABORTED_PLAYGROUND_OP>((resolve) => {
    if (signal.aborted) {
      resolve(ABORTED_PLAYGROUND_OP);
      return;
    }
    onAbort = () => {
      settledAsAborted = true;
      if (hasResolvedRes) cancelOnce(resolvedRes);
      resolve(ABORTED_PLAYGROUND_OP);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

  try {
    const raced = await Promise.race([fetchPromise, abortPromise]);
    if (raced === ABORTED_PLAYGROUND_OP || signal.aborted) {
      settledAsAborted = true;
      if (raced !== ABORTED_PLAYGROUND_OP) {
        cancelOnce(raced);
      } else if (hasResolvedRes) {
        cancelOnce(resolvedRes);
      }
      return { aborted: true };
    }
    return { aborted: false, response: raced };
  } finally {
    if (onAbort) {
      try {
        signal.removeEventListener('abort', onAbort);
      } catch {
        // Ignore listener cleanup errors.
      }
    }
  }
}

async function readBoundedResponseText(
  res: Response,
  maxBytes: number,
  signal?: AbortSignal
): Promise<{ text: string; oversized: boolean; aborted: boolean }> {
  if (signal?.aborted) {
    cancelUnreadResponseBody(res);
    return { text: '', oversized: false, aborted: true };
  }

  let body: ReadableStream<Uint8Array> | null | undefined;
  try {
    body = res.body;
  } catch {
    cancelUnreadResponseBody(res);
    throw new Error('Unreadable response body stream.');
  }

  let getReaderFn: unknown;
  if (body != null) {
    try {
      getReaderFn = body.getReader;
    } catch {
      cancelUnreadResponseBody(res);
      throw new Error('Unreadable response body stream.');
    }
  }

  if (body != null && typeof getReaderFn === 'function') {
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    try {
      reader = (
        getReaderFn as (
          this: ReadableStream<Uint8Array>
        ) => ReadableStreamDefaultReader<Uint8Array>
      ).call(body);
      if (!reader || typeof reader.read !== 'function') {
        cancelStreamReaderBestEffort(reader);
        releaseStreamReaderLockBestEffort(reader);
        cancelUnreadResponseBody(res);
        throw new Error('Invalid response stream reader.');
      }
    } catch (err) {
      cancelStreamReaderBestEffort(reader);
      releaseStreamReaderLockBestEffort(reader);
      cancelUnreadResponseBody(res);
      if (signal?.aborted) {
        return { text: '', oversized: false, aborted: true };
      }
      throw err;
    }

    let cancelled = false;
    const cancelOnce = (): void => {
      if (cancelled) return;
      cancelled = true;
      cancelStreamReaderBestEffort(reader);
    };

    let onAbort: (() => void) | null = null;
    const abortPromise: Promise<typeof ABORTED_PLAYGROUND_OP> | null = signal
      ? new Promise<typeof ABORTED_PLAYGROUND_OP>((resolve) => {
          if (signal.aborted) {
            resolve(ABORTED_PLAYGROUND_OP);
            return;
          }
          onAbort = () => {
            cancelOnce();
            resolve(ABORTED_PLAYGROUND_OP);
          };
          signal.addEventListener('abort', onAbort, { once: true });
        })
      : null;

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let oversized = false;
    try {
      while (true) {
        if (signal?.aborted) {
          cancelOnce();
          return { text: '', oversized: false, aborted: true };
        }
        const readPromise = Promise.resolve(reader.read());
        if (abortPromise) {
          readPromise.then(noopPlayground, noopPlayground);
        }
        const raced = abortPromise
          ? await Promise.race([readPromise, abortPromise])
          : await readPromise;
        if (raced === ABORTED_PLAYGROUND_OP || signal?.aborted) {
          cancelOnce();
          return { text: '', oversized: false, aborted: true };
        }
        if (typeof raced !== 'object' || raced === null) {
          cancelOnce();
          throw new Error('Malformed stream read result.');
        }
        if (raced.done === true) break;
        const value: unknown = raced.value;
        if (!(value instanceof Uint8Array)) {
          cancelOnce();
          throw new Error('Unexpected non-Uint8Array stream chunk.');
        }
        const chunkLen = value.byteLength;
        if (
          typeof chunkLen !== 'number' ||
          !Number.isSafeInteger(chunkLen) ||
          chunkLen < 0
        ) {
          cancelOnce();
          throw new Error('Invalid stream chunk byte length.');
        }
        if (chunkLen === 0) continue;
        const remaining = maxBytes - totalBytes;
        if (chunkLen > remaining) {
          if (remaining > 0) {
            chunks.push(value.slice(0, remaining));
            totalBytes += remaining;
          }
          oversized = true;
          cancelOnce();
          break;
        }
        chunks.push(value.slice());
        totalBytes += chunkLen;
      }

      if (signal?.aborted) {
        cancelOnce();
        return { text: '', oversized: false, aborted: true };
      }

      const combined = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const decodeSlice = oversized
        ? stripTrailingIncompleteUtf8(combined)
        : combined;
      const decoded = new TextDecoder('utf-8', { fatal: false }).decode(
        decodeSlice
      );
      return { text: decoded, oversized, aborted: false };
    } catch (err) {
      cancelOnce();
      if (signal?.aborted) {
        return { text: '', oversized: false, aborted: true };
      }
      throw err;
    } finally {
      if (signal && onAbort) {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {
          // Ignore listener cleanup errors.
        }
      }
      releaseStreamReaderLockBestEffort(reader);
    }
  }

  let textFn: unknown;
  try {
    textFn = res.text;
  } catch {
    cancelUnreadResponseBody(res);
    throw new Error('Unreadable response text method.');
  }
  if (typeof textFn !== 'function') {
    cancelUnreadResponseBody(res);
    throw new Error('Response does not provide text().');
  }

  let onAbortText: (() => void) | null = null;
  const abortTextPromise: Promise<typeof ABORTED_PLAYGROUND_OP> | null = signal
    ? new Promise<typeof ABORTED_PLAYGROUND_OP>((resolve) => {
        if (signal.aborted) {
          resolve(ABORTED_PLAYGROUND_OP);
          return;
        }
        onAbortText = () => {
          resolve(ABORTED_PLAYGROUND_OP);
        };
        signal.addEventListener('abort', onAbortText, { once: true });
      })
    : null;

  let rawText: string;
  try {
    const textPromise = Promise.resolve(
      (textFn as (this: Response) => Promise<unknown>).call(res)
    );
    if (abortTextPromise) {
      textPromise.then(noopPlayground, noopPlayground);
    }
    const raced = abortTextPromise
      ? await Promise.race([textPromise, abortTextPromise])
      : await textPromise;
    if (raced === ABORTED_PLAYGROUND_OP || signal?.aborted) {
      cancelUnreadResponseBody(res);
      return { text: '', oversized: false, aborted: true };
    }
    if (typeof raced !== 'string') {
      cancelUnreadResponseBody(res);
      throw new Error('Response text() returned non-string.');
    }
    rawText = raced;
  } catch (err) {
    if (signal?.aborted) {
      cancelUnreadResponseBody(res);
      return { text: '', oversized: false, aborted: true };
    }
    throw err;
  } finally {
    if (signal && onAbortText) {
      try {
        signal.removeEventListener('abort', onAbortText);
      } catch {
        // Ignore listener cleanup errors.
      }
    }
  }

  // Every UTF-16 code unit encodes to at least 1 UTF-8 byte, so bounding the
  // candidate to maxBytes UTF-16 code units avoids allocating oversized buffers
  // while preserving exact UTF-8 byte cap enforcement via TextEncoder.
  const candidate =
    rawText.length > maxBytes ? sliceUtf16Safe(rawText, maxBytes) : rawText;
  const encoded = new TextEncoder().encode(candidate);
  if (rawText.length > maxBytes || encoded.byteLength > maxBytes) {
    const boundedBytes =
      encoded.byteLength > maxBytes
        ? stripTrailingIncompleteUtf8(encoded.subarray(0, maxBytes))
        : encoded;
    return {
      text: new TextDecoder('utf-8', { fatal: false }).decode(boundedBytes),
      oversized: true,
      aborted: false,
    };
  }
  return { text: rawText, oversized: false, aborted: false };
}

const ABORTED_PLAYGROUND_RESULT: PlaygroundRequestResult = {
  statusCode: 0,
  latencyMs: null,
  responseJson: '',
  aborted: true,
};

export async function executePlaygroundRequest(options: {
  method: 'GET' | 'POST';
  customPath: string;
  requestBody: string;
  invalidPathMessage: string;
  connectErrorMessage: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  now?: () => number;
  maxResponseBytes?: number;
  timeoutMs?: number;
}): Promise<PlaygroundRequestResult> {
  const {
    method,
    customPath,
    requestBody,
    invalidPathMessage,
    connectErrorMessage,
    signal: callerSignal,
    fetchImpl = fetch,
    now = () => performance.now(),
    maxResponseBytes = MAX_PLAYGROUND_RESPONSE_BYTES,
    timeoutMs,
  } = options;

  const safeMethod = sanitizePlaygroundMethod(method);
  const safeBody = typeof requestBody === 'string' ? requestBody : '';
  const targetPath = sanitizePlaygroundApiPath(customPath);
  if (!targetPath) {
    return {
      statusCode: 400,
      latencyMs: null,
      responseJson: JSON.stringify({ error: invalidPathMessage }, null, 2),
      outcomeType: 'validation_error',
    };
  }

  if (callerSignal?.aborted) {
    return ABORTED_PLAYGROUND_RESULT;
  }

  const maxBytes =
    typeof maxResponseBytes === 'number' &&
    Number.isFinite(maxResponseBytes) &&
    maxResponseBytes > 0
      ? Math.floor(maxResponseBytes)
      : MAX_PLAYGROUND_RESPONSE_BYTES;
  const resolvedTimeoutMs = resolvePlaygroundTimeoutMs(timeoutMs);

  const requestController = new AbortController();
  const signal = requestController.signal;
  let timedOut = false;
  let callerAborted = false;

  const onCallerAbort = () => {
    callerAborted = true;
    try {
      requestController.abort();
    } catch {
      // Ignore abort errors on linked controller.
    }
  };

  if (callerSignal) {
    try {
      if (callerSignal.aborted) {
        return ABORTED_PLAYGROUND_RESULT;
      }
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    } catch {
      // Ignore hostile AbortSignal listener errors.
    }
  }

  const timeoutId = setTimeout(() => {
    if (callerAborted || callerSignal?.aborted) return;
    timedOut = true;
    try {
      requestController.abort();
    } catch {
      // Ignore abort errors on timeout.
    }
  }, resolvedTimeoutMs);

  const buildNetworkError = (details: string): PlaygroundRequestResult => ({
    statusCode: 500,
    latencyMs: null,
    responseJson: JSON.stringify(
      {
        error: connectErrorMessage,
        details,
      },
      null,
      2
    ),
    outcomeType: 'network_error',
  });

  try {
    const start = now();
    const acceptHeader =
      safeMethod === 'GET' && isMarkdownPlaygroundPath(targetPath)
        ? 'text/markdown'
        : 'application/json';
    const fetchInit: RequestInit = {
      method: safeMethod,
      redirect: 'error',
      headers: {
        Accept: acceptHeader,
        ...(safeMethod === 'POST'
          ? { 'Content-Type': 'application/json' }
          : {}),
      },
      ...(safeMethod === 'POST' && safeBody.trim() ? { body: safeBody } : {}),
      ...(signal ? { signal } : {}),
    };

    const fetchPromise = Promise.resolve(fetchImpl(targetPath, fetchInit));
    const fetchOutcome = await racePlaygroundFetchWithSignal(
      fetchPromise,
      signal
    );
    if (fetchOutcome.aborted || signal.aborted) {
      if (!fetchOutcome.aborted) {
        cancelUnreadResponseBody(fetchOutcome.response);
      }
      if (callerAborted || callerSignal?.aborted) {
        return ABORTED_PLAYGROUND_RESULT;
      }
      if (timedOut) {
        return buildNetworkError(
          `Request timed out after ${resolvedTimeoutMs} ms.`
        );
      }
      return buildNetworkError('Request was aborted.');
    }

    const res = fetchOutcome.response;
    if (res === null || typeof res !== 'object') {
      throw new Error('Invalid response object.');
    }

    let rawStatus: unknown;
    try {
      rawStatus = res.status;
    } catch {
      cancelUnreadResponseBody(res);
      throw new Error('Unreadable HTTP response status.');
    }

    if (
      typeof rawStatus !== 'number' ||
      !Number.isInteger(rawStatus) ||
      rawStatus < 100 ||
      rawStatus >= 600
    ) {
      cancelUnreadResponseBody(res);
      throw new Error('Invalid HTTP response status.');
    }
    const statusCode = normalizeZero(rawStatus);
    const contentType = readSafeHeaderValue(res, 'content-type');

    if (callerAborted || callerSignal?.aborted) {
      cancelUnreadResponseBody(res);
      return ABORTED_PLAYGROUND_RESULT;
    }

    // Handle bodyless 204/205/304 responses ahead of declared Content-Length
    // checks because 304 Not Modified can advertise the full entity size.
    if (statusCode === 204 || statusCode === 205 || statusCode === 304) {
      cancelUnreadResponseBody(res);
      const elapsed = sanitizePlaygroundLatencyMs(now() - start);
      return {
        statusCode,
        latencyMs: elapsed,
        responseJson: formatPlaygroundResponsePayload(
          '',
          statusCode,
          contentType
        ),
        outcomeType: 'http_response',
      };
    }

    const contentLengthHeader = readSafeHeaderValue(res, 'content-length');
    const declaredLength = parseSafeDecimalNumber(contentLengthHeader);

    if (declaredLength !== null && declaredLength > maxBytes) {
      cancelUnreadResponseBody(res);
      const elapsed = sanitizePlaygroundLatencyMs(now() - start);
      return {
        statusCode,
        latencyMs: elapsed,
        responseJson: JSON.stringify(
          {
            status: statusCode,
            truncated: true,
            error: 'Response body exceeded maximum allowed size.',
          },
          null,
          2
        ),
        outcomeType: 'http_response',
      };
    }

    const readResult = await readBoundedResponseText(res, maxBytes, signal);
    if (readResult.aborted || signal.aborted) {
      cancelUnreadResponseBody(res);
      if (callerAborted || callerSignal?.aborted) {
        return ABORTED_PLAYGROUND_RESULT;
      }
      if (timedOut) {
        return buildNetworkError(
          `Request timed out after ${resolvedTimeoutMs} ms.`
        );
      }
      return buildNetworkError('Request was aborted.');
    }

    const elapsed = sanitizePlaygroundLatencyMs(now() - start);
    if (readResult.oversized) {
      cancelUnreadResponseBody(res);
      const boundedBody =
        readResult.text.length > MAX_NON_JSON_BODY_CHARS
          ? `${sliceUtf16Safe(readResult.text, MAX_NON_JSON_BODY_CHARS)}...`
          : readResult.text;
      return {
        statusCode,
        latencyMs: elapsed,
        responseJson: JSON.stringify(
          {
            status: statusCode,
            truncated: true,
            error: 'Response body exceeded maximum allowed size.',
            body: boundedBody,
          },
          null,
          2
        ),
        outcomeType: 'http_response',
      };
    }

    const parsedMediaType =
      typeof contentType === 'string'
        ? (contentType.split(';')[0]?.trim().toLowerCase() ?? '')
        : '';
    return {
      statusCode,
      latencyMs: elapsed,
      responseJson: formatPlaygroundResponsePayload(
        readResult.text,
        statusCode,
        contentType
      ),
      responseMediaType:
        parsedMediaType === 'text/markdown' && readResult.text.trim().length > 0
          ? 'text/markdown'
          : 'application/json',
      outcomeType: 'http_response',
    };
  } catch (err) {
    if (callerAborted || callerSignal?.aborted) {
      return ABORTED_PLAYGROUND_RESULT;
    }
    if (timedOut) {
      return buildNetworkError(
        `Request timed out after ${resolvedTimeoutMs} ms.`
      );
    }
    let details: string;
    try {
      details = err instanceof Error ? err.message : String(err);
    } catch {
      details = 'Unknown error';
    }
    return buildNetworkError(details);
  } finally {
    clearTimeout(timeoutId);
    if (callerSignal) {
      try {
        callerSignal.removeEventListener('abort', onCallerAbort);
      } catch {
        // Ignore listener cleanup errors.
      }
    }
  }
}

export async function runControlledPlaygroundRequest(options: {
  method: 'GET' | 'POST';
  customPath: string;
  requestBody: string;
  invalidPathMessage: string;
  connectErrorMessage: string;
  presets: readonly Pick<ApiPresetEndpoint, 'id' | 'method' | 'path'>[];
  requestSeqRef: { current: number };
  requestAbortRef: { current: AbortController | null };
  mountedRef?: { current: boolean };
  setIsLoading: (loading: boolean) => void;
  setAcceptedResponse: (state: PlaygroundAcceptedResponseState) => void;
  fetchImpl?: typeof fetch;
  now?: () => number;
  maxResponseBytes?: number;
  timeoutMs?: number;
}): Promise<void> {
  const {
    method,
    customPath,
    requestBody,
    invalidPathMessage,
    connectErrorMessage,
    presets,
    requestSeqRef,
    requestAbortRef,
    mountedRef,
    setIsLoading,
    setAcceptedResponse,
    fetchImpl,
    now,
    maxResponseBytes,
    timeoutMs,
  } = options;

  const isMounted = () => !mountedRef || mountedRef.current;

  if (!sanitizePlaygroundApiPath(customPath)) {
    requestSeqRef.current += 1;
    requestAbortRef.current?.abort();
    requestAbortRef.current = null;
    if (!isMounted()) return;
    setIsLoading(false);
    setAcceptedResponse(
      acceptExecutedPlaygroundResponseState(
        presets,
        method,
        customPath,
        {
          statusCode: 400,
          latencyMs: null,
          responseJson: JSON.stringify({ error: invalidPathMessage }, null, 2),
          outcomeType: 'validation_error',
        },
        requestBody
      )
    );
    return;
  }

  requestAbortRef.current?.abort();
  const controller = new AbortController();
  requestAbortRef.current = controller;
  const seq = ++requestSeqRef.current;
  if (isMounted()) {
    setIsLoading(true);
  }
  try {
    const outcome = await executePlaygroundRequest({
      method,
      customPath,
      requestBody,
      invalidPathMessage,
      connectErrorMessage,
      signal: controller.signal,
      fetchImpl,
      now,
      maxResponseBytes,
      timeoutMs,
    });
    if (
      !isMounted() ||
      outcome.aborted ||
      controller.signal.aborted ||
      requestSeqRef.current !== seq
    ) {
      return;
    }
    setAcceptedResponse(
      acceptExecutedPlaygroundResponseState(
        presets,
        method,
        customPath,
        outcome,
        requestBody
      )
    );
  } catch (err) {
    if (
      !isMounted() ||
      controller.signal.aborted ||
      requestSeqRef.current !== seq
    ) {
      return;
    }
    throw err;
  } finally {
    if (requestAbortRef.current === controller) {
      requestAbortRef.current = null;
    }
    if (
      isMounted() &&
      !controller.signal.aborted &&
      requestSeqRef.current === seq
    ) {
      setIsLoading(false);
    }
  }
}

export interface PlaygroundAnnouncementPendingHandle {
  cancel: () => void;
}

export interface PlaygroundAnnouncementState {
  lastMessage: string;
  pendingRepopulate: PlaygroundAnnouncementPendingHandle | null;
  generation: number;
}

export interface PlaygroundAnnouncementOptions {
  stateRef?: { current: PlaygroundAnnouncementState };
  scheduleNextFrame?: (cb: () => void) => PlaygroundAnnouncementPendingHandle;
}

export function createPlaygroundAnnouncementState(): PlaygroundAnnouncementState {
  return {
    lastMessage: '',
    pendingRepopulate: null,
    generation: 0,
  };
}

const announcementStateByTimer = new WeakMap<
  { current: ReturnType<typeof setTimeout> | null },
  PlaygroundAnnouncementState
>();

function getOrCreateAnnouncementState(timerRef: {
  current: ReturnType<typeof setTimeout> | null;
}): PlaygroundAnnouncementState {
  let state = announcementStateByTimer.get(timerRef);
  if (!state) {
    state = createPlaygroundAnnouncementState();
    announcementStateByTimer.set(timerRef, state);
  }
  return state;
}

export function clearPlaygroundAnnouncementPending(
  stateRef?: { current: PlaygroundAnnouncementState } | null
): void {
  if (!stateRef) return;
  stateRef.current.generation += 1;
  if (stateRef.current.pendingRepopulate !== null) {
    stateRef.current.pendingRepopulate.cancel();
    stateRef.current.pendingRepopulate = null;
  }
  stateRef.current.lastMessage = '';
}

function scheduleCommittedRepopulate(
  cb: () => void
): PlaygroundAnnouncementPendingHandle {
  if (
    typeof requestAnimationFrame === 'function' &&
    typeof cancelAnimationFrame === 'function'
  ) {
    let outerId: number | null = null;
    let innerId: number | null = null;
    let canceled = false;
    outerId = requestAnimationFrame(() => {
      outerId = null;
      if (canceled) return;
      innerId = requestAnimationFrame(() => {
        innerId = null;
        if (canceled) return;
        cb();
      });
    });
    return {
      cancel: () => {
        canceled = true;
        if (outerId !== null) {
          cancelAnimationFrame(outerId);
          outerId = null;
        }
        if (innerId !== null) {
          cancelAnimationFrame(innerId);
          innerId = null;
        }
      },
    };
  }
  const timeoutId = setTimeout(cb, 0);
  return {
    cancel: () => {
      clearTimeout(timeoutId);
    },
  };
}

export function clearPlaygroundTimer(timerRef: {
  current: ReturnType<typeof setTimeout> | null;
}): void {
  if (timerRef.current !== null) {
    clearTimeout(timerRef.current);
    timerRef.current = null;
  }
  const state = announcementStateByTimer.get(timerRef);
  if (state) {
    state.generation += 1;
    if (state.pendingRepopulate !== null) {
      state.pendingRepopulate.cancel();
      state.pendingRepopulate = null;
    }
    state.lastMessage = '';
  }
}

export function schedulePlaygroundFeedbackReset(
  timerRef: { current: ReturnType<typeof setTimeout> | null },
  setFlag: (value: boolean) => void,
  delayMs: number,
  mountedRef?: { current: boolean }
): void {
  clearPlaygroundTimer(timerRef);
  if (mountedRef && !mountedRef.current) return;
  setFlag(true);
  const safeDelay =
    typeof delayMs === 'number' && Number.isFinite(delayMs) && delayMs >= 0
      ? Math.min(Math.floor(delayMs), 60_000)
      : 2_000;
  timerRef.current = setTimeout(() => {
    timerRef.current = null;
    if (!mountedRef || mountedRef.current) {
      setFlag(false);
    }
  }, safeDelay);
}

export function formatPlaygroundResponseAnnouncement(options: {
  statusCode: number | null;
  latencyMs: number | null;
  locale: string;
  responseTitle: string;
  outcomeType?: PlaygroundOutcomeType | null;
  invalidPathMessage?: string;
  connectErrorMessage?: string;
}): string {
  const safeOutcome = sanitizePlaygroundOutcomeType(options.outcomeType);
  if (safeOutcome === 'validation_error') {
    return sanitizeInlineText(options.invalidPathMessage, 240, true);
  }
  if (safeOutcome === 'network_error') {
    return sanitizeInlineText(options.connectErrorMessage, 240, true);
  }
  if (options.statusCode === null) return '';
  const safeStatus = sanitizePlaygroundStatusCode(options.statusCode);
  const safeLatency = sanitizePlaygroundLatencyMs(options.latencyMs);
  const prefix = sanitizeInlineText(options.responseTitle, 120, true);
  const statusText =
    safeLatency !== null
      ? `HTTP ${safeStatus} (${formatNumber(safeLatency, options.locale)} ms)`
      : `HTTP ${safeStatus}`;
  return prefix ? `${prefix}: ${statusText}` : statusText;
}

export function schedulePlaygroundAnnouncement(
  timerRef: { current: ReturnType<typeof setTimeout> | null },
  setAnnouncement: (message: string) => void,
  message: string,
  delayMs: number,
  mountedRef?: { current: boolean },
  options?: PlaygroundAnnouncementOptions
): void {
  const state = options?.stateRef
    ? options.stateRef.current
    : getOrCreateAnnouncementState(timerRef);

  const previousMessage = state.lastMessage;
  const hadPendingRepopulate = state.pendingRepopulate !== null;

  clearPlaygroundTimer(timerRef);
  if (state.pendingRepopulate !== null) {
    state.pendingRepopulate.cancel();
    state.pendingRepopulate = null;
  }
  const token = ++state.generation;

  if (mountedRef && !mountedRef.current) {
    state.lastMessage = '';
    return;
  }

  const safeMessage = sanitizeInlineText(message, 240, true);
  if (!safeMessage) {
    state.lastMessage = '';
    setAnnouncement('');
    return;
  }

  const safeDelay =
    typeof delayMs === 'number' && Number.isFinite(delayMs) && delayMs >= 0
      ? Math.min(Math.floor(delayMs), 60_000)
      : 4_000;

  const armResetTimer = () => {
    timerRef.current = setTimeout(() => {
      if (state.generation !== token) return;
      timerRef.current = null;
      state.lastMessage = '';
      if (!mountedRef || mountedRef.current) {
        setAnnouncement('');
      }
    }, safeDelay);
  };

  if (previousMessage === safeMessage || hadPendingRepopulate) {
    // Clear first in this committed update, then repopulate on a subsequent
    // frame/tick so assistive technologies re-announce identical repeated actions.
    state.lastMessage = previousMessage;
    setAnnouncement('');
    const scheduleNext =
      options?.scheduleNextFrame ?? scheduleCommittedRepopulate;
    let completed = false;
    const handle = scheduleNext(() => {
      completed = true;
      if (state.generation !== token) return;
      state.pendingRepopulate = null;
      if (mountedRef && !mountedRef.current) {
        state.lastMessage = '';
        return;
      }
      state.lastMessage = safeMessage;
      setAnnouncement(safeMessage);
      armResetTimer();
    });
    if (!completed && state.generation === token) {
      state.pendingRepopulate = handle;
    }
    return;
  }

  state.lastMessage = safeMessage;
  setAnnouncement(safeMessage);
  armResetTimer();
}

export async function copyPlaygroundTextSafe(
  text: unknown,
  clipboard?: { writeText?: (value: string) => Promise<void> } | null
): Promise<boolean> {
  if (typeof text !== 'string') return false;
  const target =
    clipboard !== undefined
      ? clipboard
      : typeof navigator !== 'undefined'
        ? navigator.clipboard
        : null;
  if (!target || typeof target.writeText !== 'function') {
    return false;
  }
  try {
    await target.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function advanceDisplayedResponseIdentity(options: {
  displayedResponseIdRef: { current: number };
  copiedResponseTimerRef: { current: ReturnType<typeof setTimeout> | null };
  setCopiedResponse: (copied: boolean) => void;
}): number {
  const { displayedResponseIdRef, copiedResponseTimerRef, setCopiedResponse } =
    options;
  const nextResponseId = displayedResponseIdRef.current + 1;
  displayedResponseIdRef.current = nextResponseId;
  clearPlaygroundTimer(copiedResponseTimerRef);
  setCopiedResponse(false);
  return nextResponseId;
}

export function applyPlaygroundResponseCopyFeedback(options: {
  ok: boolean;
  copyResponseId: number;
  displayedResponseIdRef: { current: number };
  mountedRef: { current: boolean };
  copiedResponseTimerRef: { current: ReturnType<typeof setTimeout> | null };
  setCopiedResponse: (copied: boolean) => void;
  liveAnnouncementTimerRef: { current: ReturnType<typeof setTimeout> | null };
  liveAnnouncementStateRef: { current: PlaygroundAnnouncementState };
  setLiveAnnouncement: (message: string) => void;
  announcement: string;
  feedbackDurationMs?: number;
}): boolean {
  const {
    ok,
    copyResponseId,
    displayedResponseIdRef,
    mountedRef,
    copiedResponseTimerRef,
    setCopiedResponse,
    liveAnnouncementTimerRef,
    liveAnnouncementStateRef,
    setLiveAnnouncement,
    announcement,
    feedbackDurationMs = 2_000,
  } = options;
  if (
    !ok ||
    !mountedRef.current ||
    copyResponseId !== displayedResponseIdRef.current
  ) {
    return false;
  }
  schedulePlaygroundFeedbackReset(
    copiedResponseTimerRef,
    setCopiedResponse,
    feedbackDurationMs,
    mountedRef
  );
  schedulePlaygroundAnnouncement(
    liveAnnouncementTimerRef,
    setLiveAnnouncement,
    announcement,
    feedbackDurationMs,
    mountedRef,
    { stateRef: liveAnnouncementStateRef }
  );
  return true;
}

interface PlaygroundDownloadAnchor {
  href: string;
  download: string;
  click: () => void;
  parentNode?: { removeChild: (node: unknown) => void } | null;
}

interface PlaygroundDownloadDoc {
  createElement: (tag: 'a') => PlaygroundDownloadAnchor;
  body?: {
    appendChild: (node: unknown) => void;
    removeChild: (node: unknown) => void;
  } | null;
}

export interface PlaygroundDownloadEnv {
  doc?: PlaygroundDownloadDoc | null;
  urlApi?: {
    createObjectURL: (blob: Blob) => string;
    revokeObjectURL: (url: string) => void;
  } | null;
  BlobCtor?: typeof Blob;
}

export function triggerPlaygroundBlobDownload(
  content: string,
  mimeType: string,
  filename: string,
  env?: PlaygroundDownloadEnv
): boolean {
  const doc: PlaygroundDownloadDoc | null | undefined =
    env && 'doc' in env
      ? env.doc
      : typeof document !== 'undefined'
        ? (document as unknown as PlaygroundDownloadDoc)
        : null;
  const urlApi =
    env && 'urlApi' in env
      ? env.urlApi
      : typeof URL !== 'undefined'
        ? URL
        : null;
  const BlobCtor =
    env?.BlobCtor ?? (typeof Blob !== 'undefined' ? Blob : undefined);
  if (!doc || !doc.body || !urlApi || !BlobCtor) return false;

  let objectUrl: string | null = null;
  let anchor: PlaygroundDownloadAnchor | null = null;
  let appended = false;
  try {
    const blob = new BlobCtor([content], { type: mimeType });
    objectUrl = urlApi.createObjectURL(blob);
    const createdAnchor = doc.createElement('a');
    anchor = createdAnchor;
    createdAnchor.href = objectUrl;
    createdAnchor.download = filename;
    doc.body.appendChild(createdAnchor);
    appended = true;
    createdAnchor.click();
    return true;
  } catch {
    return false;
  } finally {
    if (anchor && appended) {
      try {
        if (anchor.parentNode) {
          anchor.parentNode.removeChild(anchor);
        } else {
          doc.body.removeChild(anchor);
        }
      } catch {
        // ignore DOM anchor cleanup failures
      }
    }
    if (objectUrl !== null) {
      try {
        urlApi.revokeObjectURL(objectUrl);
      } catch {
        // ignore object URL revocation failures
      }
    }
  }
}

export default function ApiPlaygroundClient({
  initialMethod = 'GET',
  initialPath = DEFAULT_PLAYGROUND_PATH,
  initialBody = '',
  initialSnippetMode = 'curl',
}: ApiPlaygroundClientProps) {
  const t = useTranslations('developers');
  const locale = useLocale();

  const presetEndpoints = useMemo<ApiPresetEndpoint[]>(
    () =>
      extractSafePlaygroundPresets([
        {
          id: 'list-products',
          method: 'GET',
          title: t('pgPreset1Title'),
          path: '/api/v1/rate/products?limit=3&sort=rating_desc',
          description: t('pgPreset1Desc'),
        },
        {
          id: 'product-detail',
          method: 'GET',
          title: t('pgPreset2Title'),
          path: '/api/v1/rate/products/apple-iphone-16-128gb',
          description: t('pgPreset2Desc'),
        },
        {
          id: 'leaderboard-ranking',
          method: 'GET',
          title: t('pgPreset3Title'),
          path: '/api/v1/rate/leaderboard?category=smartphones&criterion=camera&limit=5',
          description: t('pgPreset3Desc'),
        },
        {
          id: 'compare-products',
          method: 'GET',
          title: t('pgPreset4Title'),
          path: '/api/v1/rate/compare?slugs=apple-iphone-16-128gb,apple-iphone-16-plus-256gb',
          description: t('pgPreset4Desc'),
        },
        {
          id: 'versus-head-to-head',
          method: 'GET',
          title: t('pgPreset5Title'),
          path: '/api/v1/rate/versus?pair=apple-iphone-16-128gb-vs-apple-iphone-16-plus-256gb&persona=balanced',
          description: t('pgPreset5Desc'),
        },
        {
          id: 'inspect-url',
          method: 'GET',
          title: t('pgPreset6Title'),
          path: '/api/v1/rate/inspect?q=https://shopee.vn/product/88201679/27110898667&price=21990000',
          description: t('pgPreset6Desc'),
        },
        {
          id: 'extension-lookup',
          method: 'GET',
          title: t('pgPreset7Title'),
          path: '/api/v1/rate/extension/lookup?url=https://shopee.vn/product/88201679/27110898667',
          description: t('pgPreset7Desc'),
        },
        {
          id: 'extension-ingest',
          method: 'POST',
          title: t('pgPreset8Title'),
          path: '/api/v1/rate/extension/ingest',
          description: t('pgPreset8Desc'),
          defaultBody: JSON.stringify(
            {
              url: 'https://cellphones.com.vn/iphone-16-pro-max.html?utm_source=extension_test',
              platform: 'cellphones',
              title: 'iPhone 16 Pro Max 256GB Chính hãng VN/A',
              selectedVariant: '256GB Titan Tự Nhiên',
              price: 30990000,
              originalPrice: 34990000,
              userConsentOptIn: true,
            },
            null,
            2
          ),
        },
        {
          id: 'list-merchants',
          method: 'GET',
          title: t('pgPreset9Title'),
          path: '/api/v1/rate/merchants?officialOnly=true',
          description: t('pgPreset9Desc'),
        },
        {
          id: 'watchlist-check',
          method: 'GET',
          title: t('pgPreset10Title'),
          path: '/api/v1/rate/watchlist?slugs=apple-iphone-16-128gb,apple-iphone-16-plus-256gb',
          description: t('pgPreset10Desc'),
        },
        {
          id: 'platform-stats',
          method: 'GET',
          title: t('pgPreset11Title'),
          path: '/api/v1/rate/stats',
          description: t('pgPreset11Desc'),
        },
        {
          id: 'deals-radar',
          method: 'GET',
          title: t('pgPreset12Title'),
          path: '/api/v1/rate/deals?category=all&limit=6',
          description: t('pgPreset12Desc'),
        },
        {
          id: 'openapi-spec',
          method: 'GET',
          title: t('pgPreset13Title'),
          path: '/api/v1/rate/openapi.json',
          description: t('pgPreset13Desc'),
        },
        {
          id: 'combo-cart',
          method: 'GET',
          title: t('pgPreset14Title'),
          path: '/api/v1/rate/combo-cart?items=apple-iphone-16-128gb,apple-iphone-16-plus-256gb&locale=vi',
          description: t('pgPreset14Desc'),
        },
        {
          id: 'businesses-directory',
          method: 'GET',
          title: t('pgPreset15Title'),
          path: '/api/v1/rate/businesses?limit=5',
          description: t('pgPreset15Desc'),
        },
        {
          id: 'chain-branches',
          method: 'GET',
          title: t('pgPreset16Title'),
          path: '/api/v1/rate/chains/the-gioi-di-dong/branches?limit=5',
          description: t('pgPreset16Desc'),
        },
        {
          id: 'mcp-tools-list',
          method: 'POST',
          title: t('pgPreset17Title'),
          path: '/api/mcp',
          description: t('pgPreset17Desc'),
          defaultBody: JSON.stringify(
            {
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/list',
              params: {},
            },
            null,
            2
          ),
        },
        {
          id: 'buy-or-wait',
          method: 'GET',
          title: t('pgPreset18Title'),
          path: '/api/v1/rate/buy-or-wait?slug=apple-iphone-16-128gb&locale=vi',
          description: t('pgPreset18Desc'),
        },
        {
          id: 'ai-digest-json',
          method: 'GET',
          title: t('pgPreset19Title'),
          path: '/api/v1/rate/ai-digest?format=json&limit=5&locale=vi',
          description: t('pgPreset19Desc'),
        },
        {
          id: 'ai-digest-markdown',
          method: 'GET',
          title: t('pgPreset20Title'),
          path: '/api/v1/rate/ai-digest?format=markdown&category=smartphones&limit=5&locale=en',
          description: t('pgPreset20Desc'),
        },
        {
          id: 'ai-digest-shorts',
          method: 'GET',
          title: t('pgPreset31Title'),
          path: '/api/v1/rate/ai-digest?format=shorts&limit=3&locale=vi',
          description: t('pgPreset31Desc'),
        },
        {
          id: 'intent-parse',
          method: 'POST',
          title: t('pgPreset21Title'),
          path: '/api/v1/rate/watchlist/intent-parse',
          description: t('pgPreset21Desc'),
          defaultBody: JSON.stringify(
            {
              query:
                'điện thoại Samsung dưới 20tr RAM 8GB pin trâu cửa hàng uy tín',
              locale: 'vi',
            },
            null,
            2
          ),
        },
        {
          id: 'intent-match',
          method: 'POST',
          title: t('pgPreset22Title'),
          path: '/api/v1/rate/watchlist/intent-match',
          description: t('pgPreset22Desc'),
          defaultBody: JSON.stringify(
            {
              criteria: {
                categorySlug: 'smartphones',
                maxPriceVnd: 25000000,
                minRamGb: 8,
                trustedMerchantsOnly: true,
                genuineDealsOnly: true,
              },
              locale: 'vi',
              limit: 5,
            },
            null,
            2
          ),
        },
        {
          id: 'origin-lookup',
          method: 'GET',
          title: t('pgPreset23Title'),
          path: '/api/v1/rate/origin-lookup?code=8934563138165',
          description: t('pgPreset23Desc'),
        },
        {
          id: 'mcp-origin-read',
          method: 'POST',
          title: t('pgPreset29Title'),
          path: '/api/mcp',
          description: t('pgPreset29Desc'),
          defaultBody: JSON.stringify(
            {
              jsonrpc: '2.0',
              id: 4,
              method: 'resources/read',
              params: {
                uri: 'rate://origin/8934563138165',
              },
            },
            null,
            2
          ),
        },
        {
          id: 'mcp-origin-verify',
          method: 'POST',
          title: t('pgPreset30Title'),
          path: '/api/mcp',
          description: t('pgPreset30Desc'),
          defaultBody: JSON.stringify(
            {
              jsonrpc: '2.0',
              id: 5,
              method: 'tools/call',
              params: {
                name: 'verify_product_origin',
                arguments: {
                  code: '8934563138165',
                  locale: 'vi',
                },
              },
            },
            null,
            2
          ),
        },
        {
          id: 'mcp-resources-read',
          method: 'POST',
          title: t('pgPreset24Title'),
          path: '/api/mcp',
          description: t('pgPreset24Desc'),
          defaultBody: JSON.stringify(
            {
              jsonrpc: '2.0',
              id: 2,
              method: 'resources/read',
              params: {
                uri: 'rate://digest/deals',
              },
            },
            null,
            2
          ),
        },
        {
          id: 'mcp-completion-complete',
          method: 'POST',
          title: t('pgPreset25Title'),
          path: '/api/mcp',
          description: t('pgPreset25Desc'),
          defaultBody: JSON.stringify(
            {
              jsonrpc: '2.0',
              id: 3,
              method: 'completion/complete',
              params: {
                ref: {
                  type: 'ref/resource',
                  uri: 'rate://digest/deals/{category}',
                },
                argument: {
                  name: 'category',
                  value: 'smart',
                },
              },
            },
            null,
            2
          ),
        },
        {
          id: 'intent-check',
          method: 'POST',
          title: t('pgPreset26Title'),
          path: '/api/v1/rate/watchlist/intent-check',
          description: t('pgPreset26Desc'),
          defaultBody: JSON.stringify(
            {
              intents: [
                {
                  id: 'flagship-phone',
                  criteria: {
                    categorySlug: 'smartphones',
                    maxPriceVnd: 25000000,
                    minRamGb: 8,
                    trustedMerchantsOnly: true,
                    genuineDealsOnly: true,
                  },
                },
                {
                  id: 'work-laptop',
                  criteria: {
                    categorySlug: 'laptops',
                    maxPriceVnd: 30000000,
                    minRamGb: 16,
                    trustedMerchantsOnly: true,
                    minStars5: 4,
                  },
                },
              ],
              locale: 'vi',
              limit: 3,
            },
            null,
            2
          ),
        },
        {
          id: 'markdown-deals',
          method: 'GET',
          title: t('pgPreset27Title'),
          path: '/api/v1/rate/markdown?path=/deals&locale=vi',
          description: t('pgPreset27Desc'),
        },
        {
          id: 'merchants-directory',
          method: 'GET',
          title: t('pgPreset28Title'),
          path: '/api/v1/rate/merchants/directory?platform=shopee&official=true&limit=5',
          description: t('pgPreset28Desc'),
        },
      ]),
    [t]
  );

  const safeInitialMethod = sanitizePlaygroundMethod(initialMethod);
  const safeInitialPath =
    typeof initialPath === 'string' ? initialPath : DEFAULT_PLAYGROUND_PATH;
  const safeInitialBody = sanitizePlaygroundRequestBody(initialBody);
  const safeInitialSnippetMode =
    sanitizePlaygroundSnippetMode(initialSnippetMode);

  const [customMethod, setCustomMethod] = useState<'GET' | 'POST'>(
    safeInitialMethod
  );
  const [customPath, setCustomPath] = useState<string>(safeInitialPath);
  const fieldId = useId();
  const [requestBody, setRequestBody] = useState<string>(safeInitialBody);
  const [snippetMode, setSnippetMode] = useState<'curl' | 'fetch' | 'python'>(
    safeInitialSnippetMode
  );
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [
    {
      displayedResponseId,
      acceptedResponse: {
        statusCode,
        latencyMs,
        responseJson,
        responseDownloadSlug,
        responseMediaType,
      },
    },
    setAcceptedResponseState,
  ] = useState<{
    displayedResponseId: number;
    acceptedResponse: PlaygroundAcceptedResponseState;
  }>(() => ({
    displayedResponseId: 0,
    acceptedResponse: createInitialPlaygroundResponseState(
      presetEndpoints,
      safeInitialMethod,
      safeInitialPath,
      safeInitialBody
    ),
  }));
  const [copiedSnippet, setCopiedSnippet] = useState<boolean>(false);
  const [copiedResponse, setCopiedResponse] = useState<boolean>(false);
  const [copiedCatalogMd, setCopiedCatalogMd] = useState<boolean>(false);
  const [copiedShareLink, setCopiedShareLink] = useState<boolean>(false);
  const [liveAnnouncement, setLiveAnnouncement] = useState<string>('');
  const requestSeqRef = useRef<number>(0);
  const displayedResponseIdRef = useRef<number>(0);
  const requestAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef<boolean>(true);
  const hasUserMutatedRef = useRef<boolean>(false);
  const copiedSnippetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const copiedResponseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const copiedCatalogMdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const copiedShareLinkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const liveAnnouncementTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const liveAnnouncementStateRef = useRef<PlaygroundAnnouncementState>(
    createPlaygroundAnnouncementState()
  );

  useEffect(() => {
    return () => {
      requestAbortRef.current?.abort();
      requestAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearPlaygroundTimer(copiedSnippetTimerRef);
      clearPlaygroundTimer(copiedResponseTimerRef);
      clearPlaygroundTimer(copiedCatalogMdTimerRef);
      clearPlaygroundTimer(copiedShareLinkTimerRef);
      clearPlaygroundTimer(liveAnnouncementTimerRef);
      clearPlaygroundAnnouncementPending(liveAnnouncementStateRef);
    };
  }, []);

  const lastLocationKeyRef = useRef<string | null>(null);

  const applyAcceptedResponse = useCallback(
    (nextState: PlaygroundAcceptedResponseState) => {
      const nextResponseId = advanceDisplayedResponseIdentity({
        displayedResponseIdRef,
        copiedResponseTimerRef,
        setCopiedResponse,
      });
      setAcceptedResponseState({
        displayedResponseId: nextResponseId,
        acceptedResponse: nextState,
      });
    },
    []
  );

  useEffect(() => {
    return subscribePlaygroundPopState({
      presets: presetEndpoints,
      fallback: {
        method: safeInitialMethod,
        path: safeInitialPath,
        body: safeInitialBody,
        snippetMode: safeInitialSnippetMode,
      },
      lastLocationKeyRef,
      onApply: (parsed, isPopState) => {
        if (parsed) {
          hasUserMutatedRef.current = false;
          requestSeqRef.current += 1;
          requestAbortRef.current?.abort();
          requestAbortRef.current = null;
          clearPlaygroundTimer(liveAnnouncementTimerRef);
          clearPlaygroundAnnouncementPending(liveAnnouncementStateRef);
          setLiveAnnouncement('');
          setIsLoading(false);
          setCustomMethod(parsed.method);
          setCustomPath(parsed.path);
          setRequestBody(parsed.body);
          setSnippetMode(parsed.snippetMode);
          applyAcceptedResponse(
            createInitialPlaygroundResponseState(
              presetEndpoints,
              parsed.method,
              parsed.path,
              parsed.body
            )
          );
        } else if (isPopState) {
          hasUserMutatedRef.current = false;
          requestSeqRef.current += 1;
          requestAbortRef.current?.abort();
          requestAbortRef.current = null;
          clearPlaygroundTimer(liveAnnouncementTimerRef);
          clearPlaygroundAnnouncementPending(liveAnnouncementStateRef);
          setLiveAnnouncement('');
          setIsLoading(false);
          setCustomMethod(safeInitialMethod);
          setCustomPath(safeInitialPath);
          setRequestBody(safeInitialBody);
          setSnippetMode(safeInitialSnippetMode);
          applyAcceptedResponse(
            createInitialPlaygroundResponseState(
              presetEndpoints,
              safeInitialMethod,
              safeInitialPath,
              safeInitialBody
            )
          );
        }
      },
    });
  }, [
    applyAcceptedResponse,
    presetEndpoints,
    safeInitialBody,
    safeInitialMethod,
    safeInitialPath,
    safeInitialSnippetMode,
  ]);

  useEffect(() => {
    if (!hasUserMutatedRef.current) return;
    syncPlaygroundBrowserHistoryUrl({
      method: customMethod,
      customPath,
      requestBody,
      snippetMode,
      presets: presetEndpoints,
      lastLocationKeyRef,
    });
  }, [customMethod, customPath, requestBody, snippetMode, presetEndpoints]);

  const matchedPreset = useMemo(
    () =>
      findMatchingPlaygroundPreset(
        presetEndpoints,
        customMethod,
        customPath,
        requestBody
      ),
    [presetEndpoints, customMethod, customPath, requestBody]
  );
  const hasResponse = responseJson !== null;
  const isMarkdownResponse = responseMediaType === 'text/markdown';
  const responsePayloadTitle = isMarkdownResponse
    ? t('pgResponseMarkdownTitle')
    : t('pgResponsePayloadTitle');
  const responseMediaBadge = isMarkdownResponse
    ? t('pgResponseMediaBadgeMarkdown')
    : t('pgResponseMediaBadgeJson');
  const displayedResponse = responseJson ?? t('pgInitialResponseComment');

  const handleSelectPreset = (preset: ApiPresetEndpoint) => {
    hasUserMutatedRef.current = true;
    requestSeqRef.current += 1;
    requestAbortRef.current?.abort();
    requestAbortRef.current = null;
    clearPlaygroundTimer(liveAnnouncementTimerRef);
    clearPlaygroundAnnouncementPending(liveAnnouncementStateRef);
    setLiveAnnouncement('');
    setIsLoading(false);
    setCustomMethod(preset.method);
    setCustomPath(preset.path);
    setRequestBody(preset.defaultBody ?? '');
    applyAcceptedResponse(selectPresetPlaygroundResponseState(preset));
  };

  const handleRunRequest = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    clearPlaygroundTimer(copiedResponseTimerRef);
    setCopiedResponse(false);
    await runControlledPlaygroundRequest({
      method: customMethod,
      customPath,
      requestBody,
      invalidPathMessage: t('pgErrPathPrefix'),
      connectErrorMessage: t('pgErrConnect'),
      presets: presetEndpoints,
      requestSeqRef,
      requestAbortRef,
      mountedRef,
      setIsLoading,
      setAcceptedResponse: (nextState) => {
        applyAcceptedResponse(nextState);
        const nextIsMarkdown = nextState.responseMediaType === 'text/markdown';
        const announcement = formatPlaygroundResponseAnnouncement({
          statusCode: nextState.statusCode,
          latencyMs: nextState.latencyMs,
          locale,
          responseTitle: nextIsMarkdown
            ? t('pgResponseMarkdownTitle')
            : t('pgResponsePayloadTitle'),
          outcomeType: nextState.outcomeType,
          invalidPathMessage: t('pgErrPathPrefix'),
          connectErrorMessage: t('pgErrConnect'),
        });
        if (announcement) {
          schedulePlaygroundAnnouncement(
            liveAnnouncementTimerRef,
            setLiveAnnouncement,
            announcement,
            4_000,
            mountedRef,
            { stateRef: liveAnnouncementStateRef }
          );
        }
      },
    });
  };

  const { curlSnippet, fetchSnippet, pythonSnippet } = useMemo(
    () =>
      buildPlaygroundSnippets({
        method: customMethod,
        customPath,
        requestBody,
      }),
    [customMethod, customPath, requestBody]
  );

  const activeSnippet =
    snippetMode === 'curl'
      ? curlSnippet
      : snippetMode === 'fetch'
        ? fetchSnippet
        : pythonSnippet;

  const handleCopySnippet = async () => {
    const ok = await copyPlaygroundTextSafe(activeSnippet);
    if (ok) {
      schedulePlaygroundFeedbackReset(
        copiedSnippetTimerRef,
        setCopiedSnippet,
        2_000,
        mountedRef
      );
      schedulePlaygroundAnnouncement(
        liveAnnouncementTimerRef,
        setLiveAnnouncement,
        `${t('pgCodeLabel')}: ${t('pgCopiedBtn')}`,
        2_000,
        mountedRef,
        { stateRef: liveAnnouncementStateRef }
      );
    }
  };

  const handleCopyResponseJson = async () => {
    if (responseJson === null) return;
    const copyResponseId = displayedResponseId;
    const copyIsMarkdown = isMarkdownResponse;
    const ok = await copyPlaygroundTextSafe(responseJson);
    const msg = copyIsMarkdown ? t('pgCopyMarkdownDone') : t('pgCopyJsonDone');
    applyPlaygroundResponseCopyFeedback({
      ok,
      copyResponseId,
      displayedResponseIdRef,
      mountedRef,
      copiedResponseTimerRef,
      setCopiedResponse,
      liveAnnouncementTimerRef,
      liveAnnouncementStateRef,
      setLiveAnnouncement,
      announcement: msg,
    });
  };

  const handleDownloadResponseJson = () => {
    if (
      responseJson === null ||
      typeof document === 'undefined' ||
      typeof URL === 'undefined'
    ) {
      return;
    }
    let url: string | null = null;
    let anchor: HTMLAnchorElement | null = null;
    let appended = false;
    try {
      const isMarkdown = responseMediaType === 'text/markdown';
      const blob = new Blob([responseJson], {
        type: isMarkdown
          ? 'text/markdown;charset=utf-8;'
          : 'application/json;charset=utf-8;',
      });
      url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      anchor = a;
      a.href = url;
      a.download = isMarkdown
        ? `rate-api-${responseDownloadSlug}.md`
        : `rate-api-${responseDownloadSlug}.json`;
      document.body.appendChild(a);
      appended = true;
      a.click();
    } catch {
      // ignore Blob / DOM download errors
    } finally {
      if (anchor && appended) {
        try {
          if (anchor.parentNode) {
            anchor.parentNode.removeChild(anchor);
          } else {
            document.body.removeChild(anchor);
          }
        } catch {
          // ignore DOM cleanup errors
        }
      }
      if (url !== null) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // ignore object URL cleanup errors
        }
      }
    }
  };

  const handleCopyShareLink = async () => {
    const baseUrl =
      typeof window !== 'undefined'
        ? `${window.location.origin}${window.location.pathname}`
        : 'https://rate.vn/developers';
    const { ok } = await copyPlaygroundShareLink({
      baseUrl,
      method: customMethod,
      customPath,
      requestBody,
      snippetMode,
      presets: presetEndpoints,
    });
    if (ok) {
      schedulePlaygroundFeedbackReset(
        copiedShareLinkTimerRef,
        setCopiedShareLink,
        2_000,
        mountedRef
      );
      schedulePlaygroundAnnouncement(
        liveAnnouncementTimerRef,
        setLiveAnnouncement,
        t('pgCopyShareLinkDone'),
        2_000,
        mountedRef,
        { stateRef: liveAnnouncementStateRef }
      );
    }
  };

  const handleCopyApiCatalogMarkdown = async () => {
    const lines = [
      t('pgMdTitle', { count: presetEndpoints.length }),
      '',
      t('pgMdHeaderRow'),
      '| --- | --- | --- | --- |',
      ...presetEndpoints.map(
        (ep) =>
          `| \`${sanitizePlaygroundMarkdownCell(ep.method)}\` | \`${sanitizePlaygroundMarkdownCell(ep.path)}\` | **${sanitizePlaygroundMarkdownCell(ep.title)}** | ${sanitizePlaygroundMarkdownCell(ep.description)} |`
      ),
    ];
    const ok = await copyPlaygroundTextSafe(lines.join('\n'));
    if (ok) {
      schedulePlaygroundFeedbackReset(
        copiedCatalogMdTimerRef,
        setCopiedCatalogMd,
        2_200,
        mountedRef
      );
      schedulePlaygroundAnnouncement(
        liveAnnouncementTimerRef,
        setLiveAnnouncement,
        t('pgCopyMdDone'),
        2_200,
        mountedRef,
        { stateRef: liveAnnouncementStateRef }
      );
    }
  };

  const handleDownloadApiCatalogCsv = () => {
    const headers = ['ID', 'Method', 'Path', 'Title', 'Description'];
    const rows = presetEndpoints.map((ep) => [
      ep.id,
      ep.method,
      ep.path,
      ep.title,
      ep.description,
    ]);
    const csvContent = `\uFEFF${[
      headers.map(escapeCsvCell).join(','),
      ...rows.map((r) => r.map(escapeCsvCell).join(',')),
    ].join('\n')}`;
    triggerPlaygroundBlobDownload(
      csvContent,
      'text/csv;charset=utf-8;',
      'rate-rest-api-v1-catalog.csv'
    );
  };

  return (
    <Card className="overflow-hidden">
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
        data-testid="api-playground-status"
      >
        {liveAnnouncement}
      </div>
      <CardHeader className="flex flex-col gap-[12px] border-b-[1px] border-solid border-border-subtle bg-elevated px-[20px] py-[16px] text-fg-primary md:flex-row md:items-center md:justify-between">
        <div className="flex flex-wrap items-center gap-[8px]">
          <RouteUiIcon
            name="terminal"
            aria-hidden="true"
            className="shrink-0 text-[20px] text-ink-primary"
          />
          <span className="font-bold text-fg-primary">
            {t('pgHeaderTitle')}
          </span>
          <Badge variant="success">{t('pgHeaderBadge')}</Badge>
          <Badge variant="info" asChild>
            <a
              href="https://api.rate.vn/v1/openapi.json"
              target="_blank"
              rel="noopener noreferrer"
              className="transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring motion-reduce:transition-none"
            >
              <RouteUiIcon name="fileEarmarkCode" aria-hidden="true" /> OpenAPI
              3.1 JSON
            </a>
          </Badge>
        </div>
        <div className="flex flex-wrap items-center gap-[8px]">
          <Button
            type="button"
            variant="outline"
            size="sm"
            wrap
            onClick={handleCopyShareLink}
            data-testid="copy-api-share-link-btn"
            className="min-h-11 motion-reduce:transition-none sm:min-h-9"
          >
            {copiedShareLink
              ? t('pgCopyShareLinkDone')
              : t('pgCopyShareLinkBtn')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            wrap
            onClick={handleCopyApiCatalogMarkdown}
            data-testid="copy-api-catalog-md-btn"
            className="min-h-11 motion-reduce:transition-none sm:min-h-9"
          >
            {copiedCatalogMd ? t('pgCopyMdDone') : t('pgCopyMdBtn')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            wrap
            onClick={handleDownloadApiCatalogCsv}
            data-testid="download-api-catalog-csv-btn"
            className="min-h-11 motion-reduce:transition-none sm:min-h-9"
          >
            {t('pgExportCsvBtn')}
          </Button>
        </div>
      </CardHeader>

      <CardContent className="p-[20px]">
        {/* Preset Selector Controls */}
        <div className="mb-[16px]">
          <div
            id={`${fieldId}-presets`}
            className="mb-[8px] text-[13px] font-bold tracking-[0.04em] text-fg-secondary uppercase"
          >
            {t('pgSelectPresetLabel', { count: presetEndpoints.length })}
          </div>
          {/* The pressed preset is exposed, not only its colour (DOS/Rate#1069). */}
          <div
            className={cn(
              scrollStyles.scrollFadeX,
              scrollStyles.scrollFadeRail,
              'flex flex-nowrap gap-[8px] overflow-x-auto pb-[6px]',
              'max-w-full min-w-0 snap-x snap-proximity [scrollbar-width:none] [&::-webkit-scrollbar]:hidden'
            )}
            role="group"
            aria-labelledby={`${fieldId}-presets`}
          >
            {presetEndpoints.map((preset) => {
              const isSelected = matchedPreset?.id === preset.id;
              return (
                <Button
                  key={preset.id}
                  type="button"
                  variant={isSelected ? 'primary' : 'outline'}
                  size="sm"
                  className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
                  aria-pressed={isSelected}
                  onClick={() => handleSelectPreset(preset)}
                >
                  <Badge
                    variant={
                      isSelected
                        ? 'secondary'
                        : preset.method === 'POST'
                          ? 'warning'
                          : 'default'
                    }
                    className={cn(
                      'font-mono',
                      isSelected &&
                        (preset.method === 'POST'
                          ? 'text-ink-warning'
                          : 'text-fg-primary')
                    )}
                  >
                    {preset.method}
                  </Badge>{' '}
                  {preset.title}
                </Button>
              );
            })}
          </div>
          {matchedPreset && (
            <p className="mt-[8px]! mb-[0px]! text-[13px] leading-[1.5]! text-fg-secondary!">
              <RouteUiIcon
                name="lightningChargeFill"
                aria-hidden="true"
                className="mr-[4px] inline-block text-ink-warning"
              />
              {matchedPreset.description}
            </p>
          )}
        </div>

        {/* Request Bar */}
        <form onSubmit={handleRunRequest} className="mb-[16px]">
          <div className="flex flex-col gap-[8px] sm:flex-row sm:items-stretch">
            <Select
              value={customMethod}
              onChange={(e) => {
                hasUserMutatedRef.current = true;
                setCustomMethod(sanitizePlaygroundMethod(e.target.value));
              }}
              className="min-h-11 shrink-0 bg-elevated font-bold sm:min-h-10 sm:w-[105px]"
              aria-label={t('pgHttpMethodAria')}
            >
              <option value="GET">GET</option>
              <option value="POST">POST</option>
            </Select>
            <Input
              type="text"
              value={customPath}
              onChange={(e) => {
                hasUserMutatedRef.current = true;
                setCustomPath(e.target.value);
              }}
              className="min-h-11 w-full font-mono sm:min-h-10 sm:w-auto sm:flex-1"
              placeholder="/api/v1/rate/products?limit=5"
              aria-label={t('pgEndpointPathAria')}
            />
            <Button
              type="submit"
              variant="primary"
              disabled={isLoading}
              className="min-h-11 shrink-0 px-[20px] motion-reduce:transition-none sm:min-h-10"
            >
              <RouteUiIcon
                name="playFill"
                aria-hidden="true"
                className="text-[18px]"
              />
              {isLoading ? t('pgRunLoading') : t('pgRunBtn')}
            </Button>
          </div>

          {customMethod === 'POST' && (
            <div className="mt-[12px]">
              <label
                className="mb-[4px] block text-[13px] font-bold tracking-[0.04em] text-fg-secondary uppercase"
                htmlFor={`${fieldId}-request-body`}
              >
                {t('pgRequestBodyLabel')}
              </label>
              <textarea
                id={`${fieldId}-request-body`}
                rows={6}
                value={requestBody}
                onChange={(e) => {
                  hasUserMutatedRef.current = true;
                  setRequestBody(sanitizePlaygroundRequestBody(e.target.value));
                }}
                className="w-full min-w-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-input-border)] bg-surface p-[12px] font-mono text-[13px] text-fg-primary placeholder:text-fg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
                placeholder='{"userConsentOptIn": true, ...}'
              />
            </div>
          )}
        </form>

        {/* cURL / Fetch / Python Snippet & Telemetry Bar */}
        <div className="grid grid-cols-1 gap-[16px] lg:grid-cols-12">
          <div className="lg:col-span-5">
            <div className="flex h-full flex-col rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px] text-fg-primary">
              <div className="mb-[10px] flex flex-wrap items-center justify-between gap-[8px]">
                <div className="flex flex-wrap items-center gap-[8px]">
                  <span
                    id={`${fieldId}-code`}
                    className="inline-flex items-center gap-[4px] text-[13px] font-semibold text-fg-secondary"
                  >
                    <RouteUiIcon name="codeSlash" aria-hidden="true" />{' '}
                    {t('pgCodeLabel')}
                  </span>
                  <div
                    className="inline-flex max-w-full min-w-0 flex-nowrap gap-[4px] overflow-x-auto pb-[4px] snap-x snap-proximity [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:flex-wrap sm:overflow-visible sm:pb-[0px]"
                    role="group"
                    aria-labelledby={`${fieldId}-code`}
                  >
                    <Button
                      type="button"
                      size="sm"
                      variant={snippetMode === 'curl' ? 'primary' : 'outline'}
                      aria-pressed={snippetMode === 'curl'}
                      onClick={() => {
                        hasUserMutatedRef.current = true;
                        setSnippetMode('curl');
                      }}
                      className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
                    >
                      cURL
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={snippetMode === 'fetch' ? 'primary' : 'outline'}
                      aria-pressed={snippetMode === 'fetch'}
                      onClick={() => {
                        hasUserMutatedRef.current = true;
                        setSnippetMode('fetch');
                      }}
                      className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
                    >
                      TS fetch()
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={snippetMode === 'python' ? 'primary' : 'outline'}
                      aria-pressed={snippetMode === 'python'}
                      onClick={() => {
                        hasUserMutatedRef.current = true;
                        setSnippetMode('python');
                      }}
                      className="min-h-11 shrink-0 snap-start whitespace-nowrap motion-reduce:transition-none sm:min-h-9"
                    >
                      Python
                    </Button>
                  </div>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handleCopySnippet}
                  data-testid="copy-api-snippet-btn"
                  className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                >
                  {copiedSnippet ? (
                    <>
                      <RouteUiIcon name="check2" aria-hidden="true" />{' '}
                      {t('pgCopiedBtn')}
                    </>
                  ) : (
                    <>
                      <RouteUiIcon name="clipboard" aria-hidden="true" />{' '}
                      {t('pgCopyBtn')}
                    </>
                  )}
                </Button>
              </div>
              <pre
                data-testid="playground-code-snippet"
                className="mb-[0px] font-mono text-[13px] break-all whitespace-pre-wrap text-ink-warning"
              >
                {activeSnippet}
              </pre>
            </div>
          </div>

          <div className="lg:col-span-7">
            <div className="flex h-full flex-col rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px] text-fg-primary">
              <div className="mb-[10px] flex flex-wrap items-center justify-between gap-[8px] border-b-[1px] border-solid border-border-subtle pb-[8px]">
                <div className="flex flex-wrap items-center gap-[8px]">
                  <span
                    data-testid="api-response-title"
                    className="text-[13px] font-semibold text-fg-secondary"
                  >
                    {responsePayloadTitle}
                  </span>
                  {hasResponse && (
                    <Badge
                      variant="secondary"
                      data-testid="api-response-media-type"
                      className="font-mono"
                    >
                      {responseMediaBadge}
                    </Badge>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-[8px]">
                  {statusCode !== null && (
                    <Badge
                      variant={
                        statusCode >= 200 && statusCode < 300
                          ? 'success'
                          : 'danger'
                      }
                    >
                      HTTP {statusCode}
                    </Badge>
                  )}
                  {latencyMs !== null && (
                    <Badge variant="secondary" className="rate-tabular">
                      {formatNumber(latencyMs, locale)} ms
                    </Badge>
                  )}
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!hasResponse}
                    onClick={handleCopyResponseJson}
                    data-testid="copy-api-response-btn"
                    className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                  >
                    {copiedResponse
                      ? isMarkdownResponse
                        ? t('pgCopyMarkdownDone')
                        : t('pgCopyJsonDone')
                      : isMarkdownResponse
                        ? t('pgCopyMarkdownBtn')
                        : t('pgCopyJsonBtn')}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!hasResponse}
                    onClick={handleDownloadResponseJson}
                    data-testid="download-api-response-btn"
                    className="min-h-11 motion-reduce:transition-none sm:min-h-9"
                  >
                    {isMarkdownResponse
                      ? t('pgDownloadMarkdownBtn')
                      : t('pgDownloadJsonBtn')}
                  </Button>
                </div>
              </div>
              <pre className="mb-[0px] max-h-[340px] overflow-y-auto font-mono text-[13px] break-words whitespace-pre-wrap text-ink-info">
                {displayedResponse}
              </pre>
            </div>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
