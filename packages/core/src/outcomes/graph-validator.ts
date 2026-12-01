import type {
  OutcomeContract,
  PermissionEnvelope,
  SideEffectClass,
  WorkGraph,
  WorkNode
} from "@orchize/contracts";
import { HARD_WORK_GRAPH_LIMITS } from "@orchize/contracts";

export interface GraphValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  depth: number;
}

const FORBIDDEN_AUTONOMOUS_EFFECTS: SideEffectClass[] = [
  "permanent_delete",
  "publish",
  "host_execute",
  "credentials"
];

export function validateWorkGraph(
  contract: OutcomeContract,
  graph: WorkGraph
): GraphValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  validateContract(contract, errors);
  if (graph.nodes.length === 0) errors.push("Graph has no nodes.");
  if (graph.nodes.some((node) => node.outcomeId !== graph.outcomeId)) {
    errors.push("Graph outcome ID does not match every node.");
  }
  if (!Number.isInteger(graph.revision) || graph.revision < 1) {
    errors.push("Graph revision must be a positive integer.");
  }
  if (!Number.isInteger(graph.limits.maxNodes) || graph.limits.maxNodes < 1) {
    errors.push("Graph node limit must be a positive integer.");
  }
  if (graph.nodes.length > graph.limits.maxNodes) {
    errors.push(`Graph has ${graph.nodes.length} nodes; limit is ${graph.limits.maxNodes}.`);
  }
  if (graph.limits.maxNodes > HARD_WORK_GRAPH_LIMITS.maxNodes) {
    errors.push(`Graph node limit exceeds hard maximum ${HARD_WORK_GRAPH_LIMITS.maxNodes}.`);
  }
  if (graph.nodes.length > HARD_WORK_GRAPH_LIMITS.maxNodes) {
    errors.push(`Graph exceeds hard node limit ${HARD_WORK_GRAPH_LIMITS.maxNodes}.`);
  }
  if (!Number.isInteger(graph.limits.maxDepth) || graph.limits.maxDepth < 1) {
    errors.push("Graph depth limit must be a positive integer.");
  } else if (graph.limits.maxDepth > HARD_WORK_GRAPH_LIMITS.maxDepth) {
    errors.push(`Graph depth limit exceeds hard maximum ${HARD_WORK_GRAPH_LIMITS.maxDepth}.`);
  }
  if (!Number.isInteger(graph.limits.maxConcurrency) || graph.limits.maxConcurrency < 1 || graph.limits.maxConcurrency > HARD_WORK_GRAPH_LIMITS.maxConcurrency) {
    errors.push(`Graph concurrency must be between 1 and ${HARD_WORK_GRAPH_LIMITS.maxConcurrency}.`);
  }
  if (!Number.isInteger(graph.limits.maxReplans) || graph.limits.maxReplans < 0 || graph.limits.maxReplans > HARD_WORK_GRAPH_LIMITS.maxReplans) {
    errors.push(`Graph replan limit must be between 0 and ${HARD_WORK_GRAPH_LIMITS.maxReplans}.`);
  }

  const byId = new Map<string, WorkNode>();
  for (const node of graph.nodes) {
    if (new Set(node.dependsOn).size !== node.dependsOn.length) {
      errors.push(`Node ${node.id} declares duplicate dependencies.`);
    }
    if (byId.has(node.id)) errors.push(`Duplicate node ID: ${node.id}.`);
    byId.set(node.id, node);
    validateNode(contract, node, errors, warnings);
  }
  for (const node of graph.nodes) {
    for (const dependency of node.dependsOn) {
      if (!byId.has(dependency)) errors.push(`Node ${node.id} depends on missing node ${dependency}.`);
      if (dependency === node.id) errors.push(`Node ${node.id} cannot depend on itself.`);
    }
  }
  const edgeIds = new Set<string>();
  const dependencyEdges = new Set<string>();
  for (const edge of graph.edges) {
    if (edgeIds.has(edge.id)) errors.push(`Duplicate edge ID: ${edge.id}.`);
    edgeIds.add(edge.id);
    if (!byId.has(edge.fromNodeId) || !byId.has(edge.toNodeId)) {
      errors.push(`Edge ${edge.id} references a missing node.`);
    }
    if (!byId.get(edge.toNodeId)?.dependsOn.includes(edge.fromNodeId)) {
      errors.push(`Edge ${edge.id} is not declared by its target node dependency list.`);
    }
    dependencyEdges.add(`${edge.fromNodeId}\u0000${edge.toNodeId}`);
  }
  for (const node of graph.nodes) {
    for (const dependency of node.dependsOn) {
      if (!dependencyEdges.has(`${dependency}\u0000${node.id}`)) {
        errors.push(`Node ${node.id} dependency ${dependency} has no matching graph edge.`);
      }
    }
    for (const requirement of node.inputArtifactRequirements) {
      if (!requirement.fromNodeId) continue;
      const producer = byId.get(requirement.fromNodeId);
      if (!producer) {
        errors.push(`Node ${node.id} input ${requirement.kind} references missing producer ${requirement.fromNodeId}.`);
        continue;
      }
      if (!node.dependsOn.includes(requirement.fromNodeId)) {
        errors.push(`Node ${node.id} consumes ${requirement.fromNodeId} without declaring it as a dependency.`);
      }
      if (
        requirement.required &&
        !producer.outputArtifactRequirements.some((output) =>
          output.required && artifactKindsMatch(output.kind, requirement.kind)
        )
      ) {
        errors.push(`Node ${node.id} requires ${requirement.kind}, but ${requirement.fromNodeId} cannot produce it.`);
      }
    }
  }

  const cycle = findCycle(graph.nodes);
  if (cycle) errors.push(`Graph must be acyclic; cycle detected: ${cycle.join(" -> ")}.`);
  const depth = cycle ? Number.POSITIVE_INFINITY : graphDepth(graph.nodes);
  if (depth > graph.limits.maxDepth || depth > HARD_WORK_GRAPH_LIMITS.maxDepth) {
    errors.push(`Graph depth ${depth} exceeds its allowed depth.`);
  }

  const deliverableIds = new Set<string>();
  for (const deliverableNodeId of graph.deliverableNodeIds) {
    if (deliverableIds.has(deliverableNodeId)) {
      errors.push(`Duplicate deliverable node ID: ${deliverableNodeId}.`);
    }
    deliverableIds.add(deliverableNodeId);
    const node = byId.get(deliverableNodeId);
    if (!node) {
      errors.push(`Deliverable node ${deliverableNodeId} is missing.`);
      continue;
    }
    if (!node.outputArtifactRequirements.some((output) => output.required)) {
      errors.push(`Deliverable node ${deliverableNodeId} has no required output artifact.`);
    }
  }
  if (graph.deliverableNodeIds.length < contract.deliverables.length) {
    errors.push("Not every contract deliverable has a reachable graph output.");
  }
  const deliverableNodes = graph.deliverableNodeIds
    .map((id) => byId.get(id))
    .filter((node): node is WorkNode => Boolean(node));
  if (contract.qualityFloor.humanReviewRequired) {
    for (const node of deliverableNodes) {
      if (!node.verifierChain.some((verifier) => verifier.required && verifier.kind === "human_review")) {
        errors.push(
          `Deliverable node ${node.id} must declare a required human review for this quality floor.`
        );
      }
    }
  }
  for (const deliverable of contract.deliverables) {
    const reachable = deliverable.requiredArtifactKinds.every((requiredKind) =>
      deliverableNodes.some((node) => node.outputArtifactRequirements.some((output) =>
        output.required && artifactKindsMatch(output.kind, requiredKind)
      ))
    );
    if (!reachable) {
      errors.push(`Contract deliverable ${deliverable.id} has no reachable required artifact output.`);
    }
  }

  const verifierIds = new Set(graph.nodes.flatMap((node) => node.verifierChain.map((item) => item.id)));
  for (const verifierId of contract.qualityFloor.verifierIds) {
    if (!verifierIds.has(verifierId)) {
      errors.push(`Quality-floor verifier ${verifierId} is absent from the graph.`);
    }
  }

  const totalCash = graph.nodes.reduce((sum, node) => sum + node.budget.maxCashUsd, 0);
  if (totalCash > contract.limits.cashUsd + 1e-8) {
    errors.push(`Node cash budgets total $${totalCash.toFixed(5)}, above the $${contract.limits.cashUsd.toFixed(5)} outcome envelope.`);
  }
  const criticalWall = cycle ? Number.POSITIVE_INFINITY : criticalPathWallTime(graph.nodes);
  if (criticalWall > contract.limits.wallTimeMs) {
    errors.push("Critical-path wall-time budgets exceed the outcome envelope.");
  }
  const totalHuman = graph.nodes.reduce((sum, node) => sum + (node.budget.maxHumanMinutes ?? 0), 0);
  if (contract.limits.humanMinutes !== undefined && totalHuman > contract.limits.humanMinutes) {
    errors.push("Node human-minute budgets exceed the outcome envelope.");
  }
  return { valid: errors.length === 0, errors, warnings, depth };
}

function validateContract(contract: OutcomeContract, errors: string[]): void {
  if (!contract.requestedOutcome.trim()) errors.push("Outcome contract has no requested outcome.");
  if (!contract.deliverables.length) errors.push("Outcome contract has no deliverables.");
  const deliverableIds = contract.deliverables.map((deliverable) => deliverable.id);
  if (new Set(deliverableIds).size !== deliverableIds.length) {
    errors.push("Outcome contract has duplicate deliverable IDs.");
  }
  for (const deliverable of contract.deliverables) {
    if (!deliverable.id.trim() || !deliverable.title.trim() || !deliverable.requiredArtifactKinds.length) {
      errors.push("Every outcome deliverable needs an ID, title, and required artifact kind.");
    }
  }
  if (!Number.isFinite(contract.qualityFloor.minimum) || contract.qualityFloor.minimum < 0) {
    errors.push("Outcome quality floor must be finite and non-negative.");
  }
  for (const [dimension, threshold] of Object.entries(contract.materialityThresholds)) {
    if (!Number.isFinite(threshold) || Number(threshold) < 0) {
      errors.push(`Outcome materiality threshold ${dimension} must be finite and non-negative.`);
    }
  }
  if (!contract.objectivePriority.length || new Set(contract.objectivePriority).size !== contract.objectivePriority.length) {
    errors.push("Outcome objective priority must be non-empty and contain no duplicates.");
  }
  if (!Number.isFinite(contract.limits.cashUsd) || contract.limits.cashUsd < 0) {
    errors.push("Outcome cash limit must be finite and non-negative.");
  }
  if (!Number.isFinite(contract.limits.wallTimeMs) || contract.limits.wallTimeMs <= 0) {
    errors.push("Outcome wall-time limit must be finite and positive.");
  }
  if (contract.limits.humanMinutes !== undefined &&
      (!Number.isFinite(contract.limits.humanMinutes) || contract.limits.humanMinutes < 0)) {
    errors.push("Outcome human-minute limit must be finite and non-negative.");
  }
  if (contract.deadlineAt && !Number.isFinite(Date.parse(contract.deadlineAt))) {
    errors.push("Outcome deadline is invalid.");
  }
  const resourceIds = contract.permittedResources.map((resource) => resource.id);
  if (new Set(resourceIds).size !== resourceIds.length) errors.push("Outcome resource permissions contain duplicates.");
  if (new Set(contract.permittedProviderIds).size !== contract.permittedProviderIds.length) {
    errors.push("Outcome provider permissions contain duplicates.");
  }
  if (new Set(contract.permittedExecutorKinds).size !== contract.permittedExecutorKinds.length) {
    errors.push("Outcome executor permissions contain duplicates.");
  }
  const allowedResources = new Set(contract.dataPolicy.allowedResourceIds);
  const allowedProviders = new Set(contract.dataPolicy.allowedProviderIds);
  for (const resource of contract.permittedResources) {
    if (!allowedResources.has(resource.id)) errors.push(`Resource ${resource.id} is outside the outcome data policy.`);
  }
  for (const providerId of contract.permittedProviderIds) {
    if (!allowedProviders.has(providerId)) errors.push(`Provider ${providerId} is outside the outcome data policy.`);
  }
}

function validateNode(
  contract: OutcomeContract,
  node: WorkNode,
  errors: string[],
  warnings: string[]
): void {
  if (!node.title.trim() || !node.description.trim()) {
    errors.push(`Node ${node.id} is missing a title or description.`);
  }
  if (node.verifierChain.length === 0 || !node.verifierChain.some((item) => item.required)) {
    errors.push(`Node ${node.id} has no required verifier.`);
  }
  if (node.permittedExecutors.length === 0) {
    errors.push(`Node ${node.id} has no permitted executor.`);
  }
  for (const executor of node.permittedExecutors) {
    if (!contract.permittedExecutorKinds.includes(executor)) {
      errors.push(`Node ${node.id} expands executor permission to ${executor}.`);
    }
  }
  validatePermissionSubset(node.id, node.permissionEnvelope, contract, errors);
  if (!node.outputArtifactRequirements.some((output) => output.required)) {
    errors.push(`Node ${node.id} has no required output artifact.`);
  }
  const verifierIds = node.verifierChain.map((item) => item.id);
  if (new Set(verifierIds).size !== verifierIds.length) {
    errors.push(`Node ${node.id} has duplicate verifier IDs.`);
  }
  if (node.retryPolicy.maxRetries < 0 || node.retryPolicy.maxRetries > 1) {
    errors.push(`Node ${node.id} retry policy is outside the alpha bound of one retry.`);
  }
  if (!Number.isFinite(node.retryPolicy.backoffMs) ||
      node.retryPolicy.backoffMs < 0 || node.retryPolicy.backoffMs > 60_000) {
    errors.push(`Node ${node.id} retry backoff must be between zero and 60 seconds.`);
  }
  if (node.budget.maxAttempts < 1 || node.budget.maxAttempts > 2) {
    errors.push(`Node ${node.id} attempt limit is outside the alpha bound of two.`);
  }
  if (node.budget.maxAttempts !== node.retryPolicy.maxRetries + 1) {
    errors.push(`Node ${node.id} attempt and retry limits disagree.`);
  }
  if (!Number.isFinite(node.budget.maxCashUsd) || node.budget.maxCashUsd < 0 ||
      !Number.isFinite(node.budget.maxWallTimeMs) || node.budget.maxWallTimeMs <= 0 ||
      (node.budget.maxHumanMinutes !== undefined &&
        (!Number.isFinite(node.budget.maxHumanMinutes) || node.budget.maxHumanMinutes < 0))) {
    errors.push(`Node ${node.id} has an invalid budget.`);
  }
  if (node.permissionEnvelope.sideEffects.some((effect) => FORBIDDEN_AUTONOMOUS_EFFECTS.includes(effect))) {
    errors.push(`Node ${node.id} declares an effect that the autonomous graph cannot execute.`);
  }
  if (node.permissionEnvelope.sideEffects.includes("write_external") && node.parallelSafe) {
    warnings.push(`Node ${node.id} writes externally and will be serialized by resource lock despite parallelSafe.`);
  }
}

function validatePermissionSubset(
  nodeId: string,
  permission: PermissionEnvelope,
  contract: OutcomeContract,
  errors: string[]
): void {
  const resources = new Set(contract.permittedResources.map((item) => item.id));
  const providers = new Set(contract.permittedProviderIds);
  const policyResources = new Set(contract.dataPolicy.allowedResourceIds);
  const policyProviders = new Set(contract.dataPolicy.allowedProviderIds);
  for (const id of permission.resourceIds) {
    if (!resources.has(id)) errors.push(`Node ${nodeId} expands resource permission to ${id}.`);
    if (!policyResources.has(id)) errors.push(`Node ${nodeId} uses resource ${id} outside the data policy.`);
  }
  for (const id of permission.providerIds) {
    if (!providers.has(id)) errors.push(`Node ${nodeId} expands provider permission to ${id}.`);
    if (!policyProviders.has(id)) errors.push(`Node ${nodeId} uses provider ${id} outside the data policy.`);
  }
  if (permission.networkHosts.length) {
    errors.push(`Node ${nodeId} declares arbitrary network hosts; typed connectors must own external network access.`);
  }
  if (permission.dataClasses.length !== 1 ||
      permission.dataClasses[0] !== contract.dataPolicy.classification) {
    errors.push(`Node ${nodeId} data classification does not match the outcome data policy.`);
  }
  if (permission.sideEffects.includes("model_egress") && permission.providerIds.length === 0) {
    errors.push(`Node ${nodeId} declares model egress without an exact provider permission.`);
  }
  if ((permission.sideEffects.includes("read_external") || permission.sideEffects.includes("write_external")) &&
      permission.resourceIds.length === 0) {
    errors.push(`Node ${nodeId} declares external access without an exact resource permission.`);
  }
  if (permission.sideEffects.includes("write_external")) {
    const writable = new Set(
      contract.permittedResources.filter((item) => item.access === "write").map((item) => item.id)
    );
    if (![...permission.resourceIds].some((id) => writable.has(id))) {
      errors.push(`Node ${nodeId} has external-write effects but no writable resource permission.`);
    }
  }
}

function artifactKindsMatch(produced: string, required: string): boolean {
  const normalize = (value: string) => value.replace(/^(google-)+/, "").toLowerCase();
  return normalize(produced) === normalize(required);
}

function findCycle(nodes: WorkNode[]): string[] | undefined {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const path: string[] = [];
  const visit = (id: string): string[] | undefined => {
    if (visiting.has(id)) return [...path.slice(path.indexOf(id)), id];
    if (visited.has(id)) return undefined;
    visiting.add(id);
    path.push(id);
    for (const dependency of byId.get(id)?.dependsOn ?? []) {
      const cycle = visit(dependency);
      if (cycle) return cycle;
    }
    path.pop();
    visiting.delete(id);
    visited.add(id);
    return undefined;
  };
  for (const node of nodes) {
    const cycle = visit(node.id);
    if (cycle) return cycle;
  }
  return undefined;
}

function graphDepth(nodes: WorkNode[]): number {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const memo = new Map<string, number>();
  const depth = (id: string): number => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    const value = 1 + Math.max(0, ...(byId.get(id)?.dependsOn ?? []).map(depth));
    memo.set(id, value);
    return value;
  };
  return Math.max(0, ...nodes.map((node) => depth(node.id)));
}

function criticalPathWallTime(nodes: WorkNode[]): number {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const memo = new Map<string, number>();
  const duration = (id: string): number => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    const node = byId.get(id);
    if (!node) return 0;
    const value = node.budget.maxWallTimeMs + Math.max(0, ...node.dependsOn.map(duration));
    memo.set(id, value);
    return value;
  };
  return Math.max(0, ...nodes.map((node) => duration(node.id)));
}
