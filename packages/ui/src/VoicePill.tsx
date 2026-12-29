import { useEffect, useRef, useState } from 'react';
import { UiIcon } from './icons';
import { useT } from './i18n';

export interface VoicePillProps {
  /** Resolves the (signed) audio URL. Called on tap, or eagerly in the background when `preload` is set. */
  resolveUrl: (opts?: { forceRefresh?: boolean }) => Promise<string | null>;
  durationMs?: number;
  label?: string;
  className?: string;
  /** Test seam: audio element factory. */
  createAudio?: (url: string) => HTMLAudioElement;
  /** Backend TTS is still synthesizing: shows a clock icon + pending label; a tap queues playback for when it is ready. */
  pending?: boolean;
  /** Backend TTS failed: disabled alert pill. */
  failed?: boolean;
  /** Old session media file missing/expired on disk: soft muted badge; tapping re-checks via `forceRefresh`. */
  expired?: boolean;
  /**
   * Eagerly resolve the URL and buffer the audio bytes in memory (never plays). Default `false` so
   * surfaces such as role previews do not fetch anything on mount.
   */
  preload?: boolean;
  /** Changing this re-triggers the background preload (e.g. a placeholder became a ready URL). */
  preloadKey?: string;
}

type PillState = 'idle' | 'loading' | 'playing' | 'error';

let current: { stop: () => void } | null = null;

function fmt(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * Tap-to-play voice pill (▶ 0:04). Iron rule: playback starts ONLY from a user tap — never autoplay.
 * With `preload`, the URL is resolved and the clip buffered in the background so the tap plays instantly.
 * Only one pill plays at a time.
 */
export function VoicePill({
  resolveUrl,
  durationMs,
  label,
  className,
  createAudio,
  pending,
  failed,
  expired,
  preload = false,
  preloadKey,
}: VoicePillProps) {
  const t = useT();
  const [state, setState] = useState<PillState>('idle');
  const [elapsed, setElapsed] = useState(0);
  const [queuedPlay, setQueuedPlay] = useState(false);
  const [detectedMs, setDetectedMs] = useState<number | undefined>(undefined);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const prepPromiseRef = useRef<Promise<HTMLAudioElement> | null>(null);
  const selfRef = useRef<{ stop: () => void }>({ stop: () => {} });
  const resolveRef = useRef(resolveUrl);
  resolveRef.current = resolveUrl;
  const createRef = useRef(createAudio);
  createRef.current = createAudio;
  const aliveRef = useRef(true);
  /** Bumped when the clip identity (preloadKey) changes; stale in-flight prepares must not cache their audio. */
  const genRef = useRef(0);

  useEffect(() => {
    aliveRef.current = true;
    selfRef.current.stop = () => {
      audioRef.current?.pause();
      setState('idle');
      setElapsed(0);
      setQueuedPlay(false);
    };
    return () => {
      aliveRef.current = false;
      audioRef.current?.pause();
      audioRef.current = null;
      prepPromiseRef.current = null;
      if (current === selfRef.current) current = null;
    };
  }, []);

  /** Resolve + build the audio element once; concurrent callers share the in-flight promise. */
  function prepare(forceRefresh = false): Promise<HTMLAudioElement> {
    if (!forceRefresh && audioRef.current) return Promise.resolve(audioRef.current);
    if (!forceRefresh && prepPromiseRef.current) return prepPromiseRef.current;
    const gen = genRef.current;
    const p = (async () => {
      const url = await resolveRef.current(forceRefresh ? { forceRefresh: true } : undefined);
      if (!url) throw new Error('no url');
      const stale = gen !== genRef.current;
      if (!stale && audioRef.current) return audioRef.current;
      const make = createRef.current;
      const audio = make ? make(url) : new Audio(url);
      audio.preload = 'auto';
      audio.onloadedmetadata = () => {
        if (aliveRef.current && Number.isFinite(audio.duration) && audio.duration > 0) setDetectedMs(Math.round(audio.duration * 1000));
      };
      audio.ontimeupdate = () => aliveRef.current && setElapsed((audio.currentTime || 0) * 1000);
      audio.onended = () => {
        if (!aliveRef.current) return;
        setState('idle');
        setElapsed(0);
        if (current === selfRef.current) current = null;
      };
      // A clip resolved for a previous preloadKey is never cached (the next tap resolves the new clip).
      if (!stale) audioRef.current = audio;
      try {
        audio.load?.();
      } catch {
        /* buffering is best-effort */
      }
      return audio;
    })();
    prepPromiseRef.current = p;
    p.then(
      () => {
        if (prepPromiseRef.current === p) prepPromiseRef.current = null;
      },
      () => {
        if (prepPromiseRef.current === p) prepPromiseRef.current = null;
      },
    );
    return p;
  }

  // A new preloadKey means a different clip (other role / voice preset / ready URL): drop the cached audio so
  // the next tap never replays the previous clip. A tap in progress (loading / playing) is left alone.
  const stateRef = useRef(state);
  stateRef.current = state;
  const lastKey = useRef(preloadKey);
  useEffect(() => {
    if (lastKey.current === preloadKey) return;
    lastKey.current = preloadKey;
    if (stateRef.current === 'playing' || stateRef.current === 'loading') return;
    genRef.current += 1;
    audioRef.current?.pause();
    audioRef.current = null;
    prepPromiseRef.current = null;
    setDetectedMs(undefined);
    setElapsed(0);
    setState('idle');
  }, [preloadKey]);

  // Background preload: resolve + buffer, never play.
  useEffect(() => {
    if (!preload || pending || failed || expired || audioRef.current) return;
    prepare().catch(() => {
      /* a tap will retry */
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preload, pending, failed, expired, preloadKey]);

  async function play(forceRefresh = false) {
    if (current && current !== selfRef.current) current.stop();
    current = selfRef.current;
    setState(!forceRefresh && audioRef.current ? 'playing' : 'loading');
    try {
      const audio = await prepare(forceRefresh);
      if (!aliveRef.current) return;
      if (current !== selfRef.current) return setState('idle'); // another pill took over meanwhile
      await audio.play();
      if (aliveRef.current) setState('playing');
    } catch {
      if (aliveRef.current) setState('error');
    }
  }

  // Queued tap while synthesizing → play as soon as the clip is ready (this is the user's tap, deferred).
  const wasPending = useRef(pending);
  useEffect(() => {
    const was = wasPending.current;
    wasPending.current = pending;
    if (was && !pending && queuedPlay) {
      setQueuedPlay(false);
      if (!failed && !expired) void play();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending, failed, expired, queuedPlay]);

  function onClick() {
    if (failed) return;
    if (pending) {
      if (queuedPlay) {
        setQueuedPlay(false);
        if (current === selfRef.current) current = null;
        return;
      }
      if (current && current !== selfRef.current) current.stop();
      current = selfRef.current;
      setQueuedPlay(true);
      return;
    }
    if (state === 'playing') {
      selfRef.current.stop();
      if (current === selfRef.current) current = null;
      return;
    }
    if (state === 'loading') return;
    void play(Boolean(expired));
  }

  const view: 'failed' | 'expired' | 'queued' | 'pending' | PillState = failed
    ? 'failed'
    : expired && state !== 'loading' && state !== 'playing'
      ? 'expired'
      : pending
        ? queuedPlay
          ? 'queued'
          : 'pending'
        : state;
  const total = durationMs ?? detectedMs ?? 0;
  const text =
    view === 'failed'
      ? t('voice.failed')
      : view === 'expired'
        ? t('media.expired')
        : view === 'queued'
          ? t('voice.queued')
          : view === 'pending'
            ? t('voice.pending')
            : view === 'playing'
              ? fmt(elapsed)
              : total
                ? fmt(total)
                : (label ?? '');
  const icon =
    view === 'failed' ? (
      <UiIcon name="alert" size={14} styleVariant="line" />
    ) : view === 'expired' || view === 'error' ? (
      <UiIcon name="refresh" size={14} styleVariant="line" />
    ) : view === 'queued' || view === 'pending' || view === 'loading' ? (
      <UiIcon name="clock" size={14} styleVariant="line" />
    ) : view === 'playing' ? (
      <UiIcon name="pause" size={13} styleVariant="line" />
    ) : (
      <UiIcon name="play" size={13} styleVariant="line" />
    );
  const aria =
    view === 'failed'
      ? t('voice.ariaFailed')
      : view === 'expired'
        ? t('media.expired')
        : view === 'pending'
          ? t('voice.ariaPending')
          : view === 'queued'
            ? t('voice.ariaQueued')
            : view === 'playing'
              ? t('voice.ariaPlaying')
              : t('voice.ariaPlay');
  return (
    <button
      type="button"
      className={['k-voice', `is-${view}`, view === 'expired' && 'k-vp-expired', className].filter(Boolean).join(' ')}
      aria-label={aria}
      data-state={view}
      disabled={view === 'failed'}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
    >
      <span className="k-voice-icon" aria-hidden>
        {icon}
      </span>
      {view !== 'failed' && view !== 'expired' && view !== 'pending' && view !== 'queued' && (
        <span className="k-wave" aria-hidden>
          <i />
          <i />
          <i />
          <i />
        </span>
      )}
      {text && <span className="k-voice-time">{text}</span>}
    </button>
  );
}
