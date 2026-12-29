# Kesoku

Kesoku is a 4-platform client (Web PWA · Android · iOS) plus a Cloud Run relay for the
self-hosted **Kesoku Engine**. All intelligence and storage stay on the engine host; the relay is a
stateless authenticated WebSocket bridge that also serves the PWA and issues short-lived signed media URLs.

```
apps/
  client/   React 19 + Vite 6 + Zustand + Dexie, packaged with Capacitor 8 (android/)
  ios/      Self-contained Xcode project (Swift 6, iOS 17+, Capacitor-compatible WKWebView bridge)
  relay/    Node 22 + Hono + ws (two-leg bridge, /pair, /auth/*, signed media, static PWA)
packages/
  protocol/ zod schemas + TS types for the V1.2 wire protocol (see packages/protocol/PROTOCOL.md)
  ui/       design tokens (Warm Washi Light × Frosted Night Dark) + atomic components
  hud/      $STAGING_DIR/game/*.json → mode HUD registry
scripts/    deploy-relay.sh · build-android.sh · build-ios.sh · prepare-ios.mjs · check-native-deps.mjs · check-terms.mjs
```

## Requirements

Node ≥ 22.13, pnpm 10. No native Node addons anywhere (`pnpm-workspace.yaml` keeps
`onlyBuiltDependencies: []`; verify with `pnpm check:native`).

## Develop

```bash
pnpm install
pnpm typecheck && pnpm test && pnpm build

# local relay (binds 127.0.0.1; offline local-disk media)
ENGINE_TOKEN=$(openssl rand -hex 32) DEVICE_HMAC_KEY=$(openssl rand -hex 32) \
LOCAL_MEDIA_DIR=/tmp/kesoku-media PORT=8787 STATIC_DIR=apps/client/dist \
  node apps/relay/dist/index.js

# client dev server (proxies /ws /auth /pair to 127.0.0.1:8787)
pnpm dev:client
```

Pair a device: on the engine host run `kesoku app pair --name "My phone"` and enter the 6-digit
code within 2 minutes (5 wrong attempts burn the code).

## Mobile

* Android (`dev.kesoku.app`, minSdk 26 / target 35): `pnpm build:apk` → signed APK under
  `apps/client/android/app/build/outputs/apk/release/` (local keystore is generated on first run and
  never committed — back it up privately).
* iOS (`apps/ios/Kesoku.xcodeproj`, Bundle ID `dev.kesoku.app`, Xcode 16+ / Swift 6 / iOS 17+):
  run `pnpm ios:prepare`, copy `apps/ios/Config/Signing.local.xcconfig.example` to
  `Signing.local.xcconfig` and set `DEVELOPMENT_TEAM`, then open `apps/ios/Kesoku.xcodeproj` in
  Xcode (or run `APPLE_TEAM_ID=<id> pnpm build:ipa development|ad-hoc` on macOS). See
  `apps/ios/README.md` for architecture and plugin details.

## Deploy the relay

`scripts/deploy-relay.sh` deploys `kesoku-relay` to Cloud Run (single instance, 60-min WebSocket
timeout, secrets from Secret Manager). See the script header for required environment variables.

## Security notes

* Device tokens: `kdt1.*` HMAC, stored in Keychain / EncryptedSharedPreferences on mobile; on the Web
  the token lives only in an `HttpOnly; Secure; SameSite=Lax` `__Host-kesoku_session` cookie.
* With Google Sign-In configured, the Web app accepts only allowlisted Google accounts (`ALLOWED_EMAILS`);
  6-digit pairing remains for the iOS / Android apps (and for the Web in local mode without Firebase).
* No `innerHTML` / `dangerouslySetInnerHTML`: Markdown and `<ruby>` are rendered as React elements.
* Voice never autoplays: audio URLs are resolved only inside the ▶ tap handler.
* Relay sends strict CSP, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`.
