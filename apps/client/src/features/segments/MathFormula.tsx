import { memo, useLayoutEffect, useRef, useState } from 'react';
import katex from 'katex';

/**
 * Safe KaTeX rendering options:
 * - `trust: false` blocks `\href`, `\url`, `\includegraphics`, `\htmlId`, `\htmlClass`, `\htmlStyle`, `\htmlData`.
 * - `maxExpand` / `maxSize` bound macro expansion and box dimensions against DoS payloads.
 * - `throwOnError: false` renders syntax errors inline instead of throwing.
 */
const KATEX_BASE_OPTIONS = {
  throwOnError: false,
  strict: 'ignore' as const,
  trust: false,
  maxSize: 10,
  maxExpand: 1000,
  errorColor: '#cc0000',
};

export interface MathFormulaProps {
  /** Raw LaTeX expression without outer delimiters (`$`, `$$`, `\(`, `\[`). */
  tex: string;
  /** Original delimited source (e.g. `$x^2$` or `$$\n...\n$$`) for copy/quote and fallback. */
  raw: string;
  /** Display-mode equation (`$$...$$`, `\[...\]`, ```` ```math ````). */
  display?: boolean;
  /**
   * When true, always use `<span>` as the wrapper (valid inside `<p>`, `<li>`, `<td>`, `<blockquote>`)
   * even when `display` is true (CSS renders `.k-math-block` as `display: block`).
   */
  inlineContainer?: boolean;
}

/**
 * Renders a LaTeX math formula via `katex.render()` (pure DOM node construction — never `innerHTML`
 * or `dangerouslySetInnerHTML`). Preserves the original TeX source on `data-math-src` for clean
 * selection copy/quote.
 */
export const MathFormula = memo(function MathFormula({ tex, raw, display = false, inlineContainer = false }: MathFormulaProps) {
  const hostRef = useRef<HTMLSpanElement | null>(null);
  const renderKey = `${display ? '1' : '0'}:${tex}`;
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const failed = failedKey === renderKey;

  useLayoutEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    try {
      // Fresh `macros` object per render prevents `\gdef` from leaking across formulas.
      katex.render(tex, el, {
        ...KATEX_BASE_OPTIONS,
        displayMode: display,
        macros: {},
      });
      setFailedKey((prev) => (prev === renderKey ? null : prev));
    } catch {
      el.replaceChildren();
      setFailedKey(renderKey);
    }
    return () => {
      el.replaceChildren();
    };
  }, [tex, display, renderKey]);

  if (failed) {
    if (display && !inlineContainer) {
      return (
        <pre className="k-code k-math-fallback" data-math-src={raw}>
          <code>{raw}</code>
        </pre>
      );
    }
    return (
      <code className={display ? 'k-math-fallback k-math-block' : 'k-math-fallback'} data-math-src={raw}>
        {raw}
      </code>
    );
  }

  const cls = display ? 'k-math k-math-block' : 'k-math k-math-inline';
  if (display && !inlineContainer) {
    return (
      <div className={cls} data-math-src={raw}>
        <span ref={hostRef} className="k-math-inner" />
      </div>
    );
  }
  return (
    <span className={cls} data-math-src={raw}>
      <span ref={hostRef} className="k-math-inner" />
    </span>
  );
});
