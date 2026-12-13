import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { loadedAd } from "../test-support/orchestration-ad-fixture.js";
import {
  runPublishAdsBatch,
  runUpdateAdsBatch,
} from "../dist/publish-orchestration.js";
import {
  PublishResultUncertainError,
  PublishSubmissionUncertainError,
} from "../dist/publish-form/publish-form-errors.js";
import { TimeoutError } from "../dist/web-primitives.js";

describe("miniclaw publish and update orchestration", () => {
  it("skips missing or paused update targets and updates active published ads", async () => {
    const calls = [];
    const result = await runUpdateAdsBatch([
      loadedAd({ id: 1, title: "missing" }),
      loadedAd({ id: 2, title: "paused" }),
      loadedAd({ id: 3, title: "active" }),
    ], {
      publishedAds: [
        { id: 2, state: "paused" },
        { id: 3, state: "active" },
      ],
      publishAd: async (context) => {
        calls.push({
          attempt: context.attempt,
          id: context.ad.id,
          mode: context.mode,
        });
      },
    });

    assert.equal(result.total, 3);
    assert.equal(result.attempted, 1);
    assert.equal(result.skippedMissing, 1);
    assert.equal(result.skippedPaused, 1);
    assert.equal(result.succeeded, 1);
    assert.deepEqual(result.events.map((event) => event.status), [
      "skipped-missing",
      "skipped-paused",
      "success",
    ]);
    assert.deepEqual(calls, [{ attempt: 1, id: 3, mode: "MODIFY" }]);
  });

  it("retries transient publish failures but reports an unconfirmed result as uncertain", async () => {
    const captured = [];
    const sleepDurations = [];
    let attempts = 0;

    const result = await runPublishAdsBatch([loadedAd({ id: 10 })], {
      captureError: async (context) => {
        captured.push({
          attempt: context.attempt,
          errorName: context.error.name,
        });
      },
      maxRetries: 2,
      publishedAds: [{ id: 10, state: "active" }],
      publishAd: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new TimeoutError("temporary publish timeout");
        }
      },
      retryDelayMs: 5,
      sleep: async (ms) => {
        sleepDurations.push(ms);
      },
      waitForPublishingResult: async () => {
        throw new TimeoutError("confirmation did not appear");
      },
    });

    assert.equal(attempts, 2);
    assert.equal(result.attempted, 1);
    // Regression (live 2026-12-13): a result timeout after the submit was
    // counted as succeeded while the progress said failed.
    assert.equal(result.succeeded, 0);
    assert.equal(result.failed, 0);
    assert.equal(result.uncertain, 1);
    assert.equal(result.resultTimeouts, 1);
    assert.deepEqual(result.events.map((event) => event.status), [
      "retry",
      "success",
      "uncertain",
    ]);
    assert.deepEqual(captured, [{ attempt: 1, errorName: "TimeoutError" }]);
    assert.deepEqual(sleepDurations, [5]);
  });

  it("never republishes after the submit went through", async () => {
    for (const waitError of [
      new TimeoutError("confirmation did not appear"),
      new PublishResultUncertainError(3597807144),
      new TypeError("unexpected page"),
    ]) {
      let attempts = 0;
      const deleted = [];
      const result = await runPublishAdsBatch([loadedAd({ id: 10 })], {
        deleteAd: async (context) => { deleted.push(context.ad.id); },
        deleteOldAds: "AFTER_PUBLISH",
        maxRetries: 3,
        publishAd: async () => { attempts += 1; },
        sleep: async () => {},
        waitForPublishingResult: async () => { throw waitError; },
      });
      assert.equal(attempts, 1, waitError.name);
      assert.equal(result.uncertain, 1);
      assert.equal(result.succeeded, 0);
      assert.equal(result.failed, 0);
      // The old ad stays while the new one is unconfirmed.
      assert.deepEqual(deleted, []);
    }
  });

  it("counts an uncertain submit as uncertain without retrying it", async () => {
    let attempts = 0;
    const result = await runPublishAdsBatch([loadedAd({ title: "new" })], {
      maxRetries: 3,
      publishAd: async () => {
        attempts += 1;
        throw new PublishSubmissionUncertainError();
      },
      sleep: async () => {},
    });
    assert.equal(attempts, 1);
    assert.equal(result.uncertain, 1);
    assert.equal(result.failed, 0);
    assert.deepEqual(result.events.map((event) => event.status), ["uncertain"]);
  });

  it("confirms a publish and keeps result warnings out of the counts", async () => {
    const result = await runPublishAdsBatch([loadedAd({ title: "new" })], {
      publishAd: async () => {},
      waitForPublishingResult: async () => ({
        confirmedBy: "own-ads-list",
        adId: 5,
        warnings: ["confirmation page was not recognized"],
      }),
    });
    assert.equal(result.succeeded, 1);
    assert.equal(result.uncertain, 0);
    assert.deepEqual(result.events.map((event) => event.status), ["success"]);
  });

  it("does not republish when deleting the old ad fails after the publish", async () => {
    let attempts = 0;
    const result = await runPublishAdsBatch([loadedAd({ id: 10 })], {
      deleteAd: async () => { throw new TimeoutError("delete timed out"); },
      deleteOldAds: "AFTER_PUBLISH",
      maxRetries: 3,
      publishAd: async () => { attempts += 1; },
      sleep: async () => {},
    });
    assert.equal(attempts, 1);
    assert.equal(result.succeeded, 1);
    assert.deepEqual(result.events.map((event) => event.status), [
      "success",
      "post-publish-warning",
    ]);
  });
});
