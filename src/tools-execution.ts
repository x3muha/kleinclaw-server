import {
  buildRedactions, sanitizeText, type RedactionConfig,
} from "./process-boundary.js";
import { type Schema } from "./tools-schemas.js";
import { describeFsError } from "./path-labels.js";

export interface Config extends RedactionConfig {
  approvalMode?: unknown;
  [key: string]: unknown;
}
export type Params = Record<string, unknown>;
export type Payload = Record<string, unknown>;
export type ToolHandler = (
  config: Config,
  params: Params,
) => Payload | Promise<Payload>;
export interface ToolDefinition {
  description: string;
  handler: ToolHandler;
  label: string;
  operation: string;
  parameters: Schema;
}

function textResult(payload: Payload) {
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

export type ToolResult = ReturnType<typeof textResult>;
export interface KleinanzeigenTool {
  description: string;
  execute(toolCallId: string, params?: Params): Promise<ToolResult>;
  label: string;
  name: string;
  parameters: Schema;
}

export function describeToolError(error: unknown, config: Config = {}): string {
  const fsMessage = describeFsError(error, config);
  const raw = fsMessage ??
    (error instanceof Error ? error.message : String(error ?? "unknown error"));
  const sanitized = sanitizeText(raw, buildRedactions(config), 2000);
  return sanitized || "unknown error (details redacted)";
}

function errorTextResult(
  error: unknown,
  operation: string,
  config: Config,
): ToolResult {
  const message = describeToolError(error, config);
  const payload: Payload = {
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

export function handledTool(
  config: Config,
  { operation, handler, ...tool }: ToolDefinition,
): KleinanzeigenTool {
  return {
    ...tool,
    name: `kleinanzeigen_${operation}`,
    label: `Kleinanzeigen ${tool.label}`,
    async execute(_toolCallId, params = {}) {
      try {
        return textResult(await handler(config, params));
      } catch (error) {
        return errorTextResult(error, operation, config);
      }
    },
  };
}
