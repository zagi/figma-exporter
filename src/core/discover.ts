/**
 * Account discovery: given team ids and/or direct file keys, walk the Figma
 * API and build a DiscoveredTree.
 *
 * Design goals:
 *  - Sequential requests (rate-limit friendly — no parallel fan-out).
 *  - Failure isolation: a single bad team/project/file pushes a warning and
 *    continues rather than aborting the whole run.
 *  - Only throws (CliError exit 2) when EVERY requested ref failed and at
 *    least one was requested.
 *  - Deterministic ordering: teams in input order, projects and files in API
 *    response order.
 */

import type { FigmaApi } from "../api/client.js";
import type {
  DiscoveredFile,
  DiscoveredProject,
  DiscoveredTeam,
  DiscoveredTree,
} from "../types.js";
import { ApiError, AuthError, CliError } from "../util/errors.js";

/** Human-readable reason from an unknown error. */
function reasonOf(err: unknown): string {
  if (err instanceof AuthError) return "no access with this token";
  if (err instanceof ApiError) {
    if (err.status === 404) return "not found";
    if (err.status === 403) return "no access with this token";
    return `API error ${err.status}`;
  }
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * Discover the full tree of files accessible via the given refs.
 *
 * @param api    Figma API client
 * @param refs   teamIds: team ids to walk; fileKeys: direct file keys
 */
export async function discoverTree(
  api: FigmaApi,
  refs: { teamIds: string[]; fileKeys: string[] },
): Promise<DiscoveredTree> {
  const warnings: string[] = [];
  const teams: DiscoveredTeam[] = [];
  const directFiles: DiscoveredFile[] = [];

  const totalRefs = refs.teamIds.length + refs.fileKeys.length;
  let failedRefs = 0;

  // -------------------------------------------------------------------------
  // Walk each team
  // -------------------------------------------------------------------------
  for (const teamId of refs.teamIds) {
    let teamName: string;
    let projectList: Array<{ id: string; name: string }>;

    try {
      const teamResp = await api.getTeamProjects(teamId);
      teamName = teamResp.name;
      projectList = teamResp.projects;
    } catch (err) {
      warnings.push(`team ${teamId}: ${reasonOf(err)}`);
      failedRefs += 1;
      continue;
    }

    const projects: DiscoveredProject[] = [];

    for (const proj of projectList) {
      let files: DiscoveredFile[];

      try {
        const projResp = await api.getProjectFiles(proj.id);
        files = projResp.files.map((f) => ({
          key: f.key,
          name: f.name,
          thumbnailUrl: f.thumbnail_url ?? null,
          lastModified: f.last_modified,
          team: { id: teamId, name: teamName },
          project: { id: proj.id, name: proj.name },
        }));
      } catch (err) {
        warnings.push(`project ${proj.id}: ${reasonOf(err)}`);
        continue;
      }

      projects.push({ id: proj.id, name: proj.name, files });
    }

    teams.push({ id: teamId, name: teamName, projects });
  }

  // -------------------------------------------------------------------------
  // Walk each direct file key
  // -------------------------------------------------------------------------
  for (const key of refs.fileKeys) {
    try {
      const meta = await api.getFileMeta(key);
      const f = meta.file;
      directFiles.push({
        key,
        name: f.name,
        thumbnailUrl: f.thumbnail_url ?? null,
        lastModified: f.last_touched_at,
        team: null,
        project: null,
      });
    } catch (err) {
      warnings.push(`file ${key}: ${reasonOf(err)}`);
      failedRefs += 1;
    }
  }

  // -------------------------------------------------------------------------
  // All-refs-failed guard
  // -------------------------------------------------------------------------
  if (totalRefs > 0 && failedRefs === totalRefs) {
    const detail = warnings.join("; ");
    throw new CliError(`All requested refs failed: ${detail}`, 2);
  }

  return { teams, directFiles, warnings };
}
