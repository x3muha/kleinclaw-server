// SPDX-License-Identifier: AGPL-3.0-or-later
// Ported from exashox/kleinclaw commits:
// f0c3232d7e7ba23211493a77710026ca7ccac3db (IDs/images/sync comparison)
// 8559dea7c06ab05043ff0ee5a88455541d896e66 (sync normalization/baselines)
// Adapted to modern upstream adRoots; intentionally no live sync/apply/cleanup.
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { parse, parseDocument } from "yaml";
import { glob } from "glob";
import { configuredAdRoots, pathIsInside, resolveAdConfigPathEntry, isAdFileName } from "./cli-ad-paths.js";
import { displayPathForAd, localSuccessProcessFields } from "./cli-ad-catalog.js";
import { normalizeStringArray } from "./cli-operation-arguments.js";
export const PRESERVED_DRAFT_KEYS = ["internal_id", "id", "created_on", "updated_on", "content_hash", "repost_count", "price_reduction_count", "sold", "sold_on", "images_fingerprint", "online_hash", "last_synced_on"];
export function parseInternalIdValue(value) {
    return /^[0-9]{1,9}$/.test(String(value ?? "")) && Number(value) > 0 ? Number(value) : null;
}
export function normalizeInternalIds(value, { maxItems = 20 } = {}) {
    if (value === undefined)
        return [];
    if (!Array.isArray(value) || !value.length)
        throw new Error("internalIds must be a non-empty array");
    const ids = value.map(entry => {
        const id = parseInternalIdValue(String(entry).trim().replace(/^#/, ""));
        if (id === null)
            throw new Error("internalIds may contain only positive whole numbers (up to 999999999)");
        return id;
    });
    const unique = [...new Set(ids)];
    if (unique.length > maxItems)
        throw new Error("internalIds must contain at most " + maxItems + " entries");
    return unique;
}
export function readAdData(text, filePath = "") {
    const data = filePath.endsWith(".json") ? JSON.parse(text) : parse(text, { uniqueKeys: true });
    if (!data || typeof data !== "object" || Array.isArray(data))
        throw new Error("ad config must be an object");
    if (data.internal_id !== undefined && parseInternalIdValue(data.internal_id) === null)
        throw new Error("invalid internal_id in ad config");
    return data;
}
export function setAdYamlFields(text, fields) {
    const doc = parseDocument(text, { uniqueKeys: true });
    if (doc.errors.length)
        throw new Error("invalid ad YAML");
    for (const [key, value] of Object.entries(fields))
        doc.set(key, value);
    return doc.toString();
}
// All ad files count: ignoring a second filename in the same directory could
// accidentally allocate an already-used ID. Never follow directory symlinks.
export async function collectLocalAds(config = {}, { roots: preResolvedRoots } = {}) {
    // Callers that already resolved (and possibly skipped) roots pass them in;
    // ID allocation keeps the strict check so a missing root cannot hide IDs.
    const roots = preResolvedRoots ?? await configuredAdRoots(config);
    const seen = new Set();
    const ads = [];
    let visited = 0;
    async function visit(directory, root, depth) {
        if (++visited > 10000 || depth > 32)
            throw new Error("ad scan limit exceeded; narrow adRoots");
        const entries = await fs.readdir(directory, { withFileTypes: true });
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
            const candidate = path.join(directory, entry.name);
            if (entry.isDirectory() && !entry.name.startsWith("."))
                await visit(candidate, root, depth + 1);
            if (!entry.isFile() || !isAdFileName(entry.name))
                continue;
            const file = await fs.realpath(candidate);
            if (!pathIsInside(file, root))
                throw new Error("ad config path is outside configured adRoots");
            if (seen.has(file))
                continue;
            seen.add(file);
            if (ads.length >= 10000)
                throw new Error("ad scan limit exceeded; narrow adRoots");
            const text = await fs.readFile(file, "utf8");
            const data = readAdData(text, file);
            ads.push({ adConfigPath: file, root, text, data, internalId: parseInternalIdValue(data.internal_id) });
        }
    }
    for (const root of roots)
        await visit(root, root, 0);
    return ads;
}
function reference(ad) {
    return { internalId: ad.internalId, kleinanzeigenId: ad.data.id ?? null, title: ad.data.title ?? "", adPath: displayPathForAd(ad.adConfigPath, ad.root) };
}
export function internalIdOverview(ads) {
    const index = new Map();
    for (const ad of ads)
        if (ad.internalId !== null)
            index.set(ad.internalId, [...(index.get(ad.internalId) ?? []), ad]);
    return {
        adsWithoutInternalId: ads.filter(ad => ad.internalId === null).length,
        internalIdDuplicates: [...index].filter(([, entries]) => entries.length > 1).map(([internalId, entries]) => ({ internalId, ads: entries.map(reference) })),
        nextFreeInternalId: Math.max(0, ...ads.map(ad => ad.internalId ?? 0)) + 1,
    };
}
export function assertUniqueInternalIds(ads) {
    if (internalIdOverview(ads).internalIdDuplicates.length)
        throw new Error("duplicate internal IDs under adRoots; resolve duplicates before changing ads");
}
export async function resolveInternalIdScope(ids, config = {}) {
    const ads = await collectLocalAds(config);
    return normalizeInternalIds(ids).map(id => {
        const matches = ads.filter(ad => ad.internalId === id);
        if (!matches.length)
            throw new Error("internal ID " + id + " was not found under adRoots");
        if (matches.length > 1)
            throw new Error("internal ID " + id + " is used by multiple ads; resolve the duplicate first");
        return matches[0].adConfigPath;
    });
}
export async function resolveSingleIdentityAd(params = {}, config = {}) {
    const ids = normalizeInternalIds(params.internalIds, { maxItems: 1 });
    const files = normalizeStringArray(params.adConfigPaths, "adConfigPaths", { maxItems: 1 });
    const dirs = normalizeStringArray(params.adDirectories, "adDirectories", { maxItems: 1 });
    if (ids.length + files.length + dirs.length !== 1)
        throw new Error("provide exactly one internalIds, adConfigPaths or adDirectories entry");
    if (ids.length)
        return (await resolveInternalIdScope(ids, config))[0];
    return resolveAdConfigPathEntry((files.length ? files : dirs)[0], config, { kind: files.length ? "file" : "directory" });
}
// Serialize local ID allocation within this process, including draft creation.
let mutationTail = Promise.resolve();
/** @template T @param {() => Promise<T>} callback @returns {Promise<T>} */
export function withAdIdentityLock(callback) {
    const result = mutationTail.then(callback);
    mutationTail = result.catch(() => { });
    return result;
}
export async function assignKleinanzeigenInternalIds(params = {}, config = {}) {
    if (params.confirm !== true)
        throw new Error("confirm must be true before assigning internal IDs");
    return withAdIdentityLock(async () => {
        const ads = await collectLocalAds(config);
        assertUniqueInternalIds(ads);
        let next = internalIdOverview(ads).nextFreeInternalId;
        const missing = ads.filter(ad => ad.internalId === null && !ad.adConfigPath.endsWith(".json"));
        if (next + missing.length - 1 > 999999999)
            throw new Error("internal ID range exhausted");
        const assigned = [];
        for (const ad of missing) {
            ad.internalId = next++;
            await fs.writeFile(ad.adConfigPath, setAdYamlFields(ad.text, { internal_id: ad.internalId }), "utf8");
            assigned.push(reference(ad));
        }
        return { ok: true, operation: "assign_internal_ids", changed: assigned.length > 0, assigned, skippedNonYaml: ads.filter(ad => ad.adConfigPath.endsWith(".json")).length, ...internalIdOverview(ads), ...localSuccessProcessFields() };
    });
}
export async function findKleinanzeigenAd(params = {}, config = {}) {
    if (typeof params.ref !== "string" || !params.ref.trim())
        throw new Error("ref is required");
    const ref = params.ref.trim();
    const ads = await collectLocalAds(config);
    let matches;
    if (/^#?[0-9]+$/.test(ref)) {
        matches = ads.filter(ad => ad.internalId === Number(ref.replace(/^#/, "")) || (!ref.startsWith("#") && String(ad.data.id) === ref));
    }
    else {
        const terms = ref.toLocaleLowerCase().split(/\s+/);
        matches = ads.filter(ad => terms.every(term => String(ad.data.title ?? "").toLocaleLowerCase().includes(term)));
    }
    const maxResults = params.maxResults ?? 10;
    if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 50)
        throw new Error("maxResults must be between 1 and 50");
    return { ok: true, operation: "find_ad", ref, count: matches.length, ambiguous: matches.length > 1, matches: matches.slice(0, maxResults).map(reference), ...localSuccessProcessFields() };
}
export async function resolveAdImageFiles(adConfigPath, patterns) {
    const directory = await fs.realpath(path.dirname(adConfigPath));
    const files = [];
    if (!Array.isArray(patterns))
        throw new Error("images must be an array");
    for (const pattern of patterns) {
        if (typeof pattern !== "string" || path.isAbsolute(pattern) || pattern.split(/[\\/]/).includes(".."))
            throw new Error("images must be relative to the ad directory");
        const matches = (await glob(pattern, { cwd: directory, nodir: true, follow: false })).sort();
        for (const match of matches) {
            const file = await fs.realpath(path.resolve(directory, match));
            if (!pathIsInside(file, directory))
                throw new Error("image path is outside the ad directory");
            if (!files.includes(file))
                files.push(file);
        }
    }
    return files;
}
export async function computeImagesFingerprint(adConfigPath, patterns) {
    const files = await resolveAdImageFiles(adConfigPath, patterns);
    const hash = createHash("sha256");
    for (const file of files) {
        hash.update(path.relative(path.dirname(adConfigPath), file).split(path.sep).join("/"));
        hash.update("\0");
        hash.update(await fs.readFile(file));
        hash.update("\0");
    }
    // Empty selections have a fingerprint too, so image removals are detectable.
    return { fingerprint: hash.digest("hex").slice(0, 32), count: files.length };
}
export async function setKleinanzeigenAdImages(params = {}, config = {}) {
    if (params.confirm !== true)
        throw new Error("confirm must be true before changing ad images");
    if (!Array.isArray(params.images))
        throw new Error("images is required in display order");
    if (params.images.some(image => typeof image !== "string" || !image.trim()))
        throw new Error("images must contain non-empty filenames");
    const images = params.images.length ? normalizeStringArray(params.images, "images", { maxItems: 20 }) : [];
    if (images.length !== params.images.length)
        throw new Error("images must list distinct filenames");
    const file = await resolveSingleIdentityAd(params, config);
    if (!/\.ya?ml$/i.test(file))
        throw new Error("set_ad_images supports only YAML ad configs");
    const resolved = await resolveAdImageFiles(file, images);
    // This bounded port only accepts explicit local names, never copies or deletes.
    if (images.some(image => /[*?[\]{}()!]/.test(image)) || resolved.length !== images.length)
        throw new Error("images must list distinct existing local files, not globs");
    const before = await fs.readFile(file, "utf8");
    const { fingerprint } = await computeImagesFingerprint(file, images);
    const after = setAdYamlFields(before, { images, images_fingerprint: fingerprint });
    if (after !== before)
        await fs.writeFile(file, after, "utf8");
    return { ok: true, operation: "set_ad_images", changed: after !== before, images, imagesFingerprint: fingerprint, ...localSuccessProcessFields() };
}
export const SYNC_CORE_FIELDS = ["title", "description", "category", "price", "price_type"];
export const SYNC_FIELDS = [...SYNC_CORE_FIELDS, "type", "shipping_type", "shipping_costs", "shipping_options", "sell_directly", "special_attributes"];
function comparable(field, value, local, categories) {
    if (value === undefined || value === null || value === "")
        return null;
    if (field === "title" || field === "description") {
        let text = String(value).trim();
        if (field === "description") {
            const prefix = String(local.description_prefix ?? "").trim();
            const suffix = String(local.description_suffix ?? "").trim();
            if (prefix && text.startsWith(prefix))
                text = text.slice(prefix.length);
            if (suffix && text.endsWith(suffix))
                text = text.slice(0, -suffix.length);
        }
        return text.replace(/\s+/g, " ").trim();
    }
    if (field === "category")
        return categories[String(value).trim()] ?? String(value).trim();
    if (["price", "shipping_costs"].includes(field))
        return Number.isFinite(Number(value)) ? Number(value) : String(value);
    if (Array.isArray(value))
        return value.map(String).sort();
    if (typeof value === "object")
        return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== null && v !== "").sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, String(v)]));
    return value;
}
export function compareWithOnline(local, online, builtinCategories = {}) {
    return SYNC_FIELDS.filter(field => SYNC_CORE_FIELDS.includes(field) || local[field] !== undefined).filter(field => JSON.stringify(comparable(field, local[field], local, builtinCategories)) !== JSON.stringify(comparable(field, online[field], local, builtinCategories))).map(field => ({ field, local: local[field] ?? null, online: online[field] ?? null }));
}
export function onlineStateHash(online, local, builtinCategories = {}) {
    const state = Object.fromEntries(SYNC_FIELDS.map(field => [field, comparable(field, online[field], local, builtinCategories)]));
    state.images = Array.isArray(online.images) ? online.images.length : 0;
    return createHash("sha256").update(JSON.stringify(state)).digest("hex").slice(0, 32);
}
// Compare a caller-supplied downloaded snapshot, offline and read-only. This is
// deliberately not the browser-backed upstream sync_check/apply operation.
export async function compareKleinanzeigenAdSnapshot(params = {}, config = {}) {
    const file = await resolveSingleIdentityAd(params, config);
    const local = readAdData(await fs.readFile(file, "utf8"), file);
    const online = params.onlineAd;
    if (!online || typeof online !== "object" || Array.isArray(online))
        throw new Error("onlineAd snapshot must be an object");
    if (!local.id || !online.id || String(local.id) !== String(online.id))
        throw new Error("snapshot Kleinanzeigen ID must match the local ad");
    const { BUILTIN_CATEGORIES } = await import(new URL("../miniclaw/dist/resources/categories.js", import.meta.url).href);
    const differences = compareWithOnline(local, online, BUILTIN_CATEGORIES);
    const images = await resolveAdImageFiles(file, local.images ?? []);
    const onlineImages = Array.isArray(online.images) ? online.images : [];
    const imageCountDiffers = images.length !== onlineImages.length;
    return { ok: true, operation: "compare_ad_snapshot", changed: false, internalId: parseInternalIdValue(local.internal_id), kleinanzeigenId: String(local.id), inSync: differences.length === 0 && !imageCountDiffers, differences, onlineHash: onlineStateHash(online, local, BUILTIN_CATEGORIES), images: { local: images.length, online: onlineImages.length, countDiffers: imageCountDiffers, note: "Only image counts are compared; online images are re-encoded." }, ...localSuccessProcessFields() };
}
/** Resolve stable local IDs before the normal operation argument/approval pipeline. */
export async function withInternalIdScope(operation, params = {}, config = {}) {
    if (params.internalIds === undefined)
        return params;
    if (!["publish", "update", "extend", "delete", "download", "verify"].includes(operation))
        throw new Error("internalIds is unsupported for this operation");
    if (["adIds", "adConfigPaths", "adDirectories"].some(key => params[key] !== undefined))
        throw new Error("internalIds cannot be combined with another ad scope");
    const paths = await resolveInternalIdScope(params.internalIds, config);
    const { internalIds: _ids, ...rest } = params;
    if (operation === "delete" || operation === "download") {
        const adIds = [];
        for (const file of paths) {
            const data = readAdData(await fs.readFile(file, "utf8"), file);
            if (!/^[0-9]+$/.test(String(data.id ?? "")))
                throw new Error("internal ID has no valid Kleinanzeigen ID (never published)");
            adIds.push(String(data.id));
        }
        return { ...rest, adIds };
    }
    return { ...rest, adConfigPaths: paths };
}
/** Refresh selected YAML fingerprints before the runtime's changed selector.
 * First baselines of unchanged ads also rebase their content_hash; subsequent
 * byte/order/removal changes intentionally leave the old hash untouched.
 */
export async function refreshImageFingerprints(adConfigPaths, config = {}, hashing) {
    hashing ??= await import(new URL("../miniclaw/dist/model/content-hash.js", import.meta.url).href);
    const changes = [];
    for (const entry of [...new Set(adConfigPaths)]) {
        const file = await resolveAdConfigPathEntry(entry, config, { kind: "file" });
        if (!/\.ya?ml$/i.test(file))
            continue;
        const text = await fs.readFile(file, "utf8");
        const data = readAdData(text, file);
        const current = await computeImagesFingerprint(file, data.images ?? []);
        if (data.images_fingerprint === current.fingerprint)
            continue;
        const baseline = !data.images_fingerprint && typeof data.content_hash === "string" && hashing.contentHashForAd(data) === data.content_hash;
        const fields = { images_fingerprint: current.fingerprint };
        if (baseline)
            fields.content_hash = hashing.contentHashForAd({ ...data, ...fields });
        await fs.writeFile(file, setAdYamlFields(text, fields), "utf8");
        changes.push({ internalId: parseInternalIdValue(data.internal_id), imageCount: current.count, baseline });
    }
    return changes;
}
