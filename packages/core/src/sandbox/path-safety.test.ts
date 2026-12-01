import assert from "node:assert/strict";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { SealedRunnerError } from "./errors.js";
import {
  hashDirectoryTree,
  inventoryOutput,
  normalizeRelativePath,
  resolveContainedDirectory
} from "./path-safety.js";

describe("sealed path safety", () => {
  it("uses stable tree hashes and observes content mutation", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "orchize-hash-"));
    await mkdir(path.join(root, "nested"));
    await writeFile(path.join(root, "nested", "a.txt"), "one", "utf8");
    const first = await hashDirectoryTree(root);
    const second = await hashDirectoryTree(root);
    assert.equal(first.sha256, second.sha256);
    await writeFile(path.join(root, "nested", "a.txt"), "two", "utf8");
    assert.notEqual((await hashDirectoryTree(root)).sha256, first.sha256);
  });

  it("rejects path traversal and files outside declared output scope", async () => {
    assert.throws(() => normalizeRelativePath("../escape.txt"), SealedRunnerError);
    assert.throws(() => normalizeRelativePath("C:\\escape.txt"), SealedRunnerError);
    assert.throws(() => normalizeRelativePath("result.txt:stream"), SealedRunnerError);
    assert.throws(() => normalizeRelativePath("CON.txt"), SealedRunnerError);

    const root = await mkdtemp(path.join(tmpdir(), "orchize-output-"));
    await writeFile(path.join(root, "unexpected.txt"), "no", "utf8");
    await assert.rejects(
      inventoryOutput(
        root,
        [{ path: "expected.txt", kind: "file" }],
        { maxOutputBytes: 1024, maxOutputFiles: 2 }
      ),
      (error: unknown) =>
        error instanceof SealedRunnerError && error.code === "OUTPUT_SCOPE_VIOLATION"
    );
  });

  it("rejects symlink or junction escapes in a staged mount", async (context) => {
    const parent = await mkdtemp(path.join(tmpdir(), "orchize-link-"));
    const root = path.join(parent, "root");
    const outside = path.join(parent, "outside");
    await mkdir(root);
    await mkdir(outside);
    try {
      await symlink(outside, path.join(root, "escape"), "junction");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") {
        context.skip("Creating a test junction is not permitted on this host.");
        return;
      }
      throw error;
    }
    await assert.rejects(
      resolveContainedDirectory(root, root),
      (error: unknown) =>
        error instanceof SealedRunnerError && error.code === "UNSAFE_FILESYSTEM_ENTRY"
    );
  });

  it("enforces total output bytes and file counts", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "orchize-limits-"));
    await writeFile(path.join(root, "big.bin"), Buffer.alloc(20));
    await assert.rejects(
      inventoryOutput(
        root,
        [{ path: "big.bin", kind: "file" }],
        { maxOutputBytes: 10, maxOutputFiles: 1 }
      ),
      (error: unknown) =>
        error instanceof SealedRunnerError && error.code === "OUTPUT_LIMIT_EXCEEDED"
    );
  });
});
