import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MODE_IDS, type EngineToClientPayload, type MemoryFile, type MemoryPolicy } from '@kesoku/protocol';
import { fileIconName, getPolicyBadge, modeMeta, t, UiIcon, useLocale, useT } from '@kesoku/ui';
import { kesoku } from '../../lib/client';
import { resolveDefaultRole } from '../../lib/engineConfig';
import { actions, useStore } from '../../lib/store';
import { ProposalCard } from '../proposals/ProposalCard';
import { Markdown } from '../segments/Markdown';
import { fallbackRoleId } from '../persona/model';

export function validMemoryPath(p: string): boolean {
  return /^[\w\u4e00-\u9fff\-./]+\.md$/.test(p) && !p.split('/').includes('..') && !p.startsWith('/') && !p.includes('\\');
}

export function policySummary(policies: Record<string, string>, defaults: Record<string, string>): string {
  const dev = MODE_IDS.filter((m) => policies[m] && policies[m] !== defaults[m]);
  if (!dev.length) return t('policy.summaryDefault');
  return dev.map((m) => `${modeMeta(m).title}[${getPolicyBadge(policies[m] as MemoryPolicy).label}]`).join(' · ');
}

/**
 * Split a leading YAML frontmatter block (`---\n…\n---`) from a memory file for the read view.
 * Returns simple `key: value` pairs (list values joined) and the Markdown body; no frontmatter → whole text as body.
 */
export function stripFrontmatterForPreview(text: string): { meta: Array<{ key: string; value: string }>; body: string } {
  const m = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return { meta: [], body: text };
  const meta: Array<{ key: string; value: string }> = [];
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (kv) {
      meta.push({ key: kv[1], value: kv[2].trim().replace(/^\[(.*)\]$/, '$1').replace(/^["'](.*)["']$/, '$1') });
      continue;
    }
    const item = /^\s*-\s+(.*)$/.exec(line);
    const last = meta[meta.length - 1];
    if (item && last) last.value = last.value ? `${last.value}, ${item[1].trim()}` : item[1].trim();
  }
  return { meta: meta.filter((x) => x.value), body: text.slice(m[0].length) };
}

function MemoryPreview({ content }: { content: string }) {
  const tr = useT();
  const { meta, body } = useMemo(() => stripFrontmatterForPreview(content), [content]);
  return (
    <div className="k-memory-md-preview">
      {meta.length > 0 && (
        <dl className="k-memory-meta">
          {meta.map((x) => (
            <div key={x.key} className="k-memory-meta-row">
              <dt>{x.key}</dt>
              <dd>{x.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {body.trim() ? <Markdown text={body} /> : <div className="k-empty">{tr('memory.emptyPreview')}</div>}
    </div>
  );
}

/** Memory library: pending proposals, pinned-first file list, inline editor (memory.put). */
export function MemoryPanel({ embedded }: { embedded?: boolean }) {
  const _locale = useLocale();
  const tr = useT();
  const current = useStore((s) => s.currentSessionId);
  const sessionRole = useStore((s) => (current ? s.sessions[current]?.role : undefined));
  const personas = useStore((s) => s.personas);
  const engineConfig = useStore((s) => s.engineConfig);
  const defaultRole = resolveDefaultRole(engineConfig);
  const proposalsAll = useStore((s) => s.proposals);
  const policies = useStore((s) => s.policies);
  const [role, setRole] = useState(sessionRole ?? fallbackRoleId(personas, defaultRole));
  const [files, setFiles] = useState<MemoryFile[] | null>(null);
  const [open, setOpen] = useState<{ rel_path: string; content: string; pinned: boolean; dirty: boolean } | null>(null);
  const [newPath, setNewPath] = useState('');
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [pinningKeys, setPinningKeys] = useState<Record<string, boolean>>({});
  const [batchBusy, setBatchBusy] = useState(false);
  const mountedRef = useRef(true);
  const roleRef = useRef(role);
  roleRef.current = role;
  const prevRoleRef = useRef(role);
  const loadSeqRef = useRef(0);
  const openSeqRef = useRef(0);
  const savingRef = useRef(false);
  const pinningKeysRef = useRef<Set<string>>(new Set());
  const batchBusyRef = useRef(false);
  const pending = useMemo(() => Object.values(proposalsAll).filter((p) => (p.status ?? 'pending') === 'pending'), [proposalsAll]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Close open file editor and invalidate in-flight memory.get reads when switching roles.
  useEffect(() => {
    if (prevRoleRef.current === role) return;
    prevRoleRef.current = role;
    openSeqRef.current += 1;
    setOpen(null);
    setEditing(false);
  }, [role]);

  useEffect(() => {
    if (sessionRole) setRole(sessionRole);
  }, [sessionRole]);
  // Roles arrive after mount: fall back to the first known role when the current one does not exist.
  useEffect(() => {
    if (!sessionRole && personas.length && !personas.some((p) => p.role_id === role)) setRole(fallbackRoleId(personas, defaultRole));
  }, [personas, role, sessionRole, defaultRole]);

  const load = useCallback(() => {
    const seq = ++loadSeqRef.current;
    setFiles(null);
    kesoku
      .rpc<EngineToClientPayload<'memory.list.result'>>('memory.list', { role })
      .then((r) => {
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        setFiles([...r.files].sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.rel_path.localeCompare(b.rel_path)));
      })
      .catch(() => {
        if (!mountedRef.current || loadSeqRef.current !== seq) return;
        setFiles([]);
      });
  }, [role]);
  useEffect(load, [load]);

  async function openFile(rel_path: string) {
    const seq = ++openSeqRef.current;
    const targetRole = role;
    try {
      const r = await kesoku.rpc<EngineToClientPayload<'memory.get.result'>>('memory.get', { role: targetRole, rel_path });
      if (!mountedRef.current || openSeqRef.current !== seq || roleRef.current !== targetRole) return;
      setOpen({ rel_path, content: r.content, pinned: r.pinned, dirty: false });
      setEditing(!r.content.trim());
    } catch {
      if (mountedRef.current && openSeqRef.current === seq && roleRef.current === targetRole) {
        actions.toast(tr('memory.readFailed'), 'error');
      }
    }
  }
  async function saveFile() {
    if (!open || !open.dirty || savingRef.current) return;
    const targetRole = role;
    const targetPath = open.rel_path;
    const targetContent = open.content;
    savingRef.current = true;
    setSaving(true);
    try {
      await kesoku.rpc('memory.put', { role: targetRole, rel_path: targetPath, content: targetContent });
      if (mountedRef.current && roleRef.current === targetRole) {
        setOpen((cur) => (cur && cur.rel_path === targetPath && cur.content === targetContent ? { ...cur, dirty: false } : cur));
      }
      actions.toast(tr('common.saved'));
      if (mountedRef.current && roleRef.current === targetRole) load();
    } catch {
      actions.toast(tr('common.saveFailed'), 'error');
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  }
  async function togglePin(f: { rel_path: string; pinned: boolean }) {
    const targetRole = role;
    const targetPath = f.rel_path;
    const nextPinned = !f.pinned;
    const pinKey = `${targetRole}\0${targetPath}`;
    if (pinningKeysRef.current.has(pinKey)) return;
    pinningKeysRef.current.add(pinKey);
    setPinningKeys((m) => ({ ...m, [pinKey]: true }));
    try {
      await kesoku.rpc('memory.pin', { role: targetRole, rel_path: targetPath, pinned: nextPinned });
      if (mountedRef.current && roleRef.current === targetRole) {
        setOpen((cur) => (cur && cur.rel_path === targetPath ? { ...cur, pinned: nextPinned } : cur));
        load();
      }
    } catch {
      actions.toast(tr('memory.pinFailed'), 'error');
    } finally {
      pinningKeysRef.current.delete(pinKey);
      if (mountedRef.current) {
        setPinningKeys((m) => {
          if (!m[pinKey]) return m;
          const next = { ...m };
          delete next[pinKey];
          return next;
        });
      }
    }
  }
  async function resolveAll(action: 'confirm' | 'dismiss') {
    if (batchBusyRef.current || pending.length === 0) return;
    const targets = pending.map((p) => p.proposal_id);
    batchBusyRef.current = true;
    setBatchBusy(true);
    try {
      await Promise.allSettled(targets.map((id) => kesoku.resolveProposal(id, action)));
    } finally {
      batchBusyRef.current = false;
      if (mountedRef.current) setBatchBusy(false);
    }
  }

  const openPinBusy = open ? Boolean(pinningKeys[`${role}\0${open.rel_path}`]) : false;

  const roles = personas.length ? personas.map((p) => ({ id: p.role_id, name: p.display_name || p.role_id })) : [{ id: role, name: role }];

  return (
    <div className={'k-memory' + (embedded ? ' is-embedded' : '')} data-locale={_locale}>
      {embedded && (
        <div className="k-inspector-tabs" role="tablist" aria-label={tr('memory.inspectorTabsAria')}>
          <button
            type="button"
            role="tab"
            aria-selected={true}
            className="k-inspector-tab is-active"
            data-testid="inspector-tab-memory"
            onClick={() => actions.setUi({ inspector: { kind: 'memory' } })}
          >
            <UiIcon name="brain" size={15} />
            <span>{tr('session.memory')}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={false}
            className="k-inspector-tab"
            data-testid="inspector-tab-notes"
            onClick={() => actions.setUi({ inspector: { kind: 'notes' } })}
          >
            <UiIcon name="note" size={15} />
            <span>{tr('session.notes')}</span>
          </button>
        </div>
      )}
      <div className="k-memory-head">
        <h2>
          <UiIcon name="brain" size={20} /> {tr('session.memory')}
        </h2>
        <span className="k-memory-role-wrap">
          <select
            className="k-memory-role-select"
            data-testid="memory-role-select"
            value={role}
            onChange={(e) => setRole(e.target.value)}
            aria-label={tr('memory.roleAria')}
          >
            {roles.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
          <UiIcon name="chevron-down" size={15} className="k-memory-role-caret" />
        </span>
      </div>

      <section className="k-memory-pending">
        <div className="k-memory-pending-head">
          <b>{tr('memory.pendingCount', { count: pending.length })}</b>
          {pending.length > 1 && (
            <span className="k-memory-batch">
              <button type="button" className="k-btn k-btn-sm k-btn-ghost" disabled={batchBusy} aria-busy={batchBusy || undefined} onClick={() => void resolveAll('dismiss')}>
                {tr('memory.dismissAll')}
              </button>
              <button type="button" className="k-btn k-btn-sm k-btn-primary" disabled={batchBusy} aria-busy={batchBusy || undefined} onClick={() => void resolveAll('confirm')}>
                {tr('memory.confirmAll')}
              </button>
            </span>
          )}
        </div>
        {pending.length === 0 ? <div className="k-empty">{tr('memory.noPending')}</div> : pending.map((p) => <ProposalCard key={p.proposal_id} proposal={p} compact />)}
      </section>

      {open ? (
        <section className="k-memory-editor">
          <div className="k-memory-editor-head">
            <button type="button" className="k-icon-btn" aria-label={tr('memory.backToListAria')} onClick={() => setOpen(null)}>
              <UiIcon name="arrow-left" size={20} />
            </button>
            <b className="k-memory-path">{open.rel_path}</b>
            <button
              type="button"
              className={'k-pill k-pill-sm ' + (open.pinned ? 'k-pill-warn' : 'k-pill-neutral')}
              data-testid="memory-editor-pin-btn"
              disabled={openPinBusy}
              aria-busy={openPinBusy || undefined}
              onClick={() => void togglePin(open)}
            >
              <UiIcon name="pin" size={13} /> {open.pinned ? tr('memory.pinned') : tr('memory.setPinned')}
            </button>
            <button type="button" className="k-btn k-btn-sm k-btn-ghost k-memory-mode" aria-pressed={editing} onClick={() => setEditing((v) => !v)}>
              <UiIcon name={editing ? 'file-text' : 'edit'} size={14} /> {editing ? tr('common.preview') : tr('common.edit')}
            </button>
          </div>
          {editing ? (
            <textarea className="k-memory-text" value={open.content} spellCheck={false} onChange={(e) => setOpen((cur) => (cur ? { ...cur, content: e.target.value, dirty: true } : cur))} aria-label={tr('memory.contentAria')} />
          ) : (
            <MemoryPreview content={open.content} />
          )}
          <div className="k-memory-editor-actions">
            <button
              type="button"
              className="k-btn k-btn-primary"
              data-testid="memory-save-btn"
              disabled={!open.dirty || saving}
              aria-busy={saving || undefined}
              onClick={() => void saveFile()}
            >
              <UiIcon name="save" size={18} /> {saving ? tr('common.saving') : tr('common.save')}
            </button>
          </div>
        </section>
      ) : (
        <section className="k-memory-files">
          {files === null && <div className="k-empty">{tr('common.loading')}</div>}
          {files?.map((f) => {
            const filePinBusy = Boolean(pinningKeys[`${role}\0${f.rel_path}`]);
            return (
            <div key={f.rel_path} className="k-memory-file">
              <button type="button" className="k-memory-file-main" onClick={() => void openFile(f.rel_path)}>
                <UiIcon name={fileIconName(f.rel_path)} size={18} className="k-memory-file-icon" />
                {f.pinned && <span className="k-pill k-pill-warn k-pill-sm">{tr('memory.pinned')}</span>}
                <span className="k-memory-path">{f.rel_path}</span>
                {f.tags?.map((tag) => (
                  <span key={tag} className="k-pill k-pill-accent k-pill-sm">
                    #{tag}
                  </span>
                ))}
              </button>
              <button
                type="button"
                className="k-btn k-btn-sm k-btn-ghost"
                data-testid="memory-file-pin-btn"
                data-path={f.rel_path}
                disabled={filePinBusy}
                aria-busy={filePinBusy || undefined}
                onClick={() => void togglePin(f)}
                aria-label={f.pinned ? tr('memory.unpinAria') : tr('memory.setPinned')}
                aria-pressed={f.pinned}
              >
                <UiIcon name="pin" size={18} styleVariant={f.pinned ? 'duotone' : 'line'} className={f.pinned ? 'is-pinned' : undefined} />
              </button>
            </div>
            );
          })}
          <form
            className="k-memory-new"
            onSubmit={(e) => {
              e.preventDefault();
              const p = newPath.trim();
              if (!validMemoryPath(p)) return actions.toast(tr('memory.invalidPath'), 'error');
              openSeqRef.current += 1;
              setOpen({ rel_path: p, content: '', pinned: false, dirty: true });
              setEditing(true);
              setNewPath('');
            }}
          >
            <input value={newPath} onChange={(e) => setNewPath(e.target.value)} placeholder="topics/new_note.md" aria-label={tr('memory.newPathAria')} />
            <button type="submit" className="k-btn k-btn-sm">
              <UiIcon name="file-plus" size={16} /> {tr('memory.createNew')}
            </button>
          </form>
        </section>
      )}

      <button type="button" className="k-memory-foot" onClick={() => actions.setUi({ screen: 'settings' })}>
        <span>{policySummary(policies.policies, policies.defaults)}</span>
        <UiIcon name="chevron-right" size={16} />
      </button>
    </div>
  );
}
