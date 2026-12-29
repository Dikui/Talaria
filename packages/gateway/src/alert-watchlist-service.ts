import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  AlertConditionSchema,
  AlertRuleSchema,
  AlertRuleStatusSchema,
  DEFAULT_WATCHLIST_ALERT_BATCH_WINDOW_MS,
  DEFAULT_WATCHLIST_ALERT_COOLDOWN_MS,
  DEFAULT_WATCHLIST_ALERT_MAX_TRIGGERS_PER_WINDOW,
  DEFAULT_WATCHLIST_ALERT_RATE_LIMIT_WINDOW_MS,
  ObservationWatchlistSchema,
  OutputSourceSchema,
  TimeframeSchema,
  WatchlistAlertConditionSchema,
  WatchlistAlertRuleSchema,
  WatchlistAlertTargetSchema,
  assertDecimalStr,
  cmpDec,
  resolveAlertSource,
  resolveAlertStatus,
  resolveWatchlistAlertSource,
  resolveWatchlistAlertStatus,
  type AlertCondition,
  type AlertRule,
  type AlertRuleStatus,
  type DataFoundationPort,
  type GatewayAction,
  type Instrument,
  type ObservationWatchlist,
  type OutputSource,
  type Timeframe,
  type WatchlistAlertBatchEvent,
  type WatchlistAlertCondition,
  type WatchlistAlertRule,
  type WatchlistAlertTarget,
} from "@talaria/types";
import {
  AlertRuleDeactivatedError,
  AlertRuleNotFoundError,
  CrossSourceMutationError,
  WatchlistAlertRuleDeactivatedError,
  WatchlistAlertRuleNotFoundError,
  WatchlistNotFoundError,
  resolveVerifiedInstrumentsFromVenues,
  type AlertRuleListFilter,
  type DeterministicCore,
  type WatchlistAlertRuleListFilter,
  type WatchlistListFilter,
} from "@talaria/core";
import type { GatewayCallerContext } from "./permission-gateway.js";

export interface UpsertAlertRuleInput {
  readonly alertId?: string;
  readonly instrumentId: string;
  readonly timeframe: Timeframe;
  readonly name: string;
  readonly condition: AlertCondition;
  readonly source?: OutputSource;
  readonly status?: AlertRuleStatus;
  readonly enabled?: boolean;
  readonly cooldownMs?: number;
  readonly triggerOnce?: boolean;
  readonly snapshotId?: string;
  readonly actorId?: string;
  readonly traceRef?: string;
  readonly createdTs?: number;
  readonly updatedTs?: number;
}

export interface PatchAlertRuleInput {
  readonly name?: string;
  readonly timeframe?: Timeframe;
  readonly condition?: AlertCondition;
  readonly cooldownMs?: number;
  readonly triggerOnce?: boolean;
  readonly status?: "active" | "paused";
  readonly source?: OutputSource;
  readonly snapshotId?: string;
  readonly traceRef?: string;
}

export interface UpsertWatchlistInput {
  readonly watchlistId?: string;
  readonly name: string;
  readonly source?: OutputSource;
  readonly instrumentIds: readonly string[];
  readonly description?: string;
  readonly snapshotId?: string;
}

export interface PatchWatchlistInput {
  readonly name?: string;
  readonly description?: string;
  readonly instrumentIds?: readonly string[];
  readonly addInstrumentIds?: readonly string[];
  readonly removeInstrumentIds?: readonly string[];
  readonly snapshotId?: string;
  readonly source?: OutputSource;
}

export interface UpsertWatchlistAlertRuleInput {
  readonly watchlistAlertId?: string;
  readonly name: string;
  readonly target: WatchlistAlertTarget;
  readonly timeframe: Timeframe;
  readonly condition: WatchlistAlertCondition;
  readonly source?: OutputSource;
  readonly status?: AlertRuleStatus;
  readonly enabled?: boolean;
  readonly perInstrumentCooldownMs?: number;
  readonly batchWindowMs?: number;
  readonly rateLimitWindowMs?: number;
  readonly maxTriggersPerWindow?: number;
  readonly snapshotId?: string;
  readonly actorId?: string;
  readonly traceRef?: string;
  readonly createdTs?: number;
  readonly updatedTs?: number;
}

export interface PatchWatchlistAlertRuleInput {
  readonly name?: string;
  readonly target?: WatchlistAlertTarget;
  readonly timeframe?: Timeframe;
  readonly condition?: WatchlistAlertCondition;
  readonly perInstrumentCooldownMs?: number;
  readonly batchWindowMs?: number;
  readonly rateLimitWindowMs?: number;
  readonly maxTriggersPerWindow?: number;
  readonly status?: "active" | "paused";
  readonly source?: OutputSource;
  readonly snapshotId?: string;
  readonly traceRef?: string;
}

export interface AlertWatchlistHost {
  readonly dataFoundation: DataFoundationPort;
  readonly core: DeterministicCore;
  readonly now: () => number;
  authorizeOrThrow(
    ctx: GatewayCallerContext,
    action: GatewayAction,
    resource: string,
    snapshotId?: string | null,
    skipAuditOnAllow?: boolean,
  ): void;
  denyGate(
    ctx: GatewayCallerContext,
    action: GatewayAction,
    resource: string,
    code: string,
    statusCode: number,
    message: string,
    snapshotId?: string | null,
  ): never;
  recordAudit(
    ctx: GatewayCallerContext,
    action: GatewayAction | string,
    resource: string,
    decision: "ALLOW" | "DENY",
    reason: string,
    snapshotId?: string | null,
  ): void;
}

const UpsertAlertInputSchema = z.object({
  alertId: z.string().min(1).optional(),
  instrumentId: z.string().min(1),
  timeframe: TimeframeSchema,
  name: z.string().trim().min(1),
  condition: AlertConditionSchema,
  source: OutputSourceSchema.optional(),
  status: AlertRuleStatusSchema.optional(),
  enabled: z.boolean().optional(),
  cooldownMs: z.number().int().nonnegative().optional(),
  triggerOnce: z.boolean().optional(),
  snapshotId: z.string().min(1).optional(),
  actorId: z.string().min(1).optional(),
  traceRef: z.string().min(1).optional(),
  createdTs: z.number().int().nonnegative().optional(),
  updatedTs: z.number().int().nonnegative().optional(),
});

const PatchAlertInputSchema = z.object({
  name: z.string().trim().min(1).optional(),
  timeframe: TimeframeSchema.optional(),
  condition: AlertConditionSchema.optional(),
  cooldownMs: z.number().int().nonnegative().optional(),
  triggerOnce: z.boolean().optional(),
  status: z.enum(["active", "paused"]).optional(),
  source: OutputSourceSchema.optional(),
  snapshotId: z.string().min(1).optional(),
  traceRef: z.string().min(1).optional(),
});

const UpsertWatchlistInputSchema = z.object({
  watchlistId: z.string().min(1).optional(),
  name: z.string().trim().min(1).max(120),
  source: OutputSourceSchema.optional(),
  instrumentIds: z.array(z.string().min(1)),
  description: z.string().trim().max(500).optional(),
  snapshotId: z.string().min(1).optional(),
});

const PatchWatchlistInputSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).optional(),
  instrumentIds: z.array(z.string().min(1)).optional(),
  addInstrumentIds: z.array(z.string().min(1)).optional(),
  removeInstrumentIds: z.array(z.string().min(1)).optional(),
  snapshotId: z.string().min(1).optional(),
  source: OutputSourceSchema.optional(),
});

const PinnedIdsInputSchema = z.object({
  instrumentIds: z.array(z.string().min(1)).min(1),
});

const UpsertWatchlistAlertInputSchema = z.object({
  watchlistAlertId: z.string().min(1).optional(),
  name: z.string().trim().min(1).max(120),
  target: WatchlistAlertTargetSchema,
  timeframe: TimeframeSchema,
  condition: WatchlistAlertConditionSchema,
  source: OutputSourceSchema.optional(),
  status: AlertRuleStatusSchema.optional(),
  enabled: z.boolean().optional(),
  perInstrumentCooldownMs: z.number().int().nonnegative().optional(),
  batchWindowMs: z.number().int().nonnegative().optional(),
  rateLimitWindowMs: z.number().int().positive().optional(),
  maxTriggersPerWindow: z.number().int().positive().optional(),
  snapshotId: z.string().min(1).optional(),
  actorId: z.string().min(1).optional(),
  traceRef: z.string().min(1).optional(),
  createdTs: z.number().int().nonnegative().optional(),
  updatedTs: z.number().int().nonnegative().optional(),
});

const PatchWatchlistAlertInputSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  target: WatchlistAlertTargetSchema.optional(),
  timeframe: TimeframeSchema.optional(),
  condition: WatchlistAlertConditionSchema.optional(),
  perInstrumentCooldownMs: z.number().int().nonnegative().optional(),
  batchWindowMs: z.number().int().nonnegative().optional(),
  rateLimitWindowMs: z.number().int().positive().optional(),
  maxTriggersPerWindow: z.number().int().positive().optional(),
  status: z.enum(["active", "paused"]).optional(),
  source: OutputSourceSchema.optional(),
  snapshotId: z.string().min(1).optional(),
  traceRef: z.string().min(1).optional(),
});

function expectedSourceForPrincipal(ctx: GatewayCallerContext): OutputSource {
  return ctx.principal === "EXTERNAL_AGENT" ? "AI" : "HUMAN";
}

function dedupeIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function validateAlertConditionOrDeny(
  host: AlertWatchlistHost,
  ctx: GatewayCallerContext,
  resource: string,
  instrumentId: string,
  condition: AlertCondition,
  snapshotId: string | null,
): void {
  if (!host.dataFoundation.instruments.get(instrumentId)) {
    host.denyGate(
      ctx,
      "overlay.write",
      resource,
      "UNKNOWN_INSTRUMENT",
      404,
      `Unknown instrumentId: ${instrumentId}`,
      snapshotId,
    );
  }

  if (condition.kind === "price_cross_above" || condition.kind === "price_cross_below") {
    if (cmpDec(condition.threshold, assertDecimalStr("0")) <= 0) {
      host.denyGate(
        ctx,
        "overlay.write",
        resource,
        "BAD_REQUEST",
        400,
        `Alert threshold must be positive, got: ${condition.threshold}`,
        snapshotId,
      );
    }
    return;
  }

  if (condition.kind === "overlay_touch") {
    const overlay = host.core.getOverlay(condition.overlayId);
    if (!overlay || !overlay.active) {
      host.denyGate(
        ctx,
        "overlay.write",
        resource,
        "BAD_REQUEST",
        400,
        `Referenced overlay not found or inactive: ${condition.overlayId}`,
        snapshotId,
      );
    }
    if (overlay.instrumentId !== instrumentId) {
      host.denyGate(
        ctx,
        "overlay.write",
        resource,
        "BAD_REQUEST",
        400,
        `Overlay ${condition.overlayId} belongs to ${overlay.instrumentId}, not ${instrumentId}`,
        snapshotId,
      );
    }
    return;
  }

  if (condition.kind === "plugin_signal") {
    const plugin = host.core.registry.get(condition.pluginId);
    if (!plugin) {
      host.denyGate(
        ctx,
        "overlay.write",
        resource,
        "BAD_REQUEST",
        400,
        `Unknown pluginId for plugin_signal alert: ${condition.pluginId}`,
        snapshotId,
      );
    }
    if (
      condition.signalName !== "*" &&
      !plugin.manifest.signalsSchema?.[condition.signalName]
    ) {
      host.denyGate(
        ctx,
        "overlay.write",
        resource,
        "BAD_REQUEST",
        400,
        `Unknown signalName '${condition.signalName}' for plugin ${condition.pluginId}`,
        snapshotId,
      );
    }
    return;
  }

  if (condition.kind === "indicator_condition") {
    const operands = [condition.lhs, condition.rhs] as const;
    for (const operand of operands) {
      if (operand.kind === "series") {
        const plugin = host.core.registry.get(operand.pluginId);
        if (!plugin) {
          host.denyGate(
            ctx,
            "overlay.write",
            resource,
            "BAD_REQUEST",
            400,
            `Unknown pluginId for indicator_condition alert: ${operand.pluginId}`,
            snapshotId,
          );
        }
        let validatedParams: Record<string, unknown>;
        try {
          validatedParams = host.core.registry.validateParams(operand.pluginId, operand.params);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          host.denyGate(
            ctx,
            "overlay.write",
            resource,
            "BAD_REQUEST",
            400,
            `Invalid params for ${operand.pluginId} in indicator_condition: ${msg}`,
            snapshotId,
          );
        }
        const dynamicResolver = plugin as {
          resolveSeriesSchema?: (
            params: Readonly<Record<string, unknown>>,
          ) => Readonly<Record<string, unknown>>;
        };
        const seriesSchema =
          typeof dynamicResolver.resolveSeriesSchema === "function"
            ? dynamicResolver.resolveSeriesSchema(validatedParams)
            : plugin.manifest.seriesSchema;
        if (
          seriesSchema &&
          Object.keys(seriesSchema).length > 0 &&
          !(operand.seriesKey in seriesSchema)
        ) {
          host.denyGate(
            ctx,
            "overlay.write",
            resource,
            "BAD_REQUEST",
            400,
            `Unknown seriesKey '${operand.seriesKey}' for plugin ${operand.pluginId}`,
            snapshotId,
          );
        }
      }
    }
  }
}

export async function listAlertRulesForGateway(
  host: AlertWatchlistHost,
  ctx: GatewayCallerContext,
  instrumentId?: string,
  filter?: AlertRuleListFilter,
): Promise<readonly AlertRule[]> {
  host.authorizeOrThrow(ctx, "core.read", `alerts:${instrumentId ?? "*"}`);
  return host.core.listAlertRules(instrumentId, filter);
}

export async function upsertAlertRuleForGateway(
  host: AlertWatchlistHost,
  ctx: GatewayCallerContext,
  input: AlertRule | UpsertAlertRuleInput,
): Promise<AlertRule> {
  const raw = (input && typeof input === "object" && !Array.isArray(input)
    ? input
    : {}) as Partial<UpsertAlertRuleInput>;
  const rawId =
    typeof raw.alertId === "string" && raw.alertId.trim().length > 0
      ? raw.alertId.trim()
      : undefined;
  const snapRef =
    typeof raw.snapshotId === "string" && raw.snapshotId.trim().length > 0
      ? raw.snapshotId.trim()
      : null;
  const resource = `alert:${rawId ?? "new"}`;
  host.authorizeOrThrow(ctx, "overlay.write", resource, snapRef, true);

  if (ctx.principal !== "HUMAN" && ctx.principal !== "EXTERNAL_AGENT") {
    host.denyGate(
      ctx,
      "overlay.write",
      resource,
      "FORBIDDEN",
      403,
      `Principal ${ctx.principal} is not permitted to mutate alert rules`,
      snapRef,
    );
  }

  const parsed = UpsertAlertInputSchema.safeParse(input);
  if (!parsed.success) {
    host.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, parsed.error.message, snapRef);
  }

  const expectedSource = expectedSourceForPrincipal(ctx);
  if (parsed.data.source !== undefined && parsed.data.source !== expectedSource) {
    host.denyGate(
      ctx,
      "overlay.write",
      resource,
      "FORBIDDEN",
      403,
      `Cross-source alert mutation forbidden: ${ctx.principal} cannot write source '${parsed.data.source}' (must be ${expectedSource})`,
      snapRef,
    );
  }

  if (
    parsed.data.status !== undefined &&
    parsed.data.enabled !== undefined &&
    (parsed.data.status === "active") !== parsed.data.enabled
  ) {
    host.denyGate(
      ctx,
      "overlay.write",
      resource,
      "BAD_REQUEST",
      400,
      `Conflicting AlertRule status '${parsed.data.status}' and enabled=${String(parsed.data.enabled)}`,
      snapRef,
    );
  }

  const alertId =
    rawId ?? (expectedSource === "AI" ? `alert-ai-${randomUUID()}` : `alert-human-${randomUUID()}`);
  const targetResource = `alert:${alertId}`;
  const existing = host.core.getAlertRule(alertId);

  if (existing) {
    const existingSource = resolveAlertSource(existing);
    if (existingSource !== expectedSource) {
      host.denyGate(
        ctx,
        "overlay.write",
        targetResource,
        "FORBIDDEN",
        403,
        `Cross-source mutation forbidden: ${ctx.principal} (${expectedSource}) cannot modify ${existingSource} alert ${alertId}`,
        snapRef ?? existing.snapshotId ?? null,
      );
    }
    if (resolveAlertStatus(existing) === "deactivated") {
      host.denyGate(
        ctx,
        "overlay.write",
        targetResource,
        "CONFLICT",
        409,
        `Alert rule '${alertId}' is soft-deactivated and cannot be modified`,
        snapRef ?? existing.snapshotId ?? null,
      );
    }
  }

  validateAlertConditionOrDeny(
    host,
    ctx,
    targetResource,
    parsed.data.instrumentId,
    parsed.data.condition,
    snapRef,
  );

  const nowTs = host.now();
  const resolvedStatus: AlertRuleStatus =
    parsed.data.status ?? (parsed.data.enabled === false ? "paused" : "active");
  const resolvedTriggerOnce = parsed.data.triggerOnce ?? existing?.triggerOnce;
  const rule = AlertRuleSchema.parse({
    alertId,
    instrumentId: parsed.data.instrumentId,
    timeframe: parsed.data.timeframe,
    name: parsed.data.name,
    condition: parsed.data.condition,
    source: expectedSource,
    status: resolvedStatus,
    enabled: resolvedStatus === "active",
    cooldownMs: parsed.data.cooldownMs ?? existing?.cooldownMs ?? 60_000,
    ...(resolvedTriggerOnce !== undefined ? { triggerOnce: resolvedTriggerOnce } : {}),
    ...(parsed.data.snapshotId !== undefined
      ? { snapshotId: parsed.data.snapshotId }
      : existing?.snapshotId !== undefined
        ? { snapshotId: existing.snapshotId }
        : {}),
    actorId: parsed.data.actorId ?? existing?.actorId ?? ctx.reportedActor ?? ctx.actorId,
    ...(parsed.data.traceRef !== undefined
      ? { traceRef: parsed.data.traceRef }
      : existing?.traceRef !== undefined
        ? { traceRef: existing.traceRef }
        : {}),
    createdTs: existing?.createdTs ?? parsed.data.createdTs ?? nowTs,
    updatedTs: parsed.data.updatedTs ?? nowTs,
  });

  const saved = await host.core.upsertAlertRule(rule);
  host.recordAudit(
    ctx,
    "overlay.write",
    targetResource,
    "ALLOW",
    `Upserted ${expectedSource} alert rule ${saved.alertId} (status=${saved.status})`,
    saved.snapshotId ?? null,
  );
  return saved;
}

export async function patchAlertRuleForGateway(
  host: AlertWatchlistHost,
  ctx: GatewayCallerContext,
  alertId: string,
  patch: PatchAlertRuleInput,
): Promise<AlertRule> {
  const normalizedId = typeof alertId === "string" ? alertId.trim() : "";
  const resource = `alert:${normalizedId || "unknown"}`;
  const rawPatch = (patch && typeof patch === "object" ? patch : {}) as Partial<PatchAlertRuleInput>;
  const snapRef =
    typeof rawPatch.snapshotId === "string" && rawPatch.snapshotId.trim().length > 0
      ? rawPatch.snapshotId.trim()
      : null;

  host.authorizeOrThrow(ctx, "overlay.write", resource, snapRef, true);

  if (ctx.principal !== "HUMAN" && ctx.principal !== "EXTERNAL_AGENT") {
    host.denyGate(
      ctx,
      "overlay.write",
      resource,
      "FORBIDDEN",
      403,
      `Principal ${ctx.principal} is not permitted to modify alert rules`,
      snapRef,
    );
  }
  if (!normalizedId) {
    host.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, "alertId is required", snapRef);
  }

  const existing = host.core.getAlertRule(normalizedId);
  if (!existing) {
    host.denyGate(ctx, "overlay.write", resource, "NOT_FOUND", 404, `Alert rule not found: ${normalizedId}`, snapRef);
  }

  const expectedSource = expectedSourceForPrincipal(ctx);
  const existingSource = resolveAlertSource(existing);
  if (existingSource !== expectedSource) {
    host.denyGate(
      ctx,
      "overlay.write",
      resource,
      "FORBIDDEN",
      403,
      `Cross-source mutation forbidden: ${ctx.principal} (${expectedSource}) cannot modify ${existingSource} alert ${normalizedId}`,
      snapRef ?? existing.snapshotId ?? null,
    );
  }

  const parsed = PatchAlertInputSchema.safeParse(patch);
  if (!parsed.success) {
    host.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, parsed.error.message, snapRef);
  }
  if (parsed.data.source !== undefined && parsed.data.source !== expectedSource) {
    host.denyGate(
      ctx,
      "overlay.write",
      resource,
      "FORBIDDEN",
      403,
      `Cross-source alert mutation forbidden: cannot change source to '${parsed.data.source}'`,
      snapRef ?? existing.snapshotId ?? null,
    );
  }
  if (resolveAlertStatus(existing) === "deactivated") {
    host.denyGate(
      ctx,
      "overlay.write",
      resource,
      "CONFLICT",
      409,
      `Alert rule '${normalizedId}' is soft-deactivated and cannot be modified`,
      snapRef ?? existing.snapshotId ?? null,
    );
  }

  const nextCondition = parsed.data.condition ?? existing.condition;
  validateAlertConditionOrDeny(
    host,
    ctx,
    resource,
    existing.instrumentId,
    nextCondition,
    snapRef ?? existing.snapshotId ?? null,
  );

  const nextStatus = parsed.data.status ?? resolveAlertStatus(existing);
  const nextTriggerOnce = parsed.data.triggerOnce ?? existing.triggerOnce;
  const { triggerOnce: _prevTriggerOnce, ...existingBase } = existing;
  const updated = AlertRuleSchema.parse({
    ...existingBase,
    ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
    ...(parsed.data.timeframe !== undefined ? { timeframe: parsed.data.timeframe } : {}),
    condition: nextCondition,
    cooldownMs: parsed.data.cooldownMs ?? existing.cooldownMs,
    ...(nextTriggerOnce !== undefined ? { triggerOnce: nextTriggerOnce } : {}),
    source: existingSource,
    status: nextStatus,
    enabled: nextStatus === "active",
    ...(parsed.data.snapshotId !== undefined ? { snapshotId: parsed.data.snapshotId } : {}),
    ...(parsed.data.traceRef !== undefined ? { traceRef: parsed.data.traceRef } : {}),
    updatedTs: host.now(),
  });

  const saved = await host.core.upsertAlertRule(updated);
  host.recordAudit(
    ctx,
    "overlay.write",
    resource,
    "ALLOW",
    `Modified ${existingSource} alert rule ${saved.alertId}`,
    saved.snapshotId ?? null,
  );
  return saved;
}

export async function setAlertRuleStatusForGateway(
  host: AlertWatchlistHost,
  ctx: GatewayCallerContext,
  alertId: string,
  nextStatus: AlertRuleStatus,
): Promise<AlertRule> {
  const normalizedId = typeof alertId === "string" ? alertId.trim() : "";
  const resource = `alert:${normalizedId || "unknown"}`;
  host.authorizeOrThrow(ctx, "overlay.write", resource, null, true);

  if (ctx.principal !== "HUMAN" && ctx.principal !== "EXTERNAL_AGENT") {
    host.denyGate(
      ctx,
      "overlay.write",
      resource,
      "FORBIDDEN",
      403,
      `Principal ${ctx.principal} is not permitted to change alert rule status`,
    );
  }
  if (!normalizedId) {
    host.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, "alertId is required");
  }

  const existing = host.core.getAlertRule(normalizedId);
  if (!existing) {
    host.denyGate(ctx, "overlay.write", resource, "NOT_FOUND", 404, `Alert rule not found: ${normalizedId}`);
  }

  const expectedSource = expectedSourceForPrincipal(ctx);
  const existingSource = resolveAlertSource(existing);
  if (existingSource !== expectedSource) {
    host.denyGate(
      ctx,
      "overlay.write",
      resource,
      "FORBIDDEN",
      403,
      `Cross-source mutation forbidden: ${ctx.principal} (${expectedSource}) cannot set status '${nextStatus}' on ${existingSource} alert ${normalizedId}`,
      existing.snapshotId ?? null,
    );
  }

  try {
    const updated = await host.core.setAlertRuleStatus(normalizedId, nextStatus, [expectedSource]);
    host.recordAudit(
      ctx,
      "overlay.write",
      resource,
      "ALLOW",
      `Set ${existingSource} alert rule ${normalizedId} status=${nextStatus}`,
      updated.snapshotId ?? null,
    );
    return updated;
  } catch (error) {
    if (error instanceof AlertRuleNotFoundError) {
      host.denyGate(ctx, "overlay.write", resource, "NOT_FOUND", 404, error.message);
    }
    if (error instanceof CrossSourceMutationError) {
      host.denyGate(ctx, "overlay.write", resource, "FORBIDDEN", 403, error.message, existing.snapshotId ?? null);
    }
    if (error instanceof AlertRuleDeactivatedError) {
      host.denyGate(ctx, "overlay.write", resource, "CONFLICT", 409, error.message, existing.snapshotId ?? null);
    }
    const msg = error instanceof Error ? error.message : String(error);
    host.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, msg, existing.snapshotId ?? null);
  }
}

async function resolveWatchlistInstrumentsReadOnly(
  host: AlertWatchlistHost,
  ctx: GatewayCallerContext,
  resource: string,
  instrumentIds: readonly string[],
  snapshotId: string | null,
): Promise<{ readonly deduped: string[]; readonly toRegister: readonly Instrument[] }> {
  const deduped = dedupeIds(instrumentIds);
  const missing = deduped.filter((id) => !host.dataFoundation.instruments.get(id));
  if (missing.length === 0) {
    return { deduped, toRegister: [] };
  }

  const tickers = host.dataFoundation.getLatestMarketTickers?.() ?? [];
  const tickerById = new Map(tickers.map((t) => [t.instrumentId, t]));
  const lookupRequests = missing.map((instrumentId) => {
    const ticker = tickerById.get(instrumentId);
    if (!ticker) {
      return null;
    }
    return {
      instrumentId: ticker.instrumentId,
      venue: ticker.venue,
      contractType: ticker.contractType,
    };
  });

  if (lookupRequests.some((r) => r === null) || !host.dataFoundation.registerInstrument) {
    const firstUnknown = missing.find(
      (id) => !tickerById.has(id) || !host.dataFoundation.registerInstrument,
    )!;
    host.denyGate(
      ctx,
      "watchlist.write",
      resource,
      "BAD_REQUEST",
      400,
      `Unknown instrumentId in watchlist: ${firstUnknown}`,
      snapshotId,
    );
  }

  const { resolved, unresolved } = await resolveVerifiedInstrumentsFromVenues(
    host.dataFoundation,
    lookupRequests as Array<{
      readonly instrumentId: string;
      readonly venue: string;
      readonly contractType: Instrument["contractType"];
    }>,
  );
  if (unresolved.length > 0) {
    host.denyGate(
      ctx,
      "watchlist.write",
      resource,
      "BAD_REQUEST",
      400,
      `Unknown or unverified instrumentId in watchlist: ${unresolved[0]}`,
      snapshotId,
    );
  }

  const toRegister = Array.from(resolved.values()).filter(
    (inst) => !host.dataFoundation.instruments.get(inst.instrumentId),
  );
  return { deduped, toRegister };
}

function commitWatchlistInstrumentRegistrations(
  host: AlertWatchlistHost,
  ctx: GatewayCallerContext,
  resource: string,
  toRegister: readonly Instrument[],
  snapshotId: string | null,
): void {
  const pending = toRegister.filter((inst) => !host.dataFoundation.instruments.get(inst.instrumentId));
  if (pending.length === 0 || !host.dataFoundation.registerInstrument) {
    return;
  }
  host.authorizeOrThrow(ctx, "catalog.write", `catalog:watchlist_register:${resource}`, snapshotId, true);
  for (const inst of pending) {
    if (!host.dataFoundation.instruments.get(inst.instrumentId)) {
      host.dataFoundation.registerInstrument(inst);
      host.recordAudit(
        ctx,
        "catalog.write",
        `catalog:watchlist_register:${inst.instrumentId}`,
        "ALLOW",
        `Registered verified instrument ${inst.instrumentId} for ${resource}`,
        snapshotId,
      );
    }
  }
}

export async function listWatchlistsForGateway(
  host: AlertWatchlistHost,
  ctx: GatewayCallerContext,
  filter?: WatchlistListFilter,
): Promise<readonly ObservationWatchlist[]> {
  host.authorizeOrThrow(ctx, "core.read", "watchlists:list");
  return host.core.listWatchlists(filter);
}

export async function getWatchlistForGateway(
  host: AlertWatchlistHost,
  ctx: GatewayCallerContext,
  watchlistId: string,
): Promise<ObservationWatchlist> {
  const normalizedId = typeof watchlistId === "string" ? watchlistId.trim() : "";
  const resource = `watchlist:${normalizedId || "unknown"}`;
  host.authorizeOrThrow(ctx, "core.read", resource, null, true);
  if (!normalizedId) {
    host.denyGate(ctx, "core.read", resource, "BAD_REQUEST", 400, "watchlistId is required");
  }
  const found = host.core.getWatchlist(normalizedId);
  if (!found) {
    host.denyGate(ctx, "core.read", resource, "NOT_FOUND", 404, `Watchlist not found: ${normalizedId}`);
  }
  host.recordAudit(ctx, "core.read", resource, "ALLOW", `Read watchlist ${normalizedId}`);
  return found;
}

export async function upsertWatchlistForGateway(
  host: AlertWatchlistHost,
  ctx: GatewayCallerContext,
  input: UpsertWatchlistInput,
): Promise<ObservationWatchlist> {
  const raw = (input && typeof input === "object" && !Array.isArray(input)
    ? input
    : {}) as Partial<UpsertWatchlistInput>;
  const rawId =
    typeof raw.watchlistId === "string" && raw.watchlistId.trim().length > 0
      ? raw.watchlistId.trim()
      : undefined;
  const snapRef =
    typeof raw.snapshotId === "string" && raw.snapshotId.trim().length > 0
      ? raw.snapshotId.trim()
      : null;
  const resource = `watchlist:${rawId ?? "new"}`;

  host.authorizeOrThrow(ctx, "watchlist.write", resource, snapRef, true);

  const parsed = UpsertWatchlistInputSchema.safeParse(input);
  if (!parsed.success) {
    host.denyGate(ctx, "watchlist.write", resource, "BAD_REQUEST", 400, parsed.error.message, snapRef);
  }

  const expectedSource = expectedSourceForPrincipal(ctx);
  if (parsed.data.source !== undefined && parsed.data.source !== expectedSource) {
    host.denyGate(
      ctx,
      "watchlist.write",
      resource,
      "FORBIDDEN",
      403,
      `Cross-source watchlist write forbidden: ${ctx.principal} cannot write source '${parsed.data.source}' (must be ${expectedSource})`,
      snapRef,
    );
  }

  const watchlistId =
    rawId ?? (expectedSource === "AI" ? `wl-ai-${randomUUID()}` : `wl-human-${randomUUID()}`);
  const targetResource = `watchlist:${watchlistId}`;
  const existing = host.core.getWatchlist(watchlistId);
  if (existing && existing.source !== expectedSource) {
    host.denyGate(
      ctx,
      "watchlist.write",
      targetResource,
      "FORBIDDEN",
      403,
      `Cross-source mutation forbidden: ${ctx.principal} (${expectedSource}) cannot overwrite ${existing.source} watchlist ${watchlistId}`,
      snapRef,
    );
  }

  if (existing && !existing.active) {
    host.denyGate(
      ctx,
      "watchlist.write",
      targetResource,
      "CONFLICT",
      409,
      `Watchlist is deactivated and cannot be overwritten: ${watchlistId}`,
      snapRef,
    );
  }

  const { deduped: validInstrumentIds, toRegister } = await resolveWatchlistInstrumentsReadOnly(
    host,
    ctx,
    targetResource,
    parsed.data.instrumentIds,
    snapRef,
  );

  // Re-read after awaiting discovery so concurrent deactivation/source conflict aborts before registering.
  const latest = host.core.getWatchlist(watchlistId);
  if (latest && latest.source !== expectedSource) {
    host.denyGate(
      ctx,
      "watchlist.write",
      targetResource,
      "FORBIDDEN",
      403,
      `Cross-source mutation forbidden: ${ctx.principal} (${expectedSource}) cannot overwrite ${latest.source} watchlist ${watchlistId}`,
      snapRef,
    );
  }
  if (latest && !latest.active) {
    host.denyGate(
      ctx,
      "watchlist.write",
      targetResource,
      "CONFLICT",
      409,
      `Watchlist was deactivated concurrently: ${watchlistId}`,
      snapRef,
    );
  }

  commitWatchlistInstrumentRegistrations(host, ctx, targetResource, toRegister, snapRef);

  const nowTs = host.now();
  const watchlist = ObservationWatchlistSchema.parse({
    watchlistId,
    name: parsed.data.name,
    source: expectedSource,
    instrumentIds: validInstrumentIds,
    ...(parsed.data.description !== undefined ? { description: parsed.data.description } : {}),
    ...(parsed.data.snapshotId !== undefined ? { snapshotId: parsed.data.snapshotId } : {}),
    actorId: ctx.reportedActor ?? ctx.actorId,
    createdTs: latest?.createdTs ?? nowTs,
    updatedTs: latest ? Math.max(nowTs, latest.updatedTs + 1) : nowTs,
    active: true,
  });

  const saved = await host.core.upsertWatchlist(watchlist);
  host.recordAudit(
    ctx,
    "watchlist.write",
    targetResource,
    "ALLOW",
    `Upserted ${expectedSource} watchlist ${saved.watchlistId} (${saved.instrumentIds.length} instruments)`,
    saved.snapshotId ?? null,
  );
  return saved;
}

export async function patchWatchlistForGateway(
  host: AlertWatchlistHost,
  ctx: GatewayCallerContext,
  watchlistId: string,
  patch: PatchWatchlistInput,
): Promise<ObservationWatchlist> {
  const normalizedId = typeof watchlistId === "string" ? watchlistId.trim() : "";
  const resource = `watchlist:${normalizedId || "unknown"}`;
  const rawPatch = (patch && typeof patch === "object" ? patch : {}) as Partial<PatchWatchlistInput>;
  const snapRef =
    typeof rawPatch.snapshotId === "string" && rawPatch.snapshotId.trim().length > 0
      ? rawPatch.snapshotId.trim()
      : null;

  host.authorizeOrThrow(ctx, "watchlist.write", resource, snapRef, true);
  if (!normalizedId) {
    host.denyGate(ctx, "watchlist.write", resource, "BAD_REQUEST", 400, "watchlistId is required", snapRef);
  }

  const existing = host.core.getWatchlist(normalizedId);
  if (!existing) {
    host.denyGate(ctx, "watchlist.write", resource, "NOT_FOUND", 404, `Watchlist not found: ${normalizedId}`, snapRef);
  }

  const expectedSource = expectedSourceForPrincipal(ctx);
  if (existing.source !== expectedSource) {
    host.denyGate(
      ctx,
      "watchlist.write",
      resource,
      "FORBIDDEN",
      403,
      `Cross-source mutation forbidden: ${ctx.principal} (${expectedSource}) cannot update ${existing.source} watchlist ${normalizedId}`,
      snapRef,
    );
  }

  if (!existing.active) {
    host.denyGate(
      ctx,
      "watchlist.write",
      resource,
      "CONFLICT",
      409,
      `Watchlist is deactivated and cannot be patched: ${normalizedId}`,
      snapRef,
    );
  }

  const parsed = PatchWatchlistInputSchema.safeParse(patch);
  if (!parsed.success) {
    host.denyGate(ctx, "watchlist.write", resource, "BAD_REQUEST", 400, parsed.error.message, snapRef);
  }
  if (parsed.data.source !== undefined && parsed.data.source !== expectedSource) {
    host.denyGate(
      ctx,
      "watchlist.write",
      resource,
      "FORBIDDEN",
      403,
      `Cross-source watchlist mutation forbidden: cannot set source '${parsed.data.source}'`,
      snapRef,
    );
  }

  const removeSet = new Set(parsed.data.removeInstrumentIds ?? []);
  const idsToValidate = dedupeIds([
    ...(parsed.data.instrumentIds ?? []),
    ...(parsed.data.addInstrumentIds ?? []),
  ]).filter((id) => !removeSet.has(id));
  const { toRegister } = await resolveWatchlistInstrumentsReadOnly(
    host,
    ctx,
    resource,
    idsToValidate,
    snapRef,
  );

  // Re-read after awaiting validation/discovery so concurrent edits or deactivation abort before registering.
  const latest = host.core.getWatchlist(normalizedId);
  if (!latest) {
    host.denyGate(ctx, "watchlist.write", resource, "NOT_FOUND", 404, `Watchlist not found: ${normalizedId}`, snapRef);
  }
  if (latest.source !== expectedSource) {
    host.denyGate(
      ctx,
      "watchlist.write",
      resource,
      "FORBIDDEN",
      403,
      `Cross-source mutation forbidden: ${ctx.principal} (${expectedSource}) cannot update ${latest.source} watchlist ${normalizedId}`,
      snapRef,
    );
  }
  if (!latest.active) {
    host.denyGate(
      ctx,
      "watchlist.write",
      resource,
      "CONFLICT",
      409,
      `Watchlist was deactivated concurrently: ${normalizedId}`,
      snapRef,
    );
  }

  let nextInstrumentIds: readonly string[] = parsed.data.instrumentIds ?? latest.instrumentIds;
  if (parsed.data.addInstrumentIds && parsed.data.addInstrumentIds.length > 0) {
    nextInstrumentIds = [...nextInstrumentIds, ...parsed.data.addInstrumentIds];
  }
  if (removeSet.size > 0) {
    nextInstrumentIds = nextInstrumentIds.filter((id) => !removeSet.has(id));
  }
  const validInstrumentIds = dedupeIds(nextInstrumentIds);
  const finalMemberSet = new Set(validInstrumentIds);
  const finalToRegister = toRegister.filter((inst) => finalMemberSet.has(inst.instrumentId));
  commitWatchlistInstrumentRegistrations(host, ctx, resource, finalToRegister, snapRef);

  const updated = ObservationWatchlistSchema.parse({
    ...latest,
    ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
    ...(parsed.data.description !== undefined ? { description: parsed.data.description } : {}),
    ...(parsed.data.snapshotId !== undefined ? { snapshotId: parsed.data.snapshotId } : {}),
    instrumentIds: validInstrumentIds,
    actorId: ctx.reportedActor ?? ctx.actorId,
    updatedTs: Math.max(host.now(), latest.updatedTs + 1),
    active: latest.active,
  });

  const saved = await host.core.upsertWatchlist(updated);
  host.recordAudit(
    ctx,
    "watchlist.write",
    resource,
    "ALLOW",
    `Updated ${expectedSource} watchlist ${saved.watchlistId} (${saved.instrumentIds.length} instruments)`,
    saved.snapshotId ?? null,
  );
  return saved;
}

export async function deactivateWatchlistForGateway(
  host: AlertWatchlistHost,
  ctx: GatewayCallerContext,
  watchlistId: string,
): Promise<ObservationWatchlist> {
  const normalizedId = typeof watchlistId === "string" ? watchlistId.trim() : "";
  const resource = `watchlist:${normalizedId || "unknown"}`;
  host.authorizeOrThrow(ctx, "watchlist.write", resource, null, true);

  if (!normalizedId) {
    host.denyGate(ctx, "watchlist.write", resource, "BAD_REQUEST", 400, "watchlistId is required");
  }

  const existing = host.core.getWatchlist(normalizedId);
  if (!existing) {
    host.denyGate(ctx, "watchlist.write", resource, "NOT_FOUND", 404, `Watchlist not found: ${normalizedId}`);
  }

  const expectedSource = expectedSourceForPrincipal(ctx);
  if (existing.source !== expectedSource) {
    host.denyGate(
      ctx,
      "watchlist.write",
      resource,
      "FORBIDDEN",
      403,
      `Cross-source mutation forbidden: ${ctx.principal} (${expectedSource}) cannot deactivate ${existing.source} watchlist ${normalizedId}`,
      existing.snapshotId ?? null,
    );
  }

  try {
    const deactivated = await host.core.deactivateWatchlist(normalizedId, [expectedSource]);
    host.recordAudit(
      ctx,
      "watchlist.write",
      resource,
      "ALLOW",
      `Deactivated ${expectedSource} watchlist ${deactivated.watchlistId}`,
      deactivated.snapshotId ?? null,
    );
    return deactivated;
  } catch (error) {
    if (error instanceof WatchlistNotFoundError) {
      host.denyGate(ctx, "watchlist.write", resource, "NOT_FOUND", 404, error.message);
    }
    if (error instanceof CrossSourceMutationError) {
      host.denyGate(ctx, "watchlist.write", resource, "FORBIDDEN", 403, error.message);
    }
    const msg = error instanceof Error ? error.message : String(error);
    host.denyGate(ctx, "watchlist.write", resource, "BAD_REQUEST", 400, msg);
  }
}

export async function addPinnedCollectorsForGateway(
  host: AlertWatchlistHost,
  ctx: GatewayCallerContext,
  input: { readonly instrumentIds: readonly string[] },
): Promise<{ readonly instrumentIds: readonly string[] }> {
  const resource = "streams:pinned";
  host.authorizeOrThrow(ctx, "watchlist.write", resource, null, true);
  const parsed = PinnedIdsInputSchema.safeParse(input);
  if (!parsed.success) {
    host.denyGate(ctx, "watchlist.write", resource, "BAD_REQUEST", 400, parsed.error.message);
  }
  const current = await host.core.listPinnedCollectors();
  const merged = dedupeIds([...current, ...parsed.data.instrumentIds]);
  try {
    const saved = await host.core.setPinnedCollectors(merged);
    host.recordAudit(
      ctx,
      "watchlist.write",
      resource,
      "ALLOW",
      `Added pinned collector(s) [${parsed.data.instrumentIds.join(", ")}] -> ${saved.join(", ") || "none"}`,
    );
    return { instrumentIds: saved };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    host.denyGate(ctx, "watchlist.write", resource, "BAD_REQUEST", 400, msg);
  }
}

export async function removePinnedCollectorsForGateway(
  host: AlertWatchlistHost,
  ctx: GatewayCallerContext,
  input: { readonly instrumentIds: readonly string[] },
): Promise<{ readonly instrumentIds: readonly string[] }> {
  const resource = "streams:pinned";
  host.authorizeOrThrow(ctx, "watchlist.write", resource, null, true);
  const parsed = PinnedIdsInputSchema.safeParse(input);
  if (!parsed.success) {
    host.denyGate(ctx, "watchlist.write", resource, "BAD_REQUEST", 400, parsed.error.message);
  }
  const removeSet = new Set(parsed.data.instrumentIds);
  const current = await host.core.listPinnedCollectors();
  const next = current.filter((id) => !removeSet.has(id));
  try {
    const saved = await host.core.setPinnedCollectors(next);
    host.recordAudit(
      ctx,
      "watchlist.write",
      resource,
      "ALLOW",
      `Removed pinned collector(s) [${parsed.data.instrumentIds.join(", ")}] -> ${saved.join(", ") || "none"}`,
    );
    return { instrumentIds: saved };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    host.denyGate(ctx, "watchlist.write", resource, "BAD_REQUEST", 400, msg);
  }
}

function validateWatchlistAlertTargetAndConditionOrDeny(
  host: AlertWatchlistHost,
  ctx: GatewayCallerContext,
  resource: string,
  target: WatchlistAlertTarget,
  condition: WatchlistAlertCondition,
  snapshotId: string | null,
): void {
  if (target.kind === "watchlist") {
    const wl = host.core.getWatchlist(target.watchlistId);
    if (!wl) {
      host.denyGate(
        ctx,
        "overlay.write",
        resource,
        "NOT_FOUND",
        404,
        `Target watchlist not found: ${target.watchlistId}`,
        snapshotId,
      );
    }
    if (!wl.active) {
      host.denyGate(
        ctx,
        "overlay.write",
        resource,
        "BAD_REQUEST",
        400,
        `Target watchlist is inactive: ${target.watchlistId}`,
        snapshotId,
      );
    }
  }

  if (condition.kind === "price_cross_above" || condition.kind === "price_cross_below") {
    if (cmpDec(condition.threshold, assertDecimalStr("0")) <= 0) {
      host.denyGate(
        ctx,
        "overlay.write",
        resource,
        "BAD_REQUEST",
        400,
        `Watchlist alert threshold must be positive, got: ${condition.threshold}`,
        snapshotId,
      );
    }
    return;
  }

  if (condition.kind === "plugin_signal") {
    const plugin = host.core.registry.get(condition.pluginId);
    if (!plugin) {
      host.denyGate(
        ctx,
        "overlay.write",
        resource,
        "BAD_REQUEST",
        400,
        `Unknown pluginId for plugin_signal watchlist alert: ${condition.pluginId}`,
        snapshotId,
      );
    }
    if (
      condition.signalName !== "*" &&
      !plugin.manifest.signalsSchema?.[condition.signalName]
    ) {
      host.denyGate(
        ctx,
        "overlay.write",
        resource,
        "BAD_REQUEST",
        400,
        `Unknown signalName '${condition.signalName}' for plugin ${condition.pluginId}`,
        snapshotId,
      );
    }
    return;
  }

  if (condition.kind === "indicator_condition") {
    const operands = [condition.lhs, condition.rhs] as const;
    for (const operand of operands) {
      if (operand.kind === "series") {
        const plugin = host.core.registry.get(operand.pluginId);
        if (!plugin) {
          host.denyGate(
            ctx,
            "overlay.write",
            resource,
            "BAD_REQUEST",
            400,
            `Unknown pluginId for indicator_condition watchlist alert: ${operand.pluginId}`,
            snapshotId,
          );
        }
        let validatedParams: Record<string, unknown>;
        try {
          validatedParams = host.core.registry.validateParams(operand.pluginId, operand.params);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          host.denyGate(
            ctx,
            "overlay.write",
            resource,
            "BAD_REQUEST",
            400,
            `Invalid params for ${operand.pluginId} in indicator_condition: ${msg}`,
            snapshotId,
          );
        }
        const dynamicResolver = plugin as {
          resolveSeriesSchema?: (
            params: Readonly<Record<string, unknown>>,
          ) => Readonly<Record<string, unknown>>;
        };
        const seriesSchema =
          typeof dynamicResolver.resolveSeriesSchema === "function"
            ? dynamicResolver.resolveSeriesSchema(validatedParams)
            : plugin.manifest.seriesSchema;
        if (
          seriesSchema &&
          Object.keys(seriesSchema).length > 0 &&
          !(operand.seriesKey in seriesSchema)
        ) {
          host.denyGate(
            ctx,
            "overlay.write",
            resource,
            "BAD_REQUEST",
            400,
            `Unknown seriesKey '${operand.seriesKey}' for plugin ${operand.pluginId}`,
            snapshotId,
          );
        }
      }
    }
  }
}

export async function listWatchlistAlertRulesForGateway(
  host: AlertWatchlistHost,
  ctx: GatewayCallerContext,
  filter?: WatchlistAlertRuleListFilter,
): Promise<readonly WatchlistAlertRule[]> {
  host.authorizeOrThrow(ctx, "core.read", "watchlist-alerts:*");
  return host.core.listWatchlistAlertRules(filter);
}

export async function listWatchlistAlertBatchesForGateway(
  host: AlertWatchlistHost,
  ctx: GatewayCallerContext,
  limit = 100,
  watchlistAlertId?: string,
): Promise<readonly WatchlistAlertBatchEvent[]> {
  host.authorizeOrThrow(ctx, "core.read", `watchlist-alerts:batches:${watchlistAlertId ?? "*"}`);
  return host.core.listWatchlistAlertBatches(limit, watchlistAlertId);
}

export async function upsertWatchlistAlertRuleForGateway(
  host: AlertWatchlistHost,
  ctx: GatewayCallerContext,
  input: WatchlistAlertRule | UpsertWatchlistAlertRuleInput,
): Promise<WatchlistAlertRule> {
  const raw = (input && typeof input === "object" && !Array.isArray(input)
    ? input
    : {}) as Partial<UpsertWatchlistAlertRuleInput>;
  const rawId =
    typeof raw.watchlistAlertId === "string" && raw.watchlistAlertId.trim().length > 0
      ? raw.watchlistAlertId.trim()
      : undefined;
  const snapRef =
    typeof raw.snapshotId === "string" && raw.snapshotId.trim().length > 0
      ? raw.snapshotId.trim()
      : null;
  const resource = `watchlist-alert:${rawId ?? "new"}`;
  host.authorizeOrThrow(ctx, "overlay.write", resource, snapRef, true);

  if (ctx.principal !== "HUMAN" && ctx.principal !== "EXTERNAL_AGENT") {
    host.denyGate(
      ctx,
      "overlay.write",
      resource,
      "FORBIDDEN",
      403,
      `Principal ${ctx.principal} is not permitted to mutate watchlist alert rules`,
      snapRef,
    );
  }

  const parsed = UpsertWatchlistAlertInputSchema.safeParse(input);
  if (!parsed.success) {
    host.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, parsed.error.message, snapRef);
  }

  const expectedSource = expectedSourceForPrincipal(ctx);
  if (parsed.data.source !== undefined && parsed.data.source !== expectedSource) {
    host.denyGate(
      ctx,
      "overlay.write",
      resource,
      "FORBIDDEN",
      403,
      `Cross-source watchlist alert mutation forbidden: ${ctx.principal} cannot write source '${parsed.data.source}' (must be ${expectedSource})`,
      snapRef,
    );
  }

  if (
    parsed.data.status !== undefined &&
    parsed.data.enabled !== undefined &&
    (parsed.data.status === "active") !== parsed.data.enabled
  ) {
    host.denyGate(
      ctx,
      "overlay.write",
      resource,
      "BAD_REQUEST",
      400,
      `Conflicting WatchlistAlertRule status '${parsed.data.status}' and enabled=${String(parsed.data.enabled)}`,
      snapRef,
    );
  }

  const watchlistAlertId =
    rawId ??
    (expectedSource === "AI" ? `walert-ai-${randomUUID()}` : `walert-human-${randomUUID()}`);
  const targetResource = `watchlist-alert:${watchlistAlertId}`;
  const existing = host.core.getWatchlistAlertRule(watchlistAlertId);

  if (existing) {
    const existingSource = resolveWatchlistAlertSource(existing);
    if (existingSource !== expectedSource) {
      host.denyGate(
        ctx,
        "overlay.write",
        targetResource,
        "FORBIDDEN",
        403,
        `Cross-source mutation forbidden: ${ctx.principal} (${expectedSource}) cannot modify ${existingSource} watchlist alert ${watchlistAlertId}`,
        snapRef ?? existing.snapshotId ?? null,
      );
    }
    if (resolveWatchlistAlertStatus(existing) === "deactivated") {
      host.denyGate(
        ctx,
        "overlay.write",
        targetResource,
        "CONFLICT",
        409,
        `Watchlist alert rule '${watchlistAlertId}' is soft-deactivated and cannot be modified`,
        snapRef ?? existing.snapshotId ?? null,
      );
    }
  }

  validateWatchlistAlertTargetAndConditionOrDeny(
    host,
    ctx,
    targetResource,
    parsed.data.target,
    parsed.data.condition,
    snapRef,
  );

  const nowTs = host.now();
  const resolvedStatus: AlertRuleStatus =
    parsed.data.status ?? (parsed.data.enabled === false ? "paused" : "active");
  const rule = WatchlistAlertRuleSchema.parse({
    watchlistAlertId,
    name: parsed.data.name,
    target: parsed.data.target,
    timeframe: parsed.data.timeframe,
    condition: parsed.data.condition,
    source: expectedSource,
    status: resolvedStatus,
    enabled: resolvedStatus === "active",
    perInstrumentCooldownMs:
      parsed.data.perInstrumentCooldownMs ??
      existing?.perInstrumentCooldownMs ??
      DEFAULT_WATCHLIST_ALERT_COOLDOWN_MS,
    batchWindowMs:
      parsed.data.batchWindowMs ??
      existing?.batchWindowMs ??
      DEFAULT_WATCHLIST_ALERT_BATCH_WINDOW_MS,
    rateLimitWindowMs:
      parsed.data.rateLimitWindowMs ??
      existing?.rateLimitWindowMs ??
      DEFAULT_WATCHLIST_ALERT_RATE_LIMIT_WINDOW_MS,
    maxTriggersPerWindow:
      parsed.data.maxTriggersPerWindow ??
      existing?.maxTriggersPerWindow ??
      DEFAULT_WATCHLIST_ALERT_MAX_TRIGGERS_PER_WINDOW,
    ...(parsed.data.snapshotId !== undefined
      ? { snapshotId: parsed.data.snapshotId }
      : existing?.snapshotId !== undefined
        ? { snapshotId: existing.snapshotId }
        : {}),
    actorId: parsed.data.actorId ?? existing?.actorId ?? ctx.reportedActor ?? ctx.actorId,
    ...(parsed.data.traceRef !== undefined
      ? { traceRef: parsed.data.traceRef }
      : existing?.traceRef !== undefined
        ? { traceRef: existing.traceRef }
        : {}),
    createdTs: existing?.createdTs ?? parsed.data.createdTs ?? nowTs,
    updatedTs: existing ? Math.max(nowTs, existing.updatedTs + 1) : nowTs,
  });

  const saved = await host.core.upsertWatchlistAlertRule(rule);
  host.recordAudit(
    ctx,
    "overlay.write",
    targetResource,
    "ALLOW",
    `Upserted ${expectedSource} watchlist alert rule ${saved.watchlistAlertId} (status=${saved.status})`,
    saved.snapshotId ?? null,
  );
  return saved;
}

export async function patchWatchlistAlertRuleForGateway(
  host: AlertWatchlistHost,
  ctx: GatewayCallerContext,
  watchlistAlertId: string,
  patch: PatchWatchlistAlertRuleInput,
): Promise<WatchlistAlertRule> {
  const normalizedId = typeof watchlistAlertId === "string" ? watchlistAlertId.trim() : "";
  const resource = `watchlist-alert:${normalizedId || "unknown"}`;
  host.authorizeOrThrow(ctx, "overlay.write", resource, null, true);

  if (ctx.principal !== "HUMAN" && ctx.principal !== "EXTERNAL_AGENT") {
    host.denyGate(
      ctx,
      "overlay.write",
      resource,
      "FORBIDDEN",
      403,
      `Principal ${ctx.principal} is not permitted to patch watchlist alert rules`,
    );
  }
  if (!normalizedId) {
    host.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, "watchlistAlertId is required");
  }

  const parsed = PatchWatchlistAlertInputSchema.safeParse(patch);
  if (!parsed.success) {
    host.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, parsed.error.message);
  }

  const existing = host.core.getWatchlistAlertRule(normalizedId);
  if (!existing) {
    host.denyGate(
      ctx,
      "overlay.write",
      resource,
      "NOT_FOUND",
      404,
      `Watchlist alert rule not found: ${normalizedId}`,
    );
  }

  const expectedSource = expectedSourceForPrincipal(ctx);
  if (parsed.data.source !== undefined && parsed.data.source !== expectedSource) {
    host.denyGate(
      ctx,
      "overlay.write",
      resource,
      "FORBIDDEN",
      403,
      `Cross-source watchlist alert mutation forbidden: ${ctx.principal} cannot write source '${parsed.data.source}' (must be ${expectedSource})`,
      existing.snapshotId ?? null,
    );
  }
  const existingSource = resolveWatchlistAlertSource(existing);
  if (existingSource !== expectedSource) {
    host.denyGate(
      ctx,
      "overlay.write",
      resource,
      "FORBIDDEN",
      403,
      `Cross-source mutation forbidden: ${ctx.principal} (${expectedSource}) cannot modify ${existingSource} watchlist alert ${normalizedId}`,
      existing.snapshotId ?? null,
    );
  }
  if (resolveWatchlistAlertStatus(existing) === "deactivated") {
    host.denyGate(
      ctx,
      "overlay.write",
      resource,
      "CONFLICT",
      409,
      `Watchlist alert rule '${normalizedId}' is soft-deactivated and cannot be modified`,
      existing.snapshotId ?? null,
    );
  }

  const nextTarget = parsed.data.target ?? existing.target;
  const nextCondition = parsed.data.condition ?? existing.condition;
  validateWatchlistAlertTargetAndConditionOrDeny(
    host,
    ctx,
    resource,
    nextTarget,
    nextCondition,
    parsed.data.snapshotId ?? existing.snapshotId ?? null,
  );

  const nextStatus: AlertRuleStatus =
    parsed.data.status ?? resolveWatchlistAlertStatus(existing);
  const updated = WatchlistAlertRuleSchema.parse({
    ...existing,
    ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
    target: nextTarget,
    timeframe: parsed.data.timeframe ?? existing.timeframe,
    condition: nextCondition,
    source: expectedSource,
    status: nextStatus,
    enabled: nextStatus === "active",
    perInstrumentCooldownMs:
      parsed.data.perInstrumentCooldownMs ?? existing.perInstrumentCooldownMs,
    batchWindowMs: parsed.data.batchWindowMs ?? existing.batchWindowMs,
    rateLimitWindowMs: parsed.data.rateLimitWindowMs ?? existing.rateLimitWindowMs,
    maxTriggersPerWindow: parsed.data.maxTriggersPerWindow ?? existing.maxTriggersPerWindow,
    ...(parsed.data.snapshotId !== undefined ? { snapshotId: parsed.data.snapshotId } : {}),
    ...(parsed.data.traceRef !== undefined ? { traceRef: parsed.data.traceRef } : {}),
    updatedTs: Math.max(host.now(), existing.updatedTs + 1),
  });

  const saved = await host.core.upsertWatchlistAlertRule(updated);
  host.recordAudit(
    ctx,
    "overlay.write",
    resource,
    "ALLOW",
    `Patched ${expectedSource} watchlist alert rule ${saved.watchlistAlertId} (status=${saved.status})`,
    saved.snapshotId ?? null,
  );
  return saved;
}

export async function setWatchlistAlertRuleStatusForGateway(
  host: AlertWatchlistHost,
  ctx: GatewayCallerContext,
  watchlistAlertId: string,
  nextStatus: AlertRuleStatus,
): Promise<WatchlistAlertRule> {
  const normalizedId = typeof watchlistAlertId === "string" ? watchlistAlertId.trim() : "";
  const resource = `watchlist-alert:${normalizedId || "unknown"}`;
  host.authorizeOrThrow(ctx, "overlay.write", resource, null, true);

  if (ctx.principal !== "HUMAN" && ctx.principal !== "EXTERNAL_AGENT") {
    host.denyGate(
      ctx,
      "overlay.write",
      resource,
      "FORBIDDEN",
      403,
      `Principal ${ctx.principal} is not permitted to change watchlist alert rule status`,
    );
  }
  if (!normalizedId) {
    host.denyGate(ctx, "overlay.write", resource, "BAD_REQUEST", 400, "watchlistAlertId is required");
  }

  const existing = host.core.getWatchlistAlertRule(normalizedId);
  if (!existing) {
    host.denyGate(
      ctx,
      "overlay.write",
      resource,
      "NOT_FOUND",
      404,
      `Watchlist alert rule not found: ${normalizedId}`,
    );
  }

  const expectedSource = expectedSourceForPrincipal(ctx);
  const existingSource = resolveWatchlistAlertSource(existing);
  if (existingSource !== expectedSource) {
    host.denyGate(
      ctx,
      "overlay.write",
      resource,
      "FORBIDDEN",
      403,
      `Cross-source mutation forbidden: ${ctx.principal} (${expectedSource}) cannot set status '${nextStatus}' on ${existingSource} watchlist alert ${normalizedId}`,
      existing.snapshotId ?? null,
    );
  }

  try {
    const updated = await host.core.setWatchlistAlertRuleStatus(normalizedId, nextStatus, [
      expectedSource,
    ]);
    host.recordAudit(
      ctx,
      "overlay.write",
      resource,
      "ALLOW",
      `Set ${existingSource} watchlist alert rule ${normalizedId} status=${nextStatus}`,
      updated.snapshotId ?? null,
    );
    return updated;
  } catch (error) {
    if (error instanceof WatchlistAlertRuleNotFoundError) {
      host.denyGate(ctx, "overlay.write", resource, "NOT_FOUND", 404, error.message);
    }
    if (error instanceof CrossSourceMutationError) {
      host.denyGate(
        ctx,
        "overlay.write",
        resource,
        "FORBIDDEN",
        403,
        error.message,
        existing.snapshotId ?? null,
      );
    }
    if (error instanceof WatchlistAlertRuleDeactivatedError) {
      host.denyGate(
        ctx,
        "overlay.write",
        resource,
        "CONFLICT",
        409,
        error.message,
        existing.snapshotId ?? null,
      );
    }
    const msg = error instanceof Error ? error.message : String(error);
    host.denyGate(
      ctx,
      "overlay.write",
      resource,
      "BAD_REQUEST",
      400,
      msg,
      existing.snapshotId ?? null,
    );
  }
}
