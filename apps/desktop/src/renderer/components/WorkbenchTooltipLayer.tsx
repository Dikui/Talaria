import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

export type TooltipPlacement = "top" | "bottom" | "left" | "right";

export interface RectLike {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

export interface SizeLike {
  readonly width: number;
  readonly height: number;
}

export interface TooltipPosition {
  readonly left: number;
  readonly top: number;
  readonly placement: TooltipPlacement;
}

export const TOOLTIP_SHOW_DELAY_MS = 180;
export const TOOLTIP_WARM_WINDOW_MS = 300;

export function computeTooltipPosition(
  anchor: RectLike,
  tooltip: SizeLike,
  preferred: TooltipPlacement,
  viewport: SizeLike,
  gap = 8,
  margin = 8,
): TooltipPosition {
  let placement: TooltipPlacement = preferred;
  let left = 0;
  let top = 0;

  const computeFor = (p: TooltipPlacement): { left: number; top: number } => {
    switch (p) {
      case "right":
        return {
          left: anchor.right + gap,
          top: anchor.top + (anchor.height - tooltip.height) / 2,
        };
      case "left":
        return {
          left: anchor.left - tooltip.width - gap,
          top: anchor.top + (anchor.height - tooltip.height) / 2,
        };
      case "bottom":
        return {
          left: anchor.left + (anchor.width - tooltip.width) / 2,
          top: anchor.bottom + gap,
        };
      case "top":
        return {
          left: anchor.left + (anchor.width - tooltip.width) / 2,
          top: anchor.top - tooltip.height - gap,
        };
    }
  };

  ({ left, top } = computeFor(placement));

  if (placement === "top" && top < margin) {
    const spaceTop = anchor.top - margin - gap;
    const spaceBottom = viewport.height - margin - (anchor.bottom + gap);
    if (spaceBottom > spaceTop) {
      placement = "bottom";
      ({ left, top } = computeFor(placement));
    }
  } else if (placement === "bottom" && top + tooltip.height > viewport.height - margin) {
    const spaceBottom = viewport.height - margin - (anchor.bottom + gap);
    const spaceTop = anchor.top - margin - gap;
    if (spaceTop > spaceBottom) {
      placement = "top";
      ({ left, top } = computeFor(placement));
    }
  } else if (placement === "left" && left < margin) {
    const spaceLeft = anchor.left - margin - gap;
    const spaceRight = viewport.width - margin - (anchor.right + gap);
    if (spaceRight > spaceLeft) {
      placement = "right";
      ({ left, top } = computeFor(placement));
    }
  } else if (placement === "right" && left + tooltip.width > viewport.width - margin) {
    const spaceRight = viewport.width - margin - (anchor.right + gap);
    const spaceLeft = anchor.left - margin - gap;
    if (spaceLeft > spaceRight) {
      placement = "left";
      ({ left, top } = computeFor(placement));
    }
  }

  const maxLeft = Math.max(margin, viewport.width - tooltip.width - margin);
  const maxTop = Math.max(margin, viewport.height - tooltip.height - margin);
  const clampedLeft = Math.min(maxLeft, Math.max(margin, left));
  const clampedTop = Math.min(maxTop, Math.max(margin, top));

  return {
    left: Math.round(clampedLeft),
    top: Math.round(clampedTop),
    placement,
  };
}

function parsePlacement(value: string | null): TooltipPlacement {
  if (value === "top" || value === "bottom" || value === "left" || value === "right") {
    return value;
  }
  return "top";
}

function hasDisabledTooltipChild(element: Element): boolean {
  const children = element.children;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i]!;
    if (child.hasAttribute("disabled") && child.hasAttribute("data-tooltip")) {
      return true;
    }
  }
  return false;
}

function resolveTooltipTarget(
  eventTarget: EventTarget | null,
  clientX?: number,
  clientY?: number,
): HTMLElement | null {
  if (!(eventTarget instanceof Element)) {
    return null;
  }

  const direct = eventTarget.closest<HTMLElement>("[data-tooltip]");
  if (direct) {
    return (direct.getAttribute("data-tooltip") ?? "").trim().length > 0 ? direct : null;
  }

  if (
    clientX !== undefined &&
    clientY !== undefined &&
    typeof document.elementsFromPoint === "function" &&
    hasDisabledTooltipChild(eventTarget)
  ) {
    const hit = document.elementsFromPoint(clientX, clientY)[0];
    const candidate = hit?.closest<HTMLElement>("[data-tooltip]") ?? null;
    if (candidate && (candidate.getAttribute("data-tooltip") ?? "").trim().length > 0) {
      return candidate;
    }
  }

  return null;
}

interface ActiveTooltip {
  readonly el: HTMLElement;
  readonly text: string;
  readonly placement: TooltipPlacement;
}

export function WorkbenchTooltipLayer() {
  const [active, setActive] = useState<ActiveTooltip | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const hoveredElRef = useRef<HTMLElement | null>(null);
  const visibleElRef = useRef<HTMLElement | null>(null);
  const showTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastHiddenAtRef = useRef<number>(0);

  const clearTimer = useCallback(() => {
    if (showTimerRef.current !== null) {
      clearTimeout(showTimerRef.current);
      showTimerRef.current = null;
    }
  }, []);

  const hide = useCallback(() => {
    clearTimer();
    hoveredElRef.current = null;
    if (visibleElRef.current !== null) {
      lastHiddenAtRef.current = Date.now();
      visibleElRef.current = null;
      setActive(null);
    }
  }, [clearTimer]);

  const showNow = useCallback(
    (el: HTMLElement) => {
      if (!el.isConnected) {
        hide();
        return;
      }
      const text = (el.getAttribute("data-tooltip") ?? "").trim();
      if (!text) {
        hide();
        return;
      }
      const placement = parsePlacement(el.getAttribute("data-tooltip-placement"));
      visibleElRef.current = el;
      setActive({ el, text, placement });
    },
    [hide],
  );

  const scheduleShow = useCallback(
    (el: HTMLElement, immediate = false) => {
      if (hoveredElRef.current === el && visibleElRef.current === el) {
        return;
      }
      if (hoveredElRef.current === el && showTimerRef.current !== null) {
        return;
      }
      clearTimer();
      hoveredElRef.current = el;

      const isWarm =
        immediate ||
        visibleElRef.current !== null ||
        Date.now() - lastHiddenAtRef.current <= TOOLTIP_WARM_WINDOW_MS;

      if (isWarm) {
        showNow(el);
      } else {
        showTimerRef.current = setTimeout(() => {
          showTimerRef.current = null;
          if (hoveredElRef.current === el) {
            showNow(el);
          }
        }, TOOLTIP_SHOW_DELAY_MS);
      }
    },
    [clearTimer, showNow],
  );

  useEffect(() => {
    const handleMouseOver = (event: MouseEvent) => {
      const next = resolveTooltipTarget(event.target, event.clientX, event.clientY);
      if (next) {
        scheduleShow(next);
      } else {
        hide();
      }
    };

    const handleMouseMove = (event: MouseEvent) => {
      if (
        hoveredElRef.current &&
        event.target instanceof Element &&
        hoveredElRef.current.contains(event.target)
      ) {
        return;
      }
      const next = resolveTooltipTarget(event.target, event.clientX, event.clientY);
      if (next) {
        scheduleShow(next);
      } else if (hoveredElRef.current) {
        hide();
      }
    };

    const handleMouseLeaveDoc = () => {
      hide();
    };

    const handlePointerDown = () => {
      hide();
    };

    const handleScroll = () => {
      hide();
    };

    const handleWindowBlur = () => {
      hide();
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        hide();
      }
    };

    const handleFocusIn = (event: FocusEvent) => {
      if (!(event.target instanceof Element)) {
        return;
      }
      const el = event.target.closest<HTMLElement>("[data-tooltip]");
      if (!el || (el.getAttribute("data-tooltip") ?? "").trim().length === 0) {
        return;
      }
      let focusVisible = false;
      try {
        focusVisible = el.matches(":focus-visible");
      } catch {
        focusVisible = false;
      }
      if (focusVisible) {
        scheduleShow(el, true);
      }
    };

    const handleFocusOut = (event: FocusEvent) => {
      if (
        hoveredElRef.current &&
        event.target instanceof Element &&
        (hoveredElRef.current === event.target || hoveredElRef.current.contains(event.target))
      ) {
        hide();
      }
    };

    document.addEventListener("mouseover", handleMouseOver);
    document.addEventListener("mousemove", handleMouseMove);
    document.documentElement.addEventListener("mouseleave", handleMouseLeaveDoc);
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("mousedown", handlePointerDown, true);
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("blur", handleWindowBlur);
    window.addEventListener("keydown", handleKeyDown);
    document.addEventListener("focusin", handleFocusIn);
    document.addEventListener("focusout", handleFocusOut);

    return () => {
      clearTimer();
      document.removeEventListener("mouseover", handleMouseOver);
      document.removeEventListener("mousemove", handleMouseMove);
      document.documentElement.removeEventListener("mouseleave", handleMouseLeaveDoc);
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("mousedown", handlePointerDown, true);
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("blur", handleWindowBlur);
      window.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("focusin", handleFocusIn);
      document.removeEventListener("focusout", handleFocusOut);
    };
  }, [clearTimer, hide, scheduleShow]);

  useEffect(() => {
    if (!active) {
      return;
    }
    const targetEl = active.el;
    const observer = new MutationObserver(() => {
      const nextText = (targetEl.getAttribute("data-tooltip") ?? "").trim();
      if (!nextText) {
        hide();
        return;
      }
      const nextPlacement = parsePlacement(targetEl.getAttribute("data-tooltip-placement"));
      setActive((prev) => {
        if (!prev || prev.el !== targetEl) {
          return prev;
        }
        if (prev.text === nextText && prev.placement === nextPlacement) {
          return prev;
        }
        return { el: targetEl, text: nextText, placement: nextPlacement };
      });
    });

    observer.observe(targetEl, {
      attributes: true,
      attributeFilter: ["data-tooltip", "data-tooltip-placement"],
    });
    return () => {
      observer.disconnect();
    };
  }, [active, hide]);

  useLayoutEffect(() => {
    if (!active || !tooltipRef.current) {
      return;
    }
    if (!active.el.isConnected) {
      hide();
      return;
    }

    const tipEl = tooltipRef.current;
    const anchorRect = active.el.getBoundingClientRect();
    const tipRect = tipEl.getBoundingClientRect();
    const viewport: SizeLike = {
      width: window.innerWidth > 0 ? window.innerWidth : 1280,
      height: window.innerHeight > 0 ? window.innerHeight : 800,
    };

    const pos = computeTooltipPosition(
      anchorRect,
      { width: tipRect.width, height: tipRect.height },
      active.placement,
      viewport,
    );

    tipEl.style.left = `${pos.left}px`;
    tipEl.style.top = `${pos.top}px`;
    tipEl.style.visibility = "visible";
    tipEl.dataset.placement = pos.placement;
  }, [active, hide]);

  if (!active) {
    return null;
  }

  return (
    <div
      ref={tooltipRef}
      className="workbench-tooltip"
      role="tooltip"
      data-testid="workbench-tooltip"
      data-placement={active.placement}
      style={{ visibility: "hidden" }}
    >
      {active.text}
    </div>
  );
}
