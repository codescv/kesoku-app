import { useMemo } from 'react';
import { t } from '@kesoku/ui';
import type { CardContext } from '../cards/types';
import { kesoku } from '../../lib/client';
import { actions, useStore } from '../../lib/store';
import { speak } from '../../native/tts';
import { copyText } from '../../native/selection';
import { overlays } from './overlays';
import { explainLexical, showWordInInspector } from '../../lib/lexical';

export function makeCardContext(sessionId: string, messageId: string, modeId: string, media?: Record<string, string>): CardContext {
  return {
    sessionId,
    messageId,
    modeId,
    media,
    sendText: (text) => void kesoku.sendMessage(sessionId, text),
    resolveMedia: (ref, opts) => kesoku.resolveMedia(ref, { sessionId, messageId, ...opts }),
    openPeek: (entry, glossary) => overlays.peek(entry, glossary),
    openFullscreen: (node) => overlays.fullscreen(node),
    insertComposer: (text) => actions.appendComposer(text, sessionId),
    setModePrefs: (prefs) => kesoku.setModePrefs(sessionId, prefs, { throwOnError: true }),
    modeDefaults: useStore.getState().modeDefaults,
    characters: useStore.getState().characters,
    setModeDefaults: (mid, prefs) => kesoku.setModeDefaults(mid, prefs),
    listCharacters: () => kesoku.listCharacters(),
    updateRoster: (patch) => kesoku.updateRoster(sessionId, patch),
    deleteRoster: (key) => kesoku.deleteRoster(sessionId, key),
    updateParty: (patch) => kesoku.updateParty(sessionId, patch),
    shopAction: (req) => kesoku.shopAction(sessionId, req),
    openShop: () => actions.setUi({ shopModal: { sessionId } }),
    speak: (text, lang) => {
      // Only ever invoked from a user tap (▶ 朗读).
      if (useStore.getState().settings.ttsEngine === 'server') {
        kesoku
          .rpc<{ url?: string }>('voice.preview', { voice_preset: 'default', text: text.slice(0, 80) }, { timeoutMs: 30_000 })
          .then((r) => (r.url ? new Audio(r.url).play() : undefined))
          .catch(() => actions.toast(t('tts.speakFailed'), 'error'));
        return;
      }
      speak({ text, lang }).catch(() => actions.toast(t('tts.unsupported'), 'error'));
    },
    copy: (text, opts) => {
      if (!text) return Promise.resolve(false);
      return copyText(text).then(
        () => {
          if (!opts?.silent) actions.toast(t('common.copied'));
          return true;
        },
        () => {
          actions.toast(t('common.copyFailed'), 'error');
          return false;
        },
      );
    },
    toast: (msg) => actions.toast(msg),
    explain: (text, token, offset) => explainLexical(sessionId, text, token, offset),
    onWord: (token, sentence) => showWordInInspector(token, sentence),
  };
}

export function useCardContext(sessionId: string, messageId: string, modeId: string, media?: Record<string, string>): CardContext {
  const _ttsEngine = useStore((s) => s.settings.ttsEngine);
  return useMemo(() => makeCardContext(sessionId, messageId, modeId, media), [sessionId, messageId, modeId, media, _ttsEngine]);
}
