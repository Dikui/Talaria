// @vitest-environment jsdom
/**
 * Unit & UI tests for 3-domain notification routing (`trading_alerts`, `ai_updates`,
 * `system_health`), DesktopRuntimeMonitor config synchronization, macOS distinct sounds,
 * and NotificationSettingsModal receiver CRUD + test flows.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_DESKTOP_NOTIFICATION_CONFIG,
  assertDecimalStr,
  type CoreEvent,
  type NotificationRoutingState,
  type SystemAnomalyRecord,
  type UpsertNotificationReceiverInput,
  type WebhookNotificationReceiver,
} from "@talaria/types";
import {
  DESKTOP_DOMAIN_SOUNDS,
  DesktopRuntimeMonitor,
  buildDesktopNotificationPayload,
  createNotificationDedupState,
  type WebSocketLike,
} from "../src/electron/desktop-monitor.js";
import { NotificationSettingsModal } from "../src/renderer/components/NotificationSettingsModal.js";
import type { TalariaGatewayClient } from "../src/renderer/lib/gateway-client.js";
import type { TalariaBridge } from "../src/shared/bridge.js";

afterEach(() => {
  cleanup();
  delete (window as { talariaBridge?: TalariaBridge }).talariaBridge;
});

function makeAnomaly(
  severity: SystemAnomalyRecord["severity"],
  fingerprint = `fp-${severity}`,
): SystemAnomalyRecord {
  return {
    anomalyId: `anom-${severity}`,
    fingerprint,
    code: "EXCHANGE_STALE",
    category: "data_freshness",
    severity,
    status: "active",
    sourceLayer: "data-foundation",
    message: "Feed stale > 10s",
    venue: "BINANCE",
    occurrenceCount: 1,
    firstSeenTs: 1_700_000_000_000,
    lastSeenTs: 1_700_000_000_000,
  };
}

function makeAlertTriggeredEvent(triggerId = "trg-1"): CoreEvent {
  return {
    type: "alert.triggered",
    tsUtc: 1_700_000_001_000,
    trigger: {
      triggerId,
      alertId: "al-1",
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      tsTriggered: 1_700_000_001_000,
      triggerPrice: assertDecimalStr("50000.0"),
      message: "Price crossed 50k",
      snapshotId: "snap-1",
    },
  };
}

function makeAiOverlayEvent(overlayId = "ov-ai-1"): CoreEvent {
  return {
    type: "overlay.updated",
    tsUtc: 1_700_000_002_000,
    overlay: {
      overlayId,
      instrumentId: "BINANCE:BTC-USDT-PERP",
      timeframe: "1m",
      source: "AI",
      kind: "key_level",
      title: "AI Key Support",
      geometry: { kind: "key_level", price: assertDecimalStr("49000.0"), startTs: 1_700_000_002_000 },
      lineage: [],
      active: true,
      snapshotId: "snap-1",
      createdTs: 1_700_000_002_000,
      updatedTs: 1_700_000_002_000,
    },
  };
}

describe("3-domain desktop notification routing", () => {
  it("applies on/silent/off, master toggle, distinct macOS sounds, minHealthSeverity, and mode transitions", () => {
    const dedup = createNotificationDedupState();

    // Default config: all 3 domains on with distinct sounds
    const alertPayload = buildDesktopNotificationPayload(
      makeAlertTriggeredEvent("trg-a"),
      "zh-CN",
      dedup,
    );
    expect(alertPayload).toMatchObject({
      domain: "trading_alerts",
      silent: false,
      sound: DESKTOP_DOMAIN_SOUNDS.trading_alerts,
    });

    const aiPayload = buildDesktopNotificationPayload(
      makeAiOverlayEvent("ov-a"),
      "zh-CN",
      dedup,
      {
        config: {
          ...DEFAULT_DESKTOP_NOTIFICATION_CONFIG,
          domains: { ...DEFAULT_DESKTOP_NOTIFICATION_CONFIG.domains, ai_updates: "silent" },
        },
      },
    );
    expect(aiPayload).toMatchObject({
      domain: "ai_updates",
      silent: true,
    });
    expect(aiPayload?.sound).toBeUndefined();

    // Off suppresses event
    const offPayload = buildDesktopNotificationPayload(
      makeAlertTriggeredEvent("trg-off"),
      "en",
      dedup,
      {
        config: {
          ...DEFAULT_DESKTOP_NOTIFICATION_CONFIG,
          domains: { ...DEFAULT_DESKTOP_NOTIFICATION_CONFIG.domains, trading_alerts: "off" },
        },
      },
    );
    expect(offPayload).toBeNull();

    // Master disabled suppresses all
    const disabledPayload = buildDesktopNotificationPayload(
      makeAlertTriggeredEvent("trg-disabled"),
      "en",
      dedup,
      {
        config: {
          ...DEFAULT_DESKTOP_NOTIFICATION_CONFIG,
          enabled: false,
        },
      },
    );
    expect(disabledPayload).toBeNull();

    // Warn anomaly ignored at default error minHealthSeverity, emitted when lowered to warn
    const warnSkipped = buildDesktopNotificationPayload(
      {
        type: "system.anomaly",
        tsUtc: 1_700_000_003_000,
        action: "opened",
        anomaly: makeAnomaly("warn"),
      },
      "en",
      dedup,
    );
    expect(warnSkipped).toBeNull();

    const warnEmitted = buildDesktopNotificationPayload(
      {
        type: "system.anomaly",
        tsUtc: 1_700_000_004_000,
        action: "opened",
        anomaly: makeAnomaly("warn", "fp-warn-2"),
      },
      "zh-CN",
      dedup,
      {
        config: {
          ...DEFAULT_DESKTOP_NOTIFICATION_CONFIG,
          minHealthSeverity: "warn",
        },
      },
    );
    expect(warnEmitted).toMatchObject({
      domain: "system_health",
      silent: false,
      sound: DESKTOP_DOMAIN_SOUNDS.system_health,
    });

    // Latching stop enters LATCHED_STOP -> critical system_health notification
    const latchPayload = buildDesktopNotificationPayload(
      {
        type: "system.mode_changed",
        tsUtc: 1_700_000_005_000,
        previousMode: "ACTIVE",
        nextMode: "LATCHED_STOP",
        actorId: "HUMAN",
        reason: "Emergency stop",
      },
      "en",
      dedup,
    );
    expect(latchPayload).toMatchObject({
      domain: "system_health",
      silent: false,
      sound: DESKTOP_DOMAIN_SOUNDS.system_health,
      target: {
        kind: "system_mode_changed",
        panel: "system_health",
      },
    });
  });

  it("syncs DesktopRuntimeMonitor config from HTTP pollNow and live notification.config_updated events", async () => {
    const shown: Array<{
      readonly domain?: string;
      readonly title: string;
      readonly silent?: boolean;
      readonly sound?: string;
    }> = [];
    const mockWs: WebSocketLike = {
      addEventListener: () => {},
      close: () => {},
    };

    const monitor = new DesktopRuntimeMonitor({
      getConnection: () => ({
        baseUrl: "http://127.0.0.1:49999",
        wsUrl: "ws://127.0.0.1:49999/ws/events",
        humanToken: "tok-1",
      }),
      getLocale: () => "zh-CN",
      getWindow: () => ({ isVisible: () => false }),
      showNotification: (payload) => {
        shown.push({
          domain: payload.domain,
          title: payload.title,
          silent: payload.silent,
          sound: payload.sound,
        });
      },
      onNotificationClick: () => {},
      onStateUpdate: () => {},
      onDaemonHealthLost: () => {},
      createWebSocket: () => mockWs,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (url.includes("/api/notifications/config")) {
          return new Response(
            JSON.stringify({
              desktop: {
                enabled: true,
                domains: {
                  trading_alerts: "silent",
                  ai_updates: "off",
                  system_health: "on",
                },
                minHealthSeverity: "error",
                distinctSounds: true,
                updatedTs: 100,
              },
              receivers: [],
              deliveries: [],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify([]), { status: 200 });
      },
    });

    await monitor.pollNow();
    expect(monitor.getNotificationConfig().domains).toEqual({
      trading_alerts: "silent",
      ai_updates: "off",
      system_health: "on",
    });

    monitor.handleCoreEvent(makeAlertTriggeredEvent("trg-poll-1"));
    monitor.handleCoreEvent(makeAiOverlayEvent("ov-poll-1"));
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({
      domain: "trading_alerts",
      silent: true,
      sound: undefined,
    });

    // Live WS update turns ai_updates back on
    monitor.handleCoreEvent({
      type: "notification.config_updated",
      tsUtc: 200,
      desktop: {
        enabled: true,
        domains: {
          trading_alerts: "silent",
          ai_updates: "on",
          system_health: "on",
        },
        minHealthSeverity: "error",
        distinctSounds: true,
        updatedTs: 200,
      },
    });
    monitor.handleCoreEvent(makeAiOverlayEvent("ov-poll-2"));
    expect(shown).toHaveLength(2);
    expect(shown[1]).toMatchObject({
      domain: "ai_updates",
      silent: false,
      sound: "Pop",
    });
    monitor.stop();
  });

  it("manages desktop tri-state modes and independent webhook receiver subscriptions in NotificationSettingsModal", async () => {
    let serverState: NotificationRoutingState = {
      desktop: { ...DEFAULT_DESKTOP_NOTIFICATION_CONFIG },
      receivers: [],
      deliveries: [],
    };
    const sendTestSpy = vi.fn(async () => ({ ok: true }));
    (window as { talariaBridge?: TalariaBridge }).talariaBridge = {
      getConnectionConfig: async () => ({
        baseUrl: "http://127.0.0.1:47821",
        wsUrl: "ws://127.0.0.1:47821/ws/events",
        humanToken: "tok-1",
      }),
      setKeepDaemonOnClose: async () => {},
      sendTestNotification: sendTestSpy,
    };

    const gatewayClient = {
      getNotificationConfig: vi.fn(async () => serverState),
      updateDesktopNotificationConfig: vi.fn(async (patch) => {
        serverState = {
          ...serverState,
          desktop: {
            ...serverState.desktop,
            ...patch,
            domains: {
              ...serverState.desktop.domains,
              ...(patch.domains ?? {}),
            },
            updatedTs: Date.now(),
          },
        };
        return serverState;
      }),
      createNotificationReceiver: vi.fn(async (input: UpsertNotificationReceiverInput) => {
        const created: WebhookNotificationReceiver = {
          receiverId: "nrx-1",
          name: input.name,
          enabled: input.enabled,
          targetUrl: input.targetUrl,
          domains: [...input.domains],
          minHealthSeverity: input.minHealthSeverity ?? "error",
          timeoutMs: input.timeoutMs ?? 5000,
          createdTs: 1_700_000_000_000,
          updatedTs: 1_700_000_000_000,
        };
        serverState = {
          ...serverState,
          receivers: [...serverState.receivers, created],
        };
        return serverState;
      }),
      testNotificationReceiver: vi.fn(async (receiverId, input) => {
        const rx = serverState.receivers.find((r) => r.receiverId === receiverId)!;
        const delivery = {
          deliveryId: "nwd-1",
          receiverId,
          receiverName: rx.name,
          domain: input?.domain ?? rx.domains[0] ?? "system_health",
          eventType: "notification.test",
          targetUrl: rx.targetUrl,
          status: "DELIVERED" as const,
          statusCode: 200,
          attemptedTs: 1_700_000_001_000,
          durationMs: 12,
        };
        serverState = {
          ...serverState,
          deliveries: [delivery, ...serverState.deliveries],
        };
        return { delivery, state: serverState };
      }),
      deleteNotificationReceiver: vi.fn(async (receiverId) => {
        serverState = {
          ...serverState,
          receivers: serverState.receivers.filter((r) => r.receiverId !== receiverId),
        };
        return serverState;
      }),
    } as unknown as TalariaGatewayClient;

    render(
      <NotificationSettingsModal
        open={true}
        onClose={() => {}}
        gatewayClient={gatewayClient}
        locale="zh-CN"
      />,
    );

    await waitFor(() => expect(gatewayClient.getNotificationConfig).toHaveBeenCalledTimes(1));

    // Switch ai_updates desktop mode to silent
    fireEvent.click(screen.getByTestId("desktop-domain-ai_updates-silent"));
    await waitFor(() =>
      expect(gatewayClient.updateDesktopNotificationConfig).toHaveBeenCalledWith({
        domains: { ai_updates: "silent" },
      }),
    );

    // Trigger per-domain desktop test notification
    fireEvent.click(screen.getByTestId("desktop-domain-trading_alerts-test"));
    await waitFor(() => expect(sendTestSpy).toHaveBeenCalledWith("trading_alerts"));

    // Create new webhook receiver subscribed only to system_health
    fireEvent.click(screen.getByTestId("notification-add-receiver-btn"));
    fireEvent.change(screen.getByTestId("receiver-form-name"), {
      target: { value: "飞书运维群" },
    });
    fireEvent.change(screen.getByTestId("receiver-form-url"), {
      target: { value: "https://hooks.example.test/ops" },
    });
    // Default form checks trading_alerts -> uncheck trading_alerts and check system_health
    fireEvent.click(screen.getByTestId("receiver-domain-trading_alerts"));
    fireEvent.click(screen.getByTestId("receiver-domain-system_health"));
    fireEvent.click(screen.getByTestId("receiver-form-save"));

    await waitFor(() => expect(screen.getByTestId("notification-receiver-card-nrx-1")).toBeTruthy());

    // Test delivery
    fireEvent.click(screen.getByTestId("receiver-test-nrx-1"));
    await waitFor(() =>
      expect(screen.getByTestId("notification-deliveries-list").textContent).toContain("飞书运维群"),
    );

    // Delete receiver
    fireEvent.click(screen.getByTestId("receiver-delete-nrx-1"));
    await waitFor(() => expect(screen.getByTestId("notification-receivers-empty")).toBeTruthy());
  });
});
