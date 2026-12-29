import { matchesOverlayView, type OverlayView } from "../chart/overlay-lifecycle.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Bell, Languages, Monitor, Moon, RefreshCw, Settings, Sun } from "lucide-react";
import {
  DEFAULT_DESKTOP_NOTIFICATION_CONFIG,
  NOOP_HEALTH_READER,
  OUTPUT_SOURCES,
  TIMEFRAMES,
  assertDecimalStr,
  resolveAlertStatus,
  type AgentReplayDecisionInput,
  type AgentReplayRequest,
  type AgentReplaySessionRecord,
  type AgentReplaySessionSummary,
  type AlertRule,
  type AlertTriggerEvent,
  type AnalysisConclusion,
  type AnalysisConclusionExportFormat,
  type AnalysisConclusionExportResult,
  type AnalysisConclusionListFilter,
  type AuditRecord,
  type BacktestJobRecord,
  type BacktestJobSummary,
  type BacktestReport,
  type BacktestRequest,
  type BarRecord,
  type ChartOverlay,
  type ClearViewingCacheResult,
  type ContractType,
  type CoreEvent,
  type CoreIndicatorPoint,
  type CreateDownloadJobInput,
  type DecimalStr,
  type DeleteArchivedDatasetResult,
  type DerivativeKind,
  type DerivativeRecord,
  type DesktopNotificationConfig,
  type DownloadJob,
  type DynamicCandidatePool,
  type EvidenceSnapshot,
  type ExecutionIntervention,
  type ExecutionInterventionReceipt,
  type FeedConnectionMode,
  type FeedStreamStatus,
  type IncrementalSyncResult,
  type IndicatorOperand,
  type Instrument,
  type LedgerTransfer,
  type LocalDatasetSummary,
  type MarketBriefing,
  type MarketTickerSnapshot,
  type NotificationDomain,
  type ObservationWatchlist,
  type OutputSource,
  type PluginInstanceDescriptor,
  type PluginSeriesRenderMeta,
  type PointInTimeView,
  type PositionRound,
  type ProposalDraft,
  type ReconciliationReport,
  type ResearchScanJobRecord,
  type ResearchScanJobRequest,
  type ResearchScanJobSummary,
  type ScannerConfig,
  type SetWebhookConfigInput,
  type SizingDecision,
  type SizingPreviewRequest,
  type SnapshotReplayPayload,
  type SubAccountConfig,
  type SubAccountSummary,
  type SystemAnomalyRecord,
  type SystemHealthSummary,
  type SystemTradingMode,
  type SystemTradingModeInterval,
  type Timeframe,
  type TradeJournalEntry,
  type TradeJournalSummary,
  type TradePlanPayload,
  TradePlanPayloadSchema,
  type TriggerWakeupInput,
  type TriggerWakeupResult,
  type UpdateScannerConfigInput,
  type UpdateWakeupStatusInput,
  type VenueDataCapability,
  type VenueDescriptor,
  type ViewingCacheStats,
  type WakeupEvent,
  type WakeupFocusState,
  type WatchlistAlertBatchEvent,
  type WatchlistAlertRule,
  type WebhookState,
} from "@talaria/types";
import type {
  DesktopDaemonStatus,
  DesktopNotificationPanel,
  DesktopNotificationTarget,
} from "../shared/bridge.js";
import {
  buildDesktopNotificationPayload,
  createNotificationDedupState,
  type NotificationDedupState,
} from "../shared/notification-payload.js";
import { DataDownloadsModal } from "./components/DataDownloadsModal.js";
import { LedgerJournalWorkspace } from "./components/LedgerJournalWorkspace.js";
import { NotificationSettingsModal } from "./components/NotificationSettingsModal.js";
import { ExternalAiConnectModal } from "./components/ExternalAiConnectModal.js";
import { FloatingMiniBar } from "./components/FloatingMiniBar.js";
import { GlobalExceptionBannerStack } from "./components/GlobalExceptionBannerStack.js";
import { StrategyLabWorkspace } from "./components/StrategyLabWorkspace.js";
import {
  SystemHealthPanel,
  computeStatusbarHealthIndicator,
} from "./components/SystemHealthPanel.js";
import { TalariaLogoMark } from "./components/TalariaLogoMark.js";
import { VelaWorkbenchHost, type VelaWorkbenchHostProps } from "./components/VelaWorkbenchHost.js";
import { WorkbenchTooltipLayer } from "./components/WorkbenchTooltipLayer.js";
import {
  OVERLAY_KIND_GROUP_MAP,
  WorkbenchContext,
  type ChartPaneReplayBinding,
  type CreateAlertRuleInput,
  type IndicatorAlertPrefill,
  type OverlayKindFilterGroup,
  type PendingTrajectoryFocus,
  type PluginConfigToggleUpdate,
  type SnapshotReplayTriggerMeta,
  type WatchlistAlertPrefill,
  type SystemModeActionResult,
  type WorkbenchContextValue,
  type WorkbenchTheme,
  type StrategyLabMode,
  type WorkbenchWorkspaceMode,
} from "./context/WorkbenchContext.js";
import {
  computeTailLagSummary,
  detectOhlcvBarGaps,
  formatCompactDuration,
  mergeDerivativeRecords,
  summarizeUpstreamFeedHealth,
  upsertLiveDerivativeRecord,
} from "./lib/chart-telemetry.js";
import {
  formatLocalMinuteLabel,
  formatReadableDecimal,
} from "./lib/format.js";
import {
  GatewayHttpError,
  type DeactivateOverlayResponse,
  type ExternalAgentActivitySummary,
  type HumanOverlayEditInput,
  type ImpactedOverlayAlertInfo,
  type PatchWatchlistPayload,
  type PluginDescriptor,
  type ReviewDraftOptions,
  type TalariaGatewayClient,
  type UpsertWatchlistAlertPayload,
  type WsConnectionStatus,
} from "./lib/gateway-client.js";
import {
  formatSubAccountModeLabel,
  formatSubAccountOptionLabel,
  getWorkbenchMessages,
  localizeHealthAnomalyMessage,
  localizeSubAccountDisplayName,
  persistLocalePreference,
  resolveInitialLocale,
  syncDocumentLocale,
  type WorkbenchLocale,
} from "./lib/i18n.js";

const ALL_KIND_GROUPS: readonly OverlayKindFilterGroup[] = [
  "KEY_LEVEL",
  "MARKET_STRUCTURE",
  "TRENDLINE",
  "CHANNEL",
  "ANNOTATION",
  "DRAWING",
];

const INITIAL_CHART_BARS = 200;
const HISTORY_PAGE_BARS = 300;
const MAX_COMPUTE_STATE_BARS = 2000;

interface ActiveMarket {
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
}

const DEFAULT_MARKET: ActiveMarket = {
  instrumentId: "BINANCE:BTC-USDT-PERP",
  timeframe: "1h",
};

interface MarketRuntimeState {
  readonly loading: boolean;
  readonly loadingMoreHistory: boolean;
  readonly hasMoreHistory: boolean;
  readonly loadedMarket: ActiveMarket | null;
  readonly bars: readonly BarRecord[];
  readonly seriesByPlugin: Readonly<Record<string, readonly CoreIndicatorPoint[]>>;
  readonly seriesMetaByPlugin: Readonly<
    Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>>
  >;
  readonly overlays: readonly ChartOverlay[];
  readonly latestDerivatives: Readonly<Partial<Record<DerivativeKind, DerivativeRecord>>>;
  readonly derivatives: readonly DerivativeRecord[];
  readonly lastPluginCutoffTs?: Readonly<Record<string, number>>;
}

interface ReplayRuntimeState extends ChartPaneReplayBinding {
  readonly briefings: readonly MarketBriefing[];
  readonly bars: readonly BarRecord[];
  readonly seriesByPlugin: Readonly<Record<string, readonly CoreIndicatorPoint[]>>;
  readonly seriesMetaByPlugin: Readonly<
    Record<string, Readonly<Record<string, PluginSeriesRenderMeta>>>
  >;
  readonly overlays: readonly ChartOverlay[];
  readonly triggerOverlay: ChartOverlay | null;
  readonly latestDerivatives: Readonly<Partial<Record<DerivativeKind, DerivativeRecord>>>;
  readonly derivatives: readonly DerivativeRecord[];
}

function resolveReplayMarkerBar(
  sortedBars: readonly BarRecord[],
  triggerTs?: number,
): BarRecord | null {
  if (sortedBars.length === 0) return null;
  if (triggerTs === undefined) {
    return sortedBars[sortedBars.length - 1] ?? null;
  }
  const exactEvent = sortedBars.find((b) => b.tsEvent === triggerTs);
  if (exactEvent) return exactEvent;
  const exactAvailable = sortedBars.find((b) => b.tsAvailable === triggerTs);
  if (exactAvailable) return exactAvailable;
  let latestPrior: BarRecord | null = null;
  for (const b of sortedBars) {
    if (b.tsEvent <= triggerTs) {
      latestPrior = b;
    } else {
      break;
    }
  }
  return latestPrior ?? sortedBars[sortedBars.length - 1] ?? null;
}

function buildReplayState(
  payload: SnapshotReplayPayload,
  previousInstrumentId: string,
  previousTimeframe: Timeframe,
  triggerMeta?: SnapshotReplayTriggerMeta,
  locale: WorkbenchLocale = "zh-CN",
): ReplayRuntimeState {
  const sortedBars = [...payload.bars].sort((a, b) => a.tsEvent - b.tsEvent);
  const latestDerivatives: Partial<Record<DerivativeKind, DerivativeRecord>> = {};
  for (const rec of payload.derivatives) {
    const prev = latestDerivatives[rec.kind];
    if (!prev || rec.tsEvent >= prev.tsEvent) {
      latestDerivatives[rec.kind] = rec;
    }
  }
  const markerBar = resolveReplayMarkerBar(sortedBars, triggerMeta?.triggerTs);
  const markerTs = markerBar?.tsEvent ?? null;
  const markerPrice = triggerMeta?.triggerPrice ?? markerBar?.close ?? null;
  const fallbackTriggerLabel =
    locale === "zh-CN" ? `触发价 @ ${markerPrice}` : `Trigger @ ${markerPrice}`;
  const triggerOverlay: ChartOverlay | null =
    markerTs !== null && markerPrice !== null
      ? {
          overlayId: `replay-trigger:${payload.snapshot.snapshotId}`,
          instrumentId: payload.snapshot.instrumentId,
          timeframe: payload.snapshot.timeframe,
          kind: "annotation",
          source: "SCRIPT",
          title: triggerMeta?.triggerLabel ?? fallbackTriggerLabel,
          geometry: {
            kind: "annotation",
            anchor: { ts: markerTs, price: markerPrice },
            text: fallbackTriggerLabel,
          },
          lineage: [],
          snapshotId: payload.snapshot.snapshotId,
          createdTs: payload.snapshot.cutoffTs,
          updatedTs: payload.snapshot.cutoffTs,
          active: true,
        }
      : null;

  return {
    snapshot: payload.snapshot,
    parameterSource: payload.parameterSource,
    ...(payload.pluginWarnings !== undefined ? { pluginWarnings: payload.pluginWarnings } : {}),
    ...(triggerMeta !== undefined ? { triggerMeta } : {}),
    markerTs,
    previousInstrumentId,
    previousTimeframe,
    bars: sortedBars,
    seriesByPlugin: payload.seriesByPlugin,
    seriesMetaByPlugin: payload.seriesMetaByPlugin,
    overlays: payload.overlays,
    briefings: payload.briefings ?? [],
    triggerOverlay,
    latestDerivatives,
    derivatives: payload.derivatives ?? [],
  };
}

function buildReplayFilteredOverlays(
  replay: ReplayRuntimeState,
  activeSources: readonly OutputSource[],
  activeKindGroups: readonly OverlayKindFilterGroup[],
): ChartOverlay[] {
  const filtered = filterOverlays(replay.overlays, activeSources, activeKindGroups);
  return replay.triggerOverlay ? [...filtered, replay.triggerOverlay] : filtered;
}

function upsertSystemAnomalyList(
  prev: readonly SystemAnomalyRecord[],
  nextAnomaly: SystemAnomalyRecord,
): readonly SystemAnomalyRecord[] {
  const idx = prev.findIndex((item) => item.anomalyId === nextAnomaly.anomalyId);
  const next = idx >= 0
    ? prev.map((item, i) => (i === idx ? nextAnomaly : item))
    : [nextAnomaly, ...prev];
  return [...next]
    .sort((a, b) => {
      if (a.status !== b.status) {
        return a.status === "active" ? -1 : 1;
      }
      return b.lastSeenTs - a.lastSeenTs;
    })
    .slice(0, 500);
}

const EMPTY_MARKET_RUNTIME_STATE: MarketRuntimeState = {
  loading: true,
  loadingMoreHistory: false,
  hasMoreHistory: true,
  loadedMarket: null,
  bars: [],
  seriesByPlugin: {},
  seriesMetaByPlugin: {},
  overlays: [],
  latestDerivatives: {},
  derivatives: [],
  lastPluginCutoffTs: {},
};

function isFreshPluginEvaluation(
  cur: MarketRuntimeState,
  event: Extract<CoreEvent, { readonly type: "plugin.evaluated" }>,
): boolean {
  if (!Number.isFinite(event.cutoffTs)) {
    return false;
  }
  if (
    cur.loadedMarket !== null &&
    (cur.loadedMarket.instrumentId !== event.instrumentId ||
      cur.loadedMarket.timeframe !== event.timeframe)
  ) {
    return false;
  }
  const lastBar = cur.bars[cur.bars.length - 1];
  let lastClosedAvailableTs = 0;
  for (let i = cur.bars.length - 1; i >= 0; i -= 1) {
    if (cur.bars[i]!.isClosed !== false) {
      lastClosedAvailableTs = cur.bars[i]!.tsAvailable;
      break;
    }
  }
  const latestBarFloorTs = Math.max(lastBar?.tsEvent ?? 0, lastClosedAvailableTs);
  const existingSeries = cur.seriesByPlugin[event.pluginId];
  const lastSeriesTs =
    existingSeries && existingSeries.length > 0
      ? existingSeries[existingSeries.length - 1]!.tsEvent
      : 0;
  const prevCutoffTs = cur.lastPluginCutoffTs?.[event.pluginId] ?? 0;
  const minAllowedCutoffTs = Math.max(latestBarFloorTs, lastSeriesTs, prevCutoffTs);
  return event.cutoffTs >= minAllowedCutoffTs;
}

function filterOverlays(
  overlays: readonly ChartOverlay[],
  activeSources: readonly OutputSource[],
  activeKindGroups: readonly OverlayKindFilterGroup[],
): ChartOverlay[] {
  const allowedKinds = new Set(
    activeKindGroups.flatMap((group) => OVERLAY_KIND_GROUP_MAP[group]),
  );
  return overlays.filter(
    (ov) => ov.active && activeSources.includes(ov.source) && allowedKinds.has(ov.kind),
  );
}

function ignoresOlderWakeup(current: WakeupEvent | undefined, incoming: WakeupEvent) {
  if (!current || current.wakeupId !== incoming.wakeupId) return false;
  const rank = { WAITING_AGENT: 0, READ_BY_AGENT: 1, COMPLETED: 2 };
  return rank[current.status] > rank[incoming.status] ||
    (rank[current.status] === rank[incoming.status] && current.updatedTs >= incoming.updatedTs);
}

function pickLatestWebhookState(
  prev: WebhookState | null,
  next: WebhookState | null,
): WebhookState | null {
  if (!next) return prev;
  if (prev && prev.config.updatedTs > next.config.updatedTs) {
    return prev;
  }
  return next;
}

export interface VersionedSelectionState<T> {
  readonly value: T | null;
  readonly appliedSeq: number;
}

export function pickLatestScannerConfig(
  prev: ScannerConfig | null,
  next: ScannerConfig | null,
  options?: { readonly incomingSeq?: number; readonly appliedSeq?: number },
): ScannerConfig | null {
  if (!next) return prev;
  if (!prev) return next;
  if (next.updatedTs > prev.updatedTs) return next;
  if (next.updatedTs < prev.updatedTs) return prev;
  if (
    options?.incomingSeq !== undefined &&
    options?.appliedSeq !== undefined &&
    options.incomingSeq < options.appliedSeq
  ) {
    return prev;
  }
  return next;
}

export function pickLatestCandidatePool(
  prev: DynamicCandidatePool | null,
  next: DynamicCandidatePool | null,
  options?: { readonly incomingSeq?: number; readonly appliedSeq?: number },
): DynamicCandidatePool | null {
  if (!next) return prev;
  if (!prev) return next;
  if (next.refreshedTs > prev.refreshedTs) return next;
  if (next.refreshedTs < prev.refreshedTs) return prev;
  if (next.config.updatedTs > prev.config.updatedTs) return next;
  if (next.config.updatedTs < prev.config.updatedTs) return prev;
  if (
    options?.incomingSeq !== undefined &&
    options?.appliedSeq !== undefined &&
    options.incomingSeq < options.appliedSeq
  ) {
    return prev;
  }
  return next;
}

export function applyVersionedScannerConfig(
  state: VersionedSelectionState<ScannerConfig>,
  incoming: ScannerConfig | null,
  incomingSeq: number,
): VersionedSelectionState<ScannerConfig> {
  if (!incoming) return state;
  const picked = pickLatestScannerConfig(state.value, incoming, {
    incomingSeq,
    appliedSeq: state.appliedSeq,
  });
  if (picked === state.value) {
    return state;
  }
  return {
    value: picked,
    appliedSeq: Math.max(state.appliedSeq, incomingSeq),
  };
}

export function applyVersionedCandidatePool(
  state: VersionedSelectionState<DynamicCandidatePool>,
  incoming: DynamicCandidatePool | null,
  incomingSeq: number,
): VersionedSelectionState<DynamicCandidatePool> {
  if (!incoming) return state;
  const picked = pickLatestCandidatePool(state.value, incoming, {
    incomingSeq,
    appliedSeq: state.appliedSeq,
  });
  if (picked === state.value) {
    return state;
  }
  return {
    value: picked,
    appliedSeq: Math.max(state.appliedSeq, incomingSeq),
  };
}

export function upsertWatchlistAlertInList(
  prev: readonly WatchlistAlertRule[],
  rule: WatchlistAlertRule,
  deactivatedVersions?: ReadonlyMap<string, number>,
): readonly WatchlistAlertRule[] {
  const deactivatedTs = deactivatedVersions?.get(rule.watchlistAlertId);
  if (deactivatedTs !== undefined && rule.updatedTs <= deactivatedTs) {
    return prev.filter((item) => item.watchlistAlertId !== rule.watchlistAlertId);
  }
  const existing = prev.find((item) => item.watchlistAlertId === rule.watchlistAlertId);
  if (existing && existing.updatedTs > rule.updatedTs) {
    return prev;
  }
  if (rule.status === "deactivated") {
    return prev.filter((item) => item.watchlistAlertId !== rule.watchlistAlertId);
  }
  const idx = prev.findIndex((item) => item.watchlistAlertId === rule.watchlistAlertId);
  if (idx >= 0) {
    const next = [...prev];
    next[idx] = rule;
    return next;
  }
  return [rule, ...prev];
}

export function mergeWatchlistAlertsList(
  prev: readonly WatchlistAlertRule[],
  incoming: readonly WatchlistAlertRule[],
  deactivatedVersions?: ReadonlyMap<string, number>,
): readonly WatchlistAlertRule[] {
  let next: readonly WatchlistAlertRule[] = prev;
  for (const rule of incoming) {
    next = upsertWatchlistAlertInList(next, rule, deactivatedVersions);
  }
  return next;
}

export function reconcileAuthoritativeWatchlistAlerts(
  prev: readonly WatchlistAlertRule[],
  incoming: readonly WatchlistAlertRule[],
  deactivatedVersions?: ReadonlyMap<string, number>,
): readonly WatchlistAlertRule[] {
  const prevById = new Map<string, WatchlistAlertRule>();
  for (const item of prev) {
    prevById.set(item.watchlistAlertId, item);
  }
  const result: WatchlistAlertRule[] = [];
  for (const rule of incoming) {
    const deactivatedTs = deactivatedVersions?.get(rule.watchlistAlertId);
    if (deactivatedTs !== undefined && rule.updatedTs <= deactivatedTs) {
      continue;
    }
    const existing = prevById.get(rule.watchlistAlertId);
    if (existing && existing.updatedTs > rule.updatedTs) {
      if (existing.status !== "deactivated") {
        result.push(existing);
      }
      continue;
    }
    if (rule.status !== "deactivated") {
      result.push(rule);
    }
  }
  return result;
}

export function upsertWatchlistInList(
  prev: readonly ObservationWatchlist[],
  watchlist: ObservationWatchlist,
  deactivatedVersions?: ReadonlyMap<string, number>,
): readonly ObservationWatchlist[] {
  const deactivatedTs = deactivatedVersions?.get(watchlist.watchlistId);
  if (deactivatedTs !== undefined && watchlist.updatedTs <= deactivatedTs) {
    return prev.filter((item) => item.watchlistId !== watchlist.watchlistId);
  }
  const existing = prev.find((item) => item.watchlistId === watchlist.watchlistId);
  if (existing && existing.updatedTs > watchlist.updatedTs) {
    return prev;
  }
  if (!watchlist.active) {
    return prev.filter((item) => item.watchlistId !== watchlist.watchlistId);
  }
  const idx = prev.findIndex((item) => item.watchlistId === watchlist.watchlistId);
  if (idx >= 0) {
    const next = [...prev];
    next[idx] = watchlist;
    return next;
  }
  return [watchlist, ...prev];
}

export function mergeWatchlistsList(
  prev: readonly ObservationWatchlist[],
  incoming: readonly ObservationWatchlist[],
  deactivatedVersions?: ReadonlyMap<string, number>,
): readonly ObservationWatchlist[] {
  let next: readonly ObservationWatchlist[] = prev;
  for (const watchlist of incoming) {
    next = upsertWatchlistInList(next, watchlist, deactivatedVersions);
  }
  return next;
}

export function reconcileAuthoritativeWatchlists(
  prev: readonly ObservationWatchlist[],
  incoming: readonly ObservationWatchlist[],
  deactivatedVersions?: ReadonlyMap<string, number>,
): readonly ObservationWatchlist[] {
  const prevById = new Map<string, ObservationWatchlist>();
  for (const item of prev) {
    prevById.set(item.watchlistId, item);
  }
  const result: ObservationWatchlist[] = [];
  for (const wl of incoming) {
    const deactivatedTs = deactivatedVersions?.get(wl.watchlistId);
    if (deactivatedTs !== undefined && wl.updatedTs <= deactivatedTs) {
      continue;
    }
    const existing = prevById.get(wl.watchlistId);
    if (existing && existing.updatedTs > wl.updatedTs) {
      if (existing.active) {
        result.push(existing);
      }
      continue;
    }
    if (wl.active) {
      result.push(wl);
    }
  }
  return result;
}

export function mergeWatchlistAlertBatches(
  prev: readonly WatchlistAlertBatchEvent[],
  incoming: readonly WatchlistAlertBatchEvent[],
  limit = 50,
): readonly WatchlistAlertBatchEvent[] {
  const byId = new Map<string, WatchlistAlertBatchEvent>();
  for (const batch of prev) {
    byId.set(batch.batchId, batch);
  }
  for (const batch of incoming) {
    byId.set(batch.batchId, batch);
  }
  return Array.from(byId.values())
    .sort((a, b) => b.windowEndedTs - a.windowEndedTs || b.batchId.localeCompare(a.batchId))
    .slice(0, Math.max(1, limit));
}

function mergeOverlays(
  persisted: readonly ChartOverlay[],
  projected: readonly ChartOverlay[],
): ChartOverlay[] {
  const byId = new Map<string, ChartOverlay>();
  for (const ov of persisted) {
    byId.set(ov.overlayId, ov);
  }
  for (const ov of projected) {
    if (!byId.has(ov.overlayId)) {
      byId.set(ov.overlayId, ov);
    }
  }
  return Array.from(byId.values());
}

function collectSupersededOverlayIds(overlays: readonly ChartOverlay[]): Set<string> {
  const ids = new Set<string>();
  for (const ov of overlays) {
    if (!ov.active) continue;
    for (const link of ov.lineage) {
      ids.add(link.parentOverlayId);
    }
  }
  return ids;
}

function reconcileOverlays(
  persisted: readonly ChartOverlay[],
  previous: readonly ChartOverlay[],
): ChartOverlay[] {
  const supersededIds = collectSupersededOverlayIds(persisted);
  const unpersistedScript = previous.filter(
    (ov) => ov.active && ov.source === "SCRIPT" && !supersededIds.has(ov.overlayId),
  );
  return mergeOverlays(persisted, unpersistedScript);
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const candidate = error as { readonly name?: unknown; readonly code?: unknown };
  return candidate.name === "AbortError" || candidate.code === "ABORT_ERR";
}

const RECOVER_MARKET_MIN_INTERVAL_MS = 5_000;
const FEED_RECOVERED_RECHECK_DELAY_MS = 1_000;
const AUTO_HEAL_DELAYS_MS = [3_000, 15_000, 45_000] as const;

export type ThemePreference = "system" | "dark" | "light";

export const THEME_PREFERENCE_STORAGE_KEY = "talaria.workbench.themePreference";

export function resolveSystemTheme(): WorkbenchTheme {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return "dark";
  }
  try {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  } catch {
    return "dark";
  }
}

export function resolveInitialThemePreference(
  explicitTheme?: WorkbenchTheme,
): ThemePreference {
  if (explicitTheme === "dark" || explicitTheme === "light") {
    return explicitTheme;
  }
  try {
    const stored = globalThis.window?.localStorage?.getItem(THEME_PREFERENCE_STORAGE_KEY);
    if (stored === "system" || stored === "dark" || stored === "light") {
      return stored;
    }
  } catch {
    // Ignore storage access restrictions
  }
  return "system";
}

export function resolveEffectiveTheme(
  preference: ThemePreference,
  systemTheme: WorkbenchTheme,
): WorkbenchTheme {
  return preference === "system" ? systemTheme : preference;
}

export function nextThemePreference(
  prev: ThemePreference,
  systemTheme: WorkbenchTheme = resolveSystemTheme(),
): ThemePreference {
  if (systemTheme === "dark") {
    if (prev === "system") return "light";
    if (prev === "light") return "dark";
    return "system";
  }
  if (prev === "system") return "dark";
  if (prev === "dark") return "light";
  return "system";
}

export function persistThemePreference(preference: ThemePreference): void {
  try {
    globalThis.window?.localStorage?.setItem(THEME_PREFERENCE_STORAGE_KEY, preference);
  } catch {
    // Ignore storage access restrictions
  }
}

export interface AppProps {
  readonly gatewayClient: TalariaGatewayClient;
  readonly initialKeepDaemonOnClose?: boolean;
  readonly initialLocale?: WorkbenchLocale;
  readonly initialTheme?: WorkbenchTheme;
  readonly canMountWorkspace?: VelaWorkbenchHostProps["canMountWorkspace"];
  readonly createWorkspace?: VelaWorkbenchHostProps["createWorkspace"];
}

export function App({
  gatewayClient,
  initialKeepDaemonOnClose = true,
  initialLocale,
  initialTheme,
  canMountWorkspace,
  createWorkspace,
}: AppProps) {
  const [activeMarket, setActiveMarket] = useState<ActiveMarket>(DEFAULT_MARKET);
  const [marketData, setMarketData] = useState<MarketRuntimeState>(EMPTY_MARKET_RUNTIME_STATE);
  const [venues, setVenues] = useState<readonly VenueDescriptor[]>([]);
  const [venueCapabilities, setVenueCapabilities] = useState<readonly VenueDataCapability[]>([]);
  const [instruments, setInstruments] = useState<readonly Instrument[]>([]);
  const [downloadsOpen, setDownloadsOpen] = useState<boolean>(false);
  const [downloadPreselectInstrument, setDownloadPreselectInstrument] = useState<Instrument | null>(
    null,
  );
  const [themePreference, setThemePreference] = useState<ThemePreference>(() =>
    resolveInitialThemePreference(initialTheme),
  );
  const [systemTheme, setSystemTheme] = useState<WorkbenchTheme>(() => resolveSystemTheme());
  const theme: WorkbenchTheme = resolveEffectiveTheme(themePreference, systemTheme);
  const hasMacosTitleBarInset =
    typeof window !== "undefined" && Boolean(window.talariaBridge?.macosTitleBarInset);
  const [isWindowFullScreen, setIsWindowFullScreen] = useState<boolean>(false);
  const [isChartFullscreen, setIsChartFullscreen] = useState<boolean>(false);
  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return false;
    }
    try {
      return window.matchMedia("(max-width: 639px)").matches;
    } catch {
      return false;
    }
  });
  const [alertsUnreadCount, setAlertsUnreadCount] = useState<number>(0);
  const [locale, setLocaleState] = useState<WorkbenchLocale>(() =>
    resolveInitialLocale(initialLocale),
  );
  const messages = useMemo(() => getWorkbenchMessages(locale), [locale]);
  const [wsStatus, setWsStatus] = useState<WsConnectionStatus>("disconnected");
  const [systemMode, setSystemMode] = useState<SystemTradingMode>("ANALYSIS_ONLY");
  const [stopRequestState, setStopRequestState] = useState<
    "idle" | "pending" | "unconfirmed" | "locked"
  >("idle");
  const stopInFlightRef = useRef(false);
  const [unlockDialogOpen, setUnlockDialogOpen] = useState(false);
  const [unlockPending, setUnlockPending] = useState(false);
  const [unlockError, setUnlockError] = useState<string | null>(null);
  const unlockTriggerRef = useRef<HTMLElement | null>(null);
  const unlockCancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const [subAccounts, setSubAccounts] = useState<readonly SubAccountConfig[]>([]);
  const [activeSubAccountId, setActiveSubAccountId] = useState<string>("paper-default");
  const activeSubAccountIdRef = useRef<string>(activeSubAccountId);
  activeSubAccountIdRef.current = activeSubAccountId;
  const executionRefreshSeqRef = useRef(0);
  const [accountSummary, setAccountSummary] = useState<SubAccountSummary | null>(null);
  const [executionRounds, setExecutionRounds] = useState<readonly PositionRound[]>([]);
  const [ledgerTransfers, setLedgerTransfers] = useState<readonly LedgerTransfer[]>([]);
  const [tradeJournalEntries, setTradeJournalEntries] = useState<readonly TradeJournalEntry[]>([]);
  const [tradeJournalSummary, setTradeJournalSummary] = useState<TradeJournalSummary | null>(null);
  const [reconciliationReports, setReconciliationReports] = useState<
    readonly ReconciliationReport[]
  >([]);
  const [activeBacktestReplay, setActiveBacktestReplay] = useState<BacktestReport | null>(null);
  const activeBacktestReplayRef = useRef<BacktestReport | null>(null);
  activeBacktestReplayRef.current = activeBacktestReplay;
  const [inBarReplay, setInBarReplay] = useState<boolean>(false);
  const inBarReplayRef = useRef<boolean>(false);
  inBarReplayRef.current = inBarReplay;
  const replayExiterRef = useRef<(() => Promise<void>) | null>(null);
  const externalReplayLockSetterRef = useRef<((locked: boolean) => void) | null>(null);
  const snapshotInspectSeqRef = useRef<number>(0);
  const replayTransitionEpochRef = useRef<number>(0);
  const replayIntentEpochRef = useRef<number>(0);
  const [replayTransitionPhase, setReplayTransitionPhase] = useState<
    "idle" | "entering" | "exiting"
  >("idle");
  const replayTransitionPhaseRef = useRef<"idle" | "entering" | "exiting">("idle");
  const [snapshotBridgePhase, setSnapshotBridgePhase] = useState<
    "idle" | "entering" | "active" | "exiting"
  >("idle");
  const snapshotBridgePhaseRef = useRef<"idle" | "entering" | "active" | "exiting">("idle");
  const [replayExitFailedLock, setReplayExitFailedLock] = useState<boolean>(false);
  const replayExitFailedLockRef = useRef<boolean>(false);
  const [activeWorkspaceMode, setActiveWorkspaceMode] = useState<WorkbenchWorkspaceMode>("trade");
  const [activeLabMode, setActiveLabMode] = useState<StrategyLabMode>("deterministic");
  const [systemHealth, setSystemHealth] = useState<SystemHealthSummary>(() =>
    NOOP_HEALTH_READER.getSummary(),
  );
  const [systemAnomalies, setSystemAnomalies] = useState<readonly SystemAnomalyRecord[]>([]);
  const [systemHealthPanelOpen, setSystemHealthPanelOpen] = useState<boolean>(false);
  const [notificationSettingsOpen, setNotificationSettingsOpen] = useState<boolean>(false);
  const [externalAiConnectOpen, setExternalAiConnectOpen] = useState<boolean>(false);
  const [externalAgentActivity, setExternalAgentActivity] =
    useState<ExternalAgentActivitySummary | null>(null);
  const openExternalAiConnect = useCallback(() => {
    setExternalAiConnectOpen(true);
  }, []);
  const [keepDaemonOnClose, setKeepDaemonOnClose] = useState<boolean>(
    initialKeepDaemonOnClose,
  );
  const [daemonStatus, setDaemonStatus] = useState<DesktopDaemonStatus>({
    state: "running",
    restartAttempts: 0,
  });
  const [lastNotificationTarget, setLastNotificationTarget] =
    useState<DesktopNotificationTarget | null>(null);
  const [desktopNotificationConfig, setDesktopNotificationConfig] =
    useState<DesktopNotificationConfig>(DEFAULT_DESKTOP_NOTIFICATION_CONFIG);
  const desktopNotificationConfigRef = useRef<DesktopNotificationConfig>(
    desktopNotificationConfig,
  );
  desktopNotificationConfigRef.current = desktopNotificationConfig;
  const localeRef = useRef<WorkbenchLocale>(locale);
  localeRef.current = locale;
  const foregroundDedupRef = useRef<NotificationDedupState>(createNotificationDedupState());
  const [foregroundToasts, setForegroundToasts] = useState<
    readonly {
      readonly id: string;
      readonly domain: NotificationDomain;
      readonly title: string;
      readonly body: string;
      readonly target: DesktopNotificationTarget;
      readonly createdTs: number;
    }[]
  >([]);
  const toastTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const [aiUnreadCount, setAiUnreadCount] = useState<number>(0);
  const clearAiUnreadCount = useCallback(() => {
    setAiUnreadCount(0);
  }, []);
  const dismissForegroundToast = useCallback((id: string) => {
    const timer = toastTimersRef.current.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      toastTimersRef.current.delete(id);
    }
    setForegroundToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);
  const pushForegroundToast = useCallback(
    (event: CoreEvent) => {
      const payload = buildDesktopNotificationPayload(
        event,
        localeRef.current,
        foregroundDedupRef.current,
        {
          nowTs: Date.now(),
          recordNotification: true,
          config: desktopNotificationConfigRef.current,
        },
      );
      if (!payload) return;
      if (payload.domain === "ai_updates") {
        setAiUnreadCount((count) => count + 1);
      }
      const id = `${payload.target.kind}:${payload.target.eventId}`;
      const existingTimer = toastTimersRef.current.get(id);
      if (existingTimer !== undefined) {
        clearTimeout(existingTimer);
      }
      const timer = setTimeout(() => {
        toastTimersRef.current.delete(id);
        setForegroundToasts((prev) => prev.filter((item) => item.id !== id));
      }, 6_000);
      toastTimersRef.current.set(id, timer);
      setForegroundToasts((prev) =>
        [
          {
            id,
            domain: payload.domain,
            title: payload.title,
            body: payload.body,
            target: payload.target,
            createdTs: Date.now(),
          },
          ...prev.filter((item) => item.id !== id),
        ].slice(0, 3),
      );
    },
    [],
  );
  useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [drawingNotice, setDrawingNotice] = useState<string | null>(null);
  const drawingNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showDrawingNotice = useCallback((message: string) => {
    setDrawingNotice(message);
    if (drawingNoticeTimerRef.current !== null) {
      clearTimeout(drawingNoticeTimerRef.current);
    }
    drawingNoticeTimerRef.current = setTimeout(() => {
      setDrawingNotice(null);
      drawingNoticeTimerRef.current = null;
    }, 4000);
  }, []);

  useEffect(() => {
    return () => {
      if (drawingNoticeTimerRef.current !== null) {
        clearTimeout(drawingNoticeTimerRef.current);
      }
    };
  }, []);

  const [pinnedCollectors, setPinnedCollectors] = useState<readonly string[]>([]);
  const [watchlists, setWatchlists] = useState<readonly ObservationWatchlist[]>([]);
  const watchlistsVersionRef = useRef<number>(0);
  const deactivatedWatchlistVersionsRef = useRef<Map<string, number>>(new Map());
  const [feedStatuses, setFeedStatuses] = useState<readonly FeedStreamStatus[]>([]);
  const [downloadJobs, setDownloadJobs] = useState<readonly DownloadJob[]>([]);
  const [localDatasets, setLocalDatasets] = useState<readonly LocalDatasetSummary[]>([]);
  const [viewingCacheStats, setViewingCacheStats] = useState<ViewingCacheStats | null>(null);
  const knownDownloadJobIdsRef = useRef<Set<string>>(new Set());
  const [activeSources, setActiveSources] = useState<readonly OutputSource[]>([
    ...OUTPUT_SOURCES,
  ]);
  const [overlayView, setOverlayView] = useState<OverlayView>({});
  const [activeKindGroups, setActiveKindGroups] = useState<readonly OverlayKindFilterGroup[]>([
    ...ALL_KIND_GROUPS,
  ]);
  const [plugins, setPlugins] = useState<readonly PluginDescriptor[]>([]);
  const [briefings, setBriefings] = useState<readonly MarketBriefing[]>([]);
  const [briefingsIncludeArchived, setBriefingsIncludeArchived] = useState<boolean>(false);
  const briefingsIncludeArchivedRef = useRef<boolean>(false);
  briefingsIncludeArchivedRef.current = briefingsIncludeArchived;
  const [conclusions, setConclusions] = useState<readonly AnalysisConclusion[]>([]);
  const [conclusionsTotalCount, setConclusionsTotalCount] = useState<number>(0);
  const [conclusionsNextCursor, setConclusionsNextCursor] = useState<number | null>(null);
  const [conclusionsLoading, setConclusionsLoading] = useState<boolean>(false);
  const activeConclusionsFilterRef = useRef<AnalysisConclusionListFilter>({});
  const [systemModeIntervals, setSystemModeIntervals] = useState<
    readonly SystemTradingModeInterval[]
  >([]);
  const [focusedConclusionId, setFocusedConclusionId] = useState<string | null>(null);
  const [pendingTrajectoryFocus, setPendingTrajectoryFocus] =
    useState<PendingTrajectoryFocus | null>(null);
  const trajectoryFocusSeqRef = useRef<number>(0);
  const [editingDraftId, setEditingDraftId] = useState<string>();
  const [allDrafts, setDrafts] = useState<readonly ProposalDraft[]>([]);
  const drafts = useMemo(() => allDrafts.filter(d => {
    if (d.kind !== "trade_plan") return true;
    const parsed = TradePlanPayloadSchema.safeParse(d.payload);
    return parsed.success && (parsed.data.subAccountId ?? "paper-default") === activeSubAccountId;
  }), [allDrafts, activeSubAccountId]);
  const draftFetchSeq = useRef(0);
  const [alerts, setAlerts] = useState<readonly AlertRule[]>([]);
  const [triggers, setTriggers] = useState<readonly AlertTriggerEvent[]>([]);
  const [snapshots, setSnapshots] = useState<readonly EvidenceSnapshot[]>([]);
  const [freezingSnapshot, setFreezingSnapshot] = useState(false);
  const [audits, setAudits] = useState<readonly AuditRecord[]>([]);
  const [inspectedSnapshot, setInspectedSnapshot] = useState<EvidenceSnapshot | null>(null);
  const [focusedReplay, setFocusedReplay] = useState<ReplayRuntimeState | null>(null);
  const focusedReplayRef = useRef<ReplayRuntimeState | null>(null);
  focusedReplayRef.current = focusedReplay;
  const isReplayLocked =
    Boolean(focusedReplay) ||
    inBarReplay ||
    Boolean(activeBacktestReplay) ||
    replayTransitionPhase !== "idle" ||
    snapshotBridgePhase !== "idle" ||
    replayExitFailedLock;
  const isReplayLockedRef = useRef<boolean>(false);
  isReplayLockedRef.current = isReplayLocked;
  const isAnyReplayActive = isReplayLocked;
  const isAnyReplayActiveRef = isReplayLockedRef;

  const isReplayLockedNow = useCallback(
    () =>
      Boolean(focusedReplayRef.current) ||
      inBarReplayRef.current ||
      Boolean(activeBacktestReplayRef.current) ||
      replayTransitionPhaseRef.current !== "idle" ||
      snapshotBridgePhaseRef.current !== "idle" ||
      replayExitFailedLockRef.current,
    [],
  );

  const bumpReplayIntentEpoch = useCallback(() => {
    const next = ++replayIntentEpochRef.current;
    replayTransitionEpochRef.current += 1;
    snapshotInspectSeqRef.current = next;
    return next;
  }, []);

  const syncExternalReplayLock = useCallback(() => {
    const locked = isReplayLockedNow();
    isReplayLockedRef.current = locked;
    externalReplayLockSetterRef.current?.(locked);
    return locked;
  }, [isReplayLockedNow]);

  const handleRegisterExternalReplayLock = useCallback(
    (setLocked: (locked: boolean) => void) => {
      externalReplayLockSetterRef.current = setLocked;
      setLocked(isReplayLockedNow());
      return () => {
        if (externalReplayLockSetterRef.current === setLocked) {
          externalReplayLockSetterRef.current = null;
        }
      };
    },
    [isReplayLockedNow],
  );

  const setReplayTransitionPhaseSync = useCallback(
    (phase: "idle" | "entering" | "exiting") => {
      replayTransitionPhaseRef.current = phase;
      setReplayTransitionPhase(phase);
      syncExternalReplayLock();
    },
    [syncExternalReplayLock],
  );

  const setReplayExitFailedLockSync = useCallback(
    (locked: boolean) => {
      replayExitFailedLockRef.current = locked;
      setReplayExitFailedLock(locked);
      syncExternalReplayLock();
    },
    [syncExternalReplayLock],
  );
  const [indicatorAlertPrefill, setIndicatorAlertPrefill] =
    useState<IndicatorAlertPrefill | null>(null);
  const indicatorAlertPrefillSeqRef = useRef<number>(0);
  const [scannerConfig, setScannerConfig] = useState<ScannerConfig | null>(null);
  const scannerConfigStateRef = useRef<VersionedSelectionState<ScannerConfig>>({
    value: null,
    appliedSeq: 0,
  });
  const scannerConfigReqSeqRef = useRef<number>(0);
  const [candidatePool, setCandidatePool] = useState<DynamicCandidatePool | null>(null);
  const candidatePoolStateRef = useRef<VersionedSelectionState<DynamicCandidatePool>>({
    value: null,
    appliedSeq: 0,
  });
  const candidatePoolReqSeqRef = useRef<number>(0);
  const [marketTickers, setMarketTickers] = useState<readonly MarketTickerSnapshot[]>([]);
  const [watchlistAlerts, setWatchlistAlerts] = useState<readonly WatchlistAlertRule[]>([]);
  const watchlistAlertsVersionRef = useRef<number>(0);
  const deactivatedWatchlistAlertVersionsRef = useRef<Map<string, number>>(new Map());
  const marketTickersReqSeqRef = useRef<number>(0);
  const marketTickersAppliedSeqRef = useRef<number>(0);
  const commitScannerConfig = useCallback(
    (incoming: ScannerConfig | null, incomingSeq?: number): void => {
      if (!incoming) return;
      const prevState = scannerConfigStateRef.current;
      const nextState = applyVersionedScannerConfig(
        prevState,
        incoming,
        incomingSeq ?? prevState.appliedSeq,
      );
      if (nextState !== prevState) {
        scannerConfigStateRef.current = nextState;
        setScannerConfig(nextState.value);
      }
    },
    [],
  );
  const commitCandidatePool = useCallback(
    (incoming: DynamicCandidatePool | null, incomingSeq?: number): void => {
      if (!incoming) return;
      const prevState = candidatePoolStateRef.current;
      const nextState = applyVersionedCandidatePool(
        prevState,
        incoming,
        incomingSeq ?? prevState.appliedSeq,
      );
      if (nextState !== prevState) {
        candidatePoolStateRef.current = nextState;
        setCandidatePool(nextState.value);
      }
    },
    [],
  );
  const [watchlistAlertBatches, setWatchlistAlertBatches] = useState<
    readonly WatchlistAlertBatchEvent[]
  >([]);
  const [watchlistAlertPrefill, setWatchlistAlertPrefill] =
    useState<WatchlistAlertPrefill | null>(null);
  const watchlistAlertPrefillSeqRef = useRef<number>(0);
  const chartIndicatorInstancesGetterRef = useRef<
    (() => readonly PluginInstanceDescriptor[]) | null
  >(null);
  const [wakeupFocus, setWakeupFocus] = useState<WakeupFocusState>({
    status: "IDLE",
    activeWakeup: null,
    waitingCount: 0,
  });
  const [recentWakeups, setRecentWakeups] = useState<readonly WakeupEvent[]>([]);
  const [webhookState, setWebhookState] = useState<WebhookState | null>(null);

  const [settingsMenuOpen, setSettingsMenuOpen] = useState<boolean>(false);
  const settingsRef = useRef<HTMLDivElement | null>(null);

  const instrumentId = activeMarket.instrumentId;
  const timeframe = activeMarket.timeframe;
  const {
    loading,
    loadingMoreHistory,
    hasMoreHistory,
    bars,
    seriesByPlugin,
    seriesMetaByPlugin,
    overlays,
    latestDerivatives,
    derivatives,
  } = marketData;
  const loadedMarket = marketData.loadedMarket ?? activeMarket;

  const activeMarketRef = useRef(activeMarket);
  activeMarketRef.current = activeMarket;
  const marketReqSeqRef = useRef<number>(0);
  const marketAbortRef = useRef<AbortController | null>(null);
  const velaLoadedBarsRef = useRef<
    Map<string, { readonly bars: readonly BarRecord[]; readonly receivedAt: number }>
  >(new Map());
  const loadedMarketRef = useRef<ActiveMarket | null>(null);
  const marketLoadingRef = useRef<boolean>(marketData.loading);
  marketLoadingRef.current = marketData.loading;
  const marketLoadingMoreRef = useRef<boolean>(marketData.loadingMoreHistory);
  marketLoadingMoreRef.current = marketData.loadingMoreHistory;
  const marketBarsRef = useRef<readonly BarRecord[]>(marketData.bars);
  marketBarsRef.current = marketData.bars;
  const historyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const focusMetaSeqRef = useRef<number>(0);
  const bootstrappedRef = useRef<boolean>(false);
  const bootstrappedClientRef = useRef<TalariaGatewayClient | null>(null);
  const lastAutoRefreshAtRef = useRef(0);
  const lastHiddenAtRef = useRef<number | null>(null);
  const hasWsConnectedRef = useRef(false);
  const prevWsStatusRef = useRef<WsConnectionStatus | null>(null);
  const recoverMarketInFlightRef = useRef(false);
  const lastRecoverMarketAtRef = useRef(0);
  const prevFeedModeByKeyRef = useRef<Map<string, FeedConnectionMode>>(new Map());
  const hadAbnormalFeedModeByKeyRef = useRef<Set<string>>(new Set());
  const feedRecoveredTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoHealAttemptsRef = useRef<{ key: string; attempts: number }>({ key: "", attempts: 0 });
  const pendingAutoHealDelayRef = useRef<number | null>(null);
  const autoHealDeferCountRef = useRef(0);
  const focusedAnomalyRef = useRef<{
    instrumentId: string;
    timeframe: Timeframe;
    barCount: number;
    latestBarTs: number | null;
    isDemoMode: boolean;
    hasGap: boolean;
    hasRecentGap: boolean;
    hasLag: boolean;
    feedMode: FeedConnectionMode | undefined;
    geoBlocked: boolean;
  }>({
    instrumentId: DEFAULT_MARKET.instrumentId,
    timeframe: DEFAULT_MARKET.timeframe,
    barCount: 0,
    latestBarTs: null,
    isDemoMode: false,
    hasGap: false,
    hasRecentGap: false,
    hasLag: false,
    feedMode: undefined,
    geoBlocked: false,
  });
  const recoverFocusedMarketRef = useRef<
    (
      reason: "ws_reconnect" | "online" | "visibility" | "feed_recovered" | "auto_heal",
      options?: { readonly force?: boolean },
    ) => Promise<{
      readonly status: "executed" | "skipped_busy" | "skipped_blocked" | "skipped_cooldown";
      readonly retryAfterMs?: number;
    }>
  >(async () => ({ status: "skipped_busy" }));
  const workspaceMountedRef = useRef<boolean>(false);
  const navigatorRef = useRef<
    | ((
        ts: number,
        options?: { readonly instrumentId?: string; readonly timeframe?: Timeframe },
      ) => Promise<void>)
    | null
  >(null);
  const panelNavigatorRef = useRef<((panel: DesktopNotificationPanel) => void) | null>(null);
  const chartReloaderRef = useRef<
    ((target?: { readonly instrumentId: string; readonly timeframe: Timeframe }) => Promise<void>) | null
  >(null);
  const fullscreenExitRef = useRef<(() => void) | null>(null);
  const wakeupOpenerRef = useRef<(() => void) | null>(null);
  const refreshAllRef = useRef<(() => Promise<void>) | null>(null);
  const prevDaemonStateRef = useRef<DesktopDaemonStatus["state"]>("running");

  useEffect(() => {
    return () => {
      marketAbortRef.current?.abort();
      marketAbortRef.current = null;
      if (historyTimerRef.current !== null) {
        clearTimeout(historyTimerRef.current);
        historyTimerRef.current = null;
      }
      if (feedRecoveredTimerRef.current !== null) {
        clearTimeout(feedRecoveredTimerRef.current);
        feedRecoveredTimerRef.current = null;
      }
    };
  }, []);

  const scheduleChartStateRefresh = useCallback(
    (
      targetInstrumentId: string,
      targetTimeframe: Timeframe,
      estimatedBarCount: number,
      reqSeq: number,
    ) => {
      if (historyTimerRef.current !== null) {
        clearTimeout(historyTimerRef.current);
      }
      historyTimerRef.current = setTimeout(() => {
        historyTimerRef.current = null;
        if (reqSeq !== marketReqSeqRef.current) {
          return;
        }
        const computeLimit = Math.min(
          Math.max(marketBarsRef.current.length, estimatedBarCount, INITIAL_CHART_BARS),
          MAX_COMPUTE_STATE_BARS,
        );
        const nowTs = Date.now();
        void Promise.all([
          gatewayClient.computeChartState(
            targetInstrumentId,
            targetTimeframe,
            nowTs,
            computeLimit,
          ),
          gatewayClient.listOverlays(targetInstrumentId, targetTimeframe),
        ])
          .then(([chartState, overlayList]) => {
            if (reqSeq !== marketReqSeqRef.current) {
              return;
            }
            setMarketData((cur) => ({
              ...cur,
              seriesByPlugin: chartState.seriesByPlugin,
              seriesMetaByPlugin: chartState.seriesMetaByPlugin ?? {},
              overlays: mergeOverlays(overlayList, chartState.overlays),
            }));
          })
          .catch(() => {});
      }, 250);
    },
    [gatewayClient],
  );

  useEffect(() => {
    if (!settingsMenuOpen || typeof document === "undefined") return;
    const handlePointerDown = (event: MouseEvent) => {
      if (settingsRef.current && !settingsRef.current.contains(event.target as Node)) {
        setSettingsMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSettingsMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [settingsMenuOpen]);

  const refreshLocalDatasets = useCallback(async () => {
    if (!gatewayClient.listLocalDatasets) return;
    try {
      const datasets = await gatewayClient.listLocalDatasets();
      setLocalDatasets(datasets);
    } catch {
      // Keep current snapshot if background refresh fails
    }
  }, [gatewayClient]);

  const refreshViewingCacheStats = useCallback(async () => {
    if (!gatewayClient.getViewingCacheStats) return;
    try {
      const stats = await gatewayClient.getViewingCacheStats();
      setViewingCacheStats(stats);
    } catch {
      // Keep current snapshot if background refresh fails
    }
  }, [gatewayClient]);

  const syncFallbackFocusedStream = useCallback(() => {
    if (workspaceMountedRef.current || focusedReplayRef.current) return;
    const loaded = loadedMarketRef.current;
    if (
      !loaded ||
      loaded.instrumentId !== activeMarketRef.current.instrumentId ||
      loaded.timeframe !== activeMarketRef.current.timeframe
    ) {
      return;
    }
    void gatewayClient.setFocusedStreams?.([loaded])?.catch(() => {});
  }, [gatewayClient]);

  const refreshMarketInBackground = useCallback(
    (force = false) => {
      if (!bootstrappedRef.current || focusedReplayRef.current) {
        return;
      }
      const now = Date.now();
      if (!force && now - lastAutoRefreshAtRef.current < 5_000) {
        return;
      }
      lastAutoRefreshAtRef.current = now;
      if (gatewayClient.getFeedStatuses) {
        void gatewayClient
          .getFeedStatuses()
          .then((list) => setFeedStatuses(list))
          .catch(() => {});
      }
      syncFallbackFocusedStream();

      const market = activeMarketRef.current;
      const loaded = loadedMarketRef.current;
      if (
        !loaded ||
        loaded.instrumentId !== market.instrumentId ||
        loaded.timeframe !== market.timeframe ||
        marketLoadingRef.current
      ) {
        return;
      }
      const reqSeq = marketReqSeqRef.current;
      const targetInstrumentId = market.instrumentId;
      const targetTimeframe = market.timeframe;
      void gatewayClient
        .queryBars(targetInstrumentId, targetTimeframe, now, INITIAL_CHART_BARS, true)
        .then((barsView) => {
          if (reqSeq !== marketReqSeqRef.current) {
            return;
          }
          const currentLoaded = loadedMarketRef.current;
          if (
            !currentLoaded ||
            currentLoaded.instrumentId !== targetInstrumentId ||
            currentLoaded.timeframe !== targetTimeframe
          ) {
            return;
          }
          const snapshot = marketBarsRef.current;
          const snapByTs = new Map<number, BarRecord>();
          for (const b of snapshot) {
            snapByTs.set(b.tsEvent, b);
          }
          let hasDelta = false;
          for (const b of barsView.bars) {
            if (b.instrumentId !== targetInstrumentId || b.timeframe !== targetTimeframe) {
              continue;
            }
            const existing = snapByTs.get(b.tsEvent);
            if (
              !existing ||
              (b.revision ?? 1) > (existing.revision ?? 1) ||
              (!existing.isClosed && b.isClosed) ||
              ((b.revision ?? 1) === (existing.revision ?? 1) &&
                b.tsAvailable > existing.tsAvailable)
            ) {
              hasDelta = true;
              break;
            }
          }
          const hasPotentialAux = barsView.derivatives.length > 0;
          if (!hasDelta && !hasPotentialAux) {
            return;
          }
          let auxChanged = false;
          let nextBarCount = snapshot.length;
          setMarketData((cur) => {
            const nextDerivatives = mergeDerivativeRecords(
              cur.derivatives,
              barsView.derivatives,
            );
            const derivChanged =
              nextDerivatives !== cur.derivatives &&
              (nextDerivatives.length !== cur.derivatives.length ||
                nextDerivatives.some((r, i) => r !== cur.derivatives[i]));
            if (derivChanged) {
              auxChanged = true;
            }
            if (!hasDelta && !derivChanged) {
              return cur;
            }
            let nextBars = cur.bars;
            if (hasDelta) {
              const byTs = new Map<number, BarRecord>();
              for (const b of cur.bars) {
                byTs.set(b.tsEvent, b);
              }
              for (const b of barsView.bars) {
                if (b.instrumentId !== targetInstrumentId || b.timeframe !== targetTimeframe) {
                  continue;
                }
                const existing = byTs.get(b.tsEvent);
                if (
                  !existing ||
                  (b.revision ?? 1) > (existing.revision ?? 1) ||
                  (!existing.isClosed && b.isClosed) ||
                  ((b.revision ?? 1) === (existing.revision ?? 1) &&
                    b.tsAvailable > existing.tsAvailable)
                ) {
                  byTs.set(b.tsEvent, b);
                }
              }
              nextBars = Array.from(byTs.values()).sort((a, b) => a.tsEvent - b.tsEvent);
              marketBarsRef.current = nextBars;
            }
            nextBarCount = nextBars.length;
            return {
              ...cur,
              bars: nextBars,
              derivatives: nextDerivatives,
            };
          });
          if (hasDelta || auxChanged) {
            scheduleChartStateRefresh(
              targetInstrumentId,
              targetTimeframe,
              nextBarCount,
              reqSeq,
            );
          }
        })
        .catch(() => {});
    },
    [gatewayClient, scheduleChartStateRefresh, syncFallbackFocusedStream],
  );
  const refreshMarketInBackgroundRef = useRef(refreshMarketInBackground);
  refreshMarketInBackgroundRef.current = refreshMarketInBackground;

  const setInstrumentId = useCallback((nextInstrumentId: string) => {
    if (focusedReplayRef.current) return;
    setActiveMarket((prev) => {
      if (prev.instrumentId === nextInstrumentId) return prev;
      const next = { ...prev, instrumentId: nextInstrumentId };
      activeMarketRef.current = next;
      return next;
    });
  }, []);

  const setTimeframe = useCallback((nextTimeframe: Timeframe) => {
    if (focusedReplayRef.current) return;
    setActiveMarket((prev) => {
      if (prev.timeframe === nextTimeframe) return prev;
      const next = { ...prev, timeframe: nextTimeframe };
      activeMarketRef.current = next;
      return next;
    });
  }, []);

  const syncFocusedInstrumentMeta = useCallback(
    async (targetInstrumentId: string) => {
      const seq = ++focusMetaSeqRef.current;
      try {
        const alertList = await gatewayClient.listAlertRules(targetInstrumentId);
        if (seq !== focusMetaSeqRef.current) return;
        setAlerts(alertList);
      } catch {
        // Keep existing snapshot on transient metadata error
      }
    },
    [gatewayClient],
  );

  const refreshActiveMarket = useCallback(
    async (
      targetInstrumentId: string,
      targetTimeframe: Timeframe,
      instrumentChanged: boolean,
      bypassVelaCache = false,
      limitBars = INITIAL_CHART_BARS,
    ) => {
      const effectiveLimitBars = Math.min(
        Math.max(limitBars, INITIAL_CHART_BARS),
        MAX_COMPUTE_STATE_BARS,
      );
      const reqSeq = ++marketReqSeqRef.current;
      marketAbortRef.current?.abort();
      const controller = new AbortController();
      marketAbortRef.current = controller;
      const signal = controller.signal;
      if (historyTimerRef.current !== null) {
        clearTimeout(historyTimerRef.current);
        historyTimerRef.current = null;
      }
      marketLoadingMoreRef.current = false;

      const cacheKey = `${targetInstrumentId}|${targetTimeframe}`;
      if (bypassVelaCache) {
        velaLoadedBarsRef.current.delete(cacheKey);
      }
      const cachedVelaEntry =
        workspaceMountedRef.current && !bypassVelaCache
          ? velaLoadedBarsRef.current.get(cacheKey)
          : undefined;
      const hasFreshVelaBars =
        workspaceMountedRef.current &&
        !instrumentChanged &&
        !bypassVelaCache &&
        cachedVelaEntry !== undefined &&
        Date.now() - cachedVelaEntry.receivedAt < 10_000;
      if (hasFreshVelaBars) {
        velaLoadedBarsRef.current.delete(cacheKey);
      }

      if (hasFreshVelaBars && cachedVelaEntry) {
        marketBarsRef.current = cachedVelaEntry.bars;
        marketLoadingRef.current = false;
        loadedMarketRef.current = {
          instrumentId: targetInstrumentId,
          timeframe: targetTimeframe,
        };
        setMarketData((cur) => ({
          ...cur,
          bars: cachedVelaEntry.bars,
          loadedMarket: {
            instrumentId: targetInstrumentId,
            timeframe: targetTimeframe,
          },
          seriesByPlugin: {},
          overlays: [],
          lastPluginCutoffTs: {},
          loading: false,
          loadingMoreHistory: false,
          hasMoreHistory: true,
        }));
      } else {
        marketLoadingRef.current = true;
        setMarketData((cur) => ({
          ...cur,
          loading: true,
          loadingMoreHistory: false,
          hasMoreHistory: true,
          ...(instrumentChanged
            ? { latestDerivatives: {}, derivatives: [] }
            : {}),
        }));
      }
      setErrorBanner(null);

      const cutoffTs = Date.now();
      const barsPromise: Promise<PointInTimeView | null> = hasFreshVelaBars
        ? Promise.resolve(null)
        : gatewayClient.queryBars(
            targetInstrumentId,
            targetTimeframe,
            cutoffTs,
            effectiveLimitBars,
            true,
            undefined,
            signal,
          );
      const secondaryPromise = Promise.all([
        workspaceMountedRef.current
          ? Promise.resolve(null)
          : gatewayClient.computeChartState(
              targetInstrumentId,
              targetTimeframe,
              cutoffTs,
              effectiveLimitBars,
              signal,
            ),
        gatewayClient.listOverlays(targetInstrumentId, targetTimeframe),
        instrumentChanged
          ? gatewayClient.listAlertRules(targetInstrumentId)
          : Promise.resolve(null),
        instrumentChanged && gatewayClient.getLatestDerivatives
          ? gatewayClient.getLatestDerivatives(targetInstrumentId).catch(() => ({}))
          : Promise.resolve(null),
        gatewayClient.getFeedStatuses
          ? gatewayClient.getFeedStatuses().catch(() => [] as readonly FeedStreamStatus[])
          : Promise.resolve(null),
      ]);
      void secondaryPromise.catch(() => {});

      if (!hasFreshVelaBars) {
        try {
          const barsView = await barsPromise;
          if (signal.aborted || reqSeq !== marketReqSeqRef.current || !barsView) {
            return;
          }
          const mergedDerivs: Partial<Record<DerivativeKind, DerivativeRecord>> = {};
          if (instrumentChanged) {
            for (const rec of barsView.derivatives) {
              const prev = mergedDerivs[rec.kind];
              if (!prev || rec.tsEvent >= prev.tsEvent) {
                mergedDerivs[rec.kind] = rec;
              }
            }
          }
          marketBarsRef.current = barsView.bars;
          marketLoadingRef.current = false;
          loadedMarketRef.current = {
            instrumentId: targetInstrumentId,
            timeframe: targetTimeframe,
          };
          setMarketData((cur) => ({
            ...cur,
            bars: barsView.bars,
            loadedMarket: {
              instrumentId: targetInstrumentId,
              timeframe: targetTimeframe,
            },
            seriesByPlugin: {},
            overlays: [],
            lastPluginCutoffTs: {},
            loading: false,
            ...(instrumentChanged
              ? {
                  latestDerivatives: { ...mergedDerivs, ...cur.latestDerivatives },
                  derivatives: mergeDerivativeRecords(barsView.derivatives, cur.derivatives),
                }
              : {
                  derivatives: mergeDerivativeRecords(cur.derivatives, barsView.derivatives),
                }),
          }));
          syncFallbackFocusedStream();
        } catch (error) {
          if (signal.aborted || isAbortError(error) || reqSeq !== marketReqSeqRef.current) {
            return;
          }
          marketLoadingRef.current = false;
          setErrorBanner(error instanceof Error ? error.message : String(error));
          setMarketData((cur) => ({ ...cur, loading: false }));
          return;
        }
      }

      try {
        const [
          chartState,
          overlayList,
          alertList,
          latestDerivMap,
          feedStatusList,
        ] = await secondaryPromise;
        if (signal.aborted || reqSeq !== marketReqSeqRef.current) {
          return;
        }
        setMarketData((cur) => {
          const latestDerivRecords = latestDerivMap
            ? Object.values(latestDerivMap).filter((rec): rec is DerivativeRecord => Boolean(rec))
            : [];
          return {
            ...cur,
            ...(chartState !== null
              ? {
                  seriesByPlugin: chartState.seriesByPlugin,
                  seriesMetaByPlugin: chartState.seriesMetaByPlugin ?? {},
                  overlays: mergeOverlays(overlayList, chartState.overlays),
                }
              : {
                  overlays: reconcileOverlays(overlayList, cur.overlays),
                }),
            ...(latestDerivMap !== null
              ? {
                  latestDerivatives: { ...cur.latestDerivatives, ...latestDerivMap },
                  derivatives: mergeDerivativeRecords(cur.derivatives, latestDerivRecords),
                }
              : {}),
          };
        });
        if (alertList !== null) {
          setAlerts(alertList);
        }
        if (feedStatusList !== null) {
          setFeedStatuses(feedStatusList);
        }
      } catch (error) {
        if (signal.aborted || isAbortError(error) || reqSeq !== marketReqSeqRef.current) {
          return;
        }
        setErrorBanner(error instanceof Error ? error.message : String(error));
      } finally {
        if (marketAbortRef.current === controller) {
          marketAbortRef.current = null;
        }
      }
    },
    [gatewayClient, syncFallbackFocusedStream],
  );

  const fetchMergedAudits = useCallback(async (): Promise<readonly AuditRecord[]> => {
    const [recent, denied] = await Promise.all([
      gatewayClient.listAuditRecords(100),
      gatewayClient
        .listAuditRecords(50, { decision: "DENY" })
        .catch(() => [] as readonly AuditRecord[]),
    ]);
    const byId = new Map<string, AuditRecord>();
    for (const item of [...recent, ...denied]) {
      byId.set(item.requestId, item);
    }
    return Array.from(byId.values()).sort((a, b) => b.tsUtc - a.tsUtc);
  }, [gatewayClient]);

  const refreshAll = useCallback(async () => {
    const reqSeq = ++marketReqSeqRef.current;
    marketAbortRef.current?.abort();
    const controller = new AbortController();
    marketAbortRef.current = controller;
    const signal = controller.signal;
    const targetInstrumentId = activeMarketRef.current.instrumentId;
    const targetTimeframe = activeMarketRef.current.timeframe;
    if (historyTimerRef.current !== null) {
      clearTimeout(historyTimerRef.current);
      historyTimerRef.current = null;
    }
    marketLoadingMoreRef.current = false;
    marketLoadingRef.current = true;
    setMarketData((cur) => ({
      ...cur,
      loading: true,
      loadingMoreHistory: false,
      hasMoreHistory: true,
    }));
    setErrorBanner(null);

    try {
      const cutoffTs = Date.now();
      const initAlertsGen = watchlistAlertsVersionRef.current;
      const initWatchlistsGen = watchlistsVersionRef.current;
      const initTickerSeq = ++marketTickersReqSeqRef.current;
      const initScannerConfigSeq = ++scannerConfigReqSeqRef.current;
      const initCandidatePoolSeq = ++candidatePoolReqSeqRef.current;

      // Fire slow analytical/dataset queries in parallel without blocking lightweight bootstrap metadata.
      const barsPromise = gatewayClient.queryBars(
        targetInstrumentId,
        targetTimeframe,
        cutoffTs,
        200,
        true,
        undefined,
        signal,
      );
      const chartStatePromise = gatewayClient.computeChartState(
        targetInstrumentId,
        targetTimeframe,
        cutoffTs,
        200,
        signal,
      );
      void barsPromise.catch(() => {});
      void chartStatePromise.catch(() => {});
      const localDatasetsPromise = gatewayClient.listLocalDatasets
        ? gatewayClient
            .listLocalDatasets()
            .then((datasets) => {
              if (reqSeq === marketReqSeqRef.current) {
                setLocalDatasets(datasets);
              }
            })
            .catch(() => {})
        : Promise.resolve();
      void localDatasetsPromise;

      const draftRequest = ++draftFetchSeq.current;
      const [
        venueList,
        venueCapabilityList,
        instrumentList,
        pluginList,
        overlayList,
        briefingList,
        draftList,
        alertList,
        triggerList,
        snapshotList,
        auditList,
        sysState,
        latestDerivMap,
        feedStatusList,
        downloadJobList,
        viewingCacheStatsRes,
        pinnedState,
        watchlistList,
        wakeupFocusRes,
        wakeupListRes,
        webhookStateRes,
        sysHealthRes,
        sysAnomalyList,
        notifRoutingStateRes,
        conclusionPageRes,
        sysModeIntervalsRes,
        scannerStateRes,
        marketTickerList,
        watchlistAlertList,
        watchlistBatchList,
      ] = await Promise.all([
        gatewayClient.listVenues(),
        gatewayClient.listVenueCapabilities
          ? gatewayClient.listVenueCapabilities().catch(() => [])
          : Promise.resolve([] as readonly VenueDataCapability[]),
        gatewayClient.listInstruments(),
        gatewayClient.listPlugins(),
        gatewayClient.listOverlays(targetInstrumentId, targetTimeframe),
        gatewayClient.listBriefings
          ? gatewayClient
              .listBriefings({
                instrumentId: targetInstrumentId,
                timeframe: targetTimeframe,
                ...(briefingsIncludeArchivedRef.current ? { includeInactive: true } : {}),
              })
              .catch(() => [])
          : Promise.resolve([] as readonly MarketBriefing[]),
        gatewayClient.listDrafts(undefined, "PENDING_REVIEW"),
        gatewayClient.listAlertRules(targetInstrumentId),
        gatewayClient.listAlertTriggers(50),
        gatewayClient.listSnapshots
          ? gatewayClient.listSnapshots({ limit: 50 }).catch(() => [])
          : Promise.resolve([] as readonly EvidenceSnapshot[]),
        fetchMergedAudits(),
        gatewayClient.getSystemState(),
        gatewayClient.getLatestDerivatives
          ? gatewayClient.getLatestDerivatives(targetInstrumentId).catch(() => ({}))
          : Promise.resolve({} as Partial<Record<DerivativeKind, DerivativeRecord>>),
        gatewayClient.getFeedStatuses
          ? gatewayClient.getFeedStatuses().catch(() => [])
          : Promise.resolve([] as readonly FeedStreamStatus[]),
        gatewayClient.listDownloadJobs
          ? gatewayClient.listDownloadJobs().catch(() => [])
          : Promise.resolve([] as readonly DownloadJob[]),
        gatewayClient.getViewingCacheStats
          ? gatewayClient.getViewingCacheStats().catch(() => null)
          : Promise.resolve(null as ViewingCacheStats | null),
        gatewayClient.listPinnedCollectors
          ? gatewayClient.listPinnedCollectors().catch(() => ({ instrumentIds: [] }))
          : Promise.resolve({ instrumentIds: [] as readonly string[] }),
        gatewayClient.listWatchlists
          ? gatewayClient.listWatchlists().catch(() => null as readonly ObservationWatchlist[] | null)
          : Promise.resolve(null as readonly ObservationWatchlist[] | null),
        gatewayClient.getActiveWakeupFocus
          ? gatewayClient.getActiveWakeupFocus(false).catch(() => ({
              status: "IDLE" as const,
              activeWakeup: null,
              waitingCount: 0,
            }))
          : Promise.resolve({
              status: "IDLE" as const,
              activeWakeup: null,
              waitingCount: 0,
            }),
        gatewayClient.listWakeupEvents
          ? gatewayClient.listWakeupEvents({ limit: 100 }).catch(() => [] as readonly WakeupEvent[])
          : Promise.resolve([] as readonly WakeupEvent[]),
        gatewayClient.getWebhookState
          ? gatewayClient.getWebhookState(20).catch(() => null)
          : Promise.resolve(null as WebhookState | null),
        gatewayClient.getSystemHealth
          ? gatewayClient.getSystemHealth().catch(() => null)
          : Promise.resolve(null as SystemHealthSummary | null),
        gatewayClient.listSystemAnomalies
          ? gatewayClient.listSystemAnomalies({ limit: 500 }).catch(() => null)
          : Promise.resolve(null as readonly SystemAnomalyRecord[] | null),
        gatewayClient.getNotificationConfig
          ? gatewayClient.getNotificationConfig(1).catch(() => null)
          : Promise.resolve(null),
        gatewayClient.listConclusions
          ? gatewayClient
              .listConclusions({ ...activeConclusionsFilterRef.current, limit: 50 })
              .catch(() => null)
          : Promise.resolve(null),
        gatewayClient.getSystemModeIntervals
          ? gatewayClient.getSystemModeIntervals().catch(() => null)
          : Promise.resolve(null),
        gatewayClient.getMarketScanner
          ? gatewayClient.getMarketScanner().catch(() => null)
          : Promise.resolve(null),
        gatewayClient.getMarketTickers
          ? gatewayClient.getMarketTickers().catch(() => null as readonly MarketTickerSnapshot[] | null)
          : Promise.resolve(null as readonly MarketTickerSnapshot[] | null),
        gatewayClient.listWatchlistAlertRules
          ? gatewayClient.listWatchlistAlertRules().catch(() => null as readonly WatchlistAlertRule[] | null)
          : Promise.resolve(null as readonly WatchlistAlertRule[] | null),
        gatewayClient.listWatchlistAlertBatches
          ? gatewayClient
              .listWatchlistAlertBatches(50)
              .catch(() => null as readonly WatchlistAlertBatchEvent[] | null)
          : Promise.resolve(null as readonly WatchlistAlertBatchEvent[] | null),
      ]);
      if (reqSeq !== marketReqSeqRef.current) {
        return;
      }

      setVenues(venueList);
      setVenueCapabilities(venueCapabilityList);
      setInstruments(instrumentList);
      if (
        instrumentList.length > 0 &&
        !instrumentList.some((item) => item.instrumentId === targetInstrumentId)
      ) {
        setInstrumentId(instrumentList[0]!.instrumentId);
      }
      setPinnedCollectors(pinnedState.instrumentIds);
      if (watchlistList !== null) {
        if (watchlistsVersionRef.current === initWatchlistsGen) {
          setWatchlists((prev) =>
            reconcileAuthoritativeWatchlists(
              prev,
              watchlistList,
              deactivatedWatchlistVersionsRef.current,
            ),
          );
        } else {
          setWatchlists((prev) =>
            mergeWatchlistsList(
              prev,
              watchlistList,
              deactivatedWatchlistVersionsRef.current,
            ),
          );
        }
      }
      if (scannerStateRes) {
        commitScannerConfig(scannerStateRes.config, initScannerConfigSeq);
        commitCandidatePool(scannerStateRes.pool, initCandidatePoolSeq);
      }
      if (marketTickerList !== null && initTickerSeq >= marketTickersAppliedSeqRef.current) {
        marketTickersAppliedSeqRef.current = initTickerSeq;
        setMarketTickers(marketTickerList);
      }
      if (watchlistAlertList !== null) {
        if (watchlistAlertsVersionRef.current === initAlertsGen) {
          setWatchlistAlerts((prev) =>
            reconcileAuthoritativeWatchlistAlerts(
              prev,
              watchlistAlertList,
              deactivatedWatchlistAlertVersionsRef.current,
            ),
          );
        } else {
          setWatchlistAlerts((prev) =>
            mergeWatchlistAlertsList(
              prev,
              watchlistAlertList,
              deactivatedWatchlistAlertVersionsRef.current,
            ),
          );
        }
      }
      if (watchlistBatchList !== null) {
        setWatchlistAlertBatches((prev) =>
          mergeWatchlistAlertBatches(prev, watchlistBatchList, 50),
        );
      }
      setWakeupFocus(wakeupFocusRes);
      setRecentWakeups(wakeupListRes);
      setWebhookState((prev) => pickLatestWebhookState(prev, webhookStateRes));
      setPlugins(pluginList);
      setBriefings(briefingList);
      if (conclusionPageRes) {
        setConclusions(conclusionPageRes.items);
        setConclusionsTotalCount(conclusionPageRes.totalCount);
        setConclusionsNextCursor(conclusionPageRes.nextCursor);
      }
      if (sysModeIntervalsRes) {
        setSystemModeIntervals(sysModeIntervalsRes);
      }
      if (draftRequest === draftFetchSeq.current) setDrafts(draftList);
      setAlerts(alertList);
      setTriggers(triggerList);
      setSnapshots(snapshotList);
      setAudits(auditList);
      setSystemMode(sysState.mode);
      if (sysHealthRes) {
        setSystemHealth(sysHealthRes);
      }
      if (sysAnomalyList) {
        setSystemAnomalies(sysAnomalyList);
      }
      if (notifRoutingStateRes?.desktop) {
        desktopNotificationConfigRef.current = notifRoutingStateRes.desktop;
        setDesktopNotificationConfig(notifRoutingStateRes.desktop);
      }
      setFeedStatuses(feedStatusList);
      knownDownloadJobIdsRef.current = new Set(downloadJobList.map((j) => j.jobId));
      setDownloadJobs(downloadJobList);
      setViewingCacheStats(viewingCacheStatsRes);
      void refreshExecutionState();
      bootstrappedRef.current = true;

      const [barsView, chartState] = await Promise.all([barsPromise, chartStatePromise]);
      if (reqSeq !== marketReqSeqRef.current) {
        return;
      }

      const mergedDerivs: Partial<Record<DerivativeKind, DerivativeRecord>> = {};
      for (const rec of barsView.derivatives) {
        const prev = mergedDerivs[rec.kind];
        if (!prev || rec.tsEvent >= prev.tsEvent) {
          mergedDerivs[rec.kind] = rec;
        }
      }
      Object.assign(mergedDerivs, latestDerivMap);
      const mergedDerivRecords = mergeDerivativeRecords(
        barsView.derivatives,
        Object.values(latestDerivMap).filter((rec): rec is DerivativeRecord => Boolean(rec)),
      );
      marketBarsRef.current = barsView.bars;
      marketLoadingRef.current = false;
      loadedMarketRef.current = {
        instrumentId: targetInstrumentId,
        timeframe: targetTimeframe,
      };
      setMarketData((cur) => ({
        ...cur,
        loading: false,
        bars: barsView.bars,
        loadedMarket: {
          instrumentId: targetInstrumentId,
          timeframe: targetTimeframe,
        },
        latestDerivatives: mergedDerivs,
        derivatives: mergedDerivRecords,
        seriesByPlugin: chartState.seriesByPlugin,
        seriesMetaByPlugin: chartState.seriesMetaByPlugin ?? {},
        overlays: mergeOverlays(overlayList, chartState.overlays),
        lastPluginCutoffTs: {},
      }));
      syncFallbackFocusedStream();
    } catch (error) {
      if (signal.aborted || isAbortError(error) || reqSeq !== marketReqSeqRef.current) {
        return;
      }
      marketLoadingRef.current = false;
      setErrorBanner(error instanceof Error ? error.message : String(error));
      setMarketData((cur) => ({ ...cur, loading: false }));
    } finally {
      if (marketAbortRef.current === controller) {
        marketAbortRef.current = null;
      }
    }
  }, [fetchMergedAudits, gatewayClient, setInstrumentId, syncFallbackFocusedStream]);

  useEffect(() => {
    if (bootstrappedClientRef.current !== gatewayClient) {
      bootstrappedClientRef.current = gatewayClient;
      bootstrappedRef.current = false;
      loadedMarketRef.current = null;
    }
    if (!bootstrappedRef.current) {
      void refreshAll();
      return;
    }
    const prevLoaded = loadedMarketRef.current;
    if (
      !prevLoaded ||
      prevLoaded.instrumentId !== activeMarket.instrumentId ||
      prevLoaded.timeframe !== activeMarket.timeframe
    ) {
      const { instrumentId, timeframe } = activeMarket;
      setBriefings([]);
      void gatewayClient.listBriefings?.({ instrumentId, timeframe, includeInactive: briefingsIncludeArchivedRef.current })
        .then(list => {
          const current = activeMarketRef.current;
          if (current.instrumentId === instrumentId && current.timeframe === timeframe) setBriefings(list);
        }).catch(() => {});
      const instrumentChanged = prevLoaded?.instrumentId !== activeMarket.instrumentId;
      void refreshActiveMarket(
        activeMarket.instrumentId,
        activeMarket.timeframe,
        instrumentChanged,
      );
    }
  }, [activeMarket, gatewayClient, refreshActiveMarket, refreshAll]);

  useEffect(() => {
    const unsubscribe = gatewayClient.subscribeEvents(
      (event: CoreEvent) => {
        const market = activeMarketRef.current;
        const replaying = focusedReplayRef.current !== null;

        if (event.type === "market.tick") {
          if (replaying) return;
          const loaded = loadedMarketRef.current;
          if (
            loaded?.instrumentId === market.instrumentId &&
            loaded?.timeframe === market.timeframe &&
            event.tick.instrumentId === market.instrumentId &&
            event.tick.timeframe === market.timeframe &&
            event.tick.bar.instrumentId === market.instrumentId &&
            event.tick.bar.timeframe === market.timeframe
          ) {
            setMarketData((cur) => {
              const idx = cur.bars.findIndex((b) => b.tsEvent === event.tick.bar.tsEvent);
              const nextBars =
                idx >= 0
                  ? cur.bars.map((b, i) => (i === idx ? event.tick.bar : b))
                  : [...cur.bars, event.tick.bar];
              marketBarsRef.current = nextBars;
              return { ...cur, bars: nextBars };
            });
          }
        } else if (event.type === "market.bars_backfilled") {
          if (replaying) return;
          const loaded = loadedMarketRef.current;
          if (
            loaded?.instrumentId === event.instrumentId &&
            loaded?.timeframe === event.timeframe &&
            event.instrumentId === market.instrumentId &&
            event.timeframe === market.timeframe &&
            event.bars.length > 0
          ) {
            const validBars = event.bars.filter(
              (b) => b.instrumentId === market.instrumentId && b.timeframe === market.timeframe,
            );
            if (validBars.length > 0) {
              const reqSeq = marketReqSeqRef.current;
              const estimatedCount = marketBarsRef.current.length + validBars.length;
              setMarketData((cur) => {
                const byTs = new Map<number, BarRecord>();
                for (const b of cur.bars) {
                  byTs.set(b.tsEvent, b);
                }
                for (const b of validBars) {
                  const existing = byTs.get(b.tsEvent);
                  if (!existing || (b.revision ?? 1) >= (existing.revision ?? 1)) {
                    byTs.set(b.tsEvent, b);
                  }
                }
                const nextBars = Array.from(byTs.values()).sort((a, b) => a.tsEvent - b.tsEvent);
                marketBarsRef.current = nextBars;
                return { ...cur, bars: nextBars };
              });
              scheduleChartStateRefresh(
                event.instrumentId,
                event.timeframe,
                estimatedCount,
                reqSeq,
              );
            }
          }
        } else if (event.type === "market.derivative") {
          if (replaying) return;
          if (event.record.instrumentId === market.instrumentId) {
            setMarketData((cur) => {
              const existing = cur.latestDerivatives[event.record.kind];
              const isNewerLatest = !existing || event.record.tsEvent >= existing.tsEvent;
              return {
                ...cur,
                ...(isNewerLatest
                  ? {
                      latestDerivatives: {
                        ...cur.latestDerivatives,
                        [event.record.kind]: event.record,
                      },
                    }
                  : {}),
                derivatives: upsertLiveDerivativeRecord(cur.derivatives, event.record),
              };
            });
          }
        } else if (event.type === "market.derivatives_backfilled") {
          if (replaying) return;
          if (event.instrumentId === market.instrumentId) {
            setMarketData((cur) => {
              const nextLatest = { ...cur.latestDerivatives };
              let latestChanged = false;
              for (const rec of event.derivatives) {
                const existing = nextLatest[rec.kind];
                if (!existing || rec.tsEvent >= existing.tsEvent) {
                  nextLatest[rec.kind] = rec;
                  latestChanged = true;
                }
              }
              return {
                ...cur,
                ...(latestChanged ? { latestDerivatives: nextLatest } : {}),
                derivatives: mergeDerivativeRecords(cur.derivatives, event.derivatives),
              };
            });
            scheduleChartStateRefresh(
              market.instrumentId,
              market.timeframe,
              marketBarsRef.current.length,
              marketReqSeqRef.current,
            );
          }
        } else if (event.type === "streams.pinned_updated") {
          setPinnedCollectors(event.instrumentIds);
        } else if (event.type === "watchlist.updated") {
          watchlistsVersionRef.current += 1;
          const wl = event.watchlist;
          if (!wl.active) {
            const prevTs = deactivatedWatchlistVersionsRef.current.get(wl.watchlistId);
            if (prevTs === undefined || wl.updatedTs > prevTs) {
              deactivatedWatchlistVersionsRef.current.set(wl.watchlistId, wl.updatedTs);
            }
          }
          setWatchlists((prev) =>
            upsertWatchlistInList(prev, wl, deactivatedWatchlistVersionsRef.current),
          );
        } else if (event.type === "scanner.pool_updated") {
          commitCandidatePool(event.pool);
          if (gatewayClient.getMarketTickers) {
            const tickerSeq = ++marketTickersReqSeqRef.current;
            void gatewayClient
              .getMarketTickers()
              .then((list) => {
                if (tickerSeq >= marketTickersAppliedSeqRef.current) {
                  marketTickersAppliedSeqRef.current = tickerSeq;
                  setMarketTickers(list);
                }
              })
              .catch(() => {});
          }
        } else if (event.type === "scanner.config_updated") {
          commitScannerConfig(event.config);
        } else if (event.type === "watchlist_alert.updated") {
          watchlistAlertsVersionRef.current += 1;
          const rule = event.watchlistAlert;
          if (rule.status === "deactivated") {
            const prevTs = deactivatedWatchlistAlertVersionsRef.current.get(rule.watchlistAlertId);
            if (prevTs === undefined || rule.updatedTs > prevTs) {
              deactivatedWatchlistAlertVersionsRef.current.set(
                rule.watchlistAlertId,
                rule.updatedTs,
              );
            }
          }
          setWatchlistAlerts((prev) =>
            upsertWatchlistAlertInList(prev, rule, deactivatedWatchlistAlertVersionsRef.current),
          );
        } else if (event.type === "watchlist_alert.triggered") {
          setWatchlistAlertBatches((prev) =>
            mergeWatchlistAlertBatches(prev, [event.batch], 50),
          );
          if (gatewayClient.listSnapshots) {
            void gatewayClient.listSnapshots({ limit: 50 }).then(setSnapshots).catch(() => {});
          }
        } else if (event.type === "feed.status") {
          const prevMode = prevFeedModeByKeyRef.current.get(event.status.streamKey);
          prevFeedModeByKeyRef.current.set(event.status.streamKey, event.status.mode);
          if (
            event.status.mode === "STALE" ||
            event.status.mode === "RECONNECTING" ||
            event.status.mode === "OFFLINE" ||
            event.status.mode === "BACKFILLING"
          ) {
            hadAbnormalFeedModeByKeyRef.current.add(event.status.streamKey);
          }
          setFeedStatuses((prev) => {
            const idx = prev.findIndex((s) => s.streamKey === event.status.streamKey);
            if (idx >= 0) {
              const next = [...prev];
              next[idx] = event.status;
              return next;
            }
            return [...prev, event.status];
          });
          const anomalyNow = focusedAnomalyRef.current;
          const wasAbnormal =
            prevMode === "STALE" ||
            prevMode === "RECONNECTING" ||
            prevMode === "OFFLINE" ||
            prevMode === "BACKFILLING" ||
            hadAbnormalFeedModeByKeyRef.current.has(event.status.streamKey);
          if (event.status.mode === "LIVE" && wasAbnormal) {
            hadAbnormalFeedModeByKeyRef.current.delete(event.status.streamKey);
            if (
              event.status.kind === "bars" &&
              event.status.instrumentId === anomalyNow.instrumentId &&
              event.status.timeframe === anomalyNow.timeframe
            ) {
              autoHealAttemptsRef.current.attempts = 0;
              pendingAutoHealDelayRef.current = null;
              autoHealDeferCountRef.current = 0;
              setAutoHealTick((t) => t + 1);
              if (feedRecoveredTimerRef.current !== null) {
                clearTimeout(feedRecoveredTimerRef.current);
              }
              feedRecoveredTimerRef.current = setTimeout(() => {
                feedRecoveredTimerRef.current = null;
                const latestAnomaly = focusedAnomalyRef.current;
                if (
                  !focusedReplayRef.current &&
                  latestAnomaly.instrumentId === event.status.instrumentId &&
                  latestAnomaly.timeframe === event.status.timeframe &&
                  (latestAnomaly.hasRecentGap || latestAnomaly.hasLag)
                ) {
                  void recoverFocusedMarketRef.current("feed_recovered");
                }
              }, FEED_RECOVERED_RECHECK_DELAY_MS);
            }
          }
        } else if (event.type === "download.updated") {
          const isNewJob = !knownDownloadJobIdsRef.current.has(event.job.jobId);
          knownDownloadJobIdsRef.current.add(event.job.jobId);
          setDownloadJobs((prev) => {
            const idx = prev.findIndex((j) => j.jobId === event.job.jobId);
            if (idx >= 0) {
              const next = [...prev];
              next[idx] = event.job;
              return next;
            }
            return [event.job, ...prev];
          });
          if (event.job.state === "COMPLETED" || isNewJob) {
            void refreshLocalDatasets();
          }
          if (
            event.job.state === "COMPLETED" &&
            !replaying &&
            event.job.instrumentId === market.instrumentId &&
            event.job.timeframes.includes(market.timeframe)
          ) {
            void refreshActiveMarket(market.instrumentId, market.timeframe, true);
          }
        } else if (event.type === "plugin.evaluated") {
          if (replaying) return;
          const loaded = loadedMarketRef.current;
          if (
            event.instrumentId === market.instrumentId &&
            event.timeframe === market.timeframe &&
            (!loaded ||
              (loaded.instrumentId === event.instrumentId &&
                loaded.timeframe === event.timeframe))
          ) {
            const curBars = marketBarsRef.current;
            const loadedBarsCount = curBars.length;
            const targetWindowBars = Math.min(loadedBarsCount, MAX_COMPUTE_STATE_BARS);
            const lastBar = curBars[loadedBarsCount - 1];
            let lastClosedAvailableTs = 0;
            for (let i = loadedBarsCount - 1; i >= 0; i -= 1) {
              if (curBars[i]!.isClosed !== false) {
                lastClosedAvailableTs = curBars[i]!.tsAvailable;
                break;
              }
            }
            const latestBarFloorTs = Math.max(lastBar?.tsEvent ?? 0, lastClosedAvailableTs);
            const isTruncatedLiveSeries =
              loadedBarsCount > INITIAL_CHART_BARS &&
              event.series.length < targetWindowBars &&
              event.cutoffTs >= latestBarFloorTs;

            setMarketData((cur) => {
              if (!isFreshPluginEvaluation(cur, event)) {
                return cur;
              }
              const existingSeries = cur.seriesByPlugin[event.pluginId];
              const nextSeries =
                isTruncatedLiveSeries &&
                existingSeries !== undefined &&
                existingSeries.length > event.series.length
                  ? existingSeries
                  : event.series;
              const others = cur.overlays.filter(
                (o) => !(o.source === "SCRIPT" && o.pluginId === event.pluginId),
              );
              return {
                ...cur,
                seriesByPlugin: {
                  ...cur.seriesByPlugin,
                  [event.pluginId]: nextSeries,
                },
                ...(event.seriesMeta
                  ? {
                      seriesMetaByPlugin: {
                        ...cur.seriesMetaByPlugin,
                        [event.pluginId]: event.seriesMeta,
                      },
                    }
                  : {}),
                overlays: mergeOverlays(others, event.overlays),
                lastPluginCutoffTs: {
                  ...(cur.lastPluginCutoffTs ?? {}),
                  [event.pluginId]: event.cutoffTs,
                },
              };
            });

            if (isTruncatedLiveSeries) {
              scheduleChartStateRefresh(
                market.instrumentId,
                market.timeframe,
                loadedBarsCount,
                marketReqSeqRef.current,
              );
            }
          }
          } else if (event.type === "plugin.reloaded") {
            void (async () => {
              try {
                const pluginList = await gatewayClient.listPlugins();
                setPlugins(pluginList);
                if (!replaying && !focusedReplayRef.current) {
                  const curMarket = activeMarketRef.current;
                  const computeLimit = Math.min(
                    Math.max(marketBarsRef.current.length, INITIAL_CHART_BARS),
                    MAX_COMPUTE_STATE_BARS,
                  );
                  const [chartState, overlayList] = await Promise.all([
                    gatewayClient.computeChartState(
                      curMarket.instrumentId,
                      curMarket.timeframe,
                      Date.now(),
                      computeLimit,
                    ),
                    gatewayClient.listOverlays(curMarket.instrumentId, curMarket.timeframe),
                  ]);
                  setMarketData((cur) => ({
                    ...cur,
                    seriesByPlugin: chartState.seriesByPlugin,
                    seriesMetaByPlugin: chartState.seriesMetaByPlugin ?? {},
                    overlays: mergeOverlays(overlayList, chartState.overlays),
                  }));
                }
              } catch {
                // Keep UI responsive if transient reload fetch fails
              }
            })();
          } else if (event.type === "overlay.updated") {
          if (!replaying && event.overlay.instrumentId === market.instrumentId) {
            void gatewayClient
              .listOverlays(market.instrumentId, market.timeframe)
              .then((overlayList) => {
                setMarketData((cur) => ({
                  ...cur,
                  overlays: reconcileOverlays(overlayList, cur.overlays),
                }));
              })
              .catch(() => {});
          }
        } else if (event.type === "briefing.updated") {
          if (!replaying) {
            const brief = event.briefing;
            if (brief.evaluationTimeframe && brief.evaluationTimeframe !== market.timeframe) return;
            const matchesMarket =
              brief.instrumentId === market.instrumentId &&
              (!brief.timeframe || brief.timeframe === market.timeframe);
            setBriefings((prev) => {
              const filtered = prev.filter((b) => b.briefingId !== brief.briefingId);
              if (!matchesMarket) {
                return filtered;
              }
              if (brief.active || briefingsIncludeArchivedRef.current) {
                return [brief, ...filtered];
              }
              return filtered;
            });
          }
        } else if (event.type === "conclusion.recorded") {
          if (event.conclusion.draftId && gatewayClient.listDrafts) {
            const request = ++draftFetchSeq.current;
            void gatewayClient.listDrafts(undefined, "PENDING_REVIEW").then(list => {
              if (request === draftFetchSeq.current) setDrafts(list);
            }).catch(() => {});
          }
          setConclusions((prev) => {
            if (prev.some((c) => c.conclusionId === event.conclusion.conclusionId)) {
              return prev;
            }
            setConclusionsTotalCount((count) => Math.max(count + 1, prev.length + 1));
            return [event.conclusion, ...prev];
          });
        } else if (event.type === "alert.triggered") {
          setTriggers((prev) => [event.trigger, ...prev].slice(0, 50));
          if (gatewayClient.listSnapshots) {
            void gatewayClient.listSnapshots({ limit: 50 }).then(setSnapshots).catch(() => {});
          }
        } else if (event.type === "wakeup.created") {
          setRecentWakeups((prev) => {
            if (ignoresOlderWakeup(prev.find(w => w.wakeupId === event.wakeup.wakeupId), event.wakeup)) return prev;
            const next = [event.wakeup, ...prev.filter((w) => w.wakeupId !== event.wakeup.wakeupId)].slice(
              0,
              100,
            );
            setWakeupFocus((cur) => {
              const preserveHumanFocus =
                cur.activeWakeup?.source === "HUMAN" &&
                (cur.activeWakeup?.status === "WAITING_AGENT" ||
                  cur.activeWakeup?.status === "READ_BY_AGENT") &&
                event.wakeup.source === "SCRIPT";
              return {
                status: preserveHumanFocus ? cur.status : event.wakeup.status,
                activeWakeup: preserveHumanFocus ? cur.activeWakeup : event.wakeup,
                waitingCount: next.filter((w) => w.status === "WAITING_AGENT").length,
              };
            });
            return next;
          });
          if (gatewayClient.getWebhookState) {
            void gatewayClient
              .getWebhookState(20)
              .then((res) => setWebhookState((prev) => pickLatestWebhookState(prev, res)))
              .catch(() => {});
          }
        } else if (event.type === "wakeup.updated") {
          setRecentWakeups((prev) => {
            const exists = prev.find(w => w.wakeupId === event.wakeup.wakeupId);
            if (ignoresOlderWakeup(exists, event.wakeup)) return prev;
            const next = exists
              ? prev.map((w) => (w.wakeupId === event.wakeup.wakeupId ? event.wakeup : w))
              : [event.wakeup, ...prev].slice(0, 100);
            setWakeupFocus((cur) => {
              const nextActive =
                cur.activeWakeup?.wakeupId === event.wakeup.wakeupId ||
                (event.wakeup.source === "HUMAN" && !exists && event.wakeup.createdTs >= (cur.activeWakeup?.createdTs ?? 0))
                  ? event.wakeup
                  : cur.activeWakeup;
              return {
                status: nextActive ? nextActive.status : cur.status,
                activeWakeup: nextActive,
                waitingCount: next.filter((w) => w.status === "WAITING_AGENT").length,
              };
            });
            return next;
          });
        } else if (event.type === "alert.updated") {
          if (event.alert.instrumentId === market.instrumentId) {
            setAlerts((prev) => {
              const filtered = prev.filter((a) => a.alertId !== event.alert.alertId);
              if (resolveAlertStatus(event.alert) === "deactivated") {
                return filtered;
              }
              return [...filtered, event.alert].sort((a, b) => a.createdTs - b.createdTs);
            });
          }
        } else if (event.type === "system.mode_changed") {
          setSystemMode(event.nextMode);
          if (gatewayClient.getSystemModeIntervals) {
            void gatewayClient
              .getSystemModeIntervals()
              .then(setSystemModeIntervals)
              .catch(() => {});
          }
          void refreshExecutionState();
        } else if (
          event.type === "execution.round_updated" ||
          event.type === "execution.order_updated" ||
          event.type === "execution.fill" ||
          event.type === "execution.ledger_posted" ||
          event.type === "execution.intervention" ||
          event.type === "execution.journal_recorded" ||
          event.type === "execution.reconciliation"
        ) {
          void refreshExecutionState();
        } else if (event.type === "system.health") {
          setSystemHealth(event.summary);
        } else if (event.type === "system.anomaly") {
          setSystemAnomalies((prev) => upsertSystemAnomalyList(prev, event.anomaly));
        } else if (event.type === "notification.config_updated") {
          desktopNotificationConfigRef.current = event.desktop;
          setDesktopNotificationConfig(event.desktop);
        }
        pushForegroundToast(event);
      },
      (status) => {
        const prev = prevWsStatusRef.current;
        prevWsStatusRef.current = status;
        setWsStatus(status);
        if (status === "connected") {
          if (hasWsConnectedRef.current && prev !== "connected") {
            autoHealAttemptsRef.current.attempts = 0;
            pendingAutoHealDelayRef.current = null;
            autoHealDeferCountRef.current = 0;
            setAutoHealTick((t) => t + 1);
            void recoverFocusedMarketRef.current("ws_reconnect", { force: true });
            void refreshSystemHealthRef.current?.();
          }
          hasWsConnectedRef.current = true;
        }
      },
    );
    return () => {
      hasWsConnectedRef.current = false;
      prevWsStatusRef.current = null;
      prevFeedModeByKeyRef.current.clear();
      hadAbnormalFeedModeByKeyRef.current.clear();
      unsubscribe();
    };
  }, [gatewayClient, refreshActiveMarket, refreshLocalDatasets, scheduleChartStateRefresh]);

  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined") {
      return;
    }
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        lastHiddenAtRef.current = Date.now();
        return;
      }
      if (document.visibilityState === "visible" && lastHiddenAtRef.current !== null) {
        const hiddenDurationMs = Date.now() - lastHiddenAtRef.current;
        lastHiddenAtRef.current = null;
        if (hiddenDurationMs >= 15_000) {
          const nowTs = Date.now();
          setStatusbarNowTs(nowTs);
          const cur = focusedAnomalyRef.current;
          if (cur.geoBlocked || cur.feedMode === "OFFLINE") {
            return;
          }
          const hasLagNow =
            computeTailLagSummary({
              latestBarTs: cur.latestBarTs,
              timeframe: cur.timeframe,
              nowTs,
              isDemoMode: cur.isDemoMode,
              isReplayActive: Boolean(focusedReplayRef.current),
              feedMode: cur.feedMode,
            }) !== null;
          if (
            cur.hasRecentGap ||
            hasLagNow ||
            (cur.feedMode !== undefined && cur.feedMode !== "LIVE" && cur.feedMode !== "DEMO")
          ) {
            void recoverFocusedMarketRef.current("visibility");
          } else {
            refreshMarketInBackgroundRef.current();
          }
        }
      }
    };
    const handleOnline = () => {
      autoHealAttemptsRef.current.attempts = 0;
      pendingAutoHealDelayRef.current = null;
      autoHealDeferCountRef.current = 0;
      setAutoHealTick((t) => t + 1);
      void recoverFocusedMarketRef.current("online", { force: true });
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("online", handleOnline);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("online", handleOnline);
    };
  }, []);

  const filteredOverlays = useMemo(
    () => filterOverlays(overlays, activeSources, activeKindGroups)
      .filter(ov => matchesOverlayView(ov, overlayView, timeframe)),
    [overlays, activeSources, activeKindGroups, overlayView, timeframe],
  );

  const setLocale = useCallback((next: WorkbenchLocale) => {
    setLocaleState(next);
    persistLocalePreference(next);
  }, []);

  const toggleLocale = useCallback(() => {
    setLocaleState((prev) => {
      const next: WorkbenchLocale = prev === "zh-CN" ? "en" : "zh-CN";
      persistLocalePreference(next);
      return next;
    });
  }, []);

  useEffect(() => {
    syncDocumentLocale(locale, messages.documentTitle);
    if (typeof window !== "undefined") {
      void window.talariaBridge?.setLocale?.(locale)?.catch(() => {});
    }
  }, [locale, messages.documentTitle]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    try {
      const mql = window.matchMedia("(prefers-color-scheme: dark)");
      const sync = (matches: boolean) => {
        setSystemTheme(matches ? "dark" : "light");
      };
      sync(mql.matches);
      const onChange = (event: MediaQueryListEvent) => {
        sync(event.matches);
      };
      if (typeof mql.addEventListener === "function") {
        mql.addEventListener("change", onChange);
        return () => mql.removeEventListener("change", onChange);
      }
      if (typeof mql.addListener === "function") {
        mql.addListener(onChange);
        return () => mql.removeListener(onChange);
      }
    } catch {
      return undefined;
    }
    return undefined;
  }, []);

  const toggleTheme = useCallback(() => {
    setThemePreference((prev) => {
      const next = nextThemePreference(prev, systemTheme);
      persistThemePreference(next);
      return next;
    });
  }, [systemTheme]);

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.dataset.workbenchTheme = theme;
      document.documentElement.style.colorScheme = theme;
    }
    if (typeof window !== "undefined") {
      void window.talariaBridge?.setTheme?.(theme)?.catch(() => {});
    }
  }, [theme]);

  const toggleKeepDaemonOnClose = useCallback(async () => {
    const next = !keepDaemonOnClose;
    setKeepDaemonOnClose(next);
    if (typeof window !== "undefined" && window.talariaBridge?.setKeepDaemonOnClose) {
      await window.talariaBridge.setKeepDaemonOnClose(next);
    }
  }, [keepDaemonOnClose]);

  const recoverDaemon = useCallback(async () => {
    if (typeof window === "undefined" || !window.talariaBridge?.recoverDaemon) {
      return;
    }
    setDaemonStatus((cur) => ({
      state: "recovering",
      restartAttempts: cur.restartAttempts + 1,
    }));
    try {
      const recovered = await window.talariaBridge.recoverDaemon();
      gatewayClient.updateConfig?.(recovered);
      setDaemonStatus({ state: "running", restartAttempts: 0 });
      await refreshAllRef.current?.();
    } catch (err) {
      setDaemonStatus((cur) => ({
        state: "stopped",
        restartAttempts: cur.restartAttempts,
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  }, [gatewayClient]);

  const toggleSourceFilter = useCallback((source: OutputSource) => {
    setActiveSources((prev) =>
      prev.includes(source) ? prev.filter((s) => s !== source) : [...prev, source],
    );
  }, []);

  const toggleKindGroupFilter = useCallback((group: OverlayKindFilterGroup) => {
    setActiveKindGroups((prev) =>
      prev.includes(group) ? prev.filter((g) => g !== group) : [...prev, group],
    );
  }, []);

  const runMutation = useCallback(
    async (action: () => Promise<void>, options?: { readonly rethrow?: boolean }) => {
      setErrorBanner(null);
      try {
        await action();
      } catch (error) {
        setErrorBanner(error instanceof Error ? error.message : String(error));
        if (options?.rethrow) {
          throw error;
        }
      }
    },
    [],
  );

  const refreshPluginAndChartState = useCallback(async () => {
    const market = activeMarketRef.current;
    const computeLimit = Math.min(
      Math.max(marketBarsRef.current.length, INITIAL_CHART_BARS),
      MAX_COMPUTE_STATE_BARS,
    );
    const [pluginList, auditList, chartState, overlayList] = await Promise.all([
      gatewayClient.listPlugins(),
      gatewayClient.listAuditRecords(20),
      gatewayClient.computeChartState(
        market.instrumentId,
        market.timeframe,
        Date.now(),
        computeLimit,
      ),
      gatewayClient.listOverlays(market.instrumentId, market.timeframe),
    ]);
    setPlugins(pluginList);
    setAudits(auditList);
    if (!focusedReplayRef.current) {
      setMarketData((cur) => ({
        ...cur,
        seriesByPlugin: chartState.seriesByPlugin,
        seriesMetaByPlugin: chartState.seriesMetaByPlugin ?? {},
        overlays: mergeOverlays(overlayList, chartState.overlays),
      }));
    }
  }, [gatewayClient]);

  const togglePlugin = useCallback(
    async (pluginId: string, enabled: boolean, params: Record<string, unknown>) => {
      await runMutation(async () => {
        await gatewayClient.setPluginConfig(pluginId, { enabled, params });
        await refreshPluginAndChartState();
      });
    },
    [gatewayClient, refreshPluginAndChartState, runMutation],
  );

  const togglePluginsBatch = useCallback(
    async (updates: readonly PluginConfigToggleUpdate[]) => {
      if (updates.length === 0) return;
      await runMutation(async () => {
        for (const upd of updates) {
          await gatewayClient.setPluginConfig(upd.pluginId, {
            enabled: upd.enabled,
            params: upd.params,
          });
        }
        await refreshPluginAndChartState();
      });
    },
    [gatewayClient, refreshPluginAndChartState, runMutation],
  );

  const reloadPlugins = useCallback(async () => {
    if (!gatewayClient.reloadPlugins) return;
    await runMutation(async () => {
      await gatewayClient.reloadPlugins!();
      await refreshPluginAndChartState();
    });
  }, [gatewayClient, refreshPluginAndChartState, runMutation]);

  const removeUserPlugin = useCallback(
    async (pluginId: string) => {
      if (!gatewayClient.removeUserPlugin) return;
      await runMutation(async () => {
        await gatewayClient.removeUserPlugin!(pluginId);
        await refreshPluginAndChartState();
      });
    },
    [gatewayClient, refreshPluginAndChartState, runMutation],
  );

  const refreshOverlaysForInstrument = useCallback(
    async (targetInstrumentId: string) => {
      const market = activeMarketRef.current;
      const [auditList, overlayList] = await Promise.all([
        gatewayClient.listAuditRecords(20),
        targetInstrumentId === market.instrumentId
          ? gatewayClient.listOverlays(targetInstrumentId, market.timeframe)
          : Promise.resolve(null),
      ]);
      if (overlayList !== null) {
        setMarketData((cur) => ({
          ...cur,
          overlays: reconcileOverlays(overlayList, cur.overlays),
        }));
      }
      setAudits(auditList);
    },
    [gatewayClient],
  );

  const persistHumanOverlayEdit = useCallback(
    async (
      overlayId: string,
      patch: HumanOverlayEditInput,
      existing?: ChartOverlay,
      epochAtStart?: number,
    ): Promise<ChartOverlay | null> => {
      const checkGuard = () =>
        !isReplayLockedNow() &&
        (epochAtStart === undefined || replayTransitionEpochRef.current === epochAtStart);
      if (!checkGuard()) return null;
      if (patch.lifecycle !== undefined && existing && existing.source === "HUMAN") {
        return gatewayClient.upsertOverlay({
          ...existing,
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...(patch.geometry !== undefined ? { geometry: patch.geometry } : {}),
          lifecycle: patch.lifecycle,
          active: patch.lifecycle.status !== "invalid",
          updatedTs: Date.now(),
        });
      }
      try {
        return await gatewayClient.editOverlayAsHuman(overlayId, patch);
      } catch (error) {
        const isNotFound = error instanceof GatewayHttpError && error.statusCode === 404;
        if (!isNotFound || !existing || existing.source === "HUMAN") {
          throw error;
        }
        if (!checkGuard()) return null;
        const nowTs = Date.now();
        const rootOverlayId = existing.lineage[0]?.rootOverlayId ?? existing.overlayId;
        const promoted: ChartOverlay = {
          ...existing,
          overlayId: `ov-human-${nowTs}-${Math.random().toString(36).slice(2, 8)}`,
          source: "HUMAN",
          title: patch.title ?? existing.title,
          geometry: patch.geometry ?? existing.geometry,
          lineage: [
            ...existing.lineage,
            {
              parentOverlayId: existing.overlayId,
              rootOverlayId,
              previousSource: existing.source,
              editedBy: "human",
              editedTs: nowTs,
            },
          ],
          createdTs: nowTs,
          updatedTs: nowTs,
          active: true,
        };
        return gatewayClient.upsertOverlay(promoted);
      }
    },
    [gatewayClient, isReplayLockedNow],
  );

  const addHumanKeyLevel = useCallback(
    async (title: string, price: DecimalStr) => {
      const epochAtStart = replayTransitionEpochRef.current;
      if (isReplayLockedNow()) return;
      await runMutation(async () => {
        if (isReplayLockedNow() || replayTransitionEpochRef.current !== epochAtStart) return;
        const market = activeMarketRef.current;
        const nowTs = Date.now();
        const startTs = marketBarsRef.current[0]?.tsEvent ?? nowTs;
        const overlay: ChartOverlay = {
          overlayId: `ov-human-${nowTs}-${Math.random().toString(36).slice(2, 8)}`,
          instrumentId: market.instrumentId,
          kind: "key_level",
          source: "HUMAN",
          title,
          geometry: {
            kind: "key_level",
            price: assertDecimalStr(price),
            startTs,
          },
          lineage: [],
          createdTs: nowTs,
          updatedTs: nowTs,
          active: true,
        };
        await gatewayClient.upsertOverlay(overlay);
        await refreshOverlaysForInstrument(market.instrumentId);
      });
    },
    [gatewayClient, isReplayLockedNow, refreshOverlaysForInstrument, runMutation],
  );

  const editOverlayAsHuman = useCallback(
    async (
      overlayId: string,
      titleOrPatch: string | HumanOverlayEditInput,
      price?: DecimalStr,
    ) => {
      const epochAtStart = replayTransitionEpochRef.current;
      if (isReplayLockedNow()) return;
      await runMutation(async () => {
        if (isReplayLockedNow() || replayTransitionEpochRef.current !== epochAtStart) return;
        const market = activeMarketRef.current;
        const existing = overlays.find((o) => o.overlayId === overlayId);
        const patch: HumanOverlayEditInput =
          typeof titleOrPatch === "string"
            ? {
                title: titleOrPatch,
                ...(price && existing?.geometry.kind === "key_level"
                  ? { geometry: { ...existing.geometry, price } }
                  : {}),
              }
            : titleOrPatch;
        const saved = await persistHumanOverlayEdit(overlayId, patch, existing, epochAtStart);
        if (!saved) return;
        await refreshOverlaysForInstrument(existing?.instrumentId ?? market.instrumentId);
      });
    },
    [isReplayLockedNow, overlays, persistHumanOverlayEdit, refreshOverlaysForInstrument, runMutation],
  );

  const handleProtectedDeleteBlocked = useCallback(() => {
    showDrawingNotice(messages.scriptOverlayProtectedNotice);
  }, [messages.scriptOverlayProtectedNotice, showDrawingNotice]);

  const deactivateOverlay = useCallback(
    async (overlayId: string) => {
      if (isAnyReplayActiveRef.current || !gatewayClient.deactivateOverlay) return;
      await runMutation(async () => {
        const deactivated = await gatewayClient.deactivateOverlay!(overlayId);
        const impactedRules = Array.isArray(deactivated.impactedAlertRules)
          ? deactivated.impactedAlertRules
          : Array.isArray(deactivated.impactedAlerts)
            ? deactivated.impactedAlerts
            : null;
        const impactedCount = impactedRules
          ? impactedRules.length
          : Array.isArray(deactivated.impactedAlertIds)
            ? deactivated.impactedAlertIds.length
            : 0;
        if (impactedCount > 0) {
          const names = impactedRules
            ?.map((r) => r.name ?? r.title ?? r.alertId)
            .filter(Boolean)
            .join(", ");
          setErrorBanner(
            localeRef.current === "zh-CN"
              ? `已软停用图元，但有 ${impactedCount} 条活跃预警仍引用该图元（未自动修改）${names ? `：${names}` : ""}。`
              : `Overlay soft-deactivated, but ${impactedCount} active alert(s) still reference it${names ? `: ${names}` : ""}.`,
          );
        }
        await refreshOverlaysForInstrument(deactivated.instrumentId);
      });
    },
    [gatewayClient, refreshOverlaysForInstrument, runMutation],
  );

  const deactivateBriefing = useCallback(
    async (briefingId: string) => {
      if (isAnyReplayActiveRef.current || !gatewayClient.deactivateBriefing) return;
      await runMutation(async () => {
        const deactivated = await gatewayClient.deactivateBriefing!(briefingId);
        setBriefings((prev) =>
          briefingsIncludeArchivedRef.current
            ? prev.map((b) => (b.briefingId === deactivated.briefingId ? deactivated : b))
            : prev.filter((b) => b.briefingId !== deactivated.briefingId),
        );
        setAudits(await gatewayClient.listAuditRecords(20));
      });
    },
    [gatewayClient, runMutation],
  );

  const setBriefingsIncludeArchivedAction = useCallback(
    (include: boolean) => {
      briefingsIncludeArchivedRef.current = include;
      setBriefingsIncludeArchived(include);
      if (gatewayClient.listBriefings) {
        const market = activeMarketRef.current;
        void gatewayClient
          .listBriefings({
            instrumentId: market.instrumentId,
            timeframe: market.timeframe,
            ...(include ? { includeInactive: true } : {}),
          })
          .then(list => {
            if (activeMarketRef.current === market && include === briefingsIncludeArchivedRef.current) setBriefings(list);
          })
          .catch(() => {});
      }
    },
    [gatewayClient],
  );

  const clearAiOutputs = useCallback(async () => {
    const epochAtStart = replayTransitionEpochRef.current;
    if (isReplayLockedNow()) return;
    await runMutation(async () => {
      if (isReplayLockedNow() || replayTransitionEpochRef.current !== epochAtStart) return;
      const market = activeMarketRef.current;
      let impactedRules: ImpactedOverlayAlertInfo[] = [];
      if (gatewayClient.clearAiOutputs) {
        const cleaned = await gatewayClient.clearAiOutputs(market.instrumentId);
        if (Array.isArray(cleaned?.impactedAlertRules)) {
          impactedRules = [...cleaned.impactedAlertRules];
        }
      } else {
        const aiOverlays = overlays.filter((o) => o.active && o.source === "AI");
        const aiBriefs = briefings.filter((b) => b.active && b.source === "AI");
        const overlayResults = await Promise.all([
          ...aiOverlays.map((o) => gatewayClient.deactivateOverlay?.(o.overlayId)),
          ...aiBriefs.map((b) => gatewayClient.deactivateBriefing?.(b.briefingId)),
        ]);
        const seenAlertIds = new Set<string>();
        for (const res of overlayResults) {
          if (!res || typeof res !== "object" || !("impactedAlertRules" in res)) continue;
          const rules = (res as DeactivateOverlayResponse).impactedAlertRules;
          if (!Array.isArray(rules)) continue;
          for (const r of rules) {
            if (seenAlertIds.has(r.alertId)) continue;
            seenAlertIds.add(r.alertId);
            impactedRules.push(r);
          }
        }
      }
      if (impactedRules.length > 0) {
        const names = impactedRules
          .map((r) => r.name ?? r.title ?? r.alertId)
          .filter(Boolean)
          .join(", ");
        setErrorBanner(
          localeRef.current === "zh-CN"
            ? `已批量清理 AI 产出，但有 ${impactedRules.length} 条活跃预警仍引用被停用的图元（未自动修改）${names ? `：${names}` : ""}。`
            : `AI outputs cleared, but ${impactedRules.length} active alert(s) still reference deactivated overlay(s)${names ? `: ${names}` : ""}.`,
        );
      }
      const [overlayList, briefingList, auditList] = await Promise.all([
        gatewayClient.listOverlays(market.instrumentId, market.timeframe),
        gatewayClient.listBriefings
          ? gatewayClient
              .listBriefings({
                instrumentId: market.instrumentId,
                timeframe: market.timeframe,
                ...(briefingsIncludeArchivedRef.current ? { includeInactive: true } : {}),
              })
              .catch(() => [])
          : Promise.resolve([] as readonly MarketBriefing[]),
        gatewayClient.listAuditRecords(20),
      ]);
      setMarketData((cur) => ({
        ...cur,
        overlays: reconcileOverlays(overlayList, cur.overlays),
      }));
      setBriefings(briefingList);
      setAudits(auditList);
    });
  }, [briefings, gatewayClient, isReplayLockedNow, overlays, runMutation]);

  const refreshExecutionState = useCallback(
    async (subIdOverride?: string) => {
      const reqSeq = ++executionRefreshSeqRef.current;
      const targetSub = subIdOverride ?? activeSubAccountIdRef.current ?? "paper-default";
      try {
        const [
          accounts,
          summary,
          rounds,
          transfers,
          journal,
          journalSum,
          reconcileList,
          sysState,
          mergedAudits,
        ] = await Promise.all([
          gatewayClient.listSubAccounts ? gatewayClient.listSubAccounts().catch(() => []) : Promise.resolve([]),
          gatewayClient.getAccountSummary
            ? gatewayClient.getAccountSummary(targetSub).catch(() => null)
            : Promise.resolve(null),
          gatewayClient.listExecutionRounds
            ? gatewayClient.listExecutionRounds({ subAccountId: targetSub }).catch(() => [])
            : Promise.resolve([]),
          gatewayClient.listLedgerTransfers
            ? gatewayClient.listLedgerTransfers({ subAccountId: targetSub, limit: 100 }).catch(() => [])
            : Promise.resolve([]),
          gatewayClient.listTradeJournal
            ? gatewayClient.listTradeJournal({ subAccountId: targetSub, limit: 100 }).catch(() => [])
            : Promise.resolve([]),
          gatewayClient.getTradeJournalSummary
            ? gatewayClient.getTradeJournalSummary(targetSub).catch(() => null)
            : Promise.resolve(null),
          gatewayClient.listReconciliationReports
            ? gatewayClient.listReconciliationReports(targetSub, 20).catch(() => [])
            : Promise.resolve([]),
          gatewayClient.getSystemState().catch(() => null),
          fetchMergedAudits().catch(() => null),
        ]);
        if (
          reqSeq !== executionRefreshSeqRef.current ||
          targetSub !== activeSubAccountIdRef.current
        ) {
          return;
        }
        setSubAccounts(accounts);
        setAccountSummary(summary);
        setExecutionRounds(rounds);
        setLedgerTransfers(transfers);
        setTradeJournalEntries(journal);
        setTradeJournalSummary(journalSum);
        setReconciliationReports(reconcileList);
        if (sysState) {
          setSystemMode(sysState.mode);
        }
        if (mergedAudits) {
          setAudits(mergedAudits);
        }
      } catch {
        // Execution state reads fail softly when running against a read-only mock
      }
    },
    [fetchMergedAudits, gatewayClient],
  );

  const selectSubAccount = useCallback(
    (nextId: string) => {
      activeSubAccountIdRef.current = nextId;
      setActiveSubAccountId(nextId);
      setAccountSummary(null);
      setExecutionRounds([]);
      setLedgerTransfers([]);
      setTradeJournalEntries([]);
      setTradeJournalSummary(null);
      setReconciliationReports([]);
      void refreshExecutionState(nextId);
    },
    [refreshExecutionState],
  );

  const reviewDraft = useCallback(
    async (draftId: string, decision: "APPROVED" | "REJECTED", options?: ReviewDraftOptions) => {
      if (decision === "APPROVED" && isAnyReplayActiveRef.current) {
        return;
      }
      setErrorBanner(null);
      try {
        if (decision === "APPROVED" && ((!options?.fromCanvas && editingDraftId === draftId) ||
            activeSubAccountIdRef.current !== activeSubAccountId)) return;
        await gatewayClient.reviewDraft(draftId, decision, options);
        const market = activeMarketRef.current;
        const draftRequest = ++draftFetchSeq.current;
        const [draftList, auditList, overlayList] = await Promise.all([
          gatewayClient.listDrafts(undefined, "PENDING_REVIEW"),
          fetchMergedAudits(),
          gatewayClient.listOverlays(market.instrumentId, market.timeframe),
        ]);
        if (draftRequest === draftFetchSeq.current) setDrafts(draftList);
        setAudits(auditList);
        setMarketData((cur) => ({
          ...cur,
          overlays: reconcileOverlays(overlayList, cur.overlays),
        }));
        void refreshExecutionState();
      } catch (error) {
        setErrorBanner(error instanceof Error ? error.message : String(error));
        if (options?.fromCanvas || (error instanceof GatewayHttpError && error.code === "DRAFT_STALE")) {
          throw error;
        }
      }
    },
    [fetchMergedAudits, gatewayClient, refreshExecutionState, editingDraftId, activeSubAccountId],
  );

  const createAlertRule = useCallback(
    async (input: CreateAlertRuleInput) => {
      await runMutation(async () => {
        const nowTs = Date.now();
        const normalizeOperand = (operand: IndicatorOperand): IndicatorOperand =>
          operand.kind === "constant"
            ? { kind: "constant", value: assertDecimalStr(operand.value) }
            : operand.kind === "series"
              ? {
                  kind: "series",
                  pluginId: operand.pluginId,
                  seriesKey: operand.seriesKey,
                  params: { ...operand.params },
                }
              : operand;

        const condition: AlertRule["condition"] =
          input.kind === "overlay_touch"
            ? { kind: "overlay_touch", overlayId: input.value }
            : input.kind === "plugin_signal"
              ? {
                  kind: "plugin_signal",
                  pluginId: input.pluginId,
                  signalName: input.signalName,
                }
              : input.kind === "indicator_condition"
                ? {
                    kind: "indicator_condition",
                    lhs: normalizeOperand(input.lhs),
                    op: input.op,
                    rhs: normalizeOperand(input.rhs),
                    evaluationMode: input.evaluationMode,
                  }
                : { kind: input.kind, threshold: assertDecimalStr(input.value) };

        const rule: AlertRule = {
          alertId: `alert-${nowTs}-${Math.random().toString(36).slice(2, 8)}`,
          instrumentId,
          timeframe,
          name: input.name,
          condition,
          source: "HUMAN",
          status: "active",
          enabled: true,
          cooldownMs: 60_000,
          createdTs: nowTs,
          updatedTs: nowTs,
        };
        await gatewayClient.upsertAlertRule(rule);
        const [alertList, auditList] = await Promise.all([
          gatewayClient.listAlertRules(instrumentId),
          gatewayClient.listAuditRecords(20),
        ]);
        setAlerts(alertList);
        setAudits(auditList);
      });
    },
    [gatewayClient, instrumentId, runMutation, timeframe],
  );

  const openIndicatorAlertComposer = useCallback((prefill: IndicatorAlertPrefill) => {
    indicatorAlertPrefillSeqRef.current += 1;
    const clonedParams = prefill.params ? { ...prefill.params } : undefined;
    setIndicatorAlertPrefill({
      ...prefill,
      ...(clonedParams !== undefined ? { params: clonedParams } : {}),
      nonce: prefill.nonce ?? indicatorAlertPrefillSeqRef.current,
    });
    panelNavigatorRef.current?.("alerts");
  }, []);

  const clearIndicatorAlertPrefill = useCallback(() => {
    setIndicatorAlertPrefill(null);
  }, []);

  const registerChartIndicatorInstancesGetter = useCallback(
    (getter: () => readonly PluginInstanceDescriptor[]) => {
      chartIndicatorInstancesGetterRef.current = getter;
      return () => {
        if (chartIndicatorInstancesGetterRef.current === getter) {
          chartIndicatorInstancesGetterRef.current = null;
        }
      };
    },
    [],
  );

  const collectChartPluginInstances = useCallback((): readonly PluginInstanceDescriptor[] => {
    const collected = chartIndicatorInstancesGetterRef.current?.() ?? [];
    return collected.map((inst) => ({
      ...inst,
      ...(inst.params ? { params: { ...inst.params } } : {}),
    }));
  }, []);

  const pauseAlertRule = useCallback(
    async (alertId: string) => {
      await runMutation(async () => {
        if (gatewayClient.pauseAlertRule) {
          await gatewayClient.pauseAlertRule(alertId);
        } else {
          const existing = alerts.find((a) => a.alertId === alertId);
          if (existing) {
            await gatewayClient.upsertAlertRule({
              ...existing,
              status: "paused",
              enabled: false,
              updatedTs: Date.now(),
            });
          }
        }
        const [alertList, auditList] = await Promise.all([
          gatewayClient.listAlertRules(instrumentId),
          gatewayClient.listAuditRecords(20),
        ]);
        setAlerts(alertList);
        setAudits(auditList);
      });
    },
    [alerts, gatewayClient, instrumentId, runMutation],
  );

  const resumeAlertRule = useCallback(
    async (alertId: string) => {
      await runMutation(async () => {
        if (gatewayClient.resumeAlertRule) {
          await gatewayClient.resumeAlertRule(alertId);
        } else {
          const existing = alerts.find((a) => a.alertId === alertId);
          if (existing) {
            await gatewayClient.upsertAlertRule({
              ...existing,
              status: "active",
              enabled: true,
              updatedTs: Date.now(),
            });
          }
        }
        const [alertList, auditList] = await Promise.all([
          gatewayClient.listAlertRules(instrumentId),
          gatewayClient.listAuditRecords(20),
        ]);
        setAlerts(alertList);
        setAudits(auditList);
      });
    },
    [alerts, gatewayClient, instrumentId, runMutation],
  );

  const disableAlertRule = useCallback(
    async (alertId: string) => {
      await runMutation(async () => {
        await gatewayClient.disableAlertRule(alertId);
        const [alertList, auditList] = await Promise.all([
          gatewayClient.listAlertRules(instrumentId),
          gatewayClient.listAuditRecords(20),
        ]);
        setAlerts(alertList);
        setAudits(auditList);
      });
    },
    [gatewayClient, instrumentId, runMutation],
  );

  const handleRegisterReplayExiter = useCallback((exitFn: () => Promise<void>) => {
    replayExiterRef.current = exitFn;
    return () => {
      if (replayExiterRef.current === exitFn) {
        replayExiterRef.current = null;
      }
    };
  }, []);

  const handleBarReplayStateChange = useCallback(
    (active: boolean) => {
      if (
        inBarReplayRef.current !== active &&
        (active || replayTransitionPhaseRef.current === "idle")
      ) {
        bumpReplayIntentEpoch();
      }
      inBarReplayRef.current = active;
      setInBarReplay(active);
      syncExternalReplayLock();
    },
    [bumpReplayIntentEpoch, syncExternalReplayLock],
  );

  const handleSnapshotReplayPhaseChange = useCallback(
    (phase: "idle" | "entering" | "active" | "exiting") => {
      const prevPhase = snapshotBridgePhaseRef.current;
      if (prevPhase !== phase) {
        // Keep write-guard epoch advancing without canceling app-initiated replay intents (M15).
        replayTransitionEpochRef.current += 1;
      }
      snapshotBridgePhaseRef.current = phase;
      setSnapshotBridgePhase(phase);
      syncExternalReplayLock();
    },
    [syncExternalReplayLock],
  );

  const handleReplayExitFailed = useCallback(
    (message: string) => {
      bumpReplayIntentEpoch();
      setReplayExitFailedLockSync(true);
      setReplayTransitionPhaseSync("idle");
      syncExternalReplayLock();
      setErrorBanner(
        localeRef.current === "zh-CN"
          ? `退出回放失败（已保持写锁）：${message}`
          : `Failed to exit replay (write lock kept): ${message}`,
      );
    },
    [
      bumpReplayIntentEpoch,
      setReplayExitFailedLockSync,
      setReplayTransitionPhaseSync,
      syncExternalReplayLock,
    ],
  );

  const inspectSnapshot = useCallback(
    async (snapshotId: string, triggerMeta?: SnapshotReplayTriggerMeta) => {
      const reqEpoch = bumpReplayIntentEpoch();
      setErrorBanner(null);
      setReplayTransitionPhaseSync("entering");
      if (replayExiterRef.current) {
        try {
          await replayExiterRef.current();
        } catch (exitError) {
          if (replayIntentEpochRef.current === reqEpoch) {
            const msg = exitError instanceof Error ? exitError.message : String(exitError);
            setReplayExitFailedLockSync(true);
            setReplayTransitionPhaseSync("idle");
            syncExternalReplayLock();
            setErrorBanner(
              localeRef.current === "zh-CN"
                ? `退出回放失败（已保持写锁）：${msg}`
                : `Failed to exit replay (write lock kept): ${msg}`,
            );
          }
          return;
        }
        if (replayIntentEpochRef.current !== reqEpoch) return;
      }
      setReplayExitFailedLockSync(false);
      activeBacktestReplayRef.current = null;
      setActiveBacktestReplay(null);
      try {
        if (gatewayClient.replaySnapshot) {
          const payload = await gatewayClient.replaySnapshot(snapshotId);
          if (replayIntentEpochRef.current !== reqEpoch) return;
          const market = activeMarketRef.current;
          const replayState = buildReplayState(
            payload,
            market.instrumentId,
            market.timeframe,
            triggerMeta,
            localeRef.current,
          );
          setInspectedSnapshot(payload.snapshot);
          focusedReplayRef.current = replayState;
          setFocusedReplay(replayState);
          setReplayTransitionPhaseSync("idle");
          syncFallbackFocusedStream();
          return;
        }
        const snapshot = await gatewayClient.getSnapshot(snapshotId);
        if (replayIntentEpochRef.current !== reqEpoch) return;
        setInspectedSnapshot(snapshot);
        setReplayTransitionPhaseSync("idle");
      } catch (error) {
        if (replayIntentEpochRef.current !== reqEpoch) return;
        setReplayTransitionPhaseSync("idle");
        setErrorBanner(error instanceof Error ? error.message : String(error));
      }
    },
    [
      bumpReplayIntentEpoch,
      gatewayClient,
      setReplayExitFailedLockSync,
      setReplayTransitionPhaseSync,
      syncExternalReplayLock,
      syncFallbackFocusedStream,
    ],
  );

  const exitSnapshotReplay = useCallback(() => {
    bumpReplayIntentEpoch();
    const hadFocusedReplay = focusedReplayRef.current !== null;
    if (hadFocusedReplay) {
      focusedReplayRef.current = null;
      setFocusedReplay(null);
    }
    setReplayExitFailedLockSync(false);
    setReplayTransitionPhaseSync("idle");
    if (!hadFocusedReplay) {
      return;
    }
    const market = activeMarketRef.current;
    setBriefingsIncludeArchivedAction(briefingsIncludeArchivedRef.current);
    void refreshActiveMarket(market.instrumentId, market.timeframe, true);
  }, [
    bumpReplayIntentEpoch,
    setBriefingsIncludeArchivedAction,
    refreshActiveMarket,
    setReplayExitFailedLockSync,
    setReplayTransitionPhaseSync,
  ]);

  const refreshVelaAlertsAndAudits = useCallback(async () => {
    try {
      const [alertList, auditList] = await Promise.all([
        gatewayClient.listAlertRules(activeMarketRef.current.instrumentId),
        gatewayClient.listAuditRecords(20),
      ]);
      setAlerts(alertList);
      setAudits(auditList);
    } catch {
      // Non-fatal refresh error
    }
  }, [gatewayClient]);

  const refreshVelaPluginsAndAudits = useCallback(async () => {
    try {
      const [pluginList, auditList] = await Promise.all([
        gatewayClient.listPlugins(),
        gatewayClient.listAuditRecords(20),
      ]);
      setPlugins(pluginList);
      setAudits(auditList);
    } catch {
      // Non-fatal refresh error
    }
  }, [gatewayClient]);

  const clearInspectedSnapshot = useCallback(() => {
    setInspectedSnapshot(null);
  }, []);

  const clearPendingTrajectoryFocus = useCallback(() => {
    setPendingTrajectoryFocus(null);
  }, []);

  const queryCounterfactualBars = useCallback(
    async (input: {
      readonly instrumentId: string;
      readonly timeframe: Timeframe;
      readonly cutoffTs?: number;
      readonly limitBars?: number;
    }): Promise<readonly BarRecord[]> => {
      const view = await gatewayClient.queryBars(
        input.instrumentId,
        input.timeframe,
        input.cutoffTs,
        input.limitBars ?? 60,
        false,
      );
      return view.bars;
    },
    [gatewayClient],
  );

  const focusConclusionInTrade = useCallback(
    async (conclusion: AnalysisConclusion) => {
      const targetInstrument = conclusion.instrumentIds[0];
      const rawTimeframe = conclusion.timeframes[0];
      const targetTimeframe =
        rawTimeframe && TIMEFRAMES.includes(rawTimeframe) ? rawTimeframe : undefined;
      const centerTs = conclusion.cutoffTs ?? conclusion.createdTs;
      const snapshotId = conclusion.snapshotIds[0];
      const reqEpoch = bumpReplayIntentEpoch();
      setReplayTransitionPhaseSync("exiting");
      if (replayExiterRef.current) {
        try {
          await replayExiterRef.current();
        } catch (exitError) {
          if (replayIntentEpochRef.current === reqEpoch) {
            const msg = exitError instanceof Error ? exitError.message : String(exitError);
            setReplayExitFailedLockSync(true);
            setReplayTransitionPhaseSync("idle");
            syncExternalReplayLock();
            setErrorBanner(
              localeRef.current === "zh-CN"
                ? `退出回放失败（已保持写锁）：${msg}`
                : `Failed to exit replay (write lock kept): ${msg}`,
            );
          }
          return;
        }
        if (replayIntentEpochRef.current !== reqEpoch) return;
      }
      setReplayExitFailedLockSync(false);
      setActiveBacktestReplay(null);
      activeBacktestReplayRef.current = null;
      if (!snapshotId && focusedReplayRef.current) {
        focusedReplayRef.current = null;
        setFocusedReplay(null);
        const market = activeMarketRef.current;
        void refreshActiveMarket(market.instrumentId, market.timeframe, true);
      }
      if (!snapshotId) {
        setReplayTransitionPhaseSync("idle");
      }
      setFocusedConclusionId(conclusion.conclusionId);
      setActiveWorkspaceMode("trade");
      if (!snapshotId) {
        if (
          targetInstrument &&
          targetInstrument !== activeMarketRef.current.instrumentId
        ) {
          setInstrumentId(targetInstrument);
        }
        if (
          targetTimeframe &&
          targetTimeframe !== activeMarketRef.current.timeframe
        ) {
          setTimeframe(targetTimeframe);
        }
      }
      trajectoryFocusSeqRef.current += 1;
      setPendingTrajectoryFocus({
        conclusionId: conclusion.conclusionId,
        ...(snapshotId ? { snapshotId } : {}),
        centerTs,
        ...(targetInstrument ? { instrumentId: targetInstrument } : {}),
        ...(targetTimeframe ? { timeframe: targetTimeframe } : {}),
        nonce: trajectoryFocusSeqRef.current,
      });
      if (snapshotId) {
        await inspectSnapshot(snapshotId, {
          triggerTs: centerTs,
          triggerLabel: conclusion.title,
        });
      }
    },
    [
      bumpReplayIntentEpoch,
      inspectSnapshot,
      refreshActiveMarket,
      setInstrumentId,
      setReplayExitFailedLockSync,
      setReplayTransitionPhaseSync,
      setTimeframe,
      syncExternalReplayLock,
    ],
  );

  const openConclusionInAudit = useCallback((conclusionId: string) => {
    setFocusedConclusionId(conclusionId);
    setActiveWorkspaceMode("audit");
  }, []);

  const refreshConclusions = useCallback(
    async (filter?: AnalysisConclusionListFilter) => {
      const nextFilter = filter ?? activeConclusionsFilterRef.current;
      activeConclusionsFilterRef.current = nextFilter;
      if (!gatewayClient.listConclusions) return;
      setConclusionsLoading(true);
      try {
        const page = await gatewayClient.listConclusions({
          ...nextFilter,
          limit: nextFilter.limit ?? 50,
        });
        setConclusions(page.items);
        setConclusionsTotalCount(page.totalCount);
        setConclusionsNextCursor(page.nextCursor);
      } catch (error) {
        setErrorBanner(error instanceof Error ? error.message : String(error));
      } finally {
        setConclusionsLoading(false);
      }
    },
    [gatewayClient],
  );

  const loadMoreConclusions = useCallback(async () => {
    if (!gatewayClient.listConclusions || conclusionsNextCursor === null || conclusionsLoading) {
      return;
    }
    setConclusionsLoading(true);
    try {
      const page = await gatewayClient.listConclusions({
        ...activeConclusionsFilterRef.current,
        beforeSeq: conclusionsNextCursor,
        limit: activeConclusionsFilterRef.current.limit ?? 50,
      });
      setConclusions((prev) => {
        const seen = new Set(prev.map((item) => item.conclusionId));
        return [...prev, ...page.items.filter((item) => !seen.has(item.conclusionId))];
      });
      setConclusionsTotalCount(page.totalCount);
      setConclusionsNextCursor(page.nextCursor);
    } catch (error) {
      setErrorBanner(error instanceof Error ? error.message : String(error));
    } finally {
      setConclusionsLoading(false);
    }
  }, [conclusionsLoading, conclusionsNextCursor, gatewayClient]);

  const exportConclusions = useCallback(
    async (
      filter?: AnalysisConclusionListFilter,
      format: AnalysisConclusionExportFormat = "markdown",
    ): Promise<AnalysisConclusionExportResult | null> => {
      if (!gatewayClient.exportConclusions) return null;
      return gatewayClient.exportConclusions(filter ?? activeConclusionsFilterRef.current, format);
    },
    [gatewayClient],
  );

  const freezeCurrentSnapshot = useCallback(async (): Promise<EvidenceSnapshot | null> => {
    if (!gatewayClient.freezeSnapshot || isAnyReplayActiveRef.current) {
      return null;
    }
    const market = activeMarketRef.current;
    setFreezingSnapshot(true);
    setErrorBanner(null);
    try {
      const limitBars = Math.min(Math.max(200, marketBarsRef.current.length), 2000);
      const pluginInstances = collectChartPluginInstances();
      const created = await gatewayClient.freezeSnapshot({
        instrumentId: market.instrumentId,
        timeframe: market.timeframe,
        cutoffTs: Date.now(),
        limitBars,
        includeDerivatives: true,
        reason: "MANUAL_VIEW",
        ...(pluginInstances.length > 0 ? { pluginInstances } : {}),
      });
      setSnapshots((prev) =>
        [created, ...prev.filter((item) => item.snapshotId !== created.snapshotId)].slice(0, 50),
      );
      setInspectedSnapshot(created);
      void gatewayClient.listAuditRecords(20).then(setAudits).catch(() => {});
      return created;
    } catch (error) {
      setErrorBanner(error instanceof Error ? error.message : String(error));
      return null;
    } finally {
      setFreezingSnapshot(false);
    }
  }, [collectChartPluginInstances, gatewayClient]);

  useEffect(() => {
    if (systemMode === "LATCHED_STOP") {
      setStopRequestState("locked");
      return;
    }
    setStopRequestState((prev) => (prev === "locked" ? "idle" : prev));
    setUnlockDialogOpen(false);
    setUnlockError(null);
  }, [systemMode]);

  useEffect(() => {
    if (!unlockDialogOpen || typeof document === "undefined") return;
    unlockCancelBtnRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !unlockPending) {
        setUnlockDialogOpen(false);
        setUnlockError(null);
        const trigger = unlockTriggerRef.current;
        unlockTriggerRef.current = null;
        if (trigger && trigger.isConnected) {
          trigger.focus();
        }
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [unlockDialogOpen, unlockPending]);

  const triggerLatchingStop = useCallback(
    async (reason: string): Promise<SystemModeActionResult> => {
      if (stopInFlightRef.current) {
        return { ok: false, error: messages.emergencyStopPendingBtn };
      }
      if (systemMode === "LATCHED_STOP") {
        return { ok: true, mode: "LATCHED_STOP" };
      }
      stopInFlightRef.current = true;
      setStopRequestState("pending");
      setErrorBanner(null);
      try {
        const res = await gatewayClient.triggerLatchingStop(reason);
        if (!res || res.mode !== "LATCHED_STOP") {
          const returnedMode = res && typeof res.mode === "string" ? res.mode : undefined;
          if (returnedMode) {
            setSystemMode(returnedMode);
          }
          const msg = messages.stopUnconfirmedError(returnedMode);
          setStopRequestState("unconfirmed");
          setErrorBanner(msg);
          return returnedMode
            ? { ok: false, mode: returnedMode, error: msg }
            : { ok: false, error: msg };
        }
        setSystemMode("LATCHED_STOP");
        setStopRequestState("locked");
        let auditError: string | undefined;
        try {
          setAudits(await gatewayClient.listAuditRecords(20));
        } catch (error) {
          auditError = error instanceof Error ? error.message : String(error);
          setErrorBanner(`${messages.auditRefreshFailedPrefix}${auditError}`);
        }
        return auditError ? { ok: true, mode: res.mode, auditError } : { ok: true, mode: res.mode };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        setStopRequestState("unconfirmed");
        setErrorBanner(msg);
        return { ok: false, error: msg };
      } finally {
        stopInFlightRef.current = false;
      }
    },
    [gatewayClient, messages, systemMode],
  );

  const releaseLatchingStop = useCallback(async (): Promise<SystemModeActionResult> => {
    setErrorBanner(null);
    try {
      const res = await gatewayClient.releaseLatchingStop();
      if (!res || typeof res.mode !== "string") {
        setErrorBanner(messages.unlockStillLockedError);
        return { ok: false, error: messages.unlockStillLockedError };
      }
      setSystemMode(res.mode);
      if (res.mode === "LATCHED_STOP") {
        setStopRequestState("locked");
        setErrorBanner(messages.unlockStillLockedError);
        return { ok: false, mode: res.mode, error: messages.unlockStillLockedError };
      }
      setStopRequestState("idle");
      let auditError: string | undefined;
      try {
        setAudits(await gatewayClient.listAuditRecords(20));
      } catch (error) {
        auditError = error instanceof Error ? error.message : String(error);
        setErrorBanner(`${messages.auditRefreshFailedPrefix}${auditError}`);
      }
      return auditError ? { ok: true, mode: res.mode, auditError } : { ok: true, mode: res.mode };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setErrorBanner(msg);
      return { ok: false, error: msg };
    }
  }, [gatewayClient, messages]);

  const requestUnlockConfirm = useCallback(() => {
    if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
      unlockTriggerRef.current = document.activeElement;
    }
    setUnlockError(null);
    setUnlockDialogOpen(true);
  }, []);

  const closeUnlockConfirm = useCallback(() => {
    if (unlockPending) return;
    setUnlockDialogOpen(false);
    setUnlockError(null);
    const trigger = unlockTriggerRef.current;
    unlockTriggerRef.current = null;
    if (trigger && trigger.isConnected) {
      trigger.focus();
    }
  }, [unlockPending]);

  const confirmUnlockFromDialog = useCallback(async () => {
    if (unlockPending) return;
    setUnlockPending(true);
    setUnlockError(null);
    try {
      const res = await releaseLatchingStop();
      if (!res.ok) {
        setUnlockError(res.error);
        return;
      }
      setUnlockDialogOpen(false);
      setUnlockError(null);
      unlockTriggerRef.current = null;
    } finally {
      setUnlockPending(false);
    }
  }, [releaseLatchingStop, unlockPending]);

  const focusedEffectiveInstrumentId = focusedReplay
    ? focusedReplay.snapshot.instrumentId
    : instrumentId;

  const activeInstrument = useMemo(
    () => instruments.find((i) => i.instrumentId === focusedEffectiveInstrumentId) ?? null,
    [instruments, focusedEffectiveInstrumentId],
  );

  const activeVenue = useMemo(() => {
    if (activeInstrument?.venue) return activeInstrument.venue;
    if (focusedEffectiveInstrumentId.includes(":")) {
      return focusedEffectiveInstrumentId.split(":")[0]!.toLowerCase();
    }
    return venues.find((v) => v.status === "ACTIVE")?.venue ?? "binance";
  }, [activeInstrument, focusedEffectiveInstrumentId, venues]);

  const discoverVenueInstruments = useCallback(
    async (
      venue: string,
      options?: {
        readonly search?: string;
        readonly refresh?: boolean;
        readonly contractType?: ContractType;
      },
    ) => gatewayClient.discoverVenueInstruments(venue, options),
    [gatewayClient],
  );

  const selectInstrumentFromVenue = useCallback(
    async (venue: string, nextInstrumentId: string): Promise<string | void> => {
      let selectedId: string | undefined;
      await runMutation(async () => {
        const selected = await gatewayClient.selectVenueInstrument(venue, nextInstrumentId);
        const [instrumentList, auditList] = await Promise.all([
          gatewayClient.listInstruments(),
          gatewayClient.listAuditRecords(20),
        ]);
        setInstruments(instrumentList);
        setAudits(auditList);
        setInstrumentId(selected.instrumentId);
        selectedId = selected.instrumentId;
      });
      return selectedId;
    },
    [gatewayClient, runMutation, setInstrumentId],
  );

  const openDownloadsModal = useCallback((preselectedInstrument?: Instrument) => {
    setDownloadPreselectInstrument(preselectedInstrument ?? null);
    setDownloadsOpen(true);
  }, []);

  const enqueueDownloadJob = useCallback(
    async (input: CreateDownloadJobInput): Promise<DownloadJob> => {
      if (!gatewayClient.enqueueDownloadJob) {
        throw new Error(getWorkbenchMessages(localeRef.current).apiUnavailableError("Download"));
      }
      const created = await gatewayClient.enqueueDownloadJob(input);
      knownDownloadJobIdsRef.current.add(created.jobId);
      setDownloadJobs((prev) => {
        const idx = prev.findIndex((j) => j.jobId === created.jobId);
        if (idx >= 0) {
          const next = [...prev];
          next[idx] = created;
          return next;
        }
        return [created, ...prev];
      });
      void refreshLocalDatasets();
      return created;
    },
    [gatewayClient, refreshLocalDatasets],
  );

  const controlDownloadJob = useCallback(
    async (jobId: string, action: "pause" | "resume" | "cancel") => {
      await runMutation(async () => {
        if (!gatewayClient.controlDownloadJob) return;
        const updated = await gatewayClient.controlDownloadJob(jobId, action);
        setDownloadJobs((prev) => {
          const idx = prev.findIndex((j) => j.jobId === updated.jobId);
          if (idx >= 0) {
            const next = [...prev];
            next[idx] = updated;
            return next;
          }
          return [updated, ...prev];
        });
      });
    },
    [gatewayClient, runMutation],
  );

  const syncLocalDatasets = useCallback(
    async (targetInstrumentId?: string): Promise<IncrementalSyncResult> => {
      if (!gatewayClient.syncLocalDatasets) {
        throw new Error(getWorkbenchMessages(localeRef.current).apiUnavailableError("Download sync"));
      }
      const result = await gatewayClient.syncLocalDatasets(
        targetInstrumentId ? { instrumentId: targetInstrumentId } : {},
      );
      if (result.enqueuedJobs.length > 0) {
        for (const job of result.enqueuedJobs) {
          knownDownloadJobIdsRef.current.add(job.jobId);
        }
        setDownloadJobs((prev) => {
          const next = [...prev];
          for (const job of result.enqueuedJobs) {
            const idx = next.findIndex((j) => j.jobId === job.jobId);
            if (idx >= 0) {
              next[idx] = job;
            } else {
              next.unshift(job);
            }
          }
          return next;
        });
      }
      await refreshLocalDatasets();
      return result;
    },
    [gatewayClient, refreshLocalDatasets],
  );

  const clearViewingCache = useCallback(
    async (targetInstrumentId?: string): Promise<ClearViewingCacheResult> => {
      if (!gatewayClient.clearViewingCache) {
        throw new Error(getWorkbenchMessages(localeRef.current).apiUnavailableError("Viewing cache"));
      }
      const res = await gatewayClient.clearViewingCache(targetInstrumentId);
      setViewingCacheStats(res.remainingStats);
      void gatewayClient.listAuditRecords(20).then(setAudits).catch(() => {});
      return res;
    },
    [gatewayClient],
  );

  const deleteArchivedDataset = useCallback(
    async (targetInstrumentId: string): Promise<DeleteArchivedDatasetResult> => {
      if (!gatewayClient.deleteArchivedDataset) {
        throw new Error(getWorkbenchMessages(localeRef.current).apiUnavailableError("Archive deletion"));
      }
      const res = await gatewayClient.deleteArchivedDataset(targetInstrumentId);
      await refreshLocalDatasets();
      void gatewayClient.listAuditRecords(20).then(setAudits).catch(() => {});
      return res;
    },
    [gatewayClient, refreshLocalDatasets],
  );

  const togglePinnedCollector = useCallback(
    async (targetInstrumentId: string) => {
      await runMutation(async () => {
        if (!gatewayClient.setPinnedCollectors) return;
        const nextIds = pinnedCollectors.includes(targetInstrumentId)
          ? pinnedCollectors.filter((id) => id !== targetInstrumentId)
          : [...pinnedCollectors, targetInstrumentId];
        const res = await gatewayClient.setPinnedCollectors(nextIds);
        setPinnedCollectors(res.instrumentIds);
        setAudits(await gatewayClient.listAuditRecords(20));
      });
    },
    [gatewayClient, pinnedCollectors, runMutation],
  );

  const upsertWatchlistState = useCallback((saved: ObservationWatchlist) => {
    watchlistsVersionRef.current += 1;
    if (!saved.active) {
      const prevTs = deactivatedWatchlistVersionsRef.current.get(saved.watchlistId);
      if (prevTs === undefined || saved.updatedTs > prevTs) {
        deactivatedWatchlistVersionsRef.current.set(saved.watchlistId, saved.updatedTs);
      }
    }
    setWatchlists((prev) =>
      upsertWatchlistInList(prev, saved, deactivatedWatchlistVersionsRef.current),
    );
  }, []);

  const toggleWatchInstrument = useCallback(
    async (targetInstrumentId: string) => {
      const normalized = targetInstrumentId.trim();
      if (!normalized) return;
      await runMutation(async () => {
        if (!gatewayClient.upsertWatchlist || !gatewayClient.patchWatchlist) return;
        const humanLists = watchlists.filter((wl) => wl.active && wl.source === "HUMAN");
        const containingLists = humanLists.filter((wl) => wl.instrumentIds.includes(normalized));
        if (containingLists.length > 0) {
          for (const wl of containingLists) {
            const saved = await gatewayClient.patchWatchlist(wl.watchlistId, {
              removeInstrumentIds: [normalized],
            });
            upsertWatchlistState(saved);
          }
        } else {
          const preferred =
            humanLists.find((wl) => wl.watchlistId === "wl-human-favorites") ?? humanLists[0];
          const saved = preferred
            ? await gatewayClient.patchWatchlist(preferred.watchlistId, {
                addInstrumentIds: [normalized],
              })
            : await gatewayClient.upsertWatchlist({
                watchlistId: "wl-human-favorites",
                name: locale === "zh-CN" ? "我的关注" : "My Watchlist",
                instrumentIds: [normalized],
              });
          upsertWatchlistState(saved);
        }
        setAudits(await gatewayClient.listAuditRecords(20));
      });
    },
    [gatewayClient, locale, runMutation, upsertWatchlistState, watchlists],
  );

  const createHumanWatchlist = useCallback(
    async (
      name: string,
      instrumentIds: readonly string[] = [],
    ): Promise<ObservationWatchlist | null> => {
      const trimmed = name.trim();
      if (!trimmed || !gatewayClient.upsertWatchlist) return null;
      let created: ObservationWatchlist | null = null;
      await runMutation(async () => {
        created = await gatewayClient.upsertWatchlist!({
          name: trimmed,
          instrumentIds: [...instrumentIds],
        });
        upsertWatchlistState(created);
        setAudits(await gatewayClient.listAuditRecords(20));
      });
      return created;
    },
    [gatewayClient, runMutation, upsertWatchlistState],
  );

  const updateHumanWatchlist = useCallback(
    async (
      watchlistId: string,
      patch: PatchWatchlistPayload,
    ): Promise<ObservationWatchlist | null> => {
      if (!gatewayClient.patchWatchlist) return null;
      let updated: ObservationWatchlist | null = null;
      await runMutation(async () => {
        updated = await gatewayClient.patchWatchlist!(watchlistId, patch);
        upsertWatchlistState(updated);
        setAudits(await gatewayClient.listAuditRecords(20));
      });
      return updated;
    },
    [gatewayClient, runMutation, upsertWatchlistState],
  );

  const deactivateHumanWatchlist = useCallback(
    async (watchlistId: string): Promise<void> => {
      if (!gatewayClient.deactivateWatchlist) return;
      await runMutation(async () => {
        const deactivated = await gatewayClient.deactivateWatchlist!(watchlistId);
        upsertWatchlistState(deactivated);
        setAudits(await gatewayClient.listAuditRecords(20));
      });
    },
    [gatewayClient, runMutation, upsertWatchlistState],
  );

  const updateScannerConfig = useCallback(
    async (patch: UpdateScannerConfigInput): Promise<void> => {
      if (!gatewayClient.updateScannerConfig) return;
      await runMutation(
        async () => {
          const configSeq = ++scannerConfigReqSeqRef.current;
          const poolSeq = ++candidatePoolReqSeqRef.current;
          const res = await gatewayClient.updateScannerConfig!(patch);
          commitScannerConfig(res.config, configSeq);
          commitCandidatePool(res.pool, poolSeq);
        },
        { rethrow: true },
      );
      void Promise.allSettled([
        gatewayClient.getMarketTickers
          ? (() => {
              const tickerSeq = ++marketTickersReqSeqRef.current;
              return gatewayClient.getMarketTickers().then((list) => {
                if (tickerSeq >= marketTickersAppliedSeqRef.current) {
                  marketTickersAppliedSeqRef.current = tickerSeq;
                  setMarketTickers(list);
                }
              });
            })()
          : Promise.resolve(),
        gatewayClient.listAuditRecords(20).then(setAudits),
      ]);
    },
    [commitCandidatePool, commitScannerConfig, gatewayClient, runMutation],
  );

  const refreshMarketScanner = useCallback(async (): Promise<void> => {
    if (!gatewayClient.refreshMarketScanner) return;
    await runMutation(async () => {
      const poolSeq = ++candidatePoolReqSeqRef.current;
      const pool = await gatewayClient.refreshMarketScanner!();
      commitCandidatePool(pool, poolSeq);
      if (gatewayClient.getMarketTickers) {
        const tickerSeq = ++marketTickersReqSeqRef.current;
        const list = await gatewayClient.getMarketTickers();
        if (tickerSeq >= marketTickersAppliedSeqRef.current) {
          marketTickersAppliedSeqRef.current = tickerSeq;
          setMarketTickers(list);
        }
      }
      setAudits(await gatewayClient.listAuditRecords(20));
    });
  }, [commitCandidatePool, gatewayClient, runMutation]);

  const applyWatchlistAlertMutationResult = useCallback((rule: WatchlistAlertRule): number => {
    watchlistAlertsVersionRef.current += 1;
    if (rule.status === "deactivated") {
      const prevTs = deactivatedWatchlistAlertVersionsRef.current.get(rule.watchlistAlertId);
      if (prevTs === undefined || rule.updatedTs > prevTs) {
        deactivatedWatchlistAlertVersionsRef.current.set(rule.watchlistAlertId, rule.updatedTs);
      }
    }
    setWatchlistAlerts((prev) =>
      upsertWatchlistAlertInList(prev, rule, deactivatedWatchlistAlertVersionsRef.current),
    );
    return watchlistAlertsVersionRef.current;
  }, []);

  const refreshWatchlistAlertsAndAudits = useCallback(
    (refreshGen: number) => {
      void Promise.allSettled([
        gatewayClient.listWatchlistAlertRules
          ? gatewayClient.listWatchlistAlertRules().then((rules) => {
              if (watchlistAlertsVersionRef.current === refreshGen) {
                setWatchlistAlerts((prev) =>
                  reconcileAuthoritativeWatchlistAlerts(
                    prev,
                    rules,
                    deactivatedWatchlistAlertVersionsRef.current,
                  ),
                );
              }
            })
          : Promise.resolve(),
        gatewayClient.listAuditRecords(20).then(setAudits),
      ]);
    },
    [gatewayClient],
  );

  const createWatchlistAlertRule = useCallback(
    async (input: UpsertWatchlistAlertPayload): Promise<void> => {
      if (!gatewayClient.upsertWatchlistAlertRule) return;
      let refreshGen: number | null = null;
      await runMutation(
        async () => {
          const created = await gatewayClient.upsertWatchlistAlertRule!(input);
          refreshGen = applyWatchlistAlertMutationResult(created);
        },
        { rethrow: true },
      );
      if (refreshGen !== null) {
        refreshWatchlistAlertsAndAudits(refreshGen);
      }
    },
    [applyWatchlistAlertMutationResult, gatewayClient, refreshWatchlistAlertsAndAudits, runMutation],
  );

  const pauseWatchlistAlertRule = useCallback(
    async (watchlistAlertId: string): Promise<void> => {
      if (!gatewayClient.pauseWatchlistAlertRule) return;
      let refreshGen: number | null = null;
      await runMutation(async () => {
        const updated = await gatewayClient.pauseWatchlistAlertRule!(watchlistAlertId);
        refreshGen = applyWatchlistAlertMutationResult(updated);
      });
      if (refreshGen !== null) {
        refreshWatchlistAlertsAndAudits(refreshGen);
      }
    },
    [applyWatchlistAlertMutationResult, gatewayClient, refreshWatchlistAlertsAndAudits, runMutation],
  );

  const resumeWatchlistAlertRule = useCallback(
    async (watchlistAlertId: string): Promise<void> => {
      if (!gatewayClient.resumeWatchlistAlertRule) return;
      let refreshGen: number | null = null;
      await runMutation(async () => {
        const updated = await gatewayClient.resumeWatchlistAlertRule!(watchlistAlertId);
        refreshGen = applyWatchlistAlertMutationResult(updated);
      });
      if (refreshGen !== null) {
        refreshWatchlistAlertsAndAudits(refreshGen);
      }
    },
    [applyWatchlistAlertMutationResult, gatewayClient, refreshWatchlistAlertsAndAudits, runMutation],
  );

  const deactivateWatchlistAlertRule = useCallback(
    async (watchlistAlertId: string): Promise<void> => {
      if (!gatewayClient.deactivateWatchlistAlertRule) return;
      let refreshGen: number | null = null;
      await runMutation(async () => {
        const res = await gatewayClient.deactivateWatchlistAlertRule!(watchlistAlertId);
        refreshGen = applyWatchlistAlertMutationResult(res.watchlistAlert);
      });
      if (refreshGen !== null) {
        refreshWatchlistAlertsAndAudits(refreshGen);
      }
    },
    [applyWatchlistAlertMutationResult, gatewayClient, refreshWatchlistAlertsAndAudits, runMutation],
  );

  const openWatchlistAlertComposer = useCallback(
    (prefill: Omit<WatchlistAlertPrefill, "nonce">) => {
      watchlistAlertPrefillSeqRef.current += 1;
      setWatchlistAlertPrefill({
        ...prefill,
        nonce: watchlistAlertPrefillSeqRef.current,
      });
      panelNavigatorRef.current?.("alerts");
    },
    [],
  );

  const clearWatchlistAlertPrefill = useCallback(() => {
    setWatchlistAlertPrefill(null);
  }, []);

  const loadMoreHistory = useCallback(
    async (explicitBeforeTs?: number) => {
      if (focusedReplayRef.current) return;
      if (
        marketLoadingRef.current ||
        marketLoadingMoreRef.current ||
        !marketData.hasMoreHistory
      ) {
        return;
      }
      const oldestTs = explicitBeforeTs ?? marketBarsRef.current[0]?.tsEvent;
      if (oldestTs === undefined) {
        return;
      }
      const reqSeq = marketReqSeqRef.current;
      const targetInstrumentId = activeMarketRef.current.instrumentId;
      const targetTimeframe = activeMarketRef.current.timeframe;
      marketLoadingMoreRef.current = true;
      setMarketData((cur) => ({ ...cur, loadingMoreHistory: true }));
      try {
        const olderView = await gatewayClient.queryBars(
          targetInstrumentId,
          targetTimeframe,
          Date.now(),
          HISTORY_PAGE_BARS,
          true,
          oldestTs,
        );
        if (reqSeq !== marketReqSeqRef.current) {
          return;
        }
        const olderBars = olderView.bars.filter((b) => b.tsEvent < oldestTs);
        if (olderBars.length === 0) {
          setMarketData((cur) => ({ ...cur, hasMoreHistory: false }));
          return;
        }

        let mergedCount = marketBarsRef.current.length + olderBars.length;
        setMarketData((cur) => {
          const byTs = new Map<number, BarRecord>();
          for (const b of olderBars) {
            byTs.set(b.tsEvent, b);
          }
          for (const b of cur.bars) {
            byTs.set(b.tsEvent, b);
          }
          const merged = Array.from(byTs.values()).sort((a, b) => a.tsEvent - b.tsEvent);
          mergedCount = merged.length;
          marketBarsRef.current = merged;
          return {
            ...cur,
            bars: merged,
            derivatives: mergeDerivativeRecords(cur.derivatives, olderView.derivatives),
          };
        });

        scheduleChartStateRefresh(
          targetInstrumentId,
          targetTimeframe,
          mergedCount,
          reqSeq,
        );
      } catch (error) {
        if (reqSeq === marketReqSeqRef.current) {
          setErrorBanner(error instanceof Error ? error.message : String(error));
        }
      } finally {
        if (reqSeq === marketReqSeqRef.current) {
          marketLoadingMoreRef.current = false;
          setMarketData((cur) => ({ ...cur, loadingMoreHistory: false }));
        }
      }
    },
    [gatewayClient, marketData.hasMoreHistory, scheduleChartStateRefresh],
  );

  const submitResearchJob = useCallback(
    async (request: ResearchScanJobRequest): Promise<ResearchScanJobRecord> => {
      if (!gatewayClient.submitResearchJob) {
        throw new Error(getWorkbenchMessages(localeRef.current).apiUnavailableError("Research job submission"));
      }
      const job = await gatewayClient.submitResearchJob(request);
      void gatewayClient.listAuditRecords(20).then(setAudits).catch(() => {});
      return job;
    },
    [gatewayClient],
  );

  const listResearchJobs = useCallback(
    async (limit?: number): Promise<readonly ResearchScanJobSummary[]> => {
      if (!gatewayClient.listResearchJobs) {
        return [];
      }
      return gatewayClient.listResearchJobs(limit);
    },
    [gatewayClient],
  );

  const getResearchJob = useCallback(
    async (jobId: string): Promise<ResearchScanJobRecord> => {
      if (!gatewayClient.getResearchJob) {
        throw new Error(getWorkbenchMessages(localeRef.current).apiUnavailableError("Research job query"));
      }
      return gatewayClient.getResearchJob(jobId);
    },
    [gatewayClient],
  );

  const cancelResearchJob = useCallback(
    async (jobId: string): Promise<ResearchScanJobRecord> => {
      if (!gatewayClient.cancelResearchJob) {
        throw new Error(getWorkbenchMessages(localeRef.current).apiUnavailableError("Research job cancel"));
      }
      const job = await gatewayClient.cancelResearchJob(jobId);
      void gatewayClient.listAuditRecords(20).then(setAudits).catch(() => {});
      return job;
    },
    [gatewayClient],
  );

  const setTradingModeAction = useCallback(
    async (mode: SystemTradingMode, reason: string): Promise<SystemModeActionResult> => {
      if (isAnyReplayActiveRef.current) {
        return { ok: false, error: messages.apiUnavailableError("Trading mode switch during replay") };
      }
      if (!gatewayClient.setTradingMode) {
        return { ok: false, error: messages.gatewayModeApiUnavailable };
      }
      setErrorBanner(null);
      try {
        const res = await gatewayClient.setTradingMode(mode, reason);
        setSystemMode(res.mode);
        setStopRequestState(res.mode === "LATCHED_STOP" ? "locked" : "idle");
        let auditError: string | undefined;
        try {
          await refreshExecutionState();
        } catch (refreshError) {
          auditError = refreshError instanceof Error ? refreshError.message : String(refreshError);
          setErrorBanner(`${messages.auditRefreshFailedPrefix}${auditError}`);
        }
        if (res.mode !== mode) {
          const msg = messages.modeSwitchMismatchError(
            messages.systemMode[mode],
            messages.systemMode[res.mode],
          );
          setErrorBanner(msg);
          return { ok: false, mode: res.mode, error: msg };
        }
        return auditError ? { ok: true, mode: res.mode, auditError } : { ok: true, mode: res.mode };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        setErrorBanner(msg);
        if (mode === "LATCHED_STOP") {
          setStopRequestState("unconfirmed");
        }
        return { ok: false, error: msg };
      }
    },
    [gatewayClient, messages, refreshExecutionState],
  );

  const upsertSubAccountAction = useCallback(
    async (config: SubAccountConfig): Promise<SubAccountConfig | null> => {
      if (!gatewayClient.upsertSubAccount) return null;
      let updated: SubAccountConfig | null = null;
      await runMutation(async () => {
        updated = await gatewayClient.upsertSubAccount!(config);
        await refreshExecutionState();
      });
      return updated;
    },
    [gatewayClient, refreshExecutionState, runMutation],
  );

  const previewPositionSizing = useCallback(
    async (request: SizingPreviewRequest): Promise<SizingDecision | null> => {
      if (!gatewayClient.previewSizing) return null;
      return gatewayClient.previewSizing(request);
    },
    [gatewayClient],
  );

  const submitTradePlanDraft = useCallback(
    async (input: {
      readonly instrumentId: string;
      readonly title: string;
      readonly rationale: string;
      readonly payload: TradePlanPayload;
    }): Promise<ProposalDraft | null> => {
      const epochAtStart = replayTransitionEpochRef.current;
      if (isReplayLockedNow() || !gatewayClient.submitDraft || !gatewayClient.freezeSnapshot) {
        return null;
      }
      let created: ProposalDraft | null = null;
      await runMutation(async () => {
        if (isReplayLockedNow() || replayTransitionEpochRef.current !== epochAtStart) {
          return;
        }
        const market = activeMarketRef.current;
        const cutoffTs =
          marketBarsRef.current.length > 0
            ? marketBarsRef.current[marketBarsRef.current.length - 1]!.tsEvent
            : Date.now();
        const snap = await gatewayClient.freezeSnapshot!({
          instrumentId: input.instrumentId,
          timeframe: market.timeframe,
          cutoffTs,
          limitBars: 120,
          includeDerivatives: false,
          reason: "MANUAL_VIEW",
        });
        if (isReplayLockedNow() || replayTransitionEpochRef.current !== epochAtStart) {
          return;
        }
        created = await gatewayClient.submitDraft!({
          instrumentId: input.instrumentId,
          snapshotId: snap.snapshotId,
          kind: "trade_plan",
          title: input.title,
          rationale: input.rationale,
          evidenceRefs: [`${snap.snapshotId}#bar`],
          payload: { ...input.payload, snapshotId: snap.snapshotId },
          source: "HUMAN",
        });
        const draftRequest = ++draftFetchSeq.current;
        const draftList = await gatewayClient.listDrafts(undefined, "PENDING_REVIEW");
        if (draftRequest === draftFetchSeq.current) setDrafts(draftList);
      });
      return created;
    },
    [gatewayClient, isReplayLockedNow, runMutation],
  );

  const interveneExecutionAction = useCallback(
    async (intervention: ExecutionIntervention): Promise<ExecutionInterventionReceipt | null> => {
      if (isAnyReplayActiveRef.current || !gatewayClient.interveneExecution) return null;
      let receipt: ExecutionInterventionReceipt | null = null;
      await runMutation(async () => {
        receipt = await gatewayClient.interveneExecution!(intervention);
        await refreshExecutionState();
      });
      return receipt;
    },
    [gatewayClient, refreshExecutionState, runMutation],
  );

  const reconcileExecutionVenueAction = useCallback(
    async (subAccountId?: string) => {
      if (!gatewayClient.reconcileExecutionVenue) return;
      await runMutation(async () => {
        await gatewayClient.reconcileExecutionVenue!(subAccountId ?? activeSubAccountIdRef.current);
        await refreshExecutionState();
      });
    },
    [gatewayClient, refreshExecutionState, runMutation],
  );

  const submitBacktestJobAction = useCallback(
    async (request: BacktestRequest): Promise<BacktestJobRecord> => {
      if (!gatewayClient.submitBacktestJob) {
        throw new Error(getWorkbenchMessages(localeRef.current).apiUnavailableError("Backtest submission"));
      }
      const job = await gatewayClient.submitBacktestJob(request);
      void fetchMergedAudits().then(setAudits).catch(() => {});
      return job;
    },
    [fetchMergedAudits, gatewayClient],
  );

  const listBacktestJobsAction = useCallback(
    async (limit?: number): Promise<readonly BacktestJobSummary[]> => {
      if (!gatewayClient.listBacktestJobs) return [];
      return gatewayClient.listBacktestJobs(limit);
    },
    [gatewayClient],
  );

  const getBacktestJobAction = useCallback(
    async (jobId: string): Promise<BacktestJobRecord> => {
      if (!gatewayClient.getBacktestJob) {
        throw new Error(getWorkbenchMessages(localeRef.current).apiUnavailableError("Backtest query"));
      }
      return gatewayClient.getBacktestJob(jobId);
    },
    [gatewayClient],
  );

  const cancelBacktestJobAction = useCallback(
    async (jobId: string): Promise<BacktestJobRecord> => {
      if (!gatewayClient.cancelBacktestJob) {
        throw new Error(getWorkbenchMessages(localeRef.current).apiUnavailableError("Backtest cancel"));
      }
      return gatewayClient.cancelBacktestJob(jobId);
    },
    [gatewayClient],
  );

  const createAgentReplaySessionAction = useCallback(
    async (request: AgentReplayRequest): Promise<AgentReplaySessionRecord> => {
      if (!gatewayClient.createAgentReplaySession) {
        throw new Error(getWorkbenchMessages(localeRef.current).apiUnavailableError("Agent replay creation"));
      }
      const session = await gatewayClient.createAgentReplaySession(request);
      void fetchMergedAudits().then(setAudits).catch(() => {});
      return session;
    },
    [fetchMergedAudits, gatewayClient],
  );

  const listAgentReplaySessionsAction = useCallback(
    async (limit?: number): Promise<readonly AgentReplaySessionSummary[]> => {
      if (!gatewayClient.listAgentReplaySessions) return [];
      return gatewayClient.listAgentReplaySessions(limit);
    },
    [gatewayClient],
  );

  const getAgentReplaySessionAction = useCallback(
    async (sessionId: string): Promise<AgentReplaySessionRecord> => {
      if (!gatewayClient.getAgentReplaySession) {
        throw new Error(getWorkbenchMessages(localeRef.current).apiUnavailableError("Agent replay query"));
      }
      return gatewayClient.getAgentReplaySession(sessionId);
    },
    [gatewayClient],
  );

  const submitAgentReplayDecisionAction = useCallback(
    async (
      sessionId: string,
      decision: AgentReplayDecisionInput,
    ): Promise<AgentReplaySessionRecord> => {
      if (!gatewayClient.submitAgentReplayDecision) {
        throw new Error(getWorkbenchMessages(localeRef.current).apiUnavailableError("Agent replay decision"));
      }
      const session = await gatewayClient.submitAgentReplayDecision(sessionId, decision);
      void fetchMergedAudits().then(setAudits).catch(() => {});
      return session;
    },
    [fetchMergedAudits, gatewayClient],
  );

  const cancelAgentReplaySessionAction = useCallback(
    async (sessionId: string): Promise<AgentReplaySessionRecord> => {
      if (!gatewayClient.cancelAgentReplaySession) {
        throw new Error(getWorkbenchMessages(localeRef.current).apiUnavailableError("Agent replay cancel"));
      }
      return gatewayClient.cancelAgentReplaySession(sessionId);
    },
    [gatewayClient],
  );

  const enterBacktestTradeReplay = useCallback(
    async (report: BacktestReport) => {
      const market = activeMarketRef.current;
      if (
        report.instrumentId !== market.instrumentId ||
        report.timeframe !== market.timeframe
      ) {
        setErrorBanner(
          localeRef.current === "zh-CN"
            ? `回测报告与当前图表标的/周期不匹配：${report.instrumentId} (${report.timeframe}) ≠ ${market.instrumentId} (${market.timeframe})`
            : `Backtest report mismatch: ${report.instrumentId} (${report.timeframe}) ≠ ${market.instrumentId} (${market.timeframe})`,
        );
        return;
      }
      const reqEpoch = bumpReplayIntentEpoch();
      setErrorBanner(null);
      setReplayTransitionPhaseSync("entering");
      if (replayExiterRef.current) {
        try {
          await replayExiterRef.current();
        } catch (exitError) {
          if (replayIntentEpochRef.current === reqEpoch) {
            const msg = exitError instanceof Error ? exitError.message : String(exitError);
            setReplayExitFailedLockSync(true);
            setReplayTransitionPhaseSync("idle");
            syncExternalReplayLock();
            setErrorBanner(
              localeRef.current === "zh-CN"
                ? `退出回放失败（已保持写锁）：${msg}`
                : `Failed to exit replay (write lock kept): ${msg}`,
            );
          }
          return;
        }
        if (replayIntentEpochRef.current !== reqEpoch) return;
      }
      setReplayExitFailedLockSync(false);
      if (focusedReplayRef.current) {
        focusedReplayRef.current = null;
        setFocusedReplay(null);
      }
      activeBacktestReplayRef.current = report;
      setActiveBacktestReplay(report);
      setReplayTransitionPhaseSync("idle");
      syncExternalReplayLock();
    },
    [
      bumpReplayIntentEpoch,
      setReplayExitFailedLockSync,
      setReplayTransitionPhaseSync,
      syncExternalReplayLock,
    ],
  );

  const exitBacktestTradeReplay = useCallback(() => {
    bumpReplayIntentEpoch();
    activeBacktestReplayRef.current = null;
    setActiveBacktestReplay(null);
    syncExternalReplayLock();
  }, [bumpReplayIntentEpoch, syncExternalReplayLock]);

  const navigateToTimestamp = useCallback(
    async (
      targetTs: number,
      options?: { readonly instrumentId?: string; readonly timeframe?: Timeframe },
    ) => {
      if (focusedReplayRef.current) return;
      if (navigatorRef.current) {
        await navigatorRef.current(targetTs, options);
        return;
      }
      const targetInstrumentId = options?.instrumentId?.trim() || activeMarketRef.current.instrumentId;
      const targetTimeframe = options?.timeframe ?? activeMarketRef.current.timeframe;
      if (
        targetInstrumentId !== activeMarketRef.current.instrumentId ||
        targetTimeframe !== activeMarketRef.current.timeframe
      ) {
        const instrumentChanged = targetInstrumentId !== activeMarketRef.current.instrumentId;
        const next = { instrumentId: targetInstrumentId, timeframe: targetTimeframe };
        activeMarketRef.current = next;
        setActiveMarket(next);
        if (instrumentChanged) {
          void syncFocusedInstrumentMeta(targetInstrumentId);
        }
      }
    },
    [syncFocusedInstrumentMeta],
  );

  const handleRegisterNavigator = useCallback(
    (
      nav: (
        ts: number,
        options?: { readonly instrumentId?: string; readonly timeframe?: Timeframe },
      ) => Promise<void>,
    ) => {
      workspaceMountedRef.current = true;
      navigatorRef.current = nav;
      return () => {
        if (navigatorRef.current === nav) {
          navigatorRef.current = null;
        }
        workspaceMountedRef.current = false;
      };
    },
    [],
  );

  const handleRegisterPanelNavigator = useCallback(
    (panelNav: (panel: DesktopNotificationPanel) => void) => {
      panelNavigatorRef.current = panelNav;
      return () => {
        if (panelNavigatorRef.current === panelNav) {
          panelNavigatorRef.current = null;
        }
      };
    },
    [],
  );

  const handleRegisterChartReloader = useCallback(
    (
      reloader: (target?: {
        readonly instrumentId: string;
        readonly timeframe: Timeframe;
      }) => Promise<void>,
    ) => {
      chartReloaderRef.current = reloader;
      return () => {
        if (chartReloaderRef.current === reloader) {
          chartReloaderRef.current = null;
        }
      };
    },
    [],
  );

  const handleVelaActiveBarsLoaded = useCallback(
    (info: {
      readonly instrumentId: string;
      readonly timeframe: Timeframe;
      readonly bars: readonly BarRecord[];
    }) => {
      const key = `${info.instrumentId}|${info.timeframe}`;
      velaLoadedBarsRef.current.set(key, {
        bars: info.bars,
        receivedAt: Date.now(),
      });
      const curMarket = activeMarketRef.current;
      if (
        curMarket.instrumentId === info.instrumentId &&
        curMarket.timeframe === info.timeframe &&
        !focusedReplayRef.current
      ) {
        marketBarsRef.current = info.bars;
        marketLoadingRef.current = false;
        loadedMarketRef.current = {
          instrumentId: info.instrumentId,
          timeframe: info.timeframe,
        };
        setMarketData((cur) => ({
          ...cur,
          bars: info.bars,
          loadedMarket: {
            instrumentId: info.instrumentId,
            timeframe: info.timeframe,
          },
          loading: false,
        }));
      }
    },
    [],
  );

  const handleAlertsUnreadCountChange = useCallback((count: number) => {
    setAlertsUnreadCount(count);
    if (typeof window !== "undefined") {
      void window.talariaBridge?.setUnreadAlertCount?.(count)?.catch(() => {});
    }
  }, []);

  const handleRegisterFullscreenExit = useCallback((exitFn: () => void) => {
    fullscreenExitRef.current = exitFn;
    return () => {
      if (fullscreenExitRef.current === exitFn) {
        fullscreenExitRef.current = null;
      }
    };
  }, []);

  const handleRegisterWakeupOpener = useCallback((openFn: () => void) => {
    wakeupOpenerRef.current = openFn;
    return () => {
      if (wakeupOpenerRef.current === openFn) {
        wakeupOpenerRef.current = null;
      }
    };
  }, []);

  const handleMiniBarAlertsClick = useCallback(() => {
    setActiveWorkspaceMode("trade");
    fullscreenExitRef.current?.();
    panelNavigatorRef.current?.("triggers");
    setAlertsUnreadCount(0);
    if (typeof window !== "undefined") {
      void window.talariaBridge?.setUnreadAlertCount?.(0)?.catch(() => {});
    }
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    try {
      const mql = window.matchMedia("(max-width: 639px)");
      const onChange = (event: MediaQueryListEvent) => {
        setIsNarrowViewport(event.matches);
      };
      setIsNarrowViewport(mql.matches);
      if (typeof mql.addEventListener === "function") {
        mql.addEventListener("change", onChange);
        return () => mql.removeEventListener("change", onChange);
      }
      mql.addListener(onChange);
      return () => mql.removeListener(onChange);
    } catch {
      return undefined;
    }
  }, []);

  const handleNotificationNavigation = useCallback(
    async (target: DesktopNotificationTarget) => {
      setLastNotificationTarget(target);
      if (focusedReplayRef.current) {
        setFocusedReplay(null);
        setInspectedSnapshot(null);
      }
      if (target.panel === "overlays" || target.panel === "briefings") {
        setActiveSources((prev) => (prev.includes("AI") ? prev : [...prev, "AI"]));
        setAiUnreadCount(0);
      }
      if (target.panel === "system_health") {
        setSystemHealthPanelOpen(true);
        if (target.instrumentId) {
          const targetTimeframe = target.timeframe ?? activeMarketRef.current.timeframe;
          if (
            target.instrumentId !== activeMarketRef.current.instrumentId ||
            targetTimeframe !== activeMarketRef.current.timeframe
          ) {
            const instrumentChanged = target.instrumentId !== activeMarketRef.current.instrumentId;
            const next = { instrumentId: target.instrumentId, timeframe: targetTimeframe };
            activeMarketRef.current = next;
            setActiveMarket(next);
            if (instrumentChanged) {
              void syncFocusedInstrumentMeta(target.instrumentId);
            }
          }
        }
        return;
      }
      const targetInstrument = target.instrumentId.trim();
      if (targetInstrument.length > 0 && target.ts !== undefined) {
        await navigateToTimestamp(target.ts, {
          instrumentId: targetInstrument,
          ...(target.timeframe !== undefined ? { timeframe: target.timeframe } : {}),
        });
      } else if (targetInstrument.length > 0) {
        const targetTimeframe = target.timeframe ?? activeMarketRef.current.timeframe;
        if (
          targetInstrument !== activeMarketRef.current.instrumentId ||
          targetTimeframe !== activeMarketRef.current.timeframe
        ) {
          const instrumentChanged = targetInstrument !== activeMarketRef.current.instrumentId;
          const next = { instrumentId: targetInstrument, timeframe: targetTimeframe };
          activeMarketRef.current = next;
          setActiveMarket(next);
          if (instrumentChanged) {
            void syncFocusedInstrumentMeta(targetInstrument);
          }
        }
      }
      panelNavigatorRef.current?.(target.panel);
      if ((target.panel === "triggers" || target.panel === "alerts") && typeof window !== "undefined") {
        void window.talariaBridge?.setUnreadAlertCount?.(0)?.catch(() => {});
      }
    },
    [navigateToTimestamp, syncFocusedInstrumentMeta],
  );

  refreshAllRef.current = refreshAll;

  useEffect(() => {
    if (typeof window === "undefined" || !window.talariaBridge) return;
    const bridge = window.talariaBridge;
    const unsubs: Array<() => void> = [];

    if (bridge.onKeepDaemonOnCloseChanged) {
      unsubs.push(
        bridge.onKeepDaemonOnCloseChanged((keep) => {
          setKeepDaemonOnClose(keep);
        }),
      );
    }
    if (bridge.onFullScreenChanged) {
      unsubs.push(
        bridge.onFullScreenChanged((full) => {
          setIsWindowFullScreen(full);
        }),
      );
    }
    if (bridge.isFullScreen) {
      void bridge
        .isFullScreen()
        .then((full) => {
          setIsWindowFullScreen(Boolean(full));
        })
        .catch(() => {});
    }
    let lastRecoveryRefreshTs = 0;
    const triggerCoalescedRefresh = (): void => {
      const now = Date.now();
      if (now - lastRecoveryRefreshTs < 250) {
        return;
      }
      lastRecoveryRefreshTs = now;
      void refreshAllRef.current?.();
    };
    if (bridge.onDaemonStatusChanged) {
      unsubs.push(
        bridge.onDaemonStatusChanged((nextStatus) => {
          const prev = prevDaemonStateRef.current;
          prevDaemonStateRef.current = nextStatus.state;
          setDaemonStatus(nextStatus);
          if (prev !== "running" && nextStatus.state === "running") {
            if (typeof bridge.getConnectionConfig === "function") {
              void bridge
                .getConnectionConfig()
                .then((freshConn) => {
                  if (freshConn && freshConn.baseUrl && freshConn.wsUrl && freshConn.humanToken) {
                    gatewayClient.updateConfig?.(freshConn);
                  }
                })
                .catch(() => {})
                .finally(() => {
                  triggerCoalescedRefresh();
                });
            } else {
              triggerCoalescedRefresh();
            }
          }
        }),
      );
    }
    if (bridge.onConnectionUpdated) {
      unsubs.push(
        bridge.onConnectionUpdated((nextConn) => {
          gatewayClient.updateConfig?.(nextConn);
          if (nextConn.keepDaemonOnClose !== undefined) {
            setKeepDaemonOnClose(nextConn.keepDaemonOnClose);
          }
          triggerCoalescedRefresh();
        }),
      );
    }
    if (bridge.onNotificationNavigate) {
      unsubs.push(
        bridge.onNotificationNavigate((target) => {
          void handleNotificationNavigation(target);
        }),
      );
    }
    if (bridge.getDaemonStatus) {
      void bridge
        .getDaemonStatus()
        .then((status) => {
          prevDaemonStateRef.current = status.state;
          setDaemonStatus(status);
        })
        .catch(() => {});
    }
    if (bridge.consumePendingNotificationNavigation) {
      void bridge
        .consumePendingNotificationNavigation()
        .then((pending) => {
          if (pending) {
            void handleNotificationNavigation(pending);
          }
        })
        .catch(() => {});
    }

    return () => {
      for (const unsub of unsubs) {
        unsub();
      }
    };
  }, [gatewayClient, handleNotificationNavigation]);

  const refreshSystemHealth = useCallback(async (): Promise<boolean> => {
    let healthFailed = false;
    let anomaliesFailed = false;
    const [nextSummary, nextAnomalies, nextFeeds] = await Promise.all([
      gatewayClient.getSystemHealth
        ? gatewayClient.getSystemHealth().catch(() => {
            healthFailed = true;
            return null;
          })
        : null,
      gatewayClient.listSystemAnomalies
        ? gatewayClient.listSystemAnomalies({ limit: 500 }).catch(() => {
            anomaliesFailed = true;
            return null;
          })
        : null,
      gatewayClient.getFeedStatuses ? gatewayClient.getFeedStatuses().catch(() => null) : null,
    ]);
    if (nextSummary) {
      setSystemHealth(nextSummary);
    }
    if (nextAnomalies) {
      setSystemAnomalies(nextAnomalies);
    }
    if (nextFeeds) {
      setFeedStatuses(nextFeeds);
    }
    return !healthFailed && !anomaliesFailed;
  }, [gatewayClient]);

  const refreshSystemHealthRef = useRef<(() => Promise<boolean>) | null>(null);
  refreshSystemHealthRef.current = refreshSystemHealth;

  const toggleSystemHealthPanel = useCallback(() => {
    setSystemHealthPanelOpen((open) => !open);
  }, []);

  const toggleNotificationSettings = useCallback(() => {
    setNotificationSettingsOpen((open) => !open);
  }, []);

  useEffect(() => {
    if (!gatewayClient.getExternalAgentActivity) return;
    let active = true;
    const poll = () => {
      void gatewayClient
        .getExternalAgentActivity!()
        .then((summary) => {
          if (active) {
            setExternalAgentActivity(summary);
          }
        })
        .catch(() => {});
    };
    poll();
    const timer = setInterval(poll, 10_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [gatewayClient]);

  const refreshWakeupState = useCallback(async () => {
    const [focusRes, listRes, webhookRes] = await Promise.all([
      gatewayClient.getActiveWakeupFocus
        ? gatewayClient.getActiveWakeupFocus(false).catch(() => null)
        : Promise.resolve(null),
      gatewayClient.listWakeupEvents
        ? gatewayClient.listWakeupEvents({ limit: 30 }).catch(() => null)
        : Promise.resolve(null),
      gatewayClient.getWebhookState
        ? gatewayClient.getWebhookState(20).catch(() => null)
        : Promise.resolve(null),
    ]);
    if (focusRes) setWakeupFocus(focusRes);
    if (listRes) setRecentWakeups(listRes);
    if (webhookRes) setWebhookState((prev) => pickLatestWebhookState(prev, webhookRes));
  }, [gatewayClient]);

  const triggerWakeup = useCallback(
    async (input: TriggerWakeupInput): Promise<TriggerWakeupResult> => {
      if (!gatewayClient.triggerWakeup) {
        throw new Error(getWorkbenchMessages(localeRef.current).apiUnavailableError("Wakeup trigger"));
      }
      const res = await gatewayClient.triggerWakeup(input);
      setRecentWakeups((prev) => {
        // A fast agent can finish via WebSocket before the creation request returns.
        const existing = prev.find(w => w.wakeupId === res.wakeup.wakeupId);
        if (ignoresOlderWakeup(existing, res.wakeup)) return prev;
        const next = [res.wakeup, ...prev.filter((w) => w.wakeupId !== res.wakeup.wakeupId)].slice(
          0,
          50,
        );
        setWakeupFocus(cur => (cur.activeWakeup?.createdTs ?? 0) > res.wakeup.createdTs ? cur : ({
          status: res.wakeup.status,
          activeWakeup: res.wakeup,
          waitingCount: next.filter((w) => w.status === "WAITING_AGENT").length,
        }));
        return next;
      });
      if (gatewayClient.listSnapshots) {
        void gatewayClient.listSnapshots({ limit: 50 }).then(setSnapshots).catch(() => {});
      }
      if (gatewayClient.listAuditRecords) {
        void gatewayClient.listAuditRecords(20).then(setAudits).catch(() => {});
      }
      if (res.webhookQueued && gatewayClient.getWebhookState) {
        setTimeout(() => {
          void gatewayClient
            .getWebhookState?.(20)
            .then((next) => setWebhookState((prev) => pickLatestWebhookState(prev, next)))
            .catch(() => {});
        }, 250);
      }
      return res;
    },
    [gatewayClient],
  );

  const clearActiveWakeupFocus = useCallback(async () => {
    if (!gatewayClient.clearActiveWakeupFocus) return;
    const next = await gatewayClient.clearActiveWakeupFocus();
    setWakeupFocus(next);
  }, [gatewayClient]);

  const updateWakeupStatus = useCallback(
    async (wakeupId: string, input: UpdateWakeupStatusInput): Promise<WakeupEvent> => {
      if (!gatewayClient.updateWakeupStatus) {
        throw new Error(getWorkbenchMessages(localeRef.current).apiUnavailableError("Wakeup update"));
      }
      const updated = await gatewayClient.updateWakeupStatus(wakeupId, input);
      setRecentWakeups((prev) => {
        const next = prev.map((w) => (w.wakeupId === updated.wakeupId ? updated : w));
        setWakeupFocus((cur) => {
          const nextActive =
            cur.activeWakeup?.wakeupId === updated.wakeupId ? updated : cur.activeWakeup;
          return {
            status: nextActive ? nextActive.status : cur.status,
            activeWakeup: nextActive,
            waitingCount: next.filter((w) => w.status === "WAITING_AGENT").length,
          };
        });
        return next;
      });
      return updated;
    },
    [gatewayClient],
  );

  const setWebhookConfig = useCallback(
    async (input: SetWebhookConfigInput): Promise<WebhookState> => {
      if (!gatewayClient.setWebhookConfig) {
        throw new Error(getWorkbenchMessages(localeRef.current).apiUnavailableError("Webhook configuration"));
      }
      const next = await gatewayClient.setWebhookConfig(input);
      setWebhookState(next);
      if (gatewayClient.listAuditRecords) {
        void gatewayClient.listAuditRecords(20).then(setAudits).catch(() => {});
      }
      return next;
    },
    [gatewayClient],
  );

  const focusedEffectiveTimeframe = focusedReplay
    ? focusedReplay.snapshot.timeframe
    : timeframe;
  const focusedEffectiveBars = focusedReplay ? focusedReplay.bars : bars;
  const focusedEffectiveSeriesByPlugin = focusedReplay
    ? focusedReplay.seriesByPlugin
    : seriesByPlugin;
  const focusedEffectiveSeriesMetaByPlugin = focusedReplay
    ? focusedReplay.seriesMetaByPlugin
    : seriesMetaByPlugin;
  const focusedEffectiveOverlays = focusedReplay
    ? focusedReplay.triggerOverlay
      ? [...focusedReplay.overlays, focusedReplay.triggerOverlay]
      : focusedReplay.overlays
    : overlays;
  const focusedEffectiveFilteredOverlays = focusedReplay
    ? buildReplayFilteredOverlays(focusedReplay, activeSources, activeKindGroups)
      .filter(ov => ov === focusedReplay.triggerOverlay || matchesOverlayView(ov, overlayView, focusedEffectiveTimeframe))
    : filteredOverlays;
  const focusedEffectiveLatestDerivatives = focusedReplay
    ? focusedReplay.latestDerivatives
    : latestDerivatives;
  const focusedEffectiveDerivatives = focusedReplay ? focusedReplay.derivatives : derivatives;
  const focusedEffectiveLoadedMarket = focusedReplay
    ? {
        instrumentId: focusedReplay.snapshot.instrumentId,
        timeframe: focusedReplay.snapshot.timeframe,
      }
    : loadedMarket;

  const contextValue: WorkbenchContextValue = {
    instrumentId: focusedEffectiveInstrumentId,
    activeInstrument,
    activeVenue,
    timeframe: focusedEffectiveTimeframe,
    venues,
    venueCapabilities,
    instruments,
    theme,
    locale,
    messages,
    wsStatus,
    systemMode,
    systemModeIntervals,
    systemHealth,
    systemAnomalies,
    systemHealthPanelOpen,
    notificationSettingsOpen,
    externalAgentActivity,
    externalAiConnectOpen,
    aiUnreadCount,
    keepDaemonOnClose,
    daemonStatus,
    lastNotificationTarget,
    loading: focusedReplay ? false : loading,
    loadingMoreHistory: focusedReplay ? false : loadingMoreHistory,
    hasMoreHistory: focusedReplay ? false : hasMoreHistory,
    loadedMarket: focusedEffectiveLoadedMarket,
    errorBanner,
    bars: focusedEffectiveBars,
    seriesByPlugin: focusedEffectiveSeriesByPlugin,
    seriesMetaByPlugin: focusedEffectiveSeriesMetaByPlugin,
    latestDerivatives: focusedEffectiveLatestDerivatives,
    derivatives: focusedEffectiveDerivatives,
    pinnedCollectors,
    watchlists,
    scannerConfig,
    candidatePool,
    marketTickers,
    watchlistAlerts,
    watchlistAlertBatches,
    watchlistAlertPrefill,
    feedStatuses,
    downloadJobs,
    localDatasets,
    viewingCacheStats,
    overlays: focusedEffectiveOverlays,
    filteredOverlays: focusedEffectiveFilteredOverlays,
    overlayView, setOverlayView,
    activeSources,
    activeKindGroups,
    plugins,
    briefings: focusedReplay?.briefings ?? briefings,
    briefingsIncludeArchived,
    conclusions,
    conclusionsTotalCount,
    conclusionsNextCursor,
    conclusionsLoading,
    drafts,
    alerts,
    triggers,
    snapshots,
    freezingSnapshot,
    audits,
    inspectedSnapshot,
    focusedReplay,
    inBarReplay,
    isAnyReplayActive,
    indicatorAlertPrefill,
    wakeupFocus,
    recentWakeups,
    webhookState,
    setInstrumentId,
    setTimeframe,
    discoverVenueInstruments,
    selectInstrumentFromVenue,
    setLocale,
    toggleLocale,
    toggleTheme,
    toggleKeepDaemonOnClose,
    recoverDaemon,
    toggleSourceFilter,
    toggleKindGroupFilter,
    togglePlugin,
    togglePluginsBatch,
    reloadPlugins,
    removeUserPlugin,
    addHumanKeyLevel,
    editOverlayAsHuman,
    deactivateOverlay,
    deactivateBriefing,
    setBriefingsIncludeArchived: setBriefingsIncludeArchivedAction,
    refreshConclusions,
    loadMoreConclusions,
    exportConclusions,
    clearAiOutputs,
    reviewDraft,
    editingDraftId, setEditingDraftId,
    createAlertRule,
    openIndicatorAlertComposer,
    clearIndicatorAlertPrefill,
    pauseAlertRule,
    resumeAlertRule,
    disableAlertRule,
    registerChartIndicatorInstancesGetter,
    collectChartPluginInstances,
    freezeCurrentSnapshot,
    inspectSnapshot,
    exitSnapshotReplay,
    clearInspectedSnapshot,
    triggerLatchingStop,
    releaseLatchingStop,
    requestUnlockConfirm,
    openDownloadsModal,
    enqueueDownloadJob,
    controlDownloadJob,
    refreshLocalDatasets,
    syncLocalDatasets,
    refreshViewingCacheStats,
    clearViewingCache,
    deleteArchivedDataset,
    togglePinnedCollector,
    toggleWatchInstrument,
    createHumanWatchlist,
    updateHumanWatchlist,
    deactivateHumanWatchlist,
    updateScannerConfig,
    refreshMarketScanner,
    createWatchlistAlertRule,
    pauseWatchlistAlertRule,
    resumeWatchlistAlertRule,
    deactivateWatchlistAlertRule,
    openWatchlistAlertComposer,
    clearWatchlistAlertPrefill,
    refreshAll,
    loadMoreHistory,
    submitResearchJob,
    listResearchJobs,
    getResearchJob,
    cancelResearchJob,
    navigateToTimestamp,
    triggerWakeup,
    clearActiveWakeupFocus,
    updateWakeupStatus,
    setWebhookConfig,
    refreshWakeupState,
    setSystemHealthPanelOpen,
    toggleSystemHealthPanel,
    setNotificationSettingsOpen,
    toggleNotificationSettings,
    openExternalAiConnect,
    refreshSystemHealth,
    clearAiUnreadCount,
    subAccounts,
    activeSubAccountId,
    setActiveSubAccountId: selectSubAccount,
    accountSummary,
    executionRounds,
    ledgerTransfers,
    tradeJournalEntries,
    tradeJournalSummary,
    reconciliationReports,
    activeBacktestReplay,
    activeWorkspaceMode,
    setActiveWorkspaceMode,
    activeLabMode,
    setActiveLabMode,
    focusedConclusionId,
    setFocusedConclusionId,
    pendingTrajectoryFocus,
    clearPendingTrajectoryFocus,
    queryCounterfactualBars,
    focusConclusionInTrade,
    openConclusionInAudit,
    refreshExecutionState,
    setTradingMode: setTradingModeAction,
    upsertSubAccount: upsertSubAccountAction,
    previewPositionSizing,
    submitTradePlanDraft,
    interveneExecution: interveneExecutionAction,
    reconcileExecutionVenue: reconcileExecutionVenueAction,
    submitBacktestJob: submitBacktestJobAction,
    listBacktestJobs: listBacktestJobsAction,
    getBacktestJob: getBacktestJobAction,
    cancelBacktestJob: cancelBacktestJobAction,
    createAgentReplaySession: createAgentReplaySessionAction,
    listAgentReplaySessions: listAgentReplaySessionsAction,
    getAgentReplaySession: getAgentReplaySessionAction,
    submitAgentReplayDecision: submitAgentReplayDecisionAction,
    cancelAgentReplaySession: cancelAgentReplaySessionAction,
    enterBacktestTradeReplay,
    exitBacktestTradeReplay,
  };

  const [statusbarNowTs, setStatusbarNowTs] = useState<number>(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => {
      setStatusbarNowTs(Date.now());
    }, 15_000);
    return () => clearInterval(timer);
  }, []);

  const upstreamHealth = useMemo(
    () =>
      summarizeUpstreamFeedHealth({
        feedStatuses,
        activeInstrumentId: focusedEffectiveInstrumentId,
        activeTimeframe: focusedEffectiveTimeframe,
        wsStatus,
        feedStatusLabels: messages.feedStatus,
      }),
    [feedStatuses, focusedEffectiveInstrumentId, focusedEffectiveTimeframe, messages.feedStatus, wsStatus],
  );
  const statusbarHealth = useMemo(
    () =>
      computeStatusbarHealthIndicator({
        systemHealth,
        systemAnomalies,
        feedStatuses,
        messages,
      }),
    [systemHealth, systemAnomalies, feedStatuses, messages],
  );
  const shortLocale: "zh" | "en" = locale === "zh-CN" ? "zh" : "en";
  const isDaemonAbnormal = daemonStatus.state !== "running";
  const effectiveStopState: "idle" | "pending" | "unconfirmed" | "locked" =
    systemMode === "LATCHED_STOP"
      ? "locked"
      : stopRequestState === "pending"
        ? "pending"
        : stopRequestState === "unconfirmed"
          ? "unconfirmed"
          : "idle";
  const headerModeLabel =
    effectiveStopState === "pending"
      ? messages.stopModePending
      : effectiveStopState === "unconfirmed"
        ? messages.stopModeUnconfirmed
        : effectiveStopState === "locked"
          ? messages.stopModeLocked
          : isDaemonAbnormal
            ? messages.daemonStateLabels[daemonStatus.state]
            : messages.systemMode[systemMode];
  const headerModeToneClass =
    effectiveStopState === "locked"
      ? "is-locked"
      : effectiveStopState === "pending"
        ? "is-pending"
        : effectiveStopState === "unconfirmed"
          ? "is-unconfirmed"
          : daemonStatus.state === "stopped"
            ? "is-locked"
            : daemonStatus.state === "recovering"
              ? "is-pending"
              : systemMode === "ACTIVE"
                ? "is-active"
                : systemMode === "REDUCING"
                  ? "is-reducing"
                  : "is-analysis";
  const headerStopBtnLabel =
    effectiveStopState === "pending"
      ? messages.emergencyStopPendingBtn
      : effectiveStopState === "unconfirmed"
        ? messages.emergencyStopUnconfirmedBtn
        : effectiveStopState === "locked"
          ? messages.emergencyStopLockedBtn
          : messages.emergencyStopBtn;
  const headerStopBtnTooltip =
    effectiveStopState === "unconfirmed"
      ? messages.emergencyStopUnconfirmedTooltip
      : effectiveStopState === "locked"
        ? messages.emergencyStopLockedTooltip
        : messages.emergencyStopTooltip;

  const focusedBarGaps = useMemo(
    () =>
      detectOhlcvBarGaps(
        focusedEffectiveBars.map((b) => ({ time: b.tsEvent })),
        focusedEffectiveTimeframe,
      ),
    [focusedEffectiveBars, focusedEffectiveTimeframe],
  );
  const totalMissingGapBars = focusedBarGaps.reduce((sum, g) => sum + g.missingBars, 0);
  const gapTooltipLines = useMemo(
    () =>
      focusedBarGaps
        .slice(-5)
        .map(
          (g) =>
            `• ${formatLocalMinuteLabel(g.gapStartTs)} ~ ${formatLocalMinuteLabel(g.gapEndTs)} (${g.missingBars} ${
              shortLocale === "zh" ? "根" : "bars"
            }, ${formatCompactDuration(g.durationMs, shortLocale)})`,
        ),
    [focusedBarGaps, shortLocale],
  );
  const matchingFocusedFeedMode = useMemo(() => {
    return (
      feedStatuses.find(
        (s) =>
          s.instrumentId === focusedEffectiveInstrumentId &&
          s.timeframe === focusedEffectiveTimeframe &&
          s.kind === "bars",
      ) ??
      feedStatuses.find(
        (s) => s.instrumentId === focusedEffectiveInstrumentId && s.kind === "bars",
      )
    )?.mode;
  }, [feedStatuses, focusedEffectiveInstrumentId, focusedEffectiveTimeframe]);
  const focusedTailLag = useMemo(() => {
    const latestBarTs =
      focusedEffectiveBars.length > 0
        ? focusedEffectiveBars[focusedEffectiveBars.length - 1]!.tsEvent
        : null;
    const isDemoMode = feedStatuses.some((s) => s.mode === "DEMO");
    return computeTailLagSummary({
      latestBarTs,
      timeframe: focusedEffectiveTimeframe,
      nowTs: statusbarNowTs,
      isDemoMode,
      isReplayActive: Boolean(focusedReplay),
      feedMode: matchingFocusedFeedMode,
    });
  }, [
    feedStatuses,
    focusedEffectiveBars,
    focusedEffectiveTimeframe,
    focusedReplay,
    matchingFocusedFeedMode,
    statusbarNowTs,
  ]);
  const hasFocusedTailLag = focusedTailLag !== null;

  const focusedVenueLower = useMemo(() => {
    const matched = instruments.find((i) => i.instrumentId === focusedEffectiveInstrumentId);
    if (matched?.venue) return matched.venue.trim().toLowerCase();
    const prefix = focusedEffectiveInstrumentId.includes(":")
      ? (focusedEffectiveInstrumentId.split(":")[0] ?? "")
      : "";
    return prefix.trim().toLowerCase();
  }, [focusedEffectiveInstrumentId, instruments]);
  const isFocusedVenueGeoBlocked = useMemo(
    () =>
      systemAnomalies.some(
        (a) =>
          a.status === "active" &&
          a.code === "EXCHANGE_GEO_BLOCKED" &&
          (!focusedVenueLower || !a.venue || a.venue.trim().toLowerCase() === focusedVenueLower),
      ),
    [focusedVenueLower, systemAnomalies],
  );

  const focusedRecentGapCount = useMemo(() => {
    if (focusedEffectiveBars.length <= 1_000) {
      return focusedBarGaps.length;
    }
    return detectOhlcvBarGaps(
      focusedEffectiveBars.slice(-1_000).map((b) => ({ time: b.tsEvent })),
      focusedEffectiveTimeframe,
    ).length;
  }, [focusedBarGaps.length, focusedEffectiveBars, focusedEffectiveTimeframe]);
  const focusedLatestBarTs =
    focusedEffectiveBars.length > 0
      ? focusedEffectiveBars[focusedEffectiveBars.length - 1]!.tsEvent
      : null;
  const isAnyFeedDemoMode = feedStatuses.some((s) => s.mode === "DEMO");

  focusedAnomalyRef.current = {
    instrumentId: focusedEffectiveInstrumentId,
    timeframe: focusedEffectiveTimeframe,
    barCount: focusedEffectiveBars.length,
    latestBarTs: focusedLatestBarTs,
    isDemoMode: isAnyFeedDemoMode,
    hasGap: focusedBarGaps.length > 0,
    hasRecentGap: focusedRecentGapCount > 0,
    hasLag: hasFocusedTailLag,
    feedMode: matchingFocusedFeedMode,
    geoBlocked: isFocusedVenueGeoBlocked,
  };

  useEffect(() => {
    for (const s of feedStatuses) {
      prevFeedModeByKeyRef.current.set(s.streamKey, s.mode);
      if (
        s.mode === "STALE" ||
        s.mode === "RECONNECTING" ||
        s.mode === "OFFLINE" ||
        s.mode === "BACKFILLING"
      ) {
        hadAbnormalFeedModeByKeyRef.current.add(s.streamKey);
      }
    }
  }, [feedStatuses]);

  const [refreshingDataAnomaly, setRefreshingDataAnomaly] = useState(false);
  const [autoHealTick, setAutoHealTick] = useState(0);
  const refreshingDataAnomalyRef = useRef(false);
  const hasDataAnomaly =
    !focusedReplay &&
    (wsStatus === "disconnected" ||
      upstreamHealth.isAlert ||
      focusedBarGaps.length > 0 ||
      hasFocusedTailLag);

  const executeMarketDataRefresh = useCallback(
    async (params: {
      readonly instrumentId: string;
      readonly timeframe: Timeframe;
      readonly limitBars: number;
    }): Promise<
      | { readonly kind: "unimplemented" }
      | { readonly kind: "failed" }
      | {
          readonly kind: "ok";
          readonly res: NonNullable<
            Awaited<ReturnType<NonNullable<TalariaGatewayClient["refreshMarketData"]>>>
          >;
        }
    > => {
      let refreshOutcome:
        | { readonly kind: "unimplemented" }
        | { readonly kind: "failed" }
        | {
            readonly kind: "ok";
            readonly res: NonNullable<
              Awaited<ReturnType<NonNullable<TalariaGatewayClient["refreshMarketData"]>>>
            >;
          };
      if (!gatewayClient.refreshMarketData) {
        refreshOutcome = { kind: "unimplemented" };
      } else {
        try {
          const res = await gatewayClient.refreshMarketData(params);
          refreshOutcome = { kind: "ok", res };
        } catch {
          refreshOutcome = { kind: "failed" };
        }
      }
      if (gatewayClient.getFeedStatuses) {
        const nextStatuses = await gatewayClient.getFeedStatuses().catch(() => null);
        if (nextStatuses) {
          setFeedStatuses(nextStatuses);
        }
      }
      await refreshSystemHealth().catch(() => false);
      setStatusbarNowTs(Date.now());
      return refreshOutcome;
    },
    [gatewayClient, refreshSystemHealth],
  );

  const recoverFocusedMarket = useCallback(
    async (
      reason: "ws_reconnect" | "online" | "visibility" | "feed_recovered" | "auto_heal",
      options?: { readonly force?: boolean },
    ): Promise<{
      readonly status: "executed" | "skipped_busy" | "skipped_blocked" | "skipped_cooldown";
      readonly retryAfterMs?: number;
    }> => {
      if (
        !bootstrappedRef.current ||
        focusedReplayRef.current ||
        recoverMarketInFlightRef.current ||
        refreshingDataAnomalyRef.current
      ) {
        return { status: "skipped_busy" };
      }
      const anomaly = focusedAnomalyRef.current;
      if (
        !options?.force &&
        (reason === "auto_heal" || reason === "visibility") &&
        (anomaly.geoBlocked || anomaly.feedMode === "OFFLINE")
      ) {
        return { status: "skipped_blocked" };
      }
      const now = Date.now();
      const elapsed = now - lastRecoverMarketAtRef.current;
      if (!options?.force && elapsed < RECOVER_MARKET_MIN_INTERVAL_MS) {
        return {
          status: "skipped_cooldown",
          retryAfterMs: RECOVER_MARKET_MIN_INTERVAL_MS - elapsed,
        };
      }
      const hasLagNow =
        computeTailLagSummary({
          latestBarTs: anomaly.latestBarTs,
          timeframe: anomaly.timeframe,
          nowTs: now,
          isDemoMode: anomaly.isDemoMode,
          isReplayActive: Boolean(focusedReplayRef.current),
          feedMode: anomaly.feedMode,
        }) !== null;
      recoverMarketInFlightRef.current = true;
      lastRecoverMarketAtRef.current = now;
      try {
        const targetInstrumentId = anomaly.instrumentId || activeMarketRef.current.instrumentId;
        const targetTimeframe = anomaly.timeframe || activeMarketRef.current.timeframe;
        const limitBars = Math.max(INITIAL_CHART_BARS, anomaly.barCount, marketBarsRef.current.length);
        const refreshOutcome = await executeMarketDataRefresh({
          instrumentId: targetInstrumentId,
          timeframe: targetTimeframe,
          limitBars,
        });
        const latestFocused = focusedAnomalyRef.current;
        if (
          latestFocused.instrumentId !== targetInstrumentId ||
          latestFocused.timeframe !== targetTimeframe
        ) {
          return { status: "executed" };
        }
        if (refreshOutcome.kind === "failed") {
          return { status: "executed" };
        }
        const healedData =
          refreshOutcome.kind === "ok" &&
          (refreshOutcome.res.barsIngested > 0 || refreshOutcome.res.gapsHealed > 0);
        const backendReportsClean =
          refreshOutcome.kind === "ok" &&
          !refreshOutcome.res.degraded &&
          refreshOutcome.res.remainingGaps === 0 &&
          (anomaly.hasRecentGap || anomaly.hasLag || hasLagNow);
        if (refreshOutcome.kind === "ok" && !healedData && !backendReportsClean) {
          return { status: "executed" };
        }
        if (
          refreshOutcome.kind === "unimplemented" &&
          reason !== "online" &&
          reason !== "ws_reconnect"
        ) {
          return { status: "executed" };
        }
        await refreshActiveMarket(
          targetInstrumentId,
          targetTimeframe,
          false,
          true,
          Math.min(limitBars, 1_000),
        ).catch(() => {});
        if (
          focusedAnomalyRef.current.instrumentId !== targetInstrumentId ||
          focusedAnomalyRef.current.timeframe !== targetTimeframe
        ) {
          return { status: "executed" };
        }
        let shouldReload = false;
        if (refreshOutcome.kind === "unimplemented") {
          shouldReload = true;
        } else if (refreshOutcome.res.gapsHealed > 0) {
          shouldReload = true;
        } else if (refreshOutcome.res.barsIngested > 0) {
          shouldReload =
            !workspaceMountedRef.current ||
            prevWsStatusRef.current !== "connected" ||
            reason === "online" ||
            reason === "ws_reconnect";
        } else if (backendReportsClean) {
          const freshBars = marketBarsRef.current;
          const freshLatestTs =
            freshBars.length > 0 ? freshBars[freshBars.length - 1]!.tsEvent : null;
          const freshRecentGaps = detectOhlcvBarGaps(
            freshBars.slice(-1_000).map((b) => ({ time: b.tsEvent })),
            targetTimeframe,
          ).length;
          const newerTail =
            freshLatestTs !== null &&
            (anomaly.latestBarTs === null || freshLatestTs > anomaly.latestBarTs);
          const fewerGaps = anomaly.hasRecentGap && freshRecentGaps === 0;
          shouldReload = newerTail || fewerGaps;
        }
        if (shouldReload) {
          await chartReloaderRef.current?.({
            instrumentId: targetInstrumentId,
            timeframe: targetTimeframe,
          });
        }
        return { status: "executed" };
      } finally {
        recoverMarketInFlightRef.current = false;
      }
    },
    [executeMarketDataRefresh, refreshActiveMarket],
  );
  recoverFocusedMarketRef.current = recoverFocusedMarket;

  useEffect(() => {
    const marketKey = `${focusedEffectiveInstrumentId}|${focusedEffectiveTimeframe}`;
    if (autoHealAttemptsRef.current.key !== marketKey) {
      autoHealAttemptsRef.current = { key: marketKey, attempts: 0 };
      pendingAutoHealDelayRef.current = null;
      autoHealDeferCountRef.current = 0;
    }
    const hasAnomaly = focusedRecentGapCount > 0 || hasFocusedTailLag;
    if (
      focusedReplay ||
      wsStatus !== "connected" ||
      refreshingDataAnomaly ||
      matchingFocusedFeedMode === "DEMO" ||
      matchingFocusedFeedMode === "BACKFILLING" ||
      matchingFocusedFeedMode === "OFFLINE" ||
      isFocusedVenueGeoBlocked
    ) {
      return;
    }
    if (!hasAnomaly) {
      autoHealAttemptsRef.current.attempts = 0;
      pendingAutoHealDelayRef.current = null;
      autoHealDeferCountRef.current = 0;
      return;
    }
    const attemptIndex = autoHealAttemptsRef.current.attempts;
    if (attemptIndex >= AUTO_HEAL_DELAYS_MS.length) {
      return;
    }
    const overrideDelayMs = pendingAutoHealDelayRef.current;
    pendingAutoHealDelayRef.current = null;
    const delayMs = overrideDelayMs ?? AUTO_HEAL_DELAYS_MS[attemptIndex]!;
    let cancelled = false;
    const timer = setTimeout(() => {
      if (cancelled) return;
      void recoverFocusedMarketRef.current("auto_heal").then((outcome) => {
        if (cancelled || autoHealAttemptsRef.current.key !== marketKey) {
          return;
        }
        if (outcome.status === "executed") {
          autoHealAttemptsRef.current.attempts = attemptIndex + 1;
          autoHealDeferCountRef.current = 0;
          setAutoHealTick((t) => t + 1);
        } else if (
          outcome.status === "skipped_cooldown" ||
          outcome.status === "skipped_busy"
        ) {
          if (autoHealDeferCountRef.current < 5) {
            autoHealDeferCountRef.current += 1;
            pendingAutoHealDelayRef.current = Math.max(outcome.retryAfterMs ?? 1_000, 500);
            setAutoHealTick((t) => t + 1);
          }
        }
      });
    }, delayMs);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    autoHealTick,
    focusedEffectiveInstrumentId,
    focusedEffectiveTimeframe,
    focusedRecentGapCount,
    focusedReplay,
    hasFocusedTailLag,
    isFocusedVenueGeoBlocked,
    matchingFocusedFeedMode,
    refreshingDataAnomaly,
    wsStatus,
  ]);

  const handleRefreshDataAnomaly = useCallback(async () => {
    if (refreshingDataAnomalyRef.current || recoverMarketInFlightRef.current) return;
    const targetInstrumentId = focusedEffectiveInstrumentId;
    const targetTimeframe = focusedEffectiveTimeframe;
    const limitBars = Math.max(
      INITIAL_CHART_BARS,
      focusedEffectiveBars.length,
      marketBarsRef.current.length,
    );
    autoHealAttemptsRef.current.attempts = 0;
    pendingAutoHealDelayRef.current = null;
    autoHealDeferCountRef.current = 0;
    lastRecoverMarketAtRef.current = Date.now();
    refreshingDataAnomalyRef.current = true;
    setRefreshingDataAnomaly(true);
    try {
      const refreshOutcome = await executeMarketDataRefresh({
        instrumentId: targetInstrumentId,
        timeframe: targetTimeframe,
        limitBars,
      });
      if (
        focusedAnomalyRef.current.instrumentId !== targetInstrumentId ||
        focusedAnomalyRef.current.timeframe !== targetTimeframe
      ) {
        return;
      }
      if (refreshOutcome.kind === "failed") {
        if (wsStatus !== "connected") {
          await refreshAll();
        }
        return;
      }
      if (
        refreshOutcome.kind === "ok" &&
        refreshOutcome.res.degraded &&
        refreshOutcome.res.barsIngested === 0 &&
        refreshOutcome.res.gapsHealed === 0
      ) {
        return;
      }
      if (wsStatus === "connected") {
        await refreshActiveMarket(
          targetInstrumentId,
          targetTimeframe,
          false,
          true,
          Math.min(limitBars, 1_000),
        );
      } else {
        await refreshAll();
      }
      if (
        focusedAnomalyRef.current.instrumentId !== targetInstrumentId ||
        focusedAnomalyRef.current.timeframe !== targetTimeframe
      ) {
        return;
      }
      if (
        refreshOutcome.kind === "unimplemented" ||
        refreshOutcome.res.barsIngested > 0 ||
        refreshOutcome.res.gapsHealed > 0 ||
        (!refreshOutcome.res.degraded && refreshOutcome.res.remainingGaps === 0)
      ) {
        await chartReloaderRef.current?.({
          instrumentId: targetInstrumentId,
          timeframe: targetTimeframe,
        });
      }
    } finally {
      refreshingDataAnomalyRef.current = false;
      setRefreshingDataAnomaly(false);
    }
  }, [
    executeMarketDataRefresh,
    focusedEffectiveBars.length,
    focusedEffectiveInstrumentId,
    focusedEffectiveTimeframe,
    refreshActiveMarket,
    refreshAll,
    wsStatus,
  ]);

  const activeOpenRoundCount = executionRounds.filter(
    (r) =>
      r.subAccountId === activeSubAccountId &&
      r.status !== "CLOSED" &&
      r.status !== "CANCELLED" &&
      r.status !== "LIQUIDATED",
  ).length;
  const pendingDraftBadgeCount = drafts.filter((d) => d.status === "PENDING_REVIEW").length;
  const activeSubAccount =
    subAccounts.find((sa) => sa.subAccountId === activeSubAccountId) ?? subAccounts[0] ?? null;
  const activeAccountEquity =
    accountSummary && accountSummary.config.subAccountId === activeSubAccountId
      ? accountSummary
      : null;
  const externalAiStatus: "online" | "idle" | "disconnected" =
    wsStatus === "disconnected"
      ? "disconnected"
      : externalAgentActivity?.status === "online"
        ? "online"
        : "idle";
  const externalAiClientCount = externalAgentActivity?.activeClientCount ?? 0;
  const registeredVenueList = useMemo(() => {
    const activeVenues = venues.filter((v) => v.status === "ACTIVE").map((v) => v.venue.toUpperCase());
    if (activeVenues.length > 0) return Array.from(new Set(activeVenues));
    return Array.from(new Set(venues.map((v) => v.venue.toUpperCase())));
  }, [venues]);
  const isUpstreamRealAlert = upstreamHealth.isAlert && wsStatus !== "disconnected";
  const isHealthQuiet =
    statusbarHealth.state === "healthy" &&
    !isUpstreamRealAlert &&
    statusbarHealth.activeAnomalyCount === 0;
  const mergedHealthState: "healthy" | "degraded" | "unhealthy" = statusbarHealth.state;
  const mergedHealthPrimaryLabel =
    mergedHealthState === "healthy"
      ? messages.statusbarHealthHealthyLabel
      : mergedHealthState === "degraded"
        ? messages.statusbarHealthDegradedLabel
        : messages.statusbarHealthUnhealthyLabel;
  const mergedHealthTooltip = [statusbarHealth.tooltip, messages.upstreamTooltip(upstreamHealth)]
    .filter(Boolean)
    .join("\n");

  return (
    <WorkbenchContext.Provider value={contextValue}>
      <div
        className={`workbench-shell theme-${theme}${hasMacosTitleBarInset ? " has-macos-titlebar-inset" : ""}${isWindowFullScreen ? " is-window-fullscreen" : ""}`}
        data-workbench-theme={theme}
        data-theme-preference={themePreference}
        data-workbench-locale={locale}
        data-workspace-mode={activeWorkspaceMode}
      >
        <header className="workbench-header">
          <div className="header-brand">
            <TalariaLogoMark className="brand-logo" />
            <span className="brand-mark">TALARIA</span>
            <nav
              className="workspace-mode-tabs"
              data-testid="workspace-mode-tabs"
              role="tablist"
              aria-label={messages.workspaceModesAria}
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeWorkspaceMode === "trade"}
                data-testid="workspace-tab-trade"
                className={`workspace-mode-btn${activeWorkspaceMode === "trade" ? " is-active" : ""}`}
                onClick={() => setActiveWorkspaceMode("trade")}
              >
                {messages.benchmarkUi.workspaces.trade}
                {activeOpenRoundCount > 0 && (
                  <span className="workspace-tab-badge">{activeOpenRoundCount}</span>
                )}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeWorkspaceMode === "lab"}
                data-testid="workspace-tab-lab"
                className={`workspace-mode-btn${activeWorkspaceMode === "lab" ? " is-active" : ""}`}
                onClick={() => setActiveWorkspaceMode("lab")}
              >
                {messages.benchmarkUi.workspaces.lab}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeWorkspaceMode === "audit"}
                data-testid="workspace-tab-audit"
                className={`workspace-mode-btn${activeWorkspaceMode === "audit" ? " is-active" : ""}`}
                onClick={() => setActiveWorkspaceMode("audit")}
              >
                {messages.benchmarkUi.workspaces.audit}
                {pendingDraftBadgeCount > 0 && (
                  <span className="workspace-tab-badge">{pendingDraftBadgeCount}</span>
                )}
              </button>
            </nav>
            <div className="workspace-mode-select-wrap">
              <select
                className="workspace-mode-select"
                data-testid="workspace-mode-select"
                aria-label={messages.workspaceModesAria}
                value={activeWorkspaceMode}
                onChange={(e) => setActiveWorkspaceMode(e.target.value as WorkbenchWorkspaceMode)}
              >
                <option value="trade">
                  {messages.benchmarkUi.workspaces.trade}
                  {activeOpenRoundCount > 0 ? ` (${activeOpenRoundCount})` : ""}
                </option>
                <option value="lab">{messages.benchmarkUi.workspaces.lab}</option>
                <option value="audit">
                  {messages.benchmarkUi.workspaces.audit}
                  {pendingDraftBadgeCount > 0 ? ` (${pendingDraftBadgeCount})` : ""}
                </option>
              </select>
              {(activeOpenRoundCount > 0 || pendingDraftBadgeCount > 0) && (
                <span
                  className="workspace-select-badge"
                  data-testid="workspace-mode-select-badge"
                  aria-hidden="true"
                >
                  {activeOpenRoundCount + pendingDraftBadgeCount}
                </span>
              )}
            </div>
          </div>

          <div className="header-status">
            {activeSubAccount && (
              <div
                className="header-account-chip"
                data-testid="header-account-chip"
                title={localizeSubAccountDisplayName(activeSubAccount.displayName, locale)}
              >
                <span
                  className={`header-account-type-badge is-${activeSubAccount.mode.toLowerCase()}`}
                  data-testid="header-account-type-badge"
                >
                  {formatSubAccountModeLabel(activeSubAccount.mode, locale)}
                </span>
                <span className="header-account-name" data-testid="header-account-name">
                  {localizeSubAccountDisplayName(activeSubAccount.displayName, locale)}
                </span>
                {activeAccountEquity && (
                  <span
                    className="header-account-equity mono-small"
                    data-testid="header-account-equity"
                    title={activeAccountEquity.equity}
                  >
                    {formatReadableDecimal(activeAccountEquity.equity, 2)}{" "}
                    {activeAccountEquity.config.quoteAsset}
                  </span>
                )}
                <span className="header-account-caret" aria-hidden="true">
                  ▾
                </span>
                <select
                  className="header-subaccount-select-overlay"
                  data-testid="header-subaccount-select"
                  aria-label={messages.executionPanel.subAccountLabel}
                  value={activeSubAccountId}
                  onChange={(e) => selectSubAccount(e.target.value)}
                >
                  {subAccounts.map((sa) => (
                    <option key={sa.subAccountId} value={sa.subAccountId}>
                      {formatSubAccountOptionLabel(sa, locale)}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="header-stop-group">
              <span
                className={`header-mode-label ${headerModeToneClass}`}
                data-testid="header-system-mode-label"
                data-stop-state={effectiveStopState}
                data-system-mode={systemMode}
              >
                <span className="header-mode-dot" aria-hidden="true" />
                <span>{headerModeLabel}</span>
              </span>
              <button
                type="button"
                className={`btn-xs header-stop-btn ${
                  effectiveStopState === "locked"
                    ? "is-locked"
                    : effectiveStopState === "pending"
                      ? "is-pending"
                      : effectiveStopState === "unconfirmed"
                        ? "is-unconfirmed"
                        : ""
                }`}
                data-testid="header-stop-btn"
                data-stop-state={effectiveStopState}
                disabled={effectiveStopState === "pending" || effectiveStopState === "locked"}
                aria-busy={effectiveStopState === "pending"}
                data-tooltip={headerStopBtnTooltip}
                data-tooltip-placement="bottom"
                onClick={() => {
                  if (effectiveStopState === "pending" || effectiveStopState === "locked") return;
                  void triggerLatchingStop(messages.manualStopReason);
                }}
              >
                {headerStopBtnLabel}
              </button>
            </div>

            <button
              type="button"
              className={`btn-secondary btn-xs external-ai-trigger-btn header-external-ai-btn is-${externalAiStatus}`}
              data-testid="header-external-ai-btn"
              data-agent-status={externalAiStatus}
              aria-label={messages.externalAiBtnAria(externalAiStatus, externalAiClientCount)}
              data-tooltip={messages.externalAiBtnAria(externalAiStatus, externalAiClientCount)}
              data-tooltip-placement="bottom"
              onClick={openExternalAiConnect}
            >
              <span className="external-ai-trigger-dot" aria-hidden="true" />
              <span className="header-external-ai-label">
                {messages.externalAiConnect.triggerLabel}
              </span>
              <span className="external-ai-trigger-count mono-small">{externalAiClientCount}</span>
            </button>

            <div className="header-settings-wrap" ref={settingsRef}>
              <button
                type="button"
                className={`btn-icon header-settings-btn ${settingsMenuOpen ? "is-active" : ""}`}
                data-testid="header-settings-btn"
                aria-label={messages.settingsBtnAria}
                aria-expanded={settingsMenuOpen}
                data-tooltip={messages.settingsBtnAria}
                data-tooltip-placement="bottom"
                onClick={() => setSettingsMenuOpen((v) => !v)}
              >
                <Settings size={14} aria-hidden="true" />
              </button>
              {settingsMenuOpen && (
                <div
                  className="settings-popover"
                  data-testid="header-settings-popover"
                  role="dialog"
                  aria-label={messages.settingsBtnAria}
                >
                  <div
                    className="settings-daemon-status-row"
                    data-testid="settings-daemon-status"
                  >
                    <span>{messages.daemonStateLabels[daemonStatus.state]}</span>
                    {daemonStatus.state === "stopped" &&
                      typeof window !== "undefined" &&
                      window.talariaBridge?.recoverDaemon && (
                        <button
                          type="button"
                          className="btn-primary btn-xs"
                          data-testid="recover-daemon-btn"
                          onClick={() => void recoverDaemon()}
                        >
                          {messages.recoverDaemonBtn}
                        </button>
                      )}
                  </div>
                  <label className="keep-daemon-toggle">
                    <input
                      type="checkbox"
                      checked={keepDaemonOnClose}
                      onChange={() => void toggleKeepDaemonOnClose()}
                    />
                    <span>{messages.keepDaemon}</span>
                  </label>
                  <p className="settings-background-hint">{messages.backgroundModeHint}</p>
                  <div className="settings-menu-divider" />
                  <button
                    type="button"
                    className="settings-menu-action"
                    data-testid="settings-theme-btn"
                    data-theme-preference={themePreference}
                    aria-label={(() => {
                      const next = nextThemePreference(themePreference, systemTheme);
                      if (locale === "zh-CN") {
                        const currentLabel =
                          themePreference === "system"
                            ? `跟随系统（当前${theme === "dark" ? "深色" : "浅色"}）`
                            : themePreference === "dark"
                              ? "深色"
                              : "浅色";
                        const nextLabel =
                          next === "light" ? "浅色" : next === "dark" ? "深色" : "跟随系统";
                        return `外观主题：${currentLabel}，点击切换为${nextLabel}`;
                      }
                      const currentLabel =
                        themePreference === "system"
                          ? `System (${theme === "dark" ? "Dark" : "Light"})`
                          : themePreference === "dark"
                            ? "Dark"
                            : "Light";
                      const nextLabel =
                        next === "light" ? "Light" : next === "dark" ? "Dark" : "System";
                      return `Theme: ${currentLabel}, click to switch to ${nextLabel}`;
                    })()}
                    title={
                      locale === "zh-CN"
                        ? systemTheme === "dark"
                          ? "循环切换：跟随系统 → 浅色 → 深色"
                          : "循环切换：跟随系统 → 深色 → 浅色"
                        : systemTheme === "dark"
                          ? "Cycle theme: System → Light → Dark"
                          : "Cycle theme: System → Dark → Light"
                    }
                    onClick={toggleTheme}
                  >
                    <span className="settings-menu-action-label">
                      {themePreference === "system" ? (
                        <Monitor size={13} aria-hidden="true" />
                      ) : themePreference === "dark" ? (
                        <Moon size={13} aria-hidden="true" />
                      ) : (
                        <Sun size={13} aria-hidden="true" />
                      )}
                      <span>{messages.settingsThemeLabel}</span>
                    </span>
                    <span className="settings-menu-action-value">
                      {themePreference === "system"
                        ? locale === "zh-CN"
                          ? `跟随系统 · ${theme === "dark" ? "深色" : "浅色"}`
                          : `System · ${theme === "dark" ? "Dark" : "Light"}`
                        : themePreference === "dark"
                          ? messages.darkMode
                          : messages.lightMode}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="settings-menu-action"
                    data-testid="settings-locale-btn"
                    onClick={toggleLocale}
                  >
                    <span className="settings-menu-action-label">
                      <Languages size={13} aria-hidden="true" />
                      <span>{messages.settingsLocaleLabel}</span>
                    </span>
                    <span className="settings-menu-action-value">{messages.localeButtonText}</span>
                  </button>
                  <button
                    type="button"
                    className="settings-menu-action"
                    data-testid="settings-notifications-btn"
                    onClick={() => {
                      setSettingsMenuOpen(false);
                      setNotificationSettingsOpen(true);
                    }}
                  >
                    <span className="settings-menu-action-label">
                      <Bell size={13} aria-hidden="true" />
                      <span>{messages.settingsNotificationsLabel}</span>
                    </span>
                  </button>
                  <div className="settings-menu-divider" />
                  <div className="settings-about-row">
                    {messages.chartEngineAttributionPrefix}{" "}
                    <a href="https://velacharts.dev" target="_blank" rel="noreferrer">
                      Vela
                    </a>{" "}
                    (Apache-2.0)
                  </div>
                </div>
              )}
            </div>
          </div>
        </header>

        <GlobalExceptionBannerStack
          locale={locale}
          systemMode={systemMode}
          daemonStatus={daemonStatus}
          errorBanner={errorBanner}
          canRecoverDaemon={Boolean(
            typeof window !== "undefined" && window.talariaBridge?.recoverDaemon,
          )}
          onUnlockRequest={requestUnlockConfirm}
          onRecoverDaemon={recoverDaemon}
          onRetryError={refreshAll}
          onDismissError={() => setErrorBanner(null)}
        />

        {drawingNotice && (
          <div className="drawing-notice-toast" role="alert" data-testid="drawing-notice-toast">
            <span>{drawingNotice}</span>
            <button
              type="button"
              className="drawing-notice-close"
              aria-label={messages.cancelBtn}
              data-tooltip={messages.cancelBtn}
              data-tooltip-placement="top"
              onClick={() => setDrawingNotice(null)}
            >
              ×
            </button>
          </div>
        )}

        {foregroundToasts.length > 0 && (
          <div
            className="foreground-toast-stack"
            data-testid="foreground-toast-stack"
            aria-live="polite"
          >
            {foregroundToasts.map((toast) => (
              <div
                key={toast.id}
                className={`foreground-toast is-${toast.domain}`}
                data-testid={`foreground-toast-${toast.target.eventId}`}
              >
                <button
                  type="button"
                  className="foreground-toast-body"
                  data-testid={`foreground-toast-open-${toast.target.eventId}`}
                  onClick={() => {
                    dismissForegroundToast(toast.id);
                    void handleNotificationNavigation(toast.target);
                  }}
                >
                  <span className="foreground-toast-domain">
                    {messages.notificationsUi.toastDomainTags[toast.domain]}
                  </span>
                  <div className="foreground-toast-copy">
                    <strong>{toast.title}</strong>
                    <span>{toast.body}</span>
                  </div>
                </button>
                <button
                  type="button"
                  className="foreground-toast-close"
                  data-testid={`foreground-toast-close-${toast.target.eventId}`}
                  aria-label={messages.notificationsUi.toastCloseAria}
                  onClick={() => dismissForegroundToast(toast.id)}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}

        <main className="workbench-main">
          <div
            className={`workspace-pane ${activeWorkspaceMode === "trade" ? "is-active" : "is-hidden"}`}
            data-testid="workspace-pane-trade"
          >
            <VelaWorkbenchHost
              gatewayClient={gatewayClient}
              venues={venues}
              venueCapabilities={venueCapabilities}
              instruments={instruments}
              theme={theme}
              locale={locale}
              initialSymbol={instrumentId}
              initialTimeframe={timeframe}
              snapshotReplay={focusedReplay}
              onExitSnapshotReplay={exitSnapshotReplay}
              onAlertCreated={() => {
                void refreshVelaAlertsAndAudits();
              }}
              onPluginConfigSynced={() => {
                void refreshVelaPluginsAndAudits();
              }}
              onProtectedDeleteBlocked={handleProtectedDeleteBlocked}
              onOpenDownloads={() => openDownloadsModal(activeInstrument ?? undefined)}
              onRegisterNavigator={handleRegisterNavigator}
              onRegisterPanelNavigator={handleRegisterPanelNavigator}
              onRegisterChartReloader={handleRegisterChartReloader}
              onRegisterFullscreenExit={handleRegisterFullscreenExit}
              onRegisterWakeupOpener={handleRegisterWakeupOpener}
              onRegisterReplayExiter={handleRegisterReplayExiter}
              isReplayLocked={isReplayLocked}
              onRegisterExternalReplayLock={handleRegisterExternalReplayLock}
              onBarReplayStateChange={handleBarReplayStateChange}
              onSnapshotReplayPhaseChange={handleSnapshotReplayPhaseChange}
              onReplayExitFailed={handleReplayExitFailed}
              onChartFullscreenChange={setIsChartFullscreen}
              isNarrowViewport={isNarrowViewport}
              onAlertsUnreadCountChange={handleAlertsUnreadCountChange}
              onActiveBarsLoaded={handleVelaActiveBarsLoaded}
              canMountWorkspace={canMountWorkspace}
              createWorkspace={createWorkspace}
            />
          </div>
          {activeWorkspaceMode === "lab" && <StrategyLabWorkspace />}
          {activeWorkspaceMode === "audit" && <LedgerJournalWorkspace />}
        </main>

        <footer className="workbench-statusbar" data-testid="workbench-statusbar">
          <div className="statusbar-left">
            <span
              className={`ws-pill ws-${wsStatus}`}
              data-testid="statusbar-local-conn"
              data-tooltip={messages.localConnTooltip(wsStatus)}
              data-tooltip-placement="top"
            >
              {wsStatus === "connected"
                ? messages.localConnLive
                : wsStatus === "connecting"
                  ? messages.localConnConnecting
                  : messages.localConnOffline}
            </span>
            <button
              type="button"
              className={`health-trigger-pill is-${mergedHealthState}${
                isHealthQuiet ? " is-quiet" : ""
              }${isUpstreamRealAlert ? " is-alert" : ""}${
                systemHealthPanelOpen ? " is-open" : ""
              }`}
              data-testid="statusbar-health-trigger"
              data-health-state={mergedHealthState}
              data-active-anomalies={statusbarHealth.activeAnomalyCount}
              data-upstream-state={upstreamHealth.state}
              aria-expanded={systemHealthPanelOpen}
              aria-label={messages.systemHealthUi.pillAria(
                mergedHealthState,
                statusbarHealth.activeAnomalyCount,
              )}
              data-tooltip={mergedHealthTooltip}
              data-tooltip-placement="top"
              onClick={toggleSystemHealthPanel}
            >
              <span className="health-trigger-dot" aria-hidden="true" />
              <span className="health-trigger-label">
                {isUpstreamRealAlert ? "⚠ " : ""}
                {mergedHealthPrimaryLabel}
                {" · "}
                {messages.upstreamLabels[upstreamHealth.state]}
                {upstreamHealth.maxReconnectAttempt > 0
                  ? ` (${upstreamHealth.maxReconnectAttempt})`
                  : ""}
                {isUpstreamRealAlert && upstreamHealth.reason
                  ? ` · ${localizeHealthAnomalyMessage("", upstreamHealth.reason, locale)}`
                  : ""}
              </span>
              {statusbarHealth.activeAnomalyCount > 0 && (
                <span
                  className="health-trigger-badge mono-small"
                  data-testid="statusbar-health-badge"
                >
                  {statusbarHealth.activeAnomalyCount}
                </span>
              )}
            </button>
            {focusedBarGaps.length > 0 && (
              <span
                className="statusbar-integrity-pill is-gap"
                data-testid="statusbar-gap-indicator"
                data-tooltip={messages.gapHudTooltip(gapTooltipLines)}
                data-tooltip-placement="top"
              >
                {messages.gapHudBadge(focusedBarGaps.length, totalMissingGapBars)}
              </span>
            )}
            {focusedTailLag !== null && (
              <span
                className="statusbar-integrity-pill is-lag"
                data-testid="statusbar-lag-indicator"
                data-tooltip={messages.tailLagTooltip(
                  formatLocalMinuteLabel(focusedTailLag.latestBarTs),
                  formatLocalMinuteLabel(focusedTailLag.expectedCloseTs),
                  focusedTailLag.missingClosedBars,
                )}
                data-tooltip-placement="top"
              >
                {messages.tailLagBadge(
                  formatCompactDuration(focusedTailLag.lagMs, shortLocale),
                  formatLocalMinuteLabel(focusedTailLag.latestBarTs),
                )}
              </span>
            )}
            {hasDataAnomaly && (
              <button
                type="button"
                className={`statusbar-refresh-btn${refreshingDataAnomaly ? " is-loading" : ""}`}
                data-testid="statusbar-refresh-btn"
                disabled={refreshingDataAnomaly}
                data-tooltip={messages.statusbarRefreshTooltip}
                data-tooltip-placement="top"
                onClick={() => void handleRefreshDataAnomaly()}
              >
                <RefreshCw
                  size={11}
                  className={refreshingDataAnomaly ? "spin-icon" : undefined}
                  aria-hidden="true"
                />
                <span>
                  {refreshingDataAnomaly
                    ? messages.statusbarRefreshing
                    : messages.statusbarRefreshBtn}
                </span>
              </button>
            )}
          </div>
          <div className="statusbar-right">
            <span className="statusbar-meta mono-small" data-testid="statusbar-venues">
              {registeredVenueList.join(" · ") || messages.gatewayFallbackVenue}
            </span>
            <span className="statusbar-meta statusbar-attribution" data-testid="statusbar-attribution">
              {messages.chartEngineAttributionPrefix}{" "}
              <a href="https://velacharts.dev" target="_blank" rel="noreferrer">
                Vela
              </a>{" "}
              (Apache-2.0)
            </span>
          </div>
        </footer>

        <SystemHealthPanel />
        <NotificationSettingsModal
          open={notificationSettingsOpen}
          onClose={() => setNotificationSettingsOpen(false)}
          gatewayClient={gatewayClient}
          locale={locale}
          theme={theme}
        />
        <ExternalAiConnectModal
          open={externalAiConnectOpen}
          onClose={() => setExternalAiConnectOpen(false)}
          locale={locale}
          theme={theme}
          gatewayClient={gatewayClient}
          wsStatus={wsStatus}
          activity={externalAgentActivity}
          onActivityUpdated={setExternalAgentActivity}
        />
        <DataDownloadsModal
          open={downloadsOpen}
          onClose={() => setDownloadsOpen(false)}
          preselectedInstrument={downloadPreselectInstrument}
        />
        {activeWorkspaceMode === "trade" && (isChartFullscreen || isNarrowViewport) && (
          <FloatingMiniBar
            locale={locale}
            mode={isChartFullscreen ? "fullscreen" : "narrow"}
            headerModeLabel={headerModeLabel}
            headerModeToneClass={headerModeToneClass}
            effectiveStopState={effectiveStopState}
            stopBtnLabel={headerStopBtnLabel}
            stopBtnTooltip={headerStopBtnTooltip}
            onStopClick={() => {
              void triggerLatchingStop(messages.manualStopReason);
            }}
            wakeupDisabled={Boolean(focusedReplay)}
            wakeupActive={Boolean(
              wakeupFocus.activeWakeup && wakeupFocus.activeWakeup.status !== "COMPLETED",
            )}
            onWakeupClick={() => {
              wakeupOpenerRef.current?.();
            }}
            alertsUnreadCount={alertsUnreadCount}
            onAlertsClick={handleMiniBarAlertsClick}
            onExitFullscreen={
              isChartFullscreen ? () => fullscreenExitRef.current?.() : undefined
            }
          />
        )}
        {unlockDialogOpen && (
          <div
            className="picker-backdrop unlock-stop-backdrop"
            data-testid="unlock-stop-backdrop"
            onClick={(e) => {
              if (e.target === e.currentTarget) {
                closeUnlockConfirm();
              }
            }}
          >
            <div
              className="picker-dialog unlock-stop-dialog"
              role="alertdialog"
              aria-modal="true"
              aria-labelledby="unlock-stop-dialog-title"
              data-testid="unlock-stop-dialog"
            >
              <div className="picker-dialog-header">
                <h3 id="unlock-stop-dialog-title">{messages.unlockConfirmTitle}</h3>
              </div>
              <div className="unlock-stop-body">
                <p>{messages.unlockConfirmBody}</p>
                <p className="unlock-stop-note">{messages.unlockConfirmAuditNote}</p>
                {unlockError && (
                  <p className="unlock-stop-error" role="alert" data-testid="unlock-stop-error">
                    {unlockError}
                  </p>
                )}
              </div>
              <div className="unlock-stop-actions">
                <button
                  ref={unlockCancelBtnRef}
                  type="button"
                  className="btn-secondary btn-xs"
                  data-testid="unlock-stop-cancel-btn"
                  disabled={unlockPending}
                  onClick={closeUnlockConfirm}
                >
                  {messages.cancelBtn}
                </button>
                <button
                  type="button"
                  className="btn-danger btn-xs"
                  data-testid="unlock-stop-confirm-btn"
                  disabled={unlockPending}
                  onClick={() => void confirmUnlockFromDialog()}
                >
                  {unlockPending ? messages.unlockConfirmPendingBtn : messages.unlockConfirmBtn}
                </button>
              </div>
            </div>
          </div>
        )}
        <WorkbenchTooltipLayer />
      </div>
    </WorkbenchContext.Provider>
  );
}
