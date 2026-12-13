// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { run } from "../dist/cli.js";
import { captureStderr } from "../test-support/cli-gates-fixture.js";

// Live 2026-12-13: a 77-char title (downloaded, inactive) stopped
// `extend --ads=all` before anything ran. Extend/delete never submit ad
// content, so title/description limits must not affect them.
const LONG_TITLE = "Reserviert •APC AP9617 Network Management Card – SmartSlot USV SNMP 10/100 Et";

async function workspace() {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "miniclaw-extend-length-"));
  const configPath = path.join(tmp, "config.yaml");
  await fs.writeFile(configPath, "ad_files:\n  - ads/**/ad.yaml\ncategories: {}\n");
  const write = async (dir, lines) => {
    await fs.mkdir(path.join(tmp, "ads", dir), { recursive: true });
    await fs.writeFile(path.join(tmp, "ads", dir, "ad.yaml"), lines.join("\n") + "\n");
  };
  await write("apc", ["active: true", "id: 3510366091", `title: "${LONG_TITLE}"`,
    "description: APC Karte", "category: 161/168", "price: 35"]);
  await write("gira", ["active: true", "id: 3597807144", "title: Gira KNX Dimmaktor 4fach",
    "description: Gira", "category: 161/168", "price: 120"]);
  return { configPath, tmp };
}

async function runCommand(command, extraArgs, sideEffects) {
  const { configPath, tmp } = await workspace();
  try {
    return await captureStderr(() => run([
      "node", "miniclaw", "--allow-live-browser", "--workspace-mode=portable",
      `--config=${configPath}`, "--output=json", command, ...extraArgs,
    ], { createLiveSideEffects: () => ({ close: async () => {}, ...sideEffects }) }));
  } finally {
    await fs.rm(tmp, { force: true, recursive: true });
  }
}

describe("extend/delete ignore title length limits (live 2026-12-13)", () => {
  it("extend --ads=all runs despite a long-title ad", async () => {
    const output = await runCommand("extend", ["--ads=all"], {
      fetchPublishedAds: async () => [
        { id: 3510366091, state: "active", endDate: "11.02.2027" },
        { id: 3597807144, state: "active", endDate: "11.02.2027" },
      ],
      extendAd: async () => assert.fail("nothing is due"),
    });
    assert.equal(output.result, 0, output.stderr?.join?.("\n"));
    const summary = JSON.parse(output.stdout[0]);
    assert.equal(summary.command, "extend");
    assert.notEqual(summary.status, "failed");
    assert.doesNotMatch(JSON.stringify(output), /title length exceeds/);
  });

  it("publish skips the long-title ad with a warning and never submits it", async () => {
    const published = [];
    const output = await runCommand("publish", ["--ads=all"], {
      fetchPublishedAds: async () => [],
      publishAd: async ({ ad }) => { published.push(ad.id); },
    });
    assert.ok(!published.includes(3510366091), "long-title ad must never be submitted");
    assert.deepEqual(published, [3597807144]);
    assert.match(JSON.stringify(output), /apc\/ad\.yaml: skipped, title length exceeds 65 characters/);
  });
});
