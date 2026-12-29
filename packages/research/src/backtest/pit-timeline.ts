import {
  resolveBacktestAvailabilityMode,
  type BacktestAvailabilityMode,
  type BarRecord,
  type DerivativeRecord,
  type Timeframe,
} from "@talaria/types";
import { barCloseTs } from "@talaria/data-foundation";

/**
 * Returns the effective availability timestamp for a bar or derivative under the chosen mode.
 * Under `strict_pit`, prefers Hub receipt time (`sourceTsAvailable`) when present and falls back
 * to local persistence time (`tsAvailable`) without rewriting either timestamp.
 */
export function getEffectiveAvailableTs(
  record: Pick<BarRecord | DerivativeRecord, "tsAvailable" | "sourceTsAvailable">,
  availabilityMode: BacktestAvailabilityMode = "event_clock",
): number {
  if (availabilityMode === "strict_pit") {
    return record.sourceTsAvailable ?? record.tsAvailable;
  }
  return record.tsAvailable;
}

export interface PitBarTimelineOptions {
  readonly availabilityMode?: BacktestAvailabilityMode;
}

function sliceUpToMaxEventTs(
  sortedBars: readonly BarRecord[],
  maxEventTs: number,
): readonly BarRecord[] {
  let lo = 0;
  let hi = sortedBars.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sortedBars[mid]!.tsEvent <= maxEventTs) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return sortedBars.slice(0, lo);
}

/**
 * Maintains an incremental bitemporal point-in-time (PIT) view across all bar
 * revisions so replays observe only revisions available at or before each cutoff.
 */
export class PitBarTimeline {
  private readonly availabilityMode: BacktestAvailabilityMode;
  private readonly sortedRevisions: readonly BarRecord[];
  private readonly indexByEventTs = new Map<number, number>();
  private orderedVisible: BarRecord[] = [];
  private cursor = 0;
  private lastCutoffTs = -Infinity;
  private dirty = false;

  constructor(
    bars: readonly BarRecord[],
    barRevisions?: readonly BarRecord[],
    options?: PitBarTimelineOptions,
  ) {
    this.availabilityMode = resolveBacktestAvailabilityMode(options ?? {});
    const source = barRevisions && barRevisions.length > 0 ? barRevisions : bars;
    this.sortedRevisions = source
      .slice()
      .sort(
        (a, b) =>
          getEffectiveAvailableTs(a, this.availabilityMode) -
            getEffectiveAvailableTs(b, this.availabilityMode) ||
          (a.revision ?? 1) - (b.revision ?? 1) ||
          a.tsEvent - b.tsEvent,
      );
  }

  /**
   * Returns true if any bar or revision became available strictly after its bar close.
   */
  hasDelayedRevisions(timeframe: Timeframe): boolean {
    for (const bar of this.sortedRevisions) {
      if (getEffectiveAvailableTs(bar, this.availabilityMode) > barCloseTs(bar.tsEvent, timeframe)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Returns all bars visible as of `cutoffTs` (strictly `effectiveTsAvailable <= cutoffTs`)
   * with `tsEvent <= maxEventTs`, ordered by `tsEvent ASC`.
   */
  getVisibleBarsUpTo(cutoffTs: number, maxEventTs?: number): readonly BarRecord[] {
    if (cutoffTs < this.lastCutoffTs) {
      this.cursor = 0;
      this.orderedVisible = [];
      this.indexByEventTs.clear();
      this.dirty = false;
    }
    this.lastCutoffTs = cutoffTs;

    while (
      this.cursor < this.sortedRevisions.length &&
      getEffectiveAvailableTs(this.sortedRevisions[this.cursor]!, this.availabilityMode) <= cutoffTs
    ) {
      const rev = this.sortedRevisions[this.cursor]!;
      this.cursor += 1;

      const existingIdx = this.indexByEventTs.get(rev.tsEvent);
      if (existingIdx !== undefined) {
        const existing = this.orderedVisible[existingIdx]!;
        const revAvail = getEffectiveAvailableTs(rev, this.availabilityMode);
        const existingAvail = getEffectiveAvailableTs(existing, this.availabilityMode);
        if (
          revAvail > existingAvail ||
          (revAvail === existingAvail && (rev.revision ?? 1) >= (existing.revision ?? 1))
        ) {
          this.orderedVisible[existingIdx] = rev;
        }
        continue;
      }

      if (
        this.dirty ||
        (this.orderedVisible.length > 0 &&
          rev.tsEvent <= this.orderedVisible[this.orderedVisible.length - 1]!.tsEvent)
      ) {
        this.dirty = true;
      }
      // Keep indexByEventTs in sync immediately so subsequent revisions in the same batch deduplicate in place.
      this.indexByEventTs.set(rev.tsEvent, this.orderedVisible.length);
      this.orderedVisible.push(rev);
    }

    if (this.dirty) {
      this.orderedVisible.sort((a, b) => a.tsEvent - b.tsEvent);
      this.indexByEventTs.clear();
      for (let idx = 0; idx < this.orderedVisible.length; idx += 1) {
        this.indexByEventTs.set(this.orderedVisible[idx]!.tsEvent, idx);
      }
      this.dirty = false;
    }

    return maxEventTs === undefined
      ? this.orderedVisible.slice()
      : sliceUpToMaxEventTs(this.orderedVisible, maxEventTs);
  }
}
