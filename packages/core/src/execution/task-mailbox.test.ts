import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { TaskMailbox, TaskMailboxError, type MailboxAccess, type MailboxOperation, type MailboxScope, type TaskContribution } from "./task-mailbox.js";

const scope: MailboxScope = { taskId: "task-a", workspaceId: "workspace-a", dataPolicyFingerprint: "a".repeat(64) };
const selected = (idempotencyKey: string, content = "Selected evidence; no conversation imported."): TaskContribution => ({
  sharing: "explicit_task_data", idempotencyKey, content, provenance: { kind: "selected_note", sourceTaskId: scope.taskId }
});
const denied = (code: TaskMailboxError["code"]) => (error: unknown) => error instanceof TaskMailboxError && error.code === code;
function membership(access: Readonly<MailboxAccess>): boolean {
  return JSON.stringify(access.scope) === JSON.stringify(scope) && ["writer", "reader"].includes(access.sessionId) &&
    (!access.recipientSessionId || ["writer", "reader"].includes(access.recipientSessionId));
}
async function fixture(t: TestContext, authorize: (access: Readonly<MailboxAccess>) => boolean = membership) {
  const directory = await mkdtemp(path.join(tmpdir(), "orchize-mailbox-"));
  const file = path.join(directory, "task-mailbox.db");
  const stores: TaskMailbox[] = [];
  const open = async () => { const store = await TaskMailbox.open(file, { authorize }); stores.push(store); return store; };
  t.after(async () => {
    for (const store of stores) { try { store.close(); } catch { /* Explicit restart tests already closed these. */ } }
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(tmpdir()));
    assert.ok(path.basename(directory).startsWith("orchize-mailbox-"));
    await rm(directory, { recursive: true, force: true });
  });
  return { file, open, store: await open() };
}

test("requires a host authorizer and fails closed on errors and non-boolean permission", async t => {
  const { file, store } = await fixture(t, () => { throw new Error("private host credential"); });
  await assert.rejects(TaskMailbox.open(file, {} as never), denied("ACCESS_DENIED"));
  assert.throws(() => store.forSession(scope, "writer").receive(), error => {
    assert.equal((error as TaskMailboxError).code, "ACCESS_DENIED");
    assert.doesNotMatch(String(error), /private host credential/);
    return true;
  });
  const invalidAuthorizer = await TaskMailbox.open(file, { authorize: (() => "yes") as never });
  try { assert.throws(() => invalidAuthorizer.forSession(scope, "writer").getStage("facts"), denied("ACCESS_DENIED")); }
  finally { invalidAuthorizer.close(); }
});

test("checks distinct per-task participant permissions and revokes access even for retries", async t => {
  const grants = new Map<string, Set<MailboxOperation>>([
    ["writer", new Set(["send", "stage_write"])], ["reader", new Set(["receive", "stage_read"]) ]
  ]);
  const checked: MailboxAccess[] = [];
  const { store } = await fixture(t, access => {
    checked.push(access);
    return membership(access) && grants.get(access.sessionId)?.has(access.operation) === true;
  });
  const writer = store.forSession(scope, "writer"), reader = store.forSession(scope, "reader");
  const request = { ...selected("send-a"), kind: "handoff" as const, recipientSessionId: "reader" };
  const receipt = writer.send(request);
  assert.throws(() => writer.send({ ...request, recipientSessionId: "outsider" }), denied("ACCESS_DENIED"));
  assert.throws(() => writer.receive(), denied("ACCESS_DENIED"));
  assert.throws(() => reader.putStage({ ...selected("stage-a"), name: "facts", kind: "evidence", expectedVersion: 0 }), denied("ACCESS_DENIED"));
  assert.equal(reader.receive().messages[0]?.id, receipt.messageId);
  assert.throws(() => reader.acknowledge({ messageId: receipt.messageId, expectedVersion: 1, idempotencyKey: "ack-a" }), denied("ACCESS_DENIED"));
  grants.get("reader")!.add("acknowledge");
  reader.acknowledge({ messageId: receipt.messageId, expectedVersion: 1, idempotencyKey: "ack-a" });
  grants.get("writer")!.delete("send");
  assert.throws(() => writer.send(request), denied("ACCESS_DENIED"));
  assert.throws(() => store.forSession({ ...scope, taskId: "task-other" }, "reader").receive(), denied("ACCESS_DENIED"));
  assert.ok(checked.some(access => access.operation === "send" && access.recipientSessionId === "reader"));
  assert.ok(checked.every(access => Object.isFrozen(access) && Object.isFrozen(access.scope)));
});

test("scope binding and recipient queries isolate task, workspace, policy and session", async t => {
  const { store } = await fixture(t, () => true);
  const mutable = { ...scope };
  const writer = store.forSession(mutable, "writer");
  mutable.taskId = "changed-after-bind";
  const receipt = writer.send({ ...selected("send"), kind: "evidence", recipientSessionId: "reader" });
  for (const other of [{ ...scope, taskId: "task-b" }, { ...scope, workspaceId: "workspace-b" }, { ...scope, dataPolicyFingerprint: "b".repeat(64) }]) {
    const session = store.forSession(other, "reader");
    assert.deepEqual(session.receive().messages, []);
    assert.throws(() => session.acknowledge({ messageId: receipt.messageId, expectedVersion: 1, idempotencyKey: "ack" }), denied("NOT_FOUND"));
  }
  assert.deepEqual(writer.receive().messages, []);
  assert.throws(() => writer.acknowledge({ messageId: receipt.messageId, expectedVersion: 1, idempotencyKey: "ack" }), denied("NOT_FOUND"));
  assert.equal(store.forSession(scope, "reader").receive().messages[0]?.senderSessionId, "writer");
});

test("committed handoffs, immutable stages, acknowledgements and retry receipts survive restart", async t => {
  const { store, open } = await fixture(t);
  const writer = store.forSession(scope, "writer");
  const request = { ...selected("message", "Exact selected text\n\"quoted\" é 😀 \u0000"), recipientSessionId: "reader", kind: "handoff" as const };
  const sent = writer.send(request);
  writer.putStage({ ...selected("stage-one", "original facts"), name: "facts", kind: "evidence", expectedVersion: 0 });
  writer.putStage({ ...selected("stage-two", "updated facts"), name: "facts", kind: "evidence", expectedVersion: 1 });
  store.close();
  const restarted = await open(), reader = restarted.forSession(scope, "reader");
  assert.deepEqual(restarted.forSession(scope, "writer").send(request), sent);
  const pending = reader.receive().messages;
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.content, request.content);
  assert.equal(pending[0]!.contentSha256, createHash("sha256").update(request.content).digest("hex"));
  assert.deepEqual(pending[0]!.provenance, request.provenance);
  assert.equal(reader.getStage("facts", 1)?.content, "original facts");
  assert.equal(reader.getStage("facts")?.content, "updated facts");
  assert.equal(reader.getStage("facts")?.authorSessionId, "writer");
  const ackInput = { messageId: sent.messageId, expectedVersion: 1, idempotencyKey: "ack" };
  const ack = reader.acknowledge(ackInput);
  restarted.close();
  const afterAck = (await open()).forSession(scope, "reader");
  assert.deepEqual(afterAck.acknowledge(ackInput), ack);
  assert.deepEqual(afterAck.receive().messages, []);
  assert.equal(afterAck.receive({ includeAcknowledged: true }).messages[0]?.version, 2);
  assert.throws(() => afterAck.acknowledge({ ...ackInput, idempotencyKey: "new-ack" }), denied("VERSION_CONFLICT"));
});

test("idempotency detects changed payloads across operations and stale stages cannot overwrite evidence", async t => {
  const { store } = await fixture(t);
  const writer = store.forSession(scope, "writer");
  const input = { ...selected("same-key"), recipientSessionId: "reader", kind: "evidence" as const };
  const receipt = writer.send(input);
  assert.deepEqual(writer.send(input), receipt);
  assert.throws(() => writer.send({ ...input, content: "changed" }), denied("IDEMPOTENCY_CONFLICT"));
  assert.throws(() => writer.putStage({ ...selected("same-key"), name: "facts", kind: "evidence", expectedVersion: 0 }), denied("IDEMPOTENCY_CONFLICT"));
  const stage = { ...selected("stage"), name: "facts", kind: "evidence" as const, expectedVersion: 0 };
  assert.equal(writer.putStage(stage).version, 1);
  assert.deepEqual(writer.putStage(stage), writer.putStage(stage));
  assert.throws(() => writer.putStage({ ...stage, idempotencyKey: "stale", content: "overwrite" }), denied("VERSION_CONFLICT"));
  assert.equal(writer.getStage("facts")?.content, stage.content);
  assert.equal(store.forSession(scope, "reader").receive().messages.length, 1);
});

test("inbox paging is bounded and retrieval never acknowledges", async t => {
  const { store } = await fixture(t);
  const writer = store.forSession(scope, "writer"), reader = store.forSession(scope, "reader");
  for (let index = 0; index < 10; index++) writer.send({ ...selected(`message-${index}`, `${index}`), recipientSessionId: "reader", kind: "question" });
  const first = reader.receive();
  assert.equal(first.messages.length, 8);
  assert.ok(first.nextAfterSequence !== null);
  const second = reader.receive({ afterSequence: first.nextAfterSequence! });
  assert.deepEqual([...first.messages, ...second.messages].map(message => message.content), Array.from({ length: 10 }, (_, index) => `${index}`));
  assert.equal(second.nextAfterSequence, null);
  assert.deepEqual(reader.receive(), first);
  for (const options of [{ limit: 9 }, { limit: 0 }, { afterSequence: -1 }, { afterSequence: 0.5 }]) assert.throws(() => reader.receive(options), denied("INVALID_INPUT"));
});

test("requires explicit scoped provenance and enforces UTF-8 payload and storage bounds", async t => {
  const { store } = await fixture(t);
  const writer = store.forSession(scope, "writer");
  const input = { ...selected("base"), recipientSessionId: "reader", kind: "handoff" as const };
  for (const change of [
    { sharing: "all_history" }, { content: "" }, { content: "é".repeat(16_385) }, { content: "a\ud800b" }, { content: "a\udc00b" },
    { provenance: { kind: "selected_note", sourceTaskId: "another-task" } },
    { provenance: { kind: "artifact_excerpt", sourceTaskId: scope.taskId } },
    { provenance: { ...input.provenance, conversation: "must not import" } }
  ]) assert.throws(() => writer.send({ ...input, ...change } as never), denied("INVALID_INPUT"));
  writer.send({ ...input, content: "é".repeat(16_384), provenance: { kind: "artifact_excerpt", sourceTaskId: scope.taskId, sourceArtifactId: "artifact-a", sourceContentSha256: "f".repeat(64) } });
  for (let version = 0; version < 32; version++) writer.putStage({ ...selected(`stage-${version}`, `${version}`), name: "facts", kind: "proposal", expectedVersion: version });
  assert.throws(() => writer.putStage({ ...selected("stage-overflow"), name: "facts", kind: "proposal", expectedVersion: 32 }), denied("CAPACITY_EXCEEDED"));
  for (let index = 1; index < 256; index++) writer.send({ ...selected(`message-${index}`, `${index}`), recipientSessionId: "reader", kind: "handoff" });
  assert.throws(() => writer.send({ ...input, idempotencyKey: "message-overflow" }), denied("CAPACITY_EXCEEDED"));
});

test("message and idempotency receipt roll back together on a storage failure", async t => {
  const { file, store } = await fixture(t);
  const inspector = new DatabaseSync(file);
  try {
    inspector.exec("CREATE TRIGGER abort_mailbox_receipt BEFORE INSERT ON task_mailbox_operations BEGIN SELECT RAISE(ABORT, 'injected write failure'); END;");
    const writer = store.forSession(scope, "writer"), reader = store.forSession(scope, "reader");
    const input = { ...selected("atomic"), recipientSessionId: "reader", kind: "handoff" as const };
    assert.throws(() => writer.send(input), /injected write failure/);
    assert.deepEqual(reader.receive().messages, []);
    assert.equal(inspector.prepare("SELECT count(*) AS n FROM task_mailbox_operations").get()!.n, 0);
    inspector.exec("DROP TRIGGER abort_mailbox_receipt");
    writer.send(input);
    assert.equal(reader.receive().messages.length, 1);
  } finally { inspector.close(); }
});

test("stored payload corruption is detected before handing evidence to a recipient", async t => {
  const { file, store } = await fixture(t);
  store.forSession(scope, "writer").send({ ...selected("corrupt"), recipientSessionId: "reader", kind: "evidence" });
  const inspector = new DatabaseSync(file);
  try { inspector.exec("UPDATE task_mailbox_messages SET content='unexpected replacement'"); } finally { inspector.close(); }
  assert.throws(() => store.forSession(scope, "reader").receive(), denied("INTEGRITY_FAILURE"));
});

test("two independent processes cannot both commit a revision based on the same version", { timeout: 30_000 }, async t => {
  const { store, file, open } = await fixture(t);
  store.forSession(scope, "writer").putStage({ ...selected("initial"), name: "facts", kind: "evidence", expectedVersion: 0 });
  store.close();
  const children: ChildProcess[] = [];
  t.after(() => { for (const child of children) if (child.exitCode === null) child.kill(); });
  const launch = (sessionId: string) => {
    const source = `
      import { TaskMailbox } from ${JSON.stringify(new URL("./task-mailbox.js", import.meta.url).href)};
      const scope = ${JSON.stringify(scope)};
      const mailbox = await TaskMailbox.open(${JSON.stringify(file)}, { authorize: a => JSON.stringify(a.scope) === JSON.stringify(scope) && ["left", "right"].includes(a.sessionId) });
      const session = mailbox.forSession(scope, ${JSON.stringify(sessionId)});
      const version = session.getStage("facts").version;
      process.on("message", () => {
        let result;
        try { result = { status: "committed", ...session.putStage({ sharing: "explicit_task_data", content: ${JSON.stringify(sessionId)}, provenance: { kind: "task_result", sourceTaskId: scope.taskId }, idempotencyKey: "revision", name: "facts", kind: "decision", expectedVersion: version }) }; }
        catch (error) { result = { status: "rejected", code: error.code }; }
        mailbox.close();
        process.send(result, () => process.disconnect());
      });
      process.send({ status: "ready", version });
    `;
    const loaderArgs = import.meta.url.endsWith(".ts") ? ["--import", "tsx"] : [];
    const child = spawn(process.execPath, [...loaderArgs, "--input-type=module", "-e", source], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
    children.push(child);
    let readyResolve!: (value: unknown) => void, resultResolve!: (value: { status: string; code?: string; version?: number }) => void;
    let readyReject!: (reason: Error) => void, resultReject!: (reason: Error) => void;
    const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
    const result = new Promise<{ status: string; code?: string; version?: number }>((resolve, reject) => { resultResolve = resolve; resultReject = reject; });
    // Attach rejection handlers before the barrier resolves to avoid unhandled failures.
    void ready.catch(() => {}); void result.catch(() => {});
    let stderr = "";
    child.stderr!.on("data", chunk => { stderr = (stderr + String(chunk)).slice(-2000); });
    const timer = setTimeout(() => { const error = new Error(`Mailbox writer timed out: ${stderr}`); child.kill(); readyReject(error); resultReject(error); }, 20_000);
    child.on("error", error => { clearTimeout(timer); readyReject(error); resultReject(error); });
    child.on("message", value => {
      const message = value as { status: string; code?: string; version?: number };
      if (message.status === "ready") readyResolve(message);
      else resultResolve(message);
    });
    const exited = new Promise<void>((resolve, reject) => child.on("exit", code => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else { const error = new Error(`Mailbox writer exited ${code}: ${stderr}`); readyReject(error); resultReject(error); reject(error); }
    }));
    void exited.catch(() => {});
    return { child, ready, result, exited };
  };
  const writers = [launch("left"), launch("right")];
  assert.deepEqual(await Promise.all(writers.map(writer => writer.ready)), [{ status: "ready", version: 1 }, { status: "ready", version: 1 }]);
  for (const writer of writers) writer.child.send("commit");
  const results = await Promise.all(writers.map(writer => writer.result));
  await Promise.all(writers.map(writer => writer.exited));
  assert.equal(results.filter(result => result.status === "committed" && result.version === 2).length, 1);
  assert.equal(results.filter(result => result.code === "VERSION_CONFLICT").length, 1);
  const recovered = (await open()).forSession(scope, "reader");
  assert.equal(recovered.getStage("facts")?.version, 2);
  assert.equal(recovered.getStage("facts", 1)?.content, selected("initial").content);
  assert.ok(["left", "right"].includes(recovered.getStage("facts")!.authorSessionId));
});
