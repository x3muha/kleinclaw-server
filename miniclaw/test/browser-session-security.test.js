import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { describe, it } from "node:test";
import { BrowserConfig } from "../dist/model/browser-login-config.js";
import { buildBrowserSessionPlan } from "../dist/browser/browser-session-plan.js";
import { remoteDebuggingHostFromArguments, remoteDebuggingPortFromArguments } from "../dist/browser/browser-arguments.js";
import { createBrowserSession } from "../dist/browser-session.js";
import { fetchJson } from "../dist/browser/cdp-client.js";
import { connectCdpBrowser, CdpContext, launchCdpBrowser } from "../dist/browser/cdp-browser.js";

const connectPlan = () => buildBrowserSessionPlan(new BrowserConfig({
  binary_location: "/deliberately/missing/chromium",
  arguments: ["--remote-debugging-port=9222"],
}));

function fakeDriver({ pages = [{}], failNewPage = false, failClose = false } = {}) {
  const calls = [];
  const owned = { async close() { calls.push("owned-close"); if (failClose) throw new Error("close failed"); } };
  const context = {
    pages() { assert.fail("must not inspect existing tabs"); },
    async newPage() { calls.push("new-page"); if (failNewPage) throw new Error("new-page failed"); return owned; },
    async close() { calls.push("context-close"); },
  };
  const browser = {
    contexts: () => [context],
    async close() { calls.push("browser-close"); },
    async disconnect() { calls.push("disconnect"); },
  };
  const driver = {
    async connectCdpBrowser(endpoint) { calls.push(endpoint); return browser; },
    async launchBrowser() { calls.push("launch"); return context; },
  };
  return { calls, owned, browser, context, driver, pages };
}

describe("browser session security", () => {
  it("connects without resolving or checking any local executable", () => {
    const plan = connectPlan();
    assert.equal(plan.mode, "connect");
    assert.equal(plan.browserExecutablePath, "");
    assert.equal(plan.preferencesFile, null);
    assert.equal(plan.sandbox, true);
  });

  it("always owns a fresh tab and never closes the connected browser", async () => {
    const fake = fakeDriver();
    const session = await createBrowserSession(connectPlan(), { allowLiveBrowser: true, driver: fake.driver });
    assert.equal(session.page, fake.owned);
    await session.close();
    await session.close();
    assert.deepEqual(fake.calls, ["http://127.0.0.1:9222", "new-page", "owned-close", "disconnect"]);
  });

  it("disconnects after tab creation failure without closing external state", async () => {
    const fake = fakeDriver({ failNewPage: true });
    await assert.rejects(() => createBrowserSession(connectPlan(), { allowLiveBrowser: true, driver: fake.driver }), /new-page failed/);
    assert.deepEqual(fake.calls, ["http://127.0.0.1:9222", "new-page", "disconnect"]);
  });

  it("disconnects even if owned tab close fails", async () => {
    const fake = fakeDriver({ failClose: true });
    const session = await createBrowserSession(connectPlan(), { allowLiveBrowser: true, driver: fake.driver });
    await assert.rejects(() => session.close(), /close failed/);
    assert.equal(fake.calls.at(-1), "disconnect");
    assert.ok(!fake.calls.includes("browser-close"));
  });

  it("cleans up a launched context after newPage failure", async () => {
    const fake = fakeDriver({ failNewPage: true });
    const plan = { ...connectPlan(), mode: "launch", remotePort: null };
    await assert.rejects(() => createBrowserSession(plan, { allowLiveBrowser: true, driver: fake.driver }), /new-page failed/);
    assert.deepEqual(fake.calls, ["launch", "new-page", "context-close"]);
  });

  it("validates raw plans before calling the driver", async () => {
    for (const patch of [{ mode: "invalid" }, { remoteHost: "8.8.8.8" }, { remoteHost: "example.com" }, { remotePort: 65536 }, { remotePort: 0 }, { remotePort: null }]) {
      const fake = fakeDriver();
      await assert.rejects(() => createBrowserSession({ ...connectPlan(), ...patch }, { allowLiveBrowser: true, driver: fake.driver }));
      assert.deepEqual(fake.calls, []);
    }
  });

  it("formats IPv6 loopback as a valid endpoint", async () => {
    const fake = fakeDriver();
    const session = await createBrowserSession({ ...connectPlan(), remoteHost: "::1" }, { allowLiveBrowser: true, driver: fake.driver });
    assert.equal(fake.calls[0], "http://[::1]:9222");
    await session.close();
  });

  it("disconnect disposes clients without closing page targets", async () => {
    const calls = [];
    const context = new CdpContext("http://127.0.0.1:1", 1, null, [{
      async dispose() { calls.push("dispose"); },
      async close() { assert.fail("external target must not close"); },
    }]);
    await context.disconnect();
    assert.deepEqual(calls, ["dispose"]);
    assert.deepEqual(context.pages(), []);
  });

  it("CDP attach does not enumerate or enable existing tabs", async () => {
    const original = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url) => {
      calls.push(String(url));
      return { ok: true, async json() { return { Browser: "fake" }; } };
    };
    try {
      const browser = await connectCdpBrowser("http://127.0.0.1:9222");
      assert.deepEqual(browser.contexts()[0].pages(), []);
      await browser.disconnect();
      assert.deepEqual(calls, ["http://127.0.0.1:9222/json/version"]);
    } finally { globalThis.fetch = original; }
  });

  it("refuses HTTP redirects at the CDP fetch boundary", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async (_url, options) => {
      assert.equal(options.redirect, "error");
      return { ok: true, async json() { return {}; } };
    };
    try { await fetchJson("http://127.0.0.1:9222/json/version"); }
    finally { globalThis.fetch = original; }
  });

  it("rejects foreign page sockets and closes only the newly created target", async () => {
    const original = globalThis.fetch;
    try {
      for (const socket of ["ws://evil.invalid:9222/page", "ws://127.0.0.1:9999/page", "wss://127.0.0.1:9222/page", "ws://name:secret@127.0.0.1:9222/page"]) {
        const calls = [];
        globalThis.fetch = async (url) => {
          calls.push(String(url));
          return { ok: true, async json() { return { id: "owned", webSocketDebuggerUrl: socket }; } };
        };
        const context = new CdpContext("http://127.0.0.1:9222", 100);
        await assert.rejects(() => context.newPage());
        assert.deepEqual(calls, ["http://127.0.0.1:9222/json/new?about%3Ablank", "http://127.0.0.1:9222/json/close/owned"]);
        assert.deepEqual(context.pages(), []);
      }
    } finally { globalThis.fetch = original; }
  });

  it("uses and removes an isolated temporary launch profile with a fake executable", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kleinclaw-fake-browser-"));
    const original = globalThis.fetch;
    let context;
    try {
      const fake = path.join(tmp, "fake-browser");
      const argsFile = path.join(tmp, "args");
      await fs.writeFile(fake, '#!/bin/sh\nprintf "%s\\n" "$@" > "$KLEINCLAW_FAKE_ARGS.tmp"\nmv "$KLEINCLAW_FAKE_ARGS.tmp" "$KLEINCLAW_FAKE_ARGS"\n', { mode: 0o700 });
      globalThis.fetch = async (url) => ({
        ok: true,
        async json() {
          return String(url).endsWith("/json/list") ? [] : { webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/browser/fake" };
        },
      });
      const plan = buildBrowserSessionPlan(new BrowserConfig({ binary_location: fake }));
      plan.environment.KLEINCLAW_FAKE_ARGS = argsFile;
      context = await launchCdpBrowser(plan, { timeoutMs: 100 });
      // The fake process may write shortly after the mocked endpoint is ready.
      let args;
      for (let attempt = 0; attempt < 200; attempt++) {
        try { args = await fs.readFile(argsFile, "utf8"); if (args.includes("--user-data-dir=")) break; }
        catch { await new Promise((resolve) => setTimeout(resolve, 10)); }
      }
      assert.ok(args);
      const profile = args.split("\n").find((arg) => arg.startsWith("--user-data-dir=")).slice("--user-data-dir=".length);
      assert.match(path.basename(profile), /^miniclaw-browser-/);
      assert.notEqual(profile, os.homedir());
      await fs.stat(profile);
      await context.browser().close();
      context = null;
      await assert.rejects(() => fs.stat(profile), /ENOENT/);
    } finally {
      await context?.browser().close().catch(() => undefined);
      globalThis.fetch = original;
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("rejects arbitrary public or credential-bearing CDP endpoints before fetch", async () => {
    for (const endpoint of ["http://example.com:9222", "http://8.8.8.8:9222", "https://127.0.0.1:9222", "http://user:pass@127.0.0.1:9222", "http://127.0.0.1:9222/path", "http://127.0.0.1:9222?token=secret"]) {
      await assert.rejects(() => connectCdpBrowser(endpoint, { timeoutMs: 1 }));
    }
  });
});

describe("browser argument validation", () => {
  for (const value of ["abc", "-1", "+1", "65536", "1e3", "1=2", "", "999999999999999999999"])
    it("rejects invalid CDP port " + JSON.stringify(value), () => assert.throws(() => remoteDebuggingPortFromArguments(["--remote-debugging-port=" + value])));
  it("accepts bounded ports and launch sentinel zero", () => {
    assert.equal(remoteDebuggingPortFromArguments(["--remote-debugging-port=65535"]), 65535);
    assert.equal(remoteDebuggingPortFromArguments(["--remote-debugging-port=0"]), null);
    assert.equal(remoteDebuggingPortFromArguments([]), null);
  });
  it("rejects duplicate or split debugging flags", () => {
    for (const args of [["--remote-debugging-port", "9222"], ["--remote-debugging-port=1", "--remote-debugging-port=2"]])
      assert.throws(() => remoteDebuggingPortFromArguments(args));
    assert.throws(() => remoteDebuggingHostFromArguments(["--remote-debugging-host=localhost", "--remote-debugging-host=8.8.8.8"]));
  });
  it("rejects non-loopback hosts without DNS or permissive private-IP fallback", () => {
    for (const host of ["0.0.0.0", "example.com", "192.168.1.1", "localhost.evil.invalid", "127.0.0.1@evil.invalid", ""])
      assert.throws(() => remoteDebuggingHostFromArguments(["--remote-debugging-host=" + host]));
  });
  it("defaults sandbox on and warns for deliberate isolated opt-in", () => {
    const planFor = (options) => buildBrowserSessionPlan(new BrowserConfig({ binary_location: process.execPath, ...options }));
    assert.equal(planFor({}).sandbox, true);
    const plan = planFor({ noSandbox: true });
    assert.equal(plan.sandbox, false);
    assert.ok(plan.browserArgs.includes("--no-sandbox"));
    assert.match(plan.warnings.join(" "), /WARNING.*sandbox.*disabled.*isolated/i);
    assert.equal(planFor({ arguments: ["--no-sandbox"] }).sandbox, false);
    assert.throws(() => planFor({ arguments: ["--no-sandbox=true"] }), /explicit/);
    assert.throws(() => planFor({ arguments: ["--disable-setuid-sandbox"] }), /explicit/);
    assert.throws(() => planFor({ arguments: ["--disable-seccomp-filter-sandbox"] }), /explicit/);
    assert.throws(() => planFor({ arguments: ["--disable-gpu-sandbox"] }), /explicit/);
    assert.equal(planFor({ arguments: ["--remote-debugging-port=0"] }).browserArgs.some((arg) => arg.startsWith("--remote-debugging-port=")), false);
  });
});
