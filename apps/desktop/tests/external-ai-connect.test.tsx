// @vitest-environment jsdom
/**
 * Tests for ExternalAiConnectModal & VelaWorkbenchHost External AI Connect integration:
 * - zh-CN & en localization
 * - light & dark themes
 * - 1440px & 390px viewports
 * - long URLs & long tokens
 * - disconnected / error state
 * - live online/idle indicator, token rotation, and copy-ready snippets for Antigravity, Claude, Cursor, VS Code
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ExternalAiConnectModal,
  buildExternalAiClientConfigs,
} from "../src/renderer/components/ExternalAiConnectModal.js";
import type {
  ExternalAgentActivitySummary,
  ExternalAgentConnectionInfo,
  TalariaGatewayClient,
} from "../src/renderer/lib/gateway-client.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeConnectInfo(
  overrides: Partial<ExternalAgentConnectionInfo> = {},
): ExternalAgentConnectionInfo {
  const activity: ExternalAgentActivitySummary = overrides.activity ?? {
    status: "online",
    activeMcpClients: 1,
    activeWsClients: 1,
    activeClientCount: 2,
    latestActiveTs: 1_700_000_120_000,
    latestActor: "Antigravity",
    clients: [
      {
        kind: "mcp",
        sessionId: "mcp-1",
        actorId: "external_agent",
        reportedActor: "Antigravity",
        connectedTs: 1_700_000_000_000,
        lastActiveTs: 1_700_000_120_000,
      },
      {
        kind: "ws",
        sessionId: "ws-1",
        actorId: "external_agent",
        reportedActor: "cursor-watcher",
        connectedTs: 1_700_000_050_000,
        lastActiveTs: 1_700_000_110_000,
      },
    ],
  };

  return {
    daemonStatus: "running",
    mode: "live",
    tradingMode: "ANALYSIS_ONLY",
    host: "127.0.0.1",
    port: 47821,
    baseUrl: "http://127.0.0.1:47821",
    wsUrl: "ws://127.0.0.1:47821/ws/events",
    mcpUrl: "http://127.0.0.1:47821/mcp",
    externalAgentToken: "initial-token-abcdef1234567890",
    rotatedTs: 1_700_000_000_000,
    persistedCredential: true,
    ...overrides,
    activity,
  };
}

describe("ExternalAiConnectModal", () => {
  it("builds valid copy-ready JSON snippets for Antigravity, Claude, Cursor, and VS Code", () => {
    const snippets = buildExternalAiClientConfigs(
      "http://127.0.0.1:47821/mcp",
      "secret-token-xyz",
    );
    expect(snippets.map((s) => s.id)).toEqual(["antigravity", "claude", "cursor", "vscode"]);

    const antigravity = JSON.parse(snippets[0]!.json);
    expect(antigravity.mcpServers.talaria.serverUrl).toBe("http://127.0.0.1:47821/mcp");
    expect(antigravity.mcpServers.talaria.headers.Authorization).toBe("Bearer secret-token-xyz");

    const claude = JSON.parse(snippets[1]!.json);
    expect(claude.mcpServers.talaria.type).toBe("http");
    expect(claude.mcpServers.talaria.url).toBe("http://127.0.0.1:47821/mcp");

    const cursor = JSON.parse(snippets[2]!.json);
    expect(cursor.mcpServers.talaria.url).toBe("http://127.0.0.1:47821/mcp");
    expect(cursor.mcpServers.talaria.headers.Authorization).toBe("Bearer secret-token-xyz");

    const vscode = JSON.parse(snippets[3]!.json);
    expect(vscode.servers.talaria.type).toBe("http");
    expect(vscode.servers.talaria.url).toBe("http://127.0.0.1:47821/mcp");
    expect(vscode.servers.talaria.headers.Authorization).toBe("Bearer secret-token-xyz");
  });

  it("renders live online/idle status, rotates credentials immediately, and copies all 4 snippets", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const initialInfo = makeConnectInfo();
    const rotatedInfo = makeConnectInfo({
      externalAgentToken: "rotated-token-9999888877776666",
      rotatedTs: 1_700_000_240_000,
      activity: {
        status: "idle",
        activeMcpClients: 0,
        activeWsClients: 0,
        activeClientCount: 0,
        latestActiveTs: 1_700_000_120_000,
        latestActor: "Antigravity",
        clients: [],
      },
    });

    const client = {
      getExternalAgentConnectInfo: vi.fn(async () => initialInfo),
      getExternalAgentActivity: vi.fn(async () => initialInfo.activity),
      rotateExternalAgentToken: vi.fn(async () => rotatedInfo),
    } as unknown as TalariaGatewayClient;

    render(
      <ExternalAiConnectModal
        open={true}
        onClose={() => {}}
        locale="zh-CN"
        theme="dark"
        gatewayClient={client}
        wsStatus="connected"
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("external-ai-mcp-url").textContent).toBe(
        "http://127.0.0.1:47821/mcp",
      );
    });

    expect(screen.getByTestId("external-ai-live-status").getAttribute("data-status")).toBe("online");
    expect(screen.getByTestId("external-ai-mcp-count").textContent).toBe("1");
    expect(screen.getByTestId("external-ai-ws-count").textContent).toBe("1");
    expect(screen.getByTestId("external-ai-latest-activity").textContent).toContain("Antigravity");
    expect(screen.getByTestId("external-ai-clients-list").textContent).toContain("cursor-watcher");

    // Toggle reveal token
    expect(screen.getByTestId("external-ai-token-value").textContent).toContain("••••");
    fireEvent.click(screen.getByTestId("external-ai-toggle-token-btn"));
    expect(screen.getByTestId("external-ai-token-value").textContent).toBe(
      "initial-token-abcdef1234567890",
    );

    // Rotate credential -> updates token, snippets, and status immediately
    fireEvent.click(screen.getByTestId("external-ai-rotate-token-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("external-ai-token-value").textContent).toBe(
        "rotated-token-9999888877776666",
      );
    });
    expect(screen.getByTestId("external-ai-live-status").getAttribute("data-status")).toBe("idle");
    expect(screen.getByTestId("external-ai-rotate-notice")).toBeTruthy();

    // Switch through all 4 client tabs and copy JSON
    for (const tabId of ["antigravity", "claude", "cursor", "vscode"] as const) {
      fireEvent.click(screen.getByTestId(`external-ai-tab-${tabId}`));
      expect(screen.getByTestId("external-ai-snippet-json").textContent).toContain(
        "rotated-token-9999888877776666",
      );
      fireEvent.click(screen.getByTestId("external-ai-copy-snippet-btn"));
      await waitFor(() => {
        expect(writeText).toHaveBeenLastCalledWith(
          expect.stringContaining("rotated-token-9999888877776666"),
        );
      });
    }
  });

  it("renders cleanly across 1440px & 390px, light & dark themes, en/zh-CN, long URLs/tokens, and disconnected state", async () => {
    const longUrl = `http://127.0.0.1:47821/mcp/${"segment-".repeat(12)}`;
    const longToken = "tok_" + "a1b2c3d4e5f6".repeat(10);
    const longInfo = makeConnectInfo({
      mcpUrl: longUrl,
      externalAgentToken: longToken,
    });

    const client = {
      getExternalAgentConnectInfo: vi.fn(async () => longInfo),
      getExternalAgentActivity: vi.fn(async () => longInfo.activity),
      rotateExternalAgentToken: vi.fn(async () => longInfo),
    } as unknown as TalariaGatewayClient;

    for (const width of [1440, 390] as const) {
      for (const theme of ["light", "dark"] as const) {
        for (const locale of ["en", "zh-CN"] as const) {
          Object.defineProperty(window, "innerWidth", {
            writable: true,
            configurable: true,
            value: width,
          });
          const { unmount } = render(
            <ExternalAiConnectModal
              open={true}
              onClose={() => {}}
              locale={locale}
              theme={theme}
              gatewayClient={client}
              wsStatus="connected"
            />,
          );

          await waitFor(() => {
            expect(screen.getByTestId("external-ai-mcp-url").textContent).toBe(longUrl);
          });

          const dialog = screen.getByTestId("external-ai-connect-dialog");
          expect(dialog.getAttribute("data-theme")).toBe(theme);
          expect(dialog.getAttribute("data-locale")).toBe(locale);
          expect(dialog.getAttribute("aria-label")).toBe(
            locale === "zh-CN" ? "外部 AI 接入与状态" : "External AI Connect",
          );
          unmount();
        }
      }
    }

    // Disconnected state renders actionable error banner & retry button
    const failingClient = {
      getExternalAgentConnectInfo: vi.fn(async () => {
        throw new Error("Connection refused");
      }),
    } as unknown as TalariaGatewayClient;

    render(
      <ExternalAiConnectModal
        open={true}
        onClose={() => {}}
        locale="en"
        theme="light"
        gatewayClient={failingClient}
        wsStatus="disconnected"
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("external-ai-disconnected-banner")).toBeTruthy();
    });
    expect(screen.getByTestId("external-ai-live-status").getAttribute("data-status")).toBe(
      "disconnected",
    );
    expect(screen.getByTestId("external-ai-retry-btn")).toBeTruthy();
  });
});
