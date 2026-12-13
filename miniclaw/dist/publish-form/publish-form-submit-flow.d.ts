import { type CaptchaOptions, type PublishingFormController, type PublishingImagesAd, type SaveDraftResult, type SubmitAdOptions } from "./publish-form-types.js";
export declare function checkAndWaitForCaptcha(controller: Pick<PublishingFormController, "webProbe">, { autoRestart, captchaDetectionTimeout, isLoginPage, onManualCaptcha, restartDelaySeconds, scrollPageDown, }?: CaptchaOptions): Promise<boolean>;
export declare function parseConfirmationAdId(url: string): number | null;
export declare function recoverAdIdFromRedirect(controller: Pick<PublishingFormController, "webExecute">): Promise<number | null>;
export declare function isUpdateSuccessPage(controller: Pick<PublishingFormController, "webExecute">, rootUrl: string, adId: number | null): Promise<boolean>;
export declare function submitAdForm(controller: Pick<PublishingFormController, "webClick" | "webExecute" | "webProbe" | "webSleep">, ad: Pick<PublishingImagesAd, "images">, options?: SubmitAdOptions): Promise<number>;
export declare function saveDraftForm(controller: Pick<PublishingFormController, "webClick" | "webExecute" | "webSleep">, options?: Pick<SubmitAdOptions, "confirmationTimeout" | "waitForConfirmation">): Promise<SaveDraftResult>;
export interface PublishResultPageSnapshot {
    checkingDone?: unknown;
    headings?: unknown;
    href?: unknown;
    manageAdsControl?: unknown;
    notCompleted?: unknown;
    pageType?: unknown;
    referrer?: unknown;
}
export type PublishResultSignal = "ad-page" | "confirmation-url" | "review-status" | "my-ads-redirect" | "page-type" | "success-page" | "success-text" | "update-confirmation-url" | "update-success-page";
/** What was submitted: a new ad (publish) or changes to an existing ad. */
export type PublishResultMode = "publish" | "update";
/**
 * Classify the page after a publish submit. A signal that names an ad ID only
 * counts when it matches the known ID; a redirect to "Meine Anzeigen" counts
 * only when the submit already returned an ID.
 */
export declare function publishResultSignal(snapshot: PublishResultPageSnapshot | null | undefined, { adId, mode, rootUrl }?: {
    adId?: number | null;
    mode?: PublishResultMode;
    rootUrl?: string;
}): PublishResultSignal | null;
/** Read and classify the current page; unreadable pages count as no signal. */
export declare function checkPublishingResult(controller: Pick<PublishingFormController, "webExecute">, options?: {
    adId?: number | null;
    mode?: PublishResultMode;
    rootUrl?: string;
}): Promise<PublishResultSignal | null>;
