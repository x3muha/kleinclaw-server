// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { JSDOM } from "jsdom";

import { run } from "../dist/cli.js";
import {
  AD_TITLE_PAGE_SCRIPT,
  stripOwnerStatusPrefix,
} from "../dist/download-extractor/download-extractor-page-data.js";
import { captureStderr } from "../test-support/cli-gates-fixture.js";

const TITLE = "APC AP9617 Network Management Card – SmartSlot USV SNMP 10/100 Et";

describe("owner status label in the ad title (live 2026-12-20)", () => {
  it("reads only the heading's own text, not the status span", () => {
    // Exact markup of the owner view.
    const dom = new JSDOM(`<h1 id="viewad-title" class="mb-xsmall text-title2" itemprop="name" data-soldlabel="Verkauft"><span class="text-onSurfaceNonessential">Reserviert •</span>${TITLE}</h1>`, { runScripts: "outside-only" });
    try {
      assert.equal(dom.window.eval(AD_TITLE_PAGE_SCRIPT), TITLE);
    } finally {
      dom.window.close();
    }
  });

  it("returns null without the heading", () => {
    const dom = new JSDOM("<p>x</p>", { runScripts: "outside-only" });
    try {
      assert.equal(dom.window.eval(AD_TITLE_PAGE_SCRIPT), null);
    } finally {
      dom.window.close();
    }
  });

  it("strips known status labels as a fallback, nothing else", () => {
    assert.equal(stripOwnerStatusPrefix(`Reserviert •${TITLE}`), TITLE);
    assert.equal(stripOwnerStatusPrefix(`Gelöscht • ${TITLE}`), TITLE);
    assert.equal(stripOwnerStatusPrefix(`Pausiert • Reserviert • ${TITLE}`), TITLE);
    assert.equal(stripOwnerStatusPrefix("Gira • Rahmen 2fach"), "Gira • Rahmen 2fach");
    assert.equal(stripOwnerStatusPrefix(TITLE), TITLE);
  });
});

async function deleteWorkspace() {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "miniclaw-delete-scope-"));
  const configPath = path.join(tmp, "config.yaml");
  await fs.writeFile(configPath, "ad_files:\n  - ads/**/ad.yaml\ncategories: {}\n");
  await fs.mkdir(path.join(tmp, "ads", "apc"), { recursive: true });
  await fs.writeFile(path.join(tmp, "ads", "apc", "ad.yaml"),
    ["active: false", "id: 3510366091", `title: "Reserviert •${TITLE}"`,
      "description: APC", "category: 161/168", "price: 35", ""].join("\n"));
  return { configPath, tmp };
}

describe("delete by explicit ID (live 2026-12-20)", () => {
  it("deletes an ad that is inactive locally", async () => {
    const { configPath, tmp } = await deleteWorkspace();
    const deleted = [];
    try {
      const output = await captureStderr(() => run([
        "node", "miniclaw", "--allow-live-browser", "--workspace-mode=portable",
        `--config=${configPath}`, "--output=json", "delete", "--ads=3510366091",
      ], {
        createLiveSideEffects: () => ({
          close: async () => {},
          fetchPublishedAds: async () => [{ id: 3510366091, state: "paused" }],
          deleteAd: async ({ ad }) => { deleted.push(ad.id); return true; },
        }),
      }));
      assert.deepEqual(deleted, [3510366091]);
      assert.equal(JSON.parse(output.stdout[0]).status, "succeeded");
    } finally {
      await fs.rm(tmp, { force: true, recursive: true });
    }
  });

  it("fails instead of a no-op when the ID has no local ad file", async () => {
    const { configPath, tmp } = await deleteWorkspace();
    try {
      await assert.rejects(
        captureStderr(() => run([
          "node", "miniclaw", "--allow-live-browser", "--workspace-mode=portable",
          `--config=${configPath}`, "--output=json", "delete", "--ads=1234567890",
        ], {
          createLiveSideEffects: () => ({
            close: async () => {},
            fetchPublishedAds: async () => [],
            deleteAd: async () => assert.fail("must not delete"),
          }),
        })),
        /No local ad file with ID 1234567890/,
      );
    } finally {
      await fs.rm(tmp, { force: true, recursive: true });
    }
  });
});
