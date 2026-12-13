/*
 * SPDX-FileCopyrightText: © Sebastian Thomschke and contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * SPDX-ArtifactOfProjectHomePage: https://github.com/Second-Hand-Friends/kleinanzeigen-bot/
 */
import path from "node:path";
import { createBrowserSession, } from "./browser-session.js";
import { login as loginToKleinanzeigen, } from "./auth.js";
import { AdUpdateStrategy, applyAutoPriceReduction, } from "./model/ad-model.js";
import { saveDataFile } from "./io.js";
import { publishAdForm, } from "./publish-form.js";
import { checkPublishingResult, } from "./publish-form/publish-form-submit-flow.js";
import { fetchPublishedAds, findSubmittedPublishedAd, recoverNewPublishedAdId, } from "./published-ads.js";
import { PublishResultUncertainError } from "./publish-form/publish-form-errors.js";
import { extractOwnAdUrls, } from "./publish-side-effects/publish-side-effects-ad-overview.js";
import { deletePublishedAd, } from "./publish-side-effects/publish-side-effects-delete-hook.js";
import { downloadAdWithBrowser, navigateToDownloadedAdPage, } from "./publish-side-effects/publish-side-effects-download-hook.js";
import { extendPublishedAd, } from "./publish-side-effects/publish-side-effects-extend-hook.js";
import { createLoginDiagnosticsCapture, createPublishDiagnosticsCapture, createTimingCollector, } from "./publish-side-effects/publish-side-effects-factory-support.js";
import { WebController, } from "./web-primitives.js";
function listedTitle(ads, adId) {
    const entry = ads.find((ad) => String(ad.id) === String(adId));
    return entry && typeof entry.title === "string" ? decodeListedTitle(entry.title) : null;
}
function decodeListedTitle(title) {
    return title
        .replace(/&quot;/g, '"')
        .replace(/&#0?39;|&apos;/g, "'")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&amp;/g, "&");
}
// An existing ad is always in the own ads list, so for an update the list
// only counts with a visible change: the title moved from the previous value
// to the submitted one. Text-only or price-only changes cannot be proven here.
function updateProvenByList(ads, options) {
    if (options.adId === null || typeof options.previousTitle !== "string") {
        return null;
    }
    const previous = decodeListedTitle(options.previousTitle);
    if (previous === options.title) {
        return null;
    }
    return listedTitle(ads, options.adId) === options.title ? options.adId : null;
}
async function verifyInOwnAds(options) {
    let ads;
    try {
        ads = await options.fetchAds();
    }
    catch {
        return null;
    }
    if (options.mode === "update") {
        const updated = updateProvenByList(ads, options);
        if (updated === null) {
            return null;
        }
        return {
            confirmedBy: "own-ads-list",
            adId: updated,
            warnings: [
                `update success page was not recognized; ad ${updated} shows the new title in the own ads list`,
            ],
        };
    }
    const found = findSubmittedPublishedAd(ads, options);
    if (found === null) {
        return null;
    }
    return {
        confirmedBy: "own-ads-list",
        adId: found,
        warnings: [
            `confirmation page was not recognized; ad ${found} was verified in the own ads list`,
        ],
    };
}
/**
 * Confirm a submitted publish/update by any page signal (confirmation URL,
 * success page or text, the ad page, a redirect to the own ads, the older
 * review status) or by the own published ads list. The form was already
 * submitted, so a missing confirmation is reported as uncertain, never as a
 * failure to retry.
 */
export async function waitForPublishingResult(controller, options) {
    const startedAt = Date.now();
    const deadline = startedAt + options.timeout * 1000;
    const listCheckAfterMs = (options.listCheckAfter ?? Math.min(15, options.timeout / 2)) * 1000;
    let listChecked = false;
    do {
        const signal = await checkPublishingResult(controller, {
            adId: options.adId,
            mode: options.mode ?? "publish",
            rootUrl: options.rootUrl,
        });
        if (signal) {
            return { confirmedBy: signal, adId: options.adId };
        }
        if (options.adId !== null && !listChecked && Date.now() - startedAt >= listCheckAfterMs) {
            listChecked = true;
            const verified = await verifyInOwnAds(options);
            if (verified) {
                return verified;
            }
        }
        await controller.webSleep(500, 800);
    } while (Date.now() < deadline);
    const verified = await verifyInOwnAds(options);
    if (verified) {
        return verified;
    }
    if (options.mode === "update") {
        throw new PublishResultUncertainError(options.adId, `no update success page within ${options.timeout}s and no visible change in the own ads list`, "update");
    }
    throw new PublishResultUncertainError(options.adId, `no confirmation within ${options.timeout}s and not found in the own ads list`);
}
async function runPublishForm(controller, context, mode, { formOptions, now, publishAdFormImpl, rootUrl, saveAdConfig, saveDraft = false, }) {
    if (saveDraft) {
        const result = await (publishAdFormImpl ?? publishAdForm)(controller, context.ad, {
            ...formOptions,
            adFile: context.adFile,
            mode,
            now,
            rootUrl,
            saveDraft: true,
        });
        console.error(`Draft saved for ${context.relativePath}; ` +
            `final page path: ${result.draft?.path || "unknown"}`);
        return null;
    }
    applyAutoPriceReduction(context.ad, {
        mode,
        now: now(),
    });
    // Snapshot the published IDs, so a success page without an ID can be
    // resolved to the one new ad afterwards.
    const fetchStrict = () => fetchPublishedAds((url) => controller.webRequest(url), { rootUrl, strict: true });
    let knownIds = null;
    if (mode === AdUpdateStrategy.Replace) {
        try {
            knownIds = new Set((await fetchStrict()).map((ad) => Number(ad.id)));
        }
        catch {
            knownIds = null;
        }
    }
    const result = await (publishAdFormImpl ?? publishAdForm)(controller, context.ad, {
        ...formOptions,
        adConfig: context.raw,
        adFile: context.adFile,
        mode,
        now,
        recoverIdlessAdId: async () => knownIds === null
            ? null
            : recoverNewPublishedAdId(fetchStrict, {
                knownIds,
                sleep: (ms) => controller.webSleep(ms, ms),
                title: context.ad.title,
            }),
        rootUrl,
        saveAdConfig,
    });
    return typeof result?.adId === "number" ? result.adId : null;
}
export async function createBrowserPublishUpdateSideEffects(config, { allowLiveBrowser = false, command = "browser", configPath, controller, diagnosticsDir, driver, loginBeforeCommands = true, loginOptions, logFilePath, now = () => new Date(), publishingResultTimeout, paginationFollowUpTimeout, paginationInitialTimeout, rootUrl = "https://www.kleinanzeigen.de", saveAdConfig = saveDataFile, saveDraft = false, fillOnly = false, session, sessionTimeout, strictPublishedAds = false, timingCollector, webControllerOptions, workspaceBrowserProfileDir = null, publishAdFormImpl, ...formOptions } = {}) {
    if (fillOnly && saveDraft)
        throw new Error("fillOnly and saveDraft are mutually exclusive");
    const timeouts = config.timeouts;
    const resolvedFormOptions = {
        ...formOptions,
        captchaDetectionTimeout: formOptions.captchaDetectionTimeout ??
            timeouts.resolve("captchaDetection"),
        confirmationTimeout: formOptions.confirmationTimeout ??
            timeouts.resolve("publishingConfirmation"),
        imageUploadTimeout: formOptions.imageUploadTimeout ?? timeouts.resolve("imageUpload"),
        quickDomTimeout: formOptions.quickDomTimeout ?? timeouts.resolve("quickDom"),
    };
    const resolvedPaginationFollowUpTimeout = paginationFollowUpTimeout ?? timeouts.resolve("paginationFollowUp");
    const resolvedPaginationInitialTimeout = paginationInitialTimeout ?? timeouts.resolve("paginationInitial");
    const resolvedPublishingResultTimeout = publishingResultTimeout ?? timeouts.resolve("publishingResult");
    const resolvedSessionTimeout = sessionTimeout ?? timeouts.resolve("chromeRemoteDebugging");
    const activeTimingCollector = timingCollector ?? createTimingCollector(config, {
        command,
        configPath,
        diagnosticsDir,
        now,
    });
    const resolvedWebControllerOptions = {
        ...webControllerOptions,
        defaultTimeout: webControllerOptions?.defaultTimeout ?? timeouts.resolve("default"),
        timeoutConfig: webControllerOptions?.timeoutConfig ?? timeouts,
        timingCollector: webControllerOptions?.timingCollector ?? activeTimingCollector,
    };
    const activeSession = session ?? (controller
        ? null
        : await createBrowserSession(config, {
            allowLiveBrowser,
            cwd: configPath ? path.dirname(configPath) : undefined,
            defaultUserDataDir: workspaceBrowserProfileDir,
            driver,
            timeout: resolvedSessionTimeout,
        }));
    // Only an attached browser can outlive this command without leaving an
    // unmanaged launched process. Never retain/reuse an unrelated operator tab.
    if (fillOnly && (!activeSession || activeSession.mode !== "connect" ||
        typeof activeSession.browser?.disconnect !== "function")) {
        await activeSession?.close();
        throw new Error("fillOnly requires a connected browser session with an owned review tab");
    }
    let reviewTabRetained = false;
    let closed = false;
    // IDs returned by the submit, per ad file, for the publishing result check.
    const submittedAdIds = new Map();
    const activeController = controller ??
        new WebController(activeSession.page, resolvedWebControllerOptions);
    const loginDiagnostics = createLoginDiagnosticsCapture(config, {
        configPath,
        controller: activeController,
        diagnosticsDir,
        logFilePath,
        now,
    });
    const publishDiagnostics = createPublishDiagnosticsCapture(config, {
        configPath,
        controller: activeController,
        diagnosticsDir,
        logFilePath,
        now,
    });
    try {
        if (loginBeforeCommands) {
            await loginToKleinanzeigen(activeController, config.login, {
                captchaDetectionTimeout: resolvedFormOptions.captchaDetectionTimeout,
                emailVerificationTimeout: timeouts.resolve("emailVerification"),
                loginDetectionTimeout: timeouts.resolve("loginDetection"),
                onManualCaptcha: resolvedFormOptions.onManualCaptcha,
                pageLoadTimeout: timeouts.resolve("pageLoad"),
                quickDomTimeout: resolvedFormOptions.quickDomTimeout,
                rootUrl,
                smsVerificationTimeout: timeouts.resolve("smsVerification"),
                ...loginOptions,
                captureDiagnostics: loginOptions?.captureDiagnostics ?? loginDiagnostics,
            });
        }
    }
    catch (error) {
        activeTimingCollector?.flush?.();
        if (activeSession) {
            try {
                await activeSession.close();
            }
            catch {
                // Preserve the login failure; cleanup is best-effort here.
            }
        }
        throw error;
    }
    return {
        captureError: publishDiagnostics,
        close: async () => {
            if (closed)
                return;
            closed = true;
            activeTimingCollector?.flush?.();
            if (reviewTabRetained) {
                // Intentional transfer of our newly created tab to the human. Release
                // CDP only; normal/failure paths still close the owned tab via session.
                await activeSession.browser.disconnect();
            }
            else if (activeSession) {
                await activeSession.close();
            }
        },
        deleteAd: (context) => deletePublishedAd(activeController, rootUrl, context),
        downloadAd: (context) => downloadAdWithBrowser(config, activeController, context),
        extendAd: (context) => extendPublishedAd(activeController, rootUrl, context, {
            confirmationTimeout: resolvedFormOptions.confirmationTimeout,
            paginationFollowUpTimeout: resolvedPaginationFollowUpTimeout,
            paginationInitialTimeout: resolvedPaginationInitialTimeout,
            quickDomTimeout: resolvedFormOptions.quickDomTimeout,
        }),
        extractOwnAdsUrls: () => extractOwnAdUrls(activeController, rootUrl, {
            paginationFollowUpTimeout: resolvedPaginationFollowUpTimeout,
            paginationInitialTimeout: resolvedPaginationInitialTimeout,
        }),
        fetchPublishedAds: () => fetchPublishedAds((url) => activeController.webRequest(url), { rootUrl, strict: strictPublishedAds }),
        navigateToAdPage: (context) => navigateToDownloadedAdPage(activeController, rootUrl, context),
        publishAd: async (context) => {
            if (fillOnly) {
                if (closed || reviewTabRetained)
                    throw new Error("Review tab was already handed off or closed");
                if ((context.ad.id ?? null) !== null || context.mode !== AdUpdateStrategy.Replace) {
                    throw new Error("fillOnly works only for new ads without an ID");
                }
                const result = await (publishAdFormImpl ?? publishAdForm)(activeController, context.ad, {
                    ...resolvedFormOptions, adFile: context.adFile,
                    mode: AdUpdateStrategy.Replace, rootUrl, fillOnly: true,
                });
                if (result.filled !== true || result.adId !== null || result.draft) {
                    throw new Error("fillOnly did not return a filled, unpublished form");
                }
                reviewTabRetained = true;
                return;
            }
            submittedAdIds.delete(context.adFile);
            submittedAdIds.set(context.adFile, await runPublishForm(activeController, context, AdUpdateStrategy.Replace, {
                formOptions: resolvedFormOptions,
                now,
                publishAdFormImpl,
                rootUrl,
                saveAdConfig,
                saveDraft,
            }));
        },
        updateAd: async (context) => {
            submittedAdIds.delete(context.adFile);
            submittedAdIds.set(context.adFile, await runPublishForm(activeController, context, AdUpdateStrategy.Modify, {
                formOptions: resolvedFormOptions,
                now,
                publishAdFormImpl,
                rootUrl,
                saveAdConfig,
            }));
        },
        waitForPublishingResult: (context) => {
            const adId = submittedAdIds.get(context.adFile) ?? context.ad.id ?? null;
            const update = context.mode === AdUpdateStrategy.Modify;
            const previous = update && adId !== null
                ? context.publishedAds
                    .find((ad) => String(ad.id) === String(adId))
                : undefined;
            return waitForPublishingResult(activeController, {
                adId,
                mode: update ? "update" : "publish",
                previousTitle: typeof previous?.title === "string" ? previous.title : null,
                fetchAds: () => fetchPublishedAds((url) => activeController.webRequest(url), { rootUrl, strict: false }),
                knownIds: new Set(context.publishedAds
                    .map((ad) => Number(ad.id))
                    .filter((id) => Number.isSafeInteger(id))),
                rootUrl,
                timeout: resolvedPublishingResultTimeout,
                title: context.ad.title,
            });
        },
    };
}
