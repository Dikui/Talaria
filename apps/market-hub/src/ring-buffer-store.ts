import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  HUB_RETENTION_MS,
  formatBarChannel,
  formatDerivativeChannel,
  type HubResumeResetReason,
} from "@talaria/data-foundation/feeds";
import {
  BarRecordSchema,
  DerivativeRecordSchema,
  MarketTickerSnapshotSchema,
  type BarRecord,
  type DerivativeKind,
  type DerivativeRecord,
  type MarketTickEvent,
  type MarketTickerSnapshot,
  type Timeframe,
} from "@talaria/types";

export type BufferedEventKind = "bar" | "derivative" | "ticker";

export interface BufferedHubEventInput {
  readonly channel: string;
  readonly venue: string;
  readonly kind: BufferedEventKind;
  readonly tsEvent: number;
  readonly tsAvailable: number;
  readonly payload: unknown;
  /** Optional ticker snapshots to upsert into `hub_latest_tickers` atomically. */
  readonly tickerSnapshots?: readonly MarketTickerSnapshot[];
}

export interface BufferedHubEvent {
  readonly seq: number;
  readonly hubBootId: string;
  readonly channel: string;
  readonly venue: string;
  readonly kind: BufferedEventKind;
  readonly tsEvent: number;
  readonly tsAvailable: number;
  readonly payload: unknown;
}

export interface HubBufferStats {
  readonly hubBootId: string;
  readonly minSeq: number;
  readonly headSeq: number;
  readonly evictedThroughSeq: number;
  readonly bufferedEvents: number;
  readonly memoryEvents: number;
  readonly retentionMs: number;
}

export type ResumeCheckResult =
  | { readonly ok: true; readonly fromSeq: number; readonly toSeq: number }
  | {
      readonly ok: false;
      readonly reason: HubResumeResetReason;
      readonly hubBootId: string;
      readonly headSeq: number;
    };

export interface RingBufferStoreOptions {
  readonly dbPath: string;
  readonly retentionMs?: number;
  readonly maxMemoryEvents?: number;
  readonly tickerPersistIntervalMs?: number;
  readonly now?: () => number;
}

interface RawEventRow {
  readonly seq: number;
  readonly hub_boot_id: string;
  readonly channel: string;
  readonly venue: string;
  readonly kind: string;
  readonly ts_event: number;
  readonly ts_available: number;
  readonly payload_json: string;
}

interface RawTickerRow {
  readonly venue: string;
  readonly instrument_id: string;
  readonly payload_json: string;
}

function parseMetaInt(raw: string | undefined): number {
  if (!raw || !/^\d+$/.test(raw)) {
    return 0;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function rowToEvent(row: RawEventRow): BufferedHubEvent {
  return {
    seq: row.seq,
    hubBootId: row.hub_boot_id,
    channel: row.channel,
    venue: row.venue,
    kind: row.kind as BufferedEventKind,
    tsEvent: row.ts_event,
    tsAvailable: row.ts_available,
    payload: JSON.parse(row.payload_json) as unknown,
  };
}

/**
 * 48-hour SQLite (WAL) + in-memory ring buffer storing replayable closed bars,
 * derivative records, and ticker snapshots keyed by `(hubBootId, seq)`.
 *
 * - Clean restarts preserve `hubBootId` and continue monotonic `seq`.
 * - A fresh or wiped database rotates a new `hubBootId`.
 * - Pruning records older than `retentionMs` advances `evictedThroughSeq` atomically
 *   so stale `resume` cursors emit `resume_reset(seq_evicted)`.
 */
export class RingBufferStore {
  readonly dbPath: string;
  readonly journalMode: string;
  readonly retentionMs: number;
  readonly maxMemoryEvents: number;

  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly tickerPersistIntervalMs: number;
  private readonly ring: BufferedHubEvent[] = [];
  private readonly latestTickersByVenue = new Map<string, Map<string, MarketTickerSnapshot>>();
  private readonly latestTickersUpdatedTs = new Map<string, number>();
  private readonly dirtyTickerVenues = new Set<string>();
  private readonly lastTickerPersistTs = new Map<string, number>();

  private hubBootIdValue: string;
  private headSeqValue: number;
  private evictedThroughSeqValue: number;
  private closed = false;

  private readonly insertEventStmt: ReturnType<DatabaseSync["prepare"]>;
  private readonly setMetaStmt: ReturnType<DatabaseSync["prepare"]>;
  private readonly upsertTickerStmt: ReturnType<DatabaseSync["prepare"]>;

  constructor(options: RingBufferStoreOptions) {
    this.dbPath = options.dbPath;
    this.retentionMs = Math.max(1_000, options.retentionMs ?? HUB_RETENTION_MS);
    this.maxMemoryEvents = Math.max(100, options.maxMemoryEvents ?? 50_000);
    this.tickerPersistIntervalMs = Math.max(0, options.tickerPersistIntervalMs ?? 15_000);
    this.now = options.now ?? (() => Date.now());

    if (this.dbPath !== ":memory:") {
      mkdirSync(path.dirname(path.resolve(this.dbPath)), { recursive: true });
    }

    this.db = new DatabaseSync(this.dbPath);
    const modeRow = this.db.prepare("PRAGMA journal_mode = WAL").get() as
      | { journal_mode?: string }
      | undefined;
    this.journalMode = modeRow?.journal_mode ?? "memory";
    this.db.exec("PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");

    this.initSchema();

    this.insertEventStmt = this.db.prepare(`
      INSERT INTO hub_events (
        seq, hub_boot_id, channel, venue, kind, ts_event, ts_available, payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.setMetaStmt = this.db.prepare(`
      INSERT INTO hub_meta (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);
    this.upsertTickerStmt = this.db.prepare(`
      INSERT INTO hub_latest_tickers (
        venue, instrument_id, ts_event, ts_available, payload_json
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(venue, instrument_id) DO UPDATE SET
        ts_event = excluded.ts_event,
        ts_available = excluded.ts_available,
        payload_json = excluded.payload_json
      WHERE excluded.ts_available >= hub_latest_tickers.ts_available
    `);

    const state = this.loadOrInitMeta();
    this.hubBootIdValue = state.hubBootId;
    this.headSeqValue = state.headSeq;
    this.evictedThroughSeqValue = state.evictedThroughSeq;

    this.prune(this.now());
    this.hydrateMemoryCaches();
  }

  get hubBootId(): string {
    return this.hubBootIdValue;
  }

  get headSeq(): number {
    return this.headSeqValue;
  }

  get evictedThroughSeq(): number {
    return this.evictedThroughSeqValue;
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS hub_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS hub_events (
        seq INTEGER PRIMARY KEY,
        hub_boot_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        venue TEXT NOT NULL,
        kind TEXT NOT NULL,
        ts_event INTEGER NOT NULL,
        ts_available INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_hub_events_ts_available
        ON hub_events (ts_available);
      CREATE INDEX IF NOT EXISTS idx_hub_events_channel_seq
        ON hub_events (channel, seq);
      CREATE INDEX IF NOT EXISTS idx_hub_events_venue_kind_ts
        ON hub_events (venue, kind, ts_event);

      CREATE TABLE IF NOT EXISTS hub_latest_tickers (
        venue TEXT NOT NULL,
        instrument_id TEXT NOT NULL,
        ts_event INTEGER NOT NULL,
        ts_available INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        PRIMARY KEY (venue, instrument_id)
      );
    `);
  }

  private loadOrInitMeta(): {
    readonly hubBootId: string;
    readonly headSeq: number;
    readonly evictedThroughSeq: number;
  } {
    const rows = this.db.prepare("SELECT key, value FROM hub_meta").all() as unknown as Array<{
      readonly key: string;
      readonly value: string;
    }>;
    const meta = new Map<string, string>();
    for (const row of rows) {
      meta.set(row.key, row.value);
    }

    const existingBootId = meta.get("hub_boot_id");
    if (!existingBootId || existingBootId.trim().length === 0) {
      const freshBootId = randomUUID();
      this.db.exec("BEGIN");
      try {
        this.setMetaStmt.run("hub_boot_id", freshBootId);
        this.setMetaStmt.run("head_seq", "0");
        this.setMetaStmt.run("evicted_through_seq", "0");
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
      return { hubBootId: freshBootId, headSeq: 0, evictedThroughSeq: 0 };
    }

    const storedHeadSeq = parseMetaInt(meta.get("head_seq"));
    const storedEvictedSeq = parseMetaInt(meta.get("evicted_through_seq"));
    const maxRow = this.db.prepare("SELECT MAX(seq) AS max_seq FROM hub_events").get() as
      | { readonly max_seq: number | null }
      | undefined;
    const maxEventSeq = maxRow?.max_seq ?? 0;
    const headSeq = Math.max(storedHeadSeq, maxEventSeq);

    if (headSeq > storedHeadSeq) {
      this.setMetaStmt.run("head_seq", String(headSeq));
    }
    return {
      hubBootId: existingBootId,
      headSeq,
      evictedThroughSeq: Math.min(storedEvictedSeq, headSeq),
    };
  }

  private hydrateMemoryCaches(): void {
    const eventRows = this.db
      .prepare(
        `
        SELECT seq, hub_boot_id, channel, venue, kind, ts_event, ts_available, payload_json
        FROM (
          SELECT seq, hub_boot_id, channel, venue, kind, ts_event, ts_available, payload_json
          FROM hub_events
          ORDER BY seq DESC
          LIMIT ?
        )
        ORDER BY seq ASC
      `,
      )
      .all(this.maxMemoryEvents) as unknown as RawEventRow[];

    this.ring.length = 0;
    for (const row of eventRows) {
      this.ring.push(rowToEvent(row));
    }

    const tickerRows = this.db
      .prepare("SELECT venue, instrument_id, payload_json FROM hub_latest_tickers")
      .all() as unknown as RawTickerRow[];
    this.latestTickersByVenue.clear();
    this.latestTickersUpdatedTs.clear();
    for (const row of tickerRows) {
      try {
        const parsed = MarketTickerSnapshotSchema.safeParse(JSON.parse(row.payload_json));
        if (!parsed.success) {
          continue;
        }
        const venueKey = row.venue.toLowerCase();
        if (parsed.data.venue.toLowerCase() !== venueKey) {
          continue;
        }
        let bucket = this.latestTickersByVenue.get(venueKey);
        if (!bucket) {
          bucket = new Map();
          this.latestTickersByVenue.set(venueKey, bucket);
        }
        bucket.set(row.instrument_id, parsed.data);
        const prevUpdated = this.latestTickersUpdatedTs.get(venueKey) ?? 0;
        if (parsed.data.tsAvailable > prevUpdated) {
          this.latestTickersUpdatedTs.set(venueKey, parsed.data.tsAvailable);
        }
      } catch {
        // Skip malformed persisted row without crashing startup.
      }
    }
  }

  append(input: BufferedHubEventInput): BufferedHubEvent {
    this.assertOpen();
    const nextSeq = this.headSeqValue + 1;
    const venueKey = input.venue.trim().toLowerCase();
    const payloadJson = JSON.stringify(input.payload);

    this.db.exec("BEGIN");
    try {
      this.insertEventStmt.run(
        nextSeq,
        this.hubBootIdValue,
        input.channel,
        venueKey,
        input.kind,
        input.tsEvent,
        input.tsAvailable,
        payloadJson,
      );
      this.setMetaStmt.run("head_seq", String(nextSeq));

      if (input.tickerSnapshots && input.tickerSnapshots.length > 0) {
        for (const snap of input.tickerSnapshots) {
          if (snap.venue.toLowerCase() !== venueKey) {
            continue;
          }
          this.upsertTickerStmt.run(
            venueKey,
            snap.instrumentId,
            snap.tsEvent,
            snap.tsAvailable,
            JSON.stringify(snap),
          );
        }
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    this.headSeqValue = nextSeq;
    const record: BufferedHubEvent = {
      seq: nextSeq,
      hubBootId: this.hubBootIdValue,
      channel: input.channel,
      venue: venueKey,
      kind: input.kind,
      tsEvent: input.tsEvent,
      tsAvailable: input.tsAvailable,
      payload: input.payload,
    };
    this.ring.push(record);
    if (this.ring.length > this.maxMemoryEvents) {
      this.ring.splice(0, this.ring.length - this.maxMemoryEvents);
    }

    if (input.tickerSnapshots && input.tickerSnapshots.length > 0) {
      let bucket = this.latestTickersByVenue.get(venueKey);
      if (!bucket) {
        bucket = new Map();
        this.latestTickersByVenue.set(venueKey, bucket);
      }
      let latestTs = this.latestTickersUpdatedTs.get(venueKey) ?? 0;
      for (const snap of input.tickerSnapshots) {
        if (snap.venue.toLowerCase() !== venueKey) {
          continue;
        }
        const existing = bucket.get(snap.instrumentId);
        if (!existing || snap.tsAvailable >= existing.tsAvailable) {
          bucket.set(snap.instrumentId, snap);
        }
        if (snap.tsAvailable > latestTs) {
          latestTs = snap.tsAvailable;
        }
      }
      this.latestTickersUpdatedTs.set(venueKey, latestTs);
    }

    return record;
  }

  /**
   * Updates the in-memory latest ticker cache for a venue without appending to `hub_events`
   * or the replay ring buffer, and flushes `hub_latest_tickers` on a throttled interval.
   */
  recordLatestTickers(
    venue: string,
    snapshots: readonly MarketTickerSnapshot[],
    options?: { readonly flushNow?: boolean },
  ): void {
    this.assertOpen();
    if (snapshots.length === 0) {
      return;
    }
    const venueKey = venue.trim().toLowerCase();
    let bucket = this.latestTickersByVenue.get(venueKey);
    let latestTs = this.latestTickersUpdatedTs.get(venueKey) ?? 0;
    let matched = false;

    for (const snap of snapshots) {
      if (snap.venue.toLowerCase() !== venueKey) {
        continue;
      }
      matched = true;
      if (!bucket) {
        bucket = new Map();
        this.latestTickersByVenue.set(venueKey, bucket);
      }
      const existing = bucket.get(snap.instrumentId);
      if (!existing || snap.tsAvailable >= existing.tsAvailable) {
        bucket.set(snap.instrumentId, snap);
      }
      if (snap.tsAvailable > latestTs) {
        latestTs = snap.tsAvailable;
      }
    }

    if (!matched) {
      return;
    }

    this.latestTickersUpdatedTs.set(venueKey, latestTs);
    this.dirtyTickerVenues.add(venueKey);

    const nowTs = this.now();
    const lastPersist = this.lastTickerPersistTs.get(venueKey);
    if (
      options?.flushNow === true ||
      this.tickerPersistIntervalMs === 0 ||
      lastPersist === undefined ||
      nowTs - lastPersist >= this.tickerPersistIntervalMs
    ) {
      this.flushVenueTickers(venueKey, nowTs);
    }
  }

  flushDirtyTickers(nowTs: number = this.now()): void {
    if (this.closed) {
      return;
    }
    for (const venueKey of [...this.dirtyTickerVenues]) {
      this.flushVenueTickers(venueKey, nowTs);
    }
  }

  private flushVenueTickers(venueKey: string, nowTs: number): void {
    const bucket = this.latestTickersByVenue.get(venueKey);
    if (!bucket || bucket.size === 0) {
      this.dirtyTickerVenues.delete(venueKey);
      return;
    }
    this.db.exec("BEGIN");
    try {
      for (const snap of bucket.values()) {
        this.upsertTickerStmt.run(
          venueKey,
          snap.instrumentId,
          snap.tsEvent,
          snap.tsAvailable,
          JSON.stringify(snap),
        );
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    this.lastTickerPersistTs.set(venueKey, nowTs);
    this.dirtyTickerVenues.delete(venueKey);
  }

  checkResume(clientBootId: string, lastSeq: number): ResumeCheckResult {
    if (clientBootId !== this.hubBootIdValue) {
      return {
        ok: false,
        reason: "boot_mismatch",
        hubBootId: this.hubBootIdValue,
        headSeq: this.headSeqValue,
      };
    }
    if (!Number.isSafeInteger(lastSeq) || lastSeq < 0) {
      return {
        ok: false,
        reason: "seq_evicted",
        hubBootId: this.hubBootIdValue,
        headSeq: this.headSeqValue,
      };
    }
    if (lastSeq > this.headSeqValue) {
      return {
        ok: false,
        reason: "boot_mismatch",
        hubBootId: this.hubBootIdValue,
        headSeq: this.headSeqValue,
      };
    }
    if (lastSeq < this.evictedThroughSeqValue) {
      return {
        ok: false,
        reason: "seq_evicted",
        hubBootId: this.hubBootIdValue,
        headSeq: this.headSeqValue,
      };
    }
    return {
      ok: true,
      fromSeq: lastSeq + 1,
      toSeq: this.headSeqValue,
    };
  }

  /**
   * Returns replayable events in strictly ascending `seq` order within `[fromSeq, toSeq]`,
   * filtered to `channels`. Serves from the in-memory ring buffer when fully covered,
   * falling back transparently to SQLite when older retained rows exist only on disk.
   */
  queryRange(
    fromSeq: number,
    toSeq: number,
    channels: ReadonlySet<string>,
    limit?: number,
  ): BufferedHubEvent[] {
    this.assertOpen();
    if (channels.size === 0 || fromSeq > toSeq) {
      return [];
    }
    let maxItems: number | undefined;
    if (limit !== undefined) {
      const normalized = Math.floor(limit);
      if (!Number.isSafeInteger(normalized)) {
        throw new RangeError("queryRange limit must be a finite safe integer");
      }
      maxItems = Math.max(1, normalized);
    }
    const firstRingSeq = this.ring.length > 0 ? this.ring[0]!.seq : this.headSeqValue + 1;

    if (fromSeq >= firstRingSeq) {
      const results: BufferedHubEvent[] = [];
      let idx = this.lowerBoundRing(fromSeq);
      while (idx < this.ring.length) {
        const ev = this.ring[idx]!;
        if (ev.seq > toSeq) {
          break;
        }
        if (channels.has(ev.channel)) {
          results.push(ev);
          if (maxItems !== undefined && results.length >= maxItems) {
            break;
          }
        }
        idx += 1;
      }
      return results;
    }

    const channelList = [...channels];
    const results: BufferedHubEvent[] = [];
    if (channelList.length <= 200) {
      const placeholders = channelList.map(() => "?").join(", ");
      const limitClause = maxItems !== undefined ? "LIMIT ?" : "";
      const params =
        maxItems !== undefined
          ? [fromSeq, toSeq, ...channelList, maxItems]
          : [fromSeq, toSeq, ...channelList];
      const rows = this.db
        .prepare(
          `
          SELECT seq, hub_boot_id, channel, venue, kind, ts_event, ts_available, payload_json
          FROM hub_events
          WHERE seq >= ? AND seq <= ? AND channel IN (${placeholders})
          ORDER BY seq ASC
          ${limitClause}
        `,
        )
        .all(...params) as unknown as RawEventRow[];
      for (const row of rows) {
        results.push(rowToEvent(row));
      }
      return results;
    }

    const rows = this.db
      .prepare(
        `
        SELECT seq, hub_boot_id, channel, venue, kind, ts_event, ts_available, payload_json
        FROM hub_events
        WHERE seq >= ? AND seq <= ?
        ORDER BY seq ASC
      `,
      )
      .all(fromSeq, toSeq) as unknown as RawEventRow[];
    for (const row of rows) {
      if (channels.has(row.channel)) {
        results.push(rowToEvent(row));
        if (maxItems !== undefined && results.length >= maxItems) {
          break;
        }
      }
    }
    return results;
  }

  private lowerBoundRing(targetSeq: number): number {
    let lo = 0;
    let hi = this.ring.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.ring[mid]!.seq < targetSeq) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }

  getLatestTickers(venue: string): {
    readonly tickers: MarketTickerSnapshot[];
    readonly updatedTs: number;
  } {
    const venueKey = venue.trim().toLowerCase();
    const bucket = this.latestTickersByVenue.get(venueKey);
    if (!bucket || bucket.size === 0) {
      return { tickers: [], updatedTs: 0 };
    }
    const tickers = [...bucket.values()].sort((a, b) =>
      a.instrumentId.localeCompare(b.instrumentId),
    );
    return {
      tickers,
      updatedTs: this.latestTickersUpdatedTs.get(venueKey) ?? 0,
    };
  }

  queryBufferedClosedBars(params: {
    readonly instrumentId: string;
    readonly timeframe: Timeframe;
    readonly sinceTs?: number;
    readonly untilTs?: number;
    readonly limit?: number;
  }): BarRecord[] {
    this.assertOpen();
    const channel = formatBarChannel(params.instrumentId, params.timeframe);
    const clauses = ["channel = ?", "kind = 'bar'"];
    const bind: Array<string | number> = [channel];
    if (params.sinceTs !== undefined) {
      clauses.push("ts_event >= ?");
      bind.push(params.sinceTs);
    }
    if (params.untilTs !== undefined) {
      clauses.push("ts_event <= ?");
      bind.push(params.untilTs);
    }

    const rows = this.db
      .prepare(
        `
        SELECT payload_json
        FROM hub_events
        WHERE ${clauses.join(" AND ")}
        ORDER BY ts_event ASC, seq ASC
      `,
      )
      .all(...bind) as unknown as Array<{ readonly payload_json: string }>;

    const byTs = new Map<number, BarRecord>();
    for (const row of rows) {
      try {
        const tick = JSON.parse(row.payload_json) as Partial<MarketTickEvent>;
        const parsed = BarRecordSchema.safeParse(tick.bar);
        if (!parsed.success || !parsed.data.isClosed) {
          continue;
        }
        if (parsed.data.instrumentId !== params.instrumentId) {
          continue;
        }
        const prev = byTs.get(parsed.data.tsEvent);
        if (!prev || parsed.data.tsAvailable >= prev.tsAvailable) {
          byTs.set(parsed.data.tsEvent, parsed.data);
        }
      } catch {
        // Ignore corrupted row.
      }
    }

    const ordered = [...byTs.values()].sort((a, b) => a.tsEvent - b.tsEvent);
    if (params.limit !== undefined && ordered.length > params.limit) {
      return ordered.slice(ordered.length - params.limit);
    }
    return ordered;
  }

  queryBufferedDerivatives(params: {
    readonly instrumentId: string;
    readonly kinds: readonly DerivativeKind[];
    readonly sinceTs?: number;
    readonly untilTs?: number;
    readonly limit?: number;
  }): DerivativeRecord[] {
    this.assertOpen();
    if (params.kinds.length === 0) {
      return [];
    }
    const channels = params.kinds.map((kind) => formatDerivativeChannel(params.instrumentId, kind));
    const placeholders = channels.map(() => "?").join(", ");
    const clauses = [`channel IN (${placeholders})`, "kind = 'derivative'"];
    const bind: Array<string | number> = [...channels];
    if (params.sinceTs !== undefined) {
      clauses.push("ts_event >= ?");
      bind.push(params.sinceTs);
    }
    if (params.untilTs !== undefined) {
      clauses.push("ts_event <= ?");
      bind.push(params.untilTs);
    }

    const rows = this.db
      .prepare(
        `
        SELECT payload_json
        FROM hub_events
        WHERE ${clauses.join(" AND ")}
        ORDER BY ts_event ASC, seq ASC
      `,
      )
      .all(...bind) as unknown as Array<{ readonly payload_json: string }>;

    const out: DerivativeRecord[] = [];
    for (const row of rows) {
      try {
        const parsed = DerivativeRecordSchema.safeParse(JSON.parse(row.payload_json));
        if (!parsed.success || parsed.data.instrumentId !== params.instrumentId) {
          continue;
        }
        out.push(parsed.data);
      } catch {
        // Ignore corrupted row.
      }
    }
    if (params.limit !== undefined && out.length > params.limit) {
      return out.slice(out.length - params.limit);
    }
    return out;
  }

  /**
   * Prunes persisted events and ticker snapshots older than `nowTs - retentionMs`,
   * advancing `evictedThroughSeq` atomically whenever rows are removed.
   */
  prune(nowTs: number = this.now()): number {
    if (this.closed) {
      return 0;
    }
    const cutoffTs = nowTs - this.retentionMs;

    const maxExpiredRow = this.db
      .prepare("SELECT MAX(seq) AS max_seq, COUNT(*) AS cnt FROM hub_events WHERE ts_available < ?")
      .get(cutoffTs) as { readonly max_seq: number | null; readonly cnt: number } | undefined;

    const expiredCount = maxExpiredRow?.cnt ?? 0;
    const maxExpiredSeq = maxExpiredRow?.max_seq ?? 0;

    if (expiredCount === 0) {
      this.db.prepare("DELETE FROM hub_latest_tickers WHERE ts_available < ?").run(cutoffTs);
      this.pruneTickersMemory(cutoffTs);
      return 0;
    }

    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM hub_events WHERE seq <= ?").run(maxExpiredSeq);
      this.db.prepare("DELETE FROM hub_latest_tickers WHERE ts_available < ?").run(cutoffTs);
      const nextEvicted = Math.max(this.evictedThroughSeqValue, maxExpiredSeq);
      this.setMetaStmt.run("evicted_through_seq", String(nextEvicted));
      this.db.exec("COMMIT");
      this.evictedThroughSeqValue = nextEvicted;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    if (this.ring.length > 0) {
      const dropCount = this.lowerBoundRing(maxExpiredSeq + 1);
      if (dropCount > 0) {
        this.ring.splice(0, dropCount);
      }
    }
    this.pruneTickersMemory(cutoffTs);
    return expiredCount;
  }

  private pruneTickersMemory(cutoffTs: number): void {
    for (const [venue, bucket] of this.latestTickersByVenue.entries()) {
      for (const [instrumentId, snap] of bucket.entries()) {
        if (snap.tsAvailable < cutoffTs) {
          bucket.delete(instrumentId);
        }
      }
      if (bucket.size === 0) {
        this.latestTickersByVenue.delete(venue);
        this.latestTickersUpdatedTs.delete(venue);
      }
    }
  }

  getStats(): HubBufferStats {
    this.assertOpen();
    const row = this.db
      .prepare("SELECT MIN(seq) AS min_seq, COUNT(*) AS cnt FROM hub_events")
      .get() as { readonly min_seq: number | null; readonly cnt: number } | undefined;
    const count = row?.cnt ?? 0;
    const minSeq = row?.min_seq ?? this.headSeqValue;
    return {
      hubBootId: this.hubBootIdValue,
      minSeq,
      headSeq: this.headSeqValue,
      evictedThroughSeq: this.evictedThroughSeqValue,
      bufferedEvents: count,
      memoryEvents: this.ring.length,
      retentionMs: this.retentionMs,
    };
  }

  close(): void {
    if (this.closed) {
      return;
    }
    try {
      this.flushDirtyTickers();
    } catch {
      // Best-effort flush during shutdown.
    }
    this.closed = true;
    this.db.close();
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("RingBufferStore is closed");
    }
  }
}
