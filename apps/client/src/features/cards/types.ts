import type { ClientToEnginePayload, EngineToClientPayload, LexToken, ModeId, RegisteredCharacter } from '@kesoku/protocol';
import type { ReactNode } from 'react';

export type ShopActionRequest = Omit<ClientToEnginePayload<'shop.action'>, 'session_id'>;
export type ShopActionResult = EngineToClientPayload<'shop.action.result'>;

export interface RosterUpdatePatch {
  key: string;
  ref?: string;
  prompt?: string;
  fusion?: boolean;
  transform_prompt?: string;
}

export interface PartyUpdatePatch {
  /** `dismiss` removes an off-field (reserve / support) teammate and sells their equipped gear on the spot; `equip_edit` edits one equipped slot directly. */
  action: 'deploy' | 'bench' | 'swap' | 'dismiss' | 'equip_edit';
  member: string;
  replace_member?: string;
  to_role?: 'reserve' | 'support';
  slot?: 'weapon' | 'armor' | 'accessory';
  equip?: Record<string, unknown>;
}

/** Reference to a media item inside a segment / card (resolved lazily, never prefetched for audio). */
export interface MediaRef {
  placeholder_id?: string;
  object?: string;
  ref?: string;
  url?: string;
  rev?: string;
  /** Server-confirmed: still being generated (deferred sidecar active); wait for `media.ready`, never fail early. */
  pending?: boolean;
}

export interface GlossaryEntry {
  id: string;
  title: string;
  category?: string;
  summary?: string;
  effect_pills?: string[];
  details_md?: string;
  related?: string[];
}

export interface ResolveMediaOptions {
  mime?: string;
  kind?: 'image' | 'audio' | 'file';
  avatarRev?: number;
  rev?: string;
  forceRefresh?: boolean;
  /** Scheduling priority for `media.hydrate` semaphore (`'high'` jumps ahead of background mounts). */
  priority?: 'high' | 'normal';
  /** Abort waiting / polling (e.g. on unmount); the promise then resolves to `null`. */
  signal?: AbortSignal;
}

/** Everything a card / mode stage may do — provided by the client core. */
export interface CardContext {
  sessionId: string;
  messageId: string;
  modeId: string;
  /** Send a plain user message in the current session (e.g. a choice). */
  sendText: (text: string) => void;
  /** Resolve an image URL (placeholder → media.ready, ref → media.hydrate, object → media.refresh). */
  resolveMedia: (ref: MediaRef, opts?: ResolveMediaOptions) => Promise<string | null>;
  /** Media placeholders declared by the segment (`card.media{key: placeholder_id}`). */
  media?: Record<string, string>;
  /** Open the inline Wiki Peek Sheet with a glossary entry (and sibling glossary for in-place navigation). */
  openPeek: (entry: GlossaryEntry, glossary?: Record<string, GlossaryEntry>) => void;
  /** Present content full-screen (order card / direction card / translation show card). */
  openFullscreen: (node: ReactNode) => void;
  /** Lock a chip into the composer (e.g. `[问<角色名> ›]`). */
  insertComposer: (text: string) => void;
  /** Lightweight per-session mode prefs (`mode.prefs.set`, zero LLM turn). */
  setModePrefs: (prefs: Record<string, unknown>) => void | Promise<void>;
  /** Per-mode default prefs from engine (`mode.defaults.get`). */
  modeDefaults?: Record<string, Record<string, unknown>>;
  /** Cached registered characters from store (`character.list`). */
  characters?: RegisteredCharacter[];
  /** Persist per-mode default prefs (`mode.defaults.set`). */
  setModeDefaults?: (modeId: ModeId, prefs: Record<string, unknown>) => Promise<Record<string, unknown> | void>;
  /** Fetch registered reference characters (`character.list`). */
  listCharacters?: () => Promise<RegisteredCharacter[]>;
  /** Update a character entry in the current session's roster (`roster.update`). */
  updateRoster?: (patch: RosterUpdatePatch) => Promise<unknown>;
  /** Delete a character entry from the current session's roster (`roster.delete`). */
  deleteRoster?: (key: string) => Promise<unknown>;
  /** Deploy, bench, swap, or dismiss teammates in the current session's party (`party.update`); resolves to the result payload. */
  updateParty?: (patch: PartyUpdatePatch) => Promise<unknown>;
  /** Execute a TRPG Shop action (`shop.action`) against the current session. */
  shopAction?: (req: ShopActionRequest) => Promise<ShopActionResult>;
  /** Open the TRPG Shop modal for the current session. */
  openShop?: () => void;
  /** Native / browser TTS — only call from a user tap. */
  speak: (text: string, lang: string) => void;
  copy: (text: string, opts?: { silent?: boolean }) => void | Promise<boolean>;
  toast: (msg: string) => void;
  /** Tap-a-word AI breakdown (`lexical.explain`); interactive Japanese lines are plain text without it. */
  explain?: (text: string, token: string, offset?: number) => Promise<LexToken | null>;
  /** A word was explained (desktop mirrors it into the right-hand word inspector). */
  onWord?: (token: LexToken, sentence: string) => void;
}

export interface CardProps<D = Record<string, unknown>> {
  data: D;
  ctx: CardContext;
}

export type CardComponent = (props: CardProps<any>) => ReactNode;
