import { randomUUID, createHash } from "node:crypto";
import type {
  AutonomyMode,
  AutonomyPolicy,
  GoogleResourceRef,
  OutcomeContract,
  OutcomeDeliverable,
  OutcomePreviewRequest,
  OutcomeRecord,
  PermissionEnvelope,
  SideEffectClass,
  TaskSpec,
  VerifierSpec,
  WorkExecutorKind,
  WorkGraph,
  WorkNode
} from "@orchize/contracts";
import {
  DEFAULT_WORK_GRAPH_LIMITS
} from "@orchize/contracts";
import { TaskCompiler } from "../agent/task-compiler.js";
import { parseContextSubmission } from "../context/context-corpus.js";
import { applyLocalFinancePlan, compareInvoiceAmounts, parseLocalFinancePrompt } from "./local-finance.js";

const DEFAULT_CASH_USD = 2;
const DEFAULT_WALL_TIME_MS = 30 * 60_000;

export class OutcomeCompiler {
  constructor(private readonly taskCompiler = new TaskCompiler()) {}

  compile(request: OutcomePreviewRequest): OutcomeRecord {
    const contextSubmission = parseContextSubmission(request.prompt);
    const originalPrompt = request.prompt.trim();
    const financeInput = parseLocalFinancePrompt(originalPrompt);
    const invoiceComparison = compareInvoiceAmounts(originalPrompt);
    if ((financeInput || invoiceComparison) && ((request.selectedResources?.length ?? 0) > 0 || (request.selectedResourceHandles?.length ?? 0) > 0)) {
      throw new Error("Local finance accepts only the explicit data snapshot; external resource selections require a separate workflow.");
    }
    const prompt = financeInput
      ? "Reconcile local invoice spend against category budgets."
      : contextSubmission?.instructions ?? originalPrompt;
    if (!prompt) throw new Error("Outcome prompt is required.");
    const now = new Date().toISOString();
    const outcomeId = randomUUID();
    const baseTask = this.taskCompiler.compile(prompt, {
      requireConfirmationAboveAmbiguity: 0.45
    });
    baseTask.originalPrompt = request.prompt;
    const resources = dedupeResources(request.selectedResources ?? []);
    assertCoordinationSelectionHandles(resources);
    const cashUsd = boundedNumber(request.limits?.cashUsd, DEFAULT_CASH_USD, 0, 100);
    const wallTimeMs = boundedNumber(
      request.limits?.wallTimeMs,
      DEFAULT_WALL_TIME_MS,
      1_000,
      24 * 60 * 60_000
    );
    const deliverables = buildDeliverables(baseTask);
    const providerIds = unique(request.permittedProviderIds ?? []);
    const permittedExecutors = inferPermittedExecutors(prompt, resources);
    const resourcePermissions: OutcomeContract["permittedResources"] = resources.map((resource) => ({
      id: resource.resourceId,
      kind: googleResourceKind(resource),
      access: inferResourceAccess(prompt, resource)
    }));
    if (deliverables.some((deliverable) => inferGoogleWrite(prompt, deliverable))) {
      resourcePermissions.push({ id: "google:new-content", kind: "google_drive", access: "write" });
    }
    const coordination = inferCoordinationNodes(prompt, resources);
    const driveActions = inferDriveActionNodes(prompt, resources);
    if (coordination.some((node) => node.plan.operation === "calendar.create")) {
      resourcePermissions.push({ id: "google:new-calendar-event", kind: "google_calendar", access: "write" });
    }
    if (coordination.some((node) => node.plan.operation === "tasks.create")) {
      resourcePermissions.push({ id: "google:new-task", kind: "google_tasks", access: "write" });
    }
    if (driveActions.some((node) => ["drive.create", "drive.copy"].includes(node.plan.operation))) {
      resourcePermissions.push({ id: "google:new-content", kind: "google_drive", access: "write" });
    }
    const contract: OutcomeContract = {
      id: randomUUID(),
      version: 1,
      requestedOutcome: baseTask.normalizedGoal,
      taskFamily: taskFamily(baseTask, prompt, resources),
      deliverables,
      acceptanceCriteria: baseTask.acceptanceCriteria,
      valueProxy: "User acceptance of all material deliverables",
      qualityFloor: {
        metric: "accepted_deliverables_ratio",
        minimum: 1,
        verifierIds: ["material-output-verification"],
        humanReviewRequired: true
      },
      objectivePriority:
        request.objectivePriority?.length
          ? unique(request.objectivePriority)
          : ["quality", "risk", "human_minutes", "cash", "latency"],
      materialityThresholds: {
        quality: 0,
        risk: 0,
        human_minutes: 5,
        cash: 0.2,
        latency: 60_000
      },
      failureImpact: {
        summary: `Failure would leave ${deliverables.length} requested deliverable(s) unaccepted.`,
        severity: baseTask.riskLevel,
        dimensions: { quality: 1, delay: 0.5, privacy: 0.5, security: 0.5 }
      },
      limits: {
        cashUsd,
        wallTimeMs,
        humanMinutes: request.limits?.humanMinutes ?? 30
      },
      permittedResources: resourcePermissions,
      permittedProviderIds: providerIds,
      permittedExecutorKinds: permittedExecutors,
      dataPolicy: {
        workspaceId: request.workspaceId,
        classification: "workspace",
        allowedProviderIds: providerIds,
        allowedResourceIds: resourcePermissions.map((resource) => resource.id),
        allowCrossRunReuse: true,
        requireRunSpecificEgressApproval: true,
        retention: "durable_until_deleted"
      },
      createdAt: now,
      updatedAt: now
    };
    const graph = buildGraph(outcomeId, baseTask, contract, resources, prompt, now);
    const autonomyPolicy = buildAutonomyPolicy(
      request.autonomyMode ?? "guided",
      contract
    );
    const outcome: OutcomeRecord = {
      id: outcomeId,
      originalInputSha256: createHash("sha256").update(request.prompt).digest("hex"),
      status: "draft",
      contract,
      graph,
      autonomyPolicy,
      replanCount: 0,
      createdAt: now,
      updatedAt: now
    };
    if (financeInput) applyLocalFinancePlan(outcome, financeInput);
    else if (invoiceComparison) applyLocalFinancePlan(outcome, invoiceComparison);
    return outcome;
  }
}

function buildDeliverables(task: TaskSpec): OutcomeDeliverable[] {
  return task.deliverables.map((description, index) => ({
    id: `deliverable-${index + 1}`,
    title: conciseTitle(description, `Deliverable ${index + 1}`),
    description,
    requiredArtifactKinds: inferArtifactKinds(
      description,
      task.originalPrompt,
      task.taskType
    ),
    acceptanceCriteria: task.acceptanceCriteria,
    material: true
  }));
}

function buildGraph(
  outcomeId: string,
  baseTask: TaskSpec,
  contract: OutcomeContract,
  resources: GoogleResourceRef[],
  prompt: string,
  now: string
): WorkGraph {
  const nodes: WorkNode[] = [];
  const resourceNodeIds: string[] = [];
  const resourceNodeById = new Map<string, string>();
  const resourceInputKindByNodeId = new Map<string, string>();
  const deliverableNodeIds: string[] = [];
  const nodeCash = Math.max(0, contract.limits.cashUsd / Math.max(1, resources.length + contract.deliverables.length + 2));
  const nodeWall = Math.max(
    5_000,
    Math.floor(contract.limits.wallTimeMs / DEFAULT_WORK_GRAPH_LIMITS.maxDepth)
  );

  // Coordination allowlists are contract resources, not document inputs.
  // Reading them requires a dedicated Calendar/Tasks node with bounded query
  // parameters; never reinterpret their IDs as Drive file IDs.
  for (const resource of resources.filter(isContentResource)) {
    const id = `resource-${safeId(resource.resourceId)}-${resourceNodeIds.length + 1}`;
    resourceNodeIds.push(id);
    resourceNodeById.set(resource.resourceId, id);
    const readPlan = googleReadPlan(resource, prompt);
    const outputKind = readPlan.operation === "drive.export" ? "drive-export" : "selected-source";
    resourceInputKindByNodeId.set(id, outputKind);
    nodes.push(
      createNode({
        id,
        outcomeId,
        title: `Read ${resource.name}`,
        description: readPlan.operation === "drive.export"
          ? `Export the exact user-selected ${resource.resourceType} as ${readPlan.exportMimeType}, preserving its source revision and byte hash.`
          : `Read the exact user-selected ${resource.resourceType} and preserve its revision and content hash.`,
        baseTask,
        dependsOn: [],
        executors: ["verified_cache", "google_connector"],
        verifiers: [verifier("google-readback", "google_readback")],
        outputs: [{
          kind: outputKind,
          mimeType: readPlan.exportMimeType ?? resource.mimeType,
          required: true
        }],
        executorConfig: {
          google: {
            ...readPlan,
            connectionId: resource.connectionId,
            target: resource,
            resource
          }
        },
        permission: permission([resource.resourceId], [], ["read_external"]),
        nodeCash,
        nodeWall,
        now
      })
    );
  }

  for (const driveAction of inferDriveActionNodes(prompt, resources)) {
    const targetId = driveAction.plan.target?.resourceId;
    const dependency = targetId ? resourceNodeById.get(targetId) : undefined;
    nodes.push(
      createNode({
        id: driveAction.id,
        outcomeId,
        title: driveAction.title,
        description: driveAction.description,
        baseTask,
        dependsOn: dependency ? [dependency] : [],
        executors: ["google_connector", "human_handoff", "defer"],
        verifiers: [
          verifier("google-readback", "google_readback"),
          verifier("material-output-verification", "human_review")
        ],
        outputs: [{ kind: "google-drive-resource", required: true }],
        executorConfig: { google: driveAction.plan },
        permission: permission(driveAction.plan.resourceIds, [], ["write_external"]),
        nodeCash: 0,
        nodeWall,
        now
      })
    );
    deliverableNodeIds.push(driveAction.id);
  }

  for (const [index, deliverable] of contract.deliverables.entries()) {
    const finalId = `deliverable-${index + 1}`;
    const googleWrite = inferGoogleWrite(prompt, deliverable);
    const id = googleWrite ? `draft-${finalId}` : finalId;
    const executors: WorkExecutorKind[] = ["verified_cache", "deterministic"];
    if (contract.permittedProviderIds.length) executors.push("routed_model");
    const sealedProgram = supportsBoundedDataProfile(prompt, deliverable.description)
      ? boundedDataProfileProgram()
      : undefined;
    if (sealedProgram) {
      executors.push("sealed_program");
    }
    executors.push("human_handoff", "defer");
    const effects: SideEffectClass[] = [];
    if (executors.includes("routed_model")) effects.push("model_egress");
    if (executors.includes("sealed_program")) effects.push("sealed_execute");
    const nodeVerifiers = verifierChain(deliverable, googleWrite);
    if (executors.includes("sealed_program")) {
      nodeVerifiers.unshift(
        verifier("sealed-execution", "sealed_command"),
        verifier("sealed-output-scope", "file_scope")
      );
    }
    nodes.push(
      createNode({
        id,
        outcomeId,
        title: deliverable.title,
        description: deliverable.description,
        baseTask,
        dependsOn: resourceNodeIds,
        executors,
        verifiers: nodeVerifiers,
        inputs: resourceNodeIds.map((fromNodeId) => ({
          kind: resourceInputKindByNodeId.get(fromNodeId) ?? "selected-source",
          fromNodeId,
          required: true
        })),
        outputs: deliverable.requiredArtifactKinds.map((kind) => ({
          kind,
          ...(kind === "svg-infographic" ? { mimeType: "image/svg+xml" } : {}),
          required: true
        })),
        executorConfig: sealedProgram
          ? { sealedProgram }
          : undefined,
        permission: permission(
          resources.filter(isContentResource).map((resource) => resource.resourceId),
          contract.permittedProviderIds,
          effects
        ),
        nodeCash,
        nodeWall,
        now
      })
    );
    if (googleWrite) {
      const googlePlan = googlePublishPlan(deliverable, resources, prompt, index);
      nodes.push(
        createNode({
          id: finalId,
          outcomeId,
          title: `Publish ${deliverable.title}`,
          description: `Apply the verified ${deliverable.title} artifact through a typed Google operation, then verify the exact resource by read-back.`,
          baseTask,
          dependsOn: [id],
          executors: ["google_connector", "human_handoff", "defer"],
          verifiers: [
            verifier("google-readback", "google_readback"),
            verifier("material-output-verification", "human_review")
          ],
          inputs: deliverable.requiredArtifactKinds.map((kind) => ({
            kind,
            fromNodeId: id,
            required: true
          })),
          outputs: [{
            kind: googlePublishedArtifactKind(googlePlan.operation),
            required: true
          }],
          executorConfig: { google: googlePlan },
          permission: permission(
            googlePlan.resourceIds,
            [],
            ["write_external"]
          ),
          nodeCash: 0,
          nodeWall,
          now
        })
      );
    }
    deliverableNodeIds.push(finalId);
  }

  if (/\b(email|gmail|mail)\b/i.test(prompt)) {
    const id = "gmail-compose-handoff";
    nodes.push(
      createNode({
        id,
        outcomeId,
        title: "Prepare Gmail compose handoff",
        description: "Validate recipients, subject, body and accessible links, then open a compose handoff without mailbox access or sending.",
        baseTask,
        dependsOn: [...deliverableNodeIds],
        executors: ["deterministic", "human_handoff"],
        verifiers: [
          verifier("compose-schema", "json_schema"),
          verifier("content-hash", "content_hash"),
          verifier("material-output-verification", "human_review")
        ],
        outputs: [{ kind: "gmail-compose-handoff", required: true }],
        permission: permission(
          contract.permittedResources
            .filter((resource) => resource.kind === "google_drive")
            .map((resource) => resource.id),
          [],
          ["read_external"]
        ),
        nodeCash: 0,
        nodeWall,
        now
      })
    );
    deliverableNodeIds.push(id);
  }

  for (const coordination of inferCoordinationNodes(prompt, resources)) {
    const id = coordination.id;
    nodes.push(
      createNode({
        id,
        outcomeId,
        title: coordination.title,
        description: coordination.description,
        baseTask,
        dependsOn: [...deliverableNodeIds],
        executors: ["google_connector", "human_handoff", "defer"],
        verifiers: [
          verifier("google-readback", "google_readback"),
          verifier("material-output-verification", "human_review")
        ],
        outputs: [{ kind: coordination.outputKind, required: true }],
        executorConfig: { google: coordination.plan },
        permission: permission(
          coordination.plan.resourceIds,
          [],
          [
            coordination.readOnly ? "read_external" : "write_external",
            ...(coordination.invites ? ["schedule_invite" as const] : []),
            ...(coordination.notifications ? ["send_message" as const] : [])
          ]
        ),
        nodeCash: 0,
        nodeWall,
        now
      })
    );
    deliverableNodeIds.push(id);
  }

  const finalIds = unique(deliverableNodeIds);
  // Human attention remains a separate contract dimension. Allocate its hard
  // envelope across the generated graph instead of silently granting every
  // node an additional ten minutes.
  const humanMinutesPerNode = (contract.limits.humanMinutes ?? 0) / Math.max(1, nodes.length);
  for (const node of nodes) {
    node.budget.maxHumanMinutes = roundMinutes(humanMinutesPerNode);
  }
  return {
    id: randomUUID(),
    outcomeId,
    revision: 1,
    nodes,
    edges: nodes.flatMap((node) =>
      node.dependsOn.map((dependency) => ({
        id: `${dependency}->${node.id}`,
        fromNodeId: dependency,
        toNodeId: node.id,
        kind: "dependency" as const
      }))
    ),
    deliverableNodeIds: finalIds,
    limits: { ...DEFAULT_WORK_GRAPH_LIMITS },
    createdAt: now
  };
}

function createNode(input: {
  id: string;
  outcomeId: string;
  title: string;
  description: string;
  baseTask: TaskSpec;
  dependsOn: string[];
  executors: WorkExecutorKind[];
  executorConfig?: Record<string, unknown>;
  verifiers: VerifierSpec[];
  inputs?: WorkNode["inputArtifactRequirements"];
  outputs: WorkNode["outputArtifactRequirements"];
  permission: PermissionEnvelope;
  nodeCash: number;
  nodeWall: number;
  now: string;
}): WorkNode {
  const taskSpec: TaskSpec = {
    ...structuredClone(input.baseTask),
    id: randomUUID(),
    normalizedGoal: input.description,
    deliverables: input.outputs.map((output) => output.kind),
    verification: {
      ...structuredClone(input.baseTask.verification),
      successCriteria: input.verifiers.map((item) => `${item.kind}:${item.id}`)
    },
    requiresConfirmation: false,
    confirmedAt: input.now,
    createdAt: input.now
  };
  return {
    id: input.id,
    outcomeId: input.outcomeId,
    title: input.title,
    description: input.description,
    domain: input.baseTask.domain,
    taskSpec,
    dependsOn: unique(input.dependsOn),
    inputArtifactRequirements: input.inputs ?? [],
    outputArtifactRequirements: input.outputs,
    permittedExecutors: unique(input.executors),
    executorConfig: input.executorConfig,
    verifierChain: input.verifiers,
    budget: {
      maxCashUsd: roundUsd(input.nodeCash),
      maxWallTimeMs: input.nodeWall,
      maxHumanMinutes: 10,
      maxAttempts: 2
    },
    parallelSafe: !input.permission.sideEffects.includes("write_external"),
    retryPolicy: { maxRetries: 1, backoffMs: 1_000, allowReplan: true },
    permissionEnvelope: input.permission,
    status: "pending",
    attemptIds: [],
    artifactIds: [],
    createdAt: input.now,
    updatedAt: input.now
  };
}

function verifierChain(deliverable: OutcomeDeliverable, googleWrite: boolean): VerifierSpec[] {
  const chain: VerifierSpec[] = [verifier("content-hash", "content_hash")];
  if (deliverable.requiredArtifactKinds.includes("structured-data")) {
    chain.push(verifier("schema", "json_schema"));
  }
  if (/\b(source|citation|evidence|research)\b/i.test(deliverable.description)) {
    chain.push({ ...verifier("grounding", "source_span"), required: false });
  }
  if (/\b(financ|margin|growth|total|formula|spreadsheet|sheet)\b/i.test(deliverable.description)) {
    chain.push({ ...verifier("reconciliation", "numeric_reconciliation"), required: false });
  }
  // Every synthesized material artifact has an independent human gate in alpha.
  // Optional specialized deterministic checks add evidence but never substitute
  // model self-report or silently block a declared human-verification path.
  chain.push(verifier("material-output-verification", "human_review"));
  return chain;
}

function googlePublishPlan(
  deliverable: OutcomeDeliverable,
  resources: GoogleResourceRef[],
  prompt: string,
  index: number
): CompiledGooglePlan {
  const output = deliverable.requiredArtifactKinds[0] ?? "document";
  const type = output.includes("slide")
    ? "slide"
    : output.includes("structured")
      ? "sheet"
      : "doc";
  const target = resources.find((resource) => resource.resourceType === type);
  const create = !target || !/\b(edit|update|modify|revise)\b/i.test(prompt);
  const sheetMutations = type === "sheet" && !create ? inferSheetMutations(prompt) : [];
  return {
    operation: sheetMutations.length ? "sheet.batchUpdate" : `${type}.${create ? "create" : "update"}`,
    connectionId: target?.connectionId ?? resources.find((resource) =>
      ["doc", "sheet", "slide", "drive_file"].includes(resource.resourceType)
    )?.connectionId ?? "google-content",
    target: create ? undefined : target,
    resource: create ? undefined : target,
    resourceIds: !create && target ? [target.resourceId] : ["google:new-content"],
    title: deliverable.title || `Orchize deliverable ${index + 1}`,
    ...(sheetMutations.length
      ? {
          touchedRanges: unique(sheetMutations.map((mutation) => mutation.range)),
          sheetMutations
        }
      : {})
  };
}

function googlePublishedArtifactKind(operation: string): string {
  if (operation.startsWith("doc.")) return "google-document";
  if (operation.startsWith("sheet.")) return "google-spreadsheet";
  if (operation.startsWith("slide.")) return "google-slides";
  throw new Error(`Unsupported Google publish operation ${operation}.`);
}

function supportsBoundedDataProfile(prompt: string, description: string): boolean {
  const text = `${prompt} ${description}`;
  const asksForProfile = /\b(profile|inventory|inspect|describe|summari[sz]e)\b/i.test(text);
  const namesSupportedData = /\b(csv|json|dataset|tabular|data files?)\b/i.test(text);
  const asksForUnimplementedCode = /\b(implement|debug|refactor|compile|build (?:an?|the) (?:app|program|script)|fix (?:the )?code)\b/i.test(text);
  return asksForProfile && namesSupportedData && !asksForUnimplementedCode;
}

function boundedDataProfileProgram(): {
  capability: "bounded_data_profile_v1";
  runtime: "node";
  programSource: string;
  allowedOutputs: Array<{ path: string; kind: "file" }>;
  outputMimeTypes: Record<string, string>;
} {
  return {
    capability: "bounded_data_profile_v1",
    runtime: "node",
    allowedOutputs: [{ path: "summary.json", kind: "file" }],
    outputMimeTypes: { "summary.json": "application/json" },
    programSource: `
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
const root = "/orchize/inputs/artifacts";
const files = (await readdir(root)).sort();
const summaries = [];
for (const name of files) {
  const bytes = await readFile(path.join(root, name));
  const text = bytes.toString("utf8");
  const item = { name, bytes: bytes.byteLength, kind: "text", rows: 0, columns: [], numeric: {} };
  try {
    const value = JSON.parse(text);
    item.kind = "json";
    item.rows = Array.isArray(value) ? value.length : 1;
    item.columns = Array.isArray(value) && value[0] && typeof value[0] === "object"
      ? Object.keys(value[0]).sort()
      : value && typeof value === "object" ? Object.keys(value).sort() : [];
  } catch {
    const lines = text.split(/\\r?\\n/).filter(Boolean);
    if (lines.length > 1 && lines[0].includes(",")) {
      item.kind = "csv";
      item.columns = lines[0].split(",").map((value) => value.trim());
      item.rows = lines.length - 1;
      for (let column = 0; column < item.columns.length; column += 1) {
        const values = lines.slice(1).map((line) => Number(line.split(",")[column])).filter(Number.isFinite);
        if (values.length) item.numeric[item.columns[column]] = {
          count: values.length,
          sum: values.reduce((total, value) => total + value, 0),
          min: Math.min(...values),
          max: Math.max(...values)
        };
      }
    } else item.rows = lines.length;
  }
  summaries.push(item);
}
await writeFile("/orchize/outputs/summary.json", JSON.stringify({ files: summaries }, null, 2));
`.trimStart()
  };
}

function verifier(id: string, kind: VerifierSpec["kind"]): VerifierSpec {
  return { id, kind, required: true, config: {} };
}

function permission(
  resourceIds: string[],
  providerIds: string[],
  sideEffects: SideEffectClass[]
): PermissionEnvelope {
  return {
    resourceIds: unique(resourceIds),
    providerIds: unique(providerIds),
    sideEffects: unique(sideEffects),
    dataClasses: ["workspace"],
    networkHosts: []
  };
}

function buildAutonomyPolicy(mode: AutonomyMode, contract: OutcomeContract): AutonomyPolicy {
  return {
    mode,
    grantedResourceIds: mode === "bounded_auto" ? contract.permittedResources.map((item) => item.id) : [],
    grantedProviderIds: mode === "bounded_auto" ? contract.permittedProviderIds : [],
    maxCashUsd: contract.limits.cashUsd,
    maxWallTimeMs: contract.limits.wallTimeMs,
    maxNodes: DEFAULT_WORK_GRAPH_LIMITS.maxNodes,
    grantedReversibleEffects:
      mode === "bounded_auto" ? ["read_external", "write_external", "sealed_execute"] : [],
    alwaysConfirmEffects: [
      "share_access",
      "send_message",
      "schedule_invite",
      "trash_external",
      "permanent_delete",
      "publish",
      "host_execute",
      "credentials"
    ]
  };
}

function inferPermittedExecutors(prompt: string, resources: GoogleResourceRef[]): WorkExecutorKind[] {
  const executors: WorkExecutorKind[] = ["verified_cache", "deterministic"];
  if (
    resources.length ||
    /\b(google|docs?|sheets?|slides?)\b/i.test(prompt) ||
    hasCalendarCoordinationIntent(prompt, resources) ||
    hasTasksCoordinationIntent(prompt, resources)
  ) {
    executors.push("google_connector");
  }
  executors.push("routed_model");
  if (/\b(code|script|program|calculate|transform|test)\b/i.test(prompt)) {
    executors.push("sealed_program");
  }
  executors.push("human_handoff", "defer");
  return unique(executors);
}

function inferArtifactKinds(
  description: string,
  prompt: string,
  taskType: TaskSpec["taskType"]
): string[] {
  const value = `${description} ${prompt}`;
  if (taskType === "document_work" && /\binfographic\b/i.test(value)) {
    return ["svg-infographic"];
  }
  if (/\b(slides?|deck|presentation)\b/i.test(value)) return ["google-slides"];
  if (/\b(sheet|spreadsheet|table|csv)\b/i.test(value)) return ["structured-data"];
  if (/\b(doc|memo|brief|report)\b/i.test(value)) return ["document"];
  if (/\b(code|script|program)\b/i.test(value)) return ["code"];
  return ["result"];
}

function inferGoogleWrite(prompt: string, deliverable: OutcomeDeliverable): boolean {
  const driveMetadataOnly = /\b(?:drive\s+)?(?:folder|file)\b/i.test(prompt) &&
    /\b(create|copy|duplicate|rename|move)\b/i.test(prompt) &&
    !/\b(docs?|sheets?|slides?|deck|spreadsheet|presentation)\b/i.test(prompt);
  if (driveMetadataOnly) return false;
  return /\b(create|write|update|edit|modify|produce|build|format|resize)\b/i.test(prompt) &&
    /\b(google|doc|sheet|slide|deck|spreadsheet|presentation)\b/i.test(
      `${prompt} ${deliverable.description} ${deliverable.requiredArtifactKinds.join(" ")}`
    );
}

interface CompiledGooglePlan {
  operation: string;
  connectionId?: string;
  resourceIds: string[];
  target?: GoogleResourceRef;
  resource?: GoogleResourceRef;
  title?: string;
  exportMimeType?: string;
  mimeType?: string;
  parentId?: string;
  removeParentIds?: string[];
  range?: string;
  touchedRanges?: string[];
  sheetMutations?: Array<
    | { kind: "bold_header"; range: string }
    | { kind: "auto_resize_columns"; range: string }
  >;
  calendarId?: string;
  calendarIds?: string[];
  calendar?: GoogleResourceRef;
  eventId?: string;
  event?: Record<string, unknown>;
  eventPatch?: Record<string, unknown>;
  sendUpdates?: "all" | "externalOnly" | "none";
  timeMin?: string;
  timeMax?: string;
  taskListId?: string;
  taskList?: GoogleResourceRef;
  taskId?: string;
  task?: Record<string, unknown>;
  taskPatch?: Record<string, unknown>;
  parentTaskId?: string;
  previousTaskId?: string;
}

interface InferredCoordinationNode {
  id: string;
  title: string;
  description: string;
  outputKind: string;
  invites: boolean;
  notifications: boolean;
  readOnly: boolean;
  plan: CompiledGooglePlan;
}

function inferCoordinationNodes(
  prompt: string,
  resources: GoogleResourceRef[]
): InferredCoordinationNode[] {
  const nodes: InferredCoordinationNode[] = [];
  if (hasCalendarCoordinationIntent(prompt, resources)) {
    const plan = inferCalendarPlan(prompt, resources);
    nodes.push({
      id: "calendar-follow-up",
      title: calendarActionTitle(plan.operation),
      description: "Use only the exact approved owned-calendar IDs, enforce stale-state checks for writes, and verify the result through the typed Calendar API.",
      outputKind: plan.operation === "calendar.freebusy" ? "calendar-availability" : "calendar-event",
      invites: Boolean(plan.event && "attendees" in plan.event),
      notifications: plan.sendUpdates !== "none",
      readOnly: plan.operation === "calendar.freebusy" || plan.operation === "calendar.read",
      plan
    });
  }
  if (hasTasksCoordinationIntent(prompt, resources)) {
    const plan = inferTasksPlan(prompt, resources);
    nodes.push({
      id: "tasks-follow-up",
      title: tasksActionTitle(plan.operation),
      description: "Operate only within the user-selected task list, bind writes to the current ETag, and verify by read-back.",
      outputKind: "google-task",
      invites: false,
      notifications: false,
      readOnly: plan.operation === "tasks.read",
      plan
    });
  }
  return nodes;
}

function hasCalendarCoordinationIntent(
  prompt: string,
  resources: GoogleResourceRef[]
): boolean {
  if (
    resources.some((resource) =>
      resource.resourceType === "calendar" || resource.resourceType === "calendar_event"
    )
  ) {
    return true;
  }
  if (/\b(?:google\s+)?calendar\b|\bfree\/?busy\b|\bcalendar availability\b/i.test(prompt)) {
    return true;
  }
  const technicalNoiseRemoved = prompt.replace(
    /\bevents?\s+(?:handlers?|listeners?|loops?|emitters?|streams?|buses|schemas?|payloads?|types?|interfaces?|callbacks?|hooks?|logs?|telemetry)\b|\bevent[- ]driven\b/gi,
    " "
  );
  return (
    /\b(?:schedule|reschedule|book|cancel|invite)\b[^.!?\n]{0,80}\b(?:meetings?|appointments?|events?)\b/i.test(
      technicalNoiseRemoved
    ) ||
    /\b(?:meetings?|appointments?|events?)\b[^.!?\n]{0,80}\b(?:schedule|reschedule|book|cancel|invite)\b/i.test(
      technicalNoiseRemoved
    ) ||
    (/\b(?:create|add|update|edit|list|show|read)\b[^.!?\n]{0,60}\bevents?\b/i.test(
      technicalNoiseRemoved
    ) &&
      /\b(?:today|tomorrow|attendees?|invitees?|at\s+\d|on\s+(?:mon|tue|wed|thu|fri|sat|sun)|20\d{2}-\d{2}-\d{2})\b/i.test(
        technicalNoiseRemoved
      ))
  );
}

function hasTasksCoordinationIntent(
  prompt: string,
  resources: GoogleResourceRef[]
): boolean {
  if (
    resources.some((resource) =>
      resource.resourceType === "task" || resource.resourceType === "task_list"
    )
  ) {
    return true;
  }
  if (/\bgoogle tasks?\b|\bto[- ]?dos?\b|\baction items?\b/i.test(prompt)) {
    return true;
  }
  const technicalNoiseRemoved = prompt.replace(
    /\btasks?\s+(?:runners?|queues?|graphs?|types?|classes?|interfaces?|workers?|schedulers?|routers?|models?|prompts?|contexts?|workflows?|apis?)\b/gi,
    " "
  );
  return /\b(?:create|add|assign|record|complete|mark|rename|move|reorder|list|show|read|update|edit)\s+(?:(?:a|an|the|selected|my)\s+)?(?:google\s+)?tasks?\b(?=\s+(?:in|on|to|for|due|named|called)\b|\s*[.!?,;:]|\s*$)/i.test(
    technicalNoiseRemoved
  );
}

function googleReadPlan(
  resource: GoogleResourceRef,
  prompt: string
): Pick<CompiledGooglePlan, "operation" | "exportMimeType"> {
  if (/\b(export|download|convert)\b/i.test(prompt) && resource.resourceType !== "drive_file") {
    return { operation: "drive.export", exportMimeType: inferExportMimeType(prompt) };
  }
  return { operation: resource.resourceType === "drive_file" ? "drive.inspect" : "resource.read" };
}

function inferExportMimeType(prompt: string): string {
  if (/\bpdf\b/i.test(prompt)) return "application/pdf";
  if (/\bdocx\b|word document/i.test(prompt)) {
    return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  }
  if (/\bxlsx\b|excel workbook/i.test(prompt)) {
    return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  }
  if (/\bpptx\b|powerpoint/i.test(prompt)) {
    return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  }
  return "application/pdf";
}

function inferSheetMutations(
  prompt: string
): NonNullable<CompiledGooglePlan["sheetMutations"]> {
  const range = exactA1Range(prompt);
  if (!range) return [];
  const mutations: NonNullable<CompiledGooglePlan["sheetMutations"]> = [];
  if (/\b(?:bold|format)\b[^.\n]{0,40}\bheader(?:\s+row)?\b/i.test(prompt)) {
    mutations.push({ kind: "bold_header", range });
  }
  if (/\bauto[- ]?resize\b[^.\n]{0,40}\bcolumns?\b|\bcolumns?\b[^.\n]{0,40}\bauto[- ]?resize\b/i.test(prompt)) {
    mutations.push({ kind: "auto_resize_columns", range });
  }
  return mutations;
}

function exactA1Range(prompt: string): string | undefined {
  const qualified = prompt.match(/((?:'[^']+'|[A-Za-z0-9_]+)!\$?[A-Z]+\$?\d*(?::\$?[A-Z]+\$?\d*)?)/i)?.[1];
  if (qualified) return qualified;
  return prompt.match(/\b([A-Z]+\d*:[A-Z]+\d*)\b/i)?.[1];
}

function inferDriveActionNodes(
  prompt: string,
  resources: GoogleResourceRef[]
): Array<{
  id: string;
  title: string;
  description: string;
  plan: CompiledGooglePlan;
}> {
  const content = resources.filter(isContentResource);
  const target = content.find((resource) => resource.mimeType !== "application/vnd.google-apps.folder") ?? content[0];
  const selectedFolder = content.find((resource) =>
    resource.mimeType === "application/vnd.google-apps.folder"
  );
  const folder = content.find((resource) =>
    resource.resourceId !== target?.resourceId &&
    resource.mimeType === "application/vnd.google-apps.folder"
  );
  const connectionId = target?.connectionId ?? selectedFolder?.connectionId ?? "google-content";
  const exactName = exactQuotedName(prompt);
  if (/\bcreate\b[^.\n]{0,30}\b(?:drive\s+)?folder\b|\bcreate\s+(?:a\s+)?folder\b/i.test(prompt)) {
    if (!exactName) return [];
    return [{
      id: "drive-create",
      title: "Create approved Drive folder",
      description: "Create exactly one named Drive folder, optionally under the selected destination folder, then inspect it by ID.",
      plan: {
        operation: "drive.create",
        connectionId,
        resourceIds: unique(["google:new-content", ...(selectedFolder ? [selectedFolder.resourceId] : [])]),
        title: exactName,
        mimeType: "application/vnd.google-apps.folder",
        parentId: selectedFolder?.resourceId
      }
    }];
  }
  if (!target) return [];
  if (/\b(copy|duplicate)\b/i.test(prompt)) {
    if (!exactName) return [];
    return [{
      id: "drive-copy",
      title: `Copy ${target.name}`,
      description: "Copy the exact selected Drive resource only after rechecking its approved preimage.",
      plan: {
        operation: "drive.copy",
        connectionId,
        resourceIds: unique([target.resourceId, "google:new-content", ...(folder ? [folder.resourceId] : [])]),
        target,
        resource: target,
        title: exactName,
        parentId: folder?.resourceId
      }
    }];
  }
  if (/\brename\b/i.test(prompt)) {
    if (!exactName) return [];
    return [{
      id: "drive-rename",
      title: `Rename ${target.name}`,
      description: "Rename the exact selected Drive resource only if its approved metadata preimage is still current.",
      plan: {
        operation: "drive.rename",
        connectionId,
        resourceIds: [target.resourceId],
        target,
        resource: target,
        title: exactName
      }
    }];
  }
  if (/\bmove\b/i.test(prompt) && folder) {
    return [{
      id: "drive-move",
      title: `Move ${target.name}`,
      description: "Move the exact selected Drive resource to the exact selected destination folder after a stale-state check.",
      plan: {
        operation: "drive.move",
        connectionId,
        resourceIds: [target.resourceId, folder.resourceId],
        target,
        resource: target,
        parentId: folder.resourceId
      }
    }];
  }
  return [];
}

function inferCalendarPlan(prompt: string, resources: GoogleResourceRef[]): CompiledGooglePlan {
  const calendar = resources.find((resource) => resource.resourceType === "calendar");
  const event = resources.find((resource) => resource.resourceType === "calendar_event");
  const dateTimes = extractIsoDateTimes(prompt);
  const connectionId = calendar?.connectionId ?? event?.connectionId ?? "google-calendar";
  const calendarId = calendar?.resourceId;
  const sendUpdates = /\b(notify|notification|send updates?|email attendees?)\b/i.test(prompt)
    ? "all" as const
    : "none" as const;
  const base = {
    connectionId,
    calendarId,
    calendar,
    sendUpdates,
    ...(event ? { eventId: event.resourceId, target: event, resource: event } : {})
  };
  if (/\b(free\/?busy|availability|available times?)\b/i.test(prompt)) {
    return {
      ...base,
      operation: "calendar.freebusy",
      resourceIds: calendar ? [calendar.resourceId] : [],
      calendarIds: calendar ? [calendar.resourceId] : [],
      timeMin: dateTimes[0],
      timeMax: dateTimes[1]
    };
  }
  if (event && /\b(cancel|remove)\b/i.test(prompt)) {
    return {
      ...base,
      operation: "calendar.cancel",
      resourceIds: unique([...(calendar ? [calendar.resourceId] : []), event.resourceId])
    };
  }
  if (event && /\b(update|edit|reschedule|move)\b/i.test(prompt)) {
    const title = exactQuotedName(prompt);
    const start = dateTimes[0];
    return {
      ...base,
      operation: "calendar.update",
      resourceIds: unique([...(calendar ? [calendar.resourceId] : []), event.resourceId]),
      eventPatch: {
        ...(title ? { summary: title } : {}),
        ...(start
          ? {
              start: { dateTime: start },
              end: { dateTime: new Date(Date.parse(start) + 30 * 60_000).toISOString() }
            }
          : {})
      }
    };
  }
  if (/\b(read|list|show|inspect)\b/i.test(prompt)) {
    return {
      ...base,
      operation: "calendar.read",
      resourceIds: unique([
        ...(calendar ? [calendar.resourceId] : []),
        ...(event ? [event.resourceId] : [])
      ]),
      timeMin: dateTimes[0],
      timeMax: dateTimes[1]
    };
  }
  const attendees = unique(
    (prompt.match(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g) ?? []).map((email) => email.toLowerCase())
  );
  const start = dateTimes[0];
  return {
    ...base,
    operation: "calendar.create",
    resourceIds: unique([...(calendar ? [calendar.resourceId] : []), "google:new-calendar-event"]),
    event: start
      ? {
          summary: exactQuotedName(prompt) ?? `Follow up: ${prompt.replace(/\s+/g, " ").slice(0, 180)}`,
          description: "Created from an explicitly approved Orchize outcome graph.",
          start: { dateTime: start },
          end: { dateTime: new Date(Date.parse(start) + 30 * 60_000).toISOString() },
          ...(attendees.length ? { attendees: attendees.map((email) => ({ email })) } : {})
        }
      : undefined
  };
}

function inferTasksPlan(prompt: string, resources: GoogleResourceRef[]): CompiledGooglePlan {
  const taskList = resources.find((resource) => resource.resourceType === "task_list");
  const tasks = resources.filter((resource) => resource.resourceType === "task");
  const target = tasks[0];
  const base = {
    connectionId: taskList?.connectionId ?? target?.connectionId ?? "google-tasks",
    taskListId: taskList?.resourceId,
    taskList,
    ...(target ? { taskId: target.resourceId, target, resource: target } : {})
  };
  if (target && /\b(complete|completed|done|finish)\b/i.test(prompt)) {
    return { ...base, operation: "tasks.complete", resourceIds: selectedTaskResourceIds(taskList, tasks) };
  }
  if (target && /\b(move|reorder|nest)\b/i.test(prompt)) {
    return {
      ...base,
      operation: "tasks.move",
      resourceIds: selectedTaskResourceIds(taskList, tasks),
      parentTaskId: tasks[1]?.resourceId
    };
  }
  if (target && /\b(update|edit|rename|revise)\b/i.test(prompt)) {
    const title = exactQuotedName(prompt);
    return {
      ...base,
      operation: "tasks.update",
      resourceIds: selectedTaskResourceIds(taskList, tasks),
      taskPatch: title ? { title } : {}
    };
  }
  if (/\b(read|list|show|inspect)\b/i.test(prompt)) {
    return {
      ...base,
      operation: "tasks.read",
      resourceIds: selectedTaskResourceIds(taskList, target ? [target] : [])
    };
  }
  return {
    ...base,
    operation: "tasks.create",
    resourceIds: unique([...(taskList ? [taskList.resourceId] : []), "google:new-task"]),
    task: {
      title: (exactQuotedName(prompt) ?? `Follow up: ${prompt.replace(/\s+/g, " ")}`).slice(0, 1_024),
      notes: "Created from an explicitly approved Orchize outcome graph."
    }
  };
}

function selectedTaskResourceIds(
  taskList: GoogleResourceRef | undefined,
  tasks: GoogleResourceRef[]
): string[] {
  return unique([...(taskList ? [taskList.resourceId] : []), ...tasks.map((task) => task.resourceId)]);
}

function extractIsoDateTimes(prompt: string): string[] {
  const values = prompt.match(/\b20\d{2}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})\b/g) ?? [];
  return values.flatMap((value) => {
    const normalized = value.replace(" ", "T").replace(/([+-]\d{2})(\d{2})$/, "$1:$2");
    const parsed = new Date(normalized);
    return Number.isNaN(parsed.getTime()) ? [] : [parsed.toISOString()];
  });
}

function exactQuotedName(prompt: string): string | undefined {
  const value = prompt.match(/[“"]([^”"\r\n]{1,240})[”"]/u)?.[1]?.trim();
  return value || undefined;
}

function calendarActionTitle(operation: string): string {
  return ({
    "calendar.freebusy": "Check Calendar availability",
    "calendar.read": "Read approved Calendar events",
    "calendar.create": "Create approved Calendar event",
    "calendar.update": "Update approved Calendar event",
    "calendar.cancel": "Cancel approved Calendar event"
  } as Record<string, string>)[operation] ?? "Use approved Calendar";
}

function tasksActionTitle(operation: string): string {
  return ({
    "tasks.read": "Read approved Tasks list",
    "tasks.create": "Create approved Task",
    "tasks.update": "Update approved Task",
    "tasks.move": "Move approved Task",
    "tasks.complete": "Complete approved Task"
  } as Record<string, string>)[operation] ?? "Use approved Tasks list";
}

function googleResourceKind(resource: GoogleResourceRef): OutcomeContract["permittedResources"][number]["kind"] {
  if (resource.resourceType === "calendar" || resource.resourceType === "calendar_event") {
    return "google_calendar";
  }
  if (resource.resourceType === "task" || resource.resourceType === "task_list") return "google_tasks";
  return "google_drive";
}

function isContentResource(resource: GoogleResourceRef): boolean {
  return ["drive_file", "doc", "sheet", "slide"].includes(resource.resourceType);
}

function inferResourceAccess(prompt: string, resource: GoogleResourceRef): "read" | "write" {
  if (!resource.selectedByUser) return "read";
  const isFolder = resource.mimeType === "application/vnd.google-apps.folder";
  if (isFolder && /\b(create|copy|duplicate|move)\b/i.test(prompt)) return "write";
  if (resource.resourceType === "calendar" && /\b(create|schedule|add)\b/i.test(prompt)) return "write";
  if (resource.resourceType === "task_list" && /\b(create|add)\b/i.test(prompt)) return "write";
  if (/\b(copy|duplicate)\b/i.test(prompt)) return "read";
  return /\b(edit|update|write|rename|move|complete|cancel|reschedule|format|resize)\b/i.test(prompt)
    ? "write"
    : "read";
}

function taskFamily(
  task: TaskSpec,
  prompt: string,
  resources: GoogleResourceRef[]
): string {
  const value = prompt.toLowerCase();
  if (
    resources.length > 0 &&
    /\b(?:launch|go[- ]?no[- ]?go|market entry|decision)\b/.test(value)
  ) {
    return "selected_workspace_launch_decision";
  }
  if (
    /\b(?:sheet|spreadsheet|formula|range)\b/.test(value) &&
    /\b(?:reconcil|verify|audit|correct|update)\b/.test(value)
  ) {
    return "spreadsheet_reconciliation";
  }
  if (
    resources.length > 0 &&
    /\b(?:source|citation|evidence|research)\b/.test(value) &&
    /\b(?:brief|memo|doc)\b/.test(value) &&
    /\b(?:slides?|deck|presentation)\b/.test(value)
  ) {
    return "sourced_brief_and_deck";
  }
  return `${task.domain}:${task.taskType}`;
}

function conciseTitle(value: string, fallback: string): string {
  const title = value.replace(/\s+/g, " ").trim();
  if (!title) return fallback;
  return title.length > 72 ? `${title.slice(0, 69)}...` : title;
}

function dedupeResources(resources: GoogleResourceRef[]): GoogleResourceRef[] {
  const seen = new Set<string>();
  return resources.filter((resource) => {
    const key = `${resource.connectionId}:${resource.resourceId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function assertCoordinationSelectionHandles(resources: GoogleResourceRef[]): void {
  for (const resource of resources) {
    if (
      (resource.resourceType === "calendar" || resource.resourceType === "task_list") &&
      !resource.selectionHandle
    ) {
      throw new Error(
        `${resource.resourceType === "calendar" ? "Calendar" : "Task list"} resources require a current desktop selection handle.`
      );
    }
  }
}

function unique<T>(items: readonly T[]): T[] {
  return [...new Set(items)];
}

function safeId(value: string): string {
  return value.replace(/[^a-z0-9_-]+/gi, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "selected";
}

function boundedNumber(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function roundUsd(value: number): number {
  return Math.round(value * 100_000) / 100_000;
}

function roundMinutes(value: number): number {
  return Math.floor(Math.max(0, value) * 1_000_000) / 1_000_000;
}
