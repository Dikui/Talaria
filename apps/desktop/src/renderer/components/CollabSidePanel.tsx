import type {
  AnalysisConclusion,
  SetWebhookConfigInput,
  WakeupEvent,
  WebhookState,
} from "@talaria/types";
import type {
  ExternalAgentActivitySummary,
  PluginDescriptor,
  TalariaGatewayClient,
} from "../lib/gateway-client.js";
import { getWorkbenchMessages, type WorkbenchLocale } from "../lib/i18n.js";
import { formatLocalDateTimeMinute } from "../lib/format.js";
import { WakeupHistoryList } from "./WakeupComposer.js";
import { WebhookConfigSection } from "./WebhookConfigSection.js";

export type CollabPanelTab = "wakeups" | "external-ai" | "webhook";

export interface CollabSidePanelProps {
  readonly locale: WorkbenchLocale;
  readonly activeTab: CollabPanelTab;
  readonly onTabChange: (tab: CollabPanelTab) => void;
  readonly gatewayClient: TalariaGatewayClient;
  readonly wakeups: readonly WakeupEvent[];
  readonly activeWakeup: WakeupEvent | null;
  readonly conclusions?: readonly AnalysisConclusion[];
  readonly plugins?: readonly PluginDescriptor[];
  readonly externalAgentActivity?: ExternalAgentActivitySummary | null;
  readonly webhookState?: WebhookState | null;
  readonly onClearFocus?: () => Promise<void> | void;
  readonly onMarkCompleted?: (wakeupId: string) => Promise<void> | void;
  readonly onInspectSnapshot?: (snapshotId: string) => Promise<void> | void;
  readonly onViewConclusion?: (conclusionId: string) => void;
  readonly onWebhookStateChange?: (state: WebhookState) => void;
  readonly onSaveWebhookConfig?: (input: SetWebhookConfigInput) => Promise<WebhookState>;
  readonly onOpenConnectModal?: () => void;
}

export function CollabSidePanel({
  locale,
  activeTab,
  onTabChange,
  gatewayClient,
  wakeups,
  activeWakeup,
  conclusions,
  plugins,
  externalAgentActivity,
  webhookState,
  onClearFocus,
  onMarkCompleted,
  onInspectSnapshot,
  onViewConclusion,
  onWebhookStateChange,
  onSaveWebhookConfig,
  onOpenConnectModal,
}: CollabSidePanelProps) {
  const messages = getWorkbenchMessages(locale);
  const cp = messages.collabPanel;
  const wt = messages.wakeup;

  const isOnline = externalAgentActivity?.status === "online";
  const totalClients = externalAgentActivity?.activeClientCount ?? 0;
  const mcpClients = externalAgentActivity?.activeMcpClients ?? 0;
  const wsClients = externalAgentActivity?.activeWsClients ?? 0;
  const webhookEnabled = Boolean(webhookState?.config.enabled);

  return (
    <div className="collab-side-panel" data-testid="collab-side-panel">
      <div className="collab-panel-tabs" role="tablist" aria-label={cp.tabsAria}>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "wakeups"}
          data-testid="collab-tab-wakeups"
          className={`collab-panel-tab${activeTab === "wakeups" ? " is-active" : ""}`}
          onClick={() => onTabChange("wakeups")}
        >
          <span>{cp.tabWakeups}</span>
          <span className="collab-panel-tab-count">{wakeups.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "external-ai"}
          data-testid="collab-tab-external-ai"
          className={`collab-panel-tab${activeTab === "external-ai" ? " is-active" : ""}`}
          onClick={() => onTabChange("external-ai")}
        >
          <span>{cp.tabExternalAi}</span>
          {totalClients > 0 && (
            <span className="collab-panel-tab-count">{totalClients}</span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "webhook"}
          data-testid="collab-tab-webhook"
          className={`collab-panel-tab${activeTab === "webhook" ? " is-active" : ""}`}
          onClick={() => onTabChange("webhook")}
        >
          <span>{cp.tabWebhook}</span>
        </button>
      </div>

      <div className="collab-panel-body" role="tabpanel">
        {activeTab === "wakeups" && (
          <WakeupHistoryList
            locale={locale}
            wakeups={wakeups}
            activeWakeup={activeWakeup}
            conclusions={conclusions}
            onClearFocus={onClearFocus}
            onMarkCompleted={onMarkCompleted}
            onInspectSnapshot={onInspectSnapshot}
            onViewConclusion={onViewConclusion}
            inspectSnapshotLabel={cp.inspectSnapshotBtn}
            completeLabel={cp.archiveBtn}
            fullHeight
            plugins={plugins}
          />
        )}

        {activeTab === "external-ai" && (
          <div className="collab-external-ai-section" data-testid="collab-external-ai-section">
            <div className="collab-external-ai-head">
              <strong>{cp.externalAiHeading}</strong>
              <span
                className={`external-ai-status-pill is-${isOnline ? "online" : "idle"}`}
                data-testid="collab-external-ai-status"
                data-status={isOnline ? "online" : "idle"}
              >
                <span className="external-ai-status-dot" aria-hidden="true" />
                <span>{isOnline ? cp.externalAiStatusOnline : cp.externalAiStatusIdle}</span>
              </span>
            </div>

            <div className="collab-external-ai-metrics">
              <div className="collab-metric-card">
                <span className="collab-metric-label">{cp.externalAiTotalLabel}</span>
                <strong data-testid="collab-external-ai-total-count">{totalClients}</strong>
              </div>
              <div className="collab-metric-card">
                <span className="collab-metric-label">{cp.externalAiMcpLabel}</span>
                <strong data-testid="collab-external-ai-mcp-count">{mcpClients}</strong>
              </div>
              <div className="collab-metric-card">
                <span className="collab-metric-label">{cp.externalAiWsLabel}</span>
                <strong data-testid="collab-external-ai-ws-count">{wsClients}</strong>
              </div>
            </div>

            <div className="collab-external-ai-latest">
              <span className="collab-metric-label">{cp.externalAiLatestActivity}</span>
              <span data-testid="collab-external-ai-latest">
                {externalAgentActivity?.latestActiveTs != null
                  ? `${externalAgentActivity.latestActor ?? messages.externalAgentFallbackLabel} · ${formatLocalDateTimeMinute(externalAgentActivity.latestActiveTs)}`
                  : cp.externalAiNoActivity}
              </span>
            </div>

            {onOpenConnectModal && (
              <button
                type="button"
                className="btn-primary btn-xs collab-open-modal-btn"
                data-testid="collab-open-external-ai-modal-btn"
                onClick={onOpenConnectModal}
              >
                {cp.externalAiOpenModalBtn}
              </button>
            )}
          </div>
        )}

        {activeTab === "webhook" && (
          <div className="collab-webhook-section" data-testid="collab-webhook-section">
            <WebhookConfigSection
              locale={locale}
              gatewayClient={gatewayClient}
              webhookState={webhookState}
              onWebhookStateChange={onWebhookStateChange}
              onSaveWebhookConfig={onSaveWebhookConfig}
              compact
            />
          </div>
        )}
      </div>

      <div className="collab-panel-footer">
        <button
          type="button"
          className="collab-footer-link"
          onClick={() => onTabChange("external-ai")}
        >
          {cp.summaryFooterExternalAi(totalClients, mcpClients, wsClients)}
        </button>
        <span aria-hidden="true">·</span>
        <button
          type="button"
          className="collab-footer-link"
          onClick={() => onTabChange("webhook")}
        >
          {cp.summaryFooterWebhook(webhookEnabled ? wt.webhookOn : wt.webhookOff)}
        </button>
      </div>
    </div>
  );
}
