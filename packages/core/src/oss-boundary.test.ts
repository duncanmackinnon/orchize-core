import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createOrchizeCore, type OrchizeServerExtension } from "./oss-index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = path.resolve(HERE, "../src");

/**
 * Private / commercial module prefixes that MUST NEVER be imported by any
 * Open-Source Core module. Keeps the strict open-core boundary enforceable in CI.
 */
const PRIVATE_MODULE_PATTERNS = [
  "capabilities/capability-source-adapters",
  "capabilities/refresh-cli",
  "google/",
  "outcomes/google-workspace-executor",
  "specialization/",
  "projects/",
  "mobile/",
  "advisor/",
  "codex-cli-provider",
  "codex-model-catalog",
  "antigravity-cli-provider",
  "subscription-runtime-provider",
  "antigravity-session",
  "codex-rate-limit-reader",
  "google-ai-rate-limit-reader",
  "local-usage-ingestor"
];

const PRIVATE_TOP_DIRS = new Set([
  "google",
  "specialization",
  "projects",
  "mobile",
  "advisor"
]);

const PRIVATE_EXACT_FILES = new Set([
  "index.ts",
  "server/router-server.ts",
  "outcomes/google-workspace-executor.ts"
]);

async function collectTsFiles(dir: string): Promise<string[]> {
  const results: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await collectTsFiles(full)));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      results.push(full);
    }
  }
  return results;
}

describe("Open-Core architectural boundary", () => {
  it("contains zero imports from private or commercial modules across all OSS core files", async () => {
    const files = await collectTsFiles(SRC_ROOT);
    const leaks: string[] = [];
    for (const file of files) {
      const rel = path.relative(SRC_ROOT, file).replace(/\\/g, "/");
      const top = rel.split("/")[0] ?? "";
      if (
        PRIVATE_TOP_DIRS.has(top) ||
        PRIVATE_EXACT_FILES.has(rel) ||
        PRIVATE_MODULE_PATTERNS.some((pattern) => rel.includes(pattern))
      ) {
        continue;
      }
      const text = await readFile(file, "utf8");
      const specifierPattern =
        /(?:\bfrom\s+["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\))/g;
      for (const match of text.matchAll(specifierPattern)) {
        const specifier = match[1] ?? match[2] ?? "";
        if (PRIVATE_MODULE_PATTERNS.some((pattern) => specifier.includes(pattern))) {
          const lineNo = text.slice(0, match.index ?? 0).split(/\r?\n/).length;
          leaks.push(`${rel}:${lineNo}: imports "${specifier}"`);
        }
      }
    }
    assert.deepEqual(
      leaks,
      [],
      `Open-core boundary violated by private imports:\n${leaks.join("\n")}`
    );
  });

  it("boots OrchizeCoreServer offline, enforces Bearer auth, executes deterministic zero-token + mock tasks, serves OpenAI gateway, mounts extensions, and recovers SQLite receipts after restart", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "orchize-oss-core-"));
    try {
      const customExtension: OrchizeServerExtension = {
        id: "test-commercial-extension",
        async handle({ request, url, sendJson }) {
          if (request.method === "GET" && url.pathname === "/orchize/v1/ext/ping") {
            sendJson(200, { extension: "mounted", ok: true });
            return true;
          }
          return false;
        }
      };

      const instance = await createOrchizeCore({
        dataDir,
        port: 0,
        authToken: "test-oss-core-token-1234567890",
        includeStandardProviders: false,
        includeMockProvider: true,
        extensions: [customExtension]
      });

      const { url, token } = await instance.start();
      try {
        // 1. Unauthenticated health succeeds, unauthenticated receipts fail with 401
        const health = await fetch(`${url}/orchize/v1/health`);
        assert.equal(health.status, 200);
        const healthJson = (await health.json()) as { ok: boolean; service: string };
        assert.equal(healthJson.ok, true);
        assert.equal(healthJson.service, "orchize-core");

        const unauth = await fetch(`${url}/orchize/v1/receipts`);
        assert.equal(unauth.status, 401);

        const authHeaders = {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json"
        };

        // 2. Deterministic zero-token shortcut completes with 0 tokens and $0
        const detRes = await fetch(`${url}/orchize/v1/tasks`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            prompt:
              "Compare invoices of USD 42.15 and USD 39.90 against a purchase order for USD 42.15. Flag the discrepancy."
          })
        });
        assert.equal(detRes.status, 201);
        const detBody = (await detRes.json()) as {
          deterministic: boolean;
          task: { id: string; status: string; inputTokens: number; outputTokens: number; costUsd: number; result?: string };
        };
        assert.equal(detBody.deterministic, true);
        assert.equal(detBody.task.status, "completed");
        assert.equal(detBody.task.inputTokens, 0);
        assert.equal(detBody.task.outputTokens, 0);
        assert.equal(detBody.task.costUsd, 0);
        assert.match(detBody.task.result ?? "", /2\.25/);

        // 3. OpenAI-compatible gateway completes against offline mock provider
        const gwRes = await fetch(`${url}/v1/chat/completions`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            model: "mock-cheap",
            messages: [{ role: "user", content: "Summarize status in one line." }]
          })
        });
        assert.equal(gwRes.status, 200);
        const gwJson = (await gwRes.json()) as { choices?: Array<{ message?: { content?: string } }> };
        assert.ok(gwJson.choices?.[0]?.message?.content);

        // 4. Mounted extension route works behind bearer auth
        const extRes = await fetch(`${url}/orchize/v1/ext/ping`, {
          headers: authHeaders
        });
        assert.equal(extRes.status, 200);
        assert.deepEqual(await extRes.json(), { extension: "mounted", ok: true });
      } finally {
        await instance.close();
      }

      // 5. Restart fresh instance against the same SQLite directory and verify receipt recovery
      const restarted = await createOrchizeCore({
        dataDir,
        port: 0,
        authToken: "test-oss-core-token-1234567890",
        includeStandardProviders: false,
        includeMockProvider: true
      });
      const restartedBound = await restarted.start();
      try {
        const receiptsRes = await fetch(`${restartedBound.url}/orchize/v1/receipts`, {
          headers: { Authorization: `Bearer ${restartedBound.token}` }
        });
        assert.equal(receiptsRes.status, 200);
        assert.equal(receiptsRes.headers.get("cache-control"), "no-store");
        const receiptsBody = (await receiptsRes.json()) as {
          totals: { totalTasks: number; deterministicZeroToken: number; totalCashUsd: number };
          gatewayObservations: unknown[];
        };
        assert.equal(receiptsBody.totals.totalTasks, 1);
        assert.equal(receiptsBody.totals.deterministicZeroToken, 1);
        assert.equal(receiptsBody.totals.totalCashUsd, 0);
        assert.ok(receiptsBody.gatewayObservations.length >= 1);
      } finally {
        await restarted.close();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
