import fs from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import os from "node:os";
import path from "node:path";

import { sanitizeText } from "./process-boundary.js";

/*
 * Host side of the miniclaw progress protocol.
 *
 * miniclaw appends one JSON object per line to a host-owned file
 * (`--progress-file`). The file survives timeouts and kills, so the host can
 * always say what was done, what failed (with a short reason), what was
 * skipped, and how to resume.
 */

const MAX_PROGRESS_BYTES = 2 * 1024 * 1024;
const MAX_LISTED_IDS = 100;
const MAX_LISTED_ITEMS = 50;

export type AbortReason = "idle_timeout" | "time_limit" | "terminated" | "crashed";

export interface ProgressLine {
  type?: unknown;
  status?: unknown;
  phase?: unknown;
  total?: unknown;
  id?: unknown;
  reason?: unknown;
  durationMs?: unknown;
  exitCode?: unknown;
  kind?: unknown;
  entries?: unknown;
  ids?: unknown;
  warnings?: unknown;
  source?: unknown;
  message?: unknown;
  at?: unknown;
}

export interface ProgressFile {
  path: string;
  cleanup(): Promise<void>;
}

export async function createProgressFile(): Promise<ProgressFile> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "kleinclaw-progress-"));
  const filePath = path.join(directory, "progress.ndjson");
  const handle = await fs.open(
    filePath,
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
    0o600,
  );
  await handle.close();
  return {
    path: filePath,
    async cleanup() {
      // Only removes the host-created temp directory of this run.
      await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
    },
  };
}

export async function progressFileSize(filePath: string): Promise<number> {
  try {
    return (await fs.stat(filePath)).size;
  } catch {
    return -1;
  }
}

export function parseProgressText(text: string): ProgressLine[] {
  const events: ProgressLine[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const value: unknown = JSON.parse(trimmed);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        events.push(value as ProgressLine);
      }
    } catch {
      // A line cut by SIGKILL is ignored; earlier lines stay valid.
    }
  }
  return events;
}

export async function readProgressEvents(filePath: string): Promise<ProgressLine[]> {
  try {
    const handle = await fs.open(filePath, "r");
    try {
      const { size } = await handle.stat();
      const length = Math.min(size, MAX_PROGRESS_BYTES);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, Math.max(0, size - length));
      return parseProgressText(buffer.toString("utf8"));
    } finally {
      await handle.close();
    }
  } catch {
    return [];
  }
}

type ItemId = number | string;

function itemId(value: unknown): ItemId | null {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && value.trim()) return value.trim().slice(0, 120);
  return null;
}

function cleanReason(value: unknown, redactions: readonly string[]): string {
  if (typeof value !== "string" || !value.trim()) return "";
  return sanitizeText(value, redactions, 240).replace(/\s+/g, " ").trim();
}

interface ItemState {
  status: "started" | "done" | "failed" | "skipped" | "uncertain";
  reason: string;
}

export interface StaleFolder {
  id: number | null;
  kind: "staging" | "backup";
  name: string;
  status: "replaced_by_this_run" | "still_present";
}

export interface ProgressSummary {
  state: "completed" | "aborted" | "failed";
  abortReason?: AbortReason;
  durationMs: number;
  lastPhase: string | null;
  total: number | null;
  done: { count: number; ids: ItemId[] };
  failed: { count: number; items: { id: ItemId | null; reason: string }[] };
  skipped: { count: number; items: { id: ItemId | null; reason: string }[] };
  /** Submitted but unconfirmed: possibly online, never retry blindly. */
  uncertain?: { count: number; items: { id: ItemId | null; reason: string }[] };
  inProgress: ItemId | null;
  notStarted: number | null;
  /** IDs that were planned but never started, when the plan is known. */
  notStartedIds?: ItemId[];
  staleFolders: StaleFolder[];
  /** Informational findings (item warnings, run notices); never failure reasons. */
  warnings?: string[];
  resumeHint: string | null;
  message: string;
}

const MAX_WARNINGS = 20;

export interface SummarizeOptions {
  operation: string;
  durationMs: number;
  abortReason?: AbortReason;
  exitCode: number | null;
  redactions?: readonly string[];
  idleBudgetMs?: number;
  selector?: string;
}

function resumeHintFor(
  operation: string,
  { failedIds, pendingIds, selector, uncertainIds = [] }: {
    failedIds: ItemId[];
    pendingIds: ItemId[];
    selector?: string;
    uncertainIds?: ItemId[];
  },
): string {
  if (uncertainIds.length && (operation === "publish" || operation === "update")) {
    const listed = uncertainIds.slice(0, 10).join(", ");
    return `Do not rerun kleinanzeigen_${operation} blindly: ${uncertainIds.length} ad(s) (${listed}) were submitted ` +
      "but not confirmed and may already be online (duplicate risk). First check the own ads with " +
      "kleinanzeigen_list_ads (Meine Anzeigen) by ID/title; rerun only for ads that are confirmed missing.";
  }
  const numeric = [...new Set([...failedIds, ...pendingIds])].filter((id) => typeof id === "number");
  switch (operation) {
    case "download":
      return selector && isNumericSelector(selector)
        ? `Rerun kleinanzeigen_download with adIds ${JSON.stringify(numeric.length ? numeric : "(remaining IDs)")}; completed ads are kept.`
        : "Rerun kleinanzeigen_download with selector \"new\": it fetches only ads that are not downloaded yet; completed ads are kept.";
    case "delete":
      return numeric.length
        ? `Rerun kleinanzeigen_delete with adIds ${JSON.stringify(numeric)}.`
        : "Rerun kleinanzeigen_delete for the IDs that are still online.";
    case "publish":
      return "Rerun kleinanzeigen_publish with the same scope; ads published in this run are no longer due.";
    case "update":
      return "Rerun kleinanzeigen_update with selector \"changed\"; ads updated in this run are no longer changed.";
    case "extend":
      return "Rerun kleinanzeigen_extend; ads extended in this run are skipped.";
    default:
      return `Rerun kleinanzeigen_${operation}.`;
  }
}

function isNumericSelector(selector: string): boolean {
  return /^\s*\d+(\s*,\s*\d+)*\s*$/.test(selector);
}

function selectorIds(selector: string | undefined): ItemId[] | null {
  if (!selector || !isNumericSelector(selector)) return null;
  return selector.split(",").map((entry) => Number(entry.trim())).filter(Number.isSafeInteger);
}

function abortText(reason: AbortReason, idleBudgetMs?: number): string {
  switch (reason) {
    case "idle_timeout":
      return idleBudgetMs
        ? `no progress for ${Math.round(idleBudgetMs / 1000)}s (idle timeout)`
        : "no progress (idle timeout)";
    case "time_limit":
      return "overall time limit reached";
    case "terminated":
      return "process was terminated";
    case "crashed":
      return "process ended without a final result";
  }
}

export function summarizeProgress(
  events: readonly ProgressLine[],
  options: SummarizeOptions,
): ProgressSummary {
  const redactions = options.redactions ?? [];
  const items = new Map<string, { id: ItemId | null; state: ItemState }>();
  const anonymousSkips: { id: null; reason: string }[] = [];
  let total: number | null = null;
  let lastPhase: string | null = null;
  let finishedExitCode: number | null = null;
  let stale: { id: number | null; kind: "staging" | "backup"; name: string }[] = [];
  let plannedIds: ItemId[] | null = null;
  const warnings: string[] = [];
  const addWarning = (text: string) => {
    if (text && !warnings.includes(text) && warnings.length < MAX_WARNINGS) warnings.push(text);
  };

  for (const event of events) {
    if (event.type === "phase") {
      if (typeof event.phase === "string") lastPhase = event.phase.slice(0, 40);
      if (typeof event.total === "number" && Number.isSafeInteger(event.total)) total = event.total;
      if (Array.isArray(event.ids)) {
        plannedIds = event.ids.map(itemId).filter((id): id is ItemId => id !== null);
      }
    } else if (event.type === "warning" && event.kind === "notice") {
      const message = cleanReason(event.message, redactions);
      const source = typeof event.source === "string" ? event.source.slice(0, 40) : "run";
      if (message) addWarning(`${source}: ${message}`);
    } else if (event.type === "run" && event.status === "finished") {
      finishedExitCode = typeof event.exitCode === "number" ? event.exitCode : null;
    } else if (event.type === "warning" && event.kind === "stale_staging" && Array.isArray(event.entries)) {
      stale = event.entries.slice(0, MAX_LISTED_ITEMS).flatMap((entry: unknown) => {
        if (!entry || typeof entry !== "object") return [];
        const record = entry as Record<string, unknown>;
        const kind = record.kind === "backup" ? "backup" : "staging";
        return [{
          id: typeof record.id === "number" ? record.id : null,
          kind,
          name: sanitizeText(String(record.name ?? ""), redactions, 80),
        }];
      });
    } else if (event.type === "item") {
      const status = event.status;
      if (
        status !== "started" && status !== "done" && status !== "failed" &&
        status !== "skipped" && status !== "uncertain"
      ) continue;
      const id = itemId(event.id);
      const reason = cleanReason(event.reason, redactions);
      if (id === null) {
        if (status === "skipped") anonymousSkips.push({ id: null, reason });
        continue;
      }
      const key = `${typeof id}:${id}`;
      // A late "done" carrying only warnings (result confirmed by a fallback)
      // re-confirms the item; it never clears an "uncertain" state.
      const previous = items.get(key);
      if (status === "done" && previous?.state.status === "uncertain") continue;
      // Retries re-emit "started"; the latest state wins.
      items.delete(key);
      items.set(key, { id, state: { status, reason } });
      if (status === "done" && Array.isArray(event.warnings)) {
        for (const warning of event.warnings) {
          const text = cleanReason(warning, redactions);
          if (text) addWarning(`${id}: ${text}`);
        }
      }
    }
  }

  const done: ItemId[] = [];
  const failed: { id: ItemId | null; reason: string }[] = [];
  const skipped: { id: ItemId | null; reason: string }[] = [...anonymousSkips];
  const uncertain: { id: ItemId | null; reason: string }[] = [];
  let inProgress: ItemId | null = null;
  for (const { id, state } of items.values()) {
    if (id === null) continue;
    if (state.status === "done") done.push(id);
    else if (state.status === "uncertain") {
      uncertain.push({ id, reason: state.reason || "possibly published; check before retrying" });
    } else if (state.status === "failed") failed.push({ id, reason: state.reason || "failed" });
    else if (state.status === "skipped") skipped.push({ id, reason: state.reason });
    else inProgress = id;
  }

  const finishedNormally = !options.abortReason && finishedExitCode !== null &&
    finishedExitCode !== 130 && finishedExitCode !== 143;
  const abortReason: AbortReason | undefined = options.abortReason ??
    (finishedExitCode === 130 || finishedExitCode === 143
      ? "terminated"
      : finishedExitCode === null && events.length > 0
      ? "crashed"
      : undefined);
  const state: ProgressSummary["state"] = abortReason
    ? "aborted"
    : finishedNormally && finishedExitCode === 0
    ? "completed"
    : "failed";
  const processed = done.length + failed.length + skipped.length + uncertain.length +
    (inProgress === null ? 0 : 1);
  // Planned IDs come from miniclaw's items phase; numeric selectors are a
  // fallback when the run stopped before that phase.
  const plan = plannedIds ?? selectorIds(options.selector);
  const touched = new Set([...items.values()].map(({ id }) => `${typeof id}:${id}`));
  const notStartedIds = plan
    ? [...new Set(plan)].filter((id) => !touched.has(`${typeof id}:${id}`))
    : null;
  if (total === null && plan) total = plan.length;
  const notStarted = notStartedIds
    ? notStartedIds.length
    : total === null ? null : Math.max(total - processed, 0);
  const doneIdSet = new Set(done.map(String));
  const staleFolders: StaleFolder[] = stale.map((entry) => ({
    ...entry,
    status: entry.kind === "staging" && entry.id !== null && doneIdSet.has(String(entry.id))
      ? "replaced_by_this_run"
      : "still_present",
  }));
  const incomplete = state !== "completed" || failed.length > 0 || uncertain.length > 0;
  const resumeHint = incomplete
    ? resumeHintFor(options.operation, {
      uncertainIds: uncertain.map((entry) => entry.id).filter((id): id is ItemId => id !== null),
      failedIds: failed.map((entry) => entry.id).filter((id): id is ItemId => id !== null),
      pendingIds: [
        ...(inProgress === null ? [] : [inProgress]),
        ...(notStartedIds ?? []),
      ],
      selector: options.selector,
    })
    : null;

  const parts = [
    `${done.length} done`,
    `${failed.length} failed`,
    `${skipped.length} skipped`,
  ];
  if (uncertain.length) parts.push(`${uncertain.length} uncertain (possibly published)`);
  if (inProgress !== null) parts.push(`interrupted at ${inProgress}`);
  if (notStarted) parts.push(`${notStarted} not started`);
  const of = total === null ? "" : ` of ${total}`;
  const head = state === "aborted"
    ? `${options.operation} aborted (${abortText(abortReason!, options.idleBudgetMs)}) after ${Math.round(options.durationMs / 1000)}s`
    : `${options.operation} ${state} in ${Math.round(options.durationMs / 1000)}s`;
  const staleNote = staleFolders.some((entry) => entry.status === "still_present")
    ? `; ${staleFolders.filter((entry) => entry.status === "still_present").length} leftover staging/backup folder(s) from an earlier interrupted run`
    : "";
  const message = `${head}${of ? `, items${of}` : ""}: ${parts.join(", ")}${staleNote}`;

  return {
    state,
    ...(abortReason ? { abortReason } : {}),
    durationMs: options.durationMs,
    lastPhase,
    total,
    done: { count: done.length, ids: done.slice(0, MAX_LISTED_IDS) },
    failed: { count: failed.length, items: failed.slice(0, MAX_LISTED_ITEMS) },
    skipped: { count: skipped.length, items: skipped.slice(0, MAX_LISTED_ITEMS) },
    ...(uncertain.length
      ? { uncertain: { count: uncertain.length, items: uncertain.slice(0, MAX_LISTED_ITEMS) } }
      : {}),
    inProgress: state === "aborted" ? inProgress : null,
    notStarted,
    ...(notStartedIds && notStartedIds.length ? { notStartedIds: notStartedIds.slice(0, MAX_LISTED_IDS) } : {}),
    staleFolders,
    ...(warnings.length ? { warnings } : {}),
    resumeHint,
    message,
  };
}
