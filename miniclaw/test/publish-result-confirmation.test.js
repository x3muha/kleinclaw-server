// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { JSDOM } from "jsdom";

import { run } from "../dist/cli.js";
import { PublishResultUncertainError } from "../dist/publish-form/publish-form-errors.js";
import {
  checkPublishingResult,
  publishResultSignal,
} from "../dist/publish-form/publish-form-submit-flow.js";
import { waitForPublishingResult } from "../dist/publish-side-effects.js";
import { findSubmittedPublishedAd } from "../dist/published-ads.js";
import { callPageScript, PUBLISH_RESULT_PAGE_SCRIPT } from "../dist/web/page-scripts.js";
import {
  captureStderr,
  createListingWorkspace,
} from "../test-support/cli-gates-fixture.js";

const ROOT = "https://www.kleinanzeigen.de";
const LIVE_ID = 3597807144;
const snap = (href, fields = {}) => ({ href, headings: [], manageAdsControl: false, ...fields });

// A page in JSDOM that evaluates the real page script.
function domPage(body, url = `${ROOT}/p-anzeige-aufgeben-bestaetigung.html?adId=${LIVE_ID}`) {
  const dom = new JSDOM(`<!DOCTYPE html><body>${body}</body>`, { url, runScripts: "outside-only" });
  dom.window.Element.prototype.getClientRects = function getClientRects() {
    return this.closest("[hidden]") ? [] : [{}];
  };
  return {
    controller: {
      async webExecute(js) {
        return JSON.parse(JSON.stringify(dom.window.eval(js)));
      },
      async webSleep() {},
    },
    close: () => dom.window.close(),
  };
}

// Fake page whose snapshot is fixed; counts list lookups.
function fakeController(snapshot) {
  const calls = { executes: 0 };
  return {
    calls,
    controller: {
      async webExecute(script) {
        calls.executes += 1;
        assert.ok(script.includes("checking-done"));
        if (snapshot instanceof Error) throw snapshot;
        return snapshot;
      },
      async webSleep() {},
    },
  };
}

describe("publish result signals (old and new confirmation pages)", () => {
  it("still accepts the old review status IDs", () => {
    assert.equal(publishResultSignal(snap(`${ROOT}/p-anzeige-aufgeben-bestaetigung.html?adId=1`, { checkingDone: true })), "review-status");
    assert.equal(publishResultSignal(snap(`${ROOT}/x.html`, { notCompleted: true })), "review-status");
  });

  it("accepts the confirmation URL only for the submitted ID", () => {
    const url = `${ROOT}/p-anzeige-aufgeben-bestaetigung.html?adId=${LIVE_ID}`;
    assert.equal(publishResultSignal(snap(url), { adId: LIVE_ID }), "confirmation-url");
    assert.equal(publishResultSignal(snap(url)), "confirmation-url");
    assert.equal(publishResultSignal(snap(url), { adId: 1 }), null);
    assert.equal(publishResultSignal(snap(`${url}&adId=2`)), null);
  });

  it("accepts the redesigned 'Geschafft!' page (known) and assumed success texts", () => {
    const success = `${ROOT}/p-anzeige-aufgeben-schritt2.html`;
    assert.equal(publishResultSignal(snap(success, { headings: ["Geschafft!"], manageAdsControl: true })), "success-page");
    for (const text of [
      "Deine Anzeige ist jetzt online",
      "Deine Anzeige ist online!",
      "Anzeige wurde erfolgreich aufgegeben",
      "Deine Anzeige wurde veröffentlicht",
      "Wir prüfen deine Anzeige",
    ]) {
      assert.equal(publishResultSignal(snap(success, { headings: [text] })), "success-text", text);
    }
  });

  it("rejects negated, help or form texts and foreign origins", () => {
    const form = `${ROOT}/p-anzeige-aufgeben-schritt2.html`;
    for (const text of [
      "Deine Anzeige ist nicht online",
      "Anzeige wurde nicht veröffentlicht",
      "Anzeige aufgeben",
      "Geschafft!",
    ]) {
      assert.equal(publishResultSignal(snap(form, { headings: [text] })), null, text);
    }
    assert.equal(publishResultSignal(snap(form)), null);
    assert.equal(
      publishResultSignal(snap("https://www.kleinanzeigen.de.evil.invalid/p-anzeige-aufgeben-bestaetigung.html?adId=1", { checkingDone: true })),
      null,
    );
    assert.equal(publishResultSignal(null), null);
  });

  it("accepts the ad page or a redirect to the own ads only with the submitted ID", () => {
    const adPage = `${ROOT}/s-anzeige/gira-dimmaktor/${LIVE_ID}-90-1234`;
    assert.equal(publishResultSignal(snap(adPage), { adId: LIVE_ID }), "ad-page");
    assert.equal(publishResultSignal(snap(adPage), { adId: 1 }), null);
    assert.equal(publishResultSignal(snap(`${ROOT}/m-meine-anzeigen.html`), { adId: LIVE_ID }), "my-ads-redirect");
    assert.equal(publishResultSignal(snap(`${ROOT}/m-meine-anzeigen.html`)), null);
  });

  it("accepts an assumed publish success pageType, never the update one", () => {
    const url = `${ROOT}/p-anzeige-aufgeben-schritt2.html`;
    assert.equal(publishResultSignal(snap(url, { pageType: "PostAdSuccess" })), "page-type");
    assert.equal(publishResultSignal(snap(url, { pageType: "EditAdSuccess" })), null);
    assert.equal(publishResultSignal(snap(url, { pageType: "PostAd" })), null);
  });
});

describe("publish result page script", () => {
  it("reads the redesigned success page", async () => {
    const page = domPage('<h1>Geschafft!</h1><a href="/m-meine-anzeigen.html">Zu meinen Anzeigen</a>');
    try {
      assert.equal(await checkPublishingResult(page.controller, { adId: LIVE_ID, rootUrl: ROOT }), "confirmation-url");
    } finally {
      page.close();
    }
    const idless = domPage(
      '<h1>Geschafft!</h1><a href="/m-meine-anzeigen.html">Zu meinen Anzeigen</a>',
      `${ROOT}/p-anzeige-aufgeben-schritt2.html`,
    );
    try {
      assert.equal(await checkPublishingResult(idless.controller, { rootUrl: ROOT }), "success-page");
    } finally {
      idless.close();
    }
  });

  it("reads the old review status and ignores it while hidden", async () => {
    const url = `${ROOT}/irgendwas.html`;
    const shown = domPage('<div id="checking-done">Fertig</div>', url);
    const hidden = domPage('<div hidden><div id="checking-done">Fertig</div></div>', url);
    try {
      assert.equal(await checkPublishingResult(shown.controller, { rootUrl: ROOT }), "review-status");
      assert.equal(await checkPublishingResult(hidden.controller, { rootUrl: ROOT }), null);
      const raw = await hidden.controller.webExecute(callPageScript(PUBLISH_RESULT_PAGE_SCRIPT));
      assert.deepEqual(Object.keys(raw).sort(), ["checkingDone", "headings", "href", "manageAdsControl", "notCompleted", "pageType", "referrer"]);
    } finally {
      shown.close();
      hidden.close();
    }
  });

  it("treats an unreadable page as no signal", async () => {
    const { controller } = fakeController(new Error("Target closed"));
    assert.equal(await checkPublishingResult(controller, { rootUrl: ROOT }), null);
  });
});

describe("waiting for the publishing result", () => {
  const base = {
    adId: LIVE_ID,
    knownIds: new Set([1, 2]),
    rootUrl: ROOT,
    timeout: 300,
    title: "Gira KNX Dimmaktor 4fach 2174 00 / I03 REG 230V LED",
  };

  it("confirms the new success page at once without the ads list", async () => {
    const { controller } = fakeController(snap(`${ROOT}/p-anzeige-aufgeben-schritt2.html`, {
      headings: ["Geschafft!"],
      manageAdsControl: true,
    }));
    const outcome = await waitForPublishingResult(controller, {
      ...base,
      fetchAds: async () => assert.fail("list not needed"),
    });
    assert.deepEqual(outcome, { confirmedBy: "success-page", adId: LIVE_ID });
  });

  it("confirms an unknown page through the own ads list long before the timeout (live 2026-12-13)", async () => {
    // Unknown page: none of the signals match, as in the live run that waited
    // the full 300 s for #checking-done.
    const { controller } = fakeController(snap(`${ROOT}/p-neue-seite.html`, { headings: ["Neue Erfolgsseite"] }));
    let fetches = 0;
    const startedAt = Date.now();
    const outcome = await waitForPublishingResult(controller, {
      ...base,
      listCheckAfter: 0,
      fetchAds: async () => {
        fetches += 1;
        return [{ id: 1, state: "active" }, { id: String(LIVE_ID), state: "active", title: base.title }];
      },
    });
    assert.ok(Date.now() - startedAt < 5000);
    assert.equal(fetches, 1);
    assert.equal(outcome.confirmedBy, "own-ads-list");
    assert.equal(outcome.adId, LIVE_ID);
    assert.match(outcome.warnings[0], new RegExp(`ad ${LIVE_ID} was verified`));
  });

  it("reports uncertain with the ID when neither page nor list confirms it", async () => {
    const { controller } = fakeController(snap(`${ROOT}/p-neue-seite.html`));
    await assert.rejects(
      waitForPublishingResult(controller, {
        ...base,
        timeout: 0.05,
        fetchAds: async () => [{ id: 1, state: "active" }],
      }),
      (error) => {
        assert.ok(error instanceof PublishResultUncertainError);
        assert.equal(error.adId, LIVE_ID);
        assert.match(error.message, /possibly published/);
        assert.match(error.message, new RegExp(`ID ${LIVE_ID}`));
        assert.match(error.message, /duplicate risk/);
        return true;
      },
    );
  });

  it("stays uncertain when the ads list cannot be read", async () => {
    const { controller } = fakeController(snap(`${ROOT}/p-neue-seite.html`));
    await assert.rejects(
      waitForPublishingResult(controller, {
        ...base,
        timeout: 0.05,
        fetchAds: async () => { throw new Error("HTTP 500"); },
      }),
      PublishResultUncertainError,
    );
  });

  it("matches a submit without ID only to one new exact-title ad", () => {
    const ads = [
      { id: 1, state: "active", title: "Lampe" },
      { id: 7, state: "active", title: "Lampe" },
      { id: 8, state: "active", title: "Lampe rot" },
    ];
    assert.equal(findSubmittedPublishedAd(ads, { adId: null, knownIds: new Set([1]), title: "Lampe" }), 7);
    assert.equal(findSubmittedPublishedAd(ads, { adId: null, knownIds: new Set(), title: "Lampe" }), null);
    assert.equal(findSubmittedPublishedAd(ads, { adId: 9, knownIds: new Set(), title: "Lampe" }), null);
    assert.equal(findSubmittedPublishedAd(ads, { adId: 8, knownIds: new Set(), title: "x" }), 8);
  });
});

describe("update result confirmation (live 2026-12-13)", () => {
  const EDIT_REFERRER = `${ROOT}/p-anzeige-bearbeiten.html?adId=${LIVE_ID}`;
  const updateBase = {
    adId: LIVE_ID,
    knownIds: new Set([LIVE_ID]),
    mode: "update",
    rootUrl: ROOT,
    timeout: 300,
    title: "VELUX KLI 313 Funk-Wandschalter für Rollläden",
  };

  it("classifies EditAdSuccess from the edit page of the submitted ad as update success", () => {
    const url = `${ROOT}/p-anzeige-bearbeiten-bestaetigung.html`;
    const page = (referrer) => snap(url, { pageType: "EditAdSuccess", referrer });
    assert.equal(publishResultSignal(page(EDIT_REFERRER), { adId: LIVE_ID, mode: "update" }), "update-success-page");
    assert.equal(publishResultSignal(page(`${ROOT}/p-anzeige-bearbeiten.html?adId=1`), { adId: LIVE_ID, mode: "update" }), null);
    assert.equal(publishResultSignal(page("https://evil.example/p-anzeige-bearbeiten.html?adId=" + LIVE_ID), { adId: LIVE_ID, mode: "update" }), null);
    assert.equal(publishResultSignal(page(""), { adId: LIVE_ID, mode: "update" }), null);
    // Publishing never accepts the update page type.
    assert.equal(publishResultSignal(page(EDIT_REFERRER), { adId: LIVE_ID }), null);
  });

  it("accepts the live update confirmation URL only for the submitted ID", () => {
    // Exact page reached by the live update of 2026-12-13.
    const live = `${ROOT}/p-anzeige-aufgeben-bestaetigung.html?adId=${LIVE_ID}` +
      "&uuid=01a26eb4-9f33-722b-aeac-bdc705dc8dc4&edited=true";
    const opts = { adId: LIVE_ID, mode: "update" };
    assert.equal(publishResultSignal(snap(live), opts), "update-confirmation-url");
    assert.equal(publishResultSignal(snap(live), { adId: 1, mode: "update" }), null);
    assert.equal(publishResultSignal(snap(live), { adId: null, mode: "update" }), null);
    assert.equal(
      publishResultSignal(snap(`${ROOT}/p-anzeige-aufgeben-bestaetigung.html?adId=${LIVE_ID}&adId=1`), opts),
      null,
    );
    assert.equal(publishResultSignal(snap(live.replace(ROOT, "https://evil.example")), opts), null);
  });

  it("succeeds at once on the live update confirmation page", async () => {
    const { controller } = fakeController(snap(
      `${ROOT}/p-anzeige-aufgeben-bestaetigung.html?adId=${LIVE_ID}&uuid=01a26eb4&edited=true`,
    ));
    const outcome = await waitForPublishingResult(controller, {
      ...updateBase,
      previousTitle: updateBase.title,
      fetchAds: async () => assert.fail("list not needed"),
    });
    assert.deepEqual(outcome, { confirmedBy: "update-confirmation-url", adId: LIVE_ID });
  });

  it("does not accept publish pages or generic success texts for an update", () => {
    const opts = { adId: LIVE_ID, mode: "update" };
    assert.equal(publishResultSignal(snap(`${ROOT}/x.html`, { headings: ["Geschafft!"], manageAdsControl: true }), opts), null);
    assert.equal(publishResultSignal(snap(`${ROOT}/x.html`, { headings: ["Anzeige ist online"] }), opts), null);
    assert.equal(publishResultSignal(snap(`${ROOT}/x.html`, { pageType: "PostAdSuccess" }), opts), null);
    assert.equal(publishResultSignal(snap(`${ROOT}/m-meine-anzeigen.html`), opts), "my-ads-redirect");
  });

  it("reads the referrer through the real page script", async () => {
    const dom = new JSDOM("<!DOCTYPE html><body><h1>Änderungen gespeichert</h1></body>", {
      url: `${ROOT}/p-anzeige-bearbeiten-bestaetigung.html`,
      referrer: EDIT_REFERRER,
      runScripts: "outside-only",
    });
    dom.window.Element.prototype.getClientRects = function getClientRects() { return [{}]; };
    dom.window.pageType = "EditAdSuccess";
    try {
      const controller = { async webExecute(js) { return JSON.parse(JSON.stringify(dom.window.eval(js))); } };
      assert.equal(
        await checkPublishingResult(controller, { adId: LIVE_ID, mode: "update", rootUrl: ROOT }),
        "update-success-page",
      );
    } finally {
      dom.window.close();
    }
  });

  it("succeeds at once on the update success page without the ads list", async () => {
    const { controller } = fakeController(snap(`${ROOT}/p-anzeige-bearbeiten-bestaetigung.html`, {
      pageType: "EditAdSuccess",
      referrer: EDIT_REFERRER,
    }));
    const outcome = await waitForPublishingResult(controller, {
      ...updateBase,
      previousTitle: updateBase.title,
      fetchAds: async () => assert.fail("list not needed"),
    });
    assert.deepEqual(outcome, { confirmedBy: "update-success-page", adId: LIVE_ID });
  });

  it("stays uncertain when the ad is only listed without a visible change", async () => {
    const { controller } = fakeController(snap(`${ROOT}/p-neue-seite.html`));
    let fetches = 0;
    await assert.rejects(
      waitForPublishingResult(controller, {
        ...updateBase,
        listCheckAfter: 0,
        timeout: 0.05,
        previousTitle: updateBase.title,
        fetchAds: async () => {
          fetches += 1;
          return [{ id: String(LIVE_ID), state: "active", title: updateBase.title }];
        },
      }),
      (error) => {
        assert.ok(error instanceof PublishResultUncertainError);
        assert.equal(error.adId, LIVE_ID);
        assert.equal(error.mode, "update");
        assert.match(error.message, /^possibly updated: the update was not confirmed/);
        assert.match(error.message, /do not retry blindly/);
        assert.doesNotMatch(error.message, /possibly published|duplicate risk/);
        return true;
      },
    );
    assert.ok(fetches >= 1);
  });

  it("stays uncertain without the previous title, even when the ad is listed", async () => {
    const { controller } = fakeController(snap(`${ROOT}/p-neue-seite.html`));
    await assert.rejects(
      waitForPublishingResult(controller, {
        ...updateBase,
        listCheckAfter: 0,
        timeout: 0.05,
        fetchAds: async () => [{ id: String(LIVE_ID), state: "active", title: updateBase.title }],
      }),
      PublishResultUncertainError,
    );
  });

  it("accepts the ads list for an update only when it shows the changed title", async () => {
    const { controller } = fakeController(snap(`${ROOT}/p-neue-seite.html`));
    const outcome = await waitForPublishingResult(controller, {
      ...updateBase,
      listCheckAfter: 0,
      previousTitle: "VELUX KLI 313 Funk-Wandschalter",
      fetchAds: async () => [{ id: String(LIVE_ID), state: "active", title: "VELUX KLI 313 Funk-Wandschalter f&uuml;r Rollläden".replace("&uuml;", "ü") }],
    });
    assert.equal(outcome.confirmedBy, "own-ads-list");
    assert.equal(outcome.adId, LIVE_ID);
    assert.match(outcome.warnings[0], /shows the new title/);
  });

  it("keeps the publish behavior: a listed ID still confirms a new ad", async () => {
    const { controller } = fakeController(snap(`${ROOT}/p-neue-seite.html`));
    const outcome = await waitForPublishingResult(controller, {
      adId: LIVE_ID,
      knownIds: new Set([1]),
      listCheckAfter: 0,
      rootUrl: ROOT,
      timeout: 300,
      title: "Neue Anzeige",
      fetchAds: async () => [{ id: String(LIVE_ID), state: "active", title: "Neue Anzeige" }],
    });
    assert.equal(outcome.confirmedBy, "own-ads-list");
    await assert.rejects(
      waitForPublishingResult(fakeController(snap(`${ROOT}/p-neue-seite.html`)).controller, {
        adId: LIVE_ID, knownIds: new Set(), rootUrl: ROOT, timeout: 0.05, title: "x",
        fetchAds: async () => [],
      }),
      (error) => /^possibly published/.test(error.message) && /duplicate risk/.test(error.message),
    );
  });
});

async function readEvents(filePath) {
  const text = await fs.readFile(filePath, "utf8");
  return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

describe("publish CLI result after an unconfirmed submit", () => {
  async function publishWith(waitForPublishingResult) {
    const { configPath, tmp } = await createListingWorkspace();
    const progressFile = path.join(tmp, "progress.ndjson");
    const calls = [];
    try {
      const output = await captureStderr(() => run([
        "node", "miniclaw", "--allow-live-browser", "--workspace-mode=portable",
        `--config=${configPath}`, `--progress-file=${progressFile}`, "--output=json", "publish",
      ], {
        createLiveSideEffects: () => ({
          close: async () => {},
          fetchPublishedAds: async () => [],
          publishAd: async () => { calls.push("publish"); },
          waitForPublishingResult,
        }),
      }));
      return { calls, events: await readEvents(progressFile), output };
    } finally {
      await fs.rm(tmp, { force: true, recursive: true });
    }
  }

  it("reports uncertain, not succeeded, and never retries (live 2026-12-13)", async () => {
    const { calls, events, output } = await publishWith(async () => {
      throw new PublishResultUncertainError(LIVE_ID, "no confirmation within 300s");
    });
    assert.equal(output.result, 0);
    assert.deepEqual(calls, ["publish"]);
    assert.deepEqual(JSON.parse(output.stdout[0]), {
      schemaVersion: 1,
      command: "publish",
      status: "uncertain",
      counts: { changed: 0, failed: 0, uncertain: 1, total: 1 },
    });
    const items = events.filter((event) => event.type === "item");
    assert.deepEqual(items.map((event) => event.status), ["started", "done", "uncertain"]);
    assert.match(items.at(-1).reason, new RegExp(`possibly published.*ID ${LIVE_ID}`));
    assert.equal(items.some((event) => event.status === "failed"), false);
  });

  it("marks a plain result timeout as uncertain instead of failed", async () => {
    const { calls, events, output } = await publishWith(async () => {
      const error = new Error("Publishing result was not confirmed");
      error.name = "TimeoutError";
      throw error;
    });
    assert.deepEqual(calls, ["publish"]);
    assert.equal(JSON.parse(output.stdout[0]).status, "uncertain");
    const last = events.filter((event) => event.type === "item").at(-1);
    assert.equal(last.status, "uncertain");
    assert.match(last.reason, /possibly published: TimeoutError: Publishing result was not confirmed; check own ads/);
  });

  it("keeps succeeded and adds a warning when only the ads list confirmed it", async () => {
    const { events, output } = await publishWith(async () => ({
      confirmedBy: "own-ads-list",
      adId: LIVE_ID,
      warnings: [`confirmation page was not recognized; ad ${LIVE_ID} was verified in the own ads list`],
    }));
    assert.deepEqual(JSON.parse(output.stdout[0]).counts, { changed: 1, failed: 0, total: 1 });
    assert.equal(JSON.parse(output.stdout[0]).status, "succeeded");
    const last = events.filter((event) => event.type === "item").at(-1);
    assert.equal(last.status, "done");
    assert.match(last.warnings[0], /verified in the own ads list/);
  });
});
