export const GATEWAY_PACKAGE = "@talaria/gateway" as const;

export {
  GATEWAY_ACTIONS,
  PRINCIPAL_ALLOWED_ACTIONS,
  authorizeAction,
  type AuthorizationResult,
} from "./authz.js";
export {
  DraftReviewConflictError,
  GatewayStore,
  type AuditListFilter,
  type DraftListFilter,
  type DraftReviewUpdate,
  type GatewayStoreOptions,
} from "./gateway-store.js";
export {
  GatewayServer,
  type GatewayServerMode,
  type GatewayServerOptions,
  type ServiceDescriptor,
} from "./http-server.js";
export {
  MCP_TOOL_NAMES,
  createMcpServer,
  type CreateMcpServerOptions,
} from "./mcp-server.js";
export {
  GatewayError,
  PermissionGateway,
  type GatewayCallerContext,
  type GatewayHistoricalScanRequest,
  type HistoricalScanHandler,
  type HistoricalScanInput,
  type PermissionGatewayOptions,
  type PluginDescriptor,
  type ReviewDraftInput,
  type ReviewDraftResult,
  type SubmitDraftInput,
} from "./permission-gateway.js";
