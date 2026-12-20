import { useCallback, useEffect, useState } from "react";
import {
  DEFAULT_DESKTOP_NOTIFICATION_CONFIG,
  DESKTOP_DOMAIN_MODES,
  NOTIFICATION_DOMAINS,
  WEBHOOK_RECEIVER_FORMATS,
  type DesktopDomainMode,
  type DesktopNotificationConfig,
  type NotificationDomain,
  type NotificationHealthMinSeverity,
  type NotificationRoutingState,
  type UpsertNotificationReceiverInput,
  type WebhookNotificationReceiver,
  type WebhookReceiverFormat,
} from "@talaria/types";
import type { DesktopNotificationResult } from "../../shared/bridge.js";
import type { TalariaGatewayClient } from "../lib/gateway-client.js";
import { getWorkbenchMessages, type WorkbenchLocale } from "../lib/i18n.js";

export interface NotificationSettingsModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly gatewayClient: TalariaGatewayClient;
  readonly locale: WorkbenchLocale;
  readonly theme?: "dark" | "light";
  readonly onSendTestDesktopNotification?: (
    domain: NotificationDomain,
  ) => Promise<DesktopNotificationResult>;
}

interface ReceiverFormState {
  readonly editingReceiverId: string | null;
  readonly name: string;
  readonly format: WebhookReceiverFormat;
  readonly targetUrl: string;
  readonly chatId: string;
  readonly enabled: boolean;
  readonly domains: readonly NotificationDomain[];
  readonly minHealthSeverity: NotificationHealthMinSeverity;
  readonly notifyOnResolved: boolean;
}

function emptyReceiverForm(): ReceiverFormState {
  return {
    editingReceiverId: null,
    name: "",
    format: "generic",
    targetUrl: "",
    chatId: "",
    enabled: true,
    domains: ["trading_alerts"],
    minHealthSeverity: "error",
    notifyOnResolved: false,
  };
}

function formatDeliveryTime(ts: number, locale: WorkbenchLocale): string {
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

export function NotificationSettingsModal({
  open,
  onClose,
  gatewayClient,
  locale,
  theme = "dark",
  onSendTestDesktopNotification,
}: NotificationSettingsModalProps) {
  const t = getWorkbenchMessages(locale).notificationsUi;
  const [state, setState] = useState<NotificationRoutingState>({
    desktop: DEFAULT_DESKTOP_NOTIFICATION_CONFIG,
    receivers: [],
    deliveries: [],
  });
  const [loading, setLoading] = useState(false);
  const [savingDesktop, setSavingDesktop] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [domainTestStatus, setDomainTestStatus] = useState<
    Partial<
      Record<
        NotificationDomain,
        {
          readonly state: "sending" | "sent" | "error";
          readonly detail?: string;
          readonly forcedWhileDisabled?: boolean;
        }
      >
    >
  >({});

  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<ReceiverFormState>(() => emptyReceiverForm());
  const [formError, setFormError] = useState<string | null>(null);
  const [savingReceiver, setSavingReceiver] = useState(false);
  const [testingReceiverId, setTestingReceiverId] = useState<string | null>(null);
  const [receiverFeedback, setReceiverFeedback] = useState<{
    readonly ok: boolean;
    readonly text: string;
  } | null>(null);

  const loadConfig = useCallback(async () => {
    if (!gatewayClient.getNotificationConfig) return;
    setLoading(true);
    setError(null);
    try {
      const next = await gatewayClient.getNotificationConfig(10);
      setState(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [gatewayClient]);

  useEffect(() => {
    if (!open) return;
    void loadConfig();
  }, [loadConfig, open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose, open]);

  if (!open) {
    return null;
  }

  const updateDesktop = async (patch: {
    readonly enabled?: boolean;
    readonly distinctSounds?: boolean;
    readonly minHealthSeverity?: NotificationHealthMinSeverity;
    readonly domains?: Partial<DesktopNotificationConfig["domains"]>;
  }) => {
    if (!gatewayClient.updateDesktopNotificationConfig || savingDesktop) return;
    setSavingDesktop(true);
    setError(null);
    try {
      const next = await gatewayClient.updateDesktopNotificationConfig(patch);
      setState(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingDesktop(false);
    }
  };

  const handleDomainTest = async (domain: NotificationDomain) => {
    const sendFn =
      onSendTestDesktopNotification ??
      (typeof window !== "undefined" ? window.talariaBridge?.sendTestNotification : undefined);
    if (!sendFn) {
      setDomainTestStatus((prev) => ({
        ...prev,
        [domain]: {
          state: "error",
          detail: getWorkbenchMessages(locale).bridgeUnavailableError,
        },
      }));
      return;
    }
    setDomainTestStatus((prev) => ({ ...prev, [domain]: { state: "sending" } }));
    try {
      const res = await sendFn(domain);
      if (res.ok) {
        const forcedWhileDisabled =
          res.forcedWhileDisabled ??
          (!state.desktop.enabled || state.desktop.domains[domain] === "off");
        setDomainTestStatus((prev) => ({
          ...prev,
          [domain]: { state: "sent", forcedWhileDisabled },
        }));
      } else {
        setDomainTestStatus((prev) => ({
          ...prev,
          [domain]: { state: "error", ...(res.error ? { detail: res.error } : {}) },
        }));
      }
    } catch (err) {
      setDomainTestStatus((prev) => ({
        ...prev,
        [domain]: { state: "error", detail: err instanceof Error ? err.message : String(err) },
      }));
    }
  };

  const openCreateForm = () => {
    setForm(emptyReceiverForm());
    setFormError(null);
    setFormOpen(true);
  };

  const openEditForm = (receiver: WebhookNotificationReceiver) => {
    setForm({
      editingReceiverId: receiver.receiverId,
      name: receiver.name,
      format: receiver.format ?? "generic",
      targetUrl: receiver.targetUrl,
      chatId: receiver.chatId ?? "",
      enabled: receiver.enabled,
      domains: [...receiver.domains],
      minHealthSeverity: receiver.minHealthSeverity,
      notifyOnResolved: Boolean(receiver.notifyOnResolved),
    });
    setFormError(null);
    setFormOpen(true);
  };

  const toggleFormDomain = (domain: NotificationDomain) => {
    setForm((prev) => {
      const exists = prev.domains.includes(domain);
      const nextDomains = exists
        ? prev.domains.filter((d) => d !== domain)
        : [...prev.domains, domain];
      return { ...prev, domains: nextDomains };
    });
  };

  const handleSaveReceiver = async (event: React.FormEvent) => {
    event.preventDefault();
    if (savingReceiver) return;
    const trimmedName = form.name.trim();
    const trimmedUrl = form.targetUrl.trim();
    if (!trimmedName) {
      setFormError(t.receiverValidationName);
      return;
    }
    let parsedUrl: URL | null = null;
    try {
      const candidate = new URL(trimmedUrl);
      if ((candidate.protocol === "http:" || candidate.protocol === "https:") && candidate.hostname) {
        parsedUrl = candidate;
      }
    } catch {
      parsedUrl = null;
    }
    if (!parsedUrl) {
      setFormError(t.receiverValidationUrl);
      return;
    }
    const trimmedChatId = form.chatId.trim();
    if (form.format === "telegram" && !trimmedChatId && !parsedUrl.searchParams.get("chat_id")?.trim()) {
      setFormError(t.receiverValidationTelegramChatId);
      return;
    }
    if (form.domains.length === 0) {
      setFormError(t.receiverValidationDomains);
      return;
    }

    const payload: UpsertNotificationReceiverInput = {
      name: trimmedName,
      enabled: form.enabled,
      format: form.format,
      targetUrl: trimmedUrl,
      ...(form.format === "telegram" && trimmedChatId ? { chatId: trimmedChatId } : {}),
      domains: [...form.domains],
      minHealthSeverity: form.minHealthSeverity,
      notifyOnResolved: form.domains.includes("system_health") ? form.notifyOnResolved : false,
    };

    setSavingReceiver(true);
    setFormError(null);
    setReceiverFeedback(null);
    try {
      let next: NotificationRoutingState | undefined;
      if (form.editingReceiverId && gatewayClient.updateNotificationReceiver) {
        next = await gatewayClient.updateNotificationReceiver(form.editingReceiverId, payload);
      } else if (gatewayClient.createNotificationReceiver) {
        next = await gatewayClient.createNotificationReceiver(payload);
      }
      if (next) {
        setState(next);
      }
      setFormOpen(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingReceiver(false);
    }
  };

  const handleToggleReceiverEnabled = async (receiver: WebhookNotificationReceiver) => {
    if (!gatewayClient.updateNotificationReceiver) return;
    setError(null);
    try {
      const next = await gatewayClient.updateNotificationReceiver(receiver.receiverId, {
        name: receiver.name,
        enabled: !receiver.enabled,
        format: receiver.format ?? "generic",
        targetUrl: receiver.targetUrl,
        ...(receiver.chatId ? { chatId: receiver.chatId } : {}),
        domains: [...receiver.domains],
        minHealthSeverity: receiver.minHealthSeverity,
        notifyOnResolved: Boolean(receiver.notifyOnResolved),
        timeoutMs: receiver.timeoutMs,
      });
      setState(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteReceiver = async (receiverId: string) => {
    if (!gatewayClient.deleteNotificationReceiver) return;
    setError(null);
    setReceiverFeedback(null);
    try {
      const next = await gatewayClient.deleteNotificationReceiver(receiverId);
      setState(next);
      if (form.editingReceiverId === receiverId) {
        setFormOpen(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleTestReceiver = async (receiver: WebhookNotificationReceiver) => {
    if (!gatewayClient.testNotificationReceiver || testingReceiverId) return;
    const domain = receiver.domains[0] ?? "system_health";
    setTestingReceiverId(receiver.receiverId);
    setReceiverFeedback(null);
    try {
      const res = await gatewayClient.testNotificationReceiver(receiver.receiverId, { domain });
      setState(res.state);
      if (res.delivery.status === "DELIVERED") {
        setReceiverFeedback({
          ok: true,
          text: t.receiverTestSuccess(t.domainLabels[domain], res.delivery.statusCode),
        });
      } else {
        setReceiverFeedback({
          ok: false,
          text: t.receiverTestFailed(res.delivery.error),
        });
      }
    } catch (err) {
      setReceiverFeedback({
        ok: false,
        text: t.receiverTestFailed(err instanceof Error ? err.message : String(err)),
      });
    } finally {
      setTestingReceiverId(null);
    }
  };

  const testAvailable = Boolean(
    onSendTestDesktopNotification ||
      (typeof window !== "undefined" && window.talariaBridge?.sendTestNotification),
  );

  return (
    <div
      className={`picker-backdrop theme-${theme}`}
      data-testid="notification-settings-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className={`picker-dialog notifications-modal theme-${theme}`}
        role="dialog"
        aria-modal="true"
        aria-label={t.modalTitle}
        data-testid="notification-settings-modal"
      >
        <div className="picker-dialog-header">
          <h3>{t.modalTitle}</h3>
          <button
            type="button"
            className="btn-secondary btn-xs"
            data-testid="notification-settings-close"
            onClick={onClose}
          >
            {t.closeBtn}
          </button>
        </div>

        <div className="notifications-modal-body">
          {error && (
            <div className="notifications-banner is-error" role="alert">
              {error}
            </div>
          )}

          <section className="notifications-section" data-testid="notifications-desktop-section">
            <div className="notifications-section-head">
              <h4>{t.desktopSectionTitle}</h4>
              {loading && <span className="notifications-muted">...</span>}
            </div>

            <div className="notifications-controls-row">
              <label className="notifications-checkbox-label">
                <input
                  type="checkbox"
                  data-testid="desktop-notifications-master-toggle"
                  checked={state.desktop.enabled}
                  disabled={savingDesktop}
                  onChange={(e) => void updateDesktop({ enabled: e.target.checked })}
                />
                <span>{t.desktopEnabledLabel}</span>
              </label>
              <label className="notifications-checkbox-label">
                <input
                  type="checkbox"
                  data-testid="desktop-notifications-distinct-sounds"
                  checked={state.desktop.distinctSounds}
                  disabled={savingDesktop}
                  onChange={(e) => void updateDesktop({ distinctSounds: e.target.checked })}
                />
                <span>{t.desktopDistinctSoundsLabel}</span>
              </label>
              <label className="notifications-select-label">
                <span>{t.minHealthSeverityLabel}</span>
                <select
                  data-testid="desktop-notifications-min-severity"
                  value={state.desktop.minHealthSeverity}
                  disabled={savingDesktop}
                  onChange={(e) =>
                    void updateDesktop({
                      minHealthSeverity: e.target.value as NotificationHealthMinSeverity,
                    })
                  }
                >
                  {(["warn", "error", "critical"] as const).map((sev) => (
                    <option key={sev} value={sev}>
                      {t.healthSeverityOptions[sev]}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="notif-domain-grid">
              {NOTIFICATION_DOMAINS.map((domain) => {
                const currentMode = state.desktop.domains[domain];
                const testState = domainTestStatus[domain];
                return (
                  <div
                    key={domain}
                    className="notif-domain-card"
                    data-testid={`desktop-domain-row-${domain}`}
                  >
                    <div className="notif-domain-info">
                      <div className="notif-domain-title-line">
                        <strong>{t.domainLabels[domain]}</strong>
                        {state.desktop.distinctSounds && (
                          <span className="notif-sound-chip mono-small">
                            ♪ {t.domainSounds[domain]}
                          </span>
                        )}
                      </div>
                      <p className="notif-domain-desc">{t.domainDescriptions[domain]}</p>
                      {testState?.state === "sent" && testState.forcedWhileDisabled && (
                        <p
                          className="notif-domain-feedback is-info"
                          data-testid={`desktop-domain-${domain}-forced-hint`}
                        >
                          {t.testDomainForcedHint}
                        </p>
                      )}
                      {testState?.state === "error" && (
                        <p className="notif-domain-feedback is-error">
                          {t.testDomainFailed(testState.detail)}
                        </p>
                      )}
                    </div>
                    <div className="notif-domain-actions">
                      <div className="notif-tristate" role="group" aria-label={t.domainLabels[domain]}>
                        {DESKTOP_DOMAIN_MODES.map((mode: DesktopDomainMode) => (
                          <button
                            key={mode}
                            type="button"
                            className={`notif-tristate-btn${currentMode === mode ? " is-active" : ""}`}
                            data-testid={`desktop-domain-${domain}-${mode}`}
                            disabled={savingDesktop}
                            onClick={() =>
                              void updateDesktop({ domains: { [domain]: mode } })
                            }
                          >
                            {t.modeLabels[mode]}
                          </button>
                        ))}
                      </div>
                      {testAvailable && (
                        <button
                          type="button"
                          className="btn-secondary btn-xs"
                          data-testid={`desktop-domain-${domain}-test`}
                          disabled={testState?.state === "sending"}
                          onClick={() => void handleDomainTest(domain)}
                        >
                          {testState?.state === "sending"
                            ? t.testDomainSending
                            : testState?.state === "sent"
                              ? t.testDomainSent
                              : t.testDomainBtn}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          <section className="notifications-section" data-testid="notifications-receivers-section">
            <div className="notifications-section-head">
              <h4>{t.receiversSectionTitle}</h4>
              <button
                type="button"
                className="btn-primary btn-xs"
                data-testid="notification-add-receiver-btn"
                onClick={openCreateForm}
              >
                + {t.addReceiverBtn}
              </button>
            </div>

            <p className="notifications-separation-note">{t.separationNote}</p>

            {receiverFeedback && (
              <div
                className={`notifications-banner ${receiverFeedback.ok ? "is-ok" : "is-error"}`}
                data-testid="notification-receiver-feedback"
              >
                {receiverFeedback.text}
              </div>
            )}

            {formOpen && (
              <form
                className="notif-receiver-form"
                data-testid="notification-receiver-form"
                onSubmit={(e) => void handleSaveReceiver(e)}
              >
                <div className="notif-form-grid">
                  <label className="notif-form-field">
                    <span>{t.receiverNameLabel}</span>
                    <input
                      type="text"
                      data-testid="receiver-form-name"
                      value={form.name}
                      placeholder={t.receiverNamePlaceholder}
                      onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))}
                    />
                  </label>
                  <label className="notif-form-field">
                    <span>{t.receiverFormatLabel}</span>
                    <select
                      data-testid="receiver-form-format"
                      value={form.format}
                      onChange={(e) =>
                        setForm((p) => ({
                          ...p,
                          format: e.target.value as WebhookReceiverFormat,
                        }))
                      }
                    >
                      {WEBHOOK_RECEIVER_FORMATS.map((fmt) => (
                        <option key={fmt} value={fmt}>
                          {t.receiverFormatLabels[fmt]}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="notif-form-field notif-form-field-wide">
                    <span>{t.receiverUrlLabel}</span>
                    <input
                      type="url"
                      data-testid="receiver-form-url"
                      value={form.targetUrl}
                      placeholder={t.receiverFormatPlaceholders[form.format] ?? t.receiverUrlPlaceholder}
                      onChange={(e) => setForm((p) => ({ ...p, targetUrl: e.target.value }))}
                    />
                  </label>
                  {form.format === "telegram" && (
                    <label className="notif-form-field notif-form-field-wide">
                      <span>{t.receiverChatIdLabel}</span>
                      <input
                        type="text"
                        data-testid="receiver-form-chat-id"
                        value={form.chatId}
                        placeholder={t.receiverChatIdPlaceholder}
                        onChange={(e) => setForm((p) => ({ ...p, chatId: e.target.value }))}
                      />
                    </label>
                  )}
                </div>

                <div className="notif-form-domains">
                  <span className="notif-form-sublabel">{t.receiverDomainsLabel}</span>
                  <div className="notif-domain-checks">
                    {NOTIFICATION_DOMAINS.map((domain) => (
                      <label key={domain} className="notifications-checkbox-label">
                        <input
                          type="checkbox"
                          data-testid={`receiver-domain-${domain}`}
                          checked={form.domains.includes(domain)}
                          onChange={() => toggleFormDomain(domain)}
                        />
                        <span>{t.domainLabels[domain]}</span>
                      </label>
                    ))}
                  </div>
                </div>

                <div className="notifications-controls-row">
                  <label className="notifications-checkbox-label">
                    <input
                      type="checkbox"
                      data-testid="receiver-form-enabled"
                      checked={form.enabled}
                      onChange={(e) => setForm((p) => ({ ...p, enabled: e.target.checked }))}
                    />
                    <span>{t.receiverEnabledLabel}</span>
                  </label>
                  {form.domains.includes("system_health") && (
                    <>
                      <label className="notifications-select-label">
                        <span>{t.minHealthSeverityLabel}</span>
                        <select
                          data-testid="receiver-form-min-severity"
                          value={form.minHealthSeverity}
                          onChange={(e) =>
                            setForm((p) => ({
                              ...p,
                              minHealthSeverity: e.target.value as NotificationHealthMinSeverity,
                            }))
                          }
                        >
                          {(["warn", "error", "critical"] as const).map((sev) => (
                            <option key={sev} value={sev}>
                              {t.healthSeverityOptions[sev]}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="notifications-checkbox-label">
                        <input
                          type="checkbox"
                          data-testid="receiver-form-notify-resolved"
                          checked={form.notifyOnResolved}
                          onChange={(e) =>
                            setForm((p) => ({ ...p, notifyOnResolved: e.target.checked }))
                          }
                        />
                        <span>{t.receiverNotifyOnResolvedLabel}</span>
                      </label>
                    </>
                  )}
                </div>

                {formError && (
                  <div className="notifications-banner is-error" role="alert">
                    {formError}
                  </div>
                )}

                <div className="notif-form-actions">
                  <button
                    type="submit"
                    className="btn-primary btn-xs"
                    data-testid="receiver-form-save"
                    disabled={savingReceiver}
                  >
                    {savingReceiver ? t.savingReceiverBtn : t.saveReceiverBtn}
                  </button>
                  <button
                    type="button"
                    className="btn-secondary btn-xs"
                    data-testid="receiver-form-cancel"
                    onClick={() => setFormOpen(false)}
                  >
                    {t.cancelBtn}
                  </button>
                </div>
              </form>
            )}

            {state.receivers.length === 0 ? (
              <div className="notifications-empty" data-testid="notification-receivers-empty">
                {t.receiverEmpty}
              </div>
            ) : (
              <div className="notif-receiver-list" data-testid="notification-receivers-list">
                {state.receivers.map((receiver) => (
                  <div
                    key={receiver.receiverId}
                    className="notif-receiver-card"
                    data-testid={`notification-receiver-card-${receiver.receiverId}`}
                  >
                    <div className="notif-receiver-main">
                      <div className="notif-receiver-head">
                        <strong>{receiver.name}</strong>
                        <button
                          type="button"
                          className={`webhook-badge ${receiver.enabled ? "is-on" : "is-off"}`}
                          data-testid={`receiver-toggle-${receiver.receiverId}`}
                          onClick={() => void handleToggleReceiverEnabled(receiver)}
                        >
                          {receiver.enabled ? t.enabledBadge : t.disabledBadge}
                        </button>
                      </div>
                      <div className="notif-receiver-url mono-small">{receiver.targetUrl}</div>
                      <div className="notif-receiver-badges">
                        <span className="notif-domain-pill is-format">
                          {t.receiverFormatLabels[receiver.format ?? "generic"]}
                        </span>
                        {receiver.domains.map((domain) => (
                          <span key={domain} className="notif-domain-pill">
                            {t.domainLabels[domain]}
                          </span>
                        ))}
                        {receiver.domains.includes("system_health") && (
                          <span className="notif-domain-pill is-severity">
                            {t.healthSeverityOptions[receiver.minHealthSeverity]}
                          </span>
                        )}
                        {receiver.domains.includes("system_health") && receiver.notifyOnResolved && (
                          <span className="notif-domain-pill is-resolved">
                            {t.receiverNotifyOnResolvedBadge}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="notif-receiver-actions">
                      <button
                        type="button"
                        className="btn-secondary btn-xs"
                        data-testid={`receiver-test-${receiver.receiverId}`}
                        disabled={testingReceiverId === receiver.receiverId}
                        onClick={() => void handleTestReceiver(receiver)}
                      >
                        {testingReceiverId === receiver.receiverId
                          ? t.testingReceiverBtn
                          : t.testReceiverBtn}
                      </button>
                      <button
                        type="button"
                        className="btn-secondary btn-xs"
                        data-testid={`receiver-edit-${receiver.receiverId}`}
                        onClick={() => openEditForm(receiver)}
                      >
                        {t.editReceiverBtn}
                      </button>
                      <button
                        type="button"
                        className="btn-secondary btn-xs"
                        data-testid={`receiver-delete-${receiver.receiverId}`}
                        onClick={() => void handleDeleteReceiver(receiver.receiverId)}
                      >
                        {t.deleteReceiverBtn}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div className="notif-deliveries-block">
              <h5>{t.deliveriesHeading}</h5>
              {state.deliveries.length === 0 ? (
                <div className="notifications-empty">{t.deliveriesEmpty}</div>
              ) : (
                <div className="notif-delivery-list" data-testid="notification-deliveries-list">
                  {state.deliveries.slice(0, 10).map((d) => (
                    <div key={d.deliveryId} className="notif-delivery-row">
                      <span className="mono-small">
                        {formatDeliveryTime(d.attemptedTs, locale)}
                      </span>
                      <span className="notif-delivery-name">{d.receiverName}</span>
                      <span className="notif-domain-pill">{t.domainLabels[d.domain]}</span>
                      <span
                        className={`notif-delivery-status ${
                          d.status === "DELIVERED" ? "is-ok" : "is-fail"
                        }`}
                      >
                        {d.status === "DELIVERED"
                          ? `${t.deliveryDelivered}${d.statusCode ? ` (${d.statusCode})` : ""}`
                          : `${t.deliveryFailed}${d.error ? `: ${d.error}` : ""}`}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
