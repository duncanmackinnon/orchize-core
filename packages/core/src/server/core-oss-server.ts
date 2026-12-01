import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse
} from "node:http";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type {
  AgentTask,
  ApprovalScope,
  PrePromptEstimateRequest,
  RouterSnapshot
} from "@orchize/contracts";
import type { RouterConfig } from "../config.js";
import type {
  RouterRuntime,
  SubmitTaskOptions
} from "../runtime/router-runtime.js";

type CoreControlAction = Parameters<RouterRuntime["controlTask"]>[1];
import type { TelemetryStore } from "../telemetry/telemetry-store.js";
import type { ProviderRegistry } from "../providers/provider-registry.js";
import type {
  AnthropicMessagesBody,
  ChatCompletionBody,
  GatewayService,
  ResponsesBody
} from "../gateway/gateway-service.js";
import type { CapacityService } from "../capacity/capacity-service.js";
import type { WorkspaceService } from "../workspaces/workspace-service.js";
import { localArithmetic } from "../execution/local-arithmetic.js";
import { buildUsageLedgerReport } from "../capacity/quota-burn-calibrator.js";

const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

export interface OrchizeServerExtensionContext {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  readJson: <T = Record<string, unknown>>() => Promise<T>;
  sendJson: (status: number, payload: unknown) => void;
}

/**
 * Extension point for commercial or custom route plugins. Extensions run only
 * after `OrchizeCoreServer` has verified the bearer token on loopback.
 */
export interface OrchizeServerExtension {
  readonly id: string;
  handle(context: OrchizeServerExtensionContext): Promise<boolean>;
}

export interface OrchizeCoreServerOptions {
  config: RouterConfig;
  runtime: RouterRuntime;
  telemetry: TelemetryStore;
  providers: ProviderRegistry;
  gateway: GatewayService;
  capacity?: CapacityService;
  workspaces?: WorkspaceService;
  extensions?: OrchizeServerExtension[];
  /** Explicit opt-in required to bind beyond IPv4/IPv6 loopback. */
  allowNonLoopbackBind?: boolean;
  version?: string;
}

/**
 * Minimal, auditable Open-Core HTTP server for Orchize.
 *
 * Security defaults:
 * - Binds to loopback (`127.0.0.1`) unless `allowNonLoopbackBind` is explicitly enabled.
 * - Requires constant-time Bearer token auth on every endpoint except liveness `/orchize/v1/health`.
 * - Sets `Cache-Control: no-store` on all authenticated responses.
 * - Keeps private/enterprise surfaces cleanly decoupled behind `OrchizeServerExtension`.
 */
export class OrchizeCoreServer {
  readonly server: Server;
  private readonly authToken: string;
  private readonly extensions: OrchizeServerExtension[];
  private readonly version: string;

  constructor(private readonly deps: OrchizeCoreServerOptions) {
    this.authToken =
      deps.config.mobileToken?.trim() || randomBytes(32).toString("hex");
    this.extensions = [...(deps.extensions ?? [])];
    this.version = deps.version ?? "0.1.0";
    this.server = createServer((request, response) => {
      void this.handleHttp(request, response);
    });
  }

  get token(): string {
    return this.authToken;
  }

  registerExtension(extension: OrchizeServerExtension): void {
    this.extensions.push(extension);
  }

  async listen(): Promise<{ host: string; port: number; url: string }> {
    const host = this.deps.config.host || "127.0.0.1";
    if (!this.deps.allowNonLoopbackBind && !LOOPBACK_HOSTS.has(host)) {
      throw new Error(
        `Refusing to bind OrchizeCoreServer to non-loopback host "${host}" without allowNonLoopbackBind: true.`
      );
    }
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.deps.config.port, host, () => {
        this.server.off("error", reject);
        resolve();
      });
    });
    const address = this.server.address();
    if (!address || typeof address === "string") {
      throw new Error("OrchizeCoreServer failed to obtain a TCP listening address.");
    }
    const boundHost =
      address.address === "::1" ? "[::1]" : address.address || host;
    return {
      host: address.address,
      port: address.port,
      url: `http://${boundHost}:${address.port}`
    };
  }

  async close(): Promise<void> {
    if (!this.server.listening) return;
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => (error ? reject(error) : resolve()));
    });
  }

  private async handleHttp(
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> {
    const url = new URL(
      request.url ?? "/",
      `http://${request.headers.host ?? "127.0.0.1"}`
    );
    const pathname = normalizePath(url.pathname);

    try {
      if (request.method === "GET" && (pathname === "/health" || pathname === "/api/health")) {
        this.sendJson(response, 200, {
          ok: true,
          service: "orchize-core",
          version: this.version,
          providers: this.deps.providers
            .listProviders()
            .filter((provider) => provider.isAvailable())
            .map((provider) => provider.id)
        });
        return;
      }

      if (!this.isAuthorized(request)) {
        response.setHeader("WWW-Authenticate", 'Bearer realm="orchize-core"');
        this.sendJson(response, 401, {
          error: "Bearer authentication is required."
        });
        return;
      }

      response.setHeader("Cache-Control", "no-store");

      if (request.method === "GET" && pathname === "/snapshot") {
        const snapshot: RouterSnapshot = this.deps.runtime.getSnapshot();
        this.sendJson(response, 200, snapshot);
        return;
      }

      if (request.method === "GET" && pathname === "/models") {
        this.sendJson(response, 200, {
          providers: this.deps.providers.listProviders().map((provider) => ({
            id: provider.id,
            available: provider.isAvailable()
          })),
          models: this.deps.providers.listModels()
        });
        return;
      }

      if (request.method === "POST" && pathname === "/route/preview") {
        const body = await readJsonBody<PrePromptEstimateRequest>(request);
        const estimate = await this.deps.gateway.estimate(body);
        this.sendJson(response, 200, estimate);
        return;
      }

      if (request.method === "GET" && pathname === "/tasks") {
        const limit = clampInt(url.searchParams.get("limit"), 50, 1, 500);
        const tasks = this.deps.telemetry.listTasks().slice(0, limit);
        this.sendJson(response, 200, { tasks });
        return;
      }

      if (request.method === "POST" && pathname === "/tasks") {
        const body = await readJsonBody<
          { prompt?: string; deterministicShortcut?: boolean } & SubmitTaskOptions
        >(request);
        const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
        if (!prompt) {
          this.sendJson(response, 400, { error: "Task prompt is required." });
          return;
        }
        if (
          body.deterministicShortcut !== false &&
          !body.forcedRoute &&
          !body.contextTrial
        ) {
          const deterministic = localArithmetic(prompt);
          if (deterministic) {
            const task = await this.persistDeterministicTask(prompt, deterministic);
            this.sendJson(response, 201, {
              task,
              deterministic: true,
              executor: deterministic.executor,
              evidence: deterministic.evidence
            });
            return;
          }
        }
        const task = await this.deps.runtime.submitTask(prompt, body);
        this.sendJson(response, 201, { task, deterministic: false });
        return;
      }

      const taskMatch = pathname.match(/^\/tasks\/([^/]+)$/);
      if (request.method === "GET" && taskMatch) {
        const taskId = decodeURIComponent(taskMatch[1]!);
        const details = this.deps.runtime.getRunDetails(taskId);
        this.sendJson(response, 200, details);
        return;
      }

      const controlMatch = pathname.match(/^\/tasks\/([^/]+)\/control$/);
      if (request.method === "POST" && controlMatch) {
        const taskId = decodeURIComponent(controlMatch[1]!);
        const body = await readJsonBody<{ action?: CoreControlAction }>(request);
        if (!body.action) {
          this.sendJson(response, 400, { error: "Control action is required." });
          return;
        }
        await this.deps.runtime.controlTask(taskId, body.action);
        this.sendJson(response, 200, { ok: true, taskId, action: body.action });
        return;
      }

      const approvalMatch = pathname.match(/^\/approvals\/([^/]+)$/);
      if (request.method === "POST" && approvalMatch) {
        const approvalId = decodeURIComponent(approvalMatch[1]!);
        const body = await readJsonBody<{
          decision?: "approved" | "rejected";
          scope?: ApprovalScope;
          feedback?: string;
        }>(request);
        if (body.decision !== "approved" && body.decision !== "rejected") {
          this.sendJson(response, 400, {
            error: 'Decision must be "approved" or "rejected".'
          });
          return;
        }
        await this.deps.runtime.decideApproval(
          approvalId,
          body.decision,
          body.scope ?? "once",
          body.feedback
        );
        this.sendJson(response, 200, {
          ok: true,
          approvalId,
          decision: body.decision
        });
        return;
      }

      if (request.method === "GET" && pathname === "/receipts") {
        const limit = clampInt(url.searchParams.get("limit"), 100, 1, 500);
        const tasks = this.deps.telemetry.listTasks().slice(0, limit);
        const gatewayObservations = this.deps.gateway.observations(limit);
        const totals = summarizeReceipts(tasks);
        this.sendJson(response, 200, {
          generatedAt: new Date().toISOString(),
          totals,
          receipts: tasks.map((task) => ({
            taskId: task.id,
            status: task.status,
            prompt: task.originalPrompt,
            strategy: task.routePlan?.strategy ?? "deterministic_local",
            models: task.routePlan?.models ?? [],
            cashCostBasis: task.routePlan?.cashCostBasis ?? "deterministic_zero_cost",
            costUsd: task.costUsd,
            inputTokens: task.inputTokens,
            outputTokens: task.outputTokens,
            turns: task.turns,
            toolCalls: task.toolCalls,
            result: task.result,
            error: task.error,
            createdAt: task.createdAt,
            completedAt: task.completedAt
          })),
          gatewayObservations
        });
        return;
      }

      if (request.method === "GET" && pathname === "/gateway/savings") {
        this.sendJson(response, 200, this.deps.gateway.savingsReport());
        return;
      }

      if (request.method === "GET" && pathname === "/capacity") {
        const snapshot = this.deps.capacity?.snapshot() ?? null;
        const calibrations = this.deps.telemetry.listProviderBurnCalibrations();
        const usageLedger = buildUsageLedgerReport(
          this.deps.telemetry.listLocalUsageEvents({ limit: 500 }),
          this.deps.telemetry.listCapacityProviderMeasurements(200)
        );
        this.sendJson(response, 200, {
          snapshot,
          calibrations,
          usageLedger
        });
        return;
      }

      if (request.method === "GET" && pathname === "/workspaces") {
        const workspaces = this.deps.workspaces
          ? this.deps.workspaces.snapshot()
          : { workspaces: [], updatedAt: new Date().toISOString() };
        this.sendJson(response, 200, workspaces);
        return;
      }

      if (request.method === "POST" && pathname === "/workspaces") {
        if (!this.deps.workspaces) {
          this.sendJson(response, 501, {
            error: "Workspace service is not enabled on this server."
          });
          return;
        }
        const body = await readJsonBody<{
          path?: string;
          name?: string;
          makeActive?: boolean;
        }>(request);
        if (!body.path?.trim()) {
          this.sendJson(response, 400, { error: "Workspace path is required." });
          return;
        }
        const attached = await this.deps.workspaces.attach(
          { path: body.path, name: body.name, makeActive: body.makeActive },
          "cli"
        );
        this.sendJson(response, 201, attached);
        return;
      }

      // OpenAI & Anthropic compatible gateway surfaces
      if (request.method === "POST" && url.pathname === "/v1/chat/completions") {
        const body = await readJsonBody<ChatCompletionBody>(request);
        if (body.stream) {
          response.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-store",
            Connection: "keep-alive"
          });
          await this.deps.gateway.streamChatCompletions(
            body,
            request.headers,
            (chunk) => response.write(chunk)
          );
          response.end();
          return;
        }
        const result = await this.deps.gateway.chatCompletions(
          body,
          request.headers
        );
        this.sendJson(response, 200, result);
        return;
      }

      if (request.method === "POST" && url.pathname === "/v1/responses") {
        const body = await readJsonBody<ResponsesBody>(request);
        if (body.stream) {
          response.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-store",
            Connection: "keep-alive"
          });
          await this.deps.gateway.streamResponses(
            body,
            request.headers,
            (chunk) => response.write(chunk)
          );
          response.end();
          return;
        }
        const result = await this.deps.gateway.responses(body, request.headers);
        this.sendJson(response, 200, result);
        return;
      }

      if (request.method === "POST" && url.pathname === "/v1/messages") {
        const body = await readJsonBody<AnthropicMessagesBody>(request);
        if (body.stream) {
          response.writeHead(200, {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-store",
            Connection: "keep-alive"
          });
          await this.deps.gateway.streamAnthropicMessages(
            body,
            request.headers,
            (chunk) => response.write(chunk)
          );
          response.end();
          return;
        }
        const result = await this.deps.gateway.anthropicMessages(
          body,
          request.headers
        );
        this.sendJson(response, 200, result);
        return;
      }

      for (const extension of this.extensions) {
        const handled = await extension.handle({
          request,
          response,
          url,
          readJson: <T = Record<string, unknown>>() => readJsonBody<T>(request),
          sendJson: (status, payload) => this.sendJson(response, status, payload)
        });
        if (handled) return;
      }

      this.sendJson(response, 404, {
        error: `Route not found: ${request.method} ${url.pathname}`
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status =
        /not found/i.test(message)
          ? 404
          : /too large/i.test(message)
            ? 413
            : /invalid|required|malformed|unexpected token|json/i.test(message)
              ? 400
              : 500;
      if (!response.headersSent) {
        this.sendJson(response, status, { error: message });
      } else {
        response.end();
      }
    }
  }

  private async persistDeterministicTask(
    prompt: string,
    deterministic: NonNullable<ReturnType<typeof localArithmetic>>
  ): Promise<AgentTask> {
    const now = new Date().toISOString();
    const id = randomUUID();
    const task: AgentTask = {
      id,
      prompt,
      originalPrompt: prompt,
      status: "completed",
      trustPreset: "read_only",
      environmentKind: "local_checkout",
      workspaceAccess: "none",
      remoteNetworkApproved: false,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      turns: 0,
      toolCalls: 0,
      retryCount: 0,
      controllerRole: "controller",
      activeRoles: [],
      budget: {
        maxInputTokens: 0,
        maxOutputTokens: 0,
        maxTurns: 0,
        maxToolCalls: 0,
        maxCostUsd: 0,
        maxWallTimeMs: 5_000
      },
      result: deterministic.summary,
      routePlan: {
        id: randomUUID(),
        domain: deterministic.domain,
        taskType: deterministic.taskType,
        riskLevel: "low",
        strategy: "no_model",
        modelStrategy: "single_model",
        models: [],
        maxBudgetUsd: 0,
        confidenceTarget: 1,
        contextStrategy: "minimal",
        requiresApproval: false,
        expectedQuality: 1,
        expectedCostUsd: 0,
        expectedLatencyMs: 1,
        rationale: `${deterministic.executor}: ${deterministic.rationale}`,
        candidates: [],
        shadowCandidates: [],
        createdAt: now
      },
      createdAt: now,
      startedAt: now,
      completedAt: now,
      updatedAt: now
    };
    await this.deps.telemetry.saveTask(task);
    await this.deps.telemetry.appendRunEvent({
      id: randomUUID(),
      runId: id,
      sequence: 1,
      type: "route.deterministic_completed",
      timestamp: now,
      payload: {
        executor: deterministic.executor,
        kind: deterministic.kind,
        evidence: deterministic.evidence,
        modelCalls: 0,
        tokens: 0,
        costUsd: 0
      }
    });
    return task;
  }

  private isAuthorized(request: IncomingMessage): boolean {
    const auth = request.headers.authorization;
    if (!auth?.startsWith("Bearer ")) return false;
    const supplied = auth.slice("Bearer ".length).trim();
    if (!supplied) return false;
    const a = Buffer.from(supplied, "utf8");
    const b = Buffer.from(this.authToken, "utf8");
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  private sendJson(
    response: ServerResponse,
    status: number,
    payload: unknown
  ): void {
    const body = JSON.stringify(payload);
    response.statusCode = status;
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.setHeader("Content-Length", Buffer.byteLength(body));
    response.end(body);
  }
}

function normalizePath(pathname: string): string {
  if (pathname.startsWith("/orchize/v1/")) {
    return pathname.slice("/orchize/v1".length);
  }
  if (pathname.startsWith("/api/")) {
    return pathname.slice("/api".length);
  }
  return pathname;
}

function clampInt(
  raw: string | null,
  fallback: number,
  min: number,
  max: number
): number {
  if (raw === null || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

function summarizeReceipts(tasks: AgentTask[]) {
  let completed = 0;
  let failed = 0;
  let heldOrPaused = 0;
  let deterministicZeroToken = 0;
  let totalCashUsd = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  for (const task of tasks) {
    if (task.status === "completed") completed++;
    else if (task.status === "failed" || task.status === "cancelled") failed++;
    else if (task.status === "paused" || task.status === "waiting_for_approval") {
      heldOrPaused++;
    }
    if (
      task.status === "completed" &&
      task.inputTokens === 0 &&
      task.outputTokens === 0 &&
      task.turns === 0
    ) {
      deterministicZeroToken++;
    }
    totalCashUsd += task.costUsd;
    totalInputTokens += task.inputTokens;
    totalOutputTokens += task.outputTokens;
  }
  return {
    totalTasks: tasks.length,
    completed,
    failed,
    heldOrPaused,
    deterministicZeroToken,
    totalCashUsd: Number(totalCashUsd.toFixed(6)),
    costPerCompletedTaskUsd:
      completed > 0 ? Number((totalCashUsd / completed).toFixed(6)) : null,
    totalInputTokens,
    totalOutputTokens
  };
}

async function readJsonBody<T>(request: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.length;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      throw new Error(`Request body too large (limit ${MAX_JSON_BODY_BYTES} bytes).`);
    }
    chunks.push(buffer);
  }
  if (totalBytes === 0) return {} as T;
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
}
