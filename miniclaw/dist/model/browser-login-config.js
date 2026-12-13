/*
 * SPDX-FileCopyrightText: © Sebastian Thomschke and contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 * SPDX-ArtifactOfProjectHomePage: https://github.com/Second-Hand-Friends/kleinanzeigen-bot/
 */
import { ValidationError } from "./validation-error.js";
function mapping(input, label) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
        throw new ValidationError(label + " must be a mapping/object");
    }
}
function stringValue(value, label) {
    if (value === undefined || value === null)
        return "";
    if (typeof value !== "string")
        throw new ValidationError(label + " must be a string");
    return value;
}
function booleanValue(value, fallback, label) {
    if (value === undefined)
        return fallback;
    if (typeof value !== "boolean")
        throw new ValidationError(label + " must be a boolean");
    return value;
}
function stringArray(value, label) {
    if (value === undefined)
        return [];
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim() || entry.includes(String.fromCharCode(0)))) {
        throw new ValidationError(label + " must contain non-empty strings");
    }
    return [...value];
}
export class BrowserConfig {
    arguments;
    binaryLocation;
    extensions;
    usePrivateWindow;
    userDataDir;
    profileName;
    noSandbox;
    constructor(input = {}) {
        mapping(input, "browser");
        this.arguments = stringArray(input.arguments, "browser.arguments");
        this.binaryLocation = stringValue(input.binaryLocation ?? input.binary_location, "browser.binary_location");
        this.extensions = stringArray(input.extensions, "browser.extensions");
        this.usePrivateWindow = booleanValue(input.usePrivateWindow ?? input.use_private_window, true, "browser.use_private_window");
        this.userDataDir = stringValue(input.userDataDir ?? input.user_data_dir, "browser.user_data_dir");
        this.profileName = stringValue(input.profileName ?? input.profile_name, "browser.profile_name");
        this.noSandbox = booleanValue(input.noSandbox ?? input.no_sandbox, false, "browser.no_sandbox");
        if (this.profileName && (this.profileName === "." || this.profileName === ".." || this.profileName.includes("/") || this.profileName.includes(String.fromCharCode(92)) || this.profileName.includes(String.fromCharCode(0)))) {
            throw new ValidationError("browser.profile_name must be a single profile directory name");
        }
    }
}
export class LoginConfig {
    mode;
    expectedAccountSha256;
    username;
    password;
    constructor(input = {}) {
        mapping(input, "login");
        this.mode = input.mode ?? "credentials";
        if (this.mode !== "credentials" && this.mode !== "manual") {
            throw new ValidationError("login.mode must be credentials or manual");
        }
        this.username = stringValue(input.username, "login.username");
        this.password = stringValue(input.password, "login.password");
        this.expectedAccountSha256 = stringValue(input.expectedAccountSha256 ?? input.expected_account_sha256, "login.expected_account_sha256").trim().toLowerCase();
        if (this.expectedAccountSha256 && !/^[a-f0-9]{64}$/.test(this.expectedAccountSha256)) {
            throw new ValidationError("login.expected_account_sha256 must be a SHA-256 hex digest");
        }
        if (this.mode === "manual" && (this.username || this.password)) {
            throw new ValidationError("Manual login forbids login.username and login.password; no credential fallback is allowed");
        }
        // Unbound manual configs are valid for offline authoring/init. Authentication
        // fails closed with needs_login until the operator privately supplies the pin.
    }
}
