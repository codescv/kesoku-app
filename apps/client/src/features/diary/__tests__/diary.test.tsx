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

  it('prunes stale drafts by updatedAt TTL (preserving >30-day backfill drafts), stays backward-compatible with legacy strings, and clears on clearDiaryDrafts()', () => {
    const now = Date.UTC(2026, 11, 23, 6, 0, 0);
    const msPerDay = 24 * 60 * 60 * 1000;

    // Legacy plain-string draft older than 30 days by dateKey is still pruned; recent legacy plain-string draft is readable.
    localStorage.setItem(`${DIARY_DRAFT_STORAGE_PREFIX}2026-01-01`, 'legacy-stale');
    localStorage.setItem(`${DIARY_DRAFT_STORAGE_PREFIX}2026-12-20`, 'legacy-fresh');
    // Structured draft with updatedAt > 30 days ago is pruned even if dateKey is recent.
    localStorage.setItem(
      `${DIARY_DRAFT_STORAGE_PREFIX}2026-12-10`,
      JSON.stringify({ text: 'aged-structured', updatedAt: now - 31 * msPerDay }),
    );
    // Legacy plain-string starting with '{' must not crash JSON.parse.
    localStorage.setItem(`${DIARY_DRAFT_STORAGE_PREFIX}2026-12-21`, '{not-json-draft');

    // Backfilling a date older than 30 days ago MUST survive keystrokes (never deleted by dateKey cutoff).
    writeDiaryDraft('2026-06-15', '年中旅行补记草稿', '2026-12-23', now);
    expect(readDiaryDraft('2026-06-15')).toBe('年中旅行补记草稿');
    expect(readDiaryDraft('2026-01-01')).toBe('');
    expect(readDiaryDraft('2026-12-10')).toBe('');
    expect(readDiaryDraft('2026-12-20')).toBe('legacy-fresh');
    expect(readDiaryDraft('2026-12-21')).toBe('{not-json-draft');

    // Subsequent writes to another date also keep the recently-edited backfill draft intact.
    writeDiaryDraft('2026-12-23', 'fresh', '2026-12-23', now + 1000);
    expect(readDiaryDraft('2026-06-15')).toBe('年中旅行补记草稿');
    expect(readDiaryDraft('2026-12-23')).toBe('fresh');

    clearDiaryDrafts();
    expect(readDiaryDraft('2026-12-23')).toBe('');
    expect(readDiaryDraft('2026-06-15')).toBe('');
  });

  it('auto-closes unbalanced fenced code blocks in serializeDiaryDay without altering balanced blocks, and enforces CommonMark 0-3 space ATX header indentation', () => {
    // Unclosed backtick fence in entry 0 must be auto-closed so entry 1 is never swallowed on reload.
    const unclosedBackticks: DiaryEntry[] = [
      { id: '1', timestamp: '21:00', body: '笔记：\n```ts\nconst x = 1;' },
      { id: '2', timestamp: '09:00', body: '早上的重要记录' },
    ];
    const serializedBt = serializeDiaryDay(unclosedBackticks, '2026-12-23');
    expect(serializedBt).toContain('const x = 1;\n```\n\n---\n\n### 09:00');
    const reparsedBt = parseDiaryDay(serializedBt);
    expect(reparsedBt).toHaveLength(2);
    expect(reparsedBt[1]!.body).toBe('早上的重要记录');

    // Unclosed 4-tilde fence must be closed with matching 4 tildes.
    const unclosedTildes: DiaryEntry[] = [
      { id: '1', timestamp: '22:00', body: '~~~~md\n### 08:00\n---' },
      { id: '2', timestamp: '10:00', body: '不会被吞掉' },
    ];
    const serializedTilde = serializeDiaryDay(unclosedTildes, '2026-12-23');
    expect(serializedTilde).toContain('---\n~~~~\n\n---\n\n### 10:00');
    const reparsedTilde = parseDiaryDay(serializedTilde);
    expect(reparsedTilde).toHaveLength(2);
    expect(reparsedTilde[1]!.body).toBe('不会被吞掉');

    // Already-balanced fence must remain byte-for-byte untouched.
    const balanced: DiaryEntry[] = [{ id: '1', timestamp: '18:00', body: '```js\nconsole.log(1)\n```' }];
    expect(serializeDiaryDay(balanced, '2026-12-23')).toBe('# 2026-12-23\n\n### 18:00\n```js\nconsole.log(1)\n```\n');

    // CommonMark §4.2: 4-space or tab-indented `### HH:mm` is an indented code block, NOT a new card;
    // 0-3 leading spaces and `### HH:mm <subtitle>` headers MUST continue splitting normally.
    const indentedAndSubtitled = [
      '# 2026-12-23',
      '',
      '### 09:00 Morning Standup',
      '普通正文',
      '    ### 10:00',
      '\t### 11:00',
      '',
      '   ### 14:30 Afternoon Review',
      '下午总结',
    ].join('\n');
    const parsedIndented = parseDiaryDay(indentedAndSubtitled);
    expect(parsedIndented).toHaveLength(2);
    expect(parsedIndented[0]!.timestamp).toBe('09:00 Morning Standup');
    expect(parsedIndented[0]!.body).toBe('普通正文\n    ### 10:00\n\t### 11:00');
    expect(parsedIndented[1]!.timestamp).toBe('14:30 Afternoon Review');
    expect(parsedIndented[1]!.body).toBe('下午总结');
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
    expect(readDiaryDraft(today)).toBe('今天尝试了新咖啡豆，风味很干净');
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

  it('does NOT wipe unsaved Raw or inline edits when WebSocket reconnects after a background workspace.list blip', async () => {
    const today = formatLocalDateKey();
    const todayPath = diaryRelPath(today);
    const fs = mockWorkspaceFs({
      [todayPath]: `# ${today}\n\n### 09:00\n原始第一条\n`,
    });
    let failFirstList = true;
    rpcMock.mockImplementation(async (type: string, payload: Record<string, unknown>, opts?: Record<string, unknown>) => {
      // Transient background workspace.list blip during initial mount while workspace.read succeeds.
      if (type === 'workspace.list' && failFirstList) {
        failFirstList = false;
        throw new RpcError('TIMEOUT', 'transient list blip');
      }
      return fs.handler(type, payload, opts);
    });

    useStore.setState((s) => ({ conn: { ...s.conn, status: 'online', engineOnline: true } }));
    render(<DiaryPanel />);
    await waitFor(() => expect(screen.getByText('原始第一条')).toBeTruthy());

    // Enter Raw view and type unsaved edits.
    fireEvent.click(screen.getByRole('radio', { name: '源码' }));
    const rawEditor = screen.getByLabelText(`${todayPath} Markdown 源码`) as HTMLTextAreaElement;
    const dirtyRaw = `# ${today}\n\n### 09:00\n正在编辑中的源码内容（绝不能被重连清空）\n`;
    fireEvent.change(rawEditor, { target: { value: dirtyRaw } });

    const readsBeforeReconnect = rpcMock.mock.calls.filter(([t]) => t === 'workspace.read').length;

    // Mobile/WebSocket disconnect -> reconnect cycle.
    act(() => {
      actions.setConn({ status: 'connecting', engineOnline: false });
    });
    act(() => {
      actions.setConn({ status: 'online', engineOnline: true });
    });
    await waitFor(() =>
      expect(rpcMock.mock.calls.filter(([t]) => t === 'workspace.list').length).toBeGreaterThanOrEqual(3),
    );

    // Background index refreshed, but workspace.read was NOT triggered and Raw draft is 100% preserved.
    expect(rpcMock.mock.calls.filter(([t]) => t === 'workspace.read').length).toBe(readsBeforeReconnect);
    expect(rawEditor.value).toBe(dirtyRaw);

    // Discard and test inline card edit preservation on reconnect too.
    fireEvent.click(screen.getByRole('radio', { name: '卡片' }));
    fireEvent.click(screen.getByTestId('diary-unsaved-discard'));
    await waitFor(() => expect(screen.getByText('原始第一条')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    const editBox = screen.getByLabelText('编辑日记内容') as HTMLTextAreaElement;
    fireEvent.change(editBox, { target: { value: '正在编辑中的卡片内容' } });

    // Even if a background list fails again before reconnect, inline edit must NOT be wiped.
    failFirstList = true;
    act(() => {
      actions.setConn({ status: 'connecting', engineOnline: false });
    });
    act(() => {
      actions.setConn({ status: 'online', engineOnline: true });
    });
    await new Promise((r) => setTimeout(r, 30));
    expect((screen.getByLabelText('编辑日记内容') as HTMLTextAreaElement).value).toBe('正在编辑中的卡片内容');
  });

  it('does NOT mutate Raw-tab saves even when the Raw text contains an unclosed fence', async () => {
    const today = formatLocalDateKey();
    const todayPath = diaryRelPath(today);
    const fs = mockWorkspaceFs({
      [todayPath]: `# ${today}\n\n### 09:00\n原文\n`,
    });
    rpcMock.mockImplementation(fs.handler);

    render(<DiaryPanel />);
    await waitFor(() => expect(screen.getByText('原文')).toBeTruthy());

    fireEvent.click(screen.getByRole('radio', { name: '源码' }));
    const rawEditor = screen.getByLabelText(`${todayPath} Markdown 源码`) as HTMLTextAreaElement;
    const exactRaw = `# ${today}\n\n### 09:00\n\`\`\`ts\nconst draft = 1;\n`;
    fireEvent.change(rawEditor, { target: { value: exactRaw } });
    fireEvent.click(screen.getByTestId('diary-raw-save-btn'));

    await waitFor(() => expect(fs.files.get(todayPath)).toBe(exactRaw));
  });

  it('guards unsaved inline edit when switching from Card A to Card B or toggling Edit off on dirty Card A', async () => {
    const today = formatLocalDateKey();
    const todayPath = diaryRelPath(today);
    const fs = mockWorkspaceFs({
      [todayPath]: `# ${today}\n\n### 20:00\n卡片A原文\n\n---\n\n### 09:00\n卡片B原文\n`,
    });
    rpcMock.mockImplementation(fs.handler);

    render(<DiaryPanel />);
    await waitFor(() => expect(screen.getAllByTestId('diary-card')).toHaveLength(2));

    // Start editing Card A and make it dirty.
    const editBtns = screen.getAllByRole('button', { name: '编辑' });
    fireEvent.click(editBtns[0]!);
    const editBoxA = screen.getByLabelText('编辑日记内容') as HTMLTextAreaElement;
    fireEvent.change(editBoxA, { target: { value: '卡片A未保存修改' } });

    // Clicking Edit on Card B triggers the inline unsaved guard instead of silently overwriting editingBody.
    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[1]!);
    expect(screen.getByTestId('diary-unsaved-guard')).toBeTruthy();
    expect((screen.getByLabelText('编辑日记内容') as HTMLTextAreaElement).value).toBe('卡片A未保存修改');

    // Save & Switch persists Card A and opens Card B's editor.
    fireEvent.click(screen.getByTestId('diary-unsaved-save'));
    await waitFor(() => expect(fs.files.get(todayPath)).toContain('卡片A未保存修改'));
    await waitFor(() =>
      expect((screen.getByLabelText('编辑日记内容') as HTMLTextAreaElement).value).toBe('卡片B原文'),
    );

    // Dirty Card B and click Edit toggle on Card B -> also guarded; Discard closes editor without saving.
    fireEvent.change(screen.getByLabelText('编辑日记内容'), { target: { value: '卡片B放弃的草稿' } });
    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[1]!);
    expect(screen.getByTestId('diary-unsaved-guard')).toBeTruthy();
    fireEvent.click(screen.getByTestId('diary-unsaved-discard'));
    await waitFor(() => expect(screen.queryByLabelText('编辑日记内容')).toBeNull());
    expect(fs.files.get(todayPath)).toContain('卡片B原文');
    expect(fs.files.get(todayPath)).not.toContain('卡片B放弃的草稿');

    // Explicit Cancel button on an inline editor still exits directly without showing the guard.
    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[1]!);
    fireEvent.change(screen.getByLabelText('编辑日记内容'), { target: { value: '临时改动' } });
    fireEvent.click(screen.getByTestId('diary-edit-cancel'));
    expect(screen.queryByTestId('diary-unsaved-guard')).toBeNull();
    expect(screen.queryByLabelText('编辑日记内容')).toBeNull();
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

  it('falls back to execCommand when clipboard.writeText is blocked and omits $AWD envvar from workspace hint', async () => {
    const today = formatLocalDateKey();
    const todayPath = diaryRelPath(today);
    const fs = mockWorkspaceFs({ [todayPath]: `# ${today}\n\n### 10:15\n测试日记复制兜底内容\n` });
    rpcMock.mockImplementation(fs.handler);

    const origClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const origExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
    const writeText = vi.fn().mockRejectedValue(new DOMException('Clipboard blocked', 'NotAllowedError'));
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, 'execCommand', { configurable: true, writable: true, value: execCommand });

    try {
      const { container } = render(<DiaryPanel />);
      await waitFor(() => expect(screen.getByTestId('diary-card')).toBeTruthy());

      expect(container.querySelector('.k-diary-hint')?.textContent ?? '').not.toContain('$AWD');
      expect(container.querySelector('.k-diary-hint')?.textContent ?? '').toContain(`工作区 ${todayPath}`);

      const copyBtn = screen.getByRole('button', { name: '复制' });
      fireEvent.click(copyBtn);
      await waitFor(() => expect(execCommand).toHaveBeenCalledWith('copy'));
      expect(writeText).toHaveBeenCalledWith('测试日记复制兜底内容');
      await waitFor(() => expect(copyBtn.getAttribute('data-copied')).toBe('true'));
      expect(copyBtn.querySelector('[data-ui-icon="check"]')).toBeTruthy();
      expect(useStore.getState().toasts.some((t) => t.text === '已复制到剪贴板')).toBe(false);

      useStore.setState(initialState(), true);
      execCommand.mockReturnValueOnce(false);
      fireEvent.click(copyBtn);
      await waitFor(() => expect(useStore.getState().toasts.some((t) => t.text === '复制失败' && t.tone === 'error')).toBe(true));
      expect(copyBtn.getAttribute('data-copied')).toBeNull();
      expect(copyBtn.querySelector('[data-ui-icon="copy"]')).toBeTruthy();
    } finally {
      if (origClipboard) Object.defineProperty(navigator, 'clipboard', origClipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
      if (origExecCommand) Object.defineProperty(document, 'execCommand', origExecCommand);
      else Reflect.deleteProperty(document, 'execCommand');
    }
  });
});
