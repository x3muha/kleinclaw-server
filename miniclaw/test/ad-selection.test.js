import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { Config } from "../dist/model/config-model.js";
import { loadSelectedAds } from "../dist/selection.js";

describe("miniclaw ad selection", () => {
  it("expands ad image globs to concrete absolute image files", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "miniclaw-selection-"));
    const adDir = path.join(tmp, "ads", "boxen");
    const configPath = path.join(tmp, "config.yaml");
    const adPath = path.join(adDir, "ad.yaml");

    try {
      await fs.mkdir(adDir, { recursive: true });
      await fs.writeFile(
        configPath,
        [
          "ad_files:",
          "  - ads/**/ad.yaml",
          "categories: {}",
          "",
        ].join("\n"),
      );
      await fs.writeFile(
        adPath,
        [
          "active: true",
          "title: concrete image expansion",
          "description: expands brace image globs before live upload",
          "category: Audio_und_Hifi",
          "price_type: NEGOTIABLE",
          "images:",
          "  - \"boxen_*.{jpg,png}\"",
          "",
        ].join("\n"),
      );
      await fs.writeFile(path.join(adDir, "boxen_b.jpg"), "jpg");
      await fs.writeFile(path.join(adDir, "boxen_a.png"), "png");
      await fs.writeFile(path.join(adDir, "boxen_ignored.txt"), "txt");

      const [loaded] = await loadSelectedAds({
        config: new Config({ ad_files: ["ads/**/ad.yaml"], categories: {} }),
        configPath,
        selector: "all",
      });

      assert.deepEqual(loaded.ad.images, [
        path.join(adDir, "boxen_a.png"),
        path.join(adDir, "boxen_b.jpg"),
      ]);
      assert.equal(loaded.ad.category, "161/172/sonstiges");
    } finally {
      await fs.rm(tmp, { force: true, recursive: true });
    }
  });

  it("lets config categories override built-in category aliases", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "miniclaw-category-"));
    const adPath = path.join(tmp, "ad.yaml");

    try {
      await fs.writeFile(
        adPath,
        [
          "active: true",
          "title: custom category override",
          "description: config categories should override built-ins",
          "category: Audio_und_Hifi",
          "price_type: NEGOTIABLE",
          "",
        ].join("\n"),
      );

      const [loaded] = await loadSelectedAds({
        config: new Config({
          ad_files: ["ad.yaml"],
          categories: { Audio_und_Hifi: "custom/category" },
        }),
        configPath: path.join(tmp, "config.yaml"),
        selector: "all",
      });

      assert.equal(loaded.ad.category, "custom/category");
    } finally {
      await fs.rm(tmp, { force: true, recursive: true });
    }
  });

  it("skips an ad file without required fields instead of failing the run", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "miniclaw-missing-"));
    try {
      await fs.mkdir(path.join(tmp, "ads", "ok"), { recursive: true });
      await fs.mkdir(path.join(tmp, "ads", "broken"), { recursive: true });
      await fs.writeFile(path.join(tmp, "ads", "ok", "ad.yaml"),
        "active: true\nid: 5\ntitle: a complete listing title\ndescription: d\ncategory: Audio_und_Hifi\n");
      await fs.writeFile(path.join(tmp, "ads", "broken", "ad.yaml"), "active: true\nid: 6\ndescription: no title\n");
      const originalError = console.error;
      console.error = () => {};
      let ads;
      try {
        ads = await loadSelectedAds({
          config: new Config({ ad_files: ["ads/**/ad.yaml"], categories: {} }),
          configPath: path.join(tmp, "config.yaml"),
          selector: "all",
          excludeAdsWithId: false,
        });
      } finally {
        console.error = originalError;
      }
      assert.deepEqual(ads.map((entry) => entry.ad.id), [5]);
    } finally {
      await fs.rm(tmp, { force: true, recursive: true });
    }
  });

  it("an unselected over-long ad does not block a numeric-id selection (owner decision 2026-12-13)", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "miniclaw-numeric-"));
    const validDir = path.join(tmp, "ads", "valid");
    const invalidDir = path.join(tmp, "ads", "invalid");

    try {
      await fs.mkdir(validDir, { recursive: true });
      await fs.mkdir(invalidDir, { recursive: true });
      await fs.writeFile(
        path.join(validDir, "ad.yaml"),
        [
          "active: true",
          "id: 123",
          "title: selected numeric listing",
          "description: this one matches the numeric selector",
          "category: Audio_und_Hifi",
          "price_type: NEGOTIABLE",
          "",
        ].join("\n"),
      );
      await fs.writeFile(
        path.join(invalidDir, "ad.yaml"),
        [
          "active: true",
          "id: 999",
          "title: " +
            "this title is intentionally too long for the configured ad set " +
            "validation",
          "description: python validates this before checking numeric ids",
          "category: Audio_und_Hifi",
          "price_type: NEGOTIABLE",
          "",
        ].join("\n"),
      );

      const options = {
        config: new Config({ ad_files: ["ads/**/ad.yaml"], categories: {} }),
        configPath: path.join(tmp, "config.yaml"),
      };
      const selected = await loadSelectedAds({ ...options, selector: "123" });
      assert.deepEqual(selected.map((entry) => entry.ad.id), [123]);

      // Selecting all: the over-long ad is skipped with a warning.
      const warnings = [];
      const originalError = console.error;
      console.error = (line) => warnings.push(String(line));
      let all;
      try {
        all = await loadSelectedAds({ ...options, selector: "all", excludeAdsWithId: false });
      } finally {
        console.error = originalError;
      }
      assert.deepEqual(all.map((entry) => entry.ad.id), [123]);
      assert.ok(warnings.some((line) =>
        /^\[warning\] ads\/invalid\/ad\.yaml: skipped, title length exceeds 65 characters$/.test(line)), warnings.join("\n"));

      // verify keeps failing on the broken ad and names its file.
      await assert.rejects(
        loadSelectedAds({ ...options, selector: "all", excludeAdsWithId: false, invalidAds: "throw" }),
        /ads\/invalid\/ad\.yaml: title length exceeds 65 characters/,
      );
    } finally {
      await fs.rm(tmp, { force: true, recursive: true });
    }
  });
});
