import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ExternalToolCatalog } from "./external-tools.js";

describe("ExternalToolCatalog", () => {
  it("lists installed and setup-required UI tools without executing commands", () => {
    const catalog = new ExternalToolCatalog();
    const snapshot = catalog.snapshot();
    assert.ok(snapshot.tools.some((tool) => tool.id === "ui-ux-pro-max"));
    assert.ok(snapshot.tools.some((tool) => tool.id === "shadcn-mcp"));

    const result = catalog.execute({
      id: "tool-1",
      taskId: "task-1",
      tool: "external_design_tool",
      args: { action: "inspect", toolId: "shadcn-mcp" },
      summary: "Inspect shadcn MCP",
      riskLevel: "low",
      requiresApproval: false,
      createdAt: new Date().toISOString()
    });
    assert.equal(result.ok, true);
    assert.match(result.output, /shadcn/);
    assert.match(result.output, /planning surface only/);
  });
});
