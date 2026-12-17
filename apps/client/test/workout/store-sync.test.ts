import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, getWorkoutDoc, kvGet, kvSet, listDirtyWorkoutDocs, putWorkoutDoc, workoutDocId } from '../../src/lib/db';
import { kesoku } from '../../src/lib/client';
import { actions } from '../../src/lib/store';
import { RpcError } from '../../src/lib/ws';
import {
  ACTIVE_IDLE_MS,
  LOCAL_ONLY_OWNER,
  isSessionActive,
  isSessionArchived,
  monthFromDate,
  monthToDocKey,
  type ExerciseCatalogFile,
  type MonthlyWorkoutLogFile,
} from '../../src/features/workout/types';
import { mergeCatalog, mergeMonthlyLog } from '../../src/features/workout/merge';
import { resetWorkoutChannelForTest } from '../../src/features/workout/channel';
import { onWorkoutDirty, selectActiveSession, useWorkoutStore, waitForPendingPersists, workoutActions } from '../../src/features/workout/store';
import { workoutSync } from '../../src/features/workout/sync';

async function clearDb() {
  await waitForPendingPersists();
  await db.workout_docs.clear();
  await db.kv.clear();
}

beforeEach(async () => {
  await clearDb();
  actions.reset();
  workoutActions.reset();
  vi.restoreAllMocks();
});

afterEach(async () => {
  workoutSync.releaseTabLock();
  await clearDb();
  vi.restoreAllMocks();
});

describe('workout store: fill-forward, set stepper, completion & clone', () => {
  it('cold-starts offline with __local_only__ ownerKey when kv is unset', async () => {
    await workoutActions.hydrate();
    expect(useWorkoutStore.getState().ownerKey).toBe(LOCAL_ONLY_OWNER);
    expect(useWorkoutStore.getState().hydrated).toBe(true);
  });

  it('fill-forward modifies focused + subsequent undone sets, never completed sets, never moves focus', async () => {
    await workoutActions.hydrate();
    workoutActions.startBlankSession('Push');
    const created = workoutActions.createTemplateAndAdd('哑铃卧推', 'dumbbell')!;
    expect(created.shouldOpenWeightPad).toBe(true);

    const exId = created.exercise.id;
    // Set exact weight 18kg (3 sets: 18/18/18, reps 10/10/10)
    workoutActions.setWeightExact(exId, 18, 'per_hand');
    workoutActions.adjustSetCount(exId, 1); // now 4 sets

    // Complete set #1 (focus moves to #2)
    workoutActions.completeFocusedSet(exId);
    expect(useWorkoutStore.getState().focusedSetByExercise[exId]).toBe(1);
    expect(useWorkoutStore.getState().restStartedAt).not.toBeNull();

    // Now adjust weight +2kg and reps -2 on focus #2 -> #1 must stay 18kg / 10 reps, #2..#4 become 20kg / 8 reps, focus stays at 1
    workoutActions.adjustWeight(exId, 2);
    workoutActions.adjustReps(exId, -2);

    const ex = selectActiveSession(useWorkoutStore.getState())!.exercises[0]!;
    expect(ex.sets.map((s) => s.weightKg)).toEqual([18, 20, 20, 20]);
    expect(ex.sets.map((s) => s.reps)).toEqual([10, 8, 8, 8]);
    expect(ex.sets[0]!.done).toBe(true);
    expect(useWorkoutStore.getState().focusedSetByExercise[exId]).toBe(1);
  });

  it('batch completeAllSets marks all done, collapses card, and does NOT trigger rest timer', async () => {
    await workoutActions.hydrate();
    workoutActions.startBlankSession();
    const { exercise } = workoutActions.createTemplateAndAdd('弯臂下压', 'cable')!;
    expect(useWorkoutStore.getState().restStartedAt).toBeNull();

    workoutActions.completeAllSets(exercise.id);
    const st = useWorkoutStore.getState();
    expect(st.expandedExerciseId).toBeNull();
    expect(st.restStartedAt).toBeNull();
    expect(selectActiveSession(st)!.exercises[0]!.sets.every((s) => s.done)).toBe(true);
  });

  it('supports 1-tap clone of completed workout and 4s undo after removing an exercise', async () => {
    await workoutActions.hydrate();
    const s1 = workoutActions.startBlankSession('Chest')!;
    const { exercise } = workoutActions.createTemplateAndAdd('卧推', 'barbell')!;
    workoutActions.setWeightExact(exercise.id, 60);
    workoutActions.completeAllSets(exercise.id);
    workoutActions.finishActiveSession('Chest', 'Felt great');

    const s2 = workoutActions.cloneSession(s1.id)!;
    expect(s2.id).not.toBe(s1.id);
    expect(s2.status).toBe('in_progress');
    expect(s2.exercises[0]!.sets.every((st) => st.weightKg === 60 && !st.done)).toBe(true);

    // Remove and undo
    const clonedExId = s2.exercises[0]!.id;
    workoutActions.removeExercise(clonedExId);
    expect(selectActiveSession(useWorkoutStore.getState())!.exercises).toHaveLength(0);
    workoutActions.undoRemoveExercise();
    expect(selectActiveSession(useWorkoutStore.getState())!.exercises).toHaveLength(1);
  });
});

describe('WorkoutSyncEngine: CAS, legacy engine, upgrade merge, workspace isolation & corrupt JSON', () => {
  function setOnline(online = true, engineOnline = true) {
    actions.setConn({ status: online ? 'online' : 'reconnecting', engineOnline });
  }

  it('legacy engine (missing workspace_id or workspace_cas) stays local-only and NEVER writes to $AWD', async () => {
    await workoutActions.hydrate();
    workoutActions.startBlankSession('Offline Workout');
    setOnline(true, true);

    const rpcSpy = vi.spyOn(kesoku, 'rpc').mockImplementation(async (type) => {
      if (type === 'workspace.list') return { rel_path: '', awd_name: 'band', entries: [] };
      throw new Error(`unexpected rpc ${type}`);
    });

    await workoutSync.probeAndSync();
    expect(useWorkoutStore.getState().engineLegacy).toBe(true);
    expect(useWorkoutStore.getState().syncStatus).toBe('local_only');
    expect(rpcSpy).toHaveBeenCalledWith('workspace.list', { rel_path: '' }, { noQueue: true });
    expect(rpcSpy.mock.calls.some((c) => c[0] === 'workspace.write')).toBe(false);
  });

  it('prompts one-time merge when upgrading from __local_only__ to real workspace_id, then merges & syncs on confirm', async () => {
    await workoutActions.hydrate();
    const sess = workoutActions.startBlankSession('Local Session')!;
    const month = monthFromDate(sess.date);
    setOnline(true, true);

    const writes: Array<Record<string, unknown>> = [];
    vi.spyOn(kesoku, 'rpc').mockImplementation(async (type, payload) => {
      if (type === 'workspace.list' && payload.rel_path === '') {
        return { rel_path: '', awd_name: 'band', workspace_id: 'ws_real_01', workspace_cas: true, entries: [] };
      }
      if (type === 'workspace.list') return { rel_path: String(payload.rel_path), entries: [] };
      if (type === 'workspace.read') throw new RpcError('NOT_FOUND', 'not found');
      if (type === 'workspace.write') {
        writes.push(payload);
        return { path: String(payload.path), name: 'file', size: 10, sha256: 'a'.repeat(64), cas: true };
      }
      return {};
    });

    await workoutSync.probeAndSync();
    expect(useWorkoutStore.getState().pendingUpgradeMerge).toEqual({
      targetOwnerKey: 'ws_real_01',
      localSessionCount: 1,
    });
    expect(writes).toHaveLength(0);

    // User confirms merge
    await workoutSync.confirmUpgradeMerge();
    expect(useWorkoutStore.getState().pendingUpgradeMerge).toBeNull();
    expect(useWorkoutStore.getState().ownerKey).toBe('ws_real_01');
    expect(await kvGet('workout_owner_key', '')).toBe('ws_real_01');
    expect(writes.some((w) => w.path === `workouts/logs/${month}.json` && w.expected_sha256 === null)).toBe(true);
  });

  it('freezes old dirty docs on genuine workspace switch and never pushes across workspaces', async () => {
    await kvSet('workout_owner_key', 'ws_old');
    await workoutActions.hydrate();
    workoutActions.startBlankSession('Old WS Workout');
    setOnline(true, true);

    const writes: Array<Record<string, unknown>> = [];
    vi.spyOn(kesoku, 'rpc').mockImplementation(async (type, payload) => {
      if (type === 'workspace.list' && payload.rel_path === '') {
        return { rel_path: '', awd_name: 'band', workspace_id: 'ws_new', workspace_cas: true, entries: [] };
      }
      if (type === 'workspace.list') return { rel_path: String(payload.rel_path), entries: [] };
      if (type === 'workspace.read') throw new RpcError('NOT_FOUND', 'missing');
      if (type === 'workspace.write') {
        writes.push(payload);
        return { path: String(payload.path), name: 'x', size: 1, sha256: 'b'.repeat(64), cas: true };
      }
      return {};
    });

    await workoutSync.probeAndSync();
    expect(useWorkoutStore.getState().ownerKey).toBe('ws_new');
    expect(useWorkoutStore.getState().frozenWorkspaceNotice).toMatchObject({
      oldOwnerKey: 'ws_old',
      newOwnerKey: 'ws_new',
      dirtyCount: 1,
    });
    expect(writes).toHaveLength(0);
    expect(await listDirtyWorkoutDocs('ws_old')).toHaveLength(1);
  });

  it('resolves CAS write conflict by reading remote, merging LWW, and retrying with server sha256', async () => {
    await kvSet('workout_owner_key', 'ws_cas');
    await workoutActions.hydrate();
    const localSess = workoutActions.startBlankSession('Local A')!;
    const month = monthFromDate(localSess.date);
    const logPath = `workouts/logs/${month}.json`;
    setOnline(true, true);

    const remoteLog: MonthlyWorkoutLogFile = {
      schemaVersion: 1,
      month,
      updatedAt: localSess.updatedAt - 1000,
      sessions: [
        {
          id: 'wk_remote_b',
          date: localSess.date,
          tzOffsetMin: 480,
          startedAt: localSess.startedAt - 10_000,
          finishedAt: localSess.startedAt - 5_000,
          status: 'completed',
          title: 'Remote B',
          exercises: [],
          updatedAt: localSess.updatedAt - 1000,
        },
      ],
    };

    let writeAttempts = 0;
    const seenExpectedShas: Array<string | null | undefined> = [];
    vi.spyOn(kesoku, 'rpc').mockImplementation(async (type, payload) => {
      if (type === 'workspace.list' && payload.rel_path === '') {
        return { rel_path: '', awd_name: 'band', workspace_id: 'ws_cas', workspace_cas: true, entries: [] };
      }
      if (type === 'workspace.list') return { rel_path: String(payload.rel_path), entries: [] };
      if (type === 'workspace.read') {
        if (payload.rel_path === logPath && writeAttempts >= 1) {
          return {
            rel_path: logPath,
            name: `${month}.json`,
            kind: 'text',
            mime: 'application/json',
            content: JSON.stringify(remoteLog),
            sha256: '1'.repeat(64),
          };
        }
        throw new RpcError('NOT_FOUND', 'missing');
      }
      if (type === 'workspace.write') {
        writeAttempts += 1;
        seenExpectedShas.push(payload.expected_sha256 as string | null | undefined);
        if (writeAttempts === 1) {
          return { conflict: true, cas: true, path: logPath, sha256: '1'.repeat(64), mtime: 100 };
        }
        return { path: logPath, name: `${month}.json`, size: 100, sha256: '2'.repeat(64), cas: true };
      }
      return {};
    });

    await workoutSync.probeAndSync();
    expect(writeAttempts).toBe(2);
    expect(seenExpectedShas).toEqual([null, '1'.repeat(64)]);
    const mergedSessions = useWorkoutStore.getState().logs[month]!.sessions;
    expect(mergedSessions.map((s) => s.id).sort()).toEqual([localSess.id, 'wk_remote_b'].sort());
    const docRow = await getWorkoutDoc('ws_cas', monthToDocKey(month));
    expect(docRow?.dirty).toBe(0);
    expect(docRow?.remoteSha256).toBe('2'.repeat(64));
  });

  it('pauses sync and preserves remote file untouched when remote JSON is corrupt', async () => {
    await kvSet('workout_owner_key', 'ws_corrupt');
    await workoutActions.hydrate();
    setOnline(true, true);

    const writes: unknown[] = [];
    vi.spyOn(kesoku, 'rpc').mockImplementation(async (type, payload) => {
      if (type === 'workspace.list' && payload.rel_path === '') {
        return { rel_path: '', awd_name: 'band', workspace_id: 'ws_corrupt', workspace_cas: true, entries: [] };
      }
      if (type === 'workspace.list') return { rel_path: String(payload.rel_path), entries: [] };
      if (type === 'workspace.read' && payload.rel_path === 'workouts/catalog.json') {
        return {
          rel_path: 'workouts/catalog.json',
          name: 'catalog.json',
          kind: 'text',
          mime: 'application/json',
          content: '{corrupt json!!!',
          sha256: '9'.repeat(64),
        };
      }
      if (type === 'workspace.read') throw new RpcError('NOT_FOUND', 'missing');
      if (type === 'workspace.write') {
        writes.push(payload);
        return { path: String(payload.path), name: 'x', size: 1, sha256: '0'.repeat(64), cas: true };
      }
      return {};
    });

    await workoutSync.probeAndSync();
    expect(useWorkoutStore.getState().syncStatus).toBe('corrupt');
    expect(useWorkoutStore.getState().corruptDocs.catalog).toBeTruthy();
    expect(writes).toHaveLength(0);
  });

  it('enforces offline history read-only and pulls before editing when online', async () => {
    await kvSet('workout_owner_key', 'ws_hist');
    await workoutActions.hydrate();
    setOnline(false, false);
    const offlineRes = await workoutSync.pullMonthForEdit('2026-11');
    expect(offlineRes).toEqual({ ok: false, reason: 'offline' });

    setOnline(true, true);
    const readSpy = vi.spyOn(kesoku, 'rpc').mockImplementation(async (type) => {
      if (type === 'workspace.read') {
        return {
          rel_path: 'workouts/logs/2026-11.json',
          name: '2026-11.json',
          kind: 'text',
          mime: 'application/json',
          content: JSON.stringify({ schemaVersion: 1, month: '2026-11', updatedAt: 100, sessions: [] }),
          sha256: '5'.repeat(64),
        };
      }
      return {};
    });
    const onlineRes = await workoutSync.pullMonthForEdit('2026-11');
    expect(onlineRes).toEqual({ ok: true });
    expect(readSpy).toHaveBeenCalledWith('workspace.read', { rel_path: 'workouts/logs/2026-11.json' }, { noQueue: true });
  });

  it('TIMEOUT sets needsReadBeforeWrite=true and forces workspace.read before next workspace.write', async () => {
    await kvSet('workout_owner_key', 'ws_timeout');
    await workoutActions.hydrate();
    const sess = workoutActions.startBlankSession('Timeout Test')!;
    const month = monthFromDate(sess.date);
    const docKey = monthToDocKey(month);
    const logPath = `workouts/logs/${month}.json`;
    setOnline(true, true);

    const callOrder: string[] = [];
    let failWriteOnce = true;
    vi.spyOn(kesoku, 'rpc').mockImplementation(async (type, payload) => {
      if (type === 'workspace.read' && payload.rel_path === logPath) {
        callOrder.push('read');
        throw new RpcError('NOT_FOUND', 'missing');
      }
      if (type === 'workspace.write' && payload.path === logPath) {
        callOrder.push('write');
        if (failWriteOnce) {
          failWriteOnce = false;
          throw new RpcError('TIMEOUT', 'workspace.write timed out');
        }
        return { path: logPath, name: `${month}.json`, size: 42, sha256: 'a'.repeat(64), cas: true };
      }
      throw new RpcError('NOT_FOUND', 'missing');
    });

    await workoutSync.flushIfReady();
    const afterTimeout = await getWorkoutDoc('ws_timeout', docKey);
    expect(afterTimeout?.dirty).toBe(1);
    expect(afterTimeout?.needsReadBeforeWrite).toBe(true);

    // Next flush MUST read before writing
    callOrder.length = 0;
    await workoutSync.flushIfReady();
    expect(callOrder).toEqual(['read', 'write']);
    const afterSuccess = await getWorkoutDoc('ws_timeout', docKey);
    expect(afterSuccess?.dirty).toBe(0);
    expect(afterSuccess?.needsReadBeforeWrite).toBe(false);
  });

  it('truncated: true aborts merge and forbids writing back', async () => {
    await kvSet('workout_owner_key', 'ws_trunc');
    await workoutActions.hydrate();
    const sess = workoutActions.startBlankSession('Truncated Test')!;
    const month = monthFromDate(sess.date);
    const docKey = monthToDocKey(month);
    const logPath = `workouts/logs/${month}.json`;
    // Force needsReadBeforeWrite so flush reads first
    await waitForPendingPersists();
    const row = (await getWorkoutDoc('ws_trunc', docKey))!;
    await putWorkoutDoc({ ...row, needsReadBeforeWrite: true });
    setOnline(true, true);

    const writes: unknown[] = [];
    vi.spyOn(kesoku, 'rpc').mockImplementation(async (type, payload) => {
      if (type === 'workspace.read' && payload.rel_path === logPath) {
        return {
          rel_path: logPath,
          name: `${month}.json`,
          kind: 'text',
          mime: 'application/json',
          content: '{"schemaVersion":1,"month":',
          truncated: true,
          sha256: '3'.repeat(64),
        };
      }
      if (type === 'workspace.write') {
        writes.push(payload);
        return { path: String(payload.path), name: 'x', size: 1, sha256: '4'.repeat(64), cas: true };
      }
      throw new RpcError('NOT_FOUND', 'missing');
    });

    const pullRes = await workoutSync.pullSingleDoc('ws_trunc', docKey);
    expect(pullRes).toEqual({ ok: false, reason: 'truncated' });
    await workoutSync.flushIfReady();
    expect(writes).toHaveLength(0);
  });

  it('first-boot NOT_FOUND for catalog.json and workouts/logs finishes with syncStatus="synced" (not "error")', async () => {
    await workoutActions.hydrate();
    setOnline(true, true);

    vi.spyOn(kesoku, 'rpc').mockImplementation(async (type, payload) => {
      if (type === 'workspace.list' && payload.rel_path === '') {
        return { rel_path: '', awd_name: 'band', workspace_id: 'ws_brand_new', workspace_cas: true, entries: [] };
      }
      if (type === 'workspace.list' && payload.rel_path === 'workouts/logs') {
        throw new RpcError('NOT_FOUND', 'workouts/logs does not exist');
      }
      if (type === 'workspace.read') {
        throw new RpcError('NOT_FOUND', 'file not found');
      }
      return {};
    });

    await workoutSync.probeAndSync();
    expect(useWorkoutStore.getState().ownerKey).toBe('ws_brand_new');
    expect(useWorkoutStore.getState().syncStatus).toBe('synced');
  });

  it('same-tab BroadcastChannel self-echo is ignored and never resets expandedExerciseId, focus, or undoDeleted', async () => {
    // Mock BroadcastChannel that delivers to all open instances (simulating real browser same-tab echo if not filtered)
    const instances = new Set<{ name: string; onmessage: ((ev: MessageEvent) => void) | null }>();
    class MockBC {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      constructor(public name: string) {
        instances.add(this);
      }
      postMessage(data: unknown) {
        for (const inst of instances) {
          if (inst !== this && inst.name === this.name) {
            inst.onmessage?.({ data } as MessageEvent);
          }
        }
      }
      close() {
        instances.delete(this);
      }
    }
    const origBC = globalThis.BroadcastChannel;
    globalThis.BroadcastChannel = MockBC as unknown as typeof BroadcastChannel;
    resetWorkoutChannelForTest();

    try {
      await workoutActions.hydrate();
      await workoutSync.acquireTabLock();
      workoutActions.startBlankSession('Echo Guard');
      const ex1 = workoutActions.createTemplateAndAdd('卧推', 'barbell')!.exercise;
      const ex2 = workoutActions.createTemplateAndAdd('划船', 'barbell')!.exercise;
      workoutActions.focusSet(ex1.id, 1);
      // Remove ex2 to create an active undoDeleted bar, then adjust weight on ex1
      workoutActions.removeExercise(ex2.id);
      workoutActions.focusSet(ex1.id, 1);
      workoutActions.adjustWeight(ex1.id, 2.5);

      // Flush microtasks so any bogus echo handler would have fired
      await Promise.resolve();
      await Promise.resolve();

      const st = useWorkoutStore.getState();
      expect(st.expandedExerciseId).toBe(ex1.id);
      expect(st.focusedSetByExercise[ex1.id]).toBe(1);
      expect(st.undoDeleted?.exercise.id).toBe(ex2.id);
    } finally {
      workoutSync.releaseTabLock();
      globalThis.BroadcastChannel = origBC;
      resetWorkoutChannelForTest();
    }
  });

  it('tab lock released before navigator.locks.request resolves does NOT leak (another caller can acquire immediately)', async () => {
    let held = false;
    let triggerFirstGrant!: () => void;
    const mockLocks = {
      request: vi.fn((_name: string, _opts: unknown, cb: (lock: unknown) => Promise<void> | void) => {
        if (mockLocks.request.mock.calls.length === 1) {
          // Delay granting the first request until after releaseTabLock() has already run
          return new Promise<void>((resolve) => {
            triggerFirstGrant = () => {
              held = true;
              const ret = cb({ name: 'kesoku-workout-writer' });
              Promise.resolve(ret).then(() => {
                held = false;
                resolve();
              });
            };
          });
        }
        // Second caller tries ifAvailable: true
        if (held) return Promise.resolve(cb(null));
        held = true;
        const ret = cb({ name: 'kesoku-workout-writer' });
        return Promise.resolve(ret).then(() => {
          held = false;
        });
      }),
    };
    const origLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
    Object.defineProperty(navigator, 'locks', { configurable: true, value: mockLocks });

    try {
      const firstPromise = workoutSync.acquireTabLock();
      // Unmount / StrictMode cleanup happens BEFORE lock is granted
      workoutSync.releaseTabLock();
      // Now the first lock finally resolves -> must release immediately!
      triggerFirstGrant();
      expect(await firstPromise).toBe(false);
      await Promise.resolve();
      expect(held).toBe(false);

      // Another caller can now acquire the lock cleanly
      let secondGotLock = false;
      await navigator.locks.request('kesoku-workout-writer', { ifAvailable: true }, (lock) => {
        secondGotLock = Boolean(lock);
      });
      expect(secondGotLock).toBe(true);
    } finally {
      workoutSync.releaseTabLock();
      if (origLocks) Object.defineProperty(navigator, 'locks', origLocks);
      else delete (navigator as unknown as Record<string, unknown>).locks;
    }
  });

  it('does not drop a flush requested while a sync is already in progress', async () => {
    await kvSet('workout_owner_key', 'ws_queue_flush');
    await workoutActions.hydrate();
    const sess = workoutActions.startBlankSession('Concurrent Flush')!;
    const month = monthFromDate(sess.date);
    const logPath = `workouts/logs/${month}.json`;
    setOnline(true, true);

    let releaseFirstWrite!: () => void;
    let writeCount = 0;
    const writtenStatuses: string[] = [];

    vi.spyOn(kesoku, 'rpc').mockImplementation(async (type, payload) => {
      if (type === 'workspace.write' && payload.path === logPath) {
        writeCount += 1;
        const parsed = JSON.parse(String(payload.content)) as MonthlyWorkoutLogFile;
        writtenStatuses.push(parsed.sessions[0]?.status ?? '');
        if (writeCount === 1) {
          await new Promise<void>((r) => {
            releaseFirstWrite = r;
          });
          return { path: logPath, name: `${month}.json`, size: 50, sha256: '1'.repeat(64), cas: true };
        }
        return { path: logPath, name: `${month}.json`, size: 60, sha256: '2'.repeat(64), cas: true };
      }
      if (type === 'workspace.write' && payload.path === 'workouts/RECENT.md') {
        return { path: 'workouts/RECENT.md', name: 'RECENT.md', size: 10 };
      }
      throw new RpcError('NOT_FOUND', 'missing');
    });

    const firstFlush = workoutSync.flushIfReady();
    // Wait until first write is in flight
    await vi.waitFor(() => expect(writeCount).toBe(1));
    // User finishes session while first write is still in flight
    workoutActions.finishActiveSession('Done', '');
    await Promise.resolve();
    // Trigger flush while syncing=true -> must set flushRequested instead of dropping
    void workoutSync.flushIfReady();
    releaseFirstWrite();
    await firstFlush;

    await vi.waitFor(() => expect(writeCount).toBe(2));
    expect(writtenStatuses).toEqual(['in_progress', 'completed']);
    const doc = await getWorkoutDoc('ws_queue_flush', monthToDocKey(month));
    expect(doc?.dirty).toBe(0);
  });

  it('P2 guards: completeFocusedSet ignores already-done set; editing expired >3h in_progress history archives it to completed; legacy switches to __local_only__', async () => {
    await kvSet('workout_owner_key', 'ws_prev');
    await workoutActions.hydrate();

    // 1. completeFocusedSet on already-done set does not overwrite doneAt or restart timer
    workoutActions.startBlankSession('Guard Test');
    const { exercise } = workoutActions.createTemplateAndAdd('卧推', 'barbell')!;
    workoutActions.completeAllSets(exercise.id);
    const origDoneAt = selectActiveSession(useWorkoutStore.getState())!.exercises[0]!.sets[0]!.doneAt;
    workoutActions.focusSet(exercise.id, 0);
    workoutActions.completeFocusedSet(exercise.id);
    expect(useWorkoutStore.getState().restStartedAt).toBeNull();
    expect(selectActiveSession(useWorkoutStore.getState())!.exercises[0]!.sets[0]!.doneAt).toBe(origDoneAt);

    // 2. Editing an expired (>3h idle) in_progress historical session archives it as completed instead of resurrecting it
    const oldTime = Date.now() - ACTIVE_IDLE_MS - 60_000;
    const oldMonth = '2026-10';
    const expiredLog: MonthlyWorkoutLogFile = {
      schemaVersion: 1,
      month: oldMonth,
      updatedAt: oldTime,
      sessions: [
        {
          id: 'wk_stale',
          date: '2026-10-15',
          tzOffsetMin: 480,
          startedAt: oldTime - 30 * 60_000,
          finishedAt: null,
          status: 'in_progress',
          exercises: [
            {
              id: 'ex_old',
              templateId: 'barbell:深蹲',
              name: '深蹲',
              equipment: 'barbell',
              weightBasis: 'total',
              sets: [{ id: 's_old', weightKg: 80, reps: 5, done: false }],
            },
          ],
          updatedAt: oldTime,
        },
      ],
    };
    await putWorkoutDoc({
      id: workoutDocId('ws_prev', monthToDocKey(oldMonth)),
      ownerKey: 'ws_prev',
      docKey: monthToDocKey(oldMonth),
      content: JSON.stringify(expiredLog),
      dirty: 0,
      remoteSha256: null,
      needsReadBeforeWrite: false,
      updatedAt: oldTime,
    });
    await workoutActions.hydrate();
    workoutActions.openHistorySession('wk_stale', false);
    workoutActions.adjustWeight('ex_old', 2.5);
    const edited = useWorkoutStore.getState().logs[oldMonth]!.sessions.find((x) => x.id === 'wk_stale')!;
    expect(edited.status).toBe('completed');
    expect(edited.finishedAt).toBe(oldTime);
    expect(isSessionActive(edited)).toBe(false);

    // 3. Legacy engine downgrade switches active ownerKey to __local_only__
    setOnline(true, true);
    vi.spyOn(kesoku, 'rpc').mockResolvedValueOnce({ rel_path: '', awd_name: 'band', entries: [] } as never);
    await workoutSync.probeAndSync();
    expect(useWorkoutStore.getState().engineLegacy).toBe(true);
    expect(useWorkoutStore.getState().ownerKey).toBe(LOCAL_ONLY_OWNER);
  });

  it('treats DISCONNECTED like OFFLINE/TIMEOUT: marks ambiguous write needsReadBeforeWrite and sets syncStatus offline', async () => {
    await kvSet('workout_owner_key', 'ws_disc');
    await workoutActions.hydrate();
    const sess = workoutActions.startBlankSession('Disconnect Test')!;
    const month = monthFromDate(sess.date);
    const docKey = monthToDocKey(month);
    await waitForPendingPersists();
    setOnline(true, true);

    // 1. DISCONNECTED during workspace.write marks doc dirty + needsReadBeforeWrite and sets syncStatus='offline'.
    vi.spyOn(kesoku, 'rpc').mockRejectedValueOnce(new RpcError('DISCONNECTED', 'connection lost'));
    await workoutSync.flushIfReady();
    expect(useWorkoutStore.getState().syncStatus).toBe('offline');
    const row = await getWorkoutDoc('ws_disc', docKey);
    expect(row?.dirty).toBe(1);
    expect(row?.needsReadBeforeWrite).toBe(true);

    // 2. DISCONNECTED during probeAndSync sets syncStatus='offline' (not 'error').
    vi.spyOn(kesoku, 'rpc').mockRejectedValueOnce(new RpcError('DISCONNECTED', 'connection lost'));
    await workoutSync.probeAndSync();
    expect(useWorkoutStore.getState().syncStatus).toBe('offline');

    // 3. DISCONNECTED during pullSingleDoc returns reason:'offline'.
    vi.spyOn(kesoku, 'rpc').mockRejectedValueOnce(new RpcError('DISCONNECTED', 'connection lost'));
    const pullRes = await workoutSync.pullSingleDoc('ws_disc', docKey);
    expect(pullRes).toEqual({ ok: false, reason: 'offline' });
  });
});

describe('workout catalog CRUD & exercise reordering', () => {
  it('createTemplate validates input, rejects duplicates, revives archived templates monotonically, and blocks read-only tabs', async () => {
    await workoutActions.hydrate();

    expect(workoutActions.createTemplate({ name: '   ', equipment: 'barbell' })).toEqual({ ok: false, error: 'empty_name' });
    expect(workoutActions.createTemplate({ name: '深蹲', equipment: 'barbell', stepKg: 0 })).toEqual({
      ok: false,
      error: 'invalid_step',
    });

    const created = workoutActions.createTemplate({
      name: '  哑铃划船 ',
      equipment: 'dumbbell',
      weightBasis: 'per_hand',
      stepKg: 2,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected ok');
    expect(created.template.id).toBe('dumbbell:哑铃划船');
    expect(created.template.name).toBe('哑铃划船');
    expect(created.template.weightBasis).toBe('per_hand');
    expect(created.template.stepKg).toBe(2);

    // Duplicate active template rejected
    expect(workoutActions.createTemplate({ name: '哑铃划船', equipment: 'dumbbell' })).toEqual({
      ok: false,
      error: 'duplicate',
    });

    // Soft-delete -> archive tombstone -> create revives with strictly monotonic updatedAt
    const prevUpdatedAt = created.template.updatedAt;
    expect(workoutActions.deleteTemplate(created.template.id)).toBe(true);
    const archivedEntry = useWorkoutStore.getState().catalog.templates.find((t) => t.id === created.template.id);
    expect(archivedEntry?.archived).toBe(true);
    expect(archivedEntry!.updatedAt).toBeGreaterThan(prevUpdatedAt);

    const revived = workoutActions.createTemplate({
      name: '哑铃划船',
      equipment: 'dumbbell',
      weightBasis: 'total',
      stepKg: 2.5,
    });
    expect(revived.ok).toBe(true);
    if (!revived.ok) throw new Error('expected ok');
    expect(revived.template.archived).toBe(false);
    expect(revived.template.weightBasis).toBe('total');
    expect(revived.template.stepKg).toBe(2.5);
    expect(revived.template.updatedAt).toBeGreaterThan(archivedEntry!.updatedAt);

    // Read-only tab blocks catalog mutations
    useWorkoutStore.setState({ isReadOnlyTab: true });
    expect(workoutActions.createTemplate({ name: '硬拉', equipment: 'barbell' })).toEqual({
      ok: false,
      error: 'readonly',
    });
    expect(workoutActions.deleteTemplate(revived.template.id)).toBe(false);
  });

  it('updateTemplate handles in-place edits, ID migration with LWW tombstone safety, duplicate checks, and live-session-only propagation', async () => {
    await workoutActions.hydrate();

    // Completed past workout using dumbbell:卧推 (must NEVER be mutated when catalog is edited)
    const pastSess = workoutActions.startBlankSession('Past')!;
    const pastMonth = monthFromDate(pastSess.date);
    workoutActions.createTemplateAndAdd('卧推', 'dumbbell');
    workoutActions.finishActiveSession('Past', '');

    const oldTpl = useWorkoutStore.getState().catalog.templates.find((t) => t.id === 'dumbbell:卧推')!;

    // Another active template to test duplicate rejection
    workoutActions.createTemplate({ name: '胸推', equipment: 'cable', stepKg: 5 });

    // Start live active workout with dumbbell:卧推
    workoutActions.startBlankSession('Today');
    const addedLive = workoutActions.addExerciseFromTemplate('dumbbell:卧推')!;
    workoutActions.setWeightExact(addedLive.id, 20, 'per_hand');

    // 1. In-place edit (stepKg + weightBasis, same ID)
    const inPlace = workoutActions.updateTemplate('dumbbell:卧推', {
      name: '卧推',
      equipment: 'dumbbell',
      weightBasis: 'total',
      stepKg: 4,
    });
    expect(inPlace.ok).toBe(true);
    if (!inPlace.ok) throw new Error('expected ok');
    expect(inPlace.template.id).toBe('dumbbell:卧推');
    expect(inPlace.template.stepKg).toBe(4);
    expect(selectActiveSession(useWorkoutStore.getState())!.exercises[0]!.weightBasis).toBe('total');

    // 2. Duplicate target rejected
    expect(workoutActions.updateTemplate('dumbbell:卧推', { name: '胸推', equipment: 'cable', stepKg: 5 })).toEqual({
      ok: false,
      error: 'duplicate',
    });

    // 3. Rename + equipment migration: dumbbell:卧推 -> barbell:平板卧推
    const migrated = workoutActions.updateTemplate('dumbbell:卧推', {
      name: '平板卧推',
      equipment: 'barbell',
      stepKg: 2.5,
    });
    expect(migrated.ok).toBe(true);
    if (!migrated.ok) throw new Error('expected ok');
    expect(migrated.template.id).toBe('barbell:平板卧推');

    const catalog = useWorkoutStore.getState().catalog;
    const oldTombstone = catalog.templates.find((t) => t.id === 'dumbbell:卧推');
    expect(oldTombstone?.archived).toBe(true);
    expect(oldTombstone!.updatedAt).toBeGreaterThan(oldTpl.updatedAt);

    // Multi-device LWW merge with stale remote holding old unarchived template MUST NOT resurrect old ID
    const staleRemote: ExerciseCatalogFile = {
      schemaVersion: 1,
      updatedAt: oldTpl.updatedAt,
      templates: [oldTpl],
    };
    const mergedForward = mergeCatalog(catalog, staleRemote);
    const mergedReverse = mergeCatalog(staleRemote, catalog);
    expect(mergedForward.templates.find((t) => t.id === 'dumbbell:卧推')?.archived).toBe(true);
    expect(mergedReverse.templates.find((t) => t.id === 'dumbbell:卧推')?.archived).toBe(true);
    expect(mergedForward.templates.find((t) => t.id === 'barbell:平板卧推')?.archived).toBe(false);

    // Live active session exercise updated in place while keeping sets
    const liveEx = selectActiveSession(useWorkoutStore.getState())!.exercises[0]!;
    expect(liveEx.templateId).toBe('barbell:平板卧推');
    expect(liveEx.name).toBe('平板卧推');
    expect(liveEx.equipment).toBe('barbell');
    expect(liveEx.weightBasis).toBe('total');
    expect(liveEx.sets[0]!.weightKg).toBe(20);

    // Past completed session stays immutable
    const pastAfter = useWorkoutStore.getState().logs[pastMonth]!.sessions.find((s) => s.id === pastSess.id)!;
    expect(pastAfter.exercises[0]!.templateId).toBe('dumbbell:卧推');
    expect(pastAfter.exercises[0]!.name).toBe('卧推');
    expect(pastAfter.exercises[0]!.equipment).toBe('dumbbell');
  });

  it('deleteTemplate soft-deletes with tombstone that survives mergeCatalog against older remote', async () => {
    await workoutActions.hydrate();
    const res = workoutActions.createTemplate({ name: '侧平举', equipment: 'dumbbell' });
    if (!res.ok) throw new Error('expected ok');
    const createdCopy = { ...res.template };

    expect(workoutActions.deleteTemplate(createdCopy.id)).toBe(true);
    expect(workoutActions.deleteTemplate(createdCopy.id)).toBe(false); // already archived

    const localCat = useWorkoutStore.getState().catalog;
    const staleRemote: ExerciseCatalogFile = {
      schemaVersion: 1,
      updatedAt: createdCopy.updatedAt,
      templates: [createdCopy],
    };
    expect(mergeCatalog(staleRemote, localCat).templates.find((t) => t.id === createdCopy.id)?.archived).toBe(true);
  });

  it('reorderExercise & moveExercise reorder live and unlocked history workouts, preserve focus, and block read-only states', async () => {
    await workoutActions.hydrate();
    const sess = workoutActions.startBlankSession('Order Test')!;
    const ex1 = workoutActions.createTemplateAndAdd('卧推', 'barbell')!.exercise;
    const ex2 = workoutActions.createTemplateAndAdd('划船', 'barbell')!.exercise;
    const ex3 = workoutActions.createTemplateAndAdd('推举', 'dumbbell')!.exercise;

    workoutActions.focusSet(ex2.id, 1);

    expect(workoutActions.moveExercise(ex1.id, -1)).toBe(false); // already first
    expect(workoutActions.moveExercise(ex3.id, 1)).toBe(false); // already last
    expect(workoutActions.reorderExercise(0, 0)).toBe(false); // no-op
    expect(workoutActions.reorderExercise(-1, 2)).toBe(false); // out of bounds

    expect(workoutActions.moveExercise(ex3.id, -1)).toBe(true);
    expect(selectActiveSession(useWorkoutStore.getState())!.exercises.map((e) => e.id)).toEqual([ex1.id, ex3.id, ex2.id]);
    // Expanded + focus map follow exercise IDs across moves
    expect(useWorkoutStore.getState().expandedExerciseId).toBe(ex2.id);
    expect(useWorkoutStore.getState().focusedSetByExercise[ex2.id]).toBe(1);

    expect(workoutActions.reorderExercise(2, 0)).toBe(true);
    expect(selectActiveSession(useWorkoutStore.getState())!.exercises.map((e) => e.id)).toEqual([ex2.id, ex1.id, ex3.id]);

    // Finish session, open as read-only history -> blocked; unlock -> allowed + triggers RECENT.md write
    workoutActions.finishActiveSession('Order Test', '');
    workoutActions.openHistorySession(sess.id, true);
    expect(workoutActions.moveExercise(ex1.id, -1)).toBe(false);

    const dirtyEvents: Array<{ docKey: string; writeRecent?: boolean }> = [];
    const unsubDirty = onWorkoutDirty((docKey, opts) => {
      dirtyEvents.push({ docKey, writeRecent: opts?.writeRecent });
    });
    try {
      workoutActions.setHistoryReadOnly(false);
      const month = monthFromDate(sess.date);
      expect(workoutActions.moveExercise(ex1.id, -1)).toBe(true);
      await waitForPendingPersists();
      expect(
        useWorkoutStore
          .getState()
          .logs[month]!.sessions.find((s) => s.id === sess.id)!
          .exercises.map((e) => e.id),
      ).toEqual([ex1.id, ex2.id, ex3.id]);
      expect(dirtyEvents.some((ev) => ev.docKey === monthToDocKey(month) && ev.writeRecent === true)).toBe(true);
    } finally {
      unsubDirty();
    }

    // Read-only tab blocks live reorder
    useWorkoutStore.setState({ isReadOnlyTab: true });
    expect(workoutActions.reorderExercise(0, 1)).toBe(false);
  });

  it('finishActiveSession defaults to unarchived, supports explicit archive, and archive/unarchive/delete maintain LWW & expired invariants', async () => {
    await workoutActions.hydrate();
    const dirtyEvents: Array<{ docKey: string; writeRecent?: boolean }> = [];
    const unsubDirty = onWorkoutDirty((docKey, opts) => {
      dirtyEvents.push({ docKey, writeRecent: opts?.writeRecent });
    });

    try {
      // 1. Default finish does NOT archive
      const s1 = workoutActions.startBlankSession('Leg Day')!;
      workoutActions.createTemplateAndAdd('深蹲', 'barbell');
      const done1 = workoutActions.finishActiveSession('Leg Day', 'good')!;
      expect(done1.status).toBe('completed');
      expect(isSessionArchived(done1)).toBe(false);
      expect(done1.archivedAt).toBeUndefined();

      // 2. Explicit finish with { archive: true } archives immediately
      workoutActions.startBlankSession('Cardio')!;
      const done2 = workoutActions.finishActiveSession('Cardio', '', { archive: true })!;
      expect(done2.status).toBe('completed');
      expect(isSessionArchived(done2)).toBe(true);
      expect(typeof done2.archivedAt).toBe('number');

      // 3. Archive & unarchive existing session with monotonic updatedAt and LWW safety
      const archived1 = workoutActions.archiveSession(s1.id)!;
      expect(isSessionArchived(archived1)).toBe(true);
      expect(archived1.updatedAt).toBeGreaterThan(done1.updatedAt);

      const restored1 = workoutActions.unarchiveSession(s1.id)!;
      expect(isSessionArchived(restored1)).toBe(false);
      expect(restored1.archivedAt).toBeNull();
      expect(restored1.updatedAt).toBeGreaterThan(archived1.updatedAt);

      // LWW merge with stale remote holding archived version keeps restored state
      const month = monthFromDate(s1.date);
      const localFile = useWorkoutStore.getState().logs[month]!;
      const staleRemote: MonthlyWorkoutLogFile = {
        schemaVersion: 1,
        month,
        updatedAt: archived1.updatedAt,
        sessions: [archived1],
      };
      expect(isSessionArchived(mergeMonthlyLog(localFile, staleRemote).sessions.find((x) => x.id === s1.id))).toBe(
        false,
      );

      // 4. Archiving an expired (>3h idle) in_progress session finalizes status=completed so unarchiving never resurrects it as active
      const oldTs = Date.now() - ACTIVE_IDLE_MS - 60_000;
      const staleMonth = '2026-10';
      await putWorkoutDoc({
        id: workoutDocId(LOCAL_ONLY_OWNER, monthToDocKey(staleMonth)),
        ownerKey: LOCAL_ONLY_OWNER,
        docKey: monthToDocKey(staleMonth),
        content: JSON.stringify({
          schemaVersion: 1,
          month: staleMonth,
          updatedAt: oldTs,
          sessions: [
            {
              id: 'wk_expired_arch',
              date: '2026-10-12',
              tzOffsetMin: 480,
              startedAt: oldTs - 600_000,
              finishedAt: null,
              status: 'in_progress',
              exercises: [],
              updatedAt: oldTs,
            },
          ],
        }),
        dirty: 0,
        remoteSha256: null,
        needsReadBeforeWrite: false,
        updatedAt: oldTs,
      });
      await workoutActions.hydrate();
      const archivedStale = workoutActions.archiveSession('wk_expired_arch')!;
      expect(archivedStale.status).toBe('completed');
      expect(archivedStale.finishedAt).toBe(oldTs);
      const unarchivedStale = workoutActions.unarchiveSession('wk_expired_arch')!;
      expect(unarchivedStale.status).toBe('completed');
      expect(isSessionActive(unarchivedStale)).toBe(false);

      // 5. Deleting an active session clears active state & returns true; read-only tab blocks mutations
      const activeDiscard = workoutActions.startBlankSession('Accidental')!;
      const added = workoutActions.createTemplateAndAdd('卧推', 'barbell')!;
      workoutActions.completeFocusedSet(added.exercise.id);
      expect(useWorkoutStore.getState().restStartedAt).not.toBeNull();
      expect(workoutActions.deleteSession(activeDiscard.id)).toBe(true);
      expect(selectActiveSession(useWorkoutStore.getState())).toBeNull();
      expect(useWorkoutStore.getState().restStartedAt).toBeNull();

      await waitForPendingPersists();
      expect(dirtyEvents.some((ev) => ev.writeRecent === true)).toBe(true);

      useWorkoutStore.setState({ isReadOnlyTab: true });
      expect(workoutActions.archiveSession(s1.id)).toBeNull();
      expect(workoutActions.unarchiveSession(done2.id)).toBeNull();
      expect(workoutActions.deleteSession(s1.id)).toBe(false);
    } finally {
      unsubDirty();
    }
  });

  it('updateSessionExercise & replaceSessionExerciseWithTemplate modify exercises in active & unlocked history while preserving sets and linking existing templates', async () => {
    await workoutActions.hydrate();
    // Seed existing cable:直臂下压 template alongside dumbbell:直臂下压
    workoutActions.createTemplate({ name: '直臂下压', equipment: 'cable', stepKg: 5 });
    workoutActions.createTemplate({ name: '高位下拉', equipment: 'cable', stepKg: 5 });

    const sess = workoutActions.startBlankSession('Pull')!;
    const created = workoutActions.createTemplateAndAdd('直臂下压', 'dumbbell')!;
    const exId = created.exercise.id;
    workoutActions.setWeightExact(exId, 36, 'per_hand');
    workoutActions.completeFocusedSet(exId);

    // 1. Edit exercise equipment dumbbell -> cable where cable:直臂下压 ALREADY exists -> links cleanly without duplicate error, preserves old template & all sets
    const linked = workoutActions.updateSessionExercise(exId, {
      name: '直臂下压',
      equipment: 'cable',
      stepKg: 5,
    });
    expect(linked.ok).toBe(true);
    if (!linked.ok) throw new Error('expected ok');
    expect(linked.exercise.templateId).toBe('cable:直臂下压');
    expect(linked.exercise.equipment).toBe('cable');
    expect(linked.exercise.weightBasis).toBe('total');
    expect(linked.exercise.sets[0]!.weightKg).toBe(36);
    expect(linked.exercise.sets[0]!.done).toBe(true);
    // Old dumbbell template remains intact in catalog
    expect(
      useWorkoutStore.getState().catalog.templates.find((t) => t.id === 'dumbbell:直臂下压')?.archived,
    ).toBeFalsy();

    // 2. Replace exercise in place from library template -> preserves logged sets
    const replaced = workoutActions.replaceSessionExerciseWithTemplate(exId, 'cable:高位下拉')!;
    expect(replaced.id).toBe(exId);
    expect(replaced.templateId).toBe('cable:高位下拉');
    expect(replaced.name).toBe('高位下拉');
    expect(replaced.sets[0]!.weightKg).toBe(36);
    expect(replaced.sets[0]!.done).toBe(true);

    // 3. Assisted bodyweight (-15kg) switched to machine normalizes weight to positive 15kg
    const bw = workoutActions.createTemplateAndAdd('引体向上', 'bodyweight')!;
    workoutActions.setWeightExact(bw.exercise.id, -15);
    const toMachine = workoutActions.updateSessionExercise(bw.exercise.id, {
      name: '高位下拉机',
      equipment: 'machine',
      stepKg: 5,
    });
    expect(toMachine.ok).toBe(true);
    if (!toMachine.ok) throw new Error('expected ok');
    expect(toMachine.exercise.sets.every((st) => st.weightKg === 15)).toBe(true);

    // 4. Finish session -> read-only history blocks edit; unlocked history allows edit & updates RECENT.md
    workoutActions.finishActiveSession('Pull', '');
    workoutActions.openHistorySession(sess.id, true);
    expect(
      workoutActions.updateSessionExercise(exId, { name: '宽握下拉', equipment: 'cable', stepKg: 5 }),
    ).toEqual({ ok: false, error: 'readonly' });
    expect(workoutActions.replaceSessionExerciseWithTemplate(exId, 'cable:直臂下压')).toBeNull();

    const dirtyEvents: Array<{ docKey: string; writeRecent?: boolean }> = [];
    const unsubDirty = onWorkoutDirty((docKey, opts) => {
      dirtyEvents.push({ docKey, writeRecent: opts?.writeRecent });
    });
    try {
      workoutActions.setHistoryReadOnly(false);
      const histEdit = workoutActions.updateSessionExercise(exId, {
        name: '宽握下拉',
        equipment: 'cable',
        stepKg: 2.5,
      });
      expect(histEdit.ok).toBe(true);
      await waitForPendingPersists();
      const month = monthFromDate(sess.date);
      const savedSess = useWorkoutStore.getState().logs[month]!.sessions.find((x) => x.id === sess.id)!;
      expect(savedSess.exercises.find((e) => e.id === exId)?.name).toBe('宽握下拉');
      expect(savedSess.exercises.find((e) => e.id === exId)?.sets[0]?.done).toBe(true);
      expect(dirtyEvents.some((ev) => ev.docKey === monthToDocKey(month) && ev.writeRecent === true)).toBe(true);
    } finally {
      unsubDirty();
    }

    // 5. Reviving an archived catalog template via updateSessionExercise preserves active sets and sets archived=false
    workoutActions.closeHistorySession();
    const archTplRes = workoutActions.createTemplate({ name: '老动作', equipment: 'barbell', stepKg: 2.5 });
    if (!archTplRes.ok) throw new Error('expected ok');
    workoutActions.deleteTemplate(archTplRes.template.id);
    expect(useWorkoutStore.getState().catalog.templates.find((t) => t.id === 'barbell:老动作')?.archived).toBe(true);

    workoutActions.startBlankSession('Revive Test');
    const live = workoutActions.createTemplateAndAdd('临时动作', 'dumbbell')!.exercise;
    const revived = workoutActions.updateSessionExercise(live.id, {
      name: '老动作',
      equipment: 'barbell',
      stepKg: 5,
    });
    expect(revived.ok).toBe(true);
    const revivedTpl = useWorkoutStore.getState().catalog.templates.find((t) => t.id === 'barbell:老动作');
    expect(revivedTpl?.archived).toBe(false);
    expect(revivedTpl?.stepKg).toBe(5);
  });

  it('pullSingleDoc waits for pending persists and synchronous baseSha capture prevents silent CAS overwrite', async () => {
    await kvSet('workout_owner_key', 'ws_race');
    await workoutActions.hydrate();
    const s1 = workoutActions.startBlankSession('Local Race')!;
    const month = monthFromDate(s1.date);
    const docKey = monthToDocKey(month);
    const logPath = `workouts/logs/${month}.json`;
    workoutActions.finishActiveSession('Local Race', '');
    await waitForPendingPersists();

    // Queue a local archive write and immediately invoke pullSingleDoc returning a remote session on sha2
    workoutActions.archiveSession(s1.id);
    const remoteLog: MonthlyWorkoutLogFile = {
      schemaVersion: 1,
      month,
      updatedAt: s1.updatedAt + 50,
      sessions: [
        {
          id: 'wk_remote_other',
          date: s1.date,
          tzOffsetMin: 480,
          startedAt: s1.startedAt - 20_000,
          finishedAt: s1.startedAt - 10_000,
          status: 'completed',
          title: 'Remote Session',
          exercises: [],
          updatedAt: s1.updatedAt + 50,
        },
      ],
    };
    vi.spyOn(kesoku, 'rpc').mockImplementation(async (type, payload) => {
      if (type === 'workspace.read' && payload.rel_path === logPath) {
        return {
          rel_path: logPath,
          name: `${month}.json`,
          kind: 'text',
          mime: 'application/json',
          content: JSON.stringify(remoteLog),
          sha256: '7'.repeat(64),
        };
      }
      throw new RpcError('NOT_FOUND', 'missing');
    });

    const pullRes = await workoutSync.pullSingleDoc('ws_race', docKey);
    expect(pullRes).toEqual({ ok: true, remoteSha256: '7'.repeat(64) });
    const mergedIds = useWorkoutStore.getState().logs[month]!.sessions.map((x) => x.id).sort();
    expect(mergedIds).toEqual([s1.id, 'wk_remote_other'].sort());
    expect(isSessionArchived(useWorkoutStore.getState().logs[month]!.sessions.find((x) => x.id === s1.id))).toBe(true);
  });
});
