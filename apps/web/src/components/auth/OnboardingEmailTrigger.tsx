'use client';

import { useEffect } from 'react';
import { usePathname } from 'next/navigation';

export const ONBOARDING_TRIGGER_STORAGE_PREFIX = 'rate:onboarding-welcome:v1:';
export const ONBOARDING_WELCOME_ENDPOINT = '/api/v1/rate/onboarding/welcome';

export type ClientOnboardingLocale = 'vi' | 'en' | 'cs';

const SUPABASE_AUTH_COOKIE_RE =
  /(?:^|;\s*)sb-[a-z0-9_-]{1,64}-auth-token(?:\.\d{1,3})?=[^;\s]/i;
const NEXT_LOCALE_COOKIE_RE = /(?:^|;\s*)NEXT_LOCALE=([^;\s]+)/i;
const USER_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const attemptedUserIds = new Set<string>();

export function hasSupabaseSessionCookie(
  cookieHeader: string | null | undefined
): boolean {
  if (typeof cookieHeader !== 'string' || cookieHeader.length === 0) {
    return false;
  }
  return SUPABASE_AUTH_COOKIE_RE.test(cookieHeader);
}

function normalizeClientLocaleCandidate(
  raw: string | null | undefined
): ClientOnboardingLocale | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return null;
  if (
    cleaned === 'cs' ||
    cleaned.startsWith('cs-') ||
    cleaned.startsWith('cs_')
  ) {
    return 'cs';
  }
  if (
    cleaned === 'en' ||
    cleaned.startsWith('en-') ||
    cleaned.startsWith('en_')
  ) {
    return 'en';
  }
  if (
    cleaned === 'vi' ||
    cleaned.startsWith('vi-') ||
    cleaned.startsWith('vi_')
  ) {
    return 'vi';
  }
  return null;
}

export function resolveClientOnboardingLocale(input?: {
  cookieHeader?: string | null;
  htmlLang?: string | null;
  navigatorLanguage?: string | null;
}): ClientOnboardingLocale {
  const cookieHeader = input?.cookieHeader ?? '';
  const cookieMatch = NEXT_LOCALE_COOKIE_RE.exec(cookieHeader);
  if (cookieMatch?.[1]) {
    let decoded = cookieMatch[1];
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      // Keep raw cookie value if percent-decoding fails.
    }
    const fromCookie = normalizeClientLocaleCandidate(decoded);
    if (fromCookie) return fromCookie;
  }

  const fromHtml = normalizeClientLocaleCandidate(input?.htmlLang);
  if (fromHtml) return fromHtml;

  const fromNav = normalizeClientLocaleCandidate(input?.navigatorLanguage);
  if (fromNav) return fromNav;

  return 'vi';
}

export function getOnboardingTriggerStorageKey(userId: string): string {
  return `${ONBOARDING_TRIGGER_STORAGE_PREFIX}${userId}`;
}

export interface OnboardingTriggerStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface OnboardingTriggerUser {
  id?: string | null;
  email?: string | null;
  email_confirmed_at?: string | null;
}

export interface TriggerOnboardingEmailOptions {
  user: OnboardingTriggerUser | null | undefined;
  locale: ClientOnboardingLocale;
  storage?: OnboardingTriggerStorage | null;
  memoryCache?: Set<string>;
  fetchImpl?: typeof fetch;
}

export async function triggerOnboardingEmailOnce(
  options: TriggerOnboardingEmailOptions
): Promise<'triggered' | 'skipped'> {
  const userId =
    typeof options.user?.id === 'string' ? options.user.id.trim() : '';
  const email =
    typeof options.user?.email === 'string' ? options.user.email.trim() : '';
  const confirmedAt =
    typeof options.user?.email_confirmed_at === 'string'
      ? options.user.email_confirmed_at.trim()
      : '';

  if (!USER_ID_RE.test(userId) || !email || !confirmedAt) {
    return 'skipped';
  }

  const cache = options.memoryCache ?? attemptedUserIds;
  if (cache.has(userId)) {
    return 'skipped';
  }

  const storageKey = getOnboardingTriggerStorageKey(userId);
  const storage = options.storage;
  if (storage) {
    try {
      if (storage.getItem(storageKey) === '1') {
        cache.add(userId);
        return 'skipped';
      }
    } catch {
      // Ignore storage access failures in private/restricted browsers.
    }
  }

  // Mark attempted before network I/O to deduplicate StrictMode double-mounts
  // and concurrent route transitions without ever blocking the UI.
  cache.add(userId);
  if (storage) {
    try {
      storage.setItem(storageKey, '1');
    } catch {
      // Ignore quota/security errors.
    }
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    await fetchImpl(ONBOARDING_WELCOME_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ locale: options.locale }),
      credentials: 'same-origin',
      redirect: 'error',
      keepalive: true,
    });
  } catch {
    // Non-blocking best-effort trigger: never surface errors to the user UI.
  }

  return 'triggered';
}

function scheduleNonBlocking(task: () => void): () => void {
  if (typeof window === 'undefined') {
    return () => {};
  }
  const win = window as Window & {
    requestIdleCallback?: (
      cb: () => void,
      opts?: { timeout: number }
    ) => number;
    cancelIdleCallback?: (id: number) => void;
  };

  if (typeof win.requestIdleCallback === 'function') {
    const id = win.requestIdleCallback(task, { timeout: 2_000 });
    return () => {
      try {
        win.cancelIdleCallback?.(id);
      } catch {
        // Ignore cleanup failures.
      }
    };
  }

  const timerId = window.setTimeout(task, 0);
  return () => {
    window.clearTimeout(timerId);
  };
}

/**
 * Non-blocking first-login trigger for Rate.vn standalone onboarding email
 * (DOS/Rate#4427). Only dynamically loads the Supabase browser client when an
 * auth cookie is present, and deduplicates per user in sessionStorage.
 */
export function OnboardingEmailTrigger() {
  const pathname = usePathname();

  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (!hasSupabaseSessionCookie(document.cookie)) return;

    let cancelled = false;
    const cancelSchedule = scheduleNonBlocking(() => {
      if (cancelled) return;
      void (async () => {
        try {
          const { getBrowserSupabase } = await import('@/lib/supabase/browser');
          if (cancelled) return;
          const supabase = getBrowserSupabase();
          const { data, error } = await supabase.auth.getSession();
          if (cancelled || error || !data.session?.user) return;

          const locale = resolveClientOnboardingLocale({
            cookieHeader: document.cookie,
            htmlLang: document.documentElement?.lang,
            navigatorLanguage:
              typeof navigator !== 'undefined' ? navigator.language : null,
          });

          let storage: OnboardingTriggerStorage | null = null;
          try {
            storage = window.sessionStorage;
          } catch {
            storage = null;
          }

          await triggerOnboardingEmailOnce({
            user: data.session.user,
            locale,
            storage,
          });
        } catch {
          // Swallow all errors so auth/navigation is never affected.
        }
      })();
    });

    return () => {
      cancelled = true;
      cancelSchedule();
    };
  }, [pathname]);

  return null;
}
