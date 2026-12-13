import { type BrowserSession, type BrowserSessionDriver } from "./browser-session.js";
import { type LoginOptions } from "./auth.js";
import { type DownloadAdHook, type ExtractOwnAdsUrlsHook, type NavigateToAdPageHook } from "./download-orchestration.js";
import { type ExtendAdContext } from "./extend-orchestration.js";
import { type Ad } from "./model/ad-model.js";
import { type Config } from "./model/config-model.js";
import { type TimingRecorder } from "./timing-collector.js";
import { type PublishResultMode } from "./publish-form/publish-form-submit-flow.js";
import { type PublishAdFormOptions, type PublishAdFormResult, type PublishingFormController } from "./publish-form/publish-form-types.js";
import { type PublishedAd } from "./published-ads.js";
import { type CapturePublishError, type DeleteAdHook, type PublishAttemptContext, type PublishingResultContext, type PublishingResultOutcome } from "./publish-orchestration.js";
import { WebController } from "./web-primitives.js";
export type BrowserPublishController = PublishingFormController & Pick<WebController, "webAwait" | "webRequest" | "webText"> & {
    readonly page?: {
        url?: string;
    };
};
export type BrowserPublishFormOptions = Pick<PublishAdFormOptions, "autoRestart" | "captchaDetectionTimeout" | "confirmationTimeout" | "dismissConsentBanner" | "imageUploadTimeout" | "onManualCaptcha" | "onPaymentForm" | "quickDomTimeout" | "restartDelaySeconds" | "scrollPageDown" | "waitForConfirmation" | "waitForImageUpload">;
export interface BrowserPublishUpdateSideEffects {
    captureError?: CapturePublishError;
    close(): Promise<void>;
    deleteAd: DeleteAdHook;
    downloadAd: DownloadAdHook;
    extendAd(context: ExtendAdContext): Promise<boolean>;
    extractOwnAdsUrls: ExtractOwnAdsUrlsHook;
    fetchPublishedAds(): Promise<PublishedAd[]>;
    navigateToAdPage: NavigateToAdPageHook;
    publishAd(context: PublishAttemptContext): Promise<void>;
    updateAd(context: PublishAttemptContext): Promise<void>;
    waitForPublishingResult(context: PublishingResultContext): Promise<PublishingResultOutcome>;
}
export interface CreateBrowserPublishUpdateSideEffectsOptions extends BrowserPublishFormOptions {
    allowLiveBrowser?: boolean;
    command?: string;
    configPath?: string;
    controller?: BrowserPublishController;
    diagnosticsDir?: string;
    driver?: BrowserSessionDriver;
    loginBeforeCommands?: boolean;
    loginOptions?: Omit<LoginOptions, "rootUrl">;
    logFilePath?: string | null;
    now?: () => Date;
    publishingResultTimeout?: number;
    paginationInitialTimeout?: number;
    paginationFollowUpTimeout?: number;
    rootUrl?: string;
    saveAdConfig?: (adFile: string, adConfig: Record<string, unknown>) => Promise<void>;
    saveDraft?: boolean;
    fillOnly?: boolean;
    session?: BrowserSession;
    sessionTimeout?: number;
    strictPublishedAds?: boolean;
    timingCollector?: TimingRecorder & {
        flush?: () => string | null;
    };
    webControllerOptions?: ConstructorParameters<typeof WebController>[1];
    workspaceBrowserProfileDir?: string | null;
    publishAdFormImpl?: (controller: PublishingFormController, ad: Ad, options: PublishAdFormOptions) => Promise<PublishAdFormResult>;
}
export interface WaitForPublishingResultOptions {
    adId: number | null;
    fetchAds: () => Promise<PublishedAd[]>;
    knownIds: ReadonlySet<number>;
    /** Seconds after which a known ID is looked up in the own ads list. */
    listCheckAfter?: number;
    /** "update" submits changes to an existing ad. Defaults to "publish". */
    mode?: PublishResultMode;
    /**
     * Update only: the title the own ads list showed before the submit. The
     * list only proves an update when it now shows the submitted, different
     * title.
     */
    previousTitle?: string | null;
    rootUrl: string;
    timeout: number;
    title: string;
}
/**
 * Confirm a submitted publish/update by any page signal (confirmation URL,
 * success page or text, the ad page, a redirect to the own ads, the older
 * review status) or by the own published ads list. The form was already
 * submitted, so a missing confirmation is reported as uncertain, never as a
 * failure to retry.
 */
export declare function waitForPublishingResult(controller: Pick<BrowserPublishController, "webExecute" | "webSleep">, options: WaitForPublishingResultOptions): Promise<PublishingResultOutcome>;
export declare function createBrowserPublishUpdateSideEffects(config: Config, { allowLiveBrowser, command, configPath, controller, diagnosticsDir, driver, loginBeforeCommands, loginOptions, logFilePath, now, publishingResultTimeout, paginationFollowUpTimeout, paginationInitialTimeout, rootUrl, saveAdConfig, saveDraft, fillOnly, session, sessionTimeout, strictPublishedAds, timingCollector, webControllerOptions, workspaceBrowserProfileDir, publishAdFormImpl, ...formOptions }?: CreateBrowserPublishUpdateSideEffectsOptions): Promise<BrowserPublishUpdateSideEffects>;
