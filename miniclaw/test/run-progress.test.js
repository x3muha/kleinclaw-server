import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { run } from "../dist/cli.js";
import { runDownloadAdsBatch } from "../dist/download-orchestration.js";
import {
  createProgressReporter,
  findStaleDownloadFolders,
  shortReason,
} from "../dist/progress.js";
import {
  captureStderr,
  createListingWorkspace,
} from "../test-support/cli-gates-fixture.js";

async function readEvents(filePath) {
  const text = await fs.readFile(filePath, "utf8");
  return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

const adUrl = (id) => `https://www.kleinanzeigen.de/s-anzeige/item/${id}-1-2`;

describe("miniclaw run progress", () => {
  it("reports per-ad started/done/failed/skipped events with reasons and durations", async () => {
    const events = [];
    let clock = 1000;
    const result = await runDownloadAdsBatch({
      selector: "all",
      downloadDir: "/tmp/unused",
      now: () => (clock += 250),
      onProgress: (event) => events.push(event),
      extractOwnAdsUrls: () => [adUrl(11111), adUrl(22222), adUrl(33333), "https://x/no-id"],
      navigateToAdPage: ({ adId }) => adId !== 33333,
      downloadAd: ({ adId }) => {
        if (adId === 22222) {
          throw new Error("image download failed for /home/user/.secret/img.jpg password=hunter2");
        }
      },
    });

    assert.equal(result.downloaded, 1);
    assert.deepEqual(
      events.filter((event) => event.type === "phase").map((event) => [event.phase, event.total]),
      [["overview", undefined], ["items", 4]],
    );
    const items = events.filter((event) => event.type === "item");
    assert.deepEqual(
      items.map((event) => [event.id, event.status]),
      [
        [11111, "started"], [11111, "done"],
        [22222, "started"], [22222, "failed"],
        [33333, "started"], [33333, "skipped"],
        [null, "skipped"],
      ],
    );
    const failed = items.find((event) => event.status === "failed");
    assert.match(failed.reason, /image download failed/);
    assert.doesNotMatch(failed.reason, /\.secret|hunter2/);
    assert.ok(failed.durationMs > 0);
    assert.equal(items.find((event) => event.id === 11111 && event.status === "done").durationMs, 250);
    assert.equal(result.events.find((event) => event.adId === 22222).reason, failed.reason);
  });

  it("keeps the batch outcome when the progress hook throws", async () => {
    const result = await runDownloadAdsBatch({
      selector: "11111",
      downloadDir: "/tmp/unused",
      onProgress: () => {
        throw new Error("progress sink broken");
      },
      extractOwnAdsUrls: () => [],
      navigateToAdPage: () => true,
      downloadAd: () => {},
    });
    assert.equal(result.downloaded, 1);
  });

  it("sanitizes reasons and never fails on an unwritable progress file", () => {
    assert.equal(shortReason(new Error("token: abc123 at /var/lib/x/y")), "token=[redacted] at [path]");
    assert.ok(shortReason("x".repeat(1000)).length <= 240);
    const reporter = createProgressReporter("/nonexistent-dir/for/sure/progress.ndjson", { stderr: false });
    assert.doesNotThrow(() => reporter.emit({ type: "phase", phase: "items" }));
  });

  it("finds leftover staging and backup folders without touching them", async () => {
    const { tmp } = await createListingWorkspace();
    const dir = path.join(tmp, "downloaded-ads");
    try {
      await fs.mkdir(path.join(dir, ".tmp-ad_3116785799"), { recursive: true });
      await fs.mkdir(path.join(dir, ".bak-ad_3162080573"), { recursive: true });
      await fs.mkdir(path.join(dir, "ad_1234567_Lamp"), { recursive: true });
      await fs.writeFile(path.join(dir, ".tmp-file"), "not a dir", "utf8");
      assert.deepEqual(findStaleDownloadFolders(dir), [
        { id: 3162080573, kind: "backup", name: ".bak-ad_3162080573" },
        { id: 3116785799, kind: "staging", name: ".tmp-ad_3116785799" },
      ]);
      assert.deepEqual(findStaleDownloadFolders(path.join(tmp, "missing")), []);
      assert.ok(await fs.stat(path.join(dir, ".tmp-ad_3116785799")));
    } finally {
      await fs.rm(tmp, { force: true, recursive: true });
    }
  });

  it("writes a progress file for a live download, including stale folders", async () => {
    const { configPath, tmp } = await createListingWorkspace();
    const progressFile = path.join(tmp, "progress.ndjson");
    const downloadDir = path.join(tmp, "downloaded-ads");
    try {
      await fs.mkdir(path.join(downloadDir, ".tmp-ad_11111"), { recursive: true });
      await fs.mkdir(path.join(downloadDir, ".bak-ad_99999"), { recursive: true });
      const { result } = await captureStderr(() => run([
        "node", "miniclaw",
        "--allow-live-browser",
        "--workspace-mode=portable",
        `--config=${configPath}`,
        `--progress-file=${progressFile}`,
        "--output=json",
        "download",
        "--ads=all",
      ], {
        createLiveSideEffects: () => ({
          close: async () => {},
          fetchPublishedAds: async () => [],
          extractOwnAdsUrls: async () => [adUrl(11111), adUrl(22222)],
          navigateToAdPage: async () => true,
          downloadAd: async ({ adId }) => {
            if (adId === 22222) throw new Error("page layout changed");
          },
        }),
      }));
      assert.equal(result, 0);
      const events = await readEvents(progressFile);
      assert.equal(events[0].type, "run");
      assert.equal(events[0].status, "started");
      assert.equal(events[0].command, "download");
      const warning = events.find((event) => event.type === "warning");
      assert.deepEqual(
        warning.entries.map((entry) => [entry.id, entry.kind]),
        [[99999, "backup"], [11111, "staging"]],
      );
      assert.ok(events.some((event) => event.type === "phase" && event.phase === "browser"));
      assert.ok(events.some((event) => event.type === "item" && event.id === 11111 && event.status === "done"));
      assert.ok(events.some((event) =>
        event.type === "item" && event.id === 22222 && event.status === "failed" &&
        event.reason === "page layout changed"
      ));
      assert.deepEqual(events.at(-1), { ...events.at(-1), type: "run", status: "finished", exitCode: 0 });
      // Nothing was deleted by the run itself.
      assert.ok(await fs.stat(path.join(downloadDir, ".bak-ad_99999")));
    } finally {
      await fs.rm(tmp, { force: true, recursive: true });
    }
  });

  it("records SIGTERM in the progress file before cleanup", async () => {
    const { configPath, tmp } = await createListingWorkspace();
    const progressFile = path.join(tmp, "progress.ndjson");
    const scriptPath = path.join(tmp, "signal-child.mjs");
    const cliModuleUrl = new URL("../dist/cli.js", import.meta.url).href;
    await fs.writeFile(scriptPath, [
      `const { run } = await import(${JSON.stringify(cliModuleUrl)});`,
      "const [, , configPath, progressFile] = process.argv;",
      "const keepAlive = setInterval(() => {}, 1000);",
      "await run(['node', 'miniclaw', '--allow-live-browser', '--workspace-mode=portable',",
      "  `--config=${configPath}`, `--progress-file=${progressFile}`, 'publish'], {",
      "  createLiveSideEffects: () => ({",
      "    close: async () => { clearInterval(keepAlive); },",
      "    fetchPublishedAds: async () => { console.log('ready'); return new Promise(() => {}); },",
      "    publishAd: async () => {},",
      "  }),",
      "});",
    ].join("\n"), "utf8");
    try {
      const code = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [scriptPath, configPath, progressFile], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error("child did not exit"));
        }, 5000);
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
          if (String(chunk).includes("ready")) child.kill("SIGTERM");
        });
        child.on("close", (exitCode) => {
          clearTimeout(timer);
          resolve(exitCode);
        });
      });
      assert.equal(code, 143);
      const events = await readEvents(progressFile);
      assert.ok(events.some((event) => event.type === "run" && event.status === "finished" && event.exitCode === 143));
    } finally {
      await fs.rm(tmp, { force: true, recursive: true });
    }
  });
});
