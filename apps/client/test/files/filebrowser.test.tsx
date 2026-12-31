import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const m = vi.hoisted(() => ({
  rpc: vi.fn(),
  upload: vi.fn(),
  resolveMedia: vi.fn(async () => null as string | null),
}));
vi.mock('../../src/lib/client', () => ({ kesoku: m }));

import { FileBrowser, validEntryName } from '../../src/features/files/FileBrowser';
import { initialState, useStore } from '../../src/lib/store';

type Call = [string, Record<string, unknown>, ...unknown[]];
const calls = (type: string) => (m.rpc.mock.calls as Call[]).filter((c) => c[0] === type);

const ROOT = [
  { name: 'notes', rel_path: 'notes', kind: 'dir', size: 0, updated_at: 100 },
  { name: 'README.md', rel_path: 'README.md', kind: 'file', size: 128, updated_at: 100 },
  { name: 'cover.png', rel_path: 'cover.png', kind: 'file', size: 2048, updated_at: 100 },
];

function defaultRpc(type: string, payload: Record<string, unknown>) {
  switch (type) {
    case 'workspace.list':
      return Promise.resolve({
        rel_path: payload.rel_path || '',
        awd_name: 'band',
        entries: payload.rel_path === 'notes' ? [{ name: 'a.txt', rel_path: 'notes/a.txt', kind: 'file', size: 3, updated_at: 100 }] : ROOT,
      });
    case 'workspace.read':
      return Promise.resolve({
        rel_path: payload.rel_path,
        name: String(payload.rel_path).split('/').pop(),
        kind: 'text',
        size: 12,
        updated_at: 100,
        mime: 'text/markdown',
        content: '# Hello band',
        writable: true,
      });
    case 'workspace.write':
      return Promise.resolve({ path: payload.path, name: String(payload.path).split('/').pop(), size: 1 });
    case 'workspace.mkdir':
      return Promise.resolve({ path: payload.path, name: String(payload.path).split('/').pop(), kind: 'dir' });
    case 'workspace.delete':
      return Promise.resolve({ path: payload.path, deleted: true });
    case 'workspace.download':
      return Promise.resolve({ path: payload.path, name: 'cover.png', size: 3, mime_type: 'image/png', base64: btoa('PNG') });
    default:
      return Promise.reject(Object.assign(new Error('unexpected'), { code: 'BAD_REQUEST' }));
  }
}

const createObjectURL = vi.fn((_b: Blob) => 'blob:mock-url');
const revokeObjectURL = vi.fn();
let clickSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  useStore.setState(initialState(), true);
  m.rpc.mockReset().mockImplementation(defaultRpc);
  createObjectURL.mockClear();
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createObjectURL });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: revokeObjectURL });
  clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});

afterEach(() => {
  clickSpy.mockRestore();
});

async function renderRoot() {
  render(<FileBrowser onClose={() => {}} />);
  await waitFor(() => expect(screen.getByText('README.md')).toBeTruthy());
}

describe('FileBrowser · CRUD', () => {
  it('renders the root listing with 根目录 and never shows the awd name', async () => {
    await renderRoot();
    expect(screen.getByText('工作区文件')).toBeTruthy();
    expect(screen.getByRole('button', { name: '根目录' })).toBeTruthy();
    expect(screen.getByText('notes')).toBeTruthy();
    expect(screen.getByTestId('file-browser').textContent ?? '').not.toMatch(/band/i);
    // vector icons only: no emoji glyphs in the chrome
    expect(screen.getByTestId('file-browser').textContent ?? '').not.toMatch(/[\u{1F300}-\u{1FAFF}]/u);
    expect(document.querySelector('[data-ui-icon="folder"]')).toBeTruthy();
    expect(document.querySelector('[data-ui-icon="file-image"]')).toBeTruthy();
  });

  it('uploads picked files as base64 via workspace.write and refreshes', async () => {
    await renderRoot();
    const input = screen.getByTestId('fb-upload-input') as HTMLInputElement;
    const file = new File(['hello'], 'hi.txt', { type: 'text/plain' });
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(calls('workspace.write')).toHaveLength(1));
    expect(calls('workspace.write')[0]![1]).toEqual({ path: 'hi.txt', base64: btoa('hello'), overwrite: false });
    await waitFor(() => expect(calls('workspace.list').length).toBeGreaterThanOrEqual(2));
  });

  it('uploads large files in ≤512 KiB chunks: first write then append:true', async () => {
    await renderRoot();
    const CH = 512 * 1024;
    const bytes = new Uint8Array(CH * 2 + 10).map((_, i) => i % 251);
    fireEvent.change(screen.getByTestId('fb-upload-input'), { target: { files: [new File([bytes], 'big.bin')] } });
    await waitFor(() => expect(calls('workspace.write')).toHaveLength(3), { timeout: 5000 });
    const w = calls('workspace.write').map((c) => c[1]);
    expect(w[0]).toMatchObject({ path: 'big.bin', overwrite: false });
    expect(w[0]).not.toHaveProperty('append');
    expect(w[1]).toMatchObject({ path: 'big.bin', append: true });
    expect(w[2]).toMatchObject({ path: 'big.bin', append: true });
    const sizes = w.map((p) => atob(String(p.base64)).length);
    expect(sizes).toEqual([CH, CH, 10]);
    const joined = w.map((p) => atob(String(p.base64))).join('');
    expect(joined.charCodeAt(CH + 7)).toBe((CH + 7) % 251);
  });

  it('refuses uploads above the 10 MiB cap without any RPC', async () => {
    await renderRoot();
    const huge = new File([new Uint8Array(10 * 1024 * 1024 + 1)], 'huge.bin');
    fireEvent.change(screen.getByTestId('fb-upload-input'), { target: { files: [huge] } });
    await waitFor(() => expect(useStore.getState().toasts.some((t) => t.text.includes('huge.bin') && t.tone === 'error')).toBe(true));
    expect(calls('workspace.write')).toHaveLength(0);
  });

  it('uploads into the current subdirectory', async () => {
    await renderRoot();
    fireEvent.click(screen.getByText('notes'));
    await waitFor(() => expect(screen.getByText('a.txt')).toBeTruthy());
    fireEvent.change(screen.getByTestId('fb-upload-input'), { target: { files: [new File(['x'], 'b.bin')] } });
    await waitFor(() => expect(calls('workspace.write')).toHaveLength(1));
    expect(calls('workspace.write')[0]![1]).toMatchObject({ path: 'notes/b.bin', base64: btoa('x') });
  });

  it('creates a folder through the inline name bar and rejects invalid names', async () => {
    await renderRoot();
    fireEvent.click(screen.getByRole('button', { name: '新建文件夹' }));
    const input = screen.getByLabelText('新文件夹名称');
    fireEvent.change(input, { target: { value: '..' } });
    expect((screen.getByRole('button', { name: '创建' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(input, { target: { value: 'drafts' } });
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    await waitFor(() => expect(calls('workspace.mkdir')).toHaveLength(1));
    expect(calls('workspace.mkdir')[0]![1]).toEqual({ path: 'drafts' });
    await waitFor(() => expect(screen.queryByLabelText('新文件夹名称')).toBeNull());
  });

  it('creates an empty file via workspace.write content ""', async () => {
    await renderRoot();
    fireEvent.click(screen.getByRole('button', { name: '新建文件' }));
    fireEvent.change(screen.getByLabelText('新文件名称，如 notes.md'), { target: { value: 'todo.md' } });
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    await waitFor(() => expect(calls('workspace.write')).toHaveLength(1));
    expect(calls('workspace.write')[0]![1]).toEqual({ path: 'todo.md', content: '', overwrite: false });
  });

  it('ignores Escape during active IME composition in the new-file input and closes only on clean Escape', async () => {
    await renderRoot();
    fireEvent.click(screen.getByRole('button', { name: '新建文件' }));
    const input = screen.getByLabelText('新文件名称，如 notes.md') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '会议纪要' } });

    // IME composition Escape (isComposing=true and keyCode=229) must keep create bar open and preserve text.
    const imeEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    Object.defineProperty(imeEsc, 'isComposing', { value: true });
    input.dispatchEvent(imeEsc);
    expect(screen.getByLabelText('新文件名称，如 notes.md')).toBeTruthy();
    expect((screen.getByLabelText('新文件名称，如 notes.md') as HTMLInputElement).value).toBe('会议纪要');

    const ime229 = new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true });
    input.dispatchEvent(ime229);
    expect(screen.getByLabelText('新文件名称，如 notes.md')).toBeTruthy();
    expect((screen.getByLabelText('新文件名称，如 notes.md') as HTMLInputElement).value).toBe('会议纪要');

    // Clean Escape after composition ends closes the create bar.
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByLabelText('新文件名称，如 notes.md')).toBeNull();
  });

  it('refuses to create a file whose name already exists in the listing', async () => {
    await renderRoot();
    fireEvent.click(screen.getByRole('button', { name: '新建文件' }));
    fireEvent.change(screen.getByLabelText('新文件名称，如 notes.md'), { target: { value: 'README.md' } });
    fireEvent.click(screen.getByRole('button', { name: '创建' }));
    await waitFor(() => expect(useStore.getState().toasts.some((t) => t.text.includes('已存在同名文件') && t.tone === 'error')).toBe(true));
    expect(calls('workspace.write')).toHaveLength(0);
  });

  it('upload over an existing name asks first: declined skips, confirmed sends overwrite:true', async () => {
    await renderRoot();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    const input = screen.getByTestId('fb-upload-input');
    fireEvent.change(input, { target: { files: [new File(['v2'], 'README.md')] } });
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(calls('workspace.list').length).toBeGreaterThanOrEqual(2));
    expect(calls('workspace.write')).toHaveLength(0);
    fireEvent.change(input, { target: { files: [new File(['v2'], 'README.md')] } });
    await waitFor(() => expect(calls('workspace.write')).toHaveLength(1));
    expect(calls('workspace.write')[0]![1]).toEqual({ path: 'README.md', base64: btoa('v2'), overwrite: true });
    confirm.mockRestore();
  });

  it('edits a text file and saves via workspace.write {path, content}, then re-reads', async () => {
    await renderRoot();
    fireEvent.click(screen.getByText('README.md'));
    await waitFor(() => expect(screen.getByTestId('fb-viewer')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    const editor = document.querySelector('textarea.fb-editor') as HTMLTextAreaElement;
    expect(editor.value).toBe('# Hello band');
    fireEvent.change(editor, { target: { value: '# Changed' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(calls('workspace.write')).toHaveLength(1));
    expect(calls('workspace.write')[0]![1]).toMatchObject({ path: 'README.md', content: '# Changed' });
    await waitFor(() => expect(calls('workspace.read')).toHaveLength(2));
    await waitFor(() => expect(document.querySelector('textarea.fb-editor')).toBeNull());
  });

  it('row edit button opens the file straight in the editor; 取消 leaves edit mode', async () => {
    await renderRoot();
    fireEvent.click(screen.getByRole('button', { name: '编辑 README.md' }));
    await waitFor(() => expect(document.querySelector('textarea.fb-editor')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(document.querySelector('textarea.fb-editor')).toBeNull();
    expect(calls('workspace.write')).toHaveLength(0);
  });

  it('deletes with a two-step inline confirm', async () => {
    await renderRoot();
    fireEvent.click(screen.getByRole('button', { name: '删除 cover.png' }));
    expect(calls('workspace.delete')).toHaveLength(0);
    const group = screen.getByRole('group', { name: '确认删除 cover.png' });
    expect(within(group).getByText('确认删除？')).toBeTruthy();
    fireEvent.click(within(group).getByRole('button', { name: '取消删除' }));
    expect(screen.queryByText('确认删除？')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '删除 cover.png' }));
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(calls('workspace.delete')).toHaveLength(1));
    expect(calls('workspace.delete')[0]![1]).toEqual({ path: 'cover.png' });
    await waitFor(() => expect(calls('workspace.list').length).toBeGreaterThanOrEqual(2));
  });

  it('deleting the open file clears the viewer', async () => {
    await renderRoot();
    fireEvent.click(screen.getByText('README.md'));
    await waitFor(() => expect(screen.getByTestId('fb-viewer')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(calls('workspace.delete')).toHaveLength(1));
    expect(calls('workspace.delete')[0]![1]).toEqual({ path: 'README.md' });
    await waitFor(() => expect(screen.queryByTestId('fb-viewer')).toBeNull());
  });

  it('downloads via workspace.download and an object URL', async () => {
    await renderRoot();
    fireEvent.click(screen.getByRole('button', { name: '下载 cover.png' }));
    await waitFor(() => expect(calls('workspace.download')).toHaveLength(1));
    expect(calls('workspace.download')[0]![1]).toEqual({ path: 'cover.png' });
    await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
    const blob = createObjectURL.mock.calls[0]![0] as Blob;
    expect(blob.type).toBe('image/png');
    expect(blob.size).toBe(3);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    const anchor = clickSpy.mock.instances[0] as unknown as HTMLAnchorElement;
    expect(anchor.download).toBe('cover.png');
  });

  it('falls back to fetching the signed url when download.result has no base64', async () => {
    m.rpc.mockImplementation((type: string, payload: Record<string, unknown>) =>
      type === 'workspace.download'
        ? Promise.resolve({ path: payload.path, name: 'cover.png', size: 900_000, mime_type: 'image/png', url: 'https://media.example/cover.png?sig=1', object: 'o/cover.png', expires_at: 9e9 })
        : defaultRpc(type, payload),
    );
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, blob: async () => new Blob(['abcd'], { type: 'image/png' }) }));
    vi.stubGlobal('fetch', fetchMock);
    try {
      await renderRoot();
      fireEvent.click(screen.getByRole('button', { name: '下载 cover.png' }));
      await waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
      expect(fetchMock).toHaveBeenCalledWith('https://media.example/cover.png?sig=1');
      expect((createObjectURL.mock.calls[0]![0] as Blob).size).toBe(4);
      expect((clickSpy.mock.instances[0] as unknown as HTMLAnchorElement).download).toBe('cover.png');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('opens the signed url directly when fetching it fails (e.g. CORS)', async () => {
    m.rpc.mockImplementation((type: string, payload: Record<string, unknown>) =>
      type === 'workspace.download'
        ? Promise.resolve({ path: payload.path, name: 'cover.png', size: 900_000, mime_type: 'image/png', url: 'https://media.example/cover.png?sig=2' })
        : defaultRpc(type, payload),
    );
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))));
    try {
      await renderRoot();
      fireEvent.click(screen.getByRole('button', { name: '下载 cover.png' }));
      await waitFor(() => expect(clickSpy).toHaveBeenCalledTimes(1));
      const a = clickSpy.mock.instances[0] as unknown as HTMLAnchorElement;
      expect(a.href).toBe('https://media.example/cover.png?sig=2');
      expect(createObjectURL).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('downloads an already-loaded text file without an RPC', async () => {
    await renderRoot();
    fireEvent.click(screen.getByText('README.md'));
    await waitFor(() => expect(screen.getByTestId('fb-viewer')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '下载' }));
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(calls('workspace.download')).toHaveLength(0);
  });

  it('views a .toml file with syntax highlighting (sections, keys, strings, comments)', async () => {
    m.rpc.mockImplementation((type: string, payload: Record<string, unknown>) => {
      if (type === 'workspace.list' && !payload.rel_path) {
        return Promise.resolve({ rel_path: '', entries: [...ROOT, { name: 'config.toml', rel_path: 'config.toml', kind: 'file', size: 64, updated_at: 100 }] });
      }
      if (type === 'workspace.read' && payload.rel_path === 'config.toml') {
        return Promise.resolve({
          rel_path: 'config.toml',
          name: 'config.toml',
          kind: 'text',
          size: 64,
          updated_at: 100,
          mime: 'application/toml',
          content: '# engine settings\n[engine]\nmodel = "qwen"\nport = 8080\ndebug = false\n',
          writable: true,
        });
      }
      return defaultRpc(type, payload);
    });
    await renderRoot();
    fireEvent.click(screen.getByText('config.toml'));
    await waitFor(() => expect(screen.getByTestId('fb-viewer')).toBeTruthy());
    const pre = screen.getByTestId('fb-code');
    expect(pre.tagName).toBe('PRE');
    expect(pre.className).toContain('k-fb-pre');
    expect(pre.getAttribute('data-lang')).toBe('toml');
    const spans = (cls: string) => Array.from(pre.querySelectorAll(`.hl-${cls}`)).map((n) => n.textContent);
    expect(spans('comment')).toEqual(['# engine settings']);
    expect(spans('sec')).toEqual(['[engine]']);
    expect(spans('key')).toEqual(['model', 'port', 'debug']);
    expect(spans('str')).toEqual(['"qwen"']);
    expect(spans('num')).toEqual(['8080']);
    expect(spans('bool')).toEqual(['false']);
    expect(pre.querySelectorAll('.hl-ln')).toHaveLength(5);
    // no Markdown 源码/预览 toggle for non-markdown files
    expect(screen.queryByRole('button', { name: '源码' })).toBeNull();
  });

  it('markdown previews via <Markdown> and its 源码 view is highlighted', async () => {
    await renderRoot();
    fireEvent.click(screen.getByText('README.md'));
    await waitFor(() => expect(screen.getByTestId('fb-viewer')).toBeTruthy());
    expect(screen.queryByTestId('fb-code')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '源码' }));
    const pre = screen.getByTestId('fb-code');
    expect(pre.getAttribute('data-lang')).toBe('markdown');
    expect(pre.querySelector('.hl-sec')?.textContent).toBe('# Hello band');
  });

  it('MediaPreview skips media.hydrate (0 RPCs) and renders unavailable when ref is expired', async () => {
    m.rpc.mockImplementation((type: string, payload: Record<string, unknown>) => {
      if (type === 'workspace.read' && payload.rel_path === 'cover.png') {
        return Promise.resolve({
          rel_path: 'cover.png',
          name: 'cover.png',
          kind: 'media',
          size: 2048,
          updated_at: 100,
          mime: 'image/png',
          ref: 'cover.png',
          writable: false,
        });
      }
      return defaultRpc(type, payload);
    });
    useStore.setState({ media: { 'ref:cover.png': { status: 'expired' } } });
    await renderRoot();
    fireEvent.click(screen.getByText('cover.png'));
    await waitFor(() => expect(screen.getByTestId('fb-viewer')).toBeTruthy());
    expect(screen.getByText('媒体预览暂不可用')).toBeTruthy();
    expect(calls('media.hydrate')).toHaveLength(0);
  });

  it('validEntryName rejects empty, slash and dot-dot names', () => {
    expect(validEntryName('')).toBeNull();
    expect(validEntryName('  ')).toBeNull();
    expect(validEntryName('a/b')).toBeNull();
    expect(validEntryName('..')).toBeNull();
    expect(validEntryName(' ok.md ')).toBe('ok.md');
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('FileBrowser · double-submit locks & stale navigation guards', () => {
  it('blocks same-frame double-click on row confirm delete and sends strictly 1 workspace.delete RPC', async () => {
    const delDef = deferred<{ path: string; deleted: boolean }>();
    let delCount = 0;
    m.rpc.mockImplementation((type: string, payload: Record<string, unknown>) => {
      if (type === 'workspace.delete') {
        delCount += 1;
        if (delCount === 1) return delDef.promise;
        return Promise.resolve({ path: payload.path, deleted: false });
      }
      return defaultRpc(type, payload);
    });

    await renderRoot();
    fireEvent.click(screen.getByRole('button', { name: '删除 cover.png' }));
    const confirmBtn = screen.getByTestId('fb-delete-confirm-btn') as HTMLButtonElement;
    // Same-frame rapid double-click before React flushes disabled={busy}
    confirmBtn.click();
    confirmBtn.click();

    expect(calls('workspace.delete')).toHaveLength(1);
    await waitFor(() => {
      expect(confirmBtn.disabled).toBe(true);
      expect(confirmBtn.getAttribute('aria-busy')).toBe('true');
    });

    delDef.resolve({ path: 'cover.png', deleted: true });
    await waitFor(() => expect(screen.queryByTestId('fb-delete-confirm-btn')).toBeNull());
    expect(calls('workspace.delete')).toHaveLength(1);
    expect(useStore.getState().toasts.some((t) => t.tone === 'error')).toBe(false);
    expect(useStore.getState().toasts.some((t) => t.text.includes('cover.png'))).toBe(true);
  });

  it('blocks same-frame double-click on viewer confirm delete', async () => {
    const delDef = deferred<{ path: string; deleted: boolean }>();
    m.rpc.mockImplementation((type: string, payload: Record<string, unknown>) => {
      if (type === 'workspace.delete') return delDef.promise;
      return defaultRpc(type, payload);
    });

    await renderRoot();
    fireEvent.click(screen.getByText('README.md'));
    await waitFor(() => expect(screen.getByTestId('fb-viewer')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    const confirmBtn = screen.getByTestId('fb-delete-confirm-btn') as HTMLButtonElement;
    confirmBtn.click();
    confirmBtn.click();

    expect(calls('workspace.delete')).toHaveLength(1);
    delDef.resolve({ path: 'README.md', deleted: true });
    await waitFor(() => expect(screen.queryByTestId('fb-viewer')).toBeNull());
    expect(calls('workspace.delete')).toHaveLength(1);
    expect(useStore.getState().toasts.some((t) => t.tone === 'error')).toBe(false);
  });

  it('blocks same-frame double-submit on create file and create folder', async () => {
    const writeDef = deferred<{ path: string; name: string; size: number }>();
    const mkdirDef = deferred<{ path: string; name: string; kind: string }>();
    m.rpc.mockImplementation((type: string, payload: Record<string, unknown>) => {
      if (type === 'workspace.write') return writeDef.promise;
      if (type === 'workspace.mkdir') return mkdirDef.promise;
      return defaultRpc(type, payload);
    });

    await renderRoot();
    fireEvent.click(screen.getByRole('button', { name: '新建文件' }));
    fireEvent.change(screen.getByLabelText('新文件名称，如 notes.md'), { target: { value: 'once.md' } });
    const createBtn = screen.getByTestId('fb-create-submit') as HTMLButtonElement;
    createBtn.click();
    createBtn.click();

    expect(calls('workspace.write')).toHaveLength(1);
    await waitFor(() => {
      expect(createBtn.disabled).toBe(true);
      expect(createBtn.getAttribute('aria-busy')).toBe('true');
    });
    writeDef.resolve({ path: 'once.md', name: 'once.md', size: 0 });
    await waitFor(() => expect(screen.queryByTestId('fb-create-submit')).toBeNull());
    expect(calls('workspace.write')).toHaveLength(1);
    expect(useStore.getState().toasts.some((t) => t.tone === 'error')).toBe(false);

    // Also verify create folder same-frame double-click
    fireEvent.click(screen.getByRole('button', { name: '新建文件夹' }));
    fireEvent.change(screen.getByLabelText('新文件夹名称'), { target: { value: 'folder-once' } });
    const mkdirBtn = screen.getByTestId('fb-create-submit') as HTMLButtonElement;
    mkdirBtn.click();
    mkdirBtn.click();
    expect(calls('workspace.mkdir')).toHaveLength(1);
    mkdirDef.resolve({ path: 'folder-once', name: 'folder-once', kind: 'dir' });
    await waitFor(() => expect(screen.queryByTestId('fb-create-submit')).toBeNull());
    expect(calls('workspace.mkdir')).toHaveLength(1);
  });

  it('blocks same-frame double-click on save edit', async () => {
    const writeDef = deferred<{ path: string; name: string; size: number }>();
    m.rpc.mockImplementation((type: string, payload: Record<string, unknown>) => {
      if (type === 'workspace.write') return writeDef.promise;
      return defaultRpc(type, payload);
    });

    await renderRoot();
    fireEvent.click(screen.getByText('README.md'));
    await waitFor(() => expect(screen.getByTestId('fb-viewer')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    const editor = document.querySelector('textarea.fb-editor') as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: '# Saved once' } });
    const saveBtn = screen.getByTestId('fb-save-btn') as HTMLButtonElement;
    saveBtn.click();
    saveBtn.click();

    expect(calls('workspace.write')).toHaveLength(1);
    await waitFor(() => {
      expect(saveBtn.disabled).toBe(true);
      expect(saveBtn.getAttribute('aria-busy')).toBe('true');
    });
    writeDef.resolve({ path: 'README.md', name: 'README.md', size: 12 });
    await waitFor(() => expect(document.querySelector('textarea.fb-editor')).toBeNull());
    expect(calls('workspace.write')).toHaveLength(1);
  });

  it('discards stale slow directory responses (slow_dir -> fast_dir and slow_dir -> root crumb)', async () => {
    const rootEntries = [
      { name: 'slow_dir', rel_path: 'slow_dir', kind: 'dir', size: 0, updated_at: 100 },
      { name: 'fast_dir', rel_path: 'fast_dir', kind: 'dir', size: 0, updated_at: 100 },
    ];
    let slowDirDef = deferred<{ rel_path: string; entries: typeof rootEntries }>();
    let rootCalls = 0;

    m.rpc.mockImplementation((type: string, payload: Record<string, unknown>) => {
      if (type === 'workspace.list') {
        if (payload.rel_path === 'slow_dir') return slowDirDef.promise;
        if (payload.rel_path === 'fast_dir') {
          return Promise.resolve({
            rel_path: 'fast_dir',
            entries: [{ name: 'inside-fast.txt', rel_path: 'fast_dir/inside-fast.txt', kind: 'file', size: 10, updated_at: 100 }],
          });
        }
        rootCalls += 1;
        return Promise.resolve({ rel_path: '', entries: rootEntries });
      }
      return defaultRpc(type, payload);
    });

    render(<FileBrowser onClose={() => {}} />);
    await waitFor(() => expect(screen.getByText('slow_dir')).toBeTruthy());

    // Case 1: Same-frame click slow_dir then fast_dir -> fast_dir resolves first, slow_dir resolves later and must be ignored
    const slowBtn = screen.getByText('slow_dir').closest('button') as HTMLButtonElement;
    const fastBtn = screen.getByText('fast_dir').closest('button') as HTMLButtonElement;
    slowBtn.click();
    fastBtn.click();

    await waitFor(() => expect(screen.getByText('inside-fast.txt')).toBeTruthy());
    slowDirDef.resolve({
      rel_path: 'slow_dir',
      entries: [{ name: 'inside-slow.txt', rel_path: 'slow_dir/inside-slow.txt', kind: 'file', size: 10, updated_at: 100 }],
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText('inside-fast.txt')).toBeTruthy();
    expect(screen.queryByText('inside-slow.txt')).toBeNull();
    expect(screen.getByRole('button', { name: 'fast_dir' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'slow_dir' })).toBeNull();

    // Case 2: Return to root, click slow_dir, immediately click 根目录 breadcrumb -> slow_dir rejects late without error toast
    fireEvent.click(screen.getByRole('button', { name: '根目录' }));
    await waitFor(() => expect(screen.getByText('slow_dir')).toBeTruthy());
    slowDirDef = deferred();
    fireEvent.click(screen.getByText('slow_dir'));
    fireEvent.click(screen.getByRole('button', { name: '根目录' }));
    await waitFor(() => expect(rootCalls).toBeGreaterThanOrEqual(3));
    await waitFor(() => expect(screen.getByText('fast_dir')).toBeTruthy());

    slowDirDef.reject(new Error('network timeout'));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText('fast_dir')).toBeTruthy();
    expect(useStore.getState().toasts.some((t) => t.tone === 'error')).toBe(false);
  });

  it('discards stale slow file read responses (slow.txt -> fast.txt and slow.txt -> root crumb)', async () => {
    const rootEntries = [
      { name: 'slow.txt', rel_path: 'slow.txt', kind: 'file', size: 22, updated_at: 100 },
      { name: 'fast.txt', rel_path: 'fast.txt', kind: 'file', size: 22, updated_at: 100 },
    ];
    let slowFileDef = deferred<Record<string, unknown>>();

    m.rpc.mockImplementation((type: string, payload: Record<string, unknown>) => {
      if (type === 'workspace.list') {
        return Promise.resolve({ rel_path: '', entries: rootEntries });
      }
      if (type === 'workspace.read') {
        if (payload.rel_path === 'slow.txt') return slowFileDef.promise;
        return Promise.resolve({
          rel_path: 'fast.txt',
          name: 'fast.txt',
          kind: 'text',
          size: 22,
          updated_at: 100,
          mime: 'text/plain',
          content: 'CONTENT_FROM_FAST_FILE',
          writable: true,
        });
      }
      return defaultRpc(type, payload);
    });

    render(<FileBrowser onClose={() => {}} />);
    await waitFor(() => expect(screen.getByText('slow.txt')).toBeTruthy());

    // Case 1: Same-frame click slow.txt then fast.txt -> fast.txt wins, late slow.txt must not overwrite
    const slowBtn = screen.getByText('slow.txt').closest('button') as HTMLButtonElement;
    const fastBtn = screen.getByText('fast.txt').closest('button') as HTMLButtonElement;
    slowBtn.click();
    fastBtn.click();

    await waitFor(() => expect(screen.getByTestId('fb-viewer')).toBeTruthy());
    expect(screen.getByTestId('fb-viewer').textContent).toContain('CONTENT_FROM_FAST_FILE');

    slowFileDef.resolve({
      rel_path: 'slow.txt',
      name: 'slow.txt',
      kind: 'text',
      size: 22,
      updated_at: 100,
      mime: 'text/plain',
      content: 'CONTENT_FROM_SLOW_FILE',
      writable: true,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByTestId('fb-viewer').textContent).toContain('CONTENT_FROM_FAST_FILE');
    expect(screen.getByTestId('fb-viewer').textContent).not.toContain('CONTENT_FROM_SLOW_FILE');

    // Case 2: Return to root, click slow.txt, immediately click 根目录 breadcrumb -> late slow.txt must NOT open viewer
    fireEvent.click(screen.getByRole('button', { name: '根目录' }));
    await waitFor(() => expect(screen.getByText('slow.txt')).toBeTruthy());
    slowFileDef = deferred();
    fireEvent.click(screen.getByText('slow.txt'));
    fireEvent.click(screen.getByRole('button', { name: '根目录' }));
    await waitFor(() => expect(screen.getByText('fast.txt')).toBeTruthy());

    slowFileDef.resolve({
      rel_path: 'slow.txt',
      name: 'slow.txt',
      kind: 'text',
      size: 22,
      updated_at: 100,
      mime: 'text/plain',
      content: 'CONTENT_FROM_SLOW_FILE',
      writable: true,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('fb-viewer')).toBeNull();
    expect(screen.getByText('fast.txt')).toBeTruthy();
  });

  it('invalidates in-flight readFile refresh when clicking Back to list and ignores post-unmount responses', async () => {
    const refreshDef = deferred<Record<string, unknown>>();
    let readCount = 0;
    m.rpc.mockImplementation((type: string, payload: Record<string, unknown>) => {
      if (type === 'workspace.read') {
        readCount += 1;
        if (readCount === 2) return refreshDef.promise;
      }
      return defaultRpc(type, payload);
    });

    const { unmount } = render(<FileBrowser onClose={() => {}} />);
    await waitFor(() => expect(screen.getByText('README.md')).toBeTruthy());
    fireEvent.click(screen.getByText('README.md'));
    await waitFor(() => expect(screen.getByTestId('fb-viewer')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    fireEvent.click(screen.getByRole('button', { name: '返回列表' }));
    expect(screen.queryByTestId('fb-viewer')).toBeNull();
    expect(screen.getByText('README.md')).toBeTruthy();

    refreshDef.resolve({
      rel_path: 'README.md',
      name: 'README.md',
      kind: 'text',
      size: 12,
      updated_at: 100,
      mime: 'text/markdown',
      content: '# Stale refresh',
      writable: true,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('fb-viewer')).toBeNull();

    // Unmount during slow dir read must not emit error toast
    const lateFailDef = deferred<Record<string, unknown>>();
    m.rpc.mockImplementation((type: string, payload: Record<string, unknown>) => {
      if (type === 'workspace.list' && payload.rel_path === 'notes') return lateFailDef.promise;
      return defaultRpc(type, payload);
    });
    fireEvent.click(screen.getByText('notes'));
    unmount();
    lateFailDef.reject(new Error('aborted after unmount'));
    await new Promise((r) => setTimeout(r, 20));
    expect(useStore.getState().toasts.some((t) => t.tone === 'error')).toBe(false);
  });

  it('blocks same-frame double-click on Download (both RPC and already-loaded text fast path) and exposes aria-busy', async () => {
    const dlDef = deferred<Record<string, unknown>>();
    m.rpc.mockImplementation((type: string, payload: Record<string, unknown>) => {
      if (type === 'workspace.download') return dlDef.promise;
      return defaultRpc(type, payload);
    });

    await renderRoot();
    const rowDlBtn = screen.getByRole('button', { name: '下载 cover.png' }) as HTMLButtonElement;
    rowDlBtn.click();
    rowDlBtn.click();

    expect(calls('workspace.download')).toHaveLength(1);
    await waitFor(() => {
      expect(rowDlBtn.disabled).toBe(true);
      expect(rowDlBtn.getAttribute('aria-busy')).toBe('true');
    });
    dlDef.resolve({ path: 'cover.png', name: 'cover.png', size: 3, mime_type: 'image/png', base64: btoa('PNG') });
    await waitFor(() => expect(rowDlBtn.disabled).toBe(false));
    expect(createObjectURL).toHaveBeenCalledTimes(1);

    // Fast path: already-loaded text file same-frame double-click -> strictly 1 download
    createObjectURL.mockClear();
    fireEvent.click(screen.getByText('README.md'));
    await waitFor(() => expect(screen.getByTestId('fb-viewer')).toBeTruthy());
    const viewerDlBtn = screen.getByRole('button', { name: '下载' }) as HTMLButtonElement;
    viewerDlBtn.click();
    viewerDlBtn.click();
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(calls('workspace.download')).toHaveLength(1);
  });

  it('blocks concurrent upload triggers while busyRef is locked', async () => {
    const writeDef = deferred<Record<string, unknown>>();
    m.rpc.mockImplementation((type: string, payload: Record<string, unknown>) => {
      if (type === 'workspace.write') return writeDef.promise;
      return defaultRpc(type, payload);
    });

    await renderRoot();
    const input = screen.getByTestId('fb-upload-input') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(['a'], 'a.txt')] } });
    fireEvent.change(input, { target: { files: [new File(['b'], 'b.txt')] } });

    await waitFor(() => expect(calls('workspace.write')).toHaveLength(1));
    expect(calls('workspace.write')[0]![1]).toMatchObject({ path: 'a.txt' });
    writeDef.resolve({ path: 'a.txt', name: 'a.txt', size: 1 });
    await waitFor(() => expect(calls('workspace.list').length).toBeGreaterThanOrEqual(2));
    expect(calls('workspace.write')).toHaveLength(1);
  });

  it('keeps loading state active when an older fast dir resolves before a newer slow dir', async () => {
    const rootEntries = [
      { name: 'fast_dir', rel_path: 'fast_dir', kind: 'dir', size: 0, updated_at: 100 },
      { name: 'slow_dir', rel_path: 'slow_dir', kind: 'dir', size: 0, updated_at: 100 },
    ];
    const fastDef = deferred<Record<string, unknown>>();
    const slowDef = deferred<Record<string, unknown>>();
    m.rpc.mockImplementation((type: string, payload: Record<string, unknown>) => {
      if (type === 'workspace.list') {
        if (payload.rel_path === 'fast_dir') return fastDef.promise;
        if (payload.rel_path === 'slow_dir') return slowDef.promise;
        return Promise.resolve({ rel_path: '', entries: rootEntries });
      }
      return defaultRpc(type, payload);
    });

    render(<FileBrowser onClose={() => {}} />);
    await waitFor(() => expect(screen.getByText('fast_dir')).toBeTruthy());

    const fastBtn = screen.getByText('fast_dir').closest('button') as HTMLButtonElement;
    const slowBtn = screen.getByText('slow_dir').closest('button') as HTMLButtonElement;
    fastBtn.click();
    slowBtn.click();

    fastDef.resolve({
      rel_path: 'fast_dir',
      entries: [{ name: 'inside-fast.txt', rel_path: 'fast_dir/inside-fast.txt', kind: 'file', size: 1, updated_at: 100 }],
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText('载入中…')).toBeTruthy();
    expect(screen.queryByText('inside-fast.txt')).toBeNull();

    slowDef.resolve({
      rel_path: 'slow_dir',
      entries: [{ name: 'inside-slow.txt', rel_path: 'slow_dir/inside-slow.txt', kind: 'file', size: 1, updated_at: 100 }],
    });
    await waitFor(() => expect(screen.getByText('inside-slow.txt')).toBeTruthy());
  });

  it('guards cross-navigation delete: never aborts pending breadcrumb nav, and refreshes ghost row after Back', async () => {
    // Sub-case A: deleting open file inside notes/ while navigating to 根目录 must NOT abort 根目录
    const delDefA = deferred<{ path: string; deleted: boolean }>();
    const rootAfterNavDef = deferred<Record<string, unknown>>();
    let listRootCount = 0;
    m.rpc.mockImplementation((type: string, payload: Record<string, unknown>) => {
      if (type === 'workspace.delete') return delDefA.promise;
      if (type === 'workspace.list' && !payload.rel_path) {
        listRootCount += 1;
        if (listRootCount === 2) return rootAfterNavDef.promise;
      }
      return defaultRpc(type, payload);
    });

    const { unmount } = render(<FileBrowser onClose={() => {}} />);
    await waitFor(() => expect(screen.getByText('notes')).toBeTruthy());
    fireEvent.click(screen.getByText('notes'));
    await waitFor(() => expect(screen.getByText('a.txt')).toBeTruthy());
    fireEvent.click(screen.getByText('a.txt'));
    await waitFor(() => expect(screen.getByTestId('fb-viewer')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    fireEvent.click(screen.getByTestId('fb-delete-confirm-btn'));
    // User clicks 根目录 while workspace.delete is still in flight
    fireEvent.click(screen.getByRole('button', { name: '根目录' }));
    delDefA.resolve({ path: 'notes/a.txt', deleted: true });
    await new Promise((r) => setTimeout(r, 20));
    // Must NOT have started a fresh workspace.list('notes') that would cancel rootAfterNavDef
    expect(calls('workspace.list').filter((c) => c[1].rel_path === 'notes')).toHaveLength(1);
    rootAfterNavDef.resolve({ rel_path: '', entries: ROOT });
    await waitFor(() => expect(screen.getByText('README.md')).toBeTruthy());
    unmount();

    // Sub-case B: deleting open README.md from viewer then clicking Back before delete resolves refreshes Root list
    m.rpc.mockReset();
    const delDefB = deferred<{ path: string; deleted: boolean }>();
    let deletedReadme = false;
    m.rpc.mockImplementation((type: string, payload: Record<string, unknown>) => {
      if (type === 'workspace.delete') {
        return delDefB.promise.then((res) => {
          deletedReadme = true;
          return res;
        });
      }
      if (type === 'workspace.list' && !payload.rel_path) {
        return Promise.resolve({
          rel_path: '',
          entries: deletedReadme ? ROOT.filter((e) => e.name !== 'README.md') : ROOT,
        });
      }
      return defaultRpc(type, payload);
    });

    render(<FileBrowser onClose={() => {}} />);
    await waitFor(() => expect(screen.getByText('README.md')).toBeTruthy());
    fireEvent.click(screen.getByText('README.md'));
    await waitFor(() => expect(screen.getByTestId('fb-viewer')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    fireEvent.click(screen.getByTestId('fb-delete-confirm-btn'));
    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    expect(screen.queryByTestId('fb-viewer')).toBeNull();

    delDefB.resolve({ path: 'README.md', deleted: true });
    await waitFor(() => expect(screen.queryByText('README.md')).toBeNull());
    expect(screen.getByText('cover.png')).toBeTruthy();
  });

  it('blocks viewer Edit while a Refresh readFile is in flight so stale refresh never wipes edits', async () => {
    const refreshDef = deferred<Record<string, unknown>>();
    let readCount = 0;
    m.rpc.mockImplementation((type: string, payload: Record<string, unknown>) => {
      if (type === 'workspace.read') {
        readCount += 1;
        if (readCount === 2) return refreshDef.promise;
      }
      return defaultRpc(type, payload);
    });

    await renderRoot();
    fireEvent.click(screen.getByText('README.md'));
    await waitFor(() => expect(screen.getByTestId('fb-viewer')).toBeTruthy());

    const refreshBtn = screen.getByRole('button', { name: '刷新' }) as HTMLButtonElement;
    const editBtn = screen.getByRole('button', { name: '编辑' }) as HTMLButtonElement;
    refreshBtn.click();
    editBtn.click();
    expect(document.querySelector('textarea.fb-editor')).toBeNull();
    await waitFor(() => expect(editBtn.disabled).toBe(true));

    refreshDef.resolve({
      rel_path: 'README.md',
      name: 'README.md',
      kind: 'text',
      size: 12,
      updated_at: 100,
      mime: 'text/markdown',
      content: '# Fresh',
      writable: true,
    });
    await waitFor(() => expect(editBtn.disabled).toBe(false));
  });

  it('resets MediaPreview failure state when switching to a fresh media file', async () => {
    const mediaEntries = [
      { name: 'broken.png', rel_path: 'broken.png', kind: 'file', size: 100, updated_at: 100 },
      { name: 'fresh.png', rel_path: 'fresh.png', kind: 'file', size: 100, updated_at: 100 },
    ];
    m.rpc.mockImplementation((type: string, payload: Record<string, unknown>) => {
      if (type === 'workspace.list') return Promise.resolve({ rel_path: '', entries: mediaEntries });
      if (type === 'workspace.read') {
        return Promise.resolve({
          rel_path: payload.rel_path,
          name: payload.rel_path,
          kind: 'media',
          size: 100,
          updated_at: 100,
          mime: 'image/png',
          ref: payload.rel_path,
          writable: false,
        });
      }
      if (type === 'media.hydrate' && payload.ref === 'broken.png') {
        return Promise.reject(new Error('hydrate failed'));
      }
      return defaultRpc(type, payload);
    });
    useStore.setState({
      media: {
        'ref:fresh.png': { status: 'ready', url: 'https://media.example/fresh.png', expires_at: Date.now() / 1000 + 600 },
      },
    });

    render(<FileBrowser onClose={() => {}} />);
    await waitFor(() => expect(screen.getByText('broken.png')).toBeTruthy());
    fireEvent.click(screen.getByText('broken.png'));
    await waitFor(() => expect(screen.getByText('媒体预览暂不可用')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '返回列表' }));
    fireEvent.click(screen.getByText('fresh.png'));
    await waitFor(() => expect(screen.getByAltText('fresh.png')).toBeTruthy());
  });
});
