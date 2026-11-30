import { useEffect, useMemo, useState } from "react";
import type { ContractType, Instrument } from "@talaria/types";
import { useWorkbench } from "../context/WorkbenchContext.js";

export interface InstrumentPickerModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onOpenDownloadForInstrument?: (instrument: Instrument) => void;
}

type ContractFilter = "ALL" | ContractType;

export function InstrumentPickerModal({
  open,
  onClose,
  onOpenDownloadForInstrument,
}: InstrumentPickerModalProps) {
  const {
    messages: t,
    venues,
    activeVenue,
    instrumentId,
    instruments,
    discoverVenueInstruments,
    selectInstrumentFromVenue,
  } = useWorkbench();

  const [selectedVenue, setSelectedVenue] = useState<string>(activeVenue);
  const [contractFilter, setContractFilter] = useState<ContractFilter>("ALL");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [catalogOnly, setCatalogOnly] = useState<boolean>(false);
  const [markets, setMarkets] = useState<readonly Instrument[]>([]);
  const [loadingMarkets, setLoadingMarkets] = useState<boolean>(false);
  const [syncing, setSyncing] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setSelectedVenue(activeVenue);
      setContractFilter("ALL");
      setSearchQuery("");
      setCatalogOnly(false);
      setLoadError(null);
    }
  }, [open, activeVenue]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const selectedVenueDesc = useMemo(
    () => venues.find((v) => v.venue === selectedVenue) ?? venues[0] ?? null,
    [venues, selectedVenue],
  );

  useEffect(() => {
    if (!open || !selectedVenueDesc || selectedVenueDesc.status !== "ACTIVE") {
      setMarkets([]);
      return;
    }
    let cancelled = false;
    setLoadingMarkets(true);
    setLoadError(null);
    void discoverVenueInstruments(selectedVenueDesc.venue)
      .then((list) => {
        if (!cancelled) {
          setMarkets(list);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setLoadError(error instanceof Error ? error.message : String(error));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingMarkets(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, selectedVenueDesc, discoverVenueInstruments]);

  const catalogIds = useMemo(
    () => new Set(instruments.map((i) => i.instrumentId)),
    [instruments],
  );

  const perpCount = useMemo(
    () => markets.filter((m) => m.contractType === "perpetual").length,
    [markets],
  );
  const spotCount = useMemo(
    () => markets.filter((m) => m.contractType === "spot").length,
    [markets],
  );

  const visibleMarkets = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return markets.filter((inst) => {
      if (contractFilter !== "ALL" && inst.contractType !== contractFilter) {
        return false;
      }
      if (catalogOnly && !catalogIds.has(inst.instrumentId)) {
        return false;
      }
      if (!q) return true;
      return (
        inst.instrumentId.toLowerCase().includes(q) ||
        inst.symbol.toLowerCase().includes(q) ||
        inst.baseAsset.toLowerCase().includes(q) ||
        inst.quoteAsset.toLowerCase().includes(q)
      );
    });
  }, [markets, contractFilter, catalogOnly, catalogIds, searchQuery]);

  if (!open) {
    return null;
  }

  const handleSync = async () => {
    if (!selectedVenueDesc || selectedVenueDesc.status !== "ACTIVE") return;
    setSyncing(true);
    setLoadError(null);
    try {
      const refreshed = await discoverVenueInstruments(selectedVenueDesc.venue, { refresh: true });
      setMarkets(refreshed);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error));
    } finally {
      setSyncing(false);
    }
  };

  const handleSelectInstrument = async (inst: Instrument) => {
    await selectInstrumentFromVenue(inst.venue, inst.instrumentId);
    onClose();
  };

  return (
    <div
      className="picker-backdrop"
      data-testid="instrument-picker-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className="picker-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t.pickerDialogTitle}
        data-testid="instrument-picker-dialog"
      >
        <div className="picker-dialog-header">
          <h3>{t.pickerDialogTitle}</h3>
          <button
            type="button"
            className="btn-secondary btn-xs"
            onClick={onClose}
          >
            {t.closeBtn}
          </button>
        </div>

        <div className="picker-body">
          <aside className="picker-venue-sidebar" aria-label={t.pickerExchangeHeading}>
            <div className="picker-sidebar-heading">{t.pickerExchangeHeading}</div>
            <div className="picker-venue-list">
              {venues.map((v) => {
                const isSelected = v.venue === selectedVenue;
                const isActive = v.status === "ACTIVE";
                return (
                  <button
                    key={v.venue}
                    type="button"
                    data-testid={`venue-option-${v.venue}`}
                    className={`picker-venue-item ${isSelected ? "is-selected" : ""}`}
                    onClick={() => setSelectedVenue(v.venue)}
                  >
                    <span className="picker-venue-name">
                      {v.displayName}
                    </span>
                    <span
                      className={`picker-status-badge ${isActive ? "is-active-venue" : "is-reserved-venue"}`}
                    >
                      {isActive ? t.venueActiveBadge : t.venueReservedBadge}
                    </span>
                  </button>
                );
              })}
            </div>
          </aside>

          <section className="picker-markets-pane" aria-label={t.pickerMarketsHeading}>
            {selectedVenueDesc && selectedVenueDesc.status === "RESERVED" ? (
              <div className="picker-reserved-state" data-testid="reserved-venue-notice">
                <p>{t.reservedVenueNotice(selectedVenueDesc.displayName)}</p>
                <button
                  type="button"
                  className="btn-primary btn-xs"
                  onClick={() => setSelectedVenue("okx")}
                >
                  {t.switchToOkxBtn}
                </button>
              </div>
            ) : (
              <>
                <div className="picker-toolbar">
                  <input
                    type="search"
                    className="compact-input picker-search-input"
                    data-testid="instrument-search-input"
                    placeholder={t.searchMarketsPlaceholder}
                    aria-label={t.searchMarketsPlaceholder}
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn-secondary btn-xs"
                    data-testid="sync-venue-markets-btn"
                    disabled={syncing}
                    onClick={() => void handleSync()}
                  >
                    {syncing ? t.syncingMarketsBtn : t.syncMarketsBtn}
                  </button>
                </div>

                <div className="picker-filter-row">
                  <button
                    type="button"
                    data-testid="contract-filter-all"
                    className={`filter-chip ${contractFilter === "ALL" ? "is-active" : ""}`}
                    onClick={() => setContractFilter("ALL")}
                  >
                    {t.contractFilterAll(markets.length)}
                  </button>
                  <button
                    type="button"
                    data-testid="contract-filter-perpetual"
                    className={`filter-chip ${contractFilter === "perpetual" ? "is-active" : ""}`}
                    onClick={() => setContractFilter("perpetual")}
                  >
                    {t.contractFilterPerpetual(perpCount)}
                  </button>
                  <button
                    type="button"
                    data-testid="contract-filter-spot"
                    className={`filter-chip ${contractFilter === "spot" ? "is-active" : ""}`}
                    onClick={() => setContractFilter("spot")}
                  >
                    {t.contractFilterSpot(spotCount)}
                  </button>
                  <button
                    type="button"
                    data-testid="catalog-only-filter"
                    className={`filter-chip ${catalogOnly ? "is-active" : ""}`}
                    onClick={() => setCatalogOnly((prev) => !prev)}
                  >
                    {t.filterCatalogOnly(markets.filter((m) => catalogIds.has(m.instrumentId)).length)}
                  </button>
                </div>

                {loadError && <div className="form-error">{loadError}</div>}

                <div className="picker-market-list" data-testid="picker-market-list">
                  {loadingMarkets && markets.length === 0 ? (
                    <div className="empty-state">{t.syncingMarketsBtn}</div>
                  ) : visibleMarkets.length === 0 ? (
                    <div className="empty-state">{t.emptyMarketsMatch}</div>
                  ) : (
                    visibleMarkets.map((inst) => {
                      const isCurrent = inst.instrumentId === instrumentId;
                      const inCatalog = catalogIds.has(inst.instrumentId);
                      return (
                        <div
                          key={inst.instrumentId}
                          className={`picker-market-row-wrap ${isCurrent ? "is-current" : ""}`}
                        >
                          <button
                            type="button"
                            data-testid={`market-row-${inst.instrumentId}`}
                            className={`picker-market-row ${isCurrent ? "is-current" : ""}`}
                            onClick={() => void handleSelectInstrument(inst)}
                          >
                            <div className="picker-market-main">
                              <span className="picker-market-id">
                                {inst.baseAsset}/{inst.quoteAsset}
                              </span>
                              <span className={`contract-badge contract-${inst.contractType}`}>
                                {t.contractTypes[inst.contractType]}
                              </span>
                              <span className="picker-market-symbol">{inst.instrumentId}</span>
                            </div>
                            <div className="picker-market-meta">
                              <span className="mono-small">
                                {t.tickAndStepMeta(inst.priceTick, inst.qtyStep)}
                              </span>
                              {isCurrent ? (
                                <span className="kind-badge picker-current-badge">
                                  {t.currentInstrumentBadge}
                                </span>
                              ) : inCatalog ? (
                                <span className="kind-badge">{t.inCatalogBadge}</span>
                              ) : (
                                <span className="picker-select-action">
                                  {t.selectInstrumentBtn}
                                </span>
                              )}
                            </div>
                          </button>
                          {onOpenDownloadForInstrument && (
                            <button
                              type="button"
                              className="btn-secondary btn-xs picker-quick-dl-btn"
                              data-testid={`quick-download-${inst.instrumentId}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                onClose();
                                onOpenDownloadForInstrument(inst);
                              }}
                            >
                              {t.quickDownloadBtn}
                            </button>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
