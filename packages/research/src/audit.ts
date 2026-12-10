import { createHash } from "node:crypto";
import type {
  BarRecord,
  DataFoundationPort,
  PointInTimeView,
  Timeframe,
} from "@talaria/types";
import { PluginRegistry } from "@talaria/core";
import {
  computeBarCloseTs,
  createPluginReadonlyContext,
  type PluginComputedResult,
  type TalariaPlugin,
} from "@talaria/plugin-sdk";
import { resolvePluginDataRequirements } from "./coverage-guard.js";
import type {
  FutureAppendInvarianceRequest,
  LookAheadAuditReport,
  LookAheadAuditRequest,
  LookAheadMismatch,
} from "./types.js";

const DEFAULT_AUDIT_WARMUP_BARS = 500;
const DEFAULT_SAMPLE_COUNT = 5;

export interface SelectedAuditPlugin {
  readonly plugin: TalariaPlugin<Record<string, unknown>, PluginComputedResult>;
  readonly params: Record<string, unknown>;
}

export function resolveSelectedPlugins(
  registry: PluginRegistry,
  pluginIds?: readonly string[],
  pluginParams?: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
): SelectedAuditPlugin[] {
  const plugins =
    pluginIds !== undefined
      ? pluginIds.map((id) => {
          const found = registry.get(id);
          if (!found) {
            throw new Error(`Unknown plugin: ${id}`);
          }
          return found;
        })
      : [...registry.list()];

  return plugins.map((plugin) => ({
    plugin,
    params: registry.validateParams(
      plugin.manifest.id,
      pluginParams?.[plugin.manifest.id] ?? {},
    ),
  }));
}

function stableSortJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stableSortJson(item));
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const child = record[key];
      if (child !== undefined) {
        sorted[key] = stableSortJson(child);
      }
    }
    return sorted;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(stableSortJson(value));
}

export function sha256String(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function canonicalizePitView(view: PointInTimeView): string {
  return canonicalJson({
    instrumentId: view.instrument.instrumentId,
    timeframe: view.timeframe,
    cutoffTs: view.cutoffTs,
    bars: view.bars,
    derivatives: view.derivatives,
    liquidations: view.liquidations ?? [],
    orderBookSummaries: view.orderBookSummaries ?? [],
    ...(view.extraTimeframeBars !== undefined
      ? { extraTimeframeBars: view.extraTimeframeBars }
      : {}),
  });
}

export function canonicalizePluginOutput(
  plugin: TalariaPlugin<Record<string, unknown>, PluginComputedResult>,
  view: PointInTimeView,
  params: Record<string, unknown>,
): string {
  const ctx = createPluginReadonlyContext(view);
  const result = plugin.compute(ctx, params);
  const overlays = plugin.describeChartOverlays
    ? plugin.describeChartOverlays(result)
    : (result.overlays ?? []);
  return canonicalJson({
    pluginId: plugin.manifest.id,
    version: plugin.manifest.version,
    series: result.series ?? {},
    overlays,
    signals: result.signals ?? [],
  });
}

export function findPitViolations(view: PointInTimeView, cutoffTs: number): string[] {
  const problems: string[] = [];
  for (const bar of view.bars) {
    if (bar.tsAvailable > cutoffTs) {
      problems.push(`bar tsEvent=${bar.tsEvent} has tsAvailable=${bar.tsAvailable} > ${cutoffTs}`);
    }
    if (!bar.isClosed) {
      problems.push(`unclosed bar tsEvent=${bar.tsEvent}`);
    }
  }
  for (const deriv of view.derivatives) {
    if (deriv.tsAvailable > cutoffTs) {
      problems.push(
        `derivative ${deriv.kind} tsEvent=${deriv.tsEvent} has tsAvailable=${deriv.tsAvailable} > ${cutoffTs}`,
      );
    }
  }
  for (const liq of view.liquidations ?? []) {
    if (liq.tsAvailable > cutoffTs) {
      problems.push(
        `liquidation ${liq.side} tsEvent=${liq.tsEvent} has tsAvailable=${liq.tsAvailable} > ${cutoffTs}`,
      );
    }
  }
  for (const ob of view.orderBookSummaries ?? []) {
    if (ob.tsAvailable > cutoffTs) {
      problems.push(
        `orderbook_summary tsEvent=${ob.tsEvent} has tsAvailable=${ob.tsAvailable} > ${cutoffTs}`,
      );
    }
  }
  for (const [tfKey, extraBars] of Object.entries(view.extraTimeframeBars ?? {})) {
    const tf = tfKey as Timeframe;
    for (const bar of extraBars ?? []) {
      if (bar.tsAvailable > cutoffTs) {
        problems.push(
          `extraTimeframe(${tf}) bar tsEvent=${bar.tsEvent} has tsAvailable=${bar.tsAvailable} > ${cutoffTs}`,
        );
      }
      if (!bar.isClosed) {
        problems.push(`unclosed extraTimeframe(${tf}) bar tsEvent=${bar.tsEvent}`);
      }
      if (computeBarCloseTs(bar.tsEvent, tf) > cutoffTs) {
        problems.push(
          `extraTimeframe(${tf}) bar tsEvent=${bar.tsEvent} closes after cutoffTs=${cutoffTs}`,
        );
      }
    }
  }
  return problems;
}

export async function attachExtraTimeframeBars(options: {
  readonly dataFoundation: DataFoundationPort;
  readonly view: PointInTimeView;
  readonly extraTimeframes: readonly Timeframe[];
  readonly limitBars: number;
  readonly maxCloseTs?: number;
}): Promise<PointInTimeView> {
  const { dataFoundation, view, extraTimeframes, limitBars, maxCloseTs } = options;
  if (extraTimeframes.length === 0) {
    return view;
  }
  const extraTimeframeBars: Partial<Record<Timeframe, readonly BarRecord[]>> = {};
  for (const extraTf of extraTimeframes) {
    if (extraTf === view.timeframe) {
      continue;
    }
    const extraView = await dataFoundation.queryPit({
      instrumentId: view.instrument.instrumentId,
      timeframe: extraTf,
      cutoffTs: view.cutoffTs,
      ...(maxCloseTs !== undefined && maxCloseTs > 0 ? { maxEventTs: maxCloseTs - 1 } : {}),
      limitBars,
      includeDerivatives: false,
      includeLiquidations: false,
      includeOrderBookSummaries: false,
    });
    extraTimeframeBars[extraTf] = extraView.bars;
  }
  return {
    ...view,
    extraTimeframeBars,
  };
}

export function sampleCutoffTimestamps(
  availableCutoffs: readonly number[],
  sampleCount: number,
): number[] {
  const uniqueSorted = Array.from(new Set(availableCutoffs)).sort((a, b) => a - b);
  if (uniqueSorted.length <= sampleCount) {
    return uniqueSorted;
  }
  if (sampleCount <= 1) {
    return [uniqueSorted[Math.floor(uniqueSorted.length / 2)]!];
  }
  const sampled: number[] = [];
  for (let i = 0; i < sampleCount; i += 1) {
    const idx = Math.round((i * (uniqueSorted.length - 1)) / (sampleCount - 1));
    sampled.push(uniqueSorted[idx]!);
  }
  return Array.from(new Set(sampled));
}

export async function executeLookAheadAudit(options: {
  readonly dataFoundation: DataFoundationPort;
  readonly plugins: readonly SelectedAuditPlugin[];
  readonly request: LookAheadAuditRequest;
}): Promise<LookAheadAuditReport> {
  const { dataFoundation, plugins, request } = options;
  const warmupBars = request.warmupBars ?? DEFAULT_AUDIT_WARMUP_BARS;
  if (!Number.isInteger(warmupBars) || warmupBars < 1) {
    throw new RangeError(`warmupBars must be a positive integer, got: ${warmupBars}`);
  }

  const fullBaseView = await dataFoundation.queryPit({
    instrumentId: request.instrumentId,
    timeframe: request.timeframe,
    cutoffTs: Number.MAX_SAFE_INTEGER,
    limitBars: Math.max(warmupBars, 1_000_000),
    includeDerivatives: true,
    includeLiquidations: true,
    includeOrderBookSummaries: true,
  });
  const { extraTimeframes } = resolvePluginDataRequirements(plugins, request.timeframe);
  const fullView = await attachExtraTimeframeBars({
    dataFoundation,
    view: fullBaseView,
    extraTimeframes,
    limitBars: Math.max(warmupBars, 1_000_000),
  });

  let cutoffs: number[];
  if (request.cutoffTimestamps !== undefined) {
    if (request.cutoffTimestamps.length === 0) {
      throw new RangeError("cutoffTimestamps must not be empty when explicitly provided");
    }
    cutoffs = [...request.cutoffTimestamps];
  } else {
    const sampleCount = request.sampleCount ?? DEFAULT_SAMPLE_COUNT;
    if (!Number.isInteger(sampleCount) || sampleCount < 1) {
      throw new RangeError(`sampleCount must be a positive integer, got: ${sampleCount}`);
    }
    cutoffs = sampleCutoffTimestamps(
      fullView.bars.map((b) => b.tsAvailable),
      sampleCount,
    );
  }

  const mismatches: LookAheadMismatch[] = [];
  const checkedPlugins = plugins.map((p) => p.plugin.manifest.id);

  // First pass: capture canonical outputs at each cutoff BEFORE exposing plugins to full future view
  const baselineByCutoff = new Map<
    number,
    { readonly viewJson: string; readonly outputsByPlugin: ReadonlyMap<string, string> }
  >();

  for (const cutoffTs of cutoffs) {
    const baseView = await dataFoundation.queryPit({
      instrumentId: request.instrumentId,
      timeframe: request.timeframe,
      cutoffTs,
      limitBars: warmupBars,
      includeDerivatives: true,
      includeLiquidations: true,
      includeOrderBookSummaries: true,
    });
    const view = await attachExtraTimeframeBars({
      dataFoundation,
      view: baseView,
      extraTimeframes,
      limitBars: warmupBars,
    });

    const pitViolations = findPitViolations(view, cutoffTs);
    if (pitViolations.length > 0) {
      mismatches.push({
        cutoffTs,
        pluginId: "*",
        reason: "PIT_RECORD_LEAK",
        detail: pitViolations.slice(0, 5).join("; "),
      });
    }

    const outputs = new Map<string, string>();
    for (const { plugin, params } of plugins) {
      if (pitViolations.length === 0) {
        outputs.set(plugin.manifest.id, canonicalizePluginOutput(plugin, view, params));
      }
    }
    baselineByCutoff.set(cutoffTs, {
      viewJson: canonicalizePitView(view),
      outputsByPlugin: outputs,
    });
  }

  // Expose plugins to the full future dataset to detect hidden cross-call stateful leaks
  if (fullView.bars.length > 0) {
    const fullCtx = createPluginReadonlyContext(fullView);
    for (const { plugin, params } of plugins) {
      const res = plugin.compute(fullCtx, params);
      if (plugin.describeChartOverlays) {
        plugin.describeChartOverlays(res);
      }
    }
  }

  // Second pass: re-query each cutoff and compare byte-identical PIT views and plugin outputs
  for (const cutoffTs of cutoffs) {
    const baseline = baselineByCutoff.get(cutoffTs)!;
    const reQueriedBaseView = await dataFoundation.queryPit({
      instrumentId: request.instrumentId,
      timeframe: request.timeframe,
      cutoffTs,
      limitBars: warmupBars,
      includeDerivatives: true,
      includeLiquidations: true,
      includeOrderBookSummaries: true,
    });
    const reQueriedView = await attachExtraTimeframeBars({
      dataFoundation,
      view: reQueriedBaseView,
      extraTimeframes,
      limitBars: warmupBars,
    });
    const reQueriedJson = canonicalizePitView(reQueriedView);
    if (reQueriedJson !== baseline.viewJson) {
      mismatches.push({
        cutoffTs,
        pluginId: "*",
        reason: "PIT_VIEW_NON_DETERMINISTIC",
        expectedHash: sha256String(baseline.viewJson),
        actualHash: sha256String(reQueriedJson),
      });
      continue;
    }

    if (findPitViolations(reQueriedView, cutoffTs).length > 0) {
      continue;
    }

    for (const { plugin, params } of plugins) {
      const expected = baseline.outputsByPlugin.get(plugin.manifest.id);
      if (expected === undefined) {
        continue;
      }
      const actual = canonicalizePluginOutput(plugin, reQueriedView, params);
      if (actual !== expected) {
        mismatches.push({
          cutoffTs,
          pluginId: plugin.manifest.id,
          reason: "NON_DETERMINISTIC_OUTPUT",
          expectedHash: sha256String(expected),
          actualHash: sha256String(actual),
        });
      }
    }
  }

  return {
    instrumentId: request.instrumentId,
    timeframe: request.timeframe,
    passed: mismatches.length === 0,
    checkedCutoffs: cutoffs,
    checkedPlugins,
    mismatches,
  };
}

export async function executeFutureAppendInvariance(options: {
  readonly pastDataFoundation: DataFoundationPort;
  readonly extendedDataFoundation: DataFoundationPort;
  readonly plugins: readonly SelectedAuditPlugin[];
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly cutoffTimestamps: readonly number[];
  readonly warmupBars?: number;
}): Promise<LookAheadAuditReport> {
  const {
    pastDataFoundation,
    extendedDataFoundation,
    plugins,
    instrumentId,
    timeframe,
    cutoffTimestamps,
  } = options;
  const warmupBars = options.warmupBars ?? DEFAULT_AUDIT_WARMUP_BARS;
  if (!Number.isInteger(warmupBars) || warmupBars < 1) {
    throw new RangeError(`warmupBars must be a positive integer, got: ${warmupBars}`);
  }
  if (cutoffTimestamps.length === 0) {
    throw new RangeError("cutoffTimestamps must not be empty");
  }

  const { extraTimeframes } = resolvePluginDataRequirements(plugins, timeframe);
  const mismatches: LookAheadMismatch[] = [];
  const checkedPlugins = plugins.map((p) => p.plugin.manifest.id);

  for (const cutoffTs of cutoffTimestamps) {
    const pastBaseView = await pastDataFoundation.queryPit({
      instrumentId,
      timeframe,
      cutoffTs,
      limitBars: warmupBars,
      includeDerivatives: true,
      includeLiquidations: true,
      includeOrderBookSummaries: true,
    });
    const pastView = await attachExtraTimeframeBars({
      dataFoundation: pastDataFoundation,
      view: pastBaseView,
      extraTimeframes,
      limitBars: warmupBars,
    });
    const extBaseView = await extendedDataFoundation.queryPit({
      instrumentId,
      timeframe,
      cutoffTs,
      limitBars: warmupBars,
      includeDerivatives: true,
      includeLiquidations: true,
      includeOrderBookSummaries: true,
    });
    const extView = await attachExtraTimeframeBars({
      dataFoundation: extendedDataFoundation,
      view: extBaseView,
      extraTimeframes,
      limitBars: warmupBars,
    });

    const pastPitViolations = findPitViolations(pastView, cutoffTs);
    if (pastPitViolations.length > 0) {
      mismatches.push({
        cutoffTs,
        pluginId: "*",
        reason: "PIT_RECORD_LEAK",
        detail: `past view: ${pastPitViolations.slice(0, 3).join("; ")}`,
      });
    }
    const extPitViolations = findPitViolations(extView, cutoffTs);
    if (extPitViolations.length > 0) {
      mismatches.push({
        cutoffTs,
        pluginId: "*",
        reason: "PIT_RECORD_LEAK",
        detail: `extended view: ${extPitViolations.slice(0, 3).join("; ")}`,
      });
    }

    const pastViewJson = canonicalizePitView(pastView);
    const extViewJson = canonicalizePitView(extView);
    if (pastViewJson !== extViewJson) {
      mismatches.push({
        cutoffTs,
        pluginId: "*",
        reason: "FUTURE_APPEND_VIEW_MISMATCH",
        expectedHash: sha256String(pastViewJson),
        actualHash: sha256String(extViewJson),
      });
    }

    if (pastPitViolations.length > 0 || extPitViolations.length > 0) {
      continue;
    }

    for (const { plugin, params } of plugins) {
      const pastOutput = canonicalizePluginOutput(plugin, pastView, params);
      const extOutput = canonicalizePluginOutput(plugin, extView, params);
      if (pastOutput !== extOutput) {
        mismatches.push({
          cutoffTs,
          pluginId: plugin.manifest.id,
          reason: "FUTURE_APPEND_PLUGIN_MISMATCH",
          expectedHash: sha256String(pastOutput),
          actualHash: sha256String(extOutput),
        });
      }
    }
  }

  return {
    instrumentId,
    timeframe,
    passed: mismatches.length === 0,
    checkedCutoffs: [...cutoffTimestamps],
    checkedPlugins,
    mismatches,
  };
}

export async function auditFutureAppendInvariance(
  request: FutureAppendInvarianceRequest & {
    readonly registry?: PluginRegistry;
    readonly pluginsDir?: string;
  },
): Promise<LookAheadAuditReport> {
  const registry =
    request.registry ??
    new PluginRegistry({
      ...(request.pluginsDir ? { pluginsDir: request.pluginsDir } : {}),
      includeClassic: request.includeClassicIndicators !== false,
    });
  if (request.registry && request.includeClassicIndicators === true) {
    registry.registerClassicPlugins();
  }
  if (registry.getPluginsDir() && registry.list().length === 0) {
    await registry.reload();
  }

  const plugins = resolveSelectedPlugins(
    registry,
    request.pluginIds,
    request.pluginParams,
  );

  return executeFutureAppendInvariance({
    pastDataFoundation: request.pastDataFoundation,
    extendedDataFoundation: request.extendedDataFoundation,
    plugins,
    instrumentId: request.instrumentId,
    timeframe: request.timeframe,
    cutoffTimestamps: request.cutoffTimestamps,
    ...(request.warmupBars !== undefined ? { warmupBars: request.warmupBars } : {}),
  });
}
