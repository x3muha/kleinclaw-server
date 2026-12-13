import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";
import { glob } from "glob";

// A temporary host build permits isolated testing without touching generated dist.
const build = process.env.KLEINCLAW_TEST_BUILD_ROOT;
const moduleUrl = (name) => build
  ? pathToFileURL(path.join(build, name)).href : new URL("../../dist/" + name, import.meta.url).href;
const { initializeKleinanzeigenConfig: initialize } = await import(moduleUrl("server-config-init.js"));
const { createKleinanzeigenTools, SIDE_EFFECT_TOOL_NAMES, resolveApprovalToolNames } = await import(moduleUrl("tools.js"));
const { buildKleinanzeigenApprovalDescription } = await import(moduleUrl("tools-approval.js"));

async function fixture(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kleinclaw-config-init-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const workspace = path.join(tmp, "workspace");
  const target = path.join(workspace, "config.yaml");
  const root = path.join(workspace, "ads");
  return { tmp, workspace, target, root,
    config: { workingDirectory: workspace, adRoots: [root] } };
}

const confirmed = { confirm: true };

describe("safe server config initialization", { skip: process.platform !== "linux" }, () => {
  it("creates a private non-secret inactive YAML config at the operator target", async (t) => {
    const { workspace, target, root, config } = await fixture(t);
    const result = await initialize(config, confirmed);
    assert.equal(result.ok, true);
    assert.equal(result.operation, "config_init");
    assert.equal((await fs.stat(workspace)).mode & 0o777, 0o700);
    assert.equal((await fs.stat(target)).mode & 0o777, 0o600);
    const document = parse(await fs.readFile(target, "utf8"));
    assert.deepEqual(document.ad_files, [root + "/**/{ad,ad_*}.{json,yml,yaml}"]);
    assert.equal(document.ad_defaults.active, false);
    assert.equal(document.ad_defaults.shipping_type, "PICKUP");
    assert.equal(document.ad_defaults.sell_directly, false);
    assert.equal(document.browser.use_private_window, true);
    assert.deepEqual(document.login, { mode: "manual" });
    assert.deepEqual(document.publishing, { delete_old_ads: "NEVER", delete_old_ads_by_title: false });
    assert.doesNotMatch(JSON.stringify(result), /workspace|\/tmp|ad_files|username|password/);
    assert.equal(await fs.stat(root).catch(() => undefined), undefined);
  });

  it("supports an explicit JSON target without a workingDirectory", async (t) => {
    const { workspace, root } = await fixture(t);
    const target = path.join(workspace, "config.json");
    await initialize({ configPath: target, adRoots: [root, root] }, confirmed);
    const document = JSON.parse(await fs.readFile(target, "utf8"));
    assert.equal(document.ad_files.length, 1);
    assert.equal(document.ad_defaults.active, false);
  });

  it("limits selection to configured roots and includes standard ad.yaml drafts", async (t) => {
    const { workspace, target, root, config } = await fixture(t);
    await initialize(config, confirmed);
    const draft = path.join(root, "draft");
    await fs.mkdir(draft, { recursive: true });
    const selected = ["ad.yaml", "ad.yml", "ad.json", "ad_legacy.yaml"];
    await Promise.all([...selected, "other.yaml"].map((name) => fs.writeFile(path.join(draft, name), "{}")));
    await fs.writeFile(path.join(workspace, "ad.yaml"), "{}");
    const { ad_files } = parse(await fs.readFile(target, "utf8"));
    const matches = await glob(ad_files);
    assert.deepEqual(matches.map((name) => path.basename(name)).sort(), selected.sort());
  });

  it("requires exact boolean confirmation before any filesystem mutation", async (t) => {
    const { workspace, config } = await fixture(t);
    for (const confirm of [undefined, false, "true", 1]) {
      await assert.rejects(initialize(config, { confirm }), /confirm must be true/);
    }
    assert.equal(await fs.stat(workspace).catch(() => undefined), undefined);
  });

  it("rejects all extra parameters including paths and credentials without echoing values", async (t) => {
    const { workspace, config } = await fixture(t);
    for (const key of ["configPath", "directory", "adRoots", "username", "password", "overwrite", "content"]) {
      await assert.rejects(initialize(config, { confirm: true, [key]: "secret-never-echo" }),
        (error) => !error.message.includes("secret-never-echo") && /accepts only confirm/.test(error.message));
    }
    assert.equal(await fs.stat(workspace).catch(() => undefined), undefined);
  });

  it("refuses absent targets, relative targets, traversal, broad roots, and target escapes", async (t) => {
    const { workspace, target, root, config } = await fixture(t);
    const invalid = [
      {}, { workingDirectory: "relative", adRoots: [root] },
      { configPath: "relative.yaml", adRoots: [root] },
      { ...config, configPath: path.join(workspace, "..", "outside.yaml") + "/../config.yaml" },
      { ...config, configPath: path.join(workspace + "-sibling", "config.yaml") },
      { ...config, configPath: path.join(workspace, "config.txt") },
      { ...config, adRoots: [] }, { ...config, adRoots: ["/"] },
      { ...config, adRoots: [workspace] }, { ...config, adRoots: [target] },
      { ...config, adRoots: [workspace + "-sibling"] },
      { ...config, adRoots: [path.join(workspace, "*")] },
      { ...config, adRoots: [path.join(workspace, "[a]")] },
      { ...config, adRoots: [path.join(workspace, "ads\nsecret")] },
      { ...config, adRoots: [false] },
    ];
    for (const value of invalid) await assert.rejects(initialize(value, confirmed));
    assert.equal(await fs.stat(workspace).catch(() => undefined), undefined);
  });

  it("never overwrites or reads an existing secret config", async (t) => {
    const { workspace, target, config } = await fixture(t);
    await fs.mkdir(workspace, { mode: 0o700 });
    const secret = "login:\n  password: do-not-read-or-echo\n";
    await fs.writeFile(target, secret, { mode: 0o600 });
    const originalRead = fs.readFile;
    let reads = 0;
    t.mock.method(fs, "readFile", async (...args) => { reads++; return originalRead(...args); });
    await assert.rejects(initialize(config, confirmed), /refuses to overwrite/);
    assert.equal(reads, 0);
    assert.equal(await originalRead(target, "utf8"), secret);
  });

  it("rejects existing targets of every type including dangling symlinks", async (t) => {
    const f = await fixture(t);
    await fs.mkdir(f.workspace, { mode: 0o700 });
    const outside = path.join(f.tmp, "outside");
    await fs.writeFile(outside, "untouched");
    for (const kind of ["symlink", "dangling", "directory", "hardlink"]) {
      if (kind === "directory") await fs.mkdir(f.target);
      else if (kind === "hardlink") await fs.link(outside, f.target);
      else await fs.symlink(kind === "dangling" ? outside + "-missing" : outside, f.target);
      await assert.rejects(initialize(f.config, confirmed), /refuses to overwrite/);
      await fs.rm(f.target, { recursive: true });
    }
    assert.equal(await fs.readFile(outside, "utf8"), "untouched");
    assert.equal(await fs.stat(outside + "-missing").catch(() => undefined), undefined);
  });

  it("rejects symlink parents and symlink adRoots", async (t) => {
    const f = await fixture(t);
    const outside = path.join(f.tmp, "outside");
    await fs.mkdir(outside, { mode: 0o700 });
    await fs.symlink(outside, f.workspace);
    await assert.rejects(initialize(f.config, confirmed), /unsafe/);
    assert.deepEqual(await fs.readdir(outside), []);
    await fs.unlink(f.workspace);
    await fs.mkdir(f.workspace, { mode: 0o700 });
    await fs.symlink(outside, f.root);
    await assert.rejects(initialize(f.config, confirmed), /unsafe/);
    assert.equal(await fs.stat(f.target).catch(() => undefined), undefined);
  });

  it("rejects a nonprivate existing parent without chmod", async (t) => {
    const f = await fixture(t);
    await fs.mkdir(f.workspace, { mode: 0o755 });
    await fs.chmod(f.workspace, 0o755);
    await assert.rejects(initialize(f.config, confirmed), /mode 0700/);
    assert.equal((await fs.stat(f.workspace)).mode & 0o777, 0o755);
    assert.equal(await fs.stat(f.target).catch(() => undefined), undefined);
  });

  it("allows exactly one concurrent creator", async (t) => {
    const { target, config } = await fixture(t);
    const outcomes = await Promise.allSettled(Array.from({ length: 8 }, () => initialize(config, confirmed)));
    assert.equal(outcomes.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(parse(await fs.readFile(target, "utf8")).ad_defaults.active, false);
  });

  it("fails closed if a parent is replaced with a symlink during exclusive open", async (t) => {
    const f = await fixture(t);
    const outside = path.join(f.tmp, "outside");
    const moved = f.workspace + "-moved";
    await fs.mkdir(outside, { mode: 0o700 });
    const originalOpen = fs.open;
    let raced = false;
    t.mock.method(fs, "open", async (name, ...args) => {
      if (!raced && String(name).endsWith("/config.yaml")) {
        raced = true;
        await fs.rename(f.workspace, moved);
        await fs.symlink(outside, f.workspace);
      }
      return originalOpen(name, ...args);
    });
    await assert.rejects(initialize(f.config, confirmed), /changed/);
    assert.equal(raced, true);
    assert.deepEqual(await fs.readdir(outside), []);
    assert.equal(await fs.readFile(path.join(moved, "config.yaml"), "utf8"), "");
  });

  for (const existing of [false, true]) {
    it("fails closed when " + (existing ? "an existing" : "a missing") + " adRoot becomes a symlink during open", async (t) => {
      const f = await fixture(t);
      await fs.mkdir(f.workspace, { mode: 0o700 });
      if (existing) await fs.mkdir(f.root, { mode: 0o700 });
      const outside = path.join(f.tmp, "outside");
      await fs.mkdir(outside, { mode: 0o700 });
      const originalOpen = fs.open;
      let raced = false;
      t.mock.method(fs, "open", async (name, ...args) => {
        if (!raced && String(name).endsWith("/config.yaml")) {
          raced = true;
          if (existing) await fs.rename(f.root, f.root + "-moved");
          await fs.symlink(outside, f.root);
        }
        return originalOpen(name, ...args);
      });
      await assert.rejects(initialize(f.config, confirmed), /changed/);
      assert.deepEqual(await fs.readdir(outside), []);
      assert.equal(await fs.readFile(f.target, "utf8"), "");
    });
  }

  it("fails closed if an opened output is replaced before write", async (t) => {
    const f = await fixture(t);
    const outside = path.join(f.tmp, "outside-secret");
    await fs.writeFile(outside, "untouched-secret");
    const originalOpen = fs.open;
    let raced = false;
    t.mock.method(fs, "open", async (name, ...args) => {
      const handle = await originalOpen(name, ...args);
      if (!raced && String(name).endsWith("/config.yaml")) {
        raced = true;
        await fs.rename(f.target, f.target + ".original");
        await fs.symlink(outside, f.target);
      }
      return handle;
    });
    await assert.rejects(initialize(f.config, confirmed), /output changed/);
    assert.equal(await fs.readFile(outside, "utf8"), "untouched-secret");
    assert.equal(await fs.readFile(f.target + ".original", "utf8"), "");
    assert.equal((await fs.lstat(f.target)).isSymbolicLink(), true);
  });

  it("does not unlink a competing entry after a write failure", async (t) => {
    const f = await fixture(t);
    const originalOpen = fs.open;
    t.mock.method(fs, "open", async (name, ...args) => {
      const handle = await originalOpen(name, ...args);
      if (String(name).endsWith("/config.yaml")) {
        t.mock.method(handle, "writeFile", async () => {
          await fs.rename(f.target, f.target + ".partial");
          await fs.writeFile(f.target, "competing-file");
          throw Object.assign(new Error("secret-path-must-not-leak"), { code: "EIO" });
        });
      }
      return handle;
    });
    await assert.rejects(initialize(f.config, confirmed),
      (error) => /unsafe/.test(error.message) && !error.message.includes("secret-path"));
    assert.equal(await fs.readFile(f.target, "utf8"), "competing-file");
    assert.equal((await fs.stat(f.target + ".partial")).mode & 0o777, 0o600);
  });

  it("registers a closed confirm-only schema and a mutating approval gate", async (t) => {
    const f = await fixture(t);
    const tools = createKleinanzeigenTools(f.config);
    const tool = tools.find(({ name }) => name === "kleinanzeigen_config_init");
    assert.ok(tool);
    assert.equal(tool.parameters.additionalProperties, false);
    assert.deepEqual(Object.keys(tool.parameters.properties), ["confirm"]);
    assert.deepEqual(tool.parameters.required, ["confirm"]);
    assert.equal(tool.parameters.properties.confirm.const, true);
    assert.equal(SIDE_EFFECT_TOOL_NAMES.has(tool.name), true);
    assert.equal(resolveApprovalToolNames(tools, { approvalMode: "mutating" }).has(tool.name), true);
    assert.equal(resolveApprovalToolNames(tools, { approvalMode: "none" }).has(tool.name), false);
    let result = await tool.execute("unconfirmed", {});
    assert.equal(result.details.ok, false);
    result = await tool.execute("confirmed", confirmed);
    assert.equal(result.details.ok, true);
    assert.doesNotMatch(result.content[0].text, new RegExp(f.tmp));
    const approval = buildKleinanzeigenApprovalDescription({
      toolName: tool.name, config: f.config, params: confirmed,
    });
    assert.match(approval, /operator-configured target only/);
    assert.match(approval, /inactive ads; no credentials/);
    assert.ok(approval.length <= 256);
    assert.ok(!approval.includes(f.tmp));
    const manifest = JSON.parse(await fs.readFile(new URL("../../openclaw.plugin.json", import.meta.url), "utf8"));
    assert.equal(manifest.contracts.tools.includes(tool.name), true);
  });
});
