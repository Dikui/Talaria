export const DESKTOP_PACKAGE = "@talaria/desktop" as const;

export {
  TalariaGatewayProvider,
  type TalariaGatewayProviderOptions,
} from "./chart/talaria-data-provider.js";
export {
  VelaWorkbenchHost,
  type VelaWorkbenchHostProps,
  type VelaWorkspaceLike,
} from "./renderer/components/VelaWorkbenchHost.js";
export {
  ExternalAiConnectModal,
  buildExternalAiClientConfigs,
  type ExternalAiClientConfigSnippet,
  type ExternalAiClientTarget,
  type ExternalAiConnectModalProps,
} from "./renderer/components/ExternalAiConnectModal.js";
export {
  DaemonManager,
  type DaemonManagerOptions,
  type DaemonRunMode,
} from "./electron/daemon-manager.js";
export {
  resolveConnectionConfig,
  type ConnectionSource,
  type ResolveConnectionOptions,
  type ResolvedConnectionConfig,
} from "./renderer/lib/connection.js";
export {
  GatewayHttpError,
  HttpGatewayClient,
  type ChartStateResponse,
  type ExternalAgentActivitySummary,
  type ExternalAgentClientSummary,
  type ExternalAgentConnectionInfo,
  type HumanOverlayEditInput,
  type OverlayFilterInput,
  type PluginDescriptor,
  type ReviewDraftResponse,
  type TalariaGatewayClient,
  type WsConnectionStatus,
} from "./renderer/lib/gateway-client.js";
export {
  LOCALE_STORAGE_KEY,
  getWorkbenchMessages,
  resolveInitialLocale,
  type WorkbenchLocale,
} from "./renderer/lib/i18n.js";
export {
  TALARIA_IPC_CHANNELS,
  type TalariaBridge,
  type TalariaConnectionConfig,
} from "./shared/bridge.js";
