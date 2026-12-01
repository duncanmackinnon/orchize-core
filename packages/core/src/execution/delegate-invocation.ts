import { DatabaseSync } from "node:sqlite";

interface InvocationIdentity {
  taskId: string;
  role: string;
  turn: number;
  scopeHash: string;
  instructionSha256: string;
}

/** Runtime-owned replay barrier. Policy changes must not create a new invocation. */
export class DelegateInvocation {
  private constructor(private readonly db: DatabaseSync, private readonly identity: InvocationIdentity) {}

  static bind(file: string, identity: InvocationIdentity): DelegateInvocation {
    const { taskId, role, turn, scopeHash, instructionSha256 } = identity;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(taskId) ||
        !["planner", "researcher", "debugger", "reviewer", "judge", "synthesis"].includes(role) ||
        !Number.isSafeInteger(turn) || turn < 0 || !/^[a-f0-9]{64}$/.test(scopeHash) ||
        !/^[a-f0-9]{64}$/.test(instructionSha256)) throw new Error("Invalid delegate invocation identity.");
    const db = new DatabaseSync(file);
    try {
      db.exec(`
        PRAGMA busy_timeout=5000;
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS delegate_invocations (
          task_id TEXT NOT NULL, role TEXT NOT NULL, turn INTEGER NOT NULL,
          scope_hash TEXT NOT NULL, instruction_sha256 TEXT NOT NULL,
          request_sha256 TEXT, dispatched_at TEXT,
          PRIMARY KEY(task_id, role, turn)
        );
      `);
      db.exec("BEGIN IMMEDIATE");
      try {
        const prior = db.prepare("SELECT scope_hash,instruction_sha256 FROM delegate_invocations WHERE task_id=? AND role=? AND turn=?")
          .get(taskId, role, turn);
        if (prior && prior.scope_hash !== scopeHash) {
          throw new Error("The durable delegation scope changed for this task, role and turn; reconcile the existing invocation before continuing.");
        }
        if (prior && prior.instruction_sha256 !== instructionSha256) {
          throw new Error("A durable delegation instruction cannot change under the same invocation.");
        }
        if (!prior) db.prepare("INSERT INTO delegate_invocations(task_id,role,turn,scope_hash,instruction_sha256) VALUES(?,?,?,?,?)")
          .run(taskId, role, turn, scopeHash, instructionSha256);
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
      return new DelegateInvocation(db, Object.freeze({ ...identity }));
    } catch (error) { db.close(); throw error; }
  }

  bindRequest(requestSha256: string): void {
    if (!/^[a-f0-9]{64}$/.test(requestSha256)) throw new Error("Invalid delegate request hash.");
    const { taskId, role, turn, scopeHash, instructionSha256 } = this.identity;
    const result = this.db.prepare(`UPDATE delegate_invocations SET request_sha256=?
      WHERE task_id=? AND role=? AND turn=? AND scope_hash=? AND instruction_sha256=?
        AND ((request_sha256 IS NULL AND dispatched_at IS NULL) OR request_sha256=?)`)
      .run(requestSha256, taskId, role, turn, scopeHash, instructionSha256, requestSha256);
    if (result.changes !== 1) throw new Error("The durable delegate request cannot change under the same invocation.");
  }

  /** Atomic across processes; no timeout reopens an uncertain dispatch. */
  claimDispatch(): void {
    const { taskId, role, turn, scopeHash, instructionSha256 } = this.identity;
    const result = this.db.prepare(`UPDATE delegate_invocations SET dispatched_at=?
      WHERE task_id=? AND role=? AND turn=? AND scope_hash=? AND instruction_sha256=?
        AND request_sha256 IS NOT NULL AND dispatched_at IS NULL`)
      .run(new Date().toISOString(), taskId, role, turn, scopeHash, instructionSha256);
    if (result.changes !== 1) {
      throw new Error("This delegate invocation has indeterminate completion or is already in progress. Usage is unknown without a durable response; no duplicate dispatch was submitted.");
    }
  }

  close(): void { this.db.close(); }
}
