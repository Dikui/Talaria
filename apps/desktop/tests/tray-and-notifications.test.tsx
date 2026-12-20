// @vitest-environment jsdom
/**
 * Tests for Ticket 07: macOS Menu Bar Tray, Background Daemon Persistence,
 * Native Notifications, Click-to-Navigate, Localization, and Daemon Recovery.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { inflateSync } from "node:zlib";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { widgetAttachments, sidePanels, type WidgetContext } from "@talaria/vela/plugin";
import type { VelaWorkspaceOptions } from "@talaria/vela/workspace";
import {
  assertDecimalStr,
  type AlertRule,
  type BarRecord,
  type ChartOverlay,
  type CoreEvent,
  type Instrument,
  type MarketBriefing,
  type VenueDescriptor,
} from "@talaria/types";
import { App } from "../src/renderer/App.js";
import type { VelaWorkspaceLike } from "../src/renderer/components/VelaWorkbenchHost.js";
import {
  DesktopRuntimeMonitor,
  buildDesktopNotificationPayload,
  createNotificationDedupState,
  shouldEmitDesktopNotification,
  type WebSocketLike,
} from "../src/electron/desktop-monitor.js";
import {
  attachBackgroundCloseBehavior,
  createWorkbenchWindowOptions,
  registerWorkbenchIpcHandlers,
  resolveDesktopAppIconPath,
  resolveInitialDesktopLocale,
} from "../src/electron/main.js";
import {
  TrayController,
  buildTalariaTrayIconPng,
  buildTrayMenuTemplate,
} from "../src/electron/tray-controller.js";
import type { TalariaGatewayClient } from "../src/renderer/lib/gateway-client.js";
import type {
  DesktopDaemonStatus,
  DesktopNotificationTarget,
  TalariaBridge,
} from "../src/shared/bridge.js";
import { TALARIA_IPC_CHANNELS } from "../src/shared/bridge.js";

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
  delete (window as { talariaBridge?: TalariaBridge }).talariaBridge;
  localStorage.clear();
  vi.restoreAllMocks();
});

const VENUES: readonly VenueDescriptor[] = [
  {
    venue: "binance",
    displayName: "Binance",
    shortName: "Binance",
    category: "crypto",
    supportedContractTypes: ["perpetual"],
    status: "ACTIVE",
  },
];

const INSTRUMENTS: readonly Instrument[] = [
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
  {
    instrumentId: "BINANCE:ETH-USDT-PERP",
    venue: "binance",
    symbol: "ETH/USDT:USDT",
    baseAsset: "ETH",
    quoteAsset: "USDT",
    contractType: "perpetual",
    priceTick: assertDecimalStr("0.01"),
    qtyStep: assertDecimalStr("0.001"),
    priceScale: 2,
    qtyScale: 3,
    active: true,
  },
];

const SAMPLE_BARS: readonly BarRecord[] = [
  {
    instrumentId: "BINANCE:BTC-USDT-PERP",
    timeframe: "1h",
    tsEvent: 1_700_000_000_000,
    tsAvailable: 1_700_003_600_000,
    open: assertDecimalStr("68000"),
    high: assertDecimalStr("68500"),
    low: assertDecimalStr("67800"),
    close: assertDecimalStr("68200"),
    volume: assertDecimalStr("100"),
    quoteVolume: assertDecimalStr("6820000"),
    takerBuyVolume: assertDecimalStr("55"),
    isClosed: true,
  },
];

function makeMockGatewayClient(): TalariaGatewayClient {
  return {
    getConnectionInfo: () => ({
      baseUrl: "http://127.0.0.1:47821",
      wsUrl: "ws://127.0.0.1:47821/ws/events",
      humanToken: "tok-human",
      keepDaemonOnClose: true,
    }),
    updateConfig: vi.fn(),
    listVenues: vi.fn(async () => VENUES),
    listVenueCapabilities: vi.fn(async () => []),
    discoverVenueInstruments: vi.fn(async () => INSTRUMENTS),
    selectVenueInstrument: vi.fn(async (_venue: string, id: string) =>
      INSTRUMENTS.find((i) => i.instrumentId === id) ?? INSTRUMENTS[0]!,
    ),
    listInstruments: vi.fn(async () => INSTRUMENTS),
    queryBars: vi.fn(async (instrumentId: string, timeframe) => ({
      instrument: INSTRUMENTS.find((i) => i.instrumentId === instrumentId) ?? INSTRUMENTS[0]!,
      timeframe,
      cutoffTs: Date.now(),
      bars: SAMPLE_BARS.map((b) => ({ ...b, instrumentId, timeframe })),
      derivatives: [],
    })),
    setPinnedCollectors: vi.fn(async (ids) => ({ instrumentIds: ids })),
    getFeedStatuses: vi.fn(async () => []),
    listDownloadJobs: vi.fn(async () => []),
    listLocalDatasets: vi.fn(async () => []),
    listPlugins: vi.fn(async () => []),
    setPluginConfig: vi.fn(async () => {
      throw new Error("not implemented");
    }),
    computeChartState: vi.fn(async (instrumentId, timeframe, cutoffTs) => ({
      instrumentId,
      timeframe,
      cutoffTs,
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      overlays: [],
      signals: [],
      activePlugins: [],
    })),
    listOverlays: vi.fn(async () => []),
    upsertOverlay: vi.fn(async (ov) => ov as ChartOverlay),
    editOverlayAsHuman: vi.fn(async () => {
      throw new Error("not implemented");
    }),
    deactivateOverlay: vi.fn(async () => {
      throw new Error("not implemented");
    }),
    listBriefings: vi.fn(async () => []),
    deactivateBriefing: vi.fn(async () => {
      throw new Error("not implemented");
    }),
    clearAiOutputs: vi.fn(async () => ({ overlays: [], briefings: [] })),
    listDrafts: vi.fn(async () => []),
    reviewDraft: vi.fn(async () => {
      throw new Error("not implemented");
    }),
    listAlertRules: vi.fn(async () => []),
    upsertAlertRule: vi.fn(async () => {
      throw new Error("not implemented");
    }),
    disableAlertRule: vi.fn(async () => {
      throw new Error("not implemented");
    }),
    listAlertTriggers: vi.fn(async () => []),
    listAuditRecords: vi.fn(async () => []),
    listSnapshots: vi.fn(async () => []),
    getSnapshot: vi.fn(async () => null),
    getSystemState: vi.fn(async () => ({ mode: "ANALYSIS_ONLY" as const, tsUtc: 0 })),
    triggerLatchingStop: vi.fn(async () => ({ mode: "LATCHED_STOP" as const })),
    releaseLatchingStop: vi.fn(async () => ({ mode: "ANALYSIS_ONLY" as const })),
    getExternalAgentActivity: vi.fn(async () => ({
      status: "idle" as const,
      activeMcpClients: 0,
      activeWsClients: 0,
      activeClientCount: 0,
      latestActiveTs: null,
      latestActor: null,
      clients: [],
    })),
    getActiveWakeupFocus: vi.fn(async () => ({
      status: "IDLE" as const,
      activeWakeup: null,
      waitingCount: 0,
    })),
    listWakeupEvents: vi.fn(async () => []),
    getWebhookState: vi.fn(async () => ({
      config: { enabled: false, targetUrl: "", timeoutMs: 3000, updatedTs: 0 },
      deliveries: [],
    })),
    subscribeEvents: vi.fn((_onEvent, onStatus) => {
      onStatus?.("connected");
      return () => {};
    }),
  };
}

class FakeWebSocket implements WebSocketLike {
  readonly listeners = new Map<string, Array<(arg?: unknown) => void>>();
  closed = false;

  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(type: "close", listener: () => void): void;
  addEventListener(type: "error", listener: () => void): void;
  addEventListener(type: string, listener: (arg: { readonly data: unknown }) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener as (arg?: unknown) => void);
    this.listeners.set(type, arr);
  }

  emit(type: string, arg?: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(arg);
    }
  }

  close(): void {
    this.closed = true;
  }
}

describe("Ticket 07 — TrayController, Background Mode, Native Notifications, & Recovery", () => {
  it("builds a valid 1x & 2x ascending candlestick PNG template icon and localized macOS tray menu in en & zh-CN", () => {
    const readPngDimensionsAndBounds = (pngBuf: Buffer) => {
      expect(
        pngBuf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
      ).toBe(true);
      const width = pngBuf.readUInt32BE(16);
      const height = pngBuf.readUInt32BE(20);
      const idatLen = pngBuf.readUInt32BE(33);
      expect(pngBuf.subarray(37, 41).toString("ascii")).toBe("IDAT");
      const raw = inflateSync(pngBuf.subarray(41, 41 + idatLen));

      let minYLeft = height;
      let maxYLeft = -1;
      let minYRight = height;
      let maxYRight = -1;
      let midPixels = 0;

      for (let y = 0; y < height; y += 1) {
        const rowOffset = y * (1 + width * 4) + 1;
        for (let x = 0; x < width; x += 1) {
          const alpha = raw[rowOffset + x * 4 + 3] ?? 0;
          if (alpha > 0) {
            if (x < width / 3) {
              minYLeft = Math.min(minYLeft, y);
              maxYLeft = Math.max(maxYLeft, y);
            } else if (x >= (2 * width) / 3) {
              minYRight = Math.min(minYRight, y);
              maxYRight = Math.max(maxYRight, y);
            } else {
              midPixels += 1;
            }
          }
        }
      }

      return { width, height, minYLeft, maxYLeft, minYRight, maxYRight, midPixels };
    };

    const png1x = readPngDimensionsAndBounds(buildTalariaTrayIconPng());
    expect(png1x.width).toBe(18);
    expect(png1x.height).toBe(18);
    expect(png1x.midPixels).toBeGreaterThan(0);
    expect(png1x.maxYLeft).toBeGreaterThan(png1x.maxYRight);
    expect(png1x.minYRight).toBeLessThan(png1x.minYLeft);

    const png2x = readPngDimensionsAndBounds(buildTalariaTrayIconPng(2));
    expect(png2x.width).toBe(36);
    expect(png2x.height).toBe(36);
    expect(png2x.midPixels).toBeGreaterThan(0);
    expect(png2x.maxYLeft).toBeGreaterThan(png2x.maxYRight);
    expect(png2x.minYRight).toBeLessThan(png2x.minYLeft);

    const appIconPath = resolveDesktopAppIconPath(
      path.resolve(import.meta.dirname, "../src/electron"),
    );
    expect(appIconPath).not.toBeNull();
    expect(existsSync(appIconPath!)).toBe(true);
    expect(path.basename(appIconPath!)).toBe("talaria-icon.png");

    const winOpts = createWorkbenchWindowOptions("/tmp/preload.js", appIconPath);
    expect(winOpts.icon).toBe(appIconPath);
    expect(createWorkbenchWindowOptions("/tmp/preload.js").icon).toBeUndefined();

    const onOpenWorkbench = vi.fn();
    const onToggleKeepDaemonOnClose = vi.fn();
    const onRestartDaemon = vi.fn();
    const onSendTestNotification = vi.fn();
    const onQuitTalaria = vi.fn();

    let lastTemplate: ReturnType<typeof buildTrayMenuTemplate> = [];
    let lastTooltip = "";
    let lastTitle = "";
    const setTemplateImage = vi.fn();
    const destroySpy = vi.fn();

    const controller = new TrayController({
      platform: "darwin",
      createTemplateImage: () => ({ setTemplateImage }),
      createTray: () => ({
        setContextMenu: vi.fn(),
        setToolTip: (tip) => {
          lastTooltip = tip;
        },
        setTitle: (title) => {
          lastTitle = title;
        },
        on: vi.fn(),
        destroy: destroySpy,
      }),
      buildMenu: (template) => {
        lastTemplate = template;
        return template;
      },
      callbacks: {
        onOpenWorkbench,
        onToggleKeepDaemonOnClose,
        onRestartDaemon,
        onSendTestNotification,
        onQuitTalaria,
      },
      initialState: {
        locale: "en",
        daemonStatus: "running",
        windowVisible: true,
        keepDaemonOnClose: true,
        externalAi: { status: "online", activeClientCount: 2, latestActor: "antigravity" },
        unreadAlertCount: 3,
        waitingWakeupCount: 1,
      },
    });

    controller.init();
    expect(setTemplateImage).toHaveBeenCalledWith(true);
    expect(lastTitle).toBe("3");
    expect(lastTooltip).toContain("Daemon: Running");
    expect(lastTooltip).toContain("External AI: Online (2 active)");

    expect(lastTemplate.find((i) => i.id === "daemon-status")?.label).toBe("Daemon: Running");
    expect(lastTemplate.find((i) => i.id === "external-ai-status")?.label).toBe(
      "External AI: Online (2 active)",
    );
    expect(lastTemplate.find((i) => i.id === "unread-alerts")?.label).toBe(
      "Unread Alerts: 3 · Pending Wakeups: 1",
    );
    const keepItem = lastTemplate.find((i) => i.id === "keep-running-on-close");
    expect(keepItem?.label).toBe("Keep Running When Window Closed");
    expect(keepItem?.type).toBe("checkbox");
    expect(keepItem?.checked).toBe(true);

    // Click actions
    lastTemplate.find((i) => i.id === "open-workbench")?.click?.({} as never, undefined, {} as never);
    expect(onOpenWorkbench).toHaveBeenCalledTimes(1);

    keepItem?.click?.({} as never, undefined, {} as never);
    expect(onToggleKeepDaemonOnClose).toHaveBeenCalledWith(false);

    const testNotifItem = lastTemplate.find((i) => i.id === "test-notification");
    expect(testNotifItem?.label).toBe("Send Test Notification");
    testNotifItem?.click?.({} as never, undefined, {} as never);
    expect(onSendTestNotification).toHaveBeenCalledTimes(1);

    lastTemplate.find((i) => i.id === "quit-talaria")?.click?.({} as never, undefined, {} as never);
    expect(onQuitTalaria).toHaveBeenCalledTimes(1);

    // Switch to zh-CN + hidden background mode + stopped recovery action
    controller.updateState({
      locale: "zh-CN",
      windowVisible: false,
      unreadAlertCount: 0,
      waitingWakeupCount: 0,
      externalAi: { status: "idle", activeClientCount: 0, latestActor: null },
    });
    expect(lastTitle).toBe("");
    expect(lastTemplate.find((i) => i.id === "daemon-status")?.label).toBe("守护进程：后台运行中");
    expect(lastTemplate.find((i) => i.id === "external-ai-status")?.label).toBe("外部 AI：空闲");
    expect(lastTemplate.find((i) => i.id === "unread-alerts")?.label).toBe("未读预警：0");
    expect(lastTemplate.find((i) => i.id === "open-workbench")?.label).toBe("打开工作台");
    expect(lastTemplate.find((i) => i.id === "keep-running-on-close")?.label).toBe("关窗保留后台运行");
    expect(lastTemplate.find((i) => i.id === "test-notification")?.label).toBe("测试系统通知");
    expect(lastTemplate.find((i) => i.id === "quit-talaria")?.label).toBe("退出 Talaria");

    controller.updateState({ daemonStatus: "stopped" });
    const restartItem = lastTemplate.find((i) => i.id === "restart-daemon");
    expect(restartItem?.label).toBe("重启守护进程");
    restartItem?.click?.({} as never, undefined, {} as never);
    expect(onRestartDaemon).toHaveBeenCalledTimes(1);

    controller.destroy();
    expect(destroySpy).toHaveBeenCalledTimes(1);
  });

  it("hides main window on close when background mode is enabled and permits close when quitting or disabled", () => {
    let closeHandler: ((event: { preventDefault(): void }) => void) | undefined;
    let quitting = false;
    let keepDaemonOnClose = true;
    const hide = vi.fn();
    const onWindowHidden = vi.fn();

    attachBackgroundCloseBehavior(
      {
        on: (_event, listener) => {
          closeHandler = listener;
        },
        hide,
      },
      {
        isQuitting: () => quitting,
        getKeepDaemonOnClose: () => keepDaemonOnClose,
        onWindowHidden,
      },
    );

    const prevent1 = vi.fn();
    closeHandler?.({ preventDefault: prevent1 });
    expect(prevent1).toHaveBeenCalledTimes(1);
    expect(hide).toHaveBeenCalledTimes(1);
    expect(onWindowHidden).toHaveBeenCalledTimes(1);

    // When background mode is disabled -> closes normally
    keepDaemonOnClose = false;
    const prevent2 = vi.fn();
    closeHandler?.({ preventDefault: prevent2 });
    expect(prevent2).not.toHaveBeenCalled();

    // When quitting explicitly -> closes normally even if keepDaemonOnClose is true
    keepDaemonOnClose = true;
    quitting = true;
    const prevent3 = vi.fn();
    closeHandler?.({ preventDefault: prevent3 });
    expect(prevent3).not.toHaveBeenCalled();

    expect(resolveInitialDesktopLocale("zh-Hans-CN")).toBe("zh-CN");
    expect(resolveInitialDesktopLocale("en-US")).toBe("en");
  });

  it("emits native notifications for triggered alerts and newly created AI overlays/briefings/alerts only when hidden/unfocused", async () => {
    expect(shouldEmitDesktopNotification(null)).toBe(true);
    expect(
      shouldEmitDesktopNotification({
        isDestroyed: () => false,
        isVisible: () => true,
        isFocused: () => true,
        isMinimized: () => false,
      }),
    ).toBe(false);
    expect(
      shouldEmitDesktopNotification({
        isDestroyed: () => false,
        isVisible: () => false,
        isFocused: () => false,
      }),
    ).toBe(true);
    expect(
      shouldEmitDesktopNotification({
        isDestroyed: () => false,
        isVisible: () => true,
        isFocused: () => false,
      }),
    ).toBe(true);

    let windowFocused = false;
    let windowVisible = false;
    const shownNotifications: Array<{
      readonly title: string;
      readonly body: string;
      readonly onClick: () => void;
    }> = [];
    const clickedTargets: DesktopNotificationTarget[] = [];
    const stateUpdates: Array<Record<string, unknown>> = [];
    const onDaemonHealthLost = vi.fn();
    const fakeWs = new FakeWebSocket();

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/health")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith("/api/external-agent/activity")) {
        return new Response(
          JSON.stringify({ status: "online", activeClientCount: 1, latestActor: "antigravity" }),
          { status: 200 },
        );
      }
      if (url.includes("/api/wakeups")) {
        return new Response(JSON.stringify([{ wakeupId: "wk-1", status: "WAITING_AGENT" }]), {
          status: 200,
        });
      }
      return new Response("{}", { status: 404 });
    });

    const monitor = new DesktopRuntimeMonitor({
      getConnection: () => ({
        baseUrl: "http://127.0.0.1:47821",
        wsUrl: "ws://127.0.0.1:47821/ws/events",
        humanToken: "tok-h",
      }),
      getLocale: () => "en",
      getWindow: () => ({
        isDestroyed: () => false,
        isVisible: () => windowVisible,
        isFocused: () => windowFocused,
        isMinimized: () => false,
      }),
      showNotification: (n) => {
        shownNotifications.push(n);
      },
      onNotificationClick: (target) => {
        clickedTargets.push(target);
      },
      onStateUpdate: (u) => {
        stateUpdates.push(u as Record<string, unknown>);
      },
      onDaemonHealthLost,
      fetchImpl: fetchMock as unknown as typeof fetch,
      createWebSocket: () => fakeWs,
      pollIntervalMs: 60_000,
    });

    monitor.start();
    await vi.waitFor(() => {
      expect(
        stateUpdates.some(
          (u) =>
            (u.externalAi as { status?: string } | undefined)?.status === "online" &&
            u.waitingWakeupCount === 1,
        ),
      ).toBe(true);
    });

    // 1. Triggered alert when hidden
    const alertTrigEvent: CoreEvent = {
      type: "alert.triggered",
      tsUtc: 1_700_000_001_000,
      trigger: {
        triggerId: "trig-1",
        alertId: "al-1",
        instrumentId: "BINANCE:ETH-USDT-PERP",
        timeframe: "15m",
        snapshotId: "snap-1",
        triggerPrice: assertDecimalStr("3500"),
        tsTriggered: 1_700_000_001_000,
        message: "ETH crossed 3500",
      },
    };
    fakeWs.emit("message", { data: JSON.stringify(alertTrigEvent) });
    expect(monitor.getUnreadAlertCount()).toBe(1);
    expect(shownNotifications.length).toBe(1);
    expect(shownNotifications[0]!.title).toContain("Alert Triggered");
    shownNotifications[0]!.onClick();
    expect(clickedTargets[0]).toEqual({
      kind: "alert_triggered",
      instrumentId: "BINANCE:ETH-USDT-PERP",
      timeframe: "15m",
      panel: "triggers",
      eventId: "trig-1",
      snapshotId: "snap-1",
      ts: 1_700_000_001_000,
    });

    // 2. Newly created AI overlay when unfocused
    windowVisible = true;
    windowFocused = false;
    const aiOverlayEvent: CoreEvent = {
      type: "overlay.updated",
      tsUtc: 1_700_000_002_000,
      overlay: {
        overlayId: "ov-ai-1",
        instrumentId: "BINANCE:ETH-USDT-PERP",
        timeframe: "1h",
        kind: "key_level",
        source: "AI",
        title: "AI Support 3450",
        geometry: {
          kind: "key_level",
          price: assertDecimalStr("3450"),
          startTs: 1_700_000_000_000,
        },
        lineage: [],
        snapshotId: "snap-2",
        createdTs: 1_700_000_002_000,
        updatedTs: 1_700_000_002_000,
        active: true,
      },
    };
    fakeWs.emit("message", { data: JSON.stringify(aiOverlayEvent) });
    expect(shownNotifications.length).toBe(2);
    shownNotifications[1]!.onClick();
    expect(clickedTargets[1]).toEqual({
      kind: "ai_overlay_created",
      instrumentId: "BINANCE:ETH-USDT-PERP",
      timeframe: "1h",
      panel: "overlays",
      eventId: "ov-ai-1",
      snapshotId: "snap-2",
      ts: 1_700_000_000_000,
    });

    // Updating or deactivating the same AI overlay or creating a HUMAN overlay must NOT notify
    fakeWs.emit("message", {
      data: JSON.stringify({
        ...aiOverlayEvent,
        overlay: { ...aiOverlayEvent.overlay, updatedTs: 1_700_000_003_000 },
      }),
    });
    fakeWs.emit("message", {
      data: JSON.stringify({
        ...aiOverlayEvent,
        overlay: { ...aiOverlayEvent.overlay, overlayId: "ov-human-1", source: "HUMAN" },
      }),
    });
    expect(shownNotifications.length).toBe(2);

    // 3. Newly created AI briefing
    const aiBriefingEvent: CoreEvent = {
      type: "briefing.updated",
      tsUtc: 1_700_000_004_000,
      briefing: {
        briefingId: "br-ai-1",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "4h",
        source: "AI",
        title: "BTC Squeeze Setup",
        summary: "Funding negative while OI builds.",
        keyFindings: ["OI +4%"],
        evidenceRefs: ["snapshot:snap-3"],
        snapshotId: "snap-3",
        createdBy: "antigravity",
        createdTs: 1_700_000_004_000,
        updatedTs: 1_700_000_004_000,
        active: true,
      } satisfies MarketBriefing,
    };
    fakeWs.emit("message", { data: JSON.stringify(aiBriefingEvent) });
    expect(shownNotifications.length).toBe(3);
    shownNotifications[2]!.onClick();
    expect(clickedTargets[2]).toEqual({
      kind: "ai_briefing_created",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "4h",
      panel: "briefings",
      eventId: "br-ai-1",
      snapshotId: "snap-3",
      ts: 1_700_000_004_000,
    });

    // 4. Newly created AI alert rule
    const aiAlertEvent: CoreEvent = {
      type: "alert.updated",
      tsUtc: 1_700_000_005_000,
      alert: {
        alertId: "al-ai-1",
        instrumentId: "BINANCE:ETH-USDT-PERP",
        timeframe: "1h",
        name: "AI Breakout Watch",
        condition: { kind: "price_cross_above", threshold: assertDecimalStr("3600") },
        source: "AI",
        status: "active",
        enabled: true,
        cooldownMs: 60_000,
        snapshotId: "snap-4",
        createdTs: 1_700_000_005_000,
        updatedTs: 1_700_000_005_000,
      } satisfies AlertRule,
    };
    fakeWs.emit("message", { data: JSON.stringify(aiAlertEvent) });
    expect(shownNotifications.length).toBe(4);
    shownNotifications[3]!.onClick();
    expect(clickedTargets[3]).toEqual({
      kind: "ai_alert_created",
      instrumentId: "BINANCE:ETH-USDT-PERP",
      timeframe: "1h",
      panel: "alerts",
      eventId: "al-ai-1",
      snapshotId: "snap-4",
      ts: 1_700_000_005_000,
    });

    // 5. Focused & visible window suppresses OS notifications
    windowVisible = true;
    windowFocused = true;
    const dedup = createNotificationDedupState();
    expect(
      buildDesktopNotificationPayload(
        {
          ...alertTrigEvent,
          trigger: { ...alertTrigEvent.trigger, triggerId: "trig-zh" },
        },
        "zh-CN",
        dedup,
      )?.title,
    ).toContain("盘面预警触发");

    fakeWs.emit("message", {
      data: JSON.stringify({
        ...alertTrigEvent,
        trigger: { ...alertTrigEvent.trigger, triggerId: "trig-focused" },
      }),
    });
    expect(shownNotifications.length).toBe(4);

    // 6. Health failure on WS disconnect triggers onDaemonHealthLost
    fetchMock.mockImplementationOnce(async () => new Response("down", { status: 503 }));
    fakeWs.emit("close");
    await vi.waitFor(() => {
      expect(onDaemonHealthLost).toHaveBeenCalledTimes(1);
    });

    monitor.stop();
  });

  it("syncs Tray/Settings background toggle, zh-CN/en localization, daemon recovery, and notification click navigation in App & VelaWorkbenchHost", async () => {
    let keepDaemonOnCloseListener: ((keep: boolean) => void) | undefined;
    let daemonStatusListener: ((status: DesktopDaemonStatus) => void) | undefined;
    let navListener: ((target: DesktopNotificationTarget) => void) | undefined;

    const setKeepDaemonOnClose = vi.fn(async () => {});
    const setLocale = vi.fn(async () => {});
    const setUnreadAlertCount = vi.fn(async () => {});
    const recoverDaemon = vi.fn(async () => ({
      baseUrl: "http://127.0.0.1:47821",
      wsUrl: "ws://127.0.0.1:47821/ws/events",
      humanToken: "tok-recovered",
      keepDaemonOnClose: true,
    }));

    window.talariaBridge = {
      getConnectionConfig: async () => ({
        baseUrl: "http://127.0.0.1:47821",
        wsUrl: "ws://127.0.0.1:47821/ws/events",
        humanToken: "tok-human",
        keepDaemonOnClose: true,
      }),
      setKeepDaemonOnClose,
      setLocale,
      setUnreadAlertCount,
      getDaemonStatus: async () => ({ state: "running", restartAttempts: 0 }),
      recoverDaemon,
      consumePendingNotificationNavigation: async () => null,
      onKeepDaemonOnCloseChanged: (cb) => {
        keepDaemonOnCloseListener = cb;
        return () => {};
      },
      onDaemonStatusChanged: (cb) => {
        daemonStatusListener = cb;
        return () => {};
      },
      onNotificationNavigate: (cb) => {
        navListener = cb;
        return () => {};
      },
    };

    const togglePanelSpy = vi.fn();
    const setSymbolSpy = vi.fn();
    const setTimeframeSpy = vi.fn();
    const setVisibleRangeSpy = vi.fn();

    const createMockWorkspace = (
      container: HTMLElement,
      options: VelaWorkspaceOptions,
    ): VelaWorkspaceLike => {
      const root = document.createElement("div");
      root.className = "vela-workspace";
      const stripsHost = document.createElement("div");
      root.appendChild(stripsHost);
      container.appendChild(root);

      const chartStub = {
        on: () => () => {},
        ready: async () => {},
        setMarket: async () => {},
        setVisibleRange: setVisibleRangeSpy,
        availableNativeIndicators: async () => [],
        bars: () => [],
      };
      const ctx: WidgetContext = {
        chart: chartStub as unknown as WidgetContext["chart"],
        symbol: "BINANCE:BTC-USDT-PERP",
        timeframe: "60",
        priceStyle: "candles",
        setSymbol: setSymbolSpy,
        setTimeframe: setTimeframeSpy,
        setPriceStyle: vi.fn(),
        openSymbolSearch: vi.fn(),
        togglePanel: togglePanelSpy,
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
        panels: {
          list: () => [],
          openId: () => null,
          isMaximized: () => false,
          onDidChange: () => () => {},
        },
        sidebar: {
          enabled: true,
          setBadge: vi.fn(),
          refresh: vi.fn(),
          isVisible: () => true,
          setVisible: vi.fn(),
        },
        fullscreen: { isOn: () => false, set: vi.fn(), onDidChange: () => () => {} },
      };

      const disposers: Array<() => void> = [];
      for (const panel of sidePanels()) {
        if (!panel.id.startsWith("talaria.")) continue;
        const body = document.createElement("div");
        root.appendChild(body);
        const h = panel.mount(ctx, body, {
          slot: document.createElement("div"),
          setTitle: vi.fn(),
          maximized: false,
          setMaximized: vi.fn(),
          close: vi.fn(),
        });
        if (h?.destroy) disposers.push(() => h.destroy?.());
      }
      for (const att of widgetAttachments()) {
        if (!att.id.startsWith("talaria.")) continue;
        const cleanupFn = att.mount(ctx);
        if (typeof cleanupFn === "function") disposers.push(cleanupFn);
      }

      const cell = {
        id: "c1",
        symbol: "BINANCE:BTC-USDT-PERP",
        timeframe: "60",
        chart: chartStub,
        setSymbol: setSymbolSpy,
        setTimeframe: setTimeframeSpy,
      };

      return {
        root,
        replay: {
          state: { active: false, playing: false, cursorTime: null, remaining: 0 },
          bounds: null,
          on: () => () => {},
          stop: vi.fn(),
        } as unknown as VelaWorkspaceLike["replay"],
        cells: () => [cell] as unknown as ReturnType<VelaWorkspaceLike["cells"]>,
        active: cell as unknown as VelaWorkspaceLike["active"],
        chart: chartStub as unknown as VelaWorkspaceLike["chart"],
        setTheme: vi.fn(),
        setLocale: vi.fn(),
        setLayout: vi.fn(),
        on: () => () => {},
        destroy: () => {
          for (const d of disposers) d();
          root.remove();
        },
      };
    };

    const client = makeMockGatewayClient();
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 1440 });

    render(
      <App
        gatewayClient={client}
        initialLocale="en"
        canMountWorkspace={() => true}
        createWorkspace={createMockWorkspace}
      />,
    );

    const indicator = await screen.findByTestId("background-mode-indicator");
    expect(indicator.getAttribute("data-background-mode")).toBe("on");
    expect(indicator.textContent).toContain("Background On");
    expect(setLocale).toHaveBeenCalledWith("en");

    // Toggle settings popover & disable keepDaemonOnClose
    fireEvent.click(screen.getByTestId("header-settings-btn"));
    const popover = screen.getByTestId("header-settings-popover");
    expect(popover.textContent).toContain("Daemon: Running");
    expect(popover.textContent).toContain("Keep Running When Window Closed");

    const checkbox = popover.querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
    fireEvent.click(checkbox);
    await waitFor(() => {
      expect(setKeepDaemonOnClose).toHaveBeenCalledWith(false);
    });
    expect(indicator.getAttribute("data-background-mode")).toBe("off");
    expect(indicator.textContent).toContain("Quit on Close");

    // Tray toggles it back ON -> syncs into renderer
    act(() => {
      keepDaemonOnCloseListener?.(true);
    });
    expect(indicator.getAttribute("data-background-mode")).toBe("on");
    expect(checkbox.checked).toBe(true);

    // Switch locale to zh-CN & check light theme + 390px viewport
    Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value: 390 });
    fireEvent.click(screen.getByTestId("header-theme-btn"));
    fireEvent.click(screen.getByTestId("locale-toggle"));
    await waitFor(() => {
      expect(setLocale).toHaveBeenCalledWith("zh-CN");
    });
    expect(indicator.textContent).toContain("后台常驻");
    expect(popover.textContent).toContain("守护进程：运行中");
    expect(popover.textContent).toContain("关窗保留后台运行");

    // Simulate unexpected daemon exit -> recovering -> stopped -> user clicks Restart Daemon
    act(() => {
      daemonStatusListener?.({ state: "recovering", restartAttempts: 1 });
    });
    expect(indicator.getAttribute("data-daemon-state")).toBe("recovering");
    expect(indicator.textContent).toContain("守护进程：恢复中");

    act(() => {
      daemonStatusListener?.({ state: "stopped", restartAttempts: 1, error: "exited" });
    });
    expect(indicator.getAttribute("data-daemon-state")).toBe("stopped");
    const restartBtn = screen.getByTestId("recover-daemon-btn");
    fireEvent.click(restartBtn);
    await waitFor(() => {
      expect(recoverDaemon).toHaveBeenCalledTimes(1);
    });
    expect(indicator.getAttribute("data-daemon-state")).toBe("running");

    // Notification click navigation: alert_triggered -> switches instrument, opens triggers dock, clears unread
    await act(async () => {
      navListener?.({
        kind: "alert_triggered",
        instrumentId: "BINANCE:ETH-USDT-PERP",
        timeframe: "15m",
        panel: "triggers",
        eventId: "trig-99",
        snapshotId: "snap-99",
        ts: 1_700_000_000_000,
      });
    });
    expect(setSymbolSpy).toHaveBeenCalledWith("BINANCE:ETH-USDT-PERP");
    expect(setTimeframeSpy).toHaveBeenCalledWith("15");
    expect(setVisibleRangeSpy).toHaveBeenCalled();
    expect(screen.getByTestId("vela-alerts-dock").getAttribute("data-open")).toBe("true");
    expect(setUnreadAlertCount).toHaveBeenCalledWith(0);

    // Notification click navigation: ai_briefing_created -> opens talaria.drafts side panel
    await act(async () => {
      navListener?.({
        kind: "ai_briefing_created",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1h",
        panel: "briefings",
        eventId: "br-ai-99",
        ts: 1_700_000_000_000,
      });
    });
    expect(togglePanelSpy).toHaveBeenCalledWith("talaria.drafts", true);
  });

  it("enforces trusted sender on SEND_TEST_NOTIFICATION IPC and delegates to sendTestNotification", async () => {
    const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    const mainFrame = {};
    const trustedContents = { mainFrame };
    const untrustedContents = { mainFrame: {} };
    const sendTestNotification = vi.fn(async () => ({ ok: true }));

    registerWorkbenchIpcHandlers(
      {
        handle(channel, listener) {
          handlers.set(channel, listener as (event: unknown, ...args: unknown[]) => unknown);
        },
      },
      {
        getMainWindow: () => ({
          webContents: trustedContents,
          isDestroyed: () => false,
        }),
        getConnection: () => ({
          baseUrl: "http://127.0.0.1:47821",
          wsUrl: "ws://127.0.0.1:47821/ws/events",
          humanToken: "tok-human",
        }),
        getKeepDaemonOnClose: () => true,
        setKeepDaemonOnClose: () => {},
        sendTestNotification,
      },
    );

    const handler = handlers.get(TALARIA_IPC_CHANNELS.SEND_TEST_NOTIFICATION);
    expect(handler).toBeTypeOf("function");

    expect(() => handler!({ sender: untrustedContents, senderFrame: mainFrame })).toThrow(
      "Untrusted IPC sender",
    );
    await expect(handler!({ sender: trustedContents, senderFrame: mainFrame })).resolves.toEqual({
      ok: true,
    });
    expect(sendTestNotification).toHaveBeenCalledTimes(1);
  });

  it("refreshes gatewayClient connection token before refreshing data on daemon running transition", async () => {
    let daemonStatusListener: ((status: DesktopDaemonStatus) => void) | undefined;
    const callOrder: string[] = [];
    const refreshedConn = {
      baseUrl: "http://127.0.0.1:47821",
      wsUrl: "ws://127.0.0.1:47821/ws/events",
      humanToken: "tok-recovered",
      keepDaemonOnClose: true,
    };

    window.talariaBridge = {
      getConnectionConfig: vi.fn(async () => {
        callOrder.push("getConnectionConfig");
        return refreshedConn;
      }),
      setKeepDaemonOnClose: vi.fn(async () => {}),
      setLocale: vi.fn(async () => {}),
      setUnreadAlertCount: vi.fn(async () => {}),
      getDaemonStatus: async () => ({ state: "stopped", restartAttempts: 1 }),
      recoverDaemon: vi.fn(async () => refreshedConn),
      consumePendingNotificationNavigation: async () => null,
      onDaemonStatusChanged: (cb) => {
        daemonStatusListener = cb;
        return () => {};
      },
    };

    const client = makeMockGatewayClient();
    const updateConfigSpy = vi.fn((next: typeof refreshedConn) => {
      expect(next.humanToken).toBe("tok-recovered");
      callOrder.push("updateConfig");
    });
    const origGetHealth = client.getSystemHealth;
    const getHealthSpy = vi.fn(async () => {
      callOrder.push("refresh");
      return origGetHealth ? origGetHealth() : Promise.reject(new Error("missing"));
    });
    Object.assign(client, {
      updateConfig: updateConfigSpy,
      getSystemHealth: getHealthSpy,
    });

    render(<App gatewayClient={client} initialLocale="en" canMountWorkspace={() => false} />);
    await waitFor(() => {
      expect(daemonStatusListener).toBeTypeOf("function");
    });
    callOrder.length = 0;

    act(() => {
      daemonStatusListener?.({ state: "running", restartAttempts: 0 });
    });

    await waitFor(() => {
      expect(updateConfigSpy).toHaveBeenCalledWith(refreshedConn);
      expect(callOrder.includes("refresh")).toBe(true);
    });
    expect(callOrder.indexOf("getConnectionConfig")).toBeLessThan(callOrder.indexOf("updateConfig"));
    expect(callOrder.indexOf("updateConfig")).toBeLessThan(callOrder.indexOf("refresh"));
  });
});
