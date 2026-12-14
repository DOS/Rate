'use client';

import { useEffect, useRef, useState } from 'react';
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

/**
 * The stored choice, read after mount: the server HTML knows no choice, so
 * the first client render must match it (DOS/Rate#1435). Also follows an OS
 * change while the choice is "system".
 */
function useThemeChoice() {
  const [choice, setChoice] = useState<ThemeChoice | null>(null);
  // The choice as this page knows it, also when storage is blocked.
  const current = useRef<ThemeChoice>('system');
  useEffect(() => {
    current.current = sanitizeThemeChoice(readThemeChoice());
    setChoice(current.current);
    // A 404 is served as Next's error shell and its <head> script, inserted
    // by React, never runs: set the theme here, after the first paint.
    try {
      const root = document.documentElement;
      if (root && !root.hasAttribute(THEME_ATTRIBUTE)) {
        root.setAttribute(THEME_ATTRIBUTE, resolveTheme(current.current));
      }
    } catch {
      // Ignore detached DOM or throwing DOM access.
    }
    // The desktop and phone controls are both mounted, and another tab may
    // choose too: each control follows every change.
    const onChange = (event: Event) => {
      const next = sanitizeThemeChoice((event as CustomEvent<unknown>).detail);
      current.current = next;
      setChoice(next);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === THEME_STORAGE_KEY) {
        applyThemeChoice(sanitizeThemeChoice(readThemeChoice()));
      }
    };
    window.addEventListener(THEME_CHANGE_EVENT, onChange);
    window.addEventListener('storage', onStorage);
    const stopFollowing = followSystemTheme(() => current.current);
    return () => {
      window.removeEventListener(THEME_CHANGE_EVENT, onChange);
      window.removeEventListener('storage', onStorage);
      stopFollowing();
    };
  }, []);
  const choose = (next: ThemeChoice) =>
    applyThemeChoice(sanitizeThemeChoice(next));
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
