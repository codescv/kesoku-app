---
full_sweep_triggers:
  - packages/protocol/src/**
  - packages/ui/src/tokens.css
  - packages/ui/src/components.css
  - apps/client/src/app/App.tsx
  - apps/client/src/app/Shell.tsx
  - apps/client/src/app/global.css
  - apps/client/src/lib/store.ts
  - apps/client/src/lib/client.ts
  - apps/client/src/lib/ws.ts
  - apps/client/vite.config.ts
  - playwright.config.ts
  - e2e/mock-relay.mjs
  - e2e/helpers/**
  - package.json
  - pnpm-lock.yaml
---

# Kesoku Client Feature Map Index

Master index for `scripts/select-features.mjs` and `pnpm test:e2e:feature`. Any change matching `full_sweep_triggers` forces `mode: "full"` (all 4 features). Changes to shared UI/HUD/client modules trace upward via the static TS/TSX reverse import graph without leaking through `Shell.tsx` / `App.tsx`.

## Features

| Feature | E2E Tag | Map | Scope |
| --- | --- | --- | --- |
| `session-navigation` | `@session-navigation` | [session-navigation.md](./features/session-navigation.md) | Session list, switching, per-session scroll & staged-pick isolation, search & popover rename |
| `chat-timeline-and-media` | `@chat-timeline-and-media` | [chat-timeline-and-media.md](./features/chat-timeline-and-media.md) | Markdown, KaTeX math, ready/pending media, Lightbox, Composer IME Enter guard |
| `hud-drawer-and-modals` | `@hud-drawer-and-modals` | [hud-drawer-and-modals.md](./features/hud-drawer-and-modals.md) | ModeHud, PolicyBadge, MobileDrawer, Sheet panels, HouseRulesModal safe drag & IME guards |
| `settings-theme-and-auth` | `@settings-theme-and-auth` | [settings-theme-and-auth.md](./features/settings-theme-and-auth.md) | Settings screen, Light/Dark theme, i18n locale, font scaling, diagnostics & AuthScreen pairing |

## Isolated E2E Harness (`127.0.0.1`)

- `e2e/mock-relay.mjs` binds strictly to `127.0.0.1:4178` (zero-dep Node HTTP + RFC-6455 WebSocket mock relay).
- Vite dev client binds strictly to `127.0.0.1:4177` with `KESOKU_RELAY_DEV=http://127.0.0.1:4178`.
- `e2e/helpers/kesoku.ts` aborts all non-`127.0.0.1` origins so zero Firebase, cloud storage, or external AI traffic can occur.
