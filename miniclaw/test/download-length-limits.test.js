// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { DownloadAdExtractor } from "../dist/download-extractor.js";
import { runDownloadAdsBatch } from "../dist/download-orchestration.js";
import { adLengthWarnings, toAd } from "../dist/model/ad-model.js";
import { Config } from "../dist/model/config-model.js";
import { loadSelectedAds } from "../dist/selection.js";

const LONG_TITLE = "Alte Anzeige mit einem Titel, der laenger ist als die heute erlaubten 65 Zeichen";

function baseAd(overrides = {}) {
  return {
    title: LONG_TITLE,
    description: "Beschreibung",
    category: "161/176",
    price: 10,
    price_type: "NEGOTIABLE",
    ...overrides,
  };
}

function stubExtractor(downloadDir, title = LONG_TITLE) {
  const extractor = new DownloadAdExtractor({
    config: new Config({ ad_files: ["**/ad_*.yaml"], categories: {} }),
    controller: {
      page: { url: "https://www.kleinanzeigen.de/s-anzeige/x/3510366091-1-2" },
      async webExecute() { return {}; },
      async webText() { return "Beschreibung der alten Anzeige"; },
    },
    downloadDir,
    fetchAnonymousDimensions: async () => null,
  });
  Object.assign(extractor, {
    extractTitleFromAdPage: async () => title,
    extractCategoryFromAdPage: async () => "161/176",
    extractSpecialAttributesFromAdPage: async () => ({}),
    extractPricingInfoFromAdPage: async () => [10, "NEGOTIABLE"],
    extractShippingInfoFromAdPage: async () => ["PICKUP", null, null],
    extractSellDirectlyFromAdPage: async () => false,
    downloadImagesFromAdPage: async () => [],
    extractContactFromAdPage: async () => ({ name: "Test", zipcode: "10115", location: "Berlin" }),
    extractCreationDate: async () => "01.02.2019",
  });
  return extractor;
}

describe("download keeps ads that break publish length limits", () => {
  it("validates strictly by default and leniently on request", () => {
    assert.throws(() => toAd(baseAd()), /title length exceeds 65 characters/);
    const ad = toAd(baseAd(), undefined, { enforceLengthLimits: false });
    assert.equal(ad.title, LONG_TITLE);
    assert.throws(
      () => toAd(baseAd({ title: "kurz" })),
      /title length must be at least 10 characters/,
    );
    assert.equal(toAd(baseAd({ title: "kurz" }), undefined, { enforceLengthLimits: false }).title, "kurz");
    // Other validation stays active even in lenient mode.
    assert.throws(
      () => toAd(baseAd({ description: null }), undefined, { enforceLengthLimits: false }),
      /description is required/,
    );
  });

  it("describes violated limits as warnings", () => {
    assert.deepEqual(adLengthWarnings(baseAd()), [
      `title has ${LONG_TITLE.length} chars; publishing/update would require <= 65`,
    ]);
    assert.deepEqual(adLengthWarnings(baseAd({ title: "Ein normaler Titel" })), []);
    assert.match(
      adLengthWarnings(baseAd({ title: "Ein normaler Titel", description: "x".repeat(4001) }))[0],
      /description has 4001 chars/,
    );
  });

  it("saves a downloaded ad with a long title and returns a warning", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "miniclaw-long-title-"));
    try {
      const result = await stubExtractor(tmp).downloadAd(3510366091, { active: true });
      assert.deepEqual(result.warnings, [
        `title has ${LONG_TITLE.length} chars; publishing/update would require <= 65`,
      ]);
      const entries = await fs.readdir(tmp);
      assert.equal(entries.filter((name) => name.startsWith(".tmp-")).length, 0);
      const folder = entries.find((name) => name.startsWith("ad_3510366091"));
      assert.ok(folder, `saved folder missing in ${entries.join(",")}`);
      const files = await fs.readdir(path.join(tmp, folder));
      const yaml = await fs.readFile(path.join(tmp, folder, files.find((name) => name.endsWith(".yaml"))), "utf8");
      assert.match(yaml, /Alte Anzeige mit einem Titel/);
      assert.match(yaml, /content_hash: [0-9a-f]{64}/);
    } finally {
      await fs.rm(tmp, { force: true, recursive: true });
    }
  });

  it("returns no warnings for a regular title", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "miniclaw-short-title-"));
    try {
      const result = await stubExtractor(tmp, "Ein ganz normaler Titel").downloadAd(1234567, {});
      assert.deepEqual(result.warnings, []);
    } finally {
      await fs.rm(tmp, { force: true, recursive: true });
    }
  });

  it("reports hook warnings on the done event without failing the item", async () => {
    const events = [];
    const result = await runDownloadAdsBatch({
      selector: "3510366091,22222",
      downloadDir: "/tmp/unused",
      onProgress: (event) => events.push(event),
      extractOwnAdsUrls: () => [],
      navigateToAdPage: () => true,
      downloadAd: ({ adId }) => (adId === 3510366091 ? { warnings: ["title has 80 chars; publishing/update would require <= 65"] } : undefined),
    });
    assert.equal(result.downloaded, 2);
    const done = events.filter((event) => event.type === "item" && event.status === "done");
    assert.deepEqual(done.map((event) => [event.id, event.warnings]), [
      [3510366091, ["title has 80 chars; publishing/update would require <= 65"]],
      [22222, undefined],
    ]);
    assert.deepEqual(result.events[0].warnings, ["title has 80 chars; publishing/update would require <= 65"]);
    assert.deepEqual(
      events.find((event) => event.type === "phase" && event.phase === "items").ids,
      [3510366091, 22222],
    );
  });

  it("lets download bookkeeping load saved long-title ads while publish loading stays strict", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "miniclaw-long-saved-"));
    try {
      const adDir = path.join(tmp, "downloaded-ads", "ad_3510366091_alt");
      await fs.mkdir(adDir, { recursive: true });
      await fs.writeFile(path.join(adDir, "x.jpg"), "jpg", "utf8");
      await fs.writeFile(path.join(adDir, "ad_3510366091.yaml"), [
        "active: true",
        "id: 3510366091",
        `title: ${LONG_TITLE}`,
        "description: alt",
        "category: 161/176",
        "price_type: NEGOTIABLE",
        "images: [x.jpg]",
        "",
      ].join("\n"), "utf8");
      const options = {
        config: new Config({ ad_files: ["downloaded-ads/**/ad_*.yaml"], categories: {} }),
        configPath: path.join(tmp, "config.yaml"),
        selector: "all",
        ignoreInactive: false,
        excludeAdsWithId: false,
      };
      // Publish loading never selects it: verify fails, operations skip it.
      await assert.rejects(loadSelectedAds({ ...options, invalidAds: "throw" }), /title length exceeds 65 characters/);
      const originalError = console.error;
      console.error = () => {};
      try {
        assert.deepEqual(await loadSelectedAds(options), []);
      } finally {
        console.error = originalError;
      }
      const ads = await loadSelectedAds({ ...options, enforceLengthLimits: false });
      assert.deepEqual(ads.map((entry) => entry.ad.id), [3510366091]);
    } finally {
      await fs.rm(tmp, { force: true, recursive: true });
    }
  });
});
