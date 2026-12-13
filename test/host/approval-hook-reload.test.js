import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { createKleinClawPluginEntry } from "../../dist/plugin-entry.js";
import { createKleinanzeigenApprovalHook } from "../../dist/tools-approval.js";

function registerWith(pluginConfig, extras = {}) {
  const hooks = [];
  const disposers = [];
  const api = {
    pluginConfig,
    runtime: {},
    lifecycle: {
      onDispose(callback) {
        disposers.push(callback);
      },
    },
    on(eventName, handler, options) {
      hooks.push({ eventName, handler, options });
    },
    registerTool() {},
    ...extras,
  };
  createKleinClawPluginEntry().register(api);
  return { hooks, disposers };
}

describe("before_tool_call approval hook robustness", () => {
  it("does not register a global hook when approvalMode is none", () => {
    const { hooks } = registerWith({ approvalMode: "none" });
    assert.deepEqual(hooks, []);
  });

  it("restricts host dispatch to gated KleinClaw tools via matcher", () => {
    const { hooks } = registerWith({ approvalMode: "all" });
    assert.equal(hooks.length, 1);
    const { matcher } = hooks[0].options;
    assert.ok(Array.isArray(matcher) && matcher.length > 0);
    assert.ok(matcher.every((name) => name.startsWith("kleinanzeigen_")));
    assert.ok(!matcher.includes("exec"));
    assert.deepEqual(matcher, [...matcher].sort());
  });

  it("passes foreign tools before touching params, config, or runtime", () => {
    const hook = createKleinanzeigenApprovalHook({
      approvalToolNames: ["kleinanzeigen_publish"],
      config: { adRoots: ["/ads"] },
      isDisposed: () => {
        throw new Error("runtime released");
      },
    });
    const poisonedParams = new Proxy({}, {
      get() {
        throw new Error("params must not be read for foreign tools");
      },
    });
    for (const toolName of ["exec", "read", "tool_search", "apply_patch"]) {
      assert.equal(hook({ toolName, params: poisonedParams }), undefined);
    }
    assert.equal(hook(undefined), undefined);
    assert.equal(hook(null), undefined);
    assert.equal(hook({}), undefined);
    const throwingEvent = new Proxy({}, {
      get() {
        throw new Error("event getter fails after reload");
      },
    });
    assert.equal(hook(throwingEvent), undefined);
  });

  it("never throws for KleinClaw tools and blocks with a reason instead", () => {
    const hook = createKleinanzeigenApprovalHook({
      approvalToolNames: ["kleinanzeigen_publish"],
      config: {},
    });
    const params = new Proxy({}, {
      get() {
        throw new Error("cannot read /secret/path/config.yaml");
      },
    });
    const result = hook({ toolName: "kleinanzeigen_publish", params });
    assert.equal(result.block, true);
    assert.match(result.blockReason, /kleinanzeigen_publish/);
    assert.match(result.blockReason, /not executed/);
    assert.doesNotMatch(result.blockReason, /secret\/path/);
  });

  it("blocks stale KleinClaw calls after disposal but keeps foreign tools working", () => {
    const { hooks, disposers } = registerWith({ approvalMode: "mutating" });
    const hook = hooks[0].handler;
    assert.ok(hook({ toolName: "kleinanzeigen_publish", params: {} }).requireApproval);
    assert.equal(disposers.length, 1);
    disposers[0]();
    const stale = hook({ toolName: "kleinanzeigen_publish", params: {} });
    assert.equal(stale.block, true);
    assert.match(stale.blockReason, /reloaded/);
    assert.equal(hook({ toolName: "exec", params: {} }), undefined);
    assert.equal(hook({ toolName: "kleinanzeigen_status", params: {} }), undefined);
  });

  it("keeps working with hosts that lack lifecycle disposal", () => {
    const { hooks } = registerWith(
      { approvalMode: "all" },
      {
        lifecycle: {
          onDispose() {
            throw new Error("unsupported");
          },
        },
      },
    );
    const result = hooks[0].handler({ toolName: "kleinanzeigen_status", params: {} });
    assert.ok(result.requireApproval);
    assert.match(result.requireApproval.description, /Operation: status/);
  });

  it("does not retain runtime handles from the plugin config", () => {
    let runnerReads = 0;
    const config = {
      adRoots: ["/ads"],
      get commandRunner() {
        runnerReads += 1;
        return () => {};
      },
    };
    const hook = createKleinanzeigenApprovalHook({
      approvalToolNames: ["kleinanzeigen_publish"],
      config,
    });
    const before = runnerReads;
    const result = hook({
      toolName: "kleinanzeigen_publish",
      params: { adDirectories: ["/ads/lamp"], confirm: true },
    });
    assert.match(result.requireApproval.description, /Ad paths \(1\): lamp/);
    assert.equal(runnerReads, before);
  });
});
