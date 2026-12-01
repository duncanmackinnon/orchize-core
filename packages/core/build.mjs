import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const root = import.meta.dirname;
const outdir = path.join(root, "dist");
await mkdir(outdir, { recursive: true });
await rm(path.join(outdir, "benchmarks-v2"), { recursive: true, force: true });
await rm(path.join(outdir, "capability-data"), {
  recursive: true,
  force: true
});
await rm(path.join(outdir, "pricing-data"), {
  recursive: true,
  force: true
});
await cp(path.join(root, "benchmarks"), path.join(outdir, "benchmarks"), {
  recursive: true
});
await cp(
  path.join(root, "benchmarks-v2"),
  path.join(outdir, "benchmarks-v2"),
  { recursive: true }
);
await cp(
  path.join(root, "capability-data"),
  path.join(outdir, "capability-data"),
  { recursive: true }
);
await cp(
  path.join(root, "pricing-data"),
  path.join(outdir, "pricing-data"),
  { recursive: true }
);
await writeFile(
  path.join(outdir, "package.json"),
  JSON.stringify({ type: "module" }, null, 2)
);
