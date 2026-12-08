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

  it("denies Phase-1 trade execution resources regardless of principal", () => {
    const result = authorizeAction("HUMAN", "draft.review", "draft:trade_plan:execute", "ACTIVE");
    expect(result.decision).toBe("DENY");
    expect(result.reason).toMatch(/phase\s*1|execution/i);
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
});
