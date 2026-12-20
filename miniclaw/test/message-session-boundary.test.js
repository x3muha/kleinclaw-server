import assert from "node:assert/strict";
import { it } from "node:test";
import { createHash, webcrypto } from "node:crypto";
import vm from "node:vm";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { JSDOM } from "jsdom";
import { assertBoundMessageSession, runMessages } from "../dist/cli/browser-reads.js";
import { LoginConfig } from "../dist/model/browser-login-config.js";
import { NeedsLoginError } from "../dist/auth.js";

const expected = createHash("sha256").update("fixture@example.invalid").digest("hex");
it("messaging requires an account binding and never evaluates an unbound config", async () => {
  const page = { evaluate() { assert.fail("no unbound evaluation"); } };
  await assert.rejects(assertBoundMessageSession(page, new LoginConfig()), NeedsLoginError);
  await assert.rejects(assertBoundMessageSession(page, new LoginConfig({mode: "manual"})), NeedsLoginError);
  // credentials mode without an e-mail username stays unbound
  await assert.rejects(assertBoundMessageSession(page, new LoginConfig({username: "not-an-email", password: "x"})), NeedsLoginError);
});

it("credentials mode binds messages to the configured e-mail, exactly (live 2026-12-20)", async () => {
  const config = new LoginConfig({username: "Fixture@Example.invalid", password: "never-used"});
  for (const [email, allowed] of [
    ["fixture@example.invalid", true],
    ["other@example.invalid", false],
    ["xfixture@example.invalid", false],
  ]) {
    const dom = new JSDOM(`<p data-testid="logged-in-user">angemeldet als: ${email}</p>`, {url: "https://www.kleinanzeigen.de/"});
    const scripts = [];
    const page = { evaluate: async script => {
      scripts.push(script);
      const value = await vm.runInNewContext(script, {document: dom.window.document, location: dom.window.location, crypto: webcrypto, TextEncoder});
      assert.equal(typeof value, "boolean"); return value;
    } };
    if (allowed) assert.equal(await assertBoundMessageSession(page, config), undefined);
    else await assert.rejects(assertBoundMessageSession(page, config), NeedsLoginError);
    // neither the username nor the password is sent to the page in clear text
    assert.ok(scripts.every(script => !script.toLowerCase().includes("fixture@example.invalid") && !script.includes("never-used")));
    dom.window.close();
  }
});

it("message session boundary checks origin and pinned identity without returning it", async () => {
  const config = new LoginConfig({mode: "manual", expected_account_sha256: expected});
  for (const [email, origin, allowed] of [
    ["fixture@example.invalid", "https://www.kleinanzeigen.de/", true],
    ["different@example.invalid", "https://www.kleinanzeigen.de/", false],
    ["fixture@example.invalid", "https://www.kleinanzeigen.de.evil.invalid/", false],
  ]) {
    const dom = new JSDOM(`<p data-testid="logged-in-user">angemeldet als: ${email}</p>`, {url: origin});
    const page = { evaluate: async script => {
      const value = await vm.runInNewContext(script, {document: dom.window.document, location: dom.window.location, crypto: webcrypto, TextEncoder});
      assert.equal(typeof value, "boolean"); return value;
    } };
    if (allowed) assert.equal(await assertBoundMessageSession(page, config), undefined);
    else await assert.rejects(assertBoundMessageSession(page, config), error => error instanceof NeedsLoginError && !error.message.includes(email));
    dom.window.close();
  }
});

it("unbound manual messages return needs_login before any browser is created", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kleinclaw-unbound-"));
  const file = path.join(tmp, "config.yaml");
  await fs.writeFile(file, "login:\n  mode: manual\n");
  const logs = [], original = console.log; console.log = value => logs.push(value);
  try {
    const code = await runMessages({command: "messages", configPath: file, allowLiveBrowser: true, read: {}}, null);
    assert.equal(code, 1);
    assert.deepEqual(logs, ['KLEINCLAW_RESULT {"status":"needs_login"}']);
  } finally { console.log = original; await fs.rm(tmp, {recursive: true, force: true}); }
});
