'use client';

import { useCallback, useEffect, useRef } from 'react';

function isEventInsideMenu(menu: HTMLDetailsElement, e: PointerEvent): boolean {
  try {
    if (typeof e.composedPath === 'function') {
      const path = e.composedPath();
      if (Array.isArray(path)) {
        return path.includes(menu);
      }
    }
  } catch {
    // Fall back to target containment when composedPath throws
  }
  try {
    const target = e.target;
    if (target && typeof menu.contains === 'function') {
      return menu.contains(target as Node);
    }
  } catch {
    // Ignore non-Node targets
  }
  return false;
}

function safeCloseMenu(menu: HTMLDetailsElement | null): void {
  if (!menu) return;
  try {
    if (menu.open) menu.open = false;
  } catch {
    // Ignore detached or proxy element errors
  }
}

/**
 * Native <details> menus have no light-dismiss. This closes the menu on a
 * pointer press outside it, when keyboard focus leaves it, or on Escape
 * pressed inside it (returning focus to its <summary>), and returns a
 * `close` helper for actions that should dismiss it.
 */
export function useDetailsDismiss() {
  const ref = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const menu = ref.current;
    if (!menu) return;

    const onPointerDown = (e: PointerEvent) => {
      if (!e || typeof e !== 'object') return;
      let isOpen = false;
      try {
        isOpen = Boolean(menu.open);
      } catch {
        return;
      }
      if (isOpen && !isEventInsideMenu(menu, e)) {
        safeCloseMenu(menu);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e || typeof e !== 'object') return;
      let key: unknown;
      let prevented = false;
      let isOpen = false;
      try {
        key = e.key;
        prevented = Boolean(e.defaultPrevented);
        isOpen = Boolean(menu.open);
      } catch {
        return;
      }
      if (key !== 'Escape' || prevented || !isOpen) return;
      safeCloseMenu(menu);
      try {
        menu.querySelector('summary')?.focus();
      } catch {
        // Ignore focus errors on detached elements
      }
    };
    const onFocusOut = (e: FocusEvent) => {
      if (!e || typeof e !== 'object') return;
      let isOpen = false;
      let next: EventTarget | null = null;
      try {
        isOpen = Boolean(menu.open);
        next = e.relatedTarget;
      } catch {
        return;
      }
      if (!isOpen || !next) return;
      try {
        if (!menu.contains(next as Node)) {
          safeCloseMenu(menu);
        }
      } catch {
        // Non-Node relatedTarget (e.g. Window) is outside the menu
        safeCloseMenu(menu);
      }
    };

    try {
      document.addEventListener('pointerdown', onPointerDown);
      menu.addEventListener('keydown', onKeyDown);
      menu.addEventListener('focusout', onFocusOut);
    } catch {
      return;
    }
    return () => {
      try {
        document.removeEventListener('pointerdown', onPointerDown);
        menu.removeEventListener('keydown', onKeyDown);
        menu.removeEventListener('focusout', onFocusOut);
      } catch {
        // Ignore listener cleanup errors
      }
    };
  }, []);

  const close = useCallback(() => {
    safeCloseMenu(ref.current);
  }, []);

  return { ref, close };
}
