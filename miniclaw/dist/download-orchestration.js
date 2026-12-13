/*
 * SPDX-FileCopyrightText: © Sebastian Thomschke and contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * SPDX-ArtifactOfProjectHomePage: https://github.com/Second-Hand-Friends/kleinanzeigen-bot/
 */
import { extractAdIdFromAdUrl, publishedAdId, } from "./ad-identity.js";
import { isNumericIdSelector } from "./ad-selector.js";
import { hasErrorName } from "./value-guards.js";
import { shortReason } from "./progress.js";
export { extractAdIdFromAdUrl } from "./ad-identity.js";
const MAX_PLANNED_IDS = 500;
/** Planned item IDs in order, so an aborted run can name the unstarted ones. */
function plannedIds(ids) {
    return ids
        .filter((id) => Number.isSafeInteger(id) && id > 0)
        .slice(0, MAX_PLANNED_IDS);
}
function emitProgress(hook, event) {
    try {
        hook?.(event);
    }
    catch {
        // Progress reporting must never change the batch outcome.
    }
}
export function normalizeDownloadSelector(selector) {
    const selectorTokens = new Set(selector.split(",").map((entry) => entry.trim()).filter(Boolean));
    if (selectorTokens.has("all")) {
        return "all";
    }
    if (selectorTokens.size === 1) {
        return [...selectorTokens][0] ?? selector;
    }
    return selector;
}
export function publishedAdsById(publishedAds) {
    const adsById = new Map();
    for (const publishedAd of publishedAds) {
        const adId = publishedAdId(publishedAd.id);
        if (adId !== null) {
            adsById.set(adId, publishedAd);
        }
    }
    return adsById;
}
export function resolveDownloadAdActivity(adId, adsById) {
    const publishedAd = adsById.get(adId) ?? null;
    if (!publishedAd) {
        return { active: false, owned: false, publishedAd: null };
    }
    return {
        active: publishedAd.state === "active",
        owned: true,
        publishedAd,
    };
}
function savedAdIds(savedAds) {
    const ids = new Set();
    for (const savedAd of savedAds) {
        if (savedAd.ad.id !== null) {
            ids.add(savedAd.ad.id);
        }
    }
    return ids;
}
const BATCH_STOPPING_ERRORS = [
    "AbortError",
    "CaptchaEncountered",
    "IpRangeBlockedError",
    "LiveBrowserSessionDisabledError",
    "ManualActionRequiredError",
];
function event(source, status, adId, adUrl, extra = {}) {
    return { adId, adUrl, source, status, ...extra };
}
async function downloadResolvedAd({ adId, adUrl, adsById, downloadAd, downloadDir, navigateToAdPage, now = Date.now, onProgress, result, source, }) {
    result.targetCount += 1;
    const startedAt = now();
    emitProgress(onProgress, { type: "item", status: "started", id: adId });
    let exists;
    try {
        exists = await navigateToAdPage({ adId, adUrl, source });
    }
    catch (error) {
        // Navigation errors keep stopping the batch as before; record them first.
        emitProgress(onProgress, {
            type: "item",
            status: "failed",
            id: adId,
            reason: `navigation failed: ${shortReason(error)}`,
            durationMs: now() - startedAt,
        });
        throw error;
    }
    if (!exists) {
        const reason = "ad page not found or not reachable";
        result.skipped += 1;
        result.events.push(event(source, "skipped-navigation", adId, adUrl, { reason }));
        emitProgress(onProgress, { type: "item", status: "skipped", id: adId, reason });
        return;
    }
    const resolved = resolveDownloadAdActivity(adId, adsById);
    let hookResult;
    try {
        hookResult = await downloadAd({
            ...resolved,
            adId,
            adUrl,
            downloadDir,
            source,
        });
    }
    catch (error) {
        const reason = shortReason(error) || "download failed";
        const durationMs = now() - startedAt;
        emitProgress(onProgress, { type: "item", status: "failed", id: adId, reason, durationMs });
        // One unreadable ad page must not cost the rest of the batch; session
        // boundaries (captcha, manual action, IP block, cancel) still stop it.
        if (BATCH_STOPPING_ERRORS.some((name) => hasErrorName(error, name))) {
            throw error;
        }
        result.events.push(event(source, "failed", adId, adUrl, { durationMs, reason }));
        return;
    }
    const durationMs = now() - startedAt;
    const warnings = (hookResult?.warnings ?? [])
        .map((warning) => shortReason(warning))
        .filter(Boolean);
    result.downloaded += 1;
    result.events.push(event(source, "downloaded", adId, adUrl, {
        durationMs,
        ...(warnings.length ? { warnings } : {}),
    }));
    emitProgress(onProgress, {
        type: "item",
        status: "done",
        id: adId,
        durationMs,
        ...(warnings.length ? { warnings } : {}),
    });
}
async function runOverviewDownload(selector, result, { downloadAd, downloadDir, extractOwnAdsUrls, navigateToAdPage, now, onProgress, publishedAds = [], savedAds = [], }) {
    const adsById = publishedAdsById(publishedAds);
    emitProgress(onProgress, { type: "phase", phase: "overview" });
    const ownAdUrls = await extractOwnAdsUrls({ downloadDir });
    const savedIds = selector === "new" ? savedAdIds(savedAds) : new Set();
    result.total = ownAdUrls.length;
    emitProgress(onProgress, {
        type: "phase",
        phase: "items",
        total: ownAdUrls.length,
        ids: plannedIds(ownAdUrls.map((adUrl) => extractAdIdFromAdUrl(adUrl))),
    });
    for (const adUrl of ownAdUrls) {
        const adId = extractAdIdFromAdUrl(adUrl);
        if (adId === -1) {
            const reason = "ad URL without a valid ID";
            result.skipped += 1;
            result.events.push(event(selector, "skipped-invalid-id", null, adUrl, { reason }));
            emitProgress(onProgress, { type: "item", status: "skipped", id: null, reason });
            continue;
        }
        if (savedIds.has(adId)) {
            const reason = "already downloaded (selector new)";
            result.skipped += 1;
            result.events.push(event(selector, "skipped-saved", adId, adUrl, { reason }));
            emitProgress(onProgress, { type: "item", status: "skipped", id: adId, reason });
            continue;
        }
        await downloadResolvedAd({
            adId,
            adUrl,
            adsById,
            downloadAd,
            downloadDir,
            navigateToAdPage,
            now,
            onProgress,
            result,
            source: selector,
        });
    }
}
async function runNumericDownload(selector, result, { downloadAd, downloadDir, navigateToAdPage, now, onProgress, publishedAds = [], }) {
    const adsById = publishedAdsById(publishedAds);
    const ids = selector.split(",").map((entry) => Number.parseInt(entry, 10));
    result.total = ids.length;
    emitProgress(onProgress, {
        type: "phase",
        phase: "items",
        total: ids.length,
        ids: plannedIds(ids),
    });
    for (const adId of ids) {
        await downloadResolvedAd({
            adId,
            adUrl: null,
            adsById,
            downloadAd,
            downloadDir,
            navigateToAdPage,
            now,
            onProgress,
            result,
            source: "numeric",
        });
    }
}
export async function runDownloadAdsBatch(options) {
    const selector = normalizeDownloadSelector(options.selector);
    const result = {
        downloaded: 0,
        events: [],
        selector,
        skipped: 0,
        targetCount: 0,
        total: 0,
    };
    if (selector === "all" || selector === "new") {
        await runOverviewDownload(selector, result, options);
        return result;
    }
    if (isNumericIdSelector(selector)) {
        await runNumericDownload(selector, result, options);
    }
    return result;
}
