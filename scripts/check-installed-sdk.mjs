import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Imports the real SDK but uses an inert registration fixture. Never installs
// a plugin, runs a tool, mutates host config, opens a browser or reads profiles.
const sdkRoot = process.argv[2];
if (!sdkRoot || !path.isAbsolute(sdkRoot)) throw new Error("Pass the absolute installed OpenClaw package directory");
const sdk = JSON.parse(await fs.readFile(path.join(sdkRoot, "package.json"), "utf8"));
const pkg = JSON.parse(await fs.readFile("package.json", "utf8"));
assert.equal(sdk.version, pkg.openclaw.build.pluginSdkVersion, "installed SDK must match recorded verification target");
const temp = await fs.mkdtemp(path.join(os.tmpdir(), "kleinclaw-actual-sdk-"));
try {
  await fs.writeFile(path.join(temp, "package.json"), JSON.stringify({type: "module"}));
  await fs.copyFile("index.js", path.join(temp, "index.js"));
  await fs.cp("dist", path.join(temp, "dist"), {recursive: true});
  await fs.symlink(path.join(process.cwd(), "miniclaw"), path.join(temp, "miniclaw"), "dir");
  await fs.mkdir(path.join(temp, "node_modules"));
  await fs.symlink(sdkRoot, path.join(temp, "node_modules/openclaw"), "dir");
  for (const name of Object.keys(pkg.dependencies)) {
    await fs.symlink(path.join(process.cwd(), "node_modules", name), path.join(temp, "node_modules", name), "dir");
  }
  const {default: entry} = await import(pathToFileURL(path.join(temp, "index.js")).href);
  const tools = [], hooks = [];
  entry.register({pluginConfig: {approvalMode: "all"}, registerTool: t => tools.push(t), on: (...args) => hooks.push(args)});
  const manifest = JSON.parse(await fs.readFile("openclaw.plugin.json", "utf8"));
  assert.equal(entry.id, "kleinclaw");
  assert.deepEqual(tools.map(t => t.name), manifest.contracts.tools);
  assert.ok(tools.every(t => typeof t.execute === "function"));
  assert.equal(hooks.length, 1);
  console.log(JSON.stringify({sdkVersion: sdk.version, realEntrypointImported: true, registeredTools: tools.length, approvalHooks: hooks.length}));
} finally { await fs.rm(temp, {recursive: true, force: true}); }
