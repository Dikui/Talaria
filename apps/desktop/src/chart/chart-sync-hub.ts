import type { SerializedDrawing, VisibleRange } from "@luxalgo/vela";
import type { Timeframe } from "@talaria/types";

export interface ChartLinkageSettings {
  readonly symbol: boolean;
  readonly timeframe: boolean;
  readonly crosshair: boolean;
  readonly viewport: boolean;
  readonly drawings: boolean;
}

export type ChartLinkageKey = keyof ChartLinkageSettings;

export const DEFAULT_LINKAGE_SETTINGS: ChartLinkageSettings = {
  symbol: false,
  timeframe: false,
  crosshair: false,
  viewport: false,
  drawings: false,
};

export const LINKAGE_KEYS: readonly ChartLinkageKey[] = [
  "symbol",
  "timeframe",
  "crosshair",
  "viewport",
  "drawings",
];

export interface ChartCrosshairMoveEvent {
  readonly time: number | null;
  readonly price: number | null;
}

export interface ChartSyncTarget {
  readonly paneId: string;
  readonly getInstrumentId: () => string;
  readonly getTimeframe: () => Timeframe;
  readonly setExternalCrosshair: (time: number | null, price?: number | null) => void;
  readonly getVisibleRange: () => VisibleRange | null;
  readonly setVisibleRange: (range: VisibleRange) => void;
  readonly setExternalGhost?: (doc: SerializedDrawing | null) => void;
}

const TIMEFRAME_MS: Readonly<Record<Timeframe, number>> = {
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
  "1M": 2_592_000_000,
};

export function rangesWithin(a: VisibleRange, b: VisibleRange, epsMs: number): boolean {
  return Math.abs(a.from - b.from) <= epsMs && Math.abs(a.to - b.to) <= epsMs;
}

/**
 * Imperative multi-chart linkage coordinator.
 * High-frequency crosshair and viewport events flow directly from adapter to adapter
 * without passing through React state.
 */
export class ChartSyncHub {
  private settings: ChartLinkageSettings;
  private readonly targets = new Map<string, ChartSyncTarget>();
  private focusedPaneId: string | null = null;
  private viewportSyncBusy = false;
  private lastCrosshairOriginId: string | null = null;
  private lastDraftOriginId: string | null = null;

  constructor(initialSettings: ChartLinkageSettings = DEFAULT_LINKAGE_SETTINGS) {
    this.settings = { ...initialSettings };
  }

  getSettings(): ChartLinkageSettings {
    return this.settings;
  }

  setFocusedPaneId(paneId: string | null): void {
    this.focusedPaneId = paneId;
  }

  setSettings(next: ChartLinkageSettings): void {
    const prev = this.settings;
    this.settings = { ...next };

    if (prev.crosshair && !next.crosshair) {
      this.clearAllCrosshairs();
    }

    if (prev.drawings && !next.drawings) {
      this.clearAllExternalGhosts();
    }

    if (!prev.viewport && next.viewport) {
      this.alignAllToFocused();
    }
  }

  registerTarget(target: ChartSyncTarget): () => void {
    this.targets.set(target.paneId, target);
    return () => {
      if (this.targets.get(target.paneId) === target) {
        this.targets.delete(target.paneId);
      }
      if (this.lastCrosshairOriginId === target.paneId) {
        this.clearAllCrosshairs();
      }
      if (this.lastDraftOriginId === target.paneId) {
        this.clearAllExternalGhosts();
      }
    };
  }

  clearAllCrosshairs(): void {
    this.lastCrosshairOriginId = null;
    for (const target of this.targets.values()) {
      target.setExternalCrosshair(null, null);
    }
  }

  clearAllExternalGhosts(): void {
    this.lastDraftOriginId = null;
    for (const target of this.targets.values()) {
      target.setExternalGhost?.(null);
    }
  }

  handleDrawingDraft(originPaneId: string, doc: SerializedDrawing | null): void {
    if (!this.settings.drawings) return;
    const origin = this.targets.get(originPaneId);
    if (!origin) return;

    if (doc === null) {
      if (this.lastDraftOriginId === originPaneId) {
        this.clearAllExternalGhosts();
      }
      return;
    }

    this.lastDraftOriginId = originPaneId;
    const originInstrumentId = origin.getInstrumentId();
    origin.setExternalGhost?.(null);

    for (const target of this.targets.values()) {
      if (target.paneId === originPaneId) continue;
      const sameInstrument = target.getInstrumentId() === originInstrumentId;
      target.setExternalGhost?.(sameInstrument ? doc : null);
    }
  }

  handleCrosshairMove(originPaneId: string, event: ChartCrosshairMoveEvent): void {
    if (!this.settings.crosshair) return;
    const origin = this.targets.get(originPaneId);
    if (!origin) return;

    if (event.time === null) {
      // Only clear if this pane was the active crosshair origin; prevents a delayed
      // mouseleave from wiping out a ghost started on another pane.
      if (this.lastCrosshairOriginId === originPaneId) {
        this.clearAllCrosshairs();
      }
      return;
    }

    this.lastCrosshairOriginId = originPaneId;
    const originInstrumentId = origin.getInstrumentId();
    origin.setExternalCrosshair(null, null);

    for (const target of this.targets.values()) {
      if (target.paneId === originPaneId) continue;
      const sameInstrument = target.getInstrumentId() === originInstrumentId;
      target.setExternalCrosshair(event.time, sameInstrument ? event.price : null);
    }
  }

  handleViewportChanged(originPaneId: string, range: VisibleRange): void {
    if (!this.settings.viewport || this.viewportSyncBusy) return;
    this.propagateViewport(originPaneId, range);
  }

  getPaneVisibleRange(paneId: string): VisibleRange | null {
    return this.targets.get(paneId)?.getVisibleRange() ?? null;
  }

  setPaneVisibleRange(paneId: string, range: VisibleRange): boolean {
    const target = this.targets.get(paneId);
    if (!target) return false;
    target.setVisibleRange(range);
    if (this.settings.viewport) {
      this.propagateViewport(paneId, range);
    }
    return true;
  }

  handleTargetLoaded(paneId: string): void {
    if (!this.settings.viewport || this.viewportSyncBusy) return;
    const target = this.targets.get(paneId);
    if (!target) return;

    const peer = this.findPeerTarget(paneId);
    if (!peer) return;
    const peerRange = peer.getVisibleRange();
    if (!peerRange) return;

    this.viewportSyncBusy = true;
    try {
      this.applyViewportToTarget(target, peerRange);
    } finally {
      this.viewportSyncBusy = false;
    }
  }

  private alignAllToFocused(): void {
    if (this.targets.size < 2) return;
    const origin =
      (this.focusedPaneId ? this.targets.get(this.focusedPaneId) : undefined) ??
      this.targets.values().next().value;
    if (!origin) return;
    const range = origin.getVisibleRange();
    if (!range) return;
    this.propagateViewport(origin.paneId, range);
  }

  private findPeerTarget(excludePaneId: string): ChartSyncTarget | undefined {
    if (this.focusedPaneId && this.focusedPaneId !== excludePaneId) {
      const focused = this.targets.get(this.focusedPaneId);
      if (focused) return focused;
    }
    for (const target of this.targets.values()) {
      if (target.paneId !== excludePaneId) {
        return target;
      }
    }
    return undefined;
  }

  private propagateViewport(originPaneId: string, range: VisibleRange): void {
    if (this.viewportSyncBusy) return;
    this.viewportSyncBusy = true;
    try {
      for (const target of this.targets.values()) {
        if (target.paneId === originPaneId) continue;
        this.applyViewportToTarget(target, range);
      }
    } finally {
      this.viewportSyncBusy = false;
    }
  }

  private applyViewportToTarget(target: ChartSyncTarget, range: VisibleRange): void {
    const current = target.getVisibleRange();
    const tfMs = TIMEFRAME_MS[target.getTimeframe()] ?? 60_000;
    const eps = tfMs / 2;
    if (current && rangesWithin(current, range, eps)) {
      return;
    }
    target.setVisibleRange(range);
  }
}
