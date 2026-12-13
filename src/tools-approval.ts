import path from "node:path";

type Config = Record<string, unknown>;
type Params = Record<string, unknown>;

export const SIDE_EFFECT_TOOL_NAMES = new Set<string>([
  "kleinanzeigen_config_init",
  "kleinanzeigen_publish",
  "kleinanzeigen_send_message",
  "kleinanzeigen_assign_internal_ids",
  "kleinanzeigen_set_ad_images",
  "kleinanzeigen_update",
  "kleinanzeigen_delete",
  "kleinanzeigen_download",
  "kleinanzeigen_extend",
  "kleinanzeigen_browser_configure",
  "kleinanzeigen_draft_ad",
  "kleinanzeigen_set_ad_active",
]);

export const KLEINANZEIGEN_TOOL_PREFIX = "kleinanzeigen_";

export interface ApprovalHookEvent {
  params?: unknown;
  toolName?: unknown;
}

export interface ApprovalHookOptions {
  approvalToolNames: Iterable<string>;
  config?: Config;
  isDisposed?: () => boolean;
}

export type ApprovalHookResult =
  | undefined
  | { block: true; blockReason: string }
  | {
    requireApproval: {
      description: string;
      onResolution(): Promise<void>;
      severity: "warning";
      timeoutMs: number;
      title: string;
    };
  };

function safeToolName(event: unknown): string | undefined {
  try {
    const value = (event as ApprovalHookEvent | null | undefined)?.toolName;
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

function safeErrorText(error: unknown): string {
  try {
    const text = error instanceof Error ? error.message : String(error);
    // Never echo paths or values from params; keep only a short generic hint.
    return truncateText(text.replace(/\/[^\s'"]+/g, "[path]"), 120);
  } catch {
    return "unknown error";
  }
}

/**
 * Snapshot the config values the approval description needs as plain data, so
 * the hook keeps no reference to runtime handles (command runner, api) that a
 * plugin reload or generation disposal may release.
 */
function approvalConfigSnapshot(config: Config = {}): Config {
  const adRoots = Array.isArray(config.adRoots)
    ? config.adRoots.filter((root): root is string => typeof root === "string")
    : [];
  return { adRoots: [...adRoots] };
}

/**
 * Build the `before_tool_call` handler.
 *
 * Contract (regression for "Tool call blocked because before_tool_call hook
 * failed" after plugin reloads):
 * - Calls of tools that are not `kleinanzeigen_*` return `undefined` before
 *   anything else runs, without touching config, runtime, or the event params.
 * - The handler never throws. A failure while preparing a KleinClaw approval
 *   blocks only that KleinClaw call with a readable reason.
 * - After the owning plugin generation is disposed, KleinClaw calls routed to
 *   this stale handler are blocked with a retry hint; foreign tools still pass.
 */
export function createKleinanzeigenApprovalHook(
  { approvalToolNames, config = {}, isDisposed }: ApprovalHookOptions,
): (event: unknown) => ApprovalHookResult {
  const gated = new Set<string>(approvalToolNames);
  const snapshot = approvalConfigSnapshot(config);

  return function kleinanzeigenBeforeToolCall(event: unknown): ApprovalHookResult {
    const toolName = safeToolName(event);
    if (!toolName || !toolName.startsWith(KLEINANZEIGEN_TOOL_PREFIX)) {
      return undefined;
    }
    if (!gated.has(toolName)) {
      return undefined;
    }
    try {
      if (isDisposed?.()) {
        return {
          block: true,
          blockReason:
            "KleinClaw was reloaded while this turn was running; " +
            "retry the call so it uses the current plugin version.",
        };
      }
      const rawParams = (event as ApprovalHookEvent).params;
      const params = rawParams && typeof rawParams === "object" &&
          !Array.isArray(rawParams)
        ? rawParams as Params
        : {};
      return {
        requireApproval: {
          title: "Run Kleinanzeigen local operation",
          description: buildKleinanzeigenApprovalDescription({
            toolName,
            params,
            config: snapshot,
          }),
          severity: "warning",
          timeoutMs: 120000,
          // Server integration never persists an approval downgrade. The host
          // may allow this invocation, but every subsequent gated call asks again.
          async onResolution() {},
        },
      };
    } catch (error) {
      return {
        block: true,
        blockReason:
          `KleinClaw could not prepare the approval request for ${toolName}: ` +
          `${safeErrorText(error)}. The call was not executed; retry it.`,
      };
    }
  };
}

export function resolveApprovalToolNames(
  tools: readonly { name: string }[],
  config: Config = {},
): Set<string> {
  const mode = typeof config.approvalMode === "string"
    ? config.approvalMode
    : "all";
  if (mode === "none") return new Set();
  if (mode === "mutating") return new Set(SIDE_EFFECT_TOOL_NAMES);
  return new Set(tools.map((tool) => tool.name));
}

function relativeConfiguredPath(value: unknown, config: Config): string | null {
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }
  const raw = value.trim();
  const resolved = path.resolve(raw);
  const roots = Array.isArray(config.adRoots) ? config.adRoots : [];
  for (const root of roots) {
    if (typeof root !== "string" || !root.trim()) {
      continue;
    }
    const rootResolved = path.resolve(root);
    const relative = path.relative(rootResolved, resolved);
    if (
      relative === "" ||
      (!relative.startsWith("..") && !path.isAbsolute(relative))
    ) {
      return relative || path.basename(rootResolved);
    }
  }
  return path.isAbsolute(raw)
    ? `[redacted-path]/${path.basename(resolved)}`
    : raw;
}

function truncateText(value: string, max = 256): string {
  return value.length <= max ? value : `${value.slice(0, max - 3)}...`;
}

function appendScalar(
  lines: string[],
  label: string,
  value: unknown,
  max = 44,
  separator = ": ",
): void {
  if (typeof value !== "string" && typeof value !== "boolean") {
    return;
  }
  const text = typeof value === "string" ? truncateText(value, max) : value;
  lines.push(`${label}${separator}${text}`);
}

function summarizeList(
  values: unknown[],
  config: Config,
  max = 48,
): string | null {
  if (!values.length) {
    return null;
  }
  return truncateText(
    values
      .map((value) => relativeConfiguredPath(value, config))
      .filter((value): value is string => Boolean(value))
      .join(", "),
    max,
  );
}

export function buildKleinanzeigenApprovalDescription({
  toolName,
  params = {},
  config = {},
}: {
  toolName: string;
  params?: Params;
  config?: Config;
}): string {
  const operation = toolName.replace(/^kleinanzeigen_/, "");
  const lines = [
    "Approval is for this call; no persistent trust downgrade.",
    `Operation: ${operation}`,
  ];

  appendScalar(lines, "Include contact", params.includeContact);
  appendScalar(lines, "Keep old ads", params.keepOld);
  appendScalar(lines, "Save as site draft", params.saveDraft);
  appendScalar(lines, "Fill only; no submit", params.fillOnly);
  appendScalar(lines, "Selector", params.selector);
  const selectors = Array.isArray(params.selectors) ? params.selectors : [];
  if (selectors.length) {
    lines.push(`Selectors: ${truncateText(selectors.join(", "), 44)}`);
  }
  const adPaths = [
    ...(Array.isArray(params.adDirectories) ? params.adDirectories : []),
    ...(Array.isArray(params.adConfigPaths) ? params.adConfigPaths : []),
  ];
  const summarizedAdPaths = summarizeList(adPaths, config);
  if (summarizedAdPaths) {
    lines.push(`Ad paths (${adPaths.length}): ${summarizedAdPaths}`);
  }
  const internalIds = Array.isArray(params.internalIds) ? params.internalIds : [];
  if (internalIds.length) lines.push(`Internal IDs: ${truncateText(internalIds.join(", "), 44)}`);
  const adIds = Array.isArray(params.adIds) ? params.adIds : [];
  if (adIds.length) {
    lines.push(`Ad IDs (${adIds.length}): ${truncateText(adIds.join(", "), 44)}`);
  }
  if (typeof params.directory === "string") {
    const directory = relativeConfiguredPath(params.directory, config) ?? "";
    lines.push(`Directory: ${truncateText(directory, 44)}`);
  }
  if (
    ["verify", "publish", "update", "download", "extend"].includes(operation) &&
    !adPaths.length &&
    !internalIds.length &&
    !adIds.length
  ) {
    lines.push("Scope: miniclaw config default selection");
  }

  if (operation === "config_init") {
    lines.push("Scope: operator-configured target only; exclusive creation, no overwrite");
    lines.push("Defaults: inactive ads; no credentials");
  } else if (operation === "browser_configure" || operation === "browser_check") {
    const settings: string[] = [];
    appendScalar(settings, "browser", params.browser, 16, "=");
    appendScalar(settings, "private", params.usePrivateWindow, 16, "=");
    appendScalar(settings, "mode", params.profileMode, 16, "=");
    appendScalar(
      settings,
      "unsupported",
      params.allowUnsupportedBrowser,
      16,
      "=",
    );
    appendScalar(
      settings,
      "profile",
      params.profileName === "" ? "(default)" : params.profileName,
      16,
      "=",
    );
    if (settings.length) {
      lines.push(`Browser: ${settings.join(", ")}`);
    }
    if (typeof params.binaryLocation === "string") {
      const binary = relativeConfiguredPath(params.binaryLocation, config) ?? "";
      lines.push(`Binary: ${truncateText(binary, 28)}`);
    }
    if (typeof params.userDataDir === "string") {
      const dataDir = relativeConfiguredPath(params.userDataDir, config) ?? "";
      lines.push(`Data dir: ${truncateText(dataDir, 28)}`);
    }
  } else if (operation === "send_message") {
    appendScalar(lines, "Conversation", params.conversationId);
    appendScalar(lines, "Ad ID", params.adId);
    appendScalar(lines, "After message", params.afterMessageId);
    appendScalar(lines, "Reply", params.text, 100);
  } else if (operation === "draft_ad") {
    appendScalar(lines, "Draft file", params.fileName);
    appendScalar(lines, "Active", params.active);
    appendScalar(lines, "Overwrite", params.overwrite);
    appendScalar(lines, "Title", params.title);
    appendScalar(lines, "Category", params.category);
  } else if (operation === "set_ad_active") {
    appendScalar(lines, "Active", params.active);
  }

  return truncateText(lines.join("\n"));
}
