import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { setUiLanguage } from '@kesoku/ui';
import { ModePanel, ShopSheet, extractInlineShopFollowups, isInlineShopQuestion } from '../../src/features/modes';
import { SegmentList, type SegmentEnv } from '../../src/features/segments/SegmentRenderer';
import type { QuestionSegment } from '@kesoku/protocol';
import type { CardContext, ShopActionRequest, ShopActionResult } from '../../src/features/cards/types';
import { actions, useStore } from '../../src/lib/store';

beforeAll(() => setUiLanguage('zh-CN'));
afterAll(() => setUiLanguage('system'));
afterEach(() => {
  cleanup();
  actions.clearShopDraft('sess-trpg-1');
  actions.setUi({ composerPick: null, shopModal: null });
  vi.restoreAllMocks();
});

function makeCtx(overrides: Partial<CardContext> = {}): CardContext {
  return {
    sessionId: 'sess-trpg-1',
    messageId: 'm1',
    modeId: 'trpg',
    sendText: vi.fn(),
    resolveMedia: vi.fn(async () => null),
    openPeek: vi.fn(),
    openFullscreen: vi.fn(),
    insertComposer: vi.fn(),
    setModePrefs: vi.fn(),
    speak: vi.fn(),
    copy: vi.fn(),
    toast: vi.fn(),
    shopAction: vi.fn(async (req: ShopActionRequest): Promise<ShopActionResult> => ({
      ok: true,
      session_id: 'sess-trpg-1',
      action: req.action,
    })),
    openShop: vi.fn(),
    ...overrides,
  };
}

const SAMPLE_STATE: Record<string, unknown> = {
  'game/games.json': [{ id: 'trpg#1', game: 'trpg', active: true, slots: { phase: 'camp', world: '浮空集市' } }],
  'game/ledger.json': { global: { gold: 300 } },
  'game/party.json': {
    members: {
      队长甲: {
        name: '队长甲',
        role: 'player',
        level: 2,
        hp: 24,
        max_hp: 24,
        form_state: 'transformed',
        transformed_appearance: {
          prompt: '银毛三花猫形态',
          form_key: '三花猫',
          duration_turns: 3,
          remaining_turns: 2,
        },
        equip: {
          weapon: { name: '木质短刃', hit: 1, dmg: '+1', custom_req: '刀柄缠红绳' },
        },
      },
      队友乙: {
        name: '队友乙',
        role: 'active',
        level: 2,
        hp: 20,
        max_hp: 20,
        form_state: 'transformed',
        transformed_appearance: {
          prompt: '白羽企鹅形态',
          form_key: '小企鹅',
          duration_turns: 2,
          remaining_turns: 1,
        },
        equip: {},
      },
      旁白: { name: '旁白', role: 'narrator' },
    },
  },
  'game/roster.json': {
    members: {
      队长甲: {
        name: '队长甲',
        form_state: 'transformed',
        base_appearance: { prompt: '深蓝风衣' },
        transformed_appearance: { prompt: '银毛三花猫形态', duration_turns: 3, remaining_turns: 2 },
      },
      队友乙: {
        name: '队友乙',
        form_state: 'transformed',
        base_appearance: { prompt: '格纹围巾' },
        transformed_appearance: { prompt: '白羽企鹅形态', duration_turns: 2, remaining_turns: 1 },
      },
    },
  },
  'game/shop.json': {
    version: 1,
    discount_pct: 10,
    stall: {
      title: '午夜列车杂货推车',
      style: '反差萌',
      shopkeeper: { name: '列车长猫', greeting: '随便挑，可按要求微调！' },
    },
    shelf: [
      {
        id: 'sh_w1',
        kind: 'equip',
        slot: 'weapon',
        category: 'quirk',
        name: '扩音折扇',
        hit: 1,
        ac: 0,
        dmg: '+2',
        fx: '挥出自带吐槽音效',
        pitch: '保修三秒',
        recommended_actor: '队友乙',
        price: 90,
        base_price: 100,
        mystery: false,
        revealed: true,
        sold: false,
      },
      {
        id: 'sh_a1',
        kind: 'equip',
        slot: 'armor',
        category: 'tactical',
        name: '反光防风斗篷',
        hit: 0,
        ac: 2,
        dmg: '',
        fx: '受击自动反光',
        pitch: '夜行必备',
        recommended_actor: '队长甲',
        price: 110,
        base_price: 120,
        mystery: false,
        revealed: true,
        sold: false,
      },
      {
        id: 'sh_w2',
        kind: 'equip',
        slot: 'weapon',
        category: 'tactical',
        name: '发条响锤',
        hit: 2,
        ac: 0,
        dmg: '+1',
        fx: '每敲一下报一次时',
        pitch: '准点打击',
        recommended_actor: '队友乙',
        price: 120,
        base_price: 120,
        mystery: false,
        revealed: true,
        sold: false,
      },
    ],
  },
};

describe('TRPG transform turn countdown and custom_req in ModePanel', () => {
  it('renders remaining transform turns in PartyPanel and RosterPanel, plus equip custom_req and Shop button', () => {
    const ctx = makeCtx();
    render(<ModePanel panel="party" stateFiles={SAMPLE_STATE} modePrefs={{}} ctx={ctx} />);
    expect(screen.getByText('剩2回合')).toBeTruthy();
    expect(screen.getByText('剩1回合·下轮变回')).toBeTruthy();
    expect(screen.getByText('要求：刀柄缠红绳')).toBeTruthy();
    const shopBtn = screen.getByRole('button', { name: /商店/ });
    fireEvent.click(shopBtn);
    expect(ctx.openShop).toHaveBeenCalledTimes(1);

    cleanup();
    render(<ModePanel panel="roster" stateFiles={SAMPLE_STATE} modePrefs={{}} ctx={ctx} />);
    expect(screen.getByText('剩2回合')).toBeTruthy();
    expect(screen.getByText('剩1回合·下轮变回')).toBeTruthy();
  });
});

describe('TRPG ShopSheet (per-actor restock, custom_req 2-way sync, cart conflicts & batch checkout)', () => {
  it('supports per-person restock focus excluding narrator', async () => {
    const shopAction = vi.fn(async (req: ShopActionRequest): Promise<ShopActionResult> => ({
      ok: true,
      session_id: 'sess-trpg-1',
      action: req.action,
      shop: SAMPLE_STATE['game/shop.json'] as Record<string, unknown>,
    }));
    const ctx = makeCtx({ shopAction });
    render(<ShopSheet open sessionId="sess-trpg-1" stateFiles={SAMPLE_STATE} ctx={ctx} onClose={vi.fn()} />);

    const ribbon = screen.getByTestId('shop-buyer-ribbon');
    expect(ribbon.textContent).toContain('全队');
    expect(ribbon.textContent).toContain('队长甲');
    expect(ribbon.textContent).toContain('队友乙');
    expect(ribbon.textContent).not.toContain('旁白');

    // Switch focus to 队友乙
    fireEvent.click(screen.getByRole('button', { name: /队友乙/ }));
    const restockBtn = screen.getByTestId('shop-restock-btn');
    expect(restockBtn.textContent).toContain('AI 为 队友乙 进货');

    // Fill wish and trigger restock
    const wishInput = screen.getByPlaceholderText(/许愿进货方向/);
    fireEvent.change(wishInput, { target: { value: '企鹅专属防滑靴' } });
    fireEvent.click(restockBtn);

    await waitFor(() => {
      expect(shopAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'restock',
          actor: '队友乙',
          wish: '企鹅专属防滑靴',
          mode: 'ai',
        }),
      );
    });
  });

  it('syncs custom_req bi-directionally between shelf card and cart, detects slot conflicts, and settles cart together', async () => {
    const shopAction = vi.fn(async (req: ShopActionRequest): Promise<ShopActionResult> => {
      if (req.action === 'checkout') {
        return {
          ok: true,
          session_id: 'sess-trpg-1',
          action: 'checkout',
          total_cost: 200,
          gold_after: 100,
          bought: [
            { name: '扩音折扇', actor: '队友乙', custom_req: '改成蓝白条纹' },
            { name: '反光防风斗篷', actor: '队长甲', custom_req: '背后印星星' },
          ],
        };
      }
      return { ok: true, session_id: 'sess-trpg-1', action: req.action };
    });
    const sendText = vi.fn();
    const onClose = vi.fn();
    const ctx = makeCtx({ shopAction, sendText });
    render(<ShopSheet open sessionId="sess-trpg-1" stateFiles={SAMPLE_STATE} ctx={ctx} onClose={onClose} />);

    // Enter custom_req on card 1 and add both card 1 & card 2 to cart
    fireEvent.change(screen.getByTestId('shop-req-sh_w1'), { target: { value: '扇面写吐槽' } });
    fireEvent.click(screen.getByTestId('shop-cart-toggle-sh_w1'));
    fireEvent.change(screen.getByTestId('shop-req-sh_a1'), { target: { value: '背后印星星' } });
    fireEvent.click(screen.getByTestId('shop-cart-toggle-sh_a1'));

    // Expand cart drawer and verify total & 2-way custom_req sync
    const dock = screen.getByTestId('shop-cart-dock');
    expect(dock.textContent).toContain('购物车 (2)');
    expect(dock.textContent).toContain('共 200G');
    expect(dock.textContent).toContain('余 100G');

    fireEvent.click(screen.getByTestId('shop-cart-toggle'));
    const cartReq1 = screen.getByTestId('shop-cart-req-sh_w1') as HTMLInputElement;
    expect(cartReq1.value).toBe('扇面写吐槽');
    // Edit inside cart drawer -> reflects back on shelf card!
    fireEvent.change(cartReq1, { target: { value: '改成蓝白条纹' } });
    expect((screen.getByTestId('shop-req-sh_w1') as HTMLInputElement).value).toBe('改成蓝白条纹');

    // Add conflicting second weapon for 队友乙 -> checkout disabled with conflict indicator
    fireEvent.click(screen.getByTestId('shop-cart-toggle-sh_w2'));
    expect(dock.textContent).toContain('槽位冲突');
    expect((screen.getByTestId('shop-checkout-send') as HTMLButtonElement).disabled).toBe(true);

    // Remove conflicting weapon -> checkout re-enabled
    fireEvent.click(screen.getByTestId('shop-cart-toggle-sh_w2'));
    expect((screen.getByTestId('shop-checkout-send') as HTMLButtonElement).disabled).toBe(false);

    // Add checkout note & submit batch checkout
    fireEvent.change(screen.getByPlaceholderText(/整单附言/), { target: { value: '一起试穿拍照' } });
    fireEvent.click(screen.getByTestId('shop-checkout-send'));

    await waitFor(() => {
      expect(shopAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'checkout',
          note: '一起试穿拍照',
          items: [
            { kind: 'shelf', shelf_item_id: 'sh_w1', actor: '队友乙', custom_req: '改成蓝白条纹' },
            { kind: 'shelf', shelf_item_id: 'sh_a1', actor: '队长甲', custom_req: '背后印星星' },
          ],
        }),
      );
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(sendText).toHaveBeenCalledWith(expect.stringContaining('改成蓝白条纹'));
    expect(sendText).toHaveBeenCalledWith(expect.stringContaining('一起试穿拍照'));
  });

  it('locks checkout during combat while still allowing cart preparation', () => {
    const combatState: Record<string, unknown> = {
      ...SAMPLE_STATE,
      'game/games.json': [{ id: 'trpg#1', game: 'trpg', active: true, slots: { phase: 'combat' } }],
    };
    const ctx = makeCtx();
    render(<ShopSheet open sessionId="sess-trpg-1" stateFiles={combatState} ctx={ctx} onClose={vi.fn()} />);

    expect(screen.getByTestId('shop-combat-banner')).toBeTruthy();
    expect((screen.getByTestId('shop-buy-sh_w1') as HTMLButtonElement).disabled).toBe(true);
    // Still allowed to stage into cart during combat, and closing + reopening preserves the cart!
    fireEvent.change(screen.getByTestId('shop-req-sh_w1'), { target: { value: '战后记得刻星星' } });
    fireEvent.click(screen.getByTestId('shop-cart-toggle-sh_w1'));
    expect((screen.getByTestId('shop-cart-quick-checkout') as HTMLButtonElement).disabled).toBe(true);

    cleanup();
    render(<ShopSheet open sessionId="sess-trpg-1" stateFiles={SAMPLE_STATE} ctx={ctx} onClose={vi.fn()} />);
    expect(screen.getByTestId('shop-cart-dock').textContent).toContain('购物车 (1)');
    expect((screen.getByTestId('shop-req-sh_w1') as HTMLInputElement).value).toBe('战后记得刻星星');
    expect((screen.getByTestId('shop-cart-quick-checkout') as HTMLButtonElement).disabled).toBe(false);
  });

  it('prevents same-frame double-submit on quick buy, restock, cart checkout, and cross-button races', async () => {
    let resolveCheckout!: (v: ShopActionResult) => void;
    let resolveRestock!: (v: ShopActionResult) => void;
    let checkoutCalls = 0;
    let restockCalls = 0;
    const shopAction = vi.fn((req: ShopActionRequest): Promise<ShopActionResult> => {
      if (req.action === 'checkout') {
        checkoutCalls += 1;
        return new Promise<ShopActionResult>((res) => {
          resolveCheckout = res;
        });
      }
      if (req.action === 'restock') {
        restockCalls += 1;
        return new Promise<ShopActionResult>((res) => {
          resolveRestock = res;
        });
      }
      return Promise.resolve({ ok: true, session_id: 'sess-trpg-1', action: req.action });
    });
    const sendText = vi.fn();
    const onClose = vi.fn();
    const ctx = makeCtx({ shopAction, sendText });
    render(<ShopSheet open sessionId="sess-trpg-1" stateFiles={SAMPLE_STATE} ctx={ctx} onClose={onClose} />);

    // 1. True same-frame clicks inside a single act() batch (DOM disabled is STILL false on the 2nd & 3rd click!)
    const restockBtn = screen.getByTestId('shop-restock-btn') as HTMLButtonElement;
    const buyBtn = screen.getByTestId('shop-buy-sh_w1') as HTMLButtonElement;
    act(() => {
      restockBtn.click();
      expect(restockBtn.disabled).toBe(false);
      expect(buyBtn.disabled).toBe(false);
      restockBtn.click();
      buyBtn.click();
    });
    expect(restockCalls).toBe(1);
    expect(checkoutCalls).toBe(0);
    expect(restockBtn.disabled).toBe(true);

    // Resolve first restock -> lock releases cleanly
    await act(async () => {
      resolveRestock({
        ok: true,
        session_id: 'sess-trpg-1',
        action: 'restock',
        shop: SAMPLE_STATE['game/shop.json'] as Record<string, unknown>,
      });
    });
    expect(restockBtn.disabled).toBe(false);

    // 2. True same-frame double-click on Quick Buy (before DOM disabled flushes) -> strictly 1 checkout RPC
    act(() => {
      buyBtn.click();
      expect(buyBtn.disabled).toBe(false);
      buyBtn.click();
    });
    expect(checkoutCalls).toBe(1);
    expect(buyBtn.disabled).toBe(true);

    await act(async () => {
      resolveCheckout({
        ok: true,
        session_id: 'sess-trpg-1',
        action: 'checkout',
        total_cost: 90,
        gold_after: 210,
        bought: [{ name: '扩音折扇', actor: '队友乙', custom_req: '' }],
      });
    });
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    // 3. True same-frame double-click on Cart quick checkout -> strictly 1 checkout RPC
    fireEvent.click(screen.getByTestId('shop-cart-toggle-sh_a1'));
    const cartQuickBtn = screen.getByTestId('shop-cart-quick-checkout') as HTMLButtonElement;
    act(() => {
      cartQuickBtn.click();
      expect(cartQuickBtn.disabled).toBe(false);
      cartQuickBtn.click();
    });
    expect(checkoutCalls).toBe(2);
    expect(cartQuickBtn.disabled).toBe(true);

    await act(async () => {
      resolveCheckout({
        ok: true,
        session_id: 'sess-trpg-1',
        action: 'checkout',
        total_cost: 110,
        gold_after: 100,
        bought: [{ name: '反光防风斗篷', actor: '队长甲', custom_req: '' }],
      });
    });
    expect(sendText).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('releases synchronous lock on RPC failure and isolates in-flight requests across session switch', async () => {
    let resolveSession1!: (v: ShopActionResult) => void;
    let resolveSession2!: (v: ShopActionResult) => void;
    let attempt = 0;
    const shopAction = vi.fn((req: ShopActionRequest): Promise<ShopActionResult> => {
      if (req.action === 'restock') {
        attempt += 1;
        if (attempt === 1) return Promise.reject(new Error('network blip'));
        if (attempt === 2) {
          return new Promise<ShopActionResult>((res) => {
            resolveSession1 = res;
          });
        }
        if (attempt === 3) {
          return new Promise<ShopActionResult>((res) => {
            resolveSession2 = res;
          });
        }
      }
      return Promise.resolve({ ok: true, session_id: 'sess-trpg-2', action: req.action });
    });
    const ctx = makeCtx({ shopAction });
    const { rerender } = render(<ShopSheet open sessionId="sess-trpg-1" stateFiles={SAMPLE_STATE} ctx={ctx} onClose={vi.fn()} />);

    // First restock fails -> lock releases and error banner appears
    fireEvent.click(screen.getByTestId('shop-restock-btn'));
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('network blip');
    });
    expect((screen.getByTestId('shop-restock-btn') as HTMLButtonElement).disabled).toBe(false);

    // Second restock stays in flight while switching to sess-trpg-2 -> new session is NOT locked
    fireEvent.click(screen.getByTestId('shop-restock-btn'));
    rerender(<ShopSheet open sessionId="sess-trpg-2" stateFiles={SAMPLE_STATE} ctx={ctx} onClose={vi.fn()} />);
    expect((screen.getByTestId('shop-restock-btn') as HTMLButtonElement).disabled).toBe(false);

    // Start sess-trpg-2 restock (keep it pending!)
    fireEvent.click(screen.getByTestId('shop-restock-btn'));
    expect(attempt).toBe(3);
    expect((screen.getByTestId('shop-restock-btn') as HTMLButtonElement).disabled).toBe(true);

    // Late resolution from sess-trpg-1 MUST NOT clear sess-trpg-2's active lock or toast!
    await act(async () => {
      resolveSession1({ ok: true, session_id: 'sess-trpg-1', action: 'restock', fallback_reason: 'stale' });
    });
    expect((screen.getByTestId('shop-restock-btn') as HTMLButtonElement).disabled).toBe(true);
    expect(ctx.toast).not.toHaveBeenCalled();

    // Now finish sess-trpg-2 restock -> unlocks cleanly
    await act(async () => {
      resolveSession2({ ok: true, session_id: 'sess-trpg-2', action: 'restock' });
    });
    expect((screen.getByTestId('shop-restock-btn') as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('Inline TRPG Shop UI inside chat', () => {
  function makeEnv(overrides: Partial<SegmentEnv> = {}): SegmentEnv {
    return {
      ctx: makeCtx(),
      explain: vi.fn(async () => null),
      stateFiles: SAMPLE_STATE,
      modeId: 'trpg',
      isLatestAssistant: true,
      onOpenShopModal: vi.fn(),
      ...overrides,
    };
  }

  it('replaces choice pills with inline Shop UI for explicit layout: shop and preserves non-buy follow-ups', async () => {
    const shopAction = vi.fn(async (req: ShopActionRequest): Promise<ShopActionResult> => {
      if (req.action === 'checkout') {
        return {
          ok: true,
          session_id: 'sess-trpg-1',
          action: 'checkout',
          total_cost: 90,
          gold_after: 210,
          bought: [{ name: '扩音折扇', actor: '队友乙', custom_req: '' }],
        };
      }
      return { ok: true, session_id: 'sess-trpg-1', action: req.action };
    });
    const sendText = vi.fn();
    const onOpenShopModal = vi.fn();
    const seg: QuestionSegment = {
      type: 'question',
      prompt: '挑完装备要去哪？',
      layout: 'shop',
      choices: ['先不买了，继续查加密柜', '找老板打听线索'],
      choice_items: [
        { value: '先不买了，继续查加密柜', name: '先不买了，继续查加密柜', subtitle: '直接推进主线' },
        { value: '找老板打听线索', name: '找老板打听线索', subtitle: '套点黑市情报', badge: '情报', badge_tone: 'primary' },
      ],
      multi: false,
      max: 1,
      question_message_id: 'q-shop-1',
    };

    render(
      <SegmentList
        segments={[seg]}
        env={makeEnv({ ctx: makeCtx({ shopAction, sendText }), onOpenShopModal })}
      />,
    );

    // Renders inline shop (not portaled backdrop) and omits standard .k-q pills
    expect(screen.getByTestId('trpg-shop-inline')).toBeTruthy();
    expect(screen.queryByTestId('trpg-shop-backdrop')).toBeNull();
    expect(screen.getByTestId('shop-card-sh_w1')).toBeTruthy();
    expect(screen.getByTestId('shop-inline-followups')).toBeTruthy();

    // Expand button opens the full modal
    fireEvent.click(screen.getByTestId('shop-inline-expand'));
    expect(onOpenShopModal).toHaveBeenCalledTimes(1);

    // When cart is empty, clicking a follow-up stages it into composerPick
    fireEvent.click(screen.getByTestId('shop-followup-0'));
    expect(useStore.getState().ui.composerPick?.items[0]?.value).toBe('先不买了，继续查加密柜');

    // Adding an item to cart promotes the staged follow-up into paired checkout & clears composerPick
    fireEvent.click(screen.getByTestId('shop-cart-toggle-sh_w1'));
    await waitFor(() => {
      expect(useStore.getState().ui.composerPick).toBeNull();
    });
    expect(screen.getByTestId('shop-followup-0').textContent).toContain('随结算发送');

    // Checking out sends both purchased items and the paired follow-up action
    fireEvent.click(screen.getByTestId('shop-cart-quick-checkout'));
    await waitFor(() => {
      expect(sendText).toHaveBeenCalledWith(expect.stringContaining('扩音折扇'));
    });
    expect(sendText).toHaveBeenCalledWith(expect.stringContaining('先不买了，继续查加密柜'));
  });

  it('auto-promotes paraphrased buy-item choices matching current shelf and strips buy + reroll pills', () => {
    const stallState: Record<string, unknown> = {
      ...SAMPLE_STATE,
      'game/shop.json': {
        version: 1,
        discount_pct: 0,
        stall: { title: '深夜后巷 · 二手地摊', style: '有脾气的活道具' },
        shelf: [
          { id: 's1', kind: 'equip', slot: 'accessory', name: '自动骂老板毒舌发条胸针', price: 80, mystery: false, revealed: true, sold: false },
          { id: 's2', kind: 'equip', slot: 'armor', name: '社死荧光加班鸭绒防风披风', price: 110, mystery: false, revealed: true, sold: false },
          { id: 's3', kind: 'equip', slot: 'accessory', name: '翻白眼摸鱼肥猫肩头挂件', price: 90, mystery: false, revealed: true, sold: false },
          { id: 's4', kind: 'equip', slot: 'armor', name: '社死弹幕兔耳头盔', price: 100, mystery: true, revealed: false, mystery_clues: ['七彩发光还放BGM'], sold: false },
        ],
      },
    };
    const seg: QuestionSegment = {
      type: 'question',
      prompt: '这桌二手活宝摊货，先挑哪件开张试水？',
      choices: [
        '买下毒舌发条胸针给队长甲别上',
        '把翻白眼肥猫挂件扔给队友乙',
        '给队友乙强行套上荧光粉披风',
        '替队友乙掀开彩虹蹦迪盲盒',
        '先不买了，回去查加密柜',
        '🎲 再帮我想 4 个不同的选项',
      ],
      multi: false,
      max: 1,
      question_message_id: 'q-auto-1',
    };

    expect(isInlineShopQuestion({ seg, modeId: 'trpg', stateFiles: stallState, isLatestAssistant: true })).toBe(true);
    // Older non-latest turns without explicit layout: shop do not auto-promote
    expect(isInlineShopQuestion({ seg, modeId: 'trpg', stateFiles: stallState, isLatestAssistant: false })).toBe(false);
    // Non-shop exploration choices do not false-positive
    const exploreSeg: QuestionSegment = {
      type: 'question',
      prompt: '下一步怎么行动？',
      choices: ['检查加密报销柜', '去找工会代表谈判', '问问老板关于失踪勇者的传闻', '🎲 再帮我想 3 个不同的选项'],
      multi: false,
      max: 1,
    };
    expect(isInlineShopQuestion({ seg: exploreSeg, modeId: 'trpg', stateFiles: stallState, isLatestAssistant: true })).toBe(false);

    // Follow-ups keep only the leave-shop choice (strip all 4 buy items + reroll)
    const followups = extractInlineShopFollowups(seg, stallState);
    expect(followups.map((f) => f.value)).toEqual(['先不买了，回去查加密柜']);

    // Rendering via SegmentList replaces old choice pills with inline shop UI
    render(<SegmentList segments={[seg]} env={makeEnv({ stateFiles: stallState })} />);
    expect(screen.getByTestId('trpg-shop-inline')).toBeTruthy();
    expect(screen.queryByText('买下毒舌发条胸针给队长甲别上')).toBeNull();
    expect(screen.queryByText(/再帮我想/)).toBeNull();
    expect(screen.getByText('先不买了，回去查加密柜')).toBeTruthy();
  });

  it('collapses answered layout: shop turns into a compact summary bar instead of a live shop', () => {
    const seg: QuestionSegment = {
      type: 'question',
      prompt: '挑完装备就出发吧',
      layout: 'shop',
      choices: [],
      multi: false,
      max: 1,
      question_message_id: 'q-done-1',
    };
    render(<SegmentList segments={[seg]} env={makeEnv({ picked: ['在商店一起结算了 1 件'] })} />);
    expect(screen.queryByTestId('trpg-shop-inline')).toBeNull();
    expect(screen.getByTestId('shop-inline-answered').textContent).toContain('挑完装备就出发吧');
  });

  it('avoids false positives on English shelf names, narrative follow-ups, and already-sold items, and syncs paired follow-up to modal checkout', async () => {
    const enAndSoldState: Record<string, unknown> = {
      ...SAMPLE_STATE,
      'game/shop.json': {
        version: 1,
        discount_pct: 0,
        stall: { title: 'Outpost Bazaar' },
        shelf: [
          { id: 'en1', kind: 'consumable', slot: 'consumable', name: 'Healing Potion', price: 40, mystery: false, revealed: true, sold: false },
          { id: 'en2', kind: 'equip', slot: 'weapon', name: 'Iron Broadsword', price: 90, mystery: false, revealed: true, sold: false },
          { id: 'sold1', kind: 'equip', slot: 'armor', name: '加密防弹夹克', price: 100, mystery: false, revealed: true, sold: true },
        ],
      },
    };
    const enExploreSeg: QuestionSegment = {
      type: 'question',
      prompt: 'What do you do next?',
      choices: ['Talk to the innkeeper about the missing hero', 'Inspect the tavern ledger in the corner'],
      multi: false,
      max: 1,
    };
    // English exploration choices must NEVER collide on 2-char Latin bigrams ("he"/"al"/"in"/"on").
    expect(isInlineShopQuestion({ seg: enExploreSeg, modeId: 'trpg', stateFiles: enAndSoldState, isLatestAssistant: true })).toBe(false);

    // Explicit layout: shop preserves narrative follow-ups and choices mentioning already-sold items.
    const explicitShopSeg: QuestionSegment = {
      type: 'question',
      prompt: '逛完想做什么？',
      layout: 'shop',
      choices: [
        '把加密U盘塞给老板换情报',
        '帮队友换上绷带',
        '穿上刚买的加密防弹夹克去巡逻',
        '🎲 再帮我想 3 个不同的选项',
      ],
      multi: false,
      max: 1,
      question_message_id: 'q-explicit-keep',
    };
    expect(extractInlineShopFollowups(explicitShopSeg, enAndSoldState).map((f) => f.value)).toEqual([
      '把加密U盘塞给老板换情报',
      '帮队友换上绷带',
      '穿上刚买的加密防弹夹克去巡逻',
    ]);

    // Pairing a follow-up in inline mode and checking out via modal preserves the paired follow-up!
    const shopAction = vi.fn(async (req: ShopActionRequest): Promise<ShopActionResult> => ({
      ok: true,
      session_id: 'sess-trpg-1',
      action: req.action,
      ...(req.action === 'checkout'
        ? { total_cost: 90, gold_after: 210, bought: [{ name: '扩音折扇', actor: '队友乙', custom_req: '' }] }
        : {}),
    }));
    const sendText = vi.fn();
    const ctx = makeCtx({ shopAction, sendText });
    const inlineSeg: QuestionSegment = {
      type: 'question',
      prompt: '买完顺便去哪？',
      layout: 'shop',
      choices: ['找掌柜打听线索'],
      multi: false,
      max: 1,
      question_message_id: 'q-sync-1',
    };
    render(<SegmentList segments={[inlineSeg]} env={makeEnv({ ctx })} />);
    expect(screen.getByTestId('shop-inline-followups').textContent).toContain('买完顺便去哪？');
    fireEvent.click(screen.getByTestId('shop-cart-toggle-sh_w1'));
    fireEvent.click(screen.getByTestId('shop-followup-0'));
    expect(useStore.getState().shopDrafts['sess-trpg-1']?.pairedFollowup?.value).toBe('找掌柜打听线索');

    cleanup();
    // Now open modal ShopSheet and check out -> still sends the paired follow-up!
    render(<ShopSheet open mode="modal" sessionId="sess-trpg-1" stateFiles={SAMPLE_STATE} ctx={ctx} onClose={vi.fn()} />);
    fireEvent.click(screen.getByTestId('shop-cart-quick-checkout'));
    await waitFor(() => {
      expect(sendText).toHaveBeenCalledWith(expect.stringContaining('找掌柜打听线索'));
    });
  });

  it('ShopSheet displays and forwards cover/redirect across shelf, evolve preview, and custom forge', async () => {
    const shareState: Record<string, unknown> = {
      ...SAMPLE_STATE,
      'game/shop.json': {
        ...(SAMPLE_STATE['game/shop.json'] as Record<string, unknown>),
        shelf: [
          {
            id: 'sh_redir',
            kind: 'equip',
            slot: 'armor',
            category: 'quirk',
            name: '甩锅风衣',
            hit: 0,
            ac: 2,
            dmg: '',
            fx: '受击时转一半给队友',
            pitch: '好用',
            redirect: '队友乙',
            recommended_actor: '队长甲',
            price: 100,
            base_price: 100,
            mystery: false,
            revealed: true,
            sold: false,
          },
        ],
      },
    };
    const shopAction = vi.fn(async (req: ShopActionRequest): Promise<ShopActionResult> => {
      if (req.action === 'evolve_preview') {
        return {
          ok: true,
          session_id: 'sess-trpg-1',
          action: 'evolve_preview',
          preview: {
            actor: '队长甲',
            slot: 'weapon',
            old_name: '木质短刃',
            name: '甩锅短刃',
            hit: 2,
            ac: 0,
            dmg: '+1',
            fx: '把一半伤害转给队友乙',
            visual: 'dagger',
            redirect: '队友乙',
            cover: '',
            delta_notes: ['命中+1', '转伤→队友乙'],
            evo_note: '加装转伤',
            custom_req: '转移一半给队友乙',
            raw_pts_delta: 2,
            price: 90,
            base_price: 90,
          },
        };
      }
      if (req.action === 'checkout') {
        return {
          ok: true,
          session_id: 'sess-trpg-1',
          action: 'checkout',
          total_cost: 90,
          gold_after: 210,
          bought: [{ name: '甩锅短刃', actor: '队长甲', custom_req: '' }],
        };
      }
      return { ok: true, session_id: 'sess-trpg-1', action: req.action };
    });
    const ctx = makeCtx({ shopAction });
    render(<ShopSheet open mode="modal" sessionId="sess-trpg-1" stateFiles={shareState} ctx={ctx} onClose={vi.fn()} />);

    // 1. Shelf card renders redirect badge
    expect(screen.getByTestId('shop-card-sh_redir').textContent).toContain('转一半给队友乙');

    // 2. Evolve preview hydrates redirect and sends it on checkout
    fireEvent.click(screen.getByRole('tab', { name: '强化升级' }));
    fireEvent.click(screen.getByRole('button', { name: 'AI 推演强化方案' }));
    await waitFor(() => expect(screen.getByTestId('shop-evolve-preview')).toBeTruthy());
    const evoShare = screen.getByTestId('shop-evolve-share');
    expect(evoShare.querySelector('button[aria-pressed="true"]')?.textContent).toContain('转一半给队友');
    fireEvent.click(screen.getByRole('button', { name: '立即强化' }));
    await waitFor(() => {
      const checkoutCall = shopAction.mock.calls.find(([r]) => r.action === 'checkout');
      expect(checkoutCall?.[0].items?.[0]).toMatchObject({ kind: 'evolve', redirect: '队友乙', cover: '' });
    });

    // 3. Custom forge allows picking cover ally and forwards it
    shopAction.mockClear();
    fireEvent.click(screen.getByRole('tab', { name: '定制锻造' }));
    fireEvent.change(screen.getByPlaceholderText(/定制装备名称/), { target: { value: '共生护符' } });
    const customShare = screen.getByTestId('shop-custom-share');
    fireEvent.click(customShare.querySelectorAll('button')[1]!); // 替队友分伤
    fireEvent.click(screen.getByRole('button', { name: '立即锻造' }));
    await waitFor(() => {
      const checkoutCall = shopAction.mock.calls.find(([r]) => r.action === 'checkout');
      expect(checkoutCall?.[0].items?.[0]).toMatchObject({ kind: 'custom', name: '共生护符', cover: '队友乙' });
    });
  });
});
