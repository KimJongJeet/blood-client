"use client";

import { useCallback, useEffect, useRef, useState } from "react";

type Orientation = "vertical" | "horizontal";

/**
 * Zero-gutter interactive split-pane drag handle overlaid onto Blood's 1px white/10 hairline seam.
 * Uses Pointer Capture + rAF batching so fast drags across Canvas/SVG never lose tracking or select text.
 */
export function SplitHandle({
  orientation,
  label,
  valueNow,
  valueMin,
  valueMax,
  onDragStart,
  onDrag,
  onDragEnd,
  onStep,
  onReset,
  className = "",
}: {
  orientation: Orientation;
  label: string;
  valueNow?: number;
  valueMin?: number;
  valueMax?: number;
  onDragStart?: () => void;
  onDrag: (deltaPx: number) => void;
  onDragEnd?: () => void;
  onStep?: (deltaPx: number) => void;
  onReset?: () => void;
  className?: string;
}) {
  const [dragging, setDragging] = useState(false);
  const startCoordRef = useRef(0);
  const latestDeltaRef = useRef(0);
  const rafRef = useRef<number | null>(null);
  const activePointerRef = useRef<number | null>(null);
  const callbacksRef = useRef({ onDragStart, onDrag, onDragEnd, onStep, onReset });
  callbacksRef.current = { onDragStart, onDrag, onDragEnd, onStep, onReset };

  const flush = useCallback(() => {
    rafRef.current = null;
    callbacksRef.current.onDrag(latestDeltaRef.current);
  }, []);

  const endDrag = useCallback((el?: HTMLElement | null) => {
    if (activePointerRef.current === null) return;
    if (el && el.hasPointerCapture(activePointerRef.current)) {
      try {
        el.releasePointerCapture(activePointerRef.current);
      } catch {
        // Ignore if already released.
      }
    }
    activePointerRef.current = null;
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
      callbacksRef.current.onDrag(latestDeltaRef.current);
    }
    setDragging(false);
    document.body.style.userSelect = "";
    document.body.style.cursor = "";
    callbacksRef.current.onDragEnd?.();
  }, []);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      if (activePointerRef.current !== null) {
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
      }
    };
  }, []);

  const isVertical = orientation === "vertical";

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation={orientation}
      aria-label={label}
      aria-valuenow={valueNow}
      aria-valuemin={valueMin}
      aria-valuemax={valueMax}
      title={`${label} (double-click to reset)`}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        activePointerRef.current = event.pointerId;
        startCoordRef.current = isVertical ? event.clientX : event.clientY;
        latestDeltaRef.current = 0;
        event.currentTarget.setPointerCapture(event.pointerId);
        setDragging(true);
        document.body.style.userSelect = "none";
        document.body.style.cursor = isVertical ? "col-resize" : "row-resize";
        callbacksRef.current.onDragStart?.();
      }}
      onPointerMove={(event) => {
        if (activePointerRef.current !== event.pointerId) return;
        latestDeltaRef.current = (isVertical ? event.clientX : event.clientY) - startCoordRef.current;
        if (rafRef.current === null) {
          rafRef.current = requestAnimationFrame(flush);
        }
      }}
      onPointerUp={(event) => {
        if (activePointerRef.current !== event.pointerId) return;
        latestDeltaRef.current = (isVertical ? event.clientX : event.clientY) - startCoordRef.current;
        endDrag(event.currentTarget);
      }}
      onPointerCancel={(event) => {
        if (activePointerRef.current !== event.pointerId) return;
        endDrag(event.currentTarget);
      }}
      onDoubleClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        callbacksRef.current.onReset?.();
      }}
      onKeyDown={(event) => {
        const step = event.shiftKey ? 48 : 16;
        if (isVertical && event.key === "ArrowLeft") {
          event.preventDefault();
          callbacksRef.current.onStep?.(-step);
        } else if (isVertical && event.key === "ArrowRight") {
          event.preventDefault();
          callbacksRef.current.onStep?.(step);
        } else if (!isVertical && event.key === "ArrowUp") {
          event.preventDefault();
          callbacksRef.current.onStep?.(-step);
        } else if (!isVertical && event.key === "ArrowDown") {
          event.preventDefault();
          callbacksRef.current.onStep?.(step);
        } else if (event.key === "Home") {
          event.preventDefault();
          callbacksRef.current.onReset?.();
        }
      }}
      className={`group/sash touch-none select-none outline-none focus-visible:z-40 ${
        isVertical
          ? "absolute inset-y-0 -left-[5px] z-30 w-[10px] cursor-col-resize items-center justify-center"
          : "absolute inset-x-0 -top-[5px] z-30 h-[10px] cursor-row-resize items-center justify-center"
      } ${className}`}
    >
      {/* Razor-sharp crimson seam highlight on hover, focus, or active drag */}
      <span
        aria-hidden
        className={`pointer-events-none block transition-colors duration-100 ${
          isVertical ? "h-full w-[2px]" : "h-[2px] w-full"
        } ${
          dragging
            ? "bg-blood"
            : "bg-transparent group-hover/sash:bg-blood/75 group-focus-visible/sash:bg-blood/85"
        }`}
      />
      {/* Subtle centered grip bar visible only on hover/active */}
      <span
        aria-hidden
        className={`pointer-events-none absolute rounded-full transition-opacity duration-100 ${
          isVertical ? "h-7 w-[2px]" : "h-[2px] w-7"
        } ${
          dragging
            ? "bg-bone/85 opacity-100"
            : "bg-bone/60 opacity-0 group-hover/sash:opacity-100 group-focus-visible/sash:opacity-100"
        }`}
      />
    </div>
  );
}
