import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { createCommandRunner } from "../../dist/plugin-entry.js";
import { runKleinanzeigenOperation } from "../../dist/cli.js";
import { resolveCliConfig, resolveRunBudgets } from "../../dist/miniclaw-runtime.js";
import { redactArgs } from "../../dist/process-boundary.js";
import { parseProgressText, summarizeProgress } from "../../dist/run-progress.js";
import {
  withMockMiniclawScript,
  writeExecutableMockScript,
} from "../../test-support/host/command-runner.js";
import { mockResultLine } from "../../test-support/host/cli-fixtures.js";
import {
  assertJsonOmits,
  SENTINEL_PASSWORD,
} from "../../test-support/host/cli-redaction-test-helpers.js";

const at = 1;
const ev = (event) => ({ v: 1, at, ...event });

/** Mock miniclaw: appends progress lines to the host-provided file. */
function progressScript(lines, tail) {
  return [
    "#!/usr/bin/env node",
    "import fs from 'node:fs';",
    "const arg = process.argv.find((entry) => entry.startsWith('--progress-file='));",
    "const file = arg.slice('--progress-file='.length);",
    "fs.writeFileSync('progress-path.txt', file);",
    "const emit = (event) => fs.appendFileSync(file, JSON.stringify({ v: 1, at: Date.now(), ...event }) + '\\n');",
    ...lines.map((event) => `emit(${JSON.stringify(event)});`),
    ...tail,
  ];
}

async function withWorkspace(fn) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kleinclaw-progress-test-"));
  const configPath = path.join(tmp, "config.yaml");
  await fs.writeFile(configPath, "ad_files: []\n", "utf8");
  try {
    return await fn({ tmp, configPath });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

describe("run progress summary", () => {
  it("summarizes done, failed, skipped, interrupted and not-started items", () => {
    const events = [
      ev({ type: "run", status: "started", command: "download" }),
      ev({ type: "phase", phase: "items", total: 6 }),
      ev({ type: "item", status: "started", id: 1 }),
      ev({ type: "item", status: "done", id: 1, durationMs: 50 }),
      ev({ type: "item", status: "started", id: 2 }),
      ev({ type: "item", status: "failed", id: 2, reason: "layout changed" }),
      ev({ type: "item", status: "skipped", id: 3, reason: "already downloaded (selector new)" }),
      ev({ type: "item", status: "started", id: 4 }),
    ];
    const summary = summarizeProgress(events, {
      operation: "download",
      durationMs: 61000,
      abortReason: "idle_timeout",
      exitCode: null,
      idleBudgetMs: 600000,
      selector: "new",
    });
    assert.equal(summary.state, "aborted");
    assert.equal(summary.abortReason, "idle_timeout");
    assert.deepEqual(summary.done, { count: 1, ids: [1] });
    assert.deepEqual(summary.failed.items, [{ id: 2, reason: "layout changed" }]);
    assert.equal(summary.skipped.count, 1);
    assert.equal(summary.inProgress, 4);
    assert.equal(summary.notStarted, 2);
    assert.match(summary.message, /download aborted \(no progress for 600s \(idle timeout\)\) after 61s, items of 6: 1 done, 1 failed, 1 skipped, interrupted at 4, 2 not started/);
    assert.match(summary.resumeHint, /selector "new"/);
  });

  it("lets the latest attempt win and marks stale staging replaced by a later success", () => {
    const summary = summarizeProgress([
      ev({ type: "warning", kind: "stale_staging", entries: [
        { id: 7, kind: "staging", name: ".tmp-ad_7" },
        { id: 8, kind: "staging", name: ".tmp-ad_8" },
        { id: 9, kind: "backup", name: ".bak-ad_9" },
      ] }),
      ev({ type: "item", status: "started", id: 7, attempt: 1 }),
      ev({ type: "item", status: "failed", id: 7, reason: "timeout", attempt: 1 }),
      ev({ type: "item", status: "started", id: 7, attempt: 2 }),
      ev({ type: "item", status: "done", id: 7, attempt: 2 }),
      ev({ type: "run", status: "finished", exitCode: 0 }),
    ], { operation: "download", durationMs: 1000, exitCode: 0 });
    assert.equal(summary.state, "completed");
    assert.deepEqual(summary.done.ids, [7]);
    assert.equal(summary.failed.count, 0);
    assert.equal(summary.resumeHint, null);
    assert.deepEqual(summary.staleFolders.map((entry) => [entry.id, entry.status]), [
      [7, "replaced_by_this_run"],
      [8, "still_present"],
      [9, "still_present"],
    ]);
    assert.match(summary.message, /2 leftover staging\/backup folder/);
  });

  it("detects SIGTERM exits, crashes and ignores a line cut by SIGKILL", () => {
    const events = parseProgressText([
      JSON.stringify(ev({ type: "item", status: "done", id: 5 })),
      JSON.stringify(ev({ type: "run", status: "finished", exitCode: 143 })),
      '{"type":"item","sta',
    ].join("\n"));
    assert.equal(events.length, 2);
    const terminated = summarizeProgress(events, { operation: "publish", durationMs: 5, exitCode: 143 });
    assert.equal(terminated.state, "aborted");
    assert.equal(terminated.abortReason, "terminated");
    assert.match(terminated.resumeHint, /kleinanzeigen_publish/);
    const crashed = summarizeProgress(events.slice(0, 1), { operation: "delete", durationMs: 5, exitCode: null });
    assert.equal(crashed.abortReason, "crashed");
  });

  it("uses idle budgets for live batch runs and keeps totals for others", () => {
    const cliConfig = resolveCliConfig({
      configPath: "/tmp/config.yaml",
      timeoutMs: 600000,
      manualActionTimeoutSeconds: 300,
    });
    assert.deepEqual(
      resolveRunBudgets("download", ["--allow-live-browser", "download"], cliConfig),
      { idleMs: 900000, hardMs: 7200000, progress: true },
    );
    assert.deepEqual(
      resolveRunBudgets("verify", ["verify"], cliConfig),
      { idleMs: 600000, hardMs: 600000, progress: false },
    );
    const capped = resolveCliConfig({ configPath: "/tmp/c.yaml", maxRunMs: 10 ** 12 });
    assert.equal(capped.maxRunMs, 86400000);
  });

  it("forwards idle limit and abort signal through the OpenClaw runner", async () => {
    const calls = [];
    const runner = createCommandRunner({
      system: {
        runCommandWithTimeout: async (argv, options) => {
          calls.push(options);
          return { code: 0, stdout: "", stderr: "" };
        },
      },
    });
    const controller = new AbortController();
    await runner(["node"], { timeoutMs: 5, noOutputTimeoutMs: 3, signal: controller.signal });
    await runner(["node"], { timeoutMs: 5 });
    assert.equal(calls[0].noOutputTimeoutMs, 3);
    assert.equal(calls[0].signal, controller.signal);
    assert.equal("noOutputTimeoutMs" in calls[1], false);
    assert.equal("signal" in calls[1], false);
    assert.deepEqual(redactArgs(["--progress-file=/tmp/x/progress.ndjson"]), ["--progress-file=[redacted]"]);
  });
});

describe("live batch runs keep progress across timeouts", () => {
  it("stops a run without per-item progress and reports what was done", async () => {
    await withWorkspace(async ({ tmp, configPath }) => {
      const mockCli = await writeExecutableMockScript(path.join(tmp, "hang.mjs"), progressScript(
        [
          { type: "run", status: "started", command: "download" },
          { type: "phase", phase: "items", total: 3 },
          { type: "item", status: "started", id: 3116785799 },
          { type: "item", status: "done", id: 3116785799, durationMs: 12 },
          { type: "item", status: "started", id: 3162080573 },
        ],
        [
          // Chatty but stuck: stderr output must not keep the run alive.
          `setInterval(() => console.error('waiting for selector in ${tmp}'), 100);`,
        ],
      ));
      const started = Date.now();
      const result = await runKleinanzeigenOperation(
        "download",
        { confirm: true },
        withMockMiniclawScript(mockCli, {
          configPath,
          timeoutMs: 1000,
          manualActionTimeoutSeconds: 0,
        }),
      );
      assert.ok(Date.now() - started < 15000);
      assert.equal(result.ok, false);
      assert.equal(result.timedOut, true);
      assert.equal(result.abortReason, "idle_timeout");
      assert.equal(result.outcome.status, "aborted");
      assert.match(result.outcome.summary, /download aborted \(no progress for 1s/);
      assert.match(result.outcome.summary, /1 done, 0 failed, 0 skipped, interrupted at 3162080573, 1 not started/);
      assert.deepEqual(result.progress.done.ids, [3116785799]);
      assert.equal(result.progress.inProgress, 3162080573);
      assert.ok(result.nextActions.some((entry) => /selector "new"/.test(entry)));
      assert.equal(result.error, result.outcome.summary);
      assert.doesNotMatch(result.stderr, /\[progress\]/);
      assertJsonOmits(result, [tmp]);
      // The host-owned progress directory is removed after the run.
      const progressPath = await fs.readFile(path.join(tmp, "progress-path.txt"), "utf8");
      assert.match(path.basename(path.dirname(progressPath)), /^kleinclaw-progress-/);
      await assert.rejects(fs.stat(path.dirname(progressPath)), { code: "ENOENT" });
    });
  });

  it("reports progress after the process was killed by a signal", async () => {
    await withWorkspace(async ({ tmp, configPath }) => {
      const mockCli = await writeExecutableMockScript(path.join(tmp, "term.mjs"), progressScript(
        [
          { type: "run", status: "started", command: "extend" },
          { type: "phase", phase: "items", total: 2 },
          { type: "item", status: "started", id: 11111 },
          { type: "item", status: "failed", id: 11111, reason: `not extended, ${SENTINEL_PASSWORD}` },
          { type: "run", status: "finished", exitCode: 143 },
        ],
        ["process.exit(143);"],
      ));
      const result = await runKleinanzeigenOperation(
        "extend",
        { confirm: true },
        withMockMiniclawScript(mockCli, { configPath }),
      );
      assert.equal(result.outcome.status, "aborted");
      assert.equal(result.progress.abortReason, "terminated");
      assert.equal(result.progress.failed.count, 1);
      assert.match(result.outcome.summary, /extend aborted \(process was terminated\)/);
      assertJsonOmits(result, [SENTINEL_PASSWORD]);
    });
  });

  it("adds the per-item summary to completed runs and mentions leftover folders", async () => {
    await withWorkspace(async ({ tmp, configPath }) => {
      const mockCli = await writeExecutableMockScript(path.join(tmp, "ok.mjs"), progressScript(
        [
          { type: "run", status: "started", command: "download" },
          { type: "warning", kind: "stale_staging", entries: [{ id: 99999, kind: "staging", name: ".tmp-ad_99999" }] },
          { type: "phase", phase: "items", total: 2 },
          { type: "item", status: "started", id: 11111 },
          { type: "item", status: "done", id: 11111 },
          { type: "item", status: "skipped", id: 22222, reason: "already downloaded (selector new)" },
          { type: "run", status: "finished", exitCode: 0 },
        ],
        [mockResultLine("download", "succeeded", { counts: { changed: 1, failed: 0, total: 1 } })],
      ));
      const result = await runKleinanzeigenOperation(
        "download",
        { confirm: true },
        withMockMiniclawScript(mockCli, { configPath }),
      );
      assert.equal(result.ok, true);
      assert.equal(result.outcome.status, "succeeded");
      assert.equal(result.progress.state, "completed");
      assert.deepEqual(result.progress.done.ids, [11111]);
      assert.deepEqual(result.progress.skipped.items, [{ id: 22222, reason: "already downloaded (selector new)" }]);
      assert.equal(result.progress.staleFolders[0].status, "still_present");
      assert.ok(result.nextActions.some((entry) => /leftover \.tmp-\/\.bak- folders/.test(entry)));
      assert.equal(result.progress.resumeHint, null);
    });
  });
});
