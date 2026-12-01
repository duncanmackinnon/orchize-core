import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ToolRequest } from "@orchize/contracts";
import { approvalReason } from "./approval-policy.js";

describe("approvalReason", () => {
  it("requires approval for supervised diffs", async () => {
    assert.ok(
      await approvalReason(
        request("apply_diff", { diff: "diff --git a/a b/a" })
      )
    );
  });

  it("requires approval for package installs and destructive commands", async () => {
    assert.ok(
      await approvalReason(
        request(
          "run_terminal",
          { command: "npm install zod" },
          "medium",
          "full_access"
        )
      )
    );
    assert.ok(
      await approvalReason(
        request(
          "run_terminal",
          { command: "git reset --hard" },
          "medium",
          "full_access"
        )
      )
    );
  });

  it("requires exact approval even for a low-risk host test run", async () => {
    assert.match(
      (await approvalReason(
        request("run_tests", { command: "npm test" }, "low")
      )) ?? "",
      /explicit approval/i
    );
  });
});

function request(
  tool: ToolRequest["tool"],
  args: Record<string, unknown>,
  riskLevel: ToolRequest["riskLevel"] = "medium",
  trustPreset: ToolRequest["trustPreset"] = "supervised"
): ToolRequest {
  return {
    id: "request",
    taskId: "task",
    tool,
    args,
    summary: "test",
    riskLevel,
    trustPreset,
    requiresApproval: false,
    createdAt: new Date().toISOString()
  };
}
