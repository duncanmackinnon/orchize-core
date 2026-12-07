import { createHash, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface MailboxScope {
  taskId: string;
  workspaceId: string;
  dataPolicyFingerprint: string;
}

export type MailboxOperation = "send" | "receive" | "acknowledge" | "stage_read" | "stage_write";
export interface MailboxAccess {
  scope: Readonly<MailboxScope>;
  sessionId: string;
  operation: MailboxOperation;
  /** The host must authorize this participant as well as the sender. */
  recipientSessionId?: string;
}

export interface HandoffProvenance {
  kind: "selected_note" | "artifact_excerpt" | "task_result";
  sourceTaskId: string;
  sourceArtifactId?: string;
  sourceContentSha256?: string;
}

export interface TaskContribution {
  /** Explicit caller attestation; no history or credential import is performed. */
  sharing: "explicit_task_data";
  content: string;
  provenance: HandoffProvenance;
  idempotencyKey: string;
}

export interface MailboxMessage {
  sequence: number;
  id: string;
  senderSessionId: string;
  recipientSessionId: string;
  kind: "handoff" | "evidence" | "question";
  content: string;
  contentSha256: string;
  provenance: HandoffProvenance;
  version: number;
  createdAt: string;
  acknowledgedAt?: string;
}

export interface StageContribution {
  name: string;
  version: number;
  kind: "evidence" | "proposal" | "decision";
  content: string;
  contentSha256: string;
  provenance: HandoffProvenance;
  authorSessionId: string;
  createdAt: string;
}

export interface TaskMailboxSession {
  send(input: TaskContribution & { recipientSessionId: string; kind: MailboxMessage["kind"] }): { messageId: string; version: number; contentSha256: string };
  /** Fetching does not acknowledge. Pending messages remain until explicit ack. */
  receive(options?: { afterSequence?: number; limit?: number; includeAcknowledged?: boolean }): { messages: MailboxMessage[]; nextAfterSequence: number | null };
  acknowledge(input: { messageId: string; expectedVersion: number; idempotencyKey: string }): { messageId: string; version: number; acknowledgedAt: string };
  putStage(input: TaskContribution & { name: string; expectedVersion: number; kind: StageContribution["kind"] }): { name: string; version: number; contentSha256: string };
  getStage(name: string, version?: number): StageContribution | undefined;
}

export class TaskMailboxError extends Error {
  constructor(readonly code: "ACCESS_DENIED" | "INVALID_INPUT" | "IDEMPOTENCY_CONFLICT" | "VERSION_CONFLICT" | "NOT_FOUND" | "CAPACITY_EXCEEDED" | "INTEGRITY_FAILURE", message: string) {
    super(message);
    this.name = "TaskMailboxError";
  }
}

type Row = Record<string, string | number | bigint | Uint8Array | null>;
interface Context { scope: Readonly<MailboxScope>; scopeKey: string; sessionId: string }
const MAX_CONTENT_BYTES = 32 * 1024;
const MAX_MESSAGES = 256;
const MAX_STAGE_NAMES = 32;
const MAX_STAGE_VERSIONS = 32;
const MAX_OPERATIONS = 2_048;
const ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const SHA256 = /^[a-f0-9]{64}$/;

/**
 * Local backend primitive, not an active cross-session transport. Like the
 * telemetry store, SQLite WAL + FULL synchronization persists committed state.
 * A host-supplied authorization callback is mandatory on EVERY operation.
 */
export class TaskMailbox {
  private constructor(
    private readonly db: DatabaseSync,
    private readonly authorize: (access: Readonly<MailboxAccess>) => boolean
  ) {}

  static async open(filePath: string, options: { authorize: (access: Readonly<MailboxAccess>) => boolean }): Promise<TaskMailbox> {
    if (typeof options?.authorize !== "function") denied();
    await mkdir(path.dirname(path.resolve(filePath)), { recursive: true });
    const db = new DatabaseSync(filePath);
    try {
      db.exec(`
        PRAGMA busy_timeout=5000;
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS task_mailbox_messages (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT, scope_key TEXT NOT NULL,
          id TEXT UNIQUE NOT NULL, sender TEXT NOT NULL, recipient TEXT NOT NULL,
          kind TEXT NOT NULL, content TEXT NOT NULL, content_sha256 TEXT NOT NULL,
          provenance TEXT NOT NULL, version INTEGER NOT NULL, created_at TEXT NOT NULL,
          acknowledged_at TEXT
        );
        CREATE INDEX IF NOT EXISTS task_mailbox_inbox ON task_mailbox_messages(scope_key, recipient, sequence);
        CREATE TABLE IF NOT EXISTS task_mailbox_stages (
          scope_key TEXT NOT NULL, name TEXT NOT NULL, version INTEGER NOT NULL,
          kind TEXT NOT NULL, content TEXT NOT NULL, content_sha256 TEXT NOT NULL,
          provenance TEXT NOT NULL, author TEXT NOT NULL, created_at TEXT NOT NULL,
          PRIMARY KEY(scope_key, name, version)
        );
        CREATE TABLE IF NOT EXISTS task_mailbox_operations (
          scope_key TEXT NOT NULL, session_id TEXT NOT NULL, request_id TEXT NOT NULL,
          request_hash TEXT NOT NULL, receipt TEXT NOT NULL,
          PRIMARY KEY(scope_key, session_id, request_id)
        );
      `);
      return new TaskMailbox(db, options.authorize);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close(): void { this.db.close(); }

  /** Bind only identities established by the host; never trust model arguments. */
  forSession(scope: MailboxScope, sessionId: string): TaskMailboxSession {
    identifier(scope.taskId); identifier(scope.workspaceId); identifier(sessionId);
    if (!SHA256.test(scope.dataPolicyFingerprint)) invalid("Expected a SHA-256 data-policy fingerprint.");
    const immutable = Object.freeze({ taskId: scope.taskId, workspaceId: scope.workspaceId, dataPolicyFingerprint: scope.dataPolicyFingerprint });
    const context: Context = { scope: immutable, scopeKey: hash(JSON.stringify(immutable)), sessionId };
    return Object.freeze({
      send: (input: Parameters<TaskMailboxSession["send"]>[0]) => this.send(context, input),
      receive: (options?: Parameters<TaskMailboxSession["receive"]>[0]) => this.receive(context, options),
      acknowledge: (input: Parameters<TaskMailboxSession["acknowledge"]>[0]) => this.acknowledge(context, input),
      putStage: (input: Parameters<TaskMailboxSession["putStage"]>[0]) => this.putStage(context, input),
      getStage: (name: string, version?: number) => this.getStage(context, name, version)
    });
  }

  private check(context: Context, operation: MailboxOperation, recipientSessionId?: string): void {
    try {
      if (this.authorize(Object.freeze({ scope: context.scope, sessionId: context.sessionId, operation,
        ...(recipientSessionId ? { recipientSessionId } : {}) })) === true) return;
    } catch { /* Authorization errors fail closed without exposing host details. */ }
    denied();
  }

  private send(context: Context, input: Parameters<TaskMailboxSession["send"]>[0]): ReturnType<TaskMailboxSession["send"]> {
    identifier(input.recipientSessionId);
    this.check(context, "send", input.recipientSessionId);
    const selected = contribution(input, context);
    if (!["handoff", "evidence", "question"].includes(input.kind)) invalid("Invalid handoff kind.");
    const body = { operation: "send", recipientSessionId: input.recipientSessionId, kind: input.kind, ...selected };
    return this.write(context, input.idempotencyKey, body, () => {
      const count = this.db.prepare("SELECT count(*) AS n FROM task_mailbox_messages WHERE scope_key=?").get(context.scopeKey) as Row;
      if (Number(count.n) >= MAX_MESSAGES) capacity();
      const messageId = randomUUID();
      this.db.prepare("INSERT INTO task_mailbox_messages(scope_key,id,sender,recipient,kind,content,content_sha256,provenance,version,created_at) VALUES(?,?,?,?,?,?,?,?,1,?)")
        .run(context.scopeKey, messageId, context.sessionId, input.recipientSessionId, input.kind, selected.content, selected.contentSha256, JSON.stringify(selected.provenance), new Date().toISOString());
      return { messageId, version: 1, contentSha256: selected.contentSha256 };
    });
  }

  private receive(context: Context, options: Parameters<TaskMailboxSession["receive"]>[0] = {}): ReturnType<TaskMailboxSession["receive"]> {
    this.check(context, "receive");
    const after = nonnegative(options.afterSequence ?? 0);
    const limit = nonnegative(options.limit ?? 8);
    if (limit < 1 || limit > 8) invalid("Inbox page limit must be between 1 and 8.");
    const rows = this.db.prepare(`SELECT * FROM task_mailbox_messages WHERE scope_key=? AND recipient=? AND sequence>? ${options.includeAcknowledged === true ? "" : "AND acknowledged_at IS NULL"} ORDER BY sequence LIMIT ?`)
      .all(context.scopeKey, context.sessionId, after, limit + 1) as Row[];
    const messages = rows.slice(0, limit).map(row => message(row));
    return { messages, nextAfterSequence: rows.length > limit ? messages.at(-1)!.sequence : null };
  }

  private acknowledge(context: Context, input: Parameters<TaskMailboxSession["acknowledge"]>[0]): ReturnType<TaskMailboxSession["acknowledge"]> {
    this.check(context, "acknowledge");
    identifier(input.messageId); nonnegative(input.expectedVersion);
    return this.write(context, input.idempotencyKey, { operation: "acknowledge", messageId: input.messageId, expectedVersion: input.expectedVersion }, () => {
      const row = this.db.prepare("SELECT version,acknowledged_at FROM task_mailbox_messages WHERE scope_key=? AND id=? AND recipient=?")
        .get(context.scopeKey, input.messageId, context.sessionId) as Row | undefined;
      if (!row) missing();
      if (Number(row.version) !== input.expectedVersion || row.acknowledged_at !== null) conflict();
      const acknowledgedAt = new Date().toISOString();
      this.db.prepare("UPDATE task_mailbox_messages SET version=version+1,acknowledged_at=? WHERE scope_key=? AND id=? AND recipient=? AND version=?")
        .run(acknowledgedAt, context.scopeKey, input.messageId, context.sessionId, input.expectedVersion);
      return { messageId: input.messageId, version: input.expectedVersion + 1, acknowledgedAt };
    });
  }

  private putStage(context: Context, input: Parameters<TaskMailboxSession["putStage"]>[0]): ReturnType<TaskMailboxSession["putStage"]> {
    this.check(context, "stage_write");
    identifier(input.name); nonnegative(input.expectedVersion);
    const selected = contribution(input, context);
    if (!["evidence", "proposal", "decision"].includes(input.kind)) invalid("Invalid staging kind.");
    const body = { operation: "putStage", name: input.name, kind: input.kind, expectedVersion: input.expectedVersion, ...selected };
    return this.write(context, input.idempotencyKey, body, () => {
      const row = this.db.prepare("SELECT max(version) AS n FROM task_mailbox_stages WHERE scope_key=? AND name=?").get(context.scopeKey, input.name) as Row;
      const latest = Number(row.n ?? 0);
      if (latest !== input.expectedVersion) conflict();
      if (latest >= MAX_STAGE_VERSIONS) capacity();
      if (!latest) {
        const names = this.db.prepare("SELECT count(DISTINCT name) AS n FROM task_mailbox_stages WHERE scope_key=?").get(context.scopeKey) as Row;
        if (Number(names.n) >= MAX_STAGE_NAMES) capacity();
      }
      const version = latest + 1;
      this.db.prepare("INSERT INTO task_mailbox_stages(scope_key,name,version,kind,content,content_sha256,provenance,author,created_at) VALUES(?,?,?,?,?,?,?,?,?)")
        .run(context.scopeKey, input.name, version, input.kind, selected.content, selected.contentSha256, JSON.stringify(selected.provenance), context.sessionId, new Date().toISOString());
      return { name: input.name, version, contentSha256: selected.contentSha256 };
    });
  }

  private getStage(context: Context, name: string, version?: number): StageContribution | undefined {
    this.check(context, "stage_read"); identifier(name);
    if (version !== undefined && nonnegative(version) < 1) invalid("Stage version must be positive.");
    const row = version === undefined
      ? this.db.prepare("SELECT * FROM task_mailbox_stages WHERE scope_key=? AND name=? ORDER BY version DESC LIMIT 1").get(context.scopeKey, name) as Row | undefined
      : this.db.prepare("SELECT * FROM task_mailbox_stages WHERE scope_key=? AND name=? AND version=?").get(context.scopeKey, name, version) as Row | undefined;
    if (!row) return undefined;
    integrity(row);
    return { name: String(row.name), version: Number(row.version), kind: row.kind as StageContribution["kind"], content: String(row.content), contentSha256: String(row.content_sha256), provenance: JSON.parse(String(row.provenance)) as HandoffProvenance, authorSessionId: String(row.author), createdAt: String(row.created_at) };
  }

  private write<T>(context: Context, requestId: string, body: unknown, apply: () => T): T {
    identifier(requestId);
    const requestHash = hash(JSON.stringify(body));
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const prior = this.db.prepare("SELECT request_hash,receipt FROM task_mailbox_operations WHERE scope_key=? AND session_id=? AND request_id=?")
        .get(context.scopeKey, context.sessionId, requestId) as Row | undefined;
      if (prior) {
        if (prior.request_hash !== requestHash) throw new TaskMailboxError("IDEMPOTENCY_CONFLICT", "This idempotency key already identifies a different contribution.");
        const receipt = JSON.parse(String(prior.receipt)) as T;
        this.db.exec("COMMIT");
        return receipt;
      }
      const operations = this.db.prepare("SELECT count(*) AS n FROM task_mailbox_operations WHERE scope_key=?").get(context.scopeKey) as Row;
      if (Number(operations.n) >= MAX_OPERATIONS) capacity();
      const result = apply();
      this.db.prepare("INSERT INTO task_mailbox_operations(scope_key,session_id,request_id,request_hash,receipt) VALUES(?,?,?,?,?)")
        .run(context.scopeKey, context.sessionId, requestId, requestHash, JSON.stringify(result));
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

function contribution(input: TaskContribution, context: Context): { content: string; contentSha256: string; provenance: HandoffProvenance } {
  if (input.sharing !== "explicit_task_data" || typeof input.content !== "string" || !input.content.length || Buffer.byteLength(input.content, "utf8") > MAX_CONTENT_BYTES) invalid("Explicit task data must contain 1 to 32768 UTF-8 bytes.");
  // SQLite encodes text as UTF-8, which silently replaces unpaired UTF-16 surrogates.
  if (Buffer.from(input.content, "utf8").toString("utf8") !== input.content) invalid("Selected task text must contain well-formed Unicode.");
  const source = input.provenance;
  if (!source || !["selected_note", "artifact_excerpt", "task_result"].includes(source.kind) || source.sourceTaskId !== context.scope.taskId) invalid("Provenance must identify this task and a supported selected-data kind.");
  if (Object.keys(source).some(key => !["kind", "sourceTaskId", "sourceArtifactId", "sourceContentSha256"].includes(key))) invalid("Unsupported provenance field.");
  if (source.sourceArtifactId !== undefined) identifier(source.sourceArtifactId);
  if (source.sourceContentSha256 !== undefined && !SHA256.test(source.sourceContentSha256)) invalid("Invalid source content hash.");
  if (source.kind === "artifact_excerpt" && (!source.sourceArtifactId || !source.sourceContentSha256)) invalid("Artifact excerpts require the source artifact ID and content hash.");
  const provenance: HandoffProvenance = { kind: source.kind, sourceTaskId: source.sourceTaskId,
    ...(source.sourceArtifactId !== undefined ? { sourceArtifactId: source.sourceArtifactId } : {}),
    ...(source.sourceContentSha256 !== undefined ? { sourceContentSha256: source.sourceContentSha256 } : {}) };
  return { content: input.content, contentSha256: hash(input.content), provenance };
}

function message(row: Row): MailboxMessage {
  integrity(row);
  return { sequence: Number(row.sequence), id: String(row.id), senderSessionId: String(row.sender), recipientSessionId: String(row.recipient), kind: row.kind as MailboxMessage["kind"], content: String(row.content), contentSha256: String(row.content_sha256), provenance: JSON.parse(String(row.provenance)) as HandoffProvenance, version: Number(row.version), createdAt: String(row.created_at), ...(row.acknowledged_at ? { acknowledgedAt: String(row.acknowledged_at) } : {}) };
}
function integrity(row: Row): void {
  if (typeof row.content !== "string" || Buffer.byteLength(row.content, "utf8") > MAX_CONTENT_BYTES || hash(row.content) !== row.content_sha256) throw new TaskMailboxError("INTEGRITY_FAILURE", "Stored task data failed its content integrity check.");
}
function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function identifier(value: string): void { if (typeof value !== "string" || !ID.test(value)) invalid("Invalid task mailbox identifier."); }
function nonnegative(value: number): number { if (!Number.isSafeInteger(value) || value < 0) invalid("Expected a nonnegative safe integer."); return value; }
function invalid(message: string): never { throw new TaskMailboxError("INVALID_INPUT", message); }
function denied(): never { throw new TaskMailboxError("ACCESS_DENIED", "Task mailbox access was not explicitly authorized."); }
function conflict(): never { throw new TaskMailboxError("VERSION_CONFLICT", "The expected version is stale; read current state before revising it."); }
function missing(): never { throw new TaskMailboxError("NOT_FOUND", "No message is available for this task and recipient."); }
function capacity(): never { throw new TaskMailboxError("CAPACITY_EXCEEDED", "This task mailbox reached its bounded storage allowance."); }
