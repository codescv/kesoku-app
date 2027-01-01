---
feature: chat-timeline-and-media
watches:
  - apps/client/src/features/session/MessageList.tsx
  - apps/client/src/features/session/Composer.tsx
  - apps/client/src/features/session/MediaPickerSheet.tsx
  - apps/client/src/features/session/SelectionQuote.tsx
  - apps/client/src/features/session/cardContext.ts
  - apps/client/src/features/diary/DiaryPanel.tsx
  - apps/client/src/native/selection.ts
  - apps/client/src/features/segments/**
  - apps/client/src/features/cards/**
  - apps/client/src/features/stream/**
  - apps/client/src/features/media/**
  - apps/client/src/lib/mediaCache.ts
  - e2e/chat-timeline-and-media.spec.ts
---

# Chat Timeline, KaTeX Math & Media (`@chat-timeline-and-media`)

## User-Facing Cues
- `MessageList` renders user bubbles and assistant segment rows with avatars, timestamps (`msg-time`), rich Markdown (headings, tables, fenced code blocks), inline & block KaTeX formulas (`.k-math-inline`, `.k-math-block`), ready images, pending media placeholders, and interactive question choice pills.
- Tapping a ready image opens the full-screen `ImageLightbox` (`imgview-frame`) with zoom reset and close/info actions.
- Persistent bottom `Composer` hosts a multi-line textarea (plain `Enter` inserts newline, `Ctrl/Cmd+Enter` sends when not composing), photo picker, voice record, dictation, and Send button.

## Selectors (`data-testid` & DOM)
- Timeline & math: `data-testid="msg-time"`, `.k-stage-scroll`, `.k-row-user`, `.k-row-assistant`, `.k-math-inline .katex`, `.k-math-block .katex`, `.k-math-fallback`.
- Media & lightbox: `data-testid="media-info-btn"`, `data-testid="imgview-frame"`, `data-testid="imgview-close-btn"`, `data-testid="imgview-info-btn"`, `data-testid="imgview-reset-zoom"`, `data-testid="img-info-copy"`.
- Copy controls & furigana selection: `data-testid="note-copy-btn"`, `data-testid="diary-copy-btn"`, `data-testid="tr-copy-btn"`, `data-testid="tr-variant-copy-btn"`, `.k-word.has-ruby.is-active`.
- Composer & staged state: `data-testid="composer-pick"`, `data-testid="composer-pick-chip"`, `data-testid="composer-quote"`, `data-testid="composer-stt-bar"`, `data-testid="composer-recording-bar"`, `.k-composer-input`, `.k-composer-send`.

## Shortcuts
- `Ctrl/Cmd+Enter` in `.k-composer-input`: sends message only when `!e.nativeEvent.isComposing`.
- `Escape` in `.k-composer-input`: cancels active dictation, quote, or staged pick.
- `Escape` in `ImageLightbox`: closes preview unless `ImageInfoModal` is open above it.

## Observable Invariants
- Inline (`$...$`) and display (`$$...$$`) LaTeX formulas render via KaTeX DOM nodes with zero `.k-math-fallback` errors.
- Ready image segments load cleanly from same-origin `/local-media/...` with `naturalWidth > 0`, while pending media entries (`media.pending`) never downgrade into `.k-media-failed`.
- Visible timeline text contains zero raw protocol envelope keys (`reply_to`, `session_id`, `client_msg_id`) or template leaks (`[object Object]`, `undefined`, `NaN`).
- Pressing `Ctrl+Enter` or `Escape` during active IME composition (`isComposing: true` / `keyCode === 229`) never dispatches a message or cancels active staged input prematurely.
- All clipboard copy entrypoints (`NotesPanel`, `DiaryPanel`, `cardContext.copy`, `SelectionQuote`, `ImageInfoModal`) route through unified `copyText()` and fall back cleanly to hidden-textarea `execCommand('copy')` when `navigator.clipboard.writeText` is blocked; persistent button copy controls (`NotesPanel`, `DiaryPanel`, `Translation`, `ImageInfoModal`) confirm success inline via button state (`data-copied="true"`, `check` icon) without floating overlay toasts over bottom chat cards, while global `.k-toasts` anchor bottom-right on desktop (`>= 1024px`) and centered below TopBar/ModeHud/Galgame HUD on mobile/tablet so `DirectionCard` main text is never obscured.
- Interactive Japanese words containing `<ruby>/<rt>` furigana carry `.k-word.has-ruby` with top/bottom padding and border spacing so `<rt>` furigana sits cleanly inside the active selection box (`rt.top > word.top`) across light/dark themes and desktop/mobile viewports.
- Both desktop (`1280×800` Light) and mobile (`390×844` Dark) chat timelines render with zero horizontal overflow; mobile user bubbles align with the `14px` horizontal timeline gutter and fenced `.k-code > code` blocks preserve trailing right padding during horizontal scroll.
- Structured cards (`Breakdown`, `MenuReview`, `OrderCard`, `DirectionCard`, `Translation`, `Grading`, `Matchup`, `PkmnGlossary`, `PkmnTypeChart`, `MoveWiki`, `PokemonDex`) and bilingual `LexCard` chrome use monochrome flat `<UiIcon />` glyphs with zero `Extended_Pictographic` emojis across `zh-CN`/`en`/`ja`.
- Selecting one or more images from `MediaPickerSheet` (`media-picker-sheet`) immediately dismisses the picker sheet as soon as selection is confirmed (`onSelected`) while staging the thumbnails into `.k-composer-files` and keeping Send gated until image fetch/compression finishes; reopening the sheet mid-staging leaves tiles interactive, and switching sessions discards in-flight picks from the previous session.

## Source Anchors
- `apps/client/src/features/session/MessageList.tsx`
- `apps/client/src/features/session/Composer.tsx`
- `apps/client/src/features/session/cardContext.ts`
- `apps/client/src/native/selection.ts`
- `apps/client/src/features/segments/SegmentRenderer.tsx`
- `apps/client/src/features/segments/MathFormula.tsx`
- `e2e/chat-timeline-and-media.spec.ts`
