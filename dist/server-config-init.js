/* SPDX-License-Identifier: AGPL-3.0-or-later */
import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { stringify } from "yaml";
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const unsafePathCharacters = { test: (value) => [...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127 ||
        "*?{}[]!()".includes(character) || character.charCodeAt(0) === 92) };
function configuredPath(value, name) {
    if (typeof value !== "string" || !value || value !== value.trim() ||
        !path.isAbsolute(value) || unsafePathCharacters.test(value) ||
        value.split(path.sep).includes("..")) {
        throw new Error(name + " must be an explicit absolute path without traversal or glob characters");
    }
    return path.resolve(value);
}
function inside(candidate, root) {
    const relative = path.relative(root, candidate);
    return relative !== "" && relative !== ".." &&
        !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}
function location(config) {
    const workspace = config.workingDirectory === undefined
        ? undefined : configuredPath(config.workingDirectory, "workingDirectory");
    const target = config.configPath === undefined
        ? (workspace ? path.join(workspace, "config.yaml") : undefined)
        : configuredPath(config.configPath, "configPath");
    if (!target)
        throw new Error("Operator must configure configPath or workingDirectory before config_init");
    const parent = path.dirname(target);
    const base = workspace ?? parent;
    if (base === path.parse(base).root || (workspace && !inside(target, workspace))) {
        throw new Error("config_init target must be contained in the configured workspace");
    }
    const extension = path.extname(target).toLowerCase();
    if (![".yaml", ".yml", ".json"].includes(extension)) {
        throw new Error("config_init requires a YAML or JSON config target");
    }
    if (!Array.isArray(config.adRoots) || !config.adRoots.length || config.adRoots.length > 50) {
        throw new Error("config_init requires explicit narrow adRoots");
    }
    const roots = [...new Set(config.adRoots.map((root) => configuredPath(root, "adRoots")))];
    if (roots.some((root) => !inside(root, base) || root === target || inside(target, root))) {
        throw new Error("adRoots must be strict workspace subdirectories and exclude the config target");
    }
    return { target, parent, roots, extension };
}
function anchored(handle, name) {
    return "/proc/self/fd/" + handle.fd + "/" + name;
}
// Node has no openat API. On Linux, proc fd paths give equivalent anchored
// directory traversal. Never fall back to a check-then-write pathname on hosts
// without it. O_NOFOLLOW applies to every untrusted path component.
async function pinDirectory(directory, create, pins, missing) {
    let handle = await fs.open("/", directoryFlags);
    pins.push({ handle, name: "/" });
    for (const component of directory.split(path.sep).filter(Boolean)) {
        const name = anchored(handle, component);
        if (create) {
            try {
                await fs.mkdir(name, { mode: 0o700 });
            }
            catch (error) {
                if (error.code !== "EEXIST")
                    throw error;
            }
        }
        try {
            handle = await fs.open(name, directoryFlags);
        }
        catch (error) {
            if (missing && error.code === "ENOENT") {
                missing.push(name);
                return handle;
            }
            throw error;
        }
        pins.push({ handle, name });
    }
    return handle;
}
async function assertPins(pins, missing) {
    for (const pin of pins) {
        const current = await fs.lstat(pin.name);
        const original = await pin.handle.stat();
        if (!current.isDirectory() || current.dev !== original.dev || current.ino !== original.ino) {
            throw new Error("config_init directory changed during initialization");
        }
    }
    for (const name of missing) {
        try {
            await fs.lstat(name);
        }
        catch (error) {
            if (error.code === "ENOENT")
                continue;
            throw error;
        }
        throw new Error("config_init adRoots changed during initialization");
    }
}
async function assertOutput(output, name) {
    const created = await output.stat();
    const current = await fs.lstat(name);
    if (!created.isFile() || !current.isFile() || created.nlink !== 1 ||
        (created.mode & 0o7777) !== 0o600 || current.dev !== created.dev ||
        current.ino !== created.ino) {
        throw new Error("config_init output changed during initialization");
    }
}
export async function initializeKleinanzeigenConfig(config = {}, params = {}) {
    if (params.confirm !== true)
        throw new Error("confirm must be true for config_init");
    if (Object.keys(params).some((key) => key !== "confirm")) {
        throw new Error("config_init accepts only confirm; paths and credentials are operator-managed");
    }
    const { target, parent, roots, extension } = location(config);
    if (process.platform !== "linux" || !constants.O_NOFOLLOW || !constants.O_DIRECTORY) {
        throw new Error("config_init requires Linux no-follow directory handles");
    }
    const pins = [];
    const missing = [];
    let output;
    try {
        // Validate procfs before creating any directories.
        await fs.access("/proc/self/fd");
        const directory = await pinDirectory(parent, true, pins);
        const stat = await directory.stat();
        if ((stat.mode & 0o7777) !== 0o700 || stat.uid !== process.getuid?.()) {
            throw new Error("config_init parent must be operator-owned with mode 0700; existing permissions are not changed");
        }
        // Existing adRoots must not resolve through symlinks. Missing roots are
        // allowed for a new workspace, but this tool does not create ad content.
        for (const root of roots)
            await pinDirectory(root, false, pins, missing);
        const document = {
            // Account binding is supplied by the operator privately after initialization.
            // An unbound manual configuration is valid but must never authenticate.
            login: { mode: "manual" },
            ad_files: roots.map((root) => root + "/**/{ad,ad_*}.{json,yml,yaml}"),
            ad_defaults: { active: false, shipping_type: "PICKUP", sell_directly: false },
            publishing: { delete_old_ads: "NEVER", delete_old_ads_by_title: false },
            browser: {
                arguments: [], binary_location: "", extensions: [],
                use_private_window: true, user_data_dir: "", profile_name: "",
            },
        };
        const content = extension === ".json"
            ? JSON.stringify(document, null, 2) + String.fromCharCode(10) : stringify(document);
        await assertPins(pins, missing);
        // O_EXCL (wx) rejects every existing entry, including dangling symlinks.
        const outputName = anchored(directory, path.basename(target));
        output = await fs.open(outputName, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        await assertPins(pins, missing);
        await assertOutput(output, outputName);
        await output.writeFile(content, "utf8");
        await output.sync();
        await assertPins(pins, missing);
        await assertOutput(output, outputName);
        return {
            ok: true, operation: "config_init", created: true,
            inactiveDefaults: true, credentialsIncluded: false,
            exitCode: 0, timedOut: false, needsUserAction: false,
        };
    }
    catch (error) {
        // Do not echo OS errors (they contain paths), read existing contents, or
        // unlink by pathname: a competing process could replace that entry. A
        // failed partial creation stays private and requires operator inspection.
        if (error.code === "EEXIST") {
            throw new Error("config_init refuses to overwrite an existing target");
        }
        if (error instanceof Error && error.message.startsWith("config_init"))
            throw error;
        throw new Error("config_init refused an unsafe, changed, or inaccessible filesystem target");
    }
    finally {
        await output?.close();
        for (const { handle } of pins.reverse())
            await handle.close();
    }
}
