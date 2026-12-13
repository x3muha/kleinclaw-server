// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { runKleinanzeigenOperation } from "../../dist/cli.js";
import { failureReason, progressFailureReason } from "../../dist/cli-operation-runner.js";
import { summarizeProgress } from "../../dist/run-progress.js";
import {
  withMockMiniclawScript,
  writeExecutableMockScript,
} from "../../test-support/host/command-runner.js";
import { mockResultLine } from "../../test-support/host/cli-fixtures.js";

const ev = (event) => ({ v: 1, at: 1, ...event });
const SANDBOX_NOTICE =
  "External browser sandbox state is not attested by CDP; the operator must enforce isolation and sandboxing at browser startup.";

function progressScript(lines, tail) {
  return [
    "#!/usr/bin/env node",
    "import fs from 'node:fs';",
    "const arg = process.argv.find((entry) => entry.startsWith('--progress-file='));",
    "const file = arg.slice('--progress-file='.length);",
    "const emit = (event) => fs.appendFileSync(file, JSON.stringify({ v: 1, at: Date.now(), ...event }) + '\\n');",
    ...lines.map((event) => `emit(${JSON.stringify(event)});`),
    ...tail,
  ];
}

async function withWorkspace(fn) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "kleinclaw-reason-test-"));
  const configPath = path.join(tmp, "config.yaml");
  await fs.writeFile(configPath, "ad_files: []\n", "utf8");
  try {
    return await fn({ tmp, configPath });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

describe("resume hints name interrupted and not-started IDs", () => {
  const A = 3116785799;
  const B = 3162080573;
  const C = 3591271785;
  const D = 3600000001;
  const base = [
    ev({ type: "run", status: "started", command: "download", selector: `${A},${B},${C},${D}` }),
    ev({ type: "phase", phase: "items", total: 4, ids: [A, B, C, D] }),
    ev({ type: "item", status: "started", id: A }),
    ev({ type: "item", status: "done", id: A }),
    ev({ type: "item", status: "started", id: B }),
    ev({ type: "item", status: "done", id: B }),
    ev({ type: "item", status: "started", id: C }),
    ev({ type: "run", status: "finished", exitCode: 143 }),
  ];
  const options = {
    operation: "download",
    durationMs: 30000,
    exitCode: 143,
    selector: `${A},${B},${C},${D}`,
  };

  it("lists C (interrupted) and D (not started) after SIGTERM", () => {
    const summary = summarizeProgress(base, options);
    assert.equal(summary.state, "aborted");
    assert.equal(summary.inProgress, C);
    assert.equal(summary.notStarted, 1);
    assert.deepEqual(summary.notStartedIds, [D]);
    assert.match(summary.resumeHint, new RegExp(`adIds \\[${C},${D}\\]`));
  });

  it("keeps D when C reports a failure after the signal", () => {
    const summary = summarizeProgress(
      [...base, ev({ type: "item", status: "failed", id: C, reason: "Target closed" })],
      options,
    );
    assert.match(summary.resumeHint, new RegExp(`adIds \\[${C},${D}\\]`));
  });

  it("falls back to the numeric selector when the items phase never arrived", () => {
    const summary = summarizeProgress(
      [ev({ type: "run", status: "started", command: "download" }), ev({ type: "phase", phase: "browser" })],
      { ...options, abortReason: "terminated", exitCode: null },
    );
    assert.equal(summary.total, 4);
    assert.deepEqual(summary.notStartedIds, [A, B, C, D]);
    assert.match(summary.resumeHint, new RegExp(`adIds \\[${A},${B},${C},${D}\\]`));
  });

  it("keeps the selector hint for overview runs but lists unstarted IDs", () => {
    const summary = summarizeProgress(
      [
        ev({ type: "phase", phase: "items", total: 3, ids: [A, B, C] }),
        ev({ type: "item", status: "skipped", id: A, reason: "already downloaded (selector new)" }),
        ev({ type: "item", status: "started", id: B }),
      ],
      { operation: "download", durationMs: 1000, abortReason: "time_limit", exitCode: null, selector: "new" },
    );
    assert.deepEqual(summary.notStartedIds, [C]);
    assert.match(summary.resumeHint, /selector "new"/);
  });

  it("has no not-started IDs after a complete run", () => {
    const summary = summarizeProgress(
      [
        ev({ type: "phase", phase: "items", total: 1, ids: [A] }),
        ev({ type: "item", status: "done", id: A }),
        ev({ type: "run", status: "finished", exitCode: 0 }),
      ],
      { operation: "download", durationMs: 1000, exitCode: 0, selector: String(A) },
    );
    assert.equal(summary.notStarted, 0);
    assert.equal(summary.notStartedIds, undefined);
    assert.equal(summary.resumeHint, null);
  });
});

describe("failure reasons come from item failures, not stderr warnings", () => {
  it("formats per-item failures", () => {
    assert.equal(progressFailureReason(undefined), "");
    assert.equal(
      progressFailureReason({
        total: 63,
        done: { count: 62 },
        failed: { count: 1, items: [{ id: 3510366091, reason: "ValidationError: title length exceeds 65 characters" }] },
        skipped: { count: 0 },
      }),
      "1 failed of 63: 3510366091 – ValidationError: title length exceeds 65 characters",
    );
    assert.match(
      progressFailureReason({
        total: 9,
        failed: { count: 5, items: [1, 2, 3, 4, 5].map((id) => ({ id, reason: "x" })) },
      }),
      /^5 failed of 9: 1 – x; 2 – x; 3 – x; \+2 more$/,
    );
  });

  it("ignores labeled warnings and the CDP sandbox notice in the stderr tail", () => {
    assert.equal(
      failureReason({
        parsed: { ok: false },
        result: { exitCode: 1 },
        stderr: `[warning] ${SANDBOX_NOTICE}\n${SANDBOX_NOTICE}\n[warning] ad 1: title has 80 chars`,
      }),
      "miniclaw exited with code 1 without a structured result",
    );
    assert.equal(
      failureReason({
        parsed: { ok: false },
        result: { exitCode: 1 },
        stderr: `${SANDBOX_NOTICE}\nError: browser connection refused`,
      }),
      "Error: browser connection refused",
    );
  });

  for (const [label, status, counts] of [
    ["partial failure", "partial_failure", { changed: 2, failed: 1, total: 3 }],
    ["single failed ad", "failed", { changed: 0, failed: 1, total: 1 }],
  ]) {
    it(`uses the failed item as reason for a ${label}`, async () => {
      await withWorkspace(async ({ tmp, configPath }) => {
        const failedId = 3510366091;
        const done = status === "failed" ? [] : [11111, 22222];
        const ids = [...done, failedId];
        const mockCli = await writeExecutableMockScript(path.join(tmp, `${status}.mjs`), progressScript(
          [
            { type: "run", status: "started", command: "download" },
            { type: "phase", phase: "browser" },
            { type: "warning", kind: "notice", source: "browser", message: SANDBOX_NOTICE },
            { type: "phase", phase: "items", total: ids.length, ids },
            ...done.flatMap((id) => [
              { type: "item", status: "started", id },
              { type: "item", status: "done", id, ...(id === 22222 ? { warnings: ["title has 70 chars; publishing/update would require <= 65"] } : {}) },
            ]),
            { type: "item", status: "started", id: failedId },
            { type: "item", status: "failed", id: failedId, reason: "ValidationError: title length exceeds 65 characters" },
            { type: "run", status: "finished", exitCode: 0 },
          ],
          [
            `process.stderr.write(${JSON.stringify(`[warning] ${SANDBOX_NOTICE}\n`)});`,
            mockResultLine("download", status, { counts }),
          ],
        ));
        const result = await runKleinanzeigenOperation(
          "download",
          { confirm: true, adIds: ids.map(String) },
          withMockMiniclawScript(mockCli, { configPath }),
        );
        const expectedReason = `1 failed of ${ids.length}: ${failedId} – ValidationError: title length exceeds 65 characters`;
        assert.equal(result.ok, false);
        assert.equal(result.outcome.status, status);
        assert.equal(result.outcome.reason, expectedReason);
        assert.equal(result.outcome.summary, `download finished with ${expectedReason}`);
        assert.doesNotMatch(result.outcome.summary, /sandbox/);
        // The notice stays visible, labeled, exactly once, as a warning.
        assert.deepEqual(
          result.warnings.filter((entry) => /sandbox/.test(entry)),
          [`browser: ${SANDBOX_NOTICE}`],
        );
        assert.match(result.stderr, /\[warning\] External browser sandbox/);
        if (done.length) {
          assert.ok(result.warnings.includes("22222: title has 70 chars; publishing/update would require <= 65"));
        }
        assert.match(result.progress.resumeHint, new RegExp(`adIds \\[${failedId}\\]`));
      });
    });
  }
});

describe("stale staging folders in a resumed download", () => {
  it("marks the leftover .tmp- folder of the resumed ad as replaced_by_this_run", async () => {
    await withWorkspace(async ({ tmp, configPath }) => {
      const C = 3591271785;
      const D = 3600000001;
      const mockCli = await writeExecutableMockScript(path.join(tmp, "resume.mjs"), progressScript(
        [
          { type: "run", status: "started", command: "download", selector: `${C},${D}` },
          { type: "warning", kind: "stale_staging", entries: [
            { id: C, kind: "staging", name: `.tmp-ad_${C}` },
            { id: null, kind: "backup", name: ".bak-ad_unknown" },
          ] },
          { type: "phase", phase: "browser" },
          { type: "phase", phase: "items", total: 2, ids: [C, D] },
          { type: "item", status: "started", id: C },
          { type: "item", status: "done", id: C },
          { type: "item", status: "started", id: D },
          { type: "item", status: "done", id: D },
          { type: "run", status: "finished", exitCode: 0 },
        ],
        [mockResultLine("download", "succeeded", { counts: { changed: 2, failed: 0, total: 2 } })],
      ));
      const result = await runKleinanzeigenOperation(
        "download",
        { confirm: true, adIds: [String(C), String(D)] },
        withMockMiniclawScript(mockCli, { configPath }),
      );
      assert.equal(result.ok, true);
      assert.deepEqual(result.progress.staleFolders, [
        { id: C, kind: "staging", name: `.tmp-ad_${C}`, status: "replaced_by_this_run" },
        { id: null, kind: "backup", name: ".bak-ad_unknown", status: "still_present" },
      ]);
      assert.equal(result.progress.notStartedIds, undefined);
      assert.equal(result.progress.resumeHint, null);
    });
  });
});
