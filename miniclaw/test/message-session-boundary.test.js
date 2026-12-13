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
it("messaging requires manual account binding and never evaluates credentials mode", async () => {
  const page = { evaluate() { assert.fail("no unbound evaluation"); } };
  await assert.rejects(assertBoundMessageSession(page, new LoginConfig()), NeedsLoginError);
  await assert.rejects(assertBoundMessageSession(page, new LoginConfig({mode: "manual"})), NeedsLoginError);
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
