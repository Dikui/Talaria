import { useState } from "react";
import type {
  AnalysisMode,
  SetWebhookConfigInput,
  Timeframe,
  TriggerWakeupInput,
  TriggerWakeupResult,
  UpdateWakeupStatusInput,
  WakeupEvent,
  WakeupFocusState,
  WebhookState,
} from "@talaria/types";
import type {
  ChartWakeupSelection,
  WakeupPickMode,
} from "../../chart/vela-cell-bridge.js";
import { copyTextToClipboard } from "../lib/clipboard.js";
import { formatLocalDateTimeMinute } from "../lib/format.js";
import type {
  ExternalAgentActivitySummary,
  PluginDescriptor,
  TalariaGatewayClient,
} from "../lib/gateway-client.js";
import {
  getWorkbenchMessages,
  localizeAnalysisMode,
  localizePluginDisplayName,
  localizePluginSignalLabel,
  localizeWakeupMessage,
  type WorkbenchLocale,
} from "../lib/i18n.js";
import { WebhookConfigSection } from "./WebhookConfigSection.js";

export interface WakeupCollabBarProps {
  readonly locale: WorkbenchLocale;
  readonly theme: "dark" | "light";
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly latestBarTs: number | null;
  readonly selection: ChartWakeupSelection | null;
  readonly pickMode: WakeupPickMode;
  readonly onPickModeChange: (mode: WakeupPickMode) => void;
  readonly onClearSelection: () => void;
  readonly disabled?: boolean;
  readonly gatewayClient: TalariaGatewayClient;
  readonly externalAgentActivity?: ExternalAgentActivitySummary | null;
  readonly wakeupFocus?: WakeupFocusState;
  readonly recentWakeups?: readonly WakeupEvent[];
  readonly webhookState?: WebhookState | null;
  readonly onWakeupStateUpdated?: (focus: WakeupFocusState, wakeup: WakeupEvent) => void;
  readonly onWebhookStateChange?: (state: WebhookState) => void;
  readonly onTriggerWakeup?: (input: TriggerWakeupInput) => Promise<TriggerWakeupResult>;
  readonly onClearFocus?: () => Promise<void>;
  readonly onUpdateWakeupStatus?: (
    wakeupId: string,
    input: UpdateWakeupStatusInput,
  ) => Promise<WakeupEvent>;
  readonly onSetWebhookConfig?: (input: SetWebhookConfigInput) => Promise<WebhookState>;
  readonly onOpenConnectModal?: () => void;
  readonly onInspectSnapshot?: (snapshotId: string) => Promise<void>;
  readonly plugins?: readonly PluginDescriptor[];
}

function formatUtcTimestamp(ts: number): string {
  const d = new Date(ts);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const min = String(d.getUTCMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${min} UTC`;
}

const ANCHOR_KIND_ZH: Readonly<Record<string, string>> = {
  single_bar: "单根 K 线",
  bar_range: "K 线区间",
  overlay: "图表标记",
};

export function buildWakeupClipboardPacket(
  wakeup: WakeupEvent,
  locale: WorkbenchLocale,
): string {
  const isZh = locale === "zh-CN";
  const modeText =
    wakeup.analysisMode === "BACKTEST"
      ? isZh
        ? `回测（严格防前视截断 <= ${formatUtcTimestamp(wakeup.cutoffTs)}）`
        : `BACKTEST (strict cutoff <= ${formatUtcTimestamp(wakeup.cutoffTs)})`
      : isZh
        ? `实盘（全量可见至 ${formatUtcTimestamp(wakeup.cutoffTs)}）`
        : `LIVE (full market view up to ${formatUtcTimestamp(wakeup.cutoffTs)})`;

  const localizedLabel = localizeWakeupMessage(wakeup.anchor.label, locale);
  const localizedNote = wakeup.note ? localizeWakeupMessage(wakeup.note, locale) : undefined;
  if (isZh) {
    const kindZh = ANCHOR_KIND_ZH[wakeup.anchor.kind] ?? wakeup.anchor.kind;
    const lines = [
      "[Talaria 协同唤醒锚点]",
      `唤醒编号: ${wakeup.wakeupId}`,
      `市场: ${wakeup.instrumentId} · ${wakeup.timeframe}`,
      `模式: ${modeText}`,
      `锚点: ${kindZh} · ${localizedLabel}`,
      `快照: ${wakeup.snapshotId}`,
      `截断时间: ${new Date(wakeup.cutoffTs).toISOString()}`,
      ...(localizedNote ? [`备注: ${localizedNote}`] : []),
      ...(wakeup.batchHits && wakeup.batchHits.length > 0
        ? [
            `批量命中 (${wakeup.batchHits.length}):`,
            ...wakeup.batchHits.map(
              (h) => `  - ${h.instrumentId} @ ${h.triggerPrice} -> ${h.snapshotId}`,
            ),
          ]
        : []),
    ];
    return lines.join("\n");
  }

  const lines = [
    "[Talaria Wake AI Anchor]",
    `Wakeup: ${wakeup.wakeupId}`,
    `Market: ${wakeup.instrumentId} · ${wakeup.timeframe}`,
    `Mode: ${modeText}`,
    `Anchor: ${wakeup.anchor.kind} · ${wakeup.anchor.label}`,
    `Snapshot: ${wakeup.snapshotId}`,
    `Cutoff: ${new Date(wakeup.cutoffTs).toISOString()}`,
    ...(wakeup.note ? [`Note: ${wakeup.note}`] : []),
    ...(wakeup.batchHits && wakeup.batchHits.length > 0
      ? [
          `Batch Hits (${wakeup.batchHits.length}):`,
          ...wakeup.batchHits.map(
            (h) => `  - ${h.instrumentId} @ ${h.triggerPrice} -> ${h.snapshotId}`,
          ),
        ]
      : []),
  ];
  return lines.join("\n");
}

function getAnchorTypeBadge(
  selection: ChartWakeupSelection,
  t: ReturnType<typeof getWorkbenchMessages>["wakeup"],
): string {
  if (selection.anchor.kind === "single_bar") return t.singleBarTag;
  if (selection.anchor.kind === "bar_range") {
    return t.barRangeTag(selection.anchor.barCount ?? 2);
  }
  return t.overlayTag;
}

export function WakeupCollabBar({
  locale,
  theme,
  instrumentId,
  timeframe,
  latestBarTs,
  selection,
  pickMode,
  onPickModeChange,
  onClearSelection,
  disabled = false,
  gatewayClient,
  externalAgentActivity,
  wakeupFocus,
  recentWakeups,
  webhookState,
  onWakeupStateUpdated,
  onWebhookStateChange,
  onTriggerWakeup,
  onClearFocus,
  onUpdateWakeupStatus,
  onSetWebhookConfig,
  onOpenConnectModal,
  onInspectSnapshot,
  plugins,
}: WakeupCollabBarProps) {
  const t = getWorkbenchMessages(locale).wakeup;
  const pluginHelpers = {
    localizePluginName: (pluginId: string) => {
      const matched = plugins?.find((p) => p.manifest.id === pluginId);
      return localizePluginDisplayName(locale, pluginId, matched?.manifest.displayName ?? pluginId);
    },
    localizeSignalLabel: (signalName: string) => localizePluginSignalLabel(locale, signalName),
  };
  const [analysisMode, setAnalysisMode] = useState<AnalysisMode>("LIVE");
  const [note, setNote] = useState<string>("");
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [historyOpen, setHistoryOpen] = useState<boolean>(false);
  const [webhookOpen, setWebhookOpen] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<{
    readonly tone: "ok" | "offline" | "error";
    readonly message: string;
    readonly wakeupId?: string;
    readonly clipboardOk: boolean;
  } | null>(null);

  const [localFocus, setLocalFocus] = useState<WakeupFocusState>({
    status: "IDLE",
    activeWakeup: null,
    waitingCount: 0,
  });
  const [localWakeups, setLocalWakeups] = useState<readonly WakeupEvent[]>([]);
  const [localWebhookState, setLocalWebhookState] = useState<WebhookState | null>(null);

  const effectiveFocus = wakeupFocus ?? localFocus;
  const effectiveWakeups = recentWakeups ?? localWakeups;
  const effectiveWebhook = webhookState !== undefined ? webhookState : localWebhookState;
  const isExternalAiOnline =
    externalAgentActivity?.status === "online" &&
    (externalAgentActivity.activeClientCount ?? 0) > 0;

  const canTrigger = Boolean(onTriggerWakeup || gatewayClient.triggerWakeup);

  const handleTrigger = async () => {
    if (!selection || submitting || disabled || !canTrigger) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      const targetInstrumentId = selection.instrumentId || instrumentId;
      const targetTimeframe = selection.timeframe || timeframe;
      const cutoffTs =
        analysisMode === "BACKTEST"
          ? selection.anchor.endTs
          : Math.max(latestBarTs ?? selection.anchor.endTs, selection.anchor.endTs);

      const input: TriggerWakeupInput = {
        instrumentId: targetInstrumentId,
        timeframe: targetTimeframe,
        analysisMode,
        anchor: selection.anchor,
        cutoffTs,
        ...(note.trim().length > 0 ? { note: note.trim() } : {}),
      };

      const result = onTriggerWakeup
        ? await onTriggerWakeup(input)
        : await gatewayClient.triggerWakeup!(input);

      const packet = buildWakeupClipboardPacket(result.wakeup, locale);
      const clipboardOk = await copyTextToClipboard(packet);

      if (!wakeupFocus) {
        const nextFocus: WakeupFocusState = {
          status: result.wakeup.status,
          activeWakeup: result.wakeup,
          waitingCount:
            localFocus.waitingCount + (result.wakeup.status === "WAITING_AGENT" ? 1 : 0),
        };
        setLocalFocus(nextFocus);
        setLocalWakeups((prev) => [
          result.wakeup,
          ...prev.filter((w) => w.wakeupId !== result.wakeup.wakeupId),
        ]);
        onWakeupStateUpdated?.(nextFocus, result.wakeup);
      }

      if (!isExternalAiOnline) {
        setFeedback({
          tone: "offline",
          message: clipboardOk ? t.offlineGuidance : `${t.offlineGuidance} (${t.clipboardFallbackNotice})`,
          wakeupId: result.wakeup.wakeupId,
          clipboardOk,
        });
      } else {
        setFeedback({
          tone: "ok",
          message: `${t.onlineSuccess(result.wakeup.wakeupId, result.webhookQueued)} ${
            clipboardOk ? t.clipboardCopiedSuffix : t.clipboardFallbackNotice
          }`,
          wakeupId: result.wakeup.wakeupId,
          clipboardOk,
        });
      }
    } catch (err) {
      setFeedback({
        tone: "error",
        message: err instanceof Error ? err.message : String(err),
        clipboardOk: false,
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleClearFocus = async () => {
    if (onClearFocus) {
      await onClearFocus();
      return;
    }
    if (gatewayClient.clearActiveWakeupFocus) {
      const next = await gatewayClient.clearActiveWakeupFocus();
      setLocalFocus(next);
    }
  };

  const handleMarkCompleted = async (wakeupId: string) => {
    if (onUpdateWakeupStatus) {
      await onUpdateWakeupStatus(wakeupId, {
        status: "COMPLETED",
        closeWithoutConclusion: true,
      });
      return;
    }
    if (gatewayClient.updateWakeupStatus) {
      const updated = await gatewayClient.updateWakeupStatus(wakeupId, {
        status: "COMPLETED",
        closeWithoutConclusion: true,
      });
      setLocalWakeups((prev) => prev.map((w) => (w.wakeupId === updated.wakeupId ? updated : w)));
      setLocalFocus((cur) =>
        cur.activeWakeup?.wakeupId === updated.wakeupId
          ? { ...cur, status: updated.status, activeWakeup: updated }
          : cur,
      );
    }
  };

  const activeWakeup = effectiveFocus.activeWakeup;
  const webhookEnabled = effectiveWebhook?.config.enabled ?? false;

  return (
    <div
      className={`wakeup-collab-bar theme-${theme}`}
      data-testid="wakeup-collab-bar"
      data-theme={theme}
      data-locale={locale}
    >
      <div className="wakeup-collab-row">
        <div className="wakeup-selection-cluster">
          <span className="wakeup-bar-title">{t.barLabel}</span>

          <div
            className="wakeup-pick-selector"
            role="group"
            aria-label={t.pickModeLabel}
            data-testid="wakeup-pick-selector"
          >
            <button
              type="button"
              className={`wakeup-pick-btn is-off${pickMode === "off" ? " is-active" : ""}`}
              data-testid="wakeup-pick-off-btn"
              aria-pressed={pickMode === "off"}
              title={t.pickModeOffHint}
              disabled={disabled}
              onClick={() => onPickModeChange("off")}
            >
              {t.pickModeOff}
            </button>
            <button
              type="button"
              className={`wakeup-pick-btn is-single${pickMode === "single" ? " is-active" : ""}`}
              data-testid="wakeup-single-mode-btn"
              aria-pressed={pickMode === "single"}
              title={t.pickModeSingleHint}
              disabled={disabled}
              onClick={() => onPickModeChange(pickMode === "single" ? "off" : "single")}
            >
              {t.pickModeSingle}
            </button>
            <button
              type="button"
              className={`wakeup-pick-btn is-range${pickMode === "range" ? " is-active" : ""}`}
              data-testid="wakeup-range-mode-btn"
              aria-pressed={pickMode === "range"}
              title={t.pickModeRangeHint}
              disabled={disabled}
              onClick={() => onPickModeChange(pickMode === "range" ? "off" : "range")}
            >
              {t.pickModeRange}
            </button>
          </div>

          <div
            className={`wakeup-selection-pill${selection ? " has-selection" : ""}`}
            data-testid="wakeup-selection-pill"
          >
            {selection ? (
              <>
                <span className="wakeup-anchor-badge">
                  {getAnchorTypeBadge(selection, t)}
                </span>
                <span className="wakeup-anchor-label">{selection.anchor.label}</span>
                <button
                  type="button"
                  className="wakeup-clear-btn"
                  data-testid="wakeup-clear-selection-btn"
                  aria-label={t.clearSelectionBtn}
                  onClick={onClearSelection}
                >
                  ×
                </button>
              </>
            ) : (
              <span className="wakeup-selection-hint">
                {pickMode === "single"
                  ? t.selectHintSingle
                  : pickMode === "range"
                    ? t.selectHintRange
                    : t.selectHint}
              </span>
            )}
          </div>
        </div>

        <div className="wakeup-action-cluster">
          <div
            className="wakeup-mode-selector"
            role="group"
            aria-label={t.modeLive}
            data-testid="wakeup-mode-selector"
          >
            <button
              type="button"
              className={`wakeup-mode-btn${analysisMode === "LIVE" ? " is-active" : ""}`}
              data-testid="wakeup-mode-live"
              aria-pressed={analysisMode === "LIVE"}
              title={t.modeLiveHint}
              disabled={disabled}
              onClick={() => setAnalysisMode("LIVE")}
            >
              {t.modeLive}
            </button>
            <button
              type="button"
              className={`wakeup-mode-btn is-backtest${analysisMode === "BACKTEST" ? " is-active" : ""}`}
              data-testid="wakeup-mode-backtest"
              aria-pressed={analysisMode === "BACKTEST"}
              title={t.modeBacktestHint}
              disabled={disabled}
              onClick={() => setAnalysisMode("BACKTEST")}
            >
              {t.modeBacktest}
            </button>
          </div>

          <input
            type="text"
            className="wakeup-note-input"
            data-testid="wakeup-note-input"
            value={note}
            maxLength={500}
            disabled={disabled}
            placeholder={t.notePlaceholder}
            aria-label={t.notePlaceholder}
            onChange={(e) => setNote(e.target.value)}
          />

          <button
            type="button"
            className="btn-primary btn-xs wakeup-trigger-btn"
            data-testid="wakeup-trigger-btn"
            disabled={disabled || !selection || submitting || !canTrigger}
            onClick={() => void handleTrigger()}
          >
            {submitting ? t.wakingBtn : t.wakeAiBtn}
          </button>
        </div>

        <div className="wakeup-status-cluster">
          <div
            className={`wakeup-focus-pill is-${effectiveFocus.status.toLowerCase()}`}
            data-testid="wakeup-focus-status"
            data-status={effectiveFocus.status}
          >
            <span className="wakeup-focus-prefix">{t.focusLabel}:</span>
            {activeWakeup ? (
              <>
                <span className={`wakeup-source-tag is-${activeWakeup.source.toLowerCase()}`}>
                  {t.sourceLabels[activeWakeup.source]}
                </span>
                <span className="wakeup-lifecycle-tag">
                  {t.statusLabels[activeWakeup.status]}
                </span>
                <span className="wakeup-mode-tag">
                  {localizeAnalysisMode(activeWakeup.analysisMode, locale)}
                </span>
                <span className="wakeup-focus-anchor">
                  {localizeWakeupMessage(activeWakeup.anchor.label, locale, pluginHelpers)}
                </span>
                {activeWakeup.batchHits && activeWakeup.batchHits.length > 1 && (
                  <span
                    className="wakeup-batch-badge"
                    data-testid="wakeup-focus-batch-badge"
                  >
                    {t.batchWakeupBadge(activeWakeup.batchHits.length)}
                  </span>
                )}
                {activeWakeup.suppressedCount !== undefined && activeWakeup.suppressedCount > 0 && (
                  <span className="wakeup-suppressed-badge">
                    {t.suppressedWakeupBadge(activeWakeup.suppressedCount)}
                  </span>
                )}
              </>
            ) : (
              <span className="wakeup-focus-idle">{t.focusIdle}</span>
            )}
          </div>

          <button
            type="button"
            className={`btn-secondary btn-xs wakeup-history-btn${historyOpen ? " is-active" : ""}`}
            data-testid="wakeup-history-toggle"
            aria-expanded={historyOpen}
            onClick={() => {
              setHistoryOpen((prev) => !prev);
              setWebhookOpen(false);
            }}
          >
            {t.historyToggle(effectiveWakeups.length)}
          </button>

          <button
            type="button"
            className={`btn-secondary btn-xs wakeup-webhook-btn${webhookEnabled ? " is-enabled" : ""}`}
            data-testid="wakeup-webhook-btn"
            aria-expanded={webhookOpen}
            onClick={() => {
              setWebhookOpen((prev) => !prev);
              setHistoryOpen(false);
            }}
          >
            <span>{t.webhookBtn}:</span>
            <strong data-testid="wakeup-webhook-status">
              {webhookEnabled ? t.webhookOn : t.webhookOff}
            </strong>
          </button>
        </div>
      </div>

      {activeWakeup?.note && activeWakeup.note !== activeWakeup.anchor.label && (
        <div className="wakeup-focus-note-line" data-testid="wakeup-focus-note">
          <span className="wakeup-long-text">
            {localizeWakeupMessage(activeWakeup.note, locale, pluginHelpers)}
          </span>
          {activeWakeup.analysisMode === "BACKTEST" && (
            <span className="wakeup-cutoff-chip">
              {t.cutoffLabel}: {formatLocalDateTimeMinute(activeWakeup.cutoffTs)}
            </span>
          )}
        </div>
      )}

      {feedback && (
        <div
          className={`wakeup-feedback-banner is-${feedback.tone}`}
          role={feedback.tone === "error" ? "alert" : "status"}
          data-testid={
            feedback.tone === "offline"
              ? "wakeup-offline-guidance"
              : "wakeup-feedback-banner"
          }
        >
          <span className="wakeup-feedback-text">{feedback.message}</span>
          {feedback.tone === "offline" && (
            <div className="wakeup-feedback-actions">
              <button
                type="button"
                className="btn-secondary btn-xs"
                data-testid="wakeup-toggle-webhook-from-guidance"
                onClick={() => setWebhookOpen(true)}
              >
                {t.webhookBtn}
              </button>
              {onOpenConnectModal && (
                <button
                  type="button"
                  className="btn-secondary btn-xs"
                  data-testid="wakeup-open-connect-btn"
                  onClick={onOpenConnectModal}
                >
                  {t.openConnectBtn}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {webhookOpen && (
        <div className="wakeup-drawer-panel" data-testid="wakeup-webhook-panel">
          <WebhookConfigSection
            locale={locale}
            gatewayClient={gatewayClient}
            webhookState={effectiveWebhook}
            onWebhookStateChange={(next) => {
              setLocalWebhookState(next);
              onWebhookStateChange?.(next);
            }}
            onSaveWebhookConfig={onSetWebhookConfig}
            compact
          />
        </div>
      )}

      {historyOpen && (
        <div className="wakeup-drawer-panel wakeup-history-panel" data-testid="wakeup-history-panel">
          <div className="wakeup-history-head">
            <strong>{t.historyTitle}</strong>
            {activeWakeup && (
              <button
                type="button"
                className="btn-secondary btn-xs"
                data-testid="wakeup-clear-focus-btn"
                onClick={() => void handleClearFocus()}
              >
                {t.clearFocusBtn}
              </button>
            )}
          </div>
          {effectiveWakeups.length === 0 ? (
            <div className="wakeup-empty-list" data-testid="wakeup-empty-list">
              {t.emptyWakeups}
            </div>
          ) : (
            <div className="wakeup-history-list">
              {effectiveWakeups.map((item) => (
                <div
                  key={item.wakeupId}
                  className={`wakeup-history-item is-${item.status.toLowerCase()}`}
                  data-testid={`wakeup-item-${item.wakeupId}`}
                >
                  <div className="wakeup-history-item-meta">
                    <span className={`wakeup-source-tag is-${item.source.toLowerCase()}`}>
                      {t.sourceLabels[item.source]}
                    </span>
                    <span className="wakeup-lifecycle-tag">{t.statusLabels[item.status]}</span>
                    <span className="wakeup-mode-tag">
                      {localizeAnalysisMode(item.analysisMode, locale)}
                    </span>
                    <span className="mono-small">{item.instrumentId}</span>
                    <span className="mono-small">{item.timeframe}</span>
                    <span className="wakeup-history-ts">
                      {formatLocalDateTimeMinute(item.createdTs)}
                    </span>
                  </div>
                  <div className="wakeup-history-item-body">
                    <span className="wakeup-long-text">
                      {localizeWakeupMessage(item.anchor.label, locale, pluginHelpers)}
                    </span>
                    {item.note && item.note !== item.anchor.label && (
                      <p className="wakeup-history-note wakeup-long-text">
                        {localizeWakeupMessage(item.note, locale, pluginHelpers)}
                      </p>
                    )}
                    {item.batchHits && item.batchHits.length > 0 && (
                      <div
                        className="wakeup-batch-hits"
                        data-testid={`wakeup-batch-hits-${item.wakeupId}`}
                      >
                        {item.batchHits.length > 1 && (
                          <span className="wakeup-batch-badge">
                            {t.batchWakeupBadge(item.batchHits.length)}
                          </span>
                        )}
                        {item.suppressedCount !== undefined && item.suppressedCount > 0 && (
                          <span className="wakeup-suppressed-badge">
                            {t.suppressedWakeupBadge(item.suppressedCount)}
                          </span>
                        )}
                        {item.batchHits.map((hit) => (
                          <button
                            key={hit.triggerId}
                            type="button"
                            className="snapshot-link-btn wakeup-batch-hit-chip"
                            data-testid={`wakeup-batch-hit-${hit.snapshotId}`}
                            onClick={() => void onInspectSnapshot?.(hit.snapshotId)}
                          >
                            {hit.instrumentId} @ {hit.triggerPrice}
                          </button>
                        ))}
                      </div>
                    )}
                    {item.resultSummary && (
                      <div
                        className="wakeup-history-summary"
                        data-testid={`wakeup-summary-${item.wakeupId}`}
                      >
                        <strong className="wakeup-history-summary-label">
                          {t.resultSummaryLabel}:
                        </strong>{" "}
                        <span className="wakeup-long-text">{item.resultSummary}</span>
                      </div>
                    )}
                    {(item.closedWithoutConclusion || item.conclusionId) && (
                      <div className="wakeup-history-item-meta">
                        {item.closedWithoutConclusion && (
                          <span
                            className="kind-badge"
                            data-testid={`wakeup-no-conclusion-${item.wakeupId}`}
                          >
                            {t.closedWithoutConclusionBadge}
                          </span>
                        )}
                        {item.conclusionId && (
                          <span className="mono-small">#{item.conclusionId}</span>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="wakeup-history-item-actions">
                    {onInspectSnapshot && (
                      <button
                        type="button"
                        className="btn-secondary btn-xs"
                        onClick={() => void onInspectSnapshot(item.snapshotId)}
                      >
                        {t.inspectSnapshotBtn}
                      </button>
                    )}
                    {item.status !== "COMPLETED" && (
                      <button
                        type="button"
                        className="btn-secondary btn-xs"
                        data-testid={`wakeup-complete-btn-${item.wakeupId}`}
                        onClick={() => void handleMarkCompleted(item.wakeupId)}
                      >
                        {t.markCompletedBtn}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
