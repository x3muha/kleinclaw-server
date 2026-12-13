/*
 * SPDX-FileCopyrightText: © Jens Bergmann and contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * SPDX-ArtifactOfProjectHomePage: https://github.com/Second-Hand-Friends/kleinanzeigen-bot/
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { validateLoopbackDebuggingHost } from "./browser-arguments.js";
import { CDP_POLL_MS, fetchJson, sleep, timeoutError, } from "./cdp-client.js";
import { CdpPage } from "./cdp-page.js";
function browserEndpoint(host, port) {
    return "http://" + validateLoopbackDebuggingHost(host) + ":" + port;
}
async function allocatePort(host = "127.0.0.1") {
    return await new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once("error", reject);
        server.listen(0, host, () => {
            const address = server.address();
            server.close(() => {
                if (address && typeof address === "object") {
                    resolve(address.port);
                }
                else {
                    reject(new Error("Failed to allocate browser debugging port"));
                }
            });
        });
    });
}
async function waitForEndpoint(endpoint, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    do {
        try {
            await fetchJson(`${endpoint}/json/version`, {
                timeoutMs: Math.min(1000, timeoutMs),
            });
            return;
        }
        catch (error) {
            lastError = error;
            await sleep(CDP_POLL_MS);
        }
    } while (Date.now() < deadline);
    throw timeoutError(`Browser process not reachable at ${endpoint}: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}
async function browserWebSocketUrl(endpoint, timeoutMs) {
    const version = await fetchJson(`${endpoint}/json/version`, { timeoutMs });
    const url = version.webSocketDebuggerUrl;
    if (typeof url !== "string" || !url) {
        throw new Error("Browser CDP endpoint did not expose webSocketDebuggerUrl");
    }
    return url;
}
async function listTargets(endpoint, timeoutMs) {
    return await fetchJson(`${endpoint}/json/list`, { timeoutMs });
}
async function createTarget(endpoint, timeoutMs) {
    return await fetchJson(`${endpoint}/json/new?${encodeURIComponent("about:blank")}`, { method: "PUT", timeoutMs });
}
async function initializedPagesFromTargets(endpoint, timeoutMs) {
    const targets = (await listTargets(endpoint, timeoutMs))
        .filter((target) => target.type === "page" && target.webSocketDebuggerUrl);
    const pages = targets.map((target) => new CdpPage(endpoint, target, timeoutMs));
    await Promise.all(pages.map((page) => page.init()));
    return pages;
}
export class CdpContext {
    endpoint;
    timeoutMs;
    owner;
    initialPages;
    openedPages = [];
    constructor(endpoint, timeoutMs, owner = null, initialPages = []) {
        this.endpoint = endpoint;
        this.timeoutMs = timeoutMs;
        this.owner = owner;
        this.initialPages = [...initialPages];
    }
    browser() {
        return this.owner;
    }
    async disconnect() {
        for (const page of [...this.openedPages.splice(0), ...this.initialPages.splice(0)]) {
            await page.dispose();
        }
    }
    pages() {
        return [...this.initialPages, ...this.openedPages];
    }
    async newPage() {
        const target = await createTarget(this.endpoint, this.timeoutMs);
        let page;
        try {
            const socket = new URL(target.webSocketDebuggerUrl ?? "");
            validateLoopbackDebuggingHost(socket.hostname);
            if (socket.protocol !== "ws:" || socket.port !== new URL(this.endpoint).port || socket.username || socket.password || socket.search || socket.hash) {
                throw new Error("CDP page target must use the same local debugging port without credentials");
            }
            page = new CdpPage(this.endpoint, target, this.timeoutMs);
            await page.init();
        }
        catch (error) {
            if (page)
                await page.close().catch(() => undefined);
            else if (target.id && /^[A-Za-z0-9_-]+$/.test(target.id)) {
                await fetchJson(this.endpoint + "/json/close/" + target.id, { timeoutMs: 2000 }).catch(() => undefined);
            }
            throw error;
        }
        this.openedPages.push(page);
        return page;
    }
    async close() {
        for (const page of this.openedPages.splice(0)) {
            await page.close();
        }
        for (const page of this.initialPages.splice(0)) {
            await page.dispose();
        }
    }
}
async function stopBrowserProcess(child) {
    if (!child?.pid)
        return;
    const signal = (name) => {
        try {
            if (process.platform === "win32")
                child.kill(name);
            else
                process.kill(-child.pid, name);
        }
        catch { /* Already stopped. */ }
    };
    signal("SIGTERM");
    await sleep(500);
    signal("SIGKILL");
}
export class CdpBrowser {
    process;
    temporaryProfileDir;
    context;
    constructor(endpoint, timeoutMs, process = null, initialPages = [], temporaryProfileDir = null) {
        this.process = process;
        this.temporaryProfileDir = temporaryProfileDir;
        this.context = new CdpContext(endpoint, timeoutMs, this, initialPages);
    }
    async disconnect() {
        await this.context.disconnect();
    }
    contexts() {
        return [this.context];
    }
    async close() {
        try {
            await this.context.close();
        }
        finally {
            await stopBrowserProcess(this.process);
            if (this.temporaryProfileDir) {
                await fs.rm(this.temporaryProfileDir, { recursive: true, force: true });
            }
        }
    }
}
export async function connectCdpBrowser(endpoint, { timeoutMs = 30000 } = {}) {
    const parsed = new URL(endpoint);
    validateLoopbackDebuggingHost(parsed.hostname);
    if (parsed.protocol !== "http:" || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== "/") {
        throw new Error("Expected a loopback HTTP CDP origin without credentials or URL parameters");
    }
    await waitForEndpoint(endpoint, timeoutMs);
    // Never inspect or enable CDP domains on existing operator tabs.
    return new CdpBrowser(endpoint, timeoutMs);
}
export async function launchCdpBrowser(plan, { timeoutMs = 30000 } = {}) {
    validateLoopbackDebuggingHost(plan.remoteHost);
    const port = await allocatePort(plan.remoteHost.replace(/^\[|\]$/g, ""));
    const endpoint = browserEndpoint(plan.remoteHost, port);
    const args = [
        ...plan.browserArgs,
        "--remote-debugging-address=" + plan.remoteHost.replace(/^\[|\]$/g, ""),
        `--remote-debugging-port=${port}`,
    ];
    if (plan.extensionPaths.length > 0) {
        for (const extensionPath of plan.extensionPaths) {
            try {
                await fs.access(extensionPath);
            }
            catch {
                throw new Error(`Configured extension-file [${extensionPath}] does not exist.`);
            }
        }
        args.push(`--load-extension=${plan.extensionPaths.join(",")}`);
    }
    // Never start against the host default profile when no profile was given.
    const temporaryProfileDir = plan.userDataDir ? null : await fs.mkdtemp(path.join(os.tmpdir(), "miniclaw-browser-"));
    args.push("--user-data-dir=" + (plan.userDataDir ?? temporaryProfileDir));
    const child = spawn(plan.browserExecutablePath, args, {
        detached: true,
        env: { ...process.env, ...plan.environment },
        stdio: ["ignore", "ignore", "pipe"],
    });
    let launchError = null;
    child.stderr?.resume();
    child.once("error", (error) => {
        launchError = error;
    });
    try {
        await waitForEndpoint(endpoint, timeoutMs);
        await browserWebSocketUrl(endpoint, timeoutMs);
        const pages = await initializedPagesFromTargets(endpoint, timeoutMs);
        return new CdpBrowser(endpoint, timeoutMs, child, pages, temporaryProfileDir).contexts()[0];
    }
    catch (error) {
        await stopBrowserProcess(child);
        if (temporaryProfileDir)
            await fs.rm(temporaryProfileDir, { recursive: true, force: true });
        throw launchError ?? error;
    }
}
