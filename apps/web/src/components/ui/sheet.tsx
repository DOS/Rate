'use client';

import * as React from 'react';

import { cn } from '@/lib/utils';
import { invokeDialogOpenChange, useNativeModalDialog } from './dialog';
import styles from './dialog-sheet.module.css';

export type SheetSide = 'right' | 'left' | 'bottom';

export interface SheetCloseClickEventLike {
  readonly defaultPrevented?: unknown;
}

interface SheetContextValue {
  readonly titleId: string;
  readonly descriptionId: string;
  readonly onClose: () => void;
}

const SheetContext = React.createContext<SheetContextValue | null>(null);

const SHEET_SIDE_CLASS: Record<SheetSide, string | undefined> = {
  right: styles.sheetRight,
  left: styles.sheetLeft,
  bottom: styles.sheetBottom,
};

const CONTROLLED_SHEET_PROP_KEYS = new Set<string>([
  'open',
  'role',
  'aria-modal',
  'closedby',
  'closedBy',
  'data-slot',
  'data-side',
]);

function normalizeNonEmptyAttr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function resolveSheetSide(side: unknown): SheetSide {
  if (typeof side === 'string' && Object.hasOwn(SHEET_SIDE_CLASS, side)) {
    return side as SheetSide;
  }
  return 'right';
}

export function omitControlledSheetProps(
  props: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  if (props === null || props === undefined || typeof props !== 'object') {
    return {};
  }

  let keys: string[];
  try {
    keys = Object.keys(props);
  } catch {
    return {};
  }

  let hasControlledKey = false;
  for (const key of keys) {
    if (CONTROLLED_SHEET_PROP_KEYS.has(key)) {
      hasControlledKey = true;
      break;
    }
  }
  if (!hasControlledKey) {
    return props;
  }

  const next: Record<string, unknown> = {};
  for (const key of keys) {
    if (CONTROLLED_SHEET_PROP_KEYS.has(key)) {
      continue;
    }
    try {
      const value = props[key];
      if (key === '__proto__') {
        Object.defineProperty(next, key, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        next[key] = value;
      }
    } catch {
      // Skip hostile throwing property getters.
    }
  }
  return next;
}

function assignSheetCallerRef<T>(
  ref: React.Ref<T> | undefined,
  node: T | null
): (() => void) | undefined {
  if (ref === null || ref === undefined) return undefined;
  try {
    if (typeof ref === 'function') {
      const cleanup = ref(node);
      return node !== null && typeof cleanup === 'function'
        ? cleanup
        : undefined;
    }
    if (typeof ref !== 'object' || Array.isArray(ref) || Object.isFrozen(ref)) {
      return undefined;
    }
    const descriptor = Object.getOwnPropertyDescriptor(ref, 'current');
    if (descriptor && !descriptor.set && descriptor.writable === false) {
      return undefined;
    }
    if (!descriptor && !Object.isExtensible(ref)) {
      return undefined;
    }
    (ref as { current: T | null }).current = node;
    return undefined;
  } catch {
    // Ignore throwing or immutable caller refs so internal dialogRef stays intact.
    return undefined;
  }
}

export function mergeSheetRefs<T = HTMLDialogElement>(
  dialogRef: React.RefObject<T | null>,
  callerRef?: React.Ref<T>
): React.RefCallback<T> {
  return (node) => {
    try {
      if (dialogRef !== null && typeof dialogRef === 'object') {
        dialogRef.current = node;
      }
    } catch {
      // Ignore read-only internal ref objects in hostile harnesses.
    }

    const cleanup = assignSheetCallerRef(callerRef, node);
    if (typeof cleanup === 'function') {
      return () => {
        try {
          if (dialogRef !== null && typeof dialogRef === 'object') {
            dialogRef.current = null;
          }
        } catch {
          // Ignore read-only internal ref objects in hostile harnesses.
        }
        try {
          cleanup();
        } catch {
          // Ignore throwing caller ref cleanups.
        }
      };
    }
    return undefined;
  };
}

export function invokeSheetCloseClick<
  TEvent extends SheetCloseClickEventLike = React.MouseEvent<HTMLButtonElement>,
>(
  event: TEvent | null | undefined,
  onClick: ((event: TEvent) => void) | null | undefined,
  onClose: (() => void) | null | undefined
): boolean {
  if (typeof onClick === 'function') {
    try {
      (onClick as (ev: TEvent | null | undefined) => void)(event);
    } catch {
      // Isolate throwing caller onClick handlers.
    }
  }

  let prevented = false;
  if (event !== null && event !== undefined && typeof event === 'object') {
    try {
      prevented = event.defaultPrevented === true;
    } catch {
      prevented = false;
    }
  }

  if (prevented) {
    return false;
  }

  if (typeof onClose === 'function') {
    try {
      (onClose as () => void)();
      return true;
    } catch {
      return false;
    }
  }

  return false;
}

export type SheetProps = Omit<
  React.ComponentProps<'dialog'>,
  'open' | 'role' | 'aria-modal' | 'closedby' | 'closedBy'
> & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  side?: SheetSide;
  dismissible?: boolean;
};

function Sheet({
  open,
  onOpenChange,
  side = 'right',
  dismissible = true,
  className,
  children,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  ref,
  ...props
}: SheetProps) {
  const dialogRef = React.useRef<HTMLDialogElement | null>(null);
  const titleId = React.useId();
  const descriptionId = React.useId();

  useNativeModalDialog(dialogRef, open, onOpenChange, dismissible);

  const mergedRef = React.useMemo(
    () => mergeSheetRefs(dialogRef, ref),
    [dialogRef, ref]
  );

  const contextValue = React.useMemo<SheetContextValue>(
    () => ({
      titleId,
      descriptionId,
      onClose: () => {
        invokeDialogOpenChange(onOpenChange, false);
      },
    }),
    [titleId, descriptionId, onOpenChange]
  );

  const resolvedSide = resolveSheetSide(side);
  const resolvedAriaLabel = normalizeNonEmptyAttr(ariaLabel);
  const normalizedAriaLabelledBy = normalizeNonEmptyAttr(ariaLabelledBy);
  const resolvedAriaLabelledBy = resolvedAriaLabel
    ? normalizedAriaLabelledBy
    : (normalizedAriaLabelledBy ?? titleId);
  const safeProps = omitControlledSheetProps(
    props as Record<string, unknown>
  ) as React.ComponentProps<'dialog'>;

  return (
    <SheetContext.Provider value={contextValue}>
      <dialog
        {...safeProps}
        ref={mergedRef}
        data-slot="sheet"
        data-side={resolvedSide}
        aria-label={resolvedAriaLabel}
        aria-labelledby={resolvedAriaLabelledBy}
        className={cn(
          styles.surface,
          styles.sheet,
          SHEET_SIDE_CLASS[resolvedSide],
          className
        )}
        {...({
          closedby: dismissible ? 'any' : 'none',
        } as Record<string, string>)}
      >
        {children}
      </dialog>
    </SheetContext.Provider>
  );
}

function SheetHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      {...props}
      data-slot="sheet-header"
      className={cn(
        'flex shrink-0 flex-col gap-1.5 border-b-[1px] border-solid border-border-subtle bg-surface px-[20px] py-[16px]',
        className
      )}
    />
  );
}

function SheetTitle({
  className,
  id,
  children,
  ...props
}: React.ComponentProps<'h2'>) {
  const ctx = React.useContext(SheetContext);
  const resolvedId = normalizeNonEmptyAttr(id) ?? ctx?.titleId;
  return (
    <h2
      {...props}
      id={resolvedId}
      data-slot="sheet-title"
      className={cn(styles.title, className)}
    >
      {children}
    </h2>
  );
}

function SheetDescription({
  className,
  id,
  ...props
}: React.ComponentProps<'p'>) {
  const ctx = React.useContext(SheetContext);
  const resolvedId = normalizeNonEmptyAttr(id) ?? ctx?.descriptionId;
  return (
    <p
      {...props}
      id={resolvedId}
      data-slot="sheet-description"
      className={cn(styles.description, className)}
    />
  );
}

function SheetBody({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      {...props}
      data-slot="sheet-body"
      className={cn(
        'min-h-0 flex-1 overflow-y-auto overscroll-contain px-[20px] py-[16px]',
        className
      )}
    />
  );
}

function SheetFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      {...props}
      data-slot="sheet-footer"
      className={cn(
        'flex shrink-0 flex-wrap items-center justify-end gap-2 border-t-[1px] border-solid border-border-subtle bg-surface px-[20px] pt-[14px] pb-[calc(14px+env(safe-area-inset-bottom,0px))]',
        className
      )}
    />
  );
}

function SheetClose({
  className,
  type = 'button',
  onClick,
  ...props
}: React.ComponentProps<'button'>) {
  const ctx = React.useContext(SheetContext);
  return (
    <button
      {...props}
      data-slot="sheet-close"
      type={type}
      className={cn(
        'inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-[var(--rate-radius-btn)] bg-[transparent] text-fg-secondary transition-colors hover:bg-elevated hover:text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring',
        className
      )}
      onClick={(event) => {
        invokeSheetCloseClick(event, onClick, ctx?.onClose);
      }}
    />
  );
}

export {
  Sheet,
  SheetHeader,
  SheetTitle,
  SheetDescription,
  SheetBody,
  SheetFooter,
  SheetClose,
};
