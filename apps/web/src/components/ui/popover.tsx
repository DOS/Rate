'use client';

import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';

import { cn } from '@/lib/utils';
import styles from './popover-menu.module.css';

export type PopoverAlign = 'start' | 'end';

type PopoverToggleEvent = Event & { newState?: string };

interface PopoverContextValue {
  contentId: string;
  open: boolean;
  setOpen: (next: boolean) => void;
  triggerRef: React.RefObject<HTMLElement | null>;
  contentRef: React.RefObject<HTMLDivElement | null>;
  closePopover: (restoreFocus?: boolean) => void;
}

const PopoverContext = React.createContext<PopoverContextValue | null>(null);

function usePopoverContext(componentName: string): PopoverContextValue {
  const ctx = React.useContext(PopoverContext);
  if (!ctx) {
    throw new Error(`${componentName} must be used inside <Popover>`);
  }
  return ctx;
}

export function mergeElementRefs<T>(
  ...refs: Array<React.Ref<T> | undefined>
): React.RefCallback<T> {
  return (node) => {
    for (const ref of refs) {
      if (!ref) continue;
      if (typeof ref === 'function') {
        ref(node);
      } else {
        (ref as React.MutableRefObject<T | null>).current = node;
      }
    }
  };
}

export function positionPopoverFallback(
  trigger: HTMLElement | null,
  content: HTMLElement | null,
  align: PopoverAlign = 'start'
): void {
  if (!trigger || !content || typeof window === 'undefined') return;
  if (
    typeof CSS !== 'undefined' &&
    typeof CSS.supports === 'function' &&
    CSS.supports('position-area: block-end')
  ) {
    return;
  }
  const gap = 6;
  const margin = 8;
  const triggerRect = trigger.getBoundingClientRect();
  const contentRect = content.getBoundingClientRect();
  const viewportW = window.innerWidth;
  const viewportH = window.innerHeight;
  const width = contentRect.width || content.offsetWidth;
  const height = contentRect.height || content.offsetHeight;

  const spaceBelow = viewportH - triggerRect.bottom - margin;
  const spaceAbove = triggerRect.top - margin;
  let top =
    spaceBelow >= height + gap || spaceBelow >= spaceAbove
      ? triggerRect.bottom + gap
      : triggerRect.top - height - gap;
  top = Math.max(margin, Math.min(top, viewportH - height - margin));

  let left = align === 'end' ? triggerRect.right - width : triggerRect.left;
  left = Math.max(margin, Math.min(left, viewportW - width - margin));

  content.dataset.positioned = 'true';
  content.style.left = `${Math.round(left)}px`;
  content.style.top = `${Math.round(top)}px`;
}

export function clearPopoverFallbackPosition(
  content: HTMLElement | null
): void {
  if (!content) return;
  delete content.dataset.positioned;
  content.style.removeProperty('left');
  content.style.removeProperty('top');
}

export type PopoverProps = React.ComponentProps<'div'>;

function Popover({ className, children, ...props }: PopoverProps) {
  const reactId = React.useId();
  const contentId = `rate-popover-${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const [open, setOpen] = React.useState(false);
  const triggerRef = React.useRef<HTMLElement | null>(null);
  const contentRef = React.useRef<HTMLDivElement | null>(null);

  const closePopover = React.useCallback((restoreFocus = false) => {
    const el = contentRef.current;
    if (el && typeof el.hidePopover === 'function') {
      try {
        if (el.matches(':popover-open')) {
          el.hidePopover();
        }
      } catch {
        // Ignore if popover is already closed or unsupported.
      }
    }
    if (restoreFocus && triggerRef.current) {
      triggerRef.current.focus();
    }
  }, []);

  const value = React.useMemo<PopoverContextValue>(
    () => ({
      contentId,
      open,
      setOpen,
      triggerRef,
      contentRef,
      closePopover,
    }),
    [contentId, open, closePopover]
  );

  return (
    <PopoverContext.Provider value={value}>
      <div
        data-slot="popover"
        className={cn('relative inline-block', className)}
        {...props}
      >
        {children}
      </div>
    </PopoverContext.Provider>
  );
}

export type PopoverTriggerProps = Omit<
  React.ComponentProps<'button'>,
  'aria-haspopup'
> & {
  asChild?: boolean;
};

function PopoverTrigger({
  asChild = false,
  className,
  type,
  ref,
  ...props
}: PopoverTriggerProps) {
  const { contentId, open, triggerRef } = usePopoverContext('PopoverTrigger');
  const mergedRef = mergeElementRefs<HTMLElement>(
    triggerRef,
    ref as React.Ref<HTMLElement> | undefined
  );

  if (asChild) {
    return (
      <Slot
        ref={mergedRef}
        data-slot="popover-trigger"
        popoverTarget={contentId}
        aria-expanded={open}
        className={className}
        {...props}
      />
    );
  }

  return (
    <button
      ref={mergedRef as React.RefCallback<HTMLButtonElement>}
      data-slot="popover-trigger"
      type={type ?? 'button'}
      popoverTarget={contentId}
      aria-expanded={open}
      className={cn(
        'inline-flex min-h-[44px] cursor-pointer items-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface px-[12px] text-[13px] font-medium text-fg-secondary hover:text-fg-primary focus-visible:outline-[2px] focus-visible:outline-solid focus-visible:outline-focus-ring sm:min-h-9',
        className
      )}
      {...props}
    />
  );
}

export type PopoverContentProps = React.ComponentProps<'div'> & {
  align?: PopoverAlign;
};

function PopoverContent({
  align = 'start',
  className,
  children,
  onToggle,
  ref,
  ...props
}: PopoverContentProps) {
  const { contentId, setOpen, triggerRef, contentRef } =
    usePopoverContext('PopoverContent');
  const mergedRef = mergeElementRefs<HTMLDivElement>(contentRef, ref);

  React.useEffect(() => {
    const content = contentRef.current;
    if (!content) return;

    const handleToggle = (event: Event) => {
      const toggleEvent = event as PopoverToggleEvent;
      const isOpen =
        toggleEvent.newState === 'open' ||
        (toggleEvent.newState === undefined &&
          content.matches(':popover-open'));
      setOpen(isOpen);

      if (isOpen) {
        positionPopoverFallback(triggerRef.current, content, align);
      } else {
        clearPopoverFallbackPosition(content);
        const active = document.activeElement;
        if (
          triggerRef.current &&
          (!active || active === document.body || content.contains(active))
        ) {
          triggerRef.current.focus();
        }
      }
    };

    content.addEventListener('toggle', handleToggle);
    return () => {
      content.removeEventListener('toggle', handleToggle);
    };
  }, [align, contentRef, setOpen, triggerRef]);

  return (
    <div
      ref={mergedRef}
      id={contentId}
      popover="auto"
      data-slot="popover-content"
      data-align={align}
      className={cn(styles.panel, className)}
      onToggle={onToggle}
      {...props}
    >
      {children}
    </div>
  );
}

export { Popover, PopoverTrigger, PopoverContent };
