import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent } from 'react';
import { UiIcon, isImeEvent, modeMeta, useLocale, useT } from '@kesoku/ui';
import { kesoku } from '../../lib/client';
import { isImageMedia, putCachedImage } from '../../lib/mediaCache';
import { clampChoiceForWire, formatChoiceText, formatPickedMessage, MAX_WIRE_CHOICE_CHARS } from '../../lib/pick';
import { actions, appendDraftSnippets, useStore, type ComposerAction, type ComposerInsert } from '../../lib/store';
import { compressImage, HoldRecorder } from '../../lib/files';
import {
  STT_CLIENT_FLUSH_TIMEOUT_MS,
  STT_SEND_FLUSH_TIMEOUT_MS,
  SttSession,
  composeDictationDraft,
  joinSpeechSegment,
  type SttPhase,
} from '../../lib/sttClient';
import { MediaPickerSheet, type StagedPhoto } from './MediaPickerSheet';
import { formatQuotedMessage } from './SelectionQuote';

const MAX_ATTACHMENTS = 6;

function fmtSec(sec: number): string {
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
}

/**
 * Persistent bottom dock (Plan A: no tab bar): always-visible multi-line text box + media picker + voice + send.
 * travel_companion / translator / pokemon_assistant keep the keyboard box visible at all times (iron rule).
 */
export function Composer({ sessionId, modeId, readOnly, roleName }: { sessionId: string | null; modeId: string; readOnly?: boolean; roleName: string }) {
  const [text, setText] = useState('');
  const [files, setFiles] = useState<StagedPhoto[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recordSec, setRecordSec] = useState(0);
  const [sttPhase, setSttPhase] = useState<SttPhase>('idle');
  const [sttInterim, setSttInterim] = useState('');
  const [sttSec, setSttSec] = useState(0);
  const [busy, setBusy] = useState(false);
  const [stagingCount, setStagingCount] = useState(0);
  const online = useStore((s) => s.conn.status === 'online');
  const insert = useStore((s) => s.ui.composerInsert);
  const composerAction = useStore((s) => s.ui.composerAction);
  const quote = useStore((s) => s.ui.composerQuote);
  const pick = useStore((s) => s.ui.composerPick);
  const sessionItems = useStore((s) => (sessionId ? s.items[sessionId] : undefined));
  const activeQuote = quote && (!quote.sessionId || quote.sessionId === sessionId) ? quote : null;
  const pickMatchesSession = Boolean(pick && pick.items.length > 0 && sessionId && pick.sessionId === sessionId);
  const pickAnswered = useMemo(() => {
    if (!pickMatchesSession || !pick || !sessionItems?.length) return false;
    const qIdx = sessionItems.findIndex(
      (it) =>
        it.message_id === pick.questionMessageId ||
        it.key === pick.questionMessageId ||
        (it.kind === 'assistant' &&
          Array.isArray(it.segments) &&
          it.segments.some((seg) => seg.type === 'question' && seg.question_message_id === pick.questionMessageId)),
    );
    if (qIdx < 0) return false;
    if (sessionItems[qIdx]?.picked?.length) return true;
    return sessionItems.slice(qIdx + 1).some((it) => it.kind === 'user' && it.status !== 'failed');
  }, [pickMatchesSession, pick, sessionItems]);
  const activePick = pickMatchesSession && !pickAnswered ? pick : null;
  const locale = useLocale();
  const t = useT();
  const taRef = useRef<HTMLTextAreaElement>(null);
  const recRef = useRef<HoldRecorder | null>(null);
  const sttRef = useRef<SttSession | null>(null);
  const sttBarRef = useRef<HTMLDivElement>(null);
  const textRef = useRef(text);
  textRef.current = text;
  const sttAnchorRef = useRef<{ origDraft: string; prefix: string; suffix: string } | null>(null);
  const sttCommittedRef = useRef('');
  const sttInterimRef = useRef('');
  const sttHasFinalSinceInterimRef = useRef(false);
  const sttLastComposedRef = useRef<string | null>(null);
  const sttCancelledRef = useRef(false);
  const sttCaretPosRef = useRef<number | null>(null);
  const lastCaretRef = useRef<{ pos: number; valid: boolean }>({ pos: 0, valid: false });
  const finishDictationRef = useRef<(timeoutMs?: number) => Promise<void>>(async () => {});
  const filesRef = useRef<StagedPhoto[]>(files);
  filesRef.current = files;
  const sessionIdRef = useRef<string | null>(sessionId);
  sessionIdRef.current = sessionId;
  const readOnlyRef = useRef(Boolean(readOnly));
  readOnlyRef.current = Boolean(readOnly);
  const sessionScopeRef = useRef(0);
  const sendingRef = useRef(false);
  const lastPickFocusRef = useRef<number>(0);
  const lastInsertRef = useRef<ComposerInsert | null>(null);
  const lastActionRef = useRef<ComposerAction | null>(null);
  const prevSessionIdRef = useRef<string | null>(sessionId);
  const startRecordingRef = useRef<() => Promise<void>>(async () => {});
  const caretEndRef = useRef(false);
  const mountedRef = useRef(true);
  const meta = modeMeta(modeId, locale);

  const updateDraft = useCallback((next: string) => {
    textRef.current = next;
    setText(next);
  }, []);

  const clearDictationState = useCallback(() => {
    sttRef.current = null;
    sttAnchorRef.current = null;
    sttCommittedRef.current = '';
    sttInterimRef.current = '';
    sttHasFinalSinceInterimRef.current = false;
    sttLastComposedRef.current = null;
    if (mountedRef.current) {
      setSttPhase('idle');
      setSttInterim('');
      setSttSec(0);
    }
  }, []);

  const stopDictationSilently = useCallback(() => {
    const session = sttRef.current;
    if (!session) return;
    sttCancelledRef.current = true;
    clearDictationState();
    session.cancel();
  }, [clearDictationState]);

  const commitFallbackInterimIfNeeded = useCallback(() => {
    if (sttCancelledRef.current) return;
    const anchor = sttAnchorRef.current;
    if (!anchor) return;
    if (sttLastComposedRef.current !== null && textRef.current !== sttLastComposedRef.current) return;
    const pending = sttInterimRef.current.trim();
    if (!pending || sttHasFinalSinceInterimRef.current) return;
    const merged = joinSpeechSegment(sttCommittedRef.current, sttInterimRef.current);
    sttCommittedRef.current = merged;
    sttInterimRef.current = '';
    sttHasFinalSinceInterimRef.current = true;
    const { text: nextText, caretPos } = composeDictationDraft(anchor.prefix, merged, anchor.suffix);
    sttLastComposedRef.current = nextText;
    sttCaretPosRef.current = caretPos;
    lastCaretRef.current = { pos: caretPos, valid: true };
    updateDraft(nextText);
  }, [updateDraft]);

  const finishDictation = useCallback(
    async (timeoutMs = STT_CLIENT_FLUSH_TIMEOUT_MS) => {
      const session = sttRef.current;
      if (!session) return;
      await session.finish(timeoutMs);
      if (sttRef.current === session) {
        commitFallbackInterimIfNeeded();
        clearDictationState();
      }
    },
    [commitFallbackInterimIfNeeded, clearDictationState],
  );
  finishDictationRef.current = finishDictation;

  const cancelDictation = useCallback(() => {
    const session = sttRef.current;
    if (!session) return;
    sttCancelledRef.current = true;
    const anchor = sttAnchorRef.current;
    const lastComposed = sttLastComposedRef.current;
    clearDictationState();
    session.cancel();
    if (anchor && (lastComposed === null || textRef.current === lastComposed)) {
      lastCaretRef.current = { pos: anchor.prefix.length, valid: true };
      sttCaretPosRef.current = anchor.prefix.length;
      updateDraft(anchor.origDraft);
    }
  }, [clearDictationState, updateDraft]);

  useEffect(() => {
    if (!insert || lastInsertRef.current === insert) return;
    lastInsertRef.current = insert;
    actions.setUi({ composerInsert: null });
    if (readOnly) return;
    if (insert.sessionId && insert.sessionId !== sessionId) return;
    lastCaretRef.current.valid = false;
    setText((cur) => {
      // Appends skip snippets already in the draft (double taps / repeated panel chips never duplicate text).
      const next = insert.replace
        ? cur.startsWith(insert.text)
          ? cur
          : insert.text
        : appendDraftSnippets(cur, insert.parts?.length ? insert.parts : [insert.text]);
      if (next !== cur) caretEndRef.current = true;
      textRef.current = next;
      return next;
    });
    const ta = taRef.current;
    if (ta) {
      ta.focus();
      const end = ta.value.length;
      ta.setSelectionRange(end, end);
    }
  }, [insert, readOnly, sessionId]);

  useLayoutEffect(() => {
    const ta = taRef.current;
    if (sttCaretPosRef.current !== null) {
      const pos = sttCaretPosRef.current;
      sttCaretPosRef.current = null;
      if (ta && document.activeElement === ta) {
        const clamped = Math.min(pos, ta.value.length);
        ta.setSelectionRange(clamped, clamped);
      }
    }
    if (!caretEndRef.current) return;
    caretEndRef.current = false;
    if (ta) {
      const end = ta.value.length;
      ta.setSelectionRange(end, end);
    }
  }, [text]);

  // Stop active dictation immediately if the draft was modified outside dictation (typing, composerInsert, caption, post-send).
  useEffect(() => {
    if (sttRef.current && sttLastComposedRef.current !== null && text !== sttLastComposedRef.current) {
      stopDictationSilently();
    }
  }, [text, stopDictationSilently]);

  useEffect(() => {
    if (!activeQuote) return;
    taRef.current?.focus();
  }, [activeQuote?.n]);

  useEffect(() => {
    const tick = activePick?.focusTick ?? 0;
    if (tick > 0 && tick !== lastPickFocusRef.current) {
      lastPickFocusRef.current = tick;
      taRef.current?.focus({ preventScroll: true });
    }
  }, [activePick?.focusTick]);

  useEffect(() => {
    if (quote?.sessionId && quote.sessionId !== sessionId) {
      actions.setUi({ composerQuote: null });
    }
  }, [sessionId, quote?.sessionId]);

  useEffect(() => {
    if (pick && pick.sessionId !== sessionId) {
      actions.setUi({ composerPick: null });
    }
  }, [sessionId, pick]);

  useEffect(() => {
    if (pickAnswered) {
      actions.setUi({ composerPick: null });
    }
  }, [pickAnswered]);

  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = '';
    if (!text) return;
    if (ta.scrollHeight > ta.clientHeight + 2) {
      const border = ta.offsetHeight - ta.clientHeight;
      ta.style.height = `${Math.min(160, ta.scrollHeight + border)}px`;
    }
  }, [text]);

  // Revoke any remaining staged preview URLs on unmount only (individual removals revoke their own URL).
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      filesRef.current.forEach((f) => URL.revokeObjectURL(f.preview));
    };
  }, []);

  // Clear stale composer actions, stop active dictation, and close any open media picker when switching sessions.
  useEffect(() => {
    if (prevSessionIdRef.current !== sessionId) {
      prevSessionIdRef.current = sessionId;
      sessionScopeRef.current += 1;
      setStagingCount(0);
      stopDictationSilently();
      setPickerOpen(false);
      const st = useStore.getState().ui;
      const clearAction = Boolean(st.composerAction);
      const clearInsert = Boolean(st.composerInsert?.sessionId && st.composerInsert.sessionId !== sessionId);
      if (clearAction || clearInsert) {
        actions.setUi({
          ...(clearAction ? { composerAction: null } : {}),
          ...(clearInsert ? { composerInsert: null } : {}),
        });
      }
    }
  }, [sessionId]);

  useEffect(() => {
    if (readOnly) {
      sessionScopeRef.current += 1;
      setStagingCount(0);
      setPickerOpen(false);
    }
  }, [readOnly]);

  useEffect(() => {
    if (!composerAction || lastActionRef.current === composerAction) return;
    // Skip if already cleared (e.g. session-switch cleanup ran first in this commit).
    if (useStore.getState().ui.composerAction !== composerAction) {
      lastActionRef.current = composerAction;
      return;
    }
    lastActionRef.current = composerAction;
    actions.setUi({ composerAction: null });
    if (readOnly || !mountedRef.current) return;
    if (composerAction.sessionId && composerAction.sessionId !== sessionId) return;
    if (composerAction.kind === 'media') {
      if (!busy && !recording) {
        if (typeof composerAction.caption === 'string') {
          lastCaretRef.current.valid = false;
          updateDraft(composerAction.caption);
        }
        setPickerOpen(true);
      }
    } else if (composerAction.kind === 'voice') {
      if (!busy && !recording && !recRef.current && online) {
        stopDictationSilently();
        void startRecordingRef.current();
      }
    }
  }, [composerAction, readOnly, sessionId, busy, recording, online, stopDictationSilently, updateDraft]);

  useEffect(() => {
    if (!recording) return;
    setRecordSec(0);
    const timer = setInterval(() => setRecordSec((x) => x + 1), 1000);
    return () => clearInterval(timer);
  }, [recording]);

  useEffect(() => {
    if (sttPhase === 'idle') return;
    const timer = setInterval(() => setSttSec((x) => x + 1), 1000);
    return () => clearInterval(timer);
  }, [sttPhase !== 'idle']);

  // Backgrounding the app/tab finishes dictation gracefully (keeps transcript and releases the OS mic).
  useEffect(() => {
    if (sttPhase === 'idle' || typeof document === 'undefined') return;
    const onVisibility = () => {
      if (document.visibilityState === 'hidden' && sttRef.current) {
        void finishDictationRef.current();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [sttPhase !== 'idle']);

  // Leaving the screen mid-recording or mid-dictation discards it (and releases the microphone).
  useEffect(
    () => () => {
      recRef.current?.cancel();
      recRef.current = null;
      sttRef.current?.cancel();
      sttRef.current = null;
    },
    [],
  );

  const dictating = sttPhase !== 'idle';
  const hasSttInterim = dictating && sttInterim.trim().length > 0;
  const hasText = text.trim().length > 0;
  const hasFiles = files.length > 0;
  const hasPick = Boolean(activePick && activePick.items.length > 0);
  const staging = stagingCount > 0;
  const canSend = online && !busy && !staging && (hasText || hasFiles || hasPick || hasSttInterim);
  const rowStateClass = hasText || hasSttInterim ? ' has-text' : hasFiles ? ' has-files' : hasPick ? ' has-pick' : ' is-empty';

  const placeholder = activeQuote
    ? t('composer.replyQuotePlaceholder')
    : hasPick
      ? t('composer.pickNotePlaceholder')
      : modeId === 'chat'
        ? t('composer.messageRolePlaceholder', { role: roleName })
        : meta.placeholder;

  const removePickItem = useCallback(
    (index: number) => {
      if (busy || !activePick) return;
      const nextItems = activePick.items.filter((_, i) => i !== index);
      if (nextItems.length === 0) {
        actions.setUi({ composerPick: null });
      } else {
        actions.setUi({ composerPick: { ...activePick, items: nextItems } });
      }
    },
    [busy, activePick],
  );

  const clearPick = useCallback(() => {
    if (busy) return;
    actions.setUi({ composerPick: null });
  }, [busy]);

  const beginStaging = useCallback(() => {
    const scope = sessionScopeRef.current;
    setStagingCount((n) => n + 1);
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      if (mountedRef.current && sessionScopeRef.current === scope) {
        setStagingCount((n) => Math.max(0, n - 1));
      }
    };
  }, []);

  const addImageFiles = useCallback(
    async (picked: File[]) => {
      if (!picked.length || readOnlyRef.current) return;
      const startScope = sessionScopeRef.current;
      const startSessionId = sessionIdRef.current;
      const remaining = Math.max(0, MAX_ATTACHMENTS - filesRef.current.length);
      if (remaining <= 0) {
        actions.toast(t('media.limitReachedToast', { max: MAX_ATTACHMENTS }));
        return;
      }
      let toastedLimit = false;
      if (picked.length > remaining) {
        toastedLimit = true;
        actions.toast(t('media.limitReachedToast', { max: MAX_ATTACHMENTS }));
      }
      const finishStaging = beginStaging();
      try {
        const next: StagedPhoto[] = [];
        for (const f of picked.slice(0, remaining)) {
          const c = await compressImage(f);
          if (
            !mountedRef.current ||
            readOnlyRef.current ||
            sessionScopeRef.current !== startScope ||
            sessionIdRef.current !== startSessionId
          ) {
            next.forEach((item) => URL.revokeObjectURL(item.preview));
            return;
          }
          next.push({ file: c, preview: URL.createObjectURL(c) });
        }
        if (!next.length) return;
        const room = Math.max(0, MAX_ATTACHMENTS - filesRef.current.length);
        const accepted = next.slice(0, room);
        const overflow = next.slice(room);
        for (const extra of overflow) URL.revokeObjectURL(extra.preview);
        if (overflow.length > 0 && !toastedLimit) {
          actions.toast(t('media.limitReachedToast', { max: MAX_ATTACHMENTS }));
        }
        if (!accepted.length) return;
        filesRef.current = [...filesRef.current, ...accepted];
        setFiles((cur) => [...cur, ...accepted]);
      } finally {
        finishStaging();
      }
    },
    [t, beginStaging],
  );

  const removeFile = useCallback(
    (index: number) => {
      if (busy) return;
      const target = filesRef.current[index];
      if (!target) return;
      URL.revokeObjectURL(target.preview);
      filesRef.current = filesRef.current.filter((f) => f !== target);
      setFiles((cur) => cur.filter((f) => f !== target));
    },
    [busy],
  );

  async function send(extraFiles: File[] = []) {
    if (!online || sendingRef.current) return;
    const stagedSnapshot = filesRef.current;
    const all = [...stagedSnapshot.map((f) => f.file), ...extraFiles];
    const pickSnapshot = activePick;
    const quoteSnapshot = activeQuote;
    const formattedChoices = pickSnapshot ? pickSnapshot.items.map(formatChoiceText).filter(Boolean) : [];
    const hasPendingDictation = Boolean(sttRef.current);
    const initialBody = textRef.current.trim();
    if (!initialBody && !hasPendingDictation && !all.length && !formattedChoices.length) return;
    sendingRef.current = true;
    setBusy(true);
    let body = initialBody;
    try {
      if (sttRef.current) {
        await finishDictation(STT_SEND_FLUSH_TIMEOUT_MS);
      }
      body = textRef.current.trim();
      if (!body && !all.length && !formattedChoices.length) return;
      const sid = sessionId ?? (await kesoku.ensureSession());
      const fitsUiPick = formattedChoices.every((c) => c.length <= MAX_WIRE_CHOICE_CHARS);
      // Case A: pure choice send (no note, no attachments, no quote, and choices fit ui.pick's 500-char limit) -> ui.pick RPC.
      if (pickSnapshot && !body && all.length === 0 && !quoteSnapshot && fitsUiPick) {
        actions.setUi({ composerPick: null });
        const ok = await kesoku.pick(sid, pickSnapshot.questionMessageId, formattedChoices);
        if (ok === false && mountedRef.current && sessionIdRef.current === sid && !useStore.getState().ui.composerPick) {
          actions.setUi({ composerPick: pickSnapshot });
        }
        return;
      }
      const attachments = [];
      for (const f of all) {
        const uploaded = await kesoku.upload(f, 'message', sid);
        attachments.push(uploaded);
        const mime = f.type || uploaded.mime;
        if (isImageMedia({ mime, object: uploaded.object, filename: f.name || uploaded.filename })) {
          await putCachedImage([`obj:${uploaded.object}`], f, mime).catch(() => {});
        }
      }
      // Re-read composerPick after async uploads so edits made while uploading are never silently dropped.
      const latestStorePick = useStore.getState().ui.composerPick;
      const effectivePick =
        pickSnapshot
          ? latestStorePick && latestStorePick.sessionId === sid && latestStorePick.items.length > 0
            ? latestStorePick
            : null
          : null;
      const effectiveFormattedChoices = effectivePick ? effectivePick.items.map(formatChoiceText).filter(Boolean) : [];
      const effectiveWireChoices = effectiveFormattedChoices.map((c) => clampChoiceForWire(c));
      let msg = body;
      if (!msg && !effectivePick && all.some((f) => f.type.startsWith('image/'))) {
        if (modeId === 'pokemon_assistant') msg = t('composer.pkmnPhotoPrompt');
        else if (modeId === 'translator') msg = t('composer.translatePhotoPrompt');
      }
      if (effectivePick && effectiveFormattedChoices.length) {
        msg = formatPickedMessage(effectiveFormattedChoices, msg);
      }
      if (quoteSnapshot) {
        msg = formatQuotedMessage(quoteSnapshot.text, msg);
      }
      // Translator voice: send the bare audio (msg = ''); the engine transcribes it and
      // auto-detects the direction (native → foreign or foreign → native).
      const sentSet = new Set(stagedSnapshot);
      stagedSnapshot.forEach((f) => URL.revokeObjectURL(f.preview));
      filesRef.current = filesRef.current.filter((f) => !sentSet.has(f));
      lastCaretRef.current.valid = false;
      updateDraft('');
      setFiles((cur) => cur.filter((f) => !sentSet.has(f)));
      setPickerOpen(false);
      const clearQuote = Boolean(quoteSnapshot);
      const clearEffectivePick = Boolean(effectivePick && useStore.getState().ui.composerPick === effectivePick);
      if (clearQuote || clearEffectivePick) {
        actions.setUi({
          ...(clearQuote ? { composerQuote: null } : {}),
          ...(clearEffectivePick ? { composerPick: null } : {}),
        });
      }
      if (effectivePick && effectiveWireChoices.length) {
        await kesoku.sendMessage(sid, msg, attachments, {
          replyToQuestion: effectivePick.questionMessageId,
          pickedChoices: effectiveWireChoices,
        });
      } else {
        await kesoku.sendMessage(sid, msg, attachments);
      }
    } catch {
      if (pickSnapshot && !body && all.length === 0 && !quoteSnapshot) {
        if (mountedRef.current && sessionIdRef.current === (sessionId ?? null) && !useStore.getState().ui.composerPick) {
          actions.setUi({ composerPick: pickSnapshot });
        }
      }
      actions.toast(t('composer.uploadFailed'), 'error');
    } finally {
      sendingRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }

  function handlePaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const items = Array.from(e.clipboardData?.items ?? []);
    const pastedImages: File[] = [];
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) pastedImages.push(file);
      }
    }
    if (pastedImages.length > 0) {
      e.preventDefault();
      void addImageFiles(pastedImages);
    }
  }

  function handleDragOver(e: DragEvent<HTMLDivElement>) {
    if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
      e.preventDefault();
      if (!dragOver) setDragOver(true);
    }
  }

  function handleDragLeave(e: DragEvent<HTMLDivElement>) {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setDragOver(false);
    }
  }

  function handleDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setDragOver(false);
    const dropped = Array.from(e.dataTransfer?.files ?? []).filter((f) => f.type.startsWith('image/'));
    if (dropped.length > 0) {
      void addImageFiles(dropped);
    }
  }

  function startDictation() {
    if (sttRef.current || recording || busy || !online) return;
    if (!SttSession.supported()) {
      actions.toast(t('composer.dictateUnsupported'));
      return;
    }
    setPickerOpen(false);
    const origDraft = textRef.current;
    const ta = taRef.current;
    let anchorPos = origDraft.length;
    if (ta && document.activeElement === ta) {
      anchorPos = ta.selectionEnd ?? origDraft.length;
    } else if (lastCaretRef.current.valid) {
      anchorPos = Math.min(lastCaretRef.current.pos, origDraft.length);
    }

    sttAnchorRef.current = {
      origDraft,
      prefix: origDraft.slice(0, anchorPos),
      suffix: origDraft.slice(anchorPos),
    };
    sttCommittedRef.current = '';
    sttInterimRef.current = '';
    sttHasFinalSinceInterimRef.current = false;
    sttLastComposedRef.current = origDraft;
    sttCancelledRef.current = false;
    setSttInterim('');
    setSttSec(0);

    const vocab = [...new Set([roleName, 'Kesoku'].map((s) => s.trim()).filter((s) => s.length > 0 && s.length <= 64))];
    const session = new SttSession({
      mode: 'SMART',
      customVocabulary: vocab,
      onPhase: (phase) => {
        if (sttRef.current !== session) return;
        if (mountedRef.current) setSttPhase(phase);
      },
      onLevel: (rms) => {
        if (sttRef.current !== session) return;
        const level = Math.min(1, Math.max(0, rms * 3.5));
        sttBarRef.current?.style.setProperty('--stt-level', level.toFixed(3));
      },
      onInterim: (interimText) => {
        if (sttRef.current !== session) return;
        if (sttLastComposedRef.current !== null && textRef.current !== sttLastComposedRef.current) {
          stopDictationSilently();
          return;
        }
        sttInterimRef.current = interimText;
        sttHasFinalSinceInterimRef.current = false;
        if (mountedRef.current) setSttInterim(interimText);
      },
      onFinal: (finalText, mode) => {
        if (sttRef.current !== session) return;
        if (sttLastComposedRef.current !== null && textRef.current !== sttLastComposedRef.current) {
          stopDictationSilently();
          return;
        }
        sttCommittedRef.current = mode === 'SMART' ? finalText : joinSpeechSegment(sttCommittedRef.current, finalText);
        sttInterimRef.current = '';
        sttHasFinalSinceInterimRef.current = true;
        if (mountedRef.current) setSttInterim('');
        const anchor = sttAnchorRef.current;
        if (anchor) {
          const { text: nextText, caretPos } = composeDictationDraft(anchor.prefix, sttCommittedRef.current, anchor.suffix);
          sttLastComposedRef.current = nextText;
          sttCaretPosRef.current = caretPos;
          lastCaretRef.current = { pos: caretPos, valid: true };
          updateDraft(nextText);
        }
      },
      onDone: (reason) => {
        if (sttRef.current !== session) return;
        commitFallbackInterimIfNeeded();
        clearDictationState();
        if (reason === 'max_duration') {
          actions.toast(t('composer.dictateMaxDuration'));
        }
      },
      onError: (reason) => {
        if (sttRef.current !== session) return;
        commitFallbackInterimIfNeeded();
        clearDictationState();
        if (reason === 'mic_denied') actions.toast(t('composer.micDenied'), 'error');
        else if (reason === 'unavailable') actions.toast(t('composer.dictateUnavailable'));
        else if (reason === 'rate_limited') actions.toast(t('composer.dictateRateLimited'));
        else if (reason === 'unsupported') actions.toast(t('composer.dictateUnsupported'));
        else actions.toast(t('composer.dictateFailed'), 'error');
      },
    });
    sttRef.current = session;
    setSttPhase('connecting');
    session.start();
  }

  function toggleDictation() {
    if (sttRef.current) {
      void finishDictation();
    } else {
      startDictation();
    }
  }

  async function startRecording() {
    if (recording || recRef.current || sttRef.current) return;
    if (!HoldRecorder.supported()) return actions.toast(t('composer.recordingUnsupported'));
    setPickerOpen(false);
    const rec = new HoldRecorder();
    recRef.current = rec;
    try {
      await rec.start();
      if (recRef.current !== rec) return; // cancelled / unmounted while opening the mic
      setRecordSec(0);
      setRecording(true);
    } catch {
      if (recRef.current === rec) {
        recRef.current = null;
        actions.toast(t('composer.micDenied'), 'error');
      }
    }
  }
  startRecordingRef.current = startRecording;
  function cancelRecording() {
    recRef.current?.cancel();
    recRef.current = null;
    setRecording(false);
    setRecordSec(0);
  }
  async function confirmRecording() {
    const rec = recRef.current;
    if (!rec) return;
    recRef.current = null;
    setRecording(false);
    setRecordSec(0);
    const f = await rec.stop();
    if (f) await send([f]);
    else actions.toast(t('composer.noAudioCaptured'));
  }

  if (readOnly) return null;

  return (
    <div
      className={'k-composer' + (dragOver ? ' is-drag-over' : '')}
      style={{ ['--mode' as string]: meta.color }}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {activePick && (
        <div className="k-composer-pick" data-testid="composer-pick" role="region" aria-label={t('composer.pickRegionAria')}>
          <div className="k-composer-pick-head">
            <span className="k-composer-pick-label">
              <UiIcon name="check" size={13} />
              <span>
                {activePick.multi
                  ? activePick.max && activePick.max > 0
                    ? t('composer.pickStatusMultiCap', { count: activePick.items.length, max: activePick.max })
                    : t('composer.pickStatusMulti', { count: activePick.items.length })
                  : t('composer.pickStatusSingle')}
              </span>
            </span>
            <button
              type="button"
              className="k-composer-pick-clear"
              aria-label={t('composer.clearPickAria')}
              disabled={busy}
              onClick={clearPick}
            >
              <UiIcon name="close" size={14} />
            </button>
          </div>
          <div className="k-composer-pick-chips">
            {activePick.items.map((item, i) => (
              <span key={item.key ?? `${item.value}-${i}`} className="k-composer-pick-chip" data-testid="composer-pick-chip">
                <span
                  className="k-composer-pick-chip-text"
                  title={item.subtitle ? `${item.label} — ${item.subtitle}` : item.label}
                >
                  {item.label}
                </span>
                <button
                  type="button"
                  className="k-composer-pick-chip-remove"
                  aria-label={t('composer.removePickAria', { label: item.label })}
                  disabled={busy}
                  onClick={() => removePickItem(i)}
                >
                  <UiIcon name="close" size={11} />
                </button>
              </span>
            ))}
          </div>
        </div>
      )}
      {activeQuote && (
        <div className="k-composer-quote" data-testid="composer-quote">
          <div className="k-composer-quote-body">
            <div className="k-composer-quote-head">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M9 17H5a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v6a4 4 0 0 1-4 4" />
                <path d="M21 17h-4a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v6a4 4 0 0 1-4 4" />
              </svg>
              <span>{activeQuote.speaker ? t('composer.quoteWithSpeaker', { speaker: activeQuote.speaker }) : t('composer.quoteReply')}</span>
            </div>
            <div className="k-composer-quote-text">{activeQuote.text}</div>
          </div>
          <button
            type="button"
            className="k-composer-quote-close"
            aria-label={t('composer.cancelQuoteAria')}
            onClick={() => actions.setUi({ composerQuote: null })}
          >
            <UiIcon name="close" size={14} />
          </button>
        </div>
      )}
      {files.length > 0 && (
        <div className="k-composer-files">
          {files.map((f, i) => (
            <span key={f.preview} className="k-thumb">
              <img src={f.preview} alt={t('common.imageN', { n: i + 1 })} />
              <span className="k-thumb-label">{t('common.imageN', { n: i + 1 })}</span>
              <button type="button" aria-label={t('common.remove')} disabled={busy} onClick={() => removeFile(i)}>
                <UiIcon name="close" size={12} />
              </button>
            </span>
          ))}
        </div>
      )}
      {dictating && !recording && (
        <div
          ref={sttBarRef}
          className={'k-stt-bar is-' + sttPhase}
          data-testid="composer-stt-bar"
          style={{ ['--stt-level' as string]: '0.15' }}
        >
          <div className="k-stt-indicator" aria-hidden="true">
            <span className="k-stt-dot" />
            <span className="k-stt-bars">
              <i />
              <i />
              <i />
              <i />
            </span>
          </div>
          <div className="k-stt-status" role="status" aria-live="polite">
            {sttInterim ? (
              <span className="k-stt-interim">{sttInterim}</span>
            ) : (
              <span className="k-stt-label">
                {sttPhase === 'connecting'
                  ? t('composer.dictateConnecting')
                  : sttPhase === 'finalizing'
                    ? t('composer.dictateFinalizing')
                    : t('composer.dictateListening')}
              </span>
            )}
          </div>
          <span className="k-stt-time" aria-hidden="true">
            {fmtSec(sttSec)}
          </span>
          <button
            type="button"
            className="k-stt-cancel"
            aria-label={t('composer.cancelDictateAria')}
            onClick={cancelDictation}
          >
            <UiIcon name="close" size={16} />
          </button>
          <button
            type="button"
            className="k-stt-done"
            aria-label={t('composer.finishDictateAria')}
            disabled={sttPhase === 'finalizing'}
            onClick={() => void finishDictation()}
          >
            <UiIcon name="check" size={16} />
            <span>{t('composer.dictateDone')}</span>
          </button>
        </div>
      )}
      {recording ? (
        <div className="k-composer-row k-rec-bar" data-testid="composer-recording-bar">
          <button type="button" className="k-rec-cancel" aria-label={t('composer.cancelRecordAria')} onClick={cancelRecording}>
            <UiIcon name="close" size={18} /> {t('common.cancel')}
          </button>
          <div className="k-rec-status" role="status">
            <span className="k-rec-dot" aria-hidden /> <span>{t('composer.recordingTime', { time: fmtSec(recordSec) })}</span>
          </div>
          <button type="button" className="k-rec-send" aria-label={t('composer.sendVoiceAria')} disabled={busy} onClick={() => void confirmRecording()}>
            <UiIcon name="check" size={18} /> {t('common.send')}
          </button>
        </div>
      ) : (
        <div className={'k-composer-row' + rowStateClass}>
          <textarea
            ref={taRef}
            className="k-composer-input"
            rows={1}
            value={text}
            placeholder={placeholder}
            // Enter inserts a newline (soft keyboards show a return key, not Send/Go);
            // sending is via the Send button or the Ctrl/Cmd+Enter desktop shortcut.
            enterKeyHint="enter"
            onChange={(e) => {
              caretEndRef.current = false;
              lastCaretRef.current = { pos: e.target.selectionEnd ?? e.target.value.length, valid: true };
              updateDraft(e.target.value);
            }}
            onSelect={(e) => {
              const el = e.currentTarget;
              lastCaretRef.current = { pos: el.selectionEnd ?? el.value.length, valid: true };
            }}
            onBlur={(e) => {
              const el = e.currentTarget;
              lastCaretRef.current = { pos: el.selectionEnd ?? el.value.length, valid: true };
            }}
            onPaste={handlePaste}
            onKeyDown={(e) => {
              if (isImeEvent(e)) return;
              if (e.key === 'Escape') {
                if (sttRef.current) {
                  e.preventDefault();
                  cancelDictation();
                  return;
                }
                if (activeQuote) {
                  e.preventDefault();
                  actions.setUi({ composerQuote: null });
                  return;
                }
                if (activePick) {
                  e.preventDefault();
                  actions.setUi({ composerPick: null });
                  return;
                }
              }
              // Plain Enter / Shift+Enter keep the native textarea behavior (insert a newline).
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                if (canSend) void send();
              }
            }}
            aria-label={t('composer.inputAria')}
          />
          <button
            type="button"
            className={'k-composer-btn k-composer-cam' + (files.length > 0 ? ' has-badge' : '')}
            aria-label={t('composer.pickPhotoAria')}
            aria-haspopup="dialog"
            aria-expanded={pickerOpen}
            onClick={() => setPickerOpen(true)}
            disabled={busy}
          >
            <UiIcon name="camera" size={22} />
            {files.length > 0 && (
              <span className="k-composer-cam-badge" aria-hidden>
                {files.length}
              </span>
            )}
          </button>
          <button
            type="button"
            className="k-composer-btn k-composer-mic"
            aria-label={t('composer.startVoiceAria')}
            onClick={() => void startRecording()}
            disabled={busy || !online || dictating}
          >
            <UiIcon name="mic" size={22} />
          </button>
          <button
            type="button"
            className={'k-composer-btn k-composer-dictate' + (dictating ? ' is-dictating' : '')}
            aria-label={dictating ? t('composer.stopDictateAria') : t('composer.startDictateAria')}
            aria-pressed={dictating}
            onMouseDown={(e) => e.preventDefault()}
            onClick={toggleDictation}
            disabled={busy || !online || sttPhase === 'finalizing'}
          >
            <UiIcon name={dictating ? 'stop' : 'dictate'} size={dictating ? 20 : 22} />
          </button>
          <button
            type="button"
            className="k-composer-send"
            aria-label={t('composer.sendAria')}
            aria-keyshortcuts="Control+Enter Meta+Enter"
            disabled={!canSend}
            onClick={() => void send()}
          >
            <UiIcon name="send" size={22} />
          </button>
        </div>
      )}
      <MediaPickerSheet
        open={pickerOpen}
        files={files}
        maxFiles={MAX_ATTACHMENTS}
        busy={busy}
        sessionKey={sessionId}
        onClose={() => setPickerOpen(false)}
        onAddFiles={addImageFiles}
        onRemoveFile={removeFile}
        onBeginStaging={beginStaging}
      />
    </div>
  );
}
