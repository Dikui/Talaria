import { msg } from '../../i18n/message';
import { localizeInput } from '../localize';
import type { InputSchema, InputValue } from '../../model/inputs';
import { isNewerBar, isSameBar, type OHLCV } from '../../model/ohlcv';
import type { Unsubscribe } from '../../util/types';
import { timeframeToMs } from '../../../data/timeframe';
import type { NativeIndicator, NativeIndicatorContext, NativeIndicatorDescriptor } from '../NativeIndicator';
import { registerNativeIndicator } from '../NativeIndicator';

const DEFAULT_COUNT_HTF1 = 3;
const DEFAULT_COUNT_HTF2 = 1;
const DEFAULT_SHOW_OPEN_LINES = true;

const FOUR_HOURS_MS = 4 * 3_600_000;
const ONE_DAY_MS = 86_400_000;
const ONE_WEEK_MS = 7 * ONE_DAY_MS;

export interface Po3TimeframeSpec {
    tf: string;
    label: string;
}

export interface Po3TimeframePair {
    htf1: Po3TimeframeSpec;
    htf2: Po3TimeframeSpec;
}

export interface Po3Candle {
    /** Display timeframe short label, e.g. `'4H'`, `'1D'`, `'1W'`, `'1M'`. */
    timeframeLabel: string;
    /** Bottom candle label, e.g. `'4H-2'`, `'4H-1'`, `'4H*'`, `'1D*'`. */
    label: string;
    /** True when the candle is still forming (unclosed). */
    forming: boolean;
    /** Bar open timestamp in epoch ms. */
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
    /** 1 = primary HTF group (e.g. 4H), 2 = secondary HTF group (e.g. 1D). */
    group: 1 | 2;
}

export interface Po3OpenLine {
    label: string;
    price: number;
    group: 1 | 2;
    forming: boolean;
}

/** Layer payload pushed via `setNativeData('po3', …)`. Drawn on its own canvas without touching autoscale. */
export interface Po3LayerData {
    candles: Po3Candle[];
    showOpenLines: boolean;
    openLines: Po3OpenLine[];
}

export interface Po3Config {
    countHtf1: number;
    countHtf2: number;
    showOpenLines: boolean;
}

function intInput(v: InputValue | undefined, fallback: number, min: number, max: number): number {
    if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
    return Math.round(Math.min(max, Math.max(min, v)));
}

export function resolvePo3Config(inputs: Record<string, InputValue>): Po3Config {
    return {
        countHtf1: intInput(inputs.countHtf1, DEFAULT_COUNT_HTF1, 1, 8),
        countHtf2: intInput(inputs.countHtf2, DEFAULT_COUNT_HTF2, 0, 4),
        showOpenLines: inputs.showOpenLines !== false,
    };
}

/**
 * Choose the two higher timeframes for a chart resolution:
 * - `< 4H` → `4H` (`'240'`) + `1D`
 * - `4H <= tf < 1D` → `1D` + `1W`
 * - `1D <= tf < 1W` → `1W` + `1M`
 * - `>= 1W` → `null` (safe empty output)
 */
export function resolvePo3Timeframes(chartTimeframe: string): Po3TimeframePair | null {
    const ms = timeframeToMs(chartTimeframe);
    if (ms < FOUR_HOURS_MS) {
        return {
            htf1: { tf: '240', label: '4H' },
            htf2: { tf: '1D', label: '1D' },
        };
    }
    if (ms < ONE_DAY_MS) {
        return {
            htf1: { tf: '1D', label: '1D' },
            htf2: { tf: '1W', label: '1W' },
        };
    }
    if (ms < ONE_WEEK_MS) {
        return {
            htf1: { tf: '1W', label: '1W' },
            htf2: { tf: '1M', label: '1M' },
        };
    }
    return null;
}

function normalizeBars(bars: readonly OHLCV[], latestMainTime?: number): OHLCV[] {
    if (bars.length === 0) return [];
    const sorted = bars
        .filter((b) => Number.isFinite(b.time) && Number.isFinite(b.open) && Number.isFinite(b.high) && Number.isFinite(b.low) && Number.isFinite(b.close))
        .filter((b) => latestMainTime === undefined || b.time <= latestMainTime)
        .slice()
        .sort((a, b) => a.time - b.time);
    const deduped: OHLCV[] = [];
    for (const bar of sorted) {
        const prev = deduped[deduped.length - 1];
        if (prev && isSameBar(prev, bar)) {
            deduped[deduped.length - 1] = { ...bar };
        } else {
            deduped.push({ ...bar });
        }
    }
    return deduped;
}

const MONDAY_ANCHOR_MS = -3 * ONE_DAY_MS; // 1969-12-29T00:00:00Z

function parseTfCountUnit(tf: string): { mult: number; letter: string | undefined } | null {
    const m = /^(\d+)?\s*([a-zA-Z])?$/.exec(tf.trim());
    if (!m) return null;
    const raw = m[1] ? parseInt(m[1], 10) : 1;
    const mult = Number.isFinite(raw) && raw >= 1 ? raw : 1;
    return { mult, letter: m[2] };
}

function computeHtfBucket(tsMs: number, tf: string): number {
    const parsed = parseTfCountUnit(tf);
    if (parsed?.letter === 'M') {
        const d = new Date(tsMs);
        const totalMonths = d.getUTCFullYear() * 12 + d.getUTCMonth();
        const baseMonth = Math.floor(totalMonths / parsed.mult) * parsed.mult;
        return Date.UTC(Math.floor(baseMonth / 12), baseMonth % 12, 1);
    }
    if (parsed?.letter?.toLowerCase() === 'w') {
        const spanMs = parsed.mult * ONE_WEEK_MS;
        return MONDAY_ANCHOR_MS + Math.floor((tsMs - MONDAY_ANCHOR_MS) / spanMs) * spanMs;
    }
    const spanMs = timeframeToMs(tf);
    return Math.floor(tsMs / spanMs) * spanMs;
}

function toGroupCandles(
    bars: readonly OHLCV[],
    spec: Po3TimeframeSpec,
    count: number,
    group: 1 | 2,
    latestMainTime: number | undefined,
    live: boolean,
): { candles: Po3Candle[]; openLine: Po3OpenLine | null } {
    if (count <= 0) return { candles: [], openLine: null };
    const picked = normalizeBars(bars, latestMainTime).slice(-count);
    if (picked.length === 0) return { candles: [], openLine: null };
    const refTime = latestMainTime ?? Date.now();
    const refBucket = computeHtfBucket(refTime, spec.tf);
    const candles: Po3Candle[] = picked.map((bar, idx) => {
        const offset = picked.length - 1 - idx;
        const isLast = offset === 0;
        const barBucket = computeHtfBucket(bar.time, spec.tf);
        const forming = isLast && (latestMainTime !== undefined ? barBucket >= refBucket : live || barBucket >= refBucket);
        const label = offset > 0 ? `${spec.label}-${offset}` : forming ? `${spec.label}*` : spec.label;
        return {
            timeframeLabel: spec.label,
            label,
            forming,
            time: bar.time,
            open: bar.open,
            high: bar.high,
            low: bar.low,
            close: bar.close,
            group,
        };
    });
    const latest = candles[candles.length - 1]!;
    return {
        candles,
        openLine: {
            label: `${spec.label} Open`,
            price: latest.open,
            group,
            forming: latest.forming,
        },
    };
}

/** Pure builder turning fetched HTF1/HTF2 bars into the `Po3LayerData` payload. */
export function buildPo3LayerData(params: {
    htf1Spec: Po3TimeframeSpec;
    htf1Bars: readonly OHLCV[];
    htf2Spec: Po3TimeframeSpec;
    htf2Bars: readonly OHLCV[];
    config: Po3Config;
    latestMainTime?: number;
    live?: boolean;
}): Po3LayerData {
    const live = params.live ?? false;
    const g1 = toGroupCandles(params.htf1Bars, params.htf1Spec, params.config.countHtf1, 1, params.latestMainTime, live);
    const g2 = toGroupCandles(params.htf2Bars, params.htf2Spec, params.config.countHtf2, 2, params.latestMainTime, live);
    const openLines: Po3OpenLine[] = [];
    if (params.config.showOpenLines) {
        if (g1.openLine) openLines.push(g1.openLine);
        if (g2.openLine) openLines.push(g2.openLine);
    }
    return {
        candles: [...g1.candles, ...g2.candles],
        showOpenLines: params.config.showOpenLines,
        openLines,
    };
}

function mergeLiveBar(arr: OHLCV[], bar: OHLCV): void {
    const copy: OHLCV = { ...bar };
    if (arr.length === 0) {
        arr.push(copy);
        return;
    }
    const last = arr[arr.length - 1]!;
    if (isSameBar(last, copy)) {
        arr[arr.length - 1] = copy;
        return;
    }
    if (isNewerBar(copy, last)) {
        arr.push(copy);
        return;
    }
    for (let i = arr.length - 1; i >= 0; i -= 1) {
        const cur = arr[i]!;
        if (isSameBar(cur, copy)) {
            arr[i] = copy;
            return;
        }
        if (isNewerBar(copy, cur)) {
            arr.splice(i + 1, 0, copy);
            return;
        }
    }
    arr.unshift(copy);
}

const RETRY_THROTTLE_MS = 5_000;

function htfRangeStepMs(tf: string): number {
    const tfMs = timeframeToMs(tf);
    const parsed = parseTfCountUnit(tf);
    if (parsed?.letter === 'M') {
        return Math.max(tfMs, 32 * ONE_DAY_MS * parsed.mult);
    }
    return tfMs;
}

interface FetchedTfState {
    bucket: number;
    requestedCount: number;
    incomplete: boolean;
    attemptMainTime: number;
    attemptWallMs: number;
}

/**
 * Right-edge PO3 higher-timeframe candles overlay (`type: 'po3'`).
 * Fetches HTF bars strictly through `NativeIndicatorContext.fetchSeries` / `subscribeSeries`
 * and pushes them onto a dedicated renderer layer so the price pane autoscale is never disturbed.
 */
class Po3Indicator implements NativeIndicator {
    private ctx: NativeIndicatorContext | null = null;
    private inputs: Record<string, InputValue> = {};
    private suspended = false;
    private stopped = false;
    private fetchSeq = 0;
    private inFlightKey: string | null = null;
    private inFlightTfs = new Set<string>();
    private readonly inFlightLiveBars = new Map<string, OHLCV[]>();
    private readonly fetchedStateByTf = new Map<string, FetchedTfState>();
    private readonly liveBucketByTf = new Map<string, number>();
    private marketKey = '';
    private readonly barsByTf = new Map<string, OHLCV[]>();
    private readonly subs = new Map<string, Unsubscribe>();

    start(ctx: NativeIndicatorContext, inputs: Record<string, InputValue>): void {
        this.ctx = ctx;
        this.inputs = inputs;
        this.suspended = false;
        this.stopped = false;
        this.marketKey = `${ctx.symbol}|${ctx.timeframe}`;
        ctx.emit({}); // Mount legend row without adding any model series (zero autoscale impact).
        this.sync(true, true);
    }

    onBars(): void {
        if (!this.ctx || this.stopped || this.suspended) return;
        if (!this.ctx.live) {
            this.deactivateIdle(this.ctx, true);
            return;
        }
        const key = `${this.ctx.symbol}|${this.ctx.timeframe}`;
        if (key !== this.marketKey) {
            this.resetCache();
            this.marketKey = key;
            this.sync(true, true);
            return;
        }
        this.sync(false, false);
    }

    onViewport(): void {}

    setInputs(inputs: Record<string, InputValue>): void {
        this.inputs = inputs;
        if (!this.ctx || this.stopped || this.suspended) return;
        this.sync(false, true);
    }

    suspend(): void {
        this.suspended = true;
        this.cancelInFlight();
        this.clearSubs();
        this.ctx?.pushData(null);
    }

    resume(): void {
        this.suspended = false;
        if (!this.ctx || this.stopped) return;
        this.sync(true, true);
    }

    stop(): void {
        this.stopped = true;
        this.suspended = true;
        this.cancelInFlight();
        this.clearSubs();
        this.resetCache();
        this.ctx?.pushData(null);
        this.ctx = null;
    }

    private getLatestMainTime(ctx: NativeIndicatorContext): number | undefined {
        const mainBars = ctx.bars();
        if (mainBars.length === 0) return undefined;
        const t = mainBars[mainBars.length - 1]!.time;
        return Number.isFinite(t) ? t : undefined;
    }

    private validBarCount(tf: string, latestMainTime: number): number {
        return normalizeBars(this.barsByTf.get(tf) ?? [], latestMainTime).length;
    }

    private cancelInFlight(): void {
        this.fetchSeq += 1;
        this.inFlightKey = null;
        this.inFlightTfs.clear();
        this.inFlightLiveBars.clear();
    }

    private deactivateIdle(ctx: NativeIndicatorContext, clearCache: boolean): void {
        this.cancelInFlight();
        this.clearSubs();
        if (clearCache) this.resetCache();
        ctx.pushData(null);
        ctx.setStatus('idle');
    }

    private clearSubs(): void {
        for (const off of this.subs.values()) off();
        this.subs.clear();
    }

    private resetCache(): void {
        this.barsByTf.clear();
        this.fetchedStateByTf.clear();
        this.liveBucketByTf.clear();
        this.inFlightKey = null;
        this.inFlightTfs.clear();
        this.inFlightLiveBars.clear();
    }

    private pruneUnusedTfs(wanted: ReadonlySet<string>): boolean {
        let removed = false;
        for (const tf of [...this.barsByTf.keys()]) {
            if (!wanted.has(tf)) {
                this.barsByTf.delete(tf);
                removed = true;
            }
        }
        for (const tf of [...this.fetchedStateByTf.keys()]) {
            if (!wanted.has(tf)) {
                this.fetchedStateByTf.delete(tf);
                removed = true;
            }
        }
        for (const tf of [...this.liveBucketByTf.keys()]) {
            if (!wanted.has(tf)) this.liveBucketByTf.delete(tf);
        }
        for (const tf of [...this.inFlightLiveBars.keys()]) {
            if (!wanted.has(tf)) this.inFlightLiveBars.delete(tf);
        }
        return removed;
    }

    private ensureSubscriptions(pair: Po3TimeframePair, cfg: Po3Config): void {
        const ctx = this.ctx;
        if (!ctx || this.suspended || this.stopped) return;
        if (!ctx.live || !ctx.subscribeSeries) {
            this.clearSubs();
            return;
        }
        const wanted = new Set<string>([pair.htf1.tf]);
        if (cfg.countHtf2 > 0) wanted.add(pair.htf2.tf);

        for (const [tf, off] of [...this.subs.entries()]) {
            if (!wanted.has(tf)) {
                off();
                this.subs.delete(tf);
            }
        }
        for (const tf of wanted) {
            if (this.subs.has(tf)) continue;
            const off = ctx.subscribeSeries(ctx.symbol, tf, (bar) => {
                if (!this.ctx || this.stopped || this.suspended) return;
                if (!this.ctx.live || this.getLatestMainTime(this.ctx) === undefined) {
                    this.deactivateIdle(this.ctx, true);
                    return;
                }
                let arr = this.barsByTf.get(tf);
                if (!arr) {
                    arr = [];
                    this.barsByTf.set(tf, arr);
                }
                mergeLiveBar(arr, bar);
                if (this.inFlightTfs.has(tf)) {
                    let pending = this.inFlightLiveBars.get(tf);
                    if (!pending) {
                        pending = [];
                        this.inFlightLiveBars.set(tf, pending);
                    }
                    pending.push({ ...bar });
                }
                if (Number.isFinite(bar.time)) {
                    const barBucket = computeHtfBucket(bar.time, tf);
                    const prevBucket = this.liveBucketByTf.get(tf) ?? -Infinity;
                    if (barBucket > prevBucket) this.liveBucketByTf.set(tf, barBucket);
                }
                this.pushCurrent();
            });
            this.subs.set(tf, off);
        }
    }

    private sync(forceFetch: boolean, forceMissingBars: boolean): void {
        const ctx = this.ctx;
        if (!ctx || this.stopped || this.suspended) return;

        // H3: bar replay / non-live mode or missing main time anchor must never fetch, subscribe, or expose HTF data.
        const latestMainTime = this.getLatestMainTime(ctx);
        if (!ctx.live || latestMainTime === undefined) {
            this.deactivateIdle(ctx, true);
            return;
        }

        const pair = resolvePo3Timeframes(ctx.timeframe);
        const cfg = resolvePo3Config(this.inputs);
        if (!pair) {
            this.cancelInFlight();
            this.clearSubs();
            this.resetCache();
            ctx.pushData({ candles: [], showOpenLines: cfg.showOpenLines, openLines: [] } satisfies Po3LayerData);
            ctx.setStatus('idle');
            return;
        }

        const wantedSpecs: Array<{ tf: string; count: number; bucket: number }> = [
            { tf: pair.htf1.tf, count: cfg.countHtf1, bucket: computeHtfBucket(latestMainTime, pair.htf1.tf) },
        ];
        if (cfg.countHtf2 > 0) {
            wantedSpecs.push({
                tf: pair.htf2.tf,
                count: cfg.countHtf2,
                bucket: computeHtfBucket(latestMainTime, pair.htf2.tf),
            });
        }
        const wantedTfs = new Set(wantedSpecs.map((s) => s.tf));

        // Always reconcile subscriptions and prune removed TFs (e.g. countHtf2 lowered to 0).
        this.ensureSubscriptions(pair, cfg);
        const removedAny = this.pruneUnusedTfs(wantedTfs);
        if (removedAny) {
            this.cancelInFlight();
            this.pushCurrent();
        }

        if (!ctx.fetchSeries) {
            this.pushCurrent();
            ctx.setStatus('idle');
            return;
        }

        const nowWallMs = Date.now();
        const requests = wantedSpecs.filter(({ tf, count, bucket }) => {
            if (forceFetch) return true;
            const state = this.fetchedStateByTf.get(tf);
            if (!state) return true;
            if (count > state.requestedCount) return true;
            const validCount = this.validBarCount(tf, latestMainTime);
            if (forceMissingBars && validCount < count) return true;
            const lastLiveBucket = this.subs.has(tf) ? (this.liveBucketByTf.get(tf) ?? -Infinity) : -Infinity;
            if (bucket > Math.max(state.bucket, lastLiveBucket)) return true;
            if (!state.incomplete) return false;
            return latestMainTime > state.attemptMainTime || nowWallMs - state.attemptWallMs >= RETRY_THROTTLE_MS;
        });

        if (requests.length === 0) {
            this.pushCurrent();
            return;
        }

        const fetchKey = `${ctx.symbol}|${ctx.timeframe}|${requests.map((r) => `${r.tf}:${r.count}:${r.bucket}`).join(',')}`;
        if (this.inFlightKey === fetchKey) {
            // Same-window single-flight: do not cancel or duplicate the active request.
            this.pushCurrent();
            return;
        }

        const seq = ++this.fetchSeq;
        this.inFlightKey = fetchKey;
        this.inFlightTfs = new Set(requests.map((r) => r.tf));
        for (const r of requests) this.inFlightLiveBars.set(r.tf, []);

        ctx.setStatus('loading');
        void Promise.all(
            requests.map(async ({ tf, count, bucket }) => {
                const tfMs = timeframeToMs(tf);
                const stepMs = htfRangeStepMs(tf);
                const range = {
                    from: latestMainTime - (count + 2) * stepMs,
                    to: latestMainTime + tfMs,
                    limit: count + 4,
                };
                try {
                    const fetched = await ctx.fetchSeries!(ctx.symbol, tf, range);
                    return { tf, count, bucket, fetched, ok: true };
                } catch {
                    return { tf, count, bucket, fetched: [] as OHLCV[], ok: false };
                }
            }),
        ).then((results) => {
            if (seq !== this.fetchSeq || this.stopped || this.suspended || !this.ctx) return;
            this.inFlightKey = null;
            this.inFlightTfs.clear();

            const liveMainTime = this.getLatestMainTime(this.ctx);
            if (!this.ctx.live || liveMainTime === undefined) {
                this.inFlightLiveBars.clear();
                this.deactivateIdle(this.ctx, true);
                return;
            }

            const curPair = resolvePo3Timeframes(this.ctx.timeframe);
            const curCfg = resolvePo3Config(this.inputs);
            const curWanted = new Set<string>();
            if (curPair) {
                curWanted.add(curPair.htf1.tf);
                if (curCfg.countHtf2 > 0) curWanted.add(curPair.htf2.tf);
            }

            for (const { tf, count, bucket, fetched, ok } of results) {
                const arrived = this.inFlightLiveBars.get(tf) ?? [];
                this.inFlightLiveBars.delete(tf);
                if (!curWanted.has(tf)) continue;

                const nextBars = ok
                    ? normalizeBars(fetched)
                    : normalizeBars(this.barsByTf.get(tf) ?? []);
                for (const liveBar of arrived) {
                    mergeLiveBar(nextBars, liveBar);
                }
                this.barsByTf.set(tf, nextBars);
                const validAfterMerge = normalizeBars(nextBars, liveMainTime).length;
                this.fetchedStateByTf.set(tf, {
                    bucket,
                    requestedCount: count,
                    incomplete: !ok || validAfterMerge < count,
                    attemptMainTime: latestMainTime,
                    attemptWallMs: Date.now(),
                });
            }

            if (curPair) this.ensureSubscriptions(curPair, curCfg);
            this.pushCurrent();
            this.ctx.setStatus(this.ctx.live ? 'live' : 'idle');
        });
    }

    private pushCurrent(): void {
        const ctx = this.ctx;
        if (!ctx || this.stopped || this.suspended) return;
        const latestMainTime = this.getLatestMainTime(ctx);
        if (!ctx.live || latestMainTime === undefined) {
            this.deactivateIdle(ctx, true);
            return;
        }
        const pair = resolvePo3Timeframes(ctx.timeframe);
        const cfg = resolvePo3Config(this.inputs);
        if (!pair) {
            ctx.pushData({ candles: [], showOpenLines: cfg.showOpenLines, openLines: [] } satisfies Po3LayerData);
            return;
        }
        const payload = buildPo3LayerData({
            htf1Spec: pair.htf1,
            htf1Bars: this.barsByTf.get(pair.htf1.tf) ?? [],
            htf2Spec: pair.htf2,
            htf2Bars: this.barsByTf.get(pair.htf2.tf) ?? [],
            config: cfg,
            latestMainTime,
            live: ctx.live,
        });
        ctx.pushData(payload);
    }
}

export const po3Descriptor: NativeIndicatorDescriptor = {
    type: 'po3',
    title: msg('indicator.po3.title', 'PO3 HTF Candles'),
    shortTitle: msg('indicator.po3.shortTitle', 'PO3'),
    paneHint: 'price',
    overlay: true,
    inputsSchema: (): InputSchema[] => [
        localizeInput({ key: 'countHtf1', title: msg('indicator.po3.countHtf1', 'Primary HTF count'), type: 'int', defval: DEFAULT_COUNT_HTF1, min: 1, max: 8, step: 1 }),
        localizeInput({ key: 'countHtf2', title: msg('indicator.po3.countHtf2', 'Secondary HTF count'), type: 'int', defval: DEFAULT_COUNT_HTF2, min: 0, max: 4, step: 1 }),
        localizeInput({ key: 'showOpenLines', title: msg('indicator.po3.showOpenLines', 'Open reference lines'), type: 'bool', defval: DEFAULT_SHOW_OPEN_LINES }),
    ],
    defaultInputs: (): Record<string, InputValue> => ({
        countHtf1: DEFAULT_COUNT_HTF1,
        countHtf2: DEFAULT_COUNT_HTF2,
        showOpenLines: DEFAULT_SHOW_OPEN_LINES,
    }),
    create: () => new Po3Indicator(),
};

/** Register the built-in PO3 native indicator (idempotent). Called by the composition root. */
export function registerPo3(): void {
    registerNativeIndicator(po3Descriptor);
}
