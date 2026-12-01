import assert from "node:assert/strict";
import test from "node:test";
import type { OutcomePreviewRequest } from "@orchize/contracts";
import { OutcomeCompiler } from "./outcome-compiler.js";
import { validateWorkGraph } from "./graph-validator.js";

const compiler = new OutcomeCompiler();

function compile(overrides: Partial<OutcomePreviewRequest> = {}) {
  return compiler.compile({
    prompt: "Analyze selected sources and produce a sourced launch decision memo",
    permittedProviderIds: ["openai"],
    ...overrides
  });
}

test("free-form prompt compiles into a bounded validated outcome DAG", () => {
  const outcome = compile();
  const result = validateWorkGraph(outcome.contract, outcome.graph);
  assert.equal(result.valid, true, result.errors.join("\n"));
  assert.ok(outcome.graph.nodes.length <= 24);
  assert.ok(result.depth <= 8);
  assert.equal(outcome.autonomyPolicy.mode, "guided");
  assert.deepEqual(outcome.contract.objectivePriority, [
    "quality",
    "risk",
    "human_minutes",
    "cash",
    "latency"
  ]);
});

test("compiler creates explicit resource nodes and serial Google publish nodes", () => {
  const outcome = compile({
    prompt: "Using this Google Doc, produce and create a sourced Google Doc memo",
    selectedResources: [
      {
        connectionId: "content-1",
        resourceId: "doc-1",
        resourceType: "doc",
        name: "Source brief",
        mimeType: "application/vnd.google-apps.document",
        revisionId: "rev-1",
        selectedByUser: true,
        appCreated: false
      }
    ]
  });
  const result = validateWorkGraph(outcome.contract, outcome.graph);
  assert.equal(result.valid, true, result.errors.join("\n"));
  const resource = outcome.graph.nodes.find((node) => node.id.startsWith("resource-"));
  const publish = outcome.graph.nodes.find((node) =>
    node.permittedExecutors.includes("google_connector") &&
    node.permissionEnvelope.sideEffects.includes("write_external")
  );
  assert.ok(resource);
  assert.ok(publish);
  assert.equal(publish.parallelSafe, false);
  assert.ok(publish.dependsOn.some((id) => id.startsWith("draft-")));
});

test("validator rejects cycles and missing dependencies", () => {
  const outcome = compile({
    prompt: "Analyze selected sources, produce a launch memo, and prepare Gmail"
  });
  const [first, second] = outcome.graph.nodes;
  assert.ok(first && second);
  first.dependsOn = [second.id];
  second.dependsOn = [first.id, "missing-node"];
  outcome.graph.edges = [
    { id: "one", fromNodeId: second.id, toNodeId: first.id, kind: "dependency" },
    { id: "two", fromNodeId: first.id, toNodeId: second.id, kind: "dependency" },
    { id: "missing", fromNodeId: "missing-node", toNodeId: second.id, kind: "dependency" }
  ];
  const result = validateWorkGraph(outcome.contract, outcome.graph);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.includes("cycle detected")));
  assert.ok(result.errors.some((error) => error.includes("missing node")));
});

test("validator rejects permission expansion and missing verifiers", () => {
  const outcome = compile();
  const node = outcome.graph.nodes[0]!;
  node.verifierChain = [];
  node.permissionEnvelope.resourceIds.push("undeclared-resource");
  node.permissionEnvelope.providerIds.push("undeclared-provider");
  const result = validateWorkGraph(outcome.contract, outcome.graph);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.includes("no required verifier")));
  assert.ok(result.errors.some((error) => error.includes("undeclared-resource")));
  assert.ok(result.errors.some((error) => error.includes("undeclared-provider")));
});

test("validator cannot satisfy a declared human-review floor by relabeling its verifier", () => {
  const outcome = compile();
  outcome.contract.qualityFloor.humanReviewRequired = true;
  for (const nodeId of outcome.graph.deliverableNodeIds) {
    const node = outcome.graph.nodes.find((candidate) => candidate.id === nodeId)!;
    node.verifierChain = node.verifierChain.map((verifier) =>
      verifier.kind === "human_review"
        ? { ...verifier, kind: "content_hash" as const }
        : verifier
    );
  }
  const result = validateWorkGraph(outcome.contract, outcome.graph);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.includes("required human review")));
});

test("validator rejects budget and hard-limit expansion", () => {
  const outcome = compile();
  outcome.graph.nodes[0]!.budget.maxCashUsd = outcome.contract.limits.cashUsd + 1;
  outcome.graph.limits.maxConcurrency = 5;
  outcome.graph.limits.maxDepth = 9;
  const result = validateWorkGraph(outcome.contract, outcome.graph);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.includes("cash budgets")));
  assert.ok(result.errors.some((error) => error.includes("concurrency")));
  assert.ok(result.errors.some((error) => error.includes("hard maximum")));
});

test("compiler keeps human minutes separate from cash and derives coordination nodes", () => {
  const outcome = compile({
    prompt:
      "Produce a launch memo, prepare Gmail, create a Calendar follow-up, and create a Task",
    limits: { cashUsd: 2, wallTimeMs: 30 * 60_000, humanMinutes: 30 },
    selectedResources: [
      {
        connectionId: "google-calendar",
        resourceId: "primary",
        resourceType: "calendar",
        name: "Primary calendar",
        selectedByUser: true,
        appCreated: false,
        selectionHandle: "selection-calendar-primary"
      },
      {
        connectionId: "google-tasks",
        resourceId: "task-list-1",
        resourceType: "task_list",
        name: "Launch tasks",
        selectedByUser: true,
        appCreated: false,
        selectionHandle: "selection-tasks-launch"
      }
    ]
  });
  assert.equal(outcome.contract.limits.cashUsd, 2);
  assert.equal(outcome.contract.limits.humanMinutes, 30);
  assert.ok(outcome.graph.nodes.some((node) => node.id === "gmail-compose-handoff"));
  assert.ok(outcome.graph.nodes.some((node) => node.id === "calendar-follow-up"));
  assert.ok(outcome.graph.nodes.some((node) => node.id === "tasks-follow-up"));
});

test("validator rejects unreachable artifact contracts, implicit edges, and arbitrary network hosts", () => {
  const outcome = compile({
    prompt: "Analyze selected sources and produce a launch memo",
    selectedResources: [{
      connectionId: "google-content",
      resourceId: "doc-1",
      resourceType: "doc",
      name: "Source",
      selectedByUser: true,
      appCreated: false
    }]
  });
  const deliverable = outcome.graph.nodes.find((node) =>
    outcome.graph.deliverableNodeIds.includes(node.id)
  )!;
  deliverable.outputArtifactRequirements = [{ kind: "unrelated-output", required: true }];
  const dependent = outcome.graph.nodes.find((node) => node.dependsOn.length > 0)!;
  outcome.graph.edges = outcome.graph.edges.filter((edge) =>
    !(edge.toNodeId === dependent.id && edge.fromNodeId === dependent.dependsOn[0])
  );
  dependent.permissionEnvelope.networkHosts = ["arbitrary.example"];
  const result = validateWorkGraph(outcome.contract, outcome.graph);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((error) => error.includes("no reachable required artifact")));
  assert.ok(result.errors.some((error) => error.includes("no matching graph edge")));
  assert.ok(result.errors.some((error) => error.includes("arbitrary network hosts")));
});
