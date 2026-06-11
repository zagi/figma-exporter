/**
 * Interactive export wizard (TTY, no `--yes`).
 *
 * Walks the user from "no config" to a runnable export:
 *   intro → token (resolve, validate-if-prompted, offer save) → teams onboarding
 *   (only when no team/file refs were supplied) → discovery → scope pick →
 *   output dir → an echo of what will be exported.
 *
 * Discovery happens HERE (exactly once): the wizard returns the discovered tree
 * and the API client it built so the command layer reuses both rather than
 * re-walking the account.
 *
 * Impure boundaries (clack, the API client factory, token I/O) are injected via
 * {@link WizardDeps} so the orchestration is explicit; the clack prompt shells
 * themselves stay manual (covered by the e2e, not unit tests).
 */

import { existsSync } from "node:fs";
import path from "node:path";
import type { FigmaApi } from "../api/client.js";
import { saveToken } from "../commands/login.js";
import type { TeamRef } from "../config/config.js";
import { loadConfig, saveConfig } from "../config/config.js";
import { configFilePath, sessionFilePath } from "../config/paths.js";
import { resolveToken, validateToken } from "../config/token.js";
import { discoverTree } from "../core/discover.js";
import { REGISTERED_KINDS } from "../core/export-file.js";
import { describeRefFormats, parseTeamRef } from "../core/refs.js";
import { runBrowserLogin } from "../fig/browser-login.js";
import type { DiscoveredTree } from "../types.js";
import { CancelledError, CliError } from "../util/errors.js";
import { expandTilde } from "../util/fs.js";
import { promptScope } from "./select.js";

/** Default output directory when the user accepts the prompt's default. */
const DEFAULT_OUT = "./figma-export";

export interface WizardDeps {
  /** The loaded `@clack/prompts` module (injected so the command primes it). */
  clack: typeof import("@clack/prompts");
  /** Build an API client for a resolved token (closes over limiter + signal). */
  createApi: (token: string) => FigmaApi;
  /** Team refs parsed from `--team` flags (may be empty). */
  teamRefs: string[];
  /** File refs parsed from `--file` flags (may be empty). */
  fileRefs: string[];
  /** Output dir resolved from `--out` (the default sentinel if unset). */
  out: string;
  /** Whether `--out` was explicitly passed (suppresses the out-dir prompt). */
  outFromFlag: boolean;
  /** Whether `--zip` was passed on the CLI (true → don't ask; just zip). */
  zipFromFlag: boolean;
  /** The resolved `--zip` value (used when `zipFromFlag` so the flag wins). */
  zip: boolean;
  signal?: AbortSignal;
}

export interface WizardResult {
  /** The API client the command should reuse for the export. */
  api: FigmaApi;
  /** Team ids to export (flag refs, or the ids onboarded in this run). */
  teamRefs: string[];
  /** File keys to export (from `--file`). */
  fileRefs: string[];
  /** The discovered tree (already walked — do NOT discover again). */
  tree: DiscoveredTree;
  /** The user's scope choice. */
  selection: Set<string> | "all";
  /** Final output directory. */
  out: string;
  /** Whether the user opted into the true .fig browser download this run. */
  fig: boolean;
  /** Whether to bundle the finished export into `<out>.zip`. */
  zip: boolean;
}

/** Throw CancelledError if a clack result is the cancel symbol. */
function assertNotCancelled<T>(
  clack: typeof import("@clack/prompts"),
  value: T | symbol,
): asserts value is T {
  if (clack.isCancel(value)) throw new CancelledError();
}

/**
 * Resolve the token, validating + offering to save only when it was typed at
 * the prompt (env/config tokens are trusted as-is). Returns the token string.
 */
async function resolveTokenInteractive(deps: WizardDeps): Promise<string> {
  const { clack } = deps;

  // Show the "how to create a token" guidance ONLY when we're about to prompt —
  // i.e. no token is already available from the env or saved config. Mirrors the
  // dedicated `login` command's note so a first-time wizard user isn't left
  // guessing where the token comes from or which scopes it needs.
  const envToken = process.env.FIGMA_TOKEN;
  const willPrompt =
    !(envToken && envToken.length > 0) &&
    !((await loadConfig()).token ?? "").length;
  if (willPrompt) {
    clack.note(
      [
        "Create a personal access token at:",
        "  figma.com → Settings → Security → Personal access tokens",
        "",
        "Required scopes (read-only):",
        "  • File content      • File metadata",
        "  • Projects          • Current user",
      ].join("\n"),
      "Figma token",
    );
  }

  const resolved = await resolveToken({
    interactive: true,
    promptToken: () =>
      clack.password({ message: "Paste your Figma personal access token" }),
  });

  // env/config tokens are used as-is; only a freshly typed token is validated.
  if (resolved.source !== "prompt") {
    return resolved.token;
  }

  const spin = clack.spinner();
  spin.start("Validating token…");
  try {
    const info = await validateToken(resolved.token);
    spin.stop(`Validated as ${info.handle}`);
  } catch (err) {
    spin.stop("Token validation failed");
    throw err;
  }

  const save = await clack.confirm({
    message: `Save token to ${configFilePath()}? (file mode 600)`,
  });
  assertNotCancelled(clack, save);
  if (save) {
    await saveToken(resolved.token);
  } else {
    clack.note(
      "Token not saved. Export FIGMA_TOKEN to skip prompts next time.",
      "not saved",
    );
  }

  return resolved.token;
}

/**
 * Onboard one or more teams: prompt for a team URL/id, verify access via
 * getTeamProjects (re-prompting on 403/404), loop on "Add another team?", then
 * offer to persist the collected teams. Returns the onboarded team ids.
 *
 * Only called when the user supplied no `--team`/`--file` refs.
 */
export async function onboardTeams(
  deps: WizardDeps,
  api: FigmaApi,
): Promise<string[]> {
  const { clack } = deps;

  clack.note(
    [
      "No teams configured yet. You'll add one (or more) now.",
      "",
      "To find a team URL: open figma.com, and in the left sidebar",
      "click a team name. Copy the URL from your browser — it looks like",
      "  https://www.figma.com/files/team/123456789/Team-Name",
      "(a raw numeric team id works too).",
    ].join("\n"),
    "add a team",
  );

  const collected: TeamRef[] = [];
  let consecutiveFailures = 0;
  const MAX_FAILURES = 5;

  for (;;) {
    const raw = await clack.text({
      message: "Team URL or id",
      validate: (value) => {
        if (!value || parseTeamRef(value) === null) {
          return `not a team URL/id — ${describeRefFormats()}`;
        }
        return undefined;
      },
    });
    assertNotCancelled(clack, raw);

    // validate() guarantees this parses.
    const teamId = parseTeamRef(raw);
    if (teamId === null) continue; // unreachable, but narrows the type

    const spin = clack.spinner();
    spin.start("Checking access…");
    let teamName: string;
    try {
      const resp = await api.getTeamProjects(teamId);
      teamName = resp.name;
      consecutiveFailures = 0; // reset on success
      spin.stop(`Access confirmed: ${teamName}`);
    } catch (err) {
      spin.stop("No access");
      if (err instanceof CancelledError) throw err;
      consecutiveFailures += 1;
      if (consecutiveFailures >= MAX_FAILURES) {
        throw new CliError(
          `could not verify any team after ${MAX_FAILURES} attempts — check the URL and your token scopes`,
          2,
        );
      }
      const reason = err instanceof Error ? err.message : String(err);
      clack.log.error(`Could not access team ${teamId}: ${reason}`);
      // Re-prompt for this slot.
      continue;
    }

    if (!collected.some((t) => t.id === teamId)) {
      collected.push({ id: teamId, name: teamName });
    }

    const another = await clack.confirm({
      message: "Add another team?",
      initialValue: false,
    });
    assertNotCancelled(clack, another);
    if (!another) break;
  }

  if (collected.length > 0) {
    const save = await clack.confirm({
      message: "Save these teams for future runs?",
    });
    assertNotCancelled(clack, save);
    if (save) {
      // Preserve the token (and any other fields); replace the team list.
      const existing = await loadConfig();
      await saveConfig({ ...existing, teams: collected });
    }
  }

  return collected.map((t) => t.id);
}

/** Discover the tree with a spinner, then print a per-team summary + warnings. */
async function discoverWithProgress(
  deps: WizardDeps,
  api: FigmaApi,
  teamRefs: string[],
  fileRefs: string[],
): Promise<DiscoveredTree> {
  const { clack } = deps;
  const spin = clack.spinner();
  spin.start("Discovering files…");
  let tree: DiscoveredTree;
  try {
    tree = await discoverTree(api, { teamIds: teamRefs, fileKeys: fileRefs });
    spin.stop("Discovery complete");
  } catch (err) {
    spin.stop("Discovery failed");
    throw err;
  }

  for (const team of tree.teams) {
    const projects = team.projects.length;
    const files = team.projects.reduce((n, p) => n + p.files.length, 0);
    clack.log.success(
      `${team.name}: ${projects} project${projects === 1 ? "" : "s"}, ${files} file${files === 1 ? "" : "s"}`,
    );
  }
  if (fileRefs.length > 0 && tree.directFiles.length > 0) {
    // Capitalised "Direct Files" to match the group label in the scope picker.
    clack.log.success(`Direct Files: ${tree.directFiles.length}`);
  }
  for (const w of tree.warnings) {
    clack.log.warn(w);
  }

  return tree;
}

/**
 * Run the interactive wizard end to end. See the module doc for the flow.
 * Throws CancelledError on any clack cancel; AuthError/DiscoveryError propagate
 * from token/discovery as usual (the command maps them to exit codes).
 */
export async function runWizard(deps: WizardDeps): Promise<WizardResult> {
  const { clack } = deps;

  clack.intro("figma-exporter");

  // 1. Token.
  const token = await resolveTokenInteractive(deps);
  const api = deps.createApi(token);

  // 2. Teams onboarding — only when nothing was passed on the command line.
  let teamRefs = deps.teamRefs;
  const fileRefs = deps.fileRefs;
  if (teamRefs.length === 0 && fileRefs.length === 0) {
    teamRefs = await onboardTeams(deps, api);
    if (teamRefs.length === 0) {
      // User declined to add any team and gave no files → nothing to do.
      throw new CancelledError();
    }
  }

  // 3. Discovery (the single discovery for the whole run).
  const tree = await discoverWithProgress(deps, api, teamRefs, fileRefs);

  // 4. Scope.
  const selection = await promptScope(tree);

  // 5. Output dir (skipped when --out was explicit).
  let out = deps.out;
  if (!deps.outFromFlag) {
    const answer = await clack.text({
      message: "Output directory",
      placeholder: DEFAULT_OUT,
      defaultValue: DEFAULT_OUT,
      initialValue: DEFAULT_OUT,
    });
    assertNotCancelled(clack, answer);
    out = path.resolve(expandTilde(answer.trim() || DEFAULT_OUT));
  }

  // 6. Optional true .fig download (browser automation). Defaults to YES; if the
  // user agrees but has no saved browser session, offer to log in right now.
  // Declining the login turns fig off for this run (with a note) rather than
  // failing later — the rest of the export still proceeds.
  const fig = await promptFig(deps);

  // 7. Optional zip-on-done. The `--zip` flag wins if it was passed (don't ask);
  // otherwise ask, defaulting to NO (a zip is a deliberate extra, unlike .fig).
  const zip = await promptZip(deps);

  return { api, teamRefs, fileRefs, tree, selection, out, fig, zip };
}

/**
 * Resolve the zip-on-done choice. When `--zip` was passed on the CLI the flag is
 * authoritative (no prompt); otherwise ask with a NO default.
 */
async function promptZip(deps: WizardDeps): Promise<boolean> {
  const { clack } = deps;
  if (deps.zipFromFlag) return deps.zip;

  const want = await clack.confirm({
    message: "Zip the export when done?",
    initialValue: false,
  });
  assertNotCancelled(clack, want);
  return want;
}

/**
 * Ask whether to also download true `.fig` files, and ensure a browser session
 * exists when the user opts in. Returns the effective fig flag for this run.
 */
async function promptFig(deps: WizardDeps): Promise<boolean> {
  const { clack } = deps;

  // Asymmetry by design: the `--fig` CLI flag defaults OFF (opt-in for scripts),
  // but the interactive wizard defaults this prompt to YES — the true .fig is the
  // product's core ask, so a human running interactively should get it by default.
  const want = await clack.confirm({
    message:
      "Also download true .fig files via browser automation? (opens figma.com)",
    initialValue: true,
  });
  assertNotCancelled(clack, want);
  if (!want) return false;

  // Already have a session → good to go.
  if (existsSync(sessionFilePath())) return true;

  const login = await clack.confirm({
    message: "Open a browser window to log in to figma.com now?",
    initialValue: true,
  });
  assertNotCancelled(clack, login);
  if (!login) {
    clack.note(
      "Skipping .fig download this run — no browser session. Run `figma-exporter login --browser` later to enable it.",
      "fig disabled",
    );
    return false;
  }

  await runBrowserLogin({ sessionPath: sessionFilePath() });
  return true;
}

/**
 * The echo line printed right before the export starts, reflecting the enabled
 * artifact kinds that have registered step implementations (REGISTERED_KINDS ∩ opts).
 * PURE so it can be unit-tested and reused by both paths.
 *
 * Only lists kinds that will ACTUALLY run in the current phase — self-extends
 * automatically when later phases append to REGISTERED_KINDS.
 */
export function describeExportPlan(
  opts: {
    pdf: boolean;
    assets: boolean;
    meta: boolean;
    thumbnail: boolean;
    json: boolean;
    /** Optional so existing callers/tests pass a 5-field opts object unchanged. */
    fig?: boolean;
  },
  out: string,
): string {
  const optMap: Record<string, boolean> = {
    meta: opts.meta,
    thumbnail: opts.thumbnail,
    json: opts.json,
    pdf: opts.pdf,
    assets: opts.assets,
    fig: opts.fig === true,
  };
  const kinds = REGISTERED_KINDS.filter((k) => optMap[k] === true);
  return `Exporting: ${kinds.join(", ")} → ${out}`;
}
