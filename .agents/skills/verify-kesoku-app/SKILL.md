---
name: verify-kesoku-app
description: Feature-map-driven real-browser Chromium verification for Kesoku Web client across Desktop (1280x800) and Mobile (390x844), Light and Dark themes, using an isolated 127.0.0.1 mock WebSocket relay. MUST use after editing `apps/client/src/**`, `packages/ui/src/**`, or `packages/hud/src/**`.
---

# Verify Kesoku Client UI

Use this workflow **whenever you edit `apps/client/src/**`, `packages/ui/src/**`, or `packages/hud/src/**`** or investigate a Kesoku layout, scroll, HUD, modal, IME, theme, or auth UI bug. Unit tests in jsdom do not catch real browser CSS overflow, KaTeX layout metrics, scroll restoration, backdrop drag-dismiss, or WebSocket handshake rendering issues.

## Workflow

1. **Select affected features deterministically** from your diff (combines `watches:` globs, `full_sweep_triggers:`, and the static TS/TSX reverse import graph):
   ```bash
   pnpm verify:select
   # Or inspect blast radius for specific files:
   pnpm verify:select -- --files apps/client/src/lib/scrollMemory.ts
   ```
2. **Read the matched feature map(s)** in [references/README.md](./references/README.md) and `references/features/<feature>.md` to review selectors, shortcuts, invariants, and known gotchas before changing or verifying behavior.
3. **Run real-browser E2E tests** (Chromium against Vite dev client on `127.0.0.1:4177` proxied to isolated `e2e/mock-relay.mjs` on `127.0.0.1:4178`, zero external network calls):
   ```bash
   # Scoped to git-changed features:
   pnpm test:e2e:feature -- --changed

   # Single feature:
   pnpm test:e2e:feature -- --feature hud-drawer-and-modals

   # Full Chromium E2E sweep (required when mode === "full"):
   pnpm test:e2e --project=chromium
   ```
4. **Verify static gates & map freshness**:
   ```bash
   pnpm check:native
   pnpm check:terms
   pnpm typecheck
   pnpm test
   ```

## Viewport & Theme Matrix

| Preset | Dimensions | Input | Themes | Layout Class |
| --- | --- | --- | --- | --- |
| `desktop` | `1280×800` | Mouse/Keyboard | Light & Dark | `.k-shell.is-desktop`: Left SessionPanel + Center + Right Inspector |
| `mobile` | `390×844` | Touch (`hasTouch: true`) | Light & Dark | `.k-shell.is-mobile`: TopBar + `MobileDrawer` + bottom `Sheet` |

## Verification Bar

- All `chromium` Playwright specs pass 100% with zero external network calls.
- Zero `console.error` and zero uncaught `pageerror` events.
- Zero unintentional horizontal overflow (`documentElement.scrollWidth <= window.innerWidth + 1`).
- Zero raw protocol envelope or template jargon leaks in visible UI text.
- When `VIBE_SCOUT_MEDIA_DIR` is set, settled PNG screenshots are saved strictly outside `/google/src/`.

## Update-on-Change Rule

Whenever you add, rename, or remove a `data-testid`, shortcut, or UI invariant in `apps/client/src/**`, `packages/ui/src/**`, or `packages/hud/src/**`, **update the corresponding `references/features/<feature>.md` in the same commit** and verify `apps/client/test/feature-map.freshness.test.ts` passes via `pnpm test`.
