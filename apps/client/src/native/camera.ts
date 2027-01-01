import { Camera, CameraResultType, CameraSource, MediaTypeSelection } from '@capacitor/camera';
import { isNative } from './platform';

export interface PickImagesOptions {
  /**
   * `'camera'` takes a new photo (native: system camera via `Camera.takePhoto`; web: the `capture`
   * attribute so mobile browsers open the camera directly); `'gallery'` / `'photos'` (default)
   * opens the photo library picker.
   */
  source?: 'gallery' | 'photos' | 'camera';
  /**
   * Invoked synchronously as soon as the user confirms a non-empty media selection in the native
   * picker/camera or browser file chooser, before local file fetches/decoding complete.
   */
  onSelected?: () => void;
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
};

const EXT_BY_MIME: Readonly<Record<string, string>> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heif',
};

const CANCEL_CODES = new Set(['OS-PLUG-CAMR-0006', 'OS-PLUG-CAMR-0013', 'OS-PLUG-CAMR-0020']);
const PERMISSION_CODES = new Set(['OS-PLUG-CAMR-0003', 'OS-PLUG-CAMR-0005']);
const UNAVAILABLE_CODES = new Set(['OS-PLUG-CAMR-0007']);

function errorCodeOf(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') return code.trim().toUpperCase();
  }
  return '';
}

function errorMessageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err ?? '');
}

/** True when the user dismissed the system camera or photo picker without selecting media. */
export function isCameraCancelError(err: unknown): boolean {
  if (CANCEL_CODES.has(errorCodeOf(err))) return true;
  return /cancel|no picture taken/i.test(errorMessageOf(err));
}

/** True when camera or gallery access was denied by the OS or browser. */
export function isCameraPermissionError(err: unknown): boolean {
  if (PERMISSION_CODES.has(errorCodeOf(err))) return true;
  if (err instanceof Error && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')) return true;
  return /permission|denied|not authorized/i.test(errorMessageOf(err));
}

/** True when the device has no usable camera hardware. */
export function isCameraUnavailableError(err: unknown): boolean {
  if (UNAVAILABLE_CODES.has(errorCodeOf(err))) return true;
  if (err instanceof Error && (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError')) return true;
  return /no camera|camera.*unavailable|doesn't have a camera/i.test(errorMessageOf(err));
}

function isUnimplementedMethod(err: unknown): boolean {
  if (errorCodeOf(err) === 'UNIMPLEMENTED') return true;
  if (err instanceof TypeError) return true;
  return /unimplemented|not implemented|does not have/i.test(errorMessageOf(err));
}

function clampMax(max: number): number {
  if (!Number.isFinite(max)) return 1;
  return Math.max(1, Math.min(20, Math.floor(max)));
}

const CAPACITOR_FILE_MARKER = '/_capacitor_file_/';
const WEB_PATH_FETCH_TIMEOUT_MS = 10_000;

function encodeCapacitorFileUrl(webPath: string): string {
  const idx = webPath.indexOf(CAPACITOR_FILE_MARKER);
  if (idx < 0) return webPath;
  const prefix = webPath.slice(0, idx + CAPACITOR_FILE_MARKER.length);
  const rawFilePath = webPath.slice(idx + CAPACITOR_FILE_MARKER.length);
  const encoded = rawFilePath.replace(/%/g, '%25').replace(/#/g, '%23').replace(/\?/g, '%3F');
  return `${prefix}${encoded}`;
}

function notifySelected(onSelected?: () => void): void {
  if (!onSelected) return;
  try {
    onSelected();
  } catch {
    /* ignore caller notification errors */
  }
}

async function fetchBlobWithTimeout(url: string, timeoutMs = WEB_PATH_FETCH_TIMEOUT_MS): Promise<Blob> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller?.abort();
      reject(new Error('camera: timed out reading picked image'));
    }, timeoutMs);
  });
  const work = (async () => {
    const res = await fetch(url, controller ? { signal: controller.signal } : undefined);
    if (!res.ok) throw new Error(`camera: cannot read picked image (${res.status})`);
    const blob = await res.blob();
    if (!blob || blob.size === 0) throw new Error('camera: empty picked image');
    return blob;
  })();
  // Avoid unhandled rejections if timeoutPromise wins before `work` settles.
  work.catch(() => undefined);
  try {
    return await Promise.race([work, timeoutPromise]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function webPathToFile(webPath: string, index: number): Promise<File> {
  let blob: Blob | null = null;
  let firstErr: unknown = null;
  try {
    blob = await fetchBlobWithTimeout(webPath);
  } catch (err) {
    firstErr = err;
  }
  if (!blob) {
    const encoded = encodeCapacitorFileUrl(webPath);
    if (encoded !== webPath) {
      try {
        blob = await fetchBlobWithTimeout(encoded);
      } catch (err) {
        if (!firstErr) firstErr = err;
      }
    }
  }
  if (!blob) {
    throw firstErr instanceof Error ? firstErr : new Error('camera: cannot read picked image');
  }
  const strippedExt = (webPath.split('?')[0]?.split('#')[0]?.split('.').pop() ?? '').toLowerCase();
  const rawExt = (webPath.split('.').pop() ?? '').toLowerCase();
  const ext = Object.prototype.hasOwnProperty.call(MIME_BY_EXT, strippedExt) ? strippedExt : rawExt;
  const rawBlobType = (blob.type || '').split(';')[0]?.trim().toLowerCase() || '';
  const type = rawBlobType.startsWith('image/') ? rawBlobType : MIME_BY_EXT[ext] || 'image/jpeg';
  const suffix = Object.prototype.hasOwnProperty.call(MIME_BY_EXT, ext) ? ext : EXT_BY_MIME[type] || 'jpg';
  return new File([blob], `image-${Date.now()}-${index}.${suffix}`, { type });
}

function decodeBase64Bytes(raw: string): Uint8Array<ArrayBuffer> | null {
  const compact = raw.replace(/\s+/g, '');
  if (!compact) return null;
  const standard = compact.replace(/-/g, '+').replace(/_/g, '/');
  const rem = standard.length % 4;
  if (rem === 1) return null;
  const padded = rem === 0 ? standard : standard + '='.repeat(4 - rem);
  try {
    const binary = atob(padded);
    if (binary.length === 0) return null;
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function dataUrlToFile(dataUrl: string, index: number): File | null {
  const trimmed = dataUrl.trim();
  if (!trimmed) return null;
  const comma = trimmed.indexOf(',');
  const header = comma >= 0 ? trimmed.slice(0, comma) : '';
  const body = comma >= 0 ? trimmed.slice(comma + 1) : trimmed;
  if (comma >= 0 && /^data:/i.test(header) && !/;base64/i.test(header)) {
    return null;
  }
  const mimeMatch = /^data:([^;,]+)/i.exec(header);
  const parsedType = mimeMatch?.[1]?.trim().toLowerCase() || '';
  const type = parsedType.startsWith('image/') ? parsedType : 'image/jpeg';
  const bytes = decodeBase64Bytes(body);
  if (!bytes) return null;
  const suffix = EXT_BY_MIME[type] || 'jpg';
  return new File([bytes], `image-${Date.now()}-${index}.${suffix}`, { type });
}

function inlineImageToFile(raw: string, format: string | undefined, index: number): File | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^data:/i.test(trimmed)) return dataUrlToFile(trimmed, index);
  const fmt = (format || 'jpeg').trim().toLowerCase();
  const mime = MIME_BY_EXT[fmt] || 'image/jpeg';
  const bytes = decodeBase64Bytes(trimmed);
  if (!bytes) return null;
  const suffix = EXT_BY_MIME[mime] || 'jpg';
  return new File([bytes], `image-${Date.now()}-${index}.${suffix}`, { type: mime });
}

interface NativePhotoLike {
  webPath?: string;
  dataUrl?: string;
  base64String?: string;
  outputImage?: string;
  thumbnail?: string;
  format?: string;
}

function hasNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function hasInlinePayload(value: unknown): value is string {
  if (!hasNonEmptyString(value)) return false;
  const trimmed = value.trim();
  if (/^data:/i.test(trimmed)) {
    const comma = trimmed.indexOf(',');
    if (comma < 0) return false;
    const header = trimmed.slice(0, comma);
    if (!/;base64/i.test(header)) return false;
    return trimmed.slice(comma + 1).replace(/\s+/g, '').length > 0;
  }
  return true;
}

function hasPhotoPayload(photo: NativePhotoLike | null | undefined): boolean {
  if (!photo) return false;
  return (
    hasNonEmptyString(photo.webPath) ||
    hasInlinePayload(photo.dataUrl) ||
    hasInlinePayload(photo.base64String) ||
    hasInlinePayload(photo.outputImage) ||
    hasInlinePayload(photo.thumbnail)
  );
}

function inlineFallbackFile(photo: NativePhotoLike, index: number, afterWebPathFailure: boolean): File | null {
  const candidates: Array<{ kind: 'dataUrl' | 'base64String' | 'outputImage' | 'thumbnail'; run: () => File | null }> = [];
  if (hasInlinePayload(photo.dataUrl)) {
    candidates.push({ kind: 'dataUrl', run: () => dataUrlToFile(photo.dataUrl!, index) });
  }
  if (hasInlinePayload(photo.base64String)) {
    candidates.push({ kind: 'base64String', run: () => inlineImageToFile(photo.base64String!, photo.format, index) });
  }
  if (hasInlinePayload(photo.outputImage)) {
    candidates.push({ kind: 'outputImage', run: () => inlineImageToFile(photo.outputImage!, photo.format, index) });
  }
  if (hasInlinePayload(photo.thumbnail)) {
    candidates.push({ kind: 'thumbnail', run: () => inlineImageToFile(photo.thumbnail!, 'jpeg', index) });
  }
  for (const candidate of candidates) {
    try {
      const file = candidate.run();
      if (file) {
        if (afterWebPathFailure && candidate.kind === 'thumbnail') {
          console.warn('[camera] webPath fetch failed; using inline thumbnail fallback');
        }
        return file;
      }
    } catch {
      /* try next fallback candidate */
    }
  }
  return null;
}

async function photoResultToFile(photo: NativePhotoLike | null | undefined, index: number): Promise<File | null> {
  if (!photo) return null;
  if (hasNonEmptyString(photo.webPath)) {
    try {
      return await webPathToFile(photo.webPath, index);
    } catch (err) {
      const fallback = inlineFallbackFile(photo, index, true);
      if (fallback) return fallback;
      throw err;
    }
  }
  const inline = inlineFallbackFile(photo, index, false);
  if (!inline) throw new Error('camera: invalid inline image payload');
  return inline;
}

function isLikelyImageFile(file: File): boolean {
  const type = (file.type || '').toLowerCase();
  if (type.startsWith('image/')) return true;
  if (type) return false;
  const ext = (file.name.split('.').pop() ?? '').toLowerCase();
  return Object.prototype.hasOwnProperty.call(MIME_BY_EXT, ext);
}

/**
 * True on desktop browsers where `<input capture>` only opens a file chooser and `getUserMedia`
 * can provide an inline live webcam capture experience.
 */
export function supportsDesktopLiveCamera(): boolean {
  if (isNative()) return false;
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  if (!navigator.mediaDevices?.getUserMedia) return false;
  const coarse = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
  const mobileUa = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
  return !coarse && !mobileUa;
}

/** Web picker: hidden <input type=file>. Resolves [] when the user cancels. */
function pickWithInput(max: number, source: 'gallery' | 'photos' | 'camera', onSelected?: () => void): Promise<File[]> {
  return new Promise<File[]>((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.multiple = source !== 'camera' && max > 1;
    if (source === 'camera') input.setAttribute('capture', 'environment');
    input.style.position = 'fixed';
    input.style.left = '-9999px';
    input.style.opacity = '0';
    let settled = false;
    const finish = (files: File[]): void => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(files);
    };
    input.addEventListener('change', () => {
      const files = Array.from(input.files ?? [])
        .filter(isLikelyImageFile)
        .slice(0, max);
      if (files.length > 0) notifySelected(onSelected);
      finish(files);
    });
    input.addEventListener('cancel', () => finish([]));
    document.body.appendChild(input);
    input.click();
  });
}

/**
 * Ensures the OS camera permission (Android `Manifest.permission.CAMERA` / iOS camera usage) is granted
 * before `getUserMedia` / the system camera. Resolves `true` when granted or on web; never throws.
 */
export async function ensureCameraPermission(): Promise<boolean> {
  if (!isNative()) return true;
  try {
    const cur = await Camera.checkPermissions();
    if (cur.camera === 'granted' || cur.camera === 'limited') return true;
    const next = await Camera.requestPermissions({ permissions: ['camera'] });
    return next.camera === 'granted' || next.camera === 'limited';
  } catch (err) {
    if (isUnimplementedMethod(err)) return true;
    return false;
  }
}

/** Native system camera: one new photo. Resolves [] when the user cancels. */
async function takeNativePhoto(onSelected?: () => void): Promise<File[]> {
  const granted = await ensureCameraPermission();
  if (!granted) {
    throw Object.assign(new Error('Camera permission denied'), { code: 'OS-PLUG-CAMR-0003' });
  }

  let photo: NativePhotoLike | undefined;
  try {
    if (typeof Camera.takePhoto !== 'function') {
      throw Object.assign(new Error('takePhoto is not implemented'), { code: 'UNIMPLEMENTED' });
    }
    photo = await Camera.takePhoto({ quality: 90, correctOrientation: true, editable: 'no' });
  } catch (err) {
    if (isCameraCancelError(err)) return [];
    if (!isUnimplementedMethod(err)) throw err;
    // Older native plugin builds without takePhoto: fall back to the legacy getPhoto API.
    try {
      photo = await Camera.getPhoto({
        quality: 90,
        correctOrientation: true,
        resultType: CameraResultType.Uri,
        source: CameraSource.Camera,
      });
    } catch (err2) {
      if (isCameraCancelError(err2)) return [];
      throw err2;
    }
  }
  if (!hasPhotoPayload(photo)) return [];
  notifySelected(onSelected);
  const file = await photoResultToFile(photo, 0);
  return file ? [file] : [];
}

/** Native photo library: up to `limit` images. Resolves [] when the user cancels. */
async function chooseNativeGallery(limit: number, onSelected?: () => void): Promise<File[]> {
  let rawItems: NativePhotoLike[] = [];
  try {
    if (typeof Camera.chooseFromGallery !== 'function') {
      throw Object.assign(new Error('chooseFromGallery is not implemented'), { code: 'UNIMPLEMENTED' });
    }
    const res = await Camera.chooseFromGallery({
      mediaType: MediaTypeSelection.Photo,
      allowMultipleSelection: limit > 1,
      limit,
      quality: 85,
      correctOrientation: true,
    });
    rawItems = Array.isArray(res?.results) ? res.results : [];
  } catch (err) {
    if (isCameraCancelError(err)) return [];
    if (!isUnimplementedMethod(err)) throw err;
    try {
      const res = await Camera.pickImages({
        limit,
        quality: 85,
        correctOrientation: true,
      });
      rawItems = Array.isArray(res?.photos) ? res.photos : [];
    } catch (err2) {
      if (isCameraCancelError(err2)) return [];
      throw err2;
    }
  }

  const selectedItems = rawItems.slice(0, limit).filter((item) => hasPhotoPayload(item));
  if (selectedItems.length === 0) return [];
  notifySelected(onSelected);

  const settled = await Promise.allSettled(selectedItems.map((item, i) => photoResultToFile(item, i)));
  const files: File[] = [];
  let firstRejection: unknown = null;
  for (const outcome of settled) {
    if (outcome.status === 'fulfilled') {
      if (outcome.value) files.push(outcome.value);
    } else if (firstRejection === null) {
      firstRejection = outcome.reason;
    }
  }
  if (files.length === 0 && firstRejection !== null) {
    throw firstRejection;
  }
  return files;
}

/**
 * Lets the user pick up to `max` images (call from a tap handler).
 * Native: system camera / photo picker via @capacitor/camera. Web: file input.
 * Resolves to an empty array if the user cancels.
 */
export async function pickImages(max: number, options: PickImagesOptions = {}): Promise<File[]> {
  const limit = clampMax(max);
  const source = options.source ?? 'gallery';
  if (!isNative()) return pickWithInput(limit, source, options.onSelected);
  if (source === 'camera') return takeNativePhoto(options.onSelected);
  return chooseNativeGallery(limit, options.onSelected);
}
