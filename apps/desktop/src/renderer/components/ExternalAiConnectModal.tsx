import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { WorkbenchContext } from "../context/WorkbenchContext.js";
import { copyTextToClipboard } from "../lib/clipboard.js";
import type {
  ExternalAgentActivitySummary,
  ExternalAgentConnectionInfo,
  TalariaGatewayClient,
  WsConnectionStatus,
} from "../lib/gateway-client.js";
import { getWorkbenchMessages, type WorkbenchLocale } from "../lib/i18n.js";
import { WebhookConfigSection } from "./WebhookConfigSection.js";

export type ExternalAiClientTarget = "antigravity" | "claude" | "cursor" | "vscode";

export interface ExternalAiClientConfigSnippet {
  readonly id: ExternalAiClientTarget;
  readonly label: string;
  readonly configPathHint: string;
  readonly json: string;
}

export interface ExternalAiConnectModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly locale: WorkbenchLocale;
  readonly theme: "dark" | "light";
  readonly gatewayClient: TalariaGatewayClient;
  readonly wsStatus?: WsConnectionStatus;
  readonly activity?: ExternalAgentActivitySummary | null;
  readonly onActivityUpdated?: (activity: ExternalAgentActivitySummary) => void;
}

/**
 * Generates copy-ready Streamable HTTP MCP JSON snippets for Antigravity, Claude, Cursor, and VS Code.
 */
export function buildExternalAiClientConfigs(
  mcpUrl: string,
  token: string,
): readonly ExternalAiClientConfigSnippet[] {
  const authHeader = `Bearer ${token}`;
  return [
    {
      id: "antigravity",
      label: "Antigravity",
      configPathHint: "~/.gemini/antigravity/mcp_config.json",
      json: JSON.stringify(
        {
          mcpServers: {
            talaria: {
              serverUrl: mcpUrl,
              headers: {
                Authorization: authHeader,
              },
            },
          },
        },
        null,
        2,
      ),
    },
    {
      id: "claude",
      label: "Claude",
      configPathHint: ".mcp.json",
      json: JSON.stringify(
        {
          mcpServers: {
            talaria: {
              type: "http",
              url: mcpUrl,
              headers: {
                Authorization: authHeader,
              },
            },
          },
        },
        null,
        2,
      ),
    },
    {
      id: "cursor",
      label: "Cursor",
      configPathHint: "~/.cursor/mcp.json",
      json: JSON.stringify(
        {
          mcpServers: {
            talaria: {
              url: mcpUrl,
              headers: {
                Authorization: authHeader,
              },
            },
          },
        },
        null,
        2,
      ),
    },
    {
      id: "vscode",
      label: "VS Code",
      configPathHint: ".vscode/mcp.json",
      json: JSON.stringify(
        {
          servers: {
            talaria: {
              type: "http",
              url: mcpUrl,
              headers: {
                Authorization: authHeader,
              },
            },
          },
        },
        null,
        2,
      ),
    },
  ];
}

function maskToken(token: string): string {
  if (token.length <= 12) return "••••••••••••";
  return `${token.slice(0, 6)}••••••••••••${token.slice(-4)}`;
}

function formatUtcTimestamp(ts: number, locale: WorkbenchLocale): string {
  try {
    return new Date(ts).toLocaleString(locale === "zh-CN" ? "zh-CN" : "en-US", {
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return new Date(ts).toISOString();
  }
}

export function ExternalAiConnectModal({
  open,
  onClose,
  locale,
  theme,
  gatewayClient,
  wsStatus,
  activity: activityProp,
  onActivityUpdated,
}: ExternalAiConnectModalProps) {
  const workbenchCtx = useContext(WorkbenchContext);
  const t = getWorkbenchMessages(locale).externalAiConnect;
  const [connectInfo, setConnectInfo] = useState<ExternalAgentConnectionInfo | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [rotating, setRotating] = useState<boolean>(false);
  const [rotateNotice, setRotateNotice] = useState<string | null>(null);
  const [showToken, setShowToken] = useState<boolean>(false);
  const [selectedClient, setSelectedClient] = useState<ExternalAiClientTarget>("antigravity");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const loadConnectInfo = useCallback(async () => {
    if (!gatewayClient.getExternalAgentConnectInfo) {
      setError(t.unavailableNotice);
      setConnectInfo(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const info = await gatewayClient.getExternalAgentConnectInfo();
      setConnectInfo(info);
      onActivityUpdated?.(info.activity);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setConnectInfo(null);
    } finally {
      setLoading(false);
    }
  }, [gatewayClient, onActivityUpdated, t.unavailableNotice]);

  useEffect(() => {
    if (!open) return;
    setRotateNotice(null);
    setCopiedKey(null);
    void loadConnectInfo();
  }, [open, loadConnectInfo]);

  useEffect(() => {
    if (!open || !gatewayClient.getExternalAgentActivity) return;
    const timer = setInterval(() => {
      void gatewayClient
        .getExternalAgentActivity!()
        .then((nextActivity) => {
          onActivityUpdated?.(nextActivity);
          setConnectInfo((prev) => (prev ? { ...prev, activity: nextActivity } : prev));
        })
        .catch(() => {});
    }, 3_000);
    return () => clearInterval(timer);
  }, [open, gatewayClient, onActivityUpdated]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const effectiveActivity = connectInfo?.activity ?? activityProp ?? null;
  const isDisconnected =
    wsStatus === "disconnected" || (!loading && connectInfo === null && error !== null);

  const snippets = useMemo(() => {
    if (!connectInfo) return [];
    return buildExternalAiClientConfigs(connectInfo.mcpUrl, connectInfo.externalAgentToken);
  }, [connectInfo]);

  const activeSnippet =
    snippets.find((item) => item.id === selectedClient) ?? snippets[0] ?? null;

  const handleCopy = async (key: string, value: string) => {
    await copyTextToClipboard(value);
    setCopiedKey(key);
    setTimeout(() => {
      setCopiedKey((current) => (current === key ? null : current));
    }, 1_800);
  };

  const handleRotateToken = async () => {
    if (!gatewayClient.rotateExternalAgentToken || rotating) return;
    setRotating(true);
    setError(null);
    setRotateNotice(null);
    try {
      const updated = await gatewayClient.rotateExternalAgentToken();
      setConnectInfo(updated);
      onActivityUpdated?.(updated.activity);
      setRotateNotice(t.rotateSuccess);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRotating(false);
    }
  };

  if (!open) return null;

  const activityStatus = isDisconnected
    ? "disconnected"
    : effectiveActivity?.status === "online"
      ? "online"
      : "idle";

  const activityBadgeText =
    activityStatus === "disconnected"
      ? t.statusDisconnected
      : activityStatus === "online"
        ? t.statusOnline(effectiveActivity?.activeClientCount ?? 0)
        : t.statusIdle;

  const daemonLabel = isDisconnected
    ? t.daemonDisconnected
    : wsStatus === "connecting" && !connectInfo
      ? t.daemonConnecting
      : t.daemonRunning;

  return (
    <div
      className={`picker-backdrop theme-${theme}`}
      data-testid="external-ai-connect-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className={`picker-dialog external-ai-connect-dialog theme-${theme}`}
        role="dialog"
        aria-modal="true"
        aria-label={t.modalTitle}
        data-testid="external-ai-connect-dialog"
        data-theme={theme}
        data-locale={locale}
      >
        <div className="picker-dialog-header external-ai-connect-header">
          <div className="external-ai-connect-title-group">
            <h3>{t.modalTitle}</h3>
            <span
              className={`external-ai-status-pill is-${activityStatus}`}
              data-testid="external-ai-live-status"
              data-status={activityStatus}
            >
              <span className="external-ai-status-dot" aria-hidden="true" />
              <span>{activityBadgeText}</span>
            </span>
          </div>
          <div className="external-ai-connect-header-actions">
            <button
              type="button"
              className="btn-secondary btn-xs"
              data-testid="external-ai-refresh-btn"
              disabled={loading}
              onClick={() => void loadConnectInfo()}
            >
              {t.refreshBtn}
            </button>
            <button
              type="button"
              className="btn-secondary btn-xs"
              data-testid="external-ai-close-btn"
              onClick={onClose}
            >
              {t.closeBtn}
            </button>
          </div>
        </div>

        <div className="external-ai-connect-body">
          {(error || isDisconnected) && (
            <div
              className="external-ai-error-banner"
              role="alert"
              data-testid="external-ai-disconnected-banner"
            >
              <span>{error ?? t.disconnectedNotice}</span>
              <button
                type="button"
                className="btn-secondary btn-xs"
                data-testid="external-ai-retry-btn"
                onClick={() => void loadConnectInfo()}
              >
                {t.retryBtn}
              </button>
            </div>
          )}

          <section className="external-ai-section" aria-label={t.activityHeading}>
            <div className="external-ai-section-head">
              <h4>{t.activityHeading}</h4>
              <span
                className={`external-ai-daemon-badge ${isDisconnected ? "is-disconnected" : "is-running"}`}
                data-testid="external-ai-daemon-status"
              >
                {t.daemonStatusLabel}: {daemonLabel}
                {connectInfo
                  ? ` · ${getWorkbenchMessages(locale).externalAiModes[connectInfo.mode.toLowerCase()] ?? connectInfo.mode.toUpperCase()} · ${connectInfo.host}:${connectInfo.port}`
                  : ""}
              </span>
            </div>

            <div className="external-ai-metrics-grid">
              <div className="external-ai-metric-card">
                <span className="external-ai-metric-label">{t.mcpClientsLabel}</span>
                <strong data-testid="external-ai-mcp-count">
                  {effectiveActivity?.activeMcpClients ?? 0}
                </strong>
              </div>
              <div className="external-ai-metric-card">
                <span className="external-ai-metric-label">{t.wsClientsLabel}</span>
                <strong data-testid="external-ai-ws-count">
                  {effectiveActivity?.activeWsClients ?? 0}
                </strong>
              </div>
              <div className="external-ai-metric-card external-ai-metric-wide">
                <span className="external-ai-metric-label">{t.latestActivityLabel}</span>
                <span className="external-ai-metric-value" data-testid="external-ai-latest-activity">
                  {effectiveActivity?.latestActiveTs != null
                    ? `${effectiveActivity.latestActor ?? getWorkbenchMessages(locale).externalAgentFallbackLabel} · ${formatUtcTimestamp(effectiveActivity.latestActiveTs, locale)}`
                    : t.noActivityYet}
                </span>
              </div>
            </div>

            {effectiveActivity && effectiveActivity.clients.length > 0 && (
              <div className="external-ai-clients-list" data-testid="external-ai-clients-list">
                <span className="external-ai-clients-title">{t.activeClientsTitle}</span>
                {effectiveActivity.clients.map((client) => (
                  <div key={`${client.kind}:${client.sessionId}`} className="external-ai-client-row">
                    <span className="kind-badge">{client.kind.toUpperCase()}</span>
                    <span className="external-ai-client-actor">
                      {client.reportedActor ?? client.actorId}
                    </span>
                    <span className="external-ai-client-ts">
                      {formatUtcTimestamp(client.lastActiveTs, locale)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>

          {connectInfo && (
            <>
              <section className="external-ai-section" aria-label={t.endpointHeading}>
                <div className="external-ai-section-head">
                  <h4>{t.endpointHeading}</h4>
                  <span className="external-ai-rotated-meta" data-testid="external-ai-rotated-ts">
                    {t.rotatedAtLabel(formatUtcTimestamp(connectInfo.rotatedTs, locale))}
                  </span>
                </div>

                <div className="external-ai-field-row">
                  <span className="external-ai-field-label">{t.mcpUrlLabel}</span>
                  <div className="external-ai-value-box">
                    <code className="external-ai-mono-value" data-testid="external-ai-mcp-url">
                      {connectInfo.mcpUrl}
                    </code>
                    <div className="external-ai-inline-actions">
                      <button
                        type="button"
                        className="btn-secondary btn-xs"
                        data-testid="external-ai-copy-url-btn"
                        onClick={() => void handleCopy("url", connectInfo.mcpUrl)}
                      >
                        {copiedKey === "url" ? t.copiedBadge : t.copyUrlBtn}
                      </button>
                    </div>
                  </div>
                </div>

                <div className="external-ai-field-row">
                  <span className="external-ai-field-label">{t.credentialLabel}</span>
                  <div className="external-ai-value-box">
                    <code className="external-ai-mono-value" data-testid="external-ai-token-value">
                      {showToken
                        ? connectInfo.externalAgentToken
                        : maskToken(connectInfo.externalAgentToken)}
                    </code>
                    <div className="external-ai-inline-actions">
                      <button
                        type="button"
                        className="btn-secondary btn-xs"
                        data-testid="external-ai-toggle-token-btn"
                        onClick={() => setShowToken((prev) => !prev)}
                      >
                        {showToken ? t.hideTokenBtn : t.showTokenBtn}
                      </button>
                      <button
                        type="button"
                        className="btn-secondary btn-xs"
                        data-testid="external-ai-copy-token-btn"
                        onClick={() => void handleCopy("token", connectInfo.externalAgentToken)}
                      >
                        {copiedKey === "token" ? t.copiedBadge : t.copyTokenBtn}
                      </button>
                      <button
                        type="button"
                        className="btn-primary btn-xs"
                        data-testid="external-ai-rotate-token-btn"
                        disabled={rotating || !gatewayClient.rotateExternalAgentToken}
                        onClick={() => void handleRotateToken()}
                      >
                        {rotating ? t.rotatingTokenBtn : t.rotateTokenBtn}
                      </button>
                    </div>
                  </div>
                  <p className="external-ai-hint">{t.rotateHint}</p>
                  {rotateNotice && (
                    <div className="external-ai-rotate-notice" data-testid="external-ai-rotate-notice">
                      {rotateNotice}
                    </div>
                  )}
                </div>
              </section>

              <section className="external-ai-section" aria-label={t.snippetsHeading}>
                <div className="external-ai-section-head">
                  <h4>{t.snippetsHeading}</h4>
                </div>

                <div className="external-ai-client-tabs" role="tablist" aria-label={t.snippetsHeading}>
                  {snippets.map((snippet) => {
                    const active = snippet.id === activeSnippet?.id;
                    return (
                      <button
                        key={snippet.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        data-testid={`external-ai-tab-${snippet.id}`}
                        className={`external-ai-tab-btn ${active ? "is-active" : ""}`}
                        onClick={() => setSelectedClient(snippet.id)}
                      >
                        {snippet.label}
                      </button>
                    );
                  })}
                </div>

                {activeSnippet && (
                  <div className="external-ai-snippet-panel" data-testid="external-ai-snippet-panel">
                    <div className="external-ai-snippet-bar">
                      <span className="external-ai-config-path">
                        {t.configPathLabel}: <code>{activeSnippet.configPathHint}</code>
                      </span>
                      <button
                        type="button"
                        className="btn-primary btn-xs"
                        data-testid="external-ai-copy-snippet-btn"
                        onClick={() => void handleCopy(`snippet:${activeSnippet.id}`, activeSnippet.json)}
                      >
                        {copiedKey === `snippet:${activeSnippet.id}`
                          ? t.copiedBadge
                          : t.copySnippetBtn}
                      </button>
                    </div>
                    <pre className="external-ai-code-block" data-testid="external-ai-snippet-json">
                      <code>{activeSnippet.json}</code>
                    </pre>
                  </div>
                )}
              </section>
            </>
          )}

          <section className="external-ai-section" aria-label={getWorkbenchMessages(locale).wakeup.webhookTitle}>
            <WebhookConfigSection
              locale={locale}
              gatewayClient={gatewayClient}
              webhookState={workbenchCtx?.webhookState}
              onSaveWebhookConfig={workbenchCtx?.setWebhookConfig}
            />
          </section>
        </div>
      </div>
    </div>
  );
}
