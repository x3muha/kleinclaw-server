/*
 * SPDX-FileCopyrightText: © Sebastian Thomschke and contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * SPDX-ArtifactOfProjectHomePage: https://github.com/Second-Hand-Friends/kleinanzeigen-bot/
 */

import {
  extractAdIdFromAdUrl,
  publishedAdId,
} from "./ad-identity.js";
import { isNumericIdSelector } from "./ad-selector.js";
import { type PublishedAdState } from "./publish-orchestration.js";
import { type LoadedAd } from "./selection.js";
import { hasErrorName } from "./value-guards.js";
import { type ProgressEvent, shortReason } from "./progress.js";

export { extractAdIdFromAdUrl } from "./ad-identity.js";

export interface DownloadPublishedAdState extends PublishedAdState {}

export interface ResolvedDownloadAdActivity {
  active: boolean;
  owned: boolean;
  publishedAd: DownloadPublishedAdState | null;
}

export interface DownloadAdContext extends ResolvedDownloadAdActivity {
  adId: number;
  adUrl: string | null;
  downloadDir: string;
  source: DownloadSelectorMode;
}

export interface DownloadNavigationContext {
  adId: number;
  adUrl: string | null;
  source: DownloadSelectorMode;
}

export interface ExtractOwnAdsUrlsContext {
  downloadDir: string;
}

export interface DownloadAdHookResult {
  /** Non-fatal findings for this ad (the ad was saved). */
  warnings?: readonly string[];
}

export type DownloadAdHook = (
  context: DownloadAdContext,
) => Promise<DownloadAdHookResult | void> | DownloadAdHookResult | void;

export type ExtractOwnAdsUrlsHook = (
  context: ExtractOwnAdsUrlsContext,
) => Promise<readonly string[]> | readonly string[];

export type NavigateToAdPageHook = (
  context: DownloadNavigationContext,
) => Promise<boolean | void> | boolean | void;

export type DownloadSelectorMode = "all" | "new" | "numeric";

export type DownloadBatchEventStatus =
  | "downloaded"
  | "failed"
  | "skipped-invalid-id"
  | "skipped-navigation"
  | "skipped-saved";

export interface DownloadBatchEvent {
  adId: number | null;
  adUrl: string | null;
  durationMs?: number;
  reason?: string;
  source: DownloadSelectorMode;
  status: DownloadBatchEventStatus;
  warnings?: string[];
}

export type DownloadProgressHook = (event: ProgressEvent) => void;

export interface DownloadBatchResult {
  downloaded: number;
  events: DownloadBatchEvent[];
  selector: string;
  skipped: number;
  targetCount: number;
  total: number;
}

export interface DownloadAdsBatchOptions {
  downloadAd: DownloadAdHook;
  downloadDir: string;
  extractOwnAdsUrls: ExtractOwnAdsUrlsHook;
  navigateToAdPage: NavigateToAdPageHook;
  now?: () => number;
  onProgress?: DownloadProgressHook;
  publishedAds?: readonly DownloadPublishedAdState[];
  savedAds?: readonly LoadedAd[];
  selector: string;
}

const MAX_PLANNED_IDS = 500;

/** Planned item IDs in order, so an aborted run can name the unstarted ones. */
function plannedIds(ids: readonly number[]): number[] {
  return ids
    .filter((id) => Number.isSafeInteger(id) && id > 0)
    .slice(0, MAX_PLANNED_IDS);
}

function emitProgress(hook: DownloadProgressHook | undefined, event: ProgressEvent): void {
  try {
    hook?.(event);
  } catch {
    // Progress reporting must never change the batch outcome.
  }
}

export function normalizeDownloadSelector(selector: string): string {
  const selectorTokens = new Set(
    selector.split(",").map((entry) => entry.trim()).filter(Boolean),
  );
  if (selectorTokens.has("all")) {
    return "all";
  }
  if (selectorTokens.size === 1) {
    return [...selectorTokens][0] ?? selector;
  }
  return selector;
}

export function publishedAdsById(
  publishedAds: readonly DownloadPublishedAdState[],
): Map<number, DownloadPublishedAdState> {
  const adsById = new Map<number, DownloadPublishedAdState>();
  for (const publishedAd of publishedAds) {
    const adId = publishedAdId(publishedAd.id);
    if (adId !== null) {
      adsById.set(adId, publishedAd);
    }
  }
  return adsById;
}

export function resolveDownloadAdActivity(
  adId: number,
  adsById: ReadonlyMap<number, DownloadPublishedAdState>,
): ResolvedDownloadAdActivity {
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

function savedAdIds(savedAds: readonly LoadedAd[]): Set<number> {
  const ids = new Set<number>();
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

function event(
  source: DownloadSelectorMode,
  status: DownloadBatchEventStatus,
  adId: number | null,
  adUrl: string | null,
  extra: { durationMs?: number; reason?: string; warnings?: string[] } = {},
): DownloadBatchEvent {
  return { adId, adUrl, source, status, ...extra };
}

async function downloadResolvedAd(
  {
    adId,
    adUrl,
    adsById,
    downloadAd,
    downloadDir,
    navigateToAdPage,
    now = Date.now,
    onProgress,
    result,
    source,
  }: {
    adId: number;
    adUrl: string | null;
    adsById: ReadonlyMap<number, DownloadPublishedAdState>;
    downloadAd: DownloadAdHook;
    downloadDir: string;
    navigateToAdPage: NavigateToAdPageHook;
    now?: () => number;
    onProgress?: DownloadProgressHook;
    result: DownloadBatchResult;
    source: DownloadSelectorMode;
  },
): Promise<void> {
  result.targetCount += 1;
  const startedAt = now();
  emitProgress(onProgress, { type: "item", status: "started", id: adId });
  let exists: boolean | void;
  try {
    exists = await navigateToAdPage({ adId, adUrl, source });
  } catch (error) {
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
  let hookResult: DownloadAdHookResult | void;
  try {
    hookResult = await downloadAd({
      ...resolved,
      adId,
      adUrl,
      downloadDir,
      source,
    });
  } catch (error) {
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

async function runOverviewDownload(
  selector: "all" | "new",
  result: DownloadBatchResult,
  {
    downloadAd,
    downloadDir,
    extractOwnAdsUrls,
    navigateToAdPage,
    now,
    onProgress,
    publishedAds = [],
    savedAds = [],
  }: DownloadAdsBatchOptions,
): Promise<void> {
  const adsById = publishedAdsById(publishedAds);
  emitProgress(onProgress, { type: "phase", phase: "overview" });
  const ownAdUrls = await extractOwnAdsUrls({ downloadDir });
  const savedIds = selector === "new" ? savedAdIds(savedAds) : new Set<number>();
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

async function runNumericDownload(
  selector: string,
  result: DownloadBatchResult,
  {
    downloadAd,
    downloadDir,
    navigateToAdPage,
    now,
    onProgress,
    publishedAds = [],
  }: DownloadAdsBatchOptions,
): Promise<void> {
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

export async function runDownloadAdsBatch(
  options: DownloadAdsBatchOptions,
): Promise<DownloadBatchResult> {
  const selector = normalizeDownloadSelector(options.selector);
  const result: DownloadBatchResult = {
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
