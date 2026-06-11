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
import { PDFDocument } from "pdf-lib";
import {
  fileFullFixture,
  fileMetaFixture,
  fileShallowFixture,
  GIF_STUB_BYTES,
  IMAGE_FILL_REFS,
  JPEG_STUB_BYTES,
  meFixture,
  PDF_ONE_PAGE_BYTES,
  PNG_1X1_BYTES,
  projectFilesFixtures,
  teamProjectsFixtures,
  WEBP_STUB_BYTES,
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
   * The next `n` CDN requests whose path contains `token` return `status`.
   * Useful to exhaust a per-ref retry (n=2 means first attempt + retry both fail).
   */
  cdnFailTimes(token: string, status: number, n: number): void;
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
  /**
   * The next `/cdn/pdf/` request whose path contains `token` serves GARBAGE
   * (non-PDF) bytes once, so the pdf step's merge load() throws and counts that
   * part as a skipped/corrupt frame. `token` is typically the encoded node id.
   */
  corruptPdfOnce(token: string): void;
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
  /**
   * URL of the `/cdn/pdf/<id>.pdf` endpoint that serves a deterministic one-page
   * PDF for `id` (width = 200 + stable index). Used by direct pdf-download tests
   * and by per-part CDN faults (cdnFailOnce/corruptPdfOnce/…) keyed on the id.
   */
  cdnPdfUrl(id: string): string;
  /**
   * URL of a `/cdn/raw/{format}/{name}` endpoint that serves the corresponding
   * magic-byte fixture bytes WITHOUT a Content-Type header. Supported formats:
   * "png", "jpg", "gif", "webp". The `name` becomes a path segment and can be
   * used as a cdnFailOnce token.
   */
  cdnRawUrl(format: "png" | "jpg" | "gif" | "webp", name: string): string;
  /**
   * URL of a `/cdn/raw/bin/{name}` endpoint that serves unknown bytes
   * WITHOUT a Content-Type header, so sniffImageExt falls back to `.bin`.
   */
  cdnBinUrl(name: string): string;
  /**
   * The page WIDTH the `/cdn/pdf/` route serves for `id` (200 + stable index),
   * assigning the id's stable index if it has not been seen yet. Tests use this
   * to assert merge ORDER from the merged document's per-page widths.
   */
  pdfWidthFor(id: string): number;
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
  /** token → [status, remainingCount] for multi-fault CDN failures. */
  cdnFailTimes: Map<string, [number, number]>;
  /** token → byte count to send before stalling forever, once. */
  cdnStallAfter: Map<string, number>;
  /** tokens whose next CDN request truncates (half body + destroy), once. */
  cdnCutMidBody: Set<string>;
  /** tokens whose next /cdn/pdf/ request serves garbage (non-PDF) bytes, once. */
  corruptPdfOnce: Set<string>;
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
    cdnFailTimes: new Map(),
    cdnStallAfter: new Map(),
    cdnCutMidBody: new Set(),
    corruptPdfOnce: new Set(),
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

  // -----------------------------------------------------------------------
  // Deterministic per-id PDF generation (lazy + cached).
  //   Each distinct id gets a UNIQUE one-page PDF whose page width encodes a
  //   STABLE index (200 + index), height fixed at 100. Tests assert merge ORDER
  //   by reading each merged page's width back via pdf-lib. The index is the
  //   id's registration order (first-seen), so it is stable within a server.
  // -----------------------------------------------------------------------
  const pdfIndexById = new Map<string, number>();
  const pdfCacheById = new Map<string, Buffer>();
  let nextPdfIndex = 0;

  /** Stable, first-seen index for an id (assigned lazily, never reused). */
  function stablePdfIndex(id: string): number {
    const existing = pdfIndexById.get(id);
    if (existing !== undefined) return existing;
    const idx = nextPdfIndex;
    nextPdfIndex += 1;
    pdfIndexById.set(id, idx);
    return idx;
  }

  /** Build (once) and cache a one-page PDF whose width = 200 + stableIndex(id). */
  async function pdfBytesFor(id: string): Promise<Buffer> {
    const cached = pdfCacheById.get(id);
    if (cached !== undefined) return cached;
    const doc = await PDFDocument.create();
    doc.addPage([200 + stablePdfIndex(id), 100]);
    const bytes = Buffer.from(await doc.save());
    pdfCacheById.set(id, bytes);
    return bytes;
  }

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
    // Check one-shot faults first.
    for (const [token, status] of faults.cdnFailOnce) {
      if (pathname.includes(token)) {
        faults.cdnFailOnce.delete(token);
        return status;
      }
    }
    // Check counted faults (cdnFailTimes).
    for (const [token, [status, remaining]] of faults.cdnFailTimes) {
      if (pathname.includes(token)) {
        if (remaining <= 1) {
          faults.cdnFailTimes.delete(token);
        } else {
          faults.cdnFailTimes.set(token, [status, remaining - 1]);
        }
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
  /** True (and consumes) if a `/cdn/pdf/` request for this path should corrupt. */
  function takeCorruptPdf(pathname: string): boolean {
    for (const token of faults.corruptPdfOnce) {
      if (pathname.includes(token)) {
        faults.corruptPdfOnce.delete(token);
        return true;
      }
    }
    return false;
  }

  /**
   * Apply CDN payload faults (403 / mid-body cut / stall) for a byte response.
   * `contentType` defaults to PNG so existing PNG callers are unchanged; the PDF
   * route passes `application/pdf`. Returns true if the request was handled.
   */
  function applyCdnFaults(
    pathname: string,
    req: IncomingMessage,
    res: ServerResponse,
    payload: Buffer,
    contentType = "image/png",
  ): boolean {
    const failStatus = takeCdnFailStatus(pathname);
    if (failStatus !== undefined) {
      sendJson(res, failStatus, { status: failStatus, err: "cdn error" });
      return true;
    }
    if (takeCdnCut(pathname)) {
      res.writeHead(200, {
        "content-type": contentType,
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
        "content-type": contentType,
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

  async function handleCdn(
    pathname: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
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
      // Honour CDN faults (403 / stall / mid-body cut) so per-token tests work.
      if (applyCdnFaults(pathname, req, res, PNG_1X1_BYTES)) return;
      res.writeHead(200, { "content-type": "image/png" });
      res.end(PNG_1X1_BYTES);
      return;
    }
    if (pathname.startsWith("/cdn/pdf/")) {
      // Recover the node id from the path (`/cdn/pdf/<encoded-id>.pdf`) so the
      // per-id PDF (and its stable width) is deterministic regardless of which
      // chunk requested it.
      const tail = pathname.slice("/cdn/pdf/".length).replace(/\.pdf$/, "");
      const id = decodeURIComponent(tail);
      // Corrupt fault: serve garbage with NO valid PDF header so the merge's
      // PDFDocument.load() throws for this part (pdf-lib's parser is lenient and
      // accepts a leading "%PDF", so the garbage must not start with one).
      if (takeCorruptPdf(pathname)) {
        res.writeHead(200, { "content-type": "application/pdf" });
        res.end(Buffer.from("not a pdf at all \x00\x01\x02\x03 garbage bytes"));
        return;
      }
      const payload = await pdfBytesFor(id);
      // Honour the shared CDN faults (403 / stall / mid-body cut) on PDF bytes.
      if (applyCdnFaults(pathname, req, res, payload, "application/pdf"))
        return;
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end(payload);
      return;
    }
    if (pathname.startsWith("/cdn/raw/png/")) {
      // No content-type, no extension — exercises magic-byte sniffing (phase 8).
      if (applyCdnFaults(pathname, req, res, PNG_1X1_BYTES)) return;
      res.writeHead(200);
      res.end(PNG_1X1_BYTES);
      return;
    }
    if (pathname.startsWith("/cdn/raw/jpg/")) {
      // JPEG bytes, no content-type — magic-byte sniffed to .jpg.
      if (applyCdnFaults(pathname, req, res, JPEG_STUB_BYTES)) return;
      res.writeHead(200);
      res.end(JPEG_STUB_BYTES);
      return;
    }
    if (pathname.startsWith("/cdn/raw/gif/")) {
      // GIF bytes, no content-type — magic-byte sniffed to .gif.
      if (applyCdnFaults(pathname, req, res, GIF_STUB_BYTES)) return;
      res.writeHead(200);
      res.end(GIF_STUB_BYTES);
      return;
    }
    if (pathname.startsWith("/cdn/raw/webp/")) {
      // WebP bytes, no content-type — magic-byte sniffed to .webp.
      if (applyCdnFaults(pathname, req, res, WEBP_STUB_BYTES)) return;
      res.writeHead(200);
      res.end(WEBP_STUB_BYTES);
      return;
    }
    if (pathname.startsWith("/cdn/raw/pdf/")) {
      res.writeHead(200);
      res.end(PDF_ONE_PAGE_BYTES);
      return;
    }
    if (pathname.startsWith("/cdn/raw/bin/")) {
      // No content-type, unknown magic bytes → sniff falls back to .bin.
      const binBytes = Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04, 0x05]);
      if (applyCdnFaults(pathname, req, res, binBytes)) return;
      res.writeHead(200);
      res.end(binBytes);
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

    // CDN routes do NOT require the Figma token. handleCdn is async (PDF bytes
    // are generated lazily); guard against an unhandled rejection.
    if (pathname.startsWith("/cdn/")) {
      handleCdn(pathname, req, res).catch(() => {
        if (!res.headersSent) {
          sendJson(res, 500, { status: 500, err: "cdn generation failed" });
        } else {
          res.destroy();
        }
      });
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
      // Serve IMAGE_FILL_REFS with a mix of URLs:
      //   ref-aaa → /cdn/png/ (has Content-Type: image/png)
      //   ref-bbb → /cdn/raw/png/ (no Content-Type — exercises magic-byte sniffing)
      // Additional refs beyond the first two also go to /cdn/raw/png/.
      const images: Record<string, string> = {};
      for (let i = 0; i < IMAGE_FILL_REFS.length; i++) {
        const ref = IMAGE_FILL_REFS[i] as string;
        if (i === 0) {
          images[ref] = `${cdnBaseUrl}/cdn/png/${ref}`;
        } else {
          images[ref] = `${cdnBaseUrl}/cdn/raw/png/${ref}`;
        }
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
    cdnFailTimes(token, status, n) {
      faults.cdnFailTimes.set(token, [status, n]);
    },
    cdnStallAfter(token, bytes) {
      faults.cdnStallAfter.set(token, bytes);
    },
    cdnCutMidBody(token) {
      faults.cdnCutMidBody.add(token);
    },
    corruptPdfOnce(token) {
      faults.corruptPdfOnce.add(token);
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
      faults.cdnFailTimes.clear();
      faults.cdnStallAfter.clear();
      faults.cdnCutMidBody.clear();
      faults.corruptPdfOnce.clear();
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
    cdnPdfUrl(id: string): string {
      return `${baseUrl}/cdn/pdf/${encodeURIComponent(id)}.pdf`;
    },
    cdnRawUrl(format: "png" | "jpg" | "gif" | "webp", name: string): string {
      return `${baseUrl}/cdn/raw/${format}/${encodeURIComponent(name)}`;
    },
    cdnBinUrl(name: string): string {
      return `${baseUrl}/cdn/raw/bin/${encodeURIComponent(name)}`;
    },
    pdfWidthFor(id: string): number {
      return 200 + stablePdfIndex(id);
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
