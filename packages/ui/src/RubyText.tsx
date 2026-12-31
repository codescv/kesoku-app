import { Fragment, type CSSProperties, type ReactNode } from 'react';
import type { RubyPart } from './ruby';

export interface RubyTextProps {
  parts: RubyPart[];
  className?: string;
  style?: CSSProperties;
  /** When set, every part becomes a tappable word (inline lexical breakdown). */
  onPartClick?: (part: RubyPart, index: number) => void;
  activeIndex?: number | null;
}

const WORD_CHAR_RE = /[\u3040-\u309f\u30a0-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3005-\u3007A-Za-z0-9]/;

/** Plain run → text with `\n` rendered as `<br />` (multi-line bilingual quotes). */
function withBreaks(text: string, key: string | number): ReactNode {
  if (!text.includes('\n')) return text;
  const out: ReactNode[] = [];
  text.split('\n').forEach((line, j) => {
    if (j) out.push(<br key={`${key}-br${j}`} />);
    if (line) out.push(line);
  });
  return out;
}

function renderPartInner(p: RubyPart, key: string | number): ReactNode {
  if (Array.isArray(p.parts) && p.parts.length > 0) {
    return p.parts.map((sub, j) =>
      sub.rt ? (
        <ruby key={j}>
          {sub.base}
          <rt>{sub.rt}</rt>
        </ruby>
      ) : (
        <Fragment key={j}>{withBreaks(sub.base, `${key}-${j}`)}</Fragment>
      ),
    );
  }
  return p.rt ? (
    <ruby>
      {p.base}
      <rt>{p.rt}</rt>
    </ruby>
  ) : (
    withBreaks(p.base, key)
  );
}

/** Renders parts as real <ruby>/<rt> React elements (JSX-escaped; never raw HTML injection). */
export function RubyText({ parts, className, style, onPartClick, activeIndex }: RubyTextProps) {
  return (
    <span lang="ja" className={['k-ruby', className].filter(Boolean).join(' ')} style={style}>
      {parts.map((p, i) => {
        const inner = renderPartInner(p, i);
        const hasParts = Array.isArray(p.parts) && p.parts.length > 0;
        const hasRuby = hasParts ? p.parts!.some((sub) => !!sub.rt) : Boolean(p.rt);
        const isClickable =
          p.clickable !== undefined ? p.clickable : Boolean(hasRuby || WORD_CHAR_RE.test(p.base));
        if (!onPartClick || !isClickable) return <Fragment key={i}>{inner}</Fragment>;
        return (
          <span
            key={i}
            role="button"
            tabIndex={0}
            className={
              'k-word' +
              (p.phrase ? ' k-word-phrase' : '') +
              (hasRuby ? ' has-ruby' : '') +
              (activeIndex === i ? ' is-active' : '')
            }
            onClick={(e) => {
              e.stopPropagation();
              onPartClick(p, i);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onPartClick(p, i);
              }
            }}
          >
            {inner}
          </span>
        );
      })}
    </span>
  );
}
