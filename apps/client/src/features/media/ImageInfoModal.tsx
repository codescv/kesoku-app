import { useEffect, useId, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import type { MediaInfoCast, MediaInfoRef, MediaInfoResult } from '@kesoku/protocol';
import { UiIcon, isImeEvent, useT } from '@kesoku/ui';
import { kesoku } from '../../lib/client';
import { copyText } from '../../native';
import type { ImageInfoTarget } from '../session/overlays';
import './imageInfo.css';

type PromptTab = 'final' | 'brief' | 'base';

/** Format JSON storyboard prompts with 2-space indentation; pass prose through unchanged. */
export function prettyPromptText(raw: string | undefined | null): string {
  const txt = String(raw ?? '').trim();
  if (!txt) return '';
  if (txt.startsWith('{') || txt.startsWith('[')) {
    try {
      return JSON.stringify(JSON.parse(txt), null, 2);
    } catch {
      return txt;
    }
  }
  return txt;
}

function formatDurationMs(ms: number | undefined | null): string {
  const n = Number(ms ?? 0);
  if (!Number.isFinite(n) || n <= 0) return '—';
  return n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${Math.round(n)}ms`;
}

function formatBytes(bytes: number | undefined | null): string {
  const n = Number(bytes ?? 0);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

function RefThumb({ refPath, sessionId, alt }: { refPath?: string; sessionId?: string; alt: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setUrl(null);
    setFailed(false);
    if (!refPath) return;
    let alive = true;
    const ac = new AbortController();
    void kesoku
      .resolveMedia(
        { ref: refPath },
        { sessionId, kind: 'image', priority: 'high', signal: ac.signal },
      )
      .then(
        (resolved) => {
          if (!alive) return;
          if (resolved) setUrl(resolved);
          else setFailed(true);
        },
        () => {
          if (alive) setFailed(true);
        },
      );
    return () => {
      alive = false;
      ac.abort();
    };
  }, [refPath, sessionId]);

  if (url) {
    return (
      <img
        className="ki-ref-img"
        src={url}
        alt={alt}
        decoding="async"
        onError={() => {
          setUrl(null);
          setFailed(true);
        }}
      />
    );
  }
  return (
    <div className={'ki-ref-ph' + (failed || !refPath ? ' is-empty' : ' is-loading')} aria-hidden="true">
      <UiIcon name={refPath ? 'persona' : 'image'} size={20} />
    </div>
  );
}

function refKindMeta(ref: MediaInfoRef, t: ReturnType<typeof useT>): { label: string; tone: 'base' | 'mascot' | 'extra' } {
  switch (ref.ref_kind) {
    case 'mascot_identity':
      return { label: t('mediaInfo.refMascot'), tone: 'mascot' };
    case 'mascot_design':
      return { label: t('mediaInfo.refDesign'), tone: 'mascot' };
    case 'extra':
      return { label: t('mediaInfo.refExtra'), tone: 'extra' };
    default:
      return { label: t('mediaInfo.refBase'), tone: 'base' };
  }
}

function castDetailLines(c: MediaInfoCast): string {
  const parts: string[] = [];
  if (c.outfit) parts.push(c.outfit);
  if (Array.isArray(c.gear) && c.gear.length) parts.push(c.gear.join(' · '));
  if (c.form) parts.push(c.form);
  if (Array.isArray(c.marks) && c.marks.length) parts.push(c.marks.join(' / '));
  if (Array.isArray(c.statuses) && c.statuses.length) parts.push(c.statuses.join(' · '));
  if (c.round_skill) parts.push(c.round_skill);
  return parts.join(' · ');
}

export interface ImageInfoModalProps {
  target: ImageInfoTarget;
  onClose: () => void;
}

/**
 * Image generation metadata modal: displays model, prompt compiler, timing, spec/size,
 * reference character thumbnails, cast visual specs, art style/scene, and formatted
 * Final / Brief / Pre-Compile prompt tabs with one-click copy.
 */
export function ImageInfoModal({ target, onClose }: ImageInfoModalProps) {
  const t = useT();
  const titleId = useId();
  const backdropDownRef = useRef(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [data, setData] = useState<MediaInfoResult | null>(null);
  const [tab, setTab] = useState<PromptTab>('final');
  const [copied, setCopied] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setErr(null);
    setData(null);
    setTab('final');
    setCopied(false);
    void kesoku
      .getMediaInfo(target.ref, target.sessionId)
      .then((res) => {
        if (!alive) return;
        setData(res);
        setLoading(false);
      })
      .catch((e: unknown) => {
        if (!alive) return;
        const msg = e instanceof Error ? e.message : String(e || 'error');
        setErr(msg);
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [target.ref, target.sessionId, reloadNonce]);

  // Capture-phase Escape closes ImageInfoModal first without dismissing ImageLightbox underneath.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isImeEvent(e)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const promptTabs = useMemo(() => {
    if (!data?.available) return [] as Array<{ id: PromptTab; label: string; text: string }>;
    const finalTxt = prettyPromptText(data.final_prompt || data.base_prompt || data.brief);
    const briefTxt = String(data.brief || '').trim();
    const baseTxt = String(data.base_prompt || '').trim();
    const list: Array<{ id: PromptTab; label: string; text: string }> = [];
    if (finalTxt) list.push({ id: 'final', label: t('mediaInfo.tabFinal'), text: finalTxt });
    if (briefTxt && briefTxt !== finalTxt) {
      list.push({ id: 'brief', label: t('mediaInfo.tabBrief'), text: briefTxt });
    }
    if (baseTxt && baseTxt !== finalTxt && baseTxt !== briefTxt) {
      list.push({ id: 'base', label: t('mediaInfo.tabBase'), text: baseTxt });
    }
    return list;
  }, [data, t]);

  const activeTab = promptTabs.find((x) => x.id === tab) ?? promptTabs[0] ?? null;

  const handleCopy = async () => {
    if (!activeTab?.text) return;
    try {
      await copyText(activeTab.text);
      setCopied(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null;
        setCopied(false);
      }, 2000);
    } catch {
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
      setCopied(false);
    }
  };

  const onBackdropPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    backdropDownRef.current = e.target === e.currentTarget;
  };

  const onBackdropClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget && backdropDownRef.current) {
      onClose();
    }
    backdropDownRef.current = false;
  };

  const file = data?.file;
  const specText = useMemo(() => {
    const dims = file?.width && file?.height ? `${file.width}×${file.height}` : '';
    return [
      data?.aspect_ratio || '',
      data?.image_size || '',
      dims,
      file?.mime || '',
      formatBytes(file?.bytes),
    ]
      .filter(Boolean)
      .join(' · ');
  }, [data?.aspect_ratio, data?.image_size, file?.width, file?.height, file?.mime, file?.bytes]);

  const refs = Array.isArray(data?.refs) ? data.refs : [];
  const cast = Array.isArray(data?.cast) ? data.cast : [];
  const showCastSection = useMemo(
    () =>
      cast.some(
        (c) =>
          !c.has_ref ||
          Boolean(c.role || c.outfit || c.form || c.round_skill || c.gear?.length || c.marks?.length || c.statuses?.length),
      ),
    [cast],
  );
  const styleText = data?.style_summary || data?.style_arg || '';
  const scene = data?.scene;
  const hasStyleOrScene = Boolean(
    styleText || scene?.location || (scene?.panels && scene.panels.length > 0) || (scene?.absent_names && scene.absent_names.length > 0),
  );
  const turnLabel = useMemo(() => {
    const parts: string[] = [];
    if (data?.turn) parts.push(`T${data.turn}`);
    if (file?.name || target.name) parts.push(file?.name || target.name || '');
    return parts.join(' · ') || '—';
  }, [data?.turn, file?.name, target.name]);

  const modal = (
    <div
      className="k-modal-backdrop ki-modal-bg"
      data-testid="img-info-backdrop"
      onPointerDown={onBackdropPointerDown}
      onClick={onBackdropClick}
    >
      <div
        className="ki-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="img-info-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="ki-head">
          <div className="ki-head-title">
            <UiIcon name="info" size={18} />
            <h2 id={titleId}>{t('mediaInfo.title')}</h2>
            {data?.shot && <span className="ki-badge">{data.shot}</span>}
            {data?.extra && <span className="ki-badge is-warn">{t('mediaInfo.extraShot')}</span>}
            {(data?.turn ?? 0) > 0 && <span className="ki-badge">T{data!.turn}</span>}
          </div>
          <button
            type="button"
            className="ki-close"
            data-testid="img-info-close"
            aria-label={t('mediaInfo.closeAria')}
            onClick={onClose}
          >
            <UiIcon name="close" size={18} />
          </button>
        </header>

        <div className="ki-body" data-testid="img-info-body">
          {loading && (
            <div className="ki-status" data-testid="img-info-loading">
              {t('mediaInfo.loading')}
            </div>
          )}

          {!loading && err && (
            <div className="ki-error" data-testid="img-info-error">
              <span>{t('mediaInfo.loadFailed', { reason: err })}</span>
              <button type="button" className="k-btn k-btn-sm k-btn-ghost" onClick={() => setReloadNonce((n) => n + 1)}>
                {t('common.retry')}
              </button>
            </div>
          )}

          {!loading && !err && data && !data.available && (
            <div className="ki-unavailable" data-testid="img-info-unavailable">
              <p className="ki-unavailable-msg">{t('mediaInfo.unavailable')}</p>
              {file && (
                <div className="ki-kv">
                  <div className="ki-kv-item">
                    <span className="ki-kv-k">{t('mediaInfo.turn')}</span>
                    <span className="ki-kv-v">{file.name}</span>
                  </div>
                  <div className="ki-kv-item">
                    <span className="ki-kv-k">{t('mediaInfo.spec')}</span>
                    <span className="ki-kv-v">{specText || '—'}</span>
                  </div>
                </div>
              )}
            </div>
          )}

          {!loading && !err && data && data.available && (
            <>
              {data.reconstructed && (
                <div className="ki-banner is-warn" data-testid="img-info-reconstructed">
                  {t('mediaInfo.reconstructed')}
                </div>
              )}

              <div className="ki-kv" data-testid="img-info-kv">
                <div className="ki-kv-item">
                  <span className="ki-kv-k">{t('mediaInfo.model')}</span>
                  <span className="ki-kv-v">{data.model || t('mediaInfo.legacyModel')}</span>
                </div>

                <div className="ki-kv-item">
                  <span className="ki-kv-k">{t('mediaInfo.compiler')}</span>
                  <span className="ki-kv-v">
                    {data.enhanced ? (
                      <>
                        <span>
                          {data.compiler_model || 'compiler'}
                          {data.compiler_ms ? ` · ${formatDurationMs(data.compiler_ms)}` : ''}
                        </span>
                        {data.prompt_format === 'json' && <span className="ki-badge is-ok">JSON</span>}
                      </>
                    ) : (
                      <>
                        <span>
                          {t('mediaInfo.directBrief')}
                          {data.compiler_ms ? ` · ${formatDurationMs(data.compiler_ms)}` : ''}
                        </span>
                        {data.compiler_error && <span className="ki-badge is-warn">{t('mediaInfo.compilerFallback')}</span>}
                      </>
                    )}
                  </span>
                </div>

                <div className="ki-kv-item">
                  <span className="ki-kv-k">{t('mediaInfo.time')}</span>
                  <span className="ki-kv-v">{formatDurationMs(data.elapsed_ms)}</span>
                </div>

                <div className="ki-kv-item">
                  <span className="ki-kv-k">{t('mediaInfo.spec')}</span>
                  <span className="ki-kv-v">{specText || '—'}</span>
                </div>

                <div className="ki-kv-item">
                  <span className="ki-kv-k">{t('mediaInfo.retries')}</span>
                  <span className="ki-kv-v">
                    <span>{String(data.safety_retries ?? 0)}</span>
                    {data.rewrite_model && (data.safety_retries ?? 0) > 0 && (
                      <span className="ki-muted">{data.rewrite_model}</span>
                    )}
                  </span>
                </div>

                <div className="ki-kv-item">
                  <span className="ki-kv-k">{t('mediaInfo.turn')}</span>
                  <span className="ki-kv-v">{turnLabel}</span>
                </div>
              </div>

              {data.compiler_error && (
                <div className="ki-warn-box" data-testid="img-info-compiler-err">
                  <strong>{t('mediaInfo.compilerErr')}:</strong> {data.compiler_error}
                </div>
              )}

              <section className="ki-sec" data-testid="img-info-refs">
                <div className="ki-sec-hd">
                  <span>{refs.length ? t('mediaInfo.refs', { count: refs.length }) : t('mediaInfo.noRefs')}</span>
                </div>
                {refs.length > 0 && (
                  <div className="ki-refs">
                    {refs.map((r) => {
                      const label = r.name || `#${r.index}`;
                      const kindMeta = refKindMeta(r, t);
                      return (
                        <div key={`${r.index}-${r.file || r.name}`} className="ki-ref-card" data-testid={`img-info-ref-${r.index}`}>
                          <RefThumb refPath={r.ref} sessionId={target.sessionId} alt={label} />
                          <div className="ki-ref-meta">
                            <div className="ki-ref-name">
                              <span>{label}</span>
                              <span
                                className={
                                  'ki-badge' +
                                  (kindMeta.tone === 'mascot'
                                    ? ' is-accent'
                                    : kindMeta.tone === 'extra'
                                      ? ' is-muted'
                                      : '')
                                }
                              >
                                {kindMeta.label}
                              </span>
                            </div>
                            {(r.form_key || r.form) && (
                              <span className="ki-ref-form" title={r.form || r.form_key}>
                                {r.form_key ? `[${r.form_key}] ` : ''}
                                {r.form || ''}
                              </span>
                            )}
                            {r.file && (
                              <span className="ki-ref-file" title={r.file}>
                                {r.file}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              {showCastSection && (
                <section className="ki-sec" data-testid="img-info-cast">
                  <div className="ki-sec-hd">
                    <span>{t('mediaInfo.cast', { count: cast.length })}</span>
                  </div>
                  <div className="ki-cast">
                    {cast.map((c, idx) => {
                      const detail = castDetailLines(c);
                      return (
                        <div key={`${c.name}-${idx}`} className="ki-cast-item">
                          <div className="ki-cast-hd">
                            <span>{c.name}</span>
                            {c.role && <span className="ki-muted">{c.role}</span>}
                            {c.mascot && <span className="ki-badge is-accent">{t('mediaInfo.castMascot')}</span>}
                            {c.form_key && <span className="ki-badge">{c.form_key}</span>}
                            {c.has_ref === false && <span className="ki-badge is-muted">{t('mediaInfo.castNoRef')}</span>}
                          </div>
                          {detail && <div className="ki-cast-desc">{detail}</div>}
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              {hasStyleOrScene && (
                <section className="ki-sec" data-testid="img-info-style">
                  {styleText && (
                    <div className="ki-style-row">
                      <span className="ki-style-lbl">{t('mediaInfo.style')}</span>
                      <span>{styleText}</span>
                    </div>
                  )}
                  {scene?.location && (
                    <div className="ki-style-row">
                      <span className="ki-style-lbl">{t('mediaInfo.location')}</span>
                      <span>{scene.location}</span>
                    </div>
                  )}
                  {scene?.panels && scene.panels.length > 0 && (
                    <div className="ki-style-row">
                      <span className="ki-style-lbl">{t('mediaInfo.panels')}</span>
                      <span>{scene.panels.join(' | ')}</span>
                    </div>
                  )}
                  {scene?.absent_names && scene.absent_names.length > 0 && (
                    <div className="ki-style-row">
                      <span className="ki-style-lbl">{t('mediaInfo.absent')}</span>
                      <span>{scene.absent_names.join(', ')}</span>
                    </div>
                  )}
                </section>
              )}

              <section className="ki-sec" data-testid="img-info-prompt-sec">
                <div className="ki-sec-hd">
                  <span>{t('mediaInfo.prompt')}</span>
                  <div className="ki-prompt-tools">
                    {promptTabs.length > 1 && (
                      <div className="ki-tabs" role="tablist">
                        {promptTabs.map((pt) => (
                          <button
                            key={pt.id}
                            type="button"
                            role="tab"
                            aria-selected={activeTab?.id === pt.id}
                            data-testid={`img-info-tab-${pt.id}`}
                            className={'ki-tab' + (activeTab?.id === pt.id ? ' is-on' : '')}
                            onClick={() => {
                              setTab(pt.id);
                              setCopied(false);
                            }}
                          >
                            {pt.label}
                          </button>
                        ))}
                      </div>
                    )}
                    {activeTab?.text && (
                      <button
                        type="button"
                        className="ki-copy-btn"
                        data-testid="img-info-copy"
                        data-copied={copied ? 'true' : undefined}
                        onClick={() => void handleCopy()}
                      >
                        <UiIcon name={copied ? 'check' : 'copy'} size={14} />
                        <span>{copied ? t('mediaInfo.copied') : t('mediaInfo.copy')}</span>
                      </button>
                    )}
                  </div>
                </div>
                <pre className="ki-pre" data-testid="img-info-prompt">
                  {activeTab?.text || '—'}
                </pre>
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
}
