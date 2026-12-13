/*
 * SPDX-FileCopyrightText: © Jens Bergmann and contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * SPDX-ArtifactOfProjectHomePage: https://github.com/Second-Hand-Friends/kleinanzeigen-bot/
 */
import fs from "node:fs";
import { validateLoopbackDebuggingHost } from "./browser/browser-arguments.js";
import { buildBrowserSessionPlan, writeInitialPrefs, } from "./browser/browser-session-plan.js";
import { connectCdpBrowser, launchCdpBrowser, } from "./browser/cdp-adapter.js";
import { activeProgress } from "./progress.js";
const reportedPlanWarnings = new Set();
/**
 * Report browser-plan warnings (e.g. the CDP attach sandbox notice) once per
 * process as clearly labeled warnings: one `[warning] ...` stderr line and one
 * progress notice. They are information for the operator, never the reason a
 * run failed.
 */
export function reportBrowserPlanWarnings(warnings, write = (line) => console.error(line)) {
    for (const raw of warnings) {
        const message = raw.replace(/^WARNING:\s*/i, "").trim();
        if (!message || reportedPlanWarnings.has(message))
            continue;
        reportedPlanWarnings.add(message);
        write(`[warning] ${message}`);
        activeProgress().emit({ type: "warning", kind: "notice", source: "browser", message });
    }
}
/** Test hook: forget which plan warnings were already reported. */
export function resetReportedBrowserPlanWarnings() {
    reportedPlanWarnings.clear();
}
export class LiveBrowserSessionDisabledError extends Error {
    constructor() {
        super("Live browser sessions are disabled. Pass allowLiveBrowser: true " +
            "only from an explicitly approved manual run.");
        this.name = "LiveBrowserSessionDisabledError";
    }
}
function defaultDriver() {
    return {
        connectCdpBrowser: (endpointURL, options) => connectCdpBrowser(endpointURL, {
            timeoutMs: options?.timeout,
        }),
        launchBrowser: (plan, options) => launchCdpBrowser(plan, {
            timeoutMs: options?.timeout,
        }),
    };
}
function isBrowserSessionPlan(value) {
    return (typeof value === "object" &&
        value !== null &&
        "mode" in value &&
        "browserArgs" in value &&
        "remoteHost" in value);
}
function firstContext(browser) {
    const [context] = browser.contexts();
    if (!context) {
        throw new Error("Connected browser has no default context");
    }
    return context;
}
function ensureProfilePrefs(plan) {
    if (!plan.profileDir || !plan.preferencesFile) {
        return;
    }
    fs.mkdirSync(plan.profileDir, { recursive: true });
    if (!fs.existsSync(plan.preferencesFile)) {
        writeInitialPrefs(plan.preferencesFile);
    }
}
async function closeBrowserSession(browser, context) {
    if (browser) {
        await browser.close();
    }
    else {
        await context.close();
    }
}
export async function createBrowserSession(source, { allowLiveBrowser = false, cwd, defaultUserDataDir = null, driver = defaultDriver(), timeout, ensureProfilePrefs: shouldEnsureProfilePrefs = true, } = {}) {
    if (!allowLiveBrowser) {
        throw new LiveBrowserSessionDisabledError();
    }
    const plan = isBrowserSessionPlan(source)
        ? source
        : buildBrowserSessionPlan(source, { cwd, defaultUserDataDir });
    if (plan.mode !== "connect" && plan.mode !== "launch") {
        throw new Error("Browser session mode must be connect or launch");
    }
    const remoteHost = validateLoopbackDebuggingHost(plan.remoteHost);
    reportBrowserPlanWarnings(plan.warnings);
    let browser = null;
    let context;
    if (plan.mode === "connect") {
        if (!Number.isInteger(plan.remotePort) || plan.remotePort < 1 || plan.remotePort > 65535) {
            throw new Error("Remote browser session plan is missing a valid remotePort");
        }
        browser = await driver.connectCdpBrowser("http://" + remoteHost + ":" + plan.remotePort, timeout === undefined ? undefined : { timeout: timeout * 1000 });
        try {
            context = firstContext(browser);
        }
        catch (error) {
            await browser.disconnect?.().catch(() => undefined);
            throw error;
        }
    }
    else {
        if (shouldEnsureProfilePrefs)
            ensureProfilePrefs(plan);
        context = await driver.launchBrowser(plan, timeout === undefined ? undefined : { timeout: timeout * 1000 });
        browser = context.browser?.() ?? null;
    }
    let page;
    try {
        // Never adopt or navigate an existing tab, including operator login tabs.
        page = await context.newPage();
    }
    catch (error) {
        if (plan.mode === "connect")
            await browser?.disconnect?.().catch(() => undefined);
        else
            await closeBrowserSession(browser, context).catch(() => undefined);
        throw error;
    }
    let closed = false;
    return {
        mode: plan.mode,
        browser,
        context,
        page,
        plan,
        close: async () => {
            if (closed)
                return;
            closed = true;
            if (plan.mode === "connect") {
                try {
                    await page.close?.();
                }
                finally {
                    await browser?.disconnect?.();
                }
            }
            else {
                await closeBrowserSession(browser, context);
            }
        },
    };
}
