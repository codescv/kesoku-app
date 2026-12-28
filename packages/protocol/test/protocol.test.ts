import { describe, expect, it } from 'vitest';
import {
  ClientToEngine,
  DEFAULT_MEMORY_POLICIES,
  ERROR_CODES,
  EngineToClient,
  EngineToRelay,
  LIMITS,
  LexTokenSchema,
  LexWordSchema,
  MODE_IDS,
  MediaPutHeaderSchema,
  RelayToEngine,
  RuleRecordSchema,
  SEQ_EVENT_TYPES,
  SegmentSchema,
  b64urlDecode,
  b64urlEncode,
  decodeClaims,
  encodeClaims,
  makeEnvelope,
  newId,
  parseEnvelope,
  splitDeviceToken,
  ulid,
  validatePayload,
} from '../src';

describe('envelope', () => {
  it('builds a V1 envelope with optional header fields', () => {
    const env = makeEnvelope('stream.delta', { turn_id: 't', round_id: 0, offset: 0, delta: 'a' }, { session_id: 's1', seq: 3, reply_to: 'req_1' });
    expect(env.v).toBe(1);
    expect(env.type).toBe('stream.delta');
    expect(env.id).toMatch(/^evt_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(env.session_id).toBe('s1');
    expect(env.seq).toBe(3);
    expect(env.reply_to).toBe('req_1');
    expect(typeof env.ts).toBe('number');
  });

  it('omits undefined optional fields', () => {
    const env = makeEnvelope('ping', {});
    expect(Object.keys(env).sort()).toEqual(['id', 'payload', 'ts', 'type', 'v']);
  });

  it('parses valid frames and rejects invalid ones', () => {
    const raw = JSON.stringify(makeEnvelope('ping', {}));
    expect(parseEnvelope(raw).ok).toBe(true);
    expect(parseEnvelope('{not json').ok).toBe(false);
    expect(parseEnvelope(JSON.stringify({ v: 2, type: 'x', id: 'a', ts: 1, payload: {} })).ok).toBe(false);
    expect(parseEnvelope(JSON.stringify({ v: 1, type: 'x', id: 'a', ts: 1, seq: -1, payload: {} })).ok).toBe(false);
    expect(parseEnvelope('x'.repeat(100), 10).ok).toBe(false);
  });

  it('defaults payload to {} and keeps device_id', () => {
    const r = parseEnvelope(JSON.stringify({ v: 1, type: 'x', id: 'a', ts: 1, device_id: 'dev_abcdefghijk' }));
    expect(r.ok && r.envelope.payload).toEqual({});
    expect(r.ok && r.envelope.device_id).toBe('dev_abcdefghijk');
  });

  it('ulids are time sortable and unique', () => {
    const a = ulid(1_000);
    const b = ulid(2_000);
    expect(a < b).toBe(true);
    const ids = new Set(Array.from({ length: 500 }, () => newId()));
    expect(ids.size).toBe(500);
  });
});

describe('constants', () => {
  it('has 8 modes with chat=full and the other 7 confirm_only', () => {
    expect(MODE_IDS).toHaveLength(8);
    expect(DEFAULT_MEMORY_POLICIES.chat).toBe('full');
    for (const m of MODE_IDS.filter((x) => x !== 'chat')) expect(DEFAULT_MEMORY_POLICIES[m]).toBe('confirm_only');
  });
  it('seq types exclude volatile stream events', () => {
    expect(SEQ_EVENT_TYPES).not.toContain('stream.delta');
    expect(SEQ_EVENT_TYPES).not.toContain('stream.clear');
    expect(SEQ_EVENT_TYPES).toContain('memory.proposal');
  });
});

describe('client → engine payloads', () => {
  it('validates message.send and defaults attachments', () => {
    const r = validatePayload(ClientToEngine, 'message.send', { client_msg_id: 'c1', session_id: 's1', text: 'hi' });
    expect(r?.ok).toBe(true);
    expect(r && r.ok && (r.data as { attachments: unknown[] }).attachments).toEqual([]);
  });
  it('validates message.send optional picked_choices (1..20 strings)', () => {
    const ok = validatePayload(ClientToEngine, 'message.send', {
      client_msg_id: 'c1',
      session_id: 's1',
      text: '选择：A；B\n\nnote',
      reply_to_question: 'q1',
      picked_choices: ['A', 'B'],
    });
    expect(ok?.ok).toBe(true);
    expect(ok && ok.ok && (ok.data as { picked_choices?: string[] }).picked_choices).toEqual(['A', 'B']);
    expect(
      validatePayload(ClientToEngine, 'message.send', {
        client_msg_id: 'c1',
        session_id: 's1',
        text: 'x',
        picked_choices: [],
      })?.ok,
    ).toBe(false);
    expect(
      validatePayload(ClientToEngine, 'message.send', {
        client_msg_id: 'c1',
        session_id: 's1',
        text: 'x',
        picked_choices: Array.from({ length: 21 }, (_, i) => `c${i}`),
      })?.ok,
    ).toBe(false);
  });
  it('rejects unknown llm_override keys', () => {
    const r = validatePayload(ClientToEngine, 'message.send', { client_msg_id: 'c1', session_id: 's1', text: 'hi', llm_override: { model_name: 'x', evil: 1 } });
    expect(r?.ok).toBe(false);
  });
  it('memory.policy.set requires a valid mode slug and one of three policies', () => {
    expect(validatePayload(ClientToEngine, 'memory.policy.set', { mode_id: 'galgame', memory_policy: 'isolated' })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'memory.policy.set', { mode_id: 'custom_mode_1', memory_policy: 'full' })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'memory.policy.set', { mode_id: '../bad', memory_policy: 'full' })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'memory.policy.set', { mode_id: 'chat', memory_policy: 'real_facts_only' })?.ok).toBe(false);
  });
  it('persona.upsert enforces role_id and limits', () => {
    const base = { display_name: '飞鸟', tagline: '', intro_md: '', preferences_md: '' };
    expect(validatePayload(ClientToEngine, 'persona.upsert', { ...base, role_id: 'asuka' })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'persona.upsert', { ...base, role_id: '../x' })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'persona.upsert', { ...base, display_name: 'x'.repeat(33) })?.ok).toBe(false);
  });
  it('avatar.generate accepts server-configured style slugs and rejects malformed slugs or invalid count', () => {
    const p = { target_type: 'role', target_id: 'asuka', source_object: 'media/avatar/x.png', style_preset: 'pixel' };
    expect(validatePayload(ClientToEngine, 'avatar.generate', p)?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'avatar.generate', { ...p, style_preset: 'oil_painting' })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'avatar.generate', { ...p, style_preset: 'Bad Style!' })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'avatar.generate', { ...p, count: 8 })?.ok).toBe(false);
  });
  it('mode.defaults.get.result accepts optional engine_config', () => {
    const ok = validatePayload(EngineToClient, 'mode.defaults.get.result', {
      defaults: {},
      engine_config: {
        models: [{ model_name: 'gemini-helium', llm: 'gemini', label: 'Helium', short_label: 'Helium', thinking_levels: ['minimal', 'low', 'medium', 'high'] }],
        default_role: 'asuka',
        avatar_style_presets: ['anime_clean', 'oil_painting'],
        voice_presets: [{ id: 'cherry', label: 'Cherry' }],
        modes: [{ id: 'chat', title: 'Chat', prefs_schema: {} }, { id: 'english_coach', title: 'English Coach' }],
        limits: { RULE_TEXT_MAX_BYTES: 800 },
      },
    });
    expect(ok?.ok).toBe(true);
  });
  it('avatar.generate may omit source_object (regenerate from the existing original image)', () => {
    const p = { target_type: 'role', target_id: 'asuka', style_preset: 'pixel' };
    expect(validatePayload(ClientToEngine, 'avatar.generate', p)?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'avatar.generate', { ...p, source_object: '' })?.ok).toBe(false);
  });
  it('user_profile.put accepts profile_md (with or without legacy bio)', () => {
    expect(validatePayload(ClientToEngine, 'user_profile.put', { nickname: '小张', profile_md: '## 基本信息\n- 工程师', cameo_opt_in: false })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'user_profile.put', { nickname: '小张', bio: '工程师', cameo_opt_in: false })?.ok).toBe(true);
    expect(validatePayload(EngineToClient, 'user_profile.get.result', { nickname: '小张', bio: '', profile_md: '## 基本信息\n- 工程师', cameo_opt_in: false, avatar_rev: 0 })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'media.info', { session_id: 's1', ref: 'scene_01.png' })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'media.info', { ref: 'characters/g/a.png' })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'media.info', { ref: '' })?.ok).toBe(false);
    expect(
      validatePayload(EngineToClient, 'media.info.result', {
        ok: true,
        available: true,
        reconstructed: false,
        ref: 'scene_01.png',
        file: { name: 'scene_01.png', mime: 'image/png', bytes: 1024, width: 1280, height: 720 },
        model: 'image-gen-test',
        enhanced: true,
        prompt_format: 'json',
        final_prompt: '{"art_style":"watercolor"}',
        refs: [{ index: 1, name: 'Alice', ref_kind: 'base', file: 'a.jpg', ref: 'characters/g/a.jpg' }],
        cast: [{ name: 'Alice', has_ref: true, mascot: false, outfit: 'jacket' }],
      })?.ok,
    ).toBe(true);
    expect(
      validatePayload(EngineToClient, 'media.info.result', {
        ok: true,
        available: false,
        ref: 'photo.jpg',
        file: { name: 'photo.jpg', mime: 'image/jpeg', bytes: 512 },
      })?.ok,
    ).toBe(true);
  });
  it('returns null for unknown types', () => {
    expect(validatePayload(ClientToEngine, 'nope', {})).toBeNull();
  });
});

describe('engine → client payloads', () => {
  it('validates message.final with all segment kinds', () => {
    const segs = [
      { type: 'text', markdown: 'hi' },
      { type: 'bilingual', ja_plain: '今日は', zh: '今天', ruby_parts: [{ base: '今日', rt: 'きょう' }, { base: 'は' }], voice: { placeholder_id: 'p1' } },
      { type: 'question', prompt: '?', choices: ['A', 'B'], multi: false },
      { type: 'details', title: 't', body_markdown: 'b' },
      { type: 'file', ref: 'x.png', placeholder_id: 'p2' },
      { type: 'voice', placeholder_id: 'p3' },
      { type: 'card', kind: 'order_card', data: { items: [] }, media: { photo: 'p4' } },
    ];
    const r = validatePayload(EngineToClient, 'message.final', { message_id: 'm', turn_id: 't', segments: segs, raw_markdown: '', ts: 1 });
    expect(r?.ok).toBe(true);
  });
  it('rejects unknown segment types', () => {
    expect(SegmentSchema.safeParse({ type: 'html', html: '<b>' }).success).toBe(false);
  });
  it('question choice_items accept optional badge / badge_tone / mutex_group, and unknown tones never fail parsing', () => {
    const seg = {
      type: 'question',
      prompt: 'plan',
      multi: true,
      choices: ['a', 'b', 'c'],
      choice_items: [
        { value: 'a', badge: 'Recommended', badge_tone: 'primary', mutex_group: 'stance' },
        { value: 'b', badge: 'Risky', badge_tone: 'sparkly-unknown-tone', mutex_group: 'stance', group: 'G' },
        { value: 'c' },
      ],
    };
    const r = SegmentSchema.safeParse(seg);
    expect(r.success).toBe(true);
    const items = r.success ? (r.data as { choice_items?: Array<Record<string, unknown>> }).choice_items : undefined;
    expect(items?.[0]).toMatchObject({ badge: 'Recommended', badge_tone: 'primary', mutex_group: 'stance' });
    expect(items?.[1]).toMatchObject({ badge_tone: 'sparkly-unknown-tone', mutex_group: 'stance', group: 'G' });
    expect(items?.[2]).toEqual({ value: 'c' });
    // Wrong types are still rejected (the fields are optional strings, not free-form).
    expect(SegmentSchema.safeParse({ ...seg, choice_items: [{ value: 'a', badge: 3 }] }).success).toBe(false);
    expect(SegmentSchema.safeParse({ ...seg, choice_items: [{ value: 'a', mutex_group: ['x'] }] }).success).toBe(false);
  });
  it('validates stream.delta offsets as non-negative ints', () => {
    expect(validatePayload(EngineToClient, 'stream.delta', { turn_id: 't', round_id: 1, offset: 5, delta: 'x' })?.ok).toBe(true);
    expect(validatePayload(EngineToClient, 'stream.delta', { turn_id: 't', round_id: 1, offset: -1, delta: 'x' })?.ok).toBe(false);
  });
  it('validates memory.policy.list.result and proposals', () => {
    expect(validatePayload(EngineToClient, 'memory.policy.list.result', { policies: { ...DEFAULT_MEMORY_POLICIES }, defaults: { ...DEFAULT_MEMORY_POLICIES }, updated_at: 1 })?.ok).toBe(true);
    expect(
      validatePayload(EngineToClient, 'memory.proposal', { proposal_id: 'p', session_id: 's', source_mode: 'jp_classroom', ops: [{ file: 'user/profile.md', section: '', text: '大阪出差', tags: [] }], expires_at: 2 })?.ok,
    ).toBe(true);
  });
  it('session.snapshot defaults', () => {
    const r = validatePayload(EngineToClient, 'session.snapshot', { session: { session_id: 's', updated_at: 1 }, head_seq: 0 });
    expect(r?.ok).toBe(true);
  });
  it('validates message.user and MessageRecord optional picked_choices & reply_to_question', () => {
    const u = validatePayload(EngineToClient, 'message.user', {
      message_id: 'u1',
      text: '选择：A；B\n\nnote',
      ts: 1,
      reply_to_question: 'q1',
      picked_choices: ['A', 'B'],
    });
    expect(u?.ok).toBe(true);
    expect(u && u.ok && (u.data as { picked_choices?: string[]; reply_to_question?: string })).toMatchObject({
      reply_to_question: 'q1',
      picked_choices: ['A', 'B'],
    });

    const snap = validatePayload(EngineToClient, 'session.snapshot', {
      session: { session_id: 's', updated_at: 1 },
      head_seq: 2,
      last_messages: [
        {
          message_id: 'u1',
          role: 'user',
          ts: 1,
          text: '选择：A；B',
          reply_to_question: 'q1',
          picked_choices: ['A', 'B'],
        },
      ],
    });
    expect(snap?.ok).toBe(true);
    const msgs = snap && snap.ok ? (snap.data as { last_messages: Array<{ picked_choices?: string[]; reply_to_question?: string }> }).last_messages : [];
    expect(msgs[0]).toMatchObject({ reply_to_question: 'q1', picked_choices: ['A', 'B'] });
  });
  it('file / voice segments and bilingual voice refs accept an optional server-confirmed pending flag', () => {
    const file = SegmentSchema.safeParse({ type: 'file', ref: 'cg.png', placeholder_id: 'p1', pending: true });
    expect(file.success && (file.data as { pending?: boolean }).pending).toBe(true);
    const voice = SegmentSchema.safeParse({ type: 'voice', ref: 'line.wav', pending: true });
    expect(voice.success && (voice.data as { pending?: boolean }).pending).toBe(true);
    const bi = SegmentSchema.safeParse({ type: 'bilingual', ja_plain: 'はい', zh: '是', voice: { ref: 'bi.wav', pending: true } });
    expect(bi.success && (bi.data as { voice?: { pending?: boolean } }).voice?.pending).toBe(true);
    expect(SegmentSchema.safeParse({ type: 'file', ref: 'cg.png' }).success).toBe(true);
    expect(SegmentSchema.safeParse({ type: 'file', ref: 'cg.png', pending: 'yes' }).success).toBe(false);
    expect(SegmentSchema.safeParse({ type: 'bilingual', ja_plain: 'a', zh: 'b', voice: { ref: 'x', pending: 1 } }).success).toBe(false);
  });
  it('media.pending / media.failed carry an optional ref', () => {
    const pending = validatePayload(EngineToClient, 'media.pending', { placeholder_id: 'p', message_id: 'm', kind: 'file', label: 'cg.png', ref: 'cg.png' });
    expect(pending?.ok && (pending.data as { ref?: string }).ref).toBe('cg.png');
    const failed = validatePayload(EngineToClient, 'media.failed', { placeholder_id: 'p', reason: 'quota', ref: 'cg.png' });
    expect(failed?.ok && (failed.data as { ref?: string }).ref).toBe('cg.png');
    expect(validatePayload(EngineToClient, 'media.pending', { placeholder_id: 'p', kind: 'file' })?.ok).toBe(true);
    expect(validatePayload(EngineToClient, 'media.failed', { placeholder_id: 'p' })?.ok).toBe(true);
    expect(validatePayload(EngineToClient, 'media.failed', { placeholder_id: 'p', ref: 3 })?.ok).toBe(false);
  });
});

describe('relay ⇄ engine', () => {
  it('engine.hello accepts int or string boot ids', () => {
    expect(validatePayload(EngineToRelay, 'engine.hello', { boot_id: 1763100000000, conn_seq: 1 })?.ok).toBe(true);
    expect(validatePayload(EngineToRelay, 'engine.hello', { boot_id: '0001763100000000-ab', conn_seq: 0 })?.ok).toBe(true);
  });
  it('pair.offer requires a sha256 hex hash', () => {
    expect(validatePayload(EngineToRelay, 'pair.offer', { code_hash: 'a'.repeat(64), salt: 'b'.repeat(32), expires_at: 1 })?.ok).toBe(true);
    expect(validatePayload(EngineToRelay, 'pair.offer', { code_hash: 'zz', salt: 'b'.repeat(32), expires_at: 1 })?.ok).toBe(false);
  });
  it('media ticket / sign replies', () => {
    expect(validatePayload(RelayToEngine, 'media.ticket.ok', { object: 'o', put_url: 'u', expires_at: 1, max_bytes: 2, get_url: 'g', get_expires_at: 3 })?.ok).toBe(true);
    expect(validatePayload(RelayToEngine, 'media.signed', { object: 'o', url: 'u', expires_at: 1, issued_device_id: 'dev_x' })?.ok).toBe(true);
    expect(MediaPutHeaderSchema.safeParse({ v: 1, type: 'media.put', id: 'x', mime: 'image/webp', purpose: 'avatar_candidate', index: 2 }).success).toBe(true);
  });
});

describe('device token format', () => {
  it('round-trips claims and base64url', () => {
    const body = encodeClaims({ device_id: 'dev_0123456789AB', issued_at: 1763100000, kind: 'pair' });
    expect(decodeClaims(body)).toEqual({ device_id: 'dev_0123456789AB', issued_at: 1763100000, kind: 'pair' });
    const bytes = new TextEncoder().encode(body);
    expect(new TextDecoder().decode(b64urlDecode(b64urlEncode(bytes)))).toBe(body);
  });
  it('splits valid tokens and rejects malformed', () => {
    const body = encodeClaims({ device_id: 'dev_0123456789AB', issued_at: 1, kind: 'google' });
    const tok = `kdt1.${b64urlEncode(new TextEncoder().encode(body))}.${b64urlEncode(new Uint8Array(32))}`;
    expect(splitDeviceToken(tok)?.claims.kind).toBe('google');
    expect(splitDeviceToken('kdt2.a.b')).toBeNull();
    expect(splitDeviceToken('kdt1.@@@.b')).toBeNull();
    expect(decodeClaims('dev_x|1|root')).toBeNull();
  });

  it('google claims bind a lower-cased email as a 4th field; pair stays 3-part', () => {
    const g = encodeClaims({ device_id: 'dev_0123456789AB', issued_at: 1763100000.9, kind: 'google', email: ' Owner@Example.com ' });
    expect(g).toBe('dev_0123456789AB|1763100000|google|owner@example.com');
    expect(decodeClaims(g)).toEqual({ device_id: 'dev_0123456789AB', issued_at: 1763100000, kind: 'google', email: 'owner@example.com' });
    // `email` is ignored for pair tokens (backward-compatible 3-part body).
    const p = encodeClaims({ device_id: 'dev_0123456789AB', issued_at: 1763100000, kind: 'pair', email: 'x@example.com' });
    expect(p).toBe('dev_0123456789AB|1763100000|pair');
    expect(decodeClaims(p)).toEqual({ device_id: 'dev_0123456789AB', issued_at: 1763100000, kind: 'pair' });
    // Legacy 3-part google bodies still decode.
    expect(decodeClaims('dev_0123456789AB|1|google')).toEqual({ device_id: 'dev_0123456789AB', issued_at: 1, kind: 'google' });
  });

  it('rejects malformed 4-part bodies', () => {
    expect(decodeClaims('dev_0123456789AB|1|pair|owner@example.com')).toBeNull();
    expect(decodeClaims('dev_0123456789AB|1|google|')).toBeNull();
    expect(decodeClaims('dev_0123456789AB|1|google|not-an-email')).toBeNull();
    expect(decodeClaims(`dev_0123456789AB|1|google|${'a'.repeat(250)}@x.io`)).toBeNull();
    expect(decodeClaims('dev_0123456789AB|1|google|a@b.c|extra')).toBeNull();
  });

  it('splits 4-part google tokens and allows longer tokens up to 768 chars', () => {
    const email = `${'a'.repeat(200)}@example.com`;
    const body = encodeClaims({ device_id: 'dev_0123456789AB', issued_at: 1, kind: 'google', email });
    const tok = `kdt1.${b64urlEncode(new TextEncoder().encode(body))}.${'A'.repeat(43)}`;
    expect(tok.length).toBeGreaterThan(300);
    expect(splitDeviceToken(tok)?.claims).toEqual({ device_id: 'dev_0123456789AB', issued_at: 1, kind: 'google', email });
    expect(splitDeviceToken(`kdt1.${'A'.repeat(800)}.B`)).toBeNull();
  });
});

describe('workspace CRUD frames', () => {
  it('validates write/mkdir/delete/download requests (path, not rel_path)', () => {
    expect(ClientToEngine['workspace.write'].safeParse({ path: 'a.md', content: '' }).success).toBe(true);
    expect(ClientToEngine['workspace.write'].safeParse({ path: 'b.bin', base64: 'AAAA', overwrite: true }).success).toBe(true);
    expect(ClientToEngine['workspace.write'].safeParse({ path: '' }).success).toBe(false);
    expect(ClientToEngine['workspace.write'].safeParse({ path: 'x'.repeat(401) }).success).toBe(false);
    expect(ClientToEngine['workspace.write'].safeParse({ path: 'b.bin', base64: 'AAAA', append: true }).success).toBe(true);
    expect(ClientToEngine['workspace.write'].safeParse({ path: 'a.json', content: '{}', expected_sha256: 'a'.repeat(64) }).success).toBe(true);
    expect(ClientToEngine['workspace.write'].safeParse({ path: 'a.json', content: '{}', expected_sha256: null }).success).toBe(true);
    expect(ClientToEngine['workspace.write'].safeParse({ path: 'a.json', content: '{}', expected_sha256: 'not-a-sha' }).success).toBe(false);
    expect(ClientToEngine['workspace.mkdir'].safeParse({ path: 'dir' }).success).toBe(true);
    expect(ClientToEngine['workspace.delete'].safeParse({ rel_path: 'dir' }).success).toBe(false);
    expect(ClientToEngine['workspace.download'].safeParse({ path: 'a.png' }).success).toBe(true);
  });

  it('parses CRUD results, CAS conflict results, workspace_id, and optional fields', () => {
    expect(EngineToClient['workspace.write.result'].safeParse({ path: 'a.md', name: 'a.md', size: 0, mtime: 1, kind: 'text' }).success).toBe(true);
    expect(EngineToClient['workspace.write.result'].safeParse({ path: 'a.json', name: 'a.json', size: 2, sha256: 'b'.repeat(64), cas: true }).success).toBe(true);
    expect(EngineToClient['workspace.write.result'].safeParse({ conflict: true, cas: true, path: 'a.json', sha256: 'c'.repeat(64), mtime: 123 }).success).toBe(true);
    expect(
      EngineToClient['workspace.list.result'].safeParse({
        rel_path: '',
        awd_name: 'band',
        workspace_id: 'ws_1234',
        workspace_cas: true,
        entries: [{ name: 'a.json', rel_path: 'a.json', kind: 'file', size: 10, updated_at: 1, bytes: 10, mtime: 1 }],
      }).success,
    ).toBe(true);
    expect(EngineToClient['workspace.mkdir.result'].safeParse({ path: 'd', name: 'd', kind: 'dir' }).success).toBe(true);
    expect(EngineToClient['workspace.delete.result'].safeParse({ path: 'd', deleted: true }).success).toBe(true);
    expect(EngineToClient['workspace.download.result'].safeParse({ path: 'a', name: 'a', size: 1, mime_type: 'text/plain', base64: 'YQ==' }).success).toBe(true);
    expect(EngineToClient['workspace.download.result'].safeParse({ path: 'a', name: 'a', size: 9e5, mime_type: 'image/png', url: 'https://x/y', object: 'o', expires_at: 1 }).success).toBe(true);
    const read = EngineToClient['workspace.read.result'].parse({ rel_path: 'a', name: 'a', kind: 'text', bytes: 1, mtime: 12, sha256: 'd'.repeat(64), mime: 'text/plain', writable: true });
    expect(read.writable).toBe(true);
    expect(read.sha256).toBe('d'.repeat(64));
  });
});

describe('roster editor & mode defaults frames', () => {
  it('mirrors the 4 KiB MODE_PREFS_MAX_BYTES limit for custom casting policies', () => {
    expect(LIMITS.MODE_PREFS_MAX_BYTES).toBe(4096);
  });

  it('validates mode.defaults.get / set requests and results', () => {
    expect(validatePayload(ClientToEngine, 'mode.defaults.get', {})?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'mode.defaults.get', { mode_id: 'story_theater' })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'mode.defaults.get', { mode_id: 'custom_mode_1' })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'mode.defaults.get', { mode_id: '../bad' })?.ok).toBe(false);

    expect(validatePayload(ClientToEngine, 'mode.defaults.set', { mode_id: 'story_theater', prefs: { casting_policy: 'ask_all' } })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'mode.defaults.set', { mode_id: 'Bad Mode!', prefs: {} })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'mode.defaults.set', { mode_id: 'story_theater' })?.ok).toBe(false);

    expect(
      validatePayload(EngineToClient, 'mode.defaults.get.result', {
        defaults: { story_theater: { casting_policy: 'auto_random' } },
      })?.ok,
    ).toBe(true);
    expect(
      validatePayload(EngineToClient, 'mode.defaults.get.result', {
        defaults: { story_theater: { casting_policy: 'auto_random' } },
        default_llm: { llm: 'gemini', model_name: 'gemini-4-neon', thinking_level: 'low', stream: true },
        mode_default_llms: {
          translator: { llm: 'gemini', model_name: 'gemini-4-neon', thinking_level: 'minimal', stream: true },
        },
      })?.ok,
    ).toBe(true);
    expect(
      validatePayload(EngineToClient, 'mode.defaults.get.result', {
        defaults: {},
        default_llm: null,
      })?.ok,
    ).toBe(true);
    expect(
      validatePayload(ClientToEngine, 'session.create', {
        role: 'asuka',
        mode: 'chat',
        llm_override: { llm: 'claude', model_name: 'claude-sonnet-5-5', thinking_level: 'medium', stream: true },
      })?.ok,
    ).toBe(true);
    expect(
      validatePayload(ClientToEngine, 'session.create', {
        role: 'asuka',
        llm_override: { model_name: 'gemini-4-neon', bogus: 1 },
      })?.ok,
    ).toBe(false);
    expect(
      validatePayload(EngineToClient, 'session.snapshot', {
        session: { session_id: 's1', updated_at: 1_700_000_000 },
        head_seq: 0,
        default_llm: { llm: 'gemini', model_name: 'gemini-4-neon', thinking_level: 'low', stream: true },
        mode_default_llms: {
          translator: { llm: 'gemini', model_name: 'gemini-4-neon', thinking_level: 'low', stream: true },
        },
      })?.ok,
    ).toBe(true);
    expect(
      validatePayload(EngineToClient, 'mode.defaults.set.result', {
        mode_id: 'story_theater',
        prefs: { casting_policy: 'manual_only' },
      })?.ok,
    ).toBe(true);
  });

  it('validates character.list and roster.update requests and results', () => {
    expect(validatePayload(ClientToEngine, 'character.list', {})?.ok).toBe(true);
    expect(
      validatePayload(EngineToClient, 'character.list.result', {
        characters: [
          { name: '林霜', ref: 'lin_shuang', aliases: ['霜儿'], group: '原创角色', avatar: 'characters/group_a/lin.png' },
          { name: '陈默', ref: 'chen_mo' },
        ],
      })?.ok,
    ).toBe(true);

    expect(
      validatePayload(ClientToEngine, 'roster.update', {
        session_id: 's1',
        key: '角色甲',
        ref: 'lin_shuang',
        prompt: '银发披肩、身披玄色披风的旅人',
        fusion: true,
        transform_prompt: '化作雪白灵狐的幻形姿态',
      })?.ok,
    ).toBe(true);
    expect(validatePayload(ClientToEngine, 'roster.update', { session_id: 's1', key: '角色甲', ref: '' })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'roster.update', { session_id: '', key: '角色甲', ref: 'x' })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'roster.update', { session_id: 's1', key: '' })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'roster.update', { session_id: 's1', key: 'k'.repeat(121) })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'roster.update', { session_id: 's1', key: '角色甲', ref: 'r'.repeat(161) })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'roster.update', { session_id: 's1', key: '角色甲', prompt: 'p'.repeat(2001) })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'roster.update', { session_id: 's1', key: '角色甲', transform_prompt: 't'.repeat(2001) })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'roster.update', { session_id: 's1', key: '角色甲', fusion: 'yes' })?.ok).toBe(false);

    expect(
      validatePayload(EngineToClient, 'roster.update.result', {
        session_id: 's1',
        key: '角色甲',
        member: { name: '角色甲', ref: 'lin_shuang', fusion: true, base_appearance: { ref: 'lin_shuang', prompt: '描述' } },
      })?.ok,
    ).toBe(true);

    expect(validatePayload(ClientToEngine, 'roster.delete', { session_id: 's1', key: '角色甲' })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'roster.delete', { session_id: '', key: '角色甲' })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'roster.delete', { session_id: 's1', key: '' })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'roster.delete', { session_id: 's1', key: 'k'.repeat(121) })?.ok).toBe(false);
    expect(
      validatePayload(EngineToClient, 'roster.delete.result', {
        ok: true,
        session_id: 's1',
        key: '角色甲',
        deleted: true,
      })?.ok,
    ).toBe(true);
  });

  it('validates party.update requests and results', () => {
    expect(validatePayload(ClientToEngine, 'party.update', { session_id: 's1', action: 'deploy', member: '替补甲' })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'party.update', { session_id: 's1', action: 'bench', member: '队友甲', to_role: 'support' })?.ok).toBe(true);
    expect(
      validatePayload(ClientToEngine, 'party.update', {
        session_id: 's1',
        action: 'swap',
        member: '替补甲',
        replace_member: '队友甲',
        to_role: 'reserve',
      })?.ok,
    ).toBe(true);

    expect(validatePayload(ClientToEngine, 'party.update', { session_id: 's1', action: 'swap', member: '替补甲' })?.ok).toBe(false);
    expect(
      validatePayload(ClientToEngine, 'party.update', {
        session_id: 's1',
        action: 'swap',
        member: '队友甲',
        replace_member: '队友甲',
      })?.ok,
    ).toBe(false);
    expect(validatePayload(ClientToEngine, 'party.update', { session_id: 's1', action: 'deploy', member: '' })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'party.update', { session_id: 's1', action: 'deploy', member: 'm'.repeat(121) })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'party.update', { session_id: 's1', action: 'other', member: '队友甲' })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'party.update', { session_id: 's1', action: 'bench', member: '队友甲', to_role: 'active' })?.ok).toBe(false);

    expect(
      validatePayload(EngineToClient, 'party.update.result', {
        ok: true,
        session_id: 's1',
        members: { 主角: { role: 'player' }, 替补甲: { role: 'active' } },
        active_party: ['主角', '替补甲'],
        reserve_party: ['队友甲'],
        support_party: [],
      })?.ok,
    ).toBe(true);
  });

  it('validates party.update dismiss requests and sale receipts', () => {
    expect(validatePayload(ClientToEngine, 'party.update', { session_id: 's1', action: 'dismiss', member: '替补甲' })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'party.update', { session_id: 's1', action: 'dismiss', member: '' })?.ok).toBe(false);
    expect(
      validatePayload(ClientToEngine, 'party.update', { session_id: 's1', action: 'dismiss', member: '替补甲', replace_member: '队友甲' })?.ok,
    ).toBe(false);

    const base = { ok: true, session_id: 's1', members: { 主角: { role: 'player' } }, reserve_party: [], support_party: [] };
    // Older engines omit the sale fields entirely.
    expect(validatePayload(EngineToClient, 'party.update.result', { ...base, action: 'dismiss', member: '替补甲' })?.ok).toBe(true);
    expect(
      validatePayload(EngineToClient, 'party.update.result', {
        ...base,
        action: 'dismiss',
        member: '替补甲',
        sold_items: [{ slot: 'weapon', name: '木杖', price: 60 }],
        gold_gained: 60,
        gold_total: 560,
        currency: 'gold',
      })?.ok,
    ).toBe(true);
    expect(validatePayload(EngineToClient, 'party.update.result', { ...base, sold_items: [], gold_gained: 0, gold_total: null })?.ok).toBe(true);
    expect(validatePayload(EngineToClient, 'party.update.result', { ...base, gold_gained: -5 })?.ok).toBe(false);
    expect(validatePayload(EngineToClient, 'party.update.result', { ...base, sold_items: [{ name: '木杖', price: 1.5 }] })?.ok).toBe(false);
  });

  it('validates party.update equip_edit requests', () => {
    expect(
      validatePayload(ClientToEngine, 'party.update', {
        session_id: 's1',
        action: 'equip_edit',
        member: '队友甲',
        slot: 'armor',
        equip: { name: '新风衣', ac: 2, fx: '自由说明', on_hit: { status: 'staggered', hp: 0, text: '反震' } },
      })?.ok,
    ).toBe(true);
    expect(validatePayload(ClientToEngine, 'party.update', { session_id: 's1', action: 'equip_edit', member: '队友甲', slot: 'armor' })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'party.update', { session_id: 's1', action: 'equip_edit', member: '队友甲', equip: {} })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'party.update', { session_id: 's1', action: 'equip_edit', member: '队友甲', slot: 'boots', equip: {} })?.ok).toBe(false);
    expect(
      validatePayload(ClientToEngine, 'party.update', {
        session_id: 's1',
        action: 'equip_edit',
        member: '队友甲',
        slot: 'armor',
        equip: {},
        to_role: 'reserve',
      })?.ok,
    ).toBe(false);
    expect(validatePayload(ClientToEngine, 'party.update', { session_id: 's1', action: 'deploy', member: '队友甲', slot: 'armor' })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'party.update', { session_id: 's1', action: 'deploy', member: '队友甲', equip: {} })?.ok).toBe(false);
  });
});

describe('lexical.explain prefetch & sense-group frames', () => {
  it('validates interactive and prefetch lexical.explain requests', () => {
    expect(validatePayload(ClientToEngine, 'lexical.explain', { session_id: 's1', text: '今日は暑いね', token: '暑い' })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'lexical.explain', { session_id: 's1', text: 'また、またね', token: 'また', offset: 3 })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'lexical.explain', { session_id: 's1', text: '今日は暑いね', prefetch: true })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'lexical.explain', { session_id: 's1', text: '今日は暑いね', token: '', prefetch: true })?.ok).toBe(true);

    // Non-prefetch calls MUST supply a non-empty token.
    expect(validatePayload(ClientToEngine, 'lexical.explain', { session_id: 's1', text: '今日は暑いね' })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'lexical.explain', { session_id: 's1', text: '今日は暑いね', token: '   ' })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'lexical.explain', { session_id: 's1', text: '今日は暑いね', prefetch: false })?.ok).toBe(false);
    // Offset must be a non-negative integer.
    expect(validatePayload(ClientToEngine, 'lexical.explain', { session_id: 's1', text: '今日は暑いね', token: '今日', offset: -1 })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'lexical.explain', { session_id: 's1', text: '今日は暑いね', token: '今日', offset: 1.5 })?.ok).toBe(false);
  });

  it('validates LexWord, LexToken spans/words, and interactive/prefetch lexical.explain.result', () => {
    expect(LexWordSchema.safeParse({ surface: '食べ', reading: 'たべ', pos: '动词', lemma: '食べる', conj: '连用形', gloss_zh: '吃' }).success).toBe(true);
    const senseGroup = {
      surface: '食べてみない',
      reading: 'たべてみない',
      pos: '动词短语',
      gloss_zh: '不尝尝看吗',
      start: 0,
      end: 6,
      words: [
        { surface: '食べて', reading: 'たべて', pos: '动词', lemma: '食べる', conj: 'て形', gloss_zh: '吃' },
        { surface: 'みない', reading: 'みない', pos: '补助动词', lemma: 'みる', conj: '否定形', gloss_zh: '试着…吗' },
      ],
    };
    expect(LexTokenSchema.safeParse(senseGroup).success).toBe(true);
    expect(LexTokenSchema.safeParse({ surface: 'x', start: -1, end: 1 }).success).toBe(false);
    expect(LexTokenSchema.safeParse({ surface: 'x', start: 0, end: 0 }).success).toBe(false);

    // Interactive result
    expect(
      validatePayload(EngineToClient, 'lexical.explain.result', {
        text: '食べてみない？',
        token: senseGroup,
        tokens: [senseGroup],
        cached: true,
      })?.ok,
    ).toBe(true);

    // Prefetch result (no single matched `token`, carries `prefetched: true` and `tokens`)
    expect(
      validatePayload(EngineToClient, 'lexical.explain.result', {
        text: '食べてみない？',
        tokens: [senseGroup],
        cached: false,
        prefetched: true,
      })?.ok,
    ).toBe(true);

    // BUSY error code is part of the shared protocol error enum
    expect(ERROR_CODES).toContain('BUSY');
    expect(validatePayload(EngineToClient, 'error', { code: 'BUSY', message: 'busy' })?.ok).toBe(true);
  });
});

describe('session rules frames (rules.update)', () => {
  it('exposes canonical rule limits and retires legacy session.notes.* frame schemas', () => {
    expect(LIMITS.RULE_TEXT_MAX_BYTES).toBe(600);
    expect(LIMITS.RULE_REASON_MAX_CHARS).toBe(200);
    expect(validatePayload(ClientToEngine, 'session.notes.get', { session_id: 's1' })).toBeNull();
    expect(validatePayload(ClientToEngine, 'session.notes.put', { session_id: 's1', content: '' })).toBeNull();
    expect(validatePayload(EngineToClient, 'session.notes.get.result', { session_id: 's1', content: '', bytes: 0 })).toBeNull();
    expect(validatePayload(EngineToClient, 'session.notes.put.result', { session_id: 's1', content: '', bytes: 0 })).toBeNull();
  });

  it('includes RULE_TOMBSTONE_CONFLICT and VALIDATION_ERROR in ERROR_CODES and allows error details', () => {
    expect(ERROR_CODES).toContain('RULE_TOMBSTONE_CONFLICT');
    expect(ERROR_CODES).toContain('VALIDATION_ERROR');
    const errRes = validatePayload(EngineToClient, 'error', {
      code: 'RULE_TOMBSTONE_CONFLICT',
      message: 'conflicts with retired rule R2',
      details: { tombstone_id: 'R2', tombstone_text: '禁止剧透' },
    });
    expect(errRes?.ok).toBe(true);
    expect(errRes && errRes.ok && (errRes.data as { details?: Record<string, unknown> }).details).toEqual({
      tombstone_id: 'R2',
      tombstone_text: '禁止剧透',
    });
  });

  it('validates rules.update requests across all 5 actions and refinements', () => {
    // add
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'add', text: '每次回复不超过两段' })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'add', text: '战斗按回合制结算', scope: 'trpg', force_revive: true })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'add' })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'add', text: '   ' })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'add', rule_id: 'R1', text: '禁止指定 ID' })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'add', text: 'a', reason: 'nope' })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'add', text: 'a', pinned: true })?.ok).toBe(false);

    // UTF-8 600 byte cap: 200 CJK chars = 600 bytes (ok), 200 CJK + '!' = 601 bytes & 201 CJK = 603 bytes (rejected)
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'add', text: '规'.repeat(200) })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'add', text: '规'.repeat(200) + '!' })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'add', text: '规'.repeat(201) })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'add', text: 'a'.repeat(600) })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'add', text: 'a'.repeat(601) })?.ok).toBe(false);

    // scope regex validation
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'add', text: 'x', scope: 'story_theater.v1-a' })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'add', text: 'x', scope: 'bad scope!' })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'add', text: 'x', scope: '' })?.ok).toBe(false);

    // update
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'update', rule_id: 'R1', text: '更新后的规则', scope: 'global' })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'update', rule_id: 'R1' })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'update', text: 'missing id' })?.ok).toBe(false);

    // retire
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'retire', rule_id: 'R1' })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'retire', rule_id: 'R1', reason: '不再适用' })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'retire' })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'retire', rule_id: 'R1', reason: 'x'.repeat(201) })?.ok).toBe(false);

    // revive
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'revive', rule_id: 'R2' })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'revive' })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'revive', rule_id: 'R2', reason: 'bad' })?.ok).toBe(false);

    // pin
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'pin', rule_id: 'R1', pinned: true })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'pin', rule_id: 'R1', pinned: false })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'pin', pinned: true })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'pin', rule_id: 'R1', text: 'bad' })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'retire', rule_id: 'R1', text: 'bad' })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'rules.update', { session_id: 's1', action: 'revive', rule_id: 'R1', force_revive: true })?.ok).toBe(false);
  });

  it('validates RuleRecordSchema and rules.update.result payloads', () => {
    const rule = {
      id: 'R1',
      version: 2,
      scope: 'global',
      status: 'active' as const,
      text: '保持简短对话',
      pinned: true,
      turn: 3,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-02T00:00:00Z',
      extra_field: 'kept',
    };
    const parsedRule = RuleRecordSchema.safeParse(rule);
    expect(parsedRule.success).toBe(true);
    expect(parsedRule.success && (parsedRule.data as { extra_field?: string }).extra_field).toBe('kept');

    const retired = {
      id: 'R2',
      version: 1,
      scope: 'trpg',
      status: 'retired' as const,
      text: '禁止逃跑',
      retire_reason: '放宽探索自由度',
      retired_at: '2026-01-03T00:00:00Z',
    };
    expect(RuleRecordSchema.safeParse(retired).success).toBe(true);

    const res = validatePayload(EngineToClient, 'rules.update.result', {
      ok: true,
      session_id: 's1',
      action: 'add',
      rule,
      rules: [rule, retired],
      counter: 2,
      duplicate: false,
      revived: false,
      similar_tombstone: { id: 'R2', text: '禁止逃跑' },
    });
    expect(res?.ok).toBe(true);

    const resNullSimilar = validatePayload(EngineToClient, 'rules.update.result', {
      ok: true,
      session_id: 's1',
      action: 'revive',
      rule,
      rules: [rule],
      counter: 2,
      revived: true,
      similar_tombstone: null,
    });
    expect(resNullSimilar?.ok).toBe(true);
  });

  it('validates shop.action and shop.action.result payloads', () => {
    expect(validatePayload(ClientToEngine, 'shop.action', { session_id: 's1', action: 'show' })?.ok).toBe(true);
    expect(
      validatePayload(ClientToEngine, 'shop.action', {
        session_id: 's1',
        action: 'restock',
        actor: '队长甲',
        vibe: 'roast',
        wish: '黑金斗篷',
        mode: 'ai',
        include_mystery: true,
      })?.ok,
    ).toBe(true);
    // twist / reveal require item_id
    expect(validatePayload(ClientToEngine, 'shop.action', { session_id: 's1', action: 'twist' })?.ok).toBe(false);
    expect(validatePayload(ClientToEngine, 'shop.action', { session_id: 's1', action: 'twist', item_id: 'sh_1' })?.ok).toBe(true);
    expect(validatePayload(ClientToEngine, 'shop.action', { session_id: 's1', action: 'reveal' })?.ok).toBe(false);
    // evolve_preview requires actor + slot
    expect(validatePayload(ClientToEngine, 'shop.action', { session_id: 's1', action: 'evolve_preview', actor: '队长甲' })?.ok).toBe(false);
    expect(
      validatePayload(ClientToEngine, 'shop.action', { session_id: 's1', action: 'evolve_preview', actor: '队长甲', slot: 'weapon' })?.ok,
    ).toBe(true);
    // checkout requires non-empty items
    expect(validatePayload(ClientToEngine, 'shop.action', { session_id: 's1', action: 'checkout' })?.ok).toBe(false);
    expect(
      validatePayload(ClientToEngine, 'shop.action', {
        session_id: 's1',
        action: 'checkout',
        items: [{ kind: 'shelf', shelf_item_id: 'sh_1', actor: '队长甲', custom_req: '加星星贴纸' }],
        note: '顺便打听传闻',
      })?.ok,
    ).toBe(true);
    expect(
      validatePayload(EngineToClient, 'shop.action.result', {
        ok: true,
        session_id: 's1',
        action: 'checkout',
        total_cost: 120,
        gold_after: 380,
        bought: [{ name: '测试长刃', actor: '队长甲' }],
      })?.ok,
    ).toBe(true);
  });
});
