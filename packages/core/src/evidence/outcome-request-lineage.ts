import { createHash } from "node:crypto";
import type { OutcomeRecord, OutcomeRequestLineage, WorkGraph } from "@orchize/contracts";
import type { TelemetryStore } from "../telemetry/telemetry-store.js";
const sha = (text: string, encoding: BufferEncoding = "utf8") => createHash("sha256").update(text, encoding).digest("hex");

export function graphRequestInputs(graph: WorkGraph): Array<string | null> {
  return [...new Set(graph.nodes.map(node => typeof node.taskSpec?.originalPrompt === "string" && node.taskSpec.originalPrompt.trim()
    ? node.taskSpec.originalPrompt : null))];
}

export function projectRequestLineage(outcome: OutcomeRecord, retained?: ReturnType<TelemetryStore["listOutcomeRequestInputs"]>): OutcomeRequestLineage {
  const byRevision = new Map<number, Array<string | null>>();
  for (const row of retained?.inputs ?? []) byRevision.set(row.revision, [...(byRevision.get(row.revision) ?? []), row.prompt]);
  byRevision.set(outcome.graph.revision, graphRequestInputs(outcome.graph));
  const revisions: OutcomeRequestLineage["revisions"] = [], observed = new Set<string>();
  if (outcome.admission?.originalInputSha256) observed.add(outcome.admission.originalInputSha256);
  for (const row of retained?.inputs ?? []) if (typeof row.prompt === "string" && row.prompt.trim()) observed.add(sha(row.prompt));
  const archivedCurrent = retained?.inputs.filter(row => row.revision === outcome.graph.revision).map(row => row.prompt);
  const currentValues = graphRequestInputs(outcome.graph);
  const currentMatchesArchive = !archivedCurrent?.length || JSON.stringify([...new Set(archivedCurrent)].sort()) === JSON.stringify([...currentValues].sort());
  for (const [graphRevision, values] of [...byRevision].sort(([a], [b]) => a - b)) {
    const prompts = [...new Set(values.filter((value): value is string => typeof value === "string" && value.trim().length > 0))];
    prompts.forEach(prompt => observed.add(sha(prompt)));
    const status = prompts.length === 1 && !values.includes(null) ? "known" : prompts.length > 1 ? "ambiguous" : "unavailable";
    const prompt = status === "known" ? prompts[0]! : null;
    revisions.push({ graphRevision, status, inputSha256: prompt === null ? null : sha(prompt),
      codeUnitsSha256: prompt === null ? null : sha(prompt, "utf16le"), codeUnits: prompt?.length ?? null });
  }
  const current = revisions.find(row => row.graphRevision === outcome.graph.revision)!;
  return { version: 1, complete: revisions.length === outcome.graph.revision && revisions.every((row, index) => row.graphRevision === index + 1 && row.status === "known") &&
    (!retained || retained.revisionCount <= 100) && currentMatchesArchive, currentInputSha256: current.inputSha256, currentCodeUnitsSha256: current.codeUnitsSha256,
    observedInputSha256s: [...observed].sort(), revisions };
}

export function collectRequestLineage(telemetry: TelemetryStore, outcome: OutcomeRecord): OutcomeRequestLineage {
  return projectRequestLineage(outcome, telemetry.listOutcomeRequestInputs(outcome.id));
}

export function readRequestPage(telemetry: TelemetryStore, outcome: OutcomeRecord, revision: number, offset: number) {
  if (!Number.isSafeInteger(revision) || revision < 1 || !Number.isSafeInteger(offset) || offset < 0) throw new Error("A valid request revision and character offset are required.");
  const graph = revision === outcome.graph.revision ? outcome.graph : telemetry.getOutcomeGraph(outcome.id, revision);
  if (!graph) throw new Error("Request revision is unavailable.");
  const prompts = graphRequestInputs(graph);
  if (prompts.length !== 1 || prompts[0] === null) throw new Error("This historical revision has no unambiguous original input.");
  const prompt = prompts[0]!;
  if (offset > prompt.length) throw new Error("Request offset exceeds the retained input.");
  const end = Math.min(prompt.length, offset + 4000);
  return { version: 1, outcomeId: outcome.id, graphRevision: revision, codeUnitsSha256: sha(prompt, "utf16le"), totalCodeUnits: prompt.length,
    offset, text: prompt.slice(offset, end), nextOffset: end < prompt.length ? end : null };
}
