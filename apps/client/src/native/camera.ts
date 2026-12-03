import { Camera, CameraResultType, CameraSource, MediaTypeSelection } from '@capacitor/camera';
import { isNative } from './platform';

export interface PickImagesOptions {
  /**
   * `'camera'` takes a new photo (native: system camera via `Camera.takePhoto`; web: the `capture`
   * attribute so mobile browsers open the camera directly); `'gallery'` / `'photos'` (default)
   * opens the photo library picker.
   */
  source?: 'gallery' | 'photos' | 'camera';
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

async function webPathToFile(webPath: string, index: number): Promise<File> {
  const res = await fetch(webPath);
  if (!res.ok) throw new Error(`camera: cannot read picked image (${res.status})`);
  const blob = await res.blob();
  const ext = (webPath.split('?')[0]?.split('.').pop() ?? '').toLowerCase();
  const type = blob.type || MIME_BY_EXT[ext] || 'image/jpeg';
  const suffix = Object.keys(MIME_BY_EXT).includes(ext) ? ext : EXT_BY_MIME[type] || 'jpg';
  return new File([blob], `image-${Date.now()}-${index}.${suffix}`, { type });
}

function dataUrlToFile(dataUrl: string, index: number): File {
  const comma = dataUrl.indexOf(',');
  const header = comma >= 0 ? dataUrl.slice(0, comma) : '';
  const body = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  const mimeMatch = /^data:([^;,]+)/i.exec(header);
  const type = mimeMatch?.[1]?.toLowerCase() || 'image/jpeg';
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  const suffix = EXT_BY_MIME[type] || 'jpg';
  return new File([bytes], `image-${Date.now()}-${index}.${suffix}`, { type });
}

interface NativePhotoLike {
  webPath?: string;
  dataUrl?: string;
  base64String?: string;
  format?: string;
}

async function photoResultToFile(photo: NativePhotoLike | null | undefined, index: number): Promise<File | null> {
  if (!photo) return null;
  if (typeof photo.webPath === 'string' && photo.webPath.length > 0) {
    return webPathToFile(photo.webPath, index);
  }
  if (typeof photo.dataUrl === 'string' && photo.dataUrl.length > 0) {
    return dataUrlToFile(photo.dataUrl, index);
  }
  if (typeof photo.base64String === 'string' && photo.base64String.length > 0) {
    const fmt = (photo.format || 'jpeg').toLowerCase();
    const mime = MIME_BY_EXT[fmt] || 'image/jpeg';
    return dataUrlToFile(`data:${mime};base64,${photo.base64String}`, index);
  }
  return null;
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
function pickWithInput(max: number, source: 'gallery' | 'photos' | 'camera'): Promise<File[]> {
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
      const files = Array.from(input.files ?? []).filter((f) => f.type.startsWith('image/'));
      finish(files.slice(0, max));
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
async function takeNativePhoto(): Promise<File[]> {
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
  const file = await photoResultToFile(photo, 0);
  return file ? [file] : [];
}

/** Native photo library: up to `limit` images. Resolves [] when the user cancels. */
async function chooseNativeGallery(limit: number): Promise<File[]> {
  let rawItems: NativePhotoLike[] = [];
  try {
    if (typeof Camera.chooseFromGallery !== 'function') {
      throw Object.assign(new Error('chooseFromGallery is not implemented'), { code: 'UNIMPLEMENTED' });
    }
    const { results } = await Camera.chooseFromGallery({
      mediaType: MediaTypeSelection.Photo,
      allowMultipleSelection: limit > 1,
      limit,
      quality: 85,
      correctOrientation: true,
    });
    rawItems = results;
  } catch (err) {
    if (isCameraCancelError(err)) return [];
    if (!isUnimplementedMethod(err)) throw err;
    try {
      const { photos } = await Camera.pickImages({
        limit,
        quality: 85,
        correctOrientation: true,
      });
      rawItems = photos;
    } catch (err2) {
      if (isCameraCancelError(err2)) return [];
      throw err2;
    }
  }

  const converted = await Promise.all(rawItems.slice(0, limit).map((item, i) => photoResultToFile(item, i)));
  return converted.filter((f): f is File => f !== null);
}

/**
 * Lets the user pick up to `max` images (call from a tap handler).
 * Native: system camera / photo picker via @capacitor/camera. Web: file input.
 * Resolves to an empty array if the user cancels.
 */
export async function pickImages(max: number, options: PickImagesOptions = {}): Promise<File[]> {
  const limit = clampMax(max);
  const source = options.source ?? 'gallery';
  if (!isNative()) return pickWithInput(limit, source);
  if (source === 'camera') return takeNativePhoto();
  return chooseNativeGallery(limit);
}
