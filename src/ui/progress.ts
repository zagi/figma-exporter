/**
 * Progress reporters.
 *
 *  - {@link PlainReporter} — line-based, headless (non-TTY) fallback. Unchanged
 *    from phase 5 except it now shares the summary glyphs.
 *  - {@link PrettyReporter} — TTY reporter built on clack `log`/`spinner`: a
 *    per-file spinner whose message tracks the running step, a glyph line per
 *    finished step, and a final summary TABLE.
 *  - {@link formatSummaryTable} — PURE, unit-testable table renderer (plain
 *    glyphs, no ANSI) used by both reporters' `done()`.
 *  - {@link pickReporter} — chooses Pretty iff stdout is a TTY and not `--yes`.
 */

import type { SpinnerResult } from "@clack/prompts";
import type {
  ArtifactKind,
  ArtifactState,
  FileResult,
  PlannedFile,
  Reporter,
} from "../types.js";
import { ARTIFACT_KINDS } from "../types.js";

// ---------------------------------------------------------------------------
// Shared glyphs + small formatters (pure).
// ---------------------------------------------------------------------------

/** Glyph for each artifact state, used in step lines and the summary table. */
const STATE_GLYPH: Record<ArtifactState, string> = {
  done: "✔",
  fresh: "◌",
  skipped: "↷",
  failed: "✘",
};

/** Empty-cell glyph: this file never ran this artifact kind. */
const ABSENT_GLYPH = "·";

const ERROR_LOG_NAME = "errors.log";

/** Render a duration in ms as a compact "1.2s" / "0.3s" / "2m 05s". */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const totalSeconds = ms / 1000;
  if (totalSeconds < 60) return `${totalSeconds.toFixed(1)}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.round(totalSeconds - minutes * 60);
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

/** The artifact kinds that appear in at least one result, in canonical order. */
function presentKinds(results: FileResult[]): ArtifactKind[] {
  const present = new Set<ArtifactKind>();
  for (const r of results) {
    for (const kind of Object.keys(r.artifacts) as ArtifactKind[]) {
      present.add(kind);
    }
  }
  return ARTIFACT_KINDS.filter((k) => present.has(k));
}

/** Aggregate state counts across every (file, kind) cell. */
function tallyStates(results: FileResult[]): Record<ArtifactState, number> {
  const tally: Record<ArtifactState, number> = {
    done: 0,
    fresh: 0,
    skipped: 0,
    failed: 0,
  };
  for (const r of results) {
    for (const state of Object.values(r.artifacts)) {
      if (state) tally[state] += 1;
    }
  }
  return tally;
}

/** Pad `s` to `width` columns (left-aligned), accounting only for plain glyphs. */
function pad(s: string, width: number): string {
  return s.length >= width ? s : s + " ".repeat(width - s.length);
}

/**
 * Render a plain-text summary table (PURE — no ANSI, no clack).
 *
 * Layout: one row per file (in result order), one column per artifact kind that
 * is present in at least one result, glyph cells (✔/◌/↷/✘, `·` when the file
 * never ran that kind). A header row labels the columns; the leading column is
 * the file's relDir. The table is followed by a blank line, a totals line, and
 * — when any step failed — an `errors.log` pointer line.
 *
 * Returns the empty string for an empty result set (nothing to render).
 */
export function formatSummaryTable(results: FileResult[]): string {
  if (results.length === 0) return "";

  const kinds = presentKinds(results);
  const headerCells = ["file", ...kinds];

  // Column widths: file column fits the widest relDir/"file"; each kind column
  // fits its header (kind names are wider than a 1-char glyph).
  const fileWidth = Math.max(
    "file".length,
    ...results.map((r) => r.relDir.length),
  );
  const kindWidths = kinds.map((k) => k.length);

  const lines: string[] = [];

  const header = [
    pad(headerCells[0] ?? "file", fileWidth),
    ...kinds.map((k, i) => pad(k, kindWidths[i] ?? k.length)),
  ].join("  ");
  lines.push(header);

  for (const r of results) {
    const cells = [pad(r.relDir, fileWidth)];
    kinds.forEach((kind, i) => {
      const state = r.artifacts[kind];
      const glyph = state ? STATE_GLYPH[state] : ABSENT_GLYPH;
      cells.push(pad(glyph, kindWidths[i] ?? glyph.length));
    });
    lines.push(cells.join("  "));
  }

  const tally = tallyStates(results);
  const totalDuration = results.reduce((sum, r) => sum + r.durationMs, 0);
  lines.push("");
  lines.push(
    `${tally.done} exported, ${tally.fresh} up-to-date, ${tally.skipped} skipped, ${tally.failed} failed · ${formatDuration(totalDuration)}`,
  );

  if (tally.failed > 0) {
    lines.push(`see ${ERROR_LOG_NAME} for failure details`);
  }

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// PlainReporter — non-TTY fallback (phase 5 behaviour, summary upgraded).
// ---------------------------------------------------------------------------

export class PlainReporter implements Reporter {
  fileStart(f: PlannedFile, i: number, n: number): void {
    console.log(`[${i + 1}/${n}] ${f.relDir}`);
  }

  step(
    _f: PlannedFile,
    step: ArtifactKind,
    state: ArtifactState | "running",
    detail?: string,
  ): void {
    const suffix = detail ? ` (${detail})` : "";
    console.log(`    ${step}: ${state}${suffix}`);
  }

  warn(msg: string): void {
    console.log(`warning: ${msg}`);
  }

  done(results: FileResult[]): void {
    const table = formatSummaryTable(results);
    if (table) console.log(table);
  }

  abort(message?: string): void {
    console.log(message ?? "");
  }
}

// ---------------------------------------------------------------------------
// PrettyReporter — clack-based TTY reporter.
// ---------------------------------------------------------------------------

/**
 * The subset of `@clack/prompts` the PrettyReporter needs. Declared as a `Pick`
 * of the real module so passing the live module is type-checked, while tests can
 * pass a minimal stub with the same members.
 */
export type ClackLike = Pick<
  typeof import("@clack/prompts"),
  "log" | "spinner" | "outro"
>;

/** Glyph line shown when a step finishes (dim is applied by clack's log style). */
function stepLine(
  file: PlannedFile,
  step: ArtifactKind,
  state: ArtifactState,
  detail?: string,
): string {
  const glyph = STATE_GLYPH[state];
  const suffix = detail ? ` — ${detail}` : "";
  return `${glyph} ${file.relDir} · ${step}${suffix}`;
}

/**
 * Rich TTY reporter. One spinner runs for the whole export; `fileStart` resets
 * its message to the current file, `step(running)` appends the step name, and
 * each finished step emits a dim glyph line via clack `log`. `done` stops the
 * spinner and prints the summary table.
 */
export class PrettyReporter implements Reporter {
  private spin: SpinnerResult | undefined;
  private current = "";

  constructor(private readonly clack: ClackLike) {}

  private ensureSpinner(): SpinnerResult {
    if (!this.spin) {
      this.spin = this.clack.spinner();
      this.spin.start("Exporting…");
    }
    return this.spin;
  }

  fileStart(f: PlannedFile, i: number, n: number): void {
    this.current = `[${i + 1}/${n}] ${f.relDir}`;
    this.ensureSpinner().message(this.current);
  }

  step(
    f: PlannedFile,
    step: ArtifactKind,
    state: ArtifactState | "running",
    detail?: string,
  ): void {
    if (state === "running") {
      this.ensureSpinner().message(`${f.relDir} — ${step}…`);
      return;
    }
    // A finished step: drop a glyph line. Successes/fresh/skipped log at the
    // neutral `message` level; only real failures use the error styling (and
    // carry the failure detail).
    const line = stepLine(
      f,
      step,
      state,
      state === "failed" ? detail : undefined,
    );
    if (state === "failed") {
      this.clack.log.error(line);
    } else {
      this.clack.log.message(line);
    }
  }

  warn(msg: string): void {
    this.clack.log.warn(msg);
  }

  done(results: FileResult[]): void {
    if (this.spin) {
      this.spin.stop("Export complete");
      this.spin = undefined;
    }
    const table = formatSummaryTable(results);
    if (table) {
      // Render the table as a single info block so clack frames it consistently.
      this.clack.log.info(table);
    }
  }

  abort(message?: string): void {
    if (this.spin) {
      this.spin.stop(message ?? "");
      this.spin = undefined;
    }
  }
}

// ---------------------------------------------------------------------------
// Reporter selection.
// ---------------------------------------------------------------------------

/**
 * Pick the reporter for a run: the rich {@link PrettyReporter} only when stdout
 * is a real TTY and the run is interactive (not `--yes`); otherwise the
 * line-based {@link PlainReporter} that's safe to pipe/redirect.
 *
 * Pretty needs the (ESM-only) clack module, which we never import at module
 * top-level so headless/test paths stay clack-free. Hence the async variant —
 * callers that want Pretty `await` it. A sync fallback is provided for callers
 * that only ever want Plain (e.g. unit tests asserting non-TTY behaviour).
 */
export async function pickReporter(opts: { yes: boolean }): Promise<Reporter> {
  const tty = Boolean(process.stdout.isTTY);
  if (tty && !opts.yes) {
    const clack = await import("@clack/prompts");
    return new PrettyReporter(clack);
  }
  return new PlainReporter();
}
