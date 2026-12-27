'use client';

import * as React from 'react';

import { cn } from '@/lib/utils';
import styles from './dialog-sheet.module.css';

interface DialogContextValue {
  readonly titleId: string;
  readonly descriptionId: string;
  readonly onClose: () => void;
}

export interface DialogRectLike {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

export interface DialogPointerEventLike {
  readonly target: EventTarget | null;
  readonly clientX: number;
  readonly clientY: number;
  readonly pointerType?: string;
  readonly button?: number;
}

export interface NativeModalDialogLike {
  readonly open: boolean;
  readonly isConnected: boolean;
  returnValue: string;
  showModal: () => void;
  close: () => void;
  getBoundingClientRect: () => DialogRectLike;
  addEventListener: (type: string, listener: EventListener) => void;
  removeEventListener: (type: string, listener: EventListener) => void;
}

export interface AttachNativeModalDialogListenersOptions {
  readonly onOpenChangeRef: { readonly current: unknown };
  readonly dismissible: boolean;
  readonly supportsClosedBy?: boolean;
}

const DialogContext = React.createContext<DialogContextValue | null>(null);

export function invokeDialogOpenChange(
  onOpenChange: unknown,
  nextOpen: boolean
): boolean {
  if (typeof onOpenChange !== 'function') {
    return false;
  }
  try {
    (onOpenChange as (open: boolean) => void)(nextOpen);
    return true;
  } catch {
    return false;
  }
}

export function supportsNativeDialogClosedBy(dialogProto?: unknown): boolean {
  try {
    if (dialogProto === undefined) {
      return (
        typeof HTMLDialogElement !== 'undefined' &&
        HTMLDialogElement !== null &&
        typeof HTMLDialogElement.prototype === 'object' &&
        HTMLDialogElement.prototype !== null &&
        'closedBy' in HTMLDialogElement.prototype
      );
    }
    if (typeof dialogProto !== 'object' || dialogProto === null) {
      return false;
    }
    return 'closedBy' in dialogProto;
  } catch {
    return false;
  }
}

function isNonPrimaryMousePointerEvent(
  event: DialogPointerEventLike | null | undefined
): boolean {
  if (!event) return false;
  try {
    return event.pointerType === 'mouse' && event.button !== 0;
  } catch {
    return true;
  }
}

export function isPointerOutsideDialog(
  event: DialogPointerEventLike | null | undefined,
  dialog:
    Pick<NativeModalDialogLike, 'getBoundingClientRect'> | null | undefined
): boolean {
  if (!event || !dialog) return false;

  let target: EventTarget | null;
  let clientX: number;
  let clientY: number;
  try {
    if (event.pointerType === 'mouse' && event.button !== 0) {
      return false;
    }
    target = event.target;
    clientX = event.clientX;
    clientY = event.clientY;
  } catch {
    return false;
  }

  if (target !== (dialog as unknown)) {
    return false;
  }

  if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) {
    return false;
  }

  let rect: DialogRectLike | null | undefined;
  try {
    if (typeof dialog.getBoundingClientRect !== 'function') {
      return false;
    }
    rect = dialog.getBoundingClientRect();
  } catch {
    return false;
  }

  if (!rect || typeof rect !== 'object') {
    return false;
  }

  let left: number;
  let right: number;
  let top: number;
  let bottom: number;
  let width: number;
  let height: number;
  try {
    left = rect.left;
    right = rect.right;
    top = rect.top;
    bottom = rect.bottom;
    width = rect.width;
    height = rect.height;
  } catch {
    return false;
  }

  if (
    !Number.isFinite(left) ||
    !Number.isFinite(right) ||
    !Number.isFinite(top) ||
    !Number.isFinite(bottom) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    right <= left ||
    bottom <= top
  ) {
    return false;
  }

  return clientX < left || clientX > right || clientY < top || clientY > bottom;
}

export function safeCloseNativeModalDialog(
  dialog:
    | Pick<NativeModalDialogLike, 'isConnected' | 'open' | 'close'>
    | null
    | undefined
): boolean {
  if (!dialog) return false;

  let isConnected = false;
  try {
    isConnected = dialog.isConnected === true;
  } catch {
    return false;
  }
  if (!isConnected) return false;

  let isOpen = false;
  try {
    isOpen = dialog.open === true;
  } catch {
    return false;
  }
  if (!isOpen) return false;

  try {
    if (typeof dialog.close !== 'function') {
      return false;
    }
    dialog.close();
    return true;
  } catch {
    return false;
  }
}

export function syncNativeModalDialogOpen(
  dialog:
    | Pick<
        NativeModalDialogLike,
        'isConnected' | 'open' | 'showModal' | 'close'
      >
    | null
    | undefined,
  open: boolean
): void {
  if (!dialog) return;

  if (!open) {
    safeCloseNativeModalDialog(dialog);
    return;
  }

  let isConnected = false;
  try {
    isConnected = dialog.isConnected === true;
  } catch {
    return;
  }
  if (!isConnected) return;

  let isOpen = false;
  try {
    isOpen = dialog.open === true;
  } catch {
    return;
  }

  if (!isOpen) {
    try {
      if (typeof dialog.showModal === 'function') {
        dialog.showModal();
      }
    } catch {
      // Ignore InvalidStateError / restricted WebView showModal() failures.
    }
  }
}

function safeAddEventListener(
  dialog: NativeModalDialogLike,
  type: string,
  listener: EventListener
): boolean {
  try {
    if (typeof dialog.addEventListener !== 'function') {
      return false;
    }
    dialog.addEventListener(type, listener);
    return true;
  } catch {
    return false;
  }
}

function safeRemoveEventListener(
  dialog: NativeModalDialogLike,
  type: string,
  listener: EventListener
): void {
  try {
    if (typeof dialog.removeEventListener !== 'function') {
      return;
    }
    dialog.removeEventListener(type, listener);
  } catch {
    // Ignore teardown failures on detached or restricted DOM nodes.
  }
}

export function attachNativeModalDialogListeners(
  dialog: NativeModalDialogLike | null | undefined,
  options: AttachNativeModalDialogListenersOptions
): () => void {
  if (!dialog) {
    return () => {};
  }

  const { onOpenChangeRef, dismissible } = options;
  let pressedOutside = false;

  const handleClose: EventListener = () => {
    pressedOutside = false;
    try {
      dialog.returnValue = '';
    } catch {
      // Ignore read-only or hostile returnValue setter errors.
    }

    let callback: unknown;
    try {
      callback = onOpenChangeRef.current;
    } catch {
      callback = undefined;
    }
    invokeDialogOpenChange(callback, false);
  };

  const handleCancel: EventListener = (event: Event) => {
    if (dismissible) return;
    try {
      if (
        event &&
        event.cancelable &&
        typeof event.preventDefault === 'function'
      ) {
        event.preventDefault();
      }
    } catch {
      // Ignore hostile or non-cancelable cancel event errors.
    }
  };

  const addedClose = safeAddEventListener(dialog, 'close', handleClose);
  const addedCancel = safeAddEventListener(dialog, 'cancel', handleCancel);

  let cleanupFallback: (() => void) | undefined;
  const supportsClosedBy =
    typeof options.supportsClosedBy === 'boolean'
      ? options.supportsClosedBy
      : supportsNativeDialogClosedBy();

  if (!supportsClosedBy && dismissible) {
    const handlePointerDown: EventListener = (event: Event) => {
      const pointerEvent = event as unknown as DialogPointerEventLike;
      if (isNonPrimaryMousePointerEvent(pointerEvent)) {
        return;
      }
      pressedOutside = isPointerOutsideDialog(pointerEvent, dialog);
    };

    const handlePointerUp: EventListener = (event: Event) => {
      const pointerEvent = event as unknown as DialogPointerEventLike;
      if (isNonPrimaryMousePointerEvent(pointerEvent)) {
        return;
      }
      const shouldClose =
        pressedOutside && isPointerOutsideDialog(pointerEvent, dialog);
      pressedOutside = false;
      if (shouldClose) {
        safeCloseNativeModalDialog(dialog);
      }
    };

    const handlePointerCancel: EventListener = () => {
      pressedOutside = false;
    };

    const addedPointerDown = safeAddEventListener(
      dialog,
      'pointerdown',
      handlePointerDown
    );
    const addedPointerUp = safeAddEventListener(
      dialog,
      'pointerup',
      handlePointerUp
    );
    const addedPointerCancel = safeAddEventListener(
      dialog,
      'pointercancel',
      handlePointerCancel
    );

    cleanupFallback = () => {
      pressedOutside = false;
      if (addedPointerDown) {
        safeRemoveEventListener(dialog, 'pointerdown', handlePointerDown);
      }
      if (addedPointerUp) {
        safeRemoveEventListener(dialog, 'pointerup', handlePointerUp);
      }
      if (addedPointerCancel) {
        safeRemoveEventListener(dialog, 'pointercancel', handlePointerCancel);
      }
    };
  }

  let cleanedUp = false;
  return () => {
    if (cleanedUp) return;
    cleanedUp = true;
    pressedOutside = false;
    if (addedClose) {
      safeRemoveEventListener(dialog, 'close', handleClose);
    }
    if (addedCancel) {
      safeRemoveEventListener(dialog, 'cancel', handleCancel);
    }
    cleanupFallback?.();
  };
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
    syncNativeModalDialogOpen(dialogRef.current, open);
  }, [dialogRef, open]);

  React.useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    return attachNativeModalDialogListeners(dialog, {
      onOpenChangeRef,
      dismissible,
    });
  }, [dialogRef, dismissible]);
}

export type DialogProps = Omit<
  React.ComponentProps<'dialog'>,
  'open' | 'role' | 'aria-modal' | 'closedby' | 'closedBy'
> & {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  dismissible?: boolean;
};

function omitControlledDialogProps(
  props: Record<string, unknown>
): Record<string, unknown> {
  if (!('closedby' in props) && !('closedBy' in props)) {
    return props;
  }
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props)) {
    if (key !== 'closedby' && key !== 'closedBy') {
      next[key] = value;
    }
  }
  return next;
}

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
      onClose: () => {
        invokeDialogOpenChange(onOpenChange, false);
      },
    }),
    [titleId, descriptionId, onOpenChange]
  );

  const resolvedAriaLabelledBy = ariaLabel
    ? ariaLabelledBy
    : (ariaLabelledBy ?? titleId);

  const safeProps = omitControlledDialogProps(
    props as Record<string, unknown>
  ) as React.ComponentProps<'dialog'>;

  return (
    <DialogContext.Provider value={contextValue}>
      <dialog
        {...safeProps}
        ref={dialogRef}
        data-slot="dialog"
        aria-label={ariaLabel}
        aria-labelledby={resolvedAriaLabelledBy}
        className={cn(styles.surface, styles.dialog, className)}
        {...({
          closedby: dismissible ? 'any' : 'none',
        } as Record<string, string>)}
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
      className={cn(styles.title, className)}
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
      className={cn(styles.description, className)}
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
