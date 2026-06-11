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
import { redactor } from "../util/log.js";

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

/**
 * Max width of the leading "file" column in the summary table. relDirs combine
 * team / project / sanitized-name-key and routinely run past 60 chars; capping
 * the column keeps the glyph grid aligned and on-screen even with 50+ long-named
 * files. Anything longer is middle-ellipsised (see {@link truncateMiddle}).
 */
const FILE_COL_MAX = 60;

/** One-line key to the state glyphs, printed under the summary totals. */
const GLYPH_LEGEND = "✔ done · ◌ fresh · ↷ skipped · ✘ failed";

/**
 * Shorten `s` to at most `max` characters by replacing the middle with "…".
 * Middle (not tail) ellipsis because a file's DISTINGUISHING bits live at both
 * ends — the team/project prefix AND the `-<key>` suffix — so keeping both is
 * far more identifiable than a head-only truncation. PURE.
 *
 * Guarantees `result.length <= max` for any `max >= 1`. Degenerate small caps
 * (`max < 3`) fall back to a plain head slice since there's no room for both
 * sides plus the ellipsis.
 */
export function truncateMiddle(s: string, max: number = FILE_COL_MAX): string {
  if (s.length <= max) return s;
  if (max <= 1) return s.slice(0, max);
  if (max < 5) return `${s.slice(0, max - 1)}…`;
  // Reserve 1 char for "…"; split the remainder, biasing the tail (the -<key>
  // suffix) by giving the head the floor when the budget is odd.
  const budget = max - 1;
  const head = Math.floor(budget / 2);
  const tail = budget - head;
  return `${s.slice(0, head)}…${s.slice(s.length - tail)}`;
}

/** Render a duration in ms as a compact "1.2s" / "0.3s" / "2m 05s". */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const totalSeconds = ms / 1000;
  if (totalSeconds < 60) return `${totalSeconds.toFixed(1)}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.round(totalSeconds - minutes * 60);
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

/** Per-file browser work (seconds) the .fig automation adds when enabled. */
const FIG_SECONDS_PER_FILE = 75;

/**
 * A rough, UPFRONT wall-time estimate string for a run of `fileCount` files,
 * printed right after selection so a user can decide whether to wait. PURE.
 *
 * Models the two cost centres separately:
 *  - the rate-limited API sweep: total calls ÷ rpm, in minutes;
 *  - when `--fig` is on, ~75s/file of serial browser work, in minutes.
 *
 * Only RATE-LIMITED Figma API calls are counted (the ones the rpm limiter
 * gates): meta=1, json=1, pdf-render=1, assets-fills=1 per file. CDN byte
 * downloads (thumbnail bytes, pdf parts, asset images) and the thumbnail step
 * (served from a listing/CDN URL) are NOT counted — they don't pass the limiter.
 *
 * Both figures are deliberately coarse (whole/one-decimal minutes, floored at
 * "<1 min") — a "should I get coffee?" signal, not an SLA.
 */
export function estimateRun(
  fileCount: number,
  opts: {
    rpm: number;
    fig: boolean;
    meta: boolean;
    thumbnail: boolean;
    json: boolean;
    pdf: boolean;
    assets: boolean;
  },
): string {
  const perFileCalls =
    (opts.meta ? 1 : 0) +
    (opts.json ? 1 : 0) +
    (opts.pdf ? 1 : 0) +
    (opts.assets ? 1 : 0);
  // thumbnail makes no rate-limited call in the common path → 0 (intentional).
  const totalCalls = perFileCalls * fileCount;
  const rpm = opts.rpm > 0 ? opts.rpm : 1;
  const apiMinutes = totalCalls / rpm;

  let s = `~${totalCalls} API call${totalCalls === 1 ? "" : "s"} at ${rpm}/min ≈ ${fmtMinutes(apiMinutes)}`;
  if (opts.fig) {
    const figMinutes = (FIG_SECONDS_PER_FILE * fileCount) / 60;
    s += ` + ~${FIG_SECONDS_PER_FILE}s/file browser work ≈ ${fmtMinutes(figMinutes)}`;
  }
  return s;
}

/** Render minutes as a coarse "≈ N min" string, never below "<1 min". */
function fmtMinutes(minutes: number): string {
  if (minutes <= 0) return "0 min";
  if (minutes < 1) return "<1 min";
  if (minutes < 10) return `${minutes.toFixed(1)} min`;
  return `${Math.round(minutes)} min`;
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
 * The totals line's duration is the run's WALL-CLOCK time when `opts.wallMs` is
 * supplied (the accurate figure for a concurrent run); otherwise it falls back
 * to the SUM of per-file durations (which over-counts overlapping work).
 *
 * Returns the empty string for an empty result set (nothing to render).
 */
export function formatSummaryTable(
  results: FileResult[],
  opts: { wallMs?: number } = {},
): string {
  if (results.length === 0) return "";

  const kinds = presentKinds(results);
  const headerCells = ["file", ...kinds];

  // Middle-ellipsise each relDir up front so both the width calc AND the rendered
  // rows use the bounded label (long names can't blow the column out).
  const labels = results.map((r) => truncateMiddle(r.relDir));

  // Column widths: file column fits the widest (bounded) label/"file"; each kind
  // column fits its header (kind names are wider than a 1-char glyph).
  const fileWidth = Math.max("file".length, ...labels.map((l) => l.length));
  const kindWidths = kinds.map((k) => k.length);

  const lines: string[] = [];

  const header = [
    pad(headerCells[0] ?? "file", fileWidth),
    ...kinds.map((k, i) => pad(k, kindWidths[i] ?? k.length)),
  ].join("  ");
  lines.push(header);

  results.forEach((r, ri) => {
    const cells = [pad(labels[ri] ?? r.relDir, fileWidth)];
    kinds.forEach((kind, i) => {
      const state = r.artifacts[kind];
      const glyph = state ? STATE_GLYPH[state] : ABSENT_GLYPH;
      cells.push(pad(glyph, kindWidths[i] ?? glyph.length));
    });
    lines.push(cells.join("  "));
  });

  const tally = tallyStates(results);
  // Prefer the measured wall-clock; fall back to the summed per-file durations.
  const duration =
    opts.wallMs !== undefined
      ? opts.wallMs
      : results.reduce((sum, r) => sum + r.durationMs, 0);
  lines.push("");
  lines.push(GLYPH_LEGEND);
  lines.push(
    `${tally.done} exported, ${tally.fresh} up-to-date, ${tally.skipped} skipped, ${tally.failed} failed · ${formatDuration(duration)}`,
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
    f: PlannedFile,
    step: ArtifactKind,
    state: ArtifactState | "running",
    detail?: string,
  ): void {
    // Include the file's relDir on EVERY step line: under concurrency > 1 the
    // lines of different files interleave in a piped log, so a bare "pdf: done"
    // would be ambiguous. With the relDir prefix each line stands alone and is
    // greppable (e.g. `grep ' · pdf: failed'`).
    const suffix = detail ? ` (${detail})` : "";
    console.log(`    ${f.relDir} · ${step}: ${state}${suffix}`);
  }

  warn(msg: string): void {
    console.log(`warning: ${redactor.redact(msg)}`);
  }

  done(results: FileResult[], opts: { wallMs?: number } = {}): void {
    const table = formatSummaryTable(results, opts);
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
    this.clack.log.warn(redactor.redact(msg));
  }

  done(results: FileResult[], opts: { wallMs?: number } = {}): void {
    if (this.spin) {
      this.spin.stop("Export complete");
      this.spin = undefined;
    }
    const table = formatSummaryTable(results, opts);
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
