import { useWorkbench } from "../context/WorkbenchContext.js";
import {
  formatBasisBps,
  formatCompactValue,
  formatDisplayPrice,
  formatFundingPct,
  formatRatioValue,
} from "../lib/format.js";

export interface PerpMicrostructurePanelProps {
  readonly compactHeader?: boolean;
}

export function PerpMicrostructurePanel({
  compactHeader = false,
}: PerpMicrostructurePanelProps = {}) {
  const {
    instrumentId,
    activeInstrument,
    latestDerivatives,
    messages: t,
  } = useWorkbench();

  const contractType =
    activeInstrument?.contractType ?? (instrumentId.endsWith("-SPOT") ? "spot" : "perpetual");
  const isPerpetual = contractType === "perpetual";
  const priceScale = activeInstrument?.priceScale;

  if (!isPerpetual) {
    return (
      <div className="panel-body inspector-panel" data-testid="panel-orderbook-inspector">
        <div className="empty-state">{t.spotDepthEmpty}</div>
      </div>
    );
  }

  const markRec = latestDerivatives.mark_price;
  const indexRec = latestDerivatives.index_price;
  const premiumRec = latestDerivatives.premium_index;
  const fundingRec = latestDerivatives.funding_rate;
  const oiRec = latestDerivatives.open_interest;
  const oiUsdRec = latestDerivatives.open_interest_value;
  const topLsRec =
    latestDerivatives.top_long_short_position_ratio ?? latestDerivatives.global_long_short_ratio;

  return (
    <div className="panel-body inspector-panel" data-testid="panel-orderbook-inspector">
      <section className="panel-section">
        {!compactHeader && (
          <div className="section-header">
            <h3>{t.orderBookDepthTitle}</h3>
            <span className="muted-count">{instrumentId}</span>
          </div>
        )}

        <div className="depth-metric-grid">
          <div className="depth-metric-cell">
            <span className="depth-metric-label">{t.derivMark}</span>
            <span className="depth-metric-val">
              {formatDisplayPrice(markRec?.value, priceScale)}
            </span>
          </div>
          <div className="depth-metric-cell">
            <span className="depth-metric-label">{t.derivIndex}</span>
            <span className="depth-metric-val">
              {formatDisplayPrice(indexRec?.value, priceScale)}
            </span>
          </div>
          <div className="depth-metric-cell">
            <span className="depth-metric-label">{t.derivBasis}</span>
            <span className="depth-metric-val">{formatBasisBps(premiumRec?.value)}</span>
          </div>
          <div className="depth-metric-cell">
            <span className="depth-metric-label">{t.derivFunding}</span>
            <span className="depth-metric-val">
              {formatFundingPct(fundingRec?.value)}
              {fundingRec?.fundingIntervalHours
                ? t.fundingIntervalLabel(fundingRec.fundingIntervalHours)
                : ""}
            </span>
          </div>
          <div className="depth-metric-cell">
            <span className="depth-metric-label">{t.derivOi}</span>
            <span className="depth-metric-val">
              {formatCompactValue(oiRec?.value)}
              {oiUsdRec ? ` ($${formatCompactValue(oiUsdRec.value)})` : ""}
            </span>
          </div>
          <div className="depth-metric-cell">
            <span className="depth-metric-label">{t.derivTopLs}</span>
            <span className="depth-metric-val">{formatRatioValue(topLsRec?.value)}</span>
          </div>
        </div>
      </section>
    </div>
  );
}
