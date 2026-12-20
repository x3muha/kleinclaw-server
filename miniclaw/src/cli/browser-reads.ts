/*
 * SPDX-FileCopyrightText: © KleinClaw contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import path from "node:path";
import { getLoginState, NeedsLoginError, type LoginController } from "../auth.js";
import { createHash } from "node:crypto";
import { LoginConfig } from "../model/browser-login-config.js";

import { createBrowserSession, type BrowserSession } from "../browser-session.js";
import { loadConfigFile, loadDataFile } from "../io.js";
import {
  buildMarketSearchUrl,
  MARKET_SEARCH_EXTRACT_JS,
  summarizeMarketPrices,
  toMarketListings,
  type MarketSearchPageResult,
} from "../market-research.js";
import {
  MESSAGEBOX_JS,
  normalizeMessageboxRequest,
  normalizeMessageboxSendRequest,
  type MessageboxResult,
  type MessageboxSendResult,
} from "../messagebox.js";
import { errorMessage } from "../value-guards.js";
import { type Workspace } from "../workspace.js";
import { type ParsedArgs } from "./cli-types.js";

/** Machine-readable result line on stdout; everything else goes to stderr. */
export const RESULT_MARKER = "KLEINCLAW_RESULT ";
const ROOT_URL = "https://www.kleinanzeigen.de";
const MAX_SEARCH_PAGES = 3;
const PAGE_TIMEOUT_MS = 30000;

export interface ReadPage {
  close?(): Promise<void>;
  goto(url: string, options?: { timeout?: number; waitUntil?: "load" | "domcontentloaded" }): Promise<void>;
  evaluate(pageFunction: string, arg?: unknown): Promise<unknown>;
  url: string;
}

export type OpenReadSession = (parsed: ParsedArgs, workspace: Workspace | null) => Promise<{
  page: ReadPage;
  close(): Promise<void>;
}>;

/**
 * SHA-256 of the account the message session must belong to: the pinned
 * `expected_account_sha256` in manual mode, or the configured
 * `login.username` (e-mail) in credentials mode (owner decision 2026-12-20:
 * credentials mode already names the account, so it binds messages too).
 * Null means unbound.
 */
export function messageAccountSha256(credentials: LoginConfig): string | null {
  if (credentials.mode === "manual") {
    return /^[a-f0-9]{64}$/.test(credentials.expectedAccountSha256 ?? "")
      ? credentials.expectedAccountSha256
      : null;
  }
  const username = (credentials.username ?? "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(username)) {
    return null;
  }
  return createHash("sha256").update(username).digest("hex");
}

export async function assertBoundMessageSession(page: ReadPage, credentials: LoginConfig): Promise<void> {
  const expected = messageAccountSha256(credentials);
  if (expected === null) throw new NeedsLoginError();
  const controller = { webExecute: (script: string) => page.evaluate(script) } as unknown as LoginController;
  // Always the exact-account page check of manual mode: only a boolean leaves
  // the page, no credentials are submitted and no login flow runs.
  const binding = new LoginConfig({ mode: "manual", expected_account_sha256: expected });
  if (!(await getLoginState(controller, binding, { captureSelectorDiagnostics: false })).isLoggedIn) {
    throw new NeedsLoginError();
  }
}

async function openLiveReadSession(parsed: ParsedArgs, workspace: Workspace | null) {
  const config = await loadConfigFile(parsed.configPath);
  const needsAccount = parsed.command === "messages" || parsed.command === "send-message";
  if (needsAccount && messageAccountSha256(config.login) === null) throw new NeedsLoginError();
  const session: BrowserSession = await createBrowserSession(config, {
    allowLiveBrowser: parsed.allowLiveBrowser,
    cwd: path.dirname(parsed.configPath),
    defaultUserDataDir: workspace?.browserProfileDir ?? null,
    timeout: PAGE_TIMEOUT_MS / 1000,
  });
  // A tab of our own keeps the user's tabs untouched; closing the session
  // closes only tabs miniclaw opened.
  try {
    const page = session.page as unknown as ReadPage;
    if (needsAccount) {
      await page.goto(ROOT_URL, { timeout: PAGE_TIMEOUT_MS, waitUntil: "domcontentloaded" });
      await assertBoundMessageSession(page, config.login);
    }
    return { page, close: () => session.close() };
  } catch (error) {
    await session.close();
    throw error;
  }
}

function printResult(result: unknown): void {
  console.log(`${RESULT_MARKER}${JSON.stringify(result)}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withReadSession(
  parsed: ParsedArgs,
  workspace: Workspace | null,
  openSession: OpenReadSession,
  task: (page: ReadPage) => Promise<unknown>,
): Promise<number> {
  if (!parsed.allowLiveBrowser) {
    console.error(
      `${parsed.command} reads Kleinanzeigen in the browser; rerun with --allow-live-browser.`,
    );
    return 2;
  }
  let session: Awaited<ReturnType<OpenReadSession>> | undefined;
  try {
    session = await openSession(parsed, workspace);
    const result = await task(session.page);
    printResult(result);
    const status = (result as { status?: string })?.status;
    return status === "error" || status === "refused" || status === "not_logged_in" ? 1 : 0;
  } catch (error) {
    if (error instanceof NeedsLoginError) {
      printResult({ status: "needs_login" });
    } else {
      console.error(`${parsed.command} failed: ${errorMessage(error)}`);
    }
    return 1;
  } finally {
    await session?.close().catch(() => undefined);
  }
}

export async function runMarketSearch(
  parsed: ParsedArgs,
  workspace: Workspace | null,
  openSession: OpenReadSession = openLiveReadSession,
): Promise<number> {
  const options = parsed.read ?? {};
  if (options.text !== undefined || options.markRead) throw new Error("market-search cannot send messages or mark read");
  const query = options.query?.trim() ?? "";
  if (!query || query.length > 100) {
    console.error("market-search needs --query");
    return 2;
  }
  const pages = options.pages ?? 1;
  if (!Number.isInteger(pages) || pages < 1 || pages > MAX_SEARCH_PAGES) {
    throw new Error("pages must be from 1 to 3");
  }
  buildMarketSearchUrl({ query, categoryId: options.categoryId, minPrice: options.minPrice, maxPrice: options.maxPrice });
  return await withReadSession(parsed, workspace, openSession, async (page) => {
    const results: MarketSearchPageResult[] = [];
    const urls: string[] = [];
    for (let pageNumber = 1; pageNumber <= pages; pageNumber += 1) {
      const url = buildMarketSearchUrl({
        query,
        categoryId: options.categoryId ?? null,
        minPrice: options.minPrice ?? null,
        maxPrice: options.maxPrice ?? null,
        page: pageNumber,
      }, ROOT_URL);
      if (pageNumber > 1) {
        // Read like a person would, not as fast as possible.
        await sleep(1500 + Math.floor(Math.random() * 1500));
      }
      await page.goto(url, { timeout: PAGE_TIMEOUT_MS, waitUntil: "load" });
      if (!KLEINANZEIGEN_PAGE.test(page.url)) {
        throw new Error("search redirected away from Kleinanzeigen; review the browser manually");
      }
      urls.push(url);
      const result = await page.evaluate(MARKET_SEARCH_EXTRACT_JS) as MarketSearchPageResult;
      results.push(result);
      if (result.noResults || result.listings.length < 25) {
        break;
      }
    }
    const listings = toMarketListings(results);
    return {
      query,
      categoryId: options.categoryId ?? null,
      minPrice: options.minPrice ?? null,
      maxPrice: options.maxPrice ?? null,
      pagesRead: results.length,
      urls,
      summary: results[0]?.summary ?? "",
      source: results.find((result) => result.source !== "none")?.source ?? "none",
      noResults: results[0]?.noResults ?? false,
      stats: summarizeMarketPrices(listings),
      listings,
    };
  });
}

export async function runMessages(
  parsed: ParsedArgs,
  workspace: Workspace | null,
  openSession: OpenReadSession = openLiveReadSession,
): Promise<number> {
  if (parsed.read?.text !== undefined || parsed.read?.markRead) {
    throw new Error("messages is read-only; use explicitly confirmed send-message for replies");
  }
  let request;
  try {
    request = normalizeMessageboxRequest({
      conversationId: parsed.read?.conversationId ?? null,
      limit: parsed.read?.limit,
      includeBuyerConversations: parsed.read?.includeBuyerConversations,
    });
  } catch (error) {
    console.error(errorMessage(error));
    return 2;
  }
  return await withReadSession(parsed, workspace, openSession, async (page) => {
    // Any www.kleinanzeigen.de page works; this one is small and needs a session.
    await page.goto(`${ROOT_URL}/m-nachrichten.html`, {
      timeout: PAGE_TIMEOUT_MS,
      waitUntil: "domcontentloaded",
    });
    if (!KLEINANZEIGEN_PAGE.test(page.url)) {
      return { status: "not_logged_in" } satisfies MessageboxResult;
    }
    return await page.evaluate(MESSAGEBOX_JS, request) as MessageboxResult;
  });
}

const KLEINANZEIGEN_PAGE = /^https:\/\/(www\.)?kleinanzeigen\.de\//;

/** Sends one reply after re-checking the conversation in the page. */
export async function runSendMessage(
  parsed: ParsedArgs,
  workspace: Workspace | null,
  openSession: OpenReadSession = openLiveReadSession,
): Promise<number> {
  if (parsed.confirm !== true) {
    console.error("send-message requires --confirm after explicit user confirmation");
    return 2;
  }
  let request;
  try {
    if (parsed.adFileOverrides.length !== 1) {
      throw new Error("send-message requires exactly one --ad-file for a managed local ad");
    }
    const raw = await loadDataFile(parsed.adFileOverrides[0]) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || String(raw.id ?? "") !== parsed.read?.adId) {
      throw new Error("ad id does not match the selected local ad");
    }
    if (raw.sold === true) throw new Error("selected local ad is sold");
    const negotiation = raw.negotiation as Record<string, unknown> | undefined;
    const configuredFloor = negotiation?.min_price ?? negotiation?.minPrice;
    const localFloorValue = configuredFloor ?? (raw.price_type === "GIVE_AWAY" ? null : raw.price);
    const localFloor = localFloorValue == null ? null : Number(localFloorValue);
    if (localFloor !== null && (!Number.isFinite(localFloor) || localFloor < 0)) {
      throw new Error("invalid local minimum price");
    }
    const floor = Math.max(localFloor ?? 0, parsed.read?.minPrice ?? 0);
    request = normalizeMessageboxSendRequest({
      conversationId: parsed.read?.conversationId ?? "",
      text: parsed.read?.text ?? "",
      afterMessageId: parsed.read?.afterMessageId ?? "",
      expectedAdId: parsed.read?.adId ?? "",
      minPrice: floor || null,
      markRead: parsed.read?.markRead === true,
    });
  } catch (error) {
    console.error(errorMessage(error));
    return 2;
  }
  return await withReadSession(parsed, workspace, openSession, async (page) => {
    await page.goto(`${ROOT_URL}/m-nachrichten.html`, {
      timeout: PAGE_TIMEOUT_MS,
      waitUntil: "domcontentloaded",
    });
    if (!KLEINANZEIGEN_PAGE.test(page.url)) {
      return { status: "not_logged_in" } satisfies MessageboxSendResult;
    }
    return await page.evaluate(MESSAGEBOX_JS, request) as MessageboxSendResult;
  });
}
