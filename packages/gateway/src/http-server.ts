import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { WebSocket, WebSocketServer } from "ws";
import {
  AuditDecisionSchema,
  ChartOverlayKindSchema,
  ContractTypeSchema,
  OutputSourceSchema,
  PrincipalSchema,
  ProposalDraftStatusSchema,
  SnapshotReasonSchema,
  TimeframeSchema,
  type AuditDecision,
  type ChartOverlayKind,
  type ContractType,
  type CreateDownloadJobInput,
  type OutputSource,
  type Principal,
  type ProposalDraftStatus,
  type ResearchScanJobRequest,
  type SnapshotReason,
  type SyncLocalDatasetsInput,
  type Timeframe,
} from "@talaria/types";
import { createMcpServer } from "./mcp-server.js";
import {
  GatewayError,
  type AiOverlayPatchInput,
  type GatewayCallerContext,
  type GatewayHistoricalScanRequest,
  type PermissionGateway,
  type PublishBriefingInput,
  type ReviewDraftInput,
  type SubmitDraftInput,
} from "./permission-gateway.js";

export type GatewayServerMode = "live" | "demo";

export interface ServiceDescriptor {
  readonly pid: number;
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly mcpUrl: string;
  readonly startedTs: number;
  readonly mode?: GatewayServerMode;
  readonly tokens: Readonly<Record<Principal, string>>;
}

export interface GatewayServerOptions {
  readonly gateway: PermissionGateway;
  readonly dataDir?: string;
  readonly port?: number;
  readonly mode?: GatewayServerMode;
  readonly maxBodyBytes?: number;
  readonly now?: () => number;
}

class HttpValidationError extends GatewayError {
  constructor(code: string, statusCode: number, message: string) {
    super(code, statusCode, message);
    this.name = "HttpValidationError";
  }
}

interface McpHttpSession {
  readonly transport: StreamableHTTPServerTransport;
  readonly close: () => Promise<void>;
}

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const LOOPBACK_ORIGIN_PATTERN = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/;

function isAllowedLoopbackOrigin(origin: string): boolean {
  return origin === "null" || LOOPBACK_ORIGIN_PATTERN.test(origin);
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

  private readonly tokens: Record<Principal, string>;
  private readonly descriptorPath: string | null;
  private readonly mcpSessions = new Map<string, McpHttpSession>();
  private readonly wsClients = new Set<{ ws: WebSocket; unsubscribe: () => void }>();

  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private descriptor: ServiceDescriptor | null = null;

  constructor(options: GatewayServerOptions) {
    this.gateway = options.gateway;
    this.dataDir = options.dataDir;
    this.requestedPort = options.port ?? 0;
    this.mode = options.mode ?? "live";
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.now = options.now ?? (() => Date.now());
    this.tokens = {
      HUMAN: randomBytes(24).toString("hex"),
      EXTERNAL_AGENT: randomBytes(24).toString("hex"),
      RESEARCH_SCRIPT: randomBytes(24).toString("hex"),
    };
    this.descriptorPath = this.dataDir
      ? path.join(this.dataDir, "runtime", "service-descriptor.json")
      : null;
  }

  getDescriptor(): ServiceDescriptor | null {
    return this.descriptor;
  }

  private authenticateToken(rawToken: string | null | undefined, actorHeader?: string): GatewayCallerContext | null {
    if (!rawToken) return null;
    const entries: Array<[Principal, string]> = [
      ["HUMAN", this.tokens.HUMAN],
      ["EXTERNAL_AGENT", this.tokens.EXTERNAL_AGENT],
      ["RESEARCH_SCRIPT", this.tokens.RESEARCH_SCRIPT],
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
        "EXTERNAL_AGENT",
        "unauthenticated",
        "http.auth",
        `http:${req.method ?? "GET"}:${pathname}`,
        "Missing or invalid bearer token",
        null,
        reportedActor,
      );
      throw new GatewayError("UNAUTHORIZED", 401, "Missing or invalid bearer token");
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
          "EXTERNAL_AGENT",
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
        const unsubscribe = this.gateway.eventStream.subscribe((event) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(event));
          }
        });
        const clientEntry = { ws, unsubscribe };
        this.wsClients.add(clientEntry);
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

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.requestedPort, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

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

    if (this.descriptorPath) {
      mkdirSync(path.dirname(this.descriptorPath), { recursive: true });
      writeFileSync(this.descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      chmodSync(this.descriptorPath, 0o600);
    }

    return descriptor;
  }

  async stop(): Promise<void> {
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

    if (req.method === "POST") {
      const parsedBody = await readJsonBody(req, this.maxBodyBytes);
      const existing = sessionId ? this.mcpSessions.get(sessionId) : undefined;
      if (existing) {
        await existing.transport.handleRequest(req, res, parsedBody);
        return;
      }
      if (!sessionId && isInitializeRequest(parsedBody)) {
        const mcpServer = createMcpServer(this.gateway, {
          actorId: ctx.actorId,
          ...(ctx.reportedActor !== undefined ? { reportedActor: ctx.reportedActor } : {}),
        });
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid) => {
            this.mcpSessions.set(sid, {
              transport,
              close: async () => {
                await transport.close();
                await mcpServer.close();
              },
            });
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
        this.gateway.recordExternalDenial(
          ctx.principal,
          ctx.actorId,
          "mcp.session",
          "http:POST:/mcp",
          `MCP session not found: ${sessionId}`,
          null,
          ctx.reportedActor,
        );
        sendJson(res, 404, {
          jsonrpc: "2.0",
          error: { code: -32001, message: "MCP session not found" },
          id: null,
        });
        return;
      }

      this.gateway.recordExternalDenial(
        ctx.principal,
        ctx.actorId,
        "mcp.session",
        "http:POST:/mcp",
        "Bad Request: No valid MCP session ID provided",
        null,
        ctx.reportedActor,
      );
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
        this.gateway.recordExternalDenial(
          ctx.principal,
          ctx.actorId,
          "mcp.session",
          `http:${req.method}:/mcp`,
          `MCP session not found: ${sessionId}`,
          null,
          ctx.reportedActor,
        );
        sendJson(res, 404, { error: "MCP session not found", code: "NOT_FOUND" });
        return;
      }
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
      const originHeader = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
      if (originHeader !== undefined) {
        if (!isAllowedLoopbackOrigin(originHeader)) {
          sendJson(res, 403, {
            error: `Cross-origin request rejected for origin: ${originHeader}`,
            code: "FORBIDDEN_ORIGIN",
          });
          return;
        }
        res.setHeader("access-control-allow-origin", originHeader);
        res.setHeader("vary", "Origin");
        res.setHeader(
          "access-control-allow-headers",
          "Authorization, Content-Type, Mcp-Session-Id",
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
        sendJson(res, 200, {
          ok: true,
          mode: this.mode,
          tradingMode: this.gateway.core.executionSeam.mode,
          tsUtc: this.now(),
        });
        return;
      }

      ctx = this.authenticateHttpRequest(req, pathname);

      if (pathname === "/mcp") {
        await this.handleMcpRequest(req, res, ctx);
        return;
      }

      if (/^\/api\/(?:orders?|trades?|executions?)(?:\/|$)/i.test(pathname)) {
        this.gateway.recordExternalDenial(
          ctx.principal,
          ctx.actorId,
          "execution.disabled",
          `http:${method}:${pathname}`,
          "Order and execution endpoints are disabled in Phase 1 (ADR-0005)",
          null,
          ctx.reportedActor,
        );
        sendJson(res, 403, {
          error: "Phase-1 execution endpoints are disabled (ADR-0005)",
          code: "PHASE1_EXECUTION_DISABLED",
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

      if (method === "GET" && pathname === "/api/bars") {
        const instrumentId = parseRequiredStringParam(url, "instrumentId");
        const timeframe = parseRequiredTimeframe(url.searchParams.get("timeframe"));
        const cutoffTs = parseOptionalInt(url.searchParams.get("cutoffTs"), "cutoffTs") ?? this.now();
        const limitBars = parseOptionalPositiveInt(url.searchParams.get("limitBars"), "limitBars") ?? 200;
        const beforeTs = parseOptionalInt(url.searchParams.get("beforeTs"), "beforeTs");
        const includeDerivatives = url.searchParams.get("includeDerivatives") !== "false";
        const view = await this.gateway.queryBars(ctx, {
          instrumentId,
          timeframe,
          cutoffTs,
          limitBars,
          ...(beforeTs !== undefined ? { beforeTs } : {}),
          includeDerivatives,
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

      if (method === "GET" && pathname === "/api/microstructure/latest") {
        const instrumentId = parseRequiredStringParam(url, "instrumentId");
        const limit = parseOptionalPositiveInt(url.searchParams.get("limit"), "limit") ?? 50;
        const state = await this.gateway.getMicrostructureState(ctx, instrumentId, limit);
        sendJson(res, 200, state);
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

      if (method === "POST" && pathname === "/api/streams/focus") {
        const body = (await readJsonObject(req, this.maxBodyBytes)) as unknown as Parameters<
          PermissionGateway["setFocusedStreams"]
        >[1];
        const result = await this.gateway.setFocusedStreams(ctx, body);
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
        const snapshot = await this.gateway.freezeSnapshot(
          ctx,
          {
            instrumentId: typeof body.instrumentId === "string" ? body.instrumentId : "",
            timeframe: body.timeframe as Timeframe,
            cutoffTs: typeof body.cutoffTs === "number" ? body.cutoffTs : this.now(),
            limitBars: typeof body.limitBars === "number" ? body.limitBars : 200,
            includeDerivatives:
              typeof body.includeDerivatives === "boolean" ? body.includeDerivatives : true,
            ...(typeof body.includeLiquidations === "boolean"
              ? { includeLiquidations: body.includeLiquidations }
              : {}),
            ...(typeof body.includeOrderBookSummaries === "boolean"
              ? { includeOrderBookSummaries: body.includeOrderBookSummaries }
              : {}),
          },
          (body.reason as SnapshotReason | undefined) ?? "MANUAL_VIEW",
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
        const deactivated = await this.gateway.deactivateOverlay(ctx, overlayId, snapshotId);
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
        const rules = await this.gateway.listAlertRules(ctx, instrumentId);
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

      if (method === "GET" && pathname === "/api/audit") {
        const limit = parseOptionalPositiveInt(url.searchParams.get("limit"), "limit");
        const principal = parseOptionalEnum<Principal>(
          url.searchParams.get("principal"),
          "principal",
          PrincipalSchema,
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
          sendJson(res, error.statusCode, { error: error.message, code: error.code });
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
