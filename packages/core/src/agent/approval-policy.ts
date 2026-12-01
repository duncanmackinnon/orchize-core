import type { ToolRequest } from "@orchize/contracts";
import { LocalPolicyProvider } from "../policy/policy-engine.js";
import { ToolRegistry } from "../tools/tool-registry.js";

const registry = new ToolRegistry();
const policy = new LocalPolicyProvider();

/** Compatibility wrapper for callers that still need a synchronous-style reason. */
export async function approvalReason(
  request: ToolRequest
): Promise<string | undefined> {
  const definition = registry.get(request.tool);
  const decision = await policy.evaluate({
    trustPreset: request.trustPreset ?? "supervised",
    riskLevel: request.riskLevel,
    environmentKind:
      request.args.environmentKind === "git_worktree"
        ? "git_worktree"
        : "local_checkout",
    tool: definition,
    args: request.args,
    requestedBy: request.requestedBy ?? "controller"
  });
  if (!decision.allowed) throw new Error(decision.reason);
  return decision.requiresApproval ? decision.reason : undefined;
}
