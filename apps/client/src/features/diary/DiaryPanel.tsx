import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { EngineToClientPayload } from '@kesoku/protocol';
import { Segmented, UiIcon, formatLocaleDate, isImeEvent, t as tGlobal, useLocale, useT, type MessageKey } from '@kesoku/ui';
import { kesoku } from '../../lib/client';
import { actions, useStore } from '../../lib/store';
import { copyText } from '../../native/selection';
import { Markdown } from '../segments/Markdown';
import {
  buildMonthGrid,
  diaryRelPath,
  extractDateKeyFromFileName,
  formatDiaryTime,
  formatLocalDateKey,
  isValidMonthKey,
  monthKeyOf,
  parseDateKey,
  parseDiaryDocument,
  readDiaryDraft,
  serializeDiaryDay,
  shiftDateKey,
  shiftMonthKey,
  weekdayIndexMonFirst,
  writeDiaryDraft,
  type DiaryEntry,
} from './diaryFormat';
import './diary.css';

type ViewMode = 'cards' | 'history' | 'raw';
type WorkspaceDirEntry = EngineToClientPayload<'workspace.list.result'>['entries'][number];
type WorkspaceReadResult = EngineToClientPayload<'workspace.read.result'>;
type WorkspaceWriteResult = EngineToClientPayload<'workspace.write.result'>;

type PendingNavAction =
  | { kind: 'date'; dateKey: string }
  | { kind: 'view'; mode: ViewMode }
  | { kind: 'edit'; entry: DiaryEntry | null }
  | { kind: 'close' }
  | { kind: 'refresh' };

interface RecordedDayMeta {
  dateKey: string;
  relPath: string;
  size: number;
  mtime: number;
}

const WEEKDAY_KEYS: readonly MessageKey[] = [
  'diary.weekday.mon',
  'diary.weekday.tue',
  'diary.weekday.wed',
  'diary.weekday.thu',
  'diary.weekday.fri',
  'diary.weekday.sat',
  'diary.weekday.sun',
];

const SHA256_RE = /^[0-9a-f]{64}$/;

function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = String((err as { code?: unknown }).code ?? '').toUpperCase();
  if (code === 'NOT_FOUND' || code === 'ENOENT') return true;
  const msg = String((err as { message?: unknown }).message ?? '');
  return /\b(not[_\s-]?found|enoent)\b/i.test(msg);
}

function isFlatDiaryPath(relPath: string): boolean {
  return /^diary\/[^/]+$/i.test(relPath);
}

function normalizeLf(s: string): string {
  return s.replace(/\r\n?/g, '\n');
}

function fmtSize(n: number): string {
  if (n <= 0) return '';
  if (n < 1024) return `${n} B`;
  return `${(n / 1024).toFixed(1)} KiB`;
}

function isValidSha256(v: unknown): v is string {
  return typeof v === 'string' && SHA256_RE.test(v);
}

function isWriteConflict(res: WorkspaceWriteResult | undefined): boolean {
  return Boolean(res && typeof res === 'object' && 'conflict' in res && res.conflict === true);
}

/**
 * Date-based Diary mini-tool (`ui.screen === 'diary'`).
 * Similar quick-jot card experience to NotesPanel, automatically saved per local date
 * in `$AWD/diary/YYYY-MM/YYYY-MM-DD.md` (directly readable/writable by the engine).
 */
export function DiaryPanel({ onClose }: { onClose?: () => void }) {
  const tr = useT();
  const locale = useLocale();
  const connReady = useStore((s) => s.conn.status === 'online' && s.conn.engineOnline);

  // Compute initial local date once so all initial state stays consistent across a midnight boundary.
  const initialToday = useRef<string>(formatLocalDateKey()).current;
  const [todayKey, setTodayKey] = useState<string>(initialToday);
  const [selectedDate, setSelectedDate] = useState<string>(initialToday);
  const [viewMode, setViewMode] = useState<ViewMode>('cards');
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [calendarMonth, setCalendarMonth] = useState<string>(() => monthKeyOf(initialToday));

  // Current day document state
  const [activeRelPath, setActiveRelPath] = useState<string>(() => diaryRelPath(initialToday));
  const [dayTitle, setDayTitle] = useState<string | null>(null);
  const [items, setItems] = useState<DiaryEntry[]>([]);
  const [rawContent, setRawContent] = useState('');
  const [rawDraft, setRawDraft] = useState('');
  const [readOnlyTruncated, setReadOnlyTruncated] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [savedFlash, setSavedFlash] = useState(false);

  // Composer, search, inline card edit, inline delete confirm
  const [composerText, setComposerText] = useState<string>(() => readDiaryDraft(initialToday));
  const [search, setSearch] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingBody, setEditingBody] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [copiedState, setCopiedState] = useState<{ id: string; seq: number } | null>(null);

  // Unsaved-edits navigation guard (no window.confirm)
  const [pendingAction, setPendingAction] = useState<PendingNavAction | null>(null);

  // Month & History indexes
  const [monthDays, setMonthDays] = useState<Record<string, Record<string, RecordedDayMeta>>>({});
  const [legacyFlatDays, setLegacyFlatDays] = useState<Record<string, RecordedDayMeta>>({});
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyFilter, setHistoryFilter] = useState('');

  const mountedRef = useRef(true);
  const savingRef = useRef(false);
  const selectedDateRef = useRef(selectedDate);
  const loadSeqRef = useRef(0);
  const rootSeqRef = useRef(0);
  const historySeqRef = useRef(0);
  const monthWriteRevRef = useRef<Record<string, number>>({});
  const loadedMonthsRef = useRef<Set<string>>(new Set());
  const rootPromiseRef = useRef<Promise<{ ok: boolean; months: string[]; flat: Record<string, RecordedDayMeta> }> | null>(null);
  const legacyFlatRef = useRef<Record<string, RecordedDayMeta>>({});
  const monthDaysRef = useRef<Record<string, Record<string, RecordedDayMeta>>>({});
  const remoteShaRef = useRef<{ known: boolean; sha256: string | null }>({ known: false, sha256: null });
  const prevConnReadyRef = useRef(connReady);
  const dayLoadFailedRef = useRef(false);
  const indexLoadFailedRef = useRef(false);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copySeqRef = useRef(0);

  useEffect(() => {
    selectedDateRef.current = selectedDate;
  }, [selectedDate]);

  useEffect(() => {
    legacyFlatRef.current = legacyFlatDays;
  }, [legacyFlatDays]);

  useEffect(() => {
    monthDaysRef.current = monthDays;
  }, [monthDays]);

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

  // Keep `todayKey` fresh across midnight even while the tab stays open and focused.
  useEffect(() => {
    const syncToday = () => {
      const next = formatLocalDateKey();
      setTodayKey((prev) => (prev === next ? prev : next));
    };
    const onVis = () => {
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') syncToday();
    };
    window.addEventListener('focus', syncToday);
    document.addEventListener('visibilitychange', onVis);

    const now = new Date();
    const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1, 0);
    const delay = Math.max(1000, Math.min(86_400_000, nextMidnight.getTime() - now.getTime()));
    const midnightTimer = setTimeout(syncToday, delay);

    return () => {
      window.removeEventListener('focus', syncToday);
      document.removeEventListener('visibilitychange', onVis);
      clearTimeout(midnightTimer);
    };
  }, [todayKey]);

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

  const loadMonthIndex = useCallback(async (monthKey: string, force = false): Promise<{ ok: boolean; map: Record<string, RecordedDayMeta> }> => {
    if (!isValidMonthKey(monthKey)) return { ok: true, map: {} };
    if (!force && loadedMonthsRef.current.has(monthKey)) {
      return { ok: true, map: monthDaysRef.current[monthKey] ?? {} };
    }
    const revBefore = monthWriteRevRef.current[monthKey] ?? 0;
    try {
      const res = await kesoku.rpc<{ entries?: WorkspaceDirEntry[] }>('workspace.list', { rel_path: `diary/${monthKey}` });
      if (!mountedRef.current) return { ok: true, map: {} };
      // If a local write/delete updated this month while our list RPC was in flight, do not clobber it.
      if ((monthWriteRevRef.current[monthKey] ?? 0) !== revBefore) {
        return { ok: true, map: monthDaysRef.current[monthKey] ?? {} };
      }
      const map: Record<string, RecordedDayMeta> = {};
      for (const e of res?.entries ?? []) {
        if (e.kind !== 'file') continue;
        const dk = extractDateKeyFromFileName(e.name);
        if (!dk || monthKeyOf(dk) !== monthKey) continue;
        map[dk] = {
          dateKey: dk,
          relPath: e.rel_path || diaryRelPath(dk),
          size: Number(e.bytes ?? e.size ?? 0),
          mtime: Number(e.mtime ?? e.updated_at ?? 0),
        };
      }
      loadedMonthsRef.current.add(monthKey);
      setMonthDays((prev) => ({ ...prev, [monthKey]: map }));
      return { ok: true, map };
    } catch (err) {
      if (!mountedRef.current) return { ok: false, map: {} };
      if (isNotFoundError(err)) {
        if ((monthWriteRevRef.current[monthKey] ?? 0) !== revBefore) {
          return { ok: true, map: monthDaysRef.current[monthKey] ?? {} };
        }
        loadedMonthsRef.current.add(monthKey);
        setMonthDays((prev) => ({ ...prev, [monthKey]: {} }));
        return { ok: true, map: {} };
      }
      indexLoadFailedRef.current = true;
      return { ok: false, map: monthDaysRef.current[monthKey] ?? {} };
    }
  }, []);

  const loadRootIndex = useCallback(async (): Promise<{ ok: boolean; months: string[]; flat: Record<string, RecordedDayMeta> }> => {
    const reqSeq = ++rootSeqRef.current;
    const p = (async () => {
      try {
        const res = await kesoku.rpc<{ entries?: WorkspaceDirEntry[] }>('workspace.list', { rel_path: 'diary' });
        if (!mountedRef.current || reqSeq !== rootSeqRef.current) {
          return { ok: true, months: [], flat: legacyFlatRef.current };
        }
        const months: string[] = [];
        const flat: Record<string, RecordedDayMeta> = {};
        for (const e of res?.entries ?? []) {
          if (e.kind === 'dir' && isValidMonthKey(e.name)) {
            months.push(e.name);
          } else if (e.kind === 'file') {
            const dk = extractDateKeyFromFileName(e.name);
            if (dk) {
              flat[dk] = {
                dateKey: dk,
                relPath: e.rel_path || `diary/${dk}.md`,
                size: Number(e.bytes ?? e.size ?? 0),
                mtime: Number(e.mtime ?? e.updated_at ?? 0),
              };
            }
          }
        }
        months.sort((a, b) => b.localeCompare(a));
        setLegacyFlatDays(flat);
        legacyFlatRef.current = flat;
        return { ok: true, months, flat };
      } catch (err) {
        if (!mountedRef.current || reqSeq !== rootSeqRef.current) {
          return { ok: false, months: [], flat: legacyFlatRef.current };
        }
        if (isNotFoundError(err)) {
          setLegacyFlatDays({});
          legacyFlatRef.current = {};
          return { ok: true, months: [], flat: {} };
        }
        indexLoadFailedRef.current = true;
        return { ok: false, months: [], flat: legacyFlatRef.current };
      }
    })();
    rootPromiseRef.current = p;
    return p;
  }, []);

  const applyReadDocument = useCallback((relPath: string, res: Partial<WorkspaceReadResult> | undefined) => {
    const content = normalizeLf(res?.content ?? '');
    const truncatedOrReadOnly =
      res?.truncated === true || res?.writable === false || (res?.kind !== undefined && res.kind !== 'text');
    const parsed = parseDiaryDocument(content);
    setActiveRelPath(relPath);
    setDayTitle(parsed.dayTitle);
    setRawContent(content);
    setRawDraft(content);
    setItems(parsed.entries);
    setReadOnlyTruncated(truncatedOrReadOnly);
    remoteShaRef.current = isValidSha256(res?.sha256)
      ? { known: true, sha256: res.sha256 }
      : { known: false, sha256: null };
  }, []);

  const loadDay = useCallback(
    async (dateKey: string) => {
      const seq = ++loadSeqRef.current;
      const indexedPath = monthDaysRef.current[monthKeyOf(dateKey)]?.[dateKey]?.relPath;
      const canonical = indexedPath || diaryRelPath(dateKey);
      setLoading(true);
      setLoadError(null);
      setReadOnlyTruncated(false);
      setActiveRelPath(canonical);
      setDayTitle(null);
      setItems([]);
      setRawContent('');
      setRawDraft('');
      setEditingId(null);
      setEditingBody('');
      setConfirmDeleteId(null);
      clearCopied(true);
      setSearch('');
      remoteShaRef.current = { known: false, sha256: null };

      try {
        const res = await kesoku.rpc<Partial<WorkspaceReadResult>>('workspace.read', { rel_path: canonical });
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        dayLoadFailedRef.current = false;
        applyReadDocument(canonical, res);
      } catch (err) {
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        if (isNotFoundError(err)) {
          if (rootPromiseRef.current) {
            await rootPromiseRef.current.catch(() => {});
            if (!mountedRef.current || seq !== loadSeqRef.current) return;
          }
          const flatMeta = legacyFlatRef.current[dateKey];
          if (flatMeta && flatMeta.relPath !== canonical) {
            try {
              const flatRes = await kesoku.rpc<Partial<WorkspaceReadResult>>('workspace.read', { rel_path: flatMeta.relPath });
              if (!mountedRef.current || seq !== loadSeqRef.current) return;
              dayLoadFailedRef.current = false;
              applyReadDocument(flatMeta.relPath, flatRes);
              return;
            } catch (flatErr) {
              if (!mountedRef.current || seq !== loadSeqRef.current) return;
              if (!isNotFoundError(flatErr)) {
                dayLoadFailedRef.current = true;
                setLoadError(tGlobal('diary.readFailed'));
                return;
              }
            }
          }
          dayLoadFailedRef.current = false;
          setActiveRelPath(diaryRelPath(dateKey));
          setDayTitle(null);
          setRawContent('');
          setRawDraft('');
          setItems([]);
          setReadOnlyTruncated(false);
          // File does not exist yet -> CAS expects null on first create.
          remoteShaRef.current = { known: true, sha256: null };
        } else {
          dayLoadFailedRef.current = true;
          setActiveRelPath(canonical);
          setLoadError(tGlobal('diary.readFailed'));
        }
      } finally {
        if (mountedRef.current && seq === loadSeqRef.current) setLoading(false);
      }
    },
    [applyReadDocument, clearCopied],
  );

  const loadAllHistory = useCallback(
    async (force = false) => {
      const seq = ++historySeqRef.current;
      setHistoryLoading(true);
      setHistoryError(null);
      try {
        const root = await loadRootIndex();
        if (!mountedRef.current || seq !== historySeqRef.current) return;
        if (!root.ok) {
          setHistoryError(tGlobal('diary.historyReadFailed'));
          return;
        }
        const activeMonths = new Set(root.months);
        if (force) {
          for (const mk of Array.from(loadedMonthsRef.current)) {
            if (!activeMonths.has(mk)) loadedMonthsRef.current.delete(mk);
          }
          setMonthDays((prev) => {
            const next: Record<string, Record<string, RecordedDayMeta>> = {};
            for (const [mk, map] of Object.entries(prev)) {
              if (activeMonths.has(mk)) next[mk] = map;
            }
            return next;
          });
        }
        let anyFailed = false;
        const batchSize = 6;
        for (let i = 0; i < root.months.length; i += batchSize) {
          const results = await Promise.all(root.months.slice(i, i + batchSize).map((mk) => loadMonthIndex(mk, force)));
          if (!mountedRef.current || seq !== historySeqRef.current) return;
          if (results.some((r) => !r.ok)) anyFailed = true;
        }
        if (anyFailed) setHistoryError(tGlobal('diary.historyReadFailed'));
      } finally {
        if (mountedRef.current && seq === historySeqRef.current) setHistoryLoading(false);
      }
    },
    [loadMonthIndex, loadRootIndex],
  );

  // Initial root scan on mount (the `[selectedDate]` effect handles the initial day + month load).
  useEffect(() => {
    void loadRootIndex();
  }, [loadRootIndex]);

  // Load selected day & its month index whenever `selectedDate` changes.
  useEffect(() => {
    setComposerText(readDiaryDraft(selectedDate));
    setCalendarMonth(monthKeyOf(selectedDate));
    void loadDay(selectedDate);
    void loadMonthIndex(monthKeyOf(selectedDate));
  }, [selectedDate, loadDay, loadMonthIndex]);

  const calendarCells = useMemo(() => buildMonthGrid(calendarMonth), [calendarMonth]);

  // Lazily populate calendar dots for the active month and any visible leading/trailing months.
  useEffect(() => {
    if (!calendarOpen) return;
    const monthsToLoad = new Set<string>([calendarMonth]);
    for (const c of calendarCells) monthsToLoad.add(monthKeyOf(c.dateKey));
    for (const mk of monthsToLoad) void loadMonthIndex(mk);
  }, [calendarCells, calendarMonth, calendarOpen, loadMonthIndex]);

  // Load history index whenever History view opens.
  useEffect(() => {
    if (viewMode === 'history') void loadAllHistory(false);
  }, [viewMode, loadAllHistory]);

  const markDayRecorded = useCallback((dateKey: string, relPath: string, bytes: number) => {
    const mk = monthKeyOf(dateKey);
    monthWriteRevRef.current[mk] = (monthWriteRevRef.current[mk] ?? 0) + 1;
    const meta: RecordedDayMeta = { dateKey, relPath, size: bytes, mtime: Date.now() / 1000 };
    if (isFlatDiaryPath(relPath)) {
      setLegacyFlatDays((prev) => ({ ...prev, [dateKey]: meta }));
    } else {
      setMonthDays((prev) => ({
        ...prev,
        [mk]: { ...(prev[mk] ?? {}), [dateKey]: meta },
      }));
    }
  }, []);

  const markDayRemoved = useCallback((dateKey: string, relPath: string) => {
    const mk = monthKeyOf(dateKey);
    monthWriteRevRef.current[mk] = (monthWriteRevRef.current[mk] ?? 0) + 1;
    if (isFlatDiaryPath(relPath)) {
      setLegacyFlatDays((prev) => {
        if (!(dateKey in prev)) return prev;
        const next = { ...prev };
        delete next[dateKey];
        return next;
      });
    } else {
      setMonthDays((prev) => {
        const cur = prev[mk];
        if (!cur || !(dateKey in cur)) return prev;
        const nextMonth = { ...cur };
        delete nextMonth[dateKey];
        return { ...prev, [mk]: nextMonth };
      });
    }
  }, []);

  const persistDay = useCallback(
    async (
      dateKey: string,
      relPath: string,
      nextItems: DiaryEntry[],
      nextRaw?: string,
      nextDayTitle?: string | null,
    ): Promise<boolean> => {
      if (savingRef.current || readOnlyTruncated) return false;
      const content = normalizeLf(nextRaw !== undefined ? nextRaw : serializeDiaryDay(nextItems, dateKey, nextDayTitle));
      const isEmpty = !content.trim();
      savingRef.current = true;
      setSaving(true);
      try {
        if (isEmpty) {
          // If we know the remote SHA-256, verify before deleting so we never erase concurrent edits.
          if (remoteShaRef.current.known && remoteShaRef.current.sha256) {
            try {
              const latest = await kesoku.rpc<Partial<WorkspaceReadResult>>(
                'workspace.read',
                { rel_path: relPath },
                { noQueue: true },
              );
              if (isValidSha256(latest?.sha256) && latest.sha256 !== remoteShaRef.current.sha256) {
                if (mountedRef.current) actions.toast(tGlobal('diary.conflictError'), 'error');
                return false;
              }
            } catch (checkErr) {
              if (!isNotFoundError(checkErr)) throw checkErr;
            }
          }
          try {
            await kesoku.rpc('workspace.delete', { path: relPath }, { noQueue: true });
          } catch (err) {
            if (!isNotFoundError(err)) throw err;
          }
          if (!mountedRef.current || selectedDateRef.current !== dateKey) {
            markDayRemoved(dateKey, relPath);
            return true;
          }
          setItems([]);
          setDayTitle(null);
          setRawContent('');
          setRawDraft('');
          setSearch('');
          setLoadError(null);
          remoteShaRef.current = { known: true, sha256: null };
          markDayRemoved(dateKey, relPath);
          flashSaved();
          return true;
        }

        const writePayload: Record<string, unknown> = {
          path: relPath,
          content,
          overwrite: true,
          ...(remoteShaRef.current.known ? { expected_sha256: remoteShaRef.current.sha256 } : {}),
        };
        const res = await kesoku.rpc<WorkspaceWriteResult>('workspace.write', writePayload, { noQueue: true });
        if (isWriteConflict(res)) {
          if (mountedRef.current) actions.toast(tGlobal('diary.conflictError'), 'error');
          return false;
        }
        const byteLen = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(content).length : content.length;
        markDayRecorded(dateKey, relPath, byteLen);
        if (!mountedRef.current || selectedDateRef.current !== dateKey) return true;

        const parsedTitle = nextDayTitle !== undefined ? nextDayTitle : parseDiaryDocument(content).dayTitle;
        setItems(nextItems);
        setDayTitle(parsedTitle);
        setRawContent(content);
        setRawDraft(content);
        if (nextItems.length === 0) setSearch('');
        setLoadError(null);
        remoteShaRef.current =
          res && 'sha256' in res && isValidSha256(res.sha256)
            ? { known: true, sha256: res.sha256 }
            : { known: false, sha256: null };
        flashSaved();
        return true;
      } catch {
        if (mountedRef.current) actions.toast(tGlobal('diary.saveFailed'), 'error');
        return false;
      } finally {
        savingRef.current = false;
        if (mountedRef.current) setSaving(false);
      }
    },
    [flashSaved, markDayRecorded, markDayRemoved, readOnlyTruncated],
  );

  const handleComposerChange = useCallback(
    (val: string) => {
      setComposerText(val);
      writeDiaryDraft(selectedDate, val, todayKey);
    },
    [selectedDate, todayKey],
  );

  const handleAddEntry = useCallback(async () => {
    const body = composerText.trim();
    if (!body || savingRef.current || loading || loadError || readOnlyTruncated) return;
    const newEntry: DiaryEntry = {
      id: `diary-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: formatDiaryTime(),
      body,
    };
    const nextItems = [newEntry, ...items];
    const ok = await persistDay(selectedDate, activeRelPath, nextItems, undefined, dayTitle);
    if (ok && mountedRef.current && selectedDateRef.current === selectedDate) {
      setComposerText('');
      writeDiaryDraft(selectedDate, '', todayKey);
    }
  }, [activeRelPath, composerText, dayTitle, items, loadError, loading, persistDay, readOnlyTruncated, selectedDate, todayKey]);

  const handleSaveCardEdit = useCallback(
    async (id: string): Promise<boolean> => {
      if (savingRef.current || loading || loadError || readOnlyTruncated) return false;
      const trimmed = editingBody.trim();
      if (!trimmed) {
        actions.toast(tGlobal('diary.emptyError'), 'error');
        return false;
      }
      const nextItems = items.map((it) => (it.id === id ? { ...it, body: trimmed } : it));
      const ok = await persistDay(selectedDate, activeRelPath, nextItems, undefined, dayTitle);
      if (ok && mountedRef.current) {
        setEditingId(null);
        setEditingBody('');
        setPendingAction(null);
        actions.toast(tGlobal('diary.savedEntry'));
      }
      return ok;
    },
    [activeRelPath, dayTitle, editingBody, items, loadError, loading, persistDay, readOnlyTruncated, selectedDate],
  );

  const handleDeleteEntry = useCallback(
    async (id: string) => {
      if (savingRef.current || loading || loadError || readOnlyTruncated) return;
      const nextItems = items.filter((it) => it.id !== id);
      const ok = await persistDay(selectedDate, activeRelPath, nextItems, undefined, dayTitle);
      if (ok && mountedRef.current) {
        setConfirmDeleteId(null);
        if (editingId === id) {
          setEditingId(null);
          setEditingBody('');
        }
        clearCopied(true);
        setPendingAction((prev) => (prev?.kind === 'edit' && prev.entry?.id === id ? null : prev));
        actions.toast(tGlobal('diary.deleted'));
      }
    },
    [activeRelPath, clearCopied, dayTitle, editingId, items, loadError, loading, persistDay, readOnlyTruncated, selectedDate],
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
    if (savingRef.current || loading || loadError || readOnlyTruncated) return false;
    const parsed = parseDiaryDocument(rawDraft);
    const ok = await persistDay(selectedDate, activeRelPath, parsed.entries, rawDraft, parsed.dayTitle);
    if (ok && mountedRef.current) {
      setPendingAction(null);
      actions.toast(tGlobal('diary.savedFile', { path: activeRelPath }));
    }
    return ok;
  }, [activeRelPath, loadError, loading, persistDay, rawDraft, readOnlyTruncated, selectedDate]);

  const rawDirty = viewMode === 'raw' && normalizeLf(rawDraft) !== normalizeLf(rawContent);
  const editingOriginal = useMemo(
    () => (editingId ? (items.find((it) => it.id === editingId)?.body ?? '') : ''),
    [editingId, items],
  );
  const inlineEditDirty = viewMode === 'cards' && editingId !== null && editingBody.trim() !== editingOriginal.trim();
  const hasUnsavedChanges = rawDirty || inlineEditDirty;

  // Auto-recover after cold boot restore or transient disconnect once engine reconnects.
  // Never wipe dirty Raw/inline edits or interrupt an in-flight save on reconnect.
  useEffect(() => {
    const wasReady = prevConnReadyRef.current;
    prevConnReadyRef.current = connReady;
    if (!connReady || wasReady) return;
    const needDayReload = dayLoadFailedRef.current || loadError !== null;
    const needIndexReload = indexLoadFailedRef.current || historyError !== null;
    if (!needDayReload && !needIndexReload) return;

    if (needIndexReload) {
      indexLoadFailedRef.current = false;
      void loadRootIndex();
      void loadMonthIndex(monthKeyOf(selectedDate), true);
      if (viewMode === 'history') void loadAllHistory(true);
    }
    if (needDayReload && !hasUnsavedChanges && !savingRef.current) {
      dayLoadFailedRef.current = false;
      if (!needIndexReload) {
        void loadRootIndex();
        void loadMonthIndex(monthKeyOf(selectedDate), true);
      }
      void loadDay(selectedDate);
    }
  }, [
    connReady,
    hasUnsavedChanges,
    historyError,
    loadAllHistory,
    loadDay,
    loadError,
    loadMonthIndex,
    loadRootIndex,
    selectedDate,
    viewMode,
  ]);

  const runRefreshNow = useCallback(async () => {
    const nextToday = formatLocalDateKey();
    setTodayKey(nextToday);
    if (viewMode === 'history') {
      await loadAllHistory(true);
    } else {
      await Promise.all([loadDay(selectedDate), loadMonthIndex(calendarMonth, true), loadRootIndex()]);
    }
  }, [calendarMonth, loadAllHistory, loadDay, loadMonthIndex, loadRootIndex, selectedDate, viewMode]);

  const commitNavigation = useCallback(
    (act: PendingNavAction) => {
      setPendingAction(null);
      if (act.kind === 'date') {
        setSelectedDate(act.dateKey);
        setCalendarOpen(false);
        if (viewMode === 'history') setViewMode('cards');
      } else if (act.kind === 'view') {
        if (act.mode === 'raw' && viewMode !== 'raw') {
          setRawDraft(rawContent);
        }
        setEditingId(null);
        setEditingBody('');
        setViewMode(act.mode);
      } else if (act.kind === 'edit') {
        if (act.entry) {
          setEditingId(act.entry.id);
          setEditingBody(act.entry.body);
        } else {
          setEditingId(null);
          setEditingBody('');
        }
      } else if (act.kind === 'close') {
        onClose?.();
      } else if (act.kind === 'refresh') {
        setEditingId(null);
        setEditingBody('');
        void runRefreshNow();
      }
    },
    [onClose, rawContent, runRefreshNow, viewMode],
  );

  const requestEditEntry = useCallback(
    (entry: DiaryEntry | null) => {
      if (savingRef.current) return;
      if (hasUnsavedChanges) {
        setPendingAction({ kind: 'edit', entry });
        return;
      }
      commitNavigation({ kind: 'edit', entry });
    },
    [commitNavigation, hasUnsavedChanges],
  );

  const requestDateChange = useCallback(
    (nextDate: string) => {
      if (savingRef.current) return;
      if (nextDate === selectedDate) {
        setCalendarOpen(false);
        if (viewMode === 'history') setViewMode('cards');
        return;
      }
      if (hasUnsavedChanges) {
        setPendingAction({ kind: 'date', dateKey: nextDate });
        return;
      }
      commitNavigation({ kind: 'date', dateKey: nextDate });
    },
    [commitNavigation, hasUnsavedChanges, selectedDate, viewMode],
  );

  const requestViewChange = useCallback(
    (nextMode: ViewMode) => {
      if (savingRef.current || nextMode === viewMode) return;
      if (hasUnsavedChanges) {
        setPendingAction({ kind: 'view', mode: nextMode });
        return;
      }
      commitNavigation({ kind: 'view', mode: nextMode });
    },
    [commitNavigation, hasUnsavedChanges, viewMode],
  );

  const requestClose = useCallback(() => {
    if (savingRef.current) return;
    if (hasUnsavedChanges) {
      setPendingAction({ kind: 'close' });
      return;
    }
    onClose?.();
  }, [hasUnsavedChanges, onClose]);

  const requestRefresh = useCallback(() => {
    if (savingRef.current) return;
    if (hasUnsavedChanges) {
      setPendingAction({ kind: 'refresh' });
      return;
    }
    void runRefreshNow();
  }, [hasUnsavedChanges, runRefreshNow]);

  const handleRetryDay = useCallback(() => {
    void loadRootIndex();
    void loadMonthIndex(monthKeyOf(selectedDate), true);
    void loadDay(selectedDate);
  }, [loadDay, loadMonthIndex, loadRootIndex, selectedDate]);

  // All recorded dates across cached months + legacy flat files
  const recordedDateMap = useMemo(() => {
    const merged: Record<string, RecordedDayMeta> = { ...legacyFlatDays };
    for (const monthMap of Object.values(monthDays)) {
      for (const [dk, meta] of Object.entries(monthMap)) {
        merged[dk] = meta;
      }
    }
    return merged;
  }, [legacyFlatDays, monthDays]);

  const calendarMonthRecordedCount = useMemo(() => {
    let count = 0;
    for (const dk of Object.keys(recordedDateMap)) {
      if (monthKeyOf(dk) === calendarMonth) count += 1;
    }
    return count;
  }, [calendarMonth, recordedDateMap]);

  const totalRecordedDays = useMemo(() => Object.keys(recordedDateMap).length, [recordedDateMap]);

  useEffect(() => {
    if (totalRecordedDays === 0 && historyFilter) setHistoryFilter('');
  }, [historyFilter, totalRecordedDays]);

  const historyGroups = useMemo(() => {
    const q = historyFilter.trim().toLowerCase();
    const allDays = Object.values(recordedDateMap)
      .filter((d) => !q || d.dateKey.toLowerCase().includes(q))
      .sort((a, b) => b.dateKey.localeCompare(a.dateKey));
    const grouped = new Map<string, RecordedDayMeta[]>();
    for (const d of allDays) {
      const mk = monthKeyOf(d.dateKey);
      const list = grouped.get(mk) ?? [];
      list.push(d);
      grouped.set(mk, list);
    }
    return Array.from(grouped.entries()).sort((a, b) => b[0].localeCompare(a[0]));
  }, [historyFilter, recordedDateMap]);

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return items;
    return items.filter((it) => it.body.toLowerCase().includes(q) || it.timestamp.toLowerCase().includes(q));
  }, [items, search]);

  const yesterdayKey = useMemo(() => shiftDateKey(todayKey, -1), [todayKey]);
  const isToday = selectedDate === todayKey;
  const isYesterday = selectedDate === yesterdayKey;
  const canGoNextDay = selectedDate < todayKey;
  const canGoNextMonth = calendarMonth < monthKeyOf(todayKey);

  const selectedWeekday = tr(WEEKDAY_KEYS[weekdayIndexMonFirst(selectedDate)]!);

  const formatMonthLabel = useCallback(
    (mk: string) => {
      const d = parseDateKey(`${mk}-01`);
      if (!d) return mk;
      return formatLocaleDate(d, { year: 'numeric', month: 'long' }, locale);
    },
    [locale],
  );

  const dayWriteBlocked = saving || loading || Boolean(loadError) || readOnlyTruncated;

  return (
    <div className="k-diary" data-testid="diary-panel">
      <header className="k-diary-head">
        <div className="k-diary-title-row">
          {onClose && (
            <button
              type="button"
              className="k-icon-btn"
              aria-label={tr('common.back')}
              disabled={saving}
              onClick={requestClose}
            >
              <UiIcon name="arrow-left" size={20} />
            </button>
          )}
          <h2 className="k-diary-title">
            <UiIcon name="diary" size={20} />
            <span>{tr('diary.title')}</span>
          </h2>
          <span className="k-pill k-pill-sm k-pill-neutral k-diary-badge">
            {viewMode === 'history' ? 'diary/' : activeRelPath}
          </span>
          {savedFlash && (
            <span className="k-diary-saved" role="status">
              <UiIcon name="check" size={13} /> {tr('common.saved')}
            </span>
          )}
        </div>

        <div className="k-diary-controls">
          <Segmented
            ariaLabel={tr('diary.viewAria')}
            size="sm"
            value={viewMode}
            onChange={requestViewChange}
            options={[
              { value: 'cards', label: tr('diary.viewCards') },
              { value: 'history', label: tr('diary.viewHistory') },
              { value: 'raw', label: tr('diary.viewRaw') },
            ]}
          />
          <button
            type="button"
            className="k-btn k-btn-sm k-btn-ghost k-diary-refresh"
            aria-label={tr('common.refresh')}
            title={tr('common.refresh')}
            data-testid="diary-refresh-btn"
            disabled={loading || saving || historyLoading}
            onClick={requestRefresh}
          >
            <UiIcon name="refresh" size={16} />
            <span>{tr('common.refresh')}</span>
          </button>
        </div>
      </header>

      {loadError && viewMode !== 'history' && (
        <div className="k-diary-error" role="alert">
          <span>{loadError}</span>
          <button type="button" className="k-btn k-btn-sm k-btn-ghost" onClick={handleRetryDay}>
            {tr('common.retry')}
          </button>
        </div>
      )}

      {readOnlyTruncated && viewMode !== 'history' && !loadError && (
        <div className="k-diary-unsaved-bar" role="status" data-testid="diary-readonly-banner">
          <span>{tr('diary.readOnlyTruncated')}</span>
        </div>
      )}

      {pendingAction && (
        <div className="k-diary-unsaved-bar" role="alert" data-testid="diary-unsaved-guard">
          <span>{tr('diary.unsavedSwitchPrompt', { date: selectedDate })}</span>
          <div className="k-diary-unsaved-actions">
            <button
              type="button"
              className="k-btn k-btn-sm k-btn-primary"
              data-testid="diary-unsaved-save"
              disabled={dayWriteBlocked}
              onClick={async () => {
                const ok = rawDirty ? await handleSaveRaw() : editingId ? await handleSaveCardEdit(editingId) : true;
                if (ok && mountedRef.current) commitNavigation(pendingAction);
              }}
            >
              {tr('diary.saveAndSwitch')}
            </button>
            <button
              type="button"
              className="k-btn k-btn-sm k-btn-ghost"
              data-testid="diary-unsaved-discard"
              disabled={saving}
              onClick={() => {
                setRawDraft(rawContent);
                setEditingId(null);
                setEditingBody('');
                commitNavigation(pendingAction);
              }}
            >
              {tr('diary.discardAndSwitch')}
            </button>
            <button
              type="button"
              className="k-btn k-btn-sm k-btn-ghost"
              disabled={saving}
              onClick={() => setPendingAction(null)}
            >
              {tr('common.cancel')}
            </button>
          </div>
        </div>
      )}

      <div className="k-diary-body">
        {viewMode !== 'history' && (
          <section className="k-diary-datebar-wrap" aria-label={tr('diary.toggleCalendarAria')}>
            <div className="k-diary-datebar">
              <div className="k-diary-datebar-main">
                <button
                  type="button"
                  className="k-diary-nav-btn"
                  aria-label={tr('diary.prevDayAria')}
                  data-testid="diary-prev-day"
                  disabled={saving}
                  onClick={() => requestDateChange(shiftDateKey(selectedDate, -1))}
                >
                  <UiIcon name="chevron-left" size={18} />
                </button>

                <button
                  type="button"
                  className={'k-diary-date-pill' + (calendarOpen ? ' is-open' : '')}
                  aria-expanded={calendarOpen}
                  aria-label={tr('diary.toggleCalendarAria')}
                  data-testid="diary-date-pill"
                  onClick={() => setCalendarOpen((v) => !v)}
                >
                  <UiIcon name="calendar" size={16} />
                  <span className="k-diary-date-text">{selectedDate}</span>
                  <span className="k-diary-weekday">{selectedWeekday}</span>
                  {isToday && <span className="k-diary-today-chip">{tr('diary.today')}</span>}
                  {isYesterday && <span className="k-diary-rel-chip">{tr('diary.yesterday')}</span>}
                  <UiIcon name={calendarOpen ? 'chevron-up' : 'chevron-down'} size={15} />
                </button>

                <button
                  type="button"
                  className="k-diary-nav-btn"
                  aria-label={tr('diary.nextDayAria')}
                  data-testid="diary-next-day"
                  disabled={!canGoNextDay || saving}
                  onClick={() => requestDateChange(shiftDateKey(selectedDate, 1))}
                >
                  <UiIcon name="chevron-right" size={18} />
                </button>
              </div>

              {!isToday && (
                <button
                  type="button"
                  className="k-btn k-btn-sm k-btn-ghost k-diary-jump-today"
                  data-testid="diary-jump-today"
                  disabled={saving}
                  onClick={() => requestDateChange(todayKey)}
                >
                  {tr('diary.jumpToday')}
                </button>
              )}
            </div>

            {calendarOpen && (
              <div className="k-diary-cal" data-testid="diary-calendar">
                <div className="k-diary-cal-head">
                  <button
                    type="button"
                    className="k-diary-cal-nav"
                    aria-label={tr('diary.prevMonthAria')}
                    data-testid="diary-prev-month"
                    onClick={() => setCalendarMonth((m) => shiftMonthKey(m, -1))}
                  >
                    <UiIcon name="chevron-left" size={16} />
                  </button>
                  <div className="k-diary-cal-title">
                    <span>{formatMonthLabel(calendarMonth)}</span>
                    <span className="k-diary-cal-count">{tr('diary.monthCount', { count: calendarMonthRecordedCount })}</span>
                  </div>
                  <button
                    type="button"
                    className="k-diary-cal-nav"
                    aria-label={tr('diary.nextMonthAria')}
                    data-testid="diary-next-month"
                    disabled={!canGoNextMonth}
                    onClick={() => setCalendarMonth((m) => shiftMonthKey(m, 1))}
                  >
                    <UiIcon name="chevron-right" size={16} />
                  </button>
                </div>

                <div className="k-diary-cal-weekdays" aria-hidden>
                  {WEEKDAY_KEYS.map((wk) => (
                    <span key={wk} className="k-diary-cal-wd">
                      {tr(wk)}
                    </span>
                  ))}
                </div>

                <div className="k-diary-cal-grid" role="group" aria-label={formatMonthLabel(calendarMonth)}>
                  {calendarCells.map((cell) => {
                    const isSelected = cell.dateKey === selectedDate;
                    const isCellToday = cell.dateKey === todayKey;
                    const hasEntry = Boolean(recordedDateMap[cell.dateKey]);
                    const isFuture = cell.dateKey > todayKey && !hasEntry && !isSelected;
                    const labelParts = [cell.dateKey];
                    if (isCellToday) labelParts.push(tr('diary.today'));
                    if (hasEntry) labelParts.push(tr('diary.defaultLabel'));
                    return (
                      <button
                        key={cell.dateKey}
                        type="button"
                        className={
                          'k-diary-cal-cell' +
                          (!cell.inMonth ? ' is-out' : '') +
                          (isSelected ? ' is-selected' : '') +
                          (isCellToday ? ' is-today' : '') +
                          (hasEntry ? ' has-entry' : '') +
                          (isFuture ? ' is-future' : '')
                        }
                        disabled={isFuture || saving}
                        data-date={cell.dateKey}
                        data-has-entry={hasEntry ? 'true' : undefined}
                        aria-label={labelParts.join(' · ')}
                        aria-pressed={isSelected}
                        onClick={() => requestDateChange(cell.dateKey)}
                      >
                        <span>{cell.day}</span>
                        {hasEntry && <span className="k-diary-cal-dot" aria-hidden />}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </section>
        )}

        {viewMode === 'history' ? (
          <section className="k-diary-history" data-testid="diary-history">
            {historyError && (
              <div className="k-diary-error k-diary-error-inline" role="alert" data-testid="diary-history-error">
                <span>{historyError}</span>
                <button type="button" className="k-btn k-btn-sm k-btn-ghost" onClick={() => void loadAllHistory(true)}>
                  {tr('common.retry')}
                </button>
              </div>
            )}

            <div className="k-diary-history-head">
              <span className="k-diary-history-summary">
                {tr('diary.historySummary', { count: totalRecordedDays })}
              </span>
              {!isToday && (
                <button
                  type="button"
                  className="k-btn k-btn-sm k-btn-ghost"
                  disabled={saving}
                  onClick={() => requestDateChange(todayKey)}
                >
                  {tr('diary.jumpToday')}
                </button>
              )}
            </div>

            {(totalRecordedDays >= 5 || historyFilter.length > 0) && (
              <div className="k-diary-search-wrap">
                <UiIcon name="search" size={16} className="k-diary-search-icon" />
                <input
                  type="search"
                  className="k-diary-search"
                  value={historyFilter}
                  onChange={(e) => setHistoryFilter(e.target.value)}
                  placeholder={tr('diary.historyFilterPlaceholder')}
                  aria-label={tr('diary.historyFilterAria')}
                />
              </div>
            )}

            {historyLoading && totalRecordedDays === 0 ? (
              <div className="k-empty">{tr('diary.historyLoading')}</div>
            ) : totalRecordedDays === 0 && !historyError ? (
              <div className="k-diary-empty" data-testid="diary-history-empty">
                <div className="k-diary-empty-icon">
                  <UiIcon name="diary" size={38} />
                </div>
                <p>{tr('diary.historyEmpty')}</p>
              </div>
            ) : totalRecordedDays === 0 && historyError ? null : historyGroups.length === 0 ? (
              <div className="k-empty">{tr('diary.historyNoMatch')}</div>
            ) : (
              <div className="k-diary-history-months">
                {historyGroups.map(([mk, days]) => (
                  <div key={mk} className="k-diary-month-group">
                    <div className="k-diary-month-header">
                      <span className="k-diary-month-name">{formatMonthLabel(mk)}</span>
                      <span className="k-pill k-pill-sm k-pill-neutral">{tr('diary.monthCount', { count: days.length })}</span>
                    </div>
                    <div className="k-diary-month-days" role="list">
                      {days.map((d) => {
                        const wd = tr(WEEKDAY_KEYS[weekdayIndexMonFirst(d.dateKey)]!);
                        const active = d.dateKey === selectedDate;
                        const sizeStr = fmtSize(d.size);
                        return (
                          <div key={d.dateKey} role="listitem">
                            <button
                              type="button"
                              className={'k-diary-day-row' + (active ? ' is-active' : '')}
                              data-testid={`diary-history-day-${d.dateKey}`}
                              aria-label={tr('diary.historyOpenAria', { date: d.dateKey })}
                              disabled={saving}
                              onClick={() => requestDateChange(d.dateKey)}
                            >
                              <span className="k-diary-day-row-main">
                                <span className="k-diary-day-row-date">{d.dateKey}</span>
                                <span className="k-diary-day-row-wd">{wd}</span>
                                {d.dateKey === todayKey && <span className="k-diary-today-chip">{tr('diary.today')}</span>}
                                {d.dateKey === yesterdayKey && <span className="k-diary-rel-chip">{tr('diary.yesterday')}</span>}
                              </span>
                              <span className="k-diary-day-row-right">
                                {sizeStr && <span className="k-diary-day-row-size">{sizeStr}</span>}
                                <UiIcon name="chevron-right" size={16} />
                              </span>
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        ) : viewMode === 'raw' ? (
          <section className="k-diary-raw-wrap">
            <textarea
              className="k-diary-raw-editor"
              value={rawDraft}
              onChange={(e) => setRawDraft(e.target.value)}
              onKeyDown={(e) => {
                if (isImeEvent(e)) return;
                if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                  e.preventDefault();
                  void handleSaveRaw();
                }
              }}
              placeholder={tr('diary.rawPlaceholder', { date: selectedDate })}
              aria-label={tr('diary.rawAria', { path: activeRelPath })}
              spellCheck={false}
              disabled={dayWriteBlocked}
            />
            <div className="k-diary-raw-foot">
              <span className="k-diary-hint">
                {rawDirty ? tr('diary.unsavedChanges') : tr('diary.savedPathHint', { path: activeRelPath })}
              </span>
              <button
                type="button"
                className="k-btn k-btn-sm k-btn-primary"
                data-testid="diary-raw-save-btn"
                disabled={dayWriteBlocked}
                onClick={() => void handleSaveRaw()}
              >
                <UiIcon name="save" size={15} /> {tr('diary.saveShortcut')}
              </button>
            </div>
          </section>
        ) : (
          <>
            <section className="k-diary-composer" aria-label={tr('diary.newEntryAria')}>
              <textarea
                className="k-diary-input"
                rows={3}
                value={composerText}
                onChange={(e) => handleComposerChange(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeEvent(e)) return;
                  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                    e.preventDefault();
                    void handleAddEntry();
                  }
                }}
                placeholder={tr('diary.composerPlaceholder', { date: selectedDate })}
                aria-label={tr('diary.composerInputAria')}
                disabled={saving || readOnlyTruncated}
              />
              <div className="k-diary-composer-bar">
                <span className="k-diary-hint">{tr('diary.savedPathHint', { path: activeRelPath })}</span>
                <button
                  type="button"
                  className="k-btn k-btn-sm k-btn-primary"
                  data-testid="diary-add-btn"
                  disabled={!composerText.trim() || dayWriteBlocked}
                  onClick={() => void handleAddEntry()}
                >
                  {isToday ? tr('diary.addBtn') : tr('diary.addPastBtn')}
                </button>
              </div>
            </section>

            {(items.length >= 3 || search.length > 0) && (
              <div className="k-diary-search-wrap">
                <UiIcon name="search" size={16} className="k-diary-search-icon" />
                <input
                  type="search"
                  className="k-diary-search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={tr('diary.searchPlaceholder')}
                  aria-label={tr('diary.searchAria')}
                />
              </div>
            )}

            {loading ? (
              <div className="k-empty">{tr('diary.loading')}</div>
            ) : items.length === 0 ? (
              <div className="k-diary-empty" data-testid="diary-empty">
                <div className="k-diary-empty-icon">
                  <UiIcon name="diary" size={38} />
                </div>
                <p>{tr('diary.emptyDay', { date: selectedDate })}</p>
              </div>
            ) : filteredItems.length === 0 ? (
              <div className="k-empty">{tr('diary.noMatch')}</div>
            ) : (
              <div className="k-diary-list" role="list">
                {filteredItems.map((item) => {
                  const isEditing = editingId === item.id;
                  const isConfirmingDel = confirmDeleteId === item.id;
                  return (
                    <article key={item.id} role="listitem" className="k-diary-card" data-testid="diary-card">
                      <div className="k-diary-card-head">
                        <span className="k-diary-card-time">
                          <UiIcon name="clock" size={13} />
                          <span className="k-diary-card-time-text">{item.timestamp}</span>
                        </span>
                        <div className="k-diary-card-actions">
                          {isConfirmingDel ? (
                            <span className="k-diary-del-confirm" role="group">
                              <span className="k-diary-del-q">{tr('diary.confirmDelete')}</span>
                              <button
                                type="button"
                                className="k-btn k-btn-sm k-btn-danger"
                                data-testid="diary-delete-confirm"
                                disabled={dayWriteBlocked}
                                onClick={() => void handleDeleteEntry(item.id)}
                              >
                                {tr('diary.confirmDeleteYes')}
                              </button>
                              <button
                                type="button"
                                className="k-btn k-btn-sm k-btn-ghost"
                                data-testid="diary-delete-cancel"
                                disabled={saving}
                                onClick={() => setConfirmDeleteId(null)}
                              >
                                {tr('common.cancel')}
                              </button>
                            </span>
                          ) : (
                            <>
                              <button
                                type="button"
                                className={'k-diary-act' + (isEditing ? ' is-on' : '')}
                                aria-label={tr('common.edit')}
                                title={tr('common.edit')}
                                disabled={dayWriteBlocked}
                                onClick={() => requestEditEntry(isEditing ? null : item)}
                              >
                                <UiIcon name="edit" size={15} />
                              </button>
                              <button
                                type="button"
                                className={'k-diary-act' + (copiedState?.id === item.id ? ' is-copied' : '')}
                                data-testid="diary-copy-btn"
                                aria-label={copiedState?.id === item.id ? tr('common.copied') : tr('common.copy')}
                                title={copiedState?.id === item.id ? tr('common.copied') : tr('common.copy')}
                                data-copied={copiedState?.id === item.id ? 'true' : undefined}
                                disabled={!item.body}
                                onClick={() => void handleCopy(item.id, item.body)}
                              >
                                <UiIcon name={copiedState?.id === item.id ? 'check' : 'copy'} size={15} />
                              </button>
                              <button
                                type="button"
                                className="k-diary-act is-danger"
                                aria-label={tr('common.delete')}
                                title={tr('common.delete')}
                                disabled={dayWriteBlocked}
                                onClick={() => setConfirmDeleteId(item.id)}
                              >
                                <UiIcon name="trash" size={15} />
                              </button>
                            </>
                          )}
                        </div>
                      </div>

                      <div className="k-diary-card-body">
                        {isEditing ? (
                          <div className="k-diary-editor">
                            <textarea
                              className="k-diary-edit-input"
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
                                }
                              }}
                              aria-label={tr('diary.editContentAria')}
                              autoFocus
                            />
                            <div className="k-diary-edit-actions">
                              <button
                                type="button"
                                className="k-btn k-btn-sm k-btn-ghost"
                                data-testid="diary-edit-cancel"
                                disabled={saving}
                                onClick={() => {
                                  setEditingId(null);
                                  setEditingBody('');
                                }}
                              >
                                {tr('common.cancel')}
                              </button>
                              <button
                                type="button"
                                className="k-btn k-btn-sm k-btn-primary"
                                data-testid="diary-edit-save"
                                disabled={!editingBody.trim() || dayWriteBlocked}
                                onClick={() => void handleSaveCardEdit(item.id)}
                              >
                                {tr('common.save')}
                              </button>
                            </div>
                          </div>
                        ) : item.body.trim() ? (
                          <Markdown text={item.body} />
                        ) : (
                          <span className="k-diary-blank">{tr('diary.blankCard')}</span>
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
        {copiedState ? `${tr('common.copiedClipboard')}${copiedState.seq % 2 ? '\u200B' : ''}` : ''}
      </span>
    </div>
  );
}
