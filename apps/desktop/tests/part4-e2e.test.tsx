// @vitest-environment jsdom
/**
 * Part 4 end-to-end acceptance suite across real TalariaDaemon (Data Foundation,
 * Deterministic Core, PluginRegistry, PermissionGateway, GatewayServer), real
 * Streamable HTTP `/mcp`, real WebSocket `/ws/events`, real local HTTP Webhook
 * receiver, real React Workbench UI, and Electron Tray / Monitor / Background mode.
 *
 * Covers Ticket 08 (Part 4) + ADR-0009:
 *  1. Fixed loopback port + persisted 0600 EXTERNAL_AGENT credential, Origin gate,
 *     MCP connection, and UI token rotation;
 *  2. Chart bar selection -> WakeupEvent (LIVE vs BACKTEST cutoff enforcement) +
 *     built-in SCRIPT alert -> WakeupEvent WS + HTTP Webhook dispatch;
 *  3. Missing-history gap reporting + AI-initiated DownloadJob creation & UI cancel;
 *  4. Single-call multi-instrument screener + aggregated context + watchlist / pinned
 *     collector management;
 *  5. HUMAN / SCRIPT / AI 3-source isolation (AI direct overlays, briefings, alerts
 *     pause/resume/soft-deactivate, UI source toggles, and DENY audit on cross-source);
 *  6. User plugin 3-gate validation rejection (I/O, bare float/wall-clock, lookahead)
 *     + compliant plugin save & hot-reload live into DeterministicCore & 4-tab modal;
 *  7. Background tray close-to-hide & native notification lifecycle + click-to-navigate.
 *
 * Provenance: Ticket 08 (08-part4-e2e-acceptance-and-antigravity-verification), spec.md, ADR-0009.
 * Scale: large | Kind: spec
 */
import crypto from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import net from "node:net";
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
import {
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
  type AuditRecord,
  type ChartOverlay,
  type CoreEvent,
  type MarketBriefing,
  type MarketTickEvent,
  type WakeupEvent,
} from "@talaria/types";
import { TALARIA_ACTION_IDS } from "../src/chart/vela-workspace-chrome.js";
import { unregisterTalariaNativeIndicators } from "../src/chart/vela-core-projections.js";
import type { VelaWorkspaceCellLike } from "../src/chart/vela-cell-bridge.js";
import {
  DesktopRuntimeMonitor,
  type WebSocketLike,
} from "../src/electron/desktop-monitor.js";
import { attachBackgroundCloseBehavior } from "../src/electron/main.js";
import {
  TrayController,
  buildTalariaTrayIconPng,
  buildTrayMenuTemplate,
} from "../src/electron/tray-controller.js";
import { App } from "../src/renderer/App.js";
import type { VelaWorkspaceLike } from "../src/renderer/components/VelaWorkbenchHost.js";
import { HttpGatewayClient } from "../src/renderer/lib/gateway-client.js";
import type { DesktopNotificationTarget, TalariaBridge } from "../src/shared/bridge.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-part4-e2e-"));
  tempDirs.push(dir);
  return dir;
}

const WORKSPACE_PLUGINS_DIR = path.resolve(import.meta.dirname, "../../../plugins");

async function allocateFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

/**
 * Minimal RFC 6455 loopback WebSocket bridge over `node:http` for jsdom tests.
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
    private token: string,
  ) {}

  setToken(token: string): void {
    this.token = token;
  }

  async initialize(clientName = "antigravity-e2e"): Promise<void> {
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

  async request(method: string, params: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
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
        method,
        params,
      }),
    });
    expect(res.status).toBe(200);
    return parseMcpJsonRpc(res);
  }

  async callToolRaw(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<{ readonly isError: boolean; readonly payload: unknown }> {
    const rpc = await this.request("tools/call", { name, arguments: args });
    expect(rpc.error).toBeUndefined();
    const result = rpc.result as {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
    };
    return {
      isError: result.isError === true,
      payload: JSON.parse(result.content[0]!.text),
    };
  }

  async callTool<T = unknown>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const { isError, payload } = await this.callToolRaw(name, args);
    expect(isError).toBe(false);
    return payload as T;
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
  delete (window as { talariaBridge?: TalariaBridge }).talariaBridge;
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

function createPart4VelaHarness(initialBars: OHLCV[]) {
  let intentCb: ((intent: DrawingIntent) => void) | null = null;
  const clickListeners = new Set<
    Parameters<NonNullable<IChartRenderer["onClick"]>>[0]
  >();
  const mountedModels = new Map<string, IndicatorModel>();
  let timelineMarks: TimelineMark[] = [];
  let visibleRange = {
    from: initialBars[0]?.time ?? 1_700_000_000_000,
    to: initialBars[initialBars.length - 1]?.time ?? 1_700_036_000_000,
  };
  let renderedBars: OHLCV[] = [...initialBars];
  let syncedDrawings: SerializedDrawing[] = [];
  let latestCtx: WidgetContext | null = null;
  const addNativeIndicatorSpy = vi.fn();

  const port: IDrawingsRendererPort = {
    setToolbar: vi.fn(),
    showToolbar: vi.fn(),
    setActiveTool: vi.fn(),
    syncDrawings: vi.fn((drawings: SerializedDrawing[]) => {
      syncedDrawings = [...drawings];
    }),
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
    name: "part4-e2e-headless",
    features: [],
    applyFeature: vi.fn(),
    readFeature: vi.fn(() => undefined),
    mount: vi.fn(),
    setTheme: vi.fn(),
    resize: vi.fn(),
    destroy: vi.fn(),
    setBars: vi.fn((bars: OHLCV[]) => {
      renderedBars = [...bars];
    }),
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
    onClick: (cb) => {
      clickListeners.add(cb);
      return () => {
        clickListeners.delete(cb);
      };
    },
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
      timeframe: "1",
      volume: false,
      bars: initialBars.length,
    },
    { renderer, dataFeed },
  );

  (chart as unknown as { availableNativeIndicators?: () => Promise<unknown[]> }).availableNativeIndicators =
    async () => [
      { type: "volume", title: "Volume", description: "Volume histogram", defaultInputs: {} },
      { type: "ema", title: "Exponential Moving Average", description: "EMA", defaultInputs: {} },
      { type: "pivot-points", title: "Pivot Points", description: "Pivot levels", defaultInputs: {} },
      { type: "52-week-high-low", title: "52 Week High/Low", description: "52W levels", defaultInputs: {} },
      { type: "zigzag", title: "ZigZag", description: "ZigZag swings", defaultInputs: {} },
      { type: "williams-fractal", title: "Williams Fractal", description: "Fractals", defaultInputs: {} },
    ];

  const cell: VelaWorkspaceCellLike = {
    id: "c1",
    chart,
    get symbol() {
      return chart.market.symbol ?? "BINANCE:BTC-USDT-PERP";
    },
    get timeframe() {
      return chart.market.timeframe ?? "1";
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
      const panelsHost = document.createElement("div");
      const stripsHost = document.createElement("div");
      const bottombar = document.createElement("div");
      bottombar.className = "vela-widget-bottombar";
      const builtInRange = document.createElement("button");
      builtInRange.type = "button";
      builtInRange.className = "vela-bb-range";
      builtInRange.textContent = "1D";
      bottombar.appendChild(builtInRange);
      const topbar = document.createElement("div");
      topbar.className = "vela-widget-topbar";
      const leftHost = document.createElement("span");
      leftHost.className = "vela-widget-actions-left";
      const rightHost = document.createElement("span");
      rightHost.className = "vela-widget-actions";
      topbar.append(leftHost, rightHost);
      root.append(topbar, panelsHost, stripsHost, bottombar);
      container.appendChild(root);

      const ctx: WidgetContext = {
        chart: chart as unknown as WidgetContext["chart"],
        symbol: options.symbol ?? "BINANCE:BTC-USDT-PERP",
        timeframe: options.timeframe ?? "1",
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
          locale: options.locale ?? "zh-Hans",
          direction: "ltr",
          t: (m) => (typeof m === "string" ? m : m.defaultMessage),
          format: {} as WidgetContext["i18n"]["format"],
        } as WidgetContext["i18n"],
        toast: vi.fn(),
        addIndicator: vi.fn(),
        addNativeIndicator: addNativeIndicatorSpy,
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
    getRenderedBars: () => renderedBars,
    hasClickListener: () => clickListeners.size > 0,
    getSyncedDrawings: () => chart.drawings.all(),
    getTimelineMarks: () => timelineMarks,
    getVisibleRange: () => visibleRange,
    emitIntent: (intent: DrawingIntent) => intentCb?.(intent),
    emitBarClick: (time: number) => {
      for (const cb of clickListeners) {
        cb({ time, price: null, paneKind: "price" });
      }
    },
  };
}

describe("Part 4 Talaria End-to-End Acceptance (Fixed Port, Wakeups, Screener, 3-Source Isolation, Plugin Hot-Reload, Tray & Notifications)", () => {
  it("verifies the complete Part 4 closed loop across Daemon, MCP, WebSocket, Webhook, UI, and Tray/Notifications", async () => {
    Object.defineProperty(window, "innerWidth", {
      writable: true,
      configurable: true,
      value: 1440,
    });
    const clipboardWriteSpy = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: clipboardWriteSpy },
      configurable: true,
    });

    // -----------------------------------------------------------------------
    // 1. Fixed loopback port + persisted 0600 EXTERNAL_AGENT credential + Origin gate
    // -----------------------------------------------------------------------
    const dataDir = makeTempDir();
    const fixedPort = await allocateFreeLoopbackPort();
    const demoBundle = buildDefaultDemoFixtures();

    const daemon1 = await startTalariaDaemon({
      dataDir,
      pluginsDir: WORKSPACE_PLUGINS_DIR,
      demoFixtures: true,
      port: fixedPort,
      demoTickIntervalMs: 0,
    });
    const persistedCredPath = path.join(dataDir, "credentials", "external-agent.json");
    const firstToken = daemon1.descriptor.tokens.EXTERNAL_AGENT;
    expect(daemon1.descriptor.port).toBe(fixedPort);
    expect(daemon1.descriptor.baseUrl).toBe(`http://127.0.0.1:${fixedPort}`);
    expect(daemon1.descriptor.mcpUrl).toBe(`http://127.0.0.1:${fixedPort}/mcp`);
    expect(statSync(persistedCredPath).mode & 0o777).toBe(0o600);
    expect((JSON.parse(readFileSync(persistedCredPath, "utf8")) as { token: string }).token).toBe(
      firstToken,
    );
    await daemon1.stop();

    // Restart on the exact same fixed port + dataDir -> persisted EXTERNAL_AGENT token is preserved
    const daemon = await startTalariaDaemon({
      dataDir,
      pluginsDir: WORKSPACE_PLUGINS_DIR,
      demoFixtures: true,
      port: fixedPort,
      demoTickIntervalMs: 0,
    });
    cleanups.push(() => daemon.stop());
    expect(daemon.descriptor.port).toBe(fixedPort);
    expect(daemon.descriptor.tokens.EXTERNAL_AGENT).toBe(firstToken);

    // Tighten Origin check: untrusted browser Origin or "null" Origin is rejected with 403
    const evilOriginRes = await fetch(`${daemon.descriptor.baseUrl}/api/chart-state`, {
      method: "OPTIONS",
      headers: { origin: "https://evil.example" },
    });
    expect(evilOriginRes.status).toBe(403);
    const nullOriginRes = await fetch(`${daemon.descriptor.baseUrl}/api/bars?instrumentId=BINANCE:BTC-USDT-PERP&timeframe=1m`, {
      headers: {
        origin: "null",
        authorization: `Bearer ${daemon.descriptor.tokens.HUMAN}`,
      },
    });
    expect(nullOriginRes.status).toBe(403);

    // Start local HTTP Webhook receiver
    const receivedWebhooks: Array<{ headers: http.IncomingHttpHeaders; body: Record<string, unknown> }> = [];
    const webhookServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        receivedWebhooks.push({
          headers: req.headers,
          body: JSON.parse(raw) as Record<string, unknown>,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => webhookServer.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => webhookServer.close(() => resolve())));
    const webhookAddr = webhookServer.address() as { port: number };
    const webhookUrl = `http://127.0.0.1:${webhookAddr.port}/talaria-wakeup`;

    // Wire Electron TrayController, attachBackgroundCloseBehavior, & live DesktopRuntimeMonitor
    let keepDaemonOnClose = true;
    let quitting = false;
    let windowVisible = true;
    let windowFocused = true;
    let unreadAlertCount = 0;
    let lastTrayTemplate: ReturnType<typeof buildTrayMenuTemplate> = [];
    const shownNotifications: Array<{ title: string; body: string; onClick: () => void }> = [];
    let navListener: ((target: DesktopNotificationTarget) => void) | undefined;

    const trayController = new TrayController({
      platform: "darwin",
      createTemplateImage: () => ({ setTemplateImage: vi.fn() }),
      createTray: () => ({
        setContextMenu: vi.fn(),
        setToolTip: vi.fn(),
        setTitle: vi.fn(),
        on: vi.fn(),
        destroy: vi.fn(),
      }),
      buildMenu: (template) => {
        lastTrayTemplate = template;
        return template;
      },
      callbacks: {
        onOpenWorkbench: () => {
          windowVisible = true;
          windowFocused = true;
        },
        onToggleKeepDaemonOnClose: (next) => {
          keepDaemonOnClose = next;
          trayController.updateState({ keepDaemonOnClose: next });
        },
        onRestartDaemon: vi.fn(),
        onQuitTalaria: () => {
          quitting = true;
        },
      },
      initialState: {
        locale: "en",
        daemonStatus: "running",
        windowVisible: true,
        keepDaemonOnClose: true,
        externalAi: { status: "idle", activeClientCount: 0, latestActor: null },
        unreadAlertCount: 0,
        waitingWakeupCount: 0,
      },
    });
    trayController.init();
    cleanups.push(() => trayController.destroy());
    expect(buildTalariaTrayIconPng().subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );

    const monitor = new DesktopRuntimeMonitor({
      getConnection: () => ({
        baseUrl: daemon.descriptor.baseUrl,
        wsUrl: daemon.descriptor.wsUrl,
        humanToken: daemon.descriptor.tokens.HUMAN,
      }),
      getLocale: () => "en",
      getWindow: () => ({
        isDestroyed: () => false,
        isVisible: () => windowVisible,
        isFocused: () => windowFocused,
        isMinimized: () => false,
      }),
      showNotification: (payload) => {
        shownNotifications.push(payload);
      },
      onNotificationClick: (target) => {
        windowVisible = true;
        windowFocused = true;
        navListener?.(target);
      },
      onStateUpdate: (update) => {
        if (update.unreadAlertCount !== undefined) {
          unreadAlertCount = update.unreadAlertCount;
        }
        trayController.updateState({
          ...(update.externalAi !== undefined ? { externalAi: update.externalAi } : {}),
          ...(update.waitingWakeupCount !== undefined
            ? { waitingWakeupCount: update.waitingWakeupCount }
            : {}),
          ...(update.unreadAlertCount !== undefined
            ? { unreadAlertCount: update.unreadAlertCount }
            : {}),
        });
      },
      onDaemonHealthLost: vi.fn(),
      createWebSocket: (url) => new LoopbackJsdomWebSocket(url) as unknown as WebSocketLike,
      pollIntervalMs: 60_000,
    });
    monitor.start();
    cleanups.push(() => monitor.stop());

    // Attach Electron bridge for renderer
    (window as { talariaBridge?: TalariaBridge }).talariaBridge = {
      getConnectionConfig: async () => ({
        baseUrl: daemon.descriptor.baseUrl,
        wsUrl: daemon.descriptor.wsUrl,
        humanToken: daemon.descriptor.tokens.HUMAN,
        keepDaemonOnClose,
      }),
      getDaemonStatus: async () => ({ state: "running", restartAttempts: 0 }),
      recoverDaemon: async () => ({
        baseUrl: daemon.descriptor.baseUrl,
        wsUrl: daemon.descriptor.wsUrl,
        humanToken: daemon.descriptor.tokens.HUMAN,
        keepDaemonOnClose,
      }),
      getKeepDaemonOnClose: async () => keepDaemonOnClose,
      setKeepDaemonOnClose: async (next) => {
        keepDaemonOnClose = next;
        trayController.updateState({ keepDaemonOnClose: next });
      },
      setLocale: vi.fn(async () => {}),
      setUnreadAlertCount: vi.fn(async (count) => {
        unreadAlertCount = count;
        monitor.setUnreadAlertCount(count);
      }),
      onKeepDaemonOnCloseChanged: () => () => {},
      onDaemonStatusChanged: () => () => {},
      onNotificationNavigate: (cb) => {
        navListener = cb;
        return () => {
          navListener = undefined;
        };
      },
    };

    const client = new HttpGatewayClient({
      baseUrl: daemon.descriptor.baseUrl,
      wsUrl: daemon.descriptor.wsUrl,
      humanToken: daemon.descriptor.tokens.HUMAN,
      keepDaemonOnClose: true,
    });

    // Collect live CoreEvents on a real WS client too
    const wsEvents: CoreEvent[] = [];
    const unsubWs = client.subscribeEvents((ev) => wsEvents.push(ev));
    cleanups.push(unsubWs);

    // Build initial chart bars in 1m so bar clicks match demo bars
    const initialView = await client.queryBars(
      "BINANCE:BTC-USDT-PERP",
      "1m",
      daemon.demoCutoffTs,
      60,
      false,
    );
    expect(initialView.bars.length).toBeGreaterThanOrEqual(30);
    const harness = createPart4VelaHarness(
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
        initialKeepDaemonOnClose={true}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={harness.createWorkspace}
      />,
    );

    await waitFor(
      () => {
        expect(screen.getByTestId("vela-workbench-host")).toBeTruthy();
        expect(screen.getByTestId("wakeup-composer-trigger")).toBeTruthy();
        expect(screen.queryByTestId("wakeup-collab-bar")).toBeNull();
        expect(screen.getByTestId("header-external-ai-btn")).toBeTruthy();
        expect(screen.queryByTestId("external-ai-connect-trigger")).toBeNull();
      },
      { timeout: 10_000 },
    );

    await act(async () => {
      harness.cell.setTimeframe?.("1");
      await harness.chart.ready();
    });

    // Connect MCP client (Antigravity-style) using fixed loopback port + persisted credential
    const mcp = new McpHttpClient(daemon.descriptor.mcpUrl, firstToken);
    await mcp.initialize("Antigravity");

    const toolsListRpc = await mcp.request("tools/list");
    const tools = (toolsListRpc.result?.tools ?? []) as Array<{ name: string }>;
    expect(tools).toHaveLength(56);
    expect(tools.some((t) => t.name === "create_agent_replay_session")).toBe(true);
    expect(tools.some((t) => t.name === "record_analysis_conclusion")).toBe(true);
    expect(tools.some((t) => t.name === "list_analysis_conclusions")).toBe(true);
    expect(tools.some((t) => t.name === "list_briefings")).toBe(true);
    expect(tools.some((t) => t.name === "get_system_health")).toBe(true);

    const resourcesRpc = await mcp.request("resources/list");
    const resources = (resourcesRpc.result?.resources ?? []) as Array<{ uri: string }>;
    expect(resources.map((r) => r.uri)).toEqual(
      expect.arrayContaining([
        "talaria://focus/active",
        "talaria://wakeups/recent",
        "talaria://conclusions/recent",
        "talaria://instruments",
        "talaria://plugins",
      ]),
    );

    const promptsRpc = await mcp.request("prompts/list");
    const prompts = (promptsRpc.result?.prompts ?? []) as Array<{ name: string }>;
    expect(prompts.map((p) => p.name)).toEqual(
      expect.arrayContaining(["analyze_wakeup_context", "review_alert_trigger"]),
    );

    // Open External AI Connect modal in UI -> verify Antigravity snippet & rotate credential
    fireEvent.click(screen.getByTestId("header-external-ai-btn"));
    const connectDialog = await screen.findByTestId("external-ai-connect-dialog");
    await waitFor(() => {
      expect(within(connectDialog).getByTestId("external-ai-mcp-url").textContent).toBe(
        `http://127.0.0.1:${fixedPort}/mcp`,
      );
      expect(within(connectDialog).getByTestId("external-ai-live-status").getAttribute("data-status")).toBe(
        "online",
      );
    });
    expect(within(connectDialog).getByTestId("external-ai-snippet-json").textContent).toContain(
      firstToken,
    );

    fireEvent.click(within(connectDialog).getByTestId("external-ai-rotate-token-btn"));
    await waitFor(() => {
      expect(within(connectDialog).getByTestId("external-ai-rotate-notice")).toBeTruthy();
    });
    const rotatedToken = (
      JSON.parse(within(connectDialog).getByTestId("external-ai-snippet-json").textContent ?? "{}") as {
        mcpServers: { talaria: { headers: { Authorization: string } } };
      }
    ).mcpServers.talaria.headers.Authorization.replace("Bearer ", "");
    expect(rotatedToken).not.toBe(firstToken);
    expect(
      (JSON.parse(readFileSync(persistedCredPath, "utf8")) as { token: string }).token,
    ).toBe(rotatedToken);

    // Old token is rejected after rotation; new token succeeds
    const staleRes = await fetch(daemon.descriptor.mcpUrl, {
      method: "POST",
      headers: {
        authorization: `Bearer ${firstToken}`,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 999, method: "tools/list", params: {} }),
    });
    expect(staleRes.status).toBe(401);

    mcp.setToken(rotatedToken);
    await mcp.initialize("Antigravity-Rotated");
    fireEvent.click(within(connectDialog).getByTestId("external-ai-close-btn"));

    // -----------------------------------------------------------------------
    // 2. Chart selection -> WakeupEvent (BACKTEST vs LIVE cutoff) + SCRIPT alert -> WS + Webhook
    // -----------------------------------------------------------------------
    // Configure Webhook via UI inside Collaboration side panel (opened from composer link)
    fireEvent.click(screen.getByTestId("wakeup-composer-trigger"));
    fireEvent.click(screen.getByTestId("wakeup-webhook-btn"));
    expect(screen.getByTestId("collab-tab-webhook").getAttribute("aria-selected")).toBe("true");
    const webhookToggle = screen.getByTestId("webhook-enabled-toggle") as HTMLInputElement;
    if (!webhookToggle.checked) {
      fireEvent.click(webhookToggle);
    }
    fireEvent.change(screen.getByTestId("webhook-url-input"), { target: { value: webhookUrl } });
    await act(async () => {
      fireEvent.click(screen.getByTestId("webhook-save-btn"));
    });
    await waitFor(
      () => {
        expect(screen.getByTestId("webhook-saved-notice")).toBeTruthy();
        expect(screen.getByTestId("webhook-config-badge").textContent).toBe("ON");
      },
      { timeout: 10_000 },
    );
    fireEvent.click(screen.getByTestId("wakeup-composer-trigger"));
    expect(screen.getByTestId("wakeup-webhook-status").textContent).toBe("ON");

    // Ingest a "future" bar AFTER anchor cutoff to prove BACKTEST blocks lookahead while LIVE sees it
    const anchorBar = initialView.bars[initialView.bars.length - 10]!;
    const backtestCutoffTs = anchorBar.tsAvailable;
    const futureBarTs = demoBundle.lastBtcBarTs + 60_000;
    const futureBar = BarRecordSchema.parse({
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: futureBarTs,
      tsAvailable: futureBarTs + 60_000,
      open: assertDecimalStr("50400.0"),
      high: assertDecimalStr("51250.0"),
      low: assertDecimalStr("50350.0"),
      close: assertDecimalStr("51180.0"),
      volume: assertDecimalStr("42.0"),
      quoteVolume: assertDecimalStr("2149560"),
      takerBuyVolume: assertDecimalStr("25.0"),
      takerBuyQuoteVolume: assertDecimalStr("1279500"),
      isClosed: true,
    });
    await daemon.dataFoundation.ingestBar(futureBar);

    // Wait until Vela click listener and 1m bars are bound, then click anchor bar, select BACKTEST mode, enter note, and click Wake AI
    await waitFor(
      () => {
        expect(harness.hasClickListener()).toBe(true);
        expect(harness.getRenderedBars().some((b) => b.time === anchorBar.tsEvent)).toBe(true);
      },
      { timeout: 10_000 },
    );
    fireEvent.click(screen.getByTestId("wakeup-pick-start-btn"));
    act(() => {
      harness.emitBarClick(anchorBar.tsEvent);
    });
    await waitFor(() => {
      expect(screen.getByTestId("wakeup-pick-banner")).toBeTruthy();
      expect(screen.getByTestId("wakeup-selection-pill").textContent).toContain("Single Bar");
    });
    fireEvent.click(screen.getByTestId("wakeup-pick-done-btn"));
    expect(screen.getByTestId("wakeup-composer-popover")).toBeTruthy();
    fireEvent.click(screen.getByTestId("wakeup-mode-backtest"));
    fireEvent.change(screen.getByTestId("wakeup-note-input"), {
      target: { value: "Audit pullback strictly without lookahead" },
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("wakeup-trigger-btn"));
    });
    await waitFor(
      () => {
        expect(clipboardWriteSpy).toHaveBeenCalled();
      },
      { timeout: 20_000 },
    );

    // Verify WakeupEvent delivered via WS and HTTP Webhook
    await waitFor(
      () => {
        expect(
          wsEvents.some((e) => e.type === "wakeup.created" && e.wakeup.source === "HUMAN"),
        ).toBe(true);
        expect(receivedWebhooks.length).toBeGreaterThanOrEqual(1);
      },
      { timeout: 10_000 },
    );

    // MCP reads active wakeup focus without pasting
    const activeFocus = await mcp.callTool<{
      status: string;
      activeWakeup: WakeupEvent;
    }>("get_active_wakeup_focus", { markRead: true });
    expect(activeFocus.activeWakeup.source).toBe("HUMAN");
    expect(activeFocus.activeWakeup.analysisMode).toBe("BACKTEST");
    const humanWakeupId = activeFocus.activeWakeup.wakeupId;

    // BACKTEST cutoff enforcement: get_aggregated_context excludes futureBar; LIVE override forbidden
    const btCtx = await mcp.callTool<{
      analysisMode: string;
      cutoffTs: number;
      bars: Array<{ tsEvent: number; tsAvailable: number }>;
    }>("get_aggregated_context", { wakeupId: humanWakeupId });
    expect(btCtx.analysisMode).toBe("BACKTEST");
    expect(btCtx.bars.every((b) => b.tsAvailable <= btCtx.cutoffTs)).toBe(true);
    expect(btCtx.bars.some((b) => b.tsEvent === futureBarTs)).toBe(false);

    const lookaheadAttempt = await mcp.callToolRaw("get_aggregated_context", {
      wakeupId: humanWakeupId,
      analysisMode: "LIVE",
    });
    expect(lookaheadAttempt.isError).toBe(true);
    expect((lookaheadAttempt.payload as { code: string }).code).toBe("LOOKAHEAD_FORBIDDEN");

    // LIVE mode query_market_data sees the future bar
    const liveData = await mcp.callTool<{ bars: Array<{ tsEvent: number }> }>(
      "query_market_data",
      {
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        analysisMode: "LIVE",
      },
    );
    expect(liveData.bars.some((b) => b.tsEvent === futureBarTs)).toBe(true);

    // Built-in SCRIPT alert rule -> processMarketTick -> SCRIPT WakeupEvent via WS + Webhook
    await daemon.core.upsertAlertRule({
      alertId: "alert-script-e2e",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      name: "Script Breakout >= 51200",
      source: "SCRIPT",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("51200.0") },
      status: "active",
      enabled: true,
      cooldownMs: 0,
      createdTs: futureBarTs,
      updatedTs: futureBarTs,
    });
    const scriptBarTs = futureBarTs + 60_000;
    const scriptTick: MarketTickEvent = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      tsEvent: scriptBarTs,
      tsAvailable: scriptBarTs + 60_000,
      isBarClosed: true,
      bar: BarRecordSchema.parse({
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        tsEvent: scriptBarTs,
        tsAvailable: scriptBarTs + 60_000,
        open: assertDecimalStr("51180.0"),
        high: assertDecimalStr("51300.0"),
        low: assertDecimalStr("51150.0"),
        close: assertDecimalStr("51260.0"),
        volume: assertDecimalStr("35.0"),
        quoteVolume: assertDecimalStr("1794100"),
        takerBuyVolume: assertDecimalStr("22.0"),
        takerBuyQuoteVolume: assertDecimalStr("1127720"),
        isClosed: true,
      }),
    };
    await daemon.dataFoundation.ingestBar(scriptTick.bar);
    const scriptTriggers = await daemon.core.processMarketTick(scriptTick);
    expect(scriptTriggers.some((t) => t.alertId === "alert-script-e2e")).toBe(true);

    await waitFor(
      () => {
        expect(
          wsEvents.some((e) => e.type === "wakeup.created" && e.wakeup.source === "SCRIPT"),
        ).toBe(true);
        expect(
          receivedWebhooks.some(
            (w) =>
              (w.body as { wakeup?: { source?: string; alertId?: string } }).wakeup?.source ===
                "SCRIPT" &&
              (w.body as { wakeup?: { alertId?: string } }).wakeup?.alertId === "alert-script-e2e",
          ),
        ).toBe(true);
      },
      { timeout: 10_000 },
    );

    const listedWakeups = await mcp.callTool<{ wakeups: WakeupEvent[] }>("list_wakeup_events", {
      source: "SCRIPT",
      limit: 10,
    });
    const scriptWakeup = listedWakeups.wakeups.find((w) => w.alertId === "alert-script-e2e");
    expect(scriptWakeup).toBeDefined();
    await mcp.callTool("update_wakeup_status", {
      wakeupId: scriptWakeup!.wakeupId,
      status: "COMPLETED",
      resultSummary: "Reviewed script breakout",
    });

    // -----------------------------------------------------------------------
    // 3. Missing-history gap reporting + AI-initiated DownloadJob creation & UI cancel
    // -----------------------------------------------------------------------
    const gapReport = await mcp.callTool<{
      bars: unknown[];
      coverage: {
        status: string;
        missingRanges: Array<{ startTs: number; endTs: number }>;
        suggestedDownload?: { instrumentId: string };
      };
    }>("query_market_data", {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      analysisMode: "BACKTEST",
      cutoffTs: backtestCutoffTs,
      startTs: initialView.bars[0]!.tsEvent - 3_600_000,
      endTs: backtestCutoffTs,
    });
    expect(gapReport.coverage.status).toBe("PARTIAL");
    expect(gapReport.coverage.missingRanges.length).toBeGreaterThan(0);
    expect(gapReport.coverage.suggestedDownload?.instrumentId).toBe("BINANCE:BTC-USDT-PERP");

    // Gate feed fetch briefly so the AI-initiated DownloadJob stays RUNNING while UI cancels it
    let releaseDownloadGate!: () => void;
    const downloadGate = new Promise<void>((resolve) => {
      releaseDownloadGate = resolve;
    });
    const internalFeed = (
      daemon.dataFoundation as unknown as {
        feed: {
          fetchHistoricalBars: (
            inst: unknown,
            tf: unknown,
            opts?: unknown,
          ) => Promise<unknown>;
        };
      }
    ).feed;
    const origFetchBars = internalFeed.fetchHistoricalBars.bind(internalFeed);
    internalFeed.fetchHistoricalBars = async (inst, tf, opts) => {
      if ((inst as { instrumentId?: string }).instrumentId === "OKX:ETH-USDT-PERP") {
        await downloadGate;
      }
      return origFetchBars(inst, tf, opts);
    };
    cleanups.push(() => releaseDownloadGate());

    const aiDownload = await mcp.callTool<{ jobId: string; source: string; state: string }>(
      "enqueue_download_job",
      {
        instrumentId: "OKX:ETH-USDT-PERP",
        timeframes: ["15m"],
        rangePreset: "7d",
        includeDerivatives: false,
      },
    );
    expect(aiDownload.source).toBe("AI");

    // Open DataDownloadsModal via Vela topbar action, confirm AI source badge is rendered, and cancel the job
    const downloadsAction = widgetActions("topbar", harness.getLatestCtx()!).find(
      (a) => a.id === TALARIA_ACTION_IDS.downloads,
    );
    expect(downloadsAction).toBeDefined();
    await act(async () => {
      downloadsAction!.run(harness.getLatestCtx()!);
    });
    const downloadsDialog = await screen.findByTestId("data-downloads-dialog");
    await waitFor(() => {
      expect(within(downloadsDialog).getByTestId(`download-job-${aiDownload.jobId}`)).toBeTruthy();
      expect(within(downloadsDialog).getByTestId(`download-source-badge-${aiDownload.jobId}`)).toBeTruthy();
      expect(within(downloadsDialog).getByTestId(`cancel-job-${aiDownload.jobId}`)).toBeTruthy();
    });
    fireEvent.click(within(downloadsDialog).getByTestId(`cancel-job-${aiDownload.jobId}`));
    await waitFor(() => {
      expect(
        within(downloadsDialog).getByTestId(`download-job-${aiDownload.jobId}`).textContent,
      ).toMatch(/Cancelled|已取消/i);
    });
    releaseDownloadGate();
    await daemon.dataFoundation.waitForDownloadsIdle();
    fireEvent.click(within(downloadsDialog).getByRole("button", { name: "Close" }));

    // -----------------------------------------------------------------------
    // 4. Single-call multi-instrument screener + watchlist + pinned collector management
    // -----------------------------------------------------------------------
    await daemon.core.setPluginConfig({
      pluginId: "structure.fvg",
      enabled: true,
      params: {},
      updatedTs: Date.now(),
    });

    const screener = await mcp.callTool<{
      evaluatedCount: number;
      matchedCount: number;
      matches: Array<{ instrumentId: string; matchedSignals: Array<{ signalName: string }> }>;
      coverageGaps: Array<{ instrumentId: string; status: string }>;
    }>("screen_instruments", {
      instrumentIds: ["BINANCE:BTC-USDT-PERP", "OKX:BTC-USDT-PERP", "BINANCE:SOL-USDT-PERP"],
      timeframe: "1m",
      analysisMode: "LIVE",
      structureKinds: ["zone"],
    });
    expect(screener.evaluatedCount).toBe(3);
    expect(screener.matchedCount).toBeGreaterThanOrEqual(1);
    expect(
      screener.coverageGaps.some(
        (g) => g.instrumentId === "BINANCE:SOL-USDT-PERP" && g.status === "MISSING",
      ),
    ).toBe(true);

    const createdWatchlist = await mcp.callTool<{
      watchlistId: string;
      source: string;
      instrumentIds: string[];
    }>("update_watchlist", {
      watchlistId: "wl-e2e-ai",
      name: "AI Breakout Watchlist",
      instrumentIds: ["BINANCE:BTC-USDT-PERP"],
    });
    expect(createdWatchlist.source).toBe("AI");
    const patchedWatchlist = await mcp.callTool<{ instrumentIds: string[] }>("update_watchlist", {
      watchlistId: "wl-e2e-ai",
      addInstrumentIds: ["OKX:BTC-USDT-PERP"],
    });
    expect(patchedWatchlist.instrumentIds).toEqual(["BINANCE:BTC-USDT-PERP", "OKX:BTC-USDT-PERP"]);

    const pinnedAfterAdd = await mcp.callTool<{ instrumentIds: string[] }>(
      "manage_pinned_collectors",
      { action: "add", instrumentIds: ["OKX:BTC-USDT-PERP"] },
    );
    expect(pinnedAfterAdd.instrumentIds).toContain("OKX:BTC-USDT-PERP");
    const pinnedAfterRemove = await mcp.callTool<{ instrumentIds: string[] }>(
      "manage_pinned_collectors",
      { action: "remove", instrumentIds: ["OKX:BTC-USDT-PERP"] },
    );
    expect(pinnedAfterRemove.instrumentIds).not.toContain("OKX:BTC-USDT-PERP");

    // -----------------------------------------------------------------------
    // 5. HUMAN / SCRIPT / AI 3-source isolation & direct AI writes
    // -----------------------------------------------------------------------
    // Seed a HUMAN overlay and HUMAN alert
    const humanSeedOverlay = await client.upsertOverlay({
      overlayId: "ov-e2e-human-seed",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      kind: "key_level",
      source: "HUMAN",
      title: "Human Protected Level",
      geometry: {
        kind: "key_level",
        price: assertDecimalStr("50020.0"),
        startTs: initialView.bars[0]!.tsEvent,
      },
      lineage: [],
      createdTs: futureBarTs,
      updatedTs: futureBarTs,
      active: true,
    });
    const humanSeedAlert = await client.upsertAlertRule({
      alertId: "alert-human-e2e",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      name: "Human Protected Alert",
      source: "HUMAN",
      condition: { kind: "price_cross_below", threshold: assertDecimalStr("49000.0") },
      enabled: true,
      status: "active",
      cooldownMs: 0,
      createdTs: futureBarTs,
      updatedTs: futureBarTs,
    });

    // AI directly draws an overlay, posts a briefing, and creates/pauses/resumes/soft-deactivates an AI alert
    const aiSnapshot = await mcp.callTool<{ snapshotId: string }>("freeze_or_get_snapshot", {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      cutoffTs: scriptBarTs + 60_000,
      limitBars: 30,
      reason: "AGENT_PROPOSAL",
    });

    const aiOverlay = await mcp.callTool<ChartOverlay>("upsert_chart_overlay", {
      overlayId: "ov-e2e-ai-direct",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      snapshotId: aiSnapshot.snapshotId,
      title: "AI Direct Resistance 51400",
      geometry: {
        kind: "key_level",
        price: "51400.0",
        startTs: initialView.bars[0]!.tsEvent,
      },
    });
    expect(aiOverlay.source).toBe("AI");
    expect(aiOverlay.active).toBe(true);

    const aiBriefing = await mcp.callTool<MarketBriefing>("publish_briefing", {
      briefingId: "brief-e2e-ai-direct",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      snapshotId: aiSnapshot.snapshotId,
      title: "AI Direct Structure Briefing",
      summary: "Bullish breakout verified with strict PIT context.",
      keyFindings: ["Breakout above 51200", "Volume expansion"],
    });
    expect(aiBriefing.source).toBe("AI");

    const aiAlert = await mcp.callTool<AlertRule>("upsert_alert", {
      alertId: "alert-ai-e2e",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      name: "AI Direct Follow-up >= 51500",
      condition: { kind: "price_cross_above", threshold: "51500.0" },
      snapshotId: aiSnapshot.snapshotId,
    });
    expect(aiAlert.source).toBe("AI");
    expect(aiAlert.status).toBe("active");

    const pausedAiAlert = await mcp.callTool<AlertRule>("control_alert", {
      alertId: aiAlert.alertId,
      action: "pause",
    });
    expect(pausedAiAlert.status).toBe("paused");
    const resumedAiAlert = await mcp.callTool<AlertRule>("control_alert", {
      alertId: aiAlert.alertId,
      action: "resume",
    });
    expect(resumedAiAlert.status).toBe("active");

    // Verify UI shows source filter toggles & AI alert/overlay
    await waitFor(
      () => {
        expect(screen.getByTestId(`vela-topbar-action-${TALARIA_ACTION_IDS.layers}`)).toBeTruthy();
        expect(
          harness.getSyncedDrawings().some((d) => d.anchors[0]?.price === 51400),
        ).toBe(true);
      },
      { timeout: 10_000 },
    );
    fireEvent.click(screen.getByTestId(`vela-topbar-action-${TALARIA_ACTION_IDS.layers}`));
    expect(screen.getByTestId("source-toggle-HUMAN")).toBeTruthy();
    expect(screen.getByTestId("source-toggle-SCRIPT")).toBeTruthy();
    expect(screen.getByTestId("source-toggle-AI")).toBeTruthy();

    // Toggling AI source filter hides AI drawings while preserving HUMAN drawings
    fireEvent.click(screen.getByTestId("source-toggle-AI"));
    await waitFor(
      () => {
        expect(
          harness.getSyncedDrawings().some((d) => d.anchors[0]?.price === 51400),
        ).toBe(false);
        expect(
          harness.getSyncedDrawings().some((d) => d.anchors[0]?.price === 50020),
        ).toBe(true);
      },
      { timeout: 10_000 },
    );
    fireEvent.click(screen.getByTestId("source-toggle-AI"));

    // Soft-deactivate AI alert via MCP and verify historical retention
    const deactivatedAiAlert = await mcp.callTool<AlertRule>("control_alert", {
      alertId: aiAlert.alertId,
      action: "deactivate",
    });
    expect(deactivatedAiAlert.status).toBe("deactivated");
    const allAlertsInclDeactivated = await mcp.callTool<AlertRule[]>("list_alerts", {
      includeDeactivated: true,
    });
    expect(
      allAlertsInclDeactivated.some(
        (a) => a.alertId === aiAlert.alertId && a.status === "deactivated",
      ),
    ).toBe(true);

    // Cross-source isolation: AI cannot mutate HUMAN overlay, HUMAN alert, or SCRIPT alert -> DENY audit
    const denyHumanOv = await mcp.callToolRaw("deactivate_chart_overlay", {
      overlayId: humanSeedOverlay.overlayId,
    });
    expect(denyHumanOv.isError).toBe(true);
    expect((denyHumanOv.payload as { code: string }).code).toBe("CROSS_SOURCE_MUTATION_DENIED");

    const denyHumanAlert = await mcp.callToolRaw("control_alert", {
      alertId: humanSeedAlert.alertId,
      action: "pause",
    });
    expect(denyHumanAlert.isError).toBe(true);
    expect((denyHumanAlert.payload as { code: string }).code).toBe("FORBIDDEN");

    const denyScriptAlert = await mcp.callToolRaw("control_alert", {
      alertId: "alert-script-e2e",
      action: "deactivate",
    });
    expect(denyScriptAlert.isError).toBe(true);
    expect((denyScriptAlert.payload as { code: string }).code).toBe("FORBIDDEN");

    const audits = await client.listAuditRecords(100);
    const denyAudits = audits.filter(
      (r: AuditRecord) => r.principal === "EXTERNAL_AGENT" && r.decision === "DENY",
    );
    expect(denyAudits.map((r) => r.resource)).toEqual(
      expect.arrayContaining([
        `overlay:${humanSeedOverlay.overlayId}`,
        `alert:${humanSeedAlert.alertId}`,
        "alert:alert-script-e2e",
      ]),
    );

    // -----------------------------------------------------------------------
    // 6. User plugin validation failure + compliant hot-reload into Core & 4-tab modal
    // -----------------------------------------------------------------------
    const badIoPlugin = `import { readFileSync } from "node:fs";
export const plugin = {
  manifest: { id: "indicator.bad-io", version: "0.1.0", kind: "indicator", displayName: "Bad IO", paramsSchema: {} },
  compute() { readFileSync("/etc/passwd", "utf8"); return {}; }
};`;
    const ioValidation = await mcp.callTool<{
      valid: boolean;
      diagnostics: Array<{ code: string; line?: number }>;
    }>("validate_user_plugin", { code: badIoPlugin });
    expect(ioValidation.valid).toBe(false);
    expect(ioValidation.diagnostics.some((d) => d.code === "FORBIDDEN_IMPORT")).toBe(true);

    const badFloatClockPlugin = `export const plugin = {
  manifest: { id: "indicator.bad-float", version: "0.1.0", kind: "indicator", displayName: "Bad Float", paramsSchema: {} },
  compute(ctx: { bars: Array<{ close: string }> }) {
    const t = Date.now();
    const x = 1.25 + t;
    return { series: { line: [{ ts: 0, value: String(x) }] } };
  }
};`;
    const floatValidation = await mcp.callTool<{
      valid: boolean;
      diagnostics: Array<{ code: string; line?: number }>;
    }>("validate_user_plugin", { code: badFloatClockPlugin });
    expect(floatValidation.valid).toBe(false);
    expect(
      floatValidation.diagnostics.some(
        (d) => d.code === "FORBIDDEN_WALL_CLOCK" && typeof d.line === "number",
      ),
    ).toBe(true);
    expect(
      floatValidation.diagnostics.some((d) => d.code === "BARE_FLOAT_ARITHMETIC"),
    ).toBe(true);

    const lookaheadPlugin = `import { addDec, divDec, assertDecimalStr } from "@talaria/types";
export const plugin = {
  manifest: { id: "indicator.bad-lookahead", version: "0.1.0", kind: "indicator", displayName: "Bad Lookahead", paramsSchema: {} },
  compute(ctx: { bars: Array<{ tsEvent: number; close: string }> }) {
    const last = ctx.bars[ctx.bars.length - 1];
    const pts = ctx.bars.map((b) => ({
      tsEvent: b.tsEvent,
      value: last ? divDec(addDec(b.close, last.close), assertDecimalStr("2")) : b.close
    }));
    return { series: { leaky: pts } };
  }
};`;
    const lookaheadValidation = await mcp.callTool<{
      valid: boolean;
      diagnostics: Array<{ code: string }>;
    }>("validate_user_plugin", { code: lookaheadPlugin });
    expect(lookaheadValidation.valid).toBe(false);
    expect(
      lookaheadValidation.diagnostics.some((d) => d.code === "LOOKAHEAD_SERIES_REPAINT"),
    ).toBe(true);

    const compliantPluginCode = `import { addDec, assertDecimalStr, divDec } from "@talaria/types";
export const plugin = {
  manifest: {
    id: "indicator.e2e-hl-mid",
    version: "0.1.0",
    kind: "indicator",
    displayName: "E2E Midpoint Band",
    description: "Causal bar midpoint indicator",
    paramsSchema: {}
  },
  compute(ctx: { bars: Array<{ tsEvent: number; high: string; low: string }> }) {
    const two = assertDecimalStr("2");
    const mid = ctx.bars.map((b) => ({
      tsEvent: b.tsEvent,
      value: divDec(addDec(b.high, b.low), two)
    }));
    return { series: { mid } };
  }
};`;
    const validRes = await mcp.callTool<{ valid: boolean }>("validate_user_plugin", {
      code: compliantPluginCode,
    });
    expect(validRes.valid).toBe(true);

    const saveRes = await mcp.callTool<{
      saved: boolean;
      pluginId: string;
      origin: string;
      reload: { loadedCount: number } | null;
    }>("save_user_plugin", {
      code: compliantPluginCode,
      enabled: true,
      hotReload: true,
    });
    expect(saveRes.saved).toBe(true);
    expect(saveRes.pluginId).toBe("indicator.e2e-hl-mid");
    expect(saveRes.origin).toBe("AI");
    expect(saveRes.reload).not.toBeNull();

    // Open 4-tab Indicators modal in UI and verify Market Data / Technical Indicators / Market Structure / Trading Signals
    const indicatorsOverride = topbarActionOverride("indicators");
    expect(indicatorsOverride).toBeDefined();
    await act(async () => {
      indicatorsOverride!.run(harness.getLatestCtx()!);
    });
    const indicatorsDialog = await screen.findByTestId("talaria-indicators-dialog");
    expect(within(indicatorsDialog).getByTestId("talaria-indicator-tab-market-data").textContent).toContain(
      "Market Data",
    );
    expect(within(indicatorsDialog).getByTestId("talaria-indicator-tab-technical").textContent).toContain(
      "Technical Indicators",
    );
    expect(within(indicatorsDialog).getByTestId("talaria-indicator-tab-structure").textContent).toContain(
      "Market Structure",
    );
    expect(within(indicatorsDialog).getByTestId("talaria-indicator-tab-signal").textContent).toContain(
      "Trading Signals",
    );

    fireEvent.click(within(indicatorsDialog).getByTestId("talaria-indicator-tab-technical"));
    await waitFor(() => {
      const emaRow = within(indicatorsDialog).getByTestId("talaria-native-row-ema");
      expect(emaRow.textContent).toContain("Built-in");
      expect(emaRow.textContent).not.toContain("View Only");
      expect(emaRow.textContent).not.toContain("Core · Alertable");

      const row = within(indicatorsDialog).getByTestId("talaria-core-row-indicator.e2e-hl-mid");
      expect(row.textContent).not.toContain("Core · Alertable");
      expect(row.textContent).not.toContain("View Only");
      expect(row.textContent).toContain("AI");
    });

    // Verify hot-reloaded indicator series mounts onto live chart
    await waitFor(() => {
      const models = Array.from(harness.getMountedModels().values());
      expect(
        models.some((m) => m.series.some((s) => s.id.startsWith("core:indicator.e2e-hl-mid:"))),
      ).toBe(true);
    });

    // Built-in plugin cannot be removed by AI; AI-authored user plugin can be cleanly removed & hot-reloaded
    const denyRemoveBuiltin = await mcp.callToolRaw("remove_user_plugin", {
      pluginId: "indicator.orderflow-cvd",
    });
    expect(denyRemoveBuiltin.isError).toBe(true);
    const removeAiPlugin = await mcp.callTool<{ removed: boolean; pluginId: string }>(
      "remove_user_plugin",
      { pluginId: "indicator.e2e-hl-mid" },
    );
    expect(removeAiPlugin.removed).toBe(true);
    await waitFor(() => {
      const models = Array.from(harness.getMountedModels().values());
      expect(
        models.some((m) => m.series.some((s) => s.id.startsWith("core:indicator.e2e-hl-mid:"))),
      ).toBe(false);
    });

    // -----------------------------------------------------------------------
    // 7. Background tray close-to-hide & native notification lifecycle
    // -----------------------------------------------------------------------
    let closeListener: ((ev: { preventDefault(): void }) => void) | undefined;
    attachBackgroundCloseBehavior(
      {
        on: (_event, listener) => {
          closeListener = listener;
        },
        hide: () => {
          windowVisible = false;
          windowFocused = false;
          trayController.updateState({ windowVisible: false });
        },
      },
      {
        isQuitting: () => quitting,
        getKeepDaemonOnClose: () => keepDaemonOnClose,
      },
    );

    const preventClose = vi.fn();
    closeListener?.({ preventDefault: preventClose });
    expect(preventClose).toHaveBeenCalledTimes(1);
    expect(windowVisible).toBe(false);
    expect(lastTrayTemplate.find((i) => i.id === "daemon-status")?.label).toBe(
      "Daemon: Running (Background)",
    );

    // While hidden in background, trigger a new AI overlay & a new SCRIPT alert trigger
    const bgOverlay = await mcp.callTool<ChartOverlay>("upsert_chart_overlay", {
      overlayId: "ov-e2e-ai-bg",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      snapshotId: aiSnapshot.snapshotId,
      title: "AI Background Support 50100",
      geometry: {
        kind: "key_level",
        price: "50100.0",
        startTs: initialView.bars[0]!.tsEvent,
      },
    });
    expect(bgOverlay.overlayId).toBe("ov-e2e-ai-bg");

    await waitFor(
      () => {
        expect(shownNotifications.some((n) => n.title.includes("New AI Overlay"))).toBe(true);
      },
      { timeout: 10_000 },
    );

    // Trigger an alert while window is hidden -> unread count increments and OS notification fires
    await daemon.core.upsertAlertRule({
      alertId: "alert-bg-notify",
      instrumentId: "BINANCE:ETH-USDT-PERP",
      timeframe: "1m",
      name: "ETH Background Spike",
      source: "HUMAN",
      condition: { kind: "price_cross_above", threshold: assertDecimalStr("3000.0") },
      status: "active",
      enabled: true,
      cooldownMs: 0,
      createdTs: scriptBarTs + 60_000,
      updatedTs: scriptBarTs + 60_000,
    });
    const ethTs = scriptBarTs + 120_000;
    const ethTick: MarketTickEvent = {
      instrumentId: "BINANCE:ETH-USDT-PERP",
      timeframe: "1m",
      tsEvent: ethTs,
      tsAvailable: ethTs + 60_000,
      isBarClosed: true,
      bar: BarRecordSchema.parse({
        instrumentId: "BINANCE:ETH-USDT-PERP",
        timeframe: "1m",
        tsEvent: ethTs,
        tsAvailable: ethTs + 60_000,
        open: assertDecimalStr("2995.0"),
        high: assertDecimalStr("3060.0"),
        low: assertDecimalStr("2990.0"),
        close: assertDecimalStr("3050.0"),
        volume: assertDecimalStr("80.0"),
        isClosed: true,
      }),
    };
    await daemon.dataFoundation.ingestBar(ethTick.bar);
    await daemon.core.processMarketTick(ethTick);

    await waitFor(
      () => {
        const alertNotif = shownNotifications.find((n) =>
          n.title.includes("Alert Triggered · BINANCE:ETH-USDT-PERP"),
        );
        expect(alertNotif).toBeDefined();
        expect(unreadAlertCount).toBeGreaterThanOrEqual(1);
      },
      { timeout: 10_000 },
    );

    // Click native notification -> opens workbench, navigates to ETH, opens triggers dock, clears unread count
    const ethAlertNotif = shownNotifications.find((n) =>
      n.title.includes("Alert Triggered · BINANCE:ETH-USDT-PERP"),
    )!;
    await act(async () => {
      ethAlertNotif.onClick();
    });
    await waitFor(() => {
      expect(windowVisible).toBe(true);
      expect(harness.cell.symbol).toBe("BINANCE:ETH-USDT-PERP");
      expect(screen.getByTestId("vela-alerts-dock").getAttribute("data-open")).toBe("true");
      expect(unreadAlertCount).toBe(0);
    });
  }, 90_000);
});
