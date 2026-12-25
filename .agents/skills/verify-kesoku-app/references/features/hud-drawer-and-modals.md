---
feature: hud-drawer-and-modals
watches:
  - packages/hud/src/**
  - packages/ui/src/primitives.tsx
  - apps/client/src/app/TopBar.tsx
  - apps/client/src/app/MobileDrawer.tsx
  - apps/client/src/features/rules/**
  - apps/client/src/features/modes/**
  - apps/client/src/features/memory/MemoryPanel.tsx
  - e2e/hud-drawer-and-modals.spec.ts
---

# HUD, Drawer, Sheets & Safe Modals (`@hud-drawer-and-modals`)

## User-Facing Cues
- Non-chat mode sessions (e.g. `jp_classroom`, `travel_companion`) mount `ModeHud` (`mode-hud-wrap`) with mode progress/status chips, Mistakes/Panel triggers, and an inline `PolicyBadge` (`[Auto | Confirm | Ignore]`).
- Desktop (`1280×800`) displays the right context inspector column; mobile (`390×844`) uses a slide-over `MobileDrawer` (TopBar menu button or swipe-right) and bottom `Sheet` (`sheet-handle`) for inspector panels.
- `HouseRulesModal` opens from the TopBar Role/Mode sheet (`capsule-rules-btn`) or session menu (`session-action-rules`) to manage active, pinned, and retired session rules.

## Selectors (`data-testid` & DOM)
- HUD & TopBar: `data-testid="mode-hud-wrap"`, `data-testid="capsule-rules-btn"`, `data-testid="capsule-rules-count"`, `data-testid="topbar-role-<id>"`, `.k-hud-mistakes`, `.k-hud-policy-badge`.
- Sheet & Drawer: `data-testid="sheet-handle"`, `data-testid="memory-role-select"`, `.k-drawer[role="dialog"]`, `.km-mistakes`.
- HouseRulesModal: `data-testid="house-rules-backdrop"`, `data-testid="house-rules-modal"`, `data-testid="house-rules-close"`, `data-testid="house-rules-active-list"`, `data-testid="house-rules-retired-toggle"`, `data-testid="house-rules-retired-list"`, `data-testid="rule-card-<id>"`, `data-testid="rules-add-textarea"`, `data-testid="rules-add-submit"`.

## Shortcuts & Gestures
- `Escape`: unwinds `HouseRulesModal` in layers (inline edit → inline retire → close modal) and closes `PolicyBadge` / `Sheet` / `MobileDrawer`.
- `Ctrl/Cmd+Enter` in `rules-add-textarea` / `rule-edit-textarea-<id>`: submits rule when `!isImeEvent(e)`.
- Pull-down on `sheet-handle`, header, or top-scrolled body dismisses mobile `Sheet`.

## Observable Invariants
- **Safe backdrop drag-dismiss**: `mousedown`/`pointerdown` inside `house-rules-modal` followed by `mouseup` on `house-rules-backdrop` never dismisses the modal (`backdropDownRef` tracks origin).
- **IME composition guard**: `Escape` and `Ctrl/Cmd+Enter` while `isComposing: true` (or `keyCode === 229`) never dismiss `HouseRulesModal` or prematurely submit incomplete candidate text.
- Opening and dismissing `MobileDrawer` and mobile `Sheet` panels at `390×844` produce zero horizontal overflow and zero console/page errors.

## Source Anchors
- `packages/hud/src/ModeHud.tsx`
- `packages/hud/src/PolicyBadge.tsx`
- `packages/ui/src/primitives.tsx`
- `apps/client/src/app/TopBar.tsx`
- `apps/client/src/app/MobileDrawer.tsx`
- `apps/client/src/features/rules/HouseRulesModal.tsx`
- `apps/client/src/features/memory/MemoryPanel.tsx`
- `e2e/hud-drawer-and-modals.spec.ts`
