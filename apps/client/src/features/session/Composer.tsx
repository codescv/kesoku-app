import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent } from 'react';
import { UiIcon, modeMeta, useLocale, useT } from '@kesoku/ui';
import { kesoku } from '../../lib/client';
import { isImageMedia, putCachedImage } from '../../lib/mediaCache';
import { clampChoiceForWire, formatChoiceText, formatPickedMessage, MAX_WIRE_CHOICE_CHARS } from '../../lib/pick';
import { actions, appendDraftSnippets, useStore, type ComposerAction, type ComposerInsert } from '../../lib/store';
import { compressImage, HoldRecorder } from '../../lib/files';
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
  const [busy, setBusy] = useState(false);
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
  const filesRef = useRef<StagedPhoto[]>(files);
  filesRef.current = files;
  const sessionIdRef = useRef<string | null>(sessionId);
  sessionIdRef.current = sessionId;
  const sendingRef = useRef(false);
  const lastPickFocusRef = useRef<number>(0);
  const lastInsertRef = useRef<ComposerInsert | null>(null);
  const lastActionRef = useRef<ComposerAction | null>(null);
  const prevSessionIdRef = useRef<string | null>(sessionId);
  const startRecordingRef = useRef<() => Promise<void>>(async () => {});
  const caretEndRef = useRef(false);
  const mountedRef = useRef(true);
  const meta = modeMeta(modeId, locale);

  useEffect(() => {
    if (!insert || lastInsertRef.current === insert) return;
    lastInsertRef.current = insert;
    actions.setUi({ composerInsert: null });
    if (readOnly) return;
    if (insert.sessionId && insert.sessionId !== sessionId) return;
    setText((cur) => {
      // Appends skip snippets already in the draft (double taps / repeated panel chips never duplicate text).
      const next = insert.replace
        ? cur.startsWith(insert.text)
          ? cur
          : insert.text
        : appendDraftSnippets(cur, insert.parts?.length ? insert.parts : [insert.text]);
      if (next !== cur) caretEndRef.current = true;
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
    if (!caretEndRef.current) return;
    caretEndRef.current = false;
    const ta = taRef.current;
    if (ta) {
      const end = ta.value.length;
      ta.setSelectionRange(end, end);
    }
  }, [text]);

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

  // Clear stale composer actions and close any open media picker when switching sessions.
  useEffect(() => {
    if (prevSessionIdRef.current !== sessionId) {
      prevSessionIdRef.current = sessionId;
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
          setText(composerAction.caption);
        }
        setPickerOpen(true);
      }
    } else if (composerAction.kind === 'voice') {
      if (!busy && !recording && !recRef.current && online) {
        void startRecordingRef.current();
      }
    }
  }, [composerAction, readOnly, sessionId, busy, recording, online]);

  useEffect(() => {
    if (!recording) return;
    setRecordSec(0);
    const timer = setInterval(() => setRecordSec((x) => x + 1), 1000);
    return () => clearInterval(timer);
  }, [recording]);

  // Leaving the screen mid-recording discards it (and releases the microphone).
  useEffect(
    () => () => {
      recRef.current?.cancel();
      recRef.current = null;
    },
    [],
  );

  const hasText = text.trim().length > 0;
  const hasFiles = files.length > 0;
  const hasPick = Boolean(activePick && activePick.items.length > 0);
  const canSend = online && !busy && (hasText || hasFiles || hasPick);
  const rowStateClass = hasText ? ' has-text' : hasFiles ? ' has-files' : hasPick ? ' has-pick' : ' is-empty';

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

  const addImageFiles = useCallback(
    async (picked: File[]) => {
      if (!picked.length) return;
      const remaining = Math.max(0, MAX_ATTACHMENTS - filesRef.current.length);
      if (remaining <= 0) {
        actions.toast(t('media.limitReachedToast', { max: MAX_ATTACHMENTS }));
        return;
      }
      if (picked.length > remaining) {
        actions.toast(t('media.limitReachedToast', { max: MAX_ATTACHMENTS }));
      }
      const next: StagedPhoto[] = [];
      for (const f of picked.slice(0, remaining)) {
        const c = await compressImage(f);
        if (!mountedRef.current) {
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
      if (!accepted.length) return;
      filesRef.current = [...filesRef.current, ...accepted];
      setFiles((cur) => [...cur, ...accepted]);
    },
    [t],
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
    const body = text.trim();
    const stagedSnapshot = filesRef.current;
    const all = [...stagedSnapshot.map((f) => f.file), ...extraFiles];
    const pickSnapshot = activePick;
    const quoteSnapshot = activeQuote;
    const formattedChoices = pickSnapshot ? pickSnapshot.items.map(formatChoiceText).filter(Boolean) : [];
    if (!body && !all.length && !formattedChoices.length) return;
    sendingRef.current = true;
    setBusy(true);
    try {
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
      setText('');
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

  async function startRecording() {
    if (recording || recRef.current) return;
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
              setText(e.target.value);
            }}
            onPaste={handlePaste}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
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
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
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
          <button type="button" className="k-composer-btn k-composer-mic" aria-label={t('composer.startVoiceAria')} onClick={() => void startRecording()} disabled={busy || !online}>
            <UiIcon name="mic" size={22} />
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
        onClose={() => setPickerOpen(false)}
        onAddFiles={addImageFiles}
        onRemoveFile={removeFile}
      />
    </div>
  );
}
