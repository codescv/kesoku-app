import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { makeEnvelope, type QuestionSegment, type Segment } from '@kesoku/protocol';
import { setUiLanguage } from '@kesoku/ui';
import { Composer } from '../../src/features/session/Composer';
import { MessageList, resolveQuestionPicked } from '../../src/features/session/MessageList';
import { SegmentList, type SegmentEnv } from '../../src/features/segments/SegmentRenderer';
import { GalgameStage } from '../../src/features/modes/galgame/GalgameStage';
import {
  CANONICAL_PICK_PREFIX,
  CANONICAL_PICK_SEP,
  MAX_WIRE_CHOICE_CHARS,
  clampChoiceForWire,
  extractPickedFromText,
  formatChoiceText,
  formatPickedMessage,
} from '../../src/lib/pick';
import { __test, kesoku } from '../../src/lib/client';
import { actions, initialState, recordToItem, useStore } from '../../src/lib/store';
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

function stubMatchMedia(pointerFine: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: query === '(pointer: fine)' ? pointerFine : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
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

describe('formatPickedMessage', () => {
  it('formats single choice with and without optional note', () => {
    expect(formatPickedMessage([' 去海边 '], '', '选择：', '；')).toBe('去海边');
    expect(formatPickedMessage([' 去海边 '], '  顺便买冰淇淋  ', '选择：', '；')).toBe('去海边\n\n顺便买冰淇淋');
  });

  it('formats multiple choices with locale prefix & separator, with and without note', () => {
    expect(formatPickedMessage([' A ', 'B'], '', '选择：', '；')).toBe('选择：A；B');
    expect(formatPickedMessage([' A ', 'B'], '先看 A', '选择：', '；')).toBe('选择：A；B\n\n先看 A');
    expect(formatPickedMessage(['Alpha', 'Beta'], 'Note', 'Selected: ', '; ')).toBe('Selected: Alpha; Beta\n\nNote');
    expect(formatPickedMessage(['甲', '乙'], '補足', '選択：', '；')).toBe('選択：甲；乙\n\n補足');
  });

  it('handles empty choices gracefully', () => {
    expect(formatPickedMessage([], 'just a note', '选择：', '；')).toBe('just a note');
    expect(formatPickedMessage(['  '], '', '选择：', '；')).toBe('');
  });

  it('defaults to canonical 选择： prefix and ； separator', () => {
    expect(CANONICAL_PICK_PREFIX).toBe('选择：');
    expect(CANONICAL_PICK_SEP).toBe('；');
    expect(formatPickedMessage([' A ', 'B'])).toBe('选择：A；B');
    expect(formatPickedMessage([' A ', 'B'], '附言')).toBe('选择：A；B\n\n附言');
  });
});

describe('extractPickedFromText', () => {
  it('parses canonical and legacy multi-pick prefixes from the first paragraph only', () => {
    expect(extractPickedFromText('选择：A；B')).toEqual(['A', 'B']);
    expect(extractPickedFromText('选择：A；B\n\n附言不应混入')).toEqual(['A', 'B']);
    expect(extractPickedFromText('Selected: Alpha; Beta\n\nNote should not leak')).toEqual(['Alpha', 'Beta']);
    expect(extractPickedFromText('選択：甲；乙\n\n補足')).toEqual(['甲', '乙']);
    expect(extractPickedFromText('普通回复\n\n第二段')).toBeNull();
    expect(extractPickedFromText('选择：')).toBeNull();
    expect(extractPickedFromText('   ')).toBeNull();
  });
});

describe('Composer + choice surfaces · bidirectional staging & UX', () => {
  it('syncs QuestionPills <-> Composer chips (remove one chip, clear-all, Escape priority)', () => {
    const seg: QuestionSegment = {
      type: 'question',
      prompt: '选几个活动',
      question_message_id: 'q-act',
      multi: true,
      max: 3,
      choices: ['swim', 'fireworks', 'ramen'],
      choice_items: [
        { value: 'swim', name: '游泳' },
        { value: 'fireworks', name: '烟花大会' },
        { value: 'ramen', name: '拉面' },
      ],
    };
    render(
      <>
        <div data-testid="pills-host">
          <SegmentList segments={[seg as Segment]} env={makeEnv()} />
        </div>
        <Composer sessionId="s1" modeId="chat" roleName="飞鸟" />
      </>,
    );

    const pills = within(screen.getByTestId('pills-host'));
    const row = document.querySelector('.k-composer-row')!;
    const sendBtn = screen.getByRole('button', { name: '发送' }) as HTMLButtonElement;
    const input = screen.getByLabelText('消息输入框') as HTMLTextAreaElement;
    expect(row.className).toContain('is-empty');
    expect(sendBtn.disabled).toBe(true);
    expect(screen.queryByTestId('composer-pick')).toBeNull();

    // Select 2 options -> Composer pick bar appears, Send button becomes enabled, placeholder switches.
    fireEvent.click(pills.getByText('游泳'));
    fireEvent.click(pills.getByText('拉面'));
    const tray = screen.getByTestId('composer-pick');
    expect(tray.textContent).toContain('已选 2/3');
    expect(screen.getAllByTestId('composer-pick-chip')).toHaveLength(2);
    expect(row.className).toContain('has-pick');
    expect(sendBtn.disabled).toBe(false);
    expect(input.placeholder).toBe('补充消息（可选）…');

    // Remove one chip in Composer -> immediately un-highlights the pill in QuestionPills.
    fireEvent.click(screen.getByRole('button', { name: '移除选项 游泳' }));
    expect(pills.getByText('游泳').closest('button')?.classList.contains('is-on')).toBe(false);
    expect(pills.getByText('拉面').closest('button')?.classList.contains('is-on')).toBe(true);
    expect(screen.getByTestId('composer-pick').textContent).toContain('已选 1/3');

    // Escape dismisses composerQuote first, then composerPick on the next Escape.
    act(() => {
      actions.setUi({ composerQuote: { text: '引用句', sessionId: 's1', n: 1 } });
    });
    expect(screen.getByTestId('composer-quote')).toBeTruthy();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByTestId('composer-quote')).toBeNull();
    expect(screen.getByTestId('composer-pick')).toBeTruthy();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByTestId('composer-pick')).toBeNull();
    expect(pills.getByText('拉面').closest('button')?.classList.contains('is-on')).toBe(false);
    expect(sendBtn.disabled).toBe(true);

    // Re-select and test clear-all button in Composer.
    fireEvent.click(pills.getByText('烟花大会'));
    expect(screen.getByTestId('composer-pick')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '清空已选选项' }));
    expect(screen.queryByTestId('composer-pick')).toBeNull();
    expect(pills.getByText('烟花大会').closest('button')?.classList.contains('is-on')).toBe(false);
  });

  it('syncs CharacterPickerCard <-> Composer chip removal cleanly', () => {
    const seg: QuestionSegment = {
      type: 'question',
      prompt: '选角色',
      question_message_id: 'q-char',
      multi: false,
      choices: ['asuka', 'rei'],
      choice_items: [
        { value: 'asuka', name: '明日香', avatar: 'https://img.test/a.webp' },
        { value: 'rei', name: '绫波丽', avatar: 'https://img.test/r.webp' },
      ],
    };
    render(
      <>
        <SegmentList segments={[seg as Segment]} env={makeEnv()} />
        <Composer sessionId="s1" modeId="chat" roleName="飞鸟" />
      </>,
    );

    const asukaHit = document.querySelector('[data-testid="cpick-card"][data-value="asuka"] .k-cpick-hit') as HTMLElement;
    fireEvent.click(asukaHit);
    expect(screen.getByTestId('composer-pick').textContent).toContain('已选选项');
    expect(screen.getByTestId('composer-pick-chip').textContent).toContain('明日香');
    expect(screen.getByTestId('cpick-status').textContent).toBe('已选 1/1');

    fireEvent.click(screen.getByRole('button', { name: '移除选项 明日香' }));
    expect(screen.queryByTestId('composer-pick')).toBeNull();
    expect(screen.getByTestId('cpick-status').textContent).toBe('单选');
    expect(asukaHit.getAttribute('aria-pressed')).toBe('false');
  });

  it('syncs GalgameStage multi-select choices (with max & groups) <-> Composer', () => {
    const items: ChatItem[] = [
      {
        key: 'm-gg',
        message_id: 'm-gg',
        kind: 'assistant',
        ts: 1,
        segments: [
          { type: 'bilingual', ja_plain: 'どうする？', zh: '怎么办？' } as Segment,
          {
            type: 'question',
            prompt: '选择行动',
            question_message_id: 'q-gg',
            multi: true,
            max: 2,
            choices: ['a1', 'a2', 'b1', 'c1'],
            choice_items: [
              { value: 'a1', name: '牵手', group: '动作' },
              { value: 'a2', name: '递饮料', group: '动作' },
              { value: 'b1', name: '微笑', group: '表情' },
              { value: 'c1', name: '看夕阳' },
            ],
          } as Segment,
        ],
      },
    ];
    render(
      <>
        <GalgameStage
          items={items}
          preview={null}
          stateFiles={{}}
          ctx={makeCtx({ modeId: 'galgame' })}
          policy="confirm_only"
          onPolicyChange={vi.fn()}
          onExit={vi.fn()}
        />
        <Composer sessionId="s1" modeId="galgame" roleName="飞鸟" />
      </>,
    );

    // No inline confirm button on GalgameStage.
    const stageScope = within(screen.getByTestId('galgame-stage'));
    expect(document.querySelector('.gg-choice.is-confirm')).toBeNull();

    fireEvent.click(stageScope.getByRole('button', { name: /牵手/ }));
    fireEvent.click(stageScope.getByRole('button', { name: /微笑/ }));
    // At max=2, ungrouped c1 is blocked.
    fireEvent.click(stageScope.getByRole('button', { name: /看夕阳/ }));
    expect(stageScope.getByRole('button', { name: /看夕阳/ }).getAttribute('aria-pressed')).toBe('false');
    // In-group swap works even at max=2.
    fireEvent.click(stageScope.getByRole('button', { name: /递饮料/ }));
    expect(stageScope.getByRole('button', { name: /牵手/ }).getAttribute('aria-pressed')).toBe('false');
    expect(stageScope.getByRole('button', { name: /递饮料/ }).getAttribute('aria-pressed')).toBe('true');

    expect(screen.getByTestId('composer-pick').textContent).toContain('已选 2/2');
    // Remove chip from Composer -> un-highlights on GalgameStage.
    fireEvent.click(screen.getByRole('button', { name: '移除选项 递饮料' }));
    expect(stageScope.getByRole('button', { name: /递饮料/ }).getAttribute('aria-pressed')).toBe('false');
    expect(stageScope.getByRole('button', { name: /微笑/ }).getAttribute('aria-pressed')).toBe('true');
  });

  it('focuses textarea on desktop pointer-fine mouse clicks, but never on mobile coarse-pointer taps', () => {
    const seg: QuestionSegment = { type: 'question', prompt: 'p', question_message_id: 'q-f', choices: ['A', 'B'], multi: false };

    // Mobile (pointer: coarse) -> must NOT focus textarea.
    stubMatchMedia(false);
    const r1 = render(
      <>
        <SegmentList segments={[seg as Segment]} env={makeEnv()} />
        <Composer sessionId="s1" modeId="chat" roleName="飞鸟" />
      </>,
    );
    const taMobile = screen.getByLabelText('消息输入框') as HTMLTextAreaElement;
    const mobileFocus = vi.spyOn(taMobile, 'focus');
    fireEvent.click(screen.getByText('A'), { detail: 1 });
    expect(mobileFocus).not.toHaveBeenCalled();
    r1.unmount();

    // Desktop (pointer: fine) -> gently focuses textarea with preventScroll: true.
    actions.setUi({ composerPick: null });
    stubMatchMedia(true);
    render(
      <>
        <SegmentList segments={[seg as Segment]} env={makeEnv()} />
        <Composer sessionId="s1" modeId="chat" roleName="飞鸟" />
      </>,
    );
    const taDesktop = screen.getByLabelText('消息输入框') as HTMLTextAreaElement;
    const desktopFocus = vi.spyOn(taDesktop, 'focus');
    fireEvent.click(screen.getByText('B'), { detail: 1 });
    expect(desktopFocus).toHaveBeenCalledWith({ preventScroll: true });
  });
});

describe('Composer wire sending · ui.pick vs message.send, rollback & auto-clear', () => {
  it('Case A: pure choice send calls ui.pick RPC, clears composerPick, and marks question picked', async () => {
    const rpc = fakeSocket();
    useStore.setState({
      items: {
        s1: [{ key: 'q1', message_id: 'q1', kind: 'assistant', ts: 1, segments: [{ type: 'question', prompt: '去哪', choices: ['海边', '神社'], multi: false, question_message_id: 'q1' }] }],
      },
    });
    actions.setUi({
      composerPick: { sessionId: 's1', questionMessageId: 'q1', items: [{ value: '海边', label: '海边' }], multi: false },
    });
    render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '发送' }));
    });

    expect(rpc).toHaveBeenCalledWith(
      'ui.pick',
      expect.objectContaining({ session_id: 's1', question_message_id: 'q1', choices: ['海边'] }),
      expect.anything(),
    );
    expect(useStore.getState().ui.composerPick).toBeNull();
    expect(useStore.getState().items.s1[0]?.picked).toEqual(['海边']);
  });

  it('Case A rollback: failed ui.pick restores composerPick so user selection is not lost', async () => {
    fakeSocket(async () => {
      throw new Error('network error');
    });
    useStore.setState({
      items: { s1: [{ key: 'q1', message_id: 'q1', kind: 'assistant', ts: 1 }] },
    });
    const staged = {
      sessionId: 's1',
      questionMessageId: 'q1',
      items: [{ value: '海边', label: '海边' }],
      multi: false,
    };
    actions.setUi({ composerPick: staged });
    render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '发送' }));
    });

    expect(useStore.getState().ui.composerPick).toEqual(staged);
    expect(useStore.getState().items.s1[0]?.picked).toEqual([]);
  });

  it('Case B: choice + optional note sends message.send with reply_to_question and formatted text', async () => {
    const rpc = fakeSocket();
    useStore.setState({
      items: { s1: [{ key: 'q2', message_id: 'q2', kind: 'assistant', ts: 1 }] },
    });
    actions.setUi({
      composerPick: {
        sessionId: 's1',
        questionMessageId: 'q2',
        multi: true,
        items: [
          { value: '选项甲', label: '选项甲' },
          { value: '选项乙', label: '选项乙' },
        ],
      },
    });
    render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);

    const input = screen.getByLabelText('消息输入框') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '顺便带把伞' } });
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
    });

    expect(rpc).toHaveBeenCalledWith(
      'message.send',
      expect.objectContaining({
        session_id: 's1',
        text: '选择：选项甲；选项乙\n\n顺便带把伞',
        reply_to_question: 'q2',
        picked_choices: ['选项甲', '选项乙'],
      }),
      expect.anything(),
    );
    expect(useStore.getState().ui.composerPick).toBeNull();
    expect(useStore.getState().items.s1[0]?.picked).toEqual(['选项甲', '选项乙']);
    expect(input.value).toBe('');
  });

  it('Case B: choice + quote wraps combined text in blockquote and clears both bars', async () => {
    const rpc = fakeSocket();
    actions.setUi({
      composerPick: { sessionId: 's1', questionMessageId: 'q3', items: [{ value: '去神社', label: '去神社' }], multi: false },
      composerQuote: { text: '傍晚人少', speaker: '飞鸟', sessionId: 's1', n: 1 },
    });
    render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);

    const input = screen.getByLabelText('消息输入框');
    fireEvent.change(input, { target: { value: '正好祈福' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '发送' }));
    });

    expect(rpc).toHaveBeenCalledWith(
      'message.send',
      expect.objectContaining({
        text: '> 傍晚人少\n\n去神社\n\n正好祈福',
        reply_to_question: 'q3',
      }),
      expect.anything(),
    );
    expect(useStore.getState().ui.composerPick).toBeNull();
    expect(useStore.getState().ui.composerQuote).toBeNull();
  });

  it('Case B: choice + photo attachment uploads and sends message.send with reply_to_question', async () => {
    const rpc = fakeSocket();
    const fakeFile = new File(['img'], 'photo.jpg', { type: 'image/jpeg' });
    vi.spyOn(cameraMod, 'pickImages').mockResolvedValue([fakeFile]);
    vi.spyOn(filesMod, 'compressImage').mockResolvedValue(fakeFile);
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200 })));

    actions.setUi({
      composerPick: { sessionId: 's1', questionMessageId: 'q4', items: [{ value: '拍照路线', label: '拍照路线' }], multi: false },
    });
    render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);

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

    await waitFor(() =>
      expect(rpc).toHaveBeenCalledWith(
        'message.send',
        expect.objectContaining({
          session_id: 's1',
          text: '拍照路线',
          reply_to_question: 'q4',
          attachments: [expect.objectContaining({ object: 'media/s1/pic.jpg' })],
        }),
        expect.anything(),
      ),
    );
  });

  it('Case B rollback & retry: failed message.send rolls back markPicked and retry preserves reply_to_question', async () => {
    let shouldFail = true;
    const rpc = fakeSocket(async (_type, payload) => {
      if (shouldFail) throw new Error('send boom');
      return makeEnvelope('message.ack', {
        client_msg_id: (payload?.client_msg_id as string) ?? 'cm',
        message_id: 'm-ok',
        seq: 11,
      });
    });
    useStore.setState({
      items: { s1: [{ key: 'q5', message_id: 'q5', kind: 'assistant', ts: 1 }] },
    });
    actions.setUi({
      composerPick: { sessionId: 's1', questionMessageId: 'q5', items: [{ value: '同意', label: '同意' }], multi: false },
    });
    render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);

    fireEvent.change(screen.getByLabelText('消息输入框'), { target: { value: '补充说明' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '发送' }));
    });

    // Rolled back markPicked; failed user bubble retains reply_to_question.
    expect(useStore.getState().items.s1[0]?.picked).toEqual([]);
    const failedItem = useStore.getState().items.s1.find((it) => it.kind === 'user' && it.status === 'failed');
    expect(failedItem).toBeTruthy();
    expect(failedItem?.reply_to_question).toBe('q5');

    // Retry succeeds and sends reply_to_question again.
    shouldFail = false;
    await act(async () => {
      await kesoku.retry('s1', failedItem!);
    });
    expect(rpc).toHaveBeenLastCalledWith(
      'message.send',
      expect.objectContaining({ text: '同意\n\n补充说明', reply_to_question: 'q5' }),
      expect.anything(),
    );
    expect(useStore.getState().items.s1[0]?.picked).toEqual(['同意']);
  });

  it('guards send() against rapid double submission while busy', async () => {
    let resolveRpc!: (v: unknown) => void;
    const rpc = fakeSocket(() => new Promise((r) => (resolveRpc = r)));
    actions.setUi({
      composerPick: { sessionId: 's1', questionMessageId: 'q6', items: [{ value: '继续', label: '继续' }], multi: false },
    });
    render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);

    const input = screen.getByLabelText('消息输入框');
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
    fireEvent.keyDown(input, { key: 'Enter', metaKey: true });
    expect(rpc).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveRpc(makeEnvelope('message.ack', { client_msg_id: 'cm', message_id: 'm6', seq: 1 }));
    });
  });

  it('auto-clears stale composerPick on session switch, reset(), markPicked, or external user reply', () => {
    useStore.setState({
      items: {
        s1: [{ key: 'q7', message_id: 'q7', kind: 'assistant', ts: 1 }],
      },
    });
    actions.setUi({
      composerPick: { sessionId: 's1', questionMessageId: 'q7', items: [{ value: 'X', label: 'X' }], multi: false },
    });
    const { rerender } = render(<Composer sessionId="s1" modeId="chat" roleName="飞鸟" />);
    expect(screen.getByTestId('composer-pick')).toBeTruthy();

    // External user reply arrives after q7 -> auto-clears composerPick.
    act(() => {
      actions.applySessionEvent('s1', 'message.user', { message_id: 'u-ext', text: '另一台设备已回复', ts: 2 }, 2);
    });
    expect(useStore.getState().ui.composerPick).toBeNull();
    expect(screen.queryByTestId('composer-pick')).toBeNull();

    // Switching sessions clears composerPick.
    actions.setUi({
      composerPick: { sessionId: 's1', questionMessageId: 'q-other', items: [{ value: 'Y', label: 'Y' }], multi: false },
    });
    rerender(<Composer sessionId="s2" modeId="chat" roleName="飞鸟" />);
    expect(useStore.getState().ui.composerPick).toBeNull();

    // actions.reset() clears composerPick.
    actions.setUi({
      composerPick: { sessionId: 's2', questionMessageId: 'q-z', items: [{ value: 'Z', label: 'Z' }], multi: false },
    });
    act(() => actions.reset());
    expect(useStore.getState().ui.composerPick).toBeNull();
  });

  it('English UI: multi-select + note sends canonical 选择：A；B\\n\\n<note> with picked_choices', async () => {
    setUiLanguage('en');
    const rpc = fakeSocket();
    useStore.setState({
      items: { s1: [{ key: 'q-en-1', message_id: 'q-en-1', kind: 'assistant', ts: 1 }] },
    });
    actions.setUi({
      composerPick: {
        sessionId: 's1',
        questionMessageId: 'q-en-1',
        multi: true,
        items: [
          { value: 'Alpha', label: 'Alpha' },
          { value: 'Beta', label: 'Beta' },
        ],
      },
    });
    render(<Composer sessionId="s1" modeId="chat" roleName="Role" />);

    const input = screen.getByLabelText('Message input') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'extra note' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    });

    expect(rpc).toHaveBeenCalledWith(
      'message.send',
      expect.objectContaining({
        session_id: 's1',
        text: '选择：Alpha；Beta\n\nextra note',
        reply_to_question: 'q-en-1',
        picked_choices: ['Alpha', 'Beta'],
      }),
      expect.anything(),
    );
  });

  it('English UI: pure pick() formats optimistic bubble with canonical 选择：A；B (no Selected: flash)', async () => {
    setUiLanguage('en');
    const rpc = fakeSocket();
    useStore.setState({
      items: { s1: [{ key: 'q-en-2', message_id: 'q-en-2', kind: 'assistant', ts: 1 }] },
    });

    await act(async () => {
      await kesoku.pick('s1', 'q-en-2', ['Alpha', 'Beta']);
    });

    expect(rpc).toHaveBeenCalledWith(
      'ui.pick',
      expect.objectContaining({ session_id: 's1', question_message_id: 'q-en-2', choices: ['Alpha', 'Beta'] }),
      expect.anything(),
    );
    const userBubble = useStore.getState().items.s1.find((it) => it.kind === 'user');
    expect(userBubble?.text).toBe('选择：Alpha；Beta');
    expect(userBubble?.text).not.toContain('Selected:');
    expect(userBubble?.picked_choices).toEqual(['Alpha', 'Beta']);
  });
});

describe('MessageList & store · picked_choices priority and legacy fallback', () => {
  it('preserves picked_choices & reply_to_question across recordToItem and message.user events', () => {
    const fromHistory = recordToItem({
      message_id: 'u-hist',
      role: 'user',
      ts: 10,
      text: '选择：A；B\n\nnote',
      reply_to_question: 'q-hist',
      picked_choices: ['A', 'B'],
    });
    expect(fromHistory.reply_to_question).toBe('q-hist');
    expect(fromHistory.picked_choices).toEqual(['A', 'B']);

    act(() => {
      actions.applySessionEvent(
        's1',
        'message.user',
        {
          message_id: 'u-live',
          text: '选择：X；Y\n\nhello',
          ts: 11,
          reply_to_question: 'q-live',
          picked_choices: ['X', 'Y'],
        },
        1,
      );
    });
    const liveItem = useStore.getState().items.s1.find((it) => it.message_id === 'u-live');
    expect(liveItem?.reply_to_question).toBe('q-live');
    expect(liveItem?.picked_choices).toEqual(['X', 'Y']);
  });

  it('prefers nextUser.picked_choices and falls back cleanly for legacy Selected: A; B\\n\\nnote', () => {
    const qItem: ChatItem = {
      key: 'q-m1',
      message_id: 'q-m1',
      kind: 'assistant',
      ts: 1,
      segments: [{ type: 'question', prompt: 'Pick two', choices: ['A', 'B', 'C'], multi: true, question_message_id: 'q-m1' }],
    };

    // Priority 1: structured picked_choices wins even when text has a quote or note.
    expect(
      resolveQuestionPicked(qItem, {
        key: 'u1',
        kind: 'user',
        ts: 2,
        text: '> quote\n\n选择：A；B\n\nfollow-up note',
        picked_choices: ['A', 'B'],
      }),
    ).toEqual(['A', 'B']);

    // Priority 2: legacy English multi-pick with note does not swallow the note into choices.
    expect(
      resolveQuestionPicked(qItem, {
        key: 'u2',
        kind: 'user',
        ts: 2,
        text: 'Selected: A; B\n\nmy extra note',
      }),
    ).toEqual(['A', 'B']);

    // Priority 3: single choice + note falls back to first paragraph only; empty text -> __answered__.
    expect(
      resolveQuestionPicked(qItem, {
        key: 'u3',
        kind: 'user',
        ts: 2,
        text: 'A\n\njust a note',
      }),
    ).toEqual(['A']);
    expect(resolveQuestionPicked(qItem, { key: 'u4', kind: 'user', ts: 2, text: '' })).toEqual(['__answered__']);

    // Render verification in MessageList: answered question hides interactive choice pills.
    useStore.setState({
      items: {
        s1: [
          qItem,
          { key: 'u-legacy', message_id: 'u-legacy', kind: 'user', ts: 2, status: 'sent', text: 'Selected: A; B\n\nnote' },
        ],
      },
    });
    render(<MessageList sessionId="s1" modeId="chat" />);
    expect(document.querySelector('.k-q.is-answered')).toBeTruthy();
    expect(document.querySelector('.k-q-choices')).toBeNull();
  });
});

describe('choice subtitle formatting, wire limit safety & pick surface integration', () => {
  const TRPG_OPTION = {
    value: '拧开过期十年的偶像握手会薄荷喷雾当场试喷一口，测试它的实际药效',
    name: '拿十年前的薄荷喷雾现场试毒',
    subtitle: '整活豪赌｜当场对小笨鸟或自己喷一口十年老薄荷，看看是提神醒脑还是当场石化',
    badge: '整活试药',
    badge_tone: 'warn',
  };

  it('formatChoiceText includes subtitle without duplicating when already contained in value', () => {
    // 1. Exact TRPG spray repro: subtitle not in value -> appended in fullwidth parens.
    expect(
      formatChoiceText({
        value: TRPG_OPTION.value,
        label: TRPG_OPTION.name,
        subtitle: TRPG_OPTION.subtitle,
      }),
    ).toBe(`${TRPG_OPTION.value}（${TRPG_OPTION.subtitle}）`);

    // 2. Value already contains subtitle (e.g. ui_markup default `name（subtitle）` or auto-split `飞鸟（主唱）`) -> unchanged.
    expect(
      formatChoiceText({
        value: `${TRPG_OPTION.name}（${TRPG_OPTION.subtitle}）`,
        label: TRPG_OPTION.name,
        subtitle: TRPG_OPTION.subtitle,
      }),
    ).toBe(`${TRPG_OPTION.name}（${TRPG_OPTION.subtitle}）`);
    expect(formatChoiceText({ value: '飞鸟（主唱）', label: '飞鸟', subtitle: '主唱' })).toBe('飞鸟（主唱）');

    // 3. Empty / whitespace subtitle -> unchanged value.
    expect(formatChoiceText({ value: '去海边', label: '去海边', subtitle: '   ' })).toBe('去海边');
    expect(formatChoiceText({ value: 'charge', label: 'Charge' })).toBe('charge');

    // 4. Multi-line subtitle collapses line breaks so multi-choice lines stay single-paragraph.
    expect(formatChoiceText({ value: '乘公交', label: '公交', subtitle: '40 分钟\n\n票价 200' })).toBe('乘公交（40 分钟 票价 200）');

    // 5. Whitespace-only differences between value and subtitle do not duplicate subtitle.
    expect(formatChoiceText({ value: '去海边（40 分钟\n票价 200）', label: '海边', subtitle: '40 分钟 票价 200' })).toBe(
      '去海边（40 分钟\n票价 200）',
    );
  });

  it('clampChoiceForWire enforces the 500-char server limit cleanly without splitting surrogate pairs', () => {
    const exact = 'x'.repeat(MAX_WIRE_CHOICE_CHARS);
    expect(clampChoiceForWire(exact)).toBe(exact);
    const over = 'a'.repeat(550);
    const clamped = clampChoiceForWire(over);
    expect(clamped.length).toBe(MAX_WIRE_CHOICE_CHARS);
    expect(clamped.endsWith('…')).toBe(true);

    // Boundary splits inside a surrogate pair (🧪 = 2 UTF-16 code units at index 498..499):
    // must drop the lone high surrogate instead of emitting invalid UTF-16.
    const withSurrogateAtBoundary = 'a'.repeat(MAX_WIRE_CHOICE_CHARS - 2) + '🧪' + 'tail';
    const safeClamped = clampChoiceForWire(withSurrogateAtBoundary);
    expect(safeClamped).toBe('a'.repeat(MAX_WIRE_CHOICE_CHARS - 2) + '…');
    expect(safeClamped.length).toBe(MAX_WIRE_CHOICE_CHARS - 1);
    const lastBeforeEllipsis = safeClamped.charCodeAt(safeClamped.length - 2);
    expect(lastBeforeEllipsis < 0xd800 || lastBeforeEllipsis > 0xdbff).toBe(true);
  });

  it('extractPickedFromText & resolveQuestionPicked handle subtitles containing ；/; and cross-script parens', () => {
    const multiText = '选择：选项A（效果：回血；消耗：10MP）；选项B（cost: 5; risk: low）；选项C :(\n\n先用A再看情况';
    expect(extractPickedFromText(multiText)).toEqual([
      '选项A（效果：回血；消耗：10MP）',
      '选项B（cost: 5; risk: low）',
      '选项C :(',
    ]);

    // Cross-script delimiters: ASCII ')' / '(' inside fullwidth '（...）' never hijacks the fullwidth stack.
    expect(extractPickedFromText('选择：选项A（开心 :)；好感+2）；选项B')).toEqual([
      '选项A（开心 :)；好感+2）',
      '选项B',
    ]);
    expect(extractPickedFromText('选择：选项A（先看这里；详情 (未闭合）；选项B')).toEqual([
      '选项A（先看这里；详情 (未闭合）',
      '选项B',
    ]);

    const qMulti: ChatItem = {
      key: 'q-sub-multi',
      message_id: 'q-sub-multi',
      kind: 'assistant',
      ts: 1,
      segments: [
        {
          type: 'question',
          prompt: '怎么处理？',
          multi: true,
          choices: ['选项A', '选项B'],
          choice_items: [
            { value: '选项A', subtitle: '效果：回血；消耗：10MP' },
            { value: '选项B', subtitle: '无消耗' },
          ],
          question_message_id: 'q-sub-multi',
        },
      ],
    };
    expect(
      resolveQuestionPicked(qMulti, {
        key: 'u-sub-multi',
        kind: 'user',
        ts: 2,
        text: multiText,
      }),
    ).toEqual(['选项A（效果：回血；消耗：10MP）', '选项B（cost: 5; risk: low）', '选项C :(']);

    // Single-select legacy fallback with semicolons in subtitle + note.
    const singleText = '去试毒（风险：石化；好处：提神）\n\n小心一点';
    expect(extractPickedFromText(singleText)).toBeNull();
    expect(
      resolveQuestionPicked(qMulti, {
        key: 'u-sub-single',
        kind: 'user',
        ts: 2,
        text: singleText,
      }),
    ).toEqual(['去试毒（风险：石化；好处：提神）']);

    // MessageList renders answered state when hydrated with formatted picked_choices.
    useStore.setState({
      items: {
        s1: [
          qMulti,
          {
            key: 'u-sub-hist',
            message_id: 'u-sub-hist',
            kind: 'user',
            ts: 2,
            status: 'sent',
            text: multiText,
            reply_to_question: 'q-sub-multi',
            picked_choices: ['选项A（效果：回血；消耗：10MP）', '选项B（cost: 5; risk: low）'],
          },
        ],
      },
    });
    render(<MessageList sessionId="s1" modeId="trpg" />);
    expect(document.querySelector('.k-q.is-answered')).toBeTruthy();
    expect(document.querySelector('.k-q-choices')).toBeNull();
  });

  it('QuestionPills -> Composer sends TRPG option with subtitle in ui.pick and message.send without duplication', async () => {
    const rpc = fakeSocket();
    const seg: QuestionSegment = {
      type: 'question',
      prompt: '你打算怎么做？',
      question_message_id: 'q-trpg',
      multi: false,
      choices: [TRPG_OPTION.value, '收好喷雾（稳妥｜放进背包备用）'],
      choice_items: [
        TRPG_OPTION,
        {
          value: '收好喷雾（稳妥｜放进背包备用）',
          name: '收好喷雾',
          subtitle: '稳妥｜放进背包备用',
        },
      ],
    };
    useStore.setState({
      items: { s1: [{ key: 'q-trpg', message_id: 'q-trpg', kind: 'assistant', ts: 1, segments: [seg as Segment] }] },
    });
    render(
      <>
        <div data-testid="pills-host">
          <SegmentList segments={[seg as Segment]} env={makeEnv({ ctx: makeCtx({ modeId: 'trpg' }) })} />
        </div>
        <Composer sessionId="s1" modeId="trpg" roleName="飞鸟" />
      </>,
    );

    const pills = within(screen.getByTestId('pills-host'));
    fireEvent.click(pills.getByText(TRPG_OPTION.name));

    const chipText = screen.getByTestId('composer-pick-chip').querySelector('.k-composer-pick-chip-text')!;
    expect(chipText.textContent).toBe(TRPG_OPTION.name);
    expect(chipText.getAttribute('title')).toBe(`${TRPG_OPTION.name} — ${TRPG_OPTION.subtitle}`);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '发送' }));
    });

    const expectedFormatted = `${TRPG_OPTION.value}（${TRPG_OPTION.subtitle}）`;
    expect(rpc).toHaveBeenCalledWith(
      'ui.pick',
      expect.objectContaining({
        session_id: 's1',
        question_message_id: 'q-trpg',
        choices: [expectedFormatted],
      }),
      expect.anything(),
    );

    // Option whose value already includes subtitle must not duplicate subtitle (with optional user note).
    const seg2: QuestionSegment = {
      type: 'question',
      prompt: '接下来？',
      question_message_id: 'q-trpg-2',
      multi: false,
      choices: ['收好喷雾（稳妥｜放进背包备用）'],
      choice_items: [
        {
          value: '收好喷雾（稳妥｜放进背包备用）',
          name: '收好喷雾',
          subtitle: '稳妥｜放进背包备用',
        },
      ],
    };
    act(() => {
      useStore.setState({
        items: { s1: [{ key: 'q-trpg-2', message_id: 'q-trpg-2', kind: 'assistant', ts: 2, segments: [seg2 as Segment] }] },
      });
    });
    render(
      <>
        <div data-testid="pills-host-2">
          <SegmentList segments={[seg2 as Segment]} env={makeEnv({ ctx: makeCtx({ modeId: 'trpg' }) })} />
        </div>
      </>,
    );
    fireEvent.click(within(screen.getByTestId('pills-host-2')).getByText('收好喷雾'));
    fireEvent.change(screen.getByLabelText('消息输入框'), { target: { value: '先观察周围' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '发送' }));
    });
    expect(rpc).toHaveBeenLastCalledWith(
      'message.send',
      expect.objectContaining({
        text: '收好喷雾（稳妥｜放进背包备用）\n\n先观察周围',
        reply_to_question: 'q-trpg-2',
        picked_choices: ['收好喷雾（稳妥｜放进背包备用）'],
      }),
      expect.anything(),
    );
  });

  it('QuestionPills multi-select + note formats mixed options (with/without subtitle, semicolons in subtitle)', async () => {
    const rpc = fakeSocket();
    const seg: QuestionSegment = {
      type: 'question',
      prompt: '分配行动',
      question_message_id: 'q-multi-sub',
      multi: true,
      choices: ['前排掩护', '后排侦查', '直接撤退'],
      choice_items: [
        { value: '前排掩护', name: '掩护', subtitle: '防御+2；吸引火力', group: '队伍' },
        { value: '后排侦查', name: '侦查', group: '侦查' },
        { value: '直接撤退', name: '撤退', subtitle: '全员脱离' },
      ],
    };
    useStore.setState({
      items: { s1: [{ key: 'q-multi-sub', message_id: 'q-multi-sub', kind: 'assistant', ts: 1, segments: [seg as Segment] }] },
    });
    render(
      <>
        <div data-testid="pills-host">
          <SegmentList segments={[seg as Segment]} env={makeEnv()} />
        </div>
        <Composer sessionId="s1" modeId="trpg" roleName="飞鸟" />
      </>,
    );

    const pills = within(screen.getByTestId('pills-host'));
    fireEvent.click(pills.getByRole('button', { name: /掩护/ }));
    fireEvent.click(pills.getByRole('button', { name: '侦查' }));
    fireEvent.change(screen.getByLabelText('消息输入框'), { target: { value: '保持警戒' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '发送' }));
    });

    expect(rpc).toHaveBeenCalledWith(
      'message.send',
      expect.objectContaining({
        text: '选择：前排掩护（防御+2；吸引火力）；后排侦查\n\n保持警戒',
        reply_to_question: 'q-multi-sub',
        picked_choices: ['前排掩护（防御+2；吸引火力）', '后排侦查'],
      }),
      expect.anything(),
    );
  });

  it('CharacterPickerCard -> Composer includes subtitle in sent pick', async () => {
    const rpc = fakeSocket();
    const seg: QuestionSegment = {
      type: 'question',
      prompt: '选角色',
      question_message_id: 'q-char-sub',
      multi: false,
      choices: ['asuka', 'rei'],
      choice_items: [
        { value: 'asuka', name: '明日香', subtitle: '傲娇 · 王牌机师', avatar: 'https://img.test/a.webp' },
        { value: 'rei', name: '绫波丽', avatar: 'https://img.test/r.webp' },
      ],
    };
    useStore.setState({
      items: { s1: [{ key: 'q-char-sub', message_id: 'q-char-sub', kind: 'assistant', ts: 1, segments: [seg as Segment] }] },
    });
    render(
      <>
        <SegmentList segments={[seg as Segment]} env={makeEnv()} />
        <Composer sessionId="s1" modeId="chat" roleName="飞鸟" />
      </>,
    );

    const asukaHit = document.querySelector('[data-testid="cpick-card"][data-value="asuka"] .k-cpick-hit') as HTMLElement;
    fireEvent.click(asukaHit);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '发送' }));
    });
    expect(rpc).toHaveBeenCalledWith(
      'ui.pick',
      expect.objectContaining({
        question_message_id: 'q-char-sub',
        choices: ['asuka（傲娇 · 王牌机师）'],
      }),
      expect.anything(),
    );
  });

  it('StageChoices -> Composer includes subtitle in sent pick', async () => {
    const rpc = fakeSocket();
    const items: ChatItem[] = [
      {
        key: 'm-gg-sub',
        message_id: 'm-gg-sub',
        kind: 'assistant',
        ts: 1,
        segments: [
          { type: 'bilingual', ja_plain: 'どうする？', zh: '怎么办？' } as Segment,
          {
            type: 'question',
            prompt: '选择行动',
            question_message_id: 'q-gg-sub',
            multi: false,
            choices: ['牵起她的手', '递给她热饮'],
            choice_items: [
              { value: '牵起她的手', name: '牵手', subtitle: '趁着夕阳鼓起勇气' },
              { value: '递给她热饮', name: '递饮料', subtitle: '先暖暖手' },
            ],
          } as Segment,
        ],
      },
    ];
    useStore.setState({ items: { s1: items } });
    render(
      <>
        <GalgameStage
          items={items}
          preview={null}
          stateFiles={{}}
          ctx={makeCtx({ modeId: 'galgame' })}
          policy="confirm_only"
          onPolicyChange={vi.fn()}
          onExit={vi.fn()}
        />
        <Composer sessionId="s1" modeId="galgame" roleName="飞鸟" />
      </>,
    );

    const stageScope = within(screen.getByTestId('galgame-stage'));
    fireEvent.click(stageScope.getByRole('button', { name: /牵手/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '发送' }));
    });
    expect(rpc).toHaveBeenCalledWith(
      'ui.pick',
      expect.objectContaining({
        question_message_id: 'q-gg-sub',
        choices: ['牵起她的手（趁着夕阳鼓起勇气）'],
      }),
      expect.anything(),
    );
  });

  it('keeps wire choices/picked_choices <= 500 chars while preserving full text when subtitle makes a choice long', async () => {
    const rpc = fakeSocket();
    const longValue = '行动：'.padEnd(280, '甲');
    const longSub = '详情：'.padEnd(280, '乙');
    const fullChoice = `${longValue}（${longSub}）`;
    expect(fullChoice.length).toBeGreaterThan(MAX_WIRE_CHOICE_CHARS);

    useStore.setState({
      items: { s1: [{ key: 'q-long', message_id: 'q-long', kind: 'assistant', ts: 1 }] },
    });
    actions.setUi({
      composerPick: {
        sessionId: 's1',
        questionMessageId: 'q-long',
        multi: false,
        items: [{ value: longValue, label: '长选项', subtitle: longSub, key: '0' }],
      },
    });
    render(<Composer sessionId="s1" modeId="trpg" roleName="飞鸟" />);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '发送' }));
    });

    expect(rpc).toHaveBeenCalledWith(
      'message.send',
      expect.objectContaining({
        session_id: 's1',
        text: fullChoice,
        reply_to_question: 'q-long',
        picked_choices: [clampChoiceForWire(fullChoice)],
      }),
      expect.anything(),
    );
    const sentPayload = rpc.mock.calls[0]?.[1] as { picked_choices: string[] };
    expect(sentPayload.picked_choices[0]!.length).toBeLessThanOrEqual(MAX_WIRE_CHOICE_CHARS);

    // Direct kesoku.pick() also clamps choices defensively to <= 500 chars.
    rpc.mockClear();
    await act(async () => {
      await kesoku.pick('s1', 'q-long-direct', [{ value: longValue, subtitle: longSub }]);
    });
    const directPayload = rpc.mock.calls[0]?.[1] as { choices: string[] };
    expect(directPayload.choices[0]!.length).toBe(MAX_WIRE_CHOICE_CHARS);
  });
});
