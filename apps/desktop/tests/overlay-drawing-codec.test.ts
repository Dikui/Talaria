import {
  inferOverlayTone,
  matchesOverlayView,
  OVERLAY_TONE_COLORS,
  resolveOverlayBaseColor,
} from "../src/chart/overlay-lifecycle.js";
import { describe, expect, it } from "vitest";
import { assertDecimalStr, type ChartOverlay } from "@talaria/types";
import {
  areOverlayGeometriesEquivalent,
  getOverlayDrawingStyle,
  isEditableDrawingOverlay,
  normalizeDrawingTimestamp,
  overlayToSerializedDrawing,
  quantizePriceToDecimalStr,
  resolvePriceTick,
  serializedDrawingToOverlayGeometry,
} from "../src/chart/overlay-drawing-codec.js";

function makeOverlay(partial: Partial<ChartOverlay> & Pick<ChartOverlay, "overlayId" | "kind" | "geometry">): ChartOverlay {
  return {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    source: "HUMAN",
    title: "Test Overlay",
    lineage: [],
    createdTs: 1_700_000_000_000,
    updatedTs: 1_700_000_000_000,
    active: true,
    ...partial,
  };
}

describe("overlay-drawing-codec", () => {
  it("uses structural level independently from analysis timeframe and keeps legacy marks visible", () => {
    const legacy = makeOverlay({
      overlayId: "trend", source: "AI", timeframe: "15m", kind: "trendline",
      geometry: { kind: "trendline", start: { ts: 100, price: assertDecimalStr("10") },
        end: { ts: 200, price: assertDecimalStr("12") } },
    });
    expect(matchesOverlayView(legacy, {}, "1w")).toBe(true);
    const trend: ChartOverlay = { ...legacy, lifecycle: {
      level: "1d", status: "active", reason: "daily lows",
      purposes: [{ kind: "structure", description: "support" }, { kind: "trade", description: "target" }],
    } };
    expect(matchesOverlayView(trend, { purpose: "trade" }, "4h")).toBe(true);
    expect(matchesOverlayView(trend, {}, "1w")).toBe(false);
    expect(matchesOverlayView(trend, { level: "all" }, "1w")).toBe(true);
    expect(matchesOverlayView(trend, { purpose: "observation" })).toBe(false);
    expect(overlayToSerializedDrawing(trend, { includeLabelText: true })).toMatchObject({
      style: { lineWidth: 2.5, lineColor: "#7c93b0" }, text: { value: "[1D] Test Overlay" },
    });
    trend.lifecycle!.status = "dormant";
    // Unified default dormant visibility across HUMAN / SCRIPT / AI
    expect(matchesOverlayView(trend)).toBe(true);
    expect(matchesOverlayView(trend, { status: "active" })).toBe(false);
    expect(matchesOverlayView(trend, { status: "dormant" })).toBe(true);
    expect(overlayToSerializedDrawing(trend)?.style.lineColor).toBe("#7c93b080");
  });

  it("quantizes canvas prices to DecimalStr by priceTick or priceScale without IEEE-754 noise", () => {
    expect(resolvePriceTick({ priceTick: "0.10", priceScale: 2 })).toBe("0.1");
    expect(resolvePriceTick({ priceScale: 2 })).toBe("0.01");
    expect(resolvePriceTick({ priceScale: 0 })).toBe("1");

    expect(
      quantizePriceToDecimalStr(67420.54321, { priceTick: "0.1", priceScale: 1 }),
    ).toBe("67420.5");
    expect(
      quantizePriceToDecimalStr(0.1 + 0.2, { priceScale: 4 }),
    ).toBe("0.3");
    expect(
      quantizePriceToDecimalStr(3412.77, { priceTick: "0.5", priceScale: 2 }),
    ).toBe("3413");
  });

  it("normalizes timestamps to non-negative integer milliseconds", () => {
    expect(normalizeDrawingTimestamp(1_700_000_123_456.78)).toBe(1_700_000_123_457);
    expect(normalizeDrawingTimestamp(-500)).toBe(0);
  });

  it("round-trips all 5 editable geometries between ChartOverlay and Vela SerializedDrawing", () => {
    const spec = { priceTick: "0.1", priceScale: 1 };

    const keyLevel = makeOverlay({
      overlayId: "ov-kl",
      kind: "key_level",
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("67420.5"),
        startTs: 1_700_000_000_000,
      },
    });
    const trendline = makeOverlay({
      overlayId: "ov-tl",
      kind: "trendline",
      geometry: {
        kind: "trendline",
        start: { ts: 1_700_000_000_000, price: assertDecimalStr("66000.1") },
        end: { ts: 1_700_000_300_000, price: assertDecimalStr("68000.9") },
        extendRight: true,
      },
    });
    const zone = makeOverlay({
      overlayId: "ov-zone",
      kind: "zone",
      geometry: {
        kind: "zone",
        upperPrice: assertDecimalStr("67500.5"),
        lowerPrice: assertDecimalStr("66800.2"),
        startTs: 1_700_000_000_000,
        endTs: 1_700_000_600_000,
      },
    });
    const channel = makeOverlay({
      overlayId: "ov-ch",
      kind: "channel",
      geometry: {
        kind: "channel",
        lowerStart: { ts: 1_700_000_000_000, price: assertDecimalStr("66000") },
        lowerEnd: { ts: 1_700_000_300_000, price: assertDecimalStr("67000") },
        upperStart: { ts: 1_700_000_000_000, price: assertDecimalStr("66500") },
        upperEnd: { ts: 1_700_000_300_000, price: assertDecimalStr("67500") },
        extendRight: false,
      },
    });
    const annotation = makeOverlay({
      overlayId: "ov-ann",
      kind: "annotation",
      geometry: {
        kind: "annotation",
        anchor: { ts: 1_700_000_120_000, price: assertDecimalStr("67200.4") },
        text: "Breakout retest",
      },
    });

    for (const overlay of [keyLevel, trendline, zone, channel, annotation]) {
      const serialized = overlayToSerializedDrawing(overlay);
      expect(serialized).not.toBeNull();
      const roundTripped = serializedDrawingToOverlayGeometry(
        serialized!,
        spec,
        overlay.geometry,
      );
      expect(roundTripped).not.toBeNull();
      expect(areOverlayGeometriesEquivalent(overlay.geometry, roundTripped!)).toBe(true);
    }
  });

  it("handles inverted parallel channel offset when offset handle is dragged below baseline", () => {
    const invertedChannel = {
      type: "parallelchannel" as const,
      anchors: [
        { time: 1_700_000_000_000.4, price: 67000.04 },
        { time: 1_700_000_300_000.6, price: 67500.06 },
        { time: 1_700_000_150_000, price: 66750.05 }, // -500 below midpoint (67250.05)
      ],
      style: getOverlayDrawingStyle("HUMAN"),
    };
    const geom = serializedDrawingToOverlayGeometry(invertedChannel, {
      priceTick: "0.1",
      priceScale: 1,
    });
    expect(geom).toEqual({
      kind: "channel",
      upperStart: { ts: 1_700_000_000_000, price: "67000" },
      upperEnd: { ts: 1_700_000_300_001, price: "67500.1" },
      lowerStart: { ts: 1_700_000_000_000, price: "66500" },
      lowerEnd: { ts: 1_700_000_300_001, price: "67000.1" },
    });
  });

  it("keeps confluence bands read-only", () => {
    const band = makeOverlay({
      overlayId: "band-1",
      kind: "confluence_band",
      source: "SCRIPT",
      geometry: {
        kind: "confluence_band",
        upperPrice: assertDecimalStr("67100"),
        lowerPrice: assertDecimalStr("66900"),
        startTs: 1_700_000_000_000,
      },
    });
    const detLevel = makeOverlay({
      overlayId: "det-1",
      kind: "key_level",
      source: "SCRIPT",
      pluginId: "structure.key-levels",
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("67000"),
        startTs: 1_700_000_000_000,
      },
    });

    expect(isEditableDrawingOverlay(band)).toBe(false);
    expect(isEditableDrawingOverlay(detLevel)).toBe(true);
    expect(overlayToSerializedDrawing(band)).toBeNull();
  });

  it("returns null for empty text annotation so incomplete inline edits are not persisted", () => {
    const emptyText = {
      type: "text" as const,
      anchors: [{ time: 1_700_000_000_000, price: 67000 }],
      style: getOverlayDrawingStyle("HUMAN"),
      text: {
        value: "   ",
        size: "small" as const,
        hAlign: "left" as const,
        vAlign: "top" as const,
      },
    };
    expect(serializedDrawingToOverlayGeometry(emptyText, { priceTick: "0.1" })).toBeNull();
  });

  it("round-trips extended drawing tools (fib, position, hray, vline, arrow, freehand, callout) with style, text, and props", () => {
    const spec = { priceTick: "0.1", priceScale: 1 };

    const fibOverlay = makeOverlay({
      overlayId: "ov-fib",
      kind: "drawing",
      title: "Fib Retracement 66000 → 68000",
      geometry: {
        kind: "drawing",
        drawingType: "fibretracement",
        anchors: [
          { ts: 1_700_000_000_000, price: assertDecimalStr("66000") },
          { ts: 1_700_000_600_000, price: assertDecimalStr("68000") },
        ],
        style: {
          lineColor: "#2962ff",
          lineWidth: 1,
          lineStyle: "solid",
          extendRight: true,
        },
        props: {
          reverse: false,
          levels: [
            { ratio: 0.5, color: "#f59e0b", enabled: true },
            { ratio: 0.618, color: "#10b981", enabled: true },
          ],
        },
      },
    });

    const positionOverlay = makeOverlay({
      overlayId: "ov-pos",
      kind: "drawing",
      title: "Position @ 67000",
      geometry: {
        kind: "drawing",
        drawingType: "position",
        anchors: [
          { ts: 1_700_000_000_000, price: assertDecimalStr("67000") },
          { ts: 1_700_000_300_000, price: assertDecimalStr("66500") },
          { ts: 1_700_000_600_000, price: assertDecimalStr("68500") },
        ],
        style: {
          lineColor: "#2962ff",
          lineWidth: 2,
          lineStyle: "solid",
        },
        props: {
          riskPercent: 1.5,
          accountBalance: 25000,
          profitColor: "#089981",
          lossColor: "#f23645",
        },
      },
    });

    const hrayOverlay = makeOverlay({
      overlayId: "ov-hray",
      kind: "drawing",
      title: "Horizontal Ray @ 67250.5",
      geometry: {
        kind: "drawing",
        drawingType: "hray",
        anchors: [{ ts: 1_700_000_000_000, price: assertDecimalStr("67250.5") }],
        style: { lineColor: "#38bdf8", lineWidth: 2, lineStyle: "dashed" },
      },
    });

    const vlineOverlay = makeOverlay({
      overlayId: "ov-vline",
      kind: "drawing",
      title: "Vertical Line",
      geometry: {
        kind: "drawing",
        drawingType: "vline",
        anchors: [{ ts: 1_700_000_120_000, price: assertDecimalStr("67000") }],
        style: { lineColor: "#a855f7", lineWidth: 1, lineStyle: "dotted" },
      },
    });

    const freehandOverlay = makeOverlay({
      overlayId: "ov-freehand",
      kind: "drawing",
      title: "Brush 67000 → 67300",
      geometry: {
        kind: "drawing",
        drawingType: "freehand",
        anchors: [
          { ts: 1_700_000_000_000, price: assertDecimalStr("67000") },
          { ts: 1_700_000_060_000, price: assertDecimalStr("67150.2") },
          { ts: 1_700_000_120_000, price: assertDecimalStr("67300") },
        ],
        style: { lineColor: "#f472b6", lineWidth: 2, lineStyle: "solid" },
      },
    });

    const calloutOverlay = makeOverlay({
      overlayId: "ov-callout",
      kind: "drawing",
      title: "Callout: Sweep low",
      geometry: {
        kind: "drawing",
        drawingType: "callout",
        anchors: [
          { ts: 1_700_000_000_000, price: assertDecimalStr("66800") },
          { ts: 1_700_000_180_000, price: assertDecimalStr("67400") },
        ],
        text: {
          value: "Sweep low",
          size: "normal",
          hAlign: "center",
          vAlign: "center",
        },
        style: {
          lineColor: "#2962ff",
          lineWidth: 1,
          lineStyle: "solid",
          fillColor: "#2962ffd9",
        },
      },
    });

    for (const overlay of [
      fibOverlay,
      positionOverlay,
      hrayOverlay,
      vlineOverlay,
      freehandOverlay,
      calloutOverlay,
    ]) {
      expect(isEditableDrawingOverlay(overlay)).toBe(true);
      const serialized = overlayToSerializedDrawing(overlay);
      expect(serialized).not.toBeNull();
      // Line/Fib tools must not have fillColor injected when absent
      if (overlay.overlayId === "ov-fib" || overlay.overlayId === "ov-hray") {
        expect(serialized?.style.fillColor).toBeUndefined();
      }
      const roundTripped = serializedDrawingToOverlayGeometry(serialized!, spec, overlay.geometry);
      expect(roundTripped).not.toBeNull();
      expect(areOverlayGeometriesEquivalent(overlay.geometry, roundTripped!)).toBe(true);
    }

    // Arrow tool gets arrowRight: true by default when omitted in style
    const arrowSerialized = overlayToSerializedDrawing(
      makeOverlay({
        overlayId: "ov-arrow",
        kind: "drawing",
        geometry: {
          kind: "drawing",
          drawingType: "arrow",
          anchors: [
            { ts: 1_700_000_000_000, price: assertDecimalStr("67000") },
            { ts: 1_700_000_180_000, price: assertDecimalStr("67500") },
          ],
        },
      }),
    );
    expect(arrowSerialized?.style.arrowRight).toBe(true);

    // Canonical props equivalence ignores object key insertion order
    expect(
      areOverlayGeometriesEquivalent(
        {
          kind: "drawing",
          drawingType: "position",
          anchors: [{ ts: 1_700_000_000_000, price: assertDecimalStr("67000") }],
          props: { a: 1, nested: { x: true, y: 2 } },
        },
        {
          kind: "drawing",
          drawingType: "position",
          anchors: [{ ts: 1_700_000_000_000, price: assertDecimalStr("67000") }],
          props: { nested: { y: 2, x: true }, a: 1 },
        },
      ),
    ).toBe(true);
  });

  it("records spec.priceScaleMode for new trendlines and channels while preserving prevGeometry on edit", () => {
    const newTrendline = serializedDrawingToOverlayGeometry(
      {
        type: "trendline",
        anchors: [
          { time: 1_700_000_000_000, price: 66000 },
          { time: 1_700_000_300_000, price: 68000 },
        ],
        style: { lineColor: "#f59e0b", lineWidth: 2, lineStyle: "solid" },
      },
      { priceTick: "0.5", priceScale: 1, priceScaleMode: "log" },
    );
    expect(newTrendline).toMatchObject({
      kind: "trendline",
      priceScaleMode: "log",
    });

    const editedTrendline = serializedDrawingToOverlayGeometry(
      {
        type: "trendline",
        anchors: [
          { time: 1_700_000_000_000, price: 66500 },
          { time: 1_700_000_300_000, price: 68500 },
        ],
        style: { lineColor: "#f59e0b", lineWidth: 2, lineStyle: "solid" },
      },
      { priceTick: "0.5", priceScale: 1, priceScaleMode: "linear" },
      newTrendline!,
    );
    expect(editedTrendline).toMatchObject({
      kind: "trendline",
      priceScaleMode: "log",
    });

    const newChannel = serializedDrawingToOverlayGeometry(
      {
        type: "parallelchannel",
        anchors: [
          { time: 1_700_000_000_000, price: 66000 },
          { time: 1_700_000_300_000, price: 67000 },
          { time: 1_700_000_150_000, price: 67500 },
        ],
        style: { lineColor: "#f59e0b", lineWidth: 2, lineStyle: "solid" },
      },
      { priceTick: "0.5", priceScale: 1, priceScaleMode: "log" },
    );
    expect(newChannel).toMatchObject({
      kind: "channel",
      priceScaleMode: "log",
    });
  });

  it("places the complete price zone title outside its right edge", () => {
    const zone = makeOverlay({
      overlayId: "ai-zone",
      kind: "zone",
      source: "AI",
      title: "前高区｜观察回踩",
      geometry: {
        kind: "zone",
        lowerPrice: assertDecimalStr("50000"),
        upperPrice: assertDecimalStr("50050"),
        startTs: 1_700_000_000_000,
      },
    });
    expect(overlayToSerializedDrawing(zone)?.text).toMatchObject({
      value: zone.title,
      outsideRight: true,
    });
  });

  it("enables dashed 50% Box midline props for structure.trading-range zones without altering ordinary zones", () => {
    const rangeOverlay = makeOverlay({
      overlayId: "ov-range-codec-1",
      kind: "zone",
      source: "SCRIPT",
      pluginId: "structure.trading-range",
      title: "Trading Range (68000-70000 | Mid 69000)",
      geometry: {
        kind: "zone",
        lowerPrice: assertDecimalStr("68000"),
        upperPrice: assertDecimalStr("70000"),
        startTs: 1_700_000_000_000,
        endTs: 1_700_043_200_000,
      },
    });
    const fvgOverlay = makeOverlay({
      overlayId: "ov-fvg-codec-1",
      kind: "zone",
      source: "SCRIPT",
      pluginId: "structure.fvg",
      title: "Bullish FVG",
      geometry: {
        kind: "zone",
        lowerPrice: assertDecimalStr("68200"),
        upperPrice: assertDecimalStr("68600"),
        startTs: 1_700_000_000_000,
      },
    });

    const rangeDrawing = overlayToSerializedDrawing(rangeOverlay, { fallbackEndTs: 1_700_086_400_000 });
    expect(rangeDrawing).toMatchObject({
      type: "box",
      props: { midline: true, midStyle: "dashed" },
    });

    const fvgDrawing = overlayToSerializedDrawing(fvgOverlay, { fallbackEndTs: 1_700_086_400_000 });
    expect(fvgDrawing?.props).toBeUndefined();
  });

  it("round-trips structure.auto-trendlines and structure.auto-fibonacci while keeping source styling isolated", () => {
    const spec = { priceTick: "0.1", priceScale: 1 };
    const tlChannel = makeOverlay({
      overlayId: "structure.auto-trendlines:BINANCE:BTC-USDT-PERP:1h:auto-tl:pivot:channel_upper:1:2:3:log:wick",
      kind: "trendline",
      source: "SCRIPT",
      pluginId: "structure.auto-trendlines",
      title: "Auto Channel Upper Resistance (2 hits | 80)",
      geometry: {
        kind: "trendline",
        start: { ts: 1_700_000_000_000, price: assertDecimalStr("66000") },
        end: { ts: 1_700_003_600_000, price: assertDecimalStr("67000") },
        extendRight: true,
        priceScaleMode: "log",
      },
    });
    const fibGp = makeOverlay({
      overlayId: "structure.auto-fibonacci:BINANCE:BTC-USDT-PERP:1h:auto-fib:gp:1:2:linear:classic_618_65",
      kind: "zone",
      source: "SCRIPT",
      pluginId: "structure.auto-fibonacci",
      title: "Fib Golden Pocket (0.618-0.65 | Support 66200-66300)",
      geometry: {
        kind: "zone",
        lowerPrice: assertDecimalStr("66200"),
        upperPrice: assertDecimalStr("66300"),
        startTs: 1_700_000_000_000,
      },
    });
    const fibExt = makeOverlay({
      overlayId: "structure.auto-fibonacci:BINANCE:BTC-USDT-PERP:1h:auto-fib:ext:1.618:1:2:linear",
      kind: "key_level",
      source: "SCRIPT",
      pluginId: "structure.auto-fibonacci",
      title: "Fib Ext 1.618 (Bullish Target 69500)",
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("69500"),
        startTs: 1_700_000_000_000,
      },
    });
    const aiTrendline = makeOverlay({
      overlayId: "ai-tl-1",
      kind: "trendline",
      source: "AI",
      title: "Agent Trendline",
      geometry: {
        kind: "trendline",
        start: { ts: 1_700_000_000_000, price: assertDecimalStr("66100") },
        end: { ts: 1_700_003_600_000, price: assertDecimalStr("66800") },
      },
    });

    const tlDrawing = overlayToSerializedDrawing(tlChannel, { fallbackEndTs: 1_700_010_800_000 })!;
    expect(tlDrawing.style).toMatchObject({
      lineColor: "#e05260",
      lineStyle: "dotted",
      lineWidth: 1.5,
      extendRight: true,
    });
    expect(tlDrawing.props).toEqual({ priceScaleMode: "log" });
    expect(tlDrawing.text?.value).toContain("Auto Channel Upper");
    const tlRoundTrip = serializedDrawingToOverlayGeometry(tlDrawing, spec)!;
    expect(areOverlayGeometriesEquivalent(tlChannel.geometry, tlRoundTrip)).toBe(true);

    const gpDrawing = overlayToSerializedDrawing(fibGp, { fallbackEndTs: 1_700_010_800_000 })!;
    expect(gpDrawing.style).toMatchObject({
      lineColor: "#14b8a6",
      lineStyle: "dashed",
      fillOpacity: 0.22,
    });
    expect(gpDrawing.text?.hAlign).toBe("right");

    const extDrawing = overlayToSerializedDrawing(fibExt, { fallbackEndTs: 1_700_010_800_000 })!;
    expect(extDrawing.type).toBe("hray");
    expect(extDrawing.style.lineStyle).toBe("dotted");
    const extRoundTrip = serializedDrawingToOverlayGeometry(extDrawing, spec, fibExt.geometry)!;
    expect(areOverlayGeometriesEquivalent(fibExt.geometry, extRoundTrip)).toBe(true);

    // Standalone human hray without key_level prevGeometry remains extended drawing
    const humanHrayGeom = serializedDrawingToOverlayGeometry(
      {
        type: "hray",
        anchors: [{ time: 1_700_000_000_000, price: 69500 }],
        style: { lineColor: "#f59e0b", lineWidth: 2, lineStyle: "solid" },
      },
      spec,
    )!;
    expect(humanHrayGeom.kind).toBe("drawing");

    const aiDrawing = overlayToSerializedDrawing(aiTrendline)!;
    expect(aiDrawing.style.lineColor).toBe("#7c93b0");
  });

  it("suppresses inline hline/hray key-level text only when suppressInlineKeyLevelLabel is enabled", () => {
    const aiLevel = makeOverlay({
      overlayId: "ov-ai-hl",
      kind: "key_level",
      source: "AI",
      title: "AI 4H Supply Zone",
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("67800"),
        startTs: 1_700_000_000_000,
      },
    });
    const fibRay = makeOverlay({
      overlayId: "ov-fib:ret:0.618:1",
      kind: "key_level",
      source: "SCRIPT",
      pluginId: "structure.auto-fibonacci",
      title: "Fib 0.618",
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("66900"),
        startTs: 1_700_000_000_000,
      },
    });

    // Backward-compatible default retains inline text
    expect(overlayToSerializedDrawing(aiLevel)?.text?.value).toBe("AI 4H Supply Zone");
    expect(overlayToSerializedDrawing(fibRay)?.text?.value).toBe("Fib 0.618");

    // Opt-in suppression omits inline text so the clustered React overlay is the sole label source
    expect(
      overlayToSerializedDrawing(aiLevel, { suppressInlineKeyLevelLabel: true })?.text,
    ).toBeUndefined();
    expect(
      overlayToSerializedDrawing(fibRay, { suppressInlineKeyLevelLabel: true })?.text,
    ).toBeUndefined();
    // Explicit includeLabelText overrides suppression
    expect(
      overlayToSerializedDrawing(aiLevel, {
        suppressInlineKeyLevelLabel: true,
        includeLabelText: true,
      })?.text?.value,
    ).toBe("AI 4H Supply Zone");
  });

  it("infers semantic tones, respects explicit color precedence, and stops overwriting AI drawing lineColor", () => {
    const kl = (
      overlayId: string,
      title: string,
      extras: Partial<ChartOverlay> = {},
    ): ChartOverlay =>
      makeOverlay({
        overlayId,
        source: "AI",
        kind: "key_level",
        title,
        geometry: {
          kind: "key_level",
          price: assertDecimalStr("50000"),
          startTs: 1_700_000_000_000,
        },
        ...extras,
      });

    // Role / title / polarity flip inference
    expect(inferOverlayTone(kl("a1", "四小时支阻转换反压带 48,723–48,828.3"))).toBe("resistance");
    expect(inferOverlayTone(kl("a2", "前高转支撑 48,006"))).toBe("support");
    expect(
      inferOverlayTone(
        kl("a3", "四小时上升支撑破位反抽", {
          lifecycle: {
            level: "4h",
            role: "破位反抽观察",
            status: "active",
            reason: "broken below",
            purposes: [{ kind: "observation", description: "retest" }],
          },
        }),
      ),
    ).toBe("resistance");
    expect(
      inferOverlayTone(
        kl("a4", "关键位", {
          lifecycle: {
            level: "4h",
            invalidation: { kind: "close_above", price: assertDecimalStr("50000"), timeframe: "4h" },
            status: "active",
            reason: "thesis invalidation",
            purposes: [{ kind: "observation", description: "watch" }],
          },
        }),
      ),
    ).toBe("invalidation");
    expect(inferOverlayTone(kl("a5", "破位实体等距目标 45,638.6"))).toBe("target");
    expect(inferOverlayTone(kl("a6", "未分类观察线"))).toBe("neutral");
    expect(inferOverlayTone(kl("fvg-bullish:BTC:4h:1", "Zone"))).toBe("support");
    expect(inferOverlayTone(kl("fvg-bearish:BTC:4h:1", "Zone"))).toBe("resistance");
    expect(inferOverlayTone(kl("swing-low:BTC:4h:1", "Level"))).toBe("support");
    expect(inferOverlayTone(kl("swing-high:BTC:4h:1", "Level"))).toBe("resistance");
    expect(
      inferOverlayTone(
        kl("structure.auto-fibonacci:BTC:4h:auto-fib:ext:1.618:1:2", "Fib", {
          pluginId: "structure.auto-fibonacci",
        }),
      ),
    ).toBe("target");

    // Do not infer tone from multi-purpose descriptions
    expect(
      inferOverlayTone(
        kl("a7", "中性结构线", {
          lifecycle: {
            level: "1d",
            status: "active",
            reason: "multi purpose",
            purposes: [
              { kind: "structure", description: "support" },
              { kind: "trade", description: "target" },
            ],
          },
        }),
      ),
    ).toBe("neutral");

    // Explicit precedence: geometry.color > lifecycle.color > lifecycle.tone > inferred
    const toneOverride = kl("p1", "阻力位", {
      lifecycle: {
        level: "4h",
        tone: "support",
        status: "active",
        reason: "explicit tone",
        purposes: [{ kind: "structure", description: "override" }],
      },
    });
    expect(resolveOverlayBaseColor(toneOverride)).toBe(OVERLAY_TONE_COLORS.support);

    const lifecycleColorOverride = kl("p2", "阻力位", {
      lifecycle: {
        level: "4h",
        tone: "support",
        color: "#22d3ee",
        status: "active",
        reason: "explicit lifecycle color",
        purposes: [{ kind: "structure", description: "override" }],
      },
    });
    expect(resolveOverlayBaseColor(lifecycleColorOverride)).toBe("#22d3ee");

    const geometryColorOverride = kl("p3", "阻力位", {
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("50000"),
        startTs: 1_700_000_000_000,
        color: "#ec4899",
      },
      lifecycle: {
        level: "4h",
        tone: "support",
        color: "#22d3ee",
        status: "active",
        reason: "explicit geometry color",
        purposes: [{ kind: "structure", description: "override" }],
      },
    });
    expect(resolveOverlayBaseColor(geometryColorOverride)).toBe("#ec4899");

    // Preserve AI drawing explicit style.lineColor even when lifecycle is present
    const aiDrawingWithLifecycle = makeOverlay({
      overlayId: "ov-ai-fib-1",
      source: "AI",
      kind: "drawing",
      title: "AI Fib",
      geometry: {
        kind: "drawing",
        drawingType: "fibretracement",
        anchors: [
          { ts: 1_700_000_000_000, price: assertDecimalStr("49000") },
          { ts: 1_700_000_060_000, price: assertDecimalStr("51000") },
        ],
        style: { lineColor: "#38bdf8", lineWidth: 1.5, lineStyle: "dashed" },
      },
      lifecycle: {
        level: "4h",
        status: "active",
        reason: "pullback gauge",
        purposes: [{ kind: "structure", description: "fib" }],
      },
    });
    expect(overlayToSerializedDrawing(aiDrawingWithLifecycle)?.style.lineColor).toBe("#38bdf8");
    const dormantAiDrawing: ChartOverlay = {
      ...aiDrawingWithLifecycle,
      lifecycle: { ...aiDrawingWithLifecycle.lifecycle!, status: "dormant" },
    };
    expect(overlayToSerializedDrawing(dormantAiDrawing)?.style.lineColor).toBe("#38bdf880");
  });
});
