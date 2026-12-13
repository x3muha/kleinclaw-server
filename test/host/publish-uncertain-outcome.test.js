// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { runKleinanzeigenOperation } from "../../dist/cli.js";
import { parseMiniclawResult } from "../../dist/miniclaw-protocol.js";
import { summarizeProgress } from "../../dist/run-progress.js";
import {
  withMockMiniclawScript,
  writeExecutableMockScript,
} from "../../test-support/host/command-runner.js";
import { mockResultLine, writeScopedAdFixture } from "../../test-support/host/cli-fixtures.js";

const LIVE_ID = 3597807144;
const ITEM = "listings/gira-dimmaktor-4fach-2174-00/ad.yaml";
const ev = (event) => ({ v: 1, at: 1, ...event });
const UNCERTAIN_REASON =
  `PublishResultUncertainError: possibly published: the result was not confirmed (ID ${LIVE_ID}); ` +
  "check own ads before any retry (duplicate risk)";

// The live run of 2026-12-13: the submit returned an ID, the result check
// then gave up. It used to read "done" + "failed" with outcome succeeded.
const liveEvents = [
  ev({ type: "run", status: "started", command: "publish" }),
  ev({ type: "phase", phase: "items", total: 1 }),
  ev({ type: "item", status: "started", id: ITEM, attempt: 1 }),
  ev({ type: "item", status: "done", id: ITEM, attempt: 1 }),
  ev({ type: "item", status: "uncertain", id: ITEM, reason: UNCERTAIN_REASON }),
  ev({ type: "run", status: "finished", exitCode: 0 }),
];

describe("uncertain publish results", () => {
  it("summarizes an unconfirmed submit as uncertain without a blind-retry hint", () => {
    const summary = summarizeProgress(liveEvents, { operation: "publish", durationMs: 420000, exitCode: 0 });
    assert.equal(summary.state, "completed");
    assert.equal(summary.failed.count, 0);
    assert.equal(summary.done.count, 0);
    assert.deepEqual(summary.uncertain, { count: 1, items: [{ id: ITEM, reason: UNCERTAIN_REASON }] });
    assert.doesNotMatch(summary.resumeHint, /same scope/);
    assert.match(summary.resumeHint, /Do not rerun kleinanzeigen_publish blindly/);
    assert.match(summary.resumeHint, /kleinanzeigen_list_ads/);
    assert.match(summary.resumeHint, /duplicate risk/);
    assert.match(summary.message, /1 uncertain \(possibly published\)/);
  });

  it("keeps the plain rerun hint for real failures", () => {
    const summary = summarizeProgress([
      ...liveEvents.slice(0, 3),
      ev({ type: "item", status: "failed", id: ITEM, reason: "AdFormValidationError: title" }),
      ev({ type: "run", status: "finished", exitCode: 0 }),
    ], { operation: "publish", durationMs: 1000, exitCode: 0 });
    assert.equal(summary.uncertain, undefined);
    assert.match(summary.resumeHint, /same scope/);
  });

  it("never lets a late warning-only done clear an uncertain item", () => {
    const summary = summarizeProgress([
      ...liveEvents.slice(0, 5),
      ev({ type: "item", status: "done", id: ITEM, warnings: ["late"] }),
    ], { operation: "publish", durationMs: 1000, exitCode: 0 });
    assert.equal(summary.uncertain.count, 1);
  });

  it("accepts the uncertain protocol status only with uncertain counts", () => {
    const transport = { exitCode: 0, timedOut: false };
    const line = (status, counts) => JSON.stringify({ schemaVersion: 1, command: "publish", status, counts });
    const ok = parseMiniclawResult(line("uncertain", { changed: 0, failed: 0, uncertain: 1, total: 1 }), "publish", transport);
    assert.equal(ok.ok, true);
    assert.equal(ok.result.counts.uncertain, 1);
    assert.equal(parseMiniclawResult(line("uncertain", { changed: 1, failed: 0, total: 1 }), "publish", transport).ok, false);
    assert.equal(parseMiniclawResult(line("succeeded", { changed: 1, failed: 0, uncertain: 1, total: 2 }), "publish", transport).ok, false);
    assert.equal(parseMiniclawResult(line("uncertain", { changed: 0, failed: 0, uncertain: 1, total: 2 }), "publish", transport).ok, false);
  });

  it("returns ok false, status uncertain and a check-first next action", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kleinclaw-uncertain-"));
    try {
      const { adDir, adRoot, configPath } = await writeScopedAdFixture(tmp);
      const mockCli = await writeExecutableMockScript(path.join(tmp, "uncertain.mjs"), [
        "#!/usr/bin/env node",
        "import fs from 'node:fs';",
        "const arg = process.argv.find((entry) => entry.startsWith('--progress-file='));",
        "const file = arg && arg.slice('--progress-file='.length);",
        `const events = ${JSON.stringify(liveEvents)};`,
        "if (file) for (const event of events) fs.appendFileSync(file, JSON.stringify(event) + '\\n');",
        mockResultLine("publish", "uncertain", { counts: { changed: 0, failed: 0, uncertain: 1, total: 1 } }),
      ]);
      const result = await runKleinanzeigenOperation(
        "publish",
        { confirm: true, adDirectories: [adDir] },
        withMockMiniclawScript(mockCli, { configPath, adRoots: [adRoot] }),
      );
      assert.equal(result.ok, false);
      assert.equal(result.outcome.success, false);
      assert.equal(result.outcome.status, "uncertain");
      assert.deepEqual(result.outcome.counts, { changed: 0, failed: 0, uncertain: 1, total: 1 });
      assert.match(result.outcome.summary, /possibly published/);
      assert.match(result.outcome.reason, new RegExp(`1 uncertain of 1: .*ID ${LIVE_ID}`));
      assert.equal(result.nextActions.some((entry) => /same scope/.test(entry)), false);
      assert.ok(result.nextActions.some((entry) => /Do not rerun kleinanzeigen_publish blindly/.test(entry)));
    } finally {
      await fs.rm(tmp, { force: true, recursive: true });
    }
  });
});
