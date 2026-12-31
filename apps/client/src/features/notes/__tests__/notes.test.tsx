import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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

import {
  NotesPanel,
  parseStickyNotes,
  serializeStickyNotes,
  sortStickyNotes,
  type StickyNoteItem,
} from '../NotesPanel';
import {
  FENCE_OPEN_RE,
  closeUnbalancedFence,
  isFenceClose,
  matchFenceOpen,
  stepFenceLine,
} from '../../../lib/markdownFence';
import { MemoryPanel } from '../../memory/MemoryPanel';
import { SessionPanel } from '../../session/SessionPanel';
import { RoleModeCapsule } from '../../../app/TopBar';
import { SettingsScreen } from '../../settings/SettingsScreen';
import { initialState, useStore } from '../../../lib/store';
import { RpcError } from '../../../lib/ws';

function fakeSha256(content: string): string {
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

function mockNotesCasFs(initialContent: string | null) {
  let content: string | null = initialContent;

  const handler = async (type: string, payload: Record<string, unknown>, _opts?: Record<string, unknown>) => {
    if (type === 'workspace.read') {
      if (content === null) throw new RpcError('NOT_FOUND', 'notes.md not found');
      return {
        rel_path: 'notes.md',
        name: 'notes.md',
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
      const next = String(payload.content ?? '');
      if ('expected_sha256' in payload) {
        const expected = payload.expected_sha256;
        const currentSha = content !== null ? fakeSha256(content) : null;
        if (expected === null ? content !== null : currentSha !== expected) {
          return { conflict: true, cas: true, path: 'notes.md', sha256: currentSha };
        }
      }
      content = next;
      return { path: 'notes.md', name: 'notes.md', size: next.length, sha256: fakeSha256(next), cas: true };
    }
    return {};
  };

  return {
    get content() {
      return content;
    },
    set content(v: string | null) {
      content = v;
    },
    handler,
  };
}

beforeEach(() => {
  useStore.setState(initialState(), true);
  setUiLanguage('zh-CN');
  rpcMock.mockReset();
});

afterEach(() => {
  cleanup();
  setUiLanguage('system');
});

describe('parseStickyNotes & serializeStickyNotes', () => {
  it('handles empty and whitespace-only content', () => {
    expect(parseStickyNotes('')).toEqual([]);
    expect(parseStickyNotes('   \n\n  ')).toEqual([]);
    expect(parseStickyNotes('<!-- header comment -->\n')).toEqual([]);
    expect(serializeStickyNotes([])).toBe('');
  });

  it('round-trips pinned and unpinned sticky notes separated by ---', () => {
    const items: StickyNoteItem[] = [
      { id: 'n1', timestamp: '2026-11-15 19:45', pinned: true, body: '临时记录的内容...\n- 第一项\n- 第二项' },
      { id: 'n2', timestamp: '2026-11-15 18:20', pinned: false, body: '另一条便签...' },
    ];
    const md = serializeStickyNotes(items);
    expect(md).toContain('### 📌 2026-11-15 19:45');
    expect(md).toContain('\n\n---\n\n');
    expect(md).toContain('### 2026-11-15 18:20');

    const parsed = parseStickyNotes(md);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      timestamp: '2026-11-15 19:45',
      pinned: true,
      body: '临时记录的内容...\n- 第一项\n- 第二项',
    });
    expect(parsed[1]).toMatchObject({
      timestamp: '2026-11-15 18:20',
      pinned: false,
      body: '另一条便签...',
    });
  });

  it('splits timestamped ### sections even without --- dividers', () => {
    const raw = `### 📌 2026-11-15 20:00\n置顶事项\n\n### 2026-11-15 19:00\n普通事项`;
    const parsed = parseStickyNotes(raw);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({ pinned: true, timestamp: '2026-11-15 20:00', body: '置顶事项' });
    expect(parsed[1]).toMatchObject({ pinned: false, timestamp: '2026-11-15 19:00', body: '普通事项' });
  });

  it('gracefully preserves arbitrary Agent-written Markdown without timestamp headers and round-trips it', () => {
    const raw = `# Agent 临时整理\n\n- API 地址: \`https://example.com\`\n- 记得检查配置\n\n---\n\n随手记的一段无标题文字\n### 子标题也保留在正文里\n正文内容`;
    const parsed = parseStickyNotes(raw);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      timestamp: '便签',
      pinned: false,
      body: '# Agent 临时整理\n\n- API 地址: `https://example.com`\n- 记得检查配置',
    });
    expect(parsed[1]).toMatchObject({
      timestamp: '便签',
      pinned: false,
      body: '随手记的一段无标题文字\n### 子标题也保留在正文里\n正文内容',
    });

    const roundTripped = parseStickyNotes(serializeStickyNotes(parsed));
    expect(roundTripped.map(({ timestamp, pinned, body }) => ({ timestamp, pinned, body }))).toEqual(
      parsed.map(({ timestamp, pinned, body }) => ({ timestamp, pinned, body })),
    );
  });

  it('does not split on --- or ### inside fenced code blocks', () => {
    const raw = [
      '### 2026-11-15 21:10',
      '代码示例：',
      '```markdown',
      '---',
      '### 📌 2026-11-15 00:00',
      'inside fence',
      '```',
      '结尾说明',
    ].join('\n');

    const parsed = parseStickyNotes(raw);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.body).toContain('```markdown\n---\n### 📌 2026-11-15 00:00\ninside fence\n```');
    expect(parsed[0]!.body).toContain('结尾说明');
  });

  it('sortStickyNotes orders pinned notes first while preserving relative order', () => {
    const sorted = sortStickyNotes([
      { id: '1', timestamp: '10:00', pinned: false, body: 'u1' },
      { id: '2', timestamp: '11:00', pinned: true, body: 'p1' },
      { id: '3', timestamp: '12:00', pinned: false, body: 'u2' },
      { id: '4', timestamp: '13:00', pinned: true, body: 'p2' },
    ]);
    expect(sorted.map((x) => x.body)).toEqual(['p1', 'p2', 'u1', 'u2']);
  });

  it('closes unbalanced backtick/tilde fences in serializeStickyNotes without mutating balanced blocks or inline triple backticks', () => {
    // Unclosed backtick fence must be closed so subsequent --- and notes are never swallowed on reload.
    const unclosedBt: StickyNoteItem[] = [
      { id: '1', timestamp: '2026-12-23 21:00', pinned: false, body: '草稿：\n```ts\nconst a = 1;' },
      { id: '2', timestamp: '2026-12-23 09:00', pinned: false, body: '不能被吞掉的第二条便签' },
    ];
    const serializedBt = serializeStickyNotes(unclosedBt);
    expect(serializedBt).toContain('const a = 1;\n```\n\n---\n\n### 2026-12-23 09:00');
    const reparsedBt = parseStickyNotes(serializedBt);
    expect(reparsedBt).toHaveLength(2);
    expect(reparsedBt[1]!.body).toBe('不能被吞掉的第二条便签');

    // Unclosed 4-tilde fence must be closed with matching 4 tildes.
    const unclosedTilde: StickyNoteItem[] = [
      { id: '1', timestamp: '2026-12-23 22:00', pinned: false, body: '~~~~md\n---\n### 2026-12-23 08:00' },
      { id: '2', timestamp: '2026-12-23 10:00', pinned: false, body: '后续便签完好' },
    ];
    const serializedTilde = serializeStickyNotes(unclosedTilde);
    expect(serializedTilde).toContain('### 2026-12-23 08:00\n~~~~\n\n---\n\n### 2026-12-23 10:00');
    const reparsedTilde = parseStickyNotes(serializedTilde);
    expect(reparsedTilde).toHaveLength(2);
    expect(reparsedTilde[1]!.body).toBe('后续便签完好');

    // Already-balanced fence remains untouched.
    const balanced: StickyNoteItem[] = [
      { id: '1', timestamp: '2026-12-23 18:00', pinned: false, body: '```js\nconsole.log(1)\n```' },
    ];
    expect(serializeStickyNotes(balanced)).toBe('### 2026-12-23 18:00\n```js\nconsole.log(1)\n```\n');

    // Inline triple-backtick code span MUST NOT open a multiline fence.
    const inlineTriple = '### 2026-12-23 10:00\n```code``` is nice\n\n---\n\n### 2026-12-23 12:00\n午饭很好吃\n';
    const parsedInline = parseStickyNotes(inlineTriple);
    expect(parsedInline).toHaveLength(2);
    expect(parsedInline[0]!.body).toBe('```code``` is nice');
    expect(parsedInline[1]!.body).toBe('午饭很好吃');
    expect(closeUnbalancedFence('```code``` is nice')).toBe('```code``` is nice');
  });

  it('enforces CommonMark 0-3 space ATX header indentation, preserves HTML-comment-bounded prose, and exposes shared fence helpers', () => {
    const indented = [
      '### 2026-12-23 09:00 晨会',
      '普通正文',
      '    ### 2026-12-23 10:00',
      '\t### 2026-12-23 11:00',
      '',
      '   ### 📌 2026-12-23 14:30 下午复盘',
      '复盘内容',
    ].join('\n');
    const parsed = parseStickyNotes(indented);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      pinned: false,
      timestamp: '2026-12-23 09:00 晨会',
      body: '普通正文\n    ### 2026-12-23 10:00\n\t### 2026-12-23 11:00',
    });
    expect(parsed[1]).toMatchObject({
      pinned: true,
      timestamp: '2026-12-23 14:30 下午复盘',
      body: '复盘内容',
    });

    // HTML-comment-bounded prose must NOT be dropped, while comment-only blocks are still skipped.
    const commentBounded = '<!-- start -->\n真实便签内容\n<!-- end -->\n';
    expect(parseStickyNotes(commentBounded)).toHaveLength(1);
    expect(parseStickyNotes(commentBounded)[0]!.body).toContain('真实便签内容');
    expect(parseStickyNotes('<!-- a -->\n<!-- b -->\n')).toEqual([]);

    // Shared markdownFence primitives
    expect(FENCE_OPEN_RE.test('```code```')).toBe(false);
    expect(matchFenceOpen('   ```ts')).toEqual({ char: '`', len: 3 });
    expect(matchFenceOpen('    ```ts')).toBeNull();
    expect(matchFenceOpen('~~~`info`')).toEqual({ char: '~', len: 3 });
    expect(isFenceClose('   ````   ', { char: '`', len: 3 })).toBe(true);
    expect(isFenceClose('    ```', { char: '`', len: 3 })).toBe(false);
    expect(isFenceClose('```extra', { char: '`', len: 3 })).toBe(false);
    expect(stepFenceLine('```code```', null)).toEqual({ inFence: false, nextFence: null });
    expect(stepFenceLine('~~~', { char: '~', len: 3 })).toEqual({ inFence: true, nextFence: null });
  });
});

describe('NotesPanel interactions', () => {
  it('treats NOT_FOUND on workspace.read as empty notes without showing an error banner', async () => {
    rpcMock.mockImplementation(async (type: string) => {
      if (type === 'workspace.read') throw new RpcError('NOT_FOUND', 'notes.md not found');
      return { rel_path: 'notes.md', bytes_written: 0 };
    });

    render(<NotesPanel />);
    await waitFor(() => expect(screen.getByTestId('notes-empty')).toBeTruthy());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText(/还没有临时便签/)).toBeTruthy();
  });

  it('renders pure global $AWD/notes.md with no scope switcher even when a session is active', async () => {
    useStore.setState({ currentSessionId: 's1' });
    rpcMock.mockImplementation(async (type: string) => {
      if (type === 'workspace.read') return { content: '### 2026-12-14 10:00\n全局便签内容\n', size: 32 };
      return {};
    });

    const { rerender } = render(<NotesPanel />);
    await waitFor(() => expect(screen.getByText('全局便签内容')).toBeTruthy());
    expect(screen.getByTestId('notes-panel').getAttribute('data-scope')).toBe('global');
    expect(screen.queryByTestId('notes-scope-switcher')).toBeNull();
    expect(screen.queryByText('当前会话置顶')).toBeNull();

    rerender(<NotesPanel embedded />);
    expect(screen.queryByTestId('notes-scope-switcher')).toBeNull();
    expect(screen.getByTestId('notes-panel').getAttribute('data-scope')).toBe('global');
  });

  it('supports quick-add (with pin), inline edit, pin toggle, copy, search, delete, and raw Markdown mode', async () => {
    let disk = `### 2026-11-15 18:00\n第一条旧便签\n\n---\n\n### 2026-11-15 17:00\n第二条旧便签\n`;
    rpcMock.mockImplementation(async (type: string, payload: Record<string, unknown>) => {
      if (type === 'workspace.read') {
        expect(payload).toEqual({ rel_path: 'notes.md' });
        return { content: disk, size: disk.length };
      }
      if (type === 'workspace.write') {
        expect(payload.path).toBe('notes.md');
        expect(payload.overwrite).toBe(true);
        disk = String(payload.content ?? '');
        return { rel_path: 'notes.md', bytes_written: disk.length };
      }
      return {};
    });

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    render(<NotesPanel />);
    await waitFor(() => expect(screen.getAllByTestId('note-card')).toHaveLength(2));
    // Search input only appears when >= 3 notes exist
    expect(screen.queryByPlaceholderText('搜索便签...')).toBeNull();

    // Quick-add a pinned note
    fireEvent.click(screen.getByTestId('notes-pin-toggle'));
    const input = screen.getByLabelText('新便签内容') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '**置顶采购**：买咖啡豆' } });
    fireEvent.click(screen.getByTestId('notes-add-btn'));

    await waitFor(() => expect(screen.getAllByTestId('note-card')).toHaveLength(3));
    expect(input.value).toBe('');
    expect(disk).toContain('### 📌 ');
    expect(disk).toContain('**置顶采购**：买咖啡豆');

    // Search bar now appears (>= 3 notes) and filters cards
    const searchInput = screen.getByPlaceholderText('搜索便签...');
    fireEvent.change(searchInput, { target: { value: '咖啡豆' } });
    expect(screen.getAllByTestId('note-card')).toHaveLength(1);
    fireEvent.change(searchInput, { target: { value: '' } });
    expect(screen.getAllByTestId('note-card')).toHaveLength(3);

    // Inline edit on the first (pinned) card
    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[0]!);
    const editBox = screen.getByLabelText('编辑便签内容') as HTMLTextAreaElement;
    fireEvent.change(editBox, { target: { value: '**置顶采购**：买手冲咖啡豆' } });
    fireEvent.click(screen.getByTestId('note-edit-save'));
    await waitFor(() => expect(screen.getByText(/买手冲咖啡豆/)).toBeTruthy());
    expect(disk).toContain('买手冲咖啡豆');

    // Copy card body switches button inline to copied state without pushing an overlay toast
    useStore.setState({ toasts: [] });
    const copyBtn = screen.getAllByRole('button', { name: '复制' })[0]!;
    fireEvent.click(copyBtn);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('**置顶采购**：买手冲咖啡豆'));
    await waitFor(() => expect(copyBtn.getAttribute('data-copied')).toBe('true'));
    expect(copyBtn.querySelector('[data-ui-icon="check"]')).toBeTruthy();
    expect(copyBtn.getAttribute('aria-label')).toBe('已复制');
    expect(useStore.getState().toasts.some((t) => t.text === '已复制到剪贴板')).toBe(false);

    // Unpin the first card
    fireEvent.click(screen.getByRole('button', { name: '取消置顶' }));
    await waitFor(() => expect(document.querySelectorAll('.k-note-card.is-pinned')).toHaveLength(0));

    // Delete one card
    fireEvent.click(screen.getAllByRole('button', { name: '删除' })[0]!);
    await waitFor(() => expect(screen.getAllByTestId('note-card')).toHaveLength(2));
    expect(useStore.getState().toasts.some((t) => t.text === '已删除便签')).toBe(true);

    // Switch to Raw Markdown mode and save custom scratchpad text
    fireEvent.click(screen.getByRole('radio', { name: 'Markdown 源码' }));
    const rawEditor = screen.getByLabelText('notes.md Markdown 源码') as HTMLTextAreaElement;
    fireEvent.change(rawEditor, { target: { value: '### 📌 2026-11-15 22:00\n直接源码编辑的便签\n' } });
    fireEvent.click(screen.getByTestId('notes-raw-save-btn'));
    await waitFor(() => expect(disk).toBe('### 📌 2026-11-15 22:00\n直接源码编辑的便签\n'));

    // Switch back to cards view and verify synced card
    fireEvent.click(screen.getByRole('radio', { name: '便签卡片' }));
    expect(screen.getAllByTestId('note-card')).toHaveLength(1);
    expect(screen.getByText('直接源码编辑的便签')).toBeTruthy();
  });

  it('switches Desktop Inspector between Memory and Sticky Notes and navigates from Sidebar, TopBar, and Settings', async () => {
    rpcMock.mockImplementation(async (type: string) => {
      if (type === 'workspace.read') return { content: '', size: 0 };
      if (type === 'memory.list') return { files: [] };
      if (type === 'device.list') return { devices: [] };
      return {};
    });

    // Embedded NotesPanel -> Memory
    const { unmount: u1 } = render(<NotesPanel embedded />);
    await waitFor(() => expect(screen.getByTestId('inspector-tab-memory')).toBeTruthy());
    fireEvent.click(screen.getByTestId('inspector-tab-memory'));
    expect(useStore.getState().ui.inspector).toEqual({ kind: 'memory' });
    u1();

    // Embedded MemoryPanel -> Notes
    const { unmount: u2 } = render(<MemoryPanel embedded />);
    await waitFor(() => expect(screen.getByTestId('inspector-tab-notes')).toBeTruthy());
    fireEvent.click(screen.getByTestId('inspector-tab-notes'));
    expect(useStore.getState().ui.inspector).toEqual({ kind: 'notes' });
    u2();

    // Sidebar Tools button opens Tools hub (where Notes is housed alongside Files & Workout)
    const { unmount: u3 } = render(<SessionPanel />);
    const toolsBtn = screen.getByTestId('sidebar-tools-btn');
    fireEvent.click(toolsBtn);
    expect(useStore.getState().ui.screen).toBe('tools');
    expect(toolsBtn.classList.contains('is-active')).toBe(true);
    u3();

    // TopBar RoleModeCapsule no longer carries the global scratchpad entry (v0.1.27): sidebar / inspector only.
    useStore.setState((s) => ({ ui: { ...s.ui, screen: 'chat' } }));
    const { unmount: u4 } = render(<RoleModeCapsule sessionId="s1" modeId="chat" />);
    fireEvent.click(screen.getByRole('button', { name: '角色与模式' }));
    expect(screen.queryByTestId('topbar-notes-btn')).toBeNull();
    expect(screen.queryByText(/简易便签/)).toBeNull();
    expect(useStore.getState().ui.screen).toBe('chat');
    u4();

    // SettingsScreen no longer duplicates the sticky notes entry (streamlined in v0.1.20)
    useStore.setState((s) => ({ ui: { ...s.ui, screen: 'settings' } }));
    const { unmount: u5 } = render(<SettingsScreen onClose={() => {}} />);
    expect(screen.queryByTestId('settings-notes-btn')).toBeNull();
    expect(screen.queryByText(/简易便签/)).toBeNull();
    u5();
  });

  it('sends expected_sha256 CAS (null on NOT_FOUND and 64-hex on existing file) with { noQueue: true } and handles { conflict: true } without clobbering drafts', async () => {
    // 1. NOT_FOUND -> create-only CAS (expected_sha256: null) + { noQueue: true }
    const emptyFs = mockNotesCasFs(null);
    rpcMock.mockImplementation(emptyFs.handler);

    render(<NotesPanel />);
    await waitFor(() => expect(screen.getByTestId('notes-empty')).toBeTruthy());

    const input = screen.getByLabelText('新便签内容') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '首条 CAS 创建便签' } });
    fireEvent.click(screen.getByTestId('notes-add-btn'));

    await waitFor(() => expect(screen.getAllByTestId('note-card')).toHaveLength(1));
    expect(rpcMock).toHaveBeenCalledWith(
      'workspace.write',
      expect.objectContaining({ path: 'notes.md', overwrite: true, expected_sha256: null }),
      { noQueue: true },
    );
    const firstSha = fakeSha256(emptyFs.content!);

    // 2. Subsequent write chains the returned res.sha256
    fireEvent.click(within(screen.getByTestId('note-card')).getByRole('button', { name: '置顶' }));
    await waitFor(() => expect(document.querySelectorAll('.k-note-card.is-pinned')).toHaveLength(1));
    expect(rpcMock).toHaveBeenCalledWith(
      'workspace.write',
      expect.objectContaining({ path: 'notes.md', expected_sha256: firstSha }),
      { noQueue: true },
    );

    // 3. External edit causes { conflict: true } -> conflict toast, remote untouched, card edit & Raw draft preserved!
    emptyFs.content = '### 2026-12-23 12:00\n引擎外部新增便签\n';

    // Card edit conflict keeps editingBody intact
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    const editBox = screen.getByLabelText('编辑便签内容') as HTMLTextAreaElement;
    fireEvent.change(editBox, { target: { value: '本地卡片未提交编辑' } });
    fireEvent.click(screen.getByTestId('note-edit-save'));

    await waitFor(() =>
      expect(useStore.getState().toasts.some((t) => t.text.includes('便签已在其他设备或引擎中更新'))).toBe(true),
    );
    expect(emptyFs.content).toBe('### 2026-12-23 12:00\n引擎外部新增便签\n');
    expect((screen.getByLabelText('编辑便签内容') as HTMLTextAreaElement).value).toBe('本地卡片未提交编辑');
    fireEvent.click(screen.getByTestId('note-edit-cancel'));

    // Raw save conflict keeps rawDraft intact
    fireEvent.click(screen.getByRole('radio', { name: 'Markdown 源码' }));
    const rawEditor = screen.getByLabelText('notes.md Markdown 源码') as HTMLTextAreaElement;
    const unsavedRaw = '### 2026-12-23 15:00\n本地源码冲突草稿\n';
    fireEvent.change(rawEditor, { target: { value: unsavedRaw } });
    useStore.setState({ toasts: [] });
    fireEvent.click(screen.getByTestId('notes-raw-save-btn'));

    await waitFor(() =>
      expect(useStore.getState().toasts.some((t) => t.text.includes('便签已在其他设备或引擎中更新'))).toBe(true),
    );
    expect(emptyFs.content).toBe('### 2026-12-23 12:00\n引擎外部新增便签\n');
    expect(rawEditor.value).toBe(unsavedRaw);
  });

  it('prevents concurrent overlapping workspace.write calls via savingRef mutex on rapid pin/delete/add clicks', async () => {
    const initial = '### 2026-12-23 10:00\n第一条\n\n---\n\n### 2026-12-23 09:00\n第二条\n';
    let writeCount = 0;
    const writeDeferred: { resolve: (() => void) | null } = { resolve: null };

    rpcMock.mockImplementation((type: string, payload: Record<string, unknown>) => {
      if (type === 'workspace.read') {
        return Promise.resolve({ content: initial, sha256: fakeSha256(initial), kind: 'text', writable: true });
      }
      if (type === 'workspace.write') {
        writeCount += 1;
        const next = String(payload.content ?? '');
        return new Promise((resolve) => {
          writeDeferred.resolve = () =>
            resolve({ path: 'notes.md', name: 'notes.md', size: next.length, sha256: fakeSha256(next), cas: true });
        });
      }
      return Promise.resolve({});
    });

    render(<NotesPanel />);
    await waitFor(() => expect(screen.getAllByTestId('note-card')).toHaveLength(2));

    const composer = screen.getByLabelText('新便签内容') as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: '并发测试新便签' } });

    const pinBtns = screen
      .getAllByTestId('note-card')
      .map((card) => within(card).getByRole('button', { name: '置顶' }));
    const delBtns = screen.getAllByRole('button', { name: '删除' });
    const addBtn = screen.getByTestId('notes-add-btn');

    // Fire rapid overlapping actions synchronously before the first write resolves or React re-renders disabled.
    fireEvent.click(pinBtns[0]!);
    fireEvent.click(pinBtns[1]!);
    fireEvent.click(delBtns[0]!);
    fireEvent.click(addBtn);

    expect(writeCount).toBe(1);

    writeDeferred.resolve?.();
    await waitFor(() => expect(document.querySelectorAll('.k-note-card.is-pinned')).toHaveLength(1));
    expect(writeCount).toBe(1);
  });

  it('blocks all writes on loadError and truncated/read-only files, and drops stale out-of-order load responses', async () => {
    // 1. Read failure blocks Cards add + Ctrl+Enter and Raw textarea/save + Ctrl+S
    rpcMock.mockImplementation(async (type: string) => {
      if (type === 'workspace.read') throw new RpcError('OFFLINE', 'engine offline');
      return {};
    });

    render(<NotesPanel />);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());

    const input = screen.getByLabelText('新便签内容') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '离线输入' } });
    expect(screen.getByTestId('notes-add-btn').hasAttribute('disabled')).toBe(true);
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });

    // Switch to Raw -> guard is not triggered (or if composerDirty triggers guard, discard to enter Raw)
    fireEvent.click(screen.getByRole('radio', { name: 'Markdown 源码' }));
    if (screen.queryByTestId('notes-unsaved-discard')) {
      fireEvent.click(screen.getByTestId('notes-unsaved-discard'));
    }
    const rawSave = screen.getByTestId('notes-raw-save-btn');
    const rawEditor = screen.getByLabelText('notes.md Markdown 源码') as HTMLTextAreaElement;
    expect(rawSave.hasAttribute('disabled')).toBe(true);
    expect(rawEditor.disabled).toBe(true);
    fireEvent.keyDown(rawEditor, { key: 's', ctrlKey: true });
    expect(rpcMock).not.toHaveBeenCalledWith('workspace.write', expect.anything(), expect.anything());
    cleanup();

    // 2. Truncated file enters read-only mode with banner and blocks writes
    rpcMock.mockReset();
    rpcMock.mockImplementation(async (type: string) => {
      if (type === 'workspace.read') {
        return {
          content: '### 2026-12-23 10:00\n超大便签前缀\n',
          truncated: true,
          writable: false,
          kind: 'text',
        };
      }
      return {};
    });

    render(<NotesPanel />);
    await waitFor(() => expect(screen.getByTestId('notes-readonly-banner')).toBeTruthy());
    expect((screen.getByLabelText('新便签内容') as HTMLTextAreaElement).disabled).toBe(true);
    expect(screen.getByTestId('notes-add-btn').hasAttribute('disabled')).toBe(true);
    expect(screen.getByTestId('notes-pin-toggle').hasAttribute('disabled')).toBe(true);
    expect(within(screen.getByTestId('note-card')).getByRole('button', { name: '置顶' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: '编辑' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('button', { name: '删除' }).hasAttribute('disabled')).toBe(true);
    cleanup();

    // 3. Stale out-of-order workspace.read response is dropped via loadSeqRef (e.g. React StrictMode double-invoke / rapid reload)
    rpcMock.mockReset();
    let seq = 0;
    const read1Deferred: { resolve: ((v: unknown) => void) | null } = { resolve: null };
    rpcMock.mockImplementation((type: string) => {
      if (type === 'workspace.read') {
        seq += 1;
        if (seq === 1) {
          return new Promise((r) => {
            read1Deferred.resolve = r;
          });
        }
        const fresh = '### 2026-12-23 11:00\n最新刷新内容\n';
        return Promise.resolve({
          content: fresh,
          sha256: fakeSha256(fresh),
          kind: 'text',
          writable: true,
        });
      }
      return Promise.resolve({});
    });

    const { unmount } = render(
      <StrictMode>
        <NotesPanel />
      </StrictMode>,
    );
    await waitFor(() => expect(screen.getByText('最新刷新内容')).toBeTruthy());
    // Resolve the stale first read AFTER the newer second read completed -> MUST be ignored!
    read1Deferred.resolve?.({
      content: '### 2026-12-23 08:00\n迟到的旧内容\n',
      sha256: fakeSha256('### 2026-12-23 08:00\n迟到的旧内容\n'),
      kind: 'text',
      writable: true,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText('最新刷新内容')).toBeTruthy();
    expect(screen.queryByText('迟到的旧内容')).toBeNull();
    unmount();

    // Unmount during in-flight read -> mountedRef drops response cleanly without error
    rpcMock.mockReset();
    const unmountReadDeferred: { resolve: ((v: unknown) => void) | null } = { resolve: null };
    rpcMock.mockImplementation((type: string) => {
      if (type === 'workspace.read') {
        return new Promise((r) => {
          unmountReadDeferred.resolve = r;
        });
      }
      return Promise.resolve({});
    });
    const rendered = render(<NotesPanel />);
    rendered.unmount();
    unmountReadDeferred.resolve?.({ content: '### 2026-12-23 08:00\n已卸载响应\n' });
    await new Promise((r) => setTimeout(r, 15));
  });

  it('guards unsaved Raw edits, card edits, and composer drafts inline without window.confirm across mode toggle, Refresh, Back, Inspector tab, and card-to-card edit switch', async () => {
    const initial = '### 2026-12-23 20:00\n卡片A原文\n\n---\n\n### 2026-12-23 09:00\n卡片B原文\n';
    const fs = mockNotesCasFs(initial);
    rpcMock.mockImplementation(fs.handler);
    const confirmSpy = vi.spyOn(window, 'confirm');
    const onClose = vi.fn();

    render(<NotesPanel onClose={onClose} />);
    await waitFor(() => expect(screen.getAllByTestId('note-card')).toHaveLength(2));

    // 1. Raw -> Cards -> Raw never silently discards unsaved rawDraft
    fireEvent.click(screen.getByRole('radio', { name: 'Markdown 源码' }));
    const rawEditor = screen.getByLabelText('notes.md Markdown 源码') as HTMLTextAreaElement;
    const dirtyRaw = '### 2026-12-23 20:00\n未保存的源码草稿\n';
    fireEvent.change(rawEditor, { target: { value: dirtyRaw } });

    // Attempt raw -> cards: inline guard blocks switch and keeps rawDraft
    fireEvent.click(screen.getByRole('radio', { name: '便签卡片' }));
    expect(screen.getByTestId('notes-unsaved-guard')).toBeTruthy();
    expect(confirmSpy).not.toHaveBeenCalled();
    expect((screen.getByLabelText('notes.md Markdown 源码') as HTMLTextAreaElement).value).toBe(dirtyRaw);

    // Cancel dismisses guard and preserves rawDraft
    fireEvent.click(screen.getByTestId('notes-unsaved-cancel'));
    expect(screen.queryByTestId('notes-unsaved-guard')).toBeNull();
    expect((screen.getByLabelText('notes.md Markdown 源码') as HTMLTextAreaElement).value).toBe(dirtyRaw);

    // Attempt Refresh while rawDraft is dirty -> guarded; Cancel keeps draft; Discard reloads from disk
    fireEvent.click(screen.getByTestId('notes-refresh-btn'));
    expect(screen.getByTestId('notes-unsaved-guard')).toBeTruthy();
    fireEvent.click(screen.getByTestId('notes-unsaved-cancel'));
    expect((screen.getByLabelText('notes.md Markdown 源码') as HTMLTextAreaElement).value).toBe(dirtyRaw);

    fs.content = '### 2026-12-23 20:00\n卡片A原文\n\n---\n\n### 2026-12-23 09:00\n卡片B原文\n';
    fireEvent.click(screen.getByTestId('notes-refresh-btn'));
    fireEvent.click(screen.getByTestId('notes-unsaved-discard'));
    await waitFor(() =>
      expect((screen.getByLabelText('notes.md Markdown 源码') as HTMLTextAreaElement).value).toBe(initial),
    );

    // Dirty rawDraft again -> Explicit Discard on raw -> cards resets rawDraft and switches to Cards
    fireEvent.change(screen.getByLabelText('notes.md Markdown 源码'), { target: { value: dirtyRaw } });
    fireEvent.click(screen.getByRole('radio', { name: '便签卡片' }));
    fireEvent.click(screen.getByTestId('notes-unsaved-discard'));
    await waitFor(() => expect(screen.getAllByTestId('note-card')).toHaveLength(2));
    expect(screen.getByText('卡片A原文')).toBeTruthy();

    // 2. Card-to-card edit switch is guarded; Save & Continue persists Card A and opens Card B
    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[0]!);
    fireEvent.change(screen.getByLabelText('编辑便签内容'), { target: { value: '卡片A已修改' } });
    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[1]!);
    expect(screen.getByTestId('notes-unsaved-guard')).toBeTruthy();
    expect((screen.getByLabelText('编辑便签内容') as HTMLTextAreaElement).value).toBe('卡片A已修改');

    fireEvent.click(screen.getByTestId('notes-unsaved-save'));
    await waitFor(() => expect(fs.content).toContain('卡片A已修改'));
    await waitFor(() =>
      expect((screen.getByLabelText('编辑便签内容') as HTMLTextAreaElement).value).toBe('卡片B原文'),
    );

    // Switching cards -> raw with dirty Card B and clicking Save & Continue shows freshly saved content in Raw
    fireEvent.change(screen.getByLabelText('编辑便签内容'), { target: { value: '卡片B已修改' } });
    fireEvent.click(screen.getByRole('radio', { name: 'Markdown 源码' }));
    expect(screen.getByTestId('notes-unsaved-guard')).toBeTruthy();
    fireEvent.click(screen.getByTestId('notes-unsaved-save'));
    await waitFor(() =>
      expect((screen.getByLabelText('notes.md Markdown 源码') as HTMLTextAreaElement).value).toContain('卡片B已修改'),
    );

    // 3. Back (onClose) is guarded when Raw is dirty -> Save & Continue saves and calls onClose
    fireEvent.change(screen.getByLabelText('notes.md Markdown 源码'), {
      target: { value: '### 2026-12-23 21:00\n返回前保存的便签\n' },
    });
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId('notes-unsaved-guard')).toBeTruthy();
    fireEvent.click(screen.getByTestId('notes-unsaved-save'));
    await waitFor(() => expect(fs.content).toContain('返回前保存的便签'));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

    // 4. Embedded Inspector Memory tab is guarded when composer has unsaved text
    cleanup();
    render(<NotesPanel embedded />);
    await waitFor(() => expect(screen.getByText('返回前保存的便签')).toBeTruthy());
    fireEvent.change(screen.getByLabelText('新便签内容'), { target: { value: '草稿箱未提交便签' } });
    fireEvent.click(screen.getByTestId('inspector-tab-memory'));
    expect(screen.getByTestId('notes-unsaved-guard')).toBeTruthy();
    expect(useStore.getState().ui.inspector).not.toEqual({ kind: 'memory' });

    fireEvent.click(screen.getByTestId('notes-unsaved-save'));
    await waitFor(() => expect(fs.content).toContain('草稿箱未提交便签'));
    await waitFor(() => expect(useStore.getState().ui.inspector).toEqual({ kind: 'memory' }));
    expect(confirmSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it('uses flat SVG pin icons without chrome emojis or $AWD envvar hints and falls back to execCommand on restricted clipboard', async () => {
    rpcMock.mockImplementation(async (type: string) => {
      if (type === 'workspace.read') {
        return { content: '### 📌 2026-12-26 02:40\n测试便签复制兜底内容\n', size: 48, writable: true };
      }
      return {};
    });

    const origClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const origExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
    const writeText = vi.fn().mockRejectedValue(new DOMException('Clipboard blocked', 'NotAllowedError'));
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, 'execCommand', { configurable: true, writable: true, value: execCommand });

    try {
      const { container } = render(<NotesPanel />);
      await waitFor(() => expect(screen.getByTestId('note-card')).toBeTruthy());

      // Chrome uses flat SVG pin icon on both toggle and pinned badge, with zero 📌 emoji or $AWD path leak.
      const pinToggle = screen.getByTestId('notes-pin-toggle');
      expect(pinToggle.querySelector('[data-ui-icon="pin"]')).toBeTruthy();
      expect(pinToggle.textContent ?? '').not.toMatch(/📌/u);
      const pinBadge = container.querySelector('.k-note-pin-badge');
      expect(pinBadge?.querySelector('[data-ui-icon="pin"]')).toBeTruthy();
      expect(pinBadge?.textContent ?? '').not.toMatch(/📌/u);
      expect(container.querySelector('.k-notes-hint')?.textContent ?? '').not.toContain('$AWD');
      expect(container.querySelector('.k-notes-hint')?.textContent ?? '').toContain('工作区 notes.md');

      // Restricted clipboard writeText rejection falls back to execCommand('copy') and shows inline copied state without overlay toast.
      const copyBtn = within(screen.getByTestId('note-card')).getByRole('button', { name: '复制' });
      fireEvent.click(copyBtn);
      await waitFor(() => expect(execCommand).toHaveBeenCalledWith('copy'));
      expect(writeText).toHaveBeenCalledWith('测试便签复制兜底内容');
      await waitFor(() => expect(copyBtn.getAttribute('data-copied')).toBe('true'));
      expect(copyBtn.querySelector('[data-ui-icon="check"]')).toBeTruthy();
      expect(useStore.getState().toasts.some((t) => t.text === '已复制到剪贴板')).toBe(false);

      // When both clipboard API and execCommand fail, clear copied state and surface error toast.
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
