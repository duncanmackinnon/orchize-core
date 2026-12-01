import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { TelemetryStore } from "../telemetry/telemetry-store.js";
import { WorkspaceService } from "./workspace-service.js";

describe("WorkspaceService", () => {
  it("attaches, inspects, selects, and persists an existing directory", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "orchize-workspace-"));
    const database = path.join(directory, "data", "telemetry.sqlite");
    const first = path.join(directory, "existing-repository");
    const second = path.join(directory, "another-repository");
    await mkdir(path.join(first, "src"), { recursive: true });
    await mkdir(second, { recursive: true });
    await writeFile(
      path.join(first, "package.json"),
      JSON.stringify({ scripts: { test: "node --test", build: "tsc -b" } }),
      "utf8"
    );
    await writeFile(path.join(first, "src", "index.ts"), "export const value = 1;\n");
    await writeFile(path.join(first, ".env"), "DO_NOT_READ=secret\n", "utf8");

    let store = await TelemetryStore.open(database);
    let service = new WorkspaceService(store);
    const attached = await service.attach({ path: first, makeActive: true });

    assert.equal(attached.status, "available");
    assert.equal(attached.isActive, true);
    assert.equal(attached.kind, "folder");
    assert.deepEqual(attached.languages, ["TypeScript"]);
    assert.ok(attached.manifests.includes("package.json"));
    assert.equal(attached.sensitiveFileCount, 1);
    assert.ok(attached.commands.some((command) => command.kind === "test"));
    assert.ok(attached.commands.some((command) => command.kind === "build"));
    assert.equal(await service.resolveExecutionPath(), attached.path);

    const duplicate = await service.attach({ path: first, makeActive: true });
    assert.equal(duplicate.id, attached.id);
    assert.equal(service.snapshot().workspaces.length, 1);

    const other = await service.attach({ path: second, makeActive: false });
    assert.equal(service.active()?.id, attached.id);
    await service.select(other.id);
    assert.equal(service.active()?.id, other.id);

    store.close();
    store = await TelemetryStore.open(database);
    service = new WorkspaceService(store);
    assert.equal(service.active()?.id, other.id);
    assert.equal(service.snapshot().workspaces.length, 2);

    await service.detach(other.id);
    assert.equal(service.active()?.id, attached.id);
    store.close();
  });

  it("rejects arbitrary execution paths until the user attaches them", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "orchize-workspace-"));
    const attachedPath = path.join(directory, "attached");
    const unattachedPath = path.join(directory, "unattached");
    await mkdir(attachedPath, { recursive: true });
    await mkdir(unattachedPath, { recursive: true });
    const store = await TelemetryStore.open(
      path.join(directory, "data", "telemetry.sqlite")
    );
    const service = new WorkspaceService(store);
    const attached = await service.attach({ path: attachedPath });

    await assert.rejects(
      () => service.resolveExecutionPath({ workspacePath: unattachedPath }),
      /has not been attached/i
    );
    assert.equal(
      await service.resolveExecutionPath({ workspacePath: attachedPath }),
      attached.path
    );
    store.close();
  });

  it("lists and previews files from an attached existing directory", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "orchize-browser-"));
    const workspacePath = path.join(directory, "existing-work");
    await mkdir(path.join(workspacePath, "src"), { recursive: true });
    await writeFile(path.join(workspacePath, "README.md"), "# Existing work\n", "utf8");
    await writeFile(
      path.join(workspacePath, "src", "index.ts"),
      "export const existing = true;\n",
      "utf8"
    );
    await writeFile(path.join(workspacePath, ".env"), "SECRET=value\n", "utf8");
    const store = await TelemetryStore.open(
      path.join(directory, "data", "telemetry.sqlite")
    );
    const service = new WorkspaceService(store);
    const workspace = await service.attach({ path: workspacePath });

    const root = await service.listDirectory(workspace.id);
    assert.equal(root.path, "");
    assert.ok(root.entries.some((entry) => entry.name === "src" && entry.kind === "directory"));
    assert.ok(root.entries.some((entry) => entry.name === "README.md" && entry.kind === "file"));
    assert.equal(root.entries.find((entry) => entry.name === ".env")?.sensitive, true);

    const source = await service.listDirectory(workspace.id, "src");
    assert.equal(source.parentPath, "");
    assert.deepEqual(source.entries.map((entry) => entry.path), ["src/index.ts"]);

    const preview = await service.readFilePreview(workspace.id, "src/index.ts");
    assert.equal(preview.binary, false);
    assert.equal(preview.truncated, false);
    assert.match(preview.content ?? "", /existing = true/);

    await assert.rejects(
      () => service.readFilePreview(workspace.id, ".env"),
      /Sensitive file preview is blocked/i
    );
    await assert.rejects(
      () => service.listDirectory(workspace.id, "../"),
      /escapes the attached directory/i
    );
    store.close();
  });
});
