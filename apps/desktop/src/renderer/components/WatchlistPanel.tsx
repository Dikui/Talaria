import { useMemo, useState } from "react";
import { MAX_PINNED_COLLECTORS, type Instrument, type ObservationWatchlist, type OutputSource } from "@talaria/types";
import { useWorkbench } from "../context/WorkbenchContext.js";

export interface WatchlistPanelProps {
  readonly compactHeader?: boolean;
  readonly onSelectInstrument?: (instrumentId: string) => void;
}

type WatchlistSourceFilter = OutputSource | "ALL";

function formatShortSymbol(inst: Instrument | undefined, instrumentId: string): string {
  if (inst) {
    return `${inst.baseAsset}/${inst.quoteAsset}`;
  }
  const colonIdx = instrumentId.indexOf(":");
  return colonIdx >= 0 ? instrumentId.slice(colonIdx + 1) : instrumentId;
}

function formatContractLabel(
  inst: Instrument | undefined,
  instrumentId: string,
  contractTypes: Readonly<Record<string, string>>,
): string {
  if (inst?.contractType) return contractTypes[inst.contractType] ?? inst.contractType;
  if (instrumentId.endsWith("-PERP")) return contractTypes.perpetual ?? "PERP";
  if (instrumentId.endsWith("-SPOT")) return contractTypes.spot ?? "SPOT";
  return "";
}

function isPerpetualInstrument(inst: Instrument | undefined, instrumentId: string): boolean {
  return inst ? inst.contractType === "perpetual" : instrumentId.endsWith("-PERP");
}

function matchesInstrumentQuery(inst: Instrument, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return (
    inst.instrumentId.toLowerCase().includes(q) ||
    inst.symbol.toLowerCase().includes(q) ||
    inst.baseAsset.toLowerCase().includes(q)
  );
}

export function WatchlistPanel({
  compactHeader = false,
  onSelectInstrument,
}: WatchlistPanelProps = {}) {
  const {
    instrumentId,
    instruments,
    watchlists = [],
    pinnedCollectors = [],
    executionRounds = [],
    locale,
    messages: t,
    setInstrumentId,
    toggleWatchInstrument,
    createHumanWatchlist,
    updateHumanWatchlist,
    deactivateHumanWatchlist,
    togglePinnedCollector,
  } = useWorkbench();

  const wt = t.watchlist;
  const [sourceFilter, setSourceFilter] = useState<WatchlistSourceFilter>("HUMAN");
  const [selectedListId, setSelectedListId] = useState<string>("");
  const [creatingList, setCreatingList] = useState(false);
  const [newListName, setNewListName] = useState("");
  const [searchQuery, setSearchQuery] = useState("");

  const instrumentById = useMemo(() => {
    const map = new Map<string, Instrument>();
    for (const inst of instruments) {
      map.set(inst.instrumentId, inst);
    }
    return map;
  }, [instruments]);

  const openRoundInstruments = useMemo(() => {
    const set = new Set<string>();
    for (const r of executionRounds) {
      if (r.status !== "CLOSED" && r.status !== "CANCELLED" && r.status !== "LIQUIDATED") {
        set.add(r.instrumentId);
      }
    }
    return set;
  }, [executionRounds]);

  const activeWatchlists = useMemo(
    () => watchlists.filter((wl) => wl.active),
    [watchlists],
  );

  const visibleLists = useMemo(() => {
    if (sourceFilter === "ALL") return activeWatchlists;
    return activeWatchlists.filter((wl) => wl.source === sourceFilter);
  }, [activeWatchlists, sourceFilter]);

  const activeWatchlist: ObservationWatchlist | null = useMemo(() => {
    if (visibleLists.length === 0) return null;
    if (selectedListId) {
      const explicit = visibleLists.find((wl) => wl.watchlistId === selectedListId);
      if (explicit) return explicit;
    }
    return (
      visibleLists.find((wl) => wl.watchlistId === "wl-human-favorites") ?? visibleLists[0] ?? null
    );
  }, [selectedListId, visibleLists]);

  const humanWatchlists = useMemo(
    () => activeWatchlists.filter((wl) => wl.source === "HUMAN"),
    [activeWatchlists],
  );

  const isCurrentWatchedByHuman = useMemo(
    () => Boolean(instrumentId) && humanWatchlists.some((wl) => wl.instrumentIds.includes(instrumentId)),
    [humanWatchlists, instrumentId],
  );

  const displayedInstrumentIds = useMemo(() => {
    if (activeWatchlist) return activeWatchlist.instrumentIds;
    return [] as readonly string[];
  }, [activeWatchlist]);

  const isEditableHumanList =
    activeWatchlist !== null
      ? activeWatchlist.source === "HUMAN"
      : sourceFilter === "HUMAN";

  const candidateMatches = useMemo(() => {
    if (!isEditableHumanList) return [];
    const trimmed = searchQuery.trim();
    if (!trimmed) return [];
    const existingSet = new Set(displayedInstrumentIds);
    return instruments
      .filter((inst) => !existingSet.has(inst.instrumentId) && matchesInstrumentQuery(inst, trimmed))
      .slice(0, 8);
  }, [displayedInstrumentIds, instruments, isEditableHumanList, searchQuery]);

  const handleSelectSymbol = (targetId: string) => {
    if (!targetId) return;
    if (onSelectInstrument) {
      onSelectInstrument(targetId);
    } else {
      setInstrumentId(targetId);
    }
  };

  const handleCreateList = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newListName.trim();
    if (!trimmed || !createHumanWatchlist) return;
    const created = await createHumanWatchlist(trimmed, []);
    setNewListName("");
    setCreatingList(false);
    setSourceFilter("HUMAN");
    if (created) {
      setSelectedListId(created.watchlistId);
    }
  };

  const handleAddCandidate = async (candidateId: string) => {
    setSearchQuery("");
    if (activeWatchlist && activeWatchlist.source === "HUMAN" && updateHumanWatchlist) {
      await updateHumanWatchlist(activeWatchlist.watchlistId, {
        addInstrumentIds: [candidateId],
      });
      return;
    }
    if (createHumanWatchlist) {
      const created = await createHumanWatchlist(
        locale === "zh-CN" ? "我的关注" : "My Watchlist",
        [candidateId],
      );
      if (created) {
        setSelectedListId(created.watchlistId);
      }
      return;
    }
    await toggleWatchInstrument?.(candidateId);
  };

  const handleRemoveFromActiveList = async (targetId: string) => {
    if (!activeWatchlist || activeWatchlist.source !== "HUMAN" || !updateHumanWatchlist) {
      return;
    }
    await updateHumanWatchlist(activeWatchlist.watchlistId, {
      removeInstrumentIds: [targetId],
    });
  };

  const handleArchiveList = async () => {
    if (!activeWatchlist || activeWatchlist.source !== "HUMAN" || !deactivateHumanWatchlist) {
      return;
    }
    const idToRemove = activeWatchlist.watchlistId;
    await deactivateHumanWatchlist(idToRemove);
    if (selectedListId === idToRemove) {
      setSelectedListId("");
    }
  };

  return (
    <div className="panel-body watchlist-panel" data-testid="panel-watchlist">
      <section className="panel-section">
        {!compactHeader && (
          <div className="section-header">
            <h3>{wt.panelTitle}</h3>
          </div>
        )}

        <div className="watchlist-current-bar">
          <div className="watchlist-current-info">
            <span className="muted-label">{wt.currentSymbolLabel}</span>
            <span className="mono-small watchlist-current-symbol">
              {instrumentId || "—"}
            </span>
          </div>
          {instrumentId && toggleWatchInstrument && (
            <button
              type="button"
              className={`btn-secondary btn-xs watchlist-toggle-btn ${isCurrentWatchedByHuman ? "is-watched" : ""}`}
              data-testid="watchlist-toggle-current-btn"
              onClick={() => void toggleWatchInstrument(instrumentId)}
            >
              {isCurrentWatchedByHuman ? `★ ${wt.unwatchCurrentBtn}` : `☆ ${wt.watchCurrentBtn}`}
            </button>
          )}
        </div>

        <div className="watchlist-toolbar-row">
          <div className="watchlist-source-tabs" role="tablist">
            {(["HUMAN", "AI", "SCRIPT", "ALL"] as const).map((src) => (
              <button
                key={src}
                type="button"
                role="tab"
                aria-selected={sourceFilter === src}
                className={`watchlist-source-tab ${sourceFilter === src ? "is-active" : ""}`}
                data-testid={`watchlist-source-${src.toLowerCase()}`}
                onClick={() => {
                  setSourceFilter(src);
                  setSelectedListId("");
                }}
              >
                {src === "ALL" ? wt.sourceFilterAll : t.outputSources[src]}
              </button>
            ))}
          </div>

          {createHumanWatchlist && (
            <button
              type="button"
              className="btn-secondary btn-xs"
              data-testid="watchlist-new-list-btn"
              onClick={() => setCreatingList((v) => !v)}
            >
              {creatingList ? wt.cancelBtn : wt.createListBtn}
            </button>
          )}
        </div>

        {creatingList && createHumanWatchlist && (
          <form className="watchlist-create-form" onSubmit={(e) => void handleCreateList(e)}>
            <input
              type="text"
              className="compact-input"
              placeholder={wt.newListPlaceholder}
              value={newListName}
              onChange={(e) => setNewListName(e.target.value)}
              data-testid="watchlist-new-list-input"
            />
            <button
              type="submit"
              className="btn-primary btn-xs"
              disabled={!newListName.trim()}
              data-testid="watchlist-create-submit-btn"
            >
              {wt.createSubmitBtn}
            </button>
          </form>
        )}

        {visibleLists.length > 0 && activeWatchlist && (
          <div className="watchlist-selector-row">
            {visibleLists.length > 1 ? (
              <select
                className="compact-input"
                value={activeWatchlist.watchlistId}
                onChange={(e) => setSelectedListId(e.target.value)}
                data-testid="watchlist-list-select"
              >
                {visibleLists.map((wl) => (
                  <option key={wl.watchlistId} value={wl.watchlistId}>
                    {wl.name} ({wl.instrumentIds.length}) · {t.outputSources[wl.source]}
                  </option>
                ))}
              </select>
            ) : (
              <div className="watchlist-active-meta">
                <strong>{activeWatchlist.name}</strong>
                <span className="badge">{t.outputSources[activeWatchlist.source]}</span>
                {activeWatchlist.source !== "HUMAN" && (
                  <span className="badge badge-warn">{wt.sourceReadOnlyBadge}</span>
                )}
                <span className="muted-count">{activeWatchlist.instrumentIds.length}</span>
              </div>
            )}

            {activeWatchlist.source === "HUMAN" &&
              humanWatchlists.length > 1 &&
              deactivateHumanWatchlist && (
                <button
                  type="button"
                  className="btn-secondary btn-xs"
                  data-testid="watchlist-archive-list-btn"
                  onClick={() => void handleArchiveList()}
                >
                  {wt.deactivateListBtn}
                </button>
              )}
          </div>
        )}

        {isEditableHumanList && (
          <div className="watchlist-search-wrap">
            <input
              type="text"
              className="compact-input"
              placeholder={wt.searchAddPlaceholder}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              data-testid="watchlist-add-search"
            />
            {candidateMatches.length > 0 && (
              <div className="watchlist-search-results" data-testid="watchlist-search-results">
                {candidateMatches.map((inst) => (
                  <button
                    key={inst.instrumentId}
                    type="button"
                    className="watchlist-search-item"
                    data-testid={`watchlist-add-option-${inst.instrumentId}`}
                    onClick={() => void handleAddCandidate(inst.instrumentId)}
                  >
                    <span className="mono-small">{inst.instrumentId}</span>
                    <span className="badge">
                      {formatContractLabel(inst, inst.instrumentId, t.contractTypes)}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {displayedInstrumentIds.length === 0 ? (
          <div className="empty-state" data-testid="watchlist-empty">
            {wt.emptyWatchlist}
          </div>
        ) : (
          <div className="watchlist-rows" data-testid="watchlist-rows">
            {displayedInstrumentIds.map((id) => {
              const inst = instrumentById.get(id);
              const isPerp = isPerpetualInstrument(inst, id);
              const contractTag = formatContractLabel(inst, id, t.contractTypes);
              const isPinned = pinnedCollectors.includes(id);
              const isActive = instrumentId === id;
              const hasOpenPosition = openRoundInstruments.has(id);

              return (
                <div
                  key={id}
                  className={`watchlist-row ${isActive ? "is-active" : ""}`}
                  data-testid={`watchlist-row-${id}`}
                >
                  <button
                    type="button"
                    className="watchlist-row-jump"
                    data-testid={`watchlist-select-${id}`}
                    onClick={() => handleSelectSymbol(id)}
                  >
                    <span className="watchlist-row-main">
                      <span className="watchlist-row-pair">
                        {formatShortSymbol(inst, id)}
                      </span>
                      <span className="mono-small watchlist-row-id">{id}</span>
                    </span>
                    <span className="watchlist-row-tags">
                      {contractTag && (
                        <span
                          className={`picker-contract-badge contract-${isPerp ? "perpetual" : "spot"}`}
                        >
                          {contractTag}
                        </span>
                      )}
                      {hasOpenPosition && (
                        <span className="badge badge-ok" data-testid={`watchlist-open-badge-${id}`}>
                          {wt.openPositionBadge}
                        </span>
                      )}
                    </span>
                  </button>

                  <div className="watchlist-row-actions">
                    {isPerp && (
                      <button
                        type="button"
                        className={`watchlist-pin-btn ${isPinned ? "is-pinned" : ""}`}
                        title={wt.pinToggleTitle}
                        data-testid={`watchlist-pin-btn-${id}`}
                        onClick={() => void togglePinnedCollector(id)}
                      >
                        {isPinned ? wt.pinnedBadge : wt.unpinnedBadge}
                      </button>
                    )}

                    {activeWatchlist?.source === "HUMAN" && updateHumanWatchlist && (
                      <button
                        type="button"
                        className="watchlist-remove-btn"
                        title={wt.removeInstrumentTitle}
                        aria-label={`${wt.removeInstrumentTitle} ${id}`}
                        data-testid={`watchlist-remove-btn-${id}`}
                        onClick={() => void handleRemoveFromActiveList(id)}
                      >
                        ×
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="panel-section" data-testid="watchlist-pinned-section">
        <div className="section-header">
          <h4>{wt.pinnedSectionTitle(pinnedCollectors.length, MAX_PINNED_COLLECTORS)}</h4>
        </div>
        {pinnedCollectors.length === 0 ? (
          <div className="empty-state">{wt.pinnedEmpty}</div>
        ) : (
          <div className="micro-popover-chips">
            {pinnedCollectors.map((id) => (
              <span key={id} className="pinned-chip" data-testid={`watchlist-pinned-chip-${id}`}>
                <button
                  type="button"
                  className="watchlist-chip-jump"
                  onClick={() => handleSelectSymbol(id)}
                >
                  {id}
                </button>
                <button
                  type="button"
                  className="pinned-chip-remove"
                  aria-label={t.unpinInstrumentAria(id)}
                  data-testid={`watchlist-unpin-chip-${id}`}
                  onClick={() => void togglePinnedCollector(id)}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
