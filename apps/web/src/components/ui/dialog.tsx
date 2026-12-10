'use client';

import * as React from 'react';

import { cn } from '@/lib/utils';
import styles from './dialog-sheet.module.css';

interface DialogContextValue {
  readonly titleId: string;
  readonly descriptionId: string;
  readonly onClose: () => void;
}

const DialogContext = React.createContext<DialogContextValue | null>(null);

function isPointerOutsideDialog(
  event: PointerEvent,
  dialog: HTMLDialogElement
): boolean {
  const rect = dialog.getBoundingClientRect();
  return (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  );
}

/**
 * Shared client lifecycle hook for native modal `<dialog>` primitives (`Dialog` and `Sheet`).
 * Opens via `showModal()`, resets `returnValue` on close, guards `cancel` when non-dismissible,
 * and adds a progressive pointerdown/pointerup backdrop fallback only when `closedBy` is unsupported.
 */
export function useNativeModalDialog(
  dialogRef: React.RefObject<HTMLDialogElement | null>,
  open: boolean,
  onOpenChange: (open: boolean) => void,
  dismissible: boolean
): void {
  const onOpenChangeRef = React.useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  React.useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (open) {
      if (!dialog.open && typeof dialog.showModal === 'function') {
        dialog.showModal();
      }
    } else if (dialog.open && typeof dialog.close === 'function') {
      dialog.close();
    }
  }, [dialogRef, open]);

  React.useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const handleClose = () => {
      dialog.returnValue = '';
      onOpenChangeRef.current(false);
    };

    const handleCancel = (event: Event) => {
      if (!dismissible && event.cancelable) {
        event.preventDefault();
      }
    };

    dialog.addEventListener('close', handleClose);
    dialog.addEventListener('cancel', handleCancel);

    let cleanupFallback: (() => void) | undefined;
    const supportsClosedBy =
      typeof HTMLDialogElement !== 'undefined' &&
      'closedBy' in HTMLDialogElement.prototype;

    if (!supportsClosedBy && dismissible) {
      let pressedOutside = false;

      const handlePointerDown = (event: PointerEvent) => {
        pressedOutside = isPointerOutsideDialog(event, dialog);
      };

      const handlePointerUp = (event: PointerEvent) => {
        const shouldClose =
          pressedOutside && isPointerOutsideDialog(event, dialog);
        pressedOutside = false;
        if (shouldClose && dialog.open) {
          dialog.close();
        }
      };

      dialog.addEventListener('pointerdown', handlePointerDown);
      dialog.addEventListener('pointerup', handlePointerUp);
      cleanupFallback = () => {
        dialog.removeEventListener('pointerdown', handlePointerDown);
        dialog.removeEventListener('pointerup', handlePointerUp);
      };
    }

    return () => {
      dialog.removeEventListener('close', handleClose);
      dialog.removeEventListener('cancel', handleCancel);
      cleanupFallback?.();
    };
  }, [dialogRef, dismissible]);
}

export type DialogProps = Omit<
  React.ComponentProps<'dialog'>,
  'open' | 'role' | 'aria-modal'
> & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  dismissible?: boolean;
};

function Dialog({
  open,
  onOpenChange,
  dismissible = true,
  className,
  children,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  ...props
}: DialogProps) {
  const dialogRef = React.useRef<HTMLDialogElement | null>(null);
  const titleId = React.useId();
  const descriptionId = React.useId();

  useNativeModalDialog(dialogRef, open, onOpenChange, dismissible);

  const contextValue = React.useMemo<DialogContextValue>(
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
    <DialogContext.Provider value={contextValue}>
      <dialog
        ref={dialogRef}
        data-slot="dialog"
        aria-label={ariaLabel}
        aria-labelledby={resolvedAriaLabelledBy}
        {...({
          closedby: dismissible ? 'any' : 'none',
        } as Record<string, string>)}
        className={cn(styles.surface, styles.dialog, className)}
        {...props}
      >
        {children}
      </dialog>
    </DialogContext.Provider>
  );
}

function DialogHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="dialog-header"
      className={cn(
        'flex flex-col gap-1.5 border-b-[1px] border-solid border-border-subtle px-[20px] py-[16px]',
        className
      )}
      {...props}
    />
  );
}

function DialogTitle({
  className,
  id,
  children,
  ...props
}: React.ComponentProps<'h2'>) {
  const ctx = React.useContext(DialogContext);
  return (
    <h2
      id={id ?? ctx?.titleId}
      data-slot="dialog-title"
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

function DialogDescription({
  className,
  id,
  ...props
}: React.ComponentProps<'p'>) {
  const ctx = React.useContext(DialogContext);
  return (
    <p
      id={id ?? ctx?.descriptionId}
      data-slot="dialog-description"
      className={cn(
        'm-[0px] text-[14px] leading-relaxed text-fg-secondary',
        className
      )}
      {...props}
    />
  );
}

function DialogFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        'flex flex-wrap items-center justify-end gap-2 border-t-[1px] border-solid border-border-subtle px-[20px] py-[14px]',
        className
      )}
      {...props}
    />
  );
}

function DialogClose({
  className,
  type = 'button',
  onClick,
  ...props
}: React.ComponentProps<'button'>) {
  const ctx = React.useContext(DialogContext);
  return (
    <button
      data-slot="dialog-close"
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
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  DialogClose,
};
