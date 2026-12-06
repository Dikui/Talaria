import { Bot } from "lucide-react";
import { useWorkbench } from "../context/WorkbenchContext.js";
import { formatLocalizedDraftPayloadSummary } from "../lib/i18n.js";

export interface ProposalDraftInboxPanelProps {
  readonly compactHeader?: boolean;
}

export function ProposalDraftInboxPanel({
  compactHeader = false,
}: ProposalDraftInboxPanelProps = {}) {
  const {
    locale,
    messages: t,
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
        {!compactHeader && <h3>{t.draftInboxTitle}</h3>}
        <span className="muted-count">{t.pendingDraftsCount(pendingDrafts.length)}</span>
      </div>

      {pendingDrafts.length === 0 ? (
        <div className="empty-state empty-state-compact" data-testid="empty-drafts">
          <Bot size={18} className="empty-state-icon" aria-hidden="true" />
          <span>{t.emptyDrafts}</span>
        </div>
      ) : (
        <div className="card-stack">
          {pendingDrafts.map((draft) => (
            <article className="item-card draft-card" key={draft.draftId}>
              <div className="item-row">
                <div className="badge-row">
                  <span className={`source-badge source-${draft.source.toLowerCase()}`}>
                    {t.outputSources[draft.source]}
                  </span>
                  <span className="kind-badge">{t.draftKinds[draft.kind]}</span>
                </div>
                <span className="mono-small">{draft.instrumentId}</span>
              </div>

              <h4 className="item-title wrap-anywhere">{draft.title}</h4>
              <p className="draft-rationale wrap-anywhere">{draft.rationale}</p>
              <div className="mono-small wrap-anywhere">
                {formatLocalizedDraftPayloadSummary(draft, locale)}
              </div>

              <div className="draft-meta">
                <button
                  type="button"
                  className="snapshot-link-btn"
                  onClick={() =>
                    void inspectSnapshot(draft.snapshotId, {
                      triggerLabel: draft.title,
                    })
                  }
                >
                  {t.snapshotBtn(draft.snapshotId)}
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
                  {t.confirmPromoteBtn}
                </button>
                <button
                  type="button"
                  className="btn-danger-outline btn-xs"
                  onClick={() => void reviewDraft(draft.draftId, "REJECTED")}
                >
                  {t.discardBtn}
                </button>
              </div>
            </article>
          ))}
        </div>
      )}

      {inspectedSnapshot && (
        <div className="snapshot-drawer" data-testid="draft-snapshot-inspector">
          <div className="item-row">
            <strong>{t.snapshotInspectorTitle(inspectedSnapshot.snapshotId)}</strong>
            <button
              type="button"
              className="btn-secondary btn-xs"
              onClick={clearInspectedSnapshot}
            >
              {t.closeBtn}
            </button>
          </div>
          <div className="snapshot-details mono-small">
            <div>
              {inspectedSnapshot.instrumentId} ({inspectedSnapshot.timeframe}) ·{" "}
              {t.localizeSnapshotReason(inspectedSnapshot.reason)}
            </div>
            <div>
              {t.snapshotStats(
                inspectedSnapshot.barCount,
                inspectedSnapshot.derivativeCount,
                new Date(inspectedSnapshot.cutoffTs).toISOString(),
              )}
            </div>
            <div className="wrap-anywhere">SHA-256: {inspectedSnapshot.sha256}</div>
          </div>
        </div>
      )}
    </div>
  );
}
