// @vitest-environment jsdom
/**
 * Unit and component tests for Ticket 06:
 * - HttpGatewayClient.getSystemHealth & listSystemAnomalies
 * - Dual statusbar indicators (local WS vs upstream/system health)
 * - SystemHealthPanel (checks, active/resolved history, filters, collapsible groups,
 *   long-message wrapping, empty healthy state, zh-CN/en locales, dark/light themes,
 *   1440/390 layouts, quick actions, no manual force-healthy override)
 * - DesktopRuntimeMonitor anomaly severity gating, 5-minute per-fingerprint cooldown,
 *   and /health liveness invariance
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  assertDecimalStr,
  buildAnomalyFingerprint,
  type BarRecord,
  type CoreEvent,
  type FeedStreamStatus,
  type Instrument,
  type SystemAnomalyRecord,
  type SystemHealthSummary,
  type VenueDescriptor,
} from "@talaria/types";
import {
  DEFAULT_ANOMALY_NOTIFICATION_COOLDOWN_MS,
  DesktopRuntimeMonitor,
  buildDesktopNotificationPayload,
  createNotificationDedupState,
  type WebSocketLike,
} from "../src/electron/desktop-monitor.js";
import { App } from "../src/renderer/App.js";
import { SystemHealthPanel, formatHealthTimestamp } from "../src/renderer/components/SystemHealthPanel.js";
import { HttpGatewayClient, type TalariaGatewayClient } from "../src/renderer/lib/gateway-client.js";
import type { DesktopNotificationTarget, TalariaBridge } from "../src/shared/bridge.js";

const STYLES_CSS = readFileSync(
  path.resolve(import.meta.dirname, "../src/renderer/styles.css"),
  "utf8",
);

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
    timeframe: "1m",
    tsEvent: 1_700_000_000_000,
    tsAvailable: 1_700_000_060_000,
    open: assertDecimalStr("68000"),
    high: assertDecimalStr("68500"),
    low: assertDecimalStr("67800"),
    close: assertDecimalStr("68200"),
    volume: assertDecimalStr("100"),
    isClosed: true,
  },
];

function makeHealthySummary(overrides: Partial<SystemHealthSummary> = {}): SystemHealthSummary {
  return {
    status: "healthy",
    updatedTs: 1_700_000_000_000,
    counts: {
      activeTotal: 0,
      resolvedTotal: 0,
      bySeverity: { info: 0, warn: 0, error: 0, critical: 0 },
      byCategory: {
        network: 0,
        rate_limit: 0,
        data_freshness: 0,
        data_integrity: 0,
        storage: 0,
        plugin: 0,
        gateway: 0,
      },
    },
    checks: [],
    affectedInstruments: [],
    summaryNotice: null,
    ...overrides,
  };
}

function makeSampleAnomaly(overrides: Partial<SystemAnomalyRecord> = {}): SystemAnomalyRecord {
  const code = overrides.code ?? "STREAM_STALE";
  const venue = overrides.venue ?? "binance";
  const instrumentId = overrides.instrumentId ?? "BINANCE:BTC-USDT-PERP";
  const streamKey = overrides.streamKey ?? `${instrumentId}:1m`;
  return {
    anomalyId: overrides.anomalyId ?? "anom-1",
    fingerprint:
      overrides.fingerprint ??
      buildAnomalyFingerprint({ code, venue, instrumentId, streamKey }),
    code,
    category: overrides.category ?? "data_freshness",
    severity: overrides.severity ?? "error",
    status: overrides.status ?? "active",
    sourceLayer: overrides.sourceLayer ?? "data-foundation",
    message: overrides.message ?? "Bar stream silent for 90s",
    venue,
    instrumentId,
    streamKey,
    occurrenceCount: overrides.occurrenceCount ?? 2,
    firstSeenTs: overrides.firstSeenTs ?? 1_700_000_000_000,
    lastSeenTs: overrides.lastSeenTs ?? 1_700_000_060_000,
    ...(overrides.resolvedTs !== undefined ? { resolvedTs: overrides.resolvedTs } : {}),
    ...(overrides.resolutionReason !== undefined
      ? { resolutionReason: overrides.resolutionReason }
      : {}),
  };
}

function makeMockGatewayClient(opts?: {
  initialSummary?: SystemHealthSummary;
  initialAnomalies?: readonly SystemAnomalyRecord[];
  initialFeeds?: readonly FeedStreamStatus[];
}): {
  client: TalariaGatewayClient;
  emitEvent: (event: CoreEvent) => void;
  setWsStatus: (status: "connected" | "connecting" | "disconnected") => void;
} {
  let eventCb: ((event: CoreEvent) => void) | null = null;
  let statusCb: ((status: "connected" | "connecting" | "disconnected") => void) | null = null;
  const summary = opts?.initialSummary ?? makeHealthySummary();
  const anomalies = opts?.initialAnomalies ?? [];
  const feeds = opts?.initialFeeds ?? [];

  const client: TalariaGatewayClient = {
    getConnectionInfo: () => ({
      baseUrl: "http://127.0.0.1:47821",
      wsUrl: "ws://127.0.0.1:47821/ws/events",
      humanToken: "tok-human",
      keepDaemonOnClose: false,
    }),
    updateConfig: vi.fn(),
    listVenues: vi.fn(async () => VENUES),
    listVenueCapabilities: vi.fn(async () => []),
    discoverVenueInstruments: vi.fn(async () => INSTRUMENTS),
    selectVenueInstrument: vi.fn(async (_v, id) =>
      INSTRUMENTS.find((i) => i.instrumentId === id) ?? INSTRUMENTS[0]!,
    ),
    listInstruments: vi.fn(async () => INSTRUMENTS),
    queryBars: vi.fn(async (instrumentId, timeframe) => ({
      instrument: INSTRUMENTS.find((i) => i.instrumentId === instrumentId) ?? INSTRUMENTS[0]!,
      timeframe,
      cutoffTs: Date.now(),
      bars: SAMPLE_BARS.map((b) => ({ ...b, instrumentId, timeframe })),
      derivatives: [],
    })),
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
    listPlugins: vi.fn(async () => []),
    setPluginConfig: vi.fn(async () => {
      throw new Error("not implemented");
    }),
    listOverlays: vi.fn(async () => []),
    upsertOverlay: vi.fn(async (ov) => ov),
    editOverlayAsHuman: vi.fn(async () => {
      throw new Error("not implemented");
    }),
    listBriefings: vi.fn(async () => []),
    listDrafts: vi.fn(async () => []),
    reviewDraft: vi.fn(async () => {
      throw new Error("not implemented");
    }),
    listAlertRules: vi.fn(async () => []),
    upsertAlertRule: vi.fn(async (r) => r),
    disableAlertRule: vi.fn(async () => {
      throw new Error("not implemented");
    }),
    listAlertTriggers: vi.fn(async () => []),
    getSnapshot: vi.fn(async () => null),
    listAuditRecords: vi.fn(async () => []),
    getSystemState: vi.fn(async () => ({ mode: "ANALYSIS_ONLY" as const, tsUtc: 0 })),
    getSystemHealth: vi.fn(async () => summary),
    listSystemAnomalies: vi.fn(async () => anomalies),
    triggerLatchingStop: vi.fn(async () => ({ mode: "LATCHED_STOP" as const })),
    releaseLatchingStop: vi.fn(async () => ({ mode: "ANALYSIS_ONLY" as const })),
    getFeedStatuses: vi.fn(async () => feeds),
    listDownloadJobs: vi.fn(async () => []),
    listLocalDatasets: vi.fn(async () => []),
    subscribeEvents: (onEvent, onStatus) => {
      eventCb = onEvent;
      statusCb = onStatus ?? null;
      onStatus?.("connected");
      return () => {
        eventCb = null;
        statusCb = null;
      };
    },
  };

  return {
    client,
    emitEvent: (event) => eventCb?.(event),
    setWsStatus: (status) => statusCb?.(status),
  };
}

class FakeMonitorWebSocket implements WebSocketLike {
  private openListeners: Array<() => void> = [];
  private messageListeners: Array<(event: { readonly data: unknown }) => void> = [];
  private closeListeners: Array<() => void> = [];
  private errorListeners: Array<() => void> = [];

  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(type: "close", listener: () => void): void;
  addEventListener(type: "error", listener: () => void): void;
  addEventListener(
    type: string,
    listener: (() => void) | ((event: { readonly data: unknown }) => void),
  ): void {
    if (type === "open") this.openListeners.push(listener as () => void);
    if (type === "message")
      this.messageListeners.push(listener as (event: { readonly data: unknown }) => void);
    if (type === "close") this.closeListeners.push(listener as () => void);
    if (type === "error") this.errorListeners.push(listener as () => void);
  }

  emitMessage(event: CoreEvent): void {
    const data = JSON.stringify(event);
    for (const listener of this.messageListeners) {
      listener({ data });
    }
  }

  close(): void {}
}

describe("Ticket 06 — HttpGatewayClient health endpoints", () => {
  it("calls GET /api/system/health and GET /api/system/anomalies with query filters", async () => {
    const summary = makeHealthySummary({ status: "degraded" });
    const anomalies = [makeSampleAnomaly({ severity: "warn", code: "RATE_LIMIT_APPROACHING" })];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/system/health")) {
        return new Response(JSON.stringify(summary), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify(anomalies), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new HttpGatewayClient({
      baseUrl: "http://127.0.0.1:47821",
      wsUrl: "ws://127.0.0.1:47821/ws/events",
      humanToken: "human-tok",
    });

    const healthRes = await client.getSystemHealth();
    expect(healthRes.status).toBe("degraded");
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:47821/api/system/health",
      expect.objectContaining({ headers: expect.any(Headers) }),
    );

    const listRes = await client.listSystemAnomalies({
      status: "active",
      category: "rate_limit",
      severity: "warn",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      limit: 50,
    });
    expect(listRes).toHaveLength(1);
    const secondUrl = String(fetchMock.mock.calls[1]![0]);
    expect(secondUrl).toContain("/api/system/anomalies?");
    expect(secondUrl).toContain("status=active");
    expect(secondUrl).toContain("category=rate_limit");
    expect(secondUrl).toContain("severity=warn");
    expect(secondUrl).toContain("venue=binance");
    expect(secondUrl).toContain("instrumentId=BINANCE%3ABTC-USDT-PERP");
    expect(secondUrl).toContain("limit=50");
  });
});

describe("Ticket 06 — Dual statusbar indicators & live WS updates", () => {
  it("keeps local WS pill distinct from upstream health pill and updates green/amber/red live", async () => {
    const { client, emitEvent, setWsStatus } = makeMockGatewayClient({
      initialFeeds: [
        {
          streamKey: "BINANCE:BTC-USDT-PERP:1m",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1m",
          kind: "bars",
          mode: "LIVE",
          reconnectAttempt: 0,
          gapCount: 0,
          updatedTs: 1_700_000_000_000,
        },
      ],
    });

    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="en"
        canMountWorkspace={() => false}
      />,
    );

    const localPill = await screen.findByTestId("statusbar-local-conn");
    const healthTrigger = await screen.findByTestId("statusbar-health-trigger");

    await waitFor(() => {
      expect(localPill.textContent).toBe("Local Gateway");
      expect(healthTrigger.getAttribute("data-health-state")).toBe("healthy");
      expect(screen.queryByTestId("statusbar-health-badge")).toBeNull();
    });

    // Local daemon WS disconnect does NOT turn upstream health pill unhealthy if system & feeds are healthy
    act(() => {
      setWsStatus("disconnected");
    });
    await waitFor(() => {
      expect(localPill.textContent).toBe("Local Offline");
      expect(healthTrigger.getAttribute("data-health-state")).toBe("healthy");
    });

    // Reconnect and emit BACKFILLING feed -> amber degraded
    act(() => {
      setWsStatus("connected");
      emitEvent({
        type: "feed.status",
        tsUtc: 1_700_000_010_000,
        status: {
          streamKey: "BINANCE:BTC-USDT-PERP:1m",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1m",
          kind: "bars",
          mode: "BACKFILLING",
          reconnectAttempt: 0,
          gapCount: 1,
          updatedTs: 1_700_000_010_000,
        },
      });
    });
    await waitFor(() => {
      expect(healthTrigger.getAttribute("data-health-state")).toBe("degraded");
    });

    // Emit warn anomaly -> stays degraded with badge 1
    const warnAnomaly = makeSampleAnomaly({
      anomalyId: "anom-warn-1",
      code: "RATE_LIMIT_APPROACHING",
      category: "rate_limit",
      severity: "warn",
      message: "Weight at 85%",
    });
    act(() => {
      emitEvent({
        type: "feed.status",
        tsUtc: 1_700_000_020_000,
        status: {
          streamKey: "BINANCE:BTC-USDT-PERP:1m",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1m",
          kind: "bars",
          mode: "LIVE",
          reconnectAttempt: 0,
          gapCount: 0,
          updatedTs: 1_700_000_020_000,
        },
      });
      emitEvent({
        type: "system.anomaly",
        tsUtc: 1_700_000_020_000,
        action: "opened",
        anomaly: warnAnomaly,
      });
      emitEvent({
        type: "system.health",
        tsUtc: 1_700_000_020_000,
        summary: makeHealthySummary({
          status: "degraded",
          counts: {
            activeTotal: 1,
            resolvedTotal: 0,
            bySeverity: { info: 0, warn: 1, error: 0, critical: 0 },
            byCategory: {
              network: 0,
              rate_limit: 1,
              data_freshness: 0,
              data_integrity: 0,
              storage: 0,
              plugin: 0,
              gateway: 0,
            },
          },
          affectedInstruments: ["BINANCE:BTC-USDT-PERP"],
          summaryNotice: "[WARN] RATE_LIMIT_APPROACHING: Weight at 85%",
        }),
      });
    });
    await waitFor(() => {
      expect(healthTrigger.getAttribute("data-health-state")).toBe("degraded");
      expect(screen.getByTestId("statusbar-health-badge").textContent).toBe("1");
    });

    // Emit error anomaly + STALE feed -> red unhealthy with count badge 2 & affected summary tooltip
    const errorAnomaly = makeSampleAnomaly({
      anomalyId: "anom-err-1",
      code: "STREAM_STALE",
      category: "data_freshness",
      severity: "error",
      instrumentId: "BINANCE:ETH-USDT-PERP",
      streamKey: "BINANCE:ETH-USDT-PERP:1m",
      message: "Watchdog timeout 90s on ETH perp",
    });
    act(() => {
      emitEvent({
        type: "system.anomaly",
        tsUtc: 1_700_000_030_000,
        action: "opened",
        anomaly: errorAnomaly,
      });
      emitEvent({
        type: "system.health",
        tsUtc: 1_700_000_030_000,
        summary: makeHealthySummary({
          status: "unhealthy",
          counts: {
            activeTotal: 2,
            resolvedTotal: 0,
            bySeverity: { info: 0, warn: 1, error: 1, critical: 0 },
            byCategory: {
              network: 0,
              rate_limit: 1,
              data_freshness: 1,
              data_integrity: 0,
              storage: 0,
              plugin: 0,
              gateway: 0,
            },
          },
          affectedInstruments: ["BINANCE:BTC-USDT-PERP", "BINANCE:ETH-USDT-PERP"],
          summaryNotice: "[ERROR] STREAM_STALE: Watchdog timeout 90s on ETH perp (+1 more)",
        }),
      });
      emitEvent({
        type: "feed.status",
        tsUtc: 1_700_000_030_000,
        status: {
          streamKey: "BINANCE:ETH-USDT-PERP:1m",
          instrumentId: "BINANCE:ETH-USDT-PERP",
          timeframe: "1m",
          kind: "bars",
          mode: "STALE",
          reconnectAttempt: 1,
          gapCount: 0,
          updatedTs: 1_700_000_030_000,
        },
      });
    });

    await waitFor(() => {
      expect(healthTrigger.getAttribute("data-health-state")).toBe("unhealthy");
      expect(screen.getByTestId("statusbar-health-badge").textContent).toBe("2");
      const tooltip = healthTrigger.getAttribute("data-tooltip") ?? "";
      expect(tooltip).toContain("BINANCE:BTC-USDT-PERP");
      expect(tooltip).toContain("BINANCE:ETH-USDT-PERP");
      expect(tooltip).toContain("BINANCE:ETH-USDT-PERP:1m (Stale)");
    });
  });
});

describe("Ticket 06 — SystemHealthPanel UI, filters, wrapping, locales, themes, and responsive layout", () => {
  it("renders checks, active/7d resolved filters, collapsible groups, long messages, and quick actions without manual override", async () => {
    const longUnbrokenMessage = `ErrorDetail_${"X".repeat(260)}_EndOfLongToken`;
    const activeAnomaly = makeSampleAnomaly({
      anomalyId: "anom-active-1",
      code: "DATA_BAR_OHLC_INVALID",
      category: "data_integrity",
      severity: "critical",
      instrumentId: "BINANCE:ETH-USDT-PERP",
      message: longUnbrokenMessage,
      occurrenceCount: 4,
    });
    const resolvedAnomaly = makeSampleAnomaly({
      anomalyId: "anom-resolved-1",
      code: "NET_VENUE_UNREACHABLE",
      category: "network",
      severity: "error",
      status: "resolved",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      message: "Recovered after reconnect",
      occurrenceCount: 2,
      resolvedTs: 1_700_000_120_000,
      resolutionReason: "stable_window_30s",
    });

    const summary = makeHealthySummary({
      status: "unhealthy",
      updatedTs: 1_700_000_100_000,
      counts: {
        activeTotal: 1,
        resolvedTotal: 1,
        bySeverity: { info: 0, warn: 0, error: 0, critical: 1 },
        byCategory: {
          network: 0,
          rate_limit: 0,
          data_freshness: 0,
          data_integrity: 1,
          storage: 0,
          plugin: 0,
          gateway: 0,
        },
      },
      checks: [
        {
          componentId: "feed:BINANCE:BTC-USDT-PERP:1m",
          sourceLayer: "data-foundation",
          status: "pass",
          checkedTs: 1_700_000_100_000,
          instrumentId: "BINANCE:BTC-USDT-PERP",
          message: "Stream healthy",
        },
        {
          componentId: "core:alerts:BINANCE:ETH-USDT-PERP",
          sourceLayer: "core",
          status: "warn",
          checkedTs: 1_700_000_100_000,
          instrumentId: "BINANCE:ETH-USDT-PERP",
          message: "Alerts paused during data anomaly",
        },
        {
          componentId: "integrity:BINANCE:ETH-USDT-PERP:1m",
          sourceLayer: "data-foundation",
          status: "fail",
          checkedTs: 1_700_000_100_000,
          instrumentId: "BINANCE:ETH-USDT-PERP",
          message: "OHLC invariant violation",
        },
      ],
      affectedInstruments: ["BINANCE:ETH-USDT-PERP"],
      summaryNotice: "[CRITICAL] DATA_BAR_OHLC_INVALID",
    });

    const { client } = makeMockGatewayClient({
      initialSummary: summary,
      initialAnomalies: [activeAnomaly, resolvedAnomaly],
    });

    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="en"
        canMountWorkspace={() => false}
      />,
    );

    const trigger = await screen.findByTestId("statusbar-health-trigger");
    await waitFor(() => {
      expect(trigger.getAttribute("data-health-state")).toBe("unhealthy");
    });

    // Click to open panel
    fireEvent.click(trigger);
    const panel = await screen.findByTestId("system-health-panel");

    // Verify component check matrix
    expect(screen.getByTestId("health-check-feed:BINANCE:BTC-USDT-PERP:1m").textContent).toContain("PASS");
    expect(screen.getByTestId("health-check-core:alerts:BINANCE:ETH-USDT-PERP").textContent).toContain("WARN");
    expect(screen.getByTestId("health-check-integrity:BINANCE:ETH-USDT-PERP:1m").textContent).toContain("FAIL");

    // Verify active anomaly details & long message wrapping CSS
    const activeItem = screen.getByTestId("anomaly-item-anom-active-1");
    expect(activeItem.textContent).toContain("CRITICAL");
    expect(activeItem.textContent).toContain("DATA_BAR_OHLC_INVALID");
    expect(activeItem.textContent).toContain("4x");
    expect(activeItem.textContent).toContain(longUnbrokenMessage);
    expect(STYLES_CSS).toContain("overflow-wrap: anywhere");
    expect(STYLES_CSS).toContain("word-break: break-word");

    // Ensure NO manual force-healthy override button exists
    const buttonsText = within(panel)
      .getAllByRole("button")
      .map((b) => b.textContent?.toLowerCase() ?? "")
      .join(" ");
    expect(buttonsText).not.toContain("force healthy");
    expect(buttonsText).not.toContain("强制健康");
    expect(buttonsText).not.toContain("mark resolved");

    // Collapsible group toggle
    const groupToggle = screen.getByTestId("anomaly-group-toggle-data_integrity");
    expect(groupToggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(groupToggle);
    expect(groupToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("anomaly-item-anom-active-1")).toBeNull();
    fireEvent.click(groupToggle);
    expect(screen.getByTestId("anomaly-item-anom-active-1")).toBeTruthy();

    // Quick action: Focus Instrument
    fireEvent.click(screen.getByTestId("anomaly-focus-anom-active-1"));
    await waitFor(() => {
      expect(
        vi.mocked(client.queryBars).mock.calls.some((call) => call[0] === "BINANCE:ETH-USDT-PERP"),
      ).toBe(true);
    });

    // Quick action: Open Data Downloads
    fireEvent.click(screen.getByTestId("anomaly-downloads-anom-active-1"));
    await waitFor(() => {
      expect(screen.getByTestId("data-downloads-dialog")).toBeTruthy();
    });
    // Close downloads modal via Escape
    fireEvent.keyDown(window, { key: "Escape" });

    // Category filter excludes data_integrity when set to network
    fireEvent.click(screen.getByTestId("health-category-filter-network"));
    expect(screen.queryByTestId("anomaly-item-anom-active-1")).toBeNull();
    expect(screen.getByTestId("system-health-empty")).toBeTruthy();

    // Switch to 7d resolved history tab -> shows resolved network anomaly with resolvedTs & reason
    fireEvent.click(screen.getByTestId("health-status-filter-resolved"));
    const resolvedItem = screen.getByTestId("anomaly-item-anom-resolved-1");
    expect(resolvedItem.textContent).toContain("NET_VENUE_UNREACHABLE");
    expect(resolvedItem.textContent).toContain("stable_window_30s");
    expect(resolvedItem.textContent).toContain("Resolved:");

    // Switch locale to zh-CN and theme to light via settings popover
    fireEvent.click(screen.getByTestId("header-settings-btn"));
    fireEvent.click(screen.getByTestId("settings-locale-btn"));
    fireEvent.click(screen.getByTestId("settings-theme-btn"));
    await waitFor(() => {
      const shell = document.querySelector(".workbench-shell");
      expect(shell?.getAttribute("data-workbench-locale")).toBe("zh-CN");
      expect(shell?.getAttribute("data-workbench-theme")).toBe("light");
      expect(panel.textContent).toContain("系统健康与异常监控");
      expect(panel.textContent).toContain("自动恢复");
    });

    // Close panel via close button
    fireEvent.click(screen.getByTestId("system-health-close"));
    expect(screen.queryByTestId("system-health-panel")).toBeNull();
  });

  it("renders clean empty healthy state across 1440/390 widths, dark/light themes, and zh-CN/en", () => {
    const emptySummary = makeHealthySummary();
    for (const width of [1440, 390]) {
      Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
      for (const theme of ["dark", "light"] as const) {
        for (const locale of ["zh-CN", "en"] as const) {
          const { unmount } = render(
            <div className={`workbench-shell theme-${theme}`} style={{ width: `${width}px` }}>
              <SystemHealthPanel
                open={true}
                onClose={() => {}}
                systemHealth={emptySummary}
                systemAnomalies={[]}
                instruments={INSTRUMENTS}
                locale={locale}
              />
            </div>,
          );
          const emptyCard = screen.getByTestId("system-health-empty");
          expect(emptyCard.textContent).toContain(
            locale === "zh-CN" ? "系统运行正常" : "All Systems Healthy",
          );
          unmount();
        }
      }
    }
    expect(STYLES_CSS).toContain("@media (max-width: 767px)");
  });
});

describe("Ticket 06 — DesktopRuntimeMonitor 5-minute cooldown, severity gating, & /health liveness", () => {
  it("notifies only for error/critical opened or escalated anomalies with 5-minute per-fingerprint cooldown", async () => {
    let clock = 1_700_000_000_000;
    const shown: Array<{ title: string; body: string; onClick: () => void }> = [];
    const clickedTargets: DesktopNotificationTarget[] = [];
    const onDaemonHealthLost = vi.fn();
    let socket: FakeMonitorWebSocket | null = null;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/health")) {
        // Critical invariant: daemon is alive (HTTP 200 ok:true) even when upstream status is unhealthy
        return new Response(
          JSON.stringify({
            ok: true,
            status: "unhealthy",
            counts: { activeTotal: 2 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ status: "idle", activeClientCount: 0 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const monitor = new DesktopRuntimeMonitor({
      getConnection: () => ({
        baseUrl: "http://127.0.0.1:47821",
        wsUrl: "ws://127.0.0.1:47821/ws/events",
        humanToken: "tok",
      }),
      getLocale: () => "en",
      getWindow: () => ({
        isDestroyed: () => false,
        isVisible: () => true,
        isFocused: () => false,
        isMinimized: () => false,
      }),
      showNotification: (payload) => {
        shown.push(payload);
      },
      onNotificationClick: (target) => {
        clickedTargets.push(target);
      },
      onStateUpdate: vi.fn(),
      onDaemonHealthLost,
      fetchImpl: fetchMock as unknown as typeof fetch,
      createWebSocket: () => {
        socket = new FakeMonitorWebSocket();
        return socket;
      },
      pollIntervalMs: 60_000,
      anomalyNotificationCooldownMs: DEFAULT_ANOMALY_NOTIFICATION_COOLDOWN_MS,
      now: () => clock,
    });

    monitor.start();
    await monitor.pollNow();
    expect(onDaemonHealthLost).not.toHaveBeenCalled();

    const rateLimitFp = buildAnomalyFingerprint({
      code: "RATE_LIMIT_APPROACHING",
      venue: "binance",
    });
    const staleFp = buildAnomalyFingerprint({
      code: "STREAM_STALE",
      venue: "binance",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      streamKey: "BINANCE:BTC-USDT-PERP:1m",
    });

    // 1. info & warn anomalies NEVER notify
    socket!.emitMessage({
      type: "system.anomaly",
      tsUtc: clock,
      action: "opened",
      anomaly: makeSampleAnomaly({
        anomalyId: "anom-info",
        fingerprint: "INFO|binance|||",
        code: "INFO",
        severity: "info",
      }),
    });
    socket!.emitMessage({
      type: "system.anomaly",
      tsUtc: clock,
      action: "opened",
      anomaly: makeSampleAnomaly({
        anomalyId: "anom-warn",
        fingerprint: rateLimitFp,
        code: "RATE_LIMIT_APPROACHING",
        category: "rate_limit",
        severity: "warn",
        message: "Weight 82%",
      }),
    });
    expect(shown).toHaveLength(0);

    // 2. Escalation from warn -> error notifies once and navigates to system_health on click
    clock += 10_000;
    socket!.emitMessage({
      type: "system.anomaly",
      tsUtc: clock,
      action: "updated",
      anomaly: makeSampleAnomaly({
        anomalyId: "anom-warn",
        fingerprint: rateLimitFp,
        code: "RATE_LIMIT_APPROACHING",
        category: "rate_limit",
        severity: "error",
        message: "Weight exceeded 429",
      }),
    });
    expect(shown).toHaveLength(1);
    expect(shown[0]!.title).toContain("System Anomaly (ERROR)");
    shown[0]!.onClick();
    expect(clickedTargets[0]).toMatchObject({
      kind: "system_anomaly",
      panel: "system_health",
    });

    // 3. Error opened on different fingerprint (STREAM_STALE) notifies immediately
    socket!.emitMessage({
      type: "system.anomaly",
      tsUtc: clock,
      action: "opened",
      anomaly: makeSampleAnomaly({
        anomalyId: "anom-stale-1",
        fingerprint: staleFp,
        code: "STREAM_STALE",
        severity: "error",
      }),
    });
    expect(shown).toHaveLength(2);

    // 4. Repeated storm on same fingerprint (update, resolve, re-open) within 5 min -> suppressed!
    clock += 60_000;
    socket!.emitMessage({
      type: "system.anomaly",
      tsUtc: clock,
      action: "updated",
      anomaly: makeSampleAnomaly({
        anomalyId: "anom-stale-1",
        fingerprint: staleFp,
        code: "STREAM_STALE",
        severity: "error",
        occurrenceCount: 5,
      }),
    });
    socket!.emitMessage({
      type: "system.anomaly",
      tsUtc: clock + 1_000,
      action: "resolved",
      anomaly: makeSampleAnomaly({
        anomalyId: "anom-stale-1",
        fingerprint: staleFp,
        code: "STREAM_STALE",
        severity: "error",
        status: "resolved",
        resolvedTs: clock + 1_000,
      }),
    });
    socket!.emitMessage({
      type: "system.anomaly",
      tsUtc: clock + 2_000,
      action: "opened",
      anomaly: makeSampleAnomaly({
        anomalyId: "anom-stale-2",
        fingerprint: staleFp,
        code: "STREAM_STALE",
        severity: "critical",
      }),
    });
    expect(shown).toHaveLength(2);

    // 5. After 5-minute cooldown (300_000ms) elapses, new open emits notification
    clock += 300_000;
    socket!.emitMessage({
      type: "system.anomaly",
      tsUtc: clock,
      action: "opened",
      anomaly: makeSampleAnomaly({
        anomalyId: "anom-stale-3",
        fingerprint: staleFp,
        code: "STREAM_STALE",
        severity: "critical",
        message: "Extended outage",
      }),
    });
    expect(shown).toHaveLength(3);
    expect(shown[2]!.title).toContain("CRITICAL");

    // 6. Resolved events NEVER notify
    const dedup = createNotificationDedupState();
    const resolvedPayload = buildDesktopNotificationPayload(
      {
        type: "system.anomaly",
        tsUtc: clock,
        action: "resolved",
        anomaly: makeSampleAnomaly({
          severity: "critical",
          status: "resolved",
          resolvedTs: clock,
        }),
      },
      "zh-CN",
      dedup,
      { nowTs: clock },
    );
    expect(resolvedPayload).toBeNull();

    monitor.stop();
  });

  it("opens SystemHealthPanel when user clicks an anomaly OS notification in App", async () => {
    const { client } = makeMockGatewayClient({
      initialSummary: makeHealthySummary({ status: "unhealthy" }),
      initialAnomalies: [makeSampleAnomaly({ instrumentId: "BINANCE:ETH-USDT-PERP" })],
    });
    let navListener: ((target: DesktopNotificationTarget) => void) | null = null;
    (window as { talariaBridge?: TalariaBridge }).talariaBridge = {
      getConnectionConfig: async () => client.getConnectionInfo(),
      setKeepDaemonOnClose: async () => {},
      onNotificationNavigate: (cb) => {
        navListener = cb;
        return () => {
          navListener = null;
        };
      },
    };

    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="en"
        canMountWorkspace={() => false}
      />,
    );

    await screen.findByTestId("statusbar-health-trigger");
    expect(screen.queryByTestId("system-health-panel")).toBeNull();

    act(() => {
      navListener?.({
        kind: "system_anomaly",
        instrumentId: "BINANCE:ETH-USDT-PERP",
        panel: "system_health",
        eventId: "anom-1",
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId("system-health-panel")).toBeTruthy();
      expect(
        vi.mocked(client.queryBars).mock.calls.some((call) => call[0] === "BINANCE:ETH-USDT-PERP"),
      ).toBe(true);
    });
  });

  it("shows loading, refreshed confirmation, timestamp update, and auto-reset for instant onRefresh in zh-CN and en", async () => {
    const initialTs = 1_700_000_000_000;
    for (const locale of ["zh-CN", "en"] as const) {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(1_700_000_500_000);
        const onRefresh = vi.fn(async () => true);
        const { unmount } = render(
          <SystemHealthPanel
            open={true}
            onClose={() => {}}
            systemHealth={makeHealthySummary({ updatedTs: initialTs })}
            systemAnomalies={[]}
            instruments={INSTRUMENTS}
            locale={locale}
            onRefresh={onRefresh}
          />,
        );

        const refreshBtn = screen.getByTestId("system-health-refresh") as HTMLButtonElement;
        const updatedAtEl = screen.getByTestId("system-health-updated-at");
        expect(refreshBtn.getAttribute("data-refresh-state")).toBe("idle");
        expect(refreshBtn.disabled).toBe(false);
        expect(updatedAtEl.textContent).toContain(formatHealthTimestamp(initialTs));
        expect(updatedAtEl.textContent).not.toContain("UTC");

        await act(async () => {
          fireEvent.click(refreshBtn);
          await Promise.resolve();
        });

        expect(onRefresh).toHaveBeenCalledTimes(1);
        expect(refreshBtn.getAttribute("data-refresh-state")).toBe("refreshing");
        expect(refreshBtn.getAttribute("aria-busy")).toBe("true");
        expect(refreshBtn.disabled).toBe(true);
        expect(refreshBtn.textContent).toContain(locale === "zh-CN" ? "刷新中..." : "Refreshing...");
        expect(refreshBtn.querySelector(".spin-icon")).toBeTruthy();

        await act(async () => {
          await vi.advanceTimersByTimeAsync(350);
        });

        expect(refreshBtn.getAttribute("data-refresh-state")).toBe("success");
        expect(refreshBtn.getAttribute("aria-busy")).toBe("false");
        expect(refreshBtn.disabled).toBe(false);
        expect(refreshBtn.textContent).toContain(locale === "zh-CN" ? "已刷新" : "Refreshed");
        expect(updatedAtEl.textContent).toContain(formatHealthTimestamp(1_700_000_500_000));
        expect(updatedAtEl.textContent).not.toContain("UTC");
        expect(updatedAtEl.classList.contains("is-just-refreshed")).toBe(true);

        await act(async () => {
          await vi.advanceTimersByTimeAsync(1850);
        });

        expect(refreshBtn.getAttribute("data-refresh-state")).toBe("idle");
        expect(refreshBtn.textContent).toContain(locale === "zh-CN" ? "刷新状态" : "Refresh");
        expect(updatedAtEl.classList.contains("is-just-refreshed")).toBe(false);
        unmount();
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it("shows error feedback without advancing timestamp when refresh returns false, throws, or gateway fails", async () => {
    const initialTs = 1_700_000_000_000;
    for (const mode of ["false", "throw"] as const) {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(1_700_000_500_000);
        const onRefresh = vi.fn(async () => {
          if (mode === "throw") {
            throw new Error("network down");
          }
          return false;
        });
        const { unmount } = render(
          <SystemHealthPanel
            open={true}
            onClose={() => {}}
            systemHealth={makeHealthySummary({ updatedTs: initialTs })}
            systemAnomalies={[]}
            instruments={INSTRUMENTS}
            locale="zh-CN"
            onRefresh={onRefresh}
          />,
        );

        const refreshBtn = screen.getByTestId("system-health-refresh") as HTMLButtonElement;
        const updatedAtEl = screen.getByTestId("system-health-updated-at");

        await act(async () => {
          fireEvent.click(refreshBtn);
          await Promise.resolve();
        });
        expect(refreshBtn.getAttribute("data-refresh-state")).toBe("refreshing");

        await act(async () => {
          await vi.advanceTimersByTimeAsync(350);
        });

        expect(refreshBtn.getAttribute("data-refresh-state")).toBe("error");
        expect(refreshBtn.disabled).toBe(false);
        expect(refreshBtn.textContent).toContain("刷新失败");
        expect(updatedAtEl.textContent).toContain(formatHealthTimestamp(initialTs));
        expect(updatedAtEl.textContent).not.toContain("UTC");

        await act(async () => {
          await vi.advanceTimersByTimeAsync(2650);
        });

        expect(refreshBtn.getAttribute("data-refresh-state")).toBe("idle");
        expect(refreshBtn.textContent).toContain("刷新状态");
        unmount();
      } finally {
        vi.useRealTimers();
      }
    }

    // Integrated App test: gatewayClient.getSystemHealth rejects on manual refresh
    const { client } = makeMockGatewayClient({
      initialSummary: makeHealthySummary({ updatedTs: initialTs }),
    });
    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="en"
        canMountWorkspace={() => false}
      />,
    );

    const trigger = await screen.findByTestId("statusbar-health-trigger");
    fireEvent.click(trigger);
    const refreshBtn = (await screen.findByTestId("system-health-refresh")) as HTMLButtonElement;
    const updatedAtEl = screen.getByTestId("system-health-updated-at");

    vi.mocked(client.getSystemHealth!).mockRejectedValueOnce(new Error("Gateway 503"));
    fireEvent.click(refreshBtn);

    await waitFor(() => {
      expect(refreshBtn.getAttribute("data-refresh-state")).toBe("error");
    });
    expect(refreshBtn.textContent).toContain("Refresh failed");
    expect(updatedAtEl.textContent).toContain(formatHealthTimestamp(initialTs));
    expect(updatedAtEl.textContent).not.toContain("UTC");
  });

  it("triggers OS test notification from SystemHealthPanel and shows actionable guidance on failure", async () => {
    const onTestOk = vi.fn(async () => ({ ok: true }));
    const { unmount } = render(
      <SystemHealthPanel
        open={true}
        onClose={() => {}}
        systemHealth={makeHealthySummary()}
        systemAnomalies={[]}
        instruments={INSTRUMENTS}
        locale="zh-CN"
        onTestNotification={onTestOk}
      />,
    );

    const testBtn = screen.getByTestId("system-health-test-notification") as HTMLButtonElement;
    expect(testBtn.textContent).toContain("测试通知");

    await act(async () => {
      fireEvent.click(testBtn);
      await Promise.resolve();
    });

    expect(onTestOk).toHaveBeenCalledTimes(1);
    expect(testBtn.getAttribute("data-notif-state")).toBe("sent");
    expect(testBtn.textContent).toContain("已发送");
    expect(screen.queryByTestId("system-health-test-notification-error")).toBeNull();
    unmount();

    const onTestFail = vi.fn(async () => ({ ok: false, error: "UNErrorDomain error 1" }));
    render(
      <SystemHealthPanel
        open={true}
        onClose={() => {}}
        systemHealth={makeHealthySummary()}
        systemAnomalies={[]}
        instruments={INSTRUMENTS}
        locale="zh-CN"
        onTestNotification={onTestFail}
      />,
    );

    const failBtn = screen.getByTestId("system-health-test-notification") as HTMLButtonElement;
    await act(async () => {
      fireEvent.click(failBtn);
      await Promise.resolve();
    });

    expect(onTestFail).toHaveBeenCalledTimes(1);
    expect(failBtn.getAttribute("data-notif-state")).toBe("error");
    expect(failBtn.textContent).toContain("发送失败");
    const errBanner = screen.getByTestId("system-health-test-notification-error");
    expect(errBanner.textContent).toContain("UNErrorDomain error 1");
    expect(errBanner.textContent).toContain("系统设置 → 通知");
  });

  it("formats system health timestamps in local timezone without UTC suffix and handles invalid inputs", () => {
    const ts = 1_700_000_000_000;
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, "0");
    const expected = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

    expect(formatHealthTimestamp(ts)).toBe(expected);
    expect(formatHealthTimestamp(ts)).not.toContain("UTC");
    expect(formatHealthTimestamp(0)).toBe("—");
    expect(formatHealthTimestamp(-1)).toBe("—");
    expect(formatHealthTimestamp(Number.NaN)).toBe("—");
  });

  it("shows foreground in-app toasts respecting domain config and opens SystemHealthPanel when clicking upstream pill", async () => {
    const { client, emitEvent } = makeMockGatewayClient();
    render(
      <App
        gatewayClient={client}
        initialKeepDaemonOnClose={false}
        initialLocale="zh-CN"
        canMountWorkspace={() => false}
      />,
    );

    // Click merged health/upstream pill -> opens SystemHealthPanel
    const healthPill = await screen.findByTestId("statusbar-health-trigger");
    fireEvent.click(healthPill);
    expect(await screen.findByTestId("system-health-panel")).toBeTruthy();
    fireEvent.click(screen.getByTestId("system-health-close"));

    // Emit live alert.triggered -> renders foreground toast in stack and closes on click
    act(() => {
      emitEvent({
        type: "alert.triggered",
        tsUtc: 1_700_000_100_000,
        trigger: {
          triggerId: "trg-fg-1",
          alertId: "al-fg-1",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1m",
          tsTriggered: 1_700_000_100_000,
          triggerPrice: assertDecimalStr("51000"),
          message: "FG Alert 51k",
          snapshotId: "snap-fg-1",
        },
      });
    });

    const toast = await screen.findByTestId("foreground-toast-trg-fg-1");
    expect(toast.textContent).toContain("51k");

    // Disable trading_alerts via notification.config_updated -> subsequent trigger must not show toast
    act(() => {
      emitEvent({
        type: "notification.config_updated",
        tsUtc: 1_700_000_101_000,
        desktop: {
          enabled: true,
          domains: { trading_alerts: "off", ai_updates: "on", system_health: "on" },
          minHealthSeverity: "error",
          distinctSounds: true,
          updatedTs: 1_700_000_101_000,
        },
      });
      emitEvent({
        type: "alert.triggered",
        tsUtc: 1_700_000_102_000,
        trigger: {
          triggerId: "trg-fg-off",
          alertId: "al-fg-1",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1m",
          tsTriggered: 1_700_000_102_000,
          triggerPrice: assertDecimalStr("52000"),
          message: "Suppressed 52k",
          snapshotId: "snap-fg-2",
        },
      });
    });

    expect(screen.queryByTestId("foreground-toast-trg-fg-off")).toBeNull();
    fireEvent.click(screen.getByTestId("foreground-toast-close-trg-fg-1"));
    expect(screen.queryByTestId("foreground-toast-trg-fg-1")).toBeNull();
  });
});
