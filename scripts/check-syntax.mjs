import fs from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";

// Dependency-free syntax lint; strict TypeScript checking is a separate gate.
const files = [];
async function visit(directory) {
  for (const entry of await fs.readdir(directory, {withFileTypes: true})) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) await visit(file);
    else if (entry.isFile() && /\.m?js$/.test(entry.name)) files.push(file);
  }
}
for (const directory of ["src", "miniclaw/src", "test", "miniclaw/test", "test-support", "miniclaw/test-support", "scripts", "server"]) await visit(directory);
for (const file of files.sort()) {
  const result = spawnSync(process.execPath, ["--check", file], {stdio: "inherit"});
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
console.log(`Syntax checked ${files.length} source/test scripts; no style-lint claim.`);
