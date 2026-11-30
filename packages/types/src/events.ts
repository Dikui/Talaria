import type { AlertTriggerEvent } from "./alert.js";
import type { DecimalStr } from "./decimal.js";
import type { SystemTradingMode } from "./gateway.js";
import type { MarketTickEvent, Timeframe } from "./market.js";
import type { ChartOverlay } from "./overlay.js";

export interface CoreIndicatorPoint {
  readonly tsEvent: number;
  readonly values: Readonly<Record<string, DecimalStr | null>>;
}

export type CoreEvent =
  | {
      readonly type: "market.tick";
      readonly tsUtc: number;
      readonly tick: MarketTickEvent;
    }
  | {
      readonly type: "plugin.evaluated";
      readonly tsUtc: number;
      readonly instrumentId: string;
      readonly timeframe: Timeframe;
      readonly pluginId: string;
      readonly cutoffTs: number;
      readonly overlays: readonly ChartOverlay[];
      readonly series: readonly CoreIndicatorPoint[];
    }
  | {
      readonly type: "overlay.updated";
      readonly tsUtc: number;
      readonly overlay: ChartOverlay;
    }
  | {
      readonly type: "alert.triggered";
      readonly tsUtc: number;
      readonly trigger: AlertTriggerEvent;
    }
  | {
      readonly type: "system.mode_changed";
      readonly tsUtc: number;
      readonly previousMode: SystemTradingMode;
      readonly nextMode: SystemTradingMode;
      readonly actorId: string;
      readonly reason: string;
    };

export type CoreEventListener = (event: CoreEvent) => void;

export interface CoreEventStream {
  subscribe(listener: CoreEventListener): () => void;
}
