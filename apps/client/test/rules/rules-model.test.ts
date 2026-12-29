import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeEnvelope, type RuleRecord } from '@kesoku/protocol';
import { setUiLanguage } from '@kesoku/ui';
import { __test, kesoku } from '../../src/lib/client';
import { actions, initialState, useStore } from '../../src/lib/store';
import { KesokuSocket, RpcError } from '../../src/lib/ws';
import {
  RULE_REASON_MAX_CHARS,
  RULE_TEXT_MAX_BYTES,
  RULE_TEXT_WARN_BYTES,
  countVisibleActiveRules,
  extractAvailableScopes,
  extractTombstoneConflict,
  formatScopeLabel,
  getVisibleScopeKeys,
  isRuleScopeVisible,
  parseHouseRules,
  utf8ByteLength,
} from '../../src/features/rules';

class FakeWS {
  static instances: FakeWS[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) {
    FakeWS.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close(code = 1000, reason = '') {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  recv(env: unknown) {
    this.onmessage?.({ data: JSON.stringify(env) });
  }
}

beforeEach(() => {
  useStore.setState(initialState());
  FakeWS.instances = [];
});

afterEach(() => {
  __test.setSocket(null);
  setUiLanguage('system');
  vi.restoreAllMocks();
});

describe('rulesModel', () => {
  it('parses game/rules.json safely and sorts active rules with pinned first, preserving original order', () => {
    expect(parseHouseRules(undefined)).toEqual({ counter: 0, all: [], active: [], retired: [] });
    expect(parseHouseRules({ 'game/rules.json': 'not-json' })).toEqual({ counter: 0, all: [], active: [], retired: [] });

    const parsed = parseHouseRules({
      'game/rules.json': {
        counter: 5,
        rules: [
          { id: 'R1', version: 1, scope: 'global', status: 'active', text: '普通规则一', pinned: false },
          { id: 'R2', version: 2, scope: 'trpg', status: 'retired', text: '已废除规则', retire_reason: '不再适用' },
          { id: 'R3', version: 1, scope: 'global', status: 'active', text: '置顶规则一', pinned: true },
          { id: 'R4', version: 1, scope: 'global', status: 'active', text: '普通规则二' },
          { id: 'R5', version: 3, scope: 'galgame', status: 'active', text: '置顶规则二', pinned: true },
          { id: '', text: 'malformed' },
          null,
        ],
      },
    });

    expect(parsed.counter).toBe(5);
    expect(parsed.active.map((r) => r.id)).toEqual(['R3', 'R5', 'R1', 'R4']);
    expect(parsed.retired.map((r) => r.id)).toEqual(['R2']);
    expect(parsed.retired[0]?.retire_reason).toBe('不再适用');
  });

  it('extracts available scopes strictly aligned with band active_scope_keys (no ghost modeId when games.json exists)', () => {
    const existing: RuleRecord[] = [
      { id: 'R1', version: 1, scope: 'custom_table', status: 'active', text: 'x' },
    ];
    // When game/games.json or game/instances.json exists, modeId ('galgame') is NOT injected unless active in manifest.
    const scopes = extractAvailableScopes(
      {
        'game/games.json': {
          instances: [{ id: 'g1', game: 'story_theater', short: 'theater', active: true }],
        },
        'game/instances.json': [
          { id: 'i1', game: 'trpg', active: true },
          { id: 'i2', game: 'retired_game', active: false },
          { id: 'i3', game: 'archived_game', archived: true },
          { id: 'i4', game: 'stopped_game', status: 'stopped' },
          { id: 'i5', game: 'bad scope!', active: true },
        ],
      },
      'galgame',
      existing,
    );
    expect(scopes).toEqual(['global', 'story_theater', 'trpg', 'custom_table']);

    // Stopped game in games.json must NOT be offered even when modeId still reports 'trpg'
    const stoppedFiles = {
      'game/games.json': [{ id: 'g1', game: 'trpg', short: 'trpg', active: false }],
      'game/rules.json': {
        counter: 2,
        rules: [
          { id: 'R1', version: 1, scope: 'global', status: 'active', text: '全局' },
          { id: 'R2', version: 1, scope: 'trpg', status: 'active', text: '已停止的跑团规则' },
        ],
      },
    };
    expect(extractAvailableScopes(stoppedFiles, 'trpg')).toEqual(['global']);
    const visible = getVisibleScopeKeys(stoppedFiles, 'trpg');
    expect(visible.has('global')).toBe(true);
    expect(visible.has('trpg')).toBe(false);
    expect(isRuleScopeVisible({ scope: 'trpg' }, visible)).toBe(false);
    expect(countVisibleActiveRules(stoppedFiles, 'trpg')).toBe(1);

    // Active instance exposes game, short, and id in getVisibleScopeKeys (1:1 with band active_scope_keys)
    const activeFiles = {
      'game/games.json': [{ id: 'inst_42', game: 'frontier_trpg', short: 'trpg', active: true }],
    };
    const activeVisible = getVisibleScopeKeys(activeFiles, 'trpg');
    expect(activeVisible.has('frontier_trpg')).toBe(true);
    expect(activeVisible.has('trpg')).toBe(true);
    expect(activeVisible.has('inst_42')).toBe(true);

    // Before games.json exists (deferred mode start), non-chat modeId is offered as fallback
    expect(extractAvailableScopes({}, 'trpg')).toEqual(['global', 'trpg']);
    expect(getVisibleScopeKeys({}, 'trpg').has('trpg')).toBe(true);

    // Map-shaped instances.json is also supported
    const mapScopes = extractAvailableScopes(
      {
        'game/instances.json': {
          a: { game: 'jp_classroom', status: 'active' },
          b: { game: 'old_mode', status: 'ended' },
        },
      },
      'chat',
    );
    expect(mapScopes).toEqual(['global', 'jp_classroom']);
  });

  it('computes accurate UTF-8 byte lengths for ASCII, CJK, and multi-byte chars', () => {
    expect(utf8ByteLength('')).toBe(0);
    expect(utf8ByteLength('abc')).toBe(3);
    expect(utf8ByteLength('规则')).toBe(6);
    expect(utf8ByteLength('规'.repeat(160))).toBe(480);
    expect(utf8ByteLength('规'.repeat(200))).toBe(600);
    expect(utf8ByteLength('规'.repeat(201))).toBe(603);
    expect(RULE_TEXT_MAX_BYTES).toBe(600);
    expect(RULE_TEXT_WARN_BYTES).toBe(480);
    expect(RULE_REASON_MAX_CHARS).toBe(200);
  });

  it('extracts RULE_TOMBSTONE_CONFLICT details cleanly', () => {
    const err = new RpcError('RULE_TOMBSTONE_CONFLICT', 'conflicts', {
      tombstone_id: 'R2',
      tombstone_text: '禁止剧透',
    });
    expect(extractTombstoneConflict(err)).toEqual({ id: 'R2', text: '禁止剧透' });
    expect(extractTombstoneConflict(new RpcError('BAD_REQUEST', 'bad'))).toBeNull();
    expect(extractTombstoneConflict(new Error('other'))).toBeNull();
  });

  it('formats scope labels across zh-CN, en, and ja', () => {
    setUiLanguage('zh-CN');
    expect(formatScopeLabel('global')).toBe('全会话通用');
    expect(formatScopeLabel('trpg')).toBe('桌面跑团');
    expect(formatScopeLabel('custom_scope')).toBe('custom_scope');

    setUiLanguage('en');
    expect(formatScopeLabel('global')).toBe('Session-wide');
    expect(formatScopeLabel('trpg')).toBe('Tabletop RPG');

    setUiLanguage('ja');
    expect(formatScopeLabel('global')).toBe('セッション共通');
    expect(formatScopeLabel('trpg')).toBe('テーブルトークRPG');
  });
});

describe('client rulesUpdate & store patching & RpcError details', () => {
  it('immediately patches stateFiles[sid]["game/rules.json"] on rules.update.result and stays consistent on state.sync', async () => {
    const rule1: RuleRecord = { id: 'R1', version: 1, scope: 'global', status: 'active', text: '简洁回答', pinned: false };
    const rpc = vi.fn(async () =>
      makeEnvelope('rules.update.result', {
        ok: true,
        session_id: 's1',
        action: 'add',
        rule: rule1,
        rules: [rule1],
        counter: 1,
      }),
    );
    __test.setSocket({ send: vi.fn(), stop: vi.fn(), rpc } as unknown as KesokuSocket);

    const res = await kesoku.rulesUpdate({ session_id: 's1', action: 'add', text: '简洁回答', scope: 'global' });
    expect(res.ok).toBe(true);
    expect(rpc).toHaveBeenCalledWith(
      'rules.update',
      { session_id: 's1', action: 'add', text: '简洁回答', scope: 'global' },
      { session_id: 's1' },
    );

    // Zero-lag local patch before state.sync arrives
    expect(useStore.getState().stateFiles.s1?.['game/rules.json']).toEqual({
      counter: 1,
      rules: [rule1],
    });

    // Subsequent state.sync keeps store consistent
    const rule1Pinned: RuleRecord = { ...rule1, pinned: true };
    actions.applySessionEvent(
      's1',
      'state.sync',
      { files: { 'game/rules.json': { counter: 1, rules: [rule1Pinned] } }, removed: [], staging_rev: 2 },
      2,
    );
    expect(parseHouseRules(useStore.getState().stateFiles.s1).active[0]?.pinned).toBe(true);
  });

  it('propagates error.details onto RpcError from KesokuSocket', async () => {
    const sock = new KesokuSocket({
      url: 'wss://test.invalid',
      getToken: async () => 'tok',
      client: { platform: 'web', version: '0.1.0', locale: 'zh-CN' },
      onEnvelope: () => {},
      onStatus: () => {},
      WebSocketImpl: FakeWS as unknown as typeof WebSocket,
    });
    sock.start();
    await Promise.resolve();
    const ws = FakeWS.instances[0]!;
    ws.open();
    const hello = JSON.parse(ws.sent[0]!) as { id: string };
    ws.recv(makeEnvelope('auth.ok', { device_id: 'dev_1', engine_online: true, server_ts: 1 }, { reply_to: hello.id }));

    const pending = sock.rpc('rules.update', { session_id: 's1', action: 'add', text: '禁止剧透' });
    const reqFrame = JSON.parse(ws.sent[ws.sent.length - 1]!) as { id: string };
    ws.recv(
      makeEnvelope(
        'error',
        {
          code: 'RULE_TOMBSTONE_CONFLICT',
          message: 'conflicts with R2',
          details: { tombstone_id: 'R2', tombstone_text: '禁止剧透' },
        },
        { reply_to: reqFrame.id },
      ),
    );

    await expect(pending).rejects.toMatchObject({
      name: 'RpcError',
      code: 'RULE_TOMBSTONE_CONFLICT',
      details: { tombstone_id: 'R2', tombstone_text: '禁止剧透' },
    });
    sock.stop();
  });

  it('enforces per-session single-flight lock on kesoku.rulesUpdate and clears it on stop()', async () => {
    const resolvers: Array<() => void> = [];
    const rule1: RuleRecord = { id: 'R1', version: 1, scope: 'global', status: 'active', text: '单飞测试', pinned: false };
    const rpc = vi.fn(
      () =>
        new Promise<ReturnType<typeof makeEnvelope>>((resolve) => {
          resolvers.push(() =>
            resolve(
              makeEnvelope('rules.update.result', {
                ok: true,
                session_id: 's1',
                action: 'add',
                rule: rule1,
                rules: [rule1],
                counter: 1,
              }),
            ),
          );
        }),
    );
    __test.setSocket({ send: vi.fn(), stop: vi.fn(), rpc } as unknown as KesokuSocket);

    const first = kesoku.rulesUpdate({ session_id: 's1', action: 'add', text: '单飞测试', scope: 'global' });
    await expect(
      kesoku.rulesUpdate({ session_id: 's1', action: 'add', text: '单飞测试', scope: 'global' }),
    ).rejects.toMatchObject({ name: 'RpcError', code: 'RULES_UPDATE_IN_FLIGHT' });
    expect(rpc).toHaveBeenCalledTimes(1);

    // Different session can run concurrently without interference.
    const other = kesoku.rulesUpdate({ session_id: 's2', action: 'add', text: '独立会话', scope: 'global' });
    expect(rpc).toHaveBeenCalledTimes(2);

    resolvers.shift()?.();
    resolvers.shift()?.();
    await Promise.all([first, other]);
    expect(__test.inFlightRulesMutations.size).toBe(0);

    // Rejection releases the per-session lock so subsequent calls succeed cleanly.
    rpc.mockRejectedValueOnce(new RpcError('INTERNAL', 'transient error'));
    await expect(
      kesoku.rulesUpdate({ session_id: 's1', action: 'pin', rule_id: 'R1', pinned: true }),
    ).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(__test.inFlightRulesMutations.size).toBe(0);

    // stop() clears any stuck in-flight map entries.
    void kesoku.rulesUpdate({ session_id: 's1', action: 'pin', rule_id: 'R1', pinned: true }).catch(() => {});
    expect(__test.inFlightRulesMutations.has('s1')).toBe(true);
    kesoku.stop();
    expect(__test.inFlightRulesMutations.size).toBe(0);
  });
});
