import { useEffect, useMemo, useRef, useState } from 'react';
import type { EngineToClientPayload, PersonaDetail, PersonaSummary } from '@kesoku/protocol';
import { Avatar, Pill, Skeleton, UiIcon, VoicePill, t as tGlobal, useT } from '@kesoku/ui';
import { kesoku } from '../../lib/client';
import { resolveDefaultRole, resolveLimit, resolveVoicePresets } from '../../lib/engineConfig';
import { actions, useStore } from '../../lib/store';
import { useAvatarUrl } from './avatar';
import { AvatarSheet, type AvatarSource } from './AvatarSheet';
import {
  INTRO_TEMPLATES,
  TAGLINE_HINT,
  emptyDraft,
  errorCode,
  fallbackRoleId,
  fmtBytes,
  roleAvatarRef,
  roleSourceAvatarRef,
  sameDraft,
  sortRoles,
  utf8Bytes,
  validatePersona,
  voicePresetOptions,
  type PersonaDraft,
} from './model';
import { MarkdownEditable } from './MarkdownEditable';
import { CropSheet, Counter, FieldError, PickImageButton, makePreviewUrl } from './parts';

const NEW = '__new__';
/** Neutral Japanese sample line for voice previews (not tied to any persona). */
const VOICE_PREVIEW_TEXT = 'こんにちは！今日もよろしくね。';

function draftOf(d: PersonaDetail): PersonaDraft {
  return {
    role_id: d.role_id,
    display_name: d.display_name ?? '',
    tagline: d.tagline ?? '',
    intro_md: d.intro_md ?? '',
    preferences_md: d.preferences_md ?? '',
    voice_preset: d.voice_preset ?? null,
  };
}

function RoleChip({ role, active, current, onClick }: { role: PersonaSummary; active: boolean; current: boolean; onClick: () => void }) {
  const t = useT();
  const src = useAvatarUrl(roleAvatarRef(role), role.avatar_rev);
  return (
    <button type="button" className={'ps-chip' + (active ? ' is-on' : '')} aria-pressed={active} onClick={onClick}>
      <Avatar src={src} name={role.display_name || role.role_id} size={24} />
      <span className="ps-chip-name">{role.display_name || role.role_id}</span>
      {current && <span className="ps-chip-tag">{t('common.current')}</span>}
    </button>
  );
}

function BigAvatar({ role, staged, name }: { role: PersonaSummary | null; staged: string | null; name: string }) {
  const resolved = useAvatarUrl(role ? roleAvatarRef(role) : null, role?.avatar_rev);
  const src = staged ?? resolved;
  return (
    <span className="ps-big-avatar" key={src ?? 'letter'}>
      <Avatar src={src} name={name || '?'} size={84} ai={!!role?.avatar_ai && !staged} className="ps-avatar-sq" />
    </span>
  );
}

/** Screen 15 · AI role studio: role switcher + persona editor. */
export function RolesPanel({
  sources,
  setSource,
}: {
  sources: Record<string, AvatarSource | null>;
  setSource: (key: string, s: AvatarSource | null) => void;
}) {
  const t = useT();
  const personas = useStore((s) => s.personas);
  const engineConfig = useStore((s) => s.engineConfig);
  const defaultRole = resolveDefaultRole(engineConfig);
  const displayNameMax = resolveLimit(engineConfig, 'DISPLAY_NAME_MAX');
  const taglineMax = resolveLimit(engineConfig, 'TAGLINE_MAX');
  const fileMaxBytes = resolveLimit(engineConfig, 'PERSONA_FILE_MAX_BYTES');
  const voicePresets = resolveVoicePresets(engineConfig);
  const sessionRole = useStore((s) => (s.currentSessionId ? s.sessions[s.currentSessionId]?.role : undefined));
  const roles = useMemo(() => sortRoles(personas, defaultRole), [personas, defaultRole]);
  // Generic default: the session's role, else the engine default / first role in display order.
  const currentRole = sessionRole ?? fallbackRoleId(personas, defaultRole);

  const [selected, setSelected] = useState<string | null>(null);
  const [details, setDetails] = useState<Record<string, PersonaDetail>>({});
  const [drafts, setDrafts] = useState<Record<string, PersonaDraft>>({});
  const [loadErr, setLoadErr] = useState<Record<string, boolean>>({});
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [tplOpen, setTplOpen] = useState(false);
  const [tplPending, setTplPending] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [cropFile, setCropFile] = useState<File | null>(null);
  const [staged, setStaged] = useState<{ object: string; preview: string | null } | null>(null);
  const [genOpen, setGenOpen] = useState(false);
  const mountedRef = useRef(true);
  const savingRef = useRef(false);
  const deletingRef = useRef(false);
  const uploadingRef = useRef(false);
  const selRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Default selection: the current session's role, else the first role.
  const sel = selected ?? (roles.some((r) => r.role_id === currentRole) ? currentRole : roles[0]?.role_id ?? null);
  selRef.current = sel;
  const isNew = sel === NEW;
  const summary = isNew ? null : roles.find((r) => r.role_id === sel) ?? null;
  const detail = sel && !isNew ? details[sel] : undefined;
  const existingAvatarUrl = useAvatarUrl(summary ? roleAvatarRef(summary) : null, summary?.avatar_rev);
  const existingSourceUrl = useAvatarUrl(
    summary && (summary.has_source_image || summary.avatar_ref || summary.avatar_rev) ? roleSourceAvatarRef(summary) : null,
    summary?.avatar_rev,
  );
  const hasExistingSource = Boolean(existingSourceUrl || existingAvatarUrl || summary?.avatar_ref || summary?.has_source_image);

  useEffect(() => {
    if (!sel || isNew || details[sel] || loadErr[sel]) return;
    let alive = true;
    kesoku
      .rpc<EngineToClientPayload<'persona.get.result'>>('persona.get', { role_id: sel })
      .then((d) => {
        if (alive) setDetails((m) => ({ ...m, [sel]: d }));
      })
      .catch(() => {
        if (!alive) return;
        setLoadErr((m) => ({ ...m, [sel]: true }));
        actions.toast(tGlobal('persona.loadRoleFailed'), 'error');
      });
    return () => {
      alive = false;
    };
  }, [sel, isNew, details, loadErr]);

  const base: PersonaDraft | null = isNew ? emptyDraft() : detail ? draftOf(detail) : null;
  const draft: PersonaDraft | null = sel ? drafts[sel] ?? base : null;
  const dirty = !!draft && !!base && (!sameDraft(draft, base) || (isNew && !!staged));
  const errors = draft
    ? validatePersona(draft, {
        isNew,
        existingIds: roles.map((r) => r.role_id),
        limits: { displayNameMax, taglineMax, fileMaxBytes },
      })
    : {};
  const hasErrors = Object.keys(errors).length > 0;

  function patch(p: Partial<PersonaDraft>) {
    if (!sel || !draft) return;
    setDrafts((m) => ({ ...m, [sel]: { ...draft, ...p } }));
  }

  function select(id: string) {
    setSelected(id);
    setConfirmDelete(false);
    setTplOpen(false);
    setTplPending(null);
    if (id !== NEW) setStaged(null);
  }

  function reset() {
    if (!sel) return;
    setDrafts((m) => {
      const n = { ...m };
      delete n[sel];
      return n;
    });
    if (isNew) setStaged(null);
  }

  function applyTemplate(id: string) {
    const t = INTRO_TEMPLATES.find((x) => x.id === id);
    if (!t) return;
    patch({ intro_md: t.text });
    setTplPending(null);
    setTplOpen(false);
  }

  async function save() {
    if (!draft || !sel || hasErrors || (!dirty && !isNew) || savingRef.current || deletingRef.current || uploadingRef.current) return;
    const targetSel = sel;
    const wasNew = isNew;
    const snapDraft = draft;
    const snapStaged = staged;
    const snapSourceNew = sources[NEW];
    savingRef.current = true;
    setSaving(true);
    const payload: Record<string, unknown> = {
      display_name: snapDraft.display_name.trim(),
      tagline: snapDraft.tagline.trim(),
      intro_md: snapDraft.intro_md,
      preferences_md: snapDraft.preferences_md,
      voice_preset: snapDraft.voice_preset ?? null,
    };
    if (!wasNew) payload.role_id = targetSel;
    else if (snapDraft.role_id) payload.role_id = snapDraft.role_id;
    if (wasNew && snapStaged) payload.avatar_object = snapStaged.object;
    try {
      const res = await kesoku.rpc<EngineToClientPayload<'persona.upsert.result'>>('persona.upsert', payload);
      const role = res.role;
      actions.setPersonas([role]);
      if (mountedRef.current) {
        setDetails((m) => ({
          ...m,
          [role.role_id]: { ...role, intro_md: snapDraft.intro_md, preferences_md: snapDraft.preferences_md, readonly_notes: m[role.role_id]?.readonly_notes },
        }));
        setDrafts((m) => {
          const n = { ...m };
          if (wasNew) {
            const curNew = n[NEW];
            delete n[NEW];
            if (curNew && !sameDraft(curNew, snapDraft)) {
              n[role.role_id] = { ...curNew, role_id: role.role_id };
            } else {
              delete n[role.role_id];
            }
          } else {
            if (!n[targetSel] || sameDraft(n[targetSel], snapDraft)) delete n[targetSel];
            if (role.role_id !== targetSel && (!n[role.role_id] || sameDraft(n[role.role_id], snapDraft))) {
              delete n[role.role_id];
            }
          }
          return n;
        });
        if (wasNew) {
          if (snapStaged && snapSourceNew) setSource(`role:${role.role_id}`, snapSourceNew);
          setStaged(null);
          if (selRef.current === NEW) setSelected(role.role_id);
        }
      }
      actions.toast(wasNew ? t('persona.createdRole', { name: role.display_name }) : t('persona.savedRole'));
    } catch (e) {
      const code = errorCode(e);
      actions.toast(code === 'BAD_REQUEST' ? t('persona.saveBadRequest') : code === 'ENGINE_OFFLINE' ? t('common.engineOfflineUnsaved') : t('common.saveFailedRetry'), 'error');
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  }

  async function doDelete() {
    const targetSummary = summary;
    if (!targetSummary || targetSummary.builtin || deletingRef.current || savingRef.current || uploadingRef.current) return;
    deletingRef.current = true;
    setDeleting(true);
    try {
      await kesoku.rpc('persona.delete', { role_id: targetSummary.role_id });
      actions.setPersonas([], [targetSummary.role_id]);
      if (mountedRef.current) {
        setConfirmDelete(false);
        if (selRef.current === targetSummary.role_id) setSelected(null);
      }
      actions.toast(t('persona.deletedRole', { name: targetSummary.display_name }));
    } catch (e) {
      actions.toast(errorCode(e) === 'PERSONA_BUILTIN' ? t('persona.builtinCannotDelete') : t('common.deleteFailedRetry'), 'error');
    } finally {
      deletingRef.current = false;
      if (mountedRef.current) setDeleting(false);
    }
  }

  async function uploadAvatar(file: File) {
    setCropFile(null);
    if (!draft || uploadingRef.current || savingRef.current || deletingRef.current) return;
    const targetSel = sel;
    const wasNew = isNew;
    const snapDetail = detail;
    uploadingRef.current = true;
    setUploading(true);
    try {
      const up = await kesoku.upload(file, 'avatar_source');
      if (wasNew) {
        if (mountedRef.current && selRef.current === NEW) {
          const preview = makePreviewUrl(file);
          setStaged({ object: up.object, preview });
          setSource(NEW, { object: up.object, preview, at: Date.now() });
        }
        return;
      }
      if (!snapDetail || !targetSel) return;
      // Commit the avatar against the saved persona (unsaved field edits stay in the draft).
      const res = await kesoku.rpc<EngineToClientPayload<'persona.upsert.result'>>('persona.upsert', {
        role_id: targetSel,
        display_name: snapDetail.display_name,
        tagline: snapDetail.tagline ?? '',
        intro_md: snapDetail.intro_md ?? '',
        preferences_md: snapDetail.preferences_md ?? '',
        voice_preset: snapDetail.voice_preset ?? null,
        avatar_object: up.object,
      });
      actions.setPersonas([res.role]);
      if (mountedRef.current) setSource(`role:${targetSel}`, { object: up.object, preview: makePreviewUrl(file), at: Date.now() });
      actions.toast(t('persona.avatarUpdated'));
    } catch {
      actions.toast(t('persona.avatarUploadFailed'), 'error');
    } finally {
      uploadingRef.current = false;
      if (mountedRef.current) setUploading(false);
    }
  }

  const name = draft?.display_name || summary?.display_name || '';
  const introBytes = draft ? utf8Bytes(draft.intro_md) : 0;
  const prefsBytes = draft ? utf8Bytes(draft.preferences_md) : 0;
  const voiceRoleId = (isNew ? draft?.role_id : sel) || '';
  const voiceOptions = voicePresetOptions(
    draft ? { role_id: voiceRoleId, display_name: draft.display_name, voice_preset: draft.voice_preset } : null,
    voicePresets,
  );
  const previewPreset = draft?.voice_preset || voiceRoleId || 'default';
  const genKey = sel ? `role:${sel}` : '';

  return (
    <div className="ps-panel">
      <div className="ps-body">
        <div className="ps-strip" role="group" aria-label={t('persona.rolesGroupAria')}>
          {roles.map((r) => (
            <RoleChip key={r.role_id} role={r} active={sel === r.role_id} current={r.role_id === currentRole} onClick={() => select(r.role_id)} />
          ))}
          <button type="button" className={'ps-chip ps-chip-add' + (isNew ? ' is-on' : '')} aria-pressed={isNew} onClick={() => select(NEW)}>
            <UiIcon name="plus" size={16} />
            {t('persona.newRole')}
          </button>
        </div>

        {!sel && <Skeleton lines={4} />}
        {sel && !draft && !loadErr[sel] && (
          <div className="ps-card">
            <Skeleton lines={5} />
          </div>
        )}
        {sel && !draft && loadErr[sel] && (
          <div className="ps-card ps-row">
            <span>{t('persona.loadRoleFailed')}</span>
            <button type="button" className="ps-link" onClick={() => setLoadErr((m) => ({ ...m, [sel]: false }))}>
              {t('common.retry')}
            </button>
          </div>
        )}

        {draft && (
          <>
            <section className="ps-card ps-avatar-card">
              <BigAvatar role={summary} staged={isNew ? staged?.preview ?? null : null} name={name} />
              <div className="ps-avatar-main">
                <div className="ps-row">
                  <span className="ps-title">{isNew ? t('persona.newRoleAvatar') : t('persona.roleAvatar')}</span>
                  {summary?.builtin && <Pill size="sm" tone="primary">{t('persona.builtinBadge')}</Pill>}
                  {summary?.avatar_ai && <Pill size="sm" tone="accent">
                      <UiIcon name="spark" size={13} /> {t('persona.aiBadge')}
                    </Pill>}
                  {summary && !summary.builtin && (
                    <button type="button" className="ps-link ps-danger" onClick={() => setConfirmDelete(true)} disabled={confirmDelete || saving || deleting || uploading}>
                      {t('persona.deleteRole')}
                    </button>
                  )}
                </div>
                <div className="ps-row ps-actions">
                  <button
                    type="button"
                    className="ps-btn-sm ps-btn-sm-pri"
                    disabled={isNew || saving || deleting || uploading}
                    title={isNew ? t('persona.saveBeforeGen') : undefined}
                    onClick={() => setGenOpen(true)}
                  >
                    <UiIcon name="spark" size={16} />
                    {t('persona.aiGenAvatar')}
                  </button>
                  <PickImageButton className="ps-btn-sm" onPick={setCropFile} disabled={uploading || saving || deleting} label={t('persona.uploadRoleAvatarAria')}>
                    {uploading ? t('common.uploading') : t('persona.uploadImage')}
                  </PickImageButton>
                </div>
                {isNew && <span className="ps-sub">{staged ? t('persona.avatarSavesWithRole') : t('persona.saveBeforeAiGen')}</span>}
              </div>
            </section>

            {confirmDelete && summary && (
              <div className="ps-confirm" role="alertdialog" aria-label={t('persona.confirmDeleteRoleAria')}>
                <span>
                  {t('persona.confirmDeleteRoleBody', { name: summary.display_name })}
                </span>
                <div className="ps-row">
                  <button type="button" className="ps-btn-sm" disabled={deleting} onClick={() => setConfirmDelete(false)}>
                    {t('common.cancel')}
                  </button>
                  <button
                    type="button"
                    className="ps-btn-sm ps-btn-sm-danger"
                    data-testid="persona-role-delete-confirm-btn"
                    disabled={deleting || saving || uploading}
                    aria-busy={deleting || undefined}
                    onClick={() => void doDelete()}
                  >
                    {deleting ? t('common.deleting') : t('persona.confirmDeleteBtn')}
                  </button>
                </div>
              </div>
            )}

            <section className="ps-card">
              {isNew && (
                <label className="ps-field">
                  <span className="ps-label">
                    <span>{t('persona.roleIdLabel')}</span>
                  </span>
                  <input
                    className={'ps-input ps-mono' + (errors.role_id ? ' is-err' : '')}
                    value={draft.role_id}
                    placeholder={t('persona.roleIdPlaceholder')}
                    aria-invalid={!!errors.role_id}
                    aria-describedby="ps-err-role"
                    onChange={(e) => patch({ role_id: e.target.value.trim() })}
                  />
                  <FieldError id="ps-err-role" text={errors.role_id} />
                </label>
              )}
              <label className="ps-field">
                <span className="ps-label">
                  <span>{t('persona.roleNameLabel')}</span>
                  <Counter n={draft.display_name.length} max={displayNameMax} />
                </span>
                <input
                  className={'ps-input ps-input-lg' + (errors.display_name ? ' is-err' : '')}
                  value={draft.display_name}
                  placeholder={t('persona.roleNamePlaceholder')}
                  aria-label={t('persona.roleNameLabel')}
                  aria-invalid={!!errors.display_name}
                  aria-describedby="ps-err-name"
                  onChange={(e) => patch({ display_name: e.target.value })}
                />
                <FieldError id="ps-err-name" text={errors.display_name} />
              </label>
              <label className="ps-field">
                <span className="ps-label">
                  <span>{t('persona.taglineLabel')}</span>
                  <Counter n={draft.tagline.length} max={taglineMax} warnAt={TAGLINE_HINT} />
                </span>
                <input
                  className={'ps-input' + (errors.tagline ? ' is-err' : '')}
                  value={draft.tagline}
                  placeholder={t('persona.taglinePlaceholder')}
                  aria-label={t('persona.taglineLabel')}
                  aria-invalid={!!errors.tagline}
                  aria-describedby="ps-err-tag"
                  onChange={(e) => patch({ tagline: e.target.value })}
                />
                <FieldError id="ps-err-tag" text={errors.tagline ?? (draft.tagline.length > TAGLINE_HINT ? t('persona.taglineWarn', { max: TAGLINE_HINT }) : undefined)} />
              </label>
            </section>

            <section className="ps-card">
              <MarkdownEditable
                label={t('persona.introLabel')}
                ariaLabel={t('persona.introLabel')}
                value={draft.intro_md}
                onChange={(v) => patch({ intro_md: v })}
                rows={7}
                invalid={!!errors.intro_md}
                resetKey={sel ?? ''}
                defaultEditing={isNew}
                placeholder={t('persona.introPlaceholder')}
                actions={
                  <>
                    <span className={'ps-count' + (errors.intro_md ? ' is-err' : '')}>{fmtBytes(introBytes)}</span>
                    <button type="button" className="ps-btn-sm ps-btn-icon" aria-expanded={tplOpen} aria-label={t('persona.template')} onClick={() => setTplOpen((v) => !v)}>
                      {t('persona.template')} <UiIcon name="chevron-down" size={14} />
                    </button>
                  </>
                }
              />
              {tplOpen && (
                <div className="ps-tpl" role="menu" aria-label={t('persona.template')}>
                  {INTRO_TEMPLATES.map((tpl) => (
                    <button
                      key={tpl.id}
                      type="button"
                      role="menuitem"
                      className={'ps-pill-btn' + (tplPending === tpl.id ? ' is-on' : '')}
                      onClick={() => (draft.intro_md.trim() ? setTplPending(tpl.id) : applyTemplate(tpl.id))}
                    >
                      {tpl.label}
                    </button>
                  ))}
                  {tplPending && (
                    <div className="ps-tpl-confirm">
                      <span>{t('persona.replaceConfirm')}</span>
                      <button type="button" className="ps-btn-sm ps-btn-sm-pri" onClick={() => applyTemplate(tplPending)}>
                        {t('common.replace')}
                      </button>
                      <button type="button" className="ps-btn-sm" onClick={() => setTplPending(null)}>
                        {t('common.cancel')}
                      </button>
                    </div>
                  )}
                </div>
              )}
              <FieldError id="ps-err-intro" text={errors.intro_md} />
            </section>

            <section className="ps-card">
              <MarkdownEditable
                label={t('persona.prefsLabel')}
                ariaLabel={t('persona.prefsLabel')}
                value={draft.preferences_md}
                onChange={(v) => patch({ preferences_md: v })}
                rows={5}
                invalid={!!errors.preferences_md}
                resetKey={sel ?? ''}
                defaultEditing={isNew}
                placeholder={t('persona.prefsPlaceholder')}
                actions={<span className={'ps-count' + (errors.preferences_md ? ' is-err' : '')}>{fmtBytes(prefsBytes)}</span>}
              />
              <FieldError id="ps-err-prefs" text={errors.preferences_md} />
            </section>

            <section className="ps-card">
              <div className="ps-label">
                <span>{t('persona.voiceBinding')}</span>
              </div>
              <div className="ps-voice-row">
                <UiIcon name="mic" size={20} className="ps-voice-ico" />
                <span className="ps-select-wrap">
                  <select
                    className="ps-select"
                    aria-label={t('persona.voiceAria')}
                    value={draft.voice_preset ?? ''}
                    onChange={(e) => patch({ voice_preset: e.target.value || null })}
                  >
                    <option value="">{t('persona.followDefaultVoice')}</option>
                    {voiceOptions.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.label}
                      </option>
                    ))}
                  </select>
                  <UiIcon name="chevron-down" size={16} className="ps-select-caret" />
                </span>
                <VoicePill
                  key={`${voiceRoleId}:${previewPreset}`}
                  preloadKey={`${voiceRoleId}:${previewPreset}`}
                  label={t('voice.previewTap')}
                  className="ps-voice-pill"
                  resolveUrl={async () => {
                    try {
                      const r = await kesoku.rpc<EngineToClientPayload<'media.ready'>>(
                        'voice.preview',
                        { role_id: voiceRoleId || undefined, voice_preset: previewPreset, text: VOICE_PREVIEW_TEXT },
                        { timeoutMs: 60_000 },
                      );
                      if (!r?.url) actions.toast(tGlobal('voice.previewFailed'), 'error');
                      return r?.url || null;
                    } catch {
                      actions.toast(tGlobal('voice.previewFailed'), 'error');
                      return null;
                    }
                  }}
                />
              </div>
            </section>
          </>
        )}
      </div>

      {draft && (
        <div className="ps-dock">
          <button type="button" className="ps-btn ps-btn-sec" disabled={!dirty || saving || deleting || uploading} onClick={reset}>
            {t('persona.resetChanges')}
          </button>
          <button
            type="button"
            className="ps-btn ps-btn-pri"
            data-testid="persona-role-save-btn"
            disabled={hasErrors || saving || deleting || uploading || (!dirty && !isNew)}
            aria-busy={saving || undefined}
            onClick={() => void save()}
          >
            {saving ? t('common.saving') : (
              <>
                <UiIcon name="check" size={18} />
                {isNew ? t('persona.createRoleBtn') : t('persona.saveRoleBtn')}
              </>
            )}
          </button>
        </div>
      )}

      {cropFile && <CropSheet file={cropFile} onCancel={() => setCropFile(null)} onConfirm={(f) => void uploadAvatar(f)} />}
      {genOpen && summary && (
        <AvatarSheet
          target={{ type: 'role', id: summary.role_id, name: summary.display_name }}
          source={sources[genKey] ?? null}
          onSource={(s) => setSource(genKey, s)}
          existingAvatarUrl={existingSourceUrl || existingAvatarUrl}
          hasExistingSource={hasExistingSource}
          onClose={() => setGenOpen(false)}
          onApplied={(rev) => actions.setPersonas([{ ...summary, avatar_ai: true, avatar_rev: rev ?? summary.avatar_rev + 1 }])}
        />
      )}
    </div>
  );
}
