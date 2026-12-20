import type {
  AlertRule,
  AlertTriggerEvent,
  WatchlistAlertBatchEvent,
  WatchlistAlertRule,
} from "./alert.js";
import type { AnalysisConclusion } from "./conclusion.js";
import type { DecimalStr } from "./decimal.js";
import type {
  ExecutionFill,
  ExecutionInterventionReceipt,
  ExecutionOrder,
  LedgerTransfer,
  PositionRound,
  ReconciliationReport,
  TradeJournalEntry,
} from "./execution.js";
import type { SystemTradingMode } from "./gateway.js";
import type {
  BarRecord,
  DerivativeRecord,
  DownloadJob,
  FeedStreamStatus,
  MarketTickEvent,
  Timeframe,
} from "./market.js";
import type { SystemAnomalyAction, SystemAnomalyRecord, SystemHealthSummary } from "./health.js";
import type { DesktopNotificationConfig } from "./notifications.js";
import type { ChartOverlay, MarketBriefing } from "./overlay.js";
import type { DynamicCandidatePool, ScannerConfig } from "./scanner.js";
import type { WakeupEvent } from "./wakeup.js";
import type { ObservationWatchlist } from "./watchlist.js";

export interface CoreIndicatorPoint {
  readonly tsEvent: number;
  readonly values: Readonly<Record<string, DecimalStr | null>>;
}

export interface PluginSeriesRenderMeta {
  readonly label: string;
  readonly pane: "price" | "subpane";
  readonly style?: "line" | "histogram";
  readonly subpaneGroup?: string;
}

export type CoreEvent =
  | {
      readonly type: "market.tick";
      readonly tsUtc: number;
      readonly tick: MarketTickEvent;
    }
  | {
      readonly type: "market.derivative";
      readonly tsUtc: number;
      readonly record: DerivativeRecord;
    }
  | {
      readonly type: "market.bars_backfilled";
      readonly tsUtc: number;
      readonly instrumentId: string;
      readonly timeframe: Timeframe;
      readonly bars: readonly BarRecord[];
      readonly reason: "gap_heal" | "catchup" | "warmup";
    }
  | {
      readonly type: "market.derivatives_backfilled";
      readonly tsUtc: number;
      readonly instrumentId: string;
      readonly derivatives: readonly DerivativeRecord[];
      readonly reason: "warmup" | "history";
    }
  | {
      readonly type: "streams.pinned_updated";
      readonly tsUtc: number;
      readonly instrumentIds: readonly string[];
    }
  | {
      readonly type: "feed.status";
      readonly tsUtc: number;
      readonly status: FeedStreamStatus;
    }
  | {
      readonly type: "download.updated";
      readonly tsUtc: number;
      readonly job: DownloadJob;
    }
  | {
      readonly type: "plugin.evaluated";
      readonly tsUtc: number;
      readonly instrumentId: string;
      readonly timeframe: Timeframe;
      readonly pluginId: string;
      readonly instanceId?: string;
      readonly cutoffTs: number;
      readonly overlays: readonly ChartOverlay[];
      readonly series: readonly CoreIndicatorPoint[];
      readonly seriesMeta?: Readonly<Record<string, PluginSeriesRenderMeta>>;
    }
  | {
      readonly type: "plugin.reloaded";
      readonly tsUtc: number;
      readonly loaded: readonly string[];
      readonly removed: readonly string[];
      readonly builtinCount: number;
      readonly userCount: number;
      readonly origin?: "HUMAN" | "AI";
      readonly savedPluginId?: string;
      readonly savedPluginDisplayName?: string;
    }
  | {
      readonly type: "overlay.updated";
      readonly tsUtc: number;
      readonly overlay: ChartOverlay;
    }
  | {
      readonly type: "briefing.updated";
      readonly tsUtc: number;
      readonly briefing: MarketBriefing;
    }
  | {
      readonly type: "conclusion.recorded";
      readonly tsUtc: number;
      readonly conclusion: AnalysisConclusion;
    }
  | {
      readonly type: "alert.triggered";
      readonly tsUtc: number;
      readonly trigger: AlertTriggerEvent;
    }
  | {
      readonly type: "wakeup.created";
      readonly tsUtc: number;
      readonly wakeup: WakeupEvent;
    }
  | {
      readonly type: "wakeup.updated";
      readonly tsUtc: number;
      readonly wakeup: WakeupEvent;
    }
  | {
      readonly type: "alert.updated";
      readonly tsUtc: number;
      readonly alert: AlertRule;
    }
  | {
      readonly type: "watchlist.updated";
      readonly tsUtc: number;
      readonly watchlist: ObservationWatchlist;
    }
  | {
      readonly type: "scanner.pool_updated";
      readonly tsUtc: number;
      readonly pool: DynamicCandidatePool;
    }
  | {
      readonly type: "scanner.config_updated";
      readonly tsUtc: number;
      readonly config: ScannerConfig;
    }
  | {
      readonly type: "watchlist_alert.updated";
      readonly tsUtc: number;
      readonly watchlistAlert: WatchlistAlertRule;
    }
  | {
      readonly type: "watchlist_alert.triggered";
      readonly tsUtc: number;
      readonly batch: WatchlistAlertBatchEvent;
    }
  | {
      readonly type: "system.mode_changed";
      readonly tsUtc: number;
      readonly previousMode: SystemTradingMode;
      readonly nextMode: SystemTradingMode;
      readonly actorId: string;
      readonly reason: string;
    }
  | {
      readonly type: "system.anomaly";
      readonly tsUtc: number;
      readonly action: SystemAnomalyAction;
      readonly anomaly: SystemAnomalyRecord;
    }
  | {
      readonly type: "system.health";
      readonly tsUtc: number;
      readonly summary: SystemHealthSummary;
    }
  | {
      readonly type: "notification.config_updated";
      readonly tsUtc: number;
      readonly desktop: DesktopNotificationConfig;
    }
  | {
      readonly type: "execution.order_updated";
      readonly tsUtc: number;
      readonly order: ExecutionOrder;
    }
  | {
      readonly type: "execution.fill";
      readonly tsUtc: number;
      readonly fill: ExecutionFill;
    }
  | {
      readonly type: "execution.round_updated";
      readonly tsUtc: number;
      readonly round: PositionRound;
    }
  | {
      readonly type: "execution.ledger_posted";
      readonly tsUtc: number;
      readonly transfer: LedgerTransfer;
    }
  | {
      readonly type: "execution.intervention";
      readonly tsUtc: number;
      readonly receipt: ExecutionInterventionReceipt;
    }
  | {
      readonly type: "execution.reconciliation";
      readonly tsUtc: number;
      readonly report: ReconciliationReport;
    }
  | {
      readonly type: "execution.journal_recorded";
      readonly tsUtc: number;
      readonly entry: TradeJournalEntry;
    };

export type CoreEventListener = (event: CoreEvent) => void;

export interface CoreEventStream {
  subscribe(listener: CoreEventListener): () => void;
}
