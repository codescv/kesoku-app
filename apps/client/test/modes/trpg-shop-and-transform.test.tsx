import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { setUiLanguage } from '@kesoku/ui';
import { ModePanel, ShopSheet } from '../../src/features/modes';
import type { CardContext, ShopActionRequest, ShopActionResult } from '../../src/features/cards/types';
import { actions } from '../../src/lib/store';

beforeAll(() => setUiLanguage('zh-CN'));
afterAll(() => setUiLanguage('system'));
afterEach(() => {
  cleanup();
  actions.clearShopDraft('sess-trpg-1');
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
});
