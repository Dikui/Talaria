import { createHash, randomUUID } from "node:crypto";
import { Decimal } from "decimal.js";
import { z } from "zod";
import {
  AUTONOMOUS_INTERVENTION_KINDS,
  AgentReplayDecisionInputSchema,
  AgentReplayRequestSchema,
  AlertRuleSchema,
  AnalysisConclusionExportFormatSchema,
  AnalysisConclusionScopeKindSchema,
  AnalysisConclusionVerdictSchema,
  AnalysisModeSchema,
  AnomalyListFilterSchema,
  AutonomousInterventionKindSchema,
  BacktestRequestSchema,
  ChartOverlayGeometrySchema,
  ChartOverlaySchema,
  overlayStatus,
  type OverlayStatus,
  CreateDownloadJobInputSchema,
  DecisionTraceSchema,
  ExecutionInterventionSchema,
  FreezeEvidenceSnapshotOptionsSchema,
  MarketBriefingSchema,
  ThesisConditionSchema,
  NOOP_HEALTH_READER,
  NOOP_HEALTH_REPORTER,
  OutputSourceSchema,
  PitQueryOptionsSchema,
  PluginConfigSchema,
  PrincipalSchema,
  ProposalDraftKindSchema,
  RecordAnalysisConclusionInputSchema,
  ResearchScanJobRequestSchema,
  SetWebhookConfigInputSchema,
  SizingPreviewRequestSchema,
  SnapshotPluginContextEntrySchema,
  SnapshotReasonSchema,
  SubAccountConfigSchema,
  SyncLocalDatasetsInputSchema,
  SystemTradingModeSchema,
  TimeframeSchema,
  TradePlanPayloadSchema,
  TriggerWakeupInputSchema,
  UpdateScannerConfigInputSchema,
  UpdateWakeupStatusInputSchema,
  WakeupSourceSchema,
  WakeupStatusSchema,
  addDec,
  assertDecimalStr,
  cmpDec,
  divDec,
  maxDec,
  minDec,
  mulDec,
  resolveAlertSource,
  resolveDownloadJobSource,
  resolveSubAccountAutonomyMode,
  roundToTick,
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
  type AnalysisConclusionPage,
  type AnalysisConclusionScopeKind,
  type AnalysisConclusionVerdict,
  type AnalysisMode,
  type AnomalyListFilter,
  type AuditDecision,
  type AuditPrincipal,
  type AuditRecord,
  type AutonomousInterventionKind,
  type BacktestJobRecord,
  type BacktestJobSummary,
  type BacktestRequest,
  type ChartOverlay,
  type ChartOverlayGeometry,
  type ClearViewingCacheResult,
  type ContractType,
  type CoreEvent,
  type CoreEventListener,
  type CoreEventStream,
  type CreateDownloadJobInput,
  type DataFoundationPort,
  type DecimalStr,
  type DecisionTrace,
  type DeleteArchivedDatasetResult,
  type DeterministicCorePort,
  type DerivativeKind,
  type DerivativeRecord,
  type DownloadJob,
  type DynamicCandidatePool,
  type EvidenceSnapshot,
  type ExecutionFill,
  type ExecutionIntervention,
  type ExecutionInterventionReceipt,
  type ExecutionOrder,
  type ExecutionRiskResult,
  type FeedConnectionMode,
  type FeedStreamStatus,
  type FreezeEvidenceSnapshotOptions,
  type GatewayAction,
  type HealthReader,
  type HealthReporter,
  type HealthState,
  type IncrementalSyncResult,
  type IndependentMarketQuote,
  type Instrument,
  type InstrumentHealthStatus,
  type LedgerTransfer,
  type ListEvidenceSnapshotsFilter,
  type LocalDatasetSummary,
  type MarketBriefing,
  type MarketDataRefreshResult,
  type MarketTickerSnapshot,
  type NotificationRoutingState,
  type ObservationWatchlist,
  type OutputSource,
  type PitQueryOptions,
  type PluginConfig,
  type PluginDescriptor,
  type PluginOrigin,
  type PluginSeriesRenderMeta,
  type ScannerConfig,
  type UpdateScannerConfigInput,
  type PluginValidationReport,
  type PointInTimeView,
  type PositionRound,
  type PositionRoundStatus,
  type Principal,
  type ProposalDraft,
  type ProposalDraftKind,
  type RecordAnalysisConclusionInput,
  type ReconciliationReport,
  type ResearchScanJobRecord,
  type ResearchScanJobRequest,
  type ResearchScanJobSummary,
  type SetWebhookConfigInput,
  type SizingDecision,
  type SizingPreviewRequest,
  type SnapshotPluginContextEntry,
  type SnapshotReason,
  type SnapshotReplayPayload,
  type SubAccountConfig,
  type SubAccountSummary,
  type SyncLocalDatasetsInput,
  type SystemAnomalyRecord,
  type SystemHealthSummary,
  type SystemTradingMode,
  type SystemTradingModeInterval,
  type TestNotificationReceiverInput,
  type TestNotificationReceiverResult,
  type Timeframe,
  type TradeJournalEntry,
  type TradeJournalSummary,
  type TradePlanPayload,
  type TriggerWakeupInput,
  type TriggerWakeupResult,
  type UpdateDesktopNotificationConfigInput,
  type UpdateWakeupStatusInput,
  type UpsertNotificationReceiverInput,
  type VenueDataCapability,
  type VenueDescriptor,
  type ViewingCacheStats,
  type WakeupEvent,
  type WakeupFocusState,
  type WakeupSource,
  type WakeupStatus,
  type WatchlistAlertBatchEvent,
  type WatchlistAlertRule,
  type WebhookState,
} from "@talaria/types";
import {
  BriefingNotFoundError,
  CrossInstrumentBriefingError,
  CrossSourceMutationError,
  OverlayNotFoundError,
  ScriptOverlayProtectedError,
  evaluateHealthGate,
  validateUserPluginSource,
  type AlertRuleListFilter,
  type BriefingListFilter,
  type ChartStateOptions,
  type ChartStateProjection,
  type DeterministicCore,
  type HumanOverlayEditPatch,
  type OverlayListFilter,
  type PluginReloadSummary,
  type WatchlistAlertRuleListFilter,
  type WatchlistListFilter,
} from "@talaria/core";
import { barCloseTs, timeframeToMs } from "@talaria/data-foundation";
import {
  AgentReplayConflictError,
  AgentReplayManager,
  AgentReplayNotFoundError,
  BacktestCancelledError,
  BacktestEngine,
  ResearchJobManager,
  ResearchScanCancelledError,
  createResearchScanner,
  type BacktestJobRunner,
  type HistoricalScanReport,
  type ResearchJobScanner,
} from "@talaria/research";
import {
  addPinnedCollectorsForGateway,
  deactivateWatchlistForGateway,
  getWatchlistForGateway,
  listAlertRulesForGateway,
  listWatchlistAlertBatchesForGateway,
  listWatchlistAlertRulesForGateway,
  listWatchlistsForGateway,
  patchAlertRuleForGateway,
  patchWatchlistAlertRuleForGateway,
  patchWatchlistForGateway,
  removePinnedCollectorsForGateway,
  setAlertRuleStatusForGateway,
  setWatchlistAlertRuleStatusForGateway,
  upsertAlertRuleForGateway,
  upsertWatchlistAlertRuleForGateway,
  upsertWatchlistForGateway,
  type AlertWatchlistHost,
  type PatchAlertRuleInput,
  type PatchWatchlistAlertRuleInput,
  type PatchWatchlistInput,
  type UpsertAlertRuleInput,
  type UpsertWatchlistAlertRuleInput,
  type UpsertWatchlistInput,
} from "./alert-watchlist-service.js";
import { authorizeAction } from "./authz.js";
import {
  DraftReviewConflictError,
  GatewayStore,
  type AuditListFilter,
  type DraftListFilter,
} from "./gateway-store.js";
import {
  NotificationHub,
  NotificationReceiverNotFoundError,
  NotificationValidationError,
} from "./notification-hub.js";
import {
  WakeupHub,
  WakeupNotFoundError,
  WakeupTransitionConflictError,
  WebhookValidationError,
  hasExactWakeupSummarySegment,
  normalizeWakeupSummary,
  type WakeupListFilter,
} from "./wakeup-hub.js";
import {
  getAggregatedContextForGateway,
  queryMarketDataForGateway,
  screenInstrumentsForGateway,
  type AgentContextHost,
  type AggregatedContextResult,
  type CoverageReport,
  type GetAggregatedContextInput,
  type QueryMarketDataInput,
  type QueryMarketDataResult,
  type ScreenerCoverageGap,
  type ScreenerDerivativeFilter,
  type ScreenerMatchItem,
  type ScreenInstrumentsInput,
  type ScreenInstrumentsResult,
} from "./agent-context-service.js";

export interface GatewayHistoricalScanRequest {
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly startTs: number;
  readonly endTs: number;
  readonly pluginIds?: readonly string[];
  readonly horizonBars?: number;
}

export interface HistoricalScanHandler {
  runHistoricalScan(request: GatewayHistoricalScanRequest): Promise<unknown>;
}

export type HistoricalScanInput =
  | HistoricalScanHandler
  | ((request: GatewayHistoricalScanRequest) => Promise<unknown>);

export interface GatewayCallerContext {
  readonly principal: Principal;
  readonly actorId: string;
  readonly reportedActor?: string;
  readonly mcpSessionId?: string;
}

export interface SubmitDraftInput {
  readonly instrumentId: string;
  readonly snapshotId: string;
  readonly kind: ProposalDraftKind;
  readonly title: string;
  readonly rationale: string;
  readonly evidenceRefs: readonly string[];
  readonly payload: unknown;
  readonly source?: OutputSource;
}

export interface ReviewDraftInput {
  readonly editedTradePlan?: TradePlanPayload;
  readonly decision: "APPROVED" | "REJECTED";
  readonly reviewNote?: string;
  readonly expectedVersion?: number;
  readonly expectedContentHash?: string;
  readonly acknowledgeStale?: boolean;
  readonly deliberationMs?: number;
}

export interface ImpactedOverlayAlert {
  readonly alertId: string;
  readonly name: string;
  readonly source: OutputSource;
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
}

export type DeactivateOverlayResult = ChartOverlay & {
  readonly impactedAlertRules?: readonly ImpactedOverlayAlert[];
};

export interface ReviewDraftResult {
  readonly draft: ProposalDraft;
  readonly promotedOverlay?: ChartOverlay;
  readonly riskVerdict?: ExecutionRiskResult;
  readonly executionResult?: unknown;
}

export interface PublishBriefingInput extends z.infer<typeof ThesisConditionSchema> {
  readonly briefingId?: string;
  readonly instrumentId: string;
  readonly timeframe?: Timeframe;
  readonly snapshotId: string;
  readonly title: string;
  readonly summary: string;
  readonly keyFindings: readonly string[];
  readonly rationale?: string;
  readonly evidenceRefs?: readonly string[];
  readonly source?: OutputSource;
  readonly wakeupId?: string;
  readonly analysisMode?: AnalysisMode;
  readonly cutoffTs?: number;
  readonly verdict?: AnalysisConclusionVerdict;
  readonly model?: string;
  readonly decisionTrace?: DecisionTrace;
}

export interface AiOverlayPatchInput {
  readonly title?: string;
  readonly geometry?: ChartOverlayGeometry;
  readonly timeframe?: Timeframe;
  readonly snapshotId?: string;
}

export type {
  AggregatedContextResult,
  CoverageReport,
  GetAggregatedContextInput,
  PatchAlertRuleInput,
  PatchWatchlistAlertRuleInput,
  PatchWatchlistInput,
  PluginDescriptor,
  QueryMarketDataInput,
  QueryMarketDataResult,
  ScreenerCoverageGap,
  ScreenerDerivativeFilter,
  ScreenerMatchItem,
  ScreenInstrumentsInput,
  ScreenInstrumentsResult,
  UpsertAlertRuleInput,
  UpsertWatchlistAlertRuleInput,
  UpsertWatchlistInput,
};

const FocusStreamsInputSchema = z.object({
  targets: z.array(
    z.object({
      instrumentId: z.string().min(1),
      timeframe: TimeframeSchema,
    }),
  ),
});

const RefreshMarketDataInputSchema = z.object({
  instrumentId: z.string().min(1),
  timeframe: TimeframeSchema,
  limitBars: z.number().int().min(10).max(1_000).optional(),
});

const PinnedCollectorsInputSchema = z.object({
  instrumentIds: z.array(z.string().min(1)),
});

const DownloadControlSchema = z.object({
  action: z.enum(["pause", "resume", "cancel"]),
});

export interface PermissionGatewayOptions {
  readonly dataFoundation: DataFoundationPort;
  readonly core: DeterministicCore;
  readonly dbPath?: string;
  readonly researchScanner?: HistoricalScanInput;
  readonly backtestEngine?: BacktestJobRunner;
  readonly agentReplayManager?: AgentReplayManager;
  readonly agentReplayDbPath?: string;
  readonly llmFetch?: typeof fetch;
  readonly researchJobManager?: ResearchJobManager;
  readonly maxPendingDraftsPerInstrument?: number;
  readonly focusHistoryWarmupTimeoutMs?: number;
  readonly webhookFetch?: typeof fetch;
  readonly healthReporter?: HealthReporter;
  readonly healthReader?: HealthReader;
  readonly health?: HealthReporter & Partial<HealthReader>;
  readonly now?: () => number;
}

function resolveGatewayHealthReader(
  explicitReader?: HealthReader,
  combinedHealth?: HealthReporter & Partial<HealthReader>,
): HealthReader {
  if (explicitReader) {
    return explicitReader;
  }
  if (!combinedHealth) {
    return NOOP_HEALTH_READER;
  }
  if (
    typeof combinedHealth.getSummary === "function" &&
    typeof combinedHealth.listAnomalies === "function" &&
    typeof combinedHealth.getInstrumentHealth === "function" &&
    typeof combinedHealth.subscribe === "function"
  ) {
    return combinedHealth as HealthReader;
  }
  return {
    getSummary: () =>
      combinedHealth.getSummary ? combinedHealth.getSummary() : NOOP_HEALTH_READER.getSummary(),
    listAnomalies: (filter) =>
      combinedHealth.listAnomalies
        ? combinedHealth.listAnomalies(filter)
        : NOOP_HEALTH_READER.listAnomalies(filter),
    getInstrumentHealth: (instrumentId) =>
      combinedHealth.getInstrumentHealth
        ? combinedHealth.getInstrumentHealth(instrumentId)
        : NOOP_HEALTH_READER.getInstrumentHealth(instrumentId),
    subscribe: (listener) =>
      combinedHealth.subscribe
        ? combinedHealth.subscribe(listener)
        : NOOP_HEALTH_READER.subscribe(listener),
  };
}

class GatewayEventStream implements CoreEventStream {
  private readonly listeners = new Set<CoreEventListener>();
  private coreUnsub: (() => void) | null = null;

  constructor(coreStream: CoreEventStream, onCoreEvent?: (event: CoreEvent) => void) {
    this.coreUnsub = coreStream.subscribe((event) => {
      this.emit(event);
      onCoreEvent?.(event);
    });
  }

  subscribe(listener: CoreEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: CoreEvent): void {
    for (const listener of Array.from(this.listeners)) {
      listener(event);
    }
  }

  dispose(): void {
    this.coreUnsub?.();
    this.coreUnsub = null;
    this.listeners.clear();
  }
}

const DEFAULT_MAX_PENDING_DRAFTS_PER_INSTRUMENT = 12;

const MarketBriefPayloadSchema = z.object({
  summary: z.string().trim().min(1),
  keyFindings: z.array(z.string().trim().min(1)),
});

const HistoricalScanRequestSchema = z.object({
  instrumentId: z.string().min(1),
  timeframe: TimeframeSchema,
  startTs: z.number().int().nonnegative(),
  endTs: z.number().int().nonnegative(),
  pluginIds: z.array(z.string().min(1)).optional(),
  horizonBars: z.number().int().positive().optional(),
});

const HumanOverlayPatchSchema = z.object({
  title: z.string().trim().min(1).optional(),
  geometry: ChartOverlayGeometrySchema.optional(),
  editedTs: z.number().int().nonnegative().optional(),
});

const MAX_EXECUTION_QUOTE_AGE_MS = 2 * 60_000;

const KNOWN_QUOTE_SUFFIXES = [
  "USDT",
  "USDC",
  "FDUSD",
  "BUSD",
  "USD",
  "EUR",
  "PERP",
  "SWAP",
] as const;

export function extractInstrumentBaseAsset(realInstrumentId: string): string {
  const colonIdx = realInstrumentId.indexOf(":");
  const symbolPart = colonIdx >= 0 ? realInstrumentId.slice(colonIdx + 1) : realInstrumentId;
  const parts = symbolPart.split(/[-_/]/).filter((p) => p.length > 0);
  if (parts.length >= 2) {
    return parts[0]!;
  }
  if (parts.length === 1) {
    let stripped = parts[0]!.toUpperCase();
    for (const suffix of KNOWN_QUOTE_SUFFIXES) {
      if (stripped.endsWith(suffix) && stripped.length - suffix.length >= 2) {
        stripped = stripped.slice(0, -suffix.length);
      }
    }
    return stripped;
  }
  return "";
}

function normalizeAliasToken(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function toSafeAnonymizedReplayErrorMessage(
  code: string,
  error?: unknown,
): string {
  switch (code) {
    case "SANDBOX_SCOPE_MISMATCH":
      return "Sandboxed replay MCP request denied: session scope mismatch";
    case "NOT_FOUND":
      return "Agent replay session not found";
    case "CONFLICT":
      return "Agent replay session state or wakeup index conflict";
    case "BAD_REQUEST":
      return "Invalid agent replay request or decision input";
    case "INVALID_ANONYMIZATION":
      return "Invalid replay anonymization configuration";
    case "UNKNOWN_INSTRUMENT":
      return "Requested replay instrument is unavailable";
    default: {
      const errObj = error && typeof error === "object" ? (error as { name?: unknown; code?: unknown; message?: unknown }) : null;
      const errName = typeof errObj?.name === "string" ? errObj.name : "";
      const errCode = typeof errObj?.code === "string" ? errObj.code : "";
      const rawMsg =
        typeof error === "string"
          ? error
          : error instanceof Error
            ? error.message
            : typeof errObj?.message === "string"
              ? errObj.message
              : "";
      if (
        errName === "StrictPitUnverifiableError" ||
        errCode === "STRICT_PIT_UNVERIFIABLE" ||
        rawMsg.includes("Strict PIT") ||
        rawMsg.includes("STRICT_PIT") ||
        rawMsg.includes("strict point-in-time") ||
        rawMsg.includes("UNVERIFIABLE_FUNDING_MARK_PRICE")
      ) {
        return "Anonymized agent replay failed: strict point-in-time causality or coverage check failed";
      }
      return "Anonymized agent replay execution failed";
    }
  }
}

export function isLeakyAnonymizedAlias(
  aliasSymbol: string,
  realInstrumentId: string,
): boolean {
  const normAlias = normalizeAliasToken(aliasSymbol);
  if (normAlias.length === 0) {
    return true;
  }
  const normFull = normalizeAliasToken(realInstrumentId);
  if (normFull.length > 0 && (normAlias === normFull || normAlias.includes(normFull))) {
    return true;
  }
  const colonIdx = realInstrumentId.indexOf(":");
  const symbolPart = colonIdx >= 0 ? realInstrumentId.slice(colonIdx + 1) : realInstrumentId;
  const normSymbol = normalizeAliasToken(symbolPart);
  if (normSymbol.length > 0 && (normAlias === normSymbol || normAlias.includes(normSymbol))) {
    return true;
  }
  const parts = symbolPart.split(/[-_/]/).filter((p) => p.length > 0);
  const normBase = normalizeAliasToken(extractInstrumentBaseAsset(realInstrumentId));
  if (
    normBase.length > 0 &&
    (normAlias === normBase || (normBase.length >= 2 && normAlias.includes(normBase)))
  ) {
    return true;
  }
  return false;
}

function areLineageChainsEqual(
  a: ChartOverlay["lineage"],
  b: ChartOverlay["lineage"],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.parentOverlayId !== right.parentOverlayId ||
      left.rootOverlayId !== right.rootOverlayId ||
      left.previousSource !== right.previousSource ||
      left.editedBy !== right.editedBy ||
      left.editedTs !== right.editedTs
    ) {
      return false;
    }
  }
  return true;
}

const AiOverlayPatchSchema = z.object({
  title: z.string().trim().min(1).optional(),
  geometry: ChartOverlayGeometrySchema.optional(),
  timeframe: TimeframeSchema.optional(),
  snapshotId: z.string().min(1).optional(),
});

const PublishBriefingInputSchema = z.object({
  ...ThesisConditionSchema.shape,
  briefingId: z.string().min(1).optional(),
  instrumentId: z.string().min(1),
  timeframe: TimeframeSchema.optional(),
  snapshotId: z.string().min(1),
  title: z.string().trim().min(1),
  summary: z.string().trim().min(1),
  keyFindings: z.array(z.string().trim().min(1)),
  rationale: z.string().trim().min(1).optional(),
  evidenceRefs: z.array(z.string().trim().min(1)).optional(),
  source: OutputSourceSchema.optional(),
  wakeupId: z.string().trim().min(1).optional(),
  analysisMode: AnalysisModeSchema.optional(),
  cutoffTs: z.number().int().nonnegative().optional(),
  verdict: AnalysisConclusionVerdictSchema.optional(),
  model: z.string().trim().min(1).optional(),
  decisionTrace: DecisionTraceSchema.optional(),
});

export class GatewayError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly details?: unknown;

  constructor(code: string, statusCode: number, message: string, details?: unknown) {
    super(message);
    this.name = "GatewayError";
    this.code = code;
    this.statusCode = statusCode;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export interface SaveUserPluginResult {
  readonly saved: true;
  readonly pluginId: string;
  readonly origin: "HUMAN" | "AI";
  readonly entryPath: string;
  readonly validation: PluginValidationReport;
  readonly reload: PluginReloadSummary | null;
}

export interface RemoveUserPluginResult {
  readonly removed: true;
  readonly pluginId: string;
  readonly previousOrigin: PluginOrigin;
  readonly reload: PluginReloadSummary;
}

function normalizeScanner(
  input: HistoricalScanInput | undefined,
): HistoricalScanHandler | undefined {
  if (!input) return undefined;
  if (typeof input === "function") {
    return { runHistoricalScan: input };
  }
  return input;
}

function isResearchJobScannerCandidate(value: unknown): value is ResearchJobScanner {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { scan?: unknown }).scan === "function"
  );
}

function createReadOnlyResearchDataFoundation(
  dataFoundation: DataFoundationPort,
): DataFoundationPort {
  const shadow = Object.create(dataFoundation) as DataFoundationPort & {
    autoBackfillOnEmpty?: boolean;
  };
  Object.defineProperty(shadow, "autoBackfillOnEmpty", {
    value: false,
    writable: false,
    enumerable: false,
    configurable: false,
  });
  const forbidWrite = (op: string): never => {
    throw new Error(`Read-only ResearchScanner DataFoundationPort forbids '${op}'`);
  };
  return {
    instruments: {
      get: (id) => dataFoundation.instruments.get(id),
      list: (filter) => dataFoundation.instruments.list(filter),
      findBySymbol: (venue, symbol) => dataFoundation.instruments.findBySymbol(venue, symbol),
    },
    ...(dataFoundation.listVenues ? { listVenues: () => dataFoundation.listVenues!() } : {}),
    ...(dataFoundation.listVenueCapabilities
      ? { listVenueCapabilities: () => dataFoundation.listVenueCapabilities!() }
      : {}),
    ...(dataFoundation.getVenueCapability
      ? { getVenueCapability: (venue) => dataFoundation.getVenueCapability!(venue) }
      : {}),
    discoverVenueInstruments: () => forbidWrite("discoverVenueInstruments"),
    registerInstrument: () => forbidWrite("registerInstrument"),
    subscribeRealtime: () => forbidWrite("subscribeRealtime"),
    subscribeDerivatives: () => forbidWrite("subscribeDerivatives"),
    ...(dataFoundation.getLatestDerivatives
      ? { getLatestDerivatives: (id) => dataFoundation.getLatestDerivatives!(id) }
      : {}),
    ...(dataFoundation.getFeedStatuses
      ? { getFeedStatuses: () => dataFoundation.getFeedStatuses!() }
      : {}),
    ...(dataFoundation.getFeedMode
      ? { getFeedMode: () => dataFoundation.getFeedMode!() }
      : {}),
    enqueueDownloadJob: () => forbidWrite("enqueueDownloadJob"),
    controlDownloadJob: () => forbidWrite("controlDownloadJob"),
    ...(dataFoundation.listLocalDatasets
      ? { listLocalDatasets: () => dataFoundation.listLocalDatasets!() }
      : {}),
    syncLocalDatasets: () => forbidWrite("syncLocalDatasets"),
    ...(dataFoundation.isArchivedInstrument
      ? { isArchivedInstrument: (id) => dataFoundation.isArchivedInstrument!(id) }
      : {}),
    promoteToArchivedDataset: () => forbidWrite("promoteToArchivedDataset"),
    clearViewingCache: () => forbidWrite("clearViewingCache"),
    deleteArchivedDataset: () => forbidWrite("deleteArchivedDataset"),
    ensureRecentHistory: () => forbidWrite("ensureRecentHistory"),
    refreshMarketData: () => forbidWrite("refreshMarketData"),
    queryPit: (opts) => shadow.queryPit(opts),
    ...(dataFoundation.queryHistoricalRange
      ? { queryHistoricalRange: (opts) => dataFoundation.queryHistoricalRange!(opts) }
      : {}),
    freezeEvidenceSnapshot: () => forbidWrite("freezeEvidenceSnapshot"),
    getEvidenceSnapshot: (id) => dataFoundation.getEvidenceSnapshot(id),
    ...(dataFoundation.listEvidenceSnapshots
      ? { listEvidenceSnapshots: (filter) => dataFoundation.listEvidenceSnapshots!(filter) }
      : {}),
  };
}

function buildJobScannerFromInput(
  input: HistoricalScanInput | undefined,
  dataFoundation: DataFoundationPort,
  core: DeterministicCore,
  now: () => number,
  healthReporter: HealthReporter,
): ResearchJobScanner {
  if (isResearchJobScannerCandidate(input)) {
    return input;
  }
  const handler = normalizeScanner(input);
  if (handler) {
    return {
      async scan(req, execOpts) {
        if (execOpts?.signal?.aborted) {
          throw new ResearchScanCancelledError("Historical scan cancelled");
        }
        const report = (await handler.runHistoricalScan(req)) as HistoricalScanReport;
        if (execOpts?.signal?.aborted) {
          throw new ResearchScanCancelledError("Historical scan cancelled");
        }
        const totalBars = report?.barsScanned ?? 0;
        execOpts?.onProgress?.({ barsProcessed: totalBars, totalBars });
        return report;
      },
    };
  }
  return createResearchScanner({
    dataFoundation: createReadOnlyResearchDataFoundation(dataFoundation),
    registry: core.registry,
    healthReporter,
    now,
  });
}

function extractGeometryPrices(geometry: ChartOverlayGeometry): readonly DecimalStr[] {
  switch (geometry.kind) {
    case "key_level":
      return [geometry.price];
    case "zone":
    case "confluence_band":
      if (cmpDec(geometry.lowerPrice, geometry.upperPrice) > 0) {
        throw new GatewayError(
          "INVALID_GEOMETRY",
          400,
          `lowerPrice (${geometry.lowerPrice}) cannot exceed upperPrice (${geometry.upperPrice})`,
        );
      }
      return [geometry.lowerPrice, geometry.upperPrice];
    case "trendline":
      return [geometry.start.price, geometry.end.price];
    case "channel":
      return [
        geometry.upperStart.price,
        geometry.upperEnd.price,
        geometry.lowerStart.price,
        geometry.lowerEnd.price,
      ];
    case "annotation":
      return [geometry.anchor.price];
    case "drawing":
      return geometry.anchors.map((a) => a.price);
  }
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, canonicalizeValue(v)]);
    return Object.fromEntries(entries);
  }
  return value;
}

function computeDraftContentHash(input: {
  readonly instrumentId: string;
  readonly snapshotId: string;
  readonly kind: ProposalDraftKind;
  readonly title: string;
  readonly rationale: string;
  readonly payload: unknown;
}): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalizeValue(input)))
    .digest("hex");
}

const EXECUTION_KEY_TIMEFRAMES: readonly Timeframe[] = ["1m", "15m", "1h", "4h", "1d"];
const TAIL_GAP_CLOSE_GRACE_MS = 15_000;
const DEGRADED_FEED_MODES = new Set<FeedConnectionMode>([
  "RECONNECTING",
  "BACKFILLING",
  "STALE",
  "OFFLINE",
]);

interface EntryDataGapIssue {
  readonly timeframe: Timeframe;
  readonly kind: "internal_gap" | "unsynced_tail_gap" | "pending_sync" | "empty_coverage";
  readonly gapCount?: number;
  readonly missingTailBars?: number;
  readonly latestBarTs?: number;
}

export interface ExternalAgentEntryHealthVerdict {
  readonly allowed: boolean;
  readonly code?: "INSTRUMENT_HEALTH_UNSAFE" | "HEALTH_DEGRADED_ENTRY_BLOCKED" | "DATA_GAP_UNREPAIRED";
  readonly reason: string;
  readonly systemHealthStatus: HealthState;
  readonly systemSummaryNotice: string | null;
  readonly instrumentHealthStatus: HealthState;
  readonly pauseAlerts: boolean;
  readonly degradedNotice: string | null;
  readonly degradedFeeds: readonly {
    readonly streamKey: string;
    readonly mode: FeedConnectionMode;
    readonly timeframe?: Timeframe;
  }[];
  readonly dataGaps: readonly EntryDataGapIssue[];
}

function computeUnsyncedTailBars(
  latestBarTs: number,
  timeframe: Timeframe,
  nowTs: number,
  closeGraceMs: number,
): number {
  const effectiveEndTs = nowTs - closeGraceMs;
  if (effectiveEndTs <= latestBarTs) {
    return 0;
  }
  if (timeframe === "1M") {
    let cursor = barCloseTs(latestBarTs, "1M");
    let count = 0;
    while (barCloseTs(cursor, "1M") <= effectiveEndTs) {
      count += 1;
      cursor = barCloseTs(cursor, "1M");
    }
    return count;
  }
  const tfMs = timeframeToMs(timeframe);
  const steps = Math.floor((effectiveEndTs - latestBarTs) / tfMs) - 1;
  return steps > 0 ? steps : 0;
}

/**
 * Sole online access gate for Talaria v2 (`@talaria/gateway`).
 * Evaluates 4-tuple authorization, enforces ProposalDraft hard gates,
 * and synchronously records every ALLOW and DENY decision to `audit_records`.
 */
export class PermissionGateway {
  readonly dataFoundation: DataFoundationPort;
  readonly core: DeterministicCore;
  readonly store: GatewayStore;
  readonly wakeupHub: WakeupHub;
  readonly notificationHub: NotificationHub;
  private readonly gatewayEventStream: GatewayEventStream;
  private readonly healthReporter: HealthReporter;
  private readonly healthReader: HealthReader;
  private researchScanner: HistoricalScanHandler | undefined;
  private backtestEngine: BacktestJobRunner;
  private agentReplayManager: AgentReplayManager;
  private ownsAgentReplayManager: boolean;
  private researchJobManager: ResearchJobManager;
  private ownsResearchJobManager: boolean;
  private readonly maxPendingDraftsPerInstrument: number;
  private readonly focusHistoryWarmupTimeoutMs: number;
  private readonly now: () => number;
  private focusRevision = 0;
  private focusApplyChain: Promise<void> = Promise.resolve();
  private closed = false;
  private disposePromise: Promise<void> | null = null;
  private focusWarmupController: AbortController | null = null;
  private readonly focusWarmupInFlight = new Set<Promise<void>>();
  private readonly inFlightDraftReviews = new Set<string>();
  private readonly lastRoundWakeupState = new Map<
    string,
    { readonly status: PositionRoundStatus; readonly currentQty: string }
  >();

  constructor(options: PermissionGatewayOptions) {
    this.dataFoundation = options.dataFoundation;
    this.core = options.core;
    this.now = options.now ?? (() => Date.now());
    this.healthReporter = options.healthReporter ?? options.health ?? NOOP_HEALTH_REPORTER;
    this.healthReader = resolveGatewayHealthReader(options.healthReader, options.health);
    this.store = new GatewayStore({ dbPath: options.dbPath, now: this.now });
    this.gatewayEventStream = new GatewayEventStream(this.core.eventStream, (event) => {
      if (event.type === "alert.triggered") {
        this.wakeupHub.handleAlertTriggered(event.trigger);
      } else if (event.type === "watchlist_alert.triggered") {
        this.wakeupHub.handleWatchlistAlertBatch(event.batch);
      } else if (event.type === "execution.round_updated") {
        this.handleExecutionRoundEventForWakeup(event.round, event.tsUtc);
      } else if (event.type === "system.mode_changed") {
        this.handleSystemModeEventForWakeup(event);
      }
      this.notificationHub?.handleCoreEvent(event);
    });
    this.wakeupHub = new WakeupHub({
      db: this.store.getDatabase(),
      now: this.now,
      emitEvent: (event) => {
        this.gatewayEventStream.emit(event);
        this.notificationHub?.handleCoreEvent(event);
      },
      webhookFetch: options.webhookFetch,
      healthReporter: this.healthReporter,
      onWebhookAudit: (delivery, wakeup) => {
        this.recordAudit(
          {
            principal: wakeup.source === "HUMAN" ? "HUMAN" : "RESEARCH_SCRIPT",
            actorId: "wakeup_webhook",
          },
          "wakeup.webhook",
          `wakeup:${wakeup.wakeupId}:webhook`,
          delivery.status === "DELIVERED" ? "ALLOW" : "DENY",
          delivery.status === "DELIVERED"
            ? `Webhook delivered (${delivery.statusCode ?? 200}) to ${delivery.targetUrl} in ${delivery.durationMs}ms`
            : `Webhook delivery failed to ${delivery.targetUrl}: ${delivery.error ?? "unknown error"}`,
          wakeup.snapshotId,
        );
      },
    });
    this.notificationHub = new NotificationHub({
      db: this.store.getDatabase(),
      now: this.now,
      emitEvent: (event) => this.gatewayEventStream.emit(event),
      webhookFetch: options.webhookFetch,
      healthReporter: this.healthReporter,
      onDeliveryAudit: (delivery) => {
        this.recordAudit(
          {
            principal: "HUMAN",
            actorId: "notification_webhook",
          },
          "notification.webhook",
          `notification:${delivery.receiverId}:${delivery.domain}`,
          delivery.status === "DELIVERED" ? "ALLOW" : "DENY",
          delivery.status === "DELIVERED"
            ? `Notification webhook "${delivery.receiverName}" delivered (${delivery.statusCode ?? 200}) [${delivery.domain}] to ${delivery.targetUrl} in ${delivery.durationMs}ms`
            : `Notification webhook "${delivery.receiverName}" failed [${delivery.domain}] to ${delivery.targetUrl}: ${delivery.error ?? "unknown error"}`,
          null,
        );
      },
    });
    this.researchScanner = normalizeScanner(options.researchScanner);
    this.backtestEngine =
      options.backtestEngine ??
      new BacktestEngine({
        dataFoundation: createReadOnlyResearchDataFoundation(this.dataFoundation),
        registry: this.core.registry,
      });
    if (options.researchJobManager) {
      this.researchJobManager = options.researchJobManager;
      this.ownsResearchJobManager = false;
    } else {
      this.researchJobManager = new ResearchJobManager({
        scanner: buildJobScannerFromInput(
          options.researchScanner,
          this.dataFoundation,
          this.core,
          this.now,
          this.healthReporter,
        ),
        backtestEngine: this.backtestEngine,
        healthReporter: this.healthReporter,
        now: this.now,
      });
      this.ownsResearchJobManager = true;
    }
    if (options.agentReplayManager) {
      this.agentReplayManager = options.agentReplayManager;
      this.ownsAgentReplayManager = false;
    } else {
      const replayBacktestEngine =
        this.backtestEngine instanceof BacktestEngine
          ? this.backtestEngine
          : new BacktestEngine({
              dataFoundation: createReadOnlyResearchDataFoundation(this.dataFoundation),
              registry: this.core.registry,
            });
      this.agentReplayManager = new AgentReplayManager({
        backtestEngine: replayBacktestEngine,
        ...(options.agentReplayDbPath ? { dbPath: options.agentReplayDbPath } : {}),
        now: this.now,
        llmFetch: options.llmFetch,
      });
      this.ownsAgentReplayManager = true;
    }
    this.maxPendingDraftsPerInstrument =
      options.maxPendingDraftsPerInstrument ?? DEFAULT_MAX_PENDING_DRAFTS_PER_INSTRUMENT;
    this.focusHistoryWarmupTimeoutMs = Math.max(
      0,
      options.focusHistoryWarmupTimeoutMs ?? 2_000,
    );
  }

  get eventStream(): CoreEventStream {
    return this.gatewayEventStream;
  }

  setResearchScanner(scanner: HistoricalScanInput | undefined): void {
    this.researchScanner = normalizeScanner(scanner);
    const prev = this.ownsResearchJobManager ? this.researchJobManager : null;
    this.researchJobManager = new ResearchJobManager({
      scanner: buildJobScannerFromInput(
        scanner,
        this.dataFoundation,
        this.core,
        this.now,
        this.healthReporter,
      ),
      backtestEngine: this.backtestEngine,
      healthReporter: this.healthReporter,
      now: this.now,
    });
    this.ownsResearchJobManager = true;
    void prev?.dispose();
  }

  setResearchJobManager(manager: ResearchJobManager | undefined): void {
    const prev = this.ownsResearchJobManager ? this.researchJobManager : null;
    if (manager) {
      this.researchJobManager = manager;
      this.ownsResearchJobManager = false;
    } else {
      this.researchJobManager = new ResearchJobManager({
        scanner: buildJobScannerFromInput(
          undefined,
          this.dataFoundation,
          this.core,
          this.now,
          this.healthReporter,
        ),
        backtestEngine: this.backtestEngine,
        healthReporter: this.healthReporter,
        now: this.now,
      });
      this.ownsResearchJobManager = true;
    }
    if (prev) {
      void prev.dispose();
    }
  }

  async dispose(): Promise<void> {
    if (this.disposePromise) {
      return this.disposePromise;
    }
    this.closed = true;
    this.focusRevision += 1;
    this.focusWarmupController?.abort();
    this.focusWarmupController = null;
    this.disposePromise = (async () => {
      this.wakeupHub.dispose();
      this.notificationHub.dispose();
      this.gatewayEventStream.dispose();
      if (this.ownsResearchJobManager) {
        await this.researchJobManager.dispose();
      }
      if (this.ownsAgentReplayManager) {
        await this.agentReplayManager.dispose();
      }
      await Promise.allSettled([this.focusApplyChain, ...this.focusWarmupInFlight]);
      this.store.close();
    })();
    return this.disposePromise;
  }

  close(): void {
    void this.dispose().catch(() => {});
  }

  private recordAudit(
    ctx: {
      readonly principal: AuditPrincipal;
      readonly actorId: string;
      readonly reportedActor?: string;
    },
    action: GatewayAction | string,
    resource: string,
    decision: AuditDecision,
    reason: string,
    snapshotId: string | null = null,
  ): AuditRecord {
    const actorId = ctx.actorId || "anonymous";
    const sanitizedReported = ctx.reportedActor?.replace(/[\r\n]+/g, " ").trim();
    const annotatedReason =
      sanitizedReported && sanitizedReported.length > 0 && sanitizedReported !== actorId
        ? `${reason} [reportedActor=${sanitizedReported}]`
        : reason;
    return this.store.appendAuditRecord({
      requestId: `req-${randomUUID()}`,
      tsUtc: this.now(),
      principal: ctx.principal,
      actorId,
      action,
      resource,
      snapshotId,
      decision,
      reason: annotatedReason,
    });
  }

  recordExternalDenial(
    principal: AuditPrincipal,
    actorId: string,
    action: GatewayAction | string,
    resource: string,
    reason: string,
    snapshotId: string | null = null,
    reportedActor?: string,
  ): AuditRecord {
    return this.recordAudit(
      {
        principal,
        actorId,
        ...(reportedActor !== undefined ? { reportedActor } : {}),
      },
      action,
      resource,
      "DENY",
      reason,
      snapshotId,
    );
  }

  authorizeSocketConnection(ctx: GatewayCallerContext, resource: string): void {
    this.authorizeOrThrow(ctx, "core.read", resource);
  }

  private authorizeOrThrow(
    ctx: GatewayCallerContext,
    action: GatewayAction,
    resource: string,
    snapshotId: string | null = null,
    skipAuditOnAllow = false,
  ): void {
    const mode: SystemTradingMode = this.core.executionSeam.mode;
    const verdict = authorizeAction(ctx.principal, action, resource, mode);
    if (verdict.decision === "DENY") {
      this.recordAudit(ctx, action, resource, "DENY", verdict.reason, snapshotId);
      throw new GatewayError("FORBIDDEN", 403, verdict.reason);
    }
    if (!skipAuditOnAllow) {
      this.recordAudit(ctx, action, resource, "ALLOW", verdict.reason, snapshotId);
    }
  }

  private denyGate(
    ctx: GatewayCallerContext,
    action: GatewayAction,
    resource: string,
    code: string,
    statusCode: number,
    message: string,
    snapshotId: string | null = null,
    details?: unknown,
  ): never {
    this.recordAudit(ctx, action, resource, "DENY", message, snapshotId);
    throw new GatewayError(code, statusCode, message, details);
  }

  private recordUnexpectedFailureAudit(
    ctx: GatewayCallerContext,
    action: GatewayAction,
    resource: string,
    error: unknown,
    snapshotId: string | null = null,
  ): void {
    if (error instanceof GatewayError) return;
    const msg = error instanceof Error ? error.message : String(error);
    this.recordAudit(ctx, action, resource, "DENY", `Unexpected internal error: ${msg}`, snapshotId);
  }

  private async evaluateExternalAgentEntryHealthGate(
    instrumentId: string,
    snapshot?: EvidenceSnapshot | null,
  ): Promise<ExternalAgentEntryHealthVerdict> {
    const keyTimeframes = new Set<Timeframe>(EXECUTION_KEY_TIMEFRAMES);
    if (snapshot?.timeframe) {
      keyTimeframes.add(snapshot.timeframe);
    }

    const healthVerdict = evaluateHealthGate({
      instrumentId,
      healthReader: this.healthReader,
      blockOnDegradedHealth: true,
      keyTimeframes,
    });

    const instrumentFeeds = (this.dataFoundation.getFeedStatuses?.() ?? []).filter(
      (f) => f.instrumentId === instrumentId,
    );
    const degradedFeeds = instrumentFeeds
      .filter(
        (f) =>
          DEGRADED_FEED_MODES.has(f.mode) &&
          (f.kind !== "bars" || f.timeframe === undefined || keyTimeframes.has(f.timeframe)),
      )
      .map((f) => ({
        streamKey: f.streamKey,
        mode: f.mode,
        ...(f.timeframe !== undefined ? { timeframe: f.timeframe } : {}),
      }));

    const isLiveDataContext =
      this.dataFoundation.getFeedMode?.() === "LIVE" ||
      instrumentFeeds.some((f) => f.mode === "LIVE");

    const nowTs = this.now();
    const dataGaps: EntryDataGapIssue[] = [];

    if (this.dataFoundation.instruments.get(instrumentId)) {
      const datasets = this.dataFoundation.listLocalDatasets
        ? await this.dataFoundation.listLocalDatasets()
        : [];
      const dataset = datasets.find((d) => d.instrumentId === instrumentId);
      const checkedTfs = new Set<Timeframe>();
      let sawExplicitMissingTailField = false;

      if (dataset) {
        for (const tfSummary of dataset.timeframes) {
          if (!keyTimeframes.has(tfSummary.timeframe)) {
            continue;
          }
          checkedTfs.add(tfSummary.timeframe);
          if (tfSummary.barCount === 0) {
            dataGaps.push({
              timeframe: tfSummary.timeframe,
              kind: "empty_coverage",
            });
            continue;
          }
          if (tfSummary.gapWindows.length > 0) {
            dataGaps.push({
              timeframe: tfSummary.timeframe,
              kind: "internal_gap",
              gapCount: tfSummary.gapWindows.length,
              latestBarTs: tfSummary.latestBarTs,
            });
          }
          if (isLiveDataContext) {
            if (tfSummary.missingTailBars !== undefined) {
              sawExplicitMissingTailField = true;
              if (tfSummary.missingTailBars >= 2) {
                dataGaps.push({
                  timeframe: tfSummary.timeframe,
                  kind: "unsynced_tail_gap",
                  missingTailBars: tfSummary.missingTailBars,
                  latestBarTs: tfSummary.latestBarTs,
                });
              } else if (tfSummary.missingTailBars === 1) {
                const nextClosedBarEndTs =
                  tfSummary.timeframe === "1M"
                    ? barCloseTs(barCloseTs(tfSummary.latestBarTs, "1M"), "1M")
                    : tfSummary.latestBarTs + 2 * timeframeToMs(tfSummary.timeframe);
                if (
                  !(
                    nowTs >= nextClosedBarEndTs &&
                    nowTs < nextClosedBarEndTs + TAIL_GAP_CLOSE_GRACE_MS
                  )
                ) {
                  dataGaps.push({
                    timeframe: tfSummary.timeframe,
                    kind: "unsynced_tail_gap",
                    missingTailBars: tfSummary.missingTailBars,
                    latestBarTs: tfSummary.latestBarTs,
                  });
                }
              }
            } else {
              const missing = computeUnsyncedTailBars(
                tfSummary.latestBarTs,
                tfSummary.timeframe,
                nowTs,
                TAIL_GAP_CLOSE_GRACE_MS,
              );
              if (missing > 0) {
                dataGaps.push({
                  timeframe: tfSummary.timeframe,
                  kind: "unsynced_tail_gap",
                  missingTailBars: missing,
                  latestBarTs: tfSummary.latestBarTs,
                });
              }
            }
          }
        }

        if (
          isLiveDataContext &&
          dataset.hasPendingSync === true &&
          !sawExplicitMissingTailField &&
          dataGaps.length === 0
        ) {
          dataGaps.push({
            timeframe: snapshot?.timeframe ?? "1m",
            kind: "pending_sync",
          });
        }
      }

      if (this.dataFoundation.getLocalTimeframeCoverage) {
        const extraTfsToCheck: Timeframe[] = [];
        for (const tf of keyTimeframes) {
          if (!checkedTfs.has(tf)) {
            extraTfsToCheck.push(tf);
          }
        }
        const pinnedIds =
          extraTfsToCheck.length > 0 ? await this.core.listPinnedCollectors() : [];
        const isPinnedInstrument = pinnedIds.includes(instrumentId);

        for (const tf of extraTfsToCheck) {
          const cov = await this.dataFoundation.getLocalTimeframeCoverage(instrumentId, tf);
          if (cov.gapWindows.length > 0) {
            dataGaps.push({
              timeframe: cov.timeframe,
              kind: "internal_gap",
              gapCount: cov.gapWindows.length,
              ...(cov.latestBarTs !== null ? { latestBarTs: cov.latestBarTs } : {}),
            });
          }
          if (cov.barCount === 0) {
            const requiresNonEmpty =
              tf === snapshot?.timeframe ||
              (isLiveDataContext &&
                (isPinnedInstrument ||
                  tf === "1m" ||
                  instrumentFeeds.some((f) => f.kind === "bars" && f.timeframe === tf)));
            if (requiresNonEmpty) {
              dataGaps.push({
                timeframe: cov.timeframe,
                kind: "empty_coverage",
              });
            }
          } else if (isLiveDataContext && cov.latestBarTs !== null) {
            const missing = computeUnsyncedTailBars(
              cov.latestBarTs,
              cov.timeframe,
              nowTs,
              TAIL_GAP_CLOSE_GRACE_MS,
            );
            if (missing > 0) {
              dataGaps.push({
                timeframe: cov.timeframe,
                kind: "unsynced_tail_gap",
                missingTailBars: missing,
                latestBarTs: cov.latestBarTs,
              });
            }
          }
        }
      }
    }

    const baseInfo = {
      systemHealthStatus: healthVerdict.systemHealth.status,
      systemSummaryNotice: healthVerdict.systemHealth.summaryNotice,
      instrumentHealthStatus: healthVerdict.instrumentHealth.status,
      pauseAlerts: healthVerdict.instrumentHealth.pauseAlerts,
      degradedNotice: healthVerdict.instrumentHealth.degradedNotice,
      degradedFeeds,
      dataGaps,
    };

    if (!healthVerdict.allowed && !healthVerdict.backfillingOnly) {
      return {
        ...baseInfo,
        allowed: false,
        code: healthVerdict.code ?? "HEALTH_DEGRADED_ENTRY_BLOCKED",
        reason: `${healthVerdict.reason}; EXTERNAL_AGENT new entries are blocked until health recovers to 'healthy' (stand aside, trigger enqueue_download_job, or use risk-reducing interventions only)`,
      };
    }

    if (degradedFeeds.length > 0) {
      const allBackfilling = degradedFeeds.every((f) => f.mode === "BACKFILLING");
      const feedDesc = degradedFeeds.map((f) => `${f.streamKey}(${f.mode})`).join(", ");
      return {
        ...baseInfo,
        allowed: false,
        code: allBackfilling ? "DATA_GAP_UNREPAIRED" : "HEALTH_DEGRADED_ENTRY_BLOCKED",
        reason: `Instrument ${instrumentId} feed stream is degraded [${feedDesc}]; EXTERNAL_AGENT new entries are blocked until live streams recover (stand aside, trigger enqueue_download_job, or use risk-reducing interventions only)`,
      };
    }

    if (dataGaps.length > 0) {
      const gapDesc = dataGaps
        .map((g) => {
          if (g.kind === "internal_gap") {
            return `${g.timeframe}:internal_gap(${g.gapCount ?? 1})`;
          }
          if (g.kind === "unsynced_tail_gap") {
            return `${g.timeframe}:unsynced_tail(${g.missingTailBars ?? 1} bar(s))`;
          }
          if (g.kind === "empty_coverage") {
            return `${g.timeframe}:empty_coverage(0 bars)`;
          }
          return `${g.timeframe}:pending_sync`;
        })
        .join(", ");
      return {
        ...baseInfo,
        allowed: false,
        code: "DATA_GAP_UNREPAIRED",
        reason: `Instrument ${instrumentId} has unrepaired data gap(s) [${gapDesc}]; EXTERNAL_AGENT new entries are blocked until gaps are repaired via enqueue_download_job`,
      };
    }

    if (!healthVerdict.allowed) {
      return {
        ...baseInfo,
        allowed: false,
        code: "DATA_GAP_UNREPAIRED",
        reason: `${healthVerdict.reason}; EXTERNAL_AGENT new entries are blocked until backfill completes (stand aside, trigger enqueue_download_job, or use risk-reducing interventions only)`,
      };
    }

    return {
      ...baseInfo,
      allowed: true,
      reason: `Instrument ${instrumentId} and system health are healthy with complete key-timeframe coverage`,
    };
  }

  private async assertExternalAgentEntryHealthAllowed(
    ctx: GatewayCallerContext,
    action: GatewayAction,
    resource: string,
    instrumentId: string,
    snapshot?: EvidenceSnapshot | null,
  ): Promise<void> {
    const verdict = await this.evaluateExternalAgentEntryHealthGate(instrumentId, snapshot);
    if (verdict.allowed) {
      return;
    }
    this.denyGate(
      ctx,
      action,
      resource,
      verdict.code ?? "HEALTH_DEGRADED_ENTRY_BLOCKED",
      503,
      verdict.reason,
      snapshot?.snapshotId ?? null,
      {
        gate: "external_agent_health_and_data_guard",
        instrumentId,
        systemHealthStatus: verdict.systemHealthStatus,
        systemSummaryNotice: verdict.systemSummaryNotice,
        instrumentHealthStatus: verdict.instrumentHealthStatus,
        pauseAlerts: verdict.pauseAlerts,
        degradedNotice: verdict.degradedNotice,
        degradedFeeds: verdict.degradedFeeds,
        dataGaps: verdict.dataGaps,
        allowedActions: [
          "stand_aside",
          "enqueue_download_job",
          "intervene_paper_position",
          "trigger_latching_stop",
        ],
      },
    );
  }

  async listVenues(ctx: GatewayCallerContext): Promise<readonly VenueDescriptor[]> {
    this.authorizeOrThrow(ctx, "core.read", "venues:list");
    if (this.dataFoundation.listVenues) {
      return this.dataFoundation.listVenues();
    }
    return [
      {
        venue: "binance",
        displayName: "Binance",
        shortName: "Binance",
        category: "crypto",
        supportedContractTypes: ["perpetual", "spot"],
        status: "ACTIVE",
      },
    ];
  }

  async listVenueCapabilities(ctx: GatewayCallerContext): Promise<readonly VenueDataCapability[]> {
    this.authorizeOrThrow(ctx, "core.read", "venues:capabilities");
    if (this.dataFoundation.listVenueCapabilities) {
      return this.dataFoundation.listVenueCapabilities();
    }
    return [];
  }

  async getVenueCapability(
    ctx: GatewayCallerContext,
    venue: string,
  ): Promise<VenueDataCapability> {
    const normalized = typeof venue === "string" ? venue.trim() : "";
    const resource = `venues:capability:${normalized || "unknown"}`;
    this.authorizeOrThrow(ctx, "core.read", resource, null, true);
    if (!normalized) {
      this.denyGate(ctx, "core.read", resource, "BAD_REQUEST", 400, "venue is required");
    }
    const capability =
      this.dataFoundation.getVenueCapability?.(normalized) ??
      this.dataFoundation.listVenueCapabilities?.().find((c) => c.venue === normalized) ??
      null;
    if (!capability) {
      this.denyGate(
        ctx,
        "core.read",
        resource,
        "NOT_FOUND",
        404,
        `Venue data capability not found: ${normalized}`,
      );
    }
    this.recordAudit(
      ctx,
      "core.read",
      resource,
      "ALLOW",
      `Retrieved data capability for venue ${normalized}`,
    );
    return capability;
  }

  async discoverVenueInstruments(
    ctx: GatewayCallerContext,
    venue: string,
    options: {
      readonly refreshFromExchange?: boolean;
      readonly search?: string;
      readonly contractType?: ContractType;
    } = {},
  ): Promise<readonly Instrument[]> {
    const resource = `venues:markets:${venue}`;
    this.authorizeOrThrow(ctx, "core.read", resource, null, true);
    try {
      let result = this.dataFoundation.discoverVenueInstruments
        ? await this.dataFoundation.discoverVenueInstruments(venue, options)
        : this.dataFoundation.instruments.list({ venue });
      if (!this.dataFoundation.discoverVenueInstruments && options.contractType !== undefined) {
        result = result.filter((inst) => inst.contractType === options.contractType);
      }
      this.recordAudit(
        ctx,
        "core.read",
        resource,
        "ALLOW",
        `Discovered ${result.length} instrument(s) for ${venue}`,
      );
      return result;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.denyGate(ctx, "core.read", resource, "NOT_FOUND", 404, msg);
    }
  }

  async selectVenueInstrument(
    ctx: GatewayCallerContext,
    input: { readonly venue: string; readonly instrumentId: string },
  ): Promise<Instrument> {
    const venue = typeof input.venue === "string" ? input.venue.trim() : "";
    const instrumentId = typeof input.instrumentId === "string" ? input.instrumentId.trim() : "";
    const resource = `catalog:select:${venue || "unknown"}:${instrumentId || "unknown"}`;
    this.authorizeOrThrow(ctx, "catalog.write", resource, null, true);
    if (!venue || !instrumentId) {
      this.denyGate(
        ctx,
        "catalog.write",
        resource,
        "BAD_REQUEST",
        400,
        "venue and instrumentId are required",
      );
    }

    const existing = this.dataFoundation.instruments.get(instrumentId);
    let target: Instrument | undefined =
      existing && existing.venue === venue ? existing : undefined;

    if (!target && this.dataFoundation.discoverVenueInstruments) {
      try {
        const discovered = await this.dataFoundation.discoverVenueInstruments(venue);
        target = discovered.find((inst) => inst.instrumentId === instrumentId);
        if (!target) {
          const refreshed = await this.dataFoundation.discoverVenueInstruments(venue, {
            refreshFromExchange: true,
          });
          target = refreshed.find((inst) => inst.instrumentId === instrumentId);
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        this.denyGate(ctx, "catalog.write", resource, "NOT_FOUND", 404, msg);
      }
    }

    if (!target || target.venue !== venue) {
      this.denyGate(
        ctx,
        "catalog.write",
        resource,
        "NOT_FOUND",
        404,
        `Instrument '${instrumentId}' not found on venue '${venue}'`,
      );
    }

    const registered = this.dataFoundation.registerInstrument
      ? this.dataFoundation.registerInstrument(target)
      : target;
    this.recordAudit(
      ctx,
      "catalog.write",
      resource,
      "ALLOW",
      `Selected instrument ${registered.instrumentId} from ${venue}`,
    );
    return registered;
  }

  async listInstruments(
    ctx: GatewayCallerContext,
    filter?: { readonly venue?: string; readonly activeOnly?: boolean },
  ): Promise<readonly Instrument[]> {
    this.authorizeOrThrow(ctx, "core.read", "instruments:list");
    return this.dataFoundation.instruments.list(filter);
  }

  async queryBars(
    ctx: GatewayCallerContext,
    options: PitQueryOptions,
  ): Promise<PointInTimeView> {
    const rawOpts = (options && typeof options === "object" ? options : {}) as Partial<PitQueryOptions>;
    const resource = `bars:${String(rawOpts.instrumentId ?? "unknown")}:${String(rawOpts.timeframe ?? "unknown")}`;
    this.authorizeOrThrow(ctx, "snapshot.read", resource, null, true);
    const parsed = PitQueryOptionsSchema.safeParse(options);
    if (!parsed.success) {
      this.denyGate(ctx, "snapshot.read", resource, "BAD_REQUEST", 400, parsed.error.message);
    }
    try {
      const view = await this.dataFoundation.queryPit(parsed.data);
      this.recordAudit(
        ctx,
        "snapshot.read",
        resource,
        "ALLOW",
        `Queried ${view.bars.length} PIT bars`,
      );
      return view;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.denyGate(ctx, "snapshot.read", resource, "NOT_FOUND", 404, msg);
    }
  }

  private resolveSnapshotPluginContext(
    freezeOptions?: FreezeEvidenceSnapshotOptions,
  ): readonly SnapshotPluginContextEntry[] {
    if (freezeOptions?.pluginContext !== undefined) {
      return freezeOptions.pluginContext.map((entry) =>
        SnapshotPluginContextEntrySchema.parse(entry),
      );
    }
    return this.core.collectPluginContext(freezeOptions);
  }

  private async freezeSnapshotViaCore(
    pitOptions: PitQueryOptions,
    reason: SnapshotReason,
    freezeOptions?: FreezeEvidenceSnapshotOptions,
  ): Promise<EvidenceSnapshot> {
    const pluginContext = this.resolveSnapshotPluginContext(freezeOptions);
    const corePort: DeterministicCorePort = this.core;
    return corePort.freezeEvidenceSnapshot
      ? corePort.freezeEvidenceSnapshot(pitOptions, reason, {
          ...freezeOptions,
          pluginContext,
        })
      : this.dataFoundation.freezeEvidenceSnapshot(pitOptions, reason, {
          pluginContext,
        });
  }

  async freezeSnapshot(
    ctx: GatewayCallerContext,
    options: PitQueryOptions,
    reason: SnapshotReason = "MANUAL_VIEW",
    freezeOptions?: FreezeEvidenceSnapshotOptions,
  ): Promise<EvidenceSnapshot> {
    const rawOpts = (options && typeof options === "object" ? options : {}) as Partial<PitQueryOptions>;
    const resource = `snapshot:freeze:${String(rawOpts.instrumentId ?? "unknown")}:${String(rawOpts.timeframe ?? "unknown")}`;
    this.authorizeOrThrow(ctx, "snapshot.read", resource, null, true);
    const parsedOptions = PitQueryOptionsSchema.safeParse(options);
    const parsedReason = SnapshotReasonSchema.safeParse(reason);
    const parsedFreezeOptions =
      freezeOptions !== undefined
        ? FreezeEvidenceSnapshotOptionsSchema.safeParse(freezeOptions)
        : undefined;
    if (!parsedOptions.success) {
      this.denyGate(ctx, "snapshot.read", resource, "BAD_REQUEST", 400, parsedOptions.error.message);
    }
    if (!parsedReason.success) {
      this.denyGate(ctx, "snapshot.read", resource, "BAD_REQUEST", 400, parsedReason.error.message);
    }
    if (parsedFreezeOptions && !parsedFreezeOptions.success) {
      this.denyGate(
        ctx,
        "snapshot.read",
        resource,
        "BAD_REQUEST",
        400,
        parsedFreezeOptions.error.message,
      );
    }
    try {
      const snapshot = await this.freezeSnapshotViaCore(
        parsedOptions.data,
        parsedReason.data,
        parsedFreezeOptions?.data,
      );
      this.recordAudit(
        ctx,
        "snapshot.read",
        `snapshot:${snapshot.snapshotId}`,
        "ALLOW",
        `Frozen evidence snapshot ${snapshot.snapshotId}`,
        snapshot.snapshotId,
      );
      return snapshot;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.denyGate(ctx, "snapshot.read", resource, "BAD_REQUEST", 400, msg);
    }
  }

  async getSnapshot(
    ctx: GatewayCallerContext,
    snapshotId: string,
  ): Promise<EvidenceSnapshot | null> {
    const resource = `snapshot:${snapshotId}`;
    this.authorizeOrThrow(ctx, "snapshot.read", resource, snapshotId);
    return this.dataFoundation.getEvidenceSnapshot(snapshotId);
  }

  async listSnapshots(
    ctx: GatewayCallerContext,
    filter?: ListEvidenceSnapshotsFilter,
  ): Promise<readonly EvidenceSnapshot[]> {
    const resource = "snapshot:list";
    this.authorizeOrThrow(ctx, "snapshot.read", resource, null);
    if (filter?.timeframe !== undefined) {
      const parsedTf = TimeframeSchema.safeParse(filter.timeframe);
      if (!parsedTf.success) {
        this.denyGate(ctx, "snapshot.read", resource, "BAD_REQUEST", 400, parsedTf.error.message);
      }
    }
    if (filter?.reason !== undefined) {
      const parsedReason = SnapshotReasonSchema.safeParse(filter.reason);
      if (!parsedReason.success) {
        this.denyGate(
          ctx,
          "snapshot.read",
          resource,
          "BAD_REQUEST",
          400,
          parsedReason.error.message,
        );
      }
    }
    if (
      filter?.limit !== undefined &&
      (typeof filter.limit !== "number" || !Number.isInteger(filter.limit) || filter.limit <= 0)
    ) {
      this.denyGate(
        ctx,
        "snapshot.read",
        resource,
        "BAD_REQUEST",
        400,
        "Snapshot list limit must be a positive integer",
      );
    }
    return this.dataFoundation.listEvidenceSnapshots
      ? await this.dataFoundation.listEvidenceSnapshots(filter)
      : [];
  }

  /**
   * Verifies snapshot integrity (SHA-256) and computes a strictly read-only chart replay payload.
   * Rejects missing snapshots with 404 NOT_FOUND and tampered/corrupt snapshots with 422 SNAPSHOT_INTEGRITY_ERROR.
   */
  async replaySnapshot(
    ctx: GatewayCallerContext,
    snapshotId: string,
  ): Promise<SnapshotReplayPayload> {
    const normalizedId = typeof snapshotId === "string" ? snapshotId.trim() : "";
    const resource = `snapshot:${normalizedId || "unknown"}:replay`;
    this.authorizeOrThrow(ctx, "snapshot.read", resource, normalizedId || null, true);

    if (!normalizedId) {
      this.denyGate(ctx, "snapshot.read", resource, "BAD_REQUEST", 400, "snapshotId is required");
    }

    let snapshot: EvidenceSnapshot | null;
    try {
      snapshot = await this.dataFoundation.getEvidenceSnapshot(normalizedId);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.denyGate(
        ctx,
        "snapshot.read",
        resource,
        "SNAPSHOT_INTEGRITY_ERROR",
        422,
        msg,
        normalizedId,
      );
    }

    if (!snapshot) {
      this.denyGate(
        ctx,
        "snapshot.read",
        resource,
        "NOT_FOUND",
        404,
        `Snapshot not found: ${normalizedId}`,
        normalizedId,
      );
    }

    let payload: SnapshotReplayPayload;
    try {
      payload = await this.core.computeSnapshotReplay(snapshot);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.denyGate(
        ctx,
        "snapshot.read",
        resource,
        "SNAPSHOT_INTEGRITY_ERROR",
        422,
        msg,
        normalizedId,
      );
    }

    this.recordAudit(
      ctx,
      "snapshot.read",
      resource,
      "ALLOW",
      `Replayed evidence snapshot ${normalizedId} (${payload.parameterSource})`,
      normalizedId,
    );
    return payload;
  }

  async buildPluginDescriptors(): Promise<readonly PluginDescriptor[]> {
    const configs = await this.core.listPluginConfigs();
    const configById = new Map(configs.map((c) => [c.pluginId, c]));
    return this.core.registry.listWithMetadata().map(({ plugin, origin, removable }) => {
      const manifestClassic = (plugin.manifest as { readonly classic?: boolean }).classic;
      return {
        manifest: plugin.manifest,
        config: configById.get(plugin.manifest.id) ?? null,
        origin,
        removable,
        ...(manifestClassic !== undefined ? { classic: manifestClassic } : {}),
      };
    });
  }

  async computeChartState(
    ctx: GatewayCallerContext,
    params: {
      readonly instrumentId: string;
      readonly timeframe: Timeframe;
      readonly cutoffTs: number;
      readonly options?: ChartStateOptions;
    },
  ): Promise<
    ChartStateProjection & {
      readonly activePlugins: readonly PluginDescriptor[];
    }
  > {
    const resource = `chart_state:${params.instrumentId}:${params.timeframe}`;
    if (params.options?.persistOverlays === true) {
      this.authorizeOrThrow(ctx, "overlay.write", resource, null, true);
      if (ctx.principal !== "HUMAN") {
        this.denyGate(
          ctx,
          "overlay.write",
          resource,
          "FORBIDDEN",
          403,
          `Principal ${ctx.principal} is not permitted to persist plugin overlays via computeChartState`,
        );
      }
    }
    this.authorizeOrThrow(ctx, "core.read", resource, null, true);

    if (!this.dataFoundation.instruments.get(params.instrumentId)) {
      this.denyGate(
        ctx,
        "core.read",
        resource,
        "UNKNOWN_INSTRUMENT",
        404,
        `Unknown instrumentId: ${params.instrumentId}`,
      );
    }
    if (!Number.isInteger(params.cutoffTs) || params.cutoffTs < 0) {
      this.denyGate(
        ctx,
        "core.read",
        resource,
        "BAD_REQUEST",
        400,
        "cutoffTs must be a non-negative integer",
      );
    }
    if (
      params.options?.strictCutoff !== undefined &&
      typeof params.options.strictCutoff !== "boolean"
    ) {
      this.denyGate(
        ctx,
        "core.read",
        resource,
        "BAD_REQUEST",
        400,
        "strictCutoff must be a boolean",
      );
    }
    if (
      params.options?.includeClimate !== undefined &&
      typeof params.options.includeClimate !== "boolean"
    ) {
      this.denyGate(
        ctx,
        "core.read",
        resource,
        "BAD_REQUEST",
        400,
        "includeClimate must be a boolean",
      );
    }
    try {
      const persistOverlays = params.options?.persistOverlays === true;
      const sanitizedOptions: ChartStateOptions = {
        ...(params.options?.limitBars !== undefined ? { limitBars: params.options.limitBars } : {}),
        ...(params.options?.includeDerivatives !== undefined
          ? { includeDerivatives: params.options.includeDerivatives }
          : {}),
        ...(params.options?.strictCutoff !== undefined
          ? { strictCutoff: params.options.strictCutoff }
          : {}),
        ...(params.options?.includeClimate !== undefined
          ? { includeClimate: params.options.includeClimate }
          : {}),
        persistOverlays,
      };
      const projection = await this.core.computeChartState(
        params.instrumentId,
        params.timeframe,
        params.cutoffTs,
        sanitizedOptions,
      );
      const activePlugins = await this.buildPluginDescriptors();
      this.recordAudit(
        ctx,
        persistOverlays ? "overlay.write" : "core.read",
        resource,
        "ALLOW",
        `Computed chart state for ${params.instrumentId} (${params.timeframe}, cutoffTs=${projection.cutoffTs}, strictCutoff=${String(sanitizedOptions.strictCutoff ?? false)})`,
      );
      return {
        ...projection,
        activePlugins,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.denyGate(ctx, "core.read", resource, "BAD_REQUEST", 400, msg);
    }
  }

  async listPlugins(ctx: GatewayCallerContext): Promise<readonly PluginDescriptor[]> {
    this.authorizeOrThrow(ctx, "core.read", "plugins:list");
    return this.buildPluginDescriptors();
  }

  async setPluginConfig(ctx: GatewayCallerContext, config: PluginConfig): Promise<PluginConfig> {
    const raw = (config && typeof config === "object" ? config : {}) as Partial<PluginConfig>;
    const pluginId = typeof raw.pluginId === "string" ? raw.pluginId.trim() : "";
    const resource = `plugin:${pluginId || "unknown"}`;
    this.authorizeOrThrow(ctx, "overlay.write", resource, null, true);
    if (ctx.principal !== "HUMAN") {
      const meta = pluginId ? this.core.registry.getMetadata(pluginId) : undefined;
      if (ctx.principal !== "EXTERNAL_AGENT" || meta?.origin !== "AI") {
        this.denyGate(
          ctx,
          "overlay.write",
          resource,
          "FORBIDDEN",
          403,
          `Principal ${ctx.principal} is not permitted to modify ${meta?.origin ?? "builtin"} plugin config`,
        );
      }
    }
    const parsed = PluginConfigSchema.safeParse({
      ...raw,
      updatedTs: typeof raw.updatedTs === "number" && raw.updatedTs > 0 ? raw.updatedTs : this.now(),
    });
    if (!parsed.success) {
      this.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, parsed.error.message);
    }
    try {
      await this.core.setPluginConfig(parsed.data);
      this.recordAudit(
        ctx,
        "overlay.write",
        resource,
        "ALLOW",
        `Updated plugin config ${parsed.data.pluginId}`,
      );
      return parsed.data;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, msg);
    }
  }

  async validateUserPlugin(
    ctx: GatewayCallerContext,
    input: { readonly code: string; readonly timeoutMs?: number },
  ): Promise<PluginValidationReport> {
    const resource = "plugins:validate";
    this.authorizeOrThrow(ctx, "core.read", resource, null, true);
    if (!input || typeof input.code !== "string") {
      this.denyGate(ctx, "core.read", resource, "BAD_REQUEST", 400, "code string is required");
    }
    if (
      input.timeoutMs !== undefined &&
      (!Number.isInteger(input.timeoutMs) || input.timeoutMs <= 0 || input.timeoutMs > 30_000)
    ) {
      this.denyGate(
        ctx,
        "core.read",
        resource,
        "BAD_REQUEST",
        400,
        "timeoutMs must be an integer between 1 and 30000",
      );
    }
    const report = await validateUserPluginSource(input.code, {
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      builtinPluginIds: this.core.registry.getBuiltinIds(),
    });
    this.recordAudit(
      ctx,
      "core.read",
      resource,
      "ALLOW",
      `Validated user plugin ${report.pluginId ?? "(unknown)"} (valid=${report.valid})`,
    );
    return report;
  }

  async saveUserPlugin(
    ctx: GatewayCallerContext,
    input: {
      readonly code: string;
      readonly enabled?: boolean;
      readonly hotReload?: boolean;
      readonly timeoutMs?: number;
    },
  ): Promise<SaveUserPluginResult> {
    const resource = "plugins:user";
    this.authorizeOrThrow(ctx, "overlay.write", resource, null, true);
    if (!input || typeof input.code !== "string") {
      this.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, "code string is required");
    }
    if (
      input.timeoutMs !== undefined &&
      (!Number.isInteger(input.timeoutMs) || input.timeoutMs <= 0 || input.timeoutMs > 30_000)
    ) {
      this.denyGate(
        ctx,
        "overlay.write",
        resource,
        "BAD_REQUEST",
        400,
        "timeoutMs must be an integer between 1 and 30000",
      );
    }
    if (!this.core.registry.getUserPluginsDir()) {
      this.denyGate(
        ctx,
        "overlay.write",
        resource,
        "USER_PLUGINS_DIR_NOT_CONFIGURED",
        500,
        "Isolated user plugins directory is not configured on this runtime",
      );
    }

    const validation = await validateUserPluginSource(input.code, {
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      builtinPluginIds: this.core.registry.getBuiltinIds(),
    });

    if (!validation.valid || !validation.pluginId || !validation.manifest) {
      const summaryMsg = validation.diagnostics
        .map((d) => (d.line ? `L${d.line}: ${d.message}` : d.message))
        .join("; ");
      this.denyGate(
        ctx,
        "overlay.write",
        `plugin:${validation.pluginId ?? "user"}`,
        "PLUGIN_VALIDATION_FAILED",
        422,
        summaryMsg || "User plugin failed validation gates",
        null,
        validation,
      );
    }

    const pluginId = validation.pluginId;
    const pluginResource = `plugin:${pluginId}`;
    const existingMeta = this.core.registry.getMetadata(pluginId);
    if (existingMeta?.origin === "BUILTIN") {
      this.denyGate(
        ctx,
        "overlay.write",
        pluginResource,
        "BUILTIN_PLUGIN_PROTECTED",
        403,
        `Cannot overwrite built-in plugin '${pluginId}'`,
      );
    }
    if (ctx.principal === "EXTERNAL_AGENT" && existingMeta && existingMeta.origin !== "AI") {
      this.denyGate(
        ctx,
        "overlay.write",
        pluginResource,
        "CROSS_SOURCE_MUTATION_DENIED",
        403,
        `EXTERNAL_AGENT cannot overwrite ${existingMeta.origin}-authored user plugin '${pluginId}'`,
      );
    }

    const origin: "HUMAN" | "AI" = ctx.principal === "EXTERNAL_AGENT" ? "AI" : "HUMAN";
    const { entryPath } = this.core.registry.saveUserPluginFiles({
      pluginId,
      version: validation.manifest.version,
      source: input.code,
      origin,
      nowTs: this.now(),
    });

    const reload =
      input.hotReload === false
        ? null
        : await this.core.reloadPlugins({
            origin,
            savedPluginId: pluginId,
            savedPluginDisplayName: validation.manifest.displayName,
          });
    if (input.enabled !== undefined) {
      await this.core.setPluginConfig({
        pluginId,
        enabled: input.enabled,
        params: {},
        updatedTs: this.now(),
      });
    }

    this.recordAudit(
      ctx,
      "overlay.write",
      pluginResource,
      "ALLOW",
      `Saved and ${reload ? "hot-reloaded" : "staged"} ${origin} user plugin ${pluginId}`,
    );

    return {
      saved: true,
      pluginId,
      origin,
      entryPath,
      validation,
      reload,
    };
  }

  async reloadPlugins(ctx: GatewayCallerContext): Promise<PluginReloadSummary> {
    const resource = "plugins:reload";
    this.authorizeOrThrow(ctx, "overlay.write", resource, null, true);
    const summary = await this.core.reloadPlugins();
    this.recordAudit(
      ctx,
      "overlay.write",
      resource,
      "ALLOW",
      `Reloaded plugins (builtin=${summary.builtinCount}, user=${summary.userCount}, removed=${summary.removed.length})`,
    );
    return summary;
  }

  async removeUserPlugin(
    ctx: GatewayCallerContext,
    pluginId: string,
  ): Promise<RemoveUserPluginResult> {
    const normalizedId = typeof pluginId === "string" ? pluginId.trim() : "";
    const resource = `plugin:${normalizedId || "unknown"}`;
    this.authorizeOrThrow(ctx, "overlay.write", resource, null, true);
    if (!normalizedId) {
      this.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, "pluginId is required");
    }

    const meta = this.core.registry.getMetadata(normalizedId);
    if (!meta) {
      this.denyGate(
        ctx,
        "overlay.write",
        resource,
        "NOT_FOUND",
        404,
        `Plugin not found: ${normalizedId}`,
      );
    }
    if (meta.origin === "BUILTIN" || !meta.removable) {
      this.denyGate(
        ctx,
        "overlay.write",
        resource,
        "BUILTIN_PLUGIN_PROTECTED",
        403,
        `Built-in plugin '${normalizedId}' cannot be removed`,
      );
    }
    if (ctx.principal === "EXTERNAL_AGENT" && meta.origin !== "AI") {
      this.denyGate(
        ctx,
        "overlay.write",
        resource,
        "CROSS_SOURCE_MUTATION_DENIED",
        403,
        `EXTERNAL_AGENT cannot remove ${meta.origin}-authored user plugin '${normalizedId}'`,
      );
    }

    const archived = this.core.registry.archiveUserPluginDir(normalizedId, this.now());
    if (!archived.archived) {
      this.denyGate(
        ctx,
        "overlay.write",
        resource,
        "NOT_FOUND",
        404,
        `User plugin directory not found for '${normalizedId}'`,
      );
    }

    const reload = await this.core.reloadPlugins();
    this.recordAudit(
      ctx,
      "overlay.write",
      resource,
      "ALLOW",
      `Removed ${meta.origin} user plugin ${normalizedId}`,
    );

    return {
      removed: true,
      pluginId: normalizedId,
      previousOrigin: meta.origin,
      reload,
    };
  }

  async listOverlays(
    ctx: GatewayCallerContext,
    instrumentId: string,
    timeframe?: Timeframe,
    filter?: OverlayListFilter,
  ): Promise<readonly ChartOverlay[]> {
    this.authorizeOrThrow(ctx, "core.read", `overlays:${instrumentId}`);
    return this.core.listOverlays(instrumentId, timeframe, filter);
  }

  async getActiveOverlaysAndAlerts(
    ctx: GatewayCallerContext,
    instrumentId: string,
    timeframe?: Timeframe,
    statuses: readonly OverlayStatus[] = ["active"],
  ): Promise<{
    readonly overlays: readonly ChartOverlay[];
    readonly alerts: readonly AlertRule[];
    readonly briefings: readonly MarketBriefing[];
  }> {
    this.authorizeOrThrow(ctx, "core.read", `overlays_and_alerts:${instrumentId}`);
    const overlays = (await this.core.listOverlays(instrumentId, timeframe, {
      includeInactive: statuses.includes("invalid"),
    })).filter(overlay => statuses.includes(overlayStatus(overlay)));
    const alerts = (
      await this.core.listAlertRules(instrumentId, { statuses: ["active"] })
    ).filter((rule) => timeframe === undefined || rule.timeframe === timeframe);
    const briefings = await this.core.listBriefings(instrumentId, timeframe);
    return { overlays, alerts, briefings };
  }

  private async requireInstrumentAndSnapshot(
    ctx: GatewayCallerContext,
    action: GatewayAction,
    resource: string,
    instrumentId: unknown,
    snapshotId: unknown,
  ): Promise<{ readonly instrument: Instrument; readonly snapshot: EvidenceSnapshot }> {
    const snapRef = typeof snapshotId === "string" && snapshotId.trim() ? snapshotId.trim() : null;
    const instrument =
      typeof instrumentId === "string" ? this.dataFoundation.instruments.get(instrumentId) : null;
    if (!instrument) {
      this.denyGate(
        ctx,
        action,
        resource,
        "UNKNOWN_INSTRUMENT",
        404,
        `Unknown instrumentId: ${String(instrumentId)}`,
        snapRef,
      );
    }
    if (!snapRef) {
      this.denyGate(
        ctx,
        action,
        resource,
        "MISSING_SNAPSHOT",
        400,
        `${action} requires a valid snapshotId bound to an EvidenceSnapshot`,
        null,
      );
    }
    let snapshot: EvidenceSnapshot | null = null;
    try {
      snapshot = await this.dataFoundation.getEvidenceSnapshot(snapRef);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.denyGate(
        ctx,
        action,
        resource,
        "SNAPSHOT_INVALID",
        400,
        `Failed to load EvidenceSnapshot ${snapRef}: ${msg}`,
        snapRef,
      );
    }
    if (!snapshot) {
      this.denyGate(
        ctx,
        action,
        resource,
        "SNAPSHOT_NOT_FOUND",
        400,
        `Referenced EvidenceSnapshot not found: ${snapRef}`,
        snapRef,
      );
    }
    if (snapshot.instrumentId !== instrument.instrumentId) {
      this.denyGate(
        ctx,
        action,
        resource,
        "SNAPSHOT_MISMATCH",
        400,
        `Snapshot ${snapshot.snapshotId} belongs to ${snapshot.instrumentId}, not ${instrument.instrumentId}`,
        snapshot.snapshotId,
      );
    }
    return { instrument, snapshot };
  }

  private async validateGeometryAgainstSnapshot(
    ctx: GatewayCallerContext,
    action: GatewayAction,
    resource: string,
    instrument: Instrument,
    snapshot: EvidenceSnapshot,
    geometry: ChartOverlayGeometry,
  ): Promise<void> {
    try {
      await this.validateOverlayGeometryPrices(instrument, snapshot, geometry);
    } catch (error) {
      if (error instanceof GatewayError) {
        this.denyGate(ctx, action, resource, error.code, error.statusCode, error.message, snapshot.snapshotId);
      }
      const msg = error instanceof Error ? error.message : String(error);
      this.denyGate(ctx, action, resource, "INVALID_GEOMETRY", 400, msg, snapshot.snapshotId);
    }
  }

  async upsertOverlay(
    ctx: GatewayCallerContext,
    overlay: ChartOverlay | Record<string, unknown>,
  ): Promise<ChartOverlay> {
    const raw = (overlay && typeof overlay === "object" && !Array.isArray(overlay)
      ? overlay
      : {}) as Record<string, unknown>;
    const snapRef = typeof raw.snapshotId === "string" && raw.snapshotId ? raw.snapshotId : null;
    const rawOverlayId =
      typeof raw.overlayId === "string" && raw.overlayId.trim().length > 0
        ? raw.overlayId.trim()
        : undefined;
    const resource = `overlay:${rawOverlayId ?? "new"}`;
    this.authorizeOrThrow(ctx, "overlay.write", resource, snapRef, true);

    if (!overlay || typeof overlay !== "object" || Array.isArray(overlay)) {
      this.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, "Overlay payload must be an object", snapRef);
    }

    if (ctx.principal === "EXTERNAL_AGENT") {
      if (raw.source !== undefined && raw.source !== "AI") {
        this.denyGate(
          ctx,
          "overlay.write",
          resource,
          "FORBIDDEN_SOURCE",
          403,
          `EXTERNAL_AGENT cannot write overlay with source '${String(raw.source)}'; must be AI`,
          snapRef,
        );
      }
      const nowTs = this.now();
      const geomKind =
        raw.geometry && typeof raw.geometry === "object"
          ? (raw.geometry as { kind?: unknown }).kind
          : undefined;
      const candidate = {
        ...raw,
        overlayId: rawOverlayId ?? `ov-ai-${randomUUID()}`,
        kind: raw.kind ?? geomKind,
        source: "AI",
        lineage: raw.lineage ?? [],
        createdTs: nowTs,
        updatedTs: nowTs,
        active: typeof raw.active === "boolean" ? raw.active : true,
      };
      const parsed = ChartOverlaySchema.safeParse(candidate);
      if (!parsed.success) {
        this.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, parsed.error.message, snapRef);
      }
      if (parsed.data.lifecycle) {
        delete parsed.data.lifecycle.dormantAtTs;
        delete parsed.data.lifecycle.dormantReason;
        delete parsed.data.lifecycle.breaches;
        delete parsed.data.lifecycle.breachBarTs;
        delete parsed.data.lifecycle.evaluationTimeframe;
      }
      const existing = this.core.getOverlay(parsed.data.overlayId);
      if (existing && existing.source !== "AI") {
        this.denyGate(
          ctx,
          "overlay.write",
          `overlay:${existing.overlayId}`,
          "CROSS_SOURCE_MUTATION_DENIED",
          403,
          `Cross-source mutation denied: EXTERNAL_AGENT (AI) cannot mutate ${existing.source} overlay ${existing.overlayId}`,
          snapRef,
        );
      }
      if (existing && existing.instrumentId !== parsed.data.instrumentId) {
        this.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, "Cannot move an overlay across instruments", snapRef);
      }
      if (existing?.lifecycle && !parsed.data.lifecycle &&
          (raw.active === false || !existing.active)) {
        this.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, "Include lifecycle and reason when changing status", snapRef);
      }
      if (existing && (existing.lifecycle || parsed.data.lifecycle) &&
          JSON.stringify(existing.geometry) !== JSON.stringify(parsed.data.geometry)) {
        this.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, "Create a new overlay for changed anchors", snapRef);
      }
      this.assertLineageSourceIsolation(ctx, parsed.data, snapRef);
      const { instrument, snapshot } = await this.requireInstrumentAndSnapshot(
        ctx,
        "overlay.write",
        `overlay:${parsed.data.overlayId}`,
        parsed.data.instrumentId,
        parsed.data.snapshotId,
      );
      await this.validateGeometryAgainstSnapshot(
        ctx,
        "overlay.write",
        `overlay:${parsed.data.overlayId}`,
        instrument,
        snapshot,
        parsed.data.geometry,
      );
      let saved: ChartOverlay;
      try {
        saved = await this.core.upsertOverlay({
          ...parsed.data,
          createdTs: existing?.createdTs ?? nowTs,
          updatedTs: nowTs,
          ...(parsed.data.lifecycle && { active: parsed.data.lifecycle.status !== "invalid" }),
        }, ctx.actorId);
      } catch (error) {
        this.recordUnexpectedFailureAudit(ctx, "overlay.write", `overlay:${parsed.data.overlayId}`, error, snapshot.snapshotId);
        throw error;
      }
      this.recordAudit(
        ctx,
        "overlay.write",
        `overlay:${saved.overlayId}`,
        "ALLOW",
        `AI upserted overlay ${saved.overlayId}`,
        snapshot.snapshotId,
      );
      return saved;
    }

    const parsed = ChartOverlaySchema.safeParse(overlay);
    if (!parsed.success) {
      this.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, parsed.error.message, snapRef);
    }
    const existing = this.core.getOverlay(parsed.data.overlayId);
    if (existing && existing.source === "SCRIPT" && parsed.data.source === "SCRIPT") {
      this.denyGate(
        ctx,
        "overlay.write",
        `overlay:${existing.overlayId}`,
        "SCRIPT_OVERLAY_PROTECTED",
        403,
        `Cannot directly overwrite SCRIPT overlay '${existing.overlayId}'`,
        snapRef,
      );
    }
    if (parsed.data.source !== "HUMAN") {
      this.denyGate(
        ctx,
        "overlay.write",
        `overlay:${parsed.data.overlayId}`,
        "FORBIDDEN_SOURCE",
        403,
        `${ctx.principal} cannot write overlay with source '${parsed.data.source}'; must be HUMAN`,
        snapRef,
      );
    }
    if (existing && existing.source !== "HUMAN") {
      this.denyGate(
        ctx,
        "overlay.write",
        `overlay:${existing.overlayId}`,
        existing.source === "SCRIPT" ? "SCRIPT_OVERLAY_PROTECTED" : "CROSS_SOURCE_MUTATION_DENIED",
        403,
        `Cross-source mutation denied: ${ctx.principal} (HUMAN) cannot overwrite ${existing.source} overlay '${existing.overlayId}'`,
        snapRef,
      );
    }
    this.assertLineageSourceIsolation(ctx, parsed.data, snapRef);
    try {
      const saved = await this.core.upsertOverlay(parsed.data, ctx.actorId);
      this.recordAudit(
        ctx,
        "overlay.write",
        `overlay:${saved.overlayId}`,
        "ALLOW",
        `Upserted official overlay ${saved.overlayId}`,
        saved.snapshotId ?? null,
      );
      return saved;
    } catch (error) {
      if (error instanceof CrossSourceMutationError) {
        this.denyGate(
          ctx,
          "overlay.write",
          `overlay:${parsed.data.overlayId}`,
          "CROSS_SOURCE_MUTATION_DENIED",
          403,
          error.message,
          snapRef,
        );
      }
      this.recordUnexpectedFailureAudit(ctx, "overlay.write", `overlay:${parsed.data.overlayId}`, error, snapRef);
      throw error;
    }
  }

  async editOverlayAsHuman(
    ctx: GatewayCallerContext,
    overlayId: string,
    patch: Omit<HumanOverlayEditPatch, "editedBy" | "editedTs" | "newOverlayId"> & {
      readonly editedTs?: number;
    },
  ): Promise<ChartOverlay> {
    const resource = `overlay:${overlayId}`;
    this.authorizeOrThrow(ctx, "overlay.write", resource, null, true);
    if (ctx.principal !== "HUMAN") {
      this.denyGate(
        ctx,
        "overlay.write",
        resource,
        "FORBIDDEN",
        403,
        `Principal ${ctx.principal} is not permitted to perform human overlay edits`,
      );
    }
    if (
      patch &&
      typeof patch === "object" &&
      "newOverlayId" in patch &&
      (patch as Record<string, unknown>).newOverlayId !== undefined
    ) {
      this.denyGate(
        ctx,
        "overlay.write",
        resource,
        "BAD_REQUEST",
        400,
        "Client-supplied newOverlayId is forbidden for human overlay edits",
      );
    }
    const parsedPatch = HumanOverlayPatchSchema.safeParse(patch);
    if (!parsedPatch.success) {
      this.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, parsedPatch.error.message);
    }
    try {
      // SCRIPT/AI originals are governed separately via deactivateOverlay/clearAiOutputs (ADR-0009),
      // which return impactedAlertRules; human edits derive a server-assigned HUMAN fork ID.
      const saved = await this.core.editOverlayAsHuman(overlayId, {
        ...(parsedPatch.data.title !== undefined ? { title: parsedPatch.data.title } : {}),
        ...(parsedPatch.data.geometry !== undefined ? { geometry: parsedPatch.data.geometry } : {}),
        editedBy: ctx.actorId,
        editedTs: parsedPatch.data.editedTs ?? this.now(),
      });
      this.recordAudit(
        ctx,
        "overlay.write",
        `overlay:${saved.overlayId}`,
        "ALLOW",
        `Human edited overlay ${overlayId} -> ${saved.overlayId}`,
        saved.snapshotId ?? null,
      );
      return saved;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const isNotFound = error instanceof OverlayNotFoundError || /Overlay not found/i.test(msg);
      this.denyGate(
        ctx,
        "overlay.write",
        resource,
        isNotFound ? "NOT_FOUND" : "BAD_REQUEST",
        isNotFound ? 404 : 400,
        msg,
      );
    }
  }

  async editOverlayAsAi(
    ctx: GatewayCallerContext,
    overlayId: string,
    patch: AiOverlayPatchInput,
  ): Promise<ChartOverlay> {
    const normalizedId = typeof overlayId === "string" ? overlayId.trim() : "";
    const resource = `overlay:${normalizedId || "unknown"}`;
    const rawPatch = (patch && typeof patch === "object" ? patch : {}) as Partial<AiOverlayPatchInput>;
    const rawSnap = typeof rawPatch.snapshotId === "string" && rawPatch.snapshotId ? rawPatch.snapshotId : null;
    this.authorizeOrThrow(ctx, "overlay.write", resource, rawSnap, true);
    if (ctx.principal !== "EXTERNAL_AGENT") {
      this.denyGate(
        ctx,
        "overlay.write",
        resource,
        "FORBIDDEN",
        403,
        `Only EXTERNAL_AGENT may call editOverlayAsAi`,
        rawSnap,
      );
    }
    if (!normalizedId) {
      this.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, "overlayId is required", rawSnap);
    }
    const existing = this.core.getOverlay(normalizedId);
    if (!existing) {
      this.denyGate(ctx, "overlay.write", resource, "NOT_FOUND", 404, `Overlay not found: ${normalizedId}`, rawSnap);
    }
    if (existing.source !== "AI") {
      this.denyGate(
        ctx,
        "overlay.write",
        resource,
        "CROSS_SOURCE_MUTATION_DENIED",
        403,
        `Cross-source mutation denied: AI cannot edit ${existing.source} overlay ${normalizedId}`,
        rawSnap ?? existing.snapshotId ?? null,
      );
    }
    const parsedPatch = AiOverlayPatchSchema.safeParse(patch);
    if (!parsedPatch.success) {
      this.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, parsedPatch.error.message, rawSnap);
    }
    const effectiveSnapshotId = parsedPatch.data.snapshotId ?? existing.snapshotId;
    const { instrument, snapshot } = await this.requireInstrumentAndSnapshot(
      ctx,
      "overlay.write",
      resource,
      existing.instrumentId,
      effectiveSnapshotId,
    );
    const nextGeometry = parsedPatch.data.geometry ?? existing.geometry;
    if (existing.lifecycle && JSON.stringify(nextGeometry) !== JSON.stringify(existing.geometry)) {
      this.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, "Create a new overlay for changed anchors", rawSnap);
    }
    await this.validateGeometryAgainstSnapshot(
      ctx,
      "overlay.write",
      resource,
      instrument,
      snapshot,
      nextGeometry,
    );
    const updated = ChartOverlaySchema.parse({
      ...existing,
      ...(parsedPatch.data.title !== undefined ? { title: parsedPatch.data.title } : {}),
      ...(parsedPatch.data.timeframe !== undefined ? { timeframe: parsedPatch.data.timeframe } : {}),
      kind: nextGeometry.kind,
      geometry: nextGeometry,
      snapshotId: snapshot.snapshotId,
      updatedTs: this.now(),
    });
    let saved: ChartOverlay;
    try {
      saved = await this.core.upsertOverlay(updated, ctx.actorId);
    } catch (error) {
      this.recordUnexpectedFailureAudit(ctx, "overlay.write", resource, error, snapshot.snapshotId);
      throw error;
    }
    this.recordAudit(
      ctx,
      "overlay.write",
      `overlay:${saved.overlayId}`,
      "ALLOW",
      `AI updated overlay ${saved.overlayId}`,
      snapshot.snapshotId,
    );
    return saved;
  }

  /**
   * Soft-deactivates an overlay respecting 3-source isolation:
   * - `SCRIPT` overlays are always protected (`403 SCRIPT_OVERLAY_PROTECTED`).
   * - `EXTERNAL_AGENT` may deactivate only `AI` overlays (`403 CROSS_SOURCE_MUTATION_DENIED` on `HUMAN`/`SCRIPT`).
   * - `HUMAN` may deactivate `HUMAN` or `AI` overlays.
   */
  async deactivateOverlay(
    ctx: GatewayCallerContext,
    overlayId: string,
    snapshotId?: string,
    reason?: string,
  ): Promise<DeactivateOverlayResult> {
    const normalizedId = typeof overlayId === "string" ? overlayId.trim() : "";
    const resource = `overlay:${normalizedId || "unknown"}`;
    const reqSnap = typeof snapshotId === "string" && snapshotId.trim() ? snapshotId.trim() : null;
    this.authorizeOrThrow(ctx, "overlay.write", resource, reqSnap, true);
    if (!normalizedId) {
      this.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, "overlayId is required", reqSnap);
    }
    try {
      const existing = this.core.getOverlay(normalizedId);
      if (!existing) {
        this.denyGate(
          ctx,
          "overlay.write",
          resource,
          "NOT_FOUND",
          404,
          `Overlay not found: ${normalizedId}`,
          reqSnap,
        );
      }
      if (existing.source === "SCRIPT") {
        throw new ScriptOverlayProtectedError(normalizedId, existing.pluginId);
      }
      let auditSnapshotId: string | null = reqSnap ?? existing.snapshotId ?? null;
      if (ctx.principal === "EXTERNAL_AGENT") {
        if (existing.source !== "AI") {
          throw new CrossSourceMutationError(normalizedId, existing.source, "AI");
        }
        if (existing.lifecycle && existing.active && !reason?.trim()) {
          this.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, "A reason is required to retire a managed overlay", reqSnap);
        }
        if (reqSnap) {
          const { snapshot } = await this.requireInstrumentAndSnapshot(
            ctx,
            "overlay.write",
            resource,
            existing.instrumentId,
            reqSnap,
          );
          auditSnapshotId = snapshot.snapshotId;
        }
      }
      const deactivated = await this.core.deactivateOverlay(
        normalizedId,
        ctx.principal === "EXTERNAL_AGENT" ? ["AI"] : undefined,
        reason,
      );
      const impactedAlertRules = await this.findImpactedOverlayAlerts([deactivated]);
      const impactSuffix =
        impactedAlertRules.length > 0
          ? ` (impactedAlerts=${impactedAlertRules.map((a) => a.alertId).join(",")})`
          : "";
      this.recordAudit(
        ctx,
        "overlay.write",
        `overlay:${deactivated.overlayId}`,
        "ALLOW",
        `Deactivated ${deactivated.source} overlay ${deactivated.overlayId}${impactSuffix}`,
        deactivated.snapshotId ?? auditSnapshotId,
      );
      return impactedAlertRules.length > 0
        ? { ...deactivated, impactedAlertRules }
        : deactivated;
    } catch (error) {
      if (error instanceof GatewayError) {
        throw error;
      }
      const msg = error instanceof Error ? error.message : String(error);
      if (error instanceof OverlayNotFoundError || /Overlay not found/i.test(msg)) {
        this.denyGate(ctx, "overlay.write", resource, "NOT_FOUND", 404, msg, reqSnap);
      }
      if (error instanceof ScriptOverlayProtectedError) {
        this.denyGate(ctx, "overlay.write", resource, "SCRIPT_OVERLAY_PROTECTED", 403, msg, reqSnap);
      }
      if (error instanceof CrossSourceMutationError) {
        this.denyGate(ctx, "overlay.write", resource, "CROSS_SOURCE_MUTATION_DENIED", 403, msg, reqSnap);
      }
      this.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, msg, reqSnap);
    }
  }

  private appendInternalConclusion(
    ctx: GatewayCallerContext,
    params: {
      readonly analysisId?: string;
      readonly idempotencyKey?: string;
      readonly source: OutputSource;
      readonly reportedActor?: string;
      readonly mcpSessionId?: string;
      readonly model?: string;
      readonly scopeKind: AnalysisConclusionScopeKind;
      readonly verdict: AnalysisConclusionVerdict;
      readonly analysisMode?: AnalysisMode;
      readonly cutoffTs?: number;
      readonly instrumentIds?: readonly string[];
      readonly timeframes?: readonly Timeframe[];
      readonly title: string;
      readonly summary: string;
      readonly keyFindings?: readonly string[];
      readonly rationale?: string;
      readonly evidenceRefs?: readonly string[];
      readonly snapshotIds?: readonly string[];
      readonly wakeupId?: string;
      readonly briefingId?: string;
      readonly draftId?: string;
      readonly roundId?: string;
      readonly replaySessionId?: string;
      readonly triggerId?: string;
      readonly decisionTrace?: DecisionTrace;
      readonly createdTs?: number;
    },
  ): { readonly created: boolean; readonly conclusion: AnalysisConclusion } {
    const conclusionId = `conc-${randomUUID()}`;
    const createdTs = params.createdTs ?? this.now();
    const analysisId =
      params.analysisId?.trim() ||
      params.wakeupId ||
      params.briefingId ||
      params.draftId ||
      params.roundId ||
      params.replaySessionId ||
      conclusionId;
    const resolvedReportedActor = params.reportedActor ?? ctx.reportedActor;
    const resolvedMcpSessionId = params.mcpSessionId ?? ctx.mcpSessionId;
    const res = this.store.appendAnalysisConclusion({
      conclusionId,
      analysisId,
      ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
      source: params.source,
      principal: ctx.principal,
      actorId: ctx.actorId || "anonymous",
      ...(resolvedReportedActor ? { reportedActor: resolvedReportedActor } : {}),
      ...(resolvedMcpSessionId ? { mcpSessionId: resolvedMcpSessionId } : {}),
      ...(params.model ? { model: params.model } : {}),
      scopeKind: params.scopeKind,
      verdict: params.verdict,
      analysisMode: params.analysisMode ?? "LIVE",
      ...(params.cutoffTs !== undefined ? { cutoffTs: params.cutoffTs } : {}),
      instrumentIds: [...(params.instrumentIds ?? [])],
      timeframes: [...(params.timeframes ?? [])],
      title: params.title,
      summary: params.summary,
      keyFindings: [...(params.keyFindings ?? [])],
      ...(params.rationale ? { rationale: params.rationale } : {}),
      evidenceRefs: [...(params.evidenceRefs ?? [])],
      snapshotIds: [...(params.snapshotIds ?? [])],
      ...(params.wakeupId ? { wakeupId: params.wakeupId } : {}),
      ...(params.briefingId ? { briefingId: params.briefingId } : {}),
      ...(params.draftId ? { draftId: params.draftId } : {}),
      ...(params.roundId ? { roundId: params.roundId } : {}),
      ...(params.replaySessionId ? { replaySessionId: params.replaySessionId } : {}),
      ...(params.triggerId ? { triggerId: params.triggerId } : {}),
      ...(params.decisionTrace !== undefined ? { decisionTrace: params.decisionTrace } : {}),
      createdTs,
    });
    if (res.created) {
      this.gatewayEventStream.emit({
        type: "conclusion.recorded",
        tsUtc: res.conclusion.createdTs,
        conclusion: res.conclusion,
      });
    }
    return res;
  }

  private async validateSnapshotExists(
    ctx: GatewayCallerContext,
    action: GatewayAction,
    resource: string,
    snapshotId: string,
  ): Promise<EvidenceSnapshot> {
    let snapshot: EvidenceSnapshot | null = null;
    try {
      snapshot = await this.dataFoundation.getEvidenceSnapshot(snapshotId);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.denyGate(
        ctx,
        action,
        resource,
        "SNAPSHOT_INVALID",
        400,
        `Failed to load EvidenceSnapshot ${snapshotId}: ${msg}`,
        snapshotId,
      );
    }
    if (!snapshot) {
      this.denyGate(
        ctx,
        action,
        resource,
        "SNAPSHOT_NOT_FOUND",
        400,
        `Referenced EvidenceSnapshot not found: ${snapshotId}`,
        snapshotId,
      );
    }
    return snapshot;
  }

  async recordAnalysisConclusion(
    ctx: GatewayCallerContext,
    input: RecordAnalysisConclusionInput,
  ): Promise<AnalysisConclusion> {
    const raw = (input && typeof input === "object" && !Array.isArray(input)
      ? input
      : {}) as Partial<RecordAnalysisConclusionInput>;
    const firstSnap =
      Array.isArray(raw.snapshotIds) &&
      typeof raw.snapshotIds[0] === "string" &&
      raw.snapshotIds[0].trim().length > 0
        ? raw.snapshotIds[0].trim()
        : null;
    const resource = `conclusion:${raw.analysisId?.trim() || raw.scopeKind || "new"}`;
    this.authorizeOrThrow(ctx, "overlay.write", resource, firstSnap, true);

    const parsed = RecordAnalysisConclusionInputSchema.safeParse(input);
    if (!parsed.success) {
      this.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, parsed.error.message, firstSnap);
    }

    const resolvedSource: OutputSource =
      parsed.data.source ?? (ctx.principal === "EXTERNAL_AGENT" ? "AI" : "HUMAN");
    if (ctx.principal === "EXTERNAL_AGENT" && resolvedSource !== "AI") {
      this.denyGate(
        ctx,
        "overlay.write",
        resource,
        "FORBIDDEN_SOURCE",
        403,
        `EXTERNAL_AGENT cannot record conclusion with source '${resolvedSource}'; must be AI`,
        firstSnap,
      );
    }
    if (ctx.principal === "HUMAN" && resolvedSource !== "HUMAN") {
      this.denyGate(
        ctx,
        "overlay.write",
        resource,
        "FORBIDDEN_SOURCE",
        403,
        `HUMAN cannot record conclusion with source '${resolvedSource}'; must be HUMAN`,
        firstSnap,
      );
    }

    const instrumentIds = Array.from(new Set(parsed.data.instrumentIds ?? []));
    for (const instId of instrumentIds) {
      if (!this.dataFoundation.instruments.get(instId)) {
        this.denyGate(
          ctx,
          "overlay.write",
          resource,
          "UNKNOWN_INSTRUMENT",
          404,
          `Unknown instrumentId: ${instId}`,
          firstSnap,
        );
      }
    }

    const snapshotIds = Array.from(new Set(parsed.data.snapshotIds ?? []));
    for (const snapId of snapshotIds) {
      await this.validateSnapshotExists(ctx, "overlay.write", resource, snapId);
    }

    let linkedWakeup: WakeupEvent | null = null;
    if (parsed.data.wakeupId) {
      linkedWakeup = this.wakeupHub.getWakeup(parsed.data.wakeupId);
      if (!linkedWakeup) {
        this.denyGate(
          ctx,
          "overlay.write",
          resource,
          "NOT_FOUND",
          404,
          `WakeupEvent not found: ${parsed.data.wakeupId}`,
          firstSnap,
        );
      }
    }

    let created: boolean;
    let conclusion: AnalysisConclusion;
    try {
      const appended = this.appendInternalConclusion(ctx, {
        ...(parsed.data.analysisId !== undefined ? { analysisId: parsed.data.analysisId } : {}),
        ...(parsed.data.idempotencyKey !== undefined
          ? { idempotencyKey: parsed.data.idempotencyKey }
          : {}),
        source: resolvedSource,
        ...(parsed.data.reportedActor !== undefined ? { reportedActor: parsed.data.reportedActor } : {}),
        ...(parsed.data.mcpSessionId !== undefined ? { mcpSessionId: parsed.data.mcpSessionId } : {}),
        ...(parsed.data.model !== undefined ? { model: parsed.data.model } : {}),
        scopeKind: parsed.data.scopeKind,
        verdict: parsed.data.verdict,
        analysisMode: parsed.data.analysisMode ?? linkedWakeup?.analysisMode ?? "LIVE",
        ...(parsed.data.cutoffTs !== undefined
          ? { cutoffTs: parsed.data.cutoffTs }
          : linkedWakeup?.cutoffTs !== undefined
            ? { cutoffTs: linkedWakeup.cutoffTs }
            : {}),
        instrumentIds,
        timeframes: parsed.data.timeframes ?? [],
        title: parsed.data.title,
        summary: parsed.data.summary,
        keyFindings: parsed.data.keyFindings ?? [],
        ...(parsed.data.rationale !== undefined ? { rationale: parsed.data.rationale } : {}),
        evidenceRefs:
          parsed.data.evidenceRefs ??
          snapshotIds.map((snapId) => `snapshot:${snapId}`),
        snapshotIds,
        ...(parsed.data.wakeupId !== undefined ? { wakeupId: parsed.data.wakeupId } : {}),
        ...(parsed.data.briefingId !== undefined ? { briefingId: parsed.data.briefingId } : {}),
        ...(parsed.data.draftId !== undefined ? { draftId: parsed.data.draftId } : {}),
        ...(parsed.data.roundId !== undefined ? { roundId: parsed.data.roundId } : {}),
        ...(parsed.data.replaySessionId !== undefined
          ? { replaySessionId: parsed.data.replaySessionId }
          : {}),
        ...(parsed.data.triggerId !== undefined
          ? { triggerId: parsed.data.triggerId }
          : linkedWakeup?.triggerId
            ? { triggerId: linkedWakeup.triggerId }
            : {}),
        ...(parsed.data.decisionTrace !== undefined
          ? { decisionTrace: parsed.data.decisionTrace }
          : {}),
      });
      created = appended.created;
      conclusion = appended.conclusion;
    } catch (error) {
      this.recordUnexpectedFailureAudit(ctx, "overlay.write", resource, error, firstSnap);
      throw error;
    }

    this.recordAudit(
      ctx,
      "overlay.write",
      `conclusion:${conclusion.conclusionId}`,
      "ALLOW",
      `${created ? "Recorded" : "Idempotent replay of"} ${conclusion.source} conclusion ${conclusion.conclusionId} (${conclusion.scopeKind}/${conclusion.verdict})`,
      conclusion.snapshotIds[0] ?? null,
    );
    return conclusion;
  }

  async getAnalysisConclusion(
    ctx: GatewayCallerContext,
    conclusionId: string,
  ): Promise<AnalysisConclusion> {
    const normalizedId = typeof conclusionId === "string" ? conclusionId.trim() : "";
    const resource = `conclusion:${normalizedId || "unknown"}`;
    this.authorizeOrThrow(ctx, "core.read", resource, null, ctx.principal === "HUMAN");
    if (!normalizedId) {
      this.denyGate(ctx, "core.read", resource, "BAD_REQUEST", 400, "conclusionId is required");
    }
    const found = this.store.getAnalysisConclusion(normalizedId);
    if (!found) {
      this.denyGate(
        ctx,
        "core.read",
        resource,
        "NOT_FOUND",
        404,
        `AnalysisConclusion not found: ${normalizedId}`,
      );
    }
    return found;
  }

  private validateConclusionListFilterOrDeny(
    ctx: GatewayCallerContext,
    resource: string,
    filter: AnalysisConclusionListFilter,
  ): void {
    if (
      filter.limit !== undefined &&
      (!Number.isInteger(filter.limit) || filter.limit < 1 || filter.limit > 200)
    ) {
      this.denyGate(
        ctx,
        "core.read",
        resource,
        "BAD_REQUEST",
        400,
        "limit must be an integer between 1 and 200",
      );
    }
    if (
      filter.beforeSeq !== undefined &&
      (!Number.isInteger(filter.beforeSeq) || filter.beforeSeq < 1)
    ) {
      this.denyGate(
        ctx,
        "core.read",
        resource,
        "BAD_REQUEST",
        400,
        "beforeSeq must be a positive integer",
      );
    }
    if (
      (filter.fromTs !== undefined && (!Number.isInteger(filter.fromTs) || filter.fromTs < 0)) ||
      (filter.toTs !== undefined && (!Number.isInteger(filter.toTs) || filter.toTs < 0)) ||
      (filter.maxCutoffTs !== undefined &&
        (!Number.isInteger(filter.maxCutoffTs) || filter.maxCutoffTs < 0))
    ) {
      this.denyGate(
        ctx,
        "core.read",
        resource,
        "BAD_REQUEST",
        400,
        "Timestamp filters must be non-negative integers",
      );
    }
  }

  async listAnalysisConclusions(
    ctx: GatewayCallerContext,
    filter: AnalysisConclusionListFilter = {},
  ): Promise<AnalysisConclusionPage> {
    const resource = `conclusions:${filter.instrumentId ?? "*"}`;
    this.authorizeOrThrow(ctx, "core.read", resource, null, true);
    this.validateConclusionListFilterOrDeny(ctx, resource, filter);
    try {
      const page = this.store.listAnalysisConclusions(filter);
      this.recordAudit(
        ctx,
        "core.read",
        resource,
        "ALLOW",
        `Listed ${page.items.length} analysis conclusion(s)`,
      );
      return page;
    } catch (error) {
      this.recordUnexpectedFailureAudit(ctx, "core.read", resource, error);
      throw error;
    }
  }

  async exportAnalysisConclusions(
    ctx: GatewayCallerContext,
    filter: AnalysisConclusionListFilter = {},
    format: AnalysisConclusionExportFormat = "markdown",
  ): Promise<AnalysisConclusionExportResult> {
    const resource = `conclusions:export:${filter.instrumentId ?? "*"}`;
    this.authorizeOrThrow(ctx, "core.read", resource, null, true);
    this.validateConclusionListFilterOrDeny(ctx, resource, filter);
    const parsedFormat = AnalysisConclusionExportFormatSchema.safeParse(format);
    if (!parsedFormat.success) {
      this.denyGate(ctx, "core.read", resource, "BAD_REQUEST", 400, parsedFormat.error.message);
    }

    try {
      const allItems: AnalysisConclusion[] = [];
      let cursor: number | undefined = filter.beforeSeq;
      const maxExportItems = 2000;
      while (allItems.length < maxExportItems) {
        const page = this.store.listAnalysisConclusions({
          ...filter,
          beforeSeq: cursor,
          limit: 200,
        });
        allItems.push(...page.items);
        if (page.nextCursor === null || page.items.length === 0) {
          break;
        }
        cursor = page.nextCursor;
      }
      const items = allItems.slice(0, maxExportItems);
      const dateSlug = new Date(this.now()).toISOString().slice(0, 10);

      if (parsedFormat.data === "json") {
        this.recordAudit(
          ctx,
          "core.read",
          resource,
          "ALLOW",
          `Exported ${items.length} analysis conclusion(s) as json`,
        );
        return {
          format: "json",
          filename: `talaria-conclusions-${dateSlug}.json`,
          mimeType: "application/json; charset=utf-8",
          content: JSON.stringify(
            {
              exportedTs: this.now(),
              count: items.length,
              items,
            },
            null,
            2,
          ),
          count: items.length,
        };
      }

    const lines: string[] = [
      `# Talaria Analysis Conclusions (${dateSlug})`,
      "",
      `- Total exported: ${items.length}`,
      "",
    ];
    for (const item of items) {
      lines.push(`## ${item.title}`);
      lines.push("");
      lines.push(`- **Conclusion ID**: \`${item.conclusionId}\` (seq: ${item.seq ?? "—"}, analysisId: \`${item.analysisId}\`)`);
      lines.push(`- **Created (UTC)**: ${new Date(item.createdTs).toISOString()}`);
      lines.push(
        `- **Actor**: ${item.source} · ${item.principal} · \`${item.actorId}\`${item.reportedActor ? ` (reported: ${item.reportedActor})` : ""}${item.model ? ` · model: ${item.model}` : ""}${item.mcpSessionId ? ` · mcpSession: \`${item.mcpSessionId}\`` : ""}`,
      );
      lines.push(
        `- **Scope & Verdict**: ${item.scopeKind} · **${item.verdict}** · ${item.analysisMode}${item.cutoffTs !== undefined ? ` (cutoff: ${new Date(item.cutoffTs).toISOString()})` : ""}`,
      );
      lines.push(
        `- **Markets**: ${item.instrumentIds.length > 0 ? item.instrumentIds.join(", ") : "Market-wide / Account"}${item.timeframes.length > 0 ? ` (${item.timeframes.join(", ")})` : ""}`,
      );
      const links = [
        item.wakeupId ? `wakeup=\`${item.wakeupId}\`` : null,
        item.briefingId ? `briefing=\`${item.briefingId}\`` : null,
        item.draftId ? `draft=\`${item.draftId}\`` : null,
        item.roundId ? `round=\`${item.roundId}\`` : null,
        item.replaySessionId ? `replay=\`${item.replaySessionId}\`` : null,
        item.triggerId ? `trigger=\`${item.triggerId}\`` : null,
      ].filter(Boolean);
      if (links.length > 0) {
        lines.push(`- **Links**: ${links.join(", ")}`);
      }
      if (item.snapshotIds.length > 0) {
        lines.push(`- **Snapshots**: ${item.snapshotIds.map((s) => `\`${s}\``).join(", ")}`);
      }
      lines.push("");
      lines.push(`**Summary**: ${item.summary}`);
      if (item.keyFindings.length > 0) {
        lines.push("");
        lines.push("**Key Findings**:");
        for (const f of item.keyFindings) {
          lines.push(`- ${f}`);
        }
      }
      if (item.rationale) {
        lines.push("");
        lines.push(`**Rationale**: ${item.rationale}`);
      }
      if (item.evidenceRefs.length > 0) {
        lines.push("");
        lines.push(`**Evidence Refs**: ${item.evidenceRefs.join(", ")}`);
      }
      if (item.decisionTrace) {
        const trace = item.decisionTrace;
        lines.push("");
        lines.push(`**Decision Trace**: \`${trace.actionTag}\``);
        for (const gate of trace.gates) {
          lines.push(
            `- \`${gate.stage}\` [${gate.status}]: ${gate.summary}${gate.detail ? ` — ${gate.detail}` : ""}`,
          );
        }
        if (trace.consideredSetup) {
          const setup = trace.consideredSetup;
          lines.push(
            `- **Considered Setup**: ${setup.direction} · entry=${setup.entryPrice} · stop=${setup.stopLossPrice} · target=${setup.targetPrice} · R:R=${setup.rewardToRisk}${setup.minRequiredRR !== undefined ? ` (min ${setup.minRequiredRR})` : ""}${setup.rejectionReason ? ` · rejected: ${setup.rejectionReason}` : ""}`,
          );
        }
        if (trace.opsSummary) {
          const opsParts = Object.entries(trace.opsSummary)
            .filter(([, value]) => value !== undefined)
            .map(([key, value]) => `${key}=${String(value)}`);
          if (opsParts.length > 0) {
            lines.push(`- **Ops**: ${opsParts.join(", ")}`);
          }
        }
      }
      lines.push("");
      lines.push("---");
      lines.push("");
    }

      this.recordAudit(
        ctx,
        "core.read",
        resource,
        "ALLOW",
        `Exported ${items.length} analysis conclusion(s) as markdown`,
      );
      return {
        format: "markdown",
        filename: `talaria-conclusions-${dateSlug}.md`,
        mimeType: "text/markdown; charset=utf-8",
        content: lines.join("\n"),
        count: items.length,
      };
    } catch (error) {
      this.recordUnexpectedFailureAudit(ctx, "core.read", resource, error);
      throw error;
    }
  }

  async listBriefings(
    ctx: GatewayCallerContext,
    filter?: BriefingListFilter,
  ): Promise<readonly MarketBriefing[]> {
    this.authorizeOrThrow(ctx, "core.read", `briefings:${filter?.instrumentId ?? "*"}`);
    return this.core.listBriefings(filter?.instrumentId, filter?.timeframe, {
      ...(filter?.outputSources ? { outputSources: filter.outputSources } : {}),
      ...(filter?.includeInactive ? { includeInactive: filter.includeInactive } : {}),
      ...(filter?.limit !== undefined ? { limit: filter.limit } : {}),
    });
  }

  async publishBriefing(
    ctx: GatewayCallerContext,
    input: PublishBriefingInput,
  ): Promise<MarketBriefing> {
    const raw = (input && typeof input === "object" && !Array.isArray(input)
      ? input
      : {}) as Partial<PublishBriefingInput>;
    const rawId =
      typeof raw.briefingId === "string" && raw.briefingId.trim().length > 0
        ? raw.briefingId.trim()
        : undefined;
    const resource = `briefing:${rawId ?? String(raw.instrumentId ?? "unknown")}`;
    const snapRef = typeof raw.snapshotId === "string" && raw.snapshotId.trim() ? raw.snapshotId.trim() : null;
    this.authorizeOrThrow(ctx, "overlay.write", resource, snapRef, true);

    const parsed = PublishBriefingInputSchema.safeParse(input);
    if (!parsed.success) {
      this.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, parsed.error.message, snapRef);
    }

    const resolvedSource: OutputSource =
      parsed.data.source ?? (ctx.principal === "EXTERNAL_AGENT" ? "AI" : "HUMAN");
    if (ctx.principal === "EXTERNAL_AGENT" && resolvedSource !== "AI") {
      this.denyGate(
        ctx,
        "overlay.write",
        resource,
        "FORBIDDEN_SOURCE",
        403,
        `EXTERNAL_AGENT cannot publish briefing with source '${resolvedSource}'; must be AI`,
        snapRef,
      );
    }
    if (ctx.principal === "HUMAN" && resolvedSource !== "HUMAN") {
      this.denyGate(
        ctx,
        "overlay.write",
        resource,
        "FORBIDDEN_SOURCE",
        403,
        `HUMAN cannot publish briefing with source '${resolvedSource}'; must be HUMAN`,
        snapRef,
      );
    }

    const { snapshot } = await this.requireInstrumentAndSnapshot(
      ctx,
      "overlay.write",
      resource,
      parsed.data.instrumentId,
      parsed.data.snapshotId,
    );

    const briefingId = rawId ?? `brief-${randomUUID()}`;
    const existing = this.core.getBriefing(briefingId);
    if (existing && existing.source !== resolvedSource) {
      this.denyGate(
        ctx,
        "overlay.write",
        `briefing:${briefingId}`,
        "CROSS_SOURCE_MUTATION_DENIED",
        403,
        `Cross-source mutation denied: ${resolvedSource} cannot overwrite ${existing.source} briefing ${briefingId}`,
        snapshot.snapshotId,
      );
    }
    if (existing && existing.instrumentId !== parsed.data.instrumentId) {
      this.denyGate(
        ctx,
        "overlay.write",
        `briefing:${briefingId}`,
        "CONFLICT",
        409,
        `Cannot reassign briefing ${briefingId} from ${existing.instrumentId} to ${parsed.data.instrumentId}`,
        snapshot.snapshotId,
      );
    }

    let linkedWakeup: WakeupEvent | null = null;
    if (parsed.data.wakeupId) {
      linkedWakeup = this.wakeupHub.getWakeup(parsed.data.wakeupId);
      if (!linkedWakeup) {
        this.denyGate(
          ctx,
          "overlay.write",
          `briefing:${briefingId}`,
          "NOT_FOUND",
          404,
          `WakeupEvent not found: ${parsed.data.wakeupId}`,
          snapshot.snapshotId,
        );
      }
    }

    const analysisMode = parsed.data.analysisMode ?? linkedWakeup?.analysisMode ?? "LIVE";
    const cutoffTs = parsed.data.cutoffTs ?? linkedWakeup?.cutoffTs ?? snapshot.cutoffTs;

    const nowTs = this.now();
    const condition = ThesisConditionSchema.parse(parsed.data);
    let inheritedOverlay: MarketBriefing["inheritedOverlay"];
    // An unambiguous AI overlay reference can supply the briefing's missing rule.
    const refs = parsed.data.evidenceRefs?.filter(ref => ref.startsWith("overlay:"));
    if (resolvedSource === "AI" && refs?.length === 1 && !condition.invalidation && condition.validUntilTs === undefined) {
      const target = this.core.getOverlay(refs[0]!.slice("overlay:".length));
      if (target?.source === "AI" && target.active && target.instrumentId === parsed.data.instrumentId &&
          (analysisMode === "LIVE" || target.updatedTs <= cutoffTs) && target.lifecycle?.status === "active") {
        inheritedOverlay = { id: target.overlayId, updatedTs: target.updatedTs };
        const rule = target.lifecycle.invalidation;
        if (rule) condition.invalidation = { ...rule, timeframe: rule.timeframe ?? target.timeframe };
        condition.validUntilTs = target.lifecycle.validUntilTs;
      }
    }
    const briefing: MarketBriefing = MarketBriefingSchema.parse({
      ...condition,
      inheritedOverlay,
      briefingId,
      instrumentId: parsed.data.instrumentId,
      ...(parsed.data.timeframe !== undefined ? { timeframe: parsed.data.timeframe } : {}),
      source: resolvedSource,
      title: parsed.data.title,
      summary: parsed.data.summary,
      keyFindings: parsed.data.keyFindings,
      ...(parsed.data.rationale !== undefined ? { rationale: parsed.data.rationale } : {}),
      evidenceRefs: parsed.data.evidenceRefs ?? [`snapshot:${snapshot.snapshotId}`],
      snapshotId: snapshot.snapshotId,
      ...(parsed.data.wakeupId !== undefined ? { wakeupId: parsed.data.wakeupId } : {}),
      analysisMode,
      cutoffTs,
      createdBy: ctx.actorId,
      createdTs: existing?.createdTs ?? nowTs,
      updatedTs: nowTs,
      contentUpdatedTs: nowTs,
      active: true,
    });

    let saved: MarketBriefing;
    try {
      saved = await this.core.upsertBriefing(briefing);
    } catch (error) {
      if (error instanceof CrossInstrumentBriefingError) {
        this.denyGate(
          ctx,
          "overlay.write",
          `briefing:${briefingId}`,
          "CONFLICT",
          409,
          error.message,
          snapshot.snapshotId,
        );
      }
      this.recordUnexpectedFailureAudit(ctx, "overlay.write", `briefing:${briefingId}`, error, snapshot.snapshotId);
      throw error;
    }

    const mirrored = this.appendInternalConclusion(ctx, {
      analysisId: saved.wakeupId ?? saved.briefingId,
      source: saved.source,
      ...(parsed.data.model ? { model: parsed.data.model } : {}),
      scopeKind: "single_instrument",
      verdict: parsed.data.verdict ?? "review",
      analysisMode,
      cutoffTs,
      instrumentIds: [saved.instrumentId],
      timeframes: saved.timeframe ? [saved.timeframe] : [],
      title: saved.title,
      summary: saved.summary,
      keyFindings: saved.keyFindings,
      ...(saved.rationale ? { rationale: saved.rationale } : {}),
      evidenceRefs: saved.evidenceRefs,
      snapshotIds: [saved.snapshotId],
      ...(saved.wakeupId ? { wakeupId: saved.wakeupId } : {}),
      briefingId: saved.briefingId,
      ...(linkedWakeup?.triggerId ? { triggerId: linkedWakeup.triggerId } : {}),
      ...(parsed.data.decisionTrace !== undefined
        ? { decisionTrace: parsed.data.decisionTrace }
        : {}),
      createdTs: nowTs,
    });

    this.recordAudit(
      ctx,
      "overlay.write",
      `briefing:${saved.briefingId}`,
      "ALLOW",
      `Published ${saved.source} market briefing ${saved.briefingId}`,
      snapshot.snapshotId,
    );
    return {
      ...saved,
      conclusionId: mirrored.conclusion.conclusionId,
    };
  }

  async deactivateBriefing(
    ctx: GatewayCallerContext,
    briefingId: string,
  ): Promise<MarketBriefing> {
    const normalizedId = typeof briefingId === "string" ? briefingId.trim() : "";
    const resource = `briefing:${normalizedId || "unknown"}`;
    this.authorizeOrThrow(ctx, "overlay.write", resource, null, true);
    if (!normalizedId) {
      this.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, "briefingId is required");
    }
    try {
      const existing = this.core.getBriefing(normalizedId);
      if (!existing) {
        throw new BriefingNotFoundError(normalizedId);
      }
      if (ctx.principal === "EXTERNAL_AGENT" && existing.source !== "AI") {
        throw new CrossSourceMutationError(normalizedId, existing.source, "AI");
      }
      const deactivated = await this.core.deactivateBriefing(
        normalizedId,
        ctx.principal === "EXTERNAL_AGENT" ? ["AI"] : undefined,
      );
      this.recordAudit(
        ctx,
        "overlay.write",
        `briefing:${deactivated.briefingId}`,
        "ALLOW",
        `Deactivated ${deactivated.source} briefing ${deactivated.briefingId}`,
        deactivated.snapshotId,
      );
      return deactivated;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (error instanceof BriefingNotFoundError) {
        this.denyGate(ctx, "overlay.write", resource, "NOT_FOUND", 404, msg);
      }
      if (error instanceof CrossSourceMutationError) {
        this.denyGate(ctx, "overlay.write", resource, "CROSS_SOURCE_MUTATION_DENIED", 403, msg);
      }
      this.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, msg);
    }
  }

  private assertLineageSourceIsolation(
    ctx: GatewayCallerContext,
    overlay: ChartOverlay,
    snapRef: string | null,
  ): void {
    if (overlay.lineage.length === 0) {
      return;
    }
    const existing = this.core.getOverlay?.(overlay.overlayId);
    if (
      existing &&
      existing.source === overlay.source &&
      areLineageChainsEqual(overlay.lineage, existing.lineage)
    ) {
      // Preserve read-only cross-source provenance created by editOverlayAsHuman on same-source updates.
      return;
    }
    const visited = new Set<string>();
    const queue = overlay.lineage.map((entry) => entry.parentOverlayId);
    while (queue.length > 0) {
      const parentId = queue.shift()!;
      if (!parentId || visited.has(parentId)) continue;
      visited.add(parentId);
      const parent = this.core.getOverlay(parentId);
      if (!parent) continue;
      if (parent.source !== overlay.source) {
        this.denyGate(
          ctx,
          "overlay.write",
          `overlay:${overlay.overlayId}`,
          "SOURCE_ISOLATION_VIOLATION",
          403,
          `Cross-source lineage denied: ${overlay.source} overlay '${overlay.overlayId}' cannot reference ${parent.source} parent overlay '${parent.overlayId}'`,
          snapRef,
        );
      }
      for (const ancestor of parent.lineage) {
        if (!visited.has(ancestor.parentOverlayId)) {
          queue.push(ancestor.parentOverlayId);
        }
      }
    }
  }

  private async findImpactedOverlayAlerts(
    overlays: readonly ChartOverlay[],
  ): Promise<ImpactedOverlayAlert[]> {
    const aiOverlays = overlays.filter((ov) => ov.source === "AI");
    if (aiOverlays.length === 0) {
      return [];
    }
    const aiOverlayIds = new Set(aiOverlays.map((ov) => ov.overlayId));
    const instrumentIds = new Set(aiOverlays.map((ov) => ov.instrumentId));
    const seenAlertIds = new Set<string>();
    const impacted: ImpactedOverlayAlert[] = [];
    for (const instId of instrumentIds) {
      const rules = await this.core.listAlertRules(instId, { statuses: ["active"] });
      for (const rule of rules) {
        if (
          rule.condition.kind === "overlay_touch" &&
          aiOverlayIds.has(rule.condition.overlayId) &&
          !seenAlertIds.has(rule.alertId)
        ) {
          seenAlertIds.add(rule.alertId);
          impacted.push({
            alertId: rule.alertId,
            name: rule.name,
            source: resolveAlertSource(rule),
            instrumentId: rule.instrumentId,
            timeframe: rule.timeframe,
          });
        }
      }
    }
    return impacted;
  }

  async clearAiOutputs(
    ctx: GatewayCallerContext,
    input?: { readonly instrumentId?: string },
  ): Promise<{
    readonly overlays: readonly ChartOverlay[];
    readonly briefings: readonly MarketBriefing[];
    readonly impactedAlertRules?: readonly ImpactedOverlayAlert[];
  }> {
    const instrumentId =
      input && typeof input.instrumentId === "string" && input.instrumentId.trim().length > 0
        ? input.instrumentId.trim()
        : undefined;
    const resource = `ai:cleanup:${instrumentId ?? "*"}`;
    this.authorizeOrThrow(ctx, "overlay.write", resource, null, true);
    if (ctx.principal !== "HUMAN") {
      this.denyGate(
        ctx,
        "overlay.write",
        resource,
        "FORBIDDEN",
        403,
        `Only HUMAN may trigger one-click AI cleanup`,
      );
    }
    const res = await this.core.deactivateAiOutputs(instrumentId);
    const impactedAlertRules = await this.findImpactedOverlayAlerts(res.overlays);
    const impactSuffix =
      impactedAlertRules.length > 0
        ? ` (impactedAlerts=${impactedAlertRules.map((a) => a.alertId).join(",")})`
        : "";
    this.recordAudit(
      ctx,
      "overlay.write",
      resource,
      "ALLOW",
      `Cleared ${res.overlays.length} AI overlay(s) and ${res.briefings.length} AI briefing(s)${impactSuffix}`,
    );
    return impactedAlertRules.length > 0 ? { ...res, impactedAlertRules } : res;
  }

  private getAlertWatchlistHost(): AlertWatchlistHost {
    return {
      dataFoundation: this.dataFoundation,
      core: this.core,
      now: this.now,
      authorizeOrThrow: (ctx, action, resource, snapshotId, skipAuditOnAllow) =>
        this.authorizeOrThrow(ctx, action, resource, snapshotId, skipAuditOnAllow),
      denyGate: (ctx, action, resource, code, statusCode, message, snapshotId) =>
        this.denyGate(ctx, action, resource, code, statusCode, message, snapshotId),
      recordAudit: (ctx, action, resource, decision, reason, snapshotId) => {
        this.recordAudit(ctx, action, resource, decision, reason, snapshotId);
      },
    };
  }

  async listAlertRules(
    ctx: GatewayCallerContext,
    instrumentId?: string,
    filter?: AlertRuleListFilter,
  ): Promise<readonly AlertRule[]> {
    return listAlertRulesForGateway(this.getAlertWatchlistHost(), ctx, instrumentId, filter);
  }

  async upsertAlertRule(
    ctx: GatewayCallerContext,
    rule: AlertRule | UpsertAlertRuleInput,
  ): Promise<AlertRule> {
    return upsertAlertRuleForGateway(this.getAlertWatchlistHost(), ctx, rule);
  }

  async patchAlertRule(
    ctx: GatewayCallerContext,
    alertId: string,
    patch: PatchAlertRuleInput,
  ): Promise<AlertRule> {
    return patchAlertRuleForGateway(this.getAlertWatchlistHost(), ctx, alertId, patch);
  }

  async pauseAlertRule(ctx: GatewayCallerContext, alertId: string): Promise<AlertRule> {
    return setAlertRuleStatusForGateway(this.getAlertWatchlistHost(), ctx, alertId, "paused");
  }

  async resumeAlertRule(ctx: GatewayCallerContext, alertId: string): Promise<AlertRule> {
    return setAlertRuleStatusForGateway(this.getAlertWatchlistHost(), ctx, alertId, "active");
  }

  async deactivateAlertRule(ctx: GatewayCallerContext, alertId: string): Promise<AlertRule> {
    return setAlertRuleStatusForGateway(this.getAlertWatchlistHost(), ctx, alertId, "deactivated");
  }

  async disableAlertRule(ctx: GatewayCallerContext, alertId: string): Promise<AlertRule> {
    return this.deactivateAlertRule(ctx, alertId);
  }

  async listWatchlistAlertRules(
    ctx: GatewayCallerContext,
    filter?: WatchlistAlertRuleListFilter,
  ): Promise<readonly WatchlistAlertRule[]> {
    return listWatchlistAlertRulesForGateway(this.getAlertWatchlistHost(), ctx, filter);
  }

  async listWatchlistAlertBatches(
    ctx: GatewayCallerContext,
    limit = 100,
    watchlistAlertId?: string,
  ): Promise<readonly WatchlistAlertBatchEvent[]> {
    return listWatchlistAlertBatchesForGateway(
      this.getAlertWatchlistHost(),
      ctx,
      limit,
      watchlistAlertId,
    );
  }

  async upsertWatchlistAlertRule(
    ctx: GatewayCallerContext,
    rule: WatchlistAlertRule | UpsertWatchlistAlertRuleInput,
  ): Promise<WatchlistAlertRule> {
    return upsertWatchlistAlertRuleForGateway(this.getAlertWatchlistHost(), ctx, rule);
  }

  async patchWatchlistAlertRule(
    ctx: GatewayCallerContext,
    watchlistAlertId: string,
    patch: PatchWatchlistAlertRuleInput,
  ): Promise<WatchlistAlertRule> {
    return patchWatchlistAlertRuleForGateway(
      this.getAlertWatchlistHost(),
      ctx,
      watchlistAlertId,
      patch,
    );
  }

  async pauseWatchlistAlertRule(
    ctx: GatewayCallerContext,
    watchlistAlertId: string,
  ): Promise<WatchlistAlertRule> {
    return setWatchlistAlertRuleStatusForGateway(
      this.getAlertWatchlistHost(),
      ctx,
      watchlistAlertId,
      "paused",
    );
  }

  async resumeWatchlistAlertRule(
    ctx: GatewayCallerContext,
    watchlistAlertId: string,
  ): Promise<WatchlistAlertRule> {
    return setWatchlistAlertRuleStatusForGateway(
      this.getAlertWatchlistHost(),
      ctx,
      watchlistAlertId,
      "active",
    );
  }

  async deactivateWatchlistAlertRule(
    ctx: GatewayCallerContext,
    watchlistAlertId: string,
  ): Promise<WatchlistAlertRule> {
    return setWatchlistAlertRuleStatusForGateway(
      this.getAlertWatchlistHost(),
      ctx,
      watchlistAlertId,
      "deactivated",
    );
  }

  async listWatchlists(
    ctx: GatewayCallerContext,
    filter?: WatchlistListFilter,
  ): Promise<readonly ObservationWatchlist[]> {
    return listWatchlistsForGateway(this.getAlertWatchlistHost(), ctx, filter);
  }

  async getMarketScanner(
    ctx: GatewayCallerContext,
  ): Promise<{ readonly config: ScannerConfig; readonly pool: DynamicCandidatePool }> {
    this.authorizeOrThrow(ctx, "core.read", "scanner:pool");
    return {
      config: this.core.getScannerConfig(),
      pool: this.core.getDynamicCandidatePool(),
    };
  }

  async updateScannerConfig(
    ctx: GatewayCallerContext,
    input: UpdateScannerConfigInput,
  ): Promise<{ readonly config: ScannerConfig; readonly pool: DynamicCandidatePool }> {
    this.authorizeOrThrow(ctx, "watchlist.write", "scanner:config", null, true);
    const parsed = UpdateScannerConfigInputSchema.safeParse(input);
    if (!parsed.success) {
      this.denyGate(ctx, "watchlist.write", "scanner:config", "BAD_REQUEST", 400, parsed.error.message);
    }
    const actor = ctx.reportedActor ?? ctx.actorId;
    const result = this.core.updateScannerConfig(parsed.data, actor);
    this.recordAudit(
      ctx,
      "watchlist.write",
      "scanner:config",
      "ALLOW",
      `Updated scanner config (enabled=${result.config.enabled}, venues=${result.config.venues.join(",")}, maxPool=${result.config.maxPoolSize})`,
    );
    return result;
  }

  async refreshMarketScanner(ctx: GatewayCallerContext): Promise<DynamicCandidatePool> {
    this.authorizeOrThrow(ctx, "watchlist.write", "scanner:refresh", null, true);
    const pool = this.core.refreshMarketScannerNow();
    this.recordAudit(
      ctx,
      "watchlist.write",
      "scanner:refresh",
      "ALLOW",
      `Refreshed market scanner pool (${pool.entries.length} entries)`,
    );
    return pool;
  }

  async getMarketTickers(
    ctx: GatewayCallerContext,
    filter?: { readonly venue?: string; readonly limit?: number },
  ): Promise<readonly MarketTickerSnapshot[]> {
    this.authorizeOrThrow(ctx, "core.read", "scanner:tickers");
    const venue = filter?.venue?.trim().toLowerCase() || undefined;
    const list = this.core.getMarketTickers(venue);
    if (filter?.limit !== undefined && Number.isFinite(filter.limit) && filter.limit > 0) {
      return list.slice(0, Math.floor(filter.limit));
    }
    return list;
  }

  async getWatchlist(
    ctx: GatewayCallerContext,
    watchlistId: string,
  ): Promise<ObservationWatchlist> {
    return getWatchlistForGateway(this.getAlertWatchlistHost(), ctx, watchlistId);
  }

  async upsertWatchlist(
    ctx: GatewayCallerContext,
    input: UpsertWatchlistInput,
  ): Promise<ObservationWatchlist> {
    return upsertWatchlistForGateway(this.getAlertWatchlistHost(), ctx, input);
  }

  async patchWatchlist(
    ctx: GatewayCallerContext,
    watchlistId: string,
    patch: PatchWatchlistInput,
  ): Promise<ObservationWatchlist> {
    return patchWatchlistForGateway(this.getAlertWatchlistHost(), ctx, watchlistId, patch);
  }

  async deactivateWatchlist(
    ctx: GatewayCallerContext,
    watchlistId: string,
  ): Promise<ObservationWatchlist> {
    return deactivateWatchlistForGateway(this.getAlertWatchlistHost(), ctx, watchlistId);
  }

  async listAlertTriggers(
    ctx: GatewayCallerContext,
    limit = 100,
  ): Promise<readonly AlertTriggerEvent[]> {
    this.authorizeOrThrow(ctx, "core.read", "alert_triggers:list");
    return this.core.listAlertTriggers(limit);
  }

  async triggerWakeup(
    ctx: GatewayCallerContext,
    input: TriggerWakeupInput,
  ): Promise<TriggerWakeupResult> {
    const raw = (input && typeof input === "object" ? input : {}) as Partial<TriggerWakeupInput>;
    const resource = `wakeup:trigger:${String(raw.instrumentId ?? "unknown")}:${String(raw.timeframe ?? "unknown")}`;
    this.authorizeOrThrow(ctx, "overlay.write", resource, null, true);
    if (ctx.principal !== "HUMAN") {
      this.denyGate(
        ctx,
        "overlay.write",
        resource,
        "FORBIDDEN",
        403,
        `Principal ${ctx.principal} is not permitted to trigger manual chart wakeups`,
      );
    }

    const parsed = TriggerWakeupInputSchema.safeParse(input);
    if (!parsed.success) {
      this.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, parsed.error.message);
    }

    const instrument = this.dataFoundation.instruments.get(parsed.data.instrumentId);
    if (!instrument) {
      this.denyGate(
        ctx,
        "overlay.write",
        resource,
        "NOT_FOUND",
        404,
        `Instrument not found: ${parsed.data.instrumentId}`,
      );
    }

    const anchorEndTs = parsed.data.anchor.endTs;
    const focus = parsed.data.anchor.focus;
    if (focus && (focus.anchorTs < parsed.data.anchor.startTs || focus.anchorTs > anchorEndTs)) {
      this.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, "Focus lies outside its wakeup anchor");
    }
    const requestedCutoffTs = parsed.data.cutoffTs;
    const resolvedCutoffTs =
      parsed.data.analysisMode === "BACKTEST"
        ? anchorEndTs
        : requestedCutoffTs !== undefined
          ? Math.max(requestedCutoffTs, anchorEndTs)
          : Math.max(this.now(), anchorEndTs);

    let snapshot: EvidenceSnapshot | null = null;
    if (parsed.data.snapshotId) {
      snapshot = await this.dataFoundation.getEvidenceSnapshot(parsed.data.snapshotId);
      if (!snapshot) {
        this.denyGate(
          ctx,
          "overlay.write",
          resource,
          "SNAPSHOT_NOT_FOUND",
          404,
          `EvidenceSnapshot not found: ${parsed.data.snapshotId}`,
        );
      }
      if (snapshot.instrumentId !== parsed.data.instrumentId) {
        this.denyGate(
          ctx,
          "overlay.write",
          resource,
          "BAD_REQUEST",
          400,
          `Snapshot ${snapshot.snapshotId} belongs to ${snapshot.instrumentId}, not ${parsed.data.instrumentId}`,
        );
      }
      if (parsed.data.analysisMode === "BACKTEST" && snapshot.cutoffTs > anchorEndTs) {
        this.denyGate(
          ctx,
          "overlay.write",
          resource,
          "BAD_REQUEST",
          400,
          `BACKTEST wakeup requires snapshot cutoffTs (${snapshot.cutoffTs}) <= anchor endTs (${anchorEndTs})`,
        );
      }
    } else {
      const freezeOpts: FreezeEvidenceSnapshotOptions = {
        ...(parsed.data.pluginContext !== undefined
          ? { pluginContext: parsed.data.pluginContext }
          : {}),
        ...(parsed.data.pluginInstances !== undefined
          ? { pluginInstances: parsed.data.pluginInstances }
          : {}),
        ...(parsed.data.instanceParams !== undefined
          ? { instanceParams: parsed.data.instanceParams }
          : {}),
      };
      const hasFreezeOpts =
        freezeOpts.pluginContext !== undefined ||
        freezeOpts.pluginInstances !== undefined ||
        freezeOpts.instanceParams !== undefined;
      snapshot = await this.freezeSnapshotViaCore(
        {
          instrumentId: parsed.data.instrumentId,
          timeframe: parsed.data.timeframe,
          cutoffTs: resolvedCutoffTs,
          limitBars: 200,
          includeDerivatives: true,
          strictCutoff: true,
        },
        "MANUAL_VIEW",
        hasFreezeOpts ? freezeOpts : undefined,
      );
    }

    const { wakeup, webhookQueued } = this.wakeupHub.createWakeup({
      source: "HUMAN",
      instrumentId: parsed.data.instrumentId,
      timeframe: parsed.data.timeframe,
      snapshotId: snapshot.snapshotId,
      cutoffTs: snapshot.cutoffTs,
      analysisMode: parsed.data.analysisMode,
      anchor: parsed.data.anchor,
      ...(parsed.data.note !== undefined ? { note: parsed.data.note } : {}),
    });

    this.recordAudit(
      ctx,
      "overlay.write",
      `wakeup:${wakeup.wakeupId}:trigger`,
      "ALLOW",
      `Triggered ${wakeup.analysisMode} chart wakeup ${wakeup.wakeupId} (${wakeup.anchor.kind})`,
      snapshot.snapshotId,
    );

    return {
      wakeup,
      snapshotId: snapshot.snapshotId,
      webhookQueued,
    };
  }

  async getActiveWakeupFocus(
    ctx: GatewayCallerContext,
    options?: { readonly markRead?: boolean },
  ): Promise<WakeupFocusState> {
    this.authorizeOrThrow(ctx, "core.read", "wakeup:focus", null, true);
    const focus = this.wakeupHub.getActiveFocus();
    if (
      ctx.principal === "EXTERNAL_AGENT" &&
      options?.markRead !== false &&
      focus.activeWakeup &&
      focus.activeWakeup.status === "WAITING_AGENT"
    ) {
      const actor = ctx.reportedActor ?? ctx.actorId;
      const updated = this.wakeupHub.updateWakeupStatus(
        focus.activeWakeup.wakeupId,
        "READ_BY_AGENT",
        actor,
      );
      this.recordAudit(
        ctx,
        "core.read",
        `wakeup:${updated.wakeup.wakeupId}:focus`,
        "ALLOW",
        `Read active wakeup focus ${updated.wakeup.wakeupId} (marked READ_BY_AGENT)`,
        updated.wakeup.snapshotId,
      );
      return this.wakeupHub.getActiveFocus();
    }
    if (ctx.principal === "EXTERNAL_AGENT") {
      this.recordAudit(
        ctx,
        "core.read",
        "wakeup:focus",
        "ALLOW",
        focus.activeWakeup
          ? `Read active wakeup focus ${focus.activeWakeup.wakeupId} (${focus.activeWakeup.status})`
          : "Read active wakeup focus (IDLE)",
        focus.activeWakeup?.snapshotId ?? null,
      );
    }
    return focus;
  }

  async clearActiveWakeupFocus(ctx: GatewayCallerContext): Promise<WakeupFocusState> {
    const resource = "wakeup:focus:clear";
    this.authorizeOrThrow(ctx, "overlay.write", resource, null, true);
    if (ctx.principal !== "HUMAN") {
      this.denyGate(
        ctx,
        "overlay.write",
        resource,
        "FORBIDDEN",
        403,
        `Principal ${ctx.principal} is not permitted to clear active wakeup focus`,
      );
    }
    const cleared = this.wakeupHub.clearActiveFocus();
    this.recordAudit(ctx, "overlay.write", resource, "ALLOW", "Cleared active wakeup focus");
    return cleared;
  }

  async listWakeupEvents(
    ctx: GatewayCallerContext,
    filter?: WakeupListFilter,
  ): Promise<readonly WakeupEvent[]> {
    this.authorizeOrThrow(ctx, "core.read", "wakeups:list", null, ctx.principal === "HUMAN");
    if (filter?.status !== undefined) {
      const parsedStatus = WakeupStatusSchema.safeParse(filter.status);
      if (!parsedStatus.success) {
        this.denyGate(
          ctx,
          "core.read",
          "wakeups:list",
          "BAD_REQUEST",
          400,
          parsedStatus.error.message,
        );
      }
    }
    if (filter?.source !== undefined) {
      const parsedSource = WakeupSourceSchema.safeParse(filter.source);
      if (!parsedSource.success) {
        this.denyGate(
          ctx,
          "core.read",
          "wakeups:list",
          "BAD_REQUEST",
          400,
          parsedSource.error.message,
        );
      }
    }
    if (
      filter?.limit !== undefined &&
      (!Number.isInteger(filter.limit) || filter.limit <= 0)
    ) {
      this.denyGate(
        ctx,
        "core.read",
        "wakeups:list",
        "BAD_REQUEST",
        400,
        "Wakeup list limit must be a positive integer",
      );
    }
    return this.wakeupHub.listWakeups(filter);
  }

  async getWakeupEvent(ctx: GatewayCallerContext, wakeupId: string): Promise<WakeupEvent> {
    const resource = `wakeup:${wakeupId}`;
    this.authorizeOrThrow(ctx, "core.read", resource, null, ctx.principal === "HUMAN");
    const found = this.wakeupHub.getWakeup(wakeupId);
    if (!found) {
      this.denyGate(
        ctx,
        "core.read",
        resource,
        "NOT_FOUND",
        404,
        `WakeupEvent not found: ${wakeupId}`,
      );
    }
    return found;
  }

  async updateWakeupStatus(
    ctx: GatewayCallerContext,
    wakeupId: string,
    input: UpdateWakeupStatusInput,
  ): Promise<WakeupEvent> {
    const resource = `wakeup:${wakeupId}:status`;
    this.authorizeOrThrow(ctx, "overlay.write", resource, null, true);
    if (ctx.principal !== "EXTERNAL_AGENT" && ctx.principal !== "HUMAN") {
      this.denyGate(
        ctx,
        "overlay.write",
        resource,
        "FORBIDDEN",
        403,
        `Principal ${ctx.principal} cannot update wakeup status`,
      );
    }
    const parsed = UpdateWakeupStatusInputSchema.safeParse(input);
    if (!parsed.success) {
      this.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, parsed.error.message);
    }
    try {
      const existing = this.wakeupHub.getWakeup(wakeupId);
      if (!existing) {
        this.denyGate(
          ctx,
          "overlay.write",
          resource,
          "NOT_FOUND",
          404,
          `WakeupEvent not found: ${wakeupId}`,
        );
      }

      const actor = ctx.reportedActor ?? ctx.actorId;
      let effectiveConclusionId = parsed.data.conclusionId;
      const trimmedSummary = parsed.data.resultSummary?.trim();

      if (parsed.data.status === "COMPLETED") {
        const alreadyCompletedWithConclusion =
          existing.status === "COMPLETED" &&
          existing.closedWithoutConclusion !== true &&
          Boolean(existing.conclusionId || existing.resultSummary);

        if (
          alreadyCompletedWithConclusion &&
          !parsed.data.conclusionId &&
          (!trimmedSummary ||
            hasExactWakeupSummarySegment(existing.resultSummary, trimmedSummary))
        ) {
          this.recordAudit(
            ctx,
            "overlay.write",
            resource,
            "ALLOW",
            `Idempotent duplicate COMPLETED ignored for wakeup ${existing.wakeupId} by ${actor}`,
            existing.snapshotId,
          );
          return existing;
        }

        let linkedConclusion: AnalysisConclusion | null = null;
        if (effectiveConclusionId) {
          linkedConclusion = this.store.getAnalysisConclusion(effectiveConclusionId);
          if (!linkedConclusion) {
            this.denyGate(
              ctx,
              "overlay.write",
              resource,
              "NOT_FOUND",
              404,
              `AnalysisConclusion not found: ${effectiveConclusionId}`,
              existing.snapshotId,
            );
          }
        } else if (!alreadyCompletedWithConclusion) {
          const priorConclusions = this.store.listAnalysisConclusions({
            wakeupId: existing.wakeupId,
            limit: 1,
          });
          if (priorConclusions.items.length > 0) {
            linkedConclusion = priorConclusions.items[0]!;
            effectiveConclusionId = linkedConclusion.conclusionId;
          }
        }

        if (
          !trimmedSummary &&
          !linkedConclusion &&
          parsed.data.closeWithoutConclusion !== true &&
          !existing.resultSummary &&
          !existing.conclusionId
        ) {
          this.denyGate(
            ctx,
            "overlay.write",
            resource,
            "BAD_REQUEST",
            400,
            "Completing a WakeupEvent requires resultSummary, a valid conclusionId, or closeWithoutConclusion=true",
            existing.snapshotId,
          );
        }

        if (trimmedSummary && !linkedConclusion) {
          const alreadyHasSummary =
            existing.status === "COMPLETED" &&
            hasExactWakeupSummarySegment(existing.resultSummary, trimmedSummary);
          if (!alreadyHasSummary) {
            const summaryDigest = createHash("sha256")
              .update(normalizeWakeupSummary(trimmedSummary))
              .digest("hex")
              .slice(0, 16);
            const appended = this.appendInternalConclusion(ctx, {
              analysisId: existing.wakeupId,
              idempotencyKey: `wakeup:${existing.wakeupId}:summary:${summaryDigest}`,
              source: ctx.principal === "EXTERNAL_AGENT" ? "AI" : "HUMAN",
              scopeKind: "single_instrument",
              verdict: "review",
              analysisMode: existing.analysisMode,
              cutoffTs: existing.cutoffTs,
              instrumentIds: [existing.instrumentId],
              timeframes: [existing.timeframe],
              title: `Wakeup conclusion: ${existing.anchor.label}`,
              summary: trimmedSummary,
              evidenceRefs: [`snapshot:${existing.snapshotId}`, `wakeup:${existing.wakeupId}`],
              snapshotIds: [existing.snapshotId],
              wakeupId: existing.wakeupId,
              ...(existing.triggerId ? { triggerId: existing.triggerId } : {}),
            });
            if (!alreadyCompletedWithConclusion || !existing.conclusionId) {
              effectiveConclusionId = appended.conclusion.conclusionId;
            }
          }
        }
      }

      const { wakeup } = this.wakeupHub.updateWakeupStatus(
        wakeupId,
        parsed.data.status,
        actor,
        parsed.data.resultSummary,
        {
          ...(effectiveConclusionId ? { conclusionId: effectiveConclusionId } : {}),
          ...(parsed.data.closeWithoutConclusion !== undefined
            ? { closeWithoutConclusion: parsed.data.closeWithoutConclusion }
            : {}),
        },
      );
      this.recordAudit(
        ctx,
        "overlay.write",
        resource,
        "ALLOW",
        `Updated wakeup ${wakeup.wakeupId} status to ${wakeup.status}`,
        wakeup.snapshotId,
      );
      return wakeup;
    } catch (error) {
      if (error instanceof WakeupNotFoundError) {
        this.denyGate(ctx, "overlay.write", resource, "NOT_FOUND", 404, error.message);
      }
      if (error instanceof WakeupTransitionConflictError) {
        this.denyGate(ctx, "overlay.write", resource, "CONFLICT", 409, error.message);
      }
      this.recordUnexpectedFailureAudit(ctx, "overlay.write", resource, error);
      throw error;
    }
  }

  async getWebhookState(ctx: GatewayCallerContext, limit = 20): Promise<WebhookState> {
    const resource = "wakeup:webhook:config";
    this.authorizeOrThrow(ctx, "core.read", resource, null, true);
    if (ctx.principal !== "HUMAN") {
      this.denyGate(
        ctx,
        "core.read",
        resource,
        "FORBIDDEN",
        403,
        `Principal ${ctx.principal} is not permitted to inspect webhook configuration`,
      );
    }
    return this.wakeupHub.getWebhookState(limit);
  }

  async setWebhookConfig(
    ctx: GatewayCallerContext,
    input: SetWebhookConfigInput,
  ): Promise<WebhookState> {
    const resource = "wakeup:webhook:config";
    this.authorizeOrThrow(ctx, "catalog.write", resource, null, true);
    if (ctx.principal !== "HUMAN") {
      this.denyGate(
        ctx,
        "catalog.write",
        resource,
        "FORBIDDEN",
        403,
        `Principal ${ctx.principal} is not permitted to configure wakeup webhook`,
      );
    }
    const parsed = SetWebhookConfigInputSchema.safeParse(input);
    if (!parsed.success) {
      this.denyGate(ctx, "catalog.write", resource, "BAD_REQUEST", 400, parsed.error.message);
    }
    try {
      const state = this.wakeupHub.setWebhookConfig(parsed.data);
      this.recordAudit(
        ctx,
        "catalog.write",
        resource,
        "ALLOW",
        `Updated wakeup webhook config (enabled=${state.config.enabled})`,
      );
      return state;
    } catch (error) {
      if (error instanceof WebhookValidationError) {
        this.denyGate(ctx, "catalog.write", resource, "BAD_REQUEST", 400, error.message);
      }
      this.recordUnexpectedFailureAudit(ctx, "catalog.write", resource, error);
      throw error;
    }
  }

  async getNotificationRoutingState(
    ctx: GatewayCallerContext,
    deliveryLimit = 20,
  ): Promise<NotificationRoutingState> {
    const resource = "notification:config";
    this.authorizeOrThrow(ctx, "core.read", resource, null, true);
    if (ctx.principal !== "HUMAN") {
      this.denyGate(
        ctx,
        "core.read",
        resource,
        "FORBIDDEN",
        403,
        `Principal ${ctx.principal} is not permitted to inspect notification routing configuration`,
      );
    }
    return this.notificationHub.getState(deliveryLimit);
  }

  async updateDesktopNotificationConfig(
    ctx: GatewayCallerContext,
    input: UpdateDesktopNotificationConfigInput,
  ): Promise<NotificationRoutingState> {
    const resource = "notification:desktop";
    this.authorizeOrThrow(ctx, "catalog.write", resource, null, true);
    if (ctx.principal !== "HUMAN") {
      this.denyGate(
        ctx,
        "catalog.write",
        resource,
        "FORBIDDEN",
        403,
        `Principal ${ctx.principal} is not permitted to configure desktop notifications`,
      );
    }
    try {
      const state = this.notificationHub.updateDesktopConfig(input);
      this.recordAudit(
        ctx,
        "catalog.write",
        resource,
        "ALLOW",
        `Updated desktop notification routing config (enabled=${state.desktop.enabled})`,
      );
      return state;
    } catch (error) {
      if (error instanceof NotificationValidationError) {
        this.denyGate(ctx, "catalog.write", resource, "BAD_REQUEST", 400, error.message);
      }
      this.recordUnexpectedFailureAudit(ctx, "catalog.write", resource, error);
      throw error;
    }
  }

  async createNotificationReceiver(
    ctx: GatewayCallerContext,
    input: UpsertNotificationReceiverInput,
  ): Promise<NotificationRoutingState> {
    const resource = "notification:receivers";
    this.authorizeOrThrow(ctx, "catalog.write", resource, null, true);
    if (ctx.principal !== "HUMAN") {
      this.denyGate(
        ctx,
        "catalog.write",
        resource,
        "FORBIDDEN",
        403,
        `Principal ${ctx.principal} is not permitted to create notification receivers`,
      );
    }
    try {
      const state = this.notificationHub.createReceiver(input);
      this.recordAudit(
        ctx,
        "catalog.write",
        resource,
        "ALLOW",
        `Created notification receiver "${input.name}"`,
      );
      return state;
    } catch (error) {
      if (error instanceof NotificationValidationError) {
        this.denyGate(ctx, "catalog.write", resource, "BAD_REQUEST", 400, error.message);
      }
      this.recordUnexpectedFailureAudit(ctx, "catalog.write", resource, error);
      throw error;
    }
  }

  async updateNotificationReceiver(
    ctx: GatewayCallerContext,
    receiverId: string,
    input: UpsertNotificationReceiverInput,
  ): Promise<NotificationRoutingState> {
    const resource = `notification:receivers:${receiverId}`;
    this.authorizeOrThrow(ctx, "catalog.write", resource, null, true);
    if (ctx.principal !== "HUMAN") {
      this.denyGate(
        ctx,
        "catalog.write",
        resource,
        "FORBIDDEN",
        403,
        `Principal ${ctx.principal} is not permitted to update notification receivers`,
      );
    }
    try {
      const state = this.notificationHub.updateReceiver(receiverId, input);
      this.recordAudit(
        ctx,
        "catalog.write",
        resource,
        "ALLOW",
        `Updated notification receiver ${receiverId}`,
      );
      return state;
    } catch (error) {
      if (error instanceof NotificationValidationError) {
        this.denyGate(ctx, "catalog.write", resource, "BAD_REQUEST", 400, error.message);
      }
      if (error instanceof NotificationReceiverNotFoundError) {
        this.denyGate(ctx, "catalog.write", resource, "NOT_FOUND", 404, error.message);
      }
      this.recordUnexpectedFailureAudit(ctx, "catalog.write", resource, error);
      throw error;
    }
  }

  async deleteNotificationReceiver(
    ctx: GatewayCallerContext,
    receiverId: string,
  ): Promise<NotificationRoutingState> {
    const resource = `notification:receivers:${receiverId}`;
    this.authorizeOrThrow(ctx, "catalog.write", resource, null, true);
    if (ctx.principal !== "HUMAN") {
      this.denyGate(
        ctx,
        "catalog.write",
        resource,
        "FORBIDDEN",
        403,
        `Principal ${ctx.principal} is not permitted to delete notification receivers`,
      );
    }
    try {
      const state = this.notificationHub.deleteReceiver(receiverId);
      this.recordAudit(
        ctx,
        "catalog.write",
        resource,
        "ALLOW",
        `Deleted notification receiver ${receiverId}`,
      );
      return state;
    } catch (error) {
      if (error instanceof NotificationReceiverNotFoundError) {
        this.denyGate(ctx, "catalog.write", resource, "NOT_FOUND", 404, error.message);
      }
      this.recordUnexpectedFailureAudit(ctx, "catalog.write", resource, error);
      throw error;
    }
  }

  async testNotificationReceiver(
    ctx: GatewayCallerContext,
    receiverId: string,
    input?: TestNotificationReceiverInput,
  ): Promise<TestNotificationReceiverResult> {
    const resource = `notification:receivers:${receiverId}:test`;
    this.authorizeOrThrow(ctx, "catalog.write", resource, null, true);
    if (ctx.principal !== "HUMAN") {
      this.denyGate(
        ctx,
        "catalog.write",
        resource,
        "FORBIDDEN",
        403,
        `Principal ${ctx.principal} is not permitted to test notification receivers`,
      );
    }
    try {
      const result = await this.notificationHub.testReceiver(receiverId, input);
      this.recordAudit(
        ctx,
        "catalog.write",
        resource,
        result.delivery.status === "DELIVERED" ? "ALLOW" : "DENY",
        `Tested notification receiver ${receiverId} [${result.delivery.domain}]: ${result.delivery.status}`,
      );
      return result;
    } catch (error) {
      if (error instanceof NotificationValidationError) {
        this.denyGate(ctx, "catalog.write", resource, "BAD_REQUEST", 400, error.message);
      }
      if (error instanceof NotificationReceiverNotFoundError) {
        this.denyGate(ctx, "catalog.write", resource, "NOT_FOUND", 404, error.message);
      }
      this.recordUnexpectedFailureAudit(ctx, "catalog.write", resource, error);
      throw error;
    }
  }

  async listDrafts(
    ctx: GatewayCallerContext,
    filter?: DraftListFilter,
  ): Promise<readonly ProposalDraft[]> {
    this.authorizeOrThrow(ctx, "core.read", `drafts:${filter?.instrumentId ?? "*"}`);
    return this.store.listDrafts(filter);
  }

  private async validateOverlayGeometryPrices(
    instrument: Instrument,
    snapshot: EvidenceSnapshot,
    geometry: ChartOverlayGeometry,
  ): Promise<void> {
    const prices = extractGeometryPrices(geometry);
    const zero = assertDecimalStr("0");

    for (const rawPrice of prices) {
      const price = assertDecimalStr(rawPrice);
      if (cmpDec(price, zero) <= 0) {
        throw new GatewayError(
          "INVALID_PRICE",
          400,
          `Overlay price must be positive, got: ${price}`,
        );
      }

      const aligned = roundToTick(price, instrument.priceTick, "nearest");
      if (cmpDec(price, aligned) !== 0) {
        throw new GatewayError(
          "TICK_ALIGNMENT_VIOLATION",
          400,
          `Overlay price ${price} is not aligned to ${instrument.instrumentId} priceTick ${instrument.priceTick}`,
        );
      }
    }

    const view =
      snapshot.view ??
      (await this.dataFoundation.queryPit({
        instrumentId: instrument.instrumentId,
        timeframe: snapshot.timeframe,
        cutoffTs: snapshot.cutoffTs,
        limitBars: 500,
        includeDerivatives: false,
      }));

    if (view.bars.length === 0) {
      throw new GatewayError(
        "EMPTY_SNAPSHOT_PRICE_CONTEXT",
        400,
        `Cannot validate overlay price bounds against empty snapshot ${snapshot.snapshotId} with 0 bars`,
      );
    }

    const minLow = minDec(view.bars[0]!.low, ...view.bars.slice(1).map((b) => b.low));
    const maxHigh = maxDec(view.bars[0]!.high, ...view.bars.slice(1).map((b) => b.high));
    const lowerBound = mulDec(minLow, assertDecimalStr("0.1"));
    const upperBound = mulDec(maxHigh, assertDecimalStr("10"));

    for (const price of prices) {
      if (cmpDec(price, lowerBound) < 0 || cmpDec(price, upperBound) > 0) {
        throw new GatewayError(
          "PRICE_OUT_OF_BOUNDS",
          400,
          `Overlay price ${price} is outside plausible bounds [${lowerBound}, ${upperBound}] for snapshot ${snapshot.snapshotId}`,
        );
      }
    }
  }

  async submitDraft(
    ctx: GatewayCallerContext,
    input: SubmitDraftInput,
  ): Promise<ProposalDraft> {
    const raw = (input && typeof input === "object" ? input : {}) as Partial<SubmitDraftInput>;
    const resource = `draft:submit:${String(raw.instrumentId ?? "unknown")}:${String(raw.kind ?? "unknown")}`;
    const snapId = typeof raw.snapshotId === "string" && raw.snapshotId ? raw.snapshotId : null;
    this.authorizeOrThrow(ctx, "draft.submit", resource, snapId, true);

    if (!input || typeof input !== "object" || Array.isArray(input)) {
      this.denyGate(ctx, "draft.submit", resource, "BAD_REQUEST", 400, "Draft payload must be an object", snapId);
    }

    const parsedKind = ProposalDraftKindSchema.safeParse(input.kind);
    if (!parsedKind.success) {
      this.denyGate(ctx, "draft.submit", resource, "BAD_REQUEST", 400, parsedKind.error.message, snapId);
    }

    if (typeof input.title !== "string" || input.title.trim().length === 0) {
      this.denyGate(ctx, "draft.submit", resource, "BAD_REQUEST", 400, "Draft title must be non-empty", snapId);
    }
    if (typeof input.rationale !== "string" || input.rationale.trim().length === 0) {
      this.denyGate(ctx, "draft.submit", resource, "BAD_REQUEST", 400, "Draft rationale must be non-empty", snapId);
    }

    const cleanedEvidence = Array.isArray(input.evidenceRefs)
      ? input.evidenceRefs
          .filter((ref): ref is string => typeof ref === "string")
          .map((ref) => ref.trim())
          .filter((ref) => ref.length > 0)
      : [];
    if (cleanedEvidence.length < 1) {
      this.denyGate(
        ctx,
        "draft.submit",
        resource,
        "MISSING_EVIDENCE",
        400,
        "ProposalDraft requires at least one non-empty evidenceRef",
        snapId,
      );
    }

    const instrument =
      typeof input.instrumentId === "string"
        ? this.dataFoundation.instruments.get(input.instrumentId)
        : null;
    if (!instrument) {
      this.denyGate(
        ctx,
        "draft.submit",
        resource,
        "UNKNOWN_INSTRUMENT",
        404,
        `Unknown instrumentId: ${String(input.instrumentId)}`,
        snapId,
      );
    }

    if (typeof input.snapshotId !== "string" || input.snapshotId.trim().length === 0) {
      this.denyGate(
        ctx,
        "draft.submit",
        resource,
        "MISSING_SNAPSHOT",
        400,
        "ProposalDraft requires a valid snapshotId",
        null,
      );
    }

    let snapshot: EvidenceSnapshot | null = null;
    try {
      snapshot = await this.dataFoundation.getEvidenceSnapshot(input.snapshotId);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.denyGate(
        ctx,
        "draft.submit",
        resource,
        "SNAPSHOT_INVALID",
        400,
        `Failed to load EvidenceSnapshot ${input.snapshotId}: ${msg}`,
        input.snapshotId,
      );
    }
    if (!snapshot) {
      this.denyGate(
        ctx,
        "draft.submit",
        resource,
        "SNAPSHOT_NOT_FOUND",
        400,
        `Referenced EvidenceSnapshot not found: ${input.snapshotId}`,
        input.snapshotId,
      );
    }
    if (snapshot.instrumentId !== input.instrumentId) {
      this.denyGate(
        ctx,
        "draft.submit",
        resource,
        "SNAPSHOT_MISMATCH",
        400,
        `Snapshot ${snapshot.snapshotId} belongs to ${snapshot.instrumentId}, not ${input.instrumentId}`,
        snapshot.snapshotId,
      );
    }

    const resolvedSource: OutputSource =
      input.source ?? (ctx.principal === "EXTERNAL_AGENT" ? "AI" : "HUMAN");
    if (ctx.principal === "EXTERNAL_AGENT" && resolvedSource !== "AI") {
      this.denyGate(
        ctx,
        "draft.submit",
        resource,
        "FORBIDDEN_SOURCE",
        403,
        `EXTERNAL_AGENT cannot submit draft with source '${resolvedSource}'; must be AI`,
        snapshot.snapshotId,
      );
    }

    let validatedPayload: ProposalDraft["payload"];
    if (parsedKind.data === "chart_overlay") {
      const parsedGeometry = ChartOverlayGeometrySchema.safeParse(input.payload);
      if (!parsedGeometry.success) {
        this.denyGate(
          ctx,
          "draft.submit",
          resource,
          "INVALID_GEOMETRY",
          400,
          parsedGeometry.error.message,
          snapshot.snapshotId,
        );
      }
      try {
        await this.validateOverlayGeometryPrices(instrument, snapshot, parsedGeometry.data);
      } catch (error) {
        if (error instanceof GatewayError) {
          this.denyGate(
            ctx,
            "draft.submit",
            resource,
            error.code,
            error.statusCode,
            error.message,
            snapshot.snapshotId,
          );
        }
        const msg = error instanceof Error ? error.message : String(error);
        this.denyGate(ctx, "draft.submit", resource, "INVALID_GEOMETRY", 400, msg, snapshot.snapshotId);
      }
      validatedPayload = parsedGeometry.data;
    } else if (parsedKind.data === "market_brief") {
      const parsedBrief = MarketBriefPayloadSchema.safeParse(input.payload);
      if (!parsedBrief.success) {
        this.denyGate(
          ctx,
          "draft.submit",
          resource,
          "INVALID_BRIEF",
          400,
          parsedBrief.error.message,
          snapshot.snapshotId,
        );
      }
      validatedPayload = parsedBrief.data;
    } else {
      const parsedTradePlan = TradePlanPayloadSchema.safeParse(input.payload);
      if (!parsedTradePlan.success) {
        this.denyGate(
          ctx,
          "draft.submit",
          resource,
          "INVALID_TRADE_PLAN",
          400,
          parsedTradePlan.error.message,
          snapshot.snapshotId,
        );
      }
      if (parsedTradePlan.data.instrumentId !== input.instrumentId) {
        this.denyGate(
          ctx,
          "draft.submit",
          resource,
          "INVALID_TRADE_PLAN",
          400,
          `TradePlanPayload.instrumentId (${parsedTradePlan.data.instrumentId}) does not match draft instrumentId (${input.instrumentId})`,
          snapshot.snapshotId,
        );
      }
      if (ctx.principal === "EXTERNAL_AGENT") {
        await this.assertExternalAgentEntryHealthAllowed(
          ctx,
          "draft.submit",
          resource,
          input.instrumentId,
          snapshot,
        );
      }
      delete parsedTradePlan.data.originDraftId;
      validatedPayload = parsedTradePlan.data;
    }

    const pendingCount = this.store.countPendingDrafts(input.instrumentId);
    if (pendingCount >= this.maxPendingDraftsPerInstrument) {
      this.denyGate(
        ctx,
        "draft.submit",
        resource,
        "QUOTA_EXCEEDED",
        429,
        `Pending draft quota (${this.maxPendingDraftsPerInstrument}) exceeded for ${input.instrumentId}`,
        snapshot.snapshotId,
      );
    }

    const trimmedTitle = input.title.trim();
    const trimmedRationale = input.rationale.trim();
    const contentHash = computeDraftContentHash({
      instrumentId: input.instrumentId,
      snapshotId: snapshot.snapshotId,
      kind: parsedKind.data,
      title: trimmedTitle,
      rationale: trimmedRationale,
      payload: validatedPayload,
    });

    const draft: ProposalDraft = {
      draftId: `draft-${randomUUID()}`,
      source: resolvedSource,
      principal: ctx.principal,
      instrumentId: input.instrumentId,
      snapshotId: snapshot.snapshotId,
      kind: parsedKind.data,
      title: trimmedTitle,
      rationale: trimmedRationale,
      evidenceRefs: cleanedEvidence,
      payload: validatedPayload,
      status: "PENDING_REVIEW",
      version: 1,
      contentHash,
      createdTs: this.now(),
    };

    const saved = this.store.insertDraft(draft);
    if (saved.kind === "trade_plan" || saved.kind === "market_brief") {
      this.appendInternalConclusion(ctx, {
        analysisId: saved.draftId,
        source: saved.source,
        scopeKind: "single_instrument",
        verdict: saved.kind === "trade_plan" ? "action_proposed" : "review",
        analysisMode: "LIVE",
        cutoffTs: snapshot.cutoffTs,
        instrumentIds: [saved.instrumentId],
        timeframes: [snapshot.timeframe],
        title: saved.title,
        summary: saved.rationale,
        rationale: saved.rationale,
        evidenceRefs: saved.evidenceRefs,
        snapshotIds: [saved.snapshotId],
        draftId: saved.draftId,
        createdTs: saved.createdTs,
      });
    }
    this.recordAudit(
      ctx,
      "draft.submit",
      `draft:${saved.draftId}`,
      "ALLOW",
      `Submitted ${saved.kind} draft ${saved.draftId} (${saved.source})`,
      saved.snapshotId,
    );
    return saved;
  }

  async reviewDraft(
    ctx: GatewayCallerContext,
    draftId: string,
    review: ReviewDraftInput,
  ): Promise<ReviewDraftResult> {
    const resource = `draft:review:${draftId}`;
    this.authorizeOrThrow(ctx, "draft.review", resource, null, true);

    if (review.decision !== "APPROVED" && review.decision !== "REJECTED") {
      this.denyGate(
        ctx,
        "draft.review",
        resource,
        "BAD_REQUEST",
        400,
        `Invalid review decision: ${String(review.decision)}`,
      );
    }

    const existing = this.store.getDraft(draftId);
    if (!existing) {
      this.denyGate(ctx, "draft.review", resource, "NOT_FOUND", 404, `ProposalDraft not found: ${draftId}`);
    }

    if (existing.status !== "PENDING_REVIEW") {
      this.denyGate(
        ctx,
        "draft.review",
        resource,
        "CONFLICT",
        409,
        `ProposalDraft ${draftId} is already ${existing.status}`,
        existing.snapshotId,
      );
    }

    if (this.inFlightDraftReviews.has(draftId)) {
      this.denyGate(
        ctx,
        "draft.review",
        resource,
        "CONFLICT",
        409,
        `ProposalDraft ${draftId} review is already in progress`,
        existing.snapshotId,
      );
    }

    if (review.editedTradePlan !== undefined &&
        (ctx.principal !== "HUMAN" || review.decision !== "APPROVED" || existing.kind !== "trade_plan")) {
      this.denyGate(ctx, "draft.review", resource, "FORBIDDEN", 403, "Only human trade plan approval can edit prices");
    }
    this.inFlightDraftReviews.add(draftId);
    try {
      const reviewedTs = this.now();
      let promotedOverlay: ChartOverlay | undefined;
      let riskVerdict: ExecutionRiskResult | undefined;
      let executionResult: unknown;
      let editedTradePlan: TradePlanPayload | undefined;
      let executionPlanId: string | undefined;
      let executionRoundId: string | undefined;
      let deliberationMs: number | undefined;

      if (review.decision === "APPROVED" && existing.kind === "trade_plan") {
        const seam = this.core.executionSeam;
        const seamEnabled =
          typeof seam.previewSizing === "function" && typeof seam.setMode === "function";
        if (!seamEnabled) {
          try {
            await seam.submitApprovedPlan(existing.payload);
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            this.denyGate(
              ctx,
              "draft.review",
              `draft:trade_plan:execute:${draftId}`,
              "PHASE1_EXECUTION_DISABLED",
              403,
              msg,
              existing.snapshotId,
            );
          }
          this.denyGate(
            ctx,
            "draft.review",
            `draft:trade_plan:execute:${draftId}`,
            "PHASE1_EXECUTION_DISABLED",
            403,
            "PHASE1_EXECUTION_DISABLED: trade_plan execution is disabled in Phase 1 (ADR-0005)",
            existing.snapshotId,
          );
        }

        const approveResource = `draft:trade_plan:${draftId}`;
        this.authorizeOrThrow(ctx, "trade_plan.approve", approveResource, existing.snapshotId, true);

        if (
          review.expectedVersion !== undefined &&
          (existing.version ?? 1) !== review.expectedVersion
        ) {
          this.denyGate(
            ctx,
            "trade_plan.approve",
            approveResource,
            "CONFLICT",
            409,
            `Draft ${draftId} version conflict (expected=${review.expectedVersion}, actual=${existing.version ?? 1})`,
            existing.snapshotId,
          );
        }
        if (
          review.expectedContentHash !== undefined &&
          existing.contentHash !== review.expectedContentHash
        ) {
          this.denyGate(
            ctx,
            "trade_plan.approve",
            approveResource,
            "CONFLICT",
            409,
            `Draft ${draftId} contentHash mismatch`,
            existing.snapshotId,
          );
        }

        const parsedPlan = TradePlanPayloadSchema.safeParse(existing.payload);
        if (!parsedPlan.success) {
          this.denyGate(
            ctx,
            "trade_plan.approve",
            approveResource,
            "INVALID_TRADE_PLAN",
            400,
            parsedPlan.error.message,
            existing.snapshotId,
          );
        }

        // Always check drift and expiry against the original, even after a drag.
        const original = parsedPlan.data;
        const executionPlan: TradePlanPayload = {
          ...original,
          source: existing.source,
          draftId,
          snapshotId: existing.snapshotId,
        };
        delete executionPlan.originDraftId;
        if (review.editedTradePlan !== undefined) {
          const edited = TradePlanPayloadSchema.safeParse(review.editedTradePlan);
          if (!edited.success) {
            this.denyGate(
              ctx,
              "trade_plan.approve",
              approveResource,
              "INVALID_TRADE_PLAN",
              400,
              edited.error.message,
            );
          }
          const fixedTerms = (plan: TradePlanPayload) => ({
            ...plan,
            entryPrice: plan.entryPrice !== undefined,
            stopLossPrice: true,
            takeProfitTargets: plan.takeProfitTargets?.map((target) => ({ ...target, price: true })),
          });
          if (
            JSON.stringify(fixedTerms(original)) !== JSON.stringify(fixedTerms(edited.data)) ||
            (original.entryType === "MARKET" && original.entryPrice !== edited.data.entryPrice) ||
            (original.isAddOn && (original.stopLossPrice !== edited.data.stopLossPrice ||
              JSON.stringify(original.takeProfitTargets) !== JSON.stringify(edited.data.takeProfitTargets)))
          ) {
            this.denyGate(
              ctx,
              "trade_plan.approve",
              approveResource,
              "INVALID_TRADE_PLAN",
              400,
              "Only entry, stop and target prices may change",
            );
          }
          const next = edited.data;
          if (
            (next.entryPrice && cmpDec(next.entryPrice, original.entryPrice!) !== 0) ||
            cmpDec(next.stopLossPrice, original.stopLossPrice) !== 0 ||
            next.takeProfitTargets?.some(
              (tp, i) => cmpDec(tp.price, original.takeProfitTargets![i]!.price) !== 0,
            )
          ) {
            editedTradePlan = {
              ...executionPlan,
              entryPrice: next.entryPrice,
              stopLossPrice: next.stopLossPrice,
              takeProfitTargets: next.takeProfitTargets,
              source: "HUMAN",
              originDraftId: draftId,
            };
          }
        }

        if (parsedPlan.data.validUntilTs <= reviewedTs) {
          this.store.markDraftExpired(
            draftId,
            reviewedTs,
            `Trade plan expired at validUntilTs=${parsedPlan.data.validUntilTs}`,
          );
          this.denyGate(
            ctx,
            "trade_plan.approve",
            approveResource,
            "DRAFT_EXPIRED",
            409,
            `DRAFT_EXPIRED: trade_plan ${draftId} expired at ${parsedPlan.data.validUntilTs} (now=${reviewedTs})`,
            existing.snapshotId,
          );
        }

        const snapshot = await this.dataFoundation.getEvidenceSnapshot(existing.snapshotId);
        const latestPrice = await this.checkTradePlanPrice(ctx, {
          action: "trade_plan.approve",
          resource: approveResource,
          plan: parsedPlan.data,
          snapshot,
          snapshotId: existing.snapshotId,
          reviewedTs,
          acknowledgeStale: review.acknowledgeStale,
        });

        deliberationMs = review.deliberationMs ?? Math.max(0, reviewedTs - existing.createdTs);
        riskVerdict = await seam.evaluateRisk({
          plan: editedTradePlan ?? executionPlan,
          principal: ctx.principal,
          ...(latestPrice ? { marketPrice: latestPrice } : {}),
          allowResize: true,
        });

        if (riskVerdict.status === "DISABLED_IN_PHASE1") {
          this.denyGate(
            ctx,
            "trade_plan.approve",
            approveResource,
            "PHASE1_EXECUTION_DISABLED",
            403,
            "PHASE1_EXECUTION_DISABLED: trade_plan execution is disabled",
            existing.snapshotId,
          );
        }
        if (riskVerdict.status === "IGNORED_ANALYSIS_ONLY") {
          this.denyGate(
            ctx,
            "trade_plan.approve",
            approveResource,
            "RISK_DENIED",
            422,
            "System trading mode is ANALYSIS_ONLY; switch to ACTIVE before approving trade plans",
            existing.snapshotId,
            riskVerdict,
          );
        }
        if (riskVerdict.status === "DENY") {
          this.denyGate(
            ctx,
            "trade_plan.approve",
            approveResource,
            riskVerdict.code ?? "RISK_DENIED",
            422,
            riskVerdict.reason,
            existing.snapshotId,
            riskVerdict,
          );
        }
        if (!riskVerdict.approvedPlan) {
          this.denyGate(
            ctx,
            "trade_plan.approve",
            approveResource,
            "RISK_DENIED",
            422,
            "Risk Guard did not issue an ApprovedExecutionPlan",
            existing.snapshotId,
            riskVerdict,
          );
        }

        executionResult = await seam.submitApprovedPlan(riskVerdict.approvedPlan);
        executionPlanId = riskVerdict.approvedPlan.planId;
        executionRoundId = riskVerdict.approvedPlan.roundId;
      } else if (review.decision === "APPROVED" && existing.kind === "chart_overlay") {
        const geometry = ChartOverlayGeometrySchema.parse(existing.payload);
        const snapshot = await this.dataFoundation.getEvidenceSnapshot(existing.snapshotId);
        const overlay: ChartOverlay = {
          overlayId: `ov-${existing.draftId}`,
          instrumentId: existing.instrumentId,
          ...(snapshot ? { timeframe: snapshot.timeframe } : {}),
          kind: geometry.kind,
          source: existing.source,
          title: existing.title,
          geometry,
          lineage: [
            {
              parentOverlayId: existing.draftId,
              rootOverlayId: existing.draftId,
              previousSource: existing.source,
              editedBy: ctx.actorId,
              editedTs: reviewedTs,
            },
          ],
          snapshotId: existing.snapshotId,
          createdTs: reviewedTs,
          updatedTs: reviewedTs,
          active: true,
        };
        promotedOverlay = await this.core.upsertOverlay(overlay, ctx.actorId);
      }

      let updatedDraft: ProposalDraft;
      try {
        updatedDraft = this.store.updateDraftReview(draftId, {
          editedTradePlan,
          status: review.decision,
          reviewedTs,
          reviewedBy: ctx.actorId,
          reviewNote: review.reviewNote,
          ...(review.expectedVersion !== undefined ? { expectedVersion: review.expectedVersion } : {}),
          ...(review.expectedContentHash !== undefined
            ? { expectedContentHash: review.expectedContentHash }
            : {}),
          ...(executionPlanId ? { executionPlanId } : {}),
          ...(executionRoundId ? { executionRoundId } : {}),
          ...(deliberationMs !== undefined ? { deliberationMs } : {}),
        });
      } catch (error) {
        if (error instanceof DraftReviewConflictError) {
          this.denyGate(
            ctx,
            existing.kind === "trade_plan" ? "trade_plan.approve" : "draft.review",
            resource,
            "CONFLICT",
            409,
            error.message,
            existing.snapshotId,
          );
        }
        this.recordUnexpectedFailureAudit(
          ctx,
          existing.kind === "trade_plan" && review.decision === "APPROVED"
            ? "trade_plan.approve"
            : "draft.review",
          resource,
          error,
          existing.snapshotId,
        );
        throw error;
      }

      this.recordAudit(
        ctx,
        existing.kind === "trade_plan" && review.decision === "APPROVED"
          ? "trade_plan.approve"
          : "draft.review",
        `draft:${draftId}`,
        "ALLOW",
        `${review.decision} draft ${draftId}${editedTradePlan ? " (HUMAN price edits)" : ""}${promotedOverlay ? ` -> overlay ${promotedOverlay.overlayId}` : ""}${executionPlanId ? ` -> plan ${executionPlanId} round ${executionRoundId}` : ""}`,
        existing.snapshotId,
      );

      return {
        draft: updatedDraft,
        ...(promotedOverlay ? { promotedOverlay } : {}),
        ...(riskVerdict ? { riskVerdict } : {}),
        ...(executionResult !== undefined ? { executionResult } : {}),
      };
    } finally {
      this.inFlightDraftReviews.delete(draftId);
    }
  }

  private handleExecutionRoundEventForWakeup(round: PositionRound, tsUtc: number): void {
    if (round.mode === "backtest") {
      return;
    }
    const prev = this.lastRoundWakeupState.get(round.roundId);
    this.lastRoundWakeupState.set(round.roundId, {
      status: round.status,
      currentQty: round.currentQty,
    });
    while (this.lastRoundWakeupState.size > 2_000) {
      const oldest = this.lastRoundWakeupState.keys().next().value;
      if (oldest === undefined) break;
      this.lastRoundWakeupState.delete(oldest);
    }

    const isActivePositionStatus = (status: PositionRoundStatus): boolean =>
      status === "PARTIALLY_FILLED_PROTECTED" ||
      status === "ACTIVE_PROTECTED" ||
      status === "PARTIALLY_FILLED_UNPROTECTED" ||
      status === "ACTIVE_UNPROTECTED";
    const isUnprotectedStatus = (status: PositionRoundStatus): boolean =>
      status === "PARTIALLY_FILLED_UNPROTECTED" || status === "ACTIVE_UNPROTECTED";
    const isOpenOrExiting = (status: PositionRoundStatus): boolean =>
      isActivePositionStatus(status) || status === "EXITING";

    let tag: string | null = null;
    if ((!prev || prev.status === "PENDING_ENTRY") && isActivePositionStatus(round.status)) {
      tag = isUnprotectedStatus(round.status)
        ? "EXECUTION_ROUND_FILLED_UNPROTECTED"
        : "EXECUTION_ROUND_FILLED";
    } else if (prev && !isUnprotectedStatus(prev.status) && isUnprotectedStatus(round.status)) {
      tag = "EXECUTION_ROUND_UNPROTECTED";
    } else if (
      prev &&
      isOpenOrExiting(prev.status) &&
      isOpenOrExiting(round.status) &&
      new Decimal(round.currentQty).gt(0) &&
      new Decimal(round.currentQty).lt(prev.currentQty)
    ) {
      tag = "EXECUTION_ROUND_REDUCED";
    } else if (
      prev?.status !== round.status &&
      (round.status === "CLOSED" || round.status === "LIQUIDATED" || round.status === "CANCELLED")
    ) {
      tag = `EXECUTION_ROUND_${round.status}`;
    }

    if (!tag) {
      return;
    }

    const displayPrice =
      cmpDec(round.entryAvgPrice, assertDecimalStr("0")) > 0
        ? round.entryAvgPrice
        : round.plannedEntryPrice;
    const snapshotId = round.snapshotId ?? `exec-${round.roundId}`;
    this.wakeupHub.handleExecutionLifecycleEvent({
      instrumentId: round.instrumentId,
      timeframe: "1m",
      snapshotId,
      cutoffTs: tsUtc,
      price: displayPrice,
      label: `[${tag}] ${round.instrumentId} (${round.direction})`,
      note: `[${tag}] subAccount=${round.subAccountId} roundId=${round.roundId} instrument=${round.instrumentId} direction=${round.direction} status=${round.status} qty=${round.currentQty} entryAvg=${round.entryAvgPrice} sl=${round.stopLossPrice} realizedPnl=${round.realizedPnl} totalFees=${round.totalFees} netFunding=${round.netFunding}`,
    });
  }

  private handleSystemModeEventForWakeup(
    event: Extract<CoreEvent, { readonly type: "system.mode_changed" }>,
  ): void {
    if (
      event.previousMode === event.nextMode ||
      (event.nextMode !== "REDUCING" && event.nextMode !== "LATCHED_STOP")
    ) {
      return;
    }
    const coreWithEngine = this.core as unknown as {
      readonly executionEngine?: { listActiveRoundInstruments?(): readonly string[] } | null;
    };
    const activeInstruments = coreWithEngine.executionEngine?.listActiveRoundInstruments?.() ?? [];
    const activeCandidate = activeInstruments.find(
      (id) => this.dataFoundation.instruments.get(id) !== undefined,
    );
    const catalogInstrument =
      activeCandidate ??
      this.dataFoundation.instruments.list({ activeOnly: true })[0]?.instrumentId ??
      this.dataFoundation.instruments.list()[0]?.instrumentId;
    if (!catalogInstrument) {
      return;
    }
    const tag = `SYSTEM_MODE_${event.nextMode}`;
    this.wakeupHub.handleExecutionLifecycleEvent({
      instrumentId: catalogInstrument,
      timeframe: "1m",
      snapshotId: `mode-${event.nextMode.toLowerCase()}-${event.tsUtc}`,
      cutoffTs: event.tsUtc,
      label: `[${tag}] ${event.previousMode} -> ${event.nextMode}`,
      note: `[${tag}] Trading mode transitioned ${event.previousMode} -> ${event.nextMode} by ${event.actorId}: ${event.reason}`,
    });
  }

  async executePaperTradePlan(
    ctx: GatewayCallerContext,
    input: SubmitDraftInput,
  ): Promise<ReviewDraftResult> {
    const raw = (input && typeof input === "object" ? input : {}) as Partial<SubmitDraftInput>;
    const rawPayload =
      raw.payload && typeof raw.payload === "object" && !Array.isArray(raw.payload)
        ? (raw.payload as { readonly subAccountId?: unknown })
        : {};
    const requestedSubAccountId =
      typeof rawPayload.subAccountId === "string" && rawPayload.subAccountId.trim().length > 0
        ? rawPayload.subAccountId.trim()
        : "paper-default";
    const resource = `paper_agent:execute:${requestedSubAccountId}:${String(raw.instrumentId ?? "unknown")}`;
    const snapId = typeof raw.snapshotId === "string" && raw.snapshotId ? raw.snapshotId : null;
    this.authorizeOrThrow(ctx, "paper_agent.execute", resource, snapId, true);

    if (!input || typeof input !== "object" || Array.isArray(input)) {
      this.denyGate(
        ctx,
        "paper_agent.execute",
        resource,
        "BAD_REQUEST",
        400,
        "Trade plan payload must be an object",
        snapId,
      );
    }
    if (typeof input.title !== "string" || input.title.trim().length === 0) {
      this.denyGate(
        ctx,
        "paper_agent.execute",
        resource,
        "BAD_REQUEST",
        400,
        "Trade plan title must be non-empty",
        snapId,
      );
    }
    if (typeof input.rationale !== "string" || input.rationale.trim().length === 0) {
      this.denyGate(
        ctx,
        "paper_agent.execute",
        resource,
        "BAD_REQUEST",
        400,
        "Trade plan rationale must be non-empty",
        snapId,
      );
    }

    const cleanedEvidence = Array.isArray(input.evidenceRefs)
      ? input.evidenceRefs
          .filter((ref): ref is string => typeof ref === "string")
          .map((ref) => ref.trim())
          .filter((ref) => ref.length > 0)
      : [];
    if (cleanedEvidence.length < 1) {
      this.denyGate(
        ctx,
        "paper_agent.execute",
        resource,
        "MISSING_EVIDENCE",
        400,
        "Autonomous trade plan requires at least one non-empty evidenceRef",
        snapId,
      );
    }

    const instrument =
      typeof input.instrumentId === "string"
        ? this.dataFoundation.instruments.get(input.instrumentId)
        : null;
    if (!instrument) {
      this.denyGate(
        ctx,
        "paper_agent.execute",
        resource,
        "UNKNOWN_INSTRUMENT",
        404,
        `Unknown instrumentId: ${String(input.instrumentId)}`,
        snapId,
      );
    }

    if (typeof input.snapshotId !== "string" || input.snapshotId.trim().length === 0) {
      this.denyGate(
        ctx,
        "paper_agent.execute",
        resource,
        "MISSING_SNAPSHOT",
        400,
        "Autonomous trade plan requires a valid snapshotId",
        null,
      );
    }

    let snapshot: EvidenceSnapshot | null = null;
    try {
      snapshot = await this.dataFoundation.getEvidenceSnapshot(input.snapshotId);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.denyGate(
        ctx,
        "paper_agent.execute",
        resource,
        "SNAPSHOT_INVALID",
        400,
        `Failed to load EvidenceSnapshot ${input.snapshotId}: ${msg}`,
        input.snapshotId,
      );
    }
    if (!snapshot) {
      this.denyGate(
        ctx,
        "paper_agent.execute",
        resource,
        "SNAPSHOT_NOT_FOUND",
        400,
        `Referenced EvidenceSnapshot not found: ${input.snapshotId}`,
        input.snapshotId,
      );
    }
    if (snapshot.instrumentId !== input.instrumentId) {
      this.denyGate(
        ctx,
        "paper_agent.execute",
        resource,
        "SNAPSHOT_MISMATCH",
        400,
        `Snapshot ${snapshot.snapshotId} belongs to ${snapshot.instrumentId}, not ${input.instrumentId}`,
        snapshot.snapshotId,
      );
    }

    const resolvedSource: OutputSource =
      input.source ?? (ctx.principal === "EXTERNAL_AGENT" ? "AI" : "HUMAN");
    if (ctx.principal === "EXTERNAL_AGENT" && resolvedSource !== "AI") {
      this.denyGate(
        ctx,
        "paper_agent.execute",
        resource,
        "FORBIDDEN_SOURCE",
        403,
        `EXTERNAL_AGENT cannot execute trade plan with source '${resolvedSource}'; must be AI`,
        snapshot.snapshotId,
      );
    }

    const parsedTradePlan = TradePlanPayloadSchema.safeParse(input.payload);
    if (!parsedTradePlan.success) {
      this.denyGate(
        ctx,
        "paper_agent.execute",
        resource,
        "INVALID_TRADE_PLAN",
        400,
        parsedTradePlan.error.message,
        snapshot.snapshotId,
      );
    }
    if (parsedTradePlan.data.instrumentId !== input.instrumentId) {
      this.denyGate(
        ctx,
        "paper_agent.execute",
        resource,
        "INVALID_TRADE_PLAN",
        400,
        `TradePlanPayload.instrumentId (${parsedTradePlan.data.instrumentId}) does not match instrumentId (${input.instrumentId})`,
        snapshot.snapshotId,
      );
    }

    const seam = this.core.executionSeam;
    const seamEnabled =
      typeof seam.previewSizing === "function" &&
      typeof seam.setMode === "function" &&
      typeof seam.listSubAccounts === "function";
    if (!seamEnabled) {
      this.denyGate(
        ctx,
        "paper_agent.execute",
        resource,
        "PHASE1_EXECUTION_DISABLED",
        403,
        "PHASE1_EXECUTION_DISABLED: trade_plan execution is disabled",
        snapshot.snapshotId,
      );
    }

    const listSubAccountsFn = this.requireExecutionSeamCapability(
      ctx,
      "paper_agent.execute",
      resource,
      "listSubAccounts",
    );
    const subAccounts = await listSubAccountsFn.call(seam);
    const targetSubAccountId = parsedTradePlan.data.subAccountId ?? "paper-default";
    const subAccount = subAccounts.find((s) => s.subAccountId === targetSubAccountId);
    if (!subAccount) {
      this.denyGate(
        ctx,
        "paper_agent.execute",
        resource,
        "UNKNOWN_SUB_ACCOUNT",
        404,
        `Unknown subAccountId: ${targetSubAccountId}`,
        snapshot.snapshotId,
      );
    }
    if (
      subAccount.mode !== "paper" ||
      resolveSubAccountAutonomyMode(subAccount) !== "PAPER_AUTONOMOUS"
    ) {
      this.denyGate(
        ctx,
        "paper_agent.execute",
        resource,
        "PAPER_AUTONOMY_REQUIRED",
        403,
        subAccount.mode !== "paper"
          ? `PAPER_AUTONOMY_REQUIRED: sub-account ${subAccount.subAccountId} is in '${subAccount.mode}' mode; autonomous execution is strictly forbidden outside opted-in paper sub-accounts`
          : `PAPER_AUTONOMY_REQUIRED: sub-account ${subAccount.subAccountId} agentAutonomyMode is ${subAccount.agentAutonomyMode ?? "DRAFT_ONLY"}; use submit_trade_plan_draft for human review`,
        snapshot.snapshotId,
      );
    }

    if (ctx.principal === "EXTERNAL_AGENT") {
      await this.assertExternalAgentEntryHealthAllowed(
        ctx,
        "paper_agent.execute",
        resource,
        input.instrumentId,
        snapshot,
      );
    }

    const reviewedTs = this.now();
    if (parsedTradePlan.data.validUntilTs <= reviewedTs) {
      this.denyGate(
        ctx,
        "paper_agent.execute",
        resource,
        "DRAFT_EXPIRED",
        409,
        `DRAFT_EXPIRED: trade_plan expired at ${parsedTradePlan.data.validUntilTs} (now=${reviewedTs})`,
        snapshot.snapshotId,
      );
    }

    const latestPrice = await this.checkTradePlanPrice(ctx, {
      action: "paper_agent.execute",
      resource,
      plan: parsedTradePlan.data,
      snapshot,
      snapshotId: snapshot.snapshotId,
      reviewedTs,
    });

    const trimmedTitle = input.title.trim();
    const trimmedRationale = input.rationale.trim();
    delete parsedTradePlan.data.originDraftId;
    const draftPayload: TradePlanPayload = {
      ...parsedTradePlan.data,
      subAccountId: subAccount.subAccountId,
      snapshotId: snapshot.snapshotId,
      source: resolvedSource,
    };
    const contentHash = computeDraftContentHash({
      instrumentId: input.instrumentId,
      snapshotId: snapshot.snapshotId,
      kind: "trade_plan",
      title: trimmedTitle,
      rationale: trimmedRationale,
      payload: draftPayload,
    });
    const savedDraft = this.store.insertDraft({
      draftId: `draft-${randomUUID()}`,
      source: resolvedSource,
      principal: ctx.principal,
      instrumentId: input.instrumentId,
      snapshotId: snapshot.snapshotId,
      kind: "trade_plan",
      title: trimmedTitle,
      rationale: trimmedRationale,
      evidenceRefs: cleanedEvidence,
      payload: draftPayload,
      status: "PENDING_REVIEW",
      version: 1,
      contentHash,
      createdTs: reviewedTs,
    });

    const riskVerdict = await seam.evaluateRisk({
      plan: {
        ...draftPayload,
        draftId: savedDraft.draftId,
      },
      principal: ctx.principal,
      blockOnDegradedHealth: ctx.principal === "EXTERNAL_AGENT",
      ...(latestPrice ? { marketPrice: latestPrice } : {}),
      allowResize: true,
    });

    const rejectDraft = (reason: string): void => {
      this.store.updateDraftReview(savedDraft.draftId, {
        status: "REJECTED",
        reviewedTs: this.now(),
        reviewedBy: ctx.actorId,
        reviewNote: reason,
      });
    };

    if (riskVerdict.status === "DISABLED_IN_PHASE1") {
      const msg = "PHASE1_EXECUTION_DISABLED: trade_plan execution is disabled";
      rejectDraft(msg);
      this.denyGate(
        ctx,
        "paper_agent.execute",
        resource,
        "PHASE1_EXECUTION_DISABLED",
        403,
        msg,
        snapshot.snapshotId,
      );
    }
    if (riskVerdict.status === "IGNORED_ANALYSIS_ONLY") {
      const msg = "System trading mode is ANALYSIS_ONLY; switch to ACTIVE before autonomous paper execution";
      rejectDraft(msg);
      this.denyGate(
        ctx,
        "paper_agent.execute",
        resource,
        "RISK_DENIED",
        422,
        msg,
        snapshot.snapshotId,
        riskVerdict,
      );
    }
    if (riskVerdict.status === "DENY") {
      rejectDraft(riskVerdict.reason);
      this.denyGate(
        ctx,
        "paper_agent.execute",
        resource,
        riskVerdict.code ?? "RISK_DENIED",
        422,
        riskVerdict.reason,
        snapshot.snapshotId,
        riskVerdict,
      );
    }
    if (!riskVerdict.approvedPlan) {
      const msg = "Risk Guard did not issue an ApprovedExecutionPlan";
      rejectDraft(msg);
      this.denyGate(
        ctx,
        "paper_agent.execute",
        resource,
        "RISK_DENIED",
        422,
        msg,
        snapshot.snapshotId,
        riskVerdict,
      );
    }

    let executionResult: unknown;
    try {
      executionResult = await seam.submitApprovedPlan(riskVerdict.approvedPlan);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      rejectDraft(`Autonomous paper execution failed: ${msg}`);
      this.recordUnexpectedFailureAudit(ctx, "paper_agent.execute", resource, error, snapshot.snapshotId);
      throw error;
    }

    const updatedDraft = this.store.updateDraftReview(savedDraft.draftId, {
      status: "APPROVED",
      reviewedTs: this.now(),
      reviewedBy: ctx.actorId,
      reviewNote: "Autonomous paper execution (PAPER_AUTONOMOUS)",
      executionPlanId: riskVerdict.approvedPlan.planId,
      executionRoundId: riskVerdict.approvedPlan.roundId,
      deliberationMs: 0,
    });

    this.recordAudit(
      ctx,
      "paper_agent.execute",
      `draft:${savedDraft.draftId}`,
      "ALLOW",
      `Autonomous paper execution ${savedDraft.draftId} -> plan ${riskVerdict.approvedPlan.planId} round ${riskVerdict.approvedPlan.roundId}`,
      snapshot.snapshotId,
    );

    this.appendInternalConclusion(ctx, {
      analysisId: updatedDraft.draftId,
      source: resolvedSource,
      scopeKind: "single_instrument",
      verdict: "action_executed",
      analysisMode: "LIVE",
      cutoffTs: snapshot.cutoffTs,
      instrumentIds: [updatedDraft.instrumentId],
      timeframes: [snapshot.timeframe],
      title: updatedDraft.title,
      summary: `Autonomous paper execution (${riskVerdict.approvedPlan.direction} ${riskVerdict.approvedPlan.qty}) -> round ${riskVerdict.approvedPlan.roundId}`,
      rationale: updatedDraft.rationale,
      evidenceRefs: updatedDraft.evidenceRefs,
      snapshotIds: [snapshot.snapshotId],
      draftId: updatedDraft.draftId,
      roundId: riskVerdict.approvedPlan.roundId,
    });

    return {
      draft: updatedDraft,
      riskVerdict,
      executionResult,
    };
  }

  async runHistoricalScan(
    ctx: GatewayCallerContext,
    request: GatewayHistoricalScanRequest,
  ): Promise<unknown> {
    const raw = (request && typeof request === "object"
      ? request
      : {}) as Partial<GatewayHistoricalScanRequest>;
    const resource = `research:scan:${String(raw.instrumentId ?? "unknown")}:${String(raw.timeframe ?? "unknown")}`;
    this.authorizeOrThrow(ctx, "research.scan", resource, null, true);

    const parsed = HistoricalScanRequestSchema.safeParse(request);
    if (!parsed.success) {
      this.denyGate(ctx, "research.scan", resource, "BAD_REQUEST", 400, parsed.error.message);
    }

    if (!this.dataFoundation.instruments.get(parsed.data.instrumentId)) {
      this.denyGate(
        ctx,
        "research.scan",
        resource,
        "UNKNOWN_INSTRUMENT",
        404,
        `Unknown instrumentId: ${parsed.data.instrumentId}`,
      );
    }
    if (parsed.data.endTs < parsed.data.startTs) {
      this.denyGate(
        ctx,
        "research.scan",
        resource,
        "BAD_REQUEST",
        400,
        "endTs must be >= startTs",
      );
    }
    if (!this.researchScanner) {
      this.denyGate(
        ctx,
        "research.scan",
        resource,
        "RESEARCH_SCANNER_UNAVAILABLE",
        503,
        "Historical scan handler is not configured",
      );
    }

    try {
      const result = await this.researchScanner.runHistoricalScan(parsed.data);
      this.recordAudit(
        ctx,
        "research.scan",
        resource,
        "ALLOW",
        `Executed read-only historical scan on ${parsed.data.instrumentId} (${parsed.data.timeframe})`,
      );
      return result;
    } catch (error) {
      if (error instanceof GatewayError) {
        this.denyGate(ctx, "research.scan", resource, error.code, error.statusCode, error.message);
      }
      const msg = error instanceof Error ? error.message : String(error);
      this.denyGate(ctx, "research.scan", resource, "RESEARCH_SCAN_FAILED", 500, msg);
    }
  }

  async submitResearchJob(
    ctx: GatewayCallerContext,
    request: ResearchScanJobRequest,
  ): Promise<ResearchScanJobRecord> {
    const raw = (request && typeof request === "object"
      ? request
      : {}) as Partial<ResearchScanJobRequest>;
    const resource = `research:job:${String(raw.instrumentId ?? "unknown")}:${String(raw.timeframe ?? "unknown")}`;
    this.authorizeOrThrow(ctx, "research.scan", resource, null, true);

    const parsed = ResearchScanJobRequestSchema.safeParse(request);
    if (!parsed.success) {
      this.denyGate(ctx, "research.scan", resource, "BAD_REQUEST", 400, parsed.error.message);
    }

    if (!this.dataFoundation.instruments.get(parsed.data.instrumentId)) {
      this.denyGate(
        ctx,
        "research.scan",
        resource,
        "UNKNOWN_INSTRUMENT",
        404,
        `Unknown instrumentId: ${parsed.data.instrumentId}`,
      );
    }

    try {
      const job = this.researchJobManager.submitJob(parsed.data);
      this.recordAudit(
        ctx,
        "research.scan",
        `research:job:${job.jobId}`,
        "ALLOW",
        `Submitted background research scan job ${job.jobId} on ${parsed.data.instrumentId} (${parsed.data.timeframe})`,
      );
      return job;
    } catch (error) {
      if (error instanceof GatewayError) {
        this.denyGate(ctx, "research.scan", resource, error.code, error.statusCode, error.message);
      }
      const msg = error instanceof Error ? error.message : String(error);
      this.denyGate(ctx, "research.scan", resource, "RESEARCH_JOB_SUBMIT_FAILED", 500, msg);
    }
  }

  async listResearchJobs(
    ctx: GatewayCallerContext,
    limit?: number,
  ): Promise<readonly ResearchScanJobSummary[]> {
    this.authorizeOrThrow(ctx, "research.scan", "research:jobs");
    return this.researchJobManager.listJobs(limit);
  }

  async getResearchJob(
    ctx: GatewayCallerContext,
    jobId: string,
  ): Promise<ResearchScanJobRecord> {
    const normalizedId = typeof jobId === "string" ? jobId.trim() : "";
    const resource = `research:job:${normalizedId || "unknown"}`;
    this.authorizeOrThrow(ctx, "research.scan", resource, null, true);
    if (!normalizedId) {
      this.denyGate(ctx, "research.scan", resource, "BAD_REQUEST", 400, "jobId is required");
    }
    const job = this.researchJobManager.getJob(normalizedId);
    if (!job) {
      this.denyGate(
        ctx,
        "research.scan",
        resource,
        "NOT_FOUND",
        404,
        `Research scan job not found: ${normalizedId}`,
      );
    }
    this.recordAudit(
      ctx,
      "research.scan",
      resource,
      "ALLOW",
      `Read research scan job ${normalizedId} (${job.status})`,
    );
    return job;
  }

  async cancelResearchJob(
    ctx: GatewayCallerContext,
    jobId: string,
  ): Promise<ResearchScanJobRecord> {
    const normalizedId = typeof jobId === "string" ? jobId.trim() : "";
    const resource = `research:job:${normalizedId || "unknown"}`;
    this.authorizeOrThrow(ctx, "research.scan", resource, null, true);
    if (!normalizedId) {
      this.denyGate(ctx, "research.scan", resource, "BAD_REQUEST", 400, "jobId is required");
    }
    const job = this.researchJobManager.cancelJob(normalizedId);
    if (!job) {
      this.denyGate(
        ctx,
        "research.scan",
        resource,
        "NOT_FOUND",
        404,
        `Research scan job not found: ${normalizedId}`,
      );
    }
    this.recordAudit(
      ctx,
      "research.scan",
      resource,
      "ALLOW",
      `Cancelled research scan job ${normalizedId} (${job.status})`,
    );
    return job;
  }

  async getLatestDerivatives(
    ctx: GatewayCallerContext,
    instrumentId: string,
  ): Promise<{
    readonly instrumentId: string;
    readonly latest: Readonly<Partial<Record<DerivativeKind, DerivativeRecord>>>;
  }> {
    const resource = `derivatives:latest:${instrumentId}`;
    this.authorizeOrThrow(ctx, "snapshot.read", resource);
    const latest = this.dataFoundation.getLatestDerivatives
      ? this.dataFoundation.getLatestDerivatives(instrumentId)
      : {};
    return { instrumentId, latest };
  }

  async getFeedStatuses(
    ctx: GatewayCallerContext,
  ): Promise<{ readonly statuses: readonly FeedStreamStatus[] }> {
    this.authorizeOrThrow(ctx, "core.read", "feed:status");
    const statuses = this.dataFoundation.getFeedStatuses
      ? this.dataFoundation.getFeedStatuses()
      : [];
    return { statuses };
  }

  async listPinnedCollectors(
    ctx: GatewayCallerContext,
  ): Promise<{ readonly instrumentIds: readonly string[] }> {
    this.authorizeOrThrow(ctx, "core.read", "streams:pinned");
    const instrumentIds = this.core.listPinnedCollectors
      ? await this.core.listPinnedCollectors()
      : [];
    return { instrumentIds };
  }

  async setPinnedCollectors(
    ctx: GatewayCallerContext,
    input: { readonly instrumentIds: readonly string[] },
  ): Promise<{ readonly instrumentIds: readonly string[] }> {
    const resource = "streams:pinned";
    this.authorizeOrThrow(ctx, "watchlist.write", resource, null, true);
    const parsed = PinnedCollectorsInputSchema.safeParse(input);
    if (!parsed.success) {
      this.denyGate(ctx, "watchlist.write", resource, "BAD_REQUEST", 400, parsed.error.message);
    }
    if (!this.core.setPinnedCollectors) {
      this.denyGate(
        ctx,
        "watchlist.write",
        resource,
        "PINNED_COLLECTORS_UNAVAILABLE",
        503,
        "DeterministicCore does not support pinned collectors",
      );
    }
    try {
      const saved = await this.core.setPinnedCollectors(parsed.data.instrumentIds);
      this.recordAudit(
        ctx,
        "watchlist.write",
        resource,
        "ALLOW",
        `Pinned collectors updated: ${saved.join(", ") || "none"}`,
      );
      return { instrumentIds: saved };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.denyGate(ctx, "watchlist.write", resource, "BAD_REQUEST", 400, msg);
    }
  }

  async addPinnedCollectors(
    ctx: GatewayCallerContext,
    input: { readonly instrumentIds: readonly string[] },
  ): Promise<{ readonly instrumentIds: readonly string[] }> {
    return addPinnedCollectorsForGateway(this.getAlertWatchlistHost(), ctx, input);
  }

  async removePinnedCollectors(
    ctx: GatewayCallerContext,
    input: { readonly instrumentIds: readonly string[] },
  ): Promise<{ readonly instrumentIds: readonly string[] }> {
    return removePinnedCollectorsForGateway(this.getAlertWatchlistHost(), ctx, input);
  }

  async setFocusedStreams(
    ctx: GatewayCallerContext,
    input: { readonly targets: readonly { readonly instrumentId: string; readonly timeframe: Timeframe }[] },
  ): Promise<{ readonly targets: readonly { readonly instrumentId: string; readonly timeframe: Timeframe }[] }> {
    const resource = "streams:focus";
    this.authorizeOrThrow(ctx, "catalog.write", resource, null, true);
    const parsed = FocusStreamsInputSchema.safeParse(input);
    if (!parsed.success) {
      this.denyGate(ctx, "catalog.write", resource, "BAD_REQUEST", 400, parsed.error.message);
    }
    // Warmups may finish out of order. Only the latest validated request owns chart focus.
    // Apply WS focus immediately so slow REST warmups never block live ticks.
    const revision = ++this.focusRevision;
    this.focusWarmupController?.abort();
    this.focusWarmupController = null;
    const applyTask = this.focusApplyChain.then(async () => {
      if (this.closed || revision !== this.focusRevision) {
        return;
      }
      if (this.core.setFocusedStreams) {
        await this.core.setFocusedStreams(parsed.data.targets);
      }
    });
    this.focusApplyChain = applyTask.catch(() => {});
    await applyTask;
    if (this.closed) {
      return parsed.data;
    }
    if (revision !== this.focusRevision) {
      this.recordAudit(ctx, "catalog.write", resource, "ALLOW", "Superseded by a newer focus request");
      return parsed.data;
    }
    if (this.dataFoundation.ensureRecentHistory && parsed.data.targets.length > 0) {
      const warmupController = new AbortController();
      this.focusWarmupController = warmupController;
      const warmupTask = (async () => {
        for (const target of parsed.data.targets) {
          if (this.closed || revision !== this.focusRevision || warmupController.signal.aborted) {
            return;
          }
          await this.dataFoundation
            .ensureRecentHistory?.(target.instrumentId, target.timeframe, 200, {
              signal: warmupController.signal,
              shouldContinue: () => !this.closed && revision === this.focusRevision,
            })
            .catch(() => {});
        }
      })().finally(() => {
        this.focusWarmupInFlight.delete(warmupTask);
        if (this.focusWarmupController === warmupController) {
          this.focusWarmupController = null;
        }
      });
      this.focusWarmupInFlight.add(warmupTask);
      let onAbort: (() => void) | undefined;
      const abortPromise = new Promise<void>((resolve) => {
        if (warmupController.signal.aborted) {
          resolve();
          return;
        }
        onAbort = () => resolve();
        warmupController.signal.addEventListener("abort", onAbort, { once: true });
      });
      if (this.focusHistoryWarmupTimeoutMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          warmupTask,
          abortPromise,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, this.focusHistoryWarmupTimeoutMs);
            timer.unref?.();
          }),
        ]).finally(() => {
          if (timer !== undefined) {
            clearTimeout(timer);
          }
          if (onAbort !== undefined) {
            warmupController.signal.removeEventListener("abort", onAbort);
          }
        });
      } else {
        await Promise.race([warmupTask, abortPromise]).finally(() => {
          if (onAbort !== undefined) {
            warmupController.signal.removeEventListener("abort", onAbort);
          }
        });
      }
    }
    if (this.closed) {
      return parsed.data;
    }
    if (revision !== this.focusRevision) {
      this.recordAudit(ctx, "catalog.write", resource, "ALLOW", "Superseded by a newer focus request");
      return parsed.data;
    }
    this.recordAudit(
      ctx,
      "catalog.write",
      resource,
      "ALLOW",
      `Focused streams set to ${parsed.data.targets.map((t) => `${t.instrumentId}:${t.timeframe}`).join(", ") || "none"}`,
    );
    return parsed.data;
  }

  async refreshMarketData(
    ctx: GatewayCallerContext,
    input: {
      readonly instrumentId: string;
      readonly timeframe: Timeframe;
      readonly limitBars?: number;
    },
  ): Promise<MarketDataRefreshResult> {
    const rawInst = typeof input?.instrumentId === "string" && input.instrumentId.trim()
      ? input.instrumentId.trim()
      : "unknown";
    const rawTf = typeof input?.timeframe === "string" && input.timeframe.trim()
      ? input.timeframe.trim()
      : "unknown";
    const resource = `market:refresh:${rawInst}:${rawTf}`;
    this.authorizeOrThrow(ctx, "catalog.write", resource, null, true);
    const parsed = RefreshMarketDataInputSchema.safeParse(input);
    if (!parsed.success) {
      this.denyGate(ctx, "catalog.write", resource, "BAD_REQUEST", 400, parsed.error.message);
    }

    let result: MarketDataRefreshResult;
    try {
      if (this.dataFoundation.refreshMarketData) {
        result = await this.dataFoundation.refreshMarketData(
          parsed.data.instrumentId,
          parsed.data.timeframe,
          parsed.data.limitBars,
        );
      } else if (this.dataFoundation.ensureRecentHistory) {
        await this.dataFoundation.ensureRecentHistory(
          parsed.data.instrumentId,
          parsed.data.timeframe,
          parsed.data.limitBars,
        );
        result = {
          instrumentId: parsed.data.instrumentId,
          timeframe: parsed.data.timeframe,
          barsIngested: 0,
          gapsHealed: 0,
          remainingGaps: 0,
          reconnectedStream: false,
          degraded: false,
        };
      } else {
        result = {
          instrumentId: parsed.data.instrumentId,
          timeframe: parsed.data.timeframe,
          barsIngested: 0,
          gapsHealed: 0,
          remainingGaps: 0,
          reconnectedStream: false,
          degraded: false,
        };
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.denyGate(ctx, "catalog.write", resource, "NOT_FOUND", 404, msg);
    }

    this.recordAudit(
      ctx,
      "catalog.write",
      resource,
      "ALLOW",
      `Refreshed ${result.instrumentId}:${result.timeframe} (bars=${result.barsIngested}, healed=${result.gapsHealed}, remainingGaps=${result.remainingGaps}, reconnected=${result.reconnectedStream}, degraded=${result.degraded})`,
    );
    return result;
  }

  private getAgentContextHost(): AgentContextHost {
    return {
      dataFoundation: this.dataFoundation,
      core: this.core,
      wakeupHub: this.wakeupHub,
      healthReader: this.healthReader,
      now: this.now,
      buildPluginDescriptors: () => this.buildPluginDescriptors(),
      denyGate: (ctx, action, resource, code, statusCode, message, snapshotId) =>
        this.denyGate(ctx, action, resource, code, statusCode, message, snapshotId),
      authorizeOrThrow: (ctx, action, resource, snapshotId, skipAuditOnAllow) =>
        this.authorizeOrThrow(ctx, action, resource, snapshotId, skipAuditOnAllow),
      recordAudit: (ctx, action, resource, decision, reason, snapshotId) => {
        this.recordAudit(ctx, action, resource, decision, reason, snapshotId);
      },
    };
  }

  async queryMarketData(
    ctx: GatewayCallerContext,
    input: QueryMarketDataInput,
  ): Promise<QueryMarketDataResult> {
    return queryMarketDataForGateway(this.getAgentContextHost(), ctx, input);
  }

  async getAggregatedContext(
    ctx: GatewayCallerContext,
    input: GetAggregatedContextInput,
  ): Promise<AggregatedContextResult> {
    return getAggregatedContextForGateway(this.getAgentContextHost(), ctx, input);
  }

  async screenInstruments(
    ctx: GatewayCallerContext,
    input: ScreenInstrumentsInput,
  ): Promise<ScreenInstrumentsResult> {
    return screenInstrumentsForGateway(this.getAgentContextHost(), ctx, input);
  }

  async listDownloadJobs(ctx: GatewayCallerContext): Promise<readonly DownloadJob[]> {
    this.authorizeOrThrow(ctx, "core.read", "downloads:list");
    return this.dataFoundation.listDownloadJobs ? this.dataFoundation.listDownloadJobs() : [];
  }

  async getDownloadJob(ctx: GatewayCallerContext, jobId: string): Promise<DownloadJob> {
    const normalizedId = typeof jobId === "string" ? jobId.trim() : "";
    const resource = `downloads:get:${normalizedId || "unknown"}`;
    this.authorizeOrThrow(ctx, "core.read", resource, null, true);
    if (!normalizedId) {
      this.denyGate(ctx, "core.read", resource, "BAD_REQUEST", 400, "jobId is required");
    }
    const jobs = this.dataFoundation.listDownloadJobs ? this.dataFoundation.listDownloadJobs() : [];
    const job = jobs.find((j) => j.jobId === normalizedId);
    if (!job) {
      this.denyGate(ctx, "core.read", resource, "NOT_FOUND", 404, `Download job not found: ${normalizedId}`);
    }
    this.recordAudit(ctx, "core.read", resource, "ALLOW", `Read download job ${normalizedId}`);
    return job;
  }

  async enqueueDownloadJob(
    ctx: GatewayCallerContext,
    input: CreateDownloadJobInput,
  ): Promise<DownloadJob> {
    const raw = (input && typeof input === "object" ? input : {}) as Partial<CreateDownloadJobInput>;
    const resource = `downloads:enqueue:${String(raw.instrumentId ?? "unknown")}`;
    this.authorizeOrThrow(ctx, "download.write", resource, null, true);
    const parsed = CreateDownloadJobInputSchema.safeParse(input);
    if (!parsed.success) {
      this.denyGate(ctx, "download.write", resource, "BAD_REQUEST", 400, parsed.error.message);
    }
    if (
      ctx.principal === "EXTERNAL_AGENT" &&
      parsed.data.source !== undefined &&
      parsed.data.source !== "AI"
    ) {
      this.denyGate(
        ctx,
        "download.write",
        resource,
        "FORBIDDEN",
        403,
        `EXTERNAL_AGENT cannot enqueue DownloadJob with source '${parsed.data.source}'; must be AI`,
      );
    }
    const resolvedSource: OutputSource =
      ctx.principal === "EXTERNAL_AGENT" ? "AI" : (parsed.data.source ?? "HUMAN");
    if (!this.dataFoundation.enqueueDownloadJob) {
      this.denyGate(
        ctx,
        "download.write",
        resource,
        "DOWNLOAD_UNAVAILABLE",
        503,
        "DataFoundation does not support background downloads",
      );
    }
    try {
      const job = await this.dataFoundation.enqueueDownloadJob({
        ...parsed.data,
        source: resolvedSource,
      });
      this.recordAudit(
        ctx,
        "download.write",
        resource,
        "ALLOW",
        `Enqueued download job ${job.jobId} for ${job.instrumentId} (${job.rangePreset}, source=${resolveDownloadJobSource(job)})`,
      );
      return job;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.denyGate(ctx, "download.write", resource, "BAD_REQUEST", 400, msg);
    }
  }

  async controlDownloadJob(
    ctx: GatewayCallerContext,
    jobId: string,
    body: { readonly action: "pause" | "resume" | "cancel" },
  ): Promise<DownloadJob> {
    const resource = `downloads:control:${jobId}`;
    const actionName: GatewayAction =
      ctx.principal === "EXTERNAL_AGENT" ? "download.write" : "catalog.write";
    this.authorizeOrThrow(ctx, actionName, resource, null, true);
    const parsed = DownloadControlSchema.safeParse(body);
    if (!parsed.success) {
      this.denyGate(ctx, actionName, resource, "BAD_REQUEST", 400, parsed.error.message);
    }
    if (!this.dataFoundation.controlDownloadJob) {
      this.denyGate(
        ctx,
        actionName,
        resource,
        "DOWNLOAD_UNAVAILABLE",
        503,
        "DataFoundation does not support background downloads",
      );
    }
    if (ctx.principal === "EXTERNAL_AGENT") {
      const existing = (this.dataFoundation.listDownloadJobs?.() ?? []).find(
        (j) => j.jobId === jobId,
      );
      if (!existing) {
        this.denyGate(
          ctx,
          actionName,
          resource,
          "NOT_FOUND",
          404,
          `Download job not found: ${jobId}`,
        );
      }
      const existingSource = resolveDownloadJobSource(existing);
      if (existingSource !== "AI") {
        this.denyGate(
          ctx,
          actionName,
          resource,
          "FORBIDDEN",
          403,
          `EXTERNAL_AGENT cannot control ${existingSource}-initiated download job ${jobId}`,
        );
      }
    }
    const updated = await this.dataFoundation.controlDownloadJob(jobId, parsed.data.action);
    if (!updated) {
      this.denyGate(
        ctx,
        actionName,
        resource,
        "NOT_FOUND",
        404,
        `Download job not found: ${jobId}`,
      );
    }
    this.recordAudit(
      ctx,
      actionName,
      resource,
      "ALLOW",
      `Download job ${jobId} action=${parsed.data.action} -> ${updated.state}`,
    );
    return updated;
  }

  async listLocalDatasets(
    ctx: GatewayCallerContext,
  ): Promise<{ readonly datasets: readonly LocalDatasetSummary[] }> {
    this.authorizeOrThrow(ctx, "core.read", "downloads:datasets");
    const datasets = this.dataFoundation.listLocalDatasets
      ? await this.dataFoundation.listLocalDatasets()
      : [];
    return { datasets };
  }

  async syncLocalDatasets(
    ctx: GatewayCallerContext,
    input?: SyncLocalDatasetsInput,
  ): Promise<IncrementalSyncResult> {
    const raw = (input && typeof input === "object" ? input : {}) as Partial<SyncLocalDatasetsInput>;
    const rawInstrumentId =
      typeof raw.instrumentId === "string" && raw.instrumentId.length > 0
        ? raw.instrumentId
        : undefined;
    const resource = `downloads:sync:${rawInstrumentId ?? "all"}`;
    this.authorizeOrThrow(ctx, "catalog.write", resource, null, true);
    const parsed = SyncLocalDatasetsInputSchema.safeParse(input ?? {});
    if (!parsed.success) {
      this.denyGate(ctx, "catalog.write", resource, "BAD_REQUEST", 400, parsed.error.message);
    }
    if (!this.dataFoundation.syncLocalDatasets) {
      this.denyGate(
        ctx,
        "catalog.write",
        resource,
        "DOWNLOAD_UNAVAILABLE",
        503,
        "DataFoundation does not support incremental dataset sync",
      );
    }
    try {
      const result = await this.dataFoundation.syncLocalDatasets(parsed.data);
      this.recordAudit(
        ctx,
        "catalog.write",
        resource,
        "ALLOW",
        `Incremental dataset sync (${parsed.data.instrumentId ?? "all"}): enqueued=${result.enqueuedJobs.length}, skipped=${result.skippedUpToDate.length}`,
      );
      return result;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.denyGate(ctx, "catalog.write", resource, "BAD_REQUEST", 400, msg);
    }
  }

  async getViewingCacheStats(ctx: GatewayCallerContext): Promise<ViewingCacheStats> {
    this.authorizeOrThrow(ctx, "core.read", "viewing_cache:stats");
    if (this.dataFoundation.getViewingCacheStats) {
      return this.dataFoundation.getViewingCacheStats();
    }
    return {
      instrumentIds: [],
      instrumentCount: 0,
      barCount: 0,
      derivativeCount: 0,
      totalRowCount: 0,
      bytesOnDisk: 0,
      maxRetentionDays: 7,
      maxBarsPerInstrument: 1_000,
    };
  }

  async clearViewingCache(
    ctx: GatewayCallerContext,
    input?: { readonly instrumentId?: string },
  ): Promise<ClearViewingCacheResult> {
    const rawId =
      input && typeof input === "object" && typeof input.instrumentId === "string"
        ? input.instrumentId
        : undefined;
    const trimmed = rawId !== undefined ? rawId.trim() : undefined;
    const resource =
      trimmed && trimmed.length > 0 ? `viewing_cache:clear:${trimmed}` : "viewing_cache:clear:all";
    this.authorizeOrThrow(ctx, "catalog.write", resource, null, true);
    if (rawId !== undefined && trimmed?.length === 0) {
      this.denyGate(
        ctx,
        "catalog.write",
        resource,
        "BAD_REQUEST",
        400,
        "instrumentId must be non-empty when provided",
      );
    }
    if (!this.dataFoundation.clearViewingCache) {
      this.denyGate(
        ctx,
        "catalog.write",
        resource,
        "VIEWING_CACHE_UNAVAILABLE",
        503,
        "DataFoundation does not support viewing cache management",
      );
    }
    const result = await this.dataFoundation.clearViewingCache(trimmed);
    this.recordAudit(
      ctx,
      "catalog.write",
      resource,
      "ALLOW",
      `Cleared viewing cache (${result.clearedRowCount} row(s), instruments=${result.clearedInstrumentIds.length})`,
    );
    return result;
  }

  async deleteArchivedDataset(
    ctx: GatewayCallerContext,
    instrumentId: string,
  ): Promise<DeleteArchivedDatasetResult> {
    const trimmed = typeof instrumentId === "string" ? instrumentId.trim() : "";
    const resource = `archived_dataset:delete:${trimmed || "unknown"}`;
    this.authorizeOrThrow(ctx, "catalog.write", resource, null, true);
    if (!trimmed) {
      this.denyGate(
        ctx,
        "catalog.write",
        resource,
        "BAD_REQUEST",
        400,
        "instrumentId is required",
      );
    }
    if (!this.dataFoundation.deleteArchivedDataset) {
      this.denyGate(
        ctx,
        "catalog.write",
        resource,
        "ARCHIVE_UNAVAILABLE",
        503,
        "DataFoundation does not support archived dataset deletion",
      );
    }
    const result = await this.dataFoundation.deleteArchivedDataset(trimmed);
    if (!result.removed) {
      this.denyGate(
        ctx,
        "catalog.write",
        resource,
        "NOT_FOUND",
        404,
        `Archived dataset not found: ${trimmed}`,
      );
    }
    this.recordAudit(
      ctx,
      "catalog.write",
      resource,
      "ALLOW",
      `Deleted archived dataset ${trimmed} (partitions=${result.deletedColdPartitions}, files=${result.deletedColdFiles}, hotRows=${result.deletedHotRows}, freedBytes=${result.freedBytesOnDisk})`,
    );
    return result;
  }

  async listAuditRecords(
    ctx: GatewayCallerContext,
    filter?: AuditListFilter,
  ): Promise<readonly AuditRecord[]> {
    this.authorizeOrThrow(ctx, "core.read", "audit:list");
    return this.store.listAuditRecords(filter);
  }

  /** Reads current SystemHealthSummary for the unauthenticated `/health` probe without creating audit records. */
  peekSystemHealthSummary(): SystemHealthSummary {
    return this.healthReader.getSummary();
  }

  /** Reads per-instrument health status (used internally by MCP/context tools after authz). */
  getInstrumentHealthSnapshot(instrumentId: string): InstrumentHealthStatus {
    return this.healthReader.getInstrumentHealth(instrumentId);
  }

  /** Reads current SystemTradingMode snapshot (used internally by MCP health tools/resources after authz). */
  getTradingModeSnapshot(): SystemTradingMode {
    return this.core.executionSeam.mode;
  }

  async getSystemHealth(ctx: GatewayCallerContext): Promise<SystemHealthSummary> {
    this.authorizeOrThrow(ctx, "core.read", "system:health");
    return this.healthReader.getSummary();
  }

  async listSystemAnomalies(
    ctx: GatewayCallerContext,
    filter?: AnomalyListFilter,
  ): Promise<readonly SystemAnomalyRecord[]> {
    const resource = "system:anomalies";
    this.authorizeOrThrow(ctx, "core.read", resource, null, true);
    let parsedFilter: AnomalyListFilter | undefined;
    if (filter !== undefined) {
      const parsed = AnomalyListFilterSchema.safeParse(filter);
      if (!parsed.success) {
        this.denyGate(ctx, "core.read", resource, "BAD_REQUEST", 400, parsed.error.message);
      }
      parsedFilter = parsed.data;
    }
    const anomalies = this.healthReader.listAnomalies(parsedFilter);
    this.recordAudit(
      ctx,
      "core.read",
      resource,
      "ALLOW",
      `Listed ${anomalies.length} system anomaly record(s)`,
    );
    return anomalies;
  }

  async getSystemState(
    ctx: GatewayCallerContext,
  ): Promise<{ readonly mode: SystemTradingMode; readonly tsUtc: number }> {
    this.authorizeOrThrow(ctx, "core.read", "system:state");
    return {
      mode: this.core.executionSeam.mode,
      tsUtc: this.now(),
    };
  }

  async getSystemModeIntervals(
    ctx: GatewayCallerContext,
    query: { readonly fromTs?: number; readonly toTs?: number } = {},
  ): Promise<readonly SystemTradingModeInterval[]> {
    const resource = "system:mode_history";
    this.authorizeOrThrow(ctx, "core.read", resource, null, true);

    const toTs = query.toTs ?? this.now();
    const fromTs = query.fromTs ?? 0;

    if (!Number.isSafeInteger(fromTs) || fromTs < 0) {
      this.denyGate(
        ctx,
        "core.read",
        resource,
        "BAD_REQUEST",
        400,
        "Query parameter 'fromTs' must be a non-negative integer",
      );
    }
    if (!Number.isSafeInteger(toTs) || toTs < 0) {
      this.denyGate(
        ctx,
        "core.read",
        resource,
        "BAD_REQUEST",
        400,
        "Query parameter 'toTs' must be a non-negative integer",
      );
    }
    if (toTs < fromTs) {
      this.denyGate(
        ctx,
        "core.read",
        resource,
        "BAD_REQUEST",
        400,
        "Query parameter 'toTs' must be greater than or equal to 'fromTs'",
      );
    }

    const intervals: readonly SystemTradingModeInterval[] = this.core.getSystemModeIntervals
      ? await this.core.getSystemModeIntervals({ fromTs, toTs })
      : [
          {
            mode: this.core.executionSeam.mode,
            startTs: fromTs,
            endTs: toTs,
            reason: "Current system mode (no transition history)",
            actorId: "system",
          },
        ];

    this.recordAudit(
      ctx,
      "core.read",
      resource,
      "ALLOW",
      `Queried ${intervals.length} system trading mode interval(s) for [${fromTs}, ${toTs}]`,
    );
    return intervals;
  }

  /** Authorizes read-only external-agent activity polling without flooding ALLOW audits. */
  authorizeExternalAgentActivityRead(ctx: GatewayCallerContext): void {
    this.authorizeOrThrow(ctx, "core.read", "system:external_agent_activity", null, true);
  }

  /** Authorizes HUMAN-only access to the external-agent connection & credential summary. */
  authorizeExternalAgentConnectRead(ctx: GatewayCallerContext): void {
    const resource = "system:external_agent_connect";
    if (ctx.principal !== "HUMAN") {
      this.denyGate(
        ctx,
        "core.read",
        resource,
        "FORBIDDEN",
        403,
        `Principal ${ctx.principal} is not permitted to read external-agent credentials`,
      );
    }
    this.authorizeOrThrow(ctx, "core.read", resource);
  }

  /** Authorizes HUMAN-only rotation of the persisted EXTERNAL_AGENT credential. */
  authorizeExternalAgentTokenRotate(ctx: GatewayCallerContext): void {
    const resource = "credential:external_agent";
    this.authorizeOrThrow(ctx, "catalog.write", resource, null, true);
    this.recordAudit(
      ctx,
      "catalog.write",
      resource,
      "ALLOW",
      `Human ${ctx.actorId} rotated EXTERNAL_AGENT credential`,
    );
  }

  /** Reads the latest recorded ALLOW audit for EXTERNAL_AGENT without writing an audit entry. */
  peekLatestExternalAgentActivity(): { readonly tsUtc: number; readonly actor: string } | null {
    const [latest] = this.store.listAuditRecords({
      principal: "EXTERNAL_AGENT",
      decision: "ALLOW",
      limit: 1,
    });
    if (!latest) return null;
    const reportedMatch = /\[reportedActor=([^\]]+)\]/.exec(latest.reason);
    const actor = reportedMatch?.[1]?.trim() || latest.actorId;
    return {
      tsUtc: latest.tsUtc,
      actor,
    };
  }

  async triggerLatchingStop(
    ctx: GatewayCallerContext,
    reason: string,
  ): Promise<{ readonly mode: SystemTradingMode }> {
    const resource = "system:latching_stop";
    this.authorizeOrThrow(ctx, "stop.latch", resource, null, true);
    if (!reason || reason.trim().length === 0) {
      this.denyGate(
        ctx,
        "stop.latch",
        resource,
        "BAD_REQUEST",
        400,
        "triggerLatchingStop requires a non-empty reason",
      );
    }
    await this.core.executionSeam.triggerLatchingStop(reason.trim(), ctx.actorId);
    this.recordAudit(
      ctx,
      "stop.latch",
      resource,
      "ALLOW",
      `Latched stop: ${reason.trim()}`,
    );
    return { mode: this.core.executionSeam.mode };
  }

  async releaseLatchingStop(
    ctx: GatewayCallerContext,
  ): Promise<{ readonly mode: SystemTradingMode }> {
    const resource = "system:latching_stop";
    this.authorizeOrThrow(ctx, "stop.release", resource, null, true);
    try {
      await this.core.executionSeam.releaseLatchingStop(ctx.actorId, ctx.principal);
      this.recordAudit(
        ctx,
        "stop.release",
        resource,
        "ALLOW",
        `Human ${ctx.actorId} released latching stop`,
      );
      return { mode: this.core.executionSeam.mode };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.denyGate(ctx, "stop.release", resource, "FORBIDDEN", 403, msg);
    }
  }

  private async checkTradePlanPrice(
    ctx: GatewayCallerContext,
    input: {
      action: "trade_plan.approve" | "paper_agent.execute";
      resource: string;
      plan: TradePlanPayload;
      snapshot: EvidenceSnapshot | null;
      snapshotId: string;
      reviewedTs: number;
      acknowledgeStale?: boolean;
    },
  ): Promise<DecimalStr> {
    const { action, resource, plan, snapshot, snapshotId, reviewedTs } = input;
    const isMarket = plan.entryType === "MARKET";
    const snapshotPrice = snapshot?.view?.bars.at(-1)?.close;
    // LIMIT, POST_ONLY, and STOP_MARKET use entryPrice for sizing and matching only.
    const referencePrice = isMarket ? plan.entryPrice ?? snapshotPrice : snapshotPrice;
    const ref = referencePrice ? new Decimal(referencePrice) : undefined;
    if (!ref || ref.lte(0)) {
      this.denyGate(
        ctx,
        action,
        resource,
        "SNAPSHOT_INVALID",
        400,
        `Cannot check ${plan.entryType} price drift without a positive reference price`,
        snapshotId,
      );
    }

    const snapshotBar = snapshot?.view?.bars.at(-1);
    const snapshotCutoffTs = snapshot
      ? Math.max(
          snapshot.cutoffTs,
          snapshotBar ? barCloseTs(snapshotBar.tsEvent, snapshot.timeframe) : 0,
        )
      : undefined;
    const latestPrice = await this.resolveCurrentExecutionPrice(
      plan.instrumentId,
      reviewedTs,
      isMarket ? snapshot?.timeframe : "1m",
      snapshotCutoffTs,
    );
    const latest = latestPrice ? new Decimal(latestPrice) : undefined;
    if (!latestPrice || !latest || latest.lte(0)) {
      this.denyGate(
        ctx,
        action,
        resource,
        "NO_MARKET_PRICE",
        422,
        `No current market price available for ${plan.instrumentId}`,
        snapshotId,
      );
    }

    const driftBps = latest.minus(ref).abs().dividedBy(ref).times(10_000);
    const maxPriceDriftBps = plan.maxPriceDriftBps ?? 50;
    const acknowledged = action === "trade_plan.approve" && input.acknowledgeStale;
    if (driftBps.gt(maxPriceDriftBps) && !acknowledged) {
      this.denyGate(
        ctx,
        action,
        resource,
        "DRAFT_STALE",
        409,
        `DRAFT_STALE: market price ${latestPrice} drifted ${driftBps.toFixed(2)} bps from reference ${referencePrice} (limit ${maxPriceDriftBps} bps)`,
        snapshotId,
        { latestPrice, referencePrice, driftBps: driftBps.toFixed(2), maxPriceDriftBps },
      );
    }
    return latestPrice;
  }

  private async resolveCurrentExecutionPrice(
    instrumentId: string,
    asOfTs: number,
    timeframe: Timeframe = "1m",
    snapshotCutoffTs?: number,
  ): Promise<DecimalStr | undefined> {
    type ExecutionPriceCandidate = {
      readonly price: DecimalStr;
      readonly effectiveEventTs: number;
    };
    const isFreshTs = (ts: number): boolean => {
      const ageMs = asOfTs - ts;
      return ageMs >= 0 && ageMs <= MAX_EXECUTION_QUOTE_AGE_MS;
    };
    const toValidCandidate = (
      price: DecimalStr,
      effectiveEventTs: number,
    ): ExecutionPriceCandidate | undefined => {
      if (snapshotCutoffTs !== undefined && effectiveEventTs <= snapshotCutoffTs) {
        return undefined;
      }
      if (!isFreshTs(effectiveEventTs)) {
        return undefined;
      }
      try {
        return new Decimal(price).gt(0) ? { price, effectiveEventTs } : undefined;
      } catch {
        return undefined;
      }
    };
    const pickNewer = (
      current: ExecutionPriceCandidate | undefined,
      candidate: ExecutionPriceCandidate | undefined,
    ): ExecutionPriceCandidate | undefined => {
      if (!candidate) return current;
      if (!current || candidate.effectiveEventTs > current.effectiveEventTs) {
        return candidate;
      }
      return current;
    };

    let best: ExecutionPriceCandidate | undefined;
    const quote = this.core.executionSeam.getLatestIndependentQuote?.(instrumentId);
    if (quote && quote.tsAvailable >= 0 && isFreshTs(quote.tsAvailable)) {
      const quoteEventTs =
        quote.source === "bar_close"
          ? quote.tsEvent !== undefined && quote.tsEvent >= 0 && quote.timeframe !== undefined
            ? barCloseTs(quote.tsEvent, quote.timeframe)
            : undefined
          : quote.tsEvent !== undefined && quote.tsEvent >= 0
            ? quote.tsEvent
            : undefined;
      if (quoteEventTs !== undefined) {
        best = pickNewer(best, toValidCandidate(quote.price, quoteEventTs));
      }
    }

    const readFreshPitBarCandidate = async (
      tf: Timeframe,
    ): Promise<ExecutionPriceCandidate | undefined> => {
      try {
        const pit = await this.dataFoundation.queryPit({
          instrumentId,
          timeframe: tf,
          cutoffTs: asOfTs,
          limitBars: 1,
          includeDerivatives: false,
        });
        const bar = pit.bars.at(-1);
        if (!bar || !bar.isClosed || bar.tsEvent < 0 || bar.tsAvailable < 0) return undefined;
        if (!isFreshTs(bar.tsAvailable)) return undefined;
        return toValidCandidate(bar.close, barCloseTs(bar.tsEvent, tf));
      } catch {
        return undefined;
      }
    };

    best = pickNewer(best, await readFreshPitBarCandidate("1m"));
    if (best !== undefined) {
      return best.price;
    }
    if (timeframe !== "1m") {
      best = await readFreshPitBarCandidate(timeframe);
    }
    return best?.price;
  }

  private requireExecutionSeamCapability<K extends keyof DeterministicCore["executionSeam"]>(
    ctx: GatewayCallerContext,
    action: GatewayAction,
    resource: string,
    cap: K,
  ): NonNullable<DeterministicCore["executionSeam"][K]> {
    const fn = this.core.executionSeam[cap];
    if (typeof fn !== "function") {
      this.denyGate(
        ctx,
        action,
        resource,
        "EXECUTION_UNAVAILABLE",
        503,
        `Execution capability '${String(cap)}' is not enabled on current ExecutionSeam`,
      );
    }
    return fn as NonNullable<DeterministicCore["executionSeam"][K]>;
  }

  async previewSizing(
    ctx: GatewayCallerContext,
    request: SizingPreviewRequest,
  ): Promise<SizingDecision> {
    const raw = (request && typeof request === "object"
      ? request
      : {}) as Partial<SizingPreviewRequest>;
    const resource = `execution:sizing:${String(raw.instrumentId ?? "unknown")}`;
    this.authorizeOrThrow(ctx, "execution.read", resource, null, true);

    const parsed = SizingPreviewRequestSchema.safeParse(request);
    if (!parsed.success) {
      this.denyGate(ctx, "execution.read", resource, "BAD_REQUEST", 400, parsed.error.message);
    }
    const fn = this.requireExecutionSeamCapability(ctx, "execution.read", resource, "previewSizing");
    if (ctx.principal === "EXTERNAL_AGENT") {
      await this.assertExternalAgentEntryHealthAllowed(
        ctx,
        "execution.read",
        resource,
        parsed.data.instrumentId,
        null,
      );
    }
    try {
      const plan = parsed.data.plan;
      if (plan) {
        if (ctx.principal !== "HUMAN" || plan.instrumentId !== parsed.data.instrumentId ||
            (plan.subAccountId ?? "paper-default") !== (parsed.data.subAccountId ?? "paper-default")) {
          throw new Error("Invalid plan preview scope");
        }
        const draft = plan.draftId ? this.store.getDraft(plan.draftId) : null;
        if (plan.draftId && (!draft || draft.status !== "PENDING_REVIEW" || draft.instrumentId !== plan.instrumentId))
          throw new Error("DRAFT_STALE");
        if (plan.validUntilTs <= this.now()) throw new Error("DRAFT_EXPIRED");
        const snapshot = draft ? await this.dataFoundation.getEvidenceSnapshot(draft.snapshotId) : null;
        const bar = snapshot?.view?.bars.at(-1);
        const cutoff = snapshot && Math.max(snapshot.cutoffTs, bar ? barCloseTs(bar.tsEvent, snapshot.timeframe) : 0);
        const marketPrice = await this.resolveCurrentExecutionPrice(plan.instrumentId, this.now(),
          plan.entryType === "MARKET" ? snapshot?.timeframe : "1m", cutoff ?? undefined);
        if (!marketPrice) throw new Error("NO_MARKET_PRICE");
        const verdict = await this.core.executionSeam.evaluateRisk({
          plan, principal: ctx.principal, marketPrice, allowResize: true, createPendingReserve: false,
        });
        if (!("sizing" in verdict) || !verdict.sizing) throw new Error("reason" in verdict ? verdict.reason : verdict.status);
        return { ...verdict.sizing, ...(!verdict.approvedPlan ? { denial: verdict.reason, denialCode: verdict.code } : {}) };
      }
      const decision = await fn.call(this.core.executionSeam, parsed.data);
      this.recordAudit(
        ctx,
        "execution.read",
        resource,
        "ALLOW",
        `Previewed sizing for ${parsed.data.instrumentId} (${parsed.data.sizingMode}, qty=${decision.qty})`,
      );
      return decision;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.denyGate(ctx, "execution.read", resource, "BAD_REQUEST", 400, msg);
    }
  }

  async interveneExecution(
    ctx: GatewayCallerContext,
    input: ExecutionIntervention,
  ): Promise<ExecutionInterventionReceipt> {
    const raw = (input && typeof input === "object"
      ? input
      : {}) as Partial<ExecutionIntervention>;
    const resource = `execution:round:${String(raw.roundId ?? "unknown")}:intervene`;
    this.authorizeOrThrow(ctx, "execution.intervene", resource, null, true);

    const parsed = ExecutionInterventionSchema.safeParse(input);
    if (!parsed.success) {
      this.denyGate(
        ctx,
        "execution.intervene",
        resource,
        "BAD_REQUEST",
        400,
        parsed.error.message,
      );
    }

    const fn = this.requireExecutionSeamCapability(ctx, "execution.intervene", resource, "intervene");
    let receipt: ExecutionInterventionReceipt;
    try {
      receipt = await fn.call(this.core.executionSeam, parsed.data);
    } catch (error) {
      this.recordUnexpectedFailureAudit(ctx, "execution.intervene", resource, error);
      throw error;
    }
    if (receipt.status === "COMMAND_STALE") {
      this.denyGate(
        ctx,
        "execution.intervene",
        resource,
        "COMMAND_STALE",
        409,
        receipt.message,
        null,
        receipt,
      );
    }
    if (receipt.status === "REJECTED") {
      this.denyGate(
        ctx,
        "execution.intervene",
        resource,
        "INTERVENTION_REJECTED",
        422,
        receipt.message,
        null,
        receipt,
      );
    }
    this.recordAudit(
      ctx,
      "execution.intervene",
      resource,
      "ALLOW",
      `Execution intervention ${parsed.data.kind} (${parsed.data.commandId}) -> ${receipt.status}`,
    );
    return receipt;
  }

  async intervenePaperPosition(
    ctx: GatewayCallerContext,
    input: {
      readonly commandId: string;
      readonly subAccountId?: string;
      readonly roundId: string;
      readonly kind: AutonomousInterventionKind;
      readonly basedOnLedgerSeq?: number;
      readonly newStopLossPrice?: DecimalStr;
      readonly reduceRatioPct?: DecimalStr;
      readonly reason?: string;
    },
  ): Promise<ExecutionInterventionReceipt> {
    const raw = (input && typeof input === "object" ? input : {}) as {
      readonly roundId?: unknown;
      readonly kind?: unknown;
    };
    const resource = `paper_agent:round:${String(raw.roundId ?? "unknown")}:intervene`;
    this.authorizeOrThrow(ctx, "paper_agent.intervene", resource, null, true);

    const parsedKind = AutonomousInterventionKindSchema.safeParse(raw.kind);
    if (!parsedKind.success) {
      this.denyGate(
        ctx,
        "paper_agent.intervene",
        resource,
        "FORBIDDEN_AUTONOMOUS_INTERVENTION",
        403,
        `FORBIDDEN_AUTONOMOUS_INTERVENTION: autonomous paper intervention only allows ${AUTONOMOUS_INTERVENTION_KINDS.join(", ")} (got '${String(raw.kind)}')`,
      );
    }

    const roundId = typeof input?.roundId === "string" ? input.roundId.trim() : "";
    if (!roundId) {
      this.denyGate(ctx, "paper_agent.intervene", resource, "BAD_REQUEST", 400, "roundId is required");
    }

    const listRoundsFn = this.requireExecutionSeamCapability(
      ctx,
      "paper_agent.intervene",
      resource,
      "listRounds",
    );
    const listSubAccountsFn = this.requireExecutionSeamCapability(
      ctx,
      "paper_agent.intervene",
      resource,
      "listSubAccounts",
    );
    const interveneFn = this.requireExecutionSeamCapability(
      ctx,
      "paper_agent.intervene",
      resource,
      "intervene",
    );

    const rounds = await listRoundsFn.call(this.core.executionSeam);
    const round = rounds.find((r) => r.roundId === roundId);
    if (!round) {
      this.denyGate(
        ctx,
        "paper_agent.intervene",
        resource,
        "NOT_FOUND",
        404,
        `PositionRound not found: ${roundId}`,
      );
    }
    if (input.subAccountId && round.subAccountId !== input.subAccountId) {
      this.denyGate(
        ctx,
        "paper_agent.intervene",
        resource,
        "ROUND_SUB_ACCOUNT_MISMATCH",
        403,
        `Round ${round.roundId} belongs to ${round.subAccountId}, not ${input.subAccountId}`,
      );
    }

    const subAccounts = await listSubAccountsFn.call(this.core.executionSeam);
    const subAccount = subAccounts.find((s) => s.subAccountId === round.subAccountId);
    if (
      !subAccount ||
      subAccount.mode !== "paper" ||
      resolveSubAccountAutonomyMode(subAccount) !== "PAPER_AUTONOMOUS"
    ) {
      this.denyGate(
        ctx,
        "paper_agent.intervene",
        resource,
        "PAPER_AUTONOMY_REQUIRED",
        403,
        `PAPER_AUTONOMY_REQUIRED: sub-account ${round.subAccountId} must be paper with agentAutonomyMode='PAPER_AUTONOMOUS'`,
      );
    }

    const currentLedgerSeq = await this.core.executionSeam.getLedgerSeq?.(subAccount.subAccountId);
    const basedOnLedgerSeq =
      input.basedOnLedgerSeq ?? Math.max(round.ledgerSeq, currentLedgerSeq ?? round.ledgerSeq);

    const interventionCandidate: ExecutionIntervention = {
      commandId: input.commandId,
      subAccountId: subAccount.subAccountId,
      roundId: round.roundId,
      kind: parsedKind.data,
      basedOnLedgerSeq,
      ...(input.newStopLossPrice !== undefined ? { newStopLossPrice: input.newStopLossPrice } : {}),
      ...(input.reduceRatioPct !== undefined ? { reduceRatioPct: input.reduceRatioPct } : {}),
      humanConfirmedRiskIncrease: false,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      actorId: ctx.actorId,
      tsUtc: this.now(),
    };

    const parsed = ExecutionInterventionSchema.safeParse(interventionCandidate);
    if (!parsed.success) {
      this.denyGate(
        ctx,
        "paper_agent.intervene",
        resource,
        "BAD_REQUEST",
        400,
        parsed.error.message,
      );
    }

    let receipt: ExecutionInterventionReceipt;
    try {
      receipt = await interveneFn.call(this.core.executionSeam, parsed.data, {
        principal: ctx.principal,
      });
    } catch (error) {
      this.recordUnexpectedFailureAudit(ctx, "paper_agent.intervene", resource, error);
      throw error;
    }
    if (receipt.status === "COMMAND_STALE") {
      this.denyGate(
        ctx,
        "paper_agent.intervene",
        resource,
        "COMMAND_STALE",
        409,
        receipt.message,
        null,
        receipt,
      );
    }
    if (receipt.status === "REJECTED") {
      this.denyGate(
        ctx,
        "paper_agent.intervene",
        resource,
        "INTERVENTION_REJECTED",
        422,
        receipt.message,
        null,
        receipt,
      );
    }

    this.recordAudit(
      ctx,
      "paper_agent.intervene",
      resource,
      "ALLOW",
      `Autonomous paper intervention ${parsed.data.kind} (${parsed.data.commandId}) -> ${receipt.status}`,
    );
    this.appendInternalConclusion(ctx, {
      analysisId: round.roundId,
      source: ctx.principal === "EXTERNAL_AGENT" ? "AI" : "HUMAN",
      scopeKind: "single_instrument",
      verdict: "action_executed",
      analysisMode: "LIVE",
      instrumentIds: [round.instrumentId],
      title: `Position intervention: ${parsed.data.kind}`,
      summary:
        parsed.data.reason?.trim() ||
        `Autonomous paper intervention ${parsed.data.kind} -> ${receipt.status}: ${receipt.message}`,
      ...(parsed.data.reason?.trim() ? { rationale: parsed.data.reason.trim() } : {}),
      evidenceRefs: [`round:${round.roundId}`, `command:${parsed.data.commandId}`],
      roundId: round.roundId,
    });
    return receipt;
  }

  async setTradingMode(
    ctx: GatewayCallerContext,
    mode: SystemTradingMode,
    reason: string,
  ): Promise<{ readonly mode: SystemTradingMode }> {
    const resource = `system:mode:${String(mode)}`;
    this.authorizeOrThrow(ctx, "execution.mode.set", resource, null, true);

    const parsedMode = SystemTradingModeSchema.safeParse(mode);
    if (!parsedMode.success) {
      this.denyGate(
        ctx,
        "execution.mode.set",
        resource,
        "BAD_REQUEST",
        400,
        parsedMode.error.message,
      );
    }
    if (typeof reason !== "string" || reason.trim().length === 0) {
      this.denyGate(
        ctx,
        "execution.mode.set",
        resource,
        "BAD_REQUEST",
        400,
        "setTradingMode requires a non-empty reason",
      );
    }

    const fn = this.requireExecutionSeamCapability(ctx, "execution.mode.set", resource, "setMode");
    try {
      const updatedMode = await fn.call(
        this.core.executionSeam,
        parsedMode.data,
        ctx.actorId,
        reason.trim(),
        ctx.principal,
      );
      this.recordAudit(
        ctx,
        "execution.mode.set",
        resource,
        "ALLOW",
        `Changed trading mode to ${updatedMode}: ${reason.trim()}`,
      );
      return { mode: updatedMode };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const statusCode = /LATCHED_STOP|FORBIDDEN/i.test(msg) ? 403 : 400;
      const code = statusCode === 403 ? "FORBIDDEN" : "BAD_REQUEST";
      this.denyGate(ctx, "execution.mode.set", resource, code, statusCode, msg);
    }
  }

  async listSubAccounts(ctx: GatewayCallerContext): Promise<readonly SubAccountConfig[]> {
    const resource = "execution:accounts";
    this.authorizeOrThrow(ctx, "execution.read", resource);
    const fn = this.requireExecutionSeamCapability(ctx, "execution.read", resource, "listSubAccounts");
    return fn.call(this.core.executionSeam);
  }

  async upsertSubAccount(
    ctx: GatewayCallerContext,
    configInput: SubAccountConfig,
  ): Promise<SubAccountConfig> {
    const raw = (configInput && typeof configInput === "object"
      ? configInput
      : {}) as Partial<SubAccountConfig>;
    const resource = `execution:account:${String(raw.subAccountId ?? "unknown")}`;
    this.authorizeOrThrow(ctx, "execution.account.write", resource, null, true);

    const parsed = SubAccountConfigSchema.safeParse(configInput);
    if (!parsed.success) {
      this.denyGate(
        ctx,
        "execution.account.write",
        resource,
        "BAD_REQUEST",
        400,
        parsed.error.message,
      );
    }
    const fn = this.requireExecutionSeamCapability(
      ctx,
      "execution.account.write",
      resource,
      "upsertSubAccount",
    );
    let saved: SubAccountConfig;
    try {
      saved = await fn.call(this.core.executionSeam, parsed.data);
    } catch (error) {
      this.recordUnexpectedFailureAudit(ctx, "execution.account.write", resource, error);
      throw error;
    }
    this.recordAudit(
      ctx,
      "execution.account.write",
      resource,
      "ALLOW",
      `Upserted sub-account ${saved.subAccountId} (${saved.mode}, ${saved.venue})`,
    );
    return saved;
  }

  async getAccountSummary(
    ctx: GatewayCallerContext,
    subAccountId?: string,
  ): Promise<SubAccountSummary> {
    const targetId = subAccountId?.trim() || "paper-default";
    const resource = `execution:account:${targetId}:summary`;
    this.authorizeOrThrow(ctx, "execution.read", resource);
    const fn = this.requireExecutionSeamCapability(
      ctx,
      "execution.read",
      resource,
      "getAccountSummary",
    );
    const summary = await fn.call(this.core.executionSeam, targetId);
    if (!summary) {
      this.denyGate(
        ctx,
        "execution.read",
        resource,
        "NOT_FOUND",
        404,
        `Sub-account not found: ${targetId}`,
      );
    }
    return summary;
  }

  async listExecutionRounds(
    ctx: GatewayCallerContext,
    filter?: {
      readonly subAccountId?: string;
      readonly instrumentId?: string;
      readonly activeOnly?: boolean;
    },
  ): Promise<readonly PositionRound[]> {
    const resource = `execution:rounds:${filter?.subAccountId ?? "all"}`;
    this.authorizeOrThrow(ctx, "execution.read", resource);
    const fn = this.requireExecutionSeamCapability(ctx, "execution.read", resource, "listRounds");
    return fn.call(this.core.executionSeam, filter);
  }

  async listExecutionOrders(
    ctx: GatewayCallerContext,
    filter?: {
      readonly subAccountId?: string;
      readonly roundId?: string;
      readonly limit?: number;
    },
  ): Promise<readonly ExecutionOrder[]> {
    const resource = `execution:orders:${filter?.subAccountId ?? "all"}`;
    this.authorizeOrThrow(ctx, "execution.read", resource);
    const fn = this.requireExecutionSeamCapability(ctx, "execution.read", resource, "listOrders");
    return fn.call(this.core.executionSeam, filter);
  }

  async listExecutionFills(
    ctx: GatewayCallerContext,
    filter?: {
      readonly subAccountId?: string;
      readonly roundId?: string;
      readonly limit?: number;
    },
  ): Promise<readonly ExecutionFill[]> {
    const resource = `execution:fills:${filter?.subAccountId ?? "all"}`;
    this.authorizeOrThrow(ctx, "execution.read", resource);
    const fn = this.requireExecutionSeamCapability(ctx, "execution.read", resource, "listFills");
    return fn.call(this.core.executionSeam, filter);
  }

  async listLedgerTransfers(
    ctx: GatewayCallerContext,
    filter?: {
      readonly subAccountId?: string;
      readonly roundId?: string;
      readonly limit?: number;
    },
  ): Promise<readonly LedgerTransfer[]> {
    const resource = `execution:ledger:${filter?.subAccountId ?? "all"}`;
    this.authorizeOrThrow(ctx, "execution.read", resource);
    const fn = this.requireExecutionSeamCapability(
      ctx,
      "execution.read",
      resource,
      "listLedgerTransfers",
    );
    return fn.call(this.core.executionSeam, filter);
  }

  async listTradeJournal(
    ctx: GatewayCallerContext,
    filter?: {
      readonly subAccountId?: string;
      readonly limit?: number;
    },
  ): Promise<readonly TradeJournalEntry[]> {
    const resource = `execution:journal:${filter?.subAccountId ?? "all"}`;
    this.authorizeOrThrow(ctx, "execution.read", resource);
    const fn = this.requireExecutionSeamCapability(
      ctx,
      "execution.read",
      resource,
      "listJournalEntries",
    );
    return fn.call(this.core.executionSeam, filter);
  }

  async getTradeJournalSummary(
    ctx: GatewayCallerContext,
    subAccountId?: string,
  ): Promise<TradeJournalSummary> {
    const resource = `execution:journal:${subAccountId ?? "all"}:summary`;
    this.authorizeOrThrow(ctx, "execution.read", resource);
    const fn = this.requireExecutionSeamCapability(
      ctx,
      "execution.read",
      resource,
      "getJournalSummary",
    );
    return fn.call(this.core.executionSeam, subAccountId);
  }

  async reconcileExecutionVenue(
    ctx: GatewayCallerContext,
    subAccountId?: string,
  ): Promise<unknown> {
    const resource = `execution:reconcile:${subAccountId ?? "all"}`;
    this.authorizeOrThrow(ctx, "execution.reconcile", resource, null, true);
    let result: unknown;
    try {
      result = await this.core.executionSeam.reconcileWithVenue(subAccountId);
    } catch (error) {
      this.recordUnexpectedFailureAudit(ctx, "execution.reconcile", resource, error);
      throw error;
    }
    this.recordAudit(
      ctx,
      "execution.reconcile",
      resource,
      "ALLOW",
      `Triggered execution reconciliation (${subAccountId ?? "all"})`,
    );
    return result;
  }

  async listReconciliationReports(
    ctx: GatewayCallerContext,
    subAccountId?: string,
    limit?: number,
  ): Promise<readonly ReconciliationReport[]> {
    const resource = `execution:reconciliation-reports:${subAccountId ?? "all"}`;
    this.authorizeOrThrow(ctx, "execution.read", resource);
    const fn = this.requireExecutionSeamCapability(
      ctx,
      "execution.read",
      resource,
      "listReconciliationReports",
    );
    return fn.call(this.core.executionSeam, subAccountId, limit);
  }

  async submitBacktestJob(
    ctx: GatewayCallerContext,
    request: BacktestRequest,
  ): Promise<BacktestJobRecord> {
    const raw = (request && typeof request === "object" ? request : {}) as Partial<BacktestRequest>;
    const resource = `research:backtest:${String(raw.instrumentId ?? "unknown")}:${String(raw.timeframe ?? "unknown")}`;
    this.authorizeOrThrow(ctx, "research.backtest", resource, null, true);

    const parsed = BacktestRequestSchema.safeParse(request);
    if (!parsed.success) {
      this.denyGate(ctx, "research.backtest", resource, "BAD_REQUEST", 400, parsed.error.message);
    }
    if (!this.dataFoundation.instruments.get(parsed.data.instrumentId)) {
      this.denyGate(
        ctx,
        "research.backtest",
        resource,
        "UNKNOWN_INSTRUMENT",
        404,
        `Unknown instrumentId: ${parsed.data.instrumentId}`,
      );
    }
    if (parsed.data.endTs < parsed.data.startTs) {
      this.denyGate(ctx, "research.backtest", resource, "BAD_REQUEST", 400, "endTs must be >= startTs");
    }

    try {
      const job = this.researchJobManager.submitBacktestJob(parsed.data);
      this.recordAudit(
        ctx,
        "research.backtest",
        `research:backtest:${job.jobId}`,
        "ALLOW",
        `Submitted backtest job ${job.jobId} on ${parsed.data.instrumentId} (${parsed.data.timeframe})`,
      );
      return job;
    } catch (error) {
      if (error instanceof BacktestCancelledError) {
        this.denyGate(ctx, "research.backtest", resource, "CANCELLED", 409, error.message);
      }
      const msg = error instanceof Error ? error.message : String(error);
      this.denyGate(ctx, "research.backtest", resource, "BACKTEST_SUBMIT_FAILED", 500, msg);
    }
  }

  async listBacktestJobs(
    ctx: GatewayCallerContext,
    limit?: number,
  ): Promise<readonly BacktestJobSummary[]> {
    this.authorizeOrThrow(ctx, "research.backtest", "research:backtests");
    return this.researchJobManager.listBacktestJobs(limit);
  }

  async getBacktestJob(ctx: GatewayCallerContext, jobId: string): Promise<BacktestJobRecord> {
    const normalizedId = typeof jobId === "string" ? jobId.trim() : "";
    const resource = `research:backtest:${normalizedId || "unknown"}`;
    this.authorizeOrThrow(ctx, "research.backtest", resource, null, true);
    if (!normalizedId) {
      this.denyGate(ctx, "research.backtest", resource, "BAD_REQUEST", 400, "jobId is required");
    }
    const job = this.researchJobManager.getBacktestJob(normalizedId);
    if (!job) {
      this.denyGate(
        ctx,
        "research.backtest",
        resource,
        "NOT_FOUND",
        404,
        `Backtest job not found: ${normalizedId}`,
      );
    }
    this.recordAudit(
      ctx,
      "research.backtest",
      resource,
      "ALLOW",
      `Read backtest job ${normalizedId} (${job.status})`,
    );
    return job;
  }

  async cancelBacktestJob(ctx: GatewayCallerContext, jobId: string): Promise<BacktestJobRecord> {
    const normalizedId = typeof jobId === "string" ? jobId.trim() : "";
    const resource = `research:backtest:${normalizedId || "unknown"}`;
    this.authorizeOrThrow(ctx, "research.backtest", resource, null, true);
    if (!normalizedId) {
      this.denyGate(ctx, "research.backtest", resource, "BAD_REQUEST", 400, "jobId is required");
    }
    const job = this.researchJobManager.cancelBacktestJob(normalizedId);
    if (!job) {
      this.denyGate(
        ctx,
        "research.backtest",
        resource,
        "NOT_FOUND",
        404,
        `Backtest job not found: ${normalizedId}`,
      );
    }
    this.recordAudit(
      ctx,
      "research.backtest",
      resource,
      "ALLOW",
      `Cancelled backtest job ${normalizedId} (${job.status})`,
    );
    return job;
  }

  isAgentReplaySessionAnonymized(sessionId: string): boolean {
    const normalizedId = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!normalizedId) return false;
    try {
      return this.agentReplayManager.getSession(normalizedId).anonymized === true;
    } catch {
      return false;
    }
  }

  private denyAnonymizedSafeGate(
    ctx: GatewayCallerContext,
    action: GatewayAction,
    resource: string,
    code: string,
    statusCode: number,
    internalAuditReason: string,
    isAnonymized: boolean,
    rawError?: unknown,
  ): never {
    this.recordAudit(ctx, action, resource, "DENY", internalAuditReason);
    throw new GatewayError(
      code,
      statusCode,
      isAnonymized
        ? toSafeAnonymizedReplayErrorMessage(code, rawError ?? internalAuditReason)
        : internalAuditReason,
    );
  }

  async createAgentReplaySession(
    ctx: GatewayCallerContext,
    request: AgentReplayRequest,
  ): Promise<AgentReplaySessionRecord> {
    const raw = (request && typeof request === "object" ? request : {}) as Partial<AgentReplayRequest>;
    const isAnonymized = Boolean(raw.anonymize?.enabled);
    const resource = `research:agent-replay:${String(raw.instrumentId ?? "unknown")}:${String(raw.timeframe ?? "unknown")}`;
    this.authorizeOrThrow(ctx, "research.backtest", resource, null, true);

    const parsed = AgentReplayRequestSchema.safeParse(request);
    if (!parsed.success) {
      this.denyAnonymizedSafeGate(
        ctx,
        "research.backtest",
        resource,
        "BAD_REQUEST",
        400,
        parsed.error.message,
        isAnonymized,
        parsed.error,
      );
    }
    if (!this.dataFoundation.instruments.get(parsed.data.instrumentId)) {
      this.denyAnonymizedSafeGate(
        ctx,
        "research.backtest",
        resource,
        "UNKNOWN_INSTRUMENT",
        404,
        `Unknown instrumentId: ${parsed.data.instrumentId}`,
        isAnonymized,
      );
    }
    if (
      parsed.data.anonymize?.enabled &&
      parsed.data.anonymize.aliasSymbol !== undefined &&
      isLeakyAnonymizedAlias(parsed.data.anonymize.aliasSymbol, parsed.data.instrumentId)
    ) {
      this.denyAnonymizedSafeGate(
        ctx,
        "research.backtest",
        resource,
        "INVALID_ANONYMIZATION",
        400,
        `anonymize.aliasSymbol '${parsed.data.anonymize.aliasSymbol}' leaks real instrument identity`,
        true,
      );
    }

    try {
      const session = await this.agentReplayManager.createSession(parsed.data);
      this.recordAudit(
        ctx,
        "research.backtest",
        `research:agent-replay:${session.sessionId}`,
        "ALLOW",
        `Created agent replay session ${session.sessionId} (${session.driverMode}, runs=${session.plannedRuns}, anonymized=${session.anonymized})`,
      );
      return session;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.denyAnonymizedSafeGate(
        ctx,
        "research.backtest",
        resource,
        "AGENT_REPLAY_FAILED",
        500,
        msg,
        isAnonymized,
        error,
      );
    }
  }

  async listAgentReplaySessions(
    ctx: GatewayCallerContext,
    limit?: number,
  ): Promise<readonly AgentReplaySessionSummary[]> {
    this.authorizeOrThrow(ctx, "research.backtest", "research:agent-replays");
    return this.agentReplayManager.listSessions(limit);
  }

  async getAgentReplaySession(
    ctx: GatewayCallerContext,
    sessionId: string,
  ): Promise<AgentReplaySessionRecord> {
    const normalizedId = typeof sessionId === "string" ? sessionId.trim() : "";
    const isAnonymized = this.isAgentReplaySessionAnonymized(normalizedId);
    const resource = `research:agent-replay:${normalizedId || "unknown"}`;
    this.authorizeOrThrow(ctx, "research.backtest", resource, null, true);
    if (!normalizedId) {
      this.denyGate(ctx, "research.backtest", resource, "BAD_REQUEST", 400, "sessionId is required");
    }
    try {
      const session = this.agentReplayManager.getSession(normalizedId);
      this.recordAudit(
        ctx,
        "research.backtest",
        resource,
        "ALLOW",
        `Read agent replay session ${normalizedId} (${session.status})`,
      );
      return session;
    } catch (error) {
      const stillAnon = isAnonymized || this.isAgentReplaySessionAnonymized(normalizedId);
      if (error instanceof AgentReplayNotFoundError) {
        this.denyAnonymizedSafeGate(
          ctx,
          "research.backtest",
          resource,
          "NOT_FOUND",
          404,
          error.message,
          stillAnon,
          error,
        );
      }
      const msg = error instanceof Error ? error.message : String(error);
      this.denyAnonymizedSafeGate(
        ctx,
        "research.backtest",
        resource,
        "AGENT_REPLAY_FAILED",
        500,
        msg,
        stillAnon,
        error,
      );
    }
  }

  async submitAgentReplayDecision(
    ctx: GatewayCallerContext,
    sessionId: string,
    decision: AgentReplayDecisionInput,
  ): Promise<AgentReplaySessionRecord> {
    const normalizedId = typeof sessionId === "string" ? sessionId.trim() : "";
    const isAnonymized = this.isAgentReplaySessionAnonymized(normalizedId);
    const resource = `research:agent-replay:${normalizedId || "unknown"}:decision`;
    this.authorizeOrThrow(ctx, "research.backtest", resource, null, true);
    if (!normalizedId) {
      this.denyGate(ctx, "research.backtest", resource, "BAD_REQUEST", 400, "sessionId is required");
    }
    const parsed = AgentReplayDecisionInputSchema.safeParse(decision);
    if (!parsed.success) {
      this.denyAnonymizedSafeGate(
        ctx,
        "research.backtest",
        resource,
        "BAD_REQUEST",
        400,
        parsed.error.message,
        isAnonymized,
        parsed.error,
      );
    }
    try {
      const session = this.agentReplayManager.submitDecision(normalizedId, parsed.data);
      this.recordAudit(
        ctx,
        "research.backtest",
        resource,
        "ALLOW",
        `Submitted agent replay decision (${parsed.data.action}) on ${normalizedId} -> ${session.status}`,
      );
      return session;
    } catch (error) {
      const stillAnon = isAnonymized || this.isAgentReplaySessionAnonymized(normalizedId);
      if (error instanceof AgentReplayNotFoundError) {
        this.denyAnonymizedSafeGate(
          ctx,
          "research.backtest",
          resource,
          "NOT_FOUND",
          404,
          error.message,
          stillAnon,
          error,
        );
      }
      if (error instanceof AgentReplayConflictError) {
        this.denyAnonymizedSafeGate(
          ctx,
          "research.backtest",
          resource,
          "CONFLICT",
          409,
          error.message,
          stillAnon,
          error,
        );
      }
      const msg = error instanceof Error ? error.message : String(error);
      this.denyAnonymizedSafeGate(
        ctx,
        "research.backtest",
        resource,
        "AGENT_REPLAY_FAILED",
        500,
        msg,
        stillAnon,
        error,
      );
    }
  }

  async cancelAgentReplaySession(
    ctx: GatewayCallerContext,
    sessionId: string,
  ): Promise<AgentReplaySessionRecord> {
    const normalizedId = typeof sessionId === "string" ? sessionId.trim() : "";
    const isAnonymized = this.isAgentReplaySessionAnonymized(normalizedId);
    const resource = `research:agent-replay:${normalizedId || "unknown"}`;
    this.authorizeOrThrow(ctx, "research.backtest", resource, null, true);
    if (!normalizedId) {
      this.denyGate(ctx, "research.backtest", resource, "BAD_REQUEST", 400, "sessionId is required");
    }
    try {
      const session = this.agentReplayManager.cancelSession(normalizedId);
      this.recordAudit(
        ctx,
        "research.backtest",
        resource,
        "ALLOW",
        `Cancelled agent replay session ${normalizedId} (${session.status})`,
      );
      return session;
    } catch (error) {
      const stillAnon = isAnonymized || this.isAgentReplaySessionAnonymized(normalizedId);
      if (error instanceof AgentReplayNotFoundError) {
        this.denyAnonymizedSafeGate(
          ctx,
          "research.backtest",
          resource,
          "NOT_FOUND",
          404,
          error.message,
          stillAnon,
          error,
        );
      }
      const msg = error instanceof Error ? error.message : String(error);
      this.denyAnonymizedSafeGate(
        ctx,
        "research.backtest",
        resource,
        "AGENT_REPLAY_FAILED",
        500,
        msg,
        stillAnon,
        error,
      );
    }
  }
}
