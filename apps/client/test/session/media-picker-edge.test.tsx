import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const clientMock = vi.hoisted(() => ({
  upload: vi.fn(),
  sendMessage: vi.fn(),
  ensureSession: vi.fn(async () => 's1'),
}));
vi.mock('../../src/lib/client', () => ({ kesoku: clientMock }));

const camMock = vi.hoisted(() => ({
  pickImages: vi.fn(async (_max: number, _opts?: { source?: string; onSelected?: () => void }) => [] as File[]),
  supportsDesktopLiveCamera: vi.fn(() => false),
  isCameraCancelError: vi.fn((err: unknown) => /cancel/i.test(String(err))),
  isCameraPermissionError: vi.fn((err: unknown) => err instanceof Error && err.name === 'NotAllowedError'),
  isCameraUnavailableError: vi.fn((err: unknown) => err instanceof Error && err.name === 'NotFoundError'),
}));
vi.mock('../../src/native/camera', () => camMock);

import { Composer } from '../../src/features/session/Composer';
import { initialState, useStore } from '../../src/lib/store';

let blobSeq = 0;
let created: string[] = [];
let revoked: string[] = [];
const originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');

function makePhoto(name: string): File {
  return new File([new Uint8Array(64)], name, { type: 'image/jpeg' });
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function fakeStream(deviceId = 'cam-1') {
  const track = { stop: vi.fn(), getSettings: () => ({ deviceId }) };
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream;
  return { track, stream };
}

function setMediaDevices(value: Partial<MediaDevices>) {
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value });
}

function openPicker() {
  fireEvent.click(screen.getByRole('button', { name: '拍照或选图' }));
}

beforeEach(() => {
  blobSeq = 0;
  created = [];
  revoked = [];
  useStore.setState(initialState(), true);
  useStore.setState((s) => ({ conn: { ...s.conn, status: 'online' } }));
  clientMock.upload.mockReset().mockResolvedValue({ object: 'media/s1/p.jpg', mime: 'image/jpeg', filename: 'p.jpg', bytes: 64 });
  clientMock.sendMessage.mockReset().mockResolvedValue(undefined);
  camMock.pickImages.mockReset().mockResolvedValue([]);
  camMock.supportsDesktopLiveCamera.mockReset().mockReturnValue(false);
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
    const url = `blob:edge/${++blobSeq}`;
    created.push(url);
    return url;
  });
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => {
    revoked.push(String(url));
  });
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => undefined);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  if (originalMediaDevices) Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices);
  else delete (navigator as unknown as { mediaDevices?: unknown }).mediaDevices;
});

describe('MediaPickerSheet async races', () => {
  it('stops a late-resolving getUserMedia stream when the sheet is closed while the camera is still starting', async () => {
    camMock.supportsDesktopLiveCamera.mockReturnValue(true);
    const gum = deferred<MediaStream>();
    const { track, stream } = fakeStream();
    setMediaDevices({ getUserMedia: vi.fn(() => gum.promise) });

    render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);
    openPicker();
    await act(async () => {
      fireEvent.click(screen.getByTestId('media-tile-camera'));
    });
    expect(screen.getByTestId('desktop-camera-view')).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Escape' });
    await act(async () => {
      gum.resolve(stream);
    });
    expect(track.stop).toHaveBeenCalled();
    expect(screen.queryByTestId('camera-shutter')).toBeNull();
  });

  it('stops a late-resolving getUserMedia stream when Composer unmounts while the camera is still starting', async () => {
    camMock.supportsDesktopLiveCamera.mockReturnValue(true);
    const gum = deferred<MediaStream>();
    const { track, stream } = fakeStream();
    setMediaDevices({ getUserMedia: vi.fn(() => gum.promise) });

    const { unmount } = render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);
    openPicker();
    await act(async () => {
      fireEvent.click(screen.getByTestId('media-tile-camera'));
    });
    unmount();
    await act(async () => {
      gum.resolve(stream);
    });
    expect(track.stop).toHaveBeenCalled();
  });

  it('does not leak a preview blob URL when the shutter is double-clicked', async () => {
    camMock.supportsDesktopLiveCamera.mockReturnValue(true);
    const { stream } = fakeStream();
    setMediaDevices({ getUserMedia: vi.fn(async () => stream) });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb) => cb(new Blob(['x'], { type: 'image/jpeg' })));

    render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);
    openPicker();
    await act(async () => {
      fireEvent.click(screen.getByTestId('media-tile-camera'));
    });
    const shutter = await waitFor(() => screen.getByTestId('camera-shutter'));
    const video = document.querySelector('video')!;
    Object.defineProperty(video, 'videoWidth', { configurable: true, value: 640 });
    Object.defineProperty(video, 'videoHeight', { configurable: true, value: 480 });
    await act(async () => {
      fireEvent.click(shutter);
      fireEvent.click(shutter);
    });
    await waitFor(() => expect(screen.getByTestId('camera-captured-preview')).toBeTruthy());

    // Leave the sheet: every preview URL the camera view created must be revoked.
    fireEvent.keyDown(window, { key: 'Escape' });
    await act(async () => {});
    expect(created.length).toBeGreaterThan(0);
    expect(created.filter((u) => !revoked.includes(u))).toEqual([]);
  });

  it('re-enables the picker tiles after the sheet is closed while a web file chooser never settled (no `cancel` event)', async () => {
    camMock.pickImages.mockImplementationOnce(() => new Promise<File[]>(() => {}));

    render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);
    openPicker();
    await act(async () => {
      fireEvent.click(screen.getByTestId('media-tile-gallery'));
    });
    expect((screen.getByTestId('media-tile-gallery') as HTMLButtonElement).disabled).toBe(true);

    fireEvent.keyDown(window, { key: 'Escape' });
    await act(async () => {});
    openPicker();
    expect((screen.getByTestId('media-tile-gallery') as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId('media-tile-camera') as HTMLButtonElement).disabled).toBe(false);
  });

  it('dismisses the sheet immediately when onSelected fires while file reading is still pending, then stages the picked photo', async () => {
    const readDone = deferred<File[]>();
    let triggerSelected: (() => void) | undefined;
    camMock.pickImages.mockImplementationOnce((_max: number, opts?: { onSelected?: () => void }) => {
      triggerSelected = opts?.onSelected;
      return readDone.promise;
    });

    render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);
    openPicker();
    await act(async () => {
      fireEvent.click(screen.getByTestId('media-tile-gallery'));
    });
    expect(triggerSelected).toBeTypeOf('function');

    // Native picker confirms selection before file bytes finish reading -> sheet starts closing immediately.
    act(() => {
      triggerSelected?.();
    });
    await waitFor(() => expect(screen.queryByTestId('media-picker-sheet')).toBeNull());

    // Once file reading resolves, the photo is still staged in Composer and the sheet stays closed.
    await act(async () => {
      readDone.resolve([makePhoto('picked.jpg')]);
    });
    await waitFor(() => expect(document.querySelectorAll('.k-composer-files .k-thumb')).toHaveLength(1));
    expect(screen.queryByTestId('media-picker-sheet')).toBeNull();
  });

  it('ignores rapid double-taps on gallery tile before React commits disabled state and still closes after selection', async () => {
    const pick = deferred<File[]>();
    camMock.pickImages.mockImplementationOnce(() => pick.promise);

    render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);
    openPicker();
    const galleryTile = screen.getByTestId('media-tile-gallery');
    fireEvent.click(galleryTile);
    fireEvent.click(galleryTile);
    expect(camMock.pickImages).toHaveBeenCalledTimes(1);

    await act(async () => {
      pick.resolve([makePhoto('once.jpg')]);
    });
    await waitFor(() => expect(document.querySelectorAll('.k-composer-files .k-thumb')).toHaveLength(1));
    await waitFor(() => expect(screen.queryByTestId('media-picker-sheet')).toBeNull());
  });

  it('keeps the sheet open and re-enables tiles when the user cancels selection without choosing photos', async () => {
    camMock.pickImages.mockResolvedValueOnce([]);
    render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);
    openPicker();
    await act(async () => {
      fireEvent.click(screen.getByTestId('media-tile-gallery'));
    });
    expect(screen.getByTestId('media-picker-sheet')).toBeTruthy();
    expect((screen.getByTestId('media-tile-gallery') as HTMLButtonElement).disabled).toBe(false);
    expect(document.querySelectorAll('.k-composer-files .k-thumb')).toHaveLength(0);
  });

  it('keeps reopened sheet interactive, gates Send until staging completes, and still stages photos if reopened sheet is dismissed', async () => {
    const readDone = deferred<File[]>();
    let triggerSelected: (() => void) | undefined;
    camMock.pickImages.mockImplementationOnce((_max: number, opts?: { onSelected?: () => void }) => {
      triggerSelected = opts?.onSelected;
      return readDone.promise;
    });

    render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);
    fireEvent.change(screen.getByLabelText('消息输入框'), { target: { value: 'hello' } });
    const sendBtn = screen.getByRole('button', { name: '发送' }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(false);

    openPicker();
    await act(async () => {
      fireEvent.click(screen.getByTestId('media-tile-gallery'));
    });
    act(() => {
      triggerSelected?.();
    });
    await waitFor(() => expect(screen.queryByTestId('media-picker-sheet')).toBeNull());
    // Send is gated while the confirmed pick is still being fetched/compressed.
    expect(sendBtn.disabled).toBe(true);

    // Reopening the sheet mid-fetch leaves tiles enabled, and closing it does NOT cancel the already-confirmed pick.
    openPicker();
    expect((screen.getByTestId('media-tile-gallery') as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId('media-tile-camera') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('media-picker-sheet')).toBeNull());

    await act(async () => {
      readDone.resolve([makePhoto('still-staged.jpg')]);
    });
    await waitFor(() => expect(document.querySelectorAll('.k-composer-files .k-thumb')).toHaveLength(1));
    await waitFor(() => expect(sendBtn.disabled).toBe(false));
  });

  it('discards post-onSelected in-flight picks when switching sessions before file reading completes', async () => {
    const readDone = deferred<File[]>();
    let triggerSelected: (() => void) | undefined;
    camMock.pickImages.mockImplementationOnce((_max: number, opts?: { onSelected?: () => void }) => {
      triggerSelected = opts?.onSelected;
      return readDone.promise;
    });

    const { rerender } = render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);
    openPicker();
    await act(async () => {
      fireEvent.click(screen.getByTestId('media-tile-gallery'));
    });
    act(() => {
      triggerSelected?.();
    });
    await waitFor(() => expect(screen.queryByTestId('media-picker-sheet')).toBeNull());

    // User switches to another session before webPath fetch finishes.
    rerender(<Composer sessionId="s2" modeId="chat" roleName="飞鸟" />);
    await act(async () => {
      readDone.resolve([makePhoto('wrong-session.jpg')]);
    });
    expect(document.querySelectorAll('.k-composer-files .k-thumb')).toHaveLength(0);
    expect(created).toEqual([]);
  });

  it('shows an error toast, re-enables Send, and keeps tiles unlocked when camera pickImages rejects after onSelected', async () => {
    let rejectPick!: (err: unknown) => void;
    let triggerSelected: (() => void) | undefined;
    camMock.pickImages.mockImplementationOnce((_max: number, opts?: { onSelected?: () => void }) => {
      triggerSelected = opts?.onSelected;
      return new Promise<File[]>((_, reject) => {
        rejectPick = reject;
      });
    });

    render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);
    fireEvent.change(screen.getByLabelText('消息输入框'), { target: { value: 'draft' } });
    const sendBtn = screen.getByRole('button', { name: '发送' }) as HTMLButtonElement;

    openPicker();
    await act(async () => {
      fireEvent.click(screen.getByTestId('media-tile-camera'));
    });
    act(() => {
      triggerSelected?.();
    });
    await waitFor(() => expect(screen.queryByTestId('media-picker-sheet')).toBeNull());
    expect(sendBtn.disabled).toBe(true);

    await act(async () => {
      rejectPick(new Error('camera: cannot read picked image (403)'));
    });
    await waitFor(() => expect(sendBtn.disabled).toBe(false));
    expect(useStore.getState().toasts.some((t) => t.tone === 'error')).toBe(true);

    openPicker();
    expect((screen.getByTestId('media-tile-camera') as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('Composer staging races and slot limits', () => {
  it('keeps an image pasted while a send is uploading (not silently dropped, URL not leaked)', async () => {
    const upload = deferred<{ object: string; mime: string; filename: string; bytes: number }>();
    clientMock.upload.mockReset().mockImplementationOnce(() => upload.promise);

    render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);
    const input = screen.getByLabelText('消息输入框');
    await act(async () => {
      fireEvent.paste(input, { clipboardData: { items: [{ kind: 'file', type: 'image/jpeg', getAsFile: () => makePhoto('a.jpg') }] } });
    });
    await waitFor(() => expect(document.querySelectorAll('.k-composer-files .k-thumb')).toHaveLength(1));

    // Start sending a.jpg; upload stays pending.
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
    });
    await waitFor(() => expect(clientMock.upload).toHaveBeenCalledTimes(1));

    // User pastes another image while the first is uploading.
    await act(async () => {
      fireEvent.paste(input, { clipboardData: { items: [{ kind: 'file', type: 'image/jpeg', getAsFile: () => makePhoto('b.jpg') }] } });
    });

    await act(async () => {
      upload.resolve({ object: 'media/s1/a.jpg', mime: 'image/jpeg', filename: 'a.jpg', bytes: 64 });
    });
    await waitFor(() => expect(clientMock.sendMessage).toHaveBeenCalledTimes(1));
    expect(clientMock.sendMessage.mock.calls[0]![2]).toHaveLength(1);

    // b.jpg must still be staged for the next message.
    const thumbs = document.querySelectorAll('.k-composer-files .k-thumb img');
    expect(thumbs).toHaveLength(1);
    expect(revoked).not.toContain(thumbs[0]!.getAttribute('src'));
  });

  it('caps paste + drop at 6 total and never creates blob URLs for over-limit images', async () => {
    render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);
    const input = screen.getByLabelText('消息输入框');
    const items = Array.from({ length: 5 }, (_, i) => ({ kind: 'file', type: 'image/png', getAsFile: () => makePhoto(`p${i}.png`) }));
    await act(async () => {
      fireEvent.paste(input, { clipboardData: { items } });
    });
    await waitFor(() => expect(document.querySelectorAll('.k-composer-files .k-thumb')).toHaveLength(5));

    const composer = document.querySelector('.k-composer')!;
    const notImage = new File(['x'], 'notes.txt', { type: 'text/plain' });
    await act(async () => {
      fireEvent.drop(composer, { dataTransfer: { files: [notImage, makePhoto('d1.jpg'), makePhoto('d2.jpg')], types: ['Files'] } });
    });
    await waitFor(() => expect(document.querySelectorAll('.k-composer-files .k-thumb')).toHaveLength(6));
    expect(created).toHaveLength(6);

    // Already full: paste is rejected with a limit toast and no new URL.
    await act(async () => {
      fireEvent.paste(input, { clipboardData: { items: [{ kind: 'file', type: 'image/jpeg', getAsFile: () => makePhoto('x.jpg') }] } });
    });
    expect(created).toHaveLength(6);
    expect(useStore.getState().toasts.some((t) => t.text.includes('6'))).toBe(true);
  });
});
