'use client';

import { Suspense, lazy, useEffect, useSyncExternalStore } from 'react';
import { useTranslations } from 'next-intl';
import { SpriteIcon } from '@/components/elementary/IconSprite';

export const ASSISTANT_SIDEBAR_ID = 'rate-assistant-sidebar';
export const ASSISTANT_DESKTOP_WIDTH_PX = 380;
export const ASSISTANT_DESKTOP_MIN_WIDTH_PX = 1680;
export const ASSISTANT_WIDTH_CSS_VAR = '--rate-assistant-width';
export const MAX_ASSISTANT_PREFILL_PROMPT_LEN = 2_000;

const LONE_SURROGATE_GLOBAL_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const PREFILL_CTRL_CHARS_RE =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]+/g;

const LazyAssistantSidebar = lazy(() => import('./AssistantSidebar'));

let assistantOpen = false;
let pendingPrompt: string | null = null;
const openListeners = new Set<() => void>();
const promptListeners = new Set<() => void>();

function sliceUtf16SafeLocal(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value;
  let end = maxLen;
  const lastCode = value.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return end > 0 ? value.slice(0, end) : '';
}

export function sanitizeAssistantPrefillPrompt(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const normalized = raw
    .replace(/\r\n?/g, '\n')
    .replace(LONE_SURROGATE_GLOBAL_RE, '')
    .replace(PREFILL_CTRL_CHARS_RE, '')
    .trim();
  if (!normalized) return null;
  const bounded = sliceUtf16SafeLocal(
    normalized,
    MAX_ASSISTANT_PREFILL_PROMPT_LEN
  ).trim();
  return bounded.length > 0 ? bounded : null;
}

function notifyOpenListeners(): void {
  for (const listener of Array.from(openListeners)) {
    try {
      listener();
    } catch {
      // Isolate subscriber errors so remaining listeners still receive updates.
    }
  }
}

function notifyPromptListeners(): void {
  for (const listener of Array.from(promptListeners)) {
    try {
      listener();
    } catch {
      // Isolate subscriber errors so remaining listeners still receive updates.
    }
  }
}

export function isRateAssistantEnabled(): boolean {
  return process.env.NEXT_PUBLIC_RATE_ASSISTANT_ENABLED === 'true';
}

export function getAssistantOpenSnapshot(): boolean {
  return assistantOpen;
}

export function getAssistantServerSnapshot(): boolean {
  return false;
}

export function subscribeAssistantOpen(listener: () => void): () => void {
  openListeners.add(listener);
  return () => {
    openListeners.delete(listener);
  };
}

export function openAssistant(): void {
  if (!isRateAssistantEnabled() || assistantOpen) return;
  assistantOpen = true;
  notifyOpenListeners();
}

export function subscribeAssistantPrompt(listener: () => void): () => void {
  promptListeners.add(listener);
  return () => {
    promptListeners.delete(listener);
  };
}

export function peekAssistantPendingPrompt(): string | null {
  return pendingPrompt;
}

export function consumeAssistantPendingPrompt(): string | null {
  const value = pendingPrompt;
  pendingPrompt = null;
  return value;
}

/**
 * Queues a bounded, sanitized prompt for the composer (without auto-sending)
 * and opens the DOS Claw sidebar. Preserves `openAssistant()` behavior.
 */
export function openAssistantWithPrompt(prompt: unknown): boolean {
  if (!isRateAssistantEnabled()) return false;
  const sanitized = sanitizeAssistantPrefillPrompt(prompt);
  if (sanitized !== null) {
    pendingPrompt = sanitized;
    notifyPromptListeners();
  }
  openAssistant();
  return sanitized !== null;
}

export function closeAssistant(): void {
  if (!assistantOpen) return;
  assistantOpen = false;
  notifyOpenListeners();
}

export function toggleAssistant(): void {
  if (!isRateAssistantEnabled()) return;
  assistantOpen = !assistantOpen;
  notifyOpenListeners();
}

export function resetAssistantStoreForTests(): void {
  assistantOpen = false;
  pendingPrompt = null;
  openListeners.clear();
  promptListeners.clear();
}

export function isAssistantShortcutEvent(event: {
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly repeat?: boolean;
}): boolean {
  if (event.repeat || event.altKey || event.shiftKey) return false;
  if (!event.metaKey && !event.ctrlKey) return false;
  return event.key.toLowerCase() === 'j';
}

export interface AssistantTriggerProps {
  readonly compact?: boolean;
  readonly className?: string;
  readonly onActivated?: () => void;
}

/**
 * Tiny Navbar trigger for DOS Claw. Renders nothing when
 * `NEXT_PUBLIC_RATE_ASSISTANT_ENABLED !== 'true'`, adding 0 bytes to SSR HTML
 * and never importing the sidebar bundle while closed.
 */
export function AssistantTrigger({
  compact = false,
  className,
  onActivated,
}: AssistantTriggerProps) {
  const t = useTranslations('rate.assistant');
  const open = useSyncExternalStore(
    subscribeAssistantOpen,
    getAssistantOpenSnapshot,
    getAssistantServerSnapshot
  );

  if (!isRateAssistantEnabled()) {
    return null;
  }

  const handleClick = () => {
    onActivated?.();
    toggleAssistant();
  };

  if (compact) {
    return (
      <button
        type="button"
        data-testid="assistant-trigger-btn"
        aria-label={t('btnAria')}
        aria-controls={ASSISTANT_SIDEBAR_ID}
        aria-expanded={open}
        onClick={handleClick}
        className={
          className ??
          'inline-flex min-h-[36px] min-w-[36px] cursor-pointer items-center justify-center rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface p-[0px] text-crimson transition-colors hover:border-[var(--rate-crimson-text)] hover:bg-[var(--rate-brand-bg)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring'
        }
      >
        <SpriteIcon name="starFill" aria-hidden="true" />
      </button>
    );
  }

  return (
    <button
      type="button"
      data-testid="assistant-trigger-btn"
      aria-label={t('btn')}
      title={t('btnAria')}
      aria-controls={ASSISTANT_SIDEBAR_ID}
      aria-expanded={open}
      onClick={handleClick}
      className={
        className ??
        'inline-flex min-h-[36px] cursor-pointer items-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-strong bg-surface px-[8px] py-[4px] text-[13px] font-semibold whitespace-nowrap text-fg-primary transition-colors hover:border-[var(--rate-crimson-text)] hover:bg-[var(--rate-brand-bg)] hover:text-crimson focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring min-[1400px]:px-[10px]'
      }
    >
      <SpriteIcon
        name="starFill"
        aria-hidden="true"
        className="shrink-0 text-crimson"
      />
      <span className="hidden xl:inline">{t('btn')}</span>
    </button>
  );
}

/**
 * Lazy host mounted once in PageShell. Always closed on SSR and initial paint
 * (0.000 CLS); registers Cmd+J / Ctrl+J only when enabled and imports
 * `AssistantSidebar` strictly on demand.
 */
export default function LazyAssistantHost() {
  const enabled = isRateAssistantEnabled();
  const open = useSyncExternalStore(
    subscribeAssistantOpen,
    getAssistantOpenSnapshot,
    getAssistantServerSnapshot
  );

  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isAssistantShortcutEvent(event)) return;
      event.preventDefault();
      toggleAssistant();
    };
    try {
      document.addEventListener('keydown', onKeyDown);
    } catch {
      return;
    }
    return () => {
      try {
        document.removeEventListener('keydown', onKeyDown);
      } catch {
        // Ignore cleanup errors in restricted DOM environments.
      }
    };
  }, [enabled]);

  if (!enabled || !open) {
    return null;
  }

  return (
    <Suspense fallback={null}>
      <LazyAssistantSidebar onClose={closeAssistant} />
    </Suspense>
  );
}
