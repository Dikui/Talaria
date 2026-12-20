import { useCallback, useEffect, useRef, useState } from "react";
import type { SetWebhookConfigInput, WebhookState } from "@talaria/types";
import type { TalariaGatewayClient } from "../lib/gateway-client.js";
import { getWorkbenchMessages, type WorkbenchLocale } from "../lib/i18n.js";

export interface WebhookConfigSectionProps {
  readonly locale: WorkbenchLocale;
  readonly gatewayClient: TalariaGatewayClient;
  readonly webhookState?: WebhookState | null;
  readonly onWebhookStateChange?: (state: WebhookState) => void;
  readonly onSaveWebhookConfig?: (input: SetWebhookConfigInput) => Promise<WebhookState>;
  readonly compact?: boolean;
}

function formatDeliveryTs(ts: number, locale: WorkbenchLocale): string {
  try {
    return new Date(ts).toLocaleTimeString(locale === "zh-CN" ? "zh-CN" : "en-US", {
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return new Date(ts).toISOString();
  }
}

export function WebhookConfigSection({
  locale,
  gatewayClient,
  webhookState: webhookStateProp,
  onWebhookStateChange,
  onSaveWebhookConfig,
  compact = false,
}: WebhookConfigSectionProps) {
  const t = getWorkbenchMessages(locale).wakeup;
  const [localState, setLocalState] = useState<WebhookState | null>(webhookStateProp ?? null);
  const [enabled, setEnabled] = useState<boolean>(webhookStateProp?.config.enabled ?? false);
  const [targetUrl, setTargetUrl] = useState<string>(webhookStateProp?.config.targetUrl ?? "");
  const [saving, setSaving] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const effectiveState = webhookStateProp ?? localState;
  const lastSyncedPropConfigRef = useRef<{ enabled: boolean; targetUrl: string } | null>(null);

  useEffect(() => {
    if (!webhookStateProp) return;
    setLocalState(webhookStateProp);
    const prev = lastSyncedPropConfigRef.current;
    const nextEnabled = webhookStateProp.config.enabled;
    const nextUrl = webhookStateProp.config.targetUrl;
    if (!prev || prev.enabled !== nextEnabled || prev.targetUrl !== nextUrl) {
      lastSyncedPropConfigRef.current = { enabled: nextEnabled, targetUrl: nextUrl };
      setEnabled(nextEnabled);
      setTargetUrl(nextUrl);
    }
  }, [webhookStateProp]);

  const loadWebhookState = useCallback(async () => {
    if (!gatewayClient.getWebhookState) return;
    try {
      const res = await gatewayClient.getWebhookState(10);
      setLocalState(res);
      setEnabled(res.config.enabled);
      setTargetUrl(res.config.targetUrl);
      onWebhookStateChange?.(res);
    } catch {
      // Ignore if endpoint is unavailable in test mocks
    }
  }, [gatewayClient, onWebhookStateChange]);

  useEffect(() => {
    if (webhookStateProp === undefined) {
      void loadWebhookState();
    }
  }, [loadWebhookState, webhookStateProp]);

  const handleSave = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (saving) return;
    const trimmedUrl = targetUrl.trim();
    if (enabled && !trimmedUrl) {
      setError(
        locale === "zh-CN"
          ? "启用 Webhook 时必须填写有效的 http/https URL。"
          : "A valid http/https URL is required when Webhook is enabled.",
      );
      return;
    }

    setSaving(true);
    setError(null);
    setSavedNotice(null);
    try {
      const payload: SetWebhookConfigInput = {
        enabled,
        targetUrl: trimmedUrl,
      };
      const updated = onSaveWebhookConfig
        ? await onSaveWebhookConfig(payload)
        : gatewayClient.setWebhookConfig
          ? await gatewayClient.setWebhookConfig(payload)
          : null;
      if (!updated) {
        throw new Error(getWorkbenchMessages(locale).apiUnavailableError("Webhook configuration"));
      }
      setLocalState(updated);
      setEnabled(updated.config.enabled);
      setTargetUrl(updated.config.targetUrl);
      onWebhookStateChange?.(updated);
      setSavedNotice(t.webhookSavedNotice);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const deliveries = effectiveState?.deliveries ?? [];
  const canConfigure = Boolean(onSaveWebhookConfig || gatewayClient.setWebhookConfig);

  return (
    <form
      className={`webhook-config-section${compact ? " is-compact" : ""}`}
      data-testid="webhook-config-section"
      onSubmit={(e) => void handleSave(e)}
    >
      <div className="webhook-config-head">
        <strong className="webhook-config-title">{t.webhookTitle}</strong>
        <span
          className={`webhook-badge ${enabled ? "is-on" : "is-off"}`}
          data-testid="webhook-config-badge"
        >
          {enabled ? t.webhookOn : t.webhookOff}
        </span>
      </div>

      <label className="webhook-toggle-row">
        <input
          type="checkbox"
          data-testid="webhook-enabled-toggle"
          checked={enabled}
          disabled={!canConfigure || saving}
          onChange={(e) => {
            setEnabled(e.target.checked);
            setSavedNotice(null);
            setError(null);
          }}
        />
        <span>{t.webhookEnabledLabel}</span>
      </label>

      <div className="webhook-url-row">
        <label className="webhook-url-label" htmlFor={compact ? "wakeup-webhook-url-compact" : "wakeup-webhook-url-modal"}>
          {t.webhookUrlLabel}
        </label>
        <div className="webhook-url-controls">
          <input
            id={compact ? "wakeup-webhook-url-compact" : "wakeup-webhook-url-modal"}
            type="url"
            className="webhook-url-input"
            data-testid="webhook-url-input"
            value={targetUrl}
            disabled={!canConfigure || saving}
            placeholder={t.webhookUrlPlaceholder}
            onChange={(e) => {
              setTargetUrl(e.target.value);
              setSavedNotice(null);
              setError(null);
            }}
          />
          <button
            type="submit"
            className="btn-primary btn-xs"
            data-testid="webhook-save-btn"
            disabled={!canConfigure || saving}
          >
            {saving ? t.webhookSavingBtn : t.webhookSaveBtn}
          </button>
        </div>
      </div>

      {error && (
        <div className="webhook-error" role="alert" data-testid="webhook-error">
          {error}
        </div>
      )}
      {savedNotice && (
        <div className="webhook-saved-notice" role="status" data-testid="webhook-saved-notice">
          {savedNotice}
        </div>
      )}

      <div className="webhook-deliveries-block">
        <span className="webhook-deliveries-heading">{t.webhookDeliveriesTitle}</span>
        {deliveries.length === 0 ? (
          <span className="webhook-deliveries-empty" data-testid="webhook-deliveries-empty">
            {t.webhookNoDeliveries}
          </span>
        ) : (
          <div className="webhook-deliveries-list" data-testid="webhook-deliveries-list">
            {deliveries.slice(0, 5).map((item) => (
              <div
                key={item.deliveryId}
                className={`webhook-delivery-row is-${item.status.toLowerCase()}`}
              >
                <span className="webhook-delivery-status">
                  {getWorkbenchMessages(locale).webhookDeliveryStatuses[item.status] ?? item.status}
                </span>
                <span className="webhook-delivery-url">{item.targetUrl}</span>
                <span className="webhook-delivery-meta">
                  {item.statusCode ? `HTTP ${item.statusCode}` : item.error ?? ""} ·{" "}
                  {formatDeliveryTs(item.attemptedTs, locale)}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </form>
  );
}
