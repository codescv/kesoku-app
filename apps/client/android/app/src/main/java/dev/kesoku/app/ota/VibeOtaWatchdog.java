package dev.kesoku.app.ota;

import java.util.Objects;

/**
 * Pure-Java startup watchdog state machine for unconfirmed OTA web bundles.
 *
 * <p>Tracks foreground confirmation budget across Activity lifecycle transitions
 * ({@link #arm(long)}, {@link #pause()}, {@link #resume()}, {@link #disarm()}) without any
 * Android framework dependency so all timing, pause/resume, recursive fallback re-arm, and stale
 * callback paths are deterministically unit-testable on the JVM.
 */
public final class VibeOtaWatchdog {
    /** Monotonic clock source (wired to {@code SystemClock.elapsedRealtime()} on Android). */
    public interface Clock {
        long elapsedRealtimeMs();
    }

    /** Delayed task scheduler (wired to {@code Handler.postDelayed/removeCallbacks} on Android). */
    public interface Scheduler {
        void schedule(Runnable task, long delayMs);

        void cancel(Runnable task);
    }

    private final Clock clock;
    private final Scheduler scheduler;
    private final Runnable onTimeout;
    private final Object lock = new Object();

    private boolean armed = false;
    private boolean paused = false;
    private long remainingMs = 0L;
    private long armedAtMs = 0L;
    private long generation = 0L;
    private Runnable scheduledTask = null;

    public VibeOtaWatchdog(Clock clock, Scheduler scheduler, Runnable onTimeout) {
        this.clock = Objects.requireNonNull(clock, "clock");
        this.scheduler = Objects.requireNonNull(scheduler, "scheduler");
        this.onTimeout = Objects.requireNonNull(onTimeout, "onTimeout");
    }

    /**
     * Arms (or re-arms) the watchdog with a fresh timeout budget.
     * Cancels any previously scheduled handle without zeroing the new timeout, and advances the
     * generation token so any stale already-queued callback is ignored.
     */
    public void arm(long timeoutMs) {
        long delayMs = Math.max(1L, timeoutMs);
        Runnable toCancel;
        Runnable toSchedule;
        synchronized (lock) {
            toCancel = scheduledTask;
            final long token = ++generation;
            armed = true;
            paused = false;
            remainingMs = delayMs;
            armedAtMs = clock.elapsedRealtimeMs();
            toSchedule = () -> fireIfCurrent(token);
            scheduledTask = toSchedule;
        }
        if (toCancel != null) {
            scheduler.cancel(toCancel);
        }
        scheduler.schedule(toSchedule, delayMs);
    }

    /**
     * Suspends an armed watchdog while the host Activity leaves the foreground (e.g.
     * {@code onStop()}). Cancels the pending handle and preserves remaining foreground budget
     * (clamped {@code >= 0}) for {@link #resume()}.
     */
    public void pause() {
        Runnable toCancel;
        synchronized (lock) {
            if (!armed) {
                return;
            }
            toCancel = scheduledTask;
            scheduledTask = null;
            generation++;
            long elapsed = Math.max(0L, clock.elapsedRealtimeMs() - armedAtMs);
            remainingMs = Math.max(0L, remainingMs - elapsed);
            armed = false;
            paused = true;
            armedAtMs = 0L;
        }
        if (toCancel != null) {
            scheduler.cancel(toCancel);
        }
    }

    /**
     * Resumes a paused watchdog when the host Activity returns to the foreground (e.g.
     * {@code onStart()}), scheduling with the preserved remaining budget without resetting or
     * zeroing it. No-op when disarmed or already armed.
     */
    public void resume() {
        Runnable toSchedule;
        long delayMs;
        synchronized (lock) {
            if (!paused) {
                return;
            }
            final long token = ++generation;
            delayMs = Math.max(0L, remainingMs);
            armed = true;
            paused = false;
            armedAtMs = clock.elapsedRealtimeMs();
            toSchedule = () -> fireIfCurrent(token);
            scheduledTask = toSchedule;
        }
        scheduler.schedule(toSchedule, delayMs);
    }

    /**
     * Disarms the watchdog permanently until a future {@link #arm(long)} call (e.g. on
     * {@code notifyAppReady()}, fallback exhaustion, or {@code onDestroy()}).
     */
    public void disarm() {
        Runnable toCancel;
        synchronized (lock) {
            toCancel = scheduledTask;
            scheduledTask = null;
            generation++;
            armed = false;
            paused = false;
            remainingMs = 0L;
            armedAtMs = 0L;
        }
        if (toCancel != null) {
            scheduler.cancel(toCancel);
        }
    }

    /** Returns the remaining foreground timeout budget in milliseconds. */
    public long remainingMs() {
        synchronized (lock) {
            if (armed) {
                long elapsed = Math.max(0L, clock.elapsedRealtimeMs() - armedAtMs);
                return Math.max(0L, remainingMs - elapsed);
            }
            if (paused) {
                return remainingMs;
            }
            return 0L;
        }
    }

    /** Returns {@code true} when a timeout callback is actively scheduled. */
    public boolean isArmed() {
        synchronized (lock) {
            return armed;
        }
    }

    /** Returns {@code true} when paused in background with preserved budget awaiting {@link #resume()}. */
    public boolean isPaused() {
        synchronized (lock) {
            return paused;
        }
    }

    private void fireIfCurrent(long token) {
        synchronized (lock) {
            if (generation != token || !armed || paused) {
                return;
            }
            generation++;
            armed = false;
            paused = false;
            remainingMs = 0L;
            armedAtMs = 0L;
            scheduledTask = null;
        }
        onTimeout.run();
    }
}
