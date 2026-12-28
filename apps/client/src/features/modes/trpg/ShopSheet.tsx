import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { UiIcon, isImeEvent, useT, type MessageKey } from '@kesoku/ui';
import { trpgPhase } from '@kesoku/hud';
import type { CardContext } from '../../cards/types';
import { arr, isObj, num, obj, pick, str, type Dict } from '../../cards/util';
import { EMPTY_SHOP_DRAFT, actions, useStore, type ShopCartDraftEntry as CartEntry, type ShopPairedFollowup } from '../../../lib/store';
import { nextPickFocusTick } from '../../../lib/pick';
import type { InlineShopFollowupOption } from './inlineShop';
import {
  EQUIP_SLOT_KEYS as SLOT_KEYS,
  STATUS_LABEL_KEYS,
  TRIGGER_FIELDS,
  TRIGGER_META,
  clampTriggerHp,
  formatTriggerEffect,
  isAllowedTriggerStatus,
  parseTrigger,
  stepTriggerHp,
  type EquipSlot,
  type TriggerField,
  type TriggerObj,
} from './equipUtils';
import './shop.css';

export interface ShopSheetProps {
  open: boolean;
  sessionId: string | null;
  stateFiles: Record<string, unknown>;
  ctx: CardContext;
  readOnly?: boolean;
  /** `'modal'` renders the portaled sheet/dialog; `'inline'` embeds directly inside a chat turn. */
  mode?: 'modal' | 'inline';
  onClose?: () => void;
  /** Optional expand button callback shown in `'inline'` mode to pop open the full modal view. */
  onExpandModal?: () => void;
  /** Non-buy follow-up / leave-shop choices from the turn's ```ui block (shown in `'inline'` mode). */
  followupChoices?: readonly InlineShopFollowupOption[];
  /** Prompt line from the turn's ```ui block (shown above follow-up choices when present). */
  prompt?: string;
  /** Question message id for staging follow-up picks into Composer when the cart is empty. */
  questionMessageId?: string;
}

type ShopTab = 'shelf' | 'evolve' | 'custom';
type ShopVibe = 'random' | 'plot' | 'roast' | 'mascot' | 'epic';
type ShelfFilter = 'all' | EquipSlot | 'consumable';
type CustomTriggerKind = 'none' | TriggerField;
type CustomComboKind = '' | 'hit' | 'crit';
type ShareMode = 'none' | 'cover' | 'redirect';

interface BuyerInfo {
  key: string;
  name: string;
  role: string;
  level: number;
  equip: Record<EquipSlot, Dict | null>;
}

interface ShelfItem {
  id: string;
  kind: 'equip' | 'consumable';
  slot: EquipSlot | 'consumable';
  category: 'quirk' | 'tactical';
  name: string;
  hit: number;
  ac: number;
  dmg: string;
  fx: string;
  pitch: string;
  visual: string;
  on_miss: TriggerObj | null;
  on_crit: TriggerObj | null;
  on_hit: TriggerObj | null;
  on_dodge: TriggerObj | null;
  cover: string;
  redirect: string;
  combo_gain: string;
  effect: string;
  amount: string;
  status: string;
  qty: number;
  recommended_actor: string;
  price: number;
  base_price: number;
  mystery: boolean;
  revealed: boolean;
  mystery_clues: string[];
  unbox_reaction: string;
  sold: boolean;
}

interface EvolvePreview {
  actor: string;
  slot: EquipSlot;
  old_name: string;
  name: string;
  hit: number;
  ac: number;
  dmg: string;
  fx: string;
  visual: string;
  on_miss: TriggerObj | null;
  on_crit: TriggerObj | null;
  on_hit: TriggerObj | null;
  on_dodge: TriggerObj | null;
  cover: string;
  redirect: string;
  combo_gain: string;
  delta_notes: string[];
  evo_note: string;
  custom_req: string;
  price: number;
  base_price: number;
  origPrice?: number;
  origBasePrice?: number;
  discountPct?: number;
  baseDeltaNotes?: string[];
  curCover?: string;
  curRedirect?: string;
  baseRawPtsDelta?: number;
  origShareCount?: number;
}

const EQUIP_SLOTS: readonly EquipSlot[] = ['weapon', 'armor', 'accessory'];
const VIBES: readonly ShopVibe[] = ['random', 'plot', 'roast', 'mascot', 'epic'];
const VIBE_KEYS: Record<ShopVibe, MessageKey> = {
  random: 'shop.vibe.random',
  plot: 'shop.vibe.plot',
  roast: 'shop.vibe.roast',
  mascot: 'shop.vibe.mascot',
  epic: 'shop.vibe.epic',
};
const FIELD_ROLE_ORDER: Record<string, number> = { player: 0, active: 1, support: 2, reserve: 3 };
const FOLLOWUP_BADGE_TONE_CLASS: Record<string, string> = {
  accent: 'kc-badge-accent',
  warn: 'kc-badge-warn',
  danger: 'kc-badge-danger-soft',
  primary: 'kc-badge-primary',
  muted: 'kc-badge-neutral',
};
function followupBadgeClass(tone: string): string {
  return FOLLOWUP_BADGE_TONE_CLASS[tone.trim().toLowerCase()] ?? FOLLOWUP_BADGE_TONE_CLASS.accent!;
}

function equipStatCap(level: number): number {
  return 2 + Math.floor(Math.max(1, level) / 3);
}

function equipDmgCap(level: number): number {
  return 2 + Math.floor(Math.max(1, level) / 2);
}

function estimateEquipPrice(level: number, pts: number, discountPct: number): number {
  const lv = Math.max(1, Math.floor(level));
  const p = Math.max(1, Math.floor(pts));
  const disc = Math.max(0, Math.min(80, Math.floor(discountPct)));
  const raw = (40 + 20 * p + 10 * (lv - 1)) * (100 - disc);
  return Math.max(20, Math.ceil(raw / 1000) * 10);
}

function parseShelfItem(raw: unknown): ShelfItem | null {
  if (!isObj(raw)) return null;
  const id = pick(raw, 'id');
  if (!id) return null;
  const kindRaw = pick(raw, 'kind').toLowerCase();
  const isCons = kindRaw === 'consumable' || pick(raw, 'slot').toLowerCase() === 'consumable';
  const rawSlot = pick(raw, 'slot').toLowerCase();
  const slot: EquipSlot | 'consumable' = isCons
    ? 'consumable'
    : rawSlot === 'armor' || rawSlot === 'accessory'
      ? rawSlot
      : 'weapon';
  const price = Math.max(1, Math.trunc(num(raw.price) ?? 60));
  const basePrice = Math.max(price, Math.trunc(num(raw.base_price) ?? price));
  return {
    id,
    kind: isCons ? 'consumable' : 'equip',
    slot,
    category: pick(raw, 'category').toLowerCase() === 'tactical' ? 'tactical' : 'quirk',
    name: pick(raw, 'name', 'label') || id,
    hit: Math.trunc(num(raw.hit) ?? 0),
    ac: Math.trunc(num(raw.ac) ?? 0),
    dmg: pick(raw, 'dmg'),
    fx: pick(raw, 'fx', 'feature'),
    pitch: pick(raw, 'pitch'),
    visual: pick(raw, 'visual'),
    on_miss: parseTrigger(raw.on_miss),
    on_crit: parseTrigger(raw.on_crit),
    on_hit: parseTrigger(raw.on_hit),
    on_dodge: parseTrigger(raw.on_dodge),
    cover: pick(raw, 'cover'),
    redirect: pick(raw, 'redirect'),
    combo_gain: pick(raw, 'combo_gain').toLowerCase(),
    effect: pick(raw, 'effect').toLowerCase(),
    amount: pick(raw, 'amount'),
    status: pick(raw, 'status'),
    qty: Math.max(1, Math.trunc(num(raw.qty) ?? 1)),
    recommended_actor: pick(raw, 'recommended_actor'),
    price,
    base_price: basePrice,
    mystery: raw.mystery === true,
    revealed: raw.revealed === true || raw.mystery !== true,
    mystery_clues: arr(raw.mystery_clues)
      .map((x) => str(x).trim())
      .filter(Boolean)
      .slice(0, 3),
    unbox_reaction: pick(raw, 'unbox_reaction'),
    sold: raw.sold === true,
  };
}

function parseBuyers(party: Dict): BuyerInfo[] {
  const members = obj(party.members);
  const out: BuyerInfo[] = [];
  for (const [key, raw] of Object.entries(members)) {
    if (!isObj(raw)) continue;
    const role = pick(raw, 'role').toLowerCase();
    if (role === 'narrator') continue;
    const eqRaw = obj(raw.equip);
    const equip: Record<EquipSlot, Dict | null> = {
      weapon: isObj(eqRaw.weapon) && pick(eqRaw.weapon, 'name') ? eqRaw.weapon : null,
      armor: isObj(eqRaw.armor) && pick(eqRaw.armor, 'name') ? eqRaw.armor : null,
      accessory: isObj(eqRaw.accessory) && pick(eqRaw.accessory, 'name') ? eqRaw.accessory : null,
    };
    out.push({
      key,
      name: pick(raw, 'display_name', 'name') || key,
      role,
      level: Math.max(1, Math.trunc(num(raw.level) ?? 1)),
      equip,
    });
  }
  out.sort((a, b) => (FIELD_ROLE_ORDER[a.role] ?? 2) - (FIELD_ROLE_ORDER[b.role] ?? 2));
  return out;
}

function hasSpecialGearProps(item: Dict | null): boolean {
  if (!item) return false;
  return Boolean(
    item.exclusive === true ||
      parseTrigger(item.on_miss) ||
      parseTrigger(item.on_crit) ||
      parseTrigger(item.on_hit) ||
      parseTrigger(item.on_dodge) ||
      pick(item, 'cover') ||
      pick(item, 'redirect') ||
      pick(item, 'combo_gain') ||
      pick(item, 'custom_req'),
  );
}

function formatStatBadges(
  it: { hit?: number; ac?: number; dmg?: string },
  t: ReturnType<typeof useT>,
): string[] {
  const out: string[] = [];
  if (it.hit) out.push(`${t('trpg.attr.hit')}${it.hit > 0 ? `+${it.hit}` : it.hit}`);
  if (it.ac) out.push(`${t('trpg.attr.ac')}${it.ac > 0 ? `+${it.ac}` : it.ac}`);
  if (it.dmg) out.push(`${t('trpg.attr.dmg')}${it.dmg}`);
  return out;
}

function parseDmgInt(raw: string): number {
  const m = /([+-]?\d+)/.exec(raw || '');
  return m ? Math.max(0, Number.parseInt(m[1]!, 10)) : 0;
}

let cartSeq = 0;

export function ShopSheet({
  open,
  sessionId,
  stateFiles,
  ctx,
  readOnly = false,
  mode = 'modal',
  onClose,
  onExpandModal,
  followupChoices,
  prompt,
  questionMessageId,
}: ShopSheetProps) {
  const isInline = mode === 'inline';
  const t = useT();
  const titleId = useId();
  const party = useMemo(() => obj(stateFiles['game/party.json']), [stateFiles]);
  const ledger = useMemo(() => obj(stateFiles['game/ledger.json']), [stateFiles]);
  const shop = useMemo(() => obj(stateFiles['game/shop.json']), [stateFiles]);

  const buyers = useMemo(() => parseBuyers(party), [party]);
  const buyerByKey = useMemo(() => new Map(buyers.map((b) => [b.key, b])), [buyers]);
  const defaultBuyerKey = buyers[0]?.key ?? '';

  const gold = useMemo(() => {
    const g = num(obj(ledger.global).gold ?? party.gold);
    return g !== null && g >= 0 ? Math.floor(g) : 0;
  }, [ledger, party]);

  const phase = trpgPhase(stateFiles);
  const hasLivingEnemies = useMemo(
    () => Object.values(obj(party.enemies)).some((e) => isObj(e) && (num(e.hp) ?? 0) > 0),
    [party],
  );
  const inCombat = phase === 'combat' || hasLivingEnemies;
  const discountPct = Math.max(0, Math.min(80, Math.floor(num(shop.discount_pct) ?? 0)));

  const stall = useMemo(() => obj(shop.stall), [shop]);
  const stallTitle = pick(stall, 'title') || t('shop.title');
  const stallStyle = pick(stall, 'style');
  const shopkeeper = useMemo(() => obj(stall.shopkeeper), [stall]);
  const keeperName = pick(shopkeeper, 'name');
  const keeperGreeting = pick(shopkeeper, 'greeting');

  const shelf = useMemo(
    () => arr(shop.shelf).map(parseShelfItem).filter((x): x is ShelfItem => x !== null),
    [shop],
  );
  const unsoldCount = useMemo(() => shelf.filter((x) => !x.sold).length, [shelf]);

  // Core navigation & per-person focus
  const [tab, setTab] = useState<ShopTab>('shelf');
  const [focusActor, setFocusActor] = useState<string>('');
  const [loadoutOpen, setLoadoutOpen] = useState(false);

  // Restock & shelf filter controls
  const [vibe, setVibe] = useState<ShopVibe>('random');
  const [wish, setWish] = useState('');
  const [includeMystery, setIncludeMystery] = useState(true);
  const [slotFilter, setSlotFilter] = useState<ShelfFilter>('all');
  const [hideSold, setHideSold] = useState(false);

  // Per-session cart & card drafts live in Zustand so closing ShopSheet (or expanding inline -> modal) preserves cart & paired follow-up
  const draft = useStore((s) => (sessionId ? s.shopDrafts[sessionId] : undefined)) ?? EMPTY_SHOP_DRAFT;
  const { cart, cardBuyerById, cardReqById, cartNote, pairedFollowup } = draft;
  const [cartOpen, setCartOpen] = useState(false);
  const stagedPick = useStore((s) => s.ui.composerPick);
  const effectiveQid = questionMessageId ?? ctx.messageId;
  const activeFollowupPick =
    isInline && stagedPick && stagedPick.sessionId === sessionId && stagedPick.questionMessageId === effectiveQid
      ? stagedPick
      : null;
  const activePairedFollowup =
    pairedFollowup && (!isInline || pairedFollowup.qid === effectiveQid) ? pairedFollowup : null;

  const setPairedFollowup = useCallback(
    (next: ShopPairedFollowup | null) => {
      if (!sessionId) return;
      actions.updateShopDraft(sessionId, (prev) => {
        if (
          prev.pairedFollowup?.qid === next?.qid &&
          prev.pairedFollowup?.idx === next?.idx &&
          prev.pairedFollowup?.value === next?.value
        ) {
          return prev;
        }
        return { ...prev, pairedFollowup: next };
      });
    },
    [sessionId],
  );

  const setCart = useCallback(
    (updater: CartEntry[] | ((prev: CartEntry[]) => CartEntry[])) => {
      if (!sessionId) return;
      actions.updateShopDraft(sessionId, (prev) => {
        const nextCart = typeof updater === 'function' ? updater(prev.cart) : updater;
        return nextCart === prev.cart ? prev : { ...prev, cart: nextCart };
      });
    },
    [sessionId],
  );
  const setCardBuyerById = useCallback(
    (updater: (prev: Record<string, string>) => Record<string, string>) => {
      if (!sessionId) return;
      actions.updateShopDraft(sessionId, (prev) => ({ ...prev, cardBuyerById: updater(prev.cardBuyerById) }));
    },
    [sessionId],
  );
  const setCardReqById = useCallback(
    (updater: (prev: Record<string, string>) => Record<string, string>) => {
      if (!sessionId) return;
      actions.updateShopDraft(sessionId, (prev) => ({ ...prev, cardReqById: updater(prev.cardReqById) }));
    },
    [sessionId],
  );
  const setCartNote = useCallback(
    (val: string) => {
      if (!sessionId) return;
      actions.updateShopDraft(sessionId, (prev) => (prev.cartNote === val ? prev : { ...prev, cartNote: val }));
    },
    [sessionId],
  );

  // Evolve tab state
  const [evolveActor, setEvolveActor] = useState('');
  const [evolveSlot, setEvolveSlot] = useState<EquipSlot>('weapon');
  const [evolveWish, setEvolveWish] = useState('');
  const [evolveAvoid, setEvolveAvoid] = useState<string[]>([]);
  const [evolvePreview, setEvolvePreview] = useState<EvolvePreview | null>(null);

  // Custom forge tab state
  const [customActor, setCustomActor] = useState('');
  const [customSlot, setCustomSlot] = useState<EquipSlot>('weapon');
  const [customName, setCustomName] = useState('');
  const [customHit, setCustomHit] = useState(1);
  const [customAc, setCustomAc] = useState(0);
  const [customDmg, setCustomDmg] = useState(1);
  const [customTrigger, setCustomTrigger] = useState<CustomTriggerKind>('none');
  const [customTriggerStatus, setCustomTriggerStatus] = useState('');
  const [customTriggerHp, setCustomTriggerHp] = useState(0);
  const [customTriggerText, setCustomTriggerText] = useState('');
  const [customCombo, setCustomCombo] = useState<CustomComboKind>('');
  const [customShareMode, setCustomShareMode] = useState<ShareMode>('none');
  const [customShareTarget, setCustomShareTarget] = useState('');
  const [customFx, setCustomFx] = useState('');
  const [customVisual, setCustomVisual] = useState('');
  const [customReq, setCustomReq] = useState('');

  // Async busy & feedback
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  const sessionIdRef = useRef<string | null>(sessionId);
  sessionIdRef.current = sessionId;
  const openRef = useRef(open);
  openRef.current = open;
  const activeRpcRef = useRef<{ sid: string; token: number } | null>(null);
  const rpcSeqRef = useRef(0);
  const backdropDownRef = useRef(false);
  const syncedShowForSessionRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      activeRpcRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!open) {
      activeRpcRef.current = null;
      setBusyKey(null);
    }
  }, [open]);

  // Reset local tab/modal controls on session switch (persisted per-session cart stays keyed by sessionId in store)
  useEffect(() => {
    activeRpcRef.current = null;
    setTab('shelf');
    setFocusActor('');
    setLoadoutOpen(false);
    setWish('');
    setSlotFilter('all');
    setHideSold(false);
    setCartOpen(false);
    setEvolveWish('');
    setEvolveAvoid([]);
    setEvolvePreview(null);
    setCustomName('');
    setCustomFx('');
    setCustomVisual('');
    setCustomReq('');
    setCustomTrigger('none');
    setCustomTriggerStatus('');
    setCustomTriggerHp(0);
    setCustomTriggerText('');
    setCustomCombo('');
    setCustomShareMode('none');
    setCustomShareTarget('');
    setBusyKey(null);
    setErrorText(null);
    syncedShowForSessionRef.current = null;
  }, [sessionId]);

  // Keep actor selections valid when party changes
  useEffect(() => {
    if (focusActor && !buyerByKey.has(focusActor)) setFocusActor('');
    if (!evolveActor || !buyerByKey.has(evolveActor)) {
      setEvolveActor(focusActor && buyerByKey.has(focusActor) ? focusActor : defaultBuyerKey);
    }
    if (!customActor || !buyerByKey.has(customActor)) {
      setCustomActor(focusActor && buyerByKey.has(focusActor) ? focusActor : defaultBuyerKey);
    }
  }, [buyerByKey, defaultBuyerKey, focusActor, evolveActor, customActor]);

  // Hydrate vibe only when the primitive shop.vibe changes (never clobber user's vibe pick on unrelated syncs)
  const shopVibe = pick(shop, 'vibe');
  useEffect(() => {
    if (VIBES.includes(shopVibe as ShopVibe)) setVibe(shopVibe as ShopVibe);
  }, [shopVibe]);

  // Auto-prune shelf items from cart if a restock removed or sold them (and sync twisted name/slot/price)
  useEffect(() => {
    const byId = new Map(shelf.map((it) => [it.id, it]));
    setCart((prev) => {
      let changed = false;
      const next: CartEntry[] = [];
      for (const entry of prev) {
        if (entry.shelfItemId) {
          const live = byId.get(entry.shelfItemId);
          if (!live || live.sold) {
            changed = true;
            continue;
          }
          const isHidden = live.mystery && !live.revealed;
          const liveName = isHidden
            ? t('shop.mysteryTitle', { slot: t(SLOT_KEYS[live.slot as EquipSlot] ?? 'trpg.slot.weapon') })
            : live.name;
          if (liveName !== entry.name || live.price !== entry.price || live.slot !== entry.slot || isHidden !== Boolean(entry.mystery)) {
            changed = true;
            next.push({
              ...entry,
              name: liveName,
              slot: live.slot,
              price: live.price,
              mystery: isHidden,
            });
            continue;
          }
        }
        next.push(entry);
      }
      return changed ? next : prev;
    });
  }, [shelf, setCart, t]);

  // Keep shared pairedFollowup consistent when cart empties, question changes, or user adds an item while a follow-up is staged.
  useEffect(() => {
    if (!sessionId) return;
    if (cart.length === 0) {
      if (pairedFollowup) setPairedFollowup(null);
      return;
    }
    if (isInline && pairedFollowup && pairedFollowup.qid !== effectiveQid) {
      setPairedFollowup(null);
    }
    if (isInline && activeFollowupPick && activeFollowupPick.items.length === 1) {
      const stagedVal = activeFollowupPick.items[0]!.value;
      const match = (followupChoices ?? []).find((f) => f.value === stagedVal);
      if (match) {
        setPairedFollowup({ qid: effectiveQid, idx: match.idx, value: match.value });
      }
      actions.setUi({ composerPick: null });
    }
  }, [sessionId, cart.length, isInline, effectiveQid, pairedFollowup, setPairedFollowup, activeFollowupPick, followupChoices]);

  // Hydrate shop.json when opening modal (or when inline renders with an empty shelf)
  const shopActionRef = useRef(ctx.shopAction);
  shopActionRef.current = ctx.shopAction;
  const shelfCount = shelf.length;
  useEffect(() => {
    if (!open || !sessionId) {
      syncedShowForSessionRef.current = null;
      return;
    }
    if (isInline && shelfCount > 0) return;
    if (!shopActionRef.current) return;
    if (syncedShowForSessionRef.current === sessionId) return;
    syncedShowForSessionRef.current = sessionId;
    const reqSid = sessionId;
    void shopActionRef.current({ action: 'show' }).catch(() => {
      if (sessionIdRef.current === reqSid) {
        syncedShowForSessionRef.current = null;
      }
    });
  }, [open, sessionId, isInline, shelfCount]);

  // Escape layering (modal only): close Cart Drawer first, then close ShopSheet
  useEffect(() => {
    if (!open || isInline) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || isImeEvent(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (cartOpen) {
        setCartOpen(false);
        return;
      }
      onClose?.();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, isInline, cartOpen, onClose]);

  // Helpers
  const focusedBuyer = focusActor ? buyerByKey.get(focusActor) ?? null : null;

  const selectFocusActor = useCallback(
    (key: string) => {
      setFocusActor(key);
      if (key) {
        setEvolveActor(key);
        setCustomActor(key);
        setEvolvePreview(null);
        setEvolveAvoid([]);
      } else {
        setLoadoutOpen(false);
      }
    },
    [],
  );

  const buyerForShelfItem = useCallback(
    (it: ShelfItem): string => {
      if (it.kind === 'consumable') return '';
      const isHiddenMystery = it.mystery && !it.revealed;
      const isSelfShare = (k: string) => Boolean(!isHiddenMystery && k && (it.cover === k || it.redirect === k));
      const explicit = cardBuyerById[it.id];
      if (explicit && buyerByKey.has(explicit)) return explicit;
      if (focusActor && buyerByKey.has(focusActor) && !isSelfShare(focusActor)) return focusActor;
      if (it.recommended_actor && buyerByKey.has(it.recommended_actor) && !isSelfShare(it.recommended_actor)) {
        return it.recommended_actor;
      }
      if (defaultBuyerKey && !isSelfShare(defaultBuyerKey)) return defaultBuyerKey;
      const firstValid = buyers.find((b) => !isSelfShare(b.key));
      return firstValid?.key ?? defaultBuyerKey;
    },
    [cardBuyerById, buyerByKey, buyers, focusActor, defaultBuyerKey],
  );

  const updateShelfReq = useCallback((itemId: string, val: string) => {
    setCardReqById((prev) => ({ ...prev, [itemId]: val }));
    setCart((prev) =>
      prev.some((c) => c.shelfItemId === itemId)
        ? prev.map((c) => (c.shelfItemId === itemId ? { ...c, custom_req: val } : c))
        : prev,
    );
  }, []);

  const updateShelfBuyer = useCallback((itemId: string, actorKey: string) => {
    setCardBuyerById((prev) => ({ ...prev, [itemId]: actorKey }));
    setCart((prev) =>
      prev.some((c) => c.shelfItemId === itemId)
        ? prev.map((c) => (c.shelfItemId === itemId ? { ...c, actor: actorKey } : c))
        : prev,
    );
  }, []);

  const updateCartItemReq = useCallback((uid: string, shelfItemId: string | undefined, val: string) => {
    setCart((prev) => prev.map((c) => (c.uid === uid ? { ...c, custom_req: val } : c)));
    if (shelfItemId) {
      setCardReqById((prev) => ({ ...prev, [shelfItemId]: val }));
    }
  }, []);

  // Gear needs banner text (squad or focused actor)
  const needsSummary = useMemo(() => {
    const targets = focusedBuyer ? [focusedBuyer] : buyers;
    if (!targets.length) return '';
    const counts: Record<EquipSlot, number> = { weapon: 0, armor: 0, accessory: 0 };
    for (const b of targets) {
      for (const sl of EQUIP_SLOTS) {
        if (!b.equip[sl]) counts[sl] += 1;
      }
    }
    const gaps = EQUIP_SLOTS.filter((sl) => counts[sl] > 0).map((sl) =>
      focusedBuyer ? t(SLOT_KEYS[sl]) : `${t(SLOT_KEYS[sl])}×${counts[sl]}`,
    );
    if (!gaps.length) return t('shop.allGeared');
    const joined = gaps.join(' · ');
    return focusedBuyer
      ? t('shop.needsActor', { name: focusedBuyer.name, gaps: joined })
      : t('shop.needsSquad', { gaps: joined });
  }, [focusedBuyer, buyers, t]);

  // Filtered shelf items
  const visibleShelf = useMemo(() => {
    return shelf.filter((it) => {
      if (hideSold && it.sold) return false;
      if (slotFilter !== 'all' && it.slot !== slotFilter) return false;
      return true;
    });
  }, [shelf, hideSold, slotFilter]);

  // Cart derived metrics
  const cartTotal = useMemo(() => cart.reduce((sum, c) => sum + c.price, 0), [cart]);
  const cartLeft = gold - cartTotal;
  const cartOverBudget = cartLeft < 0;
  const cartConflictKeys = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of cart) {
      if (c.kind === 'consumable' || c.slot === 'consumable' || !c.actor) continue;
      const k = `${c.actor}:${c.slot}`;
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    const conflicts = new Set<string>();
    for (const [k, n] of counts.entries()) {
      if (n > 1) conflicts.add(k);
    }
    return conflicts;
  }, [cart]);
  const hasCartConflict = cartConflictKeys.size > 0;

  // Custom forge caps & live price
  const activeCustomBuyer = buyerByKey.get(customActor) ?? buyers[0] ?? null;
  const customSharePeers = useMemo(
    () => buyers.filter((b) => b.key !== activeCustomBuyer?.key),
    [buyers, activeCustomBuyer],
  );
  const customLevel = activeCustomBuyer?.level ?? 1;
  const hitCap = equipStatCap(customLevel);
  const acCap = equipStatCap(customLevel);
  const dmgCap = equipDmgCap(customLevel);

  // Clamp custom steppers & keep damage-share peer distinct from the wearer when switching buyer
  useEffect(() => {
    setCustomHit((v) => Math.min(v, hitCap));
    setCustomAc((v) => Math.min(v, acCap));
    setCustomDmg((v) => Math.min(v, dmgCap));
  }, [hitCap, acCap, dmgCap]);

  useEffect(() => {
    if (customShareMode === 'none') return;
    if (!customSharePeers.length) {
      setCustomShareMode('none');
      setCustomShareTarget('');
    } else if (!customSharePeers.some((b) => b.key === customShareTarget)) {
      setCustomShareTarget(customSharePeers[0]!.key);
    }
  }, [customShareMode, customSharePeers, customShareTarget]);

  const customPts = useMemo(() => {
    let pts = Math.abs(customHit) + Math.abs(customAc) + Math.min(5, Math.abs(customDmg));
    if (customTrigger !== 'none') pts += 1;
    if (customCombo) pts += 1;
    if (customShareMode !== 'none' && customShareTarget) pts += 1;
    return pts;
  }, [customHit, customAc, customDmg, customTrigger, customCombo, customShareMode, customShareTarget]);

  const customPrice = useMemo(
    () => estimateEquipPrice(customLevel, Math.max(1, customPts), discountPct),
    [customLevel, customPts, discountPct],
  );

  // RPC runner helper (synchronous ref lock prevents same-frame double-submit before React disables buttons)
  const runShopRpc = useCallback(
    async (key: string, req: Parameters<NonNullable<CardContext['shopAction']>>[0]) => {
      if (!openRef.current || !ctx.shopAction || !sessionId) return null;
      if (activeRpcRef.current && activeRpcRef.current.sid === sessionId) return null;
      const reqSid = sessionId;
      const token = ++rpcSeqRef.current;
      activeRpcRef.current = { sid: reqSid, token };
      setBusyKey(key);
      setErrorText(null);
      try {
        const res = await ctx.shopAction(req);
        if (!openRef.current || sessionIdRef.current !== reqSid || activeRpcRef.current?.token !== token) return null;
        if (res.fallback_reason && req.mode !== 'local') {
          ctx.toast(t('shop.fallbackToast'));
        }
        return res;
      } catch (err) {
        if (openRef.current && sessionIdRef.current === reqSid && activeRpcRef.current?.token === token) {
          if ((err as { code?: unknown } | null)?.code === 'SHOP_ACTION_IN_FLIGHT') return null;
          const msg = err instanceof Error && err.message.trim() ? err.message.trim() : t('shop.opFailed');
          setErrorText(msg);
        }
        return null;
      } finally {
        if (activeRpcRef.current?.token === token) {
          activeRpcRef.current = null;
          if (sessionIdRef.current === reqSid) setBusyKey(null);
        }
      }
    },
    [ctx, sessionId, t],
  );

  // Actions
  const handleRestock = useCallback(
    async (mode: 'ai' | 'local') => {
      if (readOnly || !buyers.length) return;
      const cleanWish = wish.trim();
      await runShopRpc(`restock:${mode}`, {
        action: 'restock',
        ...(focusActor ? { actor: focusActor } : {}),
        vibe,
        ...(cleanWish ? { wish: cleanWish } : {}),
        mode,
        include_mystery: includeMystery,
      });
    },
    [readOnly, buyers.length, wish, focusActor, vibe, includeMystery, runShopRpc],
  );

  const handleTwist = useCallback(
    async (itemId: string) => {
      if (readOnly) return;
      const cleanWish = wish.trim();
      await runShopRpc(`twist:${itemId}`, {
        action: 'twist',
        item_id: itemId,
        ...(cleanWish ? { wish: cleanWish } : {}),
        direction: 'wilder',
        mode: 'ai',
      });
    },
    [readOnly, wish, runShopRpc],
  );

  const handleReveal = useCallback(
    async (itemId: string) => {
      if (readOnly) return;
      await runShopRpc(`reveal:${itemId}`, {
        action: 'reveal',
        item_id: itemId,
      });
    },
    [readOnly, runShopRpc],
  );

  const toggleShelfInCart = useCallback(
    (it: ShelfItem) => {
      const existing = cart.find((c) => c.shelfItemId === it.id);
      if (existing) {
        setCart((prev) => prev.filter((c) => c.uid !== existing.uid));
        return;
      }
      const actor = buyerForShelfItem(it);
      if (actor) {
        setCardBuyerById((prev) => (prev[it.id] === actor ? prev : { ...prev, [it.id]: actor }));
      }
      const isHiddenMystery = it.mystery && !it.revealed;
      const label = isHiddenMystery
        ? t('shop.mysteryTitle', { slot: t(SLOT_KEYS[it.slot as EquipSlot] ?? 'trpg.slot.weapon') })
        : it.name;
      setCart((prev) => [
        ...prev,
        {
          uid: `cart_${++cartSeq}`,
          kind: it.kind === 'consumable' ? 'consumable' : 'shelf',
          shelfItemId: it.id,
          actor,
          slot: it.slot,
          name: label,
          price: it.price,
          custom_req: (cardReqById[it.id] ?? '').trim(),
          mystery: isHiddenMystery,
        },
      ]);
    },
    [cart, buyerForShelfItem, cardReqById, t],
  );

  const buildWireItems = useCallback((entries: CartEntry[]): Record<string, unknown>[] => {
    return entries.map((c) => {
      if (c.shelfItemId) {
        return {
          kind: c.kind === 'consumable' ? 'consumable' : 'shelf',
          shelf_item_id: c.shelfItemId,
          ...(c.actor ? { actor: c.actor } : {}),
          ...(c.custom_req.trim() ? { custom_req: c.custom_req.trim() } : {}),
        };
      }
      return {
        kind: c.kind,
        actor: c.actor,
        slot: c.slot,
        name: c.name,
        hit: c.hit ?? 0,
        ac: c.ac ?? 0,
        dmg: c.dmg ?? '',
        fx: c.fx ?? '',
        visual: c.visual ?? '',
        ...(c.on_miss ? { on_miss: c.on_miss } : {}),
        ...(c.on_crit ? { on_crit: c.on_crit } : {}),
        ...(c.on_hit ? { on_hit: c.on_hit } : {}),
        ...(c.on_dodge ? { on_dodge: c.on_dodge } : {}),
        ...(c.kind === 'evolve'
          ? c.cover !== undefined
            ? { cover: c.cover }
            : {}
          : c.cover
            ? { cover: c.cover }
            : {}),
        ...(c.kind === 'evolve'
          ? c.redirect !== undefined
            ? { redirect: c.redirect }
            : {}
          : c.redirect
            ? { redirect: c.redirect }
            : {}),
        ...(c.combo_gain ? { combo_gain: c.combo_gain } : {}),
        ...(c.custom_req.trim() ? { custom_req: c.custom_req.trim() } : {}),
      };
    });
  }, []);

  const executeCheckout = useCallback(
    async (entries: CartEntry[], opts: { sendToChat: boolean; note?: string; clearCart?: boolean; closeOnDone?: boolean }): Promise<boolean> => {
      if (readOnly || inCombat || !entries.length) return false;
      const cleanNote = (opts.note ?? '').trim();
      const res = await runShopRpc('checkout', {
        action: 'checkout',
        items: buildWireItems(entries),
        ...(cleanNote ? { note: cleanNote } : {}),
      });
      if (!res) return false;
      const boughtList = arr(res.bought).filter(isObj) as Dict[];
      const count = boughtList.length || entries.length;
      const total = num(res.total_cost) ?? entries.reduce((s, x) => s + x.price, 0);
      ctx.toast(t('shop.checkedOutToast', { count, total }));
      if (opts.clearCart) {
        setCart([]);
        setCartNote('');
        setCartOpen(false);
      } else {
        const boughtShelfIds = new Set(entries.map((e) => e.shelfItemId).filter(Boolean));
        if (boughtShelfIds.size) {
          setCart((prev) => prev.filter((c) => !c.shelfItemId || !boughtShelfIds.has(c.shelfItemId)));
        }
      }
      if (opts.sendToChat) {
        const pairedValue = activePairedFollowup?.value?.trim() || '';
        const parts = (boughtList.length ? boughtList : entries).map((b) => {
          const itemName = isObj(b) ? pick(b, 'name') : '';
          const actorKey = isObj(b) ? pick(b, 'actor') : '';
          const actorName = actorKey ? (buyerByKey.get(actorKey)?.name || actorKey) : t('shop.sharedBagTarget');
          const req = isObj(b) ? pick(b, 'custom_req') : '';
          return `${actorName}「${itemName}」${req ? `（${req}）` : ''}`;
        });
        let msg = t('shop.checkoutChatMsg', { count, total, items: parts.join('、') });
        if (cleanNote) msg += `｜${cleanNote}`;
        if (pairedValue) msg += t('shop.checkoutFollowupJoin', { action: pairedValue });
        if (pairedFollowup) setPairedFollowup(null);
        const curPick = useStore.getState().ui.composerPick;
        if (curPick && curPick.sessionId === sessionId) {
          actions.setUi({ composerPick: null });
        }
        if (opts.closeOnDone) onClose?.();
        ctx.sendText(msg);
      } else if (opts.closeOnDone) {
        onClose?.();
      }
      return true;
    },
    [
      readOnly,
      inCombat,
      runShopRpc,
      buildWireItems,
      ctx,
      t,
      buyerByKey,
      onClose,
      setCart,
      setCartNote,
      activePairedFollowup,
      pairedFollowup,
      setPairedFollowup,
      sessionId,
    ],
  );

  const handleQuickBuyShelf = useCallback(
    async (it: ShelfItem) => {
      if (readOnly || inCombat || it.sold || gold < it.price) return;
      const actor = buyerForShelfItem(it);
      const entry: CartEntry = {
        uid: `quick_${++cartSeq}`,
        kind: it.kind === 'consumable' ? 'consumable' : 'shelf',
        shelfItemId: it.id,
        actor,
        slot: it.slot,
        name: it.name,
        price: it.price,
        custom_req: (cardReqById[it.id] ?? '').trim(),
      };
      await executeCheckout([entry], { sendToChat: true, clearCart: false, closeOnDone: true });
    },
    [readOnly, inCombat, gold, buyerForShelfItem, cardReqById, executeCheckout],
  );

  // Evolve handlers
  const activeEvolveBuyer = buyerByKey.get(evolveActor) ?? buyers[0] ?? null;
  const activeEvolveCurrent = activeEvolveBuyer?.equip[evolveSlot] ?? null;

  const handleGenerateEvolve = useCallback(
    async (mode: 'ai' | 'local', reroll = false) => {
      if (readOnly || !activeEvolveBuyer || !activeEvolveCurrent) return;
      const nextAvoid = reroll && evolvePreview?.name ? [...evolveAvoid, evolvePreview.name].slice(-6) : evolveAvoid;
      const res = await runShopRpc(`evolve:${mode}`, {
        action: 'evolve_preview',
        actor: activeEvolveBuyer.key,
        slot: evolveSlot,
        ...(evolveWish.trim() ? { wish: evolveWish.trim() } : {}),
        ...(nextAvoid.length ? { avoid: nextAvoid.join('|') } : {}),
        mode,
      });
      if (!res || !isObj(res.preview)) return;
      const p = res.preview;
      const parsed: EvolvePreview = {
        actor: pick(p, 'actor') || activeEvolveBuyer.key,
        slot: (pick(p, 'slot') as EquipSlot) || evolveSlot,
        old_name: pick(p, 'old_name') || pick(activeEvolveCurrent, 'name'),
        name: pick(p, 'name'),
        hit: Math.trunc(num(p.hit) ?? 0),
        ac: Math.trunc(num(p.ac) ?? 0),
        dmg: pick(p, 'dmg'),
        fx: pick(p, 'fx'),
        visual: pick(p, 'visual'),
        on_miss: parseTrigger(p.on_miss),
        on_crit: parseTrigger(p.on_crit),
        on_hit: parseTrigger(p.on_hit),
        on_dodge: parseTrigger(p.on_dodge),
        cover: pick(p, 'cover'),
        redirect: pick(p, 'redirect'),
        combo_gain: pick(p, 'combo_gain').toLowerCase(),
        delta_notes: arr(p.delta_notes).map((x) => str(x)).filter(Boolean),
        evo_note: pick(p, 'evo_note'),
        custom_req: pick(p, 'custom_req'),
        price: Math.max(20, Math.trunc(num(p.price) ?? 60)),
        base_price: Math.max(20, Math.trunc(num(p.base_price) ?? num(p.price) ?? 60)),
        origPrice: Math.max(20, Math.trunc(num(p.price) ?? 60)),
        origBasePrice: Math.max(20, Math.trunc(num(p.base_price) ?? num(p.price) ?? 60)),
        discountPct:
          num(p.discount_pct) !== null
            ? Math.max(0, Math.min(80, Math.trunc(num(p.discount_pct)!)))
            : discountPct,
        baseDeltaNotes: arr(p.delta_notes)
          .map((x) => str(x))
          .filter((d) => Boolean(d) && !/^(?:替.+分伤|转伤→.+)$/.test(d)),
        curCover: pick(activeEvolveCurrent, 'cover'),
        curRedirect: pick(activeEvolveCurrent, 'redirect'),
        ...(num(p.raw_pts_delta) !== null ? { baseRawPtsDelta: Math.trunc(num(p.raw_pts_delta)!) } : {}),
        origShareCount: (pick(p, 'cover') ? 1 : 0) + (pick(p, 'redirect') ? 1 : 0),
      };
      setEvolveAvoid(nextAvoid);
      setEvolvePreview(parsed);
    },
    [readOnly, activeEvolveBuyer, activeEvolveCurrent, evolvePreview, evolveAvoid, evolveSlot, evolveWish, discountPct, runShopRpc],
  );

  const updateEvolveShare = useCallback(
    (mode: ShareMode, target: string) => {
      setEvolvePreview((prev) => {
        if (!prev) return prev;
        const peers = buyers.filter((b) => b.key !== prev.actor);
        const resolvedTarget =
          mode === 'none'
            ? ''
            : target && peers.some((b) => b.key === target)
              ? target
              : peers[0]?.key ?? '';
        const nextCover = mode === 'cover' ? resolvedTarget : '';
        const nextRedirect = mode === 'redirect' ? resolvedTarget : '';
        let nextPrice = prev.price;
        let nextBasePrice = prev.base_price;
        if (prev.baseRawPtsDelta !== undefined) {
          const nextCount = (nextCover ? 1 : 0) + (nextRedirect ? 1 : 0);
          const origCount = prev.origShareCount ?? 0;
          const origFeePts = Math.max(1, prev.baseRawPtsDelta);
          const feePts = Math.max(1, prev.baseRawPtsDelta + (nextCount - origCount));
          if (feePts === origFeePts && prev.origPrice !== undefined && prev.origBasePrice !== undefined) {
            nextPrice = prev.origPrice;
            nextBasePrice = prev.origBasePrice;
          } else {
            const lv = buyerByKey.get(prev.actor)?.level ?? 1;
            const effDisc = prev.discountPct ?? discountPct;
            nextPrice = estimateEquipPrice(lv, feePts, effDisc);
            nextBasePrice = estimateEquipPrice(lv, feePts, 0);
          }
        }
        const baseNotes =
          prev.baseDeltaNotes ?? prev.delta_notes.filter((d) => !/^(?:替.+分伤|转伤→.+)$/.test(d));
        const nextDeltaNotes = [...baseNotes];
        if (nextCover && nextCover !== (prev.curCover ?? '')) {
          nextDeltaNotes.push(t('shop.shareCoverBadge', { name: buyerByKey.get(nextCover)?.name || nextCover }));
        }
        if (nextRedirect && nextRedirect !== (prev.curRedirect ?? '')) {
          nextDeltaNotes.push(t('shop.shareRedirectBadge', { name: buyerByKey.get(nextRedirect)?.name || nextRedirect }));
        }
        return {
          ...prev,
          cover: nextCover,
          redirect: nextRedirect,
          delta_notes: nextDeltaNotes,
          price: nextPrice,
          base_price: nextBasePrice,
        };
      });
    },
    [buyers, buyerByKey, discountPct, t],
  );

  const buildEvolveEntry = useCallback((): CartEntry | null => {
    if (!evolvePreview || !evolvePreview.name.trim()) return null;
    return {
      uid: `evo_${++cartSeq}`,
      kind: 'evolve',
      actor: evolvePreview.actor,
      slot: evolvePreview.slot,
      name: evolvePreview.name.trim(),
      price: evolvePreview.price,
      custom_req: evolvePreview.custom_req.trim(),
      hit: evolvePreview.hit,
      ac: evolvePreview.ac,
      dmg: evolvePreview.dmg,
      fx: evolvePreview.fx.trim(),
      visual: evolvePreview.visual,
      on_miss: evolvePreview.on_miss,
      on_crit: evolvePreview.on_crit,
      on_hit: evolvePreview.on_hit,
      on_dodge: evolvePreview.on_dodge,
      cover: evolvePreview.cover,
      redirect: evolvePreview.redirect,
      combo_gain: evolvePreview.combo_gain,
      oldName: evolvePreview.old_name,
    };
  }, [evolvePreview]);

  // Custom Forge handlers
  const handleCustomIdea = useCallback(async () => {
    if (readOnly || !activeCustomBuyer) return;
    const res = await runShopRpc('idea', {
      action: 'idea',
      actor: activeCustomBuyer.key,
      slot: customSlot,
      ...(customName.trim() ? { seed: customName.trim() } : {}),
      vibe,
      mode: 'ai',
    });
    if (!res || !isObj(res.idea)) return;
    const idea = res.idea;
    setCustomName(pick(idea, 'name'));
    setCustomHit(Math.max(0, Math.min(hitCap, Math.trunc(num(idea.hit) ?? 0))));
    setCustomAc(Math.max(0, Math.min(acCap, Math.trunc(num(idea.ac) ?? 0))));
    setCustomDmg(Math.max(0, Math.min(dmgCap, parseDmgInt(pick(idea, 'dmg')))));
    setCustomFx(pick(idea, 'fx'));
    setCustomVisual(pick(idea, 'visual'));
    const cg = pick(idea, 'combo_gain').toLowerCase();
    setCustomCombo(cg === 'hit' || cg === 'crit' ? cg : '');
    const ideaRed = pick(idea, 'redirect');
    const ideaCov = pick(idea, 'cover');
    if (ideaRed && ideaRed !== activeCustomBuyer.key && buyerByKey.has(ideaRed)) {
      setCustomShareMode('redirect');
      setCustomShareTarget(ideaRed);
    } else if (ideaCov && ideaCov !== activeCustomBuyer.key && buyerByKey.has(ideaCov)) {
      setCustomShareMode('cover');
      setCustomShareTarget(ideaCov);
    } else {
      setCustomShareMode('none');
      setCustomShareTarget('');
    }
    const trigPairs: Array<[TriggerField, TriggerObj | null]> = TRIGGER_FIELDS.map((field) => [field, parseTrigger(idea[field])]);
    const hitTrig = trigPairs.find(([, trObj]) => trObj !== null);
    if (hitTrig) {
      const [field, trObj] = hitTrig;
      const meta = TRIGGER_META[field];
      const st = trObj!.status && isAllowedTriggerStatus(field, trObj!.status.toLowerCase()) ? trObj!.status.toLowerCase() : '';
      const hp = trObj!.hp ? clampTriggerHp(trObj!.hp, meta.shopHpMin, meta.shopHpMax) : 0;
      setCustomTrigger(field);
      setCustomTriggerStatus(st);
      setCustomTriggerHp(hp);
      setCustomTriggerText(trObj!.text);
    } else {
      setCustomTrigger('none');
      setCustomTriggerStatus('');
      setCustomTriggerHp(0);
      setCustomTriggerText('');
    }
  }, [readOnly, activeCustomBuyer, customSlot, customName, vibe, hitCap, acCap, dmgCap, buyerByKey, runShopRpc]);

  const buildCustomEntry = useCallback((): CartEntry | null => {
    if (!activeCustomBuyer || !customName.trim() || customPts <= 0) return null;
    let trigObj: TriggerObj | null = null;
    if (customTrigger !== 'none') {
      const meta = TRIGGER_META[customTrigger];
      const st = isAllowedTriggerStatus(customTrigger, customTriggerStatus) ? customTriggerStatus : '';
      const hp = clampTriggerHp(customTriggerHp, meta.shopHpMin, meta.shopHpMax);
      const eff = formatTriggerEffect(customTrigger, { status: st, hp }, t);
      const fallbackText = !eff.flavorOnly
        ? eff.summary
        : t(
            customTrigger === 'on_crit'
              ? 'shop.customTriggerCrit'
              : customTrigger === 'on_miss'
                ? 'shop.customTriggerMiss'
                : customTrigger === 'on_hit'
                  ? 'shop.customTriggerHit'
                  : 'shop.customTriggerDodge',
          );
      trigObj = {
        text: (customTriggerText.trim() || fallbackText).slice(0, 56),
        ...(st ? { status: st } : {}),
        ...(hp !== 0 ? { hp } : {}),
      };
    }
    return {
      uid: `custom_${++cartSeq}`,
      kind: 'custom',
      actor: activeCustomBuyer.key,
      slot: customSlot,
      name: customName.trim(),
      price: customPrice,
      custom_req: customReq.trim(),
      hit: customHit,
      ac: customAc,
      dmg: customDmg > 0 ? `+${customDmg}` : '',
      fx: customFx.trim(),
      visual: customVisual.trim(),
      ...(customTrigger === 'on_crit' && trigObj ? { on_crit: trigObj } : {}),
      ...(customTrigger === 'on_miss' && trigObj ? { on_miss: trigObj } : {}),
      ...(customTrigger === 'on_hit' && trigObj ? { on_hit: trigObj } : {}),
      ...(customTrigger === 'on_dodge' && trigObj ? { on_dodge: trigObj } : {}),
      ...(customShareMode === 'cover' && customShareTarget ? { cover: customShareTarget } : {}),
      ...(customShareMode === 'redirect' && customShareTarget ? { redirect: customShareTarget } : {}),
      ...(customCombo ? { combo_gain: customCombo } : {}),
    };
  }, [
    activeCustomBuyer,
    customName,
    customPts,
    customTrigger,
    customTriggerStatus,
    customTriggerHp,
    customTriggerText,
    customSlot,
    customPrice,
    customReq,
    customHit,
    customAc,
    customDmg,
    customFx,
    customVisual,
    customShareMode,
    customShareTarget,
    customCombo,
    t,
  ]);

  const handleBackdropDown = (e: ReactPointerEvent<HTMLDivElement> | ReactMouseEvent<HTMLDivElement>) => {
    backdropDownRef.current = e.target === e.currentTarget;
  };
  const handleBackdropClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    const shouldClose = e.target === e.currentTarget && backdropDownRef.current;
    backdropDownRef.current = false;
    if (shouldClose) onClose?.();
  };

  const handleFollowupClick = (opt: InlineShopFollowupOption, e: ReactMouseEvent<HTMLButtonElement>) => {
    if (readOnly || !sessionId) return;
    if (cart.length > 0) {
      const same = activePairedFollowup?.idx === opt.idx && activePairedFollowup.value === opt.value;
      setPairedFollowup(same ? null : { qid: effectiveQid, idx: opt.idx, value: opt.value });
      if (activeFollowupPick) actions.setUi({ composerPick: null });
      return;
    }
    const alreadyOn = activeFollowupPick?.items.some((it) => it.value === opt.value);
    if (alreadyOn) {
      actions.setUi({ composerPick: null });
      return;
    }
    const focusTick = nextPickFocusTick(e) ?? activeFollowupPick?.focusTick;
    actions.setUi({
      composerPick: {
        sessionId,
        questionMessageId: effectiveQid,
        items: [
          {
            value: opt.value,
            label: opt.label,
            ...(opt.subtitle ? { subtitle: opt.subtitle } : {}),
            key: String(opt.idx),
          },
        ],
        multi: false,
        max: 1,
        ...(prompt ? { prompt } : {}),
        ...(focusTick !== undefined ? { focusTick } : {}),
      },
    });
  };

  const handleWishKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !isImeEvent(e)) {
      e.preventDefault();
      void handleRestock('ai');
    }
  };

  if (!open || !sessionId) return null;

  const restockLabel = busyKey?.startsWith('restock:')
    ? t('shop.restocking')
    : focusedBuyer
      ? t('shop.restockActor', { name: focusedBuyer.name })
      : t('shop.restockAll');

  const canCheckoutCart = !readOnly && !inCombat && cart.length > 0 && !cartOverBudget && !hasCartConflict && !busyKey;
  const cleanFollowups = isInline ? (followupChoices ?? []) : [];

  const shellContent = (
    <>
        {/* ── 1. Compact Header ── */}
        <header className="ks-head">
          <div className="ks-head-left">
            <UiIcon name="store" size={18} className="ks-head-icon" />
            <div className="ks-head-copy">
              <h2 id={titleId} className="ks-head-title">
                {stallTitle}
              </h2>
              {stallStyle && <span className="ks-head-sub">{stallStyle}</span>}
            </div>
          </div>
          <div className="ks-head-right">
            <span className="ks-gold-pill" data-testid="shop-gold-pill">
              {t('shop.gold', { gold })}
            </span>
            {discountPct > 0 && (
              <span className="kc-badge kc-badge-mode ks-disc-pill">
                {t('shop.discountBadge', { pct: discountPct })}
              </span>
            )}
            {isInline ? (
              onExpandModal && (
                <button
                  type="button"
                  className="ks-close-btn"
                  title={t('shop.inlineExpand')}
                  aria-label={t('shop.inlineExpand')}
                  onClick={onExpandModal}
                  data-testid="shop-inline-expand"
                >
                  <UiIcon name="expand" size={16} />
                </button>
              )
            ) : (
              <button
                type="button"
                className="ks-close-btn"
                aria-label={t('common.close')}
                onClick={onClose}
              >
                <UiIcon name="close" size={18} />
              </button>
            )}
          </div>
        </header>

        {/* ── 2. Squad Buyer Ribbon (按人进货) ── */}
        {buyers.length > 0 && (
          <div className="ks-ribbon-wrap">
            <div className="ks-ribbon" role="group" aria-label={t('shop.buyerLabel')} data-testid="shop-buyer-ribbon">
              <button
                type="button"
                className={'ks-buyer-pill' + (!focusActor ? ' is-on' : '')}
                aria-pressed={!focusActor}
                onClick={() => selectFocusActor('')}
              >
                <UiIcon name="users" size={13} />
                <span>{t('shop.scopeAll')}</span>
              </button>
              {buyers.map((b) => {
                const isOn = focusActor === b.key;
                return (
                  <button
                    key={b.key}
                    type="button"
                    className={'ks-buyer-pill' + (isOn ? ' is-on' : '')}
                    aria-pressed={isOn}
                    onClick={() => selectFocusActor(b.key)}
                  >
                    <span className="ks-buyer-name">{b.name}</span>
                    <span className="ks-slot-dots" aria-hidden="true">
                      {EQUIP_SLOTS.map((sl) => {
                        const eq = b.equip[sl];
                        const cls = eq ? (hasSpecialGearProps(eq) ? 'is-special' : 'is-filled') : 'is-empty';
                        return <i key={sl} className={`ks-slot-dot ${cls}`} />;
                      })}
                    </span>
                  </button>
                );
              })}
              {focusedBuyer && (
                <button
                  type="button"
                  className={'ks-loadout-btn' + (loadoutOpen ? ' is-on' : '')}
                  aria-expanded={loadoutOpen}
                  onClick={() => setLoadoutOpen((v) => !v)}
                >
                  <span>{t('shop.loadoutToggle')}</span>
                  <UiIcon name={loadoutOpen ? 'chevron-up' : 'chevron-down'} size={13} />
                </button>
              )}
            </div>

            {focusedBuyer && loadoutOpen && (
              <div className="ks-loadout-strip" data-testid="shop-loadout-strip">
                {EQUIP_SLOTS.map((sl) => {
                  const eq = focusedBuyer.equip[sl];
                  const eqName = eq ? pick(eq, 'name') : '';
                  const eqReq = eq ? pick(eq, 'custom_req') : '';
                  return (
                    <div key={sl} className="ks-loadout-cell">
                      <div className="ks-loadout-top">
                        <span className="ks-slot-tag">{t(SLOT_KEYS[sl])}</span>
                        {eq && !readOnly && (
                          <button
                            type="button"
                            className="ks-mini-link"
                            onClick={() => {
                              setEvolveActor(focusedBuyer.key);
                              setEvolveSlot(sl);
                              setEvolvePreview(null);
                              setEvolveAvoid([]);
                              setTab('evolve');
                            }}
                          >
                            {t('shop.quickEvolve')}
                          </button>
                        )}
                      </div>
                      <div className={'ks-loadout-name' + (!eqName ? ' is-empty' : '')}>
                        {eqName || t('shop.loadoutEmpty')}
                      </div>
                      {eqReq && (
                        <div className="ks-loadout-req" title={eqReq}>
                          {t('panel.equipCustomReq', { req: eqReq })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* ── 3. 3-Segment Mode Tabs ── */}
        <div className="ks-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            className={'ks-tab' + (tab === 'shelf' ? ' is-on' : '')}
            aria-selected={tab === 'shelf'}
            onClick={() => setTab('shelf')}
          >
            <UiIcon name="store" size={14} />
            <span>{t('shop.tabShelf')}</span>
            {unsoldCount > 0 && <span className="ks-tab-cnt">{unsoldCount}</span>}
          </button>
          <button
            type="button"
            role="tab"
            className={'ks-tab' + (tab === 'evolve' ? ' is-on' : '')}
            aria-selected={tab === 'evolve'}
            onClick={() => setTab('evolve')}
          >
            <UiIcon name="spark" size={14} />
            <span>{t('shop.tabEvolve')}</span>
          </button>
          <button
            type="button"
            role="tab"
            className={'ks-tab' + (tab === 'custom' ? ' is-on' : '')}
            aria-selected={tab === 'custom'}
            onClick={() => setTab('custom')}
          >
            <UiIcon name="wand" size={14} />
            <span>{t('shop.tabCustom')}</span>
          </button>
        </div>

        {/* ── 4. Scrollable Main Body ── */}
        <div className="ks-body">
          {readOnly && (
            <div className="ks-banner is-info" role="status">
              <UiIcon name="info" size={15} />
              <span>{t('shop.readOnlyNotice')}</span>
            </div>
          )}
          {inCombat && (
            <div className="ks-banner is-warn" role="status" data-testid="shop-combat-banner">
              <UiIcon name="alert" size={15} />
              <span>{t('shop.combatLock')}</span>
            </div>
          )}
          {errorText && (
            <div className="ks-banner is-err" role="alert">
              <UiIcon name="alert" size={15} />
              <span>{errorText}</span>
            </div>
          )}

          {/* ────────── TAB 1: SHELF ────────── */}
          {tab === 'shelf' && (
            <div className="ks-pane" data-testid="shop-tab-shelf">
              {(keeperGreeting || needsSummary) && (
                <div className="ks-greeting-card">
                  {keeperGreeting && (
                    <p className="ks-greeting-line">
                      {keeperName && <b>{keeperName}：</b>}
                      <span>{keeperGreeting}</span>
                    </p>
                  )}
                  {needsSummary && (
                    <div className="ks-needs-line">
                      <UiIcon name="target" size={13} />
                      <span>{needsSummary}</span>
                    </div>
                  )}
                </div>
              )}

              {/* Restock Bar */}
              {!readOnly && (
                <div className="ks-restock-box">
                  <div className="ks-vibes" role="group">
                    {VIBES.map((v) => (
                      <button
                        key={v}
                        type="button"
                        className={'ks-chip' + (vibe === v ? ' is-on' : '')}
                        aria-pressed={vibe === v}
                        onClick={() => setVibe(v)}
                      >
                        {t(VIBE_KEYS[v])}
                      </button>
                    ))}
                    <button
                      type="button"
                      className={'ks-chip' + (includeMystery ? ' is-on' : '')}
                      aria-pressed={includeMystery}
                      onClick={() => setIncludeMystery((x) => !x)}
                    >
                      <UiIcon name="gift" size={12} />
                      <span>{t('shop.mysteryOpt')}</span>
                    </button>
                  </div>
                  <div className="ks-restock-row">
                    <input
                      type="text"
                      className="ks-input ks-wish-input"
                      maxLength={140}
                      value={wish}
                      onChange={(e) => setWish(e.target.value)}
                      onKeyDown={handleWishKeyDown}
                      placeholder={t('shop.wishPh')}
                      aria-label={t('shop.wishPh')}
                      disabled={Boolean(busyKey)}
                    />
                    <div className="ks-restock-btns">
                      <button
                        type="button"
                        className="ks-btn ks-btn-primary ks-restock-main"
                        disabled={Boolean(busyKey) || !buyers.length}
                        onClick={() => void handleRestock('ai')}
                        data-testid="shop-restock-btn"
                      >
                        <UiIcon name="spark" size={14} />
                        <span>{restockLabel}</span>
                      </button>
                      <button
                        type="button"
                        className="ks-btn ks-btn-ghost ks-icon-only"
                        title={t('shop.restockLocalTip')}
                        aria-label={t('shop.restockLocalTip')}
                        disabled={Boolean(busyKey) || !buyers.length}
                        onClick={() => void handleRestock('local')}
                      >
                        <UiIcon name="dice" size={16} />
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {/* Shelf Filters */}
              {shelf.length > 0 && (
                <div className="ks-filter-bar">
                  {(
                    [
                      ['all', t('shop.filterAll')],
                      ['weapon', t('trpg.slot.weapon')],
                      ['armor', t('trpg.slot.armor')],
                      ['accessory', t('trpg.slot.accessory')],
                      ['consumable', t('shop.filterConsumable')],
                    ] as const
                  ).map(([fk, label]) => (
                    <button
                      key={fk}
                      type="button"
                      className={'ks-filter-chip' + (slotFilter === fk ? ' is-on' : '')}
                      aria-pressed={slotFilter === fk}
                      onClick={() => setSlotFilter(fk)}
                    >
                      {label}
                    </button>
                  ))}
                  <button
                    type="button"
                    className={'ks-filter-chip ks-filter-right' + (hideSold ? ' is-on' : '')}
                    aria-pressed={hideSold}
                    onClick={() => setHideSold((x) => !x)}
                  >
                    {t('shop.hideSold')}
                  </button>
                </div>
              )}

              {/* Shelf Cards */}
              {shelf.length === 0 ? (
                <div className="ks-empty">{t('shop.emptyShelf')}</div>
              ) : visibleShelf.length === 0 ? (
                <div className="ks-empty">{t('shop.emptyFilter')}</div>
              ) : (
                <div className="ks-grid">
                  {visibleShelf.map((it) => {
                    const isHiddenMystery = it.mystery && !it.revealed;
                    const chosenBuyerKey = buyerForShelfItem(it);
                    const chosenBuyer = chosenBuyerKey ? buyerByKey.get(chosenBuyerKey) ?? null : null;
                    const inCartEntry = cart.find((c) => c.shelfItemId === it.id);
                    const slotLabel =
                      it.kind === 'consumable'
                        ? t('shop.filterConsumable')
                        : t(SLOT_KEYS[it.slot as EquipSlot] ?? 'trpg.slot.weapon');
                    const recBuyer = it.recommended_actor ? buyerByKey.get(it.recommended_actor) : null;
                    const stats = it.kind === 'equip' ? formatStatBadges(it, t) : [];
                    const triggers: Array<{ label: string; effect?: string; flavorOnly?: boolean; text: string; tone: string }> = [];
                    for (const field of TRIGGER_FIELDS) {
                      const trObj = it[field];
                      if (!trObj) continue;
                      const meta = TRIGGER_META[field];
                      const eff = formatTriggerEffect(field, trObj, t);
                      triggers.push({
                        label: t(meta.labelKey),
                        effect: eff.summary,
                        flavorOnly: eff.flavorOnly,
                        text: trObj.text,
                        tone: meta.tone,
                      });
                    }
                    if (it.cover) {
                      const nm = buyerByKey.get(it.cover)?.name || it.cover;
                      triggers.push({ label: t('trpg.equipTag.cover'), text: t('shop.shareCoverBadge', { name: nm }), tone: 'kc-badge-accent' });
                    }
                    if (it.redirect) {
                      const nm = buyerByKey.get(it.redirect)?.name || it.redirect;
                      triggers.push({ label: t('trpg.equipTag.redirect'), text: t('shop.shareRedirectBadge', { name: nm }), tone: 'kc-badge-warn' });
                    }
                    if (it.combo_gain === 'hit' || it.combo_gain === 'crit') {
                      triggers.push({
                        label: t('trpg.equipTag.combo'),
                        text: t(it.combo_gain === 'hit' ? 'trpg.comboGain.hit' : 'trpg.comboGain.crit'),
                        tone: 'kc-badge-mode',
                      });
                    }
                    const replacedGear =
                      it.kind === 'equip' && chosenBuyer ? chosenBuyer.equip[it.slot as EquipSlot] : null;
                    const showReplaceWarn = !it.sold && hasSpecialGearProps(replacedGear);
                    const twisting = busyKey === `twist:${it.id}`;

                    return (
                      <article
                        key={it.id}
                        className={
                          'ks-card' +
                          (it.sold ? ' is-sold' : '') +
                          (inCartEntry ? ' is-incart' : '') +
                          (isHiddenMystery ? ' is-mystery' : '')
                        }
                        data-testid={`shop-card-${it.id}`}
                      >
                        <div className="ks-card-top">
                          <div className="ks-card-badges">
                            <span className="kc-badge kc-badge-tag">{slotLabel}</span>
                            {isHiddenMystery ? (
                              <span className="kc-badge kc-badge-accent">
                                <UiIcon name="gift" size={11} /> {t('shop.mysteryBadge')}
                              </span>
                            ) : (
                              <span className={'kc-badge ' + (it.category === 'quirk' ? 'kc-badge-accent' : 'kc-badge-mode')}>
                                {t(it.category === 'quirk' ? 'shop.cat.quirk' : 'shop.cat.tactical')}
                              </span>
                            )}
                            {recBuyer && (
                              <span className="kc-badge kc-badge-primary">
                                {t('shop.recBadge', { name: recBuyer.name })}
                              </span>
                            )}
                            {it.sold && <span className="kc-badge kc-badge-danger-soft">{t('shop.sold')}</span>}
                          </div>
                          {!it.sold && !readOnly && (
                            <button
                              type="button"
                              className="ks-twist-btn"
                              disabled={Boolean(busyKey)}
                              onClick={() => void handleTwist(it.id)}
                            >
                              <UiIcon name="dice" size={12} />
                              <span>{twisting ? t('shop.twisting') : t('shop.twistBtn')}</span>
                            </button>
                          )}
                        </div>

                        <div className="ks-card-head">
                          <h3 className="ks-card-name">
                            {isHiddenMystery ? t('shop.mysteryTitle', { slot: slotLabel }) : it.name}
                          </h3>
                          <div className="ks-price">
                            {it.base_price > it.price && <s className="ks-price-old">{it.base_price}G</s>}
                            <b>{it.price}G</b>
                          </div>
                        </div>

                        {isHiddenMystery ? (
                          <div className="ks-mystery-box">
                            {it.mystery_clues.length > 0 && (
                              <ul className="ks-clue-list">
                                {it.mystery_clues.map((c, idx) => (
                                  <li key={idx}>{c}</li>
                                ))}
                              </ul>
                            )}
                            {!it.sold && !readOnly && (
                              <button
                                type="button"
                                className="ks-btn ks-btn-sm ks-btn-ghost"
                                disabled={Boolean(busyKey)}
                                onClick={() => void handleReveal(it.id)}
                              >
                                <UiIcon name="eye" size={13} />
                                <span>{t('shop.peekBtn')}</span>
                              </button>
                            )}
                          </div>
                        ) : (
                          <>
                            {it.kind === 'equip' && (stats.length > 0 || triggers.length > 0) && (
                              <div className="ks-stats-row">
                                {stats.map((s) => (
                                  <span key={s} className="ks-stat-pill">
                                    {s}
                                  </span>
                                ))}
                                {triggers.map((trItem, i) => {
                                  const head = trItem.effect ? `${trItem.label} · ${trItem.effect}` : trItem.label;
                                  const showText = Boolean(trItem.text && trItem.text !== trItem.effect);
                                  return (
                                    <span
                                      key={i}
                                      className={`kc-badge ${trItem.tone} ks-trig-pill${trItem.flavorOnly ? ' is-flavor' : ''}`}
                                      title={showText ? `${head} · ${trItem.text}` : head}
                                    >
                                      <strong>{head}</strong>
                                      {showText ? ` · ${trItem.text}` : ''}
                                    </span>
                                  );
                                })}
                              </div>
                            )}
                            {it.kind === 'consumable' && (
                              <div className="ks-stats-row">
                                {it.amount && <span className="ks-stat-pill">{it.effect} {it.amount}</span>}
                                {it.status && <span className="ks-stat-pill">{it.status}</span>}
                                {it.qty > 1 && <span className="ks-stat-pill">×{it.qty}</span>}
                              </div>
                            )}
                            {it.fx && <p className="ks-card-fx">{it.fx}</p>}
                            {it.pitch && <p className="ks-card-pitch">{it.pitch}</p>}
                          </>
                        )}

                        {showReplaceWarn && replacedGear && (
                          <div className="ks-replace-warn">
                            <UiIcon name="alert" size={12} />
                            <span>{t('shop.replaceWarn', { name: pick(replacedGear, 'name') })}</span>
                          </div>
                        )}

                        {!it.sold && !readOnly && (
                          <div className="ks-card-controls">
                            <input
                              type="text"
                              className="ks-input ks-req-input"
                              maxLength={160}
                              value={cardReqById[it.id] ?? ''}
                              onChange={(e) => updateShelfReq(it.id, e.target.value)}
                              placeholder={t('shop.reqPh')}
                              aria-label={`${it.name} ${t('shop.reqPh')}`}
                              data-testid={`shop-req-${it.id}`}
                            />
                            <div className="ks-card-foot">
                              {it.kind === 'equip' ? (
                                <label className="ks-buyer-select-wrap">
                                  <span className="ks-buyer-prefix">{t('shop.buyerPrefix')}</span>
                                  <span className="ks-select-wrap">
                                    <select
                                      className="ks-select"
                                      value={chosenBuyerKey}
                                      onChange={(e) => updateShelfBuyer(it.id, e.target.value)}
                                      aria-label={`${it.name} ${t('shop.buyerLabel')}`}
                                    >
                                      {buyers.map((b) => {
                                        const selfConflict =
                                          !isHiddenMystery &&
                                          buyers.length > 1 &&
                                          (it.cover === b.key || it.redirect === b.key);
                                        return (
                                          <option key={b.key} value={b.key} disabled={selfConflict}>
                                            {b.name}
                                          </option>
                                        );
                                      })}
                                    </select>
                                    <UiIcon name="chevron-down" size={14} className="ks-select-caret" />
                                  </span>
                                </label>
                              ) : (
                                <span className="kc-badge kc-badge-tag">{t('shop.sharedBagTarget')}</span>
                              )}

                              <div className="ks-card-btns">
                                <button
                                  type="button"
                                  className={'ks-btn ks-btn-sm ' + (inCartEntry ? 'ks-btn-accent' : 'ks-btn-ghost')}
                                  disabled={Boolean(busyKey)}
                                  onClick={() => toggleShelfInCart(it)}
                                  data-testid={`shop-cart-toggle-${it.id}`}
                                >
                                  <UiIcon name={inCartEntry ? 'check' : 'cart'} size={13} />
                                  <span>
                                    {inCartEntry
                                      ? t('shop.inCart')
                                      : isHiddenMystery
                                        ? t('shop.unboxAdd')
                                        : t('shop.addCart')}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  className="ks-btn ks-btn-sm ks-btn-primary"
                                  disabled={Boolean(busyKey) || inCombat || gold < it.price}
                                  onClick={() => void handleQuickBuyShelf(it)}
                                  data-testid={`shop-buy-${it.id}`}
                                >
                                  {isHiddenMystery ? t('shop.unboxBuy') : t('shop.buyNow')}
                                </button>
                              </div>
                            </div>
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* ────────── TAB 2: EVOLVE / UPGRADE ────────── */}
          {tab === 'evolve' && (
            <div className="ks-pane" data-testid="shop-tab-evolve">
              <div className="ks-form-row">
                <label className="ks-field">
                  <span>{t('shop.buyerLabel')}</span>
                  <span className="ks-select-wrap is-full">
                    <select
                      className="ks-select ks-select-full"
                      value={activeEvolveBuyer?.key ?? ''}
                      onChange={(e) => {
                        setEvolveActor(e.target.value);
                        setEvolvePreview(null);
                        setEvolveAvoid([]);
                      }}
                    >
                      {buyers.map((b) => (
                        <option key={b.key} value={b.key}>
                          {b.name} (Lv.{b.level})
                        </option>
                      ))}
                    </select>
                    <UiIcon name="chevron-down" size={15} className="ks-select-caret" />
                  </span>
                </label>
              </div>

              {activeEvolveBuyer && (
                <div className="ks-evolve-slots">
                  {EQUIP_SLOTS.map((sl) => {
                    const eq = activeEvolveBuyer.equip[sl];
                    const selected = evolveSlot === sl;
                    return (
                      <button
                        key={sl}
                        type="button"
                        className={'ks-evolve-slot-card' + (selected ? ' is-on' : '') + (!eq ? ' is-empty' : '')}
                        aria-pressed={selected}
                        onClick={() => {
                          setEvolveSlot(sl);
                          setEvolvePreview(null);
                          setEvolveAvoid([]);
                        }}
                      >
                        <span className="ks-slot-tag">{t(SLOT_KEYS[sl])}</span>
                        <b>{eq ? pick(eq, 'name') : t('shop.loadoutEmpty')}</b>
                        {eq && (
                          <span className="ks-evolve-slot-stats">
                            {formatStatBadges(
                              { hit: Math.trunc(num(eq.hit) ?? 0), ac: Math.trunc(num(eq.ac) ?? 0), dmg: pick(eq, 'dmg') },
                              t,
                            ).join(' · ') || '—'}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}

              {!activeEvolveCurrent ? (
                <div className="ks-empty">{t('shop.evolveEmpty')}</div>
              ) : (
                <div className="ks-forge-card">
                  <div className="ks-field">
                    <input
                      type="text"
                      className="ks-input"
                      maxLength={160}
                      value={evolveWish}
                      onChange={(e) => setEvolveWish(e.target.value)}
                      placeholder={t('shop.evolveWishPh')}
                      disabled={readOnly || Boolean(busyKey)}
                    />
                  </div>
                  {!readOnly && (
                    <div className="ks-restock-btns">
                      <button
                        type="button"
                        className="ks-btn ks-btn-primary ks-restock-main"
                        disabled={Boolean(busyKey)}
                        onClick={() => void handleGenerateEvolve('ai', Boolean(evolvePreview))}
                      >
                        <UiIcon name="spark" size={14} />
                        <span>
                          {busyKey?.startsWith('evolve:')
                            ? t('shop.evolveGenerating')
                            : evolvePreview
                              ? t('shop.evolveRegen')
                              : t('shop.evolveGen')}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="ks-btn ks-btn-ghost ks-icon-only"
                        title={t('shop.restockLocalTip')}
                        aria-label={t('shop.restockLocalTip')}
                        disabled={Boolean(busyKey)}
                        onClick={() => void handleGenerateEvolve('local', Boolean(evolvePreview))}
                      >
                        <UiIcon name="dice" size={16} />
                      </button>
                    </div>
                  )}

                  {evolvePreview && (
                    <div className="ks-preview-box" data-testid="shop-evolve-preview">
                      <div className="ks-preview-head">
                        <div className="ks-card-badges">
                          {evolvePreview.delta_notes.map((d) => (
                            <span key={d} className="kc-badge kc-badge-primary">
                              {d}
                            </span>
                          ))}
                          {evolvePreview.evo_note && <span className="kc-badge kc-badge-mode">{evolvePreview.evo_note}</span>}
                        </div>
                        <div className="ks-price">
                          {evolvePreview.base_price > evolvePreview.price && (
                            <s className="ks-price-old">{evolvePreview.base_price}G</s>
                          )}
                          <b>{evolvePreview.price}G</b>
                        </div>
                      </div>
                      {(() => {
                        const evoTrigs: Array<{ key: string; label: string; effect?: string; flavorOnly?: boolean; text: string; tone: string }> = [];
                        for (const field of TRIGGER_FIELDS) {
                          const trObj = evolvePreview[field];
                          if (!trObj) continue;
                          const meta = TRIGGER_META[field];
                          const eff = formatTriggerEffect(field, trObj, t);
                          evoTrigs.push({
                            key: field,
                            label: t(meta.labelKey),
                            effect: eff.summary,
                            flavorOnly: eff.flavorOnly,
                            text: trObj.text,
                            tone: meta.tone,
                          });
                        }
                        if (evolvePreview.combo_gain === 'hit' || evolvePreview.combo_gain === 'crit') {
                          evoTrigs.push({
                            key: 'combo',
                            label: t('trpg.equipTag.combo'),
                            text: t(evolvePreview.combo_gain === 'hit' ? 'trpg.comboGain.hit' : 'trpg.comboGain.crit'),
                            tone: 'kc-badge-mode',
                          });
                        }
                        if (!evoTrigs.length) return null;
                        return (
                          <div className="ks-stats-row" data-testid="shop-evolve-triggers">
                            {evoTrigs.map((trItem) => {
                              const head = trItem.effect ? `${trItem.label} · ${trItem.effect}` : trItem.label;
                              const showText = Boolean(trItem.text && trItem.text !== trItem.effect);
                              return (
                                <span
                                  key={trItem.key}
                                  className={`kc-badge ${trItem.tone} ks-trig-pill${trItem.flavorOnly ? ' is-flavor' : ''}`}
                                  title={showText ? `${head} · ${trItem.text}` : head}
                                >
                                  <strong>{head}</strong>
                                  {showText ? ` · ${trItem.text}` : ''}
                                </span>
                              );
                            })}
                          </div>
                        );
                      })()}
                      <input
                        type="text"
                        className="ks-input"
                        maxLength={36}
                        value={evolvePreview.name}
                        onChange={(e) => setEvolvePreview((p) => (p ? { ...p, name: e.target.value } : p))}
                        placeholder={t('shop.evolveNamePh')}
                        disabled={readOnly}
                      />
                      <input
                        type="text"
                        className="ks-input"
                        maxLength={80}
                        value={evolvePreview.fx}
                        onChange={(e) => setEvolvePreview((p) => (p ? { ...p, fx: e.target.value } : p))}
                        placeholder={t('shop.evolveFxPh')}
                        disabled={readOnly}
                      />
                      <input
                        type="text"
                        className="ks-input ks-req-input"
                        maxLength={160}
                        value={evolvePreview.custom_req}
                        onChange={(e) => setEvolvePreview((p) => (p ? { ...p, custom_req: e.target.value } : p))}
                        placeholder={t('shop.reqPh')}
                        disabled={readOnly}
                      />
                      {(() => {
                        const evoPeers = buyers.filter((b) => b.key !== evolvePreview.actor);
                        if (!evoPeers.length) return null;
                        const evoShareMode: ShareMode = evolvePreview.redirect
                          ? 'redirect'
                          : evolvePreview.cover
                            ? 'cover'
                            : 'none';
                        const rawTarget = evolvePreview.redirect || evolvePreview.cover;
                        const evoShareTarget =
                          rawTarget && evoPeers.some((b) => b.key === rawTarget) ? rawTarget : evoPeers[0]!.key;
                        return (
                          <div className="ks-field" data-testid="shop-evolve-share">
                            <span className="ks-sub-lbl">{t('shop.shareLabel')}</span>
                            {evolvePreview.cover && evolvePreview.redirect && (
                              <div className="ks-stats-row">
                                <span className="kc-badge kc-badge-accent">
                                  {t('shop.shareCoverBadge', {
                                    name: buyerByKey.get(evolvePreview.cover)?.name || evolvePreview.cover,
                                  })}
                                </span>
                                <span className="kc-badge kc-badge-warn">
                                  {t('shop.shareRedirectBadge', {
                                    name: buyerByKey.get(evolvePreview.redirect)?.name || evolvePreview.redirect,
                                  })}
                                </span>
                              </div>
                            )}
                            <div className="ks-vibes">
                              {(
                                [
                                  ['none', 'shop.shareNone'],
                                  ['cover', 'shop.shareCover'],
                                  ['redirect', 'shop.shareRedirect'],
                                ] as const
                              ).map(([mk, lk]) => (
                                <button
                                  key={mk}
                                  type="button"
                                  className={'ks-chip' + (evoShareMode === mk ? ' is-on' : '')}
                                  aria-pressed={evoShareMode === mk}
                                  disabled={readOnly}
                                  onClick={() => updateEvolveShare(mk, evoShareTarget)}
                                >
                                  {t(lk)}
                                </button>
                              ))}
                            </div>
                            {evoShareMode !== 'none' && (
                              <span className="ks-select-wrap is-full">
                                <select
                                  className="ks-select ks-select-full"
                                  aria-label={t('shop.shareTargetLabel')}
                                  value={evoShareTarget}
                                  disabled={readOnly}
                                  onChange={(e) => updateEvolveShare(evoShareMode, e.target.value)}
                                >
                                  {evoPeers.map((b) => (
                                    <option key={b.key} value={b.key}>
                                      {b.name}
                                    </option>
                                  ))}
                                </select>
                                <UiIcon name="chevron-down" size={15} className="ks-select-caret" />
                              </span>
                            )}
                          </div>
                        );
                      })()}
                      {!readOnly && (
                        <div className="ks-card-btns ks-preview-acts">
                          <button
                            type="button"
                            className="ks-btn ks-btn-ghost"
                            disabled={Boolean(busyKey) || !evolvePreview.name.trim()}
                            onClick={() => {
                              const entry = buildEvolveEntry();
                              if (entry) {
                                setCart((prev) => [...prev, entry]);
                                setEvolvePreview(null);
                              }
                            }}
                          >
                            <UiIcon name="cart" size={14} />
                            <span>{t('shop.evolveAddCart', { price: evolvePreview.price })}</span>
                          </button>
                          <button
                            type="button"
                            className="ks-btn ks-btn-primary"
                            disabled={Boolean(busyKey) || inCombat || gold < evolvePreview.price || !evolvePreview.name.trim()}
                            onClick={() => {
                              const entry = buildEvolveEntry();
                              if (entry) {
                                void executeCheckout([entry], { sendToChat: true, clearCart: false, closeOnDone: true }).then((ok) => {
                                  if (ok) setEvolvePreview(null);
                                });
                              }
                            }}
                          >
                            {t('shop.evolveBuyNow')}
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* ────────── TAB 3: CUSTOM FORGE ────────── */}
          {tab === 'custom' && (
            <div className="ks-pane" data-testid="shop-tab-custom">
              <div className="ks-forge-card">
                <div className="ks-forge-top-grid">
                  <label className="ks-field">
                    <span>{t('shop.buyerLabel')}</span>
                    <span className="ks-select-wrap is-full">
                      <select
                        className="ks-select ks-select-full"
                        value={activeCustomBuyer?.key ?? ''}
                        onChange={(e) => setCustomActor(e.target.value)}
                        disabled={readOnly}
                      >
                        {buyers.map((b) => (
                          <option key={b.key} value={b.key}>
                            {b.name} (Lv.{b.level})
                          </option>
                        ))}
                      </select>
                      <UiIcon name="chevron-down" size={15} className="ks-select-caret" />
                    </span>
                  </label>
                  <div className="ks-slot-seg" role="group">
                    {EQUIP_SLOTS.map((sl) => (
                      <button
                        key={sl}
                        type="button"
                        className={'ks-seg-btn' + (customSlot === sl ? ' is-on' : '')}
                        aria-pressed={customSlot === sl}
                        disabled={readOnly}
                        onClick={() => setCustomSlot(sl)}
                      >
                        {t(SLOT_KEYS[sl])}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="ks-restock-row">
                  <input
                    type="text"
                    className="ks-input ks-wish-input"
                    maxLength={36}
                    value={customName}
                    onChange={(e) => setCustomName(e.target.value)}
                    placeholder={t('shop.customNamePh')}
                    disabled={readOnly || Boolean(busyKey)}
                  />
                  {!readOnly && (
                    <button
                      type="button"
                      className="ks-btn ks-btn-ghost"
                      disabled={Boolean(busyKey) || !activeCustomBuyer}
                      onClick={() => void handleCustomIdea()}
                    >
                      <UiIcon name="wand" size={14} />
                      <span>{busyKey === 'idea' ? t('shop.customIdeaLoading') : t('shop.customIdeaBtn')}</span>
                    </button>
                  )}
                </div>

                {/* Stat Steppers */}
                <div className="ks-steppers">
                  {(
                    [
                      ['hit', t('trpg.attr.hit'), customHit, setCustomHit, hitCap],
                      ['ac', t('trpg.attr.ac'), customAc, setCustomAc, acCap],
                      ['dmg', t('trpg.attr.dmg'), customDmg, setCustomDmg, dmgCap],
                    ] as const
                  ).map(([key, label, val, setter, cap]) => (
                    <div key={key} className="ks-stepper">
                      <span className="ks-stepper-lbl">
                        {label} <em>0..{cap}</em>
                      </span>
                      <div className="ks-stepper-ctl">
                        <button
                          type="button"
                          className="ks-step-btn"
                          disabled={readOnly || val <= 0}
                          onClick={() => setter(Math.max(0, val - 1))}
                          aria-label={`${label} -1`}
                        >
                          −
                        </button>
                        <b>{val > 0 ? `+${val}` : '0'}</b>
                        <button
                          type="button"
                          className="ks-step-btn"
                          disabled={readOnly || val >= cap}
                          onClick={() => setter(Math.min(cap, val + 1))}
                          aria-label={`${label} +1`}
                        >
                          +
                        </button>
                      </div>
                    </div>
                  ))}
                </div>

                {/* Trigger & Combo Resonance */}
                <div className="ks-field">
                  <span className="ks-sub-lbl">{t('shop.customTriggerLabel')}</span>
                  <div className="ks-vibes">
                    {(
                      [
                        ['none', 'shop.customTriggerNone'],
                        ['on_crit', 'shop.customTriggerCrit'],
                        ['on_miss', 'shop.customTriggerMiss'],
                        ['on_hit', 'shop.customTriggerHit'],
                        ['on_dodge', 'shop.customTriggerDodge'],
                      ] as const
                    ).map(([tk, lk]) => (
                      <button
                        key={tk}
                        type="button"
                        className={'ks-chip' + (customTrigger === tk ? ' is-on' : '')}
                        aria-pressed={customTrigger === tk}
                        disabled={readOnly}
                        onClick={() => {
                          setCustomTrigger(tk);
                          if (tk === 'none') {
                            setCustomTriggerStatus('');
                            setCustomTriggerHp(0);
                          } else {
                            if (!isAllowedTriggerStatus(tk, customTriggerStatus)) setCustomTriggerStatus('');
                            setCustomTriggerHp(0);
                          }
                        }}
                      >
                        {t(lk)}
                      </button>
                    ))}
                  </div>
                  {customTrigger !== 'none' && (() => {
                    const meta = TRIGGER_META[customTrigger];
                    const preview = formatTriggerEffect(customTrigger, { status: customTriggerStatus, hp: customTriggerHp }, t);
                    const canDec = customTriggerHp === 0 ? meta.shopHpMin < 0 : customTriggerHp > meta.shopHpMin || customTriggerHp === 1;
                    const canInc = customTriggerHp === 0 ? meta.shopHpMax > 0 : customTriggerHp < meta.shopHpMax || customTriggerHp === -1;
                    return (
                      <div className="ks-trig-editor">
                        <div className="ks-trig-mech">
                          <label className="ks-trig-sub">
                            <span>{t('shop.customTriggerStatus')}</span>
                            <span className="ks-select-wrap is-full">
                              <select
                                className="ks-select ks-select-full"
                                aria-label={t('shop.customTriggerStatus')}
                                value={customTriggerStatus}
                                disabled={readOnly}
                                onChange={(e) => setCustomTriggerStatus(e.target.value)}
                              >
                                <option value="">{t('equip.edit.triggerStatusNone')}</option>
                                {meta.statuses.map((st) => (
                                  <option key={st} value={st}>
                                    {t(STATUS_LABEL_KEYS[st])}
                                  </option>
                                ))}
                              </select>
                              <UiIcon name="chevron-down" size={15} className="ks-select-caret" />
                            </span>
                          </label>
                          <div className="ks-trig-sub">
                            <span>
                              {t('shop.customTriggerHp')} ({meta.shopHpMin}..{meta.shopHpMax > 0 ? `+${meta.shopHpMax}` : meta.shopHpMax})
                            </span>
                            <div className="ks-stepper-ctl">
                              <button
                                type="button"
                                className="ks-step-btn"
                                disabled={readOnly || !canDec}
                                aria-label={`${t('shop.customTriggerHp')} -1`}
                                onClick={() => setCustomTriggerHp((v) => stepTriggerHp(v, -1, meta.shopHpMin, meta.shopHpMax))}
                              >
                                −
                              </button>
                              <b>{customTriggerHp === 0 ? t('equip.edit.triggerHpNone') : customTriggerHp > 0 ? `+${customTriggerHp}` : customTriggerHp}</b>
                              <button
                                type="button"
                                className="ks-step-btn"
                                disabled={readOnly || !canInc}
                                aria-label={`${t('shop.customTriggerHp')} +1`}
                                onClick={() => setCustomTriggerHp((v) => stepTriggerHp(v, 1, meta.shopHpMin, meta.shopHpMax))}
                              >
                                +
                              </button>
                            </div>
                          </div>
                        </div>
                        <span className={'kc-badge ks-trig-pill ' + (preview.flavorOnly ? 'kc-badge-tag is-flavor' : meta.tone)}>
                          {t(meta.labelKey)} · {preview.summary}
                        </span>
                        <input
                          type="text"
                          className="ks-input"
                          maxLength={56}
                          value={customTriggerText}
                          onChange={(e) => setCustomTriggerText(e.target.value)}
                          placeholder={t('shop.customTriggerTextPh')}
                          disabled={readOnly}
                        />
                      </div>
                    );
                  })()}
                </div>

                <div className="ks-field">
                  <span className="ks-sub-lbl">{t('shop.customComboLabel')}</span>
                  <div className="ks-vibes">
                    {(
                      [
                        ['', 'shop.customComboNone'],
                        ['hit', 'trpg.comboGain.hit'],
                        ['crit', 'trpg.comboGain.crit'],
                      ] as const
                    ).map(([ck, lk]) => (
                      <button
                        key={ck || 'none'}
                        type="button"
                        className={'ks-chip' + (customCombo === ck ? ' is-on' : '')}
                        aria-pressed={customCombo === ck}
                        disabled={readOnly}
                        onClick={() => setCustomCombo(ck)}
                      >
                        {t(lk)}
                      </button>
                    ))}
                  </div>
                </div>

                {customSharePeers.length > 0 && (
                  <div className="ks-field" data-testid="shop-custom-share">
                    <span className="ks-sub-lbl">{t('shop.shareLabel')}</span>
                    <div className="ks-vibes">
                      {(
                        [
                          ['none', 'shop.shareNone'],
                          ['cover', 'shop.shareCover'],
                          ['redirect', 'shop.shareRedirect'],
                        ] as const
                      ).map(([mk, lk]) => (
                        <button
                          key={mk}
                          type="button"
                          className={'ks-chip' + (customShareMode === mk ? ' is-on' : '')}
                          aria-pressed={customShareMode === mk}
                          disabled={readOnly}
                          onClick={() => {
                            setCustomShareMode(mk);
                            if (mk !== 'none' && !customSharePeers.some((b) => b.key === customShareTarget)) {
                              setCustomShareTarget(customSharePeers[0]!.key);
                            }
                          }}
                        >
                          {t(lk)}
                        </button>
                      ))}
                    </div>
                    {customShareMode !== 'none' && (
                      <span className="ks-select-wrap is-full">
                        <select
                          className="ks-select ks-select-full"
                          aria-label={t('shop.shareTargetLabel')}
                          value={customShareTarget || customSharePeers[0]!.key}
                          disabled={readOnly}
                          onChange={(e) => setCustomShareTarget(e.target.value)}
                        >
                          {customSharePeers.map((b) => (
                            <option key={b.key} value={b.key}>
                              {b.name}
                            </option>
                          ))}
                        </select>
                        <UiIcon name="chevron-down" size={15} className="ks-select-caret" />
                      </span>
                    )}
                  </div>
                )}

                <input
                  type="text"
                  className="ks-input"
                  maxLength={80}
                  value={customFx}
                  onChange={(e) => setCustomFx(e.target.value)}
                  placeholder={t('shop.customFxPh')}
                  disabled={readOnly}
                />
                <input
                  type="text"
                  className="ks-input"
                  maxLength={80}
                  value={customVisual}
                  onChange={(e) => setCustomVisual(e.target.value)}
                  placeholder={t('shop.customVisualPh')}
                  disabled={readOnly}
                />
                <input
                  type="text"
                  className="ks-input ks-req-input"
                  maxLength={160}
                  value={customReq}
                  onChange={(e) => setCustomReq(e.target.value)}
                  placeholder={t('shop.reqPh')}
                  disabled={readOnly}
                />

                {!readOnly && (
                  <div className="ks-card-btns ks-preview-acts">
                    <button
                      type="button"
                      className="ks-btn ks-btn-ghost"
                      disabled={Boolean(busyKey) || !customName.trim() || customPts <= 0}
                      onClick={() => {
                        const entry = buildCustomEntry();
                        if (entry) {
                          setCart((prev) => [...prev, entry]);
                          setCustomName('');
                          setCustomFx('');
                          setCustomVisual('');
                          setCustomReq('');
                          setCustomTriggerText('');
                          setCustomTriggerStatus('');
                          setCustomTriggerHp(0);
                          setCustomShareMode('none');
                          setCustomShareTarget('');
                        }
                      }}
                    >
                      <UiIcon name="cart" size={14} />
                      <span>{t('shop.customAddCart', { price: customPrice })}</span>
                    </button>
                    <button
                      type="button"
                      className="ks-btn ks-btn-primary"
                      disabled={Boolean(busyKey) || inCombat || gold < customPrice || !customName.trim() || customPts <= 0}
                      onClick={() => {
                        const entry = buildCustomEntry();
                        if (entry) {
                          void executeCheckout([entry], { sendToChat: true, clearCart: false, closeOnDone: true }).then((ok) => {
                            if (ok) {
                              setCustomName('');
                              setCustomFx('');
                              setCustomVisual('');
                              setCustomReq('');
                              setCustomTriggerText('');
                              setCustomTriggerStatus('');
                              setCustomTriggerHp(0);
                              setCustomShareMode('none');
                              setCustomShareTarget('');
                            }
                          });
                        }
                      }}
                    >
                      {t('shop.customBuyNow')}
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* ── 4b. Inline Follow-Up / Leave-Shop Strip ── */}
        {isInline && cleanFollowups.length > 0 && (
          <div className="ks-followup-sec" data-testid="shop-inline-followups">
            <div className="ks-followup-head">
              <span>{cart.length > 0 ? t('shop.inlineFollowupWithCart') : prompt?.trim() || t('shop.inlineFollowupTitle')}</span>
            </div>
            <div className="ks-followup-list">
              {cleanFollowups.map((opt) => {
                const isPaired = cart.length > 0 && activePairedFollowup?.idx === opt.idx;
                const isStaged = cart.length === 0 && Boolean(activeFollowupPick?.items.some((it) => it.value === opt.value));
                const on = isPaired || isStaged;
                return (
                  <button
                    key={opt.idx}
                    type="button"
                    className={'ks-followup-btn' + (on ? ' is-on' : '') + (opt.subtitle ? ' has-sub' : '')}
                    disabled={readOnly}
                    aria-pressed={on}
                    onClick={(e) => handleFollowupClick(opt, e)}
                    data-testid={`shop-followup-${opt.idx}`}
                  >
                    {on && (
                      <span className="ks-followup-check" aria-hidden="true">
                        <UiIcon name="check" size={13} />
                      </span>
                    )}
                    <span className="ks-followup-copy">
                      <span className="ks-followup-title">
                        <span>{opt.label}</span>
                        {opt.badge && <span className={`kc-badge ${followupBadgeClass(opt.badgeTone)}`}>{opt.badge}</span>}
                        {isPaired && <span className="kc-badge kc-badge-primary">{t('shop.inlinePairedTag')}</span>}
                      </span>
                      {opt.subtitle && <span className="ks-followup-sub">{opt.subtitle}</span>}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* ── 5. Sticky Bottom Cart Dock + Expandable Drawer ── */}
        {cart.length > 0 && (
          <div className={'ks-cart-dock' + (cartOpen ? ' is-open' : '')} data-testid="shop-cart-dock">
            {cartOpen && (
              <div className="ks-cart-drawer" data-testid="shop-cart-drawer">
                <div className="ks-cart-drawer-head">
                  <b>{t('shop.cartTitle', { count: cart.length })}</b>
                  <div className="ks-cart-head-acts">
                    <button
                      type="button"
                      className="ks-mini-link is-danger"
                      disabled={Boolean(busyKey)}
                      onClick={() => {
                        setCart([]);
                        setCartOpen(false);
                      }}
                    >
                      {t('shop.cartClear')}
                    </button>
                    <button
                      type="button"
                      className="ks-mini-link"
                      onClick={() => setCartOpen(false)}
                    >
                      {t('shop.cartCollapse')} <UiIcon name="chevron-down" size={12} />
                    </button>
                  </div>
                </div>

                <ul className="ks-cart-list">
                  {cart.map((c) => {
                    const buyerName = c.actor ? buyerByKey.get(c.actor)?.name || c.actor : t('shop.sharedBagTarget');
                    const slotLabel =
                      c.slot === 'consumable'
                        ? t('shop.filterConsumable')
                        : t(SLOT_KEYS[c.slot as EquipSlot] ?? 'trpg.slot.weapon');
                    const isConflict = c.kind !== 'consumable' && c.actor && cartConflictKeys.has(`${c.actor}:${c.slot}`);
                    return (
                      <li key={c.uid} className={'ks-cart-item' + (isConflict ? ' is-conflict' : '')}>
                        <div className="ks-cart-item-top">
                          <span className="kc-badge kc-badge-tag">{slotLabel}</span>
                          <b className="ks-cart-item-name">{c.name}</b>
                          <span className="ks-cart-item-buyer">{buyerName}</span>
                          <span className="ks-cart-item-price">{c.price}G</span>
                          <button
                            type="button"
                            className="ks-cart-rm"
                            aria-label={`Remove ${c.name}`}
                            disabled={Boolean(busyKey)}
                            onClick={() => setCart((prev) => prev.filter((x) => x.uid !== c.uid))}
                          >
                            <UiIcon name="close" size={14} />
                          </button>
                        </div>
                        {isConflict && (
                          <div className="ks-replace-warn is-err">
                            <UiIcon name="alert" size={12} />
                            <span>{t('shop.cartConflict')}</span>
                          </div>
                        )}
                        <input
                          type="text"
                          className="ks-input ks-req-input"
                          maxLength={160}
                          value={c.custom_req}
                          onChange={(e) => updateCartItemReq(c.uid, c.shelfItemId, e.target.value)}
                          placeholder={t('shop.reqPh')}
                          aria-label={`${c.name} ${t('shop.reqPh')}`}
                          data-testid={`shop-cart-req-${c.shelfItemId ?? c.uid}`}
                        />
                      </li>
                    );
                  })}
                </ul>

                <input
                  type="text"
                  className="ks-input ks-cart-note"
                  maxLength={400}
                  value={cartNote}
                  onChange={(e) => setCartNote(e.target.value)}
                  placeholder={t('shop.cartNotePh')}
                  aria-label={t('shop.cartNotePh')}
                />

                <div className="ks-cart-checkout-row">
                  <button
                    type="button"
                    className="ks-btn ks-btn-ghost"
                    disabled={!canCheckoutCart}
                    onClick={() =>
                      void executeCheckout(cart, {
                        sendToChat: false,
                        note: cartNote,
                        clearCart: true,
                        closeOnDone: false,
                      })
                    }
                    data-testid="shop-checkout-silent"
                  >
                    {t('shop.checkoutSilent')}
                  </button>
                  <button
                    type="button"
                    className="ks-btn ks-btn-primary ks-checkout-main"
                    disabled={!canCheckoutCart}
                    onClick={() =>
                      void executeCheckout(cart, {
                        sendToChat: true,
                        note: cartNote,
                        clearCart: true,
                        closeOnDone: true,
                      })
                    }
                    data-testid="shop-checkout-send"
                  >
                    <UiIcon name="send" size={14} />
                    <span>
                      {busyKey === 'checkout'
                        ? t('shop.checkingOut')
                        : t('shop.checkoutSend', { total: cartTotal })}
                    </span>
                  </button>
                </div>
              </div>
            )}

            {/* Collapsed / Persistent Summary Bar */}
            <div className="ks-cart-bar">
              <button
                type="button"
                className="ks-cart-summary-btn"
                aria-expanded={cartOpen}
                onClick={() => setCartOpen((v) => !v)}
                data-testid="shop-cart-toggle"
              >
                <span className="ks-cart-badge">
                  <UiIcon name="cart" size={15} />
                  <b>{t('shop.cartBar', { count: cart.length })}</b>
                </span>
                <span className="ks-cart-nums">
                  <b>{t('shop.cartTotal', { total: cartTotal })}</b>
                  {hasCartConflict ? (
                    <span className="ks-cart-err">{t('shop.cartConflict')}</span>
                  ) : cartOverBudget ? (
                    <span className="ks-cart-err">{t('shop.cartShort', { short: -cartLeft })}</span>
                  ) : (
                    <span className="ks-cart-ok">{t('shop.cartLeft', { left: cartLeft })}</span>
                  )}
                </span>
                <span className="ks-cart-expand-lbl">
                  {cartOpen ? t('shop.cartCollapse') : t('shop.cartExpand')}
                  <UiIcon name={cartOpen ? 'chevron-down' : 'chevron-up'} size={13} />
                </span>
              </button>
              {!cartOpen && (
                <button
                  type="button"
                  className="ks-btn ks-btn-primary ks-cart-quick-go"
                  disabled={!canCheckoutCart}
                  onClick={() =>
                    void executeCheckout(cart, {
                      sendToChat: true,
                      note: cartNote,
                      clearCart: true,
                      closeOnDone: true,
                    })
                  }
                  data-testid="shop-cart-quick-checkout"
                >
                  {busyKey === 'checkout' ? t('shop.checkingOut') : t('shop.checkoutSend', { total: cartTotal })}
                </button>
              )}
            </div>
          </div>
        )}
    </>
  );

  if (isInline) {
    return (
      <section
        className="ks-sheet ks-inline"
        aria-labelledby={titleId}
        data-testid="trpg-shop-inline"
      >
        {shellContent}
      </section>
    );
  }

  const modalNode = (
    <div
      className="ks-backdrop"
      data-testid="trpg-shop-backdrop"
      onPointerDown={handleBackdropDown}
      onMouseDown={handleBackdropDown}
      onClick={handleBackdropClick}
    >
      <div
        className="ks-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="trpg-shop-sheet"
      >
        {shellContent}
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalNode, document.body) : modalNode;
}
