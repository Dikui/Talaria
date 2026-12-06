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

  it("keeps microstructure primitives and confluence bands read-only", () => {
    const wall = makeOverlay({
      overlayId: "wall-1",
      kind: "zone",
      source: "DETERMINISTIC",
      pluginId: "indicator.orderbook-liquidity",
      geometry: {
        kind: "zone",
        upperPrice: assertDecimalStr("68000"),
        lowerPrice: assertDecimalStr("67900"),
        startTs: 1_700_000_000_000,
      },
    });
    const liq = makeOverlay({
      overlayId: "liq-1",
      kind: "annotation",
      source: "DETERMINISTIC",
      pluginId: "indicator.liquidation-flow",
      geometry: {
        kind: "annotation",
        anchor: { ts: 1_700_000_000_000, price: assertDecimalStr("67000") },
        text: "LIQ $250K",
      },
    });
    const band = makeOverlay({
      overlayId: "band-1",
      kind: "confluence_band",
      source: "DETERMINISTIC",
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
      source: "DETERMINISTIC",
      pluginId: "structure.key-levels",
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("67000"),
        startTs: 1_700_000_000_000,
      },
    });

    expect(isEditableDrawingOverlay(wall)).toBe(false);
    expect(isEditableDrawingOverlay(liq)).toBe(false);
    expect(isEditableDrawingOverlay(band)).toBe(false);
    expect(isEditableDrawingOverlay(detLevel)).toBe(true);
    expect(overlayToSerializedDrawing(wall)).toBeNull();
    expect(overlayToSerializedDrawing(liq)).toBeNull();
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
});
