import { useEffect, useMemo, useRef, useState } from "react";
import {
  TIMEFRAMES,
  resolveDownloadJobSource,
  type DerivativeCoverageSummary,
  type DownloadJob,
  type DownloadRangePreset,
  type Instrument,
  type Timeframe,
  type VenueDerivativeKindCapability,
} from "@talaria/types";
import { useWorkbench } from "../context/WorkbenchContext.js";
import type { WorkbenchMessages } from "../lib/i18n.js";

export interface DataDownloadsModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly preselectedInstrument?: Instrument | null;
}

const RANGE_PRESETS: readonly DownloadRangePreset[] = ["7d", "30d", "90d", "1y", "all"];
const MAX_COMBOBOX_OPTIONS = 80;
const COMMON_DOWNLOAD_TIMEFRAMES: readonly Timeframe[] = [
  "1m",
  "5m",
  "15m",
  "1h",
  "4h",
  "1d",
  "1w",
  "1M",
];

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(2)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function formatDateYmd(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function formatDerivativeMetaRules(
  cap: VenueDerivativeKindCapability,
  t: WorkbenchMessages,
): string {
  const maxPts = cap.granularities.find((g) => g.maxPoints !== undefined)?.maxPoints;
  const extras: string[] = [];
  if (cap.earliestHistoryTs !== undefined) {
    extras.push(t.venueCapabilitySince(formatDateYmd(cap.earliestHistoryTs)));
  } else if (
    cap.maxLookbackDays !== undefined &&
    cap.granularities.length <= 1 &&
    cap.granularities[0]?.maxLookbackDays === undefined
  ) {
    extras.push(t.venueCapabilityLookbackDays(cap.maxLookbackDays));
  }
  if (maxPts !== undefined) {
    extras.push(t.venueCapabilityMaxPoints(maxPts));
  }
  return extras.join(" · ");
}

function formatCoverageLimitHint(
  cov: DerivativeCoverageSummary,
  t: WorkbenchMessages,
): string | null {
  const parts: string[] = [];
  if (cov.venueEarliestHistoryTs !== undefined) {
    parts.push(t.venueCapabilitySince(formatDateYmd(cov.venueEarliestHistoryTs)));
  }
  if (cov.venueMaxLookbackDays !== undefined) {
    parts.push(t.venueCapabilityLookbackDays(cov.venueMaxLookbackDays));
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function DataDownloadsModal({
  open,
  onClose,
  preselectedInstrument,
}: DataDownloadsModalProps) {
  const {
    messages: t,
    venues,
    venueCapabilities,
    activeVenue,
    activeInstrument,
    downloadJobs,
    localDatasets,
    viewingCacheStats,
    refreshLocalDatasets,
    syncLocalDatasets,
    refreshViewingCacheStats,
    clearViewingCache,
    deleteArchivedDataset,
    discoverVenueInstruments,
    enqueueDownloadJob,
    controlDownloadJob,
  } = useWorkbench();

  const activeVenues = useMemo(
    () => venues.filter((v) => v.status === "ACTIVE"),
    [venues],
  );

  const [selectedVenue, setSelectedVenue] = useState<string>(
    preselectedInstrument?.venue ?? activeVenue ?? "binance",
  );
  const [markets, setMarkets] = useState<readonly Instrument[]>([]);
  const [selectedInstrumentId, setSelectedInstrumentId] = useState<string>(
    preselectedInstrument?.instrumentId ?? activeInstrument?.instrumentId ?? "BINANCE:BTC-USDT-PERP",
  );
  const [rangePreset, setRangePreset] = useState<DownloadRangePreset>("30d");
  const [selectedTimeframes, setSelectedTimeframes] = useState<readonly Timeframe[]>([
    "1m",
    "15m",
    "1h",
  ]);
  const [includeDerivatives, setIncludeDerivatives] = useState<boolean>(true);
  const [syncDerivWithBars, setSyncDerivWithBars] = useState<boolean>(true);
  const [customDerivGranularities, setCustomDerivGranularities] = useState<readonly string[]>([
    "1m",
    "15m",
    "1h",
  ]);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [syncTarget, setSyncTarget] = useState<string | null>(null);
  const [syncFeedback, setSyncFeedback] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [confirmClearCache, setConfirmClearCache] = useState<boolean>(false);
  const [clearingCache, setClearingCache] = useState<boolean>(false);
  const [cacheFeedback, setCacheFeedback] = useState<string | null>(null);
  const [cacheError, setCacheError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [instrumentQuery, setInstrumentQuery] = useState<string>("");
  const [instrumentDropdownOpen, setInstrumentDropdownOpen] = useState<boolean>(false);
  const [highlightedIndex, setHighlightedIndex] = useState<number>(0);
  const [syncingMarkets, setSyncingMarkets] = useState<boolean>(false);
  const [datasetExpandOverrides, setDatasetExpandOverrides] = useState<Record<string, boolean>>({});
  const [datasetDetailTabs, setDatasetDetailTabs] = useState<
    Record<string, "all" | "bars" | "deriv">
  >({});

  const instrumentComboboxRef = useRef<HTMLDivElement | null>(null);
  const instrumentInputRef = useRef<HTMLInputElement | null>(null);
  const selectedInstrumentIdRef = useRef<string>(selectedInstrumentId);
  selectedInstrumentIdRef.current = selectedInstrumentId;

  useEffect(() => {
    if (!open) return;
    setSyncTarget(null);
    setSyncFeedback(null);
    setSyncError(null);
    setConfirmClearCache(false);
    setCacheFeedback(null);
    setCacheError(null);
    setConfirmDeleteId(null);
    setInstrumentQuery("");
    setInstrumentDropdownOpen(false);
    setHighlightedIndex(0);
    setSyncingMarkets(false);
    setDatasetExpandOverrides({});
    setDatasetDetailTabs({});
    void refreshLocalDatasets?.();
    void refreshViewingCacheStats?.();
  }, [open, refreshLocalDatasets, refreshViewingCacheStats]);

  useEffect(() => {
    if (!open) return;
    const targetVenue =
      preselectedInstrument?.venue ??
      activeInstrument?.venue ??
      activeVenue ??
      activeVenues[0]?.venue ??
      "binance";
    setSelectedVenue(targetVenue);
    const targetInstId =
      preselectedInstrument?.instrumentId ??
      activeInstrument?.instrumentId ??
      (targetVenue === "okx" ? "OKX:BTC-USDT-PERP" : "BINANCE:BTC-USDT-PERP");
    setSelectedInstrumentId(targetInstId);
    const targetType = preselectedInstrument?.contractType ?? activeInstrument?.contractType;
    setIncludeDerivatives(targetType !== "spot");
    setSyncDerivWithBars(true);
    setFormError(null);
  }, [open, preselectedInstrument, activeInstrument, activeVenue, activeVenues]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (instrumentDropdownOpen) {
          setInstrumentDropdownOpen(false);
          setInstrumentQuery("");
          return;
        }
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose, instrumentDropdownOpen]);

  useEffect(() => {
    if (!open || !instrumentDropdownOpen) return;
    const onMouseDown = (event: MouseEvent) => {
      if (
        instrumentComboboxRef.current &&
        !instrumentComboboxRef.current.contains(event.target as Node)
      ) {
        setInstrumentDropdownOpen(false);
        setInstrumentQuery("");
      }
    };
    window.addEventListener("mousedown", onMouseDown);
    return () => window.removeEventListener("mousedown", onMouseDown);
  }, [open, instrumentDropdownOpen]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void discoverVenueInstruments(selectedVenue)
      .then((list) => {
        if (cancelled) return;
        setMarkets(list);
        if (
          list.length > 0 &&
          !list.some((m) => m.instrumentId === selectedInstrumentIdRef.current)
        ) {
          const fallback =
            list.find((m) => m.baseAsset === "BTC" && m.contractType === "perpetual") ?? list[0]!;
          setSelectedInstrumentId(fallback.instrumentId);
          setIncludeDerivatives(fallback.contractType !== "spot");
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setFormError(error instanceof Error ? error.message : String(error));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, selectedVenue, discoverVenueInstruments]);

  const filteredMarkets = useMemo(() => {
    const rawQuery = instrumentQuery.trim().toLowerCase();
    if (!rawQuery) {
      return markets;
    }
    const tokens = rawQuery.split(/\s+/).filter(Boolean);
    const matched = markets.filter((inst) => {
      const contractLabel = t.contractTypes[inst.contractType].toLowerCase();
      const haystack = [
        inst.instrumentId.toLowerCase(),
        inst.symbol.toLowerCase(),
        inst.baseAsset.toLowerCase(),
        inst.quoteAsset.toLowerCase(),
        inst.contractType.toLowerCase(),
        contractLabel,
      ];
      return tokens.every((tok) => haystack.some((field) => field.includes(tok)));
    });

    const rank = (inst: Instrument): number => {
      const base = inst.baseAsset.toLowerCase();
      const id = inst.instrumentId.toLowerCase();
      const sym = inst.symbol.toLowerCase();
      if (base === rawQuery) return 0;
      if (base.startsWith(rawQuery)) return 1;
      if (id.startsWith(rawQuery) || sym.startsWith(rawQuery)) return 2;
      return 3;
    };

    return matched
      .map((inst, index) => ({ inst, index, score: rank(inst) }))
      .sort((a, b) => a.score - b.score || a.index - b.index)
      .map((entry) => entry.inst);
  }, [markets, instrumentQuery, t]);

  const visibleMarkets = useMemo(
    () => filteredMarkets.slice(0, MAX_COMBOBOX_OPTIONS),
    [filteredMarkets],
  );

  const currentMarket = useMemo(
    () => markets.find((m) => m.instrumentId === selectedInstrumentId) ?? null,
    [markets, selectedInstrumentId],
  );
  const selectedInstrumentDisplay = currentMarket
    ? `${currentMarket.instrumentId} (${t.contractTypes[currentMarket.contractType]})`
    : selectedInstrumentId;
  const isSpot = currentMarket?.contractType === "spot" || selectedInstrumentId.endsWith("-SPOT");
  const selectedVenueCapability = useMemo(
    () => venueCapabilities.find((c) => c.venue === selectedVenue) ?? null,
    [venueCapabilities, selectedVenue],
  );
  const availableTimeframes = useMemo<readonly Timeframe[]>(
    () =>
      selectedVenueCapability && selectedVenueCapability.bars.supportedTimeframes.length > 0
        ? selectedVenueCapability.bars.supportedTimeframes
        : TIMEFRAMES,
    [selectedVenueCapability],
  );

  useEffect(() => {
    setSelectedTimeframes((prev) => {
      const supported = new Set(availableTimeframes);
      const retained = prev.filter((tf) => supported.has(tf));
      if (retained.length > 0) {
        return retained.length === prev.length ? prev : retained;
      }
      const defaults = (["1m", "15m", "1h"] as readonly Timeframe[]).filter((tf) =>
        supported.has(tf),
      );
      if (defaults.length > 0) {
        return defaults;
      }
      return availableTimeframes.length > 0 ? [availableTimeframes[0]!] : prev;
    });
  }, [availableTimeframes]);

  const availableDerivGranularities = useMemo<readonly string[]>(() => {
    if (!selectedVenueCapability) {
      return availableTimeframes;
    }
    const present = new Set<string>();
    for (const d of selectedVenueCapability.derivatives) {
      if (!d.downloadable || d.tier === "UNAVAILABLE") continue;
      for (const g of d.granularities) {
        if (g.granularity !== "settlement") {
          present.add(g.granularity);
        }
      }
    }
    if (present.size === 0) {
      return availableTimeframes;
    }
    const ordered: string[] = TIMEFRAMES.filter((tf) => present.has(tf));
    for (const g of present) {
      if (!ordered.includes(g)) {
        ordered.push(g);
      }
    }
    return ordered;
  }, [selectedVenueCapability, availableTimeframes]);

  const selectedDerivGranularities = useMemo<readonly string[]>(() => {
    const allowed = new Set(availableDerivGranularities);
    if (syncDerivWithBars) {
      const matched = selectedTimeframes.filter((tf) => allowed.has(tf));
      if (matched.length > 0) {
        return matched;
      }
      return availableDerivGranularities.includes("5m")
        ? ["5m"]
        : availableDerivGranularities.length > 0
          ? [availableDerivGranularities[0]!]
          : [];
    }
    const retained = customDerivGranularities.filter((g) => allowed.has(g));
    if (retained.length > 0) {
      return retained;
    }
    return availableDerivGranularities.includes("5m")
      ? ["5m"]
      : availableDerivGranularities.length > 0
        ? [availableDerivGranularities[0]!]
        : [];
  }, [syncDerivWithBars, selectedTimeframes, customDerivGranularities, availableDerivGranularities]);

  const totalArchivedBytes = localDatasets.reduce((sum, ds) => sum + ds.bytesOnDisk, 0);
  const activeDownloadJobCount = downloadJobs.filter(
    (j) => j.state === "RUNNING" || j.state === "QUEUED",
  ).length;

  if (!open) {
    return null;
  }

  const toggleTimeframe = (tf: Timeframe) => {
    setSelectedTimeframes((prev) => {
      if (prev.includes(tf)) {
        return prev.length > 1 ? prev.filter((item) => item !== tf) : prev;
      }
      return [...prev, tf];
    });
  };

  const toggleDerivGranularity = (gran: string) => {
    if (!availableDerivGranularities.includes(gran)) {
      return;
    }
    const base = syncDerivWithBars ? selectedDerivGranularities : customDerivGranularities;
    const next = base.includes(gran)
      ? base.length > 1
        ? base.filter((item) => item !== gran)
        : base
      : [...base, gran];
    setSyncDerivWithBars(false);
    setCustomDerivGranularities(next);
  };

  const openInstrumentDropdown = () => {
    setInstrumentQuery("");
    setInstrumentDropdownOpen(true);
    const currentIdx = markets.findIndex((m) => m.instrumentId === selectedInstrumentId);
    setHighlightedIndex(currentIdx >= 0 && currentIdx < MAX_COMBOBOX_OPTIONS ? currentIdx : 0);
  };

  const handleSelectMarket = (inst: Instrument) => {
    setSelectedInstrumentId(inst.instrumentId);
    setIncludeDerivatives(inst.contractType !== "spot");
    setInstrumentDropdownOpen(false);
    setInstrumentQuery("");
  };

  const handleSyncMarkets = async () => {
    setSyncingMarkets(true);
    setFormError(null);
    try {
      const refreshed = await discoverVenueInstruments(selectedVenue, { refresh: true });
      setMarkets(refreshed);
      if (
        refreshed.length > 0 &&
        !refreshed.some((m) => m.instrumentId === selectedInstrumentIdRef.current)
      ) {
        const fallback =
          refreshed.find((m) => m.baseAsset === "BTC" && m.contractType === "perpetual") ??
          refreshed[0]!;
        setSelectedInstrumentId(fallback.instrumentId);
        setIncludeDerivatives(fallback.contractType !== "spot");
      }
    } catch (error) {
      setFormError(error instanceof Error ? error.message : String(error));
    } finally {
      setSyncingMarkets(false);
    }
  };

  const handleSubmit = async () => {
    setFormError(null);
    setSubmitting(true);
    try {
      const derivGrans =
        isSpot || !includeDerivatives
          ? undefined
          : Array.from(new Set(["settlement", ...selectedDerivGranularities]));
      await enqueueDownloadJob({
        instrumentId: selectedInstrumentId,
        timeframes: [...selectedTimeframes],
        rangePreset,
        includeDerivatives: isSpot ? false : includeDerivatives,
        ...(derivGrans ? { derivativeGranularities: derivGrans } : {}),
      });
    } catch (error) {
      setFormError(error instanceof Error ? error.message : String(error));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSync = async (targetInstrumentId?: string) => {
    if (!syncLocalDatasets) return;
    setSyncError(null);
    setSyncFeedback(null);
    setSyncTarget(targetInstrumentId ?? "__ALL__");
    try {
      const result = await syncLocalDatasets(targetInstrumentId);
      setSyncFeedback(
        t.syncFeedbackBanner(result.enqueuedJobs.length, result.skippedUpToDate),
      );
    } catch (error) {
      setSyncError(error instanceof Error ? error.message : String(error));
    } finally {
      setSyncTarget(null);
    }
  };

  const handleClearViewingCache = async () => {
    if (!clearViewingCache) return;
    setCacheError(null);
    setCacheFeedback(null);
    setClearingCache(true);
    try {
      const res = await clearViewingCache();
      setConfirmClearCache(false);
      setCacheFeedback(
        t.viewingCacheClearedBanner(res.clearedRowCount, res.clearedInstrumentIds.length),
      );
    } catch (error) {
      setCacheError(error instanceof Error ? error.message : String(error));
    } finally {
      setClearingCache(false);
    }
  };

  const handleDeleteArchivedDataset = async (targetInstrumentId: string) => {
    if (!deleteArchivedDataset) return;
    setSyncError(null);
    setSyncFeedback(null);
    setDeletingId(targetInstrumentId);
    try {
      const res = await deleteArchivedDataset(targetInstrumentId);
      setConfirmDeleteId(null);
      setSyncFeedback(
        t.datasetDeletedBanner(targetInstrumentId, formatBytes(res.freedBytesOnDisk)),
      );
    } catch (error) {
      setSyncError(error instanceof Error ? error.message : String(error));
    } finally {
      setDeletingId(null);
    }
  };

  const renderJobActions = (job: DownloadJob) => {
    const canPause = job.state === "RUNNING" || job.state === "QUEUED";
    const canResume = job.state === "PAUSED" || job.state === "FAILED";
    const canCancel = job.state === "RUNNING" || job.state === "QUEUED" || job.state === "PAUSED";
    return (
      <div className="download-job-actions">
        {canPause && (
          <button
            type="button"
            className="btn-secondary btn-xs"
            data-testid={`pause-job-${job.jobId}`}
            onClick={() => void controlDownloadJob(job.jobId, "pause")}
          >
            {t.pauseJobBtn}
          </button>
        )}
        {canResume && (
          <button
            type="button"
            className="btn-primary btn-xs"
            data-testid={`resume-job-${job.jobId}`}
            onClick={() => void controlDownloadJob(job.jobId, "resume")}
          >
            {t.resumeJobBtn}
          </button>
        )}
        {canCancel && (
          <button
            type="button"
            className="btn-danger-outline btn-xs"
            data-testid={`cancel-job-${job.jobId}`}
            onClick={() => void controlDownloadJob(job.jobId, "cancel")}
          >
            {t.cancelJobBtn}
          </button>
        )}
      </div>
    );
  };

  const renderNewDownloadPane = () => (
    <div className="downloads-pane-section">
      <div className="section-header downloads-pane-heading">
        <h4>{t.newDownloadHeading}</h4>
      </div>
      <div className="downloads-form-card">
        <div className="downloads-form-grid">
          <label className="downloads-field">
            <span>{t.downloadVenueLabel}</span>
            <select
              className="compact-input"
              data-testid="download-venue-select"
              value={selectedVenue}
              onChange={(e) => {
                setSelectedVenue(e.target.value);
                setInstrumentQuery("");
                setInstrumentDropdownOpen(false);
                setHighlightedIndex(0);
              }}
            >
              {(activeVenues.length > 0
                ? activeVenues
                : [
                    { venue: "binance", displayName: "Binance" },
                    { venue: "okx", displayName: "OKX" },
                  ]
              ).map((v) => (
                <option key={v.venue} value={v.venue}>
                  {v.displayName}
                </option>
              ))}
            </select>
          </label>

          <div className="downloads-field">
            <div className="downloads-field-header">
              <label htmlFor="download-instrument-input">{t.downloadInstrumentLabel}</label>
              <button
                type="button"
                className="downloads-tf-quick-btn"
                data-testid="download-sync-markets-btn"
                disabled={syncingMarkets}
                onClick={() => void handleSyncMarkets()}
              >
                {syncingMarkets ? t.syncingMarketsBtn : t.syncMarketsBtn}
              </button>
            </div>
            <div className="downloads-combobox" ref={instrumentComboboxRef}>
              <div className="downloads-combobox-input-wrap">
                <input
                  id="download-instrument-input"
                  ref={instrumentInputRef}
                  type="text"
                  role="combobox"
                  aria-expanded={instrumentDropdownOpen}
                  aria-controls="download-instrument-listbox"
                  aria-autocomplete="list"
                  aria-activedescendant={
                    instrumentDropdownOpen && visibleMarkets[highlightedIndex]
                      ? `download-instrument-option-${visibleMarkets[highlightedIndex]!.instrumentId}`
                      : undefined
                  }
                  className="compact-input downloads-combobox-input"
                  data-testid="download-instrument-input"
                  placeholder={t.searchMarketsPlaceholder}
                  value={instrumentDropdownOpen ? instrumentQuery : selectedInstrumentDisplay}
                  onFocus={() => openInstrumentDropdown()}
                  onClick={() => {
                    if (!instrumentDropdownOpen) {
                      openInstrumentDropdown();
                    }
                  }}
                  onChange={(e) => {
                    setInstrumentQuery(e.target.value);
                    setInstrumentDropdownOpen(true);
                    setHighlightedIndex(0);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "ArrowDown") {
                      e.preventDefault();
                      if (!instrumentDropdownOpen) {
                        openInstrumentDropdown();
                      } else {
                        setHighlightedIndex((prev) =>
                          visibleMarkets.length === 0
                            ? 0
                            : Math.min(prev + 1, visibleMarkets.length - 1),
                        );
                      }
                    } else if (e.key === "ArrowUp") {
                      e.preventDefault();
                      if (instrumentDropdownOpen) {
                        setHighlightedIndex((prev) => Math.max(prev - 1, 0));
                      }
                    } else if (e.key === "Enter") {
                      if (instrumentDropdownOpen && visibleMarkets[highlightedIndex]) {
                        e.preventDefault();
                        handleSelectMarket(visibleMarkets[highlightedIndex]!);
                      }
                    } else if (e.key === "Escape") {
                      if (instrumentDropdownOpen) {
                        e.preventDefault();
                        e.stopPropagation();
                        setInstrumentDropdownOpen(false);
                        setInstrumentQuery("");
                      }
                    }
                  }}
                />
                <button
                  type="button"
                  className="downloads-combobox-toggle"
                  data-testid="download-instrument-toggle"
                  tabIndex={-1}
                  aria-label={t.downloadInstrumentLabel}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    if (instrumentDropdownOpen && instrumentQuery.length > 0) {
                      setInstrumentQuery("");
                      setHighlightedIndex(0);
                      instrumentInputRef.current?.focus();
                    } else if (instrumentDropdownOpen) {
                      setInstrumentDropdownOpen(false);
                    } else {
                      openInstrumentDropdown();
                      instrumentInputRef.current?.focus();
                    }
                  }}
                >
                  {instrumentDropdownOpen && instrumentQuery.length > 0 ? "✕" : "▾"}
                </button>
              </div>

              {instrumentDropdownOpen && (
                <div
                  id="download-instrument-listbox"
                  role="listbox"
                  className="downloads-combobox-menu"
                  data-testid="download-instrument-listbox"
                >
                  {visibleMarkets.length === 0 ? (
                    <div className="downloads-combobox-empty">{t.emptyMarketsMatch}</div>
                  ) : (
                    visibleMarkets.map((inst, idx) => {
                      const isSelected = inst.instrumentId === selectedInstrumentId;
                      const isHighlighted = idx === highlightedIndex;
                      return (
                        <button
                          key={inst.instrumentId}
                          id={`download-instrument-option-${inst.instrumentId}`}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          data-testid={`download-instrument-option-${inst.instrumentId}`}
                          className={`downloads-combobox-option ${isSelected ? "is-selected" : ""} ${isHighlighted ? "is-highlighted" : ""}`}
                          onMouseDown={(e) => e.preventDefault()}
                          onMouseEnter={() => setHighlightedIndex(idx)}
                          onClick={() => handleSelectMarket(inst)}
                        >
                          <span className="downloads-combobox-id">{inst.instrumentId}</span>
                          <span className={`contract-badge contract-${inst.contractType}`}>
                            {t.contractTypes[inst.contractType]}
                          </span>
                        </button>
                      );
                    })
                  )}
                  {filteredMarkets.length > visibleMarkets.length && (
                    <div className="downloads-combobox-footer">
                      {t.downloadInstrumentTruncatedHint(
                        visibleMarkets.length,
                        filteredMarkets.length,
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="downloads-field-row">
          <span className="downloads-field-label">{t.downloadRangeLabel}</span>
          <div className="chip-row">
            {RANGE_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                data-testid={`download-preset-${preset}`}
                className={`filter-chip ${rangePreset === preset ? "is-active" : ""}`}
                onClick={() => setRangePreset(preset)}
              >
                {t.downloadRangePresets[preset]}
              </button>
            ))}
          </div>
        </div>

        <div className="downloads-field-row">
          <div className="downloads-field-header">
            <span className="downloads-field-label">{t.downloadTimeframesLabel}</span>
            <div className="downloads-tf-quick-actions">
              <button
                type="button"
                className="downloads-tf-quick-btn"
                data-testid="download-tf-preset-common"
                onClick={() => {
                  const supported = new Set(availableTimeframes);
                  const next = COMMON_DOWNLOAD_TIMEFRAMES.filter((tf) => supported.has(tf));
                  if (next.length > 0) setSelectedTimeframes(next);
                }}
              >
                {t.downloadTimeframesCommonBtn}
              </button>
              <button
                type="button"
                className="downloads-tf-quick-btn"
                data-testid="download-tf-preset-all"
                onClick={() => setSelectedTimeframes([...availableTimeframes])}
              >
                {t.downloadTimeframesAllBtn}
              </button>
            </div>
          </div>
          <div className="chip-row">
            {availableTimeframes.map((tf) => (
              <button
                key={tf}
                type="button"
                data-testid={`download-tf-${tf}`}
                className={`filter-chip ${selectedTimeframes.includes(tf) ? "is-active" : ""}`}
                onClick={() => toggleTimeframe(tf)}
              >
                {tf}
              </button>
            ))}
          </div>
        </div>

        <label className="downloads-deriv-toggle">
          <input
            type="checkbox"
            data-testid="download-include-derivatives"
            disabled={isSpot}
            checked={!isSpot && includeDerivatives}
            onChange={(e) => setIncludeDerivatives(e.target.checked)}
          />
          <span>{t.downloadIncludeDerivativesLabel}</span>
        </label>

        {!isSpot && includeDerivatives && (
          <div className="downloads-field-row" data-testid="download-deriv-granularities-section">
            <div className="downloads-field-header">
              <span className="downloads-field-label">{t.downloadDerivGranularitiesLabel}</span>
              <div className="downloads-tf-quick-actions">
                <button
                  type="button"
                  className={`downloads-tf-quick-btn ${syncDerivWithBars ? "is-active" : ""}`}
                  data-testid="download-deriv-preset-match"
                  onClick={() => setSyncDerivWithBars(true)}
                >
                  {t.downloadDerivMatchBarsBtn}
                </button>
                <button
                  type="button"
                  className="downloads-tf-quick-btn"
                  data-testid="download-deriv-preset-all"
                  onClick={() => {
                    setSyncDerivWithBars(false);
                    setCustomDerivGranularities([...availableDerivGranularities]);
                  }}
                >
                  {t.downloadDerivAllBtn}
                </button>
              </div>
            </div>
            <div className="chip-row">
              {availableDerivGranularities.map((gran) => (
                <button
                  key={gran}
                  type="button"
                  data-testid={`download-deriv-tf-${gran}`}
                  className={`filter-chip ${selectedDerivGranularities.includes(gran) ? "is-active" : ""}`}
                  onClick={() => toggleDerivGranularity(gran)}
                >
                  {gran}
                </button>
              ))}
            </div>
            <div className="downloads-hint">{t.downloadDerivGranularitiesHint}</div>
          </div>
        )}

        {selectedVenueCapability ? (
          <details className="venue-capability-card" data-testid="venue-capability-card">
            <summary className="venue-capability-header venue-capability-summary">
              <span className="venue-capability-summary-title">
                <span className="venue-capability-chevron" aria-hidden="true">
                  ▸
                </span>
                <strong>
                  {t.venueCapabilityHeading} · {selectedVenueCapability.displayName}
                </strong>
              </span>
              <span
                className={`venue-cap-badge ${selectedVenueCapability.bars.supportsTakerBuyInBars ? "is-full" : "is-bounded"}`}
              >
                {selectedVenueCapability.bars.supportsTakerBuyInBars
                  ? t.venueCapabilityTakerBuyYes
                  : t.venueCapabilityTakerBuyNo}
              </span>
            </summary>

            <div className="venue-capability-content">
              <div className="venue-capability-bars">
                <span className="venue-cap-label">{t.venueCapabilityBarsLabel}:</span>
                <span className="venue-cap-value">
                  {selectedVenueCapability.bars.supportedTimeframes.join(", ")}
                  {isSpot
                    ? selectedVenueCapability.bars.earliestSpotHistoryTs !== undefined
                      ? ` · ${t.venueCapabilitySince(formatDateYmd(selectedVenueCapability.bars.earliestSpotHistoryTs))}`
                      : ""
                    : selectedVenueCapability.bars.earliestPerpHistoryTs !== undefined
                      ? ` · ${t.venueCapabilitySince(formatDateYmd(selectedVenueCapability.bars.earliestPerpHistoryTs))}`
                      : ""}
                </span>
              </div>

              {isSpot ? (
                <div className="downloads-hint">{t.venueCapabilitySpotOnlyNote}</div>
              ) : (
                <div
                  className={`venue-capability-deriv-section ${!includeDerivatives ? "is-excluded" : ""}`}
                >
                  <div className="venue-cap-section-title">
                    {t.venueCapabilityDerivativesLabel}
                    {!includeDerivatives && (
                      <span className="venue-cap-excluded-note">
                        {" "}
                        {t.venueCapabilityDerivativesSkippedNote}
                      </span>
                    )}
                  </div>
                  <div className="venue-capability-deriv-grid">
                    {selectedVenueCapability.derivatives.map((derivCap) => {
                      const metaLine = formatDerivativeMetaRules(derivCap, t);
                      return (
                        <div
                          key={derivCap.kind}
                          className={`venue-cap-deriv-item tier-${derivCap.tier.toLowerCase()}`}
                          data-testid={`venue-cap-deriv-${derivCap.kind}`}
                        >
                          <div className="venue-cap-deriv-top">
                            <span className="venue-cap-deriv-name">
                              {t.derivativeKindLabels[derivCap.kind]}
                            </span>
                            <span
                              className={`venue-cap-tier-badge tier-${derivCap.tier.toLowerCase()}`}
                            >
                              {t.venueCapabilityTiers[derivCap.tier]}
                            </span>
                          </div>
                          {derivCap.granularities.length > 0 && (
                            <div
                              className="venue-cap-gran-chips"
                              data-testid={`venue-cap-gran-${derivCap.kind}`}
                            >
                              {derivCap.granularities.map((g) => {
                                const isSettlement = g.granularity === "settlement";
                                const isActive =
                                  includeDerivatives &&
                                  (isSettlement || selectedDerivGranularities.includes(g.granularity));
                                const hasMixedLookback = derivCap.granularities.some(
                                  (item) => item.maxLookbackDays !== undefined,
                                );
                                const suffix =
                                  g.maxLookbackDays !== undefined
                                    ? ` · ${t.venueCapabilityLookbackDays(g.maxLookbackDays)}`
                                    : g.earliestHistoryTs !== undefined && hasMixedLookback
                                      ? ` · ${t.venueCapabilityTiers.FULL_HISTORY}`
                                      : "";
                                const chipText = `${t.venueCapabilityGranularityLabel(
                                  g.granularity,
                                  derivCap.kind === "funding_rate"
                                    ? currentMarket?.fundingIntervalHours
                                    : undefined,
                                )}${suffix}`;
                                if (isSettlement) {
                                  return (
                                    <span
                                      key={g.granularity}
                                      className={`venue-cap-gran-chip ${isActive ? "is-active" : ""}`}
                                    >
                                      {chipText}
                                    </span>
                                  );
                                }
                                return (
                                  <button
                                    key={g.granularity}
                                    type="button"
                                    disabled={!includeDerivatives}
                                    className={`venue-cap-gran-chip is-interactive ${isActive ? "is-active" : ""}`}
                                    onClick={() => toggleDerivGranularity(g.granularity)}
                                  >
                                    {chipText}
                                  </button>
                                );
                              })}
                            </div>
                          )}
                          {metaLine && <div className="venue-cap-deriv-detail">{metaLine}</div>}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {selectedVenueCapability.microstructure.length > 0 && (
                <div
                  className="venue-capability-micro"
                  data-testid="venue-cap-microstructure"
                >
                  <span className="venue-cap-section-title">
                    {t.venueCapabilityMicrostructureLabel}:
                  </span>
                  <div className="venue-cap-micro-chips">
                    {selectedVenueCapability.microstructure.map((micro) => (
                      <span key={micro.kind} className="venue-cap-micro-chip">
                        {t.microstructureKindLabels[micro.kind]} ·{" "}
                        {t.venueCapabilityRealtimeBadge}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </details>
        ) : (
          selectedVenue === "okx" &&
          !isSpot &&
          includeDerivatives && (
            <div className="downloads-hint">{t.okxOiLsCoverageHint}</div>
          )
        )}

        {formError && <div className="form-error">{formError}</div>}

        <div className="downloads-submit-row">
          <button
            type="button"
            className="btn-primary"
            data-testid="submit-download-job-btn"
            disabled={submitting}
            onClick={() => void handleSubmit()}
          >
            {submitting ? t.startingDownloadBtn : t.startDownloadBtn}
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div
      className="picker-backdrop"
      data-testid="data-downloads-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className="picker-dialog downloads-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t.downloadsDialogTitle}
        data-testid="data-downloads-dialog"
      >
        <div className="picker-dialog-header">
          <div className="downloads-header-title-group">
            <h3>{t.downloadsDialogTitle}</h3>
            {localDatasets.length > 0 && (
              <span className="kind-badge downloads-header-summary">
                {t.downloadsHeaderArchiveSummary(
                  localDatasets.length,
                  formatBytes(totalArchivedBytes),
                )}
              </span>
            )}
          </div>
          <button type="button" className="btn-secondary btn-xs" onClick={onClose}>
            {t.closeBtn}
          </button>
        </div>

        <div className="downloads-body downloads-split-layout">
          <div className="downloads-pane-left">
            {renderNewDownloadPane()}

            <div className="downloads-jobs-section">
              <div className="section-header downloads-pane-heading">
                <div className="local-datasets-heading-group">
                  <h4>{t.downloadJobsHeading}</h4>
                  <span className="muted-count">{downloadJobs.length}</span>
                </div>
                {activeDownloadJobCount > 0 && (
                  <span className="download-state-badge state-running">
                    {t.downloadActiveJobsBadge(activeDownloadJobCount)}
                  </span>
                )}
              </div>

              <div className="download-jobs-list" data-testid="download-jobs-list">
                {downloadJobs.length === 0 ? (
                  <div className="empty-state">{t.emptyDownloadJobs}</div>
                ) : (
                  downloadJobs.map((job) => {
                    const jobSource = resolveDownloadJobSource(job);
                    return (
                    <div
                      key={job.jobId}
                      className="download-job-card"
                      data-testid={`download-job-${job.jobId}`}
                    >
                      <div className="download-job-header">
                        <div className="download-job-title">
                          <strong>{job.instrumentId}</strong>
                          <span
                            className={`source-badge source-${jobSource.toLowerCase()}`}
                            data-testid={`download-source-badge-${job.jobId}`}
                          >
                            {t.downloadSourceLabels[jobSource]}
                          </span>
                          <span className="kind-badge">
                            {t.downloadRangePresets[job.rangePreset]} · {job.timeframes.join(", ")}
                          </span>
                        </div>
                        <span className={`download-state-badge state-${job.state.toLowerCase()}`}>
                          {t.downloadStateLabels[job.state]}
                        </span>
                      </div>

                      <div className="download-progress-row">
                        <div
                          className="download-progress-track"
                          role="progressbar"
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={Math.round(job.progressPct)}
                        >
                          <div
                            className="download-progress-fill"
                            style={{ width: `${Math.max(0, Math.min(100, job.progressPct))}%` }}
                          />
                        </div>
                        <span className="mono-small">{Math.round(job.progressPct)}%</span>
                      </div>

                      <div className="download-job-meta">
                        {job.currentStep && <span>{job.currentStep}</span>}
                        <span>
                          {t.downloadStatsSummary(
                            job.barsDownloaded,
                            job.derivativesDownloaded,
                            formatBytes(job.coverage.bytesOnDisk),
                          )}
                        </span>
                        {job.coverage.earliestBarTs !== undefined &&
                          job.coverage.latestBarTs !== undefined && (
                            <span>
                              {t.downloadCoveragePrefix}
                              {formatDateYmd(job.coverage.earliestBarTs)} →{" "}
                              {formatDateYmd(job.coverage.latestBarTs)}
                            </span>
                          )}
                        {job.coverage.note && (
                          <span className="downloads-coverage-note">{job.coverage.note}</span>
                        )}
                        {job.errorMessage && <span className="form-error">{job.errorMessage}</span>}
                      </div>

                      {renderJobActions(job)}
                    </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>

          <div className="downloads-pane-right">
            <div className="viewing-cache-section" data-testid="viewing-cache-section">
              <div className="section-header local-datasets-header">
                <div className="local-datasets-heading-group">
                  <h4>{t.viewingCacheHeading}</h4>
                  <span className="kind-badge">{t.viewingCachePolicyBadge}</span>
                </div>
                {clearViewingCache && (
                  <button
                    type="button"
                    className="btn-danger-outline btn-xs"
                    data-testid="clear-viewing-cache-btn"
                    disabled={
                      clearingCache ||
                      (viewingCacheStats !== null && viewingCacheStats.totalRowCount === 0)
                    }
                    onClick={() => {
                      setCacheFeedback(null);
                      setCacheError(null);
                      setConfirmClearCache(true);
                    }}
                  >
                    {clearingCache ? t.clearingViewingCacheBtn : t.clearViewingCacheBtn}
                  </button>
                )}
              </div>

              {cacheFeedback && (
                <div
                  className="downloads-sync-feedback"
                  role="status"
                  data-testid="viewing-cache-feedback"
                >
                  {cacheFeedback}
                </div>
              )}
              {cacheError && <div className="form-error">{cacheError}</div>}

              {confirmClearCache && (
                <div
                  className="storage-confirm-bar"
                  role="alertdialog"
                  data-testid="viewing-cache-confirm-bar"
                >
                  <span className="storage-confirm-text">{t.confirmClearViewingCachePrompt}</span>
                  <div className="storage-confirm-actions">
                    <button
                      type="button"
                      className="btn-danger btn-xs"
                      data-testid="confirm-clear-viewing-cache-btn"
                      disabled={clearingCache}
                      onClick={() => void handleClearViewingCache()}
                    >
                      {clearingCache ? t.clearingViewingCacheBtn : t.confirmClearViewingCacheBtn}
                    </button>
                    <button
                      type="button"
                      className="btn-secondary btn-xs"
                      data-testid="cancel-clear-viewing-cache-btn"
                      disabled={clearingCache}
                      onClick={() => setConfirmClearCache(false)}
                    >
                      {t.cancelBtn}
                    </button>
                  </div>
                </div>
              )}

              {viewingCacheStats && viewingCacheStats.totalRowCount > 0 ? (
                <div className="viewing-cache-meta" data-testid="viewing-cache-summary">
                  <span>
                    {t.viewingCacheSummary(
                      viewingCacheStats.instrumentCount,
                      viewingCacheStats.barCount,
                      viewingCacheStats.totalRowCount,
                      formatBytes(viewingCacheStats.bytesOnDisk),
                    )}
                  </span>
                  {viewingCacheStats.instrumentIds.length > 0 && (
                    <div className="viewing-cache-chips">
                      {viewingCacheStats.instrumentIds.map((id) => (
                        <span key={id} className="kind-badge">
                          {id}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <div className="empty-state" data-testid="viewing-cache-empty">
                  {t.viewingCacheEmpty}
                </div>
              )}
            </div>

            <div className="local-datasets-section" data-testid="local-datasets-section">
              <div className="section-header local-datasets-header">
                <div className="local-datasets-heading-group">
                  <h4>{t.localDatasetsHeading}</h4>
                  <span className="muted-count">{localDatasets.length}</span>
                </div>
                <button
                  type="button"
                  className="btn-secondary btn-xs"
                  data-testid="sync-all-datasets-btn"
                  disabled={syncTarget !== null || localDatasets.length === 0}
                  onClick={() => void handleSync()}
                >
                  {syncTarget === "__ALL__" ? t.syncingDatasetsBtn : t.syncAllDatasetsBtn}
                </button>
              </div>

              {syncFeedback && (
                <div
                  className="downloads-sync-feedback"
                  role="status"
                  data-testid="local-datasets-sync-feedback"
                >
                  {syncFeedback}
                </div>
              )}
              {syncError && <div className="form-error">{syncError}</div>}

              {localDatasets.length === 0 ? (
                <div className="empty-state">{t.emptyLocalDatasets}</div>
              ) : (
                <div className="local-datasets-list">
                  {localDatasets.map((ds) => {
                    const totalBars = ds.timeframes.reduce((sum, tf) => sum + tf.barCount, 0);
                    const derivCoverages = ds.derivativeCoverages ?? [];
                    const datasetVenueCap =
                      venueCapabilities.find((c) => c.venue === ds.venue) ?? null;
                    const coveredDerivCount = derivCoverages.filter(
                      (c) => c.availability === "AVAILABLE",
                    ).length;
                    const isExpanded = Boolean(datasetExpandOverrides[ds.instrumentId]);
                    const activeDetailTab = datasetDetailTabs[ds.instrumentId] ?? "all";
                    const earliestTs =
                      ds.timeframes.length > 0
                        ? Math.min(...ds.timeframes.map((tf) => tf.earliestBarTs))
                        : null;
                    const latestTs =
                      ds.timeframes.length > 0
                        ? Math.max(...ds.timeframes.map((tf) => tf.latestBarTs))
                        : null;
                    const laggingTimeframeCount = ds.timeframes.filter(
                      (tf) => (tf.missingTailBars ?? 0) > 0,
                    ).length;
                    const hasPendingSync = ds.hasPendingSync === true || laggingTimeframeCount > 0;
                    const toggleExpanded = () =>
                      setDatasetExpandOverrides((prev) => ({
                        ...prev,
                        [ds.instrumentId]: !isExpanded,
                      }));
                    return (
                      <div
                        key={ds.instrumentId}
                        className="local-dataset-card"
                        data-testid={`local-dataset-${ds.instrumentId}`}
                      >
                        <div className="local-dataset-header">
                          <div className="local-dataset-header-main">
                            <div className="local-dataset-title">
                              <button
                                type="button"
                                className="local-dataset-toggle-title"
                                aria-expanded={isExpanded}
                                onClick={toggleExpanded}
                              >
                                <span className="local-dataset-chevron" aria-hidden="true">
                                  {isExpanded ? "▾" : "▸"}
                                </span>
                                <strong>{ds.instrumentId}</strong>
                              </button>
                              <span className={`contract-badge contract-${ds.contractType}`}>
                                {t.contractTypes[ds.contractType]}
                              </span>
                              {ds.hasGaps && (
                                <span
                                  className="dataset-gap-badge"
                                  data-testid={`dataset-gap-badge-${ds.instrumentId}`}
                                  data-tooltip={t.datasetGapBadgeTooltip}
                                  data-tooltip-placement="top"
                                >
                                  {t.datasetGapBadge}
                                </span>
                              )}
                              {hasPendingSync && (
                                <span
                                  className="dataset-pending-sync-badge"
                                  data-testid={`dataset-pending-sync-badge-${ds.instrumentId}`}
                                  data-tooltip={t.datasetPendingSyncTooltip(
                                    laggingTimeframeCount,
                                    ds.timeframes.length,
                                  )}
                                  data-tooltip-placement="top"
                                >
                                  {t.datasetPendingSyncBadge}
                                </span>
                              )}
                              {!ds.hasGaps && !hasPendingSync && (
                                <span
                                  className="dataset-ok-badge"
                                  data-testid={`dataset-ok-badge-${ds.instrumentId}`}
                                  data-tooltip={t.datasetCompleteBadgeTooltip}
                                  data-tooltip-placement="top"
                                >
                                  {t.datasetCompleteBadge}
                                </span>
                              )}
                            </div>

                            <div className="local-dataset-meta">
                              {earliestTs !== null && latestTs !== null && (
                                <span className="dataset-overall-range">
                                  {formatDateYmd(earliestTs)} → {formatDateYmd(latestTs)} ·{" "}
                                </span>
                              )}
                              {t.datasetMetaSummary(
                                totalBars,
                                formatBytes(ds.bytesOnDisk),
                                coveredDerivCount,
                                derivCoverages.length > 0 ? derivCoverages.length : undefined,
                                ds.hasDerivatives,
                              )}
                            </div>
                          </div>

                          <div className="local-dataset-actions">
                            <button
                              type="button"
                              className="btn-secondary btn-xs"
                              data-testid={`toggle-dataset-${ds.instrumentId}`}
                              aria-expanded={isExpanded}
                              onClick={toggleExpanded}
                            >
                              {isExpanded ? t.collapseDetailsBtn : t.expandDetailsBtn}
                            </button>
                            <button
                              type="button"
                              className="btn-secondary btn-xs"
                              data-testid={`sync-dataset-${ds.instrumentId}`}
                              disabled={syncTarget !== null || deletingId !== null}
                              onClick={() => void handleSync(ds.instrumentId)}
                            >
                              {syncTarget === ds.instrumentId ? t.syncingDatasetsBtn : t.syncDatasetBtn}
                            </button>
                            {deleteArchivedDataset && (
                              <button
                                type="button"
                                className="btn-danger-outline btn-xs"
                                data-testid={`delete-dataset-${ds.instrumentId}`}
                                disabled={syncTarget !== null || deletingId !== null}
                                onClick={() => {
                                  setSyncError(null);
                                  setConfirmDeleteId(ds.instrumentId);
                                }}
                              >
                                {deletingId === ds.instrumentId
                                  ? t.deletingDatasetBtn
                                  : t.deleteDatasetBtn}
                              </button>
                            )}
                          </div>
                        </div>

                        {confirmDeleteId === ds.instrumentId && (
                          <div
                            className="storage-confirm-bar"
                            role="alertdialog"
                            data-testid={`delete-dataset-confirm-${ds.instrumentId}`}
                          >
                            <span className="storage-confirm-text">
                              {t.deleteDatasetConfirmPrompt(ds.instrumentId)}
                            </span>
                            <div className="storage-confirm-actions">
                              <button
                                type="button"
                                className="btn-danger btn-xs"
                                data-testid={`confirm-delete-dataset-${ds.instrumentId}`}
                                disabled={deletingId !== null}
                                onClick={() => void handleDeleteArchivedDataset(ds.instrumentId)}
                              >
                                {deletingId === ds.instrumentId
                                  ? t.deletingDatasetBtn
                                  : t.confirmDeleteDatasetBtn}
                              </button>
                              <button
                                type="button"
                                className="btn-secondary btn-xs"
                                data-testid={`cancel-delete-dataset-${ds.instrumentId}`}
                                disabled={deletingId !== null}
                                onClick={() => setConfirmDeleteId(null)}
                              >
                                {t.cancelBtn}
                              </button>
                            </div>
                          </div>
                        )}

                        {isExpanded && (
                          <div className="local-dataset-details">
                            {derivCoverages.length > 0 && (
                              <div className="dataset-detail-tabs">
                                {(
                                  [
                                    { key: "all" as const, label: t.datasetDetailTabAll },
                                    {
                                      key: "bars" as const,
                                      label: t.datasetDetailTabBars(ds.timeframes.length),
                                    },
                                    {
                                      key: "deriv" as const,
                                      label: t.datasetDetailTabDerivs(
                                        coveredDerivCount,
                                        derivCoverages.length,
                                      ),
                                    },
                                  ] as const
                                ).map((tab) => (
                                  <button
                                    key={tab.key}
                                    type="button"
                                    className={`dataset-detail-tab ${activeDetailTab === tab.key ? "is-active" : ""}`}
                                    data-testid={`dataset-tab-${ds.instrumentId}-${tab.key}`}
                                    aria-pressed={activeDetailTab === tab.key}
                                    onClick={() =>
                                      setDatasetDetailTabs((prev) => ({
                                        ...prev,
                                        [ds.instrumentId]: tab.key,
                                      }))
                                    }
                                  >
                                    {tab.label}
                                  </button>
                                ))}
                              </div>
                            )}

                            {(activeDetailTab === "all" || activeDetailTab === "bars") && (
                              <div className="dataset-detail-block">
                                {derivCoverages.length > 0 && activeDetailTab === "all" && (
                                  <div className="dataset-detail-subheading">
                                    {t.datasetTimeframesSubheading}
                                  </div>
                                )}
                                <div className="local-dataset-timeframes">
                                  {ds.timeframes.map((tfSummary) => {
                                    const hasGap = tfSummary.gapWindows.length > 0;
                                    const missingTailBars = tfSummary.missingTailBars ?? 0;
                                    const isPendingSync = missingTailBars > 0;
                                    const statusText = [
                                      hasGap ? t.datasetGapBadge : null,
                                      isPendingSync ? t.datasetTfPendingSyncTag : null,
                                    ]
                                      .filter(Boolean)
                                      .join(" · ");
                                    const countSuffix = statusText ? ` · ${statusText}` : "";
                                    const tooltipSuffix = isPendingSync
                                      ? ` · ${t.datasetTfBehindCount(missingTailBars)}`
                                      : "";
                                    return (
                                      <span
                                        key={tfSummary.timeframe}
                                        className={`dataset-tf-chip${
                                          hasGap
                                            ? " has-gap"
                                            : isPendingSync
                                              ? " is-pending-sync"
                                              : ""
                                        }`}
                                        data-testid={`dataset-tf-${ds.instrumentId}-${tfSummary.timeframe}`}
                                        data-tooltip={`${formatDateYmd(tfSummary.earliestBarTs)} → ${formatDateYmd(tfSummary.latestBarTs)} (${tfSummary.barCount}${tooltipSuffix})`}
                                        data-tooltip-placement="top"
                                      >
                                        <span className="dataset-tf-top">
                                          <span className="dataset-tf-label">
                                            {tfSummary.timeframe}
                                          </span>
                                          <span className="dataset-tf-count">
                                            {t.datasetBarsChipCount(tfSummary.barCount)}
                                            {countSuffix}
                                          </span>
                                        </span>
                                        <span className="dataset-tf-range">
                                          {formatDateYmd(tfSummary.earliestBarTs)} →{" "}
                                          {formatDateYmd(tfSummary.latestBarTs)}
                                        </span>
                                      </span>
                                    );
                                  })}
                                </div>
                              </div>
                            )}

                            {(activeDetailTab === "all" || activeDetailTab === "deriv") && (
                              <>
                                {derivCoverages.length > 0 ? (
                                  <div className="dataset-detail-block">
                                    {activeDetailTab === "all" && (
                                      <div className="dataset-detail-subheading">
                                        {t.datasetDerivsSubheading}
                                      </div>
                                    )}
                                    <div
                                      className="dataset-deriv-coverage-grid"
                                      data-testid={`dataset-deriv-coverage-${ds.instrumentId}`}
                                    >
                                      {derivCoverages.map((cov) => {
                                        const limitHint = formatCoverageLimitHint(cov, t);
                                        const derivCap = datasetVenueCap?.derivatives.find(
                                          (d) => d.kind === cov.kind,
                                        );
                                        const isAvailable =
                                          cov.availability === "AVAILABLE" &&
                                          cov.earliestTs !== undefined &&
                                          cov.latestTs !== undefined;
                                        const displayedGrans =
                                          cov.granularities && cov.granularities.length > 0
                                            ? cov.granularities
                                            : derivCap?.granularities.map((g) => g.granularity) ?? [];
                                        return (
                                          <div
                                            key={cov.kind}
                                            className={`dataset-deriv-row is-${cov.availability.toLowerCase()}`}
                                            data-testid={`dataset-deriv-${ds.instrumentId}-${cov.kind}`}
                                          >
                                            <div className="dataset-deriv-top">
                                              <span className="dataset-deriv-kind">
                                                {t.derivativeKindLabels[cov.kind]}
                                              </span>
                                              {isAvailable ? (
                                                <span className="dataset-deriv-count">
                                                  {t.datasetDerivRowCount(cov.recordCount)}
                                                </span>
                                              ) : (
                                                <span className="dataset-deriv-badge">
                                                  {cov.availability === "VENUE_UNAVAILABLE"
                                                    ? t.datasetCoverageUnavailableBadge
                                                    : t.datasetCoverageMissingBadge}
                                                </span>
                                              )}
                                            </div>

                                            {(isAvailable || limitHint) && (
                                              <div className="dataset-deriv-sub">
                                                {isAvailable && (
                                                  <span className="dataset-deriv-range">
                                                    {formatDateYmd(cov.earliestTs!)} →{" "}
                                                    {formatDateYmd(cov.latestTs!)}
                                                  </span>
                                                )}
                                                {limitHint && (
                                                  <span className="dataset-deriv-limit">
                                                    {limitHint}
                                                  </span>
                                                )}
                                              </div>
                                            )}

                                            {displayedGrans.length > 0 && (
                                              <div
                                                className="dataset-deriv-gran-chips"
                                                data-testid={`dataset-deriv-gran-${ds.instrumentId}-${cov.kind}`}
                                              >
                                                {displayedGrans.length > 9 ? (
                                                  <span
                                                    className="dataset-deriv-gran-chip"
                                                    data-tooltip={displayedGrans
                                                      .map((g) =>
                                                        t.venueCapabilityGranularityLabel(g),
                                                      )
                                                      .join(", ")}
                                                    data-tooltip-placement="top"
                                                  >
                                                    {t.datasetDerivAllGransSummary(
                                                      t.venueCapabilityGranularityLabel(
                                                        displayedGrans[0]!,
                                                      ),
                                                      t.venueCapabilityGranularityLabel(
                                                        displayedGrans[displayedGrans.length - 1]!,
                                                      ),
                                                      displayedGrans.length,
                                                    )}
                                                  </span>
                                                ) : (
                                                  displayedGrans.map((g) => (
                                                    <span key={g} className="dataset-deriv-gran-chip">
                                                      {t.venueCapabilityGranularityLabel(g)}
                                                    </span>
                                                  ))
                                                )}
                                              </div>
                                            )}
                                          </div>
                                        );
                                      })}
                                    </div>
                                  </div>
                                ) : ds.contractType === "spot" ? (
                                  <div className="local-dataset-spot-note">
                                    {t.datasetCoverageSpotNote}
                                  </div>
                                ) : (
                                  ds.hasDerivatives &&
                                  ds.earliestDerivativeTs !== undefined &&
                                  ds.latestDerivativeTs !== undefined && (
                                    <div className="local-dataset-spot-note">
                                      {t.datasetCoverageLegacyRange(
                                        formatDateYmd(ds.earliestDerivativeTs),
                                        formatDateYmd(ds.latestDerivativeTs),
                                      )}
                                    </div>
                                  )
                                )}
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
