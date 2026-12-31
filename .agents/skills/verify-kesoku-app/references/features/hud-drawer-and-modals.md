---
feature: hud-drawer-and-modals
watches:
  - packages/hud/src/**
  - packages/ui/src/primitives.tsx
  - packages/ui/src/ime.ts
  - apps/client/src/app/TopBar.tsx
  - apps/client/src/app/MobileDrawer.tsx
  - apps/client/src/features/rules/**
  - apps/client/src/features/modes/**
  - apps/client/src/features/files/FileBrowser.tsx
  - apps/client/src/features/notes/NotesPanel.tsx
  - apps/client/src/features/proposals/ProposalCard.tsx
  - apps/client/src/features/cards/kinds/LessonCard.tsx
  - apps/client/src/features/memory/MemoryPanel.tsx
  - apps/client/src/features/persona/**
  - e2e/hud-drawer-and-modals.spec.ts
---

# HUD, Drawer, Sheets & Safe Modals (`@hud-drawer-and-modals`)

## User-Facing Cues
- Non-chat mode sessions (e.g. `jp_classroom`, `travel_companion`) mount `ModeHud` (`mode-hud-wrap`) with mode progress/status chips, Mistakes/Panel triggers, and an inline `PolicyBadge` (`[Auto | Confirm | Ignore]`).
- Desktop (`1280×800`) displays the right context inspector column; mobile (`390×844`) uses a slide-over `MobileDrawer` (TopBar menu button or swipe-right) and bottom `Sheet` (`sheet-handle`) for inspector panels.
- `HouseRulesModal` opens from the TopBar Role/Mode sheet (`capsule-rules-btn`) or session menu (`session-action-rules`) to manage active, pinned, and retired session rules.

## Selectors (`data-testid` & DOM)
- HUD & TopBar: `data-testid="mode-hud-wrap"`, `data-testid="capsule-rules-btn"`, `data-testid="capsule-rules-count"`, `data-testid="topbar-role-<id>"`, `.k-hud-mistakes`, `.k-hud-policy-badge`.
- Sheet & Drawer: `data-testid="sheet-handle"`, `data-testid="memory-role-select"`, `data-testid="memory-save-btn"`, `data-testid="memory-editor-pin-btn"`, `data-testid="memory-file-pin-btn"`, `data-testid="file-browser"`, `data-testid="fb-create-submit"`, `data-testid="fb-delete-confirm-btn"`, `data-testid="fb-save-btn"`, `data-testid="notes-panel"`, `data-testid="notes-pin-toggle"`, `data-testid="persona-role-save-btn"`, `data-testid="persona-role-delete-confirm-btn"`, `data-testid="persona-profile-save-btn"`, `.k-drawer[role="dialog"]`, `.km-mistakes`, `.km-lesson`.
- HouseRulesModal: `data-testid="house-rules-backdrop"`, `data-testid="house-rules-modal"`, `data-testid="house-rules-close"`, `data-testid="house-rules-active-list"`, `data-testid="house-rules-retired-toggle"`, `data-testid="house-rules-retired-list"`, `data-testid="rule-card-<id>"`, `data-testid="rules-add-textarea"`, `data-testid="rules-add-submit"`.
- TRPG Shop, Equip Editor & Proposals: `data-testid="trpg-shop-btn"`, `data-testid="trpg-shop-sheet"`, `data-testid="trpg-shop-inline"`, `data-testid="shop-gold-pill"`, `data-testid="shop-restock-btn"`, `data-testid="shop-buy-<id>"`, `data-testid="equip-edit-<slot>"`, `data-testid="equip-edit-sheet"`, `data-testid="party-gold-badge"`, `.k-proposal`.

## Shortcuts & Gestures
- `Escape`: unwinds `HouseRulesModal` in layers (inline edit → inline retire → close modal) and closes `PolicyBadge` / `Sheet` / `MobileDrawer`.
- `Ctrl/Cmd+Enter` in `rules-add-textarea` / `rule-edit-textarea-<id>`: submits rule when `!isImeEvent(e)`.
- Pull-down on `sheet-handle`, header, or top-scrolled body dismisses mobile `Sheet`.

## Observable Invariants
- **Safe backdrop drag-dismiss**: `mousedown`/`pointerdown` inside `house-rules-modal` followed by `mouseup` on `house-rules-backdrop` never dismisses the modal (`backdropDownRef` tracks origin).
- **IME composition guard**: `Escape` and `Enter`/`Ctrl+Enter` while `isComposing: true` (or `keyCode === 229` / `key === 'Process'`) never dismiss `HouseRulesModal`, `FileBrowser` new-entry bar, `Sheet` / `RosterEditSheet`, or `ProposalCard` inline edits.
- **Flat vector icons & plain workspace copy**: `NotesPanel` (`notes-pin-toggle`, `.k-note-pin-badge`), `ModePanel` (`PartyPanel`, `RosterPanel`, `DexPanel`, `TravelPanel`, `LessonPanel`, `MistakesPanel`), `LessonCard`, `StreamingPreview` / `ThinkingPill`, and `VoicePill` use flat SVG `<UiIcon />` / `<ModeIcon />` glyphs with zero chrome emoji and never expose `$AWD` envvar paths.
- **Synchronous double-submit lock**: `HouseRulesModal` (`beginMutation` + per-session `rulesUpdate` single-flight guard in `client.ts`), `ShopSheet` (`runShopRpc`), `ProposalCard` (`resolve`), `RolesPanel` (`savingRef`/`deletingRef`/`uploadingRef`), `ProfilePanel` (`savingRef`/`uploadingRef`), `AvatarSheet` (`requestingRef`/`applyingRef`), `MemoryPanel` (`savingRef`/`pinningKeysRef`/`batchBusyRef`), and `FileBrowser` (`busyRef`/`creatingRef`/`confirmDelRef`/`downloadingPathsRef`) guard against same-frame rapid double-clicks via synchronous refs so mutations emit strictly one RPC without duplicate writes, charges, or error toasts.
- **Monotonic async read guard**: `FileBrowser` (`navSeqRef` + unified `loadingKind` + `mountedRef`) silently discards late-arriving `workspace.list` / `workspace.read` responses and errors after newer directory/file switches, breadcrumb jumps, or Back-to-list navigation.
- **HUD top scroll clearance**: Desktop `.k-hud-collapse-wrap` stays in-flow above `.k-stage-scroll` (`scroll-padding-top: 10px`); mobile floating HUD sets `Math.ceil` `--hud-offset` for both `.k-stage-inner` `padding-top` and `.k-stage-scroll` `scroll-padding-top` so the first message and `scrollIntoView` targets clear the HUD cleanly.
- **Unified custom select chevrons**: `MemoryPanel` (`memory-role-select`), `HouseRulesModal` (`.kr-select` / `.kr-select-caret`), `ModeHud` translator settings (`.k-hud-langcfg select` / `.k-hud-select-caret`), `RolesPanel` (`.ps-select` / `.ps-select-caret`), `ShopSheet` (`.ks-select` / `.ks-select-caret`), and `EquipEditSheet` (`.km-eq-select` / `.km-eq-select-caret`) disable native `<select>` appearance (`appearance: none`) and pair 32–36px right padding with a flat vector `<UiIcon name="chevron-down" />` caret positioned inside the right edge across light and dark themes.
- Opening and dismissing `MobileDrawer` and mobile `Sheet` panels at `390×844` produce zero horizontal overflow and zero console/page errors.

## Source Anchors
- `packages/hud/src/ModeHud.tsx`
- `packages/hud/src/PolicyBadge.tsx`
- `packages/ui/src/primitives.tsx`
- `packages/ui/src/ime.ts`
- `apps/client/src/app/TopBar.tsx`
- `apps/client/src/app/MobileDrawer.tsx`
- `apps/client/src/features/rules/HouseRulesModal.tsx`
- `apps/client/src/features/files/FileBrowser.tsx`
- `apps/client/src/features/notes/NotesPanel.tsx`
- `apps/client/src/features/proposals/ProposalCard.tsx`
- `apps/client/src/features/modes/trpg/ShopSheet.tsx`
- `apps/client/src/features/modes/trpg/EquipEditSheet.tsx`
- `apps/client/src/lib/client.ts`
- `apps/client/src/features/cards/kinds/LessonCard.tsx`
- `apps/client/src/features/memory/MemoryPanel.tsx`
- `apps/client/src/features/persona/RolesPanel.tsx`
- `apps/client/src/features/persona/ProfilePanel.tsx`
- `e2e/hud-drawer-and-modals.spec.ts`
