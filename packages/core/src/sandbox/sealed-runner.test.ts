import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { SealedRunnerError } from "./errors.js";
import { hashDirectoryTree } from "./path-safety.js";
import { SEALED_OUTPUT_COLLECTOR_SOURCE, SealedDockerRunner } from "./sealed-runner.js";
import { NodeProcessRunner } from "./process-runner.js";
import type {
  ProcessInvocation,
  ProcessResult,
  ProcessRunner,
  SealedExecutionDraft
} from "./types.js";

const IMAGE_DIGEST = `sha256:${"a".repeat(64)}`;

describe("SealedDockerRunner", () => {
  it("rejects unpinned or fabricated image configuration", async () => {
    const roots = await rootsFixture();
    assert.throws(
      () =>
        new SealedDockerRunner(
          {
            ...roots,
            image: "orchize-runner:0.1.0",
            imageDigest: "build-required",
            platform: "win32"
          },
          new DockerScriptRunner()
        ),
      (error: unknown) =>
        error instanceof SealedRunnerError && error.code === "INVALID_CONFIGURATION"
    );
  });

  it("accepts Docker's immutable local image ID without converting it to a tag digest", async () => {
    const roots = await rootsFixture();
    const processRunner = new DockerScriptRunner();
    const runner = new SealedDockerRunner(
      {
        ...roots,
        image: IMAGE_DIGEST,
        imageDigest: IMAGE_DIGEST,
        platform: "win32"
      },
      processRunner
    );

    await runner.verifyPinnedImageAvailable();
    assert.deepEqual(processRunner.invocations.at(-1)?.args, [
      "image",
      "inspect",
      IMAGE_DIGEST,
      "--format",
      "{{json .Id}}"
    ]);
    await assert.rejects(
      runner.pullPinnedImage({
        image: IMAGE_DIGEST,
        digest: IMAGE_DIGEST,
        approved: true
      }),
      /cannot be pulled/i
    );
  });

  it("binds approval to the image, executable, program, inputs, verifier, and manifest", async () => {
    const fixture = await attemptFixture();
    const processRunner = new DockerScriptRunner();
    const runner = makeRunner(fixture.roots, processRunner);
    const approval = await runner.createApprovalBinding(fixture.request);

    assert.equal(approval.imageDigest, IMAGE_DIGEST);
    assert.equal(approval.executable, "node");
    assert.match(approval.programSha256, /^[a-f0-9]{64}$/u);
    assert.match(approval.inputTreeSha256, /^[a-f0-9]{64}$/u);
    assert.match(approval.verifierTreeSha256, /^[a-f0-9]{64}$/u);
    assert.match(approval.manifestSha256, /^[a-f0-9]{64}$/u);
  });

  it("rejects pre-aborted approval and execution before invoking Docker", async () => {
    const fixture = await attemptFixture();
    const processRunner = new DockerScriptRunner();
    const runner = makeRunner(fixture.roots, processRunner);
    const approval = await runner.createApprovalBinding(fixture.request);
    const signal = AbortSignal.abort();

    await assert.rejects(
      runner.createApprovalBinding({ ...fixture.request, signal }),
      isAbortError
    );
    await assert.rejects(
      runner.execute({ ...fixture.request, approval, signal }),
      isAbortError
    );
    assert.equal(processRunner.invocations.length, 0);
  });

  it("rejects content mutation after approval without invoking Docker", async () => {
    const fixture = await attemptFixture();
    const processRunner = new DockerScriptRunner();
    const runner = makeRunner(fixture.roots, processRunner);
    const approval = await runner.createApprovalBinding(fixture.request);
    await writeFile(path.join(fixture.request.inputDirectory, "program.mjs"), "changed", "utf8");

    await assert.rejects(
      runner.execute({ ...fixture.request, approval }),
      (error: unknown) =>
        error instanceof SealedRunnerError && error.code === "APPROVAL_MISMATCH"
    );
    assert.equal(processRunner.invocations.length, 0);
  });

  it("rejects verifier replacement before invoking Docker", async () => {
    const fixture = await attemptFixture();
    const processRunner = new DockerScriptRunner();
    const runner = makeRunner(fixture.roots, processRunner);
    const approval = await runner.createApprovalBinding(fixture.request);
    await writeFile(
      path.join(fixture.request.verifier.directory, "verify.mjs"),
      "process.exit(1)",
      "utf8"
    );

    await assert.rejects(
      runner.execute({ ...fixture.request, approval }),
      (error: unknown) =>
        error instanceof SealedRunnerError && error.code === "VERIFIER_CHANGED"
    );
    assert.equal(processRunner.invocations.length, 0);
  });

  it("fails closed when Docker is unavailable and never starts a host executable", async () => {
    const fixture = await attemptFixture();
    const processRunner = new DockerScriptRunner((invocation) => {
      if (invocation.args[0] === "info") return processResult({ exitCode: 1 });
      return defaultDockerResponse(invocation);
    });
    const runner = makeRunner(fixture.roots, processRunner);
    const approval = await runner.createApprovalBinding(fixture.request);

    await assert.rejects(
      runner.execute({ ...fixture.request, approval }),
      (error: unknown) =>
        error instanceof SealedRunnerError && error.code === "DOCKER_UNAVAILABLE"
    );
    assert.deepEqual(
      [...new Set(processRunner.invocations.map((invocation) => invocation.command))],
      ["docker"]
    );
    assert.ok(processRunner.invocations.every((invocation) => invocation.args[0] !== "run"));
  });

  it("constructs a hardened Docker invocation with a scrubbed environment", async () => {
    const fixture = await attemptFixture();
    const processRunner = new DockerScriptRunner(async (invocation) => {
      if (invocation.args[0] === "run") {
        assert.ok(
          invocation.args.some((arg) => arg.startsWith("/orchize/outputs:rw,")) ||
            invocation.args.some((arg) => arg.includes("target=/orchize/outputs"))
        );
        await writeFile(path.join(fixture.request.outputDirectory, "result.txt"), "ok", "utf8");
      }
      return defaultDockerResponse(invocation);
    });
    const runner = makeRunner(fixture.roots, processRunner);
    const approval = await runner.createApprovalBinding(fixture.request);
    const result = await runner.execute({ ...fixture.request, approval });
    assert.equal(result.status, "verified");

    const programRun = processRunner.invocations.find(
      (invocation) =>
        invocation.args[0] === "run" && invocation.args.includes("--detach")
    );
    assert.ok(programRun);
    const joined = programRun.args.join(" ");
    assert.match(joined, /--network none/u);
    assert.match(joined, /--read-only/u);
    assert.match(joined, /--cap-drop ALL/u);
    assert.match(joined, /no-new-privileges=true/u);
    assert.match(joined, /--pids-limit 64/u);
    assert.match(joined, /--cpus 2/u);
    assert.match(joined, /--memory 2147483648/u);
    assert.match(joined, /source=.*target=\/orchize\/inputs,readonly/u);
    assert.match(joined, /type=volume,source=orchize-output-[a-f0-9-]+,target=\/orchize\/outputs,volume-nocopy/u);
    const volumeCreate = processRunner.invocations.find(invocation => invocation.args[0] === "volume" && invocation.args[1] === "create")!;
    assert.ok(volumeCreate.args.includes("o=rw,nosuid,nodev,noexec,size=536870912,nr_inodes=2001,uid=65532,gid=65532,mode=700"));
    assert.match(joined, new RegExp(`orchize-runner@${IMAGE_DIGEST}`));
    assert.equal(programRun.env, undefined);
    assert.doesNotMatch(joined, /AWS_|GOOGLE_|OPENAI_|ANTHROPIC_|DOCKER_HOST/u);
    const programExec = processRunner.invocations.find(
      (invocation) =>
        invocation.args[0] === "exec" &&
        invocation.args.includes("/orchize/inputs/program.mjs")
    );
    assert.ok(programExec);
    assert.ok(
      processRunner.invocations.some((invocation) => invocation.args[0] === "pause")
    );
    assert.ok(
      processRunner.invocations.some(
        (invocation) => invocation.args[0] === "rm" && invocation.args[1] === "--force"
      )
    );
    const collector = processRunner.invocations.find(invocation => invocation.args.includes(SEALED_OUTPUT_COLLECTOR_SOURCE))!;
    const mounts = collector.args.filter((_arg, index) => collector.args[index - 1] === "--mount");
    assert.equal(mounts.length, 2);
    assert.ok(mounts.some(mount => /type=volume,source=orchize-output-.*target=\/orchize\/outputs,readonly,volume-nocopy/u.test(mount)));
    const canonicalOutputDir = await realpath(fixture.request.outputDirectory);
    assert.ok(mounts.includes(`type=bind,source=${canonicalOutputDir},target=/orchize/export`));
    assert.ok(!mounts.some(mount => mount.includes(fixture.request.inputDirectory) || mount.includes(fixture.request.verifier.directory)));
    assert.ok(collector.args.includes("/usr/local/bin/node"));
    assert.ok(processRunner.invocations.findIndex(invocation => invocation.args[0] === "pause") < processRunner.invocations.indexOf(collector));
    assert.ok(!processRunner.invocations.some(invocation => ["cp", "unpause"].includes(invocation.args[0]!)));
    assert.deepEqual(processRunner.invocations.filter(invocation => invocation.args[0] === "volume" && invocation.args[1] === "rm").map(invocation => invocation.args[2]), [volumeCreate.args.at(-1)]);
  });

  it("pulls the immutable image only with an exact explicit approval", async () => {
    const roots = await rootsFixture();
    const processRunner = new DockerScriptRunner();
    const runner = makeRunner(roots, processRunner);
    await assert.rejects(
      runner.pullPinnedImage({
        image: "orchize-runner:other",
        digest: IMAGE_DIGEST,
        approved: true
      }),
      (error: unknown) =>
        error instanceof SealedRunnerError && error.code === "APPROVAL_MISMATCH"
    );
    assert.equal(processRunner.invocations.length, 0);

    await runner.pullPinnedImage({
      image: "orchize-runner:0.1.0",
      digest: IMAGE_DIGEST,
      approved: true
    });
    const pull = processRunner.invocations.find(
      (invocation) => invocation.args[0] === "pull"
    );
    assert.deepEqual(pull?.args, [
      "pull",
      `orchize-runner@${IMAGE_DIGEST}`
    ]);
  });

  it("checks the pinned image locally without pulling it", async () => {
    const roots = await rootsFixture();
    const processRunner = new DockerScriptRunner();
    const runner = makeRunner(roots, processRunner);

    await runner.verifyPinnedImageAvailable();

    assert.ok(
      processRunner.invocations.some(
        (invocation) =>
          invocation.args[0] === "image" &&
          invocation.args[1] === "inspect" &&
          invocation.args[2] === `orchize-runner@${IMAGE_DIGEST}`
      )
    );
    assert.equal(
      processRunner.invocations.some((invocation) => invocation.args[0] === "pull"),
      false
    );
  });

  it("rejects output written outside the predeclared scope", async () => {
    const fixture = await attemptFixture();
    const processRunner = new DockerScriptRunner(async (invocation) => {
      if (invocation.args[0] === "run") {
        await writeFile(path.join(fixture.request.outputDirectory, "escaped.txt"), "no", "utf8");
      }
      return defaultDockerResponse(invocation);
    });
    const runner = makeRunner(fixture.roots, processRunner);
    const approval = await runner.createApprovalBinding(fixture.request);
    await assert.rejects(
      runner.execute({ ...fixture.request, approval }),
      (error: unknown) =>
        error instanceof SealedRunnerError && error.code === "OUTPUT_SCOPE_VIOLATION"
    );
  });

  it("cancels the running program, cleans its container and volume, and starts no later phase", async () => {
    const fixture = await attemptFixture();
    const controller = new AbortController();
    const processRunner = new DockerScriptRunner((invocation) => {
      if (
        invocation.args[0] === "exec" &&
        invocation.args.includes("/orchize/inputs/program.mjs")
      ) {
        controller.abort();
        return processResult({ exitCode: null, terminationReason: "aborted" });
      }
      return defaultDockerResponse(invocation);
    });
    const runner = makeRunner(fixture.roots, processRunner);
    const request = { ...fixture.request, signal: controller.signal };
    const approval = await runner.createApprovalBinding(request);

    await assert.rejects(runner.execute({ ...request, approval }), isAbortError);

    const volumeCreate = processRunner.invocations.find(
      (invocation) => invocation.args[0] === "volume" && invocation.args[1] === "create"
    )!;
    const programStart = processRunner.invocations.find(
      (invocation) => invocation.args[0] === "run" && invocation.args.includes("--detach")
    )!;
    const programName = programStart.args[programStart.args.indexOf("--name") + 1];
    assert.equal(
      processRunner.invocations.find(
        (invocation) => invocation.args[0] === "exec"
      )?.signal,
      controller.signal
    );
    assert.ok(
      processRunner.invocations.some(
        (invocation) => invocation.args.join(" ") === `rm --force ${programName}`
      )
    );
    assert.ok(
      processRunner.invocations.some(
        (invocation) =>
          invocation.args.join(" ") === `volume rm ${volumeCreate.args.at(-1)}`
      )
    );
    assert.equal(
      processRunner.invocations.some((invocation) => invocation.args[0] === "pause"),
      false
    );
    assert.equal(
      processRunner.invocations.some((invocation) =>
        invocation.args.includes(SEALED_OUTPUT_COLLECTOR_SOURCE)
      ),
      false
    );
    assert.equal(
      processRunner.invocations.some((invocation) =>
        invocation.args.includes("/orchize/verifier/verify.mjs")
      ),
      false
    );
    assert.equal(
      processRunner.invocations.some((invocation) => invocation.args[0] === "pull"),
      false
    );
  });

  it("cancels the running verifier and removes its named container without further work", async () => {
    const fixture = await attemptFixture();
    const controller = new AbortController();
    const processRunner = new DockerScriptRunner((invocation) => {
      if (invocation.args.includes("/orchize/verifier/verify.mjs")) {
        controller.abort();
        return processResult({ exitCode: null, terminationReason: "aborted" });
      }
      return defaultDockerResponse(invocation);
    });
    const runner = makeRunner(fixture.roots, processRunner);
    const request = { ...fixture.request, signal: controller.signal };
    const approval = await runner.createApprovalBinding(request);

    await assert.rejects(runner.execute({ ...request, approval }), isAbortError);

    const verifier = processRunner.invocations.find((invocation) =>
      invocation.args.includes("/orchize/verifier/verify.mjs")
    )!;
    const verifierName = verifier.args[verifier.args.indexOf("--name") + 1];
    assert.equal(verifier.signal, controller.signal);
    assert.deepEqual(
      processRunner.invocations.slice(processRunner.invocations.indexOf(verifier) + 1).map(
        (invocation) => invocation.args
      ),
      [["rm", "--force", verifierName]]
    );
    assert.equal(
      processRunner.invocations.some((invocation) => invocation.args[0] === "pull"),
      false
    );
  });

  for (const phase of ["start", "pause", "collector"] as const) {
    it(`removes only this attempt's containers and owned volume after ${phase} failure`, async () => {
      const fixture = await attemptFixture();
      const processRunner = new DockerScriptRunner(invocation => {
        if ((phase === "start" && invocation.args.includes("--detach")) ||
            (phase === "pause" && invocation.args[0] === "pause") ||
            (phase === "collector" && invocation.args.includes(SEALED_OUTPUT_COLLECTOR_SOURCE))) return processResult({ exitCode: 1 });
        return defaultDockerResponse(invocation);
      });
      const runner = makeRunner(fixture.roots, processRunner);
      const approval = await runner.createApprovalBinding(fixture.request);
      await assert.rejects(runner.execute({ ...fixture.request, approval }), error => error instanceof SealedRunnerError);
      const create = processRunner.invocations.find(invocation => invocation.args[0] === "volume" && invocation.args[1] === "create")!;
      const program = processRunner.invocations.find(invocation => invocation.args.includes("--detach"))!;
      const programName = program.args[program.args.indexOf("--name") + 1];
      assert.ok(processRunner.invocations.some(invocation => invocation.args.join(" ") === `rm --force ${programName}`));
      assert.ok(processRunner.invocations.some(invocation => invocation.args.join(" ") === `volume rm ${create.args.at(-1)}`));
      assert.ok(!processRunner.invocations.some(invocation => invocation.args.includes("prune") || invocation.args[0] === "unpause"));
      if (phase !== "collector") assert.ok(!processRunner.invocations.some(invocation => invocation.args.includes(SEALED_OUTPUT_COLLECTOR_SOURCE)));
      else {
        const collector = processRunner.invocations.find(invocation => invocation.args.includes(SEALED_OUTPUT_COLLECTOR_SOURCE))!;
        assert.ok(processRunner.invocations.some(invocation => invocation.args.join(" ") === `rm --force ${collector.args[collector.args.indexOf("--name") + 1]}`));
      }
    });
  }

  it("rejects volume creation failure without launching a container", async () => {
    const fixture = await attemptFixture();
    const processRunner = new DockerScriptRunner(invocation => invocation.args[0] === "volume" && invocation.args[1] === "create"
      ? processResult({ exitCode: 1 }) : defaultDockerResponse(invocation));
    const runner = makeRunner(fixture.roots, processRunner);
    await assert.rejects(runner.execute({ ...fixture.request, approval: await runner.createApprovalBinding(fixture.request) }), /bounded output volume/);
    assert.ok(processRunner.invocations.some(invocation => invocation.args[0] === "volume" && invocation.args[1] === "inspect"));
    assert.ok(!processRunner.invocations.some(invocation => invocation.args[0] === "run"));
    assert.ok(!processRunner.invocations.some(invocation => invocation.args[0] === "volume" && invocation.args[1] === "rm"));
  });

  it("never uses or deletes a preexisting volume without matching ownership", async () => {
    const fixture = await attemptFixture();
    const processRunner = new DockerScriptRunner(invocation => invocation.args[0] === "volume" && invocation.args[1] === "inspect"
      ? processResult({ stdout: JSON.stringify({ Name: invocation.args[2], Driver: "local", Options: {}, Labels: {} }) })
      : defaultDockerResponse(invocation));
    const runner = makeRunner(fixture.roots, processRunner);
    await assert.rejects(runner.execute({ ...fixture.request, approval: await runner.createApprovalBinding(fixture.request) }), /bounded output volume/);
    assert.ok(!processRunner.invocations.some(invocation => invocation.args[0] === "run"));
    assert.ok(!processRunner.invocations.some(invocation => invocation.args[0] === "volume" && invocation.args[1] === "rm"));
  });

  it("cleans up an owned volume committed after the create client timed out", async () => {
    const fixture = await attemptFixture();
    let name = "", options = "";
    const processRunner = new DockerScriptRunner(invocation => {
      if (invocation.args[0] === "volume" && invocation.args[1] === "create") {
        name = invocation.args.at(-1)!;
        options = invocation.args.find(arg => arg.startsWith("o="))!.slice(2);
        return processResult({ exitCode: null, terminationReason: "timeout", durationMs: 10_000 });
      }
      if (invocation.args[0] === "volume" && invocation.args[1] === "inspect") {
        return processResult({ stdout: JSON.stringify({ Name: name, Driver: "local", Labels: { "orchize.sealed.owner": name }, Options: { device: "tmpfs", o: options, type: "tmpfs" } }) });
      }
      return defaultDockerResponse(invocation);
    });
    const runner = makeRunner(fixture.roots, processRunner);
    await assert.rejects(runner.execute({ ...fixture.request, approval: await runner.createApprovalBinding(fixture.request) }), error => {
      assert.ok(error instanceof SealedRunnerError);
      assert.equal(error.details?.createTerminationReason, "timeout");
      assert.equal(error.details?.ownedVolume, true);
      assert.equal(error.details?.optionsMatch, true);
      return true;
    });
    assert.ok(!processRunner.invocations.some(invocation => invocation.args[0] === "run"));
    assert.ok(processRunner.invocations.some(invocation => invocation.args.join(" ") === `volume rm ${name}`));
  });

  it("rejects wrong volume quotas and cleans up the owned resource", async () => {
    const fixture = await attemptFixture();
    const processRunner = new DockerScriptRunner(invocation => invocation.args[0] === "volume" && invocation.args[1] === "inspect"
      ? processResult({ stdout: JSON.stringify({ Name: invocation.args[2], Driver: "local", Options: { type: "tmpfs", device: "tmpfs", o: "size=9999999999" }, Labels: { "orchize.sealed.owner": invocation.args[2] } }) })
      : defaultDockerResponse(invocation));
    const runner = makeRunner(fixture.roots, processRunner);
    await assert.rejects(runner.execute({ ...fixture.request, approval: await runner.createApprovalBinding(fixture.request) }), /bounded output volume/);
    assert.ok(!processRunner.invocations.some(invocation => invocation.args[0] === "run"));
    assert.ok(processRunner.invocations.some(invocation => invocation.args[0] === "volume" && invocation.args[1] === "rm"));
  });

  it("uses independent unique volumes even for concurrent attempts with the same display id", async () => {
    const fixtures = await Promise.all([attemptFixture(), attemptFixture()]);
    const processRunner = new DockerScriptRunner();
    await Promise.all(fixtures.map(async fixture => {
      const runner = makeRunner(fixture.roots, processRunner);
      await runner.execute({ ...fixture.request, approval: await runner.createApprovalBinding(fixture.request) });
    }));
    const created = processRunner.invocations.filter(invocation => invocation.args[0] === "volume" && invocation.args[1] === "create").map(invocation => invocation.args.at(-1));
    assert.equal(new Set(created).size, 2);
    assert.ok(created.every(name => /^orchize-output-[a-f0-9-]{36}$/u.test(name!)));
  });
});

describe("trusted sealed output collector", () => {
  it("copies exact binary bytes and nested selected paths without executing content", async () => {
    const fixture = await collectorFixture();
    await mkdir(path.join(fixture.source, "result"));
    const bytes = Buffer.alloc(160_001, 0xa7);
    bytes[0] = 0; bytes[65_536] = 0xff;
    await writeFile(path.join(fixture.source, "result", "résumé.bin"), bytes);
    const result = await fixture.run({ allowedOutputs: [{ path: "result", kind: "directory" }] });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(await readFile(path.join(fixture.destination, "result", "résumé.bin")), bytes);
    assert.deepEqual(JSON.parse(result.stdout), { version: 1, entries: 2, bytes: bytes.length });
  });

  for (const attack of ["hardlink", "junction", "unexpected", "bytes", "entries"] as const) {
    it(`rejects ${attack} before writing any host output`, async () => {
      const fixture = await collectorFixture();
      await writeFile(path.join(fixture.source, "a.txt"), "first valid file");
      const extra = path.join(fixture.source, "z.txt");
      if (attack === "hardlink") {
        const outside = path.join(path.dirname(fixture.source), "outside.txt");
        await writeFile(outside, "private fixture");
        await link(outside, extra);
      } else if (attack === "junction") {
        await symlink(fixture.destination, extra, "junction");
      } else await writeFile(extra, "last file");
      const result = await fixture.run({
        allowedOutputs: attack === "unexpected" ? [{ path: "a.txt", kind: "file" }] : [{ path: "a.txt", kind: "file" }, { path: "z.txt", kind: "file" }],
        ...(attack === "bytes" ? { maxOutputBytes: 3 } : {}),
        ...(attack === "entries" ? { maxOutputFiles: 1 } : {})
      });
      assert.notEqual(result.exitCode, 0);
      assert.deepEqual(await readdir(fixture.destination), []);
    });
  }

  it("refuses a nonempty host destination and never replaces an existing file", async () => {
    const fixture = await collectorFixture();
    await writeFile(path.join(fixture.source, "result.txt"), "replacement");
    await writeFile(path.join(fixture.destination, "result.txt"), "keep original");
    const result = await fixture.run();
    assert.notEqual(result.exitCode, 0);
    assert.equal(await readFile(path.join(fixture.destination, "result.txt"), "utf8"), "keep original");
  });
});

async function collectorFixture() {
  const parent = await mkdtemp(path.join(tmpdir(), "orchize-collector-"));
  const source = path.join(parent, "source"), destination = path.join(parent, "destination");
  await Promise.all([mkdir(source), mkdir(destination)]);
  // Only the fixed trusted collector runs on these synthetic fixture directories.
  // Generated programs remain exclusively Docker executions in production.
  const code = SEALED_OUTPUT_COLLECTOR_SOURCE
    .replace('const sourceRoot = "/orchize/outputs";', `const sourceRoot = ${JSON.stringify(source)};`)
    .replace('const destinationRoot = "/orchize/export";', `const destinationRoot = ${JSON.stringify(destination)};`);
  return { source, destination, run: (options: { maxOutputBytes?: number; maxOutputFiles?: number; allowedOutputs?: SealedExecutionDraft["allowedOutputs"] } = {}) => new NodeProcessRunner().run({
    command: process.execPath, args: ["--input-type=module", "-e", code, JSON.stringify({ maxOutputBytes: 1024 * 1024, maxOutputFiles: 16, allowedOutputs: [{ path: "result.txt", kind: "file" }], ...options })],
    timeoutMs: 5000, maxStdoutBytes: 4096, maxStderrBytes: 8192
  }) };
}

class DockerScriptRunner implements ProcessRunner {
  readonly invocations: ProcessInvocation[] = [];
  private readonly volumes = new Map<string, Record<string, unknown>>();

  constructor(
    private readonly respond: (
      invocation: ProcessInvocation
    ) => ProcessResult | Promise<ProcessResult> = defaultDockerResponse
  ) {}

  async run(invocation: ProcessInvocation): Promise<ProcessResult> {
    this.invocations.push(invocation);
    if (invocation.signal?.aborted) {
      return processResult({ exitCode: null, terminationReason: "aborted" });
    }
    const response = await this.respond(invocation);
    if (response.exitCode === 0 && invocation.args[0] === "volume" && invocation.args[1] === "create") {
      const options: Record<string, string> = {};
      for (let index = 0; index < invocation.args.length; index++) {
        if (invocation.args[index - 1] === "--opt") {
          const option = invocation.args[index]!;
          options[option.slice(0, option.indexOf("="))] = option.slice(option.indexOf("=") + 1);
        }
      }
      const name = invocation.args.at(-1)!;
      this.volumes.set(name, { Name: name, Driver: "local", Options: options, Labels: { "orchize.sealed.owner": name } });
    }
    if (response.exitCode === 0 && response.stdout === "" && invocation.args[0] === "volume" && invocation.args[1] === "inspect") {
      const volume = this.volumes.get(invocation.args[2]!);
      return volume ? processResult({ stdout: JSON.stringify(volume) }) : processResult({ exitCode: 1 });
    }
    return response;
  }
}

async function rootsFixture(): Promise<{
  stagingRoot: string;
  outputRoot: string;
  verifierRoot: string;
}> {
  const parent = await mkdtemp(path.join(tmpdir(), "orchize-sealed-"));
  const stagingRoot = path.join(parent, "inputs");
  const outputRoot = path.join(parent, "outputs");
  const verifierRoot = path.join(parent, "verifiers");
  await Promise.all([mkdir(stagingRoot), mkdir(outputRoot), mkdir(verifierRoot)]);
  return { stagingRoot, outputRoot, verifierRoot };
}

async function attemptFixture(): Promise<{
  roots: Awaited<ReturnType<typeof rootsFixture>>;
  request: SealedExecutionDraft;
}> {
  const roots = await rootsFixture();
  const inputDirectory = path.join(roots.stagingRoot, "attempt-1");
  const outputDirectory = path.join(roots.outputRoot, "attempt-1");
  const verifierDirectory = path.join(roots.verifierRoot, "text-verifier");
  await Promise.all([
    mkdir(inputDirectory),
    mkdir(outputDirectory),
    mkdir(verifierDirectory)
  ]);
  await Promise.all([
    writeFile(path.join(inputDirectory, "program.mjs"), "console.log('ok')", "utf8"),
    writeFile(path.join(inputDirectory, "source.txt"), "source", "utf8"),
    writeFile(path.join(verifierDirectory, "verify.mjs"), "process.exit(0)", "utf8")
  ]);
  const verifierTree = await hashDirectoryTree(verifierDirectory);
  return {
    roots,
    request: {
      attemptId: "attempt-1",
      inputDirectory,
      outputDirectory,
      program: { runtime: "node", relativePath: "program.mjs" },
      verifier: {
        runtime: "node",
        directory: verifierDirectory,
        relativePath: "verify.mjs",
        treeSha256: verifierTree.sha256
      },
      allowedOutputs: [{ path: "result.txt", kind: "file" }]
    }
  };
}

function makeRunner(
  roots: Awaited<ReturnType<typeof rootsFixture>>,
  processRunner: ProcessRunner
): SealedDockerRunner {
  return new SealedDockerRunner(
    {
      ...roots,
      image: "orchize-runner:0.1.0",
      imageDigest: IMAGE_DIGEST,
      platform: "win32"
    },
    processRunner
  );
}

function defaultDockerResponse(invocation: ProcessInvocation): ProcessResult {
  if (invocation.args[0] === "info") {
    return processResult({
      stdout: JSON.stringify({
        OperatingSystem: "Docker Desktop",
        OSType: "linux",
        Name: "docker-desktop"
      })
    });
  }
  if (invocation.command === "wsl.exe") {
    return processResult({
      stdout:
        invocation.args[0] === "--status"
          ? "Default Distribution: Ubuntu\nDefault Version: 2\n"
          : "  NAME              STATE           VERSION\n* docker-desktop    Running         2\n"
    });
  }
  return processResult();
}

function processResult(overrides: Partial<ProcessResult> = {}): ProcessResult {
  return {
    exitCode: 0,
    stdout: "",
    stderr: "",
    stdoutBytes: 0,
    stderrBytes: 0,
    durationMs: 1,
    terminationReason: "completed",
    ...overrides
  };
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}
