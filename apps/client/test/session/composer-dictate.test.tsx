import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { setUiLanguage } from '@kesoku/ui';

const m = vi.hoisted(() => ({
  upload: vi.fn(),
  sendMessage: vi.fn(),
  ensureSession: vi.fn(async () => 's'),
}));
vi.mock('../../src/lib/client', () => ({ kesoku: m }));

const { sttInstances, MockSttSession } = vi.hoisted(() => {
  const instances: MockSttInstance[] = [];
  class MockSttInstance {
    static supported = vi.fn(() => true);
    started = false;
    cancelled = false;
    finishCalls: Array<number | undefined> = [];
    finishResolver: (() => void) | null = null;
    autoResolveFinish = true;

    constructor(
      readonly opts: {
        mode?: 'SMART' | 'VERBATIM';
        customVocabulary?: string[];
        onPhase?: (phase: 'idle' | 'connecting' | 'listening' | 'finalizing') => void;
        onLevel?: (rms: number) => void;
        onInterim?: (text: string) => void;
        onFinal?: (text: string, mode: 'SMART' | 'VERBATIM') => void;
        onDone?: (reason: 'ended' | 'max_duration' | 'idle_timeout' | 'go_away' | 'upstream_closed') => void;
        onError?: (reason: 'unsupported' | 'mic_denied' | 'unavailable' | 'rate_limited' | 'auth' | 'failed') => void;
      },
    ) {
      instances.push(this);
    }

    start() {
      this.started = true;
      this.opts.onPhase?.('connecting');
    }

    async finish(timeoutMs?: number) {
      this.finishCalls.push(timeoutMs);
      this.opts.onPhase?.('finalizing');
      if (this.autoResolveFinish) return;
      await new Promise<void>((resolve) => {
        this.finishResolver = resolve;
      });
    }

    cancel() {
      this.cancelled = true;
      this.opts.onPhase?.('idle');
    }
  }
  return { sttInstances: instances, MockSttSession: MockSttInstance };
});

vi.mock('../../src/lib/sttClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/sttClient')>();
  return {
    ...actual,
    SttSession: MockSttSession,
  };
});

import { Composer } from '../../src/features/session/Composer';
import { actions, initialState, useStore } from '../../src/lib/store';

beforeEach(() => {
  setUiLanguage('zh-CN');
  sttInstances.length = 0;
  MockSttSession.supported.mockReturnValue(true);
  m.upload.mockReset();
  m.sendMessage.mockReset().mockResolvedValue(undefined);
  m.ensureSession.mockReset().mockResolvedValue('s');
  useStore.setState(initialState());
  useStore.setState((s) => ({ conn: { ...s.conn, status: 'online' } }));
});

afterEach(() => {
  cleanup();
  setUiLanguage('system');
  vi.restoreAllMocks();
});

describe('Composer · live voice dictation (M2, M7, zero regression)', () => {
  it('renders both .k-composer-mic and .k-composer-dictate, handles SMART cumulative replace & empty clear', () => {
    render(<Composer sessionId="s" modeId="chat" roleName="飞鸟" />);
    const micBtn = screen.getByRole('button', { name: '开始语音输入' });
    const dictBtn = screen.getByRole('button', { name: '语音转文字' });
    expect(micBtn).toBeTruthy();
    expect(dictBtn).toBeTruthy();

    fireEvent.click(dictBtn);
    expect(sttInstances).toHaveLength(1);
    const stt = sttInstances[0]!;
    expect(stt.started).toBe(true);
    expect(stt.opts.customVocabulary).toEqual(['飞鸟', 'Kesoku']);
    expect(screen.getByTestId('composer-stt-bar')).toBeTruthy();
    expect((micBtn as HTMLButtonElement).disabled).toBe(true);

    act(() => {
      stt.opts.onPhase?.('listening');
      stt.opts.onInterim?.('今天天气');
    });
    expect(screen.getByTestId('composer-stt-bar').textContent).toContain('今天天气');

    // SMART mode replaces active dictation segment (never duplicates)
    act(() => stt.opts.onFinal?.('今天天气很好。', 'SMART'));
    const ta = screen.getByLabelText('消息输入框') as HTMLTextAreaElement;
    expect(ta.value).toBe('今天天气很好。');

    act(() => stt.opts.onFinal?.('今天天气很好，我们去散步吧。', 'SMART'));
    expect(ta.value).toBe('今天天气很好，我们去散步吧。');

    // Unset/empty text in SMART clears active segment cleanly
    act(() => stt.opts.onFinal?.('', 'SMART'));
    expect(ta.value).toBe('');
  });

  it('M2a + M7: non-collapsed selection is preserved on insert & Cancel / Escape restores full origDraft', () => {
    render(<Composer sessionId="s" modeId="chat" roleName="飞鸟" />);
    const ta = screen.getByLabelText('消息输入框') as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: 'Hello world!' } });
    ta.focus();
    ta.setSelectionRange(6, 11); // "world" selected -> selectionEnd = 11
    fireEvent.select(ta);

    fireEvent.click(screen.getByRole('button', { name: '语音转文字' }));
    const stt = sttInstances[0]!;
    act(() => {
      stt.opts.onPhase?.('listening');
      stt.opts.onFinal?.('my friend', 'SMART');
    });
    // Inserted at selectionEnd (11) without deleting "world"
    expect(ta.value).toBe('Hello world my friend!');

    // Cancel restores exact origDraft ("Hello world!")
    fireEvent.click(screen.getByRole('button', { name: '取消语音转文字' }));
    expect(stt.cancelled).toBe(true);
    expect(ta.value).toBe('Hello world!');
    expect(screen.queryByTestId('composer-stt-bar')).toBeNull();

    // Start again and press Escape -> cancels WITHOUT committing
    fireEvent.click(screen.getByRole('button', { name: '语音转文字' }));
    const stt2 = sttInstances[1]!;
    act(() => {
      stt2.opts.onPhase?.('listening');
      stt2.opts.onInterim?.('draft interim');
      stt2.opts.onFinal?.('committed text', 'SMART');
    });
    fireEvent.keyDown(ta, { key: 'Escape' });
    expect(stt2.cancelled).toBe(true);
    expect(ta.value).toBe('Hello world!');
  });

  it('M2b: external composerInsert stops dictation cleanly without clobbering the updated draft', () => {
    render(<Composer sessionId="s" modeId="chat" roleName="飞鸟" />);
    const ta = screen.getByLabelText('消息输入框') as HTMLTextAreaElement;
    fireEvent.click(screen.getByRole('button', { name: '语音转文字' }));
    const stt = sttInstances[0]!;
    act(() => {
      stt.opts.onPhase?.('listening');
      stt.opts.onFinal?.('第一句', 'SMART');
    });
    expect(ta.value).toBe('第一句');

    // Programmatic composerInsert mutates draft outside dictation
    act(() => {
      actions.setUi({ composerInsert: { n: 1, text: '外部插入内容', sessionId: 's', replace: true } });
    });
    expect(stt.cancelled).toBe(true);
    expect(ta.value).toBe('外部插入内容');

    // Late stt.final must NOT clobber the draft
    act(() => stt.opts.onFinal?.('迟到的转写', 'SMART'));
    expect(ta.value).toBe('外部插入内容');
  });

  it('M2c + M2e: retains caret position after textarea blur and guards setSelectionRange when unfocused', () => {
    render(<Composer sessionId="s" modeId="chat" roleName="飞鸟" />);
    const ta = screen.getByLabelText('消息输入框') as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: '前缀后缀' } });
    ta.focus();
    ta.setSelectionRange(2, 2);
    fireEvent.blur(ta);
    ta.blur();

    const selSpy = vi.spyOn(ta, 'setSelectionRange');
    fireEvent.click(screen.getByRole('button', { name: '语音转文字' }));
    const stt = sttInstances[0]!;
    act(() => {
      stt.opts.onPhase?.('listening');
      stt.opts.onFinal?.('中间', 'SMART');
    });
    expect(ta.value).toBe('前缀中间后缀');
    // Unfocused textarea must not call setSelectionRange (avoids popping iOS keyboard)
    expect(selSpy).not.toHaveBeenCalled();
  });

  it('M2d: send() enables with interim-only text, awaits flush, and sends freshly flushed final transcript', async () => {
    render(<Composer sessionId="s" modeId="chat" roleName="飞鸟" />);
    fireEvent.click(screen.getByRole('button', { name: '语音转文字' }));
    const stt = sttInstances[0]!;
    stt.autoResolveFinish = false;

    act(() => {
      stt.opts.onPhase?.('listening');
      stt.opts.onInterim?.('马上发送');
    });

    const sendBtn = screen.getByRole('button', { name: '发送' }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(false);

    let sendPromise!: Promise<void>;
    await act(async () => {
      sendPromise = Promise.resolve().then(() => {
        fireEvent.click(sendBtn);
      });
      await Promise.resolve();
    });
    await sendPromise;

    expect(stt.finishCalls).toHaveLength(1);
    // Final arrives during flush before finish resolves
    await act(async () => {
      stt.opts.onFinal?.('马上发送！', 'SMART');
      stt.opts.onDone?.('ended');
      stt.finishResolver?.();
      await Promise.resolve();
    });

    expect(m.sendMessage).toHaveBeenCalledWith('s', '马上发送！', []);
  });

  it('M7: auth error toasts only (no logout) and global.css hides .k-composer-mic in mobile .has-pick state', () => {
    render(<Composer sessionId="s" modeId="chat" roleName="飞鸟" />);
    fireEvent.click(screen.getByRole('button', { name: '语音转文字' }));
    const stt = sttInstances[0]!;
    act(() => stt.opts.onError?.('auth'));

    expect(useStore.getState().toasts.some((toast) => toast.text === '语音转文字连接中断')).toBe(true);
    expect(screen.queryByTestId('composer-stt-bar')).toBeNull();

    const globalCss = readFileSync(resolve(__dirname, '../../src/app/global.css'), 'utf8');
    expect(globalCss).toContain('.k-composer-row.has-pick .k-composer-mic { display: none; }');
  });
});
