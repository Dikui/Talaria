import type {
  AnalysisConclusion,
  DecisionGateRecord,
  DecisionGateStage,
  DecimalStr,
} from "@talaria/types";
import {
  DECISION_GATE_STAGES,
} from "@talaria/types";
import type {
  MarkGlyph,
  MarkGroup,
  PriceLine,
  SerializedDrawing,
  TimelineMark,
} from "@talaria/vela";
import { getWorkbenchMessages, type WorkbenchLocale } from "../renderer/lib/i18n.js";

export const AGENT_TRAJECTORY_PARENT_GROUP_ID = "agent_trajectory" as const;

export const AGENT_TRAJECTORY_CHILD_GROUPS = [
  "trade",
  "gate",
  "setup",
  "noise",
] as const;

export type AgentTrajectoryGroupId = (typeof AGENT_TRAJECTORY_CHILD_GROUPS)[number];

export const AGENT_TRAJECTORY_OVERLAY_NATIVE_TYPE =
  "talaria.core.agent-trajectory" as const;

export const AGENT_TRAJECTORY_GHOST_DRAWING_PREFIX = "ghost-setup:" as const;

export const AGENT_TRAJECTORY_PREFS_STORAGE_KEY =
  "talaria.aiTrajectory.prefs.v1" as const;

export const DEFAULT_TRAJECTORY_FOCUS_SPAN_MS = 24 * 3_600_000;

export interface AgentTrajectorySubLayers {
  readonly ghostSetup: boolean;
  readonly runAlerts: boolean;
  readonly floatingInspector: boolean;
  readonly modeBands: boolean;
}

export interface AgentTrajectoryPrefs {
  readonly masterVisible: boolean;
  readonly groups: Readonly<Record<AgentTrajectoryGroupId, boolean>>;
  readonly subLayers: AgentTrajectorySubLayers;
}

export const DEFAULT_AGENT_TRAJECTORY_PREFS: AgentTrajectoryPrefs = {
  masterVisible: true,
  groups: {
    trade: true,
    gate: true,
    setup: true,
    noise: false,
  },
  subLayers: {
    ghostSetup: true,
    runAlerts: true,
    floatingInspector: true,
    modeBands: true,
  },
};

export interface NormalizedDecisionGateItem {
  readonly stage: DecisionGateStage;
  readonly record: DecisionGateRecord | null;
}

export type FloatingInspectorDockSide = "left" | "right";

const TRADE_ACTION_TAGS = new Set([
  "ENTER_LONG",
  "ENTER_SHORT",
  "REDUCE",
  "TIGHTEN_STOP",
  "MOVE_TO_BREAKEVEN",
  "CLOSE_ALL",
]);

const SETUP_TIMEFRAMES = new Set(["4h", "6h", "8h", "12h", "1d", "3d", "1w", "1M"]);

const SETUP_VERDICTS = new Set(["bullish", "bearish", "action_proposed", "review"]);

const CHILD_GROUP_SET: ReadonlySet<string> = new Set(AGENT_TRAJECTORY_CHILD_GROUPS);

export function isGhostSetupDrawingId(id: string): boolean {
  return id.startsWith(AGENT_TRAJECTORY_GHOST_DRAWING_PREFIX);
}

export function isAgentTrajectoryGroupId(groupId?: string): boolean {
  if (!groupId) return false;
  return groupId === AGENT_TRAJECTORY_PARENT_GROUP_ID || CHILD_GROUP_SET.has(groupId);
}

export function loadAgentTrajectoryPrefs(
  storage?: Pick<Storage, "getItem"> | null,
): AgentTrajectoryPrefs {
  const target =
    storage !== undefined
      ? storage
      : typeof window !== "undefined"
        ? window.localStorage
        : null;
  if (!target) {
    return DEFAULT_AGENT_TRAJECTORY_PREFS;
  }
  try {
    const raw = target.getItem(AGENT_TRAJECTORY_PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_AGENT_TRAJECTORY_PREFS;
    const parsed = JSON.parse(raw) as Partial<{
      masterVisible: unknown;
      groups: Record<string, unknown>;
      subLayers: Record<string, unknown>;
    }>;
    const groupsObj =
      parsed.groups && typeof parsed.groups === "object" ? parsed.groups : {};
    const subObj =
      parsed.subLayers && typeof parsed.subLayers === "object" ? parsed.subLayers : {};

    return {
      masterVisible:
        typeof parsed.masterVisible === "boolean"
          ? parsed.masterVisible
          : DEFAULT_AGENT_TRAJECTORY_PREFS.masterVisible,
      groups: {
        trade:
          typeof groupsObj.trade === "boolean"
            ? groupsObj.trade
            : DEFAULT_AGENT_TRAJECTORY_PREFS.groups.trade,
        gate:
          typeof groupsObj.gate === "boolean"
            ? groupsObj.gate
            : DEFAULT_AGENT_TRAJECTORY_PREFS.groups.gate,
        setup:
          typeof groupsObj.setup === "boolean"
            ? groupsObj.setup
            : DEFAULT_AGENT_TRAJECTORY_PREFS.groups.setup,
        noise:
          typeof groupsObj.noise === "boolean"
            ? groupsObj.noise
            : DEFAULT_AGENT_TRAJECTORY_PREFS.groups.noise,
      },
      subLayers: {
        ghostSetup:
          typeof subObj.ghostSetup === "boolean"
            ? subObj.ghostSetup
            : DEFAULT_AGENT_TRAJECTORY_PREFS.subLayers.ghostSetup,
        runAlerts:
          typeof subObj.runAlerts === "boolean"
            ? subObj.runAlerts
            : DEFAULT_AGENT_TRAJECTORY_PREFS.subLayers.runAlerts,
        floatingInspector:
          typeof subObj.floatingInspector === "boolean"
            ? subObj.floatingInspector
            : DEFAULT_AGENT_TRAJECTORY_PREFS.subLayers.floatingInspector,
        modeBands:
          typeof subObj.modeBands === "boolean"
            ? subObj.modeBands
            : DEFAULT_AGENT_TRAJECTORY_PREFS.subLayers.modeBands,
      },
    };
  } catch {
    return DEFAULT_AGENT_TRAJECTORY_PREFS;
  }
}

export function saveAgentTrajectoryPrefs(
  prefs: AgentTrajectoryPrefs,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  const target =
    storage !== undefined
      ? storage
      : typeof window !== "undefined"
        ? window.localStorage
        : null;
  if (!target) return;
  try {
    target.setItem(AGENT_TRAJECTORY_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota/security errors
  }
}

export function resolveConclusionTimestamp(conclusion: AnalysisConclusion): number {
  const ts = conclusion.cutoffTs ?? conclusion.createdTs;
  return Number.isFinite(ts) ? ts : 0;
}

/**
 * Checks whether a conclusion is causally visible at `cutoffTs`.
 * Requires BOTH formation time (`createdTs`) and referenced anchor (`cutoffTs ?? createdTs`)
 * to be finite and `<= cutoffTs`, preventing a conclusion recorded at T3 referencing T1 from
 * leaking into a replay at T2.
 */
export function isConclusionVisibleAtCutoff(
  conclusion: AnalysisConclusion,
  cutoffTs: number,
): boolean {
  if (!Number.isFinite(conclusion.createdTs) || conclusion.createdTs > cutoffTs) {
    return false;
  }
  const anchorTs = conclusion.cutoffTs ?? conclusion.createdTs;
  if (!Number.isFinite(anchorTs) || anchorTs > cutoffTs) {
    return false;
  }
  return true;
}

/**
 * Classifies an `AnalysisConclusion` into one of the 4 priority-ordered
 * `agent_trajectory` mark groups: `trade` > `gate` > `setup` > `noise`.
 */
export function classifyConclusionMarkGroup(
  conclusion: AnalysisConclusion,
): AgentTrajectoryGroupId {
  const trace = conclusion.decisionTrace;
  if (trace) {
    if (TRADE_ACTION_TAGS.has(trace.actionTag)) {
      return "trade";
    }
    if (
      trace.actionTag === "ERROR" ||
      trace.gates.some((g) => g.status === "BLOCK") ||
      conclusion.verdict === "risk_alert"
    ) {
      return "gate";
    }
    if (
      trace.consideredSetup !== undefined ||
      trace.actionTag === "ONBOARDED" ||
      conclusion.timeframes.some((tf) => SETUP_TIMEFRAMES.has(tf)) ||
      SETUP_VERDICTS.has(conclusion.verdict)
    ) {
      return "setup";
    }
    return "noise";
  }

  if (conclusion.verdict === "action_executed") {
    return "trade";
  }
  if (conclusion.verdict === "risk_alert") {
    return "gate";
  }
  if (
    conclusion.timeframes.some((tf) => SETUP_TIMEFRAMES.has(tf)) ||
    SETUP_VERDICTS.has(conclusion.verdict)
  ) {
    return "setup";
  }
  return "noise";
}

function buildConclusionMarkGlyph(
  conclusion: AnalysisConclusion,
  group: AgentTrajectoryGroupId,
): MarkGlyph {
  const trace = conclusion.decisionTrace;
  if (group === "trade") {
    let letter = "T";
    switch (trace?.actionTag) {
      case "ENTER_LONG":
        letter = "L";
        break;
      case "ENTER_SHORT":
        letter = "S";
        break;
      case "REDUCE":
        letter = "R";
        break;
      case "TIGHTEN_STOP":
      case "MOVE_TO_BREAKEVEN":
        letter = "B";
        break;
      case "CLOSE_ALL":
        letter = "X";
        break;
      default:
        letter = "T";
        break;
    }
    return { shape: "diamond", color: "#10b981", letter };
  }
  if (group === "gate") {
    const isCritical =
      trace?.actionTag === "ERROR" ||
      trace?.gates.some((g) => g.stage === "SYSTEM_HEALTH" && g.status === "BLOCK");
    return {
      shape: "square",
      color: isCritical ? "#ef4444" : "#f59e0b",
      letter: "!",
    };
  }
  if (group === "setup") {
    return { shape: "circle", color: "#a855f7", letter: "P" };
  }
  return { shape: "circle", color: "#64748b", letter: "·" };
}

/**
 * Defines the parent `agent_trajectory` mark group and its 4 priority-ordered
 * children (`trade` P1 ON, `gate` P2 ON, `setup` P3 ON, `noise` P4 default OFF).
 */
export function buildAgentTrajectoryMarkGroups(
  locale: WorkbenchLocale = "zh-CN",
): MarkGroup[] {
  const labels = getWorkbenchMessages(locale).decisionTrace.markGroups;
  return [
    {
      id: AGENT_TRAJECTORY_PARENT_GROUP_ID,
      label: labels.agent_trajectory,
      visible: true,
    },
    {
      id: "trade",
      parent: AGENT_TRAJECTORY_PARENT_GROUP_ID,
      label: labels.trade,
      visible: true,
    },
    {
      id: "gate",
      parent: AGENT_TRAJECTORY_PARENT_GROUP_ID,
      label: labels.gate,
      visible: true,
    },
    {
      id: "setup",
      parent: AGENT_TRAJECTORY_PARENT_GROUP_ID,
      label: labels.setup,
      visible: true,
    },
    {
      id: "noise",
      parent: AGENT_TRAJECTORY_PARENT_GROUP_ID,
      label: labels.noise,
      visible: false,
    },
  ];
}

export function filterTrajectoryConclusionsForInstrument(
  conclusions: readonly AnalysisConclusion[],
  instrumentId?: string,
  cutoffTs?: number | null,
): AnalysisConclusion[] {
  const effectiveCutoff =
    typeof cutoffTs === "number" && Number.isFinite(cutoffTs) ? cutoffTs : null;
  return conclusions.filter((c) => {
    if (instrumentId && !c.instrumentIds.includes(instrumentId)) {
      return false;
    }
    if (effectiveCutoff !== null && !isConclusionVisibleAtCutoff(c, effectiveCutoff)) {
      return false;
    }
    return true;
  });
}

export function countConclusionsByTrajectoryGroup(
  conclusions: readonly AnalysisConclusion[],
  instrumentId?: string,
  cutoffTs?: number | null,
): Record<AgentTrajectoryGroupId, number> {
  const counts: Record<AgentTrajectoryGroupId, number> = {
    trade: 0,
    gate: 0,
    setup: 0,
    noise: 0,
  };
  for (const c of filterTrajectoryConclusionsForInstrument(conclusions, instrumentId, cutoffTs)) {
    counts[classifyConclusionMarkGroup(c)] += 1;
  }
  return counts;
}

export interface MapConclusionsToTimelineMarksOptions {
  readonly instrumentId?: string;
  readonly locale?: WorkbenchLocale;
  readonly visible?: boolean;
  readonly cutoffTs?: number | null;
}

/**
 * Maps `AnalysisConclusion` records for the active instrument into Vela
 * `TimelineMark`s with distinct shape/color per trajectory group and no popup
 * `content` (so clicking always emits `mark:click` to our React inspector/picker).
 */
export function mapConclusionsToTimelineMarks(
  conclusions: readonly AnalysisConclusion[],
  options: MapConclusionsToTimelineMarksOptions = {},
): TimelineMark[] {
  if (options.visible === false) {
    return [];
  }
  const locale: WorkbenchLocale = options.locale ?? "zh-CN";
  const dtLabels = getWorkbenchMessages(locale).decisionTrace;
  const scoped = filterTrajectoryConclusionsForInstrument(
    conclusions,
    options.instrumentId,
    options.cutoffTs,
  );

  const marks: TimelineMark[] = [];
  for (const c of scoped) {
    const time = resolveConclusionTimestamp(c);
    if (!Number.isFinite(time) || time <= 0) continue;
    const group = classifyConclusionMarkGroup(c);
    const groupLabel = dtLabels.markGroups[group];
    const actionLabel = c.decisionTrace
      ? dtLabels.actionTags[c.decisionTrace.actionTag]
      : null;
    const prefix = actionLabel ? `${groupLabel} · ${actionLabel}` : groupLabel;
    marks.push({
      id: c.conclusionId,
      time,
      group,
      title: c.title,
      tooltip: `[${prefix}] ${c.title}`,
      glyph: buildConclusionMarkGlyph(c, group),
    });
  }
  marks.sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
  return marks;
}

export function getVisibleOrderedTrajectoryConclusions(
  conclusions: readonly AnalysisConclusion[],
  options: {
    readonly instrumentId?: string;
    readonly groups: Readonly<Record<AgentTrajectoryGroupId, boolean>>;
    readonly cutoffTs?: number | null;
  },
): AnalysisConclusion[] {
  const scoped = filterTrajectoryConclusionsForInstrument(
    conclusions,
    options.instrumentId,
    options.cutoffTs,
  );
  return scoped
    .filter((c) => options.groups[classifyConclusionMarkGroup(c)])
    .sort((a, b) => {
      const diff = resolveConclusionTimestamp(a) - resolveConclusionTimestamp(b);
      if (diff !== 0) return diff;
      if (a.createdTs !== b.createdTs) return a.createdTs - b.createdTs;
      return a.conclusionId.localeCompare(b.conclusionId);
    });
}

export function stepTrajectoryConclusion(
  ordered: readonly AnalysisConclusion[],
  currentId: string | null,
  delta: -1 | 1,
): AnalysisConclusion | null {
  if (ordered.length === 0) return null;
  if (!currentId) {
    return delta < 0 ? ordered[ordered.length - 1]! : ordered[0]!;
  }
  const idx = ordered.findIndex((c) => c.conclusionId === currentId);
  if (idx < 0) {
    return delta < 0 ? ordered[ordered.length - 1]! : ordered[0]!;
  }
  const nextIdx = Math.max(0, Math.min(ordered.length - 1, idx + delta));
  return ordered[nextIdx] ?? null;
}

export function normalizeSixGates(
  conclusion: AnalysisConclusion,
): readonly NormalizedDecisionGateItem[] {
  const byStage = new Map<DecisionGateStage, DecisionGateRecord>();
  for (const gate of conclusion.decisionTrace?.gates ?? []) {
    byStage.set(gate.stage, gate);
  }
  return DECISION_GATE_STAGES.map((stage) => ({
    stage,
    record: byStage.get(stage) ?? null,
  }));
}

/**
 * Returns true when a conclusion represents a hard gate block without a
 * `consideredSetup` risk-reward plan, indicating a compact shield badge should
 * be displayed instead of a ghost `PositionTool` box.
 */
export function isHardGateBlockedConclusion(conclusion: AnalysisConclusion): boolean {
  if (conclusion.decisionTrace?.consideredSetup) {
    return false;
  }
  const trace = conclusion.decisionTrace;
  if (
    trace?.gates.some(
      (g) => (g.stage === "SYSTEM_HEALTH" || g.stage === "TRIGGER") && g.status === "BLOCK",
    )
  ) {
    return true;
  }
  return classifyConclusionMarkGroup(conclusion) === "gate";
}

export function resolveHardGateBlockReason(conclusion: AnalysisConclusion): string | null {
  const trace = conclusion.decisionTrace;
  if (!trace) {
    return conclusion.verdict === "risk_alert" ? conclusion.summary : null;
  }
  const priorityBlock =
    trace.gates.find((g) => g.stage === "SYSTEM_HEALTH" && g.status === "BLOCK") ??
    trace.gates.find((g) => g.stage === "TRIGGER" && g.status === "BLOCK") ??
    trace.gates.find((g) => g.status === "BLOCK");
  return priorityBlock?.summary ?? (trace.actionTag === "ERROR" ? conclusion.summary : null);
}

function parseFinitePositivePrice(raw: DecimalStr | undefined): number | null {
  if (!raw) return null;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? num : null;
}

/**
 * Builds a temporary, locked, dashed Vela `PositionTool` drawing for a
 * conclusion's `consideredSetup`. Text rendering on the canvas tool itself is
 * disabled (`showText: false`) so localized semi-opaque surface-backed label
 * pills remain readable over candles.
 */
export function buildGhostSetupDrawing(
  conclusion: AnalysisConclusion,
  options: {
    readonly barDurationMs?: number;
    readonly paneId?: string;
    readonly cutoffTs?: number | null;
  } = {},
): SerializedDrawing | null {
  const setup = conclusion.decisionTrace?.consideredSetup;
  if (!setup) return null;

  const entry = parseFinitePositivePrice(setup.entryPrice);
  const stop = parseFinitePositivePrice(setup.stopLossPrice);
  const target = parseFinitePositivePrice(setup.targetPrice);
  if (entry === null || stop === null || target === null) return null;

  const startTs = resolveConclusionTimestamp(conclusion);
  if (!Number.isFinite(startTs) || startTs <= 0) return null;
  if (
    typeof options.cutoffTs === "number" &&
    Number.isFinite(options.cutoffTs) &&
    !isConclusionVisibleAtCutoff(conclusion, options.cutoffTs)
  ) {
    return null;
  }
  const spanMs = Math.max(options.barDurationMs ?? 3_600_000, 60_000) * 12;
  const endTs =
    typeof options.cutoffTs === "number" && Number.isFinite(options.cutoffTs)
      ? Math.min(startTs + spanMs, options.cutoffTs)
      : startTs + spanMs;

  return {
    id: `${AGENT_TRAJECTORY_GHOST_DRAWING_PREFIX}${conclusion.conclusionId}`,
    type: "position",
    paneId: options.paneId ?? "price",
    visible: true,
    zIndex: 10,
    createdAt: startTs,
    locked: true,
    anchors: [
      { time: startTs, price: entry },
      { time: endTs, price: stop },
      { time: endTs, price: target },
    ],
    style: {
      lineColor: setup.direction === "long" ? "#10b981" : "#ef4444",
      lineWidth: 1.5,
      lineStyle: "dashed",
      fillOpacity: 0.14,
    },
    props: {
      showText: false,
      showHeader: false,
      showLossSize: false,
      showTargetLabel: false,
      showStopLabel: false,
      showPrices: false,
      profitColor: "rgba(16, 185, 129, 0.22)",
      lossColor: "rgba(239, 68, 68, 0.22)",
    },
  };
}

/**
 * Projects a selected conclusion's `consideredSetup` levels as dashed read-only
 * Vela `PriceLine` alert/reference lines when `runAlerts` is enabled.
 */
export function buildGhostSetupPriceLines(
  conclusion: AnalysisConclusion | null,
  locale: WorkbenchLocale = "zh-CN",
  options: {
    readonly visible?: boolean;
    readonly paneId?: string;
    readonly cutoffTs?: number | null;
  } = {},
): PriceLine[] {
  if (options.visible === false || !conclusion?.decisionTrace?.consideredSetup) {
    return [];
  }
  const startTs = resolveConclusionTimestamp(conclusion);
  if (
    typeof options.cutoffTs === "number" &&
    Number.isFinite(options.cutoffTs) &&
    !isConclusionVisibleAtCutoff(conclusion, options.cutoffTs)
  ) {
    return [];
  }
  const setup = conclusion.decisionTrace.consideredSetup;
  const paneId = options.paneId ?? "price";
  const isZh = locale === "zh-CN";
  const lines: PriceLine[] = [];

  const entry = parseFinitePositivePrice(setup.entryPrice);
  const stop = parseFinitePositivePrice(setup.stopLossPrice);
  const target = parseFinitePositivePrice(setup.targetPrice);

  if (entry !== null) {
    lines.push({
      id: `traj-line:${conclusion.conclusionId}:entry`,
      paneId,
      price: entry,
      color: "#a855f7",
      lineStyle: "dashed",
      width: 1,
      title: isZh ? "候选入场" : "Plan Entry",
      includeInAutoscale: false,
    });
  }
  if (stop !== null) {
    lines.push({
      id: `traj-line:${conclusion.conclusionId}:stop`,
      paneId,
      price: stop,
      color: "#ef4444",
      lineStyle: "dotted",
      width: 1,
      title: isZh ? "候选止损" : "Plan Stop",
      includeInAutoscale: false,
    });
  }
  if (target !== null) {
    lines.push({
      id: `traj-line:${conclusion.conclusionId}:target`,
      paneId,
      price: target,
      color: "#10b981",
      lineStyle: "dotted",
      width: 1,
      title: isZh ? "候选止盈" : "Plan Target",
      includeInAutoscale: false,
    });
  }
  return lines;
}

/**
 * Docks the on-chart floating inspector opposite the selected conclusion's X
 * position inside the visible chart viewport.
 */
export function resolveFloatingInspectorDockSide(params: {
  readonly conclusionTs: number;
  readonly visibleRange: { readonly from: number; readonly to: number } | null;
  readonly fallbackRatio?: number;
}): FloatingInspectorDockSide {
  const { conclusionTs, visibleRange, fallbackRatio = 0.5 } = params;
  let ratio = fallbackRatio;
  if (
    visibleRange &&
    Number.isFinite(visibleRange.from) &&
    Number.isFinite(visibleRange.to) &&
    visibleRange.to > visibleRange.from &&
    Number.isFinite(conclusionTs)
  ) {
    ratio = (conclusionTs - visibleRange.from) / (visibleRange.to - visibleRange.from);
  }
  return ratio >= 0.5 ? "left" : "right";
}

export function computeCenteredWindowRange(
  centerTs: number,
  spanMs: number = DEFAULT_TRAJECTORY_FOCUS_SPAN_MS,
): { readonly from: number; readonly to: number } {
  const half = Math.max(Math.floor(spanMs / 2), 60_000);
  return {
    from: Math.max(0, Math.round(centerTs - half)),
    to: Math.round(centerTs + half),
  };
}
