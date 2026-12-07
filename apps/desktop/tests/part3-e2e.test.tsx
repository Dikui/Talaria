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
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildDefaultDemoFixtures, startTalariaDaemon } from "@talaria/daemon";
import {
  assertDecimalStr,
  BarRecordSchema,
  type MarketTickEvent,
} from "@talaria/types";
import { App } from "../src/renderer/App.js";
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

describe("Part 3 Talaria End-to-End Acceptance (Daemon + HttpGatewayClient + Workbench UI)", () => {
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

    render(<App gatewayClient={client} initialKeepDaemonOnClose={false} initialLocale="zh-CN" />);

    await waitFor(
      () => {
        expect(screen.getByTestId("panel-chart")).toBeTruthy();
        expect(screen.getByTestId("right-rail-research")).toBeTruthy();
      },
      { timeout: 10_000 },
    );

    // -----------------------------------------------------------------------
    // 1. Research Panel: select instrument, timeframe, plugins & multi-set params -> /api/research/jobs
    // -----------------------------------------------------------------------
    fireEvent.click(screen.getByTestId("right-rail-research"));
    const researchPanel = await screen.findByTestId("panel-research", {}, { timeout: 10_000 });
    await within(researchPanel).findByTestId(
      "research-plugin-check-signal.structure-touch",
      {},
      { timeout: 10_000 },
    );

    fireEvent.change(within(researchPanel).getByTestId("research-instrument-select"), {
      target: { value: "BINANCE:BTC-USDT-PERP" },
    });
    fireEvent.change(within(researchPanel).getByTestId("research-timeframe-select"), {
      target: { value: "1m" },
    });

    // Narrow selected plugins to structure.fvg + signal.structure-touch so parameter comparison is fast and deterministic
    const pluginCheckboxes = within(researchPanel)
      .getByTestId("research-plugin-list")
      .querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    for (const cb of pluginCheckboxes) {
      const testId = cb.getAttribute("data-testid") ?? "";
      const wantChecked =
        testId === "research-plugin-check-structure.fvg" ||
        testId === "research-plugin-check-signal.structure-touch";
      if (cb.checked !== wantChecked) {
        fireEvent.click(cb);
      }
    }

    // Add a second parameter set and adjust confirmBars on Structure Touch for comparison
    fireEvent.click(within(researchPanel).getByTestId("research-add-set-btn"));
    const labelInput1 = within(researchPanel).getByTestId(
      "research-param-set-label-1",
    ) as HTMLInputElement;
    fireEvent.change(labelInput1, { target: { value: "快速均线对比组" } });

    const confirmBarsInput1 = within(researchPanel).getByTestId(
      "research-param-input-1-signal.structure-touch-confirmBars",
    ) as HTMLInputElement;
    fireEvent.change(confirmBarsInput1, { target: { value: "2" } });

    fireEvent.click(within(researchPanel).getByTestId("research-submit-btn"));

    // Wait for background job completion via real /api/research/jobs polling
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

    // Verify at least one hit row is rendered and job is persisted on daemon
    expect(within(resultsSection).getByTestId("research-hit-row-0")).toBeTruthy();
    const jobsList = await client.listResearchJobs(10);
    expect(jobsList.length).toBeGreaterThanOrEqual(1);
    expect(jobsList[0]!.status).toBe("completed");
    expect(jobsList[0]!.totalHits).toBeGreaterThan(0);

    // -----------------------------------------------------------------------
    // 2. Alerts Panel: switch chart to 1m, create plugin_signal rule, then switch live pane back to 15m
    //    so replay later proves switching to snapshot's 1m & restoring original 15m on exit
    // -----------------------------------------------------------------------
    const tfBar = screen.getByTestId("chart-timeframe-bar");
    fireEvent.click(within(tfBar).getByRole("button", { name: "1m" }));
    await waitFor(
      () => {
        const btn1m = within(screen.getByTestId("chart-timeframe-bar")).getByRole("button", {
          name: "1m",
        });
        expect(btn1m.getAttribute("aria-pressed")).toBe("true");
      },
      { timeout: 10_000 },
    );

    fireEvent.click(screen.getByTestId("bottom-tab-alerts"));
    const alertsPanel = await screen.findByTestId("panel-alerts-audit", {}, { timeout: 10_000 });

    const kindSelect = within(alertsPanel).getByLabelText("预警触发条件") as HTMLSelectElement;
    fireEvent.change(kindSelect, { target: { value: "plugin_signal" } });

    const pluginSelect = within(alertsPanel).getByTestId(
      "alert-plugin-select",
    ) as HTMLSelectElement;
    fireEvent.change(pluginSelect, { target: { value: "signal.structure-touch" } });

    const signalSelect = within(alertsPanel).getByTestId(
      "alert-signal-select",
    ) as HTMLSelectElement;
    fireEvent.change(signalSelect, { target: { value: "fvg_break_bearish" } });

    const alertNameInput = within(alertsPanel).getByLabelText("预警名称") as HTMLInputElement;
    fireEvent.change(alertNameInput, { target: { value: "E2E FVG 跌破预警" } });
    fireEvent.submit(alertNameInput.closest("form")!);

    expect(
      await within(alertsPanel).findByText("E2E FVG 跌破预警", {}, { timeout: 10_000 }),
    ).toBeTruthy();

    // Switch live chart pane to 15m before triggering & entering replay
    fireEvent.click(within(screen.getByTestId("chart-timeframe-bar")).getByRole("button", {
      name: "15m",
    }));
    await waitFor(
      () => {
        const btn15m = within(screen.getByTestId("chart-timeframe-bar")).getByRole("button", {
          name: "15m",
        });
        expect(btn15m.getAttribute("aria-pressed")).toBe("true");
      },
      { timeout: 10_000 },
    );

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
    ];
    for (const fvgBar of fvgBars) {
      await daemon.dataFoundation.ingestBar(fvgBar);
    }

    const nextBarTs = demoBundle.lastBtcBarTs + 4 * 60_000;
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
    const signalTrigger = triggered.find((t) => t.pluginId === "signal.structure-touch");
    expect(signalTrigger).toBeDefined();
    expect(signalTrigger!.snapshotId).toMatch(/^snap-/);

    // Verify frozen ALERT_TRIGGER EvidenceSnapshot carries pluginContext
    const frozenSnapshot = await client.getSnapshot(signalTrigger!.snapshotId);
    expect(frozenSnapshot).not.toBeNull();
    expect(frozenSnapshot!.reason).toBe("ALERT_TRIGGER");
    expect(frozenSnapshot!.pluginContext).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pluginId: "signal.structure-touch",
          enabled: true,
        }),
      ]),
    );

    // Verify trigger record appears in UI Trigger History tab via WebSocket alert.triggered event
    fireEvent.click(screen.getByTestId("bottom-tab-triggers"));
    const trigPanel = await screen.findByTestId("panel-alerts-audit");
    const trigMeta = await within(trigPanel).findByTestId(
      `trigger-plugin-meta-${signalTrigger!.triggerId}`,
      {},
      { timeout: 10_000 },
    );
    expect(trigMeta.textContent).toContain("fvg_break_bearish");

    // -----------------------------------------------------------------------
    // 4. Click snapshotId in trigger record -> enter read-only snapshot chart replay
    // -----------------------------------------------------------------------
    const snapBtn = within(trigPanel).getByRole("button", { name: signalTrigger!.snapshotId });
    fireEvent.click(snapBtn);

    const banner = await screen.findByTestId("snapshot-replay-banner", {}, { timeout: 10_000 });
    expect(within(banner).getByTestId("snapshot-replay-id").textContent).toBe(
      signalTrigger!.snapshotId,
    );
    expect(within(banner).getByTestId("snapshot-replay-param-source").textContent).toContain(
      "快照当时参数",
    );

    // Verify drawing toolbar & chart controls are disabled in read-only replay
    expect((screen.getByTestId("instrument-picker-trigger") as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.getByTestId("drawing-toolbar").getAttribute("data-disabled")).toBe("true");
    expect((screen.getByTestId("drawing-tool-select") as HTMLButtonElement).disabled).toBe(true);
    const tfButtonsDuringReplay = within(screen.getByTestId("chart-timeframe-bar")).getAllByRole(
      "button",
    );
    expect(tfButtonsDuringReplay.every((b) => (b as HTMLButtonElement).disabled)).toBe(true);

    // Verify frozen replay bars, recomputed plugin series/overlays, and trigger bar highlight marker
    const chartPane = screen.getByTestId("panel-chart");
    expect(within(chartPane).getByTestId("feed-status-badge").textContent).toBe("只读快照回放");
    expect(
      within(screen.getByTestId("chart-timeframe-bar"))
        .getByRole("button", { name: "1m" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    await waitFor(
      () => {
        expect(chartPane.textContent).toContain("BINANCE:BTC-USDT-PERP · 1m · 64 根 K 线");
        expect(chartPane.querySelectorAll("[data-bar-idx]").length).toBe(64);
        expect(chartPane.querySelector('[data-series^="indicator.orderflow-cvd:"]')).toBeTruthy();
        const nonTriggerOverlays = Array.from(
          chartPane.querySelectorAll<HTMLElement>("[data-overlay-id]"),
        ).filter((el) => !(el.dataset.overlayId ?? "").startsWith("replay-trigger:"));
        expect(nonTriggerOverlays.length).toBeGreaterThan(0);

        const triggerAnnotation = chartPane.querySelector('[data-replay-trigger="true"]');
        expect(triggerAnnotation).toBeTruthy();
        expect(triggerAnnotation?.textContent).toContain("49300.0");
      },
      { timeout: 10_000 },
    );

    // -----------------------------------------------------------------------
    // 5. Click Exit Replay -> restore live state, original instrument & 15m timeframe, and interactive toolbar
    // -----------------------------------------------------------------------
    fireEvent.click(screen.getByTestId("snapshot-replay-exit-btn"));

    await waitFor(
      () => {
        expect(screen.queryByTestId("snapshot-replay-banner")).toBeNull();
        expect(chartPane.textContent).toContain("BINANCE:BTC-USDT-PERP · 15m · 60 根 K 线");
        expect(chartPane.querySelector('[data-series^="indicator.orderflow-cvd:"]')).toBeTruthy();
        expect(chartPane.querySelector('[data-replay-trigger="true"]')).toBeNull();
      },
      { timeout: 10_000 },
    );
    expect(within(chartPane).getByTestId("feed-status-badge").textContent).not.toBe("只读快照回放");
    expect((screen.getByTestId("instrument-picker-trigger") as HTMLButtonElement).disabled).toBe(
      false,
    );
    expect(screen.getByTestId("drawing-toolbar").getAttribute("data-disabled")).toBeNull();
    expect((screen.getByTestId("drawing-tool-select") as HTMLButtonElement).disabled).toBe(false);
    const pickerText = screen.getByTestId("instrument-picker-trigger").textContent ?? "";
    expect(pickerText).toContain("Binance");
    expect(pickerText).toContain("BTC/USDT");
    const restored15m = within(screen.getByTestId("chart-timeframe-bar")).getByRole("button", {
      name: "15m",
    });
    expect(restored15m.getAttribute("aria-pressed")).toBe("true");
  }, 45_000);
});
