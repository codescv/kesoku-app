import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { CARD_KINDS, GenericCardSafe, getCard } from '../../src/features/cards';
import { makeCardContext } from '../../src/features/session/cardContext';
import { initialState, useStore } from '../../src/lib/store';
import { makeCtx } from './ctx';

function renderKind(kind: string, data: Record<string, unknown>, ctx = makeCtx()) {
  const Card = getCard(kind) ?? GenericCardSafe;
  const r = render(<Card data={data} ctx={ctx} />);
  return { ...r, ctx };
}

const ORDER = {
  banner_local: '乳製品・卵・辛いものを抜いていただけますか',
  banner_zh: '请去除乳制品、鸡蛋及辛辣调料',
  items: [
    { name_local: '焼き鳥 塩盛り合わせ', qty: 1, photo_index: 1, bbox: [0.6, 0.05, 0.3, 0.2], name_zh: '炭火烤鸡串拼盘' },
    { name_local: '厚切り牛タン塩焼き', qty: 2, photo_index: 2, bbox: [0.05, 0.4, 0.3, 0.2] },
  ],
  photos: ['https://img.test/menu1.jpg', 'https://img.test/menu2.jpg'],
};

describe('card registry', () => {
  it('registers every kind and returns undefined for unknown', () => {
    for (const k of ['order_card', 'direction_card', 'menu_review', 'translation', 'breakdown', 'lesson_card', 'grading', 'pokemon_dex', 'pkmn_move_wiki', 'pkmn_matchup']) {
      expect(CARD_KINDS).toContain(k);
      expect(getCard(k)).toBeTypeOf('function');
    }
    expect(getCard('nope')).toBeUndefined();
    expect(getCard('constructor')).toBeUndefined();
  });

  it('GenericCard renders title + key/value bullets', () => {
    renderKind('weird_kind', { title: '自定义', city: '东京', tags: ['a', 'b'] });
    expect(screen.getByText('自定义')).toBeTruthy();
    expect(screen.getByText('东京')).toBeTruthy();
    expect(screen.getByText('a、b')).toBeTruthy();
  });

  it('malformed data never crashes any card', () => {
    const junk = [{}, { items: 'x', stats: 5, matchup: [1], name: 3, glossary: 'g', picks: {}, pills: [null] }, { items: [null, 1, 'a', { bbox: 'bad' }] }];
    for (const k of CARD_KINDS) {
      for (const d of junk) {
        const { unmount } = renderKind(k, d as Record<string, unknown>);
        unmount();
      }
    }
  });
});

describe('order_card', () => {
  it('has NO voice / TTS control and no avatar', () => {
    const { container, ctx } = renderKind('order_card', ORDER);
    expect(container.querySelector('.k-voice, .k-avatar, audio, img')).toBeNull();
    expect(screen.queryByText(/▶/)).toBeNull();
    expect(screen.queryByText(/朗读/)).toBeNull();
    expect(screen.queryAllByRole('button').some((b) => /播放|语音|▶/.test(b.textContent + (b.getAttribute('aria-label') ?? '')))).toBe(false);
    expect(screen.getByText('焼き鳥 塩盛り合わせ')).toBeTruthy();
    expect(screen.getByText('×2')).toBeTruthy();
    expect(screen.getByText(/乳製品・卵/)).toBeTruthy();
    expect(ctx.speak).not.toHaveBeenCalled();
  });

  it('photo tag opens the menu photo with a bbox highlight; ⛶ opens fullscreen', async () => {
    const { ctx } = renderKind('order_card', ORDER);
    fireEvent.click(screen.getByRole('button', { name: /第1张图 · 右上/ }));
    const box = await screen.findByTestId('photo-bbox');
    expect(box.style.left).toBe('60%');
    expect(box.style.width).toBe('30%');
    expect((document.querySelector('.kc-locator-frame img') as HTMLImageElement).src).toBe('https://img.test/menu1.jpg');
    fireEvent.click(screen.getByRole('button', { name: /全屏出示/ }));
    expect(ctx.openFullscreen).toHaveBeenCalledTimes(1);
  });

  it('direction_card has no TTS either', () => {
    const { container } = renderKind('direction_card', { text_local: '浅草寺へ行きたいです', note_zh: '我想去浅草寺' });
    expect(screen.getByText('浅草寺へ行きたいです')).toBeTruthy();
    expect(container.querySelector('.k-voice, audio')).toBeNull();
    expect(screen.queryByText(/朗读/)).toBeNull();
  });
});

describe('translation', () => {
  const data = { source: '当店は現金のみご利用いただけます。', source_ruby: [{ base: '当店', rt: 'とうてん' }], target: '本店仅支持现金付款。' };

  it('▶ 朗读 calls ctx.speak only on click', () => {
    const { ctx } = renderKind('translation', data);
    expect(ctx.speak).not.toHaveBeenCalled();
    expect(document.querySelector('audio')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /朗读/ }));
    expect(ctx.speak).toHaveBeenCalledTimes(1);
    expect(ctx.speak).toHaveBeenCalledWith('本店仅支持现金付款。', 'zh-CN');
  });

  it('renders ruby on the source and copy / breakdown actions with inline copied feedback', async () => {
    const { ctx, container } = renderKind('translation', data);
    expect(container.querySelector('rt')?.textContent).toBe('とうてん');
    const copyBtn = screen.getByTestId('tr-copy-btn');
    fireEvent.click(copyBtn);
    expect(ctx.copy).toHaveBeenCalledWith('本店仅支持现金付款。', { silent: true });
    await vi.waitFor(() => expect(copyBtn.getAttribute('data-copied')).toBe('true'));
    expect(copyBtn.querySelector('[data-ui-icon="check"]')).toBeTruthy();
    expect(copyBtn.textContent).toContain('已复制');

    // Failed retry clears stale copied state immediately.
    vi.mocked(ctx.copy).mockResolvedValueOnce(false);
    fireEvent.click(copyBtn);
    await vi.waitFor(() => expect(copyBtn.getAttribute('data-copied')).toBeNull());
    expect(copyBtn.querySelector('[data-ui-icon="copy"]')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /语法拆解/ }));
    expect(ctx.sendText).toHaveBeenCalledWith('语法拆解：当店は現金のみご利用いただけます。');
  });

  it('inline breakdown expands without a request when data.breakdown is present', () => {
    const { ctx } = renderKind('translation', { ...data, breakdown: { tokens: [{ surface: 'のみ', meaning: '仅限' }] } });
    fireEvent.click(screen.getByRole('button', { name: /语法拆解/ }));
    expect(ctx.sendText).not.toHaveBeenCalled();
    expect(screen.getByText('仅限')).toBeTruthy();
  });
});

describe('menu_review', () => {
  const data = {
    items: [
      { name_local: '焼き鳥', name_zh: '烤鸡串', verdict: 'pick', tags: ['无奶不辣'], photo_index: 1, bbox: [0.6, 0, 0.3, 0.2] },
      { name_local: '牛タン', name_zh: '牛舌', verdict: 'pick', tags: ['纯肉'] },
      { name_local: 'クリーム煮', name_zh: '奶油炖菜', verdict: 'hazard', tags: ['含鲜奶'] },
      { name_local: '烏龍茶', name_zh: '乌龙茶', verdict: 'ok' },
    ],
  };

  it('CTA counts picks and sends the order request text', () => {
    const { ctx } = renderKind('menu_review', data);
    const cta = screen.getByRole('button', { name: /生成店员点单卡 \(2道\)/ });
    const hazard = screen.getByRole('checkbox', { name: /排雷，不可选 クリーム煮/ }) as HTMLInputElement;
    expect(hazard.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: /选择 烏龍茶/ }));
    expect(screen.getByRole('button', { name: /生成店员点单卡 \(3道\)/ })).toBe(cta);
    const tea = screen.getByRole('checkbox', { name: /选择 烏龍茶/ }).closest('li')!;
    fireEvent.click(within(tea).getByRole('button', { name: '增加' }));
    fireEvent.click(cta);
    expect(ctx.sendText).toHaveBeenCalledWith('生成店员点单卡：焼き鳥×1、牛タン×1、烏龍茶×2');
  });

  it('shows photo location badges', () => {
    renderKind('menu_review', data);
    expect(screen.getByRole('button', { name: /第1张图 · 右上/ })).toBeTruthy();
  });
});

const DEX_BASE = {
  species_id: '0149',
  form: 'mega',
  name: { zh: '超级快龙', ja: 'メガカイリュー', en: 'Mega Dragonite' },
  types: ['龙', '飞行'],
  bst: 700,
  stats: { hp: 91, atk: 124, def: 115, spa: 145, spd: 125, spe: 100 },
  stat_delta: { atk: -10, spa: 45 },
  matchup: { x4: ['冰'], x2: ['岩石', '龙', '妖精'], x05: ['火', '水'], x025: [], x0: ['地面'] },
  abilities: [{ zh: '多重鳞片', en: 'Multiscale', id: 'multiscale' }],
  mega_stone: '快龙进化石',
  mega_stone_id: 'dragoninite',
  glossary: {
    multiscale: { title: '多重鳞片', category: '特性', summary: '满 HP 时受伤减半', effect_pills: ['满 HP 受伤减半'], details_md: '**细节**' },
    dragoninite: { title: '快龙进化石', category: '道具', summary: '超级进化', effect_pills: ['超级进化'], details_md: '' },
  },
};

describe('pokemon_dex', () => {
  it('SV shows abilities and hides Mega stone / stat deltas', () => {
    const { container } = renderKind('pokemon_dex', { ...DEX_BASE, version: 'sv' });
    expect(screen.getByText(/4× 致命弱点：冰/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /多重鳞片/ })).toBeTruthy();
    expect(screen.queryByText(/超级进化石/)).toBeNull();
    expect(container.querySelector('.kc-delta.is-up')).toBeNull();
    expect(screen.getByText('朱／紫 SV')).toBeTruthy();
  });

  it('Z-A shows Mega stone + deltas and hides abilities', () => {
    const { container } = renderKind('pokemon_dex', { ...DEX_BASE, version: 'za' });
    expect(screen.getByRole('button', { name: /超级进化石：快龙进化石/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /多重鳞片/ })).toBeNull();
    expect(container.querySelector('.kc-delta.is-up')?.textContent).toBe('+45');
    expect(screen.getByText(/BST 700 \(物攻 −10 · 特攻 \+45\)/)).toBeTruthy();
  });

  it('resistances are folded; glossary pill opens peek', () => {
    const { ctx } = renderKind('pokemon_dex', { ...DEX_BASE, version: 'sv' });
    expect(screen.queryByText(/0×/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /抵抗/ }));
    expect(screen.getByText('地面')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /多重鳞片/ }));
    expect(ctx.openPeek).toHaveBeenCalledTimes(1);
    const [entry, gloss] = (ctx.openPeek as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(entry).toMatchObject({ id: 'multiscale', title: '多重鳞片', effect_pills: ['满 HP 受伤减半'] });
    expect(Object.keys(gloss)).toEqual(['multiscale', 'dragoninite']);
  });

  it('resolves artwork through ctx.resolveMedia', async () => {
    const ctx = makeCtx({ media: { artwork: 'ph-art' } });
    renderKind('pokemon_dex', { ...DEX_BASE, artwork: '[file:pkmn/0149-mega.webp]' }, ctx);
    await act(async () => {});
    // The data ref is kept next to the placeholder so a lost placeholder can still hydrate the file.
    expect(ctx.resolveMedia).toHaveBeenCalledWith({ ref: 'pkmn/0149-mega.webp', placeholder_id: 'ph-art' }, expect.anything());
    expect((screen.getByAltText('超级快龙') as HTMLImageElement).src).toBe('https://media.test/ph-art');
  });
});

describe('pkmn_move_wiki', () => {
  const base = {
    name: { zh: '神速', ja: 'しんそく', en: 'Extreme Speed' },
    type: '一般',
    category: 'physical',
    power: 80,
    accuracy: 100,
    pp: 5,
    priority: 2,
    cd_s: 6,
    range: '近距突进',
    plus_effect: '威力提升',
    effect_short: '必定先手攻击',
    pills: [{ kind: 'ability', id: 'multiscale', label: '多重鳞片' }],
    glossary: { multiscale: { title: '多重鳞片', effect_pills: ['满 HP 受伤减半'] } },
  };
  it('SV shows PP / 先制 and hides CD', () => {
    renderKind('pkmn_move_wiki', { ...base, version: 'sv' });
    expect(screen.getByText('PP 5')).toBeTruthy();
    expect(screen.getByText('先制 +2')).toBeTruthy();
    expect(screen.queryByText(/冷却/)).toBeNull();
    expect(screen.queryByText(/招式＋/)).toBeNull();
    expect(screen.getByText(/一般 · 物理 · 威力 80 · 命中 100/)).toBeTruthy();
  });
  it('Z-A shows CD / 射程 / 招式＋ and hides PP', () => {
    const { ctx } = renderKind('pkmn_move_wiki', { ...base, version: 'za' });
    expect(screen.getByText(/冷却 6 秒/)).toBeTruthy();
    expect(screen.getByText(/近距突进/)).toBeTruthy();
    expect(screen.getByText(/招式＋ 威力提升/)).toBeTruthy();
    expect(screen.queryByText(/^PP/)).toBeNull();
    expect(screen.queryByText(/先制/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /多重鳞片/ }));
    expect(ctx.openPeek).toHaveBeenCalledWith(expect.objectContaining({ id: 'multiscale' }), expect.any(Object));
  });

  describe('description + effect', () => {
    const descBase = { name: { zh: '大声咆哮' }, type: '恶', category: 'special', power: 55, accuracy: 95, version: 'sv' };
    it('renders 招式说明 and 招式效果 separately', () => {
      const { container } = renderKind('pkmn_move_wiki', { ...descBase, description: '大声地咆哮，攻击对手。', effect_short: '100%降低目标特攻1级' });
      expect(container.querySelector('.kc-mv-desc')?.textContent).toBe('大声地咆哮，攻击对手。');
      const eff = container.querySelector('.kc-mv-effect');
      expect(eff?.textContent).toBe('招式效果：100%降低目标特攻1级');
      expect(eff?.querySelector('b')?.textContent).toBe('招式效果：');
    });
    it('shows the effect alone when there is no description, and dedupes identical text', () => {
      const only = renderKind('pkmn_move_wiki', { ...descBase, effect: '降低特攻' });
      expect(only.container.querySelector('.kc-mv-desc')).toBeNull();
      expect(only.container.querySelector('.kc-mv-effect')?.textContent).toBe('招式效果：降低特攻');
      only.unmount();
      const same = renderKind('pkmn_move_wiki', { ...descBase, description: '同一句', effect_short: '同一句' });
      expect(same.container.querySelector('.kc-mv-desc')?.textContent).toBe('同一句');
      expect(same.container.querySelector('.kc-mv-effect')).toBeNull();
    });
    it('accepts localized description objects', () => {
      const { container } = renderKind('pkmn_move_wiki', { ...descBase, description: { zh: '中文说明', en: 'English' } });
      expect(container.querySelector('.kc-mv-desc')?.textContent).toBe('中文说明');
    });
  });
});

describe('pkmn_matchup / lesson / grading', () => {
  it('matchup groups tiers and expands the reason', () => {
    renderKind('pkmn_matchup', {
      version: 'za',
      target_name: '超级快龙',
      picks: [
        { name: '玛狃拉', tier: 'ok', reason: '2× 克制' },
        { name: '甲贺忍蛙', tier: 'best', types: ['水', '恶'], reason: '冰系 4× 直击' },
      ],
    });
    const rows = screen.getAllByRole('button');
    expect(rows[0].textContent).toContain('首选');
    expect(rows[0].textContent).toContain('甲贺忍蛙');
    expect(screen.queryByText('冰系 4× 直击')).toBeNull();
    fireEvent.click(rows[0]);
    expect(screen.getByText('冰系 4× 直击')).toBeTruthy();
  });

  it('lesson_card renders 4 steps and a voice pill only when a voice ref exists', () => {
    const { container } = renderKind('lesson_card', {
      title: '普通形 + と思います',
      examples: [{ ja: '明日(あした)は雨(あめ)が降(ふ)ると思います。', zh: '我想明天会下雨。' }],
      grammar: { point: '普通形 + と思います', explain: '表达推测' },
      textbook: [{ ja: '明日は雨が降ると思います。', voice: { object: 'v/1.ogg', duration_ms: 4000 } }],
      native: [{ ja: '明日、雨降りそうじゃない？' }],
      pitfalls: [{ wrong: '降るだと思います', right: '降ると思います', note: '动词后不加だ' }],
    });
    for (const t of ['例句', '语法点', '课本标准', '真人地道', '常见误区']) expect(screen.getAllByText(new RegExp(t)).length).toBeGreaterThan(0);
    expect(container.querySelector('.kc-title [data-ui-icon="book"]')).toBeTruthy();
    expect(container.querySelector('.kc-dual-col.is-textbook [data-ui-icon="book"]')).toBeTruthy();
    expect(container.querySelector('.kc-dual-col.is-native [data-ui-icon="spark"]')).toBeTruthy();
    expect(container.textContent ?? '').not.toMatch(/[📘🔥]/u);
    expect(container.querySelectorAll('.k-voice')).toHaveLength(1);
    expect(container.querySelector('audio')).toBeNull();
    expect(container.querySelector('rt')?.textContent).toBe('あした');
  });

  it('makeCardContext.copy falls back to execCommand when clipboard.writeText is blocked and ignores empty text', async () => {
    const origClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const origExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
    const writeText = vi.fn().mockRejectedValue(new DOMException('Clipboard blocked', 'NotAllowedError'));
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, 'execCommand', { configurable: true, writable: true, value: execCommand });

    try {
      useStore.setState(initialState(), true);
      const ctx = makeCardContext('s1', 'm1', 'chat');

      // Empty string is a no-op with no false-positive toast.
      expect(await ctx.copy('')).toBe(false);
      expect(writeText).not.toHaveBeenCalled();
      expect(useStore.getState().toasts).toHaveLength(0);

      expect(await ctx.copy('静默复制测试', { silent: true })).toBe(true);
      expect(execCommand).toHaveBeenCalledWith('copy');
      expect(writeText).toHaveBeenCalledWith('静默复制测试');
      expect(useStore.getState().toasts).toHaveLength(0);

      expect(await ctx.copy('回退复制测试')).toBe(true);
      expect(writeText).toHaveBeenCalledWith('回退复制测试');
      await vi.waitFor(() => expect(useStore.getState().toasts.some((t) => t.text === '已复制' && t.tone !== 'error')).toBe(true));

      // When both Clipboard API and execCommand fail, surface error toast.
      useStore.setState(initialState(), true);
      execCommand.mockReturnValueOnce(false);
      expect(await ctx.copy('失败复制测试', { silent: true })).toBe(false);
      await vi.waitFor(() => expect(useStore.getState().toasts.some((t) => t.text === '复制失败' && t.tone === 'error')).toBe(true));
    } finally {
      useStore.setState(initialState(), true);
      if (origClipboard) Object.defineProperty(navigator, 'clipboard', origClipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
      if (origExecCommand) Object.defineProperty(document, 'execCommand', origExecCommand);
      else Reflect.deleteProperty(document, 'execCommand');
    }
  });

  it('grading shows the verdict badge and diff highlight with flat icons and zero chrome emojis', () => {
    const { container } = renderKind('grading', {
      verdict: 'retry',
      label: '助词误用',
      streak: 3,
      original: '雨が降るだと思います',
      corrected: '雨が降ると思います',
      upgrade: { ja: '雨降りそう' },
    });
    expect(screen.getByText('✗ 再试')).toBeTruthy();
    expect(container.querySelector('.kc-diff-del')?.textContent).toBe('だ');
    expect(screen.getByText('母语者升级表达')).toBeTruthy();
    expect(container.querySelectorAll('[data-ui-icon="spark"]')).toHaveLength(2);
    expect(container.textContent ?? '').not.toMatch(/\p{Extended_Pictographic}/u);
    renderKind('grading', { pass: true, original: 'ok' });
    expect(screen.getByText('✓ 通过')).toBeTruthy();
  });

  it('structured cards render monochrome flat SVG icons with zero chrome emojis', () => {
    const emojiRe = /\p{Extended_Pictographic}/u;
    const cases: Array<{ kind: string; data: Record<string, unknown>; icons: string[] }> = [
      {
        kind: 'breakdown',
        data: {
          source: '食べちゃった',
          tokens: [{ surface: 'ちゃった', meaning: '完了', textbook: 'てしまった', colloquial: 'ちゃった' }],
        },
        icons: ['search', 'book', 'spark'],
      },
      {
        kind: 'translation',
        data: { source: '現金のみです', target: '仅限现金' },
        icons: ['copy', 'volume', 'maximize'],
      },
      {
        kind: 'menu_review',
        data: {
          title: '居酒屋菜单',
          items: [
            { name_local: '焼き鳥', name_zh: '烤鸡串', verdict: 'pick', photo_index: 1, bbox: [0.1, 0.1, 0.2, 0.2] },
            { name_local: 'クリーム煮', name_zh: '奶油炖菜', verdict: 'hazard' },
          ],
        },
        icons: ['utensils', 'alert', 'search', 'receipt'],
      },
      {
        kind: 'order_card',
        data: ORDER,
        icons: ['receipt', 'maximize', 'alert', 'search'],
      },
      {
        kind: 'direction_card',
        data: { text_local: '浅草寺へ行きたいです', note_zh: '我想去浅草寺' },
        icons: ['location', 'maximize'],
      },
      {
        kind: 'pkmn_matchup',
        data: { target_name: '超级快龙', picks: [{ name: '甲贺忍蛙', tier: 'best' }] },
        icons: ['swords'],
      },
      {
        kind: 'pkmn_glossary',
        data: { title: '多重鳞片', category: 'ability', summary: '满 HP 减伤' },
        icons: ['book'],
      },
      {
        kind: 'pkmn_type_chart',
        data: { type: '冰', offense: { x2: ['龙'], x05: ['火'], x0: ['钢'] }, defense: { x4: ['冰'] } },
        icons: ['shield', 'swords', 'alert'],
      },
      {
        kind: 'pkmn_move_wiki',
        data: { version: 'za', name: { zh: '神速' }, cd_s: 6, range: '近距突进' },
        icons: ['spark', 'clock', 'target'],
      },
      {
        kind: 'pokemon_dex',
        data: { ...DEX_BASE, version: 'sv' },
        icons: ['alert'],
      },
    ];
    for (const c of cases) {
      const { container, unmount } = renderKind(c.kind, c.data);
      for (const icon of c.icons) {
        expect(container.querySelector(`[data-ui-icon="${icon}"]`), `${c.kind} missing icon ${icon}`).toBeTruthy();
      }
      expect(container.textContent ?? '', `${c.kind} leaked chrome emoji`).not.toMatch(emojiRe);
      unmount();
    }
  });

  it('pkmn_glossary and pkmn_type_chart render dedicated cards', () => {
    renderKind('pkmn_glossary', {
      version: 'za',
      title: '多重鳞片',
      category: 'ability',
      pills: ['HP满时伤害减半'],
      summary: 'HP全满时受到的攻击伤害变为0.5倍。',
      detail_markdown: '破格特性可无视此效果。',
    });
    expect(screen.getByText(/多重鳞片/)).toBeTruthy();
    expect(screen.getByText('特性')).toBeTruthy();
    expect(screen.getByText('HP满时伤害减半')).toBeTruthy();

    renderKind('pkmn_type_chart', {
      version: 'za',
      type: '冰',
      offense: { x2: ['龙', '飞行', '草', '地面'], x05: ['火', '水', '冰', '钢'], x0: [] },
      defense: { x4: [], x2: ['火', '格斗', '岩石', '钢'], x05: ['冰'], x025: [], x0: [] },
    });
    expect(screen.getByText(/属性相克/)).toBeTruthy();
    expect(screen.getByText(/龙 · 飞行 · 草 · 地面/)).toBeTruthy();
  });
});
