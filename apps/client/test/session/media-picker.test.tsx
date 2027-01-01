import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const clientMock = vi.hoisted(() => ({
  upload: vi.fn(),
  sendMessage: vi.fn(),
  ensureSession: vi.fn(async () => 's1'),
}));
vi.mock('../../src/lib/client', () => ({ kesoku: clientMock }));

const camMock = vi.hoisted(() => ({
  pickImages: vi.fn(async () => [] as File[]),
  supportsDesktopLiveCamera: vi.fn(() => false),
  isCameraCancelError: vi.fn((err: unknown) => /cancel/i.test(String(err))),
  isCameraPermissionError: vi.fn(
    (err: unknown) =>
      (typeof err === 'object' &&
        err !== null &&
        ((err as { code?: string }).code === 'OS-PLUG-CAMR-0003' || (err as { code?: string }).code === 'OS-PLUG-CAMR-0005')) ||
      (err instanceof Error && err.name === 'NotAllowedError') ||
      /permission|denied/i.test(String(err)),
  ),
  isCameraUnavailableError: vi.fn(
    (err: unknown) =>
      (typeof err === 'object' && err !== null && (err as { code?: string }).code === 'OS-PLUG-CAMR-0007') ||
      (err instanceof Error && err.name === 'NotFoundError'),
  ),
}));
vi.mock('../../src/native/camera', () => camMock);

import { Composer } from '../../src/features/session/Composer';
import { initialState, useStore } from '../../src/lib/store';

const EMOJI_RE = /\p{Extended_Pictographic}/u;

let blobSeq = 0;
let revokedUrls: string[] = [];
const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');

function makePhoto(name: string): File {
  return new File([new Uint8Array(64)], name, { type: 'image/jpeg' });
}

function stubVideoFrameSize(width = 640, height = 480) {
  const video = document.querySelector('video');
  if (video) {
    Object.defineProperty(video, 'videoWidth', { configurable: true, value: width });
    Object.defineProperty(video, 'videoHeight', { configurable: true, value: height });
  }
}

beforeEach(() => {
  blobSeq = 0;
  revokedUrls = [];
  useStore.setState(initialState(), true);
  useStore.setState((s) => ({ conn: { ...s.conn, status: 'online' } }));
  clientMock.upload.mockReset().mockResolvedValue({ object: 'media/s1/p.jpg', mime: 'image/jpeg', filename: 'p.jpg', bytes: 64 });
  clientMock.sendMessage.mockReset().mockResolvedValue(undefined);
  camMock.pickImages.mockReset().mockResolvedValue([]);
  camMock.supportsDesktopLiveCamera.mockReset().mockReturnValue(false);
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:stage/${++blobSeq}`);
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
    revokedUrls.push(String(url));
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (originalMediaDevices) Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices);
  else delete (navigator as unknown as { mediaDevices?: unknown }).mediaDevices;
});

describe('Composer Discord-style MediaPickerSheet', () => {
  it('opens sheet with dual camera/gallery SVG tiles (zero emojis), selects from gallery, and enforces remaining slots', async () => {
    camMock.pickImages.mockResolvedValueOnce([makePhoto('a.jpg'), makePhoto('b.jpg')]);

    render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);
    fireEvent.click(screen.getByRole('button', { name: '拍照或选图' }));

    const sheet = screen.getByTestId('media-picker-sheet');
    expect(sheet.textContent).not.toMatch(EMOJI_RE);
    const camTile = screen.getByTestId('media-tile-camera');
    const galTile = screen.getByTestId('media-tile-gallery');
    expect(camTile.querySelector('[data-ui-icon="camera"]')).toBeTruthy();
    expect(galTile.querySelector('[data-ui-icon="image"]')).toBeTruthy();
    expect(galTile.textContent).toContain('6');

    await act(async () => {
      fireEvent.click(galTile);
    });

    expect(camMock.pickImages).toHaveBeenCalledWith(6, expect.objectContaining({ source: 'photos', onSelected: expect.any(Function) }));
    await waitFor(() => expect(document.querySelectorAll('.k-composer-files .k-thumb')).toHaveLength(2));
    // Sheet must automatically dismiss and unmount after selecting photos.
    await waitFor(() => expect(screen.queryByTestId('media-picker-sheet')).toBeNull());

    // Re-opening shows staged thumbnail tray (2/6) and remaining slots (4).
    fireEvent.click(screen.getByRole('button', { name: '拍照或选图' }));
    const tray = screen.getByTestId('media-staged-tray');
    expect(tray.textContent).toContain('2/6');
    expect(tray.querySelectorAll('.k-media-staged-thumb')).toHaveLength(2);
    expect(screen.getByTestId('media-tile-gallery').textContent).toContain('4');

    // Removing the first thumbnail revokes ONLY its blob URL and keeps the second intact.
    const removeBtns = tray.querySelectorAll<HTMLButtonElement>('.k-media-staged-remove');
    fireEvent.click(removeBtns[0]!);
    expect(revokedUrls).toEqual(['blob:stage/1']);
    expect(screen.getByTestId('media-staged-tray').textContent).toContain('1/6');
    expect(screen.getByTestId('media-tile-gallery').textContent).toContain('5');
  });

  it('disables camera and gallery tiles when 6/6 slots are full', async () => {
    camMock.pickImages.mockResolvedValueOnce(Array.from({ length: 6 }, (_, i) => makePhoto(`p${i}.jpg`)));

    render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);
    fireEvent.click(screen.getByRole('button', { name: '拍照或选图' }));
    await act(async () => {
      fireEvent.click(screen.getByTestId('media-tile-gallery'));
    });
    await waitFor(() => expect(document.querySelectorAll('.k-composer-files .k-thumb')).toHaveLength(6));

    fireEvent.click(screen.getByRole('button', { name: '拍照或选图' }));
    expect((screen.getByTestId('media-tile-camera') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('media-tile-gallery') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('media-staged-tray').textContent).toContain('6/6');
  });

  it('uses native/mobile camera capture via pickImages(1, { source: "camera" }) and surfaces permission errors cleanly', async () => {
    camMock.supportsDesktopLiveCamera.mockReturnValue(false);
    camMock.pickImages.mockResolvedValueOnce([makePhoto('snap.jpg')]);

    render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);
    fireEvent.click(screen.getByRole('button', { name: '拍照或选图' }));
    await act(async () => {
      fireEvent.click(screen.getByTestId('media-tile-camera'));
    });

    expect(camMock.pickImages).toHaveBeenCalledWith(1, expect.objectContaining({ source: 'camera', onSelected: expect.any(Function) }));
    await waitFor(() => expect(document.querySelectorAll('.k-composer-files .k-thumb')).toHaveLength(1));
    await waitFor(() => expect(screen.queryByTestId('media-picker-sheet')).toBeNull());

    // Permission denied shows an error toast instead of crashing.
    camMock.pickImages.mockRejectedValueOnce(Object.assign(new Error('Camera permission denied'), { code: 'OS-PLUG-CAMR-0003' }));
    fireEvent.click(screen.getByRole('button', { name: '拍照或选图' }));
    await act(async () => {
      fireEvent.click(screen.getByTestId('media-tile-camera'));
    });
    await waitFor(() => {
      const toasts = useStore.getState().toasts;
      expect(toasts.some((t) => t.tone === 'error' && t.text.includes('相机权限'))).toBe(true);
    });
  });

  it('runs desktop live webcam capture (flip, shutter, retake, use photo) and cleans up MediaStream tracks', async () => {
    camMock.supportsDesktopLiveCamera.mockReturnValue(true);

    const track1 = { stop: vi.fn(), getSettings: () => ({ deviceId: 'cam-1' }) };
    const track2 = { stop: vi.fn(), getSettings: () => ({ deviceId: 'cam-2' }) };
    const track3 = { stop: vi.fn(), getSettings: () => ({ deviceId: 'cam-2' }) };
    const stream1 = { getTracks: () => [track1], getVideoTracks: () => [track1] } as unknown as MediaStream;
    const stream2 = { getTracks: () => [track2], getVideoTracks: () => [track2] } as unknown as MediaStream;
    const stream3 = { getTracks: () => [track3], getVideoTracks: () => [track3] } as unknown as MediaStream;

    const getUserMedia = vi.fn().mockResolvedValueOnce(stream1).mockResolvedValueOnce(stream2).mockResolvedValueOnce(stream3);
    const enumerateDevices = vi.fn(async () => [
      { kind: 'videoinput', deviceId: 'cam-1', label: 'Front' },
      { kind: 'videoinput', deviceId: 'cam-2', label: 'Back' },
    ]);

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia, enumerateDevices },
    });

    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => undefined);
    const fakeDrawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: fakeDrawImage,
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb) => {
      cb(new Blob(['jpeg-bytes'], { type: 'image/jpeg' }));
    });

    render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);
    fireEvent.click(screen.getByRole('button', { name: '拍照或选图' }));
    await act(async () => {
      fireEvent.click(screen.getByTestId('media-tile-camera'));
    });

    await waitFor(() => expect(screen.getByTestId('camera-shutter')).toBeTruthy());
    expect(getUserMedia).toHaveBeenCalledTimes(1);

    // Flip button appears because 2 video devices were enumerated; clicking stops stream1 and starts stream2.
    await waitFor(() => expect(screen.getByTestId('camera-flip')).toBeTruthy());
    await act(async () => {
      fireEvent.click(screen.getByTestId('camera-flip'));
    });
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));
    expect(track1.stop).toHaveBeenCalled();

    // Capture frame with shutter -> stops stream2 and shows preview with Retake / Use Photo.
    stubVideoFrameSize(640, 480);
    await act(async () => {
      fireEvent.click(screen.getByTestId('camera-shutter'));
    });
    await waitFor(() => expect(screen.getByTestId('camera-captured-preview')).toBeTruthy());
    expect(track2.stop).toHaveBeenCalled();
    expect(fakeDrawImage).toHaveBeenCalled();

    // Retake revokes preview and restarts stream3, then capture again and Use Photo.
    await act(async () => {
      fireEvent.click(screen.getByTestId('camera-retake'));
    });
    await waitFor(() => expect(screen.getByTestId('camera-shutter')).toBeTruthy());
    expect(getUserMedia).toHaveBeenCalledTimes(3);

    stubVideoFrameSize(640, 480);
    await act(async () => {
      fireEvent.click(screen.getByTestId('camera-shutter'));
    });
    await waitFor(() => expect(screen.getByTestId('camera-captured-preview')).toBeTruthy());
    expect(track3.stop).toHaveBeenCalled();

    // Confirm Use Photo -> stages the captured JPEG in Composer and closes the sheet.
    await act(async () => {
      fireEvent.click(screen.getByTestId('camera-use-photo'));
    });
    await waitFor(() => expect(document.querySelectorAll('.k-composer-files .k-thumb')).toHaveLength(1));
    await waitFor(() => expect(screen.queryByTestId('desktop-camera-view')).toBeNull());
  });

  it('shows graceful fallback with library picker when desktop webcam permission is denied', async () => {
    camMock.supportsDesktopLiveCamera.mockReturnValue(true);
    const deniedErr = new Error('Permission denied');
    deniedErr.name = 'NotAllowedError';

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn(async () => { throw deniedErr; }) },
    });
    camMock.pickImages.mockResolvedValueOnce([makePhoto('fallback.jpg')]);

    render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);
    fireEvent.click(screen.getByRole('button', { name: '拍照或选图' }));
    await act(async () => {
      fireEvent.click(screen.getByTestId('media-tile-camera'));
    });

    const fallback = await waitFor(() => screen.getByTestId('camera-fallback'));
    expect(fallback.textContent).toContain('相机权限');

    await act(async () => {
      fireEvent.click(screen.getByTestId('camera-fallback-gallery'));
    });
    expect(camMock.pickImages).toHaveBeenCalledWith(6, expect.objectContaining({ source: 'photos', onSelected: expect.any(Function) }));
    await waitFor(() => expect(document.querySelectorAll('.k-composer-files .k-thumb')).toHaveLength(1));
    await waitFor(() => expect(screen.queryByTestId('media-picker-sheet')).toBeNull());
  });

  it('stops active webcam tracks if Composer unmounts mid-camera', async () => {
    camMock.supportsDesktopLiveCamera.mockReturnValue(true);
    const track = { stop: vi.fn(), getSettings: () => ({}) };
    const stream = { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn(async () => stream) },
    });
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => undefined);

    const { unmount } = render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);
    fireEvent.click(screen.getByRole('button', { name: '拍照或选图' }));
    await act(async () => {
      fireEvent.click(screen.getByTestId('media-tile-camera'));
    });
    await waitFor(() => expect(screen.getByTestId('camera-shutter')).toBeTruthy());

    unmount();
    expect(track.stop).toHaveBeenCalled();
  });

  it('supports clipboard paste and drag-and-drop image staging in Composer', async () => {
    render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);
    const input = screen.getByLabelText('消息输入框');
    const pasted = makePhoto('paste.jpg');

    await act(async () => {
      fireEvent.paste(input, {
        clipboardData: {
          items: [{ kind: 'file', type: 'image/jpeg', getAsFile: () => pasted }],
        },
      });
    });
    await waitFor(() => expect(document.querySelectorAll('.k-composer-files .k-thumb')).toHaveLength(1));

    const composer = document.querySelector('.k-composer')!;
    const dropped = makePhoto('drop.jpg');
    await act(async () => {
      fireEvent.drop(composer, {
        dataTransfer: { files: [dropped], types: ['Files'] },
      });
    });
    await waitFor(() => expect(document.querySelectorAll('.k-composer-files .k-thumb')).toHaveLength(2));
  });

  it('guards against capturing a zero-dimension video frame, hides flip for unlabeled devices, and marks viewfinder no-drag', async () => {
    camMock.supportsDesktopLiveCamera.mockReturnValue(true);
    const track = { stop: vi.fn(), getSettings: () => ({}) };
    const stream = { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => stream),
        enumerateDevices: vi.fn(async () => [
          { kind: 'videoinput', deviceId: '', label: '' },
          { kind: 'videoinput', deviceId: '', label: '' },
        ]),
      },
    });
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => undefined);

    render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);
    fireEvent.click(screen.getByRole('button', { name: '拍照或选图' }));
    await act(async () => {
      fireEvent.click(screen.getByTestId('media-tile-camera'));
    });

    await waitFor(() => expect(screen.getByTestId('camera-shutter')).toBeTruthy());
    expect(document.querySelector('.k-cam-stage')?.hasAttribute('data-sheet-no-drag')).toBe(true);
    expect(screen.queryByTestId('camera-flip')).toBeNull();

    // Default videoWidth === 0 -> refuses black-frame capture and shows error toast.
    await act(async () => {
      fireEvent.click(screen.getByTestId('camera-shutter'));
    });
    expect(screen.queryByTestId('camera-captured-preview')).toBeNull();
    expect(useStore.getState().toasts.some((t) => t.tone === 'error' && t.text.includes('拍照失败'))).toBe(true);
  });

  it('shows photos-specific permission error toast on gallery permission denial (OS-PLUG-CAMR-0005)', async () => {
    camMock.pickImages.mockRejectedValueOnce(Object.assign(new Error('Gallery denied'), { code: 'OS-PLUG-CAMR-0005' }));
    render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);
    fireEvent.click(screen.getByRole('button', { name: '拍照或选图' }));
    await act(async () => {
      fireEvent.click(screen.getByTestId('media-tile-gallery'));
    });
    await waitFor(() => {
      expect(useStore.getState().toasts.some((t) => t.tone === 'error' && t.text.includes('相册权限'))).toBe(true);
    });
  });
});
