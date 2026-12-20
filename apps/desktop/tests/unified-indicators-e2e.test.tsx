// @vitest-environment jsdom
/**
 * Closed-loop end-to-end acceptance suite for ADR-0011 (Ticket 06):
 * Unified Classic Indicator Engine, Tiered Precision, Multi-Instance Snapshots,
 * Generic `indicator_condition` Alerts, External Agent MCP Context, Snapshot Chart Replay,
 * and Bit-Identical Research Scan Job Parity.
 *
 * Exercises real:
 *   TalariaDaemon (DataFoundation + DeterministicCore + PluginRegistry + PermissionGateway)
 *   + Streamable HTTP `/mcp` + WebSocket `/ws/events` + HttpGatewayClient + React App/VelaWorkspace.
 *
 * Provenance: Ticket 06 (06-e2e-acceptance-and-legacy-cleanup), spec.md, ADR-0011.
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
  type TimelineMark,
} from "@talaria/vela";
import {
  legendActions,
  sidePanels,
  topbarActionOverride,
  widgetActions,
  widgetAttachments,
  type WidgetContext,
} from "@talaria/vela/plugin";
import { attachTopbarActionButtons } from "./helpers/fake-vela-topbar.js";
import type { VelaWorkspaceOptions, WorkspaceEventMap } from "@talaria/vela/workspace";
import { buildDefaultDemoFixtures, startTalariaDaemon } from "@talaria/daemon";
import {
  assertDecimalStr,
  BarRecordSchema,
  type AlertRule,
  type AlertTriggerEvent,
  type CoreEvent,
  type EvidenceSnapshot,
  type MarketTickEvent,
  type WakeupEvent,
} from "@talaria/types";
import { TALARIA_ACTION_IDS } from "../src/chart/vela-workspace-chrome.js";
import {
  SNAPSHOT_REPLAY_NATIVE_TYPE,
  TALARIA_REPLAY_INSTANCE_PREFIX,
  unregisterTalariaNativeIndicators,
} from "../src/chart/vela-core-projections.js";
import type { VelaWorkspaceCellLike } from "../src/chart/vela-cell-bridge.js";
import { App } from "../src/renderer/App.js";
import type { VelaWorkspaceLike } from "../src/renderer/components/VelaWorkbenchHost.js";
import { HttpGatewayClient } from "../src/renderer/lib/gateway-client.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-unified-e2e-"));
  tempDirs.push(dir);
  return dir;
}

const WORKSPACE_PLUGINS_DIR = path.resolve(import.meta.dirname, "../../../plugins");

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

interface JsonRpcResponse {
  readonly jsonrpc: string;
  readonly id?: number;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code: number; readonly message: string };
}

async function parseMcpJsonRpc(res: Response): Promise<JsonRpcResponse> {
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    const raw = await res.text();
    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        const jsonPart = line.slice("data:".length).trim();
        if (jsonPart) {
          return JSON.parse(jsonPart) as JsonRpcResponse;
        }
      }
    }
    throw new Error(`Empty SSE response from /mcp: ${raw}`);
  }
  return (await res.json()) as JsonRpcResponse;
}

class McpHttpClient {
  private nextId = 1;
  private sessionId = "";

  constructor(
    private readonly mcpUrl: string,
    private readonly token: string,
  ) {}

  async initialize(clientName = "antigravity-unified-e2e"): Promise<void> {
    const initRes = await fetch(this.mcpUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: this.nextId++,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: clientName, version: "1.0.0" },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    const sid = initRes.headers.get("mcp-session-id");
    expect(sid).toBeTruthy();
    this.sessionId = sid!;

    const initializedRes = await fetch(this.mcpUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-session-id": this.sessionId,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
        params: {},
      }),
    });
    expect(initializedRes.status).toBeGreaterThanOrEqual(200);
    expect(initializedRes.status).toBeLessThan(300);
  }

  async callTool<T = unknown>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const res = await fetch(this.mcpUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-session-id": this.sessionId,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: this.nextId++,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    expect(res.status).toBe(200);
    const rpc = await parseMcpJsonRpc(res);
    expect(rpc.error).toBeUndefined();
    const result = rpc.result as {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
    };
    expect(result.isError).not.toBe(true);
    return JSON.parse(result.content[0]!.text) as T;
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
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createUnifiedVelaHarness(initialBars: OHLCV[]) {
  const mountedModels = new Map<string, IndicatorModel>();
  let timelineMarks: TimelineMark[] = [];
  let visibleRange = {
    from: initialBars[0]?.time ?? 1_700_000_000_000,
    to: initialBars[initialBars.length - 1]?.time ?? 1_700_036_000_000,
  };
  let latestCtx: WidgetContext | null = null;
  let intentCb: ((intent: DrawingIntent) => void) | null = null;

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
    name: "unified-e2e-headless",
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

  (chart as unknown as { availableNativeIndicators?: () => Promise<unknown[]> }).availableNativeIndicators =
    async () => [
      { type: "volume", title: "Volume", supported: true, present: false },
      { type: "ema", title: "Exponential Moving Average", supported: true, present: false, multiInstance: true },
      { type: "rsi", title: "Relative Strength Index", supported: true, present: false, multiInstance: true },
      { type: "vpvr", title: "Volume Profile Visible Range", supported: true, present: false },
      { type: "correlation-coefficient", title: "Correlation Coefficient", supported: true, present: false },
    ];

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
        setSymbol: (sym) => {
          cell.setSymbol?.(sym);
        },
        setTimeframe: (tf) => {
          cell.setTimeframe?.(tf);
        },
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
        addNativeIndicator: ((type: string, opts?: Parameters<Vela["addNativeIndicator"]>[1]) => {
          void chart.addNativeIndicator(type, opts);
        }) as WidgetContext["addNativeIndicator"],
        stateChanged: vi.fn(),
        topbar: { isVisible: () => true, setVisible: vi.fn() },
        panels: { list: () => [], openId: () => null, isMaximized: () => false, onDidChange: () => () => {} },
        sidebar: { enabled: true, setBadge: vi.fn(), refresh: vi.fn(), isVisible: () => true, setVisible: vi.fn() },
        fullscreen: { isOn: () => false, set: vi.fn(), onDidChange: () => () => {} },
      };
      latestCtx = ctx;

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
          bounds: {
            first: initialBars[0]?.time ?? 1_700_000_000_000,
            last: initialBars[initialBars.length - 1]?.time ?? 1_700_036_000_000,
          },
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
    getLatestCtx: () => latestCtx,
    getMountedModels: () => mountedModels,
    getTimelineMarks: () => timelineMarks,
    emitIntent: (intent: DrawingIntent) => intentCb?.(intent),
  };
}

describe("Unified Classic Indicators, Tiered Precision & Generic Alert Engine Closed-Loop E2E (Ticket 06)", () => {
  it("runs multi-instance classic indicators -> indicator_condition alerts -> SHA-256 snapshot + MCP -> Snapshot Chart Replay -> matching Research Scan Job", async () => {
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

    // Seed 25 closed downtrend 1m bars so EMA(20) < EMA(50) and RSI(14) < 40 before alerts are created
    const instrumentId = "BINANCE:BTC-USDT-PERP";
    const timeframe = "1m" as const;
    let lastTs = demoBundle.lastBtcBarTs;
    let prevClose = Number(demoBundle.lastBtcClose);
    const makeClosed1mBar = (tsEvent: number, openNum: number, closeNum: number) => {
      const highNum = Math.max(openNum, closeNum) + 15;
      const lowNum = Math.min(openNum, closeNum) - 15;
      return BarRecordSchema.parse({
        instrumentId,
        timeframe,
        tsEvent,
        tsAvailable: tsEvent + 60_000,
        open: assertDecimalStr(openNum.toFixed(1)),
        high: assertDecimalStr(highNum.toFixed(1)),
        low: assertDecimalStr(lowNum.toFixed(1)),
        close: assertDecimalStr(closeNum.toFixed(1)),
        volume: assertDecimalStr("42.500"),
        quoteVolume: assertDecimalStr((closeNum * 42.5).toFixed(2)),
        takerBuyVolume: assertDecimalStr("22.000"),
        takerBuyQuoteVolume: assertDecimalStr((closeNum * 22).toFixed(2)),
        isClosed: true,
      });
    };

    const downtrendStartTs = lastTs + 60_000;
    for (let i = 1; i <= 25; i += 1) {
      lastTs += 60_000;
      const nextClose = prevClose - 45;
      const bar = makeClosed1mBar(lastTs, prevClose, nextClose);
      await daemon.dataFoundation.ingestBar(bar);
      prevClose = nextClose;
    }

    const client = new HttpGatewayClient({
      baseUrl: daemon.descriptor.baseUrl,
      wsUrl: daemon.descriptor.wsUrl,
      humanToken: daemon.descriptor.tokens.HUMAN,
      keepDaemonOnClose: false,
    });

    const wsEvents: CoreEvent[] = [];
    const unsubWs = client.subscribeEvents((ev) => wsEvents.push(ev));
    cleanups.push(unsubWs);

    const initialView = await client.queryBars(
      instrumentId,
      timeframe,
      lastTs + 60_000,
      100,
      false,
    );
    expect(initialView.bars.length).toBeGreaterThanOrEqual(80);

    const harness = createUnifiedVelaHarness(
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
        initialLocale="en"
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

    // Ensure chart cell & App context are synchronized on 1m
    await act(async () => {
      harness.cell.setTimeframe?.("1");
      await harness.chart.ready();
    });
    expect(harness.cell.timeframe).toBe("1");

    // -----------------------------------------------------------------------
    // 1. Unified `/` Modal check + Attach Multi-Instance Classic Indicators (EMA 20, EMA 50, RSI 14)
    // -----------------------------------------------------------------------
    const indicatorsOverride = topbarActionOverride("indicators");
    expect(indicatorsOverride).toBeDefined();
    await act(async () => {
      indicatorsOverride!.run(harness.getLatestCtx()!);
    });
    const dialog = await screen.findByTestId("talaria-indicators-dialog");
    fireEvent.click(within(dialog).getByTestId("talaria-indicator-tab-technical"));
    await waitFor(() => {
      const emaRow = within(dialog).getByTestId("talaria-native-row-ema");
      const rsiRow = within(dialog).getByTestId("talaria-native-row-rsi");
      expect(emaRow.textContent).toContain("Built-in");
      expect(emaRow.textContent).not.toContain("View Only");
      expect(emaRow.textContent).not.toContain("Core · Alertable");
      expect(rsiRow.textContent).toContain("Built-in");
      expect(rsiRow.textContent).not.toContain("View Only");
      expect(within(dialog).queryByTestId("talaria-core-row-classic.ema")).toBeNull();
      expect(within(dialog).queryByTestId("talaria-core-row-classic.rsi")).toBeNull();
    });

    // Close the modal so background dock/panel controls remain accessible
    const closeBtn = dialog
      .closest('[data-slot="dialog-content"]')
      ?.querySelector<HTMLButtonElement>('[data-slot="dialog-close"]');
    if (closeBtn) {
      fireEvent.click(closeBtn);
    } else {
      fireEvent.keyDown(dialog, { key: "Escape" });
    }

    // Attach multi-instance classic indicators directly to the live Vela chart
    let ema20Handle!: ReturnType<typeof harness.chart.addNativeIndicator>;
    let ema50Handle!: ReturnType<typeof harness.chart.addNativeIndicator>;
    let rsiHandle!: ReturnType<typeof harness.chart.addNativeIndicator>;
    await act(async () => {
      ema20Handle = harness.chart.addNativeIndicator("ema", {
        inputs: { length: 20, source: "Close" },
      });
      ema50Handle = harness.chart.addNativeIndicator("ema", {
        inputs: { length: 50, source: "Close" },
      });
      rsiHandle = harness.chart.addNativeIndicator("rsi", {
        inputs: { length: 14, source: "Close" },
      });
    });

    await waitFor(() => {
      const handles = harness.chart.indicators();
      expect(handles.filter((h) => h.nativeType === "ema")).toHaveLength(2);
      expect(handles.filter((h) => h.nativeType === "rsi")).toHaveLength(1);
      expect(harness.getMountedModels().size).toBeGreaterThanOrEqual(3);
    });

    // -----------------------------------------------------------------------
    // 2. Configure `indicator_condition` alerts:
    //    (a) EMA(20) cross_above EMA(50) via Legend Create Alert action
    //    (b) RSI(14) gt 70 via Alerts Dock form
    // -----------------------------------------------------------------------
    const legendAct = legendActions().find((a) => a.id === TALARIA_ACTION_IDS.legendCreateAlert);
    expect(legendAct).toBeDefined();
    expect(legendAct!.when?.({ id: ema20Handle.id, title: "EMA" })).toBe(true);

    await act(async () => {
      legendAct!.run(harness.getLatestCtx()!, { id: ema20Handle.id, title: "EMA" });
    });

    await waitFor(() => {
      expect(screen.getByTestId("vela-alerts-dock").getAttribute("data-open")).toBe("true");
      expect(screen.getByTestId("indicator-alert-prefill-badge")).toBeTruthy();
    });

    const alertsPanel = await screen.findByTestId("panel-alerts-audit");
    expect((within(alertsPanel).getByTestId("indicator-lhs-plugin") as HTMLSelectElement).value).toBe(
      "classic.ema",
    );
    expect(
      (within(alertsPanel).getByTestId("indicator-lhs-param-length") as HTMLInputElement).value,
    ).toBe("20");

    fireEvent.change(within(alertsPanel).getByTestId("indicator-op-select"), {
      target: { value: "cross_above" },
    });
    fireEvent.change(within(alertsPanel).getByTestId("indicator-rhs-kind"), {
      target: { value: "series" },
    });
    fireEvent.change(within(alertsPanel).getByTestId("indicator-rhs-plugin"), {
      target: { value: "classic.ema" },
    });
    fireEvent.change(within(alertsPanel).getByTestId("indicator-rhs-param-length"), {
      target: { value: "50" },
    });

    const alertNameInput = within(alertsPanel).getByLabelText("Alert name") as HTMLInputElement;
    fireEvent.change(alertNameInput, { target: { value: "E2E EMA 20 Cross 50" } });
    await act(async () => {
      fireEvent.submit(alertNameInput.closest("form")!);
    });

    expect(
      await within(alertsPanel).findByText("E2E EMA 20 Cross 50", {}, { timeout: 10_000 }),
    ).toBeTruthy();

    // Verify rule-owned parameter isolation: editing chart EMA(20) inputs to 12 must NOT alter the saved rule
    ema20Handle.setInputs({ length: 12 });
    const storedRulesAfterEdit = await daemon.core.listAlertRules(instrumentId);
    const emaRule = storedRulesAfterEdit.find((r) => r.name === "E2E EMA 20 Cross 50");
    expect(emaRule).toBeDefined();
    expect(emaRule!.timeframe).toBe("1m");
    expect(emaRule!.condition).toMatchObject({
      kind: "indicator_condition",
      lhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 20 } },
      op: "cross_above",
      rhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 50 } },
      evaluationMode: "on_bar_close",
    });
    // Restore chart EMA(20) back to length 20 before manual snapshot freeze
    ema20Handle.setInputs({ length: 20 });

    // Configure second indicator_condition alert: RSI(14) > 70
    const kindSelect = within(alertsPanel).getByLabelText("Alert condition kind") as HTMLSelectElement;
    fireEvent.change(kindSelect, { target: { value: "indicator_condition" } });
    fireEvent.change(within(alertsPanel).getByTestId("indicator-lhs-kind"), {
      target: { value: "series" },
    });
    fireEvent.change(within(alertsPanel).getByTestId("indicator-lhs-plugin"), {
      target: { value: "classic.rsi" },
    });
    fireEvent.change(within(alertsPanel).getByTestId("indicator-lhs-param-length"), {
      target: { value: "14" },
    });
    fireEvent.change(within(alertsPanel).getByTestId("indicator-op-select"), {
      target: { value: "gt" },
    });
    fireEvent.change(within(alertsPanel).getByTestId("indicator-rhs-kind"), {
      target: { value: "constant" },
    });
    fireEvent.change(within(alertsPanel).getByTestId("indicator-rhs-constant"), {
      target: { value: "70" },
    });
    fireEvent.change(alertNameInput, { target: { value: "E2E RSI 14 Overbought" } });
    await act(async () => {
      fireEvent.submit(alertNameInput.closest("form")!);
    });

    expect(
      await within(alertsPanel).findByText("E2E RSI 14 Overbought", {}, { timeout: 10_000 }),
    ).toBeTruthy();
    const rsiRulesCheck = await daemon.core.listAlertRules(instrumentId);
    const rsiRuleCheck = rsiRulesCheck.find((r) => r.name === "E2E RSI 14 Overbought");
    expect(rsiRuleCheck?.timeframe).toBe("1m");

    // -----------------------------------------------------------------------
    // 3. Ingest & close rally bars in Daemon -> AlertTriggerEvent + WakeupEvent + SHA-256 EvidenceSnapshot
    // -----------------------------------------------------------------------
    // Compute exact EMA(20), EMA(50), and RSI(14) over the full close sequence so we know
    // which rally bars trigger RSI(14) > 70 and EMA(20) cross_above EMA(50), keeping tick execution fast.
    const allCloses = initialView.bars.map((b) => Number(b.close));
    const rallyBars: Array<ReturnType<typeof makeClosed1mBar>> = [];
    const rallyStartTs = lastTs + 60_000;
    for (let i = 1; i <= 15; i += 1) {
      lastTs += 60_000;
      const nextClose = prevClose + 260;
      const bar = makeClosed1mBar(lastTs, prevClose, nextClose);
      rallyBars.push(bar);
      allCloses.push(nextClose);
      prevClose = nextClose;
    }

    const computeEma = (values: readonly number[], len: number): number[] => {
      const k = 2 / (len + 1);
      const out = new Array<number>(values.length).fill(Number.NaN);
      let sum = 0;
      for (let i = 0; i < values.length; i += 1) {
        sum += values[i]!;
        if (i === len - 1) {
          out[i] = sum / len;
        } else if (i >= len) {
          out[i] = values[i]! * k + out[i - 1]! * (1 - k);
        }
      }
      return out;
    };
    const computeRsi = (values: readonly number[], len: number): number[] => {
      const out = new Array<number>(values.length).fill(Number.NaN);
      let avgGain = 0;
      let avgLoss = 0;
      for (let i = 1; i < values.length; i += 1) {
        const diff = values[i]! - values[i - 1]!;
        const gain = diff > 0 ? diff : 0;
        const loss = diff < 0 ? -diff : 0;
        if (i <= len) {
          avgGain += gain;
          avgLoss += loss;
          if (i === len) {
            avgGain /= len;
            avgLoss /= len;
            out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
          }
        } else {
          avgGain = (avgGain * (len - 1) + gain) / len;
          avgLoss = (avgLoss * (len - 1) + loss) / len;
          out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
        }
      }
      return out;
    };

    const ema20Arr = computeEma(allCloses, 20);
    const ema50Arr = computeEma(allCloses, 50);
    const rsi14Arr = computeRsi(allCloses, 14);
    const baseLen = initialView.bars.length;
    let rsiTriggerRallyIdx = -1;
    let emaCrossRallyIdx = -1;
    for (let r = 0; r < rallyBars.length; r += 1) {
      const idx = baseLen + r;
      if (rsiTriggerRallyIdx === -1 && rsi14Arr[idx]! > 70) {
        rsiTriggerRallyIdx = r;
      }
      if (
        emaCrossRallyIdx === -1 &&
        ema20Arr[idx - 1]! <= ema50Arr[idx - 1]! &&
        ema20Arr[idx]! > ema50Arr[idx]!
      ) {
        emaCrossRallyIdx = r;
      }
    }
    expect(rsiTriggerRallyIdx).toBeGreaterThanOrEqual(0);
    expect(emaCrossRallyIdx).toBeGreaterThanOrEqual(0);

    const allTriggers: AlertTriggerEvent[] = [];
    for (let r = 0; r < rallyBars.length; r += 1) {
      const bar = rallyBars[r]!;
      await daemon.dataFoundation.ingestBar(bar);
      if (r === rsiTriggerRallyIdx || r === emaCrossRallyIdx) {
        const tick: MarketTickEvent = {
          instrumentId,
          timeframe,
          tsEvent: bar.tsEvent,
          tsAvailable: bar.tsAvailable,
          isBarClosed: true,
          bar,
        };
        const fired = await daemon.core.processMarketTick(tick);
        allTriggers.push(...fired);
      }
    }

    const emaTrigger = allTriggers.find((t) => t.alertId === emaRule!.alertId);
    const rsiRules = await daemon.core.listAlertRules(instrumentId);
    const rsiRule = rsiRules.find((r) => r.name === "E2E RSI 14 Overbought")!;
    const rsiTrigger = allTriggers.find((t) => t.alertId === rsiRule.alertId);

    expect(emaTrigger).toBeDefined();
    expect(rsiTrigger).toBeDefined();
    expect(emaTrigger!.snapshotId).toMatch(/^snap-/);
    expect(rsiTrigger!.snapshotId).toMatch(/^snap-/);

    // Wait for WS alert.triggered + wakeup.created events
    await waitFor(
      () => {
        expect(
          wsEvents.some(
            (ev) => ev.type === "alert.triggered" && ev.trigger.triggerId === emaTrigger!.triggerId,
          ),
        ).toBe(true);
        expect(
          wsEvents.some(
            (ev) =>
              ev.type === "wakeup.created" && ev.wakeup.snapshotId === emaTrigger!.snapshotId,
          ),
        ).toBe(true);
        expect(
          wsEvents.some(
            (ev) =>
              ev.type === "wakeup.created" && ev.wakeup.snapshotId === rsiTrigger!.snapshotId,
          ),
        ).toBe(true);
      },
      { timeout: 10_000 },
    );

    // Verify SHA-256 EvidenceSnapshot & multi-instance pluginContext on EMA trigger snapshot
    const emaSnap = await client.getSnapshot(emaTrigger!.snapshotId);
    expect(emaSnap).not.toBeNull();
    expect(emaSnap!.sha256).toMatch(/^[a-f0-9]{64}$/);
    // getEvidenceSnapshot verifies both Parquet and canonical payload SHA-256 integrity
    const verifiedEmaSnap = await daemon.dataFoundation.getEvidenceSnapshot(emaSnap!.snapshotId);
    expect(verifiedEmaSnap?.sha256).toBe(emaSnap!.sha256);
    expect(emaSnap!.pluginContext).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pluginId: "classic.ema",
          classic: true,
          enabled: true,
          params: expect.objectContaining({ length: 20 }),
        }),
        expect.objectContaining({
          pluginId: "classic.ema",
          classic: true,
          enabled: true,
          params: expect.objectContaining({ length: 50 }),
        }),
      ]),
    );

    // Also test manual EvidenceSnapshot freeze capturing all 3 attached chart instances (EMA 20, EMA 50, RSI 14)
    const freezeCtx = harness.getLatestCtx()!;
    const freezeAction = widgetActions("topbar", freezeCtx).find(
      (a) => a.id === TALARIA_ACTION_IDS.freezeSnapshot,
    );
    expect(freezeAction).toBeDefined();
    await act(async () => {
      freezeAction!.run(freezeCtx);
    });

    let manualSnap: EvidenceSnapshot | undefined;
    await waitFor(
      async () => {
        const snaps = await client.listSnapshots({ limit: 20, instrumentId });
        manualSnap = snaps.find((s) => s.reason === "MANUAL_VIEW");
        expect(manualSnap).toBeDefined();
      },
      { timeout: 10_000 },
    );
    expect(manualSnap!.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(manualSnap!.pluginContext).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pluginId: "classic.ema",
          classic: true,
          params: expect.objectContaining({ length: 20 }),
        }),
        expect.objectContaining({
          pluginId: "classic.ema",
          classic: true,
          params: expect.objectContaining({ length: 50 }),
        }),
        expect.objectContaining({
          pluginId: "classic.rsi",
          classic: true,
          params: expect.objectContaining({ length: 14 }),
        }),
      ]),
    );

    // -----------------------------------------------------------------------
    // 4. External Agent MCP reads snapshot & multi-instance classic indicator context
    // -----------------------------------------------------------------------
    const mcp = new McpHttpClient(
      daemon.descriptor.mcpUrl,
      daemon.descriptor.tokens.EXTERNAL_AGENT,
    );
    await mcp.initialize();

    const wakeupFeed = await mcp.callTool<{ wakeups: WakeupEvent[] }>("list_wakeup_events", {
      instrumentId,
      limit: 20,
    });
    const emaWakeup = wakeupFeed.wakeups.find((w) => w.snapshotId === emaTrigger!.snapshotId);
    const rsiWakeup = wakeupFeed.wakeups.find((w) => w.snapshotId === rsiTrigger!.snapshotId);
    expect(emaWakeup).toBeDefined();
    expect(emaWakeup!.source).toBe("SCRIPT");
    expect(rsiWakeup).toBeDefined();

    const mcpEmaSnap = await mcp.callTool<EvidenceSnapshot>("freeze_or_get_snapshot", {
      snapshotId: emaTrigger!.snapshotId,
    });
    expect(mcpEmaSnap.sha256).toBe(emaSnap!.sha256);
    expect(
      mcpEmaSnap.pluginContext?.filter((entry) => entry.pluginId === "classic.ema"),
    ).toHaveLength(2);

    const mcpManualSnap = await mcp.callTool<EvidenceSnapshot>("freeze_or_get_snapshot", {
      snapshotId: manualSnap!.snapshotId,
    });
    expect(
      mcpManualSnap.pluginContext?.filter((entry) => entry.pluginId === "classic.ema"),
    ).toHaveLength(2);
    expect(
      mcpManualSnap.pluginContext?.some((entry) => entry.pluginId === "classic.rsi"),
    ).toBe(true);

    const aggContext = await mcp.callTool<{
      snapshot: { snapshotId: string; sha256: string; parameterSource?: string } | null;
      plugins: {
        source: string;
        parameterSource?: string;
        instances?: Array<{
          pluginId: string;
          instanceId: string;
          classic?: boolean;
          params: Record<string, unknown>;
          series: Array<{ tsEvent: number; values: Record<string, string | null> }>;
        }>;
      };
    }>("get_aggregated_context", {
      wakeupId: emaWakeup!.wakeupId,
      analysisMode: "BACKTEST",
      limitBars: mcpEmaSnap.barCount,
    });
    expect(aggContext.snapshot?.snapshotId).toBe(emaTrigger!.snapshotId);
    expect(aggContext.plugins.source).toBe("SNAPSHOT_REPLAY");
    expect(aggContext.plugins.parameterSource).toBe("SNAPSHOT_CONTEXT");
    const mcpEma20 = aggContext.plugins.instances?.find(
      (i) => i.pluginId === "classic.ema" && i.params.length === 20,
    );
    const mcpEma50 = aggContext.plugins.instances?.find(
      (i) => i.pluginId === "classic.ema" && i.params.length === 50,
    );
    expect(mcpEma20).toBeDefined();
    expect(mcpEma50).toBeDefined();
    expect(mcpEma20!.series.length).toBeGreaterThanOrEqual(50);
    expect(mcpEma50!.series.length).toBeGreaterThanOrEqual(50);
    // At the crossover trigger bar, EMA(20) > EMA(50)
    const lastEma20Val = Number(mcpEma20!.series[mcpEma20!.series.length - 1]!.values.ema);
    const lastEma50Val = Number(mcpEma50!.series[mcpEma50!.series.length - 1]!.values.ema);
    expect(lastEma20Val).toBeGreaterThan(lastEma50Val);

    // -----------------------------------------------------------------------
    // 5. Enter & Exit Snapshot Chart Replay -> multi-instance series render + clean restore
    // -----------------------------------------------------------------------
    fireEvent.click(screen.getByTestId("vela-alerts-dock-sec-triggers"));
    const trigPanel = await screen.findByTestId("panel-alerts-audit");
    const emaSnapBtn = await within(trigPanel).findByRole(
      "button",
      { name: emaTrigger!.snapshotId },
      { timeout: 10_000 },
    );
    fireEvent.click(emaSnapBtn);

    const replayBanner = await screen.findByTestId(
      "vela-snapshot-replay-banner",
      {},
      { timeout: 10_000 },
    );
    expect(within(replayBanner).getByTestId("vela-snapshot-replay-id").textContent).toBe(
      emaTrigger!.snapshotId,
    );
    expect(within(replayBanner).getByTestId("vela-snapshot-replay-param-source").textContent).toContain(
      "Snapshot Plugin Context",
    );
    fireEvent.click(screen.getByTestId(`vela-topbar-action-${TALARIA_ACTION_IDS.replay}`));
    expect((screen.getByTestId("vela-replay-toggle") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(document, { key: "Escape" });

    // Verify multi-instance classic EMA(20) & EMA(50) replay handles mounted cleanly onto Vela
    await waitFor(
      () => {
        const models = Array.from(harness.getMountedModels().values());
        expect(models.some((m) => m.native?.type === SNAPSHOT_REPLAY_NATIVE_TYPE)).toBe(true);
        const replayEmaModels = models.filter(
          (m) =>
            m.native?.type?.startsWith(TALARIA_REPLAY_INSTANCE_PREFIX) &&
            m.series.some((s) => s.id.startsWith("core:classic.ema:")),
        );
        expect(replayEmaModels).toHaveLength(2);
        expect(
          replayEmaModels.every((m) => m.series.length > 0 && m.series[0]?.kind === "line"),
        ).toBe(true);
        expect(
          harness.getTimelineMarks().some((m) => m.id.includes(emaTrigger!.snapshotId)),
        ).toBe(true);
      },
      { timeout: 10_000 },
    );

    // Exit Snapshot Chart Replay -> verify clean restore and removal of all talaria.replay.* handles
    fireEvent.click(screen.getByTestId("vela-snapshot-replay-exit-btn"));
    await waitFor(
      () => {
        expect(screen.queryByTestId("vela-snapshot-replay-banner")).toBeNull();
        const models = Array.from(harness.getMountedModels().values());
        expect(models.some((m) => m.native?.type === SNAPSHOT_REPLAY_NATIVE_TYPE)).toBe(false);
        expect(
          models.some((m) => m.native?.type?.startsWith(TALARIA_REPLAY_INSTANCE_PREFIX)),
        ).toBe(false);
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

    // Also enter & exit replay on the manual 3-instance snapshot (EMA 20 + EMA 50 + RSI 14)
    fireEvent.click(screen.getByTestId("vela-alerts-dock-sec-snapshots"));
    const manualSnapBtn = await within(trigPanel).findByRole(
      "button",
      { name: manualSnap!.snapshotId },
      { timeout: 10_000 },
    );
    fireEvent.click(manualSnapBtn);

    await screen.findByTestId("vela-snapshot-replay-banner", {}, { timeout: 10_000 });
    await waitFor(
      () => {
        const models = Array.from(harness.getMountedModels().values());
        const replayEma = models.filter(
          (m) =>
            m.native?.type?.startsWith(TALARIA_REPLAY_INSTANCE_PREFIX) &&
            m.series.some((s) => s.id.startsWith("core:classic.ema:")),
        );
        const replayRsi = models.filter(
          (m) =>
            m.native?.type?.startsWith(TALARIA_REPLAY_INSTANCE_PREFIX) &&
            m.series.some((s) => s.id.startsWith("core:classic.rsi:")),
        );
        expect(replayEma).toHaveLength(2);
        expect(replayRsi).toHaveLength(1);
      },
      { timeout: 10_000 },
    );
    fireEvent.click(screen.getByTestId("vela-snapshot-replay-exit-btn"));
    await waitFor(() => {
      expect(screen.queryByTestId("vela-snapshot-replay-banner")).toBeNull();
      const models = Array.from(harness.getMountedModels().values());
      expect(
        models.some((m) => m.native?.type?.startsWith(TALARIA_REPLAY_INSTANCE_PREFIX)),
      ).toBe(false);
    });

    // -----------------------------------------------------------------------
    // 6. Submit Research Scan Job over same history -> verify matching hits with live alerts
    // -----------------------------------------------------------------------
    const researchPanel = await screen.findByTestId("panel-research");
    fireEvent.change(within(researchPanel).getByTestId("research-instrument-select"), {
      target: { value: instrumentId },
    });
    fireEvent.change(within(researchPanel).getByTestId("research-timeframe-select"), {
      target: { value: timeframe },
    });
    fireEvent.change(within(researchPanel).getByTestId("research-start-date"), {
      target: { value: new Date(downtrendStartTs).toISOString().slice(0, 10) },
    });
    fireEvent.change(within(researchPanel).getByTestId("research-end-date"), {
      target: { value: new Date(lastTs).toISOString().slice(0, 10) },
    });

    // Uncheck default selected plugins so the scan focuses cleanly on our two indicator_conditions
    const checkboxes = within(researchPanel)
      .getByTestId("research-plugin-list")
      .querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    for (const cb of checkboxes) {
      if (cb.checked) {
        fireEvent.click(cb);
      }
    }

    // Condition #1: EMA(20) cross_above EMA(50)
    fireEvent.click(within(researchPanel).getByTestId("research-add-condition-btn"));
    fireEvent.change(within(researchPanel).getByTestId("research-condition-0-lhs-plugin"), {
      target: { value: "classic.ema" },
    });
    fireEvent.change(within(researchPanel).getByTestId("research-condition-0-lhs-param-length"), {
      target: { value: "20" },
    });
    fireEvent.change(within(researchPanel).getByTestId("research-condition-0-op-select"), {
      target: { value: "cross_above" },
    });
    fireEvent.change(within(researchPanel).getByTestId("research-condition-0-rhs-kind"), {
      target: { value: "series" },
    });
    fireEvent.change(within(researchPanel).getByTestId("research-condition-0-rhs-plugin"), {
      target: { value: "classic.ema" },
    });
    fireEvent.change(within(researchPanel).getByTestId("research-condition-0-rhs-param-length"), {
      target: { value: "50" },
    });

    // Condition #2: RSI(14) gt 70
    fireEvent.click(within(researchPanel).getByTestId("research-add-condition-btn"));
    fireEvent.change(within(researchPanel).getByTestId("research-condition-1-lhs-plugin"), {
      target: { value: "classic.rsi" },
    });
    fireEvent.change(within(researchPanel).getByTestId("research-condition-1-lhs-param-length"), {
      target: { value: "14" },
    });
    fireEvent.change(within(researchPanel).getByTestId("research-condition-1-op-select"), {
      target: { value: "gt" },
    });
    fireEvent.change(within(researchPanel).getByTestId("research-condition-1-rhs-kind"), {
      target: { value: "constant" },
    });
    fireEvent.change(within(researchPanel).getByTestId("research-condition-1-rhs-constant"), {
      target: { value: "70" },
    });

    fireEvent.click(within(researchPanel).getByTestId("research-submit-btn"));

    const resultsSection = await within(researchPanel).findByTestId(
      "research-results",
      {},
      { timeout: 15_000 },
    );
    expect(within(resultsSection).getByTestId("research-summary-cards")).toBeTruthy();

    const jobs = await client.listResearchJobs(10);
    expect(jobs.length).toBeGreaterThanOrEqual(1);
    const completedJob = await client.getResearchJob(jobs[0]!.jobId);
    expect(completedJob.status).toBe("completed");
    const hits = completedJob.sets[0]?.report.hits ?? [];
    expect(hits.length).toBeGreaterThanOrEqual(2);

    // Research scan hits must match the exact live closed-bar AlertTriggerEvent timestamps
    const emaScanHits = hits.filter((h) => h.pluginId === "classic.ema");
    const rsiScanHits = hits.filter((h) => h.pluginId === "classic.rsi");
    expect(emaScanHits.map((h) => h.activationTs)).toContain(emaTrigger!.triggerBar!.tsEvent);
    expect(rsiScanHits.map((h) => h.activationTs)).toContain(rsiTrigger!.triggerBar!.tsEvent);

    // Ensure rallyStartTs was after downtrendStartTs
    expect(rallyStartTs).toBeGreaterThan(downtrendStartTs);
  }, 90_000);
});
