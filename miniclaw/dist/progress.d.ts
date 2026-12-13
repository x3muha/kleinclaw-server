export declare const PROGRESS_SCHEMA_VERSION = 1;
/**
 * "uncertain": the form was submitted but the result was neither confirmed
 * nor refuted; the ad may be online and must not be retried blindly.
 */
export type ProgressItemStatus = "started" | "done" | "failed" | "skipped" | "uncertain";
export type ProgressEvent = {
    type: "run";
    status: "started";
    command: string;
    selector?: string;
} | {
    type: "run";
    status: "finished";
    exitCode: number;
} | {
    type: "phase";
    phase: string;
    total?: number;
    ids?: (number | string)[];
} | {
    type: "item";
    status: ProgressItemStatus;
    id: number | string | null;
    reason?: string;
    durationMs?: number;
    attempt?: number;
    /** Non-fatal findings for a finished item. */
    warnings?: string[];
} | {
    type: "warning";
    kind: "stale_staging";
    entries: {
        id: number | null;
        kind: "staging" | "backup";
        name: string;
    }[];
} | {
    /** Informational run notice; never a failure reason. */
    type: "warning";
    kind: "notice";
    source: string;
    message: string;
};
export interface ProgressReporter {
    emit(event: ProgressEvent): void;
}
export declare function shortReason(value: unknown): string;
export declare function createProgressReporter(filePath: string | null, { stderr }?: {
    stderr?: boolean;
}): ProgressReporter;
export declare const NOOP_PROGRESS: ProgressReporter;
export declare function setActiveProgressReporter(reporter: ProgressReporter | null): void;
export declare function activeProgress(): ProgressReporter;
/** Leftover staging/backup folders of interrupted downloads. */
export declare function findStaleDownloadFolders(downloadDir: string): {
    id: number | null;
    kind: "staging" | "backup";
    name: string;
}[];
