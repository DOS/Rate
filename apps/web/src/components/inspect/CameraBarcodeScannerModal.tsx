'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { InspectIcon } from '@/components/inspect/InspectIcon';
import {
  forEachOwnArrayEntry,
  isPlainRecord,
  readSafeOwnProp,
  safeIsArray,
} from '@/lib/client-guards';
import {
  ORIGIN_IMAGE_ACCEPT_ATTR,
  ORIGIN_IMAGE_DECODE_TIMEOUT_MS,
  decodeOriginImageFile,
  getOriginImageDecodeErrorKey,
  type OriginImageDecodeError,
  type OriginImageDecodeResult,
  type OriginImageFileLike,
} from '@/lib/origin-image-decode';

export interface DetectedBarcodeLike {
  readonly rawValue?: string;
}

export interface BarcodeDetectorInstance {
  detect: (
    source: ImageBitmapSource
  ) => Promise<readonly DetectedBarcodeLike[]>;
}

export interface BarcodeDetectorConstructor {
  new (options?: {
    readonly formats?: readonly string[];
  }): BarcodeDetectorInstance;
  getSupportedFormats?: () => Promise<readonly string[]>;
}

export type ScannerStatus = 'starting' | 'active' | 'unsupported' | 'denied';

export interface ScannerVideoElementLike {
  srcObject: MediaProvider | null;
  readonly readyState: number;
  play: () => Promise<void> | void;
  pause?: () => void;
}

export interface CameraScannerTimeouts {
  readonly getSupportedFormatsMs?: number;
  readonly getUserMediaMs?: number;
  readonly videoPlayMs?: number;
  readonly detectFrameMs?: number;
  readonly scanIntervalMs?: number;
}

export interface RunCameraScannerSessionOptions {
  readonly getDetectorCtor: () => BarcodeDetectorConstructor | null;
  readonly getGetUserMedia: () =>
    ((constraints: MediaStreamConstraints) => Promise<MediaStream>) | null;
  readonly getVideoElement: () => ScannerVideoElementLike | null;
  readonly isCurrentRun: () => boolean;
  readonly setStatus: (status: ScannerStatus) => void;
  readonly setStream: (stream: MediaStream | null) => void;
  readonly scheduleTimer: (fn: () => void, delayMs: number) => void;
  readonly stopCamera: () => void;
  readonly onDetected: (rawCode: string) => void;
  readonly timeouts?: CameraScannerTimeouts;
}

export interface RunImageDecodeWithTimeoutOptions {
  readonly decode?: (
    file: Blob & OriginImageFileLike
  ) => Promise<OriginImageDecodeResult>;
  readonly timeoutMs?: number;
}

export interface RunImageFileDecodeFlowOptions {
  readonly file: Blob & OriginImageFileLike;
  readonly sequenceRef: { current: number };
  readonly decode?: (
    file: Blob & OriginImageFileLike
  ) => Promise<OriginImageDecodeResult>;
  readonly timeoutMs?: number;
  readonly setImageDecoding: (decoding: boolean) => void;
  readonly setImageError: (error: OriginImageDecodeError | null) => void;
  readonly stopCamera: () => void;
  readonly onDetected: (rawCode: string) => void;
}

export const DESIRED_BARCODE_FORMATS = [
  'qr_code',
  'ean_13',
  'ean_8',
  'upc_a',
] as const;

export const SCAN_INTERVAL_MS = 220;
export const SUPPORTED_FORMATS_TIMEOUT_MS = 3_000;
export const CAMERA_PERMISSION_TIMEOUT_MS = 60_000;
export const VIDEO_PLAY_TIMEOUT_MS = 5_000;
export const DETECT_FRAME_TIMEOUT_MS = 3_000;
export const IMAGE_DECODE_TIMEOUT_MS = ORIGIN_IMAGE_DECODE_TIMEOUT_MS + 2_000;

const MAX_SUPPORTED_FORMATS = 128;
const MAX_DETECTED_BARCODE_HITS = 64;
const MAX_MEDIA_STREAM_TRACKS = 64;

const VALID_IMAGE_DECODE_ERRORS: ReadonlySet<OriginImageDecodeError> = new Set([
  'empty_file',
  'invalid_type',
  'file_too_large',
  'unsupported_browser',
  'no_code_found',
  'decode_failed',
]);

export interface CameraBarcodeScannerModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onDetected: (rawCode: string) => void;
}

class ScannerOperationTimeoutError extends Error {
  constructor(operation: string) {
    super(`Camera scanner operation timed out: ${operation}`);
    this.name = 'ScannerOperationTimeoutError';
  }
}

function resolvePositiveTimeoutMs(
  candidate: unknown,
  fallbackMs: number
): number {
  return typeof candidate === 'number' &&
    Number.isFinite(candidate) &&
    candidate > 0
    ? candidate
    : fallbackMs;
}

function isValidOriginImageDecodeError(
  value: unknown
): value is OriginImageDecodeError {
  return (
    typeof value === 'string' &&
    VALID_IMAGE_DECODE_ERRORS.has(value as OriginImageDecodeError)
  );
}

async function withOperationTimeout<T>(
  operation: () => Promise<T> | T,
  timeoutMs: number,
  fallbackMs: number,
  label: string
): Promise<T> {
  const effectiveTimeoutMs = resolvePositiveTimeoutMs(timeoutMs, fallbackMs);
  let timer: ReturnType<typeof setTimeout> | null = null;

  const opPromise = Promise.resolve().then(() => operation());
  // Suppress unhandled rejection if the underlying operation rejects after timeout.
  opPromise.catch(() => {});

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new ScannerOperationTimeoutError(label));
    }, effectiveTimeoutMs);
  });

  try {
    return await Promise.race([opPromise, timeoutPromise]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }
}

export function getBarcodeDetectorCtor(): BarcodeDetectorConstructor | null {
  if (typeof window === 'undefined') return null;
  try {
    const candidate = (window as unknown as { BarcodeDetector?: unknown })
      .BarcodeDetector;
    return typeof candidate === 'function'
      ? (candidate as BarcodeDetectorConstructor)
      : null;
  } catch {
    return null;
  }
}

export function getNavigatorGetUserMedia():
  ((constraints: MediaStreamConstraints) => Promise<MediaStream>) | null {
  if (typeof navigator === 'undefined') return null;
  try {
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices || typeof mediaDevices !== 'object') return null;
    const getUserMedia = mediaDevices.getUserMedia;
    if (typeof getUserMedia !== 'function') return null;
    return (constraints: MediaStreamConstraints) =>
      getUserMedia.call(mediaDevices, constraints);
  } catch {
    return null;
  }
}

export function safeStopMediaStream(stream: unknown): void {
  if (stream === null || typeof stream !== 'object') return;
  let tracks: unknown;
  try {
    const getTracks = (stream as { readonly getTracks?: unknown }).getTracks;
    if (typeof getTracks !== 'function') return;
    tracks = getTracks.call(stream);
  } catch {
    return;
  }

  forEachOwnArrayEntry(tracks, MAX_MEDIA_STREAM_TRACKS, (track) => {
    if (track === null || typeof track !== 'object') return;
    try {
      const stop = (track as { readonly stop?: unknown }).stop;
      if (typeof stop === 'function') {
        stop.call(track);
      }
    } catch {
      // Ignore track stop errors during cleanup.
    }
  });
}

export function extractFirstDetectedBarcode(hits: unknown): string | null {
  let firstValue: string | null = null;
  forEachOwnArrayEntry(hits, MAX_DETECTED_BARCODE_HITS, (entry) => {
    if (!isPlainRecord(entry)) return;
    const rawValue = readSafeOwnProp(entry, 'rawValue');
    if (typeof rawValue !== 'string') return;
    const trimmed = rawValue.trim();
    if (trimmed.length > 0) {
      firstValue = trimmed;
      return false;
    }
  });
  return firstValue;
}

export async function resolveSupportedBarcodeFormats(
  detectorCtor: BarcodeDetectorConstructor,
  timeoutMs: number = SUPPORTED_FORMATS_TIMEOUT_MS
): Promise<readonly string[] | null> {
  let getSupportedFormats: unknown;
  try {
    getSupportedFormats = detectorCtor.getSupportedFormats;
  } catch {
    return DESIRED_BARCODE_FORMATS;
  }

  if (typeof getSupportedFormats !== 'function') {
    return DESIRED_BARCODE_FORMATS;
  }

  let supported: unknown;
  try {
    supported = await withOperationTimeout(
      () =>
        (getSupportedFormats as () => Promise<readonly string[]>).call(
          detectorCtor
        ),
      timeoutMs,
      SUPPORTED_FORMATS_TIMEOUT_MS,
      'getSupportedFormats'
    );
  } catch {
    // Fall back to default desired formats when getSupportedFormats fails or times out.
    return DESIRED_BARCODE_FORMATS;
  }

  if (!safeIsArray(supported)) {
    return DESIRED_BARCODE_FORMATS;
  }

  const supportedSet = new Set<string>();
  forEachOwnArrayEntry(supported, MAX_SUPPORTED_FORMATS, (entry) => {
    if (typeof entry === 'string') {
      supportedSet.add(entry);
    }
  });

  const matched = DESIRED_BARCODE_FORMATS.filter((fmt) =>
    supportedSet.has(fmt)
  );
  if (matched.length === 0) {
    return null;
  }
  return matched;
}

export async function runImageDecodeWithTimeout(
  file: Blob & OriginImageFileLike,
  options?: RunImageDecodeWithTimeoutOptions
): Promise<OriginImageDecodeResult> {
  const decodeFn =
    typeof options?.decode === 'function'
      ? options.decode
      : decodeOriginImageFile;
  const timeoutMs = resolvePositiveTimeoutMs(
    options?.timeoutMs,
    IMAGE_DECODE_TIMEOUT_MS
  );

  try {
    const result = await withOperationTimeout(
      () => decodeFn(file),
      timeoutMs,
      IMAGE_DECODE_TIMEOUT_MS,
      'decodeOriginImageFile'
    );
    if (!isPlainRecord(result)) {
      return { ok: false, reason: 'decode_failed' };
    }
    const okProp = readSafeOwnProp(result, 'ok');
    if (okProp === true) {
      const rawValue = readSafeOwnProp(result, 'rawValue');
      const format = readSafeOwnProp(result, 'format');
      if (typeof rawValue === 'string' && rawValue.trim().length > 0) {
        return {
          ok: true,
          rawValue: rawValue.trim(),
          format:
            typeof format === 'string' && format.trim().length > 0
              ? format.trim()
              : null,
        };
      }
      return { ok: false, reason: 'decode_failed' };
    }
    if (okProp === false) {
      const reason = readSafeOwnProp(result, 'reason');
      if (isValidOriginImageDecodeError(reason)) {
        return { ok: false, reason };
      }
    }
    return { ok: false, reason: 'decode_failed' };
  } catch {
    return { ok: false, reason: 'decode_failed' };
  }
}

export async function runImageFileDecodeFlow(
  options: RunImageFileDecodeFlowOptions
): Promise<OriginImageDecodeResult> {
  const seq = ++options.sequenceRef.current;
  const isCurrentSequence = () => options.sequenceRef.current === seq;
  options.setImageDecoding(true);
  options.setImageError(null);

  let decoded: OriginImageDecodeResult = {
    ok: false,
    reason: 'decode_failed',
  };
  try {
    decoded = await runImageDecodeWithTimeout(options.file, {
      decode: options.decode,
      timeoutMs: options.timeoutMs,
    });
  } catch {
    decoded = { ok: false, reason: 'decode_failed' };
  } finally {
    if (isCurrentSequence()) {
      options.setImageDecoding(false);
    }
  }

  if (!isCurrentSequence()) return decoded;

  if (decoded.ok) {
    options.stopCamera();
    try {
      options.onDetected(decoded.rawValue);
    } catch {
      // Ignore callback errors after decode completion.
    }
    return decoded;
  }

  options.setImageError(decoded.reason);
  return decoded;
}

export async function runCameraScannerSession(
  options: RunCameraScannerSessionOptions
): Promise<void> {
  const { isCurrentRun, setStatus, setStream, stopCamera } = options;
  if (!isCurrentRun()) return;

  const supportedFormatsTimeoutMs = resolvePositiveTimeoutMs(
    options.timeouts?.getSupportedFormatsMs,
    SUPPORTED_FORMATS_TIMEOUT_MS
  );
  const getUserMediaTimeoutMs = resolvePositiveTimeoutMs(
    options.timeouts?.getUserMediaMs,
    CAMERA_PERMISSION_TIMEOUT_MS
  );
  const videoPlayTimeoutMs = resolvePositiveTimeoutMs(
    options.timeouts?.videoPlayMs,
    VIDEO_PLAY_TIMEOUT_MS
  );
  const detectFrameTimeoutMs = resolvePositiveTimeoutMs(
    options.timeouts?.detectFrameMs,
    DETECT_FRAME_TIMEOUT_MS
  );
  const scanIntervalMs = resolvePositiveTimeoutMs(
    options.timeouts?.scanIntervalMs,
    SCAN_INTERVAL_MS
  );

  let DetectorCtor: BarcodeDetectorConstructor | null = null;
  let getUserMedia:
    ((constraints: MediaStreamConstraints) => Promise<MediaStream>) | null =
    null;
  try {
    DetectorCtor = options.getDetectorCtor();
    getUserMedia = options.getGetUserMedia();
  } catch {
    if (isCurrentRun()) setStatus('unsupported');
    return;
  }

  if (
    typeof DetectorCtor !== 'function' ||
    typeof getUserMedia !== 'function'
  ) {
    if (isCurrentRun()) setStatus('unsupported');
    return;
  }

  setStatus('starting');

  const formats = await resolveSupportedBarcodeFormats(
    DetectorCtor,
    supportedFormatsTimeoutMs
  );
  if (!isCurrentRun()) return;
  if (formats === null || formats.length === 0) {
    setStatus('unsupported');
    return;
  }

  let detector: BarcodeDetectorInstance;
  let detectFn: BarcodeDetectorInstance['detect'];
  try {
    const candidate = new DetectorCtor({ formats });
    if (
      !candidate ||
      typeof candidate !== 'object' ||
      typeof candidate.detect !== 'function'
    ) {
      if (isCurrentRun()) setStatus('unsupported');
      return;
    }
    detector = candidate;
    detectFn = candidate.detect;
  } catch {
    if (isCurrentRun()) setStatus('unsupported');
    return;
  }

  if (!isCurrentRun()) return;

  let streamWaitSettled = false;
  let streamStoppedEarly = false;
  const rawStreamPromise = Promise.resolve().then(() =>
    getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false,
    })
  );
  const guardedStreamPromise = rawStreamPromise.then((resolvedStream) => {
    if (streamWaitSettled || !isCurrentRun()) {
      streamStoppedEarly = true;
      safeStopMediaStream(resolvedStream);
    }
    return resolvedStream;
  });
  guardedStreamPromise.catch(() => {});

  let stream: MediaStream;
  try {
    stream = await withOperationTimeout(
      () => guardedStreamPromise,
      getUserMediaTimeoutMs,
      CAMERA_PERMISSION_TIMEOUT_MS,
      'getUserMedia'
    );
  } catch {
    if (isCurrentRun()) {
      stopCamera();
      setStatus('denied');
    }
    return;
  } finally {
    streamWaitSettled = true;
  }

  if (!isCurrentRun()) {
    if (!streamStoppedEarly) {
      safeStopMediaStream(stream);
    }
    return;
  }

  if (!stream || typeof stream !== 'object') {
    stopCamera();
    setStatus('denied');
    return;
  }

  setStream(stream);
  let video: ScannerVideoElementLike | null = null;
  try {
    video = options.getVideoElement();
  } catch {
    video = null;
  }
  if (!video) {
    safeStopMediaStream(stream);
    stopCamera();
    setStatus('denied');
    return;
  }

  try {
    video.srcObject = stream;
    await withOperationTimeout(
      () => {
        const playFn = video.play;
        if (typeof playFn !== 'function') {
          throw new Error('video.play is unavailable');
        }
        return playFn.call(video);
      },
      videoPlayTimeoutMs,
      VIDEO_PLAY_TIMEOUT_MS,
      'video.play'
    );
  } catch {
    if (isCurrentRun()) {
      safeStopMediaStream(stream);
      stopCamera();
      setStatus('denied');
    } else {
      safeStopMediaStream(stream);
    }
    return;
  }

  if (!isCurrentRun()) {
    safeStopMediaStream(stream);
    return;
  }
  setStatus('active');

  const scanTick = async () => {
    if (!isCurrentRun()) return;
    let el: ScannerVideoElementLike | null = null;
    let readyState = 0;
    try {
      el = options.getVideoElement();
      readyState = el && typeof el.readyState === 'number' ? el.readyState : 0;
    } catch {
      el = null;
      readyState = 0;
    }

    if (el && readyState >= 2) {
      try {
        const hits = await withOperationTimeout(
          () => detectFn.call(detector, el as unknown as ImageBitmapSource),
          detectFrameTimeoutMs,
          DETECT_FRAME_TIMEOUT_MS,
          'detector.detect'
        );
        if (!isCurrentRun()) return;
        const firstValue = extractFirstDetectedBarcode(hits);
        if (firstValue) {
          stopCamera();
          try {
            options.onDetected(firstValue);
          } catch {
            // Ignore callback errors after camera teardown.
          }
          return;
        }
      } catch {
        // Ignore transient frame decode or timeout errors and continue scanning.
      }
    }

    if (isCurrentRun()) {
      options.scheduleTimer(() => {
        void scanTick();
      }, scanIntervalMs);
    }
  };

  if (isCurrentRun()) {
    options.scheduleTimer(() => {
      void scanTick();
    }, scanIntervalMs);
  }
}

export default function CameraBarcodeScannerModal({
  open,
  onClose,
  onDetected,
}: CameraBarcodeScannerModalProps) {
  const t = useTranslations('inspect');
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeRunIdRef = useRef(0);
  const imageDecodeSeqRef = useRef(0);
  const onDetectedRef = useRef(onDetected);
  const [status, setStatus] = useState<ScannerStatus>('starting');
  const [retryCount, setRetryCount] = useState(0);
  const [imageDecoding, setImageDecoding] = useState(false);
  const [imageError, setImageError] = useState<OriginImageDecodeError | null>(
    null
  );

  useEffect(() => {
    onDetectedRef.current = onDetected;
  }, [onDetected]);

  const stopCamera = useCallback(() => {
    activeRunIdRef.current += 1;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const stream = streamRef.current;
    streamRef.current = null;
    if (stream) {
      safeStopMediaStream(stream);
    }
    const video = videoRef.current;
    if (video) {
      try {
        video.pause();
      } catch {
        // Ignore media pause errors during cleanup.
      }
      try {
        video.srcObject = null;
      } catch {
        // Ignore media detach errors during cleanup.
      }
    }
  }, []);

  const handleImageFileChange = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    let file: File | undefined;
    try {
      file = e.target.files?.[0];
    } catch {
      return;
    }
    try {
      e.target.value = '';
    } catch {
      // Ignore input reset errors on read-only synthetic targets.
    }
    if (!file) return;

    await runImageFileDecodeFlow({
      file,
      sequenceRef: imageDecodeSeqRef,
      setImageDecoding,
      setImageError,
      stopCamera,
      onDetected: (rawCode) => {
        onDetectedRef.current(rawCode);
      },
    });
  };

  useEffect(() => {
    return () => {
      imageDecodeSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!open) {
      imageDecodeSeqRef.current += 1;
      stopCamera();
      setImageDecoding(false);
      setImageError(null);
      return;
    }

    const runId = ++activeRunIdRef.current;
    const isCurrentRun = () => activeRunIdRef.current === runId;

    void runCameraScannerSession({
      getDetectorCtor: getBarcodeDetectorCtor,
      getGetUserMedia: getNavigatorGetUserMedia,
      getVideoElement: () => videoRef.current,
      isCurrentRun,
      setStatus,
      setStream: (stream) => {
        streamRef.current = stream;
      },
      scheduleTimer: (fn, delayMs) => {
        if (timerRef.current !== null) {
          clearTimeout(timerRef.current);
        }
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          fn();
        }, delayMs);
      },
      stopCamera,
      onDetected: (rawCode) => {
        onDetectedRef.current(rawCode);
      },
    });

    return () => {
      stopCamera();
    };
  }, [open, retryCount, stopCamera]);

  if (!open) return null;

  return (
    <Card
      className="mt-[16px] border-border-strong bg-surface p-[16px] sm:p-[20px]"
      data-testid="origin-camera-scanner-panel"
      role="region"
      aria-label={t('originCameraTitle')}
    >
      <div className="mb-[12px] flex flex-wrap items-center justify-between gap-[8px]">
        <div className="min-w-0">
          <h3 className="m-[0px]! text-[15px]! leading-[1.3]! font-bold! text-fg-primary!">
            {t('originCameraTitle')}
          </h3>
          <p className="mt-[4px]! mb-[0px]! text-[13px]! leading-[1.5]! text-fg-secondary!">
            {t('originCameraPrivacyNote')}
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-[44px] shrink-0 sm:min-h-9"
          data-testid="origin-camera-close-btn"
          onClick={() => {
            stopCamera();
            onClose();
          }}
        >
          {t('originCameraCloseBtn')}
        </Button>
      </div>

      {status === 'unsupported' ? (
        <div
          className="rounded-[10px] border-[1px] border-solid border-status-warn-fg/30 bg-status-warn-bg p-[14px] text-[13px] text-status-warn-fg"
          data-testid="origin-camera-unsupported"
        >
          <div className="mb-[4px] flex items-center gap-[8px] font-bold">
            <InspectIcon
              name="exclamationTriangleFill"
              aria-hidden="true"
              className="shrink-0"
            />
            <span>{t('originCameraUnsupportedTitle')}</span>
          </div>
          <p className="m-[0px]! leading-[1.5]!">
            {t('originCameraUnsupportedDesc')}
          </p>
        </div>
      ) : status === 'denied' ? (
        <div
          className="rounded-[10px] border-[1px] border-solid border-status-bad-fg/30 bg-status-bad-bg p-[14px] text-[13px] text-status-bad-fg"
          data-testid="origin-camera-denied"
        >
          <div className="mb-[8px] flex items-start gap-[8px] font-medium">
            <InspectIcon
              name="exclamationTriangleFill"
              aria-hidden="true"
              className="mt-[2px] shrink-0"
            />
            <span>{t('originCameraPermissionDenied')}</span>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-[44px] sm:min-h-9"
            onClick={() => setRetryCount((c) => c + 1)}
          >
            {t('originCameraRetryBtn')}
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-[10px]">
          <div className="relative overflow-hidden rounded-[10px] border-[1px] border-solid border-border-strong bg-canvas">
            <video
              ref={videoRef}
              muted
              playsInline
              className="block max-h-[280px] w-full object-contain"
            />
          </div>
          <div className="text-[13px] text-fg-secondary">
            {status === 'starting'
              ? t('originCameraStarting')
              : t('originCameraActiveHint')}
          </div>
        </div>
      )}

      {/* Client-side image upload fallback inside scanner modal */}
      <div className="mt-[12px] flex flex-col gap-[8px] border-t-[1px] border-solid border-border-subtle pt-[12px]">
        <div className="flex flex-wrap items-center gap-[8px]">
          <input
            ref={fileInputRef}
            type="file"
            accept={ORIGIN_IMAGE_ACCEPT_ATTR}
            className="sr-only"
            data-testid="origin-camera-image-input"
            aria-label={t('originImageUploadBtn')}
            onChange={(e) => {
              void handleImageFileChange(e);
            }}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={imageDecoding}
            className="min-h-[44px] sm:min-h-9"
            data-testid="origin-camera-upload-btn"
            onClick={() => fileInputRef.current?.click()}
          >
            <InspectIcon name="search" aria-hidden="true" />
            <span>
              {imageDecoding
                ? t('originImageDecoding')
                : t('originImageCameraFallbackBtn')}
            </span>
          </Button>
        </div>
        {imageError && (
          <div
            role="alert"
            className="rounded-[8px] border-[1px] border-solid border-status-warn-fg/30 bg-status-warn-bg p-[10px] text-[13px] leading-[1.45] text-status-warn-fg"
            data-testid="origin-camera-image-error"
          >
            {t(getOriginImageDecodeErrorKey(imageError))}
          </div>
        )}
      </div>
    </Card>
  );
}
