import type { ProposalDraft } from "@talaria/types";
import { useWorkbench } from "../context/WorkbenchContext.js";

function formatDraftPayloadSummary(draft: ProposalDraft): string {
  const payload = draft.payload as Record<string, unknown>;
  if (draft.kind === "chart_overlay" && typeof payload.kind === "string") {
    if (payload.kind === "key_level" && typeof payload.price === "string") {
      return `Geometry: key_level @ ${payload.price}`;
    }
    if (
      (payload.kind === "zone" || payload.kind === "confluence_band") &&
      typeof payload.lowerPrice === "string" &&
      typeof payload.upperPrice === "string"
    ) {
      return `Geometry: ${payload.kind} [${payload.lowerPrice} – ${payload.upperPrice}]`;
    }
    return `Geometry: ${payload.kind}`;
  }
  if (draft.kind === "market_brief" && typeof payload.summary === "string") {
    const findings = Array.isArray(payload.keyFindings)
      ? ` (${payload.keyFindings.length} findings)`
      : "";
    return `Brief${findings}: ${payload.summary}`;
  }
  return JSON.stringify(payload);
}

export function ProposalDraftInboxPanel() {
  const {
    drafts,
    inspectedSnapshot,
    reviewDraft,
    inspectSnapshot,
    clearInspectedSnapshot,
  } = useWorkbench();

  const pendingDrafts = drafts.filter((d) => d.status === "PENDING_REVIEW");

  return (
    <div className="panel-body" data-testid="panel-draft-inbox">
      <div className="section-header">
        <h3>Proposal Draft Inbox</h3>
        <span className="muted-count">{pendingDrafts.length} pending</span>
      </div>

      {pendingDrafts.length === 0 ? (
        <div className="empty-state" data-testid="empty-drafts">
          No pending proposal drafts. External agent submissions bound to an EvidenceSnapshot will appear here for human review.
        </div>
      ) : (
        <div className="card-stack">
          {pendingDrafts.map((draft) => (
            <article className="item-card draft-card" key={draft.draftId}>
              <div className="item-row">
                <div className="badge-row">
                  <span className={`source-badge source-${draft.source.toLowerCase()}`}>
                    {draft.source}
                  </span>
                  <span className="kind-badge">{draft.kind}</span>
                </div>
                <span className="mono-small">{draft.instrumentId}</span>
              </div>

              <h4 className="item-title wrap-anywhere">{draft.title}</h4>
              <p className="draft-rationale wrap-anywhere">{draft.rationale}</p>
              <div className="mono-small wrap-anywhere">{formatDraftPayloadSummary(draft)}</div>

              <div className="draft-meta">
                <button
                  type="button"
                  className="snapshot-link-btn"
                  onClick={() => void inspectSnapshot(draft.snapshotId)}
                >
                  Snapshot: {draft.snapshotId}
                </button>
                <div className="chip-row">
                  {draft.evidenceRefs.map((ref) => (
                    <span className="evidence-chip wrap-anywhere" key={ref}>
                      {ref}
                    </span>
                  ))}
                </div>
              </div>

              <div className="action-row">
                <button
                  type="button"
                  className="btn-primary btn-xs"
                  onClick={() => void reviewDraft(draft.draftId, "APPROVED")}
                >
                  Confirm & Promote
                </button>
                <button
                  type="button"
                  className="btn-danger-outline btn-xs"
                  onClick={() => void reviewDraft(draft.draftId, "REJECTED")}
                >
                  Discard
                </button>
              </div>
            </article>
          ))}
        </div>
      )}

      {inspectedSnapshot && (
        <div className="snapshot-drawer" data-testid="draft-snapshot-inspector">
          <div className="item-row">
            <strong>EvidenceSnapshot: {inspectedSnapshot.snapshotId}</strong>
            <button
              type="button"
              className="btn-secondary btn-xs"
              onClick={clearInspectedSnapshot}
            >
              Close
            </button>
          </div>
          <div className="snapshot-details mono-small">
            <div>
              {inspectedSnapshot.instrumentId} ({inspectedSnapshot.timeframe}) ·{" "}
              {inspectedSnapshot.reason}
            </div>
            <div>
              Bars: {inspectedSnapshot.barCount} · Derivatives:{" "}
              {inspectedSnapshot.derivativeCount} · Cutoff:{" "}
              {new Date(inspectedSnapshot.cutoffTs).toISOString()}
            </div>
            <div className="wrap-anywhere">SHA-256: {inspectedSnapshot.sha256}</div>
          </div>
        </div>
      )}
    </div>
  );
}
