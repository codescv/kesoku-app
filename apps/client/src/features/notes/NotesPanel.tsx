import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { EngineToClientPayload } from '@kesoku/protocol';
import { Segmented, UiIcon, isImeEvent, t as tGlobal, useT } from '@kesoku/ui';
import { kesoku } from '../../lib/client';
import { closeUnbalancedFence, stepFenceLine, type MarkdownFenceState } from '../../lib/markdownFence';
import { actions } from '../../lib/store';
import { copyText } from '../../native/selection';
import { Markdown } from '../segments/Markdown';

export interface StickyNoteItem {
  id: string;
  timestamp: string;
  pinned: boolean;
  body: string;
}

type WorkspaceReadResult = EngineToClientPayload<'workspace.read.result'>;
type WorkspaceWriteResult = EngineToClientPayload<'workspace.write.result'>;

const HR_LINE_RE = /^ {0,3}---+\s*$/;
const PINNED_HEADER_RE = /^###\s+📌(?:\s+(.*))?$/u;
const TIMESTAMP_HEADER_RE =
  /^###\s+((?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}:\d{2})(?:[T\s]+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[A-Za-z+-][\w:]*)?)?(?:\s+.*)?|便签|Note|メモ)\s*$/u;
const SHA256_RE = /^[0-9a-f]{64}$/;

function parseHeaderLine(line: string): { pinned: boolean; timestamp: string } | null {
  // CommonMark §4.2: ATX headings may have at most 0–3 leading spaces (4+ spaces or a leading tab is an indented code block).
  const normalized = line.replace(/^ {0,3}/, '').trimEnd();
  const pm = PINNED_HEADER_RE.exec(normalized);
  if (pm) {
    return { pinned: true, timestamp: (pm[1] ?? '').trim() || tGlobal('notes.defaultLabel') };
  }
  const tm = TIMESTAMP_HEADER_RE.exec(normalized);
  if (tm) {
    return { pinned: false, timestamp: (tm[1] ?? '').trim() || tGlobal('notes.defaultLabel') };
  }
  return null;
}

function trimBlankLines(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && /^\s*$/.test(lines[start]!)) start++;
  while (end > start && /^\s*$/.test(lines[end - 1]!)) end--;
  return lines.slice(start, end);
}

/** True only when the entire string consists exclusively of whitespace and HTML comments. */
function isHtmlCommentsOnly(s: string): boolean {
  return s.replace(/<!--[\s\S]*?-->/g, '').trim() === '';
}

function normalizeLf(s: string): string {
  return s.replace(/\r\n?/g, '\n');
}

function isValidSha256(v: unknown): v is string {
  return typeof v === 'string' && SHA256_RE.test(v);
}

function isWriteConflict(res: WorkspaceWriteResult | undefined): boolean {
  return Boolean(res && typeof res === 'object' && 'conflict' in res && res.conflict === true);
}

/**
 * Parse `$AWD/notes.md` into structured sticky note cards.
 * - Splits by `---` horizontal rules (outside fenced code blocks) and `### [📌] <timestamp>` note headers.
 * - Preserves arbitrary Markdown written by the Agent or user without headers as cards (`timestamp: '便签'`).
 */
export function parseStickyNotes(raw: string): StickyNoteItem[] {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!normalized.trim()) return [];

  const lines = normalized.split('\n');
  const rawBlocks: string[][] = [];
  let current: string[] = [];
  let fence: MarkdownFenceState | null = null;

  const flush = () => {
    const trimmed = trimBlankLines(current);
    current = [];
    if (!trimmed.length) return;
    const joined = trimmed.join('\n').trim();
    if (!joined || isHtmlCommentsOnly(joined)) return;
    rawBlocks.push(trimmed);
  };

  for (const line of lines) {
    const step = stepFenceLine(line, fence);
    fence = step.nextFence;
    if (step.inFence) {
      current.push(line);
      continue;
    }

    if (HR_LINE_RE.test(line)) {
      flush();
      continue;
    }

    if (parseHeaderLine(line) !== null && current.some((l) => !/^\s*$/.test(l))) {
      flush();
    }

    current.push(line);
  }
  flush();

  return rawBlocks.map((blockLines, idx) => {
    const hdr = parseHeaderLine(blockLines[0]!);
    if (hdr) {
      const body = trimBlankLines(blockLines.slice(1)).join('\n');
      return {
        id: `note-${idx}`,
        timestamp: hdr.timestamp,
        pinned: hdr.pinned,
        body,
      };
    }
    return {
      id: `note-${idx}`,
      timestamp: tGlobal('notes.defaultLabel'),
      pinned: false,
      body: blockLines.join('\n'),
    };
  });
}

/** Serialize sticky note items back into clean, human- & Agent-readable Markdown for `$AWD/notes.md`. */
export function serializeStickyNotes(items: StickyNoteItem[]): string {
  if (!items.length) return '';
  const fallback = tGlobal('notes.defaultLabel');
  return (
    items
      .map((item) => {
        const ts = (item.timestamp || fallback).trim() || fallback;
        const head = item.pinned ? `### 📌 ${ts}` : `### ${ts}`;
        const rawBody = normalizeLf(item.body).trim();
        const body = rawBody ? closeUnbalancedFence(rawBody) : '';
        return body ? `${head}\n${body}` : head;
      })
      .join('\n\n---\n\n') + '\n'
  );
}

/** Keep pinned notes first while preserving relative order within pinned and unpinned groups. */
export function sortStickyNotes(items: StickyNoteItem[]): StickyNoteItem[] {
  const pinned = items.filter((i) => i.pinned);
  const unpinned = items.filter((i) => !i.pinned);
  return [...pinned, ...unpinned];
}

export function formatNoteTimestamp(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = String((err as { code?: unknown }).code ?? '').toUpperCase();
  if (code === 'NOT_FOUND' || code === 'ENOENT') return true;
  const msg = String((err as { message?: unknown }).message ?? '');
  return /\b(not[_\s-]?found|enoent)\b/i.test(msg);
}

type ViewMode = 'cards' | 'raw';

type PendingNavAction =
  | { kind: 'view'; mode: ViewMode }
  | { kind: 'edit'; item: StickyNoteItem | null }
  | { kind: 'refresh' }
  | { kind: 'close' }
  | { kind: 'inspector'; tab: 'memory' };

/** Desktop Inspector tab strip (记忆库 | 便签) shown at the top of the embedded panel. */
function NotesInspectorTabs({ onSelectMemory, disabled }: { onSelectMemory: () => void; disabled?: boolean }) {
  const t = useT();
  return (
    <div className="k-inspector-tabs" role="tablist" aria-label={t('memory.inspectorTabsAria')}>
      <button
        type="button"
        role="tab"
        aria-selected={false}
        className="k-inspector-tab"
        data-testid="inspector-tab-memory"
        disabled={disabled}
        onClick={onSelectMemory}
      >
        <UiIcon name="brain" size={15} />
        <span>{t('session.memory')}</span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={true}
        className="k-inspector-tab is-active"
        data-testid="inspector-tab-notes"
        onClick={() => actions.setUi({ inspector: { kind: 'notes' } })}
      >
        <UiIcon name="note" size={15} />
        <span>{t('session.notes')}</span>
      </button>
    </div>
  );
}

/** Notes screen / Inspector tab for the global workspace scratchpad (`$AWD/notes.md`). */
export function NotesPanel({ embedded, onClose }: { embedded?: boolean; onClose?: () => void }) {
  const t = useT();
  const [viewMode, setViewMode] = useState<ViewMode>('cards');
  const [items, setItems] = useState<StickyNoteItem[]>([]);
  const [rawContent, setRawContent] = useState('');
  const [rawDraft, setRawDraft] = useState('');
  const [readOnlyTruncated, setReadOnlyTruncated] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [savedFlash, setSavedFlash] = useState(false);

  // Quick-add composer state
  const [composerText, setComposerText] = useState('');
  const [composerPinned, setComposerPinned] = useState(false);

  // Search & inline card editing
  const [search, setSearch] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingBody, setEditingBody] = useState('');
  const [copiedState, setCopiedState] = useState<{ id: string; seq: number } | null>(null);

  // Calm inline unsaved-edits guard (zero window.confirm)
  const [pendingAction, setPendingAction] = useState<PendingNavAction | null>(null);

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const savingRef = useRef(false);
  const loadingRef = useRef(true);
  const loadErrorRef = useRef(false);
  const readOnlyTruncatedRef = useRef(false);
  const rawContentRef = useRef('');
  const remoteShaRef = useRef<{ known: boolean; sha256: string | null }>({ known: false, sha256: null });
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copySeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (savedTimerRef.current) {
        clearTimeout(savedTimerRef.current);
        savedTimerRef.current = null;
      }
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  const clearCopied = useCallback((bumpSeq = false) => {
    if (bumpSeq) copySeqRef.current += 1;
    if (copiedTimerRef.current) {
      clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = null;
    }
    setCopiedState(null);
  }, []);

  const flashSaved = useCallback(() => {
    if (!mountedRef.current) return;
    setSavedFlash(true);
    if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    savedTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setSavedFlash(false);
    }, 2000);
  }, []);

  const loadNotes = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    loadingRef.current = true;
    loadErrorRef.current = false;
    readOnlyTruncatedRef.current = false;
    remoteShaRef.current = { known: false, sha256: null };
    setLoading(true);
    setLoadError(null);
    setReadOnlyTruncated(false);
    setEditingId(null);
    setEditingBody('');
    setPendingAction(null);
    clearCopied(true);
    try {
      const res = await kesoku.rpc<Partial<WorkspaceReadResult>>('workspace.read', { rel_path: 'notes.md' });
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      const content = normalizeLf(res?.content ?? '');
      const truncatedOrReadOnly =
        res?.truncated === true || res?.writable === false || (res?.kind !== undefined && res.kind !== 'text');
      rawContentRef.current = content;
      readOnlyTruncatedRef.current = truncatedOrReadOnly;
      loadErrorRef.current = false;
      remoteShaRef.current = isValidSha256(res?.sha256)
        ? { known: true, sha256: res.sha256 }
        : { known: false, sha256: null };
      setRawContent(content);
      setRawDraft(content);
      setItems(sortStickyNotes(parseStickyNotes(content)));
      setReadOnlyTruncated(truncatedOrReadOnly);
      setLoadError(null);
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      if (isNotFoundError(err)) {
        rawContentRef.current = '';
        readOnlyTruncatedRef.current = false;
        loadErrorRef.current = false;
        // File does not exist yet -> CAS expects null on first create.
        remoteShaRef.current = { known: true, sha256: null };
        setRawContent('');
        setRawDraft('');
        setItems([]);
        setReadOnlyTruncated(false);
        setLoadError(null);
      } else {
        loadErrorRef.current = true;
        remoteShaRef.current = { known: false, sha256: null };
        setLoadError(tGlobal('notes.readFailed'));
      }
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        loadingRef.current = false;
        setLoading(false);
      }
    }
  }, [clearCopied]);

  useEffect(() => {
    void loadNotes();
  }, [loadNotes]);

  const persistNotes = useCallback(
    async (nextItems: StickyNoteItem[], nextRaw?: string): Promise<boolean> => {
      if (savingRef.current || loadingRef.current || loadErrorRef.current || readOnlyTruncatedRef.current) {
        return false;
      }
      const content = normalizeLf(nextRaw !== undefined ? nextRaw : serializeStickyNotes(nextItems));
      savingRef.current = true;
      setSaving(true);
      try {
        const writePayload: Record<string, unknown> = {
          path: 'notes.md',
          content,
          overwrite: true,
          ...(remoteShaRef.current.known ? { expected_sha256: remoteShaRef.current.sha256 } : {}),
        };
        const res = await kesoku.rpc<WorkspaceWriteResult>('workspace.write', writePayload, { noQueue: true });
        if (isWriteConflict(res)) {
          if (mountedRef.current) actions.toast(tGlobal('notes.conflictError'), 'error');
          return false;
        }
        if (!mountedRef.current) return true;
        rawContentRef.current = content;
        loadErrorRef.current = false;
        remoteShaRef.current =
          res && typeof res === 'object' && 'sha256' in res && isValidSha256(res.sha256)
            ? { known: true, sha256: res.sha256 }
            : { known: false, sha256: null };
        setItems(nextItems);
        setRawContent(content);
        setRawDraft(content);
        if (nextItems.length === 0) setSearch('');
        setLoadError(null);
        flashSaved();
        return true;
      } catch {
        if (mountedRef.current) actions.toast(tGlobal('notes.saveFailed'), 'error');
        return false;
      } finally {
        savingRef.current = false;
        if (mountedRef.current) setSaving(false);
      }
    },
    [flashSaved],
  );

  const handleAddNote = useCallback(async (): Promise<boolean> => {
    const body = composerText.trim();
    if (!body || savingRef.current || loadingRef.current || loadErrorRef.current || readOnlyTruncatedRef.current) {
      return false;
    }
    const newNote: StickyNoteItem = {
      id: `note-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: formatNoteTimestamp(),
      pinned: composerPinned,
      body,
    };
    const nextItems = sortStickyNotes([newNote, ...items]);
    const ok = await persistNotes(nextItems);
    if (ok && mountedRef.current) {
      setComposerText('');
      setComposerPinned(false);
      setPendingAction(null);
    }
    return ok;
  }, [composerText, composerPinned, items, persistNotes]);

  const handleTogglePin = useCallback(
    async (id: string) => {
      if (savingRef.current || loadingRef.current || loadErrorRef.current || readOnlyTruncatedRef.current) return;
      const nextItems = sortStickyNotes(items.map((it) => (it.id === id ? { ...it, pinned: !it.pinned } : it)));
      await persistNotes(nextItems);
    },
    [items, persistNotes],
  );

  const handleDelete = useCallback(
    async (id: string) => {
      if (savingRef.current || loadingRef.current || loadErrorRef.current || readOnlyTruncatedRef.current) return;
      const nextItems = items.filter((it) => it.id !== id);
      const ok = await persistNotes(nextItems);
      if (ok && mountedRef.current) {
        if (editingId === id) {
          setEditingId(null);
          setEditingBody('');
        }
        clearCopied(true);
        setPendingAction((prev) => (editingId === id || (prev?.kind === 'edit' && prev.item?.id === id) ? null : prev));
        actions.toast(tGlobal('notes.deleted'));
      }
    },
    [clearCopied, editingId, items, persistNotes],
  );

  const handleSaveCardEdit = useCallback(
    async (id: string): Promise<boolean> => {
      if (savingRef.current || loadingRef.current || loadErrorRef.current || readOnlyTruncatedRef.current) {
        return false;
      }
      const trimmed = editingBody.trim();
      if (!trimmed) {
        actions.toast(tGlobal('notes.emptyError'), 'error');
        return false;
      }
      const nextItems = items.map((it) => (it.id === id ? { ...it, body: trimmed } : it));
      const ok = await persistNotes(nextItems);
      if (ok && mountedRef.current) {
        setEditingId(null);
        setEditingBody('');
        setPendingAction(null);
        actions.toast(tGlobal('notes.savedNote'));
      }
      return ok;
    },
    [editingBody, items, persistNotes],
  );

  const handleCopy = useCallback(
    async (id: string, body: string) => {
      if (!body) return;
      const seq = ++copySeqRef.current;
      try {
        await copyText(body);
        if (!mountedRef.current || seq !== copySeqRef.current) return;
        setCopiedState({ id, seq });
        if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = setTimeout(() => {
          copiedTimerRef.current = null;
          if (mountedRef.current) setCopiedState(null);
        }, 1800);
      } catch {
        if (!mountedRef.current || seq !== copySeqRef.current) return;
        clearCopied(false);
        actions.toast(tGlobal('common.copyFailed'), 'error');
      }
    },
    [clearCopied],
  );

  const handleSaveRaw = useCallback(async (): Promise<boolean> => {
    if (savingRef.current || loadingRef.current || loadErrorRef.current || readOnlyTruncatedRef.current) {
      return false;
    }
    const parsed = sortStickyNotes(parseStickyNotes(rawDraft));
    const ok = await persistNotes(parsed, rawDraft);
    if (ok && mountedRef.current) {
      setPendingAction(null);
      actions.toast(tGlobal('notes.savedFile'));
    }
    return ok;
  }, [persistNotes, rawDraft]);

  const rawDirty = viewMode === 'raw' && normalizeLf(rawDraft) !== normalizeLf(rawContent);
  const editingOriginal = useMemo(
    () => (editingId ? (items.find((it) => it.id === editingId)?.body ?? '') : ''),
    [editingId, items],
  );
  const inlineEditDirty = viewMode === 'cards' && editingId !== null && editingBody.trim() !== editingOriginal.trim();
  const composerDirty = composerText.trim().length > 0;

  const commitNavigation = useCallback(
    (act: PendingNavAction) => {
      setPendingAction(null);
      if (act.kind === 'view') {
        if (act.mode === 'raw' && viewMode !== 'raw') {
          setRawDraft(rawContentRef.current);
        }
        setEditingId(null);
        setEditingBody('');
        setViewMode(act.mode);
      } else if (act.kind === 'edit') {
        if (act.item) {
          setEditingId(act.item.id);
          setEditingBody(act.item.body);
        } else {
          setEditingId(null);
          setEditingBody('');
        }
      } else if (act.kind === 'refresh') {
        setEditingId(null);
        setEditingBody('');
        void loadNotes();
      } else if (act.kind === 'close') {
        onClose?.();
      } else if (act.kind === 'inspector') {
        actions.setUi({ inspector: { kind: act.tab } });
      }
    },
    [loadNotes, onClose, viewMode],
  );

  const requestViewChange = useCallback(
    (next: ViewMode) => {
      if (savingRef.current || next === viewMode) return;
      const dirty = next === 'cards' ? rawDirty : inlineEditDirty || composerDirty;
      if (dirty) {
        setPendingAction({ kind: 'view', mode: next });
        return;
      }
      commitNavigation({ kind: 'view', mode: next });
    },
    [commitNavigation, composerDirty, inlineEditDirty, rawDirty, viewMode],
  );

  const requestEditItem = useCallback(
    (item: StickyNoteItem | null) => {
      if (savingRef.current || loadingRef.current || loadErrorRef.current || readOnlyTruncatedRef.current) return;
      if (inlineEditDirty) {
        setPendingAction({ kind: 'edit', item });
        return;
      }
      commitNavigation({ kind: 'edit', item });
    },
    [commitNavigation, inlineEditDirty],
  );

  const requestRefresh = useCallback(() => {
    if (savingRef.current) return;
    if (rawDirty || inlineEditDirty) {
      setPendingAction({ kind: 'refresh' });
      return;
    }
    void loadNotes();
  }, [inlineEditDirty, loadNotes, rawDirty]);

  const requestClose = useCallback(() => {
    if (savingRef.current) return;
    if (rawDirty || inlineEditDirty || composerDirty) {
      setPendingAction({ kind: 'close' });
      return;
    }
    onClose?.();
  }, [composerDirty, inlineEditDirty, onClose, rawDirty]);

  const requestInspectorMemory = useCallback(() => {
    if (savingRef.current) return;
    if (rawDirty || inlineEditDirty || composerDirty) {
      setPendingAction({ kind: 'inspector', tab: 'memory' });
      return;
    }
    actions.setUi({ inspector: { kind: 'memory' } });
  }, [composerDirty, inlineEditDirty, rawDirty]);

  const handleSavePending = useCallback(async () => {
    if (!pendingAction || savingRef.current || loadingRef.current || loadErrorRef.current || readOnlyTruncatedRef.current) {
      return;
    }
    const act = pendingAction;
    let ok = true;
    if (rawDirty) {
      ok = await handleSaveRaw();
    } else if (act.kind === 'edit' || act.kind === 'refresh') {
      ok = inlineEditDirty && editingId ? await handleSaveCardEdit(editingId) : true;
    } else if (inlineEditDirty && editingId && composerDirty) {
      const trimmedEdit = editingBody.trim();
      if (!trimmedEdit) {
        actions.toast(tGlobal('notes.emptyError'), 'error');
        ok = false;
      } else {
        const newNote: StickyNoteItem = {
          id: `note-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          timestamp: formatNoteTimestamp(),
          pinned: composerPinned,
          body: composerText.trim(),
        };
        const nextItems = sortStickyNotes([
          newNote,
          ...items.map((it) => (it.id === editingId ? { ...it, body: trimmedEdit } : it)),
        ]);
        ok = await persistNotes(nextItems);
        if (ok && mountedRef.current) {
          setEditingId(null);
          setEditingBody('');
          setComposerText('');
          setComposerPinned(false);
          actions.toast(tGlobal('notes.savedNote'));
        }
      }
    } else if (inlineEditDirty && editingId) {
      ok = await handleSaveCardEdit(editingId);
    } else if (composerDirty) {
      ok = await handleAddNote();
    }
    if (ok && mountedRef.current) commitNavigation(act);
  }, [
    commitNavigation,
    composerDirty,
    composerPinned,
    composerText,
    editingBody,
    editingId,
    handleAddNote,
    handleSaveCardEdit,
    handleSaveRaw,
    inlineEditDirty,
    items,
    pendingAction,
    persistNotes,
    rawDirty,
  ]);

  const handleDiscardPending = useCallback(() => {
    if (!pendingAction || savingRef.current) return;
    const act = pendingAction;
    if (act.kind === 'edit') {
      setEditingId(null);
      setEditingBody('');
    } else if (act.kind === 'refresh') {
      setRawDraft(rawContentRef.current);
      setEditingId(null);
      setEditingBody('');
    } else {
      setRawDraft(rawContentRef.current);
      setEditingId(null);
      setEditingBody('');
      if (act.kind !== 'view' || act.mode === 'raw') {
        setComposerText('');
        setComposerPinned(false);
      }
    }
    commitNavigation(act);
  }, [commitNavigation, pendingAction]);

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return items;
    return items.filter((it) => it.body.toLowerCase().includes(q) || it.timestamp.toLowerCase().includes(q));
  }, [items, search]);

  const writeBlocked = saving || loading || Boolean(loadError) || readOnlyTruncated;

  return (
    <div className={'k-notes' + (embedded ? ' is-embedded' : '')} data-testid="notes-panel" data-scope="global">
      {embedded && <NotesInspectorTabs onSelectMemory={requestInspectorMemory} disabled={saving} />}

      <header className="k-notes-head">
        <div className="k-notes-title-row">
          {!embedded && onClose && (
            <button
              type="button"
              className="k-icon-btn"
              aria-label={t('common.back')}
              disabled={saving}
              onClick={requestClose}
            >
              <UiIcon name="arrow-left" size={20} />
            </button>
          )}
          <h2 className="k-notes-title">
            <UiIcon name="note" size={embedded ? 18 : 20} />
            <span>{t('notes.title')}</span>
          </h2>
          <span className="k-pill k-pill-sm k-pill-neutral k-notes-badge">{t('notes.badge')}</span>
          {savedFlash && (
            <span className="k-notes-saved" role="status">
              <UiIcon name="check" size={13} /> {t('common.saved')}
            </span>
          )}
        </div>

        <div className="k-notes-controls">
          <Segmented
            ariaLabel={t('notes.viewAria')}
            size="sm"
            value={viewMode}
            onChange={requestViewChange}
            options={[
              { value: 'cards', label: t('notes.viewCards') },
              { value: 'raw', label: t('notes.viewRaw') },
            ]}
          />
          <button
            type="button"
            className="k-btn k-btn-sm k-btn-ghost k-notes-refresh"
            aria-label={t('common.refresh')}
            title={t('common.refresh')}
            data-testid="notes-refresh-btn"
            disabled={loading || saving}
            onClick={requestRefresh}
          >
            <UiIcon name="refresh" size={16} />
            {!embedded && <span>{t('common.refresh')}</span>}
          </button>
        </div>
      </header>

      {loadError && (
        <div className="k-notes-error" role="alert">
          <span>{loadError}</span>
          <button type="button" className="k-btn k-btn-sm k-btn-ghost" onClick={() => void loadNotes()}>
            {t('common.retry')}
          </button>
        </div>
      )}

      {readOnlyTruncated && !loadError && (
        <div className="k-notes-unsaved-bar" role="status" data-testid="notes-readonly-banner">
          <span>{t('notes.readOnlyTruncated')}</span>
        </div>
      )}

      {pendingAction && (
        <div className="k-notes-unsaved-bar" role="alert" data-testid="notes-unsaved-guard">
          <span>{t('notes.unsavedSwitchPrompt')}</span>
          <div className="k-notes-unsaved-actions">
            <button
              type="button"
              className="k-btn k-btn-sm k-btn-primary"
              data-testid="notes-unsaved-save"
              disabled={writeBlocked}
              onClick={() => void handleSavePending()}
            >
              {t('notes.saveAndSwitch')}
            </button>
            <button
              type="button"
              className="k-btn k-btn-sm k-btn-ghost"
              data-testid="notes-unsaved-discard"
              disabled={saving}
              onClick={handleDiscardPending}
            >
              {t('notes.discardAndSwitch')}
            </button>
            <button
              type="button"
              className="k-btn k-btn-sm k-btn-ghost"
              data-testid="notes-unsaved-cancel"
              disabled={saving}
              onClick={() => setPendingAction(null)}
            >
              {t('common.cancel')}
            </button>
          </div>
        </div>
      )}

      <div className="k-notes-body">
        {viewMode === 'raw' ? (
          <section className="k-notes-raw-wrap">
            <textarea
              className="k-notes-raw-editor"
              value={rawDraft}
              onChange={(e) => setRawDraft(e.target.value)}
              onKeyDown={(e) => {
                if (isImeEvent(e)) return;
                if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                  e.preventDefault();
                  void handleSaveRaw();
                }
              }}
              placeholder={t('notes.rawPlaceholder')}
              aria-label={t('notes.rawAria')}
              spellCheck={false}
              disabled={writeBlocked}
            />
            <div className="k-notes-raw-foot">
              <span className="k-notes-hint">{rawDirty ? t('notes.unsavedChanges') : t('notes.savedInWorkspace')}</span>
              <button
                type="button"
                className="k-btn k-btn-sm k-btn-primary"
                data-testid="notes-raw-save-btn"
                disabled={writeBlocked}
                onClick={() => void handleSaveRaw()}
              >
                <UiIcon name="save" size={15} /> {t('notes.saveShortcut')}
              </button>
            </div>
          </section>
        ) : (
          <>
            <section className="k-notes-composer" aria-label={t('notes.newNoteAria')}>
              <textarea
                className="k-notes-input"
                rows={embedded ? 3 : 3}
                value={composerText}
                onChange={(e) => setComposerText(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeEvent(e)) return;
                  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                    e.preventDefault();
                    void handleAddNote();
                  }
                }}
                placeholder={t('notes.composerPlaceholder')}
                aria-label={t('notes.composerInputAria')}
                disabled={saving || readOnlyTruncated}
              />
              <div className="k-notes-composer-bar">
                <button
                  type="button"
                  className={'k-pill k-pill-sm k-notes-pin-toggle' + (composerPinned ? ' k-pill-warn is-active' : ' k-pill-neutral')}
                  aria-pressed={composerPinned}
                  data-testid="notes-pin-toggle"
                  disabled={writeBlocked}
                  onClick={() => setComposerPinned((v) => !v)}
                >
                  <UiIcon name="pin" size={14} styleVariant={composerPinned ? 'duotone' : 'line'} />
                  <span>{t('notes.pinToggle')}</span>
                </button>
                <span className="k-notes-hint">{t('notes.savedInWorkspace')}</span>
                <button
                  type="button"
                  className="k-btn k-btn-sm k-btn-primary"
                  data-testid="notes-add-btn"
                  disabled={!composerText.trim() || writeBlocked}
                  onClick={() => void handleAddNote()}
                >
                  {t('notes.addBtn')}
                </button>
              </div>
            </section>

            {(items.length >= 3 || search.length > 0) && (
              <div className="k-notes-search-wrap">
                <UiIcon name="search" size={16} className="k-notes-search-icon" />
                <input
                  type="search"
                  className="k-notes-search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={t('notes.searchPlaceholder')}
                  aria-label={t('notes.searchAria')}
                />
              </div>
            )}

            {loading ? (
              <div className="k-empty">{t('notes.loading')}</div>
            ) : items.length === 0 ? (
              <div className="k-notes-empty" data-testid="notes-empty">
                <div className="k-notes-empty-icon">
                  <UiIcon name="note" size={38} />
                </div>
                <p>{t('notes.empty')}</p>
              </div>
            ) : filteredItems.length === 0 ? (
              <div className="k-empty">{t('notes.noMatch')}</div>
            ) : (
              <div className={'k-notes-list' + (!embedded ? ' k-notes-grid' : '')} role="list">
                {filteredItems.map((item) => {
                  const isEditing = editingId === item.id;
                  const isCopied = copiedState?.id === item.id;
                  return (
                    <article
                      key={item.id}
                      role="listitem"
                      className={'k-note-card' + (item.pinned ? ' is-pinned' : '')}
                      data-testid="note-card"
                    >
                      <div className="k-note-head">
                        <span className="k-note-meta">
                          {item.pinned && (
                            <span className="k-note-pin-badge">
                              <UiIcon name="pin" size={13} styleVariant="duotone" title={t('notes.pinnedTitle')} />
                            </span>
                          )}
                          <span className="k-note-time">{item.timestamp}</span>
                        </span>
                        <div className="k-note-actions">
                          <button
                            type="button"
                            className={'k-note-act' + (item.pinned ? ' is-on' : '')}
                            aria-label={item.pinned ? t('notes.unpin') : t('notes.pin')}
                            title={item.pinned ? t('notes.unpin') : t('notes.pin')}
                            disabled={writeBlocked}
                            onClick={() => void handleTogglePin(item.id)}
                          >
                            <UiIcon name="pin" size={15} styleVariant={item.pinned ? 'duotone' : 'line'} />
                          </button>
                          <button
                            type="button"
                            className={'k-note-act' + (isEditing ? ' is-on' : '')}
                            aria-label={t('common.edit')}
                            title={t('common.edit')}
                            disabled={writeBlocked}
                            onClick={() => requestEditItem(isEditing ? null : item)}
                          >
                            <UiIcon name="edit" size={15} />
                          </button>
                          <button
                            type="button"
                            className={'k-note-act' + (isCopied ? ' is-copied' : '')}
                            data-testid="note-copy-btn"
                            aria-label={isCopied ? t('common.copied') : t('common.copy')}
                            title={isCopied ? t('common.copied') : t('common.copy')}
                            data-copied={isCopied ? 'true' : undefined}
                            disabled={!item.body}
                            onClick={() => void handleCopy(item.id, item.body)}
                          >
                            <UiIcon name={isCopied ? 'check' : 'copy'} size={15} />
                          </button>
                          <button
                            type="button"
                            className="k-note-act is-danger"
                            aria-label={t('common.delete')}
                            title={t('common.delete')}
                            disabled={writeBlocked}
                            onClick={() => void handleDelete(item.id)}
                          >
                            <UiIcon name="trash" size={15} />
                          </button>
                        </div>
                      </div>

                      <div className="k-note-body">
                        {isEditing ? (
                          <div className="k-note-editor">
                            <textarea
                              className="k-note-edit-input"
                              rows={4}
                              value={editingBody}
                              onChange={(e) => setEditingBody(e.target.value)}
                              disabled={saving}
                              onKeyDown={(e) => {
                                if (isImeEvent(e)) return;
                                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                                  e.preventDefault();
                                  void handleSaveCardEdit(item.id);
                                } else if (e.key === 'Escape' && !saving) {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  e.nativeEvent.stopPropagation();
                                  setEditingId(null);
                                  setEditingBody('');
                                  setPendingAction(null);
                                }
                              }}
                              aria-label={t('notes.editContentAria')}
                              autoFocus
                            />
                            <div className="k-note-edit-actions">
                              <button
                                type="button"
                                className="k-btn k-btn-sm k-btn-ghost"
                                data-testid="note-edit-cancel"
                                disabled={saving}
                                onClick={() => {
                                  setEditingId(null);
                                  setEditingBody('');
                                  setPendingAction(null);
                                }}
                              >
                                {t('common.cancel')}
                              </button>
                              <button
                                type="button"
                                className="k-btn k-btn-sm k-btn-primary"
                                data-testid="note-edit-save"
                                disabled={!editingBody.trim() || writeBlocked}
                                onClick={() => void handleSaveCardEdit(item.id)}
                              >
                                {t('common.save')}
                              </button>
                            </div>
                          </div>
                        ) : item.body.trim() ? (
                          <Markdown text={item.body} />
                        ) : (
                          <span className="k-note-blank">{t('notes.blankCard')}</span>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
      <span className="k-sr-only" role="status" aria-live="polite">
        {copiedState ? `${t('common.copiedClipboard')}${copiedState.seq % 2 ? '\u200B' : ''}` : ''}
      </span>
    </div>
  );
}
