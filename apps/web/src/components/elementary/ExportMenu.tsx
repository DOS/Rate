'use client';

import './export-menu.css';
import type { ReactNode, SyntheticEvent } from 'react';
import { CatalogUiIcon } from '@/components/elementary/CatalogUiIcon';
import { buttonVariants } from '@/components/ui/button';
import { useDetailsDismiss } from '@/components/elementary/use-details-dismiss';
import { cn } from '@/lib/utils';

// Keep the open list this far from the viewport edges.
const EDGE_GAP = 8;
const UNSAFE_TEXT_RE = /[\p{Cc}\p{Cs}]+/gu;

export const sanitizeExportLabel = (value: unknown): string =>
  typeof value === 'string' ? value.replace(UNSAFE_TEXT_RE, '').trim() : '';

const hasRenderableContent = (node: ReactNode): boolean =>
  Array.isArray(node)
    ? node.some(hasRenderableContent)
    : node != null && node !== false && node !== '';

// One "Export data" disclosure for a section's Markdown/CSV/JSON actions, so
// developer exports do not crowd shopper-facing headers (DOS/Rate#623).
// `children` receives `close` for actions that should dismiss the menu.
export default function ExportMenu({
  label,
  className,
  children,
}: {
  label: string;
  className?: string;
  children: (close: () => void) => ReactNode;
}) {
  const { ref, close } = useDetailsDismiss();

  const safeLabel = sanitizeExportLabel(label);
  const content = typeof children === 'function' ? children(close) : null;
  if (!safeLabel || !hasRenderableContent(content)) return null;

  // The list hangs from the summary's right edge by default; where that would
  // run off the left of the screen (the menu starts a wrapped row), open it
  // rightwards instead. Measured on open because each section header wraps
  // at its own breakpoint.
  const onToggle = (e: SyntheticEvent<HTMLDetailsElement>) => {
    const menu = e.currentTarget;
    if (!menu.open) return;
    const summary = menu.querySelector('summary');
    const list = menu.querySelector<HTMLElement>('.rate-export-menu-list');
    if (!summary || !list) return;
    try {
      const { right } = summary.getBoundingClientRect();
      const width = list.offsetWidth;
      if (Number.isFinite(right) && Number.isFinite(width)) {
        menu.dataset.align = right - width >= EDGE_GAP ? 'end' : 'start';
      }
    } catch {
      // Ignore measurement errors in detached DOM.
    }
  };

  return (
    <details
      ref={ref}
      className={cn('rate-export-menu', className)}
      onToggle={onToggle}
    >
      <summary
        data-slot="button"
        className={cn(
          buttonVariants({ variant: 'outline', size: 'sm' }),
          'min-h-[44px] sm:min-h-9'
        )}
      >
        <CatalogUiIcon
          name="download"
          aria-hidden="true"
          className="shrink-0"
        />
        {safeLabel}
      </summary>
      <div className="rate-export-menu-list">{content}</div>
    </details>
  );
}
