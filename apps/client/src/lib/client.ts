import {
  SEQ_EVENT_TYPES,
  newId,
  type ClientToEnginePayload,
  type ClientToEngineType,
  type EngineToClientPayload,
  type Envelope,
  type LlmOverride,
  type MemoryPolicy,
  type ModeId,
  type ProposalOp,
  type RegisteredCharacter,
} from '@kesoku/protocol';
import { getUiLocale, t } from '@kesoku/ui';
import { getPlatform } from '../native/platform';
import { getDeviceToken, wsUrl } from './auth';
import { resolveDefaultRole } from './engineConfig';
import { getHostBridge, isSameOriginUrl, rewriteHostMediaUrl } from './hostBridge';
import { allCursors, db, kvSet, purgeSessionFromDb, reconcileSessionsInDb, saveMessages, setCursor } from './db';
import {
  buildAuthoritativeMediaAliases,
  buildMediaAliases,
  clearMediaCache,
  fetchAndCacheImage,
  getCachedImageUrl,
  invalidateCachedImage,
  isImageMedia,
  isLiveCachedBlobUrl,
  onMediaCacheClear,
  onMediaCacheRevoke,
  pruneStaleRefRevs,
  sanitizeMediaRev,
} from './mediaCache';
import { clearLexicalCache } from './lexicalCache';
import { createFrameBatcher } from '../features/stream/previewBuffer';
import { KesokuSocket, RpcError, type SocketStatus } from './ws';
import { actions, getState, useStore } from './store';
import type { ChatItem } from './types';
import type { MediaRef, PartyUpdatePatch, ResolveMediaOptions, RosterUpdatePatch, ShopActionRequest } from '../features/cards/types';
import { translatorStartPrefs } from './translatorPrefs';
import { clampChoiceForWire, formatChoiceText, formatPickedMessage, type PickChoiceInput } from './pick';
import { fallbackRoleId } from '../features/persona/model';
import { workoutSync } from '../features/workout/sync';

const SEQ_TYPES = new Set<string>(SEQ_EVENT_TYPES);
export const APP_VERSION = '0.1.107';

type Payload = Record<string, unknown>;

/** Session ids with a known cursor get strict gap detection. */
const tracked = new Set<string>();
const resyncing = new Set<string>();
const gapBuffer = new Map<string, Envelope[]>();
const inFlightProposals = new Map<string, Promise<void>>();
const inFlightShopMutations = new Map<string, Promise<EngineToClientPayload<'shop.action.result'>>>();
const inFlightRulesMutations = new Map<string, Promise<EngineToClientPayload<'rules.update.result'>>>();
let llmDefaultsSeq = 0;
let llmDefaultsInFlight: Promise<unknown> | null = null;
let socket: KesokuSocket | null = null;
const persistTimers = new Map<string, ReturnType<typeof setTimeout>>();

const streamBatcher = createFrameBatcher<{ sid: string; type: 'stream.delta' | 'stream.clear'; payload: Payload }>((frames) => {
  const need = actions.applyStreamBatch(frames);
  for (const sid of need) requestResync(sid);
});

// Strip revoked `blob:` URLs from the Zustand media table whenever the persistent image cache clears or evicts/revokes a blob URL.
onMediaCacheClear(() => {
  resetMediaFlightState();
  const cur = getState().media;
  let changed = false;
  const next: typeof cur = {};
  for (const [k, entry] of Object.entries(cur)) {
    if (entry?.url?.startsWith('blob:')) {
      changed = true;
      next[k] = { ...entry, url: undefined };
    } else {
      next[k] = entry;
    }
  }
  if (changed) useStore.setState({ media: next });
});

onMediaCacheRevoke((revokedUrl) => {
  const cur = getState().media;
  let changed = false;
  const next: typeof cur = {};
  for (const [k, entry] of Object.entries(cur)) {
    if (entry?.url === revokedUrl) {
      changed = true;
      next[k] = { ...entry, url: undefined };
    } else {
      next[k] = entry;
    }
  }
  if (changed) useStore.setState({ media: next });
});

function schedulePersist(sid: string) {
  const t = persistTimers.get(sid);
  if (t) clearTimeout(t);
  persistTimers.set(
    sid,
    setTimeout(() => {
      persistTimers.delete(sid);
      const s = getState();
      const items = s.items[sid];
      if (items) void saveMessages(sid, items).catch(() => {});
      const seq = s.lastSeq[sid];
      if (seq !== undefined) void setCursor(sid, seq).catch(() => {});
      const sess = s.sessions[sid];
      if (sess) void db.sessions.put({ session_id: sid, data: sess, updated_at: sess.updated_at }).catch(() => {});
    }, 400),
  );
}

function requestResync(sid: string) {
  if (resyncing.has(sid) || !socket) return;
  resyncing.add(sid);
  const last = getState().lastSeq[sid] ?? 0;
  socket.send('sync.resume', { sessions: [{ session_id: sid, last_seq: last }] });
}

function flushGapBuffer(sid: string) {
  const buf = gapBuffer.get(sid);
  if (!buf?.length) return;
  gapBuffer.delete(sid);
  buf.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  for (const env of buf) handleSeqEvent(env);
}

function handleSeqEvent(env: Envelope) {
  const sid = env.session_id!;
  const seq = env.seq!;
  const last = getState().lastSeq[sid];
  if (tracked.has(sid) && last !== undefined) {
    if (seq <= last) return; // duplicate (idempotent)
    if (seq > last + 1 && !env.device_id) {
      // Gap: hold and resume.
      const buf = gapBuffer.get(sid) ?? [];
      if (!buf.some((e) => e.id === env.id)) buf.push(env);
      gapBuffer.set(sid, buf);
      requestResync(sid);
      return;
    }
    if (seq > last + 1 && env.device_id) {
      // Replay frames arrive in order for us; accept.
    }
  }
  actions.applySessionEvent(sid, env.type, env.payload, seq);
  schedulePersist(sid);
}

function onEnvelope(env: Envelope) {
  const p = env.payload;
  if (env.session_id && env.seq !== undefined && SEQ_TYPES.has(env.type)) {
    handleSeqEvent(env);
    return;
  }
  switch (env.type) {
    case 'stream.delta':
    case 'stream.clear':
      if (env.session_id) streamBatcher.push({ sid: env.session_id, type: env.type, payload: p });
      return;
    case 'sync.done': {
      const d = p as EngineToClientPayload<'sync.done'>;
      actions.applySyncDone(d);
      tracked.add(d.session_id);
      schedulePersist(d.session_id);
      if (d.has_more && d.replayed_through_seq < d.head_seq) {
        socket?.send('sync.resume', { sessions: [{ session_id: d.session_id, last_seq: d.replayed_through_seq }] });
      } else {
        resyncing.delete(d.session_id);
        flushGapBuffer(d.session_id);
      }
      return;
    }
    case 'sync.reset': {
      const r = p as EngineToClientPayload<'sync.reset'>;
      resyncing.delete(r.session_id);
      gapBuffer.delete(r.session_id);
      void kesoku.openSession(r.session_id, { force: true });
      return;
    }
    case 'session.updated':
      // Non-seq'd variant (should not happen, but be lenient).
      if (env.session_id) actions.applySessionEvent(env.session_id, env.type, p);
      return;
    case 'session.deleted': {
      const sid = (p as { session_id?: string })?.session_id ?? env.session_id;
      if (sid) {
        const wasCurrent = getState().currentSessionId === sid;
        actions.removeSession(sid);
        if (wasCurrent) actions.setUi({ launchpad: true });
        void purgeSessionFromDb(sid).catch(() => {});
      }
      return;
    }
    case 'memory.policy.updated': {
      const u = p as EngineToClientPayload<'memory.policy.updated'>;
      actions.setPolicies({ policies: u.policies, updated_at: u.updated_at });
      return;
    }
    case 'llm.defaults.updated': {
      const u = p as EngineToClientPayload<'llm.defaults.updated'>;
      actions.setEngineModelDefaults(u.default_llm, u.mode_default_llms, {
        lexicalModel: u.lexical_model,
        configDefaultModel: u.config_default_llm,
        configLexicalModel: u.config_lexical_model,
        configModeDefaultLlms: u.config_mode_default_llms,
      });
      return;
    }
    case 'persona.updated': {
      const u = p as EngineToClientPayload<'persona.updated'>;
      actions.setPersonas(u.roles, u.deleted ?? []);
      return;
    }
    case 'user_profile.updated':
      actions.setProfile(p as EngineToClientPayload<'user_profile.updated'>);
      return;
    case 'media.ready':
    case 'media.failed':
    case 'media.pending':
      // Non-seq'd (e.g. avatar candidates, hydrate replies, voice previews).
      actions.applySessionEvent(env.session_id ?? '_', env.type, p);
      return;
    case 'engine.status': {
      const e = p as EngineToClientPayload<'engine.status'>;
      actions.setConn({ engineOnline: e.online, engineSince: e.since, latencyMs: e.latency_ms ?? getState().conn.latencyMs });
      if (e.online) void workoutSync.onEngineOnline();
      return;
    }
    case 'error': {
      if (!env.reply_to) {
        const e = p as { code?: string; message?: string };
        if (e.code === 'ENGINE_OFFLINE') actions.toast(t('client.engineOfflineRetry'), 'error');
        else actions.toast(e.message || e.code || t('client.errorFallback'), 'error');
      }
      return;
    }
  }
}

function onStatus(status: SocketStatus, info?: { retryInMs?: number; deviceId?: string; engineOnline?: boolean; latencyMs?: number }) {
  const patch: Parameters<typeof actions.setConn>[0] = { status };
  if (info?.retryInMs !== undefined) patch.retryInMs = info.retryInMs;
  if (info?.deviceId) patch.deviceId = info.deviceId;
  if (info?.engineOnline !== undefined) patch.engineOnline = info.engineOnline;
  if (info?.latencyMs !== undefined) patch.latencyMs = info.latencyMs;
  actions.setConn(patch);
  if (status === 'unauthorized') {
    // Rejected / revoked / forbidden session (e.g. an older Web pairing session once Google Sign-In is
    // required): drop the local marker so the next boot shows the sign-in screen instead of retrying.
    useStore.setState({ auth: 'needed', authKind: null, email: null });
    void db.kv.delete('auth').catch(() => {});
    void Promise.resolve(getHostBridge()?.logout?.()).catch(() => {});
    clearLexicalCache();
    void clearMediaCache().catch(() => {});
  }
  if (status === 'online' && info?.deviceId) {
    useStore.setState({ auth: 'ok' });
    void afterConnect();
  }
}

async function afterConnect() {
  resyncing.clear();
  const s = getState();
  // Resume current + 10 most recent sessions.
  const cursors = await allCursors().catch(() => []);
  const known = new Map(cursors.map((c) => [c.session_id, c.last_seq]));
  for (const [sid, seq] of Object.entries(s.lastSeq)) known.set(sid, Math.max(seq, known.get(sid) ?? 0));
  const recent = Object.values(s.sessions)
    .sort((a, b) => b.updated_at - a.updated_at)
    .slice(0, 10)
    .map((x) => x.session_id);
  const ids = new Set<string>([...(s.currentSessionId ? [s.currentSessionId] : []), ...recent].filter((id) => known.has(id)));
  const sessions = [...ids].map((id) => ({ session_id: id, last_seq: known.get(id) ?? 0 }));
  for (const x of sessions) {
    tracked.add(x.session_id);
    resyncing.add(x.session_id);
    useStore.setState((st) => ({ lastSeq: { ...st.lastSeq, [x.session_id]: Math.max(st.lastSeq[x.session_id] ?? 0, x.last_seq) } }));
  }
  if (sessions.length) socket?.send('sync.resume', { sessions });
  // sync.resume only replays events: the restored (IndexedDB) current session has no state_files /
  // mode_prefs / llm_override yet, so fetch its snapshot or the TopBar falls back to 日常聊天.
  const cur = getState().currentSessionId;
  if (cur && !hasSessionState(cur)) void kesoku.openSession(cur, { force: true, keepUi: true }).catch(() => {});
  void kesoku.refreshAll();
  if (getState().conn.engineOnline) void workoutSync.onEngineOnline();
}

/** True when a session's state files (incl. `game/games.json` for non-chat modes) have been hydrated. */
function hasSessionState(sessionId: string): boolean {
  const st = getState();
  const sf = st.stateFiles[sessionId];
  const mode = st.sessions[sessionId]?.mode_id;
  return sf !== undefined && (!mode || mode === 'chat' || 'game/games.json' in sf);
}

/** Role used when a new session is created: explicit → user-picked draft → role filter → server default / first persona. */
function resolveDraftRole(explicit?: string | null): string {
  const st = getState();
  return explicit ?? st.ui.draftRole ?? st.ui.roleFilter ?? fallbackRoleId(st.personas, resolveDefaultRole(st.engineConfig));
}

export const kesoku = {
  async start(): Promise<void> {
    if (socket) return;
    const url = await wsUrl();
    socket = new KesokuSocket({
      url,
      getToken: getDeviceToken,
      client: { platform: getPlatform(), version: APP_VERSION, locale: getUiLocale() },
      onEnvelope,
      onStatus,
    });
    socket.start();
  },
  stop(): void {
    resetMediaFlightState();
    inFlightProposals.clear();
    inFlightShopMutations.clear();
    inFlightRulesMutations.clear();
    socket?.stop();
    socket = null;
  },
  suspend(): void {
    socket?.suspend();
  },
  resume(): void {
    socket?.resume();
  },
  get socket(): KesokuSocket | null {
    return socket;
  },
  get __test() {
    return __test;
  },

  async rpc<T = Payload>(
    type: ClientToEngineType,
    payload: Payload,
    opts: { session_id?: string; timeoutMs?: number; noQueue?: boolean; retryOnReconnect?: boolean } = {},
  ): Promise<T> {
    if (!socket) throw new RpcError('OFFLINE', t('client.notConnected'));
    const env = await socket.rpc(type, payload, opts);
    return env.payload as T;
  },

  async refreshAll(): Promise<void> {
    const results = await Promise.allSettled([
      kesoku.listSessions(),
      kesoku.rpc<EngineToClientPayload<'memory.policy.list.result'>>('memory.policy.list', {}),
      kesoku.rpc<EngineToClientPayload<'persona.list.result'>>('persona.list', {}),
      kesoku.rpc<EngineToClientPayload<'user_profile.get.result'>>('user_profile.get', {}),
      kesoku.rpc<EngineToClientPayload<'memory.proposal.list.result'>>('memory.proposal.list', { status: 'pending', limit: 50 }),
      kesoku.rpc<EngineToClientPayload<'mode.defaults.get.result'>>('mode.defaults.get', {}, { retryOnReconnect: true }),
    ]);
    const [, pol, per, prof, props, mdefs] = results;
    if (pol.status === 'fulfilled') actions.setPolicies(pol.value);
    if (per.status === 'fulfilled') actions.setPersonas(per.value.roles, [], true);
    if (prof.status === 'fulfilled') actions.setProfile(prof.value);
    if (props.status === 'fulfilled') actions.setProposals(props.value.proposals);
    if (mdefs.status === 'fulfilled' && mdefs.value) {
      if (mdefs.value.defaults) actions.setModeDefaults(mdefs.value.defaults, true);
      actions.setEngineModelDefaults(mdefs.value.default_llm, mdefs.value.mode_default_llms, {
        lexicalModel: mdefs.value.lexical_model,
        configDefaultModel: mdefs.value.config_default_llm,
        configLexicalModel: mdefs.value.config_lexical_model,
        configModeDefaultLlms: mdefs.value.config_mode_default_llms,
      });
      if (mdefs.value.engine_config) actions.setEngineConfig(mdefs.value.engine_config);
    }
  },

  async listSessions(): Promise<void> {
    const s = getState();
    const roleFilter = s.ui.roleFilter;
    const res = await kesoku.rpc<EngineToClientPayload<'session.list.result'>>(
      'session.list',
      {
        all_channels: s.settings.allChannels,
        role: roleFilter ?? undefined,
        limit: 50,
      },
      { retryOnReconnect: true },
    );
    actions.setSessions(res.sessions, true);
    const nextSessions = getState().sessions;
    void reconcileSessionsInDb(nextSessions, roleFilter).catch(() => {});
    const cur = getState().currentSessionId;
    if (cur && !roleFilter && !nextSessions[cur]) {
      useStore.setState({ currentSessionId: null });
      actions.setUi({ launchpad: true });
      void kvSet('last_session', null).catch(() => {});
    }
  },

  async search(q: string) {
    const s = getState();
    const res = await kesoku.rpc<EngineToClientPayload<'session.search.result'>>('session.search', {
      q,
      role: s.ui.roleFilter ?? undefined,
      all_channels: s.settings.allChannels,
      limit: 20,
    });
    useStore.setState({ searchHits: res.hits });
    return res.hits;
  },

  async openSession(sessionId: string, opts: { force?: boolean; keepUi?: boolean } = {}): Promise<void> {
    if (!opts.keepUi) {
      // An existing session carries its own role: drop any New Session draft pick.
      actions.setUi({ launchpad: false, screen: 'chat', drawerOpen: false, draftRole: null, draftModel: null });
      useStore.setState({ currentSessionId: sessionId });
      void kvSet('last_session', sessionId);
    }
    // Skip session.open only when messages AND state files (game/games.json for modes) are already loaded.
    if (!opts.force && getState().items[sessionId]?.length && hasSessionState(sessionId) && tracked.has(sessionId)) return;
    const snap = await kesoku.rpc<EngineToClientPayload<'session.snapshot'>>('session.open', { session_id: sessionId }, { retryOnReconnect: true });
    actions.applySnapshot(snap);
    tracked.add(sessionId);
    schedulePersist(sessionId);
  },

  async createSession(opts: { role?: string; mode?: ModeId; title?: string } = {}): Promise<string> {
    const draftModel = getState().ui.draftModel;
    const tPrefs = opts.mode === 'translator' ? translatorStartPrefs(getState().settings) : null;
    const req: Payload = { ...opts, role: resolveDraftRole(opts.role), mode: opts.mode ?? 'chat' };
    if (opts.title === undefined) delete req.title;
    if (tPrefs) req.prefs = tPrefs;
    if (draftModel) req.llm_override = draftModel;
    const snap = await kesoku.rpc<EngineToClientPayload<'session.snapshot'>>('session.create', req);
    actions.applySnapshot(snap);
    const sid = snap.session.session_id;
    tracked.add(sid);
    // 翻译模式：母语 + 常用外语 (also persisted as session mode prefs so the HUD and the engine agree).
    if (tPrefs) void kesoku.setModePrefs(sid, tPrefs);
    if (opts.mode && opts.mode !== 'chat') {
      useStore.setState((st) => ({
        sessions: st.sessions[sid] ? { ...st.sessions, [sid]: { ...st.sessions[sid]!, mode_id: opts.mode! } } : st.sessions,
      }));
    }
    useStore.setState({ currentSessionId: sid });
    void kvSet('last_session', sid).catch(() => {});
    actions.setUi({
      launchpad: !opts.mode,
      screen: 'chat',
      drawerOpen: false,
      draftRole: null,
      draftModel: null,
      pendingMode: null,
      stageView: opts.mode === 'galgame' ? 'stage' : getState().ui.stageView,
    });
    return sid;
  },

  /** Ensure a session exists (Launchpad direct typing creates one lazily). */
  async ensureSession(): Promise<string> {
    const cur = getState().currentSessionId;
    if (cur) return cur;
    return kesoku.createSession({});
  },

  async loadOlder(sessionId: string): Promise<void> {
    const items = getState().items[sessionId] ?? [];
    const before = items[0]?.ts ?? Date.now() / 1000;
    const res = await kesoku.rpc<EngineToClientPayload<'history.page.result'>>('history.page', { session_id: sessionId, before_ts: before, limit: 50 });
    actions.prependHistory(sessionId, res.messages, res.has_more);
  },

  async sendMessage(
    sessionId: string,
    text: string,
    attachments: Array<{ object: string; mime: string; filename: string; bytes: number }> = [],
    opts?: { replyToQuestion?: string; pickedChoices?: string[] },
  ): Promise<boolean> {
    const client_msg_id = newId('cm');
    const s = getState();
    const replyToQuestion = opts?.replyToQuestion;
    const pickedChoices = opts?.pickedChoices?.map((c) => clampChoiceForWire(c)).filter(Boolean);
    if (replyToQuestion) {
      actions.markPicked(sessionId, replyToQuestion, pickedChoices && pickedChoices.length ? pickedChoices : [text]);
    }
    const item: ChatItem = {
      key: `c:${client_msg_id}`,
      kind: 'user',
      client_msg_id,
      text,
      attachments,
      ts: Date.now() / 1000,
      status: 'sending',
      ...(replyToQuestion
        ? {
            reply_to_question: replyToQuestion,
            ...(pickedChoices?.length ? { picked_choices: pickedChoices } : {}),
          }
        : {}),
    };
    actions.addLocalUser(sessionId, item);
    actions.setUi({ launchpad: false });
    const override = s.llmOverride[sessionId] ?? undefined;
    try {
      const ack = await kesoku.rpc<EngineToClientPayload<'message.ack'>>(
        'message.send',
        {
          client_msg_id,
          session_id: sessionId,
          text,
          attachments,
          ...(override ? { llm_override: override } : {}),
          ...(replyToQuestion ? { reply_to_question: replyToQuestion } : {}),
          ...(replyToQuestion && pickedChoices?.length ? { picked_choices: pickedChoices } : {}),
        },
        { session_id: sessionId, timeoutMs: 30_000 },
      );
      actions.markUser(sessionId, client_msg_id, { status: 'sent', message_id: ack.message_id });
      if (getState().origin[sessionId] && getState().origin[sessionId] !== 'app') {
        useStore.setState((st) => ({ takenOver: { ...st.takenOver, [sessionId]: true } }));
      }
      return true;
    } catch (e) {
      actions.markUser(sessionId, client_msg_id, { status: 'failed' });
      if (replyToQuestion) actions.markPicked(sessionId, replyToQuestion, []);
      const code = e instanceof RpcError ? e.code : '';
      if (code === 'TURN_BUSY') actions.toast(t('client.turnBusy'), 'error');
      else if (code === 'ENGINE_OFFLINE') actions.toast(t('client.engineOfflineNotSent'), 'error');
      else actions.toast(t('client.sendFailed'), 'error');
      return false;
    }
  },

  async retry(sessionId: string, item: ChatItem): Promise<void> {
    useStore.setState((st) => ({ items: { ...st.items, [sessionId]: (st.items[sessionId] ?? []).filter((x) => x.key !== item.key) } }));
    if (item.reply_to_question) {
      await kesoku.sendMessage(sessionId, item.text ?? '', (item.attachments ?? []) as never, {
        replyToQuestion: item.reply_to_question,
        pickedChoices: item.picked_choices,
      });
    } else {
      await kesoku.sendMessage(sessionId, item.text ?? '', (item.attachments ?? []) as never);
    }
  },

  async pick(sessionId: string, questionMessageId: string, choices: ReadonlyArray<string | PickChoiceInput>): Promise<boolean> {
    const formatted = choices.map(formatChoiceText).filter(Boolean);
    const wireChoices = formatted.map((c) => clampChoiceForWire(c));
    if (!wireChoices.length) return false;
    const text = formatPickedMessage(wireChoices, '');
    const client_msg_id = newId('cm');
    actions.markPicked(sessionId, questionMessageId, wireChoices);
    // One optimistic user bubble (also starts the 0 ms typing preview keyed by client_msg_id);
    // the engine's message.user carries the same client_msg_id and updates it in place.
    actions.addLocalUser(sessionId, {
      key: `c:${client_msg_id}`,
      kind: 'user',
      client_msg_id,
      text,
      ts: Date.now() / 1000,
      status: 'sending',
      reply_to_question: questionMessageId,
      picked_choices: wireChoices,
    });
    try {
      const ack = await kesoku.rpc<EngineToClientPayload<'message.ack'>>(
        'ui.pick',
        { session_id: sessionId, question_message_id: questionMessageId, choices: wireChoices, client_msg_id },
        { session_id: sessionId },
      );
      actions.markUser(sessionId, client_msg_id, { status: 'sent', ...(ack?.message_id ? { message_id: ack.message_id } : {}) });
      return true;
    } catch {
      useStore.setState((st) => ({ items: { ...st.items, [sessionId]: (st.items[sessionId] ?? []).filter((x) => x.client_msg_id !== client_msg_id) } }));
      actions.markPicked(sessionId, questionMessageId, []);
      actions.clearTyping(sessionId, client_msg_id);
      actions.toast(t('client.pickFailed'), 'error');
      return false;
    }
  },

  async stopTurn(sessionId: string) {
    // Stop typing right away: keep partial text marked 已打断, drop an empty typing indicator.
    useStore.setState((st) => {
      const pv = st.previews[sessionId];
      if (!pv) return {};
      return { previews: { ...st.previews, [sessionId]: pv.text.trim() ? { ...pv, interrupted: true } : undefined } };
    });
    await kesoku.rpc('turn.stop', { session_id: sessionId }).catch(() => {});
  },

  async startMode(modeId: ModeId, opts: { role?: string } = {}): Promise<void> {
    const sid = getState().currentSessionId;
    if (!sid) {
      await kesoku.createSession({ mode: modeId, role: resolveDraftRole(opts.role) });
      return;
    }
    // Existing session: a role picked on the Launchpad / TopBar applies before the mode launches.
    const wantRole = opts.role ?? getState().ui.draftRole;
    const curRole = getState().sessions[sid]?.role;
    if (wantRole && curRole && wantRole !== curRole) await kesoku.setRole(sid, wantRole).catch(() => actions.toast(t('topbar.switchRoleFailed'), 'error'));
    let tPrefs: Record<string, unknown> | null = null;
    if (modeId === 'translator') {
      // native ⇄ first foreign language, stored before the launch prompt so the engine formats it with the user's languages.
      tPrefs = translatorStartPrefs(getState().settings);
      await kesoku.setModePrefs(sid, tPrefs);
    }
    const rawItems = getState().items[sid];
    const isEmpty = Array.isArray(rawItems) && rawItems.length === 0 && !getState().previews[sid];
    if (isEmpty) {
      useStore.setState((st) => ({
        sessions: st.sessions[sid] ? { ...st.sessions, [sid]: { ...st.sessions[sid]!, mode_id: modeId } } : st.sessions,
      }));
      actions.setUi({
        launchpad: false,
        pendingMode: null,
        stageView: modeId === 'galgame' ? 'stage' : 'bubbles',
      });
      await kesoku
        .rpc('mode.start', { session_id: sid, mode_id: modeId, defer: true, ...(tPrefs ? { prefs: tPrefs } : {}) }, { session_id: sid })
        .catch(() => {
          actions.toast(t('client.modeSwitchFailed'), 'error');
        });
      return;
    }
    actions.setUi({ launchpad: false, pendingMode: { sessionId: sid, modeId, at: Date.now() } });
    const typing = actions.startTyping(sid);
    await kesoku.rpc('mode.start', { session_id: sid, mode_id: modeId, ...(tPrefs ? { prefs: tPrefs } : {}) }, { session_id: sid }).catch(() => {
      actions.clearTyping(sid, typing);
      actions.setUi({ pendingMode: null });
      actions.toast(t('client.modeStartFailed'), 'error');
    });
    watchPendingMode(sid, modeId);
  },

  async stopMode(sessionId: string): Promise<void> {
    const rawItems = getState().items[sessionId];
    const isEmpty = Array.isArray(rawItems) && rawItems.length === 0 && !getState().previews[sessionId];
    if (isEmpty) {
      useStore.setState((st) => ({
        sessions: st.sessions[sessionId] ? { ...st.sessions, [sessionId]: { ...st.sessions[sessionId]!, mode_id: 'chat' } } : st.sessions,
      }));
      actions.setUi({ pendingMode: null, stageView: 'bubbles' });
      await kesoku.rpc('mode.stop', { session_id: sessionId, defer: true }, { session_id: sessionId }).catch(() => actions.toast(t('client.modeStopFailed'), 'error'));
      return;
    }
    const typing = actions.startTyping(sessionId);
    await kesoku.rpc('mode.stop', { session_id: sessionId }, { session_id: sessionId }).catch(() => {
      actions.clearTyping(sessionId, typing);
      actions.toast(t('client.modeStopFailed'), 'error');
    });
  },

  async setModePrefs(sessionId: string, prefs: Payload, opts?: { throwOnError?: boolean }): Promise<void> {
    const prev = getState().modePrefs[sessionId];
    actions.setModePrefs(sessionId, prefs);
    try {
      await kesoku.rpc('mode.prefs.set', { session_id: sessionId, prefs: getState().modePrefs[sessionId] ?? prefs }, { session_id: sessionId });
    } catch (err) {
      if (opts?.throwOnError) {
        useStore.setState((st) => ({ modePrefs: { ...st.modePrefs, [sessionId]: prev ? { ...prev } : {} } }));
        throw err;
      }
    }
  },

  async getModeDefaults(modeId?: ModeId): Promise<Record<string, Record<string, unknown>>> {
    const res = await kesoku.rpc<EngineToClientPayload<'mode.defaults.get.result'>>(
      'mode.defaults.get',
      modeId ? { mode_id: modeId } : {},
      { retryOnReconnect: true },
    );
    const defaults = res?.defaults ?? {};
    actions.setModeDefaults(defaults, !modeId);
    actions.setEngineModelDefaults(res?.default_llm, res?.mode_default_llms, {
      lexicalModel: res?.lexical_model,
      configDefaultModel: res?.config_default_llm,
      configLexicalModel: res?.config_lexical_model,
      configModeDefaultLlms: res?.config_mode_default_llms,
    });
    if (res?.engine_config) actions.setEngineConfig(res.engine_config);
    return defaults;
  },

  setLlmDefaults(patch: {
    reset?: boolean;
    default_llm?: LlmOverride | null;
    lexical_model?: string | null;
    mode_default_llms?: Record<string, LlmOverride | null>;
  }): Promise<EngineToClientPayload<'llm.defaults.set.result'>> {
    const seq = ++llmDefaultsSeq;
    const prev = llmDefaultsInFlight;
    const run = async (): Promise<EngineToClientPayload<'llm.defaults.set.result'>> => {
      if (prev) await prev.catch(() => {});
      const res = await kesoku.rpc<EngineToClientPayload<'llm.defaults.set.result'>>(
        'llm.defaults.set',
        patch,
        { retryOnReconnect: true },
      );
      if (seq === llmDefaultsSeq) {
        actions.setEngineModelDefaults(res?.default_llm, res?.mode_default_llms, {
          lexicalModel: res?.lexical_model,
          configDefaultModel: res?.config_default_llm,
          configLexicalModel: res?.config_lexical_model,
          configModeDefaultLlms: res?.config_mode_default_llms,
        });
      }
      return res;
    };
    const req = run().finally(() => {
      if (llmDefaultsInFlight === req) llmDefaultsInFlight = null;
    });
    llmDefaultsInFlight = req;
    return req;
  },

  async setModeDefaults(modeId: ModeId, prefs: Payload): Promise<Record<string, unknown>> {
    const res = await kesoku.rpc<EngineToClientPayload<'mode.defaults.set.result'>>(
      'mode.defaults.set',
      { mode_id: modeId, prefs },
      { retryOnReconnect: true },
    );
    const merged = res?.prefs ?? { ...(getState().modeDefaults[modeId] ?? {}), ...prefs };
    actions.setModeDefaultPrefs(modeId, merged);
    return merged;
  },

  async listCharacters(): Promise<RegisteredCharacter[]> {
    const res = await kesoku.rpc<EngineToClientPayload<'character.list.result'>>('character.list', {}, { retryOnReconnect: true });
    const characters = Array.isArray(res?.characters) ? res.characters : [];
    actions.setCharacters(characters);
    return characters;
  },

  async updateRoster(sessionId: string, patch: RosterUpdatePatch): Promise<EngineToClientPayload<'roster.update.result'>> {
    const payload: Payload = { session_id: sessionId, key: patch.key };
    if (patch.ref !== undefined) payload.ref = patch.ref;
    if (patch.prompt !== undefined) payload.prompt = patch.prompt;
    if (patch.fusion !== undefined) payload.fusion = patch.fusion;
    if (patch.transform_prompt !== undefined) payload.transform_prompt = patch.transform_prompt;
    const res = await kesoku.rpc<EngineToClientPayload<'roster.update.result'>>('roster.update', payload, { session_id: sessionId });
    if (res?.member && typeof res.member === 'object') {
      actions.setRosterMember(sessionId, res.key || patch.key, res.member);
    }
    return res;
  },

  async deleteRoster(sessionId: string, key: string): Promise<EngineToClientPayload<'roster.delete.result'>> {
    const res = await kesoku.rpc<EngineToClientPayload<'roster.delete.result'>>(
      'roster.delete',
      { session_id: sessionId, key },
      { session_id: sessionId },
    );
    actions.removeRosterMember(sessionId, res?.key || key);
    return res;
  },

  async getMediaInfo(ref: string, sessionId?: string): Promise<EngineToClientPayload<'media.info.result'>> {
    const payload: Payload = { ref };
    if (sessionId) payload.session_id = sessionId;
    return kesoku.rpc<EngineToClientPayload<'media.info.result'>>('media.info', payload, {
      ...(sessionId ? { session_id: sessionId } : {}),
      timeoutMs: 20_000,
    });
  },

  async updateParty(sessionId: string, patch: PartyUpdatePatch): Promise<EngineToClientPayload<'party.update.result'>> {
    const payload: Payload = {
      session_id: sessionId,
      action: patch.action,
      member: patch.member,
    };
    if (patch.replace_member !== undefined) payload.replace_member = patch.replace_member;
    if (patch.to_role !== undefined) payload.to_role = patch.to_role;
    if (patch.slot !== undefined) payload.slot = patch.slot;
    if (patch.equip !== undefined) payload.equip = patch.equip;
    const res = await kesoku.rpc<EngineToClientPayload<'party.update.result'>>('party.update', payload, { session_id: sessionId });
    if (res?.members && typeof res.members === 'object') {
      actions.setPartyMembers(sessionId, res.members);
    }
    // `dismiss` sells gear on the spot: show the new balance before the next state.sync lands.
    const currency = (res as { currency?: unknown } | undefined)?.currency;
    if (typeof res?.gold_total === 'number' && Number.isFinite(res.gold_total) && (currency === undefined || currency === 'gold')) {
      actions.setPartyGold(sessionId, res.gold_total);
    }
    return res;
  },

  async shopAction(
    sessionId: string,
    req: ShopActionRequest,
  ): Promise<EngineToClientPayload<'shop.action.result'>> {
    const isMutation = req.action !== 'show';
    if (isMutation && inFlightShopMutations.has(sessionId)) {
      throw new RpcError('SHOP_ACTION_IN_FLIGHT', 'Shop action already in flight');
    }
    const run = (async () => {
      const res = await kesoku.rpc<EngineToClientPayload<'shop.action.result'>>(
        'shop.action',
        { session_id: sessionId, ...req } as unknown as Payload,
        { session_id: sessionId, timeoutMs: 55_000 },
      );
      if (res?.shop && typeof res.shop === 'object') {
        actions.setShopState(sessionId, res.shop);
      }
      const nextGold =
        typeof res?.gold_after === 'number' && Number.isFinite(res.gold_after)
          ? res.gold_after
          : typeof res?.gold === 'number' && Number.isFinite(res.gold)
            ? res.gold
            : null;
      if (nextGold !== null) {
        actions.setPartyGold(sessionId, nextGold);
      }
      return res;
    })();
    if (!isMutation) return run;
    inFlightShopMutations.set(sessionId, run);
    try {
      return await run;
    } finally {
      if (inFlightShopMutations.get(sessionId) === run) inFlightShopMutations.delete(sessionId);
    }
  },

  async rulesUpdate(
    payload: ClientToEnginePayload<'rules.update'>,
  ): Promise<EngineToClientPayload<'rules.update.result'>> {
    if (inFlightRulesMutations.has(payload.session_id)) {
      throw new RpcError('RULES_UPDATE_IN_FLIGHT', 'Rules update already in flight');
    }
    const run = (async () => {
      const res = await kesoku.rpc<EngineToClientPayload<'rules.update.result'>>(
        'rules.update',
        payload as unknown as Payload,
        { session_id: payload.session_id },
      );
      if (res && Array.isArray(res.rules)) {
        actions.setSessionRules(payload.session_id, {
          counter: typeof res.counter === 'number' && Number.isFinite(res.counter) ? res.counter : res.rules.length,
          rules: res.rules,
        });
      }
      return res;
    })();
    inFlightRulesMutations.set(payload.session_id, run);
    try {
      return await run;
    } finally {
      if (inFlightRulesMutations.get(payload.session_id) === run) {
        inFlightRulesMutations.delete(payload.session_id);
      }
    }
  },

  async setModel(sessionId: string | null, o: LlmOverride | null): Promise<boolean> {
    if (!sessionId) {
      actions.setUi({ draftModel: o });
      return true;
    }
    const prev = getState().llmOverride[sessionId] ?? null;
    actions.setLlmOverride(sessionId, o);
    try {
      await kesoku.rpc('model.set', { session_id: sessionId, llm_override: o }, { session_id: sessionId, retryOnReconnect: true });
      return true;
    } catch {
      actions.setLlmOverride(sessionId, prev);
      return false;
    }
  },

  async setRole(sessionId: string, role: string): Promise<void> {
    await kesoku.rpc('role.set', { session_id: sessionId, role }, { session_id: sessionId });
    useStore.setState((st) => ({ sessions: { ...st.sessions, [sessionId]: { ...st.sessions[sessionId], role } } }));
  },

  /** Optimistic rename: the row updates immediately, rolls back + toasts on RPC failure. Never throws. */
  async renameSession(sessionId: string, rawTitle: string): Promise<void> {
    const title = rawTitle.trim();
    if (!title) return;
    const prev = getState().sessions[sessionId]?.title;
    const setTitle = (t: string) =>
      useStore.setState((st) => ({ sessions: st.sessions[sessionId] ? { ...st.sessions, [sessionId]: { ...st.sessions[sessionId]!, title: t } } : st.sessions }));
    setTitle(title);
    try {
      await kesoku.rpc('session.rename', { session_id: sessionId, title }, { retryOnReconnect: true });
      actions.toast(t('client.renamedSession'));
    } catch (err) {
      if (prev !== undefined) setTitle(prev);
      const msg = err instanceof RpcError && err.code ? `${t('client.renameSessionFailed')} (${err.code})` : t('client.renameSessionFailed');
      actions.toast(msg, 'error');
    }
  },

  /** Optimistic delete: the row disappears immediately, is restored + toasts on RPC failure. Never throws. */
  async deleteSession(sessionId: string): Promise<void> {
    const prev = getState().sessions[sessionId];
    const wasCurrent = getState().currentSessionId === sessionId;
    actions.removeSession(sessionId);
    if (wasCurrent) actions.setUi({ launchpad: true });
    void purgeSessionFromDb(sessionId).catch(() => {});
    try {
      await kesoku.rpc('session.delete', { session_id: sessionId });
      void purgeSessionFromDb(sessionId).catch(() => {});
      actions.toast(t('client.deletedSession'));
    } catch (err) {
      if (prev) actions.setSessions([prev]);
      if (wasCurrent) {
        useStore.setState({ currentSessionId: sessionId });
        actions.setUi({ launchpad: false });
      }
      const msg = err instanceof RpcError && err.code ? `${t('client.deleteSessionFailed')} (${err.code})` : t('client.deleteSessionFailed');
      actions.toast(msg, 'error');
    }
  },

  // ── memory policies (V1.2) ──
  async setPolicy(modeId: ModeId, policy: MemoryPolicy): Promise<void> {
    const prev = getState().policies.policies[modeId];
    actions.setPolicyOptimistic(modeId, policy);
    try {
      await kesoku.rpc('memory.policy.set', { mode_id: modeId, memory_policy: policy }, { retryOnReconnect: true });
    } catch {
      if (prev) actions.setPolicyOptimistic(modeId, prev);
      actions.toast(t('policy.saveFailedRollback'), 'error');
    }
  },
  async resetPolicies(): Promise<void> {
    const { defaults, policies } = getState().policies;
    for (const [mode, pol] of Object.entries(defaults)) {
      if (policies[mode] !== pol) await kesoku.setPolicy(mode as ModeId, pol);
    }
  },

  // ── memory ──
  async resolveProposal(proposalId: string, action: 'confirm' | 'dismiss', editedOps?: ProposalOp[]): Promise<void> {
    const existing = inFlightProposals.get(proposalId);
    if (existing) return existing;
    const req = (async () => {
      const res = await kesoku.rpc<{ status?: string }>('memory.proposal.resolve', { proposal_id: proposalId, action, ...(editedOps ? { edited_ops: editedOps } : {}) });
      const status = (res.status as 'applied' | 'dismissed' | undefined) ?? (action === 'confirm' ? 'applied' : 'dismissed');
      useStore.setState((st) => {
        const p = st.proposals[proposalId];
        return p ? { proposals: { ...st.proposals, [proposalId]: { ...p, status } } } : {};
      });
    })();
    inFlightProposals.set(proposalId, req);
    try {
      await req;
    } finally {
      if (inFlightProposals.get(proposalId) === req) inFlightProposals.delete(proposalId);
    }
  },

  // ── media ──
  async upload(file: Blob & { name?: string }, purpose: 'message' | 'avatar_source', sessionId?: string) {
    const filename = file.name || (purpose === 'avatar_source' ? 'avatar.jpg' : 'file');
    const mime = file.type || 'application/octet-stream';
    const ticket = await kesoku.rpc<EngineToClientPayload<'media.ticket.ok'>>('media.ticket', {
      purpose,
      mime,
      bytes: file.size,
      filename,
      ...(sessionId ? { session_id: sessionId } : {}),
    });
    const putUrl = rewriteHostMediaUrl(ticket.put_url, 'put');
    const sameOrigin = isSameOriginUrl(putUrl);
    const res = await fetch(putUrl, {
      method: 'PUT',
      body: file,
      ...(sameOrigin ? { credentials: 'same-origin' as const } : {}),
      headers: { 'Content-Type': mime, ...(ticket.headers ?? {}) },
    });
    if (!res.ok) throw new Error(`upload failed (${res.status})`);
    return { object: ticket.object, mime, filename, bytes: file.size };
  },

  /** Resolve a media reference lazily (called on tap / when an image scrolls into view). */
  async resolveMedia(
    ref: MediaRef,
    ctx: { sessionId?: string; messageId?: string } & ResolveMediaOptions = {},
  ): Promise<string | null> {
    const now = Date.now() / 1000;
    const s = getState();
    const effRev = sanitizeMediaRev(ctx.rev ?? ref.rev);
    const isImage =
      ctx.kind === 'audio'
        ? false
        : ctx.kind === 'image' ||
          ctx.avatarRev !== undefined ||
          isImageMedia({ mime: ctx.mime, object: ref.object, ref: ref.ref, url: ref.url });
    const canCheckCache =
      ctx.kind !== 'audio' &&
      (isImage || (Boolean(effRev) && (!ctx.mime || ctx.mime.toLowerCase().startsWith('image/'))));
    const phEntry = ref.placeholder_id ? s.media[ref.placeholder_id] : undefined;
    const resolvedObj = ref.object || (phEntry?.status === 'ready' ? phEntry.object : undefined);
    const resolvedRev = effRev || (phEntry?.status === 'ready' ? sanitizeMediaRev(phEntry.rev) : undefined);

    const baseAliases = canCheckCache
      ? buildMediaAliases({ object: resolvedObj, ref: ref.ref, sessionId: ctx.sessionId, avatarRev: ctx.avatarRev, rev: resolvedRev })
      : [];
    const baseAuthAliases = canCheckCache
      ? buildAuthoritativeMediaAliases({ object: resolvedObj, ref: ref.ref, sessionId: ctx.sessionId, avatarRev: ctx.avatarRev, rev: resolvedRev })
      : [];

    if (ctx.forceRefresh) {
      const toInvalidate = [
        ...baseAliases,
        ...(ref.ref && resolvedRev && ctx.avatarRev === undefined ? buildMediaAliases({ ref: ref.ref, sessionId: ctx.sessionId }) : []),
      ];
      if (toInvalidate.length) await invalidateCachedImage(toInvalidate);
      const clearKeys = [
        ref.placeholder_id,
        resolvedObj ? `obj:${resolvedObj}` : undefined,
        ref.ref && ctx.avatarRev !== undefined ? `avatar:${ref.ref}@${ctx.avatarRev}` : undefined,
        ref.ref && resolvedRev ? `ref:${ref.ref}@${resolvedRev}` : undefined,
        ref.ref ? `ref:${ref.ref}` : undefined,
      ].filter((k): k is string => Boolean(k));
      if (clearKeys.length > 0) {
        useStore.setState((st) => {
          let changed = false;
          const next = { ...st.media };
          for (const k of clearKeys) {
            const entry = next[k];
            if (!entry) continue;
            if (entry.status === 'expired') {
              delete next[k];
              changed = true;
            } else if (entry.url) {
              next[k] = { ...entry, url: undefined };
              changed = true;
            }
          }
          return changed ? { media: next } : {};
        });
      }
    }

    if (canCheckCache && !ctx.forceRefresh) {
      // A server-confirmed pending ref (still generating) must never hit a stale unversioned same-name cache entry.
      const hasActivePlaceholder = Boolean(
        (ref.placeholder_id && phEntry?.status !== 'failed' && phEntry?.status !== 'expired') || ref.pending,
      );
      if (hasActivePlaceholder) {
        // Live placeholder: only allow a 0-RPC cache hit on an authoritative key (`ref:...@rev` or `obj:*`),
        // never short-circuiting to an unversioned mutable `ref:` before `media.ready` resolves.
        if (baseAuthAliases.length > 0) {
          const cached = await getCachedImageUrl(baseAuthAliases, { authoritative: baseAuthAliases });
          if (cached) return cached;
        }
      } else if (baseAliases.length > 0) {
        const cached = await getCachedImageUrl(baseAliases, { authoritative: baseAuthAliases });
        if (cached) return cached;
      }
    }

    const latest = getState();
    const fresh = (e?: { status: string; url?: string; expires_at?: number }) =>
      e &&
      e.status === 'ready' &&
      e.url &&
      (!e.url.startsWith('blob:') || isLiveCachedBlobUrl(e.url)) &&
      (!e.expires_at || e.expires_at - 30 > now);

    const cacheImageIfNeeded = async (
      url: string | null | undefined,
      extra: { object?: string; mime?: string; kind?: string; rev?: string; prune?: boolean } = {},
    ): Promise<string | null> => {
      if (!url) return null;
      const resolvedUrl = rewriteHostMediaUrl(url, 'get');
      const finalObj = ref.object || extra.object;
      const finalRev = sanitizeMediaRev(extra.rev) ?? effRev;
      const shouldCache =
        ctx.kind !== 'audio' &&
        (isImage ||
          extra.kind === 'image' ||
          isImageMedia({ mime: ctx.mime || extra.mime, object: finalObj, ref: ref.ref, url }));
      if (!shouldCache) return resolvedUrl;
      const aliases = buildMediaAliases({
        object: finalObj,
        ref: ref.ref,
        sessionId: ctx.sessionId,
        avatarRev: ctx.avatarRev,
        rev: finalRev,
      });
      const authoritative = buildAuthoritativeMediaAliases({
        object: finalObj,
        ref: ref.ref,
        sessionId: ctx.sessionId,
        avatarRev: ctx.avatarRev,
        rev: finalRev,
      });
      if (!aliases.length) return resolvedUrl;
      const cachedUrl = await fetchAndCacheImage(url, aliases, {
        mime: ctx.mime || extra.mime,
        authoritative,
      });
      if (extra.prune !== false && ref.ref && finalRev && ctx.avatarRev === undefined && cachedUrl.startsWith('blob:')) {
        await pruneStaleRefRevs(ref.ref, finalRev, ctx.sessionId).catch(() => {});
      }
      return cachedUrl;
    };

    const unversionedRefKey = ref.ref ? `ref:${ref.ref}` : undefined;
    const refStoreKey = ref.ref
      ? ctx.avatarRev !== undefined
        ? `avatar:${ref.ref}@${ctx.avatarRev}`
        : effRev
          ? `ref:${ref.ref}@${effRev}`
          : `ref:${ref.ref}`
      : undefined;

    const hydratePriority = ctx.forceRefresh || ctx.priority === 'high' ? 'high' : 'normal';

    /** `media.hydrate` the ref, cache the image and record it under every alias (and the live placeholder). */
    const hydrateRef = async (opts: { updatePlaceholder?: boolean } = {}, signal?: AbortSignal): Promise<string | null> => {
      if (signal?.aborted) return null;
      const release = await hydrateSemaphore.acquire(signal, hydratePriority);
      if (!release) return null;
      let r: EngineToClientPayload<'media.ready'>;
      try {
        if (signal?.aborted) return null;
        r = await kesoku.rpc<EngineToClientPayload<'media.ready'>>(
          'media.hydrate',
          {
            ref: ref.ref!,
            ...(ctx.sessionId ? { session_id: ctx.sessionId } : {}),
            ...(ctx.messageId ? { message_id: ctx.messageId } : {}),
          },
          { timeoutMs: 60_000 },
        );
      } finally {
        release();
      }
      if (signal?.aborted) return null;
      const hydrateRev = sanitizeMediaRev(r.rev) ?? effRev;
      const finalUrl = await cacheImageIfNeeded(r.url, { object: r.object, mime: r.mime, kind: r.kind, rev: hydrateRev });
      const nextEntry = {
        status: 'ready' as const,
        url: finalUrl ?? r.url,
        object: r.object,
        ...(hydrateRev ? { rev: hydrateRev } : {}),
        expires_at: finalUrl?.startsWith('blob:') ? undefined : r.expires_at,
        mime: r.mime,
        duration_ms: r.duration_ms,
      };
      if (ctx.avatarRev !== undefined) {
        actions.setMedia(refStoreKey!, nextEntry);
      } else {
        if (hydrateRev) actions.setMedia(`ref:${ref.ref}@${hydrateRev}`, nextEntry);
        actions.setMedia(unversionedRefKey!, nextEntry);
      }
      if (r.object) actions.setMedia(`obj:${r.object}`, nextEntry);
      if (opts.updatePlaceholder && ref.placeholder_id && getState().media[ref.placeholder_id]?.status !== 'ready') {
        actions.setMedia(ref.placeholder_id, { ...nextEntry, kind: r.kind });
      }
      return finalUrl ?? null;
    };

    /**
     * Wait for a server-confirmed still-generating ref (segment `pending: true`, or `media.hydrate` answered
     * `NOT_FOUND {pending: true}`): resolve on `media.ready` / `media.failed` pushes, with sparse fallback
     * `media.hydrate` probes in case a push was missed. Never rejects while the server still says "generating".
     */
    const waitForPendingRef = (firstDelayMs: number, signal?: AbortSignal): Promise<string | null> => {
      if (signal?.aborted) return Promise.resolve(null);
      const pid = ref.placeholder_id;
      const refKey = unversionedRefKey!;
      const label = basename(ref.ref!);
      const seed = getState().media;
      // Keep the UI visibly "generating" even against an older engine that never sent `media.pending`.
      if (pid && !seed[pid]) actions.setMedia(pid, { status: 'pending', label });
      if (!pid && !seed[refKey]) actions.setMedia(refKey, { status: 'pending', label });
      const start = getState().media;
      const startPid = pid ? start[pid] : undefined;
      const startRef = start[refKey];
      const deadline = Date.now() + PENDING_MEDIA_BUDGET_MS;
      const steps = pid ? [firstDelayMs, PENDING_PLACEHOLDER_PROBE_MS] : [firstDelayMs, ...PENDING_REF_PROBE_STEPS_MS];
      let step = 0;
      return new Promise<string | null>((resolve, reject) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let unsub: () => void = () => {};
        const onAbort = () => finish(() => resolve(null));
        function finish(fn: () => void) {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          unsub();
          signal?.removeEventListener('abort', onAbort);
          fn();
        }
        const check = (): boolean => {
          const m = getState().media;
          const candidates: Array<{ e: MediaEntryLike | undefined; changed: boolean }> = [
            ...(pid ? [{ e: m[pid], changed: m[pid] !== startPid }] : []),
            { e: m[refKey], changed: m[refKey] !== startRef },
          ];
          for (const { e, changed } of candidates) {
            if (!e) continue;
            // A placeholder's own `media.ready` is authoritative; an unversioned `ref:` entry only once it changed.
            if ((changed || e === m[pid ?? '']) && isFreshEntry(e)) {
              const ready = e;
              finish(() => resolve(cacheImageIfNeeded(ready.url, { object: ready.object, mime: ready.mime, kind: ready.kind, rev: ready.rev })));
              return true;
            }
            if (changed && (e.status === 'failed' || e.status === 'expired')) {
              finish(() => resolve(null));
              return true;
            }
          }
          return false;
        };
        const schedule = () => {
          if (settled) return;
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            finish(() => reject(new RpcError('TIMEOUT', 'media generation timed out', { pending: true })));
            return;
          }
          const delay = Math.min(steps[Math.min(step, steps.length - 1)]!, remaining);
          step += 1;
          timer = setTimeout(probe, delay);
        };
        const probe = () => {
          timer = undefined;
          if (settled || check()) return;
          hydrateRef({ updatePlaceholder: true }, signal).then(
            (url) => finish(() => resolve(url)),
            (err) => {
              if (settled) return;
              if (!isPendingHydrateError(err)) return finish(() => reject(err));
              schedule();
            },
          );
        };
        unsub = useStore.subscribe(() => {
          if (!settled) check();
        });
        signal?.addEventListener('abort', onAbort, { once: true });
        if (!check()) schedule();
      });
    };

    if (ref.placeholder_id) {
      const pid = ref.placeholder_id;
      const e = latest.media[pid];
      // A durable fallback (`object` / `ref`, e.g. `pkmn/0987.webp`) means we never park on a lost placeholder.
      const hasFallback = !!(ref.object || ref.ref);
      if (!ctx.forceRefresh && fresh(e)) {
        return cacheImageIfNeeded(e!.url!, { object: e?.object, mime: e?.mime, kind: e?.kind, rev: e?.rev });
      }
      if (e?.object) return kesoku.resolveMedia({ object: e.object, ref: ref.ref, rev: effRev ?? e.rev }, ctx);
      if ((e?.status === 'failed' || (!ctx.forceRefresh && e?.status === 'expired')) && !hasFallback) return null;
      if (ref.pending && ref.ref && e?.status !== 'failed' && e?.status !== 'expired' && ctx.avatarRev === undefined) {
        // Server-confirmed still generating (p50 ~25 s, p90 ~35 s): rely on the push, probe only after 45 s.
        const phFlightKey = `ph:${pid}:${refStoreKey!}`;
        if (ctx.forceRefresh) {
          return waitForPendingRef(PENDING_PLACEHOLDER_FIRST_PROBE_MS, ctx.signal);
        }
        return joinSharedFlight(phFlightKey, ctx.signal, (flightSignal) =>
          waitForPendingRef(PENDING_PLACEHOLDER_FIRST_PROBE_MS, flightSignal),
        );
      }
      if (e?.status === 'pending' || (!e && !hasFallback)) {
        // Still generating (or unknown with nothing else to try): wait (briefly when a fallback exists), then fall
        // back to object / ref.
        const w = await waitForMedia(pid, e?.status === 'pending' && hasFallback ? 15_000 : 240_000, ctx.signal);
        if (w.status === 'aborted') return null;
        if (w.status === 'ready') {
          const resolved = getState().media[pid];
          return cacheImageIfNeeded(w.url, { object: resolved?.object, mime: resolved?.mime, kind: resolved?.kind, rev: resolved?.rev });
        }
        if (w.status === 'expired' && !hasFallback) return null;
      }
      // Unknown placeholder with a fallback (after reload / store reset): go straight to object / ref below.
    }
    if (ref.object) {
      const e = getState().media[`obj:${ref.object}`];
      if (!ctx.forceRefresh && fresh(e)) {
        return cacheImageIfNeeded(e!.url!, { object: ref.object, mime: e?.mime, kind: e?.kind, rev: e?.rev, prune: false });
      }
      try {
        const r = await kesoku.rpc<EngineToClientPayload<'media.refresh.ok'>>('media.refresh', { object: ref.object });
        const finalUrl = await cacheImageIfNeeded(r.url, { object: ref.object, rev: effRev, prune: false });
        actions.setMedia(`obj:${ref.object}`, {
          status: 'ready',
          url: finalUrl ?? r.url,
          object: ref.object,
          ...(effRev ? { rev: effRev } : {}),
          expires_at: finalUrl?.startsWith('blob:') ? undefined : r.expires_at,
        });
        return finalUrl ?? r.url;
      } catch {
        /* fall through to hydrate */
      }
    }
    if (ref.ref) {
      if (ctx.signal?.aborted) return null;
      const tracksPlaceholder = Boolean(ref.placeholder_id);
      const readRefEntry = () => {
        const stMedia = getState().media;
        return (
          stMedia[refStoreKey!] ??
          (effRev && ctx.avatarRev === undefined && stMedia[unversionedRefKey!]?.rev === effRev ? stMedia[unversionedRefKey!] : undefined)
        );
      };
      const hasNoActivePlaceholder = () => {
        const curPh = ref.placeholder_id ? getState().media[ref.placeholder_id] : undefined;
        return !ref.pending && (!ref.placeholder_id || !curPh || curPh.status === 'failed' || curPh.status === 'expired');
      };
      // Fast paths outside single-flight (never allocate a flight when store already has a fresh or expired entry).
      if (!ctx.forceRefresh) {
        const fastEntry = readRefEntry();
        if (fresh(fastEntry)) {
          return cacheImageIfNeeded(fastEntry!.url!, {
            object: fastEntry?.object,
            mime: fastEntry?.mime,
            kind: fastEntry?.kind,
            rev: fastEntry?.rev ?? effRev,
          });
        }
        if (ctx.avatarRev === undefined && hasNoActivePlaceholder() && fastEntry?.status === 'expired') {
          return null;
        }
      }
      const runRefResolution = async (signal?: AbortSignal): Promise<string | null> => {
        if (signal?.aborted) return null;
        if (ref.pending && !tracksPlaceholder && !ctx.forceRefresh && ctx.avatarRev === undefined) {
          // History / reload while still generating: never show a stale same-name file; wait for the push / probe.
          return waitForPendingRef(PENDING_REF_PROBE_STEPS_MS[0]!, signal);
        }
        if (!ctx.forceRefresh) {
          const e = readRefEntry();
          if (fresh(e)) {
            return cacheImageIfNeeded(e!.url!, { object: e?.object, mime: e?.mime, kind: e?.kind, rev: e?.rev ?? effRev });
          }
          if (ctx.avatarRev === undefined && hasNoActivePlaceholder() && e?.status === 'expired') {
            return null;
          }
        }
        try {
          return await hydrateRef({ updatePlaceholder: tracksPlaceholder }, signal);
        } catch (err) {
          if (isPendingHydrateError(err) && ctx.avatarRev === undefined) {
            // Still generating (older engine, reload or retry mid-generation): stay pending, never surface "failed".
            return waitForPendingRef(tracksPlaceholder ? PENDING_PLACEHOLDER_PROBE_MS : PENDING_REF_PROBE_STEPS_MS[0]!, signal);
          }
          const latestPh = ref.placeholder_id ? getState().media[ref.placeholder_id] : undefined;
          const strictNoActivePh = !ref.pending && (!ref.placeholder_id || !latestPh || latestPh.status === 'failed');
          if (
            isPermanentNotFoundError(err) &&
            strictNoActivePh &&
            ctx.avatarRev === undefined &&
            refStoreKey &&
            getState().media[refStoreKey]?.status !== 'ready'
          ) {
            actions.setMedia(refStoreKey, { status: 'expired' });
          }
          throw err;
        }
      };
      if (ctx.forceRefresh) {
        return runRefResolution(ctx.signal);
      }
      return joinSharedFlight(refStoreKey!, ctx.signal, runRefResolution);
    }
    return cacheImageIfNeeded(ref.url);
  },
};

/**
 * Optimistic mode capsule rollback (UI doc Screen 01 §3): if no `state.sync` confirms the mode within 2.5 s
 * and the engine shows no turn activity, roll back. While the launch turn is running (preview / turn events),
 * keep waiting; roll back if that turn finalises without a confirming `state.sync` (2 s grace) or after 20 s.
 */
export function watchPendingMode(targetSid: string, modeId: string, now: () => number = Date.now): void {
  const startedAt = now();
  const startTs = startedAt / 1000;
  const tick = () => {
    const s = getState();
    const pm = s.ui.pendingMode;
    if (!pm || pm.sessionId !== targetSid || pm.modeId !== modeId) return; // confirmed or superseded
    const elapsed = now() - startedAt;
    const items = s.items[targetSid] ?? [];
    const finalAfter = items.find((i) => i.kind === 'assistant' && i.ts >= startTs);
    const streaming = !!s.previews[targetSid] && !s.previews[targetSid]?.interrupted;
    const active = streaming || items.some((i) => i.kind === 'user' && i.ts >= startTs - 1) || !!finalAfter;
    const finalGraceOver = finalAfter ? now() / 1000 - Math.max(finalAfter.ts, startTs) > 2 : false;
    if ((elapsed >= 2500 && !active) || finalGraceOver || (!streaming && elapsed >= 20_000) || elapsed >= 120_000) {
      actions.setUi({ pendingMode: null });
      actions.toast(t('client.modeRollback'));
      return;
    }
    setTimeout(tick, 500);
  };
  setTimeout(tick, 500);
}

/** Maximum concurrent `media.hydrate` RPCs across all mounted segments. */
const MAX_CONCURRENT_HYDRATES = 6;

interface SemaphoreWaiter {
  grant: (release: (() => void) | null) => void;
  signal?: AbortSignal;
  onAbort: () => void;
}

/**
 * Bounded concurrency semaphore with two LIFO queues (`urgent` for explicit user actions / `forceRefresh`,
 * `normal` for background mounts so newest visible items win over offscreen history) and abort support.
 */
class AbortableSemaphore {
  private active = 0;
  private gen = 0;
  private urgentQueue: SemaphoreWaiter[] = [];
  private normalQueue: SemaphoreWaiter[] = [];

  constructor(private readonly maxPermits: number) {}

  acquire(signal?: AbortSignal, priority: 'high' | 'normal' = 'normal'): Promise<(() => void) | null> {
    if (signal?.aborted) return Promise.resolve(null);
    if (this.active < this.maxPermits) {
      this.active += 1;
      return Promise.resolve(this.makeReleaser(this.gen));
    }
    return new Promise<(() => void) | null>((resolve) => {
      const queue = priority === 'high' ? this.urgentQueue : this.normalQueue;
      let settled = false;
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const idx = queue.indexOf(item);
        if (idx >= 0) queue.splice(idx, 1);
        cleanup();
        resolve(null);
      };
      const grant = (release: (() => void) | null) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(release);
      };
      const item: SemaphoreWaiter = { grant, signal, onAbort };
      queue.push(item);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private makeReleaser(tokenGen: number): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (tokenGen !== this.gen) return;
      this.dispatchNext();
    };
  }

  private dispatchNext(): void {
    while (this.urgentQueue.length > 0 || this.normalQueue.length > 0) {
      const next = this.urgentQueue.length > 0 ? this.urgentQueue.pop()! : this.normalQueue.pop()!;
      if (next.signal?.aborted) {
        next.grant(null);
        continue;
      }
      next.grant(this.makeReleaser(this.gen));
      return;
    }
    this.active = Math.max(0, this.active - 1);
  }

  reset(): void {
    this.gen += 1;
    this.active = 0;
    const pending = [...this.urgentQueue, ...this.normalQueue];
    this.urgentQueue.length = 0;
    this.normalQueue.length = 0;
    for (const item of pending) item.grant(null);
  }
}

interface InflightMediaFlight {
  promise: Promise<string | null>;
  controller: AbortController;
  subscribers: Set<symbol>;
}

const hydrateSemaphore = new AbortableSemaphore(MAX_CONCURRENT_HYDRATES);
const hydrateInflight = new Map<string, InflightMediaFlight>();

function resetMediaFlightState(): void {
  for (const flight of hydrateInflight.values()) {
    flight.controller.abort();
  }
  hydrateInflight.clear();
  hydrateSemaphore.reset();
}

/**
 * Deduplicate concurrent non-`forceRefresh` media resolutions by `key` with per-caller abort ref-counting.
 * Removing an empty flight from `hydrateInflight` synchronously BEFORE `controller.abort()` guarantees an
 * immediate synchronous remount (e.g. React StrictMode) starts a fresh flight instead of joining an aborted one.
 */
function joinSharedFlight(
  key: string,
  callerSignal: AbortSignal | undefined,
  factory: (flightSignal: AbortSignal) => Promise<string | null>,
): Promise<string | null> {
  if (callerSignal?.aborted) return Promise.resolve(null);
  let flight = hydrateInflight.get(key);
  if (flight && flight.controller.signal.aborted) {
    hydrateInflight.delete(key);
    flight = undefined;
  }
  const subId = Symbol();
  if (!flight) {
    const controller = new AbortController();
    const subscribers = new Set<symbol>([subId]);
    const entry: InflightMediaFlight = {
      controller,
      subscribers,
      promise: null as unknown as Promise<string | null>,
    };
    hydrateInflight.set(key, entry);
    const run = async (): Promise<string | null> => {
      try {
        return await factory(controller.signal);
      } finally {
        if (hydrateInflight.get(key) === entry) {
          hydrateInflight.delete(key);
        }
      }
    };
    entry.promise = run();
    flight = entry;
  } else {
    flight.subscribers.add(subId);
  }
  const activeFlight = flight;
  return new Promise<string | null>((resolve, reject) => {
    let done = false;
    const cleanup = () => {
      callerSignal?.removeEventListener('abort', onCallerAbort);
    };
    const onCallerAbort = () => {
      if (done) return;
      done = true;
      cleanup();
      activeFlight.subscribers.delete(subId);
      if (activeFlight.subscribers.size === 0 && !activeFlight.controller.signal.aborted) {
        if (hydrateInflight.get(key) === activeFlight) {
          hydrateInflight.delete(key);
        }
        activeFlight.controller.abort();
      }
      resolve(null);
    };
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
    activeFlight.promise.then(
      (val) => {
        if (done) return;
        done = true;
        cleanup();
        activeFlight.subscribers.delete(subId);
        resolve(val);
      },
      (err) => {
        if (done) return;
        done = true;
        cleanup();
        activeFlight.subscribers.delete(subId);
        reject(err);
      },
    );
  });
}

/** Total budget for a server-confirmed pending attachment (matches the engine's default deferred timeout). */
const PENDING_MEDIA_BUDGET_MS = 240_000;
/** Live placeholder flagged `pending`: first fallback probe after 45 s (image generation p90 is ~35 s). */
const PENDING_PLACEHOLDER_FIRST_PROBE_MS = 45_000;
/** Live placeholder: later fallback probes (the `media.ready` push normally wins). */
const PENDING_PLACEHOLDER_PROBE_MS = 30_000;
/** No placeholder to listen on (history / reload): backoff between `media.hydrate` probes. */
const PENDING_REF_PROBE_STEPS_MS = [4_000, 6_000, 10_000, 15_000] as const;

type MediaEntryLike = { status: string; url?: string; object?: string; mime?: string; kind?: string; rev?: string; expires_at?: number };

function isFreshEntry(e: MediaEntryLike | undefined): e is MediaEntryLike & { url: string } {
  return Boolean(
    e &&
      e.status === 'ready' &&
      e.url &&
      (!e.url.startsWith('blob:') || isLiveCachedBlobUrl(e.url)) &&
      (!e.expires_at || e.expires_at - 30 > Date.now() / 1000),
  );
}

function basename(ref: string): string {
  const clean = ref.split('?')[0] ?? ref;
  return clean.slice(Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\')) + 1) || clean;
}

/** True when `media.hydrate` failed only because the attachment is still being generated (engine V10). */
export function isPendingHydrateError(err: unknown): boolean {
  return err instanceof RpcError && err.code === 'NOT_FOUND' && err.details?.pending === true;
}

/** True when `media.hydrate` failed permanently because the media file is gone (never `{pending: true}` or transient RPC errors). */
export function isPermanentNotFoundError(err: unknown): boolean {
  if (!(err instanceof RpcError)) return false;
  if (err.code !== 'NOT_FOUND') return false;
  const d = err.details as Record<string, unknown> | undefined;
  return d?.pending !== true;
}

export type WaitForMediaResult =
  | { status: 'ready'; url: string }
  | { status: 'failed' }
  | { status: 'expired' }
  | { status: 'timeout' }
  | { status: 'aborted' };

/** Wait for a placeholder to turn `ready` (with a URL), `failed`, or `expired`, up to `timeoutMs` or until `signal` aborts. */
export function waitForMedia(placeholderId: string, timeoutMs: number, signal?: AbortSignal): Promise<WaitForMediaResult> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ status: 'aborted' });
    const check = (): WaitForMediaResult | undefined => {
      const e = getState().media[placeholderId];
      if (e?.status === 'ready' && e.url) return { status: 'ready', url: e.url };
      if (e?.status === 'failed') return { status: 'failed' };
      if (e?.status === 'expired') return { status: 'expired' };
      return undefined;
    };
    const first = check();
    if (first) return resolve(first);
    let done = false;
    const finish = (r: WaitForMediaResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsub();
      signal?.removeEventListener('abort', onAbort);
      resolve(r);
    };
    const onAbort = () => finish({ status: 'aborted' });
    const timer = setTimeout(() => finish({ status: 'timeout' }), timeoutMs);
    const unsub = useStore.subscribe(() => {
      const v = check();
      if (v) finish(v);
    });
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Test seam. */
export const __test = {
  onEnvelope,
  tracked,
  gapBuffer,
  resyncing,
  inFlightProposals,
  inFlightShopMutations,
  inFlightRulesMutations,
  setSocket: (s: KesokuSocket | null) => (socket = s),
  streamBatcher,
  resetMediaFlightState,
};
