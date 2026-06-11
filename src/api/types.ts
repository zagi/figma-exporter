/**
 * Single import point for every Figma REST response type the project consumes.
 *
 * Re-exported from `@figma/rest-api-spec` (types-only package) so the rest of
 * the codebase never imports the upstream package directly — if Figma renames a
 * type or we need to swap the source, it changes in exactly one place.
 */
export type {
  GetFileMetaResponse,
  GetFileResponse,
  GetImageFillsResponse,
  GetImagesResponse,
  GetMeResponse,
  GetProjectFilesResponse,
  GetTeamProjectsResponse,
} from "@figma/rest-api-spec";
