import { useEffect, useMemo, useState } from "react";
import {
  DEFAULT_SCANNER_CONFIG,
  MAX_PINNED_COLLECTORS,
  assertDecimalStr,
  type Instrument,
  type MarketTickerSnapshot,
  type ObservationWatchlist,
  type OutputSource,
} from "@talaria/types";
import { useWorkbench } from "../context/WorkbenchContext.js";

export interface WatchlistPanelProps {
  readonly compactHeader?: boolean;
  readonly onSelectInstrument?: (instrumentId: string) => void;
}

type WatchlistPanelView = "opportunities" | "watchlist" | "archive";
type WatchlistSourceFilter = OutputSource | "ALL";

const SUPPORTED_SCANNER_VENUES = ["binance", "okx"] as const;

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

function formatPct(raw: string): { readonly text: string; readonly tone: "up" | "down" | "flat" } {
  const val = Number(raw);
  if (!Number.isFinite(val)) return { text: raw, tone: "flat" };
  const sign = val > 0 ? "+" : "";
  return {
    text: `${sign}${val.toFixed(2)}%`,
    tone: val > 0 ? "up" : val < 0 ? "down" : "flat",
  };
}

function toMillionsInput(raw: string): string {
  const val = Number(raw);
  if (!Number.isFinite(val)) return "5";
  const m = val / 1_000_000;
  return Number.isInteger(m) ? String(m) : m.toFixed(2).replace(/\.?0+$/, "");
}

function toPctInput(raw: string): string {
  const val = Number(raw);
  if (!Number.isFinite(val)) return "0.05";
  return (val * 100).toFixed(4).replace(/\.?0+$/, "");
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
    scannerConfig = null,
    candidatePool = null,
    marketTickers = [],
    locale,
    messages: t,
    setInstrumentId,
    selectInstrumentFromVenue,
    toggleWatchInstrument,
    createHumanWatchlist,
    updateHumanWatchlist,
    deactivateHumanWatchlist,
    togglePinnedCollector,
    updateScannerConfig,
    refreshMarketScanner,
    openWatchlistAlertComposer,
  } = useWorkbench();

  const wt = t.watchlist;
  const [activeView, setActiveView] = useState<WatchlistPanelView>("watchlist");
  const [sourceFilter, setSourceFilter] = useState<WatchlistSourceFilter>("HUMAN");
  const [selectedListId, setSelectedListId] = useState<string>("");
  const [creatingList, setCreatingList] = useState(false);
  const [newListName, setNewListName] = useState("");
  const [searchQuery, setSearchQuery] = useState("");

  // Scanner inline config state
  const [configOpen, setConfigOpen] = useState(false);
  const [cfgSaving, setCfgSaving] = useState(false);
  const [cfgSaved, setCfgSaved] = useState(false);
  const [cfgError, setCfgError] = useState<string | null>(null);
  const [cfgEnabled, setCfgEnabled] = useState(true);
  const [cfgVenues, setCfgVenues] = useState<string[]>(["binance", "okx"]);
  const [cfgRefreshMin, setCfgRefreshMin] = useState("5");
  const [cfgTopVol, setCfgTopVol] = useState("30");
  const [cfgAnomaly, setCfgAnomaly] = useState("20");
  const [cfgMaxPool, setCfgMaxPool] = useState("50");
  const [cfgMinVolM, setCfgMinVolM] = useState("5");
  const [cfgMinChangePct, setCfgMinChangePct] = useState("5");
  const [cfgMinFundingPct, setCfgMinFundingPct] = useState("0.05");
  const [refreshingPool, setRefreshingPool] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const effectiveScannerConfig = scannerConfig ?? DEFAULT_SCANNER_CONFIG;
  const effectiveScannerVenuesKey = effectiveScannerConfig.venues.join(",");

  useEffect(() => {
    if (configOpen) {
      return;
    }
    setCfgEnabled(effectiveScannerConfig.enabled);
    setCfgVenues([...effectiveScannerConfig.venues]);
    setCfgRefreshMin(
      String(Math.max(1, Math.round(effectiveScannerConfig.refreshIntervalMs / 60_000))),
    );
    setCfgTopVol(String(effectiveScannerConfig.topVolumeCount));
    setCfgAnomaly(String(effectiveScannerConfig.anomalyCount));
    setCfgMaxPool(String(effectiveScannerConfig.maxPoolSize));
    setCfgMinVolM(toMillionsInput(effectiveScannerConfig.minQuoteVolume24h));
    setCfgMinChangePct(effectiveScannerConfig.minAbsPriceChangePct24h);
    setCfgMinFundingPct(toPctInput(effectiveScannerConfig.minAbsFundingRate));
  }, [
    configOpen,
    effectiveScannerConfig.updatedTs,
    effectiveScannerConfig.enabled,
    effectiveScannerVenuesKey,
    effectiveScannerConfig.refreshIntervalMs,
    effectiveScannerConfig.topVolumeCount,
    effectiveScannerConfig.anomalyCount,
    effectiveScannerConfig.maxPoolSize,
    effectiveScannerConfig.minQuoteVolume24h,
    effectiveScannerConfig.minAbsPriceChangePct24h,
    effectiveScannerConfig.minAbsFundingRate,
  ]);

  useEffect(() => {
    if (activeView !== "opportunities" || !effectiveScannerConfig.enabled) return;
    const timer = setInterval(() => {
      setNowTick(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [activeView, effectiveScannerConfig.enabled]);

  const instrumentById = useMemo(() => {
    const map = new Map<string, Instrument>();
    for (const inst of instruments) {
      map.set(inst.instrumentId, inst);
    }
    return map;
  }, [instruments]);

  const tickerByInstrument = useMemo(() => {
    const map = new Map<string, MarketTickerSnapshot>();
    for (const snap of marketTickers) {
      map.set(snap.instrumentId, snap);
    }
    return map;
  }, [marketTickers]);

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

  const humanWatchedSet = useMemo(() => {
    const set = new Set<string>();
    for (const wl of humanWatchlists) {
      for (const id of wl.instrumentIds) {
        set.add(id);
      }
    }
    return set;
  }, [humanWatchlists]);

  const isCurrentWatchedByHuman = Boolean(instrumentId) && humanWatchedSet.has(instrumentId);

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

  const poolEntries = candidatePool?.entries ?? [];
  const nextRefreshRemainingSec = useMemo(() => {
    if (!candidatePool) return Math.round(effectiveScannerConfig.refreshIntervalMs / 1000);
    return Math.max(0, Math.ceil((candidatePool.nextRefreshTs - nowTick) / 1000));
  }, [candidatePool, effectiveScannerConfig.refreshIntervalMs, nowTick]);

  const activeInstrument = instrumentId ? instrumentById.get(instrumentId) : undefined;
  const isActivePerp = Boolean(instrumentId) && isPerpetualInstrument(activeInstrument, instrumentId);
  const isActivePinned = Boolean(instrumentId) && pinnedCollectors.includes(instrumentId);

  const handleSelectSymbol = (targetId: string, venue?: string) => {
    if (!targetId) return;
    if (venue && !instrumentById.has(targetId) && selectInstrumentFromVenue) {
      void selectInstrumentFromVenue(venue, targetId);
      return;
    }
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

  const handleToggleVenue = (venue: string) => {
    setCfgSaved(false);
    setCfgError(null);
    setCfgVenues((prev) =>
      prev.includes(venue) ? prev.filter((v) => v !== venue) : [...prev, venue],
    );
  };

  const handleRefreshPool = async () => {
    if (!refreshMarketScanner || refreshingPool) return;
    setRefreshingPool(true);
    try {
      await refreshMarketScanner();
      setNowTick(Date.now());
    } finally {
      setRefreshingPool(false);
    }
  };

  const handleSaveScannerConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!updateScannerConfig) return;
    if (cfgVenues.length === 0) {
      setCfgError(wt.cfgVenuesRequiredError);
      return;
    }
    const refreshMin = Math.max(1, Math.min(60, Number(cfgRefreshMin) || 5));
    const topVol = Math.max(0, Math.min(100, Math.floor(Number(cfgTopVol) || 0)));
    const anomaly = Math.max(0, Math.min(100, Math.floor(Number(cfgAnomaly) || 0)));
    const maxPool = Math.max(1, Math.min(200, Math.floor(Number(cfgMaxPool) || 50)));
    const minVolM = Math.max(0, Number(cfgMinVolM) || 0);
    const minVolUsd = Math.round(minVolM * 1_000_000);
    const minChange = Math.max(0, Number(cfgMinChangePct) || 0);
    const minFunding = Math.max(0, (Number(cfgMinFundingPct) || 0) / 100);

    setCfgSaving(true);
    setCfgSaved(false);
    setCfgError(null);
    try {
      await updateScannerConfig({
        enabled: cfgEnabled,
        venues: cfgVenues,
        refreshIntervalMs: refreshMin * 60_000,
        topVolumeCount: topVol,
        anomalyCount: anomaly,
        maxPoolSize: maxPool,
        minQuoteVolume24h: assertDecimalStr(String(minVolUsd)),
        minAbsPriceChangePct24h: assertDecimalStr(String(minChange)),
        minAbsFundingRate: assertDecimalStr(minFunding.toFixed(6).replace(/\.?0+$/, "") || "0"),
      });
      setCfgSaved(true);
      setNowTick(Date.now());
    } catch (err) {
      setCfgError(err instanceof Error ? err.message : String(err));
    } finally {
      setCfgSaving(false);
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

        <div className="watchlist-view-tabs" role="tablist" data-testid="watchlist-view-tabs">
          <button
            type="button"
            role="tab"
            aria-selected={activeView === "opportunities"}
            className={`watchlist-view-tab ${activeView === "opportunities" ? "is-active" : ""}`}
            data-testid="watchlist-view-opportunities"
            onClick={() => setActiveView("opportunities")}
          >
            <span className="watchlist-view-tab-label">{wt.viewOpportunities}</span>
            <span className="watchlist-view-tab-count">{poolEntries.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeView === "watchlist"}
            className={`watchlist-view-tab ${activeView === "watchlist" ? "is-active" : ""}`}
            data-testid="watchlist-view-my"
            onClick={() => setActiveView("watchlist")}
          >
            <span className="watchlist-view-tab-label">{wt.viewMyWatchlist}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeView === "archive"}
            className={`watchlist-view-tab ${activeView === "archive" ? "is-active" : ""}`}
            data-testid="watchlist-view-archive"
            onClick={() => setActiveView("archive")}
          >
            <span className="watchlist-view-tab-label">{wt.viewPermanentArchive}</span>
            <span className="watchlist-view-tab-count">
              {pinnedCollectors.length}/{MAX_PINNED_COLLECTORS}
            </span>
          </button>
        </div>

        {activeView === "opportunities" && (
          <div className="watchlist-subview" data-testid="watchlist-opportunities-view">
            <div className="storage-boundary-banner is-temp" data-testid="scanner-cache-boundary">
              <span className="storage-boundary-badge is-temp">{wt.viewingCacheBadge}</span>
              <span className="storage-boundary-text">{wt.scannerSilentNote}</span>
            </div>

            <div className="scanner-toolbar">
              <div className="scanner-status-meta">
                <span className="mono-small">
                  {wt.scannerUniverseSummary(
                    poolEntries.length,
                    candidatePool?.totalUniverseCount ?? 0,
                  )}
                </span>
                <span className="muted-count" data-testid="scanner-countdown">
                  {effectiveScannerConfig.enabled
                    ? wt.scannerNextRefreshLabel(nextRefreshRemainingSec)
                    : wt.scannerPausedLabel}
                </span>
              </div>
              <div className="scanner-toolbar-actions">
                {refreshMarketScanner && (
                  <button
                    type="button"
                    className="btn-secondary btn-xs"
                    disabled={refreshingPool}
                    data-testid="scanner-refresh-btn"
                    onClick={() => void handleRefreshPool()}
                  >
                    {wt.scannerRefreshNowBtn}
                  </button>
                )}
                {updateScannerConfig && (
                  <button
                    type="button"
                    className={`btn-secondary btn-xs ${configOpen ? "is-active" : ""}`}
                    data-testid="scanner-config-toggle"
                    aria-expanded={configOpen}
                    onClick={() => {
                      setConfigOpen((v) => !v);
                      setCfgSaved(false);
                    }}
                  >
                    {wt.scannerConfigToggleBtn}
                  </button>
                )}
                {openWatchlistAlertComposer && (
                  <button
                    type="button"
                    className="btn-primary btn-xs"
                    data-testid="scanner-attach-alert-btn"
                    onClick={() =>
                      openWatchlistAlertComposer({
                        target: { kind: "dynamic_candidate_pool" },
                        suggestedName:
                          locale === "zh-CN" ? "热池监控预警" : "Hot Pool Watchlist Alert",
                      })
                    }
                  >
                    {wt.attachPoolAlertBtn}
                  </button>
                )}
              </div>
            </div>

            {configOpen && updateScannerConfig && (
              <form
                className="scanner-config-form"
                data-testid="scanner-config-form"
                onSubmit={(e) => void handleSaveScannerConfig(e)}
              >
                <label className="scanner-config-check">
                  <input
                    type="checkbox"
                    checked={cfgEnabled}
                    data-testid="scanner-cfg-enabled"
                    onChange={(e) => {
                      setCfgEnabled(e.target.checked);
                      setCfgSaved(false);
                    }}
                  />
                  <span>{wt.cfgEnabled}</span>
                </label>

                <div className="scanner-config-venues">
                  <span className="muted-label">{wt.cfgVenues}</span>
                  <div className="scanner-venue-checks">
                    {SUPPORTED_SCANNER_VENUES.map((venue) => (
                      <label key={venue} className="scanner-config-check">
                        <input
                          type="checkbox"
                          checked={cfgVenues.includes(venue)}
                          data-testid={`scanner-cfg-venue-${venue}`}
                          onChange={() => handleToggleVenue(venue)}
                        />
                        <span>{wt.venueLabels[venue] ?? venue}</span>
                      </label>
                    ))}
                  </div>
                </div>

                <div className="scanner-config-grid">
                  <label className="scanner-config-field">
                    <span>{wt.cfgRefreshIntervalMin}</span>
                    <input
                      type="number"
                      min={1}
                      max={60}
                      className="compact-input"
                      value={cfgRefreshMin}
                      data-testid="scanner-cfg-interval"
                      onChange={(e) => setCfgRefreshMin(e.target.value)}
                    />
                  </label>
                  <label className="scanner-config-field">
                    <span>{wt.cfgTopVolumeCount}</span>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      className="compact-input"
                      value={cfgTopVol}
                      data-testid="scanner-cfg-top-vol"
                      onChange={(e) => setCfgTopVol(e.target.value)}
                    />
                  </label>
                  <label className="scanner-config-field">
                    <span>{wt.cfgAnomalyCount}</span>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      className="compact-input"
                      value={cfgAnomaly}
                      data-testid="scanner-cfg-anomaly"
                      onChange={(e) => setCfgAnomaly(e.target.value)}
                    />
                  </label>
                  <label className="scanner-config-field">
                    <span>{wt.cfgMaxPoolSize}</span>
                    <input
                      type="number"
                      min={1}
                      max={200}
                      className="compact-input"
                      value={cfgMaxPool}
                      data-testid="scanner-cfg-max-pool"
                      onChange={(e) => setCfgMaxPool(e.target.value)}
                    />
                  </label>
                  <label className="scanner-config-field">
                    <span>{wt.cfgMinQuoteVolM}</span>
                    <input
                      type="number"
                      min={0}
                      step="0.5"
                      className="compact-input"
                      value={cfgMinVolM}
                      data-testid="scanner-cfg-min-vol"
                      onChange={(e) => setCfgMinVolM(e.target.value)}
                    />
                  </label>
                  <label className="scanner-config-field">
                    <span>{wt.cfgMinPriceChangePct}</span>
                    <input
                      type="number"
                      min={0}
                      step="0.5"
                      className="compact-input"
                      value={cfgMinChangePct}
                      data-testid="scanner-cfg-min-chg"
                      onChange={(e) => setCfgMinChangePct(e.target.value)}
                    />
                  </label>
                  <label className="scanner-config-field">
                    <span>{wt.cfgMinFundingPct}</span>
                    <input
                      type="number"
                      min={0}
                      step="0.01"
                      className="compact-input"
                      value={cfgMinFundingPct}
                      data-testid="scanner-cfg-min-funding"
                      onChange={(e) => setCfgMinFundingPct(e.target.value)}
                    />
                  </label>
                </div>

                {cfgError && <div className="form-error">{cfgError}</div>}
                <div className="scanner-config-footer">
                  <button
                    type="submit"
                    className="btn-primary btn-xs"
                    disabled={cfgSaving}
                    data-testid="scanner-cfg-save"
                  >
                    {cfgSaving ? wt.cfgSavingBtn : wt.cfgSaveBtn}
                  </button>
                  {cfgSaved && <span className="muted-count">{wt.cfgSavedHint}</span>}
                </div>
              </form>
            )}

            {!effectiveScannerConfig.enabled ? (
              <div
                className="empty-state scanner-disabled-box"
                data-testid="scanner-disabled-empty"
              >
                <span>{wt.scannerDisabledEmpty}</span>
                {updateScannerConfig && (
                  <button
                    type="button"
                    className="btn-primary btn-xs"
                    data-testid="scanner-quick-enable-btn"
                    onClick={() => void updateScannerConfig({ enabled: true })}
                  >
                    {wt.scannerQuickEnableBtn}
                  </button>
                )}
              </div>
            ) : poolEntries.length === 0 ? (
              <div className="empty-state" data-testid="scanner-empty-pool">
                {wt.scannerEmptyPool}
              </div>
            ) : (
              <div className="opportunity-rows" data-testid="opportunity-rows">
                {poolEntries.map((entry) => {
                  const inst = instrumentById.get(entry.instrumentId);
                  const pct = formatPct(entry.snapshot.priceChangePct24h);
                  const isWatched = humanWatchedSet.has(entry.instrumentId);
                  const isActive = instrumentId === entry.instrumentId;
                  return (
                    <div
                      key={entry.instrumentId}
                      className={`opportunity-row ${isActive ? "is-active" : ""}`}
                      data-testid={`opportunity-row-${entry.instrumentId}`}
                    >
                      <button
                        type="button"
                        className="opportunity-row-jump"
                        onClick={() => handleSelectSymbol(entry.instrumentId, entry.venue)}
                      >
                        <div className="opportunity-row-top">
                          <span className="opportunity-rank">#{entry.rank}</span>
                          <span className="watchlist-row-pair">
                            {formatShortSymbol(inst, entry.instrumentId)}
                          </span>
                          <span className="opportunity-venue-badge">
                            {wt.venueLabels[entry.venue] ?? entry.venue}
                          </span>
                          <span className="opportunity-price mono-small">
                            {entry.snapshot.lastPrice}
                          </span>
                          <span className={`opportunity-pct is-${pct.tone}`}>{pct.text}</span>
                        </div>
                        <div className="opportunity-reasons">
                          {entry.reasons.map((reason) => (
                            <span
                              key={reason}
                              className={`opportunity-reason-pill reason-${reason}`}
                            >
                              {wt.reasonLabels[reason] ?? reason}
                            </span>
                          ))}
                        </div>
                      </button>
                      {toggleWatchInstrument && (
                        <button
                          type="button"
                          className={`btn-secondary btn-xs opportunity-watch-btn ${isWatched ? "is-watched" : ""}`}
                          data-testid={`opportunity-watch-btn-${entry.instrumentId}`}
                          onClick={() => void toggleWatchInstrument(entry.instrumentId)}
                        >
                          {isWatched ? wt.inWatchlistBadge : wt.addToWatchlistBtn}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {activeView === "watchlist" && (
          <div className="watchlist-subview" data-testid="watchlist-my-view">
            <div className="storage-boundary-banner is-temp" data-testid="watchlist-cache-boundary">
              <span className="storage-boundary-badge is-temp">{wt.viewingCacheBadge}</span>
              <span className="storage-boundary-text">{wt.viewingCacheHint}</span>
            </div>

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

              <div className="watchlist-toolbar-actions">
                {activeWatchlist && openWatchlistAlertComposer && (
                  <button
                    type="button"
                    className="btn-primary btn-xs"
                    data-testid="watchlist-attach-alert-btn"
                    onClick={() =>
                      openWatchlistAlertComposer({
                        target: { kind: "watchlist", watchlistId: activeWatchlist.watchlistId },
                        suggestedName: `${activeWatchlist.name} · ${
                          locale === "zh-CN" ? "清单预警" : "Alert"
                        }`,
                      })
                    }
                  >
                    {wt.attachWatchlistAlertBtn}
                  </button>
                )}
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
                    <strong className="wrap-anywhere">{activeWatchlist.name}</strong>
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
                  const ticker = tickerByInstrument.get(id);
                  const tickerPct = ticker ? formatPct(ticker.priceChangePct24h) : null;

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
                          {ticker && tickerPct && (
                            <span
                              className="watchlist-row-ticker mono-small"
                              data-testid={`watchlist-ticker-${id}`}
                            >
                              {ticker.lastPrice}{" "}
                              <span className={`opportunity-pct is-${tickerPct.tone}`}>
                                {tickerPct.text}
                              </span>
                            </span>
                          )}
                          {contractTag && (
                            <span
                              className={`picker-contract-badge contract-${isPerp ? "perpetual" : "spot"}`}
                            >
                              {contractTag}
                            </span>
                          )}
                          {hasOpenPosition && (
                            <span
                              className="badge badge-ok"
                              data-testid={`watchlist-open-badge-${id}`}
                            >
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
          </div>
        )}

        {activeView === "archive" && (
          <div className="watchlist-subview" data-testid="watchlist-archive-view">
            <div
              className="storage-boundary-banner is-archive"
              data-testid="watchlist-archive-boundary"
            >
              <span className="storage-boundary-badge is-archive">
                {wt.permanentArchiveBadge}
              </span>
              <span className="storage-boundary-text">{wt.permanentArchiveHint}</span>
            </div>

            {isActivePerp && (
              <div className="watchlist-current-bar">
                <div className="watchlist-current-info">
                  <span className="mono-small watchlist-current-symbol">{instrumentId}</span>
                </div>
                <button
                  type="button"
                  className={`btn-xs ${isActivePinned ? "btn-secondary" : "btn-primary"}`}
                  data-testid="archive-toggle-current-btn"
                  onClick={() => void togglePinnedCollector(instrumentId)}
                >
                  {isActivePinned ? wt.unpinActionBtn : wt.archiveCurrentBtn}
                </button>
              </div>
            )}

            {instrumentId && openRoundInstruments.has(instrumentId) && (
              <div className="muted-count">{wt.archiveOpenPosHint}</div>
            )}

            <section className="panel-section archive-section" data-testid="watchlist-pinned-section">
              <div className="section-header">
                <h4>{wt.pinnedSectionTitle(pinnedCollectors.length, MAX_PINNED_COLLECTORS)}</h4>
              </div>
              {pinnedCollectors.length === 0 ? (
                <div className="empty-state" data-testid="watchlist-pinned-empty">
                  {wt.pinnedEmpty}
                </div>
              ) : (
                <div className="micro-popover-chips">
                  {pinnedCollectors.map((id) => (
                    <span
                      key={id}
                      className="pinned-chip"
                      data-testid={`watchlist-pinned-chip-${id}`}
                    >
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
        )}
      </section>
    </div>
  );
}
