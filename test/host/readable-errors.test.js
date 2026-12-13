import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { createKleinanzeigenTools } from "../../dist/tools.js";
import { listKleinanzeigenAds, runKleinanzeigenOperation } from "../../dist/cli.js";
import { describeToolError } from "../../dist/tools-execution.js";
import {
  adRootLabel, describeConfiguredPath, describeFsError,
} from "../../dist/path-labels.js";
import {
  withMockMiniclawScript,
  writeExecutableMockScript,
} from "../../test-support/host/command-runner.js";
import { mockResultLine } from "../../test-support/host/cli-fixtures.js";
import {
  assertJsonOmits,
  SENTINEL_PASSWORD,
} from "../../test-support/host/cli-redaction-test-helpers.js";

async function tool(config, name, params = {}) {
  const found = createKleinanzeigenTools(config).find((entry) => entry.name === name);
  const result = await found.execute("call", params);
  return JSON.parse(result.content[0].text);
}

describe("readable, sanitized error messages", () => {
  it("names paths relative to their config key instead of [redacted-path]", () => {
    const config = {
      workingDirectory: "/srv/kleinzeigen",
      configPath: "/srv/kleinzeigen/config.yaml",
      adRoots: ["/srv/kleinzeigen/listings", "/data/elsewhere/downloaded-ads"],
    };
    assert.equal(describeConfiguredPath("/srv/kleinzeigen/config.yaml", config), "configPath");
    assert.equal(describeConfiguredPath("/srv/kleinzeigen/listings", config), 'adRoots[0] "listings"');
    assert.equal(
      describeConfiguredPath("/data/elsewhere/downloaded-ads/ad_1/ad_1.yaml", config),
      'adRoots[1] "downloaded-ads"/ad_1/ad_1.yaml',
    );
    assert.equal(describeConfiguredPath("/srv/kleinzeigen/.temp/x", config), "workingDirectory/.temp/x");
    assert.equal(describeConfiguredPath("/opt/other/file.txt", config), ".../file.txt");
    assert.equal(
      adRootLabel("/srv/kleinzeigen/listings", 0, config),
      'adRoot "listings" (configured under adRoots[0])',
    );

    const enoent = Object.assign(
      new Error("ENOENT: no such file or directory, realpath '/srv/kleinzeigen/listings'"),
      { code: "ENOENT", syscall: "realpath", path: "/srv/kleinzeigen/listings" },
    );
    assert.equal(
      describeFsError(enoent, config),
      'adRoots[0] "listings" does not exist (ENOENT [realpath])',
    );
    const message = describeToolError(enoent, config);
    assert.match(message, /adRoots\[0\] "listings" does not exist/);
    assert.doesNotMatch(message, /\/srv\/kleinzeigen/);
    assert.doesNotMatch(message, /redacted-path/);
    assert.equal(describeFsError(new Error("plain"), config), null);
  });

  it("skips missing adRoots in list_ads and reports them as warnings", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kleinclaw-missing-root-"));
    try {
      const existing = path.join(tmp, "downloaded-ads");
      await fs.mkdir(path.join(existing, "ad_1_Lamp"), { recursive: true });
      await fs.writeFile(
        path.join(existing, "ad_1_Lamp", "ad_1.yaml"),
        "id: 1\ntitle: Lamp\nactive: true\n",
        "utf8",
      );
      const config = {
        workingDirectory: tmp,
        adRoots: [path.join(tmp, "listings"), existing],
      };
      const payload = await listKleinanzeigenAds(config, {});
      assert.equal(payload.ok, true);
      assert.equal(payload.count, 1);
      assert.equal(payload.ads[0].title, "Lamp");
      assert.equal(payload.skippedAdRoots.length, 1);
      assert.equal(payload.skippedAdRoots[0].index, 0);
      assert.equal(payload.skippedAdRoots[0].reason, "ENOENT");
      assert.match(
        payload.warnings[0],
        /adRoot "listings" \(configured under adRoots\[0\]\) does not exist; skipped/,
      );
      const viaTool = await tool(config, "kleinanzeigen_list_ads");
      assert.equal(viaTool.ok, true);
      assert.equal(viaTool.count, 1);
      assertJsonOmits(viaTool, [tmp]);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("explains which adRoot is missing when a strict operation needs all roots", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kleinclaw-strict-root-"));
    try {
      const configPath = path.join(tmp, "config.yaml");
      await fs.writeFile(configPath, "ad_files: []\n", "utf8");
      const config = { configPath, adRoots: [path.join(tmp, "listings")] };
      const payload = await tool(config, "kleinanzeigen_assign_internal_ids", { confirm: true });
      assert.equal(payload.ok, false);
      assert.match(payload.error, /adRoot "listings" \(configured under adRoots\[0\]\) does not exist/);
      assert.match(payload.outcome.summary, /assign_internal_ids failed: adRoot "listings"/);
      assertJsonOmits(payload, [tmp, "redacted-path"]);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("puts the sanitized failure reason into generic operation failures", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kleinclaw-reason-"));
    try {
      const configPath = path.join(tmp, "config.yaml");
      await fs.writeFile(configPath, "ad_files: []\n", "utf8");
      const diagnosticCli = await writeExecutableMockScript(
        path.join(tmp, "diag.mjs"),
        [
          "#!/usr/bin/env node",
          mockResultLine("download", "failed", {
            counts: { changed: 0, failed: 1, total: 1 },
            diagnostics: [{
              code: "browser_diagnostic",
              severity: "error",
              message: "Ad overview did not load within 30s",
            }],
          }),
          "process.exit(1);",
        ],
      );
      const failed = await runKleinanzeigenOperation(
        "download",
        { confirm: true },
        withMockMiniclawScript(diagnosticCli, { configPath }),
      );
      assert.equal(failed.ok, false);
      assert.match(failed.outcome.summary, /^download failed: browser_diagnostic: Ad overview did not load/);
      assert.equal(failed.error, failed.outcome.summary);

      const crashCli = await writeExecutableMockScript(
        path.join(tmp, "crash.mjs"),
        [
          "#!/usr/bin/env node",
          `console.error(${JSON.stringify(`TypeError: cannot read page in ${tmp}/x`)});`,
          `console.error('password: ${SENTINEL_PASSWORD}');`,
          "process.exit(2);",
        ],
      );
      const crashed = await runKleinanzeigenOperation(
        "download",
        { confirm: true },
        withMockMiniclawScript(crashCli, { configPath }),
      );
      assert.equal(crashed.ok, false);
      assert.match(crashed.outcome.summary, /TypeError: cannot read page/);
      assertJsonOmits(crashed, [tmp, SENTINEL_PASSWORD]);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
