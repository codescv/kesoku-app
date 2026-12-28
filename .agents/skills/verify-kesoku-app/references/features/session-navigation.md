---
feature: session-navigation
watches:
  - apps/client/src/features/session/SessionPanel.tsx
  - apps/client/src/features/session/Launchpad.tsx
  - apps/client/src/lib/scrollMemory.ts
  - e2e/session-navigation.spec.ts
---

# Session Navigation & Isolation (`@session-navigation`)

## User-Facing Cues
- Left sidebar (`SessionPanel`) lists up to 10 recent sessions with mode icons/pills, relative timestamps, `New Session`, `All Sessions` subview (full search + role filter chips + all-channels toggle), and footer links for Memory, Tools, Studio, and Settings plus connection status dot.
- New sessions start on the 8-mode `Launchpad` with role pills and quick resume rows for recent sessions.
- Right-clicking a session row on desktop opens an anchored `SessionEditMenu` popover (`Rename`, `Rules`, `Delete`, `Cancel`).

## Selectors (`data-testid` & DOM)
- Sidebar & navigation: `data-testid="new-session"`, `data-testid="all-sessions-btn"`, `data-testid="all-sessions-view"`, `data-testid="all-sessions-back"`, `data-testid="sidebar-memory-btn"`, `data-testid="sidebar-tools-btn"`, `data-testid="sidebar-studio-btn"`, `data-testid="sidebar-settings-btn"`.
- Session edit popover: `data-testid="session-edit-menu"`, `data-testid="session-action-rename"`, `data-testid="session-action-rules"`, `data-testid="session-action-delete"`, `data-testid="session-action-cancel"`, `data-testid="session-rename-input"`, `data-testid="session-rename-save"`.
- Launchpad roles: `data-testid="launchpad-role-picker"`, `data-testid="launchpad-role-<id>"`.
- Composer staged-pick isolation: `data-testid="composer-pick"`, `data-testid="composer-pick-chip"`.
- Session rows carry `[data-session-id="<id>"]` and `.k-srow-main`.

## Shortcuts
- `Ctrl/Cmd+K`: opens All Sessions subview and focuses `#k-search`.
- `Ctrl/Cmd+N`: clears active session and opens `Launchpad`.
- `Escape`: closes `session-edit-menu` popover.

## Observable Invariants
- Per-session scroll positions (`scrollMemory.ts`) are strictly isolated: scrolling session A up, switching to session B (which starts pinned at bottom tail or its own offset), and returning to session A restores session A's saved scroll offset without cross-session leakage.
- Switching sessions clears `ui.composerPick`, `ui.composerQuote`, `ui.composerAction`, and closes `HouseRulesModal` if open for another session.
- Desktop right-click opens `session-edit-menu` with `data-popover="true"` clamped inside viewport bounds; renaming updates the row title immediately.
- Sidebar footer `sidebar-memory-btn` and `sidebar-tools-btn` use adaptive wrap layout (`.k-spanel-foot-row`) so full button labels (`.k-foot-btn-label`) never clip or collide with the pending proposal `.k-badge-dot` across `zh-CN`, `en`, and `ja` on desktop and mobile.

## Source Anchors
- `apps/client/src/features/session/SessionPanel.tsx`
- `apps/client/src/features/session/Launchpad.tsx`
- `apps/client/src/lib/scrollMemory.ts`
- `e2e/session-navigation.spec.ts`
