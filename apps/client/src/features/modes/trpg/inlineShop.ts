import type { ChoiceItem, ModeId, QuestionSegment } from '@kesoku/protocol';
import { trpgPhase } from '@kesoku/hud';
import { arr, isObj, num, obj, pick } from '../../cards/util';

export interface InlineShopFollowupOption {
  idx: number;
  value: string;
  label: string;
  subtitle: string;
  badge: string;
  badgeTone: string;
}

interface ShelfLike {
  name: string;
  mystery: boolean;
  revealed: boolean;
  sold: boolean;
}

const REROLL_OPTION_RE =
  /(?:再帮我想\s*\d*\s*个?不同的?(?:选项|候选)|换一批(?:选项|候选)|给我换一批|more\s+options|different\s+options|別の選択肢)/i;

const DECLINE_OR_LEAVE_RE =
  /(?:先不买|暂不买|不买了|不买|放弃购|别买|离开商店|离开摊|离开集市|逛完了|不逛了|收摊|改天再买|don'?t\s+buy|skip\s+buying|leave\s+(?:the\s+)?(?:shop|stall)|買わない)/i;

/** Strictly shopping/purchasing/blind-box verbs (never generic narrative verbs like "塞给" or "换上绷带"). */
const SHOP_BUY_STRONG_RE =
  /(?:^(?:买下|购买|购入|选购|入手|换购|兑换|买个|买一件|直接买|拿下|buy\b|purchase\b|購入)|(?:给|替|帮|为).{1,12}(?:买下?|购入?|掀开.{0,10}盲盒|开.{0,6}盲盒)|掀开.{0,12}盲盒|开.{0,6}盲盒)/i;

/** Broader gear-try-on/buy hint used ONLY alongside >=2 disjoint CJK bigrams from an unsold shelf item. */
const SHOP_EQUIP_OR_BUY_HINT_RE =
  /(?:买下|购买|购入|选购|入手|换购|兑换|套上|戴上|换上|装备|别上|扔给|拿走|带走|试穿|buy\b|purchase\b|equip\b|購入)/i;

const SHOP_PROMPT_RE =
  /(?:摊货|货架|商店|集市|地摊|摊位|小卖部|挑哪件|买哪件|开张试水|选购|采购|买点什么|挑点什么|带走哪件|shop|bazaar|stall|ショップ)/i;

const MYSTERY_MENTION_RE = /(?:盲盒|神秘盒|未知盒|mystery\s*box|blind\s*box)/i;
const NORMALIZE_STRIP_RE = /[\s\u3000·•・\-—_~`'"“”‘’「」『』【】\[\]()（）《》<>:：,，.。!！?？;；/\\|]+/g;
const CJK_CHAR_RE = /[\u4e00-\u9fff\u3040-\u30ff]/;
const CJK_RUN_RE = /[\u4e00-\u9fff\u3040-\u30ff]+/g;
const ASCII_WORD_RE = /[a-z0-9]{4,}/g;

function normalizeForMatch(raw: string): string {
  return raw.toLowerCase().replace(NORMALIZE_STRIP_RE, '');
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseShelfLite(stateFiles: Record<string, unknown> | undefined): ShelfLike[] {
  const shop = obj(stateFiles?.['game/shop.json']);
  const rawShelf = arr(shop.shelf);
  const out: ShelfLike[] = [];
  for (const raw of rawShelf) {
    if (!isObj(raw)) continue;
    const name = pick(raw, 'name', 'label');
    if (!name) continue;
    out.push({
      name,
      mystery: raw.mystery === true,
      revealed: raw.revealed === true || raw.mystery !== true,
      sold: raw.sold === true,
    });
  }
  return out;
}

function isTrpgInCombat(stateFiles: Record<string, unknown> | undefined): boolean {
  if (!stateFiles) return false;
  if (trpgPhase(stateFiles) === 'combat') return true;
  const party = obj(stateFiles['game/party.json']);
  return Object.values(obj(party.enemies)).some((e) => isObj(e) && (num(e.hp) ?? 0) > 0);
}

/**
 * Checks whether a choice text references an item currently on the shop shelf.
 * - Latin/ASCII names require whole-phrase or >=2 whole-word (>=4 chars) matches (zero 2-char bigram collisions).
 * - CJK names match exact name, any 4-char CJK substring, >=3 disjoint 2-char CJK bigrams on long names,
 *   or >=2 disjoint 2-char CJK bigrams paired with an explicit buy/equip verb.
 * - Unrevealed mystery items match explicit blind-box mentions.
 */
export function matchesShelfItem(choiceText: string, shelf: readonly ShelfLike[]): boolean {
  const trimmed = choiceText.trim();
  const normChoice = normalizeForMatch(trimmed);
  if (!normChoice) return false;

  const hasUnrevealedMystery = shelf.some((it) => it.mystery && !it.revealed && !it.sold);
  if (hasUnrevealedMystery && MYSTERY_MENTION_RE.test(trimmed)) {
    return true;
  }

  const lowerChoice = trimmed.toLowerCase();
  const hasBuyOrEquipHint = SHOP_EQUIP_OR_BUY_HINT_RE.test(trimmed);
  let choiceWords: Set<string> | null = null;

  for (const it of shelf) {
    if (it.mystery && !it.revealed) continue;
    const rawName = it.name.trim();
    if (rawName.length < 2) continue;

    if (!CJK_CHAR_RE.test(rawName)) {
      const lowerName = rawName.toLowerCase();
      if (new RegExp(`\\b${escapeRegExp(lowerName)}\\b`, 'i').test(lowerChoice)) return true;
      const itemWords = Array.from(new Set(lowerName.match(ASCII_WORD_RE) ?? []));
      if (itemWords.length >= 2) {
        if (!choiceWords) choiceWords = new Set(lowerChoice.match(ASCII_WORD_RE) ?? []);
        let wordHits = 0;
        for (const w of itemWords) {
          if (choiceWords.has(w)) {
            wordHits += 1;
            if (wordHits >= 2) return true;
          }
        }
      }
      continue;
    }

    const normName = normalizeForMatch(rawName);
    if (normName.length < 2) continue;
    if (normChoice.includes(normName)) return true;

    const cjkRuns = rawName.match(CJK_RUN_RE) ?? [];
    for (const run of cjkRuns) {
      if (run.length >= 4) {
        // 4-char CJK substring hit (e.g. "自动骂老板毒舌发条胸针" -> "毒舌发条").
        for (let i = 0; i <= run.length - 4; i++) {
          if (normChoice.includes(run.slice(i, i + 4))) return true;
        }
      }
    }

    // Disjoint 2-char CJK bigram matching only on long creative CJK gear names (>=6 CJK chars).
    const allCjk = cjkRuns.join('');
    if (allCjk.length >= 6) {
      const requiredHits = hasBuyOrEquipHint ? 2 : 3;
      let hits = 0;
      let cursor = 0;
      while (cursor <= allCjk.length - 2) {
        if (normChoice.includes(allCjk.slice(cursor, cursor + 2))) {
          hits += 1;
          if (hits >= requiredHits) return true;
          cursor += 2;
        } else {
          cursor += 1;
        }
      }
    }
  }
  return false;
}

export function isRerollOption(text: string): boolean {
  return REROLL_OPTION_RE.test(text);
}

export function isDeclineOrLeaveShopOption(text: string): boolean {
  return DECLINE_OR_LEAVE_RE.test(text);
}

export function isShopBuyChoice(choiceText: string, unsoldShelf: readonly ShelfLike[]): boolean {
  const trimmed = choiceText.trim();
  if (!trimmed) return false;
  if (isDeclineOrLeaveShopOption(trimmed)) return false;
  if (matchesShelfItem(trimmed, unsoldShelf)) return true;
  if (unsoldShelf.length > 0 && SHOP_BUY_STRONG_RE.test(trimmed)) return true;
  return false;
}

/**
 * Decides whether a TRPG `question` segment should render the unified Inline Shop UI in place of
 * standard `QuestionPills`.
 *
 * Triggers on:
 *  1. Explicit `layout: "shop"` emitted by the GM (on any unanswered TRPG question), OR
 *  2. Auto-promotion on the latest unanswered non-combat TRPG turn when `game/shop.json` has unsold
 *     stock and the choices clearly offer items from that shelf.
 */
export function isInlineShopQuestion(params: {
  seg: QuestionSegment;
  modeId?: ModeId | string;
  stateFiles?: Record<string, unknown>;
  isLatestAssistant?: boolean;
  picked?: string[];
}): boolean {
  const { seg, modeId, stateFiles, isLatestAssistant, picked } = params;
  if (modeId !== 'trpg') return false;
  if (picked?.length) return false;

  const layout = typeof seg.layout === 'string' ? seg.layout.trim().toLowerCase() : '';
  if (layout === 'shop') return true;

  if (!isLatestAssistant) return false;
  if (isTrpgInCombat(stateFiles)) return false;

  const unsold = parseShelfLite(stateFiles).filter((it) => !it.sold);
  if (unsold.length === 0) return false;

  const choices = seg.choices?.length ? seg.choices : (seg.choice_items ?? []).map((it) => it.value);
  if (!choices.length) return false;

  const choiceItems = seg.choice_items ?? [];
  const itemByValue = new Map<string, ChoiceItem>();
  for (const it of choiceItems) {
    if (it?.value && !itemByValue.has(it.value)) itemByValue.set(it.value, it);
  }

  let shelfMatches = 0;
  let buyMatches = 0;
  for (let i = 0; i < choices.length; i++) {
    const val = choices[i]!;
    const item = choiceItems[i]?.value === val ? choiceItems[i] : itemByValue.get(val);
    const combined = [item?.name || val, item?.subtitle || ''].filter(Boolean).join(' ');
    if (isRerollOption(combined) || isDeclineOrLeaveShopOption(combined)) continue;
    const hitShelf = matchesShelfItem(combined, unsold);
    if (hitShelf) {
      shelfMatches += 1;
      buyMatches += 1;
    } else if (SHOP_BUY_STRONG_RE.test(combined.trim())) {
      buyMatches += 1;
    }
  }

  if (shelfMatches >= 2) return true;
  if (shelfMatches >= 1 && buyMatches >= 2) return true;
  if (shelfMatches >= 1 && SHOP_PROMPT_RE.test(seg.prompt || '')) return true;
  return false;
}

/**
 * Extracts only non-buy follow-up / leave-shop choices from a shop `question` segment, stripping
 * redundant buy-item pills and reroll-options pills (already handled natively by the Shop UI).
 *
 * On explicit `layout: "shop"` turns, keeps non-buy narrative options intact and only strips
 * reroll pills or explicit buy choices that match an unsold shelf item.
 */
export function extractInlineShopFollowups(
  seg: QuestionSegment,
  stateFiles?: Record<string, unknown>,
): InlineShopFollowupOption[] {
  const choices = seg.choices?.length ? seg.choices : (seg.choice_items ?? []).map((it) => it.value);
  if (!choices.length) return [];

  const isExplicitShop = typeof seg.layout === 'string' && seg.layout.trim().toLowerCase() === 'shop';
  const unsold = parseShelfLite(stateFiles).filter((it) => !it.sold);
  const choiceItems = seg.choice_items ?? [];
  const itemByValue = new Map<string, ChoiceItem>();
  for (const it of choiceItems) {
    if (it?.value && !itemByValue.has(it.value)) itemByValue.set(it.value, it);
  }

  const out: InlineShopFollowupOption[] = [];
  for (let idx = 0; idx < choices.length; idx++) {
    const value = choices[idx]!;
    const posItem = choiceItems[idx];
    const item = posItem?.value === value ? posItem : itemByValue.get(value);
    const label = item?.name || value;
    const subtitle = item?.subtitle?.trim() || '';
    const combined = subtitle ? `${label} ${subtitle}` : label;
    if (isRerollOption(combined)) continue;
    if (isExplicitShop) {
      if (!isDeclineOrLeaveShopOption(combined) && SHOP_BUY_STRONG_RE.test(combined.trim()) && matchesShelfItem(combined, unsold)) {
        continue;
      }
    } else if (isShopBuyChoice(combined, unsold)) {
      continue;
    }
    out.push({
      idx,
      value,
      label,
      subtitle,
      badge: typeof item?.badge === 'string' ? item.badge.trim() : '',
      badgeTone: typeof item?.badge_tone === 'string' ? item.badge_tone.trim() : '',
    });
  }
  return out;
}
