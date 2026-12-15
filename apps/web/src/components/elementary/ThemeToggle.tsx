'use client';

import { useSyncExternalStore } from 'react';
import { useTranslations } from 'next-intl';
import {
  SpriteIcon,
  type SpriteIconName,
} from '@/components/elementary/IconSprite';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import {
  applyThemeChoice,
  followSystemTheme,
  readThemeChoice,
  resolveTheme,
  THEME_ATTRIBUTE,
  THEME_CHANGE_EVENT,
  THEME_STORAGE_KEY,
  type ThemeChoice,
} from '@/lib/theme';

const OPTIONS: {
  choice: ThemeChoice;
  labelKey: 'themeLight' | 'themeDark' | 'themeSystem';
  iconName: SpriteIconName;
}[] = [
  { choice: 'light', labelKey: 'themeLight', iconName: 'sunFill' },
  { choice: 'dark', labelKey: 'themeDark', iconName: 'moonStarsFill' },
  { choice: 'system', labelKey: 'themeSystem', iconName: 'circleHalf' },
];

export function sanitizeThemeChoice(value: unknown): ThemeChoice {
  return value === 'light' || value === 'dark' || value === 'system'
    ? value
    : 'system';
}

interface ThemeChoiceSubscription {
  readonly callback: () => void;
}

const themeSubscribers = new Set<ThemeChoiceSubscription>();
let boundThemeWindow: Window | null = null;
let stopFollowingSystemTheme: (() => void) | null = null;
let themeStoreChoice: ThemeChoice | null = null;

function notifyThemeSubscribers(): void {
  const snapshot = Array.from(themeSubscribers);
  for (let i = 0; i < snapshot.length; i += 1) {
    const subscription = snapshot[i]!;
    if (!themeSubscribers.has(subscription)) continue;
    try {
      subscription.callback();
    } catch {
      // Isolate subscriber errors so remaining controls stay synchronized.
    }
  }
}

function handleThemeChangeEvent(event: Event): void {
  if (boundThemeWindow === null || themeSubscribers.size === 0) return;
  let detail: unknown;
  try {
    detail = (event as CustomEvent<unknown>).detail;
  } catch {
    return;
  }
  const next = sanitizeThemeChoice(detail);
  themeStoreChoice = next;
  notifyThemeSubscribers();
}

function handleThemeStorageEvent(event: Event): void {
  if (boundThemeWindow === null || themeSubscribers.size === 0) return;
  let storageKey: string | null | undefined;
  try {
    if (event && typeof event === 'object' && 'key' in event) {
      storageKey = (event as StorageEvent).key;
    }
  } catch {
    return;
  }
  if (storageKey !== THEME_STORAGE_KEY && storageKey !== null) {
    return;
  }
  const next = sanitizeThemeChoice(readThemeChoice());
  applyThemeChoice(next);
  // Keep subscribers synchronized even if CustomEvent/dispatchEvent was blocked.
  if (
    boundThemeWindow !== null &&
    themeSubscribers.size > 0 &&
    themeStoreChoice !== next
  ) {
    themeStoreChoice = next;
    notifyThemeSubscribers();
  }
}

function ensureInitialThemeAttribute(choice: ThemeChoice): void {
  // A 404 is served as Next's error shell and its <head> script, inserted
  // by React, never runs: set the theme here, after the first paint.
  try {
    if (typeof document === 'undefined' || document === null) return;
    const root = document.documentElement;
    if (root && !root.hasAttribute(THEME_ATTRIBUTE)) {
      root.setAttribute(THEME_ATTRIBUTE, resolveTheme(choice));
    }
  } catch {
    // Ignore detached DOM or throwing DOM access.
  }
}

function detachThemeStoreListeners(): void {
  const targetWindow = boundThemeWindow;
  const stopFollowing = stopFollowingSystemTheme;
  boundThemeWindow = null;
  stopFollowingSystemTheme = null;
  themeStoreChoice = null;
  if (targetWindow) {
    try {
      targetWindow.removeEventListener(
        THEME_CHANGE_EVENT,
        handleThemeChangeEvent
      );
    } catch {
      // Ignore cleanup errors.
    }
    try {
      targetWindow.removeEventListener('storage', handleThemeStorageEvent);
    } catch {
      // Ignore cleanup errors.
    }
  }
  if (stopFollowing) {
    try {
      stopFollowing();
    } catch {
      // Ignore matchMedia cleanup errors.
    }
  }
}

function attachThemeStoreListeners(targetWindow: Window): boolean {
  if (boundThemeWindow === targetWindow && themeStoreChoice !== null) {
    return true;
  }
  if (boundThemeWindow !== null) {
    detachThemeStoreListeners();
    themeSubscribers.clear();
  }
  const initialChoice = sanitizeThemeChoice(readThemeChoice());
  ensureInitialThemeAttribute(initialChoice);
  let changeAttached = false;
  let storageAttached = false;
  try {
    targetWindow.addEventListener(THEME_CHANGE_EVENT, handleThemeChangeEvent);
    changeAttached = true;
    targetWindow.addEventListener('storage', handleThemeStorageEvent);
    storageAttached = true;
    themeStoreChoice = initialChoice;
    stopFollowingSystemTheme = followSystemTheme(
      () => themeStoreChoice ?? 'system'
    );
    boundThemeWindow = targetWindow;
    return true;
  } catch {
    if (storageAttached) {
      try {
        targetWindow.removeEventListener('storage', handleThemeStorageEvent);
      } catch {
        // Ignore rollback cleanup errors.
      }
    }
    if (changeAttached) {
      try {
        targetWindow.removeEventListener(
          THEME_CHANGE_EVENT,
          handleThemeChangeEvent
        );
      } catch {
        // Ignore rollback cleanup errors.
      }
    }
    themeStoreChoice = null;
    stopFollowingSystemTheme = null;
    boundThemeWindow = null;
    return false;
  }
}

/** Server snapshot stays null so initial hydration matches SSR HTML (DOS/Rate#1435). */
export function getThemeChoiceServerSnapshot(): ThemeChoice | null {
  return null;
}

/** Current client snapshot; null before the first subscriber mounts or after teardown. */
export function getThemeChoiceSnapshot(): ThemeChoice | null {
  return themeStoreChoice;
}

/**
 * Ref-counted singleton theme store shared across ThemeCycleButton and
 * ThemeToggle: reads localStorage once and registers a single set of window
 * and matchMedia listeners until the last subscriber unmounts.
 */
export function subscribeThemeChoice(callback: () => void): () => void {
  if (
    typeof window === 'undefined' ||
    window === null ||
    typeof callback !== 'function'
  ) {
    return () => {};
  }
  const targetWindow = window;
  if (!attachThemeStoreListeners(targetWindow)) {
    return () => {};
  }
  const subscription: ThemeChoiceSubscription = { callback };
  themeSubscribers.add(subscription);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    themeSubscribers.delete(subscription);
    if (themeSubscribers.size === 0 && boundThemeWindow === targetWindow) {
      detachThemeStoreListeners();
    }
  };
}

/**
 * The stored choice, read after mount: the server HTML knows no choice, so
 * the first client render must match it (DOS/Rate#1435). Also follows an OS
 * change while the choice is "system".
 */
function useThemeChoice() {
  const choice = useSyncExternalStore(
    subscribeThemeChoice,
    getThemeChoiceSnapshot,
    getThemeChoiceServerSnapshot
  );
  const choose = (next: ThemeChoice) => {
    const safe = sanitizeThemeChoice(next);
    applyThemeChoice(safe);
    if (
      boundThemeWindow !== null &&
      themeSubscribers.size > 0 &&
      themeStoreChoice !== safe
    ) {
      themeStoreChoice = safe;
      notifyThemeSubscribers();
    }
  };
  return [choice, choose] as const;
}

/**
 * Light, dark or follow the system, as three named buttons: the phone menu
 * (DOS/Rate#1435).
 */
export default function ThemeToggle({
  className = '',
}: {
  className?: string;
}) {
  const t = useTranslations('rate.nav');
  const [choice, choose] = useThemeChoice();

  return (
    <div
      role="group"
      aria-label={t('themeGroupAria')}
      className={`rate-theme-toggle ${className}`}
      data-testid="theme-toggle"
    >
      {OPTIONS.map(({ choice: option, labelKey, iconName }) => (
        <button
          key={option}
          type="button"
          className={`rate-theme-toggle-btn${choice === option ? ' is-active' : ''}`}
          aria-pressed={choice === option}
          data-theme-choice={option}
          onClick={() => choose(option)}
        >
          <SpriteIcon name={iconName} aria-hidden="true" />
          <span>{t(labelKey)}</span>
        </button>
      ))}
    </div>
  );
}

/**
 * One icon button for the desktop navbar, which has no room for three. From
 * "system" a click goes to the theme not on screen, then light, dark and
 * back to system. Its name says the current choice.
 */
export function ThemeCycleButton({ className = '' }: { className?: string }) {
  const t = useTranslations('rate.nav');
  const [choice, choose] = useThemeChoice();
  const safeChoice = choice ? sanitizeThemeChoice(choice) : 'system';
  const current = OPTIONS.find((o) => o.choice === safeChoice) ?? OPTIONS[2]!;
  // Worked out on click: the server has no window to resolve "system".
  const nextChoice = (): ThemeChoice => {
    if (current.choice === 'system') {
      try {
        return resolveTheme('system') === 'dark' ? 'light' : 'dark';
      } catch {
        return 'dark';
      }
    }
    return current.choice === 'light' ? 'dark' : 'system';
  };
  return (
    <Button
      type="button"
      variant="outline"
      size="icon"
      className={cn('shrink-0', className)}
      aria-label={t('themeCycleAria', { theme: t(current.labelKey) })}
      title={t('themeCycleAria', { theme: t(current.labelKey) })}
      data-testid="theme-cycle"
      data-theme-choice={choice ?? undefined}
      onClick={() => choose(nextChoice())}
    >
      <SpriteIcon name={current.iconName} aria-hidden="true" />
    </Button>
  );
}
