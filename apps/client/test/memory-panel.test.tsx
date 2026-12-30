import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const m = vi.hoisted(() => ({
  rpc: vi.fn(),
  resolveProposal: vi.fn(),
}));
vi.mock('../src/lib/client', () => ({ kesoku: m }));

import { MemoryPanel, stripFrontmatterForPreview } from '../src/features/memory/MemoryPanel';
import { initialState, useStore } from '../src/lib/store';

beforeEach(() => {
  useStore.setState(initialState(), true);
  m.rpc.mockReset();
  m.resolveProposal.mockReset().mockResolvedValue(undefined);
});
afterEach(() => cleanup());

describe('MemoryPanel Markdown preview', () => {
  const FILE = '---\ndescription: 用户饮食偏好\ntags: [food, health]\n---\n# 饮食\n\n- 乳糖不耐受\n- 不吃香菜\n';
  beforeEach(() => {
    useStore.setState({ personas: [{ role_id: 'mio', display_name: '旅伴 Mio', tagline: '', builtin: false, avatar_rev: 0 }] });
    m.rpc.mockImplementation((type: string) => {
      if (type === 'memory.list') return Promise.resolve({ files: [{ rel_path: 'user/food.md', pinned: false, tags: [] }] });
      if (type === 'memory.get') return Promise.resolve({ content: FILE, pinned: false });
      return Promise.resolve({ ok: true });
    });
  });

  it('splits YAML frontmatter from the body', () => {
    const r = stripFrontmatterForPreview(FILE);
    expect(r.meta).toEqual([
      { key: 'description', value: '用户饮食偏好' },
      { key: 'tags', value: 'food, health' },
    ]);
    expect(r.body.startsWith('# 饮食')).toBe(true);
    expect(stripFrontmatterForPreview('plain').body).toBe('plain');
  });

  it('uses the first loaded role (no hardcoded persona) and previews files before editing', async () => {
    const { container } = render(<MemoryPanel />);
    await waitFor(() => expect(m.rpc).toHaveBeenCalledWith('memory.list', { role: 'mio' }));
    fireEvent.click(await screen.findByText('user/food.md'));
    await waitFor(() => expect(container.querySelector('.k-memory-md-preview')).toBeTruthy());
    expect(container.querySelector('textarea')).toBeNull();
    expect(container.querySelectorAll('.k-memory-md-preview li')).toHaveLength(2);
    expect(container.querySelector('.k-memory-meta')?.textContent).toContain('用户饮食偏好');
    fireEvent.click(screen.getByRole('button', { name: /编辑/ }));
    expect((screen.getByLabelText('记忆内容') as HTMLTextAreaElement).value).toBe(FILE);
    fireEvent.click(screen.getByRole('button', { name: /预览/ }));
    expect(container.querySelector('textarea')).toBeNull();
  });

  it('wraps the role selector with a custom chevron icon for balanced spacing', async () => {
    const { container } = render(<MemoryPanel />);
    await waitFor(() => expect(m.rpc).toHaveBeenCalledWith('memory.list', { role: 'mio' }));
    const wrap = container.querySelector('.k-memory-role-wrap');
    expect(wrap).toBeTruthy();
    const select = screen.getByTestId('memory-role-select') as HTMLSelectElement;
    expect(wrap?.contains(select)).toBe(true);
    expect(wrap?.querySelector('.k-memory-role-caret')).toBeTruthy();
  });

  it('blocks same-frame double-clicks on file pin, editor pin, and save with synchronous locks', async () => {
    let resolvePin!: (v: unknown) => void;
    let resolvePut!: (v: unknown) => void;
    let pinnedState = false;
    m.rpc.mockImplementation((type: string) => {
      if (type === 'memory.list') return Promise.resolve({ files: [{ rel_path: 'user/food.md', pinned: pinnedState, tags: [] }] });
      if (type === 'memory.get') return Promise.resolve({ content: FILE, pinned: pinnedState });
      if (type === 'memory.pin') {
        return new Promise((res) => {
          resolvePin = (v) => {
            pinnedState = !pinnedState;
            res(v);
          };
        });
      }
      if (type === 'memory.put') {
        return new Promise((res) => {
          resolvePut = res;
        });
      }
      return Promise.resolve({ ok: true });
    });

    render(<MemoryPanel />);
    const listPin = (await screen.findByTestId('memory-file-pin-btn')) as HTMLButtonElement;
    act(() => {
      listPin.click();
      listPin.click();
    });
    expect(m.rpc.mock.calls.filter((c) => c[0] === 'memory.pin')).toHaveLength(1);
    expect(listPin.disabled).toBe(true);
    expect(listPin.getAttribute('aria-busy')).toBe('true');

    await act(async () => {
      resolvePin({ ok: true });
    });
    await waitFor(() => expect(screen.getByTestId('memory-file-pin-btn').getAttribute('aria-pressed')).toBe('true'));

    // Open file, test same-frame double-click on editor pin + editor save.
    fireEvent.click(screen.getByText('user/food.md'));
    const editorPin = (await screen.findByTestId('memory-editor-pin-btn')) as HTMLButtonElement;
    act(() => {
      editorPin.click();
      editorPin.click();
    });
    expect(m.rpc.mock.calls.filter((c) => c[0] === 'memory.pin')).toHaveLength(2);
    expect(editorPin.disabled).toBe(true);
    await act(async () => {
      resolvePin({ ok: true });
    });
    await waitFor(() => expect(editorPin.disabled).toBe(false));

    fireEvent.click(screen.getByRole('button', { name: /编辑/ }));
    const ta = screen.getByLabelText('记忆内容') as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: FILE + '- 不吃辣\n' } });
    const saveBtn = screen.getByTestId('memory-save-btn') as HTMLButtonElement;
    act(() => {
      saveBtn.click();
      saveBtn.click();
    });
    expect(m.rpc.mock.calls.filter((c) => c[0] === 'memory.put')).toHaveLength(1);
    expect(saveBtn.disabled).toBe(true);
    expect(saveBtn.getAttribute('aria-busy')).toBe('true');

    await act(async () => {
      resolvePut({ ok: true });
    });
    await waitFor(() => expect(saveBtn.getAttribute('aria-busy')).toBeNull());
    expect(saveBtn.disabled).toBe(true);
  });

  it('closes open file editor on role switch and guards batch proposal resolve against double-clicks', async () => {
    const resolvers: Array<() => void> = [];
    m.resolveProposal.mockImplementation(
      () =>
        new Promise<void>((res) => {
          resolvers.push(res);
        }),
    );
    useStore.setState({
      personas: [
        { role_id: 'mio', display_name: '旅伴 Mio', tagline: '', builtin: false, avatar_rev: 0 },
        { role_id: 'nao', display_name: '私教 Nao', tagline: '', builtin: false, avatar_rev: 0 },
      ],
      proposals: {
        p1: { proposal_id: 'p1', session_id: 's1', status: 'pending', ops: [{ file: 'a.md', text: 'A', tags: [] }] } as never,
        p2: { proposal_id: 'p2', session_id: 's1', status: 'pending', ops: [{ file: 'b.md', text: 'B', tags: [] }] } as never,
      },
    });
    render(<MemoryPanel />);
    fireEvent.click(await screen.findByText('user/food.md'));
    await waitFor(() => expect(screen.getByTestId('memory-save-btn')).toBeTruthy());

    // Switching role closes the open editor so edits cannot save under the wrong role.
    fireEvent.change(screen.getByTestId('memory-role-select'), { target: { value: 'nao' } });
    await waitFor(() => expect(screen.queryByTestId('memory-save-btn')).toBeNull());

    // Batch confirm same-frame double-click invokes resolveProposal once per pending proposal.
    const confirmAll = screen.getByRole('button', { name: '全部确认' }) as HTMLButtonElement;
    act(() => {
      confirmAll.click();
      confirmAll.click();
    });
    expect(m.resolveProposal).toHaveBeenCalledTimes(2);
    expect(confirmAll.disabled).toBe(true);
    await act(async () => {
      resolvers.forEach((r) => r());
    });
    await waitFor(() => expect(confirmAll.disabled).toBe(false));
  });
});
