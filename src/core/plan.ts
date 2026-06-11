/**
 * Turn a DiscoveredTree into an ordered, deduplicated list of PlannedFiles with
 * resolved output directories.
 *
 * Directory layout under the output root:
 *   <Team>/<Project>/<File name>-<key8>/         (team-listed files)
 *   Direct Files/<File name>-<key8>/             (direct --file refs)
 *
 * Naming rules:
 *  - Team and project directory names are `sanitizeName(name)`. On a
 *    case-insensitive collision among siblings (two teams, or two projects in
 *    one team, sanitizing to the same casefolded name) the later one gets a
 *    `-<id>` suffix so they never share a directory.
 *  - A file's directory is ALWAYS `${sanitizeName(name)}-${key.slice(0,8)}`.
 *    The key suffix makes it deterministic, stable across renames of the file's
 *    display name (the key never changes), and collision-free between files.
 *
 * Ordering: teams → their projects → their files, in tree order, then
 * directFiles in order. The FIRST occurrence of a key wins; a file reachable
 * both via a team and via a direct `--file` ref yields a single PlannedFile in
 * its team context (team context is encountered first because teams precede
 * directFiles).
 *
 * Selection: `selectedKeys === "all"` keeps every file; otherwise only keys in
 * the set are kept (dedupe still applies).
 */

import path from "node:path";
import type { DiscoveredFile, DiscoveredTree, PlannedFile } from "../types.js";
import { sanitizeName } from "../util/fs.js";

const DIRECT_FILES_DIR = "Direct Files";

/** First 8 chars of the key — the per-file directory suffix. */
function key8(key: string): string {
  return key.slice(0, 8);
}

/**
 * Allocate case-insensitive-unique directory names for a set of sibling
 * containers (teams, or projects within a team). Returns a map from the
 * container's id to its chosen directory name. The first container to claim a
 * casefolded name keeps the bare sanitized name; later collisions append
 * `-<id>`.
 */
function allocateSiblingDirs(
  containers: Array<{ id: string; name: string }>,
): Map<string, string> {
  const used = new Set<string>();
  const result = new Map<string, string>();
  for (const c of containers) {
    const base = sanitizeName(c.name);
    const fold = base.toLowerCase();
    if (!used.has(fold)) {
      used.add(fold);
      result.set(c.id, base);
    } else {
      // Disambiguate with the id. Re-sanitize the combined name so an id with
      // odd chars can't break the path; the id is unique so this can't re-collide.
      const disambiguated = sanitizeName(`${c.name}-${c.id}`);
      used.add(disambiguated.toLowerCase());
      result.set(c.id, disambiguated);
    }
  }
  return result;
}

/** Build the file directory name (always name + key8 suffix). */
function fileDirName(file: DiscoveredFile): string {
  return `${sanitizeName(file.name)}-${key8(file.key)}`;
}

export function buildPlan(
  tree: DiscoveredTree,
  selectedKeys: Set<string> | "all",
  outRoot: string,
): PlannedFile[] {
  const isSelected = (key: string): boolean =>
    selectedKeys === "all" || selectedKeys.has(key);

  const plan: PlannedFile[] = [];
  const seen = new Set<string>();

  /** Append a planned file if selected and not already seen. relDir parts are POSIX-joined. */
  function add(file: DiscoveredFile, relParts: string[]): void {
    if (!isSelected(file.key)) return;
    if (seen.has(file.key)) return;
    seen.add(file.key);
    const relDir = relParts.join("/");
    const dir = path.join(outRoot, ...relParts);
    plan.push({ ...file, dir, relDir });
  }

  // Teams → projects → files.
  const teamDirs = allocateSiblingDirs(tree.teams);
  for (const team of tree.teams) {
    const teamDir = teamDirs.get(team.id) ?? sanitizeName(team.name);
    const projectDirs = allocateSiblingDirs(team.projects);
    for (const project of team.projects) {
      const projectDir =
        projectDirs.get(project.id) ?? sanitizeName(project.name);
      for (const file of project.files) {
        add(file, [teamDir, projectDir, fileDirName(file)]);
      }
    }
  }

  // Direct files.
  for (const file of tree.directFiles) {
    add(file, [DIRECT_FILES_DIR, fileDirName(file)]);
  }

  return plan;
}
