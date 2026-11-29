/**
 * Contract tests for @talaria/types domain schemas, bitemporal models, overlays,
 * gateway records, core event streams, and module ports.
 * Provenance: Ticket 01, GLOSSARY.md, docs/architecture.md §4, ADR-0002, ADR-0003, ADR-0005.
 * Scale: small | Kind: spec
 */
import { describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  AuditRecordSchema,
  ChartOverlaySchema,
  DecimalStrSchema,
  EvidenceSnapshotSchema,
  InstrumentSchema,
  OutputSourceSchema,
  PitQueryOptionsSchema,
  ProposalDraftSchema,
  type CoreEvent,
  type DataFoundationPort,
  type DeterministicCorePort,
  type ExecutionSeam,
  type PointInTimeView,
  type SystemTradingMode,
} from "../src/index.js";

describe("@talaria/types domain contracts and schemas", () => {
  it("validates Instrument definitions with DecimalStr priceTick and qtyStep", () => {
    const valid = InstrumentSchema.parse({
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      venue: "binance_usdm",
      symbol: "BTC/USDT:USDT",
      baseAsset: "BTC",
      quoteAsset: "USDT",
      contractType: "perpetual",
      priceTick: "0.1",
      qtyStep: "0.001",
      priceScale: 1,
      qtyScale: 3,
      active: true,
    });

    expect(valid.priceTick).toBe("0.1");
    expect(() =>
      InstrumentSchema.parse({
        instrumentId: "binance_usdm:BTC/USDT:USDT",
        venue: "binance_usdm",
        symbol: "BTC/USDT:USDT",
        baseAsset: "BTC",
        quoteAsset: "USDT",
        contractType: "perpetual",
        priceTick: "not-a-decimal",
        qtyStep: "0.001",
        priceScale: 1,
        qtyScale: 3,
        active: true,
      }),
    ).toThrow();
  });

  it("validates bitemporal PointInTimeView and PitQueryOptions cutoff invariants", () => {
    const query = PitQueryOptionsSchema.parse({
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      cutoffTs: 1_700_000_900_000,
      limitBars: 200,
      includeDerivatives: true,
    });
    expect(query.cutoffTs).toBe(1_700_000_900_000);

    const view: PointInTimeView = {
      instrument: {
        instrumentId: "binance_usdm:BTC/USDT:USDT",
        venue: "binance_usdm",
        symbol: "BTC/USDT:USDT",
        baseAsset: "BTC",
        quoteAsset: "USDT",
        contractType: "perpetual",
        priceTick: assertDecimalStr("0.1"),
        qtyStep: assertDecimalStr("0.001"),
        priceScale: 1,
        qtyScale: 3,
        active: true,
      },
      timeframe: "15m",
      cutoffTs: 1_700_000_900_000,
      bars: [
        {
          instrumentId: "binance_usdm:BTC/USDT:USDT",
          timeframe: "15m",
          tsEvent: 1_700_000_000_000,
          tsAvailable: 1_700_000_900_000,
          open: assertDecimalStr("50000.0"),
          high: assertDecimalStr("50100.0"),
          low: assertDecimalStr("49950.0"),
          close: assertDecimalStr("50050.0"),
          volume: assertDecimalStr("123.456"),
          isClosed: true,
        },
      ],
      derivatives: [
        {
          instrumentId: "binance_usdm:BTC/USDT:USDT",
          kind: "funding_rate",
          tsEvent: 1_700_000_000_000,
          tsAvailable: 1_700_000_005_000,
          value: assertDecimalStr("0.0001"),
        },
      ],
    };
    expect(view.bars[0]?.tsAvailable).toBeLessThanOrEqual(view.cutoffTs);
  });

  it("enforces mutually exclusive OutputSource values and ChartOverlay lineage", () => {
    expect(OutputSourceSchema.options).toEqual(["HUMAN", "DETERMINISTIC", "AGENT", "CO_PILOT"]);

    const overlay = ChartOverlaySchema.parse({
      overlayId: "ov-2",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "1h",
      kind: "key_level",
      source: "HUMAN",
      title: "HTF Support (human adjusted)",
      geometry: {
        kind: "key_level",
        price: "49800.5",
        startTs: 1_700_000_000_000,
      },
      lineage: [
        {
          parentOverlayId: "ov-1",
          rootOverlayId: "ov-1",
          previousSource: "DETERMINISTIC",
          editedBy: "trader-1",
          editedTs: 1_700_003_600_000,
        },
      ],
      createdTs: 1_700_003_600_000,
      updatedTs: 1_700_003_600_000,
      active: true,
    });

    expect(overlay.source).toBe("HUMAN");
    expect(overlay.lineage[0]?.previousSource).toBe("DETERMINISTIC");
  });

  it("validates EvidenceSnapshot, ProposalDraft, and immutable AuditRecord contracts", () => {
    const snapshot = EvidenceSnapshotSchema.parse({
      snapshotId: "snap-001",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      timeframe: "15m",
      cutoffTs: 1_700_000_900_000,
      reason: "AGENT_PROPOSAL",
      sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      createdTs: 1_700_000_901_000,
      barCount: 200,
      derivativeCount: 16,
    });
    expect(snapshot.reason).toBe("AGENT_PROPOSAL");

    const draft = ProposalDraftSchema.parse({
      draftId: "draft-001",
      source: "AGENT",
      principal: "EXTERNAL_AGENT",
      instrumentId: "binance_usdm:BTC/USDT:USDT",
      snapshotId: "snap-001",
      kind: "chart_overlay",
      title: "Sweep liquidity key level",
      rationale: "Prior swing low swept with volume spike",
      evidenceRefs: ["bar:1700000000000"],
      payload: {
        kind: "key_level",
        price: "49900.0",
        startTs: 1_700_000_000_000,
      },
      status: "PENDING_REVIEW",
      createdTs: 1_700_000_902_000,
    });
    expect(draft.status).toBe("PENDING_REVIEW");

    const audit = AuditRecordSchema.parse({
      requestId: "req-001",
      tsUtc: 1_700_000_903_000,
      principal: "EXTERNAL_AGENT",
      actorId: "mcp-client",
      action: "overlay.write",
      resource: "core_state.overlays",
      snapshotId: "snap-001",
      decision: "DENY",
      reason: "EXTERNAL_AGENT cannot mutate formal overlays directly",
    });
    expect(audit.decision).toBe("DENY");
    expect(DecimalStrSchema.safeParse("123.45").success).toBe(true);
  });

  it("supports typed CoreEventStream unions and Phase-1 ExecutionSeam contract", async () => {
    const mode: SystemTradingMode = "ANALYSIS_ONLY";
    const event: CoreEvent = {
      type: "system.mode_changed",
      tsUtc: 1_700_000_904_000,
      previousMode: "ANALYSIS_ONLY",
      nextMode: mode,
      actorId: "system",
      reason: "boot",
    };
    expect(event.type).toBe("system.mode_changed");

    const stubSeam: ExecutionSeam = {
      mode: "ANALYSIS_ONLY",
      async evaluateRisk() {
        return { status: "DISABLED_IN_PHASE1" };
      },
      async submitApprovedPlan() {},
      async reconcileWithVenue() {},
      async triggerLatchingStop() {},
      async releaseLatchingStop() {},
    };
    await expect(stubSeam.evaluateRisk({})).resolves.toEqual({ status: "DISABLED_IN_PHASE1" });

    const checkPorts = (_data: DataFoundationPort | null, _core: DeterministicCorePort | null) =>
      _data === null && _core === null;
    expect(checkPorts(null, null)).toBe(true);
  });
});
