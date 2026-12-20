import type { DatabaseSync } from "node:sqlite";
import {
  migrateLegacyOutputSource,
  ObservationWatchlistSchema,
  type ObservationWatchlist,
  type OutputSource,
} from "@talaria/types";
import { CrossSourceMutationError } from "./core-state-store.js";

export interface WatchlistListFilter {
  readonly outputSources?: readonly OutputSource[];
  readonly includeInactive?: boolean;
}

export class WatchlistNotFoundError extends Error {
  readonly watchlistId: string;

  constructor(watchlistId: string) {
    super(`Watchlist not found: ${watchlistId}`);
    this.name = "WatchlistNotFoundError";
    this.watchlistId = watchlistId;
  }
}

interface WatchlistRow {
  readonly watchlist_id: string;
  readonly name: string;
  readonly source: string;
  readonly instrument_ids_json: string;
  readonly description: string | null;
  readonly snapshot_id: string | null;
  readonly actor_id: string | null;
  readonly created_ts: number;
  readonly updated_ts: number;
  readonly active: number;
}

function dedupePreserveOrder(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function rowToWatchlist(row: WatchlistRow): ObservationWatchlist {
  return ObservationWatchlistSchema.parse({
    watchlistId: row.watchlist_id,
    name: row.name,
    source: migrateLegacyOutputSource(row.source),
    instrumentIds: dedupePreserveOrder(JSON.parse(row.instrument_ids_json) as string[]),
    ...(row.description !== null ? { description: row.description } : {}),
    ...(row.snapshot_id !== null ? { snapshotId: row.snapshot_id } : {}),
    ...(row.actor_id !== null ? { actorId: row.actor_id } : {}),
    createdTs: row.created_ts,
    updatedTs: row.updated_ts,
    active: row.active === 1,
  });
}

export class WatchlistStore {
  private readonly db: DatabaseSync;
  private readonly runInTransaction: <T>(fn: () => T) => T;

  constructor(db: DatabaseSync, runInTransaction: <T>(fn: () => T) => T) {
    this.db = db;
    this.runInTransaction = runInTransaction;
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS observation_watchlists (
        watchlist_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        source TEXT NOT NULL,
        instrument_ids_json TEXT NOT NULL,
        description TEXT,
        snapshot_id TEXT,
        actor_id TEXT,
        created_ts INTEGER NOT NULL,
        updated_ts INTEGER NOT NULL,
        active INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_observation_watchlists_lookup
        ON observation_watchlists (active, source, updated_ts DESC);

      UPDATE observation_watchlists SET source = 'SCRIPT' WHERE source = 'DETERMINISTIC';
      UPDATE observation_watchlists SET source = 'AI' WHERE source IN ('AGENT', 'CO_PILOT');
    `);
  }

  getWatchlist(watchlistId: string): ObservationWatchlist | null {
    const row = this.db
      .prepare("SELECT * FROM observation_watchlists WHERE watchlist_id = ?")
      .get(watchlistId) as WatchlistRow | undefined;
    return row ? rowToWatchlist(row) : null;
  }

  listWatchlists(filter: WatchlistListFilter = {}): readonly ObservationWatchlist[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (!filter.includeInactive) {
      conditions.push("active = 1");
    }
    if (filter.outputSources && filter.outputSources.length > 0) {
      const placeholders = filter.outputSources.map(() => "?").join(", ");
      conditions.push(`source IN (${placeholders})`);
      params.push(...filter.outputSources);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const sql = `SELECT * FROM observation_watchlists ${where} ORDER BY updated_ts DESC, watchlist_id ASC`;
    const rows = this.db.prepare(sql).all(...params) as unknown as WatchlistRow[];
    return rows.map(rowToWatchlist);
  }

  private writeWatchlistRow(watchlist: ObservationWatchlist): void {
    this.db
      .prepare(
        `INSERT INTO observation_watchlists (
           watchlist_id, name, source, instrument_ids_json, description,
           snapshot_id, actor_id, created_ts, updated_ts, active
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(watchlist_id) DO UPDATE SET
           name = excluded.name,
           source = excluded.source,
           instrument_ids_json = excluded.instrument_ids_json,
           description = excluded.description,
           snapshot_id = excluded.snapshot_id,
           actor_id = excluded.actor_id,
           updated_ts = excluded.updated_ts,
           active = excluded.active`,
      )
      .run(
        watchlist.watchlistId,
        watchlist.name,
        watchlist.source,
        JSON.stringify(watchlist.instrumentIds),
        watchlist.description ?? null,
        watchlist.snapshotId ?? null,
        watchlist.actorId ?? null,
        watchlist.createdTs,
        watchlist.updatedTs,
        watchlist.active ? 1 : 0,
      );
  }

  upsertWatchlist(watchlist: ObservationWatchlist): ObservationWatchlist {
    const parsed = ObservationWatchlistSchema.parse({
      ...watchlist,
      instrumentIds: dedupePreserveOrder(watchlist.instrumentIds),
    });
    return this.runInTransaction(() => {
      const existing = this.getWatchlist(parsed.watchlistId);
      if (existing && existing.source !== parsed.source) {
        throw new CrossSourceMutationError(parsed.watchlistId, existing.source, parsed.source);
      }
      const toWrite = existing
        ? ObservationWatchlistSchema.parse({
            ...parsed,
            createdTs: existing.createdTs,
            updatedTs: Math.max(parsed.updatedTs, existing.updatedTs + 1),
          })
        : parsed;
      this.writeWatchlistRow(toWrite);
      return toWrite;
    });
  }

  deactivateWatchlist(
    watchlistId: string,
    updatedTs: number,
    allowedSources?: readonly OutputSource[],
  ): ObservationWatchlist {
    return this.runInTransaction(() => {
      const existing = this.getWatchlist(watchlistId);
      if (!existing) {
        throw new WatchlistNotFoundError(watchlistId);
      }
      if (allowedSources && !allowedSources.includes(existing.source)) {
        throw new CrossSourceMutationError(
          watchlistId,
          existing.source,
          allowedSources[0] ?? "AI",
        );
      }
      if (!existing.active) {
        return existing;
      }
      const deactivated = ObservationWatchlistSchema.parse({
        ...existing,
        updatedTs: Math.max(updatedTs, existing.updatedTs + 1),
        active: false,
      });
      this.writeWatchlistRow(deactivated);
      return deactivated;
    });
  }
}
