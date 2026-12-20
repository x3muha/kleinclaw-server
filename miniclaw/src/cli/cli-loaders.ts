import path from "node:path";

import { normalizeDownloadSelector } from "../download-orchestration.js";
import { loadConfigFile } from "../io.js";
import { type Config } from "../model/config-model.js";
import { type LoadedAd, loadSelectedAds } from "../selection.js";
import { isNumericIdSelector } from "../ad-selector.js";
import { type Workspace } from "../workspace.js";
import { type ParsedArgs } from "./cli-types.js";

export interface LoadedSideEffectAds {
  ads: LoadedAd[];
  config: Config;
}

export interface LoadedDownloadCommand {
  config: Config;
  downloadDir: string;
  effectiveSelector: string;
  savedAds: LoadedAd[];
}

// --save-draft takes every --ad-file ad, inactive ones included, but only
// new ads: a draft of an ad with an ID would duplicate it.
export function assertSaveDraftAds(ads: readonly LoadedAd[]): void {
  const withId = ads.filter((loadedAd) => (loadedAd.ad.id ?? null) !== null);
  if (withId.length) {
    throw new Error(
      "Invalid --save-draft selection: only new ads without an ID can be " +
        `saved as drafts; ${withId.map((loadedAd) =>
          `${loadedAd.relativePath} has ID ${loadedAd.ad.id}`).join(", ")}.`,
    );
  }
}

// An explicit ID that matches no local ad must fail the run instead of
// ending as a silent no-op (live 2026-12-20: delete reported "no_op").
export function assertExplicitIdsFound(
  parsed: Pick<ParsedArgs, "command" | "adsSelector">,
  ads: readonly LoadedAd[],
): void {
  if (parsed.command !== "delete" || !isNumericIdSelector(parsed.adsSelector)) {
    return;
  }
  const found = new Set(ads.map((entry) => entry.ad.id));
  const missing = parsed.adsSelector.split(",").map((entry) => entry.trim())
    .filter((entry) => entry && !found.has(Number(entry)));
  if (missing.length > 0) {
    throw new Error(
      `No local ad file with ID ${missing.join(", ")}; download it first or check the ID.`,
    );
  }
}

export function assertFillOnlyAds(ads: readonly LoadedAd[]): void {
  if (ads.length !== 1 || (ads[0]?.ad.id ?? null) !== null) {
    throw new Error("Invalid --fill-only selection: exactly one new ad without an ID is required.");
  }
}

export async function loadSideEffectAds(
  parsed: ParsedArgs,
): Promise<LoadedSideEffectAds> {
  const config = await loadConfigFile(parsed.configPath);
  const ads = await loadSelectedAds({
    configPath: parsed.configPath,
    config,
    selector: parsed.adsSelector,
    adFileOverrides: parsed.adFileOverrides,
    excludeAdsWithId: true,
    ...(parsed.saveDraft || parsed.fillOnly ? { ignoreInactive: false } : {}),
    // extend/delete never submit ad content, so title/description limits
    // cannot affect them.
    ...(parsed.command === "extend" || parsed.command === "delete"
      ? { enforceLengthLimits: false }
      : {}),
    // Deleting explicit IDs must not depend on the local active flag: a
    // paused or reserved ad is often inactive locally (live 2026-12-20).
    ...(parsed.command === "delete" ? { ignoreInactive: false } : {}),
  });
  assertExplicitIdsFound(parsed, ads);
  if (parsed.saveDraft) {
    assertSaveDraftAds(ads);
  }
  if (parsed.fillOnly) assertFillOnlyAds(ads);
  return { ads, config };
}

export function resolveDownloadDir(
  config: Config,
  configPath: string,
  workspace: Workspace,
): string {
  const trimmedDir = config.download.dir.trim();
  if (trimmedDir === "downloaded-ads") {
    return workspace.downloadDir;
  }
  return path.resolve(path.dirname(configPath), trimmedDir);
}

export async function loadDownloadCommand(
  parsed: ParsedArgs,
  workspace: Workspace,
): Promise<LoadedDownloadCommand> {
  const config = await loadConfigFile(parsed.configPath);
  const effectiveSelector = normalizeDownloadSelector(parsed.adsSelector);
  const savedAds = effectiveSelector === "new"
    ? await loadSelectedAds({
      configPath: parsed.configPath,
      config,
      selector: "all",
      adFileOverrides: parsed.adFileOverrides,
      ignoreInactive: false,
      excludeAdsWithId: false,
      // Only the saved IDs matter here; a long-title ad saved by an earlier
      // download must not block the next `--ads=new` run.
      enforceLengthLimits: false,
    })
    : [];
  return {
    config,
    downloadDir: resolveDownloadDir(config, parsed.configPath, workspace),
    effectiveSelector,
    savedAds,
  };
}
