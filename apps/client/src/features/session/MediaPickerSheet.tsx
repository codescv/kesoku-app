import { useCallback, useEffect, useRef, useState } from 'react';
import { Sheet, UiIcon, useT } from '@kesoku/ui';
import { actions } from '../../lib/store';
import {
  isCameraCancelError,
  isCameraPermissionError,
  isCameraUnavailableError,
  pickImages,
  supportsDesktopLiveCamera,
} from '../../native/camera';

export interface StagedPhoto {
  file: File;
  preview: string;
}

export interface MediaPickerSheetProps {
  open: boolean;
  files: readonly StagedPhoto[];
  maxFiles: number;
  busy?: boolean;
  sessionKey?: string | null;
  onClose: () => void;
  onAddFiles: (picked: File[]) => Promise<void> | void;
  onRemoveFile: (index: number) => void;
  onBeginStaging?: () => () => void;
}

type SheetView = 'picker' | 'camera';
type CameraPhase = 'starting' | 'live' | 'preview' | 'denied' | 'unavailable';

function stopStream(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      /* ignore */
    }
  }
}

async function captureVideoFrame(video: HTMLVideoElement): Promise<File | null> {
  const width = video.videoWidth;
  const height = video.videoHeight;
  if (!width || !height) return null;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(video, 0, 0, width, height);
  const blob: Blob | null = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
  if (!blob) return null;
  return new File([blob], `photo-${Date.now()}.jpg`, { type: 'image/jpeg' });
}

function uniqueVideoDevices(devices: readonly MediaDeviceInfo[]): MediaDeviceInfo[] {
  const seen = new Set<string>();
  const out: MediaDeviceInfo[] = [];
  for (const d of devices) {
    if (d.kind !== 'videoinput' || !d.deviceId || seen.has(d.deviceId)) continue;
    seen.add(d.deviceId);
    out.push(d);
  }
  return out;
}

/**
 * Discord-inspired media attachment sheet:
 * - Dual-action top tiles: Take Photo (Camera) & Photo Library (Gallery)
 * - Compact horizontal staged thumbnails tray with quick remove buttons & slot count
 * - Inline live webcam capture view on desktop web (with shutter, camera flip, retake/use, fallback)
 */
export function MediaPickerSheet({
  open,
  files,
  maxFiles,
  busy = false,
  sessionKey = null,
  onClose,
  onAddFiles,
  onRemoveFile,
  onBeginStaging,
}: MediaPickerSheetProps) {
  const t = useT();
  const [view, setView] = useState<SheetView>('picker');
  const [picking, setPicking] = useState<'camera' | 'photos' | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [camPhase, setCamPhase] = useState<CameraPhase>('starting');
  const [videoDevices, setVideoDevices] = useState<MediaDeviceInfo[]>([]);
  const [deviceIndex, setDeviceIndex] = useState(0);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);
  const [captured, setCaptured] = useState<StagedPhoto | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const capturedRef = useRef<StagedPhoto | null>(null);
  capturedRef.current = captured;
  const openRef = useRef(open);
  openRef.current = open;
  const viewRef = useRef<SheetView>(view);
  viewRef.current = view;
  const pickTokenRef = useRef(0);
  const scopeTokenRef = useRef(0);
  const prevSessionKeyRef = useRef(sessionKey);
  const pickingRef = useRef(false);
  const mountedRef = useRef(true);
  const captureTokenRef = useRef(0);
  const capturingRef = useRef(false);

  const remaining = Math.max(0, maxFiles - files.length);
  const isFull = remaining <= 0;
  const isBusy = busy || picking !== null;

  const clearCaptured = useCallback(() => {
    const prev = capturedRef.current;
    if (prev) {
      URL.revokeObjectURL(prev.preview);
      capturedRef.current = null;
    }
    setCaptured(null);
  }, []);

  const teardownCamera = useCallback(() => {
    stopStream(streamRef.current);
    streamRef.current = null;
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  // Switching sessions invalidates both pre-selection and post-selection in-flight picks.
  useEffect(() => {
    if (prevSessionKeyRef.current !== sessionKey) {
      prevSessionKeyRef.current = sessionKey;
      scopeTokenRef.current += 1;
      pickTokenRef.current += 1;
      pickingRef.current = false;
      setPicking(null);
    }
  }, [sessionKey]);

  // Reset view, cancel stale pre-selection picker/capture tokens, and clean up resources whenever the sheet closes.
  useEffect(() => {
    if (!open) {
      pickTokenRef.current += 1;
      pickingRef.current = false;
      setPicking(null);
      captureTokenRef.current += 1;
      capturingRef.current = false;
      setCapturing(false);
      teardownCamera();
      clearCaptured();
      setView('picker');
      setCamPhase('starting');
      setDeviceIndex(0);
      setSelectedDeviceId(null);
      setVideoDevices([]);
    }
  }, [open, teardownCamera, clearCaptured]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      scopeTokenRef.current += 1;
      pickTokenRef.current += 1;
      pickingRef.current = false;
      captureTokenRef.current += 1;
      capturingRef.current = false;
      teardownCamera();
      clearCaptured();
    };
  }, [teardownCamera, clearCaptured]);

  // Start / restart live desktop webcam whenever view === 'camera' and not showing a captured preview.
  const needsLiveStream = open && view === 'camera' && !captured;

  useEffect(() => {
    if (!needsLiveStream) {
      teardownCamera();
      return;
    }

    let cancelled = false;
    setCamPhase('starting');

    async function startLiveCamera() {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        if (!cancelled) setCamPhase('unavailable');
        return;
      }

      const videoConstraint: MediaTrackConstraints = selectedDeviceId
        ? { deviceId: { exact: selectedDeviceId }, width: { ideal: 1280 }, height: { ideal: 720 } }
        : { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } };

      try {
        const stream = await navigator.mediaDevices.getUserMedia({ video: videoConstraint, audio: false });
        if (cancelled) {
          stopStream(stream);
          return;
        }
        teardownCamera();
        streamRef.current = stream;
        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          await video.play().catch(() => undefined);
        }
        if (cancelled) {
          teardownCamera();
          return;
        }
        setCamPhase('live');

        if (typeof navigator.mediaDevices.enumerateDevices === 'function') {
          try {
            const devices = await navigator.mediaDevices.enumerateDevices();
            if (!cancelled) {
              const cams = uniqueVideoDevices(devices);
              setVideoDevices(cams);
              const activeTrackId = stream.getVideoTracks?.()[0]?.getSettings?.().deviceId;
              if (activeTrackId) {
                const idx = cams.findIndex((c) => c.deviceId === activeTrackId);
                if (idx >= 0) setDeviceIndex(idx);
              }
            }
          } catch {
            /* device enumeration optional */
          }
        }
      } catch (err) {
        if (cancelled) return;
        if (isCameraPermissionError(err)) setCamPhase('denied');
        else setCamPhase('unavailable');
      }
    }

    void startLiveCamera();

    return () => {
      cancelled = true;
      teardownCamera();
    };
  }, [needsLiveStream, selectedDeviceId, teardownCamera]);

  const handleClose = useCallback(() => {
    pickTokenRef.current += 1;
    pickingRef.current = false;
    captureTokenRef.current += 1;
    capturingRef.current = false;
    openRef.current = false;
    setPicking(null);
    setCapturing(false);
    teardownCamera();
    clearCaptured();
    onClose();
  }, [teardownCamera, clearCaptured, onClose]);

  const closeAfterSelection = useCallback(() => {
    if (!openRef.current) return;
    openRef.current = false;
    pickingRef.current = false;
    captureTokenRef.current += 1;
    capturingRef.current = false;
    setPicking(null);
    setCapturing(false);
    teardownCamera();
    clearCaptured();
    onClose();
  }, [teardownCamera, clearCaptured, onClose]);

  const stagePickedFiles = useCallback(
    (picked: File[]) => {
      try {
        void Promise.resolve(onAddFiles(picked)).catch(() => {
          if (mountedRef.current) actions.toast(t('composer.uploadFailed'), 'error');
        });
      } catch {
        if (mountedRef.current) actions.toast(t('composer.uploadFailed'), 'error');
      }
    },
    [onAddFiles, t],
  );

  const handleGalleryPick = async () => {
    if (!openRef.current || isFull || isBusy || pickingRef.current) return;
    const token = ++pickTokenRef.current;
    const scopeToken = scopeTokenRef.current;
    pickingRef.current = true;
    setPicking('photos');
    let didAutoClose = false;
    let finishPending: (() => void) | undefined;
    try {
      const picked = await pickImages(remaining, {
        source: 'photos',
        onSelected: () => {
          if (
            didAutoClose ||
            !mountedRef.current ||
            pickTokenRef.current !== token ||
            scopeTokenRef.current !== scopeToken ||
            !openRef.current
          ) {
            return;
          }
          didAutoClose = true;
          finishPending = onBeginStaging?.();
          closeAfterSelection();
        },
      });
      if (!mountedRef.current || scopeTokenRef.current !== scopeToken) return;
      if (!didAutoClose && (pickTokenRef.current !== token || !openRef.current)) return;
      if (picked.length > 0) {
        if (!didAutoClose && openRef.current) handleClose();
        stagePickedFiles(picked);
      }
    } catch (err) {
      if (!mountedRef.current || scopeTokenRef.current !== scopeToken) return;
      if (!didAutoClose && pickTokenRef.current !== token) return;
      if (!isCameraCancelError(err)) {
        actions.toast(isCameraPermissionError(err) ? t('media.photosDenied') : t('composer.uploadFailed'), 'error');
      }
    } finally {
      finishPending?.();
      if (!didAutoClose && pickTokenRef.current === token) {
        pickingRef.current = false;
        if (mountedRef.current) setPicking(null);
      }
    }
  };

  const handleCameraTile = async () => {
    if (!openRef.current || isFull || isBusy || pickingRef.current) return;
    if (supportsDesktopLiveCamera()) {
      clearCaptured();
      setView('camera');
      return;
    }
    const token = ++pickTokenRef.current;
    const scopeToken = scopeTokenRef.current;
    pickingRef.current = true;
    setPicking('camera');
    let didAutoClose = false;
    let finishPending: (() => void) | undefined;
    try {
      const picked = await pickImages(1, {
        source: 'camera',
        onSelected: () => {
          if (
            didAutoClose ||
            !mountedRef.current ||
            pickTokenRef.current !== token ||
            scopeTokenRef.current !== scopeToken ||
            !openRef.current
          ) {
            return;
          }
          didAutoClose = true;
          finishPending = onBeginStaging?.();
          closeAfterSelection();
        },
      });
      if (!mountedRef.current || scopeTokenRef.current !== scopeToken) return;
      if (!didAutoClose && (pickTokenRef.current !== token || !openRef.current)) return;
      if (picked.length > 0) {
        if (!didAutoClose && openRef.current) handleClose();
        stagePickedFiles(picked);
      }
    } catch (err) {
      if (!mountedRef.current || scopeTokenRef.current !== scopeToken) return;
      if (!didAutoClose && pickTokenRef.current !== token) return;
      if (!isCameraCancelError(err)) {
        const msg = isCameraPermissionError(err)
          ? t('media.cameraDenied')
          : isCameraUnavailableError(err)
            ? t('media.cameraUnavailable')
            : t('media.cameraFailed');
        actions.toast(msg, 'error');
      }
    } finally {
      finishPending?.();
      if (!didAutoClose && pickTokenRef.current === token) {
        pickingRef.current = false;
        if (mountedRef.current) setPicking(null);
      }
    }
  };

  const handleShutter = async () => {
    const video = videoRef.current;
    if (capturingRef.current || !video || camPhase !== 'live') return;
    if (!video.videoWidth || !video.videoHeight) {
      actions.toast(t('media.cameraFailed'), 'error');
      return;
    }
    capturingRef.current = true;
    setCapturing(true);
    const token = ++captureTokenRef.current;
    try {
      const file = await captureVideoFrame(video);
      if (captureTokenRef.current !== token || !openRef.current || viewRef.current !== 'camera') return;
      if (!file) {
        actions.toast(t('media.cameraFailed'), 'error');
        return;
      }
      teardownCamera();
      clearCaptured();
      const next: StagedPhoto = { file, preview: URL.createObjectURL(file) };
      capturedRef.current = next;
      setCaptured(next);
      setCamPhase('preview');
    } finally {
      if (captureTokenRef.current === token) {
        capturingRef.current = false;
        setCapturing(false);
      }
    }
  };

  const handleFlipCamera = () => {
    if (videoDevices.length <= 1) return;
    const nextIndex = (deviceIndex + 1) % videoDevices.length;
    setDeviceIndex(nextIndex);
    setSelectedDeviceId(videoDevices[nextIndex]?.deviceId ?? null);
  };

  const handleUsePhoto = () => {
    const photo = capturedRef.current;
    if (!openRef.current || !photo || isBusy || pickingRef.current) return;
    const file = photo.file;
    handleClose();
    stagePickedFiles([file]);
  };

  const handleRetake = () => {
    captureTokenRef.current += 1;
    capturingRef.current = false;
    setCapturing(false);
    clearCaptured();
    setCamPhase('starting');
  };

  const inCameraView = view === 'camera';

  return (
    <Sheet
      open={open}
      onClose={handleClose}
      title={inCameraView ? t('media.cameraTitle') : t('media.pickerTitle')}
      onBack={
        inCameraView
          ? () => {
              captureTokenRef.current += 1;
              capturingRef.current = false;
              setCapturing(false);
              teardownCamera();
              clearCaptured();
              setView('picker');
            }
          : undefined
      }
      className="k-media-sheet"
    >
      {!inCameraView ? (
        <div className="k-media-picker" data-testid="media-picker-sheet">
          <div className="k-media-tiles">
            <button
              type="button"
              className="k-media-tile is-camera"
              data-testid="media-tile-camera"
              disabled={isFull || isBusy}
              onClick={() => void handleCameraTile()}
            >
              <span className="k-media-tile-icon" aria-hidden>
                <UiIcon name="camera" size={26} />
              </span>
              <span className="k-media-tile-title">{t('media.takePhoto')}</span>
              <span className="k-media-tile-sub">
                {isFull ? t('media.slotsFull', { max: maxFiles }) : t('media.takePhotoSub')}
              </span>
            </button>

            <button
              type="button"
              className="k-media-tile is-gallery"
              data-testid="media-tile-gallery"
              disabled={isFull || isBusy}
              onClick={() => void handleGalleryPick()}
            >
              <span className="k-media-tile-icon" aria-hidden>
                <UiIcon name="image" size={26} />
              </span>
              <span className="k-media-tile-title">{t('media.choosePhotos')}</span>
              <span className="k-media-tile-sub">
                {isFull ? t('media.slotsFull', { max: maxFiles }) : t('media.remainingSlots', { count: remaining })}
              </span>
            </button>
          </div>

          {files.length > 0 && (
            <div className="k-media-staged" data-testid="media-staged-tray">
              <div className="k-media-staged-head">
                <span className="k-media-staged-count">{t('media.stagedCount', { count: files.length, max: maxFiles })}</span>
                <button type="button" className="k-media-staged-done" onClick={handleClose}>
                  {t('media.done')}
                </button>
              </div>
              <div className="k-media-staged-strip" data-sheet-no-drag="">
                {files.map((f, i) => (
                  <span key={f.preview} className="k-media-staged-thumb">
                    <img src={f.preview} alt={t('common.imageN', { n: i + 1 })} />
                    <button
                      type="button"
                      className="k-media-staged-remove"
                      aria-label={t('common.remove')}
                      disabled={isBusy}
                      onClick={() => onRemoveFile(i)}
                    >
                      <UiIcon name="close" size={12} />
                    </button>
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="k-cam-view" data-testid="desktop-camera-view">
          <div className="k-cam-stage" data-sheet-no-drag="">
            {captured ? (
              <img src={captured.preview} alt={t('media.cameraTitle')} className="k-cam-preview-img" data-testid="camera-captured-preview" />
            ) : (
              <video ref={videoRef} className="k-cam-video" playsInline muted autoPlay />
            )}

            {camPhase === 'starting' && !captured && (
              <div className="k-cam-overlay" role="status">
                <span>{t('media.cameraStarting')}</span>
              </div>
            )}

            {(camPhase === 'denied' || camPhase === 'unavailable') && !captured && (
              <div className="k-cam-overlay is-error" data-testid="camera-fallback" role="alert">
                <span className="k-cam-fallback-icon" aria-hidden>
                  <UiIcon name="camera" size={28} />
                </span>
                <p>{camPhase === 'denied' ? t('media.cameraDenied') : t('media.cameraUnavailable')}</p>
                <button
                  type="button"
                  className="k-btn k-btn-primary k-btn-sm"
                  data-testid="camera-fallback-gallery"
                  disabled={isFull || isBusy}
                  onClick={() => void handleGalleryPick()}
                >
                  <UiIcon name="image" size={16} /> {t('media.chooseFromFile')}
                </button>
              </div>
            )}
          </div>

          {captured ? (
            <div className="k-cam-bar is-preview">
              <button type="button" className="k-btn k-btn-ghost" data-testid="camera-retake" disabled={isBusy} onClick={handleRetake}>
                <UiIcon name="refresh" size={16} /> {t('media.retake')}
              </button>
              <button
                type="button"
                className="k-btn k-btn-primary"
                data-testid="camera-use-photo"
                disabled={isBusy}
                onClick={handleUsePhoto}
              >
                <UiIcon name="check" size={16} /> {t('media.usePhoto')}
              </button>
            </div>
          ) : camPhase === 'live' ? (
            <div className="k-cam-bar is-live">
              <div className="k-cam-slot">
                {videoDevices.length > 1 && (
                  <button
                    type="button"
                    className="k-icon-btn k-cam-flip"
                    data-testid="camera-flip"
                    aria-label={t('media.flipCameraAria')}
                    onClick={handleFlipCamera}
                  >
                    <UiIcon name="switch-camera" size={20} />
                  </button>
                )}
              </div>
              <button
                type="button"
                className="k-cam-shutter"
                data-testid="camera-shutter"
                aria-label={t('media.shutterAria')}
                disabled={capturing}
                onClick={() => void handleShutter()}
              >
                <span className="k-cam-shutter-inner" aria-hidden />
              </button>
              <div className="k-cam-slot is-end">
                <button
                  type="button"
                  className="k-icon-btn"
                  aria-label={t('media.choosePhotos')}
                  disabled={isFull || isBusy}
                  onClick={() => void handleGalleryPick()}
                >
                  <UiIcon name="image" size={20} />
                </button>
              </div>
            </div>
          ) : null}
        </div>
      )}
    </Sheet>
  );
}
