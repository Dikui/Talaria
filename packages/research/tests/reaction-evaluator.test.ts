/**
 * Spec tests for decimal.js forward structure & signal reaction evaluation.
 * Provenance: Ticket 05, docs/architecture.md §4.4.
 * Scale: small | Kind: spec
 */
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertDecimalStr,
  type BarRecord,
  type DataFoundationPort,
  type EvidenceSnapshot,
  type Instrument,
  type MarketTickEvent,
  type PitQueryOptions,
  type PointInTimeView,
  type SnapshotReason,
} from "@talaria/types";
import type { ChartOverlayPrimitive, PluginSignalEmission } from "@talaria/plugin-sdk";
import { PluginRegistry } from "@talaria/core";
import {
  createResearchScanner,
  evaluateSignalEmissionReaction,
  evaluateStructureOverlayReaction,
  summarizeHits,
} from "../src/index.js";

const BASE_TS = 1_700_000_000_000;
const STEP_MS = 900_000;

function bar(
  idx: number,
  open: string,
  high: string,
  low: string,
  close: string,
): BarRecord {
  const tsEvent = BASE_TS + idx * STEP_MS;
  return {
    instrumentId: "BTC-USDT-PERP",
    timeframe: "15m",
    tsEvent,
    tsAvailable: tsEvent + STEP_MS,
    open: assertDecimalStr(open),
    high: assertDecimalStr(high),
    low: assertDecimalStr(low),
    close: assertDecimalStr(close),
    volume: assertDecimalStr("10"),
    isClosed: true,
  };
}

function createInMemoryPort(bars: readonly BarRecord[]): DataFoundationPort {
  const inst: Instrument = {
    instrumentId: "BTC-USDT-PERP",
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
  return {
    instruments: {
      get: (id) => (id === inst.instrumentId ? inst : null),
      list: () => [inst],
      findBySymbol: () => inst,
    },
    async *subscribeRealtime(): AsyncIterable<MarketTickEvent> {
      throw new Error("read-only");
    },
    async queryPit(options: PitQueryOptions): Promise<PointInTimeView> {
      const visible = bars
        .filter((b) => b.tsAvailable <= options.cutoffTs)
        .slice(-options.limitBars);
      return {
        instrument: inst,
        timeframe: options.timeframe,
        cutoffTs: options.cutoffTs,
        bars: visible,
        derivatives: [],
      };
    },
    async freezeEvidenceSnapshot(_opts: PitQueryOptions, _reason: SnapshotReason): Promise<EvidenceSnapshot> {
      throw new Error("read-only");
    },
    async getEvidenceSnapshot(): Promise<EvidenceSnapshot | null> {
      return null;
    },
  };
}

describe("Forward Structure & Signal Reaction Evaluator", () => {
  it("evaluates key_level support bounce vs break-through with exact decimal.js MFE/MAE", () => {
    const activationBar = bar(0, "104", "105", "103", "104");
    const levelOverlay: ChartOverlayPrimitive = {
      key: "swing-low:100",
      kind: "key_level",
      title: "Swing Low (100)",
      geometry: { kind: "key_level", price: assertDecimalStr("100"), startTs: BASE_TS },
    };

    // Bounce case: touches 100, closes 105 (+5%), next bar rises to 110 (+10%) with low 99 (-1%)
    const bounceHit = evaluateStructureOverlayReaction({
      pluginId: "structure.swing-key-level",
      pluginKind: "structure",
      overlay: levelOverlay,
      activationBar,
      forwardBars: [
        bar(1, "104", "104", "100", "105"),
        bar(2, "105", "110", "99", "108"),
      ],
      touchTolerancePct: assertDecimalStr("0.001"),
    });

    expect(bounceHit.touched).toBe(true);
    expect(bounceHit.bounced).toBe(true);
    expect(bounceHit.broken).toBe(false);
    expect(bounceHit.direction).toBe("bullish");
    expect(bounceHit.mfePct).toBe("10");
    expect(bounceHit.maePct).toBe("1");

    // Break-through case: drops through 100 and closes at 95 (-5%), low 94 (-6%)
    const breakHit = evaluateStructureOverlayReaction({
      pluginId: "structure.swing-key-level",
      pluginKind: "structure",
      overlay: levelOverlay,
      activationBar,
      forwardBars: [
        bar(1, "104", "104", "94", "95"),
        bar(2, "95", "96", "92", "93"),
      ],
      touchTolerancePct: assertDecimalStr("0.001"),
    });

    expect(breakHit.touched).toBe(true);
    expect(breakHit.bounced).toBe(false);
    expect(breakHit.broken).toBe(true);
    expect(breakHit.mfePct).toBe("0");
    expect(breakHit.maePct).toBe("8");
  });

  it("evaluates zone, trendline, and channel structures using decimal.js interpolation", () => {
    const activationBar = bar(2, "108", "109", "107", "108");

    const zoneOverlay: ChartOverlayPrimitive = {
      key: "fvg-bullish:100-104",
      kind: "zone",
      title: "Bullish FVG (100-104)",
      geometry: {
        kind: "zone",
        lowerPrice: assertDecimalStr("100"),
        upperPrice: assertDecimalStr("104"),
        startTs: BASE_TS,
      },
    };
    const zoneHit = evaluateStructureOverlayReaction({
      pluginId: "structure.fvg",
      pluginKind: "structure",
      overlay: zoneOverlay,
      activationBar,
      forwardBars: [
        bar(3, "108", "108", "102", "106"), // enters zone [100,104], closes back above 104
        bar(4, "106", "112.2", "105", "111"), // mid=102 -> (112.2-102)/102*100 = 10%
      ],
      touchTolerancePct: assertDecimalStr("0"),
    });
    expect(zoneHit.touched).toBe(true);
    expect(zoneHit.bounced).toBe(true);
    expect(zoneHit.broken).toBe(false);
    expect(zoneHit.referencePrice).toBe("102");
    expect(zoneHit.mfePct).toBe("10");
    expect(zoneHit.maePct).toBe("0");

    // Ascending support trendline: (idx 0, 90) -> (idx 2, 100), slope +5 per bar
    // At idx 4, projected price = 110.
    const trendlineOverlay: ChartOverlayPrimitive = {
      key: "trendline:asc",
      kind: "trendline",
      title: "Ascending Support",
      geometry: {
        kind: "trendline",
        start: { ts: BASE_TS, price: assertDecimalStr("90") },
        end: { ts: BASE_TS + 2 * STEP_MS, price: assertDecimalStr("100") },
        extendRight: true,
        priceScaleMode: "linear",
      },
    };
    const tlActivation = bar(2, "105", "106", "104", "106");
    const tlHit = evaluateStructureOverlayReaction({
      pluginId: "structure.trendline",
      pluginKind: "structure",
      overlay: trendlineOverlay,
      activationBar: tlActivation,
      forwardBars: [
        bar(3, "106", "112", "107", "112"), // line at 105, no touch (low 107 > 105)
        bar(4, "112", "115", "110", "114"), // line at 110, touches low=110, bounces close=114
        bar(5, "114", "121", "113", "120"), // (121 - 110) / 110 * 100 = 10%
      ],
      touchTolerancePct: assertDecimalStr("0"),
    });
    expect(tlHit.touched).toBe(true);
    expect(tlHit.touchTs).toBe(BASE_TS + 4 * STEP_MS);
    expect(tlHit.bounced).toBe(true);
    expect(tlHit.referencePrice).toBe("110");
    expect(tlHit.mfePct).toBe("10");

    // Horizontal channel [100, 110] approached from inside/above upper boundary at idx 3
    const channelOverlay: ChartOverlayPrimitive = {
      key: "channel:flat",
      kind: "channel",
      title: "Flat Channel",
      geometry: {
        kind: "channel",
        upperStart: { ts: BASE_TS, price: assertDecimalStr("110") },
        upperEnd: { ts: BASE_TS + 2 * STEP_MS, price: assertDecimalStr("110") },
        lowerStart: { ts: BASE_TS, price: assertDecimalStr("100") },
        lowerEnd: { ts: BASE_TS + 2 * STEP_MS, price: assertDecimalStr("100") },
        extendRight: true,
      },
    };
    const chHit = evaluateStructureOverlayReaction({
      pluginId: "structure.channel",
      pluginKind: "structure",
      overlay: channelOverlay,
      activationBar: bar(2, "112", "114", "112", "113"),
      forwardBars: [
        bar(3, "113", "113", "105", "111"), // enters channel [100,110] from above and closes > 110
      ],
      touchTolerancePct: assertDecimalStr("0"),
    });
    expect(chHit.touched).toBe(true);
    expect(chHit.bounced).toBe(true);
    expect(chHit.referencePrice).toBe("105");
  });

  it("P2-4: does not project trendline or channel past end anchor when extendRight is omitted", () => {
    const activationBar = bar(2, "105", "106", "104", "106");
    const omittedTrendline: ChartOverlayPrimitive = {
      key: "trendline:no-extend",
      kind: "trendline",
      title: "Trendline Default Extend",
      geometry: {
        kind: "trendline",
        start: { ts: BASE_TS, price: assertDecimalStr("90") },
        end: { ts: BASE_TS + 2 * STEP_MS, price: assertDecimalStr("100") },
      },
    };
    const tlPastEnd = evaluateStructureOverlayReaction({
      pluginId: "structure.trendline",
      pluginKind: "structure",
      overlay: omittedTrendline,
      activationBar,
      forwardBars: [
        bar(3, "106", "106", "100", "104"), // would touch 105 if extended right, but omitted extendRight=false
        bar(4, "104", "112", "104", "110"),
      ],
      touchTolerancePct: assertDecimalStr("0"),
    });
    expect(tlPastEnd.touched).toBe(false);

    const omittedChannel: ChartOverlayPrimitive = {
      key: "channel:no-extend",
      kind: "channel",
      title: "Channel Default Extend",
      geometry: {
        kind: "channel",
        upperStart: { ts: BASE_TS, price: assertDecimalStr("110") },
        upperEnd: { ts: BASE_TS + 2 * STEP_MS, price: assertDecimalStr("110") },
        lowerStart: { ts: BASE_TS, price: assertDecimalStr("100") },
        lowerEnd: { ts: BASE_TS + 2 * STEP_MS, price: assertDecimalStr("100") },
      },
    };
    const chPastEnd = evaluateStructureOverlayReaction({
      pluginId: "structure.channel",
      pluginKind: "structure",
      overlay: omittedChannel,
      activationBar: bar(2, "112", "114", "112", "113"),
      forwardBars: [bar(3, "113", "113", "105", "111")],
      touchTolerancePct: assertDecimalStr("0"),
    });
    expect(chPastEnd.touched).toBe(false);
  });

  it("evaluates signal emissions and computes exact summary mean/median MFE/MAE & rates", () => {
    const sig1: PluginSignalEmission = {
      signalName: "structure_touch_support",
      tsEvent: BASE_TS + STEP_MS,
      price: assertDecimalStr("100"),
      direction: "bullish",
      metadata: {
        structureKind: "key_level",
        structureKey: "swing-low:100",
        eventKind: "touch",
        levelPrice: assertDecimalStr("100"),
      },
    };
    const sig2: PluginSignalEmission = {
      signalName: "structure_touch_resistance",
      tsEvent: BASE_TS + 2 * STEP_MS,
      price: assertDecimalStr("200"),
      direction: "bearish",
      metadata: {
        structureKind: "key_level",
        structureKey: "swing-high:200",
        eventKind: "touch",
        levelPrice: assertDecimalStr("200"),
      },
    };

    const hit1 = evaluateSignalEmissionReaction({
      pluginId: "signal.custom-reaction",
      pluginKind: "signal",
      signal: sig1,
      activationBar: bar(1, "102", "103", "99.5", "100"),
      forwardBars: [bar(2, "100", "104", "99", "103")], // MFE = 4%, MAE = 1%, bounced = true
      touchTolerancePct: assertDecimalStr("0"),
    });
    const hit2 = evaluateSignalEmissionReaction({
      pluginId: "signal.custom-reaction",
      pluginKind: "signal",
      signal: sig2,
      activationBar: bar(2, "198", "200.5", "197", "200"),
      forwardBars: [bar(3, "200", "206", "194", "205")], // bearish: MFE = (200-194)/200*100 = 3%, MAE = 3%, broken = true
      touchTolerancePct: assertDecimalStr("0"),
    });

    expect(hit1.bounced).toBe(true);
    expect(hit1.mfePct).toBe("4");
    expect(hit1.maePct).toBe("1");

    expect(hit2.broken).toBe(true);
    expect(hit2.mfePct).toBe("3");
    expect(hit2.maePct).toBe("3");

    const summary = summarizeHits([hit1, hit2]);
    expect(summary.totalEvents).toBe(2);
    expect(summary.touches).toBe(2);
    expect(summary.bounces).toBe(1);
    expect(summary.breaks).toBe(1);
    expect(summary.touchRate).toBe("1");
    expect(summary.bounceRate).toBe("0.5");
    expect(summary.breakRate).toBe("0.5");
    expect(summary.meanMfePct).toBe("3.5");
    expect(summary.medianMfePct).toBe("3.5");
    expect(summary.meanMaePct).toBe("2");
    expect(summary.medianMaePct).toBe("2");
  });

  it("scans multiple built-in plugins (fvg, swing-key-level, bos-choch) and produces byPlugin breakdown", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pluginsDir = path.resolve(here, "../../../plugins");
    const registry = new PluginRegistry({ pluginsDir });
    await registry.reload();

    // Construct bars with both an unfilled bullish FVG (bars 0..2) and swing low/high
    const bars: BarRecord[] = [
      bar(0, "100", "102", "99", "101"),
      bar(1, "101", "108", "101", "107"),
      bar(2, "107", "110", "105", "109"), // bullish FVG [102, 105]
      bar(3, "109", "115", "108", "114"), // potential swing high 115
      bar(4, "114", "114", "107", "108"),
      bar(5, "108", "109", "103", "106"), // enters FVG [102, 105], triggers fvg_touch_bullish
      bar(6, "106", "113", "105", "112"), // bounces up
      bar(7, "112", "114", "110", "113"),
    ];

    const scanner = createResearchScanner({
      dataFoundation: createInMemoryPort(bars),
      registry,
    });
    const report = await scanner.scan({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      startTs: bars[0]!.tsEvent,
      endTs: bars[7]!.tsEvent,
      pluginIds: ["structure.fvg", "structure.swing-key-level", "structure.bos-choch"],
      pluginParams: {
        "structure.swing-key-level": { confirmBars: 1, maxLevels: 10 },
        "structure.bos-choch": { confirmBars: 1 },
      },
      horizonBars: 4,
      warmupBars: 20,
      touchTolerancePct: assertDecimalStr("0"),
    });

    expect(Object.keys(report.byPlugin).sort()).toEqual([
      "structure.bos-choch",
      "structure.fvg",
      "structure.swing-key-level",
    ]);
    expect(report.byPlugin["structure.fvg"]!.summary.touches).toBeGreaterThanOrEqual(1);
    expect(report.byPlugin["structure.fvg"]!.summary.bounces).toBeGreaterThanOrEqual(1);
    expect(report.summary.totalEvents).toBe(report.hits.length);
  });

  it("scans structure.bos-choch and structure.confluence-band via ResearchScanner with multi-timeframe PIT data", async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pluginsDir = path.resolve(here, "../../../plugins");
    const registry = new PluginRegistry({ pluginsDir });
    await registry.reload();

    const h4Step = 14_400_000;
    const h1Step = 3_600_000;
    const m15Step = 900_000;
    const t0 = 1_700_006_400_000; // aligned to 4h boundary

    const makeTfBar = (
      tf: "15m" | "1h" | "4h",
      stepMs: number,
      idx: number,
      open: string,
      high: string,
      low: string,
      close: string,
    ): BarRecord => {
      const tsEvent = t0 + idx * stepMs;
      return {
        instrumentId: "BTC-USDT-PERP",
        timeframe: tf,
        tsEvent,
        tsAvailable: tsEvent + stepMs,
        open: assertDecimalStr(open),
        high: assertDecimalStr(high),
        low: assertDecimalStr(low),
        close: assertDecimalStr(close),
        volume: assertDecimalStr("20"),
        isClosed: true,
      };
    };

    // 4h swing high at 50100 (confirmed at t0 + 3*4h = t0 + 12h)
    const h4Bars: BarRecord[] = [
      makeTfBar("4h", h4Step, 0, "49800", "49900", "49700", "49850"),
      makeTfBar("4h", h4Step, 1, "49850", "50100", "49800", "50000"),
      makeTfBar("4h", h4Step, 2, "50000", "49950", "49750", "49800"),
    ];
    // 1h swing high at 50050 (confirmed at t0 + 3h) -> clusters with 4h 50100 (0.1% <= 0.35%)
    const h1Bars: BarRecord[] = [
      makeTfBar("1h", h1Step, 0, "49800", "49900", "49700", "49850"),
      makeTfBar("1h", h1Step, 1, "49850", "50050", "49800", "50000"),
      makeTfBar("1h", h1Step, 2, "50000", "49950", "49750", "49800"),
    ];

    // 15m bars spanning t0 .. t0 + 16h (64 bars) with BOS break + pullback touch on confluence band [50050, 50100]
    const m15Bars: BarRecord[] = [];
    for (let i = 0; i < 64; i += 1) {
      if (i === 2) {
        // Swing high at 49900 (confirmed at i=3)
        m15Bars.push(makeTfBar("15m", m15Step, i, "49800", "49900", "49780", "49850"));
      } else if (i === 49) {
        // At t0 + 12h15m (after 4h bar[2] closed at t0 + 12h): break above 49900 -> BOS!
        m15Bars.push(makeTfBar("15m", m15Step, i, "49860", "49980", "49850", "49950"));
      } else if (i === 51) {
        // Touches confluence band [50050, 50100] within horizonBars of i=47 and bounces upward
        m15Bars.push(makeTfBar("15m", m15Step, i, "49950", "50080", "49940", "50140"));
      } else if (i === 52) {
        m15Bars.push(makeTfBar("15m", m15Step, i, "50140", "50300", "50120", "50260"));
      } else {
        m15Bars.push(makeTfBar("15m", m15Step, i, "49800", "49840", "49760", "49820"));
      }
    }

    const inst: Instrument = {
      instrumentId: "BTC-USDT-PERP",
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
    const mtfPort: DataFoundationPort = {
      instruments: {
        get: (id) => (id === inst.instrumentId ? inst : null),
        list: () => [inst],
        findBySymbol: () => inst,
      },
      async *subscribeRealtime(): AsyncIterable<MarketTickEvent> {
        throw new Error("read-only");
      },
      async queryPit(options: PitQueryOptions): Promise<PointInTimeView> {
        const source =
          options.timeframe === "4h"
            ? h4Bars
            : options.timeframe === "1h"
              ? h1Bars
              : options.timeframe === "15m"
                ? m15Bars
                : [];
        const visible = source
          .filter(
            (b) =>
              b.tsAvailable <= options.cutoffTs &&
              (options.maxEventTs === undefined || b.tsEvent <= options.maxEventTs),
          )
          .slice(-options.limitBars);
        return {
          instrument: inst,
          timeframe: options.timeframe,
          cutoffTs: options.cutoffTs,
          bars: visible,
          derivatives: [],
        };
      },
      async freezeEvidenceSnapshot(): Promise<EvidenceSnapshot> {
        throw new Error("read-only");
      },
      async getEvidenceSnapshot(): Promise<EvidenceSnapshot | null> {
        return null;
      },
    };

    const scanner = createResearchScanner({ dataFoundation: mtfPort, registry });
    const report = await scanner.scan({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      startTs: m15Bars[0]!.tsEvent,
      endTs: m15Bars[60]!.tsEvent,
      pluginIds: ["structure.bos-choch", "structure.confluence-band"],
      pluginParams: {
        "structure.bos-choch": { confirmBars: 1, maxEvents: 20 },
        "structure.confluence-band": {
          timeframeGroup: "1h,4h,1d",
          confirmBars: 1,
          clusterTolerancePct: "0.35",
          minTimeframes: 2,
          maxBands: 8,
        },
      },
      horizonBars: 6,
      warmupBars: 64,
      touchTolerancePct: assertDecimalStr("0"),
    });
    await scanner.close();

    expect(Object.keys(report.byPlugin).sort()).toEqual([
      "structure.bos-choch",
      "structure.confluence-band",
    ]);
    expect(report.byPlugin["structure.bos-choch"]!.summary.totalEvents).toBe(2);
    expect(report.byPlugin["structure.bos-choch"]!.summary.touchRate).toBe("1");
    expect(
      report.hits.filter((h) => h.pluginId === "structure.bos-choch").map((h) => ({
        hitKind: h.hitKind,
        title: h.title,
      })),
    ).toEqual([
      { hitKind: "signal", title: "bos_bullish" },
      { hitKind: "signal", title: "bos_bullish" },
    ]);
    expect(report.byPlugin["structure.confluence-band"]!.summary.totalEvents).toBe(1);
    expect(
      report.hits.some(
        (h) =>
          h.pluginId === "structure.confluence-band" &&
          h.structureKind === "confluence_band" &&
          h.touched,
      ),
    ).toBe(true);
  });

  // Provenance: Ticket 04 (Part 3), spec.md §4 | Scale: small | Kind: spec
  it("scans custom kind:'signal' plugins with real hits and MFE/MAE", async () => {
    const bars: BarRecord[] = [
      bar(0, "100", "102", "99", "100"),
      bar(1, "100", "110", "99", "105"),
      bar(2, "105", "106", "101", "102"),
      bar(3, "102", "103", "98", "99"),
      bar(4, "99", "100", "95", "96"),
      bar(5, "96", "114", "95", "112"),
      bar(6, "112", "113", "110.1", "112"),
      bar(7, "112", "118", "111", "117"),
      bar(8, "117", "122", "116", "121"),
      bar(9, "121", "126", "120", "125"),
      bar(10, "125", "128", "124", "127"),
    ];
    const registry = new PluginRegistry({ includeClassic: false });
    registry.registerPlugin({
      manifest: {
        id: "signal.custom-breakout",
        version: "1.0.0",
        kind: "signal",
        displayName: "Custom Breakout Signal",
        paramsSchema: {},
      },
      compute: (ctx) => {
        const last = ctx.bars[ctx.bars.length - 1];
        if (!last || ctx.bars.length !== 6) return { signals: [] };
        return {
          signals: [
            {
              tsEvent: last.tsEvent,
              signalName: "custom_break_up",
              direction: "bullish",
              price: last.close,
              metadata: {
                structureKey: "level:110",
                eventKind: "break",
                levelPrice: assertDecimalStr("110"),
              },
            },
          ],
        };
      },
    });
    registry.registerPlugin({
      manifest: {
        id: "signal.custom-retest",
        version: "1.0.0",
        kind: "signal",
        displayName: "Custom Retest Signal",
        paramsSchema: {},
      },
      compute: (ctx) => {
        const last = ctx.bars[ctx.bars.length - 1];
        if (!last || ctx.bars.length !== 7) return { signals: [] };
        return {
          signals: [
            {
              tsEvent: last.tsEvent,
              signalName: "custom_retest_bullish",
              direction: "bullish",
              price: last.close,
              metadata: {
                structureKey: "level:110",
                eventKind: "touch",
                levelPrice: assertDecimalStr("110"),
              },
            },
          ],
        };
      },
    });

    const scanner = createResearchScanner({
      dataFoundation: createInMemoryPort(bars),
      registry,
    });
    const report = await scanner.scan({
      instrumentId: "BTC-USDT-PERP",
      timeframe: "15m",
      startTs: bars[0]!.tsEvent,
      endTs: bars[7]!.tsEvent,
      pluginIds: ["signal.custom-retest", "signal.custom-breakout"],
      horizonBars: 3,
      warmupBars: 20,
      touchTolerancePct: assertDecimalStr("0"),
    });
    await scanner.close();

    expect(Object.keys(report.byPlugin).sort()).toEqual([
      "signal.custom-breakout",
      "signal.custom-retest",
    ]);

    for (const pluginId of ["signal.custom-retest", "signal.custom-breakout"] as const) {
      const stats = report.byPlugin[pluginId]!.summary;
      expect(stats.totalEvents).toBeGreaterThanOrEqual(1);
      expect(stats.touches).toBeGreaterThanOrEqual(1);
      expect(stats.bounces + stats.breaks).toBeGreaterThanOrEqual(1);
      expect(Number(stats.meanMfePct)).toBeGreaterThan(0);
      expect(Number(stats.meanMaePct)).toBeGreaterThanOrEqual(0);
    }
    expect(report.hits.some((h) => h.pluginId === "signal.custom-retest" && h.title === "custom_retest_bullish")).toBe(true);
    expect(report.hits.some((h) => h.pluginId === "signal.custom-breakout" && h.title === "custom_break_up")).toBe(true);
  });
});
