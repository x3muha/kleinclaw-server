import { LoginConfig } from "../model/browser-login-config.js";
import { type Workspace } from "../workspace.js";
import { type ParsedArgs } from "./cli-types.js";
/** Machine-readable result line on stdout; everything else goes to stderr. */
export declare const RESULT_MARKER = "KLEINCLAW_RESULT ";
export interface ReadPage {
    close?(): Promise<void>;
    goto(url: string, options?: {
        timeout?: number;
        waitUntil?: "load" | "domcontentloaded";
    }): Promise<void>;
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
export declare function messageAccountSha256(credentials: LoginConfig): string | null;
export declare function assertBoundMessageSession(page: ReadPage, credentials: LoginConfig): Promise<void>;
export declare function runMarketSearch(parsed: ParsedArgs, workspace: Workspace | null, openSession?: OpenReadSession): Promise<number>;
export declare function runMessages(parsed: ParsedArgs, workspace: Workspace | null, openSession?: OpenReadSession): Promise<number>;
/** Sends one reply after re-checking the conversation in the page. */
export declare function runSendMessage(parsed: ParsedArgs, workspace: Workspace | null, openSession?: OpenReadSession): Promise<number>;
