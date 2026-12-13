import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { it } from "node:test";
const helper = fileURLToPath(new URL("browser_safety.py", import.meta.url));
const run = (action, file) => spawnSync("python3", [helper, action, file], {encoding: "utf8", timeout: 5000});
async function fixture(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kleinclaw-browser-safe-fixture-"));
  t.after(() => fs.rm(tmp, {recursive: true, force: true}));
  return tmp;
}
const safe = () => ({credentials_enable_service: false, profile: {password_manager_enabled: false}, session: {restore_on_startup: 4, startup_urls: ["about:blank"]}});
async function profile(t, document = safe()) {
  const tmp = await fixture(t), dir = path.join(tmp, "profile");
  await fs.mkdir(path.join(dir, "Default"), {recursive: true, mode: 0o700});
  await fs.chmod(dir, 0o700); await fs.chmod(path.join(dir, "Default"), 0o700);
  const file = path.join(dir, "Default/Preferences");
  await fs.writeFile(file, JSON.stringify(document), {mode: 0o600});
  return {tmp, dir, file};
}

it("private viewer files require owner-only regular files without symlinks", async t => {
  const tmp = await fixture(t), secret = path.join(tmp, "vnc-password");
  await fs.writeFile(secret, "synthetic-viewer-secret", {mode: 0o600});
  for (const mode of [0o600, 0o400]) {await fs.chmod(secret, mode); assert.equal(run("check-secret", secret).status, 0);}
  for (const mode of [0o644, 0o660, 0o604, 0o700]) {
    await fs.chmod(secret, mode); const result = run("check-secret", secret);
    assert.equal(result.status, 1); assert.doesNotMatch(result.stderr, /synthetic-viewer-secret|vnc-password/);
    assert.equal((await fs.stat(secret)).mode & 0o777, mode, "never silently chmod mounted secrets");
  }
  await fs.chmod(secret, 0o600); const link = path.join(tmp, "link"); await fs.symlink(secret, link);
  assert.equal(run("check-secret", link).status, 1);
});

it("new profiles get private blank-only preferences without credential storage", async t => {
  const tmp = await fixture(t), dir = path.join(tmp, "profile"); await fs.mkdir(dir, {mode: 0o700});
  assert.equal(run("prepare-profile", dir).status, 0);
  const file = path.join(dir, "Default/Preferences");
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), safe());
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.dirname(file))).mode & 0o777, 0o700);
});

it("compatible persisted profile settings are inspected without any overwrite", async t => {
  const document = {...safe(), unrelated_setting: {keep: "unchanged"}};
  const {dir, file} = await profile(t, document), before = await fs.readFile(file, "utf8");
  assert.equal(run("prepare-profile", dir).status, 0);
  assert.equal(await fs.readFile(file, "utf8"), before);
});

it("persisted site URLs, restoration, crashes and credential storage fail closed unchanged", async t => {
  const cases = [
    {...safe(), session: {restore_on_startup: 1, startup_urls: ["about:blank"]}},
    {...safe(), session: {restore_on_startup: 4, startup_urls: ["https://must-not-open.invalid/private"]}},
    {...safe(), session: {}},
    {...safe(), profile: {password_manager_enabled: false, exit_type: "Crashed"}},
    {...safe(), profile: {password_manager_enabled: false, exited_cleanly: false}},
    {...safe(), credentials_enable_service: true},
  ];
  for (const document of cases) {
    const {dir, file} = await profile(t, document), before = await fs.readFile(file, "utf8");
    const result = run("prepare-profile", dir); assert.equal(result.status, 1);
    assert.equal(await fs.readFile(file, "utf8"), before);
    assert.doesNotMatch(result.stderr, /must-not-open|private\/|Traceback/);
  }
});

it("active/dangling profile locks and preference symlinks are never removed or followed", async t => {
  const {tmp, dir, file} = await profile(t);
  const lock = path.join(dir, "SingletonLock"); await fs.symlink("missing-lock-owner", lock);
  assert.equal(run("prepare-profile", dir).status, 1); assert.equal(await fs.readlink(lock), "missing-lock-owner");
  await fs.unlink(lock); const outside = path.join(tmp, "outside"); await fs.writeFile(outside, "never-read-or-overwrite", {mode: 0o600});
  await fs.unlink(file); await fs.symlink(outside, file);
  const result = run("prepare-profile", dir); assert.equal(result.status, 1);
  assert.equal(await fs.readFile(outside, "utf8"), "never-read-or-overwrite");
  assert.doesNotMatch(result.stderr, /never-read-or-overwrite|outside|Traceback/);
});

it("nonprivate persisted directories are rejected without changing permissions", async t => {
  const {dir} = await profile(t); await fs.chmod(dir, 0o755);
  assert.equal(run("prepare-profile", dir).status, 1);
  assert.equal((await fs.stat(dir)).mode & 0o777, 0o755);
});
