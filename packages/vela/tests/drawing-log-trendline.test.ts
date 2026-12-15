import { describe, expect, it } from "vitest";
import {
  DrawingSceneRenderer,
  EMPTY_DRAWING_SET,
  type DrawingSet,
} from "../src/renderers/shared/DrawingSceneRenderer";
import { TrendLine, HorizontalRay } from "../src/core/drawings";
import { DrawingPainter } from "../src/renderers/native/drawings/DrawingPainter";
import { computePaneScale } from "../src/renderers/native/core/autoscale";
import type { Projector } from "../src/core/drawings/geometry";
import type { DrawingLabel, DrawingLine } from "../src/core/model/drawings";
import type { IndicatorModel } from "../src/core/model/indicator";
import type { OHLCV } from "../src/core/model/ohlcv";
import type { VelaTheme } from "../src/core/options";

const theme = { fontFamily: "sans-serif", textColor: "#ddd" } as VelaTheme;

function captureCtx() {
  const paths: Array<Array<[number, number]>> = [];
  let current: Array<[number, number]> = [];
  const ctx = {
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    textBaseline: "alphabetic",
    font: "",
    textAlign: "start",
    save() {},
    restore() {},
    beginPath() {
      current = [];
    },
    closePath() {},
    moveTo(x: number, y: number) {
      current.push([x, y]);
    },
    lineTo(x: number, y: number) {
      current.push([x, y]);
    },
    stroke() {
      if (current.length > 0) {
        paths.push(current);
      }
    },
    fill() {},
    setLineDash() {},
    arcTo() {},
    arc() {},
    fillRect() {},
    strokeRect() {},
    strokeText() {},
    fillText() {},
    measureText: () => ({ width: 10 }),
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, paths };
}

function makeLine(over: Partial<DrawingLine>): DrawingLine {
  return {
    id: "ln-1",
    paneId: "price",
    xloc: "bar_index",
    x1: 100,
    y1: 100,
    x2: 300,
    y2: 400,
    extend: "none",
    color: "#06b6d4",
    invisible: false,
    width: 2,
    style: "dashed",
    arrowLeft: false,
    arrowRight: false,
    ...over,
  };
}

describe("DrawingSceneRenderer — log-scale trendline rendering", () => {
  it("renders priceScaleMode='log' along the exact exponential curve on a linear yOf scale and supports extend='right'", () => {
    const set: DrawingSet = {
      ...EMPTY_DRAWING_SET,
      lines: [makeLine({ priceScaleMode: "log", extend: "right" })],
    };
    const scene = new DrawingSceneRenderer(
      { timeToLogical: (ms) => ms, barAt: () => null, theme },
      set,
    );
    const rec = captureCtx();
    // Linear yOf: y = price directly so we can inspect rendered prices along sampled X
    scene.render(rec.ctx, 500, 1000, (l) => l, (p) => p);

    expect(rec.paths).toHaveLength(1);
    const pts = rec.paths[0]!;
    expect(pts.length).toBeGreaterThan(10);
    // Start anchor at x=100, price=100; end extended to W+2 = 502
    expect(pts[0]![0]).toBeCloseTo(100, 6);
    expect(pts[0]![1]).toBeCloseTo(100, 6);
    expect(pts[pts.length - 1]![0]).toBeCloseTo(502, 6);

    // Midpoint x=200 (halfway between x1=100 and x2=300) must equal geometric mean sqrt(100*400) = 200, NOT linear 250!
    // Check exponential fidelity at every sampled point
    for (const [x, y] of pts) {
      const expected = 100 * Math.pow(4, (x - 100) / 200);
      expect(y).toBeCloseTo(expected, 4);
    }
  });

  it("maps priceScaleMode='log' to a straight collinear line when yOf itself is logarithmic", () => {
    const set: DrawingSet = {
      ...EMPTY_DRAWING_SET,
      lines: [makeLine({ priceScaleMode: "log", extend: "none" })],
    };
    const scene = new DrawingSceneRenderer(
      { timeToLogical: (ms) => ms, barAt: () => null, theme },
      set,
    );
    const rec = captureCtx();
    const logYOf = (p: number) => (p > 0 ? Math.log(p) * 100 : null);
    scene.render(rec.ctx, 500, 1000, (l) => l, logYOf);

    expect(rec.paths).toHaveLength(1);
    const pts = rec.paths[0]!;
    const [ax, ay] = pts[0]!;
    const [bx, by] = pts[pts.length - 1]!;
    const slope = (by - ay) / (bx - ax);
    for (const [x, y] of pts) {
      expect(y).toBeCloseTo(ay + slope * (x - ax), 6);
    }
  });

  it("keeps linear and default lines as single 2-point segments", () => {
    const set: DrawingSet = {
      ...EMPTY_DRAWING_SET,
      lines: [makeLine({ priceScaleMode: "linear", extend: "none" })],
    };
    const scene = new DrawingSceneRenderer(
      { timeToLogical: (ms) => ms, barAt: () => null, theme },
      set,
    );
    const rec = captureCtx();
    scene.render(rec.ctx, 500, 1000, (l) => l, (p) => p);
    expect(rec.paths).toHaveLength(1);
    expect(rec.paths[0]).toEqual([
      [100, 100],
      [300, 400],
    ]);
  });

  it("relaxes overlapping right-edge labels and collapses redundant Fib 0.618 inside Golden Pocket", () => {
    const labels: DrawingLabel[] = [
      {
        id: "gp",
        paneId: "price",
        xloc: "bar_index",
        x: 480,
        y: 200,
        yloc: "price",
        text: "GP 0.618-0.65",
        style: "none",
        size: "tiny",
        textAlign: "left",
        fontFamily: "monospace",
      },
      {
        id: "fib618",
        paneId: "price",
        xloc: "bar_index",
        x: 480,
        y: 203, // within 14px of GP -> should be collapsed!
        yloc: "price",
        text: "Fib 0.618 · 46805.9",
        style: "none",
        size: "tiny",
        textAlign: "left",
        fontFamily: "monospace",
      },
      {
        id: "tl1",
        paneId: "price",
        xloc: "bar_index",
        x: 480,
        y: 204, // collides with GP -> should be pushed down by >= 15px!
        yloc: "price",
        text: "TL Sup · 3h · S75",
        style: "none",
        size: "tiny",
        textAlign: "left",
        fontFamily: "monospace",
      },
    ];

    const drawn: Array<{ text: string; x: number; y: number }> = [];
    const base = captureCtx();
    const ctx = {
      ...base.ctx,
      fillText(text: string, x: number, y: number) {
        drawn.push({ text, x, y });
      },
    } as unknown as CanvasRenderingContext2D;

    const scene = new DrawingSceneRenderer(
      { timeToLogical: (ms) => ms, barAt: () => null, theme },
      { ...EMPTY_DRAWING_SET, labels },
    );
    scene.render(ctx, 500, 400, (l) => l, (p) => p);

    expect(drawn.some((d) => d.text.startsWith("Fib 0.618"))).toBe(false);
    expect(drawn).toHaveLength(2);
    expect(drawn[1]!.y - drawn[0]!.y).toBeGreaterThanOrEqual(15);
    // Leader line emitted for pushed label
    expect(base.paths.length).toBeGreaterThanOrEqual(1);
  });
});

describe("Native TrendLine log-scale, HorizontalRay right label, and PriceLine autoscale exclusion", () => {
  it("serializes props.priceScaleMode, paints log curves, and hit-tests curved segments in DrawingPainter/TrendLine", () => {
    const tl = new TrendLine({
      id: "tl-log-1",
      paneId: "price",
      anchors: [
        { time: 100, price: 100 },
        { time: 300, price: 400 },
      ],
      style: { lineColor: "#06b6d4", lineWidth: 2, lineStyle: "dashed", extendRight: true },
      props: { priceScaleMode: "log" },
    });
    expect(tl.serialize().props).toEqual({ priceScaleMode: "log" });

    const linearProj: Projector = {
      width: 500,
      height: 1000,
      xOf: (t) => t,
      yOf: (p) => p,
      pxToPoint: (x, y) => ({ time: x, price: y }),
      paneIdAtY: () => "price",
    };

    // At x=200 (midpoint), geometric mean = 200 (linear chord would be y=250)
    expect(tl.hitTest(200, 200, linearProj, 4)).toBe(true);
    expect(tl.hitTest(200, 250, linearProj, 4)).toBe(false);

    const rec = captureCtx();
    const painter = new DrawingPainter();
    painter.paintAll(
      rec.ctx,
      [tl],
      linearProj,
      { ...theme, background: "#0f172a" } as VelaTheme,
    );
    expect(rec.paths).toHaveLength(1);
    expect(rec.paths[0]!.length).toBeGreaterThan(10);
  });

  it("right-aligns hray/hline text when hAlign='right' and excludes includeInAutoscale=false PriceLines", () => {
    const ray = new HorizontalRay({
      id: "ray-fib",
      paneId: "price",
      anchors: [{ time: 200, price: 500 }],
      style: { lineColor: "#06b6d4", lineWidth: 1, lineStyle: "dotted" },
      text: { value: "Ext 1.618 · 500", color: "#06b6d4", size: "tiny", hAlign: "right", vAlign: "bottom" },
    });
    const proj: Projector = {
      width: 800,
      height: 400,
      xOf: (t) => t,
      yOf: (p) => p,
      pxToPoint: (x, y) => ({ time: x, price: y }),
      paneIdAtY: () => "price",
    };
    const texts: Array<{ x: number; align: string }> = [];
    const base = captureCtx();
    let curAlign = "left";
    const ctx = {
      ...base.ctx,
      set textAlign(v: string) {
        curAlign = v;
      },
      get textAlign() {
        return curAlign;
      },
      fillText(_t: string, x: number) {
        texts.push({ x, align: curAlign });
      },
    } as unknown as CanvasRenderingContext2D;

    const painter = new DrawingPainter();
    painter.paintAll(ctx, [ray], proj, { ...theme, background: "#0f172a" } as VelaTheme);
    expect(texts[0]).toEqual({ x: 794, align: "right" });

    const bars: OHLCV[] = [
      { time: 1, open: 100, high: 110, low: 95, close: 105, volume: 10 },
      { time: 2, open: 105, high: 112, low: 100, close: 108, volume: 10 },
    ];
    const model: IndicatorModel = {
      id: "ind-1",
      title: "Fib",
      overlay: true,
      paneHint: "price",
      series: [],
      fills: [],
      backgrounds: [],
      inputs: [],
      inputValues: {},
      priceLines: [
        { id: "ret", paneId: "price", price: 105 },
        { id: "ext", paneId: "price", price: 350, includeInAutoscale: false },
      ],
    };
    const scale = computePaneScale([model], bars, true, 0, 1);
    expect(scale.max).toBeLessThan(150);
  });
});
