import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readFile, readdir, unlink } from "node:fs/promises";
import path from "node:path";

const FAILURE = "The Windows-protected Orchize artifact key is unavailable. No key was replaced.";
const ENTROPY = "Orchize.ChatGPT.ContextTreasury.v1";
const MAX_BLOB = 16_384;

/** A dedicated headless runtime uses the current Windows account's DPAPI vault.
 * Desktop sessions continue to use their existing SecretStorage broker.
 */
export async function openWindowsTreasuryKey(directory: string, artifactDirectory?: string): Promise<{ key(): Buffer; clear(): void }> {
  if (process.platform !== "win32") throw new Error(FAILURE);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = path.join(directory, "treasury-key.dpapi.json");
  let master: Buffer | undefined;
  try {
    try {
      await lstat(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (artifactDirectory) {
        const existing = await readdir(artifactDirectory).catch(error => {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
          throw error;
        });
        if (existing.length) throw new Error(FAILURE);
      }
      const candidate = randomBytes(32);
      const temporary = path.join(directory, `.treasury-key-${randomUUID()}.tmp`);
      try {
        const protectedKey = await dpapi("Protect", candidate);
        const handle = await open(temporary, "wx", 0o600);
        try {
          await handle.writeFile(JSON.stringify({ version: 1, protection: "DPAPI-CurrentUser", protectedKey: protectedKey.toString("base64") }));
          await handle.sync();
        } finally { await handle.close(); }
        // Hard-link publication is atomic and cannot replace an existing key.
        // Concurrent starters always read the winning file below.
        try { await link(temporary, target); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      } finally {
        candidate.fill(0);
        await unlink(temporary).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        });
      }
    }
    const info = await lstat(target);
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_BLOB || info.size < 1) throw new Error(FAILURE);
    const bytes = await readFile(target);
    if (bytes.length > MAX_BLOB) throw new Error(FAILURE);
    const envelope = JSON.parse(bytes.toString("utf8"));
    if (envelope?.version !== 1 || envelope.protection !== "DPAPI-CurrentUser" || typeof envelope.protectedKey !== "string"
      || !/^[A-Za-z0-9+/]+={0,2}$/.test(envelope.protectedKey)) throw new Error(FAILURE);
    master = await dpapi("Unprotect", Buffer.from(envelope.protectedKey, "base64"));
    if (master.length !== 32) throw new Error(FAILURE);
    return {
      key: () => {
        if (!master) throw new Error(FAILURE);
        return Buffer.from(master);
      },
      clear: () => { master?.fill(0); master = undefined; }
    };
  } catch {
    master?.fill(0);
    throw new Error(FAILURE);
  }
}

function dpapi(operation: "Protect" | "Unprotect", input: Buffer): Promise<Buffer> {
  // The command is fixed; key material travels only over anonymous pipes.
  // Do not include stderr or the input in exceptions, arguments, or telemetry.
  const script = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $b=$null; $r=$null; try { $b=[Convert]::FromBase64String([Console]::In.ReadToEnd()); $e=[Text.Encoding]::UTF8.GetBytes('${ENTROPY}'); $r=[Security.Cryptography.ProtectedData]::${operation}($b,$e,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($r)) } catch { exit 1 } finally { if($b){[Array]::Clear($b,0,$b.Length)}; if($r){[Array]::Clear($r,0,$r.Length)} }`;
  const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  if (!systemRoot || !path.isAbsolute(systemRoot)) return Promise.reject(new Error(FAILURE));
  return new Promise((resolve, reject) => {
    const child = spawn(path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")
    ], { windowsHide: true, shell: false, stdio: ["pipe", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    const fail = () => { failed = true; child.kill(); };
    const timer = setTimeout(fail, 30_000);
    child.on("error", () => { clearTimeout(timer); reject(new Error(FAILURE)); });
    child.stdin.on("error", fail);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BLOB) fail();
      else chunks.push(chunk);
    });
    child.on("close", code => {
      clearTimeout(timer);
      const output = Buffer.concat(chunks);
      try {
        const encoded = output.toString("ascii");
        if (failed || code !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error(FAILURE);
        resolve(Buffer.from(encoded, "base64"));
      } catch { reject(new Error(FAILURE)); }
      finally { output.fill(0); chunks.forEach(chunk => chunk.fill(0)); }
    });
    child.stdin.end(input.toString("base64"));
  });
}
