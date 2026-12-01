import { useEffect, useMemo, useState } from "react";
import type {
  DownloadJob,
  DownloadRangePreset,
  Instrument,
  Timeframe,
} from "@talaria/types";
import { useWorkbench } from "../context/WorkbenchContext.js";

export interface DataDownloadsModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly preselectedInstrument?: Instrument | null;
}

const RANGE_PRESETS: readonly DownloadRangePreset[] = ["7d", "30d", "90d", "1y", "all"];
const DOWNLOAD_TIMEFRAMES: readonly Timeframe[] = ["1m", "5m", "15m", "1h", "4h", "1d"];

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

export function DataDownloadsModal({
  open,
  onClose,
  preselectedInstrument,
}: DataDownloadsModalProps) {
  const {
    messages: t,
    venues,
    activeVenue,
    activeInstrument,
    downloadJobs,
    localDatasets,
    refreshLocalDatasets,
    syncLocalDatasets,
    discoverVenueInstruments,
    enqueueDownloadJob,
    controlDownloadJob,
  } = useWorkbench();

  const activeVenues = useMemo(
    () => venues.filter((v) => v.status === "ACTIVE"),
    [venues],
  );

  const [selectedVenue, setSelectedVenue] = useState<string>(
    preselectedInstrument?.venue ?? activeVenue ?? "okx",
  );
  const [markets, setMarkets] = useState<readonly Instrument[]>([]);
  const [selectedInstrumentId, setSelectedInstrumentId] = useState<string>(
    preselectedInstrument?.instrumentId ?? activeInstrument?.instrumentId ?? "OKX:BTC-USDT-PERP",
  );
  const [rangePreset, setRangePreset] = useState<DownloadRangePreset>("30d");
  const [selectedTimeframes, setSelectedTimeframes] = useState<readonly Timeframe[]>([
    "1m",
    "15m",
    "1h",
  ]);
  const [includeDerivatives, setIncludeDerivatives] = useState<boolean>(true);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [syncTarget, setSyncTarget] = useState<string | null>(null);
  const [syncFeedback, setSyncFeedback] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setSyncTarget(null);
    setSyncFeedback(null);
    setSyncError(null);
    void refreshLocalDatasets?.();
  }, [open, refreshLocalDatasets]);

  useEffect(() => {
    if (!open) return;
    const targetVenue =
      preselectedInstrument?.venue ??
      activeInstrument?.venue ??
      activeVenue ??
      activeVenues[0]?.venue ??
      "okx";
    setSelectedVenue(targetVenue);
    const targetInstId =
      preselectedInstrument?.instrumentId ??
      activeInstrument?.instrumentId ??
      (targetVenue === "okx" ? "OKX:BTC-USDT-PERP" : "BINANCE:BTC-USDT-PERP");
    setSelectedInstrumentId(targetInstId);
    const targetType = preselectedInstrument?.contractType ?? activeInstrument?.contractType;
    setIncludeDerivatives(targetType !== "spot");
    setFormError(null);
  }, [open, preselectedInstrument, activeInstrument, activeVenue, activeVenues]);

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

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void discoverVenueInstruments(selectedVenue)
      .then((list) => {
        if (cancelled) return;
        setMarkets(list);
        if (list.length > 0 && !list.some((m) => m.instrumentId === selectedInstrumentId)) {
          setSelectedInstrumentId(list[0]!.instrumentId);
          setIncludeDerivatives(list[0]!.contractType !== "spot");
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
  }, [open, selectedVenue, discoverVenueInstruments, selectedInstrumentId]);

  const currentMarket = useMemo(
    () => markets.find((m) => m.instrumentId === selectedInstrumentId) ?? null,
    [markets, selectedInstrumentId],
  );
  const isSpot = currentMarket?.contractType === "spot" || selectedInstrumentId.endsWith("-SPOT");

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

  const handleSubmit = async () => {
    setFormError(null);
    setSubmitting(true);
    try {
      await enqueueDownloadJob({
        instrumentId: selectedInstrumentId,
        timeframes: [...selectedTimeframes],
        rangePreset,
        includeDerivatives: isSpot ? false : includeDerivatives,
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
          <h3>{t.downloadsDialogTitle}</h3>
          <button type="button" className="btn-secondary btn-xs" onClick={onClose}>
            {t.closeBtn}
          </button>
        </div>

        <div className="downloads-body">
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
                  return (
                    <div
                      key={ds.instrumentId}
                      className="local-dataset-card"
                      data-testid={`local-dataset-${ds.instrumentId}`}
                    >
                      <div className="local-dataset-header">
                        <div className="local-dataset-title">
                          <strong>{ds.instrumentId}</strong>
                          <span className={`contract-badge contract-${ds.contractType}`}>
                            {t.contractTypes[ds.contractType]}
                          </span>
                          {ds.hasGaps && (
                            <span
                              className="dataset-gap-badge"
                              data-testid={`dataset-gap-badge-${ds.instrumentId}`}
                            >
                              {t.datasetGapBadge}
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          className="btn-secondary btn-xs"
                          data-testid={`sync-dataset-${ds.instrumentId}`}
                          disabled={syncTarget !== null}
                          onClick={() => void handleSync(ds.instrumentId)}
                        >
                          {syncTarget === ds.instrumentId ? t.syncingDatasetsBtn : t.syncDatasetBtn}
                        </button>
                      </div>

                      <div className="local-dataset-timeframes">
                        {ds.timeframes.map((tfSummary) => (
                          <span
                            key={tfSummary.timeframe}
                            className={`dataset-tf-chip ${tfSummary.gapWindows.length > 0 ? "has-gap" : ""}`}
                            data-testid={`dataset-tf-${ds.instrumentId}-${tfSummary.timeframe}`}
                            title={`${formatDateYmd(tfSummary.earliestBarTs)} → ${formatDateYmd(tfSummary.latestBarTs)} (${tfSummary.barCount})`}
                          >
                            {tfSummary.timeframe}
                            {tfSummary.gapWindows.length > 0 ? ` · ${t.datasetGapBadge}` : ""}
                          </span>
                        ))}
                      </div>

                      <div className="local-dataset-meta">
                        {t.datasetMetaSummary(
                          totalBars,
                          formatBytes(ds.bytesOnDisk),
                          ds.hasDerivatives,
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="downloads-form-card">
            <div className="downloads-form-grid">
              <label className="downloads-field">
                <span>{t.downloadVenueLabel}</span>
                <select
                  className="compact-input"
                  data-testid="download-venue-select"
                  value={selectedVenue}
                  onChange={(e) => setSelectedVenue(e.target.value)}
                >
                  {(activeVenues.length > 0
                    ? activeVenues
                    : [
                        { venue: "okx", displayName: "OKX" },
                        { venue: "binance", displayName: "Binance" },
                      ]
                  ).map((v) => (
                    <option key={v.venue} value={v.venue}>
                      {v.displayName}
                    </option>
                  ))}
                </select>
              </label>

              <label className="downloads-field">
                <span>{t.downloadInstrumentLabel}</span>
                <select
                  className="compact-input"
                  data-testid="download-instrument-select"
                  value={selectedInstrumentId}
                  onChange={(e) => {
                    const nextId = e.target.value;
                    setSelectedInstrumentId(nextId);
                    const found = markets.find((m) => m.instrumentId === nextId);
                    if (found) {
                      setIncludeDerivatives(found.contractType !== "spot");
                    }
                  }}
                >
                  {markets.length === 0 ? (
                    <option value={selectedInstrumentId}>{selectedInstrumentId}</option>
                  ) : (
                    markets.map((inst) => (
                      <option key={inst.instrumentId} value={inst.instrumentId}>
                        {inst.instrumentId} ({t.contractTypes[inst.contractType]})
                      </option>
                    ))
                  )}
                </select>
              </label>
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
              <span className="downloads-field-label">{t.downloadTimeframesLabel}</span>
              <div className="chip-row">
                {DOWNLOAD_TIMEFRAMES.map((tf) => (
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

            {selectedVenue === "okx" && !isSpot && includeDerivatives && (
              <div className="downloads-hint">{t.okxOiLsCoverageHint}</div>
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

          <div className="downloads-jobs-section">
            <div className="section-header">
              <h4>{t.downloadJobsHeading}</h4>
              <span className="muted-count">{downloadJobs.length}</span>
            </div>

            <div className="download-jobs-list" data-testid="download-jobs-list">
              {downloadJobs.length === 0 ? (
                <div className="empty-state">{t.emptyDownloadJobs}</div>
              ) : (
                downloadJobs.map((job) => (
                  <div
                    key={job.jobId}
                    className="download-job-card"
                    data-testid={`download-job-${job.jobId}`}
                  >
                    <div className="download-job-header">
                      <div className="download-job-title">
                        <strong>{job.instrumentId}</strong>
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
                ))
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
