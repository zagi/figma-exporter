/**
 * Compile-time-checked fixtures for the mock Figma server and the API tests.
 *
 * Every exported response object uses `satisfies` against the corresponding
 * `@figma/rest-api-spec` type so that a Figma schema bump (or a typo) is caught
 * by `tsc`, not at runtime. No `as`/`any` is used at any spec boundary.
 *
 * The depth-2 `GetFileResponse` (`fileShallowFixture`) carries a real document
 * tree built from minimal-but-valid CANVAS/FRAME nodes via the helpers below.
 * Phase 7 reuses its page/frame shape (2 pages: one with 3 frames incl. a
 * visible:false frame, one empty page).
 */
import type {
  CanvasNode,
  ComponentNode,
  ComponentSetNode,
  DocumentNode,
  FrameNode,
  GetFileMetaResponse,
  GetFileResponse,
  GetImageFillsResponse,
  GetImagesResponse,
  GetMeResponse,
  GetProjectFilesResponse,
  GetTeamProjectsResponse,
  SectionNode,
  SubcanvasNode,
  User,
} from "@figma/rest-api-spec";

// ---------------------------------------------------------------------------
// Real binary fixtures (valid PNG + PDF) — phases 7/8 reuse these bytes.
// ---------------------------------------------------------------------------

/** A minimal valid 1×1 opaque-red PNG (8-bit RGB, 69 bytes). */
export const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

/** Bytes of {@link PNG_1X1_BASE64}. */
export const PNG_1X1_BYTES: Buffer = Buffer.from(PNG_1X1_BASE64, "base64");

/**
 * Minimal JPEG stub — just the SOI marker (FF D8) plus FF E0 app0 marker.
 * Not a valid full JPEG, but sufficient for magic-byte sniffing tests.
 */
export const JPEG_STUB_BYTES: Buffer = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01,
  0x00, 0x00, 0x01,
]);

/**
 * Minimal GIF stub — "GIF89a" header (6 bytes) + minimal logical screen
 * descriptor.  Not a complete GIF, but starts with "GIF8" magic bytes.
 */
export const GIF_STUB_BYTES: Buffer = Buffer.from([
  0x47,
  0x49,
  0x46,
  0x38,
  0x39,
  0x61, // GIF89a
  0x01,
  0x00,
  0x01,
  0x00,
  0x00,
  0x00,
  0x00, // logical screen + global ct flag=0
  0x2c,
  0x00,
  0x00,
  0x00,
  0x00,
  0x01,
  0x00,
  0x01,
  0x00,
  0x00,
  0x02,
  0x00,
  0x3b, // minimal image
]);

/**
 * Minimal WebP stub — RIFF container with WEBP marker.
 * bytes 0-3: "RIFF", bytes 4-7: file size (LE), bytes 8-11: "WEBP".
 * Not a valid rendered WebP, but the 12-byte magic is present.
 */
export const WEBP_STUB_BYTES: Buffer = Buffer.from([
  0x52,
  0x49,
  0x46,
  0x46, // "RIFF"
  0x14,
  0x00,
  0x00,
  0x00, // file size (20, little-endian) — stub only
  0x57,
  0x45,
  0x42,
  0x50, // "WEBP"
  0x56,
  0x50,
  0x38,
  0x4c, // "VP8L" chunk id (stub, not valid)
  0x04,
  0x00,
  0x00,
  0x00, // chunk size
]);

/** A minimal valid single-page PDF (612×792 empty page, 345 bytes). */
export const PDF_ONE_PAGE_BASE64 =
  "JVBERi0xLjQKMSAwIG9iago8PCAvVHlwZSAvQ2F0YWxvZyAvUGFnZXMgMiAwIFIgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL1R5cGUgL1BhZ2VzIC9LaWRzIFszIDAgUl0gL0NvdW50IDEgPj4KZW5kb2JqCjMgMCBvYmoKPDwgL1R5cGUgL1BhZ2UgL1BhcmVudCAyIDAgUiAvTWVkaWFCb3ggWzAgMCA2MTIgNzkyXSAvUmVzb3VyY2VzIDw8ID4+ID4+CmVuZG9iagp4cmVmCjAgNAowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwMDkgMDAwMDAgbiAKMDAwMDAwMDA1OCAwMDAwMCBuIAowMDAwMDAwMTE1IDAwMDAwIG4gCnRyYWlsZXIKPDwgL1NpemUgNCAvUm9vdCAxIDAgUiA+PgpzdGFydHhyZWYKMjAzCiUlRU9G";

/** Bytes of {@link PDF_ONE_PAGE_BASE64}. */
export const PDF_ONE_PAGE_BYTES: Buffer = Buffer.from(
  PDF_ONE_PAGE_BASE64,
  "base64",
);

// ---------------------------------------------------------------------------
// Node-tree builders (minimal valid CANVAS / FRAME satisfying the spec).
// ---------------------------------------------------------------------------

/** A minimal FRAME node with every required trait field populated. */
export function makeFrame(id: string, name: string, visible = true): FrameNode {
  const frame = {
    id,
    name,
    type: "FRAME",
    scrollBehavior: "SCROLLS",
    // HasBlendModeAndOpacityTrait
    blendMode: "NORMAL",
    // HasChildrenTrait
    children: [],
    // HasLayoutTrait
    absoluteBoundingBox: { x: 0, y: 0, width: 100, height: 100 },
    absoluteRenderBounds: { x: 0, y: 0, width: 100, height: 100 },
    // HasFramePropertiesTrait
    clipsContent: true,
    // HasGeometryTrait (MinimalFillsTrait + MinimalStrokesTrait)
    fills: [],
    strokes: [],
    strokeWeight: 1,
    strokeAlign: "INSIDE",
    // HasEffectsTrait
    effects: [],
    ...(visible ? {} : { visible: false }),
  } satisfies FrameNode;
  return frame;
}

/**
 * A minimal COMPONENT or COMPONENT_SET node. These share `FrameTraits` with
 * FrameNode (plus an optional `componentPropertyDefinitions` we omit), so the
 * field set is identical to {@link makeFrame} apart from the `type` literal.
 */
export function makeComponentLike<T extends "COMPONENT" | "COMPONENT_SET">(
  id: string,
  name: string,
  type: T,
): T extends "COMPONENT" ? ComponentNode : ComponentSetNode {
  const base = makeFrame(id, name);
  const node = { ...base, type } as T extends "COMPONENT"
    ? ComponentNode
    : ComponentSetNode;
  return node;
}

/** A minimal SECTION node (no HasFramePropertiesTrait → no clipsContent). */
export function makeSection(
  id: string,
  name: string,
  visible = true,
): SectionNode {
  const section = {
    id,
    name,
    type: "SECTION",
    scrollBehavior: "SCROLLS",
    sectionContentsHidden: false,
    // HasChildrenTrait
    children: [],
    // HasLayoutTrait
    absoluteBoundingBox: { x: 0, y: 0, width: 100, height: 100 },
    absoluteRenderBounds: { x: 0, y: 0, width: 100, height: 100 },
    // HasGeometryTrait (MinimalFillsTrait + MinimalStrokesTrait)
    fills: [],
    strokes: [],
    strokeWeight: 1,
    strokeAlign: "INSIDE",
    ...(visible ? {} : { visible: false }),
  } satisfies SectionNode;
  return section;
}

/** A minimal CANVAS (page) node holding the given top-level children. */
export function makeCanvas(
  id: string,
  name: string,
  children: SubcanvasNode[],
): CanvasNode {
  const canvas = {
    id,
    name,
    type: "CANVAS",
    scrollBehavior: "SCROLLS",
    children,
    backgroundColor: { r: 0, g: 0, b: 0, a: 1 },
    prototypeStartNodeID: null,
    flowStartingPoints: [],
    prototypeDevice: { type: "NONE", rotation: "NONE" },
  } satisfies CanvasNode;
  return canvas;
}

/**
 * Document tree for the shallow (depth-2) fixture:
 *  - Page 1 "Cover": 3 frames, one of which is visible:false.
 *  - Page 2 "Empty": no frames.
 */
function makeDocument(): DocumentNode {
  const page1 = makeCanvas("0:1", "Cover", [
    makeFrame("1:2", "Hero"),
    makeFrame("1:3", "Hidden Frame", false),
    makeFrame("1:4", "Footer"),
  ]);
  const page2 = makeCanvas("0:2", "Empty", []);
  const doc = {
    id: "0:0",
    name: "Document",
    type: "DOCUMENT",
    scrollBehavior: "SCROLLS",
    children: [page1, page2],
  } satisfies DocumentNode;
  return doc;
}

/** A document with ZERO pages (no CANVAS children) — the empty-file case. */
function makeEmptyDocument(): DocumentNode {
  const doc = {
    id: "0:0",
    name: "Document",
    type: "DOCUMENT",
    scrollBehavior: "SCROLLS",
    children: [],
  } satisfies DocumentNode;
  return doc;
}

/**
 * Wrap a list of CANVAS pages into a depth-2 `GetFileResponse`. Used by the
 * `extractRenderables` table test to compose arbitrary page/frame trees while
 * keeping `satisfies` typing at the spec boundary.
 */
export function makeShallowFile(
  name: string,
  pages: CanvasNode[],
): GetFileResponse {
  return {
    name,
    role: "owner",
    lastModified: "2026-01-02T10:00:00Z",
    editorType: "figma",
    version: "1001",
    document: {
      id: "0:0",
      name: "Document",
      type: "DOCUMENT",
      scrollBehavior: "SCROLLS",
      children: pages,
    },
    components: {},
    componentSets: {},
    schemaVersion: 0,
    styles: {},
  } satisfies GetFileResponse;
}

// ---------------------------------------------------------------------------
// Users.
// ---------------------------------------------------------------------------

const userAda = {
  id: "u-ada",
  handle: "Ada Lovelace",
  img_url: "https://cdn.example.com/avatars/ada.png",
} satisfies User;

const userBabbage = {
  id: "u-babbage",
  handle: "Charles Babbage",
  img_url: "https://cdn.example.com/avatars/babbage.png",
} satisfies User;

// ---------------------------------------------------------------------------
// /v1/me
// ---------------------------------------------------------------------------

export const meFixture = {
  id: "u-ada",
  handle: "Ada Lovelace",
  img_url: "https://cdn.example.com/avatars/ada.png",
  email: "ada@example.com",
} satisfies GetMeResponse;

// ---------------------------------------------------------------------------
// Teams + projects. 2 teams, 3 projects total.
// ---------------------------------------------------------------------------

export const TEAM_IDS = ["team-1", "team-2"] as const;

/**
 * A NUMERIC team id (valid `parseTeamRef` shape) that aliases the same projects
 * as `team-1`. Used by the export e2e, which must drive the CLI through
 * `--team <url>` / `parseTeamRef` (those reject the non-numeric `team-1` key).
 * A matching team URL is exposed as {@link NUMERIC_TEAM_URL}.
 */
export const NUMERIC_TEAM_ID = "888888888";

/** A team URL whose id is {@link NUMERIC_TEAM_ID} (what a user copies from figma.com). */
export const NUMERIC_TEAM_URL = `https://www.figma.com/files/team/${NUMERIC_TEAM_ID}/Design-Systems`;

export const teamProjectsFixtures: Record<string, GetTeamProjectsResponse> = {
  "team-1": {
    name: "Design Systems",
    projects: [
      { id: "proj-1", name: "Core Library" },
      { id: "proj-2", name: "Marketing Site" },
    ],
  } satisfies GetTeamProjectsResponse,
  "team-2": {
    name: "Mobile",
    projects: [{ id: "proj-3", name: "iOS App" }],
  } satisfies GetTeamProjectsResponse,
  // Numeric alias of team-1 for the CLI e2e (same projects, valid ref shape).
  [NUMERIC_TEAM_ID]: {
    name: "Design Systems",
    projects: [
      { id: "proj-1", name: "Core Library" },
      { id: "proj-2", name: "Marketing Site" },
    ],
  } satisfies GetTeamProjectsResponse,
};

// ---------------------------------------------------------------------------
// Project files. 4 files total across projects, including:
//  - one with thumbnail_url omitted (null-ish),
//  - two sharing a duplicate name ("Components").
// ---------------------------------------------------------------------------

export const FILE_KEYS = {
  components: "fileComponents",
  tokens: "fileTokens",
  landing: "fileLanding",
  componentsDup: "fileComponentsDup",
} as const;

export const projectFilesFixtures: Record<string, GetProjectFilesResponse> = {
  "proj-1": {
    name: "Core Library",
    files: [
      {
        key: FILE_KEYS.components,
        name: "Components",
        thumbnail_url: "https://cdn.example.com/thumbs/components.png",
        last_modified: "2026-01-02T10:00:00Z",
      },
      {
        // thumbnail_url intentionally OMITTED (optional → exercises null path).
        key: FILE_KEYS.tokens,
        name: "Tokens",
        last_modified: "2026-01-03T11:30:00Z",
      },
    ],
  } satisfies GetProjectFilesResponse,
  "proj-2": {
    name: "Marketing Site",
    files: [
      {
        key: FILE_KEYS.landing,
        name: "Landing",
        thumbnail_url: "https://cdn.example.com/thumbs/landing.png",
        last_modified: "2026-01-04T09:15:00Z",
      },
    ],
  } satisfies GetProjectFilesResponse,
  "proj-3": {
    name: "iOS App",
    files: [
      {
        // DUPLICATE name "Components" (different key) — exercises de-dup later.
        key: FILE_KEYS.componentsDup,
        name: "Components",
        thumbnail_url: "https://cdn.example.com/thumbs/components-ios.png",
        last_modified: "2026-01-05T14:45:00Z",
      },
    ],
  } satisfies GetProjectFilesResponse,
};

// ---------------------------------------------------------------------------
// File responses.
//  - fileFullFixture: a "full" GetFileResponse (no depth filter).
//  - fileShallowFixture: depth-2 shaped, 2 pages (3 frames + empty), reused 7.
// ---------------------------------------------------------------------------

export const fileShallowFixture = {
  name: "Components",
  role: "owner",
  lastModified: "2026-01-02T10:00:00Z",
  editorType: "figma",
  thumbnailUrl: "https://cdn.example.com/thumbs/components.png",
  version: "1001",
  document: makeDocument(),
  components: {},
  componentSets: {},
  schemaVersion: 0,
  styles: {},
} satisfies GetFileResponse;

export const fileFullFixture = {
  name: "Components",
  role: "owner",
  lastModified: "2026-01-02T10:00:00Z",
  editorType: "figma",
  // thumbnailUrl intentionally omitted on the full variant.
  version: "1001",
  document: makeDocument(),
  components: {},
  componentSets: {},
  schemaVersion: 0,
  styles: {},
} satisfies GetFileResponse;

/** A file whose document has ZERO pages — exercises the pdf zero-target skip. */
export const fileEmptyFixture = {
  name: "Empty File",
  role: "owner",
  lastModified: "2026-01-06T08:00:00Z",
  editorType: "figma",
  version: "1002",
  document: makeEmptyDocument(),
  components: {},
  componentSets: {},
  schemaVersion: 0,
  styles: {},
} satisfies GetFileResponse;

// ---------------------------------------------------------------------------
// /v1/files/:key/meta
// ---------------------------------------------------------------------------

export const fileMetaFixture = {
  file: {
    name: "Components",
    folder_name: "Core Library",
    last_touched_at: "2026-01-02T10:00:00Z",
    creator: userAda,
    last_touched_by: userBabbage,
    thumbnail_url: "https://cdn.example.com/thumbs/components.png",
    editorType: "figma",
    role: "owner",
    version: "1001",
  },
} satisfies GetFileMetaResponse;

// ---------------------------------------------------------------------------
// /v1/files/:key/images — image fills map (2 refs).
// The mock turns these refs into CDN URLs at request time.
// ---------------------------------------------------------------------------

export const IMAGE_FILL_REFS = ["ref-aaa", "ref-bbb"] as const;

export const imageFillsFixture = {
  error: false,
  status: 200,
  meta: {
    images: {
      "ref-aaa": "https://cdn.example.com/fills/ref-aaa",
      "ref-bbb": "https://cdn.example.com/fills/ref-bbb",
    },
  },
} satisfies GetImageFillsResponse;

// ---------------------------------------------------------------------------
// /v1/images/:key — render response shape (the mock builds maps dynamically,
// but this documents/locks the success shape for tests).
// ---------------------------------------------------------------------------

export const imagesRenderFixture = {
  err: null,
  images: {
    "1:2": "https://cdn.example.com/render/1-2.pdf",
    "1:4": "https://cdn.example.com/render/1-4.pdf",
  },
} satisfies GetImagesResponse;
