import { type Ad, type AdInput } from "./model/ad-model.js";
import { Config } from "./model/config-model.js";
export interface LoadedAd {
    filePath: string;
    relativePath: string;
    ad: Ad;
    raw: AdInput;
}
export interface LoadAdsOptions {
    configPath: string;
    config: Config;
    selector: string;
    adFileOverrides?: string[];
    ignoreInactive?: boolean;
    excludeAdsWithId?: boolean;
    now?: Date;
    /**
     * Strict publish-form length limits (default). Download bookkeeping passes
     * `false` so a saved older ad with a long title cannot block `--ads=new`.
     */
    enforceLengthLimits?: boolean;
    /**
     * What to do with an ad file that fails validation. "skip" (default) leaves
     * it out with a warning, so one broken or over-long ad never blocks the
     * other ads of a run. "throw" fails the run (used by verify).
     */
    invalidAds?: "skip" | "throw";
}
export declare function findAdFiles(configPath: string, config: Config): Promise<string[]>;
export declare function isDueForRepublication(ad: Ad, now?: Date): boolean;
export declare function isChangedAd(raw: AdInput, ad: Ad): boolean;
export declare function loadSelectedAds({ configPath, config, selector, adFileOverrides, ignoreInactive, excludeAdsWithId, now, enforceLengthLimits, invalidAds, }: LoadAdsOptions): Promise<LoadedAd[]>;
