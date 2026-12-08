'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { BsChevronDown } from 'react-icons/bs';
import { Button } from '@/components/ui/button';
import styles from './SpecsSection.module.css';

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const CONTROL_CHAR_RE = /\p{Cc}/gu;
const HAS_CONTROL_CHAR_RE = /\p{Cc}/u;

export function sanitizeCollapsibleText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(LONE_SURROGATE_RE, '').replace(CONTROL_CHAR_RE, '');
}

export function sanitizeOpenOnHash(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.length < 2 || value.length > 128 || !value.startsWith('#')) {
    return undefined;
  }
  if (HAS_LONE_SURROGATE_RE.test(value) || HAS_CONTROL_CHAR_RE.test(value)) {
    return undefined;
  }
  return value;
}

// A long list that stays whole from tablets up in `mode="phone"` (default);
// on phones only its first three children show until expanded (DOS/Rate#621).
// In `mode="fade"` (DOS/Rate#3431), it collapses on BOTH desktop and mobile with
// a smooth bottom fade mask and an always-visible centered toggle button.
// In both modes, all children stay in the SSR HTML for search engines.
export default function PhoneCollapsible({
  className = '',
  showMoreLabel,
  showLessLabel,
  openOnHash,
  collapsible = true,
  mode = 'phone',
  fadeSize = 'default',
  children,
}: {
  className?: string;
  showMoreLabel: string;
  showLessLabel: string;
  /** Expand when the page is opened or navigated to this hash, e.g. "#specs". */
  openOnHash?: string;
  /**
   * False when there is nothing past the collapse threshold: the list then
   * shows whole, with no toggle (DOS/Rate#1186).
   */
  collapsible?: boolean;
  /**
   * `'phone'` (default): collapses on viewports < 768px only.
   * `'fade'`: collapses on both desktop and mobile with a bottom fade mask.
   */
  mode?: 'phone' | 'fade';
  /** Collapsed height preset in `mode="fade"` (`'default'` = 460px, `'compact'` = 172px). */
  fadeSize?: 'default' | 'compact';
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const rafRef = useRef<number | null>(null);

  const safeClassName = sanitizeCollapsibleText(className);
  const safeShowMoreLabel = sanitizeCollapsibleText(showMoreLabel);
  const safeShowLessLabel = sanitizeCollapsibleText(showLessLabel);
  const safeOpenOnHash = sanitizeOpenOnHash(openOnHash);

  const cancelPendingScroll = () => {
    if (rafRef.current === null) return;
    try {
      cancelAnimationFrame(rafRef.current);
    } catch {
      // Ignore cancellation errors in non-standard environments.
    }
    rafRef.current = null;
  };

  useEffect(() => cancelPendingScroll, []);

  useEffect(() => {
    if (!safeOpenOnHash) return;
    const sync = () => {
      try {
        if (window.location.hash === safeOpenOnHash) setOpen(true);
      } catch {
        // Ignore inaccessible location hash.
      }
    };
    sync();
    try {
      window.addEventListener('hashchange', sync);
    } catch {
      return;
    }
    return () => {
      try {
        window.removeEventListener('hashchange', sync);
      } catch {
        // Ignore listener cleanup errors.
      }
    };
  }, [safeOpenOnHash]);

  const toggle = () => {
    cancelPendingScroll();
    const next = !open;
    setOpen(next);
    // Collapsing removes a long stretch above the button; keep it in view.
    if (!next) {
      try {
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = null;
          try {
            buttonRef.current?.scrollIntoView({ block: 'nearest' });
          } catch {
            // Ignore scrollIntoView errors.
          }
        });
      } catch {
        rafRef.current = null;
      }
    }
  };

  if (mode === 'fade') {
    const wrapClass = safeClassName
      ? `${styles.fw} ${safeClassName}`
      : styles.fw;
    const collapsedHeightClass =
      fadeSize === 'compact' ? styles.fca : styles.fc;

    if (!collapsible) {
      return (
        <div className={wrapClass} data-collapsible-mode="fade">
          {children}
        </div>
      );
    }

    return (
      <>
        <div
          id={id}
          data-collapsible-mode="fade"
          className={`${wrapClass}${open ? '' : ` ${collapsedHeightClass} is-collapsed`}`}
        >
          {children}
          {!open && <div className={styles.fm} aria-hidden="true" />}
        </div>
        <div className={styles.fb}>
          <Button
            ref={buttonRef}
            type="button"
            variant="outline"
            size="sm"
            className="min-h-[36px] print:hidden"
            aria-expanded={open}
            aria-controls={id}
            onClick={toggle}
          >
            {open ? safeShowLessLabel : safeShowMoreLabel}
            <BsChevronDown
              aria-hidden="true"
              style={{ transform: open ? 'rotate(180deg)' : undefined }}
            />
          </Button>
        </div>
      </>
    );
  }

  const baseClass = safeClassName
    ? `${safeClassName} rate-phone-collapsible`
    : 'rate-phone-collapsible';

  if (!collapsible) {
    return <div className={baseClass}>{children}</div>;
  }

  return (
    <>
      <div id={id} className={`${baseClass}${open ? '' : ' is-collapsed'}`}>
        {children}
      </div>
      <Button
        ref={buttonRef}
        type="button"
        variant="outline"
        size="default"
        className="mt-4 w-full md:hidden print:hidden"
        aria-expanded={open}
        aria-controls={id}
        onClick={toggle}
      >
        {open ? safeShowLessLabel : safeShowMoreLabel}
        <BsChevronDown
          aria-hidden="true"
          style={{ transform: open ? 'rotate(180deg)' : undefined }}
        />
      </Button>
    </>
  );
}
