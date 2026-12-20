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
  NOOP_HEALTH_READER,
  assertDecimalStr,
  type CoreEvent,
  type NotificationRoutingState,
  type SystemAnomalyRecord,
  type UpsertNotificationReceiverInput,
  type WebhookNotificationReceiver,
} from "@talaria/types";
import {
  DEFAULT_ANOMALY_NOTIFICATION_COOLDOWN_MS,
  DESKTOP_DOMAIN_SOUNDS,
  DesktopRuntimeMonitor,
  MAX_DESKTOP_SEEN_IDS,
  buildDesktopNotificationPayload,
  createNotificationDedupState,
  type WebSocketLike,
} from "../src/electron/desktop-monitor.js";
import { AlertsAuditPanel } from "../src/renderer/components/AlertsAuditPanel.js";
import { NotificationSettingsModal } from "../src/renderer/components/NotificationSettingsModal.js";
import { SystemHealthPanel } from "../src/renderer/components/SystemHealthPanel.js";
import { WorkbenchContext, type WorkbenchContextValue } from "../src/renderer/context/WorkbenchContext.js";
import type { TalariaGatewayClient } from "../src/renderer/lib/gateway-client.js";
import { getWorkbenchMessages } from "../src/renderer/lib/i18n.js";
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

  it("formats AI overlay notifications cleanly when timeframe is omitted", () => {
    const dedup = createNotificationDedupState();
    const eventWithoutTf = (overlayId: string): CoreEvent => ({
      type: "overlay.updated",
      tsUtc: 1_700_000_002_000,
      overlay: {
        overlayId,
        instrumentId: "BINANCE:BTC-USDT-PERP",
        source: "AI",
        kind: "key_level",
        title: "AI Universal Level",
        geometry: { kind: "key_level", price: assertDecimalStr("49000.0"), startTs: 1_700_000_002_000 },
        lineage: [],
        active: true,
        snapshotId: "snap-1",
        createdTs: 1_700_000_002_000,
        updatedTs: 1_700_000_002_000,
      },
    });

    const zhPayload = buildDesktopNotificationPayload(
      eventWithoutTf("ov-ai-notf-zh"),
      "zh-CN",
      dedup,
    );
    expect(zhPayload).not.toBeNull();
    expect(zhPayload?.body).toContain("全周期");
    expect(zhPayload?.body).not.toContain("undefined");
    expect(zhPayload?.target.timeframe).toBeUndefined();
    expect("timeframe" in zhPayload!.target).toBe(false);

    const enPayload = buildDesktopNotificationPayload(
      eventWithoutTf("ov-ai-notf-en"),
      "en",
      dedup,
    );
    expect(enPayload).not.toBeNull();
    expect(enPayload?.body).toContain("All TF");
    expect(enPayload?.body).not.toContain("undefined");
    expect(enPayload?.target.timeframe).toBeUndefined();
    expect("timeframe" in enPayload!.target).toBe(false);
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
          receiverId: `nrx-${serverState.receivers.length + 1}`,
          name: input.name,
          enabled: input.enabled,
          format: input.format ?? "generic",
          targetUrl: input.targetUrl,
          ...(input.chatId ? { chatId: input.chatId } : {}),
          domains: [...input.domains],
          minHealthSeverity: input.minHealthSeverity ?? "error",
          notifyOnResolved: input.notifyOnResolved ?? false,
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

  it("bypasses anomaly cooldown on severity escalation, bounds dedup sets, and notifies AI completed wakeup + AI plugin save", async () => {
    const dedup = createNotificationDedupState();
    const fp = "EXCHANGE_STALE|BINANCE|BTC-USDT-PERP||";
    const t0 = 1_700_000_000_000;

    // 1. Initial warn notifies when minHealthSeverity=warn
    const cfgWarn = {
      ...DEFAULT_DESKTOP_NOTIFICATION_CONFIG,
      minHealthSeverity: "warn" as const,
    };
    const p1 = buildDesktopNotificationPayload(
      {
        type: "system.anomaly",
        tsUtc: t0,
        action: "opened",
        anomaly: makeAnomaly("warn", fp),
      },
      "en",
      dedup,
      { nowTs: t0, config: cfgWarn },
    );
    expect(p1?.domain).toBe("system_health");

    // 2. Severity escalation warn -> critical within cooldown bypasses cooldown immediately!
    const p2 = buildDesktopNotificationPayload(
      {
        type: "system.anomaly",
        tsUtc: t0 + 15_000,
        action: "updated",
        anomaly: { ...makeAnomaly("critical", fp), occurrenceCount: 2 },
      },
      "en",
      dedup,
      {
        nowTs: t0 + 15_000,
        anomalyCooldownMs: DEFAULT_ANOMALY_NOTIFICATION_COOLDOWN_MS,
        config: cfgWarn,
      },
    );
    expect(p2?.domain).toBe("system_health");
    expect(p2?.title).toContain("CRITICAL");

    // 3. Same-severity repeat within cooldown is still suppressed
    const p3 = buildDesktopNotificationPayload(
      {
        type: "system.anomaly",
        tsUtc: t0 + 30_000,
        action: "updated",
        anomaly: { ...makeAnomaly("critical", fp), occurrenceCount: 3 },
      },
      "en",
      dedup,
      {
        nowTs: t0 + 30_000,
        anomalyCooldownMs: DEFAULT_ANOMALY_NOTIFICATION_COOLDOWN_MS,
        config: cfgWarn,
      },
    );
    expect(p3).toBeNull();

    // 4. Bounded dedup eviction keeps triggerIds <= MAX_DESKTOP_SEEN_IDS
    for (let i = 0; i < MAX_DESKTOP_SEEN_IDS + 25; i += 1) {
      buildDesktopNotificationPayload(makeAlertTriggeredEvent(`trg-bound-${i}`), "en", dedup);
    }
    expect(dedup.triggerIds.size).toBe(MAX_DESKTOP_SEEN_IDS);

    // 5. DesktopRuntimeMonitor handles COMPLETED wakeup + AI plugin.reloaded into ai_updates
    const shown: Array<{ domain?: string; title: string; body: string }> = [];
    let sock: (WebSocketLike & { emit: (e: CoreEvent) => void }) | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const u = String(input);
        if (u.endsWith("/health")) return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
        if (u.includes("/api/notifications/config")) {
          return new Response(JSON.stringify({ desktop: DEFAULT_DESKTOP_NOTIFICATION_CONFIG }), {
            status: 200,
          });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }),
    );
    const monitor = new DesktopRuntimeMonitor({
      getConnection: () => ({
        baseUrl: "http://127.0.0.1:47821",
        wsUrl: "ws://127.0.0.1:47821/ws/events",
        humanToken: "tok",
      }),
      getLocale: () => "zh-CN",
      getWindow: () => ({ isVisible: () => true, isFocused: () => false, isDestroyed: () => false }),
      showNotification: (payload) => {
        shown.push({ domain: payload.domain, title: payload.title, body: payload.body });
      },
      onNotificationClick: () => {},
      onStateUpdate: () => {},
      onDaemonHealthLost: () => {},
      createWebSocket: () => {
        const msgListeners: Array<(e: { readonly data: unknown }) => void> = [];
        sock = {
          addEventListener: (t, l) => {
            if (t === "message") msgListeners.push(l as (e: { readonly data: unknown }) => void);
          },
          close: () => {},
          emit: (event) => {
            const data = JSON.stringify(event);
            for (const l of msgListeners) l({ data });
          },
        };
        return sock;
      },
    });
    monitor.start();
    await new Promise((r) => setTimeout(r, 0));

    sock!.emit({
      type: "wakeup.updated",
      tsUtc: 1_700_000_010_000,
      wakeup: {
        wakeupId: "wk-1",
        source: "HUMAN",
        instrumentId: "BINANCE:BTC-USDT-PERP",
        timeframe: "1m",
        snapshotId: "snap-1",
        cutoffTs: 1_700_000_000_000,
        analysisMode: "LIVE",
        anchor: {
          kind: "single_bar",
          startTs: 1_700_000_000_000,
          endTs: 1_700_000_000_000,
          barCount: 1,
          label: "BTC 1m bar",
        },
        status: "COMPLETED",
        resultSummary: "Resistance break confirmed",
        createdTs: 1_700_000_000_000,
        updatedTs: 1_700_000_010_000,
        completedTs: 1_700_000_010_000,
      },
    });
    sock!.emit({
      type: "plugin.reloaded",
      tsUtc: 1_700_000_011_000,
      loaded: ["user.ai-rsi"],
      removed: [],
      builtinCount: 5,
      userCount: 1,
      origin: "AI",
      savedPluginId: "user.ai-rsi",
      savedPluginDisplayName: "AI Divergence RSI",
    });

    expect(shown.some((s) => s.domain === "ai_updates" && s.title.includes("AI 协同已完成"))).toBe(true);
    expect(shown.some((s) => s.domain === "ai_updates" && s.title.includes("AI Divergence RSI"))).toBe(true);
    monitor.stop();
  });

  it("supports format presets, Telegram chatId validation, notifyOnResolved, forced test hint, and non-leaking Escape", async () => {
    let serverState: NotificationRoutingState = {
      desktop: {
        ...DEFAULT_DESKTOP_NOTIFICATION_CONFIG,
        domains: { ...DEFAULT_DESKTOP_NOTIFICATION_CONFIG.domains, trading_alerts: "off" },
      },
      receivers: [],
      deliveries: [],
    };
    const sendTestSpy = vi.fn(async () => ({ ok: true, forcedWhileDisabled: true }));
    (window as { talariaBridge?: TalariaBridge }).talariaBridge = {
      getConnectionConfig: async () => ({
        baseUrl: "http://127.0.0.1:47821",
        wsUrl: "ws://127.0.0.1:47821/ws/events",
        humanToken: "tok-1",
      }),
      setKeepDaemonOnClose: async () => {},
      sendTestNotification: sendTestSpy,
    };

    const createSpy = vi.fn(async (input: UpsertNotificationReceiverInput) => {
      const created: WebhookNotificationReceiver = {
        receiverId: `nrx-${serverState.receivers.length + 1}`,
        name: input.name,
        enabled: input.enabled,
        format: input.format ?? "generic",
        targetUrl: input.targetUrl,
        ...(input.chatId ? { chatId: input.chatId } : {}),
        domains: [...input.domains],
        minHealthSeverity: input.minHealthSeverity ?? "error",
        notifyOnResolved: input.notifyOnResolved ?? false,
        timeoutMs: input.timeoutMs ?? 5000,
        createdTs: 1_700_000_000_000,
        updatedTs: 1_700_000_000_000,
      };
      serverState = { ...serverState, receivers: [...serverState.receivers, created] };
      return serverState;
    });

    const gatewayClient = {
      getNotificationConfig: vi.fn(async () => serverState),
      createNotificationReceiver: createSpy,
    } as unknown as TalariaGatewayClient;

    const onCloseHealth = vi.fn();
    const onCloseNotif = vi.fn();

    render(
      <>
        <SystemHealthPanel
          open={true}
          onClose={onCloseHealth}
          systemHealth={NOOP_HEALTH_READER.getSummary()}
          systemAnomalies={[]}
          instruments={[]}
          locale="zh-CN"
        />
        <NotificationSettingsModal
          open={true}
          onClose={onCloseNotif}
          gatewayClient={gatewayClient}
          locale="zh-CN"
        />
      </>,
    );

    await waitFor(() => expect(gatewayClient.getNotificationConfig).toHaveBeenCalledTimes(1));

    // Off-state test shows forced OS permission hint
    fireEvent.click(screen.getByTestId("desktop-domain-trading_alerts-test"));
    await waitFor(() =>
      expect(screen.getByTestId("desktop-domain-trading_alerts-forced-hint")).toBeTruthy(),
    );

    // Telegram requires chatId; once provided + notifyOnResolved checked, saves with expected payload
    fireEvent.click(screen.getByTestId("notification-add-receiver-btn"));
    fireEvent.change(screen.getByTestId("receiver-form-name"), { target: { value: "TG Ops" } });
    fireEvent.change(screen.getByTestId("receiver-form-format"), { target: { value: "telegram" } });
    fireEvent.change(screen.getByTestId("receiver-form-url"), {
      target: { value: "https://api.telegram.org/botabc/sendMessage" },
    });
    fireEvent.click(screen.getByTestId("receiver-form-save"));
    expect(screen.getByTestId("notification-receiver-form").textContent).toContain("会话 ID");

    fireEvent.change(screen.getByTestId("receiver-form-chat-id"), { target: { value: "-10042" } });
    fireEvent.click(screen.getByTestId("receiver-domain-system_health"));
    fireEvent.click(screen.getByTestId("receiver-form-notify-resolved"));
    fireEvent.click(screen.getByTestId("receiver-form-save"));

    await waitFor(() => expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({
      format: "telegram",
      chatId: "-10042",
      notifyOnResolved: true,
    })));
    expect(screen.getByTestId("notification-receiver-card-nrx-1").textContent).toContain("Telegram 机器人");
    expect(screen.getByTestId("notification-receiver-card-nrx-1").textContent).toContain("恢复通知");

    // Escape closes NotificationSettingsModal ONLY, NOT underlying SystemHealthPanel!
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCloseNotif).toHaveBeenCalledTimes(1);
    expect(onCloseHealth).not.toHaveBeenCalled();
  });

  it("displays auto-paused health banner and per-rule badge in AlertsAuditPanel", () => {
    const openHealthSpy = vi.fn();
    const ctxValue: WorkbenchContextValue = {
      instrumentId: "BINANCE:BTC-USDT-PERP",
      activeInstrument: null,
      activeVenue: "binance",
      timeframe: "1m",
      venues: [],
      venueCapabilities: [],
      instruments: [],
      theme: "dark",
      locale: "zh-CN",
      messages: getWorkbenchMessages("zh-CN"),
      wsStatus: "connected",
      systemMode: "ANALYSIS_ONLY",
      systemHealth: NOOP_HEALTH_READER.getSummary(),
      systemAnomalies: [
        {
          ...makeAnomaly("error", "fp-btc"),
          instrumentId: "BINANCE:BTC-USDT-PERP",
        },
      ],
      keepDaemonOnClose: false,
      loading: false,
      errorBanner: null,
      bars: [],
      seriesByPlugin: {},
      seriesMetaByPlugin: {},
      latestDerivatives: {},
      pinnedCollectors: [],
      feedStatuses: [],
      downloadJobs: [],
      localDatasets: [],
      viewingCacheStats: null,
      overlays: [],
      filteredOverlays: [],
      activeSources: ["HUMAN", "SCRIPT", "AI"],
      activeKindGroups: ["KEY_LEVEL", "MARKET_STRUCTURE", "TRENDLINE", "CHANNEL", "ANNOTATION", "DRAWING"],
      plugins: [],
      drafts: [],
      alerts: [
        {
          alertId: "al-btc-1",
          instrumentId: "BINANCE:BTC-USDT-PERP",
          timeframe: "1m",
          name: "BTC Break",
          source: "HUMAN",
          status: "active",
          condition: { kind: "price_cross_above", threshold: assertDecimalStr("50000") },
          enabled: true,
          cooldownMs: 60_000,
          createdTs: 1_700_000_000_000,
          updatedTs: 1_700_000_000_000,
        },
      ],
      triggers: [],
      audits: [],
      inspectedSnapshot: null,
      setInstrumentId: () => {},
      setTimeframe: () => {},
      discoverVenueInstruments: async () => [],
      selectInstrumentFromVenue: async () => {},
      setLocale: () => {},
      toggleLocale: () => {},
      toggleTheme: () => {},
      toggleKeepDaemonOnClose: async () => {},
      toggleSourceFilter: () => {},
      toggleKindGroupFilter: () => {},
      togglePlugin: async () => {},
      addHumanKeyLevel: async () => {},
      editOverlayAsHuman: async () => {},
      reviewDraft: async () => {},
      createAlertRule: async () => {},
      disableAlertRule: async () => {},
      inspectSnapshot: async () => {},
      clearInspectedSnapshot: () => {},
      triggerLatchingStop: async () => ({ ok: true as const, mode: "LATCHED_STOP" as const }),
      releaseLatchingStop: async () => ({ ok: true as const, mode: "ANALYSIS_ONLY" as const }),
      openDownloadsModal: () => {},
      enqueueDownloadJob: async () => ({} as never),
      controlDownloadJob: async () => {},
      refreshLocalDatasets: async () => {},
      syncLocalDatasets: async () => ({} as never),
      togglePinnedCollector: async () => {},
      refreshAll: async () => {},
      setSystemHealthPanelOpen: openHealthSpy,
    };

    render(
      <WorkbenchContext.Provider value={ctxValue}>
        <AlertsAuditPanel section="alerts" />
      </WorkbenchContext.Provider>,
    );

    const banner = screen.getByTestId("alerts-health-paused-banner");
    expect(banner.textContent).toContain("BINANCE:BTC-USDT-PERP");
    expect(screen.getByTestId("alert-health-paused-badge-al-btc-1")).toBeTruthy();

    fireEvent.click(screen.getByTestId("alerts-health-paused-open-health"));
    expect(openHealthSpy).toHaveBeenCalledWith(true);
  });

  it("maps single-hit and multi-hit watchlist_alert.triggered events in zh-CN and en with batch dedup", () => {
    const dedup = createNotificationDedupState();
    const singleEvent: CoreEvent = {
      type: "watchlist_alert.triggered",
      tsUtc: 1_700_000_010_000,
      batch: {
        batchId: "wbatch-1",
        watchlistAlertId: "walert-1",
        watchlistAlertName: "Breakout",
        target: { kind: "watchlist", watchlistId: "wl-1" },
        timeframe: "15m",
        source: "HUMAN",
        windowStartedTs: 1_700_000_000_000,
        windowEndedTs: 1_700_000_010_000,
        suppressedCount: 2,
        summaryMessage: "BINANCE:BTC-USDT-PERP: Price crossed above 100 (2 suppressed)",
        hits: [
          {
            triggerId: "wtrig-1",
            instrumentId: "BINANCE:BTC-USDT-PERP",
            snapshotId: "snap-1",
            triggerPrice: assertDecimalStr("101"),
            tsTriggered: 1_700_000_001_000,
            message: "Price crossed above 100",
          },
        ],
      },
    };
    const zhSingle = buildDesktopNotificationPayload(singleEvent, "zh-CN", dedup);
    expect(zhSingle?.domain).toBe("trading_alerts");
    expect(zhSingle?.title).toContain("BINANCE:BTC-USDT-PERP");
    expect(zhSingle?.body).toContain("已抑制 2 次");
    expect(buildDesktopNotificationPayload(singleEvent, "zh-CN", dedup)).toBeNull();

    const multiEvent: CoreEvent = {
      type: "watchlist_alert.triggered",
      tsUtc: 1_700_000_020_000,
      batch: {
        batchId: "wbatch-2",
        watchlistAlertId: "walert-1",
        watchlistAlertName: "Breakout",
        target: { kind: "dynamic_candidate_pool" },
        timeframe: "15m",
        source: "HUMAN",
        windowStartedTs: 1_700_000_010_000,
        windowEndedTs: 1_700_000_020_000,
        suppressedCount: 3,
        summaryMessage: "Breakout matched 2 instruments",
        hits: [
          {
            triggerId: "wtrig-2",
            instrumentId: "BINANCE:BTC-USDT-PERP",
            snapshotId: "snap-2",
            triggerPrice: assertDecimalStr("101"),
            tsTriggered: 1_700_000_011_000,
            message: "Price crossed above 100",
          },
          {
            triggerId: "wtrig-3",
            instrumentId: "OKX:SOL-USDT-PERP",
            snapshotId: "snap-3",
            triggerPrice: assertDecimalStr("201"),
            tsTriggered: 1_700_000_013_000,
            message: "Price crossed above 100",
          },
        ],
      },
    };
    const enMulti = buildDesktopNotificationPayload(multiEvent, "en", dedup);
    expect(enMulti?.domain).toBe("trading_alerts");
    expect(enMulti?.title).toContain("2 symbols");
    expect(enMulti?.body).toContain("3 suppressed");

    const zhMulti = buildDesktopNotificationPayload(
      multiEvent,
      "zh-CN",
      createNotificationDedupState(),
    );
    expect(zhMulti?.title).toContain("2 个标的");
    expect(zhMulti?.body).toContain("已抑制 3 次");
  });
});
