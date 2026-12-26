/**
 * Contract tests for generic `indicator_condition` Alert evaluation in DeterministicCore:
 * strictly `on_bar_close`, constant/price/dual-series crossings, 9-decimal rounding noise
 * resistance, NaN/warmup safety, rule-owned param isolation, cooldowns, and snapshot replay.
 * Provenance: Ticket 03 (Unified Indicator & Alert Engine), ADR-0011.
 * Scale: medium | Kind: spec
 */
import { describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type CoreEvent,
  type DataFoundationPort,
  type EvidenceSnapshot,
  type FreezeEvidenceSnapshotOptions,
  type Instrument,
  type MarketTickEvent,
  type PitQueryOptions,
  type PointInTimeView,
  type SnapshotReason,
} from "@talaria/types";
import { DeterministicCore, PluginRegistry } from "../src/index.js";

function makeInstrument(): Instrument {
  return {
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
  };
}

function makeBar(
  idx: number,
  open: string,
  high: string,
  low: string,
  close: string,
  options: { isClosed?: boolean; tsAvailable?: number } = {},
): BarRecord {
  const tsEvent = 1_700_000_000_000 + idx * 60_000;
  return {
    instrumentId: "binance_usdm:BTC/USDT:USDT",
    timeframe: "1m",
    tsEvent,
    tsAvailable: options.tsAvailable ?? tsEvent + 60_000,
    open: assertDecimalStr(open),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("100"),
    isClosed: options.isClosed ?? true,
  };
}

class InMemoryDataFoundation implements DataFoundationPort {
  private readonly inst = makeInstrument();
  readonly bars: BarRecord[];
  readonly frozenSnapshots: EvidenceSnapshot[] = [];

  readonly instruments = {
    get: (id: string) => (id === this.inst.instrumentId ? this.inst : null),
    list: () => [this.inst],
    findBySymbol: (venue: string, symbol: string) =>
      venue === this.inst.venue && symbol === this.inst.symbol ? this.inst : null,
  };

  constructor(bars: BarRecord[] = []) {
    this.bars = [...bars];
  }

  async *subscribeRealtime(): AsyncIterable<MarketTickEvent> {}

  async queryPit(options: PitQueryOptions): Promise<PointInTimeView> {
    const visible = this.bars
      .filter((b) => b.timeframe === options.timeframe && b.tsAvailable <= options.cutoffTs)
      .slice(-options.limitBars);
    return {
      instrument: this.inst,
      timeframe: options.timeframe,
      cutoffTs: options.cutoffTs,
      bars: visible,
      derivatives: [],
    };
  }

  async freezeEvidenceSnapshot(
    options: PitQueryOptions,
    reason: SnapshotReason,
    freezeOptions?: FreezeEvidenceSnapshotOptions,
  ): Promise<EvidenceSnapshot> {
    const view = await this.queryPit(options);
    const snap: EvidenceSnapshot = {
      snapshotId: `snap-${this.frozenSnapshots.length + 1}`,
      instrumentId: options.instrumentId,
      timeframe: options.timeframe,
      cutoffTs: options.cutoffTs,
      reason,
      sha256: "a".repeat(64),
      createdTs: options.cutoffTs,
      barCount: view.bars.length,
      derivativeCount: 0,
      ...(freezeOptions?.pluginContext !== undefined
        ? { pluginContext: freezeOptions.pluginContext }
        : {}),
      view,
    };
    this.frozenSnapshots.push(snap);
    return snap;
  }

  async getEvidenceSnapshot(snapshotId: string): Promise<EvidenceSnapshot | null> {
    return this.frozenSnapshots.find((s) => s.snapshotId === snapshotId) ?? null;
  }
}

describe("Generic indicator_condition Alert Engine (DeterministicCore)", () => {
  it("evaluates threshold (gt/lt) strictly on_bar_close, freezes snapshot with rule indicator context, and ignores forming ticks", async () => {
    const closes = ["100", "101", "102", "103", "104"];
    const bars = closes.map((c, i) => makeBar(i, c, c, c, c));
    const df = new InMemoryDataFoundation(bars.slice(0, 4));
    const core = new DeterministicCore({
      dataFoundation: df,
      now: () => bars[4]!.tsAvailable,
    });

    const events: CoreEvent[] = [];
    core.eventStream.subscribe((ev) => events.push(ev));

    await core.upsertAlertRule({
      alertId: "alert-rsi-gt-70",
      instrumentId: bars[0]!.instrumentId,
      timeframe: "1m",
      name: "RSI(3) > 70",
      condition: {
        kind: "indicator_condition",
        lhs: { kind: "series", pluginId: "classic.rsi", seriesKey: "rsi", params: { length: 3 } },
        op: "gt",
        rhs: { kind: "constant", value: assertDecimalStr("70") },
        evaluationMode: "on_bar_close",
      },
      source: "AI",
      status: "active",
      enabled: true,
      cooldownMs: 0,
      createdTs: bars[0]!.tsAvailable,
      updatedTs: bars[0]!.tsAvailable,
    });

    // Forming bar (isBarClosed: false) must NEVER trigger indicator_condition
    const forming = makeBar(4, "104", "120", "104", "120", {
      isClosed: false,
      tsAvailable: bars[3]!.tsAvailable + 10_000,
    });
    df.bars.push(forming);
    const formingTriggers = await core.processMarketTick({
      instrumentId: forming.instrumentId,
      timeframe: "1m",
      tsEvent: forming.tsEvent,
      tsAvailable: forming.tsAvailable,
      bar: forming,
      isBarClosed: false,
    });
    expect(formingTriggers).toHaveLength(0);

    // Replace forming bar with closed bar (strictly rising closes -> RSI(3) = 100 > 70)
    df.bars.pop();
    df.bars.push(bars[4]!);
    const closedTriggers = await core.processMarketTick({
      instrumentId: bars[4]!.instrumentId,
      timeframe: "1m",
      tsEvent: bars[4]!.tsEvent,
      tsAvailable: bars[4]!.tsAvailable,
      bar: bars[4]!,
      isBarClosed: true,
    });

    expect(closedTriggers).toHaveLength(1);
    expect(closedTriggers[0]!.alertId).toBe("alert-rsi-gt-70");
    expect(closedTriggers[0]!.pluginId).toBe("classic.rsi");
    expect(events.some((e) => e.type === "alert.triggered")).toBe(true);

    const frozen = df.frozenSnapshots[0]!;
    expect(frozen.reason).toBe("ALERT_TRIGGER");
    expect(frozen.pluginContext).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pluginId: "classic.rsi",
          instanceId: "alert:alert-rsi-gt-70:lhs",
          enabled: true,
          classic: true,
          source: "AI",
          params: expect.objectContaining({ length: 3 }),
        }),
      ]),
    );

    core.close();
  });

  it("supports price vs indicator crossing and dual-series EMA(3) cross_above/cross_below EMA(6) with snapshot replay", async () => {
    // Price drops first so EMA(3) < EMA(6), then surges so EMA(3) crosses above EMA(6), then plunges for cross_below.
    const closes = [
      "100",
      "99",
      "98",
      "97",
      "96",
      "95",
      "94",
      "93",
      "92",
      "102", // bar 9: sharp rise -> price crosses above EMA(5) & EMA(3) crosses above EMA(6)
      "80", // bar 10: sharp drop -> EMA(3) crosses below EMA(6)
    ];
    const bars = closes.map((c, i) => makeBar(i, c, c, c, c));
    const df = new InMemoryDataFoundation(bars.slice(0, 9));
    const core = new DeterministicCore({
      dataFoundation: df,
      now: () => bars[10]!.tsAvailable,
    });

    await core.upsertAlertRule({
      alertId: "alert-price-cross-ema",
      instrumentId: bars[0]!.instrumentId,
      timeframe: "1m",
      name: "Close cross above EMA(5)",
      condition: {
        kind: "indicator_condition",
        lhs: { kind: "price", field: "close" },
        op: "cross_above",
        rhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 5 } },
        evaluationMode: "on_bar_close",
      },
      source: "HUMAN",
      status: "active",
      enabled: true,
      cooldownMs: 0,
      createdTs: bars[0]!.tsAvailable,
      updatedTs: bars[0]!.tsAvailable,
    });

    await core.upsertAlertRule({
      alertId: "alert-ema-golden-cross",
      instrumentId: bars[0]!.instrumentId,
      timeframe: "1m",
      name: "EMA(3) cross above EMA(6)",
      condition: {
        kind: "indicator_condition",
        lhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 3 } },
        op: "cross_above",
        rhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 6 } },
        evaluationMode: "on_bar_close",
      },
      source: "SCRIPT",
      status: "active",
      enabled: true,
      cooldownMs: 0,
      createdTs: bars[0]!.tsAvailable,
      updatedTs: bars[0]!.tsAvailable,
    });

    await core.upsertAlertRule({
      alertId: "alert-ema-death-cross",
      instrumentId: bars[0]!.instrumentId,
      timeframe: "1m",
      name: "EMA(3) cross below EMA(6)",
      condition: {
        kind: "indicator_condition",
        lhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 3 } },
        op: "cross_below",
        rhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 6 } },
        evaluationMode: "on_bar_close",
      },
      source: "HUMAN",
      status: "active",
      enabled: true,
      cooldownMs: 0,
      createdTs: bars[0]!.tsAvailable,
      updatedTs: bars[0]!.tsAvailable,
    });

    // Bar 9 triggers price cross_above EMA(5) AND EMA(3) cross_above EMA(6)
    df.bars.push(bars[9]!);
    const bar9Triggers = await core.processMarketTick({
      instrumentId: bars[9]!.instrumentId,
      timeframe: "1m",
      tsEvent: bars[9]!.tsEvent,
      tsAvailable: bars[9]!.tsAvailable,
      bar: bars[9]!,
      isBarClosed: true,
    });
    expect(bar9Triggers.map((t) => t.alertId).sort()).toEqual([
      "alert-ema-golden-cross",
      "alert-price-cross-ema",
    ]);

    // Verify frozen snapshot for golden cross replays both EMA(3) and EMA(6)
    const goldenSnap = df.frozenSnapshots.find((s) =>
      s.pluginContext?.some((e) => e.instanceId === "alert:alert-ema-golden-cross:lhs"),
    )!;
    expect(goldenSnap).toBeDefined();
    const replay = await core.computeSnapshotReplay(goldenSnap);
    expect(replay.parameterSource).toBe("SNAPSHOT_CONTEXT");
    const fastVal = Number(
      replay.seriesByInstance!["alert:alert-ema-golden-cross:lhs"]![9]!.values.ema,
    );
    const slowVal = Number(
      replay.seriesByInstance!["alert:alert-ema-golden-cross:rhs"]![9]!.values.ema,
    );
    expect(fastVal).toBeGreaterThan(slowVal);

    // Bar 10 triggers EMA(3) cross_below EMA(6)
    df.bars.push(bars[10]!);
    const bar10Triggers = await core.processMarketTick({
      instrumentId: bars[10]!.instrumentId,
      timeframe: "1m",
      tsEvent: bars[10]!.tsEvent,
      tsAvailable: bars[10]!.tsAvailable,
      bar: bars[10]!,
      isBarClosed: true,
    });
    expect(bar10Triggers.map((t) => t.alertId)).toEqual(["alert-ema-death-cross"]);

    core.close();
  });

  it("isolates rule-owned params from chart/plugin config changes and respects cooldowns", async () => {
    const closes = ["100", "99", "98", "97", "96", "95", "94", "105", "106"];
    const bars = closes.map((c, i) => makeBar(i, c, c, c, c));
    const df = new InMemoryDataFoundation(bars.slice(0, 7));
    const core = new DeterministicCore({
      dataFoundation: df,
      now: () => bars[8]!.tsAvailable,
    });

    // Chart plugin config sets classic.ema length=50 (and disabled) and multi-instance length=100;
    // the alert rule owns length=3 and must NEVER read CoreStateStore configs!
    await core.setPluginConfig({
      pluginId: "classic.ema",
      enabled: false,
      params: { length: 50 },
      updatedTs: bars[0]!.tsAvailable,
    });
    await core.setPluginConfig({
      pluginId: "classic.ema",
      instanceId: "chart-ema-100",
      enabled: true,
      params: { length: 100 },
      updatedTs: bars[0]!.tsAvailable,
    });

    await core.upsertAlertRule({
      alertId: "alert-isolated-params",
      instrumentId: bars[0]!.instrumentId,
      timeframe: "1m",
      name: "Close > EMA(3) with cooldown",
      condition: {
        kind: "indicator_condition",
        lhs: { kind: "price", field: "close" },
        op: "gt",
        rhs: { kind: "series", pluginId: "classic.ema", seriesKey: "ema", params: { length: 3 } },
        evaluationMode: "on_bar_close",
      },
      source: "HUMAN",
      status: "active",
      enabled: true,
      cooldownMs: 120_000,
      createdTs: bars[0]!.tsAvailable,
      updatedTs: bars[0]!.tsAvailable,
    });

    // Bar 7 closes at 105 > EMA(3) -> fires!
    // (With length=50 or length=100, EMA would be warmup null and never trigger!)
    df.bars.push(bars[7]!);
    const trig7 = await core.processMarketTick({
      instrumentId: bars[7]!.instrumentId,
      timeframe: "1m",
      tsEvent: bars[7]!.tsEvent,
      tsAvailable: bars[7]!.tsAvailable,
      bar: bars[7]!,
      isBarClosed: true,
    });
    expect(trig7).toHaveLength(1);

    // Mutate chart plugin config again -> must NOT affect alert rule or bypass cooldown
    await core.setPluginConfig({
      pluginId: "classic.ema",
      instanceId: "chart-ema-100",
      enabled: true,
      params: { length: 200 },
      updatedTs: bars[7]!.tsAvailable,
    });

    // Bar 8 is only 60s later (< 120s cooldown) -> suppressed
    df.bars.push(bars[8]!);
    const trig8 = await core.processMarketTick({
      instrumentId: bars[8]!.instrumentId,
      timeframe: "1m",
      tsEvent: bars[8]!.tsEvent,
      tsAvailable: bars[8]!.tsAvailable,
      bar: bars[8]!,
      isBarClosed: true,
    });
    expect(trig8).toHaveLength(0);

    core.close();
  });

  it("enforces 9-decimal comparison rounding and prevents false triggers on NaN/warmup bars", async () => {
    const bars = [
      makeBar(0, "50", "50", "50", "50"),
      makeBar(1, "50.0000000004", "50.0000000004", "50.0000000004", "50.0000000004"),
      makeBar(2, "50.000000002", "50.000000002", "50.000000002", "50.000000002"),
    ];
    const df = new InMemoryDataFoundation(bars.slice(0, 1));
    const registry = new PluginRegistry();
    registry.registerPlugin({
      manifest: {
        id: "indicator.warmup-probe",
        version: "1.0.0",
        kind: "indicator",
        displayName: "Warmup Probe",
        paramsSchema: {},
      },
      compute: (ctx) => ({
        series: {
          // Bar 0 is warmup null, bar 1+ returns close verbatim
          val: ctx.bars.map((b, i) => ({
            tsEvent: b.tsEvent,
            value: i === 0 ? null : b.close,
          })),
        },
      }),
    });

    const core = new DeterministicCore({
      dataFoundation: df,
      registry,
      now: () => bars[2]!.tsAvailable,
    });

    // 1. Warmup safety: rule should NOT trigger on bar 0 (null) or on transition null -> 50.0000000004
    await core.upsertAlertRule({
      alertId: "alert-9dec-cross",
      instrumentId: bars[0]!.instrumentId,
      timeframe: "1m",
      name: "Probe cross above 50",
      condition: {
        kind: "indicator_condition",
        lhs: { kind: "series", pluginId: "indicator.warmup-probe", seriesKey: "val", params: {} },
        op: "cross_above",
        rhs: { kind: "constant", value: assertDecimalStr("50") },
        evaluationMode: "on_bar_close",
      },
      source: "HUMAN",
      status: "active",
      enabled: true,
      cooldownMs: 0,
      createdTs: bars[0]!.tsAvailable,
      updatedTs: bars[0]!.tsAvailable,
    });

    await core.upsertAlertRule({
      alertId: "alert-9dec-gt",
      instrumentId: bars[0]!.instrumentId,
      timeframe: "1m",
      name: "Probe gt 50",
      condition: {
        kind: "indicator_condition",
        lhs: { kind: "series", pluginId: "indicator.warmup-probe", seriesKey: "val", params: {} },
        op: "gt",
        rhs: { kind: "constant", value: assertDecimalStr("50") },
        evaluationMode: "on_bar_close",
      },
      source: "HUMAN",
      status: "active",
      enabled: true,
      cooldownMs: 0,
      createdTs: bars[0]!.tsAvailable,
      updatedTs: bars[0]!.tsAvailable,
    });

    // Bar 0: warmup null -> neither rule triggers
    const t0 = await core.processMarketTick({
      instrumentId: bars[0]!.instrumentId,
      timeframe: "1m",
      tsEvent: bars[0]!.tsEvent,
      tsAvailable: bars[0]!.tsAvailable,
      bar: bars[0]!,
      isBarClosed: true,
    });
    expect(t0).toHaveLength(0);

    // Bar 1: 50.0000000004 rounds to 50.000000000 (9-decimal equality) -> neither cross_above nor gt fires!
    df.bars.push(bars[1]!);
    const t1 = await core.processMarketTick({
      instrumentId: bars[1]!.instrumentId,
      timeframe: "1m",
      tsEvent: bars[1]!.tsEvent,
      tsAvailable: bars[1]!.tsAvailable,
      bar: bars[1]!,
      isBarClosed: true,
    });
    expect(t1).toHaveLength(0);

    // Bar 2: 50.000000002 exceeds 50 at the 9th decimal -> both cross_above (from 50.000000000) and gt fire!
    df.bars.push(bars[2]!);
    const t2 = await core.processMarketTick({
      instrumentId: bars[2]!.instrumentId,
      timeframe: "1m",
      tsEvent: bars[2]!.tsEvent,
      tsAvailable: bars[2]!.tsAvailable,
      bar: bars[2]!,
      isBarClosed: true,
    });
    expect(t2.map((t) => t.alertId).sort()).toEqual(["alert-9dec-cross", "alert-9dec-gt"]);

    core.close();
  });

  it("catches first pullback with lte/gte after a breakout bar spanning the threshold and auto-deactivates triggerOnce rules", async () => {
    // Bar 0: breakout bar whose wick spans 48828.3 (low 48600 < 48828.3 < close 49354.7)
    // Bar 1: first pullback penetrates to 48800 -> cross_below misses, lte triggers
    // Bar 2: deeper pullback to 48455 -> triggerOnce lte rule stays deactivated even with cooldownMs: 0, cross_below still misses
    // Bar 3: bounce touches exactly 50010 -> gte triggers on exact equality and auto-deactivates
    // Bar 4: pushes to 50020 -> gte triggerOnce stays silent
    const bars = [
      makeBar(0, "48700", "49500", "48600", "49354.7"),
      makeBar(1, "49354.7", "49400", "48800", "49100"),
      makeBar(2, "49100", "49200", "48455", "48664.5"),
      makeBar(3, "49800", "50010", "49750", "49850"),
      makeBar(4, "49850", "50020", "49800", "49900"),
    ];
    const df = new InMemoryDataFoundation(bars.slice(0, 1));
    const core = new DeterministicCore({
      dataFoundation: df,
      now: () => bars[4]!.tsAvailable,
    });
    const events: CoreEvent[] = [];
    core.eventStream.subscribe((ev) => events.push(ev));

    await core.upsertAlertRule({
      alertId: "alert-pullback-cross-miss",
      instrumentId: bars[0]!.instrumentId,
      timeframe: "1m",
      name: "Cross below miss",
      condition: {
        kind: "indicator_condition",
        lhs: { kind: "price", field: "low" },
        op: "cross_below",
        rhs: { kind: "constant", value: assertDecimalStr("48828.3") },
        evaluationMode: "on_bar_close",
      },
      source: "AI",
      status: "active",
      enabled: true,
      cooldownMs: 0,
      createdTs: bars[0]!.tsAvailable,
      updatedTs: bars[0]!.tsAvailable,
    });

    await core.upsertAlertRule({
      alertId: "alert-pullback-lte-once",
      instrumentId: bars[0]!.instrumentId,
      timeframe: "1m",
      name: "First pullback lte once",
      condition: {
        kind: "indicator_condition",
        lhs: { kind: "price", field: "low" },
        op: "lte",
        rhs: { kind: "constant", value: assertDecimalStr("48828.3") },
        evaluationMode: "on_bar_close",
      },
      source: "AI",
      status: "active",
      enabled: true,
      cooldownMs: 0,
      triggerOnce: true,
      createdTs: bars[0]!.tsAvailable,
      updatedTs: bars[0]!.tsAvailable,
    });

    await core.upsertAlertRule({
      alertId: "alert-retest-gte-once",
      instrumentId: bars[0]!.instrumentId,
      timeframe: "1m",
      name: "Short retest gte once",
      condition: {
        kind: "indicator_condition",
        lhs: { kind: "price", field: "high" },
        op: "gte",
        rhs: { kind: "constant", value: assertDecimalStr("50010") },
        evaluationMode: "on_bar_close",
      },
      source: "AI",
      status: "active",
      enabled: true,
      cooldownMs: 0,
      triggerOnce: true,
      createdTs: bars[3]!.tsAvailable,
      updatedTs: bars[3]!.tsAvailable,
    });

    // Bar 1: exact touch after breakout bar spanning 48828.3
    df.bars.push(bars[1]!);
    const t1 = await core.processMarketTick({
      instrumentId: bars[1]!.instrumentId,
      timeframe: "1m",
      tsEvent: bars[1]!.tsEvent,
      tsAvailable: bars[1]!.tsAvailable,
      bar: bars[1]!,
      isBarClosed: true,
    });
    expect(t1.map((t) => t.alertId)).toEqual(["alert-pullback-lte-once"]);

    const updatedEvtIdx = events.findIndex(
      (e) =>
        e.type === "alert.updated" &&
        e.alert.alertId === "alert-pullback-lte-once" &&
        e.alert.status === "deactivated",
    );
    const triggeredEvtIdx = events.findIndex(
      (e) => e.type === "alert.triggered" && e.trigger.alertId === "alert-pullback-lte-once",
    );
    expect(updatedEvtIdx).toBeGreaterThanOrEqual(0);
    expect(triggeredEvtIdx).toBeGreaterThan(updatedEvtIdx);

    const savedAfter = (await core.listAlertRules(bars[0]!.instrumentId, { includeDeactivated: true })).find(
      (r) => r.alertId === "alert-pullback-lte-once",
    );
    expect(savedAfter?.status).toBe("deactivated");
    expect(savedAfter?.enabled).toBe(false);
    expect(savedAfter?.triggerOnce).toBe(true);

    // Bar 2: penetrates below 48828.3; triggerOnce rule must NOT fire again, cross_below still misses
    df.bars.push(bars[2]!);
    const t2 = await core.processMarketTick({
      instrumentId: bars[2]!.instrumentId,
      timeframe: "1m",
      tsEvent: bars[2]!.tsEvent,
      tsAvailable: bars[2]!.tsAvailable,
      bar: bars[2]!,
      isBarClosed: true,
    });
    expect(t2).toHaveLength(0);

    // Bar 3 (high 50010 exact touch) -> gte triggers once and deactivates; Bar 4 (high 50020) stays silent
    df.bars.push(bars[3]!);
    const t3 = await core.processMarketTick({
      instrumentId: bars[3]!.instrumentId,
      timeframe: "1m",
      tsEvent: bars[3]!.tsEvent,
      tsAvailable: bars[3]!.tsAvailable,
      bar: bars[3]!,
      isBarClosed: true,
    });
    expect(t3.map((t) => t.alertId)).toEqual(["alert-retest-gte-once"]);

    df.bars.push(bars[4]!);
    const t4 = await core.processMarketTick({
      instrumentId: bars[4]!.instrumentId,
      timeframe: "1m",
      tsEvent: bars[4]!.tsEvent,
      tsAvailable: bars[4]!.tsAvailable,
      bar: bars[4]!,
      isBarClosed: true,
    });
    expect(t4).toHaveLength(0);
    expect(core.getManagedStreamKeys()).not.toContain(`${bars[0]!.instrumentId}:1m`);

    core.close();
  });

  it("drops the managed 15m stream when the last active triggerOnce 15m rule auto-deactivates", async () => {
    const inst = makeInstrument();
    const t0 = 1_700_000_000_000;
    const tf15m = 15 * 60_000;
    const bar0: BarRecord = {
      instrumentId: inst.instrumentId,
      timeframe: "15m",
      tsEvent: t0,
      tsAvailable: t0 + tf15m,
      open: assertDecimalStr("49000"),
      high: assertDecimalStr("49500"),
      low: assertDecimalStr("48500"),
      close: assertDecimalStr("49300"),
      volume: assertDecimalStr("10"),
      isClosed: true,
    };
    const bar1: BarRecord = {
      instrumentId: inst.instrumentId,
      timeframe: "15m",
      tsEvent: t0 + tf15m,
      tsAvailable: t0 + 2 * tf15m,
      open: assertDecimalStr("49300"),
      high: assertDecimalStr("49350"),
      low: assertDecimalStr("48800"),
      close: assertDecimalStr("49000"),
      volume: assertDecimalStr("10"),
      isClosed: true,
    };
    const df = new InMemoryDataFoundation([bar0]);
    const core = new DeterministicCore({ dataFoundation: df, now: () => bar1.tsAvailable });

    await core.upsertAlertRule({
      alertId: "alert-15m-once",
      instrumentId: inst.instrumentId,
      timeframe: "15m",
      name: "15m pullback once",
      condition: {
        kind: "indicator_condition",
        lhs: { kind: "price", field: "low" },
        op: "lte",
        rhs: { kind: "constant", value: assertDecimalStr("48828.3") },
        evaluationMode: "on_bar_close",
      },
      source: "AI",
      status: "active",
      enabled: true,
      cooldownMs: 0,
      triggerOnce: true,
      createdTs: bar0.tsAvailable,
      updatedTs: bar0.tsAvailable,
    });
    expect(core.getManagedStreamKeys()).toContain(`${inst.instrumentId}:1m`);
    expect(core.getManagedStreamKeys()).not.toContain(`${inst.instrumentId}:15m`);
    expect(core.getBarConsolidator().getTargetTimeframes(inst.instrumentId)).toContain("15m");

    df.bars.push(bar1);
    const triggers = await core.processMarketTick({
      instrumentId: inst.instrumentId,
      timeframe: "15m",
      tsEvent: bar1.tsEvent,
      tsAvailable: bar1.tsAvailable,
      bar: bar1,
      isBarClosed: true,
    });
    expect(triggers.map((t) => t.alertId)).toEqual(["alert-15m-once"]);
    expect(core.getManagedStreamKeys()).not.toContain(`${inst.instrumentId}:1m`);
    expect(core.getBarConsolidator().getTargetTimeframes(inst.instrumentId)).toEqual([]);

    core.close();
  });
});
