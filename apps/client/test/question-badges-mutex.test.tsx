import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { Segment } from '@kesoku/protocol';
import { SegmentList, choiceBadgeToneClass, type SegmentEnv } from '../src/features/segments/SegmentRenderer';
import type { CardContext } from '../src/features/cards/types';
import { actions, useStore } from '../src/lib/store';

function ctx(overrides: Partial<CardContext> = {}): CardContext {
  return {
    sessionId: 's1',
    messageId: 'm1',
    modeId: 'trpg',
    sendText: vi.fn(),
    resolveMedia: vi.fn(async () => 'https://media.test/x'),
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

function env(overrides: Partial<SegmentEnv> = {}): SegmentEnv {
  return { ctx: ctx(), explain: vi.fn(async () => null), ...overrides };
}

const btn = (text: string) => screen.getByText(text).closest('button')!;
const isOn = (text: string) => btn(text).classList.contains('is-on');
const staged = () => useStore.getState().ui.composerPick?.items.map((x) => x.value) ?? [];

describe('QuestionPills option badges', () => {
  beforeEach(() => {
    actions.setUi({ composerPick: null });
  });

  it('maps whitelisted tones to kc-badge classes and falls back to accent for unknown / missing tones', () => {
    expect(choiceBadgeToneClass('accent')).toBe('kc-badge-accent');
    expect(choiceBadgeToneClass('warn')).toBe('kc-badge-warn');
    expect(choiceBadgeToneClass('danger')).toBe('kc-badge-danger-soft');
    expect(choiceBadgeToneClass('primary')).toBe('kc-badge-primary');
    expect(choiceBadgeToneClass('muted')).toBe('kc-badge-neutral');
    expect(choiceBadgeToneClass(' DANGER ')).toBe('kc-badge-danger-soft');
    expect(choiceBadgeToneClass('rainbow')).toBe('kc-badge-accent');
    expect(choiceBadgeToneClass(undefined)).toBe('kc-badge-accent');
    expect(choiceBadgeToneClass(42)).toBe('kc-badge-accent');
  });

  it('renders a compact badge pill in the title row for both single-line and subtitle options', () => {
    const segs: Segment[] = [
      {
        type: 'question',
        prompt: 'Next move',
        multi: false,
        choices: ['charge', 'hold', 'flee'],
        choice_items: [
          { value: 'charge', name: 'Charge', badge: 'Risky', badge_tone: 'danger' },
          { value: 'hold', name: 'Hold the line', subtitle: 'Brace for the AOE', badge: 'Recommended', badge_tone: 'primary' },
          { value: 'flee', name: 'Flee', badge: '   ' },
        ],
      },
    ];
    const { container } = render(<SegmentList segments={segs} env={env()} />);
    const badges = Array.from(container.querySelectorAll('[data-testid="k-choice-badge"]'));
    expect(badges.map((b) => b.textContent)).toEqual(['Risky', 'Recommended']);

    const charge = btn('Charge');
    const chargeBadge = charge.querySelector('.k-choice-badge')!;
    expect(chargeBadge.className).toContain('kc-badge');
    expect(chargeBadge.className).toContain('kc-badge-danger-soft');
    expect(chargeBadge.closest('.k-choice-title')?.classList.contains('has-badge')).toBe(true);
    expect(charge.classList.contains('has-sub')).toBe(false);

    const hold = btn('Hold the line');
    expect(hold.classList.contains('has-sub')).toBe(true);
    const holdBadge = hold.querySelector('.k-choice-badge')!;
    expect(holdBadge.className).toContain('kc-badge-primary');
    // Badge sits in the title row, not the subtitle row.
    expect(holdBadge.parentElement?.className).toContain('k-choice-title');
    expect(hold.querySelector('.k-choice-sub')?.textContent).toBe('Brace for the AOE');

    // Blank badge text renders no pill and keeps the plain single-line markup.
    expect(btn('Flee').querySelector('.k-choice-badge')).toBeNull();
    expect(btn('Flee').querySelector('.k-choice-title')).toBeNull();

    // Staging still uses the value + display label (badge text never leaks into the pick).
    fireEvent.click(charge);
    expect(useStore.getState().ui.composerPick?.items).toEqual([{ value: 'charge', label: 'Charge', key: '0' }]);
  });

  it('unknown badge tone renders with the accent fallback instead of breaking the question', () => {
    const segs: Segment[] = [
      { type: 'question', prompt: '', multi: false, choices: ['a'], choice_items: [{ value: 'a', badge: 'New', badge_tone: 'holographic' }] },
    ];
    const { container } = render(<SegmentList segments={segs} env={env()} />);
    expect(container.querySelector('.k-choice-badge')?.className).toContain('kc-badge-accent');
  });
});

describe('QuestionPills cross-group mutex', () => {
  beforeEach(() => {
    actions.setUi({ composerPick: null });
  });

  const segs: Segment[] = [
    {
      type: 'question',
      prompt: 'Plan the round',
      multi: true,
      choices: ['atk-a', 'atk-b', 'def-a', 'def-b', 'item'],
      choice_items: [
        { value: 'atk-a', name: 'Slash', group: 'Ally A', mutex_group: 'target-boss' },
        { value: 'atk-b', name: 'Shoot', group: 'Ally A' },
        { value: 'def-a', name: 'Guard boss lane', group: 'Ally B', mutex_group: 'target-boss' },
        { value: 'def-b', name: 'Heal', group: 'Ally B' },
        { value: 'item', name: 'Potion' },
      ],
    },
  ];

  it('picking an option deselects any other picked option sharing the same mutex_group across groups', () => {
    render(<SegmentList segments={segs} env={env()} />);
    fireEvent.click(btn('Slash'));
    fireEvent.click(btn('Potion'));
    expect(staged()).toEqual(['atk-a', 'item']);
    // Different group, same mutex_group → replaces Slash.
    fireEvent.click(btn('Guard boss lane'));
    expect(isOn('Slash')).toBe(false);
    expect(isOn('Guard boss lane')).toBe(true);
    expect(isOn('Potion')).toBe(true);
    expect(staged()).toEqual(['def-a', 'item']);
    // Same-group exclusivity still applies (Heal replaces Guard boss lane inside Ally B).
    fireEvent.click(btn('Heal'));
    expect(staged()).toEqual(['def-b', 'item']);
    // Slash is free again (its mutex rival is gone) and coexists with Heal.
    fireEvent.click(btn('Slash'));
    expect(staged()).toEqual(['atk-a', 'def-b', 'item']);
  });

  it('mutex replacement happens before the max check, so a full selection can still swap mutex rivals', () => {
    const capped: Segment[] = [{ ...(segs[0] as Extract<Segment, { type: 'question' }>), max: 2 }];
    render(<SegmentList segments={capped} env={env()} />);
    fireEvent.click(btn('Slash'));
    fireEvent.click(btn('Potion'));
    expect(staged()).toEqual(['atk-a', 'item']);
    // Full (2/2): an unrelated option is blocked…
    fireEvent.click(btn('Heal'));
    expect(isOn('Heal')).toBe(false);
    expect(staged()).toEqual(['atk-a', 'item']);
    // …but a mutex rival swaps in.
    fireEvent.click(btn('Guard boss lane'));
    expect(staged()).toEqual(['def-a', 'item']);
    expect(useStore.getState().ui.composerPick).toMatchObject({ multi: true, max: 2 });
  });

  it('blank / whitespace mutex_group values never link options', () => {
    const loose: Segment[] = [
      {
        type: 'question',
        prompt: '',
        multi: true,
        choices: ['x', 'y'],
        choice_items: [
          { value: 'x', mutex_group: '  ' },
          { value: 'y', mutex_group: '' },
        ],
      },
    ];
    render(<SegmentList segments={loose} env={env()} />);
    fireEvent.click(btn('x'));
    fireEvent.click(btn('y'));
    expect(staged()).toEqual(['x', 'y']);
  });

  it('single-select questions ignore mutex_group and keep plain single-pick behaviour', () => {
    const single: Segment[] = [{ ...(segs[0] as Extract<Segment, { type: 'question' }>), multi: false }];
    render(<SegmentList segments={single} env={env()} />);
    fireEvent.click(btn('Slash'));
    fireEvent.click(btn('Heal'));
    expect(staged()).toEqual(['def-b']);
  });
});
