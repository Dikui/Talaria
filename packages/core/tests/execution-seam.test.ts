/**
 * Contract tests for CoreEventStream and Phase-1 DisabledExecutionSeam + LatchingStop.
 * Provenance: Ticket 03, GLOSSARY.md (Latching Stop, Execution Seam), docs/architecture.md §4.2, ADR-0005.
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import type { CoreEvent } from "@talaria/types";
import { CoreEventStreamImpl } from "../src/event-stream.js";
import { DisabledExecutionSeam } from "../src/execution-seam.js";

describe("CoreEventStreamImpl", () => {
  it("broadcasts immutable events to subscribers, isolates listener errors, and supports unsubscribe", () => {
    const stream = new CoreEventStreamImpl();
    const received: CoreEvent[] = [];

    stream.subscribe(() => {
      throw new Error("slow or broken consumer");
    });
    const unsub = stream.subscribe((event) => {
      received.push(event);
    });

    const evt1: CoreEvent = {
      type: "system.mode_changed",
      tsUtc: 1_700_000_000_000,
      previousMode: "ANALYSIS_ONLY",
      nextMode: "LATCHED_STOP",
      actorId: "agent-1",
      reason: "test",
    };
    stream.emit(evt1);

    expect(received).toHaveLength(1);
    expect(Object.isFrozen(received[0])).toBe(true);

    unsub();
    stream.emit({ ...evt1, tsUtc: 1_700_000_001_000 });
    expect(received).toHaveLength(1);
  });
});

describe("DisabledExecutionSeam", () => {
  it("disables Phase-1 execution while providing no-op venue reconciliation", async () => {
    const stream = new CoreEventStreamImpl();
    const seam = new DisabledExecutionSeam({
      eventStream: stream,
      now: () => 1_700_000_000_000,
    });

    expect(seam.mode).toBe("ANALYSIS_ONLY");
    await expect(seam.evaluateRisk({ symbol: "BTC/USDT:USDT" })).resolves.toEqual({
      status: "DISABLED_IN_PHASE1",
    });
    await expect(seam.submitApprovedPlan({ order: "buy" })).rejects.toThrow(
      /PHASE1_EXECUTION_DISABLED/,
    );
    await expect(seam.reconcileWithVenue()).resolves.toBeUndefined();
    await expect(
      seam.onCriticalHealthAnomaly({
        anomalyId: "anom-1",
        fingerprint: "DATA_BAR_OHLC_INVALID||BTC||",
        code: "DATA_BAR_OHLC_INVALID",
        category: "data_integrity",
        severity: "critical",
        status: "active",
        sourceLayer: "data-foundation",
        message: "Corrupted OHLC bar",
        occurrenceCount: 1,
        firstSeenTs: 1_700_000_000_000,
        lastSeenTs: 1_700_000_000_000,
      }),
    ).resolves.toEqual({ status: "DISABLED_IN_PHASE1" });
    expect(seam.mode).toBe("ANALYSIS_ONLY");
  });

  it("enforces LatchingStop transitions and allows unlock ONLY by HUMAN", async () => {
    const stream = new CoreEventStreamImpl();
    const events: CoreEvent[] = [];
    stream.subscribe((e) => events.push(e));

    let clock = 1_700_000_000_000;
    const seam = new DisabledExecutionSeam({
      eventStream: stream,
      now: () => (clock += 1000),
    });

    await seam.triggerLatchingStop("anomaly detected", "external-mcp-agent");
    expect(seam.mode).toBe("LATCHED_STOP");
    expect(events[0]).toEqual({
      type: "system.mode_changed",
      tsUtc: 1_700_000_001_000,
      previousMode: "ANALYSIS_ONLY",
      nextMode: "LATCHED_STOP",
      actorId: "external-mcp-agent",
      reason: "anomaly detected",
    });

    await expect(seam.releaseLatchingStop("external-mcp-agent", "EXTERNAL_AGENT")).rejects.toThrow(
      /HUMAN/,
    );
    await expect(seam.releaseLatchingStop("research-cli", "RESEARCH_SCRIPT")).rejects.toThrow(
      /HUMAN/,
    );
    await expect(seam.releaseLatchingStop("claude-mcp")).rejects.toThrow(/HUMAN/);
    await expect(seam.releaseLatchingStop("EXTERNAL_AGENT")).rejects.toThrow(/HUMAN/);
    expect(seam.mode).toBe("LATCHED_STOP");

    await seam.releaseLatchingStop("trader-1", "HUMAN");
    expect(seam.mode).toBe("ANALYSIS_ONLY");
    expect(events[1]).toEqual({
      type: "system.mode_changed",
      tsUtc: 1_700_000_002_000,
      previousMode: "LATCHED_STOP",
      nextMode: "ANALYSIS_ONLY",
      actorId: "trader-1",
      reason: "Human released latching stop",
    });
  });

  it("forwards transition metadata to onModeChange and preserves mode atomicity when persistence fails", async () => {
    const stream = new CoreEventStreamImpl();
    const events: CoreEvent[] = [];
    stream.subscribe((e) => events.push(e));
    const recorded: Array<{
      mode: string;
      tsUtc: number;
      fromMode?: string;
      reason?: string;
      actorId?: string;
    }> = [];
    let shouldFail = false;

    const seam = new DisabledExecutionSeam({
      eventStream: stream,
      now: () => 1_700_000_010_000,
      onModeChange: (mode, tsUtc, meta) => {
        if (shouldFail) {
          throw new Error("sqlite write failed");
        }
        recorded.push({ mode, tsUtc, ...meta });
      },
    });

    await seam.triggerLatchingStop("disk check", "agent:guard");
    await seam.releaseLatchingStop("human:alice", "HUMAN");
    expect(recorded).toEqual([
      {
        mode: "LATCHED_STOP",
        tsUtc: 1_700_000_010_000,
        fromMode: "ANALYSIS_ONLY",
        reason: "disk check",
        actorId: "agent:guard",
      },
      {
        mode: "ANALYSIS_ONLY",
        tsUtc: 1_700_000_010_000,
        fromMode: "LATCHED_STOP",
        reason: "Human released latching stop",
        actorId: "human:alice",
      },
    ]);

    shouldFail = true;
    await expect(seam.triggerLatchingStop("should fail", "agent:guard")).rejects.toThrow(
      /sqlite write failed/,
    );
    expect(seam.mode).toBe("ANALYSIS_ONLY");
    expect(events).toHaveLength(2);
  });
});
