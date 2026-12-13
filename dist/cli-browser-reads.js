/*
 * SPDX-FileCopyrightText: © KleinClaw contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * Adapted from exashox/kleinclaw ba004af and fc747c4.
 */
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { assertConfiguredFiles, resolveCliConfig } from "./miniclaw-runtime.js";
import { buildRedactions, runProcess, sanitizeText } from "./process-boundary.js";
import { configuredAdRoots, resolveAdConfigPathEntry } from "./cli-ad-paths.js";
const MARKER = "KLEINCLAW_RESULT ";
const CLI = fileURLToPath(new URL("../miniclaw/dist/cli.js", import.meta.url));
function whole(value, name, min = 0, max = Number.MAX_SAFE_INTEGER) {
    if (value === undefined || value === null)
        return undefined;
    if (!Number.isSafeInteger(value) || value < min || value > max)
        throw new Error(name + " is out of range");
    return value;
}
function identifier(value, name, pattern) {
    if (typeof value !== "string" || !pattern.test(value))
        throw new Error("Invalid " + name);
    return value;
}
const CONVERSATION = /^[A-Za-z0-9:_-]{3,100}$/;
const MESSAGE = /^[A-Za-z0-9:@._+-]{1,200}$/;
export async function runBrowserRead(operation, command, commandArgs, config = {}) {
    const cli = resolveCliConfig(config);
    await assertConfiguredFiles(cli);
    const args = [CLI, "--config=" + cli.configPath, "--logfile=", "--workspace-mode=" + cli.workspaceMode,
        "--allow-live-browser", command, ...commandArgs];
    const transport = await runProcess(process.execPath, args, {
        cwd: cli.cwd, timeoutMs: cli.timeoutMs, maxBufferChars: 400000, commandRunner: cli.commandRunner,
    });
    const lines = transport.stdout.split(/\r?\n/).filter(line => line.startsWith(MARKER));
    let result;
    if (!transport.timedOut && lines.length === 1) {
        try {
            result = JSON.parse(lines[0].slice(MARKER.length));
        }
        catch { }
    }
    if (!result || typeof result !== "object" || Array.isArray(result)) {
        // The process may have POSTed before timing out or losing its response.
        // Do not infer definitely-unsent from missing structured output.
        if (command === "send-message")
            return { ok: false, operation, status: "uncertain",
                retryable: false, reconcile: true,
                userActionHint: "Read the conversation and reconcile the last message before any separately approved retry.",
                exitCode: transport.exitCode, timedOut: transport.timedOut, needsUserAction: true, stdout: "", stderr: "" };
        return { ok: false, operation, status: "protocol_error", exitCode: transport.exitCode,
            timedOut: transport.timedOut, needsUserAction: false, stdout: "",
            stderr: sanitizeText(transport.stderr, buildRedactions({ ...config, ...cli }), cli.maxOutputChars) };
    }
    const valid = command === "market-search" ? Array.isArray(result.listings) && result.stats
        : command === "send-message" ? ["sent", "refused", "error", "uncertain", "not_logged_in", "needs_login"].includes(result.status)
            : ["ok", "error", "not_logged_in", "needs_login"].includes(result.status);
    const ok = Boolean(valid && transport.ok && (command === "market-search" || ["ok", "sent"].includes(result.status)));
    return { ...result, ok, operation, exitCode: transport.exitCode, timedOut: transport.timedOut,
        ...(result.status === "uncertain" ? { retryable: false, reconcile: true } : {}),
        needsUserAction: ["not_logged_in", "needs_login", "uncertain"].includes(result.status),
        ...(["not_logged_in", "needs_login"].includes(result.status) ? { userActionHint: "Log in manually in the configured browser, then retry." } : {}) };
}
export async function searchKleinanzeigenMarket(params = {}, config = {}) {
    const query = typeof params.query === "string" ? params.query.trim() : "";
    if (query.length < 2 || query.length > 100)
        throw new Error("query must be 2 to 100 characters");
    const args = ["--query=" + query];
    const min = whole(params.minPrice, "minPrice");
    const max = whole(params.maxPrice, "maxPrice");
    if (min !== undefined && max !== undefined && min > max)
        throw new Error("minPrice must not be greater than maxPrice");
    for (const [option, value] of [["category-id", whole(params.categoryId, "categoryId", 1)],
        ["min-price", min], ["max-price", max], ["pages", whole(params.pages, "pages", 1, 3)]]) {
        if (value !== undefined)
            args.push("--" + option + "=" + value);
    }
    return runBrowserRead("market_search", "market-search", args, config);
}
export async function readKleinanzeigenMessages(params = {}, config = {}) {
    const args = [];
    if (params.conversationId !== undefined)
        args.push("--conversation=" + identifier(params.conversationId, "conversationId", CONVERSATION));
    const limit = whole(params.limit, "limit", 1, 100);
    if (limit !== undefined)
        args.push("--limit=" + limit);
    if (params.includeBuyerConversations === true)
        args.push("--include-buyer");
    return runBrowserRead("messages", "messages", args, config);
}
export async function sendKleinanzeigenMessage(params = {}, config = {}) {
    if (params.confirm !== true)
        throw new Error("confirm must be true before sending a message");
    const conversation = identifier(params.conversationId, "conversationId", CONVERSATION);
    const after = identifier(params.afterMessageId, "afterMessageId", MESSAGE);
    const adId = identifier(String(params.adId ?? ""), "adId", /^\d{6,15}$/);
    if (typeof params.text !== "string")
        throw new Error("text must be the reply text");
    const { findMessageProblems } = await import("../miniclaw/dist/messagebox.js");
    const problems = findMessageProblems(params.text);
    if (problems.length)
        throw new Error("reply not sent: " + problems.join("; "));
    // Require one explicit real file under configured roots; never trust a site ad ID alone.
    await configuredAdRoots(config);
    if (typeof params.adConfigPath !== "string")
        throw new Error("adConfigPath is required for a managed local ad");
    const file = await resolveAdConfigPathEntry(params.adConfigPath, config, { kind: "file" });
    const local = parseYaml(await fs.readFile(file, "utf8"));
    if (!local || typeof local !== "object" || Array.isArray(local) || String(local.id ?? "") !== adId) {
        throw new Error("adId does not match the selected managed local ad");
    }
    if (local.sold === true)
        throw new Error("replies cannot be sent for a locally sold ad");
    const configuredFloor = local.negotiation?.min_price ?? local.negotiation?.minPrice;
    const floorValue = configuredFloor ?? (local.price_type === "GIVE_AWAY" ? null : local.price);
    const floor = floorValue == null ? null : Number(floorValue);
    if (floor !== null && (!Number.isFinite(floor) || floor < 0))
        throw new Error("Invalid local minimum price");
    const args = ["--confirm", "--ad-file=" + file, "--conversation=" + conversation,
        "--text=" + params.text.trim(), "--after=" + after, "--ad-id=" + adId];
    if (floor !== null)
        args.push("--min-price=" + floor);
    if (params.markRead === true)
        args.push("--mark-read");
    return { ...await runBrowserRead("send_message", "send-message", args, config), minPriceApplied: floor };
}
