import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { MemoryProposal, Segment } from '@kesoku/protocol';
import { setUiLanguage } from '@kesoku/ui';
import { GalgameStage, classifyCgOrientation, openQuestion } from '../../src/features/modes';
import type { ChatItem, StreamPreview } from '../../src/lib/types';
import { actions, useStore } from '../../src/lib/store';
import { useOverlays } from '../../src/features/session/overlays';
import { Composer } from '../../src/features/session/Composer';
import { makeCtx } from '../cards/ctx';

// ---------------------------------------------------------------------------------------------
// Fixtures (generic names only)

function assistant(key: string, segments: Segment[], extra: Partial<ChatItem> = {}): ChatItem {
  return { key, kind: 'assistant', message_id: key, ts: 1, segments, sender: { display_name: '美绪' }, ...extra };
}

const narration = (markdown: string) => ({ type: 'text', markdown }) as Segment;
const line = (ja_plain: string, zh?: string, extra: Record<string, unknown> = {}) => ({ type: 'bilingual', ja_plain, ...(zh ? { zh } : {}), ...extra }) as Segment;
const question = (choices: string[], extra: Record<string, unknown> = {}) => ({ type: 'question', prompt: '', choices, multi: false, ...extra }) as Segment;

const FIVE = ['一起去看海', '先去便利店买点喝的', '在书店里翻翻她喜欢的那本小说，顺便问问她最近在读什么', '回家', '再聊一会儿'];

const SCENE = { 'game/scene.json': { location: '海边小镇的旧书店', clock: '17:42', marks: [{ id: 'k1', text: '雨伞', until_type: 'turns', turns: 2 }] } };

function turnWithQuestion(choices = FIVE, qExtra: Record<string, unknown> = {}, key = 'm2'): ChatItem {
  return assistant(key, [
    { type: 'file', placeholder_id: 'cg-1', mime: 'image/webp' } as Segment,
    narration('黄昏的风吹过站台。\n\n她把伞递给你，笑了一下。'),
    line('もう少しだけ、一緒にいてもいい？', '可以再陪我一会儿吗？'),
    question(choices, { question_message_id: `q-${key}`, ...qExtra }),
  ]);
}

type StageProps = Parameters<typeof GalgameStage>[0];

function stage(over: Partial<StageProps> = {}) {
  const ctx = makeCtx({ modeId: 'galgame' });
  const props: StageProps = {
    items: [turnWithQuestion()],
    preview: null,
    stateFiles: SCENE,
    ctx,
    policy: 'confirm_only',
    onPolicyChange: vi.fn(),
    onExit: vi.fn(),
    ...over,
  };
  const r = render(<GalgameStage {...props} />);
  const rerender = (next: Partial<StageProps>) => {
    Object.assign(props, next);
    r.rerender(<GalgameStage {...props} />);
  };
  return { ...r, props, ctx, rerender };
}

const box = () => screen.getByTestId('gg-box');
const stageEl = () => screen.getByTestId('galgame-stage');
const cgWrap = () => document.querySelector<HTMLElement>('.gg-cg-wrap')!;
const preview = (text: string): StreamPreview => ({ turn_id: 't', round_id: 0, text, thought: '', startedAt: 0 });

function tapBodyHalf(side: 'left' | 'right', bodyEl = screen.getByTestId('gg-box-body')) {
  if (bodyEl.getBoundingClientRect().width <= 0) {
    vi.spyOn(bodyEl, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      right: 340,
      width: 340,
      top: 0,
      bottom: 160,
      height: 160,
      x: 0,
      y: 0,
      toJSON: () => {},
    } as DOMRect);
  }
  const r = bodyEl.getBoundingClientRect();
  const clientX = side === 'left' ? r.left + r.width * 0.2 : r.left + r.width * 0.8;
  fireEvent.click(bodyEl, { clientX, clientY: r.top + r.height * 0.5 });
}

function openChoicesByPaging(pageClicks = 2) {
  for (let i = 0; i < pageClicks; i++) tapBodyHalf('right');
}

function key(k: string, init: KeyboardEventInit = {}) {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init }));
  });
}

/** jsdom lacks PointerEvent: dispatch MouseEvent-backed pointer events carrying coordinates. */
function ptr(el: Element, type: string, clientX: number, clientY: number) {
  fireEvent(el, new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY, button: 0 }));
}

function tapCg() {
  fireEvent.pointerDown(cgWrap());
  fireEvent.mouseDown(cgWrap());
  fireEvent.pointerUp(cgWrap());
  fireEvent.click(cgWrap());
}

beforeEach(() => {
  actions.setUi({ composerPick: null });
  useStore.setState({ proposals: {}, media: {} });
  useOverlays.setState({ image: null });
});

// ---------------------------------------------------------------------------------------------

describe('GalgameStage · HUD (one row)', () => {
  it('1. renders log / policy / pure-CG controls with accessible names in a single HUD row', () => {
    const { props } = stage();
    const top = document.querySelector('.gg-top')!;
    expect(top).toBeTruthy();
    const back = within(top as HTMLElement).getByRole('button', { name: '返回气泡流' });
    expect(back.classList.contains('gg-hud-btn')).toBe(true);
    expect(back.querySelector('[data-ui-icon="log"]')).toBeTruthy();
    expect(within(top as HTMLElement).getByRole('button', { name: '记忆：确认' })).toBeTruthy();
    const toggle = within(top as HTMLElement).getByRole('button', { name: '隐藏界面' });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    // Middle strip: CG status + scene chips, swipe-safe; actions on the right.
    const meta = top.querySelector('.gg-top-meta')!;
    expect(meta.hasAttribute('data-drawer-no-swipe')).toBe(true);
    expect(meta.textContent).toContain('海边小镇的旧书店 · 17:42');
    expect(top.querySelector('.gg-top-actions .k-hud-policy.is-glass')).toBeTruthy();
    // The old "← name · Dating" text is gone; the stage is always a dark scope.
    expect(top.textContent).not.toContain('约会');
    expect(stageEl().classList.contains('k-scope-dark')).toBe(true);
    fireEvent.click(back);
    expect(props.onExit).toHaveBeenCalledTimes(1);
  });

  it('1b. CG status chip is icon + label with aria-label/title (icon-only via CSS below 520px)', () => {
    useStore.setState({ media: { 'cg-1': { status: 'pending' } } as never });
    stage();
    const st = screen.getByTestId('gg-cg-status');
    expect(st.getAttribute('role')).toBe('status');
    expect(st.getAttribute('aria-label')).toBe('插画生成中…');
    expect(st.getAttribute('title')).toBe('插画生成中…');
    expect(st.querySelector('[data-ui-icon="palette"]')).toBeTruthy();
    expect(st.querySelector('.gg-hud-lbl')?.textContent).toBe('插画生成中…');
  });

  it('1c. policy icon state classes drive the tint (auto / confirm / ignore)', () => {
    const { rerender } = stage();
    expect(document.querySelector('.k-hud-policy')!.className).toContain('is-confirm_only');
    rerender({ policy: 'full' });
    expect(document.querySelector('.k-hud-policy')!.className).toContain('is-full');
    expect(screen.getByRole('button', { name: '记忆：自动' })).toBeTruthy();
    rerender({ policy: 'isolated' });
    expect(document.querySelector('.k-hud-policy')!.className).toContain('is-isolated');
  });
});

describe('GalgameStage · no chrome glyphs', () => {
  it('2. stage text has no emoji / arrow / triangle / sparkle glyphs', async () => {
    useStore.setState({ media: { 'cg-1': { status: 'failed' } } as never });
    stage({ items: [turnWithQuestion(FIVE, { multi: true, max: 2 })] });
    await act(async () => {});
    // Advance to page 2 (speech) to check Chinese translation stays visible and does not collapse on click.
    tapBodyHalf('right');
    const zh = screen.getByText('可以再陪我一会儿吗？', { selector: '.gg-zh' });
    const body = screen.getByTestId('gg-box-body');
    vi.spyOn(body, 'getBoundingClientRect').mockReturnValue({ left: 0, right: 340, width: 340, top: 0, bottom: 160, height: 160, x: 0, y: 0, toJSON: () => {} } as DOMRect);
    fireEvent.click(zh, { clientX: 60, clientY: 60 });
    expect(document.querySelector('.gg-zh.is-collapsed')).toBeNull();
    expect(screen.getByText('可以再陪我一会儿吗？', { selector: '.gg-zh' })).toBeTruthy();
    openChoicesByPaging(2);
    const glyphs = /[\p{Extended_Pictographic}←▾▴▸✦]/u;
    expect(stageEl().textContent).not.toMatch(glyphs);
  });

  it('2b. clicking .gg-zh turns pages and HTML <ruby> in seg.ruby renders furigana in both Speech and Recap', () => {
    stage({
      items: [
        assistant('a-ruby', [
          narration('傍晚的风从山坡吹过。'),
          narration('远处传来柔和的晚钟声。'),
          {
            type: 'bilingual',
            ja: 'ちょっと、山の上は寒い',
            ja_plain: 'ちょっと、山の上は寒い',
            ruby: 'ちょっと、<ruby>山<rt>やま</rt></ruby>の<ruby>上<rt>うえ</rt></ruby>は<ruby>寒<rt>さむ</rt></ruby>い',
            ruby_parts: [{ base: 'ちょっと、山の上は寒い' }],
            zh: '喂，山上有点冷呢。',
          },
          question(['继续', '回去']),
        ]),
      ],
    });
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('1/3');
    // Speech page has real <ruby>/<rt> from seg.ruby even when ruby_parts lacked rt, and clicking .gg-zh bubbles to turn pages.
    tapBodyHalf('right');
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('2/3');
    tapBodyHalf('right');
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('3/3');
    const speechRts = [...document.querySelectorAll('.gg-page.is-active .gg-speech rt')].map((n) => n.textContent);
    expect(speechRts).toEqual(['やま', 'うえ', 'さむ']);
    const zh = document.querySelector<HTMLElement>('.gg-page.is-active .gg-zh')!;
    const body = screen.getByTestId('gg-box-body');
    vi.spyOn(body, 'getBoundingClientRect').mockReturnValue({ left: 0, right: 300, width: 300, top: 0, bottom: 160, height: 160, x: 0, y: 0, toJSON: () => {} });
    fireEvent.click(zh, { clientX: 60 });
    expect(document.querySelector('.gg-zh.is-collapsed')).toBeNull();
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('2/3');
    // Flip to last page and forward once more to open choices; Choice Recap preserves furigana.
    openChoicesByPaging(2);
    expect(box().getAttribute('data-view')).toBe('choices');
    const recapRts = [...document.querySelectorAll('.gg-recap-ja rt')].map((n) => n.textContent);
    expect(recapRts).toEqual(['やま', 'うえ', 'さむ']);
  });
});

describe('GalgameStage · flip dock', () => {
  it('3. five choices: no reply button; minimal 1/2 badge + side hints; last page forward tap opens choices; back → story', () => {
    stage();
    expect(box().getAttribute('data-view')).toBe('story');
    expect(box().classList.contains('has-q')).toBe(true);
    expect(document.querySelector('.gg-cta')).toBeNull();
    expect(document.querySelector('[data-testid="gg-pager"]')).toBeNull();
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('1/2');
    expect(screen.queryByTestId('gg-page-hint-prev')).toBeNull();
    expect(screen.getByTestId('gg-page-hint-next').classList.contains('is-to-choices')).toBe(false);
    // Both faces stay mounted (CSS decides visibility).
    expect(document.getElementById('gg-face')).toBeTruthy();
    expect(document.querySelectorAll('.gg-face .gg-choice')).toHaveLength(5);
    // Flip to last page -> both < and > (styled as .is-to-choices) appear.
    tapBodyHalf('right');
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('2/2');
    expect(screen.getByTestId('gg-page-hint-prev')).toBeTruthy();
    expect(screen.getByTestId('gg-page-hint-next').classList.contains('is-to-choices')).toBe(true);
    // Tapping right on the last page pops open choices.
    tapBodyHalf('right');
    expect(box().getAttribute('data-view')).toBe('choices');
    fireEvent.click(screen.getByRole('button', { name: '返回台词' }));
    expect(box().getAttribute('data-view')).toBe('story');
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('2/2');
  });

  it('4a. recap = the current turn’s last bilingual line (JP + ZH), never an older turn; tap → story', () => {
    const older = assistant('m0', [line('昔のセリフ', '旧台词')]);
    stage({ items: [older, { key: 'u0', kind: 'user', ts: 1, text: '嗯' }, turnWithQuestion()] });
    expect(screen.queryByTestId('gg-recap')).toBeNull(); // only mounted in the choices view
    openChoicesByPaging(2);
    const recap = screen.getByTestId('gg-recap');
    expect(recap.querySelector('.gg-recap-ja')?.textContent).toBe('もう少しだけ、一緒にいてもいい？');
    expect(recap.querySelector('.gg-recap-zh')?.textContent).toBe('可以再陪我一会儿吗？');
    expect(recap.textContent).not.toContain('旧台词');
    expect(recap.tagName).toBe('DIV');
    // Recap is the first item of the scrolling list, above the rows.
    expect(recap.parentElement?.classList.contains('gg-choices')).toBe(true);
    expect(recap.parentElement?.firstElementChild).toBe(recap);
    fireEvent.click(recap);
    expect(box().getAttribute('data-view')).toBe('story');
  });

  it('4b. narration-only turn: recap falls back to the prompt, else the last narration paragraph', () => {
    const { rerender } = stage({
      items: [assistant('n1', [narration('第一段。\n\n她看着你，等你回答。'), question(['A', 'B'], { prompt: '要怎么回应她？' })])],
    });
    openChoicesByPaging(1);
    expect(screen.getByTestId('gg-recap').textContent).toBe('要怎么回应她？');
    rerender({ items: [assistant('n2', [narration('第一段。\n\n她看着你，等你回答。'), question(['A', 'B'])])] });
    openChoicesByPaging(1);
    expect(screen.getByTestId('gg-recap').textContent).toBe('她看着你，等你回答。');
  });

  it('5. question-only turn: choices face only, no back / recap / pager, stale older story hidden', () => {
    const older = assistant('m1', [narration('很久以前的旧故事。'), line('古い台詞', '旧的台词')]);
    const qOnly = assistant('m2', [question(['海', '山'], { prompt: '去哪里？', question_message_id: 'q2' })]);
    stage({ items: [older, qOnly] });
    expect(openQuestion([older, qOnly])?.itemKey).toBe('m2');
    const b = box();
    expect(b.getAttribute('data-view')).toBe('choices');
    expect(b.classList.contains('is-q-only')).toBe(true);
    expect(screen.queryByRole('button', { name: '返回台词' })).toBeNull();
    expect(screen.queryByTestId('gg-recap')).toBeNull();
    expect(document.querySelector('.gg-cta')).toBeNull();
    expect(stageEl().textContent).not.toContain('很久以前的旧故事');
    expect(stageEl().textContent).not.toContain('旧的台词');
    expect(screen.getByRole('button', { name: /海/ })).toBeTruthy();
    // Escape never "returns to story" on a question-only turn.
    key('Escape');
    expect(box().getAttribute('data-view')).toBe('choices');
  });

  it('6. staged selection survives story/choices flip; Composer chip removal un-presses', () => {
    const items = [turnWithQuestion()];
    render(
      <>
        <GalgameStage items={items} preview={null} stateFiles={{}} ctx={makeCtx({ modeId: 'galgame' })} policy="confirm_only" onPolicyChange={vi.fn()} onExit={vi.fn()} />
        <Composer sessionId="s1" modeId="galgame" roleName="美绪" />
      </>,
    );
    openChoicesByPaging(2);
    const s = within(stageEl());
    fireEvent.click(s.getByRole('button', { name: '回家' }));
    // The face never auto-closes after a pick.
    expect(box().getAttribute('data-view')).toBe('choices');
    expect(document.querySelector('.gg-face-status')?.textContent).toBe('已选 1/1');
    fireEvent.click(screen.getByRole('button', { name: '返回台词' }));
    expect(box().getAttribute('data-view')).toBe('story');
    openChoicesByPaging(1);
    expect(s.getByRole('button', { name: '回家' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: '移除选项 回家' }));
    expect(s.getByRole('button', { name: '回家' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('7. exactly one plain choice: inline row appears only on the last page and stages the pick', () => {
    stage({ items: [turnWithQuestion(['好的'])] });
    expect(document.querySelector('.gg-cta')).toBeNull();
    expect(document.getElementById('gg-face')).toBeNull();
    expect(box().classList.contains('has-q')).toBe(false);
    // Page 1/2 hides the single inline choice until the user reaches the last page.
    expect(document.querySelector('.gg-choices.is-inline')).toBeNull();
    tapBodyHalf('right');
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('2/2');
    const inline = document.querySelector('.gg-choices.is-inline')!;
    expect(inline).toBeTruthy();
    fireEvent.click(within(inline as HTMLElement).getByRole('button', { name: '好的' }));
    expect(useStore.getState().ui.composerPick).toMatchObject({ questionMessageId: 'q-m2', items: [{ value: '好的' }] });
  });

  it('8. view resets to story when the question id changes and when it is answered', () => {
    const { rerender } = stage();
    openChoicesByPaging(2);
    expect(box().getAttribute('data-view')).toBe('choices');
    rerender({ items: [turnWithQuestion(['甲', '乙'], {}, 'm3')] });
    expect(box().getAttribute('data-view')).toBe('story');
    openChoicesByPaging(2);
    expect(box().getAttribute('data-view')).toBe('choices');
    rerender({ items: [{ ...turnWithQuestion(['甲', '乙'], {}, 'm3'), picked: ['甲'] }] });
    expect(box().getAttribute('data-view')).toBe('story');
    expect(document.getElementById('gg-face')).toBeNull();
  });

  it('9. subtitles and group labels render; group exclusivity and max still hold; multi rows use the square indicator', () => {
    stage({
      items: [
        turnWithQuestion(['a1', 'a2', 'b1', 'c1'], {
          multi: true,
          max: 2,
          prompt: '怎么做？',
          choice_items: [
            { value: 'a1', name: '牵手', group: '动作', subtitle: '轻轻地' },
            { value: 'a2', name: '递饮料', group: '动作' },
            { value: 'b1', name: '微笑', group: '表情' },
            { value: 'c1', name: '看夕阳' },
          ],
        }),
      ],
    });
    const face = document.getElementById('gg-face')!;
    expect(Array.from(face.querySelectorAll('.gg-choice-group')).map((g) => g.textContent)).toEqual(['动作', '表情']);
    expect(face.querySelector('.gg-choice-sub')?.textContent).toBe('轻轻地');
    expect(face.querySelector('.gg-choices')!.classList.contains('is-multi')).toBe(true);
    expect(face.querySelector('.gg-face-title')?.textContent).toBe('怎么做？');
    expect(face.querySelector('.gg-face-head')!.classList.contains('is-plain')).toBe(false);
    const f = within(face);
    fireEvent.click(f.getByRole('button', { name: /牵手/ }));
    fireEvent.click(f.getByRole('button', { name: /微笑/ }));
    fireEvent.click(f.getByRole('button', { name: /看夕阳/ })); // blocked at max = 2
    expect(f.getByRole('button', { name: /看夕阳/ }).getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(f.getByRole('button', { name: /递饮料/ })); // in-group swap
    expect(f.getByRole('button', { name: /牵手/ }).getAttribute('aria-pressed')).toBe('false');
    expect(f.getByRole('button', { name: /递饮料/ }).getAttribute('aria-pressed')).toBe('true');
    expect(face.querySelector('.gg-face-status')?.textContent).toBe('已选 2/2');
  });

  it('9b. single-select without a prompt marks the face head plain', () => {
    stage();
    expect(document.querySelector('.gg-face-head')!.classList.contains('is-plain')).toBe(true);
    expect(document.querySelector('.gg-choices')!.classList.contains('is-single')).toBe(true);
  });
});

describe('GalgameStage · focus & Escape', () => {
  it('10. opening focuses the first row (or the selected row); back and Escape return focus to the story body', () => {
    stage();
    openChoicesByPaging(2);
    const rows = document.querySelectorAll<HTMLElement>('.gg-face .gg-choice');
    expect(document.activeElement).toBe(rows[0]);
    fireEvent.click(rows[2]);
    fireEvent.click(screen.getByRole('button', { name: '返回台词' }));
    expect(document.activeElement).toBe(screen.getByTestId('gg-box-body'));
    openChoicesByPaging(1);
    expect(document.activeElement).toBe(document.querySelectorAll('.gg-face .gg-choice')[2]);
    key('Escape');
    expect(box().getAttribute('data-view')).toBe('story');
    expect(document.activeElement).toBe(screen.getByTestId('gg-box-body'));
  });

  it('10b. an automatic reset never steals focus from the Composer textarea, but rescues focus that was inside the face', () => {
    const ctx = makeCtx({ modeId: 'galgame' });
    const base = { preview: null, stateFiles: {}, ctx, policy: 'confirm_only' as const, onPolicyChange: vi.fn(), onExit: vi.fn() };
    const view = (items: ChatItem[]) => (
      <>
        <GalgameStage items={items} {...base} />
        <textarea data-testid="ta" />
      </>
    );
    const r = render(view([turnWithQuestion()]));
    openChoicesByPaging(2);
    const ta = screen.getByTestId('ta');
    act(() => ta.focus());
    r.rerender(view([turnWithQuestion(['甲', '乙'], {}, 'm3')]));
    expect(box().getAttribute('data-view')).toBe('story');
    expect(document.activeElement).toBe(ta);
    // Focus inside the face → an automatic reset moves it to the story body.
    openChoicesByPaging(2);
    expect(document.getElementById('gg-face')!.contains(document.activeElement)).toBe(true);
    r.rerender(view([turnWithQuestion(['丙', '丁'], {}, 'm4')]));
    expect(box().getAttribute('data-view')).toBe('story');
    expect(document.activeElement).toBe(screen.getByTestId('gg-box-body'));
  });

  it('11. Escape order: pure-CG → reading mode → choices; ignored when defaultPrevented', () => {
    stage();
    openChoicesByPaging(2);
    fireEvent.click(document.querySelector('.gg-expand-btn')!);
    fireEvent.click(screen.getByRole('button', { name: '隐藏界面' }));
    expect(stageEl().classList.contains('is-ui-hidden')).toBe(true);
    expect(box().classList.contains('is-expanded')).toBe(true);
    // A handler that already consumed Escape wins.
    const ev = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    ev.preventDefault();
    act(() => {
      window.dispatchEvent(ev);
    });
    expect(stageEl().classList.contains('is-ui-hidden')).toBe(true);
    key('Escape');
    expect(stageEl().classList.contains('is-ui-hidden')).toBe(false);
    expect(box().classList.contains('is-expanded')).toBe(true);
    key('Escape');
    expect(box().classList.contains('is-expanded')).toBe(false);
    expect(box().getAttribute('data-view')).toBe('choices');
    key('Escape');
    expect(box().getAttribute('data-view')).toBe('story');
  });

  it('11b. Escape is left to an open policy popover or sheet', () => {
    stage();
    openChoicesByPaging(2);
    fireEvent.click(screen.getByRole('button', { name: '记忆：确认' }));
    expect(document.querySelector('.gg-stage .k-hud-policy-pop')).toBeTruthy();
    key('Escape');
    expect(box().getAttribute('data-view')).toBe('choices');
  });
  it('11c. Escape owned by the mobile drawer / a sheet / a modal never reaches the stage, even if the owner closes first', () => {
    stage();
    openChoicesByPaging(2);
    for (const cls of ['k-drawer-root is-open', 'k-sheet-root', 'k-modal-backdrop', 'k-imgview']) {
      const overlay = document.createElement('div');
      overlay.className = cls;
      document.body.appendChild(overlay);
      // The owner's window listener (registered first) removes itself synchronously, like a flushed close.
      const owner = (e: KeyboardEvent) => {
        if (e.key === 'Escape') overlay.remove();
      };
      window.addEventListener('keydown', owner);
      key('Escape');
      window.removeEventListener('keydown', owner);
      expect(document.body.contains(overlay)).toBe(false);
      expect(box().getAttribute('data-view')).toBe('choices');
    }
    key('Escape');
    expect(box().getAttribute('data-view')).toBe('story');
  });
});

describe('GalgameStage · pure-CG mode', () => {
  it('12. tap on the bare CG toggles is-ui-hidden; eye button aria-pressed; zoom opens the lightbox; a new turn restores', async () => {
    const { rerender } = stage();
    await act(async () => {});
    tapCg();
    expect(stageEl().classList.contains('is-ui-hidden')).toBe(true);
    const toggle = screen.getByRole('button', { name: '显示界面' });
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    const zoom = screen.getByRole('button', { name: '查看大图' });
    fireEvent.click(zoom);
    expect(useOverlays.getState().image?.url).toBe('https://media.test/cg-1');
    tapCg();
    expect(stageEl().classList.contains('is-ui-hidden')).toBe(false);
    expect(screen.queryByRole('button', { name: '查看大图' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '隐藏界面' }));
    expect(stageEl().classList.contains('is-ui-hidden')).toBe(true);
    rerender({ preview: preview('') });
    expect(stageEl().classList.contains('is-ui-hidden')).toBe(false);
  });

  it('12b. swipe-up on bare CG no longer exits (prevents accidental triggers); dragged pointer does not toggle', () => {
    vi.useFakeTimers();
    try {
      const { props } = stage();
      ptr(cgWrap(), 'pointerdown', 100, 400);
      act(() => {
        vi.advanceTimersByTime(900);
      });
      expect(stageEl().classList.contains('is-ui-hidden')).toBe(false);
      ptr(cgWrap(), 'pointerup', 100, 290);
      fireEvent.click(cgWrap());
      expect(props.onExit).not.toHaveBeenCalled();
      expect(stageEl().classList.contains('is-ui-hidden')).toBe(false);
      ptr(cgWrap(), 'pointerdown', 100, 400);
      ptr(cgWrap(), 'pointermove', 140, 400);
      ptr(cgWrap(), 'pointerup', 140, 400);
      fireEvent.click(cgWrap());
      expect(stageEl().classList.contains('is-ui-hidden')).toBe(false);
      // Pointers starting inside the dock never count as CG gestures.
      ptr(box(), 'pointerdown', 100, 500);
      ptr(box(), 'pointerup', 100, 300);
      expect(props.onExit).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('13a. dismiss first: with the policy popover open, a CG tap only closes it', () => {
    stage();
    fireEvent.click(screen.getByRole('button', { name: '记忆：确认' }));
    expect(document.querySelector('.gg-stage .k-hud-policy-pop')).toBeTruthy();
    tapCg();
    expect(document.querySelector('.gg-stage .k-hud-policy-pop')).toBeNull();
    expect(stageEl().classList.contains('is-ui-hidden')).toBe(false);
    tapCg();
    expect(stageEl().classList.contains('is-ui-hidden')).toBe(true);
  });

  it('13b. dismiss first: with a LexCard open, a CG tap closes it (and its reading mode) without hiding the chrome', () => {
    stage({ items: [assistant('x', [line('海へ行こう', '去海边吧')])] });
    const word = document.querySelector<HTMLElement>('.gg-line [role="button"]')!;
    fireEvent.click(word);
    expect(document.querySelector('.gg-lex')).toBeTruthy();
    expect(box().classList.contains('is-expanded')).toBe(true);
    tapCg();
    expect(document.querySelector('.gg-lex')).toBeNull();
    expect(stageEl().classList.contains('is-ui-hidden')).toBe(false);
    expect(box().classList.contains('is-expanded')).toBe(false);
  });
});

describe('GalgameStage · reading mode', () => {
  it('14. LexCard opens reading mode; closing it collapses; a manual toggle in between keeps the user choice', () => {
    stage({ items: [assistant('x', [line('海へ行こう', '去海边吧')])] });
    const word = () => document.querySelector<HTMLElement>('.gg-line [role="button"]')!;
    const expandBtn = () => document.querySelector<HTMLElement>('.gg-expand-btn')!;
    fireEvent.click(word());
    expect(box().classList.contains('is-expanded')).toBe(true);
    expect(expandBtn().getAttribute('aria-expanded')).toBe('true');
    expect(expandBtn().getAttribute('aria-label')).toBe('收起');
    fireEvent.click(word()); // same word again closes the LexCard
    expect(document.querySelector('.gg-lex')).toBeNull();
    expect(box().classList.contains('is-expanded')).toBe(false);
    // Manual toggle while the LexCard is open → stays as the user left it.
    fireEvent.click(word());
    fireEvent.click(expandBtn());
    fireEvent.click(expandBtn());
    expect(box().classList.contains('is-expanded')).toBe(true);
    fireEvent.click(word());
    expect(document.querySelector('.gg-lex')).toBeNull();
    expect(box().classList.contains('is-expanded')).toBe(true);
  });

  it('14b. reading mode already on before the LexCard stays on after it closes; the next turn collapses it', () => {
    const { rerender } = stage({ items: [assistant('x', [line('海へ行こう', '去海边吧')])] });
    fireEvent.click(document.querySelector('.gg-expand-btn')!);
    fireEvent.click(document.querySelector<HTMLElement>('.gg-line [role="button"]')!);
    fireEvent.click(document.querySelector<HTMLElement>('.gg-line [role="button"]')!);
    expect(box().classList.contains('is-expanded')).toBe(true);
    rerender({ preview: preview('') });
    expect(box().classList.contains('is-expanded')).toBe(false);
  });
});

describe('GalgameStage · portrait picker', () => {
  it('20. portraits live in the face and keep the back-to-story control in the face head', () => {
    stage({
      items: [
        turnWithQuestion(['a', 'b'], {
          choice_items: [
            { value: 'a', name: '甲', avatar: 'cand/a.webp' },
            { value: 'b', name: '乙', avatar: 'cand/b.webp' },
          ],
        }),
      ],
    });
    const b = box();
    expect(b.classList.contains('is-cpick')).toBe(true);
    expect(b.contains(screen.getByTestId('gg-cpick'))).toBe(true);
    const head = document.querySelector('.gg-face-head')!;
    expect(head.classList.contains('is-back-only')).toBe(true);
    expect(head.querySelector('.gg-face-title')).toBeNull();
    expect(within(head as HTMLElement).getByRole('button', { name: '返回台词' })).toBeTruthy();
    openChoicesByPaging(2);
    expect(b.getAttribute('data-view')).toBe('choices');
  });
});

describe('GalgameStage · memory proposals', () => {
  const prop = (id: string, session_id: string, status: MemoryProposal['status'] = 'pending'): MemoryProposal =>
    ({ proposal_id: id, session_id, ops: [{ file: 'profile.md', section: '', text: `事实 ${id}`, tags: [] }], status, expires_at: Date.now() / 1000 + 600 }) as MemoryProposal;

  it('15. pending proposals of this session → head button with count → portaled sheet with the cards', async () => {
    useStore.setState({ proposals: { p1: prop('p1', 's1'), p2: prop('p2', 'other'), p3: prop('p3', 's1', 'applied') } });
    stage();
    const btn = screen.getByRole('button', { name: '1 条记忆待确认' });
    expect(btn.closest('.gg-box-head')).toBeTruthy();
    expect(btn.querySelector('[data-ui-icon="brain"]')).toBeTruthy();
    expect(btn.querySelector('.gg-mem-count')?.textContent).toBe('1');
    fireEvent.click(btn);
    const sheet = document.body.querySelector('.k-sheet-root')!;
    expect(sheet).toBeTruthy();
    expect(stageEl().contains(sheet)).toBe(false);
    expect(sheet.textContent).toContain('事实 p1');
    expect(sheet.textContent).not.toContain('事实 p2');
    expect(sheet.textContent).not.toContain('事实 p3');
    // Resolving the last pending proposal closes the sheet and removes the button.
    await act(async () => useStore.setState({ proposals: { p1: prop('p1', 's1', 'applied') } }));
    expect(screen.queryByRole('button', { name: /条记忆待确认/ })).toBeNull();
  });

  it('15b. no button without pending proposals; on a question-only turn it sits in the face head', () => {
    stage();
    expect(document.querySelector('.gg-mem-btn')).toBeNull();
    cleanupStage();
    useStore.setState({ proposals: { p1: prop('p1', 's1') } });
    stage({ items: [assistant('m2', [question(['海', '山'], { question_message_id: 'q2' })])] });
    expect(screen.getByRole('button', { name: '1 条记忆待确认' }).closest('.gg-face-head')).toBeTruthy();
  });
});

function cleanupStage() {
  document.body.replaceChildren();
}

describe('GalgameStage · screen-reader announcement', () => {
  afterEach(() => setUiLanguage('system'));

  it('16. gg-sr is always mounted and changes once per question id, never on unrelated re-renders', () => {
    const { rerender } = stage({ items: [assistant('n', [narration('只是旁白。')])] });
    const sr = screen.getByTestId('gg-sr');
    expect(sr.getAttribute('role')).toBe('status');
    expect(sr.textContent).toBe('');
    rerender({ items: [turnWithQuestion()] });
    expect(screen.getByTestId('gg-sr').textContent).toBe('5 个选项可选');
    // Unrelated re-renders (even a locale switch) do not re-announce.
    act(() => setUiLanguage('en'));
    rerender({ stateFiles: {}, policy: 'full' });
    expect(screen.getByTestId('gg-sr').textContent).toBe('5 个选项可选');
    rerender({ items: [turnWithQuestion(['A', 'B', 'C'], {}, 'm7')] });
    expect(screen.getByTestId('gg-sr').textContent).toBe('3 choices available');
    rerender({ items: [{ ...turnWithQuestion(['A', 'B', 'C'], {}, 'm7'), picked: ['A'] }] });
    expect(screen.getByTestId('gg-sr').textContent).toBe('');
  });
});

describe('GalgameStage · dock scroll rules', () => {
  const metrics = { scrollHeight: 1000, clientHeight: 200 };
  const tops = new WeakMap<Element, number>();
  const isBody = (el: Element) => el.classList?.contains('gg-box-body');
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get() { return isBody(this) ? metrics.scrollHeight : 0; } });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get() { return isBody(this) ? metrics.clientHeight : 0; } });
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
      configurable: true,
      get() {
        return tops.get(this) ?? 0;
      },
      set(v: number) {
        tops.set(this, Math.max(0, Math.min(v, isBody(this) ? metrics.scrollHeight - metrics.clientHeight : v)));
      },
    });
  });
  afterEach(() => {
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollHeight;
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientHeight;
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollTop;
  });
  const body = () => screen.getByTestId('gg-box-body');
  const userScroll = (top: number) => {
    body().scrollTop = top;
    fireEvent.scroll(body());
  };

  it('17a. stream updates pin to the end while following; a user scroll away stops it; back at the end resumes', () => {
    const items = [assistant('m1', [narration('上一轮。')])];
    const { rerender } = stage({ items, preview: preview('第一段') });
    expect(body().scrollTop).toBe(800);
    userScroll(300);
    rerender({ preview: preview('第一段\n\n第二段') });
    expect(body().scrollTop).toBe(300);
    userScroll(790); // within 24px of the end
    rerender({ preview: preview('第一段\n\n第二段\n\n第三段') });
    expect(body().scrollTop).toBe(800);
  });

  it('17b. settle after streaming resets scrollTop to 0 and keeps user page', () => {
    const items = [assistant('m1', [narration('上一轮。')])];
    const { rerender } = stage({ items, preview: preview('海风') });
    expect(body().scrollTop).toBe(800);
    metrics.scrollHeight = 1400;
    rerender({ items: [...items, { key: 'u', kind: 'user', ts: 2, text: '嗯' }, turnWithQuestion()], preview: null });
    expect(body().scrollTop).toBe(0);
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('1/2');
    metrics.scrollHeight = 1000;
  });

  it('17c. a turn that was not streamed (or when switching turns) starts at Page 1 and scrollTop 0', () => {
    const { rerender } = stage({ items: [turnWithQuestion()] });
    expect(body().scrollTop).toBe(0);
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('1/2');
    tapBodyHalf('right');
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('2/2');
    rerender({ preview: preview('新的一段') });
    expect(body().scrollTop).toBe(800);
    userScroll(100);
    rerender({ items: [turnWithQuestion(FIVE, {}, 'm9')], preview: null });
    expect(body().scrollTop).toBe(0);
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('1/2');
  });

  it('17d. edge fades follow the scroll position: bottom fade + chevron when more is below, top fade only once scrolled', () => {
    stage({ items: [turnWithQuestion()] });
    expect(body().classList.contains('has-more')).toBe(true);
    expect(body().classList.contains('has-top')).toBe(false); // scrollTop 0 never fades (furigana stays crisp)
    expect(document.querySelector('.gg-more')!.classList.contains('is-on')).toBe(true);
    userScroll(400);
    expect(body().classList.contains('has-top')).toBe(true);
    expect(body().classList.contains('has-more')).toBe(true);
    userScroll(800);
    expect(body().classList.contains('has-more')).toBe(false);
    expect(body().classList.contains('has-top')).toBe(true);
    userScroll(0);
    expect(body().classList.contains('has-top')).toBe(false);
  });

  it('17e. tap right half advances page (and opens choices from last page), tap left half goes back; drags, buttons, and LexCard dismiss do not flip page', () => {
    stage({ items: [turnWithQuestion()] });
    const b = body();
    vi.spyOn(b, 'getBoundingClientRect').mockReturnValue({ left: 0, right: 340, top: 0, bottom: 130, width: 340, height: 130, x: 0, y: 0, toJSON() {} } as DOMRect);
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('1/2');
    // Left tap on page 1 stays at page 1.
    fireEvent.click(b, { clientX: 60, clientY: 60 });
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('1/2');
    // Dragging >10px on body suppresses page turn.
    ptr(b, 'pointerdown', 280, 60);
    ptr(b, 'pointermove', 250, 60);
    ptr(b, 'pointerup', 250, 60);
    fireEvent.click(b, { clientX: 250, clientY: 60 });
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('1/2');
    // Tap right half advances to page 2 (speech).
    ptr(b, 'pointerdown', 260, 60);
    ptr(b, 'pointerup', 260, 60);
    fireEvent.click(b, { clientX: 260, clientY: 60 });
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('2/2');
    // Opening and dismissing LexCard via body tap dismisses the card without flipping page back.
    const word = document.querySelector<HTMLElement>('.gg-line [role="button"]')!;
    fireEvent.click(word);
    expect(document.querySelector('.gg-lex')).toBeTruthy();
    fireEvent.click(b, { clientX: 60, clientY: 60 });
    expect(document.querySelector('.gg-lex')).toBeNull();
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('2/2');
    // Tap left half returns to page 1.
    fireEvent.click(b, { clientX: 60, clientY: 60 });
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('1/2');
    // Advance to last page and tap right once more -> opens choices.
    fireEvent.click(b, { clientX: 260, clientY: 60 });
    fireEvent.click(b, { clientX: 260, clientY: 60 });
    expect(box().getAttribute('data-view')).toBe('choices');
  });

  it('17f. ArrowLeft / ArrowRight flip pages (and open choices on last page) while ignoring text inputs', () => {
    const r = stage({ items: [turnWithQuestion()] });
    const ta = document.createElement('textarea');
    r.container.appendChild(ta);
    act(() => ta.focus());
    key('ArrowRight');
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('1/2');
    act(() => ta.blur());
    key('ArrowRight');
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('2/2');
    key('ArrowLeft');
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('1/2');
    key('ArrowRight');
    key('ArrowRight');
    expect(box().getAttribute('data-view')).toBe('choices');
  });

  it('17g. nameplate tracks the active page speaker and manual expand shows full-scene without pager', () => {
    const multiSpeaker = assistant('ms', [
      narration('旁白开场。'),
      line('おはよう', '早上好', { speaker: '美绪' }),
      line('こんにちは', '你好', { speaker: '凛' }),
    ]);
    const { container } = stage({ items: [multiSpeaker], personaName: '美绪' });
    expect(container.querySelector('.gg-nameplate')?.textContent).toBe('美绪');
    tapBodyHalf('right');
    tapBodyHalf('right');
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('3/3');
    expect(container.querySelector('.gg-nameplate')?.textContent).toBe('凛');
    // Manual expand opens full-scene and hides page indicator; collapse restores paged mode on page 3.
    fireEvent.click(screen.getByRole('button', { name: '展开' }));
    expect(box().classList.contains('is-full-scene')).toBe(true);
    expect(screen.queryByTestId('gg-page-indicator')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '收起' }));
    expect(box().classList.contains('is-full-scene')).toBe(false);
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('3/3');
  });
});

describe('GalgameStage · pick-shift freeze', () => {
  type ROEntry = { cb: ResizeObserverCallback; targets: Element[] };
  let observers: ROEntry[] = [];
  const RealRO = globalThis.ResizeObserver;
  let boxTop = 300;
  let stageH = 640;
  beforeEach(() => {
    observers = [];
    boxTop = 300;
    stageH = 640;
    class FakeRO {
      entry: ROEntry;
      constructor(cb: ResizeObserverCallback) {
        this.entry = { cb, targets: [] };
        observers.push(this.entry);
      }
      observe(el: Element) {
        this.entry.targets.push(el);
      }
      unobserve() {}
      disconnect() {
        this.entry.targets = [];
      }
    }
    globalThis.ResizeObserver = FakeRO as unknown as typeof ResizeObserver;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('gg-box')) return { top: boxTop, bottom: 600, left: 0, right: 390, width: 390, height: 300, x: 0, y: boxTop, toJSON() {} } as DOMRect;
      if (this.classList.contains('gg-stage')) return { top: 0, bottom: stageH, left: 0, right: 390, width: 390, height: stageH, x: 0, y: 0, toJSON() {} } as DOMRect;
      if (this.classList.contains('gg-box-body')) return { top: 0, bottom: 160, left: 0, right: 340, width: 340, height: 160, x: 0, y: 0, toJSON() {} } as DOMRect;
      return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} } as DOMRect;
    });
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get() { return this.classList?.contains('gg-box') ? 335 : this.classList?.contains('gg-body-wrap') ? 120 : 0; } });
  });
  afterEach(() => {
    globalThis.ResizeObserver = RealRO;
    vi.restoreAllMocks();
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetHeight;
  });
  const fireStageResize = () => {
    const st = stageEl();
    for (const o of observers) if (o.targets.includes(st)) act(() => o.cb([], {} as ResizeObserver));
  };

  it('18a. the first pick freezes rows in place when the dock moves up; clearing the pick unfreezes', () => {
    stage({ items: [turnWithQuestion(FIVE, { multi: true })] });
    openChoicesByPaging(2);
    const row = document.querySelectorAll<HTMLElement>('.gg-face .gg-choice')[0]!;
    // The face records the dock top (300) in the capture phase; the pick bar then shrinks the stage during the
    // commit, so the bottom-anchored dock's top lands 34px higher.
    row.addEventListener(
      'click',
      () => {
        boxTop = 266;
        stageH = 559;
      },
      { once: true },
    );
    fireEvent.click(row);
    expect(box().style.maxHeight).toBe(`${335 - 34}px`);
    expect(box().style.transition).toBe('none'); // the lock never animates (S1 with motion on)
    expect(screen.getByTestId('gg-body-wrap').style.flex).toBe('0 0 120px');
    // A click that does not change the pick never re-freezes from a stale record.
    boxTop = 266;
    fireEvent.click(row);
    act(() => actions.setUi({ composerPick: null }));
    expect(box().style.maxHeight).toBe('');
    // The resize of the stage caused by the pick commit itself is ignored.
    stageH = 640;
    boxTop = 300;
    const row2 = document.querySelectorAll<HTMLElement>('.gg-face .gg-choice')[1]!;
    row2.addEventListener(
      'click',
      () => {
        boxTop = 266;
        stageH = 559;
      },
      { once: true },
    );
    fireEvent.click(row2);
    expect(box().style.maxHeight).toBe(`${335 - 34}px`);
    fireStageResize();
    expect(box().style.maxHeight).toBe(`${335 - 34}px`);
    // Clearing the pick unfreezes.
    act(() => actions.setUi({ composerPick: null }));
    expect(box().style.maxHeight).toBe('');
    expect(box().style.transition).toBe('');
    expect(screen.getByTestId('gg-body-wrap').style.flex).toBe('');
  });

  it('18d. unrelated re-renders do not re-create scroll observers or listeners', () => {
    const { rerender } = stage({ items: [turnWithQuestion()] });
    const body = screen.getByTestId('gg-box-body');
    const add = vi.spyOn(body, 'addEventListener');
    const bodyObservers = () => observers.filter((o) => o.targets.includes(body)).length;
    const count = observers.length;
    expect(bodyObservers()).toBe(2); // dock scroll (rule 4) + edge fades
    rerender({ policy: 'full' });
    act(() => useStore.setState({ proposals: {} }));
    act(() => actions.setUi({ composerPick: null }));
    expect(observers.length).toBe(count);
    expect(bodyObservers()).toBe(2);
    expect(add.mock.calls.filter(([t]) => t === 'scroll')).toHaveLength(0);
    // A new turn re-observes the new children.
    rerender({ items: [turnWithQuestion(FIVE, {}, 'm8')] });
    expect(observers.length).toBeGreaterThan(count);
    expect(bodyObservers()).toBe(2);
  });

  it('18b. N3: any other stage resize (keyboard, rotation) clears the freeze; so do view changes and reading mode', () => {
    stage({ items: [turnWithQuestion(FIVE, { multi: true })] });
    openChoicesByPaging(2);
    const freezeOnce = () => {
      const row = document.querySelectorAll<HTMLElement>('.gg-face .gg-choice:not(.is-on)')[0]!;
      boxTop = 300;
      row.addEventListener(
        'click',
        () => {
          boxTop = 266;
        },
        { once: true },
      );
      fireEvent.click(row);
      expect(box().style.maxHeight).toBe(`${335 - 34}px`);
    };
    freezeOnce();
    stageH = 338; // keyboard opened
    fireStageResize();
    expect(box().style.maxHeight).toBe('');
    stageH = 640;
    freezeOnce();
    fireEvent.click(screen.getByRole('button', { name: '返回台词' }));
    expect(box().style.maxHeight).toBe('');
    openChoicesByPaging(1);
    freezeOnce();
    fireEvent.click(document.querySelector('.gg-expand-btn')!);
    expect(box().style.maxHeight).toBe('');
  });

  it('18c. when the dock moves down instead (a chip was removed), inline styles are cleared', () => {
    stage({ items: [turnWithQuestion(FIVE, { multi: true })] });
    openChoicesByPaging(2);
    const rows = () => document.querySelectorAll<HTMLElement>('.gg-face .gg-choice');
    rows()[0].addEventListener('click', () => (boxTop = 266), { once: true });
    fireEvent.click(rows()[0]);
    expect(box().style.maxHeight).toBe(`${335 - 34}px`);
    boxTop = 266;
    rows()[1].addEventListener('click', () => (boxTop = 290), { once: true });
    fireEvent.click(rows()[1]);
    expect(box().style.maxHeight).toBe('');
  });
});

describe('GalgameStage · CSS contract', () => {
  const root = resolve(__dirname, '../..');
  const css = readFileSync(resolve(root, 'src/features/modes/modes.css'), 'utf8');
  const start = css.indexOf('/* ============================ Galgame stage');
  const end = css.indexOf('/* ============================ Wiki Peek Sheet');
  const gg = css.slice(start, end);

  it('19. no safe-area duplication, no viewport units, no 420px floor; one nowrap HUD row; fixed-height paged box & container queries', () => {
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(gg).not.toMatch(/--safe-t|--safe-b/);
    expect(gg).not.toMatch(/\d(?:\.\d+)?d?vh\b/);
    expect(gg).not.toContain('min-height: 420px');
    expect(gg).not.toMatch(/@media \((?:max|min)-width/);
    expect(gg).not.toMatch(/:has\(/);
    expect(gg).toMatch(/\.gg-top \{[^}]*flex-wrap: nowrap;/);
    expect(gg).toContain('container: gg / size;');
    expect(gg).toContain('@container gg (min-width: 760px)');
    expect(gg).toContain('@container gg (min-width: 520px)');
    // Choices never stay permanently visible below/beside story even on wide or tall screens.
    expect(gg).not.toContain('@container gg (min-height: 860px)');
    expect(gg).not.toContain('.gg-box.has-q:not(.is-q-only) > .gg-face');
    expect(gg).toContain('height: var(--gg-body-h);');
    expect(gg).toContain('.gg-body-wrap {');
    expect(gg).toContain('.gg-box.is-auto-height > .gg-body-wrap {');
    expect(gg).toContain('.gg-page.is-active, .gg-box.is-full-scene .gg-page { display: flex; }');
    expect(gg).toContain('.gg-page-hint {');
    expect(gg).toContain('.gg-page-num {');
    expect(gg).toMatch(/\.gg-sticker \.k-media\.is-sticker,\s*\.gg-sticker \.k-media\.is-sticker img \{[^}]*max-width:\s*128px;[^}]*max-height:\s*128px;/);
    expect(gg).not.toContain('.gg-pager');
    expect(gg).not.toContain('.gg-cta');
    expect(gg).toContain('.gg-page-hint.is-next.is-to-choices');
    expect(gg).not.toContain('.gg-page-hint.is-to-choices');
    // Per-choice blur is gone (rows carry no backdrop-filter of their own).
    expect(gg).not.toMatch(/\.gg-choice \{[^}]*backdrop-filter/);
    // Policy overrides are stage-scoped (0,4,0) and hud.css is not touched by the stage.
    expect(gg).toContain('.gg-stage .k-hud-policy.is-glass.is-full .k-hud-policy-icon { color: var(--ok); }');
    expect(gg).toContain('.gg-stage .k-hud-policy.is-glass.is-isolated .k-hud-policy-icon { color: var(--ink-2); }');
    // Top fade only on .has-top (never at scrollTop 0); combined with the bottom fade when both apply.
    expect(gg).toMatch(/\.gg-box-body\.has-top \{[^}]*mask-image: linear-gradient\(180deg, transparent 0, #000 12px\);/);
    expect(gg).toMatch(/\.gg-box-body\.has-top\.has-more \{[^}]*transparent 0, #000 12px, #000 calc\(100% - 26px\), transparent\)/);
    // Popover segments never wrap on a 36px icon-only badge.
    expect(gg).toMatch(/\.gg-stage \.k-hud-policy-pop \{[^}]*width: max-content;/);
    expect(gg).toContain('.gg-stage .k-hud-policy-pop .k-seg-item { white-space: nowrap; }');
    // Choices face is shown exclusively when flipped to data-view="choices".
    expect(gg).toContain(".gg-box[data-view='choices'] > .gg-face { display: flex; }");
    expect(gg).not.toContain('.gg-face-head.is-back-only');
    // Landscape / square CGs are contained over an ambient backdrop rather than side-cropped on portrait screens.
    expect(gg).toMatch(/\.gg-cg\.is-landscape,\s*\.gg-cg\.is-square \{[\s\S]*object-fit:\s*contain;/);
    expect(gg).toContain('.gg-cg-ambient.is-visible { display: block; }');
    expect(gg).toContain('.gg-stage.is-ui-hidden .gg-cg-wrap { --gg-cg-top: 0px; --gg-cg-bottom: 0px; }');
    expect(gg).toContain('.gg-stage.is-ui-hidden .gg-cg-wrap { touch-action: none; }');
    expect(gg).toContain('.gg-cg-viewport {');
    expect(gg).toContain('.gg-cg-reset {');
    expect(gg).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*\.gg-cg\.is-landscape\.is-top/);
    expect(gg).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*\.gg-cg-viewport\.is-animating/);
  });

  it('19b. tokens.css applies the dark token block to .k-scope-dark', () => {
    const tokens = readFileSync(resolve(root, '../../packages/ui/src/tokens.css'), 'utf8');
    expect(tokens).toMatch(/:root\[data-theme='dark'\],\s*\.k-scope-dark \{/);
  });
});

describe('GalgameStage · CG orientation framing', () => {
  function setImgSize(img: HTMLImageElement, w: number, h: number, complete = true) {
    Object.defineProperty(img, 'naturalWidth', { configurable: true, value: w });
    Object.defineProperty(img, 'naturalHeight', { configurable: true, value: h });
    Object.defineProperty(img, 'complete', { configurable: true, value: complete });
  }

  function mockReducedMotion(matches: boolean) {
    return vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)' ? matches : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('21. classifyCgOrientation classifies landscape, portrait, square, and invalid dimensions', () => {
    expect(classifyCgOrientation(1600, 900)).toBe('landscape');
    expect(classifyCgOrientation(900, 1600)).toBe('portrait');
    expect(classifyCgOrientation(1024, 1024)).toBe('square');
    expect(classifyCgOrientation(0, 0)).toBeNull();
    expect(classifyCgOrientation(-1, 100)).toBeNull();
    expect(classifyCgOrientation(Number.NaN, 100)).toBeNull();
  });

  it('22a. landscape CG sets .is-landscape, data-orient="landscape", and reveals blurred ambient backdrop', async () => {
    stage({ items: [assistant('cg-land-1', [{ type: 'file', placeholder_id: 'cg-land-a', mime: 'image/webp' } as Segment])] });
    await act(async () => {});
    const img = screen.getByTestId('gg-cg') as HTMLImageElement;
    setImgSize(img, 1600, 900);
    fireEvent.load(img);
    expect(img.classList.contains('is-landscape')).toBe(true);
    expect(img.classList.contains('is-square')).toBe(false);
    expect(img.getAttribute('data-orient')).toBe('landscape');
    expect(screen.getByTestId('gg-cg-ambient').classList.contains('is-visible')).toBe(true);
  });

  it('22b. square CG sets .is-square, data-orient="square", and reveals ambient backdrop', async () => {
    stage({ items: [assistant('cg-sq-1', [{ type: 'file', placeholder_id: 'cg-sq-a', mime: 'image/webp' } as Segment])] });
    await act(async () => {});
    const img = screen.getByTestId('gg-cg') as HTMLImageElement;
    setImgSize(img, 1024, 1024);
    fireEvent.load(img);
    expect(img.classList.contains('is-square')).toBe(true);
    expect(img.classList.contains('is-landscape')).toBe(false);
    expect(img.getAttribute('data-orient')).toBe('square');
    expect(screen.getByTestId('gg-cg-ambient').classList.contains('is-visible')).toBe(true);
  });

  it('22c. portrait CG sets data-orient="portrait", stays full-bleed without framed classes, and hides ambient', async () => {
    stage({ items: [assistant('cg-port-1', [{ type: 'file', placeholder_id: 'cg-port-a', mime: 'image/webp' } as Segment])] });
    await act(async () => {});
    const img = screen.getByTestId('gg-cg') as HTMLImageElement;
    setImgSize(img, 900, 1600);
    fireEvent.load(img);
    expect(img.getAttribute('data-orient')).toBe('portrait');
    expect(img.classList.contains('is-landscape')).toBe(false);
    expect(img.classList.contains('is-square')).toBe(false);
    expect(screen.getByTestId('gg-cg-ambient').classList.contains('is-visible')).toBe(false);
  });

  it('22d. portrait → landscape marks leaving portrait .is-leaving and prunes on gg-xfade; reduced motion swaps immediately', async () => {
    mockReducedMotion(false);
    const first = assistant('p1', [{ type: 'file', placeholder_id: 'cg-p1', mime: 'image/webp' } as Segment]);
    const second = assistant('l1', [{ type: 'file', placeholder_id: 'cg-l1', mime: 'image/webp' } as Segment]);
    const { rerender } = stage({ items: [first] });
    await act(async () => {});
    const portImg = screen.getByTestId('gg-cg') as HTMLImageElement;
    setImgSize(portImg, 900, 1600);
    fireEvent.load(portImg);

    rerender({ items: [first, second] });
    await act(async () => {});
    const imgs = screen.getAllByTestId('gg-cg') as HTMLImageElement[];
    expect(imgs).toHaveLength(2);
    setImgSize(imgs[1]!, 1600, 900);
    fireEvent.load(imgs[1]!);

    const updated = screen.getAllByTestId('gg-cg') as HTMLImageElement[];
    expect(updated[0]!.classList.contains('is-leaving')).toBe(true);
    expect(updated[1]!.classList.contains('is-landscape')).toBe(true);
    expect(updated[1]!.classList.contains('is-top')).toBe(true);
    expect(screen.getByTestId('gg-cg-ambient').classList.contains('is-visible')).toBe(true);

    const ev = new Event('animationend', { bubbles: true });
    Object.assign(ev, { animationName: 'gg-xfade' });
    fireEvent(updated[1]!, ev);
    expect(screen.getAllByTestId('gg-cg')).toHaveLength(1);
    expect(screen.getByTestId('gg-cg').getAttribute('data-orient')).toBe('landscape');

    // Reduced motion swaps immediately without keeping a leaving portrait layer.
    cleanupStage();
    mockReducedMotion(true);
    const pRed = assistant('pr', [{ type: 'file', placeholder_id: 'cg-pr', mime: 'image/webp' } as Segment]);
    const lRed = assistant('lr', [{ type: 'file', placeholder_id: 'cg-lr', mime: 'image/webp' } as Segment]);
    const r2 = stage({ items: [pRed] });
    await act(async () => {});
    const imgPr = screen.getByTestId('gg-cg') as HTMLImageElement;
    setImgSize(imgPr, 900, 1600);
    fireEvent.load(imgPr);

    r2.rerender({ items: [pRed, lRed] });
    await act(async () => {});
    const onlyImg = screen.getAllByTestId('gg-cg') as HTMLImageElement[];
    expect(onlyImg).toHaveLength(1);
    setImgSize(onlyImg[0]!, 1600, 900);
    fireEvent.load(onlyImg[0]!);
    expect(onlyImg[0]!.classList.contains('is-landscape')).toBe(true);
    expect(onlyImg[0]!.classList.contains('is-leaving')).toBe(false);
  });

  it('22e. landscape → portrait keeps ambient during crossfade and clears it when pruned by safety timer', async () => {
    vi.useFakeTimers();
    mockReducedMotion(false);
    const first = assistant('l2', [{ type: 'file', placeholder_id: 'cg-l2', mime: 'image/webp' } as Segment]);
    const second = assistant('p2', [{ type: 'file', placeholder_id: 'cg-p2', mime: 'image/webp' } as Segment]);
    const { rerender } = stage({ items: [first] });
    await act(async () => {});
    const landImg = screen.getByTestId('gg-cg') as HTMLImageElement;
    setImgSize(landImg, 1600, 900);
    fireEvent.load(landImg);
    expect(screen.getByTestId('gg-cg-ambient').classList.contains('is-visible')).toBe(true);

    rerender({ items: [first, second] });
    await act(async () => {});
    const imgs = screen.getAllByTestId('gg-cg') as HTMLImageElement[];
    expect(imgs).toHaveLength(2);
    setImgSize(imgs[1]!, 900, 1600);
    fireEvent.load(imgs[1]!);
    // Still crossfading with the leaving landscape layer, so ambient stays visible.
    expect(screen.getByTestId('gg-cg-ambient').classList.contains('is-visible')).toBe(true);

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getAllByTestId('gg-cg')).toHaveLength(1);
    expect(screen.getByTestId('gg-cg').getAttribute('data-orient')).toBe('portrait');
    expect(screen.getByTestId('gg-cg-ambient').classList.contains('is-visible')).toBe(false);
  });

  it('22f. remounting with a previously seen landscape URL applies .is-landscape synchronously from cache', async () => {
    const turn = assistant('cache-1', [{ type: 'file', placeholder_id: 'cg-cached-wide', mime: 'image/webp' } as Segment]);
    const r1 = stage({ items: [turn] });
    await act(async () => {});
    const img1 = screen.getByTestId('gg-cg') as HTMLImageElement;
    setImgSize(img1, 1600, 900);
    fireEvent.load(img1);
    r1.unmount();

    stage({ items: [turn] });
    await act(async () => {});
    const img2 = screen.getByTestId('gg-cg') as HTMLImageElement;
    expect(img2.classList.contains('is-landscape')).toBe(true);
    expect(img2.getAttribute('data-orient')).toBe('landscape');
    expect(screen.getByTestId('gg-cg-ambient').classList.contains('is-visible')).toBe(true);
  });
});

describe('GalgameStage · pure-CG zoom & pan gestures', () => {
  const parseTranslate = (transform: string) => {
    const m = /translate3d\(([-\d.]+)px,\s*([-\d.]+)px/.exec(transform);
    return { tx: Number(m?.[1] ?? 0), ty: Number(m?.[2] ?? 0) };
  };

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('23a. pinch zooms in Pure-CG, pans with one finger, blocks accidental exit while zoomed, resets via pill or Escape', async () => {
    stage();
    await act(async () => {});
    tapCg();
    expect(stageEl().classList.contains('is-ui-hidden')).toBe(true);

    const wrap = cgWrap();
    expect(wrap.hasAttribute('data-drawer-no-swipe')).toBe(true);
    vi.spyOn(wrap, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 400,
      bottom: 800,
      width: 400,
      height: 800,
      x: 0,
      y: 0,
      toJSON() {},
    } as DOMRect);

    const viewport = screen.getByTestId('gg-cg-viewport');
    expect(viewport.getAttribute('data-scale')).toBe('1.00');

    // Two-finger pinch 100px -> 250px (2.5x zoom)
    fireEvent.touchStart(wrap, {
      touches: [
        { clientX: 150, clientY: 400 },
        { clientX: 250, clientY: 400 },
      ],
    });
    fireEvent.touchMove(wrap, {
      touches: [
        { clientX: 75, clientY: 400 },
        { clientX: 325, clientY: 400 },
      ],
    });
    fireEvent.touchEnd(wrap, { touches: [], changedTouches: [{ clientX: 325, clientY: 400 }] });

    expect(viewport.getAttribute('data-scale')).toBe('2.50');
    expect(viewport.classList.contains('is-zoomed')).toBe(true);
    expect(screen.getByTestId('gg-cg-reset').textContent).toBe('250% · 重置');
    expect(stageEl().classList.contains('is-ui-hidden')).toBe(true);

    // Single-finger drag pans while zoomed without leaving Pure-CG
    const beforePan = parseTranslate(viewport.style.transform);
    fireEvent.touchStart(wrap, { touches: [{ clientX: 200, clientY: 400 }] });
    fireEvent.touchMove(wrap, { touches: [{ clientX: 260, clientY: 430 }] });
    fireEvent.touchEnd(wrap, { touches: [], changedTouches: [{ clientX: 260, clientY: 430 }] });
    const afterPan = parseTranslate(viewport.style.transform);
    expect(afterPan.tx - beforePan.tx).toBeCloseTo(60, 1);
    expect(afterPan.ty - beforePan.ty).toBeCloseTo(30, 1);
    expect(stageEl().classList.contains('is-ui-hidden')).toBe(true);

    // Clicking CG while zoomed does NOT exit Pure-CG
    fireEvent.click(wrap);
    expect(stageEl().classList.contains('is-ui-hidden')).toBe(true);

    // First Escape resets zoom to 1x; second Escape exits Pure-CG
    key('Escape');
    expect(viewport.getAttribute('data-scale')).toBe('1.00');
    expect(screen.queryByTestId('gg-cg-reset')).toBeNull();
    expect(stageEl().classList.contains('is-ui-hidden')).toBe(true);

    // Zoom again and reset via the reset pill
    fireEvent.wheel(wrap, { deltaY: -120, clientX: 200, clientY: 400 });
    expect(Number(viewport.getAttribute('data-scale'))).toBeGreaterThan(1.1);
    fireEvent.click(screen.getByTestId('gg-cg-reset'));
    expect(viewport.getAttribute('data-scale')).toBe('1.00');
    expect(stageEl().classList.contains('is-ui-hidden')).toBe(true);

    key('Escape');
    expect(stageEl().classList.contains('is-ui-hidden')).toBe(false);
  });

  it('23b. pinching directly on the CG while UI is visible enters Pure-CG, zooms, and prevents default browser zoom', async () => {
    stage();
    await act(async () => {});
    expect(stageEl().classList.contains('is-ui-hidden')).toBe(false);
    const wrap = cgWrap();
    const viewport = screen.getByTestId('gg-cg-viewport');

    fireEvent.touchStart(wrap, {
      touches: [
        { clientX: 150, clientY: 300 },
        { clientX: 250, clientY: 300 },
      ],
    });
    expect(stageEl().classList.contains('is-ui-hidden')).toBe(true);

    const moveEv = new Event('touchmove', { bubbles: true, cancelable: true });
    Object.defineProperty(moveEv, 'touches', {
      value: [
        { clientX: 100, clientY: 300 },
        { clientX: 300, clientY: 300 },
      ],
    });
    act(() => {
      wrap.dispatchEvent(moveEv);
    });
    expect(moveEv.defaultPrevented).toBe(true);

    fireEvent.touchMove(wrap, {
      touches: [
        { clientX: 100, clientY: 300 },
        { clientX: 300, clientY: 300 },
      ],
    });
    fireEvent.touchEnd(wrap, { touches: [], changedTouches: [{ clientX: 300, clientY: 300 }] });
    expect(viewport.getAttribute('data-scale')).toBe('2.00');
    expect(stageEl().classList.contains('is-ui-hidden')).toBe(true);
  });

  it('23c. touch double-tap toggles 1x <-> 2.5x in Pure-CG, single touch tap exits after delay, and eye button / CG swap resets zoom', async () => {
    vi.useFakeTimers();
    const first = assistant('z1', [{ type: 'file', placeholder_id: 'cg-z1', mime: 'image/webp' } as Segment]);
    const second = assistant('z2', [{ type: 'file', placeholder_id: 'cg-z2', mime: 'image/webp' } as Segment]);
    const { rerender } = stage({ items: [first] });
    await act(async () => {});
    tapCg();
    expect(stageEl().classList.contains('is-ui-hidden')).toBe(true);

    const wrap = cgWrap();
    const viewport = screen.getByTestId('gg-cg-viewport');

    // Touch double-tap zooms to 2.5x without exiting Pure-CG
    fireEvent.touchStart(wrap, { touches: [{ clientX: 200, clientY: 350 }] });
    fireEvent.touchEnd(wrap, { touches: [], changedTouches: [{ clientX: 200, clientY: 350 }] });
    act(() => vi.advanceTimersByTime(100));
    fireEvent.touchStart(wrap, { touches: [{ clientX: 202, clientY: 352 }] });
    fireEvent.touchEnd(wrap, { touches: [], changedTouches: [{ clientX: 202, clientY: 352 }] });
    act(() => vi.advanceTimersByTime(400));

    expect(viewport.getAttribute('data-scale')).toBe('2.50');
    expect(stageEl().classList.contains('is-ui-hidden')).toBe(true);

    // Touch double-tap again resets to 1x
    fireEvent.touchStart(wrap, { touches: [{ clientX: 200, clientY: 350 }] });
    fireEvent.touchEnd(wrap, { touches: [], changedTouches: [{ clientX: 200, clientY: 350 }] });
    act(() => vi.advanceTimersByTime(80));
    fireEvent.touchStart(wrap, { touches: [{ clientX: 200, clientY: 350 }] });
    fireEvent.touchEnd(wrap, { touches: [], changedTouches: [{ clientX: 200, clientY: 350 }] });
    expect(viewport.getAttribute('data-scale')).toBe('1.00');
    expect(stageEl().classList.contains('is-ui-hidden')).toBe(true);

    // Single touch tap at 1x exits Pure-CG after double-tap delay
    act(() => vi.advanceTimersByTime(350));
    fireEvent.touchStart(wrap, { touches: [{ clientX: 200, clientY: 350 }] });
    fireEvent.touchEnd(wrap, { touches: [], changedTouches: [{ clientX: 200, clientY: 350 }] });
    expect(stageEl().classList.contains('is-ui-hidden')).toBe(true);
    act(() => vi.advanceTimersByTime(300));
    expect(stageEl().classList.contains('is-ui-hidden')).toBe(false);

    // Re-enter Pure-CG, zoom with trackpad pinch wheel (ctrlKey), then verify CG swap resets scale
    act(() => vi.advanceTimersByTime(500));
    tapCg();
    expect(stageEl().classList.contains('is-ui-hidden')).toBe(true);
    fireEvent.wheel(wrap, { deltaY: -80, ctrlKey: true, clientX: 200, clientY: 400 });
    expect(Number(viewport.getAttribute('data-scale'))).toBeGreaterThan(1.2);
    rerender({ items: [first, second] });
    await act(async () => {});
    expect(screen.getByTestId('gg-cg-viewport').getAttribute('data-scale')).toBe('1.00');

    // Eye button resets zoom when restoring UI
    fireEvent.wheel(wrap, { deltaY: -120, clientX: 200, clientY: 400 });
    expect(Number(screen.getByTestId('gg-cg-viewport').getAttribute('data-scale'))).toBeGreaterThan(1.1);
    fireEvent.click(screen.getByRole('button', { name: '显示界面' }));
    expect(stageEl().classList.contains('is-ui-hidden')).toBe(false);
    expect(screen.getByTestId('gg-cg-viewport').getAttribute('data-scale')).toBe('1.00');
  });

  it('23d. landscape CG on portrait screen clamps vertical pan tightly while allowing full horizontal pan', async () => {
    stage({ items: [assistant('land-zoom', [{ type: 'file', placeholder_id: 'cg-land-z', mime: 'image/webp' } as Segment])] });
    await act(async () => {});
    const img = screen.getByTestId('gg-cg') as HTMLImageElement;
    Object.defineProperty(img, 'naturalWidth', { configurable: true, value: 1600 });
    Object.defineProperty(img, 'naturalHeight', { configurable: true, value: 900 });
    Object.defineProperty(img, 'complete', { configurable: true, value: true });
    fireEvent.load(img);
    expect(img.classList.contains('is-landscape')).toBe(true);

    tapCg();
    const wrap = cgWrap();
    vi.spyOn(wrap, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 390,
      bottom: 844,
      width: 390,
      height: 844,
      x: 0,
      y: 0,
      toJSON() {},
    } as DOMRect);

    // Pinch to 2.5x at center (195, 422)
    fireEvent.touchStart(wrap, {
      touches: [
        { clientX: 145, clientY: 422 },
        { clientX: 245, clientY: 422 },
      ],
    });
    fireEvent.touchMove(wrap, {
      touches: [
        { clientX: 70, clientY: 422 },
        { clientX: 320, clientY: 422 },
      ],
    });
    fireEvent.touchEnd(wrap, { touches: [], changedTouches: [{ clientX: 320, clientY: 422 }] });

    // Drag far diagonally (+400, +400): paintedW*2.5 = 975 -> maxX = 316.5; paintedH*2.5 = 548.4 < 844 -> maxY = 24
    fireEvent.touchStart(wrap, { touches: [{ clientX: 100, clientY: 100 }] });
    fireEvent.touchMove(wrap, { touches: [{ clientX: 500, clientY: 500 }] });
    fireEvent.touchEnd(wrap, { touches: [], changedTouches: [{ clientX: 500, clientY: 500 }] });

    const { tx, ty } = parseTranslate(screen.getByTestId('gg-cg-viewport').style.transform);
    expect(tx).toBeGreaterThan(250);
    expect(tx).toBeLessThanOrEqual(317);
    expect(ty).toBeLessThanOrEqual(25);
  });
});

describe('GalgameStage · v0.1.57 auto-height, hints & immediate streaming pagination', () => {
  it('24. settings.galgameAutoHeight toggles .is-auto-height and reads wrap maxHeight so page splitting does not oscillate', () => {
    act(() => actions.setSettings({ galgameAutoHeight: false }));
    stage({ items: [assistant('a-auto', [narration('第一句。\n\n第二句。'), line('おはよう', '早上好')])] });
    expect(box().classList.contains('is-auto-height')).toBe(false);

    const wrap = screen.getByTestId('gg-body-wrap');
    const body = screen.getByTestId('gg-box-body');
    // The budget reads the border box (offset*), which a scrollbar never narrows; client* mirrors a 4px scrollbar.
    Object.defineProperty(body, 'offsetWidth', { configurable: true, value: 340 });
    Object.defineProperty(body, 'offsetHeight', { configurable: true, value: 64 });
    Object.defineProperty(body, 'clientWidth', { configurable: true, value: 336 });
    Object.defineProperty(body, 'clientHeight', { configurable: true, value: 64 });
    wrap.style.maxHeight = '178px';

    act(() => actions.setSettings({ galgameAutoHeight: true }));
    expect(box().classList.contains('is-auto-height')).toBe(true);
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('1/2');
    // Flipping to page 2 preserves the deterministic 2-page split (does not collapse/re-split).
    tapBodyHalf('right', body);
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('2/2');

    act(() => actions.setSettings({ galgameAutoHeight: false }));
    expect(box().classList.contains('is-auto-height')).toBe(false);
  });

  it('25. side < > hints, minimal n/N indicator, and 1-page turn opening choices on forward tap / ArrowRight', () => {
    // 1-page turn with choices: hides n/N and <, shows > (.is-to-choices), tap/ArrowRight opens choices.
    const { rerender } = stage({ items: [assistant('one', [narration('就这一句话。'), question(['选一', '选二'])])] });
    expect(screen.queryByTestId('gg-page-indicator')).toBeNull();
    expect(screen.queryByTestId('gg-page-hint-prev')).toBeNull();
    const nextHint = screen.getByTestId('gg-page-hint-next');
    expect(nextHint.classList.contains('is-to-choices')).toBe(true);
    key('ArrowRight');
    expect(box().getAttribute('data-view')).toBe('choices');
    key('Escape');
    expect(box().getAttribute('data-view')).toBe('story');

    // 3-page turn without question: Page 1 (>), Page 2 (< >), Page 3 (< only).
    rerender({
      items: [assistant('three', [narration('第一页。'), line('おはよう', '早上好'), line('またね', '再见')])],
    });
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('1/3');
    expect(screen.queryByTestId('gg-page-hint-prev')).toBeNull();
    expect(screen.getByTestId('gg-page-hint-next').classList.contains('is-to-choices')).toBe(false);
    tapBodyHalf('right');
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('2/3');
    expect(screen.getByTestId('gg-page-hint-prev')).toBeTruthy();
    expect(screen.getByTestId('gg-page-hint-next')).toBeTruthy();
    tapBodyHalf('right');
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('3/3');
    expect(screen.getByTestId('gg-page-hint-prev')).toBeTruthy();
    expect(screen.queryByTestId('gg-page-hint-next')).toBeNull();
  });

  it('26. streaming immediately enters paginated mode, allows paging mid-stream, updates nameplate, and preserves page on settle', () => {
    const streamRaw =
      '傍晚的风轻轻吹过站台。\n\n' +
      '```bilingual\nspeaker: 凛\nruby: 「<ruby>今日<rt>きょう</rt></ruby>は<ruby>海<rt>う';
    const { rerender } = stage({
      items: [assistant('prev-turn', [narration('上一轮内容。')])],
      preview: preview(streamRaw),
      personaName: '美绪',
    });
    // Immediately paginated into 2 pages while still streaming (no waiting for message.final).
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('1/2');
    expect(screen.queryByTestId('gg-page-hint-prev')).toBeNull();
    expect(screen.getByTestId('gg-page-hint-next')).toBeTruthy();
    expect(document.querySelector('.gg-nameplate')?.textContent).toBe('美绪');

    // User flips to page 2 mid-stream; nameplate updates to Rin and partial <ruby> is sanitized.
    tapBodyHalf('right');
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('2/2');
    expect(document.querySelector('.gg-nameplate')?.textContent).toBe('凛');
    expect(document.querySelector('.gg-line.is-typing')?.textContent).not.toContain('<ruby');

    // Bilingual closes and zh streams in: keeps page 2, renders completed furigana and zh.
    rerender({
      preview: preview(
        '傍晚的风轻轻吹过站台。\n\n```bilingual\nspeaker: 凛\nruby: <ruby>今日<rt>きょう</rt></ruby>は<ruby>海<rt>うみ</rt></ruby>\nzh: 今天去海边\n```\n',
      ),
    });
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('2/2');
    expect(screen.getByText('今天去海边')).toBeTruthy();

    // Streaming settles into message.final: user stays on page 2 seamlessly (no jump back to page 1!).
    const finalizedTurn = assistant('final-turn', [
      narration('傍晚的风轻轻吹过站台。'),
      line('今日は海', '今天去海边', {
        speaker: '凛',
        ruby: '<ruby>今日<rt>きょう</rt></ruby>は<ruby>海<rt>うみ</rt></ruby>',
      }),
    ]);
    rerender({ items: [assistant('prev-turn', [narration('上一轮内容。')]), finalizedTurn], preview: null });
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('2/2');
    expect(document.querySelector('.gg-nameplate')?.textContent).toBe('凛');

    // Starting the next turn resets cleanly to page 1.
    rerender({ preview: preview('新回合第一页。\n\n```bilingual\nja: 「またね」\n') });
    expect(screen.getByTestId('gg-page-indicator').textContent).toBe('1/2');
  });

  it('27. partial fence opener with no rendered blocks yet falls back to typing indicator during stream', () => {
    stage({
      items: [assistant('prev-turn', [narration('上一轮。')])],
      preview: preview('```bilingual\nspeaker: 美绪\n'),
      personaName: '美绪',
    });
    expect(screen.getByTestId('gg-typing')).toBeTruthy();
    expect(screen.queryByTestId('gg-page-indicator')).toBeNull();
  });

  it('28a. blurs previous-turn CG across sending/waiting/streaming/pending until the new CG resolves', async () => {
    let resolveDeferred: ((u: string | null) => void) | null = null;
    const resolveMedia = vi.fn((r: { placeholder_id?: string; ref?: string }) => {
      if (r.placeholder_id === 'cg-2') {
        return new Promise<string | null>((res) => {
          resolveDeferred = res;
        });
      }
      return Promise.resolve(`https://media.test/${r.placeholder_id ?? r.ref ?? 'x'}`);
    });
    const ctx = makeCtx({ modeId: 'galgame', resolveMedia });
    const cg1Turn = assistant('t1', [{ type: 'file', placeholder_id: 'cg-1', mime: 'image/webp' } as Segment, narration('第一轮剧情。')]);
    const r = stage({ items: [cg1Turn], ctx });

    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId('gg-cg').classList.contains('is-stale')).toBe(false);
    expect(screen.getByTestId('gg-cg').getAttribute('data-stale')).toBeNull();

    // User sends next turn: optimistic sending user turn immediately blurs previous CG.
    r.rerender({
      items: [cg1Turn, { key: 'u2', kind: 'user', message_id: 'u2', ts: 2, text: '走吧', status: 'sending' }],
    });
    expect(screen.getByTestId('gg-cg').classList.contains('is-stale')).toBe(true);
    expect(screen.getByTestId('gg-cg').getAttribute('data-stale')).toBe('true');

    // Waiting and streaming states keep the previous CG blurred.
    r.rerender({
      items: [cg1Turn, { key: 'u2', kind: 'user', message_id: 'u2', ts: 2, text: '走吧', status: 'sent' }],
      preview: preview(''),
    });
    expect(screen.getByTestId('gg-cg').getAttribute('data-stale')).toBe('true');
    r.rerender({ preview: preview('第二轮正在流式输出。') });
    expect(screen.getByTestId('gg-cg').getAttribute('data-stale')).toBe('true');

    // Turn settles while the new CG placeholder (`cg-2`) is still pending: stays blurred.
    act(() => {
      useStore.setState({ media: { 'cg-2': { status: 'pending', kind: 'image' } } });
    });
    const cg2PendingTurn = assistant('t2', [{ type: 'file', placeholder_id: 'cg-2', mime: 'image/webp' } as Segment, narration('第二轮剧情。')]);
    r.rerender({ items: [cg1Turn, cg2PendingTurn], preview: null });
    expect(screen.getByTestId('gg-cg').getAttribute('data-stale')).toBe('true');

    // `cg-2` becomes ready; while resolveMedia is still in flight, previous CG stays blurred (no sharp flash).
    act(() => {
      useStore.setState({ media: { 'cg-2': { status: 'ready', kind: 'image', url: '' } } });
    });
    expect(screen.getByTestId('gg-cg').getAttribute('data-stale')).toBe('true');

    // Resolve the new CG URL: new top layer enters sharp while leaving old layer stays blurred during crossfade.
    await act(async () => {
      resolveDeferred?.('https://media.test/cg-2');
      await Promise.resolve();
    });
    const layers = screen.getAllByTestId('gg-cg');
    expect(layers).toHaveLength(2);
    expect(layers[0]!.getAttribute('src')).toBe('https://media.test/cg-1');
    expect(layers[0]!.getAttribute('data-stale')).toBe('true');
    expect(layers[1]!.getAttribute('src')).toBe('https://media.test/cg-2');
    expect(layers[1]!.classList.contains('is-stale')).toBe(false);
    expect(layers[1]!.getAttribute('data-stale')).toBeNull();
  });

  it('28b. unblurs cleanly when a turn settles without generating a new CG or when new CG fails', async () => {
    const cg1Turn = assistant('t1', [{ type: 'file', placeholder_id: 'cg-1', mime: 'image/webp' } as Segment, narration('第一轮剧情。')]);
    const r = stage({ items: [cg1Turn] });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId('gg-cg').getAttribute('data-stale')).toBeNull();

    // Next turn starts streaming -> blurs previous CG.
    r.rerender({ preview: preview('下一轮只聊了几句，没有换背景。') });
    expect(screen.getByTestId('gg-cg').getAttribute('data-stale')).toBe('true');

    // Turn settles with no new CG segment -> smoothly unblurs.
    r.rerender({
      items: [cg1Turn, assistant('t2', [narration('下一轮只聊了几句，没有换背景。')])],
      preview: null,
    });
    expect(screen.getByTestId('gg-cg').classList.contains('is-stale')).toBe(false);
    expect(screen.getByTestId('gg-cg').getAttribute('data-stale')).toBeNull();

    // Next turn has a pending CG that later fails -> stays blurred while pending, unblurs on failure.
    act(() => {
      useStore.setState({ media: { 'cg-fail': { status: 'pending', kind: 'image' } } });
    });
    r.rerender({
      items: [cg1Turn, assistant('t3', [{ type: 'file', placeholder_id: 'cg-fail', mime: 'image/webp' } as Segment, narration('配图生成中。')])],
    });
    expect(screen.getByTestId('gg-cg').getAttribute('data-stale')).toBe('true');

    act(() => {
      useStore.setState({ media: { 'cg-fail': { status: 'failed', kind: 'image', reason: 'error' } } });
    });
    expect(screen.getByTestId('gg-cg').classList.contains('is-stale')).toBe(false);
    expect(screen.getByTestId('gg-cg').getAttribute('data-stale')).toBeNull();
  });

  it('28c. new CG arriving while stream preview is still finishing stays sharp for the rest of that turn', async () => {
    const cg1Turn = assistant('t1', [{ type: 'file', placeholder_id: 'cg-1', mime: 'image/webp' } as Segment, narration('上一轮。')]);
    const r = stage({ items: [cg1Turn], preview: preview('旁白生成中…') });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId('gg-cg').getAttribute('data-stale')).toBe('true');

    // A ready CG for the active turn arrives while preview is still present: new CG must stay sharp.
    const cg2Turn = assistant('t2', [{ type: 'file', placeholder_id: 'cg-2', mime: 'image/webp' } as Segment, narration('新场景到了。')]);
    await act(async () => {
      r.rerender({ items: [cg1Turn, cg2Turn], preview: preview('补充台词…') });
      await Promise.resolve();
    });
    const layers = screen.getAllByTestId('gg-cg');
    expect(layers[layers.length - 1]!.getAttribute('src')).toBe('https://media.test/cg-2');
    expect(layers[layers.length - 1]!.getAttribute('data-stale')).toBeNull();
    expect(layers[layers.length - 1]!.classList.contains('is-stale')).toBe(false);
  });

  it('29. large wide (1280x1080) and tall (430x960) stages stay on story view until advancing from the last page', () => {
    for (const [w, h] of [
      [1280, 1080],
      [430, 960],
    ] as const) {
      cleanupStage();
      stage({ items: [turnWithQuestion()] });
      const st = stageEl();
      Object.defineProperty(st, 'clientWidth', { configurable: true, value: w });
      Object.defineProperty(st, 'clientHeight', { configurable: true, value: h });

      expect(box().getAttribute('data-view')).toBe('story');
      expect(screen.getByTestId('gg-page-indicator').textContent).toBe('1/2');
      expect(screen.getByTestId('gg-page-hint-next').classList.contains('is-to-choices')).toBe(false);

      // Page 1 -> Page 2 advances story without opening choices.
      tapBodyHalf('right');
      expect(box().getAttribute('data-view')).toBe('story');
      expect(screen.getByTestId('gg-page-indicator').textContent).toBe('2/2');
      expect(screen.getByTestId('gg-page-hint-next').classList.contains('is-to-choices')).toBe(true);

      // Last page right tap opens choices even on large/tall stages; back returns to last page.
      tapBodyHalf('right');
      expect(box().getAttribute('data-view')).toBe('choices');
      fireEvent.click(screen.getByRole('button', { name: '返回台词' }));
      expect(box().getAttribute('data-view')).toBe('story');
      expect(screen.getByTestId('gg-page-indicator').textContent).toBe('2/2');

      // Last page ArrowRight also opens choices on large/tall stages; Escape returns to story.
      key('ArrowRight');
      expect(box().getAttribute('data-view')).toBe('choices');
      key('Escape');
      expect(box().getAttribute('data-view')).toBe('story');
    }
  });
});
