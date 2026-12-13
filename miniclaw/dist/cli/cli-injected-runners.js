import { runDeleteAdsBatch } from "../delete-orchestration.js";
import { runDownloadAdsBatch } from "../download-orchestration.js";
import { runExtendAdsBatch } from "../extend-orchestration.js";
import { saveDataFile } from "../io.js";
import { AdUpdateStrategy } from "../model/ad-model.js";
import { prepareCommand } from "./cli-parser.js";
import { assertFillOnlyAds } from "./cli-loaders.js";
import { isNumericIdSelector } from "../ad-selector.js";
import { isUncertainPublishError, runPublishAdsBatch, runUpdateAdsBatch, } from "../publish-orchestration.js";
import { ensureDirectory } from "../workspace.js";
import { activeProgress, findStaleDownloadFolders, shortReason, } from "../progress.js";
import { deleteDoneMessage, downloadDoneMessage, extendDoneMessage, noAdsMessage, saveDraftDoneMessage, setCountResult, setCommandResult, sideEffectDoneMessage, } from "./cli-messages.js";
import { loadDownloadCommand, loadSideEffectAds, } from "./cli-loaders.js";
async function loadInjectedSideEffectContext(parsed, sideEffects, loaded) {
    const { ads, config } = loaded ?? await loadSideEffectAds(parsed);
    if (!ads.length) {
        setCountResult(parsed, 0, 0, 0, noAdsMessage(parsed.command) ?? "DONE: No ads found.");
        return null;
    }
    const context = { ads, config, parsed };
    const publishedAds = await sideEffects.fetchPublishedAds(context);
    return { ads, config, publishedAds };
}
function hasSideEffectHandlers(sideEffects, names) {
    return names.every((name) => !!sideEffects?.[name]);
}
export function hasInjectedPublishUpdateHandlers(command, sideEffects) {
    if (!hasSideEffectHandlers(sideEffects, ["fetchPublishedAds"])) {
        return false;
    }
    if (command === "publish") {
        return !!sideEffects?.publishAd;
    }
    if (command === "update") {
        return !!sideEffects?.updateAd;
    }
    return false;
}
function progressId(ad, relativePath) {
    return ad.id ?? relativePath;
}
/**
 * Wrap a per-ad side-effect hook so every ad reports started/done/failed to
 * the progress file. Hooks returning `false` count as not changed.
 */
function withItemProgress(hook, { falseMeans } = {}) {
    return async (context) => {
        const progress = activeProgress();
        const id = progressId(context.ad, context.relativePath);
        const startedAt = Date.now();
        const attempt = typeof context.attempt === "number" ? { attempt: context.attempt } : {};
        progress.emit({ type: "item", status: "started", id, ...attempt });
        try {
            const value = await hook(context);
            const durationMs = Date.now() - startedAt;
            if (falseMeans && value === false) {
                progress.emit({ type: "item", status: "failed", id, reason: falseMeans, durationMs, ...attempt });
            }
            else {
                progress.emit({ type: "item", status: "done", id, durationMs, ...attempt });
            }
            return value;
        }
        catch (error) {
            progress.emit({
                type: "item",
                // A submit that may have gone through is not a failure to retry.
                status: isUncertainPublishError(error) ? "uncertain" : "failed",
                id,
                reason: shortReason(error) || "failed",
                durationMs: Date.now() - startedAt,
                ...attempt,
            });
            throw error;
        }
    };
}
/**
 * Publishing result checks run after a successful submit. A confirmation
 * keeps "done" (with warnings when only the own ads list confirmed it); any
 * failure turns the item "uncertain": the ad may be online, so it is never a
 * plain failure that invites a blind retry.
 */
function withResultProgress(hook) {
    if (!hook)
        return undefined;
    return async (context) => {
        const id = progressId(context.ad, context.relativePath);
        let outcome;
        try {
            outcome = await hook(context);
        }
        catch (error) {
            const reason = shortReason(error) || "publishing result check failed";
            activeProgress().emit({
                type: "item",
                status: "uncertain",
                id,
                reason: isUncertainPublishError(error)
                    ? reason
                    : `possibly published: ${reason}; check own ads before any retry (duplicate risk)`,
            });
            throw error;
        }
        if (outcome && outcome.warnings?.length) {
            activeProgress().emit({ type: "item", status: "done", id, warnings: outcome.warnings });
        }
        return outcome;
    };
}
export async function runInjectedPublishUpdateCommand(parsed, sideEffects, loaded) {
    // Adapted from Exashox ec13caf; bypass publishing orchestration and retries.
    if (parsed.fillOnly) {
        const prepared = prepareCommand(parsed);
        if (!prepared.ok)
            throw new Error(prepared.error ?? "Invalid fill-only request");
        const { ads } = loaded ?? await loadSideEffectAds(parsed);
        assertFillOnlyAds(ads);
        const selected = ads[0];
        await sideEffects.publishAd({
            ad: selected.ad, adFile: selected.filePath, attempt: 1,
            mode: AdUpdateStrategy.Replace, publishedAds: [],
            raw: selected.raw, relativePath: selected.relativePath,
        });
        setCommandResult(parsed, "filled", {
            message: "DONE: Filled one new ad form without submitting or saving. Review the retained browser tab; nothing was published.",
        });
        parsed.result.filledForms = 1;
        return 0;
    }
    const loadedContext = await loadInjectedSideEffectContext(parsed, sideEffects, loaded);
    if (!loadedContext) {
        return 0;
    }
    const { ads, config, publishedAds } = loadedContext;
    activeProgress().emit({ type: "phase", phase: "items", total: ads.length });
    const saveDraft = parsed.command === "publish" && parsed.saveDraft;
    const commonOptions = {
        captureError: sideEffects.captureError,
        publishedAds,
        sleep: sideEffects.sleep,
        // a draft is not published, so there is no result to wait for
        waitForPublishingResult: saveDraft
            ? undefined
            : withResultProgress(sideEffects.waitForPublishingResult),
    };
    const result = parsed.command === "publish"
        ? await runPublishAdsBatch(ads, {
            ...commonOptions,
            // a draft never replaces or deletes published ads
            deleteAd: saveDraft ? undefined : sideEffects.deleteAd,
            deleteOldAds: config.publishing.deleteOldAds,
            deleteOldAdsByTitle: config.publishing.deleteOldAdsByTitle,
            keepOldAds: saveDraft || parsed.keepOldAds,
            publishAd: withItemProgress(sideEffects.publishAd),
        })
        : await runUpdateAdsBatch(ads, {
            ...commonOptions,
            publishAd: withItemProgress(sideEffects.updateAd),
        });
    for (const event of result.events) {
        if (event.status === "post-publish-warning") {
            activeProgress().emit({
                type: "warning",
                kind: "notice",
                source: String(event.adId ?? parsed.command),
                message: `published, but a follow-up step failed: ${event.errorMessage ?? "unknown error"}`,
            });
        }
    }
    setCountResult(parsed, result.succeeded, result.failed, result.succeeded + result.failed + result.uncertain, saveDraft
        ? saveDraftDoneMessage(result.succeeded, result.failed)
        : sideEffectDoneMessage(parsed.command, result.succeeded, result.failed, result.uncertain), result.uncertain);
    if (saveDraft && parsed.result) {
        parsed.result.savedDrafts = result.succeeded;
    }
    return 0;
}
export function hasInjectedDeleteHandlers(command, sideEffects) {
    return command === "delete" &&
        hasSideEffectHandlers(sideEffects, ["fetchPublishedAds", "deleteAd"]);
}
export async function runInjectedDeleteCommand(parsed, sideEffects, loaded) {
    const loadedContext = await loadInjectedSideEffectContext(parsed, sideEffects, loaded);
    if (!loadedContext) {
        return 0;
    }
    const { ads, config, publishedAds } = loadedContext;
    activeProgress().emit({ type: "phase", phase: "items", total: ads.length });
    const result = await runDeleteAdsBatch(ads, {
        afterDelete: config.deleting.afterDelete,
        deleteAd: withItemProgress(sideEffects.deleteAd, {
            falseMeans: "not deleted (ad not found online or delete not confirmed)",
        }),
        deleteOldAdsByTitle: config.publishing.deleteOldAdsByTitle,
        publishedAds,
        saveAdConfig: saveDataFile,
    });
    const failed = Math.max(result.processed - result.deleted, 0);
    setCountResult(parsed, result.deleted, failed, result.processed, deleteDoneMessage(result.deleted, result.processed));
    return 0;
}
export function hasInjectedExtendHandlers(command, sideEffects) {
    return command === "extend" &&
        hasSideEffectHandlers(sideEffects, ["fetchPublishedAds", "extendAd"]);
}
export async function runInjectedExtendCommand(parsed, sideEffects, loaded) {
    const loadedContext = await loadInjectedSideEffectContext(parsed, sideEffects, loaded);
    if (!loadedContext) {
        return 0;
    }
    const { ads, publishedAds } = loadedContext;
    activeProgress().emit({ type: "phase", phase: "items", total: ads.length });
    const result = await runExtendAdsBatch(ads, {
        extendAd: withItemProgress(sideEffects.extendAd, {
            falseMeans: "not extended",
        }),
        publishedAds,
        saveAdConfig: saveDataFile,
    });
    const failed = Math.max(result.attempted - result.extended, 0);
    setCountResult(parsed, result.extended, failed, result.attempted, extendDoneMessage(result.extended, result.attempted));
    return 0;
}
export function hasInjectedDownloadHandlers(command, sideEffects) {
    return command === "download" &&
        hasSideEffectHandlers(sideEffects, [
            "downloadAd",
            "extractOwnAdsUrls",
            "fetchPublishedAds",
            "navigateToAdPage",
        ]);
}
/**
 * Report (never delete) leftovers of interrupted earlier runs. A staging
 * folder is replaced only when its own ad ID is downloaded again.
 *
 * Call this before the browser session starts: a previous run that is still
 * shutting down may remove its own staging folder meanwhile, and this run
 * stages into the same folder names later.
 */
export function reportStaleDownloadFolders(downloadDir) {
    const staleFolders = findStaleDownloadFolders(downloadDir);
    if (staleFolders.length) {
        activeProgress().emit({ type: "warning", kind: "stale_staging", entries: staleFolders });
    }
}
export async function runInjectedDownloadCommand(parsed, sideEffects, workspace, { staleFoldersReported = false } = {}) {
    const { config, downloadDir, effectiveSelector, savedAds } = await loadDownloadCommand(parsed, workspace);
    await ensureDirectory(downloadDir, "downloaded ads directory");
    if (!staleFoldersReported) {
        reportStaleDownloadFolders(downloadDir);
    }
    const strictPublishedAds = isNumericIdSelector(effectiveSelector);
    const context = {
        ads: savedAds,
        config,
        parsed,
        strictPublishedAds,
    };
    activeProgress().emit({ type: "phase", phase: "published_ads" });
    const publishedAds = await sideEffects.fetchPublishedAds(context);
    const result = await runDownloadAdsBatch({
        downloadAd: sideEffects.downloadAd,
        downloadDir,
        extractOwnAdsUrls: sideEffects.extractOwnAdsUrls,
        navigateToAdPage: sideEffects.navigateToAdPage,
        onProgress: (event) => activeProgress().emit(event),
        publishedAds,
        savedAds,
        selector: effectiveSelector,
    });
    for (const entry of result.events) {
        for (const warning of entry.warnings ?? []) {
            console.error(`[warning] ad ${entry.adId ?? "?"}: ${warning}`);
        }
    }
    const failed = Math.max(result.targetCount - result.downloaded, 0);
    setCountResult(parsed, result.downloaded, failed, result.targetCount, downloadDoneMessage(result.selector, result.downloaded, result.targetCount));
    return 0;
}
