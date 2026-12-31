import { useEffect, useRef, useState } from 'react';
import { UiIcon, useT } from '@kesoku/ui';
import type { CardProps } from '../types';
import { CardShell, Ja } from '../parts';
import { BreakdownBody } from './Breakdown';
import { arr, hasKana, isObj, obj, pick, speechLang, strList, type Dict } from '../util';

interface TranslationVariant {
  label: string;
  target: string;
  ruby?: unknown;
  rubyParts?: unknown;
  back: string;
  note: string;
  lang: string;
  source: string;
  tokens?: unknown;
}

function extractVariants(d: Dict): TranslationVariant[] {
  const raw = arr(d.variants ?? d.alternatives ?? d.expressions).filter(isObj) as Dict[];
  const out: TranslationVariant[] = [];
  for (const v of raw) {
    const target = pick(v, 'target', 'translation', 'text', 'ja');
    if (!target) continue;
    out.push({
      label: pick(v, 'label', 'scene', 'register', 'tone', 'context', 'title', 'tag'),
      target,
      ruby: v.target_ruby ?? v.ruby,
      rubyParts: v.target_ruby_parts ?? v.ruby_parts,
      back: pick(v, 'back_translation', 'meaning', 'zh', 'gloss'),
      note: pick(v, 'note', 'notes', 'hint', 'usage'),
      lang: pick(v, 'lang', 'dst_lang', 'target_lang'),
      source: pick(v, 'source'),
      tokens: Array.isArray(v.tokens) ? v.tokens : Array.isArray(v.target_tokens) ? v.target_tokens : undefined,
    });
  }
  return out;
}

function isJaLang(l: string): boolean {
  return l.toLowerCase().startsWith('ja') || l === '日语' || l === '日本語';
}

/** Which sides of a translation card are Japanese (explicit lang codes win, else kana / ruby presence). */
export function jaSides(d: Dict, source: string, target: string): { srcIsJa: boolean; dstIsJa: boolean } {
  const srcLang = pick(d, 'source_lang', 'src_lang');
  const dstLang = pick(d, 'target_lang', 'dst_lang');
  const srcIsJa = srcLang ? isJaLang(srcLang) : hasKana(source) || hasKana(String(d.source_ruby ?? '')) || d.source_ruby != null;
  const dstIsJa = dstLang
    ? isJaLang(dstLang)
    : hasKana(target) || hasKana(String(d.target_ruby ?? '')) || d.target_ruby != null || d.target_ruby_parts != null;
  return { srcIsJa, dstIsJa };
}

/** Bundled analysed tokens for one side (`source_tokens` / `target_tokens`, or `tokens` for the Japanese side). */
function sideTokens(d: Dict, side: 'source' | 'target', isJa: boolean, otherIsJa: boolean): unknown {
  const own = d[`${side}_tokens`];
  if (Array.isArray(own)) return own;
  return isJa && (side === 'source' || !otherIsJa) ? d.tokens : undefined;
}

/** Full-screen show card for a translation (target huge, source small). No TTS control here. */
export function TranslationShow({ data }: { data: Dict }) {
  const d = obj(data);
  const target = pick(d, 'target', 'translation');
  const source = pick(d, 'source');
  const { srcIsJa, dstIsJa } = jaSides(d, source, target);
  return (
    <div className="kc-show is-full">
      <div className="kc-show-headline">
        <Ja text={target} ruby={d.target_ruby} rubyParts={d.target_ruby_parts} lang={dstIsJa ? 'ja' : 'x'} />
      </div>
      {source && (
        <div className="kc-show-zh">
          <Ja text={source} ruby={d.source_ruby ?? d.ruby} rubyParts={d.source_ruby_parts ?? d.ruby_parts} lang={srcIsJa ? 'ja' : 'x'} />
        </div>
      )}
    </div>
  );
}

/** Translator result card (Screen 09): zero persona — source (ruby) + big bold target + action row. */
export function Translation({ data, ctx }: CardProps<Dict>) {
  const t = useT();
  const d = obj(data);
  const source = pick(d, 'source', 'src', 'original');
  const target = pick(d, 'target', 'translation', 'dst');
  const back = pick(d, 'back_translation');
  const notes = strList(d.notes ?? d.note);
  const regions = arr(d.regions).filter(isObj) as Dict[];
  const variants = extractVariants(d);
  const hasBreakdown = isObj(d.breakdown) || Array.isArray(d.breakdown);
  const [bdOpen, setBdOpen] = useState(false);
  const [copiedState, setCopiedState] = useState<{ key: string; seq: number } | null>(null);
  const mountedRef = useRef(true);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copySeqRef = useRef(0);
  const dstLang = pick(d, 'target_lang', 'dst_lang');
  const { srcIsJa, dstIsJa } = jaSides(d, source, target);
  const tag = pick(d, 'tag', 'context', 'scene');

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  const clearCopied = () => {
    if (copiedTimerRef.current) {
      clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = null;
    }
    setCopiedState(null);
  };

  const handleCopy = async (key: string, text: string) => {
    if (!text) return;
    const seq = ++copySeqRef.current;
    try {
      const ok = await ctx.copy(text, { silent: true });
      if (!mountedRef.current || seq !== copySeqRef.current) return;
      if (ok === false) {
        clearCopied();
        return;
      }
      setCopiedState({ key, seq });
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null;
        if (mountedRef.current) setCopiedState(null);
      }, 1800);
    } catch {
      if (mountedRef.current && seq === copySeqRef.current) clearCopied();
    }
  };

  const onBreakdown = () => {
    if (hasBreakdown) setBdOpen((o) => !o);
    else if (source) ctx.sendText(t('card.breakdownPrompt', { source }));
  };

  return (
    <CardShell kind="translation" head={tag ? <span className="kc-badge kc-badge-primary">{tag}</span> : undefined}>
      {source && (
        <div className="kc-tr-source">
          <Ja
            text={source}
            ruby={d.source_ruby ?? d.ruby}
            rubyParts={d.source_ruby_parts ?? d.ruby_parts}
            lang={srcIsJa ? 'ja' : 'x'}
            interactive
            ctx={ctx}
            tokens={sideTokens(d, 'source', srcIsJa, dstIsJa)}
          />
        </div>
      )}
      {target && (
        <div className={'kc-tr-target' + (dstIsJa ? ' is-ja' : '')}>
          <Ja
            text={target}
            ruby={d.target_ruby}
            rubyParts={d.target_ruby_parts}
            lang={dstIsJa ? 'ja' : 'x'}
            interactive
            ctx={ctx}
            tokens={sideTokens(d, 'target', dstIsJa, srcIsJa)}
          />
        </div>
      )}
      {back && <div className="kc-tr-back">↩ {back}</div>}
      {regions.length > 0 && (
        <ul className="kc-tr-regions">
          {regions.map((r, i) => (
            <li key={i}>
              <Ja text={pick(r, 'source', 'text')} ruby={r.source_ruby ?? r.ruby} lang={srcIsJa || hasKana(pick(r, 'source', 'text')) ? 'ja' : 'x'} /> →{' '}
              <b>
                <Ja text={pick(r, 'target', 'translation')} ruby={r.target_ruby} lang={dstIsJa && hasKana(pick(r, 'target', 'translation')) ? 'ja' : 'x'} />
              </b>
            </li>
          ))}
        </ul>
      )}
      {notes.length > 0 && (
        <div className="kc-tr-notes">
          {notes.map((n) => (
            <span key={n} className="kc-badge kc-badge-tag">
              {n}
            </span>
          ))}
        </div>
      )}
      {variants.length > 0 && (
        <div className="kc-tr-variants" role="region" aria-label={t('card.variantsTitle')}>
          <div className="kc-tr-variants-head">{t('card.variantsTitle')}</div>
          <div className="kc-tr-variants-list">
            {variants.map((v, i) => {
              const vIsJa = v.lang
                ? isJaLang(v.lang)
                : dstIsJa || hasKana(v.target) || hasKana(String(v.ruby ?? '')) || v.ruby != null || v.rubyParts != null;
              const vLang = v.lang || dstLang;
              const vName = v.label || String(i + 1);
              return (
                <div key={i} className="kc-tr-variant">
                  <div className="kc-tr-variant-top">
                    {v.label ? <span className="kc-badge kc-badge-primary kc-tr-variant-label">{v.label}</span> : <span />}
                    <div className="kc-tr-variant-acts">
                      <button
                        type="button"
                        className={'kc-icon-btn' + (copiedState?.key === `v-${i}` ? ' is-copied' : '')}
                        data-testid="tr-variant-copy-btn"
                        aria-label={copiedState?.key === `v-${i}` ? t('common.copied') : t('card.copyVariantAria', { label: vName })}
                        title={copiedState?.key === `v-${i}` ? t('common.copied') : t('card.copyBtn')}
                        data-copied={copiedState?.key === `v-${i}` ? 'true' : undefined}
                        onClick={() => void handleCopy(`v-${i}`, v.target)}
                      >
                        <UiIcon name={copiedState?.key === `v-${i}` ? 'check' : 'copy'} size={14} />
                      </button>
                      <button
                        type="button"
                        className="kc-icon-btn"
                        aria-label={t('card.speakVariantAria', { label: vName })}
                        title={t('card.speakBtn')}
                        onClick={() => ctx.speak(v.target, speechLang(vLang, v.target))}
                      >
                        <UiIcon name="volume" size={14} />
                      </button>
                      <button
                        type="button"
                        className="kc-icon-btn"
                        aria-label={t('card.showVariantAria', { label: vName })}
                        title={t('card.fullscreenShow')}
                        onClick={() =>
                          ctx.openFullscreen(
                            <TranslationShow
                              data={{
                                ...d,
                                source: v.source || source,
                                target: v.target,
                                target_ruby: v.ruby,
                                target_ruby_parts: v.rubyParts,
                                ...(vLang ? { dst_lang: vLang } : {}),
                              }}
                            />,
                          )
                        }
                      >
                        <UiIcon name="maximize" size={14} />
                      </button>
                    </div>
                  </div>
                  <div className="kc-tr-variant-target">
                    <Ja
                      text={v.target}
                      ruby={v.ruby}
                      rubyParts={v.rubyParts}
                      lang={vIsJa ? 'ja' : 'x'}
                      interactive
                      ctx={ctx}
                      tokens={v.tokens}
                    />
                  </div>
                  {v.back && <div className="kc-tr-variant-back">↩ {v.back}</div>}
                  {v.note && <div className="kc-tr-variant-note">{v.note}</div>}
                </div>
              );
            })}
          </div>
        </div>
      )}
      <div className="kc-actions">
        <button
          type="button"
          className={'kc-btn' + (copiedState?.key === 'main' ? ' is-copied' : '')}
          data-testid="tr-copy-btn"
          data-copied={copiedState?.key === 'main' ? 'true' : undefined}
          onClick={() => void handleCopy('main', target)}
          disabled={!target}
        >
          <UiIcon name={copiedState?.key === 'main' ? 'check' : 'copy'} size={15} />
          <span>{copiedState?.key === 'main' ? t('common.copied') : t('card.copyBtn')}</span>
        </button>
        <button type="button" className="kc-btn kc-btn-primary" onClick={() => ctx.speak(target, speechLang(dstLang, target))} disabled={!target}>
          <UiIcon name="volume" size={15} />
          <span>{t('card.speakBtn')}</span>
        </button>
        <button type="button" className="kc-btn" onClick={() => ctx.openFullscreen(<TranslationShow data={d} />)} disabled={!target}>
          <UiIcon name="maximize" size={15} />
          <span>{t('card.fullscreenShow')}</span>
        </button>
        <button type="button" className="kc-btn" aria-expanded={hasBreakdown ? bdOpen : undefined} onClick={onBreakdown} disabled={!source}>
          {t('card.breakdownBtn')} {hasBreakdown && bdOpen ? '▴' : '▾'}
        </button>
      </div>
      {hasBreakdown && bdOpen && (
        <div className="kc-tr-bd">
          <BreakdownBody data={Array.isArray(d.breakdown) ? { tokens: d.breakdown } : obj(d.breakdown)} />
        </div>
      )}
      <span className="k-sr-only" role="status" aria-live="polite">
        {copiedState ? `${t('common.copiedClipboard')}${copiedState.seq % 2 ? '\u200B' : ''}` : ''}
      </span>
    </CardShell>
  );
}
