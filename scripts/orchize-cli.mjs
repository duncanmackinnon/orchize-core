#!/usr/bin/env node
/**
 * Orchize Open-Core CLI (`orchize demo | eval | gateway | inspect`)
 *
 * Zero-API-key local experience for inspecting zero-LLM routing, deterministic
 * shortcuts, output-contract cascade verification, opportunity-cost capacity
 * reserve holds, OpenAI-compatible gateway proxying, and durable SQLite receipts.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import {
  TelemetryStore,
  buildCascadeEscalationPrompt,
  createOrchizeCore,
  detectStrictOutputContract,
  inferCapacityPace,
  repairAndVerifyOutputContract,
  subscriptionReserveDecision
} from "../packages/core/dist/oss-index.js";
import { formatEvalMarkdown, runOrchizeOfflineEval } from "./orchize-eval.mjs";

const USAGE = `Orchize Open-Core CLI

Usage:
  orchize demo [--json]                Run 30-second offline demo ($0 spend, no API keys)
  orchize eval [--json]                Run 18-case 4-arm outcome-economics benchmark ($0 spend)
  orchize gateway [--port 4310]        Start local loopback OpenAI-compatible gateway + API
  orchize inspect [--data-dir <path>]  Inspect persisted SQLite receipts and outcome cost
`;

async function runDemo(jsonMode) {
  const dataDir = await mkdtemp(path.join(tmpdir(), "orchize-cli-demo-"));
  const authToken = "orchize-demo-loopback-token-0001";
  const steps = [];

  try {
    const core = await createOrchizeCore({
      dataDir,
      host: "127.0.0.1",
      port: 0,
      authToken,
      includeStandardProviders: false,
      includeMockProvider: true
    });
    const bound = await core.start();

    try {
      // 1. Auth boundary verification
      const unauthRes = await fetch(`${bound.url}/orchize/v1/receipts`);
      assert.equal(unauthRes.status, 401);
      steps.push({
        step: "1. Auth boundary",
        route: "loopback_http",
        status: "401 rejected unauthenticated read",
        tokens: 0,
        cashUsd: 0
      });

      const headers = {
        Authorization: `Bearer ${bound.token}`,
        "Content-Type": "application/json"
      };

      // 2. Deterministic zero-token invoice reconciliation
      const invoiceRes = await fetch(`${bound.url}/orchize/v1/tasks`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          prompt:
            "Compare invoices of USD 42.15 and USD 39.90 against a purchase order for USD 42.15. Flag the discrepancy."
        })
      });
      assert.equal(invoiceRes.status, 201);
      const invoiceBody = await invoiceRes.json();
      assert.equal(invoiceBody.deterministic, true);
      assert.equal(invoiceBody.task.costUsd, 0);
      steps.push({
        step: "2. Deterministic invoice check",
        route: `local/${invoiceBody.executor}`,
        status: invoiceBody.task.status,
        tokens: 0,
        cashUsd: 0,
        detail: invoiceBody.task.result
      });

      // 3. Deterministic zero-token arithmetic median
      const medianRes = await fetch(`${bound.url}/orchize/v1/tasks`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          prompt: "Find the median of -8, 14, 2, 5, 3, 7."
        })
      });
      assert.equal(medianRes.status, 201);
      const medianBody = await medianRes.json();
      assert.equal(medianBody.deterministic, true);
      steps.push({
        step: "3. Deterministic median",
        route: `local/${medianBody.executor}`,
        status: medianBody.task.status,
        tokens: 0,
        cashUsd: 0,
        detail: medianBody.task.result
      });

      // 4. Zero-LLM pre-inference route preview
      const previewRes = await fetch(`${bound.url}/orchize/v1/route/preview`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          prompt:
            "Classify these three customer tickets into billing, access, or delivery and return only a JSON array."
        })
      });
      assert.equal(previewRes.status, 200);
      const preview = await previewRes.json();
      steps.push({
        step: "4. Zero-LLM route preview",
        route: preview.routePlan?.models?.[0]
          ? `${preview.routePlan.models[0].provider}/${preview.routePlan.models[0].id}`
          : preview.routePlan?.strategy ?? "local_policy",
        status: `difficulty=${preview.effortEstimate?.difficultyTier ?? "unknown"}`,
        tokens: 0,
        cashUsd: 0,
        detail: preview.routePlan?.rationale
      });

      // 5. Output-contract repair & bounded cascade escalation
      const contract = detectStrictOutputContract(
        "Return only a JSON object with keys id and status.",
        "json"
      );
      const fenced = repairAndVerifyOutputContract(
        '```json\n{"id":"INV-902","status":"paid"}\n```',
        contract
      );
      assert.equal(fenced.valid, true);
      assert.equal(fenced.repaired, true);
      const broken = repairAndVerifyOutputContract(
        'Sure! Here is the JSON: {"id": "INV-902"',
        contract
      );
      assert.equal(broken.valid, false);
      const escalationHint = buildCascadeEscalationPrompt(
        broken.failureReason ?? "Invalid JSON",
        contract
      );
      steps.push({
        step: "5. Output-contract cascade",
        route: "verifier/output-contract-cascade",
        status: `fenced=repaired(0 tok), broken=escalate`,
        tokens: 0,
        cashUsd: 0,
        detail: escalationHint.slice(0, 120)
      });

      // 6. Opportunity-cost capacity pacing & 1% reserve hold
      const now = new Date();
      const resetsAt = new Date(now.getTime() + 90 * 60_000).toISOString();
      const stressedWindow = {
        id: "5h",
        kind: "rolling",
        windowDurationMinutes: 300,
        usedPercent: 0.99,
        remainingPercent: 0.01,
        resetsAt,
        observedAt: now.toISOString()
      };
      const pace = inferCapacityPace(stressedWindow, now);
      const reserve = subscriptionReserveDecision(
        {
          id: "demo-measurement",
          sourceId: "capacity:demo-subscription",
          provider: "openai",
          integrationId: "demo_quota_reader",
          status: "connected",
          windows: [stressedWindow],
          observedAt: now.toISOString()
        },
        now
      );
      assert.equal(reserve.state, "held");
      assert.equal(pace.status, "exhausted");
      steps.push({
        step: "6. 1% quota reserve hold",
        route: "capacity/subscription-reserve",
        status: `state=${reserve.state}, pace=${pace.status}`,
        tokens: 0,
        cashUsd: 0,
        detail: `Held window=${reserve.hold.blockingWindowIds.join(",")} until measured reset`
      });

      // 7. OpenAI-compatible loopback gateway call (offline mock)
      const gwRes = await fetch(`${bound.url}/v1/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: "mock-cheap",
          messages: [
            { role: "user", content: "Return a concise health summary." }
          ]
        })
      });
      assert.equal(gwRes.status, 200);
      const gwBody = await gwRes.json();
      steps.push({
        step: "7. OpenAI gateway (/v1)",
        route: `gateway/${gwBody.model ?? "mock-cheap"}`,
        status: "200 ok",
        tokens:
          (gwBody.usage?.prompt_tokens ?? 0) +
          (gwBody.usage?.completion_tokens ?? 0),
        cashUsd: 0
      });
    } finally {
      await core.close();
    }

    // 8. Restart against same SQLite WAL directory and verify receipt persistence
    const restarted = await createOrchizeCore({
      dataDir,
      host: "127.0.0.1",
      port: 0,
      authToken,
      includeStandardProviders: false,
      includeMockProvider: true
    });
    const rebound = await restarted.start();
    let recoveredReceipts;
    try {
      const recRes = await fetch(`${rebound.url}/orchize/v1/receipts`, {
        headers: { Authorization: `Bearer ${rebound.token}` }
      });
      assert.equal(recRes.status, 200);
      recoveredReceipts = await recRes.json();
      assert.equal(recoveredReceipts.totals.totalTasks, 2);
      assert.equal(recoveredReceipts.totals.deterministicZeroToken, 2);
      assert.ok(recoveredReceipts.gatewayObservations.length >= 1);
      steps.push({
        step: "8. SQLite restart recovery",
        route: "sqlite-wal/receipts",
        status: `${recoveredReceipts.totals.totalTasks} tasks + ${recoveredReceipts.gatewayObservations.length} gw obs recovered`,
        tokens: 0,
        cashUsd: 0
      });
    } finally {
      await restarted.close();
    }

    const summary = {
      ok: true,
      mode: "offline_demo",
      actualProviderSpendUsd: 0,
      steps,
      recoveredTotals: recoveredReceipts.totals
    };

    if (jsonMode) {
      console.log(JSON.stringify(summary, null, 2));
      return;
    }

    console.log("Orchize Open-Core — Offline Demo ($0.00 provider spend)\n");
    console.log(
      `${"Step".padEnd(32)} | ${"Route / Subsystem".padEnd(34)} | ${"Outcome".padEnd(36)} | Tokens | Cash`
    );
    console.log("-".repeat(122));
    for (const row of steps) {
      console.log(
        `${row.step.padEnd(32)} | ${row.route.slice(0, 34).padEnd(34)} | ${row.status.slice(0, 36).padEnd(36)} | ${String(row.tokens).padStart(6)} | $${row.cashUsd.toFixed(4)}`
      );
    }
    console.log(
      `\nVerified: 401 auth enforcement, 2 deterministic 0-token tasks, zero-LLM admission, contract repair/cascade, 1% reserve hold, OpenAI gateway, and SQLite restart durability.`
    );
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
}

async function runGateway(args) {
  const portArg = readFlag(args, "--port");
  const port = portArg ? Number(portArg) : 4310;
  const dataDir =
    readFlag(args, "--data-dir") ?? path.join(homedir(), ".orchize", "core");
  const core = await createOrchizeCore({
    dataDir,
    host: "127.0.0.1",
    port: Number.isFinite(port) ? port : 4310,
    includeStandardProviders: true,
    includeMockProvider: true
  });
  const bound = await core.start();
  const ready = core.providers
    .listProviders()
    .filter((p) => p.isAvailable())
    .map((p) => p.id);

  console.log(`Orchize Open-Core Gateway listening on ${bound.url}`);
  console.log(`  OpenAI Base URL: ${bound.url}/v1`);
  console.log(`  Orchize API:     ${bound.url}/orchize/v1`);
  console.log(`  Bearer Token:    ${bound.token}`);
  console.log(`  SQLite Ledger:   ${path.join(dataDir, "telemetry.sqlite")}`);
  console.log(`  Ready Providers: ${ready.join(", ")}`);
  console.log(`Press Ctrl+C to stop.`);

  const shutdown = async () => {
    await core.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function runInspect(args, jsonMode) {
  const dataDir =
    readFlag(args, "--data-dir") ?? path.join(homedir(), ".orchize", "core");
  const dbPath = path.join(dataDir, "telemetry.sqlite");
  const telemetry = await TelemetryStore.open(dbPath);
  try {
    const tasks = telemetry.listTasks();
    const completed = tasks.filter((t) => t.status === "completed").length;
    const totalCashUsd = tasks.reduce((sum, t) => sum + t.costUsd, 0);
    const report = {
      dbPath,
      totalTasks: tasks.length,
      completedTasks: completed,
      totalCashUsd: Number(totalCashUsd.toFixed(6)),
      costPerCompletedTaskUsd:
        completed > 0 ? Number((totalCashUsd / completed).toFixed(6)) : null,
      recentTasks: tasks.slice(0, 15).map((t) => ({
        id: t.id,
        status: t.status,
        strategy: t.routePlan?.strategy ?? "unknown",
        costUsd: t.costUsd,
        inputTokens: t.inputTokens,
        outputTokens: t.outputTokens,
        prompt: t.originalPrompt.slice(0, 80)
      }))
    };
    if (jsonMode) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`Orchize SQLite Ledger: ${dbPath}`);
      console.log(
        `Tasks: ${report.totalTasks} total, ${report.completedTasks} completed, $${report.totalCashUsd.toFixed(4)} total cash`
      );
      for (const t of report.recentTasks) {
        console.log(
          `  [${t.status.padEnd(9)}] ${t.strategy.padEnd(14)} $${t.costUsd.toFixed(4)} (${t.inputTokens}+${t.outputTokens} tok) ${t.prompt}`
        );
      }
    }
  } finally {
    telemetry.close();
  }
}

function readFlag(args, flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

async function main() {
  const args = process.argv.slice(2);
  const command = args[0] ?? "help";
  const jsonMode = args.includes("--json");

  if (command === "demo") {
    await runDemo(jsonMode);
  } else if (command === "eval") {
    const report = runOrchizeOfflineEval();
    console.log(jsonMode ? JSON.stringify(report, null, 2) : formatEvalMarkdown(report));
  } else if (command === "gateway") {
    await runGateway(args.slice(1));
  } else if (command === "inspect") {
    await runInspect(args.slice(1), jsonMode);
  } else {
    console.log(USAGE);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(1);
});
