import { ResourceTemplate, type McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ErrorCode,
  McpError,
  SubscribeRequestSchema,
  UnsubscribeRequestSchema,
  type ReadResourceResult,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { CoreEvent } from "@talaria/types";
import type { GatewayCallerContext, PermissionGateway } from "./permission-gateway.js";

export const MCP_RESOURCE_URIS = [
  "talaria://system/health",
  "talaria://focus/active",
  "talaria://wakeups/recent",
  "talaria://conclusions/recent",
  "talaria://instruments",
  "talaria://venues/capabilities",
  "talaria://snapshots",
  "talaria://downloads",
  "talaria://datasets",
  "talaria://alerts",
  "talaria://watchlist-alerts",
  "talaria://watchlists",
  "talaria://scanner/pool",
  "talaria://plugins",
] as const;

export const MCP_RESOURCE_TEMPLATES = [
  "talaria://instruments/{instrumentId}/overlays",
  "talaria://instruments/{instrumentId}/alerts",
  "talaria://snapshots/{snapshotId}",
  "talaria://downloads/{jobId}",
  "talaria://wakeups/{wakeupId}",
  "talaria://conclusions/{conclusionId}",
] as const;

export const MCP_PROMPT_NAMES = [
  "analyze_wakeup_context",
  "review_alert_trigger",
  "screen_market_opportunities",
  "backfill_and_audit_coverage",
] as const;

function jsonResource(uri: URL | string, payload: unknown): ReadResourceResult {
  return {
    contents: [
      {
        uri: typeof uri === "string" ? uri : uri.toString(),
        mimeType: "application/json",
        text: JSON.stringify(payload),
      },
    ],
  };
}

function decodeVar(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] ?? "" : value ?? "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function affectedResourceUrisForEvent(event: CoreEvent): readonly string[] {
  switch (event.type) {
    case "wakeup.created":
    case "wakeup.updated":
      return [
        "talaria://focus/active",
        "talaria://wakeups/recent",
        `talaria://wakeups/${event.wakeup.wakeupId}`,
      ];
    case "overlay.updated":
      return [
        `talaria://instruments/${event.overlay.instrumentId}/overlays`,
        `talaria://instruments/${encodeURIComponent(event.overlay.instrumentId)}/overlays`,
      ];
    case "briefing.updated":
      return [
        `talaria://instruments/${event.briefing.instrumentId}/overlays`,
        `talaria://instruments/${encodeURIComponent(event.briefing.instrumentId)}/overlays`,
      ];
    case "alert.updated":
      return [
        "talaria://alerts",
        `talaria://instruments/${event.alert.instrumentId}/alerts`,
        `talaria://instruments/${encodeURIComponent(event.alert.instrumentId)}/alerts`,
        `talaria://instruments/${event.alert.instrumentId}/overlays`,
        `talaria://instruments/${encodeURIComponent(event.alert.instrumentId)}/overlays`,
      ];
    case "alert.triggered":
      return [
        "talaria://alerts",
        `talaria://instruments/${event.trigger.instrumentId}/alerts`,
        `talaria://instruments/${encodeURIComponent(event.trigger.instrumentId)}/alerts`,
        "talaria://snapshots",
        `talaria://snapshots/${event.trigger.snapshotId}`,
      ];
    case "download.updated":
      return [
        "talaria://downloads",
        `talaria://downloads/${event.job.jobId}`,
        ...(event.job.state === "COMPLETED" ? ["talaria://datasets"] : []),
      ];
    case "watchlist.updated":
      return ["talaria://watchlists"];
    case "watchlist_alert.updated":
      return ["talaria://watchlist-alerts"];
    case "watchlist_alert.triggered":
      return [
        "talaria://watchlist-alerts",
        "talaria://snapshots",
        ...event.batch.hits.map((h) => `talaria://snapshots/${h.snapshotId}`),
      ];
    case "scanner.pool_updated":
    case "scanner.config_updated":
      return ["talaria://scanner/pool"];
    case "plugin.reloaded":
      return ["talaria://plugins"];
    case "streams.pinned_updated":
      return ["talaria://instruments"];
    case "system.anomaly":
    case "system.health":
      return ["talaria://system/health"];
    case "conclusion.recorded":
      return [
        "talaria://conclusions/recent",
        `talaria://conclusions/${event.conclusion.conclusionId}`,
      ];
    default:
      return [];
  }
}

/**
 * Registers Talaria MCP Resources (with `resources/subscribe` change notifications)
 * and standard MCP Prompts on the provided `McpServer`.
 */
export function registerMcpResourcesAndPrompts(
  server: McpServer,
  gateway: PermissionGateway,
  ctxFor: (reportedActorOverride?: string) => GatewayCallerContext,
): void {
  const subscribedUris = new Set<string>();

  // 1. Static / concrete resources
  server.registerResource(
    "system-health",
    "talaria://system/health",
    {
      title: "System Health Summary & Active Anomalies",
      description:
        "Live SystemTradingMode, tri-state system health summary (healthy, degraded, unhealthy), component checks, and active SystemAnomalies.",
      mimeType: "application/json",
    },
    async (uri) => {
      const ctx = ctxFor();
      const [summary, activeAnomalies] = await Promise.all([
        gateway.getSystemHealth(ctx),
        gateway.listSystemAnomalies(ctx, { status: "active", limit: 100 }),
      ]);
      return jsonResource(uri, {
        tradingMode: gateway.getTradingModeSnapshot(),
        summary,
        activeAnomalies,
      });
    },
  );

  server.registerResource(
    "active-wakeup-focus",
    "talaria://focus/active",
    {
      title: "Active Wakeup Focus",
      description:
        "Current collaborative WakeupEvent focus (HUMAN chart selection or SCRIPT alert trigger) and waiting count.",
      mimeType: "application/json",
    },
    async (uri) =>
      jsonResource(uri, await gateway.getActiveWakeupFocus(ctxFor(), { markRead: false })),
  );

  server.registerResource(
    "recent-wakeups",
    "talaria://wakeups/recent",
    {
      title: "Recent Wakeup Events",
      description: "Recent WakeupEvents across HUMAN chart selections and SCRIPT alert triggers.",
      mimeType: "application/json",
    },
    async (uri) => jsonResource(uri, await gateway.listWakeupEvents(ctxFor(), { limit: 50 })),
  );

  server.registerResource(
    "recent-conclusions",
    "talaria://conclusions/recent",
    {
      title: "Recent Analysis Conclusions",
      description: "Append-only archive of recent AI, HUMAN, and SCRIPT analysis conclusions.",
      mimeType: "application/json",
    },
    async (uri) =>
      jsonResource(uri, await gateway.listAnalysisConclusions(ctxFor(), { limit: 50 })),
  );

  server.registerResource(
    "scanner-pool",
    "talaria://scanner/pool",
    {
      title: "Market Scanner & Dynamic Candidate Pool",
      description:
        "Current L0 Market Scanner configuration and Dynamic Candidate Pool across enabled perpetual venues.",
      mimeType: "application/json",
    },
    async (uri) => jsonResource(uri, await gateway.getMarketScanner(ctxFor())),
  );

  server.registerResource(
    "instruments",
    "talaria://instruments",
    {
      title: "Registered Instruments & Pinned Collectors",
      description: "Active tradable instruments and currently pinned perpetual collector IDs.",
      mimeType: "application/json",
    },
    async (uri) => {
      const ctx = ctxFor();
      const [instruments, pinned] = await Promise.all([
        gateway.listInstruments(ctx),
        gateway.listPinnedCollectors(ctx),
      ]);
      return jsonResource(uri, {
        instruments,
        pinnedCollectors: pinned.instrumentIds,
      });
    },
  );

  server.registerResource(
    "venue-capabilities",
    "talaria://venues/capabilities",
    {
      title: "Venue Data Capabilities",
      description:
        "Active VenueDataCapability declarations (supported timeframes, derivative granularities & lookback limits).",
      mimeType: "application/json",
    },
    async (uri) => jsonResource(uri, await gateway.listVenueCapabilities(ctxFor())),
  );

  server.registerResource(
    "snapshots",
    "talaria://snapshots",
    {
      title: "Evidence Snapshots",
      description: "Recent immutable Point-in-Time EvidenceSnapshots.",
      mimeType: "application/json",
    },
    async (uri) => jsonResource(uri, await gateway.listSnapshots(ctxFor(), { limit: 50 })),
  );

  server.registerResource(
    "downloads",
    "talaria://downloads",
    {
      title: "Download Queue & Local Coverage",
      description: "Background DownloadJobs (marked by source HUMAN/SCRIPT/AI) and local datasets.",
      mimeType: "application/json",
    },
    async (uri) => {
      const ctx = ctxFor();
      const [jobs, datasets] = await Promise.all([
        gateway.listDownloadJobs(ctx),
        gateway.listLocalDatasets(ctx),
      ]);
      return jsonResource(uri, { jobs, datasets: datasets.datasets });
    },
  );

  server.registerResource(
    "local-datasets",
    "talaria://datasets",
    {
      title: "Local Archived Datasets",
      description: "Archived local datasets with per-timeframe bar coverage and gap windows.",
      mimeType: "application/json",
    },
    async (uri) => jsonResource(uri, await gateway.listLocalDatasets(ctxFor())),
  );

  server.registerResource(
    "alerts",
    "talaria://alerts",
    {
      title: "Active & Paused Alerts",
      description: "3-source (HUMAN/SCRIPT/AI) AlertRules currently active or paused.",
      mimeType: "application/json",
    },
    async (uri) => jsonResource(uri, await gateway.listAlertRules(ctxFor())),
  );

  server.registerResource(
    "watchlist-alerts",
    "talaria://watchlist-alerts",
    {
      title: "Watchlist Alert Rules & Recent Batches",
      description:
        "3-source (HUMAN/SCRIPT/AI) WatchlistAlertRules bound to watchlists or Dynamic Candidate Pool plus recent batched trigger history.",
      mimeType: "application/json",
    },
    async (uri) => {
      const ctx = ctxFor();
      const [rules, batches] = await Promise.all([
        gateway.listWatchlistAlertRules(ctx),
        gateway.listWatchlistAlertBatches(ctx, 50),
      ]);
      return jsonResource(uri, { rules, batches });
    },
  );

  server.registerResource(
    "watchlists",
    "talaria://watchlists",
    {
      title: "Observation Watchlists",
      description: "3-source observation watchlists.",
      mimeType: "application/json",
    },
    async (uri) => jsonResource(uri, await gateway.listWatchlists(ctxFor())),
  );

  server.registerResource(
    "plugins",
    "talaria://plugins",
    {
      title: "Registered Core Plugins",
      description: "Built-in and user plugins across indicator, structure, and signal kinds.",
      mimeType: "application/json",
    },
    async (uri) => jsonResource(uri, await gateway.listPlugins(ctxFor())),
  );

  // 2. Dynamic / parameterized resource templates
  server.registerResource(
    "instrument-overlays",
    new ResourceTemplate("talaria://instruments/{instrumentId}/overlays", {
      list: async () => {
        const instruments = await gateway.listInstruments(ctxFor(), { activeOnly: true });
        return {
          resources: instruments.map((inst) => ({
            uri: `talaria://instruments/${inst.instrumentId}/overlays`,
            name: `${inst.instrumentId} Overlays & Alerts`,
            description: `3-source overlays, briefings, and alerts for ${inst.instrumentId}`,
            mimeType: "application/json",
          })),
        };
      },
    }),
    {
      title: "Instrument 3-Source Overlays, Briefings & Alerts",
      description: "Active HUMAN/SCRIPT/AI overlays, briefings, and alerts for a specific instrument.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const instrumentId = decodeVar(variables.instrumentId);
      const data = await gateway.getActiveOverlaysAndAlerts(ctxFor(), instrumentId);
      return jsonResource(uri, data);
    },
  );

  server.registerResource(
    "instrument-alerts",
    new ResourceTemplate("talaria://instruments/{instrumentId}/alerts", {
      list: async () => {
        const instruments = await gateway.listInstruments(ctxFor(), { activeOnly: true });
        return {
          resources: instruments.map((inst) => ({
            uri: `talaria://instruments/${inst.instrumentId}/alerts`,
            name: `${inst.instrumentId} Alerts`,
            description: `3-source AlertRules for ${inst.instrumentId}`,
            mimeType: "application/json",
          })),
        };
      },
    }),
    {
      title: "Instrument 3-Source Alerts",
      description: "Active and paused HUMAN/SCRIPT/AI AlertRules for a specific instrument.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const instrumentId = decodeVar(variables.instrumentId);
      const rules = await gateway.listAlertRules(ctxFor(), instrumentId);
      return jsonResource(uri, rules);
    },
  );

  server.registerResource(
    "snapshot-detail",
    new ResourceTemplate("talaria://snapshots/{snapshotId}", {
      list: async () => {
        const snapshots = await gateway.listSnapshots(ctxFor(), { limit: 20 });
        return {
          resources: snapshots.map((snap) => ({
            uri: `talaria://snapshots/${snap.snapshotId}`,
            name: `Snapshot ${snap.snapshotId}`,
            description: `${snap.instrumentId} (${snap.timeframe}) @ ${new Date(snap.cutoffTs).toISOString()} [${snap.reason}]`,
            mimeType: "application/json",
          })),
        };
      },
    }),
    {
      title: "Evidence Snapshot Detail",
      description: "Immutable Point-in-Time EvidenceSnapshot payload by snapshotId.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const snapshotId = decodeVar(variables.snapshotId);
      const snapshot = await gateway.getSnapshot(ctxFor(), snapshotId);
      if (!snapshot) {
        throw new McpError(ErrorCode.InvalidParams, `EvidenceSnapshot not found: ${snapshotId}`);
      }
      return jsonResource(uri, snapshot);
    },
  );

  server.registerResource(
    "download-job-detail",
    new ResourceTemplate("talaria://downloads/{jobId}", {
      list: async () => {
        const jobs = await gateway.listDownloadJobs(ctxFor());
        return {
          resources: jobs.slice(0, 20).map((job) => ({
            uri: `talaria://downloads/${job.jobId}`,
            name: `Download ${job.jobId}`,
            description: `${job.instrumentId} (${job.rangePreset}, ${job.state}, source=${job.source ?? "HUMAN"})`,
            mimeType: "application/json",
          })),
        };
      },
    }),
    {
      title: "Download Job Detail",
      description: "DownloadJob progress, coverage bounds, and source status by jobId.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const jobId = decodeVar(variables.jobId);
      try {
        const job = await gateway.getDownloadJob(ctxFor(), jobId);
        return jsonResource(uri, job);
      } catch (err) {
        throw new McpError(
          ErrorCode.InvalidParams,
          err instanceof Error ? err.message : `Download job not found: ${jobId}`,
        );
      }
    },
  );

  server.registerResource(
    "wakeup-detail",
    new ResourceTemplate("talaria://wakeups/{wakeupId}", {
      list: async () => {
        const wakeups = await gateway.listWakeupEvents(ctxFor(), { limit: 20 });
        return {
          resources: wakeups.map((w) => ({
            uri: `talaria://wakeups/${w.wakeupId}`,
            name: `Wakeup ${w.wakeupId}`,
            description: `${w.source} ${w.instrumentId} (${w.timeframe}, ${w.analysisMode}, ${w.status})`,
            mimeType: "application/json",
          })),
        };
      },
    }),
    {
      title: "Wakeup Event Detail",
      description: "WakeupEvent details including anchor, snapshotId, analysisMode, and status.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const wakeupId = decodeVar(variables.wakeupId);
      try {
        const wakeup = await gateway.getWakeupEvent(ctxFor(), wakeupId);
        return jsonResource(uri, wakeup);
      } catch (err) {
        throw new McpError(
          ErrorCode.InvalidParams,
          err instanceof Error ? err.message : `WakeupEvent not found: ${wakeupId}`,
        );
      }
    },
  );

  server.registerResource(
    "conclusion-detail",
    new ResourceTemplate("talaria://conclusions/{conclusionId}", {
      list: async () => {
        const page = await gateway.listAnalysisConclusions(ctxFor(), { limit: 20 });
        return {
          resources: page.items.map((item) => ({
            uri: `talaria://conclusions/${item.conclusionId}`,
            name: `Conclusion ${item.conclusionId}`,
            description: `${item.source} [${item.scopeKind}/${item.verdict}] ${item.title}`,
            mimeType: "application/json",
          })),
        };
      },
    }),
    {
      title: "Analysis Conclusion Detail",
      description: "Immutable AnalysisConclusion record by conclusionId.",
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const conclusionId = decodeVar(variables.conclusionId);
      try {
        const found = await gateway.getAnalysisConclusion(ctxFor(), conclusionId);
        return jsonResource(uri, found);
      } catch (err) {
        throw new McpError(
          ErrorCode.InvalidParams,
          err instanceof Error ? err.message : `AnalysisConclusion not found: ${conclusionId}`,
        );
      }
    },
  );

  // 3. Resource subscriptions (resources/subscribe & resources/unsubscribe)
  server.server.setRequestHandler(SubscribeRequestSchema, async (request) => {
    const uri = request.params.uri;
    if (!uri.startsWith("talaria://")) {
      throw new McpError(ErrorCode.InvalidParams, `Unsupported resource URI scheme: ${uri}`);
    }
    subscribedUris.add(uri);
    return {};
  });

  server.server.setRequestHandler(UnsubscribeRequestSchema, async (request) => {
    subscribedUris.delete(request.params.uri);
    return {};
  });

  const unsubscribeStream = gateway.eventStream.subscribe((event) => {
    if (subscribedUris.size === 0 || !server.isConnected()) {
      return;
    }
    const uris = affectedResourceUrisForEvent(event);
    for (const uri of uris) {
      if (subscribedUris.has(uri)) {
        void server.server.sendResourceUpdated({ uri }).catch(() => {});
      }
    }
  });

  const prevOnClose = server.server.onclose;
  server.server.onclose = () => {
    unsubscribeStream();
    subscribedUris.clear();
    prevOnClose?.();
  };

  // 4. Standard MCP Prompts
  server.registerPrompt(
    "analyze_wakeup_context",
    {
      title: "Analyze Wakeup Context",
      description:
        "Guide an external AI agent through single-call aggregated context analysis for a WakeupEvent while respecting LIVE vs BACKTEST lookahead rules.",
      argsSchema: {
        wakeupId: z.string().min(1).optional(),
        focusQuestion: z.string().optional(),
      },
    },
    async (args) => {
      const targetLine = args.wakeupId
        ? `First call get_system_health() to verify system trading mode and data/feed health (do not propose new entries if degraded/unhealthy/gaps). Target wakeupId: ${args.wakeupId}. Call get_aggregated_context({ wakeupId: "${args.wakeupId}" }); call update_wakeup_status({ wakeupId: "${args.wakeupId}", status: "READ_BY_AGENT" }) only if wakeup.status is still WAITING_AGENT.`
        : `First call get_system_health() to verify system trading mode and data/feed health (do not propose new entries if degraded/unhealthy/gaps), then call get_active_wakeup_focus({ markRead: true }) (or read resource talaria://focus/active) to inspect the active wakeupId, and call get_aggregated_context({ wakeupId }).`;
      const questionLine = args.focusQuestion
        ? `Trader question: ${args.focusQuestion}`
        : "Summarize price action, plugin indicators/structures, 3-source overlays/alerts, and derivatives posture.";
      return {
        description: "Analyze a Talaria WakeupEvent context cleanly in 1-2 round trips.",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                targetLine,
                questionLine,
                "Rules:",
                "1. Respect analysisMode: in BACKTEST mode, never attempt to read past wakeup.cutoffTs (historical lookback prior to cutoffTs is always permitted).",
                "2. If coverage.status is MISSING or PARTIAL and you need deeper history, inspect coverage.missingRanges / list_venue_capabilities and call enqueue_download_job if needed.",
                "3. Anchor any AI findings with upsert_chart_overlay, publish_briefing (single instrument + snapshotId), or record_analysis_conclusion (including stand_aside or multi-instrument conclusions) with source='AI'. Never mutate HUMAN or SCRIPT items.",
                "4. Finish by calling update_wakeup_status({ wakeupId, status: 'COMPLETED', resultSummary, conclusionId }) — resultSummary or conclusionId is required so conclusions are never lost.",
              ].join("\n"),
            },
          },
        ],
      };
    },
  );

  server.registerPrompt(
    "review_alert_trigger",
    {
      title: "Review Alert Trigger",
      description:
        "Review a triggered AlertRule or SCRIPT WakeupEvent using its frozen EvidenceSnapshot and aggregated context.",
      argsSchema: {
        wakeupId: z.string().min(1).optional(),
        alertId: z.string().min(1).optional(),
        instrumentId: z.string().min(1).optional(),
      },
    },
    async (args) => {
      const refs = [
        args.wakeupId ? `wakeupId=${args.wakeupId}` : null,
        args.alertId ? `alertId=${args.alertId}` : null,
        args.instrumentId ? `instrumentId=${args.instrumentId}` : null,
      ]
        .filter(Boolean)
        .join(", ");
      return {
        description: "Verify a triggered alert condition and determine follow-up annotations.",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Review the alert trigger${refs ? ` (${refs})` : ""}.`,
                "Steps:",
                "1. First call get_system_health() to verify system trading mode and data/feed health (do not propose new entries if degraded/unhealthy/gaps).",
                "2. Fetch get_aggregated_context (by wakeupId or instrumentId/timeframe) and inspect recentAlertTriggers, plugin signals, and derivativesSummary. If a wakeupId is present and wakeup.status is still WAITING_AGENT, call update_wakeup_status({ wakeupId, status: 'READ_BY_AGENT' }) (skip if already READ_BY_AGENT or COMPLETED).",
                "3. Check list_alerts across HUMAN/SCRIPT/AI sources to verify whether the condition aligns with active key levels or structures.",
                "4. Record your verification conclusion via publish_briefing or record_analysis_conclusion (even if standing aside) and optionally create a follow-up AI AlertRule (upsert_alert), then mark the wakeup COMPLETED with a non-empty resultSummary or conclusionId.",
              ].join("\n"),
            },
          },
        ],
      };
    },
  );

  server.registerPrompt(
    "screen_market_opportunities",
    {
      title: "Screen Market Opportunities",
      description:
        "Run a single-call multi-instrument screener scan across archived, pinned, or watchlist instruments.",
      argsSchema: {
        pool: z.enum(["archived", "pinned", "watchlist", "all"]).optional(),
        timeframe: z.string().optional(),
        criteria: z.string().optional(),
      },
    },
    async (args) => {
      return {
        description: "Batch-screen candidate instruments in one call and inspect top hits.",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Screen candidate instruments (pool=${args.pool ?? "all"}, timeframe=${args.timeframe ?? "1h"}).`,
                args.criteria ? `Screening goal: ${args.criteria}` : "",
                "Steps:",
                "1. Call screen_instruments with the target pool, timeframe, and plugin signal/structure/derivative filters.",
                "2. Note any coverageGaps reported for instruments lacking local bars.",
                "3. For top ranked matches, call get_aggregated_context to verify structure confluence and optionally sync candidates into an AI watchlist via update_watchlist.",
                "4. Record the cross-market screening conclusion via record_analysis_conclusion({ scopeKind: 'market_wide' | 'multi_instrument', verdict, instrumentIds, title, summary, keyFindings }) so the screening result is preserved even when no trade is proposed.",
              ]
                .filter(Boolean)
                .join("\n"),
            },
          },
        ],
      };
    },
  );

  server.registerPrompt(
    "backfill_and_audit_coverage",
    {
      title: "Backfill and Audit Local Coverage",
      description:
        "Inspect local dataset coverage gaps against VenueDataCapability limits and enqueue bounded AI DownloadJobs when needed.",
      argsSchema: {
        instrumentId: z.string().min(1),
        timeframe: z.string().optional(),
        lookbackDays: z.string().optional(),
      },
    },
    async (args) => {
      return {
        description: "Audit local historical coverage and enqueue bounded AI DownloadJobs.",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: [
                `Audit coverage for ${args.instrumentId} (timeframe=${args.timeframe ?? "1h"}, lookbackDays=${args.lookbackDays ?? "30"}).`,
                "Steps:",
                "1. Call list_venue_capabilities for the instrument's venue to confirm supported timeframes, derivative granularities, and lookback bounds.",
                "2. Call list_local_datasets and query_market_data to inspect local coverage and explicit missingRanges.",
                "3. If history is missing within venue capability bounds, call enqueue_download_job (AI-initiated, user-cancelable in DataDownloadsModal) and monitor via list_download_jobs / get_download_job or talaria://downloads.",
                "4. Record your coverage audit conclusion via record_analysis_conclusion({ scopeKind: 'research' | 'single_instrument', verdict: 'review', instrumentIds: [instrumentId], title, summary, keyFindings }).",
              ].join("\n"),
            },
          },
        ],
      };
    },
  );
}
