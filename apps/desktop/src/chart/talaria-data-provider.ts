import {
  DataUnavailableError,
  isWhitespaceGapBar,
  type BarRange,
  type DataProvider,
  type OHLCV,
  type ProviderInfo,
  type SymbolDescriptor,
  type SymbolInfo,
} from "@talaria/vela";
import {
  TIMEFRAMES,
  type BarRecord,
  type CoreEvent,
  type Instrument,
  type Timeframe,
  type VenueDataCapability,
  type VenueDescriptor,
} from "@talaria/types";
import { expectedBarCloseTs } from "../renderer/lib/chart-telemetry.js";
import { timeframeToMs as talariaTimeframeToMs } from "../renderer/lib/format.js";
import type { TalariaGatewayClient } from "../renderer/lib/gateway-client.js";

export const TALARIA_TO_VELA_TIMEFRAME: Readonly<Record<Timeframe, string>> = {
  "1m": "1",
  "3m": "3",
  "5m": "5",
  "15m": "15",
  "30m": "30",
  "1h": "60",
  "2h": "120",
  "4h": "240",
  "6h": "360",
  "8h": "480",
  "12h": "720",
  "1d": "1D",
  "3d": "3D",
  "1w": "1W",
  "1M": "1M",
};

/**
 * Timeframe chips/menu presets matching VelaWorkspace's internal canonical keys
 * (D/W/M match RANGE_PRESETS so active range highlighting stays in sync).
 */
export const VELA_WORKSPACE_TIMEFRAMES: readonly string[] = [
  "1",
  "3",
  "5",
  "15",
  "30",
  "60",
  "120",
  "240",
  "360",
  "480",
  "720",
  "D",
  "3D",
  "W",
  "M",
];

export const DEFAULT_VELA_TIMEFRAME_FAVORITES: readonly string[] = [
  "1",
  "5",
  "15",
  "30",
  "60",
  "240",
  "D",
  "W",
];

export const VELA_SUPPORTED_TIMEFRAMES: readonly string[] = TIMEFRAMES.map(
  (tf) => TALARIA_TO_VELA_TIMEFRAME[tf],
);

const VELA_TO_TALARIA_CASE_SENSITIVE: Readonly<Record<string, Timeframe>> = {
  "1": "1m",
  "1m": "1m",
  "3": "3m",
  "3m": "3m",
  "5": "5m",
  "5m": "5m",
  "15": "15m",
  "15m": "15m",
  "30": "30m",
  "30m": "30m",
  "60": "1h",
  "1h": "1h",
  "1H": "1h",
  "120": "2h",
  "2h": "2h",
  "2H": "2h",
  "240": "4h",
  "4h": "4h",
  "4H": "4h",
  "360": "6h",
  "6h": "6h",
  "6H": "6h",
  "480": "8h",
  "8h": "8h",
  "8H": "8h",
  "720": "12h",
  "12h": "12h",
  "12H": "12h",
  D: "1d",
  d: "1d",
  "1D": "1d",
  "1d": "1d",
  "1440": "1d",
  "3D": "3d",
  "3d": "3d",
  "4320": "3d",
  W: "1w",
  w: "1w",
  "1W": "1w",
  "1w": "1w",
  "10080": "1w",
  M: "1M",
  "1M": "1M",
  "43200": "1M",
};

const DEFAULT_QUERY_LIMIT_BARS = 500;
const MAX_QUERY_LIMIT_BARS = 10_000;

export function talariaTimeframeToVela(timeframe: Timeframe): string {
  return TALARIA_TO_VELA_TIMEFRAME[timeframe];
}

export function velaTimeframeToTalaria(timeframe: string): Timeframe | null {
  const trimmed = timeframe.trim();
  if (!trimmed) return null;
  return VELA_TO_TALARIA_CASE_SENSITIVE[trimmed] ?? null;
}

export function stripVenuePrefix(instrumentId: string, venue: string): string {
  const trimmedId = instrumentId.trim();
  const normalizedVenue = venue.trim().toLowerCase();
  const colonIdx = trimmedId.indexOf(":");
  if (colonIdx > 0) {
    const prefix = trimmedId.slice(0, colonIdx).trim().toLowerCase();
    if (prefix === normalizedVenue) {
      return trimmedId.slice(colonIdx + 1).trim();
    }
  }
  return trimmedId;
}

export function barRecordToOhlcv(bar: BarRecord): OHLCV | null {
  const open = Number(bar.open);
  const high = Number(bar.high);
  const low = Number(bar.low);
  const close = Number(bar.close);
  if (
    !Number.isFinite(bar.tsEvent) ||
    !Number.isFinite(open) ||
    !Number.isFinite(high) ||
    !Number.isFinite(low) ||
    !Number.isFinite(close)
  ) {
    return null;
  }
  const volume = Number(bar.volume);
  return Number.isFinite(volume)
    ? { time: bar.tsEvent, open, high, low, close, volume }
    : { time: bar.tsEvent, open, high, low, close };
}

export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const candidate = error as { readonly name?: unknown; readonly code?: unknown };
  return candidate.name === "AbortError" || candidate.code === "ABORT_ERR";
}

function mergeBarRecords(
  existing: readonly BarRecord[],
  incoming: readonly BarRecord[],
): BarRecord[] {
  const byTs = new Map<number, BarRecord>();
  for (const bar of existing) {
    byTs.set(bar.tsEvent, bar);
  }
  for (const bar of incoming) {
    const prev = byTs.get(bar.tsEvent);
    if (
      !prev ||
      (bar.revision ?? 1) >= (prev.revision ?? 1) ||
      bar.tsAvailable >= prev.tsAvailable
    ) {
      byTs.set(bar.tsEvent, bar);
    }
  }
  return Array.from(byTs.values()).sort((a, b) => a.tsEvent - b.tsEvent);
}

export function normalizeOhlcvBars(bars: readonly BarRecord[]): OHLCV[] {
  const byTime = new Map<number, { readonly rev: number; readonly bar: OHLCV }>();
  for (const raw of bars) {
    const ohlcv = barRecordToOhlcv(raw);
    if (!ohlcv) continue;
    const rev = raw.revision ?? 1;
    const existing = byTime.get(ohlcv.time);
    if (!existing || rev >= existing.rev) {
      byTime.set(ohlcv.time, { rev, bar: ohlcv });
    }
  }
  return Array.from(byTime.values(), (entry) => entry.bar).sort((a, b) => a.time - b.time);
}

const DEFAULT_MAX_GAP_SLOTS_PER_GAP = 500;
const DEFAULT_MAX_TOTAL_GAP_SLOTS = 2_000;

function makeInvisibleGapSlot(time: number, anchorClose: number): OHLCV {
  // Tag whitespace gap slots explicitly so Vela excludes them from classic indicators.
  return {
    time,
    open: anchorClose,
    high: anchorClose,
    low: anchorClose,
    close: anchorClose,
    isGapSlot: true,
  };
}

/**
 * Expands missing intervals between consecutive ascending bars into invisible whitespace
 * slots so Vela's time axis preserves true horizontal blank space without drawing candles.
 */
export function expandOhlcvGapSlots(
  bars: readonly OHLCV[],
  timeframe: Timeframe,
  options?: {
    readonly maxSlotsPerGap?: number;
    readonly maxTotalSlots?: number;
  },
): OHLCV[] {
  if (bars.length < 2) {
    return [...bars];
  }
  const maxSlotsPerGap = Math.max(0, options?.maxSlotsPerGap ?? DEFAULT_MAX_GAP_SLOTS_PER_GAP);
  const maxTotalSlots = Math.max(0, options?.maxTotalSlots ?? DEFAULT_MAX_TOTAL_GAP_SLOTS);
  const expanded: OHLCV[] = [];
  let totalSlots = 0;

  for (let i = 0; i < bars.length; i += 1) {
    const prev = bars[i]!;
    expanded.push(prev);
    if (i === bars.length - 1 || totalSlots >= maxTotalSlots || maxSlotsPerGap === 0) {
      continue;
    }
    const next = bars[i + 1]!;
    if (!Number.isFinite(prev.time) || !Number.isFinite(next.time) || next.time <= prev.time) {
      continue;
    }
    let cursor = expectedBarCloseTs(prev.time, timeframe);
    let slotsInGap = 0;
    while (
      cursor < next.time &&
      slotsInGap < maxSlotsPerGap &&
      totalSlots < maxTotalSlots
    ) {
      expanded.push(makeInvisibleGapSlot(cursor, prev.close));
      slotsInGap += 1;
      totalSlots += 1;
      cursor = expectedBarCloseTs(cursor, timeframe);
    }
  }
  return expanded;
}

function mapContractTypeToSymbolType(contractType: Instrument["contractType"]): string {
  switch (contractType) {
    case "perpetual":
    case "futures":
      return "futures";
    case "equity":
      return "stock";
    case "spot":
    default:
      return "crypto";
  }
}

function parseVenuePrefix(rawTicker: string): {
  readonly prefix: string | null;
  readonly ticker: string;
} {
  const trimmed = rawTicker.trim();
  const match = /^([A-Za-z0-9_.]+):(.+)$/.exec(trimmed);
  if (!match) {
    return { prefix: null, ticker: trimmed };
  }
  return {
    prefix: match[1]!.trim().toLowerCase(),
    ticker: match[2]!.trim(),
  };
}

interface ActiveSubscription {
  readonly id: number;
  readonly talariaTimeframe: Timeframe;
  readonly onBar: (bar: OHLCV) => void;
  instrumentId: string | null;
  lastBar: { readonly time: number; readonly close: number } | null;
  disposed: boolean;
}

export interface TalariaGatewayProviderOptions {
  readonly venue: string;
  readonly gatewayClient: TalariaGatewayClient;
  readonly displayName?: string;
  readonly supportedTimeframes?: readonly Timeframe[];
  readonly instruments?: readonly Instrument[];
  readonly onLoadingChange?: (loadingCount: number) => void;
  readonly onBarsLoaded?: (info: {
    readonly instrumentId: string;
    readonly timeframe: Timeframe;
    readonly barCount: number;
    readonly bars?: readonly OHLCV[];
    readonly isPartialRange?: boolean;
  }) => void;
  readonly onBackfillNeedsReload?: (info: {
    readonly instrumentId: string;
    readonly timeframe: Timeframe;
    readonly reason: "gap_heal" | "catchup" | "warmup";
    readonly barCount: number;
  }) => void;
  readonly onBackfillBarsApplied?: (info: {
    readonly instrumentId: string;
    readonly timeframe: Timeframe;
    readonly barCount: number;
  }) => void;
  readonly onLiveGapDetected?: (info: {
    readonly instrumentId: string;
    readonly timeframe: Timeframe;
    readonly missingSlots: number;
  }) => void;
}

/**
 * Vela DataProvider backed strictly by Talaria's Permission Gateway (`TalariaGatewayClient`).
 * One instance serves exactly one venue (`binance`, `okx`, etc.) with strict venue isolation.
 */
export class TalariaGatewayProvider implements DataProvider {
  readonly venue: string;
  readonly displayName: string;

  private readonly gatewayClient: TalariaGatewayClient;
  private readonly onLoadingChange?: (loadingCount: number) => void;
  private readonly onBarsLoaded?: TalariaGatewayProviderOptions["onBarsLoaded"];
  private readonly onBackfillNeedsReload?: TalariaGatewayProviderOptions["onBackfillNeedsReload"];
  private readonly onBackfillBarsApplied?: TalariaGatewayProviderOptions["onBackfillBarsApplied"];
  private readonly onLiveGapDetected?: TalariaGatewayProviderOptions["onLiveGapDetected"];

  private supportedTimeframes: readonly Timeframe[];
  private supportedTimeframesSet: Set<Timeframe>;
  private venueInstruments: Instrument[] = [];
  private instrumentsByLookupKey = new Map<string, Instrument>();
  private hasLoadedInstruments = false;
  private inflightInstrumentsLoad: Promise<readonly Instrument[]> | null = null;
  private activeLoadsCount = 0;

  private nextSubId = 1;
  private readonly subscriptions = new Map<number, ActiveSubscription>();
  private readonly lastRealBarByMarket = new Map<
    string,
    { readonly time: number; readonly close: number }
  >();
  private readonly barRecordsByMarket = new Map<string, BarRecord[]>();
  private readonly liveAbortByInstrument = new Map<string, AbortController>();
  private readonly activeAbortControllers = new Set<AbortController>();
  private readonly gapSlotTimesByMarket = new Map<string, Set<number>>();
  private gatewayEventUnsub: (() => void) | null = null;
  private destroyed = false;
  private locale: "zh-CN" | "en" = "en";

  private recordGapSlots(marketKey: string, times: readonly number[], replace: boolean): void {
    if (replace) {
      if (times.length === 0) {
        this.gapSlotTimesByMarket.delete(marketKey);
        return;
      }
      const next = new Set(times.slice(-2_000));
      this.gapSlotTimesByMarket.set(marketKey, next);
      return;
    }
    if (times.length === 0) {
      return;
    }
    const existing = this.gapSlotTimesByMarket.get(marketKey) ?? new Set<number>();
    for (const ts of times) {
      existing.add(ts);
    }
    if (existing.size > 2_000) {
      const trimmed = Array.from(existing).sort((a, b) => a - b).slice(-2_000);
      this.gapSlotTimesByMarket.set(marketKey, new Set(trimmed));
      return;
    }
    this.gapSlotTimesByMarket.set(marketKey, existing);
  }

  private clearGapSlotsInRange(marketKey: string, minTs: number, maxTs: number): void {
    const existing = this.gapSlotTimesByMarket.get(marketKey);
    if (!existing) {
      return;
    }
    for (const ts of Array.from(existing)) {
      if (ts >= minTs && ts <= maxTs) {
        existing.delete(ts);
      }
    }
    if (existing.size === 0) {
      this.gapSlotTimesByMarket.delete(marketKey);
    }
  }

  setLocale(locale: "zh-CN" | "en"): void {
    this.locale = locale;
  }

  constructor(options: TalariaGatewayProviderOptions) {
    const normalizedVenue = options.venue.trim().toLowerCase();
    if (!normalizedVenue) {
      throw new Error("TalariaGatewayProvider requires a non-empty venue");
    }
    this.venue = normalizedVenue;
    this.displayName = options.displayName?.trim() || normalizedVenue.toUpperCase();
    this.gatewayClient = options.gatewayClient;
    this.onLoadingChange = options.onLoadingChange;
    this.onBarsLoaded = options.onBarsLoaded;
    this.onBackfillNeedsReload = options.onBackfillNeedsReload;
    this.onBackfillBarsApplied = options.onBackfillBarsApplied;
    this.onLiveGapDetected = options.onLiveGapDetected;
    this.supportedTimeframes =
      options.supportedTimeframes && options.supportedTimeframes.length > 0
        ? [...options.supportedTimeframes]
        : [...TIMEFRAMES];
    this.supportedTimeframesSet = new Set(this.supportedTimeframes);

    if (options.instruments) {
      this.setInstruments(options.instruments);
    }
  }

  setInstruments(instruments: readonly Instrument[]): void {
    const filtered: Instrument[] = [];
    const lookup = new Map<string, Instrument>();
    for (const inst of instruments) {
      if (inst.venue.trim().toLowerCase() !== this.venue || inst.active === false) {
        continue;
      }
      filtered.push(inst);
      this.registerLookupKeys(lookup, inst);
    }
    this.venueInstruments = filtered;
    this.instrumentsByLookupKey = lookup;
    this.hasLoadedInstruments = true;
  }

  setSupportedTimeframes(timeframes: readonly Timeframe[]): void {
    if (timeframes.length === 0) return;
    this.supportedTimeframes = [...timeframes];
    this.supportedTimeframesSet = new Set(this.supportedTimeframes);
  }

  info(): ProviderInfo {
    return {
      name: this.venue,
      displayName: this.displayName,
      requiresApiKey: false,
      supportedTimeframes: this.supportedTimeframes.map(talariaTimeframeToVela),
      capabilities: {
        enumerate: true,
        stream: true,
        symbolInfo: true,
      },
    };
  }

  async listSymbols(): Promise<SymbolDescriptor[]> {
    const instruments = await this.refreshVenueInstruments();
    const prefix = this.venue.toUpperCase();
    const byTicker = new Map<string, { readonly canonical: boolean; readonly item: SymbolDescriptor }>();
    for (const inst of instruments) {
      const ticker = stripVenuePrefix(inst.instrumentId, this.venue);
      const key = ticker.toUpperCase();
      const canonical = this.isCanonicalVenueInstrument(inst);
      const existing = byTicker.get(key);
      if (!existing || (!existing.canonical && canonical)) {
        const contractLabel =
          this.locale === "zh-CN"
            ? inst.contractType === "perpetual"
              ? "永续"
              : inst.contractType === "spot"
                ? "现货"
                : inst.contractType === "futures"
                  ? "交割"
                  : inst.contractType === "equity"
                    ? "股票"
                    : inst.contractType
            : inst.contractType === "perpetual"
              ? "Perpetual"
              : inst.contractType === "spot"
                ? "Spot"
                : inst.contractType === "futures"
                  ? "Futures"
                  : inst.contractType === "equity"
                    ? "Equity"
                    : inst.contractType;
        const tickLabel = this.locale === "zh-CN" ? `最小跳动 ${inst.priceTick}` : `Tick ${inst.priceTick}`;
        byTicker.set(key, {
          canonical,
          item: {
            ticker,
            description: `${inst.baseAsset}/${inst.quoteAsset} · ${contractLabel} (${inst.symbol}) · ${tickLabel}`,
            type: mapContractTypeToSymbolType(inst.contractType),
            prefix,
            provider: this.venue,
          },
        });
      }
    }
    return Array.from(byTicker.values(), (entry) => entry.item);
  }

  async getSymbolInfo(ticker: string): Promise<SymbolInfo | undefined> {
    const inst = await this.resolveVenueInstrument(ticker);
    if (!inst) return undefined;
    const parsedTick = Number(inst.priceTick);
    const mintick =
      Number.isFinite(parsedTick) && parsedTick > 0
        ? parsedTick
        : Math.pow(10, -inst.priceScale);
    const finest = this.supportedTimeframes[0] ?? "1m";
    const defaultTf: Timeframe = this.supportedTimeframesSet.has("1h") ? "1h" : finest;

    return {
      ticker: stripVenuePrefix(inst.instrumentId, this.venue),
      timezone: "Etc/UTC",
      session: "24x7",
      volume: true,
      ohlc: true,
      mintick,
      pricescale: Math.pow(10, inst.priceScale),
      timeframes: {
        finest: talariaTimeframeToVela(finest),
        default: talariaTimeframeToVela(defaultTf),
        list: this.supportedTimeframes.map(talariaTimeframeToVela),
      },
    };
  }

  getCachedBarRecords(instrumentId: string, timeframe: Timeframe): readonly BarRecord[] | undefined {
    return this.barRecordsByMarket.get(`${instrumentId}|${timeframe}`);
  }

  async getBarsProgressive(
    ticker: string,
    timeframe: string,
    range: BarRange,
    _onBatch: (bars: OHLCV[]) => void,
    opts?: { readonly signal?: AbortSignal },
  ): Promise<OHLCV[]> {
    return this.getBars(ticker, timeframe, range, opts?.signal);
  }

  async getBars(
    ticker: string,
    timeframe: string,
    range: BarRange,
    externalSignal?: AbortSignal,
  ): Promise<OHLCV[]> {
    const talariaTf = velaTimeframeToTalaria(timeframe);
    if (!talariaTf || !this.supportedTimeframesSet.has(talariaTf)) {
      const finest = this.supportedTimeframes[0] ?? "1m";
      const fallbackDefault: Timeframe = this.supportedTimeframesSet.has("1h") ? "1h" : finest;
      throw new DataUnavailableError({
        reason: "timeframe",
        symbol: ticker,
        timeframe,
        finest: talariaTimeframeToVela(finest),
        default: talariaTimeframeToVela(fallbackDefault),
      });
    }

    if (this.destroyed || externalSignal?.aborted) {
      return [];
    }

    const inst = await this.resolveVenueInstrument(ticker);
    if (!inst || this.destroyed || externalSignal?.aborted) {
      return [];
    }

    const hasToBound = range.to !== undefined && Number.isFinite(range.to);
    const toTs = hasToBound ? Math.trunc(range.to!) : undefined;
    const cutoffTs = toTs !== undefined ? Math.max(Date.now(), toTs) : Date.now();
    const limitBars = this.resolveLimitBars(talariaTf, range, toTs ?? cutoffTs);
    const beforeTs = toTs !== undefined ? toTs + 1 : undefined;

    let controller: AbortController | null = null;
    let detachExternalAbort: (() => void) | null = null;
    const isSingleChartOpenEnded = !hasToBound && range.from === undefined && !externalSignal;
    if (isSingleChartOpenEnded) {
      const prevController = this.liveAbortByInstrument.get(inst.instrumentId);
      if (prevController) {
        prevController.abort();
        this.liveAbortByInstrument.delete(inst.instrumentId);
      }
      controller = new AbortController();
      this.activeAbortControllers.add(controller);
      this.liveAbortByInstrument.set(inst.instrumentId, controller);
    } else if (!hasToBound || externalSignal) {
      controller = new AbortController();
      this.activeAbortControllers.add(controller);
      if (externalSignal) {
        if (externalSignal.aborted) {
          controller.abort();
        } else {
          const onExternalAbort = () => controller?.abort();
          externalSignal.addEventListener("abort", onExternalAbort, { once: true });
          detachExternalAbort = () => externalSignal.removeEventListener("abort", onExternalAbort);
        }
      }
    }

    const requestSignal = controller?.signal;
    if (requestSignal?.aborted) {
      detachExternalAbort?.();
      if (controller) {
        this.activeAbortControllers.delete(controller);
        if (this.liveAbortByInstrument.get(inst.instrumentId) === controller) {
          this.liveAbortByInstrument.delete(inst.instrumentId);
        }
      }
      return [];
    }

    this.activeLoadsCount += 1;
    this.onLoadingChange?.(this.activeLoadsCount);
    try {
      const view =
        beforeTs !== undefined
          ? requestSignal
            ? await this.gatewayClient.queryBars(
                inst.instrumentId,
                talariaTf,
                cutoffTs,
                limitBars,
                false,
                beforeTs,
                requestSignal,
              )
            : await this.gatewayClient.queryBars(
                inst.instrumentId,
                talariaTf,
                cutoffTs,
                limitBars,
                false,
                beforeTs,
              )
          : requestSignal
            ? await this.gatewayClient.queryBars(
                inst.instrumentId,
                talariaTf,
                cutoffTs,
                limitBars,
                false,
                undefined,
                requestSignal,
                undefined,
                { awaitTailCatchup: true, includeForming: true },
              )
            : await this.gatewayClient.queryBars(
                inst.instrumentId,
                talariaTf,
                cutoffTs,
                limitBars,
                false,
                undefined,
                undefined,
                undefined,
                { awaitTailCatchup: true, includeForming: true },
              );
      if (requestSignal?.aborted || this.destroyed) {
        return [];
      }
      if (view.instrument.venue.trim().toLowerCase() !== this.venue) {
        return [];
      }
      const validRawBars = view.bars.filter(
        (bar) => bar.instrumentId === inst.instrumentId && bar.timeframe === talariaTf,
      );
      let result = normalizeOhlcvBars(validRawBars);
      if (range.from !== undefined) {
        const fromTs = range.from;
        result = result.filter((bar) => bar.time >= fromTs);
      }
      if (range.to !== undefined) {
        const toTsBound = range.to;
        result = result.filter((bar) => bar.time <= toTsBound);
      }
      if (range.limit !== undefined && result.length > range.limit) {
        result = result.slice(-Math.max(1, Math.trunc(range.limit)));
      }
      const marketKey = `${inst.instrumentId}|${talariaTf}`;
      if (!hasToBound && range.from === undefined) {
        this.barRecordsByMarket.set(marketKey, mergeBarRecords([], validRawBars));
      } else {
        const prevRecords = this.barRecordsByMarket.get(marketKey) ?? [];
        this.barRecordsByMarket.set(marketKey, mergeBarRecords(prevRecords, validRawBars));
      }
      if (result.length > 0) {
        const latest = result[result.length - 1]!;
        const prevLatest = this.lastRealBarByMarket.get(marketKey);
        if (!prevLatest || latest.time >= prevLatest.time) {
          this.lastRealBarByMarket.set(marketKey, {
            time: latest.time,
            close: latest.close,
          });
        }
      }
      this.onBarsLoaded?.({
        instrumentId: inst.instrumentId,
        timeframe: talariaTf,
        barCount: result.length,
        bars: result,
        isPartialRange: range.from !== undefined || range.to !== undefined,
      });
      const expanded = expandOhlcvGapSlots(result, talariaTf);
      const isFullOpenEnded = !hasToBound && range.from === undefined;
      const gapTimes = expanded
        .filter((bar) => isWhitespaceGapBar(bar))
        .map((bar) => bar.time);
      if (isFullOpenEnded) {
        this.recordGapSlots(marketKey, gapTimes, true);
      } else {
        if (result.length > 0) {
          this.clearGapSlotsInRange(marketKey, result[0]!.time, result[result.length - 1]!.time);
        }
        this.recordGapSlots(marketKey, gapTimes, false);
      }
      return expanded;
    } catch (error) {
      if (requestSignal?.aborted || isAbortError(error) || this.destroyed) {
        return [];
      }
      throw error;
    } finally {
      detachExternalAbort?.();
      if (controller) {
        this.activeAbortControllers.delete(controller);
        if (this.liveAbortByInstrument.get(inst.instrumentId) === controller) {
          this.liveAbortByInstrument.delete(inst.instrumentId);
        }
      }
      this.activeLoadsCount = Math.max(0, this.activeLoadsCount - 1);
      this.onLoadingChange?.(this.activeLoadsCount);
    }
  }

  subscribe(
    ticker: string,
    timeframe: string,
    onBar: (bar: OHLCV) => void,
    _opts?: { session?: string },
  ): () => void {
    const talariaTf = velaTimeframeToTalaria(timeframe);
    if (!talariaTf || !this.supportedTimeframesSet.has(talariaTf)) {
      return () => {};
    }
    const { prefix } = parseVenuePrefix(ticker);
    if (prefix !== null && prefix !== this.venue) {
      return () => {};
    }

    const syncInst = this.lookupLocalInstrument(ticker);
    const initialInstId = syncInst?.instrumentId ?? null;
    const subId = this.nextSubId++;
    const sub: ActiveSubscription = {
      id: subId,
      talariaTimeframe: talariaTf,
      onBar,
      instrumentId: initialInstId,
      lastBar:
        initialInstId !== null
          ? (this.lastRealBarByMarket.get(`${initialInstId}|${talariaTf}`) ?? null)
          : null,
      disposed: false,
    };
    this.subscriptions.set(subId, sub);
    this.ensureGatewaySubscription();

    if (sub.instrumentId === null) {
      void this.resolveVenueInstrument(ticker)
        .then((resolved) => {
          if (sub.disposed || !resolved) return;
          sub.instrumentId = resolved.instrumentId;
          if (!sub.lastBar) {
            sub.lastBar =
              this.lastRealBarByMarket.get(`${resolved.instrumentId}|${talariaTf}`) ?? null;
          }
        })
        .catch(() => {});
    }

    return () => {
      sub.disposed = true;
      this.subscriptions.delete(subId);
      if (this.subscriptions.size === 0 && this.gatewayEventUnsub) {
        this.gatewayEventUnsub();
        this.gatewayEventUnsub = null;
      }
    };
  }

  destroy(): void {
    this.destroyed = true;
    for (const controller of this.activeAbortControllers) {
      controller.abort();
    }
    this.activeAbortControllers.clear();
    this.liveAbortByInstrument.clear();
    this.barRecordsByMarket.clear();
    this.gapSlotTimesByMarket.clear();
    this.lastRealBarByMarket.clear();
    for (const sub of this.subscriptions.values()) {
      sub.disposed = true;
    }
    this.subscriptions.clear();
    if (this.gatewayEventUnsub) {
      this.gatewayEventUnsub();
      this.gatewayEventUnsub = null;
    }
  }

  private isCanonicalVenueInstrument(inst: Instrument): boolean {
    return inst.instrumentId.trim().toUpperCase().startsWith(`${this.venue.toUpperCase()}:`);
  }

  private registerLookupKeys(lookup: Map<string, Instrument>, inst: Instrument): void {
    const canonical = this.isCanonicalVenueInstrument(inst);
    lookup.set(inst.instrumentId.trim().toUpperCase(), inst);
    const secondaryKeys = [
      stripVenuePrefix(inst.instrumentId, this.venue).toUpperCase(),
      inst.symbol.trim().toUpperCase(),
    ];
    for (const key of secondaryKeys) {
      const existing = lookup.get(key);
      if (!existing || !this.isCanonicalVenueInstrument(existing) || canonical) {
        lookup.set(key, inst);
      }
    }
  }

  private lookupLocalInstrument(rawTicker: string): Instrument | null {
    const { prefix, ticker } = parseVenuePrefix(rawTicker);
    if (prefix !== null && prefix !== this.venue) {
      return null;
    }
    const candidates =
      prefix === null
        ? [
            `${this.venue.toUpperCase()}:${ticker.toUpperCase()}`,
            rawTicker.trim().toUpperCase(),
            ticker.toUpperCase(),
          ]
        : [
            rawTicker.trim().toUpperCase(),
            `${this.venue.toUpperCase()}:${ticker.toUpperCase()}`,
            ticker.toUpperCase(),
          ];
    for (const key of candidates) {
      const hit = this.instrumentsByLookupKey.get(key);
      if (hit && hit.venue.trim().toLowerCase() === this.venue) {
        return hit;
      }
    }
    return null;
  }

  private async resolveVenueInstrument(rawTicker: string): Promise<Instrument | null> {
    const { prefix } = parseVenuePrefix(rawTicker);
    if (prefix !== null && prefix !== this.venue) {
      return null;
    }

    const immediate = this.lookupLocalInstrument(rawTicker);
    if (immediate) return immediate;

    await this.refreshVenueInstruments();
    const afterRefresh = this.lookupLocalInstrument(rawTicker);
    if (afterRefresh) return afterRefresh;

    // Try venue discovery if the instrument isn't in the active catalog yet.
    try {
      const discovered = await this.gatewayClient.discoverVenueInstruments(this.venue, {
        search: parseVenuePrefix(rawTicker).ticker,
      });
      const venueMatched = discovered.filter(
        (inst) => inst.venue.trim().toLowerCase() === this.venue && inst.active !== false,
      );
      if (venueMatched.length > 0) {
        for (const inst of venueMatched) {
          this.registerLookupKeys(this.instrumentsByLookupKey, inst);
        }
        const hit = this.lookupLocalInstrument(rawTicker);
        if (hit) {
          void this.gatewayClient.selectVenueInstrument(this.venue, hit.instrumentId).catch(() => {});
          return hit;
        }
      }
    } catch {
      // Ignore discovery fallback failures; stay isolated to this venue.
    }
    return null;
  }

  private async refreshVenueInstruments(): Promise<readonly Instrument[]> {
    if (this.inflightInstrumentsLoad) {
      return this.inflightInstrumentsLoad;
    }
    const promise = this.gatewayClient
      .listInstruments()
      .then((all) => {
        this.setInstruments(all);
        return this.venueInstruments;
      })
      .finally(() => {
        this.inflightInstrumentsLoad = null;
      });
    this.inflightInstrumentsLoad = promise;
    return promise;
  }

  private resolveLimitBars(timeframe: Timeframe, range: BarRange, cutoffTs: number): number {
    if (range.limit !== undefined && Number.isFinite(range.limit)) {
      return Math.min(MAX_QUERY_LIMIT_BARS, Math.max(1, Math.trunc(range.limit)));
    }
    if (range.from !== undefined && Number.isFinite(range.from)) {
      const span = Math.max(0, cutoffTs - range.from);
      const tfMs = talariaTimeframeToMs(timeframe);
      return Math.min(MAX_QUERY_LIMIT_BARS, Math.max(1, Math.ceil(span / tfMs) + 2));
    }
    return DEFAULT_QUERY_LIMIT_BARS;
  }

  private ensureGatewaySubscription(): void {
    if (this.gatewayEventUnsub || this.subscriptions.size === 0) {
      return;
    }
    this.gatewayEventUnsub = this.gatewayClient.subscribeEvents((event: CoreEvent) => {
      if (event.type === "market.tick") {
        const { tick } = event;
        if (
          tick.instrumentId !== tick.bar.instrumentId ||
          tick.timeframe !== tick.bar.timeframe
        ) {
          return;
        }
        const ohlcv = barRecordToOhlcv(tick.bar);
        if (!ohlcv) return;
        const tickMarketKey = `${tick.instrumentId}|${tick.timeframe}`;
        let maxSlotsInGap = 0;
        const insertedGapTimes: number[] = [];
        for (const sub of this.subscriptions.values()) {
          if (
            !sub.disposed &&
            sub.instrumentId === tick.instrumentId &&
            sub.talariaTimeframe === tick.timeframe
          ) {
            if (sub.lastBar) {
              let cursor = expectedBarCloseTs(sub.lastBar.time, sub.talariaTimeframe);
              let slotsInGap = 0;
              while (cursor < ohlcv.time && slotsInGap < DEFAULT_MAX_GAP_SLOTS_PER_GAP) {
                sub.onBar(makeInvisibleGapSlot(cursor, sub.lastBar.close));
                insertedGapTimes.push(cursor);
                slotsInGap += 1;
                cursor = expectedBarCloseTs(cursor, sub.talariaTimeframe);
              }
              if (slotsInGap > maxSlotsInGap) {
                maxSlotsInGap = slotsInGap;
              }
            }
            if (!sub.lastBar || ohlcv.time >= sub.lastBar.time) {
              sub.lastBar = { time: ohlcv.time, close: ohlcv.close };
              this.lastRealBarByMarket.set(tickMarketKey, sub.lastBar);
            }
            sub.onBar(ohlcv);
          }
        }
        if (maxSlotsInGap > 0) {
          this.recordGapSlots(tickMarketKey, insertedGapTimes, false);
          this.onLiveGapDetected?.({
            instrumentId: tick.instrumentId,
            timeframe: tick.timeframe,
            missingSlots: maxSlotsInGap,
          });
        }
      } else if (event.type === "market.bars_backfilled") {
        const validRawBars = event.bars.filter(
          (b) => b.instrumentId === event.instrumentId && b.timeframe === event.timeframe,
        );
        const matchingBars = normalizeOhlcvBars(validRawBars);
        if (matchingBars.length === 0) return;
        const marketKey = `${event.instrumentId}|${event.timeframe}`;
        if (this.barRecordsByMarket.has(marketKey)) {
          this.barRecordsByMarket.set(
            marketKey,
            mergeBarRecords(this.barRecordsByMarket.get(marketKey) ?? [], validRawBars),
          );
        }
        const matchingSubs: ActiveSubscription[] = [];
        for (const sub of this.subscriptions.values()) {
          if (
            !sub.disposed &&
            sub.instrumentId === event.instrumentId &&
            sub.talariaTimeframe === event.timeframe
          ) {
            matchingSubs.push(sub);
          }
        }
        if (matchingSubs.length === 0) return;

        const firstBar = matchingBars[0]!;
        const lastBar = matchingBars[matchingBars.length - 1]!;
        const fallbackLastBar = this.lastRealBarByMarket.get(marketKey) ?? null;
        const wasEmpty =
          fallbackLastBar === null && matchingSubs.every((sub) => sub.lastBar === null);
        const knownGapSlots = this.gapSlotTimesByMarket.get(marketKey);
        const fillsKnownGapSlot =
          knownGapSlots !== undefined &&
          matchingBars.some((bar) => knownGapSlots.has(bar.time));
        const needsReload =
          fillsKnownGapSlot ||
          matchingSubs.some((sub) => {
            const refLastBar = sub.lastBar ?? fallbackLastBar;
            return (
              refLastBar !== null &&
              (firstBar.time < refLastBar.time ||
                (matchingBars.length >= 2 &&
                  firstBar.time > expectedBarCloseTs(refLastBar.time, sub.talariaTimeframe)))
            );
          });

        const prevLatest = this.lastRealBarByMarket.get(marketKey);
        if (!prevLatest || lastBar.time >= prevLatest.time) {
          this.lastRealBarByMarket.set(marketKey, {
            time: lastBar.time,
            close: lastBar.close,
          });
        }

        if (needsReload) {
          this.onBackfillNeedsReload?.({
            instrumentId: event.instrumentId,
            timeframe: event.timeframe,
            reason: event.reason,
            barCount: matchingBars.length,
          });
          return;
        }

        for (const sub of matchingSubs) {
          for (const bar of matchingBars) {
            if (!sub.lastBar || bar.time >= sub.lastBar.time) {
              sub.lastBar = { time: bar.time, close: bar.close };
            }
            sub.onBar(bar);
          }
        }
        this.onBackfillBarsApplied?.({
          instrumentId: event.instrumentId,
          timeframe: event.timeframe,
          barCount: matchingBars.length,
        });

        if (wasEmpty) {
          this.onBarsLoaded?.({
            instrumentId: event.instrumentId,
            timeframe: event.timeframe,
            barCount: matchingBars.length,
            bars: matchingBars,
            isPartialRange: false,
          });
        }
      }
    });
  }

  get isInstrumentsLoaded(): boolean {
    return this.hasLoadedInstruments;
  }
}

export interface CreateTalariaProvidersOptions {
  readonly venues: readonly VenueDescriptor[];
  readonly gatewayClient: TalariaGatewayClient;
  readonly instruments?: readonly Instrument[];
  readonly venueCapabilities?: readonly VenueDataCapability[];
  readonly onLoadingChange?: (venue: string, loadingCount: number) => void;
  readonly onBarsLoaded?: (info: {
    readonly venue: string;
    readonly instrumentId: string;
    readonly timeframe: Timeframe;
    readonly barCount: number;
    readonly bars?: readonly OHLCV[];
    readonly isPartialRange?: boolean;
  }) => void;
  readonly onBackfillNeedsReload?: (info: {
    readonly venue: string;
    readonly instrumentId: string;
    readonly timeframe: Timeframe;
    readonly reason: "gap_heal" | "catchup" | "warmup";
    readonly barCount: number;
  }) => void;
  readonly onBackfillBarsApplied?: (info: {
    readonly venue: string;
    readonly instrumentId: string;
    readonly timeframe: Timeframe;
    readonly barCount: number;
  }) => void;
  readonly onLiveGapDetected?: (info: {
    readonly venue: string;
    readonly instrumentId: string;
    readonly timeframe: Timeframe;
    readonly missingSlots: number;
  }) => void;
}

export interface TalariaProviderRegistryBundle {
  readonly factories: Record<string, () => TalariaGatewayProvider>;
  readonly instances: Map<string, TalariaGatewayProvider>;
}

export function createTalariaGatewayProviders(
  options: CreateTalariaProvidersOptions,
): TalariaProviderRegistryBundle {
  const instances = new Map<string, TalariaGatewayProvider>();
  const factories: Record<string, () => TalariaGatewayProvider> = {};

  const capabilityByVenue = new Map<string, VenueDataCapability>();
  for (const cap of options.venueCapabilities ?? []) {
    capabilityByVenue.set(cap.venue.trim().toLowerCase(), cap);
  }

  const activeVenues = options.venues.filter((v) => v.status === "ACTIVE");
  const venueNames = new Set<string>();
  const displayNameByVenue = new Map<string, string>();

  for (const v of activeVenues) {
    const name = v.venue.trim().toLowerCase();
    if (!name) continue;
    venueNames.add(name);
    displayNameByVenue.set(name, v.displayName);
  }

  if (venueNames.size === 0 && options.instruments) {
    for (const inst of options.instruments) {
      const name = inst.venue.trim().toLowerCase();
      if (name) {
        venueNames.add(name);
      }
    }
  }

  for (const venueName of venueNames) {
    const cap = capabilityByVenue.get(venueName);
    const provider = new TalariaGatewayProvider({
      venue: venueName,
      displayName: displayNameByVenue.get(venueName),
      gatewayClient: options.gatewayClient,
      instruments: options.instruments,
      supportedTimeframes: cap?.bars.supportedTimeframes,
      onLoadingChange: options.onLoadingChange
        ? (count) => options.onLoadingChange?.(venueName, count)
        : undefined,
      onBarsLoaded: options.onBarsLoaded
        ? (info) => options.onBarsLoaded?.({ venue: venueName, ...info })
        : undefined,
      onBackfillNeedsReload: options.onBackfillNeedsReload
        ? (info) => options.onBackfillNeedsReload?.({ venue: venueName, ...info })
        : undefined,
      onBackfillBarsApplied: options.onBackfillBarsApplied
        ? (info) => options.onBackfillBarsApplied?.({ venue: venueName, ...info })
        : undefined,
      onLiveGapDetected: options.onLiveGapDetected
        ? (info) => options.onLiveGapDetected?.({ venue: venueName, ...info })
        : undefined,
    });
    instances.set(venueName, provider);
    factories[venueName] = () => provider;
  }

  return { factories, instances };
}
