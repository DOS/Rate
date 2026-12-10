'use client';

import * as React from 'react';

import { cn } from '@/lib/utils';
import { useNativeModalDialog } from './dialog';
import styles from './dialog-sheet.module.css';

export type SheetSide = 'right' | 'left' | 'bottom';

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

export type SheetProps = Omit<
  React.ComponentProps<'dialog'>,
  'open' | 'role' | 'aria-modal'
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
  ...props
}: SheetProps) {
  const dialogRef = React.useRef<HTMLDialogElement | null>(null);
  const titleId = React.useId();
  const descriptionId = React.useId();

  useNativeModalDialog(dialogRef, open, onOpenChange, dismissible);

  const contextValue = React.useMemo<SheetContextValue>(
    () => ({
      titleId,
      descriptionId,
      onClose: () => onOpenChange(false),
    }),
    [titleId, descriptionId, onOpenChange]
  );

  const resolvedAriaLabelledBy = ariaLabel
    ? ariaLabelledBy
    : (ariaLabelledBy ?? titleId);

  return (
    <SheetContext.Provider value={contextValue}>
      <dialog
        ref={dialogRef}
        data-slot="sheet"
        data-side={side}
        aria-label={ariaLabel}
        aria-labelledby={resolvedAriaLabelledBy}
        {...({
          closedby: dismissible ? 'any' : 'none',
        } as Record<string, string>)}
        className={cn(
          styles.surface,
          styles.sheet,
          SHEET_SIDE_CLASS[side],
          className
        )}
        {...props}
      >
        {children}
      </dialog>
    </SheetContext.Provider>
  );
}

function SheetHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="sheet-header"
      className={cn(
        'flex flex-col gap-1.5 border-b-[1px] border-solid border-border-subtle px-[20px] py-[16px]',
        className
      )}
      {...props}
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
  return (
    <h2
      id={id ?? ctx?.titleId}
      data-slot="sheet-title"
      className={cn(
        'm-[0px] text-[18px] leading-snug font-bold text-fg-primary',
        className
      )}
      {...props}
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
  return (
    <p
      id={id ?? ctx?.descriptionId}
      data-slot="sheet-description"
      className={cn(
        'm-[0px] text-[14px] leading-relaxed text-fg-secondary',
        className
      )}
      {...props}
    />
  );
}

function SheetBody({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="sheet-body"
      className={cn(
        'min-h-0 flex-1 overflow-y-auto px-[20px] py-[16px]',
        className
      )}
      {...props}
    />
  );
}

function SheetFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="sheet-footer"
      className={cn(
        'flex flex-wrap items-center justify-end gap-2 border-t-[1px] border-solid border-border-subtle px-[20px] py-[14px]',
        className
      )}
      {...props}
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
      data-slot="sheet-close"
      type={type}
      className={cn(
        'inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-[var(--rate-radius-btn)] bg-[transparent] text-fg-secondary transition-colors hover:bg-elevated hover:text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring',
        className
      )}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented) {
          ctx?.onClose();
        }
      }}
      {...props}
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
