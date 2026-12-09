export const DEFAULT_PAN_HISTORY_EDGE_BARS = 40;
export const DEFAULT_PAN_HISTORY_STEP_BARS = 500;
export const DEFAULT_PAN_HISTORY_MAX_BARS = 20_000;
export const DEFAULT_PAN_HISTORY_DEBOUNCE_MS = 180;
export const DEFAULT_PAN_HISTORY_EMPTY_COOLDOWN_MS = 15_000;
export const DEFAULT_HISTORY_COMPLETE_TIMEOUT_MS = 15_000;

export interface VelaPanHistoryRange {
  readonly from: number;
  readonly to: number;
}

export interface VelaPanHistoryChartLike {
  readonly bars?: () => ReadonlyArray<{ readonly time: number }>;
  readonly market?: {
    readonly symbol?: string;
    readonly timeframe?: string;
    readonly bars?: number;
  };
  readonly getVisibleRange?: () => VelaPanHistoryRange | null;
  readonly setMarket?: (next: { readonly bars?: number }) => Promise<void>;
  readonly historyComplete?: () => Promise<void>;
  readonly on?: (event: string, handler: (...args: unknown[]) => void) => () => void;
  readonly renderer?: {
    readonly onViewportChange?: (cb: (range: VelaPanHistoryRange) => void) => () => void;
  };
}

export interface VelaPanHistoryLoaderOptions {
  readonly edgeBars?: number;
  readonly stepBars?: number;
  readonly maxBars?: number;
  readonly debounceMs?: number;
  readonly emptyCooldownMs?: number;
  readonly historyCompleteTimeoutMs?: number;
  readonly isBlocked?: () => boolean;
  readonly now?: () => number;
  readonly onHistoryExtended?: (info: {
    readonly beforeCount: number;
    readonly afterCount: number;
    readonly oldestTs: number;
  }) => void;
}

export interface VelaPanHistoryLoaderHandle {
  readonly dispose: () => void;
  readonly resetCooldown: () => void;
}

function isValidRange(value: unknown): value is VelaPanHistoryRange {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as { from?: unknown; to?: unknown };
  return (
    typeof candidate.from === "number" &&
    Number.isFinite(candidate.from) &&
    typeof candidate.to === "number" &&
    Number.isFinite(candidate.to)
  );
}

async function awaitHistoryCompleteWithTimeout(
  historyComplete: () => Promise<void>,
  timeoutMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      historyComplete().catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

/**
 * Attaches left-pan/zoom automatic history expansion to a Vela chart instance.
 * When the visible left edge approaches the oldest loaded bar, requests deeper history
 * via `chart.setMarket({ bars })` while avoiding overlapping backfills and genesis loops.
 */
export function attachVelaPanHistoryLoader(
  chart: VelaPanHistoryChartLike,
  options: VelaPanHistoryLoaderOptions = {},
): VelaPanHistoryLoaderHandle {
  const edgeBars = Math.max(1, options.edgeBars ?? DEFAULT_PAN_HISTORY_EDGE_BARS);
  const stepBars = Math.max(1, options.stepBars ?? DEFAULT_PAN_HISTORY_STEP_BARS);
  const maxBars = Math.max(stepBars, options.maxBars ?? DEFAULT_PAN_HISTORY_MAX_BARS);
  const debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_PAN_HISTORY_DEBOUNCE_MS);
  const emptyCooldownMs = Math.max(
    0,
    options.emptyCooldownMs ?? DEFAULT_PAN_HISTORY_EMPTY_COOLDOWN_MS,
  );
  const historyCompleteTimeoutMs = Math.max(
    1,
    options.historyCompleteTimeoutMs ?? DEFAULT_HISTORY_COMPLETE_TIMEOUT_MS,
  );
  const now = options.now ?? (() => Date.now());

  let destroyed = false;
  let inFlight = false;
  let epoch = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let lastRequestedBars = 0;
  let latestViewportRange: VelaPanHistoryRange | null = null;
  let viewportSawUpdateWhileInFlight = false;
  let emptyCooldown: {
    readonly marketKey: string;
    readonly oldestTs: number;
    readonly untilTs: number;
  } | null = null;

  const clearDebounce = (): void => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  };

  const resolveMarketKey = (): string =>
    `${chart.market?.symbol ?? ""}|${chart.market?.timeframe ?? ""}`;

  const shouldTriggerForRange = (range: VelaPanHistoryRange): boolean => {
    if (destroyed || inFlight || options.isBlocked?.()) {
      return false;
    }
    const bars = chart.bars?.() ?? [];
    if (bars.length === 0) {
      return false;
    }
    const edgeIdx =
      bars.length === 1
        ? 0
        : Math.min(bars.length - 1, Math.max(1, Math.min(edgeBars, Math.floor(bars.length / 4))));
    const triggerTs = bars[edgeIdx]!.time;
    if (!Number.isFinite(range.from) || range.from > triggerTs) {
      return false;
    }

    const currentMarketBars = chart.market?.bars ?? 500;
    if (Math.max(bars.length, currentMarketBars) >= maxBars) {
      return false;
    }

    const marketKey = resolveMarketKey();
    const oldestTs = bars[0]!.time;
    if (
      emptyCooldown &&
      emptyCooldown.marketKey === marketKey &&
      emptyCooldown.oldestTs === oldestTs &&
      now() < emptyCooldown.untilTs
    ) {
      return false;
    }

    return true;
  };

  const scheduleCheck = (range: VelaPanHistoryRange): void => {
    if (destroyed) {
      return;
    }
    latestViewportRange = range;
    if (inFlight) {
      viewportSawUpdateWhileInFlight = true;
      return;
    }
    clearDebounce();
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void maybeExtendHistory(latestViewportRange ?? range);
    }, debounceMs);
  };

  const maybeExtendHistory = async (range: VelaPanHistoryRange): Promise<void> => {
    if (!shouldTriggerForRange(range)) {
      return;
    }
    const beforeBars = chart.bars?.() ?? [];
    if (beforeBars.length === 0) {
      return;
    }
    const beforeCount = beforeBars.length;
    const beforeOldestTs = beforeBars[0]!.time;
    const currentMarketBars = chart.market?.bars ?? 500;
    const marketKey = resolveMarketKey();
    const runEpoch = epoch;

    const nextBars = Math.min(
      maxBars,
      Math.max(beforeCount, currentMarketBars, lastRequestedBars) + stepBars,
    );
    if (nextBars <= Math.max(beforeCount, currentMarketBars)) {
      return;
    }

    inFlight = true;
    viewportSawUpdateWhileInFlight = false;
    lastRequestedBars = nextBars;
    let shouldFollowUp = false;

    try {
      await chart.setMarket?.({ bars: nextBars });
      if (typeof chart.historyComplete === "function") {
        await awaitHistoryCompleteWithTimeout(chart.historyComplete, historyCompleteTimeoutMs);
      }
      if (destroyed || epoch !== runEpoch) {
        return;
      }

      const afterBars = chart.bars?.() ?? [];
      const afterOldestTs = afterBars[0]?.time;
      if (afterOldestTs === undefined || afterOldestTs >= beforeOldestTs) {
        emptyCooldown = {
          marketKey,
          oldestTs: beforeOldestTs,
          untilTs: now() + emptyCooldownMs,
        };
      } else {
        emptyCooldown = null;
        options.onHistoryExtended?.({
          beforeCount,
          afterCount: afterBars.length,
          oldestTs: afterOldestTs,
        });
        const currentVisible = chart.getVisibleRange?.() ?? latestViewportRange;
        if (currentVisible && isValidRange(currentVisible)) {
          latestViewportRange = currentVisible;
          shouldFollowUp = true;
        }
      }
    } catch {
      if (!destroyed && epoch === runEpoch) {
        emptyCooldown = {
          marketKey,
          oldestTs: beforeOldestTs,
          untilTs: now() + emptyCooldownMs,
        };
      }
    } finally {
      inFlight = false;
      const followUpRange = latestViewportRange;
      const retryAfterInFlight =
        (shouldFollowUp || viewportSawUpdateWhileInFlight) &&
        !destroyed &&
        epoch === runEpoch &&
        followUpRange !== null &&
        shouldTriggerForRange(followUpRange);
      viewportSawUpdateWhileInFlight = false;
      if (retryAfterInFlight && followUpRange) {
        scheduleCheck(followUpRange);
      }
    }
  };

  const unsubs: Array<() => void> = [];
  if (typeof chart.on === "function") {
    unsubs.push(
      chart.on("viewport:changed", (payload) => {
        if (isValidRange(payload)) {
          scheduleCheck(payload);
        }
      }),
    );
    unsubs.push(
      chart.on("market:changed", () => {
        epoch += 1;
        clearDebounce();
        lastRequestedBars = 0;
        emptyCooldown = null;
        latestViewportRange = null;
        viewportSawUpdateWhileInFlight = false;
      }),
    );
  } else if (typeof chart.renderer?.onViewportChange === "function") {
    unsubs.push(
      chart.renderer.onViewportChange((range) => {
        if (isValidRange(range)) {
          scheduleCheck(range);
        }
      }),
    );
  }

  return {
    resetCooldown: () => {
      emptyCooldown = null;
    },
    dispose: () => {
      if (destroyed) {
        return;
      }
      destroyed = true;
      clearDebounce();
      for (const off of unsubs) {
        try {
          off();
        } catch {
          // Ignore unsubscribe failures
        }
      }
    },
  };
}
