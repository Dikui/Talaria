import type { ChartOverlay, MarketBriefing } from "@talaria/types";

export interface Citation {
  label: string;
  start: number;
  end: number;
  overlayId?: string;
  prices?: number[];
}

export function overlayCitation(o: ChartOverlay, last: number): Citation {
  const g = o.geometry;
  const base = { label: o.title, overlayId: o.overlayId };
  if ("startTs" in g)
    return {
      ...base,
      start: g.startTs,
      end: o.lifecycle?.dormantAtTs ?? g.endTs ?? last,
      prices: g.kind === "key_level" ? [Number(g.price)] : [Number(g.lowerPrice), Number(g.upperPrice)],
    };
  const anchors =
    g.kind === "drawing"
      ? g.anchors
      : g.kind === "annotation"
        ? [g.anchor]
        : g.kind === "trendline"
          ? [g.start, g.end]
          : [g.upperStart, g.upperEnd, g.lowerStart, g.lowerEnd];
  const times = anchors.map((a) => a.ts);
  return {
    ...base,
    start: Math.min(...times),
    end: o.lifecycle?.dormantAtTs ?? Math.max(...times),
    prices: anchors.map((a) => Number(a.price)),
  };
}

export interface ChartCandle {
  time: number;
  low: number;
  high: number;
}

// Match only against this cell's candles. Bare clock times use the latest visible UTC day.
export function briefingCitations(
  brief: MarketBriefing,
  bars: readonly ChartCandle[],
  overlays: readonly ChartOverlay[],
): Citation[] {
  const first = bars[0]?.time,
    last = bars.at(-1)?.time;
  if (first === undefined || last === undefined) return [];
  const matches = new Map<string, Citation>();
  const add = (c: Citation) => {
    if (c.start <= c.end && c.start <= last && c.end >= first) matches.set(c.overlayId ?? c.label, c);
  };
  const targets = overlays.filter((o) => o.active && o.instrumentId === brief.instrumentId);
  let explicit = false;
  for (const ref of brief.evidenceRefs) {
    const match = /^(?:bar:(\d+)|range:(\d+)-(\d+)|overlay:(.+))$/.exec(ref);
    if (!match) continue;
    explicit = true;
    if (match[4]) {
      const o = targets.find((o) => o.overlayId === match[4]);
      if (o) add(overlayCitation(o, last));
    } else {
      const start = Number(match[1] ?? match[2]),
        end = Number(match[1] ?? match[3]);
      if (bars.some((b) => b.time === start) && bars.some((b) => b.time === end)) {
        const stamp = (ts: number) => new Date(ts).toISOString().slice(5, 16).replace("T", " ");
        add({ label: start === end ? stamp(start) : stamp(start) + " – " + stamp(end), start, end });
      }
    }
  }
  if (explicit) return [...matches.values()];
  const text = [brief.title, brief.summary, ...brief.keyFindings, brief.rationale].join("\n");
  for (const o of targets) if (text.includes(o.title)) add(overlayCitation(o, last));
  const clock = (hhmm: string, until = last) =>
    bars.findLast((b) => b.time <= until && new Date(b.time).toISOString().slice(11, 16) === hhmm)?.time;
  const rest = text
    .replace(/\b\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?/g, (label) => {
      const ts = Date.parse(/Z|[+-]\d\d:\d\d$/.test(label) ? label : label + "Z");
      if (bars.some((b) => b.time === ts)) add({ label, start: ts, end: ts });
      return "";
    })
    .replace(/\b(\d\d:\d\d)(?:\s*[-–—~至]\s*(\d\d:\d\d))?/g, (label, a, b) => {
      const end = clock(b ?? a),
        start = clock(a, end);
      if (start !== undefined && end !== undefined) add({ label, start, end });
      return "";
    });
  for (const m of rest.matchAll(
    /(?<![\d.:-])(\d+(?:,\d{3})*(?:\.\d+)?)\s*[-–—~至]\s*(\d+(?:,\d{3})*(?:\.\d+)?)(?!\d|[.,]\d|[:-])/g,
  )) {
    const prices = [Number(m[1]!.replaceAll(",", "")), Number(m[2]!.replaceAll(",", ""))];
    const touched = bars.filter((b) => b.low <= Math.max(...prices) && b.high >= Math.min(...prices));
    if (touched.length) add({ label: m[0], start: touched[0]!.time, end: touched.at(-1)!.time, prices });
  }
  return [...matches.values()];
}
