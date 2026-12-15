import {
  PRINCIPALS,
  type AuditDecision,
  type GatewayAction,
  type Principal,
  type SystemTradingMode,
} from "@talaria/types";

export interface AuthorizationResult {
  readonly decision: AuditDecision;
  readonly reason: string;
}

export const GATEWAY_ACTIONS: readonly GatewayAction[] = [
  "snapshot.read",
  "core.read",
  "execution.read",
  "overlay.write",
  "watchlist.write",
  "download.write",
  "catalog.write",
  "draft.submit",
  "draft.review",
  "trade_plan.approve",
  "paper_agent.execute",
  "paper_agent.intervene",
  "execution.intervene",
  "execution.mode.set",
  "execution.account.write",
  "execution.reconcile",
  "research.scan",
  "research.backtest",
  "stop.latch",
  "stop.release",
] as const;

const KNOWN_PRINCIPALS = new Set<string>(PRINCIPALS);
const KNOWN_ACTIONS = new Set<string>(GATEWAY_ACTIONS);

export const PRINCIPAL_ALLOWED_ACTIONS: Readonly<Record<Principal, ReadonlySet<GatewayAction>>> = {
  HUMAN: new Set<GatewayAction>([
    "snapshot.read",
    "core.read",
    "execution.read",
    "overlay.write",
    "watchlist.write",
    "download.write",
    "catalog.write",
    "draft.submit",
    "draft.review",
    "trade_plan.approve",
    "execution.intervene",
    "execution.mode.set",
    "execution.account.write",
    "execution.reconcile",
    "research.scan",
    "research.backtest",
    "stop.latch",
    "stop.release",
  ]),
  EXTERNAL_AGENT: new Set<GatewayAction>([
    "snapshot.read",
    "core.read",
    "execution.read",
    "overlay.write",
    "watchlist.write",
    "download.write",
    "draft.submit",
    "paper_agent.execute",
    "paper_agent.intervene",
    "research.scan",
    "research.backtest",
    "stop.latch",
  ]),
  RESEARCH_SCRIPT: new Set<GatewayAction>([
    "snapshot.read",
    "core.read",
    "execution.read",
    "research.scan",
    "research.backtest",
  ]),
};

const DIRECT_EXECUTION_BLOCKED_RESOURCE_PATTERN =
  /(?:^|:)(?:trade_plan:execute|order:submit|execution:raw_order)(?::|$)/i;

/**
 * Deterministic 4-tuple authorization evaluator matching docs/architecture.md §4.3, ADR-0005 & ADR-0012.
 */
export function authorizeAction(
  principal: Principal,
  action: GatewayAction,
  resource: string,
  systemState: SystemTradingMode,
): AuthorizationResult {
  if (!KNOWN_PRINCIPALS.has(principal)) {
    return {
      decision: "DENY",
      reason: `Unknown principal '${String(principal)}' denied for ${String(action)} on ${resource} (mode=${systemState})`,
    };
  }

  if (!KNOWN_ACTIONS.has(action)) {
    return {
      decision: "DENY",
      reason: `Unknown or unpermitted action '${String(action)}' denied for ${principal} on ${resource} (mode=${systemState})`,
    };
  }

  if (DIRECT_EXECUTION_BLOCKED_RESOURCE_PATTERN.test(resource)) {
    return {
      decision: "DENY",
      reason: `Direct bypass resource '${resource}' is forbidden (ADR-0005/ADR-0012): ${principal} cannot perform ${action} (mode=${systemState})`,
    };
  }

  const allowed = PRINCIPAL_ALLOWED_ACTIONS[principal];
  if (!allowed.has(action)) {
    return {
      decision: "DENY",
      reason: `Principal ${principal} is not permitted to perform '${action}' on ${resource} (mode=${systemState})`,
    };
  }

  if (action === "trade_plan.approve" && systemState !== "ACTIVE") {
    return {
      decision: "DENY",
      reason: `Action 'trade_plan.approve' on ${resource} requires ACTIVE trading mode (current mode=${systemState})`,
    };
  }

  if (action === "paper_agent.execute" && systemState !== "ACTIVE") {
    return {
      decision: "DENY",
      reason: `Action 'paper_agent.execute' on ${resource} requires ACTIVE trading mode (current mode=${systemState})`,
    };
  }

  if (action === "execution.intervene" && systemState === "ANALYSIS_ONLY") {
    return {
      decision: "DENY",
      reason: `Action 'execution.intervene' on ${resource} is disabled in ANALYSIS_ONLY mode`,
    };
  }

  if (action === "paper_agent.intervene" && systemState === "ANALYSIS_ONLY") {
    return {
      decision: "DENY",
      reason: `Action 'paper_agent.intervene' on ${resource} is disabled in ANALYSIS_ONLY mode`,
    };
  }

  return {
    decision: "ALLOW",
    reason: `Allowed ${principal} to perform '${action}' on ${resource} (mode=${systemState})`,
  };
}
