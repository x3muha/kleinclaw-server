/*
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Run progress for callers that may stop this process (timeouts, kills).
 *
 * Every event is appended synchronously as one JSON line to the file passed
 * via `--progress-file`, so the caller can still summarize what was done after
 * SIGTERM/SIGKILL. A short line is also written to stderr as a liveness signal
 * for idle ("no output") timeouts. Events carry only ad IDs, counts and short
 * reasons; never titles, paths, credentials, cookies or profiles.
 */

import fs from "node:fs";
import path from "node:path";

import {
  BACKUP_DIR_PREFIX,
  STAGING_DIR_PREFIX,
} from "./download-extractor/download-extractor-persistence.js";

export const PROGRESS_SCHEMA_VERSION = 1;
const MAX_REASON_CHARS = 240;

/**
 * "uncertain": the form was submitted but the result was neither confirmed
 * nor refuted; the ad may be online and must not be retried blindly.
 */
export type ProgressItemStatus = "started" | "done" | "failed" | "skipped" | "uncertain";

export type ProgressEvent =
  | { type: "run"; status: "started"; command: string; selector?: string }
  | { type: "run"; status: "finished"; exitCode: number }
  | { type: "phase"; phase: string; total?: number; ids?: (number | string)[] }
  | {
    type: "item";
    status: ProgressItemStatus;
    id: number | string | null;
    reason?: string;
    durationMs?: number;
    attempt?: number;
    /** Non-fatal findings for a finished item. */
    warnings?: string[];
  }
  | {
    type: "warning";
    kind: "stale_staging";
    entries: { id: number | null; kind: "staging" | "backup"; name: string }[];
  }
  | {
    /** Informational run notice; never a failure reason. */
    type: "warning";
    kind: "notice";
    source: string;
    message: string;
  };

export interface ProgressReporter {
  emit(event: ProgressEvent): void;
}

export function shortReason(value: unknown): string {
  const text = value instanceof Error
    ? `${value.name && value.name !== "Error" ? `${value.name}: ` : ""}${value.message}`
    : String(value ?? "");
  // Drop absolute paths and anything that looks like a credential assignment.
  const cleaned = text
    .replace(/(?:[A-Za-z]:)?[\\/](?:[^\s'"\\/]+[\\/])+[^\s'"]*/g, "[path]")
    .replace(/\b(password|passwd|token|cookie|secret|session)\b\s*[:=]\s*\S+/gi, "$1=[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > MAX_REASON_CHARS
    ? `${cleaned.slice(0, MAX_REASON_CHARS - 3)}...`
    : cleaned;
}

function heartbeat(event: ProgressEvent): string {
  switch (event.type) {
    case "run":
      return event.status === "started"
        ? `run started (${event.command})`
        : `run finished (exit ${event.exitCode})`;
    case "phase":
      return `phase ${event.phase}${event.total === undefined ? "" : ` (${event.total} total)`}`;
    case "item":
      return `item ${event.id ?? "?"} ${event.status}`;
    case "warning":
      return event.kind === "notice"
        ? `warning ${event.source}`
        : `warning ${event.kind} (${event.entries.length})`;
  }
}

export function createProgressReporter(
  filePath: string | null,
  { stderr = true }: { stderr?: boolean } = {},
): ProgressReporter {
  let fileFailed = false;
  return {
    emit(event: ProgressEvent): void {
      if (filePath && !fileFailed) {
        try {
          fs.appendFileSync(
            filePath,
            `${JSON.stringify({ v: PROGRESS_SCHEMA_VERSION, at: Date.now(), ...event })}\n`,
            { encoding: "utf8", mode: 0o600 },
          );
        } catch {
          // Progress is best effort; it must never fail the run itself.
          fileFailed = true;
        }
      }
      if (stderr && filePath) {
        try {
          process.stderr.write(`[progress] ${heartbeat(event)}\n`);
        } catch {
          // ignore closed stderr
        }
      }
    },
  };
}

export const NOOP_PROGRESS: ProgressReporter = { emit() {} };

let activeReporter: ProgressReporter = NOOP_PROGRESS;

export function setActiveProgressReporter(reporter: ProgressReporter | null): void {
  activeReporter = reporter ?? NOOP_PROGRESS;
}

export function activeProgress(): ProgressReporter {
  return activeReporter;
}

/** Leftover staging/backup folders of interrupted downloads. */
export function findStaleDownloadFolders(
  downloadDir: string,
): { id: number | null; kind: "staging" | "backup"; name: string }[] {
  let names: string[];
  try {
    names = fs.readdirSync(downloadDir);
  } catch {
    return [];
  }
  const entries: { id: number | null; kind: "staging" | "backup"; name: string }[] = [];
  for (const name of names.sort()) {
    // Same prefixes the downloader stages and backs up with.
    const kind = name.startsWith(STAGING_DIR_PREFIX)
      ? "staging"
      : name.startsWith(BACKUP_DIR_PREFIX)
      ? "backup"
      : null;
    if (!kind) continue;
    try {
      if (!fs.statSync(path.join(downloadDir, name)).isDirectory()) continue;
    } catch {
      continue;
    }
    const digits = /(\d{5,})/.exec(name)?.[1];
    entries.push({ id: digits ? Number(digits) : null, kind, name: name.slice(0, 80) });
  }
  return entries;
}
