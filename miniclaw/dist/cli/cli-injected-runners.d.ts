import { type Workspace } from "../workspace.js";
import { type LoadedSideEffectAds } from "./cli-loaders.js";
import { type Command, type ParsedArgs, type SideEffectHandlers } from "./cli-types.js";
export declare function hasInjectedPublishUpdateHandlers(command: Command | string, sideEffects: SideEffectHandlers | undefined): boolean;
export declare function runInjectedPublishUpdateCommand(parsed: ParsedArgs, sideEffects: SideEffectHandlers, loaded?: LoadedSideEffectAds): Promise<number>;
export declare function hasInjectedDeleteHandlers(command: Command | string, sideEffects: SideEffectHandlers | undefined): boolean;
export declare function runInjectedDeleteCommand(parsed: ParsedArgs, sideEffects: SideEffectHandlers, loaded?: LoadedSideEffectAds): Promise<number>;
export declare function hasInjectedExtendHandlers(command: Command | string, sideEffects: SideEffectHandlers | undefined): boolean;
export declare function runInjectedExtendCommand(parsed: ParsedArgs, sideEffects: SideEffectHandlers, loaded?: LoadedSideEffectAds): Promise<number>;
export declare function hasInjectedDownloadHandlers(command: Command | string, sideEffects: SideEffectHandlers | undefined): boolean;
/**
 * Report (never delete) leftovers of interrupted earlier runs. A staging
 * folder is replaced only when its own ad ID is downloaded again.
 *
 * Call this before the browser session starts: a previous run that is still
 * shutting down may remove its own staging folder meanwhile, and this run
 * stages into the same folder names later.
 */
export declare function reportStaleDownloadFolders(downloadDir: string): void;
export declare function runInjectedDownloadCommand(parsed: ParsedArgs, sideEffects: SideEffectHandlers, workspace: Workspace, { staleFoldersReported }?: {
    staleFoldersReported?: boolean;
}): Promise<number>;
