import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AuditRecordSchema,
  migrateLegacyOutputSource,
  PRINCIPALS,
  ProposalDraftSchema,
  type AuditDecision,
  type AuditRecord,
  type Principal,
  type ProposalDraft,
  type ProposalDraftStatus,
} from "@talaria/types";
import { PRINCIPAL_ALLOWED_ACTIONS } from "./authz.js";

export interface GatewayStoreOptions {
  readonly dbPath?: string;
  readonly now?: () => number;
}

export interface AuditListFilter {
  readonly principal?: Principal;
  readonly decision?: AuditDecision;
  readonly limit?: number;
}

export interface DraftListFilter {
  readonly instrumentId?: string;
  readonly status?: ProposalDraftStatus;
  readonly limit?: number;
}

export interface DraftReviewUpdate {
  readonly status: "APPROVED" | "REJECTED" | "EXPIRED";
  readonly reviewedTs: number;
  readonly reviewedBy: string;
  readonly reviewNote?: string;
  readonly expectedVersion?: number;
  readonly expectedContentHash?: string;
  readonly executionPlanId?: string;
  readonly executionRoundId?: string;
  readonly deliberationMs?: number;
}

export class DraftReviewConflictError extends Error {
  readonly draftId: string;
  readonly currentStatus: ProposalDraftStatus;

  constructor(draftId: string, currentStatus: ProposalDraftStatus) {
    super(`ProposalDraft ${draftId} is already ${currentStatus}`);
    this.name = "DraftReviewConflictError";
    this.draftId = draftId;
    this.currentStatus = currentStatus;
  }
}

interface AuditRow {
  readonly request_id: string;
  readonly ts_utc: number;
  readonly principal: string;
  readonly actor_id: string;
  readonly action: string;
  readonly resource: string;
  readonly snapshot_id: string | null;
  readonly decision: string;
  readonly reason: string;
}

interface DraftRow {
  readonly draft_id: string;
  readonly source: string;
  readonly principal: string;
  readonly instrument_id: string;
  readonly snapshot_id: string;
  readonly kind: string;
  readonly title: string;
  readonly rationale: string;
  readonly evidence_refs_json: string;
  readonly payload_json: string;
  readonly status: string;
  readonly version: number | null;
  readonly content_hash: string | null;
  readonly execution_plan_id: string | null;
  readonly execution_round_id: string | null;
  readonly deliberation_ms: number | null;
  readonly created_ts: number;
  readonly reviewed_ts: number | null;
  readonly reviewed_by: string | null;
  readonly review_note: string | null;
}

function rowToAuditRecord(row: AuditRow): AuditRecord {
  return AuditRecordSchema.parse({
    requestId: row.request_id,
    tsUtc: row.ts_utc,
    principal: row.principal,
    actorId: row.actor_id,
    action: row.action,
    resource: row.resource,
    snapshotId: row.snapshot_id,
    decision: row.decision,
    reason: row.reason,
  });
}

function rowToProposalDraft(row: DraftRow): ProposalDraft {
  return ProposalDraftSchema.parse({
    draftId: row.draft_id,
    source: migrateLegacyOutputSource(row.source),
    principal: row.principal,
    instrumentId: row.instrument_id,
    snapshotId: row.snapshot_id,
    kind: row.kind,
    title: row.title,
    rationale: row.rationale,
    evidenceRefs: JSON.parse(row.evidence_refs_json),
    payload: JSON.parse(row.payload_json),
    status: row.status,
    ...(row.version !== null && row.version !== undefined ? { version: row.version } : {}),
    ...(row.content_hash !== null && row.content_hash !== undefined
      ? { contentHash: row.content_hash }
      : {}),
    ...(row.execution_plan_id !== null && row.execution_plan_id !== undefined
      ? { executionPlanId: row.execution_plan_id }
      : {}),
    ...(row.execution_round_id !== null && row.execution_round_id !== undefined
      ? { executionRoundId: row.execution_round_id }
      : {}),
    ...(row.deliberation_ms !== null && row.deliberation_ms !== undefined
      ? { deliberationMs: row.deliberation_ms }
      : {}),
    createdTs: row.created_ts,
    ...(row.reviewed_ts !== null ? { reviewedTs: row.reviewed_ts } : {}),
    ...(row.reviewed_by !== null ? { reviewedBy: row.reviewed_by } : {}),
    ...(row.review_note !== null ? { reviewNote: row.review_note } : {}),
  });
}

/**
 * Persistence store for `gateway.sqlite` (WAL mode).
 * Stores ONLY identity policies, append-only audit records, and proposal drafts.
 * Official overlays and alert rules live exclusively in DeterministicCore's `core_state.sqlite`.
 */
export class GatewayStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  readonly journalMode: string;

  constructor(options: GatewayStoreOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    const dbPath = options.dbPath ?? ":memory:";
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    const modeRow = this.db.prepare("PRAGMA journal_mode = WAL").get() as
      | { journal_mode?: string }
      | undefined;
    this.journalMode = modeRow?.journal_mode ?? "memory";
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.initSchema();
    this.seedIdentityPolicies();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS identity_policies (
        principal TEXT PRIMARY KEY,
        allowed_actions_json TEXT NOT NULL,
        updated_ts INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_records (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        request_id TEXT NOT NULL UNIQUE,
        ts_utc INTEGER NOT NULL,
        principal TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        action TEXT NOT NULL,
        resource TEXT NOT NULL,
        snapshot_id TEXT,
        decision TEXT NOT NULL CHECK (decision IN ('ALLOW', 'DENY')),
        reason TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_audit_records_ts
        ON audit_records (ts_utc DESC, seq DESC);

      CREATE INDEX IF NOT EXISTS idx_audit_records_principal_decision
        ON audit_records (principal, decision, seq DESC);

      CREATE TRIGGER IF NOT EXISTS trg_audit_records_no_update
      BEFORE UPDATE ON audit_records
      BEGIN
        SELECT RAISE(ABORT, 'audit_records is append-only; UPDATE is forbidden');
      END;

      CREATE TRIGGER IF NOT EXISTS trg_audit_records_no_delete
      BEFORE DELETE ON audit_records
      BEGIN
        SELECT RAISE(ABORT, 'audit_records is append-only; DELETE is forbidden');
      END;

      CREATE TABLE IF NOT EXISTS proposal_drafts (
        draft_id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        principal TEXT NOT NULL,
        instrument_id TEXT NOT NULL,
        snapshot_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        rationale TEXT NOT NULL,
        evidence_refs_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('PENDING_REVIEW', 'APPROVED', 'REJECTED', 'EXPIRED')),
        version INTEGER,
        content_hash TEXT,
        execution_plan_id TEXT,
        execution_round_id TEXT,
        deliberation_ms INTEGER,
        created_ts INTEGER NOT NULL,
        reviewed_ts INTEGER,
        reviewed_by TEXT,
        review_note TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_proposal_drafts_lookup
        ON proposal_drafts (instrument_id, status, created_ts DESC);
    `);

    const cols = this.db.prepare("PRAGMA table_info(proposal_drafts)").all() as Array<{
      readonly name: string;
    }>;
    const existingCols = new Set(cols.map((c) => c.name));
    const additions: Array<readonly [string, string]> = [
      ["version", "INTEGER"],
      ["content_hash", "TEXT"],
      ["execution_plan_id", "TEXT"],
      ["execution_round_id", "TEXT"],
      ["deliberation_ms", "INTEGER"],
    ];
    for (const [col, ddl] of additions) {
      if (!existingCols.has(col)) {
        this.db.exec(`ALTER TABLE proposal_drafts ADD COLUMN ${col} ${ddl};`);
      }
    }

    this.db.exec(`
      UPDATE proposal_drafts SET source = 'SCRIPT' WHERE source = 'DETERMINISTIC';
      UPDATE proposal_drafts SET source = 'AI' WHERE source IN ('AGENT', 'CO_PILOT');
    `);
  }

  private seedIdentityPolicies(): void {
    const stmt = this.db.prepare(
      `INSERT INTO identity_policies (principal, allowed_actions_json, updated_ts)
       VALUES (?, ?, ?)
       ON CONFLICT(principal) DO UPDATE SET
         allowed_actions_json = excluded.allowed_actions_json,
         updated_ts = excluded.updated_ts`,
    );
    const ts = this.now();
    for (const principal of PRINCIPALS) {
      const actions = Array.from(PRINCIPAL_ALLOWED_ACTIONS[principal]).sort();
      stmt.run(principal, JSON.stringify(actions), ts);
    }
  }

  close(): void {
    this.db.close();
  }

  getDatabase(): DatabaseSync {
    return this.db;
  }

  appendAuditRecord(record: AuditRecord): AuditRecord {
    const parsed = AuditRecordSchema.parse(record);
    this.db
      .prepare(
        `INSERT INTO audit_records (
           request_id, ts_utc, principal, actor_id, action, resource,
           snapshot_id, decision, reason
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        parsed.requestId,
        parsed.tsUtc,
        parsed.principal,
        parsed.actorId,
        parsed.action,
        parsed.resource,
        parsed.snapshotId,
        parsed.decision,
        parsed.reason,
      );
    return parsed;
  }

  listAuditRecords(filter: AuditListFilter = {}): readonly AuditRecord[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (filter.principal !== undefined) {
      conditions.push("principal = ?");
      params.push(filter.principal);
    }
    if (filter.decision !== undefined) {
      conditions.push("decision = ?");
      params.push(filter.decision);
    }

    const limit = filter.limit ?? 200;
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError(`Audit query limit must be a positive integer, got: ${limit}`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const sql = `SELECT * FROM audit_records ${where} ORDER BY seq DESC LIMIT ?`;
    params.push(limit);

    const rows = this.db.prepare(sql).all(...params) as unknown as AuditRow[];
    return rows.map(rowToAuditRecord);
  }

  insertDraft(draft: ProposalDraft): ProposalDraft {
    const parsed = ProposalDraftSchema.parse(draft);
    this.db
      .prepare(
        `INSERT INTO proposal_drafts (
           draft_id, source, principal, instrument_id, snapshot_id, kind,
           title, rationale, evidence_refs_json, payload_json, status,
           version, content_hash, execution_plan_id, execution_round_id, deliberation_ms,
           created_ts, reviewed_ts, reviewed_by, review_note
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        parsed.draftId,
        parsed.source,
        parsed.principal,
        parsed.instrumentId,
        parsed.snapshotId,
        parsed.kind,
        parsed.title,
        parsed.rationale,
        JSON.stringify(parsed.evidenceRefs),
        JSON.stringify(parsed.payload),
        parsed.status,
        parsed.version ?? null,
        parsed.contentHash ?? null,
        parsed.executionPlanId ?? null,
        parsed.executionRoundId ?? null,
        parsed.deliberationMs ?? null,
        parsed.createdTs,
        parsed.reviewedTs ?? null,
        parsed.reviewedBy ?? null,
        parsed.reviewNote ?? null,
      );
    return parsed;
  }

  getDraft(draftId: string): ProposalDraft | null {
    const row = this.db
      .prepare("SELECT * FROM proposal_drafts WHERE draft_id = ?")
      .get(draftId) as DraftRow | undefined;
    return row ? rowToProposalDraft(row) : null;
  }

  countPendingDrafts(instrumentId: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM proposal_drafts WHERE instrument_id = ? AND status = 'PENDING_REVIEW'",
      )
      .get(instrumentId) as { cnt: number };
    return row.cnt;
  }

  listDrafts(filter: DraftListFilter = {}): readonly ProposalDraft[] {
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (filter.instrumentId !== undefined) {
      conditions.push("instrument_id = ?");
      params.push(filter.instrumentId);
    }
    if (filter.status !== undefined) {
      conditions.push("status = ?");
      params.push(filter.status);
    }

    const limit = filter.limit ?? 200;
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError(`Draft query limit must be a positive integer, got: ${limit}`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const sql = `SELECT * FROM proposal_drafts ${where} ORDER BY created_ts DESC, draft_id DESC LIMIT ?`;
    params.push(limit);

    const rows = this.db.prepare(sql).all(...params) as unknown as DraftRow[];
    return rows.map(rowToProposalDraft);
  }

  updateDraftReview(draftId: string, update: DraftReviewUpdate): ProposalDraft {
    const expectedVersion = update.expectedVersion ?? null;
    const expectedHash = update.expectedContentHash ?? null;
    const result = this.db
      .prepare(
        `UPDATE proposal_drafts
         SET status = ?,
             reviewed_ts = ?,
             reviewed_by = ?,
             review_note = ?,
             version = COALESCE(version, 1) + 1,
             execution_plan_id = COALESCE(?, execution_plan_id),
             execution_round_id = COALESCE(?, execution_round_id),
             deliberation_ms = COALESCE(?, deliberation_ms)
         WHERE draft_id = ?
           AND status = 'PENDING_REVIEW'
           AND (? IS NULL OR COALESCE(version, 1) = ?)
           AND (? IS NULL OR content_hash = ?)`,
      )
      .run(
        update.status,
        update.reviewedTs,
        update.reviewedBy,
        update.reviewNote ?? null,
        update.executionPlanId ?? null,
        update.executionRoundId ?? null,
        update.deliberationMs ?? null,
        draftId,
        expectedVersion,
        expectedVersion,
        expectedHash,
        expectedHash,
      );
    if (Number(result.changes) !== 1) {
      const existing = this.getDraft(draftId);
      if (!existing) {
        throw new Error(`ProposalDraft not found: ${draftId}`);
      }
      throw new DraftReviewConflictError(draftId, existing.status);
    }
    return this.getDraft(draftId)!;
  }

  markDraftExpired(draftId: string, reviewedTs: number, reviewNote: string): ProposalDraft | null {
    const result = this.db
      .prepare(
        `UPDATE proposal_drafts
         SET status = 'EXPIRED',
             reviewed_ts = ?,
             reviewed_by = 'system:expiry',
             review_note = ?,
             version = COALESCE(version, 1) + 1
         WHERE draft_id = ? AND status = 'PENDING_REVIEW'`,
      )
      .run(reviewedTs, reviewNote, draftId);
    if (Number(result.changes) === 1) {
      return this.getDraft(draftId);
    }
    return this.getDraft(draftId);
  }
}
