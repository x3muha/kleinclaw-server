import fs from "node:fs/promises";
import { parse } from "yaml";
import path from "node:path";
import { pickAdFileName, realPath, resolveAdRootsLenient } from "./cli-ad-paths.js";
import { stripYamlScalar } from "./cli-yaml-text.js";
import { normalizeAdIds, normalizeStringArray } from "./cli-operation-arguments.js";
import { normalizeOptionalString, normalizePositiveInteger } from "./input.js";
const LOCAL_AD_ID_SCOPE_OPERATIONS = new Set(["publish", "update", "delete", "extend"]);
export function localSuccessProcessFields() {
    return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        needsUserAction: false,
        stdout: "",
        stderr: "",
    };
}
export function parseAdSummary(text) {
    const summary = {
        active: null,
        id: null,
        title: "",
        price: null,
        category: "",
        imageGlobs: [],
    };
    let inImages = false;
    for (const rawLine of String(text ?? "").split("\n")) {
        const line = rawLine.trimEnd();
        const topLevel = /^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
        if (topLevel) {
            inImages = topLevel[1] === "images";
            const value = stripYamlScalar(topLevel[2]);
            if (topLevel[1] === "active") {
                summary.active = value === "true" ? true : value === "false" ? false : null;
            }
            else if (topLevel[1] === "id") {
                summary.id = value || null;
            }
            else if (topLevel[1] === "title") {
                summary.title = value;
            }
            else if (topLevel[1] === "price") {
                summary.price = value || null;
            }
            else if (topLevel[1] === "category") {
                summary.category = value;
            }
            continue;
        }
        const imageEntry = inImages ? /^\s*-\s*(.+?)\s*$/.exec(line) : null;
        if (imageEntry) {
            const imageGlob = stripYamlScalar(imageEntry[1]);
            if (imageGlob && !imageGlob.startsWith("#")) {
                summary.imageGlobs.push(imageGlob);
            }
        }
    }
    try {
        const data = parse(String(text ?? ""));
        if (typeof data?.title === "string")
            summary.title = data.title;
        if (data?.id !== undefined && data.id !== null)
            summary.id = String(data.id);
        if (typeof data?.category === "string")
            summary.category = data.category;
        summary.internalId = /^[0-9]{1,9}$/.test(String(data?.internal_id ?? "")) && Number(data.internal_id) > 0 ? Number(data.internal_id) : null;
        summary.imagesFingerprint = typeof data?.images_fingerprint === "string" ? data.images_fingerprint : null;
        if (Array.isArray(data?.images))
            summary.imageGlobs = data.images.map(String);
    }
    catch {
        summary.internalId = null;
        summary.imagesFingerprint = null;
    }
    return summary;
}
function parseAdId(text, filePath = "") {
    if (path.extname(filePath).toLowerCase() === ".json") {
        try {
            const parsed = JSON.parse(text);
            return parsed.id ? String(parsed.id) : null;
        }
        catch {
            return null;
        }
    }
    for (const rawLine of String(text ?? "").split("\n")) {
        const match = /^id:\s*(.*)$/.exec(rawLine.trimEnd());
        if (match) {
            return stripYamlScalar(match[1]) || null;
        }
    }
    return null;
}
export function displayPathForAd(filePath, root) {
    const relative = path.relative(root, filePath);
    return relative && !relative.startsWith("..") && !path.isAbsolute(relative)
        ? relative
        : path.basename(filePath);
}
async function findAdFiles(root, { maxDepth = 4, maxFiles = 200 } = {}) {
    const found = [];
    async function visit(directory, depth) {
        if (found.length >= maxFiles || depth > maxDepth) {
            return;
        }
        const entries = await fs.readdir(directory, { withFileTypes: true });
        const picked = pickAdFileName(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
        if (picked) {
            found.push(path.join(directory, picked));
        }
        if (depth === maxDepth) {
            return;
        }
        for (const entry of entries) {
            if (found.length >= maxFiles) {
                return;
            }
            if (entry.isDirectory() && !entry.name.startsWith(".")) {
                await visit(path.join(directory, entry.name), depth + 1);
            }
        }
    }
    await visit(root, 0);
    return found;
}
async function readConfiguredAdFiles(configPath) {
    const resolvedConfigPath = normalizeOptionalString(configPath);
    if (!resolvedConfigPath) {
        return [];
    }
    const configDir = path.dirname(resolvedConfigPath);
    const text = await fs.readFile(resolvedConfigPath, "utf8");
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    const start = lines.findIndex((line) => /^ad_files\s*:/.test(line));
    if (start === -1) {
        return [];
    }
    const adFiles = [];
    for (let index = start + 1; index < lines.length; index += 1) {
        const line = lines[index];
        if (/^\S/.test(line) && !line.startsWith("#")) {
            break;
        }
        const match = /^\s*-\s*(.+?)\s*$/.exec(line);
        if (!match) {
            continue;
        }
        const value = stripYamlScalar(match[1]);
        if (!value || /[*?[{]/.test(value)) {
            continue;
        }
        adFiles.push(path.isAbsolute(value) ? value : path.resolve(configDir, value));
    }
    return [...new Set(adFiles)];
}
async function collectAdIdScopeCandidatePaths(config = {}) {
    const candidates = new Set();
    for (const adConfigPath of await readConfiguredAdFiles(config.configPath)) {
        try {
            const stat = await fs.stat(adConfigPath);
            if (stat.isFile()) {
                candidates.add(await realPath(adConfigPath));
            }
        }
        catch (error) {
            if (error?.code !== "ENOENT") {
                throw error;
            }
        }
    }
    const { roots } = await resolveAdRootsLenient(config);
    for (const { root: resolvedRoot } of roots) {
        for (const adConfigPath of await findAdFiles(resolvedRoot, { maxFiles: 400 })) {
            candidates.add(await realPath(adConfigPath));
        }
    }
    return [...candidates].sort();
}
export async function resolveAdIdScopedAdConfigPaths(operation, params = {}, config = {}) {
    if (!LOCAL_AD_ID_SCOPE_OPERATIONS.has(operation)) {
        return [];
    }
    const adIds = normalizeAdIds(params.adIds);
    if (!adIds) {
        return [];
    }
    const requestedIds = [...new Set(adIds)];
    const matchesById = new Map(requestedIds.map((id) => [id, []]));
    for (const adConfigPath of await collectAdIdScopeCandidatePaths(config)) {
        let text;
        try {
            text = await fs.readFile(adConfigPath, "utf8");
        }
        catch (error) {
            if (error?.code === "ENOENT") {
                continue;
            }
            throw error;
        }
        const id = parseAdId(text, adConfigPath);
        if (matchesById.has(id)) {
            matchesById.get(id).push(adConfigPath);
        }
    }
    if (requestedIds.some((id) => matchesById.get(id).length === 0)) {
        return [];
    }
    return [...new Set(requestedIds.flatMap((id) => matchesById.get(id)))];
}
export async function listKleinanzeigenAds(config = {}, params = {}) {
    const roots = normalizeStringArray(config.adRoots, "adRoots", { maxItems: 50 });
    if (!roots.length) {
        throw new Error("plugin config must set adRoots to list ads");
    }
    const query = normalizeOptionalString(params.query)?.toLowerCase();
    const internalIdQuery = /^#[0-9]+$/.test(query ?? "") ? Number(query.slice(1)) : null;
    // Missing adRoots are skipped and reported instead of failing the listing.
    const lenient = await resolveAdRootsLenient(config);
    const resolvedRoots = lenient.roots.map((entry) => entry.root);
    const { collectLocalAds, internalIdOverview } = await import("./cli-ad-identity.js");
    const overview = internalIdOverview(await collectLocalAds(config, { roots: resolvedRoots }));
    const maxResults = normalizePositiveInteger(params.maxResults, 50, 1, 200);
    const ads = [];
    const rootWarnings = lenient.skipped.length
        ? { warnings: lenient.warnings, skippedAdRoots: lenient.skipped }
        : {};
    for (const root of resolvedRoots) {
        for (const adConfigPath of await findAdFiles(root, { maxFiles: maxResults * 4 })) {
            const directory = path.dirname(adConfigPath);
            const relDir = path.relative(root, directory);
            const text = await fs.readFile(adConfigPath, "utf8");
            const summary = parseAdSummary(text);
            const haystack = [
                relDir,
                path.basename(directory),
                summary.id,
                summary.internalId === null ? "" : `#${summary.internalId}`,
                summary.title,
                summary.category,
            ]
                .filter(Boolean)
                .join(" ")
                .toLowerCase();
            if (internalIdQuery !== null ? summary.internalId !== internalIdQuery : query && !haystack.includes(query)) {
                continue;
            }
            ads.push({
                adDirectory: displayPathForAd(directory, root),
                adPath: displayPathForAd(adConfigPath, root),
                relativeDirectory: relDir,
                ...summary,
            });
            if (ads.length >= maxResults) {
                return { ok: true, operation: "list_ads", count: ads.length, ads, ...overview, ...rootWarnings };
            }
        }
    }
    return { ok: true, operation: "list_ads", count: ads.length, ads, ...overview, ...rootWarnings };
}
