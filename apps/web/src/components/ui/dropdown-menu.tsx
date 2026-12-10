'use client';

import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';

import { cn } from '@/lib/utils';
import {
  clearPopoverFallbackPosition,
  mergeElementRefs,
  positionPopoverFallback,
  type PopoverAlign,
} from './popover';
import styles from './popover-menu.module.css';

type PopoverToggleEvent = Event & { newState?: string };
type FocusTargetPosition = 'first' | 'last' | null;

interface DropdownMenuContextValue {
  triggerId: string;
  contentId: string;
  open: boolean;
  setOpen: (next: boolean) => void;
  triggerRef: React.RefObject<HTMLElement | null>;
  contentRef: React.RefObject<HTMLDivElement | null>;
  menuRef: React.RefObject<HTMLDivElement | null>;
  focusOnOpenRef: React.MutableRefObject<FocusTargetPosition>;
  pointerOpenRef: React.MutableRefObject<boolean>;
  closeMenu: (restoreFocus?: boolean) => void;
}

const DropdownMenuContext =
  React.createContext<DropdownMenuContextValue | null>(null);

function useDropdownMenuContext(
  componentName: string
): DropdownMenuContextValue {
  const ctx = React.useContext(DropdownMenuContext);
  if (!ctx) {
    throw new Error(`${componentName} must be used inside <DropdownMenu>`);
  }
  return ctx;
}

function getEnabledMenuItems(menu: HTMLElement | null): HTMLElement[] {
  if (!menu) return [];
  return Array.from(
    menu.querySelectorAll<HTMLElement>(
      '[data-slot="dropdown-menu-item"], [data-slot="dropdown-menu-link"]'
    )
  ).filter((item) => {
    if (item.closest('[focusgroup]') !== menu) return false;
    if (item instanceof HTMLButtonElement && item.disabled) return false;
    if (item.getAttribute('aria-disabled') === 'true') return false;
    return true;
  });
}

export type DropdownMenuProps = React.ComponentProps<'div'> & {
  triggerId?: string;
};

function DropdownMenu({
  className,
  children,
  triggerId: triggerIdProp,
  ...props
}: DropdownMenuProps) {
  const reactId = React.useId();
  const safeId = reactId.replace(/[^a-zA-Z0-9_-]/g, '');
  const triggerId =
    typeof triggerIdProp === 'string' && triggerIdProp.trim().length > 0
      ? triggerIdProp.trim()
      : `rate-menu-trigger-${safeId}`;
  const contentId = `rate-menu-content-${safeId}`;

  const [open, setOpen] = React.useState(false);
  const triggerRef = React.useRef<HTMLElement | null>(null);
  const contentRef = React.useRef<HTMLDivElement | null>(null);
  const menuRef = React.useRef<HTMLDivElement | null>(null);
  const focusOnOpenRef = React.useRef<FocusTargetPosition>(null);
  const pointerOpenRef = React.useRef(false);

  const closeMenu = React.useCallback((restoreFocus = false) => {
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

  const value = React.useMemo<DropdownMenuContextValue>(
    () => ({
      triggerId,
      contentId,
      open,
      setOpen,
      triggerRef,
      contentRef,
      menuRef,
      focusOnOpenRef,
      pointerOpenRef,
      closeMenu,
    }),
    [triggerId, contentId, open, closeMenu]
  );

  return (
    <DropdownMenuContext.Provider value={value}>
      <div
        data-slot="dropdown-menu"
        className={cn('relative inline-block', className)}
        {...props}
      >
        {children}
      </div>
    </DropdownMenuContext.Provider>
  );
}

export type DropdownMenuTriggerProps = React.ComponentProps<'button'> & {
  asChild?: boolean;
};

function DropdownMenuTrigger({
  asChild = false,
  className,
  id,
  type,
  onPointerDown,
  onKeyDown,
  ref,
  ...props
}: DropdownMenuTriggerProps) {
  const {
    triggerId,
    contentId,
    open,
    triggerRef,
    contentRef,
    menuRef,
    focusOnOpenRef,
    pointerOpenRef,
  } = useDropdownMenuContext('DropdownMenuTrigger');

  const mergedRef = mergeElementRefs<HTMLElement>(
    triggerRef,
    ref as React.Ref<HTMLElement> | undefined
  );

  const handlePointerDown = (event: React.PointerEvent<HTMLButtonElement>) => {
    pointerOpenRef.current = true;
    focusOnOpenRef.current = null;
    onPointerDown?.(event);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    onKeyDown?.(event);
    if (event.defaultPrevented) return;

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      pointerOpenRef.current = false;
      const targetPos: FocusTargetPosition =
        event.key === 'ArrowUp' ? 'last' : 'first';
      const content = contentRef.current;
      const isCurrentlyOpen =
        content !== null &&
        typeof content.matches === 'function' &&
        content.matches(':popover-open');

      if (isCurrentlyOpen) {
        const items = getEnabledMenuItems(menuRef.current);
        const item = targetPos === 'last' ? items[items.length - 1] : items[0];
        item?.focus({ preventScroll: true });
      } else {
        focusOnOpenRef.current = targetPos;
        if (content && typeof content.showPopover === 'function') {
          try {
            content.showPopover();
          } catch {
            triggerRef.current?.click();
          }
        } else {
          triggerRef.current?.click();
        }
      }
      return;
    }

    if (event.key === 'Enter' || event.key === ' ') {
      pointerOpenRef.current = false;
      focusOnOpenRef.current = 'first';
    }
  };

  const resolvedId = id ?? triggerId;

  if (asChild) {
    return (
      <Slot
        ref={mergedRef}
        id={resolvedId}
        data-slot="dropdown-menu-trigger"
        popoverTarget={contentId}
        aria-haspopup="menu"
        aria-expanded={open}
        className={className}
        onPointerDown={handlePointerDown}
        onKeyDown={handleKeyDown}
        {...props}
      />
    );
  }

  return (
    <button
      ref={mergedRef as React.RefCallback<HTMLButtonElement>}
      id={resolvedId}
      data-slot="dropdown-menu-trigger"
      type={type ?? 'button'}
      popoverTarget={contentId}
      aria-haspopup="menu"
      aria-expanded={open}
      className={cn(
        'inline-flex min-h-[44px] cursor-pointer items-center gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-subtle bg-surface px-[12px] text-[13px] font-medium text-fg-secondary hover:text-fg-primary focus-visible:outline-[2px] focus-visible:outline-solid focus-visible:outline-focus-ring sm:min-h-9',
        className
      )}
      onPointerDown={handlePointerDown}
      onKeyDown={handleKeyDown}
      {...props}
    />
  );
}

export type DropdownMenuContentProps = React.ComponentProps<'div'> & {
  align?: PopoverAlign;
};

function DropdownMenuContent({
  align = 'start',
  className,
  children,
  onToggle,
  ref,
  ...props
}: DropdownMenuContentProps) {
  const {
    triggerId,
    contentId,
    setOpen,
    triggerRef,
    contentRef,
    menuRef,
    focusOnOpenRef,
    pointerOpenRef,
    closeMenu,
  } = useDropdownMenuContext('DropdownMenuContent');

  const mergedRef = mergeElementRefs<HTMLDivElement>(contentRef, ref);

  React.useEffect(() => {
    const content = contentRef.current;
    const menu = menuRef.current;
    if (!content || !menu) return;

    const hasNativeFocusGroup =
      typeof HTMLElement !== 'undefined' &&
      'focusGroup' in HTMLElement.prototype;

    if (!hasNativeFocusGroup) {
      menu.setAttribute('role', 'menu');
      const items = menu.querySelectorAll<HTMLElement>(
        '[data-slot="dropdown-menu-item"]:not([role]), [data-slot="dropdown-menu-link"]:not([role])'
      );
      items.forEach((item) => {
        item.setAttribute('role', 'menuitem');
      });
    }

    const handleMenuKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
        return;
      }

      if (event.key === 'Tab') {
        closeMenu(false);
        return;
      }

      if (
        !hasNativeFocusGroup &&
        (event.key === 'ArrowDown' ||
          event.key === 'ArrowUp' ||
          event.key === 'Home' ||
          event.key === 'End')
      ) {
        const items = getEnabledMenuItems(menu);
        if (items.length === 0) return;
        const current = items.indexOf(document.activeElement as HTMLElement);
        let nextIndex = 0;
        if (event.key === 'Home') {
          nextIndex = 0;
        } else if (event.key === 'End') {
          nextIndex = items.length - 1;
        } else if (current < 0) {
          nextIndex = event.key === 'ArrowUp' ? items.length - 1 : 0;
        } else {
          nextIndex =
            (current + (event.key === 'ArrowUp' ? -1 : 1) + items.length) %
            items.length;
        }
        event.preventDefault();
        event.stopImmediatePropagation();
        items[nextIndex]?.focus({ preventScroll: true });
      }
    };

    const handleDocumentFocusIn = (event: FocusEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (!content.matches(':popover-open')) return;
      if (content.contains(target) || triggerRef.current?.contains(target)) {
        return;
      }
      closeMenu(false);
    };

    const handleToggle = (event: Event) => {
      const toggleEvent = event as PopoverToggleEvent;
      const isOpen =
        toggleEvent.newState === 'open' ||
        (toggleEvent.newState === undefined &&
          content.matches(':popover-open'));
      setOpen(isOpen);

      if (isOpen) {
        positionPopoverFallback(triggerRef.current, content, align);
        if (focusOnOpenRef.current && !pointerOpenRef.current) {
          const items = getEnabledMenuItems(menu);
          const item =
            focusOnOpenRef.current === 'last'
              ? items[items.length - 1]
              : items[0];
          item?.focus({ preventScroll: true });
        }
        focusOnOpenRef.current = null;
        pointerOpenRef.current = false;
      } else {
        clearPopoverFallbackPosition(content);
        focusOnOpenRef.current = null;
        pointerOpenRef.current = false;
      }
    };

    menu.addEventListener('keydown', handleMenuKeyDown, true);
    content.addEventListener('toggle', handleToggle);
    document.addEventListener('focusin', handleDocumentFocusIn);

    return () => {
      menu.removeEventListener('keydown', handleMenuKeyDown, true);
      content.removeEventListener('toggle', handleToggle);
      document.removeEventListener('focusin', handleDocumentFocusIn);
    };
  }, [
    align,
    closeMenu,
    contentRef,
    focusOnOpenRef,
    menuRef,
    pointerOpenRef,
    setOpen,
    triggerRef,
  ]);

  return (
    <div
      ref={mergedRef}
      id={contentId}
      popover="auto"
      data-slot="dropdown-menu-content"
      data-align={align}
      className={cn(styles.panel, 'min-w-[210px]', className)}
      onToggle={onToggle}
      {...props}
    >
      <div
        ref={menuRef}
        {...({ focusgroup: 'menu nomemory' } as Record<string, string>)}
        aria-labelledby={triggerId}
        className="flex flex-col gap-[6px]"
      >
        {children}
      </div>
    </div>
  );
}

export type DropdownMenuItemProps = React.ComponentProps<'button'> & {
  asChild?: boolean;
  variant?: 'default' | 'primary';
  onSelect?: (event: React.MouseEvent<HTMLButtonElement>) => void;
  closeOnSelect?: boolean;
};

function DropdownMenuItem({
  asChild = false,
  variant = 'default',
  className,
  type,
  onSelect,
  onClick,
  closeOnSelect = true,
  ...props
}: DropdownMenuItemProps) {
  const { closeMenu } = useDropdownMenuContext('DropdownMenuItem');

  const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    onSelect?.(event);
    onClick?.(event);
    if (!event.defaultPrevented && closeOnSelect) {
      closeMenu(true);
    }
  };

  const toneClass =
    variant === 'primary'
      ? 'border-ink-primary bg-surface text-ink-primary hover:bg-brand-bg hover:text-ink-primary dark:border-crimson/70 dark:bg-[transparent]'
      : 'border-border-strong bg-surface text-fg-primary hover:bg-elevated hover:text-fg-primary';

  const baseClass = cn(
    styles.menuItem,
    'inline-flex min-h-[44px] w-full cursor-pointer items-center justify-start gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid px-[12px] py-[6px] text-left text-[13px] leading-tight font-semibold whitespace-normal transition-colors focus-visible:outline-[2px] focus-visible:outline-solid focus-visible:outline-focus-ring sm:min-h-9',
    toneClass,
    className
  );

  if (asChild) {
    return (
      <Slot
        data-slot="dropdown-menu-item"
        className={baseClass}
        onClick={handleClick}
        {...props}
      />
    );
  }

  return (
    <button
      data-slot="dropdown-menu-item"
      type={type ?? 'button'}
      className={baseClass}
      onClick={handleClick}
      {...props}
    />
  );
}

export type DropdownMenuLinkProps = React.ComponentProps<'a'> & {
  asChild?: boolean;
  closeOnSelect?: boolean;
};

function DropdownMenuLink({
  asChild = false,
  className,
  href,
  children,
  onClick,
  closeOnSelect = true,
  ...props
}: DropdownMenuLinkProps) {
  const { closeMenu } = useDropdownMenuContext('DropdownMenuLink');

  const handleClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event);
    if (!event.defaultPrevented && closeOnSelect) {
      closeMenu(false);
    }
  };

  const baseClass = cn(
    'inline-flex min-h-[44px] w-full cursor-pointer items-center justify-start gap-[6px] rounded-[var(--rate-radius-btn)] border-[1px] border-solid border-border-strong bg-surface px-[12px] py-[6px] text-left text-[13px] leading-tight font-semibold whitespace-normal text-fg-primary no-underline transition-colors hover:bg-elevated hover:text-fg-primary focus-visible:outline-[2px] focus-visible:outline-solid focus-visible:outline-focus-ring sm:min-h-9',
    className
  );

  if (asChild) {
    return (
      <Slot
        data-slot="dropdown-menu-link"
        className={baseClass}
        onClick={handleClick}
        {...props}
      >
        {children}
      </Slot>
    );
  }

  return (
    <a
      data-slot="dropdown-menu-link"
      href={href}
      className={baseClass}
      onClick={handleClick}
      {...props}
    >
      {children}
    </a>
  );
}

export type DropdownMenuSeparatorProps = React.ComponentProps<'hr'>;

function DropdownMenuSeparator({
  className,
  ...props
}: DropdownMenuSeparatorProps) {
  return (
    <hr
      aria-hidden="true"
      data-slot="dropdown-menu-separator"
      className={cn(styles.separator, className)}
      {...props}
    />
  );
}

export {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLink,
  DropdownMenuSeparator,
};
