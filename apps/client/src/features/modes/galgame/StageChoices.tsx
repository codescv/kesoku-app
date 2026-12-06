import { Fragment, type MouseEvent as RMouseEvent, type ReactNode } from 'react';
import type { ChoiceItem, Segment } from '@kesoku/protocol';
import { UiIcon, useT } from '@kesoku/ui';
import { actions, useStore, type ComposerPickItem } from '../../../lib/store';
import { nextPickFocusTick } from '../../../lib/pick';
import { renderInline } from '../../segments/Markdown';

export type QuestionSeg = Extract<Segment, { type: 'question' }>;

export interface ChoiceEntry {
  idx: number;
  value: string;
  label: string;
  subtitle: string;
  group: string;
}

type ComposerPick = NonNullable<ReturnType<typeof useStore.getState>['ui']['composerPick']>;

/** Plain choice rows of a question (rich `choice_items` matched by position, then by value). */
export function choiceEntries(seg: QuestionSeg): ChoiceEntry[] {
  const choiceItems = seg.choice_items ?? [];
  const itemByValue = new Map<string, ChoiceItem>();
  for (const it of choiceItems) {
    if (it?.value && !itemByValue.has(it.value)) itemByValue.set(it.value, it);
  }
  return (seg.choices ?? []).map((value, idx) => {
    const pos = choiceItems[idx];
    const item = pos?.value === value ? pos : itemByValue.get(value);
    return {
      idx,
      value,
      label: item?.name || value,
      subtitle: (item?.subtitle ?? '').trim(),
      group: (item?.group ?? '').trim(),
    };
  });
}

/** Indices of the rows the staged Composer pick refers to (key first, then the first unused row with that value). */
export function selectedIndices(entries: ChoiceEntry[], activePick: ComposerPick | null): number[] {
  const sel: number[] = [];
  if (!activePick) return sel;
  const used = new Set<number>();
  for (const it of activePick.items) {
    let idx = -1;
    if (it.key !== undefined) {
      const parsed = Number(it.key);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed < entries.length && entries[parsed]!.value === it.value && !used.has(parsed)) {
        idx = parsed;
      }
    }
    if (idx < 0) {
      idx = entries.findIndex((entry, i) => entry.value === it.value && !used.has(i));
    }
    if (idx >= 0) {
      used.add(idx);
      sel.push(idx);
    }
  }
  return sel;
}

/** The staged pick for this question in this session, if any. */
export function useActivePick(sessionId: string, qid: string | undefined): ComposerPick | null {
  const stagedPick = useStore((s) => s.ui.composerPick);
  return qid && stagedPick && stagedPick.sessionId === sessionId && stagedPick.questionMessageId === qid ? stagedPick : null;
}

export interface StageChoicesProps {
  seg: QuestionSeg;
  qid: string;
  sessionId: string;
  /** Exactly one plain choice rendered in the dock footer instead of the choices bar. */
  inline?: boolean;
  /** First item of the scrolling list (the question recap). */
  recap?: ReactNode;
}

/**
 * Choice list of the stage dock. Staging into `ui.composerPick` is the stage's original logic, moved verbatim:
 * single-select toggles one row, multi-select respects `max` and group exclusivity, and the Composer sends.
 */
export function StageChoices({ seg, qid, sessionId, inline, recap }: StageChoicesProps) {
  const t = useT();
  const activePick = useActivePick(sessionId, qid);
  const entries = choiceEntries(seg);
  const sel = selectedIndices(entries, activePick);
  const isMulti = !!seg.multi;
  const max = seg.max ?? (isMulti ? entries.length : 1);
  const stageIndices = (nextIndices: number[], e: RMouseEvent<HTMLButtonElement>) => {
    if (nextIndices.length === 0) {
      actions.setUi({ composerPick: null });
      return;
    }
    const sorted = [...nextIndices].sort((a, b) => a - b);
    const nextItems: ComposerPickItem[] = sorted.map((i) => ({
      value: entries[i]!.value,
      label: entries[i]!.label,
      ...(entries[i]!.subtitle ? { subtitle: entries[i]!.subtitle } : {}),
      key: String(i),
    }));
    const focusTick = nextPickFocusTick(e) ?? activePick?.focusTick;
    actions.setUi({
      composerPick: {
        sessionId,
        questionMessageId: qid,
        items: nextItems,
        multi: isMulti,
        ...(isMulti ? (seg.max && seg.max > 0 ? { max: seg.max } : {}) : { max: 1 }),
        ...(seg.prompt ? { prompt: seg.prompt } : {}),
        ...(focusTick !== undefined ? { focusTick } : {}),
      },
    });
  };

  return (
    <div
      className={['gg-choices', inline ? 'is-inline' : '', isMulti ? 'is-multi' : 'is-single'].filter(Boolean).join(' ')}
      role="group"
      aria-label={seg.prompt || t('galgame.choicesAria')}
    >
      {recap}
      {entries.map((entry, i) => {
        const on = sel.includes(entry.idx);
        const groupLabel = entry.group && entry.group !== entries[i - 1]?.group ? entry.group : '';
        return (
          <Fragment key={entry.idx}>
            {groupLabel && (
              <div className="gg-choice-group">{groupLabel}</div>
            )}
            <button
              type="button"
              className={'gg-choice' + (on ? ' is-on' : '')}
              aria-pressed={on}
              onClick={(e) => {
                if (!isMulti) {
                  stageIndices(on ? [] : [entry.idx], e);
                  return;
                }
                let next: number[];
                if (on) {
                  next = sel.filter((x) => x !== entry.idx);
                } else if (entry.group) {
                  const withoutGroup = sel.filter((x) => entries[x]?.group !== entry.group);
                  next = withoutGroup.length < max ? [...withoutGroup, entry.idx] : sel;
                } else {
                  next = sel.length < max ? [...sel, entry.idx] : sel;
                }
                if (next === sel) return;
                stageIndices(next, e);
              }}
            >
              <span className="gg-choice-text">
                <span className="gg-choice-label">{renderInline(entry.label, `gc-${entry.idx}`)}</span>
                {entry.subtitle && <span className="gg-choice-sub">{renderInline(entry.subtitle, `gcs-${entry.idx}`)}</span>}
              </span>
              <span className="gg-choice-ind" aria-hidden>
                {on ? <UiIcon name="check" size={14} /> : null}
              </span>
            </button>
          </Fragment>
        );
      })}
    </div>
  );
}
