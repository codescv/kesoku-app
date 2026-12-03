import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import { UiIcon, useLocale, useT } from '@kesoku/ui';
import { hapticTap } from '../../native/haptics';
import { equipmentLabel } from './format';
import { type ExerciseEntry } from './types';

export interface ExerciseReorderListProps {
  exercises: readonly ExerciseEntry[];
  onMove: (exerciseId: string, direction: -1 | 1) => void;
  onReorder: (fromIndex: number, toIndex: number) => void;
}

interface ActiveDrag {
  id: string;
  startIndex: number;
  currentIndex: number;
  startY: number;
  startMidY: number;
  offsetY: number;
  rowPitch: number;
  mids: number[];
  pointerId: number | undefined;
}

const NOMINAL_ROW_PITCH = 60;

/**
 * Dedicated reorder mode list supporting both pointer drag-and-drop (on grip handles with `touch-action: none`)
 * and explicit 1-tap Up/Down buttons for every exercise.
 */
export function ExerciseReorderList({ exercises, onMove, onReorder }: ExerciseReorderListProps) {
  const locale = useLocale();
  const tr = useT();

  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const dragRef = useRef<ActiveDrag | null>(null);
  const onReorderRef = useRef(onReorder);
  onReorderRef.current = onReorder;

  const [dragState, setDragState] = useState<ActiveDrag | null>(null);
  const isDraggingAny = dragState !== null;

  const matchesPointer = (pointerId: number | undefined, drag: ActiveDrag): boolean => {
    if (drag.pointerId === undefined || pointerId === undefined) return true;
    return pointerId === drag.pointerId;
  };

  const moveDrag = (clientY: number, pointerId: number | undefined) => {
    const drag = dragRef.current;
    if (!drag || !matchesPointer(pointerId, drag) || !Number.isFinite(clientY)) return;
    const dy = clientY - drag.startY;
    const dragMidY = drag.startMidY + dy;

    let targetIndex = 0;
    for (let i = 0; i < drag.mids.length; i++) {
      if (i === drag.startIndex) continue;
      if (drag.mids[i]! < dragMidY) targetIndex += 1;
    }
    targetIndex = Math.max(0, Math.min(drag.mids.length - 1, targetIndex));

    if (targetIndex !== drag.currentIndex) {
      void hapticTap();
    }
    const next: ActiveDrag = {
      ...drag,
      currentIndex: targetIndex,
      offsetY: dy,
    };
    dragRef.current = next;
    setDragState(next);
  };

  const finishDrag = (commit: boolean, pointerId: number | undefined) => {
    const drag = dragRef.current;
    if (!drag || !matchesPointer(pointerId, drag)) return;
    dragRef.current = null;
    setDragState(null);
    if (commit && drag.startIndex !== drag.currentIndex) {
      onReorderRef.current(drag.startIndex, drag.currentIndex);
    }
  };

  useEffect(() => {
    if (!isDraggingAny) return;

    const handleMove = (e: PointerEvent) => moveDrag(e.clientY, e.pointerId);
    const handleUp = (e: PointerEvent) => finishDrag(true, e.pointerId);
    const handleCancel = (e: PointerEvent) => finishDrag(false, e.pointerId);

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    window.addEventListener('pointercancel', handleCancel);
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', handleCancel);
    };
  }, [isDraggingAny]);

  const startDrag = (e: ReactPointerEvent<HTMLButtonElement>, startIndex: number, id: string) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      /* synthetic events without active pointer */
    }
    void hapticTap();

    const startY = Number.isFinite(e.clientY) ? e.clientY : 0;
    const rects = exercises.map((ex) => rowRefs.current.get(ex.id)?.getBoundingClientRect());
    const hasRealRects = rects.every((r) => r && r.height > 0);
    let mids: number[];
    let rowPitch = NOMINAL_ROW_PITCH;
    if (hasRealRects) {
      mids = rects.map((r) => r!.top + r!.height / 2);
      if (rects.length >= 2) {
        rowPitch = Math.max(40, rects[1]!.top - rects[0]!.top);
      } else {
        rowPitch = rects[0]!.height + 8;
      }
    } else {
      mids = exercises.map((_, i) => startY + (i - startIndex) * NOMINAL_ROW_PITCH);
    }

    const initial: ActiveDrag = {
      id,
      startIndex,
      currentIndex: startIndex,
      startY,
      startMidY: mids[startIndex] ?? startY,
      offsetY: 0,
      rowPitch,
      mids,
      pointerId: e.pointerId,
    };
    dragRef.current = initial;
    setDragState(initial);
  };

  return (
    <div className="k-wk-reorder-list" role="list" data-testid="workout-reorder-list">
      {exercises.map((ex, idx) => {
        const isDragged = dragState?.id === ex.id;
        let shiftY = 0;
        if (dragState && !isDragged) {
          if (dragState.startIndex < dragState.currentIndex && idx > dragState.startIndex && idx <= dragState.currentIndex) {
            shiftY = -dragState.rowPitch;
          } else if (dragState.startIndex > dragState.currentIndex && idx >= dragState.currentIndex && idx < dragState.startIndex) {
            shiftY = dragState.rowPitch;
          }
        }
        const style: CSSProperties | undefined = isDragged
          ? { transform: `translateY(${dragState.offsetY}px)` }
          : shiftY !== 0
            ? { transform: `translateY(${shiftY}px)` }
            : undefined;

        return (
          <div
            key={ex.id}
            ref={(el) => {
              if (el) rowRefs.current.set(ex.id, el);
              else rowRefs.current.delete(ex.id);
            }}
            role="listitem"
            className={'k-wk-reorder-row' + (isDragged ? ' is-dragging' : '')}
            style={style}
            data-testid={`reorder-row-${ex.id}`}
          >
            <button
              type="button"
              className="k-wk-reorder-handle"
              aria-label={tr('workout.dragReorderAria', { name: ex.name })}
              data-testid={`reorder-handle-${ex.id}`}
              onPointerDown={(e) => startDrag(e, idx, ex.id)}
              onPointerMove={(e) => moveDrag(e.clientY, e.pointerId)}
              onPointerUp={(e) => finishDrag(true, e.pointerId)}
              onPointerCancel={(e) => finishDrag(false, e.pointerId)}
            >
              <UiIcon name="grip" size={18} />
            </button>

            <div className="k-wk-reorder-main">
              <b className="k-wk-reorder-name">{ex.name}</b>
              <span className="k-wk-eq-tag">{equipmentLabel(ex.equipment, locale)}</span>
            </div>

            <div className="k-wk-move-btns">
              <button
                type="button"
                className="k-wk-move-btn"
                disabled={idx === 0}
                aria-label={tr('workout.moveUpAria', { name: ex.name })}
                data-testid={`reorder-up-${ex.id}`}
                onClick={() => {
                  void hapticTap();
                  onMove(ex.id, -1);
                }}
              >
                <UiIcon name="arrow-up" size={15} />
              </button>
              <button
                type="button"
                className="k-wk-move-btn"
                disabled={idx === exercises.length - 1}
                aria-label={tr('workout.moveDownAria', { name: ex.name })}
                data-testid={`reorder-down-${ex.id}`}
                onClick={() => {
                  void hapticTap();
                  onMove(ex.id, 1);
                }}
              >
                <UiIcon name="arrow-down" size={15} />
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
