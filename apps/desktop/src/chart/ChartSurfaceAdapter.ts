import {
  Vela,
  type DrawingBox,
  type DrawingLabel,
  type DrawingLine,
  type ExecutionHandlers,
  type IndicatorModel,
  type LineLikeSeries,
  type OHLCV,
  type PriceLine,
  type ScriptingEngine,
} from "@luxalgo/vela";
import type {
  BarRecord,
  ChartOverlay,
  CoreIndicatorPoint,
  OutputSource,
  Timeframe,
} from "@talaria/types";
import { getWorkbenchMessages, type WorkbenchLocale } from "../renderer/lib/i18n.js";

export interface ChartSurfaceData {
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly bars: readonly BarRecord[];
  readonly seriesByPlugin: Readonly<Record<string, readonly CoreIndicatorPoint[]>>;
  readonly overlays: readonly ChartOverlay[];
  readonly theme: "dark" | "light";
  readonly locale?: WorkbenchLocale;
}

export interface ChartRenderedSnapshot {
  readonly mode: "vela" | "fallback";
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly barCount: number;
  readonly seriesKeys: readonly string[];
  readonly overlayIds: readonly string[];
  readonly theme: "dark" | "light";
}

const SOURCE_COLORS: Record<OutputSource, string> = {
  HUMAN: "#f59e0b",
  DETERMINISTIC: "#06b6d4",
  AGENT: "#a855f7",
  CO_PILOT: "#10b981",
};

const SERIES_PALETTE = ["#38bdf8", "#fbbf24", "#34d399", "#f472b6", "#c084fc"];

function toVelaBars(bars: readonly BarRecord[]): OHLCV[] {
  return bars.map((bar) => ({
    time: bar.tsEvent,
    open: Number(bar.open),
    high: Number(bar.high),
    low: Number(bar.low),
    close: Number(bar.close),
    volume: Number(bar.volume),
  }));
}

function extractSeriesKeys(
  seriesByPlugin: Readonly<Record<string, readonly CoreIndicatorPoint[]>>,
): string[] {
  const keys: string[] = [];
  for (const [pluginId, points] of Object.entries(seriesByPlugin)) {
    const fieldNames = new Set<string>();
    for (const pt of points) {
      for (const field of Object.keys(pt.values)) {
        fieldNames.add(field);
      }
    }
    for (const field of fieldNames) {
      keys.push(`${pluginId}:${field}`);
    }
  }
  return keys;
}

function buildCoreIndicatorModel(data: ChartSurfaceData): IndicatorModel {
  const sortedBars = [...data.bars].sort((a, b) => a.tsEvent - b.tsEvent);
  const lastTs = sortedBars[sortedBars.length - 1]?.tsEvent ?? Date.now();
  const series: LineLikeSeries[] = [];
  let colorIndex = 0;

  for (const [pluginId, points] of Object.entries(data.seriesByPlugin)) {
    const byTs = new Map<number, CoreIndicatorPoint>();
    const fieldNames = new Set<string>();
    for (const pt of points) {
      byTs.set(pt.tsEvent, pt);
      for (const field of Object.keys(pt.values)) {
        fieldNames.add(field);
      }
    }

    for (const field of fieldNames) {
      const color = SERIES_PALETTE[colorIndex % SERIES_PALETTE.length]!;
      colorIndex += 1;
      series.push({
        id: `core:${pluginId}:${field}`,
        title: `${pluginId} (${field})`,
        paneId: "price",
        overlay: true,
        kind: "line",
        style: {
          color,
          width: 2,
          lineStyle: "solid",
        },
        points: sortedBars.map((bar) => {
          const raw = byTs.get(bar.tsEvent)?.values[field] ?? null;
          return {
            time: bar.tsEvent,
            value: raw !== null ? Number(raw) : null,
          };
        }),
      });
    }
  }

  const priceLines: PriceLine[] = [];
  const lines: DrawingLine[] = [];
  const boxes: DrawingBox[] = [];
  const labels: DrawingLabel[] = [];

  const t = getWorkbenchMessages(data.locale ?? "en");

  for (const overlay of data.overlays) {
    if (!overlay.active) continue;
    const color = SOURCE_COLORS[overlay.source];
    const sourceLabel = t.outputSources[overlay.source];
    const g = overlay.geometry;
    switch (g.kind) {
      case "key_level": {
        priceLines.push({
          id: overlay.overlayId,
          paneId: "price",
          price: Number(g.price),
          color,
          lineStyle: overlay.source === "HUMAN" ? "solid" : "dashed",
          width: overlay.source === "HUMAN" ? 2 : 1,
          title: `[${sourceLabel}] ${overlay.title}`,
        });
        break;
      }
      case "zone":
      case "confluence_band": {
        boxes.push({
          id: overlay.overlayId,
          paneId: "price",
          xloc: "bar_time",
          left: g.startTs,
          right: g.endTs ?? lastTs,
          top: Number(g.upperPrice),
          bottom: Number(g.lowerPrice),
          extend: g.endTs ? "none" : "right",
          bgColor: `${color}26`,
          borderColor: color,
          borderWidth: 1,
          borderStyle: g.kind === "confluence_band" ? "dashed" : "solid",
          text: overlay.title,
          textColor: color,
          textSize: "tiny",
          hAlign: "left",
          vAlign: "top",
          wrap: false,
          fontFamily: "monospace",
          bold: false,
          italic: false,
          overlay: true,
        });
        break;
      }
      case "trendline": {
        lines.push({
          id: overlay.overlayId,
          paneId: "price",
          xloc: "bar_time",
          x1: g.start.ts,
          y1: Number(g.start.price),
          x2: g.end.ts,
          y2: Number(g.end.price),
          extend: g.extendRight ? "right" : "none",
          color,
          invisible: false,
          width: 2,
          style: "solid",
          arrowLeft: false,
          arrowRight: false,
          overlay: true,
        });
        break;
      }
      case "channel": {
        lines.push(
          {
            id: `${overlay.overlayId}:upper`,
            paneId: "price",
            xloc: "bar_time",
            x1: g.upperStart.ts,
            y1: Number(g.upperStart.price),
            x2: g.upperEnd.ts,
            y2: Number(g.upperEnd.price),
            extend: g.extendRight ? "right" : "none",
            color,
            invisible: false,
            width: 1.5,
            style: "solid",
            arrowLeft: false,
            arrowRight: false,
            overlay: true,
          },
          {
            id: `${overlay.overlayId}:lower`,
            paneId: "price",
            xloc: "bar_time",
            x1: g.lowerStart.ts,
            y1: Number(g.lowerStart.price),
            x2: g.lowerEnd.ts,
            y2: Number(g.lowerEnd.price),
            extend: g.extendRight ? "right" : "none",
            color,
            invisible: false,
            width: 1.5,
            style: "solid",
            arrowLeft: false,
            arrowRight: false,
            overlay: true,
          },
        );
        break;
      }
      case "annotation": {
        labels.push({
          id: overlay.overlayId,
          paneId: "price",
          xloc: "bar_time",
          x: g.anchor.ts,
          y: Number(g.anchor.price),
          yloc: "price",
          text: g.text,
          style: "label_up",
          color,
          textColor: "#ffffff",
          size: "small",
          textAlign: "left",
          fontFamily: "default",
          overlay: true,
        });
        break;
      }
    }
  }

  return {
    id: "talaria-core-projection",
    title: "Talaria Core",
    shorttitle: "Core",
    overlay: true,
    legend: false,
    paneHint: "price",
    paneId: "price",
    inputs: [],
    inputValues: {},
    series,
    fills: [],
    backgrounds: [],
    priceLines,
    lines,
    boxes,
    labels,
  };
}

function canMountVela(): boolean {
  if (typeof document === "undefined" || typeof ResizeObserver === "undefined") {
    return false;
  }
  if (typeof navigator !== "undefined" && navigator.userAgent.includes("jsdom")) {
    return false;
  }
  try {
    const canvas = document.createElement("canvas");
    const ctx2d = canvas.getContext("2d");
    const ctxGl = canvas.getContext("webgl2");
    return ctx2d !== null || ctxGl !== null;
  } catch {
    return false;
  }
}

/**
 * Thin adapter wrapping `@luxalgo/vela@0.10.17` (`Vela`) with a graceful SVG/DOM fallback.
 * Strictly renders bars, core-computed indicator series, and single-layer `ChartOverlay`s
 * pushed from `DeterministicCore` via `PermissionGateway` — performs zero technical analysis
 * calculations in the frontend.
 */
export class ChartSurfaceAdapter {
  private readonly root: HTMLElement;
  private readonly wrapperEl: HTMLDivElement;
  private readonly hostEl: HTMLDivElement;
  private readonly attributionEl: HTMLDivElement;
  private readonly enginePrefixEl: HTMLSpanElement;

  private data: ChartSurfaceData;
  private mode: "vela" | "fallback" = "fallback";
  private velaChart: Vela | null = null;
  private activeHandlers: ExecutionHandlers | null = null;
  private lastMarketKey = "";
  private destroyed = false;

  constructor(container: HTMLElement, initialData: ChartSurfaceData) {
    this.root = container;
    this.data = initialData;
    const t = getWorkbenchMessages(initialData.locale ?? "en");

    this.wrapperEl = document.createElement("div");
    this.wrapperEl.className = "talaria-chart-surface";
    this.wrapperEl.dataset.theme = initialData.theme;
    this.wrapperEl.style.position = "relative";
    this.wrapperEl.style.width = "100%";
    this.wrapperEl.style.height = "100%";
    this.wrapperEl.style.display = "flex";
    this.wrapperEl.style.flexDirection = "column";
    this.wrapperEl.style.minHeight = "260px";

    this.hostEl = document.createElement("div");
    this.hostEl.className = "talaria-chart-host";
    this.hostEl.style.flex = "1 1 auto";
    this.hostEl.style.minHeight = "220px";
    this.hostEl.style.position = "relative";
    this.hostEl.style.overflow = "hidden";

    this.attributionEl = document.createElement("div");
    this.attributionEl.className = "talaria-vela-attribution";
    this.attributionEl.dataset.testid = "vela-attribution";
    this.attributionEl.style.display = "flex";
    this.attributionEl.style.alignItems = "center";
    this.attributionEl.style.justifyContent = "space-between";
    this.attributionEl.style.height = "26px";
    this.attributionEl.style.minHeight = "26px";
    this.attributionEl.style.padding = "0 10px";
    this.attributionEl.style.fontSize = "11px";
    this.attributionEl.style.whiteSpace = "nowrap";
    this.attributionEl.style.borderTop = "1px solid var(--talaria-border, rgba(148, 163, 184, 0.25))";

    const leftSpan = document.createElement("span");
    leftSpan.className = "talaria-chart-meta";
    const rightSpan = document.createElement("span");
    this.enginePrefixEl = document.createElement("span");
    this.enginePrefixEl.className = "talaria-chart-engine-prefix";
    this.enginePrefixEl.textContent = t.chartEnginePrefix;
    const velaLink = document.createElement("a");
    velaLink.href = "https://velacharts.dev";
    velaLink.target = "_blank";
    velaLink.rel = "noreferrer";
    velaLink.textContent = "Vela";
    velaLink.style.fontWeight = "600";
    velaLink.style.textDecoration = "underline";
    rightSpan.append(this.enginePrefixEl, velaLink);

    this.attributionEl.append(leftSpan, rightSpan);
    this.wrapperEl.append(this.hostEl, this.attributionEl);
    this.root.appendChild(this.wrapperEl);

    this.initializeChart();
  }

  private initializeChart(): void {
    const ohlcvBars = toVelaBars(this.data.bars);
    this.lastMarketKey = `${this.data.instrumentId}:${this.data.timeframe}:${ohlcvBars.length}:${ohlcvBars[ohlcvBars.length - 1]?.time ?? 0}:${ohlcvBars[ohlcvBars.length - 1]?.close ?? 0}`;

    if (canMountVela()) {
      try {
        const chart = new Vela(this.hostEl, {
          symbol: this.data.instrumentId,
          timeframe: this.data.timeframe,
          data: ohlcvBars,
          theme: this.data.theme,
          volume: false,
          drawings: { toolbar: false },
          animations: false,
          nativeBackend: "auto",
          height: "100%",
        });

        const passthroughEngine: ScriptingEngine = {
          language: "talaria-core",
          capabilities: {
            streaming: true,
            visibleRange: false,
            inputs: false,
          },
          prepare: async (_source, _instanceId) => ({
            language: "talaria-core",
            inputs: [],
            meta: {
              title: "Talaria Core",
              overlay: true,
            },
            reactsToViewport: false,
            token: null,
          }),
          execute: (_req, handlers) => {
            this.activeHandlers = handlers;
            handlers.onModel(buildCoreIndicatorModel(this.data));
            return {
              stop: () => {
                if (this.activeHandlers === handlers) {
                  this.activeHandlers = null;
                }
              },
              update: () => {
                handlers.onModel(buildCoreIndicatorModel(this.data));
              },
              setVisibleRange: () => {},
              notifyBars: () => {
                handlers.onModel(buildCoreIndicatorModel(this.data));
              },
            };
          },
        };

        chart.registerEngine("talaria-core", passthroughEngine);
        chart.addIndicator("talaria-core", { language: "talaria-core" });
        this.velaChart = chart;
        this.mode = "vela";
        this.hostEl.dataset.renderer = "vela";
        this.updateMetaLabel();
        return;
      } catch {
        if (this.velaChart) {
          try {
            this.velaChart.destroy();
          } catch {
            // Ignore cleanup failure after mount error
          }
          this.velaChart = null;
        }
        this.hostEl.innerHTML = "";
      }
    }

    this.mode = "fallback";
    this.hostEl.dataset.renderer = "fallback";
    this.renderFallback();
    this.updateMetaLabel();
  }

  private updateAttributionLocale(): void {
    const t = getWorkbenchMessages(this.data.locale ?? "en");
    this.enginePrefixEl.textContent = t.chartEnginePrefix;
  }

  private updateMetaLabel(): void {
    const meta = this.attributionEl.querySelector(".talaria-chart-meta");
    if (meta) {
      const activeCount = this.data.overlays.filter((o) => o.active).length;
      const t = getWorkbenchMessages(this.data.locale ?? "en");
      meta.textContent = t.chartMetaSummary(
        this.data.instrumentId,
        this.data.timeframe,
        this.data.bars.length,
        activeCount,
      );
    }
  }

  update(nextData: ChartSurfaceData): void {
    if (this.destroyed) return;
    const prevTheme = this.data.theme;
    const prevLocale = this.data.locale ?? "en";
    const nextLocale = nextData.locale ?? "en";
    this.data = nextData;
    this.wrapperEl.dataset.theme = nextData.theme;
    if (prevLocale !== nextLocale) {
      this.updateAttributionLocale();
    }

    if (this.mode === "vela" && this.velaChart) {
      if (prevTheme !== nextData.theme) {
        this.velaChart.setTheme(nextData.theme);
      }
      const ohlcvBars = toVelaBars(nextData.bars);
      const nextMarketKey = `${nextData.instrumentId}:${nextData.timeframe}:${ohlcvBars.length}:${ohlcvBars[ohlcvBars.length - 1]?.time ?? 0}:${ohlcvBars[ohlcvBars.length - 1]?.close ?? 0}`;
      if (nextMarketKey !== this.lastMarketKey) {
        this.lastMarketKey = nextMarketKey;
        void this.velaChart.setMarket({
          symbol: nextData.instrumentId,
          timeframe: nextData.timeframe,
          data: ohlcvBars,
          force: true,
        });
      } else if (this.activeHandlers) {
        this.activeHandlers.onModel(buildCoreIndicatorModel(nextData));
      }
    } else {
      this.renderFallback();
    }

    this.updateMetaLabel();
  }

  resize(): void {
    if (this.destroyed) return;
    if (this.mode === "vela" && this.velaChart) {
      this.velaChart.resize();
    }
  }

  getMode(): "vela" | "fallback" {
    return this.mode;
  }

  getRenderedSnapshot(): ChartRenderedSnapshot {
    return {
      mode: this.mode,
      instrumentId: this.data.instrumentId,
      timeframe: this.data.timeframe,
      barCount: this.data.bars.length,
      seriesKeys: extractSeriesKeys(this.data.seriesByPlugin),
      overlayIds: this.data.overlays.filter((o) => o.active).map((o) => o.overlayId),
      theme: this.data.theme,
    };
  }

  private renderFallback(): void {
    const bars = [...this.data.bars].sort((a, b) => a.tsEvent - b.tsEvent);
    const activeOverlays = this.data.overlays.filter((o) => o.active);
    const isDark = this.data.theme === "dark";
    const bg = isDark ? "#0f172a" : "#ffffff";
    const fg = isDark ? "#e2e8f0" : "#0f172a";
    const grid = isDark ? "rgba(148,163,184,0.16)" : "rgba(15,23,42,0.10)";

    const w = 800;
    const h = 320;
    const padX = 28;
    const padY = 24;

    const prices: number[] = [];
    for (const b of bars) {
      prices.push(Number(b.high), Number(b.low));
    }
    for (const ov of activeOverlays) {
      const g = ov.geometry;
      if (g.kind === "key_level") prices.push(Number(g.price));
      if (g.kind === "zone" || g.kind === "confluence_band") {
        prices.push(Number(g.upperPrice), Number(g.lowerPrice));
      }
      if (g.kind === "trendline") prices.push(Number(g.start.price), Number(g.end.price));
      if (g.kind === "annotation") prices.push(Number(g.anchor.price));
    }

    const minP = prices.length > 0 ? Math.min(...prices) : 0;
    const maxP = prices.length > 0 ? Math.max(...prices) : 100;
    const spanP = maxP - minP || 1;
    const minTs = bars[0]?.tsEvent ?? 0;
    const maxTs = bars[bars.length - 1]?.tsEvent ?? minTs + 60_000;
    const spanTs = maxTs - minTs || 1;

    const xOfTs = (ts: number): number =>
      padX + ((ts - minTs) / spanTs) * (w - padX * 2);
    const yOfPrice = (p: number): number =>
      h - padY - ((p - minP) / spanP) * (h - padY * 2);

    const svgNS = "http://www.w3.org/2000/svg";
    this.hostEl.innerHTML = "";

    const container = document.createElement("div");
    container.style.width = "100%";
    container.style.height = "100%";
    container.style.background = bg;
    container.style.color = fg;
    container.style.display = "flex";
    container.style.flexDirection = "column";

    const svg = document.createElementNS(svgNS, "svg");
    svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
    svg.setAttribute("preserveAspectRatio", "none");
    svg.style.width = "100%";
    svg.style.flex = "1 1 auto";

    // Horizontal grid lines
    for (let i = 0; i <= 4; i += 1) {
      const y = padY + (i / 4) * (h - padY * 2);
      const line = document.createElementNS(svgNS, "line");
      line.setAttribute("x1", String(padX));
      line.setAttribute("x2", String(w - padX));
      line.setAttribute("y1", String(y));
      line.setAttribute("y2", String(y));
      line.setAttribute("stroke", grid);
      svg.appendChild(line);
    }

    // Candlesticks
    const candleW = Math.max(3, Math.min(12, (w - padX * 2) / Math.max(bars.length, 1) * 0.6));
    bars.forEach((bar, idx) => {
      const x = bars.length > 1 ? xOfTs(bar.tsEvent) : w / 2;
      const open = Number(bar.open);
      const close = Number(bar.close);
      const high = Number(bar.high);
      const low = Number(bar.low);
      const bullish = close >= open;
      const color = bullish ? "#10b981" : "#ef4444";

      const wick = document.createElementNS(svgNS, "line");
      wick.setAttribute("x1", String(x));
      wick.setAttribute("x2", String(x));
      wick.setAttribute("y1", String(yOfPrice(high)));
      wick.setAttribute("y2", String(yOfPrice(low)));
      wick.setAttribute("stroke", color);
      wick.setAttribute("data-bar-idx", String(idx));
      svg.appendChild(wick);

      const top = yOfPrice(Math.max(open, close));
      const bot = yOfPrice(Math.min(open, close));
      const rect = document.createElementNS(svgNS, "rect");
      rect.setAttribute("x", String(x - candleW / 2));
      rect.setAttribute("y", String(top));
      rect.setAttribute("width", String(candleW));
      rect.setAttribute("height", String(Math.max(1.5, bot - top)));
      rect.setAttribute("fill", color);
      svg.appendChild(rect);
    });

    // Core-computed series polylines
    let sIdx = 0;
    for (const [pluginId, points] of Object.entries(this.data.seriesByPlugin)) {
      const fields = new Set<string>();
      for (const pt of points) {
        for (const f of Object.keys(pt.values)) fields.add(f);
      }
      for (const field of fields) {
        const coords: string[] = [];
        for (const pt of points) {
          const v = pt.values[field];
          if (v !== null && v !== undefined) {
            coords.push(`${xOfTs(pt.tsEvent).toFixed(1)},${yOfPrice(Number(v)).toFixed(1)}`);
          }
        }
        if (coords.length > 0) {
          const poly = document.createElementNS(svgNS, "polyline");
          poly.setAttribute("fill", "none");
          poly.setAttribute("stroke", SERIES_PALETTE[sIdx % SERIES_PALETTE.length]!);
          poly.setAttribute("stroke-width", "1.8");
          poly.setAttribute("points", coords.join(" "));
          poly.setAttribute("data-series", `${pluginId}:${field}`);
          svg.appendChild(poly);
        }
        sIdx += 1;
      }
    }

    // Overlays
    for (const ov of activeOverlays) {
      const color = SOURCE_COLORS[ov.source];
      const g = ov.geometry;
      if (g.kind === "key_level") {
        const y = yOfPrice(Number(g.price));
        const line = document.createElementNS(svgNS, "line");
        line.setAttribute("x1", String(padX));
        line.setAttribute("x2", String(w - padX));
        line.setAttribute("y1", String(y));
        line.setAttribute("y2", String(y));
        line.setAttribute("stroke", color);
        line.setAttribute("stroke-width", "1.5");
        line.setAttribute("stroke-dasharray", ov.source === "HUMAN" ? "" : "4 3");
        svg.appendChild(line);
      } else if (g.kind === "zone" || g.kind === "confluence_band") {
        const x1 = xOfTs(g.startTs);
        const x2 = g.endTs ? xOfTs(g.endTs) : w - padX;
        const yTop = yOfPrice(Number(g.upperPrice));
        const yBot = yOfPrice(Number(g.lowerPrice));
        const rect = document.createElementNS(svgNS, "rect");
        rect.setAttribute("x", String(Math.min(x1, x2)));
        rect.setAttribute("y", String(Math.min(yTop, yBot)));
        rect.setAttribute("width", String(Math.max(4, Math.abs(x2 - x1))));
        rect.setAttribute("height", String(Math.max(2, Math.abs(yBot - yTop))));
        rect.setAttribute("fill", `${color}33`);
        rect.setAttribute("stroke", color);
        svg.appendChild(rect);
      } else if (g.kind === "trendline") {
        const line = document.createElementNS(svgNS, "line");
        line.setAttribute("x1", String(xOfTs(g.start.ts)));
        line.setAttribute("y1", String(yOfPrice(Number(g.start.price))));
        line.setAttribute("x2", String(xOfTs(g.end.ts)));
        line.setAttribute("y2", String(yOfPrice(Number(g.end.price))));
        line.setAttribute("stroke", color);
        line.setAttribute("stroke-width", "1.8");
        svg.appendChild(line);
      } else if (g.kind === "channel") {
        for (const seg of [
          [g.upperStart, g.upperEnd],
          [g.lowerStart, g.lowerEnd],
        ] as const) {
          const line = document.createElementNS(svgNS, "line");
          line.setAttribute("x1", String(xOfTs(seg[0].ts)));
          line.setAttribute("y1", String(yOfPrice(Number(seg[0].price))));
          line.setAttribute("x2", String(xOfTs(seg[1].ts)));
          line.setAttribute("y2", String(yOfPrice(Number(seg[1].price))));
          line.setAttribute("stroke", color);
          line.setAttribute("stroke-width", "1.4");
          svg.appendChild(line);
        }
      }
    }

    container.appendChild(svg);

    if (activeOverlays.length > 0) {
      const list = document.createElement("div");
      list.className = "talaria-fallback-overlay-tags";
      list.style.display = "flex";
      list.style.flexWrap = "wrap";
      list.style.gap = "6px";
      list.style.padding = "4px 10px";
      list.style.fontSize = "11px";
      const t = getWorkbenchMessages(this.data.locale ?? "en");
      for (const ov of activeOverlays) {
        const chip = document.createElement("span");
        chip.style.border = `1px solid ${SOURCE_COLORS[ov.source]}`;
        chip.style.borderRadius = "4px";
        chip.style.padding = "1px 6px";
        chip.textContent = `[${t.outputSources[ov.source]}] ${ov.title}`;
        list.appendChild(chip);
      }
      container.appendChild(list);
    }

    this.hostEl.appendChild(container);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.activeHandlers = null;
    if (this.velaChart) {
      try {
        this.velaChart.destroy();
      } catch {
        // Ignore Vela destroy error
      }
      this.velaChart = null;
    }
    this.wrapperEl.remove();
  }
}
