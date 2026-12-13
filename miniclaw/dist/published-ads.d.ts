export type PublishedAd = Record<string, unknown> & {
    id: unknown;
    state: unknown;
};
export type PublishedAdsWebRequest = (url: string) => Promise<unknown>;
export interface FetchPublishedAdsOptions {
    rootUrl?: string;
    strict?: boolean;
    maxPageLimit?: number;
}
export declare class PublishedAdsFetchIncompleteError extends Error {
    constructor(message: string);
}
export declare function publishedAdsPageUrl(rootUrl: string, page: number): string;
export declare function fetchPublishedAds(webRequest: PublishedAdsWebRequest, { rootUrl, strict, maxPageLimit, }?: FetchPublishedAdsOptions): Promise<PublishedAd[]>;
export declare function recoverNewPublishedAdId(fetchAds: () => Promise<PublishedAd[]>, { knownIds, sleep, title, }: {
    knownIds: ReadonlySet<number>;
    sleep: (ms: number) => Promise<void>;
    title: string;
}): Promise<number | null>;
/**
 * The submitted ad in the own published ads: by its known ID, else the single
 * exact-title ad that is not among `knownIds`. Ambiguous title matches give
 * null, so a lookalike never confirms a publish.
 */
export declare function findSubmittedPublishedAd(ads: readonly PublishedAd[], { adId, knownIds, title, }: {
    adId: number | null;
    knownIds: ReadonlySet<number>;
    title: string;
}): number | null;
