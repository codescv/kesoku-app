#!/usr/bin/env node
/**
 * Isolated local 127.0.0.1 mock HTTP + WebSocket relay for Kesoku E2E tests.
 * Zero external network calls, zero live engine / Firebase / cloud storage traffic.
 */
import crypto from 'node:crypto';
import http from 'node:http';

const HOST = '127.0.0.1';
const PORT = Number(process.env.KESOKU_MOCK_RELAY_PORT || 4178);
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const AUTH_COOKIE = 'kesoku_e2e_session=valid';
const VALID_PAIR_CODE = '483920';
const RATE_LIMIT_CODE = '999999';

const SAMPLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="280" viewBox="0 0 480 280">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#1e293b"/>
      <stop offset="100%" stop-color="#0f766e"/>
    </linearGradient>
  </defs>
  <rect width="480" height="280" rx="16" fill="url(#bg)"/>
  <circle cx="96" cy="112" r="44" fill="#38bdf8" fill-opacity="0.25"/>
  <rect x="164" y="84" width="248" height="22" rx="6" fill="#f8fafc" fill-opacity="0.9"/>
  <rect x="164" y="122" width="184" height="14" rx="4" fill="#cbd5e1" fill-opacity="0.7"/>
  <text x="40" y="236" fill="#e2e8f0" font-family="sans-serif" font-size="18" font-weight="600">Kesoku Sample Visual Card</text>
</svg>`;

const BASE_TS = 1_760_000_000;

const rpcStats = {
  shopCheckout: 0,
  shopRestock: 0,
  proposalResolve: 0,
  rulesAdd: 0,
  rulesUpdate: 0,
  rulesPin: 0,
  rulesRetire: 0,
  rulesRevive: 0,
  personaUpsert: 0,
  personaDelete: 0,
  userProfilePut: 0,
  memoryPut: 0,
  memoryPin: 0,
  workspaceWrite: 0,
  workspaceMkdir: 0,
  workspaceDelete: 0,
  deviceRevoke: 0,
  llmDefaultsSet: 0,
  authLogout: 0,
};

function resetRpcStats() {
  rpcStats.shopCheckout = 0;
  rpcStats.shopRestock = 0;
  rpcStats.proposalResolve = 0;
  rpcStats.rulesAdd = 0;
  rpcStats.rulesUpdate = 0;
  rpcStats.rulesPin = 0;
  rpcStats.rulesRetire = 0;
  rpcStats.rulesRevive = 0;
  rpcStats.personaUpsert = 0;
  rpcStats.personaDelete = 0;
  rpcStats.userProfilePut = 0;
  rpcStats.memoryPut = 0;
  rpcStats.memoryPin = 0;
  rpcStats.workspaceWrite = 0;
  rpcStats.workspaceMkdir = 0;
  rpcStats.workspaceDelete = 0;
  rpcStats.deviceRevoke = 0;
  rpcStats.llmDefaultsSet = 0;
  rpcStats.authLogout = 0;
}

function makeId(prefix = 'evt') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function envelope(type, payload, opts = {}) {
  return {
    v: 1,
    type,
    id: opts.id ?? makeId('evt'),
    ts: opts.ts ?? Date.now() / 1000,
    ...(opts.session_id ? { session_id: opts.session_id } : {}),
    ...(opts.seq !== undefined ? { seq: opts.seq } : {}),
    ...(opts.reply_to ? { reply_to: opts.reply_to } : {}),
    payload,
  };
}

function buildMathMediaMessages() {
  const msgs = [];
  let seq = 1;
  for (let i = 1; i <= 10; i++) {
    msgs.push({
      message_id: `m_math_u_${i}`,
      role: 'user',
      ts: BASE_TS + seq * 30,
      seq: seq++,
      text: `第 ${i} 轮讨论：请给出本节推导摘要和边界条件说明。`,
    });
    msgs.push({
      message_id: `m_math_a_${i}`,
      role: 'assistant',
      turn_id: `m_math_u_${i}`,
      ts: BASE_TS + seq * 30,
      seq: seq++,
      segments: [
        {
          type: 'text',
          markdown: `### 第 ${i} 节结论\n\n- 关键条件：当 $n = ${i}$ 时，收敛速率保持稳定。\n- 校验说明：所有中间项均可直接消去，无需额外假设。`,
        },
      ],
    });
  }

  msgs.push({
    message_id: 'm_math_u_final',
    role: 'user',
    ts: BASE_TS + seq * 30,
    seq: seq++,
    text: '请用 Markdown、数学公式与配图总结高斯积分与采样卡片。',
  });
  msgs.push({
    message_id: 'm_math_a_final',
    role: 'assistant',
    turn_id: 'm_math_u_final',
    ts: BASE_TS + seq * 30,
    seq: seq++,
    segments: [
      {
        type: 'text',
        markdown: [
          '## 高斯积分与质能关系',
          '',
          '行内公式示例：$E = mc^2$，以及正态归一化常数：',
          '',
          '$$\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}$$',
          '',
          '| 项目 | 表达式 | 说明 |',
          '| --- | --- | --- |',
          '| 质能方程 | `E = mc^2` | 相对论能量 |',
          '| 积分结果 | `sqrt(pi)/2` | 半轴积分 |',
          '',
          '```ts',
          'export const gaussianHalf = Math.sqrt(Math.PI) / 2;',
          '```',
        ].join('\n'),
      },
      {
        type: 'file',
        ref: 'media/sample-card.svg',
        url: '/local-media/sample-card.svg',
        mime: 'image/svg+xml',
        name: 'sample-card.svg',
      },
      {
        type: 'file',
        placeholder_id: 'ph-pending-demo',
        mime: 'image/png',
        name: 'generating_chart.png',
        pending: true,
      },
      {
        type: 'question',
        question_message_id: 'q_math_next',
        prompt: '接下来想深入哪一部分？',
        choices: ['极坐标变换证明', '数值积分误差分析', '继续下一章'],
        multi: false,
      },
    ],
  });
  return { messages: msgs, headSeq: seq - 1 };
}

function buildClassroomMessages() {
  const msgs = [];
  let seq = 1;
  for (let i = 1; i <= 9; i++) {
    msgs.push({
      message_id: `m_jp_u_${i}`,
      role: 'user',
      ts: BASE_TS + 2000 + seq * 30,
      seq: seq++,
      text: `第 ${i} 句练习：駅の近くで友達と会いました。`,
    });
    msgs.push({
      message_id: `m_jp_a_${i}`,
      role: 'assistant',
      turn_id: `m_jp_u_${i}`,
      ts: BASE_TS + 2000 + seq * 30,
      seq: seq++,
      segments: [
        {
          type: 'text',
          markdown: `**点评 #${i}**：助词 \`で\` 表示动作发生的场所，表达自然清晰。`,
        },
      ],
    });
  }
  return { messages: msgs, headSeq: seq - 1 };
}

function buildTravelMessages() {
  return {
    messages: [
      {
        message_id: 'm_trv_u_1',
        role: 'user',
        ts: BASE_TS + 5000,
        seq: 1,
        text: '今晚京都站附近有什么推荐的清爽晚餐？',
      },
      {
        message_id: 'm_trv_a_1',
        role: 'assistant',
        turn_id: 'm_trv_u_1',
        ts: BASE_TS + 5030,
        seq: 2,
        segments: [
          {
            type: 'text',
            markdown: '推荐先在京都站南口逛一下，优先避开忌口食材并选择汤底清淡的荞麦面店。',
          },
          {
            type: 'bilingual',
            ja_plain: '食べちゃった',
            ja: '食(た)べちゃった',
            zh: '不小心全吃完了',
            tokens: [
              {
                surface: '食べちゃった',
                reading: 'たべちゃった',
                pos: '动词',
                gloss_zh: '吃完了',
                textbook: '食べてしまった',
                colloquial: '食べちゃった',
              },
            ],
          },
          {
            type: 'card',
            kind: 'menu_review',
            data: {
              title: '京都荞麦面菜单排雷',
              items: [
                { name_local: '温かい蕎麦', name_zh: '热汤荞麦面', verdict: 'pick', tags: ['清爽'], price: '¥980' },
                { name_local: '生魚盛り', name_zh: '生鱼拼盘', verdict: 'hazard', tags: ['生食'] },
              ],
            },
          },
          {
            type: 'card',
            kind: 'direction_card',
            data: { text_local: '京都駅南口までお願いします', note_zh: '请带我去京都站南口' },
          },
          {
            type: 'card',
            kind: 'translation',
            data: {
              source: '当店は現金のみです。',
              source_ruby: '当店(とうてん)は現金(げんきん)のみです。',
              target: '本店仅支持现金付款。',
              breakdown: {
                tokens: [{ surface: 'のみ', meaning: '仅限', textbook: 'だけ', colloquial: 'のみ' }],
              },
            },
          },
          {
            type: 'card',
            kind: 'breakdown',
            data: {
              source: '食べちゃった',
              tokens: [{ surface: 'ちゃった', meaning: '完了', textbook: 'てしまった', colloquial: 'ちゃった' }],
            },
          },
          {
            type: 'card',
            kind: 'pkmn_type_chart',
            data: {
              version: 'sv',
              type: '冰',
              offense: { x2: ['龙', '飞行'], x05: ['火', '水'], x0: ['钢'] },
              defense: { x4: ['火'], x2: ['格斗'], x05: ['冰'], x025: [], x0: [] },
            },
          },
        ],
      },
    ],
    headSeq: 2,
  };
}

function buildTrpgShopMessages() {
  return {
    messages: [
      {
        message_id: 'm_trpg_u_1',
        role: 'user',
        ts: BASE_TS + 6000,
        seq: 1,
        text: '先去集市补给站看看新装备，顺便记一下我喜欢轻便装备。',
      },
      {
        message_id: 'm_trpg_a_1',
        role: 'assistant',
        turn_id: 'm_trpg_u_1',
        ts: BASE_TS + 6030,
        seq: 2,
        segments: [
          {
            type: 'text',
            markdown: '星港补给站已开张，可以随时点上方商店按钮挑选装备或进货。',
          },
        ],
      },
    ],
    headSeq: 2,
  };
}

function createInitialFixtureState() {
  const math = buildMathMediaMessages();
  const classroom = buildClassroomMessages();
  const travel = buildTravelMessages();
  const trpgShop = buildTrpgShopMessages();

  const personas = [
    {
      role_id: 'default',
      display_name: 'Kesoku Assistant',
      tagline: 'General study & daily companion',
      builtin: true,
      avatar_rev: 1,
    },
    {
      role_id: 'tutor',
      display_name: 'Study Coach',
      tagline: 'Structured language & math practice',
      builtin: false,
      avatar_rev: 1,
    },
  ];

  const sessions = {
    'sess-math-media': {
      summary: {
        session_id: 'sess-math-media',
        title: '高斯积分与公式笔记',
        role: 'default',
        chatbot_id: 'app',
        mode_id: 'chat',
        updated_at: BASE_TS + 9999,
        head_seq: math.headSeq,
      },
      messages: math.messages,
      head_seq: math.headSeq,
      state_files: {
        'game/rules.json': {
          counter: 1,
          rules: [
            {
              id: 'R1',
              version: 1,
              scope: 'global',
              status: 'active',
              text: '推导公式时始终保留中间步骤与量纲说明。',
              pinned: true,
            },
          ],
        },
      },
      mode_prefs: {},
      llm_override: null,
    },
    'sess-jp-classroom': {
      summary: {
        session_id: 'sess-jp-classroom',
        title: '日语精读第 3 课',
        role: 'tutor',
        chatbot_id: 'app',
        mode_id: 'jp_classroom',
        updated_at: BASE_TS + 8888,
        head_seq: classroom.headSeq,
      },
      messages: classroom.messages,
      head_seq: classroom.headSeq,
      state_files: {
        'game/games.json': {
          instances: [{ id: 'g-jp-1', game: 'jp_classroom', active: true }],
        },
        'game/lesson.json': {
          book: '标准日本语',
          lesson: 3,
          segment_index: 1,
          total_segments: 5,
          due_mistakes: 2,
          mistakes: [
            { id: 'mk-1', point: 'に vs で 场所助词', lesson: 3, wrong: '部屋に勉強します', right: '部屋で勉強します' },
            { id: 'mk-2', point: 'て形连接顺序', lesson: 2, wrong: '食べて寝ましたか', right: 'ご飯を食べてから寝ました' },
          ],
        },
        'game/rules.json': {
          counter: 3,
          rules: [
            {
              id: 'R1',
              version: 1,
              scope: 'global',
              status: 'active',
              text: '例句优先使用日常口语并附简洁语法提示。',
              pinned: true,
            },
            {
              id: 'R2',
              version: 1,
              scope: 'jp_classroom',
              status: 'active',
              text: '每次纠错先给结论再给最小替换示例。',
              pinned: false,
            },
            {
              id: 'R3',
              version: 1,
              scope: 'global',
              status: 'retired',
              text: '已归档旧约定：每轮输出十道选择题。',
              retire_reason: '节奏过长',
            },
          ],
        },
      },
      mode_prefs: {},
      llm_override: null,
    },
    'sess-travel': {
      summary: {
        session_id: 'sess-travel',
        title: '京都晚间出行清单',
        role: 'default',
        chatbot_id: 'app',
        mode_id: 'travel_companion',
        updated_at: BASE_TS + 7777,
        head_seq: travel.headSeq,
      },
      messages: travel.messages,
      head_seq: travel.headSeq,
      state_files: {
        'game/games.json': {
          instances: [{ id: 'g-trv-1', game: 'travel_companion', active: true }],
        },
        'game/travel.json': {
          city: '京都',
          dietary: ['不吃生鱼', '少油'],
          order: [{ item: '荞麦面', note: '热汤' }],
        },
      },
      mode_prefs: {},
      llm_override: null,
    },
    'sess-trpg-shop': {
      summary: {
        session_id: 'sess-trpg-shop',
        title: '星港黑市补给站',
        role: 'default',
        chatbot_id: 'app',
        mode_id: 'trpg',
        updated_at: BASE_TS + 6666,
        head_seq: trpgShop.headSeq,
      },
      messages: trpgShop.messages,
      head_seq: trpgShop.headSeq,
      state_files: {
        'game/games.json': {
          instances: [{ id: 'g-trpg-1', game: 'trpg', active: true, slots: { phase: 'camp', world: '星港集市' } }],
        },
        'game/ledger.json': { global: { gold: 300 } },
        'game/party.json': {
          members: {
            队长甲: {
              name: '队长甲',
              role: 'player',
              level: 2,
              hp: 24,
              max_hp: 24,
              equip: {
                accessory: {
                  name: '星港通讯扣',
                  ac: 1,
                  fx: '稳定信号',
                  on_hit: { text: '预警闪光', status: '', hp: 0 },
                },
              },
            },
            队友乙: { name: '队友乙', role: 'active', level: 2, hp: 20, max_hp: 20, equip: {} },
          },
        },
        'game/shop.json': {
          version: 1,
          discount_pct: 0,
          stall: {
            title: '星港杂货摊',
            style: '轻便实战',
            shopkeeper: { name: '机械猫掌柜', greeting: '货架刚补齐，随便挑！' },
          },
          shelf: [
            {
              id: 'sh_w1',
              kind: 'equip',
              slot: 'weapon',
              category: 'tactical',
              name: '折光短刃',
              hit: 1,
              ac: 0,
              dmg: '+2',
              fx: '轻巧顺手',
              pitch: '开荒首选',
              recommended_actor: '队长甲',
              price: 90,
              base_price: 90,
              mystery: false,
              revealed: true,
              sold: false,
            },
            {
              id: 'sh_a1',
              kind: 'equip',
              slot: 'armor',
              category: 'quirk',
              name: '夜行防风披风',
              hit: 0,
              ac: 2,
              dmg: '',
              fx: '防雨防尘',
              pitch: '星港热卖',
              recommended_actor: '队友乙',
              price: 110,
              base_price: 110,
              mystery: false,
              revealed: true,
              sold: false,
            },
          ],
        },
      },
      mode_prefs: {},
      llm_override: null,
    },
  };

  const proposals = {
    'prop-trpg-1': {
      proposal_id: 'prop-trpg-1',
      session_id: 'sess-trpg-shop',
      message_id: 'm_trpg_u_1',
      turn_id: 'm_trpg_u_1',
      source_mode: 'trpg',
      ops: [{ file: 'user/profile.md', section: '偏好', text: '跑团偏好轻便灵巧型装备', tags: ['trpg'] }],
      status: 'pending',
      expires_at: BASE_TS + 86400,
    },
  };

  const defaultPolicies = {
    chat: 'full',
    galgame: 'confirm_only',
    travel_companion: 'confirm_only',
    translator: 'confirm_only',
    jp_classroom: 'confirm_only',
    trpg: 'confirm_only',
    pokemon_assistant: 'confirm_only',
    story_theater: 'confirm_only',
  };

  const memoryFiles = {
    'user/study.md': {
      rel_path: 'user/study.md',
      content: '---\ndescription: 学习记录\n---\n- 重点复习助词\n',
      pinned: false,
      tags: ['study'],
    },
  };

  return {
    personas,
    personaDetails: {
      default: { intro_md: '冷静可靠的日常搭档。', preferences_md: '回复简洁清晰。', voice_preset: null },
      tutor: { intro_md: '结构化语言与数学练习导师。', preferences_md: '先给结论再拆解。', voice_preset: null },
    },
    profile: { nickname: 'E2E Tester', bio: '初始个人简介', profile_md: '初始个人简介', cameo_opt_in: true },
    sessions,
    proposals,
    memoryFiles,
    workspaceDirs: new Set(['slow_dir', 'fast_dir']),
    workspaceFiles: {
      'slow_dir/inside-slow.txt': 'CONTENT_FROM_SLOW_DIR\n',
      'fast_dir/inside-fast.txt': 'CONTENT_FROM_FAST_DIR\n',
      'slow.txt': 'CONTENT_FROM_SLOW_FILE\n',
      'fast.txt': 'CONTENT_FROM_FAST_FILE\n',
      'doomed.txt': 'DOOMED_FILE_CONTENT\n',
    },
    policies: { ...defaultPolicies },
    defaultPolicies,
    devices: [
      {
        device_id: 'dev-e2e-1',
        name: 'E2E Browser',
        platform: 'web',
        kind: 'pair',
        current: true,
        created_at: BASE_TS,
      },
      {
        device_id: 'dev-e2e-2',
        name: 'Backup Phone',
        platform: 'android',
        kind: 'pair',
        current: false,
        created_at: BASE_TS - 86400,
      },
    ],
    defaultLlm: { llm: 'gemini', model_name: 'gemini-4-neon', thinking_level: 'low', stream: true },
    configDefaultLlm: { llm: 'gemini', model_name: 'gemini-4-neon', thinking_level: 'low', stream: true },
    lexicalModel: 'gemini-3.5-flash-lite',
    configLexicalModel: 'gemini-3.5-flash-lite',
    modeDefaultLlms: {},
    configModeDefaultLlms: {},
  };
}

// ─── Minimal RFC-6455 WebSocket helpers (Node built-ins only) ───

function encodeWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function sendWsText(socket, obj) {
  if (socket.destroyed || !socket.writable) return;
  const buf = Buffer.from(JSON.stringify(obj), 'utf8');
  socket.write(encodeWsFrame(0x1, buf));
}

function sendWsClose(socket, code = 1000, reason = '') {
  if (socket.destroyed || !socket.writable) return;
  const reasonBuf = Buffer.from(reason, 'utf8');
  const payload = Buffer.alloc(2 + reasonBuf.length);
  payload.writeUInt16BE(code, 0);
  reasonBuf.copy(payload, 2);
  socket.write(encodeWsFrame(0x8, payload));
  socket.end();
}

function parseCookies(cookieHeader) {
  const out = {};
  for (const part of String(cookieHeader || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        resolve({});
      }
    });
  });
}

function handleWsConnection(socket, req) {
  const cookies = parseCookies(req.headers.cookie);
  const authorized = cookies.kesoku_e2e_session === 'valid';
  const engineOffline = cookies.kesoku_e2e_offline === '1';
  const state = createInitialFixtureState();

  const reply = (reqEnv, type, payload, extra = {}) => {
    sendWsText(socket, envelope(type, payload, { reply_to: reqEnv.id, ...extra }));
  };

  const handleFrame = (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    const type = msg?.type;
    const p = msg?.payload ?? {};

    if (type === 'auth.hello') {
      if (!authorized) {
        sendWsClose(socket, 4401, 'unauthorized');
        return;
      }
      reply(msg, 'auth.ok', {
        device_id: 'dev-e2e-1',
        engine_online: !engineOffline,
        server_ts: Math.floor(Date.now() / 1000),
        kind: 'pair',
      });
      // Immediately publish pending media placeholder state for sess-math-media
      sendWsText(
        socket,
        envelope(
          'media.pending',
          { placeholder_id: 'ph-pending-demo', kind: 'image', label: '生成示意图中' },
          { session_id: 'sess-math-media' },
        ),
      );
      return;
    }

    if (type === 'ping') {
      sendWsText(socket, envelope('pong', { server_ts: Math.floor(Date.now() / 1000) }));
      return;
    }

    switch (type) {
      case 'session.list': {
        let list = Object.values(state.sessions).map((s) => s.summary);
        if (p.role) list = list.filter((s) => s.role === p.role);
        reply(msg, 'session.list.result', { sessions: list, next_cursor: null });
        return;
      }
      case 'session.open': {
        const sess = state.sessions[p.session_id];
        if (!sess) {
          reply(msg, 'error', { code: 'NOT_FOUND', message: 'Session not found' });
          return;
        }
        const sessionProposals = Object.values(state.proposals).filter((pr) => pr.session_id === p.session_id && pr.status === 'pending');
        reply(msg, 'session.snapshot', {
          session: sess.summary,
          last_messages: sess.messages,
          head_seq: sess.head_seq,
          state_files: sess.state_files,
          mode_prefs: sess.mode_prefs,
          llm_override: sess.llm_override,
          origin_channel: 'app',
          pending_proposals: sessionProposals,
          default_llm: state.defaultLlm,
          mode_default_llms: {},
          lexical_model: 'gemini-3.5-flash-lite',
        });
        return;
      }
      case 'session.create': {
        const sid = makeId('sess');
        const mode = p.mode ?? 'chat';
        const now = Math.floor(Date.now() / 1000);
        const created = {
          summary: {
            session_id: sid,
            title: p.title || '新建对话',
            role: p.role || 'default',
            chatbot_id: 'app',
            mode_id: mode,
            updated_at: now,
            head_seq: 0,
          },
          messages: [],
          head_seq: 0,
          state_files:
            mode !== 'chat'
              ? { 'game/games.json': { instances: [{ id: `g-${sid}`, game: mode, active: true }] } }
              : {},
          mode_prefs: p.prefs ?? {},
          llm_override: p.llm_override ?? null,
        };
        state.sessions[sid] = created;
        reply(msg, 'session.snapshot', {
          session: created.summary,
          last_messages: [],
          head_seq: 0,
          state_files: created.state_files,
          mode_prefs: created.mode_prefs,
          llm_override: created.llm_override,
          origin_channel: 'app',
          pending_proposals: [],
          default_llm: state.defaultLlm,
          mode_default_llms: {},
        });
        return;
      }
      case 'session.rename': {
        const sess = state.sessions[p.session_id];
        if (sess && typeof p.title === 'string') {
          sess.summary.title = p.title;
          sess.summary.updated_at = Math.floor(Date.now() / 1000);
          sendWsText(socket, envelope('session.updated', sess.summary, { session_id: p.session_id }));
        }
        reply(msg, 'session.rename.result', { ok: true });
        return;
      }
      case 'session.delete': {
        delete state.sessions[p.session_id];
        sendWsText(socket, envelope('session.deleted', { session_id: p.session_id }, { session_id: p.session_id }));
        reply(msg, 'session.delete.result', { ok: true });
        return;
      }
      case 'session.search': {
        const q = String(p.q ?? '').toLowerCase();
        const hits = Object.values(state.sessions)
          .filter((s) => s.summary.title.toLowerCase().includes(q))
          .map((s) => ({
            session_id: s.summary.session_id,
            title: s.summary.title,
            snippet: s.summary.title,
            role: s.summary.role,
            chatbot_id: 'app',
            ts: s.summary.updated_at,
          }));
        reply(msg, 'session.search.result', { hits });
        return;
      }
      case 'sync.resume': {
        const reqSessions = Array.isArray(p.sessions) ? p.sessions : [];
        for (const item of reqSessions) {
          const sess = state.sessions[item.session_id];
          const head = sess?.head_seq ?? item.last_seq ?? 0;
          sendWsText(
            socket,
            envelope('sync.done', {
              session_id: item.session_id,
              replayed_through_seq: head,
              head_seq: head,
              has_more: false,
            }),
          );
        }
        return;
      }
      case 'message.send': {
        const sess = state.sessions[p.session_id];
        const msgId = makeId('msg');
        const replyId = makeId('msg');
        const now = Math.floor(Date.now() / 1000);
        if (sess) {
          const userSeq = ++sess.head_seq;
          const userRec = {
            message_id: msgId,
            client_msg_id: p.client_msg_id,
            role: 'user',
            text: String(p.text ?? ''),
            attachments: p.attachments ?? [],
            ts: now,
            seq: userSeq,
            ...(p.reply_to_question ? { reply_to_question: p.reply_to_question } : {}),
            ...(p.picked_choices ? { picked_choices: p.picked_choices } : {}),
          };
          sess.messages.push(userRec);
          const botSeq = ++sess.head_seq;
          const botRec = {
            message_id: replyId,
            role: 'assistant',
            turn_id: msgId,
            ts: now + 1,
            seq: botSeq,
            segments: [{ type: 'text', markdown: `已收到：「${String(p.text ?? '')}」。` }],
          };
          sess.messages.push(botRec);
          sess.summary.head_seq = botSeq;
          sess.summary.updated_at = now + 1;
          reply(msg, 'message.ack', { message_id: msgId });
          sendWsText(socket, envelope('message.user', userRec, { session_id: p.session_id, seq: userSeq }));
          sendWsText(socket, envelope('message.final', botRec, { session_id: p.session_id, seq: botSeq }));
        } else {
          reply(msg, 'message.ack', { message_id: msgId });
        }
        return;
      }
      case 'rules.update': {
        if (p.action === 'add') rpcStats.rulesAdd += 1;
        else if (p.action === 'update') rpcStats.rulesUpdate += 1;
        else if (p.action === 'pin') rpcStats.rulesPin += 1;
        else if (p.action === 'retire') rpcStats.rulesRetire += 1;
        else if (p.action === 'revive') rpcStats.rulesRevive += 1;
        const sess = state.sessions[p.session_id];
        if (!sess) {
          reply(msg, 'error', { code: 'NOT_FOUND', message: 'Session not found' });
          return;
        }
        setTimeout(() => {
          const doc = sess.state_files['game/rules.json'] ?? { counter: 0, rules: [] };
          const rules = Array.isArray(doc.rules) ? [...doc.rules] : [];
          let counter = Number(doc.counter ?? rules.length);
          let affected = rules[0] ?? { id: 'R1', version: 1, scope: 'global', status: 'active', text: '' };
          if (p.action === 'add') {
            counter += 1;
            affected = {
              id: `R${counter}`,
              version: 1,
              scope: p.scope || 'global',
              status: 'active',
              text: String(p.text ?? ''),
              pinned: false,
            };
            rules.push(affected);
          } else if (p.action === 'update') {
            const idx = rules.findIndex((r) => r.id === p.rule_id);
            if (idx >= 0) {
              affected = {
                ...rules[idx],
                text: String(p.text ?? rules[idx].text),
                scope: p.scope || rules[idx].scope,
                version: (rules[idx].version || 1) + 1,
              };
              rules[idx] = affected;
            }
          } else if (p.action === 'pin') {
            const idx = rules.findIndex((r) => r.id === p.rule_id);
            if (idx >= 0) {
              affected = { ...rules[idx], pinned: Boolean(p.pinned) };
              rules[idx] = affected;
            }
          } else if (p.action === 'retire') {
            const idx = rules.findIndex((r) => r.id === p.rule_id);
            if (idx >= 0) {
              affected = { ...rules[idx], status: 'retired', retire_reason: p.reason };
              rules[idx] = affected;
            }
          } else if (p.action === 'revive') {
            const idx = rules.findIndex((r) => r.id === p.rule_id);
            if (idx >= 0) {
              affected = { ...rules[idx], status: 'active' };
              rules[idx] = affected;
            }
          }
          sess.state_files['game/rules.json'] = { counter, rules };
          reply(msg, 'rules.update.result', { ok: true, rule: affected, counter, rules });
        }, 60);
        return;
      }
      case 'memory.policy.list':
        reply(msg, 'memory.policy.list.result', {
          policies: state.policies,
          defaults: state.defaultPolicies,
          updated_at: BASE_TS,
        });
        return;
      case 'memory.policy.set':
        if (p.mode_id && p.memory_policy) {
          state.policies[p.mode_id] = p.memory_policy;
        }
        reply(msg, 'memory.policy.updated', { policies: state.policies, updated_at: Math.floor(Date.now() / 1000) });
        return;
      case 'persona.list':
        reply(msg, 'persona.list.result', { roles: state.personas });
        return;
      case 'persona.get': {
        const target = state.personas.find((r) => r.role_id === p.role_id) ?? state.personas[0];
        const det = (target && state.personaDetails[target.role_id]) || {
          intro_md: '冷静可靠的日常搭档。',
          preferences_md: '回复简洁清晰。',
          voice_preset: null,
        };
        reply(msg, 'persona.get.result', {
          ...(target ?? { role_id: String(p.role_id ?? 'assistant'), display_name: 'Kesoku Assistant', tagline: '', builtin: true }),
          ...det,
        });
        return;
      }
      case 'persona.upsert': {
        rpcStats.personaUpsert += 1;
        setTimeout(() => {
          const rid = String(p.role_id || `role_${Date.now().toString(36)}`);
          const existingIdx = state.personas.findIndex((r) => r.role_id === rid);
          const prev = existingIdx >= 0 ? state.personas[existingIdx] : null;
          const nextRole = {
            role_id: rid,
            display_name: String(p.display_name ?? prev?.display_name ?? rid),
            tagline: String(p.tagline ?? prev?.tagline ?? ''),
            builtin: prev ? prev.builtin : false,
            avatar_rev: prev?.avatar_rev ?? 1,
          };
          if (existingIdx >= 0) state.personas[existingIdx] = nextRole;
          else state.personas.push(nextRole);
          state.personaDetails[rid] = {
            intro_md: String(p.intro_md ?? ''),
            preferences_md: String(p.preferences_md ?? ''),
            voice_preset: p.voice_preset ?? null,
          };
          reply(msg, 'persona.upsert.result', { ok: true, role: nextRole });
        }, 60);
        return;
      }
      case 'persona.delete': {
        rpcStats.personaDelete += 1;
        const rid = String(p.role_id ?? '');
        setTimeout(() => {
          const idx = state.personas.findIndex((r) => r.role_id === rid);
          if (idx >= 0 && state.personas[idx].builtin) {
            reply(msg, 'error', { code: 'PERSONA_BUILTIN', message: 'Cannot delete builtin role' });
            return;
          }
          if (idx >= 0) state.personas.splice(idx, 1);
          delete state.personaDetails[rid];
          reply(msg, 'persona.delete.result', { ok: true });
        }, 60);
        return;
      }
      case 'user_profile.get':
        reply(msg, 'user_profile.get.result', state.profile);
        return;
      case 'user_profile.put': {
        rpcStats.userProfilePut += 1;
        setTimeout(() => {
          state.profile = {
            ...state.profile,
            nickname: String(p.nickname ?? state.profile.nickname),
            profile_md: String(p.profile_md ?? state.profile.profile_md ?? ''),
            bio: String(p.profile_md ?? state.profile.bio ?? ''),
            cameo_opt_in: Boolean(p.cameo_opt_in ?? true),
          };
          reply(msg, 'user_profile.put.result', { ok: true, profile: state.profile });
        }, 60);
        return;
      }
      case 'memory.proposal.list': {
        const list = Object.values(state.proposals).filter((pr) => pr.status === 'pending');
        reply(msg, 'memory.proposal.list.result', { proposals: list });
        return;
      }
      case 'memory.proposal.resolve': {
        rpcStats.proposalResolve += 1;
        const propId = String(p.proposal_id ?? '');
        const action = p.action === 'dismiss' ? 'dismiss' : 'confirm';
        setTimeout(() => {
          const prop = state.proposals[propId];
          if (!prop || prop.status !== 'pending') {
            reply(msg, 'error', { code: 'PROPOSAL_NOT_PENDING', message: 'Proposal already resolved' });
            return;
          }
          const nextStatus = action === 'confirm' ? 'applied' : 'dismissed';
          prop.status = nextStatus;
          prop.applied_files = [...new Set(prop.ops.map((o) => o.file))];
          reply(msg, 'memory.proposal.resolve.result', { status: nextStatus });
        }, 60);
        return;
      }
      case 'shop.action': {
        const sess = state.sessions[p.session_id];
        if (!sess) {
          reply(msg, 'error', { code: 'NOT_FOUND', message: 'Session not found' });
          return;
        }
        const shopDoc = sess.state_files['game/shop.json'];
        const ledgerDoc = sess.state_files['game/ledger.json'];
        if (p.action === 'show') {
          reply(msg, 'shop.action.result', {
            ok: true,
            session_id: p.session_id,
            action: 'show',
            shop: shopDoc,
            gold: ledgerDoc?.global?.gold ?? 0,
          });
          return;
        }
        if (p.action === 'restock') {
          rpcStats.shopRestock += 1;
          setTimeout(() => {
            if (shopDoc) {
              shopDoc.version = (shopDoc.version ?? 1) + 1;
              if (shopDoc.stall?.shopkeeper) {
                shopDoc.stall.shopkeeper.greeting = `货架已刷新（第 ${shopDoc.version} 批），随便挑！`;
              }
            }
            reply(msg, 'shop.action.result', {
              ok: true,
              session_id: p.session_id,
              action: 'restock',
              shop: shopDoc,
              gold: ledgerDoc?.global?.gold ?? 0,
            });
          }, 60);
          return;
        }
        if (p.action === 'checkout') {
          rpcStats.shopCheckout += 1;
          const items = Array.isArray(p.items) ? p.items : [];
          setTimeout(() => {
            const shelf = Array.isArray(shopDoc?.shelf) ? shopDoc.shelf : [];
            let totalCost = 0;
            const bought = [];
            for (const item of items) {
              const found = shelf.find((s) => s.id === item.shelf_item_id);
              if (!found || found.sold) {
                reply(msg, 'error', { code: 'ITEM_ALREADY_SOLD', message: 'Item already sold' });
                return;
              }
              found.sold = true;
              totalCost += Number(found.price ?? 0);
              bought.push({ name: found.name, actor: item.actor ?? '', custom_req: item.custom_req ?? '' });
            }
            const curGold = Number(ledgerDoc?.global?.gold ?? 0);
            const goldAfter = Math.max(0, curGold - totalCost);
            if (ledgerDoc?.global) ledgerDoc.global.gold = goldAfter;
            reply(msg, 'shop.action.result', {
              ok: true,
              session_id: p.session_id,
              action: 'checkout',
              total_cost: totalCost,
              gold_after: goldAfter,
              bought,
              shop: shopDoc,
            });
          }, 60);
          return;
        }
        reply(msg, 'shop.action.result', { ok: true, session_id: p.session_id, action: p.action, shop: shopDoc });
        return;
      }
      case 'mode.defaults.get':
        reply(msg, 'mode.defaults.get.result', {
          defaults: {},
          default_llm: state.defaultLlm,
          mode_default_llms: { ...state.modeDefaultLlms },
          lexical_model: state.lexicalModel,
          config_default_llm: state.configDefaultLlm,
          config_lexical_model: state.configLexicalModel,
          config_mode_default_llms: { ...state.configModeDefaultLlms },
        });
        return;
      case 'llm.defaults.set': {
        rpcStats.llmDefaultsSet += 1;
        setTimeout(() => {
          if (p.reset) {
            state.defaultLlm = { ...state.configDefaultLlm };
            state.lexicalModel = state.configLexicalModel;
            state.modeDefaultLlms = { ...state.configModeDefaultLlms };
          } else {
            if (p.default_llm && typeof p.default_llm === 'object') {
              state.defaultLlm = { ...p.default_llm };
            }
            if (typeof p.lexical_model === 'string') {
              state.lexicalModel = p.lexical_model;
            }
            if (p.mode_default_llms && typeof p.mode_default_llms === 'object') {
              for (const [k, v] of Object.entries(p.mode_default_llms)) {
                if (v === null) delete state.modeDefaultLlms[k];
                else state.modeDefaultLlms[k] = { ...v };
              }
            }
          }
          reply(msg, 'llm.defaults.set.result', {
            default_llm: state.defaultLlm,
            lexical_model: state.lexicalModel,
            mode_default_llms: { ...state.modeDefaultLlms },
            config_default_llm: state.configDefaultLlm,
            config_lexical_model: state.configLexicalModel,
            config_mode_default_llms: { ...state.configModeDefaultLlms },
          });
        }, 60);
        return;
      }
      case 'device.list':
        reply(msg, 'device.list.result', {
          devices: state.devices.map((d) => ({ ...d })),
        });
        return;
      case 'device.revoke': {
        rpcStats.deviceRevoke += 1;
        const targetId = String(p.device_id ?? '');
        setTimeout(() => {
          const target = state.devices.find((d) => d.device_id === targetId);
          if (target && !target.revoked_at) {
            target.revoked_at = Math.floor(Date.now() / 1000);
          }
          reply(msg, 'device.revoke.result', { ok: true, device_id: targetId });
        }, 60);
        return;
      }
      case 'media.hydrate':
        reply(msg, 'media.ready', {
          ref: p.ref,
          url: '/local-media/sample-card.svg',
          mime: 'image/svg+xml',
          kind: 'image',
          expires_at: Math.floor(Date.now() / 1000) + 900,
        });
        return;
      case 'memory.list': {
        const list = Object.values(state.memoryFiles).map(({ rel_path, pinned, tags }) => ({ rel_path, pinned, tags }));
        reply(msg, 'memory.list.result', { files: list });
        return;
      }
      case 'memory.get': {
        const rel = String(p.rel_path ?? '');
        const f = state.memoryFiles[rel];
        if (!f) {
          reply(msg, 'error', { code: 'NOT_FOUND', message: `Not found: ${rel}` });
          return;
        }
        reply(msg, 'memory.get.result', { content: f.content, pinned: f.pinned });
        return;
      }
      case 'memory.put': {
        rpcStats.memoryPut += 1;
        const rel = String(p.rel_path ?? '');
        const content = String(p.content ?? '');
        setTimeout(() => {
          const prev = state.memoryFiles[rel];
          state.memoryFiles[rel] = {
            rel_path: rel,
            content,
            pinned: prev?.pinned ?? false,
            tags: prev?.tags ?? [],
          };
          reply(msg, 'memory.put.result', { ok: true });
        }, 60);
        return;
      }
      case 'memory.pin': {
        rpcStats.memoryPin += 1;
        const rel = String(p.rel_path ?? '');
        const pinned = Boolean(p.pinned);
        setTimeout(() => {
          if (state.memoryFiles[rel]) state.memoryFiles[rel].pinned = pinned;
          reply(msg, 'memory.pin.result', { ok: true, pinned });
        }, 60);
        return;
      }
      case 'workspace.list': {
        const relDir = String(p.rel_path ?? '').replace(/^\/+|\/+$/g, '');
        const delayMs = relDir === 'slow_dir' ? 220 : 15;
        setTimeout(() => {
          const prefix = relDir ? `${relDir}/` : '';
          const dirs = new Set();
          const files = [];
          for (const d of state.workspaceDirs) {
            if (prefix) {
              if (!d.startsWith(prefix)) continue;
              const rest = d.slice(prefix.length);
              if (rest && !rest.includes('/')) dirs.add(rest);
            } else if (d && !d.includes('/')) {
              dirs.add(d);
            }
          }
          for (const [fpath, content] of Object.entries(state.workspaceFiles)) {
            if (prefix && !fpath.startsWith(prefix)) continue;
            const rest = prefix ? fpath.slice(prefix.length) : fpath;
            if (!rest) continue;
            const slash = rest.indexOf('/');
            if (slash >= 0) {
              dirs.add(rest.slice(0, slash));
            } else {
              files.push({
                name: rest,
                rel_path: fpath,
                kind: 'file',
                size: Buffer.byteLength(content, 'utf8'),
                updated_at: BASE_TS,
              });
            }
          }
          const dirEntries = [...dirs].sort().map((name) => ({
            name,
            rel_path: prefix ? `${prefix}${name}` : name,
            kind: 'dir',
            size: 0,
            updated_at: BASE_TS,
          }));
          files.sort((a, b) => a.name.localeCompare(b.name));
          reply(msg, 'workspace.list.result', { rel_path: relDir, entries: [...dirEntries, ...files] });
        }, delayMs);
        return;
      }
      case 'workspace.read': {
        const rel = String(p.rel_path ?? '').replace(/^\/+|\/+$/g, '');
        const delayMs = rel === 'slow.txt' ? 220 : 15;
        setTimeout(() => {
          if (!(rel in state.workspaceFiles)) {
            reply(msg, 'error', { code: 'NOT_FOUND', message: `Not found: ${rel}` });
            return;
          }
          const content = state.workspaceFiles[rel];
          const sha256 = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
          reply(msg, 'workspace.read.result', {
            rel_path: rel,
            name: rel.split('/').pop() || rel,
            kind: 'text',
            size: Buffer.byteLength(content, 'utf8'),
            updated_at: BASE_TS,
            mime: rel.endsWith('.md') ? 'text/markdown' : 'text/plain',
            sha256,
            content,
            writable: true,
          });
        }, delayMs);
        return;
      }
      case 'workspace.write': {
        rpcStats.workspaceWrite += 1;
        const rel = String(p.path ?? p.rel_path ?? '').replace(/^\/+|\/+$/g, '');
        const content =
          typeof p.base64 === 'string'
            ? Buffer.from(p.base64, 'base64').toString('utf8')
            : String(p.content ?? '');
        const overwrite = p.overwrite !== false;
        const append = Boolean(p.append);
        setTimeout(() => {
          if (!overwrite && !append && (rel in state.workspaceFiles || state.workspaceDirs.has(rel))) {
            reply(msg, 'error', { code: 'ALREADY_EXISTS', message: `File already exists: ${rel}` });
            return;
          }
          state.workspaceFiles[rel] = append ? `${state.workspaceFiles[rel] ?? ''}${content}` : content;
          const nextContent = state.workspaceFiles[rel];
          const sha256 = crypto.createHash('sha256').update(nextContent, 'utf8').digest('hex');
          reply(msg, 'workspace.write.result', {
            rel_path: rel,
            path: rel,
            name: rel.split('/').pop() || rel,
            size: Buffer.byteLength(nextContent, 'utf8'),
            bytes_written: Buffer.byteLength(nextContent, 'utf8'),
            sha256,
          });
        }, 60);
        return;
      }
      case 'workspace.mkdir': {
        rpcStats.workspaceMkdir += 1;
        const rel = String(p.path ?? '').replace(/^\/+|\/+$/g, '');
        setTimeout(() => {
          if (!rel || state.workspaceDirs.has(rel) || rel in state.workspaceFiles) {
            reply(msg, 'error', { code: 'ALREADY_EXISTS', message: `Directory already exists: ${rel}` });
            return;
          }
          state.workspaceDirs.add(rel);
          reply(msg, 'workspace.mkdir.result', {
            path: rel,
            name: rel.split('/').pop() || rel,
            kind: 'dir',
          });
        }, 60);
        return;
      }
      case 'workspace.delete': {
        rpcStats.workspaceDelete += 1;
        const rel = String(p.path ?? '').replace(/^\/+|\/+$/g, '');
        setTimeout(() => {
          let existed = false;
          if (rel in state.workspaceFiles) {
            delete state.workspaceFiles[rel];
            existed = true;
          }
          if (state.workspaceDirs.has(rel)) {
            state.workspaceDirs.delete(rel);
            existed = true;
          }
          const prefix = `${rel}/`;
          for (const key of Object.keys(state.workspaceFiles)) {
            if (key.startsWith(prefix)) {
              delete state.workspaceFiles[key];
              existed = true;
            }
          }
          for (const d of [...state.workspaceDirs]) {
            if (d.startsWith(prefix)) {
              state.workspaceDirs.delete(d);
              existed = true;
            }
          }
          reply(msg, 'workspace.delete.result', { path: rel, deleted: existed });
        }, 60);
        return;
      }
      default:
        reply(msg, `${type}.result`, { ok: true });
    }
  };

  let buf = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (buf.length < 4) return;
        payloadLen = buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buf.length < 10) return;
        payloadLen = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + payloadLen) return;
      const maskKey = masked ? buf.subarray(offset, offset + 4) : null;
      const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + payloadLen));
      buf = buf.subarray(offset + maskLen + payloadLen);

      if (maskKey) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
      }

      if (opcode === 0x8) {
        sendWsClose(socket, 1000);
        return;
      }
      if (opcode === 0x9) {
        socket.write(encodeWsFrame(0xA, payload));
        continue;
      }
      if (opcode === 0x1) {
        handleFrame(payload.toString('utf8'));
      }
    }
  });
  socket.on('error', () => {
    /* ignore client disconnect resets */
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`);

  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (url.pathname === '/e2e/stats' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(rpcStats));
    return;
  }

  if (url.pathname === '/e2e/stats/reset' && req.method === 'POST') {
    resetRpcStats();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (url.pathname === '/auth/config') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ firebase: null, google_login: false }));
    return;
  }

  if (url.pathname === '/pair' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const code = String(body.code ?? '').replace(/\D/g, '');
    if (code === RATE_LIMIT_CODE) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'RATE_LIMITED', message: 'Too many attempts' }));
      return;
    }
    if (code !== VALID_PAIR_CODE) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'PAIR_FAILED', message: 'Invalid pairing code' }));
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Set-Cookie': `${AUTH_COOKIE}; Path=/; HttpOnly; SameSite=Lax`,
    });
    res.end(JSON.stringify({ device_id: 'dev-e2e-1' }));
    return;
  }

  if (url.pathname === '/auth/logout' && req.method === 'POST') {
    rpcStats.authLogout += 1;
    setTimeout(() => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': 'kesoku_e2e_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax',
      });
      res.end(JSON.stringify({ ok: true }));
    }, 60);
    return;
  }

  if (url.pathname.startsWith('/local-media/')) {
    res.writeHead(200, {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(SAMPLE_SVG);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ code: 'NOT_FOUND' }));
});

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`);
  if (url.pathname !== '/ws') {
    socket.destroy();
    return;
  }
  const key = req.headers['sec-websocket-key'];
  if (!key || typeof key !== 'string') {
    socket.destroy();
    return;
  }
  const accept = crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'),
  );
  handleWsConnection(socket, req);
});

server.listen(PORT, HOST, () => {
  process.stdout.write(`Mock Kesoku relay listening on http://${HOST}:${PORT}\n`);
});
