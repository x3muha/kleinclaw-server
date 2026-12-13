import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { getKleinanzeigenBrowserStatus } from "../../dist/cli.js";
import {
  probeBrowserConnection,
  resolveBrowserConnectionMode,
} from "../../dist/browser-settings.js";
import { withCommandRunner } from "../../test-support/host/command-runner.js";
import {
  assertJsonOmits,
  SENTINEL_PASSWORD,
  SENTINEL_PROFILE_DIR,
  SENTINEL_PROFILE_NAME,
} from "../../test-support/host/cli-redaction-test-helpers.js";

async function withBrowserConfig(argumentsList, fn) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kleinclaw-attach-"));
  const configPath = path.join(tmp, "config.yaml");
  await fs.writeFile(configPath, [
    "login:",
    "  username: hidden@example.invalid",
    `  password: ${SENTINEL_PASSWORD}`,
    "browser:",
    "  arguments:",
    ...argumentsList.map((entry) => `    - ${entry}`),
    "  binary_location: \"\"",
    "  extensions: []",
    "  use_private_window: false",
    `  user_data_dir: "/home/someone/${SENTINEL_PROFILE_DIR}"`,
    `  profile_name: "${SENTINEL_PROFILE_NAME}"`,
  ].join("\n"), "utf8");
  try {
    return await fn({ tmp, configPath });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

describe("browser status attach mode", () => {
  it("detects attach mode from --remote-debugging-port like miniclaw", () => {
    assert.deepEqual(resolveBrowserConnectionMode({ arguments: [] }), { mode: "launch" });
    assert.deepEqual(
      resolveBrowserConnectionMode({ arguments: ["--remote-debugging-port=0"] }),
      { mode: "launch" },
    );
    assert.deepEqual(
      resolveBrowserConnectionMode({
        arguments: ["--remote-debugging-host=127.0.0.1", "--remote-debugging-port=9222"],
      }),
      { mode: "attach", host: "127.0.0.1", port: 9222 },
    );
    assert.match(
      resolveBrowserConnectionMode({ arguments: ["--remote-debugging-port=abc"] }).error,
      /invalid --remote-debugging-port/,
    );
    assert.match(
      resolveBrowserConnectionMode({
        arguments: ["--remote-debugging-host=10.0.0.5", "--remote-debugging-port=9222"],
      }).error,
      /loopback/,
    );
  });

  it("reports a reachable running browser and marks profile fields not applicable", async () => {
    await withBrowserConfig(
      ["--remote-debugging-host=127.0.0.1", "--remote-debugging-port=9222"],
      async ({ tmp, configPath }) => {
        const probes = [];
        const status = await getKleinanzeigenBrowserStatus(withCommandRunner({
          configPath,
          workingDirectory: tmp,
          workspaceMode: "portable",
          cdpProbe: async (url, options) => {
            probes.push({ url, options });
            return {
              ok: true,
              data: {
                Browser: "Chrome/131.0.6778.85",
                "Protocol-Version": "1.3",
                webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/secret-id",
              },
            };
          },
        }));
        assert.deepEqual(probes.map((entry) => entry.url), ["http://127.0.0.1:9222/json/version"]);
        assert.equal(status.browser.connection.mode, "attach");
        assert.equal(status.browser.connection.reachable, true);
        assert.equal(status.browser.connection.port, 9222);
        assert.equal(status.browser.connection.browserVersion, "Chrome/131.0.6778.85");
        assert.equal(
          status.browser.connection.message,
          "connected to running browser on port 9222 (Chrome/131.0.6778.85)",
        );
        assert.equal(status.browser.effective.mode, "attach");
        assert.match(status.browser.effective.userDataDir, /not applicable/);
        assert.match(status.browser.effective.profileName, /not applicable/);
        assert.match(status.browser.effective.binaryLocation, /not applicable/);
        assert.doesNotMatch(JSON.stringify(status), /browser-profile/);
        assert.match(status.browser.notes[0], /attach mode/);
        assertJsonOmits(status, [
          "secret-id", "webSocketDebuggerUrl", SENTINEL_PASSWORD,
          SENTINEL_PROFILE_DIR, SENTINEL_PROFILE_NAME, "hidden@example",
        ]);
      },
    );
  });

  it("reports an unreachable debugging port with a fix hint", async () => {
    await withBrowserConfig(["--remote-debugging-port=9333"], async ({ tmp, configPath }) => {
      const status = await getKleinanzeigenBrowserStatus(withCommandRunner({
        configPath,
        workingDirectory: tmp,
        cdpProbe: async () => ({ ok: false, error: "ECONNREFUSED" }),
      }));
      assert.equal(status.browser.connection.reachable, false);
      assert.match(
        status.browser.connection.message,
        /not reachable: no browser answers on 127\.0\.0\.1:9333 \(ECONNREFUSED\)/,
      );
      assert.equal(status.browser.effective.browser, null);
      assert.match(status.browser.effective.userDataDir, /not applicable/);
    });
  });

  it("does not probe in launch mode or for misconfigured attach arguments", async () => {
    let probed = 0;
    const probe = async () => {
      probed += 1;
      return { ok: true, data: {} };
    };
    const launch = await probeBrowserConnection({ arguments: ["--no-sandbox"] }, { probe });
    assert.equal(launch.mode, "launch");
    const invalid = await probeBrowserConnection(
      { arguments: ["--remote-debugging-host=192.168.1.2", "--remote-debugging-port=9222"] },
      { probe },
    );
    assert.equal(invalid.reachable, false);
    assert.match(invalid.message, /misconfigured/);
    const throwing = await probeBrowserConnection(
      { arguments: ["--remote-debugging-port=9444"] },
      { probe: async () => { throw new Error("boom"); } },
    );
    assert.equal(throwing.reachable, false);
    assert.equal(probed, 0);
  });
});
