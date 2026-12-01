import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GoogleResourceRef } from "@orchize/contracts";
import { OutcomeCompiler } from "./outcome-compiler.js";

describe("OutcomeCompiler Google resource roles", () => {
  it("keeps Calendar and Tasks allowlists out of Drive source reads", () => {
    const resources: GoogleResourceRef[] = [
      resource("sheet-1", "sheet", "google-content"),
      resource("calendar-1", "calendar", "google-calendar"),
      resource("task-list-1", "task_list", "google-tasks")
    ];
    const outcome = new OutcomeCompiler().compile({
      prompt:
        "Use the selected Sheet to produce a launch brief, schedule a meeting at 2026-09-03 14:00Z, and add a follow-up task.",
      selectedResources: resources,
      permittedProviderIds: []
    });

    const reads = outcome.graph.nodes.filter(
      (node) => (node.executorConfig?.google as { operation?: string } | undefined)?.operation === "resource.read"
    );
    assert.deepEqual(
      reads.map((node) =>
        ((node.executorConfig?.google as { target?: GoogleResourceRef }).target?.resourceId)
      ),
      ["sheet-1"]
    );
    const calendar = outcome.graph.nodes.find((node) => node.id === "calendar-follow-up");
    const calendarPlan = calendar?.executorConfig?.google as
      | { calendarId?: string; connectionId?: string }
      | undefined;
    assert.equal(calendarPlan?.calendarId, "calendar-1");
    assert.equal(calendarPlan?.connectionId, "google-calendar");
    const task = outcome.graph.nodes.find((node) => node.id === "tasks-follow-up");
    assert.equal(
      (task?.executorConfig?.google as { taskListId?: string } | undefined)?.taskListId,
      "task-list-1"
    );
  });

  it("rejects forged Calendar and Task-list IDs without server-issued selection handles", () => {
    assert.throws(
      () => new OutcomeCompiler().compile({
        prompt: "Schedule a Calendar follow-up.",
        selectedResources: [{
          ...resource("calendar-forged", "calendar", "google-calendar"),
          selectionHandle: undefined
        }],
        permittedProviderIds: []
      }),
      /current desktop selection handle/i
    );
    assert.throws(
      () => new OutcomeCompiler().compile({
        prompt: "Create a follow-up Task.",
        selectedResources: [{
          ...resource("tasks-forged", "task_list", "google-tasks"),
          selectionHandle: undefined
        }],
        permittedProviderIds: []
      }),
      /current desktop selection handle/i
    );
  });

  it("compiles Drive inspect, export, create, copy, rename, and move as discriminated operations", () => {
    const doc = resource(
      "doc-1",
      "doc",
      "google-content",
      "application/vnd.google-apps.document"
    );
    const folder = resource(
      "folder-1",
      "drive_file",
      "google-content",
      "application/vnd.google-apps.folder"
    );
    const operation = (prompt: string, selectedResources: GoogleResourceRef[], id?: string) => {
      const outcome = new OutcomeCompiler().compile({
        prompt,
        selectedResources,
        permittedProviderIds: []
      });
      const node = id
        ? outcome.graph.nodes.find((candidate) => candidate.id === id)
        : outcome.graph.nodes.find((candidate) =>
            String((candidate.executorConfig?.google as { operation?: string } | undefined)?.operation).startsWith("drive.")
          );
      return node?.executorConfig?.google as { operation?: string; [key: string]: unknown } | undefined;
    };

    assert.equal(operation("Inspect the selected Drive file.", [folder])?.operation, "drive.inspect");
    assert.equal(operation("Export the selected Google Doc as PDF.", [doc])?.operation, "drive.export");
    assert.equal(operation("Create a Drive folder named “Launch evidence”.", [], "drive-create")?.operation, "drive.create");
    assert.equal(operation("Copy the selected Drive file as “Launch brief copy”.", [doc, folder], "drive-copy")?.operation, "drive.copy");
    assert.equal(operation("Rename the selected Drive file to “Approved launch brief”.", [doc], "drive-rename")?.operation, "drive.rename");
    const move = operation("Move the selected Drive file into the selected folder.", [doc, folder], "drive-move");
    assert.equal(move?.operation, "drive.move");
    assert.equal(move?.parentId, "folder-1");
  });

  it("compiles bounded Calendar and Tasks reads and stale-checked writes", () => {
    const calendar = resource("calendar-1", "calendar", "google-calendar");
    const event = resource("event-1", "calendar_event", "google-calendar");
    const taskList = resource("task-list-1", "task_list", "google-tasks");
    const task = resource("task-1", "task", "google-tasks");
    const parent = resource("task-parent", "task", "google-tasks");
    const compiledOperation = (
      prompt: string,
      selectedResources: GoogleResourceRef[],
      nodeId: string
    ) => {
      const outcome = new OutcomeCompiler().compile({ prompt, selectedResources, permittedProviderIds: [] });
      return outcome.graph.nodes.find((node) => node.id === nodeId)?.executorConfig?.google as
        | { operation?: string; [key: string]: unknown }
        | undefined;
    };

    assert.equal(
      compiledOperation(
        "Check Calendar free/busy from 2026-09-03T14:00Z to 2026-09-03T18:00Z.",
        [calendar],
        "calendar-follow-up"
      )?.operation,
      "calendar.freebusy"
    );
    assert.equal(compiledOperation("Read the selected Calendar event.", [calendar, event], "calendar-follow-up")?.operation, "calendar.read");
    assert.equal(
      compiledOperation(
        "Reschedule the selected Calendar event to 2026-09-04T16:00Z.",
        [calendar, event],
        "calendar-follow-up"
      )?.operation,
      "calendar.update"
    );
    assert.equal(compiledOperation("Cancel the selected Calendar event.", [calendar, event], "calendar-follow-up")?.operation, "calendar.cancel");
    assert.equal(
      compiledOperation("Schedule a Calendar event at 2026-09-05T10:00Z.", [calendar], "calendar-follow-up")?.operation,
      "calendar.create"
    );

    assert.equal(compiledOperation("List the selected Tasks list.", [taskList], "tasks-follow-up")?.operation, "tasks.read");
    assert.equal(compiledOperation("Create a Task named “Review evidence”.", [taskList], "tasks-follow-up")?.operation, "tasks.create");
    assert.equal(compiledOperation("Rename the selected Task to “Review launch evidence”.", [taskList, task], "tasks-follow-up")?.operation, "tasks.update");
    assert.equal(compiledOperation("Move the selected Task under the other selected Task.", [taskList, task, parent], "tasks-follow-up")?.operation, "tasks.move");
    assert.equal(compiledOperation("Complete the selected Task.", [taskList, task], "tasks-follow-up")?.operation, "tasks.complete");
  });

  it("does not turn technical event or task language into Google coordination", () => {
    const prompts = [
      "Create a self-contained SVG with no scripts, external links, or event handlers.",
      "Implement a task runner and task queue for the local TypeScript application.",
      "Explain the event-driven task graph without scheduling anything."
    ];
    for (const prompt of prompts) {
      const outcome = new OutcomeCompiler().compile({
        prompt,
        permittedProviderIds: ["local"]
      });
      assert.equal(
        outcome.graph.nodes.some((node) =>
          node.id === "calendar-follow-up" || node.id === "tasks-follow-up"
        ),
        false,
        prompt
      );
      assert.equal(
        outcome.contract.permittedExecutorKinds.includes("google_connector"),
        false,
        prompt
      );
    }

    const scheduled = new OutcomeCompiler().compile({
      prompt: "Schedule an event at 2026-09-05T10:00Z.",
      permittedProviderIds: []
    });
    assert.ok(scheduled.graph.nodes.some((node) => node.id === "calendar-follow-up"));
    assert.ok(scheduled.contract.permittedExecutorKinds.includes("google_connector"));
  });

  it("compiles exact-range Sheets formatting through typed batchUpdate mutations", () => {
    const sheet = resource(
      "sheet-1",
      "sheet",
      "google-content",
      "application/vnd.google-apps.spreadsheet"
    );
    const outcome = new OutcomeCompiler().compile({
      prompt: "Update the selected Google Sheet: bold the header row and auto-resize columns in Sheet1!A1:Z1.",
      selectedResources: [sheet],
      permittedProviderIds: []
    });
    const publish = outcome.graph.nodes.find((node) =>
      (node.executorConfig?.google as { operation?: string } | undefined)?.operation === "sheet.batchUpdate"
    );
    const plan = publish?.executorConfig?.google as
      | { operation?: string; sheetMutations?: unknown[]; touchedRanges?: string[] }
      | undefined;
    assert.equal(plan?.sheetMutations?.length, 2);
    assert.deepEqual(plan?.touchedRanges, ["Sheet1!A1:Z1"]);
    assert.deepEqual(publish?.outputArtifactRequirements.map((output) => output.kind), ["google-spreadsheet"]);
  });
});

describe("OutcomeCompiler sealed execution capability", () => {
  it("does not route arbitrary implementation work to the fixed data profiler", () => {
    const outcome = new OutcomeCompiler().compile({
      prompt: "Implement and test a TypeScript retry helper for the application.",
      permittedProviderIds: ["openai"]
    });
    assert.equal(
      outcome.graph.nodes.some((node) => node.permittedExecutors.includes("sealed_program")),
      false
    );
  });

  it("offers sealed execution only for the explicitly bounded CSV or JSON profile", () => {
    const outcome = new OutcomeCompiler().compile({
      prompt: "Profile and summarize the selected CSV dataset files.",
      permittedProviderIds: []
    });
    const node = outcome.graph.nodes.find((candidate) =>
      candidate.permittedExecutors.includes("sealed_program")
    );
    assert.equal(
      (node?.executorConfig?.sealedProgram as { capability?: string } | undefined)?.capability,
      "bounded_data_profile_v1"
    );
  });
});

describe("OutcomeCompiler creative documents", () => {
  it("compiles an Orchize infographic into an SVG artifact with human review", () => {
    const outcome = new OutcomeCompiler().compile({
      prompt: "Generate me an infographic on what Orchize is",
      permittedProviderIds: ["openai"]
    });
    const deliverable = outcome.graph.nodes.find(
      (node) => node.id === "deliverable-1"
    );

    assert.equal(outcome.contract.taskFamily, "business:document_work");
    assert.doesNotMatch(
      outcome.contract.deliverables[0]?.description ?? "",
      /implementation plan/i
    );
    assert.equal(deliverable?.taskSpec.taskType, "document_work");
    assert.deepEqual(deliverable?.outputArtifactRequirements, [
      {
        kind: "svg-infographic",
        mimeType: "image/svg+xml",
        required: true
      }
    ]);
    assert.ok(
      deliverable?.verifierChain.some(
        (verifier) => verifier.kind === "human_review" && verifier.required
      )
    );
  });
});

function resource(
  resourceId: string,
  resourceType: GoogleResourceRef["resourceType"],
  connectionId: string,
  mimeType?: string
): GoogleResourceRef {
  return {
    connectionId,
    resourceId,
    resourceType,
    name: resourceId,
    mimeType,
    selectionHandle:
      resourceType === "calendar" || resourceType === "task_list"
        ? `selection-${resourceId}`
        : undefined,
    selectedByUser: true,
    appCreated: false
  };
}
