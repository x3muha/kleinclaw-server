// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  reportBrowserPlanWarnings,
  resetReportedBrowserPlanWarnings,
} from "../dist/browser-session.js";
import { buildBrowserSessionPlan } from "../dist/browser/browser-session-plan.js";
import { BrowserConfig } from "../dist/model/browser-login-config.js";
import { setActiveProgressReporter } from "../dist/progress.js";

describe("browser plan warnings", () => {
  it("reports the CDP attach sandbox notice once as a labeled warning and progress notice", () => {
    const plan = buildBrowserSessionPlan(new BrowserConfig({
      arguments: ["--remote-debugging-host=127.0.0.1", "--remote-debugging-port=9222"],
    }));
    assert.equal(plan.mode, "connect");
    assert.match(plan.warnings.join(" "), /not attested by CDP/);

    const lines = [];
    const events = [];
    resetReportedBrowserPlanWarnings();
    setActiveProgressReporter({ emit: (event) => events.push(event) });
    try {
      reportBrowserPlanWarnings(plan.warnings, (line) => lines.push(line));
      reportBrowserPlanWarnings(plan.warnings, (line) => lines.push(line));
    } finally {
      setActiveProgressReporter(null);
      resetReportedBrowserPlanWarnings();
    }
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[warning\] External browser sandbox state is not attested by CDP/);
    assert.deepEqual(events, [{
      type: "warning",
      kind: "notice",
      source: "browser",
      message: plan.warnings[0],
    }]);
  });

  it("labels explicit WARNING texts without doubling the prefix", () => {
    const lines = [];
    resetReportedBrowserPlanWarnings();
    reportBrowserPlanWarnings(["WARNING: Chromium sandbox is disabled"], (line) => lines.push(line));
    resetReportedBrowserPlanWarnings();
    assert.deepEqual(lines, ["[warning] Chromium sandbox is disabled"]);
  });
});
