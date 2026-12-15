/**
 * Contract tests for the 4-tuple authorization engine (`authorizeAction`).
 * Provenance: Ticket 04, docs/architecture.md §4.3, ADR-0002, ADR-0005.
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import type { GatewayAction, Principal, SystemTradingMode } from "@talaria/types";
import { authorizeAction } from "../src/authz.js";

const ALL_ACTIONS: readonly GatewayAction[] = [
  "snapshot.read",
  "core.read",
  "overlay.write",
  "draft.submit",
  "draft.review",
  "research.scan",
  "stop.latch",
  "stop.release",
];

const EXPECTED_ALLOW: Record<Principal, ReadonlySet<GatewayAction>> = {
  HUMAN: new Set(ALL_ACTIONS),
  EXTERNAL_AGENT: new Set([
    "snapshot.read",
    "core.read",
    "overlay.write",
    "draft.submit",
    "research.scan",
    "stop.latch",
  ]),
  RESEARCH_SCRIPT: new Set(["snapshot.read", "core.read", "research.scan"]),
};

describe("authorizeAction", () => {
  it.each<{ principal: Principal; mode: SystemTradingMode }>([
    { principal: "HUMAN", mode: "ANALYSIS_ONLY" },
    { principal: "HUMAN", mode: "LATCHED_STOP" },
    { principal: "EXTERNAL_AGENT", mode: "ANALYSIS_ONLY" },
    { principal: "EXTERNAL_AGENT", mode: "LATCHED_STOP" },
    { principal: "RESEARCH_SCRIPT", mode: "ANALYSIS_ONLY" },
    { principal: "RESEARCH_SCRIPT", mode: "LATCHED_STOP" },
  ])("enforces docs/architecture.md §4.3 matrix for $principal in $mode", ({ principal, mode }) => {
    const allowedSet = EXPECTED_ALLOW[principal];

    for (const action of ALL_ACTIONS) {
      const result = authorizeAction(principal, action, "instrument:BTC-USDT-PERP", mode);
      const expectedDecision = allowedSet.has(action) ? "ALLOW" : "DENY";
      expect(result.decision).toBe(expectedDecision);
      expect(result.reason.length).toBeGreaterThan(0);
    }
  });

  it("denies direct raw-order bypass resources and enforces mode/principal gates for trade_plan.approve & intervention", () => {
    const bypass = authorizeAction("HUMAN", "draft.review", "draft:trade_plan:execute", "ACTIVE");
    expect(bypass.decision).toBe("DENY");
    expect(bypass.reason).toMatch(/bypass|forbidden/i);

    const rawOrder = authorizeAction("HUMAN", "execution.intervene", "order:submit", "ACTIVE");
    expect(rawOrder.decision).toBe("DENY");

    // trade_plan.approve: HUMAN only AND requires ACTIVE mode
    expect(authorizeAction("HUMAN", "trade_plan.approve", "draft:trade_plan:d1", "ACTIVE").decision).toBe("ALLOW");
    expect(authorizeAction("HUMAN", "trade_plan.approve", "draft:trade_plan:d1", "ANALYSIS_ONLY").decision).toBe("DENY");
    expect(authorizeAction("HUMAN", "trade_plan.approve", "draft:trade_plan:d1", "REDUCING").decision).toBe("DENY");
    expect(authorizeAction("HUMAN", "trade_plan.approve", "draft:trade_plan:d1", "LATCHED_STOP").decision).toBe("DENY");
    expect(authorizeAction("EXTERNAL_AGENT", "trade_plan.approve", "draft:trade_plan:d1", "ACTIVE").decision).toBe("DENY");
    expect(authorizeAction("RESEARCH_SCRIPT", "trade_plan.approve", "draft:trade_plan:d1", "ACTIVE").decision).toBe("DENY");

    // execution.intervene: HUMAN only; allowed in ACTIVE, REDUCING, and LATCHED_STOP (risk reduction in emergency)
    expect(authorizeAction("HUMAN", "execution.intervene", "execution:round:r1:intervene", "ACTIVE").decision).toBe("ALLOW");
    expect(authorizeAction("HUMAN", "execution.intervene", "execution:round:r1:intervene", "REDUCING").decision).toBe("ALLOW");
    expect(authorizeAction("HUMAN", "execution.intervene", "execution:round:r1:intervene", "LATCHED_STOP").decision).toBe("ALLOW");
    expect(authorizeAction("HUMAN", "execution.intervene", "execution:round:r1:intervene", "ANALYSIS_ONLY").decision).toBe("DENY");
    expect(authorizeAction("EXTERNAL_AGENT", "execution.intervene", "execution:round:r1:intervene", "ACTIVE").decision).toBe("DENY");
    expect(authorizeAction("EXTERNAL_AGENT", "execution.mode.set", "system:mode:ACTIVE", "ANALYSIS_ONLY").decision).toBe("DENY");
    expect(authorizeAction("EXTERNAL_AGENT", "execution.account.write", "execution:account:paper-default", "ACTIVE").decision).toBe("DENY");
    expect(authorizeAction("EXTERNAL_AGENT", "execution.reconcile", "execution:reconcile:all", "ACTIVE").decision).toBe("DENY");
  });

  it("denies unknown principal or unknown action deterministically", () => {
    const badPrincipal = authorizeAction(
      "UNKNOWN_ACTOR" as Principal,
      "snapshot.read",
      "snapshot:1",
      "ANALYSIS_ONLY",
    );
    expect(badPrincipal.decision).toBe("DENY");

    const badAction = authorizeAction(
      "HUMAN",
      "order.submit" as GatewayAction,
      "order:1",
      "ANALYSIS_ONLY",
    );
    expect(badAction.decision).toBe("DENY");
  });

  it("scopes paper_agent.execute and paper_agent.intervene exclusively to EXTERNAL_AGENT with trading-mode gates", () => {
    expect(
      authorizeAction("EXTERNAL_AGENT", "paper_agent.execute", "paper_agent:execute:paper-lab:BTC", "ACTIVE").decision,
    ).toBe("ALLOW");
    expect(
      authorizeAction("EXTERNAL_AGENT", "paper_agent.execute", "paper_agent:execute:paper-lab:BTC", "ANALYSIS_ONLY").decision,
    ).toBe("DENY");
    expect(
      authorizeAction("EXTERNAL_AGENT", "paper_agent.execute", "paper_agent:execute:paper-lab:BTC", "REDUCING").decision,
    ).toBe("DENY");
    expect(
      authorizeAction("EXTERNAL_AGENT", "paper_agent.execute", "paper_agent:execute:paper-lab:BTC", "LATCHED_STOP").decision,
    ).toBe("DENY");

    expect(
      authorizeAction("EXTERNAL_AGENT", "paper_agent.intervene", "paper_agent:round:r1:intervene", "ACTIVE").decision,
    ).toBe("ALLOW");
    expect(
      authorizeAction("EXTERNAL_AGENT", "paper_agent.intervene", "paper_agent:round:r1:intervene", "REDUCING").decision,
    ).toBe("ALLOW");
    expect(
      authorizeAction("EXTERNAL_AGENT", "paper_agent.intervene", "paper_agent:round:r1:intervene", "LATCHED_STOP").decision,
    ).toBe("ALLOW");
    expect(
      authorizeAction("EXTERNAL_AGENT", "paper_agent.intervene", "paper_agent:round:r1:intervene", "ANALYSIS_ONLY").decision,
    ).toBe("DENY");

    expect(
      authorizeAction("RESEARCH_SCRIPT", "paper_agent.execute", "paper_agent:execute:paper-lab:BTC", "ACTIVE").decision,
    ).toBe("DENY");
    expect(
      authorizeAction("RESEARCH_SCRIPT", "paper_agent.intervene", "paper_agent:round:r1:intervene", "ACTIVE").decision,
    ).toBe("DENY");
    expect(
      authorizeAction("HUMAN", "paper_agent.execute", "paper_agent:execute:paper-lab:BTC", "ACTIVE").decision,
    ).toBe("DENY");
    expect(
      authorizeAction("HUMAN", "paper_agent.intervene", "paper_agent:round:r1:intervene", "ACTIVE").decision,
    ).toBe("DENY");
  });
});
