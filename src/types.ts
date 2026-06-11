/**
 * Shared domain types used across phases. Later phases extend these with
 * additional fields (e.g. selection, sanitization, output paths).
 */

export interface DiscoveredFile {
  key: string;
  name: string;
  thumbnailUrl: string | null;
  lastModified: string;
  /** null for direct --file refs not associated with any team */
  team: { id: string; name: string } | null;
  /** null for direct --file refs not associated with any project */
  project: { id: string; name: string } | null;
}

export interface DiscoveredProject {
  id: string;
  name: string;
  files: DiscoveredFile[];
}

export interface DiscoveredTeam {
  id: string;
  name: string;
  projects: DiscoveredProject[];
}

export interface DiscoveredTree {
  teams: DiscoveredTeam[];
  directFiles: DiscoveredFile[];
  warnings: string[];
}
