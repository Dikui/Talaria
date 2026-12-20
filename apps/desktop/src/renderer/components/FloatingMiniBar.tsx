import { Bell, Minimize2 } from "lucide-react";
import { getWorkbenchMessages, type WorkbenchLocale } from "../lib/i18n.js";

export type FloatingMiniBarMode = "fullscreen" | "narrow";

export interface FloatingMiniBarProps {
  readonly locale: WorkbenchLocale;
  readonly mode: FloatingMiniBarMode;
  readonly headerModeLabel: string;
  readonly headerModeToneClass: string;
  readonly effectiveStopState: "idle" | "pending" | "unconfirmed" | "locked";
  readonly stopBtnLabel: string;
  readonly stopBtnTooltip: string;
  readonly onStopClick: () => void;
  readonly wakeupDisabled: boolean;
  readonly wakeupActive: boolean;
  readonly onWakeupClick: () => void;
  readonly alertsUnreadCount: number;
  readonly onAlertsClick: () => void;
  readonly onExitFullscreen?: () => void;
}

/**
 * App-layer floating control bar that stays reachable independent of Vela's chrome.
 * - Fullscreen mode: mode dot, emergency stop (shared state machine), wakeup, unread alerts, exit fullscreen.
 * - Narrow (<640px) non-fullscreen mode: wakeup and unread alerts only (never duplicates the header stop button).
 */
export function FloatingMiniBar({
  locale,
  mode,
  headerModeLabel,
  headerModeToneClass,
  effectiveStopState,
  stopBtnLabel,
  stopBtnTooltip,
  onStopClick,
  wakeupDisabled,
  wakeupActive,
  onWakeupClick,
  alertsUnreadCount,
  onAlertsClick,
  onExitFullscreen,
}: FloatingMiniBarProps) {
  const messages = getWorkbenchMessages(locale);
  const t = messages.floatingMiniBar;
  const isFullscreen = mode === "fullscreen";
  const stopDisabled = effectiveStopState === "pending" || effectiveStopState === "locked";

  return (
    <div
      className={`floating-mini-bar is-${mode}`}
      data-testid="floating-mini-bar"
      data-mode={mode}
      role="toolbar"
      aria-label={t.ariaLabel}
    >
      {isFullscreen && (
        <>
          <span
            className={`floating-mini-mode ${headerModeToneClass}`}
            data-testid="floating-mini-mode"
            data-stop-state={effectiveStopState}
            title={headerModeLabel}
            aria-label={headerModeLabel}
          >
            <span className="header-mode-dot" aria-hidden="true" />
          </span>
          <button
            type="button"
            className={`btn-xs header-stop-btn floating-mini-stop-btn ${
              effectiveStopState === "locked"
                ? "is-locked"
                : effectiveStopState === "pending"
                  ? "is-pending"
                  : effectiveStopState === "unconfirmed"
                    ? "is-unconfirmed"
                    : ""
            }`}
            data-testid="floating-mini-stop-btn"
            data-stop-state={effectiveStopState}
            disabled={stopDisabled}
            aria-busy={effectiveStopState === "pending"}
            title={stopBtnTooltip}
            onClick={() => {
              if (stopDisabled) return;
              onStopClick();
            }}
          >
            {stopBtnLabel}
          </button>
        </>
      )}

      <button
        type="button"
        className={`btn-secondary btn-xs floating-mini-btn floating-mini-wakeup-btn${
          wakeupActive ? " has-active-wakeup" : ""
        }`}
        data-testid="floating-mini-wakeup-btn"
        disabled={wakeupDisabled}
        title={wakeupDisabled ? t.wakeupDisabledTooltip : t.wakeupAria}
        aria-label={t.wakeupAria}
        onClick={() => {
          if (wakeupDisabled) return;
          onWakeupClick();
        }}
      >
        <span className="wakeup-sparkle-glyph" aria-hidden="true">✦</span>
        <span>{t.wakeupBtn}</span>
        {wakeupActive && <span className="wakeup-trigger-dot" aria-hidden="true" />}
      </button>

      <button
        type="button"
        className={`btn-secondary btn-xs floating-mini-btn floating-mini-alerts-btn${
          alertsUnreadCount > 0 ? " has-unread" : ""
        }`}
        data-testid="floating-mini-alerts-btn"
        title={t.alertsAria(alertsUnreadCount)}
        aria-label={t.alertsAria(alertsUnreadCount)}
        onClick={onAlertsClick}
      >
        <Bell size={12} aria-hidden="true" />
        {alertsUnreadCount > 0 && (
          <span
            className="floating-mini-alerts-badge mono-small"
            data-testid="floating-mini-alerts-count"
          >
            {alertsUnreadCount > 99 ? "99+" : alertsUnreadCount}
          </span>
        )}
      </button>

      {isFullscreen && onExitFullscreen && (
        <button
          type="button"
          className="btn-secondary btn-xs floating-mini-btn floating-mini-exit-btn"
          data-testid="floating-mini-exit-fullscreen-btn"
          title={t.exitFullscreenAria}
          aria-label={t.exitFullscreenAria}
          onClick={onExitFullscreen}
        >
          <Minimize2 size={12} aria-hidden="true" />
          <span>{t.exitFullscreenBtn}</span>
        </button>
      )}
    </div>
  );
}
