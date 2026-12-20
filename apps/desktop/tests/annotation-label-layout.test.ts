import { describe, expect, it } from "vitest";
import {
  layoutAnnotationLabels,
  truncateAnnotationTitle,
  type AnnotationLabelItem,
} from "../src/chart/annotation-label-layout.js";

// Source: .scratch/trade-layout-v2/issues/09-annotation-layout.md (spec §5.4, §6.7)
function makeItem(
  overlayId: string,
  screenY: number,
  overrides: Partial<AnnotationLabelItem> = {},
): AnnotationLabelItem {
  return {
    overlayId,
    title: overrides.title ?? `Level ${overlayId}`,
    price: overrides.price ?? "67000",
    source: overrides.source ?? "AI",
    color: overrides.color ?? "#a855f7",
    screenY,
    ...(overrides.selected !== undefined ? { selected: overrides.selected } : {}),
  };
}

describe("annotation-label-layout (spec)", () => {
  it("merges adjacent annotations closer than labelHeight into a single +N cluster", () => {
    const items = [
      makeItem("a", 120, { title: "AI Daily Resistance" }),
      makeItem("b", 132, { title: "AI 4H Supply Zone Edge" }),
      makeItem("c", 145, { title: "AI Weekly Pivot" }),
      makeItem("d", 240, { title: "AI Demand Support" }),
    ];

    const clusters = layoutAnnotationLabels({
      items,
      width: 1200,
      pricePaneTop: 0,
      pricePaneHeight: 500,
      labelHeight: 20,
      labelGap: 2,
    });

    expect(clusters).toHaveLength(2);
    expect(clusters[0]!.items.map((item) => item.overlayId)).toEqual(["a", "b", "c"]);
    expect(clusters[0]!.overflowCount).toBe(2);
    expect(clusters[1]!.items.map((item) => item.overlayId)).toEqual(["d"]);
    expect(clusters[1]!.overflowCount).toBe(0);
  });

  it("prioritizes the selected annotation as the cluster primary label", () => {
    const items = [
      makeItem("human-top", 200, { source: "HUMAN", title: "Human Level" }),
      makeItem("ai-selected", 208, { source: "AI", title: "AI Selected Key Level", selected: true }),
      makeItem("script-low", 215, { source: "SCRIPT", title: "Script Pivot" }),
    ];

    const clusters = layoutAnnotationLabels({
      items,
      width: 1200,
      pricePaneTop: 0,
      pricePaneHeight: 500,
      labelHeight: 20,
    });

    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.primary.overlayId).toBe("ai-selected");
    expect(clusters[0]!.selected).toBe(true);
    expect(clusters[0]!.overflowCount).toBe(2);
    expect(clusters[0]!.items).toHaveLength(3);
  });

  it("shifts labels away from the latest-price chip vertically", () => {
    const chipTop = 192;
    const chipBottom = 224;
    const clusters = layoutAnnotationLabels({
      items: [makeItem("near-last", 205, { title: "Near Last Price" })],
      width: 1200,
      pricePaneTop: 0,
      pricePaneHeight: 500,
      lastPriceChipTop: chipTop,
      lastPriceChipBottom: chipBottom,
      labelHeight: 20,
    });

    expect(clusters).toHaveLength(1);
    const c = clusters[0]!;
    const overlapsChip = c.y + 20 > chipTop && c.y < chipBottom;
    expect(overlapsChip).toBe(false);
    expect(c.shiftedForObstacle).toBe(true);
  });

  it("clamps labels above the volume zone and skips off-pane items", () => {
    const clusters = layoutAnnotationLabels({
      items: [
        makeItem("above-pane", -10),
        makeItem("inside-volume", 460, { title: "Low Support" }),
        makeItem("below-pane", 520),
      ],
      width: 1200,
      pricePaneTop: 0,
      pricePaneHeight: 500,
      volumeHeight: 100,
      labelHeight: 20,
    });

    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.primary.overlayId).toBe("inside-volume");
    expect(clusters[0]!.clampedFromVolume).toBe(true);
    expect(clusters[0]!.y + 20).toBeLessThanOrEqual(400);
  });

  it("pushes labels clear of the top-left legend rectangle on narrow viewports", () => {
    const clusters = layoutAnnotationLabels({
      items: [makeItem("top-narrow", 18, { title: "Very Long Top Level Description" })],
      width: 420,
      pricePaneTop: 0,
      pricePaneHeight: 400,
      legendAvoidRect: { left: 0, top: 0, right: 320, bottom: 72 },
      labelHeight: 20,
    });

    expect(clusters).toHaveLength(1);
    expect(clusters[0]!.y).toBeGreaterThanOrEqual(76);
    expect(clusters[0]!.shiftedForObstacle).toBe(true);
  });

  it("truncates overly long titles while preserving the full original title", () => {
    const longTitle = "AI Multi-Timeframe Institutional Resistance Zone Around Weekly High";
    expect(truncateAnnotationTitle(longTitle, 18)).toBe("AI Multi-Timefram…");
    expect(truncateAnnotationTitle("Short Level", 18)).toBe("Short Level");

    const clusters = layoutAnnotationLabels({
      items: [makeItem("long-1", 150, { title: longTitle })],
      width: 1200,
      pricePaneTop: 0,
      pricePaneHeight: 500,
      maxTitleChars: 18,
      labelHeight: 20,
    });

    expect(clusters[0]!.displayTitle).toBe("AI Multi-Timefram…");
    expect(clusters[0]!.primary.title).toBe(longTitle);
  });

  it("tightens label width when right-edge candles crowd the plot edge", () => {
    const wideMargin = layoutAnnotationLabels({
      items: [makeItem("k1", 180, { title: "Institutional Supply Level" })],
      width: 1200,
      pricePaneTop: 0,
      pricePaneHeight: 500,
      lastBarX: 900,
    });
    const tightRight = layoutAnnotationLabels({
      items: [makeItem("k1", 180, { title: "Institutional Supply Level" })],
      width: 1200,
      pricePaneTop: 0,
      pricePaneHeight: 500,
      lastBarX: 1180,
    });

    expect(tightRight[0]!.maxWidthPx).toBeLessThan(wideMargin[0]!.maxWidthPx);
  });
});
