import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import fs from "node:fs/promises";
import vm from "node:vm";
import { describe, it } from "node:test";
import { JSDOM } from "jsdom";

import { login, getLoginState, fillLoginDataAndSend, NeedsLoginError, LoginDetectionReason } from "../dist/auth.js";
import { BrowserConfig, LoginConfig } from "../dist/model/browser-login-config.js";
import { Config } from "../dist/model/config-model.js";
import { loadConfigFile } from "../dist/io.js";
import os from "node:os";
import path from "node:path";

const identity = "user@example.com";
const digest = createHash("sha256").update(identity).digest("hex");
const manual = () => new LoginConfig({ mode: "manual", expected_account_sha256: digest });

function controllerFor(html, url = "https://www.kleinanzeigen.de/") {
  const dom = new JSDOM(html, { url });
  const calls = [];
  const controller = {
    calls,
    page: { url },
    async webOpen(target, options) { calls.push({ target, options }); },
    async webExecute(script) {
      if (script.startsWith("document.body ?")) return "";
      const result = await vm.runInNewContext(script, {
        location: dom.window.location,
        document: dom.window.document,
        crypto: webcrypto,
        TextEncoder,
      });
      assert.equal(typeof result, "boolean", "page boundary returns no account identity");
      return result;
    },
    async webClick() { assert.fail("manual mode must not click"); },
    async webInput() { assert.fail("manual mode must not type"); },
    async webProbe() { assert.fail("manual mode must not use generic selector evidence"); },
    async webText() { assert.fail("manual mode must not read account text into runtime"); },
    async webSleep() { assert.fail("manual mode must not poll for credentials"); },
  };
  return controller;
}

const marker = (account) => '<p data-testid="logged-in-user">angemeldet als: ' + account + '</p>';

describe("manual session authentication", () => {
  it("confirms a fresh trusted-origin account marker without revealing identity", async () => {
    const html = await fs.readFile(new URL("fixtures/astro_start_page_logged_in_header.html", import.meta.url), "utf8");
    const controller = controllerFor(html);
    const state = await login(controller, manual(), {
      captureDiagnostics() { assert.fail("manual diagnostics must not capture account data"); },
    });
    assert.equal(state.isLoggedIn, true);
    assert.equal(state.reason, LoginDetectionReason.SESSION_ACCOUNT_MATCH);
    assert.equal(controller.calls.length, 1);
    assert.equal(controller.calls[0].target, "https://www.kleinanzeigen.de");
    assert.equal(controller.calls[0].options.reloadIfAlreadyOpen, true);
    assert.doesNotMatch(JSON.stringify(state), /user@|expectedAccount|password|sha256|cookie/i);
  });

  for (const [label, html, url] of [
    ["logged-out page", '<a href="/m-einloggen.html">Einloggen</a>'],
    ["generic profile link", '<a href="/m-meine-anzeigen.html">Meine Anzeigen</a>'],
    ["generic class containing account", '<p class="mr-medium">angemeldet als: ' + identity + '</p>'],
    ["other account", marker("other@example.com")],
    ["partial account match", marker("prefix" + identity)],
    ["missing identifier", marker("")],
    ["malformed marker", marker(identity + " extra")],
    ["lookalike origin", marker(identity), "https://www.kleinanzeigen.de.evil.invalid/"],
    ["login origin", marker(identity), "https://login.kleinanzeigen.de/"],
  ]) {
    it("fails closed for " + label, async () => {
      const controller = controllerFor(html, url);
      await assert.rejects(() => login(controller, manual(), {
        captureDiagnostics() { assert.fail("must not capture identifiers"); },
      }), (error) => {
        assert.ok(error instanceof NeedsLoginError);
        assert.equal(error.code, "needs_login");
        assert.equal(error.status, "needs_login");
        assert.doesNotMatch(error.message, /user@|other@|[a-f0-9]{64}/);
        return true;
      });
      assert.equal(controller.calls.length, 1, "never starts SSO or reuses credentials");
    });
  }

  it("normalizes case only, without substring matching", async () => {
    assert.equal((await getLoginState(controllerFor(marker("USER@EXAMPLE.COM")), manual())).isLoggedIn, true);
  });

  it("requires a literal boolean and fails closed on execution failures", async () => {
    for (const value of ["true", {}, null, undefined]) {
      const controller = { async webExecute() { return value; } };
      assert.equal((await getLoginState(controller, manual())).isLoggedIn, false);
    }
    assert.equal((await getLoginState({ async webExecute() { throw new Error("stale DOM"); } }, manual())).isLoggedIn, false);
  });

  it("does not execute without account binding or on an untrusted root", async () => {
    const controller = { async webExecute() { assert.fail("no unbound execution"); } };
    assert.equal((await getLoginState(controller, { mode: "manual" })).isLoggedIn, false);
    await assert.rejects(() => login(controller, manual(), { rootUrl: "https://example.invalid" }), NeedsLoginError);
  });

  it("redacts navigation exceptions rather than leaking session redirects", async () => {
    await assert.rejects(() => login({
      async webOpen() { throw new Error("https://login.invalid?session=private-token&account=user@example.com"); },
    }, manual()), (error) => {
      assert.ok(error instanceof NeedsLoginError);
      assert.doesNotMatch(error.message, /private-token|user@example|https:/);
      return true;
    });
  });

  it("forbids direct credential-helper fallback", async () => {
    await assert.rejects(() => fillLoginDataAndSend({}, manual()), /forbidden in manual session mode/);
  });
});

describe("manual auth and browser config validation", () => {
  it("keeps credentials as explicit legacy default and sandbox enabled", () => {
    assert.equal(new LoginConfig().mode, "credentials");
    assert.equal(new LoginConfig({ mode: "manual" }).expectedAccountSha256, "");
    assert.equal(new BrowserConfig().noSandbox, false);
    assert.equal(new BrowserConfig({ profile_name: "Profile 0" }).profileName, "Profile 0");
    assert.equal(new BrowserConfig({ no_sandbox: true }).noSandbox, true);
    assert.equal(new LoginConfig({ mode: "manual", expectedAccountSha256: digest.toUpperCase() }).expectedAccountSha256, digest);
  });

  for (const input of [
    { mode: "automatic" }, { mode: 1 }, { username: true }, { password: 1 },
    { mode: "manual", expected_account_sha256: "bad" },
    { mode: "manual", expected_account_sha256: digest, username: identity },
    { mode: "manual", expected_account_sha256: digest, password: "never-submit" },
    [], "manual",
  ]) {
    it("rejects unsafe login configuration " + JSON.stringify(input).replace(identity, "[redacted]"), () => {
      assert.throws(() => new LoginConfig(input));
    });
  }
  for (const input of [
    { arguments: "--no-sandbox" }, { arguments: [1] }, { arguments: [""] },
    { arguments: ["--argument=" + String.fromCharCode(0)] },
    { extensions: "extension" }, { binary_location: 12 }, { use_private_window: "false" },
    { noSandbox: "true" }, { profile_name: "../Default" }, { profile_name: ".." },
    { profile_name: "parent\\Default" }, [], "browser",
  ]) {
    it("rejects malformed browser configuration " + JSON.stringify(input), () => {
      assert.throws(() => new BrowserConfig(input));
    });
  }

  it("loads manual mode and binding from YAML without credentials", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kleinclaw-manual-config-"));
    try {
      const file = path.join(tmp, "config.yaml");
      await fs.writeFile(file, "login:\n  mode: manual\n  expected_account_sha256: " + digest + "\nbrowser:\n  no_sandbox: false\n");
      const config = await loadConfigFile(file);
      assert.ok(config instanceof Config);
      assert.equal(config.login.mode, "manual");
      assert.equal(config.login.username, "");
      assert.equal(config.login.password, "");
      assert.equal(config.login.expectedAccountSha256, digest);
      assert.equal(config.browser.noSandbox, false);
    } finally { await fs.rm(tmp, { recursive: true, force: true }); }
  });
});
