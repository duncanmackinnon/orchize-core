import { readdir } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";

const root = path.resolve("packages/core/dist");
const files = [];

async function collect(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) await collect(target);
    else if (entry.name.endsWith(".test.js")) files.push(target);
  }
}

await collect(root);
if (!files.length) throw new Error("No compiled Open-Core tests found.");

const child = spawn(process.execPath, ["--test", "--test-concurrency=4", ...files], {
  stdio: "inherit",
  windowsHide: true
});
child.on("exit", (code) => process.exit(code ?? 1));
