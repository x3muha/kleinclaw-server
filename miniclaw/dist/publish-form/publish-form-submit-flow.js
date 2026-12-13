/*
 * SPDX-FileCopyrightText: © Sebastian Thomschke and contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * SPDX-ArtifactOfProjectHomePage: https://github.com/Second-Hand-Friends/kleinanzeigen-bot/
 */
import { AdUpdateStrategy } from "../model/ad-model.js";
import { isRecord } from "../value-guards.js";
import { By, TimeoutError } from "../web-primitives.js";
import { callPageScript, DRAFT_SAVED_PAGE_SCRIPT, FORM_VALIDATION_ERRORS_SCRIPT, IDLESS_SUCCESS_PAGE_SCRIPT, PUBLISH_RESULT_PAGE_SCRIPT, } from "../web/page-scripts.js";
import { CAPTCHA_IFRAME_SELECTOR, CONFIRMATION_URL_FRAGMENT, DRAFT_BUTTON_XPATH, IMPRINT_GUIDANCE_SUBMIT_ID, NO_IMAGE_HINT_BUTTON_XPATH, PAYMENT_FORM_ID, SUBMIT_BUTTON_XPATH, TRACKING_SCRIPT_TEXT_JS, VISIBILITY_UPSELL_SKIP_BUTTON_XPATH, } from "./publish-form-constants.js";
import { AdFormValidationError, CaptchaEncountered, PublishSubmissionUncertainError, } from "./publish-form-errors.js";
import { clickElement, } from "./publish-form-element-helpers.js";
export async function checkAndWaitForCaptcha(controller, { autoRestart = false, captchaDetectionTimeout, isLoginPage = true, onManualCaptcha, restartDelaySeconds = null, scrollPageDown, } = {}) {
    const captchaElement = await controller.webProbe(By.CSS_SELECTOR, CAPTCHA_IFRAME_SELECTOR, { timeout: captchaDetectionTimeout });
    if (captchaElement === null) {
        return false;
    }
    if (!isLoginPage && autoRestart) {
        throw new CaptchaEncountered(restartDelaySeconds);
    }
    if (!isLoginPage && scrollPageDown) {
        await scrollPageDown();
    }
    if (onManualCaptcha) {
        await onManualCaptcha();
    }
    return true;
}
export function parseConfirmationAdId(url) {
    if (!url.includes(CONFIRMATION_URL_FRAGMENT)) {
        return null;
    }
    const parsed = new URL(url, "https://www.kleinanzeigen.de");
    const adId = parsed.searchParams.get("adId");
    if (!adId || !/^\d+$/.test(adId)) {
        return null;
    }
    const numericAdId = Number.parseInt(adId, 10);
    return Number.isFinite(numericAdId) ? numericAdId : null;
}
export async function recoverAdIdFromRedirect(controller) {
    let referrer = "";
    try {
        referrer = String(await controller.webExecute("document.referrer") ?? "");
    }
    catch (error) {
        if (!(error instanceof TimeoutError)) {
            throw error;
        }
    }
    const referrerAdId = parseConfirmationAdId(referrer);
    if (referrerAdId !== null) {
        return referrerAdId;
    }
    try {
        const scriptContent = String(await controller.webExecute(TRACKING_SCRIPT_TEXT_JS) ?? "");
        const match = /p-anzeige-aufgeben-bestaetigung\.html\?adId=(\d+)/
            .exec(scriptContent);
        return match ? Number.parseInt(match[1], 10) : null;
    }
    catch (error) {
        if (error instanceof TimeoutError) {
            return null;
        }
        throw error;
    }
}
async function waitForCondition(controller, condition, timeout = 30) {
    const deadline = Date.now() + timeout * 1000;
    do {
        if (await condition()) {
            return;
        }
        await controller.webSleep(500, 800);
    } while (Date.now() < deadline);
    throw new TimeoutError("Condition not met");
}
async function formValidationErrors(controller) {
    try {
        const errors = await controller.webExecute(callPageScript(FORM_VALIDATION_ERRORS_SCRIPT));
        return Array.isArray(errors) ? errors.map(String) : [];
    }
    catch (error) {
        if (error instanceof TimeoutError) {
            return [];
        }
        throw error;
    }
}
async function isIdlessPublishSuccess(controller) {
    try {
        return await controller.webExecute(callPageScript(IDLESS_SUCCESS_PAGE_SCRIPT)) === true;
    }
    catch {
        return false;
    }
}
// The update success marker only counts when the referrer is the edit page
// of the submitted ad.
export async function isUpdateSuccessPage(controller, rootUrl, adId) {
    if (adId === null) {
        return false;
    }
    let snapshot;
    try {
        snapshot = await controller.webExecute("({pageType: window.pageType, referrer: document.referrer})");
    }
    catch {
        return false;
    }
    if (!isRecord(snapshot)) {
        return false;
    }
    return isEditAdSuccess(snapshot.pageType, snapshot.referrer, rootUrl, adId);
}
// "EditAdSuccess" is the known update success pageType. It only counts when
// the referrer is the edit page of the submitted ad.
function isEditAdSuccess(pageType, referrerHref, rootUrl, adId) {
    if (adId === null || pageType !== "EditAdSuccess" || typeof referrerHref !== "string") {
        return false;
    }
    try {
        const referrer = new URL(referrerHref);
        const root = new URL(rootUrl);
        const ids = referrer.searchParams.getAll("adId");
        return referrer.origin === root.origin &&
            referrer.pathname === "/p-anzeige-bearbeiten.html" &&
            ids.length === 1 &&
            /^\d+$/.test(ids[0]) &&
            Number(ids[0]) === adId;
    }
    catch {
        return false;
    }
}
async function handlePostSubmitPrompts(controller, ad, { onPaymentForm, quickDomTimeout, } = {}) {
    const imprintButton = await controller.webProbe(By.ID, IMPRINT_GUIDANCE_SUBMIT_ID, { timeout: quickDomTimeout });
    if (imprintButton !== null) {
        await clickElement(imprintButton, "Unable to submit imprint guidance");
    }
    if (ad.images.length === 0) {
        const imageHintButton = await controller.webProbe(By.XPATH, NO_IMAGE_HINT_BUTTON_XPATH, { timeout: quickDomTimeout });
        if (imageHintButton !== null) {
            await clickElement(imageHintButton, "Unable to confirm publish without image");
        }
    }
    const visibilityUpsellSkipButton = await controller.webProbe(By.XPATH, VISIBILITY_UPSELL_SKIP_BUTTON_XPATH, { timeout: quickDomTimeout });
    if (visibilityUpsellSkipButton !== null) {
        await clickElement(visibilityUpsellSkipButton, "Unable to continue without paid visibility upsell");
    }
    const paymentForm = await controller.webProbe(By.ID, PAYMENT_FORM_ID, { timeout: quickDomTimeout });
    if (paymentForm !== null && onPaymentForm) {
        await onPaymentForm();
    }
}
export async function submitAdForm(controller, ad, options = {}) {
    const { configuredAdId = null, confirmationTimeout = 30, mode = AdUpdateStrategy.Replace, recoverIdlessAdId, rootUrl = "https://www.kleinanzeigen.de", } = options;
    await controller.webClick(By.XPATH, SUBMIT_BUTTON_XPATH);
    // After the click only an explicit form rejection proves a failure.
    const state = { adId: null, errors: [], idless: false };
    const idlessSuccess = async () => (mode === AdUpdateStrategy.Modify &&
        await isUpdateSuccessPage(controller, rootUrl, configuredAdId)) ||
        await isIdlessPublishSuccess(controller);
    try {
        state.errors = await formValidationErrors(controller);
        if (state.errors.length === 0) {
            await handlePostSubmitPrompts(controller, ad, options);
            const settled = async () => {
                const url = String(await controller.webExecute("window.location.href"));
                state.adId = parseConfirmationAdId(url);
                if (state.adId !== null) {
                    return true;
                }
                if (await idlessSuccess()) {
                    state.idless = true;
                    return true;
                }
                state.errors = await formValidationErrors(controller);
                return state.errors.length > 0;
            };
            if (options.waitForConfirmation) {
                await options.waitForConfirmation(settled, { timeout: confirmationTimeout });
            }
            else {
                await waitForCondition(controller, settled, confirmationTimeout);
            }
        }
    }
    catch (error) {
        if (!(error instanceof TimeoutError)) {
            throw error;
        }
        let recovered = null;
        try {
            recovered = mode === AdUpdateStrategy.Modify && await idlessSuccess()
                ? configuredAdId
                : options.recoverAdId
                    ? await options.recoverAdId()
                    : await recoverAdIdFromRedirect(controller);
        }
        catch {
            recovered = null;
        }
        if (recovered === null) {
            throw new PublishSubmissionUncertainError();
        }
        return recovered;
    }
    if (state.errors.length > 0) {
        throw new AdFormValidationError(state.errors);
    }
    if (state.adId !== null) {
        return state.adId;
    }
    if (mode === AdUpdateStrategy.Modify) {
        if (configuredAdId === null) {
            throw new PublishSubmissionUncertainError("update succeeded but the configured ad ID is missing");
        }
        return configuredAdId;
    }
    const recovered = recoverIdlessAdId
        ? await recoverIdlessAdId().catch(() => null)
        : null;
    if (recovered === null) {
        throw new PublishSubmissionUncertainError("publish succeeded but no ad ID could be recovered");
    }
    return recovered;
}
async function draftPageState(controller) {
    try {
        const state = await controller.webExecute(callPageScript(DRAFT_SAVED_PAGE_SCRIPT));
        if (isRecord(state)) {
            return { path: String(state.path ?? ""), saved: state.saved === true };
        }
    }
    catch (error) {
        if (!(error instanceof TimeoutError)) {
            throw error;
        }
    }
    return { path: "", saved: false };
}
// Clicks "Entwurf speichern" instead of submitting. The draft counts as
// saved only after a new positive confirmation on the form or known listings
// destination; navigation alone (including login/error redirects) proves nothing.
// Form errors fail like a submit. A timeout is not retried, since a
// draft may already exist.
export async function saveDraftForm(controller, options = {}) {
    const { confirmationTimeout = 30 } = options;
    // A saved-draft text already on the form page proves nothing.
    const before = await draftPageState(controller);
    const formPath = before.path;
    await controller.webClick(By.XPATH, DRAFT_BUTTON_XPATH);
    const state = { errors: [], path: formPath, saved: false };
    try {
        state.errors = await formValidationErrors(controller);
        if (state.errors.length === 0) {
            const settled = async () => {
                const page = await draftPageState(controller);
                state.path = page.path || state.path;
                if (page.saved && !before.saved &&
                    (page.path === formPath || page.path === "/m-meine-anzeigen.html")) {
                    state.saved = true;
                    return true;
                }
                state.errors = await formValidationErrors(controller);
                return state.errors.length > 0;
            };
            if (options.waitForConfirmation) {
                await options.waitForConfirmation(settled, { timeout: confirmationTimeout });
            }
            else {
                await waitForCondition(controller, settled, confirmationTimeout);
            }
        }
    }
    catch (error) {
        if (!(error instanceof TimeoutError)) {
            throw error;
        }
        throw new PublishSubmissionUncertainError(`draft save was not confirmed within ${confirmationTimeout}s ` +
            "(no positive confirmation); check the drafts in the " +
            "Kleinanzeigen profile before retrying");
    }
    if (state.errors.length > 0) {
        throw new AdFormValidationError(state.errors);
    }
    if (!state.saved) {
        throw new PublishSubmissionUncertainError("draft save has no positive confirmation; check drafts manually before retrying");
    }
    return { path: state.path };
}
const CONFIRMATION_PATH = "/p-anzeige-aufgeben-bestaetigung.html";
const MY_ADS_PATHS = new Set(["/m-meine-anzeigen.html", "/m-meine-anzeigen-verwalten.html"]);
// Known: "Geschafft!" + "Zu meinen Anzeigen" (redesigned success page, #83).
// Assumed variants, not seen live yet: "Deine Anzeige ist (jetzt) online",
// "Anzeige wurde (erfolgreich) aufgegeben/veröffentlicht", "Wir prüfen deine
// Anzeige". Negations ("nicht") never count.
const SUCCESS_TEXT_PATTERN = /^(?:(?:deine|die|ihre)\s+)?anzeige\s+(?:ist|wurde)\s+(?:jetzt\s+|nun\s+|erfolgreich\s+)*(?:online|aufgegeben|ver(?:ö|oe)ffentlicht)\b|^wir\s+pr(?:ü|ue)fen\s+(?:deine|ihre)\s+anzeige\b/i;
// Assumed pageType names of a publish confirmation (cf. "EditAdSuccess" for
// updates, which is known).
const PUBLISH_SUCCESS_PAGE_TYPE = /^Post-?Ad.*(?:Success|Confirm)/i;
/**
 * Classify the page after a publish submit. A signal that names an ad ID only
 * counts when it matches the known ID; a redirect to "Meine Anzeigen" counts
 * only when the submit already returned an ID.
 */
export function publishResultSignal(snapshot, { adId = null, mode = "publish", rootUrl = "https://www.kleinanzeigen.de" } = {}) {
    if (!isRecord(snapshot) || typeof snapshot.href !== "string") {
        return null;
    }
    let url;
    let root;
    try {
        url = new URL(snapshot.href);
        root = new URL(rootUrl);
    }
    catch {
        return null;
    }
    if (url.origin !== root.origin) {
        return null;
    }
    if (snapshot.checkingDone === true || snapshot.notCompleted === true) {
        return "review-status";
    }
    if (mode === "update") {
        // An update only counts by the confirmation page of the submitted ad
        // (live 2026-12-13: /p-anzeige-aufgeben-bestaetigung.html?adId=<id>
        // &uuid=...&edited=true), the older EditAdSuccess page, or a navigation
        // away from the edit form to the submitted ad or the own ads. Generic
        // success texts do not prove that changes were saved.
        if (adId !== null && url.pathname === CONFIRMATION_PATH) {
            const ids = url.searchParams.getAll("adId");
            if (ids.length === 1 && /^\d+$/.test(ids[0]) && Number(ids[0]) === adId) {
                return "update-confirmation-url";
            }
        }
        if (isEditAdSuccess(snapshot.pageType, snapshot.referrer, rootUrl, adId)) {
            return "update-success-page";
        }
        const updatedAdPage = /^\/s-anzeige\/[^/]+\/(\d+)-/.exec(url.pathname);
        if (updatedAdPage && adId !== null && Number(updatedAdPage[1]) === adId) {
            return "ad-page";
        }
        if (adId !== null && MY_ADS_PATHS.has(url.pathname)) {
            return "my-ads-redirect";
        }
        return null;
    }
    if (url.pathname === CONFIRMATION_PATH) {
        const ids = url.searchParams.getAll("adId");
        if (ids.length === 1 && /^\d+$/.test(ids[0]) &&
            (adId === null || Number(ids[0]) === adId)) {
            return "confirmation-url";
        }
    }
    const adPage = /^\/s-anzeige\/[^/]+\/(\d+)-/.exec(url.pathname);
    if (adPage && adId !== null && Number(adPage[1]) === adId) {
        return "ad-page";
    }
    const headings = Array.isArray(snapshot.headings)
        ? snapshot.headings.filter((value) => typeof value === "string")
        : [];
    if (snapshot.manageAdsControl === true &&
        headings.some((value) => /^Geschafft!?$/.test(value.trim()))) {
        return "success-page";
    }
    if (headings.some((value) => !/\bnicht\b/i.test(value) && SUCCESS_TEXT_PATTERN.test(value.trim()))) {
        return "success-text";
    }
    if (typeof snapshot.pageType === "string" && PUBLISH_SUCCESS_PAGE_TYPE.test(snapshot.pageType)) {
        return "page-type";
    }
    if (adId !== null && MY_ADS_PATHS.has(url.pathname)) {
        return "my-ads-redirect";
    }
    return null;
}
/** Read and classify the current page; unreadable pages count as no signal. */
export async function checkPublishingResult(controller, options = {}) {
    let snapshot;
    try {
        snapshot = await controller.webExecute(callPageScript(PUBLISH_RESULT_PAGE_SCRIPT));
    }
    catch {
        return null;
    }
    return publishResultSignal(snapshot, options);
}
