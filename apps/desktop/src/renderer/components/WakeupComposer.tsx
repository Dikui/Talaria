import { useEffect, useRef, useState } from "react";
import type {
  AnalysisMode,
  ExecutionAccountMode,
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

export interface WakeupFeedback {
  readonly tone: "ok" | "offline" | "error";
  readonly message: string;
  readonly wakeupId?: string;
  readonly clipboardOk: boolean;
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

function makePluginHelpers(locale: WorkbenchLocale, plugins?: readonly PluginDescriptor[]) {
  return {
    localizePluginName: (pluginId: string) => {
      const matched = plugins?.find((p) => p.manifest.id === pluginId);
      return localizePluginDisplayName(locale, pluginId, matched?.manifest.displayName ?? pluginId);
    },
    localizeSignalLabel: (signalName: string) => localizePluginSignalLabel(locale, signalName),
  };
}

export interface WakeupHistoryListProps {
  readonly locale: WorkbenchLocale;
  readonly wakeups: readonly WakeupEvent[];
  readonly activeWakeup: WakeupEvent | null;
  readonly onClearFocus?: () => Promise<void> | void;
  readonly onMarkCompleted?: (wakeupId: string) => Promise<void> | void;
  readonly onInspectSnapshot?: (snapshotId: string) => Promise<void> | void;
  readonly plugins?: readonly PluginDescriptor[];
}

export function WakeupHistoryList({
  locale,
  wakeups,
  activeWakeup,
  onClearFocus,
  onMarkCompleted,
  onInspectSnapshot,
  plugins,
}: WakeupHistoryListProps) {
  const t = getWorkbenchMessages(locale).wakeup;
  const pluginHelpers = makePluginHelpers(locale, plugins);

  return (
    <div className="wakeup-drawer-panel wakeup-history-panel" data-testid="wakeup-history-panel">
      <div className="wakeup-history-head">
        <strong>{t.historyTitle}</strong>
        {activeWakeup && onClearFocus && (
          <button
            type="button"
            className="btn-secondary btn-xs"
            data-testid="wakeup-clear-focus-btn"
            onClick={() => void onClearFocus()}
          >
            {t.clearFocusBtn}
          </button>
        )}
      </div>
      {wakeups.length === 0 ? (
        <div className="wakeup-empty-list" data-testid="wakeup-empty-list">
          {t.emptyWakeups}
        </div>
      ) : (
        <div className="wakeup-history-list">
          {wakeups.map((item) => (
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
                {item.status !== "COMPLETED" && onMarkCompleted && (
                  <button
                    type="button"
                    className="btn-secondary btn-xs"
                    data-testid={`wakeup-complete-btn-${item.wakeupId}`}
                    onClick={() => void onMarkCompleted(item.wakeupId)}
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
  );
}

export interface WakeupPickBannerProps {
  readonly locale: WorkbenchLocale;
  readonly pickKind: "single" | "range";
  readonly pickMode: WakeupPickMode;
  readonly selection: ChartWakeupSelection | null;
  readonly onPickKindChange: (kind: "single" | "range") => void;
  readonly onClearSelection: () => void;
  readonly onDone: () => void;
  readonly onCancel: () => void;
}

export function WakeupPickBanner({
  locale,
  pickKind,
  pickMode,
  selection,
  onPickKindChange,
  onClearSelection,
  onDone,
  onCancel,
}: WakeupPickBannerProps) {
  const t = getWorkbenchMessages(locale).wakeup;
  const effectiveKind = pickMode === "single" || pickMode === "range" ? pickMode : pickKind;

  return (
    <div
      className="task-banner is-pick wakeup-task-banner"
      data-testid="wakeup-pick-banner"
      role="status"
    >
      <div className="task-banner-info wakeup-task-banner-info">
        <span className="task-banner-badge is-pick wakeup-task-kind">{t.pickBannerBadge}</span>

        <div
          className="wakeup-pick-selector"
          role="group"
          aria-label={t.pickModeLabel}
          data-testid="wakeup-pick-selector"
        >
          <button
            type="button"
            className={`wakeup-pick-btn is-single${effectiveKind === "single" ? " is-active" : ""}`}
            data-testid="wakeup-single-mode-btn"
            aria-pressed={pickMode === "single"}
            title={t.pickModeSingleHint}
            onClick={() => onPickKindChange("single")}
          >
            {t.pickModeSingle}
          </button>
          <button
            type="button"
            className={`wakeup-pick-btn is-range${effectiveKind === "range" ? " is-active" : ""}`}
            data-testid="wakeup-range-mode-btn"
            aria-pressed={pickMode === "range"}
            title={t.pickModeRangeHint}
            onClick={() => onPickKindChange("range")}
          >
            {t.pickModeRange}
          </button>
        </div>

        <span className="wakeup-task-hint">
          {effectiveKind === "range" ? t.pickBannerHintRange : t.pickBannerHintSingle}
        </span>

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
            <span className="wakeup-selection-hint">{t.pickBannerEmpty}</span>
          )}
        </div>
      </div>

      <div className="task-banner-actions wakeup-task-banner-actions">
        <button
          type="button"
          className="btn-primary btn-xs task-banner-btn"
          data-testid="wakeup-pick-done-btn"
          onClick={onDone}
        >
          {t.pickDoneBtn}
        </button>
        <button
          type="button"
          className="btn-secondary btn-xs task-banner-btn"
          data-testid="wakeup-pick-cancel-btn"
          onClick={onCancel}
        >
          {t.cancelBtn}
        </button>
      </div>
    </div>
  );
}

export interface ActiveWakeupBannerProps {
  readonly locale: WorkbenchLocale;
  readonly activeWakeup: WakeupEvent | null;
  readonly onInspectSnapshot?: (snapshotId: string) => Promise<void> | void;
  readonly onClearFocus: () => Promise<void> | void;
  readonly plugins?: readonly PluginDescriptor[];
}

export function ActiveWakeupBanner({
  locale,
  activeWakeup,
  onInspectSnapshot,
  onClearFocus,
  plugins,
}: ActiveWakeupBannerProps) {
  if (!activeWakeup || activeWakeup.status === "COMPLETED") {
    return null;
  }

  const t = getWorkbenchMessages(locale).wakeup;
  const pluginHelpers = makePluginHelpers(locale, plugins);
  const hasSeparateNote = Boolean(
    activeWakeup.note && activeWakeup.note !== activeWakeup.anchor.label,
  );

  return (
    <div
      className="task-banner is-wakeup wakeup-task-banner is-active-wakeup"
      data-testid="wakeup-active-banner"
      data-status={activeWakeup.status}
      role="status"
    >
      <div className="task-banner-info wakeup-task-banner-info">
        <span className="task-banner-badge is-wakeup wakeup-task-kind is-wake">
          {t.activeBannerBadge}
        </span>
        <span className={`wakeup-source-tag is-${activeWakeup.source.toLowerCase()}`}>
          {t.sourceLabels[activeWakeup.source]}
        </span>
        <span className="wakeup-lifecycle-tag">{t.statusLabels[activeWakeup.status]}</span>
        <span className="wakeup-mode-tag">
          {localizeAnalysisMode(activeWakeup.analysisMode, locale)}
        </span>
        <span className="wakeup-focus-anchor">
          {localizeWakeupMessage(activeWakeup.anchor.label, locale, pluginHelpers)}
        </span>
        {hasSeparateNote && (
          <span className="wakeup-focus-note wakeup-long-text" data-testid="wakeup-focus-note">
            {localizeWakeupMessage(activeWakeup.note!, locale, pluginHelpers)}
          </span>
        )}
        {activeWakeup.analysisMode === "BACKTEST" && (
          <span className="wakeup-cutoff-chip">
            {t.cutoffLabel}: {formatLocalDateTimeMinute(activeWakeup.cutoffTs)}
          </span>
        )}
      </div>

      <div className="task-banner-actions wakeup-task-banner-actions">
        {onInspectSnapshot && (
          <button
            type="button"
            className="btn-secondary btn-xs task-banner-btn"
            data-testid="wakeup-active-inspect-snapshot-btn"
            onClick={() => void onInspectSnapshot(activeWakeup.snapshotId)}
          >
            {t.inspectSnapshotBtn}
          </button>
        )}
        <button
          type="button"
          className="btn-secondary btn-xs task-banner-btn"
          data-testid="wakeup-active-clear-focus-btn"
          onClick={() => void onClearFocus()}
        >
          {t.clearFocusBtn}
        </button>
      </div>
    </div>
  );
}

export interface WakeupComposerPopoverProps {
  readonly open: boolean;
  readonly locale: WorkbenchLocale;
  readonly theme: "dark" | "light";
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly latestBarTs: number | null;
  readonly accountMode?: ExecutionAccountMode | null;
  readonly selection: ChartWakeupSelection | null;
  readonly analysisMode: AnalysisMode;
  readonly note: string;
  readonly feedback: WakeupFeedback | null;
  readonly acknowledgedMismatchKey: string | null;
  readonly disabled?: boolean;
  readonly gatewayClient: TalariaGatewayClient;
  readonly externalAgentActivity?: ExternalAgentActivitySummary | null;
  readonly wakeupFocus?: WakeupFocusState;
  readonly recentWakeups?: readonly WakeupEvent[];
  readonly webhookState?: WebhookState | null;
  readonly onAnalysisModeChange: (mode: AnalysisMode) => void;
  readonly onNoteChange: (note: string) => void;
  readonly onFeedbackChange: (feedback: WakeupFeedback | null) => void;
  readonly onAcknowledgeMismatch: (key: string) => void;
  readonly onStartPick: () => void;
  readonly onClearSelection: () => void;
  readonly onClose: (restoreFocus: boolean) => void;
  readonly onSentOnline?: (wakeup: WakeupEvent, message: string) => void;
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

export function WakeupComposerPopover({
  open,
  locale,
  theme,
  instrumentId,
  timeframe,
  latestBarTs,
  accountMode = null,
  selection,
  analysisMode,
  note,
  feedback,
  acknowledgedMismatchKey,
  disabled = false,
  gatewayClient,
  externalAgentActivity,
  wakeupFocus,
  recentWakeups,
  webhookState,
  onAnalysisModeChange,
  onNoteChange,
  onFeedbackChange,
  onAcknowledgeMismatch,
  onStartPick,
  onClearSelection,
  onClose,
  onSentOnline,
  onWakeupStateUpdated,
  onWebhookStateChange,
  onTriggerWakeup,
  onClearFocus,
  onUpdateWakeupStatus,
  onSetWebhookConfig,
  onOpenConnectModal,
  onInspectSnapshot,
  plugins,
}: WakeupComposerPopoverProps) {
  const t = getWorkbenchMessages(locale).wakeup;
  const pluginHelpers = makePluginHelpers(locale, plugins);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const submittingRef = useRef<boolean>(false);
  const [historyOpen, setHistoryOpen] = useState<boolean>(false);
  const [webhookOpen, setWebhookOpen] = useState<boolean>(false);
  const [localWebhookState, setLocalWebhookState] = useState<WebhookState | null>(null);
  const noteInputRef = useRef<HTMLTextAreaElement | null>(null);
  const pickStartBtnRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const effectiveWakeups = recentWakeups ?? [];
  const effectiveFocus = wakeupFocus ?? {
    status: "IDLE" as const,
    activeWakeup: null,
    waitingCount: 0,
  };
  const effectiveWebhook = webhookState !== undefined ? webhookState : localWebhookState;
  const webhookEnabled = effectiveWebhook?.config.enabled ?? false;
  const isExternalAiOnline =
    externalAgentActivity?.status === "online" &&
    (externalAgentActivity.activeClientCount ?? 0) > 0;
  const canTrigger = Boolean(onTriggerWakeup || gatewayClient.triggerWakeup);

  const hasChartMismatch = Boolean(
    selection &&
      ((selection.instrumentId && instrumentId && selection.instrumentId !== instrumentId) ||
        (selection.timeframe && timeframe && selection.timeframe !== timeframe)),
  );
  const mismatchKey = selection
    ? `${selection.instrumentId}|${selection.timeframe}|${instrumentId}|${timeframe}`
    : "";
  const mismatchConfirmed = Boolean(hasChartMismatch && acknowledgedMismatchKey === mismatchKey);
  const unconfirmedMismatch = hasChartMismatch && !mismatchConfirmed;
  const originLabel = selection
    ? `${selection.instrumentId || instrumentId} · ${selection.timeframe || timeframe}`
    : "";

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose(true);
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    if (popoverRef.current?.contains(document.activeElement)) return;
    if (selection) {
      noteInputRef.current?.focus();
    } else {
      pickStartBtnRef.current?.focus();
    }
  }, [open]);

  if (!open) return null;

  const handleTrigger = async () => {
    if (!selection || submittingRef.current || disabled || !canTrigger || unconfirmedMismatch) {
      return;
    }
    submittingRef.current = true;
    setSubmitting(true);
    onFeedbackChange(null);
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

      if (!onTriggerWakeup && onWakeupStateUpdated) {
        const nextFocus: WakeupFocusState = {
          status: result.wakeup.status,
          activeWakeup: result.wakeup,
          waitingCount: result.wakeup.status === "WAITING_AGENT" ? 1 : 0,
        };
        onWakeupStateUpdated(nextFocus, result.wakeup);
      }

      if (!isExternalAiOnline) {
        // Offline: keep composer open and preserve draft so user can copy/enable webhook.
        onFeedbackChange({
          tone: "offline",
          message: clipboardOk
            ? t.offlineGuidance
            : `${t.offlineGuidance} (${t.clipboardFallbackNotice})`,
          wakeupId: result.wakeup.wakeupId,
          clipboardOk,
        });
      } else {
        const okMessage = `${t.onlineSuccess(result.wakeup.wakeupId, result.webhookQueued)} ${
          clipboardOk ? t.clipboardCopiedSuffix : t.clipboardFallbackNotice
        }`;
        if (!clipboardOk) {
          onFeedbackChange({
            tone: "ok",
            message: okMessage,
            wakeupId: result.wakeup.wakeupId,
            clipboardOk: false,
          });
        } else {
          onNoteChange("");
          onFeedbackChange(null);
          onSentOnline?.(result.wakeup, okMessage);
        }
      }
    } catch (err) {
      // Failure: keep composer open and preserve draft.
      onFeedbackChange({
        tone: "error",
        message: err instanceof Error ? err.message : String(err),
        clipboardOk: false,
      });
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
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
      await gatewayClient.updateWakeupStatus(wakeupId, {
        status: "COMPLETED",
        closeWithoutConclusion: true,
      });
    }
  };

  const sendDisabled =
    disabled || !selection || submitting || !canTrigger || unconfirmedMismatch;
  const sendDisabledTitle = !selection
    ? t.sendDisabledNoAnchor
    : unconfirmedMismatch
      ? t.sendDisabledMismatch
      : disabled
        ? t.triggerDisabledTooltip
        : undefined;

  return (
    <div
      ref={popoverRef}
      className={`wakeup-composer-popover theme-${theme}`}
      data-testid="wakeup-composer-popover"
      data-theme={theme}
      data-locale={locale}
      role="dialog"
      aria-modal="false"
      aria-label={t.composerTitle}
    >
      <div className="wakeup-composer-head">
        <strong className="wakeup-composer-title">
          <span className="wakeup-sparkle-glyph" aria-hidden="true">✦</span>
          <span>{t.composerTitle}</span>
        </strong>
        <button
          type="button"
          className="wakeup-composer-close"
          data-testid="wakeup-composer-close-btn"
          aria-label={t.closeBtnAria}
          onClick={() => onClose(true)}
        >
          ×
        </button>
      </div>

      <div className="wakeup-composer-row">
        <span className="wakeup-composer-label">{t.targetLabel}</span>
        <div className="wakeup-composer-field wakeup-target-value" data-testid="wakeup-target-market">
          <span className="mono-small">{instrumentId} · {timeframe}</span>
          <span className="wakeup-muted-inline">({t.targetCurrentChartHint})</span>
        </div>
      </div>

      <div className="wakeup-composer-row">
        <span className="wakeup-composer-label">{t.anchorLabel}</span>
        <div className="wakeup-composer-field">
          {selection ? (
            <div className="wakeup-selection-pill has-selection" data-testid="wakeup-selection-pill">
              <span className="wakeup-anchor-badge">{getAnchorTypeBadge(selection, t)}</span>
              <span className="wakeup-anchor-label">{selection.anchor.label}</span>
              <button
                type="button"
                className="btn-secondary btn-xs"
                data-testid="wakeup-repick-btn"
                disabled={disabled}
                onClick={onStartPick}
              >
                {t.repickBtn}
              </button>
              <button
                type="button"
                className="wakeup-clear-btn"
                data-testid="wakeup-clear-selection-btn"
                aria-label={t.clearSelectionBtn}
                onClick={onClearSelection}
              >
                ×
              </button>
            </div>
          ) : (
            <div className="wakeup-anchor-empty-row">
              <button
                ref={pickStartBtnRef}
                type="button"
                className="btn-secondary btn-xs"
                data-testid="wakeup-pick-start-btn"
                disabled={disabled}
                onClick={onStartPick}
              >
                {t.pickOnChartBtn}
              </button>
              <span className="wakeup-muted-inline">{t.rightClickHint}</span>
            </div>
          )}
        </div>
      </div>

      {hasChartMismatch && !mismatchConfirmed && (
        <div
          className="wakeup-mismatch-banner"
          role="alert"
          data-testid="wakeup-mismatch-banner"
        >
          <span className="wakeup-long-text">{t.mismatchBanner(originLabel)}</span>
          <div className="wakeup-feedback-actions">
            <button
              type="button"
              className="btn-secondary btn-xs"
              data-testid="wakeup-mismatch-repick-btn"
              onClick={onStartPick}
            >
              {t.repickBtn}
            </button>
            <button
              type="button"
              className="btn-secondary btn-xs"
              data-testid="wakeup-keep-original-btn"
              onClick={() => onAcknowledgeMismatch(mismatchKey)}
            >
              {t.keepOriginalChartBtn}
            </button>
          </div>
        </div>
      )}

      {mismatchConfirmed && (
        <div className="wakeup-origin-confirmed" data-testid="wakeup-origin-confirmed">
          {t.originalChartBoundNotice(originLabel)}
        </div>
      )}

      <div className="wakeup-composer-row">
        <span className="wakeup-composer-label">{t.scopeLabel}</span>
        <div className="wakeup-composer-field">
          <div
            className="wakeup-mode-selector"
            role="group"
            aria-label={t.scopeLabel}
            data-testid="wakeup-mode-selector"
          >
            <button
              type="button"
              className={`wakeup-mode-btn${analysisMode === "LIVE" ? " is-active" : ""}`}
              data-testid="wakeup-mode-live"
              aria-pressed={analysisMode === "LIVE"}
              title={t.modeLiveHint}
              disabled={disabled}
              onClick={() => onAnalysisModeChange("LIVE")}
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
              onClick={() => onAnalysisModeChange("BACKTEST")}
            >
              {t.modeBacktest}
            </button>
          </div>
        </div>
      </div>

      <div className="wakeup-composer-row is-top">
        <label className="wakeup-composer-label" htmlFor="wakeup-note-textarea">
          {t.intentLabel}
        </label>
        <div className="wakeup-composer-field">
          <textarea
            ref={noteInputRef}
            id="wakeup-note-textarea"
            className="wakeup-note-textarea"
            data-testid="wakeup-note-input"
            rows={2}
            value={note}
            maxLength={500}
            disabled={disabled}
            placeholder={t.notePlaceholder}
            aria-label={t.notePlaceholder}
            onChange={(e) => onNoteChange(e.target.value)}
          />
        </div>
      </div>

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
          <div className="wakeup-feedback-actions">
            {feedback.tone === "offline" && (
              <>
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
              </>
            )}
            <button
              type="button"
              className="btn-secondary btn-xs"
              data-testid="wakeup-feedback-dismiss-btn"
              onClick={() => onFeedbackChange(null)}
            >
              {t.dismissFeedbackBtn}
            </button>
          </div>
        </div>
      )}

      <div className="wakeup-composer-actions">
        {accountMode ? (
          <span className="wakeup-account-row" data-testid="wakeup-account-mode-note">
            {t.accountModeIndependent(t.accountModeLabels[accountMode])}
          </span>
        ) : (
          <span />
        )}
        <div className="wakeup-composer-action-btns">
          <button
            type="button"
            className="btn-secondary btn-xs"
            data-testid="wakeup-composer-cancel-btn"
            onClick={() => onClose(true)}
          >
            {t.cancelBtn}
          </button>
          <button
            type="button"
            className="btn-primary btn-xs wakeup-trigger-btn"
            data-testid="wakeup-trigger-btn"
            disabled={sendDisabled}
            title={sendDisabledTitle}
            onClick={() => void handleTrigger()}
          >
            {submitting ? t.wakingBtn : t.sendBtn}
          </button>
        </div>
      </div>

      <div className="wakeup-composer-footer">
        <div className="wakeup-composer-footer-bar">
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
            {t.allRecordsBtn(effectiveWakeups.length)}
          </button>
        </div>

        {!historyOpen && !webhookOpen && effectiveWakeups.length > 0 && (
          <div className="wakeup-recent-list" data-testid="wakeup-recent-summary">
            <span className="wakeup-recent-heading">{t.recentTitle}</span>
            {effectiveWakeups.slice(0, 3).map((item) => (
              <div key={item.wakeupId} className="wakeup-recent-item">
                <span className={`wakeup-source-tag is-${item.source.toLowerCase()}`}>
                  {t.sourceLabels[item.source]}
                </span>
                <span className="wakeup-recent-label wakeup-long-text">
                  {localizeWakeupMessage(item.anchor.label, locale, pluginHelpers)}
                </span>
                <span className="wakeup-recent-status">
                  {item.closedWithoutConclusion
                    ? t.activeBannerNoConclusion
                    : t.statusLabels[item.status]}
                </span>
              </div>
            ))}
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
          <WakeupHistoryList
            locale={locale}
            wakeups={effectiveWakeups}
            activeWakeup={effectiveFocus.activeWakeup}
            onClearFocus={onClearFocus}
            onMarkCompleted={handleMarkCompleted}
            onInspectSnapshot={onInspectSnapshot}
            plugins={plugins}
          />
        )}
      </div>
    </div>
  );
}
