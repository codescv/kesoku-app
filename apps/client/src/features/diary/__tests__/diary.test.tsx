import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { setUiLanguage } from '@kesoku/ui';

const rpcMock = vi.hoisted(() => vi.fn());

vi.mock('../../../lib/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/client')>();
  return {
    ...actual,
    kesoku: {
      ...actual.kesoku,
      rpc: rpcMock,
    },
  };
});

import { DiaryPanel } from '../DiaryPanel';
import {
  DIARY_DRAFT_STORAGE_PREFIX,
  buildMonthGrid,
  clearDiaryDrafts,
  diaryRelPath,
  extractDateKeyFromFileName,
  formatLocalDateKey,
  isValidDateKey,
  isValidMonthKey,
  parseDiaryDay,
  parseDiaryDocument,
  readDiaryDraft,
  serializeDiaryDay,
  shiftDateKey,
  shiftMonthKey,
  writeDiaryDraft,
  type DiaryEntry,
} from '../diaryFormat';
import { SessionPanel } from '../../session/SessionPanel';
import { actions, initialState, useStore } from '../../../lib/store';
import { RpcError } from '../../../lib/ws';

function fakeSha256(content: string): string {
  // Deterministic 64-hex digest for test CAS simulation.
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < content.length; i += 1) {
    const ch = content.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  const part = ((h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0')).repeat(4);
  return part.slice(0, 64);
}

function mockWorkspaceFs(initialFiles: Record<string, string>) {
  const files = new Map<string, string>(Object.entries(initialFiles));
  const deleted: string[] = [];

  const handler = async (type: string, payload: Record<string, unknown>, _opts?: Record<string, unknown>) => {
    if (type === 'workspace.list') {
      const rel = String(payload.rel_path ?? '').replace(/^\/+|\/+$/g, '');
      const prefix = rel ? `${rel}/` : '';
      const dirs = new Set<string>();
      const entries: Array<Record<string, unknown>> = [];

      let matchedAny = false;
      for (const [p, content] of files.entries()) {
        if (rel && !p.startsWith(prefix)) continue;
        matchedAny = true;
        const rest = rel ? p.slice(prefix.length) : p;
        const slash = rest.indexOf('/');
        if (slash >= 0) {
          dirs.add(rest.slice(0, slash));
        } else {
          entries.push({
            name: rest,
            rel_path: p,
            kind: 'file',
            size: content.length,
            bytes: content.length,
            updated_at: 1_700_000_000,
            mtime: 1_700_000_000,
          });
        }
      }
      if (rel && !matchedAny) {
        throw new RpcError('NOT_FOUND', `directory not found: ${rel}`);
      }
      for (const d of Array.from(dirs).sort()) {
        entries.push({
          name: d,
          rel_path: rel ? `${rel}/${d}` : d,
          kind: 'dir',
          size: 0,
          bytes: 0,
          updated_at: 1_700_000_000,
          mtime: 1_700_000_000,
        });
      }
      return { rel_path: rel, entries };
    }

    if (type === 'workspace.read') {
      const rel = String(payload.rel_path ?? '');
      if (!files.has(rel)) throw new RpcError('NOT_FOUND', `file not found: ${rel}`);
      const content = files.get(rel)!;
      return {
        rel_path: rel,
        name: rel.split('/').pop(),
        kind: 'text',
        mime: 'text/markdown',
        content,
        size: content.length,
        sha256: fakeSha256(content),
        truncated: false,
        writable: true,
      };
    }

    if (type === 'workspace.write') {
      const path = String(payload.path ?? '');
      const content = String(payload.content ?? '');
      if ('expected_sha256' in payload) {
        const expected = payload.expected_sha256;
        const exists = files.has(path);
        const currentSha = exists ? fakeSha256(files.get(path)!) : null;
        if (expected === null ? exists : currentSha !== expected) {
          return { conflict: true, cas: true, path, sha256: currentSha };
        }
      }
      files.set(path, content);
      return { path, name: path.split('/').pop(), size: content.length, sha256: fakeSha256(content), cas: true };
    }

    if (type === 'workspace.delete') {
      const path = String(payload.path ?? '');
      if (!files.has(path)) throw new RpcError('NOT_FOUND', `path not found: ${path}`);
      files.delete(path);
      deleted.push(path);
      return { path, deleted: true };
    }

    return {};
  };

  return { files, deleted, handler };
}

beforeEach(() => {
  useStore.setState(initialState(), true);
  setUiLanguage('zh-CN');
  rpcMock.mockReset();
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  setUiLanguage('system');
});

describe('diaryFormat pure helpers', () => {
  it('validates and shifts local dates and months accurately (including leap years)', () => {
    expect(isValidDateKey('2026-12-22')).toBe(true);
    expect(isValidDateKey('2024-02-29')).toBe(true);
    expect(isValidDateKey('2026-02-29')).toBe(false);
    expect(isValidDateKey('2026-13-01')).toBe(false);
    expect(isValidDateKey('2026-12-32')).toBe(false);
    expect(isValidMonthKey('2026-12')).toBe(true);
    expect(isValidMonthKey('2026-00')).toBe(false);
    expect(isValidMonthKey('2026-13')).toBe(false);

    expect(shiftDateKey('2026-03-01', -1)).toBe('2026-02-28');
    expect(shiftDateKey('2024-03-01', -1)).toBe('2024-02-29');
    expect(shiftDateKey('2026-12-31', 1)).toBe('2027-01-01');
    expect(shiftMonthKey('2026-01', -1)).toBe('2025-12');
    expect(shiftMonthKey('2026-12', 1)).toBe('2027-01');

    expect(diaryRelPath('2026-12-22')).toBe('diary/2026-12/2026-12-22.md');
    expect(extractDateKeyFromFileName('2026-12-22.md')).toBe('2026-12-22');
    expect(extractDateKeyFromFileName('2026-02-30.md')).toBeNull();
    expect(extractDateKeyFromFileName('README.md')).toBeNull();
  });

  it('builds complete Monday-first calendar grids', () => {
    const dec2026 = buildMonthGrid('2026-12');
    expect(dec2026.length % 7).toBe(0);
    // 2026-12-01 is Tuesday -> 1 leading cell (Nov 30)
    expect(dec2026[0]).toEqual({ dateKey: '2026-11-30', day: 30, inMonth: false });
    expect(dec2026[1]).toEqual({ dateKey: '2026-12-01', day: 1, inMonth: true });
    expect(dec2026.filter((c) => c.inMonth)).toHaveLength(31);
  });

  it('round-trips structured diary entries with custom # YYYY-MM-DD subtitle preserved', () => {
    const raw = '# 2026-12-22 Kyoto Trip\n\n### 21:30\n晚上练完琴心情很棒\n- 练习了扫弦\n\n---\n\n### 09:15\n早上喝了手冲咖啡\n';
    const doc = parseDiaryDocument(raw);
    expect(doc.dayTitle).toBe('2026-12-22 Kyoto Trip');
    expect(doc.entries).toHaveLength(2);
    expect(doc.entries[0]).toMatchObject({ timestamp: '21:30', body: '晚上练完琴心情很棒\n- 练习了扫弦' });
    expect(doc.entries[1]).toMatchObject({ timestamp: '09:15', body: '早上喝了手冲咖啡' });

    const out = serializeDiaryDay(doc.entries, '2026-12-22', doc.dayTitle);
    expect(out).toBe(raw);
    expect(serializeDiaryDay([], '2026-12-22')).toBe('');
  });

  it('preserves HTML-comment-bounded prose, inline triple backticks, Setext H2, internal ---, and fenced blocks', () => {
    // Regression: prose bounded by two HTML comments must NOT be dropped.
    const commentBounded = '# 2026-12-22\n\n<!-- summary:start -->\nReal diary content\n<!-- summary:end -->\n';
    const parsedComments = parseDiaryDay(commentBounded);
    expect(parsedComments).toHaveLength(1);
    expect(parsedComments[0]!.body).toContain('Real diary content');

    // Pure HTML comment block is still ignored.
    expect(parseDiaryDay('<!-- empty -->\n<!-- only comments -->\n')).toEqual([]);

    // Regression: inline triple backticks must NOT open an unclosed fence.
    const inlineTriple = '# 2026-12-22\n\n### 10:00\n```code``` is nice\n\n---\n\n### 12:00\n午饭很好吃\n';
    const parsedInline = parseDiaryDay(inlineTriple);
    expect(parsedInline).toHaveLength(2);
    expect(parsedInline[0]!.body).toBe('```code``` is nice');
    expect(parsedInline[1]!.body).toBe('午饭很好吃');

    // Regression: internal --- and Setext H2 inside a timestamped card survive round-trip.
    const internalHr: DiaryEntry[] = [
      { id: '1', timestamp: '20:00', body: 'Section Title\n---\nPart A\n\n---\n\nPart B' },
      { id: '2', timestamp: '09:00', body: 'Morning' },
    ];
    const roundTripped = parseDiaryDay(serializeDiaryDay(internalHr, '2026-12-22'));
    expect(roundTripped).toHaveLength(2);
    expect(roundTripped[0]!.body).toBe('Section Title\n---\nPart A\n\n---\n\nPart B');
    expect(roundTripped[1]!.body).toBe('Morning');

    // Fenced code block containing --- and ### still never splits.
    const rawFenced = [
      '# 2026-12-22',
      '',
      '### 22:00',
      '代码笔记：',
      '```md',
      '---',
      '### 08:00',
      'inside fence',
      '```',
      '结束',
    ].join('\n');
    const parsedFenced = parseDiaryDay(rawFenced);
    expect(parsedFenced).toHaveLength(1);
    expect(parsedFenced[0]!.body).toContain('```md\n---\n### 08:00\ninside fence\n```');
  });

  it('prunes stale drafts older than 30 days and clears all drafts on clearDiaryDrafts()', () => {
    localStorage.setItem(`${DIARY_DRAFT_STORAGE_PREFIX}2026-01-01`, 'stale');
    writeDiaryDraft('2026-12-22', 'fresh', '2026-12-22');
    expect(readDiaryDraft('2026-12-22')).toBe('fresh');
    expect(readDiaryDraft('2026-01-01')).toBe('');

    clearDiaryDrafts();
    expect(readDiaryDraft('2026-12-22')).toBe('');
  });
});

describe('DiaryPanel interactions & edge-case guards', () => {
  it('treats missing diary/ directory and empty today file gracefully without error banners', async () => {
    const fs = mockWorkspaceFs({});
    rpcMock.mockImplementation(fs.handler);

    render(<DiaryPanel />);
    await waitFor(() => expect(screen.getByTestId('diary-empty')).toBeTruthy());
    expect(screen.queryByRole('alert')).toBeNull();

    const today = formatLocalDateKey();
    expect(screen.getByTestId('diary-date-pill').textContent).toContain(today);
    expect(screen.getByTestId('diary-next-day').hasAttribute('disabled')).toBe(true);
  });

  it('auto-saves new entries with CAS + noQueue, supports edit, copy, inline delete confirm, and deletes empty day file', async () => {
    const today = formatLocalDateKey();
    const todayPath = diaryRelPath(today);
    const fs = mockWorkspaceFs({});
    rpcMock.mockImplementation(fs.handler);

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    render(<DiaryPanel />);
    await waitFor(() => expect(screen.getByTestId('diary-empty')).toBeTruthy());

    // Add first entry -> auto-saved to diary/YYYY-MM/YYYY-MM-DD.md with expected_sha256: null and noQueue: true
    const input = screen.getByLabelText('日记内容') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '今天尝试了新咖啡豆，风味很干净' } });
    expect(localStorage.getItem(`${DIARY_DRAFT_STORAGE_PREFIX}${today}`)).toBe('今天尝试了新咖啡豆，风味很干净');
    fireEvent.click(screen.getByTestId('diary-add-btn'));

    await waitFor(() => expect(screen.getAllByTestId('diary-card')).toHaveLength(1));
    expect(input.value).toBe('');
    expect(localStorage.getItem(`${DIARY_DRAFT_STORAGE_PREFIX}${today}`)).toBeNull();
    expect(fs.files.get(todayPath)).toContain(`# ${today}`);
    expect(rpcMock).toHaveBeenCalledWith(
      'workspace.write',
      expect.objectContaining({ path: todayPath, expected_sha256: null }),
      { noQueue: true },
    );

    // Inline edit
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    const editBox = screen.getByLabelText('编辑日记内容') as HTMLTextAreaElement;
    fireEvent.change(editBox, { target: { value: '今天尝试了瑰夏咖啡豆，花香很明显' } });
    fireEvent.click(screen.getByTestId('diary-edit-save'));
    await waitFor(() => expect(screen.getByText(/瑰夏咖啡豆/)).toBeTruthy());

    // Copy
    fireEvent.click(screen.getByRole('button', { name: '复制' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('今天尝试了瑰夏咖啡豆，花香很明显'));

    // Inline 2-step delete confirm (no window.confirm) -> deleting last entry removes the empty day file
    const confirmSpy = vi.spyOn(window, 'confirm');
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    expect(screen.getByTestId('diary-delete-confirm')).toBeTruthy();
    expect(confirmSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('diary-delete-confirm'));
    await waitFor(() => expect(screen.getByTestId('diary-empty')).toBeTruthy());
    expect(fs.deleted).toContain(todayPath);
    expect(fs.files.has(todayPath)).toBe(false);
  });

  it('blocks Raw editor saves and composer adds after a read failure (P0 data-loss prevention)', async () => {
    rpcMock.mockImplementation(async (type: string) => {
      if (type === 'workspace.read') throw new RpcError('OFFLINE', 'engine offline');
      if (type === 'workspace.list') return { rel_path: 'diary', entries: [] };
      return {};
    });

    render(<DiaryPanel />);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());

    // Cards view Add button disabled
    const input = screen.getByLabelText('日记内容') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '离线输入' } });
    expect(screen.getByTestId('diary-add-btn').hasAttribute('disabled')).toBe(true);

    // Switch to Raw view -> textarea and Save button MUST be disabled, and Ctrl+S must NOT trigger delete/write
    fireEvent.click(screen.getByRole('radio', { name: '源码' }));
    const rawSave = screen.getByTestId('diary-raw-save-btn');
    expect(rawSave.hasAttribute('disabled')).toBe(true);
    const rawEditor = document.querySelector('.k-diary-raw-editor') as HTMLTextAreaElement;
    expect(rawEditor.disabled).toBe(true);
    fireEvent.keyDown(rawEditor, { key: 's', ctrlKey: true });
    expect(rpcMock).not.toHaveBeenCalledWith('workspace.delete', expect.anything(), expect.anything());
    expect(rpcMock).not.toHaveBeenCalledWith('workspace.write', expect.anything(), expect.anything());
  });

  it('detects CAS conflict on concurrent edit and blocks editing truncated files', async () => {
    const today = formatLocalDateKey();
    const todayPath = diaryRelPath(today);
    const fs = mockWorkspaceFs({
      [todayPath]: `# ${today}\n\n### 10:00\n原始记录\n`,
    });
    rpcMock.mockImplementation(fs.handler);

    render(<DiaryPanel />);
    await waitFor(() => expect(screen.getByText('原始记录')).toBeTruthy());

    // Simulate external Agent modification on disk after load
    fs.files.set(todayPath, `# ${today}\n\n### 11:00\n引擎追加的新内容\n\n---\n\n### 10:00\n原始记录\n`);

    const input = screen.getByLabelText('日记内容') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '本地冲突写入' } });
    fireEvent.click(screen.getByTestId('diary-add-btn'));

    await waitFor(() =>
      expect(useStore.getState().toasts.some((t) => t.text.includes('已在其他设备或引擎中更新'))).toBe(true),
    );
    // Remote file was NOT clobbered
    expect(fs.files.get(todayPath)).toContain('引擎追加的新内容');
    expect(fs.files.get(todayPath)).not.toContain('本地冲突写入');

    cleanup();

    // Truncated file enters read-only mode
    rpcMock.mockImplementation(async (type: string) => {
      if (type === 'workspace.list') return { rel_path: 'diary', entries: [] };
      if (type === 'workspace.read') {
        return { content: `# ${today}\n\n### 10:00\n超大日记前缀\n`, truncated: true, writable: false, kind: 'text' };
      }
      return {};
    });
    render(<DiaryPanel />);
    await waitFor(() => expect(screen.getByTestId('diary-readonly-banner')).toBeTruthy());
    expect(screen.getByTestId('diary-add-btn').hasAttribute('disabled')).toBe(true);
  });

  it('auto-reloads on cold-boot reconnect once engine comes online', async () => {
    const today = formatLocalDateKey();
    const todayPath = diaryRelPath(today);
    const fs = mockWorkspaceFs({
      [todayPath]: `# ${today}\n\n### 08:30\n冷启动恢复后的日记\n`,
    });
    let online = false;
    rpcMock.mockImplementation(async (type: string, payload: Record<string, unknown>, opts?: Record<string, unknown>) => {
      if (!online) throw new RpcError('OFFLINE', 'socket not ready');
      return fs.handler(type, payload, opts);
    });

    useStore.setState((s) => ({ conn: { ...s.conn, status: 'connecting', engineOnline: false } }));
    render(<DiaryPanel />);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());

    // Simulate engine coming online
    online = true;
    act(() => {
      actions.setConn({ status: 'online', engineOnline: true });
    });

    await waitFor(() => expect(screen.getByText('冷启动恢复后的日记')).toBeTruthy());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps search bar mounted when deleting an entry drops count below 3 while search is non-empty', async () => {
    const today = formatLocalDateKey();
    const todayPath = diaryRelPath(today);
    const fs = mockWorkspaceFs({
      [todayPath]: `# ${today}\n\n### 20:00\n苹果派\n\n---\n\n### 15:00\n香蕉奶昔\n\n---\n\n### 09:00\n拿铁咖啡\n`,
    });
    rpcMock.mockImplementation(fs.handler);

    render(<DiaryPanel />);
    await waitFor(() => expect(screen.getAllByTestId('diary-card')).toHaveLength(3));

    const searchInput = screen.getByPlaceholderText('搜索当日日记...') as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: '苹果' } });
    expect(screen.getAllByTestId('diary-card')).toHaveLength(1);

    // Delete the matched entry -> count drops to 2 (< 3), search input MUST stay visible so user isn't trapped
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    fireEvent.click(screen.getByTestId('diary-delete-confirm'));
    await waitFor(() => expect(screen.getByText('没有匹配的日记')).toBeTruthy());

    const stillVisibleSearch = screen.getByPlaceholderText('搜索当日日记...') as HTMLInputElement;
    fireEvent.change(stillVisibleSearch, { target: { value: '' } });
    await waitFor(() => expect(screen.getAllByTestId('diary-card')).toHaveLength(2));
  });

  it('navigates dates via prev/next, calendar dots, and history view (and shows history error when offline)', async () => {
    const today = formatLocalDateKey();
    const yesterday = shiftDateKey(today, -1);
    const earlier = '2026-10-15';
    const fs = mockWorkspaceFs({
      [diaryRelPath(today)]: `# ${today}\n\n### 10:00\n今天的日记内容\n`,
      [diaryRelPath(yesterday)]: `# ${yesterday}\n\n### 22:15\n昨天的睡前复盘\n`,
      [diaryRelPath(earlier)]: `# ${earlier}\n\n### 18:30\n十月中旬的记录\n`,
    });
    rpcMock.mockImplementation(fs.handler);

    render(<DiaryPanel />);
    await waitFor(() => expect(screen.getByText('今天的日记内容')).toBeTruthy());

    // Open calendar -> today cell has entry dot
    fireEvent.click(screen.getByTestId('diary-date-pill'));
    await waitFor(() => expect(screen.getByTestId('diary-calendar')).toBeTruthy());
    const todayCell = document.querySelector(`[data-date="${today}"]`);
    expect(todayCell?.getAttribute('data-has-entry')).toBe('true');

    // Navigate to previous day
    fireEvent.click(screen.getByTestId('diary-prev-day'));
    await waitFor(() => expect(screen.getByText('昨天的睡前复盘')).toBeTruthy());
    expect(screen.getByTestId('diary-jump-today')).toBeTruthy();

    // Switch to History view -> sees all recorded months & dates, clicking jumps to that date
    fireEvent.click(screen.getByRole('radio', { name: '往日' }));
    await waitFor(() => expect(screen.getByTestId(`diary-history-day-${earlier}`)).toBeTruthy());
    fireEvent.click(screen.getByTestId(`diary-history-day-${earlier}`));

    await waitFor(() => expect(screen.getByText('十月中旬的记录')).toBeTruthy());
    expect(screen.getByTestId('diary-date-pill').textContent).toContain(earlier);

    cleanup();

    // Offline in History shows error banner instead of falsely claiming empty diary
    rpcMock.mockImplementation(async () => {
      throw new RpcError('OFFLINE', 'offline');
    });
    render(<DiaryPanel />);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    fireEvent.click(screen.getByRole('radio', { name: '往日' }));
    await waitFor(() => expect(screen.getByTestId('diary-history-error')).toBeTruthy());
    expect(screen.queryByTestId('diary-history-empty')).toBeNull();
  });

  it('guards unsaved edits on date switch, Back (onClose), and Refresh without window.confirm', async () => {
    const today = formatLocalDateKey();
    const yesterday = shiftDateKey(today, -1);
    const todayPath = diaryRelPath(today);
    const fs = mockWorkspaceFs({
      [todayPath]: `# ${today}\n\n### 09:00\n初始内容\n`,
      [diaryRelPath(yesterday)]: `# ${yesterday}\n\n### 20:00\n昨日内容\n`,
    });
    rpcMock.mockImplementation(fs.handler);
    const onClose = vi.fn();

    render(<DiaryPanel onClose={onClose} />);
    await waitFor(() => expect(screen.getByText('初始内容')).toBeTruthy());

    // Switch to Raw view and edit without saving
    fireEvent.click(screen.getByRole('radio', { name: '源码' }));
    const rawEditor = screen.getByLabelText(`${todayPath} Markdown 源码`) as HTMLTextAreaElement;
    fireEvent.change(rawEditor, { target: { value: `# ${today}\n\n### 09:00\n已修改但未保存\n` } });

    // Back triggers inline unsaved guard instead of silently closing
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('diary-unsaved-guard')).toBeTruthy();

    // Save & Switch -> persists and calls onClose
    fireEvent.click(screen.getByTestId('diary-unsaved-save'));
    await waitFor(() => expect(fs.files.get(todayPath)).toContain('已修改但未保存'));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('prevents stale responses on rapid date switching and marks Sidebar Tools button active', async () => {
    const today = formatLocalDateKey();
    const d1 = shiftDateKey(today, -1);
    const d2 = shiftDateKey(today, -2);

    const d1Deferred: { resolve: ((v: unknown) => void) | null } = { resolve: null };
    rpcMock.mockImplementation((type: string, payload: Record<string, unknown>) => {
      if (type === 'workspace.list') return Promise.resolve({ rel_path: payload.rel_path, entries: [] });
      if (type === 'workspace.read') {
        const rel = String(payload.rel_path ?? '');
        if (rel === diaryRelPath(today)) return Promise.resolve({ content: `# ${today}\n\n### 10:00\n今天\n` });
        if (rel === diaryRelPath(d1)) {
          return new Promise((res) => {
            d1Deferred.resolve = res;
          });
        }
        if (rel === diaryRelPath(d2)) return Promise.resolve({ content: `# ${d2}\n\n### 10:00\n前天内容\n` });
      }
      return Promise.resolve({});
    });

    render(<DiaryPanel />);
    await waitFor(() => expect(screen.getByText('今天')).toBeTruthy());

    fireEvent.click(screen.getByTestId('diary-prev-day'));
    fireEvent.click(screen.getByTestId('diary-prev-day'));
    await waitFor(() => expect(screen.getByText('前天内容')).toBeTruthy());

    d1Deferred.resolve?.({ content: `# ${d1}\n\n### 10:00\n迟到的昨天\n` });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText('前天内容')).toBeTruthy();
    expect(screen.queryByText('迟到的昨天')).toBeNull();

    cleanup();
    useStore.setState((s) => ({ ui: { ...s.ui, screen: 'diary' } }));
    render(<SessionPanel />);
    expect(screen.getByTestId('sidebar-tools-btn').classList.contains('is-active')).toBe(true);
  });
});
