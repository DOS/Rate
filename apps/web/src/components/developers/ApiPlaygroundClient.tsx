'use client';

import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { escapeCsvCell } from '@/lib/csv-safe';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';
import { formatNumber } from '@/lib/locale-format';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  BsCheck2,
  BsClipboard,
  BsCodeSlash,
  BsFileEarmarkCode,
  BsLightningChargeFill,
  BsPlayFill,
  BsTerminal,
} from 'react-icons/bs';

export interface ApiPresetEndpoint {
  id: string;
  method: 'GET' | 'POST';
  title: string;
  path: string;
  description: string;
  defaultBody?: string;
}

export function sanitizePlaygroundApiPath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/\p{Cc}+/gu, '').trim();
  if (
    !cleaned ||
    cleaned.length > 2048 ||
    !cleaned.startsWith('/api/') ||
    cleaned.startsWith('/api//') ||
    cleaned.includes('\\') ||
    /(?:^|\/)\.\.(?:\/|\?|$)/.test(cleaned)
  ) {
    return null;
  }
  try {
    const parsed = new URL(cleaned, 'https://rate.vn');
    if (
      parsed.origin !== 'https://rate.vn' ||
      !parsed.pathname.startsWith('/api/') ||
      parsed.pathname.startsWith('/api//')
    ) {
      return null;
    }
    return `${parsed.pathname}${parsed.search}`.replace(
      /['"$`\\]/g,
      (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`
    );
  } catch {
    return null;
  }
}

export function sanitizePlaygroundDownloadId(value: unknown): string {
  if (typeof value !== 'string') return 'endpoint';
  const cleaned = value
    .replace(/\p{Cc}+/gu, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80);
  return cleaned || 'endpoint';
}

export function sanitizePlaygroundMarkdownCell(value: unknown): string {
  if (typeof value !== 'string') return '-';
  const cleaned = value
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\|/g, '-')
    .replace(/`/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
  return cleaned || '-';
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

export interface PlaygroundRequestResult {
  statusCode: number;
  latencyMs: number | null;
  responseJson: string;
  aborted?: boolean;
}

export interface PlaygroundAcceptedResponseState {
  statusCode: number | null;
  latencyMs: number | null;
  responseJson: string | null;
  responseDownloadSlug: string;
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
    if (Array.isArray(current)) {
      if (current.length === 0) return consume('[]');
      if (depth >= maxDepth) return null;
      if (consume('[\n') === null) return null;
      const pad = ' '.repeat(currentIndent);
      const childPad = ' '.repeat(currentIndent + 4);
      const items: string[] = [];
      for (const item of current) {
        if (consume(childPad) === null) return null;
        const rendered = visit(item, currentIndent + 4, depth + 1);
        if (rendered === null) return null;
        if (consume(',\n') === null) return null;
        items.push(`${childPad}${rendered},`);
      }
      if (consume(`${pad}]`) === null) return null;
      return `[\n${items.join('\n')}\n${pad}]`;
    }
    if (typeof current === 'object') {
      const entries = Object.entries(current as Record<string, unknown>);
      if (entries.length === 0) return consume('{}');
      if (depth >= maxDepth) return null;
      if (consume('{\n') === null) return null;
      const pad = ' '.repeat(currentIndent);
      const childPad = ' '.repeat(currentIndent + 4);
      const lines: string[] = [];
      for (const [k, v] of entries) {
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

function hasOwnProtoKey(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(hasOwnProtoKey);
  if (Object.prototype.hasOwnProperty.call(value, '__proto__')) return true;
  return Object.values(value as Record<string, unknown>).some(hasOwnProtoKey);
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
        const parsedKey = JSON.parse(lastStringToken) as string;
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

export function buildPlaygroundSnippets(options: {
  method: 'GET' | 'POST';
  customPath: string;
  requestBody: string;
}): PlaygroundSnippets {
  const { method, customPath, requestBody } = options;
  const safeSnippetPath =
    sanitizePlaygroundApiPath(customPath) ?? '/api/v1/rate/products';

  if (method !== 'POST') {
    return {
      safeSnippetPath,
      curlSnippet: `curl -X GET "https://rate.vn${safeSnippetPath}" \\\n  -H "Accept: application/json"`,
      fetchSnippet: `const res = await fetch("https://rate.vn${safeSnippetPath}", {\n  headers: { Accept: "application/json" },\n});\nconst data = await res.json();`,
      pythonSnippet: `import requests\n\nres = requests.get(\n    "https://rate.vn${safeSnippetPath}",\n    headers={"Accept": "application/json"},\n    timeout=15,\n)\nprint(res.status_code, res.json())`,
    };
  }

  const trimmedBody = requestBody.trim();
  let parsedJson: { ok: true; value: unknown } | { ok: false };
  if (!trimmedBody) {
    parsedJson = { ok: true, value: {} };
  } else {
    try {
      parsedJson = { ok: true, value: JSON.parse(trimmedBody) };
    } catch {
      parsedJson = { ok: false };
    }
  }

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
  const rawFallbackBody = parsedJson.ok ? trimmedBody : requestBody;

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

export function findMatchingPlaygroundPreset<
  T extends Pick<ApiPresetEndpoint, 'id' | 'method' | 'path'>,
>(
  presets: readonly T[],
  customMethod: 'GET' | 'POST',
  customPath: string
): T | null {
  const trimmedPath = customPath.trim();
  return (
    presets.find(
      (preset) => preset.method === customMethod && preset.path === trimmedPath
    ) ?? null
  );
}

export function resolvePlaygroundDownloadSlug(
  matchedPreset: Pick<ApiPresetEndpoint, 'id'> | null | undefined,
  safeSnippetPath: string
): string {
  if (matchedPreset?.id) {
    return sanitizePlaygroundDownloadId(matchedPreset.id);
  }
  const stripped = safeSnippetPath.replace(/^\/api\/(?:v1\/rate\/)?/i, '');
  return sanitizePlaygroundDownloadId(stripped);
}

export function createInitialPlaygroundResponseState(
  presets: readonly Pick<ApiPresetEndpoint, 'id' | 'method' | 'path'>[],
  initialMethod: 'GET' | 'POST',
  initialPath: string
): PlaygroundAcceptedResponseState {
  const safeInitialPath =
    sanitizePlaygroundApiPath(initialPath) ?? '/api/v1/rate/products';
  const initialPreset = findMatchingPlaygroundPreset(
    presets,
    initialMethod,
    initialPath
  );
  return {
    statusCode: null,
    latencyMs: null,
    responseJson: null,
    responseDownloadSlug: resolvePlaygroundDownloadSlug(
      initialPreset,
      safeInitialPath
    ),
  };
}

export function selectPresetPlaygroundResponseState(
  preset: Pick<ApiPresetEndpoint, 'id'>
): PlaygroundAcceptedResponseState {
  return {
    statusCode: null,
    latencyMs: null,
    responseJson: null,
    responseDownloadSlug: sanitizePlaygroundDownloadId(preset.id),
  };
}

export function acceptExecutedPlaygroundResponseState(
  presets: readonly Pick<ApiPresetEndpoint, 'id' | 'method' | 'path'>[],
  executedMethod: 'GET' | 'POST',
  executedPath: string,
  outcome: PlaygroundRequestResult
): PlaygroundAcceptedResponseState {
  const targetPath = sanitizePlaygroundApiPath(executedPath);
  const matched = targetPath
    ? findMatchingPlaygroundPreset(presets, executedMethod, executedPath)
    : null;
  return {
    statusCode: outcome.statusCode,
    latencyMs: outcome.latencyMs,
    responseJson: outcome.responseJson,
    responseDownloadSlug: targetPath
      ? resolvePlaygroundDownloadSlug(matched, targetPath)
      : 'endpoint',
  };
}

export function formatPlaygroundResponsePayload(
  rawText: string,
  status: number,
  contentType?: string | null
): string {
  const safeText = typeof rawText === 'string' ? rawText : '';
  if (!safeText.trim()) {
    return JSON.stringify({ status, body: null }, null, 2);
  }
  const mediaType =
    typeof contentType === 'string'
      ? (contentType.split(';')[0]?.trim().toLowerCase() ?? '')
      : '';
  if (mediaType === 'text/markdown') {
    return safeText.length > MAX_NON_JSON_BODY_CHARS
      ? `${safeText.slice(0, MAX_NON_JSON_BODY_CHARS)}\n...`
      : safeText;
  }
  try {
    const parsed: unknown = JSON.parse(safeText);
    const pretty = JSON.stringify(parsed, null, 2);
    return pretty.length > MAX_JSON_RESPONSE_CHARS
      ? `${pretty.slice(0, MAX_JSON_RESPONSE_CHARS)}\n... (truncated)`
      : pretty;
  } catch {
    const boundedBody =
      safeText.length > MAX_NON_JSON_BODY_CHARS
        ? `${safeText.slice(0, MAX_NON_JSON_BODY_CHARS)}...`
        : safeText;
    return JSON.stringify({ status, body: boundedBody }, null, 2);
  }
}

function isPlaygroundAbortError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name?: unknown }).name === 'AbortError'
  );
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
}): Promise<PlaygroundRequestResult> {
  const {
    method,
    customPath,
    requestBody,
    invalidPathMessage,
    connectErrorMessage,
    signal,
    fetchImpl = fetch,
    now = () => performance.now(),
  } = options;

  const targetPath = sanitizePlaygroundApiPath(customPath);
  if (!targetPath) {
    return {
      statusCode: 400,
      latencyMs: null,
      responseJson: JSON.stringify({ error: invalidPathMessage }, null, 2),
    };
  }

  if (signal?.aborted) {
    return ABORTED_PLAYGROUND_RESULT;
  }

  const start = now();
  try {
    const fetchInit: RequestInit = {
      method,
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(method === 'POST' && requestBody.trim() ? { body: requestBody } : {}),
      ...(signal ? { signal } : {}),
    };

    const res = await fetchImpl(targetPath, fetchInit);
    if (signal?.aborted) {
      cancelUnreadResponseBody(res);
      return ABORTED_PLAYGROUND_RESULT;
    }
    const rawText = await res.text();
    if (signal?.aborted) {
      return ABORTED_PLAYGROUND_RESULT;
    }
    const elapsed = Math.max(0, Math.round(now() - start));
    return {
      statusCode: res.status,
      latencyMs: elapsed,
      responseJson: formatPlaygroundResponsePayload(
        rawText,
        res.status,
        res.headers?.get?.('content-type')
      ),
    };
  } catch (err) {
    if (signal?.aborted || isPlaygroundAbortError(err)) {
      return ABORTED_PLAYGROUND_RESULT;
    }
    return {
      statusCode: 500,
      latencyMs: null,
      responseJson: JSON.stringify(
        {
          error: connectErrorMessage,
          details: err instanceof Error ? err.message : String(err),
        },
        null,
        2
      ),
    };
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
  setIsLoading: (loading: boolean) => void;
  setAcceptedResponse: (state: PlaygroundAcceptedResponseState) => void;
  fetchImpl?: typeof fetch;
  now?: () => number;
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
    setIsLoading,
    setAcceptedResponse,
    fetchImpl,
    now,
  } = options;

  if (!sanitizePlaygroundApiPath(customPath)) {
    requestSeqRef.current += 1;
    requestAbortRef.current?.abort();
    requestAbortRef.current = null;
    setIsLoading(false);
    setAcceptedResponse(
      acceptExecutedPlaygroundResponseState(presets, method, customPath, {
        statusCode: 400,
        latencyMs: null,
        responseJson: JSON.stringify({ error: invalidPathMessage }, null, 2),
      })
    );
    return;
  }

  requestAbortRef.current?.abort();
  const controller = new AbortController();
  requestAbortRef.current = controller;
  const seq = ++requestSeqRef.current;
  setIsLoading(true);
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
    });
    if (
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
        outcome
      )
    );
  } catch (err) {
    if (
      isPlaygroundAbortError(err) ||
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
    if (!controller.signal.aborted && requestSeqRef.current === seq) {
      setIsLoading(false);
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
    () => [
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
    ],
    [t]
  );

  const [customMethod, setCustomMethod] = useState<'GET' | 'POST'>(
    initialMethod
  );
  const [customPath, setCustomPath] = useState<string>(initialPath);
  const fieldId = useId();
  const [requestBody, setRequestBody] = useState<string>(initialBody);
  const [snippetMode, setSnippetMode] = useState<'curl' | 'fetch' | 'python'>(
    initialSnippetMode
  );
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [
    { statusCode, latencyMs, responseJson, responseDownloadSlug },
    setAcceptedResponse,
  ] = useState<PlaygroundAcceptedResponseState>(() =>
    createInitialPlaygroundResponseState(
      presetEndpoints,
      initialMethod,
      initialPath
    )
  );
  const [copiedSnippet, setCopiedSnippet] = useState<boolean>(false);
  const [copiedResponse, setCopiedResponse] = useState<boolean>(false);
  const [copiedCatalogMd, setCopiedCatalogMd] = useState<boolean>(false);
  const requestSeqRef = useRef<number>(0);
  const requestAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      requestAbortRef.current?.abort();
      requestAbortRef.current = null;
    };
  }, []);

  const matchedPreset = useMemo(
    () =>
      findMatchingPlaygroundPreset(presetEndpoints, customMethod, customPath),
    [presetEndpoints, customMethod, customPath]
  );
  const displayedResponse = responseJson ?? t('pgInitialResponseComment');

  const handleSelectPreset = (preset: ApiPresetEndpoint) => {
    requestSeqRef.current += 1;
    requestAbortRef.current?.abort();
    requestAbortRef.current = null;
    setIsLoading(false);
    setCustomMethod(preset.method);
    setCustomPath(preset.path);
    setRequestBody(preset.defaultBody ?? '');
    setAcceptedResponse(selectPresetPlaygroundResponseState(preset));
  };

  const handleRunRequest = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    await runControlledPlaygroundRequest({
      method: customMethod,
      customPath,
      requestBody,
      invalidPathMessage: t('pgErrPathPrefix'),
      connectErrorMessage: t('pgErrConnect'),
      presets: presetEndpoints,
      requestSeqRef,
      requestAbortRef,
      setIsLoading,
      setAcceptedResponse,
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
    try {
      await navigator.clipboard.writeText(activeSnippet);
      setCopiedSnippet(true);
      setTimeout(() => setCopiedSnippet(false), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleCopyResponseJson = async () => {
    try {
      await navigator.clipboard.writeText(displayedResponse);
      setCopiedResponse(true);
      setTimeout(() => setCopiedResponse(false), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleDownloadResponseJson = () => {
    if (typeof document === 'undefined') return;
    const blob = new Blob([displayedResponse], {
      type: 'application/json;charset=utf-8;',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `rate-api-${responseDownloadSlug}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleCopyApiCatalogMarkdown = async () => {
    if (typeof navigator === 'undefined') return;
    try {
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
      await navigator.clipboard.writeText(lines.join('\n'));
      setCopiedCatalogMd(true);
      setTimeout(() => setCopiedCatalogMd(false), 2200);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleDownloadApiCatalogCsv = () => {
    if (typeof document === 'undefined') return;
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
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'rate-rest-api-v1-catalog.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <Card className="overflow-hidden">
      <CardHeader className="flex flex-col gap-[12px] border-b-[1px] border-solid border-border-subtle bg-elevated px-[20px] py-[16px] text-fg-primary md:flex-row md:items-center md:justify-between">
        <div className="flex flex-wrap items-center gap-[8px]">
          <BsTerminal
            aria-hidden="true"
            className="shrink-0 text-[20px] text-ink-primary"
          />
          <span className="font-bold text-fg-primary">
            {t('pgHeaderTitle')}
          </span>
          <Badge variant="success">{t('pgHeaderBadge')}</Badge>
          <Badge variant="info" asChild>
            <a
              href="/api/v1/rate/openapi.json"
              target="_blank"
              rel="noopener noreferrer"
            >
              <BsFileEarmarkCode aria-hidden="true" /> OpenAPI 3.1 JSON
            </a>
          </Badge>
        </div>
        <div className="flex flex-wrap items-center gap-[8px]">
          <Button
            type="button"
            variant="outline"
            size="sm"
            wrap
            onClick={handleCopyApiCatalogMarkdown}
            data-testid="copy-api-catalog-md-btn"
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
            className="flex flex-wrap gap-[8px]"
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
                  wrap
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
              <BsLightningChargeFill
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
            <select
              value={customMethod}
              onChange={(e) =>
                setCustomMethod(e.target.value as 'GET' | 'POST')
              }
              className="h-10 shrink-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-input-border)] bg-elevated px-[12px] text-[14px] font-bold text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring sm:w-[105px]"
              aria-label={t('pgHttpMethodAria')}
            >
              <option value="GET">GET</option>
              <option value="POST">POST</option>
            </select>
            <Input
              type="text"
              value={customPath}
              onChange={(e) => setCustomPath(e.target.value)}
              className="w-full font-mono sm:w-auto sm:flex-1"
              placeholder="/api/v1/rate/products?limit=5"
              aria-label={t('pgEndpointPathAria')}
            />
            <Button
              type="submit"
              variant="primary"
              disabled={isLoading}
              className="shrink-0 px-[20px]"
            >
              <BsPlayFill aria-hidden="true" className="text-[18px]" />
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
                onChange={(e) => setRequestBody(e.target.value)}
                className="w-full min-w-0 rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-[var(--rate-input-border)] bg-surface p-[12px] font-mono text-[13px] text-fg-primary placeholder:text-fg-muted focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus-ring"
                placeholder='{"userConsentOptIn": true, ...}'
              />
            </div>
          )}
        </form>

        {/* cURL / Fetch / Python Snippet & Telemetry Bar */}
        <div className="grid grid-cols-1 gap-[16px] lg:grid-cols-12">
          <div className="lg:col-span-5">
            <div className="h-full rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px] text-fg-primary">
              <div className="mb-[10px] flex flex-wrap items-center justify-between gap-[8px]">
                <div className="flex flex-wrap items-center gap-[8px]">
                  <span
                    id={`${fieldId}-code`}
                    className="inline-flex items-center gap-[4px] text-[13px] font-semibold text-fg-secondary"
                  >
                    <BsCodeSlash aria-hidden="true" /> {t('pgCodeLabel')}
                  </span>
                  <div
                    className="inline-flex flex-wrap gap-[4px]"
                    role="group"
                    aria-labelledby={`${fieldId}-code`}
                  >
                    <Button
                      type="button"
                      size="sm"
                      variant={snippetMode === 'curl' ? 'primary' : 'outline'}
                      aria-pressed={snippetMode === 'curl'}
                      onClick={() => setSnippetMode('curl')}
                    >
                      cURL
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={snippetMode === 'fetch' ? 'primary' : 'outline'}
                      aria-pressed={snippetMode === 'fetch'}
                      onClick={() => setSnippetMode('fetch')}
                    >
                      TS fetch()
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={snippetMode === 'python' ? 'primary' : 'outline'}
                      aria-pressed={snippetMode === 'python'}
                      onClick={() => setSnippetMode('python')}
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
                >
                  {copiedSnippet ? (
                    <>
                      <BsCheck2 aria-hidden="true" /> {t('pgCopiedBtn')}
                    </>
                  ) : (
                    <>
                      <BsClipboard aria-hidden="true" /> {t('pgCopyBtn')}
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
            <div className="h-full rounded-[10px] border-[1px] border-solid border-border-subtle bg-elevated p-[16px] text-fg-primary">
              <div className="mb-[10px] flex flex-wrap items-center justify-between gap-[8px] border-b-[1px] border-solid border-border-subtle pb-[8px]">
                <span className="text-[13px] font-semibold text-fg-secondary">
                  {t('pgResponsePayloadTitle')}
                </span>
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
                    onClick={handleCopyResponseJson}
                    data-testid="copy-api-response-btn"
                  >
                    {copiedResponse ? t('pgCopyJsonDone') : t('pgCopyJsonBtn')}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={handleDownloadResponseJson}
                    data-testid="download-api-response-btn"
                  >
                    {t('pgDownloadJsonBtn')}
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
