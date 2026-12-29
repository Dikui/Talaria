import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AnalysisConclusionSchema,
  AuditRecordSchema,
  migrateLegacyOutputSource,
  PRINCIPALS,
  ProposalDraftSchema,
  type AnalysisConclusion,
  type AnalysisConclusionListFilter,
  type AnalysisConclusionPage,
  type AuditDecision,
  type AuditPrincipal,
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
  readonly principal?: AuditPrincipal;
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
  readonly editedTradePlan?: ProposalDraft["editedTradePlan"];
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
  readonly edited_plan_json: string | null;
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

interface AnalysisConclusionRow {
  readonly seq: number;
  readonly conclusion_id: string;
  readonly analysis_id: string;
  readonly idempotency_key: string | null;
  readonly source: string;
  readonly principal: string;
  readonly actor_id: string;
  readonly reported_actor: string | null;
  readonly mcp_session_id: string | null;
  readonly model: string | null;
  readonly scope_kind: string;
  readonly verdict: string;
  readonly analysis_mode: string;
  readonly cutoff_ts: number | null;
  readonly primary_instrument_id: string | null;
  readonly instrument_ids_json: string;
  readonly timeframes_json: string;
  readonly title: string;
  readonly summary: string;
  readonly key_findings_json: string;
  readonly rationale: string | null;
  readonly evidence_refs_json: string;
  readonly snapshot_ids_json: string;
  readonly wakeup_id: string | null;
  readonly briefing_id: string | null;
  readonly draft_id: string | null;
  readonly round_id: string | null;
  readonly replay_session_id: string | null;
  readonly trigger_id: string | null;
  readonly decision_trace_json?: string | null;
  readonly created_ts: number;
}

function escapeSqlLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function rowToAnalysisConclusion(row: AnalysisConclusionRow): AnalysisConclusion {
  return AnalysisConclusionSchema.parse({
    conclusionId: row.conclusion_id,
    seq: row.seq,
    analysisId: row.analysis_id,
    ...(row.idempotency_key !== null ? { idempotencyKey: row.idempotency_key } : {}),
    source: migrateLegacyOutputSource(row.source),
    principal: row.principal,
    actorId: row.actor_id,
    ...(row.reported_actor !== null ? { reportedActor: row.reported_actor } : {}),
    ...(row.mcp_session_id !== null ? { mcpSessionId: row.mcp_session_id } : {}),
    ...(row.model !== null ? { model: row.model } : {}),
    scopeKind: row.scope_kind,
    verdict: row.verdict,
    analysisMode: row.analysis_mode,
    ...(row.cutoff_ts !== null ? { cutoffTs: row.cutoff_ts } : {}),
    instrumentIds: JSON.parse(row.instrument_ids_json),
    timeframes: JSON.parse(row.timeframes_json),
    title: row.title,
    summary: row.summary,
    keyFindings: JSON.parse(row.key_findings_json),
    ...(row.rationale !== null ? { rationale: row.rationale } : {}),
    evidenceRefs: JSON.parse(row.evidence_refs_json),
    snapshotIds: JSON.parse(row.snapshot_ids_json),
    ...(row.wakeup_id !== null ? { wakeupId: row.wakeup_id } : {}),
    ...(row.briefing_id !== null ? { briefingId: row.briefing_id } : {}),
    ...(row.draft_id !== null ? { draftId: row.draft_id } : {}),
    ...(row.round_id !== null ? { roundId: row.round_id } : {}),
    ...(row.replay_session_id !== null ? { replaySessionId: row.replay_session_id } : {}),
    ...(row.trigger_id !== null ? { triggerId: row.trigger_id } : {}),
    ...(row.decision_trace_json !== null && row.decision_trace_json !== undefined
      ? { decisionTrace: JSON.parse(row.decision_trace_json) }
      : {}),
    createdTs: row.created_ts,
  });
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
    ...(row.edited_plan_json ? {
      adoptedWithHumanEdits: true, editedTradePlan: JSON.parse(row.edited_plan_json),
    } : {}),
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
 * Stores ONLY identity policies, append-only audit records, append-only analysis conclusions,
 * proposal drafts, and wakeup/notification hubs (shared handle).
 * Official active overlays and alert rules live exclusively in DeterministicCore's `core_state.sqlite`.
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

      CREATE TABLE IF NOT EXISTS analysis_conclusions (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        conclusion_id TEXT NOT NULL UNIQUE,
        analysis_id TEXT NOT NULL,
        idempotency_key TEXT,
        source TEXT NOT NULL,
        principal TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        reported_actor TEXT,
        mcp_session_id TEXT,
        model TEXT,
        scope_kind TEXT NOT NULL,
        verdict TEXT NOT NULL,
        analysis_mode TEXT NOT NULL,
        cutoff_ts INTEGER,
        primary_instrument_id TEXT,
        instrument_ids_json TEXT NOT NULL,
        timeframes_json TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        key_findings_json TEXT NOT NULL,
        rationale TEXT,
        evidence_refs_json TEXT NOT NULL,
        snapshot_ids_json TEXT NOT NULL,
        wakeup_id TEXT,
        briefing_id TEXT,
        draft_id TEXT,
        round_id TEXT,
        replay_session_id TEXT,
        trigger_id TEXT,
        decision_trace_json TEXT,
        created_ts INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_analysis_conclusions_seq
        ON analysis_conclusions (seq DESC);

      CREATE INDEX IF NOT EXISTS idx_analysis_conclusions_created
        ON analysis_conclusions (created_ts DESC, seq DESC);

      CREATE INDEX IF NOT EXISTS idx_analysis_conclusions_instrument
        ON analysis_conclusions (primary_instrument_id, seq DESC);

      CREATE INDEX IF NOT EXISTS idx_analysis_conclusions_wakeup
        ON analysis_conclusions (wakeup_id, seq DESC);

      CREATE UNIQUE INDEX IF NOT EXISTS idx_analysis_conclusions_idempotency
        ON analysis_conclusions (actor_id, idempotency_key)
        WHERE idempotency_key IS NOT NULL;

      CREATE TRIGGER IF NOT EXISTS trg_analysis_conclusions_no_update
      BEFORE UPDATE ON analysis_conclusions
      BEGIN
        SELECT RAISE(ABORT, 'analysis_conclusions is append-only; UPDATE is forbidden');
      END;

      CREATE TRIGGER IF NOT EXISTS trg_analysis_conclusions_no_delete
      BEFORE DELETE ON analysis_conclusions
      BEGIN
        SELECT RAISE(ABORT, 'analysis_conclusions is append-only; DELETE is forbidden');
      END;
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
      ["edited_plan_json", "TEXT"],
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

    const conclusionCols = this.db
      .prepare("PRAGMA table_info(analysis_conclusions)")
      .all() as Array<{ readonly name: string }>;
    const existingConclusionCols = new Set(conclusionCols.map((c) => c.name));
    if (!existingConclusionCols.has("decision_trace_json")) {
      this.db.exec("ALTER TABLE analysis_conclusions ADD COLUMN decision_trace_json TEXT;");
    }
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
             edited_plan_json = ?,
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
        update.editedTradePlan ? JSON.stringify(update.editedTradePlan) : null,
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

  appendAnalysisConclusion(record: AnalysisConclusion): {
    readonly created: boolean;
    readonly conclusion: AnalysisConclusion;
  } {
    const parsed = AnalysisConclusionSchema.parse(record);
    if (parsed.idempotencyKey) {
      const existing = this.db
        .prepare(
          "SELECT * FROM analysis_conclusions WHERE actor_id = ? AND idempotency_key = ?",
        )
        .get(parsed.actorId, parsed.idempotencyKey) as AnalysisConclusionRow | undefined;
      if (existing) {
        return {
          created: false,
          conclusion: rowToAnalysisConclusion(existing),
        };
      }
    }

    const primaryInstrumentId = parsed.instrumentIds[0] ?? null;
    try {
      this.db
        .prepare(
          `INSERT INTO analysis_conclusions (
             conclusion_id, analysis_id, idempotency_key, source, principal, actor_id,
             reported_actor, mcp_session_id, model, scope_kind, verdict, analysis_mode,
             cutoff_ts, primary_instrument_id, instrument_ids_json, timeframes_json,
             title, summary, key_findings_json, rationale, evidence_refs_json, snapshot_ids_json,
             wakeup_id, briefing_id, draft_id, round_id, replay_session_id, trigger_id,
             decision_trace_json, created_ts
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          parsed.conclusionId,
          parsed.analysisId,
          parsed.idempotencyKey ?? null,
          parsed.source,
          parsed.principal,
          parsed.actorId,
          parsed.reportedActor ?? null,
          parsed.mcpSessionId ?? null,
          parsed.model ?? null,
          parsed.scopeKind,
          parsed.verdict,
          parsed.analysisMode,
          parsed.cutoffTs ?? null,
          primaryInstrumentId,
          JSON.stringify(parsed.instrumentIds),
          JSON.stringify(parsed.timeframes),
          parsed.title,
          parsed.summary,
          JSON.stringify(parsed.keyFindings),
          parsed.rationale ?? null,
          JSON.stringify(parsed.evidenceRefs),
          JSON.stringify(parsed.snapshotIds),
          parsed.wakeupId ?? null,
          parsed.briefingId ?? null,
          parsed.draftId ?? null,
          parsed.roundId ?? null,
          parsed.replaySessionId ?? null,
          parsed.triggerId ?? null,
          parsed.decisionTrace !== undefined ? JSON.stringify(parsed.decisionTrace) : null,
          parsed.createdTs,
        );
    } catch (error) {
      if (parsed.idempotencyKey) {
        const existing = this.db
          .prepare(
            "SELECT * FROM analysis_conclusions WHERE actor_id = ? AND idempotency_key = ?",
          )
          .get(parsed.actorId, parsed.idempotencyKey) as AnalysisConclusionRow | undefined;
        if (existing) {
          return {
            created: false,
            conclusion: rowToAnalysisConclusion(existing),
          };
        }
      }
      throw error;
    }

    const stored = this.getAnalysisConclusion(parsed.conclusionId);
    if (!stored) {
      throw new Error(`Failed to load stored AnalysisConclusion ${parsed.conclusionId}`);
    }
    return {
      created: true,
      conclusion: stored,
    };
  }

  getAnalysisConclusion(conclusionId: string): AnalysisConclusion | null {
    const row = this.db
      .prepare("SELECT * FROM analysis_conclusions WHERE conclusion_id = ?")
      .get(conclusionId) as AnalysisConclusionRow | undefined;
    return row ? rowToAnalysisConclusion(row) : null;
  }

  listAnalysisConclusions(filter: AnalysisConclusionListFilter = {}): AnalysisConclusionPage {
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (filter.instrumentId !== undefined) {
      conditions.push(
        "(primary_instrument_id = ? OR EXISTS (SELECT 1 FROM json_each(instrument_ids_json) WHERE value = ?))",
      );
      params.push(filter.instrumentId, filter.instrumentId);
    }
    if (filter.source !== undefined) {
      conditions.push("source = ?");
      params.push(filter.source);
    }
    if (filter.principal !== undefined) {
      conditions.push("principal = ?");
      params.push(filter.principal);
    }
    if (filter.scopeKind !== undefined) {
      conditions.push("scope_kind = ?");
      params.push(filter.scopeKind);
    }
    if (filter.verdict !== undefined) {
      conditions.push("verdict = ?");
      params.push(filter.verdict);
    }
    if (filter.analysisMode !== undefined) {
      conditions.push("analysis_mode = ?");
      params.push(filter.analysisMode);
    }
    if (filter.wakeupId !== undefined) {
      conditions.push("wakeup_id = ?");
      params.push(filter.wakeupId);
    }
    if (filter.snapshotId !== undefined) {
      conditions.push("EXISTS (SELECT 1 FROM json_each(snapshot_ids_json) WHERE value = ?)");
      params.push(filter.snapshotId);
    }
    if (filter.draftId !== undefined) {
      conditions.push("draft_id = ?");
      params.push(filter.draftId);
    }
    if (filter.roundId !== undefined) {
      conditions.push("round_id = ?");
      params.push(filter.roundId);
    }
    if (filter.replaySessionId !== undefined) {
      conditions.push("replay_session_id = ?");
      params.push(filter.replaySessionId);
    }
    if (filter.fromTs !== undefined) {
      conditions.push("created_ts >= ?");
      params.push(filter.fromTs);
    }
    if (filter.toTs !== undefined) {
      conditions.push("created_ts <= ?");
      params.push(filter.toTs);
    }
    if (filter.maxCutoffTs !== undefined) {
      conditions.push("created_ts <= ? AND (cutoff_ts IS NULL OR cutoff_ts <= ?)");
      params.push(filter.maxCutoffTs, filter.maxCutoffTs);
    }
    if (filter.search !== undefined && filter.search.trim().length > 0) {
      const pattern = `%${escapeSqlLikePattern(filter.search.trim().toLowerCase())}%`;
      conditions.push(
        "(LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(summary) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(rationale, '')) LIKE ? ESCAPE '\\' OR LOWER(instrument_ids_json) LIKE ? ESCAPE '\\')",
      );
      params.push(pattern, pattern, pattern, pattern);
    }

    const rawLimit = filter.limit ?? 50;
    if (!Number.isInteger(rawLimit) || rawLimit < 1) {
      throw new RangeError(`Conclusion query limit must be a positive integer, got: ${rawLimit}`);
    }
    const limit = Math.min(200, rawLimit);

    if (filter.beforeSeq !== undefined && (!Number.isInteger(filter.beforeSeq) || filter.beforeSeq < 1)) {
      throw new RangeError(`beforeSeq must be a positive integer, got: ${filter.beforeSeq}`);
    }

    const countWhere = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM analysis_conclusions ${countWhere}`)
      .get(...params) as { cnt: number };

    const pageConditions = [...conditions];
    const pageParams = [...params];
    if (filter.beforeSeq !== undefined) {
      pageConditions.push("seq < ?");
      pageParams.push(filter.beforeSeq);
    }
    const pageWhere = pageConditions.length > 0 ? `WHERE ${pageConditions.join(" AND ")}` : "";
    pageParams.push(limit + 1);
    const rows = this.db
      .prepare(
        `SELECT * FROM analysis_conclusions ${pageWhere} ORDER BY seq DESC LIMIT ?`,
      )
      .all(...pageParams) as unknown as AnalysisConclusionRow[];

    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const items = sliced.map(rowToAnalysisConclusion);
    const nextCursor = hasMore ? (items[items.length - 1]?.seq ?? null) : null;

    return {
      items,
      nextCursor,
      totalCount: countRow.cnt,
    };
  }
}
