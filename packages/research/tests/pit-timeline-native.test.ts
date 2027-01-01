import { describe, expect, it } from "vitest";
import { PitBarTimeline } from "../src/backtest/pit-timeline.js";
import { nativeBars } from "./native-replay-fixtures.js";

describe("PIT updates between sparse replay wakeups", () => {
  // Preserve every native venue price. Delay only the clock for one existing event.
  const days = nativeBars("2023-01", "1d").slice(0, 14);
  const delayed = days[9]!;
  const missing = days.filter((bar) => bar !== delayed);
  const cutoff = days[11]!.tsAvailable;
  const first = { ...delayed, revision: 1, tsAvailable: cutoff + 1 };
  const latest = { ...delayed, revision: 2, tsAvailable: cutoff + 2 };

  it("keeps only the last visible revision when a gap closes twice between reads", () => {
    const timeline = new PitBarTimeline([...missing, latest, first]);
    expect(timeline.getVisibleBarsUpTo(cutoff)).toEqual(missing.slice(0, 11));
    const closed = timeline.getVisibleBarsUpTo(days[12]!.tsAvailable);
    expect(closed.map((b) => b.tsEvent)).toEqual(days.slice(0, 13).map((b) => b.tsEvent));
    expect(closed[9]).toBe(latest);
    expect(timeline.getVisibleBarsUpTo(first.tsAvailable)[9]).toBe(first);
    expect(timeline.getVisibleBarsUpTo(cutoff)).toEqual(missing.slice(0, 11));
    expect(timeline.getVisibleBarsUpTo(days[13]!.tsAvailable)).toHaveLength(14);
  });

  it("resolves equal availability by revision even before reordering a late event", () => {
    const simultaneous = { ...first, tsAvailable: latest.tsAvailable };
    const timeline = new PitBarTimeline([...missing, latest, simultaneous]);
    const visible = timeline.getVisibleBarsUpTo(latest.tsAvailable, delayed.tsEvent);
    expect(visible).toHaveLength(10);
    expect(visible.at(-1)).toBe(latest);
  });
});
