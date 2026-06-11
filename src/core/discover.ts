/**
 * Account discovery: given team ids and/or direct file keys, walk the Figma
 * API and build a DiscoveredTree.
 *
 * Design goals:
 *  - Sequential requests (rate-limit friendly — no parallel fan-out).
 *  - Failure isolation: a single bad team/project/file pushes a warning and
 *    continues rather than aborting the whole run.
 *  - Cancellation propagates: AbortError / CancelledError are re-thrown
 *    immediately from every catch block.
 *  - Throws DiscoveryError (exit 2) when refs were requested, at least one
 *    API call failed, and zero files were discovered across all refs.
 *  - Informational warnings (e.g. empty team) are separated from failure
 *    warnings so the throw condition only fires on actual API errors.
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
import {
  ApiError,
  AuthError,
  CancelledError,
  DiscoveryError,
  isAbortError,
} from "../util/errors.js";

/** Human-readable reason from an unknown error. */
function reasonOf(err: unknown): string {
  if (err instanceof AuthError)
    return "token invalid or expired (run figma-exporter login)";
  if (err instanceof ApiError) {
    if (err.status === 401)
      return "token invalid or expired (run figma-exporter login)";
    if (err.status === 404) return "not found";
    if (err.status === 403) return "forbidden (missing token scope)";
    return `API error ${err.status}`;
  }
  if (err instanceof Error) return err.message;
  return String(err);
}

/** Re-throw if the error represents user/programmatic cancellation. */
function rethrowIfCancelled(err: unknown): void {
  if (isAbortError(err) || err instanceof CancelledError) throw err;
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
  /** Warnings from actual API failures — drive the throw condition. */
  const failureWarnings: string[] = [];
  /** All warnings (failures + informational) — go into the returned tree. */
  const allWarnings: string[] = [];
  const teams: DiscoveredTeam[] = [];
  const directFiles: DiscoveredFile[] = [];

  const totalRefs = refs.teamIds.length + refs.fileKeys.length;

  function pushFailure(msg: string): void {
    failureWarnings.push(msg);
    allWarnings.push(msg);
  }

  function pushInfo(msg: string): void {
    allWarnings.push(msg);
  }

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
      rethrowIfCancelled(err);
      pushFailure(`team ${teamId}: ${reasonOf(err)}`);
      continue;
    }

    if (projectList.length === 0) {
      pushInfo(
        `team ${teamId} (${teamName}): no projects visible to this token`,
      );
      teams.push({ id: teamId, name: teamName, projects: [] });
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
          lastModifiedSource: "listing",
          team: { id: teamId, name: teamName },
          project: { id: proj.id, name: proj.name },
        }));
      } catch (err) {
        rethrowIfCancelled(err);
        pushFailure(`project ${proj.id}: ${reasonOf(err)}`);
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
        lastModifiedSource: "meta",
        team: null,
        project: null,
      });
    } catch (err) {
      rethrowIfCancelled(err);
      pushFailure(`file ${key}: ${reasonOf(err)}`);
    }
  }

  // -------------------------------------------------------------------------
  // "Nothing reachable" guard
  //
  // If refs were given, at least one API call failed, and zero files were
  // discovered → throw DiscoveryError so the caller knows no work can be done.
  //
  // Zero refs or zero failures or at least one file found → return the tree
  // (even if it has informational warnings for empty teams).
  // -------------------------------------------------------------------------
  const totalDiscovered =
    teams.reduce(
      (n, t) => n + t.projects.reduce((m, p) => m + p.files.length, 0),
      0,
    ) + directFiles.length;

  if (totalRefs > 0 && failureWarnings.length > 0 && totalDiscovered === 0) {
    throw new DiscoveryError(
      `all ${totalRefs} requested refs yielded no files (${failureWarnings.length} warnings)`,
      allWarnings,
    );
  }

  return { teams, directFiles, warnings: allWarnings };
}
