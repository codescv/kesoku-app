import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { makeEnvelope, type QuestionSegment, type Segment } from '@kesoku/protocol';
import { setUiLanguage } from '@kesoku/ui';
import { Composer } from '../../src/features/session/Composer';
import { SegmentList, type SegmentEnv } from '../../src/features/segments/SegmentRenderer';
import { GalgameStage, openQuestion } from '../../src/features/modes/galgame/GalgameStage';
import { __test } from '../../src/lib/client';
import { actions, initialState, useStore } from '../../src/lib/store';
import type { KesokuSocket } from '../../src/lib/ws';
import type { CardContext } from '../../src/features/cards/types';
import type { ChatItem } from '../../src/lib/types';
import * as cameraMod from '../../src/native/camera';
import * as filesMod from '../../src/lib/files';

function makeCtx(over: Partial<CardContext> = {}): CardContext {
  return {
    sessionId: 's1',
    messageId: 'm1',
    modeId: 'chat',
    sendText: vi.fn(),
    resolveMedia: vi.fn(async (r) => (r.ref ? `https://media.test/${r.ref}` : null)),
    openPeek: vi.fn(),
    openFullscreen: vi.fn(),
    insertComposer: vi.fn(),
    setModePrefs: vi.fn(),
    speak: vi.fn(),
    copy: vi.fn(),
    toast: vi.fn(),
    ...over,
  };
}

function makeEnv(over: Partial<SegmentEnv> = {}): SegmentEnv {
  return { ctx: makeCtx(), explain: vi.fn(async () => null), ...over };
}

function fakeSocket(impl?: (type: string, payload?: Record<string, unknown>) => Promise<unknown>) {
  const rpc = vi.fn(
    impl ??
      (async (type: string, payload?: Record<string, unknown>) => {
        if (type === 'media.ticket') {
          return makeEnvelope('media.ticket.ok', {
            object: 'media/s1/pic.jpg',
            put_url: 'https://upload.test/put',
            expires_at: Date.now() / 1000 + 300,
            max_bytes: 10_000_000,
          });
        }
        return makeEnvelope('message.ack', {
          client_msg_id: (payload?.client_msg_id as string) ?? 'cm-1',
          message_id: 'm-ack-1',
          seq: 10,
        });
      }),
  );
  __test.setSocket({ send: vi.fn(() => 'req'), rpc } as unknown as KesokuSocket);
  return rpc;
}

beforeEach(() => {
  setUiLanguage('zh-CN');
  useStore.setState(initialState(), true);
  useStore.setState((s) => ({
    currentSessionId: 's1',
    conn: { ...s.conn, status: 'online', engineOnline: true },
  }));
});

afterEach(() => {
  cleanup();
  __test.setSocket(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setUiLanguage('system');
});

describe('staged pick · adversarial edge cases', () => {
  it('Case A failure never clobbers a newer pick staged for a different question while ui.pick was in flight', async () => {
    let rejectPick!: (e: unknown) => void;
    fakeSocket(() => new Promise((_r, rej) => (rejectPick = rej)));
    useStore.setState({ items: { s1: [{ key: 'qa', message_id: 'qa', kind: 'assistant', ts: 1 }] } });
    actions.setUi({ composerPick: { sessionId: 's1', questionMessageId: 'qa', items: [{ value: 'A', label: 'A' }], multi: false } });
    render(<Composer sessionId="s1" modeId="chat" roleName="r" />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '发送' }));
    });
    // While ui.pick is pending, a new assistant question arrives (below the optimistic bubble) and the user stages it.
    act(() => {
      useStore.setState((s) => ({ items: { ...s.items, s1: [...(s.items.s1 ?? []), { key: 'qb', message_id: 'qb', kind: 'assistant', ts: 3 }] } }));
    });
    const newer = { sessionId: 's1', questionMessageId: 'qb', items: [{ value: 'B', label: 'B' }], multi: false };
    act(() => actions.setUi({ composerPick: newer }));
    await act(async () => {
      rejectPick(new Error('boom'));
    });
    expect(useStore.getState().ui.composerPick).toEqual(newer);
    expect(useStore.getState().items.s1[0]?.picked).toEqual([]);
  });

  it('markPicked + Composer answered-check resolve question_message_id that differs from message_id', async () => {
    const rpc = fakeSocket();
    useStore.setState({
      items: {
        s1: [
          {
            key: 'k-asst',
            message_id: 'm-asst',
            kind: 'assistant',
            ts: 1,
            segments: [{ type: 'question', prompt: 'p', choices: ['X', 'Y'], question_message_id: 'q-distinct' } as Segment],
          },
        ],
      },
    });
    actions.setUi({ composerPick: { sessionId: 's1', questionMessageId: 'q-distinct', items: [{ value: 'X', label: 'X' }], multi: false } });
    render(<Composer sessionId="s1" modeId="chat" roleName="r" />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '发送' }));
    });
    expect(rpc).toHaveBeenCalledWith('ui.pick', expect.objectContaining({ question_message_id: 'q-distinct' }), expect.anything());
    expect(useStore.getState().items.s1[0]?.picked).toEqual(['X']);
  });

  it('qid falls back to item.key when message_id and question_message_id are both unset', () => {
    useStore.setState({ items: { s1: [{ key: 'local-key', kind: 'assistant', ts: 1 }] } });
    actions.setUi({ composerPick: { sessionId: 's1', questionMessageId: 'local-key', items: [{ value: 'Z', label: 'Z' }], multi: false } });
    actions.markPicked('s1', 'local-key', ['Z']);
    expect(useStore.getState().items.s1[0]?.picked).toEqual(['Z']);
    expect(useStore.getState().ui.composerPick).toBeNull();
  });

  it('duplicate choice strings stage by position: removing the 2nd chip keeps the 1st pill highlighted', () => {
    const seg: QuestionSegment = { type: 'question', prompt: 'dup', question_message_id: 'q-dup', multi: true, choices: ['A', 'A', 'B'] };
    render(
      <>
        <div data-testid="host">
          <SegmentList segments={[seg as Segment]} env={makeEnv()} />
        </div>
        <Composer sessionId="s1" modeId="chat" roleName="r" />
      </>,
    );
    const pills = within(screen.getByTestId('host')).getAllByRole('button');
    fireEvent.click(pills[1]!);
    fireEvent.click(pills[0]!);
    expect(useStore.getState().ui.composerPick?.items.map((x) => x.key)).toEqual(['0', '1']);
    expect(screen.getAllByTestId('composer-pick-chip')).toHaveLength(2);
    fireEvent.click(screen.getAllByRole('button', { name: '移除选项 A' })[1]!);
    expect(pills[0]!.getAttribute('aria-pressed')).toBe('true');
    expect(pills[1]!.getAttribute('aria-pressed')).toBe('false');
  });

  it('readOnly env: pills are disabled and never stage', () => {
    const seg: QuestionSegment = { type: 'question', prompt: 'p', question_message_id: 'q-ro', choices: ['A', 'B'], multi: false };
    render(<SegmentList segments={[seg as Segment]} env={makeEnv({ readOnly: true })} />);
    fireEvent.click(screen.getByText('A'));
    expect(useStore.getState().ui.composerPick).toBeNull();
  });

  it('offline: staged pick shows but Send is disabled and Enter / Ctrl+Enter do not send', async () => {
    const rpc = fakeSocket();
    useStore.setState((s) => ({ conn: { ...s.conn, status: 'reconnecting' } }));
    actions.setUi({ composerPick: { sessionId: 's1', questionMessageId: 'q-off', items: [{ value: 'A', label: 'A' }], multi: false } });
    render(<Composer sessionId="s1" modeId="chat" roleName="r" />);
    expect(screen.getByTestId('composer-pick')).toBeTruthy();
    expect((screen.getByRole('button', { name: '发送' }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      fireEvent.keyDown(screen.getByLabelText('消息输入框'), { key: 'Enter' });
      fireEvent.keyDown(screen.getByLabelText('消息输入框'), { key: 'Enter', ctrlKey: true });
    });
    expect(rpc).not.toHaveBeenCalled();
    expect(useStore.getState().ui.composerPick).not.toBeNull();
  });

  it('sessionId === null never shows a staged pick bar', () => {
    actions.setUi({ composerPick: { sessionId: 's1', questionMessageId: 'q', items: [{ value: 'A', label: 'A' }], multi: false } });
    render(<Composer sessionId={null} modeId="chat" roleName="r" />);
    expect(screen.queryByTestId('composer-pick')).toBeNull();
  });

  it('failed user bubble keeps Galgame question open and Composer pick alive', () => {
    const items: ChatItem[] = [
      {
        key: 'g1',
        message_id: 'g1',
        kind: 'assistant',
        ts: 1,
        segments: [{ type: 'question', prompt: 'p', choices: ['A', 'B'], question_message_id: 'qg' } as Segment],
      },
      { key: 'c:x', kind: 'user', text: 'A', ts: 2, status: 'failed' },
    ];
    expect(openQuestion(items)?.id).toBe('qg');
    useStore.setState({ items: { s1: items } });
    actions.setUi({ composerPick: { sessionId: 's1', questionMessageId: 'qg', items: [{ value: 'B', label: 'B' }], multi: false } });
    render(<Composer sessionId="s1" modeId="galgame" roleName="r" />);
    expect(screen.getByTestId('composer-pick')).toBeTruthy();
    expect(useStore.getState().ui.composerPick).not.toBeNull();
  });

  it('Galgame: tapping a choice stages it without hiding the UI, and the choices disappear once the pick is sent', async () => {
    fakeSocket();
    const items: ChatItem[] = [
      {
        key: 'g2',
        message_id: 'g2',
        kind: 'assistant',
        ts: 1,
        segments: [
          { type: 'bilingual', ja_plain: 'どう？', zh: '如何？' } as Segment,
          { type: 'question', prompt: 'p', choices: ['海', '山'], question_message_id: 'qg2' } as Segment,
        ],
      },
    ];
    useStore.setState({ items: { s1: items } });
    function Harness() {
      const its = useStore((s) => s.items.s1 ?? []);
      return (
        <>
          <GalgameStage items={its} preview={null} stateFiles={{}} ctx={makeCtx({ modeId: 'galgame' })} policy="confirm_only" onPolicyChange={vi.fn()} onExit={vi.fn()} />
          <Composer sessionId="s1" modeId="galgame" roleName="r" />
        </>
      );
    }
    render(<Harness />);
    const stage = screen.getByTestId('galgame-stage');
    fireEvent.click(within(stage).getByRole('button', { name: /海/ }));
    expect(stage.className).not.toContain('is-ui-hidden');
    expect(useStore.getState().ui.composerPick?.items.map((x) => x.value)).toEqual(['海']);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '发送' }));
    });
    expect(document.querySelector('.gg-choices')).toBeNull();
    expect(screen.queryByTestId('composer-pick')).toBeNull();
  });

  it('voice + pick: confirmRecording sends message.send with audio attachment and reply_to_question', async () => {
    const rpc = fakeSocket();
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200 })));
    const audio = new File(['aud'], 'voice.m4a', { type: 'audio/mp4' });
    vi.spyOn(filesMod.HoldRecorder, 'supported').mockReturnValue(true);
    vi.spyOn(filesMod.HoldRecorder.prototype, 'start').mockResolvedValue(undefined);
    vi.spyOn(filesMod.HoldRecorder.prototype, 'stop').mockResolvedValue(audio);
    useStore.setState({ items: { s1: [{ key: 'qv', message_id: 'qv', kind: 'assistant', ts: 1 }] } });
    actions.setUi({ composerPick: { sessionId: 's1', questionMessageId: 'qv', items: [{ value: '好', label: '好' }], multi: false } });
    render(<Composer sessionId="s1" modeId="chat" roleName="r" />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '开始语音输入' }));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('composer-recording-bar').querySelector('.k-rec-send')!);
    });
    await waitFor(() =>
      expect(rpc).toHaveBeenCalledWith(
        'message.send',
        expect.objectContaining({ text: '好', reply_to_question: 'qv', attachments: [expect.objectContaining({ mime: 'audio/mp4' })] }),
        expect.anything(),
      ),
    );
    expect(useStore.getState().items.s1[0]?.picked).toEqual(['好']);
    expect(useStore.getState().ui.composerPick).toBeNull();
  });

  it('changing the pill selection while a photo is uploading is not silently dropped', async () => {
    let releaseUpload!: () => void;
    const rpc = fakeSocket();
    const fakeFile = new File(['img'], 'photo.jpg', { type: 'image/jpeg' });
    vi.spyOn(cameraMod, 'pickImages').mockResolvedValue([fakeFile]);
    vi.spyOn(filesMod, 'compressImage').mockResolvedValue(fakeFile);
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise((r) => (releaseUpload = () => r({ ok: true, status: 200 })))),
    );
    useStore.setState({ items: { s1: [{ key: 'qu', message_id: 'qu', kind: 'assistant', ts: 1 }] } });
    const seg: QuestionSegment = { type: 'question', prompt: 'p', question_message_id: 'qu', choices: ['甲', '乙'], multi: false };
    render(
      <>
        <div data-testid="host">
          <SegmentList segments={[seg as Segment]} env={makeEnv()} />
        </div>
        <Composer sessionId="s1" modeId="chat" roleName="r" />
      </>,
    );
    const host = within(screen.getByTestId('host'));
    fireEvent.click(host.getByText('甲'));
    await act(async () => {
      fireEvent.click(screen.getByLabelText('拍照或选图'));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('media-tile-gallery'));
    });
    await waitFor(() => expect(document.querySelectorAll('.k-composer-files .k-thumb')).toHaveLength(1));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '发送' }));
    });
    // Upload in flight: the source pill is still interactive. Either it must be locked, or the new choice must be sent.
    const yi = host.getByText('乙').closest('button') as HTMLButtonElement;
    const lockedDuringSend = yi.disabled;
    if (!lockedDuringSend) fireEvent.click(yi);
    await act(async () => {
      releaseUpload();
    });
    await waitFor(() => expect(rpc).toHaveBeenCalledWith('message.send', expect.anything(), expect.anything()));
    const sent = rpc.mock.calls.find((c) => c[0] === 'message.send')![1] as { text: string };
    if (!lockedDuringSend) expect(sent.text).toBe('乙');
    else expect(sent.text).toBe('甲');
  });
});
