import "./styles.css";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  App,
  resolveEffectiveTheme,
  resolveInitialThemePreference,
  resolveSystemTheme,
} from "./App.js";
import { resolveConnectionConfig } from "./lib/connection.js";
import { HttpGatewayClient, type TalariaGatewayClient } from "./lib/gateway-client.js";
import { getWorkbenchMessages, resolveInitialLocale } from "./lib/i18n.js";

function BootstrapRoot() {
  const [client, setClient] = useState<TalariaGatewayClient | null>(null);
  const [keepDaemon, setKeepDaemon] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const hasMacosTitleBarInset =
    typeof window !== "undefined" && Boolean(window.talariaBridge?.macosTitleBarInset);
  const t = getWorkbenchMessages(resolveInitialLocale());
  const bootTheme = resolveEffectiveTheme(
    resolveInitialThemePreference(),
    resolveSystemTheme(),
  );

  useEffect(() => {
    void resolveConnectionConfig()
      .then((conn) => {
        setKeepDaemon(conn.keepDaemonOnClose ?? true);
        setClient(new HttpGatewayClient(conn));
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : String(err));
      });
  }, []);

  useEffect(() => {
    if (!client || typeof window === "undefined") return;
    return window.talariaBridge?.onConnectionUpdated?.((nextConn) => {
      client.updateConfig?.(nextConn);
    });
  }, [client]);

  if (error) {
    return (
      <div
        className={`workbench-shell theme-${bootTheme}${hasMacosTitleBarInset ? " has-macos-titlebar-inset" : ""}`}
        style={{ padding: hasMacosTitleBarInset ? "44px 24px 24px" : "24px" }}
      >
        <h2>{t.unableToConnectTitle}</h2>
        <p>{error}</p>
      </div>
    );
  }

  if (!client) {
    return (
      <div
        className={`workbench-shell theme-${bootTheme}${hasMacosTitleBarInset ? " has-macos-titlebar-inset" : ""}`}
        style={{ padding: hasMacosTitleBarInset ? "44px 24px 24px" : "24px" }}
      >
        <p>{t.connectingDaemon}</p>
      </div>
    );
  }

  return <App gatewayClient={client} initialKeepDaemonOnClose={keepDaemon} />;
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <BootstrapRoot />
    </StrictMode>,
  );
}
