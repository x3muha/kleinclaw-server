import fs from "node:fs/promises";
import path from "node:path";
import { normalizeOptionalString } from "./input.js";
import { normalizeStringArray } from "./cli-operation-arguments.js";
import { adRootLabel } from "./path-labels.js";
export const AD_FILE_NAMES = ["ad.yaml", "ad.yml", "ad.json"];
// miniclaw downloads write `ad_<id>.yaml` (matching the default
// `ad_files: ./**/ad_*.{json,yml,yaml}` pattern), so accept those as well.
const DOWNLOADED_AD_FILE_PATTERN = /^ad_[^/\\]+\.(?:ya?ml|json)$/i;
export function isAdFileName(name) {
    return AD_FILE_NAMES.includes(name) || DOWNLOADED_AD_FILE_PATTERN.test(name);
}
/** Preferred ad file in one directory listing: ad.yaml/yml/json first, then ad_<id>.* */
export function pickAdFileName(names) {
    for (const filename of AD_FILE_NAMES) {
        if (names.includes(filename))
            return filename;
    }
    return [...names].filter((name) => DOWNLOADED_AD_FILE_PATTERN.test(name)).sort()[0] ?? null;
}
export async function realPath(value) {
    return fs.realpath(path.resolve(value));
}
export function pathIsInside(candidate, root) {
    const relative = path.relative(root, candidate);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}
export async function assertInsideAdRoots(filePath, config = {}) {
    const configuredRoots = normalizeStringArray(config.adRoots, "adRoots", {
        maxItems: 50,
    });
    const fallbackRoots = [
        normalizeOptionalString(config.workingDirectory),
        normalizeOptionalString(config.configPath)
            ? path.dirname(normalizeOptionalString(config.configPath))
            : undefined,
    ].filter(Boolean);
    const roots = configuredRoots.length ? configuredRoots : fallbackRoots;
    if (!roots.length) {
        throw new Error("plugin config must set adRoots to use adConfigPaths or adDirectories");
    }
    const resolvedFile = await realPath(filePath);
    // A missing root cannot contain the (existing) file, so skip it instead of
    // failing with an opaque ENOENT for an unrelated adRoot.
    const resolvedRoots = (await Promise.all(roots.map((root) => realPath(root).catch((error) => {
        if (["ENOENT", "ENOTDIR"].includes(error?.code))
            return null;
        throw error;
    })))).filter(Boolean);
    if (!resolvedRoots.some((root) => pathIsInside(resolvedFile, root))) {
        throw new Error("ad config path is outside configured adRoots");
    }
    return resolvedFile;
}
function adRootProblem(error, label) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
        return `${label} does not exist`;
    }
    if (error?.code === "EACCES" || error?.code === "EPERM") {
        return `${label} cannot be read (permission denied)`;
    }
    if (error?.code === "ELOOP") {
        return `${label} has a symbolic link loop`;
    }
    return null;
}
async function resolveOneAdRoot(root, index, config) {
    const label = adRootLabel(root, index, config);
    let realRoot;
    try {
        realRoot = await realPath(root);
        const stat = await fs.stat(realRoot);
        if (!stat.isDirectory()) {
            return { ok: false, index, label, reason: "not_a_directory", message: `${label} is not a directory` };
        }
    }
    catch (error) {
        const message = adRootProblem(error, label);
        if (!message)
            throw error;
        return { ok: false, index, label, reason: error.code === "ENOTDIR" ? "ENOENT" : error.code, message };
    }
    return { ok: true, index, label, root: realRoot };
}
/** Strict: every configured adRoot must exist (writes, ID allocation). */
export async function configuredAdRoots(config = {}) {
    const roots = normalizeStringArray(config.adRoots, "adRoots", { maxItems: 50 });
    if (!roots.length) {
        throw new Error("plugin config must set adRoots for ad authoring tools");
    }
    const resolved = [];
    for (const [index, root] of roots.entries()) {
        const entry = await resolveOneAdRoot(root, index, config);
        if (!entry.ok) {
            throw new Error(`${entry.message}; create it or fix plugins.entries.kleinclaw.config.adRoots`);
        }
        resolved.push(entry.root);
    }
    return resolved;
}
/**
 * Lenient: skip missing or unreadable adRoots and report them as warnings, so
 * read-only listings still show the ads in the roots that do exist.
 */
export async function resolveAdRootsLenient(config = {}) {
    const roots = normalizeStringArray(config.adRoots, "adRoots", { maxItems: 50 });
    const resolved = [];
    const skipped = [];
    for (const [index, root] of roots.entries()) {
        const entry = await resolveOneAdRoot(root, index, config);
        if (entry.ok) {
            resolved.push({ index, root: entry.root, label: entry.label });
        }
        else {
            skipped.push({
                index,
                adRoot: entry.label,
                reason: entry.reason,
                message: `${entry.message}; skipped`,
            });
        }
    }
    return {
        roots: resolved,
        skipped,
        warnings: skipped.map((entry) => entry.message),
    };
}
async function nearestExistingParent(candidate) {
    let current = path.resolve(candidate);
    for (;;) {
        try {
            const stat = await fs.stat(current);
            if (stat.isDirectory()) {
                return current;
            }
            return path.dirname(current);
        }
        catch (error) {
            if (error?.code !== "ENOENT") {
                throw error;
            }
            const parent = path.dirname(current);
            if (parent === current) {
                throw new Error("no existing parent directory found");
            }
            current = parent;
        }
    }
}
export async function resolveWritableAdDirectory(directory, config = {}) {
    const roots = await configuredAdRoots(config);
    const rawDirectory = normalizeOptionalString(directory);
    if (!rawDirectory) {
        throw new Error("directory is required");
    }
    const candidate = path.isAbsolute(rawDirectory)
        ? path.resolve(rawDirectory)
        : path.resolve(roots[0], rawDirectory);
    const parent = await nearestExistingParent(candidate);
    const resolvedParent = await realPath(parent);
    const matchingRoot = roots.find((root) => pathIsInside(resolvedParent, root));
    if (!matchingRoot || !pathIsInside(candidate, matchingRoot)) {
        throw new Error("directory is outside configured adRoots");
    }
    return { directory: candidate, root: matchingRoot };
}
export async function resolveAdConfigInDirectory(directory) {
    try {
        const entries = await fs.readdir(directory, { withFileTypes: true });
        const picked = pickAdFileName(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
        if (picked)
            return path.join(directory, picked);
    }
    catch (error) {
        if (error?.code !== "ENOENT")
            throw error;
    }
    for (const filename of AD_FILE_NAMES) {
        const candidate = path.join(directory, filename);
        try {
            const stat = await fs.stat(candidate);
            if (stat.isFile()) {
                return candidate;
            }
        }
        catch (error) {
            if (error?.code !== "ENOENT") {
                throw error;
            }
        }
    }
    throw new Error("ad directory has no ad.yaml, ad.yml, ad.json, or ad_<id>.yaml");
}
function adPathScopeName(kind) {
    return kind === "file" ? "adConfigPaths" : "adDirectories";
}
function adPathNotFoundMessage(kind) {
    return `${adPathScopeName(kind)} entry was not found`;
}
function adPathUnreadableMessage(kind) {
    return `${adPathScopeName(kind)} entry cannot be read`;
}
function adPathWrongTypeMessage(kind) {
    return kind === "file"
        ? "adConfigPaths entry is not a file"
        : "adDirectories entry is not a directory";
}
function pathReadErrorMessage(error, kind) {
    if (["ENOENT", "ENOTDIR"].includes(error?.code)) {
        return adPathNotFoundMessage(kind);
    }
    return adPathUnreadableMessage(kind);
}
async function statAdPathEntry(candidate, kind) {
    try {
        return await fs.stat(candidate);
    }
    catch (error) {
        throw new Error(pathReadErrorMessage(error, kind));
    }
}
async function resolveAdConfigPathCandidate(candidate, config, { kind }) {
    const stat = await statAdPathEntry(candidate, kind);
    if (kind === "file") {
        if (!stat.isFile()) {
            throw new Error(adPathWrongTypeMessage(kind));
        }
        return assertInsideAdRoots(candidate, config);
    }
    if (!stat.isDirectory()) {
        throw new Error(adPathWrongTypeMessage(kind));
    }
    return assertInsideAdRoots(await resolveAdConfigInDirectory(candidate), config);
}
async function resolveRelativeAdConfigPathEntry(entryPath, config, { kind }) {
    const roots = await configuredAdRoots(config);
    const matches = [];
    const softErrors = [];
    let escapedAllRoots = true;
    for (const root of roots) {
        const candidate = path.resolve(root, entryPath);
        if (!pathIsInside(candidate, root)) {
            continue;
        }
        escapedAllRoots = false;
        try {
            matches.push(await resolveAdConfigPathCandidate(candidate, config, { kind }));
        }
        catch (error) {
            if (error?.message === adPathNotFoundMessage(kind)) {
                continue;
            }
            softErrors.push(error);
        }
    }
    const uniqueMatches = [...new Set(matches)];
    if (uniqueMatches.length === 1) {
        return uniqueMatches[0];
    }
    if (uniqueMatches.length > 1) {
        throw new Error("relative ad handle matches multiple adRoots");
    }
    if (escapedAllRoots) {
        throw new Error("relative ad handle is outside configured adRoots");
    }
    if (softErrors.length) {
        throw softErrors[0];
    }
    throw new Error(adPathNotFoundMessage(kind));
}
export async function resolveAdConfigPathEntry(entryPath, config, { kind }) {
    const raw = normalizeOptionalString(entryPath);
    if (!raw) {
        throw new Error(`${adPathScopeName(kind)} entry must not be empty`);
    }
    if (!path.isAbsolute(raw)) {
        return resolveRelativeAdConfigPathEntry(raw, config, { kind });
    }
    return resolveAdConfigPathCandidate(path.resolve(raw), config, { kind });
}
