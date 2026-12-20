// @vitest-environment jsdom
/**
 * Tests for macOS frameless titlebar inset class wiring, fullscreen transitions,
 * and renderer-to-Electron theme synchronization.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type ChartOverlay,
  type Instrument,
  type VenueDescriptor,
} from "@talaria/types";
import { App } from "../src/renderer/App.js";
import type { TalariaGatewayClient } from "../src/renderer/lib/gateway-client.js";
import type { TalariaBridge } from "../src/shared/bridge.js";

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
  delete document.documentElement.dataset.workbenchTheme;
  document.documentElement.style.colorScheme = "";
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
      humanToken: "tok-h",
      keepDaemonOnClose: true,
    }),
    updateConfig: vi.fn(),
    listVenues: vi.fn(async () => VENUES),
    listVenueCapabilities: vi.fn(async () => []),
    discoverVenueInstruments: vi.fn(async () => INSTRUMENTS),
    selectVenueInstrument: vi.fn(async () => INSTRUMENTS[0]!),
    listInstruments: vi.fn(async () => INSTRUMENTS),
    queryBars: vi.fn(async (instrumentId: string, timeframe) => ({
      instrument: INSTRUMENTS[0]!,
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

describe("workbench window chrome", () => {
  it("omits has-macos-titlebar-inset when macosTitleBarInset is absent or false", async () => {
    const { container } = render(
      <App
        gatewayClient={makeMockGatewayClient()}
        initialLocale="en"
        canMountWorkspace={() => false}
      />,
    );

    await screen.findByTestId("header-settings-btn");
    const shell = container.querySelector(".workbench-shell");
    expect(shell).not.toBeNull();
    expect(shell?.classList.contains("has-macos-titlebar-inset")).toBe(false);
    expect(document.documentElement.dataset.workbenchTheme).toBe("dark");
    expect(document.documentElement.style.colorScheme).toBe("dark");
  });

  it("applies macOS inset class, tracks fullscreen changes, and syncs theme changes over IPC", async () => {
    let fullScreenListener: ((isFullScreen: boolean) => void) | undefined;
    const setTheme = vi.fn(async () => {});
    const isFullScreen = vi.fn(async () => false);
    const onFullScreenChanged = vi.fn((listener: (isFullScreen: boolean) => void) => {
      fullScreenListener = listener;
      return () => {
        fullScreenListener = undefined;
      };
    });

    (window as { talariaBridge?: TalariaBridge }).talariaBridge = {
      macosTitleBarInset: true,
      getConnectionConfig: vi.fn(async () => ({
        baseUrl: "http://127.0.0.1:47821",
        wsUrl: "ws://127.0.0.1:47821/ws/events",
        humanToken: "tok-h",
      })),
      setKeepDaemonOnClose: vi.fn(async () => {}),
      setTheme,
      isFullScreen,
      onFullScreenChanged,
    };

    const { container } = render(
      <App
        gatewayClient={makeMockGatewayClient()}
        initialLocale="en"
        canMountWorkspace={() => false}
      />,
    );

    const settingsBtn = await screen.findByTestId("header-settings-btn");
    const shell = container.querySelector(".workbench-shell")!;

    expect(shell.classList.contains("has-macos-titlebar-inset")).toBe(true);
    expect(shell.classList.contains("is-window-fullscreen")).toBe(false);
    expect(isFullScreen).toHaveBeenCalledTimes(1);
    expect(onFullScreenChanged).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      expect(setTheme).toHaveBeenCalledWith("dark");
    });
    expect(document.documentElement.dataset.workbenchTheme).toBe("dark");
    expect(document.documentElement.style.colorScheme).toBe("dark");

    act(() => {
      fullScreenListener?.(true);
    });
    expect(shell.classList.contains("is-window-fullscreen")).toBe(true);

    act(() => {
      fullScreenListener?.(false);
    });
    expect(shell.classList.contains("is-window-fullscreen")).toBe(false);

    fireEvent.click(settingsBtn);
    fireEvent.click(screen.getByTestId("settings-theme-btn"));
    await waitFor(() => {
      expect(setTheme).toHaveBeenCalledWith("light");
    });
    expect(document.documentElement.dataset.workbenchTheme).toBe("light");
    expect(document.documentElement.style.colorScheme).toBe("light");
  });
});
