// @vitest-environment jsdom
/**
 * Part 3 end-to-end verification across real TalariaDaemon (Data Foundation, Deterministic Core,
 * ResearchJobManager, PermissionGateway) + real HttpGatewayClient + real React Workbench UI:
 * Research multi-set scan job -> plugin_signal alert rule -> closed bar trigger & ALERT_TRIGGER
 * EvidenceSnapshot with pluginContext -> read-only snapshot chart replay -> exit replay restore.
 * Provenance: Ticket 08 (08-end-to-end-acceptance), spec.md §8, ADR-0007.
 * Scale: large | Kind: spec
 */
import crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  Vela,
  type DrawingIntent,
  type IChartRenderer,
  type IDrawingsRendererPort,
  type IndicatorModel,
  type IndicatorRenderHandle,
  type MarketDataFeed,
  type OHLCV,
  type ScenePatch,
  type SerializedDrawing,
  type TimelineMark,
} from "@talaria/vela";
import { sidePanels, widgetAttachments, type WidgetContext } from "@talaria/vela/plugin";
import { TALARIA_ACTION_IDS } from "../src/chart/vela-workspace-chrome.js";
import { attachTopbarActionButtons } from "./helpers/fake-vela-topbar.js";
import type { VelaWorkspaceOptions, WorkspaceEventMap } from "@talaria/vela/workspace";
import { buildDefaultDemoFixtures, startTalariaDaemon } from "@talaria/daemon";
import {
  assertDecimalStr,
  BarRecordSchema,
  type MarketTickEvent,
} from "@talaria/types";
import {
  SNAPSHOT_REPLAY_NATIVE_TYPE,
  unregisterTalariaNativeIndicators,
} from "../src/chart/vela-core-projections.js";
import type { VelaWorkspaceCellLike } from "../src/chart/vela-cell-bridge.js";
import { App } from "../src/renderer/App.js";
import type { VelaWorkspaceLike } from "../src/renderer/components/VelaWorkbenchHost.js";
import { HttpGatewayClient } from "../src/renderer/lib/gateway-client.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-part3-e2e-"));
  tempDirs.push(dir);
  return dir;
}

const WORKSPACE_PLUGINS_DIR = path.resolve(import.meta.dirname, "../../../plugins");

/**
 * Minimal RFC 6455 loopback WebSocket bridge over `node:http` for jsdom tests.
 * Node 24's built-in undici WebSocket fails inside jsdom because undici constructs
 * `globalThis.Event` (replaced by jsdom) and dispatches it on Node's EventTarget.
 * Using `node:http` Upgrade lets `HttpGatewayClient.subscribeEvents` connect to the
 * real GatewayServer `/ws/events` endpoint over loopback TCP without unhandled errors.
 */
class LoopbackJsdomWebSocket extends EventTarget {
  private req: http.ClientRequest | null = null;
  private socket: Socket | null = null;
  private closed = false;
  private buffer = Buffer.alloc(0);

  constructor(urlStr: string) {
    super();
    const parsed = new URL(urlStr);
    const key = crypto.randomBytes(16).toString("base64");
    const req = http.request({
      host: parsed.hostname,
      port: Number(parsed.port || 80),
      path: `${parsed.pathname}${parsed.search}`,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": key,
        "Sec-WebSocket-Version": "13",
      },
    });
    this.req = req;

    req.on("upgrade", (_res, socket, head) => {
      this.req = null;
      if (this.closed) {
        socket.destroy();
        return;
      }
      this.socket = socket;
      if (head.length > 0) {
        this.handleData(head);
      }
      socket.on("data", (chunk: Buffer) => this.handleData(chunk));
      socket.on("close", () => {
        this.socket = null;
        if (!this.closed) {
          this.closed = true;
          this.dispatchEvent(new Event("close"));
        }
      });
      socket.on("error", () => {
        if (!this.closed) {
          this.dispatchEvent(new Event("error"));
          this.close();
        }
      });
      this.dispatchEvent(new Event("open"));
    });

    req.on("response", (res) => {
      res.resume();
      this.req = null;
      if (!this.closed) {
        this.dispatchEvent(new Event("error"));
        this.close();
      }
    });

    req.on("error", () => {
      this.req = null;
      if (!this.closed) {
        this.dispatchEvent(new Event("error"));
        this.close();
      }
    });
    req.end();
  }

  private handleData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const first = this.buffer[0]!;
      const second = this.buffer[1]!;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let payloadLen = second & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        payloadLen = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }

      const maskBytes = masked ? 4 : 0;
      if (this.buffer.length < offset + maskBytes + payloadLen) return;

      const payload = Buffer.from(
        this.buffer.subarray(offset + maskBytes, offset + maskBytes + payloadLen),
      );
      if (masked) {
        const maskKey = this.buffer.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] = payload[i]! ^ maskKey[i % 4]!;
        }
      }
      this.buffer = this.buffer.subarray(offset + maskBytes + payloadLen);

      if (opcode === 0x08) {
        this.close();
        return;
      }
      if (opcode === 0x09 && this.socket) {
        if (payload.length > 125) {
          this.close();
          return;
        }
        // Reply to ping with masked pong carrying the echoed payload
        const mask = crypto.randomBytes(4);
        const header = Buffer.from([0x8a, 0x80 | payload.length]);
        const maskedPayload = Buffer.from(payload);
        for (let i = 0; i < maskedPayload.length; i += 1) {
          maskedPayload[i] = maskedPayload[i]! ^ mask[i % 4]!;
        }
        this.socket.write(Buffer.concat([header, mask, maskedPayload]));
        continue;
      }
      if (opcode === 0x01) {
        this.dispatchEvent(new MessageEvent("message", { data: payload.toString("utf8") }));
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.req?.destroy();
    this.req = null;
    this.socket?.destroy();
    this.socket = null;
    this.dispatchEvent(new Event("close"));
  }
}

const originalWebSocket = globalThis.WebSocket;

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class ResizeObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    };
  }
  globalThis.WebSocket = LoopbackJsdomWebSocket as unknown as typeof WebSocket;
});

afterAll(() => {
  globalThis.WebSocket = originalWebSocket;
});

afterEach(async () => {
  cleanup();
  unregisterTalariaNativeIndicators();
  if (typeof window !== "undefined") {
    window.localStorage.clear();
  }
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createPart3VelaHarness(initialBars: OHLCV[]) {
  let intentCb: ((intent: DrawingIntent) => void) | null = null;
  const mountedModels = new Map<string, IndicatorModel>();
  let timelineMarks: TimelineMark[] = [];
  let visibleRange = {
    from: initialBars[0]?.time ?? 1_700_000_000_000,
    to: initialBars[initialBars.length - 1]?.time ?? 1_700_036_000_000,
  };

  const port: IDrawingsRendererPort = {
    setToolbar: vi.fn(),
    showToolbar: vi.fn(),
    setActiveTool: vi.fn(),
    syncDrawings: vi.fn(),
    setSelection: vi.fn(),
    openSettings: vi.fn(),
    onDrawingIntent: (cb) => {
      intentCb = cb;
      return () => {
        intentCb = null;
      };
    },
  };

  const renderer: IChartRenderer = {
    capabilities: {
      panes: true,
      paneManagement: true,
      fills: "native",
      bgcolor: "native",
      hline: "native",
      markers: true,
      barcolor: "native",
      perPointColor: true,
      drawings: true,
      userDrawings: true,
      timelineMarks: true,
      tables: false,
      inputsUI: false,
    },
    name: "part3-e2e-headless",
    features: [],
    applyFeature: vi.fn(),
    readFeature: vi.fn(() => undefined),
    mount: vi.fn(),
    setTheme: vi.fn(),
    resize: vi.fn(),
    destroy: vi.fn(),
    setBars: vi.fn(),
    updateBar: vi.fn(),
    ensurePane: vi.fn(),
    removePane: vi.fn(),
    mountIndicator: (model: IndicatorModel): IndicatorRenderHandle => {
      mountedModels.set(model.id, model);
      return { id: model.id };
    },
    updateIndicator: (handle: IndicatorRenderHandle, patch: ScenePatch) => {
      const prev = mountedModels.get(handle.id);
      if (!prev) return;
      if (patch.kind === "schema") {
        const nextSeries = prev.series
          .filter((s) => !patch.removed.includes(s.id))
          .concat(patch.added);
        mountedModels.set(handle.id, { ...prev, series: nextSeries });
        return;
      }
      mountedModels.set(handle.id, {
        ...prev,
        ...(patch.lines ? { lines: patch.lines } : {}),
        ...(patch.boxes ? { boxes: patch.boxes } : {}),
        ...(patch.labels ? { labels: patch.labels } : {}),
        ...(patch.backgrounds ? { backgrounds: patch.backgrounds } : {}),
        ...(patch.priceLines ? { priceLines: patch.priceLines } : {}),
      });
    },
    removeIndicator: (handle: IndicatorRenderHandle) => {
      mountedModels.delete(handle.id);
    },
    setIndicatorInputs: vi.fn(),
    onInputChange: () => () => {},
    onRemoveIndicator: () => () => {},
    onCrosshairMove: () => () => {},
    onClick: () => () => {},
    getVisibleRange: () => visibleRange,
    setVisibleRange: (r) => {
      visibleRange = { ...r };
    },
    onViewportChange: () => () => {},
    setTimelineMarks: (marks) => {
      timelineMarks = [...marks];
    },
    userDrawingsPort: port,
  };

  const dataFeed: MarketDataFeed = {
    load: async () => initialBars.map((b) => ({ ...b })),
    subscribe: () => () => {},
  };

  const chart = new Vela(
    document.createElement("div"),
    {
      symbol: "BINANCE:BTC-USDT-PERP",
      timeframe: "60",
      volume: false,
      bars: initialBars.length,
    },
    { renderer, dataFeed },
  );

  const cell: VelaWorkspaceCellLike = {
    id: "c1",
    chart,
    get symbol() {
      return chart.market.symbol ?? "BINANCE:BTC-USDT-PERP";
    },
    get timeframe() {
      return chart.market.timeframe ?? "60";
    },
    setSymbol(sym: string) {
      void chart.setMarket({ symbol: sym });
    },
    setTimeframe(tf: string) {
      void chart.setMarket({ timeframe: tf });
    },
  };

  const wsListeners = new Map<keyof WorkspaceEventMap, Set<(payload: unknown) => void>>();
  const replayListeners = new Map<string, Set<(payload?: unknown) => void>>();

  const createWorkspace = vi.fn(
    (container: HTMLElement, options: VelaWorkspaceOptions): VelaWorkspaceLike => {
      const root = document.createElement("div");
      root.className = "vela-workspace";
      const topbar = document.createElement("div");
      topbar.className = "vela-widget-topbar";
      const leftHost = document.createElement("span");
      leftHost.className = "vela-widget-actions-left";
      const rightHost = document.createElement("span");
      rightHost.className = "vela-widget-actions";
      topbar.append(leftHost, rightHost);
      const panelsHost = document.createElement("div");
      const stripsHost = document.createElement("div");
      root.append(topbar, panelsHost, stripsHost);
      container.appendChild(root);

      const ctx: WidgetContext = {
        chart: chart as unknown as WidgetContext["chart"],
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
          locale: options.locale ?? "zh-Hans",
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
      attachTopbarActionButtons(topbar, ctx);
      for (const panel of sidePanels()) {
        if (!panel.id.startsWith("talaria.")) continue;
        const body = document.createElement("div");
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

      return {
        root,
        replay: {
          state: { active: false, playing: false, cursorTime: null, remaining: 0, nextTime: null, intervalMs: 1000 },
          bounds: { first: initialBars[0]?.time ?? 1_700_000_000_000, last: initialBars[initialBars.length - 1]?.time ?? 1_700_036_000_000 },
          start: vi.fn(async () => {}),
          stop: vi.fn(),
          play: vi.fn(),
          pause: vi.fn(),
          step: vi.fn(() => true),
          on: vi.fn((event: string, cb: (payload?: unknown) => void) => {
            let set = replayListeners.get(event);
            if (!set) {
              set = new Set();
              replayListeners.set(event, set);
            }
            set.add(cb);
            return () => set.delete(cb);
          }),
        } as unknown as VelaWorkspaceLike["replay"],
        cells: () => [cell] as unknown as ReturnType<VelaWorkspaceLike["cells"]>,
        active: cell as unknown as VelaWorkspaceLike["active"],
        chart: chart as unknown as VelaWorkspaceLike["chart"],
        setTheme: vi.fn(),
        setLocale: vi.fn(),
        setLayout: vi.fn(),
        on: ((event: keyof WorkspaceEventMap, cb: (payload: unknown) => void) => {
          let set = wsListeners.get(event);
          if (!set) {
            set = new Set();
            wsListeners.set(event, set);
          }
          set.add(cb);
          return () => set.delete(cb);
        }) as unknown as VelaWorkspaceLike["on"],
        toast: vi.fn(),
        destroy: vi.fn(() => {
          for (const d of disposers) d();
          chart.destroy();
        }),
      };
    },
  );

  return {
    cell,
    chart,
    createWorkspace,
    getMountedModels: () => mountedModels,
    getTimelineMarks: () => timelineMarks,
    emitIntent: (intent: DrawingIntent) => intentCb?.(intent),
  };
}

describe("Part 3 Talaria End-to-End Acceptance (Daemon + HttpGatewayClient + VelaWorkspace UI)", () => {
  it("runs Research scan job -> plugin_signal alert -> closed-bar trigger -> read-only snapshot chart replay -> exit replay", async () => {
    Object.defineProperty(window, "innerWidth", {
      writable: true,
      configurable: true,
      value: 1440,
    });

    const dataDir = makeTempDir();
    const demoBundle = buildDefaultDemoFixtures();
    const daemon = await startTalariaDaemon({
      dataDir,
      pluginsDir: WORKSPACE_PLUGINS_DIR,
      demoFixtures: true,
      port: 0,
      demoTickIntervalMs: 0,
    });
    cleanups.push(() => daemon.stop());

    const client = new HttpGatewayClient({
      baseUrl: daemon.descriptor.baseUrl,
      wsUrl: daemon.descriptor.wsUrl,
      humanToken: daemon.descriptor.tokens.HUMAN,
      keepDaemonOnClose: false,
    });

    const initialView = await client.queryBars("BINANCE:BTC-USDT-PERP", "1h", Date.now(), 60, false);
    const harness = createPart3VelaHarness(
      initialView.bars.map((b) => ({
        time: b.tsEvent,
        open: Number(b.open),
        high: Number(b.high),
        low: Number(b.low),
        close: Number(b.close),
        volume: Number(b.volume),
      })),
    );
    await harness.chart.ready();

    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="zh-CN"
        canMountWorkspace={() => true}
        createWorkspace={harness.createWorkspace}
      />,
    );

    await waitFor(
      () => {
        expect(screen.getByTestId("vela-workbench-host")).toBeTruthy();
        expect(screen.getByTestId("panel-research")).toBeTruthy();
      },
      { timeout: 10_000 },
    );

    // -----------------------------------------------------------------------
    // 1. Research Panel (Portal): select instrument, timeframe, plugins & multi-set params -> /api/research/jobs
    // -----------------------------------------------------------------------
    const researchPanel = await screen.findByTestId("panel-research", {}, { timeout: 10_000 });
    await within(researchPanel).findByTestId(
      "research-plugin-check-structure.bos-choch",
      {},
      { timeout: 10_000 },
    );

    fireEvent.change(within(researchPanel).getByTestId("research-instrument-select"), {
      target: { value: "BINANCE:BTC-USDT-PERP" },
    });
    fireEvent.change(within(researchPanel).getByTestId("research-timeframe-select"), {
      target: { value: "1m" },
    });

    const pluginCheckboxes = within(researchPanel)
      .getByTestId("research-plugin-list")
      .querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    for (const cb of pluginCheckboxes) {
      const testId = cb.getAttribute("data-testid") ?? "";
      const wantChecked =
        testId === "research-plugin-check-structure.fvg" ||
        testId === "research-plugin-check-structure.bos-choch";
      if (cb.checked !== wantChecked) {
        fireEvent.click(cb);
      }
    }

    fireEvent.click(within(researchPanel).getByTestId("research-add-set-btn"));
    const labelInput1 = within(researchPanel).getByTestId(
      "research-param-set-label-1",
    ) as HTMLInputElement;
    fireEvent.change(labelInput1, { target: { value: "快速均线对比组" } });

    const confirmBarsInput1 = within(researchPanel).getByTestId(
      "research-param-input-1-structure.bos-choch-confirmBars",
    ) as HTMLInputElement;
    fireEvent.change(confirmBarsInput1, { target: { value: "2" } });

    fireEvent.click(within(researchPanel).getByTestId("research-submit-btn"));

    const resultsSection = await within(researchPanel).findByTestId(
      "research-results",
      {},
      { timeout: 15_000 },
    );
    expect(within(resultsSection).getByTestId("research-summary-cards")).toBeTruthy();
    const compareTable = within(resultsSection).getByTestId("research-comparison-table");
    expect(within(compareTable).getByTestId("research-compare-row-0")).toBeTruthy();
    expect(within(compareTable).getByTestId("research-compare-row-1")).toBeTruthy();
    expect(compareTable.textContent).toContain("快速均线对比组");

    expect(within(resultsSection).getByTestId("research-hit-row-0")).toBeTruthy();
    const jobsList = await client.listResearchJobs(10);
    expect(jobsList.length).toBeGreaterThanOrEqual(1);
    expect(jobsList[0]!.status).toBe("completed");
    expect(jobsList[0]!.totalHits).toBeGreaterThan(0);

    // -----------------------------------------------------------------------
    // 2. Alerts Dock (Portal): switch cell to 1m, create plugin_signal rule, then switch cell to 15m
    //    so replay later proves switching to snapshot's 1m & restoring original 15m on exit
    // -----------------------------------------------------------------------
    await act(async () => {
      harness.cell.setTimeframe?.("1");
      await harness.chart.ready();
    });

    fireEvent.click(screen.getByTestId("vela-alerts-dock-toggle"));
    fireEvent.click(screen.getByTestId("vela-alerts-dock-sec-alerts"));
    const alertsPanel = await screen.findByTestId("panel-alerts-audit", {}, { timeout: 10_000 });

    const kindSelect = within(alertsPanel).getByLabelText("预警触发条件") as HTMLSelectElement;
    fireEvent.change(kindSelect, { target: { value: "plugin_signal" } });

    const pluginSelect = within(alertsPanel).getByTestId(
      "alert-plugin-select",
    ) as HTMLSelectElement;
    fireEvent.change(pluginSelect, { target: { value: "structure.bos-choch" } });

    const signalSelect = within(alertsPanel).getByTestId(
      "alert-signal-select",
    ) as HTMLSelectElement;
    fireEvent.change(signalSelect, { target: { value: "*" } });

    const alertNameInput = within(alertsPanel).getByLabelText("预警名称") as HTMLInputElement;
    fireEvent.change(alertNameInput, { target: { value: "E2E 结构突破预警" } });
    fireEvent.submit(alertNameInput.closest("form")!);

    expect(
      await within(alertsPanel).findByText("E2E 结构突破预警", {}, { timeout: 10_000 }),
    ).toBeTruthy();

    // Switch live cell to 15m before triggering & entering replay
    await act(async () => {
      harness.cell.setTimeframe?.("15");
      await harness.chart.ready();
    });
    expect(harness.cell.timeframe).toBe("15");

    await client.setPluginConfig("indicator.orderflow-cvd", {
      enabled: true,
      params: {},
    });

    // -----------------------------------------------------------------------
    // 3. Ingest 3-bar bullish FVG + closed bearish break bar through DeterministicCore to
    //    trigger fvg_break_bearish & freeze an ALERT_TRIGGER EvidenceSnapshot with pluginContext
    // -----------------------------------------------------------------------
    const makeClosed1mBar = (offsetIdx: number, open: string, high: string, low: string, close: string) => {
      const tsEvent = demoBundle.lastBtcBarTs + offsetIdx * 60_000;
      return BarRecordSchema.parse({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent,
        tsAvailable: tsEvent + 60_000,
        open: assertDecimalStr(open),
        high: assertDecimalStr(high),
        low: assertDecimalStr(low),
        close: assertDecimalStr(close),
        volume: assertDecimalStr("28.500"),
        quoteVolume: assertDecimalStr("1436400"),
        takerBuyVolume: assertDecimalStr("16.500"),
        takerBuyQuoteVolume: assertDecimalStr("831600"),
        isClosed: true,
      });
    };
    const fvgBars = [
      makeClosed1mBar(1, demoBundle.lastBtcClose, "50310.0", "50290.0", "50300.0"),
      makeClosed1mBar(2, "50300.0", "50420.0", "50300.0", "50410.0"),
      makeClosed1mBar(3, "50410.0", "50450.0", "50380.0", "50440.0"),
      makeClosed1mBar(4, "50440.0", "50440.0", "49900.0", "50000.0"),
      makeClosed1mBar(5, "50000.0", "50280.0", "50000.0", "50250.0"),
      makeClosed1mBar(6, "50250.0", "50380.0", "50220.0", "50360.0"),
      makeClosed1mBar(7, "50360.0", "50460.0", "50340.0", "50440.0"),
    ];
    for (const fvgBar of fvgBars) {
      await daemon.dataFoundation.ingestBar(fvgBar);
    }

    const nextBarTs = demoBundle.lastBtcBarTs + 8 * 60_000;
    const bearishCrossTick: MarketTickEvent = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: nextBarTs,
      tsAvailable: nextBarTs + 60_000,
      isBarClosed: true,
      bar: BarRecordSchema.parse({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent: nextBarTs,
        tsAvailable: nextBarTs + 60_000,
        open: "50440.0",
        high: assertDecimalStr("50440.0"),
        low: assertDecimalStr("49280.0"),
        close: assertDecimalStr("49300.0"),
        volume: assertDecimalStr("28.500"),
        quoteVolume: assertDecimalStr("1405050"),
        takerBuyVolume: assertDecimalStr("9.500"),
        takerBuyQuoteVolume: assertDecimalStr("468350"),
        isClosed: true,
      }),
    };

    await daemon.dataFoundation.ingestBar(bearishCrossTick.bar);
    const triggered = await daemon.core.processMarketTick(bearishCrossTick);
    const signalTrigger = triggered.find((t) => t.pluginId === "structure.bos-choch");
    expect(signalTrigger).toBeDefined();
    expect(signalTrigger!.snapshotId).toMatch(/^snap-/);

    const frozenSnapshot = await client.getSnapshot(signalTrigger!.snapshotId);
    expect(frozenSnapshot).not.toBeNull();
    expect(frozenSnapshot!.reason).toBe("ALERT_TRIGGER");
    expect(frozenSnapshot!.pluginContext).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pluginId: "structure.bos-choch",
          enabled: true,
        }),
      ]),
    );

    // Verify trigger record appears in docked AlertsAuditPanel via WebSocket alert.triggered event
    fireEvent.click(screen.getByTestId("vela-alerts-dock-sec-triggers"));
    const trigPanel = await screen.findByTestId("panel-alerts-audit");
    const trigMeta = await within(trigPanel).findByTestId(
      `trigger-plugin-meta-${signalTrigger!.triggerId}`,
      {},
      { timeout: 10_000 },
    );
    expect(trigMeta.textContent).toContain("看跌");

    // -----------------------------------------------------------------------
    // 4. Click snapshotId in trigger record -> enter read-only Vela Snapshot Chart Replay
    // -----------------------------------------------------------------------
    const snapBtn = within(trigPanel).getByRole("button", { name: signalTrigger!.snapshotId });
    fireEvent.click(snapBtn);

    const banner = await screen.findByTestId("vela-snapshot-replay-banner", {}, { timeout: 10_000 });
    expect(within(banner).getByTestId("vela-snapshot-replay-id").textContent).toBe(
      signalTrigger!.snapshotId,
    );
    expect(within(banner).getByTestId("vela-snapshot-replay-param-source").textContent).toContain(
      "快照插件上下文",
    );
    fireEvent.click(screen.getByTestId(`vela-topbar-action-${TALARIA_ACTION_IDS.replay}`));
    expect((screen.getByTestId("vela-replay-toggle") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(document, { key: "Escape" });

    // Locked cell blocks symbol/timeframe changes while in snapshot replay
    expect(harness.cell.timeframe).toBe("1");
    harness.cell.setTimeframe?.("240");
    expect(harness.cell.timeframe).toBe("1");

    await waitFor(
      () => {
        const models = Array.from(harness.getMountedModels().values());
        const replayModel = models.find((m) => m.native?.type === SNAPSHOT_REPLAY_NATIVE_TYPE);
        expect(replayModel).toBeDefined();
        expect(
          models.some((m) => m.series.some((s) => s.id.startsWith("core:indicator.orderflow-cvd:"))),
        ).toBe(true);
        expect(harness.getTimelineMarks().some((m) => m.id.includes(signalTrigger!.snapshotId))).toBe(
          true,
        );
      },
      { timeout: 10_000 },
    );

    // -----------------------------------------------------------------------
    // 5. Click Exit Replay -> restore live state and 15m timeframe
    // -----------------------------------------------------------------------
    fireEvent.click(screen.getByTestId("vela-snapshot-replay-exit-btn"));

    await waitFor(
      () => {
        expect(screen.queryByTestId("vela-snapshot-replay-banner")).toBeNull();
        expect(harness.cell.timeframe).toBe("15");
        const models = Array.from(harness.getMountedModels().values());
        expect(models.some((m) => m.native?.type === SNAPSHOT_REPLAY_NATIVE_TYPE)).toBe(false);
      },
      { timeout: 10_000 },
    );
    fireEvent.click(screen.getByTestId(`vela-topbar-action-${TALARIA_ACTION_IDS.replay}`));
    await waitFor(
      () => {
        expect((screen.getByTestId("vela-replay-toggle") as HTMLButtonElement).disabled).toBe(false);
      },
      { timeout: 10_000 },
    );
  }, 45_000);
});
