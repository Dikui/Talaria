import { describe, expect, it } from "vitest";
import {
  DrawingSceneRenderer,
  EMPTY_DRAWING_SET,
  type DrawingSet,
} from "../src/renderers/shared/DrawingSceneRenderer";
import type { DrawingLine } from "../src/core/model/drawings";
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
});
