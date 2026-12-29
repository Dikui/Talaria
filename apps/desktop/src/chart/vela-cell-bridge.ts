import { thesisAt, type AggregatedSignalCluster } from "@talaria/types";
import { matchesOverlayView, type OverlayView } from "./overlay-lifecycle.js";
import type {
  Background,
  InputValue,
  MarkClickEvent,
  MarkGroup,
  PriceLine,
  SerializedDrawing,
  TimelineMark,
  Vela,
} from "@talaria/vela";
import {
  msg,
  registerDrawingAction,
  type WidgetContext,
} from "@talaria/vela/plugin";
import type { VelaWorkspace, WorkspaceReplayStartOptions } from "@talaria/vela/workspace";
import {
  assertDecimalStr,
  type AlertRule,
  type BacktestReport,
  type BarRecord,
  type ChartOverlay,
  type ChartOverlayGeometry,
  type ChartOverlayKind,
  type ClimateSummaryProjection,
  type CoreEvent,
  type DecimalStr,
  type DerivativeRecord,
  type EvidenceSnapshot,
  type Instrument,
  type OutputSource,
  type PluginInstanceDescriptor,
  type PositionRound,
  type ProposalDraft,
  type SnapshotPluginContextEntry,
  type SnapshotReplayPayload,
  type SnapshotReplayParameterSource,
  type Timeframe,
  type WakeupAnchor,
} from "@talaria/types";
import {
  getWorkbenchMessages,
  localizePluginOverlayTitle,
  type WorkbenchLocale,
} from "../renderer/lib/i18n.js";
import {
  OVERLAY_KIND_GROUP_MAP,
  type OverlayKindFilterGroup,
} from "../renderer/context/WorkbenchContext.js";
import {
  expectedBarCloseTs,
  upsertLiveDerivativeRecord,
} from "../renderer/lib/chart-telemetry.js";
import {
  GatewayHttpError,
  type PluginDescriptor,
  type TalariaGatewayClient,
} from "../renderer/lib/gateway-client.js";
import type { MarketDataSubpaneKey } from "../renderer/lib/market-data-subpanes.js";
import {
  isAgentTrajectoryGroupId,
  isGhostSetupDrawingId,
} from "./agent-trajectory.js";
import {
  DrawingBridge,
  type CreateCanvasOverlayInput,
  type DrawingBridgeContext,
} from "./drawing-bridge.js";
import {
  isEditableDrawingOverlay,
  quantizePriceToDecimalStr,
  velaTypeToOverlayKind,
} from "./overlay-drawing-codec.js";
import {
  normalizeOhlcvBars,
  stripVenuePrefix,
  talariaTimeframeToVela,
  velaTimeframeToTalaria,
} from "./talaria-data-provider.js";
import { extractPositionToolPlanCandidate } from "./execution-chart-helpers.js";
import {
  SNAPSHOT_REPLAY_NATIVE_TYPE,
  TALARIA_MARKET_NATIVE_PREFIX,
  VelaCoreProjectionController,
  capDormantBoxOverlays,
  collectPluginInstancesFromChart,
  projectOverlaysForBarReplayCursor,
  isReplayInstanceNativeType,
  isSyntheticGapSlotOhlcv,
  resolveContractTypeForSymbol,
  type MarketDataProjectionInput,
} from "./vela-core-projections.js";

const NO_CLOSED_REPLAY_BAR_TS = Number.MIN_SAFE_INTEGER;

function deriveClosedReplayCursorFromChart(
  chart: Vela,
  timeframe: Timeframe,
  maxCutoffTs?: number | null,
): number {
  const st = chart.replay?.state;
  if (!st?.active) {
    return NO_CLOSED_REPLAY_BAR_TS;
  }
  const cutoff =
    maxCutoffTs !== undefined && maxCutoffTs !== null && Number.isFinite(maxCutoffTs)
      ? maxCutoffTs
      : null;
  const pickLastClosedBar = (upperOpenExclusive: number): number => {
    const chartBars = chart.bars?.() ?? [];
    for (let i = chartBars.length - 1; i >= 0; i -= 1) {
      const bar = chartBars[i]!;
      if (isSyntheticGapSlotOhlcv(bar)) continue;
      if (!Number.isFinite(bar.time)) continue;
      if (bar.time >= upperOpenExclusive) continue;
      if (cutoff !== null && expectedBarCloseTs(bar.time, timeframe) > cutoff) {
        continue;
      }
      return bar.time;
    }
    return NO_CLOSED_REPLAY_BAR_TS;
  };
  const hasFiniteCursor =
    st.cursorTime !== undefined && st.cursorTime !== null && Number.isFinite(st.cursorTime);
  const nextOpenTs =
    st.nextTime !== undefined && st.nextTime !== null && Number.isFinite(st.nextTime)
      ? st.nextTime
      : null;
  if (hasFiniteCursor && (nextOpenTs === null || st.cursorTime! < nextOpenTs)) {
    if (cutoff !== null && expectedBarCloseTs(st.cursorTime!, timeframe) > cutoff) {
      return pickLastClosedBar(Number.POSITIVE_INFINITY);
    }
    return st.cursorTime!;
  }
  return pickLastClosedBar(nextOpenTs ?? Number.POSITIVE_INFINITY);
}

export const TALARIA_CREATE_STRUCTURE_ALERT_ACTION_ID =
  "talaria.drawing.create-structure-alert" as const;

export const TALARIA_WAKE_AI_DRAWING_ACTION_ID = "talaria.drawing.wake-ai" as const;

export const TALARIA_CREATE_TRADE_PLAN_ACTION_ID =
  "talaria.drawing.create-trade-plan" as const;

export type WakeupPickMode = "off" | "single" | "range";

export interface ChartWakeupSelection {
  readonly cellId: string;
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly anchor: WakeupAnchor;
}

export const ALL_OUTPUT_SOURCES: readonly OutputSource[] = [
  "HUMAN",
  "SCRIPT",
  "AI",
];

export const ALL_OVERLAY_KIND_GROUPS: readonly OverlayKindFilterGroup[] = [
  "KEY_LEVEL",
  "MARKET_STRUCTURE",
  "TRENDLINE",
  "CHANNEL",
  "ANNOTATION",
  "DRAWING",
];

export interface VelaWorkspaceCellLike {
  readonly id: string;
  readonly chart: Vela;
  readonly symbol: string;
  readonly timeframe: string;
  readonly host?: HTMLElement;
  activeRangeId?: string | null;
  setSymbol?(symbol: string): void;
  setTimeframe?(timeframe: string): void;
  applyRange?(preset: unknown): void;
}

export interface VelaWorkspaceBridgeTarget {
  readonly root?: HTMLElement;
  readonly replay: VelaWorkspace["replay"];
  cells(): readonly VelaWorkspaceCellLike[];
  readonly active: VelaWorkspaceCellLike;
  readonly chart: Vela;
  on: VelaWorkspace["on"];
  toast?(message: string, kind?: "info" | "success" | "error", durationMs?: number): void;
  setActiveCell?(id: string | null): void;
}

export interface OverlayFilterCriteria {
  readonly view?: OverlayView;
  readonly sources?: readonly OutputSource[];
  readonly kinds?: readonly ChartOverlayKind[];
  readonly kindGroups?: readonly OverlayKindFilterGroup[];
  readonly includeInactive?: boolean;
}

export interface SnapshotReplayTriggerMeta {
  readonly triggerTs?: number;
  readonly triggerPrice?: DecimalStr;
  readonly triggerLabel?: string;
}

export interface SnapshotReplayPreviousContext {
  readonly cellId: string;
  readonly symbol: string;
  readonly timeframe: string;
  readonly instrumentId: string;
}

export type SnapshotReplayPhase = "idle" | "entering" | "active" | "exiting";

export interface SnapshotReplayState {
  readonly active: boolean;
  readonly phase?: SnapshotReplayPhase;
  readonly cellId: string | null;
  readonly snapshotId: string | null;
  readonly snapshot: EvidenceSnapshot | null;
  readonly parameterSource: SnapshotReplayParameterSource | null;
  readonly pluginContext: readonly SnapshotPluginContextEntry[];
  readonly pluginWarnings: readonly string[];
  readonly triggerBarTs: number | null;
  readonly triggerPrice: DecimalStr | null;
  readonly triggerLabel: string | null;
  readonly locked: boolean;
  readonly previousContext: SnapshotReplayPreviousContext | null;
  readonly chartOccluded?: boolean;
  readonly recoveryError?: string | null;
  readonly climateSummary?: ClimateSummaryProjection | null;
}

function withoutSnapshotOcclusion(state: SnapshotReplayState): SnapshotReplayState {
  const { chartOccluded: _occluded, recoveryError: _error, ...rest } = state;
  return rest;
}

function withSnapshotOcclusion(
  state: SnapshotReplayState,
  errorMessage: string,
): SnapshotReplayState {
  return {
    ...state,
    active: true,
    phase: "active",
    chartOccluded: true,
    recoveryError: errorMessage,
    pluginWarnings: state.pluginWarnings.includes(errorMessage)
      ? state.pluginWarnings
      : [...state.pluginWarnings, errorMessage],
  };
}

export interface EnterSnapshotReplayOptions {
  readonly cellId?: string;
  readonly triggerMeta?: SnapshotReplayTriggerMeta;
  readonly ifBarReplayActive?: "stop" | "reject";
}

export interface StartBarReplayResult {
  readonly started: boolean;
  readonly blockedReason?: "snapshot_replay_active";
}

const INITIAL_SNAPSHOT_REPLAY_STATE: SnapshotReplayState = {
  active: false,
  phase: "idle",
  cellId: null,
  snapshotId: null,
  snapshot: null,
  parameterSource: null,
  pluginContext: [],
  pluginWarnings: [],
  triggerBarTs: null,
  triggerPrice: null,
  triggerLabel: null,
  locked: false,
  previousContext: null,
};

const FIXED_TIMEFRAME_MS: Readonly<Record<Exclude<Timeframe, "1M">, number>> = {
  "1m": 60_000,
  "3m": 180_000,
  "5m": 300_000,
  "15m": 900_000,
  "30m": 1_800_000,
  "1h": 3_600_000,
  "2h": 7_200_000,
  "4h": 14_400_000,
  "6h": 21_600_000,
  "8h": 28_800_000,
  "12h": 43_200_000,
  "1d": 86_400_000,
  "3d": 259_200_000,
  "1w": 604_800_000,
};

function timeframeToMs(timeframe: Timeframe): number {
  return timeframe === "1M" ? 30 * 86_400_000 : FIXED_TIMEFRAME_MS[timeframe];
}

function toWorkspaceTimeframe(timeframe: Timeframe): string {
  switch (timeframe) {
    case "1d":
      return "D";
    case "1w":
      return "W";
    case "1M":
      return "M";
    default:
      return talariaTimeframeToVela(timeframe);
  }
}

export function resolveInstrumentForSymbol(
  rawSymbol: string,
  instruments: readonly Instrument[],
): Instrument | null {
  const trimmed = rawSymbol.trim();
  if (!trimmed) return null;
  const upper = trimmed.toUpperCase();
  for (const inst of instruments) {
    if (
      inst.instrumentId === trimmed ||
      inst.instrumentId.toUpperCase() === upper ||
      inst.symbol.toUpperCase() === upper
    ) {
      return inst;
    }
  }
  for (const inst of instruments) {
    const stripped = stripVenuePrefix(inst.instrumentId, inst.venue).toUpperCase();
    if (stripped === upper || `${inst.venue.toUpperCase()}:${stripped}` === upper) {
      return inst;
    }
  }
  return null;
}

export function filterChartOverlays(
  overlays: readonly ChartOverlay[],
  filter: OverlayFilterCriteria = {},
  chartTimeframe?: Timeframe,
): ChartOverlay[] {
  const allowedSources = filter.sources ? new Set(filter.sources) : null;
  const allowedKinds = new Set<ChartOverlayKind>();
  const hasKindFilter = Boolean(filter.kinds || filter.kindGroups);

  if (filter.kinds) {
    for (const kind of filter.kinds) {
      allowedKinds.add(kind);
    }
  }
  if (filter.kindGroups) {
    for (const group of filter.kindGroups) {
      for (const kind of OVERLAY_KIND_GROUP_MAP[group]) {
        allowedKinds.add(kind);
      }
    }
  }

  return overlays.filter((ov) => {
    if (ov.active && !matchesOverlayView(ov, filter.view, chartTimeframe)) return false;
    if (!filter.includeInactive && !ov.active) {
      return false;
    }
    if (allowedSources && !allowedSources.has(ov.source)) {
      return false;
    }
    if (hasKindFilter && !allowedKinds.has(ov.kind)) {
      return false;
    }
    return true;
  });
}

function isChartOverlayGeometryPayload(value: unknown): value is ChartOverlayGeometry {
  if (!value || typeof value !== "object") return false;
  const kind = (value as { kind?: unknown }).kind;
  return (
    kind === "key_level" ||
    kind === "zone" ||
    kind === "trendline" ||
    kind === "channel" ||
    kind === "confluence_band" ||
    kind === "annotation" ||
    kind === "drawing"
  );
}

/**
 * Converts a pending Category 5 AI `ProposalDraft` (`kind: "chart_overlay"`) into a
 * read-only preview `ChartOverlay` tagged with its `OutputSource` (`AI`).
 */
export function proposalDraftToChartOverlay(draft: ProposalDraft): ChartOverlay | null {
  if (draft.kind !== "chart_overlay" || draft.status !== "PENDING_REVIEW") {
    return null;
  }
  if (!isChartOverlayGeometryPayload(draft.payload)) {
    return null;
  }
  return {
    overlayId: `draft:${draft.draftId}`,
    instrumentId: draft.instrumentId,
    kind: draft.payload.kind,
    source: draft.source,
    title: draft.title,
    geometry: draft.payload,
    lineage: [],
    snapshotId: draft.snapshotId,
    createdTs: draft.createdTs,
    updatedTs: draft.createdTs,
    active: true,
  };
}

/**
 * Reconciles persisted overlays, Core-projected overlays, and pending Category 5 AI drafts
 * while dropping overlays superseded by active lineage entries.
 */
export function reconcileCellOverlays(
  persisted: readonly ChartOverlay[],
  projected: readonly ChartOverlay[],
  drafts: readonly ProposalDraft[] = [],
  instrumentId?: string,
): ChartOverlay[] {
  const byId = new Map<string, ChartOverlay>();
  for (const ov of persisted) {
    if (!instrumentId || ov.instrumentId === instrumentId) {
      byId.set(ov.overlayId, ov);
    }
  }
  for (const ov of projected) {
    if (instrumentId && ov.instrumentId !== instrumentId) continue;
    if (!byId.has(ov.overlayId)) {
      byId.set(ov.overlayId, ov);
    }
  }
  for (const draft of drafts) {
    if (instrumentId && draft.instrumentId !== instrumentId) continue;
    const draftOverlay = proposalDraftToChartOverlay(draft);
    if (draftOverlay && !byId.has(draftOverlay.overlayId)) {
      byId.set(draftOverlay.overlayId, draftOverlay);
    }
  }

  const supersededIds = new Set<string>();
  for (const ov of byId.values()) {
    if (!ov.active) continue;
    for (const link of ov.lineage) {
      supersededIds.add(link.parentOverlayId);
    }
  }

  const result: ChartOverlay[] = [];
  for (const ov of byId.values()) {
    if (!ov.active || supersededIds.has(ov.overlayId)) {
      continue;
    }
    result.push(ov);
  }
  return result;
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

function buildTriggerOverlay(
  payload: SnapshotReplayPayload,
  markerBar: BarRecord | null,
  triggerMeta?: SnapshotReplayTriggerMeta,
): {
  readonly overlay: ChartOverlay | null;
  readonly triggerBarTs: number | null;
  readonly triggerPrice: DecimalStr | null;
  readonly triggerLabel: string | null;
} {
  if (!markerBar) {
    return { overlay: null, triggerBarTs: null, triggerPrice: null, triggerLabel: null };
  }
  const triggerBarTs = markerBar.tsEvent;
  const triggerPrice = triggerMeta?.triggerPrice ?? markerBar.close;
  const triggerLabel = triggerMeta?.triggerLabel ?? `Trigger @ ${triggerPrice}`;
  return {
    triggerBarTs,
    triggerPrice,
    triggerLabel,
    overlay: {
      overlayId: `replay-trigger:${payload.snapshot.snapshotId}`,
      instrumentId: payload.snapshot.instrumentId,
      timeframe: payload.snapshot.timeframe,
      kind: "annotation",
      source: "SCRIPT",
      title: triggerLabel,
      geometry: {
        kind: "annotation",
        anchor: { ts: triggerBarTs, price: triggerPrice },
        text: triggerLabel,
      },
      lineage: [],
      snapshotId: payload.snapshot.snapshotId,
      createdTs: payload.snapshot.cutoffTs,
      updatedTs: payload.snapshot.cutoffTs,
      active: true,
    },
  };
}

function isInvisibleGapSlot(bar: {
  readonly open?: number;
  readonly high?: number;
  readonly low?: number;
  readonly close?: number;
  readonly volume?: number;
}): boolean {
  return (
    bar.volume === undefined &&
    bar.open !== undefined &&
    bar.high !== undefined &&
    bar.low !== undefined &&
    bar.close !== undefined &&
    bar.open === bar.high &&
    bar.high === bar.low &&
    bar.low === bar.close
  );
}

function findNearestLogicalIndex(
  bars: ReadonlyArray<{ readonly time: number }>,
  targetTime: number,
): number {
  if (bars.length === 0 || !Number.isFinite(targetTime)) return -1;
  let lo = 0;
  let hi = bars.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid]!.time < targetTime) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  if (lo > 0) {
    const prevDiff = Math.abs(bars[lo - 1]!.time - targetTime);
    const currDiff = Math.abs(bars[lo]!.time - targetTime);
    if (prevDiff < currDiff) return lo - 1;
  }
  return lo;
}

type SavedLiveChartIndicator =
  | {
      readonly kind: "native";
      readonly nativeType: string;
      readonly inputs: Record<string, InputValue>;
      readonly visible: boolean;
    }
  | {
      readonly kind: "script";
      readonly source: string;
      readonly language?: string;
      readonly inputs: Record<string, InputValue>;
      readonly props: Record<string, InputValue>;
      readonly visible: boolean;
    };

export interface CellOverlaySnapshot {
  readonly displayOverlays?: readonly ChartOverlay[];
  readonly clusters?: readonly AggregatedSignalCluster[];
  readonly cutoffTs?: number | null;
  readonly instrumentId?: string;
  readonly timeframe?: Timeframe;
  readonly cellId: string;
  readonly overlays: readonly ChartOverlay[];
  readonly selectedOverlayIds: readonly string[];
}

function supportsPricePaneMetrics(chart: Vela | undefined): boolean {
  const renderer = (chart as { renderer?: { getPricePaneMetrics?: unknown } } | undefined)?.renderer;
  return typeof renderer?.getPricePaneMetrics === "function";
}

function lastChartBarTime(chart: Vela): number | undefined {
  return chart.bars?.().at(-1)?.time;
}

interface SnapshotProjection {
  readonly payload: SnapshotReplayPayload | null;
  readonly overlays: readonly ChartOverlay[];
  readonly trigger: ChartOverlay | null;
  readonly highlight: { readonly from: number; readonly to: number } | null;
}

interface CellBindingRecord {
  readonly cell: VelaWorkspaceCellLike;
  readonly drawingBridge: DrawingBridge;
  readonly unsubs: Array<() => void>;
  instrumentId: string;
  timeframe: Timeframe;
  fallbackEndTs?: number;
  readOnly: boolean;
  barReplayActive: boolean;
  barReplayCursorTs: number | null;
  barReplayCutoffTs: number | null;
  marketGen: number;
  syncInFlight: Promise<void> | null;
  syncInFlightGen: number;
  syncTrailingRequested: boolean;
  syncTrailingPromise: Promise<void> | null;
  syncTrailingResolve: (() => void) | null;
  lastLiveBarOpenTs?: number;
  liveSyncTimer: ReturnType<typeof setTimeout> | null;
  savedPo3Visibility?: {
    readonly byId: Map<string, boolean>;
    readonly order: boolean[];
  };
  restoringLiveIndicators?: boolean;
  persistedOverlays: readonly ChartOverlay[];
  displayOverlays?: readonly ChartOverlay[];
  clusters?: readonly AggregatedSignalCluster[];
  projectedOverlays: readonly ChartOverlay[];
  visibleEditableOverlays: readonly ChartOverlay[];
  selectedOverlayIds: readonly string[];
  derivatives: readonly DerivativeRecord[];
  bars: readonly BarRecord[];
  savedLiveIndicators?: SavedLiveChartIndicator[];
  lockedSetSymbol?: (symbol: string) => void;
  lockedSetTimeframe?: (timeframe: string) => void;
  lockedApplyRange?: (preset: unknown) => void;
  lockedAddNativeIndicator?: Vela["addNativeIndicator"];
  hadOwnSetSymbol?: boolean;
  hadOwnSetTimeframe?: boolean;
  hadOwnApplyRange?: boolean;
  hadOwnAddNativeIndicator?: boolean;
  applyingSnapshotMarket?: boolean;
  occludedMaskEl?: HTMLElement | null;
}

export interface VelaCellBridgeCoordinatorOptions {
  readonly gatewayClient: TalariaGatewayClient;
  readonly projectionController: VelaCoreProjectionController;
  readonly instruments?: readonly Instrument[];
  readonly plugins?: readonly PluginDescriptor[];
  readonly defaultTimeframe?: Timeframe;
  readonly locale?: WorkbenchLocale;
  readonly enabledMarketSubpanes?: readonly MarketDataSubpaneKey[];
  readonly initialOverlayFilter?: OverlayFilterCriteria;
  readonly suppressInlineKeyLevelLabels?: boolean;
  readonly autoRegisterDrawingAction?: boolean;
  readonly autoSubscribeGatewayEvents?: boolean;
  readonly onSnapshotReplayChange?: (state: SnapshotReplayState) => void;
  readonly onWorkspaceReplayBlocked?: (state: SnapshotReplayState) => void;
  readonly onSnapshotNavigationLocked?: (info: {
    readonly cellId: string;
    readonly attemptedSymbol?: string;
    readonly attemptedTimeframe?: string;
  }) => void;
  readonly onProtectedDeleteBlocked?: (overlay: ChartOverlay) => void;
  readonly onSelectionChanged?: (cellId: string, overlayIds: readonly string[]) => void;
  readonly onWakeAiDrawingRequest?: (selection: ChartWakeupSelection) => void;
  readonly onAlertCreated?: (rule: AlertRule) => void;
  readonly onPositionTradePlanRequest?: (
    candidate: NonNullable<ReturnType<typeof extractPositionToolPlanCandidate>>,
    ctx: WidgetContext,
    drawing: SerializedDrawing,
  ) => Promise<void> | void;
  readonly onCreateAlertRule?: (
    rule: AlertRule,
    ctx: WidgetContext,
    drawing: SerializedDrawing,
  ) => Promise<AlertRule | void> | AlertRule | void;
  readonly onError?: (error: Error) => void;
}

/**
 * Coordinates per-cell `DrawingBridge` lifecycles (`cell:created`/`cell:destroyed`),
 * `Output Source × kind` overlay filtering, `registerDrawingAction` structure alerts,
 * and strict dual-replay mutual exclusion (`workspace.replay` vs `Snapshot Chart Replay`).
 */
export class VelaCellBridgeCoordinator {
  private readonly ws: VelaWorkspaceBridgeTarget;
  private readonly gatewayClient: TalariaGatewayClient;
  private readonly projectionController: VelaCoreProjectionController;
  private readonly defaultTimeframe: Timeframe;
  private readonly defaultMarketSubpanes: readonly MarketDataSubpaneKey[];
  private readonly onSnapshotReplayChange?: (state: SnapshotReplayState) => void;
  private readonly onWorkspaceReplayBlocked?: (state: SnapshotReplayState) => void;
  private readonly onSnapshotNavigationLocked?: (info: {
    readonly cellId: string;
    readonly attemptedSymbol?: string;
    readonly attemptedTimeframe?: string;
  }) => void;
  private readonly onProtectedDeleteBlocked?: (overlay: ChartOverlay) => void;
  private readonly onSelectionChanged?: (cellId: string, overlayIds: readonly string[]) => void;
  private readonly onWakeAiDrawingRequest?: (selection: ChartWakeupSelection) => void;
  private readonly onAlertCreated?: (rule: AlertRule) => void;
  private readonly onPositionTradePlanRequest?: (
    candidate: NonNullable<ReturnType<typeof extractPositionToolPlanCandidate>>,
    ctx: WidgetContext,
    drawing: SerializedDrawing,
  ) => Promise<void> | void;
  private readonly onCreateAlertRule?: (
    rule: AlertRule,
    ctx: WidgetContext,
    drawing: SerializedDrawing,
  ) => Promise<AlertRule | void> | AlertRule | void;
  private readonly onError?: (error: Error) => void;

  private instruments: Instrument[];
  private plugins: PluginDescriptor[];
  private drafts: ProposalDraft[] = [];
  private overlayFilter: OverlayFilterCriteria;
  private readonly cellBindings = new Map<string, CellBindingRecord>();
  private readonly workspaceUnsubs: Array<() => void> = [];
  readonly snapshotListeners = new Set<(state: SnapshotReplayState) => void>();
  private readonly wakeupSelectionListeners = new Set<
    (selection: ChartWakeupSelection | null) => void
  >();
  private readonly wakeupPickModeListeners = new Set<(mode: WakeupPickMode) => void>();
  private readonly trajectoryMarkClickListeners = new Set<(event: MarkClickEvent) => void>();
  private readonly cellOverlayListeners = new Set<(cellId: string) => void>();
  private activeGhostSetupDrawing: SerializedDrawing | null = null;
  private activeGhostSetupCellId: string | null = null;
  private activeGhostSetupDrawingId: string | null = null;
  private trajectoryMarks: readonly TimelineMark[] = [];
  private trajectoryMarkGroups: readonly MarkGroup[] = [];
  private trajectoryGroupVisibility: Readonly<Record<string, boolean>> = {};
  private trajectoryBackgrounds: readonly Background[] = [];
  private trajectoryPriceLines: readonly PriceLine[] = [];
  private unregisterDrawingActionFn: (() => void) | null = null;
  private unregisterWakeAiDrawingActionFn: (() => void) | null = null;
  private unregisterTradePlanDrawingActionFn: (() => void) | null = null;
  private gatewayEventsUnsub: (() => void) | null = null;
  private restoreReplayStartFn: (() => void) | null = null;

  private snapshotReplayState: SnapshotReplayState = INITIAL_SNAPSHOT_REPLAY_STATE;
  private lastStableSnapshotState: SnapshotReplayState = INITIAL_SNAPSHOT_REPLAY_STATE;
  private snapshotReplayEpoch = 0;
  private replayTransitionEpoch = 0;
  private replayExitFailedLock = false;
  private externalReplayLocked = false;
  private pendingSnapshotReplay: {
    readonly epoch: number;
    readonly cellId: string;
    readonly snapshotId: string;
  } | null = null;
  private readonly inFlightEnterCleanups = new Map<
    string,
    {
      readonly epoch: number;
      readonly cellId: string;
      readonly promise: Promise<void>;
    }
  >();
  private readonly cellTakeoverEpochs = new Map<string, number>();
  private readonly exitingCellEpochs = new Map<string, number>();
  private activeExitReplay: {
    readonly epoch: number;
    readonly promise: Promise<SnapshotReplayState>;
  } | null = null;
  private backtestReplayCellId: string | null = null;
  private backtestReplayReport: BacktestReport | null = null;
  private activeSnapshotTriggerOverlay: ChartOverlay | null = null;
  private activeSnapshotOverlays: readonly ChartOverlay[] = [];
  private activeSnapshotPayload: SnapshotReplayPayload | null = null;
  private activeSnapshotHighlightRange: { readonly from: number; readonly to: number } | null = null;
  private wakeupSelection: ChartWakeupSelection | null = null;
  private wakeupPickMode: WakeupPickMode = "off";
  private rangePickAnchorTs: number | null = null;
  private rangePickAnchorCellId: string | null = null;
  private locale: WorkbenchLocale = "en";
  private readonly suppressInlineKeyLevelLabels: boolean;
  private destroyed = false;

  constructor(
    ws: VelaWorkspaceBridgeTarget,
    options: VelaCellBridgeCoordinatorOptions,
  ) {
    this.ws = ws;
    this.gatewayClient = options.gatewayClient;
    this.projectionController = options.projectionController;
    this.instruments = [...(options.instruments ?? [])];
    this.plugins = [...(options.plugins ?? [])];
    this.defaultTimeframe = options.defaultTimeframe ?? "1h";
    this.suppressInlineKeyLevelLabels = options.suppressInlineKeyLevelLabels === true;
    if (options.locale) {
      this.locale = options.locale;
      this.projectionController.setLocale(options.locale);
    }
    this.defaultMarketSubpanes = [...(options.enabledMarketSubpanes ?? [])];
    this.overlayFilter = {
      view: options.initialOverlayFilter?.view,
      sources: options.initialOverlayFilter?.sources ?? [...ALL_OUTPUT_SOURCES],
      ...(options.initialOverlayFilter?.kinds
        ? { kinds: [...options.initialOverlayFilter.kinds] }
        : {}),
      kindGroups: options.initialOverlayFilter?.kindGroups ?? [...ALL_OVERLAY_KIND_GROUPS],
      ...(options.initialOverlayFilter?.includeInactive !== undefined
        ? { includeInactive: options.initialOverlayFilter.includeInactive }
        : {}),
    };

    this.onSnapshotReplayChange = options.onSnapshotReplayChange;
    this.onWorkspaceReplayBlocked = options.onWorkspaceReplayBlocked;
    this.onSnapshotNavigationLocked = options.onSnapshotNavigationLocked;
    this.onProtectedDeleteBlocked = options.onProtectedDeleteBlocked;
    this.onSelectionChanged = options.onSelectionChanged;
    this.onWakeAiDrawingRequest = options.onWakeAiDrawingRequest;
    this.onAlertCreated = options.onAlertCreated;
    this.onPositionTradePlanRequest = options.onPositionTradePlanRequest;
    this.onCreateAlertRule = options.onCreateAlertRule;
    this.onError = options.onError;

    this.attach();
    if (options.autoRegisterDrawingAction !== false) {
      this.registerStructureAlertDrawingAction();
      this.registerWakeAiDrawingAction();
      this.registerTradePlanDrawingAction();
    }
    if (options.autoSubscribeGatewayEvents !== false) {
      this.subscribeGatewayEvents();
    }
  }

  setLocale(locale: WorkbenchLocale): void {
    this.locale = locale;
    this.projectionController.setLocale(locale);
    for (const record of this.cellBindings.values()) {
      record.drawingBridge.setLocale(locale);
    }
  }

  setInstruments(instruments: readonly Instrument[]): void {
    this.instruments = [...instruments];
    this.projectionController.setInstruments(instruments);
    for (const binding of this.cellBindings.values()) {
      const nextInstrumentId = this.resolveCellInstrumentId(binding.cell);
      if (nextInstrumentId !== binding.instrumentId) {
        this.resetCellSyncState(binding);
        binding.instrumentId = nextInstrumentId;
        binding.bars = [];
        binding.fallbackEndTs = lastChartBarTime(binding.cell.chart);
        binding.lastLiveBarOpenTs = undefined;
        binding.drawingBridge.onInstrumentChanged(nextInstrumentId);
        this.projectionController.setChartMarket(
          binding.cell.id,
          binding.instrumentId,
          binding.timeframe,
        );
      }
      this.syncBindingOverlays(binding);
    }
  }

  setPlugins(plugins: readonly PluginDescriptor[]): void {
    this.plugins = [...plugins];
    this.projectionController.setPlugins(plugins);
  }

  collectActivePluginInstances(cellId?: string): PluginInstanceDescriptor[] {
    const binding = this.resolveCellBinding(cellId);
    if (!binding || binding.readOnly || this.snapshotReplayState.active) {
      return [];
    }
    return collectPluginInstancesFromChart(binding.cell.chart, this.plugins);
  }

  setDrafts(drafts: readonly ProposalDraft[]): void {
    this.drafts = [...drafts];
    for (const binding of this.cellBindings.values()) {
      this.syncBindingOverlays(binding);
    }
  }

  setOverlayFilter(filter: OverlayFilterCriteria): void {
    this.overlayFilter = {
      view: filter.view,
      ...(filter.sources ? { sources: [...filter.sources] } : {}),
      ...(filter.kinds ? { kinds: [...filter.kinds] } : {}),
      ...(filter.kindGroups ? { kindGroups: [...filter.kindGroups] } : {}),
      ...(filter.includeInactive !== undefined
        ? { includeInactive: filter.includeInactive }
        : {}),
    };
    for (const binding of this.cellBindings.values()) {
      this.syncBindingOverlays(binding);
    }
  }

  getOverlayFilter(): OverlayFilterCriteria {
    return {
      view: this.overlayFilter.view,
      ...(this.overlayFilter.sources ? { sources: [...this.overlayFilter.sources] } : {}),
      ...(this.overlayFilter.kinds ? { kinds: [...this.overlayFilter.kinds] } : {}),
      ...(this.overlayFilter.kindGroups
        ? { kindGroups: [...this.overlayFilter.kindGroups] }
        : {}),
      ...(this.overlayFilter.includeInactive !== undefined
        ? { includeInactive: this.overlayFilter.includeInactive }
        : {}),
    };
  }

  getDrawingBridge(cellId: string): DrawingBridge | undefined {
    return this.cellBindings.get(cellId)?.drawingBridge;
  }

  getBoundCellIds(): readonly string[] {
    return Array.from(this.cellBindings.keys());
  }

  getSnapshotReplayState(): SnapshotReplayState {
    return this.snapshotReplayState;
  }

  getChartWakeupSelection(): ChartWakeupSelection | null {
    return this.wakeupSelection;
  }

  subscribeChartWakeupSelection(
    listener: (selection: ChartWakeupSelection | null) => void,
  ): () => void {
    this.wakeupSelectionListeners.add(listener);
    listener(this.wakeupSelection);
    return () => {
      this.wakeupSelectionListeners.delete(listener);
    };
  }

  getWakeupPickMode(): WakeupPickMode {
    return this.wakeupPickMode;
  }

  setWakeupPickMode(mode: WakeupPickMode): void {
    if (this.wakeupPickMode === mode) return;
    this.wakeupPickMode = mode;
    if (mode !== "range") {
      this.rangePickAnchorTs = null;
      this.rangePickAnchorCellId = null;
    }
    for (const listener of this.wakeupPickModeListeners) {
      listener(this.wakeupPickMode);
    }
    for (const binding of this.cellBindings.values()) {
      this.applyWakeupPickModeToCell(binding, mode);
    }
    if (mode !== "range") {
      this.syncWakeupHighlightsToSelection();
    }
  }

  private applyWakeupPickModeToCell(record: CellBindingRecord, mode: WakeupPickMode): void {
    const picking = mode !== "off";
    const renderer = record.cell.chart?.renderer as
      | {
          supports?: (k: string) => boolean;
          set?: (k: string, v: unknown) => void;
        }
      | undefined;
    if (typeof renderer?.set === "function") {
      if (typeof renderer.supports !== "function" || renderer.supports("drawingsInteractive")) {
        try {
          renderer.set("drawingsInteractive", !picking);
        } catch {
          // Ignore on mock renderers
        }
      }
      if (typeof renderer.supports !== "function" || renderer.supports("crosshairOverride")) {
        try {
          renderer.set(
            "crosshairOverride",
            picking
              ? {
                  vertical: true,
                  horizontal: false,
                  color: "#38bdf8",
                  style: "dashed",
                }
              : null,
          );
        } catch {
          // Ignore on mock renderers
        }
      }
    }
    try {
      record.cell.host?.classList?.toggle("is-wakeup-picking", picking);
      record.cell.host?.classList?.toggle("is-range-picking", mode === "range");
    } catch {
      // Ignore on mock hosts
    }
  }

  private syncWakeupHighlightsToSelection(): void {
    const activeSelection = this.wakeupSelection;
    const range =
      activeSelection &&
      (activeSelection.anchor.kind === "single_bar" ||
        activeSelection.anchor.kind === "bar_range")
        ? {
            from: activeSelection.anchor.startTs,
            to: activeSelection.anchor.endTs,
          }
        : null;

    for (const binding of this.cellBindings.values()) {
      if (range && binding.cell.id === activeSelection?.cellId) {
        this.applyWakeupHighlight(binding, range);
      } else {
        this.applyWakeupHighlight(binding, null);
      }
    }
  }

  subscribeWakeupPickMode(listener: (mode: WakeupPickMode) => void): () => void {
    this.wakeupPickModeListeners.add(listener);
    listener(this.wakeupPickMode);
    return () => {
      this.wakeupPickModeListeners.delete(listener);
    };
  }

  clearWakeupSelection(): void {
    this.rangePickAnchorTs = null;
    this.rangePickAnchorCellId = null;
    this.updateWakeupSelection(null);
    for (const binding of this.cellBindings.values()) {
      this.applyWakeupHighlight(binding, null);
    }
  }

  setChartWakeupSelection(selection: ChartWakeupSelection | null): void {
    this.rangePickAnchorTs = null;
    this.rangePickAnchorCellId = null;
    this.updateWakeupSelection(selection);
    this.syncWakeupHighlightsToSelection();
  }

  selectBar(ts: number, cellId?: string): ChartWakeupSelection | null {
    const binding = this.resolveCellBinding(cellId);
    if (!binding || binding.readOnly || this.snapshotReplayState.active) {
      return null;
    }
    return this.selectBarInCell(binding, ts);
  }

  selectBarRange(startTs: number, endTs: number, cellId?: string): ChartWakeupSelection | null {
    const binding = this.resolveCellBinding(cellId);
    if (!binding || binding.readOnly || this.snapshotReplayState.active) {
      return null;
    }
    return this.selectBarRangeInCell(binding, startTs, endTs);
  }

  getCellOverlaySnapshot(cellId?: string): CellOverlaySnapshot | null {
    const binding = this.resolveCellBinding(cellId);
    if (!binding) return null;
    return {
      cellId: binding.cell.id,
      overlays: binding.visibleEditableOverlays,
      instrumentId: binding.instrumentId,
      timeframe: binding.timeframe,
      displayOverlays: binding.displayOverlays,
      clusters: binding.readOnly ? this.activeSnapshotPayload?.aggregatedSignals : binding.clusters,
      cutoffTs: binding.readOnly ? this.snapshotReplayState.snapshot?.cutoffTs : binding.barReplayCutoffTs,
      selectedOverlayIds: binding.selectedOverlayIds,
    };
  }

  subscribeCellOverlays(listener: (cellId: string) => void): () => void {
    this.cellOverlayListeners.add(listener);
    return () => {
      this.cellOverlayListeners.delete(listener);
    };
  }

  private notifyCellOverlayListeners(cellId: string): void {
    for (const listener of this.cellOverlayListeners) {
      listener(cellId);
    }
  }

  selectOverlayById(overlayId: string, cellId?: string): ChartWakeupSelection | null {
    const binding = this.resolveCellBinding(cellId);
    if (!binding || binding.readOnly || this.snapshotReplayState.active) {
      return null;
    }
    binding.drawingBridge.selectOverlay(overlayId);
    return this.selectOverlayInCell(binding, overlayId);
  }

  private resolveCellBinding(cellId?: string): CellBindingRecord | undefined {
    if (cellId) {
      return this.cellBindings.get(cellId);
    }
    const activeId = this.ws.active?.id;
    if (activeId && this.cellBindings.has(activeId)) {
      return this.cellBindings.get(activeId);
    }
    return this.cellBindings.values().next().value;
  }

  subscribeSnapshotReplay(listener: (state: SnapshotReplayState) => void): () => void {
    this.snapshotListeners.add(listener);
    listener(this.snapshotReplayState);
    return () => {
      this.snapshotListeners.delete(listener);
    };
  }

  private isSnapshotLifecycleBusy(): boolean {
    return (
      this.snapshotReplayState.active ||
      this.pendingSnapshotReplay !== null ||
      this.inFlightEnterCleanups.size > 0 ||
      this.activeExitReplay !== null ||
      this.snapshotReplayState.phase === "entering" ||
      this.snapshotReplayState.phase === "exiting"
    );
  }

  async startBarReplay(opts: WorkspaceReplayStartOptions): Promise<StartBarReplayResult> {
    if (
      this.isSnapshotLifecycleBusy() ||
      this.backtestReplayReport !== null ||
      this.replayExitFailedLock ||
      (this.externalReplayLocked && !this.ws.replay?.state?.active)
    ) {
      this.notifyWorkspaceReplayBlocked();
      return { started: false, blockedReason: "snapshot_replay_active" };
    }
    await this.ws.replay.start(opts);
    return { started: true };
  }

  setExternalReplayLocked(locked: boolean): void {
    if (this.destroyed || this.externalReplayLocked === locked) return;
    this.externalReplayLocked = locked;
    if (locked) {
      this.replayTransitionEpoch += 1;
    }
    this.syncAllDrawingsReadOnly();
  }

  private isWorkspaceReplayLocked(): boolean {
    return (
      this.isSnapshotLifecycleBusy() ||
      this.backtestReplayReport !== null ||
      Boolean(this.ws.replay?.state?.active) ||
      this.replayExitFailedLock ||
      this.externalReplayLocked
    );
  }

  private isCellWriteLocked(record: CellBindingRecord): boolean {
    return (
      record.readOnly ||
      record.barReplayActive ||
      record.barReplayCursorTs !== null ||
      Boolean(record.cell.chart.replay?.state.active) ||
      this.isWorkspaceReplayLocked()
    );
  }

  private syncDrawingReadOnly(record: CellBindingRecord): void {
    record.drawingBridge.setReadOnly(this.isCellWriteLocked(record));
  }

  private syncAllDrawingsReadOnly(): void {
    for (const binding of this.cellBindings.values()) {
      this.syncDrawingReadOnly(binding);
    }
  }

  enterBacktestTradeReplay(report: BacktestReport, cellId?: string): void {
    if (this.destroyed) return;
    const target = this.resolveTargetCell(cellId);
    if (!target) return;
    const targetBinding = this.cellBindings.get(target.id);
    if (
      targetBinding &&
      (targetBinding.instrumentId !== report.instrumentId ||
        targetBinding.timeframe !== report.timeframe)
    ) {
      const msgText =
        this.locale === "zh-CN"
          ? `回测报告与当前图表标的/周期不匹配：${report.instrumentId} (${report.timeframe}) ≠ ${targetBinding.instrumentId} (${targetBinding.timeframe})`
          : `Backtest report mismatch: ${report.instrumentId} (${report.timeframe}) ≠ ${targetBinding.instrumentId} (${targetBinding.timeframe})`;
      this.ws.toast?.(msgText, "error");
      this.reportError(new Error(msgText));
      return;
    }
    this.replayTransitionEpoch += 1;
    if (this.isSnapshotLifecycleBusy()) {
      void this.exitSnapshotReplay().catch((error) => {
        this.replayExitFailedLock = true;
        this.syncAllDrawingsReadOnly();
        this.reportError(error);
      });
    }
    if (this.ws.replay.state.active) {
      this.ws.replay.stop();
    }
    if (this.backtestReplayCellId && this.backtestReplayCellId !== target.id) {
      this.projectionController.setBacktestTradeReplay(this.backtestReplayCellId, null);
    }
    this.backtestReplayCellId = target.id;
    this.backtestReplayReport = report;
    this.projectionController.setBacktestTradeReplay(target.id, report);
    this.syncAllDrawingsReadOnly();
    for (const binding of this.cellBindings.values()) {
      this.syncBindingOverlays(binding);
    }
  }

  exitBacktestTradeReplay(): void {
    this.replayTransitionEpoch += 1;
    if (this.backtestReplayCellId) {
      this.projectionController.setBacktestTradeReplay(this.backtestReplayCellId, null);
    }
    this.backtestReplayCellId = null;
    this.backtestReplayReport = null;
    this.syncAllDrawingsReadOnly();
    for (const binding of this.cellBindings.values()) {
      this.syncBindingOverlays(binding);
    }
  }

  setActiveExecutionRounds(rounds: readonly PositionRound[], cellId?: string): void {
    const target = this.resolveTargetCell(cellId);
    if (target) {
      this.projectionController.setActiveExecutionRounds(target.id, rounds);
    } else {
      for (const id of this.cellBindings.keys()) {
        this.projectionController.setActiveExecutionRounds(id, rounds);
      }
    }
  }

  subscribeTrajectoryMarkClick(listener: (event: MarkClickEvent) => void): () => void {
    this.trajectoryMarkClickListeners.add(listener);
    return () => {
      this.trajectoryMarkClickListeners.delete(listener);
    };
  }

  setTrajectoryMarks(
    marks: readonly TimelineMark[],
    groups: readonly MarkGroup[],
    groupVisibility: Readonly<Record<string, boolean>> = {},
  ): void {
    this.trajectoryMarks = [...marks];
    this.trajectoryMarkGroups = [...groups];
    this.trajectoryGroupVisibility = { ...groupVisibility };
    for (const binding of this.cellBindings.values()) {
      this.applyTrajectoryMarksToCell(binding);
    }
  }

  setTrajectoryGroupVisible(groupId: string, visible: boolean): void {
    this.trajectoryGroupVisibility = {
      ...this.trajectoryGroupVisibility,
      [groupId]: visible,
    };
    for (const binding of this.cellBindings.values()) {
      const marksApi = binding.cell.chart.marks;
      if (!marksApi || marksApi.supported === false) continue;
      try {
        marksApi.setGroupVisible(groupId, visible);
      } catch {
        // Ignore mock charts without marks feature
      }
    }
  }

  setTrajectoryOverlay(
    backgrounds: readonly Background[],
    priceLines: readonly PriceLine[],
    cellId?: string,
  ): void {
    this.trajectoryBackgrounds = [...backgrounds];
    this.trajectoryPriceLines = [...priceLines];
    const target = cellId ? this.resolveTargetCell(cellId) : null;
    if (target) {
      this.projectionController.setTrajectoryOverlay(target.id, backgrounds, priceLines);
    } else {
      for (const id of this.cellBindings.keys()) {
        this.projectionController.setTrajectoryOverlay(id, backgrounds, priceLines);
      }
    }
  }

  setGhostSetupDrawing(drawing: SerializedDrawing | null, cellId?: string): void {
    this.removeActiveGhostSetupDrawing();
    this.activeGhostSetupDrawing = drawing ? { ...drawing } : null;
    if (!drawing) return;
    const target = this.resolveTargetCell(cellId);
    if (!target) return;
    this.applyGhostSetupDrawingToCell(target, drawing);
  }

  getVisibleRange(cellId?: string): { readonly from: number; readonly to: number } | null {
    const target = this.resolveTargetCell(cellId);
    const chart = target?.chart;
    if (!chart) return null;
    const maybeGet = chart as unknown as {
      getVisibleRange?: () => { from: number; to: number } | null;
    };
    if (typeof maybeGet.getVisibleRange !== "function") return null;
    try {
      const range = maybeGet.getVisibleRange();
      if (
        range &&
        Number.isFinite(range.from) &&
        Number.isFinite(range.to) &&
        range.to > range.from
      ) {
        return { from: range.from, to: range.to };
      }
    } catch {
      return null;
    }
    return null;
  }

  centerOnTimestamp(ts: number, spanMs = 24 * 3_600_000, cellId?: string): void {
    const target = this.resolveTargetCell(cellId);
    const chart = target?.chart;
    if (!chart || typeof chart.setVisibleRange !== "function" || !Number.isFinite(ts)) {
      return;
    }
    const half = Math.max(Math.floor(spanMs / 2), 60_000);
    chart.setVisibleRange({
      from: Math.max(0, Math.round(ts - half)),
      to: Math.round(ts + half),
    });
  }

  private applyTrajectoryMarksToCell(record: CellBindingRecord): void {
    const marksApi = record.cell.chart.marks;
    if (!marksApi) return;
    try {
      for (const group of this.trajectoryMarkGroups) {
        marksApi.defineGroup(group);
      }
      const existing = typeof marksApi.all === "function" ? marksApi.all() : [];
      const preserved = existing.filter(
        (m) => !isAgentTrajectoryGroupId(m.group) && !isGhostSetupDrawingId(m.id),
      );
      if (typeof marksApi.set === "function") {
        marksApi.set([...preserved, ...this.trajectoryMarks]);
      } else {
        for (const m of this.trajectoryMarks) {
          marksApi.add(m);
        }
      }
      if (marksApi.supported !== false && typeof marksApi.setGroupVisible === "function") {
        for (const [groupId, visible] of Object.entries(this.trajectoryGroupVisibility)) {
          marksApi.setGroupVisible(groupId, visible);
        }
      }
    } catch {
      // Ignore mock chart marks failures
    }
  }

  private removeActiveGhostSetupDrawing(): void {
    const prevCellId = this.activeGhostSetupCellId;
    this.activeGhostSetupCellId = null;
    this.activeGhostSetupDrawingId = null;
    if (!prevCellId) return;
    const binding = this.cellBindings.get(prevCellId);
    binding?.drawingBridge.setGhostSetupDrawing(null);
  }

  private applyGhostSetupDrawingToCell(
    cell: VelaWorkspaceCellLike,
    drawing: SerializedDrawing,
  ): void {
    const binding = this.cellBindings.get(cell.id);
    if (!binding) return;
    const addedId = binding.drawingBridge.setGhostSetupDrawing(drawing);
    this.activeGhostSetupCellId = cell.id;
    this.activeGhostSetupDrawingId = addedId;
  }

  private captureSnapshotProjection(): SnapshotProjection {
    return {
      payload: this.activeSnapshotPayload,
      overlays: this.activeSnapshotOverlays,
      trigger: this.activeSnapshotTriggerOverlay,
      highlight: this.activeSnapshotHighlightRange,
    };
  }

  private resolveCellHostElement(record: CellBindingRecord): HTMLElement | null {
    return (
      record.cell.host ??
      (record.cell.chart as { readonly container?: HTMLElement } | undefined)?.container ??
      null
    );
  }

  private setCellChartOcclusion(record: CellBindingRecord, reason: string | null): void {
    const host = this.resolveCellHostElement(record);
    if (reason === null) {
      if (record.occludedMaskEl) {
        record.occludedMaskEl.remove();
        record.occludedMaskEl = null;
      }
      if (host) {
        host.removeAttribute("data-snapshot-occluded");
        host.removeAttribute("data-snapshot-occlusion-error");
        for (const el of Array.from(
          host.querySelectorAll('[data-snapshot-hidden-by-occlusion="true"]'),
        )) {
          const prevVisibility = el.getAttribute("data-prev-visibility") ?? "";
          (el as HTMLElement).style.visibility = prevVisibility;
          el.removeAttribute("data-prev-visibility");
          el.removeAttribute("data-snapshot-hidden-by-occlusion");
        }
        for (const mask of Array.from(
          host.querySelectorAll('[data-testid="vela-snapshot-occlusion-mask"]'),
        )) {
          mask.remove();
        }
      }
      return;
    }

    if (!host || typeof document === "undefined") {
      return;
    }

    host.setAttribute("data-snapshot-occluded", "true");
    host.setAttribute("data-snapshot-occlusion-error", reason);
    if (!host.style.position) {
      host.style.position = "relative";
    }

    for (const child of Array.from(host.children)) {
      if (
        child === record.occludedMaskEl ||
        child.getAttribute("data-testid") === "vela-snapshot-occlusion-mask" ||
        child.getAttribute("data-vela-screenshot") === "1"
      ) {
        continue;
      }
      if (child.getAttribute("data-snapshot-hidden-by-occlusion") !== "true") {
        const htmlChild = child as HTMLElement;
        htmlChild.setAttribute("data-prev-visibility", htmlChild.style?.visibility ?? "");
        htmlChild.setAttribute("data-snapshot-hidden-by-occlusion", "true");
        if (htmlChild.style) {
          htmlChild.style.visibility = "hidden";
        }
      }
    }

    let mask = record.occludedMaskEl;
    if (!mask) {
      const existing = host.querySelector('[data-testid="vela-snapshot-occlusion-mask"]');
      mask = existing instanceof HTMLElement ? existing : document.createElement("div");
      mask.setAttribute("data-testid", "vela-snapshot-occlusion-mask");
      mask.setAttribute("role", "alert");
      mask.className = "vela-snapshot-occlusion-mask";
      mask.style.cssText =
        "position: absolute; inset: 0; z-index: 50; display: flex; align-items: center; justify-content: center; padding: 16px; text-align: center; background: var(--vela-surface, #0b0e14); color: var(--vela-fg, #e2e8f0); font-size: 12px; line-height: 1.5; pointer-events: auto;";
      record.occludedMaskEl = mask;
    }
    mask.textContent = reason;
    if (mask.parentElement !== host) {
      host.appendChild(mask);
    }
  }

  private reportSnapshotOcclusionError(message: string, cause?: unknown): void {
    const err = new Error(message);
    if (cause !== undefined) {
      (err as Error & { cause?: unknown }).cause = cause;
    }
    if (this.onError) {
      this.reportError(err);
    } else {
      this.ws.toast?.(message, "error");
    }
  }

  // Both a failed snapshot switch and a failed live exit can leave Vela on a
  // different market. Reinstate the committed offline data (or seal/occlude) before publishing active.
  private async restoreOfflineSnapshot(
    binding: CellBindingRecord,
    state: SnapshotReplayState,
    saved: SnapshotProjection,
    ownsCell: () => boolean,
  ): Promise<{
    readonly status: "restored" | "sealed" | "occluded" | "aborted";
    readonly errorMessage?: string;
  }> {
    const { id, chart } = binding.cell;
    const current = () => !this.destroyed && this.cellBindings.get(id) === binding && ownsCell();
    if (!current()) return { status: "aborted" };

    const snapshotId = saved.payload?.snapshot.snapshotId ?? state.snapshotId ?? null;
    const instrumentId = saved.payload?.snapshot.instrumentId ?? binding.instrumentId;
    const timeframe = saved.payload?.snapshot.timeframe ?? binding.timeframe;
    const market = {
      symbol: instrumentId,
      timeframe: toWorkspaceTimeframe(timeframe),
      force: true,
    };
    const sortedBars = saved.payload
      ? [...saved.payload.bars].sort((a, b) => a.tsEvent - b.tsEvent)
      : [];
    let sealed = saved.payload === null;
    let sealFailed = false;
    let sealErr: unknown = undefined;
    const prevApplying = Boolean(binding.applyingSnapshotMarket);
    binding.applyingSnapshotMarket = true;
    try {
      if (saved.payload !== null) {
        try {
          await chart.setMarket?.({ ...market, data: normalizeOhlcvBars(sortedBars) });
        } catch {
          if (!current()) return { status: "aborted" };
          sealed = true;
        }
      }
      if (sealed) {
        // Never let an empty recovery request fall through to the live provider.
        try {
          await chart.setMarket?.({ ...market, data: [] });
        } catch (err) {
          sealFailed = true;
          sealErr = err;
        }
      }
    } finally {
      binding.applyingSnapshotMarket = prevApplying;
    }
    if (!current()) return { status: "aborted" };

    if (!sealed && saved.payload !== null) {
      this.setCellChartOcclusion(binding, null);
      binding.instrumentId = instrumentId;
      binding.timeframe = timeframe;
      binding.bars = sortedBars;
      binding.fallbackEndTs = sortedBars[sortedBars.length - 1]?.tsEvent;
      binding.derivatives = saved.payload.derivatives ?? [];
      binding.projectedOverlays = [];
      binding.readOnly = true;
      binding.drawingBridge.setReadOnly(true);
      this.lockCellNavigation(binding);
      this.activeSnapshotTriggerOverlay = saved.trigger;
      this.activeSnapshotOverlays = saved.overlays;
      this.activeSnapshotPayload = saved.payload;
      this.activeSnapshotHighlightRange = saved.highlight;
      this.projectionController.setChartReadOnly(id, true, this.activeSnapshotHighlightRange);
      this.projectionController.syncChartState(
        id,
        {
          ...saved.payload,
          overlays: capDormantBoxOverlays(
            filterChartOverlays(this.activeSnapshotOverlays, this.overlayFilter, timeframe),
          ),
        },
        { overlaysFiltered: true },
      );
      this.projectionController.syncMarketData(id, {
        bars: sortedBars,
        spotBars: undefined,
        timeframe,
        contractType: resolveContractTypeForSymbol(instrumentId, this.instruments),
        derivatives: binding.derivatives,
      });
      this.syncBindingOverlays(binding);
      if (!saved.trigger) this.clearTriggerTimelineMark(chart, saved.payload.snapshot.snapshotId);
      else {
        this.applyTriggerTimelineMark(
          chart,
          saved.payload.snapshot.snapshotId,
          state.triggerBarTs,
          state.triggerLabel,
        );
      }
      return { status: "restored" };
    }

    const emptyPayload: SnapshotReplayPayload | null = saved.payload
      ? {
          ...saved.payload,
          bars: [],
          derivatives: [],
          seriesByPlugin: {},
          seriesMetaByPlugin: {},
          overlays: [],
          signals: [],
          instances: [],
          seriesByInstance: {},
        }
      : null;
    binding.instrumentId = instrumentId;
    binding.timeframe = timeframe;
    binding.bars = [];
    binding.fallbackEndTs = undefined;
    binding.derivatives = [];
    binding.projectedOverlays = [];
    binding.readOnly = true;
    binding.drawingBridge.setReadOnly(true);
    this.lockCellNavigation(binding);
    this.activeSnapshotTriggerOverlay = null;
    this.activeSnapshotOverlays = [];
    this.activeSnapshotPayload = emptyPayload;
    this.activeSnapshotHighlightRange = null;
    this.projectionController.setChartReadOnly(id, true, null);
    if (emptyPayload) {
      this.projectionController.syncChartState(
        id,
        { ...emptyPayload, overlays: [] },
        { overlaysFiltered: true },
      );
    }
    this.projectionController.syncMarketData(id, {
      bars: [],
      spotBars: undefined,
      timeframe,
      contractType: resolveContractTypeForSymbol(instrumentId, this.instruments),
      derivatives: [],
    });
    this.syncBindingOverlays(binding, []);
    this.clearTriggerTimelineMark(chart, snapshotId);

    if (!sealFailed) {
      this.setCellChartOcclusion(binding, null);
      return { status: "sealed" };
    }

    const detail = sealErr instanceof Error ? sealErr.message : String(sealErr ?? "unknown error");
    const targetLabel = snapshotId ?? state.snapshotId ?? binding.instrumentId;
    const errorMessage =
      this.locale === "zh-CN"
        ? `快照 ${targetLabel} 恢复失败且离线空封闭失败，已遮蔽图表以防展示过期数据：${detail}`
        : `Snapshot ${targetLabel} recovery and empty offline seal failed; chart occluded to prevent stale display: ${detail}`;
    this.setCellChartOcclusion(binding, errorMessage);
    this.reportSnapshotOcclusionError(errorMessage, sealErr);
    return { status: "occluded", errorMessage };
  }

  async enterSnapshotReplay(
    snapshotId: string,
    options: EnterSnapshotReplayOptions = {},
  ): Promise<SnapshotReplayState> {
    if (this.destroyed) {
      throw new Error("VelaCellBridgeCoordinator has been destroyed");
    }
    if (!this.gatewayClient.replaySnapshot) {
      throw new Error("GatewayClient does not support replaySnapshot()");
    }
    if (this.ws.replay.state.active && options.ifBarReplayActive === "reject") {
      throw new Error(
        "Workspace bar replay is active; exit bar replay before entering Snapshot Chart Replay",
      );
    }

    const targetCell = this.resolveTargetCell(options.cellId);
    if (!targetCell) {
      throw new Error("No live workspace cell available for Snapshot Chart Replay");
    }
    const binding = this.cellBindings.get(targetCell.id) ?? this.bindCell(targetCell);

    if (this.backtestReplayReport) {
      this.exitBacktestTradeReplay();
    }
    if (this.ws.replay.state.active) {
      this.ws.replay.stop();
    }

    const epoch = ++this.snapshotReplayEpoch;
    this.replayTransitionEpoch += 1;
    const rollbackBaseState =
      this.lastStableSnapshotState.active &&
      this.lastStableSnapshotState.cellId !== null &&
      this.cellBindings.has(this.lastStableSnapshotState.cellId)
        ? this.lastStableSnapshotState
        : INITIAL_SNAPSHOT_REPLAY_STATE;
    if (!rollbackBaseState.active && this.lastStableSnapshotState.active) {
      this.lastStableSnapshotState = INITIAL_SNAPSHOT_REPLAY_STATE;
    }
    this.pendingSnapshotReplay = { epoch, cellId: targetCell.id, snapshotId };
    this.updateSnapshotReplayState({
      ...(rollbackBaseState.active ? rollbackBaseState : INITIAL_SNAPSHOT_REPLAY_STATE),
      phase: "entering",
    });

    try {
      let payload: SnapshotReplayPayload;
      try {
        payload = await this.gatewayClient.replaySnapshot(snapshotId);
      } catch (error) {
        const priorCleanup = this.inFlightEnterCleanups.get(targetCell.id);
        if (priorCleanup && priorCleanup.epoch < epoch) {
          await priorCleanup.promise;
        }
        if (!this.destroyed && this.snapshotReplayEpoch === epoch) {
          this.lastStableSnapshotState = rollbackBaseState;
          this.updateSnapshotReplayState(rollbackBaseState);
        }
        throw error;
      }

      const priorCleanup = this.inFlightEnterCleanups.get(targetCell.id);
      if (priorCleanup && priorCleanup.epoch < epoch) {
        await priorCleanup.promise;
      }

      if (
        this.destroyed ||
        this.snapshotReplayEpoch !== epoch ||
        this.cellBindings.get(targetCell.id) !== binding
      ) {
        return this.snapshotReplayState;
      }

      if (this.ws.replay.state.active) {
        if (options.ifBarReplayActive === "reject") {
          const remainingCleanup = this.inFlightEnterCleanups.get(targetCell.id);
          if (remainingCleanup && remainingCleanup.epoch < epoch) {
            await remainingCleanup.promise;
          }
          if (!this.destroyed && this.snapshotReplayEpoch === epoch) {
            this.lastStableSnapshotState = rollbackBaseState;
            this.updateSnapshotReplayState(rollbackBaseState);
          }
          throw new Error(
            "Workspace bar replay is active; exit bar replay before entering Snapshot Chart Replay",
          );
        }
        this.ws.replay.stop();
      }

      this.clearLiveSyncTimer(binding);

      let activeRollbackBaseState = rollbackBaseState;
      // If switching directly from one snapshot to another on the same cell, keep original live context.
      // If moving from cell A's snapshot to cell B's snapshot, exit cell A first without bumping epoch.
      if (this.snapshotReplayState.active && this.snapshotReplayState.cellId !== targetCell.id) {
        await this.exitSnapshotReplayInternal(true);
        if (
          this.destroyed ||
          this.snapshotReplayEpoch !== epoch ||
          this.cellBindings.get(targetCell.id) !== binding
        ) {
          return this.snapshotReplayState;
        }
        activeRollbackBaseState = INITIAL_SNAPSHOT_REPLAY_STATE;
        this.lastStableSnapshotState = INITIAL_SNAPSHOT_REPLAY_STATE;
      }

      const preservingExistingSnapshotCell =
        activeRollbackBaseState.active && activeRollbackBaseState.cellId === targetCell.id;
      const previousProjection = this.captureSnapshotProjection();
      const prevReadOnly = binding.readOnly;
      const prevInstrumentId = binding.instrumentId;
      const prevTimeframe = binding.timeframe;
      const prevSymbol = targetCell.symbol;
      const prevVelaTf = targetCell.timeframe;
      const prevBars = binding.bars;
      const prevFallbackEndTs = binding.fallbackEndTs;
      const prevDerivatives = binding.derivatives;
      const prevBarReplayActive = binding.barReplayActive;
      const prevBarReplayCursorTs = binding.barReplayCursorTs;
      const prevBarReplayCutoffTs = binding.barReplayCutoffTs;

      const previousContext: SnapshotReplayPreviousContext =
        preservingExistingSnapshotCell && activeRollbackBaseState.previousContext
          ? activeRollbackBaseState.previousContext
          : {
              cellId: targetCell.id,
              symbol: prevSymbol,
              timeframe: prevVelaTf,
              instrumentId: binding.instrumentId,
            };

      const sortedBars = [...payload.bars].sort((a, b) => a.tsEvent - b.tsEvent);
      const markerBar = resolveReplayMarkerBar(sortedBars, options.triggerMeta?.triggerTs);
      const triggerInfo = buildTriggerOverlay(payload, markerBar, options.triggerMeta);
      const highlightBarRange =
        triggerInfo.triggerBarTs !== null
          ? {
              from: triggerInfo.triggerBarTs,
              to: expectedBarCloseTs(triggerInfo.triggerBarTs, payload.snapshot.timeframe),
            }
          : null;

      let enteredReadOnly = false;
      let enteredSavedIndicators = false;
      let navLocked = false;
      let marketTouched = false;
      let rolledBack = false;

      let resolveEnterCleanup: (() => void) | null = null;
      const enterCleanupPromise = new Promise<void>((resolve) => {
        resolveEnterCleanup = resolve;
      });
      const enterCleanupToken = {
        epoch,
        cellId: targetCell.id,
        promise: enterCleanupPromise,
      };
      this.cellTakeoverEpochs.set(targetCell.id, epoch);
      this.inFlightEnterCleanups.set(targetCell.id, enterCleanupToken);
      const releaseEnterCleanup = (): void => {
        if (this.inFlightEnterCleanups.get(targetCell.id) === enterCleanupToken) {
          this.inFlightEnterCleanups.delete(targetCell.id);
        }
        if (resolveEnterCleanup) {
          const fn = resolveEnterCleanup;
          resolveEnterCleanup = null;
          fn();
        }
      };

      const rollbackEnterAttempt = async (restoreState: boolean): Promise<void> => {
        if (rolledBack) return;
        rolledBack = true;
        binding.applyingSnapshotMarket = false;

        if (
          !restoreState &&
          preservingExistingSnapshotCell &&
          (this.exitingCellEpochs.get(targetCell.id) ?? 0) > epoch
        ) {
          this.clearTriggerTimelineMark(binding.cell.chart, payload.snapshot.snapshotId);
          return;
        }

        const sameCellTakenOver =
          !restoreState &&
          ((this.cellTakeoverEpochs.get(targetCell.id) ?? 0) > epoch ||
            (this.snapshotReplayState.active &&
              this.snapshotReplayState.phase === "active" &&
              this.snapshotReplayState.cellId === targetCell.id &&
              this.snapshotReplayEpoch > epoch &&
              !this.exitingCellEpochs.has(targetCell.id)));
        if (sameCellTakenOver || this.cellBindings.get(targetCell.id) !== binding) {
          return;
        }

        if (!preservingExistingSnapshotCell) {
          this.clearTriggerTimelineMark(binding.cell.chart, payload.snapshot.snapshotId);
          if (navLocked) {
            this.unlockCellNavigation(binding);
          }
          if (marketTouched && !this.destroyed && typeof targetCell.chart.setMarket === "function") {
            binding.applyingSnapshotMarket = true;
            try {
              await targetCell.chart.setMarket({
                symbol: prevSymbol,
                timeframe: prevVelaTf,
                force: true,
              });
            } catch {
              // Best-effort market rollback
            } finally {
              binding.applyingSnapshotMarket = false;
            }
          }
          this.resetCellSyncState(binding);
          binding.instrumentId = prevInstrumentId;
          binding.timeframe = prevTimeframe;
          binding.bars = prevBars;
          binding.fallbackEndTs = prevFallbackEndTs;
          binding.derivatives = prevDerivatives;
          binding.barReplayActive = prevBarReplayActive;
          binding.barReplayCursorTs = prevBarReplayCursorTs;
          binding.barReplayCutoffTs = prevBarReplayCutoffTs;
          if (enteredSavedIndicators) {
            this.projectionController.runWithSyncGuard(targetCell.id, () => {
              this.restoreLiveIndicators(binding);
              this.restorePo3ForCell(binding);
            });
          } else {
            this.projectionController.runWithSyncGuard(targetCell.id, () => {
              this.restorePo3ForCell(binding);
            });
          }
          binding.readOnly = prevReadOnly;
          this.syncAllDrawingsReadOnly();
          if (enteredReadOnly) {
            this.projectionController.setChartReadOnly(targetCell.id, prevReadOnly, null);
          }
          this.projectionController.setChartBarReplayCursor(targetCell.id, prevBarReplayCursorTs);
        } else {
          this.clearTriggerTimelineMark(binding.cell.chart, payload.snapshot.snapshotId);
          const outcome = await this.restoreOfflineSnapshot(
            binding, activeRollbackBaseState, previousProjection,
            () => this.cellTakeoverEpochs.get(targetCell.id) === epoch,
          );
          if (outcome.status === "aborted") return;
          if (restoreState && !this.destroyed && this.snapshotReplayEpoch === epoch) {
            const restoredState =
              outcome.status === "occluded" && outcome.errorMessage
                ? withSnapshotOcclusion(activeRollbackBaseState, outcome.errorMessage)
                : withoutSnapshotOcclusion({
                    ...activeRollbackBaseState,
                    active: true,
                    phase: "active" as const,
                  });
            this.lastStableSnapshotState = restoredState;
            this.updateSnapshotReplayState(restoredState);
          }
          return;
        }

        if (restoreState && !this.destroyed && this.snapshotReplayEpoch === epoch) {
          if (!preservingExistingSnapshotCell) {
            this.activeSnapshotTriggerOverlay = previousProjection.trigger;
            this.activeSnapshotOverlays = previousProjection.overlays;
            this.activeSnapshotPayload = previousProjection.payload;
            this.activeSnapshotHighlightRange = previousProjection.highlight;
          }
          const restoredState = preservingExistingSnapshotCell
            ? { ...activeRollbackBaseState, active: true, phase: "active" as const }
            : activeRollbackBaseState;
          this.lastStableSnapshotState = restoredState;
          this.updateSnapshotReplayState(restoredState);
        }
      };

      try {
        this.resetCellSyncState(binding);
        binding.readOnly = true;
        binding.barReplayActive = false;
        binding.barReplayCursorTs = null;
        binding.barReplayCutoffTs = null;
        this.syncAllDrawingsReadOnly();
        this.lockCellNavigation(binding);
        navLocked = true;

        // Mark chart read-only BEFORE clearing live indicators so indicator:removed / visibility
        // never push live config edits to the gateway.
        this.projectionController.setChartBarReplayCursor(targetCell.id, null);
        this.projectionController.setChartReadOnly(targetCell.id, true, highlightBarRange);
        enteredReadOnly = true;

        if (!preservingExistingSnapshotCell) {
          if (binding.savedLiveIndicators === undefined) {
            this.projectionController.runWithSyncGuard(targetCell.id, () => {
              this.hidePo3ForCell(binding);
              binding.savedLiveIndicators = this.captureAndClearLiveIndicators(
                targetCell.chart,
                binding.savedPo3Visibility,
              );
            });
          }
          enteredSavedIndicators = true;
        }

        const snapshotVelaTf = toWorkspaceTimeframe(payload.snapshot.timeframe);
        const snapshotOhlcv = normalizeOhlcvBars(sortedBars);

        binding.applyingSnapshotMarket = true;
        try {
          if (typeof targetCell.chart.setMarket === "function") {
            marketTouched = true;
            await targetCell.chart.setMarket({
              symbol: payload.snapshot.instrumentId,
              timeframe: snapshotVelaTf,
              data: snapshotOhlcv,
              force: true,
            });
          }
        } finally {
          binding.applyingSnapshotMarket = false;
        }

        if (
          this.destroyed ||
          this.snapshotReplayEpoch !== epoch ||
          this.cellBindings.get(targetCell.id) !== binding
        ) {
          await rollbackEnterAttempt(false);
          return this.snapshotReplayState;
        }

        if (marketTouched) {
          this.setCellChartOcclusion(binding, null);
        }

        if (this.ws.replay.state.active) {
          if (options.ifBarReplayActive === "reject") {
            throw new Error(
              "Workspace bar replay is active; exit bar replay before entering Snapshot Chart Replay",
            );
          }
          this.ws.replay.stop();
        }

        const nextTriggerOverlay = triggerInfo.overlay;
        const nextSnapshotOverlays = triggerInfo.overlay
          ? [...payload.overlays, triggerInfo.overlay]
          : [...payload.overlays];

        binding.instrumentId = payload.snapshot.instrumentId;
        binding.timeframe = payload.snapshot.timeframe;
        binding.bars = sortedBars;
        binding.fallbackEndTs = sortedBars[sortedBars.length - 1]?.tsEvent;
        binding.derivatives = payload.derivatives ?? [];

        this.projectionController.syncChartState(
          targetCell.id,
          {
            ...payload,
            overlays: capDormantBoxOverlays(
              filterChartOverlays(nextSnapshotOverlays, this.overlayFilter, binding.timeframe),
            ),
          },
          { overlaysFiltered: true },
        );
        this.projectionController.syncMarketData(targetCell.id, {
          bars: sortedBars,
          spotBars: undefined,
          timeframe: payload.snapshot.timeframe,
          contractType: resolveContractTypeForSymbol(payload.snapshot.instrumentId, this.instruments),
          derivatives: binding.derivatives,
          ...(payload.marketDataSeries !== undefined
            ? { marketDataSeries: payload.marketDataSeries }
            : {}),
        });

        this.syncBindingOverlays(binding, nextSnapshotOverlays, payload.snapshot.cutoffTs);

        if (
          this.destroyed ||
          this.snapshotReplayEpoch !== epoch ||
          this.cellBindings.get(targetCell.id) !== binding
        ) {
          await rollbackEnterAttempt(false);
          return this.snapshotReplayState;
        }

        if (marketTouched) {
          this.setCellChartOcclusion(binding, null);
        }

        const nextActiveState: SnapshotReplayState = {
          active: true,
          phase: "active",
          cellId: targetCell.id,
          snapshotId: payload.snapshot.snapshotId,
          snapshot: payload.snapshot,
          parameterSource: payload.parameterSource,
          pluginContext: payload.snapshot.pluginContext ?? [],
          pluginWarnings: payload.pluginWarnings ?? [],
          triggerBarTs: triggerInfo.triggerBarTs,
          triggerPrice: triggerInfo.triggerPrice,
          triggerLabel: triggerInfo.triggerLabel,
          locked: true,
          previousContext,
          climateSummary: payload.climateSummary ?? null,
        };
        this.activeSnapshotTriggerOverlay = nextTriggerOverlay;
        this.activeSnapshotOverlays = nextSnapshotOverlays;
        this.activeSnapshotPayload = payload;
        this.activeSnapshotHighlightRange = highlightBarRange;
        this.lastStableSnapshotState = nextActiveState;
        this.updateSnapshotReplayState(nextActiveState);

        this.centerViewportOnTriggerBar(
          targetCell.chart,
          sortedBars,
          payload.snapshot.timeframe,
          triggerInfo.triggerBarTs,
        );
        this.applyTriggerTimelineMark(
          targetCell.chart,
          payload.snapshot.snapshotId,
          triggerInfo.triggerBarTs,
          triggerInfo.triggerLabel,
        );
      } catch (error) {
        if (!this.destroyed) {
          await rollbackEnterAttempt(!this.destroyed && this.snapshotReplayEpoch === epoch);
        }
        throw error;
      } finally {
        releaseEnterCleanup();
      }

      const isZh = this.locale === "zh-CN";
      const contextBadge =
        payload.parameterSource === "SNAPSHOT_CONTEXT"
          ? getWorkbenchMessages(this.locale).snapshotReplayContextCount(
              (payload.snapshot.pluginContext ?? []).length,
            )
          : isZh
            ? "当前配置回退（无快照插件上下文）"
            : "Current Config Fallback";
      this.ws.toast?.(
        isZh
          ? `只读快照回放：${payload.snapshot.snapshotId} · ${contextBadge}`
          : `Snapshot Replay [READ-ONLY]: ${payload.snapshot.snapshotId} · ${contextBadge}`,
        "info",
      );

      return this.snapshotReplayState;
    } finally {
      if (this.pendingSnapshotReplay?.epoch === epoch) {
        this.pendingSnapshotReplay = null;
      }
    }
  }

  exitSnapshotReplay(): Promise<SnapshotReplayState> {
    return this.exitSnapshotReplayInternal(false);
  }

  private healResidualReadOnlyBindings(): void {
    for (const binding of this.cellBindings.values()) {
      if (!binding.readOnly) continue;
      this.unlockCellNavigation(binding);
      this.clearTriggerTimelineMark(
        binding.cell.chart,
        this.snapshotReplayState.snapshotId ?? this.lastStableSnapshotState.snapshotId,
      );
      this.resetCellSyncState(binding);
      this.projectionController.runWithSyncGuard(binding.cell.id, () => {
        this.restoreLiveIndicators(binding);
        this.restorePo3ForCell(binding);
      });
      binding.readOnly = false;
      this.syncDrawingReadOnly(binding);
      this.projectionController.setChartReadOnly(binding.cell.id, false, null);
      this.syncBindingOverlays(binding);
    }
  }

  private exitSnapshotReplayInternal(preserveEpoch: boolean): Promise<SnapshotReplayState> {
    // Case A: idempotent shared exit while an exit for the same epoch is already running.
    if (
      this.activeExitReplay !== null &&
      !preserveEpoch &&
      this.activeExitReplay.epoch === this.snapshotReplayEpoch
    ) {
      return this.activeExitReplay.promise;
    }

    // Case B: not currently active (either cancel pending enter, await enter cleanup, heal leftover readOnly, or no-op idle).
    if (!this.snapshotReplayState.active) {
      if (this.pendingSnapshotReplay !== null || this.inFlightEnterCleanups.size > 0) {
        const pendingCleanups = Array.from(this.inFlightEnterCleanups.values());
        if (!preserveEpoch) {
          const cancelEpoch = ++this.snapshotReplayEpoch;
          this.replayTransitionEpoch += 1;
          this.pendingSnapshotReplay = null;
          if (pendingCleanups.length > 0) {
            for (const c of pendingCleanups) {
              this.exitingCellEpochs.set(c.cellId, cancelEpoch);
            }
            this.updateSnapshotReplayState({
              ...INITIAL_SNAPSHOT_REPLAY_STATE,
              phase: "exiting",
            });
            let cancelPromise!: Promise<SnapshotReplayState>;
            cancelPromise = Promise.all(pendingCleanups.map((c) => c.promise))
              .then(() => {
                if (
                  !this.destroyed &&
                  this.snapshotReplayEpoch === cancelEpoch &&
                  this.pendingSnapshotReplay === null &&
                  !this.snapshotReplayState.active
                ) {
                  this.healResidualReadOnlyBindings();
                  this.activeSnapshotTriggerOverlay = null;
                  this.activeSnapshotOverlays = [];
                  this.activeSnapshotPayload = null;
                  this.activeSnapshotHighlightRange = null;
                  this.lastStableSnapshotState = INITIAL_SNAPSHOT_REPLAY_STATE;
                  this.replayExitFailedLock = false;
                  this.updateSnapshotReplayState(INITIAL_SNAPSHOT_REPLAY_STATE);
                }
                return this.snapshotReplayState;
              })
              .finally(() => {
                for (const c of pendingCleanups) {
                  if (this.exitingCellEpochs.get(c.cellId) === cancelEpoch) {
                    this.exitingCellEpochs.delete(c.cellId);
                  }
                }
                if (this.activeExitReplay?.promise === cancelPromise) {
                  this.activeExitReplay = null;
                }
              });
            this.activeExitReplay = { epoch: cancelEpoch, promise: cancelPromise };
            return cancelPromise;
          }
          this.activeSnapshotTriggerOverlay = null;
          this.activeSnapshotOverlays = [];
          this.activeSnapshotPayload = null;
          this.activeSnapshotHighlightRange = null;
          this.lastStableSnapshotState = INITIAL_SNAPSHOT_REPLAY_STATE;
          if (this.snapshotReplayState.phase !== "idle") {
            this.updateSnapshotReplayState(INITIAL_SNAPSHOT_REPLAY_STATE);
          }
        } else if (this.snapshotReplayState.phase !== "idle") {
          this.updateSnapshotReplayState(INITIAL_SNAPSHOT_REPLAY_STATE);
        }
        return Promise.resolve(this.snapshotReplayState);
      }
      if (!preserveEpoch) {
        this.healResidualReadOnlyBindings();
        this.activeSnapshotTriggerOverlay = null;
        this.activeSnapshotOverlays = [];
        this.activeSnapshotPayload = null;
        this.activeSnapshotHighlightRange = null;
        this.lastStableSnapshotState = INITIAL_SNAPSHOT_REPLAY_STATE;
        if (this.snapshotReplayState.phase !== "idle") {
          this.updateSnapshotReplayState(INITIAL_SNAPSHOT_REPLAY_STATE);
        }
      }
      return Promise.resolve(this.snapshotReplayState);
    }

    // Case C: exit active snapshot; stay active=true/phase="exiting" until setMarket succeeds.
    const epoch = preserveEpoch ? this.snapshotReplayEpoch : ++this.snapshotReplayEpoch;
    if (!preserveEpoch) {
      this.replayTransitionEpoch += 1;
      this.pendingSnapshotReplay = null;
    }

    const prevState = this.snapshotReplayState;
    const previousProjection = this.captureSnapshotProjection();
    const cellId = prevState.cellId;
    const prevCtx = prevState.previousContext;
    const binding = cellId ? this.cellBindings.get(cellId) : undefined;
    const pendingCleanups = Array.from(this.inFlightEnterCleanups.values());

    if (cellId) {
      this.exitingCellEpochs.set(cellId, epoch);
    }

    this.updateSnapshotReplayState({
      ...prevState,
      active: true,
      phase: "exiting",
    });

    let exitPromise!: Promise<SnapshotReplayState>;
    exitPromise = (async (): Promise<SnapshotReplayState> => {
      if (pendingCleanups.length > 0) {
        await Promise.all(pendingCleanups.map((c) => c.promise));
      }
      if (this.destroyed || this.snapshotReplayEpoch !== epoch) {
        return this.snapshotReplayState;
      }
      if (binding) {
        if (this.cellBindings.get(binding.cell.id) !== binding) {
          return this.snapshotReplayState;
        }
        this.clearLiveSyncTimer(binding);

        if (prevCtx) {
          const prevTalariaTf =
            velaTimeframeToTalaria(prevCtx.timeframe) ?? this.defaultTimeframe;
          binding.applyingSnapshotMarket = true;
          try {
            if (typeof binding.cell.chart.setMarket === "function") {
              await binding.cell.chart.setMarket({
                symbol: prevCtx.symbol,
                timeframe: prevCtx.timeframe,
                force: true,
              });
            }
          } catch (error) {
            this.replayExitFailedLock = true;
            this.syncAllDrawingsReadOnly();
            const ownsCell = (): boolean =>
              !this.destroyed &&
              this.snapshotReplayEpoch === epoch &&
              this.cellBindings.get(binding.cell.id) === binding;
            const outcome = await this.restoreOfflineSnapshot(
              binding, prevState, previousProjection, () => this.snapshotReplayEpoch === epoch,
            );
            if (outcome.status !== "aborted" && ownsCell()) {
              const restoredActive =
                outcome.status === "occluded" && outcome.errorMessage
                  ? withSnapshotOcclusion(prevState, outcome.errorMessage)
                  : withoutSnapshotOcclusion({
                      ...prevState,
                      active: true,
                      phase: "active" as const,
                    });
              this.lastStableSnapshotState = restoredActive;
              this.updateSnapshotReplayState(restoredActive);
            }
            if (this.activeExitReplay?.promise === exitPromise) {
              this.activeExitReplay = null;
            }
            throw error;
          } finally {
            binding.applyingSnapshotMarket = false;
          }
          if (
            this.destroyed ||
            this.snapshotReplayEpoch !== epoch ||
            this.cellBindings.get(binding.cell.id) !== binding
          ) {
            return this.snapshotReplayState;
          }
          this.setCellChartOcclusion(binding, null);
          this.unlockCellNavigation(binding);
          this.clearTriggerTimelineMark(binding.cell.chart, prevState.snapshotId);
          this.resetCellSyncState(binding);
          binding.instrumentId = prevCtx.instrumentId;
          binding.timeframe = prevTalariaTf;
          binding.bars = [];
          binding.fallbackEndTs = lastChartBarTime(binding.cell.chart);
          binding.barReplayActive = false;
          binding.barReplayCursorTs = null;
          binding.barReplayCutoffTs = null;
          binding.drawingBridge.onInstrumentChanged(prevCtx.instrumentId);
          this.projectionController.setChartMarket(
            binding.cell.id,
            prevCtx.instrumentId,
            prevTalariaTf,
          );
          // Restore live indicators and PO3 visibility under sync guard while still read-only
          // so indicator:added / indicator:visibility never write live configs to gateway.
          this.projectionController.runWithSyncGuard(binding.cell.id, () => {
            this.restoreLiveIndicators(binding);
            this.restorePo3ForCell(binding);
          });
          binding.readOnly = false;
          this.syncDrawingReadOnly(binding);
          this.projectionController.setChartReadOnly(binding.cell.id, false, null);
          this.activeSnapshotTriggerOverlay = null;
          this.activeSnapshotOverlays = [];
          this.activeSnapshotPayload = null;
          this.activeSnapshotHighlightRange = null;
          this.lastStableSnapshotState = INITIAL_SNAPSHOT_REPLAY_STATE;
          this.replayExitFailedLock = false;
          this.updateSnapshotReplayState(INITIAL_SNAPSHOT_REPLAY_STATE);
          await this.syncCell(binding.cell.id);
        } else {
          this.unlockCellNavigation(binding);
          this.clearTriggerTimelineMark(binding.cell.chart, prevState.snapshotId);
          this.resetCellSyncState(binding);
          this.projectionController.runWithSyncGuard(binding.cell.id, () => {
            this.restoreLiveIndicators(binding);
            this.restorePo3ForCell(binding);
          });
          binding.readOnly = false;
          this.syncDrawingReadOnly(binding);
          this.projectionController.setChartReadOnly(binding.cell.id, false, null);
          this.activeSnapshotTriggerOverlay = null;
          this.activeSnapshotOverlays = [];
          this.activeSnapshotPayload = null;
          this.activeSnapshotHighlightRange = null;
          this.lastStableSnapshotState = INITIAL_SNAPSHOT_REPLAY_STATE;
          this.replayExitFailedLock = false;
          this.updateSnapshotReplayState(INITIAL_SNAPSHOT_REPLAY_STATE);
          this.syncBindingOverlays(binding);
        }
      } else {
        this.activeSnapshotTriggerOverlay = null;
        this.activeSnapshotOverlays = [];
        this.activeSnapshotPayload = null;
        this.activeSnapshotHighlightRange = null;
        this.lastStableSnapshotState = INITIAL_SNAPSHOT_REPLAY_STATE;
        this.replayExitFailedLock = false;
        this.updateSnapshotReplayState(INITIAL_SNAPSHOT_REPLAY_STATE);
      }

      return this.snapshotReplayState;
    })().finally(() => {
      if (cellId && this.exitingCellEpochs.get(cellId) === epoch) {
        this.exitingCellEpochs.delete(cellId);
      }
      if (this.activeExitReplay?.promise === exitPromise) {
        this.activeExitReplay = null;
      }
    });

    this.activeExitReplay = { epoch, promise: exitPromise };
    return exitPromise;
  }

  private hidePo3ForCell(binding: CellBindingRecord): void {
    const chart = binding.cell.chart;
    if (typeof chart?.indicators !== "function") return;
    let handles: ReturnType<Vela["indicators"]>;
    try {
      handles = chart.indicators();
    } catch {
      return;
    }
    const po3Handles = handles.filter((h) => h.nativeType === "po3");
    if (po3Handles.length === 0) return;
    if (binding.savedPo3Visibility === undefined) {
      const byId = new Map<string, boolean>();
      const order: boolean[] = [];
      for (const handle of po3Handles) {
        const wasVisible = handle.visible !== false;
        byId.set(handle.id, wasVisible);
        order.push(wasVisible);
      }
      binding.savedPo3Visibility = { byId, order };
    }
    for (const handle of po3Handles) {
      if (handle.visible !== false && typeof handle.setVisible === "function") {
        handle.setVisible(false);
      }
    }
  }

  private restorePo3ForCell(binding: CellBindingRecord): void {
    const saved = binding.savedPo3Visibility;
    binding.savedPo3Visibility = undefined;
    if (saved === undefined) return;
    const chart = binding.cell.chart;
    if (typeof chart?.indicators !== "function") return;
    let handles: ReturnType<Vela["indicators"]>;
    try {
      handles = chart.indicators();
    } catch {
      return;
    }
    const po3Handles = handles.filter((h) => h.nativeType === "po3");
    const prevRestoring = binding.restoringLiveIndicators;
    binding.restoringLiveIndicators = true;
    try {
      po3Handles.forEach((handle, idx) => {
        if (typeof handle.setVisible !== "function") return;
        const targetVisible = saved.byId.get(handle.id) ?? saved.order[idx];
        if (targetVisible === undefined) return;
        const currentVisible = handle.visible !== false;
        if (targetVisible !== currentVisible) {
          handle.setVisible(targetVisible);
        }
      });
    } finally {
      binding.restoringLiveIndicators = prevRestoring;
    }
  }

  private captureAndClearLiveIndicators(
    chart: Vela,
    savedPo3Visibility?: {
      readonly byId: Map<string, boolean>;
      readonly order: boolean[];
    },
  ): SavedLiveChartIndicator[] {
    if (typeof chart?.indicators !== "function") {
      return [];
    }
    const saved: SavedLiveChartIndicator[] = [];
    let po3Idx = 0;
    let handles: ReturnType<Vela["indicators"]>;
    try {
      handles = chart.indicators();
    } catch {
      return [];
    }
    for (const handle of handles) {
      if (handle.source !== undefined) {
        let inputs: Record<string, InputValue> = {};
        let props: Record<string, InputValue> = {};
        try {
          inputs = typeof handle.inputValues === "function" ? { ...handle.inputValues() } : {};
        } catch {
          inputs = {};
        }
        try {
          props = typeof handle.propValues === "function" ? { ...handle.propValues() } : {};
        } catch {
          props = {};
        }
        saved.push({
          kind: "script",
          source: handle.source,
          ...(handle.language !== undefined ? { language: handle.language } : {}),
          inputs,
          props,
          visible: handle.visible !== false,
        });
        try {
          handle.remove();
        } catch {
          // Ignore teardown errors on mocks
        }
        continue;
      }

      const nativeType = handle.nativeType;
      if (
        !nativeType ||
        nativeType === "volume" ||
        nativeType.startsWith(TALARIA_MARKET_NATIVE_PREFIX) ||
        nativeType === SNAPSHOT_REPLAY_NATIVE_TYPE ||
        isReplayInstanceNativeType(nativeType)
      ) {
        continue;
      }
      let inputs: Record<string, InputValue> = {};
      try {
        inputs = typeof handle.inputValues === "function" ? { ...handle.inputValues() } : {};
      } catch {
        inputs = {};
      }
      let po3SavedVisible: boolean | undefined;
      if (nativeType === "po3") {
        po3SavedVisible =
          savedPo3Visibility?.byId.get(handle.id) ?? savedPo3Visibility?.order[po3Idx];
        po3Idx += 1;
      }
      saved.push({
        kind: "native",
        nativeType,
        inputs,
        visible: po3SavedVisible ?? handle.visible !== false,
      });
      try {
        handle.remove();
      } catch {
        // Ignore teardown errors on mocks
      }
    }
    return saved;
  }

  private restoreLiveIndicators(binding: CellBindingRecord): void {
    const saved = binding.savedLiveIndicators;
    binding.savedLiveIndicators = undefined;
    if (!saved || saved.length === 0) return;

    const chart = binding.cell.chart;
    let po3Idx = 0;
    binding.restoringLiveIndicators = true;
    try {
      for (const item of saved) {
        try {
          if (item.kind === "native") {
            if (typeof chart.addNativeIndicator !== "function") continue;
            const handle = chart.addNativeIndicator(item.nativeType, { inputs: { ...item.inputs } });
            let targetVisible = item.visible;
            if (item.nativeType === "po3") {
              targetVisible = binding.savedPo3Visibility?.order[po3Idx] ?? item.visible;
              po3Idx += 1;
            }
            if (!targetVisible && typeof handle?.setVisible === "function") {
              handle.setVisible(false);
            }
          } else {
            if (typeof chart.addIndicator !== "function") continue;
            const handle = chart.addIndicator(item.source, {
              ...(item.language !== undefined ? { language: item.language } : {}),
              inputs: { ...item.inputs },
              props: { ...item.props },
            });
            if (!item.visible && typeof handle?.setVisible === "function") {
              handle.setVisible(false);
            }
          }
        } catch {
          // Ignore restoration errors on mock charts
        }
      }
    } finally {
      binding.restoringLiveIndicators = false;
    }
  }

  private resetCellSyncState(binding: CellBindingRecord): void {
    binding.marketGen += 1;
    binding.syncInFlight = null;
    binding.syncTrailingRequested = false;
    const resolveTrailing = binding.syncTrailingResolve;
    binding.syncTrailingResolve = null;
    binding.syncTrailingPromise = null;
    resolveTrailing?.();
  }

  private clearLiveSyncTimer(binding: CellBindingRecord): void {
    if (binding.liveSyncTimer !== null) {
      clearTimeout(binding.liveSyncTimer);
      binding.liveSyncTimer = null;
    }
  }

  private scheduleLiveSyncCell(cellId: string, delayMs = 120): void {
    if (this.destroyed) return;
    const binding = this.cellBindings.get(cellId);
    if (
      !binding ||
      binding.readOnly ||
      binding.barReplayActive ||
      binding.barReplayCursorTs !== null
    ) {
      return;
    }
    if (binding.liveSyncTimer !== null) return;
    binding.liveSyncTimer = setTimeout(() => {
      binding.liveSyncTimer = null;
      if (
        this.destroyed ||
        this.cellBindings.get(cellId) !== binding ||
        binding.readOnly ||
        binding.barReplayActive ||
        binding.barReplayCursorTs !== null
      ) {
        return;
      }
      void this.syncCell(cellId);
    }, delayMs);
  }

  private async syncCellForBarReplay(
    record: CellBindingRecord,
    cursorTime: number,
    explicitCutoffTs?: number,
  ): Promise<void> {
    if (
      this.destroyed ||
      record.readOnly ||
      !record.barReplayActive ||
      record.barReplayCursorTs !== cursorTime ||
      !Number.isFinite(cursorTime) ||
      cursorTime <= NO_CLOSED_REPLAY_BAR_TS ||
      typeof this.gatewayClient.computeChartState !== "function"
    ) {
      return;
    }
    const reqMarketGen = record.marketGen;
    const reqReplayEpoch = this.snapshotReplayEpoch;
    const { instrumentId, timeframe } = record;
    const cutoffTs =
      explicitCutoffTs !== undefined && Number.isFinite(explicitCutoffTs)
        ? explicitCutoffTs
        : expectedBarCloseTs(cursorTime, timeframe);
    try {
      const chartState = await this.gatewayClient.computeChartState(
        instrumentId,
        timeframe,
        cutoffTs,
        200,
        undefined,
        { strictCutoff: true },
      );
      if (
        this.destroyed ||
        record.readOnly ||
        !record.barReplayActive ||
        record.barReplayCursorTs !== cursorTime ||
        record.marketGen !== reqMarketGen ||
        this.cellBindings.get(record.cell.id) !== record ||
        record.instrumentId !== instrumentId ||
        record.timeframe !== timeframe ||
        this.snapshotReplayEpoch !== reqReplayEpoch
      ) {
        return;
      }
      record.clusters = chartState.cutoffTs <= cutoffTs ? chartState.aggregatedSignals : [];
      record.projectedOverlays = chartState.overlays;
      this.projectionController.syncChartState(record.cell.id, chartState);
      if (chartState.marketDataSeries !== undefined) {
        this.projectionController.syncMarketData(record.cell.id, {
          marketDataSeries: chartState.marketDataSeries,
        });
      }
      this.syncBindingOverlays(record);
    } catch (error) {
      this.reportError(error);
    }
  }

  syncCell(cellId: string): Promise<void> {
    const binding = this.cellBindings.get(cellId);
    if (
      !binding ||
      binding.readOnly ||
      binding.barReplayActive ||
      binding.barReplayCursorTs !== null ||
      Boolean(binding.cell.chart.replay?.state.active)
    ) {
      return Promise.resolve();
    }
    if (
      typeof this.gatewayClient.computeChartState !== "function" ||
      typeof this.gatewayClient.listOverlays !== "function"
    ) {
      return Promise.resolve();
    }

    if (binding.syncInFlight !== null && binding.syncInFlightGen === binding.marketGen) {
      binding.syncTrailingRequested = true;
      if (binding.syncTrailingPromise === null) {
        binding.syncTrailingPromise = new Promise<void>((resolve) => {
          binding.syncTrailingResolve = resolve;
        });
      }
      return binding.syncTrailingPromise;
    }

    const reqMarketGen = binding.marketGen;
    const reqReplayEpoch = this.snapshotReplayEpoch;

    const runLoop = async (): Promise<void> => {
      let activeTrailingResolve: (() => void) | null = null;
      let runCurrent = true;
      try {
        while (runCurrent) {
          runCurrent = false;
          const { instrumentId, timeframe } = binding;
          try {
            const [chartState, overlayList, draftList] = await Promise.all([
              this.gatewayClient.computeChartState(instrumentId, timeframe),
              this.gatewayClient.listOverlays(instrumentId, timeframe),
              typeof this.gatewayClient.listDrafts === "function"
                ? this.gatewayClient.listDrafts(instrumentId, "PENDING_REVIEW")
                : Promise.resolve([]),
            ]);
            if (
              this.destroyed ||
              binding.readOnly ||
              binding.barReplayActive ||
              binding.barReplayCursorTs !== null ||
              Boolean(binding.cell.chart.replay?.state.active) ||
              this.cellBindings.get(cellId) !== binding ||
              binding.marketGen !== reqMarketGen ||
              binding.instrumentId !== instrumentId ||
              binding.timeframe !== timeframe ||
              this.snapshotReplayEpoch !== reqReplayEpoch
            ) {
              break;
            }

            this.drafts = [
              ...this.drafts.filter((d) => d.instrumentId !== instrumentId),
              ...draftList,
            ];
            binding.persistedOverlays = overlayList;
            binding.clusters = chartState.aggregatedSignals;
            binding.projectedOverlays = chartState.overlays;

            this.projectionController.syncChartState(cellId, chartState);
            if (chartState.marketDataSeries !== undefined) {
              this.projectionController.syncMarketData(cellId, {
                marketDataSeries: chartState.marketDataSeries,
              });
            }
            this.syncBindingOverlays(binding);
          } catch (error) {
            this.reportError(error);
          }

          if (
            this.destroyed ||
            binding.readOnly ||
            binding.barReplayActive ||
            binding.barReplayCursorTs !== null ||
            Boolean(binding.cell.chart.replay?.state.active) ||
            this.cellBindings.get(cellId) !== binding ||
            binding.marketGen !== reqMarketGen ||
            this.snapshotReplayEpoch !== reqReplayEpoch
          ) {
            break;
          }

          if (binding.syncTrailingRequested) {
            binding.syncTrailingRequested = false;
            const nextResolve = binding.syncTrailingResolve;
            binding.syncTrailingResolve = null;
            binding.syncTrailingPromise = null;
            activeTrailingResolve?.();
            activeTrailingResolve = nextResolve;
            runCurrent = true;
          }
        }
      } finally {
        activeTrailingResolve?.();
      }
    };

    const inFlight = runLoop().finally(() => {
      if (binding.syncInFlight === inFlight) {
        binding.syncInFlight = null;
      }
      if (binding.marketGen === reqMarketGen) {
        binding.syncTrailingRequested = false;
        const resolveTrailing = binding.syncTrailingResolve;
        binding.syncTrailingResolve = null;
        binding.syncTrailingPromise = null;
        resolveTrailing?.();
      }
    });
    binding.syncInFlight = inFlight;
    binding.syncInFlightGen = reqMarketGen;
    return inFlight;
  }

  async refreshAll(): Promise<void> {
    await Promise.all(
      Array.from(this.cellBindings.keys()).map((cellId) => this.syncCell(cellId)),
    );
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.snapshotReplayEpoch += 1;
    this.pendingSnapshotReplay = null;
    this.inFlightEnterCleanups.clear();
    this.cellTakeoverEpochs.clear();
    this.exitingCellEpochs.clear();
    this.activeExitReplay = null;
    this.activeSnapshotPayload = null;
    this.activeSnapshotHighlightRange = null;
    this.lastStableSnapshotState = INITIAL_SNAPSHOT_REPLAY_STATE;

    this.setWakeupPickMode("off");
    this.removeActiveGhostSetupDrawing();
    this.rangePickAnchorTs = null;
    this.rangePickAnchorCellId = null;

    for (const binding of this.cellBindings.values()) {
      this.unlockCellNavigation(binding);
    }

    if (this.restoreReplayStartFn) {
      this.restoreReplayStartFn();
      this.restoreReplayStartFn = null;
    }

    if (this.unregisterDrawingActionFn) {
      this.unregisterDrawingActionFn();
      this.unregisterDrawingActionFn = null;
    }

    if (this.unregisterWakeAiDrawingActionFn) {
      this.unregisterWakeAiDrawingActionFn();
      this.unregisterWakeAiDrawingActionFn = null;
    }

    if (this.unregisterTradePlanDrawingActionFn) {
      this.unregisterTradePlanDrawingActionFn();
      this.unregisterTradePlanDrawingActionFn = null;
    }

    if (this.gatewayEventsUnsub) {
      this.gatewayEventsUnsub();
      this.gatewayEventsUnsub = null;
    }

    for (const off of this.workspaceUnsubs.splice(0)) {
      try {
        off();
      } catch {
        // Ignore teardown failures
      }
    }

    for (const cellId of Array.from(this.cellBindings.keys())) {
      this.unbindCell(cellId);
    }
    this.snapshotListeners.clear();
    this.wakeupSelectionListeners.clear();
    this.wakeupPickModeListeners.clear();
    this.trajectoryMarkClickListeners.clear();
  }

  private attach(): void {
    for (const cell of this.ws.cells()) {
      this.bindCell(cell);
    }

    this.workspaceUnsubs.push(
      this.ws.on("cell:created", ({ id }) => {
        const cell = this.ws.cells().find((c) => c.id === id);
        if (cell) {
          this.bindCell(cell);
          void this.syncCell(cell.id);
        }
      }),
      this.ws.on("cell:destroyed", ({ id }) => {
        const isActiveOrStableCell =
          (this.snapshotReplayState.active && this.snapshotReplayState.cellId === id) ||
          (this.lastStableSnapshotState.active && this.lastStableSnapshotState.cellId === id);
        const isPendingOrCleaningCell =
          this.pendingSnapshotReplay?.cellId === id ||
          this.inFlightEnterCleanups.has(id);

        if (isActiveOrStableCell) {
          this.snapshotReplayEpoch += 1;
          this.pendingSnapshotReplay = null;
          this.inFlightEnterCleanups.delete(id);
          this.cellTakeoverEpochs.delete(id);
          this.exitingCellEpochs.delete(id);
          const prevBinding = this.cellBindings.get(id);
          if (prevBinding) {
            this.unlockCellNavigation(prevBinding);
          }
          this.activeSnapshotTriggerOverlay = null;
          this.activeSnapshotOverlays = [];
          this.activeSnapshotPayload = null;
          this.activeSnapshotHighlightRange = null;
          this.lastStableSnapshotState = INITIAL_SNAPSHOT_REPLAY_STATE;
          this.updateSnapshotReplayState(INITIAL_SNAPSHOT_REPLAY_STATE);
        } else if (isPendingOrCleaningCell) {
          // A cross-cell switch may already be restoring the source market.
          // Cancel only the missing destination. The source exit still owns its
          // epoch and must finish (or roll back offline) before publishing state.
          const sourceId = this.lastStableSnapshotState.cellId;
          const sourceExiting = sourceId !== null && sourceId !== id &&
            this.exitingCellEpochs.get(sourceId) === this.snapshotReplayEpoch;
          if (!sourceExiting) this.snapshotReplayEpoch += 1;
          if (this.pendingSnapshotReplay?.cellId === id) {
            this.pendingSnapshotReplay = null;
          }
          this.inFlightEnterCleanups.delete(id);
          this.cellTakeoverEpochs.delete(id);
          this.exitingCellEpochs.delete(id);
          const prevBinding = this.cellBindings.get(id);
          if (prevBinding) {
            this.unlockCellNavigation(prevBinding);
          }
          if (sourceExiting) {
            this.unbindCell(id);
            return;
          }
          const stableCellId = this.lastStableSnapshotState.cellId;
          if (
            this.lastStableSnapshotState.active &&
            stableCellId !== null &&
            stableCellId !== id &&
            this.cellBindings.has(stableCellId)
          ) {
            this.updateSnapshotReplayState({
              ...this.lastStableSnapshotState,
              active: true,
              phase: "active",
            });
          } else {
            this.activeSnapshotTriggerOverlay = null;
            this.activeSnapshotOverlays = [];
            this.activeSnapshotPayload = null;
            this.activeSnapshotHighlightRange = null;
            this.lastStableSnapshotState = INITIAL_SNAPSHOT_REPLAY_STATE;
            this.updateSnapshotReplayState(INITIAL_SNAPSHOT_REPLAY_STATE);
          }
        }
        this.unbindCell(id);
      }),
      this.ws.replay.on("replay:start", () => {
        if (
          this.isSnapshotLifecycleBusy() ||
          this.backtestReplayReport !== null ||
          this.replayExitFailedLock ||
          (this.externalReplayLocked && !this.ws.replay?.state?.active)
        ) {
          this.ws.replay.stop();
          this.notifyWorkspaceReplayBlocked();
          return;
        }
        this.replayTransitionEpoch += 1;
        this.syncAllDrawingsReadOnly();
      }),
      this.ws.replay.on("replay:end", () => {
        this.replayTransitionEpoch += 1;
        this.syncAllDrawingsReadOnly();
      }),
    );

    this.installReplayStartGuard();
  }

  private installReplayStartGuard(): void {
    const replay = this.ws.replay;
    if (!replay || typeof replay.start !== "function") return;
    const hasOwn = Object.prototype.hasOwnProperty.call(replay, "start");
    const originalStart = replay.start;
    const coordinator = this;

    const guardedStart: typeof originalStart = new Proxy(originalStart, {
      apply(target, thisArg, argArray) {
        if (
          coordinator.isSnapshotLifecycleBusy() ||
          coordinator.backtestReplayReport !== null ||
          coordinator.replayExitFailedLock ||
          (coordinator.externalReplayLocked && !coordinator.ws.replay?.state?.active)
        ) {
          coordinator.notifyWorkspaceReplayBlocked();
          return Promise.resolve();
        }
        return Reflect.apply(target, thisArg, argArray);
      },
    });

    try {
      Object.defineProperty(replay, "start", {
        configurable: true,
        writable: true,
        value: guardedStart,
      });
      this.restoreReplayStartFn = () => {
        try {
          if (hasOwn) {
            Object.defineProperty(replay, "start", {
              configurable: true,
              writable: true,
              value: originalStart,
            });
          } else {
            delete (replay as unknown as Record<string, unknown>).start;
          }
        } catch {
          // Ignore restore errors on non-configurable objects
        }
      };
    } catch {
      // Fallback relies on `replay:start` event listener
    }
  }

  private bindCell(cell: VelaWorkspaceCellLike): CellBindingRecord {
    const existing = this.cellBindings.get(cell.id);
    if (existing) {
      return existing;
    }

    const instrumentId = this.resolveCellInstrumentId(cell);
    const timeframe = this.resolveCellTimeframe(cell);
    const fallbackEndTs = lastChartBarTime(cell.chart);
    const context = this.buildDrawingContext(instrumentId, fallbackEndTs, cell.chart);

    const drawingBridge = new DrawingBridge(context);
    const initialReplayActive = Boolean(cell.chart.replay?.state.active);
    const initialCursorTs = initialReplayActive
      ? deriveClosedReplayCursorFromChart(cell.chart, timeframe)
      : null;
    const initialCutoffTs =
      initialReplayActive &&
      initialCursorTs !== null &&
      initialCursorTs > NO_CLOSED_REPLAY_BAR_TS
        ? expectedBarCloseTs(initialCursorTs, timeframe)
        : null;
    const record: CellBindingRecord = {
      cell,
      drawingBridge,
      unsubs: [],
      instrumentId,
      timeframe,
      fallbackEndTs,
      readOnly: false,
      barReplayActive: initialReplayActive,
      barReplayCursorTs: initialCursorTs,
      barReplayCutoffTs: initialCutoffTs,
      marketGen: 0,
      syncInFlight: null,
      syncInFlightGen: 0,
      syncTrailingRequested: false,
      syncTrailingPromise: null,
      syncTrailingResolve: null,
      liveSyncTimer: null,
      persistedOverlays: [],
      projectedOverlays: [],
      visibleEditableOverlays: [],
      selectedOverlayIds: [],
      derivatives: [],
      bars: [],
    };

    drawingBridge.setCallbacks({
      onCreateOverlay: (input) => this.handleCreateOverlay(record, input),
      onEditOverlayGeometry: (overlayId, geometry, title) =>
        this.handleEditOverlayGeometry(record, overlayId, geometry, title),
      onDeactivateOverlay: (overlayId) => this.handleDeactivateOverlay(record, overlayId),
      onRestoreOverlay: (overlay) => this.handleRestoreOverlay(record, overlay),
      onProtectedDeleteBlocked: (overlay) => {
        this.onProtectedDeleteBlocked?.(overlay);
        const title =
          overlay.source === "SCRIPT"
            ? localizePluginOverlayTitle(overlay.title, this.locale)
            : overlay.title;
        this.ws.toast?.(
          this.locale === "zh-CN"
            ? `受保护的系统核心结构不可删除：${title}`
            : `Protected Core structure cannot be deleted: ${title}`,
          "info",
        );
      },
      onSelectionChanged: (overlayIds) => {
        record.selectedOverlayIds = [...overlayIds];
        this.notifyCellOverlayListeners(cell.id);
        this.onSelectionChanged?.(cell.id, overlayIds);
        if (!record.readOnly && !this.snapshotReplayState.active) {
          if (overlayIds.length > 0) {
            this.selectOverlayInCell(record, overlayIds[0]!);
          } else if (this.wakeupSelection?.anchor.kind === "overlay") {
            this.clearWakeupSelection();
          }
        }
      },
    });

    if ((cell.chart as { drawings?: unknown } | undefined)?.drawings) {
      drawingBridge.attach(cell.chart, context);
      (
        cell.chart.drawings as {
          setIntersectionHistoryProvider?: (
            provider:
              | ((
                  earliestLoadedTime: number | null,
                ) => Promise<
                  readonly {
                    time: number;
                    open: number;
                    high: number;
                    low: number;
                    close: number;
                    volume?: number;
                  }[]
                >)
              | null,
          ) => unknown;
        }
      ).setIntersectionHistoryProvider?.((earliestLoadedTime) =>
        this.loadLocalOlderBarsForIntersections(record, earliestLoadedTime),
      );
    }
    this.projectionController.bindChart(cell.id, cell.chart, {
      instrumentId,
      timeframe,
      contractType: resolveContractTypeForSymbol(instrumentId, this.instruments),
      enabledMarketSubpanes: this.defaultMarketSubpanes,
    });
    if (initialCursorTs !== null) {
      this.projectionController.setChartBarReplayCursor(cell.id, initialCursorTs);
    }
    this.syncDrawingReadOnly(record);

    if (typeof cell.chart.on === "function") {
      record.unsubs.push(
        cell.chart.on("market:changed", () => {
          this.handleCellMarketChanged(record);
        }),
        cell.chart.on("load:end", () => {
          // A switch loads the new series before market:changed commits the new binding.
          if (
            this.resolveCellInstrumentId(cell) !== record.instrumentId ||
            this.resolveCellTimeframe(cell) !== record.timeframe
          ) return;
          this.syncZoneEnd(record, lastChartBarTime(cell.chart));
        }),
        cell.chart.on("bar", (bar) => {
          this.syncZoneEnd(record, bar.time);
          if (record.readOnly) return;
          if (record.barReplayActive || record.cell.chart.replay?.state.active) {
            record.barReplayActive = true;
            this.clearLiveSyncTimer(record);
            // Never advance barReplayCursorTs from forming intrabar ticks.
            // Derive only the latest closed bar when a cursor is missing.
            if (record.barReplayCursorTs === null) {
              const derivedCursor = deriveClosedReplayCursorFromChart(
                record.cell.chart,
                record.timeframe,
                record.barReplayCutoffTs,
              );
              record.barReplayCursorTs = derivedCursor;
              if (
                record.barReplayCutoffTs === null &&
                derivedCursor > NO_CLOSED_REPLAY_BAR_TS
              ) {
                record.barReplayCutoffTs = expectedBarCloseTs(derivedCursor, record.timeframe);
              }
              this.projectionController.setChartBarReplayCursor(cell.id, derivedCursor);
              this.syncBindingOverlays(record);
            }
            return;
          }
          if (record.barReplayCursorTs !== null) {
            return;
          }
          if (record.lastLiveBarOpenTs !== bar.time) {
            record.lastLiveBarOpenTs = bar.time;
            this.scheduleLiveSyncCell(cell.id);
          }
        }),
        cell.chart.on("replay:start", ({ cursorTime }) => {
          if (record.readOnly) return;
          this.clearLiveSyncTimer(record);
          const wasInBarReplay = record.barReplayActive || record.barReplayCursorTs !== null;
          const nextInstrumentId = this.resolveCellInstrumentId(record.cell);
          const nextTimeframe = this.resolveCellTimeframe(record.cell);
          const instrumentChanged = nextInstrumentId !== record.instrumentId;
          const timeframeChanged = nextTimeframe !== record.timeframe;
          const prevCutoffTs =
            !instrumentChanged && timeframeChanged && wasInBarReplay
              ? record.barReplayCutoffTs
              : null;
          if (instrumentChanged || timeframeChanged) {
            this.resetCellSyncState(record);
            record.instrumentId = nextInstrumentId;
            record.timeframe = nextTimeframe;
            record.bars = [];
            record.clusters = [];
            record.projectedOverlays = [];
            record.lastLiveBarOpenTs = undefined;
            record.fallbackEndTs = lastChartBarTime(record.cell.chart);
            if (this.rangePickAnchorCellId === record.cell.id) {
              this.rangePickAnchorTs = null;
              this.rangePickAnchorCellId = null;
            }
            if (this.wakeupSelection?.cellId === record.cell.id) {
              this.clearWakeupSelection();
            }
            if (instrumentChanged) {
              record.persistedOverlays = [];
              record.derivatives = [];
              record.drawingBridge.onInstrumentChanged(nextInstrumentId);
            }
          }
          const hasBarsAccessor = typeof record.cell.chart.bars === "function";
          let effectiveCursorTs: number;
          if (hasBarsAccessor) {
            const rawChartBars = record.cell.chart
              .bars()
              .filter((b) => !isSyntheticGapSlotOhlcv(b));
            if (rawChartBars.length === 0) {
              effectiveCursorTs = NO_CLOSED_REPLAY_BAR_TS;
            } else {
              effectiveCursorTs =
                Number.isFinite(cursorTime) && cursorTime > NO_CLOSED_REPLAY_BAR_TS
                  ? cursorTime
                  : NO_CLOSED_REPLAY_BAR_TS;
              if (
                prevCutoffTs !== null &&
                effectiveCursorTs > NO_CLOSED_REPLAY_BAR_TS &&
                expectedBarCloseTs(effectiveCursorTs, record.timeframe) > prevCutoffTs
              ) {
                let clamped = NO_CLOSED_REPLAY_BAR_TS;
                for (let i = rawChartBars.length - 1; i >= 0; i -= 1) {
                  const bar = rawChartBars[i]!;
                  if (!Number.isFinite(bar.time)) continue;
                  if (expectedBarCloseTs(bar.time, record.timeframe) <= prevCutoffTs) {
                    clamped = bar.time;
                    break;
                  }
                }
                effectiveCursorTs = clamped;
              }
            }
          } else {
            effectiveCursorTs =
              Number.isFinite(cursorTime) && cursorTime > NO_CLOSED_REPLAY_BAR_TS
                ? cursorTime
                : NO_CLOSED_REPLAY_BAR_TS;
          }
          const nextCutoffTs =
            effectiveCursorTs > NO_CLOSED_REPLAY_BAR_TS
              ? prevCutoffTs !== null
                ? Math.min(prevCutoffTs, expectedBarCloseTs(effectiveCursorTs, record.timeframe))
                : expectedBarCloseTs(effectiveCursorTs, record.timeframe)
              : prevCutoffTs;
          record.barReplayActive = true;
          // Do not offer live signal details while the strict replay request is in flight.
          record.clusters = [];
          record.barReplayCursorTs = effectiveCursorTs;
          record.barReplayCutoffTs = nextCutoffTs;
          this.syncDrawingReadOnly(record);
          this.projectionController.setChartBarReplayCursor(cell.id, effectiveCursorTs);
          if (instrumentChanged || timeframeChanged) {
            this.projectionController.setChartMarket(cell.id, nextInstrumentId, nextTimeframe);
          }
          if (effectiveCursorTs > NO_CLOSED_REPLAY_BAR_TS) {
            this.syncZoneEnd(record, effectiveCursorTs);
            this.syncBindingOverlays(record);
            void this.syncCellForBarReplay(record, effectiveCursorTs, nextCutoffTs ?? undefined);
          } else {
            record.projectedOverlays = [];
            this.syncBindingOverlays(record);
          }
        }),
        cell.chart.on("replay:step", ({ cursorTime }) => {
          if (record.readOnly) return;
          this.clearLiveSyncTimer(record);
          record.barReplayActive = true;
          record.clusters = [];
          record.barReplayCursorTs = cursorTime;
          record.barReplayCutoffTs =
            Number.isFinite(cursorTime) && cursorTime > NO_CLOSED_REPLAY_BAR_TS
              ? expectedBarCloseTs(cursorTime, record.timeframe)
              : null;
          this.syncDrawingReadOnly(record);
          this.projectionController.setChartBarReplayCursor(cell.id, cursorTime);
          if (cursorTime > NO_CLOSED_REPLAY_BAR_TS) {
            this.syncZoneEnd(record, cursorTime);
          }
          this.syncBindingOverlays(record);
          void this.syncCellForBarReplay(record, cursorTime);
        }),
        cell.chart.on("replay:end", () => {
          const wasInBarReplay = record.barReplayActive || record.barReplayCursorTs !== null;
          record.barReplayActive = false;
          record.barReplayCursorTs = null;
          record.barReplayCutoffTs = null;
          this.syncDrawingReadOnly(record);
          this.projectionController.setChartBarReplayCursor(cell.id, null);
          this.syncZoneEnd(record, lastChartBarTime(cell.chart));
          if (wasInBarReplay && !record.readOnly) {
            record.clusters = [];
            this.syncBindingOverlays(record);
            void this.syncCell(cell.id);
          }
        }),
        cell.chart.on("indicator:added", ({ id }) => {
          const inSnapshotReadOnly =
            record.readOnly ||
            (this.snapshotReplayState.active && this.snapshotReplayState.cellId === cell.id);
          if (!inSnapshotReadOnly || record.restoringLiveIndicators) return;
          const handle = cell.chart.indicators?.().find((h) => h.id === id);
          if (handle?.nativeType === "po3") {
            this.projectionController.runWithSyncGuard(cell.id, () => {
              if (typeof handle.remove === "function") {
                handle.remove();
              } else if (typeof handle.setVisible === "function") {
                handle.setVisible(false);
              }
            });
          }
        }),
        cell.chart.on("indicator:visibility", ({ id, visible }) => {
          const inSnapshotReadOnly =
            record.readOnly ||
            (this.snapshotReplayState.active && this.snapshotReplayState.cellId === cell.id);
          if (!visible || !inSnapshotReadOnly || record.restoringLiveIndicators) return;
          const handle = cell.chart.indicators?.().find((h) => h.id === id);
          if (handle?.nativeType === "po3" && typeof handle.setVisible === "function") {
            this.projectionController.runWithSyncGuard(cell.id, () => {
              handle.setVisible(false);
            });
          }
        }),
      );
      record.unsubs.push(
        (
          cell.chart.on as (
            event: string,
            handler: (payload: unknown) => void,
          ) => () => void
        )("mark:click", (payload) => {
          const ev = payload as MarkClickEvent | undefined;
          if (!ev || !ev.id) return;
          if (ev.group && !isAgentTrajectoryGroupId(ev.group)) return;
          if (!ev.group && ev.id.startsWith("snapshot-trigger:")) return;
          for (const listener of this.trajectoryMarkClickListeners) {
            listener(ev);
          }
        }),
      );
    }
    this.bindWakeupInteractionListeners(record);

    this.cellBindings.set(cell.id, record);
    if (this.trajectoryMarkGroups.length > 0 || this.trajectoryMarks.length > 0) {
      this.applyTrajectoryMarksToCell(record);
    }
    if (this.trajectoryBackgrounds.length > 0 || this.trajectoryPriceLines.length > 0) {
      this.projectionController.setTrajectoryOverlay(
        cell.id,
        this.trajectoryBackgrounds,
        this.trajectoryPriceLines,
      );
    }
    if (this.wakeupPickMode !== "off") {
      this.applyWakeupPickModeToCell(record, this.wakeupPickMode);
    }
    return record;
  }

  private unbindCell(cellId: string): void {
    const record = this.cellBindings.get(cellId);
    if (!record) return;

    if (this.rangePickAnchorCellId === cellId) {
      this.rangePickAnchorTs = null;
      this.rangePickAnchorCellId = null;
    }
    if (this.wakeupPickMode !== "off") {
      this.applyWakeupPickModeToCell(record, "off");
    }
    this.resetCellSyncState(record);
    this.clearLiveSyncTimer(record);
    this.setCellChartOcclusion(record, null);
    this.unlockCellNavigation(record);
    for (const off of record.unsubs) {
      try {
        off();
      } catch {
        // Ignore unsubscribe failures
      }
    }
    (
      record.cell.chart.drawings as {
        setIntersectionHistoryProvider?: (provider: null) => unknown;
      } | undefined
    )?.setIntersectionHistoryProvider?.(null);
    record.drawingBridge.detach();
    this.projectionController.unbindChart(cellId);
    this.cellBindings.delete(cellId);
  }

  private handleCellMarketChanged(record: CellBindingRecord): void {
    if (record.applyingSnapshotMarket) {
      return;
    }

    if (
      this.snapshotReplayState.active &&
      this.snapshotReplayState.cellId === record.cell.id &&
      this.snapshotReplayState.snapshot
    ) {
      const snap = this.snapshotReplayState.snapshot;
      const snapTf = toWorkspaceTimeframe(snap.timeframe);
      const currentMarket = record.cell.chart.market;
      const attemptedSymbol = currentMarket?.symbol ?? record.cell.symbol;
      const attemptedTimeframe = currentMarket?.timeframe ?? record.cell.timeframe;

      if (attemptedSymbol !== snap.instrumentId || attemptedTimeframe !== snapTf) {
        this.notifyNavigationLocked(record.cell.id, attemptedSymbol, attemptedTimeframe);
        record.applyingSnapshotMarket = true;
        try {
          void record.cell.chart.setMarket({
            symbol: snap.instrumentId,
            timeframe: snapTf,
            data: normalizeOhlcvBars(record.bars),
            force: true,
          });
        } finally {
          record.applyingSnapshotMarket = false;
        }
      }
      return;
    }

    const nextInstrumentId = this.resolveCellInstrumentId(record.cell);
    const nextTimeframe = this.resolveCellTimeframe(record.cell);
    const instrumentChanged = nextInstrumentId !== record.instrumentId;
    const timeframeChanged = nextTimeframe !== record.timeframe;
    const stillInReplay = Boolean(record.cell.chart.replay?.state.active);
    if (!instrumentChanged && !timeframeChanged) {
      return;
    }

    if (stillInReplay) {
      const prevCutoff = instrumentChanged ? null : record.barReplayCutoffTs;
      this.resetCellSyncState(record);
      this.clearLiveSyncTimer(record);
      record.instrumentId = nextInstrumentId;
      record.timeframe = nextTimeframe;
      record.bars = [];
      record.clusters = [];
      record.projectedOverlays = [];
      record.lastLiveBarOpenTs = undefined;
      record.fallbackEndTs = lastChartBarTime(record.cell.chart);
      if (this.rangePickAnchorCellId === record.cell.id) {
        this.rangePickAnchorTs = null;
        this.rangePickAnchorCellId = null;
      }
      if (this.wakeupSelection?.cellId === record.cell.id) {
        this.clearWakeupSelection();
      }
      if (instrumentChanged) {
        record.persistedOverlays = [];
        record.clusters = [];
        record.projectedOverlays = [];
        record.derivatives = [];
        record.drawingBridge.onInstrumentChanged(nextInstrumentId);
      }
      const nextCursorTs = deriveClosedReplayCursorFromChart(
        record.cell.chart,
        nextTimeframe,
        prevCutoff,
      );
      record.barReplayActive = true;
      record.barReplayCursorTs = nextCursorTs;
      record.barReplayCutoffTs =
        nextCursorTs > NO_CLOSED_REPLAY_BAR_TS
          ? expectedBarCloseTs(nextCursorTs, nextTimeframe)
          : prevCutoff;
      this.syncDrawingReadOnly(record);
      this.projectionController.setChartBarReplayCursor(record.cell.id, nextCursorTs);
      this.projectionController.setChartMarket(record.cell.id, nextInstrumentId, nextTimeframe);
      this.syncBindingOverlays(record);
      if (nextCursorTs > NO_CLOSED_REPLAY_BAR_TS) {
        void this.syncCellForBarReplay(record, nextCursorTs);
      }
      return;
    }

    this.resetCellSyncState(record);
    this.clearLiveSyncTimer(record);
    record.instrumentId = nextInstrumentId;
    record.timeframe = nextTimeframe;
    record.bars = [];
    record.clusters = [];
    record.projectedOverlays = [];
    record.barReplayActive = false;
    record.barReplayCursorTs = null;
    record.barReplayCutoffTs = null;
    record.lastLiveBarOpenTs = undefined;
    record.fallbackEndTs = lastChartBarTime(record.cell.chart);
    this.syncDrawingReadOnly(record);
    this.projectionController.setChartBarReplayCursor(record.cell.id, null);
    if (this.rangePickAnchorCellId === record.cell.id) {
      this.rangePickAnchorTs = null;
      this.rangePickAnchorCellId = null;
    }
    if (this.wakeupSelection?.cellId === record.cell.id) {
      this.clearWakeupSelection();
    }
    if (instrumentChanged) {
      record.persistedOverlays = [];
      record.clusters = [];
      record.projectedOverlays = [];
      record.derivatives = [];
      record.drawingBridge.onInstrumentChanged(nextInstrumentId);
    }
    this.projectionController.setChartMarket(record.cell.id, nextInstrumentId, nextTimeframe);
    this.syncBindingOverlays(record);
    void this.syncCell(record.cell.id);
  }

  private lockCellNavigation(record: CellBindingRecord): void {
    const cell = record.cell;
    const coordinator = this;

    if (typeof cell.setSymbol === "function" && !record.lockedSetSymbol) {
      const hadOwn = Object.prototype.hasOwnProperty.call(cell, "setSymbol");
      const original = cell.setSymbol;
      record.lockedSetSymbol = original;
      record.hadOwnSetSymbol = hadOwn;
      try {
        Object.defineProperty(cell, "setSymbol", {
          configurable: true,
          writable: true,
          value: (attemptedSymbol: string) => {
            coordinator.notifyNavigationLocked(cell.id, attemptedSymbol, undefined);
          },
        });
      } catch {
        record.lockedSetSymbol = undefined;
      }
    }

    if (typeof cell.setTimeframe === "function" && !record.lockedSetTimeframe) {
      const hadOwn = Object.prototype.hasOwnProperty.call(cell, "setTimeframe");
      const original = cell.setTimeframe;
      record.lockedSetTimeframe = original;
      record.hadOwnSetTimeframe = hadOwn;
      try {
        Object.defineProperty(cell, "setTimeframe", {
          configurable: true,
          writable: true,
          value: (attemptedTimeframe: string) => {
            coordinator.notifyNavigationLocked(cell.id, undefined, attemptedTimeframe);
          },
        });
      } catch {
        record.lockedSetTimeframe = undefined;
      }
    }

    if (typeof cell.applyRange === "function" && !record.lockedApplyRange) {
      const hadOwn = Object.prototype.hasOwnProperty.call(cell, "applyRange");
      const original = cell.applyRange;
      record.lockedApplyRange = original;
      record.hadOwnApplyRange = hadOwn;
      try {
        Object.defineProperty(cell, "applyRange", {
          configurable: true,
          writable: true,
          value: (preset: unknown) => {
            const tf =
              preset && typeof preset === "object" && typeof (preset as { tf?: unknown }).tf === "string"
                ? (preset as { tf: string }).tf
                : undefined;
            coordinator.notifyNavigationLocked(cell.id, undefined, tf);
          },
        });
      } catch {
        record.lockedApplyRange = undefined;
      }
    }

    const chart = cell.chart;
    if (typeof chart.addNativeIndicator === "function" && !record.lockedAddNativeIndicator) {
      const hadOwn = Object.prototype.hasOwnProperty.call(chart, "addNativeIndicator");
      const original = chart.addNativeIndicator;
      record.lockedAddNativeIndicator = original;
      record.hadOwnAddNativeIndicator = hadOwn;
      try {
        Object.defineProperty(chart, "addNativeIndicator", {
          configurable: true,
          writable: true,
          value: (type: string, opts?: { inputs?: Record<string, InputValue> }) => {
            const handle = original.call(chart, type, opts);
            const inSnapshotReadOnly =
              record.readOnly ||
              (coordinator.snapshotReplayState.active &&
                coordinator.snapshotReplayState.cellId === cell.id);
            if (type === "po3" && inSnapshotReadOnly && !record.restoringLiveIndicators) {
              coordinator.projectionController.runWithSyncGuard(cell.id, () => {
                if (typeof handle?.remove === "function") {
                  handle.remove();
                } else if (typeof handle?.setVisible === "function") {
                  handle.setVisible(false);
                }
              });
            }
            return handle;
          },
        });
      } catch {
        record.lockedAddNativeIndicator = undefined;
      }
    }
  }

  private unlockCellNavigation(record: CellBindingRecord): void {
    this.setCellChartOcclusion(record, null);
    const cell = record.cell;
    if (record.lockedSetSymbol) {
      try {
        if (record.hadOwnSetSymbol) {
          Object.defineProperty(cell, "setSymbol", {
            configurable: true,
            writable: true,
            value: record.lockedSetSymbol,
          });
        } else {
          delete (cell as unknown as Record<string, unknown>).setSymbol;
        }
      } catch {
        // Ignore restore errors
      }
      record.lockedSetSymbol = undefined;
      record.hadOwnSetSymbol = undefined;
    }

    if (record.lockedSetTimeframe) {
      try {
        if (record.hadOwnSetTimeframe) {
          Object.defineProperty(cell, "setTimeframe", {
            configurable: true,
            writable: true,
            value: record.lockedSetTimeframe,
          });
        } else {
          delete (cell as unknown as Record<string, unknown>).setTimeframe;
        }
      } catch {
        // Ignore restore errors
      }
      record.lockedSetTimeframe = undefined;
      record.hadOwnSetTimeframe = undefined;
    }

    if (record.lockedApplyRange) {
      try {
        if (record.hadOwnApplyRange) {
          Object.defineProperty(cell, "applyRange", {
            configurable: true,
            writable: true,
            value: record.lockedApplyRange,
          });
        } else {
          delete (cell as unknown as Record<string, unknown>).applyRange;
        }
      } catch {
        // Ignore restore errors
      }
      record.lockedApplyRange = undefined;
      record.hadOwnApplyRange = undefined;
    }

    if (record.lockedAddNativeIndicator) {
      const chart = cell.chart;
      try {
        if (record.hadOwnAddNativeIndicator) {
          Object.defineProperty(chart, "addNativeIndicator", {
            configurable: true,
            writable: true,
            value: record.lockedAddNativeIndicator,
          });
        } else {
          delete (chart as unknown as Record<string, unknown>).addNativeIndicator;
        }
      } catch {
        // Ignore restore errors
      }
      record.lockedAddNativeIndicator = undefined;
      record.hadOwnAddNativeIndicator = undefined;
    }
  }

  private notifyNavigationLocked(
    cellId: string,
    attemptedSymbol?: string,
    attemptedTimeframe?: string,
  ): void {
    this.onSnapshotNavigationLocked?.({
      cellId,
      ...(attemptedSymbol !== undefined ? { attemptedSymbol } : {}),
      ...(attemptedTimeframe !== undefined ? { attemptedTimeframe } : {}),
    });
    this.ws.toast?.(
      this.locale === "zh-CN"
        ? "快照回放为只读模式：请先退出快照回放再切换标的或周期。"
        : "Snapshot Replay is read-only: exit Snapshot Replay before switching symbol or timeframe.",
      "info",
    );
  }

  private notifyWorkspaceReplayBlocked(): void {
    this.onWorkspaceReplayBlocked?.(this.snapshotReplayState);
    this.ws.toast?.(
      this.locale === "zh-CN"
        ? "只读快照回放激活期间禁止启动 K 线回放。"
        : "Bar Replay is blocked while Snapshot Chart Replay is active.",
      "info",
    );
  }

  private async loadLocalOlderBarsForIntersections(
    record: CellBindingRecord,
    earliestLoadedTime: number | null,
  ): Promise<
    readonly {
      time: number;
      open: number;
      high: number;
      low: number;
      close: number;
      volume?: number;
    }[]
  > {
    if (
      this.destroyed ||
      record.readOnly ||
      typeof this.gatewayClient.queryBars !== "function"
    ) {
      return [];
    }
    const { instrumentId, timeframe } = record;
    const PAGE_SIZE = 5_000;
    const MAX_LOCAL_BARS = 100_000;
    const byTime = new Map<
      number,
      { time: number; open: number; high: number; low: number; close: number; volume?: number }
    >();
    let cursorBeforeTs: number | undefined =
      earliestLoadedTime != null && Number.isFinite(earliestLoadedTime)
        ? earliestLoadedTime
        : undefined;

    while (byTime.size < MAX_LOCAL_BARS) {
      if (
        this.destroyed ||
        record.instrumentId !== instrumentId ||
        record.timeframe !== timeframe
      ) {
        return [];
      }
      let view;
      try {
        view = await this.gatewayClient.queryBars(
          instrumentId,
          timeframe,
          Date.now(),
          PAGE_SIZE,
          false,
          cursorBeforeTs,
          undefined,
          true,
        );
      } catch {
        break;
      }
      const normalized = normalizeOhlcvBars(view.bars);
      const filtered =
        cursorBeforeTs !== undefined
          ? normalized.filter((b) => b.time < cursorBeforeTs!)
          : normalized;
      if (filtered.length === 0) break;
      for (const bar of filtered) {
        if (byTime.size >= MAX_LOCAL_BARS) break;
        byTime.set(bar.time, bar);
      }
      const oldestTs = filtered[0]!.time;
      if (
        (cursorBeforeTs !== undefined && oldestTs >= cursorBeforeTs) ||
        view.bars.length < PAGE_SIZE
      ) {
        break;
      }
      cursorBeforeTs = oldestTs;
    }

    return Array.from(byTime.values()).sort((a, b) => a.time - b.time);
  }

  private async handleCreateOverlay(
    record: CellBindingRecord,
    input: CreateCanvasOverlayInput,
  ): Promise<ChartOverlay | null> {
    const epochAtStart = this.replayTransitionEpoch;
    if (this.destroyed || this.isCellWriteLocked(record)) return null;
    const nowTs = Date.now();
    const overlay: ChartOverlay = {
      overlayId: input.overlayId,
      instrumentId: record.instrumentId,
      kind: input.kind,
      source: "HUMAN",
      title: input.title,
      geometry: input.geometry,
      lineage: [],
      createdTs: nowTs,
      updatedTs: nowTs,
      active: true,
    };
    if (this.destroyed || this.isCellWriteLocked(record)) return null;
    const saved = await this.gatewayClient.upsertOverlay(overlay);
    if (
      this.destroyed ||
      this.isCellWriteLocked(record) ||
      this.replayTransitionEpoch !== epochAtStart
    ) {
      return null;
    }
    this.upsertLocalPersistedOverlay(record.instrumentId, saved);
    return saved;
  }

  private async handleEditOverlayGeometry(
    record: CellBindingRecord,
    overlayId: string,
    geometry: ChartOverlayGeometry,
    title?: string,
  ): Promise<ChartOverlay | null> {
    const epochAtStart = this.replayTransitionEpoch;
    if (this.destroyed || this.isCellWriteLocked(record)) return null;
    const patch = { geometry, ...(title !== undefined ? { title } : {}) };
    const existing = this.findOverlayInRecord(record, overlayId);

    if (overlayId.startsWith("draft:") && existing) {
      const promoted = this.buildHumanLineagePromotion(existing, geometry, title);
      const saved = await this.gatewayClient.upsertOverlay(promoted);
      if (
        this.destroyed ||
        this.isCellWriteLocked(record) ||
        this.replayTransitionEpoch !== epochAtStart
      ) {
        return null;
      }
      this.upsertLocalPersistedOverlay(record.instrumentId, saved);
      return saved;
    }

    try {
      const saved = await this.gatewayClient.editOverlayAsHuman(overlayId, patch);
      if (
        this.destroyed ||
        this.isCellWriteLocked(record) ||
        this.replayTransitionEpoch !== epochAtStart
      ) {
        return null;
      }
      this.upsertLocalPersistedOverlay(record.instrumentId, saved);
      return saved;
    } catch (error) {
      const isNotFound = error instanceof GatewayHttpError && error.statusCode === 404;
      if (!isNotFound || !existing || existing.source === "HUMAN") {
        throw error;
      }
      if (
        this.destroyed ||
        this.isCellWriteLocked(record) ||
        this.replayTransitionEpoch !== epochAtStart
      ) {
        return null;
      }
      const promoted = this.buildHumanLineagePromotion(existing, geometry, title);
      const saved = await this.gatewayClient.upsertOverlay(promoted);
      if (
        this.destroyed ||
        this.isCellWriteLocked(record) ||
        this.replayTransitionEpoch !== epochAtStart
      ) {
        return null;
      }
      this.upsertLocalPersistedOverlay(record.instrumentId, saved);
      return saved;
    }
  }

  private buildHumanLineagePromotion(
    existing: ChartOverlay,
    geometry: ChartOverlayGeometry,
    title?: string,
  ): ChartOverlay {
    const nowTs = Date.now();
    const rootOverlayId = existing.lineage[0]?.rootOverlayId ?? existing.overlayId;
    const { timeframe: _ignoredTimeframe, ...rest } = existing;
    return {
      ...rest,
      overlayId: `ov-human-${nowTs}-${Math.random().toString(36).slice(2, 8)}`,
      source: "HUMAN",
      title: title ?? existing.title,
      geometry,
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
  }

  private async handleDeactivateOverlay(
    record: CellBindingRecord,
    overlayId: string,
  ): Promise<ChartOverlay | null> {
    const epochAtStart = this.replayTransitionEpoch;
    if (this.destroyed || this.isCellWriteLocked(record)) return null;
    if (overlayId.startsWith("draft:")) {
      return null;
    }
    if (this.gatewayClient.deactivateOverlay) {
      const deactivated = await this.gatewayClient.deactivateOverlay(overlayId);
      if (
        this.destroyed ||
        this.isCellWriteLocked(record) ||
        this.replayTransitionEpoch !== epochAtStart
      ) {
        return null;
      }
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
        this.ws.toast?.(
          this.locale === "zh-CN"
            ? `已软停用图元，但有 ${impactedCount} 条活跃预警仍引用该图元（未自动修改）${names ? `：${names}` : ""}。`
            : `Overlay soft-deactivated, but ${impactedCount} active alert(s) still reference it${names ? `: ${names}` : ""}.`,
          "info",
        );
      }
      this.upsertLocalPersistedOverlay(record.instrumentId, deactivated);
      return deactivated;
    }
    const existing = this.findOverlayInRecord(record, overlayId);
    if (!existing || this.destroyed || this.isCellWriteLocked(record)) return null;
    const deactivated = await this.gatewayClient.upsertOverlay({
      ...existing,
      active: false,
      updatedTs: Date.now(),
    });
    if (
      this.destroyed ||
      this.isCellWriteLocked(record) ||
      this.replayTransitionEpoch !== epochAtStart
    ) {
      return null;
    }
    this.upsertLocalPersistedOverlay(record.instrumentId, deactivated);
    return deactivated;
  }

  private async handleRestoreOverlay(
    record: CellBindingRecord,
    overlay: ChartOverlay,
  ): Promise<ChartOverlay | null> {
    const epochAtStart = this.replayTransitionEpoch;
    if (this.destroyed || this.isCellWriteLocked(record)) return null;
    const restored = await this.gatewayClient.upsertOverlay({
      ...overlay,
      active: true,
      updatedTs: Date.now(),
    });
    if (
      this.destroyed ||
      this.isCellWriteLocked(record) ||
      this.replayTransitionEpoch !== epochAtStart
    ) {
      return null;
    }
    this.upsertLocalPersistedOverlay(record.instrumentId, restored);
    return restored;
  }

  private findOverlayInRecord(
    record: CellBindingRecord,
    overlayId: string,
  ): ChartOverlay | undefined {
    const all = reconcileCellOverlays(
      record.persistedOverlays,
      record.projectedOverlays,
      this.drafts,
      record.instrumentId,
    );
    return all.find((ov) => ov.overlayId === overlayId);
  }

  private upsertLocalPersistedOverlay(
    instrumentId: string,
    overlay: ChartOverlay,
    options?: { readonly ignoreReplayBindings?: boolean },
  ): void {
    for (const binding of this.cellBindings.values()) {
      if (binding.instrumentId !== instrumentId || binding.readOnly) continue;
      if (overlay.lifecycle?.evaluationTimeframe && overlay.lifecycle.evaluationTimeframe !== binding.timeframe) continue;
      if (
        options?.ignoreReplayBindings &&
        (binding.barReplayActive ||
          binding.barReplayCursorTs !== null ||
          Boolean(binding.cell.chart.replay?.state.active) ||
          this.isWorkspaceReplayLocked())
      ) {
        continue;
      }
      const next = binding.persistedOverlays.filter(
        (ov) => ov.overlayId !== overlay.overlayId,
      );
      if (overlay.active) {
        next.push(overlay);
      }
      binding.persistedOverlays = next;
      this.syncBindingOverlays(binding);
    }
  }

  private syncBindingOverlays(
    record: CellBindingRecord,
    snapshotOverlaysOverride?: readonly ChartOverlay[],
    overrideCutoffTs?: number,
  ): void {
    const context = this.buildDrawingContext(
      record.instrumentId,
      record.fallbackEndTs,
      record.cell.chart,
    );
    if (record.readOnly) {
      const snapshotCutoffTs = overrideCutoffTs ?? this.activeSnapshotPayload?.snapshot.cutoffTs ?? this.snapshotReplayState.snapshot?.cutoffTs;
      const rawSnapshotOverlays = snapshotOverlaysOverride ?? this.activeSnapshotOverlays;
      const pitSnapshotOverlays =
        snapshotCutoffTs !== undefined && Number.isFinite(snapshotCutoffTs)
          ? rawSnapshotOverlays.filter((ov) => {
              if (ov.source !== "HUMAN" && ov.source !== "AI") return true;
              if (!Number.isFinite(ov.createdTs) || ov.createdTs > snapshotCutoffTs) return false;
              const effectiveUpdatedTs = ov.updatedTs ?? ov.createdTs;
              return Number.isFinite(effectiveUpdatedTs) && effectiveUpdatedTs <= snapshotCutoffTs;
            })
          : rawSnapshotOverlays;
      const filteredSnapshot = capDormantBoxOverlays(
        filterChartOverlays(pitSnapshotOverlays.map(o => thesisAt(o, snapshotCutoffTs ?? 0)), this.overlayFilter, record.timeframe),
      );
      record.displayOverlays = filteredSnapshot;
      record.visibleEditableOverlays = [];
      record.drawingBridge.syncSnapshotDrawings(filteredSnapshot.filter(o => o.kind === "drawing"), context);
      this.projectionController.syncOverlays(record.cell.id, filteredSnapshot);
      this.notifyCellOverlayListeners(record.cell.id);
      return;
    }

    const combined = reconcileCellOverlays(
      record.persistedOverlays,
      record.projectedOverlays,
      this.drafts,
      record.instrumentId,
    );
    const isBacktestAbsoluteCutoff =
      record.barReplayCursorTs === null &&
      this.backtestReplayReport !== null &&
      Number.isFinite(this.backtestReplayReport.endTs);
    const effectiveOverlayCursorTs =
      record.barReplayCursorTs !== null
        ? record.barReplayCursorTs
        : isBacktestAbsoluteCutoff
          ? this.backtestReplayReport!.endTs
          : null;
    const replayProjected = projectOverlaysForBarReplayCursor(
      combined,
      effectiveOverlayCursorTs,
      effectiveOverlayCursorTs !== null
        ? {
            timeframe: record.timeframe,
            ...(isBacktestAbsoluteCutoff
              ? { cursorIsAbsoluteCutoff: true }
              : { closedBarTimes: this.collectClosedBarTimes(record, record.barReplayCursorTs!) }),
          }
        : undefined,
    );
    const filtered = capDormantBoxOverlays(
      filterChartOverlays(replayProjected, this.overlayFilter, record.timeframe),
    );
    record.displayOverlays = filtered;
    const editable = filtered.filter((ov) => isEditableDrawingOverlay(ov));
    const readOnlyProjected = filtered.filter((ov) => !isEditableDrawingOverlay(ov));

    record.visibleEditableOverlays = editable;
    record.drawingBridge.syncOverlays(editable, context);
    this.projectionController.syncOverlays(record.cell.id, readOnlyProjected);
    if (
      this.activeGhostSetupDrawing &&
      (this.activeGhostSetupCellId === null || this.activeGhostSetupCellId === record.cell.id)
    ) {
      this.applyGhostSetupDrawingToCell(record.cell, this.activeGhostSetupDrawing);
    }
    this.notifyCellOverlayListeners(record.cell.id);
  }

  private collectClosedBarTimes(record: CellBindingRecord, cursorTs: number): number[] {
    if (!Number.isFinite(cursorTs) || cursorTs <= NO_CLOSED_REPLAY_BAR_TS) {
      return [];
    }
    const times = new Set<number>();
    if (record.bars.length > 0) {
      const pitCutoffTs = expectedBarCloseTs(cursorTs, record.timeframe);
      for (const bar of record.bars) {
        if (!bar.isClosed) continue;
        if (bar.tsEvent > cursorTs) continue;
        const avail = bar.tsAvailable ?? expectedBarCloseTs(bar.tsEvent, record.timeframe);
        if (avail > pitCutoffTs) continue;
        times.add(bar.tsEvent);
      }
      return Array.from(times).sort((a, b) => a - b);
    }
    const chartBars = record.cell.chart.bars?.() ?? [];
    for (const bar of chartBars) {
      if (bar.time <= cursorTs && !isSyntheticGapSlotOhlcv(bar)) {
        times.add(bar.time);
      }
    }
    return Array.from(times).sort((a, b) => a - b);
  }

  private buildDrawingContext(
    instrumentId: string,
    fallbackEndTs?: number,
    chart?: Vela,
  ): DrawingBridgeContext {
    const inst = resolveInstrumentForSymbol(instrumentId, this.instruments);
    return {
      instrumentId,
      ...(inst ? { priceTick: inst.priceTick, priceScale: inst.priceScale } : {}),
      ...(fallbackEndTs !== undefined ? { fallbackEndTs } : {}),
      ...(this.suppressInlineKeyLevelLabels && supportsPricePaneMetrics(chart)
        ? { suppressInlineKeyLevelLabels: true }
        : {}),
    };
  }

  private resolveTargetCell(explicitCellId?: string): VelaWorkspaceCellLike | null {
    const cells = this.ws.cells();
    if (explicitCellId) {
      const found = cells.find((c) => c.id === explicitCellId);
      if (found) return found;
    }
    return this.ws.active ?? cells[0] ?? null;
  }

  private resolveCellInstrumentId(cell: VelaWorkspaceCellLike): string {
    const raw = cell.chart?.market?.symbol ?? cell.symbol;
    const resolved = resolveInstrumentForSymbol(raw, this.instruments);
    return resolved?.instrumentId ?? raw;
  }

  private resolveCellTimeframe(cell: VelaWorkspaceCellLike): Timeframe {
    const raw = cell.chart?.market?.timeframe ?? cell.timeframe;
    return velaTimeframeToTalaria(raw) ?? this.defaultTimeframe;
  }

  private centerViewportOnTriggerBar(
    chart: Vela,
    sortedBars: readonly BarRecord[],
    timeframe: Timeframe,
    triggerBarTs: number | null,
  ): void {
    if (sortedBars.length === 0 || typeof chart.setVisibleRange !== "function") return;
    const targetTs = triggerBarTs ?? sortedBars[sortedBars.length - 1]!.tsEvent;
    const tfMs = timeframeToMs(timeframe);
    const span = tfMs * 60;
    const earliestTs = sortedBars[0]!.tsEvent;
    const latestTs = sortedBars[sortedBars.length - 1]!.tsEvent;

    let from = targetTs - Math.round(span * 0.65);
    let to = targetTs + Math.round(span * 0.35);
    if (from < earliestTs - tfMs * 2) {
      from = earliestTs - tfMs * 2;
      to = Math.max(to, from + span);
    }
    if (to < targetTs + tfMs * 2) {
      to = targetTs + tfMs * 2;
    }
    if (to > latestTs + tfMs * 6) {
      to = latestTs + tfMs * 6;
    }
    chart.setVisibleRange({ from, to });
  }

  private applyTriggerTimelineMark(
    chart: Vela,
    snapshotId: string,
    triggerBarTs: number | null,
    triggerLabel: string | null,
  ): void {
    if (triggerBarTs === null || !chart.marks) return;
    try {
      const snapTriggerLabel = this.locale === "zh-CN" ? "快照触发" : "Snapshot Trigger";
      chart.marks.defineGroup({ id: "snapshot-trigger", label: snapTriggerLabel });
      chart.marks.add({
        id: `snapshot-trigger:${snapshotId}`,
        group: "snapshot-trigger",
        time: triggerBarTs,
        glyph: {
          shape: "diamond",
          color: "#f59e0b",
          letter: "!",
        },
        title: triggerLabel ?? snapTriggerLabel,
      });
    } catch {
      // Ignore if marks are unsupported on a test mock
    }
  }

  private clearTriggerTimelineMark(chart: Vela, snapshotId: string | null): void {
    if (!snapshotId || !chart.marks) return;
    try {
      chart.marks.remove(`snapshot-trigger:${snapshotId}`);
    } catch {
      // Ignore if marks are unsupported on a test mock
    }
  }

  private registerStructureAlertDrawingAction(): void {
    const coordinator = this;
    this.unregisterDrawingActionFn = registerDrawingAction({
      id: TALARIA_CREATE_STRUCTURE_ALERT_ACTION_ID,
      icon: "bell",
      label: msg(TALARIA_CREATE_STRUCTURE_ALERT_ACTION_ID, "Create Structure Alert"),
      order: 10,
      surfaces: ["toolbar", "settings"],
      when: (drawing) => {
        if (velaTypeToOverlayKind(drawing.type) === null) {
          return false;
        }
        const ownerBinding = coordinator.findBindingForDrawing(drawing.id);
        if (ownerBinding?.readOnly) {
          return false;
        }
        if (
          !ownerBinding &&
          coordinator.snapshotReplayState.active &&
          coordinator.snapshotReplayState.cellId === coordinator.ws.active?.id
        ) {
          return false;
        }
        return true;
      },
      run: (ctx, drawing) => {
        void coordinator.createAlertFromDrawing(ctx, drawing);
      },
    });
  }

  private registerWakeAiDrawingAction(): void {
    const coordinator = this;
    this.unregisterWakeAiDrawingActionFn = registerDrawingAction({
      id: TALARIA_WAKE_AI_DRAWING_ACTION_ID,
      icon: "talaria-connect",
      label: msg(TALARIA_WAKE_AI_DRAWING_ACTION_ID, "Wake AI"),
      order: 12,
      surfaces: ["toolbar", "settings"],
      when: (drawing) => {
        if (velaTypeToOverlayKind(drawing.type) === null) {
          return false;
        }
        const ownerBinding = coordinator.findBindingForDrawing(drawing.id);
        if (ownerBinding?.readOnly) {
          return false;
        }
        if (
          !ownerBinding &&
          coordinator.snapshotReplayState.active &&
          coordinator.snapshotReplayState.cellId === coordinator.ws.active?.id
        ) {
          return false;
        }
        return true;
      },
      run: (ctx, drawing) => {
        const binding =
          coordinator.findBindingByChart(ctx.chart) ??
          coordinator.findBindingForDrawing(drawing.id) ??
          coordinator.cellBindings.get(coordinator.ws.active?.id ?? "");
        if (!binding || binding.readOnly) return;
        const overlayId = binding.drawingBridge.getOverlayIdForDrawing(drawing.id);
        if (overlayId) {
          const selection = coordinator.selectOverlayInCell(binding, overlayId);
          if (selection) {
            coordinator.onWakeAiDrawingRequest?.(selection);
          }
        }
      },
    });
  }

  private registerTradePlanDrawingAction(): void {
    const coordinator = this;
    this.unregisterTradePlanDrawingActionFn = registerDrawingAction({
      id: TALARIA_CREATE_TRADE_PLAN_ACTION_ID,
      icon: "talaria-execution",
      label: msg(TALARIA_CREATE_TRADE_PLAN_ACTION_ID, "Create Trade Plan Draft"),
      order: 14,
      surfaces: ["toolbar", "settings"],
      when: (drawing) => {
        if (drawing.type !== "position") {
          return false;
        }
        const ownerBinding = coordinator.findBindingForDrawing(drawing.id);
        if (ownerBinding && coordinator.isCellWriteLocked(ownerBinding)) {
          return false;
        }
        if (!ownerBinding && coordinator.isWorkspaceReplayLocked()) {
          return false;
        }
        return true;
      },
      run: (ctx, drawing) => {
        void coordinator.createTradePlanFromDrawing(ctx, drawing);
      },
    });
  }

  private async createTradePlanFromDrawing(
    ctx: WidgetContext,
    drawing: SerializedDrawing,
  ): Promise<void> {
    const binding =
      this.findBindingByChart(ctx.chart) ??
      this.findBindingForDrawing(drawing.id) ??
      this.cellBindings.get(this.ws.active?.id ?? "");
    const epochAtStart = this.replayTransitionEpoch;
    if (!binding || this.isCellWriteLocked(binding)) return;
    const isStillWritable = (): boolean =>
      !this.destroyed &&
      !this.isCellWriteLocked(binding) &&
      this.replayTransitionEpoch === epochAtStart;
    const candidate = extractPositionToolPlanCandidate(drawing, binding.instrumentId);
    if (!candidate) return;
    try {
      if (this.onPositionTradePlanRequest) {
        await this.onPositionTradePlanRequest(candidate, ctx, drawing);
        return;
      }
      if (this.gatewayClient.previewSizing) {
        await this.gatewayClient.previewSizing(candidate.sizingRequest).catch(() => null);
        if (!isStillWritable()) return;
      }
      if (this.gatewayClient.freezeSnapshot && this.gatewayClient.submitDraft) {
        if (!isStillWritable()) return;
        const snap = await this.gatewayClient.freezeSnapshot({
          instrumentId: binding.instrumentId,
          timeframe: binding.timeframe,
          cutoffTs: Date.now(),
          limitBars: 120,
          includeDerivatives: false,
          reason: "MANUAL_VIEW",
        });
        if (!isStillWritable()) return;
        const isZh = this.locale === "zh-CN";
        const dirLabel = isZh
          ? candidate.direction === "long"
            ? "做多"
            : "做空"
          : candidate.direction.toUpperCase();
        await this.gatewayClient.submitDraft({
          instrumentId: binding.instrumentId,
          snapshotId: snap.snapshotId,
          kind: "trade_plan",
          title: isZh
            ? `仓位工具 ${dirLabel} ${binding.instrumentId}`
            : `PositionTool ${dirLabel} ${binding.instrumentId}`,
          rationale: isZh
            ? `图表仓位工具 止损=${candidate.planPayload.stopLossPrice}`
            : `Chart PositionTool SL=${candidate.planPayload.stopLossPrice}`,
          evidenceRefs: [`${snap.snapshotId}#bar`],
          payload: { ...candidate.planPayload, snapshotId: snap.snapshotId },
          source: "HUMAN",
        });
      }
    } catch (error) {
      this.onError?.(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private getCellLogicalBarsForWakeup(
    record: CellBindingRecord,
  ): ReadonlyArray<{
    readonly time: number;
    readonly open?: number;
    readonly high?: number;
    readonly low?: number;
    readonly close?: number;
    readonly volume?: number;
  }> {
    const chartWithBars = record.cell.chart as unknown as {
      bars?: () => ReadonlyArray<{
        readonly time: number;
        readonly open?: number;
        readonly high?: number;
        readonly low?: number;
        readonly close?: number;
        readonly volume?: number;
      }>;
    };
    if (typeof chartWithBars.bars === "function") {
      try {
        const liveBars = chartWithBars.bars();
        if (Array.isArray(liveBars) && liveBars.length > 0) {
          return liveBars;
        }
      } catch {
        // Fallback to cached bars
      }
    }
    return record.bars.map((b) => ({
      time: b.tsEvent,
      open: Number(b.open),
      high: Number(b.high),
      low: Number(b.low),
      close: Number(b.close),
      volume: Number(b.volume),
    }));
  }

  private getCellBarsForWakeup(
    record: CellBindingRecord,
  ): ReadonlyArray<{
    readonly time: number;
    readonly open?: number;
    readonly high?: number;
    readonly low?: number;
    readonly close?: number;
    readonly volume?: number;
  }> {
    const logicalBars = this.getCellLogicalBarsForWakeup(record);
    const realBars = logicalBars.filter((bar) => !isInvisibleGapSlot(bar));
    return realBars.length > 0 ? realBars : logicalBars;
  }

  private resolveNearestBarTime(record: CellBindingRecord, rawTime: number): number {
    const bars = this.getCellBarsForWakeup(record);
    if (bars.length === 0) return rawTime;
    let best = bars[0]!.time;
    let bestDiff = Math.abs(best - rawTime);
    for (let i = 1; i < bars.length; i += 1) {
      const candidate = bars[i]!.time;
      const diff = Math.abs(candidate - rawTime);
      if (diff < bestDiff) {
        best = candidate;
        bestDiff = diff;
      }
    }
    return best;
  }

  private resolveLogicalBarTime(record: CellBindingRecord, logical: number): number | null {
    if (!Number.isFinite(logical)) return null;
    const logicalBars = this.getCellLogicalBarsForWakeup(record);
    if (logicalBars.length === 0) return null;
    const clampedIdx = Math.min(logicalBars.length - 1, Math.max(0, Math.round(logical)));
    const slot = logicalBars[clampedIdx];
    if (!slot) return null;
    return this.resolveNearestBarTime(record, slot.time);
  }

  private getCellVisibleRange(
    record: CellBindingRecord,
  ): { readonly from: number; readonly to: number } | null {
    const chartWithRange = record.cell.chart as
      | { getVisibleRange?: () => { readonly from: number; readonly to: number } | null }
      | undefined;
    if (typeof chartWithRange?.getVisibleRange === "function") {
      const chartVisible = chartWithRange.getVisibleRange();
      if (chartVisible) return chartVisible;
    }
    const renderer = record.cell.chart?.renderer as
      | { getVisibleRange?: () => { readonly from: number; readonly to: number } | null }
      | undefined;
    return typeof renderer?.getVisibleRange === "function" ? renderer.getVisibleRange() : null;
  }

  private resolvePointerBarTime(
    record: CellBindingRecord,
    clientX: number,
    fallbackCrossTime: number | null,
  ): number | null {
    if (fallbackCrossTime !== null && Number.isFinite(fallbackCrossTime)) {
      return this.resolveNearestBarTime(record, fallbackCrossTime);
    }
    const renderer = record.cell.chart?.renderer as
      | {
          clientXToLogical?: (x: number) => number | null;
          getVisibleRange?: () => { readonly from: number; readonly to: number } | null;
        }
      | undefined;
    if (typeof renderer?.clientXToLogical === "function" && Number.isFinite(clientX)) {
      const logical = renderer.clientXToLogical(clientX);
      if (logical !== null && Number.isFinite(logical)) {
        const byLogical = this.resolveLogicalBarTime(record, logical);
        if (byLogical !== null) return byLogical;
      }
    }
    const host = record.cell.host;
    const visible = this.getCellVisibleRange(record);
    const bars = this.getCellBarsForWakeup(record);
    const fromTs = visible?.from ?? bars[0]?.time;
    const toTs = visible?.to ?? bars[bars.length - 1]?.time;
    if (fromTs === undefined || toTs === undefined) return null;
    const canvasEl =
      host && typeof host.querySelector === "function" ? host.querySelector("canvas") : null;
    const canvasRect =
      canvasEl && typeof canvasEl.getBoundingClientRect === "function"
        ? canvasEl.getBoundingClientRect()
        : null;
    const rect =
      canvasRect && canvasRect.width > 0
        ? canvasRect
        : host && typeof host.getBoundingClientRect === "function"
          ? host.getBoundingClientRect()
          : null;
    if (rect && rect.width > 0) {
      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      const approxTs = Math.round(fromTs + (toTs - fromTs) * ratio);
      return this.resolveNearestBarTime(record, approxTs);
    }
    return bars[bars.length - 1]?.time ?? null;
  }

  private formatBarStamp(ts: number): string {
    const d = new Date(ts);
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const hh = String(d.getHours()).padStart(2, "0");
    const min = String(d.getMinutes()).padStart(2, "0");
    return `${mm}-${dd} ${hh}:${min}`;
  }

  private applyWakeupHighlight(
    record: CellBindingRecord,
    range: { readonly from: number; readonly to: number } | null,
  ): void {
    const renderer = record.cell.chart?.renderer as
      | {
          supports?: (feature: string) => boolean;
          set?: (feature: string, value: unknown) => void;
        }
      | undefined;
    if (!renderer || typeof renderer.set !== "function") return;
    if (typeof renderer.supports === "function" && !renderer.supports("highlights")) {
      return;
    }
    try {
      if (!range) {
        renderer.set("highlights", []);
      } else {
        const tfMs = timeframeToMs(record.timeframe);
        renderer.set("highlights", [
          {
            from: range.from,
            to: range.to + tfMs,
            color: "rgba(56, 189, 248, 0.22)",
          },
        ]);
      }
    } catch {
      // Ignore on mock renderers
    }
  }

  private selectBarInCell(record: CellBindingRecord, ts: number): ChartWakeupSelection {
    const resolvedTs = this.resolveNearestBarTime(record, ts);
    const bars = this.getCellBarsForWakeup(record);
    const matchedBar = bars.find((b) => b.time === resolvedTs);
    const inst = resolveInstrumentForSymbol(record.instrumentId, this.instruments);
    const price =
      matchedBar?.close !== undefined && Number.isFinite(matchedBar.close)
        ? quantizePriceToDecimalStr(matchedBar.close, {
            ...(inst ? { priceTick: inst.priceTick, priceScale: inst.priceScale } : {}),
          })
        : undefined;
    const selection: ChartWakeupSelection = {
      cellId: record.cell.id,
      instrumentId: record.instrumentId,
      timeframe: record.timeframe,
      anchor: {
        kind: "single_bar",
        startTs: resolvedTs,
        endTs: resolvedTs,
        barCount: 1,
        ...(price !== undefined ? { price } : {}),
        label:
          price !== undefined
            ? `${this.formatBarStamp(resolvedTs)} @ ${price}`
            : this.formatBarStamp(resolvedTs),
      },
    };
    this.updateWakeupSelection(selection);
    this.syncWakeupHighlightsToSelection();
    return selection;
  }

  private selectBarRangeInCell(
    record: CellBindingRecord,
    rawStartTs: number,
    rawEndTs: number,
  ): ChartWakeupSelection {
    const a = this.resolveNearestBarTime(record, rawStartTs);
    const b = this.resolveNearestBarTime(record, rawEndTs);
    const startTs = Math.min(a, b);
    const endTs = Math.max(a, b);
    if (startTs === endTs) {
      return this.selectBarInCell(record, startTs);
    }
    const bars = this.getCellBarsForWakeup(record);
    const countInBars = bars.filter((bar) => bar.time >= startTs && bar.time <= endTs).length;
    const barCount =
      countInBars > 0
        ? countInBars
        : Math.max(2, Math.round((endTs - startTs) / timeframeToMs(record.timeframe)) + 1);
    const selection: ChartWakeupSelection = {
      cellId: record.cell.id,
      instrumentId: record.instrumentId,
      timeframe: record.timeframe,
      anchor: {
        kind: "bar_range",
        startTs,
        endTs,
        barCount,
        label: `${this.formatBarStamp(startTs)} ~ ${this.formatBarStamp(endTs)} (${barCount})`,
      },
    };
    this.updateWakeupSelection(selection);
    this.syncWakeupHighlightsToSelection();
    return selection;
  }

  private selectOverlayInCell(
    record: CellBindingRecord,
    overlayId: string,
  ): ChartWakeupSelection | null {
    const overlay = this.findOverlayInRecord(record, overlayId);
    if (!overlay) return null;
    const bars = this.getCellBarsForWakeup(record);
    const fallbackTs = bars[bars.length - 1]?.time ?? overlay.updatedTs;
    let startTs = fallbackTs;
    let endTs = fallbackTs;
    let price: DecimalStr | undefined;
    if (overlay.geometry.kind === "key_level") {
      startTs = overlay.geometry.startTs;
      endTs = overlay.geometry.endTs ?? fallbackTs;
      price = overlay.geometry.price;
    } else if (overlay.geometry.kind === "zone" || overlay.geometry.kind === "confluence_band") {
      startTs = overlay.geometry.startTs;
      endTs = overlay.geometry.endTs ?? fallbackTs;
      price = overlay.geometry.upperPrice;
    } else if (overlay.geometry.kind === "trendline") {
      startTs = overlay.geometry.start.ts;
      endTs = overlay.geometry.end.ts;
      price = overlay.geometry.end.price;
    } else if (overlay.geometry.kind === "channel") {
      startTs = Math.min(overlay.geometry.upperStart.ts, overlay.geometry.lowerStart.ts);
      endTs = Math.max(overlay.geometry.upperEnd.ts, overlay.geometry.lowerEnd.ts);
      price = overlay.geometry.upperEnd.price;
    } else if (overlay.geometry.kind === "annotation") {
      startTs = overlay.geometry.anchor.ts;
      endTs = overlay.geometry.anchor.ts;
      price = overlay.geometry.anchor.price;
    } else if (overlay.geometry.kind === "drawing" && overlay.geometry.anchors.length > 0) {
      const times = overlay.geometry.anchors.map((a) => a.ts);
      startTs = Math.min(...times);
      endTs = Math.max(...times);
      price = overlay.geometry.anchors[0]!.price;
    }
    const normalizedStart = Math.min(startTs, endTs);
    const normalizedEnd = Math.max(startTs, endTs);
    const selection: ChartWakeupSelection = {
      cellId: record.cell.id,
      instrumentId: record.instrumentId,
      timeframe: record.timeframe,
      anchor: {
        kind: "overlay",
        overlayId: overlay.overlayId,
        overlayTitle: overlay.title,
        overlaySource: overlay.source,
        overlayKind: overlay.kind,
        startTs: normalizedStart,
        endTs: normalizedEnd,
        ...(price !== undefined ? { price } : {}),
        label: (() => {
          const sourceLabel = getWorkbenchMessages(this.locale).outputSources[overlay.source];
          const displayTitle =
            overlay.source === "SCRIPT"
              ? localizePluginOverlayTitle(overlay.title, this.locale)
              : overlay.title;
          return price !== undefined
            ? `[${sourceLabel}] ${displayTitle} @ ${price}`
            : `[${sourceLabel}] ${displayTitle}`;
        })(),
      },
    };
    this.updateWakeupSelection(selection);
    this.syncWakeupHighlightsToSelection();
    return selection;
  }

  private bindWakeupInteractionListeners(record: CellBindingRecord): void {
    const renderer = record.cell.chart?.renderer as
      | {
          onClick?: (
            cb: (e: {
              time: number | null;
              paneKind?: string | null;
              logical?: number | null;
            }) => void,
          ) => () => void;
          onCrosshairMove?: (
            cb: (e: {
              time: number | null;
              paneKind?: string | null;
              logical?: number | null;
            }) => void,
          ) => () => void;
          onViewportChange?: (
            cb: (range: { readonly from: number; readonly to: number }) => void,
          ) => () => void;
          getVisibleRange?: () => { readonly from: number; readonly to: number } | null;
          clientXToLogical?: (clientX: number) => number | null;
        }
      | undefined;

    let hasReceivedCrosshair = false;
    let lastCrossTime: number | null = null;
    let lastCrossLogical: number | null = null;
    let lastCrossPaneKind: string | null = null;
    let lastCrossSeq = 0;
    let seenCrossSeq = 0;
    let calibration: {
      minX: number;
      minTime: number;
      maxX: number;
      maxTime: number;
    } | null = null;

    let dragState: {
      readonly downX: number;
      lastClientX: number;
      readonly startTs: number;
      currentTs: number;
      hasDragged: boolean;
    } | null = null;

    const recordCalibration = (clientX: number, time: number): void => {
      if (!Number.isFinite(clientX) || !Number.isFinite(time)) return;
      if (!calibration) {
        calibration = { minX: clientX, minTime: time, maxX: clientX, maxTime: time };
        return;
      }
      if (
        (clientX > calibration.minX && time < calibration.minTime) ||
        (clientX < calibration.maxX && time > calibration.maxTime) ||
        (clientX <= calibration.minX && time > calibration.minTime) ||
        (clientX >= calibration.maxX && time < calibration.maxTime)
      ) {
        calibration = { minX: clientX, minTime: time, maxX: clientX, maxTime: time };
        return;
      }
      if (clientX < calibration.minX) {
        calibration.minX = clientX;
        calibration.minTime = time;
      } else if (clientX === calibration.minX) {
        calibration.minTime = time;
      }
      if (clientX > calibration.maxX) {
        calibration.maxX = clientX;
        calibration.maxTime = time;
      } else if (clientX === calibration.maxX) {
        calibration.maxTime = time;
      }
    };

    const resolveByCalibration = (clientX: number): number | null => {
      if (!calibration) return null;
      if (calibration.minTime === calibration.maxTime) return null;
      if (Math.abs(calibration.maxX - calibration.minX) < 4) return null;
      const logicalBars = this.getCellLogicalBarsForWakeup(record);
      if (logicalBars.length < 2) return null;
      const minIdx = findNearestLogicalIndex(logicalBars, calibration.minTime);
      const maxIdx = findNearestLogicalIndex(logicalBars, calibration.maxTime);
      if (minIdx < 0 || maxIdx < 0 || maxIdx === minIdx) return null;
      const pxPerBar = (calibration.maxX - calibration.minX) / (maxIdx - minIdx);
      if (!Number.isFinite(pxPerBar) || pxPerBar <= 0) return null;

      const estLogical = minIdx + (clientX - calibration.minX) / pxPerBar;
      const visible = this.getCellVisibleRange(record);
      let minVisibleIdx = 0;
      let maxVisibleIdx = logicalBars.length - 1;
      if (visible && Number.isFinite(visible.from) && Number.isFinite(visible.to)) {
        const visFrom = findNearestLogicalIndex(logicalBars, visible.from);
        const visTo = findNearestLogicalIndex(logicalBars, visible.to);
        if (visFrom >= 0 && visTo >= 0) {
          minVisibleIdx = Math.max(0, Math.min(visFrom, visTo));
          maxVisibleIdx = Math.min(logicalBars.length - 1, Math.max(visFrom, visTo));
        }
      }
      const clampedIdx = Math.min(
        maxVisibleIdx,
        Math.max(minVisibleIdx, Math.round(estLogical)),
      );
      const slot = logicalBars[clampedIdx];
      if (!slot) return null;
      return this.resolveNearestBarTime(record, slot.time);
    };

    const resolveInteractiveBarTime = (
      clientX: number,
      preferCrosshair: boolean,
    ): number | null => {
      if (preferCrosshair) {
        if (lastCrossTime !== null && Number.isFinite(lastCrossTime)) {
          return this.resolveNearestBarTime(record, lastCrossTime);
        }
        if (lastCrossLogical !== null && Number.isFinite(lastCrossLogical)) {
          const byCrossLogical = this.resolveLogicalBarTime(record, lastCrossLogical);
          if (byCrossLogical !== null) return byCrossLogical;
        }
      }
      if (typeof renderer?.clientXToLogical === "function" && Number.isFinite(clientX)) {
        const logical = renderer.clientXToLogical(clientX);
        if (logical !== null && Number.isFinite(logical)) {
          const byLogical = this.resolveLogicalBarTime(record, logical);
          if (byLogical !== null) return byLogical;
        }
      }
      const calibrated = resolveByCalibration(clientX);
      if (calibrated !== null) {
        return calibrated;
      }
      if (hasReceivedCrosshair && lastCrossTime === null && Number.isFinite(clientX)) {
        const bars = this.getCellBarsForWakeup(record);
        if (bars.length > 0) {
          if (dragState) {
            if (clientX > dragState.downX) return bars[bars.length - 1]!.time;
            if (clientX < dragState.downX) return bars[0]!.time;
          } else if (calibration && lastCrossPaneKind !== null) {
            if (clientX > calibration.maxX) return bars[bars.length - 1]!.time;
            if (clientX < calibration.minX) return bars[0]!.time;
          }
        }
      }
      const fallback = this.resolvePointerBarTime(record, clientX, null);
      if (fallback !== null && dragState && Number.isFinite(clientX)) {
        if (clientX > dragState.downX && fallback < dragState.startTs) {
          return Math.max(dragState.startTs, dragState.currentTs);
        }
        if (clientX < dragState.downX && fallback > dragState.startTs) {
          return Math.min(dragState.startTs, dragState.currentTs);
        }
      }
      return fallback;
    };

    if (typeof renderer?.onViewportChange === "function") {
      record.unsubs.push(
        renderer.onViewportChange(() => {
          calibration = null;
        }),
      );
    }

    if (typeof record.cell.chart?.on === "function") {
      record.unsubs.push(
        record.cell.chart.on("market:changed", () => {
          calibration = null;
        }),
      );
      record.unsubs.push(
        (
          record.cell.chart.on as (
            event: string,
            handler: (payload: unknown) => void,
          ) => () => void
        )("viewport:changed", () => {
          calibration = null;
        }),
      );
    }

    if (typeof renderer?.onCrosshairMove === "function") {
      record.unsubs.push(
        renderer.onCrosshairMove((e) => {
          hasReceivedCrosshair = true;
          lastCrossTime = e.time;
          lastCrossLogical =
            typeof e.logical === "number" && Number.isFinite(e.logical) ? e.logical : null;
          lastCrossPaneKind = e.paneKind ?? (e.time !== null ? "price" : null);
          lastCrossSeq += 1;

          const crossBarTs =
            e.time !== null && Number.isFinite(e.time)
              ? this.resolveNearestBarTime(record, e.time)
              : lastCrossLogical !== null
                ? this.resolveLogicalBarTime(record, lastCrossLogical)
                : null;

          if (dragState?.hasDragged && crossBarTs !== null) {
            dragState.currentTs = crossBarTs;
            this.applyWakeupHighlight(record, {
              from: Math.min(dragState.startTs, crossBarTs),
              to: Math.max(dragState.startTs, crossBarTs),
            });
          } else if (
            !dragState &&
            this.wakeupPickMode === "range" &&
            this.rangePickAnchorTs !== null &&
            this.rangePickAnchorCellId === record.cell.id &&
            crossBarTs !== null
          ) {
            this.applyWakeupHighlight(record, {
              from: Math.min(this.rangePickAnchorTs, crossBarTs),
              to: Math.max(this.rangePickAnchorTs, crossBarTs),
            });
          }
        }),
      );
    }

    if (typeof renderer?.onClick === "function") {
      record.unsubs.push(
        renderer.onClick((e) => {
          if (record.readOnly || this.snapshotReplayState.active || this.wakeupPickMode === "off") {
            return;
          }
          const clickTs =
            e.time !== null && Number.isFinite(e.time)
              ? e.time
              : typeof e.logical === "number" && Number.isFinite(e.logical)
                ? this.resolveLogicalBarTime(record, e.logical)
                : null;
          if (clickTs === null) {
            return;
          }
          if (this.wakeupPickMode === "single") {
            this.setWakeupPickMode("off");
            this.selectBarInCell(record, clickTs);
            return;
          }
          if (this.wakeupPickMode === "range") {
            if (this.rangePickAnchorTs === null || this.rangePickAnchorCellId !== record.cell.id) {
              this.rangePickAnchorTs = this.resolveNearestBarTime(record, clickTs);
              this.rangePickAnchorCellId = record.cell.id;
              this.selectBarInCell(record, this.rangePickAnchorTs);
            } else {
              const firstTs = this.rangePickAnchorTs;
              this.rangePickAnchorTs = null;
              this.rangePickAnchorCellId = null;
              this.setWakeupPickMode("off");
              this.selectBarRangeInCell(record, firstTs, clickTs);
            }
          }
        }),
      );
    }

    const host = record.cell.host;
    if (!host || typeof host.addEventListener !== "function") {
      return;
    }

    const onPointerDown = (e: PointerEvent) => {
      if (record.readOnly || this.snapshotReplayState.active) return;
      if (e.button !== 0) return;
      if (!e.shiftKey && this.wakeupPickMode !== "range") return;
      const target = e.target as HTMLElement | null;
      if (
        target?.closest(
          'button, input, textarea, select, a, [role="dialog"], [role="menu"], [role="menuitem"], [role="option"], [role="toolbar"]',
        )
      ) {
        return;
      }
      const hasCanvas =
        typeof host.querySelector === "function" && host.querySelector("canvas") !== null;
      const isCanvasTarget =
        typeof HTMLCanvasElement !== "undefined"
          ? target instanceof HTMLCanvasElement
          : target?.tagName?.toUpperCase() === "CANVAS";
      if (hasCanvas && !isCanvasTarget) {
        return;
      }
      if (
        hasReceivedCrosshair &&
        e.pointerType !== "touch" &&
        e.pointerType !== "pen" &&
        lastCrossPaneKind === null &&
        lastCrossTime === null
      ) {
        return;
      }
      const startTs = resolveInteractiveBarTime(e.clientX, true);
      if (startTs === null) return;
      e.stopPropagation();
      e.preventDefault();
      dragState = {
        downX: e.clientX,
        lastClientX: e.clientX,
        startTs,
        currentTs: startTs,
        hasDragged: false,
      };
      if (
        this.wakeupPickMode === "range" &&
        this.rangePickAnchorTs !== null &&
        this.rangePickAnchorCellId === record.cell.id
      ) {
        this.applyWakeupHighlight(record, {
          from: Math.min(this.rangePickAnchorTs, startTs),
          to: Math.max(this.rangePickAnchorTs, startTs),
        });
      } else {
        this.applyWakeupHighlight(record, { from: startTs, to: startTs });
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      const crosshairUpdated = lastCrossSeq !== seenCrossSeq;
      seenCrossSeq = lastCrossSeq;
      if (
        crosshairUpdated &&
        lastCrossTime !== null &&
        Number.isFinite(lastCrossTime) &&
        host.contains(e.target as Node | null)
      ) {
        recordCalibration(e.clientX, lastCrossTime);
      }

      if (!dragState) {
        if (
          this.wakeupPickMode === "range" &&
          this.rangePickAnchorTs !== null &&
          this.rangePickAnchorCellId === record.cell.id &&
          lastCrossTime === null &&
          lastCrossLogical === null &&
          lastCrossPaneKind !== null &&
          host.contains(e.target as Node | null)
        ) {
          const hoverTs = resolveInteractiveBarTime(e.clientX, false);
          if (hoverTs !== null) {
            this.applyWakeupHighlight(record, {
              from: Math.min(this.rangePickAnchorTs, hoverTs),
              to: Math.max(this.rangePickAnchorTs, hoverTs),
            });
          }
        }
        return;
      }
      dragState.lastClientX = e.clientX;
      if (Math.abs(e.clientX - dragState.downX) >= 5) {
        dragState.hasDragged = true;
      }
      if (!dragState.hasDragged) return;

      const nextTs =
        crosshairUpdated && lastCrossTime !== null && Number.isFinite(lastCrossTime)
          ? this.resolveNearestBarTime(record, lastCrossTime)
          : crosshairUpdated && lastCrossLogical !== null && Number.isFinite(lastCrossLogical)
            ? this.resolveLogicalBarTime(record, lastCrossLogical)
            : resolveInteractiveBarTime(e.clientX, false);
      if (nextTs === null) return;
      dragState.currentTs = nextTs;
      this.applyWakeupHighlight(record, {
        from: Math.min(dragState.startTs, nextTs),
        to: Math.max(dragState.startTs, nextTs),
      });
    };

    const onPointerUp = (e: PointerEvent) => {
      if (!dragState) return;
      const activeDrag = dragState;
      dragState = null;
      const isDrag = activeDrag.hasDragged || Math.abs(e.clientX - activeDrag.downX) >= 5;
      if (isDrag) {
        const endTs =
          Math.abs(e.clientX - activeDrag.lastClientX) < 1 && activeDrag.hasDragged
            ? activeDrag.currentTs
            : (resolveInteractiveBarTime(
                e.clientX,
                (lastCrossTime !== null || lastCrossLogical !== null) &&
                  host.contains(e.target as Node | null),
              ) ?? activeDrag.currentTs);
        this.rangePickAnchorTs = null;
        this.rangePickAnchorCellId = null;
        if (this.wakeupPickMode !== "off") {
          this.setWakeupPickMode("off");
        }
        this.selectBarRangeInCell(record, activeDrag.startTs, endTs);
      } else if (this.wakeupPickMode === "range") {
        if (this.rangePickAnchorTs === null || this.rangePickAnchorCellId !== record.cell.id) {
          this.rangePickAnchorTs = activeDrag.startTs;
          this.rangePickAnchorCellId = record.cell.id;
          this.selectBarInCell(record, activeDrag.startTs);
        } else {
          const firstTs = this.rangePickAnchorTs;
          this.rangePickAnchorTs = null;
          this.rangePickAnchorCellId = null;
          this.setWakeupPickMode("off");
          this.selectBarRangeInCell(record, firstTs, activeDrag.startTs);
        }
      } else if (this.wakeupPickMode === "single") {
        this.setWakeupPickMode("off");
        this.selectBarInCell(record, activeDrag.startTs);
      } else {
        this.syncWakeupHighlightsToSelection();
      }
    };

    const cancelActiveDrag = () => {
      if (!dragState) return;
      dragState = null;
      this.syncWakeupHighlightsToSelection();
    };

    const onPointerCancel = () => {
      cancelActiveDrag();
    };

    const onWindowBlur = () => {
      cancelActiveDrag();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (dragState === null && this.wakeupPickMode === "off") return;
      dragState = null;
      if (this.wakeupPickMode !== "off") {
        this.setWakeupPickMode("off");
      }
      this.syncWakeupHighlightsToSelection();
    };

    const doc = host.ownerDocument;
    const win = doc.defaultView;
    host.addEventListener("pointerdown", onPointerDown, true);
    doc.addEventListener("pointermove", onPointerMove, false);
    doc.addEventListener("pointerup", onPointerUp, true);
    doc.addEventListener("pointercancel", onPointerCancel, true);
    doc.addEventListener("keydown", onKeyDown, false);
    win?.addEventListener("blur", onWindowBlur);
    record.unsubs.push(() => {
      host.removeEventListener("pointerdown", onPointerDown, true);
      doc.removeEventListener("pointermove", onPointerMove, false);
      doc.removeEventListener("pointerup", onPointerUp, true);
      doc.removeEventListener("pointercancel", onPointerCancel, true);
      doc.removeEventListener("keydown", onKeyDown, false);
      win?.removeEventListener("blur", onWindowBlur);
    });
  }

  private updateWakeupSelection(next: ChartWakeupSelection | null): void {
    this.wakeupSelection = next;
    for (const listener of this.wakeupSelectionListeners) {
      listener(next);
    }
  }

  async createAlertFromDrawing(
    ctx: WidgetContext,
    drawing: SerializedDrawing,
  ): Promise<AlertRule | null> {
    const binding =
      this.findBindingByChart(ctx.chart) ??
      this.findBindingForDrawing(drawing.id) ??
      this.cellBindings.get(this.ws.active?.id ?? "");

    if (!binding || binding.readOnly) {
      return null;
    }

    await binding.drawingBridge.getPendingMutations();

    const overlayId = binding.drawingBridge.getOverlayIdForDrawing(drawing.id);
    const knownOverlay = overlayId
      ? this.findOverlayInRecord(binding, overlayId)
      : undefined;
    const timeframe =
      velaTimeframeToTalaria(ctx.timeframe) ?? binding.timeframe ?? this.defaultTimeframe;
    const instrumentId = binding.instrumentId;
    const nowTs = Date.now();
    const isZh = this.locale === "zh-CN";
    const title =
      (knownOverlay
        ? knownOverlay.source === "SCRIPT"
          ? localizePluginOverlayTitle(knownOverlay.title, this.locale)
          : knownOverlay.title
        : undefined) ??
      drawing.text?.value?.trim() ??
      (isZh ? `${drawing.type.toUpperCase()} 预警` : `${drawing.type.toUpperCase()} Alert`);

    let condition: AlertRule["condition"];
    if (overlayId && !overlayId.startsWith("draft:")) {
      condition = { kind: "overlay_touch", overlayId };
    } else if (drawing.anchors.length > 0 && Number.isFinite(drawing.anchors[0]!.price)) {
      const inst = resolveInstrumentForSymbol(instrumentId, this.instruments);
      const threshold = quantizePriceToDecimalStr(drawing.anchors[0]!.price, {
        ...(inst ? { priceTick: inst.priceTick, priceScale: inst.priceScale } : {}),
      });
      condition = { kind: "price_cross_above", threshold };
    } else {
      return null;
    }

    const rule: AlertRule = {
      alertId: `alert-${nowTs}-${Math.random().toString(36).slice(2, 8)}`,
      instrumentId,
      timeframe,
      name: (isZh ? `结构：${title}` : `Structure: ${title}`).slice(0, 80),
      condition,
      source: "HUMAN",
      status: "active",
      enabled: true,
      cooldownMs: 60_000,
      createdTs: nowTs,
      updatedTs: nowTs,
    };

    try {
      const saved = this.onCreateAlertRule
        ? ((await this.onCreateAlertRule(rule, ctx, drawing)) ?? rule)
        : await this.gatewayClient.upsertAlertRule(rule);
      this.onAlertCreated?.(saved);
      ctx.toast?.(
        isZh ? `已创建结构预警：${saved.name}` : `Created structure alert: ${saved.name}`,
        "success",
      );
      return saved;
    } catch (error) {
      this.reportError(error);
      ctx.toast?.(
        isZh
          ? `创建预警失败：${error instanceof Error ? error.message : String(error)}`
          : `Failed to create alert: ${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
      return null;
    }
  }

  private findBindingByChart(chart: Vela | undefined): CellBindingRecord | undefined {
    if (!chart) return undefined;
    for (const binding of this.cellBindings.values()) {
      if (binding.cell.chart === chart) {
        return binding;
      }
    }
    return undefined;
  }

  private findBindingForDrawing(drawingId: string): CellBindingRecord | undefined {
    for (const binding of this.cellBindings.values()) {
      if (binding.drawingBridge.getOverlayIdForDrawing(drawingId) !== null) {
        return binding;
      }
      try {
        if (binding.cell.chart.drawings.all().some((d) => d.id === drawingId)) {
          return binding;
        }
      } catch {
        // Ignore if drawings.all() is unavailable on a mock
      }
    }
    return undefined;
  }

  private subscribeGatewayEvents(): void {
    if (typeof this.gatewayClient.subscribeEvents !== "function") return;
    this.gatewayEventsUnsub = this.gatewayClient.subscribeEvents((event: CoreEvent) => {
      if (this.destroyed) return;
      this.handleCoreEvent(event);
    });
  }

  private handleCoreEvent(event: CoreEvent): void {
    switch (event.type) {
      case "plugin.evaluated": {
        for (const binding of this.cellBindings.values()) {
          if (
            binding.readOnly ||
            binding.barReplayActive ||
            binding.barReplayCursorTs !== null ||
            binding.instrumentId !== event.instrumentId ||
            binding.timeframe !== event.timeframe
          ) {
            continue;
          }
          const retainedOther = binding.projectedOverlays.filter(
            (ov) => ov.pluginId !== event.pluginId,
          );
          binding.projectedOverlays = [...retainedOther, ...event.overlays];
          this.projectionController.applyPluginEvaluated(binding.cell.id, event);
          this.syncBindingOverlays(binding);
          this.scheduleLiveSyncCell(binding.cell.id);
        }
        break;
      }
      case "overlay.updated": {
        this.upsertLocalPersistedOverlay(event.overlay.instrumentId, event.overlay, {
          ignoreReplayBindings: true,
        });
        break;
      }
      case "market.derivative": {
        for (const binding of this.cellBindings.values()) {
          if (
            binding.readOnly ||
            binding.barReplayActive ||
            binding.barReplayCursorTs !== null ||
            binding.instrumentId !== event.record.instrumentId
          ) {
            continue;
          }
          binding.derivatives = upsertLiveDerivativeRecord(
            binding.derivatives,
            event.record,
          );
          this.pushLiveMarketData(binding);
        }
        break;
      }
      default:
        break;
    }
  }

  private syncZoneEnd(binding: CellBindingRecord, next: number | undefined): void {
    if (binding.readOnly || binding.applyingSnapshotMarket || binding.fallbackEndTs === next) return;
    binding.fallbackEndTs = next;
    binding.drawingBridge.syncFallbackEndTs(next);
  }

  syncMarketData(
    instrumentId: string,
    timeframe: Timeframe,
    data: MarketDataProjectionInput,
  ): void {
    for (const binding of this.cellBindings.values()) {
      if (
        binding.readOnly ||
        binding.barReplayActive ||
        binding.barReplayCursorTs !== null ||
        binding.instrumentId !== instrumentId
      ) {
        continue;
      }
      if (data.bars && binding.timeframe === timeframe) {
        binding.bars = data.bars;
        // The workbench feed may trail the chart's forming candle or continue during replay.
        const last = data.bars.at(-1)?.tsEvent;
        if (
          last !== undefined &&
          (binding.fallbackEndTs === undefined || last > binding.fallbackEndTs) &&
          !binding.cell.chart.replay?.state.active
        ) {
          this.syncZoneEnd(binding, last);
        }
      }
      if (data.derivatives) {
        binding.derivatives = data.derivatives;
      }
      this.pushLiveMarketData(binding);
    }
  }

  private pushLiveMarketData(binding: CellBindingRecord): void {
    const input: MarketDataProjectionInput = {
      bars: binding.bars,
      timeframe: binding.timeframe,
      contractType: resolveContractTypeForSymbol(binding.instrumentId, this.instruments),
      derivatives: binding.derivatives,
    };
    this.projectionController.syncMarketData(binding.cell.id, input);
  }

  private updateSnapshotReplayState(next: SnapshotReplayState): void {
    this.snapshotReplayState = next;
    this.syncAllDrawingsReadOnly();
    for (const listener of this.snapshotListeners) {
      listener(next);
    }
    this.onSnapshotReplayChange?.(next);
  }

  private reportError(error: unknown): void {
    const err = error instanceof Error ? error : new Error(String(error));
    this.onError?.(err);
  }
}

export interface AttachVelaCoreBridgeDeps {
  readonly gatewayClient: TalariaGatewayClient;
  readonly instruments?: readonly Instrument[];
  readonly plugins?: readonly PluginDescriptor[];
  readonly defaultTimeframe?: Timeframe;
  readonly locale?: WorkbenchLocale;
  readonly suppressInlineKeyLevelLabels?: boolean;
  readonly enabledMarketSubpanes?: readonly MarketDataSubpaneKey[];
  readonly initialOverlayFilter?: OverlayFilterCriteria;
  readonly autoRegisterNativeIndicators?: boolean;
  readonly autoRegisterDrawingAction?: boolean;
  readonly autoSubscribeGatewayEvents?: boolean;
  readonly autoManageNativeHandles?: boolean;
  readonly onSnapshotReplayChange?: (state: SnapshotReplayState) => void;
  readonly onWorkspaceReplayBlocked?: (state: SnapshotReplayState) => void;
  readonly onSnapshotNavigationLocked?: (info: {
    readonly cellId: string;
    readonly attemptedSymbol?: string;
    readonly attemptedTimeframe?: string;
  }) => void;
  readonly onProtectedDeleteBlocked?: (overlay: ChartOverlay) => void;
  readonly onSelectionChanged?: (cellId: string, overlayIds: readonly string[]) => void;
  readonly onWakeAiDrawingRequest?: (selection: ChartWakeupSelection) => void;
  readonly onAlertCreated?: (rule: AlertRule) => void;
  readonly onPositionTradePlanRequest?: (
    candidate: NonNullable<ReturnType<typeof extractPositionToolPlanCandidate>>,
    ctx: WidgetContext,
    drawing: SerializedDrawing,
  ) => Promise<void> | void;
  readonly onCreateAlertRule?: (
    rule: AlertRule,
    ctx: WidgetContext,
    drawing: SerializedDrawing,
  ) => Promise<AlertRule | void> | AlertRule | void;
  readonly onMarketSubpaneToggle?: (
    cellId: string,
    key: MarketDataSubpaneKey,
    visible: boolean,
  ) => void;
  readonly onPluginConfigSynced?: (
    pluginId: string,
    enabled: boolean,
    params: Record<string, unknown>,
  ) => void;
  readonly onError?: (error: Error) => void;
}

export interface VelaCoreBridgeHandle {
  readonly projectionController: VelaCoreProjectionController;
  readonly cellBridge: VelaCellBridgeCoordinator;
  enterSnapshotReplay(
    snapshotId: string,
    options?: EnterSnapshotReplayOptions,
  ): Promise<SnapshotReplayState>;
  exitSnapshotReplay(): Promise<SnapshotReplayState>;
  enterBacktestTradeReplay(report: BacktestReport, cellId?: string): void;
  exitBacktestTradeReplay(): void;
  setActiveExecutionRounds(rounds: readonly PositionRound[], cellId?: string): void;
  setTrajectoryMarks(
    marks: readonly TimelineMark[],
    groups: readonly MarkGroup[],
    groupVisibility?: Readonly<Record<string, boolean>>,
  ): void;
  setTrajectoryGroupVisible(groupId: string, visible: boolean): void;
  setTrajectoryOverlay(
    backgrounds: readonly Background[],
    priceLines: readonly PriceLine[],
    cellId?: string,
  ): void;
  setGhostSetupDrawing(drawing: SerializedDrawing | null, cellId?: string): void;
  subscribeTrajectoryMarkClick(listener: (event: MarkClickEvent) => void): () => void;
  getVisibleRange(cellId?: string): { readonly from: number; readonly to: number } | null;
  centerOnTimestamp(ts: number, spanMs?: number, cellId?: string): void;
  getSnapshotReplayState(): SnapshotReplayState;
  subscribeSnapshotReplay(listener: (state: SnapshotReplayState) => void): () => void;
  setExternalReplayLocked(locked: boolean): void;
  startBarReplay(options: WorkspaceReplayStartOptions): Promise<StartBarReplayResult>;
  setOverlayFilter(filter: OverlayFilterCriteria): void;
  getOverlayFilter(): OverlayFilterCriteria;
  setInstruments(instruments: readonly Instrument[]): void;
  setLocale?(locale: WorkbenchLocale): void;
  setPlugins(plugins: readonly PluginDescriptor[]): void;
  setDrafts(drafts: readonly ProposalDraft[]): void;
  setEnabledMarketSubpanes(cellId: string, keys: readonly MarketDataSubpaneKey[]): void;
  setCleanSignalMode(clean: boolean): void;
  getCleanSignalMode(): boolean;
  syncMarketData(
    instrumentId: string,
    timeframe: Timeframe,
    data: MarketDataProjectionInput,
  ): void;
  syncCell(cellId: string): Promise<void>;
  refreshAll(): Promise<void>;
  getDrawingBridge(cellId: string): DrawingBridge | undefined;
  getCellOverlaySnapshot(cellId?: string): CellOverlaySnapshot | null;
  subscribeCellOverlays(listener: (cellId: string) => void): () => void;
  getChartWakeupSelection(): ChartWakeupSelection | null;
  subscribeChartWakeupSelection(
    listener: (selection: ChartWakeupSelection | null) => void,
  ): () => void;
  getWakeupPickMode(): WakeupPickMode;
  setWakeupPickMode(mode: WakeupPickMode): void;
  subscribeWakeupPickMode(listener: (mode: WakeupPickMode) => void): () => void;
  selectBar(ts: number, cellId?: string): ChartWakeupSelection | null;
  selectBarRange(startTs: number, endTs: number, cellId?: string): ChartWakeupSelection | null;
  selectOverlayById(overlayId: string, cellId?: string): ChartWakeupSelection | null;
  clearWakeupSelection(): void;
  setChartWakeupSelection(selection: ChartWakeupSelection | null): void;
  collectActivePluginInstances(cellId?: string): PluginInstanceDescriptor[];
  detach(): void;
}

/**
 * Single entrypoint attaching Core projections, raw market-data subpanes,
 * per-cell `DrawingBridge` lifecycle, `registerDrawingAction`, and dual-replay
 * mutual exclusion onto a `VelaWorkspaceLike` instance.
 */
export function attachVelaCoreBridge(
  ws: VelaWorkspaceBridgeTarget,
  deps: AttachVelaCoreBridgeDeps,
): VelaCoreBridgeHandle {
  const projectionController = new VelaCoreProjectionController({
    gatewayClient: deps.gatewayClient,
    instruments: deps.instruments,
    plugins: deps.plugins,
    autoRegister: deps.autoRegisterNativeIndicators,
    autoManageNativeHandles: deps.autoManageNativeHandles,
    onPluginConfigSynced: deps.onPluginConfigSynced,
    onMarketSubpaneToggle: deps.onMarketSubpaneToggle,
    onError: deps.onError,
  });

  const cellBridge = new VelaCellBridgeCoordinator(ws, {
    gatewayClient: deps.gatewayClient,
    projectionController,
    instruments: deps.instruments,
    plugins: deps.plugins,
    defaultTimeframe: deps.defaultTimeframe,
    locale: deps.locale,
    enabledMarketSubpanes: deps.enabledMarketSubpanes,
    initialOverlayFilter: deps.initialOverlayFilter,
    suppressInlineKeyLevelLabels: deps.suppressInlineKeyLevelLabels,
    autoRegisterDrawingAction: deps.autoRegisterDrawingAction,
    autoSubscribeGatewayEvents: deps.autoSubscribeGatewayEvents,
    onSnapshotReplayChange: deps.onSnapshotReplayChange,
    onWorkspaceReplayBlocked: deps.onWorkspaceReplayBlocked,
    onSnapshotNavigationLocked: deps.onSnapshotNavigationLocked,
    onProtectedDeleteBlocked: deps.onProtectedDeleteBlocked,
    onSelectionChanged: deps.onSelectionChanged,
    onWakeAiDrawingRequest: deps.onWakeAiDrawingRequest,
    onAlertCreated: deps.onAlertCreated,
    onPositionTradePlanRequest: deps.onPositionTradePlanRequest,
    onCreateAlertRule: deps.onCreateAlertRule,
    onError: deps.onError,
  });

  return {
    projectionController,
    cellBridge,
    enterSnapshotReplay: (snapshotId, options) =>
      cellBridge.enterSnapshotReplay(snapshotId, options),
    exitSnapshotReplay: () => cellBridge.exitSnapshotReplay(),
    enterBacktestTradeReplay: (report, cellId) =>
      cellBridge.enterBacktestTradeReplay(report, cellId),
    exitBacktestTradeReplay: () => cellBridge.exitBacktestTradeReplay(),
    setActiveExecutionRounds: (rounds, cellId) =>
      cellBridge.setActiveExecutionRounds(rounds, cellId),
    setTrajectoryMarks: (marks, groups, groupVisibility) =>
      cellBridge.setTrajectoryMarks(marks, groups, groupVisibility),
    setTrajectoryGroupVisible: (groupId, visible) =>
      cellBridge.setTrajectoryGroupVisible(groupId, visible),
    setTrajectoryOverlay: (backgrounds, priceLines, cellId) =>
      cellBridge.setTrajectoryOverlay(backgrounds, priceLines, cellId),
    setGhostSetupDrawing: (drawing, cellId) =>
      cellBridge.setGhostSetupDrawing(drawing, cellId),
    subscribeTrajectoryMarkClick: (listener) =>
      cellBridge.subscribeTrajectoryMarkClick(listener),
    getVisibleRange: (cellId) => cellBridge.getVisibleRange(cellId),
    centerOnTimestamp: (ts, spanMs, cellId) =>
      cellBridge.centerOnTimestamp(ts, spanMs, cellId),
    getSnapshotReplayState: () => cellBridge.getSnapshotReplayState(),
    subscribeSnapshotReplay: (listener) => cellBridge.subscribeSnapshotReplay(listener),
    setExternalReplayLocked: (locked) => cellBridge.setExternalReplayLocked(locked),
    startBarReplay: (options) => cellBridge.startBarReplay(options),
    setOverlayFilter: (filter) => cellBridge.setOverlayFilter(filter),
    getOverlayFilter: () => cellBridge.getOverlayFilter(),
    setInstruments: (instruments) => cellBridge.setInstruments(instruments),
    setLocale: (locale) => cellBridge.setLocale(locale),
    setPlugins: (plugins) => cellBridge.setPlugins(plugins),
    setDrafts: (drafts) => cellBridge.setDrafts(drafts),
    setEnabledMarketSubpanes: (cellId, keys) =>
      projectionController.setEnabledMarketSubpanes(cellId, keys),
    setCleanSignalMode: (clean) => projectionController.setCleanSignalMode(clean),
    getCleanSignalMode: () => projectionController.getCleanSignalMode(),
    syncMarketData: (instrumentId, timeframe, data) =>
      cellBridge.syncMarketData(instrumentId, timeframe, data),
    syncCell: (cellId) => cellBridge.syncCell(cellId),
    refreshAll: () => cellBridge.refreshAll(),
    getDrawingBridge: (cellId) => cellBridge.getDrawingBridge(cellId),
    getCellOverlaySnapshot: (cellId) => cellBridge.getCellOverlaySnapshot(cellId),
    subscribeCellOverlays: (listener) => cellBridge.subscribeCellOverlays(listener),
    getChartWakeupSelection: () => cellBridge.getChartWakeupSelection(),
    subscribeChartWakeupSelection: (listener) =>
      cellBridge.subscribeChartWakeupSelection(listener),
    getWakeupPickMode: () => cellBridge.getWakeupPickMode(),
    setWakeupPickMode: (mode) => cellBridge.setWakeupPickMode(mode),
    subscribeWakeupPickMode: (listener) => cellBridge.subscribeWakeupPickMode(listener),
    selectBar: (ts, cellId) => cellBridge.selectBar(ts, cellId),
    selectBarRange: (startTs, endTs, cellId) =>
      cellBridge.selectBarRange(startTs, endTs, cellId),
    selectOverlayById: (overlayId, cellId) => cellBridge.selectOverlayById(overlayId, cellId),
    clearWakeupSelection: () => cellBridge.clearWakeupSelection(),
    setChartWakeupSelection: (selection) => cellBridge.setChartWakeupSelection(selection),
    collectActivePluginInstances: (cellId) => cellBridge.collectActivePluginInstances(cellId),
    detach: () => {
      cellBridge.destroy();
      projectionController.destroy();
    },
  };
}
