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
  MCP_PROMPT_NAMES,
  MCP_RESOURCE_TEMPLATES,
  MCP_RESOURCE_URIS,
} from "./mcp-resources-prompts.js";
export {
  AGENT_REPLAY_SANDBOX_TOOL_NAMES,
  MCP_MAIN_SERVER_INSTRUCTIONS,
  MCP_TOOL_NAMES,
  createMcpServer,
  type CreateMcpServerOptions,
} from "./mcp-server.js";
export {
  GatewayError,
  PermissionGateway,
  type AggregatedContextResult,
  type CoverageReport,
  type GatewayCallerContext,
  type GatewayHistoricalScanRequest,
  type GetAggregatedContextInput,
  type HistoricalScanHandler,
  type HistoricalScanInput,
  type PatchAlertRuleInput,
  type PatchWatchlistAlertRuleInput,
  type PatchWatchlistInput,
  type PermissionGatewayOptions,
  type PluginDescriptor,
  type PublishBriefingInput,
  type QueryMarketDataInput,
  type QueryMarketDataResult,
  type ReviewDraftInput,
  type ScreenerCoverageGap,
  type ScreenerDerivativeFilter,
  type ScreenerMatchItem,
  type ScreenInstrumentsInput,
  type ScreenInstrumentsResult,
  type SubmitDraftInput,
  type UpsertAlertRuleInput,
  type UpsertWatchlistAlertRuleInput,
  type UpsertWatchlistInput,
} from "./permission-gateway.js";
export {
  NotificationHub,
  NotificationReceiverNotFoundError,
  NotificationValidationError,
  validateNotificationReceiverUrl,
  type NotificationHubOptions,
} from "./notification-hub.js";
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
