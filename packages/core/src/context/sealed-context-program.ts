import { randomUUID } from "node:crypto";
import { lstat, mkdir, opendir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SealedDockerRunner } from "../sandbox/sealed-runner.js";
import { hashDirectoryTree } from "../sandbox/path-safety.js";
import { contextHash } from "./context-execution-journal.js";
import type { ContextProgramRunner } from "./context-decomposition.js";

// Application-owned verifier. Generated programs cannot replace this mount or contract.
const VERIFIER = String.raw`import { readFile, stat } from 'node:fs/promises';
const file='/orchize/outputs/action.json';
if((await stat(file)).size>64000) throw Error('Oversized context action');
const action=JSON.parse(await readFile(file,'utf8'));
const corpus=JSON.parse(await readFile('/orchize/inputs/corpus.json','utf8'));
function object(value,keys){if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==keys.length||keys.some(k=>!Object.hasOwn(value,k)))throw Error('Invalid context contract');}
function range(r){if(typeof r.sourceId!=='string'||!Number.isSafeInteger(r.start)||!Number.isSafeInteger(r.end)||r.end<=r.start)throw Error('Invalid source range');const s=corpus.find(s=>s.sourceId===r.sourceId&&s.start<=r.start&&s.end>=r.end);if(!s)throw Error('Source scope escape');return s.content.slice(r.start-s.start,r.end-s.start);}
if(action.type==='final'){
 object(action,['type','answer','citations']);
 if(typeof action.answer!=='string'||!action.answer.trim()||action.answer.length>16000||!Array.isArray(action.citations)||action.citations.length<1||action.citations.length>32)throw Error('Invalid final');
 for(const c of action.citations){object(c,['sourceId','start','end','quote']);if(typeof c.quote!=='string'||c.quote.length>1000||range(c)!==c.quote)throw Error('Invalid quotation');}
}else if(action.type==='questions'){
 object(action,['type','questions']);
 if(!Array.isArray(action.questions)||action.questions.length<1||action.questions.length>2)throw Error('Invalid questions');
 for(const q of action.questions){object(q,['question','ranges']);if(typeof q.question!=='string'||!q.question.trim()||q.question.length>2000||!Array.isArray(q.ranges)||q.ranges.length<1||q.ranges.length>32)throw Error('Invalid question');let count=0;for(const r of q.ranges){object(r,['sourceId','start','end']);count+=range(r).length;}if(count>30000)throw Error('Oversized child');}
}else throw Error('Unknown action');
console.log(JSON.stringify({verified:true,checks:['contract','source_scope','exact_quotations'],semanticQuality:'unmeasured'}));
`;

export function createSealedContextProgramRunner(runner: SealedDockerRunner, roots: {
  staging: string; output: string; verifiers: string;
}): ContextProgramRunner & { capability: ContextProgramCapability } {
  const verifierTreeSha256 = contextHash(`F\0verify.mjs\0${Buffer.byteLength(VERIFIER)}\0${contextHash(VERIFIER)}\0`);
  const capability: ContextProgramCapability = Object.freeze({ version: 1, imageDigest: runner.imageDigest,
    verifierTreeSha256, contract: "bounded_context_v1", limits: runner.limits });
  const execute: ContextProgramRunner = async ({ program, corpus, receipts, signal }) => {
    signal.throwIfAborted();
    const attemptId = `context-${randomUUID()}`;
    const inputDirectory = childOf(roots.staging, attemptId);
    const outputDirectory = childOf(roots.output, attemptId);
    const verifierDirectory = childOf(roots.verifiers, `context-v1-${contextHash(VERIFIER).slice(0, 16)}`);
    await Promise.all([mkdir(roots.staging, { recursive: true }), mkdir(roots.output, { recursive: true }), mkdir(verifierDirectory, { recursive: true })]);
    const verifierFile = path.join(verifierDirectory, "verify.mjs");
    try { await writeFile(verifierFile, VERIFIER, { encoding: "utf8", flag: "wx", mode: 0o400 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    if (await readFile(verifierFile, "utf8") !== VERIFIER) throw new Error("Context verifier does not match the application version.");
    const leaseFile = childOf(roots.staging, `.${attemptId}.lease.json`);
    await writeFile(leaseFile, JSON.stringify({ version: 1, attemptId, pid: process.pid }), { encoding: "utf8", flag: "wx", mode: 0o600 });
    const started = Date.now();
    try {
      await mkdir(inputDirectory);
      await Promise.all([
        writeFile(path.join(inputDirectory, "program.mjs"), program, { encoding: "utf8", flag: "wx", mode: 0o400 }),
        writeFile(path.join(inputDirectory, "corpus.json"), JSON.stringify(corpus), { encoding: "utf8", flag: "wx", mode: 0o400 }),
        writeFile(path.join(inputDirectory, "receipts.json"), JSON.stringify(receipts), { encoding: "utf8", flag: "wx", mode: 0o400 })
      ]);
      signal.throwIfAborted();
      const verifierTree = await hashDirectoryTree(verifierDirectory);
      if (verifierTree.sha256 !== capability.verifierTreeSha256) throw new Error("Context verifier tree differs from the approved capability.");
      const draft = {
        attemptId, inputDirectory, outputDirectory, signal,
        program: { runtime: "node" as const, relativePath: "program.mjs" },
        verifier: { runtime: "node" as const, directory: verifierDirectory, relativePath: "verify.mjs", treeSha256: verifierTree.sha256 },
        allowedOutputs: [{ path: "action.json", kind: "file" as const }]
      };
      // Permission is granted by the runtime's exact scoped capability approval.
      const approval = await runner.createApprovalBinding(draft);
      const result = await runner.execute({ ...draft, approval });
      signal.throwIfAborted();
      if (result.status !== "verified") throw new Error(`Context program failed sealed verification (${result.status}).`);
      const artifact = result.artifacts.find(item => item.relativePath === "action.json");
      if (!artifact || artifact.bytes > 64_000 || result.artifacts.length !== 1) throw new Error("Context program output violates its bounded artifact contract.");
      const bytes = await readFile(path.join(outputDirectory, "action.json"));
      const content = bytes.toString("utf8");
      if (bytes.length !== artifact.bytes || contextHash(content) !== artifact.sha256) throw new Error("Context output integrity changed after sealed verification.");
      return { content, receipt: { attemptId, inputTreeSha256: result.inputTreeSha256,
        outputTreeSha256: result.outputTreeSha256, verifierTreeSha256: verifierTree.sha256,
        sandboxDurationMs: Date.now() - started, verification: "scope_and_exact_quotations", semanticQuality: "unmeasured" } };
    } finally {
      // Only UUID-scoped directories beneath the configured managed roots are removed.
      await Promise.all([rm(childOf(roots.staging, attemptId), { recursive: true, force: true }),
        rm(childOf(roots.output, attemptId), { recursive: true, force: true })]);
      await rm(leaseFile, { force: true });
    }
  };
  return Object.assign(execute, { capability });
}

export interface ContextProgramCapability {
  version: 1;
  imageDigest: string;
  verifierTreeSha256: string;
  contract: "bounded_context_v1";
  limits: Readonly<Record<string, number>>;
}

/** Clean only owned UUID scopes whose creating process is known to have exited. */
export async function recoverContextProgramStaging(roots: { staging: string; output: string },
  onDiagnostic: (message: string) => void = () => undefined): Promise<number> {
  await mkdir(roots.staging, { recursive: true });
  let cleaned = 0, examined = 0;
  const deadline = Date.now() + 1_000;
  for await (const { name } of await opendir(roots.staging)) {
    if (++examined > 128 || cleaned >= 16 || Date.now() > deadline) {
      onDiagnostic("Context staging recovery reached its startup work bound; remaining scopes are retained for a later recovery pass.");
      break;
    }
    const match = /^\.(context-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\.lease\.json$/.exec(name);
    if (!match) continue;
    try {
      const leaseFile = childOf(roots.staging, name);
      const metadata = await lstat(leaseFile);
      if (!metadata.isFile() || metadata.size > 2_048) continue;
      const lease = JSON.parse(await readFile(leaseFile, "utf8")) as { version?: number; attemptId?: string; pid?: number };
      if (lease.version !== 1 || lease.attemptId !== match[1] || !Number.isSafeInteger(lease.pid) || lease.pid! <= 0) continue;
      try { process.kill(lease.pid!, 0); continue; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue; }
      for (const root of [roots.staging, roots.output]) {
        const target = childOf(root, match[1]!);
        try { const entry = await lstat(target); if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error("Context orphan is not an owned directory."); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
        await rm(target, { recursive: true, force: true });
      }
      await rm(leaseFile); cleaned++;
    } catch {
      onDiagnostic(`Context staging lease ${name} is unreadable, raced, or unsafe; uncertain remaining resources were preserved.`);
    }
  }
  return cleaned;
}

function childOf(root: string, name: string): string {
  const target = path.resolve(root, name), relative = path.relative(path.resolve(root), target);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Context staging path escaped its managed root.");
  return target;
}
