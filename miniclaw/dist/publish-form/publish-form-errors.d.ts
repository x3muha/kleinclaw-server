export declare class CategoryResolutionError extends Error {
    constructor(message: string);
}
export declare class CaptchaEncountered extends Error {
    readonly restartDelaySeconds: number | null;
    constructor(restartDelaySeconds?: number | null);
}
export declare class PublishSubmissionUncertainError extends Error {
    constructor(message?: string);
}
export declare class PublishResultUncertainError extends Error {
    readonly adId: number | null;
    readonly mode: "publish" | "update";
    constructor(adId?: number | null, detail?: string, mode?: "publish" | "update");
}
export declare class AdFormValidationError extends Error {
    constructor(errors: readonly string[]);
}
