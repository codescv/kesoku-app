import { afterEach, describe, expect, it, vi } from 'vitest';
import { compressImage } from '../../src/lib/files';

function makeBigJpeg(name = 'photo.jpg'): File {
  return new File([new Uint8Array(2 * 1024 * 1024)], name, { type: 'image/jpeg' });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('lib/files compressImage', () => {
  it('closes ImageBitmap even when drawImage throws and returns the original file', async () => {
    const close = vi.fn();
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 3000, height: 2000, close })));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(() => {
        throw new Error('OOM');
      }),
    } as unknown as CanvasRenderingContext2D);

    const file = makeBigJpeg();
    const out = await compressImage(file);
    expect(out).toBe(file);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('closes ImageBitmap and returns original file when bitmap has zero dimensions', async () => {
    const close = vi.fn();
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 0, height: 0, close })));

    const file = makeBigJpeg();
    const out = await compressImage(file);
    expect(out).toBe(file);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('falls back to original file and releases canvas backing store when canvas.toBlob stalls past timeout', async () => {
    vi.useFakeTimers();
    const close = vi.fn();
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 3000, height: 2000, close })));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    let createdCanvas: HTMLCanvasElement | null = null;
    const origCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const el = origCreate(tag);
      if (tag === 'canvas') {
        createdCanvas = el as HTMLCanvasElement;
        createdCanvas.toBlob = vi.fn(() => {
          /* simulate stalled WebView toBlob callback that never fires */
        });
      }
      return el;
    }) as typeof document.createElement);

    const file = makeBigJpeg();
    const promise = compressImage(file);
    await vi.advanceTimersByTimeAsync(5100);
    const out = await promise;
    expect(out).toBe(file);
    expect(close).toHaveBeenCalledTimes(1);
    expect(createdCanvas!.width).toBe(0);
    expect(createdCanvas!.height).toBe(0);
  });

  it('recovers cleanly without leaking timers when canvas.toBlob throws synchronously', async () => {
    const close = vi.fn();
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 3000, height: 2000, close })));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(() => {
      throw new Error('tainted canvas');
    });

    const file = makeBigJpeg();
    const out = await compressImage(file);
    expect(out).toBe(file);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
