import "dockview-react/dist/styles/dockview.css";
import "./styles.css";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { resolveConnectionConfig } from "./lib/connection.js";
import { HttpGatewayClient, type TalariaGatewayClient } from "./lib/gateway-client.js";

function BootstrapRoot() {
  const [client, setClient] = useState<TalariaGatewayClient | null>(null);
  const [keepDaemon, setKeepDaemon] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void resolveConnectionConfig()
      .then((conn) => {
        setKeepDaemon(Boolean(conn.keepDaemonOnClose));
        setClient(new HttpGatewayClient(conn));
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : String(err));
      });
  }, []);

  if (error) {
    return (
      <div className="workbench-shell theme-dark" style={{ padding: 24 }}>
        <h2>Unable to connect to Talaria Gateway</h2>
        <p>{error}</p>
      </div>
    );
  }

  if (!client) {
    return (
      <div className="workbench-shell theme-dark" style={{ padding: 24 }}>
        <p>Connecting to Talaria daemon...</p>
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
