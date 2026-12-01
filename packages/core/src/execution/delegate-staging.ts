import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import type { AgentRole, AgentTask, OutcomeRecord } from "@orchize/contracts";
import { TaskMailbox, type MailboxScope, type StageContribution, type TaskMailboxSession } from "./task-mailbox.js";
import { DelegateInvocation } from "./delegate-invocation.js";

export const BACKEND_DELEGATE_ROLES = ["planner", "researcher", "debugger", "reviewer", "judge", "synthesis"] as const;
export type BackendDelegateRole = Exclude<AgentRole, "controller">;

export interface DelegateEvidenceReference {
  artifactId: string;
  sourceSha256: string;
  label: string;
  sourceCharacters: number;
  selectedStart: number;
  selectedEnd: number;
}

export interface DelegateRequestManifest {
  version: 1;
  invocationId: string;
  role: BackendDelegateRole;
  turn: number;
  instructionSha256: string;
  requestArtifactId: string;
  requestSha256: string;
  evidence: DelegateEvidenceReference[];
  reused: Array<{ artifactId: string; sourceSha256: string; invocationId: string }>;
}

export interface StagedDelegateResult {
  version: 1;
  invocationId: string;
  role: BackendDelegateRole;
  turn: number;
  artifactId: string;
  sourceSha256: string;
  sourceCharacters: number;
  selectedStart: number;
  selectedEnd: number;
  selectedContent: string;
}

/** Effective runtime policy, not native ChatGPT session authentication. */
export function delegateMailboxScope(task: AgentTask, outcome?: OutcomeRecord): MailboxScope {
  if (!task.routePlan?.models.length || task.controllerRole !== "controller") throw new Error("Delegation requires an established controller route.");
  const canonical = (value?: string): string | null => {
    if (!value) return null;
    const resolved = realpathSync(path.resolve(value));
    return process.platform === "win32" ? resolved.toLocaleLowerCase("en-US") : resolved;
  };
  const workspace = canonical(task.workspacePath);
  const environment = canonical(task.environmentPath);
  if (!workspace) throw new Error("Delegation requires the task's established workspace scope.");
  if (!["read_only", "supervised", "workspace_write", "full_access"].includes(task.trustPreset) ||
      !["local_checkout", "git_worktree", "snapshot", "remote_sandbox"].includes(task.environmentKind)) {
    throw new Error("Delegation runtime data policy is incomplete.");
  }
  const providers = [...new Set(task.routePlan.models.map(model => model.provider))].sort();
  if (providers.some(provider => provider !== "mock" && provider !== "local") && !task.remoteNetworkApproved) {
    throw new Error("Delegation requires the task's existing remote model consent.");
  }
  let outcomePolicy: unknown = null;
  let declaredWorkspace: string | null = null;
  if (task.outcomeId) {
    if (!outcome || outcome.id !== task.outcomeId) throw new Error("Delegation outcome data policy is unavailable.");
    const node = outcome.graph.nodes.find(item => item.id === task.workNodeId && item.outcomeId === outcome.id);
    if (!node) throw new Error("Delegation work-node permission scope is unavailable.");
    const policy = outcome.contract.dataPolicy;
    if (!policy || policy.retention !== "durable_until_deleted" || !Array.isArray(policy.allowedProviderIds) || !Array.isArray(policy.allowedResourceIds) ||
        !["public", "workspace", "confidential", "restricted"].includes(policy.classification) ||
        typeof policy.allowCrossRunReuse !== "boolean" || typeof policy.requireRunSpecificEgressApproval !== "boolean") {
      throw new Error("Delegation outcome data policy is incomplete.");
    }
    if (!node.permittedExecutors.includes("routed_model") || providers.some(provider => !policy.allowedProviderIds.includes(provider) ||
        !outcome.contract.permittedProviderIds.includes(provider) || !node.permissionEnvelope.providerIds.includes(provider))) {
      throw new Error("The delegate route is outside the outcome's provider permission scope.");
    }
    declaredWorkspace = policy.workspaceId ?? null;
    outcomePolicy = {
      outcomeId: outcome.id, workNodeId: node.id,
      dataPolicy: { ...policy, allowedProviderIds: [...policy.allowedProviderIds].sort(), allowedResourceIds: [...policy.allowedResourceIds].sort() },
      permittedProviderIds: [...outcome.contract.permittedProviderIds].sort(),
      permittedResources: outcome.contract.permittedResources,
      permissionEnvelope: node.permissionEnvelope
    };
  } else if (task.workNodeId) throw new Error("Delegation work-node scope has no owning outcome.");
  const workspaceId = `workspace:${digest(JSON.stringify({ workspace, environment, declaredWorkspace }))}`;
  return { taskId: task.id, workspaceId, dataPolicyFingerprint: digest(JSON.stringify({
    version: 1, sharing: "selected_same_task_backend_delegate_data", workspaceId,
    trustPreset: task.trustPreset, environmentKind: task.environmentKind,
    hostExecutionPolicy: task.hostExecutionPolicy ?? "sealed_only",
    remoteNetworkApproved: task.remoteNetworkApproved === true,
    providers, adaptiveEnvelopeHash: task.adaptiveRouting?.envelope?.hash ?? null,
    constraints: task.taskSpec?.constraints ?? [], excludedScope: task.taskSpec?.excludedScope ?? [],
    runGrants: (task.approvalGrants ?? []).map(grant => `${grant.tool}:${grant.fingerprint}`).sort(),
    outcomePolicy
  })) };
}

/** Only the existing runtime delegate call can bind these actors. No model-facing mailbox API. */
export class DelegateStaging {
  readonly invocationId: string;
  readonly modelIdempotencyKey: string;
  readonly scopeHash: string;
  private readonly controller: TaskMailboxSession;
  private readonly specialist: TaskMailboxSession;
  private invocation?: DelegateInvocation;

  private constructor(
    private readonly mailbox: TaskMailbox,
    private readonly file: string,
    private readonly assertCurrentScope: () => void,
    readonly scope: MailboxScope,
    readonly role: BackendDelegateRole,
    readonly turn: number
  ) {
    this.scopeHash = digest(JSON.stringify(scope));
    this.modelIdempotencyKey = `delegate:${role}:${turn}:${this.scopeHash}`;
    this.invocationId = digest(this.modelIdempotencyKey);
    this.controller = mailbox.forSession(scope, "runtime:controller");
    this.specialist = mailbox.forSession(scope, `runtime:delegate:${role}`);
  }

  static async open(file: string, role: BackendDelegateRole, turn: number, resolveScope: () => MailboxScope,
    roleIsActive: () => boolean): Promise<DelegateStaging> {
    if (!BACKEND_DELEGATE_ROLES.includes(role) || !Number.isSafeInteger(turn) || turn < 0 || !roleIsActive()) {
      throw new Error("A fixed runtime specialist role must be explicitly active for delegation.");
    }
    const scope = resolveScope(), scopeText = JSON.stringify(scope), specialist = `runtime:delegate:${role}`;
    const mailbox = await TaskMailbox.open(file, { authorize: access => {
      if (!roleIsActive() || JSON.stringify(resolveScope()) !== scopeText || JSON.stringify(access.scope) !== scopeText) return false;
      if (access.sessionId === "runtime:controller") {
        return access.operation !== "send" || access.recipientSessionId === specialist;
      }
      if (access.sessionId !== specialist) return false;
      if (access.operation === "send") return access.recipientSessionId === "runtime:controller";
      return ["receive", "acknowledge", "stage_write"].includes(access.operation);
    } });
    return new DelegateStaging(mailbox, file, () => {
      if (!roleIsActive() || JSON.stringify(resolveScope()) !== scopeText) {
        throw new Error("Task mailbox access was not explicitly authorized for the current delegation scope.");
      }
    }, scope, role, turn);
  }

  close(): void { this.invocation?.close(); this.mailbox.close(); }

  request(instructionSha256: string): DelegateRequestManifest | undefined {
    this.assertCurrentScope();
    // The stable identity deliberately excludes scopeHash. A changed policy
    // isolates data but must never reset whether this invocation already ran.
    const bound = DelegateInvocation.bind(this.file, { taskId: this.scope.taskId, role: this.role,
      turn: this.turn, scopeHash: this.scopeHash, instructionSha256 });
    this.invocation?.close();
    this.invocation = bound;
    const previous = this.findInvocation<DelegateRequestManifest>(`request:${this.role}`, this.invocationId);
    if (previous && previous.instructionSha256 !== instructionSha256) throw new Error("A durable delegation instruction cannot change under the same invocation.");
    return previous;
  }

  claimDispatch(): void {
    this.assertCurrentScope();
    if (!this.invocation) throw new Error("The delegation instruction must be bound before dispatch.");
    this.invocation.claimDispatch();
  }

  assertCompatibleHistory(keys: string[]): boolean {
    const prefix = `delegate:${this.role}:${this.turn}`;
    if (keys.some(key => (key === prefix || key.startsWith(`${prefix}:`)) &&
        key !== this.modelIdempotencyKey && key !== `${this.modelIdempotencyKey}:request`)) {
      throw new Error("An existing or legacy delegation receipt has a different or unverifiable scope for this task, role and turn; no replay was dispatched.");
    }
    return keys.some(key => key === this.modelIdempotencyKey || key === `${this.modelIdempotencyKey}:request`);
  }

  stageRequest(manifest: DelegateRequestManifest): { messageId: string; version: number } {
    this.assertCurrentScope();
    this.assertManifest(manifest);
    if (!this.invocation) throw new Error("The delegation instruction must be bound before staging.");
    this.invocation.bindRequest(manifest.requestSha256);
    const content = JSON.stringify(manifest);
    const provenance = { kind: "artifact_excerpt" as const, sourceTaskId: this.scope.taskId,
      sourceArtifactId: manifest.requestArtifactId, sourceContentSha256: manifest.requestSha256 };
    this.putOnce(this.controller, `request:${this.role}`, "evidence", content, provenance);
    const sent = this.controller.send({ sharing: "explicit_task_data", content, provenance,
      recipientSessionId: `runtime:delegate:${this.role}`, kind: "handoff", idempotencyKey: `${this.invocationId}:handoff` });
    this.specialist.acknowledge({ messageId: sent.messageId, expectedVersion: 1, idempotencyKey: `${this.invocationId}:received` });
    return sent;
  }

  earlierResults(): StagedDelegateResult[] {
    const results: StagedDelegateResult[] = [];
    for (const role of BACKEND_DELEGATE_ROLES) {
      const latest = this.controller.getStage(`result:${role}`);
      if (!latest) continue;
      for (let version = latest.version; version >= 1; version--) {
        const stage = version === latest.version ? latest : this.controller.getStage(`result:${role}`, version)!;
        const result = decode<StagedDelegateResult>(stage);
        if (result.turn < this.turn) { results.push(result); break; }
      }
    }
    return results.sort((left, right) => right.turn - left.turn || left.role.localeCompare(right.role));
  }

  stageResult(artifactId: string, content: string): { result: StagedDelegateResult; messageId: string; version: number } {
    let selectedStart = Math.max(0, content.length - 8_000);
    // Preserve the same tail evidence selection as the existing delegate prompt.
    if (selectedStart > 0 && /[\uDC00-\uDFFF]/u.test(content[selectedStart]!) && /[\uD800-\uDBFF]/u.test(content[selectedStart - 1]!)) selectedStart++;
    const result: StagedDelegateResult = { version: 1, invocationId: this.invocationId, role: this.role, turn: this.turn,
      artifactId, sourceSha256: digest(content), sourceCharacters: content.length,
      selectedStart, selectedEnd: content.length, selectedContent: content.slice(selectedStart) };
    while (Buffer.byteLength(JSON.stringify(result), "utf8") > 32 * 1024) {
      result.selectedStart += Math.max(1, Math.ceil(result.selectedContent.length / 4));
      if (/[\uDC00-\uDFFF]/u.test(content[result.selectedStart] ?? "") && /[\uD800-\uDBFF]/u.test(content[result.selectedStart - 1] ?? "")) result.selectedStart++;
      result.selectedContent = content.slice(result.selectedStart);
    }
    const provenance = { kind: "artifact_excerpt" as const, sourceTaskId: this.scope.taskId,
      sourceArtifactId: artifactId, sourceContentSha256: result.sourceSha256 };
    const selected = JSON.stringify(result);
    this.putOnce(this.specialist, `result:${this.role}`, "proposal", selected, provenance);
    const sent = this.specialist.send({ sharing: "explicit_task_data", content: selected, provenance,
      recipientSessionId: "runtime:controller", kind: "evidence", idempotencyKey: `${this.invocationId}:result` });
    this.controller.acknowledge({ messageId: sent.messageId, expectedVersion: 1, idempotencyKey: `${this.invocationId}:consumed` });
    return { result, ...sent };
  }

  private assertManifest(manifest: DelegateRequestManifest): void {
    if (manifest.invocationId !== this.invocationId || manifest.role !== this.role || manifest.turn !== this.turn) throw new Error("Delegation manifest is outside the bound invocation.");
  }

  private findInvocation<T extends { version: 1; invocationId: string; role: BackendDelegateRole; turn: number }>(name: string, invocationId: string): T | undefined {
    const latest = this.controller.getStage(name);
    if (!latest) return undefined;
    for (let version = latest.version; version >= 1; version--) {
      const parsed = decode<T>(version === latest.version ? latest : this.controller.getStage(name, version)!);
      if (parsed.invocationId === invocationId) return parsed;
    }
    return undefined;
  }

  private putOnce(actor: TaskMailboxSession, name: string, kind: "evidence" | "proposal", content: string,
    provenance: { kind: "artifact_excerpt"; sourceTaskId: string; sourceArtifactId: string; sourceContentSha256: string }): void {
    const prior = this.findInvocation(name, this.invocationId);
    if (prior) {
      if (JSON.stringify(prior) !== content) throw new Error("A durable delegation contribution cannot change under the same invocation.");
      return;
    }
    const latest = this.controller.getStage(name);
    if (latest && decode(latest).turn >= this.turn) throw new Error("A newer delegation contribution already exists; stale updates are rejected.");
    actor.putStage({ sharing: "explicit_task_data", name, kind, content, provenance,
      expectedVersion: latest?.version ?? 0, idempotencyKey: `${this.invocationId}:${name}` });
  }
}

function decode<T extends { version: 1; invocationId: string; role: BackendDelegateRole; turn: number }>(stage: StageContribution): T {
  const value = JSON.parse(stage.content) as T;
  if (value?.version !== 1 || !/^[a-f0-9]{64}$/u.test(value.invocationId) ||
      !BACKEND_DELEGATE_ROLES.includes(value.role) || !Number.isSafeInteger(value.turn) || value.turn < 0) {
    throw new Error("Stored delegation staging evidence is invalid.");
  }
  return value;
}
function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
