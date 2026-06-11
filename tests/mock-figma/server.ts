/**
 * In-process mock Figma API + CDN, built on plain `node:http`.
 *
 * `startMockFigma()` binds an ephemeral port on 127.0.0.1 and returns the base
 * URL (point `FIGMA_API_BASE` / `createApi({ baseUrl })` at it), a parallel CDN
 * base URL served by the SAME server under `/cdn/...`, per-route hit counters
 * WITH request timestamps (so tests can assert a retry happened ≥ Retry-After
 * later), and a `faults` handle for injecting failures.
 *
 * Every API route requires the `X-Figma-Token` header — a missing/empty header
 * yields 403 `{status:403, err:"Invalid token"}`, which deliberately catches
 * client bugs that forget to send it. 403 (not 401) is what the real Figma API
 * returns for a missing/invalid token on every endpoint this client calls: the
 * `@figma/rest-api-spec` OpenAPI doc references only the 403
 * (`ForbiddenErrorResponseWithErrMessage`) response for the GET /v1/me, file,
 * image, project-files and team-projects endpoints — none of them declare a
 * 401. (The 401 schema exists but is referenced only by the variables,
 * dev-resources, activity-logs and payments endpoints, which this tool never
 * touches.)
 */

import type { Server } from "node:http";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import type {
  GetImageFillsResponse,
  GetImagesResponse,
} from "@figma/rest-api-spec";
import {
  fileFullFixture,
  fileMetaFixture,
  fileShallowFixture,
  IMAGE_FILL_REFS,
  meFixture,
  PDF_ONE_PAGE_BYTES,
  PNG_1X1_BYTES,
  projectFilesFixtures,
  teamProjectsFixtures,
} from "./fixtures.js";

/** Stable route identifiers used for hit counting and fault scoping. */
export type RouteName =
  | "me"
  | "teamProjects"
  | "projectFiles"
  | "file"
  | "fileMeta"
  | "images"
  | "imageFills";

export interface FaultControls {
  /** Next request to `route` returns 429 with the given Retry-After (seconds). */
  once429(route: RouteName, retryAfterSeconds: number): void;
  /** The next `n` requests to `route` return 500. */
  times500(route: RouteName, n: number): void;
  /** The next request to `route` returns 200 with an HTML (non-JSON) body. */
  htmlOnce(route: RouteName): void;
  /** The next request to `route` sends half the body then destroys the socket. */
  cutMidBody(route: RouteName): void;
  /** The images route returns 400 if the request's ids include ANY of these. */
  poisonIds(ids: string[]): void;
  /** Remove all pending faults (used between tests sharing a server). */
  reset(): void;
}

export interface HitRecord {
  /** Total number of requests seen for this route+key bucket. */
  count: number;
  /** `Date.now()` at the moment each request arrived (ordered). */
  timestamps: number[];
}

export interface MockFigma {
  baseUrl: string;
  cdnBaseUrl: string;
  /** Per `route` (and `route:key`) counters. e.g. `hits.file`, `hits["file:abc"]`. */
  hits: Record<string, number>;
  /** Same buckets as `hits` but with arrival timestamps for timing assertions. */
  records: Record<string, HitRecord>;
  faults: FaultControls;
  close(): Promise<void>;
}

export interface StartMockFigmaOptions {
  /** Bind host (default 127.0.0.1). */
  host?: string;
}

interface PendingFaults {
  once429: Map<RouteName, number>;
  times500: Map<RouteName, number>;
  htmlOnce: Set<RouteName>;
  cutMidBody: Set<RouteName>;
  poisonIds: Set<string>;
}

function emptyFaults(): PendingFaults {
  return {
    once429: new Map(),
    times500: new Map(),
    htmlOnce: new Set(),
    cutMidBody: new Set(),
    poisonIds: new Set(),
  };
}

export async function startMockFigma(
  opts: StartMockFigmaOptions = {},
): Promise<MockFigma> {
  const host = opts.host ?? "127.0.0.1";

  const hits: Record<string, number> = {};
  const records: Record<string, HitRecord> = {};
  const faults = emptyFaults();

  function record(route: RouteName, key?: string): void {
    const now = Date.now();
    const buckets = key ? [route, `${route}:${key}`] : [route];
    for (const bucket of buckets) {
      hits[bucket] = (hits[bucket] ?? 0) + 1;
      const rec = records[bucket] ?? { count: 0, timestamps: [] };
      rec.count += 1;
      rec.timestamps.push(now);
      records[bucket] = rec;
    }
  }

  function sendJson(res: ServerResponse, status: number, body: unknown): void {
    const payload = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(payload);
  }

  /** True (and consumes the fault) if `route` should 429 right now. */
  function take429(route: RouteName): number | undefined {
    const secs = faults.once429.get(route);
    if (secs === undefined) return undefined;
    faults.once429.delete(route);
    return secs;
  }

  /** True (and decrements) if `route` should 500 right now. */
  function take500(route: RouteName): boolean {
    const remaining = faults.times500.get(route);
    if (remaining === undefined || remaining <= 0) return false;
    if (remaining === 1) faults.times500.delete(route);
    else faults.times500.set(route, remaining - 1);
    return true;
  }

  function takeHtml(route: RouteName): boolean {
    if (!faults.htmlOnce.has(route)) return false;
    faults.htmlOnce.delete(route);
    return true;
  }

  function takeCut(route: RouteName): boolean {
    if (!faults.cutMidBody.has(route)) return false;
    faults.cutMidBody.delete(route);
    return true;
  }

  /**
   * Apply generic faults that are independent of route payload. Returns true if
   * the request was fully handled (caller should stop).
   */
  function applyCommonFaults(
    route: RouteName,
    req: IncomingMessage,
    res: ServerResponse,
  ): boolean {
    const retry = take429(route);
    if (retry !== undefined) {
      res.writeHead(429, {
        "content-type": "application/json",
        "retry-after": String(retry),
      });
      res.end(JSON.stringify({ status: 429, err: "Too Many Requests" }));
      return true;
    }
    if (take500(route)) {
      sendJson(res, 500, { status: 500, err: "Internal Server Error" });
      return true;
    }
    if (takeHtml(route)) {
      const html = "<!doctype html><html><body>maintenance</body></html>";
      res.writeHead(200, { "content-type": "text/html" });
      res.end(html);
      return true;
    }
    if (takeCut(route)) {
      // Send a plausible content-length but only half the body, then kill it.
      const full = JSON.stringify({ partial: true, padding: "x".repeat(200) });
      res.writeHead(200, {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(full)),
      });
      res.write(full.slice(0, Math.floor(full.length / 2)));
      req.socket.destroy();
      return true;
    }
    return false;
  }

  // -----------------------------------------------------------------------
  // CDN bytes server (same process, under /cdn/...).
  //   /cdn/png/<name>.png   → PNG with extension + content-type
  //   /cdn/pdf/<name>.pdf   → PDF with extension + content-type
  //   /cdn/raw/png/<name>   → PNG WITHOUT extension or content-type (sniff me)
  //   /cdn/raw/pdf/<name>   → PDF WITHOUT extension or content-type (sniff me)
  // -----------------------------------------------------------------------
  function handleCdn(pathname: string, res: ServerResponse): void {
    if (pathname.startsWith("/cdn/png/")) {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(PNG_1X1_BYTES);
      return;
    }
    if (pathname.startsWith("/cdn/pdf/")) {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end(PDF_ONE_PAGE_BYTES);
      return;
    }
    if (pathname.startsWith("/cdn/raw/png/")) {
      // No content-type, no extension — exercises magic-byte sniffing (phase 8).
      res.writeHead(200);
      res.end(PNG_1X1_BYTES);
      return;
    }
    if (pathname.startsWith("/cdn/raw/pdf/")) {
      res.writeHead(200);
      res.end(PDF_ONE_PAGE_BYTES);
      return;
    }
    sendJson(res, 404, { err: "not found" });
  }

  // -----------------------------------------------------------------------
  // Request handler.
  // -----------------------------------------------------------------------
  let cdnBaseUrl = "";

  function handle(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    const pathname = url.pathname;

    // CDN routes do NOT require the Figma token.
    if (pathname.startsWith("/cdn/")) {
      handleCdn(pathname, res);
      return;
    }

    // All API routes require the token header. Figma returns 403 (not 401) for a
    // missing/invalid token on every endpoint this client calls — see the file
    // header for the spec citation. The body matches the documented
    // `ErrorResponsePayloadWithErrMessage` shape ({status, err}).
    if (!req.headers["x-figma-token"]) {
      sendJson(res, 403, { status: 403, err: "Invalid token" });
      return;
    }

    const segments = pathname.split("/").filter((s) => s.length > 0);
    // Expect /v1/...
    if (segments[0] !== "v1") {
      sendJson(res, 404, { err: "unknown route" });
      return;
    }

    // /v1/me
    if (segments.length === 2 && segments[1] === "me") {
      record("me");
      if (applyCommonFaults("me", req, res)) return;
      sendJson(res, 200, meFixture);
      return;
    }

    // /v1/teams/:id/projects
    if (
      segments.length === 4 &&
      segments[1] === "teams" &&
      segments[3] === "projects"
    ) {
      const teamId = decodeURIComponent(segments[2] ?? "");
      record("teamProjects", teamId);
      if (applyCommonFaults("teamProjects", req, res)) return;
      const fixture = teamProjectsFixtures[teamId];
      if (!fixture) {
        // Documented NotFoundErrorResponseWithErrMessage shape: {status, err}.
        sendJson(res, 404, { status: 404, err: `unknown team ${teamId}` });
        return;
      }
      sendJson(res, 200, fixture);
      return;
    }

    // /v1/projects/:id/files
    if (
      segments.length === 4 &&
      segments[1] === "projects" &&
      segments[3] === "files"
    ) {
      const projectId = decodeURIComponent(segments[2] ?? "");
      record("projectFiles", projectId);
      if (applyCommonFaults("projectFiles", req, res)) return;
      const fixture = projectFilesFixtures[projectId];
      if (!fixture) {
        // Documented NotFoundErrorResponseWithErrMessage shape: {status, err}.
        sendJson(res, 404, {
          status: 404,
          err: `unknown project ${projectId}`,
        });
        return;
      }
      sendJson(res, 200, fixture);
      return;
    }

    // /v1/files/:key/meta
    if (
      segments.length === 4 &&
      segments[1] === "files" &&
      segments[3] === "meta"
    ) {
      const key = decodeURIComponent(segments[2] ?? "");
      record("fileMeta", key);
      if (applyCommonFaults("fileMeta", req, res)) return;
      sendJson(res, 200, fileMetaFixture);
      return;
    }

    // /v1/files/:key/images  (image fills → CDN URLs)
    if (
      segments.length === 4 &&
      segments[1] === "files" &&
      segments[3] === "images"
    ) {
      const key = decodeURIComponent(segments[2] ?? "");
      record("imageFills", key);
      if (applyCommonFaults("imageFills", req, res)) return;
      const images: Record<string, string> = {};
      for (const ref of IMAGE_FILL_REFS) {
        images[ref] = `${cdnBaseUrl}/cdn/raw/png/${ref}`;
      }
      // `satisfies` locks this dynamic (CDN-URL) body to the spec shape so a
      // schema bump is caught by tsc, exactly like the static fixtures.
      const body = {
        error: false,
        status: 200,
        meta: { images },
      } satisfies GetImageFillsResponse;
      sendJson(res, 200, body);
      return;
    }

    // /v1/files/:key  (?depth=2 → shallow, else full)
    if (segments.length === 3 && segments[1] === "files") {
      const key = decodeURIComponent(segments[2] ?? "");
      record("file", key);
      if (applyCommonFaults("file", req, res)) return;
      const depth = url.searchParams.get("depth");
      sendJson(res, 200, depth === "2" ? fileShallowFixture : fileFullFixture);
      return;
    }

    // /v1/images/:key?ids=...&format=...  (render → CDN URLs)
    if (segments.length === 3 && segments[1] === "images") {
      const key = decodeURIComponent(segments[2] ?? "");
      record("images", key);
      if (applyCommonFaults("images", req, res)) return;

      const idsParam = url.searchParams.get("ids") ?? "";
      const ids = idsParam.split(",").filter((s) => s.length > 0);
      const format = url.searchParams.get("format") ?? "png";

      // Poison-id injection: any poison id present → 400 (drives client bisect).
      for (const id of ids) {
        if (faults.poisonIds.has(id)) {
          sendJson(res, 400, { status: 400, err: "Invalid node id" });
          return;
        }
      }

      const ext = format === "pdf" ? "pdf" : "png";
      const dir = format === "pdf" ? "pdf" : "png";
      const images: Record<string, string | null> = {};
      for (const id of ids) {
        const safe = encodeURIComponent(id);
        images[id] = `${cdnBaseUrl}/cdn/${dir}/${safe}.${ext}`;
      }
      // `satisfies` locks the success shape to the spec (err is always null on a
      // 200 render; the in-body {err: "..."} error path is a separate fault).
      const body = { err: null, images } satisfies GetImagesResponse;
      sendJson(res, 200, body);
      return;
    }

    sendJson(res, 404, { err: "unknown route" });
  }

  const server: Server = createServer(handle);

  await new Promise<void>((resolve) => {
    server.listen(0, host, () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const baseUrl = `http://${host}:${addr.port}`;
  cdnBaseUrl = baseUrl;

  const faultControls: FaultControls = {
    once429(route, retryAfterSeconds) {
      faults.once429.set(route, retryAfterSeconds);
    },
    times500(route, n) {
      faults.times500.set(route, n);
    },
    htmlOnce(route) {
      faults.htmlOnce.add(route);
    },
    cutMidBody(route) {
      faults.cutMidBody.add(route);
    },
    poisonIds(ids) {
      for (const id of ids) faults.poisonIds.add(id);
    },
    reset() {
      // Clear in place so the handler closures keep observing the same maps.
      faults.once429.clear();
      faults.times500.clear();
      faults.htmlOnce.clear();
      faults.cutMidBody.clear();
      faults.poisonIds.clear();
    },
  };

  return {
    baseUrl,
    cdnBaseUrl,
    hits,
    records,
    faults: faultControls,
    close() {
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
