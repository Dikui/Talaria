import { BriefingChips, CanvasLinks } from "./CanvasCollaboration.js";
import { canvasCopy } from "../lib/canvas-copy.js";
import { thesisAt } from "@talaria/types";
import { useEffect, useContext, useRef, useState } from "react";
import { Bot, Layers, Sparkles } from "lucide-react";
import { OUTPUT_SOURCES, TradePlanPayloadSchema } from "@talaria/types";
import { useWorkbench } from "../context/WorkbenchContext.js";
import { formatLocalTimestamp } from "../lib/format.js";
import { GatewayHttpError } from "../lib/gateway-client.js";
import {
  formatLocalizedDraftPayloadSummary,
  localizePluginOverlayTitle,
} from "../lib/i18n.js";

export interface ProposalDraftInboxPanelProps {
  readonly compactHeader?: boolean;
}

export function ProposalDraftInboxPanel({
  compactHeader = false,
}: ProposalDraftInboxPanelProps = {}) {
  const {
    locale,
    messages: t,
    overlays,
    filteredOverlays,
    activeSources,
    briefings = [],
    briefingsIncludeArchived,
    setBriefingsIncludeArchived,
    drafts, editingDraftId,
    inspectedSnapshot,
    focusedReplay = null,
    inBarReplay = false,
    activeBacktestReplay = null,
    isAnyReplayActive: ctxAnyReplayActive,
    toggleSourceFilter,
    deactivateOverlay,
    deactivateBriefing,
    clearAiOutputs,
    reviewDraft,
    inspectSnapshot,
    clearInspectedSnapshot,
  } = useWorkbench();

  const [clearingAi, setClearingAi] = useState(false);
  const [localIncludeArchived, setLocalIncludeArchived] = useState(false);
  const [staleDraftIds, setStaleDraftIds] = useState<Record<string, string>>({});

  const effectiveIncludeArchived = briefingsIncludeArchived ?? localIncludeArchived;
  const handleToggleArchived = () => {
    const next = !effectiveIncludeArchived;
    if (setBriefingsIncludeArchived) {
      setBriefingsIncludeArchived(next);
    } else {
      setLocalIncludeArchived(next);
    }
  };

  const isAnyReplayActive =
    ctxAnyReplayActive ??
    (Boolean(focusedReplay) || Boolean(inBarReplay) || Boolean(activeBacktestReplay));

  const approveWithConcurrency = async (
    draft: (typeof drafts)[number],
    acknowledgeStale = false,
  ) => {
    if (isAnyReplayActive) return;
    try {
      await reviewDraft(draft.draftId, "APPROVED", {
        ...(draft.version !== undefined ? { expectedVersion: draft.version } : {}),
        ...(draft.contentHash !== undefined ? { expectedContentHash: draft.contentHash } : {}),
        ...(acknowledgeStale ? { acknowledgeStale: true } : {}),
        deliberationMs: Math.max(0, Date.now() - draft.createdTs),
      });
      setStaleDraftIds((prev) => {
        if (!prev[draft.draftId]) return prev;
        const copy = { ...prev };
        delete copy[draft.draftId];
        return copy;
      });
    } catch (error) {
      const isStale =
        (error instanceof GatewayHttpError && error.code === "DRAFT_STALE") ||
        (error instanceof Error && error.message.includes("DRAFT_STALE"));
      if (isStale) {
        setStaleDraftIds((prev) => ({
          ...prev,
          [draft.draftId]:
            error instanceof Error ? error.message : t.executionPanel.draftStaleTitle,
        }));
      }
    }
  };

  const links = useContext(CanvasLinks);
  const copy = canvasCopy[locale];
  const cards = useRef<HTMLDivElement>(null);
  const selected = links?.selected;
  const cutoff = links?.cutoff;
  const visibleBriefings = briefings
    .filter(b => !links || (b.instrumentId === links.instrumentId && (!b.timeframe || b.timeframe === links.timeframe)))
    .filter(b => cutoff == null || (
      b.createdTs <= cutoff && (b.contentUpdatedTs ?? b.updatedTs) <= cutoff && (b.cutoffTs ?? 0) <= cutoff))
    .map(b => cutoff == null ? b : thesisAt(b, cutoff))
    .filter(b => (effectiveIncludeArchived || b.active) && activeSources.includes(b.source))
    .filter(b => !links || !b.status || !b.dormantAtTs || links.showDormant);
  useEffect(() => {
    if (selected) cards.current?.querySelector(".brief-linked")?.scrollIntoView?.({ block:"nearest", behavior:"smooth" });
  }, [selected]);
  const activeOverlays = overlays.filter((ov) => ov.active);
  const aiOutputCount =
    activeOverlays.filter((ov) => ov.source === "AI").length +
    briefings.filter((b) => b.active && b.source === "AI").length;
  const pendingDrafts = drafts.filter((d) => d.status === "PENDING_REVIEW");

  const handleClearAi = async () => {
    if (!clearAiOutputs || clearingAi || isAnyReplayActive) return;
    setClearingAi(true);
    try {
      await clearAiOutputs();
    } finally {
      setClearingAi(false);
    }
  };

  return (
    <div className="panel-body" data-testid="panel-draft-inbox">
      <section className="panel-section" data-testid="panel-briefings">
        <div className="section-header">
          <h3>{t.briefingsTitle}</h3>
          <div className="section-header-actions">
            <span className="muted-count">{t.briefingsCount(visibleBriefings.length)}</span>
            <button
              type="button"
              className={effectiveIncludeArchived ? "btn-primary btn-xs" : "btn-secondary btn-xs"}
              data-testid="briefings-toggle-archived"
              aria-pressed={effectiveIncludeArchived}
              onClick={handleToggleArchived}
            >
              {effectiveIncludeArchived
                ? t.briefingsHideArchivedBtn
                : t.briefingsShowArchivedBtn}
            </button>
            {clearAiOutputs && (
              <button
                type="button"
                className="btn-danger-outline btn-xs"
                data-testid="panel-clear-ai-btn"
                disabled={isAnyReplayActive || clearingAi || aiOutputCount === 0}
                onClick={() => void handleClearAi()}
              >
                {clearingAi ? t.clearingAiOutputsBtn : t.clearAiOutputsBtn}
              </button>
            )}
          </div>
        </div>

        <div className="source-filter-row" data-testid="panel-source-filters">
          {OUTPUT_SOURCES.map((source) => {
            const active = activeSources.includes(source);
            return (
              <button
                key={source}
                type="button"
                className={`source-filter-chip source-chip-${source.toLowerCase()}${active ? " is-active" : ""}`}
                data-testid={`panel-source-toggle-${source}`}
                aria-pressed={active}
                onClick={() => toggleSourceFilter(source)}
              >
                <span className={`source-dot source-dot-${source.toLowerCase()}`} aria-hidden="true" />
                <span>{t.outputSources[source]}</span>
              </button>
            );
          })}
        </div>

        {visibleBriefings.length === 0 ? (
          <div className="empty-state empty-state-compact" data-testid="empty-briefings">
            <Sparkles size={16} className="empty-state-icon" aria-hidden="true" />
            <span>{t.emptyBriefings}</span>
          </div>
        ) : (
          <div className="card-stack" ref={cards}>
            {visibleBriefings.map((brief) => (
              <article
                className={["item-card briefing-card", brief.status === "dormant" && "brief-dormant",
                  selected && links?.citations(brief).some(c => c.overlayId === selected) && "brief-linked"].filter(Boolean).join(" ")}
                key={brief.briefingId}
                data-testid={`briefing-card-${brief.briefingId}`}
              >
                <div className="item-row">
                  <div className="badge-row">
                    <span className={`source-badge source-${brief.source.toLowerCase()}`}>
                      {t.outputSources[brief.source]}
                    </span>
                    {brief.timeframe && <span className="kind-badge">{brief.timeframe}</span>}
                    {!brief.active && (
                      <span className="kind-badge is-archived">
                        {t.briefingArchivedBadge}
                      </span>
                    )}
                    {brief.wakeupId && (
                      <span className="kind-badge mono-small">{brief.wakeupId}</span>
                    )}
                  </div>
                  <span className="mono-small">{brief.instrumentId}</span>
                </div>

                {brief.status === "dormant" && <span className="kind-badge wrap-anywhere">
                  ✕ {copy.dormant} · {brief.dormantReason && copy[brief.dormantReason]} {brief.dormantReason !== "expired" && brief.invalidation?.price}
                </span>}
                <BriefingChips brief={brief} />
                <h4 className="item-title wrap-anywhere">{brief.title}</h4>
                <p className="draft-rationale wrap-anywhere">{brief.summary}</p>
                {brief.keyFindings.length > 0 && (
                  <ul className="briefing-findings">
                    {brief.keyFindings.map((finding, idx) => (
                      <li className="wrap-anywhere" key={`${brief.briefingId}-f-${idx}`}>
                        {finding}
                      </li>
                    ))}
                  </ul>
                )}
                {brief.rationale && (
                  <p className="briefing-rationale wrap-anywhere">
                    <strong>{t.briefingRationaleLabel}:</strong> {brief.rationale}
                  </p>
                )}
                <div className="briefing-meta-row mono-small">
                  <span>
                    {t.briefingCreatedAtLabel}: {formatLocalTimestamp(brief.createdTs)}
                  </span>
                  {brief.createdBy && (
                    <span>
                      {t.briefingAuthorLabel}: {brief.createdBy}
                    </span>
                  )}
                </div>
                {brief.evidenceRefs.length > 0 && (
                  <div className="briefing-evidence-list">
                    <span className="mono-small">{t.briefingEvidenceLabel}:</span>
                    {brief.evidenceRefs.map((ref, idx) => (
                      <span className="kind-badge mono-small" key={`${brief.briefingId}-ref-${idx}`}>
                        {ref}
                      </span>
                    ))}
                  </div>
                )}

                <div className="item-row">
                  <button
                    type="button"
                    className="snapshot-link-btn"
                    onClick={() =>
                      void inspectSnapshot(brief.snapshotId, {
                        triggerLabel: brief.title,
                      })
                    }
                  >
                    {t.snapshotBtn(brief.snapshotId)}
                  </button>
                  {brief.active && brief.source !== "SCRIPT" && deactivateBriefing && (
                    <button
                      type="button"
                      className="btn-secondary btn-xs"
                      data-testid={`deactivate-briefing-${brief.briefingId}`}
                      disabled={isAnyReplayActive}
                      onClick={() => void deactivateBriefing(brief.briefingId)}
                    >
                      {t.deactivateBtn}
                    </button>
                  )}
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      <section className="panel-section" data-testid="panel-overlays">
        <div className="section-header">
          <h3>{t.overlaysTitle}</h3>
          <span className="muted-count">
            {t.overlaysShownCount(filteredOverlays.length, activeOverlays.length)}
          </span>
        </div>

        {filteredOverlays.length === 0 ? (
          <div className="empty-state empty-state-compact" data-testid="empty-overlays">
            <Layers size={16} className="empty-state-icon" aria-hidden="true" />
            <span>{t.emptyOverlays}</span>
          </div>
        ) : (
          <div className="card-stack">
            {filteredOverlays.map((overlay) => {
              const lastLineage =
                overlay.lineage.length > 0 ? overlay.lineage[overlay.lineage.length - 1] : undefined;
              return (
                <article
                  className="item-card overlay-card"
                  key={overlay.overlayId}
                  data-testid={`overlay-card-${overlay.overlayId}`}
                >
                  <div className="item-row">
                    <div className="badge-row">
                      <span className={`source-badge source-${overlay.source.toLowerCase()}`}>
                        {t.outputSources[overlay.source]}
                      </span>
                      <span className="kind-badge">{t.overlayKinds[overlay.kind]}</span>
                    </div>
                    {overlay.source === "SCRIPT" ? (
                      <span className="kind-badge">{t.scriptProtectedBadge}</span>
                    ) : (
                      deactivateOverlay &&
                      !isAnyReplayActive && (
                        <button
                          type="button"
                          className="btn-secondary btn-xs"
                          data-testid={`deactivate-overlay-${overlay.overlayId}`}
                          onClick={() => void deactivateOverlay(overlay.overlayId)}
                        >
                          {t.deactivateBtn}
                        </button>
                      )
                    )}
                  </div>

                  <h4 className="item-title wrap-anywhere">
                    {overlay.source === "SCRIPT"
                      ? localizePluginOverlayTitle(overlay.title, locale)
                      : overlay.title}
                  </h4>
                  {lastLineage && (
                    <div className="lineage-badge wrap-anywhere">
                      {t.lineageSummary(
                        t.outputSources[lastLineage.previousSource],
                        t.outputSources[overlay.source],
                        lastLineage.parentOverlayId,
                      )}
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>

      <section className="panel-section">
        <div className="section-header">
          {!compactHeader && <h3>{t.draftInboxTitle}</h3>}
          {compactHeader && <h3>{t.draftInboxTitle}</h3>}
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
                {draft.kind === "trade_plan" ? (
                  (() => {
                    const parsedPlan = TradePlanPayloadSchema.safeParse(draft.payload);
                    if (!parsedPlan.success) {
                      return (
                        <div className="mono-small wrap-anywhere">
                          {formatLocalizedDraftPayloadSummary(draft, locale)}
                        </div>
                      );
                    }
                    const tp = parsedPlan.data;
                    return (
                      <div
                        className="mono-small"
                        data-testid="draft-trade-plan-preview"
                        style={{ marginBottom: 6 }}
                      >
                        <div>
                          <strong>{t.tradeDirections[tp.direction]}</strong>{" "}
                          {t.benchmarkUi.agentReplay.entryTypes[tp.entryType] ?? tp.entryType} @{" "}
                          {tp.entryPrice ?? t.tradePlanPreview.marketPrice} ·{" "}
                          {t.tradePlanPreview.slLabel}: {tp.stopLossPrice} ·{" "}
                          {tp.takeProfitTargets?.[0]
                            ? `${t.tradePlanPreview.tpLabel}: ${tp.takeProfitTargets[0].price}`
                            : t.tradePlanPreview.noTp}
                        </div>
                        <div>
                          {t.tradePlanPreview.sizingLabel}:{" "}
                          {t.sizingModes[tp.sizingMode] ?? tp.sizingMode}{" "}
                          {tp.rUnitPct ? `(${tp.rUnitPct}R%)` : ""} ·{" "}
                          {t.marginModes[tp.marginMode ?? "isolated"] ?? (tp.marginMode ?? "isolated")}{" "}
                          {tp.leverage ?? 10}x
                          {draft.contentHash ? ` · #${draft.contentHash.slice(0, 8)}` : ""}
                        </div>
                      </div>
                    );
                  })()
                ) : (
                  <div className="mono-small wrap-anywhere">
                    {formatLocalizedDraftPayloadSummary(draft, locale)}
                  </div>
                )}

                {links?.warning?.id === draft.draftId && <div className="is-down wrap-anywhere">{links.warning.message}</div>}
                {staleDraftIds[draft.draftId] && (
                  <div
                    className="item-card mono-small"
                    data-testid="draft-stale-warning"
                    style={{ marginBottom: 6 }}
                  >
                    <div className="is-down">{t.executionPanel.draftStaleTitle}</div>
                    <div>{staleDraftIds[draft.draftId]}</div>
                    <button
                      type="button"
                      className="btn-danger-outline btn-xs"
                      data-testid="draft-stale-ack-btn"
                      disabled={isAnyReplayActive || editingDraftId === draft.draftId}
                      onClick={() => void approveWithConcurrency(draft, true)}
                    >
                      {t.executionPanel.draftStaleAckBtn}
                    </button>
                  </div>
                )}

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
                    disabled={isAnyReplayActive || editingDraftId === draft.draftId}
                    onClick={() => void approveWithConcurrency(draft, false)}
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
      </section>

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
                formatLocalTimestamp(inspectedSnapshot.cutoffTs),
              )}
            </div>
            <div className="wrap-anywhere">SHA-256: {inspectedSnapshot.sha256}</div>
          </div>
        </div>
      )}
    </div>
  );
}
