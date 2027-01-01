---
feature: settings-theme-and-auth
watches:
  - apps/client/src/features/settings/**
  - apps/client/src/features/auth/**
  - apps/client/src/lib/auth.ts
  - packages/ui/src/i18n/**
  - e2e/settings-theme-and-auth.spec.ts
---

# Settings, Theme, i18n & Auth Diagnostics (`@settings-theme-and-auth`)

## User-Facing Cues
- `SettingsScreen` displays an expandable connection diagnostics card (online latency / offline badge, device ID, session seq, engine uptime), Identity & Devices management with pair help and logout confirmation, sub-page rows for Models and Memory Policy, Appearance controls (Language, Theme, Font Size with live preview, Galgame box height), Image Cache usage, and version info.
- Unauthenticated sessions render `AuthScreen` with a 6-digit pairing code form (or Google Sign-In when enabled by `/auth/config`), inline `role="alert"` error banners for invalid/rate-limited codes, and immediate transition into `Shell` on pairing success.

## Selectors (`data-testid` & DOM)
- Settings controls: `data-testid="sidebar-settings-btn"`, `data-testid="settings-language-row"`, `data-testid="settings-theme-row"`, `data-testid="settings-fontsize-row"`, `data-testid="settings-fontsize-pct"`, `data-testid="settings-fontsize-preview"`, `data-testid="settings-galgame-height-row"`, `data-testid="settings-open-models"`, `data-testid="settings-models-subpage"`, `data-testid="settings-default-model-select"`, `data-testid="settings-default-model-thinking"`, `data-testid="settings-lexical-model-select"`, `data-testid="mode-model-thinking-<id>"`, `data-testid="model-settings-reset-btn"`, `data-testid="settings-open-memory"`, `data-testid="settings-media-cache-card"`, `data-testid="clear-media-cache-btn"`, `data-testid="open-agent-feedback-btn"`, `data-testid="agent-feedback-dialog"`, `data-testid="send-agent-feedback-btn"`, `data-testid="device-revoke-btn-<id>"`, `data-testid="device-confirm-revoke-btn-<id>"`, `data-testid="settings-logout-btn"`, `data-testid="settings-confirm-logout-btn"`, `data-testid="logout-proceed-anyway-btn"`.
- Connection diagnostics & banners: `.k-conn-card`, `.k-conn-detail`, `.k-conn-dot.is-ok`, `.k-conn-dot.is-bad`, `.k-connbar.is-offline`.
- Auth screen: `.k-auth`, `.k-code-input`, `.k-auth-form`, `.k-auth-err[role="alert"]`.

## Observable Invariants
- Switching Theme (`system` | `light` | `dark`) updates `document.documentElement.dataset.theme`, `dataset.resolvedTheme`, `style.colorScheme`, and `<meta name="theme-color">` immediately.
- Switching Language (`system` | `zh-CN` | `en` | `ja`) updates `document.documentElement.lang` and re-renders translated headings/labels live without reload.
- Switching Font Size (`xs` | `small` | `standard` | `large` | `xl`) updates `dataset.fontsize` and `settings-fontsize-pct` (`82%`..`124%`); all Appearance card rows (`Language`, `Theme`, `Font Size`, `Galgame Box Height`) share the same stacked full-width segmented layout.
- When the relay reports `engine_online: false`, `.k-connbar.is-offline` and `.k-conn-dot.is-bad` render cleanly without uncaught errors.
- Submitting an invalid (`401`) or rate-limited (`429`) 6-digit code shows `.k-auth-err[role="alert"]`; submitting a valid code pairs and loads `.k-shell`.
- `AgentFeedbackCard` (`handleSend` + `launchFeedbackEmail` single-flight guard) blocks same-frame rapid double-clicks and close-animation re-clicks via synchronous refs so feedback launches strictly one email draft.
- Paired device revoke (`device-confirm-revoke-btn-<id>`), sign-out confirmation (`settings-confirm-logout-btn`, `logout-proceed-anyway-btn`, plus `logout()` single-flight guard), model/thinking controls (`ModelSettingsPage` `runSave` + active-value no-op guard), memory policy reset, and image cache clear (`clear-media-cache-btn`) all enforce synchronous ref locks + in-flight `disabled`/`aria-busy` state so rapid double-clicks fire strictly one request and local async failures surface a localized error toast.
- All `<select>` controls in `SettingsScreen` (`TranslatorLangFields`) and `ModelSettingsPage` use `appearance: none`, 34px right padding, and a flat vector `.k-select-caret` (`<UiIcon name="chevron-down" />`) inside the right edge.

## Source Anchors
- `apps/client/src/features/settings/SettingsScreen.tsx`
- `apps/client/src/features/settings/AgentFeedbackCard.tsx`
- `apps/client/src/features/settings/ModelSettingsPage.tsx`
- `apps/client/src/features/auth/AuthScreen.tsx`
- `apps/client/src/lib/auth.ts`
- `packages/ui/src/i18n/index.ts`
- `e2e/settings-theme-and-auth.spec.ts`
