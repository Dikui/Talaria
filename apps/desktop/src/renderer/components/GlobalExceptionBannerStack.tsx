import { X } from "lucide-react";
import type { SystemTradingMode } from "@talaria/types";
import type { DesktopDaemonStatus } from "../../shared/bridge.js";
import { getWorkbenchMessages, type WorkbenchLocale } from "../lib/i18n.js";

export interface GlobalExceptionBannerStackProps {
  readonly locale: WorkbenchLocale;
  readonly systemMode: SystemTradingMode;
  readonly daemonStatus: DesktopDaemonStatus;
  readonly errorBanner: string | null;
  readonly canRecoverDaemon?: boolean;
  readonly onUnlockRequest: () => void;
  readonly onRecoverDaemon?: () => Promise<void> | void;
  readonly onRetryError: () => Promise<void> | void;
  readonly onDismissError: () => void;
}

/**
 * Full-width exception stack mounted directly under the App topbar.
 * Order is strictly locked stop (red, non-dismissible) > daemon state (amber) > gateway error (amber, dismissible).
 */
export function GlobalExceptionBannerStack({
  locale,
  systemMode,
  daemonStatus,
  errorBanner,
  canRecoverDaemon = false,
  onUnlockRequest,
  onRecoverDaemon,
  onRetryError,
  onDismissError,
}: GlobalExceptionBannerStackProps) {
  const isLocked = systemMode === "LATCHED_STOP";
  const isDaemonDown = daemonStatus.state !== "running";
  const hasError = Boolean(errorBanner);

  if (!isLocked && !isDaemonDown && !hasError) {
    return null;
  }

  const messages = getWorkbenchMessages(locale);

  return (
    <div className="global-exception-stack" data-testid="global-exception-stack">
      {isLocked && (
        <div
          className="global-exception-banner is-locked latching-stop-banner"
          role="alert"
          data-testid="latching-stop-banner"
        >
          <div className="global-exception-copy latching-stop-copy">
            <strong>{messages.latchedStopTitle}</strong>
            <span className="global-exception-detail">{messages.latchedStopBody}</span>
          </div>
          <div className="global-exception-actions">
            <button
              type="button"
              className="btn-unlock-stop"
              data-testid="unlock-stop-btn"
              onClick={onUnlockRequest}
            >
              {messages.unlockSystem}
            </button>
          </div>
        </div>
      )}

      {isDaemonDown && (
        <div
          className={`global-exception-banner is-daemon daemon-status-banner is-${daemonStatus.state}`}
          role="alert"
          data-testid="daemon-status-banner"
          data-daemon-state={daemonStatus.state}
        >
          <div className="global-exception-copy daemon-status-banner-copy">
            <strong>{messages.daemonStateLabels[daemonStatus.state]}</strong>
            <span className="global-exception-detail">
              {messages.daemonStatusBannerHint(daemonStatus.state)}
            </span>
          </div>
          {daemonStatus.state === "stopped" && canRecoverDaemon && onRecoverDaemon && (
            <div className="global-exception-actions">
              <button
                type="button"
                className="btn-secondary btn-xs global-exception-action-btn"
                data-testid="daemon-banner-recover-btn"
                onClick={() => void onRecoverDaemon()}
              >
                {messages.recoverDaemonBtn}
              </button>
            </div>
          )}
        </div>
      )}

      {errorBanner && (
        <div
          className="global-exception-banner is-error error-banner"
          role="status"
          data-testid="gateway-error-banner"
        >
          <div className="global-exception-copy">
            <strong>{messages.gatewayErrorPrefix}</strong>
            <span className="global-exception-detail">{errorBanner}</span>
          </div>
          <div className="global-exception-actions">
            <button
              type="button"
              className="btn-secondary btn-xs global-exception-action-btn"
              data-testid="gateway-error-retry-btn"
              onClick={() => void onRetryError()}
            >
              {messages.retry}
            </button>
            <button
              type="button"
              className="global-exception-dismiss-btn"
              data-testid="gateway-error-dismiss-btn"
              aria-label={messages.dismissErrorAria}
              title={messages.dismissErrorAria}
              onClick={onDismissError}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
