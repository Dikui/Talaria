// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { assertDecimalStr, type ChartOverlay } from "@talaria/types";
import type { PricePaneViewportMetrics } from "@talaria/vela";
import { AnnotationLabelOverlay } from "../src/renderer/components/AnnotationLabelOverlay.js";
import type {
  VelaCoreBridgeHandle,
  VelaWorkspaceCellLike,
} from "../src/chart/vela-cell-bridge.js";

// Source: .scratch/trade-layout-v2/issues/09-annotation-layout.md (spec §5.4, §6.7)
function makeKeyLevel(
  overlayId: string,
  title: string,
  price: string,
  source: ChartOverlay["source"] = "AI",
): ChartOverlay {
  return {
    overlayId,
    instrumentId: "BINANCE:BTC-USDT-PERP",
    kind: "key_level",
    source,
    title,
    geometry: {
      kind: "key_level",
      price: assertDecimalStr(price),
      startTs: 1_700_000_000_000,
    },
    lineage: [],
    createdTs: 1_700_000_000_000,
    updatedTs: 1_700_000_000_000,
    active: true,
  };
}

function makeHarness(
  overlays: readonly ChartOverlay[],
  initialSelected: readonly string[] = [],
) {
  let selected = [...initialSelected];
  const listeners = new Set<(cellId: string) => void>();
  const host = document.createElement("div");
  host.style.position = "relative";
  document.body.appendChild(host);

  const metrics: PricePaneViewportMetrics = {
    width: 1100,
    height: 500,
    toolbarGutter: 40,
    rightAxisWidth: 68,
    pricePaneTop: 0,
    pricePaneHeight: 500,
    volumeHeight: 90,
    lastPrice: 67000,
    lastPriceY: 320,
    lastPriceChipTop: 312,
    lastPriceChipBottom: 328,
    lastBarX: 900,
    logScale: false,
    priceMin: 66000,
    priceMax: 68000,
    priceToY: (price) => {
      // Linear mapping where 68000 -> 100px, 67000 -> 300px
      return 100 + (68000 - price) * 0.2;
    },
  };

  const chart = {
    renderer: {
      getPricePaneMetrics: () => metrics,
    },
    on: () => () => {},
  } as unknown as VelaWorkspaceCellLike["chart"];

  const cell: VelaWorkspaceCellLike = {
    id: "c1",
    chart,
    symbol: "BINANCE:BTC-USDT-PERP",
    timeframe: "60",
    host,
  };

  const selectOverlayById = vi.fn((overlayId: string) => {
    selected = [overlayId];
    for (const cb of listeners) cb("c1");
    return null;
  });

  const bridge = {
    getCellOverlaySnapshot: () => ({
      cellId: "c1",
      overlays,
      selectedOverlayIds: selected,
    }),
    subscribeCellOverlays: (cb: (cellId: string) => void) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    selectOverlayById,
  } as unknown as VelaCoreBridgeHandle;

  return {
    bridge,
    cell,
    host,
    selectOverlayById,
    cleanup: () => {
      host.remove();
    },
  };
}

describe("AnnotationLabelOverlay (spec)", () => {
  it("centers labels on their lines when the axis chip and volume bars are outside the label column", () => {
    const h = makeHarness([
      makeKeyLevel("axis", "Resistance", "66900"),
      makeKeyLevel("low", "Support", "66300"),
      makeKeyLevel("lower", "Daily low", "66100"),
    ]);
    try {
      render(<AnnotationLabelOverlay bridge={h.bridge} cell={h.cell} locale="zh-CN" />);
      const rows = Array.from(h.host.querySelectorAll<HTMLElement>(".annotation-label-row"));
      expect(rows.map((row) => row.style.top)).toEqual(["310px", "430px", "470px"]);
      expect(rows.map((row) => row.style.width)).toEqual(["186px", "186px", "186px"]);
    } finally {
      h.cleanup();
    }
  });

  it("clusters adjacent key-level labels, preserves full title tooltip, expands +N via keyboard, selects item, and closes on Esc returning focus", () => {
    const longTitle = "AI Multi-Timeframe Weekly Institutional Resistance Zone";
    const overlays = [
      makeKeyLevel("ov-1", longTitle, "67900"),
      makeKeyLevel("ov-2", "AI 4H Supply Edge", "67880"),
      makeKeyLevel("ov-3", "AI Daily Open Pivot", "67865"),
    ];
    const h = makeHarness(overlays);
    try {
      render(<AnnotationLabelOverlay bridge={h.bridge} cell={h.cell} locale="zh-CN" />);

      const primaryChip = screen.getByTestId("annotation-label-chip-ov-1");
      expect(primaryChip.getAttribute("title")).toBe(longTitle);
      expect(primaryChip.textContent).toContain("…");

      const toggle = screen.getByTestId("annotation-cluster-toggle-ov-1");
      expect(toggle.textContent).toBe("+2");
      expect(toggle.getAttribute("aria-expanded")).toBe("false");

      // Open via Enter key
      toggle.focus();
      fireEvent.keyDown(toggle, { key: "Enter" });
      fireEvent.click(toggle);

      const menu = screen.getByTestId("annotation-cluster-menu");
      expect(menu).toBeTruthy();
      expect(screen.getByTestId("annotation-cluster-item-ov-1").textContent).toContain(longTitle);
      expect(screen.getByTestId("annotation-cluster-item-ov-2").textContent).toContain("AI 4H Supply Edge");
      expect(screen.getByTestId("annotation-cluster-item-ov-3").textContent).toContain("AI Daily Open Pivot");

      // Escape closes menu and returns focus to the +N trigger
      fireEvent.keyDown(menu, { key: "Escape" });
      expect(screen.queryByTestId("annotation-cluster-menu")).toBeNull();
      expect(document.activeElement).toBe(toggle);

      // Re-open and select second item -> promotes it to primary
      fireEvent.click(toggle);
      fireEvent.click(screen.getByTestId("annotation-cluster-item-ov-2"));
      expect(h.selectOverlayById).toHaveBeenCalledWith("ov-2", "c1");
      expect(screen.getByTestId("annotation-label-chip-ov-2")).toBeTruthy();
      expect(screen.getByTestId("annotation-cluster-toggle-ov-2").textContent).toBe("+2");
    } finally {
      h.cleanup();
    }
  });

  it("uses semantic color for label text/border and keeps source attribution color on the dot", () => {
    const h = makeHarness([
      makeKeyLevel("res-ai", "Resistance 50k", "66900", "AI"),
      makeKeyLevel("sup-script", "Support 48k", "66300", "SCRIPT"),
      makeKeyLevel("neutral-human", "Pivot Note", "66100", "HUMAN"),
    ]);
    try {
      render(<AnnotationLabelOverlay bridge={h.bridge} cell={h.cell} locale="zh-CN" />);

      const resChip = screen.getByTestId("annotation-label-chip-res-ai");
      const resRow = resChip.closest(".annotation-label-row") as HTMLElement;
      const resDot = resChip.querySelector(".annotation-label-dot") as HTMLElement;
      expect(resChip.style.color).toBe("rgb(224, 82, 96)");
      expect(resRow.style.borderColor).toBe("rgb(224, 82, 96)");
      expect(resDot.style.background).toBe("rgb(168, 85, 247)");
      expect(resDot.getAttribute("data-source")).toBe("ai");

      const supChip = screen.getByTestId("annotation-label-chip-sup-script");
      const supRow = supChip.closest(".annotation-label-row") as HTMLElement;
      const supDot = supChip.querySelector(".annotation-label-dot") as HTMLElement;
      expect(supChip.style.color).toBe("rgb(20, 184, 166)");
      expect(supRow.style.borderColor).toBe("rgb(20, 184, 166)");
      expect(supDot.style.background).toBe("rgb(6, 182, 212)");
      expect(supDot.getAttribute("data-source")).toBe("script");

      const humanChip = screen.getByTestId("annotation-label-chip-neutral-human");
      const humanRow = humanChip.closest(".annotation-label-row") as HTMLElement;
      const humanDot = humanChip.querySelector(".annotation-label-dot") as HTMLElement;
      expect(humanChip.style.color).toBe("rgb(124, 147, 176)");
      expect(humanRow.style.borderColor).toBe("rgb(124, 147, 176)");
      expect(humanDot.style.background).toBe("rgb(200, 122, 59)");
      expect(humanDot.getAttribute("data-source")).toBe("human");
    } finally {
      h.cleanup();
    }
  });
});
