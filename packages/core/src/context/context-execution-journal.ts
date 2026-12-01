import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export function contextHash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** A run's scope and logical steps cannot be replaced after an uncertain dispatch. */
export class ContextExecutionJournal {
  private readonly db: DatabaseSync;

  constructor(file: string, private readonly runId: string, scope: unknown) {
    this.db = new DatabaseSync(file);
    try {
      this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS context_execution_runs (run_id TEXT PRIMARY KEY, scope_sha TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS context_execution_steps (
          run_id TEXT NOT NULL, step_key TEXT NOT NULL, request_sha TEXT NOT NULL,
          claimed_at TEXT, content TEXT, content_sha TEXT, PRIMARY KEY(run_id,step_key));`);
      const scopeSha = contextHash(JSON.stringify(scope));
      this.db.prepare("INSERT OR IGNORE INTO context_execution_runs VALUES(?,?)").run(runId, scopeSha);
      if (this.db.prepare("SELECT scope_sha FROM context_execution_runs WHERE run_id=?").get(runId)?.scope_sha !== scopeSha) {
        throw new Error("The durable context execution scope changed; reconcile the original run before continuing.");
      }
    } catch (error) { this.db.close(); throw error; }
  }

  bind(key: string, request: unknown): { content?: string; claim: () => void; save: (content: string) => void } {
    const requestSha = contextHash(JSON.stringify(request));
    this.db.prepare("INSERT OR IGNORE INTO context_execution_steps(run_id,step_key,request_sha) VALUES(?,?,?)")
      .run(this.runId, key, requestSha);
    const row = this.db.prepare("SELECT * FROM context_execution_steps WHERE run_id=? AND step_key=?").get(this.runId, key)!;
    if (row.request_sha !== requestSha) throw new Error("The durable context step request cannot change.");
    const content = row.content === null ? undefined : String(row.content);
    if (content !== undefined && contextHash(content) !== row.content_sha) throw new Error("Context receipt integrity failed.");
    let ownsClaim = false;
    return {
      content,
      claim: () => {
        const result = this.db.prepare("UPDATE context_execution_steps SET claimed_at=? WHERE run_id=? AND step_key=? AND claimed_at IS NULL AND content IS NULL")
          .run(new Date().toISOString(), this.runId, key);
        if (result.changes !== 1) throw new Error("Context step completion is indeterminate or in progress; no duplicate dispatch is permitted.");
        ownsClaim = true;
      },
      save: (value) => {
        // A broker may recover its own durable response after a crash before this receipt.
        if (!ownsClaim && !this.db.prepare("SELECT claimed_at FROM context_execution_steps WHERE run_id=? AND step_key=?").get(this.runId, key)?.claimed_at) {
          throw new Error("Context receipt requires a dispatched step.");
        }
        const sha = contextHash(value);
        const result = this.db.prepare("UPDATE context_execution_steps SET content=?,content_sha=? WHERE run_id=? AND step_key=? AND (content IS NULL OR content_sha=?)")
          .run(value, sha, this.runId, key, sha);
        if (result.changes !== 1) throw new Error("A durable context receipt cannot be replaced.");
      }
    };
  }

  close(): void { this.db.close(); }
}
