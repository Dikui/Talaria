import type { AlertRule, AlertTriggerEvent } from "./alert.js";
import type { CoreEventStream } from "./events.js";
import type { SystemTradingMode } from "./gateway.js";
import type {
  ContractType,
  Instrument,
  InstrumentCatalog,
  MarketTickEvent,
  Timeframe,
  VenueDescriptor,
} from "./market.js";
import type { ChartOverlay, PluginConfig } from "./overlay.js";
import type { EvidenceSnapshot, PitQueryOptions, PointInTimeView, SnapshotReason } from "./pit.js";

export interface DataFoundationPort {
  readonly instruments: InstrumentCatalog;
  listVenues?(): readonly VenueDescriptor[];
  discoverVenueInstruments?(
    venue: string,
    options?: {
      readonly refreshFromExchange?: boolean;
      readonly search?: string;
      readonly contractType?: ContractType;
    },
  ): Promise<readonly Instrument[]>;
  registerInstrument?(instrument: Instrument): Instrument;
  subscribeRealtime(instrumentId: string, timeframe: Timeframe): AsyncIterable<MarketTickEvent>;
  queryPit(options: PitQueryOptions): Promise<PointInTimeView>;
  freezeEvidenceSnapshot(
    options: PitQueryOptions,
    reason: SnapshotReason,
  ): Promise<EvidenceSnapshot>;
  getEvidenceSnapshot(snapshotId: string): Promise<EvidenceSnapshot | null>;
}

/**
 * Alias matching docs/architecture.md §4.1.
 */
export type DataFoundation = DataFoundationPort;

export interface ExecutionRiskResult {
  readonly status: "DISABLED_IN_PHASE1";
}

/**
 * Phase-1 execution seam placeholder (ADR-0005).
 */
export interface ExecutionSeam {
  readonly mode: SystemTradingMode;
  evaluateRisk(planCandidate: unknown): Promise<ExecutionRiskResult>;
  submitApprovedPlan(approvedPlan: unknown): Promise<void>;
  reconcileWithVenue(): Promise<void>;
  triggerLatchingStop(reason: string, actorId: string): Promise<void>;
  releaseLatchingStop(actorId: string): Promise<void>;
}

export interface DeterministicCorePort {
  readonly eventStream: CoreEventStream;
  readonly executionSeam: ExecutionSeam;
  listPluginConfigs(): Promise<readonly PluginConfig[]>;
  setPluginConfig(config: PluginConfig): Promise<void>;
  listOverlays(instrumentId: string, timeframe?: Timeframe): Promise<readonly ChartOverlay[]>;
  upsertOverlay(overlay: ChartOverlay): Promise<ChartOverlay>;
  listAlertRules(instrumentId?: string): Promise<readonly AlertRule[]>;
  upsertAlertRule(rule: AlertRule): Promise<AlertRule>;
  listAlertTriggers(limit?: number): Promise<readonly AlertTriggerEvent[]>;
}
