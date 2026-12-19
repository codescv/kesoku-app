import { useState } from 'react';
import { MODEL_CATALOG, THINKING_LEVELS, type LlmOverride, type ModelCatalogEntry, type ModeId, type ThinkingLevel } from '@kesoku/protocol';
import { Avatar, Capsule, Sheet, UiIcon, modeMeta, t, useLocale, useT } from '@kesoku/ui';
import { kesoku } from '../lib/client';
import { kvSet } from '../lib/db';
import { findCatalogEntry, resolveDefaultRole, resolveModelCatalog, resolveThinkingLevels } from '../lib/engineConfig';
import { actions, DEFAULT_SETTINGS, useStore } from '../lib/store';
import { useAvatarUrl } from '../features/persona/avatar';
import { fallbackRoleId, roleAvatarRef, roleFallbackName, sortRoles } from '../features/persona/model';
import { countVisibleActiveRules } from '../features/rules/rulesModel';
import { selectHasActiveWorkout, useWorkoutStore } from '../features/workout/store';

const MODEL_SHORT_LABEL: Record<string, string> = {
  'gemini-4-neon': 'Neon',
  'gemini-4-hydrogen': 'Hydrogen',
  'gemini-helium': 'Helium',
  'gemini-3.5-flash-lite': 'Lite',
  'gemini-4-carbon': 'Carbon',
  'claude-sonnet-5-5': 'Sonnet',
  'claude-opus-5-5': 'Opus',
};

export function thinkingLevelLabel(level: ThinkingLevel): string {
  return t(`thinking.${level}`);
}

export function thinkingLevelShortLabel(level: ThinkingLevel): string {
  return t(`thinking.short.${level}`);
}

export function modelLabel(o: LlmOverride | null | undefined, catalog?: readonly ModelCatalogEntry[]): string {
  const m = findCatalogEntry(o?.model_name, catalog);
  const name = m?.label ?? (o?.model_name || 'Neon');
  if (o && !o.thinking_level) return name;
  return `${name} · ${thinkingLevelLabel((o?.thinking_level ?? 'low') as ThinkingLevel)}`;
}

export function modelShortLabel(o: LlmOverride | null | undefined, catalog?: readonly ModelCatalogEntry[]): string {
  const m = findCatalogEntry(o?.model_name, catalog);
  const shortModel = m?.short_label ?? (o?.model_name && MODEL_SHORT_LABEL[o.model_name]) ?? m?.label ?? (o?.model_name || 'Neon');
  if (o && !o.thinking_level) return shortModel;
  const shortLevel = thinkingLevelShortLabel((o?.thinking_level ?? 'low') as ThinkingLevel);
  return `${shortModel} · ${shortLevel}`;
}

export function ModelCapsule({ sessionId, modeId }: { sessionId: string | null; modeId?: ModeId }) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const override = useStore((s) => (sessionId ? s.llmOverride[sessionId] : null));
  const sessionMode = useStore((s) => (sessionId ? s.sessions[sessionId]?.mode_id : undefined));
  const pending = useStore((s) => s.ui.pendingMode);
  const draftModel = useStore((s) => s.ui.draftModel);
  const engineDefault = useStore((s) => s.engineDefaultModel);
  const modeDefaultLlms = useStore((s) => s.modeDefaultLlms);
  const engineConfig = useStore((s) => s.engineConfig);
  const catalog = resolveModelCatalog(engineConfig);
  const effectiveMode = (pending && pending.sessionId === sessionId ? pending.modeId : (modeId ?? sessionMode ?? 'chat')) as ModeId;
  const modeDefault = effectiveMode ? modeDefaultLlms[effectiveMode] : undefined;
  const cur = sessionId
    ? (override ?? modeDefault ?? engineDefault ?? DEFAULT_SETTINGS.defaultModel)
    : (draftModel ?? modeDefault ?? engineDefault ?? DEFAULT_SETTINGS.defaultModel);
  const hasExplicitOverride = sessionId ? Boolean(override) : Boolean(draftModel);
  return (
    <>
      <Capsule className="k-model-capsule" onClick={() => setOpen(true)} label={tr('topbar.modelCapsuleAria')}>
        <span className="k-model-label">
          <UiIcon name="spark" size={15} />
          <span className="k-model-text-full">{modelLabel(cur, catalog)}</span>
          <span className="k-model-text-short" aria-hidden="true">
            {modelShortLabel(cur, catalog)}
          </span>
        </span>
      </Capsule>
      <Sheet open={open} onClose={() => setOpen(false)} title={tr('topbar.modelSheetTitle')}>
        <div className="k-model-grid" role="grid">
          <div className="k-model-grid-head" role="row">
            <span />
            {THINKING_LEVELS.map((l) => (
              <span key={l} role="columnheader">
                {thinkingLevelLabel(l)}
              </span>
            ))}
          </div>
          {catalog.map((m) => {
            const supported = resolveThinkingLevels(m);
            return (
              <div key={m.model_name} className="k-model-grid-row" role="row">
                <span className="k-model-name" role="rowheader">
                  <b>{m.label}</b>
                  <small>{m.model_name}</small>
                </span>
                {THINKING_LEVELS.map((l) => {
                  const allowed = supported.includes(l);
                  const on = cur?.model_name === m.model_name && (cur?.thinking_level ?? 'low') === l;
                  return (
                    <button
                      key={l}
                      type="button"
                      role="gridcell"
                      disabled={!allowed}
                      aria-disabled={!allowed || undefined}
                      aria-pressed={on}
                      className={'k-model-cell' + (on ? ' is-on' : '') + (!allowed ? ' is-disabled' : '')}
                      onClick={() => {
                        if (!allowed) return;
                        void kesoku.setModel(sessionId, { llm: m.llm, model_name: m.model_name, thinking_level: l, stream: true });
                        setOpen(false);
                        actions.toast(tr('topbar.nextMessageModel', { model: m.label, level: thinkingLevelLabel(l) }));
                      }}
                    >
                      {on ? <UiIcon name="check" size={18} /> : !allowed ? '—' : null}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
        {hasExplicitOverride && (
          <div className="k-model-sheet-foot">
            <button
              type="button"
              className="k-btn k-btn-ghost k-btn-sm k-btn-block"
              data-testid="model-follow-default-btn"
              onClick={async () => {
                setOpen(false);
                const ok = await kesoku.setModel(sessionId, null);
                actions.toast(ok ? tr('settings.followSessionDefault') : tr('settings.modelSaveFailed'), ok ? 'info' : 'error');
              }}
            >
              {tr('settings.followSessionDefault')}
            </button>
          </div>
        )}
      </Sheet>
    </>
  );
}

function RoleOptionAvatar({ role }: { role: { role_id: string; display_name: string; avatar_ref?: string | null; avatar_rev?: number; avatar_ai?: boolean } }) {
  const src = useAvatarUrl(roleAvatarRef(role), role.avatar_rev);
  return <Avatar src={src} name={role.display_name} size={36} ai={role.avatar_ai} />;
}

export function RoleModeCapsule({ sessionId, modeId, nestedTitle }: { sessionId: string | null; modeId: ModeId; nestedTitle?: string }) {
  const locale = useLocale();
  const tr = useT();
  const [open, setOpen] = useState(false);
  const personas = useStore((s) => s.personas);
  const session = useStore((s) => (sessionId ? s.sessions[sessionId] : undefined));
  const pending = useStore((s) => s.ui.pendingMode);
  const effectiveMode = (pending && pending.sessionId === sessionId ? pending.modeId : modeId) as ModeId;
  const draftRole = useStore((s) => s.ui.draftRole);
  const roleFilter = useStore((s) => s.ui.roleFilter);
  const engineConfig = useStore((s) => s.engineConfig);
  const defaultRole = resolveDefaultRole(engineConfig);
  const stateFiles = useStore((s) => (sessionId ? s.stateFiles[sessionId] : undefined));
  const activeRuleCount = sessionId ? countVisibleActiveRules(stateFiles, effectiveMode) : 0;
  // New Session (no session yet): the role the user picked here / on the Launchpad starts the next session.
  const role = session?.role ?? draftRole ?? roleFilter ?? fallbackRoleId(personas, defaultRole);
  const persona = personas.find((p) => p.role_id === role);
  const avatarSrc = useAvatarUrl(persona ? roleAvatarRef(persona) : null, persona?.avatar_rev);
  const name = persona?.display_name ?? roleFallbackName(role);
  const meta = modeMeta(effectiveMode, locale);
  // Roles come from the engine (persona list); before it arrives show only the active role, generically named.
  const roles = personas.length ? sortRoles(personas, defaultRole) : [{ role_id: role, display_name: name, tagline: '', builtin: true, avatar_rev: 0 }];
  const isDefaultChat = effectiveMode === 'chat' && !sessionId;
  const closeSheet = () => setOpen(false);
  return (
    <>
      <Capsule className="k-role-capsule" onClick={() => setOpen(true)} label={tr('topbar.roleModeAria')}>
        <Avatar src={avatarSrc} name={name} size={30} ai={persona?.avatar_ai} />
        <span className="k-role-label">
          <span className="k-role-name">{name.split(' ')[0]}</span>
          <span className={'k-role-sep' + (isDefaultChat ? ' is-default-chat' : '')}> · </span>
          <span className={'k-role-mode' + (isDefaultChat ? ' is-default-chat' : '')} style={{ color: meta.color }}>
            {nestedTitle ?? meta.title}
          </span>
        </span>
      </Capsule>
      <Sheet open={open} onClose={closeSheet} title={tr('topbar.roleModeTitle')}>
        <section className="k-rm-section">
          <h3>{sessionId ? tr('topbar.switchRole') : tr('topbar.chooseRole')}</h3>
          <div className="k-rm-roles">
            {roles.map((r) => (
              <button
                key={r.role_id}
                type="button"
                className={'k-rm-role' + (r.role_id === role ? ' is-on' : '')}
                aria-pressed={r.role_id === role}
                data-testid={`topbar-role-${r.role_id}`}
                onClick={() => {
                  actions.setUi({ draftRole: r.role_id });
                  if (sessionId) void kesoku.setRole(sessionId, r.role_id).catch(() => actions.toast(tr('topbar.switchRoleFailed'), 'error'));
                  else actions.toast(tr('topbar.selectedRole', { name: r.display_name }));
                  closeSheet();
                }}
              >
                <RoleOptionAvatar role={r} />
                <span>
                  <b>{r.display_name}</b>
                  {r.tagline && <small>{r.tagline}</small>}
                </span>
                {r.role_id === role && <span className="k-pill k-pill-primary k-pill-sm">{tr('common.current')}</span>}
              </button>
            ))}
          </div>
          {sessionId && (
            <button
              type="button"
              className="k-link-row k-link-row-rules"
              data-testid="capsule-rules-btn"
              onClick={() => {
                closeSheet();
                actions.setUi({ houseRulesModal: { sessionId } });
              }}
            >
              <span>
                <UiIcon name="scroll" size={18} /> {tr('rules.title')}
                {activeRuleCount > 0 && (
                  <span className="k-pill k-pill-primary k-pill-sm" data-testid="capsule-rules-count">
                    {activeRuleCount > 99 ? '99+' : activeRuleCount}
                  </span>
                )}
              </span>
              <UiIcon name="chevron-right" size={18} />
            </button>
          )}
        </section>
      </Sheet>
    </>
  );
}

export function TopBar({ sessionId, modeId, nestedTitle, onMenu, showMenu }: { sessionId: string | null; modeId: ModeId; nestedTitle?: string; onMenu: () => void; showMenu: boolean }) {
  const tr = useT();
  const screen = useStore((s) => s.ui.screen);
  const hasActiveWorkout = useWorkoutStore(selectHasActiveWorkout);
  return (
    <header className="k-topbar" style={{ ['--mode' as string]: modeMeta(modeId).color }}>
      {showMenu ? (
        <button type="button" className="k-icon-btn" aria-label={tr('topbar.openDrawerAria')} onClick={onMenu}>
          <UiIcon name="menu" size={22} />
        </button>
      ) : (
        <span className="k-topbar-spacer" />
      )}
      <div className="k-topbar-center">
        <RoleModeCapsule sessionId={sessionId} modeId={modeId} nestedTitle={nestedTitle} />
      </div>
      {hasActiveWorkout && screen === 'chat' && (
        <button
          type="button"
          className="k-icon-btn k-topbar-workout-btn"
          data-testid="topbar-workout-btn"
          aria-label={tr('topbar.activeWorkoutAria')}
          onClick={() => {
            actions.setUi({ screen: 'workout', toolReturnScreen: 'chat', drawerOpen: false });
            void kvSet('last_screen', 'workout').catch(() => {});
          }}
        >
          <UiIcon name="dumbbell" size={20} />
          <span className="k-topbar-workout-dot" aria-hidden />
        </button>
      )}
      <ModelCapsule sessionId={sessionId} modeId={modeId} />
    </header>
  );
}
