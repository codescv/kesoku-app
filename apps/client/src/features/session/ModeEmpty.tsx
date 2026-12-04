import type { ModeId } from '@kesoku/protocol';
import { ModeIcon, UiIcon, modeMeta, useLocale, useT, type MessageKey, type UiIconName } from '@kesoku/ui';
import { kesoku } from '../../lib/client';
import { actions, useStore } from '../../lib/store';

export type StarterActionKind = 'send' | 'prefill' | 'media' | 'voice';

interface StarterBase {
  icon: UiIconName;
  titleKey: MessageKey;
  subKey: MessageKey;
}

export type StarterItem =
  | (StarterBase & { kind: 'send'; promptKey: MessageKey })
  | (StarterBase & { kind: 'prefill'; prefillKey: MessageKey })
  | (StarterBase & { kind: 'media'; captionKey?: MessageKey })
  | (StarterBase & { kind: 'voice' });

const ACTION_CUE_ICON: Readonly<Record<StarterActionKind, UiIconName>> = Object.freeze({
  send: 'send',
  prefill: 'edit',
  media: 'camera',
  voice: 'mic',
});

export const MODE_STARTERS: Readonly<Record<ModeId, readonly StarterItem[]>> = Object.freeze({
  galgame: [
    { kind: 'send', icon: 'heart', titleKey: 'starter.galgame.0.title', subKey: 'starter.galgame.0.sub', promptKey: 'starter.galgame.0.prompt' },
    { kind: 'send', icon: 'users', titleKey: 'starter.galgame.1.title', subKey: 'starter.galgame.1.sub', promptKey: 'starter.galgame.1.prompt' },
    { kind: 'send', icon: 'apps', titleKey: 'starter.galgame.2.title', subKey: 'starter.galgame.2.sub', promptKey: 'starter.galgame.2.prompt' },
    { kind: 'prefill', icon: 'location', titleKey: 'starter.galgame.3.title', subKey: 'starter.galgame.3.sub', prefillKey: 'starter.galgame.3.prefill' },
    { kind: 'prefill', icon: 'palette', titleKey: 'starter.galgame.4.title', subKey: 'starter.galgame.4.sub', prefillKey: 'starter.galgame.4.prefill' },
    { kind: 'send', icon: 'spark', titleKey: 'starter.galgame.5.title', subKey: 'starter.galgame.5.sub', promptKey: 'starter.galgame.5.prompt' },
  ],
  trpg: [
    { kind: 'send', icon: 'spark', titleKey: 'starter.trpg.0.title', subKey: 'starter.trpg.0.sub', promptKey: 'starter.trpg.0.prompt' },
    { kind: 'send', icon: 'sticker', titleKey: 'starter.trpg.1.title', subKey: 'starter.trpg.1.sub', promptKey: 'starter.trpg.1.prompt' },
    { kind: 'send', icon: 'target', titleKey: 'starter.trpg.2.title', subKey: 'starter.trpg.2.sub', promptKey: 'starter.trpg.2.prompt' },
    { kind: 'send', icon: 'search', titleKey: 'starter.trpg.3.title', subKey: 'starter.trpg.3.sub', promptKey: 'starter.trpg.3.prompt' },
    { kind: 'prefill', icon: 'edit', titleKey: 'starter.trpg.4.title', subKey: 'starter.trpg.4.sub', prefillKey: 'starter.trpg.4.prefill' },
    { kind: 'prefill', icon: 'users', titleKey: 'starter.trpg.5.title', subKey: 'starter.trpg.5.sub', prefillKey: 'starter.trpg.5.prefill' },
  ],
  story_theater: [
    { kind: 'prefill', icon: 'book', titleKey: 'starter.story_theater.0.title', subKey: 'starter.story_theater.0.sub', prefillKey: 'starter.story_theater.0.prefill' },
    { kind: 'prefill', icon: 'play', titleKey: 'starter.story_theater.1.title', subKey: 'starter.story_theater.1.sub', prefillKey: 'starter.story_theater.1.prefill' },
    { kind: 'send', icon: 'spark', titleKey: 'starter.story_theater.2.title', subKey: 'starter.story_theater.2.sub', promptKey: 'starter.story_theater.2.prompt' },
    { kind: 'prefill', icon: 'users', titleKey: 'starter.story_theater.3.title', subKey: 'starter.story_theater.3.sub', prefillKey: 'starter.story_theater.3.prefill' },
    { kind: 'prefill', icon: 'note', titleKey: 'starter.story_theater.4.title', subKey: 'starter.story_theater.4.sub', prefillKey: 'starter.story_theater.4.prefill' },
    { kind: 'send', icon: 'folder-open', titleKey: 'starter.story_theater.5.title', subKey: 'starter.story_theater.5.sub', promptKey: 'starter.story_theater.5.prompt' },
  ],
  pokemon_assistant: [
    { kind: 'media', icon: 'camera', titleKey: 'starter.pokemon_assistant.0.title', subKey: 'starter.pokemon_assistant.0.sub' },
    { kind: 'prefill', icon: 'search', titleKey: 'starter.pokemon_assistant.1.title', subKey: 'starter.pokemon_assistant.1.sub', prefillKey: 'starter.pokemon_assistant.1.prefill' },
    { kind: 'prefill', icon: 'book', titleKey: 'starter.pokemon_assistant.2.title', subKey: 'starter.pokemon_assistant.2.sub', prefillKey: 'starter.pokemon_assistant.2.prefill' },
    { kind: 'prefill', icon: 'shield', titleKey: 'starter.pokemon_assistant.3.title', subKey: 'starter.pokemon_assistant.3.sub', prefillKey: 'starter.pokemon_assistant.3.prefill' },
    { kind: 'prefill', icon: 'spark', titleKey: 'starter.pokemon_assistant.4.title', subKey: 'starter.pokemon_assistant.4.sub', prefillKey: 'starter.pokemon_assistant.4.prefill' },
    { kind: 'prefill', icon: 'swap', titleKey: 'starter.pokemon_assistant.5.title', subKey: 'starter.pokemon_assistant.5.sub', prefillKey: 'starter.pokemon_assistant.5.prefill' },
  ],
  travel_companion: [
    { kind: 'media', icon: 'camera', titleKey: 'starter.travel_companion.0.title', subKey: 'starter.travel_companion.0.sub', captionKey: 'starter.travel_companion.0.caption' },
    { kind: 'prefill', icon: 'globe', titleKey: 'starter.travel_companion.1.title', subKey: 'starter.travel_companion.1.sub', prefillKey: 'starter.travel_companion.1.prefill' },
    { kind: 'prefill', icon: 'location', titleKey: 'starter.travel_companion.2.title', subKey: 'starter.travel_companion.2.sub', prefillKey: 'starter.travel_companion.2.prefill' },
    { kind: 'prefill', icon: 'receipt', titleKey: 'starter.travel_companion.3.title', subKey: 'starter.travel_companion.3.sub', prefillKey: 'starter.travel_companion.3.prefill' },
    { kind: 'media', icon: 'shield', titleKey: 'starter.travel_companion.4.title', subKey: 'starter.travel_companion.4.sub', captionKey: 'starter.travel_companion.4.caption' },
    { kind: 'prefill', icon: 'search', titleKey: 'starter.travel_companion.5.title', subKey: 'starter.travel_companion.5.sub', prefillKey: 'starter.travel_companion.5.prefill' },
  ],
  translator: [
    { kind: 'media', icon: 'camera', titleKey: 'starter.translator.0.title', subKey: 'starter.translator.0.sub' },
    { kind: 'voice', icon: 'mic', titleKey: 'starter.translator.1.title', subKey: 'starter.translator.1.sub' },
    { kind: 'prefill', icon: 'file-text', titleKey: 'starter.translator.2.title', subKey: 'starter.translator.2.sub', prefillKey: 'starter.translator.2.prefill' },
    { kind: 'prefill', icon: 'sticker', titleKey: 'starter.translator.3.title', subKey: 'starter.translator.3.sub', prefillKey: 'starter.translator.3.prefill' },
    { kind: 'prefill', icon: 'book', titleKey: 'starter.translator.4.title', subKey: 'starter.translator.4.sub', prefillKey: 'starter.translator.4.prefill' },
    { kind: 'prefill', icon: 'globe', titleKey: 'starter.translator.5.title', subKey: 'starter.translator.5.sub', prefillKey: 'starter.translator.5.prefill' },
  ],
  jp_classroom: [
    { kind: 'send', icon: 'play', titleKey: 'starter.jp_classroom.0.title', subKey: 'starter.jp_classroom.0.sub', promptKey: 'starter.jp_classroom.0.prompt' },
    { kind: 'send', icon: 'refresh', titleKey: 'starter.jp_classroom.1.title', subKey: 'starter.jp_classroom.1.sub', promptKey: 'starter.jp_classroom.1.prompt' },
    { kind: 'prefill', icon: 'book', titleKey: 'starter.jp_classroom.2.title', subKey: 'starter.jp_classroom.2.sub', prefillKey: 'starter.jp_classroom.2.prefill' },
    { kind: 'prefill', icon: 'volume', titleKey: 'starter.jp_classroom.3.title', subKey: 'starter.jp_classroom.3.sub', prefillKey: 'starter.jp_classroom.3.prefill' },
    { kind: 'prefill', icon: 'search', titleKey: 'starter.jp_classroom.4.title', subKey: 'starter.jp_classroom.4.sub', prefillKey: 'starter.jp_classroom.4.prefill' },
    { kind: 'send', icon: 'log', titleKey: 'starter.jp_classroom.5.title', subKey: 'starter.jp_classroom.5.sub', promptKey: 'starter.jp_classroom.5.prompt' },
  ],
  chat: [
    { kind: 'send', icon: 'spark', titleKey: 'starter.chat.0.title', subKey: 'starter.chat.0.sub', promptKey: 'starter.chat.0.prompt' },
    { kind: 'send', icon: 'book', titleKey: 'starter.chat.1.title', subKey: 'starter.chat.1.sub', promptKey: 'starter.chat.1.prompt' },
    { kind: 'prefill', icon: 'note', titleKey: 'starter.chat.2.title', subKey: 'starter.chat.2.sub', prefillKey: 'starter.chat.2.prefill' },
    { kind: 'prefill', icon: 'brain', titleKey: 'starter.chat.3.title', subKey: 'starter.chat.3.sub', prefillKey: 'starter.chat.3.prefill' },
    { kind: 'media', icon: 'image', titleKey: 'starter.chat.4.title', subKey: 'starter.chat.4.sub' },
    { kind: 'voice', icon: 'mic', titleKey: 'starter.chat.5.title', subKey: 'starter.chat.5.sub' },
  ],
});

export function getModeStarters(modeId: string): readonly StarterItem[] {
  return Object.prototype.hasOwnProperty.call(MODE_STARTERS, modeId)
    ? MODE_STARTERS[modeId as ModeId]
    : MODE_STARTERS.chat;
}

let starterSeq = 0;
function nextUiSeq(prev?: number | null): number {
  starterSeq = Math.max(Date.now(), starterSeq + 1, (prev ?? 0) + 1);
  return starterSeq;
}

export function ModeEmpty({
  modeId,
  sessionId,
  roleName,
  readOnly,
}: {
  modeId: string;
  sessionId: string;
  roleName: string;
  readOnly?: boolean;
}) {
  const locale = useLocale();
  const t = useT();
  const online = useStore((s) => s.conn.status === 'online');
  const m = modeMeta(modeId, locale);
  const starters = getModeStarters(m.id);
  const roleParams = { role: roleName };

  const isCardDisabled = (item: StarterItem) => !online && (item.kind === 'send' || item.kind === 'voice');

  const handleSelect = (item: StarterItem) => {
    if (readOnly || isCardDisabled(item)) return;
    if (item.kind === 'send') {
      void kesoku.sendMessage(sessionId, t(item.promptKey, roleParams));
      return;
    }
    if (item.kind === 'prefill') {
      const prevN = useStore.getState().ui.composerInsert?.n;
      actions.setUi({
        composerInsert: {
          text: t(item.prefillKey, roleParams),
          replace: true,
          sessionId,
          n: nextUiSeq(prevN),
        },
      });
      return;
    }
    if (item.kind === 'media') {
      const prevN = useStore.getState().ui.composerAction?.n;
      actions.setUi({
        composerAction: {
          kind: 'media',
          ...(item.captionKey ? { caption: t(item.captionKey, roleParams) } : {}),
          sessionId,
          n: nextUiSeq(prevN),
        },
      });
      return;
    }
    const prevN = useStore.getState().ui.composerAction?.n;
    actions.setUi({
      composerAction: {
        kind: 'voice',
        sessionId,
        n: nextUiSeq(prevN),
      },
    });
  };

  return (
    <div className="k-mode-empty" data-mode={m.id} style={{ ['--mode' as string]: m.color }}>
      <div className="k-mode-empty-head">
        <span className="k-mode-empty-icon" aria-hidden>
          <ModeIcon mode={m.id} size={44} />
        </span>
        <h2>{m.title}</h2>
        <p>{m.subtitle}</p>
      </div>
      {!readOnly && (
        <div className="k-mode-empty-grid" role="group" aria-label={t('starter.gridAria')} data-testid="mode-empty-grid">
          {starters.map((item, idx) => {
            const disabled = isCardDisabled(item);
            return (
              <button
                key={`${m.id}-${idx}`}
                type="button"
                className="k-starter-card"
                data-starter-kind={item.kind}
                data-testid={`starter-card-${idx}`}
                disabled={disabled}
                onClick={() => handleSelect(item)}
              >
                <span className="k-starter-icon" aria-hidden>
                  <UiIcon name={item.icon} size={18} />
                </span>
                <span className="k-starter-body">
                  <span className="k-starter-title">{t(item.titleKey, roleParams)}</span>
                  <span className="k-starter-sub">{t(item.subKey, roleParams)}</span>
                </span>
                <span className="k-starter-cue" aria-hidden>
                  <UiIcon name={ACTION_CUE_ICON[item.kind]} size={13} />
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
