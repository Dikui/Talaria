// @vitest-environment jsdom
// canvas-ai-collaboration 01–05. The fake bridge exposes the same cell snapshot as Vela.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  assertDecimalStr,
  type ChartOverlay,
  type MarketBriefing,
  type TriggerWakeupInput,
  type WakeupEvent,
} from "@talaria/types";
import type { VelaWorkspaceCellLike, VelaCoreBridgeHandle } from "../src/chart/vela-cell-bridge.js";
import { projectOverlaysForBarReplayCursor } from "../src/chart/vela-core-projections.js";
import { CanvasCollaboration } from "../src/renderer/components/CanvasCollaboration.js";
import { MultiTfClimateHudOverlay } from "../src/renderer/components/MultiTfClimateHudOverlay.js";
import { ProposalDraftInboxPanel } from "../src/renderer/components/ProposalDraftInboxPanel.js";
import { WorkbenchContext, type WorkbenchContextValue } from "../src/renderer/context/WorkbenchContext.js";
import { getWorkbenchMessages } from "../src/renderer/lib/i18n.js";
import { briefingCitations } from "../src/renderer/lib/briefing-citations.js";

const hour = 3600000,
  instrumentId = "TEST",
  timeframe = "1h";
const bars = [11, 12, 13, 14].map((h) => ({ time: h * hour, low: 90, high: 110 }));
const common = {
  instrumentId,
  timeframe,
  active: true,
  createdTs: hour,
  updatedTs: hour,
  source: "AI",
  title: "Support",
  snapshotId: "s",
};
const overlay = {
  ...common,
  overlayId: "zone",
  kind: "zone",
  geometry: {
    kind: "zone",
    startTs: 11 * hour,
    lowerPrice: assertDecimalStr("92"),
    upperPrice: assertDecimalStr("98"),
  },
  lifecycle: {
    status: "dormant",
    reason: "breach",
    purposes: [{ kind: "structure", description: "Support" }],
    dormantAtTs: 14 * hour,
    dormantReason: "close_below",
  },
  lineage: [],
} as ChartOverlay;
const brief = {
  ...common,
  title: "Report",
  summary: "11:00–13:00, 92–98, Support",
  keyFindings: [],
  evidenceRefs: [],
  briefingId: "b",
  status: "dormant",
  dormantAtTs: 14 * hour,
} as MarketBriefing;

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  vi.useRealTimers();
});

function setup(activeSubAccountId = "paper-default") {
  vi.useFakeTimers();
  const host = document.createElement("div");
  document.body.append(host);
  const chart = {
    bars: () => bars,
    renderer: {
      getPricePaneMetrics: () => ({
        width: 700,
        height: 540,
        toolbarGutter: 0,
        rightAxisWidth: 0,
        pricePaneTop: 0,
        pricePaneHeight: 400,
        lastBarX: 550,
        timeToX: (ts: number) => (ts / hour - 10) * 100,
        priceToY: (price: number) => 400 - price * 2,
        yToPrice: (y: number) => (400 - y) / 2,
      }),
    },
  };
  const cell = {
    id: "c",
    chart,
    host,
    timeframe,
    symbol: instrumentId,
  } as unknown as VelaWorkspaceCellLike;
  const data = {
    instrumentId,
    timeframe,
    displayOverlays: [overlay],
    selectedOverlayIds: [] as string[],
    clusters: [
      {
        id: "a",
        signalCount: 2,
        tsEvent: 11 * hour,
        direction: "bullish",
        items: [{ signalName: "First" }, { signalName: "Second" }],
      },
    ],
  };
  const bridge = {
    getCellOverlaySnapshot: () => data,
    subscribeCellOverlays: () => () => {},
  } as unknown as VelaCoreBridgeHandle;
  const triggerWakeup = vi.fn(async (input: TriggerWakeupInput) => ({
    wakeup: {
      ...input,
      wakeupId: "w",
      cutoffTs: input.cutoffTs ?? 15 * hour,
      source: "HUMAN",
      status: "WAITING_AGENT",
      createdTs: Date.now(),
    },
  }));
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: vi.fn(async () => {}) },
    configurable: true,
  });
  const payload = {
    instrumentId,
    direction: "long",
    entryType: "LIMIT",
    entryPrice: "100",
    stopLossPrice: "90",
    takeProfitTargets: [{ price: "120", ratioPct: "100" }],
    sizingMode: "r_unit",
    validUntilTs: Date.now() + 60000,
  };
  const draft = {
    ...common,
    kind: "trade_plan",
    draftId: "d",
    status: "PENDING_REVIEW",
    payload,
    version: 3,
    evidenceRefs: [],
  };
  const reviewDraft = vi.fn(async () => {}),
    previewPositionSizing = vi.fn(async () => ({ qty: "2", netRR: "2.1", rUnitPctEffective: "0.5" }));
  const open = vi.fn();
  function view(replay = false, focus?: Partial<WakeupEvent>, snapshot = false) {
    const value = {
      ...common,
      locale: "en",
      theme: "dark",
      activeSubAccountId,
      triggerWakeup,
      reviewDraft,
      previewPositionSizing,
      instruments: [{ instrumentId, priceTick: "0.1" }],
      messages: getWorkbenchMessages("en"),
      activeSources: ["AI"],
      overlays: [],
      filteredOverlays: [],
      briefings: [brief],
      drafts: [draft],
      wakeupFocus: { activeWakeup: focus },
      isAnyReplayActive: replay,
    } as unknown as WorkbenchContextValue;
    return (
      <WorkbenchContext.Provider value={value}>
        <CanvasCollaboration
          bridge={bridge}
          cell={cell}
          blocked={() => replay}
          openInbox={open}
          replay={replay}
          cutoff={replay ? 13 * hour : null}
          snapshotId={snapshot ? "s" : undefined}
        >
          <ProposalDraftInboxPanel />
          {
            <MultiTfClimateHudOverlay
              cell={cell}
              gatewayClient={{} as never}
              theme="dark"
              locale="en"
              instrumentId={instrumentId}
              instruments={[]}
              cutoffTs={replay ? 13 * hour : null}
              climateSummary={{ instrumentId, cutoffTs: (replay ? 13 : 15) * hour, rows: [] }}
            />
          }
        </CanvasCollaboration>
      </WorkbenchContext.Provider>
    );
  }
  const result = render(view());
  return { ...result, host, chart, view, data, triggerWakeup, reviewDraft, previewPositionSizing, open };
}

it("keeps thousands separators before a sentence-ending period", () => {
  expect(
    briefingCitations(
      { ...brief, summary: "95,200–95,300." },
      [{ time: hour, low: 95210, high: 95280 }],
      [],
    )[0]?.prices,
  ).toEqual([95200, 95300]);
});

it("excludes drafts belonging to another account", () => {
  setup("other");
  expect(document.querySelector(".canvas-plan")).toBeNull();
});

it("locates a read-only area on a real host click and hides future content when metrics vanish", () => {
  const { host, open, chart, rerender, view } = setup();
  fireEvent.click(host, { clientX: 200, clientY: 210 });
  expect(open).toHaveBeenCalledOnce();
  expect(screen.getByTestId("briefing-card-b").classList.contains("brief-linked")).toBe(true);
  vi.spyOn(chart.renderer, "getPricePaneMetrics").mockReturnValue(null as never);
  rerender(view(true));
  expect(screen.queryByTestId("briefing-card-b")).toBeNull();
});

it("resolves visible UTC ranges, price bands and titles unless explicit refs take priority", () => {
  expect(briefingCitations(brief, bars, [overlay]).map((c) => c.label)).toEqual([
    "Support",
    "11:00–13:00",
    "92–98",
  ]);
  expect(
    briefingCitations(
      { ...brief, evidenceRefs: ["bar:" + 11 * hour, "range:" + 11 * hour + "-" + 13 * hour] },
      bars,
      [overlay],
    ),
  ).toHaveLength(2);
  expect(briefingCitations({ ...brief, summary: "nothing at 19:00" }, bars, [overlay])).toEqual([]);
});

it("links a chip across all panes and opens its briefing when the AI drawing is selected", () => {
  const { view, rerender, data, open } = setup();
  const chip = screen.getByRole("button", { name: "Support" });
  fireEvent.mouseEnter(chip);
  expect(document.querySelector(".citation-beam .citation-target")).toBeTruthy();
  fireEvent.mouseLeave(chip);
  expect(document.querySelector(".citation-beam")).toBeNull();
  data.selectedOverlayIds = ["zone"];
  rerender(view());
  expect(open).toHaveBeenCalled();
  expect(screen.getByTestId("briefing-card-b").classList.contains("brief-linked")).toBe(true);
});

it("sends three semantic anchors and reuses the snapshot only for snapshot replay", async () => {
  const { triggerWakeup, rerender, view } = setup();
  const click = async (el: Element) =>
    act(async () => {
      fireEvent.click(el);
    });
  await click(document.querySelector(".ai-cluster")!);
  await click(document.querySelector(".ai-breach button:last-child")!);
  await click(document.querySelector(".multi-tf-hud-pill")!);
  await click(document.querySelector(".brief-review")!);
  expect(triggerWakeup.mock.calls.map(([p]) => p.anchor.focus?.kind)).toEqual([
    "resonance",
    "breach",
    "climate",
  ]);
  for (const snapshot of [false, true]) {
    rerender(view(true, undefined, snapshot));
    await click(document.querySelector(".ai-cluster")!);
    expect(triggerWakeup).toHaveBeenLastCalledWith(
      expect.objectContaining({
        analysisMode: "BACKTEST",
        cutoffTs: 13 * hour,
        snapshotId: snapshot ? "s" : undefined,
        anchor: expect.objectContaining({ startTs: 11 * hour, endTs: 13 * hour }),
      }),
    );
    expect(document.querySelector(".canvas-plan")).toBeNull();
    if (!document.querySelector(".brief-review")) await click(document.querySelector(".multi-tf-hud-pill")!);
    await click(document.querySelector(".brief-review")!);
    expect(triggerWakeup).toHaveBeenLastCalledWith(
      expect.objectContaining({
        analysisMode: "BACKTEST",
        cutoffTs: 13 * hour,
        anchor: expect.objectContaining({
          focus: expect.objectContaining({ kind: "climate", anchorTs: 12 * hour }),
        }),
      }),
    );
  }
});

it("restores the AI zone and briefing before their breach close", () => {
  const at = (t: number) =>
    projectOverlaysForBarReplayCursor([overlay], t, { timeframe: "1h" })[0]?.lifecycle;
  expect(at(12 * hour)).toMatchObject({ status: "active" });
  expect(at(12 * hour)).not.toHaveProperty("dormantAtTs");
  expect(at(13 * hour)?.status).toBe("dormant");
  const { view, rerender } = setup();
  expect(document.querySelector(".brief-dormant")).toBeTruthy();
  rerender(view(true));
  expect(document.querySelector(".brief-dormant")).toBeNull();
});

it("replaces the anchor pill, times out waiting, dissolves on completion and hides in replay", () => {
  const { view, rerender } = setup();
  const focus = {
    instrumentId,
    timeframe,
    source: "HUMAN",
    anchor: { kind: "single_bar", startTs: 11 * hour, label: "AI" },
    createdTs: Date.now(),
    status: "WAITING_AGENT",
    wakeupId: "a",
  } as WakeupEvent;
  rerender(view(false, focus));
  expect(screen.getByText("Waiting for AI")).toBeTruthy();
  act(() => vi.advanceTimersByTime(15000));
  expect(screen.getByText("AI has not responded")).toBeTruthy();
  rerender(view(false, { ...focus, wakeupId: "b", status: "READ_BY_AGENT" }));
  expect(document.querySelectorAll(".ai-pill")).toHaveLength(1);
  expect(screen.getByText("AI working")).toBeTruthy();
  rerender(view(true, focus));
  expect(document.querySelector(".ai-pill")).toBeNull();
  rerender(view(false, { ...focus, status: "COMPLETED", completedTs: Date.now() }));
  expect(screen.getByText("AI complete")).toBeTruthy();
  act(() => vi.advanceTimersByTime(1800));
  expect(document.querySelector(".ai-pill")).toBeNull();
});

it("recovers approval after the first post-snapshot quote arrives", async () => {
  const { previewPositionSizing } = setup();
  previewPositionSizing.mockRejectedValueOnce(new Error("NO_MARKET_PRICE"));
  await act(async () => { await vi.advanceTimersByTimeAsync(121); });
  expect(document.querySelector<HTMLButtonElement>(".plan-actions button")!.disabled).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  await act(async () => { await vi.advanceTimersByTimeAsync(121); });
  expect(document.querySelector<HTMLButtonElement>(".plan-actions button")!.disabled).toBe(false);
});

it("debounces a stop drag, requires explicit approval and submits the previewed terms", async () => {
  const { previewPositionSizing, reviewDraft } = setup();
  const stop = document.querySelector<HTMLButtonElement>(".plan-handle.h1")!;
  stop.setPointerCapture = vi.fn();
  fireEvent.pointerDown(stop, { pointerId: 1 });
  fireEvent.pointerMove(stop, { pointerId: 1, clientY: 224 });
  fireEvent.pointerMove(stop, { pointerId: 1, clientY: 226 });
  fireEvent.pointerUp(stop, { pointerId: 1 });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(121);
  });
  expect(previewPositionSizing).toHaveBeenCalledWith(expect.objectContaining({ stopLossPrice: "87" }));
  expect(reviewDraft).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(screen.getByText("Approve edits"));
  });
  expect(reviewDraft).toHaveBeenCalledWith(
    "d",
    "APPROVED",
    expect.objectContaining({
      expectedVersion: 3,
      editedTradePlan: expect.objectContaining({ stopLossPrice: "87" }),
    }),
  );
});
