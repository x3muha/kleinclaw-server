/*
 * SPDX-FileCopyrightText: © Jens Bergmann and contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * SPDX-ArtifactOfProjectHomePage: https://github.com/Second-Hand-Friends/kleinanzeigen-bot/
 */

import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { validateLoopbackDebuggingHost } from "./browser-arguments.js";

import {
  CDP_POLL_MS,
  fetchJson,
  type JsonTarget,
  sleep,
  timeoutError,
} from "./cdp-client.js";
import { CdpPage } from "./cdp-page.js";
import { type BrowserSessionPlan } from "./browser-session-plan.js";

function browserEndpoint(host: string, port: number): string {
  return "http://" + validateLoopbackDebuggingHost(host) + ":" + port;
}

async function allocatePort(host = "127.0.0.1"): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, host, () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === "object") {
          resolve(address.port);
        } else {
          reject(new Error("Failed to allocate browser debugging port"));
        }
      });
    });
  });
}

async function waitForEndpoint(
  endpoint: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  do {
    try {
      await fetchJson<Record<string, unknown>>(`${endpoint}/json/version`, {
        timeoutMs: Math.min(1000, timeoutMs),
      });
      return;
    } catch (error) {
      lastError = error;
      await sleep(CDP_POLL_MS);
    }
  } while (Date.now() < deadline);
  throw timeoutError(
    `Browser process not reachable at ${endpoint}: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
  );
}

async function browserWebSocketUrl(
  endpoint: string,
  timeoutMs: number,
): Promise<string> {
  const version = await fetchJson<Record<string, unknown>>(
    `${endpoint}/json/version`,
    { timeoutMs },
  );
  const url = version.webSocketDebuggerUrl;
  if (typeof url !== "string" || !url) {
    throw new Error("Browser CDP endpoint did not expose webSocketDebuggerUrl");
  }
  return url;
}

async function listTargets(
  endpoint: string,
  timeoutMs: number,
): Promise<JsonTarget[]> {
  return await fetchJson<JsonTarget[]>(`${endpoint}/json/list`, { timeoutMs });
}

async function createTarget(
  endpoint: string,
  timeoutMs: number,
): Promise<JsonTarget> {
  return await fetchJson<JsonTarget>(
    `${endpoint}/json/new?${encodeURIComponent("about:blank")}`,
    { method: "PUT", timeoutMs },
  );
}

async function initializedPagesFromTargets(
  endpoint: string,
  timeoutMs: number,
): Promise<CdpPage[]> {
  const targets = (await listTargets(endpoint, timeoutMs))
    .filter((target) => target.type === "page" && target.webSocketDebuggerUrl);
  const pages = targets.map(
    (target) => new CdpPage(endpoint, target, timeoutMs),
  );
  await Promise.all(pages.map((page) => page.init()));
  return pages;
}

export class CdpContext {
  private readonly initialPages: CdpPage[];
  private readonly openedPages: CdpPage[] = [];

  constructor(
    private readonly endpoint: string,
    private readonly timeoutMs: number,
    private readonly owner: CdpBrowser | null = null,
    initialPages: CdpPage[] = [],
  ) {
    this.initialPages = [...initialPages];
  }

  browser(): CdpBrowser | null {
    return this.owner;
  }

  async disconnect(): Promise<void> {
    for (const page of [...this.openedPages.splice(0), ...this.initialPages.splice(0)]) {
      await page.dispose();
    }
  }

  pages(): CdpPage[] {
    return [...this.initialPages, ...this.openedPages];
  }

  async newPage(): Promise<CdpPage> {
    const target = await createTarget(this.endpoint, this.timeoutMs);
    let page: CdpPage | undefined;
    try {
      const socket = new URL(target.webSocketDebuggerUrl ?? "");
      validateLoopbackDebuggingHost(socket.hostname);
      if (socket.protocol !== "ws:" || socket.port !== new URL(this.endpoint).port || socket.username || socket.password || socket.search || socket.hash) {
        throw new Error("CDP page target must use the same local debugging port without credentials");
      }
      page = new CdpPage(this.endpoint, target, this.timeoutMs);
      await page.init();
    } catch (error) {
      if (page) await page.close().catch(() => undefined);
      else if (target.id && /^[A-Za-z0-9_-]+$/.test(target.id)) {
        await fetchJson(this.endpoint + "/json/close/" + target.id, { timeoutMs: 2000 }).catch(() => undefined);
      }
      throw error;
    }
    this.openedPages.push(page);
    return page;
  }

  async close(): Promise<void> {
    for (const page of this.openedPages.splice(0)) {
      await page.close();
    }
    for (const page of this.initialPages.splice(0)) {
      await page.dispose();
    }
  }
}

async function stopBrowserProcess(child: ChildProcess | null): Promise<void> {
  if (!child?.pid) return;
  const signal = (name: NodeJS.Signals) => {
    try {
      if (process.platform === "win32") child.kill(name);
      else process.kill(-child.pid!, name);
    } catch { /* Already stopped. */ }
  };
  signal("SIGTERM");
  await sleep(500);
  signal("SIGKILL");
}

export class CdpBrowser {
  private readonly context: CdpContext;

  constructor(
    endpoint: string,
    timeoutMs: number,
    private readonly process: ChildProcess | null = null,
    initialPages: CdpPage[] = [],
    private readonly temporaryProfileDir: string | null = null,
  ) {
    this.context = new CdpContext(endpoint, timeoutMs, this, initialPages);
  }

  async disconnect(): Promise<void> {
    await this.context.disconnect();
  }

  contexts(): CdpContext[] {
    return [this.context];
  }

  async close(): Promise<void> {
    try {
      await this.context.close();
    } finally {
      await stopBrowserProcess(this.process);
      if (this.temporaryProfileDir) {
        await fs.rm(this.temporaryProfileDir, { recursive: true, force: true });
      }
    }
  }
}

export async function connectCdpBrowser(
  endpoint: string,
  { timeoutMs = 30000 }: { timeoutMs?: number } = {},
): Promise<CdpBrowser> {
  const parsed = new URL(endpoint);
  validateLoopbackDebuggingHost(parsed.hostname);
  if (parsed.protocol !== "http:" || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== "/") {
    throw new Error("Expected a loopback HTTP CDP origin without credentials or URL parameters");
  }
  await waitForEndpoint(endpoint, timeoutMs);
  // Never inspect or enable CDP domains on existing operator tabs.
  return new CdpBrowser(endpoint, timeoutMs);
}

export async function launchCdpBrowser(
  plan: BrowserSessionPlan,
  { timeoutMs = 30000 }: { timeoutMs?: number } = {},
): Promise<CdpContext> {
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
      } catch {
        throw new Error(
          `Configured extension-file [${extensionPath}] does not exist.`,
        );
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
  let launchError: Error | null = null;
  child.stderr?.resume();
  child.once("error", (error: Error) => {
    launchError = error;
  });
  try {
    await waitForEndpoint(endpoint, timeoutMs);
    await browserWebSocketUrl(endpoint, timeoutMs);
    const pages = await initializedPagesFromTargets(endpoint, timeoutMs);
    return new CdpBrowser(endpoint, timeoutMs, child, pages, temporaryProfileDir).contexts()[0]!;
  } catch (error) {
    await stopBrowserProcess(child);
    if (temporaryProfileDir) await fs.rm(temporaryProfileDir, { recursive: true, force: true });
    throw launchError ?? error;
  }
}
