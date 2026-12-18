'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { InspectIcon } from '@/components/inspect/InspectIcon';
import {
  ORIGIN_IMAGE_ACCEPT_ATTR,
  decodeOriginImageFile,
  type OriginImageDecodeError,
} from '@/lib/origin-image-decode';

interface DetectedBarcodeLike {
  readonly rawValue?: string;
}

interface BarcodeDetectorInstance {
  detect: (
    source: ImageBitmapSource
  ) => Promise<readonly DetectedBarcodeLike[]>;
}

interface BarcodeDetectorConstructor {
  new (options?: {
    readonly formats?: readonly string[];
  }): BarcodeDetectorInstance;
  getSupportedFormats?: () => Promise<readonly string[]>;
}

type ScannerStatus = 'starting' | 'active' | 'unsupported' | 'denied';

const DESIRED_BARCODE_FORMATS = [
  'qr_code',
  'ean_13',
  'ean_8',
  'upc_a',
] as const;

const SCAN_INTERVAL_MS = 220;

export interface CameraBarcodeScannerModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onDetected: (rawCode: string) => void;
}

function getBarcodeDetectorCtor(): BarcodeDetectorConstructor | null {
  if (typeof window === 'undefined') return null;
  const candidate = (window as unknown as { BarcodeDetector?: unknown })
    .BarcodeDetector;
  return typeof candidate === 'function'
    ? (candidate as BarcodeDetectorConstructor)
    : null;
}

function imageDecodeErrorKey(reason: OriginImageDecodeError): string {
  switch (reason) {
    case 'unsupported_browser':
      return 'originImageErrorUnsupported';
    case 'invalid_type':
      return 'originImageErrorInvalidType';
    case 'file_too_large':
      return 'originImageErrorTooLarge';
    case 'empty_file':
      return 'originImageErrorEmpty';
    case 'no_code_found':
      return 'originImageErrorNoCode';
    default:
      return 'originImageErrorDecodeFailed';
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
  const [status, setStatus] = useState<ScannerStatus>('starting');
  const [retryCount, setRetryCount] = useState(0);
  const [imageDecoding, setImageDecoding] = useState(false);
  const [imageError, setImageError] = useState<OriginImageDecodeError | null>(
    null
  );

  const stopCamera = useCallback(() => {
    activeRunIdRef.current += 1;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const stream = streamRef.current;
    streamRef.current = null;
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track stop errors during cleanup.
        }
      }
    }
    const video = videoRef.current;
    if (video) {
      try {
        video.pause();
        video.srcObject = null;
      } catch {
        // Ignore media detach errors during cleanup.
      }
    }
  }, []);

  const handleImageFileChange = async (
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    const seq = ++imageDecodeSeqRef.current;
    setImageDecoding(true);
    setImageError(null);
    const decoded = await decodeOriginImageFile(file);
    if (imageDecodeSeqRef.current !== seq) return;
    setImageDecoding(false);

    if (decoded.ok) {
      stopCamera();
      onDetected(decoded.rawValue);
      return;
    }
    setImageError(decoded.reason);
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

    const DetectorCtor = getBarcodeDetectorCtor();
    const hasGetUserMedia =
      typeof navigator !== 'undefined' &&
      typeof navigator.mediaDevices?.getUserMedia === 'function';

    if (!DetectorCtor || !hasGetUserMedia) {
      setStatus('unsupported');
      return;
    }

    setStatus('starting');

    const startScanner = async () => {
      try {
        let formats: readonly string[] = DESIRED_BARCODE_FORMATS;
        if (typeof DetectorCtor.getSupportedFormats === 'function') {
          try {
            const supported = await DetectorCtor.getSupportedFormats();
            const matched = DESIRED_BARCODE_FORMATS.filter((fmt) =>
              supported.includes(fmt)
            );
            if (matched.length === 0) {
              if (isCurrentRun()) setStatus('unsupported');
              return;
            }
            formats = matched;
          } catch {
            // Fall back to default desired formats when getSupportedFormats fails.
          }
        }

        const detector = new DetectorCtor({ formats });
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        });

        if (!isCurrentRun()) {
          for (const track of stream.getTracks()) {
            try {
              track.stop();
            } catch {
              // Ignore track cleanup errors.
            }
          }
          return;
        }

        streamRef.current = stream;
        const video = videoRef.current;
        if (!video) {
          stopCamera();
          return;
        }
        video.srcObject = stream;
        await video.play();
        if (!isCurrentRun()) {
          stopCamera();
          return;
        }
        setStatus('active');

        const scanTick = async () => {
          if (!isCurrentRun()) return;
          const el = videoRef.current;
          if (el && el.readyState >= 2) {
            try {
              const hits = await detector.detect(el);
              if (!isCurrentRun()) return;
              const firstValue = hits
                .map((h) =>
                  typeof h.rawValue === 'string' ? h.rawValue.trim() : ''
                )
                .find((v) => v.length > 0);
              if (firstValue) {
                stopCamera();
                onDetected(firstValue);
                return;
              }
            } catch {
              // Ignore transient frame decode errors and continue scanning.
            }
          }
          if (isCurrentRun()) {
            timerRef.current = setTimeout(() => {
              void scanTick();
            }, SCAN_INTERVAL_MS);
          }
        };

        timerRef.current = setTimeout(() => {
          void scanTick();
        }, SCAN_INTERVAL_MS);
      } catch {
        if (isCurrentRun()) {
          stopCamera();
          setStatus('denied');
        }
      }
    };

    void startScanner();

    return () => {
      stopCamera();
    };
  }, [open, retryCount, onDetected, stopCamera]);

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
            {t(imageDecodeErrorKey(imageError))}
          </div>
        )}
      </div>
    </Card>
  );
}
