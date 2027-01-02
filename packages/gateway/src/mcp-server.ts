import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  AgentReplayActionTypeSchema,
  AgentReplayAnonymizeConfigSchema,
  AgentReplayDecisionTakeProfitTargetSchema,
  AgentReplayDriverModeSchema,
  AgentReplayLlmEndpointConfigSchema,
  AgentReplayTriggerModeSchema,
  AgentReplayWakeupPacketSchema,
  AlertConditionSchema,
  AlertRuleStatusSchema,
  AnalysisConclusionScopeKindSchema,
  AnalysisConclusionVerdictSchema,
  AnalysisModeSchema,
  AnomalyCategorySchema,
  AnomalySeveritySchema,
  AnomalySourceLayerSchema,
  AnomalyStatusSchema,
  AutonomousInterventionKindSchema,
  BacktestAvailabilityModeSchema,
  BacktestParameterSetSchema,
  BacktestSlippageModelSchema,
  BacktestStrategyConfigSchema,
  BacktestValidationConfigSchema,
  ChartOverlayGeometrySchema,
  ChartOverlayKindSchema,
  OverlayLifecycleSchema,
  ThesisConditionSchema,
  OverlayStatusSchema,
  ContractTypeSchema,
  DecimalStrSchema,
  DecisionTraceSchema,
  DownloadJobStateSchema,
  DownloadRangePresetSchema,
  EntryOrderTypeSchema,
  IndicatorAlertConditionSchema,
  InstanceParamsMapSchema,
  MAX_RESEARCH_PARAMETER_SETS,
  MarginModeSchema,
  OutputSourceSchema,
  PluginInstanceDescriptorSchema,
  PluginSignalDirectionSchema,
  PrincipalSchema,
  ResearchScanParameterSetSchema,
  ScannerVenueSchema,
  SizingModeSchema,
  SnapshotPluginContextEntrySchema,
  SnapshotReasonSchema,
  TimeframeSchema,
  TradeDirectionSchema,
  TradePlanPayloadSchema,
  TrailingStopConfigSchema,
  WakeupSourceSchema,
  WakeupStatusSchema,
  WatchlistAlertConditionSchema,
  WatchlistAlertTargetKindSchema,
  WatchlistAlertTargetSchema,
  resolveDownloadJobSource,
  type AgentReplaySessionRecord,
} from "@talaria/types";
import { ScreenerDerivativeFilterSchema } from "./agent-context-service.js";
import {
  McpDetailModeSchema,
  compactAggregatedContextResult,
  compactAnalysisConclusionsResult,
  compactBriefingsResult,
  compactQueryMarketDataResult,
  compactSnapshotResult,
  compactSystemHealthResult,
} from "./mcp-compact.js";
import { registerMcpResourcesAndPrompts } from "./mcp-resources-prompts.js";
import {
  GatewayError,
  extractInstrumentBaseAsset,
  isLeakyAnonymizedAlias,
  toSafeAnonymizedReplayErrorMessage,
  type GatewayCallerContext,
  type PermissionGateway,
} from "./permission-gateway.js";

export const MCP_TOOL_NAMES = [
  "get_system_health",
  "list_instruments",
  "list_venue_capabilities",
  "list_local_datasets",
  "query_market_data",
  "get_aggregated_context",
  "screen_instruments",
  "enqueue_download_job",
  "list_download_jobs",
  "get_download_job",
  "list_plugins",
  "validate_user_plugin",
  "save_user_plugin",
  "reload_plugins",
  "remove_user_plugin",
  "freeze_or_get_snapshot",
  "get_active_overlays_and_alerts",
  "get_active_wakeup_focus",
  "list_wakeup_events",
  "update_wakeup_status",
  "list_alerts",
  "upsert_alert",
  "control_alert",
  "list_watchlist_alerts",
  "upsert_watchlist_alert",
  "control_watchlist_alert",
  "list_watchlists",
  "update_watchlist",
  "get_market_scanner",
  "update_scanner_config",
  "get_market_tickers",
  "manage_pinned_collectors",
  "run_historical_scan",
  "submit_research_scan_job",
  "list_research_scan_jobs",
  "get_research_scan_job",
  "cancel_research_scan_job",
  "upsert_chart_overlay",
  "deactivate_chart_overlay",
  "publish_briefing",
  "deactivate_briefing",
  "list_briefings",
  "record_analysis_conclusion",
  "list_analysis_conclusions",
  "submit_trade_plan_draft",
  "execute_paper_trade_plan",
  "intervene_paper_position",
  "preview_position_sizing",
  "list_execution_sub_accounts",
  "get_execution_account_summary",
  "list_execution_rounds",
  "list_trade_journal",
  "submit_backtest_job",
  "list_backtest_jobs",
  "get_backtest_job",
  "cancel_backtest_job",
  "create_agent_replay_session",
  "list_agent_replay_sessions",
  "get_agent_replay_session",
  "submit_agent_replay_decision",
  "cancel_agent_replay_session",
  "trigger_latching_stop",
] as const;

export const AGENT_REPLAY_SANDBOX_TOOL_NAMES = [
  "get_agent_replay_session",
  "submit_agent_replay_decision",
  "cancel_agent_replay_session",
] as const;

export const MCP_MAIN_SERVER_INSTRUCTIONS = [
  "Talaria MCP rules:",
  "1) Call get_system_health first (unknown wakeup: get_active_wakeup_focus first); no new entries if degraded/unhealthy/gaps.",
  "2) BACKTEST: pass analysisMode:'BACKTEST'+cutoffTs; omit pluginIds/pluginInstances first for SNAPSHOT_REPLAY.",
  "3) Plugins off by default: pass pluginIds or full pluginInstances when needed.",
  "4) AI source only (HUMAN/SCRIPT read-only); never execute on live or DRAFT_ONLY.",
  "5) End with publish_briefing or record_analysis_conclusion.",
].join("\n");

export interface CreateMcpServerOptions {
  readonly actorId?: string;
  readonly reportedActor?: string;
  readonly mcpSessionId?: string;
  readonly name?: string;
  readonly version?: string;
  readonly replaySandboxSessionId?: string;
}

const ANONYMIZED_EPOCH_MS = 946_684_800_000;
const ANONYMIZED_ZERO_SHIFT_FALLBACK_MS = -31_536_000_000;
const ANONYMIZED_QUOTE_SUFFIXES = [
  "FDUSD",
  "USDT",
  "USDC",
  "USDE",
  "BUSD",
  "USD",
  "EUR",
] as const;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractInstrumentBaseQuote(
  realInstrumentId: string,
): { readonly base: string; readonly quote: string } | null {
  const colonIdx = realInstrumentId.indexOf(":");
  const symbol = colonIdx > 0 ? realInstrumentId.slice(colonIdx + 1) : realInstrumentId;
  const parts = symbol.split(/[-_/]/).filter((p) => p.length > 0);
  if (parts.length >= 2) {
    const first = parts[0]!;
    const second = parts[1]!;
    if (!/^(?:PERP|SWAP)$/i.test(second)) {
      return { base: first, quote: second };
    }
    const upperFirst = first.toUpperCase();
    for (const suffix of ANONYMIZED_QUOTE_SUFFIXES) {
      if (upperFirst.endsWith(suffix) && upperFirst.length - suffix.length >= 2) {
        return {
          base: first.slice(0, first.length - suffix.length),
          quote: first.slice(first.length - suffix.length),
        };
      }
    }
    return null;
  }
  if (parts.length === 1) {
    const raw = parts[0]!.replace(/(?:PERP|SWAP)$/i, "");
    const upper = raw.toUpperCase();
    for (const suffix of ANONYMIZED_QUOTE_SUFFIXES) {
      if (upper.endsWith(suffix) && upper.length - suffix.length >= 2) {
        return {
          base: raw.slice(0, raw.length - suffix.length),
          quote: raw.slice(raw.length - suffix.length),
        };
      }
    }
  }
  return null;
}

function scrubAnonymizedText(
  text: string,
  realInstrumentId: string,
  alias: string,
  promptPersona?: string,
): string {
  let scrubbed = text;
  if (promptPersona) {
    const trimmedPersona = promptPersona.trim();
    if (trimmedPersona.length >= 6) {
      scrubbed = scrubbed.split(trimmedPersona).join("[REDACTED]");
    }
  }
  if (/(?:^|\|)\s*Persona=/i.test(scrubbed)) {
    const segments = scrubbed
      .split(/\s*\|\s*/)
      .filter((segment) => !/^Persona=/i.test(segment.trim()));
    scrubbed = segments.length > 0 ? segments.join(" | ").trim() : "[REDACTED]";
    if (scrubbed.length === 0) {
      scrubbed = "[REDACTED]";
    }
  }
  scrubbed = scrubbed.replace(/\bPersona=[^|]*/gi, "[REDACTED]");
  if (realInstrumentId.length > 0 && realInstrumentId !== alias) {
    scrubbed = scrubbed.split(realInstrumentId).join(alias);
    const colonIdx = realInstrumentId.indexOf(":");
    const symbol = colonIdx > 0 ? realInstrumentId.slice(colonIdx + 1) : realInstrumentId;
    if (colonIdx > 0) {
      const venue = realInstrumentId.slice(0, colonIdx);
      if (symbol.length > 0 && symbol !== alias) {
        scrubbed = scrubbed.split(symbol).join(alias);
      }
      if (venue.length > 0 && !alias.includes(venue)) {
        scrubbed = scrubbed.split(`${venue}:`).join("");
      }
    }
    const pair = extractInstrumentBaseQuote(realInstrumentId);
    if (pair) {
      const base = escapeRegExp(pair.base);
      const quote = escapeRegExp(pair.quote);
      scrubbed = scrubbed.replace(
        new RegExp(`\\b${base}[-_/]?${quote}(?:[-_/]?(?:PERP|SWAP))?\\b`, "gi"),
        alias,
      );
      if (alias.length > 0) {
        scrubbed = scrubbed.replace(
          new RegExp(`${escapeRegExp(alias)}/${quote}(?:[-_/]?(?:PERP|SWAP))?`, "gi"),
          alias,
        );
      }
    }
    const baseAsset = extractInstrumentBaseAsset(realInstrumentId);
    if (baseAsset.length >= 2) {
      const escapedBase = escapeRegExp(baseAsset);
      scrubbed = scrubbed.replace(new RegExp(`\\b${escapedBase}\\b`, "gi"), alias);
    }
  }
  // Redact explicit venue-prefixed symbol tokens, generic quote pairs, ISO/slash dates, and epoch timestamps.
  scrubbed = scrubbed.replace(
    /\b(?:BINANCE|OKX|BYBIT|COINBASE|BITGET|GATE|DERIBIT|KRAKEN):[A-Z0-9._-]+/gi,
    alias,
  );
  scrubbed = scrubbed.replace(
    /\b[A-Z0-9]{2,12}\/(?:FDUSD|USDT|USDC|USDE|BUSD|USD|EUR)(?:[-_/]?(?:PERP|SWAP))?\b/gi,
    alias,
  );
  if (alias.length > 0) {
    scrubbed = scrubbed.replace(
      new RegExp(`${escapeRegExp(alias)}/(?:FDUSD|USDT|USDC|USDE|BUSD|USD|EUR)(?:[-_/]?(?:PERP|SWAP))?`, "gi"),
      alias,
    );
  }
  scrubbed = scrubbed.replace(
    /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z?)?\b/g,
    "[REDACTED_DATE]",
  );
  scrubbed = scrubbed.replace(
    /\b\d{4}\/\d{2}\/\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z?)?\b/g,
    "[REDACTED_DATE]",
  );
  return scrubbed.replace(/\b\d{10,13}\b/g, "[ts]");
}

function redactAnonymizedWakeupPacket(
  wakeup: NonNullable<AgentReplaySessionRecord["pendingWakeup"]>,
  realInstrumentId: string,
  alias: string,
  promptPersona?: string,
): NonNullable<AgentReplaySessionRecord["pendingWakeup"]> {
  const triggerReason = scrubAnonymizedText(
    wakeup.triggerReason,
    realInstrumentId,
    alias,
    promptPersona,
  );
  const activePosition: NonNullable<AgentReplaySessionRecord["pendingWakeup"]>["activePosition"] =
    wakeup.activePosition
      ? {
          roundId: wakeup.activePosition.roundId,
          direction: wakeup.activePosition.direction,
          qty: wakeup.activePosition.qty,
          entryAvgPrice: wakeup.activePosition.entryAvgPrice,
          stopLossPrice: wakeup.activePosition.stopLossPrice,
          ...(wakeup.activePosition.takeProfitPrice !== undefined
            ? { takeProfitPrice: wakeup.activePosition.takeProfitPrice }
            : {}),
          unrealizedPnl: wakeup.activePosition.unrealizedPnl,
          openedDisplayTs: wakeup.activePosition.openedDisplayTs,
          ...(wakeup.activePosition.initialRiskAmount !== undefined
            ? { initialRiskAmount: wakeup.activePosition.initialRiskAmount }
            : {}),
          ...(wakeup.activePosition.unrealizedR !== undefined
            ? { unrealizedR: wakeup.activePosition.unrealizedR }
            : {}),
          ...(wakeup.activePosition.mfePct !== undefined
            ? { mfePct: wakeup.activePosition.mfePct }
            : {}),
        }
      : null;

  const marketRegime = wakeup.marketRegime
    ? {
        timeframe: wakeup.marketRegime.timeframe,
        regimeCode: wakeup.marketRegime.regimeCode,
        regimeLabel: wakeup.marketRegime.regimeLabel,
        bftr: wakeup.marketRegime.bftr,
        cleanScore: wakeup.marketRegime.cleanScore,
        volRatio: wakeup.marketRegime.volRatio,
      }
    : undefined;

  // Only forward the bounded structured warning. The original summary is untrusted.
  const parsedWarning = AgentReplayWakeupPacketSchema.shape.higherTfWarning.safeParse(wakeup.higherTfWarning);
  const higherTfWarning = parsedWarning.success ? parsedWarning.data : undefined;
  const higherTfRegime = wakeup.higherTfRegime
    ? {
        timeframe: wakeup.higherTfRegime.timeframe,
        regimeCode: wakeup.higherTfRegime.regimeCode,
        regimeLabel: wakeup.higherTfRegime.regimeLabel,
        bftr: wakeup.higherTfRegime.bftr,
        cleanScore: wakeup.higherTfRegime.cleanScore,
        volRatio: wakeup.higherTfRegime.volRatio,
      }
    : undefined;

  const higherTfStructure = wakeup.higherTfStructure
    ? {
        timeframe: wakeup.higherTfStructure.timeframe,
        trendBias: wakeup.higherTfStructure.trendBias,
        ...(wakeup.higherTfStructure.lastBreakKind !== undefined
          ? { lastBreakKind: wakeup.higherTfStructure.lastBreakKind }
          : {}),
        ...(wakeup.higherTfStructure.lastBreakDirection !== undefined
          ? { lastBreakDirection: wakeup.higherTfStructure.lastBreakDirection }
          : {}),
        ...(wakeup.higherTfStructure.lastBreakLevel !== undefined
          ? { lastBreakLevel: wakeup.higherTfStructure.lastBreakLevel }
          : {}),
        ...(wakeup.higherTfStructure.recentSwingHigh !== undefined
          ? { recentSwingHigh: wakeup.higherTfStructure.recentSwingHigh }
          : {}),
        ...(wakeup.higherTfStructure.recentSwingLow !== undefined
          ? { recentSwingLow: wakeup.higherTfStructure.recentSwingLow }
          : {}),
        ...(wakeup.higherTfStructure.ema20SlopePct !== undefined
          ? { ema20SlopePct: wakeup.higherTfStructure.ema20SlopePct }
          : {}),
      }
    : undefined;

  const keyLevels =
    wakeup.keyLevels !== undefined
      ? wakeup.keyLevels.map((lvl) => ({
          timeframe: lvl.timeframe,
          source: lvl.source,
          role: lvl.role,
          price: lvl.price,
          distancePct: lvl.distancePct,
          ...(lvl.touchCount !== undefined ? { touchCount: lvl.touchCount } : {}),
          ...(lvl.barsAgo !== undefined ? { barsAgo: lvl.barsAgo } : {}),
        }))
      : undefined;

  const posDesc = activePosition
    ? `OPEN ${activePosition.direction.toUpperCase()} qty=${activePosition.qty} entry=${activePosition.entryAvgPrice} sl=${activePosition.stopLossPrice} upnl=${activePosition.unrealizedPnl}`
    : "FLAT (no open position)";

  const summaryParts = [
    `Symbol=${alias} TF=${wakeup.timeframe}`,
    `Cutoff=${new Date(wakeup.displayCutoffTs).toISOString()}`,
    `Price=${wakeup.currentPrice} ATR14=${wakeup.atr14}`,
    `Equity=${wakeup.equity} Avail=${wakeup.availableMargin}`,
    `Trigger=${triggerReason} | Position=${posDesc}`,
  ];
  if (marketRegime) {
    summaryParts.push(
      `Regime(${marketRegime.timeframe})=${marketRegime.regimeCode}:${marketRegime.regimeLabel} bftr=${marketRegime.bftr} clean=${marketRegime.cleanScore}`,
    );
  }
  if (higherTfWarning) {
    summaryParts.push(`HTF(${higherTfWarning.timeframe})=${higherTfWarning.reason}`);
  }
  if (higherTfRegime) {
    summaryParts.push(
      `HTF(${higherTfRegime.timeframe})=${higherTfRegime.regimeCode}:${higherTfRegime.regimeLabel} bftr=${higherTfRegime.bftr}`,
    );
  }
  if (higherTfStructure) {
    summaryParts.push(
      `HTF_Bias(${higherTfStructure.timeframe})=${higherTfStructure.trendBias}`,
    );
  }
  if (keyLevels && keyLevels.length > 0) {
    const levelDesc = keyLevels
      .slice(0, 4)
      .map((lv) => {
        const signedPct =
          lv.distancePct.startsWith("-") || lv.distancePct.startsWith("+")
            ? lv.distancePct
            : `+${lv.distancePct}`;
        return `${lv.timeframe}:${lv.role}@${lv.price}(${signedPct}%)`;
      })
      .join(",");
    summaryParts.push(`Levels=[${levelDesc}]`);
  }

  return {
    wakeupIndex: wakeup.wakeupIndex,
    runIndex: wakeup.runIndex,
    displaySymbol: alias,
    timeframe: wakeup.timeframe,
    displayCutoffTs: wakeup.displayCutoffTs,
    anonymized: true,
    priceNormalized: wakeup.priceNormalized,
    triggerReason,
    currentPrice: wakeup.currentPrice,
    markPrice: wakeup.markPrice,
    atr14: wakeup.atr14,
    ...(wakeup.fundingRate !== undefined ? { fundingRate: wakeup.fundingRate } : {}),
    equity: wakeup.equity,
    availableMargin: wakeup.availableMargin,
    activePosition,
    recentBars: wakeup.recentBars.map((b) => ({
      displayTs: b.displayTs,
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
      volume: b.volume,
    })),
    pluginSignals: wakeup.pluginSignals.map((s) => ({
      pluginId: s.pluginId,
      direction: s.direction,
      title: scrubAnonymizedText(s.title, realInstrumentId, alias, promptPersona),
    })),
    ...(marketRegime !== undefined ? { marketRegime } : {}),
    ...(higherTfWarning !== undefined ? { higherTfWarning } : {}),
    ...(higherTfRegime !== undefined ? { higherTfRegime } : {}),
    ...(wakeup.higherTfBars !== undefined
      ? {
          higherTfBars: wakeup.higherTfBars.map((b) => ({
            displayTs: b.displayTs,
            open: b.open,
            high: b.high,
            low: b.low,
            close: b.close,
            volume: b.volume,
          })),
        }
      : {}),
    ...(higherTfStructure !== undefined ? { higherTfStructure } : {}),
    ...(keyLevels !== undefined ? { keyLevels } : {}),
    ...(wakeup.tlbReversalPrice !== undefined ? { tlbReversalPrice: wakeup.tlbReversalPrice } : {}),
    ...(wakeup.auxiliarySignals !== undefined
      ? {
          auxiliarySignals: wakeup.auxiliarySignals.map((s) => ({
            pluginId: s.pluginId,
            signalName: s.signalName,
            direction: s.direction,
          })),
        }
      : {}),
    promptSummary: summaryParts.join(" | "),
  };
}

function redactAnonymizedReplayRecord(record: AgentReplaySessionRecord): AgentReplaySessionRecord {
  if (!record.anonymized) {
    return record;
  }
  const anonymizeCfg = record.request.anonymize;
  if (anonymizeCfg?.enabled && anonymizeCfg.timeOffsetMs === 0) {
    throw new GatewayError(
      "INVALID_ANONYMIZATION",
      400,
      "timeOffsetMs must be non-zero when anonymization is enabled",
    );
  }
  const rawAlias = anonymizeCfg?.aliasSymbol ?? "ASSET-A";
  const realInstrumentId = record.instrumentId;
  const promptPersona = record.request.promptPersona;
  const alias = isLeakyAnonymizedAlias(rawAlias, realInstrumentId) ? "ASSET-A" : rawAlias;
  const derivedTimeShift = ANONYMIZED_EPOCH_MS - record.startTs;
  const effectiveTimeShiftMs =
    anonymizeCfg?.timeOffsetMs !== undefined
      ? anonymizeCfg.timeOffsetMs
      : derivedTimeShift !== 0
        ? derivedTimeShift
        : ANONYMIZED_ZERO_SHIFT_FALLBACK_MS;
  if (effectiveTimeShiftMs === 0) {
    throw new GatewayError(
      "INVALID_ANONYMIZATION",
      400,
      "effectiveTimeShiftMs must be non-zero when anonymization is enabled",
    );
  }

  const shiftTs = (ts: number): number => Math.max(0, ts + effectiveTimeShiftMs);

  const redactTraces = (traces: AgentReplaySessionRecord["activeRunTraces"]) =>
    traces.map((tr) => ({
      traceId: tr.traceId,
      runIndex: tr.runIndex,
      wakeupIndex: tr.wakeupIndex,
      tsEvent: tr.displayTs,
      displayTs: tr.displayTs,
      triggerReason: scrubAnonymizedText(tr.triggerReason, realInstrumentId, alias, promptPersona),
      anonymized: true,
      marketPrice: tr.marketPrice,
      decision: {
        action: tr.decision.action,
        ...(tr.decision.direction !== undefined ? { direction: tr.decision.direction } : {}),
        ...(tr.decision.entryType !== undefined ? { entryType: tr.decision.entryType } : {}),
        ...(tr.decision.entryExpiryBars !== undefined
          ? { entryExpiryBars: tr.decision.entryExpiryBars }
          : {}),
        ...(tr.decision.entryPrice !== undefined ? { entryPrice: tr.decision.entryPrice } : {}),
        ...(tr.decision.stopLossPrice !== undefined
          ? { stopLossPrice: tr.decision.stopLossPrice }
          : {}),
        ...(tr.decision.takeProfitPrice !== undefined
          ? { takeProfitPrice: tr.decision.takeProfitPrice }
          : {}),
        ...(tr.decision.takeProfitTargets !== undefined
          ? {
              takeProfitTargets: tr.decision.takeProfitTargets.map((t, idx) => ({
                price: t.price,
                ratioPct: t.ratioPct,
                label: `TP${idx + 1}`,
              })),
            }
          : {}),
        ...(tr.decision.trailingStop !== undefined
          ? { trailingStop: { ...tr.decision.trailingStop } }
          : {}),
        ...(tr.decision.probeRatio !== undefined ? { probeRatio: tr.decision.probeRatio } : {}),
        ...(tr.decision.rUnitPct !== undefined ? { rUnitPct: tr.decision.rUnitPct } : {}),
        ...(tr.decision.reduceRatioPct !== undefined
          ? { reduceRatioPct: tr.decision.reduceRatioPct }
          : {}),
        rationale: scrubAnonymizedText(tr.decision.rationale, realInstrumentId, alias, promptPersona),
        ...(tr.decision.confidence !== undefined ? { confidence: tr.decision.confidence } : {}),
        ...(tr.decision.thinkingLatencyMs !== undefined
          ? { thinkingLatencyMs: tr.decision.thinkingLatencyMs }
          : {}),
        ...(tr.decision.actorId !== undefined ? { actorId: tr.decision.actorId } : {}),
        ...(tr.decision.expectedWakeupIndex !== undefined
          ? { expectedWakeupIndex: tr.decision.expectedWakeupIndex }
          : {}),
        ...(tr.decision.isFallback !== undefined ? { isFallback: tr.decision.isFallback } : {}),
      },
      effectiveLatencyMs: tr.effectiveLatencyMs,
      executionOutcome: tr.executionOutcome,
      outcomeDetail: tr.executionOutcome,
      ...(tr.roundId !== undefined ? { roundId: tr.roundId } : {}),
      ...(tr.riskVerdictStatus !== undefined ? { riskVerdictStatus: tr.riskVerdictStatus } : {}),
      equityAtDecision: tr.equityAtDecision,
    }));

  const redactedPendingWakeup: AgentReplaySessionRecord["pendingWakeup"] = record.pendingWakeup
    ? redactAnonymizedWakeupPacket(record.pendingWakeup, realInstrumentId, alias, promptPersona)
    : null;

  const redactedMonteCarlo = record.monteCarlo
    ? {
        completedRuns: record.monteCarlo.completedRuns,
        plannedRuns: record.monteCarlo.plannedRuns,
        medianReturnPct: record.monteCarlo.medianReturnPct,
        meanReturnPct: record.monteCarlo.meanReturnPct,
        p10ReturnPct: record.monteCarlo.p10ReturnPct,
        p90ReturnPct: record.monteCarlo.p90ReturnPct,
        bestReturnPct: record.monteCarlo.bestReturnPct,
        worstReturnPct: record.monteCarlo.worstReturnPct,
        medianMaxDrawdownPct: record.monteCarlo.medianMaxDrawdownPct,
        worstMaxDrawdownPct: record.monteCarlo.worstMaxDrawdownPct,
        medianSharpe: record.monteCarlo.medianSharpe,
        meanTradesPerRun: record.monteCarlo.meanTradesPerRun,
        decisionAgreementRatePct: record.monteCarlo.decisionAgreementRatePct,
        ...(record.monteCarlo.availabilityMode !== undefined
          ? { availabilityMode: record.monteCarlo.availabilityMode }
          : {}),
        ...(record.monteCarlo.availabilityAssumption !== undefined
          ? { availabilityAssumption: record.monteCarlo.availabilityAssumption }
          : {}),
      }
    : undefined;

  const rawStrategy = record.request.strategy;
  const redactedStrategy: AgentReplaySessionRecord["request"]["strategy"] = {
    ...(rawStrategy.directionFilter !== undefined
      ? { directionFilter: rawStrategy.directionFilter }
      : {}),
    ...(rawStrategy.stopLossAtrMultiplier !== undefined
      ? { stopLossAtrMultiplier: rawStrategy.stopLossAtrMultiplier }
      : {}),
    ...(rawStrategy.fixedStopLossPct !== undefined
      ? { fixedStopLossPct: rawStrategy.fixedStopLossPct }
      : {}),
    ...(rawStrategy.takeProfitRR !== undefined
      ? { takeProfitRR: rawStrategy.takeProfitRR }
      : {}),
    ...(rawStrategy.takeProfitTargets !== undefined
      ? {
          takeProfitTargets: rawStrategy.takeProfitTargets.map((target, idx) => ({
            rrMultiple: target.rrMultiple,
            ratioPct: target.ratioPct,
            label: `TP${idx + 1}`,
          })),
        }
      : {}),
    ...(rawStrategy.trailingStop !== undefined
      ? {
          trailingStop: {
            enabled: rawStrategy.trailingStop.enabled,
            ...(rawStrategy.trailingStop.activationR !== undefined
              ? { activationR: rawStrategy.trailingStop.activationR }
              : {}),
            ...(rawStrategy.trailingStop.callbackPct !== undefined
              ? { callbackPct: rawStrategy.trailingStop.callbackPct }
              : {}),
            ...(rawStrategy.trailingStop.stepPct !== undefined
              ? { stepPct: rawStrategy.trailingStop.stepPct }
              : {}),
          },
        }
      : {}),
    ...(rawStrategy.maxHoldingMs !== undefined
      ? { maxHoldingMs: rawStrategy.maxHoldingMs }
      : {}),
    ...(rawStrategy.sizingMode !== undefined &&
    rawStrategy.sizingMode !== "fixed_qty" &&
    rawStrategy.sizingMode !== "fixed_notional"
      ? { sizingMode: rawStrategy.sizingMode }
      : {}),
    ...(rawStrategy.rUnitPct !== undefined ? { rUnitPct: rawStrategy.rUnitPct } : {}),
    ...(rawStrategy.leverage !== undefined ? { leverage: rawStrategy.leverage } : {}),
    ...(rawStrategy.marginMode !== undefined ? { marginMode: rawStrategy.marginMode } : {}),
    ...(rawStrategy.entryType !== undefined ? { entryType: rawStrategy.entryType } : {}),
    ...(rawStrategy.limitOffsetBps !== undefined
      ? { limitOffsetBps: rawStrategy.limitOffsetBps }
      : {}),
    ...(rawStrategy.probeRatio !== undefined ? { probeRatio: rawStrategy.probeRatio } : {}),
    ...(rawStrategy.maxConsecutiveLosses !== undefined
      ? { maxConsecutiveLosses: rawStrategy.maxConsecutiveLosses }
      : {}),
    ...(rawStrategy.consecutiveLossCooldownBars !== undefined
      ? { consecutiveLossCooldownBars: rawStrategy.consecutiveLossCooldownBars }
      : {}),
  };

  const redactedRequest: AgentReplaySessionRecord["request"] = {
    instrumentId: alias,
    timeframe: record.request.timeframe,
    startTs: shiftTs(record.request.startTs),
    endTs: shiftTs(record.request.endTs),
    driverMode: record.request.driverMode,
    strategy: redactedStrategy,
    ...(record.request.initialCapital !== undefined
      ? { initialCapital: record.request.initialCapital }
      : {}),
    ...(record.request.warmupBars !== undefined
      ? { warmupBars: record.request.warmupBars }
      : {}),
    ...(record.request.triggerMode !== undefined
      ? { triggerMode: record.request.triggerMode }
      : {}),
    ...(record.request.decisionStrideBars !== undefined
      ? { decisionStrideBars: record.request.decisionStrideBars }
      : {}),
    ...(record.request.positionStrideBars !== undefined
      ? { positionStrideBars: record.request.positionStrideBars }
      : {}),
    ...(record.request.maxWakeups !== undefined
      ? { maxWakeups: record.request.maxWakeups }
      : {}),
    ...(record.request.thinkingLatencyMs !== undefined
      ? { thinkingLatencyMs: record.request.thinkingLatencyMs }
      : {}),
    ...(record.request.orderLatencyMs !== undefined
      ? { orderLatencyMs: record.request.orderLatencyMs }
      : {}),
    ...(record.request.eventClockDelayMs !== undefined
      ? { eventClockDelayMs: record.request.eventClockDelayMs }
      : {}),
    ...(record.request.strictPitMaxFirstArrivalDelayMs !== undefined
      ? { strictPitMaxFirstArrivalDelayMs: record.request.strictPitMaxFirstArrivalDelayMs }
      : {}),
    ...(record.request.availabilityMode !== undefined
      ? { availabilityMode: record.request.availabilityMode }
      : {}),
    ...(record.request.makerFeeRate !== undefined
      ? { makerFeeRate: record.request.makerFeeRate }
      : {}),
    ...(record.request.takerFeeRate !== undefined
      ? { takerFeeRate: record.request.takerFeeRate }
      : {}),
    ...(record.request.liquidationFeeRate !== undefined
      ? { liquidationFeeRate: record.request.liquidationFeeRate }
      : {}),
    ...(record.request.slippageModel !== undefined
      ? { slippageModel: record.request.slippageModel }
      : {}),
    ...(record.request.runs !== undefined ? { runs: record.request.runs } : {}),
    ...(record.request.temperature !== undefined
      ? { temperature: record.request.temperature }
      : {}),
    ...(record.request.seed !== undefined ? { seed: record.request.seed } : {}),
    ...(record.request.compareWithDeterministicBaseline !== undefined
      ? { compareWithDeterministicBaseline: record.request.compareWithDeterministicBaseline }
      : {}),
  };

  return {
    sessionId: record.sessionId,
    instrumentId: alias,
    timeframe: record.timeframe,
    startTs: shiftTs(record.startTs),
    endTs: shiftTs(record.endTs),
    driverMode: record.driverMode,
    status: record.status,
    progress: {
      currentRunIndex: record.progress.currentRunIndex,
      totalRuns: record.progress.totalRuns,
      wakeupsProcessed: record.progress.wakeupsProcessed,
      barsProcessed: record.progress.barsProcessed,
      totalBars: record.progress.totalBars,
      percent: record.progress.percent,
    },
    createdTs: 0,
    anonymized: true,
    plannedRuns: record.plannedRuns,
    completedRuns: record.completedRuns,
    ...(record.medianReturnPct !== undefined ? { medianReturnPct: record.medianReturnPct } : {}),
    ...(record.availabilityMode !== undefined ? { availabilityMode: record.availabilityMode } : {}),
    ...(record.availabilityAssumption !== undefined
      ? { availabilityAssumption: record.availabilityAssumption }
      : {}),
    ...(record.error !== undefined
      ? { error: toSafeAnonymizedReplayErrorMessage("AGENT_REPLAY_FAILED", record.error) }
      : {}),
    request: redactedRequest,
    pendingWakeup: redactedPendingWakeup,
    activeRunTraces: redactTraces(record.activeRunTraces),
    runs: record.runs.map((run) => ({
      runIndex: run.runIndex,
      seed: run.seed,
      wakeupCount: run.wakeupCount,
      actionCounts: { ...run.actionCounts },
      meanThinkingLatencyMs: run.meanThinkingLatencyMs,
      traces: redactTraces(run.traces),
      report: {
        runId: run.report.runId,
        deterministicDigest: run.report.deterministicDigest,
        instrumentId: alias,
        timeframe: run.report.timeframe,
        startTs: shiftTs(run.report.startTs),
        endTs: shiftTs(run.report.endTs),
        initialCapital: run.report.initialCapital,
        finalEquity: run.report.finalEquity,
        waterfall: { ...run.report.waterfall },
        metrics: { ...run.report.metrics },
        trades: [],
        equityCurve: run.report.equityCurve.map((pt) => ({
          tsEvent: shiftTs(pt.tsEvent),
          equity: pt.equity,
          drawdown: pt.drawdown,
          drawdownPct: pt.drawdownPct,
          benchmarkEquity: pt.benchmarkEquity,
        })),
        warnings: [],
        ...(run.report.validation !== undefined ? { validation: run.report.validation } : {}),
        ...(run.report.availabilityMode !== undefined
          ? { availabilityMode: run.report.availabilityMode }
          : {}),
        ...(run.report.availabilityAssumption !== undefined
          ? { availabilityAssumption: run.report.availabilityAssumption }
          : {}),
      },
    })),
    ...(redactedMonteCarlo ? { monteCarlo: redactedMonteCarlo } : {}),
  };
}

function toToolSuccess(payload: unknown): CallToolResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(payload),
      },
    ],
  };
}

function toToolError(error: unknown): CallToolResult {
  const payload =
    error instanceof GatewayError
      ? {
          error: error.message,
          code: error.code,
          statusCode: error.statusCode,
          ...(error.details !== undefined ? { details: error.details } : {}),
        }
      : { error: error instanceof Error ? error.message : String(error), code: "INTERNAL_ERROR" };
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify(payload),
      },
    ],
  };
}

function toSafeAnonymizedToolError(error: unknown): CallToolResult {
  const code = error instanceof GatewayError ? error.code : "INTERNAL_ERROR";
  const statusCode = error instanceof GatewayError ? error.statusCode : undefined;
  const payload = {
    error: toSafeAnonymizedReplayErrorMessage(code, error),
    code,
    ...(statusCode !== undefined ? { statusCode } : {}),
  };
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify(payload),
      },
    ],
  };
}

async function runReplayTool(
  isAnonymized: () => boolean,
  fn: () => Promise<unknown>,
): Promise<CallToolResult> {
  try {
    return toToolSuccess(await fn());
  } catch (error) {
    return isAnonymized() ? toSafeAnonymizedToolError(error) : toToolError(error);
  }
}

async function runTool(fn: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return toToolSuccess(await fn());
  } catch (error) {
    return toToolError(error);
  }
}

/**
 * Creates the official `@modelcontextprotocol/sdk` MCP Server exposing ONLY the controlled
 * read / proposal / latching-stop tools routed through PermissionGateway as `EXTERNAL_AGENT`.
 */
export function createMcpServer(
  gateway: PermissionGateway,
  options: CreateMcpServerOptions = {},
): McpServer {
  const defaultActorId = options.actorId ?? "external_agent";
  const ctxFor = (reportedActorOverride?: string): GatewayCallerContext => {
    const reported =
      reportedActorOverride && reportedActorOverride.trim().length > 0
        ? reportedActorOverride.trim()
        : options.reportedActor;
    return {
      principal: "EXTERNAL_AGENT",
      actorId: defaultActorId,
      ...(reported ? { reportedActor: reported } : {}),
      ...(options.mcpSessionId ? { mcpSessionId: options.mcpSessionId } : {}),
    };
  };

  const sandboxSessionId = options.replaySandboxSessionId?.trim() || undefined;
  const server = new McpServer(
    {
      name: options.name ?? "talaria-gateway-mcp",
      version: options.version ?? "0.1.0",
    },
    sandboxSessionId
      ? {
          capabilities: { tools: { listChanged: true } },
        }
      : {
          capabilities: {
            tools: { listChanged: true },
            resources: { subscribe: true, listChanged: true },
            prompts: { listChanged: true },
          },
          instructions: MCP_MAIN_SERVER_INSTRUCTIONS,
        },
  );

  if (sandboxSessionId) {
    const assertSandboxScope = (requestedSessionId: string, action: string): void => {
      if (requestedSessionId.trim() !== sandboxSessionId) {
        const ctx = ctxFor();
        gateway.recordExternalDenial(
          ctx.principal,
          ctx.actorId,
          action,
          `research:agent-replay:${requestedSessionId}`,
          `Sandboxed replay MCP locked to ${sandboxSessionId}; access to ${requestedSessionId} denied`,
          null,
          ctx.reportedActor,
        );
        throw new GatewayError(
          "SANDBOX_SCOPE_MISMATCH",
          403,
          `Sandboxed replay MCP is scoped strictly to session ${sandboxSessionId}`,
        );
      }
    };

    server.registerTool(
      "get_agent_replay_session",
      {
        description:
          "Sandboxed replay reader: inspect the scoped replay session state and awaiting wakeup packet (real symbols/timestamps redacted when anonymized).",
        inputSchema: {
          sessionId: z.string().min(1),
        },
      },
      async (args) =>
        runReplayTool(
          () => true,
          async () => {
            assertSandboxScope(args.sessionId, "research.backtest");
            const rec = await gateway.getAgentReplaySession(ctxFor(), args.sessionId);
            return redactAnonymizedReplayRecord(rec);
          },
        ),
    );

    server.registerTool(
      "submit_agent_replay_decision",
      {
        description:
          "Sandboxed replay stepper: submit a decision for the scoped replay session and receive the next wakeup packet or final redacted result.",
        inputSchema: {
          sessionId: z.string().min(1),
          action: AgentReplayActionTypeSchema,
          direction: TradeDirectionSchema.optional(),
          entryType: EntryOrderTypeSchema.optional(),
          entryExpiryBars: z.number().int().min(1).max(20).optional(),
          entryPrice: DecimalStrSchema.optional(),
          stopLossPrice: DecimalStrSchema.optional(),
          takeProfitPrice: DecimalStrSchema.optional(),
          takeProfitTargets: z.array(AgentReplayDecisionTakeProfitTargetSchema).min(1).max(4).optional(),
          trailingStop: TrailingStopConfigSchema.optional(),
          probeRatio: DecimalStrSchema.optional(),
          rUnitPct: DecimalStrSchema.optional(),
          reduceRatioPct: DecimalStrSchema.optional(),
          rationale: z.string().min(1).max(2000),
          confidence: DecimalStrSchema.optional(),
          thinkingLatencyMs: z.number().int().nonnegative().max(3_600_000).optional(),
          actorId: z.string().min(1).optional(),
          expectedWakeupIndex: z.number().int().positive().optional(),
        },
      },
      async (args) =>
        runReplayTool(
          () => true,
          async () => {
            assertSandboxScope(args.sessionId, "research.backtest");
            const { sessionId, ...decision } = args;
            const rec = await gateway.submitAgentReplayDecision(
              ctxFor(args.actorId),
              sessionId,
              decision,
            );
            return redactAnonymizedReplayRecord(rec);
          },
        ),
    );

    server.registerTool(
      "cancel_agent_replay_session",
      {
        description: "Sandboxed replay cancel: cancel the scoped replay session.",
        inputSchema: {
          sessionId: z.string().min(1),
        },
      },
      async (args) =>
        runReplayTool(
          () => true,
          async () => {
            assertSandboxScope(args.sessionId, "research.backtest");
            const rec = await gateway.cancelAgentReplaySession(ctxFor(), args.sessionId);
            return redactAnonymizedReplayRecord(rec);
          },
        ),
    );

    return server;
  }

  registerMcpResourcesAndPrompts(server, gateway, ctxFor);

  server.registerTool(
    "get_system_health",
    {
      description:
        "Inspect live SystemTradingMode, tri-state system health summary (healthy/degraded/unhealthy), component checks, and filtered SystemAnomalies.",
      inputSchema: {
        status: AnomalyStatusSchema.optional(),
        category: AnomalyCategorySchema.optional(),
        severity: AnomalySeveritySchema.optional(),
        sourceLayer: AnomalySourceLayerSchema.optional(),
        venue: z.string().min(1).optional(),
        instrumentId: z.string().min(1).optional(),
        code: z.string().min(1).optional(),
        limit: z.number().int().positive().max(500).optional(),
        detail: McpDetailModeSchema.optional(),
      },
    },
    async (args) =>
      runTool(async () => {
        const ctx = ctxFor();
        const [summary, anomalies] = await Promise.all([
          gateway.getSystemHealth(ctx),
          gateway.listSystemAnomalies(ctx, {
            ...(args.status !== undefined ? { status: args.status } : {}),
            ...(args.category !== undefined ? { category: args.category } : {}),
            ...(args.severity !== undefined ? { severity: args.severity } : {}),
            ...(args.sourceLayer !== undefined ? { sourceLayer: args.sourceLayer } : {}),
            ...(args.venue !== undefined ? { venue: args.venue } : {}),
            ...(args.instrumentId !== undefined ? { instrumentId: args.instrumentId } : {}),
            ...(args.code !== undefined ? { code: args.code } : {}),
            limit: args.limit ?? 50,
          }),
        ]);
        const instrumentHealth = args.instrumentId
          ? gateway.getInstrumentHealthSnapshot(args.instrumentId)
          : undefined;
        const result = {
          tradingMode: gateway.getTradingModeSnapshot(),
          summary,
          anomalies,
          ...(instrumentHealth !== undefined ? { instrumentHealth } : {}),
        };
        return args.detail === "compact" ? compactSystemHealthResult(result) : result;
      }),
  );

  server.registerTool(
    "list_instruments",
    {
      description: "List tradable instruments registered in Talaria DataFoundation.",
      inputSchema: {
        venue: z.string().min(1).optional(),
        activeOnly: z.boolean().optional(),
      },
    },
    async (args) =>
      runTool(() =>
        gateway.listInstruments(ctxFor(), {
          ...(args.venue !== undefined ? { venue: args.venue } : {}),
          ...(args.activeOnly !== undefined ? { activeOnly: args.activeOnly } : {}),
        }),
      ),
  );

  server.registerTool(
    "list_venue_capabilities",
    {
      description:
        "Inspect active VenueDataCapability declarations (supported timeframes and derivative granularities & lookback limits).",
      inputSchema: {
        venue: z.string().min(1).optional(),
      },
    },
    async (args) =>
      runTool(async () => {
        const ctx = ctxFor();
        if (args.venue !== undefined) {
          return gateway.getVenueCapability(ctx, args.venue);
        }
        return gateway.listVenueCapabilities(ctx);
      }),
  );

  server.registerTool(
    "list_local_datasets",
    {
      description:
        "List local archived datasets with per-timeframe bar coverage and per-derivative-kind earliest/latest bounds.",
      inputSchema: {
        instrumentId: z.string().min(1).optional(),
      },
    },
    async (args) =>
      runTool(async () => {
        const res = await gateway.listLocalDatasets(ctxFor());
        if (args.instrumentId !== undefined) {
          return {
            datasets: res.datasets.filter((d) => d.instrumentId === args.instrumentId),
          };
        }
        return res;
      }),
  );

  server.registerTool(
    "freeze_or_get_snapshot",
    {
      description:
        "Retrieve an existing EvidenceSnapshot by snapshotId or freeze a new Point-in-Time EvidenceSnapshot.",
      inputSchema: {
        snapshotId: z.string().min(1).optional(),
        instrumentId: z.string().min(1).optional(),
        timeframe: TimeframeSchema.optional(),
        cutoffTs: z.number().int().nonnegative().optional(),
        limitBars: z.number().int().positive().optional(),
        includeDerivatives: z.boolean().optional(),
        reason: SnapshotReasonSchema.optional(),
        pluginContext: z.array(SnapshotPluginContextEntrySchema).optional(),
        pluginInstances: z.array(PluginInstanceDescriptorSchema).optional(),
        instanceParams: InstanceParamsMapSchema.optional(),
        detail: McpDetailModeSchema.optional(),
      },
    },
    async (args) =>
      runTool(async () => {
        const ctx = ctxFor();
        if (args.snapshotId) {
          const snapshot = await gateway.getSnapshot(ctx, args.snapshotId);
          if (!snapshot) {
            throw new GatewayError(
              "SNAPSHOT_NOT_FOUND",
              404,
              `EvidenceSnapshot not found: ${args.snapshotId}`,
            );
          }
          return args.detail === "compact" ? compactSnapshotResult(snapshot, "read") : snapshot;
        }
        if (!args.instrumentId || !args.timeframe || args.cutoffTs === undefined) {
          throw new GatewayError(
            "BAD_REQUEST",
            400,
            "Provide either snapshotId or (instrumentId, timeframe, cutoffTs)",
          );
        }
        const hasFreezeOptions =
          args.pluginContext !== undefined ||
          args.pluginInstances !== undefined ||
          args.instanceParams !== undefined;
        const snapshot = await gateway.freezeSnapshot(
          ctx,
          {
            instrumentId: args.instrumentId,
            timeframe: args.timeframe,
            cutoffTs: args.cutoffTs,
            limitBars: args.limitBars ?? 200,
            includeDerivatives: args.includeDerivatives ?? true,
          },
          args.reason ?? "AGENT_PROPOSAL",
          hasFreezeOptions
            ? {
                ...(args.pluginContext !== undefined ? { pluginContext: args.pluginContext } : {}),
                ...(args.pluginInstances !== undefined
                  ? { pluginInstances: args.pluginInstances }
                  : {}),
                ...(args.instanceParams !== undefined
                  ? { instanceParams: args.instanceParams }
                  : {}),
              }
            : undefined,
        );
        return args.detail === "compact" ? compactSnapshotResult(snapshot, "freeze") : snapshot;
      }),
  );

  server.registerTool(
    "get_active_overlays_and_alerts",
    {
      description:
        "Read overlays with revision history (active by default, request dormant for review or invalid for history), active alerts and briefings.",
      inputSchema: {
        overlayStatuses: z.array(OverlayStatusSchema).min(1).optional(),
        instrumentId: z.string().min(1),
        timeframe: TimeframeSchema.optional(),
      },
    },
    async (args) =>
      runTool(() =>
        gateway.getActiveOverlaysAndAlerts(ctxFor(), args.instrumentId, args.timeframe, args.overlayStatuses),
      ),
  );

  server.registerTool(
    "get_active_wakeup_focus",
    {
      description:
        "Read the current active WakeupEvent focus (set by manual HUMAN chart selection or built-in SCRIPT alert trigger) without pasting; optionally marks WAITING_AGENT focus as READ_BY_AGENT.",
      inputSchema: {
        markRead: z.boolean().optional(),
        actorId: z.string().min(1).optional(),
      },
    },
    async (args) =>
      runTool(() =>
        gateway.getActiveWakeupFocus(ctxFor(args.actorId), {
          ...(args.markRead !== undefined ? { markRead: args.markRead } : {}),
        }),
      ),
  );

  server.registerTool(
    "list_wakeup_events",
    {
      description:
        "List recent WakeupEvents across HUMAN chart selections and SCRIPT alert triggers for catch-up or status inspection.",
      inputSchema: {
        limit: z.number().int().positive().optional(),
        status: WakeupStatusSchema.optional(),
        source: WakeupSourceSchema.optional(),
        instrumentId: z.string().min(1).optional(),
      },
    },
    async (args) =>
      runTool(async () => {
        const ctx = ctxFor();
        const [wakeups, focus] = await Promise.all([
          gateway.listWakeupEvents(ctx, {
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
            ...(args.status !== undefined ? { status: args.status } : {}),
            ...(args.source !== undefined ? { source: args.source } : {}),
            ...(args.instrumentId !== undefined ? { instrumentId: args.instrumentId } : {}),
          }),
          gateway.getActiveWakeupFocus(ctx, { markRead: false }),
        ]);
        return {
          wakeups,
          activeWakeupId: focus.activeWakeup?.wakeupId ?? null,
          waitingCount: focus.waitingCount,
        };
      }),
  );

  server.registerTool(
    "update_wakeup_status",
    {
      description:
        "Advance a WakeupEvent lifecycle status to READ_BY_AGENT or COMPLETED. Completing requires resultSummary, conclusionId, or explicit closeWithoutConclusion=true; post-completion summary updates are appended rather than ignored.",
      inputSchema: {
        wakeupId: z.string().min(1),
        status: z.enum(["READ_BY_AGENT", "COMPLETED"]),
        resultSummary: z.string().optional(),
        conclusionId: z.string().min(1).optional(),
        closeWithoutConclusion: z.boolean().optional(),
        actorId: z.string().min(1).optional(),
      },
    },
    async (args) =>
      runTool(() =>
        gateway.updateWakeupStatus(ctxFor(args.actorId), args.wakeupId, {
          status: args.status,
          ...(args.resultSummary !== undefined ? { resultSummary: args.resultSummary } : {}),
          ...(args.conclusionId !== undefined ? { conclusionId: args.conclusionId } : {}),
          ...(args.closeWithoutConclusion !== undefined
            ? { closeWithoutConclusion: args.closeWithoutConclusion }
            : {}),
        }),
      ),
  );

  server.registerTool(
    "run_historical_scan",
    {
      description: "Execute a read-only historical scan via the configured ResearchTool scanner.",
      inputSchema: {
        instrumentId: z.string().min(1),
        timeframe: TimeframeSchema,
        startTs: z.number().int().nonnegative(),
        endTs: z.number().int().nonnegative(),
        pluginIds: z.array(z.string().min(1)).optional(),
        horizonBars: z.number().int().positive().optional(),
      },
    },
    async (args) =>
      runTool(() =>
        gateway.runHistoricalScan(ctxFor(), {
          instrumentId: args.instrumentId,
          timeframe: args.timeframe,
          startTs: args.startTs,
          endTs: args.endTs,
          ...(args.pluginIds !== undefined ? { pluginIds: args.pluginIds } : {}),
          ...(args.horizonBars !== undefined ? { horizonBars: args.horizonBars } : {}),
        }),
      ),
  );

  server.registerTool(
    "upsert_chart_overlay",
    {
      description:
        "Directly create or update an AI-sourced ChartOverlay bound to an existing EvidenceSnapshot (cannot mutate HUMAN or SCRIPT overlays). timeframe is analysis context. lifecycle.level is structural scale. Supply all remaining purposes with a reason on each change, empty only for invalid. Retain anchors. Set lifecycle.tone ('support' | 'resistance' | 'invalidation' | 'target' | 'neutral') or explicit lifecycle.color / geometry.color for semantic line coloring.",
      inputSchema: {
        overlayId: z.string().min(1).optional(),
        instrumentId: z.string().min(1),
        timeframe: TimeframeSchema.optional(),
        snapshotId: z.string().min(1),
        title: z.string().min(1),
        geometry: ChartOverlayGeometrySchema,
        lifecycle: OverlayLifecycleSchema.optional(),
      },
    },
    async (args) =>
      runTool(() =>
        gateway.upsertOverlay(ctxFor(), {
          ...(args.overlayId !== undefined ? { overlayId: args.overlayId } : {}),
          instrumentId: args.instrumentId,
          ...(args.timeframe !== undefined ? { timeframe: args.timeframe } : {}),
          snapshotId: args.snapshotId,
          kind: args.geometry.kind,
          source: "AI",
          title: args.title,
          geometry: args.geometry,
          ...(args.lifecycle && { lifecycle: args.lifecycle }),
        }),
      ),
  );

  server.registerTool(
    "deactivate_chart_overlay",
    {
      description:
        "Retire an AI overlay only when all uses have ended. Provide reason for managed overlays. Preserves history and rejects HUMAN and SCRIPT.",
      inputSchema: {
        overlayId: z.string().min(1),
        snapshotId: z.string().min(1).optional(),
        reason: z.string().trim().min(1).optional(),
      },
    },
    async (args) =>
      runTool(() => gateway.deactivateOverlay(ctxFor(), args.overlayId, args.snapshotId, args.reason)),
  );

  server.registerTool(
    "publish_briefing",
    {
      description:
        "Directly publish or update an AI-sourced MarketBriefing bound to an existing EvidenceSnapshot (also archived immutably in analysis_conclusions).",
      inputSchema: {
        ...ThesisConditionSchema.shape,
        briefingId: z.string().min(1).optional(),
        instrumentId: z.string().min(1),
        timeframe: TimeframeSchema.optional(),
        snapshotId: z.string().min(1),
        title: z.string().min(1),
        summary: z.string().min(1),
        keyFindings: z.array(z.string().min(1)),
        rationale: z.string().min(1).optional(),
        evidenceRefs: z.array(z.string().min(1)).optional(),
        wakeupId: z.string().min(1).optional(),
        analysisMode: AnalysisModeSchema.optional(),
        cutoffTs: z.number().int().nonnegative().optional(),
        verdict: AnalysisConclusionVerdictSchema.optional(),
        model: z.string().min(1).optional(),
        decisionTrace: DecisionTraceSchema.optional(),
        actorId: z.string().min(1).optional(),
      },
    },
    async (args) =>
      runTool(() =>
        gateway.publishBriefing(ctxFor(args.actorId), {
          ...ThesisConditionSchema.parse(args),
          ...(args.briefingId !== undefined ? { briefingId: args.briefingId } : {}),
          instrumentId: args.instrumentId,
          ...(args.timeframe !== undefined ? { timeframe: args.timeframe } : {}),
          snapshotId: args.snapshotId,
          title: args.title,
          summary: args.summary,
          keyFindings: args.keyFindings,
          ...(args.rationale !== undefined ? { rationale: args.rationale } : {}),
          ...(args.evidenceRefs !== undefined ? { evidenceRefs: args.evidenceRefs } : {}),
          ...(args.wakeupId !== undefined ? { wakeupId: args.wakeupId } : {}),
          ...(args.analysisMode !== undefined ? { analysisMode: args.analysisMode } : {}),
          ...(args.cutoffTs !== undefined ? { cutoffTs: args.cutoffTs } : {}),
          ...(args.verdict !== undefined ? { verdict: args.verdict } : {}),
          ...(args.model !== undefined ? { model: args.model } : {}),
          ...(args.decisionTrace !== undefined ? { decisionTrace: args.decisionTrace } : {}),
          source: "AI",
        }),
      ),
  );

  server.registerTool(
    "deactivate_briefing",
    {
      description:
        "Soft-deactivate an AI-sourced MarketBriefing while preserving history (rejects HUMAN and SCRIPT briefings).",
      inputSchema: {
        briefingId: z.string().min(1),
      },
    },
    async (args) => runTool(() => gateway.deactivateBriefing(ctxFor(), args.briefingId)),
  );

  server.registerTool(
    "list_briefings",
    {
      description:
        "List MarketBriefings across HUMAN, SCRIPT, and AI sources, optionally including soft-deactivated historical briefings.",
      inputSchema: {
        instrumentId: z.string().min(1).optional(),
        timeframe: TimeframeSchema.optional(),
        outputSources: z.array(OutputSourceSchema).optional(),
        includeInactive: z.boolean().optional(),
        limit: z.number().int().positive().max(200).optional(),
        detail: McpDetailModeSchema.optional(),
      },
    },
    async (args) =>
      runTool(async () => {
        const effectiveLimit =
          args.detail === "compact" ? Math.min(args.limit ?? 10, 20) : args.limit;
        const briefings = await gateway.listBriefings(ctxFor(), {
          ...(args.instrumentId !== undefined ? { instrumentId: args.instrumentId } : {}),
          ...(args.timeframe !== undefined ? { timeframe: args.timeframe } : {}),
          ...(args.outputSources !== undefined ? { outputSources: args.outputSources } : {}),
          ...(args.includeInactive !== undefined
            ? { includeInactive: args.includeInactive }
            : {}),
          ...(effectiveLimit !== undefined ? { limit: effectiveLimit } : {}),
        });
        return args.detail === "compact" ? compactBriefingsResult(briefings) : briefings;
      }),
  );

  server.registerTool(
    "record_analysis_conclusion",
    {
      description:
        "Append an immutable AI analysis conclusion to the persistent archive (supports single/multi-instrument, market-wide screeners, stand-aside decisions, account/risk reviews, research scans, and snapshot-free analyses).",
      inputSchema: {
        analysisId: z.string().min(1).optional(),
        idempotencyKey: z.string().min(1).optional(),
        model: z.string().min(1).optional(),
        scopeKind: AnalysisConclusionScopeKindSchema,
        verdict: AnalysisConclusionVerdictSchema,
        analysisMode: AnalysisModeSchema.optional(),
        cutoffTs: z.number().int().nonnegative().optional(),
        instrumentIds: z.array(z.string().min(1)).optional(),
        timeframes: z.array(TimeframeSchema).optional(),
        title: z.string().min(1),
        summary: z.string().min(1),
        keyFindings: z.array(z.string().min(1)).optional(),
        rationale: z.string().min(1).optional(),
        evidenceRefs: z.array(z.string().min(1)).optional(),
        snapshotIds: z.array(z.string().min(1)).optional(),
        wakeupId: z.string().min(1).optional(),
        briefingId: z.string().min(1).optional(),
        draftId: z.string().min(1).optional(),
        roundId: z.string().min(1).optional(),
        replaySessionId: z.string().min(1).optional(),
        triggerId: z.string().min(1).optional(),
        decisionTrace: DecisionTraceSchema.optional(),
        actorId: z.string().min(1).optional(),
      },
    },
    async (args) =>
      runTool(() =>
        gateway.recordAnalysisConclusion(ctxFor(args.actorId), {
          ...(args.analysisId !== undefined ? { analysisId: args.analysisId } : {}),
          ...(args.idempotencyKey !== undefined ? { idempotencyKey: args.idempotencyKey } : {}),
          ...(args.model !== undefined ? { model: args.model } : {}),
          scopeKind: args.scopeKind,
          verdict: args.verdict,
          ...(args.analysisMode !== undefined ? { analysisMode: args.analysisMode } : {}),
          ...(args.cutoffTs !== undefined ? { cutoffTs: args.cutoffTs } : {}),
          ...(args.instrumentIds !== undefined ? { instrumentIds: args.instrumentIds } : {}),
          ...(args.timeframes !== undefined ? { timeframes: args.timeframes } : {}),
          title: args.title,
          summary: args.summary,
          ...(args.keyFindings !== undefined ? { keyFindings: args.keyFindings } : {}),
          ...(args.rationale !== undefined ? { rationale: args.rationale } : {}),
          ...(args.evidenceRefs !== undefined ? { evidenceRefs: args.evidenceRefs } : {}),
          ...(args.snapshotIds !== undefined ? { snapshotIds: args.snapshotIds } : {}),
          ...(args.wakeupId !== undefined ? { wakeupId: args.wakeupId } : {}),
          ...(args.briefingId !== undefined ? { briefingId: args.briefingId } : {}),
          ...(args.draftId !== undefined ? { draftId: args.draftId } : {}),
          ...(args.roundId !== undefined ? { roundId: args.roundId } : {}),
          ...(args.replaySessionId !== undefined
            ? { replaySessionId: args.replaySessionId }
            : {}),
          ...(args.triggerId !== undefined ? { triggerId: args.triggerId } : {}),
          ...(args.decisionTrace !== undefined ? { decisionTrace: args.decisionTrace } : {}),
          source: "AI",
        }),
      ),
  );

  server.registerTool(
    "list_analysis_conclusions",
    {
      description:
        "Query historical immutable analysis conclusions across instruments, verdicts, sources, and time ranges with cursor pagination (supports maxCutoffTs for PIT backtest safety).",
      inputSchema: {
        instrumentId: z.string().min(1).optional(),
        source: OutputSourceSchema.optional(),
        principal: PrincipalSchema.optional(),
        scopeKind: AnalysisConclusionScopeKindSchema.optional(),
        verdict: AnalysisConclusionVerdictSchema.optional(),
        analysisMode: AnalysisModeSchema.optional(),
        wakeupId: z.string().min(1).optional(),
        snapshotId: z.string().min(1).optional(),
        draftId: z.string().min(1).optional(),
        roundId: z.string().min(1).optional(),
        replaySessionId: z.string().min(1).optional(),
        fromTs: z.number().int().nonnegative().optional(),
        toTs: z.number().int().nonnegative().optional(),
        maxCutoffTs: z.number().int().nonnegative().optional(),
        search: z.string().min(1).optional(),
        beforeSeq: z.number().int().positive().optional(),
        limit: z.number().int().positive().max(200).optional(),
        detail: McpDetailModeSchema.optional(),
      },
    },
    async (args) =>
      runTool(async () => {
        const effectiveLimit =
          args.detail === "compact" ? Math.min(args.limit ?? 10, 20) : args.limit;
        const page = await gateway.listAnalysisConclusions(ctxFor(), {
          ...(args.instrumentId !== undefined ? { instrumentId: args.instrumentId } : {}),
          ...(args.source !== undefined ? { source: args.source } : {}),
          ...(args.principal !== undefined ? { principal: args.principal } : {}),
          ...(args.scopeKind !== undefined ? { scopeKind: args.scopeKind } : {}),
          ...(args.verdict !== undefined ? { verdict: args.verdict } : {}),
          ...(args.analysisMode !== undefined ? { analysisMode: args.analysisMode } : {}),
          ...(args.wakeupId !== undefined ? { wakeupId: args.wakeupId } : {}),
          ...(args.snapshotId !== undefined ? { snapshotId: args.snapshotId } : {}),
          ...(args.draftId !== undefined ? { draftId: args.draftId } : {}),
          ...(args.roundId !== undefined ? { roundId: args.roundId } : {}),
          ...(args.replaySessionId !== undefined
            ? { replaySessionId: args.replaySessionId }
            : {}),
          ...(args.fromTs !== undefined ? { fromTs: args.fromTs } : {}),
          ...(args.toTs !== undefined ? { toTs: args.toTs } : {}),
          ...(args.maxCutoffTs !== undefined ? { maxCutoffTs: args.maxCutoffTs } : {}),
          ...(args.search !== undefined ? { search: args.search } : {}),
          ...(args.beforeSeq !== undefined ? { beforeSeq: args.beforeSeq } : {}),
          ...(effectiveLimit !== undefined ? { limit: effectiveLimit } : {}),
        });
        return args.detail === "compact"
          ? compactAnalysisConclusionsResult(page, args.limit)
          : page;
      }),
  );

  server.registerTool(
    "list_plugins",
    {
      description:
        "List registered Core plugins (indicator, structure, signal) with origin (BUILTIN | HUMAN | AI), removable flag, and active config.",
      inputSchema: {},
    },
    async () => runTool(() => gateway.listPlugins(ctxFor())),
  );

  server.registerTool(
    "validate_user_plugin",
    {
      description:
        "Validate TypeScript plugin source through all 3 gates (schema + static AST/import purity & zero-bare-float check, bounded-timeout sample run, PIT lookahead invariance) returning exact diagnostics without saving.",
      inputSchema: {
        code: z.string().min(1),
        timeoutMs: z.number().int().positive().max(30_000).optional(),
      },
    },
    async (args) =>
      runTool(() =>
        gateway.validateUserPlugin(ctxFor(), {
          code: args.code,
          ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
        }),
      ),
  );

  server.registerTool(
    "save_user_plugin",
    {
      description:
        "Validate, save an AI-authored TypeScript plugin into the isolated user plugins directory, and hot-reload DeterministicCore (cannot overwrite BUILTIN or HUMAN plugins).",
      inputSchema: {
        code: z.string().min(1),
        enabled: z.boolean().optional(),
        hotReload: z.boolean().optional(),
        timeoutMs: z.number().int().positive().max(30_000).optional(),
      },
    },
    async (args) =>
      runTool(() =>
        gateway.saveUserPlugin(ctxFor(), {
          code: args.code,
          ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
          ...(args.hotReload !== undefined ? { hotReload: args.hotReload } : {}),
          ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
        }),
      ),
  );

  server.registerTool(
    "reload_plugins",
    {
      description:
        "Hot-reload both the built-in core plugins directory and the isolated user plugins directory into DeterministicCore and broadcast plugin.reloaded over /ws/events.",
      inputSchema: {},
    },
    async () => runTool(() => gateway.reloadPlugins(ctxFor())),
  );

  server.registerTool(
    "remove_user_plugin",
    {
      description:
        "Remove and deactivate an AI-authored plugin from the isolated user plugins directory and hot-reload DeterministicCore (rejects BUILTIN and HUMAN plugins).",
      inputSchema: {
        pluginId: z.string().min(1),
      },
    },
    async (args) => runTool(() => gateway.removeUserPlugin(ctxFor(), args.pluginId)),
  );

  server.registerTool(
    "list_alerts",
    {
      description:
        "List AlertRules across HUMAN, SCRIPT, and AI sources (active and paused by default; soft-deactivated excluded unless includeDeactivated=true).",
      inputSchema: {
        instrumentId: z.string().min(1).optional(),
        outputSources: z.array(OutputSourceSchema).optional(),
        statuses: z.array(AlertRuleStatusSchema).optional(),
        includeDeactivated: z.boolean().optional(),
      },
    },
    async (args) =>
      runTool(() =>
        gateway.listAlertRules(ctxFor(), args.instrumentId, {
          ...(args.outputSources !== undefined ? { outputSources: args.outputSources } : {}),
          ...(args.statuses !== undefined ? { statuses: args.statuses } : {}),
          ...(args.includeDeactivated !== undefined
            ? { includeDeactivated: args.includeDeactivated }
            : {}),
        }),
      ),
  );

  server.registerTool(
    "upsert_alert",
    {
      description:
        "Create or modify an AI-sourced AlertRule (price cross, overlay touch, plugin_signal, or closed-bar indicator_condition supporting cross_above, cross_below, gt, gte, lt, lte). Set triggerOnce: true to auto-deactivate after the first trigger (use for one-shot pullback/zone alerts). Cannot mutate HUMAN or SCRIPT alerts.",
      inputSchema: {
        alertId: z.string().min(1).optional(),
        instrumentId: z.string().min(1),
        timeframe: TimeframeSchema,
        name: z.string().min(1),
        condition: AlertConditionSchema,
        status: z.enum(["active", "paused"]).optional(),
        cooldownMs: z.number().int().nonnegative().optional(),
        triggerOnce: z.boolean().optional(),
        snapshotId: z.string().min(1).optional(),
        traceRef: z.string().min(1).optional(),
      },
    },
    async (args) =>
      runTool(() =>
        gateway.upsertAlertRule(ctxFor(), {
          ...(args.alertId !== undefined ? { alertId: args.alertId } : {}),
          instrumentId: args.instrumentId,
          timeframe: args.timeframe,
          name: args.name,
          condition: args.condition,
          source: "AI",
          ...(args.status !== undefined ? { status: args.status } : {}),
          ...(args.cooldownMs !== undefined ? { cooldownMs: args.cooldownMs } : {}),
          ...(args.triggerOnce !== undefined ? { triggerOnce: args.triggerOnce } : {}),
          ...(args.snapshotId !== undefined ? { snapshotId: args.snapshotId } : {}),
          ...(args.traceRef !== undefined ? { traceRef: args.traceRef } : {}),
        }),
      ),
  );

  server.registerTool(
    "control_alert",
    {
      description:
        "Pause, resume, or soft-deactivate an AI-sourced AlertRule (preserves deactivated alerts for audit; rejects HUMAN or SCRIPT alerts with FORBIDDEN).",
      inputSchema: {
        alertId: z.string().min(1),
        action: z.enum(["pause", "resume", "deactivate"]),
      },
    },
    async (args) =>
      runTool(() => {
        const ctx = ctxFor();
        if (args.action === "pause") {
          return gateway.pauseAlertRule(ctx, args.alertId);
        }
        if (args.action === "resume") {
          return gateway.resumeAlertRule(ctx, args.alertId);
        }
        return gateway.deactivateAlertRule(ctx, args.alertId);
      }),
  );

  server.registerTool(
    "list_watchlist_alerts",
    {
      description:
        "List WatchlistAlertRules bound to watchlists or the Dynamic Candidate Pool across HUMAN, SCRIPT, and AI sources.",
      inputSchema: {
        outputSources: z.array(OutputSourceSchema).optional(),
        statuses: z.array(AlertRuleStatusSchema).optional(),
        includeDeactivated: z.boolean().optional(),
        targetKind: WatchlistAlertTargetKindSchema.optional(),
        watchlistId: z.string().min(1).optional(),
      },
    },
    async (args) =>
      runTool(() =>
        gateway.listWatchlistAlertRules(ctxFor(), {
          ...(args.outputSources !== undefined ? { outputSources: args.outputSources } : {}),
          ...(args.statuses !== undefined ? { statuses: args.statuses } : {}),
          ...(args.includeDeactivated !== undefined
            ? { includeDeactivated: args.includeDeactivated }
            : {}),
          ...(args.targetKind !== undefined ? { targetKind: args.targetKind } : {}),
          ...(args.watchlistId !== undefined ? { watchlistId: args.watchlistId } : {}),
        }),
      ),
  );

  server.registerTool(
    "upsert_watchlist_alert",
    {
      description:
        "Create or modify an AI-sourced WatchlistAlertRule targeting an ObservationWatchlist or the Dynamic Candidate Pool (uses Viewing Cache only; never promotes symbols to Archived Dataset).",
      inputSchema: {
        watchlistAlertId: z.string().min(1).optional(),
        name: z.string().min(1),
        target: WatchlistAlertTargetSchema,
        timeframe: TimeframeSchema,
        condition: WatchlistAlertConditionSchema,
        status: z.enum(["active", "paused"]).optional(),
        perInstrumentCooldownMs: z.number().int().nonnegative().optional(),
        batchWindowMs: z.number().int().nonnegative().optional(),
        rateLimitWindowMs: z.number().int().positive().optional(),
        maxTriggersPerWindow: z.number().int().positive().optional(),
        snapshotId: z.string().min(1).optional(),
        traceRef: z.string().min(1).optional(),
      },
    },
    async (args) =>
      runTool(() =>
        gateway.upsertWatchlistAlertRule(ctxFor(), {
          ...(args.watchlistAlertId !== undefined
            ? { watchlistAlertId: args.watchlistAlertId }
            : {}),
          name: args.name,
          target: args.target,
          timeframe: args.timeframe,
          condition: args.condition,
          source: "AI",
          ...(args.status !== undefined ? { status: args.status } : {}),
          ...(args.perInstrumentCooldownMs !== undefined
            ? { perInstrumentCooldownMs: args.perInstrumentCooldownMs }
            : {}),
          ...(args.batchWindowMs !== undefined ? { batchWindowMs: args.batchWindowMs } : {}),
          ...(args.rateLimitWindowMs !== undefined
            ? { rateLimitWindowMs: args.rateLimitWindowMs }
            : {}),
          ...(args.maxTriggersPerWindow !== undefined
            ? { maxTriggersPerWindow: args.maxTriggersPerWindow }
            : {}),
          ...(args.snapshotId !== undefined ? { snapshotId: args.snapshotId } : {}),
          ...(args.traceRef !== undefined ? { traceRef: args.traceRef } : {}),
        }),
      ),
  );

  server.registerTool(
    "control_watchlist_alert",
    {
      description:
        "Pause, resume, or soft-deactivate an AI-sourced WatchlistAlertRule (rejects HUMAN or SCRIPT rules with FORBIDDEN).",
      inputSchema: {
        watchlistAlertId: z.string().min(1),
        action: z.enum(["pause", "resume", "deactivate"]),
      },
    },
    async (args) =>
      runTool(() => {
        const ctx = ctxFor();
        if (args.action === "pause") {
          return gateway.pauseWatchlistAlertRule(ctx, args.watchlistAlertId);
        }
        if (args.action === "resume") {
          return gateway.resumeWatchlistAlertRule(ctx, args.watchlistAlertId);
        }
        return gateway.deactivateWatchlistAlertRule(ctx, args.watchlistAlertId);
      }),
  );

  server.registerTool(
    "list_watchlists",
    {
      description:
        "List observation watchlists across HUMAN, SCRIPT, and AI sources (active watchlists by default).",
      inputSchema: {
        outputSources: z.array(OutputSourceSchema).optional(),
        includeInactive: z.boolean().optional(),
      },
    },
    async (args) =>
      runTool(() =>
        gateway.listWatchlists(ctxFor(), {
          ...(args.outputSources !== undefined ? { outputSources: args.outputSources } : {}),
          ...(args.includeInactive !== undefined
            ? { includeInactive: args.includeInactive }
            : {}),
        }),
      ),
  );

  server.registerTool(
    "update_watchlist",
    {
      description:
        "Create, update, add/remove instruments, or soft-deactivate an AI-owned observation watchlist (cannot mutate HUMAN or SCRIPT watchlists).",
      inputSchema: {
        watchlistId: z.string().min(1).optional(),
        name: z.string().min(1).optional(),
        description: z.string().optional(),
        instrumentIds: z.array(z.string().min(1)).optional(),
        addInstrumentIds: z.array(z.string().min(1)).optional(),
        removeInstrumentIds: z.array(z.string().min(1)).optional(),
        snapshotId: z.string().min(1).optional(),
        deactivate: z.boolean().optional(),
      },
    },
    async (args) =>
      runTool(async () => {
        const ctx = ctxFor();
        if (args.deactivate) {
          if (!args.watchlistId) {
            throw new GatewayError(
              "BAD_REQUEST",
              400,
              "watchlistId is required when deactivate=true",
            );
          }
          return gateway.deactivateWatchlist(ctx, args.watchlistId);
        }
        if (
          args.watchlistId &&
          (args.addInstrumentIds !== undefined ||
            args.removeInstrumentIds !== undefined ||
            args.instrumentIds === undefined)
        ) {
          const existing = gateway.core.getWatchlist(args.watchlistId);
          if (existing) {
            return gateway.patchWatchlist(ctx, args.watchlistId, {
              ...(args.name !== undefined ? { name: args.name } : {}),
              ...(args.description !== undefined ? { description: args.description } : {}),
              ...(args.instrumentIds !== undefined ? { instrumentIds: args.instrumentIds } : {}),
              ...(args.addInstrumentIds !== undefined
                ? { addInstrumentIds: args.addInstrumentIds }
                : {}),
              ...(args.removeInstrumentIds !== undefined
                ? { removeInstrumentIds: args.removeInstrumentIds }
                : {}),
              ...(args.snapshotId !== undefined ? { snapshotId: args.snapshotId } : {}),
            });
          }
        }
        if (!args.name) {
          throw new GatewayError(
            "BAD_REQUEST",
            400,
            "name is required when creating a new watchlist",
          );
        }
        return gateway.upsertWatchlist(ctx, {
          ...(args.watchlistId !== undefined ? { watchlistId: args.watchlistId } : {}),
          name: args.name,
          source: "AI",
          instrumentIds: args.instrumentIds ?? args.addInstrumentIds ?? [],
          ...(args.description !== undefined ? { description: args.description } : {}),
          ...(args.snapshotId !== undefined ? { snapshotId: args.snapshotId } : {}),
        });
      }),
  );

  server.registerTool(
    "get_market_scanner",
    {
      description:
        "Read the current L0 Market Scanner configuration and Dynamic Candidate Pool (silent perpetual opportunity board; does not trigger alerts or archive data).",
      inputSchema: {},
    },
    async () => runTool(() => gateway.getMarketScanner(ctxFor())),
  );

  server.registerTool(
    "update_scanner_config",
    {
      description:
        "Update L0 Market Scanner configuration (venues, refreshIntervalMs, topVolumeCount, anomalyCount, maxPoolSize, min thresholds) and refresh the candidate pool immediately.",
      inputSchema: {
        enabled: z.boolean().optional(),
        venues: z.array(ScannerVenueSchema).min(1).optional(),
        refreshIntervalMs: z.number().int().min(10_000).max(3_600_000).optional(),
        topVolumeCount: z.number().int().min(0).max(100).optional(),
        anomalyCount: z.number().int().min(0).max(100).optional(),
        maxPoolSize: z.number().int().min(1).max(200).optional(),
        minQuoteVolume24h: DecimalStrSchema.optional(),
        minAbsPriceChangePct24h: DecimalStrSchema.optional(),
        minAbsFundingRate: DecimalStrSchema.optional(),
      },
    },
    async (args) => runTool(() => gateway.updateScannerConfig(ctxFor(), args)),
  );

  server.registerTool(
    "get_market_tickers",
    {
      description:
        "Read latest in-memory L0 perpetual MarketTickerSnapshots across enabled venues.",
      inputSchema: {
        venue: z.string().min(1).optional(),
        limit: z.number().int().positive().max(500).optional(),
      },
    },
    async (args) =>
      runTool(() =>
        gateway.getMarketTickers(ctxFor(), {
          ...(args.venue !== undefined ? { venue: args.venue } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        }),
      ),
  );

  server.registerTool(
    "manage_pinned_collectors",
    {
      description:
        "Read or update Pinned Collector perpetual subscriptions (action: list|set|add|remove; max 10 perpetual instruments).",
      inputSchema: {
        action: z.enum(["list", "set", "add", "remove"]),
        instrumentIds: z.array(z.string().min(1)).optional(),
      },
    },
    async (args) =>
      runTool(async () => {
        const ctx = ctxFor();
        if (args.action === "list") {
          return gateway.listPinnedCollectors(ctx);
        }
        const ids = args.instrumentIds ?? [];
        if (args.action === "set") {
          return gateway.setPinnedCollectors(ctx, { instrumentIds: ids });
        }
        if (args.action === "add") {
          return gateway.addPinnedCollectors(ctx, { instrumentIds: ids });
        }
        return gateway.removePinnedCollectors(ctx, { instrumentIds: ids });
      }),
  );

  server.registerTool(
    "query_market_data",
    {
      description:
        "Time-scoped market data query enforcing LIVE (latest + history) vs BACKTEST (hard tsAvailable <= cutoffTs cutoff, historical lookback permitted) with explicit local coverage & missing-range gap reporting.",
      inputSchema: {
        instrumentId: z.string().min(1),
        timeframe: TimeframeSchema,
        analysisMode: AnalysisModeSchema.optional(),
        wakeupId: z.string().min(1).optional(),
        cutoffTs: z.number().int().nonnegative().optional(),
        startTs: z.number().int().nonnegative().optional(),
        endTs: z.number().int().nonnegative().optional(),
        beforeTs: z.number().int().nonnegative().optional(),
        limitBars: z.number().int().positive().max(2_000).optional(),
        includeDerivatives: z.boolean().optional(),
        detail: McpDetailModeSchema.optional(),
      },
    },
    async (args) =>
      runTool(async () => {
        const { detail, ...queryArgs } = args;
        if (detail === "compact") {
          const hasExplicitRange = queryArgs.startTs !== undefined || queryArgs.endTs !== undefined;
          const compactQueryArgs = {
            ...queryArgs,
            ...(queryArgs.limitBars !== undefined
              ? { limitBars: Math.min(queryArgs.limitBars, 200) }
              : !hasExplicitRange
                ? { limitBars: 200 }
                : {}),
          };
          const result = await gateway.queryMarketData(ctxFor(), compactQueryArgs);
          return compactQueryMarketDataResult(result);
        }
        return gateway.queryMarketData(ctxFor(), queryArgs);
      }),
  );

  server.registerTool(
    "get_aggregated_context",
    {
      description:
        "Single-call aggregated context returning bars, local coverage/gaps, online/snapshot/on-demand plugin indicator & structure outputs, 3-source (HUMAN/SCRIPT/AI) overlays & alerts, and derivatives summaries around a wakeupId or timestamp/instrument/timeframe.",
      inputSchema: {
        wakeupId: z.string().min(1).optional(),
        instrumentId: z.string().min(1).optional(),
        timeframe: TimeframeSchema.optional(),
        anchorTs: z.number().int().nonnegative().optional(),
        timestamp: z.number().int().nonnegative().optional(),
        analysisMode: AnalysisModeSchema.optional(),
        cutoffTs: z.number().int().nonnegative().optional(),
        limitBars: z.number().int().positive().max(2_000).optional(),
        beforeBars: z.number().int().positive().max(2_000).optional(),
        afterBars: z.number().int().nonnegative().max(2_000).optional(),
        includePlugins: z.boolean().optional(),
        pluginIds: z.array(z.string().min(1)).optional(),
        pluginInstances: z.array(PluginInstanceDescriptorSchema).optional(),
        includeDerivatives: z.boolean().optional(),
        includeOverlaysAndAlerts: z.boolean().optional(),
        detail: McpDetailModeSchema.optional(),
      },
    },
    async (args) =>
      runTool(async () => {
        const { detail, ...ctxArgs } = args;
        const result = await gateway.getAggregatedContext(ctxFor(), ctxArgs);
        return detail === "compact" ? compactAggregatedContextResult(result) : result;
      }),
  );

  server.registerTool(
    "screen_instruments",
    {
      description:
        "Single-call multi-instrument screener evaluating archived, pinned, watchlist, or specified instruments against plugin signals/structures or derivative filters with LIVE/BACKTEST time scoping.",
      inputSchema: {
        pool: z.enum(["archived", "pinned", "watchlist", "all"]).optional(),
        watchlistId: z.string().min(1).optional(),
        instrumentIds: z.array(z.string().min(1)).optional(),
        venue: z.string().min(1).optional(),
        contractType: ContractTypeSchema.optional(),
        timeframe: TimeframeSchema.optional(),
        analysisMode: AnalysisModeSchema.optional(),
        cutoffTs: z.number().int().nonnegative().optional(),
        lookbackBars: z.number().int().positive().max(1_000).optional(),
        signalLookbackBars: z.number().int().positive().max(200).optional(),
        pluginIds: z.array(z.string().min(1)).optional(),
        signalNames: z.array(z.string().min(1)).optional(),
        signalDirection: PluginSignalDirectionSchema.optional(),
        structureKinds: z.array(ChartOverlayKindSchema).optional(),
        derivativeFilters: ScreenerDerivativeFilterSchema.optional(),
        requireAllFilters: z.boolean().optional(),
        limit: z.number().int().positive().max(100).optional(),
      },
    },
    async (args) => runTool(() => gateway.screenInstruments(ctxFor(), args)),
  );

  server.registerTool(
    "enqueue_download_job",
    {
      description:
        "Enqueue an AI-initiated background DownloadJob to backfill missing historical bars/derivatives bounded by VenueDataCapability (visible and cancelable by the user in DataDownloadsModal).",
      inputSchema: {
        instrumentId: z.string().min(1),
        timeframes: z.array(TimeframeSchema).min(1).optional(),
        includeDerivatives: z.boolean().optional(),
        derivativeGranularities: z.array(z.string().min(1)).min(1).optional(),
        rangePreset: DownloadRangePresetSchema.optional(),
        startTs: z.number().int().nonnegative().optional(),
        endTs: z.number().int().nonnegative().optional(),
      },
    },
    async (args) =>
      runTool(() =>
        gateway.enqueueDownloadJob(ctxFor(), {
          ...args,
          source: "AI",
        }),
      ),
  );

  server.registerTool(
    "list_download_jobs",
    {
      description: "List background DownloadJobs across HUMAN, SCRIPT, and AI sources.",
      inputSchema: {
        instrumentId: z.string().min(1).optional(),
        state: DownloadJobStateSchema.optional(),
        source: OutputSourceSchema.optional(),
      },
    },
    async (args) =>
      runTool(async () => {
        const jobs = await gateway.listDownloadJobs(ctxFor());
        return jobs.filter((job) => {
          if (args.instrumentId !== undefined && job.instrumentId !== args.instrumentId) {
            return false;
          }
          if (args.state !== undefined && job.state !== args.state) {
            return false;
          }
          if (args.source !== undefined && resolveDownloadJobSource(job) !== args.source) {
            return false;
          }
          return true;
        });
      }),
  );

  server.registerTool(
    "get_download_job",
    {
      description: "Inspect progress, coverage, and status of a specific DownloadJob by jobId.",
      inputSchema: {
        jobId: z.string().min(1),
      },
    },
    async (args) => runTool(() => gateway.getDownloadJob(ctxFor(), args.jobId)),
  );

  server.registerTool(
    "submit_research_scan_job",
    {
      description:
        "Submit an asynchronous background ResearchScanJob (supporting multi-parameter comparison) managed by ResearchJobManager.",
      inputSchema: {
        instrumentId: z.string().min(1),
        timeframe: TimeframeSchema,
        startTs: z.number().int().nonnegative(),
        endTs: z.number().int().nonnegative(),
        pluginIds: z.array(z.string().min(1)).optional(),
        pluginParams: z.record(z.string().min(1), z.record(z.string(), z.unknown())).optional(),
        indicatorConditions: z.array(IndicatorAlertConditionSchema).min(1).optional(),
        parameterSets: z
          .array(ResearchScanParameterSetSchema)
          .min(1)
          .max(MAX_RESEARCH_PARAMETER_SETS)
          .optional(),
        horizonBars: z.number().int().positive().optional(),
        warmupBars: z.number().int().nonnegative().optional(),
        touchTolerancePct: DecimalStrSchema.optional(),
        referenceTs: z.number().int().nonnegative().optional(),
      },
    },
    async (args) => runTool(() => gateway.submitResearchJob(ctxFor(), args)),
  );

  server.registerTool(
    "list_research_scan_jobs",
    {
      description: "List background ResearchScanJob summaries.",
      inputSchema: {
        limit: z.number().int().positive().max(100).optional(),
      },
    },
    async (args) => runTool(() => gateway.listResearchJobs(ctxFor(), args.limit)),
  );

  server.registerTool(
    "get_research_scan_job",
    {
      description: "Poll status, progress, and results of an asynchronous ResearchScanJob by jobId.",
      inputSchema: {
        jobId: z.string().min(1),
      },
    },
    async (args) => runTool(() => gateway.getResearchJob(ctxFor(), args.jobId)),
  );

  server.registerTool(
    "cancel_research_scan_job",
    {
      description: "Cancel a queued or running background ResearchScanJob by jobId.",
      inputSchema: {
        jobId: z.string().min(1),
      },
    },
    async (args) => runTool(() => gateway.cancelResearchJob(ctxFor(), args.jobId)),
  );

  server.registerTool(
    "submit_trade_plan_draft",
    {
      description:
        "Submit an AI trade_plan ProposalDraft grounded in an EvidenceSnapshot for human review (never executes directly). Hard-blocked when system/instrument health is degraded/unhealthy or key timeframes have unrepaired data gaps.",
      inputSchema: {
        instrumentId: z.string().min(1),
        snapshotId: z.string().min(1),
        title: z.string().min(1),
        rationale: z.string().min(1),
        evidenceRefs: z.array(z.string().min(1)).min(1),
        payload: TradePlanPayloadSchema,
        actorId: z.string().min(1).optional(),
      },
    },
    async (args) =>
      runTool(() =>
        gateway.submitDraft(ctxFor(args.actorId), {
          instrumentId: args.instrumentId,
          snapshotId: args.snapshotId,
          kind: "trade_plan",
          title: args.title,
          rationale: args.rationale,
          evidenceRefs: args.evidenceRefs,
          payload: args.payload,
          source: "AI",
        }),
      ),
  );

  server.registerTool(
    "preview_position_sizing",
    {
      description:
        "Read-only deterministic Risk Unit position sizing and leverage/liquidation preview. Omit `leverage` to auto-derive the highest isolated order leverage whose liquidation stays beyond the stop plus the sub-account buffer (returned as appliedLeverage/leverageMode); account exposure stays bounded by R-unit sizing and the composite leverage redline. Blocked for EXTERNAL_AGENT when system/instrument health is degraded/unhealthy or key timeframes have unrepaired data gaps.",
      inputSchema: {
        subAccountId: z.string().min(1).optional(),
        instrumentId: z.string().min(1),
        direction: TradeDirectionSchema,
        entryPrice: DecimalStrSchema,
        stopLossPrice: DecimalStrSchema,
        takeProfitPrice: DecimalStrSchema.optional(),
        sizingMode: SizingModeSchema,
        rUnitPct: DecimalStrSchema.optional(),
        fixedNotional: DecimalStrSchema.optional(),
        fixedQty: DecimalStrSchema.optional(),
        leverage: z.number().int().positive().optional(),
        marginMode: MarginModeSchema.optional(),
        probeRatio: DecimalStrSchema.optional(),
        volatilityPercentile: DecimalStrSchema.optional(),
      },
    },
    async (args) => runTool(() => gateway.previewSizing(ctxFor(), args)),
  );

  server.registerTool(
    "get_execution_account_summary",
    {
      description: "Inspect read-only execution sub-account balance, equity, leverage, and trading mode summary.",
      inputSchema: {
        subAccountId: z.string().min(1).optional(),
      },
    },
    async (args) => runTool(() => gateway.getAccountSummary(ctxFor(), args.subAccountId)),
  );

  server.registerTool(
    "list_execution_rounds",
    {
      description: "List read-only PositionRounds (entry/SL/TP protection state, PnL, fees, funding).",
      inputSchema: {
        subAccountId: z.string().min(1).optional(),
        instrumentId: z.string().min(1).optional(),
        activeOnly: z.boolean().optional(),
      },
    },
    async (args) =>
      runTool(() =>
        gateway.listExecutionRounds(ctxFor(), {
          ...(args.subAccountId ? { subAccountId: args.subAccountId } : {}),
          ...(args.instrumentId ? { instrumentId: args.instrumentId } : {}),
          ...(args.activeOnly !== undefined ? { activeOnly: args.activeOnly } : {}),
        }),
      ),
  );

  server.registerTool(
    "list_trade_journal",
    {
      description: "Read-only query of closed PositionRound trade journal with compliant vs violation R-leakage attribution.",
      inputSchema: {
        subAccountId: z.string().min(1).optional(),
        limit: z.number().int().positive().max(200).optional(),
      },
    },
    async (args) =>
      runTool(async () => {
        const [summary, entries] = await Promise.all([
          gateway.getTradeJournalSummary(ctxFor(), args.subAccountId),
          gateway.listTradeJournal(ctxFor(), {
            ...(args.subAccountId ? { subAccountId: args.subAccountId } : {}),
            ...(args.limit !== undefined ? { limit: args.limit } : {}),
          }),
        ]);
        return { summary, entries };
      }),
  );

  server.registerTool(
    "submit_backtest_job",
    {
      description: "Submit an asynchronous full-cost event-driven BacktestJob (6-dim waterfall, 1m pessimistic SL-before-TP, look-ahead preflight).",
      inputSchema: {
        instrumentId: z.string().min(1),
        timeframe: TimeframeSchema,
        startTs: z.number().int().nonnegative(),
        endTs: z.number().int().nonnegative(),
        initialCapital: DecimalStrSchema.optional(),
        warmupBars: z.number().int().nonnegative().optional(),
        orderLatencyMs: z.number().int().nonnegative().optional(),
        eventClockDelayMs: z.number().int().nonnegative().max(3_600_000).optional(),
        strictPitMaxFirstArrivalDelayMs: z.number().int().positive().max(3_600_000).optional(),
        availabilityMode: BacktestAvailabilityModeSchema.optional(),
        makerFeeRate: DecimalStrSchema.optional(),
        takerFeeRate: DecimalStrSchema.optional(),
        liquidationFeeRate: DecimalStrSchema.optional(),
        slippageModel: BacktestSlippageModelSchema.optional(),
        strategy: BacktestStrategyConfigSchema,
        parameterSets: z
          .array(BacktestParameterSetSchema)
          .min(1)
          .max(MAX_RESEARCH_PARAMETER_SETS)
          .optional(),
        validation: BacktestValidationConfigSchema.optional(),
        runLookAheadAudit: z.boolean().optional(),
        runWarmupDriftAudit: z.boolean().optional(),
        seed: z.number().int().nonnegative().optional(),
        persistLedger: z.boolean().optional(),
      },
    },
    async (args) => runTool(() => gateway.submitBacktestJob(ctxFor(), args)),
  );

  server.registerTool(
    "list_backtest_jobs",
    {
      description: "List background BacktestJob summaries.",
      inputSchema: {
        limit: z.number().int().positive().max(100).optional(),
      },
    },
    async (args) => runTool(() => gateway.listBacktestJobs(ctxFor(), args.limit)),
  );

  server.registerTool(
    "get_backtest_job",
    {
      description: "Poll status, progress, and full-cost BacktestReport of a BacktestJob by jobId.",
      inputSchema: {
        jobId: z.string().min(1),
      },
    },
    async (args) => runTool(() => gateway.getBacktestJob(ctxFor(), args.jobId)),
  );

  server.registerTool(
    "cancel_backtest_job",
    {
      description: "Cancel a queued or running BacktestJob by jobId.",
      inputSchema: {
        jobId: z.string().min(1),
      },
    },
    async (args) => runTool(() => gateway.cancelBacktestJob(ctxFor(), args.jobId)),
  );

  server.registerTool(
    "create_agent_replay_session",
    {
      description:
        "Create an Agent Historical Replay backtest session (supports external_mcp step-by-step wakeup loop, built_in_stochastic multi-run Monte Carlo, or llm_endpoint) with optional symbol/price/time anonymization and A/B deterministic baseline.",
      inputSchema: {
        instrumentId: z.string().min(1),
        timeframe: TimeframeSchema,
        startTs: z.number().int().nonnegative(),
        endTs: z.number().int().nonnegative(),
        initialCapital: DecimalStrSchema.optional(),
        warmupBars: z.number().int().nonnegative().optional(),
        driverMode: AgentReplayDriverModeSchema,
        triggerMode: AgentReplayTriggerModeSchema.optional(),
        decisionStrideBars: z.number().int().min(1).max(200).optional(),
        positionStrideBars: z.number().int().min(1).max(200).optional(),
        maxWakeups: z.number().int().min(1).max(1000).optional(),
        thinkingLatencyMs: z.number().int().nonnegative().max(3_600_000).optional(),
        orderLatencyMs: z.number().int().nonnegative().optional(),
        eventClockDelayMs: z.number().int().nonnegative().max(3_600_000).optional(),
        strictPitMaxFirstArrivalDelayMs: z.number().int().positive().max(3_600_000).optional(),
        availabilityMode: BacktestAvailabilityModeSchema.optional(),
        makerFeeRate: DecimalStrSchema.optional(),
        takerFeeRate: DecimalStrSchema.optional(),
        liquidationFeeRate: DecimalStrSchema.optional(),
        slippageModel: BacktestSlippageModelSchema.optional(),
        strategy: BacktestStrategyConfigSchema,
        runs: z.number().int().min(1).max(10).optional(),
        temperature: DecimalStrSchema.optional(),
        seed: z.number().int().nonnegative().optional(),
        anonymize: AgentReplayAnonymizeConfigSchema.optional(),
        compareWithDeterministicBaseline: z.boolean().optional(),
        llmEndpoint: AgentReplayLlmEndpointConfigSchema.optional(),
        promptPersona: z.string().max(1000).optional(),
      },
    },
    async (args) =>
      runReplayTool(
        () => Boolean(args.anonymize?.enabled),
        async () =>
          redactAnonymizedReplayRecord(await gateway.createAgentReplaySession(ctxFor(), args)),
      ),
  );

  server.registerTool(
    "list_agent_replay_sessions",
    {
      description: "List Agent Historical Replay backtest session summaries.",
      inputSchema: {
        limit: z.number().int().positive().max(100).optional(),
      },
    },
    async (args) =>
      runTool(async () => {
        const summaries = await gateway.listAgentReplaySessions(ctxFor(), args.limit);
        return summaries.map((s) => {
          if (!s.anonymized) return s;
          const shiftMs = ANONYMIZED_EPOCH_MS - s.startTs;
          const effectiveShiftMs = shiftMs !== 0 ? shiftMs : ANONYMIZED_ZERO_SHIFT_FALLBACK_MS;
          const shiftSummaryTs = (ts: number): number => Math.max(0, ts + effectiveShiftMs);
          return {
            sessionId: s.sessionId,
            instrumentId: "ASSET-A",
            timeframe: s.timeframe,
            startTs: shiftSummaryTs(s.startTs),
            endTs: shiftSummaryTs(s.endTs),
            driverMode: s.driverMode,
            status: s.status,
            progress: { ...s.progress },
            createdTs: 0,
            anonymized: true,
            plannedRuns: s.plannedRuns,
            completedRuns: s.completedRuns,
            ...(s.medianReturnPct !== undefined ? { medianReturnPct: s.medianReturnPct } : {}),
            ...(s.availabilityMode !== undefined ? { availabilityMode: s.availabilityMode } : {}),
            ...(s.availabilityAssumption !== undefined
              ? { availabilityAssumption: s.availabilityAssumption }
              : {}),
            ...(s.error !== undefined
              ? { error: toSafeAnonymizedReplayErrorMessage("AGENT_REPLAY_FAILED", s.error) }
              : {}),
          };
        });
      }),
  );

  server.registerTool(
    "get_agent_replay_session",
    {
      description:
        "Get full Agent Historical Replay session state including the currently awaiting point-in-time wakeup packet, completed runs, traces, and Monte Carlo / A/B baseline comparison.",
      inputSchema: {
        sessionId: z.string().min(1),
      },
    },
    async (args) => {
      const knownAnon = gateway.isAgentReplaySessionAnonymized?.(args.sessionId) === true;
      return runReplayTool(
        () => knownAnon || gateway.isAgentReplaySessionAnonymized?.(args.sessionId) === true,
        async () =>
          redactAnonymizedReplayRecord(await gateway.getAgentReplaySession(ctxFor(), args.sessionId)),
      );
    },
  );

  server.registerTool(
    "submit_agent_replay_decision",
    {
      description:
        "Submit a historical decision (HOLD, OPEN_PLAN, TIGHTEN_STOP, MOVE_TO_BREAKEVEN, REDUCE_POSITION, CLOSE_POSITION) for an external_mcp replay session awaiting_decision and advance to the next wakeup or completion.",
      inputSchema: {
        sessionId: z.string().min(1),
        action: AgentReplayActionTypeSchema,
        direction: TradeDirectionSchema.optional(),
        entryType: EntryOrderTypeSchema.optional(),
        entryExpiryBars: z.number().int().min(1).max(20).optional(),
        entryPrice: DecimalStrSchema.optional(),
        stopLossPrice: DecimalStrSchema.optional(),
        takeProfitPrice: DecimalStrSchema.optional(),
        takeProfitTargets: z.array(AgentReplayDecisionTakeProfitTargetSchema).min(1).max(4).optional(),
        trailingStop: TrailingStopConfigSchema.optional(),
        probeRatio: DecimalStrSchema.optional(),
        rUnitPct: DecimalStrSchema.optional(),
        reduceRatioPct: DecimalStrSchema.optional(),
        rationale: z.string().min(1).max(2000),
        confidence: DecimalStrSchema.optional(),
        thinkingLatencyMs: z.number().int().nonnegative().max(3_600_000).optional(),
        actorId: z.string().min(1).optional(),
        expectedWakeupIndex: z.number().int().positive().optional(),
      },
    },
    async (args) => {
      const { sessionId, ...decision } = args;
      const knownAnon = gateway.isAgentReplaySessionAnonymized?.(sessionId) === true;
      return runReplayTool(
        () => knownAnon || gateway.isAgentReplaySessionAnonymized?.(sessionId) === true,
        async () =>
          redactAnonymizedReplayRecord(
            await gateway.submitAgentReplayDecision(ctxFor(args.actorId), sessionId, decision),
          ),
      );
    },
  );

  server.registerTool(
    "cancel_agent_replay_session",
    {
      description: "Cancel a running or awaiting_decision Agent Historical Replay session.",
      inputSchema: {
        sessionId: z.string().min(1),
      },
    },
    async (args) => {
      const knownAnon = gateway.isAgentReplaySessionAnonymized?.(args.sessionId) === true;
      return runReplayTool(
        () => knownAnon || gateway.isAgentReplaySessionAnonymized?.(args.sessionId) === true,
        async () =>
          redactAnonymizedReplayRecord(
            await gateway.cancelAgentReplaySession(ctxFor(), args.sessionId),
          ),
      );
    },
  );

  server.registerTool(
    "trigger_latching_stop",
    {
      description:
        "Trigger the unidirectional Latching Stop to lock the system in LATCHED_STOP mode (human-only release).",
      inputSchema: {
        reason: z.string().min(1),
        actorId: z.string().min(1).optional(),
      },
    },
    async (args) =>
      runTool(() => gateway.triggerLatchingStop(ctxFor(args.actorId), args.reason)),
  );

  server.registerTool(
    "list_execution_sub_accounts",
    {
      description:
        "List execution sub-account configurations including mode (paper/live), agentAutonomyMode (DRAFT_ONLY vs PAPER_AUTONOMOUS), risk budgets, and autonomous limits.",
      inputSchema: {},
    },
    async () => runTool(() => gateway.listSubAccounts(ctxFor())),
  );

  server.registerTool(
    "execute_paper_trade_plan",
    {
      description:
        "Autonomously execute an AI trade_plan grounded in an EvidenceSnapshot ONLY on an opted-in paper sub-account (mode='paper' AND agentAutonomyMode='PAPER_AUTONOMOUS') through the 7-step deterministic Risk Guard and Two-Phase Ledger. Forbidden on live and DRAFT_ONLY accounts, and hard-blocked when system/instrument health is degraded/unhealthy or key timeframes have unrepaired data gaps.",
      inputSchema: {
        instrumentId: z.string().min(1),
        snapshotId: z.string().min(1),
        title: z.string().min(1),
        rationale: z.string().min(1),
        evidenceRefs: z.array(z.string().min(1)).min(1),
        payload: TradePlanPayloadSchema,
        actorId: z.string().min(1).optional(),
      },
    },
    async (args) =>
      runTool(() =>
        gateway.executePaperTradePlan(ctxFor(args.actorId), {
          instrumentId: args.instrumentId,
          snapshotId: args.snapshotId,
          kind: "trade_plan",
          title: args.title,
          rationale: args.rationale,
          evidenceRefs: args.evidenceRefs,
          payload: args.payload,
          source: "AI",
        }),
      ),
  );

  server.registerTool(
    "intervene_paper_position",
    {
      description:
        "Perform a monotonic risk-reducing intervention (TIGHTEN_STOP, MOVE_TO_BREAKEVEN, CANCEL_ENTRY, REDUCE_RATIO, CLOSE_ALL) ONLY on an active round belonging to an opted-in PAPER_AUTONOMOUS paper sub-account (always permitted during degraded/unhealthy states as a risk-reduction escape hatch). Stop widening is forbidden.",
      inputSchema: {
        commandId: z.string().min(1),
        subAccountId: z.string().min(1).optional(),
        roundId: z.string().min(1),
        kind: AutonomousInterventionKindSchema,
        basedOnLedgerSeq: z.number().int().nonnegative().optional(),
        newStopLossPrice: DecimalStrSchema.optional(),
        reduceRatioPct: DecimalStrSchema.optional(),
        reason: z.string().min(1).optional(),
        actorId: z.string().min(1).optional(),
      },
    },
    async (args) =>
      runTool(() =>
        gateway.intervenePaperPosition(ctxFor(args.actorId), {
          commandId: args.commandId,
          ...(args.subAccountId !== undefined ? { subAccountId: args.subAccountId } : {}),
          roundId: args.roundId,
          kind: args.kind,
          ...(args.basedOnLedgerSeq !== undefined
            ? { basedOnLedgerSeq: args.basedOnLedgerSeq }
            : {}),
          ...(args.newStopLossPrice !== undefined
            ? { newStopLossPrice: args.newStopLossPrice }
            : {}),
          ...(args.reduceRatioPct !== undefined ? { reduceRatioPct: args.reduceRatioPct } : {}),
          ...(args.reason !== undefined ? { reason: args.reason } : {}),
        }),
      ),
  );

  return server;
}
