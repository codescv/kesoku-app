package dev.kesoku.app.ota;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.Test;

public class VibeOtaWatchdogTest {
    private static final class FakeClock implements VibeOtaWatchdog.Clock {
        private long nowMs;

        FakeClock(long initialMs) {
            this.nowMs = initialMs;
        }

        @Override
        public long elapsedRealtimeMs() {
            return nowMs;
        }

        void advanceBy(long deltaMs) {
            nowMs += deltaMs;
        }
    }

    private static final class ScheduledCall {
        final Runnable task;
        final long delayMs;
        final long fireAtMs;
        boolean cancelled;
        boolean executed;

        ScheduledCall(Runnable task, long delayMs, long fireAtMs) {
            this.task = task;
            this.delayMs = delayMs;
            this.fireAtMs = fireAtMs;
        }
    }

    private static final class FakeScheduler implements VibeOtaWatchdog.Scheduler {
        private final FakeClock clock;
        final List<ScheduledCall> calls = new ArrayList<>();

        FakeScheduler(FakeClock clock) {
            this.clock = clock;
        }

        @Override
        public void schedule(Runnable task, long delayMs) {
            calls.add(new ScheduledCall(task, delayMs, clock.elapsedRealtimeMs() + delayMs));
        }

        @Override
        public void cancel(Runnable task) {
            for (ScheduledCall call : calls) {
                if (call.task == task) {
                    call.cancelled = true;
                }
            }
        }

        ScheduledCall lastCall() {
            return calls.get(calls.size() - 1);
        }

        void advanceAndRunDue(long deltaMs) {
            clock.advanceBy(deltaMs);
            runDue();
        }

        void runDue() {
            // Snapshot current size so newly re-armed future tasks stay queued cleanly.
            int limit = calls.size();
            for (int i = 0; i < limit; i++) {
                ScheduledCall call = calls.get(i);
                if (!call.cancelled && !call.executed && call.fireAtMs <= clock.elapsedRealtimeMs()) {
                    call.executed = true;
                    call.task.run();
                }
            }
        }
    }

    @Test
    public void coldLaunchArmSchedulesExactTimeoutAndDoesNotFireEarly() {
        FakeClock clock = new FakeClock(1_000L);
        FakeScheduler scheduler = new FakeScheduler(clock);
        AtomicInteger timeouts = new AtomicInteger(0);
        VibeOtaWatchdog watchdog = new VibeOtaWatchdog(clock, scheduler, timeouts::incrementAndGet);

        watchdog.arm(VibeOtaConfig.DEFAULT_WATCHDOG_TIMEOUT_MS);

        assertTrue(watchdog.isArmed());
        assertFalse(watchdog.isPaused());
        assertEquals(10_000L, watchdog.remainingMs());
        assertEquals(1, scheduler.calls.size());
        assertEquals(10_000L, scheduler.lastCall().delayMs);

        // Simulating Activity onCreate() -> onStart(): resume() while already armed is a no-op.
        watchdog.resume();
        assertEquals(1, scheduler.calls.size());
        assertFalse(scheduler.lastCall().cancelled);

        // Advancing 9,999 ms must not fire timeout early.
        scheduler.advanceAndRunDue(9_999L);
        assertEquals(0, timeouts.get());
        assertTrue(watchdog.isArmed());
        assertEquals(1L, watchdog.remainingMs());

        // Advancing final 1 ms triggers rollback timeout exactly once.
        scheduler.advanceAndRunDue(1L);
        assertEquals(1, timeouts.get());
        assertFalse(watchdog.isArmed());
        assertFalse(watchdog.isPaused());
        assertEquals(0L, watchdog.remainingMs());
    }

    @Test
    public void disarmBeforeTimeoutCancelsHandleAndPreventsRollback() {
        FakeClock clock = new FakeClock(5_000L);
        FakeScheduler scheduler = new FakeScheduler(clock);
        AtomicInteger timeouts = new AtomicInteger(0);
        VibeOtaWatchdog watchdog = new VibeOtaWatchdog(clock, scheduler, timeouts::incrementAndGet);

        watchdog.arm(10_000L);
        scheduler.advanceAndRunDue(2_500L);
        assertEquals(0, timeouts.get());

        // Simulating notifyAppReady().
        watchdog.disarm();
        assertFalse(watchdog.isArmed());
        assertFalse(watchdog.isPaused());
        assertEquals(0L, watchdog.remainingMs());
        assertTrue(scheduler.lastCall().cancelled);

        // Past original deadline and across subsequent onStart() resume, timeout never fires.
        scheduler.advanceAndRunDue(20_000L);
        watchdog.resume();
        scheduler.advanceAndRunDue(20_000L);
        assertEquals(0, timeouts.get());
        assertEquals(1, scheduler.calls.size());
    }

    @Test
    public void timeoutInvokesRollbackOnceAndSupportsRecursiveFallbackRearmWithFullDelay() {
        FakeClock clock = new FakeClock(1_000L);
        FakeScheduler scheduler = new FakeScheduler(clock);
        AtomicInteger timeouts = new AtomicInteger(0);
        final VibeOtaWatchdog[] holder = new VibeOtaWatchdog[1];
        holder[0] = new VibeOtaWatchdog(clock, scheduler, () -> {
            int count = timeouts.incrementAndGet();
            if (count == 1) {
                // Fallback OTA bundle needs confirmation -> recursively re-arm full 10s budget.
                holder[0].arm(VibeOtaConfig.DEFAULT_WATCHDOG_TIMEOUT_MS);
            }
        });
        VibeOtaWatchdog watchdog = holder[0];

        watchdog.arm(VibeOtaConfig.DEFAULT_WATCHDOG_TIMEOUT_MS);
        assertEquals(10_000L, scheduler.calls.get(0).delayMs);

        // First timeout fires at 10,000 ms and re-arms with exact 10,000 ms (never 0 ms).
        scheduler.advanceAndRunDue(10_000L);
        assertEquals(1, timeouts.get());
        assertTrue(watchdog.isArmed());
        assertFalse(watchdog.isPaused());
        assertEquals(10_000L, watchdog.remainingMs());
        assertEquals(2, scheduler.calls.size());
        assertEquals(10_000L, scheduler.calls.get(1).delayMs);

        // Fallback bundle is still protected for the full 10,000 ms.
        scheduler.advanceAndRunDue(9_999L);
        assertEquals(1, timeouts.get());
        assertTrue(watchdog.isArmed());

        // Fallback bundle times out -> exhausted, falls back to bundled assets and stays disarmed.
        scheduler.advanceAndRunDue(1L);
        assertEquals(2, timeouts.get());
        assertFalse(watchdog.isArmed());
        assertFalse(watchdog.isPaused());
        assertEquals(0L, watchdog.remainingMs());
    }

    @Test
    public void pauseAfter3500MsAndResumeSchedulesExactRemaining6500Ms() {
        FakeClock clock = new FakeClock(10_000L);
        FakeScheduler scheduler = new FakeScheduler(clock);
        AtomicInteger timeouts = new AtomicInteger(0);
        VibeOtaWatchdog watchdog = new VibeOtaWatchdog(clock, scheduler, timeouts::incrementAndGet);

        watchdog.arm(10_000L);
        assertEquals(10_000L, scheduler.calls.get(0).delayMs);

        // Foreground for 3,500 ms, then Activity enters onStop().
        scheduler.advanceAndRunDue(3_500L);
        watchdog.pause();
        assertTrue(scheduler.calls.get(0).cancelled);
        assertFalse(watchdog.isArmed());
        assertTrue(watchdog.isPaused());
        assertEquals(6_500L, watchdog.remainingMs());

        // Spend 60,000 ms in background: budget must not tick down or fire.
        scheduler.advanceAndRunDue(60_000L);
        assertEquals(0, timeouts.get());
        assertTrue(watchdog.isPaused());
        assertEquals(6_500L, watchdog.remainingMs());

        // Activity returns to onStart(): resume must schedule exact 6,500 ms (not 0 ms, not 10,000 ms).
        watchdog.resume();
        assertTrue(watchdog.isArmed());
        assertFalse(watchdog.isPaused());
        assertEquals(6_500L, watchdog.remainingMs());
        assertEquals(2, scheduler.calls.size());
        assertEquals(6_500L, scheduler.calls.get(1).delayMs);

        // Must not fire before 6,500 ms elapse in foreground.
        scheduler.advanceAndRunDue(6_499L);
        assertEquals(0, timeouts.get());
        assertEquals(1L, watchdog.remainingMs());

        // Fires right at 6,500 ms.
        scheduler.advanceAndRunDue(1L);
        assertEquals(1, timeouts.get());
        assertFalse(watchdog.isArmed());
        assertEquals(0L, watchdog.remainingMs());
    }

    @Test
    public void disarmWhilePausedPreventsLaterResumeAndExpiredPauseFiresOnResume() {
        FakeClock clock = new FakeClock(1_000L);
        FakeScheduler scheduler = new FakeScheduler(clock);
        AtomicInteger timeouts = new AtomicInteger(0);
        VibeOtaWatchdog watchdog = new VibeOtaWatchdog(clock, scheduler, timeouts::incrementAndGet);

        // 1. Disarm while paused cancels resumed scheduling.
        watchdog.arm(10_000L);
        clock.advanceBy(2_000L);
        watchdog.pause();
        assertTrue(watchdog.isPaused());
        assertEquals(8_000L, watchdog.remainingMs());

        watchdog.disarm();
        assertFalse(watchdog.isArmed());
        assertFalse(watchdog.isPaused());
        assertEquals(0L, watchdog.remainingMs());

        watchdog.resume();
        assertFalse(watchdog.isArmed());
        assertEquals(1, scheduler.calls.size());

        // 2. If foreground budget was already exhausted before pause(), remaining clamps to 0 and
        // fires on foreground resume rather than silently dropping the watchdog.
        watchdog.arm(10_000L);
        clock.advanceBy(11_000L);
        watchdog.pause();
        assertTrue(watchdog.isPaused());
        assertEquals(0L, watchdog.remainingMs());
        assertEquals(0, timeouts.get());

        watchdog.resume();
        assertEquals(0L, scheduler.lastCall().delayMs);
        scheduler.runDue();
        assertEquals(1, timeouts.get());
    }

    @Test
    public void staleQueuedCallbacksFromBeforeDisarmRearmOrPauseAreIgnored() {
        FakeClock clock = new FakeClock(1_000L);
        FakeScheduler scheduler = new FakeScheduler(clock);
        AtomicInteger timeouts = new AtomicInteger(0);
        VibeOtaWatchdog watchdog = new VibeOtaWatchdog(clock, scheduler, timeouts::incrementAndGet);

        // 1. Stale callback after disarm() is ignored.
        watchdog.arm(10_000L);
        Runnable firstTask = scheduler.lastCall().task;
        watchdog.disarm();
        firstTask.run();
        assertEquals(0, timeouts.get());

        // 2. Stale callback from superseded arm() is ignored and does not disturb active arm().
        watchdog.arm(10_000L);
        Runnable supersededTask = scheduler.lastCall().task;
        watchdog.arm(8_000L);
        Runnable currentTask = scheduler.lastCall().task;
        assertEquals(8_000L, scheduler.lastCall().delayMs);

        supersededTask.run();
        assertEquals(0, timeouts.get());
        assertTrue(watchdog.isArmed());
        assertEquals(8_000L, watchdog.remainingMs());

        // 3. Stale callback invoked while paused is ignored.
        clock.advanceBy(2_000L);
        watchdog.pause();
        currentTask.run();
        assertEquals(0, timeouts.get());
        assertTrue(watchdog.isPaused());
        assertEquals(6_000L, watchdog.remainingMs());

        // 4. Duplicate invocation of the same live callback only fires once.
        watchdog.resume();
        Runnable resumedTask = scheduler.lastCall().task;
        resumedTask.run();
        resumedTask.run();
        assertEquals(1, timeouts.get());
    }

    @Test
    public void nonPositiveTimeoutClampsToAtLeastOneMillisecond() {
        FakeClock clock = new FakeClock(1_000L);
        FakeScheduler scheduler = new FakeScheduler(clock);
        VibeOtaWatchdog watchdog = new VibeOtaWatchdog(clock, scheduler, () -> {});

        watchdog.arm(0L);
        assertEquals(1L, scheduler.lastCall().delayMs);
        assertEquals(1L, watchdog.remainingMs());

        watchdog.arm(-500L);
        assertEquals(1L, scheduler.lastCall().delayMs);
        assertEquals(1L, watchdog.remainingMs());
    }
}
