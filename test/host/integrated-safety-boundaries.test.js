import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { parse } from "yaml";
import { createKleinClawPluginEntry } from "../../dist/plugin-entry.js";
import { createKleinanzeigenTools, SIDE_EFFECT_TOOL_NAMES } from "../../dist/tools.js";
import { sendKleinanzeigenMessage } from "../../dist/cli-browser-reads.js";
import { initializeKleinanzeigenConfig } from "../../dist/server-config-init.js";
import { loadConfigFile } from "../../miniclaw/dist/io.js";
import { runKleinanzeigenOperation } from "../../dist/cli-operation-runner.js";

it("new config is offline-valid manual mode with no account binding or credentials", async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kleinclaw-init-integration-"));
  t.after(() => fs.rm(tmp, {recursive: true, force: true}));
  const workspace = path.join(tmp, "workspace"), target = path.join(workspace, "config.yaml");
  await initializeKleinanzeigenConfig({workingDirectory: workspace, adRoots: [path.join(workspace, "ads")]}, {confirm: true});
  const config = await loadConfigFile(target);
  assert.equal(config.login.mode, "manual");
  assert.equal(config.login.expectedAccountSha256, "");
  assert.equal(config.login.username, ""); assert.equal(config.login.password, "");
  assert.equal(config.adDefaults.active, false);
  assert.equal(config.publishing.deleteOldAds, "NEVER");
  assert.equal(config.publishing.deleteOldAdsByTitle, false);
});

it("all new mutations are gated and allow-always cannot persist or clear the gate", async () => {
  let hook, mutations = 0;
  const registered = [];
  createKleinClawPluginEntry().register({pluginConfig: {approvalMode: "mutating"},
    registerTool: t => registered.push(t), on: (_name, callback) => {hook = callback;},
    runtime: {config: {mutateConfigFile() {mutations++; assert.fail("no persistent downgrade");}}}});
  for (const name of ["kleinanzeigen_send_message", "kleinanzeigen_assign_internal_ids", "kleinanzeigen_set_ad_images", "kleinanzeigen_config_init"]) {
    assert.ok(registered.some(t => t.name === name)); assert.ok(SIDE_EFFECT_TOOL_NAMES.has(name));
    const request = hook({toolName: name, params: {confirm: true}});
    assert.ok(request.requireApproval); await request.requireApproval.onResolution("allow-always");
    assert.ok(hook({toolName: name, params: {confirm: true}}).requireApproval);
  }
  assert.equal(mutations, 0);
  assert.equal(new Set(createKleinanzeigenTools().map(t => t.name)).size, 24);
});

it("invalid send transport is uncertain, sanitized and explicitly non-retryable", async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kleinclaw-uncertain-integration-"));
  t.after(() => fs.rm(tmp, {recursive: true, force: true}));
  const root = path.join(tmp, "ads"); await fs.mkdir(root);
  await fs.writeFile(path.join(tmp, "config.yaml"), "{}");
  await fs.writeFile(path.join(root, "ad.yaml"), "id: 3210987654\nprice: 50\n");
  let calls = 0;
  const result = await sendKleinanzeigenMessage({confirm: true, conversationId: "c1:2:3",
    afterMessageId: "m2", adId: "3210987654", adConfigPath: "ad.yaml", text: "Hallo, ja sie ist da."},
    {configPath: path.join(tmp, "config.yaml"), adRoots: [root], commandRunner: async () => {calls++;
      return {code: 1, stdout: "broken result", stderr: "Bearer sentinel-private-session-token " + tmp};}});
  assert.equal(calls, 1); assert.equal(result.ok, false); assert.equal(result.status, "uncertain");
  assert.equal(result.retryable, false); assert.equal(result.reconcile, true);
  assert.equal(result.needsUserAction, true); assert.equal(result.stderr, "");
  assert.equal(JSON.stringify(result).includes("sentinel-private-session-token"), false);
  assert.equal(JSON.stringify(result).includes(tmp), false);
});

it("no tool schema uses top-level combinators that bridges drop", async () => {
  const tools = createKleinanzeigenTools({configPath: "/nonexistent/config.yaml", adRoots: []});
  assert.ok(tools.length > 10);
  for (const tool of tools) {
    assert.equal(tool.parameters.type, "object", tool.name);
    for (const key of ["oneOf", "anyOf", "allOf", "not"]) {
      assert.equal(tool.parameters[key], undefined, `${tool.name} has top-level ${key}`);
    }
  }
});

it("delete schema and runner retain exactly scoped internal-ID support", async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kleinclaw-id-delete-fixture-"));
  t.after(() => fs.rm(tmp, {recursive: true, force: true}));
  const root = path.join(tmp, "ads"); await fs.mkdir(root);
  await fs.writeFile(path.join(root, "ad.yaml"), "internal_id: 7\nid: 3210987654\ntitle: Fixture ad\n");
  const file = path.join(tmp, "config.yaml"); await fs.writeFile(file, "{}");
  const calls = [];
  const tools = createKleinanzeigenTools({configPath: file, adRoots: [root], commandRunner: async argv => {
    calls.push(argv); return {code: 0, stderr: "", stdout: JSON.stringify({schemaVersion: 1, command: "delete", status: "succeeded", counts: {changed: 1, failed: 0, total: 1}})};
  }});
  const tool = tools.find(t => t.name === "kleinanzeigen_delete");
  assert.deepEqual(tool.parameters.required, ["confirm"]);
  // A top-level combinator made bridges drop the schema (live 2026-12-13).
  for (const key of ["oneOf", "anyOf", "allOf", "not"]) assert.equal(tool.parameters[key], undefined);
  assert.ok(tool.parameters.properties.adIds && tool.parameters.properties.internalIds && tool.parameters.properties.confirm);
  const result = JSON.parse((await tool.execute("fixture", {confirm: true, internalIds: [7]})).content[0].text);
  assert.equal(result.ok, true); assert.equal(calls.length, 1);
  assert.ok(calls[0].includes("--ads=3210987654"));
  assert.equal((await tool.execute("mixed", {confirm: true, internalIds: [7], adIds: ["123"]})).details.ok, false);
  assert.equal((await tool.execute("broad", {confirm: true})).details.ok, false);
  assert.equal(calls.length, 1);
});

it("structured needs_login reaches the host as a human-action boundary", async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kleinclaw-login-boundary-"));
  t.after(() => fs.rm(tmp, {recursive: true, force: true}));
  const file = path.join(tmp, "config.yaml"); await fs.writeFile(file, "{}");
  let calls = 0;
  const result = await runKleinanzeigenOperation("verify", {}, {configPath: file, commandRunner: async () => {
    calls++; return {code: 2, stderr: "", stdout: JSON.stringify({schemaVersion: 1, command: "verify", status: "failed", diagnostics: [{code: "needs_login", severity: "error", message: "needs_login"}]})};
  }});
  assert.equal(calls, 1); assert.equal(result.ok, false); assert.equal(result.needsUserAction, true);
  assert.equal(result.diagnostics[0].kind, "needs_login");
  assert.match(result.userActionHint, /log in manually/);
});

it("workflows run only on GitHub-hosted runners; releases only from version tags (owner decision 2026-12-20)", async () => {
  const files = (await fs.readdir(".github/workflows")).sort();
  assert.deepEqual(files, ["ci.yml", "release.yml"]);
  for (const file of files) {
    const text = await fs.readFile(`.github/workflows/${file}`, "utf8"), workflow = parse(text);
    // The repository is public: untrusted code must never reach our server.
    assert.equal(text.includes("self-hosted"), false, file);
    assert.equal("pull_request_target" in workflow.on, false, file);
    for (const job of Object.values(workflow.jobs)) assert.equal(job["runs-on"], "ubuntu-latest", file);
  }
  const ci = parse(await fs.readFile(".github/workflows/ci.yml", "utf8"));
  assert.deepEqual(ci.permissions, {contents: "read"});
  const release = parse(await fs.readFile(".github/workflows/release.yml", "utf8"));
  assert.deepEqual(Object.keys(release.on), ["push"]);
  assert.deepEqual(release.on.push, {tags: ["v*.*.*"]});
  assert.deepEqual(release.permissions, {contents: "write"});
  // GitHub release asset only, never an npm publish.
  assert.equal(JSON.parse(await fs.readFile("package.json", "utf8")).private, true);
});
