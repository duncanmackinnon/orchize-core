import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentTask, ProviderRequest, ProviderResponse } from "@orchize/contracts";
import type { RouterConfig } from "../config.js";
import { RouterRuntime } from "./router-runtime.js";
import { TelemetryStore } from "../telemetry/telemetry-store.js";

const records = Array.from({ length: 30 }, (_, index) => ({ id: index + 1, region: index % 2 ? "east" : "west", amount: 1000 + index * 7 }));
const prompt = `Total the amounts for the east region.\n\n\`\`\`json\n${JSON.stringify(records, null, 2)}\n\`\`\``;

async function fixture(contextMode: "apply" | "off", t: { after(fn: () => Promise<void>): void }) {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-chat-context-"));
  const config: RouterConfig = { host: "127.0.0.1", port: 0, mobileToken: "test", defaultProvider: "mock",
    dataDir: directory, mobileRoot: directory, runtimeDir: directory, maxTaskBudgetUsd: 0.5,
    spendLimits: { dailyUsd: 5, monthlyUsd: 100 }, models: { cheap: "cheap", mid: "mid", frontier: "frontier", judge: "judge" },
    optimization: { contextMode } as RouterConfig["optimization"] };
  const telemetry = await TelemetryStore.open(path.join(directory, "telemetry.sqlite"));
  const requests: ProviderRequest[] = [];
  const complete = async (request: ProviderRequest): Promise<ProviderResponse> => {
    requests.push(request);
    return { model: request.model, content: "East total: 15105.", latencyMs: 1, finishReason: "stop",
      usage: { inputTokens: request.messages.reduce((sum, m) => sum + m.content.length, 0), outputTokens: 5, totalCostUsd: 0 } };
  };
  const runtime = new RouterRuntime(config, { id: "mock", complete, isAvailable: () => true, listModels: async () => [] }, [], telemetry);
  const approved = new Set<string>();
  runtime.on("snapshot", snapshot => {
    for (const approval of snapshot.approvals) if (approval.status === "pending" && !approved.has(approval.id)) {
      approved.add(approval.id);
      queueMicrotask(() => void runtime.decideApproval(approval.id, "approved"));
    }
  });
  t.after(async () => { telemetry.close(); await rm(directory, { recursive: true, force: true }); });
  return { runtime, telemetry, requests };
}

async function terminal(task: AgentTask): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!["completed", "failed", "cancelled", "awaiting_spec_confirmation"].includes(task.status)) {
    if (Date.now() > deadline) throw new Error(`Task timed out at ${task.status}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

const options = { forcedRoute: { kind: "model" as const, id: "cheap" }, remoteNetworkApproved: true, trustPreset: "read_only" as const,
  budget: { maxInputTokens: 100_000, maxOutputTokens: 20_000, maxTurns: 6 } };

test("live dispatch compacts fenced chat data, keeps the stored turn verbatim, and shares the conversation cache key", async t => {
  const { runtime, telemetry, requests } = await fixture("apply", t);
  const root = await runtime.submitTask(prompt, options);
  await terminal(root);
  assert.equal(root.status, "completed", root.error);
  assert.equal(root.originalPrompt, prompt, "the durable request is never rewritten");
  const dispatched = requests.at(-1)!;
  const user = dispatched.messages.find(message => message.role === "user")!;
  assert.ok(user.content.startsWith("Total the amounts for the east region."));
  assert.match(user.content, /Lossless table form/);
  assert.ok(user.content.length < prompt.length * 0.7);
  assert.equal(dispatched.cacheKey, root.id);
  const event = telemetry.listRunEvents(root.id).find(item => item.type === "context.chat_compacted");
  assert.equal((event?.payload?.stats as { blocksCompacted: number }).blocksCompacted, 1);

  const followup = await runtime.continueTask(root.id, { message: "Now the west region.", includeResult: true, clientRequestId: "phone:chat-context-0001" });
  await terminal(followup);
  assert.equal(followup.status, "completed", followup.error);
  const next = requests.at(-1)!;
  assert.equal(next.cacheKey, root.id, "every turn of one conversation reuses the root cache key");
  const nextUser = next.messages.find(message => message.role === "user")!.content;
  assert.match(nextUser, /```previous-output\nEast total: 15105\.\n```/);
  assert.ok(!nextUser.includes("\"East total"), "previous output is fenced, not a JSON string literal");
});

test("contextMode off dispatches the chat turn unchanged (the measurement baseline)", async t => {
  const { runtime, requests } = await fixture("off", t);
  const root = await runtime.submitTask(prompt, options);
  await terminal(root);
  assert.equal(root.status, "completed", root.error);
  const user = requests.at(-1)!.messages.find(message => message.role === "user")!;
  assert.ok(user.content.includes(JSON.stringify(records, null, 2)));
});
