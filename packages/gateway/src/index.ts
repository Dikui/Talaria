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
  DEFAULT_GATEWAY_PORT,
  GATEWAY_PORT_ENV_VAR,
  GatewayServer,
  isAllowedLoopbackHost,
  isAllowedLoopbackOrigin,
  resolveGatewayPort,
  type ExternalAgentActivitySummary,
  type ExternalAgentClientSummary,
  type ExternalAgentConnectionInfo,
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
  type PatchAlertRuleInput,
  type PatchWatchlistInput,
  type PermissionGatewayOptions,
  type PluginDescriptor,
  type ReviewDraftInput,
  type ReviewDraftResult,
  type SubmitDraftInput,
  type UpsertAlertRuleInput,
  type UpsertWatchlistInput,
} from "./permission-gateway.js";
export {
  WakeupHub,
  WakeupNotFoundError,
  WakeupTransitionConflictError,
  WebhookValidationError,
  sanitizeWebhookUrlForAudit,
  validateWebhookUrl,
  type WakeupHubOptions,
  type WakeupListFilter,
} from "./wakeup-hub.js";
