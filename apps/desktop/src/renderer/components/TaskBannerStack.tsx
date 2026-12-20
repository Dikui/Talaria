import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { getWorkbenchMessages, type WorkbenchLocale } from "../lib/i18n.js";

export type TaskBannerKind = "snapshot" | "backtest" | "bar-replay" | "pick" | "wakeup";

/** Strict task banner display priority from highest to lowest. */
export const TASK_BANNER_PRIORITY: readonly TaskBannerKind[] = [
  "snapshot",
  "backtest",
  "bar-replay",
  "pick",
  "wakeup",
];

const PRIORITY_INDEX: Readonly<Record<TaskBannerKind, number>> = {
  snapshot: 0,
  backtest: 1,
  "bar-replay": 2,
  pick: 3,
  wakeup: 4,
};

export interface TaskBannerItem {
  readonly kind: TaskBannerKind;
  readonly badge: string;
  readonly summary: string;
  readonly render: () => ReactNode;
}

export interface TaskBannerStackProps {
  readonly locale: WorkbenchLocale;
  readonly items: readonly TaskBannerItem[];
  readonly onActiveKindChange?: (kind: TaskBannerKind | null) => void;
}

/**
 * Single 32px task banner slot above the chart canvas.
 * Shows only one task at a time following TASK_BANNER_PRIORITY and folds remaining tasks into a switcher popover.
 */
export function TaskBannerStack({ locale, items, onActiveKindChange }: TaskBannerStackProps) {
  const sorted = useMemo(
    () => [...items].sort((a, b) => PRIORITY_INDEX[a.kind] - PRIORITY_INDEX[b.kind]),
    [items],
  );
  const highestKind = sorted[0]?.kind ?? null;
  const [overrideKind, setOverrideKind] = useState<TaskBannerKind | null>(null);
  const [switcherOpen, setSwitcherOpen] = useState<boolean>(false);
  const prevHighestKindRef = useRef<TaskBannerKind | null>(highestKind);
  const overflowRef = useRef<HTMLDivElement | null>(null);
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (prevHighestKindRef.current !== highestKind) {
      prevHighestKindRef.current = highestKind;
      setOverrideKind(null);
      setSwitcherOpen(false);
    }
  }, [highestKind]);

  useEffect(() => {
    if (overrideKind && !sorted.some((item) => item.kind === overrideKind)) {
      setOverrideKind(null);
    }
    if (sorted.length < 2) {
      setSwitcherOpen(false);
    }
  }, [overrideKind, sorted]);

  const prevHighestChanged = prevHighestKindRef.current !== highestKind;
  const effectiveOverride =
    !prevHighestChanged && overrideKind && sorted.some((item) => item.kind === overrideKind)
      ? overrideKind
      : null;
  const highest = sorted[0] ?? null;
  const displayed =
    (effectiveOverride && sorted.find((item) => item.kind === effectiveOverride)) ||
    highest ||
    null;
  const displayedKind = displayed?.kind ?? null;
  const isOverridden = Boolean(displayed && highest && displayed.kind !== highest.kind);

  useEffect(() => {
    onActiveKindChange?.(displayedKind);
  }, [displayedKind, onActiveKindChange]);

  const closeSwitcher = useCallback((restoreFocus: boolean) => {
    setSwitcherOpen(false);
    if (restoreFocus) {
      moreBtnRef.current?.focus();
    }
  }, []);

  useEffect(() => {
    if (!switcherOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      closeSwitcher(true);
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && overflowRef.current?.contains(target)) {
        return;
      }
      setSwitcherOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [switcherOpen, closeSwitcher]);

  if (!displayed || !highest) {
    return null;
  }

  const messages = getWorkbenchMessages(locale).taskBanners;
  const otherCount = sorted.length - 1;

  return (
    <div
      className={`task-banner-slot${otherCount > 0 ? " has-overflow" : ""}`}
      data-testid="task-banner-slot"
      data-active-task={displayed.kind}
      data-task-count={sorted.length}
      data-viewing-override={isOverridden ? "true" : undefined}
    >
      {displayed.render()}
      {otherCount > 0 && (
        <div className="task-banner-overflow" ref={overflowRef}>
          <button
            ref={moreBtnRef}
            type="button"
            className={`task-banner-more-btn${isOverridden ? " is-override" : ""}`}
            data-testid="task-banner-more-btn"
            aria-haspopup="menu"
            aria-expanded={switcherOpen}
            onClick={() => setSwitcherOpen((prev) => !prev)}
          >
            {messages.moreCount(otherCount)}
          </button>
          {switcherOpen && (
            <div
              className="task-banner-switcher"
              data-testid="task-banner-switcher"
              role="menu"
              aria-label={messages.switcherAria}
            >
              {isOverridden && (
                <button
                  type="button"
                  role="menuitem"
                  className="task-banner-return-top"
                  data-testid="task-banner-return-top-btn"
                  onClick={() => {
                    setOverrideKind(null);
                    closeSwitcher(true);
                  }}
                >
                  {messages.returnToTop(highest.badge)}
                </button>
              )}
              {sorted.map((item) => {
                const isCurrent = item.kind === displayed.kind;
                return (
                  <button
                    key={item.kind}
                    type="button"
                    role="menuitem"
                    className={`task-banner-switcher-item${isCurrent ? " is-current" : ""}`}
                    data-testid={`task-banner-switch-${item.kind}`}
                    onClick={() => {
                      setOverrideKind(item.kind === highest.kind ? null : item.kind);
                      closeSwitcher(true);
                    }}
                  >
                    <span className={`task-banner-badge is-${item.kind}`}>{item.badge}</span>
                    <span className="task-banner-switcher-summary">{item.summary}</span>
                    {isCurrent && (
                      <span className="task-banner-switcher-current">{messages.viewingLabel}</span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
