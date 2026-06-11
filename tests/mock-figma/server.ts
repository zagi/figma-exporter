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
import { gzipSync } from "node:zlib";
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
  /** The next `n` requests to `route` cut mid-body (for retry-cap tests). */
  cutMidBodyTimes(route: RouteName, n: number): void;
  /** The images route returns 400 if the request's ids include ANY of these. */
  poisonIds(ids: string[]): void;
  /**
   * The next CDN request whose path contains `token` returns `status` (e.g.
   * 403/404) instead of bytes. Used to exercise the thumbnail expired-URL path.
   */
  cdnFailOnce(token: string, status: number): void;
  /**
   * The next CDN request whose path contains `token` writes `bytes` of the
   * payload, then STALLS (keeps the socket open, sends nothing more). Drives the
   * download inactivity watchdog. The connection is held until server close.
   */
  cdnStallAfter(token: string, bytes: number): void;
  /**
   * The next CDN request whose path contains `token` sends a truthful
   * Content-Length header but only HALF the body, then destroys the socket —
   * exercising the download Content-Length-mismatch path.
   */
  cdnCutMidBody(token: string): void;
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
  /**
   * URL of a CDN endpoint that serves PNG bytes for `id`. `id` becomes part of
   * the path so per-thumbnail faults (cdnFailOnce/cdnStallAfter/cdnCutMidBody)
   * can target a single download by token.
   */
  cdnThumbUrl(id: string): string;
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
  /** route → remaining count of mid-body cuts (independent of the one-shot Set). */
  cutMidBodyTimes: Map<RouteName, number>;
  poisonIds: Set<string>;
  /** token → HTTP status to return once for a CDN path containing token. */
  cdnFailOnce: Map<string, number>;
  /** token → byte count to send before stalling forever, once. */
  cdnStallAfter: Map<string, number>;
  /** tokens whose next CDN request truncates (half body + destroy), once. */
  cdnCutMidBody: Set<string>;
}

function emptyFaults(): PendingFaults {
  return {
    once429: new Map(),
    times500: new Map(),
    htmlOnce: new Set(),
    cutMidBody: new Set(),
    cutMidBodyTimes: new Map(),
    poisonIds: new Set(),
    cdnFailOnce: new Map(),
    cdnStallAfter: new Map(),
    cdnCutMidBody: new Set(),
  };
}

export async function startMockFigma(
  opts: StartMockFigmaOptions = {},
): Promise<MockFigma> {
  const host = opts.host ?? "127.0.0.1";

  const hits: Record<string, number> = {};
  const records: Record<string, HitRecord> = {};
  const faults = emptyFaults();
  /** Sockets parked open by a stall fault; destroyed on close() so it resolves. */
  const openSockets = new Set<import("node:net").Socket>();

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
    if (faults.cutMidBody.has(route)) {
      faults.cutMidBody.delete(route);
      return true;
    }
    const remaining = faults.cutMidBodyTimes.get(route);
    if (remaining !== undefined && remaining > 0) {
      if (remaining === 1) faults.cutMidBodyTimes.delete(route);
      else faults.cutMidBodyTimes.set(route, remaining - 1);
      return true;
    }
    return false;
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
      // Flush a clean 200 + content-length so the CLIENT's header phase succeeds
      // (getFileResponse returns a Response), then deliver only half the body and
      // destroy the socket on the next tick so the BODY read fails. Deferring the
      // destroy guarantees the header bytes reach the client before the reset —
      // otherwise the header fetch itself would error and be retried, making the
      // number of body failures nondeterministic.
      const full = JSON.stringify({ partial: true, padding: "x".repeat(200) });
      res.writeHead(200, {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(full)),
      });
      res.flushHeaders();
      res.write(full.slice(0, Math.floor(full.length / 2)));
      setImmediate(() => req.socket.destroy());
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
  //   /cdn/thumb/<id>.png   → PNG thumbnail; honours per-token CDN faults
  // -----------------------------------------------------------------------

  /** Pop a CDN fault keyed by a token contained in `pathname`, if any. */
  function takeCdnFailStatus(pathname: string): number | undefined {
    for (const [token, status] of faults.cdnFailOnce) {
      if (pathname.includes(token)) {
        faults.cdnFailOnce.delete(token);
        return status;
      }
    }
    return undefined;
  }
  function takeCdnStallBytes(pathname: string): number | undefined {
    for (const [token, bytes] of faults.cdnStallAfter) {
      if (pathname.includes(token)) {
        faults.cdnStallAfter.delete(token);
        return bytes;
      }
    }
    return undefined;
  }
  function takeCdnCut(pathname: string): boolean {
    for (const token of faults.cdnCutMidBody) {
      if (pathname.includes(token)) {
        faults.cdnCutMidBody.delete(token);
        return true;
      }
    }
    return false;
  }

  /** Apply CDN payload faults for a PNG byte response. Returns true if handled. */
  function applyCdnFaults(
    pathname: string,
    req: IncomingMessage,
    res: ServerResponse,
    payload: Buffer,
  ): boolean {
    const failStatus = takeCdnFailStatus(pathname);
    if (failStatus !== undefined) {
      sendJson(res, failStatus, { status: failStatus, err: "cdn error" });
      return true;
    }
    if (takeCdnCut(pathname)) {
      res.writeHead(200, {
        "content-type": "image/png",
        "content-length": String(payload.byteLength),
      });
      res.flushHeaders();
      res.write(
        payload.subarray(0, Math.max(1, Math.floor(payload.byteLength / 2))),
      );
      setImmediate(() => req.socket.destroy());
      return true;
    }
    const stallBytes = takeCdnStallBytes(pathname);
    if (stallBytes !== undefined) {
      // Claim more bytes than we send, write a prefix, then go silent. The
      // socket is tracked so server close() can tear it down.
      res.writeHead(200, {
        "content-type": "image/png",
        "content-length": String(payload.byteLength + 1024),
      });
      if (stallBytes > 0) {
        res.write(
          payload.subarray(0, Math.min(stallBytes, payload.byteLength)),
        );
      }
      openSockets.add(req.socket);
      req.socket.once("close", () => openSockets.delete(req.socket));
      // Deliberately never end() — the download watchdog must fire.
      return true;
    }
    return false;
  }

  function handleCdn(
    pathname: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): void {
    if (pathname.startsWith("/cdn/thumb/")) {
      if (applyCdnFaults(pathname, req, res, PNG_1X1_BYTES)) return;
      res.writeHead(200, { "content-type": "image/png" });
      res.end(PNG_1X1_BYTES);
      return;
    }
    if (pathname.startsWith("/cdn/gzip/")) {
      // Serves a gzip-compressed copy of PNG_1X1_BYTES with Content-Encoding:
      // gzip and Content-Length set to the COMPRESSED size (as a real CDN would).
      // This exercises the undici transparent-decompression path: the client sees
      // the decompressed payload, but content-length only reflects the wire size.
      const compressed = gzipSync(PNG_1X1_BYTES);
      res.writeHead(200, {
        "content-type": "image/png",
        "content-encoding": "gzip",
        "content-length": String(compressed.byteLength),
      });
      res.end(compressed);
      return;
    }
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
      handleCdn(pathname, req, res);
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
    cutMidBodyTimes(route, n) {
      faults.cutMidBodyTimes.set(route, n);
    },
    poisonIds(ids) {
      for (const id of ids) faults.poisonIds.add(id);
    },
    cdnFailOnce(token, status) {
      faults.cdnFailOnce.set(token, status);
    },
    cdnStallAfter(token, bytes) {
      faults.cdnStallAfter.set(token, bytes);
    },
    cdnCutMidBody(token) {
      faults.cdnCutMidBody.add(token);
    },
    reset() {
      // Clear in place so the handler closures keep observing the same maps.
      faults.once429.clear();
      faults.times500.clear();
      faults.htmlOnce.clear();
      faults.cutMidBody.clear();
      faults.cutMidBodyTimes.clear();
      faults.poisonIds.clear();
      faults.cdnFailOnce.clear();
      faults.cdnStallAfter.clear();
      faults.cdnCutMidBody.clear();
      // Tear down any sockets parked open by a stall fault so they don't leak.
      for (const sock of openSockets) sock.destroy();
      openSockets.clear();
    },
  };

  return {
    baseUrl,
    cdnBaseUrl,
    hits,
    records,
    faults: faultControls,
    cdnThumbUrl(id: string): string {
      return `${baseUrl}/cdn/thumb/${encodeURIComponent(id)}.png`;
    },
    close() {
      // Destroy parked sockets first so server.close() can actually resolve.
      for (const sock of openSockets) sock.destroy();
      openSockets.clear();
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
