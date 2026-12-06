/**
 * Contract tests for GatewayStore (`gateway.sqlite` WAL, immutable audit_records, proposal_drafts).
 * Provenance: Ticket 04, docs/architecture.md §4.3 & §5.1, GLOSSARY.md (Audit Record, Proposal Draft).
 * Scale: small | Kind: spec
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { assertDecimalStr, type AuditRecord, type ProposalDraft } from "@talaria/types";
import { DraftReviewConflictError, GatewayStore } from "../src/gateway-store.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "talaria-gateway-store-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("GatewayStore", () => {
  it("initializes WAL mode with only identity_policies, audit_records, and proposal_drafts tables", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "gateway.sqlite");
    const store = new GatewayStore({ dbPath });

    expect(store.journalMode.toLowerCase()).toBe("wal");
    store.close();

    const rawDb = new DatabaseSync(dbPath);
    const tables = rawDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name: string }>;
    rawDb.close();

    expect(tables.map((t) => t.name)).toEqual([
      "audit_records",
      "identity_policies",
      "proposal_drafts",
    ]);
  });

  it("enforces physical append-only immutability on audit_records via SQLite triggers", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "gateway.sqlite");
    const store = new GatewayStore({ dbPath });

    const record: AuditRecord = {
      requestId: "req-1",
      tsUtc: 1_700_000_000_000,
      principal: "EXTERNAL_AGENT",
      actorId: "mcp-agent-1",
      action: "overlay.write",
      resource: "overlay:ov-1",
      snapshotId: null,
      decision: "DENY",
      reason: "External agent cannot write official overlays",
    };

    store.appendAuditRecord(record);
    expect(store.listAuditRecords()).toEqual([record]);
    store.close();

    const rawDb = new DatabaseSync(dbPath);
    expect(() =>
      rawDb.prepare("UPDATE audit_records SET decision = 'ALLOW' WHERE request_id = ?").run("req-1"),
    ).toThrow(/append-only|forbidden|abort/i);
    expect(() =>
      rawDb.prepare("DELETE FROM audit_records WHERE request_id = ?").run("req-1"),
    ).toThrow(/append-only|forbidden|abort/i);
    rawDb.close();
  });

  it("persists proposal drafts, counts PENDING_REVIEW per instrument, and updates review status", () => {
    const store = new GatewayStore({ dbPath: ":memory:" });

    const draft: ProposalDraft = {
      draftId: "draft-1",
      source: "AGENT",
      principal: "EXTERNAL_AGENT",
      instrumentId: "BTC-USDT-PERP",
      snapshotId: "snap-1",
      kind: "chart_overlay",
      title: "Support Key Level",
      rationale: "Prior swing low reaction",
      evidenceRefs: ["snap-1#bar-10"],
      payload: {
        kind: "key_level",
        price: assertDecimalStr("50000.0"),
        startTs: 1_700_000_000_000,
      },
      status: "PENDING_REVIEW",
      createdTs: 1_700_000_001_000,
    };

    store.insertDraft(draft);
    expect(store.getDraft("draft-1")).toEqual(draft);
    expect(store.countPendingDrafts("BTC-USDT-PERP")).toBe(1);
    expect(store.listDrafts({ instrumentId: "BTC-USDT-PERP", status: "PENDING_REVIEW" })).toEqual([
      draft,
    ]);

    const reviewed = store.updateDraftReview("draft-1", {
      status: "APPROVED",
      reviewedTs: 1_700_000_002_000,
      reviewedBy: "human-1",
      reviewNote: "Confirmed level",
    });

    expect(reviewed.status).toBe("APPROVED");
    expect(reviewed.reviewedBy).toBe("human-1");
    expect(store.countPendingDrafts("BTC-USDT-PERP")).toBe(0);

    expect(() =>
      store.updateDraftReview("draft-1", {
        status: "REJECTED",
        reviewedTs: 1_700_000_003_000,
        reviewedBy: "human-2",
        reviewNote: "Late rejection",
      }),
    ).toThrow(DraftReviewConflictError);
    expect(store.getDraft("draft-1")?.status).toBe("APPROVED");
    store.close();
  });
});
