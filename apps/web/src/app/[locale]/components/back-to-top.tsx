'use client';
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { SpriteIcon } from '@/components/elementary/IconSprite';

import { cn } from '@/lib/utils';

export default function BackToTop() {
  const t = useTranslations('rate.nav');
  const [scroll, setScroll] = useState<boolean>(false);
  // More than a screen down: while hidden it stays in the Tab order and
  // shows on focus, so keyboard readers still reach it.
  const [deep, setDeep] = useState<boolean>(false);

  const scrollToTop = () => {
    let reduceMotion = false;
    try {
      reduceMotion = Boolean(
        window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
      );
    } catch {
      reduceMotion = false;
    }
    try {
      window.scrollTo({ top: 0, behavior: reduceMotion ? 'auto' : 'smooth' });
    } catch {
      // Ignore scroll errors in restricted or headless browser contexts.
    }
  };

  useEffect(() => {
    // Shown only while the buyer scrolls back up from more than a screen
    // down, so it does not sit on the content they are reading on the way
    // down (DOS/Rate#1487). Only the visibility flips, so most scroll
    // events change no state.
    let lastY = 0;
    try {
      lastY = window.scrollY;
    } catch {
      lastY = 0;
    }
    const handlerScroll = () => {
      try {
        const y = window.scrollY;
        const innerHeight = window.innerHeight;
        // iOS bounces past the end and back; that is not a scroll up.
        const maxY = document.documentElement.scrollHeight - innerHeight;
        if (y > maxY) return;
        setDeep(y > innerHeight);
        if (y <= innerHeight) setScroll(false);
        else if (y < lastY) setScroll(true);
        else if (y > lastY) setScroll(false);
        lastY = y;
      } catch {
        // Ignore scroll metric errors in restricted or headless browser contexts.
      }
    };
    try {
      window.addEventListener('scroll', handlerScroll, { passive: true });
    } catch {
      return;
    }
    return () => {
      try {
        window.removeEventListener('scroll', handlerScroll);
      } catch {
        // Ignore cleanup errors in restricted or headless browser contexts.
      }
    };
  }, []);

  return (
    <button
      type="button"
      data-slot="button"
      onClick={scrollToTop}
      className={cn(
        'ft-top',
        'motion-safe:transition-[right] motion-safe:duration-200',
        scroll
          ? 'flex'
          : deep
            ? 'flex sr-only focus:not-sr-only focus:fixed! focus:h-[44px]! focus:w-[44px]!'
            : 'hidden'
      )}
      style={{ right: 'calc(var(--rate-assistant-width, 0px) + 10px)' }}
      title={t('backToTop')}
      aria-label={t('backToTop')}
    >
      <SpriteIcon name="arrowUp" className="ft-top-icon" aria-hidden="true" />
    </button>
  );
}
