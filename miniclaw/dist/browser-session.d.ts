import { type BrowserSessionPlan } from "./browser/browser-session-plan.js";
import { BrowserConfig } from "./model/browser-login-config.js";
import { Config } from "./model/config-model.js";
/**
 * Report browser-plan warnings (e.g. the CDP attach sandbox notice) once per
 * process as clearly labeled warnings: one `[warning] ...` stderr line and one
 * progress notice. They are information for the operator, never the reason a
 * run failed.
 */
export declare function reportBrowserPlanWarnings(warnings: readonly string[], write?: (line: string) => void): void;
/** Test hook: forget which plan warnings were already reported. */
export declare function resetReportedBrowserPlanWarnings(): void;
export interface BrowserSessionPage {
    close?: () => Promise<void>;
}
export interface BrowserSessionContext {
    pages(): BrowserSessionPage[];
    newPage(): Promise<BrowserSessionPage>;
    close(): Promise<void>;
    browser?(): BrowserSessionBrowser | null;
}
export interface BrowserSessionBrowser {
    contexts(): BrowserSessionContext[];
    close(): Promise<void>;
    disconnect?(): Promise<void>;
}
export interface BrowserSessionDriver {
    connectCdpBrowser(endpointURL: string, options?: {
        timeout?: number;
    }): Promise<BrowserSessionBrowser>;
    launchBrowser(plan: BrowserSessionPlan, options?: {
        timeout?: number;
    }): Promise<BrowserSessionContext>;
}
export interface CreateBrowserSessionOptions {
    allowLiveBrowser?: boolean;
    cwd?: string;
    defaultUserDataDir?: string | null;
    driver?: BrowserSessionDriver;
    timeout?: number;
    ensureProfilePrefs?: boolean;
}
export interface BrowserSession {
    mode: BrowserSessionPlan["mode"];
    browser: BrowserSessionBrowser | null;
    context: BrowserSessionContext;
    page: BrowserSessionPage;
    plan: BrowserSessionPlan;
    close(): Promise<void>;
}
export declare class LiveBrowserSessionDisabledError extends Error {
    constructor();
}
export declare function createBrowserSession(source: Config | BrowserConfig | BrowserSessionPlan, { allowLiveBrowser, cwd, defaultUserDataDir, driver, timeout, ensureProfilePrefs: shouldEnsureProfilePrefs, }?: CreateBrowserSessionOptions): Promise<BrowserSession>;
