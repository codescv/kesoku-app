import { useEffect, useMemo, useState } from 'react';
import { RubyText, UiIcon, parseRubyNotation, useT } from '@kesoku/ui';
import type { StreamPreview, TurnEvent } from '../../lib/types';
import { parseStreaming } from './streamParser';
import { Markdown, renderLinesWithBreaks } from '../segments/Markdown';
import { MathFormula } from '../segments/MathFormula';
import { CardSkeleton } from '../segments/SegmentRenderer';

/** Discord-style `● ● ●  Name Typing…` (or `Running <tool>…` while a tool runs). */
export function TypingIndicator({ name, toolTitle, className, hideName }: { name?: string; toolTitle?: string; className?: string; hideName?: boolean }) {
  const tr = useT();
  const status = toolTitle ? tr('stream.runningTool', { tool: toolTitle }) : tr('stream.typing');
  if (hideName) {
    return (
      <div className={'k-typing' + (className ? ` ${className}` : '')} data-testid="typing-indicator" role="status" aria-live="polite" aria-label={`${name || 'AI'} ${status}`}>
        <span className="k-typing-dots" aria-hidden>
          <span />
          <span />
          <span />
        </span>
        <span className="k-typing-label" aria-hidden>
          {status}
        </span>
      </div>
    );
  }
  return (
    <div className={'k-typing' + (className ? ` ${className}` : '')} data-testid="typing-indicator" role="status" aria-live="polite">
      <span className="k-typing-dots" aria-hidden>
        <span />
        <span />
        <span />
      </span>
      <span className="k-typing-label">
        <b>{name || 'AI'}</b> {status}
      </span>
    </div>
  );
}

/** Progressive preview: text as Markdown, open fences as skeletons (never raw YAML). */
export function StreamingPreview({ preview, name, toolTitle }: { preview: StreamPreview; name?: string; toolTitle?: string }) {
  const tr = useT();
  const blocks = useMemo(() => parseStreaming(preview.text), [preview.text]);
  if (!preview.text.trim() && !preview.interrupted) {
    return (
      <div className="k-preview is-typing">
        <TypingIndicator name={name} toolTitle={toolTitle} hideName />
      </div>
    );
  }
  return (
    <div className={'k-preview' + (preview.interrupted ? ' is-interrupted' : '')} aria-live="polite">
      {blocks.map((b, i) => {
        switch (b.kind) {
          case 'text':
            return <Markdown key={i} text={b.text} />;
          case 'code':
            if (b.lang === 'math' && b.closed && b.text.trim()) {
              const tex = b.text.trim();
              return <MathFormula key={i} tex={tex} raw={`$$\n${tex}\n$$`} display />;
            }
            return (
              <pre key={i} className="k-code">
                <code>{b.text}</code>
              </pre>
            );
          case 'bilingual': {
            const zhContent = b.zh ? renderLinesWithBreaks(b.zh) : '';
            const jaSource = b.ruby || b.ja || '';
            return (
              <div key={i} className="k-bi is-skeleton">
                {b.speaker && (
                  <div className="k-bi-head">
                    <span className="k-bi-speaker">{b.speaker}</span>
                  </div>
                )}
                {jaSource ? (
                  <div className="k-bi-ja">
                    <RubyText parts={parseRubyNotation(jaSource)} />
                  </div>
                ) : (
                  <CardSkeleton title={tr('stream.generatingJa')} />
                )}
                {zhContent && <div className="k-bi-zh is-open">{zhContent}</div>}
              </div>
            );
          }
          case 'card':
            return <CardSkeleton key={i} kind={b.cardKind} title={b.title} />;
          case 'ui':
            return null;
          case 'media':
            return (
              <div key={i} className="k-media k-media-pending">
                <UiIcon name="clock" size={15} />
                <span>{b.media === 'voice' ? tr('stream.generatingVoice') : tr('stream.generatingAttachment')}</span>
              </div>
            );
        }
      })}
      {!preview.interrupted && <span className="k-caret-blink" aria-hidden />}
      {preview.interrupted && <span className="k-pill k-pill-neutral k-pill-sm">{tr('stream.interrupted')}</span>}
    </div>
  );
}

function fmtSec(ms: number) {
  return `${(ms / 1000).toFixed(1)}s`;
}

function activeToolTitle(events: readonly TurnEvent[]): string | undefined {
  const done = new Set<string>();
  for (const e of events) {
    if (e.kind === 'tool_result') {
      const tcId = (e as { tool_call_message_id?: string }).tool_call_message_id;
      if (tcId) done.add(tcId);
      if (e.message_id) done.add(e.message_id);
    }
  }
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.kind !== 'tool_call') continue;
    if (e.status && e.status !== 'running') continue;
    if (e.message_id && done.has(e.message_id)) continue;
    return e.title;
  }
  return undefined;
}

/** `▸ Thinking & Tools · 1.1s` — collapsed by default; live timer + current tool while running. */
export function ThinkingPill({
  events,
  running,
  startedAt,
  durationMs,
  runningTool,
  thought,
}: {
  events: TurnEvent[];
  running: boolean;
  startedAt?: number;
  durationMs?: number;
  runningTool?: string;
  thought?: string;
}) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(t);
  }, [running, startedAt]);
  if (!events.length && !thought && !running) return null;
  const curNow = running ? Math.max(now, Date.now()) : now;
  const first = events[0]?.ts ?? startedAt ?? curNow;
  const totalMs = running
    ? Math.max(0, curNow - (startedAt ?? first))
    : durationMs !== undefined
      ? Math.max(0, durationMs)
      : events.reduce((a, e) => a + (e.elapsed_ms ?? 0), 0) || Math.max(0, (events[events.length - 1]?.ts ?? first) - first);
  const currentTool = running ? (runningTool || activeToolTitle(events)) : undefined;
  return (
    <div className={'k-think' + (open ? ' is-open' : '')}>
      <button type="button" className="k-think-pill" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span aria-hidden>{open ? '▾' : '▸'}</span>{' '}
        <span className="k-think-label-full">{tr('stream.thinkingAndTools')}</span>
        <span className="k-think-label-short" aria-hidden="true">
          {tr('stream.thinkingShort')}
        </span>{' '}
        · {fmtSec(totalMs)}
        {currentTool && <span className="k-think-tool"> · {currentTool}</span>}
      </button>
      {open && (
        <ol className="k-think-timeline">
          {thought && (
            <li className="is-thought">
              <b className="k-think-item-title">
                <UiIcon name="brain" size={13} />
                <span>{tr('stream.thoughtTitle')}</span>
              </b>
              <span>{thought}</span>
            </li>
          )}
          {events.map((e, i) => (
            <li key={i} className={`is-${e.kind}`}>
              <b className="k-think-item-title">
                <UiIcon
                  name={
                    e.kind === 'thought'
                      ? 'brain'
                      : e.kind === 'tool_call'
                        ? 'wrench'
                        : e.kind === 'tool_result'
                          ? 'check'
                          : 'info'
                  }
                  size={13}
                />
                <span>{e.title}</span>
              </b>
              {e.elapsed_ms !== undefined && <span className="k-think-ms">{fmtSec(e.elapsed_ms)}</span>}
              {e.body && <span className="k-think-body">{e.body}</span>}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
