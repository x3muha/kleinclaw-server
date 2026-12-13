import fs from "node:fs/promises";
import { withInternalIdScope, refreshImageFingerprints } from "./cli-ad-identity.js";
import path from "node:path";
import { displayPathForAd, parseAdSummary, resolveAdIdScopedAdConfigPaths, } from "./cli-ad-catalog.js";
import { pathIsInside, resolveAdConfigPathEntry, resolveAdRootsLenient } from "./cli-ad-paths.js";
import { buildKleinanzeigenArgs, normalizeStringArray, requireConfirmed, } from "./cli-operation-arguments.js";
import { assertConfiguredFiles, invokeMiniclaw, resolveCliConfig, } from "./miniclaw-runtime.js";
import { redactArgs } from "./process-boundary.js";
function buildOperationOutcome(operation, parsed) {
    if (!parsed.ok) {
        return {
            success: false,
            status: "protocol_error",
            summary: "miniclaw returned invalid structured output",
        };
    }
    const { counts, savedDrafts, filledForms, status } = parsed.result;
    const success = status === "filled" || status === "succeeded" || status === "no_op";
    return {
        success,
        status,
        summary: status === "filled"
            ? "Filled one new ad form for human review; not submitted, saved or published"
            : status === "no_op"
                ? "miniclaw completed successfully with no matching ads to change"
                : status === "succeeded" && savedDrafts !== undefined
                    ? `${operation} saved ${savedDrafts} site draft(s) without publishing`
                    : status === "succeeded"
                        ? `${operation} completed successfully`
                        : status === "partial_failure"
                            ? `${operation} completed with failed items`
                            : status === "uncertain"
                                ? `${operation} submitted ${counts?.uncertain ?? "some"} ad(s) without confirmation: possibly ` +
                                    `${operation === "update" ? "updated" : "published"}; check own ads before any retry (duplicate risk)`
                                : `${operation} failed`,
        ...(counts ? { counts } : {}),
        ...(savedDrafts !== undefined ? { savedDrafts } : {}),
        ...(filledForms !== undefined ? { filledForms } : {}),
    };
}
const MAX_REASON_CHARS = 300;
// Informational stderr lines (labeled warnings, the CDP attach sandbox
// notice of older runtimes) are never the reason a run failed.
const INFORMATIONAL_STDERR_LINE = /^\[warning\]|^External browser sandbox state is not attested by CDP/i;
function lastMeaningfulLines(text, maxLines = 3) {
    return String(text ?? "")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line &&
        !/^#+$/.test(line) &&
        !INFORMATIONAL_STDERR_LINE.test(line) &&
        line !== "[redacted sensitive line]" &&
        line !== "[truncated]")
        .slice(-maxLines);
}
const MAX_LISTED_FAILURES = 3;
/**
 * "1 failed of 63: 3510366091 – title length exceeds 65 characters" from the
 * per-item progress, or "" when no item failed.
 */
export function progressFailureReason(progress) {
    const count = progress?.failed?.count ?? 0;
    if (!count) {
        return "";
    }
    const items = progress.failed.items ?? [];
    const total = progress.total ??
        (progress.done?.count ?? 0) + count + (progress.skipped?.count ?? 0);
    const listed = items
        .slice(0, MAX_LISTED_FAILURES)
        .map((entry) => `${entry.id ?? "?"} – ${entry.reason || "failed"}`)
        .join("; ");
    const more = count > MAX_LISTED_FAILURES ? `; +${count - MAX_LISTED_FAILURES} more` : "";
    return `${count} failed of ${total}${listed ? `: ${listed}` : ""}${more}`;
}
/**
 * "1 uncertain of 1: listings/x – possibly published (ID 3597807144) ..." or ""
 * when every submitted ad was confirmed.
 */
export function progressUncertainReason(progress) {
    const count = progress?.uncertain?.count ?? 0;
    if (!count) {
        return "";
    }
    const items = progress.uncertain.items ?? [];
    const total = progress.total ??
        (progress.done?.count ?? 0) + (progress.failed?.count ?? 0) + count + (progress.skipped?.count ?? 0);
    const listed = items
        .slice(0, MAX_LISTED_FAILURES)
        .map((entry) => `${entry.id ?? "?"} – ${entry.reason || "possibly published"}`)
        .join("; ");
    const more = count > MAX_LISTED_FAILURES ? `; +${count - MAX_LISTED_FAILURES} more` : "";
    return `${count} uncertain of ${total}${listed ? `: ${listed}` : ""}${more}`;
}
/**
 * Short, sanitized reason for a failed run. Inputs are already sanitized
 * diagnostics/stderr, so no credentials, cookies or host paths leak here.
 */
export function failureReason({ diagnostics = [], parsed, progress, result, stderr = "" }) {
    const errorDiagnostic = diagnostics.find((entry) => entry.severity === "error");
    const warningDiagnostic = diagnostics.find((entry) => entry.severity === "warning");
    const itemFailures = [progressFailureReason(progress), progressUncertainReason(progress)]
        .filter(Boolean).join("; ");
    let reason = "";
    if (result?.timedOut) {
        reason = "run was stopped by the time limit";
    }
    else if (errorDiagnostic?.message) {
        reason = `${errorDiagnostic.kind}: ${errorDiagnostic.message}`;
    }
    else if (itemFailures) {
        // Per-item failures say what went wrong; stderr may only hold warnings.
        reason = itemFailures;
    }
    else if (warningDiagnostic?.message) {
        reason = `${warningDiagnostic.kind}: ${warningDiagnostic.message}`;
    }
    else {
        // `stderr` is sanitized and already contains result.error; never read the
        // raw error message here, it may carry host paths or secrets.
        const tail = lastMeaningfulLines(stderr).join(" | ");
        if (tail) {
            reason = tail;
        }
        else if (!parsed?.ok && result?.exitCode !== 0 && result?.exitCode !== null && result?.exitCode !== undefined) {
            reason = `miniclaw exited with code ${result.exitCode} without a structured result`;
        }
        else if (result?.signal) {
            reason = `miniclaw was terminated by ${result.signal}`;
        }
        else if (!parsed?.ok) {
            reason = "miniclaw returned no structured result";
        }
    }
    reason = reason.replace(/\s+/g, " ").trim();
    return reason.length > MAX_REASON_CHARS
        ? `${reason.slice(0, MAX_REASON_CHARS - 3)}...`
        : reason;
}
/**
 * Fold the progress summary into the outcome. An aborted run (time limit,
 * idle timeout, kill) has no final miniclaw result; the progress file still
 * says what was done, so report that instead of a bare protocol error.
 */
function withProgress(outcome, progress) {
    if (!progress) {
        return outcome;
    }
    if (progress.state === "aborted") {
        return {
            success: false,
            status: "aborted",
            summary: progress.message,
            reason: progress.message,
            ...(outcome.counts ? { counts: outcome.counts } : {}),
        };
    }
    if (!outcome.success && outcome.status === "protocol_error" && progress.state === "failed") {
        return { ...outcome, summary: `${outcome.summary}; ${progress.message}` };
    }
    return outcome;
}
function withFailureReason(outcome, reason, { operation, itemFailures = "" } = {}) {
    if (outcome.status === "aborted") {
        return outcome;
    }
    if (outcome.success || !reason) {
        return outcome;
    }
    if (operation && itemFailures && reason === itemFailures &&
        (outcome.status === "failed" || outcome.status === "partial_failure" || outcome.status === "uncertain")) {
        return { ...outcome, reason, summary: `${operation} finished with ${reason}` };
    }
    return { ...outcome, reason, summary: `${outcome.summary}: ${reason}` };
}
function buildNextActions(diagnostics = [], scoped) {
    if (!diagnostics.length) {
        return [];
    }
    if (diagnostics.some((entry) => entry.kind === "ip_range_blocked")) {
        return ["stop automatic retries and inform the user to try again later"];
    }
    if (diagnostics.some((entry) => entry.kind === "captcha")) {
        return ["solve the account check in the browser before retrying"];
    }
    if (diagnostics.some((entry) => entry.kind === "needs_login")) {
        return ["log in manually in the isolated browser for the privately bound account; do not supply credentials to the model"];
    }
    if (diagnostics.some((entry) => entry.kind === "manual_action_required")) {
        return ["complete the account check in an interactive browser run"];
    }
    if (scoped && diagnostics.some((entry) => entry.kind === "validation_error")) {
        return ["fix the selected ad config and rerun scoped kleinanzeigen_verify"];
    }
    return diagnostics.some((entry) => entry.kind === "validation_error")
        ? ["fix invalid config or ads and rerun kleinanzeigen_verify"]
        : [];
}
async function resolveScopedAdConfigPaths(params = {}, config = {}) {
    const adConfigPaths = normalizeStringArray(params.adConfigPaths, "adConfigPaths");
    const adDirectories = normalizeStringArray(params.adDirectories, "adDirectories");
    if (!adConfigPaths.length && !adDirectories.length) {
        return [];
    }
    const resolved = [];
    for (const adConfigPath of adConfigPaths) {
        resolved.push(await resolveAdConfigPathEntry(adConfigPath, config, {
            kind: "file",
        }));
    }
    for (const directory of adDirectories) {
        resolved.push(await resolveAdConfigPathEntry(directory, config, {
            kind: "directory",
        }));
    }
    return [...new Set(resolved)];
}
function parseAdPreflightSummary(text, filePath) {
    if (path.extname(filePath).toLowerCase() === ".json") {
        try {
            const parsed = JSON.parse(text);
            return {
                active: typeof parsed.active === "boolean" ? parsed.active : null,
                title: typeof parsed.title === "string" ? parsed.title : "",
            };
        }
        catch {
            return { active: null, title: "" };
        }
    }
    return parseAdSummary(text);
}
async function inactiveScopedPublishAds(adConfigPaths, config = {}) {
    if (!adConfigPaths.length) {
        return [];
    }
    const resolvedRoots = (await resolveAdRootsLenient(config)).roots.map((entry) => entry.root);
    const inactive = [];
    for (const adConfigPath of adConfigPaths) {
        const text = await fs.readFile(adConfigPath, "utf8");
        const summary = parseAdPreflightSummary(text, adConfigPath);
        if (summary.active === true) {
            continue;
        }
        const root = resolvedRoots.find((entry) => pathIsInside(adConfigPath, entry)) ?? path.dirname(adConfigPath);
        inactive.push({
            adPath: displayPathForAd(adConfigPath, root),
            title: summary.title,
            active: summary.active,
        });
    }
    return inactive;
}
function buildInactivePublishPreflightResult({ operation, inactiveAds, args }) {
    return {
        ok: false,
        operation,
        outcome: {
            success: false,
            status: "preflight_failed",
            summary: "selected ad is not active; activate it before publishing",
            evidence: ["publish preflight checked selected ad active state"],
            changedAdConfigs: [],
        },
        command: {
            executable: "miniclaw",
            args: redactArgs(args),
        },
        processOk: false,
        exitCode: null,
        signal: null,
        timedOut: false,
        needsUserAction: false,
        diagnostics: inactiveAds.map((ad) => ({
            severity: "error",
            kind: "ad_preflight",
            field: "active",
            message: "selected ad is not active and would be skipped by publish",
            adPath: ad.adPath,
            title: ad.title,
            active: ad.active,
            suggestedAction: "use kleinanzeigen_set_ad_active with active true, then run scoped verify and publish",
        })),
        nextActions: [
            "re-read the selected ad with kleinanzeigen_read_ad",
            "use kleinanzeigen_set_ad_active with active true if the user wants to publish",
            "run scoped kleinanzeigen_verify",
            "retry kleinanzeigen_publish scoped to the same ad",
        ],
        stdout: "",
        stderr: "",
    };
}
export async function runKleinanzeigenOperation(operation, params = {}, config = {}) {
    const baseCliConfig = resolveCliConfig(config);
    await assertConfiguredFiles(baseCliConfig);
    requireConfirmed(operation, params);
    params = await withInternalIdScope(operation, params, config);
    const requestedScopedAdConfigPaths = await resolveScopedAdConfigPaths(params, config);
    // Drafts need an explicit file scope and may be inactive.
    const saveDraft = operation === "publish" && params.saveDraft === true;
    const fillOnly = operation === "publish" && params.fillOnly === true;
    if (fillOnly && requestedScopedAdConfigPaths.length !== 1) {
        throw new Error("fillOnly requires exactly one explicit adConfigPath or adDirectory");
    }
    if (saveDraft && !requestedScopedAdConfigPaths.length) {
        throw new Error("saveDraft requires adConfigPaths or adDirectories");
    }
    const adIdScopedAdConfigPaths = requestedScopedAdConfigPaths.length
        ? []
        : await resolveAdIdScopedAdConfigPaths(operation, params, { ...config, configPath: baseCliConfig.configPath });
    const scopedAdConfigPaths = requestedScopedAdConfigPaths.length
        ? requestedScopedAdConfigPaths
        : adIdScopedAdConfigPaths;
    if (operation === "publish" && !saveDraft && !fillOnly && scopedAdConfigPaths.length > 0) {
        const inactiveAds = await inactiveScopedPublishAds(scopedAdConfigPaths, config);
        if (inactiveAds.length) {
            const preflightCliConfig = {
                ...baseCliConfig,
                adFileOverrides: scopedAdConfigPaths,
            };
            const args = buildKleinanzeigenArgs(operation, params, preflightCliConfig);
            return buildInactivePublishPreflightResult({
                operation,
                inactiveAds,
                args,
            });
        }
    }
    const cliConfig = scopedAdConfigPaths.length > 0
        ? { ...baseCliConfig, adFileOverrides: scopedAdConfigPaths }
        : baseCliConfig;
    await assertConfiguredFiles(cliConfig);
    const args = buildKleinanzeigenArgs(operation, params, cliConfig);
    // Keep draft/form-only paths free from publish metadata side effects.
    if (["publish", "update"].includes(operation) && !params.saveDraft && !params.fillOnly && scopedAdConfigPaths.length) {
        await refreshImageFingerprints(scopedAdConfigPaths, config);
    }
    const { diagnostics, parsed, progress, result, stderr } = await invokeMiniclaw(operation, args, cliConfig, config);
    const nextActions = buildNextActions(diagnostics, scopedAdConfigPaths.length > 0);
    const expectedFillResult = !fillOnly || (parsed.ok && parsed.result.status === "filled");
    const outcome = withFailureReason(withProgress(buildOperationOutcome(operation, expectedFillResult ? parsed : { ok: false }), progress), failureReason({ diagnostics, parsed, progress, result, stderr }), {
        operation,
        itemFailures: [progressFailureReason(progress), progressUncertainReason(progress)]
            .filter(Boolean).join("; "),
    });
    if (outcome.status === "filled")
        nextActions.push("review the retained browser tab; submit or save manually only after reviewing the form");
    // Resume only when no account boundary (captcha, IP block, login) asks to stop.
    if (progress?.resumeHint && !nextActions.some((entry) => /retries|account check|log in/.test(entry))) {
        nextActions.push(progress.resumeHint);
    }
    if (outcome.status === "uncertain" && !progress?.uncertain?.count) {
        nextActions.push(`do not rerun kleinanzeigen_${operation} blindly: check the own ads with kleinanzeigen_list_ads first (duplicate risk)`);
    }
    if (progress?.staleFolders.some((entry) => entry.status === "still_present")) {
        nextActions.push("leftover .tmp-/.bak- folders from an interrupted download were found and left untouched; " +
            "a .tmp- folder is replaced when its ad is downloaded again, a .bak- folder may hold the previous version of an ad");
    }
    const userAction = diagnostics.find((entry) => entry.kind === "captcha" ||
        entry.kind === "ip_range_blocked" ||
        entry.kind === "manual_action_required" ||
        entry.kind === "needs_login");
    return {
        ok: outcome.success,
        operation,
        ...(outcome.success ? {} : { error: outcome.summary }),
        outcome,
        command: {
            executable: "miniclaw",
            args: redactArgs(args),
        },
        processOk: result.ok,
        exitCode: result.exitCode,
        signal: result.signal,
        timedOut: result.timedOut,
        ...(progress?.abortReason ? { abortReason: progress.abortReason } : {}),
        ...(progress ? { progress } : {}),
        ...(progress?.warnings?.length ? { warnings: progress.warnings } : {}),
        needsUserAction: Boolean(userAction) || outcome.status === "filled",
        ...(userAction ? { userActionHint: nextActions[0] } : {}),
        ...(diagnostics.length ? { diagnostics } : {}),
        ...(nextActions.length ? { nextActions } : {}),
        stdout: "",
        stderr,
    };
}
