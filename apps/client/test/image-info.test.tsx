import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaInfoResult } from '@kesoku/protocol';
import { ImageInfoModal, prettyPromptText } from '../src/features/media/ImageInfoModal';
import { MediaImage } from '../src/features/segments/SegmentRenderer';
import { ImageLightbox } from '../src/app/Shell';
import { overlays, useOverlays } from '../src/features/session/overlays';
import { kesoku } from '../src/lib/client';
import type { CardContext } from '../src/features/cards/types';
import * as nativeMod from '../src/native';

function makeCardCtx(overrides: Partial<CardContext> = {}): CardContext {
  return {
    sessionId: 'sess0001',
    messageId: 'm1',
    modeId: 'trpg',
    sendText: vi.fn(),
    resolveMedia: vi.fn().mockResolvedValue('https://media.test/scene.png'),
    openPeek: vi.fn(),
    openFullscreen: vi.fn(),
    insertComposer: vi.fn(),
    setModePrefs: vi.fn(),
    speak: vi.fn(),
    copy: vi.fn(),
    toast: vi.fn(),
    ...overrides,
  };
}

describe('prettyPromptText', () => {
  it('formats JSON prompts with 2-space indent and leaves prose intact', () => {
    expect(prettyPromptText('{"a":1,"b":["x"]}')).toBe('{\n  "a": 1,\n  "b": [\n    "x"\n  ]\n}');
    expect(prettyPromptText('  plain prose prompt  ')).toBe('plain prose prompt');
    expect(prettyPromptText('{broken json')).toBe('{broken json');
  });
});

describe('ImageInfoModal', () => {
  beforeEach(() => {
    useOverlays.setState({ fullscreen: null, peek: null, image: null, imageInfo: null });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders full generation info, hydrates ref thumbnails, switches prompt tabs, and copies prompt', async () => {
    const info: MediaInfoResult = {
      ok: true,
      available: true,
      reconstructed: false,
      ref: 'scene_01.png',
      file: { name: 'scene_01.png', mime: 'image/png', bytes: 204800, width: 1280, height: 720 },
      model: 'image-gen-test',
      aspect_ratio: '16:9',
      image_size: '1K',
      shot: 'duo',
      turn: 14,
      elapsed_ms: 8420,
      safety_retries: 1,
      rewrite_model: 'rewrite-test',
      enhanced: true,
      prompt_format: 'json',
      compiler_model: 'compiler-test',
      compiler_ms: 650,
      style_summary: 'watercolor · warm sunset',
      brief: 'Alice and Bob on a rooftop',
      base_prompt: 'Art style: watercolor.\n\nAlice and Bob on a rooftop',
      final_prompt: '{"art_style":"watercolor","subjects":[{"name":"Alice [Image 1]"}]}',
      refs: [
        {
          index: 1,
          name: 'Alice',
          ref_kind: 'base',
          file: 'alice.jpg',
          ref: 'characters/g/images/alice.jpg',
          auto: true,
        },
        {
          index: 2,
          name: 'Bob',
          ref_kind: 'mascot_identity',
          file: 'bob.jpg',
          ref: 'characters/g/images/bob.jpg',
          form_key: 'owl',
          form: 'tiny snowy owl',
        },
      ],
      cast: [
        { name: 'Alice', has_ref: true, mascot: false, role: 'lead', outfit: 'navy jacket' },
        { name: 'Bob', has_ref: true, mascot: true, form_key: 'owl', form: 'tiny snowy owl' },
      ],
      scene: {
        location: 'School rooftop at sunset',
        panels: ['Wide arrival', 'Close-up smile'],
        absent_names: ['Offstage Carol'],
      },
    };

    const getInfoSpy = vi.spyOn(kesoku, 'getMediaInfo').mockResolvedValue(info);
    const resolveSpy = vi
      .spyOn(kesoku, 'resolveMedia')
      .mockImplementation(async (ref) => `https://media.test/${ref.ref}`);
    const copySpy = vi.spyOn(nativeMod, 'copyText').mockResolvedValue(undefined);
    const onClose = vi.fn();

    render(<ImageInfoModal target={{ ref: 'scene_01.png', sessionId: 'sess0001' }} onClose={onClose} />);

    expect(screen.getByTestId('img-info-loading')).toBeTruthy();

    await waitFor(() => expect(screen.getByTestId('img-info-kv')).toBeTruthy());
    expect(getInfoSpy).toHaveBeenCalledWith('scene_01.png', 'sess0001');
    expect(screen.getByText('image-gen-test')).toBeTruthy();
    expect(screen.getByText('JSON')).toBeTruthy();
    expect(screen.getByText('8.4s')).toBeTruthy();
    expect(screen.getByText(/1280×720/)).toBeTruthy();
    expect(screen.getByText('rewrite-test')).toBeTruthy();

    // Ref thumbnails hydrated via resolveMedia
    await waitFor(() => {
      const imgs = document.querySelectorAll('.ki-ref-img');
      expect(imgs.length).toBe(2);
    });
    expect(resolveSpy).toHaveBeenCalledWith(
      { ref: 'characters/g/images/alice.jpg' },
      expect.objectContaining({ sessionId: 'sess0001', kind: 'image' }),
    );
    expect(screen.getByTestId('img-info-ref-1').textContent).toContain('Alice');
    expect(screen.getByTestId('img-info-ref-2').textContent).toContain('吉祥物融合');
    expect(screen.getByTestId('img-info-cast').textContent).toContain('navy jacket');
    expect(screen.getByTestId('img-info-style').textContent).toContain('School rooftop at sunset');

    // Default tab shows pretty-printed JSON final prompt
    expect(screen.getByTestId('img-info-prompt').textContent).toContain('\n  "art_style": "watercolor"');

    // Switch to Brief and Pre-Compile tabs
    fireEvent.click(screen.getByTestId('img-info-tab-brief'));
    expect(screen.getByTestId('img-info-prompt').textContent).toBe('Alice and Bob on a rooftop');

    fireEvent.click(screen.getByTestId('img-info-tab-base'));
    expect(screen.getByTestId('img-info-prompt').textContent).toContain('Art style: watercolor.');

    // Copy active prompt
    fireEvent.click(screen.getByTestId('img-info-copy'));
    await waitFor(() => expect(copySpy).toHaveBeenCalledWith('Art style: watercolor.\n\nAlice and Bob on a rooftop'));
    expect(screen.getByTestId('img-info-copy').textContent).toContain('已复制');

    // Close button
    fireEvent.click(screen.getByTestId('img-info-close'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders reconstructed banner, compiler fallback error, unavailable state, and retryable error state', async () => {
    vi.spyOn(kesoku, 'getMediaInfo').mockResolvedValueOnce({
      ok: true,
      available: true,
      reconstructed: true,
      ref: 'legacy.png',
      file: { name: 'legacy.png', mime: 'image/png', bytes: 1024 },
      enhanced: false,
      compiler_error: 'timeout after 45s',
      final_prompt: 'Fallback prose prompt',
      refs: [],
      cast: [],
    });

    const { rerender } = render(<ImageInfoModal target={{ ref: 'legacy.png', sessionId: 's1' }} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('img-info-reconstructed')).toBeTruthy());
    expect(screen.getByTestId('img-info-compiler-err').textContent).toContain('timeout after 45s');

    // Unavailable state (plain uploaded photo)
    vi.spyOn(kesoku, 'getMediaInfo').mockResolvedValueOnce({
      ok: true,
      available: false,
      reconstructed: false,
      ref: 'photo.jpg',
      file: { name: 'photo.jpg', mime: 'image/jpeg', bytes: 51200, width: 640, height: 480 },
    });
    rerender(<ImageInfoModal target={{ ref: 'photo.jpg', sessionId: 's1' }} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('img-info-unavailable')).toBeTruthy());
    expect(screen.getByTestId('img-info-unavailable').textContent).toContain('640×480');

    // RPC error with retry
    const retrySpy = vi.spyOn(kesoku, 'getMediaInfo');
    retrySpy.mockClear();
    retrySpy
      .mockRejectedValueOnce(new Error('ENGINE_OFFLINE'))
      .mockResolvedValueOnce({ ok: true, available: false, ref: 'err.png' });
    rerender(<ImageInfoModal target={{ ref: 'err.png', sessionId: 's1' }} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId('img-info-error')).toBeTruthy());
    fireEvent.click(screen.getByText('重试'));
    await waitFor(() => expect(screen.getByTestId('img-info-unavailable')).toBeTruthy());
    expect(retrySpy).toHaveBeenCalledTimes(2);
  });
});

describe('Image Info entrypoints & Escape priority', () => {
  beforeEach(() => {
    useOverlays.setState({ fullscreen: null, peek: null, image: null, imageInfo: null });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('MediaImage shows info button for non-sticker images with ref and hides it for stickers', () => {
    const ctx = makeCardCtx();
    const { rerender } = render(
      <MediaImage
        seg={{ type: 'file', ref: 'scene_01.png', url: 'https://media.test/scene_01.png', name: 'scene_01.png' }}
        ctx={ctx}
      />,
    );
    const infoBtn = screen.getByTestId('media-info-btn');
    fireEvent.click(infoBtn);
    expect(useOverlays.getState().imageInfo).toEqual({
      ref: 'scene_01.png',
      sessionId: 'sess0001',
      imageUrl: 'https://media.test/scene_01.png',
      name: 'scene_01.png',
    });
    expect(useOverlays.getState().image).toBeNull();

    // Sticker should not show info button
    rerender(
      <MediaImage
        seg={{ type: 'file', ref: 'stickers/hi.gif', url: 'https://media.test/hi.gif', mime: 'image/gif' }}
        ctx={ctx}
      />,
    );
    expect(screen.queryByTestId('media-info-btn')).toBeNull();
  });

  it('ImageLightbox opens ImageInfoModal via (i) and Escape closes Info before Lightbox', async () => {
    vi.spyOn(kesoku, 'getMediaInfo').mockResolvedValue({
      ok: true,
      available: false,
      ref: 'cg.png',
      file: { name: 'cg.png', mime: 'image/png', bytes: 1024 },
    });
    const onCloseLb = vi.fn();

    function Harness() {
      const info = useOverlays((s) => s.imageInfo);
      return (
        <>
          <ImageLightbox
            image={{ url: 'https://media.test/cg.png', ref: 'cg.png', sessionId: 'sess0001', name: 'cg.png' }}
            onClose={onCloseLb}
          />
          {info && <ImageInfoModal target={info} onClose={() => overlays.imageInfo(null)} />}
        </>
      );
    }

    render(<Harness />);
    fireEvent.click(screen.getByTestId('imgview-info-btn'));
    await waitFor(() => expect(screen.getByTestId('img-info-modal')).toBeTruthy());

    // First Escape closes only ImageInfoModal, keeping Lightbox open
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('img-info-modal')).toBeNull());
    expect(onCloseLb).not.toHaveBeenCalled();

    // Second Escape closes Lightbox
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onCloseLb).toHaveBeenCalledTimes(1);
  });
});
