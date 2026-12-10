// @vitest-environment jsdom
/**
 * Component and interaction tests for dockable ResearchPanel, multi-set comparison,
 * progress/cancellation, coverage warnings, and hit-to-chart timestamp navigation.
 * Provenance: Task 06 (research-panel), spec.md §3.4.
 * Scale: medium | Kind: spec
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  sidePanels,
  widgetAttachments,
  type WidgetContext,
} from "@talaria/vela/plugin";
import type { VelaWorkspaceOptions } from "@talaria/vela/workspace";
import {
  assertDecimalStr,
  type BarRecord,
  type Instrument,
  type ResearchScanJobRecord,
  type ResearchScanJobRequest,
  type ResearchScanJobSummary,
} from "@talaria/types";
import { App } from "../src/renderer/App.js";
import type { VelaWorkspaceLike } from "../src/renderer/components/VelaWorkbenchHost.js";
import type {
  ChartStateResponse,
  PluginDescriptor,
  TalariaGatewayClient,
} from "../src/renderer/lib/gateway-client.js";

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class ResizeObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    };
  }
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

const BASE_TS = 1_700_000_000_000;

function makeBars(count: number, startOffset = 0, instrumentId = "BINANCE:BTC-USDT-PERP"): BarRecord[] {
  return Array.from({ length: count }, (_, idx) => {
    const i = startOffset + idx;
    const tsEvent = BASE_TS + i * 3_600_000;
    return {
      instrumentId,
      timeframe: "1h",
      tsEvent,
      tsAvailable: tsEvent + 3_600_000,
      open: assertDecimalStr(String(50000 + i * 10)),
      high: assertDecimalStr(String(50040 + i * 10)),
      low: assertDecimalStr(String(49970 + i * 10)),
      close: assertDecimalStr(String(50020 + i * 10)),
      volume: assertDecimalStr("25"),
      isClosed: true,
    };
  });
}

function createResearchMockClient(options?: {
  readonly keepRunning?: boolean;
  readonly plugins?: readonly PluginDescriptor[];
}) {
  const recentBars = makeBars(10, 20); // tsEvent from +20h to +29h
  const olderBars = makeBars(20, 0);   // tsEvent from +0h to +19h
  const instruments: Instrument[] = [
    {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      venue: "binance",
      symbol: "BTC/USDT:USDT",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      contractType: "perpetual",
      priceTick: assertDecimalStr("0.1"),
      qtyStep: assertDecimalStr("0.001"),
      priceScale: 1,
      qtyScale: 3,
      active: true,
    },
  ];
  const plugins: PluginDescriptor[] = options?.plugins
    ? [...options.plugins]
    : [
    {
      manifest: {
        id: "structure.swing-key-level",
        version: "1.0.0",
        kind: "structure",
        displayName: "Swing Key Level With Very Long Descriptive Plugin Title",
        paramsSchema: {
          confirmBars: {
            type: "integer",
            label: "Confirm Bars",
            defaultValue: 2,
            min: 1,
            max: 20,
          },
        },
      },
      config: {
        pluginId: "structure.swing-key-level",
        enabled: true,
        params: { confirmBars: 2 },
        updatedTs: BASE_TS,
      },
    },
  ];

  const submittedRequests: ResearchScanJobRequest[] = [];
  const queryBarsCalls: Array<{ beforeTs?: number }> = [];
  const jobs = new Map<string, ResearchScanJobRecord>();
  let seq = 0;

  const client: TalariaGatewayClient = {
    getConnectionInfo: () => ({
      baseUrl: "http://127.0.0.1:4999",
      wsUrl: "ws://127.0.0.1:4999/ws/events",
      humanToken: "h-tok",
    }),
    listVenues: async () => [
      {
        venue: "binance",
        displayName: "Binance",
        shortName: "Binance",
        category: "crypto",
        supportedContractTypes: ["perpetual", "spot"],
        status: "ACTIVE",
      },
    ],
    listVenueCapabilities: async () => [],
    discoverVenueInstruments: async () => instruments,
    selectVenueInstrument: async () => instruments[0]!,
    listInstruments: async () => instruments,
    queryBars: async (instrumentId, timeframe, _cutoffTs, _limitBars, _incDeriv, beforeTs) => {
      queryBarsCalls.push({ beforeTs });
      const slice =
        beforeTs !== undefined
          ? olderBars.filter((b) => b.tsEvent < beforeTs)
          : recentBars;
      return {
        instrument: instruments[0]!,
        timeframe,
        cutoffTs: BASE_TS + 30 * 3_600_000,
        bars: slice,
        derivatives: [],
      };
    },
    computeChartState: async (instrumentId, timeframe): Promise<ChartStateResponse> => ({
      instrumentId,
      timeframe,
      cutoffTs: BASE_TS + 30 * 3_600_000,
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [],
      signals: [],
      activePlugins: plugins,
    }),
    listPlugins: async () => plugins,
    setPluginConfig: async (pluginId, input) => ({
      pluginId,
      enabled: input.enabled,
      params: input.params,
      updatedTs: Date.now(),
    }),
    listOverlays: async () => [],
    upsertOverlay: async (ov) => ov,
    editOverlayAsHuman: async () => {
      throw new Error("unused");
    },
    listDrafts: async () => [],
    reviewDraft: async () => {
      throw new Error("unused");
    },
    listAlertRules: async () => [],
    upsertAlertRule: async (r) => r,
    disableAlertRule: async () => {
      throw new Error("unused");
    },
    listAlertTriggers: async () => [],
    getSnapshot: async () => null,
    listAuditRecords: async () => [],
    getSystemState: async () => ({ mode: "ANALYSIS_ONLY", tsUtc: BASE_TS }),
    triggerLatchingStop: async () => ({ mode: "LATCHED_STOP" }),
    releaseLatchingStop: async () => ({ mode: "ANALYSIS_ONLY" }),
    listLocalDatasets: async () => [],
    subscribeEvents: (_onEvent, onStatus) => {
      onStatus?.("connected");
      return () => {};
    },
    submitResearchJob: async (request) => {
      submittedRequests.push(request);
      seq += 1;
      const jobId = `scan-mock-${seq}`;
      const sets = request.parameterSets ?? [{ label: "Default", pluginParams: {} }];
      if (options?.keepRunning) {
        const runningJob: ResearchScanJobRecord = {
          jobId,
          instrumentId: request.instrumentId,
          timeframe: request.timeframe,
          startTs: request.startTs,
          endTs: request.endTs,
          pluginIds: request.pluginIds,
          horizonBars: request.horizonBars ?? 10,
          status: "running",
          progress: {
            completedSets: 0,
            totalSets: sets.length,
            currentSetIndex: 0,
            currentSetLabel: sets[0]!.label,
            barsProcessed: 42,
            totalBars: 100,
            percent: 42,
          },
          createdTs: BASE_TS,
          startedTs: BASE_TS + 10,
          request,
          sets: [],
        };
        jobs.set(jobId, runningJob);
        return runningJob;
      }

      const completedJob: ResearchScanJobRecord = {
        jobId,
        instrumentId: request.instrumentId,
        timeframe: request.timeframe,
        startTs: request.startTs,
        endTs: request.endTs,
        pluginIds: request.pluginIds,
        horizonBars: request.horizonBars ?? 10,
        status: "completed",
        progress: {
          completedSets: sets.length,
          totalSets: sets.length,
          currentSetIndex: sets.length - 1,
          currentSetLabel: null,
          barsProcessed: 24,
          totalBars: 24,
          percent: 100,
        },
        createdTs: BASE_TS,
        startedTs: BASE_TS + 10,
        completedTs: BASE_TS + 200,
        totalHits: 2,
        warningCount: 1,
        request,
        sets: sets.map((s, idx) => ({
          label: s.label,
          pluginParams: s.pluginParams ?? {},
          report: {
            instrumentId: request.instrumentId,
            timeframe: request.timeframe,
            startTs: request.startTs,
            endTs: request.endTs,
            barsScanned: 24,
            horizonBars: request.horizonBars ?? 10,
            warmupBars: 100,
            touchTolerancePct: assertDecimalStr("0.001"),
            summary:
              idx === 0
                ? {
                    totalEvents: 2,
                    evaluatedCount: 2,
                    touches: 2,
                    bounces: 1,
                    breaks: 1,
                    touchRate: assertDecimalStr("1"),
                    bounceRate: assertDecimalStr("0.5"),
                    breakRate: assertDecimalStr("0.5"),
                    meanMfePct: assertDecimalStr("1.8"),
                    medianMfePct: assertDecimalStr("1.8"),
                    meanMaePct: assertDecimalStr("0.4"),
                    medianMaePct: assertDecimalStr("0.4"),
                  }
                : {
                    totalEvents: 0,
                    evaluatedCount: 0,
                    touches: 0,
                    bounces: 0,
                    breaks: 0,
                    touchRate: assertDecimalStr("0"),
                    bounceRate: assertDecimalStr("0"),
                    breakRate: assertDecimalStr("0"),
                    meanMfePct: assertDecimalStr("0"),
                    medianMfePct: assertDecimalStr("0"),
                    meanMaePct: assertDecimalStr("0"),
                    medianMaePct: assertDecimalStr("0"),
                  },
            byPlugin: {},
            hits:
              idx === 0
                ? [
                    {
                      hitId: "hit-early",
                      pluginId: "structure.swing-key-level",
                      pluginKind: "structure",
                      hitKind: "structure",
                      key: "swing-high:5",
                      title: "Swing High 50090",
                      direction: "bearish",
                      structureKind: "key_level",
                      activationTs: olderBars[5]!.tsEvent, // older than recentBars!
                      activationAvailableTs: olderBars[6]!.tsEvent,
                      referencePrice: assertDecimalStr("50090"),
                      touched: true,
                      bounced: true,
                      broken: false,
                      touchTs: olderBars[7]!.tsEvent,
                      resolutionTs: olderBars[8]!.tsEvent,
                      evaluatedForwardBars: 5,
                      mfePct: assertDecimalStr("2.1"),
                      maePct: assertDecimalStr("0.3"),
                    },
                    {
                      hitId: "hit-two",
                      pluginId: "structure.swing-key-level",
                      pluginKind: "structure",
                      hitKind: "structure",
                      key: "swing-low:22",
                      title: "Swing Low 50190",
                      direction: "bullish",
                      structureKind: "key_level",
                      activationTs: recentBars[2]!.tsEvent,
                      activationAvailableTs: recentBars[3]!.tsEvent,
                      referencePrice: assertDecimalStr("50190"),
                      touched: true,
                      bounced: false,
                      broken: true,
                      touchTs: recentBars[3]!.tsEvent,
                      resolutionTs: recentBars[4]!.tsEvent,
                      evaluatedForwardBars: 4,
                      mfePct: assertDecimalStr("1.5"),
                      maePct: assertDecimalStr("0.5"),
                    },
                  ]
                : [],
            warnings: [
              {
                code: "PARTIAL_BAR_COVERAGE",
                severity: "warning",
                instrumentId: request.instrumentId,
                venue: "binance",
                dataKind: "bars",
                pluginIds: ["structure.swing-key-level"],
                requestedStartTs: request.startTs,
                requestedEndTs: request.endTs,
                message: "Local bars cover only part of the requested range.",
              },
            ],
            truncated: false,
          },
        })),
      };
      jobs.set(jobId, completedJob);
      return completedJob;
    },
    listResearchJobs: async (): Promise<readonly ResearchScanJobSummary[]> =>
      Array.from(jobs.values()).reverse(),
    getResearchJob: async (jobId) => {
      const found = jobs.get(jobId);
      if (!found) throw new Error(`Unknown job ${jobId}`);
      return found;
    },
    cancelResearchJob: async (jobId) => {
      const found = jobs.get(jobId);
      if (!found) throw new Error(`Unknown job ${jobId}`);
      const cancelled: ResearchScanJobRecord = {
        ...found,
        status: "cancelled",
        progress: { ...found.progress, currentSetLabel: null },
      };
      jobs.set(jobId, cancelled);
      return cancelled;
    },
  };

  return { client, submittedRequests, queryBarsCalls };
}

function createResearchTestWorkspace() {
  const visibleRanges: Array<{ from: number; to: number }> = [];
  const setVisibleRange = vi.fn((range: { from: number; to: number }) => {
    visibleRanges.push(range);
  });

  const createWorkspace = vi.fn(
    (container: HTMLElement, options: VelaWorkspaceOptions): VelaWorkspaceLike => {
      const root = document.createElement("div");
      root.className = "vela-workspace";
      const panelsHost = document.createElement("div");
      const stripsHost = document.createElement("div");
      root.append(panelsHost, stripsHost);
      container.appendChild(root);

      const chartStub = {
        market: { symbol: options.symbol ?? "BINANCE:BTC-USDT-PERP", timeframe: options.timeframe ?? "60" },
        ready: vi.fn(async () => {}),
        on: vi.fn(() => () => {}),
        setVisibleRange,
        data: { registerProvider: vi.fn() },
        drawings: {
          supported: true,
          all: () => [],
          add: vi.fn(),
          remove: vi.fn(),
          select: vi.fn(),
          getSelection: () => [],
          getTool: () => null,
          getMode: () => null,
          getSnapMode: () => "off",
          canUndo: () => false,
          canRedo: () => false,
          replace: vi.fn(),
          setTool: vi.fn(),
          setMode: vi.fn(),
          setSnapMode: vi.fn(),
          setStayMode: vi.fn(),
          undo: vi.fn(),
          redo: vi.fn(),
          fromJSON: vi.fn(),
          toJSON: () => ({ version: 1, drawings: [] }),
        },
        indicators: () => [],
        addIndicator: vi.fn(),
        removeIndicator: vi.fn(),
      };

      const ctx: WidgetContext = {
        chart: chartStub as unknown as WidgetContext["chart"],
        symbol: options.symbol ?? "BINANCE:BTC-USDT-PERP",
        timeframe: options.timeframe ?? "60",
        priceStyle: "candles",
        setSymbol: vi.fn(),
        setTimeframe: vi.fn(),
        setPriceStyle: vi.fn(),
        openSymbolSearch: vi.fn(),
        togglePanel: vi.fn(),
        dockStrip: (el) => {
          stripsHost.appendChild(el);
          const undock = (() => el.remove()) as ReturnType<WidgetContext["dockStrip"]>;
          undock.cover = vi.fn();
          return undock;
        },
        dockEdge: () => () => {},
        host: root,
        i18n: {
          locale: options.locale ?? "en",
          direction: "ltr",
          t: (m) => (typeof m === "string" ? m : m.defaultMessage),
          format: {} as WidgetContext["i18n"]["format"],
        } as WidgetContext["i18n"],
        toast: vi.fn(),
        addIndicator: vi.fn(),
        addNativeIndicator: vi.fn(),
        stateChanged: vi.fn(),
        topbar: { isVisible: () => true, setVisible: vi.fn() },
        panels: { list: () => [], openId: () => null, isMaximized: () => false, onDidChange: () => () => {} },
        sidebar: { enabled: true, setBadge: vi.fn(), refresh: vi.fn(), isVisible: () => true, setVisible: vi.fn() },
        fullscreen: { isOn: () => false, set: vi.fn(), onDidChange: () => () => {} },
      };

      const disposers: Array<() => void> = [];
      for (const panel of sidePanels()) {
        if (!panel.id.startsWith("talaria.")) continue;
        const body = document.createElement("div");
        body.dataset.panelId = panel.id;
        panelsHost.appendChild(body);
        const handle = panel.mount(ctx, body, {
          slot: document.createElement("div"),
          setTitle: vi.fn(),
          maximized: false,
          setMaximized: vi.fn(),
          close: vi.fn(),
        });
        if (handle?.destroy) disposers.push(() => handle.destroy?.());
      }
      for (const att of widgetAttachments()) {
        if (!att.id.startsWith("talaria.")) continue;
        disposers.push(att.mount(ctx));
      }

      const cell = {
        id: "c1",
        symbol: options.symbol ?? "BINANCE:BTC-USDT-PERP",
        timeframe: options.timeframe ?? "60",
        chart: chartStub,
        setSymbol: vi.fn((s: string) => {
          cell.symbol = s;
        }),
        setTimeframe: vi.fn((tf: string) => {
          cell.timeframe = tf;
        }),
      };

      return {
        root,
        replay: {
          state: { active: false, playing: false, cursorTime: null, remaining: 0, nextTime: null, intervalMs: 1000 },
          bounds: null,
          on: vi.fn(() => () => {}),
        } as unknown as VelaWorkspaceLike["replay"],
        cells: () => [cell] as unknown as ReturnType<VelaWorkspaceLike["cells"]>,
        active: cell as unknown as VelaWorkspaceLike["active"],
        chart: chartStub as unknown as VelaWorkspaceLike["chart"],
        setTheme: vi.fn(),
        setLocale: vi.fn(),
        setLayout: vi.fn(),
        on: vi.fn(() => () => {}),
        destroy: vi.fn(() => {
          for (const d of disposers) d();
        }),
      };
    },
  );

  return { createWorkspace, setVisibleRange, visibleRanges };
}

describe("ResearchPanel UI & chart navigation", () => {
  it("mounts via Vela Portal side panel, submits multi-set comparison, renders warnings/chart/table/empty state, and jumps active Vela cell on hit click", async () => {
    const { client, submittedRequests } = createResearchMockClient();
    const ws = createResearchTestWorkspace();
    render(
      <App
        gatewayClient={client}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    const panel = await screen.findByTestId("panel-research");
    expect(within(panel).getByTestId("research-instrument-select")).toBeTruthy();

    // Long range preset (90d on 1h = 2160 bars >= 2000) shows duration hint
    fireEvent.click(within(panel).getByTestId("research-range-90d"));
    expect(within(panel).getByTestId("research-duration-hint")).toBeTruthy();

    // Add second parameter set & rename it
    fireEvent.click(within(panel).getByTestId("research-add-set-btn"));
    const labelInput1 = within(panel).getByTestId("research-param-set-label-1") as HTMLInputElement;
    fireEvent.change(labelInput1, { target: { value: "Strict Confirm" } });
    const paramInput1 = within(panel).getByTestId(
      "research-param-input-1-structure.swing-key-level-confirmBars",
    ) as HTMLInputElement;
    fireEvent.change(paramInput1, { target: { value: "5" } });

    fireEvent.click(within(panel).getByTestId("research-submit-btn"));

    await waitFor(() => {
      expect(submittedRequests).toHaveLength(1);
      expect(within(panel).getByTestId("research-results")).toBeTruthy();
    });

    expect(submittedRequests[0]?.parameterSets).toHaveLength(2);
    expect(submittedRequests[0]?.parameterSets?.[1]?.label).toBe("Strict Confirm");
    expect(
      submittedRequests[0]?.parameterSets?.[1]?.pluginParams?.["structure.swing-key-level"]
        ?.confirmBars,
    ).toBe(5);

    // Warnings banner, summary cards, SVG distribution, comparison table & hit rows visible
    expect(within(panel).getByTestId("research-warnings-banner")).toBeTruthy();
    expect(within(panel).getByTestId("research-summary-cards")).toBeTruthy();
    expect(within(panel).getByTestId("research-excursion-chart").querySelector("svg")).toBeTruthy();
    expect(within(panel).getByTestId("research-comparison-table")).toBeTruthy();
    expect(within(panel).getByTestId("research-hit-row-0")).toBeTruthy();

    // Click first hit -> navigates active Vela cell visible range around activationTs
    fireEvent.click(within(panel).getByTestId("research-hit-row-0"));
    await waitFor(() => {
      expect(ws.setVisibleRange).toHaveBeenCalled();
      const range = ws.visibleRanges[ws.visibleRanges.length - 1]!;
      const targetTs = BASE_TS + 5 * 3_600_000;
      expect(range.from).toBeLessThanOrEqual(targetTs);
      expect(range.to).toBeGreaterThanOrEqual(targetTs);
    });

    // Switch to second comparison row -> shows empty hits state
    fireEvent.click(within(panel).getByTestId("research-compare-row-1"));
    expect(within(panel).getByTestId("research-empty-hits")).toBeTruthy();
  });

  it("displays live progress bar and supports cancelling an active background job", async () => {
    const { client } = createResearchMockClient({ keepRunning: true });
    const ws = createResearchTestWorkspace();
    render(
      <App
        gatewayClient={client}
        initialLocale="zh-CN"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    const panel = await screen.findByTestId("panel-research");
    await within(panel).findByTestId(
      "research-param-input-0-structure.swing-key-level-confirmBars",
    );

    fireEvent.click(within(panel).getByTestId("research-submit-btn"));

    const progressBar = await within(panel).findByTestId("research-progress-bar");
    expect(progressBar.getAttribute("aria-valuenow")).toBe("42");

    const cancelBtn = within(panel).getByTestId("research-cancel-btn");
    fireEvent.click(cancelBtn);

    await waitFor(() => {
      expect(within(panel).queryByTestId("research-cancel-btn")).toBeNull();
      expect(within(panel).getByTestId("research-job-status").textContent).toContain("已取消");
    });
  });

  it("validates invalid integer plugin parameters upfront before submitting", async () => {
    const { client, submittedRequests } = createResearchMockClient();
    const ws = createResearchTestWorkspace();
    render(
      <App
        gatewayClient={client}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    const panel = await screen.findByTestId("panel-research");
    const paramInput = (await within(panel).findByTestId(
      "research-param-input-0-structure.swing-key-level-confirmBars",
    )) as HTMLInputElement;
    fireEvent.change(paramInput, { target: { value: "2.5" } });
    fireEvent.click(within(panel).getByTestId("research-submit-btn"));

    expect(await within(panel).findByTestId("research-form-error")).toBeTruthy();
    expect(submittedRequests).toHaveLength(0);
  });

  // Provenance: Ticket 05 (Unified Indicator & Alert Engine), ADR-0011 | Scale: medium | Kind: spec
  it("supports selecting classic indicators without signalsSchema, multi-parameter sets, search filtering, and indicatorConditions submission", async () => {
    const unifiedPlugins: PluginDescriptor[] = [
      {
        manifest: {
          id: "structure.swing-key-level",
          version: "1.0.0",
          kind: "structure",
          displayName: "Swing Key Levels",
          paramsSchema: {
            confirmBars: {
              type: "integer",
              label: "Confirm Bars",
              defaultValue: 2,
              min: 1,
              max: 20,
            },
          },
        },
        config: {
          pluginId: "structure.swing-key-level",
          enabled: true,
          params: { confirmBars: 2 },
          updatedTs: BASE_TS,
        },
      },
      {
        manifest: {
          id: "classic.ema",
          version: "0.1.0",
          kind: "indicator",
          displayName: "Exponential Moving Average",
          classic: true,
          paramsSchema: {
            length: { type: "integer", label: "Length", defaultValue: 20, min: 1, max: 500 },
          },
          seriesSchema: {
            ema: { label: "EMA", pane: "price", style: "line" },
          },
        },
        classic: true,
        config: null,
      },
      {
        manifest: {
          id: "classic.rsi",
          version: "0.1.0",
          kind: "indicator",
          displayName: "Relative Strength Index",
          classic: true,
          paramsSchema: {
            length: { type: "integer", label: "Length", defaultValue: 14, min: 1, max: 500 },
          },
          seriesSchema: {
            rsi: { label: "RSI", pane: "subpane", style: "line" },
          },
        },
        classic: true,
        config: null,
      },
    ];

    const { client, submittedRequests } = createResearchMockClient({ plugins: unifiedPlugins });
    const ws = createResearchTestWorkspace();
    render(
      <App
        gatewayClient={client}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    const panel = await screen.findByTestId("panel-research");
    const emaCheck = (await within(panel).findByTestId(
      "research-plugin-check-classic.ema",
    )) as HTMLInputElement;
    const rsiCheck = within(panel).getByTestId(
      "research-plugin-check-classic.rsi",
    ) as HTMLInputElement;
    const swingCheck = within(panel).getByTestId(
      "research-plugin-check-structure.swing-key-level",
    ) as HTMLInputElement;

    // Classic plugins with config: null are selectable but not auto-checked; custom enabled plugin is checked
    expect(swingCheck.checked).toBe(true);
    expect(emaCheck.checked).toBe(false);
    expect(rsiCheck.checked).toBe(false);

    // Search filters classic indicators cleanly
    const searchInput = within(panel).getByTestId("research-plugin-search") as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: "Relative Strength" } });
    expect(within(panel).queryByTestId("research-plugin-check-classic.ema")).toBeNull();
    expect(within(panel).getByTestId("research-plugin-check-classic.rsi")).toBeTruthy();

    fireEvent.change(searchInput, { target: { value: "" } });
    fireEvent.click(within(panel).getByTestId("research-plugin-check-classic.ema"));
    expect((within(panel).getByTestId("research-plugin-check-classic.ema") as HTMLInputElement).checked).toBe(true);

    // Configure multi-parameter sets for classic.ema
    fireEvent.click(within(panel).getByTestId("research-add-set-btn"));
    const emaLen0 = (await within(panel).findByTestId(
      "research-param-input-0-classic.ema-length",
    )) as HTMLInputElement;
    const emaLen1 = within(panel).getByTestId(
      "research-param-input-1-classic.ema-length",
    ) as HTMLInputElement;
    fireEvent.change(emaLen0, { target: { value: "20" } });
    fireEvent.change(emaLen1, { target: { value: "50" } });

    // Add dual-series indicatorCondition: EMA(20) cross_above EMA(50)
    fireEvent.click(within(panel).getByTestId("research-add-condition-btn"));
    const condLhsPlugin = within(panel).getByTestId(
      "research-condition-0-lhs-plugin",
    ) as HTMLSelectElement;
    fireEvent.change(condLhsPlugin, { target: { value: "classic.ema" } });
    fireEvent.change(within(panel).getByTestId("research-condition-0-lhs-param-length"), {
      target: { value: "20" },
    });
    fireEvent.change(within(panel).getByTestId("research-condition-0-op-select"), {
      target: { value: "cross_above" },
    });
    fireEvent.change(within(panel).getByTestId("research-condition-0-rhs-kind"), {
      target: { value: "series" },
    });
    fireEvent.change(within(panel).getByTestId("research-condition-0-rhs-plugin"), {
      target: { value: "classic.ema" },
    });
    fireEvent.change(within(panel).getByTestId("research-condition-0-rhs-param-length"), {
      target: { value: "50" },
    });

    fireEvent.click(within(panel).getByTestId("research-submit-btn"));

    await waitFor(() => {
      expect(submittedRequests).toHaveLength(1);
    });

    const req = submittedRequests[0]!;
    expect(req.pluginIds).toEqual(["structure.swing-key-level", "classic.ema"]);
    expect(req.parameterSets?.[0]?.pluginParams?.["classic.ema"]).toEqual({ length: 20 });
    expect(req.parameterSets?.[1]?.pluginParams?.["classic.ema"]).toEqual({ length: 50 });
    expect(req.indicatorConditions).toEqual([
      {
        kind: "indicator_condition",
        lhs: {
          kind: "series",
          pluginId: "classic.ema",
          seriesKey: "ema",
          params: { length: 20 },
        },
        op: "cross_above",
        rhs: {
          kind: "series",
          pluginId: "classic.ema",
          seriesKey: "ema",
          params: { length: 50 },
        },
        evaluationMode: "on_bar_close",
      },
    ]);
  });

  // Provenance: Ticket 05 (Unified Indicator & Alert Engine), ADR-0011 | Scale: medium | Kind: spec
  it("allows submitting indicatorConditions alone without selected plugins and blocks empty plugin+condition submissions", async () => {
    const unifiedPlugins: PluginDescriptor[] = [
      {
        manifest: {
          id: "classic.rsi",
          version: "0.1.0",
          kind: "indicator",
          displayName: "RSI",
          classic: true,
          paramsSchema: {
            length: { type: "integer", label: "Length", defaultValue: 14, min: 1, max: 500 },
          },
          seriesSchema: {
            rsi: { label: "RSI", pane: "subpane", style: "line" },
          },
        },
        classic: true,
        config: null,
      },
    ];
    const { client, submittedRequests } = createResearchMockClient({ plugins: unifiedPlugins });
    const ws = createResearchTestWorkspace();
    render(
      <App
        gatewayClient={client}
        initialLocale="zh-CN"
        canMountWorkspace={() => true}
        createWorkspace={ws.createWorkspace}
      />,
    );

    const panel = await screen.findByTestId("panel-research");
    const rsiCheck = (await within(panel).findByTestId(
      "research-plugin-check-classic.rsi",
    )) as HTMLInputElement;
    // Fallback auto-selected first plugin -> uncheck it
    expect(rsiCheck.checked).toBe(true);
    fireEvent.click(rsiCheck);
    expect(rsiCheck.checked).toBe(false);

    // Submitting with 0 plugins and 0 conditions shows validation error
    fireEvent.click(within(panel).getByTestId("research-submit-btn"));
    expect(await within(panel).findByTestId("research-form-error")).toBeTruthy();
    expect(submittedRequests).toHaveLength(0);

    // Add RSI > 70 condition and submit without checked plugins
    fireEvent.click(within(panel).getByTestId("research-add-condition-btn"));
    fireEvent.change(within(panel).getByTestId("research-condition-0-op-select"), {
      target: { value: "gt" },
    });
    fireEvent.change(within(panel).getByTestId("research-condition-0-rhs-constant"), {
      target: { value: "70" },
    });

    fireEvent.click(within(panel).getByTestId("research-submit-btn"));
    await waitFor(() => {
      expect(submittedRequests).toHaveLength(1);
    });
    expect(submittedRequests[0]?.pluginIds).toBeUndefined();
    expect(submittedRequests[0]?.indicatorConditions).toEqual([
      {
        kind: "indicator_condition",
        lhs: {
          kind: "series",
          pluginId: "classic.rsi",
          seriesKey: "rsi",
          params: { length: 14 },
        },
        op: "gt",
        rhs: { kind: "constant", value: assertDecimalStr("70") },
        evaluationMode: "on_bar_close",
      },
    ]);
  });
});
