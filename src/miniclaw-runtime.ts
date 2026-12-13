import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  normalizeOptionalString,
  normalizePositiveInteger,
  normalizeWorkspaceMode,
} from "./input.js";
import { parseMiniclawResult } from "./miniclaw-protocol.js";
import {
  type AbortReason,
  createProgressFile,
  type ProgressSummary,
  progressFileSize,
  readProgressEvents,
  summarizeProgress,
} from "./run-progress.js";
import {
  buildRedactions,
  runProcess,
  sanitizeText,
  type CommandRunner,
  type ProcessResult,
  type RedactionConfig,
} from "./process-boundary.js";

export const OPERATIONS = Object.freeze({
  verify: { sideEffect: false },
  diagnose: { sideEffect: false },
  publish: { sideEffect: true, defaultSelector: "due" },
  update: { sideEffect: true, defaultSelector: "changed" },
  delete: { sideEffect: true, requiresIds: true },
  download: { sideEffect: true, defaultSelector: "new" },
  extend: { sideEffect: true, defaultSelector: "all" },
});

const STATUS_TIMEOUT_MS = 15000;
/** Operations that report per-item progress and use idle-based time limits. */
export const PROGRESS_OPERATIONS = new Set([
  "publish", "update", "delete", "download", "extend",
]);
export const DEFAULT_MAX_RUN_MS = 2 * 60 * 60 * 1000;
const MAX_RUN_MS_CAP = 24 * 60 * 60 * 1000;
const PROGRESS_POLL_MS = 1000;
const PROTOCOL_OUTPUT_CHARS = 65536;
const EMBEDDED_CLI = fileURLToPath(
  new URL("../miniclaw/dist/cli.js", import.meta.url),
);
const EMBEDDED_REDACTIONS = {
  runtime: { command: process.execPath, argsPrefix: [EMBEDDED_CLI] },
};

interface HostConfig extends RedactionConfig {
  commandRunner?: unknown;
  manualActionTimeoutSeconds?: unknown;
  maxOutputChars?: unknown;
  maxRunMs?: unknown;
  timeoutMs?: unknown;
  workspaceMode?: unknown;
}

interface CliConfig {
  commandRunner?: CommandRunner;
  configPath: string;
  cwd: string;
  manualActionTimeoutSeconds: number;
  maxOutputChars: number;
  /** Upper safety limit for live batch runs with progress reporting. */
  maxRunMs?: number;
  timeoutMs: number;
  workspaceMode: "portable" | "xdg";
}

function resolveConfigLocation(config: HostConfig): {
  configPath?: string;
  cwd?: string;
} {
  const configuredPath = normalizeOptionalString(config.configPath);
  const configuredCwd = normalizeOptionalString(config.workingDirectory);
  const configPath = configuredPath ??
    (configuredCwd ? path.join(configuredCwd, "config.yaml") : undefined);
  return {
    configPath,
    cwd: configuredCwd ?? (configPath ? path.dirname(configPath) : undefined),
  };
}

export const DEFAULT_MANUAL_ACTION_TIMEOUT_SECONDS = 300;

export function manualActionTimeoutSeconds(config: { manualActionTimeoutSeconds?: unknown }): number {
  return normalizePositiveInteger(
    config.manualActionTimeoutSeconds,
    DEFAULT_MANUAL_ACTION_TIMEOUT_SECONDS,
    0,
    1800,
  );
}

export function resolveCliConfig(config: HostConfig = {}): CliConfig {
  const { configPath, cwd } = resolveConfigLocation(config);
  if (!configPath || !cwd) {
    throw new Error("plugin config must set configPath or workingDirectory");
  }
  return {
    configPath,
    cwd,
    workspaceMode: normalizeWorkspaceMode(config.workspaceMode),
    timeoutMs: normalizePositiveInteger(
      config.timeoutMs,
      120000,
      1000,
      600000,
    ),
    manualActionTimeoutSeconds: manualActionTimeoutSeconds(config),
    maxRunMs: normalizePositiveInteger(
      config.maxRunMs,
      DEFAULT_MAX_RUN_MS,
      60000,
      MAX_RUN_MS_CAP,
    ),
    maxOutputChars: normalizePositiveInteger(
      config.maxOutputChars,
      6000,
      0,
      20000,
    ),
    commandRunner: typeof config.commandRunner === "function"
      ? config.commandRunner as CommandRunner
      : undefined,
  };
}

export async function assertConfiguredFiles(
  config: Pick<CliConfig, "configPath">,
): Promise<void> {
  try {
    const stat = await fs.stat(config.configPath);
    if ((stat.mode & 0o444) === 0) {
      throw new Error("configured miniclaw config is not readable");
    }
    if (!stat.isFile()) {
      throw new Error("configured miniclaw config is not a file");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("configured miniclaw config was not found");
    }
    throw error;
  }
}

function runRuntime(
  args: readonly string[],
  options: {
    commandRunner?: CommandRunner;
    cwd?: string;
    maxBufferChars: number;
    noOutputTimeoutMs?: number;
    signal?: AbortSignal;
    timeoutMs: number;
  },
): Promise<ProcessResult> {
  return runProcess(
    process.execPath,
    [EMBEDDED_CLI, ...args],
    options,
  );
}

function sanitizeProcessError(
  result: ProcessResult,
  redactions: readonly string[],
  maxChars: number,
): string {
  const text = result.error
    ? `${result.stderr}\n${result.error.message}`
    : result.stderr;
  return sanitizeText(text, redactions, maxChars);
}

export interface RunBudgets {
  /** Per-step budget: no progress for this long stops the run. */
  idleMs: number;
  /** Overall budget passed to the runner. */
  hardMs: number;
  progress: boolean;
}

/**
 * Time limits for one miniclaw run.
 *
 * Live batch runs (publish/update/delete/download/extend) report progress per
 * ad, so `timeoutMs` (+ the manual captcha/verification wait) is the budget
 * for one step without progress instead of a cap for the whole batch; the
 * whole run is bounded by `maxRunMs`. Other runs keep `timeoutMs` as total.
 */
export function resolveRunBudgets(
  command: string,
  args: readonly string[],
  cliConfig: Pick<CliConfig, "timeoutMs" | "manualActionTimeoutSeconds" | "maxRunMs">,
): RunBudgets {
  const live = args.includes("--allow-live-browser");
  // Live browser runs may wait for the user to solve a captcha or a device
  // verification, so their budget includes that wait.
  const idleMs = live
    ? cliConfig.timeoutMs + cliConfig.manualActionTimeoutSeconds * 1000
    : cliConfig.timeoutMs;
  const progress = live && PROGRESS_OPERATIONS.has(command);
  return {
    idleMs,
    hardMs: progress ? Math.max(cliConfig.maxRunMs ?? DEFAULT_MAX_RUN_MS, idleMs) : idleMs,
    progress,
  };
}

function abortReasonFor(result: ProcessResult, idleAborted: boolean): AbortReason | undefined {
  if (idleAborted || result.termination === "no-output-timeout") return "idle_timeout";
  if (result.termination === "timeout" || result.timedOut) return "time_limit";
  if (result.termination === "signal") return "terminated";
  return undefined;
}

function selectorFromArgs(args: readonly string[]): string | undefined {
  const value = args.find((arg) => arg.startsWith("--ads="));
  return value ? value.slice("--ads=".length) : undefined;
}

async function runWithProgress(
  args: readonly string[],
  cliConfig: CliConfig,
  budgets: RunBudgets,
): Promise<{ result: ProcessResult; events: Awaited<ReturnType<typeof readProgressEvents>>; idleAborted: boolean }> {
  const progressFile = await createProgressFile();
  const controller = new AbortController();
  let idleAborted = false;
  let lastSize = 0;
  let lastChange = Date.now();
  const timer = setInterval(() => {
    void progressFileSize(progressFile.path).then((size) => {
      if (size !== lastSize) {
        lastSize = size;
        lastChange = Date.now();
      } else if (!controller.signal.aborted && Date.now() - lastChange > budgets.idleMs) {
        idleAborted = true;
        controller.abort();
      }
    });
  }, Math.min(PROGRESS_POLL_MS, Math.max(50, Math.floor(budgets.idleMs / 4))));
  timer.unref?.();
  try {
    const result = await runRuntime(
      [`--progress-file=${progressFile.path}`, ...args],
      {
        cwd: cliConfig.cwd,
        timeoutMs: budgets.hardMs,
        noOutputTimeoutMs: budgets.idleMs,
        signal: controller.signal,
        maxBufferChars: PROTOCOL_OUTPUT_CHARS,
        commandRunner: cliConfig.commandRunner,
      },
    );
    return {
      result: idleAborted ? { ...result, ok: false, timedOut: true } : result,
      events: await readProgressEvents(progressFile.path),
      idleAborted,
    };
  } finally {
    clearInterval(timer);
    await progressFile.cleanup();
  }
}

export async function invokeMiniclaw(
  command: string,
  args: readonly string[],
  cliConfig: CliConfig,
  redactionConfig: HostConfig = {},
) {
  const budgets = resolveRunBudgets(command, args, cliConfig);
  const startedAt = Date.now();
  const redactions = buildRedactions({
    ...redactionConfig,
    ...cliConfig,
    ...EMBEDDED_REDACTIONS,
  });
  let result: ProcessResult;
  let progress: ProgressSummary | undefined;
  if (budgets.progress) {
    const run = await runWithProgress(args, cliConfig, budgets);
    result = run.result;
    const abortReason = abortReasonFor(result, run.idleAborted);
    // No progress lines and no abort: nothing to add to miniclaw's own result.
    if (run.events.length > 0 || abortReason) {
      progress = summarizeProgress(run.events, {
        operation: command,
        durationMs: Date.now() - startedAt,
        abortReason,
        exitCode: result.exitCode,
        redactions,
        idleBudgetMs: budgets.idleMs,
        selector: selectorFromArgs(args),
      });
    }
  } else {
    result = await runRuntime(args, {
      cwd: cliConfig.cwd,
      timeoutMs: budgets.hardMs,
      maxBufferChars: PROTOCOL_OUTPUT_CHARS,
      commandRunner: cliConfig.commandRunner,
    });
  }
  const parsed = parseMiniclawResult(result.stdout, command, result);
  const diagnostics = parsed.ok
    ? parsed.result.diagnostics.map((entry) => ({
        severity: entry.severity,
        kind: entry.code,
        message: sanitizeText(
          entry.message,
          redactions,
          cliConfig.maxOutputChars,
        ),
        ...(entry.retryAfterSeconds === undefined
          ? {}
          : { retryAfterSeconds: entry.retryAfterSeconds }),
      }))
    : [];
  return {
    result,
    parsed,
    diagnostics,
    ...(progress ? { progress } : {}),
    stderr: sanitizeProcessError(
      { ...result, stderr: stripProgressHeartbeats(result.stderr) },
      redactions,
      cliConfig.maxOutputChars,
    ),
  };
}

/** Heartbeat lines only keep idle timers alive; the summary replaces them. */
function stripProgressHeartbeats(stderr: string): string {
  return stderr
    .split("\n")
    .filter((line) => !line.startsWith("[progress] "))
    .join("\n");
}

export async function getKleinanzeigenStatus(config: HostConfig = {}) {
  const { configPath, cwd } = resolveConfigLocation(config);
  const commandRunner = typeof config.commandRunner === "function"
    ? config.commandRunner as CommandRunner
    : undefined;
  const configFile = {
    configured: Boolean(configPath),
    exists: false,
    isFile: false,
  };
  if (configPath) {
    try {
      const stat = await fs.stat(configPath);
      configFile.exists = true;
      configFile.isFile = stat.isFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
  }

  const result = await runRuntime(["--output=json", "version"], {
    cwd,
    timeoutMs: STATUS_TIMEOUT_MS,
    maxBufferChars: PROTOCOL_OUTPUT_CHARS,
    commandRunner,
  });
  const parsed = parseMiniclawResult(result.stdout, "version", result);
  const succeeded = parsed.ok && parsed.result.status === "succeeded";
  const available = succeeded ? parsed.result.commands ?? [] : [];
  const redactions = buildRedactions({
    ...config,
    ...EMBEDDED_REDACTIONS,
    workingDirectory: cwd,
    configPath,
  });

  return {
    ok: Boolean(succeeded && result.ok && configFile.configured && configFile.isFile),
    operation: "status",
    executable: "miniclaw",
    cwd: cwd ? "[redacted-path]" : null,
    configFile,
    workspaceMode: normalizeWorkspaceMode(config.workspaceMode),
    version: succeeded ? parsed.result.version : "",
    commands: Object.fromEntries(
      Object.keys(OPERATIONS).map((operation) => [
        operation,
        available.includes(operation),
      ]),
    ),
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    needsUserAction: false,
    stdout: "",
    stderr: sanitizeProcessError(result, redactions, 1000),
  };
}
