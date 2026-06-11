/**
 * Interactive file-selection UI.
 *
 * Split into PURE builders (unit-tested without a TTY) and a thin clack shell:
 *  - {@link relativeTime} renders an ISO timestamp as "3 days ago".
 *  - {@link buildGroupedOptions} turns a DiscoveredTree into clack-friendly
 *    grouped options (one group per "{Team} / {Project}", Direct Files last).
 *  - {@link promptScope} is the only impure part: a `select` (ALL / pick / cancel)
 *    followed, on "pick", by a `groupMultiselect`. Cancellation maps to
 *    CancelledError so runCli exits 130.
 */

import type { DiscoveredFile, DiscoveredTree } from "../types.js";
import { CancelledError } from "../util/errors.js";

/** Label used for the synthetic group holding direct `--file` refs. */
const DIRECT_FILES_GROUP = "Direct Files";

/** One selectable file row inside a group. */
export interface FileChoice {
  /** The file key — what the selection set ultimately contains. */
  value: string;
  label: string;
  /** Relative last-modified, e.g. "3 days ago". */
  hint: string;
}

/** A labelled group of file rows (one per team/project, plus Direct Files). */
export interface OptionGroup {
  label: string;
  files: FileChoice[];
}

export interface GroupedOptions {
  groups: OptionGroup[];
  totalFiles: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Average month length in days — good enough for a fuzzy "n months ago". */
const MONTH = 30 * DAY;
const YEAR = 365 * DAY;

/** Pluralise: `count(1, "day") === "1 day"`, `count(3, "day") === "3 days"`. */
function count(n: number, unit: string): string {
  const v = Math.floor(n);
  return `${v} ${unit}${v === 1 ? "" : "s"}`;
}

/**
 * Render `iso` relative to `now` (both ms-comparable) as a coarse, dependency-
 * free "… ago" string. Buckets: just now (<1m), minutes, hours, days, months,
 * years. Future timestamps and unparseable input degrade gracefully ("just now"
 * and "unknown" respectively) rather than producing negative durations.
 */
export function relativeTime(iso: string, now: number = Date.now()): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "unknown";

  const diff = now - then;
  if (diff < MINUTE) return "just now";
  if (diff < HOUR) return `${count(diff / MINUTE, "minute")} ago`;
  if (diff < DAY) return `${count(diff / HOUR, "hour")} ago`;
  if (diff < MONTH) return `${count(diff / DAY, "day")} ago`;
  if (diff < YEAR) return `${count(diff / MONTH, "month")} ago`;
  return `${count(diff / YEAR, "year")} ago`;
}

/** Build a single file row from a DiscoveredFile. */
function toChoice(file: DiscoveredFile, now: number): FileChoice {
  return {
    value: file.key,
    label: file.name,
    hint: relativeTime(file.lastModified, now),
  };
}

/**
 * Group a DiscoveredTree's files for an interactive multiselect.
 *
 * Ordering mirrors the plan/discovery order: teams in tree order, their
 * projects in tree order, then a trailing "Direct Files" group (only present
 * when there are direct refs). Empty projects/teams contribute no group. Group
 * labels are `"{Team} / {Project}"`; the direct group is labelled "Direct Files".
 *
 * `now` is injectable so tests get deterministic hints.
 */
export function buildGroupedOptions(
  tree: DiscoveredTree,
  now: number = Date.now(),
): GroupedOptions {
  const groups: OptionGroup[] = [];
  let totalFiles = 0;

  for (const team of tree.teams) {
    for (const project of team.projects) {
      if (project.files.length === 0) continue;
      groups.push({
        label: `${team.name} / ${project.name}`,
        files: project.files.map((f) => toChoice(f, now)),
      });
      totalFiles += project.files.length;
    }
  }

  if (tree.directFiles.length > 0) {
    groups.push({
      label: DIRECT_FILES_GROUP,
      files: tree.directFiles.map((f) => toChoice(f, now)),
    });
    totalFiles += tree.directFiles.length;
  }

  return { groups, totalFiles };
}

/**
 * Convert the ordered groups into the `Record<label, options[]>` shape clack's
 * `groupMultiselect` expects. Object key insertion order is preserved for
 * string keys, so group ordering carries through.
 */
function toClackGroups(
  groups: OptionGroup[],
): Record<string, Array<{ value: string; label: string; hint: string }>> {
  const out: Record<
    string,
    Array<{ value: string; label: string; hint: string }>
  > = {};
  for (const g of groups) {
    out[g.label] = g.files.map((f) => ({
      value: f.value,
      label: f.label,
      hint: f.hint,
    }));
  }
  return out;
}

/**
 * Interactive scope picker (clack shell).
 *
 * Presents three choices:
 *  - Download ALL ({N} files) → returns "all"
 *  - Pick files…              → opens a grouped multiselect, returns a Set of keys
 *  - Cancel                   → throws CancelledError
 *
 * A clack-level cancel (Esc/Ctrl-C) at either prompt also throws CancelledError.
 * The multiselect requires at least one selection (clack `required: true`); the
 * returned promise always resolves to a non-empty Set or "all".
 */
export async function promptScope(
  tree: DiscoveredTree,
): Promise<Set<string> | "all"> {
  const clack = await import("@clack/prompts");
  const grouped = buildGroupedOptions(tree);

  const choice = await clack.select<"all" | "pick" | "cancel">({
    message: "What do you want to export?",
    options: [
      {
        value: "all",
        label: `Download ALL (${count(grouped.totalFiles, "file")})`,
      },
      { value: "pick", label: "Pick files…" },
      { value: "cancel", label: "Cancel" },
    ],
  });

  if (clack.isCancel(choice) || choice === "cancel") {
    throw new CancelledError();
  }

  if (choice === "all") {
    return "all";
  }

  // Pick path: grouped multiselect. `required: true` guarantees ≥1 selection or
  // a clack cancel; we never have to re-prompt on empty.
  const picked = await clack.groupMultiselect<string>({
    message: "Select files (space to toggle, a group label selects all in it)",
    options: toClackGroups(grouped.groups),
    required: true,
    selectableGroups: true,
  });

  if (clack.isCancel(picked)) {
    throw new CancelledError();
  }

  return new Set(picked);
}
