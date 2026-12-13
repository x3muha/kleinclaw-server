// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { run } from "../dist/cli.js";
import { DownloadAdExtractor } from "../dist/download-extractor.js";
import { findStaleDownloadFolders } from "../dist/progress.js";
import {
  captureStderr,
  createListingWorkspace,
} from "../test-support/cli-gates-fixture.js";

const C = 3591271785;
const D = 3600000001;

async function readEvents(filePath) {
  const text = await fs.readFile(filePath, "utf8");
  return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function stubDownload(config, downloadDir, adId) {
  const extractor = new DownloadAdExtractor({
    config,
    controller: {
      page: { url: `https://www.kleinanzeigen.de/s-anzeige/x/${adId}-1-2` },
      async webExecute() { return {}; },
      async webText() { return "Beschreibung"; },
    },
    downloadDir,
    fetchAnonymousDimensions: async () => null,
  });
  Object.assign(extractor, {
    extractTitleFromAdPage: async () => `Anzeige Nummer ${adId}`,
    extractCategoryFromAdPage: async () => "161/176",
    extractSpecialAttributesFromAdPage: async () => ({}),
    extractPricingInfoFromAdPage: async () => [10, "NEGOTIABLE"],
    extractShippingInfoFromAdPage: async () => ["PICKUP", null, null],
    extractSellDirectlyFromAdPage: async () => false,
    downloadImagesFromAdPage: async () => [],
    extractContactFromAdPage: async () => ({ name: "Test", zipcode: "10115", location: "Berlin" }),
    extractCreationDate: async () => "01.02.2020",
  });
  return extractor.downloadAd(adId, { active: true });
}

describe("leftover staging folders of an interrupted download", () => {
  it("are found with the downloader's own .tmp-/.bak- names", async () => {
    const { tmp } = await createListingWorkspace();
    const dir = path.join(tmp, "downloaded-ads");
    try {
      await fs.mkdir(path.join(dir, `.tmp-ad_${C}`, "sub"), { recursive: true });
      await fs.mkdir(path.join(dir, `.bak-ad_${D}`), { recursive: true });
      await fs.mkdir(path.join(dir, `ad_${C}_Titel`), { recursive: true });
      assert.deepEqual(findStaleDownloadFolders(dir), [
        { id: D, kind: "backup", name: `.bak-ad_${D}` },
        { id: C, kind: "staging", name: `.tmp-ad_${C}` },
      ]);
    } finally {
      await fs.rm(tmp, { force: true, recursive: true });
    }
  });

  it("are reported before the browser starts, even if they vanish during attach", async () => {
    const { configPath, tmp } = await createListingWorkspace();
    const progressFile = path.join(tmp, "progress.ndjson");
    const downloadDir = path.join(tmp, "downloaded-ads");
    const staging = path.join(downloadDir, `.tmp-ad_${C}`);
    try {
      await fs.mkdir(staging, { recursive: true });
      await fs.writeFile(path.join(staging, "ad_1.jpg"), "partial", "utf8");
      const { result } = await captureStderr(() => run([
        "node", "miniclaw",
        "--allow-live-browser",
        "--workspace-mode=portable",
        `--config=${configPath}`,
        `--progress-file=${progressFile}`,
        "--output=json",
        "download",
        `--ads=${C},${D}`,
      ], {
        createLiveSideEffects: async ({ config }) => {
          // A previous run still shutting down removes its staging folder
          // while this run attaches to the browser.
          await fs.rm(staging, { recursive: true, force: true });
          return {
            close: async () => {},
            fetchPublishedAds: async () => [],
            extractOwnAdsUrls: async () => [],
            navigateToAdPage: async () => true,
            downloadAd: ({ adId, downloadDir: dir }) => stubDownload(config, dir, adId),
          };
        },
      }));
      assert.equal(result, 0);
      const events = await readEvents(progressFile);
      const warningIndex = events.findIndex((event) => event.type === "warning" && event.kind === "stale_staging");
      const browserIndex = events.findIndex((event) => event.type === "phase" && event.phase === "browser");
      assert.ok(warningIndex >= 0, "stale_staging warning missing");
      assert.ok(warningIndex < browserIndex, "stale scan must run before the browser phase");
      assert.deepEqual(events[warningIndex].entries, [{ id: C, kind: "staging", name: `.tmp-ad_${C}` }]);
      assert.equal(events.filter((event) => event.kind === "stale_staging").length, 1);
      assert.ok(events.some((event) => event.type === "item" && event.id === C && event.status === "done"));
      // The staging folder of this run was promoted; no leftovers remain.
      assert.deepEqual(findStaleDownloadFolders(downloadDir), []);
      assert.ok((await fs.readdir(downloadDir)).some((name) => name.startsWith(`ad_${C}`)));
    } finally {
      await fs.rm(tmp, { force: true, recursive: true });
    }
  });

  it("replaces a leftover staging folder when the same ad is downloaded again", async () => {
    const { configPath, tmp } = await createListingWorkspace();
    const progressFile = path.join(tmp, "progress.ndjson");
    const downloadDir = path.join(tmp, "downloaded-ads");
    try {
      await fs.mkdir(path.join(downloadDir, `.tmp-ad_${C}`), { recursive: true });
      await fs.writeFile(path.join(downloadDir, `.tmp-ad_${C}`, "stale.jpg"), "old", "utf8");
      const { result } = await captureStderr(() => run([
        "node", "miniclaw",
        "--allow-live-browser",
        "--workspace-mode=portable",
        `--config=${configPath}`,
        `--progress-file=${progressFile}`,
        "--output=json",
        "download",
        `--ads=${C}`,
      ], {
        createLiveSideEffects: async ({ config }) => ({
          close: async () => {},
          fetchPublishedAds: async () => [],
          extractOwnAdsUrls: async () => [],
          navigateToAdPage: async () => true,
          downloadAd: ({ adId, downloadDir: dir }) => stubDownload(config, dir, adId),
        }),
      }));
      assert.equal(result, 0);
      const events = await readEvents(progressFile);
      assert.deepEqual(
        events.find((event) => event.kind === "stale_staging").entries.map((entry) => entry.id),
        [C],
      );
      assert.deepEqual(findStaleDownloadFolders(downloadDir), []);
      const folder = (await fs.readdir(downloadDir)).find((name) => name.startsWith(`ad_${C}`));
      assert.ok(!(await fs.readdir(path.join(downloadDir, folder))).includes("stale.jpg"));
    } finally {
      await fs.rm(tmp, { force: true, recursive: true });
    }
  });
});
