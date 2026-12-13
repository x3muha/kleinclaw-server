import { buildRedactions, sanitizeText, } from "./process-boundary.js";
import { describeFsError } from "./path-labels.js";
function textResult(payload) {
    return {
        content: [{
                type: "text",
                text: JSON.stringify(payload, null, 2),
            }],
        // Code-mode callers receive `details` as the call's return value, so it
        // must carry the same sanitized payload as the text content; a summary-only
        // object hid list/download results from the agent.
        details: {
            ...payload,
            ok: payload.ok,
            operation: payload.operation,
            exitCode: payload.exitCode,
            timedOut: payload.timedOut,
            needsUserAction: payload.needsUserAction ?? false,
        },
    };
}
export function describeToolError(error, config = {}) {
    const fsMessage = describeFsError(error, config);
    const raw = fsMessage ??
        (error instanceof Error ? error.message : String(error ?? "unknown error"));
    const sanitized = sanitizeText(raw, buildRedactions(config), 2000);
    return sanitized || "unknown error (details redacted)";
}
function errorTextResult(error, operation, config) {
    const message = describeToolError(error, config);
    const payload = {
        ok: false,
        operation,
        error: message,
        outcome: {
            success: false,
            status: "error",
            summary: `${operation} failed: ${message}`,
        },
        exitCode: null,
        signal: null,
        timedOut: false,
        needsUserAction: false,
    };
    return textResult({ ...payload, stdout: "", stderr: message });
}
export function handledTool(config, { operation, handler, ...tool }) {
    return {
        ...tool,
        name: `kleinanzeigen_${operation}`,
        label: `Kleinanzeigen ${tool.label}`,
        async execute(_toolCallId, params = {}) {
            try {
                return textResult(await handler(config, params));
            }
            catch (error) {
                return errorTextResult(error, operation, config);
            }
        },
    };
}
