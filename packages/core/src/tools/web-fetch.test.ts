import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ToolRequest } from "@orchize/contracts";
import { executeWebFetch } from "./web-fetch.js";

describe("web_fetch safety boundary", () => {
  it("blocks local and credential-bearing URLs before network access", async () => {
    await assert.rejects(
      executeWebFetch(request("http://127.0.0.1:43110/api/state")),
      /private, loopback/
    );
    await assert.rejects(
      executeWebFetch(request("https://user:secret@example.com/")),
      /credentials/
    );
    await assert.rejects(
      executeWebFetch(request("file:///etc/passwd")),
      /HTTP\(S\)/
    );
  });
});

function request(url: string): ToolRequest {
  return {
    id: "web-1",
    taskId: "run-1",
    runId: "run-1",
    tool: "web_fetch",
    args: { url },
    summary: "Fetch public evidence",
    riskLevel: "low",
    trustPreset: "supervised",
    requiresApproval: true,
    createdAt: new Date().toISOString()
  };
}
