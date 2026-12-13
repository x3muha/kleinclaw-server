import path from "node:path";
/*
 * Human readable, config-relative names for paths in error messages.
 *
 * Tool output must never contain absolute host paths, credentials, cookies or
 * browser profiles. Instead of the opaque `[redacted-path]` we name the config
 * key a path belongs to (`adRoots[0] "listings"`, `workingDirectory`,
 * `configPath`) plus a relative tail, so the user can tell what is missing.
 */
function stringList(value) {
    return Array.isArray(value)
        ? value.filter((entry) => typeof entry === "string" && entry.trim())
        : [];
}
function insideRelative(candidate, root) {
    const relative = path.relative(root, candidate);
    if (relative === "")
        return "";
    if (relative.startsWith("..") || path.isAbsolute(relative))
        return null;
    return relative;
}
function workingDirectoryOf(config = {}) {
    if (typeof config.workingDirectory === "string" && config.workingDirectory.trim()) {
        return path.resolve(config.workingDirectory.trim());
    }
    if (typeof config.configPath === "string" && config.configPath.trim()) {
        return path.dirname(path.resolve(config.configPath.trim()));
    }
    return null;
}
/** Display name of a configured adRoot without leaking its absolute prefix. */
export function adRootDisplayName(root, config = {}) {
    const raw = String(root ?? "").trim();
    if (!raw)
        return "(empty)";
    if (!path.isAbsolute(raw))
        return raw;
    const workingDirectory = workingDirectoryOf(config);
    if (workingDirectory) {
        const relative = insideRelative(path.resolve(raw), workingDirectory);
        if (relative)
            return relative;
    }
    return path.basename(path.resolve(raw)) || raw;
}
export function adRootLabel(root, index, config = {}) {
    return `adRoot "${adRootDisplayName(root, config)}" (configured under adRoots[${index}])`;
}
/** Name a path relative to the config key that owns it. */
export function describeConfiguredPath(value, config = {}) {
    const raw = String(value ?? "").trim();
    if (!raw)
        return "(empty path)";
    const resolved = path.resolve(raw);
    if (typeof config.configPath === "string" && config.configPath.trim() &&
        path.resolve(config.configPath.trim()) === resolved) {
        return "configPath";
    }
    const roots = stringList(config.adRoots);
    for (const [index, root] of roots.entries()) {
        const relative = insideRelative(resolved, path.resolve(root.trim()));
        if (relative === null)
            continue;
        const name = `adRoots[${index}] "${adRootDisplayName(root, config)}"`;
        return relative ? `${name}/${relative}` : name;
    }
    const workingDirectory = workingDirectoryOf(config);
    if (workingDirectory) {
        const relative = insideRelative(resolved, workingDirectory);
        if (relative !== null) {
            return relative ? `workingDirectory/${relative}` : "workingDirectory";
        }
    }
    return `.../${path.basename(resolved)}`;
}
const ERRNO_TEXT = Object.freeze({
    EACCES: "permission denied",
    EEXIST: "already exists",
    EISDIR: "is a directory, expected a file",
    ELOOP: "too many symbolic links",
    EMFILE: "too many open files",
    ENAMETOOLONG: "path name too long",
    ENOENT: "does not exist",
    ENOSPC: "no space left on device",
    ENOTDIR: "a parent is not a directory",
    ENOTEMPTY: "directory is not empty",
    EPERM: "operation not permitted",
    EROFS: "read-only file system",
});
/**
 * Turn a Node.js file-system error into a readable message with
 * config-relative path names. Returns null for non file-system errors.
 */
export function describeFsError(error, config = {}) {
    const code = typeof error?.code === "string" ? error.code : "";
    if (!code || !(code in ERRNO_TEXT) || typeof error?.path !== "string") {
        return null;
    }
    const subject = describeConfiguredPath(error.path, config);
    const syscall = typeof error.syscall === "string" ? ` [${error.syscall}]` : "";
    const dest = typeof error.dest === "string"
        ? ` -> ${describeConfiguredPath(error.dest, config)}`
        : "";
    return `${subject}${dest} ${ERRNO_TEXT[code]} (${code}${syscall})`;
}
