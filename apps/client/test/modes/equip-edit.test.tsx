import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ModePanel } from '../../src/features/modes/panels/ModePanel';
import { ShopSheet } from '../../src/features/modes/trpg/ShopSheet';
import { makeCtx } from '../cards/ctx';

afterEach(() => cleanup());

function partyState(extra: Record<string, unknown> = {}) {
  return {
    'game/party.json': {
      gold: 500,
      members: {
        主角: {
          role: 'player',
          hp: 30,
          max_hp: 30,
          level: 3,
          equip: {
            armor: {
              name: '旧风衣',
              ac: 1,
              fx: '原说明',
              cover: '队友甲',
              redirect: '队友甲',
              on_hit: { text: '反震', status: '', hp: 0 },
              cost: 120,
            },
          },
        },
        队友甲: { role: 'active', hp: 28, max_hp: 28, level: 3, equip: { weapon: '木剑' } },
        解说: { role: 'narrator', equip: { accessory: { name: '话筒' } } },
      },
      enemies: { 史莱姆: { hp: 20, max_hp: 20, equip: { weapon: { name: '黏液' } } } },
      ...extra,
    },
  };
}

describe('equipment concrete effects & direct editor', () => {
  it('shows edit button for solo/active members in combat, hides for enemies & readOnly, and saves fx/triggers/dual-share', async () => {
    const updateParty = vi.fn(async (patch) => ({
      ok: true as const,
      session_id: 's1',
      members: {},
      slot: patch.slot,
      equipped: patch.equip,
    }));
    const ctx = makeCtx({ updateParty });

    const { rerender } = render(<ModePanel panel="party" stateFiles={partyState()} modePrefs={{}} ctx={ctx} />);
    // Concrete flavor-only badge visible in panel
    expect(screen.getByTitle('受击 · 仅演出：反震').textContent).toContain('仅演出');
    // Only player armor + ally weapon have edit buttons (not enemy, not hidden narrator).
    expect(screen.getAllByTestId(/^equip-edit-/)).toHaveLength(2);

    // Open player armor editor
    fireEvent.click(screen.getByTestId('equip-edit-armor'));
    const sheet = screen.getByTestId('equip-edit-sheet');
    expect(within(sheet).getByText(/免费直改/)).toBeTruthy();

    // Dual-bond (cover + redirect) preserved independently
    expect((within(sheet).getByLabelText(/代扛分伤/) as HTMLSelectElement).value).toBe('队友甲');
    expect((within(sheet).getByLabelText(/转伤目标/) as HTMLSelectElement).value).toBe('队友甲');
    // Every select inside EquipEditSheet is wrapped with a custom flat SVG chevron-down caret
    const eqSelects = Array.from(sheet.querySelectorAll('select'));
    expect(eqSelects.length).toBeGreaterThanOrEqual(3);
    for (const sel of eqSelects) {
      const wrap = sel.parentElement;
      expect(wrap?.classList.contains('km-eq-select-wrap')).toBe(true);
      expect(wrap?.querySelector('.km-eq-select-caret[data-ui-icon="chevron-down"]')).toBeTruthy();
    }

    // Edit fx freely, add on_hit mechanical status + hp, enable on_dodge buffed, and save
    fireEvent.change(within(sheet).getByLabelText(/特效说明/), { target: { value: '全新自由fx+999' } });
    const hitCard = within(sheet).getByTestId('equip-trig-on_hit');
    fireEvent.change(within(hitCard).getByLabelText(/受击 状态/), { target: { value: 'staggered' } });
    fireEvent.click(within(hitCard).getByLabelText('受击 HP +1'));
    fireEvent.click(within(hitCard).getByLabelText('受击 HP +1'));
    expect(hitCard.textContent).toContain('攻击者 失衡 · 自身 HP+2');

    fireEvent.click(within(sheet).getByRole('button', { name: '保存修改' }));
    await waitFor(() => expect(updateParty).toHaveBeenCalledTimes(1));
    expect(updateParty).toHaveBeenCalledWith({
      action: 'equip_edit',
      member: '主角',
      slot: 'armor',
      equip: expect.objectContaining({
        name: '旧风衣',
        ac: 1,
        fx: '全新自由fx+999',
        cover: '队友甲',
        redirect: '队友甲',
        on_hit: { status: 'staggered', hp: 2, text: '反震' },
        on_crit: null,
        on_miss: null,
        on_dodge: null,
      }),
    });
    expect(ctx.toast).toHaveBeenCalledWith('已保存装备「旧风衣」');

    // Read-only hides all edit buttons
    rerender(<ModePanel panel="party" stateFiles={partyState()} modePrefs={{}} ctx={ctx} readOnly />);
    expect(screen.queryAllByTestId(/^equip-edit-/)).toHaveLength(0);
  });

  it('stays open and shows inline alert when equip_edit fails', async () => {
    const updateParty = vi.fn(async () => {
      throw new Error('bad dmg expr');
    });
    const ctx = makeCtx({ updateParty });
    render(<ModePanel panel="party" stateFiles={partyState()} modePrefs={{}} ctx={ctx} />);
    fireEvent.click(screen.getByTestId('equip-edit-armor'));
    fireEvent.click(screen.getByRole('button', { name: '保存修改' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('bad dmg expr');
    expect(screen.getByTestId('equip-edit-sheet')).toBeTruthy();
    expect(ctx.toast).not.toHaveBeenCalled();
  });

  it('shows concrete trigger effects on ShopSheet shelf cards and sends status/hp from Custom Forge', async () => {
    const shelf = [
      {
        id: 's1',
        kind: 'equip',
        slot: 'weapon',
        name: '震荡棍',
        hit: 1,
        price: 80,
        on_crit: { text: '重击', status: 'staggered', hp: 3 },
        on_miss: { text: '滑倒', status: '', hp: 0 },
      },
    ];
    const shopAction = vi.fn(async (req) => ({
      ok: true as const,
      session_id: 's1',
      action: req.action,
      shop: { shelf },
      bought: [],
      total_cost: 80,
      gold_after: 420,
    }));
    const ctx = makeCtx({ shopAction });
    render(
      <ShopSheet
        open
        sessionId="s1"
        stateFiles={{ ...partyState({ enemies: {} }), 'game/shop.json': { shelf } }}
        ctx={ctx}
        onClose={vi.fn()}
      />,
    );
    const card = await screen.findByTestId('shop-card-s1');
    expect(card.textContent).toContain('敌 失衡 · 自身 HP+3');
    expect(card.textContent).toContain('仅演出');
    // Shelf buyer select uses custom chevron wrapper
    const shelfSelect = card.querySelector('select');
    expect(shelfSelect?.parentElement?.classList.contains('ks-select-wrap')).toBe(true);
    expect(shelfSelect?.parentElement?.querySelector('.ks-select-caret[data-ui-icon="chevron-down"]')).toBeTruthy();

    // Switch to Custom Forge and attach on_dodge status + hp
    fireEvent.click(screen.getByRole('tab', { name: /定制锻造/ }));
    fireEvent.change(screen.getByPlaceholderText(/名称|名字/), { target: { value: '顺风鞋' } });
    fireEvent.click(screen.getByRole('button', { name: '闪避借势' }));
    const customPane = screen.getByTestId('shop-tab-custom');
    const customSelects = Array.from(customPane.querySelectorAll('select'));
    expect(customSelects.length).toBeGreaterThanOrEqual(2);
    for (const sel of customSelects) {
      const wrap = sel.parentElement;
      expect(wrap?.classList.contains('ks-select-wrap')).toBe(true);
      expect(wrap?.querySelector('.ks-select-caret[data-ui-icon="chevron-down"]')).toBeTruthy();
    }
    fireEvent.change(screen.getByLabelText('附加状态'), { target: { value: 'buffed' } });
    fireEvent.click(screen.getByLabelText('HP 变动 +1'));
    fireEvent.click(screen.getByRole('button', { name: /立即锻造/ }));

    await waitFor(() =>
      expect(shopAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'checkout',
          items: [
            expect.objectContaining({
              name: '顺风鞋',
              on_dodge: expect.objectContaining({ status: 'buffed', hp: 1 }),
            }),
          ],
        }),
      ),
    );
  });
});
