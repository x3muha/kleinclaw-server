// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { toAd } from "../dist/model/ad-normalization.js";
import {
  CARRIER_CODE_BY_OPTION,
  SIZE_INFO_BY_CARRIER_CODE,
} from "../dist/model/shipping.js";
import { configureSellDirectly } from "../dist/publish-form/publish-form-core-fields.js";
import {
  SHIPPING_DIALOG_DONE_BUTTON_XPATH,
  SHIPPING_DIALOG_NEXT_BUTTON_XPATH,
  SHIPPING_OTHER_METHODS_XPATH,
} from "../dist/publish-form/publish-form-constants.js";
import { setShipping } from "../dist/publish-form/publish-form-shipping-fields.js";
import { By, TimeoutError } from "../dist/web-primitives.js";

const DIALOG = '//*[self::dialog or @role="dialog"]';
const SIZE_RADIO = (size) => `${DIALOG}//input[@type="radio" and @value='${size}']`;
const CARRIER = (code) => `${DIALOG}//input[@type="checkbox" and @value='${code}']`;
const CARRIERS_BY_SIZE = {
  SMALL: ["HERMES_001", "HERMES_002", "DHL_001"],
  MEDIUM: ["HERMES_003", "DHL_002"],
  LARGE: ["HERMES_004", "DHL_003", "DHL_004", "DHL_005"],
};

/*
 * Stateful shipping dialog as the owner describes it: the dialog opens on the
 * Kleinanzeigen shipping pane, "Andere Versandmethoden" leads to the package
 * sizes, "Weiter" to the carriers of that size, "Fertig" closes it. The
 * `checked` attribute is stale on purpose (always present): only the live
 * property (isChecked) tells the truth, like a React-controlled input.
 */
function shippingDialog({ defaultChecked = true, stuck = [] } = {}) {
  const events = [];
  const state = { pane: "closed", size: null, carriers: {}, done: null };
  const element = (isChecked, onClick) => ({
    attrs: { checked: "" },
    isChecked: async () => isChecked(),
    async click() { onClick?.(); },
  });
  const controller = {
    async webCheck() { return false; },
    async webClick(type, value) {
      events.push(value);
      if (value === "ad-shipping-options") state.pane = "start";
      else if (state.pane === "sizes" && value.includes('@type="radio"')) {
        state.size = /@value='(\w+)'/.exec(value)[1];
      } else if (value === SHIPPING_DIALOG_NEXT_BUTTON_XPATH) {
        assert.equal(state.pane, "sizes");
        state.pane = "carriers";
        state.carriers = Object.fromEntries(CARRIERS_BY_SIZE[state.size].map((code) => [code, defaultChecked]));
      } else if (state.pane === "carriers" && value.includes('@type="checkbox"')) {
        const code = /@value='(\w+)'/.exec(value)[1];
        if (!stuck.includes(code)) state.carriers[code] = !state.carriers[code];
      } else if (value === SHIPPING_DIALOG_DONE_BUTTON_XPATH) {
        state.done = { size: state.size, carriers: { ...state.carriers } };
        state.pane = "closed";
      }
    },
    async webFind(type, value) {
      if (state.pane === "sizes" && value.includes('@type="radio"')) {
        const size = /@value='(\w+)'/.exec(value)[1];
        return element(() => state.size === size);
      }
      if (state.pane === "carriers" && value.includes('@type="checkbox"')) {
        const code = /@value='(\w+)'/.exec(value)[1];
        if (!(code in state.carriers)) throw new TimeoutError(`no ${code}`);
        return element(() => state.carriers[code]);
      }
      throw new TimeoutError(`not found: ${value}`);
    },
    async webProbe(type, value) {
      if (type !== By.XPATH) return null;
      if (state.pane === "start" && value === SHIPPING_OTHER_METHODS_XPATH) {
        return element(() => false, () => {
          events.push("Andere Versandmethoden");
          state.pane = "sizes";
        });
      }
      if (state.pane === "sizes" && value.includes('@type="radio"')) return element(() => false);
      return null;
    },
    async webSelectButtonCombobox() { throw new Error("no PRO combobox expected"); },
    async webSleep() {},
  };
  return { controller, events, state };
}

const shippingAd = (options) => ({
  shippingCosts: null,
  shippingOptions: options,
  shippingType: "SHIPPING",
});

describe("miniclaw Kleinanzeigen shipping carriers", () => {
  it("maps DHL_5 to 'DHL Paket bis 5 kg' (DHL_002) in size Mittel/MEDIUM and DHL_2 to Klein/SMALL", () => {
    assert.equal(CARRIER_CODE_BY_OPTION.DHL_5, "DHL_002");
    assert.deepEqual(SIZE_INFO_BY_CARRIER_CODE.DHL_002, ["Mittel", "MEDIUM"]);
    assert.equal(CARRIER_CODE_BY_OPTION.DHL_2, "DHL_001");
    assert.deepEqual(SIZE_INFO_BY_CARRIER_CODE.DHL_001, ["Klein", "SMALL"]);
  });

  it("DHL_5: Andere Versandmethoden -> Mittel -> only DHL_002, Hermes unticked", async () => {
    const { controller, events, state } = shippingDialog();
    await setShipping(controller, shippingAd(["DHL_5"]));
    assert.deepEqual(state.done, {
      size: "MEDIUM",
      carriers: { HERMES_003: false, DHL_002: true },
    });
    assert.deepEqual(events, [
      "ad-shipping-enabled-yes",
      "ad-shipping-options",
      "Andere Versandmethoden",
      SIZE_RADIO("MEDIUM"),
      SHIPPING_DIALOG_NEXT_BUTTON_XPATH,
      CARRIER("HERMES_003"),
      SHIPPING_DIALOG_DONE_BUTTON_XPATH,
    ]);
  });

  it("DHL_2: Klein with only DHL_001 (what the Gira ad used on 2026-12-13)", async () => {
    const { controller, state } = shippingDialog();
    await setShipping(controller, shippingAd(["DHL_2"]));
    assert.deepEqual(state.done, {
      size: "SMALL",
      carriers: { HERMES_001: false, HERMES_002: false, DHL_001: true },
    });
  });

  it("ticks DHL_002 even when the stale checked attribute claims it is ticked", async () => {
    const { controller, state } = shippingDialog({ defaultChecked: false });
    await setShipping(controller, shippingAd(["DHL_5"]));
    assert.deepEqual(state.done.carriers, { HERMES_003: false, DHL_002: true });
  });

  it("fails instead of publishing a wrong carrier set", async () => {
    const { controller, state } = shippingDialog({ stuck: ["HERMES_003"] });
    await assert.rejects(
      setShipping(controller, shippingAd(["DHL_5"])),
      /Shipping carriers not set as configured \(HERMES_003\); wanted only DHL_002/,
    );
    assert.equal(state.done, null);
  });

  it("rejects carriers of two package sizes", async () => {
    const { controller } = shippingDialog();
    await assert.rejects(
      setShipping(controller, shippingAd(["DHL_2", "DHL_5"])),
      /only specify shipping options for one package size/,
    );
  });

  it("accepts shipping_costs null with shipping_options DHL_5 and sell_directly true", () => {
    const ad = toAd({
      title: "Gira KNX Dimmaktor 4fach 2174 00 / I03 REG 230V LED",
      description: "Beschreibung",
      category: "161/168",
      price: 120,
      price_type: "NEGOTIABLE",
      shipping_type: "SHIPPING",
      shipping_costs: null,
      shipping_options: ["DHL_5"],
      sell_directly: true,
    });
    assert.equal(ad.shippingCosts, null);
    assert.deepEqual(ad.shippingOptions, ["DHL_5"]);
    assert.equal(ad.sellDirectly, true);
  });

  it("enables direct buy for shipping + NEGOTIABLE + sell_directly", async () => {
    const clicks = [];
    await configureSellDirectly({
      async webCheck() { return false; },
      async webClick(type, value) { clicks.push(value); },
      async webProbe(type, value) { return value === "ad-buy-now-true" ? {} : null; },
    }, { priceType: "NEGOTIABLE", sellDirectly: true, shippingType: "SHIPPING", type: "OFFER" });
    assert.deepEqual(clicks, ["ad-buy-now-true"]);
  });
});
