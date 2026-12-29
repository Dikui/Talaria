import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { WebSocket, WebSocketServer } from "ws";
import {
  AlertRuleStatusSchema,
  AnalysisConclusionExportFormatSchema,
  AnalysisConclusionScopeKindSchema,
  AnalysisConclusionVerdictSchema,
  AnalysisModeSchema,
  AnomalyCategorySchema,
  AnomalySeveritySchema,
  AnomalySourceLayerSchema,
  AnomalyStatusSchema,
  AuditDecisionSchema,
  AuditPrincipalSchema,
  ChartOverlayKindSchema,
  ContractTypeSchema,
  OutputSourceSchema,
  PrincipalSchema,
  ProposalDraftStatusSchema,
  SnapshotReasonSchema,
  TimeframeSchema,
  WakeupSourceSchema,
  WakeupStatusSchema,
  WatchlistAlertTargetKindSchema,
  type AlertRuleStatus,
  type AgentReplayDecisionInput,
  type AgentReplayRequest,
  type AnalysisConclusionExportFormat,
  type AnalysisConclusionListFilter,
  type AnalysisConclusionScopeKind,
  type AnalysisConclusionVerdict,
  type AnalysisMode,
  type AnomalyCategory,
  type AnomalySeverity,
  type AnomalySourceLayer,
  type AnomalyStatus,
  type AuditDecision,
  type AuditPrincipal,
  type BacktestRequest,
  type ChartOverlayKind,
  type ContractType,
  type CreateDownloadJobInput,
  type ExecutionIntervention,
  type FreezeEvidenceSnapshotOptions,
  type InstanceParamsMap,
  type OutputSource,
  type PluginInstanceDescriptor,
  type Principal,
  type ProposalDraftStatus,
  type RecordAnalysisConclusionInput,
  type ResearchScanJobRequest,
  type SetWebhookConfigInput,
  type SizingPreviewRequest,
  type SnapshotPluginContextEntry,
  type SnapshotReason,
  type SubAccountConfig,
  type UpdateScannerConfigInput,
  type SyncLocalDatasetsInput,
  type SystemTradingMode,
  type TestNotificationReceiverInput,
  type Timeframe,
  type TriggerWakeupInput,
  type UpdateDesktopNotificationConfigInput,
  type UpdateWakeupStatusInput,
  type UpsertNotificationReceiverInput,
  type WakeupSource,
  type WakeupStatus,
  type WatchlistAlertTargetKind,
} from "@talaria/types";
import { createMcpServer } from "./mcp-server.js";
import {
  GatewayError,
  type AiOverlayPatchInput,
  type GatewayCallerContext,
  type GatewayHistoricalScanRequest,
  type GetAggregatedContextInput,
  type PatchAlertRuleInput,
  type PatchWatchlistAlertRuleInput,
  type PatchWatchlistInput,
  type PermissionGateway,
  type PublishBriefingInput,
  type QueryMarketDataInput,
  type ReviewDraftInput,
  type ScreenInstrumentsInput,
  type SubmitDraftInput,
  type UpsertWatchlistInput,
} from "./permission-gateway.js";

export type GatewayServerMode = "live" | "demo";

/** External HTTP/WS principals issued bearer tokens; `RESEARCH_SCRIPT` is internal-only (ADR-0009). */
export type ExternalPrincipal = Exclude<Principal, "RESEARCH_SCRIPT">;

export interface ServiceDescriptor {
  readonly pid: number;
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly mcpUrl: string;
  readonly startedTs: number;
  readonly mode?: GatewayServerMode;
  readonly tokens: Readonly<Record<ExternalPrincipal, string>>;
}

export interface ExternalAgentClientSummary {
  readonly kind: "mcp" | "ws";
  readonly sessionId: string;
  readonly actorId: string;
  readonly reportedActor?: string;
  readonly connectedTs: number;
  readonly lastActiveTs: number;
}

export interface ExternalAgentActivitySummary {
  readonly status: "online" | "idle";
  readonly activeMcpClients: number;
  readonly activeWsClients: number;
  readonly activeClientCount: number;
  readonly latestActiveTs: number | null;
  readonly latestActor: string | null;
  readonly clients: readonly ExternalAgentClientSummary[];
}

export interface ExternalAgentConnectionInfo {
  readonly daemonStatus: "running";
  readonly mode: GatewayServerMode;
  readonly tradingMode: string;
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly mcpUrl: string;
  readonly externalAgentToken: string;
  readonly rotatedTs: number;
  readonly persistedCredential: boolean;
  readonly activity: ExternalAgentActivitySummary;
}

export interface GatewayServerOptions {
  readonly gateway: PermissionGateway;
  readonly dataDir?: string;
  readonly port?: number;
  readonly mode?: GatewayServerMode;
  readonly maxBodyBytes?: number;
  readonly now?: () => number;
  readonly mcpSessionIdleTtlMs?: number;
  readonly mcpSessionSweepIntervalMs?: number;
  readonly maxMcpSessions?: number;
}

class HttpValidationError extends GatewayError {
  constructor(code: string, statusCode: number, message: string) {
    super(code, statusCode, message);
    this.name = "HttpValidationError";
  }
}

interface McpHttpSession {
  readonly sessionId: string;
  readonly actorId: string;
  readonly reportedActor?: string;
  readonly replaySandboxSessionId?: string;
  readonly connectedTs: number;
  lastActiveTs: number;
  readonly transport: StreamableHTTPServerTransport;
  readonly close: () => Promise<void>;
}

interface WsClientEntry {
  readonly sessionId: string;
  readonly principal: Principal;
  readonly actorId: string;
  readonly reportedActor?: string;
  readonly connectedTs: number;
  lastActiveTs: number;
  readonly ws: WebSocket;
  readonly unsubscribe: () => void;
}

interface PersistedExternalAgentCredential {
  readonly token: string;
  readonly createdTs: number;
  readonly rotatedTs: number;
}

export const DEFAULT_GATEWAY_PORT = 47821;
export const GATEWAY_PORT_ENV_VAR = "TALARIA_GATEWAY_PORT";

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_MCP_SESSION_IDLE_TTL_MS = 12 * 60 * 60_000;
const DEFAULT_MCP_SESSION_SWEEP_INTERVAL_MS = 60_000;
const DEFAULT_MAX_MCP_SESSIONS = 64;
const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i;
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** Resolves the configured loopback port (explicit option > TALARIA_GATEWAY_PORT env > 47821). */
export function resolveGatewayPort(explicitPort?: number): number {
  if (explicitPort !== undefined) {
    if (!Number.isInteger(explicitPort) || explicitPort < 0 || explicitPort > 65535) {
      throw new Error(
        `Invalid gateway port: ${String(explicitPort)}; expected integer between 0 and 65535`,
      );
    }
    return explicitPort;
  }
  const rawEnv = process.env[GATEWAY_PORT_ENV_VAR]?.trim();
  if (rawEnv && rawEnv.length > 0) {
    const parsed = Number(rawEnv);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
      throw new Error(
        `Invalid ${GATEWAY_PORT_ENV_VAR}="${rawEnv}"; expected integer between 0 and 65535`,
      );
    }
    return parsed;
  }
  return DEFAULT_GATEWAY_PORT;
}

function readSingleHeader(value: string | string[] | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) {
    return value.length === 1 ? value[0] : undefined;
  }
  return value;
}

const BENIGN_STATELESS_MCP_PROBE_METHODS = new Set<string>(["server/discover"]);

function describeMcpBodyMethod(body: unknown): string | null {
  if (Array.isArray(body)) {
    const methods: string[] = [];
    for (const item of body) {
      if (
        item &&
        typeof item === "object" &&
        "method" in item &&
        typeof (item as { method?: unknown }).method === "string"
      ) {
        const trimmed = (item as { method: string }).method.trim();
        if (trimmed.length > 0 && !methods.includes(trimmed)) {
          methods.push(trimmed);
          if (methods.length >= 5) break;
        }
      }
    }
    return methods.length > 0 ? `batch:[${methods.join(",")}]` : null;
  }
  if (
    body &&
    typeof body === "object" &&
    "method" in body &&
    typeof (body as { method?: unknown }).method === "string"
  ) {
    const trimmed = (body as { method: string }).method.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  return null;
}

/** Validates Host header against strict loopback hostnames to block DNS-rebinding probes. */
export function isAllowedLoopbackHost(hostHeader: string | string[] | undefined): boolean {
  const single = readSingleHeader(hostHeader)?.trim();
  if (!single) return false;
  const match = LOOPBACK_HOST_RE.exec(single);
  if (!match) return false;
  if (match[1] !== undefined) {
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return false;
    }
  }
  return true;
}

/**
 * Validates Origin header against explicit loopback HTTP(S) origins.
 * Rejects `"null"`, non-loopback domains, non-HTTP schemes, userinfo, and path suffixes.
 */
export function isAllowedLoopbackOrigin(origin: string): boolean {
  if (!origin || origin === "null") return false;
  try {
    const parsed = new URL(origin);
    if (parsed.origin !== origin) return false;
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username !== "" || parsed.password !== "") return false;
    if (!LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())) return false;
    if (parsed.port) {
      const port = Number(parsed.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
    }
    return true;
  } catch {
    return false;
  }
}

type OriginValidationResult =
  | { readonly ok: true; readonly allowedOrigin?: string }
  | { readonly ok: false; readonly statusCode: 403; readonly code: string; readonly error: string };

function validateRequestOriginAndHost(req: IncomingMessage): OriginValidationResult {
  if (!isAllowedLoopbackHost(req.headers.host)) {
    return {
      ok: false,
      statusCode: 403,
      code: "FORBIDDEN_HOST",
      error: "Host header rejected: only loopback hosts (127.0.0.1, localhost, [::1]) are permitted",
    };
  }

  const rawOrigin = req.headers.origin;
  if (rawOrigin !== undefined) {
    const singleOrigin = readSingleHeader(rawOrigin);
    if (singleOrigin === undefined || !isAllowedLoopbackOrigin(singleOrigin)) {
      return {
        ok: false,
        statusCode: 403,
        code: "FORBIDDEN_ORIGIN",
        error: `Cross-origin request rejected for origin: ${String(rawOrigin)}`,
      };
    }
    if (req.headers["sec-fetch-site"] !== undefined) {
      const singleSite = readSingleHeader(req.headers["sec-fetch-site"])?.trim();
      if (!singleSite) {
        return {
          ok: false,
          statusCode: 403,
          code: "FORBIDDEN_ORIGIN",
          error: "Ambiguous Sec-Fetch-Site header rejected",
        };
      }
    }
    return { ok: true, allowedOrigin: singleOrigin };
  }

  const rawSecFetchSite = req.headers["sec-fetch-site"];
  if (rawSecFetchSite !== undefined) {
    const singleSite = readSingleHeader(rawSecFetchSite)?.trim().toLowerCase();
    if (
      !singleSite ||
      (singleSite !== "same-origin" && singleSite !== "same-site" && singleSite !== "none")
    ) {
      return {
        ok: false,
        statusCode: 403,
        code: "FORBIDDEN_ORIGIN",
        error: `Cross-site browser request rejected (Sec-Fetch-Site: ${String(rawSecFetchSite)})`,
      };
    }
  }

  return { ok: true };
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(json);
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new HttpValidationError("PAYLOAD_TOO_LARGE", 413, `Request body exceeded ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    return {};
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpValidationError("BAD_REQUEST", 400, "Invalid JSON request body");
  }
}

async function readJsonObject(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const parsed = await readJsonBody(req, maxBytes);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpValidationError("BAD_REQUEST", 400, "Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function decodePathParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpValidationError("BAD_REQUEST", 400, "Malformed URL path encoding");
  }
}

function parseRequiredStringParam(url: URL, name: string): string {
  const value = url.searchParams.get(name);
  if (!value || value.trim().length === 0) {
    throw new HttpValidationError("BAD_REQUEST", 400, `Query parameter '${name}' is required`);
  }
  return value;
}

function parseOptionalPositiveInt(raw: string | null, name: string): number | undefined {
  const value = parseOptionalInt(raw, name);
  if (value !== undefined && value < 1) {
    throw new HttpValidationError("BAD_REQUEST", 400, `Query parameter '${name}' must be >= 1`);
  }
  return value;
}

function parseOptionalNonEmptyString(raw: string | null): string | undefined {
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseOptionalInt(raw: string | null, name: string): number | undefined {
  if (raw === null || raw === "") return undefined;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) {
    throw new HttpValidationError("BAD_REQUEST", 400, `Query parameter '${name}' must be an integer`);
  }
  return parsed;
}

function parseOptionalEnum<T extends string>(
  raw: string | null,
  name: string,
  schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } },
): T | undefined {
  if (raw === null || raw === "") return undefined;
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new HttpValidationError("BAD_REQUEST", 400, `Invalid query parameter '${name}': ${raw}`);
  }
  return parsed.data;
}

function parseOptionalTimeframe(raw: string | null): Timeframe | undefined {
  return parseOptionalEnum(raw, "timeframe", TimeframeSchema);
}

function parseConclusionsFilterFromUrl(url: URL): AnalysisConclusionListFilter {
  const instrumentId = parseOptionalNonEmptyString(url.searchParams.get("instrumentId"));
  const source = parseOptionalEnum<OutputSource>(
    url.searchParams.get("source"),
    "source",
    OutputSourceSchema,
  );
  const principal = parseOptionalEnum<Principal>(
    url.searchParams.get("principal"),
    "principal",
    PrincipalSchema,
  );
  const scopeKind = parseOptionalEnum<AnalysisConclusionScopeKind>(
    url.searchParams.get("scopeKind"),
    "scopeKind",
    AnalysisConclusionScopeKindSchema,
  );
  const verdict = parseOptionalEnum<AnalysisConclusionVerdict>(
    url.searchParams.get("verdict"),
    "verdict",
    AnalysisConclusionVerdictSchema,
  );
  const analysisMode = parseOptionalEnum<AnalysisMode>(
    url.searchParams.get("analysisMode"),
    "analysisMode",
    AnalysisModeSchema,
  );
  const wakeupId = parseOptionalNonEmptyString(url.searchParams.get("wakeupId"));
  const snapshotId = parseOptionalNonEmptyString(url.searchParams.get("snapshotId"));
  const draftId = parseOptionalNonEmptyString(url.searchParams.get("draftId"));
  const roundId = parseOptionalNonEmptyString(url.searchParams.get("roundId"));
  const replaySessionId = parseOptionalNonEmptyString(url.searchParams.get("replaySessionId"));
  const fromTs = parseOptionalInt(url.searchParams.get("fromTs"), "fromTs");
  const toTs = parseOptionalInt(url.searchParams.get("toTs"), "toTs");
  const maxCutoffTs = parseOptionalInt(url.searchParams.get("maxCutoffTs"), "maxCutoffTs");
  const search = parseOptionalNonEmptyString(url.searchParams.get("search"));
  const beforeSeq = parseOptionalPositiveInt(url.searchParams.get("beforeSeq"), "beforeSeq");
  const limit = parseOptionalPositiveInt(url.searchParams.get("limit"), "limit");

  return {
    ...(instrumentId !== undefined ? { instrumentId } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(principal !== undefined ? { principal } : {}),
    ...(scopeKind !== undefined ? { scopeKind } : {}),
    ...(verdict !== undefined ? { verdict } : {}),
    ...(analysisMode !== undefined ? { analysisMode } : {}),
    ...(wakeupId !== undefined ? { wakeupId } : {}),
    ...(snapshotId !== undefined ? { snapshotId } : {}),
    ...(draftId !== undefined ? { draftId } : {}),
    ...(roundId !== undefined ? { roundId } : {}),
    ...(replaySessionId !== undefined ? { replaySessionId } : {}),
    ...(fromTs !== undefined ? { fromTs } : {}),
    ...(toTs !== undefined ? { toTs } : {}),
    ...(maxCutoffTs !== undefined ? { maxCutoffTs } : {}),
    ...(search !== undefined ? { search } : {}),
    ...(beforeSeq !== undefined ? { beforeSeq } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

function parseRequiredTimeframe(raw: string | null): Timeframe {
  const tf = parseOptionalTimeframe(raw);
  if (!tf) {
    throw new HttpValidationError("BAD_REQUEST", 400, "Query parameter 'timeframe' is required");
  }
  return tf;
}

function parseListParam<T extends string>(
  raw: string | null,
  name: string,
  schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } },
): readonly T[] | undefined {
  if (!raw) return undefined;
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (items.length === 0) return undefined;
  const validated: T[] = [];
  for (const item of items) {
    const parsed = schema.safeParse(item);
    if (!parsed.success) {
      throw new HttpValidationError("BAD_REQUEST", 400, `Invalid value '${item}' in '${name}'`);
    }
    validated.push(parsed.data);
  }
  return validated;
}

/**
 * Loopback `127.0.0.1` HTTP, WebSocket (`/ws/events`), and StreamableHTTP MCP (`/mcp`) server
 * fronting PermissionGateway.
 */
export class GatewayServer {
  private readonly gateway: PermissionGateway;
  private readonly dataDir: string | undefined;
  private readonly requestedPort: number;
  private readonly mode: GatewayServerMode;
  private readonly maxBodyBytes: number;
  private readonly now: () => number;
  private readonly mcpSessionIdleTtlMs: number;
  private readonly mcpSessionSweepIntervalMs: number;
  private readonly maxMcpSessions: number;

  private readonly tokens: Record<ExternalPrincipal, string>;
  private readonly descriptorPath: string | null;
  private readonly credentialPath: string | null;
  private readonly mcpSessions = new Map<string, McpHttpSession>();
  private readonly wsClients = new Set<WsClientEntry>();

  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private mcpSweepTimer: ReturnType<typeof setInterval> | null = null;
  private descriptor: ServiceDescriptor | null = null;
  private externalAgentCreatedTs: number;
  private externalAgentRotatedTs: number;
  private latestExternalActiveTs: number | null = null;
  private latestExternalActor: string | null = null;

  constructor(options: GatewayServerOptions) {
    this.gateway = options.gateway;
    this.dataDir = options.dataDir;
    this.requestedPort = resolveGatewayPort(options.port);
    this.mode = options.mode ?? "live";
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.now = options.now ?? (() => Date.now());
    this.mcpSessionIdleTtlMs = Math.max(
      1_000,
      options.mcpSessionIdleTtlMs ?? DEFAULT_MCP_SESSION_IDLE_TTL_MS,
    );
    this.mcpSessionSweepIntervalMs = Math.max(
      500,
      options.mcpSessionSweepIntervalMs ?? DEFAULT_MCP_SESSION_SWEEP_INTERVAL_MS,
    );
    this.maxMcpSessions = Math.max(1, Math.trunc(options.maxMcpSessions ?? DEFAULT_MAX_MCP_SESSIONS));
    this.descriptorPath = this.dataDir
      ? path.join(this.dataDir, "runtime", "service-descriptor.json")
      : null;
    this.credentialPath = this.dataDir
      ? path.join(this.dataDir, "credentials", "external-agent.json")
      : null;
    const persistedCred = this.loadOrInitExternalAgentCredential();
    this.externalAgentCreatedTs = persistedCred.createdTs;
    this.externalAgentRotatedTs = persistedCred.rotatedTs;
    this.tokens = {
      HUMAN: randomBytes(24).toString("hex"),
      EXTERNAL_AGENT: persistedCred.token,
    };
  }

  private loadOrInitExternalAgentCredential(): PersistedExternalAgentCredential {
    if (!this.credentialPath) {
      const ts = this.now();
      return {
        token: randomBytes(24).toString("hex"),
        createdTs: ts,
        rotatedTs: ts,
      };
    }

    if (existsSync(this.credentialPath)) {
      let parsed: Partial<PersistedExternalAgentCredential>;
      try {
        parsed = JSON.parse(readFileSync(this.credentialPath, "utf8")) as Partial<PersistedExternalAgentCredential>;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Failed to read persisted EXTERNAL_AGENT credential at "${this.credentialPath}": ${msg}. Remove the corrupted file or rotate credentials to regenerate.`,
        );
      }
      if (typeof parsed.token !== "string" || parsed.token.trim().length < 16) {
        throw new Error(
          `Invalid persisted EXTERNAL_AGENT credential at "${this.credentialPath}": missing valid token. Remove the corrupted file or rotate credentials to regenerate.`,
        );
      }
      chmodSync(this.credentialPath, 0o600);
      const ts = this.now();
      return {
        token: parsed.token.trim(),
        createdTs: typeof parsed.createdTs === "number" ? parsed.createdTs : ts,
        rotatedTs: typeof parsed.rotatedTs === "number" ? parsed.rotatedTs : ts,
      };
    }

    const ts = this.now();
    const initial: PersistedExternalAgentCredential = {
      token: randomBytes(24).toString("hex"),
      createdTs: ts,
      rotatedTs: ts,
    };
    this.writeExternalAgentCredential(initial);
    return initial;
  }

  private writeExternalAgentCredential(cred: PersistedExternalAgentCredential): void {
    if (!this.credentialPath) return;
    mkdirSync(path.dirname(this.credentialPath), { recursive: true, mode: 0o700 });
    writeFileSync(this.credentialPath, `${JSON.stringify(cred, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    chmodSync(this.credentialPath, 0o600);
  }

  private writeServiceDescriptorFile(descriptor: ServiceDescriptor): void {
    if (!this.descriptorPath) return;
    mkdirSync(path.dirname(this.descriptorPath), { recursive: true });
    writeFileSync(this.descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    chmodSync(this.descriptorPath, 0o600);
  }

  private recordExternalActivity(actor: string, ts = this.now()): void {
    this.latestExternalActiveTs = ts;
    this.latestExternalActor = actor;
  }

  getDescriptor(): ServiceDescriptor | null {
    return this.descriptor;
  }

  /** Returns a read-only summary of connected external MCP/WS clients and latest activity. */
  getExternalAgentActivity(): ExternalAgentActivitySummary {
    const clients: ExternalAgentClientSummary[] = [];
    for (const session of this.mcpSessions.values()) {
      clients.push({
        kind: "mcp",
        sessionId: session.sessionId,
        actorId: session.actorId,
        ...(session.reportedActor !== undefined ? { reportedActor: session.reportedActor } : {}),
        connectedTs: session.connectedTs,
        lastActiveTs: session.lastActiveTs,
      });
    }
    let activeWsClients = 0;
    for (const entry of this.wsClients) {
      if (entry.principal !== "EXTERNAL_AGENT") continue;
      if (entry.ws.readyState !== WebSocket.OPEN) continue;
      activeWsClients += 1;
      clients.push({
        kind: "ws",
        sessionId: entry.sessionId,
        actorId: entry.actorId,
        ...(entry.reportedActor !== undefined ? { reportedActor: entry.reportedActor } : {}),
        connectedTs: entry.connectedTs,
        lastActiveTs: entry.lastActiveTs,
      });
    }
    clients.sort((a, b) => b.lastActiveTs - a.lastActiveTs || a.sessionId.localeCompare(b.sessionId));

    let latestActiveTs = this.latestExternalActiveTs;
    let latestActor = this.latestExternalActor;
    if (latestActiveTs === null) {
      const peeked = this.gateway.peekLatestExternalAgentActivity();
      if (peeked) {
        latestActiveTs = peeked.tsUtc;
        latestActor = peeked.actor;
      }
    }

    const activeMcpClients = this.mcpSessions.size;
    const activeClientCount = activeMcpClients + activeWsClients;
    return {
      status: activeClientCount > 0 ? "online" : "idle",
      activeMcpClients,
      activeWsClients,
      activeClientCount,
      latestActiveTs,
      latestActor,
      clients,
    };
  }

  /** Returns HUMAN-facing external AI connection metadata and current activity summary. */
  getExternalAgentConnectionInfo(): ExternalAgentConnectionInfo {
    const port = this.descriptor?.port ?? this.requestedPort;
    const baseUrl = this.descriptor?.baseUrl ?? `http://127.0.0.1:${port}`;
    const wsUrl = this.descriptor?.wsUrl ?? `ws://127.0.0.1:${port}/ws/events`;
    const mcpUrl = this.descriptor?.mcpUrl ?? `http://127.0.0.1:${port}/mcp`;
    return {
      daemonStatus: "running",
      mode: this.mode,
      tradingMode: this.gateway.core.executionSeam.mode,
      host: "127.0.0.1",
      port,
      baseUrl,
      wsUrl,
      mcpUrl,
      externalAgentToken: this.tokens.EXTERNAL_AGENT,
      rotatedTs: this.externalAgentRotatedTs,
      persistedCredential: this.credentialPath !== null,
      activity: this.getExternalAgentActivity(),
    };
  }

  /**
   * Immediately rotates the persisted EXTERNAL_AGENT bearer credential, updates
   * service-descriptor.json, and terminates active EXTERNAL_AGENT MCP/WS sessions.
   */
  rotateExternalAgentToken(): ExternalAgentConnectionInfo {
    const nextToken = randomBytes(24).toString("hex");
    const rotatedTs = this.now();
    this.tokens.EXTERNAL_AGENT = nextToken;
    this.externalAgentRotatedTs = rotatedTs;
    this.writeExternalAgentCredential({
      token: nextToken,
      createdTs: this.externalAgentCreatedTs,
      rotatedTs,
    });

    if (this.descriptor) {
      this.descriptor = {
        ...this.descriptor,
        tokens: { ...this.tokens },
      };
      this.writeServiceDescriptorFile(this.descriptor);
    }

    const sessionsToClose = Array.from(this.mcpSessions.values());
    this.mcpSessions.clear();
    for (const session of sessionsToClose) {
      void session.close().catch(() => {});
    }

    for (const entry of Array.from(this.wsClients)) {
      if (entry.principal === "EXTERNAL_AGENT") {
        entry.unsubscribe();
        entry.ws.close(4001, "Credential rotated");
        this.wsClients.delete(entry);
      }
    }

    return this.getExternalAgentConnectionInfo();
  }

  private authenticateToken(rawToken: string | null | undefined, actorHeader?: string): GatewayCallerContext | null {
    if (!rawToken) return null;
    const entries: Array<[ExternalPrincipal, string]> = [
      ["HUMAN", this.tokens.HUMAN],
      ["EXTERNAL_AGENT", this.tokens.EXTERNAL_AGENT],
    ];
    for (const [principal, expected] of entries) {
      if (constantTimeEquals(rawToken, expected)) {
        const reportedActor =
          actorHeader && actorHeader.trim().length > 0 ? actorHeader.trim() : undefined;
        return {
          principal,
          actorId: principal.toLowerCase(),
          ...(reportedActor !== undefined ? { reportedActor } : {}),
        };
      }
    }
    return null;
  }

  private extractBearerFromHeader(req: IncomingMessage): string | null {
    const header = req.headers.authorization;
    if (!header) return null;
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    return match ? match[1]!.trim() : null;
  }

  private authenticateHttpRequest(req: IncomingMessage, pathname: string): GatewayCallerContext {
    const token = this.extractBearerFromHeader(req);
    const actorHeader =
      typeof req.headers["x-talaria-actor"] === "string"
        ? req.headers["x-talaria-actor"]
        : undefined;
    const ctx = this.authenticateToken(token, actorHeader);
    if (!ctx) {
      const reportedActor =
        actorHeader && actorHeader.trim().length > 0 ? actorHeader.trim() : undefined;
      this.gateway.recordExternalDenial(
        "ANONYMOUS",
        "unauthenticated",
        "http.auth",
        `http:${req.method ?? "GET"}:${pathname}`,
        "Missing or invalid bearer token",
        null,
        reportedActor,
      );
      throw new GatewayError("UNAUTHORIZED", 401, "Missing or invalid bearer token");
    }
    if (ctx.principal === "EXTERNAL_AGENT") {
      this.recordExternalActivity(ctx.reportedActor ?? ctx.actorId);
    }
    return ctx;
  }

  async start(): Promise<ServiceDescriptor> {
    if (this.httpServer) {
      return this.descriptor!;
    }

    const wss = new WebSocketServer({ noServer: true });
    this.wss = wss;

    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    server.on("upgrade", (req, socket, head) => {
      const originCheck = validateRequestOriginAndHost(req);
      if (!originCheck.ok) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }

      let url: URL;
      try {
        url = new URL(req.url ?? "/", "http://127.0.0.1");
      } catch {
        socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
        socket.destroy();
        return;
      }
      if (url.pathname !== "/ws/events") {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }

      const token = this.extractBearerFromHeader(req) ?? url.searchParams.get("token");
      const actorHeader =
        typeof req.headers["x-talaria-actor"] === "string"
          ? req.headers["x-talaria-actor"]
          : undefined;
      const ctx = this.authenticateToken(token, actorHeader);
      if (!ctx) {
        const reportedActor =
          actorHeader && actorHeader.trim().length > 0 ? actorHeader.trim() : undefined;
        this.gateway.recordExternalDenial(
          "ANONYMOUS",
          "unauthenticated",
          "core.read",
          "ws:/ws/events",
          "Missing or invalid WebSocket bearer token",
          null,
          reportedActor,
        );
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }

      try {
        this.gateway.authorizeSocketConnection(ctx, "ws:/ws/events");
      } catch {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        const connectedTs = this.now();
        const unsubscribe = this.gateway.eventStream.subscribe((event) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(event));
          }
        });
        const clientEntry: WsClientEntry = {
          sessionId: `ws-${randomUUID()}`,
          principal: ctx.principal,
          actorId: ctx.actorId,
          ...(ctx.reportedActor !== undefined ? { reportedActor: ctx.reportedActor } : {}),
          connectedTs,
          lastActiveTs: connectedTs,
          ws,
          unsubscribe,
        };
        this.wsClients.add(clientEntry);
        if (ctx.principal === "EXTERNAL_AGENT") {
          this.recordExternalActivity(ctx.reportedActor ?? ctx.actorId, connectedTs);
        }
        const touchExternalWs = () => {
          const ts = this.now();
          clientEntry.lastActiveTs = ts;
          if (ctx.principal === "EXTERNAL_AGENT") {
            this.recordExternalActivity(ctx.reportedActor ?? ctx.actorId, ts);
          }
        };
        ws.on("message", touchExternalWs);
        ws.on("pong", touchExternalWs);
        ws.on("close", () => {
          unsubscribe();
          this.wsClients.delete(clientEntry);
        });
        ws.on("error", () => {
          unsubscribe();
          this.wsClients.delete(clientEntry);
        });
      });
    });

    this.httpServer = server;

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: NodeJS.ErrnoException) => {
          if (err.code === "EADDRINUSE") {
            reject(
              new Error(
                `GatewayServer failed to bind 127.0.0.1:${this.requestedPort}: port is already in use (EADDRINUSE). Stop the existing Talaria process or override the port via --port or ${GATEWAY_PORT_ENV_VAR}.`,
              ),
            );
            return;
          }
          reject(err);
        };
        server.once("error", onError);
        server.listen(this.requestedPort, "127.0.0.1", () => {
          server.off("error", onError);
          resolve();
        });
      });
    } catch (error) {
      this.httpServer = null;
      this.wss = null;
      try {
        wss.close();
      } catch {
        // ignore close error on failed bind
      }
      try {
        server.close();
      } catch {
        // ignore close error on failed bind
      }
      throw error;
    }

    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to resolve bound loopback address");
    }

    const descriptor: ServiceDescriptor = {
      pid: process.pid,
      host: "127.0.0.1",
      port: addr.port,
      baseUrl: `http://127.0.0.1:${addr.port}`,
      wsUrl: `ws://127.0.0.1:${addr.port}/ws/events`,
      mcpUrl: `http://127.0.0.1:${addr.port}/mcp`,
      startedTs: this.now(),
      mode: this.mode,
      tokens: { ...this.tokens },
    };
    this.descriptor = descriptor;
    this.writeServiceDescriptorFile(descriptor);

    if (this.mcpSweepTimer === null) {
      this.mcpSweepTimer = setInterval(() => {
        void this.sweepIdleMcpSessions();
      }, this.mcpSessionSweepIntervalMs);
      this.mcpSweepTimer.unref?.();
    }

    return descriptor;
  }

  /**
   * Closes idle MCP sessions whose `lastActiveTs` has exceeded `mcpSessionIdleTtlMs`.
   */
  async sweepIdleMcpSessions(): Promise<number> {
    const nowTs = this.now();
    const expired: McpHttpSession[] = [];
    for (const [sid, session] of this.mcpSessions) {
      if (nowTs - session.lastActiveTs >= this.mcpSessionIdleTtlMs) {
        this.mcpSessions.delete(sid);
        expired.push(session);
      }
    }
    for (const session of expired) {
      await session.close().catch(() => {});
    }
    return expired.length;
  }

  async stop(): Promise<void> {
    if (this.mcpSweepTimer !== null) {
      clearInterval(this.mcpSweepTimer);
      this.mcpSweepTimer = null;
    }

    for (const entry of this.wsClients) {
      entry.unsubscribe();
      entry.ws.close();
    }
    this.wsClients.clear();

    for (const session of this.mcpSessions.values()) {
      await session.close().catch(() => {});
    }
    this.mcpSessions.clear();

    if (this.wss) {
      await new Promise<void>((resolve) => {
        this.wss!.close(() => resolve());
      });
      this.wss = null;
    }

    if (this.httpServer) {
      await new Promise<void>((resolve) => {
        this.httpServer!.close(() => resolve());
      });
      this.httpServer = null;
    }

    this.descriptor = null;
    if (this.descriptorPath && existsSync(this.descriptorPath)) {
      unlinkSync(this.descriptorPath);
    }
  }

  private async handleMcpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    ctx: GatewayCallerContext,
  ): Promise<void> {
    if (ctx.principal !== "EXTERNAL_AGENT") {
      this.gateway.recordExternalDenial(
        ctx.principal,
        ctx.actorId,
        "mcp.connect",
        "http:/mcp",
        `${ctx.principal} is not permitted to use EXTERNAL_AGENT MCP endpoint`,
        null,
        ctx.reportedActor,
      );
      sendJson(res, 403, { error: "Only EXTERNAL_AGENT may access /mcp", code: "FORBIDDEN" });
      return;
    }

    const sessionIdHeader = req.headers["mcp-session-id"];
    const sessionId = typeof sessionIdHeader === "string" ? sessionIdHeader : undefined;
    const mcpUrlObj = new URL(req.url ?? "/mcp", "http://127.0.0.1");
    const rawQueryValues = mcpUrlObj.searchParams.getAll("replaySessionId");
    const rawSandboxHeader = req.headers["x-talaria-replay-session"];
    const rawHeaderValues = Array.isArray(rawSandboxHeader)
      ? rawSandboxHeader
      : typeof rawSandboxHeader === "string"
        ? [rawSandboxHeader]
        : [];
    const normalizedScopeValues = new Set<string>();
    for (const rawValue of [...rawQueryValues, ...rawHeaderValues]) {
      const trimmed = rawValue.trim();
      if (trimmed.length > 0) {
        normalizedScopeValues.add(trimmed);
      }
    }
    if (normalizedScopeValues.size > 1) {
      this.gateway.recordExternalDenial(
        ctx.principal,
        ctx.actorId,
        "mcp.session",
        `http:${req.method ?? "UNKNOWN"}:/mcp`,
        "Conflicting replaySessionId query and x-talaria-replay-session header values",
        null,
        ctx.reportedActor,
      );
      sendJson(res, 403, {
        error: "Conflicting replaySessionId query and x-talaria-replay-session header",
        code: "SANDBOX_SCOPE_MISMATCH",
      });
      return;
    }
    const replaySandboxSessionId = [...normalizedScopeValues][0];

    const assertHttpSandboxScope = (existing: McpHttpSession): boolean => {
      if (existing.replaySandboxSessionId !== replaySandboxSessionId) {
        this.gateway.recordExternalDenial(
          ctx.principal,
          ctx.actorId,
          "mcp.session",
          `http:${req.method ?? "UNKNOWN"}:/mcp`,
          `MCP session ${existing.sessionId} sandbox scope mismatch (bound=${existing.replaySandboxSessionId ?? "main"}, requested=${replaySandboxSessionId ?? "main"})`,
          null,
          existing.reportedActor ?? ctx.reportedActor,
        );
        sendJson(res, 403, {
          error: "MCP session sandbox scope mismatch",
          code: "SANDBOX_SCOPE_MISMATCH",
        });
        return false;
      }
      return true;
    };

    if (req.method === "POST") {
      const parsedBody = await readJsonBody(req, this.maxBodyBytes);
      const existing = sessionId ? this.mcpSessions.get(sessionId) : undefined;
      if (existing) {
        if (!assertHttpSandboxScope(existing)) {
          return;
        }
        const ts = this.now();
        existing.lastActiveTs = ts;
        this.recordExternalActivity(existing.reportedActor ?? existing.actorId, ts);
        await existing.transport.handleRequest(req, res, parsedBody);
        return;
      }
      if (!sessionId && isInitializeRequest(parsedBody)) {
        const clientInfoName =
          parsedBody &&
          typeof parsedBody === "object" &&
          "params" in parsedBody &&
          parsedBody.params &&
          typeof parsedBody.params === "object" &&
          "clientInfo" in parsedBody.params &&
          parsedBody.params.clientInfo &&
          typeof parsedBody.params.clientInfo === "object" &&
          "name" in parsedBody.params.clientInfo &&
          typeof parsedBody.params.clientInfo.name === "string"
            ? parsedBody.params.clientInfo.name.trim()
            : undefined;
        const resolvedReportedActor =
          ctx.reportedActor ?? (clientInfoName && clientInfoName.length > 0 ? clientInfoName : undefined);
        const generatedSessionId = randomUUID();
        const mcpServer = createMcpServer(this.gateway, {
          actorId: ctx.actorId,
          mcpSessionId: generatedSessionId,
          ...(resolvedReportedActor !== undefined ? { reportedActor: resolvedReportedActor } : {}),
          ...(replaySandboxSessionId ? { replaySandboxSessionId } : {}),
        });
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => generatedSessionId,
          onsessioninitialized: (sid) => {
            const ts = this.now();
            if (this.mcpSessions.size >= this.maxMcpSessions) {
              let oldest: McpHttpSession | null = null;
              for (const candidate of this.mcpSessions.values()) {
                if (!oldest || candidate.lastActiveTs < oldest.lastActiveTs) {
                  oldest = candidate;
                }
              }
              if (oldest) {
                this.mcpSessions.delete(oldest.sessionId);
                void oldest.close().catch(() => {});
              }
            }
            this.mcpSessions.set(sid, {
              sessionId: sid,
              actorId: ctx.actorId,
              ...(resolvedReportedActor !== undefined ? { reportedActor: resolvedReportedActor } : {}),
              ...(replaySandboxSessionId !== undefined ? { replaySandboxSessionId } : {}),
              connectedTs: ts,
              lastActiveTs: ts,
              transport,
              close: async () => {
                await transport.close();
                await mcpServer.close();
              },
            });
            this.recordExternalActivity(resolvedReportedActor ?? ctx.actorId, ts);
          },
          onsessionclosed: (sid) => {
            this.mcpSessions.delete(sid);
          },
        });
        transport.onclose = () => {
          const sid = transport.sessionId;
          if (sid) {
            this.mcpSessions.delete(sid);
          }
        };
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, parsedBody);
        return;
      }

      if (sessionId) {
        sendJson(res, 404, {
          jsonrpc: "2.0",
          error: { code: -32001, message: "MCP session not found" },
          id: null,
        });
        return;
      }

      const bodyMethod = describeMcpBodyMethod(parsedBody);
      if (!bodyMethod || !BENIGN_STATELESS_MCP_PROBE_METHODS.has(bodyMethod)) {
        this.gateway.recordExternalDenial(
          ctx.principal,
          ctx.actorId,
          "mcp.session",
          "http:POST:/mcp",
          bodyMethod
            ? `Bad Request: No valid MCP session ID provided (method=${bodyMethod})`
            : "Bad Request: No valid MCP session ID provided",
          null,
          ctx.reportedActor,
        );
      }
      sendJson(res, 400, {
        jsonrpc: "2.0",
        error: { code: -32000, message: "Bad Request: No valid MCP session ID provided" },
        id: null,
      });
      return;
    }

    if (req.method === "GET" || req.method === "DELETE") {
      if (!sessionId) {
        this.gateway.recordExternalDenial(
          ctx.principal,
          ctx.actorId,
          "mcp.session",
          `http:${req.method}:/mcp`,
          "Missing mcp-session-id header",
          null,
          ctx.reportedActor,
        );
        sendJson(res, 400, { error: "Missing mcp-session-id header", code: "BAD_REQUEST" });
        return;
      }
      const existing = this.mcpSessions.get(sessionId);
      if (!existing) {
        sendJson(res, 404, { error: "MCP session not found", code: "NOT_FOUND" });
        return;
      }
      if (!assertHttpSandboxScope(existing)) {
        return;
      }
      const ts = this.now();
      existing.lastActiveTs = ts;
      this.recordExternalActivity(existing.reportedActor ?? existing.actorId, ts);
      await existing.transport.handleRequest(req, res);
      return;
    }

    this.gateway.recordExternalDenial(
      ctx.principal,
      ctx.actorId,
      "mcp.session",
      `http:${req.method ?? "UNKNOWN"}:/mcp`,
      `Method not allowed on /mcp: ${req.method ?? "UNKNOWN"}`,
      null,
      ctx.reportedActor,
    );
    sendJson(res, 405, { error: "Method not allowed", code: "METHOD_NOT_ALLOWED" });
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    let pathname = "/";
    let ctx: GatewayCallerContext | null = null;

    try {
      const originCheck = validateRequestOriginAndHost(req);
      if (!originCheck.ok) {
        sendJson(res, originCheck.statusCode, {
          error: originCheck.error,
          code: originCheck.code,
        });
        return;
      }

      if (originCheck.allowedOrigin !== undefined) {
        res.setHeader("access-control-allow-origin", originCheck.allowedOrigin);
        res.setHeader("vary", "Origin");
        res.setHeader(
          "access-control-allow-headers",
          "Authorization, Content-Type, Mcp-Session-Id, X-Talaria-Actor",
        );
        res.setHeader("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
      }

      if (method === "OPTIONS") {
        res.statusCode = 204;
        res.end();
        return;
      }

      let url: URL;
      try {
        url = new URL(req.url ?? "/", "http://127.0.0.1");
      } catch {
        throw new HttpValidationError("BAD_REQUEST", 400, "Malformed request URL");
      }
      pathname = url.pathname;

      if (method === "GET" && pathname === "/health") {
        const summary = this.gateway.peekSystemHealthSummary();
        sendJson(res, 200, {
          ok: true,
          mode: this.mode,
          tradingMode: this.gateway.core.executionSeam.mode,
          tsUtc: this.now(),
          status: summary.status,
          updatedTs: summary.updatedTs,
          counts: summary.counts,
          checks: summary.checks,
          affectedInstruments: summary.affectedInstruments,
          summaryNotice: summary.summaryNotice,
        });
        return;
      }

      ctx = this.authenticateHttpRequest(req, pathname);

      if (pathname === "/mcp") {
        await this.handleMcpRequest(req, res, ctx);
        return;
      }

      if (/^\/api\/(?:orders?|trades?)(?:\/|$)/i.test(pathname)) {
        this.gateway.recordExternalDenial(
          ctx.principal,
          ctx.actorId,
          "execution.disabled",
          `http:${method}:${pathname}`,
          "Direct order and trade bypass endpoints are forbidden (ADR-0005/ADR-0012); use ProposalDraft + RiskGuard",
          null,
          ctx.reportedActor,
        );
        sendJson(res, 403, {
          error: "Direct order and trade endpoints are forbidden (ADR-0005/ADR-0012)",
          code: "DIRECT_ORDER_FORBIDDEN",
        });
        return;
      }

      if (method === "GET" && pathname === "/api/venues") {
        const venues = await this.gateway.listVenues(ctx);
        sendJson(res, 200, venues);
        return;
      }

      if (method === "GET" && pathname === "/api/venues/capabilities") {
        const capabilities = await this.gateway.listVenueCapabilities(ctx);
        sendJson(res, 200, capabilities);
        return;
      }

      const venueCapabilityMatch = /^\/api\/venues\/([^/]+)\/capability$/.exec(pathname);
      if (method === "GET" && venueCapabilityMatch) {
        const venue = decodePathParam(venueCapabilityMatch[1]!);
        const capability = await this.gateway.getVenueCapability(ctx, venue);
        sendJson(res, 200, capability);
        return;
      }

      const venueMarketsMatch = /^\/api\/venues\/([^/]+)\/markets$/.exec(pathname);
      if (method === "GET" && venueMarketsMatch) {
        const venue = decodePathParam(venueMarketsMatch[1]!);
        const search = url.searchParams.get("search") ?? undefined;
        const refreshFromExchange = url.searchParams.get("refresh") === "true";
        const contractType = parseOptionalEnum<ContractType>(
          url.searchParams.get("contractType"),
          "contractType",
          ContractTypeSchema,
        );
        const markets = await this.gateway.discoverVenueInstruments(ctx, venue, {
          search,
          refreshFromExchange,
          contractType,
        });
        sendJson(res, 200, markets);
        return;
      }

      if (method === "POST" && pathname === "/api/instruments/select") {
        const body = await readJsonObject(req, this.maxBodyBytes);
        const selected = await this.gateway.selectVenueInstrument(ctx, {
          venue: typeof body.venue === "string" ? body.venue : "",
          instrumentId: typeof body.instrumentId === "string" ? body.instrumentId : "",
        });
        sendJson(res, 200, selected);
        return;
      }

      if (method === "GET" && pathname === "/api/instruments") {
        const venue = url.searchParams.get("venue") ?? undefined;
        const activeOnlyParam = url.searchParams.get("activeOnly");
        const activeOnly = activeOnlyParam === null ? undefined : activeOnlyParam === "true";
        const result = await this.gateway.listInstruments(ctx, { venue, activeOnly });
        sendJson(res, 200, result);
        return;
      }

      if (method === "GET" && pathname === "/api/market-data") {
        const instrumentId = parseRequiredStringParam(url, "instrumentId");
        const timeframe = parseRequiredTimeframe(url.searchParams.get("timeframe"));
        const analysisMode = parseOptionalEnum<AnalysisMode>(
          url.searchParams.get("analysisMode"),
          "analysisMode",
          AnalysisModeSchema,
        );
        const wakeupId = url.searchParams.get("wakeupId") ?? undefined;
        const cutoffTs = parseOptionalInt(url.searchParams.get("cutoffTs"), "cutoffTs");
        const startTs = parseOptionalInt(url.searchParams.get("startTs"), "startTs");
        const endTs = parseOptionalInt(url.searchParams.get("endTs"), "endTs");
        const beforeTs = parseOptionalInt(url.searchParams.get("beforeTs"), "beforeTs");
        const limitBars = parseOptionalPositiveInt(url.searchParams.get("limitBars"), "limitBars");
        const includeDerivativesParam = url.searchParams.get("includeDerivatives");
        const result = await this.gateway.queryMarketData(ctx, {
          instrumentId,
          timeframe,
          ...(analysisMode !== undefined ? { analysisMode } : {}),
          ...(wakeupId !== undefined ? { wakeupId } : {}),
          ...(cutoffTs !== undefined ? { cutoffTs } : {}),
          ...(startTs !== undefined ? { startTs } : {}),
          ...(endTs !== undefined ? { endTs } : {}),
          ...(beforeTs !== undefined ? { beforeTs } : {}),
          ...(limitBars !== undefined ? { limitBars } : {}),
          ...(includeDerivativesParam !== null
            ? { includeDerivatives: includeDerivativesParam !== "false" }
            : {}),
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/market-data/query") {
        const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as QueryMarketDataInput;
        const result = await this.gateway.queryMarketData(ctx, body);
        sendJson(res, 200, result);
        return;
      }

      if (method === "GET" && pathname === "/api/context") {
        const wakeupId = url.searchParams.get("wakeupId") ?? undefined;
        const instrumentId = url.searchParams.get("instrumentId") ?? undefined;
        const timeframe = parseOptionalTimeframe(url.searchParams.get("timeframe"));
        const anchorTs = parseOptionalInt(url.searchParams.get("anchorTs"), "anchorTs");
        const analysisMode = parseOptionalEnum<AnalysisMode>(
          url.searchParams.get("analysisMode"),
          "analysisMode",
          AnalysisModeSchema,
        );
        const cutoffTs = parseOptionalInt(url.searchParams.get("cutoffTs"), "cutoffTs");
        const limitBars = parseOptionalPositiveInt(url.searchParams.get("limitBars"), "limitBars");
        const beforeBars = parseOptionalPositiveInt(url.searchParams.get("beforeBars"), "beforeBars");
        const afterBars = parseOptionalInt(url.searchParams.get("afterBars"), "afterBars");
        const pluginIdsParam = url.searchParams.get("pluginIds");
        const pluginIds = pluginIdsParam
          ? pluginIdsParam
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
        const result = await this.gateway.getAggregatedContext(ctx, {
          ...(wakeupId !== undefined ? { wakeupId } : {}),
          ...(instrumentId !== undefined ? { instrumentId } : {}),
          ...(timeframe !== undefined ? { timeframe } : {}),
          ...(anchorTs !== undefined ? { anchorTs } : {}),
          ...(analysisMode !== undefined ? { analysisMode } : {}),
          ...(cutoffTs !== undefined ? { cutoffTs } : {}),
          ...(limitBars !== undefined ? { limitBars } : {}),
          ...(beforeBars !== undefined ? { beforeBars } : {}),
          ...(afterBars !== undefined ? { afterBars } : {}),
          ...(pluginIds && pluginIds.length > 0 ? { pluginIds } : {}),
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/context") {
        const body = (await readJsonObject(
          req,
          this.maxBodyBytes,
        )) as unknown as GetAggregatedContextInput;
        const result = await this.gateway.getAggregatedContext(ctx, body);
        sendJson(res, 200, result);
        return;
      }

      if (method === "GET" && pathname === "/api/bars") {
        const instrumentId = parseRequiredStringParam(url, "instrumentId");
        const timeframe = parseRequiredTimeframe(url.searchParams.get("timeframe"));
        const cutoffTs = parseOptionalInt(url.searchParams.get("cutoffTs"), "cutoffTs") ?? this.now();
        const limitBars = parseOptionalPositiveInt(url.searchParams.get("limitBars"), "limitBars") ?? 200;
        const beforeTs = parseOptionalInt(url.searchParams.get("beforeTs"), "beforeTs");
        const includeDerivatives = url.searchParams.get("includeDerivatives") !== "false";
        const localOnly = url.searchParams.get("localOnly") === "true";
        const awaitTailCatchup = url.searchParams.get("awaitTailCatchup") === "true";
        const includeLiveFormingBar =
          url.searchParams.get("includeForming") === "true" ||
          url.searchParams.get("includeLiveFormingBar") === "true";
        const view = await this.gateway.queryBars(ctx, {
          instrumentId,
          timeframe,
          cutoffTs,
          limitBars,
          ...(beforeTs !== undefined ? { beforeTs } : {}),
          includeDerivatives,
          ...(localOnly ? { localOnly: true } : {}),
          ...(awaitTailCatchup ? { awaitTailCatchup: true } : {}),
          ...(includeLiveFormingBar ? { includeLiveFormingBar: true } : {}),
        });
        sendJson(res, 200, view);
        return;
      }

      if (method === "GET" && pathname === "/api/derivatives/latest") {
        const instrumentId = parseRequiredStringParam(url, "instrumentId");
        const latest = await this.gateway.getLatestDerivatives(ctx, instrumentId);
        sendJson(res, 200, latest);
        return;
      }

      if (method === "GET" && pathname === "/api/feed/status") {
        const statuses = await this.gateway.getFeedStatuses(ctx);
        sendJson(res, 200, statuses);
        return;
      }

      if (method === "GET" && pathname === "/api/streams/pinned") {
        const pinned = await this.gateway.listPinnedCollectors(ctx);
        sendJson(res, 200, pinned);
        return;
      }

      if (method === "POST" && pathname === "/api/streams/pinned") {
        const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as Parameters<
          PermissionGateway["setPinnedCollectors"]
        >[1];
        const result = await this.gateway.setPinnedCollectors(ctx, body);
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/streams/pinned/add") {
        const body = await readJsonObject(req, this.maxBodyBytes);
        const instrumentIds = Array.isArray(body.instrumentIds)
          ? body.instrumentIds
          : typeof body.instrumentId === "string"
            ? [body.instrumentId]
            : body.instrumentIds;
        const result = await this.gateway.addPinnedCollectors(ctx, {
          instrumentIds: instrumentIds as readonly string[],
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/streams/pinned/remove") {
        const body = await readJsonObject(req, this.maxBodyBytes);
        const instrumentIds = Array.isArray(body.instrumentIds)
          ? body.instrumentIds
          : typeof body.instrumentId === "string"
            ? [body.instrumentId]
            : body.instrumentIds;
        const result = await this.gateway.removePinnedCollectors(ctx, {
          instrumentIds: instrumentIds as readonly string[],
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === "GET" && pathname === "/api/scanner") {
        const result = await this.gateway.getMarketScanner(ctx);
        sendJson(res, 200, result);
        return;
      }

      if ((method === "PATCH" || method === "POST") && pathname === "/api/scanner/config") {
        const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as UpdateScannerConfigInput;
        const result = await this.gateway.updateScannerConfig(ctx, body);
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/scanner/refresh") {
        const pool = await this.gateway.refreshMarketScanner(ctx);
        sendJson(res, 200, pool);
        return;
      }

      if (method === "GET" && pathname === "/api/scanner/tickers") {
        const venue = url.searchParams.get("venue") ?? undefined;
        const limit = parseOptionalPositiveInt(url.searchParams.get("limit"), "limit");
        const tickers = await this.gateway.getMarketTickers(ctx, {
          ...(venue ? { venue } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        sendJson(res, 200, tickers);
        return;
      }

      if (method === "GET" && pathname === "/api/watchlists") {
        const outputSources = parseListParam<OutputSource>(
          url.searchParams.get("outputSources"),
          "outputSources",
          OutputSourceSchema,
        );
        const includeInactive = url.searchParams.get("includeInactive") === "true";
        const watchlists = await this.gateway.listWatchlists(ctx, {
          ...(outputSources ? { outputSources } : {}),
          ...(includeInactive ? { includeInactive } : {}),
        });
        sendJson(res, 200, watchlists);
        return;
      }

      if (method === "POST" && pathname === "/api/watchlists") {
        const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as UpsertWatchlistInput;
        const saved = await this.gateway.upsertWatchlist(ctx, body);
        sendJson(res, 201, saved);
        return;
      }

      const watchlistDetailMatch = /^\/api\/watchlists\/([^/]+)$/.exec(pathname);
      if (watchlistDetailMatch) {
        const watchlistId = decodePathParam(watchlistDetailMatch[1]!);
        if (method === "GET") {
          const watchlist = await this.gateway.getWatchlist(ctx, watchlistId);
          sendJson(res, 200, watchlist);
          return;
        }
        if (method === "PATCH") {
          const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as PatchWatchlistInput;
          const updated = await this.gateway.patchWatchlist(ctx, watchlistId, body);
          sendJson(res, 200, updated);
          return;
        }
        if (method === "DELETE") {
          const deactivated = await this.gateway.deactivateWatchlist(ctx, watchlistId);
          sendJson(res, 200, deactivated);
          return;
        }
      }

      if (method === "POST" && pathname === "/api/streams/focus") {
        const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as Parameters<
          PermissionGateway["setFocusedStreams"]
        >[1];
        const result = await this.gateway.setFocusedStreams(ctx, body);
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/market/refresh") {
        const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as Parameters<
          PermissionGateway["refreshMarketData"]
        >[1];
        const result = await this.gateway.refreshMarketData(ctx, body);
        sendJson(res, 200, result);
        return;
      }

      if (method === "GET" && pathname === "/api/downloads") {
        const jobs = await this.gateway.listDownloadJobs(ctx);
        sendJson(res, 200, jobs);
        return;
      }

      if (method === "GET" && pathname === "/api/downloads/datasets") {
        const datasets = await this.gateway.listLocalDatasets(ctx);
        sendJson(res, 200, datasets);
        return;
      }

      const deleteDatasetMatch = /^\/api\/downloads\/datasets\/([^/]+)$/.exec(pathname);
      if (method === "DELETE" && deleteDatasetMatch) {
        const instrumentId = decodePathParam(deleteDatasetMatch[1]!);
        const result = await this.gateway.deleteArchivedDataset(ctx, instrumentId);
        sendJson(res, 200, result);
        return;
      }

      if (method === "GET" && pathname === "/api/viewing-cache/stats") {
        const stats = await this.gateway.getViewingCacheStats(ctx);
        sendJson(res, 200, stats);
        return;
      }

      if (method === "POST" && pathname === "/api/viewing-cache/clear") {
        const body = await readJsonObject(req, this.maxBodyBytes);
        const result = await this.gateway.clearViewingCache(
          ctx,
          typeof body.instrumentId === "string" ? { instrumentId: body.instrumentId } : undefined,
        );
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/downloads/sync") {
        const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as SyncLocalDatasetsInput;
        const result = await this.gateway.syncLocalDatasets(ctx, body);
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/downloads") {
        const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as CreateDownloadJobInput;
        const job = await this.gateway.enqueueDownloadJob(ctx, body);
        sendJson(res, 201, job);
        return;
      }

      const downloadControlMatch = /^\/api\/downloads\/([^/]+)\/control$/.exec(pathname);
      if (method === "POST" && downloadControlMatch) {
        const jobId = decodePathParam(downloadControlMatch[1]!);
        const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as {
          readonly action: "pause" | "resume" | "cancel";
        };
        const updated = await this.gateway.controlDownloadJob(ctx, jobId, body);
        sendJson(res, 200, updated);
        return;
      }

      const downloadDetailMatch = /^\/api\/downloads\/([^/]+)$/.exec(pathname);
      if (method === "GET" && downloadDetailMatch) {
        const jobId = decodePathParam(downloadDetailMatch[1]!);
        const job = await this.gateway.getDownloadJob(ctx, jobId);
        sendJson(res, 200, job);
        return;
      }

      if (method === "GET" && pathname === "/api/snapshots") {
        const instrumentId = url.searchParams.get("instrumentId") ?? undefined;
        const timeframe = parseOptionalTimeframe(url.searchParams.get("timeframe"));
        const reason = parseOptionalEnum<SnapshotReason>(
          url.searchParams.get("reason"),
          "reason",
          SnapshotReasonSchema,
        );
        const limit = parseOptionalPositiveInt(url.searchParams.get("limit"), "limit") ?? 50;
        const snapshots = await this.gateway.listSnapshots(ctx, {
          instrumentId,
          timeframe,
          reason,
          limit,
        });
        sendJson(res, 200, snapshots);
        return;
      }

      if (method === "POST" && pathname === "/api/snapshots") {
        const body = await readJsonObject(req, this.maxBodyBytes);
        const freezeOptions: FreezeEvidenceSnapshotOptions = {
          ...(body.pluginContext !== undefined
            ? { pluginContext: body.pluginContext as SnapshotPluginContextEntry[] }
            : {}),
          ...(body.pluginInstances !== undefined
            ? { pluginInstances: body.pluginInstances as PluginInstanceDescriptor[] }
            : {}),
          ...(body.instanceParams !== undefined
            ? { instanceParams: body.instanceParams as InstanceParamsMap }
            : {}),
        };
        const hasFreezeOptions =
          freezeOptions.pluginContext !== undefined ||
          freezeOptions.pluginInstances !== undefined ||
          freezeOptions.instanceParams !== undefined;
        const snapshot = await this.gateway.freezeSnapshot(
          ctx,
          {
            instrumentId: typeof body.instrumentId === "string" ? body.instrumentId : "",
            timeframe: body.timeframe as Timeframe,
            cutoffTs: typeof body.cutoffTs === "number" ? body.cutoffTs : this.now(),
            limitBars: typeof body.limitBars === "number" ? body.limitBars : 200,
            includeDerivatives:
              typeof body.includeDerivatives === "boolean" ? body.includeDerivatives : true,
          },
          (body.reason as SnapshotReason | undefined) ?? "MANUAL_VIEW",
          hasFreezeOptions ? freezeOptions : undefined,
        );
        sendJson(res, 201, snapshot);
        return;
      }

      const snapshotReplayMatch = /^\/api\/snapshots\/([^/]+)\/replay$/.exec(pathname);
      if (method === "GET" && snapshotReplayMatch) {
        const snapshotId = decodePathParam(snapshotReplayMatch[1]!);
        const payload = await this.gateway.replaySnapshot(ctx, snapshotId);
        sendJson(res, 200, payload);
        return;
      }

      if (method === "GET" && pathname.startsWith("/api/snapshots/")) {
        const snapshotId = decodePathParam(pathname.slice("/api/snapshots/".length));
        const snapshot = await this.gateway.getSnapshot(ctx, snapshotId);
        if (!snapshot) {
          sendJson(res, 404, { error: `Snapshot not found: ${snapshotId}`, code: "NOT_FOUND" });
          return;
        }
        sendJson(res, 200, snapshot);
        return;
      }

      if (method === "GET" && pathname === "/api/chart-state") {
        const instrumentId = parseRequiredStringParam(url, "instrumentId");
        const timeframe = parseRequiredTimeframe(url.searchParams.get("timeframe"));
        const cutoffTs = parseOptionalInt(url.searchParams.get("cutoffTs"), "cutoffTs") ?? this.now();
        const limitBars = parseOptionalPositiveInt(url.searchParams.get("limitBars"), "limitBars");
        const includeDerivatives = url.searchParams.get("includeDerivatives");
        const persistOverlays = url.searchParams.get("persistOverlays");
        const strictCutoff = url.searchParams.get("strictCutoff");
        const includeClimate = url.searchParams.get("includeClimate");
        const state = await this.gateway.computeChartState(ctx, {
          instrumentId,
          timeframe,
          cutoffTs,
          options: {
            ...(limitBars !== undefined ? { limitBars } : {}),
            ...(includeDerivatives !== null
              ? { includeDerivatives: includeDerivatives === "true" }
              : {}),
            ...(persistOverlays !== null ? { persistOverlays: persistOverlays === "true" } : {}),
            ...(strictCutoff !== null ? { strictCutoff: strictCutoff === "true" } : {}),
            ...(includeClimate !== null ? { includeClimate: includeClimate === "true" } : {}),
          },
        });
        sendJson(res, 200, state);
        return;
      }

      if (method === "GET" && pathname === "/api/plugins") {
        const plugins = await this.gateway.listPlugins(ctx);
        sendJson(res, 200, plugins);
        return;
      }

      if (method === "POST" && pathname === "/api/plugins/validate") {
        const body = await readJsonObject(req, this.maxBodyBytes);
        const report = await this.gateway.validateUserPlugin(ctx, {
          code: typeof body.code === "string" ? body.code : (undefined as unknown as string),
          ...(typeof body.timeoutMs === "number" ? { timeoutMs: body.timeoutMs } : {}),
        });
        sendJson(res, 200, report);
        return;
      }

      if (method === "POST" && pathname === "/api/plugins/user") {
        const body = await readJsonObject(req, this.maxBodyBytes);
        const result = await this.gateway.saveUserPlugin(ctx, {
          code: typeof body.code === "string" ? body.code : (undefined as unknown as string),
          ...(typeof body.enabled === "boolean" ? { enabled: body.enabled } : {}),
          ...(typeof body.hotReload === "boolean" ? { hotReload: body.hotReload } : {}),
          ...(typeof body.timeoutMs === "number" ? { timeoutMs: body.timeoutMs } : {}),
        });
        sendJson(res, 201, result);
        return;
      }

      if (method === "POST" && pathname === "/api/plugins/reload") {
        const summary = await this.gateway.reloadPlugins(ctx);
        sendJson(res, 200, summary);
        return;
      }

      if (method === "DELETE" && pathname.startsWith("/api/plugins/user/")) {
        const pluginId = decodePathParam(pathname.slice("/api/plugins/user/".length));
        const result = await this.gateway.removeUserPlugin(ctx, pluginId);
        sendJson(res, 200, result);
        return;
      }

      if (method === "PUT" && pathname.startsWith("/api/plugins/")) {
        const pluginId = decodePathParam(pathname.slice("/api/plugins/".length));
        const body = await readJsonObject(req, this.maxBodyBytes);
        const updated = await this.gateway.setPluginConfig(ctx, {
          pluginId,
          enabled: Boolean(body.enabled),
          params:
            body.params && typeof body.params === "object" && !Array.isArray(body.params)
              ? (body.params as Record<string, unknown>)
              : {},
          updatedTs: typeof body.updatedTs === "number" ? body.updatedTs : this.now(),
        });
        sendJson(res, 200, updated);
        return;
      }

      if (method === "GET" && pathname === "/api/overlays") {
        const instrumentId = parseRequiredStringParam(url, "instrumentId");
        const timeframe = parseOptionalTimeframe(url.searchParams.get("timeframe"));
        const outputSources = parseListParam<OutputSource>(
          url.searchParams.get("outputSources"),
          "outputSources",
          OutputSourceSchema,
        );
        const kinds = parseListParam<ChartOverlayKind>(
          url.searchParams.get("kinds"),
          "kinds",
          ChartOverlayKindSchema,
        );
        const includeInactive = url.searchParams.get("includeInactive") === "true";
        const overlays = await this.gateway.listOverlays(ctx, instrumentId, timeframe, {
          ...(outputSources ? { outputSources } : {}),
          ...(kinds ? { kinds } : {}),
          ...(includeInactive ? { includeInactive } : {}),
        });
        sendJson(res, 200, overlays);
        return;
      }

      if (method === "POST" && pathname === "/api/overlays") {
        const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as Parameters<
          PermissionGateway["upsertOverlay"]
        >[1];
        const saved = await this.gateway.upsertOverlay(ctx, body);
        sendJson(res, 201, saved);
        return;
      }

      if (method === "PATCH" && pathname.startsWith("/api/overlays/")) {
        const overlayId = decodePathParam(pathname.slice("/api/overlays/".length));
        const body = await readJsonObject(req, this.maxBodyBytes);
        const updated =
          ctx.principal === "EXTERNAL_AGENT"
            ? await this.gateway.editOverlayAsAi(ctx, overlayId, body as unknown as AiOverlayPatchInput)
            : await this.gateway.editOverlayAsHuman(
                ctx,
                overlayId,
                body as unknown as Parameters<PermissionGateway["editOverlayAsHuman"]>[2],
              );
        sendJson(res, 200, updated);
        return;
      }

      if (method === "DELETE" && pathname.startsWith("/api/overlays/")) {
        const overlayId = decodePathParam(pathname.slice("/api/overlays/".length));
        const snapshotId = url.searchParams.get("snapshotId") ?? undefined;
        const deactivated = await this.gateway.deactivateOverlay(ctx, overlayId, snapshotId, url.searchParams.get("reason")?.trim() || undefined);
        sendJson(res, 200, deactivated);
        return;
      }

      if (method === "GET" && pathname === "/api/briefings") {
        const instrumentId = url.searchParams.get("instrumentId") ?? undefined;
        const timeframe = parseOptionalTimeframe(url.searchParams.get("timeframe"));
        const outputSources = parseListParam<OutputSource>(
          url.searchParams.get("outputSources"),
          "outputSources",
          OutputSourceSchema,
        );
        const includeInactive = url.searchParams.get("includeInactive") === "true";
        const limit = parseOptionalPositiveInt(url.searchParams.get("limit"), "limit");
        const briefings = await this.gateway.listBriefings(ctx, {
          ...(instrumentId ? { instrumentId } : {}),
          ...(timeframe ? { timeframe } : {}),
          ...(outputSources ? { outputSources } : {}),
          ...(includeInactive ? { includeInactive } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        sendJson(res, 200, briefings);
        return;
      }

      if (method === "POST" && pathname === "/api/briefings") {
        const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as PublishBriefingInput;
        const saved = await this.gateway.publishBriefing(ctx, body);
        sendJson(res, 201, saved);
        return;
      }

      if (method === "DELETE" && pathname.startsWith("/api/briefings/")) {
        const briefingId = decodePathParam(pathname.slice("/api/briefings/".length));
        const deactivated = await this.gateway.deactivateBriefing(ctx, briefingId);
        sendJson(res, 200, deactivated);
        return;
      }

      if (method === "GET" && pathname === "/api/conclusions/export") {
        const filter = parseConclusionsFilterFromUrl(url);
        const format =
          parseOptionalEnum<AnalysisConclusionExportFormat>(
            url.searchParams.get("format"),
            "format",
            AnalysisConclusionExportFormatSchema,
          ) ?? "markdown";
        const exported = await this.gateway.exportAnalysisConclusions(ctx, filter, format);
        res.statusCode = 200;
        res.setHeader("content-type", exported.mimeType);
        res.setHeader("content-disposition", `attachment; filename="${exported.filename}"`);
        res.setHeader("cache-control", "no-store");
        res.end(exported.content);
        return;
      }

      if (method === "GET" && pathname === "/api/conclusions") {
        const filter = parseConclusionsFilterFromUrl(url);
        const page = await this.gateway.listAnalysisConclusions(ctx, filter);
        sendJson(res, 200, page);
        return;
      }

      if (method === "POST" && pathname === "/api/conclusions") {
        const body = (await readJsonObject(
          req,
          this.maxBodyBytes,
        )) as unknown as RecordAnalysisConclusionInput;
        const saved = await this.gateway.recordAnalysisConclusion(ctx, body);
        sendJson(res, 201, saved);
        return;
      }

      if (method === "GET" && pathname.startsWith("/api/conclusions/")) {
        const conclusionId = decodePathParam(pathname.slice("/api/conclusions/".length));
        const found = await this.gateway.getAnalysisConclusion(ctx, conclusionId);
        sendJson(res, 200, found);
        return;
      }

      if (method === "POST" && pathname === "/api/ai/cleanup") {
        const body = await readJsonObject(req, this.maxBodyBytes);
        const instrumentId = typeof body.instrumentId === "string" ? body.instrumentId : undefined;
        const result = await this.gateway.clearAiOutputs(
          ctx,
          instrumentId ? { instrumentId } : undefined,
        );
        sendJson(res, 200, result);
        return;
      }

      if (method === "GET" && pathname === "/api/alerts") {
        const instrumentId = url.searchParams.get("instrumentId") ?? undefined;
        const outputSources = parseListParam<OutputSource>(
          url.searchParams.get("outputSources"),
          "outputSources",
          OutputSourceSchema,
        );
        const statuses = parseListParam<AlertRuleStatus>(
          url.searchParams.get("statuses"),
          "statuses",
          AlertRuleStatusSchema,
        );
        const includeDeactivated = url.searchParams.get("includeDeactivated") === "true";
        const rules = await this.gateway.listAlertRules(ctx, instrumentId, {
          ...(outputSources ? { outputSources } : {}),
          ...(statuses ? { statuses } : {}),
          ...(includeDeactivated ? { includeDeactivated } : {}),
        });
        sendJson(res, 200, rules);
        return;
      }

      if (method === "POST" && pathname === "/api/alerts") {
        const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as Parameters<
          PermissionGateway["upsertAlertRule"]
        >[1];
        const saved = await this.gateway.upsertAlertRule(ctx, body);
        sendJson(res, 201, saved);
        return;
      }

      const alertActionMatch = /^\/api\/alerts\/([^/]+)\/(pause|resume|deactivate)$/.exec(pathname);
      if (method === "POST" && alertActionMatch) {
        const alertId = decodePathParam(alertActionMatch[1]!);
        const action = alertActionMatch[2]!;
        const updated =
          action === "pause"
            ? await this.gateway.pauseAlertRule(ctx, alertId)
            : action === "resume"
              ? await this.gateway.resumeAlertRule(ctx, alertId)
              : await this.gateway.deactivateAlertRule(ctx, alertId);
        sendJson(res, 200, updated);
        return;
      }

      if (method === "PATCH" && pathname.startsWith("/api/alerts/")) {
        const alertId = decodePathParam(pathname.slice("/api/alerts/".length));
        const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as PatchAlertRuleInput;
        const updated = await this.gateway.patchAlertRule(ctx, alertId, body);
        sendJson(res, 200, updated);
        return;
      }

      if (method === "PUT" && pathname.startsWith("/api/alerts/")) {
        const alertId = decodePathParam(pathname.slice("/api/alerts/".length));
        const body = await readJsonObject(req, this.maxBodyBytes);
        if (
          typeof body.instrumentId === "string" &&
          typeof body.timeframe === "string" &&
          typeof body.name === "string" &&
          body.condition !== undefined
        ) {
          const saved = await this.gateway.upsertAlertRule(ctx, {
            ...(body as unknown as Parameters<PermissionGateway["upsertAlertRule"]>[1]),
            alertId,
          });
          sendJson(res, 200, saved);
        } else {
          const updated = await this.gateway.patchAlertRule(
            ctx,
            alertId,
            body as unknown as PatchAlertRuleInput,
          );
          sendJson(res, 200, updated);
        }
        return;
      }

      if (method === "DELETE" && pathname.startsWith("/api/alerts/")) {
        const alertId = decodePathParam(pathname.slice("/api/alerts/".length));
        const updated = await this.gateway.disableAlertRule(ctx, alertId);
        sendJson(res, 200, { deleted: true, alert: updated });
        return;
      }

      if (method === "GET" && pathname === "/api/alert-triggers") {
        const limit = parseOptionalPositiveInt(url.searchParams.get("limit"), "limit") ?? 100;
        const triggers = await this.gateway.listAlertTriggers(ctx, limit);
        sendJson(res, 200, triggers);
        return;
      }

      if (method === "GET" && pathname === "/api/watchlist-alerts/batches") {
        const limit = parseOptionalPositiveInt(url.searchParams.get("limit"), "limit") ?? 100;
        const watchlistAlertId = url.searchParams.get("watchlistAlertId") ?? undefined;
        const batches = await this.gateway.listWatchlistAlertBatches(ctx, limit, watchlistAlertId);
        sendJson(res, 200, batches);
        return;
      }

      if (method === "GET" && pathname === "/api/watchlist-alerts") {
        const outputSources = parseListParam<OutputSource>(
          url.searchParams.get("outputSources"),
          "outputSources",
          OutputSourceSchema,
        );
        const statuses = parseListParam<AlertRuleStatus>(
          url.searchParams.get("statuses"),
          "statuses",
          AlertRuleStatusSchema,
        );
        const includeDeactivated = url.searchParams.get("includeDeactivated") === "true";
        const targetKindRaw = url.searchParams.get("targetKind");
        let targetKind: WatchlistAlertTargetKind | undefined;
        if (targetKindRaw !== null && targetKindRaw !== "") {
          const parsedTargetKind = WatchlistAlertTargetKindSchema.safeParse(targetKindRaw);
          if (!parsedTargetKind.success) {
            throw new GatewayError(
              "BAD_REQUEST",
              400,
              `Invalid targetKind: ${targetKindRaw}`,
            );
          }
          targetKind = parsedTargetKind.data;
        }
        const watchlistId = url.searchParams.get("watchlistId") ?? undefined;
        const rules = await this.gateway.listWatchlistAlertRules(ctx, {
          ...(outputSources ? { outputSources } : {}),
          ...(statuses ? { statuses } : {}),
          ...(includeDeactivated ? { includeDeactivated } : {}),
          ...(targetKind ? { targetKind } : {}),
          ...(watchlistId ? { watchlistId } : {}),
        });
        sendJson(res, 200, rules);
        return;
      }

      if (method === "POST" && pathname === "/api/watchlist-alerts") {
        const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as Parameters<
          PermissionGateway["upsertWatchlistAlertRule"]
        >[1];
        const saved = await this.gateway.upsertWatchlistAlertRule(ctx, body);
        sendJson(res, 201, saved);
        return;
      }

      const watchlistAlertActionMatch =
        /^\/api\/watchlist-alerts\/([^/]+)\/(pause|resume|deactivate)$/.exec(pathname);
      if (method === "POST" && watchlistAlertActionMatch) {
        const watchlistAlertId = decodePathParam(watchlistAlertActionMatch[1]!);
        const action = watchlistAlertActionMatch[2]!;
        const updated =
          action === "pause"
            ? await this.gateway.pauseWatchlistAlertRule(ctx, watchlistAlertId)
            : action === "resume"
              ? await this.gateway.resumeWatchlistAlertRule(ctx, watchlistAlertId)
              : await this.gateway.deactivateWatchlistAlertRule(ctx, watchlistAlertId);
        sendJson(res, 200, updated);
        return;
      }

      if (method === "PATCH" && pathname.startsWith("/api/watchlist-alerts/")) {
        const watchlistAlertId = decodePathParam(pathname.slice("/api/watchlist-alerts/".length));
        const body = (await readJsonObject(
          req,
          this.maxBodyBytes,
        )) as unknown as PatchWatchlistAlertRuleInput;
        const updated = await this.gateway.patchWatchlistAlertRule(ctx, watchlistAlertId, body);
        sendJson(res, 200, updated);
        return;
      }

      if (method === "PUT" && pathname.startsWith("/api/watchlist-alerts/")) {
        const watchlistAlertId = decodePathParam(pathname.slice("/api/watchlist-alerts/".length));
        const body = await readJsonObject(req, this.maxBodyBytes);
        if (
          typeof body.name === "string" &&
          typeof body.timeframe === "string" &&
          body.target !== undefined &&
          body.condition !== undefined
        ) {
          const saved = await this.gateway.upsertWatchlistAlertRule(ctx, {
            ...(body as unknown as Parameters<PermissionGateway["upsertWatchlistAlertRule"]>[1]),
            watchlistAlertId,
          });
          sendJson(res, 200, saved);
        } else {
          const updated = await this.gateway.patchWatchlistAlertRule(
            ctx,
            watchlistAlertId,
            body as unknown as PatchWatchlistAlertRuleInput,
          );
          sendJson(res, 200, updated);
        }
        return;
      }

      if (method === "DELETE" && pathname.startsWith("/api/watchlist-alerts/")) {
        const watchlistAlertId = decodePathParam(pathname.slice("/api/watchlist-alerts/".length));
        const updated = await this.gateway.deactivateWatchlistAlertRule(ctx, watchlistAlertId);
        sendJson(res, 200, { deleted: true, watchlistAlert: updated });
        return;
      }

      if (method === "GET" && pathname === "/api/wakeups/focus") {
        const markReadParam = url.searchParams.get("markRead");
        const markRead = markReadParam === null ? undefined : markReadParam !== "false";
        const focus = await this.gateway.getActiveWakeupFocus(
          ctx,
          markRead !== undefined ? { markRead } : undefined,
        );
        sendJson(res, 200, focus);
        return;
      }

      if (method === "DELETE" && pathname === "/api/wakeups/focus") {
        const cleared = await this.gateway.clearActiveWakeupFocus(ctx);
        sendJson(res, 200, cleared);
        return;
      }

      if (method === "GET" && pathname === "/api/wakeups/webhook") {
        const limit = parseOptionalPositiveInt(url.searchParams.get("limit"), "limit") ?? 20;
        const webhookState = await this.gateway.getWebhookState(ctx, limit);
        sendJson(res, 200, webhookState);
        return;
      }

      if (method === "PUT" && pathname === "/api/wakeups/webhook") {
        const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as SetWebhookConfigInput;
        const webhookState = await this.gateway.setWebhookConfig(ctx, body);
        sendJson(res, 200, webhookState);
        return;
      }

      if (method === "GET" && pathname === "/api/notifications/config") {
        const deliveryLimit =
          parseOptionalPositiveInt(url.searchParams.get("deliveryLimit"), "deliveryLimit") ?? 20;
        const state = await this.gateway.getNotificationRoutingState(ctx, deliveryLimit);
        sendJson(res, 200, state);
        return;
      }

      if (method === "PUT" && pathname === "/api/notifications/desktop") {
        const body = (await readJsonObject(
          req,
          this.maxBodyBytes,
        )) as unknown as UpdateDesktopNotificationConfigInput;
        const state = await this.gateway.updateDesktopNotificationConfig(ctx, body);
        sendJson(res, 200, state);
        return;
      }

      if (method === "POST" && pathname === "/api/notifications/receivers") {
        const body = (await readJsonObject(
          req,
          this.maxBodyBytes,
        )) as unknown as UpsertNotificationReceiverInput;
        const state = await this.gateway.createNotificationReceiver(ctx, body);
        sendJson(res, 201, state);
        return;
      }

      if (pathname.startsWith("/api/notifications/receivers/")) {
        const tail = pathname.slice("/api/notifications/receivers/".length);
        if (method === "POST" && tail.endsWith("/test")) {
          const rawId = tail.slice(0, -"/test".length);
          if (rawId.length > 0 && !rawId.includes("/")) {
            const receiverId = decodePathParam(rawId);
            const body = (await readJsonObject(
              req,
              this.maxBodyBytes,
            )) as unknown as TestNotificationReceiverInput;
            const result = await this.gateway.testNotificationReceiver(ctx, receiverId, body);
            sendJson(res, 200, result);
            return;
          }
        } else if (tail.length > 0 && !tail.includes("/")) {
          const receiverId = decodePathParam(tail);
          if (method === "PUT") {
            const body = (await readJsonObject(
              req,
              this.maxBodyBytes,
            )) as unknown as UpsertNotificationReceiverInput;
            const state = await this.gateway.updateNotificationReceiver(ctx, receiverId, body);
            sendJson(res, 200, state);
            return;
          }
          if (method === "DELETE") {
            const state = await this.gateway.deleteNotificationReceiver(ctx, receiverId);
            sendJson(res, 200, state);
            return;
          }
        }
      }

      if (method === "GET" && pathname === "/api/wakeups") {
        const limit = parseOptionalPositiveInt(url.searchParams.get("limit"), "limit") ?? 50;
        const status = parseOptionalEnum<WakeupStatus>(
          url.searchParams.get("status"),
          "status",
          WakeupStatusSchema,
        );
        const source = parseOptionalEnum<WakeupSource>(
          url.searchParams.get("source"),
          "source",
          WakeupSourceSchema,
        );
        const instrumentId = url.searchParams.get("instrumentId") ?? undefined;
        const wakeups = await this.gateway.listWakeupEvents(ctx, {
          limit,
          ...(status !== undefined ? { status } : {}),
          ...(source !== undefined ? { source } : {}),
          ...(instrumentId ? { instrumentId } : {}),
        });
        sendJson(res, 200, wakeups);
        return;
      }

      if (method === "POST" && pathname === "/api/wakeups") {
        const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as TriggerWakeupInput;
        const result = await this.gateway.triggerWakeup(ctx, body);
        sendJson(res, 201, result);
        return;
      }

      if (method === "GET" && pathname.startsWith("/api/wakeups/")) {
        const wakeupId = decodePathParam(pathname.slice("/api/wakeups/".length));
        const wakeup = await this.gateway.getWakeupEvent(ctx, wakeupId);
        sendJson(res, 200, wakeup);
        return;
      }

      if (method === "PATCH" && pathname.startsWith("/api/wakeups/")) {
        const wakeupId = decodePathParam(pathname.slice("/api/wakeups/".length));
        const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as UpdateWakeupStatusInput;
        const updated = await this.gateway.updateWakeupStatus(ctx, wakeupId, body);
        sendJson(res, 200, updated);
        return;
      }

      if (method === "GET" && pathname === "/api/drafts") {
        const instrumentId = url.searchParams.get("instrumentId") ?? undefined;
        const status = parseOptionalEnum<ProposalDraftStatus>(
          url.searchParams.get("status"),
          "status",
          ProposalDraftStatusSchema,
        );
        const limit = parseOptionalPositiveInt(url.searchParams.get("limit"), "limit");
        const drafts = await this.gateway.listDrafts(ctx, { instrumentId, status, limit });
        sendJson(res, 200, drafts);
        return;
      }

      if (method === "POST" && pathname === "/api/drafts") {
        const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as SubmitDraftInput;
        const draft = await this.gateway.submitDraft(ctx, body);
        sendJson(res, 201, draft);
        return;
      }

      const reviewMatch = /^\/api\/drafts\/([^/]+)\/review$/.exec(pathname);
      if (method === "POST" && reviewMatch) {
        const draftId = decodePathParam(reviewMatch[1]!);
        const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as ReviewDraftInput;
        const result = await this.gateway.reviewDraft(ctx, draftId, body);
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/research/scan") {
        const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as GatewayHistoricalScanRequest;
        const result = await this.gateway.runHistoricalScan(ctx, body);
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/research/screener") {
        const body = (await readJsonObject(
          req,
          this.maxBodyBytes,
        )) as unknown as ScreenInstrumentsInput;
        const result = await this.gateway.screenInstruments(ctx, body);
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/research/jobs") {
        const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as ResearchScanJobRequest;
        const job = await this.gateway.submitResearchJob(ctx, body);
        sendJson(res, 202, job);
        return;
      }

      if (method === "GET" && pathname === "/api/research/jobs") {
        const limit = parseOptionalPositiveInt(url.searchParams.get("limit"), "limit");
        const jobs = await this.gateway.listResearchJobs(ctx, limit);
        sendJson(res, 200, jobs);
        return;
      }

      const researchJobCancelMatch = /^\/api\/research\/jobs\/([^/]+)\/cancel$/.exec(pathname);
      if (method === "POST" && researchJobCancelMatch) {
        const jobId = decodePathParam(researchJobCancelMatch[1]!);
        const job = await this.gateway.cancelResearchJob(ctx, jobId);
        sendJson(res, 200, job);
        return;
      }

      const researchJobDetailMatch = /^\/api\/research\/jobs\/([^/]+)$/.exec(pathname);
      if (method === "GET" && researchJobDetailMatch) {
        const jobId = decodePathParam(researchJobDetailMatch[1]!);
        const job = await this.gateway.getResearchJob(ctx, jobId);
        sendJson(res, 200, job);
        return;
      }

      if (method === "POST" && pathname === "/api/research/backtests") {
        const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as BacktestRequest;
        const job = await this.gateway.submitBacktestJob(ctx, body);
        sendJson(res, 202, job);
        return;
      }

      if (method === "GET" && pathname === "/api/research/backtests") {
        const limit = parseOptionalPositiveInt(url.searchParams.get("limit"), "limit");
        const jobs = await this.gateway.listBacktestJobs(ctx, limit);
        sendJson(res, 200, jobs);
        return;
      }

      const backtestCancelMatch = /^\/api\/research\/backtests\/([^/]+)\/cancel$/.exec(pathname);
      if (method === "POST" && backtestCancelMatch) {
        const jobId = decodePathParam(backtestCancelMatch[1]!);
        const job = await this.gateway.cancelBacktestJob(ctx, jobId);
        sendJson(res, 200, job);
        return;
      }

      const backtestDetailMatch = /^\/api\/research\/backtests\/([^/]+)$/.exec(pathname);
      if (method === "GET" && backtestDetailMatch) {
        const jobId = decodePathParam(backtestDetailMatch[1]!);
        const job = await this.gateway.getBacktestJob(ctx, jobId);
        sendJson(res, 200, job);
        return;
      }

      if (method === "POST" && pathname === "/api/research/agent-replays") {
        const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as AgentReplayRequest;
        const session = await this.gateway.createAgentReplaySession(ctx, body);
        sendJson(res, 202, session);
        return;
      }

      if (method === "GET" && pathname === "/api/research/agent-replays") {
        const limit = parseOptionalPositiveInt(url.searchParams.get("limit"), "limit") ?? 50;
        const sessions = await this.gateway.listAgentReplaySessions(ctx, limit);
        sendJson(res, 200, sessions);
        return;
      }

      const agentReplayDecisionMatch = /^\/api\/research\/agent-replays\/([^/]+)\/decision$/.exec(
        pathname,
      );
      if (method === "POST" && agentReplayDecisionMatch) {
        const sessionId = decodePathParam(agentReplayDecisionMatch[1]!);
        const body = (await readJsonObject(
          req,
          this.maxBodyBytes,
        )) as unknown as AgentReplayDecisionInput;
        const session = await this.gateway.submitAgentReplayDecision(ctx, sessionId, body);
        sendJson(res, 200, session);
        return;
      }

      const agentReplayCancelMatch = /^\/api\/research\/agent-replays\/([^/]+)\/cancel$/.exec(
        pathname,
      );
      if (method === "POST" && agentReplayCancelMatch) {
        const sessionId = decodePathParam(agentReplayCancelMatch[1]!);
        const session = await this.gateway.cancelAgentReplaySession(ctx, sessionId);
        sendJson(res, 200, session);
        return;
      }

      const agentReplayDetailMatch = /^\/api\/research\/agent-replays\/([^/]+)$/.exec(pathname);
      if (method === "GET" && agentReplayDetailMatch) {
        const sessionId = decodePathParam(agentReplayDetailMatch[1]!);
        const session = await this.gateway.getAgentReplaySession(ctx, sessionId);
        sendJson(res, 200, session);
        return;
      }

      if (method === "POST" && pathname === "/api/execution/sizing-preview") {
        const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as SizingPreviewRequest;
        const decision = await this.gateway.previewSizing(ctx, body);
        sendJson(res, 200, decision);
        return;
      }

      if (method === "GET" && pathname === "/api/execution/accounts") {
        const accounts = await this.gateway.listSubAccounts(ctx);
        sendJson(res, 200, accounts);
        return;
      }

      if (method === "PUT" && pathname === "/api/execution/accounts") {
        const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as SubAccountConfig;
        const saved = await this.gateway.upsertSubAccount(ctx, body);
        sendJson(res, 200, saved);
        return;
      }

      const accountSummaryMatch = /^\/api\/execution\/accounts\/([^/]+)\/summary$/.exec(pathname);
      if (method === "GET" && accountSummaryMatch) {
        const subAccountId = decodePathParam(accountSummaryMatch[1]!);
        const summary = await this.gateway.getAccountSummary(ctx, subAccountId);
        sendJson(res, 200, summary);
        return;
      }

      if (method === "GET" && pathname === "/api/execution/rounds") {
        const subAccountId = url.searchParams.get("subAccountId") ?? undefined;
        const instrumentId = url.searchParams.get("instrumentId") ?? undefined;
        const activeParam = url.searchParams.get("activeOnly");
        const activeOnly = activeParam === "true" ? true : activeParam === "false" ? false : undefined;
        const rounds = await this.gateway.listExecutionRounds(ctx, {
          ...(subAccountId ? { subAccountId } : {}),
          ...(instrumentId ? { instrumentId } : {}),
          ...(activeOnly !== undefined ? { activeOnly } : {}),
        });
        sendJson(res, 200, rounds);
        return;
      }

      if (method === "GET" && pathname === "/api/execution/orders") {
        const subAccountId = url.searchParams.get("subAccountId") ?? undefined;
        const roundId = url.searchParams.get("roundId") ?? undefined;
        const limit = parseOptionalPositiveInt(url.searchParams.get("limit"), "limit");
        const orders = await this.gateway.listExecutionOrders(ctx, {
          ...(subAccountId ? { subAccountId } : {}),
          ...(roundId ? { roundId } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        sendJson(res, 200, orders);
        return;
      }

      if (method === "GET" && pathname === "/api/execution/fills") {
        const subAccountId = url.searchParams.get("subAccountId") ?? undefined;
        const roundId = url.searchParams.get("roundId") ?? undefined;
        const limit = parseOptionalPositiveInt(url.searchParams.get("limit"), "limit");
        const fills = await this.gateway.listExecutionFills(ctx, {
          ...(subAccountId ? { subAccountId } : {}),
          ...(roundId ? { roundId } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        sendJson(res, 200, fills);
        return;
      }

      if (method === "GET" && pathname === "/api/execution/ledger") {
        const subAccountId = url.searchParams.get("subAccountId") ?? undefined;
        const roundId = url.searchParams.get("roundId") ?? undefined;
        const limit = parseOptionalPositiveInt(url.searchParams.get("limit"), "limit");
        const transfers = await this.gateway.listLedgerTransfers(ctx, {
          ...(subAccountId ? { subAccountId } : {}),
          ...(roundId ? { roundId } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        sendJson(res, 200, transfers);
        return;
      }

      if (method === "GET" && pathname === "/api/execution/journal") {
        const subAccountId = url.searchParams.get("subAccountId") ?? undefined;
        const limit = parseOptionalPositiveInt(url.searchParams.get("limit"), "limit");
        const entries = await this.gateway.listTradeJournal(ctx, {
          ...(subAccountId ? { subAccountId } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        sendJson(res, 200, entries);
        return;
      }

      if (method === "GET" && pathname === "/api/execution/journal/summary") {
        const subAccountId = url.searchParams.get("subAccountId") ?? undefined;
        const summary = await this.gateway.getTradeJournalSummary(ctx, subAccountId);
        sendJson(res, 200, summary);
        return;
      }

      if (method === "POST" && pathname === "/api/execution/intervene") {
        const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as ExecutionIntervention;
        const receipt = await this.gateway.interveneExecution(ctx, body);
        sendJson(res, 200, receipt);
        return;
      }

      if (method === "POST" && pathname === "/api/execution/reconcile") {
        const body = await readJsonObject(req, this.maxBodyBytes);
        const subAccountId =
          typeof body.subAccountId === "string" && body.subAccountId.trim().length > 0
            ? body.subAccountId.trim()
            : undefined;
        const report = await this.gateway.reconcileExecutionVenue(ctx, subAccountId);
        sendJson(res, 200, report);
        return;
      }

      if (method === "GET" && pathname === "/api/execution/reconciliation-reports") {
        const subAccountId = url.searchParams.get("subAccountId") ?? undefined;
        const limit = parseOptionalPositiveInt(url.searchParams.get("limit"), "limit");
        const reports = await this.gateway.listReconciliationReports(ctx, subAccountId, limit);
        sendJson(res, 200, reports);
        return;
      }

      if (method === "GET" && pathname === "/api/audit") {
        const limit = parseOptionalPositiveInt(url.searchParams.get("limit"), "limit");
        const principal = parseOptionalEnum<AuditPrincipal>(
          url.searchParams.get("principal"),
          "principal",
          AuditPrincipalSchema,
        );
        const decision = parseOptionalEnum<AuditDecision>(
          url.searchParams.get("decision"),
          "decision",
          AuditDecisionSchema,
        );
        const records = await this.gateway.listAuditRecords(ctx, { limit, principal, decision });
        sendJson(res, 200, records);
        return;
      }

      if (method === "GET" && pathname === "/api/system/state") {
        const state = await this.gateway.getSystemState(ctx);
        sendJson(res, 200, state);
        return;
      }

      if (method === "GET" && pathname === "/api/system/mode-history") {
        const fromTs = parseOptionalInt(url.searchParams.get("fromTs"), "fromTs");
        const toTs = parseOptionalInt(url.searchParams.get("toTs"), "toTs");
        const intervals = await this.gateway.getSystemModeIntervals(ctx, {
          ...(fromTs !== undefined ? { fromTs } : {}),
          ...(toTs !== undefined ? { toTs } : {}),
        });
        sendJson(res, 200, intervals);
        return;
      }

      if (method === "GET" && pathname === "/api/system/health") {
        const summary = await this.gateway.getSystemHealth(ctx);
        sendJson(res, 200, summary);
        return;
      }

      if (method === "GET" && pathname === "/api/system/anomalies") {
        const status = parseOptionalEnum<AnomalyStatus>(
          url.searchParams.get("status"),
          "status",
          AnomalyStatusSchema,
        );
        const category = parseOptionalEnum<AnomalyCategory>(
          url.searchParams.get("category"),
          "category",
          AnomalyCategorySchema,
        );
        const severity = parseOptionalEnum<AnomalySeverity>(
          url.searchParams.get("severity"),
          "severity",
          AnomalySeveritySchema,
        );
        const sourceLayer = parseOptionalEnum<AnomalySourceLayer>(
          url.searchParams.get("sourceLayer"),
          "sourceLayer",
          AnomalySourceLayerSchema,
        );
        const venue = parseOptionalNonEmptyString(url.searchParams.get("venue"));
        const instrumentId = parseOptionalNonEmptyString(url.searchParams.get("instrumentId"));
        const code = parseOptionalNonEmptyString(url.searchParams.get("code"));
        const limit = parseOptionalPositiveInt(url.searchParams.get("limit"), "limit");
        const anomalies = await this.gateway.listSystemAnomalies(ctx, {
          ...(status !== undefined ? { status } : {}),
          ...(category !== undefined ? { category } : {}),
          ...(severity !== undefined ? { severity } : {}),
          ...(sourceLayer !== undefined ? { sourceLayer } : {}),
          ...(venue !== undefined ? { venue } : {}),
          ...(instrumentId !== undefined ? { instrumentId } : {}),
          ...(code !== undefined ? { code } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        sendJson(res, 200, anomalies);
        return;
      }

      if (method === "GET" && pathname === "/api/external-agent/activity") {
        this.gateway.authorizeExternalAgentActivityRead(ctx);
        sendJson(res, 200, this.getExternalAgentActivity());
        return;
      }

      if (method === "GET" && pathname === "/api/external-agent/connect") {
        this.gateway.authorizeExternalAgentConnectRead(ctx);
        sendJson(res, 200, this.getExternalAgentConnectionInfo());
        return;
      }

      if (method === "POST" && pathname === "/api/external-agent/rotate") {
        this.gateway.authorizeExternalAgentTokenRotate(ctx);
        const updated = this.rotateExternalAgentToken();
        sendJson(res, 200, updated);
        return;
      }

      if (method === "POST" && pathname === "/api/system/mode") {
        const body = await readJsonObject(req, this.maxBodyBytes);
        const result = await this.gateway.setTradingMode(
          ctx,
          body.mode as SystemTradingMode,
          typeof body.reason === "string" ? body.reason : "",
        );
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/system/latching-stop") {
        const body = await readJsonObject(req, this.maxBodyBytes);
        const result = await this.gateway.triggerLatchingStop(
          ctx,
          typeof body.reason === "string" ? body.reason : "",
        );
        sendJson(res, 200, result);
        return;
      }

      if (method === "POST" && pathname === "/api/system/release-stop") {
        const result = await this.gateway.releaseLatchingStop(ctx);
        sendJson(res, 200, result);
        return;
      }

      this.gateway.recordExternalDenial(
        ctx.principal,
        ctx.actorId,
        "http.route",
        `http:${method}:${pathname}`,
        `Route not found: ${method} ${pathname}`,
        null,
        ctx.reportedActor,
      );
      sendJson(res, 404, { error: `Not found: ${method} ${pathname}`, code: "NOT_FOUND" });
    } catch (error) {
      if (error instanceof GatewayError) {
        if (error instanceof HttpValidationError && ctx !== null) {
          this.gateway.recordExternalDenial(
            ctx.principal,
            ctx.actorId,
            "http.validation",
            `http:${method}:${pathname}`,
            error.message,
            null,
            ctx.reportedActor,
          );
        }
        if (!res.headersSent) {
          sendJson(res, error.statusCode, {
            error: error.message,
            code: error.code,
            ...(error.details !== undefined ? { details: error.details } : {}),
          });
        }
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (!res.headersSent) {
        sendJson(res, 500, { error: message, code: "INTERNAL_ERROR" });
      }
    }
  }
}
