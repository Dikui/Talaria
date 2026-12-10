import { useWorkbench } from "../context/WorkbenchContext.js";
import {
  formatBasisBps,
  formatCompactValue,
  formatDisplayPrice,
  formatFundingPct,
  formatLocalTimeSeconds,
  formatRatioValue,
  formatSignedDecimal,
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
    latestOrderBook,
    recentLiquidations,
    microstructureCoverage,
    messages: t,
  } = useWorkbench();

  const contractType =
    activeInstrument?.contractType ?? (instrumentId.endsWith("-SPOT") ? "spot" : "perpetual");
  const isPerpetual = contractType === "perpetual";
  const supportsOrderBook = isPerpetual || contractType === "spot";
  const priceScale = activeInstrument?.priceScale;

  if (!supportsOrderBook) {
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

  let longLiqTotal = 0;
  let shortLiqTotal = 0;
  for (const liq of recentLiquidations) {
    const notional = Number(liq.notional);
    if (!Number.isFinite(notional)) continue;
    if (liq.side === "long") longLiqTotal += notional;
    else shortLiqTotal += notional;
  }

  return (
    <div className="panel-body inspector-panel" data-testid="panel-orderbook-inspector">
      {isPerpetual && (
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
                {fundingRec?.fundingIntervalHours ? ` · ${fundingRec.fundingIntervalHours}h` : ""}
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
      )}

      <section className="panel-section">
        {!compactHeader && !isPerpetual && (
          <div className="section-header">
            <h3>{t.orderBookDepthTitle}</h3>
            <span className="muted-count">{instrumentId}</span>
          </div>
        )}
        <div className="section-header">
          <h3>{t.microBbo} & {t.microWalls}</h3>
          <span className="muted-count">
            {latestOrderBook ? `${latestOrderBook.spreadBps} bps` : "—"}
          </span>
        </div>

        <div className="depth-metric-grid">
          <div className="depth-metric-cell">
            <span className="depth-metric-label">{t.microBbo}</span>
            <span className="depth-metric-val">
              {latestOrderBook
                ? `${formatDisplayPrice(latestOrderBook.bestBid, priceScale)} / ${formatDisplayPrice(latestOrderBook.bestAsk, priceScale)}`
                : "—"}
            </span>
          </div>
          <div className="depth-metric-cell">
            <span className="depth-metric-label">{t.microSpread}</span>
            <span className="depth-metric-val">
              {latestOrderBook ? `${latestOrderBook.spreadBps} bps` : "—"}
            </span>
          </div>
          <div className="depth-metric-cell">
            <span className="depth-metric-label">{t.microObi05}</span>
            <span className="depth-metric-val">{formatSignedDecimal(latestOrderBook?.obi05Pct)}</span>
          </div>
          <div className="depth-metric-cell">
            <span className="depth-metric-label">{t.obi20Label}</span>
            <span className="depth-metric-val">{formatSignedDecimal(latestOrderBook?.obi20Pct)}</span>
          </div>
        </div>

        {latestOrderBook && (
          <div className="depth-walls-row">
            <div className="depth-wall-card wall-bid">
              <span className="depth-wall-tag">{t.microBidWallShort}</span>
              <span className="depth-wall-price">
                {formatDisplayPrice(latestOrderBook.bidWallPrice, priceScale)}
              </span>
              <span className="depth-wall-notional">
                ${formatCompactValue(latestOrderBook.bidWallNotional)}
              </span>
            </div>
            <div className="depth-wall-card wall-ask">
              <span className="depth-wall-tag">{t.microAskWallShort}</span>
              <span className="depth-wall-price">
                {formatDisplayPrice(latestOrderBook.askWallPrice, priceScale)}
              </span>
              <span className="depth-wall-notional">
                ${formatCompactValue(latestOrderBook.askWallNotional)}
              </span>
            </div>
          </div>
        )}
      </section>

      {isPerpetual && (
        <section className="panel-section">
          <div className="section-header">
            <h3>{t.microRecentLiqs}</h3>
            <span className="muted-count">
              {recentLiquidations.length === 0
                ? t.microNone
                : t.microLiqLongShort(
                    `$${formatCompactValue(String(longLiqTotal))}`,
                    `$${formatCompactValue(String(shortLiqTotal))}`,
                    recentLiquidations.length,
                  )}
            </span>
          </div>

          {recentLiquidations.length === 0 ? (
            <div className="empty-state">{t.microNone}</div>
          ) : (
            <div className="liq-list">
              {recentLiquidations.slice(0, 8).map((liq) => (
                <div className="liq-row" key={liq.eventId}>
                  <span className={`liq-side-badge side-${liq.side}`}>
                    {liq.side === "long" ? "LONG" : "SHORT"}
                  </span>
                  <span className="mono-small">
                    {formatDisplayPrice(liq.price, priceScale)}
                  </span>
                  <span className="mono-small">${formatCompactValue(liq.notional)}</span>
                  <span className="muted-count">
                    {formatLocalTimeSeconds(liq.tsEvent)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      <section className="panel-section depth-footer-section">
        <div className="item-row">
          <span className="muted-count">{t.coverageMicroLiveOnlyNote}</span>
        </div>
        {microstructureCoverage && (
          <div className="coverage-notes mono-small">
            {isPerpetual && <div>{microstructureCoverage.liquidationNote}</div>}
            <div>{microstructureCoverage.orderBookNote}</div>
          </div>
        )}
      </section>
    </div>
  );
}
