import { randomUUID } from "node:crypto";
import {
  assertDecimalStr,
  type ApprovedExecutionPlan,
  type ComponentHealthCheck,
  type DecimalStr,
  type HealthReader,
  type Instrument,
  type InstrumentHealthStatus,
  type PositionRound,
  type Principal,
  type RiskCheckStepResult,
  type RiskVerdict,
  type SizingDecision,
  type SubAccountConfig,
  type SystemHealthSummary,
  type SystemTradingMode,
  type Timeframe,
  type TradePlanPayload,
} from "@talaria/types";
import {
  bpsToRate,
  dec,
  fmtDec,
  intDec,
  ONE_DEC,
  resolveExecutionInstrumentSpec,
  roundDownToStep,
  ZERO_DEC,
} from "./decimal-math.js";
import {
  calculateIsolatedLiquidationPrice,
  calculateUnrealizedPnl,
} from "./leverage-math.js";
import { previewSizing } from "./sizer.js";
import type { TwoPhaseLedger } from "./two-phase-ledger.js";

export interface EvaluateRiskInput {
  readonly plan: TradePlanPayload;
  readonly instrument: Instrument;
  readonly subAccount: SubAccountConfig;
  readonly systemMode: SystemTradingMode;
  readonly principal: Principal;
  readonly marketPrice: DecimalStr;
  readonly markPrice?: DecimalStr;
  readonly markPricesByInstrument?:
    | ReadonlyMap<string, DecimalStr>
    | Readonly<Record<string, DecimalStr>>;
  readonly nowTs: number;
  readonly ledger: TwoPhaseLedger;
  readonly healthReader: HealthReader;
  /** When true, rejects `degraded` instrument/system health (default true for EXTERNAL_AGENT, false for HUMAN). */
  readonly blockOnDegradedHealth?: boolean;
  /** Execution key timeframes exempt from non-key viewing BACKFILLING warnings. */
  readonly keyTimeframes?: ReadonlySet<Timeframe>;
  readonly allowResize?: boolean;
  readonly dailyScriptTradesCount?: number;
  readonly dailyAutonomousTradesCount?: number;
  readonly hourlyAutonomousTradesCount?: number;
  readonly expectedFundingRatePerInterval?: DecimalStr;
  readonly slippageBps?: DecimalStr;
  readonly createPendingReserve?: boolean;
  readonly planIdOverride?: string;
  readonly roundIdOverride?: string;
}

export interface EvaluateHealthGateInput {
  readonly instrumentId: string;
  readonly healthReader: HealthReader;
  readonly blockOnDegradedHealth?: boolean;
  readonly keyTimeframes?: ReadonlySet<Timeframe>;
}

export interface HealthGateVerdict {
  readonly allowed: boolean;
  readonly code?: "INSTRUMENT_HEALTH_UNSAFE" | "HEALTH_DEGRADED_ENTRY_BLOCKED";
  readonly backfillingOnly?: boolean;
  readonly reason: string;
  readonly instrumentHealth: InstrumentHealthStatus;
  readonly systemHealth: SystemHealthSummary;
}

const DEFAULT_HEALTH_KEY_TIMEFRAMES: ReadonlySet<Timeframe> = new Set<Timeframe>([
  "1m",
  "15m",
  "1h",
  "4h",
  "1d",
]);

const KNOWN_TIMEFRAMES: ReadonlySet<string> = new Set<string>([
  "1m",
  "3m",
  "5m",
  "15m",
  "30m",
  "1h",
  "2h",
  "4h",
  "6h",
  "8h",
  "12h",
  "1d",
  "3d",
  "1w",
  "1M",
]);

function resolveCheckInstrumentAndTimeframe(check: ComponentHealthCheck): {
  readonly instrumentId?: string;
  readonly timeframe?: Timeframe;
  readonly isBarStream: boolean;
} {
  let instrumentId =
    typeof check.instrumentId === "string" && check.instrumentId.trim().length > 0
      ? check.instrumentId.trim()
      : undefined;
  const detailTf = check.details?.timeframe;
  let timeframe: Timeframe | undefined =
    typeof detailTf === "string" && KNOWN_TIMEFRAMES.has(detailTf)
      ? (detailTf as Timeframe)
      : undefined;
  let isBarStream = check.details?.kind === "bars";

  const candidates = [check.streamKey, check.componentId];
  for (const raw of candidates) {
    if (typeof raw !== "string" || raw.trim().length === 0) continue;
    const stripped = raw.startsWith("stream:") ? raw.slice("stream:".length) : raw;
    if (stripped.startsWith("deriv:")) {
      const derivInst = stripped.slice("deriv:".length).trim();
      if (instrumentId === undefined && derivInst.length > 0) {
        instrumentId = derivInst;
      }
      continue;
    }
    if (raw === check.componentId && !raw.startsWith("stream:")) {
      continue;
    }
    const lastColon = stripped.lastIndexOf(":");
    if (lastColon > 0) {
      const prefix = stripped.slice(0, lastColon).trim();
      const maybeTf = stripped.slice(lastColon + 1).trim();
      if (KNOWN_TIMEFRAMES.has(maybeTf) && prefix.length > 0) {
        if (instrumentId === undefined) instrumentId = prefix;
        if (timeframe === undefined) timeframe = maybeTf as Timeframe;
        isBarStream = true;
      }
    }
  }

  return {
    ...(instrumentId !== undefined ? { instrumentId } : {}),
    ...(timeframe !== undefined ? { timeframe } : {}),
    isBarStream,
  };
}

function isBlockingComponentCheck(
  check: ComponentHealthCheck,
  targetInstrumentId: string,
  keyTimeframes: ReadonlySet<Timeframe>,
): boolean {
  const isActionable =
    check.status === "fail" || (check.status === "warn" && check.details?.advisory !== true);
  if (!isActionable) {
    return false;
  }
  const { instrumentId: checkInstId, timeframe: checkTf, isBarStream } =
    resolveCheckInstrumentAndTimeframe(check);
  if (checkInstId !== undefined && checkInstId !== targetInstrumentId) {
    return false;
  }
  if (
    checkInstId === targetInstrumentId &&
    isBarStream &&
    checkTf !== undefined &&
    !keyTimeframes.has(checkTf) &&
    check.details?.mode === "BACKFILLING"
  ) {
    return false;
  }
  return true;
}

/**
 * Shared deterministic health gate used by both Risk Guard Step 6 and PermissionGateway.
 * HUMAN preserves legacy semantics (blocks unhealthy / pauseAlerts); EXTERNAL_AGENT sets
 * `blockOnDegradedHealth: true` so any degraded/unhealthy system or instrument state blocks new entries.
 */
export function evaluateHealthGate(input: EvaluateHealthGateInput): HealthGateVerdict {
  const instrumentHealth = input.healthReader.getInstrumentHealth(input.instrumentId);
  const systemHealth = input.healthReader.getSummary();

  if (instrumentHealth.pauseAlerts || instrumentHealth.status === "unhealthy") {
    return {
      allowed: false,
      code: "INSTRUMENT_HEALTH_UNSAFE",
      reason:
        instrumentHealth.degradedNotice ??
        `Instrument ${input.instrumentId} health status is ${instrumentHealth.status}`,
      instrumentHealth,
      systemHealth,
    };
  }

  if (input.blockOnDegradedHealth === true) {
    const instNotice = instrumentHealth.degradedNotice?.trim() || null;
    const hasBlockingInstAnomaly =
      instrumentHealth.activeAnomalies.length > 0
        ? instrumentHealth.activeAnomalies.some(
            (a) =>
              a.severity === "error" ||
              a.severity === "critical" ||
              a.metadata?.advisory !== true,
          )
        : instrumentHealth.activeAnomalyCount > 0;
    if (
      instrumentHealth.status !== "healthy" ||
      hasBlockingInstAnomaly ||
      instNotice !== null
    ) {
      return {
        allowed: false,
        code: "HEALTH_DEGRADED_ENTRY_BLOCKED",
        reason: instNotice
          ? `Instrument ${input.instrumentId} health is ${instrumentHealth.status}: ${instNotice}`
          : `Instrument ${input.instrumentId} health status is ${instrumentHealth.status}`,
        instrumentHealth,
        systemHealth,
      };
    }

    const effectiveKeyTimeframes = input.keyTimeframes ?? DEFAULT_HEALTH_KEY_TIMEFRAMES;
    const activeSysAnomalies = input.healthReader.listAnomalies({ status: "active" });
    const blockingChecks = systemHealth.checks.filter((c) =>
      isBlockingComponentCheck(c, input.instrumentId, effectiveKeyTimeframes),
    );
    const blockingCheck = blockingChecks[0];
    const blockingSysAnomaly = activeSysAnomalies.find(
      (a) =>
        (a.severity === "error" ||
          a.severity === "critical" ||
          a.metadata?.advisory !== true) &&
        (!a.instrumentId || a.instrumentId === input.instrumentId),
    );
    const hasConcreteHealthItems =
      systemHealth.checks.length > 0 || activeSysAnomalies.length > 0;
    const sysNotice = systemHealth.summaryNotice?.trim() || null;
    const blockedBySummaryFallback =
      !hasConcreteHealthItems &&
      (systemHealth.status !== "healthy" ||
        systemHealth.counts.activeTotal > 0 ||
        sysNotice !== null);

    if (
      blockingSysAnomaly !== undefined ||
      blockingCheck !== undefined ||
      blockedBySummaryFallback
    ) {
      const backfillingOnly =
        blockingSysAnomaly === undefined &&
        !blockedBySummaryFallback &&
        blockingChecks.length > 0 &&
        blockingChecks.every((c) => c.details?.mode === "BACKFILLING");
      const detail =
        blockingSysAnomaly !== undefined
          ? `[${blockingSysAnomaly.severity.toUpperCase()}] ${blockingSysAnomaly.code}: ${blockingSysAnomaly.message}`
          : blockingCheck !== undefined
            ? `component ${blockingCheck.componentId} (${blockingCheck.status})${blockingCheck.message ? `: ${blockingCheck.message}` : ""}`
            : (sysNotice ?? `${systemHealth.counts.activeTotal} active system anomaly(s)`);
      return {
        allowed: false,
        code: "HEALTH_DEGRADED_ENTRY_BLOCKED",
        ...(backfillingOnly ? { backfillingOnly: true } : {}),
        reason: `System health is ${systemHealth.status}: ${detail}`,
        instrumentHealth,
        systemHealth,
      };
    }
  }

  return {
    allowed: true,
    reason: `Instrument health ${instrumentHealth.status}`,
    instrumentHealth,
    systemHealth,
  };
}

export interface EvaluateBarrierIncreaseInput {
  readonly round: PositionRound;
  readonly instrument: Instrument;
  readonly subAccount: SubAccountConfig;
  readonly accountEquity: DecimalStr;
  readonly markPrice: DecimalStr;
  readonly newStopLossPrice: DecimalStr;
  readonly humanConfirmedRiskIncrease?: boolean;
}

function isStepAligned(value: DecimalStr, step: DecimalStr): boolean {
  const v = dec(value);
  const s = dec(step);
  if (s.lte("0")) return false;
  return v.mod(s).isZero();
}

function isProtectiveStopAtOrBeyondBreakeven(round: PositionRound): boolean {
  const stop = dec(round.stopLossPrice);
  const entry = dec(round.entryAvgPrice);
  if (entry.lte("0")) {
    return false;
  }
  return round.direction === "long" ? stop.gte(entry) : stop.lte(entry);
}

function computeRoundOpenRiskR(
  round: PositionRound,
  equity: DecimalStr,
  defaultRUnitPct: DecimalStr,
): ReturnType<typeof dec> {
  if (isProtectiveStopAtOrBeyondBreakeven(round)) {
    return dec("0");
  }
  const eq = dec(equity);
  const rPct = dec(defaultRUnitPct);
  if (eq.lte("0") || rPct.lte("0")) {
    return dec("0");
  }
  const oneR = eq.times(rPct.dividedBy(dec("100")));
  if (oneR.lte("0")) {
    return dec("0");
  }
  const entry = dec(round.entryAvgPrice).gt("0")
    ? dec(round.entryAvgPrice)
    : dec(round.plannedEntryPrice);
  const stop = dec(round.stopLossPrice);
  const riskAmt = entry.minus(stop).abs().times(dec(round.currentQty));
  return riskAmt.dividedBy(oneR);
}

function lookupMarkPrice(
  markPricesByInstrument:
    | ReadonlyMap<string, DecimalStr>
    | Readonly<Record<string, DecimalStr>>
    | undefined,
  instrumentId: string,
): DecimalStr | undefined {
  if (!markPricesByInstrument) {
    return undefined;
  }
  if (typeof (markPricesByInstrument as ReadonlyMap<string, DecimalStr>).get === "function") {
    return (markPricesByInstrument as ReadonlyMap<string, DecimalStr>).get(instrumentId);
  }
  const record = markPricesByInstrument as Readonly<Record<string, DecimalStr>>;
  return Object.prototype.hasOwnProperty.call(record, instrumentId)
    ? record[instrumentId]
    : undefined;
}

export function evaluateRiskPipeline(input: EvaluateRiskInput): RiskVerdict {
  const {
    plan,
    instrument,
    subAccount,
    systemMode,
    principal,
    marketPrice,
    nowTs,
    ledger,
    healthReader,
  } = input;
  const markPrice = input.markPrice ?? marketPrice;
  const spec = resolveExecutionInstrumentSpec(instrument);
  const steps: RiskCheckStepResult[] = [];
  const source = plan.source ?? (principal === "EXTERNAL_AGENT" ? "AI" : "HUMAN");
  const isAddOn = plan.isAddOn === true;

  const deny = (step: number, name: string, code: string, message: string, sizing?: SizingDecision): RiskVerdict => {
    steps.push({ step, name, passed: false, code, message });
    return {
      status: "DENY",
      code,
      reason: message,
      steps,
      ...(sizing ? { sizing } : {}),
    };
  };

  // Step 1: System mode, circuit breakers, SCRIPT live pre-authorization, and mandatory valid SL geometry
  if (systemMode !== "ACTIVE") {
    return deny(1, "system_mode_and_geometry", "SYSTEM_MODE_NOT_ACTIVE", `System mode is ${systemMode}; new risk requires ACTIVE`);
  }
  if (!subAccount.active) {
    return deny(1, "system_mode_and_geometry", "SUB_ACCOUNT_INACTIVE", `Sub-account ${subAccount.subAccountId} is inactive`);
  }
  if (principal === "EXTERNAL_AGENT") {
    if (subAccount.mode !== "paper" || subAccount.agentAutonomyMode !== "PAPER_AUTONOMOUS") {
      return deny(
        1,
        "system_mode_and_geometry",
        "EXTERNAL_AGENT_CANNOT_EXECUTE",
        subAccount.mode !== "paper"
          ? `EXTERNAL_AGENT cannot directly execute trades on ${subAccount.mode} sub-account ${subAccount.subAccountId} (ADR-0012 live red line)`
          : `EXTERNAL_AGENT cannot directly execute trades when sub-account ${subAccount.subAccountId} agentAutonomyMode is ${subAccount.agentAutonomyMode ?? "DRAFT_ONLY"}`,
      );
    }
    if (
      subAccount.autonomousAllowedInstruments &&
      subAccount.autonomousAllowedInstruments.length > 0 &&
      !subAccount.autonomousAllowedInstruments.includes(instrument.instrumentId)
    ) {
      return deny(
        1,
        "system_mode_and_geometry",
        "AUTONOMOUS_INSTRUMENT_NOT_ALLOWED",
        `Instrument ${instrument.instrumentId} is not in autonomousAllowedInstruments for ${subAccount.subAccountId}`,
      );
    }
    const maxDailyAutonomous = subAccount.maxDailyAutonomousTrades ?? 12;
    if ((input.dailyAutonomousTradesCount ?? 0) >= maxDailyAutonomous) {
      return deny(
        1,
        "system_mode_and_geometry",
        "AUTONOMOUS_DAILY_TRADE_LIMIT",
        `Autonomous daily trade limit (${maxDailyAutonomous}) reached for ${subAccount.subAccountId}`,
      );
    }
    const maxHourlyAutonomous = subAccount.maxHourlyAutonomousTrades ?? 3;
    if ((input.hourlyAutonomousTradesCount ?? 0) >= maxHourlyAutonomous) {
      return deny(
        1,
        "system_mode_and_geometry",
        "AUTONOMOUS_HOURLY_TRADE_LIMIT",
        `Autonomous hourly trade limit (${maxHourlyAutonomous}) reached for ${subAccount.subAccountId}`,
      );
    }
  }

  const walletBalances = ledger.getBalanceSnapshot(
    subAccount.subAccountId,
    subAccount.venue,
    subAccount.quoteAsset,
    nowTs,
  );
  const availableDec = dec(walletBalances.balances.ASSET_AVAILABLE);
  const lockedDec = dec(walletBalances.balances.ASSET_MARGIN_LOCKED);
  const pendingDec = dec(walletBalances.balances.ASSET_PENDING_RESERVE);
  const activeRounds = ledger.listRounds({
    subAccountId: subAccount.subAccountId,
    activeOnly: true,
  });

  let totalUnrealized = dec("0");
  let currentOpenNotional = dec("0");
  for (const r of activeRounds) {
    const qty = dec(r.currentQty);
    if (qty.gt("0")) {
      const refPx =
        r.instrumentId === instrument.instrumentId
          ? markPrice
          : (lookupMarkPrice(input.markPricesByInstrument, r.instrumentId) ?? r.entryAvgPrice);
      totalUnrealized = totalUnrealized.plus(
        dec(
          calculateUnrealizedPnl({
            direction: r.direction,
            entryAvgPrice: r.entryAvgPrice,
            currentQty: r.currentQty,
            markPrice: refPx,
          }),
        ),
      );
      currentOpenNotional = currentOpenNotional.plus(qty.times(dec(refPx)));
    }
  }
  const equityDec = availableDec.plus(lockedDec).plus(pendingDec).plus(totalUnrealized);
  if (equityDec.lte("0")) {
    return deny(1, "system_mode_and_geometry", "INSUFFICIENT_EQUITY", "Account equity must be positive");
  }
  const equityStr = fmtDec(equityDec);

  const stats = ledger.getSubAccountRiskStats(subAccount.subAccountId, nowTs);
  if (stats.consecutiveLosses >= subAccount.maxConsecutiveLosses) {
    return deny(
      1,
      "system_mode_and_geometry",
      "CONSECUTIVE_LOSS_BREAKER",
      `Consecutive losses (${stats.consecutiveLosses}) reached limit (${subAccount.maxConsecutiveLosses})`,
    );
  }
  const peakEq = dec(stats.peakEquity).gt(equityDec) ? dec(stats.peakEquity) : equityDec;
  if (peakEq.gt("0")) {
    const ddPct = peakEq.minus(equityDec).dividedBy(peakEq).times(dec("100"));
    if (ddPct.gte(dec(subAccount.peakDrawdownSoftPct))) {
      return deny(
        1,
        "system_mode_and_geometry",
        "DRAWDOWN_CIRCUIT_BREAKER",
        `Account drawdown ${fmtDec(ddPct)}% exceeded limit ${subAccount.peakDrawdownSoftPct}%`,
      );
    }
  }
  const dailyLossAmt = dec(stats.dailyPnl);
  if (dailyLossAmt.lt("0")) {
    const dailyLossPct = dailyLossAmt.abs().dividedBy(peakEq).times(dec("100"));
    if (dailyLossPct.gte(dec(subAccount.dailyLossLimitPct))) {
      return deny(
        1,
        "system_mode_and_geometry",
        "DAILY_LOSS_LIMIT_BREAKER",
        `Daily loss ${fmtDec(dailyLossPct)}% exceeded limit ${subAccount.dailyLossLimitPct}%`,
      );
    }
  }

  // SCRIPT live execution authorization rule (ADR-0012 §1.3)
  if (subAccount.mode === "live" && source === "SCRIPT" && !plan.draftId) {
    if (!plan.strategyId || !plan.strategyVersionHash) {
      return deny(
        1,
        "system_mode_and_geometry",
        "SCRIPT_LIVE_NOT_AUTHORIZED",
        "SCRIPT live execution requires pre-authorized strategyId and strategyVersionHash or human-approved Proposal Draft",
      );
    }
    const auth = ledger.findScriptAuthorization(
      subAccount.subAccountId,
      plan.strategyId,
      plan.strategyVersionHash,
    );
    if (!auth) {
      return deny(
        1,
        "system_mode_and_geometry",
        "SCRIPT_LIVE_NOT_AUTHORIZED",
        `No active live pre-authorization for strategy ${plan.strategyId}@${plan.strategyVersionHash}`,
      );
    }
    if ((input.dailyScriptTradesCount ?? 0) >= auth.maxDailyTrades) {
      return deny(
        1,
        "system_mode_and_geometry",
        "SCRIPT_DAILY_TRADE_LIMIT",
        "SCRIPT live daily trade limit reached",
      );
    }
  }

  if (plan.entryType === "STOP_MARKET") {
    if (!plan.entryPrice) {
      return deny(
        1,
        "system_mode_and_geometry",
        "MISSING_STOP_ENTRY_PRICE",
        "STOP_MARKET entry requires explicit entryPrice",
      );
    }
    const marketDec = dec(marketPrice);
    const stopEntryDec = dec(plan.entryPrice);
    if (plan.direction === "long" ? stopEntryDec.lte(marketDec) : stopEntryDec.gte(marketDec)) {
      return deny(
        1,
        "system_mode_and_geometry",
        "STOP_ENTRY_WOULD_IMMEDIATELY_TRIGGER",
        `${plan.direction} STOP_MARKET entryPrice (${plan.entryPrice}) must be strictly ${plan.direction === "long" ? "above" : "below"} market price (${marketPrice})`,
      );
    }
  }
  const refEntryPrice =
    plan.entryType === "MARKET"
      ? marketPrice
      : (plan.entryPrice ?? marketPrice);
  const entryDec = dec(refEntryPrice);
  // An add-on does not amend the round's hard stop. Size and approve against
  // the same protection that the execution engine will use for the combined qty.
  const existing = activeRounds.find((r) => r.instrumentId === instrument.instrumentId);
  const exits = isAddOn && existing?.direction === plan.direction ? existing : plan;
  // Without a shared target the proposed target still has to pass the existing
  // minimum-R gate, but cannot create a TP order on an already open round.
  const targets = exits.takeProfitTargets?.length ? exits.takeProfitTargets : plan.takeProfitTargets;
  const stopLossPrice = exits.stopLossPrice;
  const stopDec = dec(stopLossPrice);
  for (const price of new Set([plan.stopLossPrice, stopLossPrice])) {
    const stop = dec(price);
    if (entryDec.lte("0") || stop.lte("0")) {
      return deny(1, "system_mode_and_geometry", "INVALID_STOP_GEOMETRY", "Entry and stop loss prices must be positive");
    }
    if (plan.direction === "long" ? stop.gte(entryDec) : stop.lte(entryDec)) {
      return deny(
        1,
        "system_mode_and_geometry",
        "INVALID_STOP_GEOMETRY",
        `${plan.direction} stopLossPrice (${price}) must be strictly ${plan.direction === "long" ? "below" : "above"} entry (${refEntryPrice})`,
      );
    }
  }
  for (const tp of targets ?? []) {
    const tpDec = dec(tp.price);
    if (plan.direction === "long" && tpDec.lte(entryDec)) {
      return deny(1, "system_mode_and_geometry", "INVALID_TP_GEOMETRY", "Long take-profit must be above entry");
    }
    if (plan.direction === "short" && tpDec.gte(entryDec)) {
      return deny(1, "system_mode_and_geometry", "INVALID_TP_GEOMETRY", "Short take-profit must be below entry");
    }
  }
  steps.push({ step: 1, name: "system_mode_and_geometry", passed: true, message: "System ACTIVE and geometry valid" });

  // Step 2: Sizing, maxSingleRPct, composite leverage redline, and Instrument spec bounds
  const primaryTpPrice =
    targets && targets.length > 0
      ? targets[0]!.price
      : undefined;
  const makerEntry = plan.entryType === "POST_ONLY" || plan.entryType === "LIMIT";
  const slippageBps = input.slippageBps ?? assertDecimalStr("5");

  let sizing: SizingDecision;
  try {
    sizing = previewSizing({
      request: {
        subAccountId: subAccount.subAccountId,
        instrumentId: instrument.instrumentId,
        direction: plan.direction,
        entryPrice: refEntryPrice,
        stopLossPrice,
        ...(primaryTpPrice ? { takeProfitPrice: primaryTpPrice } : {}),
        sizingMode: plan.sizingMode,
        ...(plan.rUnitPct ? { rUnitPct: plan.rUnitPct } : {}),
        ...(plan.fixedNotional ? { fixedNotional: plan.fixedNotional } : {}),
        ...(plan.fixedQty ? { fixedQty: plan.fixedQty } : {}),
        ...(plan.leverage ? { leverage: plan.leverage } : {}),
        ...(plan.marginMode ? { marginMode: plan.marginMode } : {}),
        ...(plan.probeRatio ? { probeRatio: plan.probeRatio } : {}),
        ...(plan.volatilityPercentile ? { volatilityPercentile: plan.volatilityPercentile } : {}),
        makerEntry,
        slippageBps,
      },
      instrument,
      accountEquity: equityStr,
      subAccount,
      currentOpenNotional: fmtDec(currentOpenNotional),
      referenceMarkPrice: markPrice,
    });
  } catch (error) {
    return deny(
      2,
      "sizing_and_instrument_specs",
      "SIZING_ERROR",
      error instanceof Error ? error.message : String(error),
    );
  }

  const requestedQty = sizing.qty;
  let approvedQty = sizing.qty;
  let resized = sizing.clampedByLeverageRedline;

  const maxSingleRAmount = equityDec.times(dec(subAccount.maxSingleRPct).dividedBy(dec("100")));
  let effectiveRiskAmount = dec(sizing.riskAmount);
  if (effectiveRiskAmount.gt(maxSingleRAmount)) {
    if (input.allowResize === false) {
      return deny(
        2,
        "sizing_and_instrument_specs",
        "MAX_SINGLE_R_EXCEEDED",
        `Risk ${sizing.riskAmount} exceeds maxSingleRPct ${subAccount.maxSingleRPct}%`,
        sizing,
      );
    }
    const unitRisk = dec(sizing.qty).gt("0")
      ? effectiveRiskAmount.dividedBy(dec(sizing.qty))
      : dec("1");
    const cappedQty = roundDownToStep(maxAllowedQtyFromBudget(maxSingleRAmount, unitRisk), instrument.qtyStep);
    if (dec(cappedQty).lte("0")) {
      return deny(
        2,
        "sizing_and_instrument_specs",
        "MAX_SINGLE_R_EXCEEDED",
        "Resized quantity below minimum qty step",
        sizing,
      );
    }
    approvedQty = cappedQty;
    resized = true;
  }

  // Recompute final metrics for approvedQty if resized
  if (approvedQty !== sizing.qty) {
    sizing = previewSizing({
      request: {
        subAccountId: subAccount.subAccountId,
        instrumentId: instrument.instrumentId,
        direction: plan.direction,
        entryPrice: refEntryPrice,
        stopLossPrice,
        ...(primaryTpPrice ? { takeProfitPrice: primaryTpPrice } : {}),
        sizingMode: "fixed_qty",
        fixedQty: approvedQty,
        ...(plan.leverage ? { leverage: plan.leverage } : {}),
        marginMode: plan.marginMode ?? subAccount.marginMode,
        ...(plan.volatilityPercentile ? { volatilityPercentile: plan.volatilityPercentile } : {}),
        makerEntry,
        slippageBps,
      },
      instrument,
      accountEquity: equityStr,
      subAccount,
      currentOpenNotional: fmtDec(currentOpenNotional),
      referenceMarkPrice: markPrice,
    });
    approvedQty = sizing.qty;
    effectiveRiskAmount = dec(sizing.riskAmount);
  }

  sizing = { ...sizing, riskPct: fmtDec(effectiveRiskAmount.dividedBy(equityDec).times(dec("100"))) };

  if (subAccount.mode === "live" && source === "SCRIPT" && !plan.draftId && plan.strategyId && plan.strategyVersionHash) {
    const auth = ledger.findScriptAuthorization(
      subAccount.subAccountId,
      plan.strategyId,
      plan.strategyVersionHash,
    );
    if (auth) {
      if (dec(sizing.notional).gt(dec(auth.maxNotional))) {
        return deny(
          2,
          "sizing_and_instrument_specs",
          "SCRIPT_MAX_NOTIONAL_EXCEEDED",
          `Notional ${sizing.notional} exceeds script pre-authorization limit ${auth.maxNotional}`,
          sizing,
        );
      }
      const singleRPctUsed = effectiveRiskAmount.dividedBy(equityDec).times(dec("100"));
      if (singleRPctUsed.gt(dec(auth.maxSingleRPct))) {
        return deny(
          2,
          "sizing_and_instrument_specs",
          "SCRIPT_MAX_R_EXCEEDED",
          `Risk ${fmtDec(singleRPctUsed)}% exceeds script pre-authorization limit ${auth.maxSingleRPct}%`,
          sizing,
        );
      }
    }
  }

  const approvedQtyDec = dec(approvedQty);
  if (approvedQtyDec.lt(dec(spec.minQty))) {
    return deny(
      2,
      "sizing_and_instrument_specs",
      "QTY_BELOW_MIN_QTY",
      `Quantity ${approvedQty} is below instrument minQty ${spec.minQty}`,
      sizing,
    );
  }
  if (approvedQtyDec.gt(dec(spec.maxQty))) {
    return deny(
      2,
      "sizing_and_instrument_specs",
      "QTY_ABOVE_MAX_QTY",
      `Quantity ${approvedQty} exceeds instrument maxQty ${spec.maxQty}`,
      sizing,
    );
  }
  if (dec(sizing.notional).lt(dec(spec.minNotional))) {
    return deny(
      2,
      "sizing_and_instrument_specs",
      "NOTIONAL_BELOW_MIN",
      `Notional ${sizing.notional} is below instrument minNotional ${spec.minNotional}`,
      sizing,
    );
  }
  if (!isStepAligned(approvedQty, instrument.qtyStep)) {
    return deny(
      2,
      "sizing_and_instrument_specs",
      "QTY_STEP_INVALID",
      `Quantity ${approvedQty} is not aligned to qtyStep ${instrument.qtyStep}`,
      sizing,
    );
  }
  if (plan.entryType !== "MARKET" && plan.entryPrice && !isStepAligned(plan.entryPrice, instrument.priceTick)) {
    return deny(
      2,
      "sizing_and_instrument_specs",
      "PRICE_TICK_INVALID",
      `Entry price ${plan.entryPrice} is not aligned to priceTick ${instrument.priceTick}`,
      sizing,
    );
  }
  steps.push({
    step: 2,
    name: "sizing_and_instrument_specs",
    passed: true,
    message: resized ? `Resized qty from ${requestedQty} to ${approvedQty}` : `Sized qty=${approvedQty}`,
  });

  // Step 3: Single active PositionRound invariant, no-add-to-loser, positive pyramid, & portfolio sum R_open
  let targetRound: PositionRound | null = null;
  if (existing) {
    if (existing.direction !== plan.direction) {
      return deny(
        3,
        "position_round_and_portfolio_exposure",
        "OPPOSITE_POSITION_OPEN",
        `Opposite ${existing.direction} round ${existing.roundId} is active on ${instrument.instrumentId}`,
        sizing,
      );
    }
    if (!isAddOn) {
      return deny(
        3,
        "position_round_and_portfolio_exposure",
        "ACTIVE_ROUND_EXISTS",
        `Same-direction round ${existing.roundId} is already open; set isAddOn=true to pyramid`,
        sizing,
      );
    }
    if (plan.targetRoundId && plan.targetRoundId !== existing.roundId) {
      return deny(
        3,
        "position_round_and_portfolio_exposure",
        "TARGET_ROUND_MISMATCH",
        `targetRoundId ${plan.targetRoundId} does not match active round ${existing.roundId}`,
        sizing,
      );
    }
    targetRound = existing;

    const unrealizedOnRound = dec(
      calculateUnrealizedPnl({
        direction: existing.direction,
        entryAvgPrice: existing.entryAvgPrice,
        currentQty: existing.currentQty,
        markPrice,
      }),
    );
    const stopMovedPastEntry = isProtectiveStopAtOrBeyondBreakeven(existing);
    if (unrealizedOnRound.lte("0") && !stopMovedPastEntry) {
      return deny(
        3,
        "position_round_and_portfolio_exposure",
        "NO_ADD_TO_LOSING_POSITION",
        "Adding to a losing or non-profitable position without breakeven stop protection is strictly forbidden",
        sizing,
      );
    }

    if (dec(approvedQty).gte(dec(existing.lastEntrySliceQty))) {
      return deny(
        3,
        "position_round_and_portfolio_exposure",
        "PYRAMID_NOT_DECREASING",
        `Positive pyramid add-on qty (${approvedQty}) must be strictly smaller than previous slice (${existing.lastEntrySliceQty})`,
        sizing,
      );
    }
  } else if (isAddOn) {
    return deny(
      3,
      "position_round_and_portfolio_exposure",
      "NO_ACTIVE_ROUND_FOR_ADDON",
      "isAddOn=true requires an existing active PositionRound",
      sizing,
    );
  }

  let openPortfolioR = dec("0");
  for (const r of activeRounds) {
    openPortfolioR = openPortfolioR.plus(
      computeRoundOpenRiskR(r, equityStr, subAccount.defaultRUnitPct),
    );
  }
  const oneRAmount = equityDec.times(dec(subAccount.defaultRUnitPct).dividedBy(dec("100")));
  const newTradeR = oneRAmount.gt("0") ? effectiveRiskAmount.dividedBy(oneRAmount) : dec("0");
  const totalPortfolioR = openPortfolioR.plus(newTradeR);
  if (totalPortfolioR.gt(dec(subAccount.maxOpenRiskR))) {
    return deny(
      3,
      "position_round_and_portfolio_exposure",
      "PORTFOLIO_OPEN_RISK_EXCEEDED",
      `Total open risk ${fmtDec(totalPortfolioR)}R exceeds maxOpenRiskR ${subAccount.maxOpenRiskR}R`,
      sizing,
    );
  }
  if (plan.correlationCluster) {
    // Cluster cap applies conservatively across open exposure
    if (totalPortfolioR.gt(dec(subAccount.maxClusterRiskR))) {
      return deny(
        3,
        "position_round_and_portfolio_exposure",
        "CLUSTER_RISK_EXCEEDED",
        `Cluster ${plan.correlationCluster} risk ${fmtDec(totalPortfolioR)}R exceeds maxClusterRiskR ${subAccount.maxClusterRiskR}R`,
        sizing,
      );
    }
  }
  steps.push({
    step: 3,
    name: "position_round_and_portfolio_exposure",
    passed: true,
    message: `Portfolio open risk ${fmtDec(totalPortfolioR)}R <= ${subAccount.maxOpenRiskR}R`,
  });

  // Step 4: Margin availability & Mark Price tiered liquidation safety distance
  const requiredReserve = dec(sizing.initialMargin).plus(dec(sizing.feeReserve));
  if (availableDec.lt(requiredReserve)) {
    return deny(
      4,
      "margin_and_liquidation_safety",
      "INSUFFICIENT_AVAILABLE_MARGIN",
      `Available ${fmtDec(availableDec)} < required margin+fee reserve ${fmtDec(requiredReserve)}`,
      sizing,
    );
  }

  const effectiveLeverage = sizing.appliedLeverage;
  const estLiqPrice = calculateIsolatedLiquidationPrice({
    direction: plan.direction,
    entryPrice: refEntryPrice,
    qty: approvedQty,
    lockedMargin: sizing.initialMargin,
    brackets: spec.leverageBrackets,
    liquidationFeeRate: spec.liquidationFeeRate,
  });
  const markDec = dec(markPrice);
  const liqDec = dec(estLiqPrice);
  if (liqDec.gt("0")) {
    const triggersSlFirst =
      plan.direction === "long" ? stopDec.gt(liqDec) : stopDec.lt(liqDec);
    if (!triggersSlFirst) {
      return deny(
        4,
        "margin_and_liquidation_safety",
        "LIQUIDATION_BEFORE_STOP_LOSS",
        `Stop loss ${stopLossPrice} is past estimated liquidation price ${estLiqPrice}`,
        sizing,
      );
    }
    const bufferPct = stopDec.minus(liqDec).abs().dividedBy(markDec).times(dec("100"));
    if (bufferPct.lt(dec(subAccount.liqSafetyBufferPct))) {
      return deny(
        4,
        "margin_and_liquidation_safety",
        "LIQUIDATION_BUFFER_TOO_SMALL",
        `SL-to-liquidation buffer ${fmtDec(bufferPct)}% < required ${subAccount.liqSafetyBufferPct}%`,
        sizing,
      );
    }
  }
  steps.push({
    step: 4,
    name: "margin_and_liquidation_safety",
    passed: true,
    message: `Available reserve ok and SL clears estLiqPrice=${estLiqPrice} at ${effectiveLeverage}x (${sizing.leverageMode})`,
  });

  // Step 5: Full-cost net R:R gate
  if (targets && targets.length > 0) {
    let weightedNetRR = dec("0");
    let totalRatio = dec("0");
    let minTargetNetRR: ReturnType<typeof dec> | null = null;
    for (const tp of targets) {
      const ratio = dec(tp.ratioPct);
      totalRatio = totalRatio.plus(ratio);
      const reward =
        plan.direction === "long"
          ? dec(tp.price).minus(entryDec)
          : entryDec.minus(dec(tp.price));
      const stopDist = entryDec.minus(stopDec).abs();
      const entryFric = entryDec.times(
        (makerEntry ? dec(spec.defaultMakerFeeRate) : dec(spec.defaultTakerFeeRate)).plus(
          bpsToRate(slippageBps),
        ),
      );
      const exitFric = dec(tp.price).times(
        dec(spec.defaultTakerFeeRate).plus(bpsToRate(slippageBps)),
      );
      const stopExitFric = stopDec.times(
        dec(spec.defaultTakerFeeRate).plus(bpsToRate(slippageBps)),
      );
      const fundIntervals =
        exits.maxHoldingMs && instrument.fundingIntervalHours
          ? Math.ceil(exits.maxHoldingMs / (instrument.fundingIntervalHours * 3_600_000))
          : 0;
      const fundingDragPerUnit =
        fundIntervals > 0
          ? entryDec
              .times(dec(input.expectedFundingRatePerInterval ?? "0.0001"))
              .times(intDec(fundIntervals))
          : dec("0");
      const netReward = reward.minus(entryFric).minus(exitFric).minus(fundingDragPerUnit);
      const riskPerUnit = stopDist.plus(entryFric).plus(stopExitFric);
      const rr = riskPerUnit.gt("0") ? netReward.dividedBy(riskPerUnit) : dec("0");
      if (minTargetNetRR === null || rr.lt(minTargetNetRR)) {
        minTargetNetRR = rr;
      }
      weightedNetRR = weightedNetRR.plus(rr.times(ratio));
    }
    const finalNetRR = totalRatio.gt("0") ? weightedNetRR.dividedBy(totalRatio) : dec("0");
    sizing = { ...sizing, netRR: exits.takeProfitTargets?.length ? fmtDec(finalNetRR) : undefined };
    if (exits.trailingStop?.enabled === true && totalRatio.gt("0") && totalRatio.lt(dec("100"))) {
      const floorNetRR = minTargetNetRR ?? dec("0");
      if (!floorNetRR.gt("0")) {
        return deny(
          5,
          "net_rr_gate",
          "INSUFFICIENT_NET_RR",
          `Partial take-profit net R:R ${fmtDec(floorNetRR)} must be positive after full-cost friction`,
          sizing,
        );
      }
      steps.push({
        step: 5,
        name: "net_rr_gate",
        passed: true,
        message: `Partial take-profit (${fmtDec(totalRatio)}% @ net R:R ${fmtDec(finalNetRR)}) with trailing stop enabled on remaining ${fmtDec(dec("100").minus(totalRatio))}%`,
      });
    } else {
      if (finalNetRR.lt(dec(subAccount.minNetRR))) {
        return deny(
          5,
          "net_rr_gate",
          "INSUFFICIENT_NET_RR",
          `Full-cost net R:R ${fmtDec(finalNetRR)} is below minNetRR ${subAccount.minNetRR}`,
          sizing,
        );
      }
      steps.push({
        step: 5,
        name: "net_rr_gate",
        passed: true,
        message: `Full-cost net R:R ${fmtDec(finalNetRR)} >= ${subAccount.minNetRR}`,
      });
    }
  } else {
    steps.push({
      step: 5,
      name: "net_rr_gate",
      passed: true,
      message: "No fixed take-profit targets; trailing/time exit enabled",
    });
  }

  // Step 6: Instrument & system data health gate
  const blockOnDegraded = input.blockOnDegradedHealth ?? (principal === "EXTERNAL_AGENT");
  const healthGate = evaluateHealthGate({
    instrumentId: instrument.instrumentId,
    healthReader,
    blockOnDegradedHealth: blockOnDegraded,
    ...(input.keyTimeframes ? { keyTimeframes: input.keyTimeframes } : {}),
  });
  if (!healthGate.allowed) {
    return deny(
      6,
      "instrument_health_gate",
      healthGate.code ?? "INSTRUMENT_HEALTH_UNSAFE",
      healthGate.reason,
      sizing,
    );
  }
  steps.push({
    step: 6,
    name: "instrument_health_gate",
    passed: true,
    message: healthGate.reason,
  });

  // Step 7: Atomic two-phase pending reserve + immutable ApprovedExecutionPlan
  const planId = input.planIdOverride ?? `plan-${randomUUID()}`;
  const roundId = targetRound?.roundId ?? input.roundIdOverride ?? `round-${randomUUID()}`;
  const pendingTransferId = `pend-${planId}`;
  const reserveAmount = fmtDec(requiredReserve);
  let ledgerSeq = ledger.getCurrentSeq();

  if (input.createPendingReserve !== false) {
    const transfer = ledger.createPendingReserve({
      transferId: pendingTransferId,
      subAccountId: subAccount.subAccountId,
      venue: subAccount.venue,
      asset: subAccount.quoteAsset,
      purpose: isAddOn ? "ADD_ON_RESERVE" : "ENTRY_RESERVE",
      roundId,
      amount: reserveAmount,
      expiresAtTs: plan.validUntilTs,
      tsUtc: nowTs,
    });
    ledgerSeq = transfer.seq;
  }

  steps.push({
    step: 7,
    name: "atomic_ledger_reserve",
    passed: true,
    message: `Reserved ${reserveAmount} ${subAccount.quoteAsset} (seq=${ledgerSeq})`,
  });

  const approvedPlan: ApprovedExecutionPlan = Object.freeze({
    planId,
    roundId,
    subAccountId: subAccount.subAccountId,
    instrumentId: instrument.instrumentId,
    direction: plan.direction,
    entryType: plan.entryType,
    entryPrice: fmtDec(entryDec),
    ...(plan.entryBandLow ? { entryBandLow: plan.entryBandLow } : {}),
    ...(plan.entryBandHigh ? { entryBandHigh: plan.entryBandHigh } : {}),
    stopLossPrice,
    qty: approvedQty,
    notional: sizing.notional,
    initialMargin: sizing.initialMargin,
    feeReserve: sizing.feeReserve,
    riskAmount: sizing.riskAmount,
    leverage: effectiveLeverage,
    marginMode: plan.marginMode ?? subAccount.marginMode,
    source,
    principal,
    ...(plan.snapshotId ? { snapshotId: plan.snapshotId } : {}),
    ...(plan.originDraftId ? { originDraftId: plan.originDraftId } : {}),
    ...(plan.draftId ? { draftId: plan.draftId } : {}),
    ...(plan.strategyId ? { strategyId: plan.strategyId } : {}),
    ...(plan.strategyVersionHash ? { strategyVersionHash: plan.strategyVersionHash } : {}),
    isAddOn,
    ...(plan.probeRatio ? { probeRatio: plan.probeRatio } : {}),
    exitBarriers: {
      stopLossPrice,
      stopOrderType: "STOP_MARKET" as const,
      takeProfitTargets: [...(exits.takeProfitTargets ?? [])],
      ...(exits.trailingStop ? { trailingStop: exits.trailingStop } : {}),
      ...(exits.maxHoldingMs !== undefined ? { maxHoldingMs: exits.maxHoldingMs } : {}),
    },
    pendingTransferId,
    ledgerSeq,
    tsDecision: nowTs,
    expiresAtTs: plan.validUntilTs,
  });

  return {
    status: resized ? "RESIZE" : "ALLOW",
    reason: resized
      ? `Approved with risk-capped resize from ${requestedQty} to ${approvedQty}`
      : "Approved by 7-step deterministic Risk Guard",
    steps,
    sizing,
    requestedQty,
    approvedQty,
    approvedPlan,
  };
}

function maxAllowedQtyFromBudget(
  budget: ReturnType<typeof dec>,
  unitRisk: ReturnType<typeof dec>,
): ReturnType<typeof dec> {
  if (unitRisk.lte("0")) {
    return dec("0");
  }
  return budget.dividedBy(unitRisk);
}

export function evaluateStopWideningRisk(input: EvaluateBarrierIncreaseInput): {
  readonly allowed: boolean;
  readonly code?: string;
  readonly reason: string;
} {
  if (!input.humanConfirmedRiskIncrease) {
    return {
      allowed: false,
      code: "CONFIRMATION_REQUIRED",
      reason: "Widening stop loss requires explicit human confirmation",
    };
  }
  const spec = resolveExecutionInstrumentSpec(input.instrument);
  const newSl = dec(input.newStopLossPrice);
  const mark = dec(input.markPrice);
  const entry = dec(input.round.entryAvgPrice).gt("0")
    ? dec(input.round.entryAvgPrice)
    : dec(input.round.plannedEntryPrice);
  if (newSl.lte("0")) {
    return { allowed: false, code: "INVALID_STOP", reason: "Stop loss must be positive" };
  }
  if (input.round.direction === "long" && newSl.gte(mark)) {
    return {
      allowed: false,
      code: "STOP_ABOVE_MARK",
      reason: "Long stop loss must be below current mark price",
    };
  }
  if (input.round.direction === "short" && newSl.lte(mark)) {
    return {
      allowed: false,
      code: "STOP_BELOW_MARK",
      reason: "Short stop loss must be above current mark price",
    };
  }
  const equity = dec(input.accountEquity);
  const maxSingleRAmount = equity.times(dec(input.subAccount.maxSingleRPct).dividedBy(dec("100")));
  const newRisk = entry.minus(newSl).abs().times(dec(input.round.currentQty));
  if (newRisk.gt(maxSingleRAmount)) {
    return {
      allowed: false,
      code: "MAX_SINGLE_R_EXCEEDED",
      reason: `Widened risk ${fmtDec(newRisk)} exceeds maxSingleRPct ${input.subAccount.maxSingleRPct}%`,
    };
  }
  const liq = calculateIsolatedLiquidationPrice({
    direction: input.round.direction,
    entryPrice: fmtDec(entry),
    qty: input.round.currentQty,
    lockedMargin: input.round.lockedMargin,
    brackets: spec.leverageBrackets,
    liquidationFeeRate: spec.liquidationFeeRate,
  });
  if (dec(liq).gt("0")) {
    const clearsLiq =
      input.round.direction === "long" ? newSl.gt(dec(liq)) : newSl.lt(dec(liq));
    if (!clearsLiq) {
      return {
        allowed: false,
        code: "LIQUIDATION_BEFORE_STOP_LOSS",
        reason: `Widened stop ${input.newStopLossPrice} falls beyond liquidation price ${liq}`,
      };
    }
    const bufPct = newSl.minus(dec(liq)).abs().dividedBy(mark).times(dec("100"));
    if (bufPct.lt(dec(input.subAccount.liqSafetyBufferPct))) {
      return {
        allowed: false,
        code: "LIQUIDATION_BUFFER_TOO_SMALL",
        reason: `Safety buffer ${fmtDec(bufPct)}% < ${input.subAccount.liqSafetyBufferPct}%`,
      };
    }
  }
  return { allowed: true, reason: "Widened stop within risk & liquidation limits" };
}
