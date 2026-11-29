import { useWorkbench } from "../context/WorkbenchContext.js";

export function ProposalDraftInboxPanel() {
  const { drafts, reviewDraft, inspectSnapshot } = useWorkbench();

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
    </div>
  );
}
