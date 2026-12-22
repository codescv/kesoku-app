import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { setUiLanguage } from '@kesoku/ui';
import { db, kvGet, kvSet } from '../../src/lib/db';
import { kesoku } from '../../src/lib/client';
import { actions, useStore } from '../../src/lib/store';
import { Shell } from '../../src/app/Shell';
import { TopBar } from '../../src/app/TopBar';
import { SessionPanel } from '../../src/features/session/SessionPanel';
import { ToolsPanel } from '../../src/features/tools/ToolsPanel';
import { SettingsScreen } from '../../src/features/settings/SettingsScreen';
import { generateShareSummary } from '../../src/features/workout/format';
import { NumericPadSheet } from '../../src/features/workout/NumericPadSheet';
import { QuickAddSheet } from '../../src/features/workout/QuickAddSheet';
import { ThumbActionDock } from '../../src/features/workout/ThumbActionDock';
import { WorkoutPanel } from '../../src/features/workout/WorkoutPanel';
import { useWorkoutStore, waitForPendingPersists, workoutActions } from '../../src/features/workout/store';
import {
  isSessionArchived,
  type ExerciseEntry,
  type ExerciseTemplate,
  type MonthlyWorkoutLogFile,
  type SetEntry,
} from '../../src/features/workout/types';

beforeAll(() => setUiLanguage('zh-CN'));
afterAll(() => setUiLanguage('system'));

function makeEx(reps: number[], doneFlags?: boolean[], weightKg: number | null = 60, equipment: ExerciseEntry['equipment'] = 'barbell'): ExerciseEntry {
  return {
    id: 'ex_1',
    templateId: `${equipment}:卧推`,
    name: '卧推',
    equipment,
    weightBasis: equipment === 'dumbbell' ? 'per_hand' : 'total',
    sets: reps.map((r, i) => ({
      id: `s_${i + 1}`,
      weightKg,
      reps: r,
      done: doneFlags?.[i] ?? false,
    })),
  };
}

beforeEach(async () => {
  await waitForPendingPersists();
  await db.workout_docs.clear();
  await db.kv.clear();
  actions.reset();
  workoutActions.reset();
  vi.restoreAllMocks();
});

afterEach(() => {
  cleanup();
});

describe('<NumericPadSheet> 6-rule sequential reps pad & weight pad', () => {
  it('Flow D (10 8 6 4): quick chips auto-advance, trailing digit buffer commits on ✓ 完成4组 without ghost sets', () => {
    const committed: Array<{ sets: SetEntry[]; completeAll: boolean }> = [];
    const onClose = vi.fn();
    render(
      <NumericPadSheet
        open
        mode="reps-seq"
        exercise={makeEx([12, 12, 12, 12])}
        initialFocusIndex={0}
        onClose={onClose}
        onCommitWeight={() => {}}
        onCommitRepsSeq={(sets, completeAll) => committed.push({ sets, completeAll })}
      />,
    );

    fireEvent.click(screen.getByTestId('numpad-chip-10'));
    fireEvent.click(screen.getByTestId('numpad-chip-8'));
    fireEvent.click(screen.getByTestId('numpad-chip-6'));
    fireEvent.click(screen.getByTestId('numpad-key-4'));
    // Preview shows "4" in #4
    expect(screen.getByTestId('numpad-set-4').textContent).toContain('4');
    fireEvent.click(screen.getByTestId('numpad-complete-all'));

    expect(committed).toHaveLength(1);
    expect(committed[0]!.completeAll).toBe(true);
    expect(committed[0]!.sets.map((s) => s.reps)).toEqual([10, 8, 6, 4]);
    expect(onClose).toHaveBeenCalled();
  });

  it("Flow D' (8 5 5 6): stays on last set after chip commit (never auto-appends ghost 5th set)", () => {
    const committed: Array<{ sets: SetEntry[]; completeAll: boolean }> = [];
    render(
      <NumericPadSheet
        open
        mode="reps-seq"
        exercise={makeEx([12, 12, 12, 12])}
        initialFocusIndex={0}
        onClose={() => {}}
        onCommitWeight={() => {}}
        onCommitRepsSeq={(sets, completeAll) => committed.push({ sets, completeAll })}
      />,
    );

    fireEvent.click(screen.getByTestId('numpad-chip-8'));
    fireEvent.click(screen.getByTestId('numpad-key-5'));
    fireEvent.click(screen.getByTestId('numpad-next-set'));
    fireEvent.click(screen.getByTestId('numpad-key-5'));
    fireEvent.click(screen.getByTestId('numpad-next-set'));
    fireEvent.click(screen.getByTestId('numpad-chip-6'));
    // Must STILL have only 4 sets, no 5th ghost set
    expect(screen.queryByTestId('numpad-set-5')).toBeNull();
    fireEvent.click(screen.getByTestId('numpad-complete-all'));

    expect(committed[0]!.sets.map((s) => s.reps)).toEqual([8, 5, 5, 6]);
  });

  it('appends 1 provisional set ONLY when at last set with empty buffer, and drops unassigned provisional set on complete/apply', () => {
    const committed: Array<{ sets: SetEntry[]; completeAll: boolean }> = [];
    render(
      <NumericPadSheet
        open
        mode="reps-seq"
        exercise={makeEx([10, 10, 10])}
        initialFocusIndex={0}
        onClose={() => {}}
        onCommitWeight={() => {}}
        onCommitRepsSeq={(sets, completeAll) => committed.push({ sets, completeAll })}
      />,
    );

    // Move to last set (#3) and tap Next with empty buffer -> creates provisional #4
    fireEvent.click(screen.getByTestId('numpad-chip-10'));
    fireEvent.click(screen.getByTestId('numpad-chip-8'));
    fireEvent.click(screen.getByTestId('numpad-chip-6'));
    expect(screen.queryByTestId('numpad-set-4')).toBeNull();
    fireEvent.click(screen.getByTestId('numpad-next-set'));
    expect(screen.getByTestId('numpad-set-4')).toBeTruthy();

    // Without typing into #4, complete -> provisional #4 must be dropped (only 3 sets)
    fireEvent.click(screen.getByTestId('numpad-complete-all'));
    expect(committed[0]!.sets.map((s) => s.reps)).toEqual([10, 8, 6]);
  });

  it('Rule 4 应用剩余组 fill-forwards remaining undone sets without marking done; Rule 1 backspace never retreats into completed set', () => {
    const committed: Array<{ sets: SetEntry[]; completeAll: boolean }> = [];
    render(
      <NumericPadSheet
        open
        mode="reps-seq"
        exercise={makeEx([12, 12, 12, 12], [true, false, false, false])}
        initialFocusIndex={1}
        onClose={() => {}}
        onCommitWeight={() => {}}
        onCommitRepsSeq={(sets, completeAll) => committed.push({ sets, completeAll })}
      />,
    );

    // Set #1 is done/disabled; backspace on empty buffer at #2 must NOT retreat to #1
    expect((screen.getByTestId('numpad-set-1') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('numpad-backspace'));
    expect(screen.getByTestId('numpad-set-2').getAttribute('aria-current')).toBe('step');

    // Quick chip [8] on #2 commits 8 & advances to #3, then Apply Remaining fills #3 and #4 with 8 without marking done
    fireEvent.click(screen.getByTestId('numpad-chip-8'));
    fireEvent.click(screen.getByTestId('numpad-apply-remaining'));
    expect(committed[0]!.completeAll).toBe(false);
    expect(committed[0]!.sets.map((s) => s.reps)).toEqual([12, 8, 8, 8]);
  });

  it('Rule 6 weight mode supports 2 decimals and dumbbell per-hand/total toggle', () => {
    const onWeight = vi.fn();
    render(
      <NumericPadSheet
        open
        mode="weight"
        exercise={makeEx([10, 10], undefined, null, 'dumbbell')}
        initialFocusIndex={0}
        onClose={() => {}}
        onCommitWeight={onWeight}
        onCommitRepsSeq={() => {}}
      />,
    );

    fireEvent.click(screen.getByTestId('weight-basis-total'));
    fireEvent.click(screen.getByTestId('weight-key-1'));
    fireEvent.click(screen.getByTestId('weight-key-7'));
    fireEvent.click(screen.getByTestId('weight-key-dot'));
    fireEvent.click(screen.getByTestId('weight-key-5'));
    fireEvent.click(screen.getByTestId('numpad-weight-confirm'));
    expect(onWeight).toHaveBeenCalledWith(17.5, 'total');
  });
});

describe('<ThumbActionDock> states & 375px layout semantics', () => {
  const noop = () => {};

  it('shows batch CTA only in 0-done state and hides it in partial-done state', () => {
    const { rerender } = render(
      <ThumbActionDock
        exercise={makeEx([12, 12, 12, 12], [false, false, false, false], null)}
        focusedSetIndex={0}
        onAddExercise={noop}
        onAdjustWeight={noop}
        onOpenWeightPad={noop}
        onAdjustSetCount={noop}
        onAdjustReps={noop}
        onOpenRepsPad={noop}
        onCompleteSet={noop}
        onCompleteAll={noop}
        onCollapseDone={noop}
      />,
    );

    // 0-done: both batch CTA and single-set CTA present; weight minus disabled when null
    expect(screen.getByTestId('dock-complete-all')).toBeTruthy();
    expect(screen.getByTestId('dock-complete-set')).toBeTruthy();
    expect((screen.getByTestId('dock-weight-minus') as HTMLButtonElement).disabled).toBe(true);

    // >=1 done: batch CTA hidden, wide single-set CTA shown
    rerender(
      <ThumbActionDock
        exercise={makeEx([12, 12, 12, 12], [true, false, false, false], 20)}
        focusedSetIndex={1}
        onAddExercise={noop}
        onAdjustWeight={noop}
        onOpenWeightPad={noop}
        onAdjustSetCount={noop}
        onAdjustReps={noop}
        onOpenRepsPad={noop}
        onCompleteSet={noop}
        onCompleteAll={noop}
        onCollapseDone={noop}
      />,
    );
    expect(screen.queryByTestId('dock-complete-all')).toBeNull();
    expect(screen.getByTestId('dock-complete-set').className).toContain('is-wide');
  });
});

describe('Tools hub, SessionPanel foot, TopBar active indicator & return paths', () => {
  it('SessionPanel consolidates Notes/Files/Workout into Tools button with active green dot', () => {
    const { rerender } = render(<SessionPanel />);
    expect(screen.getByTestId('sidebar-memory-btn')).toBeTruthy();
    expect(screen.getByTestId('sidebar-tools-btn')).toBeTruthy();
    expect(screen.getByTestId('sidebar-studio-btn')).toBeTruthy();
    expect(screen.getByTestId('sidebar-settings-btn')).toBeTruthy();
    expect(screen.queryByTestId('sidebar-notes-btn')).toBeNull();
    expect(screen.queryByTestId('sidebar-files-btn')).toBeNull();
    expect(screen.queryByTestId('sidebar-tools-active-dot')).toBeNull();

    workoutActions.startBlankSession('Push');
    rerender(<SessionPanel />);
    expect(screen.getByTestId('sidebar-tools-active-dot')).toBeTruthy();
  });

  it('ToolsPanel renders WeChat Mini Program style tiles and returns naturally to tools -> chat', async () => {
    vi.spyOn(kesoku, 'rpc').mockResolvedValue({ rel_path: '', entries: [], content: '' } as never);
    workoutActions.startBlankSession('Leg Day');
    actions.setUi({ screen: 'tools', toolReturnScreen: 'chat' });

    render(<Shell />);
    expect(screen.getByTestId('tools-panel')).toBeTruthy();
    expect(screen.getByTestId('tool-tile-workout')).toBeTruthy();
    expect(screen.getByTestId('tool-tile-diary')).toBeTruthy();
    expect(screen.getByTestId('tool-tile-notes')).toBeTruthy();
    expect(screen.getByTestId('tool-tile-files')).toBeTruthy();
    expect(screen.getByTestId('tool-workout-active-badge')).toBeTruthy();

    // Open Diary from Tools -> back goes to Tools
    fireEvent.click(screen.getByTestId('tool-tile-diary'));
    expect(useStore.getState().ui.screen).toBe('diary');
    expect(useStore.getState().ui.toolReturnScreen).toBe('tools');
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    expect(useStore.getState().ui.screen).toBe('tools');

    // Open Workout from Tools -> back goes to Tools
    fireEvent.click(screen.getByTestId('tool-tile-workout'));
    expect(useStore.getState().ui.screen).toBe('workout');
    expect(useStore.getState().ui.toolReturnScreen).toBe('tools');
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    expect(useStore.getState().ui.screen).toBe('tools');

    // Back from Tools goes to Chat
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    expect(useStore.getState().ui.screen).toBe('chat');
  });

  it('TopBar shows active workout dumbbell button in chat and returns straight to chat on back', () => {
    workoutActions.startBlankSession('Pull');
    actions.setUi({ screen: 'chat' });
    render(<TopBar sessionId="s1" modeId="chat" onMenu={() => {}} showMenu />);
    const btn = screen.getByTestId('topbar-workout-btn');
    fireEvent.click(btn);
    expect(useStore.getState().ui.screen).toBe('workout');
    expect(useStore.getState().ui.toolReturnScreen).toBe('chat');
  });

  it('SettingsScreen shows inline dirty workout warning (no window.confirm) before logout', async () => {
    vi.spyOn(kesoku, 'rpc').mockResolvedValue({ devices: [] } as never);
    const confirmSpy = vi.spyOn(window, 'confirm');
    await workoutActions.hydrate();
    workoutActions.startBlankSession('Unsynced');
    // Wait for async Dexie put
    await waitFor(async () => expect((await db.workout_docs.toArray()).length).toBeGreaterThan(0));

    render(<SettingsScreen onClose={() => {}} />);
    fireEvent.click(screen.getByTestId('settings-logout-btn'));
    await screen.findByTestId('logout-dirty-workout-warn');
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it('ToolsPanel renders cleanly standalone', () => {
    const onClose = vi.fn();
    render(<ToolsPanel onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    expect(onClose).toHaveBeenCalled();
  });
});

describe('<QuickAddSheet> minimal list & catalog shortcut', () => {
  it('renders ONLY exercise name and equipment tag (no last-performed summary or no-history text) and triggers onManageCatalog', () => {
    const templates: ExerciseTemplate[] = [
      {
        id: 'dumbbell:卧推',
        name: '卧推',
        equipment: 'dumbbell',
        weightBasis: 'per_hand',
        stepKg: 2,
        createdAt: 100,
        updatedAt: 100,
      },
      {
        id: 'cable:高位下拉',
        name: '高位下拉',
        equipment: 'cable',
        weightBasis: 'total',
        stepKg: 5,
        createdAt: 100,
        updatedAt: 200,
      },
    ];
    const now = Date.now();
    const logs: Record<string, MonthlyWorkoutLogFile> = {
      '2026-12': {
        schemaVersion: 1,
        month: '2026-12',
        updatedAt: now - 10_000,
        sessions: [
          {
            id: 'wk_1',
            date: '2026-12-01',
            tzOffsetMin: 480,
            startedAt: now - 60_000,
            finishedAt: now - 10_000,
            status: 'completed',
            exercises: [
              {
                id: 'ex_old',
                templateId: 'dumbbell:卧推',
                name: '卧推',
                equipment: 'dumbbell',
                weightBasis: 'per_hand',
                sets: [{ id: 's1', weightKg: 22.5, reps: 10, done: true }],
              },
            ],
            updatedAt: now - 10_000,
          },
        ],
      },
    };
    const onClose = vi.fn();
    const onManageCatalog = vi.fn();

    render(
      <QuickAddSheet
        open
        templates={templates}
        logs={logs}
        onClose={onClose}
        onSelectTemplate={() => {}}
        onCreateAndAdd={() => {}}
        onManageCatalog={onManageCatalog}
      />,
    );

    // Recent template sorts first, and rows show ONLY name + equipment
    const items = screen.getAllByRole('listitem');
    expect(items[0]!.getAttribute('data-testid')).toBe('quick-add-item-dumbbell:卧推');
    expect(items[0]!.textContent).toBe('卧推哑铃');
    expect(items[0]!.textContent).not.toContain('22.5');
    expect(items[1]!.textContent).toBe('高位下拉龙门架');
    expect(items[1]!.textContent).not.toContain('暂无历史记录');

    fireEvent.click(screen.getByTestId('quick-add-manage-catalog'));
    expect(onClose).toHaveBeenCalled();
    expect(onManageCatalog).toHaveBeenCalled();
  });
});

describe('<WorkoutPanel> Exercise Library CRUD & Exercise Reordering', () => {
  it('supports create, edit (with equipment default step + basis toggle), duplicate error, and inline 2-step delete in 动作库', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    await workoutActions.hydrate();

    render(<WorkoutPanel onClose={() => {}} />);

    // Open 动作库 from Idle Home
    fireEvent.click(screen.getByTestId('workout-catalog-btn'));
    expect(screen.getByTestId('workout-catalog-view')).toBeTruthy();

    // Create a new dumbbell exercise
    fireEvent.click(screen.getByTestId('catalog-new-btn'));
    fireEvent.change(screen.getByTestId('template-name-input'), { target: { value: '哑铃飞鸟' } });
    expect(screen.getByTestId('template-basis-per-hand')).toBeTruthy();
    expect((screen.getByTestId('template-step-input') as HTMLInputElement).value).toBe('2');
    fireEvent.click(screen.getByTestId('template-save-btn'));

    const createdRow = await screen.findByTestId('catalog-item-dumbbell:哑铃飞鸟');
    expect(createdRow.textContent).toContain('哑铃飞鸟');
    expect(createdRow.textContent).toContain('哑铃');

    // Create another exercise so we can verify duplicate detection
    fireEvent.click(screen.getByTestId('catalog-new-btn'));
    fireEvent.change(screen.getByTestId('template-name-input'), { target: { value: '龙门夹胸' } });
    fireEvent.click(screen.getByTestId('template-eq-cable'));
    expect(screen.queryByTestId('template-basis-per-hand')).toBeNull();
    expect((screen.getByTestId('template-step-input') as HTMLInputElement).value).toBe('5');
    fireEvent.click(screen.getByTestId('template-save-btn'));
    expect(screen.getByTestId('catalog-item-cable:龙门夹胸')).toBeTruthy();

    // Edit dumbbell:哑铃飞鸟 -> attempt duplicate cable:龙门夹胸 -> expect inline error
    fireEvent.click(screen.getByTestId('catalog-edit-dumbbell:哑铃飞鸟'));
    fireEvent.change(screen.getByTestId('template-name-input'), { target: { value: '龙门夹胸' } });
    fireEvent.click(screen.getByTestId('template-eq-cable'));
    expect(screen.queryByTestId('template-basis-per-hand')).toBeNull();
    expect((screen.getByTestId('template-step-input') as HTMLInputElement).value).toBe('5');
    fireEvent.click(screen.getByTestId('template-save-btn'));
    expect(screen.getByTestId('template-form-error')).toBeTruthy();

    // Fix name to unique cable:绳索飞鸟 and save
    fireEvent.change(screen.getByTestId('template-name-input'), { target: { value: '绳索飞鸟' } });
    fireEvent.click(screen.getByTestId('template-save-btn'));
    await waitFor(() => expect(screen.queryByTestId('template-form')).toBeNull());
    expect(screen.getByTestId('catalog-item-cable:绳索飞鸟')).toBeTruthy();
    expect(screen.queryByTestId('catalog-item-dumbbell:哑铃飞鸟')).toBeNull();

    // Inline 2-step delete (zero window.confirm)
    fireEvent.click(screen.getByTestId('catalog-delete-cable:绳索飞鸟'));
    fireEvent.click(screen.getByTestId('catalog-confirm-delete-cable:绳索飞鸟'));
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId('catalog-item-cable:绳索飞鸟')).toBeNull();

    // Also verify QuickAdd -> 动作库 -> Back returns straight to active workout
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    fireEvent.click(screen.getByTestId('workout-start-blank'));
    fireEvent.click(screen.getByTestId('dock-add-exercise'));
    expect(screen.queryByTestId('quick-add-item-cable:绳索飞鸟')).toBeNull();
    fireEvent.click(screen.getByTestId('quick-add-manage-catalog'));
    expect(screen.getByTestId('workout-catalog-view')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    expect(screen.getByTestId('workout-empty-active')).toBeTruthy();
  });

  it('supports reordering via expanded card arrow buttons, dedicated Reorder list buttons, and pointer drag', async () => {
    await workoutActions.hydrate();
    workoutActions.startBlankSession('Push Day');
    const ex1 = workoutActions.createTemplateAndAdd('卧推', 'barbell')!.exercise;
    const ex2 = workoutActions.createTemplateAndAdd('上斜推', 'dumbbell')!.exercise;
    const ex3 = workoutActions.createTemplateAndAdd('飞鸟', 'cable')!.exercise;
    // Focus middle exercise so both move-up and move-down are enabled
    workoutActions.setExpandedExercise(ex2.id);

    const { container } = render(<WorkoutPanel onClose={() => {}} />);

    // 1. Expanded card quick move up
    fireEvent.click(screen.getByTestId('exercise-move-up-btn'));
    expect(
      useWorkoutStore
        .getState()
        .logs[Object.keys(useWorkoutStore.getState().logs)[0]!]!.sessions[0]!.exercises.map((e) => e.id),
    ).toEqual([ex2.id, ex1.id, ex3.id]);
    expect((screen.getByTestId('exercise-move-up-btn') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('exercise-move-down-btn') as HTMLButtonElement).disabled).toBe(false);

    // 2. Toggle 调整顺序 mode -> tap move down on ex2, then pointer-drag ex2 from index 1 back to 2
    fireEvent.click(screen.getByTestId('workout-reorder-toggle'));
    const reorderList = screen.getByTestId('workout-reorder-list');
    expect(reorderList).toBeTruthy();

    fireEvent.click(screen.getByTestId(`reorder-down-${ex2.id}`));
    expect(
      within(reorderList)
        .getAllByRole('listitem')
        .map((el) => el.getAttribute('data-testid')),
    ).toEqual([`reorder-row-${ex1.id}`, `reorder-row-${ex2.id}`, `reorder-row-${ex3.id}`]);

    // Drag ex1 (index 0) down past ex3 (nominal pitch 60px -> +140px moves past index 1 & 2 to index 2)
    // jsdom lacks PointerEvent, so dispatch MouseEvent-backed pointer events carrying clientY.
    const handle1 = screen.getByTestId(`reorder-handle-${ex1.id}`);
    fireEvent(
      handle1,
      new MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientY: 100, button: 0 }),
    );
    fireEvent(
      handle1,
      new MouseEvent('pointermove', { bubbles: true, cancelable: true, clientY: 240, button: 0 }),
    );
    fireEvent(
      handle1,
      new MouseEvent('pointerup', { bubbles: true, cancelable: true, clientY: 240, button: 0 }),
    );

    expect(
      within(reorderList)
        .getAllByRole('listitem')
        .map((el) => el.getAttribute('data-testid')),
    ).toEqual([`reorder-row-${ex2.id}`, `reorder-row-${ex3.id}`, `reorder-row-${ex1.id}`]);

    // Exit reorder mode and verify collapsed/active cards preserve final order
    fireEvent.click(screen.getByTestId('workout-reorder-toggle'));
    const cardIds = [...container.querySelectorAll('.k-wk-card-list > [data-testid]')].map((el) =>
      el.getAttribute('data-testid'),
    );
    expect(cardIds).toEqual([
      `active-exercise-${ex2.id}`,
      `collapsed-exercise-${ex3.id}`,
      `collapsed-exercise-${ex1.id}`,
    ]);

    // 3. Read-only history hides reorder controls
    workoutActions.finishActiveSession('Push Day', '');
    const finishedId = Object.values(useWorkoutStore.getState().logs)[0]!.sessions[0]!.id;
    workoutActions.openHistorySession(finishedId, true);
    await waitFor(() => expect(screen.queryByTestId('workout-reorder-toggle')).toBeNull());
  });
});

describe('Workout coach review enters a new session', () => {
  function seedPriorGalgameSession() {
    useStore.setState({
      conn: { status: 'online', engineOnline: true, latencyMs: 12, deviceId: 'dev_1' },
      personas: [
        { role_id: 'asuka', display_name: '飞鸟', tagline: 'Coach', builtin: true, avatar_rev: 0 },
        { role_id: 'default', display_name: 'Kesoku Agent', tagline: '', builtin: true, avatar_rev: 0 },
      ] as never,
      sessions: {
        sess_old: {
          session_id: 'sess_old',
          title: '旧 Galgame 会话',
          role: 'asuka',
          mode_id: 'galgame',
          chatbot_id: 'app',
          updated_at: Date.now() / 1000,
        } as never,
      },
      currentSessionId: 'sess_old',
    });
    actions.setUi({
      screen: 'workout',
      toolReturnScreen: 'tools',
      drawerOpen: true,
      launchpad: false,
      pendingMode: { sessionId: 'sess_old', modeId: 'galgame', at: Date.now() },
      composerQuote: { text: 'stale quote', speaker: 'NPC', n: 1, sessionId: 'sess_old' },
      composerPick: {
        sessionId: 'sess_old',
        questionMessageId: 'q_1',
        items: [{ key: 'k1', value: 'A', label: 'A' }],
      },
    });
  }

  it('finish & ask assistant clears prior session, prefills composer in Launchpad new session, sends into newly created chat session, and does not re-insert on screen switch', async () => {
    await workoutActions.hydrate();
    await kvSet('last_session', 'sess_old');
    seedPriorGalgameSession();

    workoutActions.startBlankSession('Push Day');
    const created = workoutActions.createTemplateAndAdd('卧推', 'barbell')!;
    workoutActions.setWeightExact(created.exercise.id, 60);
    workoutActions.completeFocusedSet(created.exercise.id);

    const rpcSpy = vi.spyOn(kesoku, 'rpc').mockImplementation(async (type, payload) => {
      if (type === 'session.create') {
        const p = (payload ?? {}) as Record<string, unknown>;
        return {
          session: {
            session_id: 'sess_new',
            title: '新训练点评',
            role: String(p.role ?? 'asuka'),
            mode_id: String(p.mode ?? 'chat'),
            chatbot_id: 'app',
            updated_at: Date.now() / 1000,
          },
          last_messages: [],
          head_seq: 0,
          state_files: {},
          mode_prefs: {},
          llm_override: null,
        } as never;
      }
      if (type === 'message.send') {
        return { message_id: 'msg_1' } as never;
      }
      return { ok: true } as never;
    });

    render(<Shell />);

    fireEvent.click(screen.getByTestId('workout-finish-btn'));
    fireEvent.click(await screen.findByTestId('workout-send-ai-btn'));

    const finishedSess = Object.values(useWorkoutStore.getState().logs)[0]!.sessions[0]!;
    const expectedSummary = generateShareSummary(finishedSess, 'zh-CN');

    const input = (await screen.findByLabelText('消息输入框')) as HTMLTextAreaElement;
    expect(input.value).toBe(expectedSummary);

    const st = useStore.getState();
    expect(st.currentSessionId).toBeNull();
    expect(st.ui.screen).toBe('chat');
    expect(st.ui.launchpad).toBe(true);
    expect(st.ui.toolReturnScreen).toBe('chat');
    expect(st.ui.drawerOpen).toBe(false);
    expect(st.ui.draftRole).toBe('asuka');
    expect(st.ui.pendingMode).toBeNull();
    expect(st.ui.composerQuote).toBeNull();
    expect(st.ui.composerPick).toBeNull();
    expect(st.ui.composerInsert).toBeNull();

    await waitFor(async () => {
      expect(await kvGet<string | null>('last_session', 'missing')).toBeNull();
    });

    // Submitting creates a brand-new chat session instead of posting into sess_old.
    fireEvent.click(screen.getByLabelText('发送'));
    await waitFor(() => {
      expect(rpcSpy).toHaveBeenCalledWith(
        'message.send',
        expect.objectContaining({ session_id: 'sess_new', text: expectedSummary }),
        expect.objectContaining({ session_id: 'sess_new' }),
      );
    });
    expect(rpcSpy).toHaveBeenCalledWith(
      'session.create',
      expect.objectContaining({ mode: 'chat', role: 'asuka' }),
    );
    expect(useStore.getState().currentSessionId).toBe('sess_new');
    await waitFor(async () => {
      expect(await kvGet<string | null>('last_session', null)).toBe('sess_new');
    });

    // Navigating away and back to chat must NOT re-insert the already-consumed summary.
    actions.setUi({ screen: 'workout', toolReturnScreen: 'chat' });
    await waitFor(() => expect(screen.getByTestId('workout-panel')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    const inputAfterReturn = (await screen.findByLabelText('消息输入框')) as HTMLTextAreaElement;
    expect(inputAfterReturn.value).toBe('');
  });

  it('history "发给助手点评" enters a new chat session even when offline and preserves summary text', async () => {
    await workoutActions.hydrate();
    await kvSet('last_session', 'sess_old');
    seedPriorGalgameSession();
    useStore.setState({
      conn: { status: 'reconnecting', engineOnline: false, latencyMs: null, deviceId: null },
    });

    workoutActions.startBlankSession('Leg Day');
    const created = workoutActions.createTemplateAndAdd('深蹲', 'barbell')!;
    workoutActions.setWeightExact(created.exercise.id, 100);
    workoutActions.adjustReps(created.exercise.id, -5);
    workoutActions.completeFocusedSet(created.exercise.id);
    const archived = workoutActions.finishActiveSession('Leg Day', '感觉稳')!;
    workoutActions.openHistorySession(archived.id, true);

    render(<Shell />);
    fireEvent.click(await screen.findByTestId('history-ask-ai-btn'));

    const expectedSummary = generateShareSummary(archived, 'zh-CN');
    const input = (await screen.findByLabelText('消息输入框')) as HTMLTextAreaElement;
    expect(input.value).toBe(expectedSummary);

    const st = useStore.getState();
    expect(st.currentSessionId).toBeNull();
    expect(st.ui.screen).toBe('chat');
    expect(st.ui.launchpad).toBe(true);
    expect(st.ui.pendingMode).toBeNull();
    expect(st.ui.composerQuote).toBeNull();
    expect(st.ui.composerPick).toBeNull();
    expect(st.ui.composerInsert).toBeNull();
    await waitFor(async () => {
      expect(await kvGet<string | null>('last_session', 'missing')).toBeNull();
    });
  });
});

describe('<WorkoutPanel> Edit session exercise, default non-archived finish, and history archive/delete', () => {
  it('finishes unarchived by default, supports optional archive on finish, and allows inline 2-step discard', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    await workoutActions.hydrate();
    workoutActions.startBlankSession('Push');
    workoutActions.createTemplateAndAdd('卧推', 'barbell');

    render(<WorkoutPanel onClose={() => {}} />);

    // Open Finish sheet: archive checkbox MUST be unchecked by default and button reads 完成并保存
    fireEvent.click(screen.getByTestId('workout-finish-btn'));
    const checkbox = (await screen.findByTestId('summary-archive-checkbox')) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    expect(screen.getByTestId('workout-archive-btn').textContent).toBe('完成并保存');

    // Finish without checking archive -> saved as active unarchived history visible on Idle Home
    fireEvent.click(screen.getByTestId('workout-archive-btn'));
    await waitFor(() => expect(screen.getByTestId('workout-idle-home')).toBeTruthy());
    const saved = Object.values(useWorkoutStore.getState().logs)[0]!.sessions[0]!;
    expect(isSessionArchived(saved)).toBe(false);
    expect(screen.getByTestId(`recent-workout-${saved.id}`)).toBeTruthy();

    // Start second workout and opt in to archive on finish
    fireEvent.click(screen.getByTestId('workout-start-blank'));
    workoutActions.createTemplateAndAdd('深蹲', 'barbell');
    fireEvent.click(screen.getByTestId('workout-finish-btn'));
    const checkbox2 = (await screen.findByTestId('summary-archive-checkbox')) as HTMLInputElement;
    expect(checkbox2.checked).toBe(false);
    fireEvent.click(checkbox2);
    expect(checkbox2.checked).toBe(true);
    expect(screen.getByTestId('workout-archive-btn').textContent).toBe('完成并归档');
    fireEvent.click(screen.getByTestId('workout-archive-btn'));

    await waitFor(() => expect(screen.getByTestId('workout-idle-home')).toBeTruthy());
    const allSaved = Object.values(useWorkoutStore.getState().logs)[0]!.sessions;
    const archivedSess = allSaved.find((s) => s.id !== saved.id)!;
    expect(isSessionArchived(archivedSess)).toBe(true);
    // Archived session is hidden from Idle Home recent workouts while unarchived session stays visible
    expect(screen.queryByTestId(`recent-workout-${archivedSess.id}`)).toBeNull();
    expect(screen.getByTestId(`recent-workout-${saved.id}`)).toBeTruthy();

    // Start third workout and discard it cleanly via 2-step inline confirm
    fireEvent.click(screen.getByTestId('workout-start-blank'));
    fireEvent.click(screen.getByTestId('workout-finish-btn'));
    fireEvent.click(await screen.findByTestId('summary-discard-btn'));
    fireEvent.click(screen.getByTestId('summary-confirm-discard-btn'));
    expect(confirmSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId('workout-idle-home')).toBeTruthy());
    const nonDeleted = Object.values(useWorkoutStore.getState().logs)[0]!.sessions.filter((s) => !s.deletedAt);
    expect(nonDeleted).toHaveLength(2);
  });

  it('archives, unarchives, and deletes existing workout history from both History list and History detail', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    await workoutActions.hydrate();
    const s1 = workoutActions.startBlankSession('Push A')!;
    workoutActions.createTemplateAndAdd('卧推', 'barbell');
    workoutActions.finishActiveSession('Push A', '');

    const s2 = workoutActions.startBlankSession('Pull B')!;
    workoutActions.createTemplateAndAdd('引体向上', 'bodyweight');
    workoutActions.finishActiveSession('Pull B', '');

    render(<WorkoutPanel onClose={() => {}} />);

    // Open History list -> shows 2 active, 0 archived
    fireEvent.click(screen.getByTestId('workout-history-btn'));
    expect(screen.getByTestId('workout-history-list')).toBeTruthy();
    expect(screen.getByTestId('history-tab-active').textContent).toContain('(2)');
    expect(screen.getByTestId('history-tab-archived').textContent).toContain('(0)');

    // 1-tap archive Pull B from list -> moves to Archived tab
    fireEvent.click(screen.getByTestId(`history-item-archive-${s2.id}`));
    await waitFor(() => {
      expect(screen.getByTestId('history-tab-active').textContent).toContain('(1)');
      expect(screen.getByTestId('history-tab-archived').textContent).toContain('(1)');
    });
    expect(screen.queryByTestId(`recent-workout-${s2.id}`)).toBeNull();

    // Switch to Archived tab -> open Pull B detail -> shows Archived badge -> unarchive from detail bar
    fireEvent.click(screen.getByTestId('history-tab-archived'));
    expect(screen.getByTestId(`recent-workout-${s2.id}`)).toBeTruthy();
    fireEvent.click(within(screen.getByTestId(`recent-workout-${s2.id}`)).getByText('Pull B'));
    expect(screen.getByTestId('history-archived-badge')).toBeTruthy();
    fireEvent.click(screen.getByTestId('history-unarchive-btn'));
    await waitFor(() => expect(screen.queryByTestId('history-archived-badge')).toBeNull());
    expect(screen.getByTestId('history-archive-btn')).toBeTruthy();

    // Delete Pull B from detail bar with inline 2-step confirm
    fireEvent.click(screen.getByTestId('history-delete-btn'));
    fireEvent.click(screen.getByTestId('history-confirm-delete-btn'));
    expect(confirmSpy).not.toHaveBeenCalled();

    // Returned to history list -> switch to Active tab and delete Push A from list with 2-step confirm
    await waitFor(() => expect(screen.getByTestId('workout-history-list')).toBeTruthy());
    fireEvent.click(screen.getByTestId('history-tab-active'));
    fireEvent.click(screen.getByTestId(`history-item-delete-${s1.id}`));
    fireEvent.click(screen.getByTestId(`history-item-confirm-delete-${s1.id}`));
    expect(confirmSpy).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.getByTestId('history-tab-active').textContent).toContain('(0)');
    });
  });

  it('edits and replaces exercises directly from ActiveExerciseCard in both live workout and unlocked history', async () => {
    await workoutActions.hydrate();
    workoutActions.createTemplate({ name: '直臂下压', equipment: 'cable', stepKg: 5 });
    workoutActions.createTemplate({ name: '高位下拉', equipment: 'cable', stepKg: 5 });

    const sess = workoutActions.startBlankSession('Back Day')!;
    const created = workoutActions.createTemplateAndAdd('直臂下压', 'dumbbell')!;
    workoutActions.setWeightExact(created.exercise.id, 36, 'per_hand');
    workoutActions.completeFocusedSet(created.exercise.id);

    render(<WorkoutPanel onClose={() => {}} />);

    // 1. Live workout: open edit sheet, change equipment dumbbell -> cable (linking existing cable:直臂下压)
    fireEvent.click(screen.getByTestId('exercise-edit-btn'));
    expect(await screen.findByTestId('edit-session-exercise-sheet')).toBeTruthy();
    fireEvent.click(screen.getByTestId('edit-ex-eq-cable'));
    expect(screen.queryByTestId('edit-ex-basis-per-hand')).toBeNull();
    expect((screen.getByTestId('edit-ex-step-input') as HTMLInputElement).value).toBe('5');
    fireEvent.click(screen.getByTestId('edit-ex-save-btn'));

    await waitFor(() => expect(screen.queryByTestId('edit-session-exercise-sheet')).toBeNull());
    const cardAfterEdit = screen.getByTestId(`active-exercise-${created.exercise.id}`);
    expect(cardAfterEdit.textContent).toContain('直臂下压');
    expect(cardAfterEdit.textContent).toContain('龙门架');
    expect(cardAfterEdit.textContent).toContain('36');

    // 2. Live workout: replace from library tab -> picks 高位下拉, preserves logged sets
    fireEvent.click(screen.getByTestId('exercise-edit-btn'));
    fireEvent.click(await screen.findByTestId('edit-ex-tab-library'));
    fireEvent.click(screen.getByTestId('edit-ex-lib-item-cable:高位下拉'));
    await waitFor(() => expect(screen.queryByTestId('edit-session-exercise-sheet')).toBeNull());
    expect(screen.getByTestId(`active-exercise-${created.exercise.id}`).textContent).toContain('高位下拉');

    // 3. Finish workout -> open unlocked history -> expand card -> edit exercise name
    workoutActions.finishActiveSession('Back Day', '');
    workoutActions.openHistorySession(sess.id, false);
    fireEvent.click(await screen.findByTestId(`collapsed-exercise-${created.exercise.id}`));
    fireEvent.click(screen.getByTestId('exercise-edit-btn'));
    fireEvent.change(await screen.findByTestId('edit-ex-name-input'), { target: { value: '宽握高位下拉' } });
    fireEvent.click(screen.getByTestId('edit-ex-save-btn'));
    await waitFor(() => expect(screen.queryByTestId('edit-session-exercise-sheet')).toBeNull());
    expect(screen.getByTestId(`active-exercise-${created.exercise.id}`).textContent).toContain('宽握高位下拉');
  });

  it('EditSessionExerciseSheet validates empty/invalid inputs and never clobbers target template stepKg/weightBasis when renaming into an existing template', async () => {
    await workoutActions.hydrate();
    workoutActions.createTemplate({ name: '深蹲', equipment: 'barbell', stepKg: 5 });
    workoutActions.createTemplate({ name: '推举', equipment: 'kettlebell', weightBasis: 'total', stepKg: 4 });

    workoutActions.startBlankSession('Template Safety');
    const ex = workoutActions.createTemplateAndAdd('卧推', 'barbell')!.exercise; // stepKg 2.5

    render(<WorkoutPanel onClose={() => {}} />);

    // 1. Validation errors for empty name and invalid step
    fireEvent.click(screen.getByTestId('exercise-edit-btn'));
    fireEvent.change(await screen.findByTestId('edit-ex-name-input'), { target: { value: '   ' } });
    fireEvent.click(screen.getByTestId('edit-ex-save-btn'));
    expect(screen.getByTestId('edit-ex-error')).toBeTruthy();

    fireEvent.change(screen.getByTestId('edit-ex-name-input'), { target: { value: '深蹲' } });
    // Typing existing template name syncs stepInput to target template's 5kg without overwriting
    expect((screen.getByTestId('edit-ex-step-input') as HTMLInputElement).value).toBe('5');
    fireEvent.change(screen.getByTestId('edit-ex-step-input'), { target: { value: '0' } });
    fireEvent.click(screen.getByTestId('edit-ex-save-btn'));
    expect(screen.getByTestId('edit-ex-error')).toBeTruthy();

    // Close & reopen cleanly, type 深蹲 without touching step -> saves without clobbering barbell:深蹲 stepKg=5
    fireEvent.click(screen.getByText('取消'));
    fireEvent.click(screen.getByTestId('exercise-edit-btn'));
    fireEvent.change(await screen.findByTestId('edit-ex-name-input'), { target: { value: '深蹲' } });
    fireEvent.click(screen.getByTestId('edit-ex-save-btn'));
    await waitFor(() => expect(screen.queryByTestId('edit-session-exercise-sheet')).toBeNull());
    expect(useWorkoutStore.getState().catalog.templates.find((t) => t.id === 'barbell:深蹲')?.stepKg).toBe(5);
    expect(useWorkoutStore.getState().logs[Object.keys(useWorkoutStore.getState().logs)[0]!]!.sessions[0]!.exercises[0]!.templateId).toBe(
      'barbell:深蹲',
    );

    // 2. Switching dumbbell (per_hand) -> kettlebell matching existing kettlebell:推举 (total, 4kg) preserves target template defaults
    const ex2 = workoutActions.createTemplateAndAdd('推举', 'dumbbell')!.exercise;
    workoutActions.setExpandedExercise(ex2.id);
    const ex2Card = await screen.findByTestId(`active-exercise-${ex2.id}`);
    fireEvent.click(within(ex2Card).getByTestId('exercise-edit-btn'));
    fireEvent.click(await screen.findByTestId('edit-ex-eq-kettlebell'));
    expect((screen.getByTestId('edit-ex-step-input') as HTMLInputElement).value).toBe('4');
    fireEvent.click(screen.getByTestId('edit-ex-save-btn'));
    await waitFor(() => expect(screen.queryByTestId('edit-session-exercise-sheet')).toBeNull());
    const kbTpl = useWorkoutStore.getState().catalog.templates.find((t) => t.id === 'kettlebell:推举')!;
    expect(kbTpl.weightBasis).toBe('total');
    expect(kbTpl.stepKg).toBe(4);
    expect(ex.id).not.toBe(ex2.id);
  });

  it('synced workspace blocks history archive/delete offline, fails closed on pull error, and Idle Home links to archived-only history', async () => {
    await kvSet('workout_owner_key', 'ws_synced_ui');
    await workoutActions.hydrate();
    const s1 = workoutActions.startBlankSession('Synced Leg')!;
    workoutActions.createTemplateAndAdd('深蹲', 'barbell');
    workoutActions.finishActiveSession('Synced Leg', '', { archive: true });

    // Offline on synced workspace: Idle Home shows home-view-archived-btn; history archive/delete buttons disabled
    useStore.setState({ conn: { status: 'reconnecting', engineOnline: false, latencyMs: null, deviceId: null } });
    render(<WorkoutPanel onClose={() => {}} />);

    fireEvent.click(screen.getByTestId('home-view-archived-btn'));
    expect(screen.getByTestId('workout-history-list')).toBeTruthy();
    expect((screen.getByTestId(`history-item-unarchive-${s1.id}`) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId(`history-item-delete-${s1.id}`) as HTMLButtonElement).disabled).toBe(true);

    // Online + remote corrupt/error pull -> fails closed and keeps session archived
    useStore.setState({ conn: { status: 'online', engineOnline: true, latencyMs: 10, deviceId: 'dev_1' } });
    vi.spyOn(kesoku, 'rpc').mockImplementation(async (type) => {
      if (type === 'workspace.read') {
        return {
          rel_path: `workouts/logs/${s1.date.slice(0, 7)}.json`,
          name: `${s1.date.slice(0, 7)}.json`,
          kind: 'text',
          mime: 'application/json',
          content: '{corrupt',
          sha256: '9'.repeat(64),
        } as never;
      }
      if (type === 'workspace.list') {
        return { rel_path: '', workspace_id: 'ws_synced_ui', workspace_cas: true, entries: [] } as never;
      }
      return { rel_path: '', entries: [] } as never;
    });

    await waitFor(() =>
      expect((screen.getByTestId(`history-item-unarchive-${s1.id}`) as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(screen.getByTestId(`history-item-unarchive-${s1.id}`));
    await waitFor(() => expect(useWorkoutStore.getState().corruptDocs[`log:${s1.date.slice(0, 7)}`]).toBeTruthy());
    // Must remain archived because pull failed closed
    const afterFailedPull = Object.values(useWorkoutStore.getState().logs)[0]!.sessions.find((x) => x.id === s1.id)!;
    expect(isSessionArchived(afterFailedPull)).toBe(true);
  });
});
