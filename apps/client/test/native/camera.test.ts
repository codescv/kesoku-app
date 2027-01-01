import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const capCam = vi.hoisted(() => ({
  checkPermissions: vi.fn(),
  requestPermissions: vi.fn(),
  takePhoto: vi.fn(),
  getPhoto: vi.fn(),
  chooseFromGallery: vi.fn(),
  pickImages: vi.fn(),
}));

const platformMock = vi.hoisted(() => ({
  isNative: vi.fn(() => true),
  getPlatform: vi.fn(() => 'android'),
}));

vi.mock('@capacitor/camera', () => ({
  Camera: capCam,
  CameraResultType: { Uri: 'uri', Base64: 'base64', DataUrl: 'dataUrl' },
  CameraSource: { Prompt: 'PROMPT', Camera: 'CAMERA', Photos: 'PHOTOS' },
  MediaTypeSelection: { Photo: 0, Video: 1, All: 2 },
}));

vi.mock('../../src/native/platform', () => platformMock);

import {
  ensureCameraPermission,
  isCameraCancelError,
  isCameraPermissionError,
  isCameraUnavailableError,
  pickImages,
  supportsDesktopLiveCamera,
} from '../../src/native/camera';

beforeEach(() => {
  platformMock.isNative.mockReset().mockReturnValue(true);
  capCam.checkPermissions.mockReset().mockResolvedValue({ camera: 'granted', photos: 'granted' });
  capCam.requestPermissions.mockReset().mockResolvedValue({ camera: 'granted', photos: 'granted' });
  capCam.takePhoto.mockReset();
  capCam.getPhoto.mockReset();
  capCam.chooseFromGallery.mockReset();
  capCam.pickImages.mockReset();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(new Uint8Array([0xff, 0xd8, 0xff]), { status: 200, headers: { 'Content-Type': 'image/jpeg' } })),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('native/camera', () => {
  it('takes a native photo via Camera.takePhoto after verifying permission and converts webPath to File', async () => {
    capCam.takePhoto.mockResolvedValueOnce({ webPath: 'https://localhost/_capacitor_file_/tmp/photo.jpg' });

    const files = await pickImages(1, { source: 'camera' });
    expect(capCam.checkPermissions).toHaveBeenCalledTimes(1);
    expect(capCam.takePhoto).toHaveBeenCalledWith({ quality: 90, correctOrientation: true, editable: 'no' });
    expect(capCam.getPhoto).not.toHaveBeenCalled();
    expect(files).toHaveLength(1);
    expect(files[0]!.type).toBe('image/jpeg');
  });

  it('returns [] silently on Android/iOS camera cancel without falling back to getPhoto', async () => {
    capCam.takePhoto.mockRejectedValueOnce(Object.assign(new Error('No picture taken'), { code: 'OS-PLUG-CAMR-0006' }));
    expect(await pickImages(1, { source: 'camera' })).toEqual([]);
    expect(capCam.getPhoto).not.toHaveBeenCalled();

    capCam.takePhoto.mockRejectedValueOnce(new Error('User cancelled photos app'));
    expect(await pickImages(1, { source: 'camera' })).toEqual([]);
    expect(capCam.getPhoto).not.toHaveBeenCalled();
  });

  it('propagates permission denied errors without falling back to getPhoto', async () => {
    capCam.checkPermissions.mockResolvedValueOnce({ camera: 'prompt', photos: 'granted' });
    capCam.requestPermissions.mockResolvedValueOnce({ camera: 'denied', photos: 'granted' });

    await expect(pickImages(1, { source: 'camera' })).rejects.toMatchObject({ code: 'OS-PLUG-CAMR-0003' });
    expect(capCam.takePhoto).not.toHaveBeenCalled();
    expect(capCam.getPhoto).not.toHaveBeenCalled();
  });

  it('falls back to legacy Camera.getPhoto only when takePhoto is unimplemented and handles dataUrl', async () => {
    capCam.takePhoto.mockRejectedValueOnce(Object.assign(new Error('not implemented'), { code: 'UNIMPLEMENTED' }));
    capCam.getPhoto.mockResolvedValueOnce({ dataUrl: 'data:image/png;base64,iVBORw0KGgo=' });

    const files = await pickImages(1, { source: 'camera' });
    expect(capCam.getPhoto).toHaveBeenCalledWith({
      quality: 90,
      correctOrientation: true,
      resultType: 'uri',
      source: 'CAMERA',
    });
    expect(files).toHaveLength(1);
    expect(files[0]!.type).toBe('image/png');
  });

  it('supports source: "photos" for multi-select native gallery and handles gallery cancel silently', async () => {
    capCam.chooseFromGallery.mockResolvedValueOnce({
      results: [
        { webPath: 'https://localhost/_capacitor_file_/1.jpg' },
        { webPath: 'https://localhost/_capacitor_file_/2.jpg' },
      ],
    });
    const picked = await pickImages(4, { source: 'photos' });
    expect(capCam.chooseFromGallery).toHaveBeenCalledWith({
      mediaType: 0,
      allowMultipleSelection: true,
      limit: 4,
      quality: 85,
      correctOrientation: true,
    });
    expect(picked).toHaveLength(2);

    capCam.chooseFromGallery.mockRejectedValueOnce(Object.assign(new Error('Cancelled'), { code: 'OS-PLUG-CAMR-0020' }));
    expect(await pickImages(4, { source: 'photos' })).toEqual([]);
  });

  it('uses <input type=file capture=environment> on web for source: "camera"', async () => {
    platformMock.isNative.mockReturnValue(false);
    const createdInputs: HTMLInputElement[] = [];
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const el = origCreate(tag);
      if (tag === 'input') {
        const input = el as HTMLInputElement;
        createdInputs.push(input);
        vi.spyOn(input, 'click').mockImplementation(() => {
          input.dispatchEvent(new Event('cancel'));
        });
      }
      return el;
    }) as typeof document.createElement);

    const files = await pickImages(1, { source: 'camera' });
    expect(files).toEqual([]);
    expect(createdInputs).toHaveLength(1);
    expect(createdInputs[0]!.getAttribute('capture')).toBe('environment');
    expect(createdInputs[0]!.multiple).toBe(false);
  });

  it('detects desktop live camera availability accurately across native, mobile web, and desktop web', () => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn() },
    });

    // Native -> false
    platformMock.isNative.mockReturnValue(true);
    expect(supportsDesktopLiveCamera()).toBe(false);

    // Desktop web -> true
    platformMock.isNative.mockReturnValue(false);
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: false } as MediaQueryList);
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 'Mozilla/5.0 (X11; Linux x86_64)' });
    expect(supportsDesktopLiveCamera()).toBe(true);

    // Coarse pointer (mobile web) -> false
    vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true } as MediaQueryList);
    expect(supportsDesktopLiveCamera()).toBe(false);
  });

  it('classifies camera error helpers accurately and ensureCameraPermission resolves true on web', async () => {
    expect(isCameraCancelError({ code: 'OS-PLUG-CAMR-0006' })).toBe(true);
    expect(isCameraPermissionError({ code: 'OS-PLUG-CAMR-0003' })).toBe(true);
    expect(isCameraUnavailableError({ code: 'OS-PLUG-CAMR-0007' })).toBe(true);
    platformMock.isNative.mockReturnValue(false);
    expect(await ensureCameraPermission()).toBe(true);
  });

  it('invokes onSelected before fetching webPath on native gallery/camera and skips it on cancel', async () => {
    const order: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        order.push('fetch');
        return new Response(new Uint8Array([0xff, 0xd8, 0xff]), { status: 200, headers: { 'Content-Type': 'image/jpeg' } });
      }),
    );

    capCam.chooseFromGallery.mockResolvedValueOnce({
      results: [{ webPath: 'https://localhost/_capacitor_file_/storage/emulated/0/DCIM/1.jpg' }],
    });
    const galleryFiles = await pickImages(4, {
      source: 'photos',
      onSelected: () => order.push('onSelected:gallery'),
    });
    expect(galleryFiles).toHaveLength(1);
    expect(order).toEqual(['onSelected:gallery', 'fetch']);

    order.length = 0;
    capCam.takePhoto.mockResolvedValueOnce({
      webPath: 'https://localhost/_capacitor_file_/data/user/0/dev.kesoku.app/cache/IMG.jpg',
    });
    const cameraFiles = await pickImages(1, {
      source: 'camera',
      onSelected: () => order.push('onSelected:camera'),
    });
    expect(cameraFiles).toHaveLength(1);
    expect(order).toEqual(['onSelected:camera', 'fetch']);

    order.length = 0;
    capCam.chooseFromGallery.mockRejectedValueOnce(Object.assign(new Error('Cancelled'), { code: 'OS-PLUG-CAMR-0020' }));
    expect(await pickImages(4, { source: 'photos', onSelected: () => order.push('should-not-fire') })).toEqual([]);
    expect(order).toEqual([]);
  });

  it('retries unencoded Capacitor file paths containing #, ?, or % and falls back to Android thumbnail when fetch fails', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('#') || url.includes('?') || /50%off/.test(url)) {
        return new Response('Forbidden', { status: 403 });
      }
      if (url.includes('%23') || url.includes('%3F') || url.includes('50%25off')) {
        return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status: 200, headers: { 'Content-Type': 'image/png' } });
      }
      return new Response('Forbidden', { status: 403 });
    });
    vi.stubGlobal('fetch', fetchMock);

    capCam.chooseFromGallery.mockResolvedValueOnce({
      results: [
        { webPath: 'https://localhost/_capacitor_file_/storage/emulated/0/Download/shot#1?v=2.png' },
        { webPath: 'https://localhost/_capacitor_file_/storage/emulated/0/Download/50%off.png' },
        {
          webPath: 'https://localhost/_capacitor_file_/storage/1234-5678/DCIM/blocked.jpg',
          thumbnail: '/9j/4AAQSkZJRg==',
        },
      ],
    });

    const files = await pickImages(4, { source: 'photos' });
    expect(files).toHaveLength(3);
    expect(files[0]!.type).toBe('image/png');
    expect(files[1]!.type).toBe('image/png');
    expect(files[2]!.type).toBe('image/jpeg');
    const fetchedUrls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(fetchedUrls).toContain('https://localhost/_capacitor_file_/storage/emulated/0/Download/shot%231%3Fv=2.png');
    expect(fetchedUrls).toContain('https://localhost/_capacitor_file_/storage/emulated/0/Download/50%25off.png');
    expect(warnSpy).toHaveBeenCalled();
  });

  it('supports outputImage and thumbnail payloads, falls through malformed base64, and ignores empty data URLs', async () => {
    const onSelected = vi.fn();
    capCam.chooseFromGallery.mockResolvedValueOnce({
      results: [{ dataUrl: 'data:image/jpeg;base64,' }],
    });
    expect(await pickImages(4, { source: 'photos', onSelected })).toEqual([]);
    expect(onSelected).not.toHaveBeenCalled();

    capCam.chooseFromGallery.mockResolvedValueOnce({
      results: [
        { dataUrl: '  data:image/png;base64,iVBORw0KGgo=  ' },
        { dataUrl: 'data:image/png;base64,!!!not-base64!!!', thumbnail: '/9j/4AAQSkZJRg==' },
        { outputImage: 'data:image/png;base64,iVBORw0KGgo=' },
      ],
    });
    const files = await pickImages(4, { source: 'photos', onSelected });
    expect(onSelected).toHaveBeenCalledTimes(1);
    expect(files).toHaveLength(3);
    expect(files[0]!.type).toBe('image/png');
    expect(files[1]!.type).toBe('image/jpeg');
    expect(files[2]!.type).toBe('image/png');
  });

  it('normalizes octet-stream cache .dat blobs to image/jpeg and rejects empty blobs cleanly', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes('empty.jpg')) {
          return new Response(new Uint8Array(0), { status: 200, headers: { 'Content-Type': 'image/jpeg' } });
        }
        return new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        });
      }),
    );

    capCam.chooseFromGallery.mockResolvedValueOnce({
      results: [{ webPath: 'https://localhost/_capacitor_file_/data/user/0/dev.kesoku.app/cache/abc.dat' }],
    });
    const files = await pickImages(4, { source: 'photos' });
    expect(files).toHaveLength(1);
    expect(files[0]!.type).toBe('image/jpeg');

    capCam.chooseFromGallery.mockResolvedValueOnce({
      results: [{ webPath: 'https://localhost/_capacitor_file_/cache/empty.jpg' }],
    });
    await expect(pickImages(4, { source: 'photos' })).rejects.toThrow(/empty/i);
  });

  it('does not treat a nullish chooseFromGallery response as UNIMPLEMENTED and re-open pickImages', async () => {
    capCam.chooseFromGallery.mockResolvedValueOnce(undefined);
    expect(await pickImages(4, { source: 'photos' })).toEqual([]);
    expect(capCam.pickImages).not.toHaveBeenCalled();
  });

  it('accepts image files with empty MIME type by filename extension on web file input', async () => {
    platformMock.isNative.mockReturnValue(false);
    const onSelected = vi.fn();
    const heicWithoutMime = new File([new Uint8Array([1, 2, 3])], 'photo.heic', { type: '' });
    const txtWithoutMime = new File([new Uint8Array([1, 2, 3])], 'notes.txt', { type: '' });
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const el = origCreate(tag);
      if (tag === 'input') {
        const input = el as HTMLInputElement;
        vi.spyOn(input, 'click').mockImplementation(() => {
          Object.defineProperty(input, 'files', {
            configurable: true,
            value: [txtWithoutMime, heicWithoutMime],
          });
          input.dispatchEvent(new Event('change'));
        });
      }
      return el;
    }) as typeof document.createElement);

    const files = await pickImages(4, { source: 'photos', onSelected });
    expect(onSelected).toHaveBeenCalledTimes(1);
    expect(files).toHaveLength(1);
    expect(files[0]!.name).toBe('photo.heic');
  });
});
