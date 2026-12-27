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

export interface DialogCloseClickEventLike {
  readonly defaultPrevented?: unknown;
}

const CONTROLLED_DIALOG_PROP_KEYS = new Set<string>([
  'open',
  'role',
  'aria-modal',
  'closedby',
  'closedBy',
  'data-slot',
]);

const CONTROLLED_DIALOG_SUBCOMPONENT_PROP_KEYS = new Set<string>(['data-slot']);

const FORBIDDEN_DIALOG_PROP_KEYS = new Set<string>([
  '__proto__',
  'constructor',
  'prototype',
]);

function normalizeNonEmptyAttr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function resolveDialogCloseButtonType(
  type: unknown
): NonNullable<React.ComponentProps<'button'>['type']> {
  const normalized = normalizeNonEmptyAttr(type);
  if (
    normalized === 'button' ||
    normalized === 'submit' ||
    normalized === 'reset'
  ) {
    return normalized;
  }
  return 'button';
}

function omitControlledProps(
  props: Record<string, unknown> | null | undefined,
  controlledKeys: ReadonlySet<string>
): Record<string, unknown> {
  if (props === null || props === undefined || typeof props !== 'object') {
    return {};
  }

  let keys: string[];
  try {
    if (Array.isArray(props)) {
      return {};
    }
    keys = Object.keys(props);
  } catch {
    return {};
  }

  const next: Record<string, unknown> = {};
  for (const key of keys) {
    if (controlledKeys.has(key) || FORBIDDEN_DIALOG_PROP_KEYS.has(key)) {
      continue;
    }
    try {
      next[key] = props[key];
    } catch {
      // Skip hostile throwing property getters.
    }
  }
  return next;
}

export function omitControlledDialogProps(
  props: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  return omitControlledProps(props, CONTROLLED_DIALOG_PROP_KEYS);
}

export function omitControlledDialogSubcomponentProps(
  props: Record<string, unknown> | null | undefined
): Record<string, unknown> {
  return omitControlledProps(props, CONTROLLED_DIALOG_SUBCOMPONENT_PROP_KEYS);
}

function assignDialogCallerRef<T>(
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

export function mergeDialogRefs<T = HTMLDialogElement>(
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

    const cleanup = assignDialogCallerRef(callerRef, node);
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

function isEventDefaultPrevented(event: unknown): boolean {
  if (event === null || event === undefined || typeof event !== 'object') {
    return false;
  }
  try {
    return (event as DialogCloseClickEventLike).defaultPrevented === true;
  } catch {
    return false;
  }
}

function reportDialogConsumerError(error: unknown): void {
  try {
    const reportErrorFn = (globalThis as { reportError?: unknown }).reportError;
    if (typeof reportErrorFn === 'function') {
      (reportErrorFn as (err: unknown) => void).call(globalThis, error);
      return;
    }
  } catch {
    // Fall back to console.error if reportError is unavailable or throws.
  }

  try {
    const consoleObj = (globalThis as { console?: unknown }).console;
    if (
      (typeof consoleObj === 'object' || typeof consoleObj === 'function') &&
      consoleObj !== null
    ) {
      const consoleError = (consoleObj as { error?: unknown }).error;
      if (typeof consoleError === 'function') {
        (consoleError as (err: unknown) => void).call(consoleObj, error);
      }
    }
  } catch {
    // Never let error reporting disrupt dialog close logic.
  }
}

export function invokeDialogCloseClick<
  TEvent extends DialogCloseClickEventLike =
    React.MouseEvent<HTMLButtonElement>,
>(
  event: TEvent | null | undefined,
  onClick: ((event: TEvent) => void) | null | undefined,
  onClose: (() => void) | null | undefined
): boolean {
  if (typeof onClick === 'function') {
    try {
      (onClick as (ev: TEvent | null | undefined) => void)(event);
    } catch (error) {
      reportDialogConsumerError(error);
    }
  }

  if (isEventDefaultPrevented(event)) {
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

export type DialogProps = Omit<
  React.ComponentProps<'dialog'>,
  'open' | 'role' | 'aria-modal' | 'closedby' | 'closedBy'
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
  ref,
  ...props
}: DialogProps) {
  const dialogRef = React.useRef<HTMLDialogElement | null>(null);
  const titleId = React.useId();
  const descriptionId = React.useId();

  useNativeModalDialog(dialogRef, open, onOpenChange, dismissible);

  const mergedRef = React.useMemo(
    () => mergeDialogRefs(dialogRef, ref),
    [dialogRef, ref]
  );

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

  const resolvedAriaLabel = normalizeNonEmptyAttr(ariaLabel);
  const normalizedAriaLabelledBy = normalizeNonEmptyAttr(ariaLabelledBy);
  const resolvedAriaLabelledBy = resolvedAriaLabel
    ? normalizedAriaLabelledBy
    : (normalizedAriaLabelledBy ?? titleId);

  const safeProps = omitControlledDialogProps(
    props as Record<string, unknown>
  ) as React.ComponentProps<'dialog'>;

  return (
    <DialogContext.Provider value={contextValue}>
      <dialog
        {...safeProps}
        ref={mergedRef}
        data-slot="dialog"
        aria-label={resolvedAriaLabel}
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
  const safeProps = omitControlledDialogSubcomponentProps(
    props as Record<string, unknown>
  ) as React.ComponentProps<'div'>;
  return (
    <div
      {...safeProps}
      data-slot="dialog-header"
      className={cn(
        'flex flex-col gap-1.5 border-b-[1px] border-solid border-border-subtle px-[20px] py-[16px]',
        className
      )}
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
  const resolvedId = normalizeNonEmptyAttr(id) ?? ctx?.titleId;
  const safeProps = omitControlledDialogSubcomponentProps(
    props as Record<string, unknown>
  ) as React.ComponentProps<'h2'>;
  return (
    <h2
      {...safeProps}
      id={resolvedId}
      data-slot="dialog-title"
      className={cn(styles.title, className)}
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
  const resolvedId = normalizeNonEmptyAttr(id) ?? ctx?.descriptionId;
  const safeProps = omitControlledDialogSubcomponentProps(
    props as Record<string, unknown>
  ) as React.ComponentProps<'p'>;
  return (
    <p
      {...safeProps}
      id={resolvedId}
      data-slot="dialog-description"
      className={cn(styles.description, className)}
    />
  );
}

function DialogFooter({ className, ...props }: React.ComponentProps<'div'>) {
  const safeProps = omitControlledDialogSubcomponentProps(
    props as Record<string, unknown>
  ) as React.ComponentProps<'div'>;
  return (
    <div
      {...safeProps}
      data-slot="dialog-footer"
      className={cn(
        'flex flex-wrap items-center justify-end gap-2 border-t-[1px] border-solid border-border-subtle px-[20px] py-[14px]',
        className
      )}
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
  const resolvedType = resolveDialogCloseButtonType(type);
  const safeProps = omitControlledDialogSubcomponentProps(
    props as Record<string, unknown>
  ) as React.ComponentProps<'button'>;
  return (
    <button
      {...safeProps}
      data-slot="dialog-close"
      type={resolvedType}
      className={cn(
        'inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-[var(--rate-radius-btn)] bg-[transparent] text-fg-secondary transition-colors hover:bg-elevated hover:text-fg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring',
        className
      )}
      onClick={(event) => {
        invokeDialogCloseClick(event, onClick, ctx?.onClose);
      }}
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
