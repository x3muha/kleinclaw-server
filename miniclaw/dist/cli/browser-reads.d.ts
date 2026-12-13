import { type LoginConfig } from "../model/browser-login-config.js";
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
export declare function assertBoundMessageSession(page: ReadPage, credentials: LoginConfig): Promise<void>;
export declare function runMarketSearch(parsed: ParsedArgs, workspace: Workspace | null, openSession?: OpenReadSession): Promise<number>;
export declare function runMessages(parsed: ParsedArgs, workspace: Workspace | null, openSession?: OpenReadSession): Promise<number>;
/** Sends one reply after re-checking the conversation in the page. */
export declare function runSendMessage(parsed: ParsedArgs, workspace: Workspace | null, openSession?: OpenReadSession): Promise<number>;
