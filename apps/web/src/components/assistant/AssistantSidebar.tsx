'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { IntentLink } from '@/components/elementary/IntentLink';
import { SpriteIcon } from '@/components/elementary/IconSprite';
import { subscribeCompareTray } from '@/components/compare/compare-tray';
import {
  isPlainRecord,
  readSafeOwnProp,
  safeIsArray,
  sliceUtf16Safe,
  stripLoneSurrogates,
} from '@/lib/client-guards';
import { cancelUnreadResponseBody } from '@/lib/fetch-response';
import { inertOutside, tabbableIn, wrapFocusTarget } from '@/lib/focus-trap';
import { usePathname } from '@/lib/navigation';
import {
  extractAssistantPageContext,
  getAssistantContextLabel,
  getAssistantQuickPrompts,
  type AssistantPageContext,
} from './assistant-context';
import { AssistantMarkdown } from './assistant-markdown';
import {
  ASSISTANT_DESKTOP_MIN_WIDTH_PX,
  ASSISTANT_DESKTOP_WIDTH_PX,
  ASSISTANT_SIDEBAR_ID,
  ASSISTANT_WIDTH_CSS_VAR,
} from './LazyAssistantHost';
import styles from './AssistantSidebar.module.css';

const DESKTOP_PUSH_QUERY = `(min-width: ${ASSISTANT_DESKTOP_MIN_WIDTH_PX}px)`;
const SESSION_STORAGE_KEY = 'rate_assistant_session_v1';
export const ASSISTANT_OPEN_DATA_ATTR = 'data-rate-assistant-open';
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]{4,256}$/;
const SAFE_RUN_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_USER_MESSAGE_LEN = 2_000;
const MAX_CHAT_MESSAGES = 40;
const PAGE_CONTEXT_OPEN_MARKER = '[PAGE_CONTEXT_JSON]';
const PAGE_CONTEXT_CLOSE_MARKER = '[/PAGE_CONTEXT_JSON]';

export interface AssistantChatMessage {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  readonly content: string;
}

export type AssistantNoticeKind =
  | 'guest_quota'
  | 'guest_global_quota'
  | 'user_quota'
  | 'global_quota'
  | 'quota_unavailable'
  | 'restarting'
  | 'generic';

export interface AssistantSseEvent {
  readonly event: string;
  readonly data: unknown;
}

function safeParseJson(raw: string): unknown {
  if (!raw || raw.length > 131_072) return null;
  try {
    return JSON.parse(raw, (key, value) => {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        return undefined;
      }
      return value;
    });
  } catch {
    return null;
  }
}

export function extractAssistantSessionId(payload: unknown): string | null {
  if (!isPlainRecord(payload)) return null;
  const candidates: unknown[] = [
    readSafeOwnProp(payload, 'sessionId'),
    readSafeOwnProp(payload, 'session_id'),
    readSafeOwnProp(payload, 'id'),
  ];
  const nestedSession = readSafeOwnProp(payload, 'session');
  if (isPlainRecord(nestedSession)) {
    candidates.push(
      readSafeOwnProp(nestedSession, 'sessionId'),
      readSafeOwnProp(nestedSession, 'id')
    );
  }
  const nestedData = readSafeOwnProp(payload, 'data');
  if (isPlainRecord(nestedData)) {
    candidates.push(
      readSafeOwnProp(nestedData, 'sessionId'),
      readSafeOwnProp(nestedData, 'session_id'),
      readSafeOwnProp(nestedData, 'id')
    );
  }
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (SAFE_SESSION_ID_RE.test(trimmed)) {
        return trimmed;
      }
    }
  }
  return null;
}

export function extractAssistantCallerTier(
  payload: unknown
): 'guest' | 'user' | null {
  if (!isPlainRecord(payload)) return null;
  const nestedData = readSafeOwnProp(payload, 'data');
  const candidates: unknown[] = [
    isPlainRecord(nestedData) ? readSafeOwnProp(nestedData, 'tier') : undefined,
    readSafeOwnProp(payload, 'tier'),
  ];
  for (const candidate of candidates) {
    if (candidate === 'guest' || candidate === 'user') {
      return candidate;
    }
  }
  return null;
}

function readErrorMeta(
  errObj: Record<string, unknown> | null,
  rootObj: Record<string, unknown> | null,
  key: string
): unknown {
  if (errObj) {
    const val = readSafeOwnProp(errObj, key);
    if (val !== undefined) return val;
  }
  if (rootObj && rootObj !== errObj) {
    return readSafeOwnProp(rootObj, key);
  }
  return undefined;
}

export function classifyAssistantHttpError(
  status: number,
  body: unknown,
  fallbackTier?: 'guest' | 'user' | null
): AssistantNoticeKind {
  const rec = isPlainRecord(body) ? body : null;
  const nestedErr = rec ? readSafeOwnProp(rec, 'error') : null;
  const errObj = isPlainRecord(nestedErr) ? nestedErr : null;
  if (status === 503) {
    const code = readErrorMeta(errObj, rec, 'code');
    if (code === 'QUOTA_STORE_UNAVAILABLE') {
      return 'quota_unavailable';
    }
    return 'restarting';
  }
  if (status === 429) {
    const code = readErrorMeta(errObj, rec, 'code');
    const quotaScope = readErrorMeta(errObj, rec, 'quotaScope');
    if (code === 'GLOBAL_QUOTA_EXCEEDED' || quotaScope === 'global_daily') {
      return 'global_quota';
    }
    if (
      code === 'GUEST_GLOBAL_QUOTA_EXCEEDED' ||
      quotaScope === 'guest_global_daily'
    ) {
      return 'guest_global_quota';
    }
    const authenticated = readErrorMeta(errObj, rec, 'authenticated');
    const canSignIn = readErrorMeta(errObj, rec, 'canSignIn');
    const loginUnlocks = readErrorMeta(errObj, rec, 'loginUnlocksHigherQuota');
    const isGuest = readErrorMeta(errObj, rec, 'isGuest');
    const tier = readErrorMeta(errObj, rec, 'tier') ?? fallbackTier;
    const limit = readErrorMeta(errObj, rec, 'limit');
    if (
      authenticated === true ||
      canSignIn === false ||
      loginUnlocks === false ||
      isGuest === false ||
      tier === 'user' ||
      tier === 'authenticated' ||
      tier === 'member' ||
      limit === 50
    ) {
      return 'user_quota';
    }
    return 'guest_quota';
  }
  return 'generic';
}

export function parseAssistantSseChunk(buffer: string): {
  readonly events: AssistantSseEvent[];
  readonly rest: string;
} {
  const normalized = buffer.replace(/\r\n/g, '\n');
  const frames = normalized.split('\n\n');
  const rest = frames.pop() ?? '';
  const events: AssistantSseEvent[] = [];

  for (const frame of frames) {
    if (!frame.trim()) continue;
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const rawLine of frame.split('\n')) {
      if (!rawLine || rawLine.startsWith(':')) continue;
      const colonIdx = rawLine.indexOf(':');
      if (colonIdx === -1) continue;
      const field = rawLine.slice(0, colonIdx).trim();
      let value = rawLine.slice(colonIdx + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event' && value.trim()) {
        eventName = value.trim();
      } else if (field === 'data') {
        dataLines.push(value);
      }
    }
    if (dataLines.length === 0) continue;
    const joined = dataLines.join('\n');
    if (joined === '[DONE]') {
      events.push({ event: 'session.status_idle', data: null });
      continue;
    }
    const parsed = safeParseJson(joined);
    const resolvedEvent =
      isPlainRecord(parsed) &&
      typeof readSafeOwnProp(parsed, 'type') === 'string'
        ? String(readSafeOwnProp(parsed, 'type'))
        : eventName;
    events.push({
      event: resolvedEvent,
      data: parsed ?? joined,
    });
  }

  return { events, rest };
}

function extractContentBlockText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (safeIsArray(value)) {
    const parts: string[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      if (!isPlainRecord(item)) continue;
      const blockType = readSafeOwnProp(item, 'type');
      if (blockType !== undefined && blockType !== 'text') continue;
      const text = readSafeOwnProp(item, 'text');
      if (typeof text === 'string' && text.length > 0) {
        parts.push(text);
      }
    }
    return parts.join('');
  }
  return '';
}

function readEventText(data: unknown): string {
  const direct = extractContentBlockText(data);
  if (direct) return direct;
  if (!isPlainRecord(data)) return '';
  for (const key of ['delta', 'text', 'content', 'message']) {
    const val = readSafeOwnProp(data, key);
    const extracted = extractContentBlockText(val);
    if (extracted) return extracted;
    if (isPlainRecord(val)) {
      const nestedContent = extractContentBlockText(
        readSafeOwnProp(val, 'content') ?? readSafeOwnProp(val, 'text')
      );
      if (nestedContent) return nestedContent;
    }
  }
  for (const containerKey of ['payload', 'data']) {
    const nested = readSafeOwnProp(data, containerKey);
    if (isPlainRecord(nested)) {
      for (const key of ['delta', 'text', 'content', 'message']) {
        const val = readSafeOwnProp(nested, key);
        const extracted = extractContentBlockText(val);
        if (extracted) return extracted;
      }
    }
  }
  return '';
}

function readEventRunId(data: unknown): string | null {
  if (!isPlainRecord(data)) return null;
  const candidates: unknown[] = [
    readSafeOwnProp(data, 'run_id'),
    readSafeOwnProp(data, 'runId'),
  ];
  const nestedPayload = readSafeOwnProp(data, 'payload');
  if (isPlainRecord(nestedPayload)) {
    candidates.push(
      readSafeOwnProp(nestedPayload, 'run_id'),
      readSafeOwnProp(nestedPayload, 'runId')
    );
  }
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (SAFE_RUN_ID_RE.test(trimmed) && !trimmed.includes('..')) {
        return trimmed;
      }
    }
  }
  return null;
}

function stripLeadingPageContextFrame(raw: string): string {
  const trimmed = raw.trimStart();
  if (!trimmed.startsWith(PAGE_CONTEXT_OPEN_MARKER)) {
    return raw;
  }
  const closeIdx = trimmed.indexOf(
    PAGE_CONTEXT_CLOSE_MARKER,
    PAGE_CONTEXT_OPEN_MARKER.length
  );
  if (closeIdx === -1) {
    return raw;
  }
  return trimmed
    .slice(closeIdx + PAGE_CONTEXT_CLOSE_MARKER.length)
    .replace(/^\s+/, '');
}

export function parseAssistantHistoryEvents(
  payload: unknown
): AssistantChatMessage[] {
  let rawList: unknown = null;
  if (safeIsArray(payload)) {
    rawList = payload;
  } else if (isPlainRecord(payload)) {
    const dataProp = readSafeOwnProp(payload, 'data');
    if (safeIsArray(dataProp)) {
      rawList = dataProp;
    } else if (isPlainRecord(dataProp)) {
      rawList =
        readSafeOwnProp(dataProp, 'events') ??
        readSafeOwnProp(dataProp, 'data');
    } else {
      rawList = readSafeOwnProp(payload, 'events');
    }
  }
  if (!safeIsArray(rawList)) return [];

  const messages: AssistantChatMessage[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const entry = rawList[i];
    if (!isPlainRecord(entry)) continue;
    const type = readSafeOwnProp(entry, 'type');
    let role: 'user' | 'assistant' | null = null;
    if (type === 'user.message') {
      role = 'user';
    } else if (type === 'agent.message') {
      role = 'assistant';
    }
    if (!role) continue;

    const rawText = stripLoneSurrogates(readEventText(entry));
    const displayText =
      role === 'user' ? stripLeadingPageContextFrame(rawText) : rawText;
    const cleaned = displayText.trim();
    if (!cleaned) continue;

    const rawId = readSafeOwnProp(entry, 'id');
    const id =
      typeof rawId === 'string' && rawId.trim().length > 0
        ? `hist_${rawId.trim().slice(0, 64)}`
        : `hist_${role}_${i}`;
    messages.push({ id, role, content: cleaned });
  }

  return messages.slice(-MAX_CHAT_MESSAGES);
}

export interface AssistantStreamReducerState {
  readonly content: string;
  readonly running: boolean;
  readonly errorKind: AssistantNoticeKind | null;
  readonly runId?: string | null;
  readonly tier?: 'guest' | 'user' | null;
}

export function reduceAssistantSseEvent(
  state: AssistantStreamReducerState,
  ev: AssistantSseEvent
): AssistantStreamReducerState {
  const eventRunId = readEventRunId(ev.data);
  const nextRunId = eventRunId ?? state.runId;

  switch (ev.event) {
    case 'agent.message_delta': {
      const delta = readEventText(ev.data);
      return {
        ...state,
        content: state.content + delta,
        running: true,
        ...(nextRunId !== undefined ? { runId: nextRunId } : {}),
      };
    }
    case 'agent.message_snapshot':
    case 'agent.message': {
      const fullText = readEventText(ev.data);
      return {
        ...state,
        content: fullText || state.content,
        running: ev.event === 'agent.message_snapshot' ? state.running : false,
        ...(nextRunId !== undefined ? { runId: nextRunId } : {}),
      };
    }
    case 'session.status_running':
      return {
        ...state,
        running: true,
        ...(nextRunId !== undefined ? { runId: nextRunId } : {}),
      };
    case 'session.status_idle':
      return { ...state, running: false, runId: null };
    case 'session.error': {
      const rec = isPlainRecord(ev.data) ? ev.data : null;
      const nestedErr = rec ? readSafeOwnProp(rec, 'error') : undefined;
      const errObj = isPlainRecord(nestedErr) ? nestedErr : null;
      const code =
        (rec ? readSafeOwnProp(rec, 'code') : undefined) ??
        (errObj ? readSafeOwnProp(errObj, 'code') : undefined) ??
        (errObj ? readSafeOwnProp(errObj, 'type') : undefined);
      const status =
        (rec ? readSafeOwnProp(rec, 'status') : undefined) ??
        (errObj ? readSafeOwnProp(errObj, 'status') : undefined);
      if (code === 'QUOTA_STORE_UNAVAILABLE') {
        return {
          ...state,
          running: false,
          runId: null,
          errorKind: 'quota_unavailable',
        };
      }
      if (
        status === 503 ||
        code === 'agent_starting' ||
        code === 'AGENT_STARTING' ||
        code === 'ASSISTANT_UNAVAILABLE'
      ) {
        return {
          ...state,
          running: false,
          runId: null,
          errorKind: classifyAssistantHttpError(503, ev.data, state.tier),
        };
      }
      if (
        status === 429 ||
        code === 'RATE_LIMITED' ||
        code === 'GLOBAL_QUOTA_EXCEEDED' ||
        code === 'GUEST_GLOBAL_QUOTA_EXCEEDED' ||
        code === 'UPSTREAM_RATE_LIMITED' ||
        code === 'rate_limit_error'
      ) {
        return {
          ...state,
          running: false,
          runId: null,
          errorKind: classifyAssistantHttpError(429, ev.data, state.tier),
        };
      }
      return { ...state, running: false, runId: null, errorKind: 'generic' };
    }
    default:
      return state;
  }
}

export function applyAssistantViewportOffset(
  isDesktop: boolean,
  root?: HTMLElement | null
): void {
  const target =
    root !== undefined
      ? root
      : typeof document !== 'undefined'
        ? document.documentElement
        : null;
  if (!target?.style) return;
  try {
    target.style.setProperty(
      ASSISTANT_WIDTH_CSS_VAR,
      isDesktop ? `${ASSISTANT_DESKTOP_WIDTH_PX}px` : '0px'
    );
    if (isDesktop) {
      if (typeof target.setAttribute === 'function') {
        target.setAttribute(ASSISTANT_OPEN_DATA_ATTR, 'true');
      }
    } else if (typeof target.removeAttribute === 'function') {
      target.removeAttribute(ASSISTANT_OPEN_DATA_ATTR);
    }
  } catch {
    // Ignore style errors in restricted DOM environments.
  }
}

function createClientId(prefix: string): string {
  try {
    if (
      typeof crypto !== 'undefined' &&
      typeof crypto.randomUUID === 'function'
    ) {
      return `${prefix}_${crypto.randomUUID()}`;
    }
  } catch {
    // Fall back to timestamp + random suffix.
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function sanitizeUserMessage(raw: string): string {
  return stripLoneSurrogates(sliceUtf16Safe(raw, MAX_USER_MESSAGE_LEN))
    .replace(/\r\n?/g, '\n')
    .replace(/[^\n\P{Cc}]/gu, '')
    .trim();
}

function isFocusableVisible(el: HTMLElement | null): el is HTMLElement {
  if (!el || !el.isConnected) return false;
  if (el.closest('[inert]')) return false;
  return el.offsetParent !== null;
}

function restoreTriggerFocus(previousFocus: HTMLElement | null): void {
  if (typeof document === 'undefined') return;
  try {
    if (isFocusableVisible(previousFocus)) {
      previousFocus.focus({ preventScroll: true });
      return;
    }
    const triggers = document.querySelectorAll<HTMLButtonElement>(
      '[data-testid="assistant-trigger-btn"]'
    );
    for (const btn of Array.from(triggers)) {
      if (isFocusableVisible(btn)) {
        btn.focus({ preventScroll: true });
        return;
      }
    }
    const navToggle = document.querySelector<HTMLElement>('.nav-toggle');
    if (isFocusableVisible(navToggle)) {
      navToggle.focus({ preventScroll: true });
      return;
    }
    triggers[0]?.focus({ preventScroll: true });
  } catch {
    // Ignore focus restoration errors.
  }
}

export interface AssistantSidebarProps {
  readonly onClose: () => void;
  readonly initialContext?: AssistantPageContext;
}

export interface AssistantStreamRefs {
  readonly abortRef: { current: AbortController | null };
  readonly sessionIdRef: { current: string | null };
  readonly activeRunIdRef: { current: string | null };
}

export function abortAssistantStreamAndInterrupt(
  refs: AssistantStreamRefs,
  fetchImpl: typeof fetch | undefined = typeof fetch === 'function'
    ? fetch
    : undefined
): boolean {
  const controller = refs.abortRef.current;
  refs.abortRef.current = null;
  controller?.abort();
  const sid = refs.sessionIdRef.current;
  const runId = refs.activeRunIdRef.current;
  refs.activeRunIdRef.current = null;
  if (
    sid &&
    runId &&
    SAFE_SESSION_ID_RE.test(sid) &&
    SAFE_RUN_ID_RE.test(runId) &&
    !runId.includes('..') &&
    typeof fetchImpl === 'function'
  ) {
    try {
      void fetchImpl('/api/v1/rate/assistant/interrupt', {
        method: 'POST',
        credentials: 'same-origin',
        redirect: 'error',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sid, runId }),
      }).catch(() => {
        // Best-effort interrupt notification.
      });
      return true;
    } catch {
      // Ignore synchronous fetch errors during teardown.
    }
  }
  return false;
}

export interface SendAssistantChatMessageOptions {
  readonly rawText: string;
  readonly freshContext: AssistantPageContext;
  readonly abortRef: { current: AbortController | null };
  readonly sessionIdRef: { current: string | null };
  readonly activeRunIdRef: { current: string | null };
  readonly callerTierRef: { current: 'guest' | 'user' | null };
  readonly persistSessionId: (sid: string | null) => void;
  readonly setContext: (ctx: AssistantPageContext) => void;
  readonly setNotice: (notice: AssistantNoticeKind | null) => void;
  readonly setDraft: (updater: string | ((prev: string) => string)) => void;
  readonly setStreaming: (streaming: boolean) => void;
  readonly setMessages: (
    updater:
      | AssistantChatMessage[]
      | ((prev: AssistantChatMessage[]) => AssistantChatMessage[])
  ) => void;
  readonly fetchImpl?: typeof fetch;
}

export async function sendAssistantChatMessage(
  options: SendAssistantChatMessageOptions
): Promise<void> {
  const {
    rawText,
    freshContext,
    abortRef,
    sessionIdRef,
    activeRunIdRef,
    callerTierRef,
    persistSessionId,
    setContext,
    setNotice,
    setDraft,
    setStreaming,
    setMessages,
    fetchImpl = fetch,
  } = options;

  const cleaned = sanitizeUserMessage(rawText);
  if (!cleaned || abortRef.current !== null) return;

  const controller = new AbortController();
  abortRef.current = controller;
  activeRunIdRef.current = null;
  const isStale = () =>
    controller.signal.aborted || abortRef.current !== controller;

  setContext(freshContext);
  setNotice(null);
  setDraft('');
  setStreaming(true);

  const userMsgId = createClientId('u');
  const assistantMsgId = createClientId('a');
  setMessages((prev) =>
    [
      ...prev,
      { id: userMsgId, role: 'user' as const, content: cleaned },
      { id: assistantMsgId, role: 'assistant' as const, content: '' },
    ].slice(-MAX_CHAT_MESSAGES)
  );

  let streamedChars = 0;

  const updateAssistantMessage = (nextText: string) => {
    if (isStale()) return;
    streamedChars = nextText.length;
    setMessages((prev) =>
      prev.map((m) =>
        m.id === assistantMsgId ? { ...m, content: nextText } : m
      )
    );
  };

  const rollbackZeroOutputSend = () => {
    if (isStale() || streamedChars > 0) return;
    setMessages((prev) =>
      prev.filter((m) => m.id !== assistantMsgId && m.id !== userMsgId)
    );
    setDraft((prev) => (prev.trim().length > 0 ? prev : cleaned));
  };

  const createFreshSession = async (): Promise<string | null> => {
    const sessionRes = await fetchImpl('/api/v1/rate/assistant/sessions', {
      method: 'POST',
      credentials: 'same-origin',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pageContext: freshContext }),
      signal: controller.signal,
    });
    if (isStale()) return null;
    if (!sessionRes.ok) {
      const errBody = await sessionRes.json().catch(() => null);
      if (isStale()) return null;
      rollbackZeroOutputSend();
      setNotice(
        classifyAssistantHttpError(
          sessionRes.status,
          errBody,
          callerTierRef.current
        )
      );
      return null;
    }
    const sessionBody: unknown = await sessionRes.json().catch(() => null);
    if (isStale()) return null;
    const createdTier = extractAssistantCallerTier(sessionBody);
    if (createdTier) {
      callerTierRef.current = createdTier;
    }
    const nextSid = extractAssistantSessionId(sessionBody);
    if (!nextSid) {
      rollbackZeroOutputSend();
      setNotice('generic');
      return null;
    }
    persistSessionId(nextSid);
    return nextSid;
  };

  const postAssistantMessage = (targetSid: string) =>
    fetchImpl('/api/v1/rate/assistant/messages', {
      method: 'POST',
      credentials: 'same-origin',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'Idempotency-Key': createClientId('idem'),
      },
      body: JSON.stringify({
        sessionId: targetSid,
        message: cleaned,
        pageContext: freshContext,
      }),
      signal: controller.signal,
    });

  try {
    let sid = sessionIdRef.current;
    const usedCachedSession = Boolean(sid);
    if (!sid) {
      sid = await createFreshSession();
      if (!sid || isStale()) return;
    }

    let msgRes = await postAssistantMessage(sid);
    if (isStale()) return;

    if (usedCachedSession && (msgRes.status === 403 || msgRes.status === 404)) {
      cancelUnreadResponseBody(msgRes);
      persistSessionId(null);
      callerTierRef.current = null;
      sid = await createFreshSession();
      if (!sid || isStale()) return;
      msgRes = await postAssistantMessage(sid);
      if (isStale()) return;
    }

    if (!msgRes.ok) {
      const errBody = await msgRes.json().catch(() => null);
      if (isStale()) return;
      if (msgRes.status === 404 || msgRes.status === 403) {
        persistSessionId(null);
        callerTierRef.current = null;
      }
      rollbackZeroOutputSend();
      setNotice(
        classifyAssistantHttpError(
          msgRes.status,
          errBody,
          callerTierRef.current
        )
      );
      return;
    }

    const contentType = (
      msgRes.headers.get('content-type') ?? ''
    ).toLowerCase();
    if (!msgRes.body || contentType.includes('application/json')) {
      const jsonBody = await msgRes.json().catch(() => null);
      if (isStale()) return;
      const replyText = readEventText(jsonBody);
      if (replyText) {
        updateAssistantMessage(replyText);
      } else {
        rollbackZeroOutputSend();
        setNotice('generic');
      }
      return;
    }

    const reader = msgRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';
    let reducerState: AssistantStreamReducerState = {
      content: '',
      running: true,
      errorKind: null,
      runId: null,
      tier: callerTierRef.current,
    };

    while (true) {
      const { value, done } = await reader.read();
      if (isStale()) {
        void reader.cancel().catch(() => {});
        return;
      }
      if (done) break;
      sseBuffer += decoder.decode(value, { stream: true });
      const { events, rest } = parseAssistantSseChunk(sseBuffer);
      sseBuffer = rest;
      for (const ev of events) {
        reducerState = reduceAssistantSseEvent(
          {
            ...reducerState,
            tier: callerTierRef.current ?? reducerState.tier,
          },
          ev
        );
        if (reducerState.runId !== undefined) {
          activeRunIdRef.current = reducerState.runId;
        }
        if (reducerState.content) {
          updateAssistantMessage(reducerState.content);
        }
        if (reducerState.errorKind) {
          setNotice(reducerState.errorKind);
        }
      }
    }

    sseBuffer += decoder.decode();
    if (!isStale() && sseBuffer.trim()) {
      const { events } = parseAssistantSseChunk(`${sseBuffer}\n\n`);
      for (const ev of events) {
        reducerState = reduceAssistantSseEvent(
          {
            ...reducerState,
            tier: callerTierRef.current ?? reducerState.tier,
          },
          ev
        );
        if (reducerState.runId !== undefined) {
          activeRunIdRef.current = reducerState.runId;
        }
        if (reducerState.content) {
          updateAssistantMessage(reducerState.content);
        }
        if (reducerState.errorKind) {
          setNotice(reducerState.errorKind);
        }
      }
    }

    if (!isStale() && !reducerState.content) {
      rollbackZeroOutputSend();
      if (!reducerState.errorKind) {
        setNotice('generic');
      }
    }
  } catch (err: unknown) {
    const isAbort =
      controller.signal.aborted ||
      abortRef.current !== controller ||
      (err instanceof Error && err.name === 'AbortError') ||
      (isPlainRecord(err) && readSafeOwnProp(err, 'name') === 'AbortError');
    if (!isAbort) {
      rollbackZeroOutputSend();
      setNotice('generic');
    }
  } finally {
    if (abortRef.current === controller) {
      abortRef.current = null;
      activeRunIdRef.current = null;
      setStreaming(false);
    }
  }
}

export default function AssistantSidebar({
  onClose,
  initialContext,
}: AssistantSidebarProps) {
  const t = useTranslations('rate.assistant');
  const locale = useLocale();
  const pathname = usePathname();

  const [isDesktop, setIsDesktop] = useState<boolean>(() => {
    if (
      typeof window === 'undefined' ||
      typeof window.matchMedia !== 'function'
    ) {
      return false;
    }
    try {
      return window.matchMedia(DESKTOP_PUSH_QUERY).matches;
    } catch {
      return false;
    }
  });
  const [context, setContext] = useState<AssistantPageContext>(
    () =>
      initialContext ??
      extractAssistantPageContext(
        typeof window === 'undefined' ? { pathname, locale } : undefined,
        locale
      )
  );
  const [messages, setMessages] = useState<AssistantChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [notice, setNotice] = useState<AssistantNoticeKind | null>(null);

  const panelRef = useRef<HTMLElement>(null);
  const backdropRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const activeRunIdRef = useRef<string | null>(null);
  const callerTierRef = useRef<'guest' | 'user' | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  // Restore saved session id and history lazily after open (never touched on initial page load).
  useEffect(() => {
    let saved: string | null = null;
    try {
      const candidate = window.sessionStorage.getItem(SESSION_STORAGE_KEY);
      if (candidate && SAFE_SESSION_ID_RE.test(candidate)) {
        saved = candidate;
        sessionIdRef.current = candidate;
      }
    } catch {
      // Ignore storage access errors in private browsing contexts.
    }
    if (!saved || typeof fetch !== 'function') return;

    const controller = new AbortController();
    void (async () => {
      try {
        const res = await fetch(
          `/api/v1/rate/assistant/sessions?sessionId=${encodeURIComponent(saved)}`,
          {
            method: 'GET',
            credentials: 'same-origin',
            redirect: 'error',
            headers: { Accept: 'application/json' },
            signal: controller.signal,
          }
        );
        if (controller.signal.aborted) return;
        if (res.status === 400 || res.status === 403 || res.status === 404) {
          if (sessionIdRef.current === saved) {
            sessionIdRef.current = null;
            callerTierRef.current = null;
            try {
              window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
            } catch {
              // Ignore storage access errors.
            }
          }
          return;
        }
        if (!res.ok) return;
        const payload: unknown = await res.json().catch(() => null);
        if (controller.signal.aborted || sessionIdRef.current !== saved) return;
        const restoredTier = extractAssistantCallerTier(payload);
        if (restoredTier) {
          callerTierRef.current = restoredTier;
        }
        const restored = parseAssistantHistoryEvents(payload);
        if (restored.length > 0) {
          setMessages((prev) => (prev.length === 0 ? restored : prev));
        }
      } catch {
        // Ignore transient history fetch errors; user can still send new messages.
      }
    })();

    return () => {
      controller.abort();
    };
  }, []);

  // Track viewport width and coordinate --rate-assistant-width on <html>.
  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      typeof window.matchMedia !== 'function'
    ) {
      return;
    }
    let query: MediaQueryList;
    try {
      query = window.matchMedia(DESKTOP_PUSH_QUERY);
    } catch {
      return;
    }
    const sync = () => {
      const desktop = Boolean(query.matches);
      setIsDesktop(desktop);
      applyAssistantViewportOffset(desktop);
    };
    sync();
    try {
      query.addEventListener('change', sync);
    } catch {
      return () => applyAssistantViewportOffset(false);
    }
    return () => {
      try {
        query.removeEventListener('change', sync);
      } catch {
        // Ignore cleanup errors.
      }
      applyAssistantViewportOffset(false);
    };
  }, []);

  // Refresh page context whenever navigation or the compare tray changes while open.
  useEffect(() => {
    if (initialContext) return;
    const refresh = () => {
      setContext(extractAssistantPageContext(undefined, locale));
    };
    refresh();
    return subscribeCompareTray(refresh);
  }, [pathname, locale, initialContext]);

  const abortActiveStreamAndInterrupt = useCallback(() => {
    abortAssistantStreamAndInterrupt({
      abortRef,
      sessionIdRef,
      activeRunIdRef,
    });
  }, []);

  const handleClose = useCallback(() => {
    abortActiveStreamAndInterrupt();
    onClose();
  }, [abortActiveStreamAndInterrupt, onClose]);

  // Mobile (< 1024px) overlay drawer focus trap and background inerting.
  // Declared before the unmount focus-restoration effect so `restore()` removes
  // `inert` from the page before focus returns to the trigger.
  useEffect(() => {
    const panel = panelRef.current;
    if (isDesktop || !panel) return;
    const backdrop = backdropRef.current;
    const keepLive = backdrop ? [panel, backdrop] : [panel];
    const restore = inertOutside(keepLive);
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Tab' ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
      ) {
        return;
      }
      const items = tabbableIn(panel);
      const active = document.activeElement;
      const target = wrapFocusTarget(
        items,
        active instanceof HTMLElement ? active : null,
        event.shiftKey
      );
      if (!target) return;
      event.preventDefault();
      target.focus();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      restore();
    };
  }, [isDesktop]);

  // Capture focus origin on mount, move focus into the composer, and restore
  // focus on unmount (after inertOutside cleanup has run).
  useEffect(() => {
    try {
      previousFocusRef.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      inputRef.current?.focus({ preventScroll: true });
    } catch {
      // Ignore focus errors in headless environments.
    }
    return () => {
      abortActiveStreamAndInterrupt();
      restoreTriggerFocus(previousFocusRef.current);
    };
  }, [abortActiveStreamAndInterrupt]);

  // Close cleanly on Escape.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      handleClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [handleClose]);

  // Keep latest streamed reply visible.
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    try {
      el.scrollTop = el.scrollHeight;
    } catch {
      // Ignore scroll errors.
    }
  }, [messages, streaming, notice]);

  const persistSessionId = useCallback((sid: string | null) => {
    sessionIdRef.current = sid;
    try {
      if (sid) {
        window.sessionStorage.setItem(SESSION_STORAGE_KEY, sid);
      } else {
        window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
      }
    } catch {
      // Ignore storage access errors.
    }
  }, []);

  const handleStop = useCallback(() => {
    abortActiveStreamAndInterrupt();
    setStreaming(false);
    setMessages((prev) =>
      prev.filter((m) => !(m.role === 'assistant' && m.content.length === 0))
    );
  }, [abortActiveStreamAndInterrupt]);

  const handleNewChat = useCallback(() => {
    abortActiveStreamAndInterrupt();
    setStreaming(false);
    setMessages([]);
    setNotice(null);
    persistSessionId(null);
    try {
      inputRef.current?.focus({ preventScroll: true });
    } catch {
      // Ignore focus errors.
    }
  }, [abortActiveStreamAndInterrupt, persistSessionId]);

  const sendMessage = useCallback(
    async (rawText: string) => {
      const freshContext =
        initialContext ?? extractAssistantPageContext(undefined, locale);
      await sendAssistantChatMessage({
        rawText,
        freshContext,
        abortRef,
        sessionIdRef,
        activeRunIdRef,
        callerTierRef,
        persistSessionId,
        setContext,
        setNotice,
        setDraft,
        setStreaming,
        setMessages,
      });
    },
    [initialContext, locale, persistSessionId]
  );

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void sendMessage(draft);
  };

  const handleComposerKeyDown = (
    event: ReactKeyboardEvent<HTMLTextAreaElement>
  ) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void sendMessage(draft);
    }
  };

  const contextLabel = getAssistantContextLabel(context);
  const quickPrompts = getAssistantQuickPrompts(context);
  const trayCount = context.traySlugs?.length ?? 0;
  const loginHref = `/login?callbackUrl=${encodeURIComponent(context.pathname || '/')}`;

  return (
    <>
      {!isDesktop ? (
        <button
          ref={backdropRef}
          type="button"
          tabIndex={-1}
          className={styles.backdrop}
          aria-label={t('closeAria')}
          data-testid="assistant-backdrop"
          onClick={handleClose}
        />
      ) : null}

      <aside
        ref={panelRef}
        id={ASSISTANT_SIDEBAR_ID}
        data-testid="assistant-sidebar"
        data-layout={isDesktop ? 'push' : 'overlay'}
        role={isDesktop ? 'complementary' : 'dialog'}
        aria-modal={isDesktop ? undefined : true}
        aria-label={t('title')}
        className={styles.panel}
      >
        <div className={styles.header}>
          <div className={styles.titleGroup}>
            <span className={styles.titleIcon} aria-hidden="true">
              <SpriteIcon name="star" aria-hidden="true" />
            </span>
            <h2 className={styles.title}>{t('title')}</h2>
          </div>
          <div className={styles.headerActions}>
            {messages.length > 0 ? (
              <button
                type="button"
                className={styles.iconBtn}
                aria-label={t('newChatAria')}
                onClick={handleNewChat}
              >
                {t('newChat')}
              </button>
            ) : null}
            <button
              type="button"
              className={styles.iconBtn}
              aria-label={t('closeAria')}
              data-testid="assistant-close-btn"
              onClick={handleClose}
            >
              <span aria-hidden="true">✕</span>
            </button>
          </div>
        </div>

        <div className={styles.contextBar} data-testid="assistant-context-bar">
          <span className={styles.contextPill} title={contextLabel}>
            <span>{t('contextPrefix')}</span>
            <span>{contextLabel}</span>
          </span>
          {trayCount > 0 ? (
            <span className={styles.trayBadge}>
              {t('trayCount', { count: trayCount })}
            </span>
          ) : null}
        </div>

        <div
          ref={bodyRef}
          className={styles.body}
          role="log"
          aria-live="polite"
          aria-relevant="additions text"
        >
          {messages.length === 0 ? (
            <div className={styles.emptyState}>
              <p className={styles.emptyHint}>{t('emptyHint')}</p>
              <div
                className={styles.quickPrompts}
                data-testid="assistant-quick-prompts"
              >
                {quickPrompts.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    className={styles.promptChip}
                    disabled={streaming}
                    onClick={() => void sendMessage(prompt)}
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((msg) => (
              <div
                key={msg.id}
                className={`${styles.messageRow} ${
                  msg.role === 'user'
                    ? styles.messageRowUser
                    : styles.messageRowAssistant
                }`}
              >
                {msg.role === 'user' ? (
                  <div className={styles.bubbleUser}>{msg.content}</div>
                ) : (
                  <div className={styles.bubbleAssistant}>
                    {msg.content ? (
                      <AssistantMarkdown
                        content={msg.content}
                        className={styles.markdown}
                        linkClassName={styles.markdownLink}
                      />
                    ) : (
                      <span className={styles.statusRow}>{t('thinking')}</span>
                    )}
                  </div>
                )}
              </div>
            ))
          )}

          {streaming &&
          messages.length > 0 &&
          messages[messages.length - 1]?.content ? (
            <div className={styles.statusRow}>{t('thinking')}</div>
          ) : null}

          {notice === 'guest_quota' ? (
            <div
              className={styles.noticeBanner}
              role="alert"
              data-testid="assistant-guest-quota"
            >
              <span>{t('guestQuota')}</span>
              <IntentLink
                href={loginHref}
                data-slot="link"
                className={styles.noticeCta}
              >
                {t('signInCta')}
              </IntentLink>
            </div>
          ) : null}

          {notice === 'guest_global_quota' ? (
            <div
              className={styles.noticeBanner}
              role="alert"
              data-testid="assistant-guest-global-quota"
            >
              <span>{t('guestGlobalQuota')}</span>
              <IntentLink
                href={loginHref}
                data-slot="link"
                className={styles.noticeCta}
              >
                {t('signInCta')}
              </IntentLink>
            </div>
          ) : null}

          {notice === 'user_quota' ? (
            <div
              className={styles.noticeBanner}
              role="alert"
              data-testid="assistant-user-quota"
            >
              <span>{t('userQuota')}</span>
            </div>
          ) : null}

          {notice === 'global_quota' ? (
            <div
              className={styles.noticeBanner}
              role="alert"
              data-testid="assistant-global-quota"
            >
              <span>{t('globalQuota')}</span>
            </div>
          ) : null}

          {notice === 'quota_unavailable' ? (
            <div
              className={styles.noticeBanner}
              role="alert"
              data-testid="assistant-quota-unavailable"
            >
              <span>{t('quotaUnavailable')}</span>
            </div>
          ) : null}

          {notice === 'restarting' ? (
            <div
              className={styles.noticeBanner}
              role="status"
              data-testid="assistant-restarting"
            >
              <span>{t('restarting')}</span>
            </div>
          ) : null}

          {notice === 'generic' ? (
            <div
              className={`${styles.noticeBanner} ${styles.noticeError}`}
              role="alert"
              data-testid="assistant-error"
            >
              <span>{t('errorGeneric')}</span>
            </div>
          ) : null}
        </div>

        <div className={styles.footer}>
          <form className={styles.composer} onSubmit={handleSubmit}>
            <textarea
              ref={inputRef}
              rows={1}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleComposerKeyDown}
              placeholder={t('placeholder')}
              aria-label={t('placeholder')}
              maxLength={MAX_USER_MESSAGE_LEN}
              disabled={streaming}
              className={styles.textarea}
            />
            {streaming ? (
              <button
                type="button"
                onClick={handleStop}
                data-testid="assistant-stop-btn"
                className={`${styles.submitBtn} ${styles.stopBtn}`}
              >
                {t('stop')}
              </button>
            ) : (
              <button
                type="submit"
                disabled={!draft.trim()}
                data-testid="assistant-send-btn"
                className={styles.submitBtn}
              >
                {t('send')}
              </button>
            )}
          </form>
          <p className={styles.disclaimer}>
            <span>{t('disclaimer')}</span>{' '}
            <IntentLink
              href="/privacy-policy"
              data-slot="link"
              data-testid="assistant-privacy-link"
              className={styles.disclaimerLink}
              onClick={(event) => {
                if (
                  !isDesktop &&
                  !event.defaultPrevented &&
                  event.button === 0 &&
                  !event.metaKey &&
                  !event.ctrlKey &&
                  !event.shiftKey &&
                  !event.altKey
                ) {
                  handleClose();
                }
              }}
            >
              {t('privacy')}
            </IntentLink>
          </p>
        </div>
      </aside>
    </>
  );
}
