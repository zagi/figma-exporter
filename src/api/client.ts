import { apiBaseUrl } from "../config/token.js";
import {
  ApiError,
  AuthError,
  isAbortError,
  isTimeoutError,
} from "../util/errors.js";
import { redactor } from "../util/log.js";
import { createLimiter, type Limiter } from "./limiter.js";
import {
  backoffDelay,
  isRetryableError,
  isRetryableStatus,
  MAX_ATTEMPTS,
  sleep,
} from "./retry.js";
import type {
  GetFileMetaResponse,
  GetFileResponse,
  GetImageFillsResponse,
  GetMeResponse,
  GetProjectFilesResponse,
  GetTeamProjectsResponse,
} from "./types.js";

export interface FigmaApi {
  getMe(): Promise<GetMeResponse>;
  getTeamProjects(teamId: string): Promise<GetTeamProjectsResponse>;
  getProjectFiles(projectId: string): Promise<GetProjectFilesResponse>;
  /**
   * Headers-validated 200 `Response`. The body is deliberately NOT consumed —
   * the caller streams it straight to `document.json` (phase 5). Body/inactivity
   * timeouts are handled by the download util in phase 5; only the 30s headers
   * timeout applies here.
   */
  getFileResponse(key: string): Promise<Response>;
  /** Shallow file tree via `?depth=2` (pages + top-level frames only). */
  getFileShallow(key: string): Promise<GetFileResponse>;
  getFileMeta(key: string): Promise<GetFileMetaResponse>;
  renderImages(
    key: string,
    ids: string[],
    opts: { format: "pdf" | "png"; scale?: number },
  ): Promise<Record<string, string | null>>;
  getImageFills(key: string): Promise<GetImageFillsResponse>;
}

export interface CreateApiOptions {
  token: string;
  baseUrl?: string;
  limiter?: Limiter;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  /**
   * Override the per-attempt headers (time-to-first-byte) timeout, in ms.
   * Production never sets this — it exists so the timeout-firing path is unit
   * testable with a small window (mirrors `inactivityMs` on `downloadToFile`).
   */
  headersTimeoutMs?: number;
}

/**
 * Per-endpoint headers (time-to-first-byte) timeout in milliseconds.
 *
 * These are the MAXIMUM times we wait for the server to send its first byte
 * (not the full body — that lives in `util/download.ts`). The values reflect
 * how long Figma's API can take to *start* a response for each endpoint class:
 *
 *  - /v1/images/:key (render)          → 300 s  — Figma renders PDFs/PNGs server-side;
 *                                                   large files can take several minutes.
 *  - /v1/files/:key (full JSON)        → 120 s  — Large files take >30 s to serialise.
 *  - /v1/files/:key?depth=2 (shallow)  → 120 s  — Same endpoint, shallower parse.
 *  - /v1/files/:key/meta               → 120 s  — Metadata can still be slow on large files.
 *  - /v1/files/:key/images (fills)     →  60 s  — Image-fill URL resolution.
 *  - everything else (me/teams/…)      →  30 s  — Lightweight metadata endpoints.
 *
 * Matched in `headersTimeoutFor`. The `CreateApiOptions.headersTimeoutMs`
 * override keeps ALL existing tests working without change (test seam).
 */
const RENDER_HEADERS_TIMEOUT_MS = 300_000;
const FILE_HEADERS_TIMEOUT_MS = 120_000;
const FILLS_HEADERS_TIMEOUT_MS = 60_000;
const DEFAULT_HEADERS_TIMEOUT_MS = 30_000;

/**
 * Return the appropriate headers (time-to-first-byte) timeout in milliseconds
 * for the given request path, based on how long Figma's server-side processing
 * can take for each endpoint class. Query strings are ignored.
 *
 * Mirrors the matching approach used by `scopeForPath` (strip `?`, prefix/regex).
 * Exported for unit tests.
 */
export function headersTimeoutFor(path: string): number {
  // Strip any query string before matching.
  const p = path.split("?", 1)[0] ?? path;
  // Render endpoint — can take several minutes for large PDFs.
  if (/^\/v1\/images\/[^/]+$/.test(p)) return RENDER_HEADERS_TIMEOUT_MS;
  // Image-fills endpoint — slower than metadata, faster than render.
  if (/^\/v1\/files\/[^/]+\/images$/.test(p)) return FILLS_HEADERS_TIMEOUT_MS;
  // Full file JSON (bare key), shallow (?depth=2 stripped), and /meta — all slow.
  if (/^\/v1\/files\/[^/]+(\/meta)?$/.test(p)) return FILE_HEADERS_TIMEOUT_MS;
  // Lightweight endpoints: /v1/me, /v1/teams/…, /v1/projects/…
  return DEFAULT_HEADERS_TIMEOUT_MS;
}

/** Max times a single request may be re-queued after a 429 before giving up. */
const MAX_429_REQUEUES = 5;
/** Fallback Retry-After when the header is missing/unparseable. */
const DEFAULT_RETRY_AFTER_MS = 60_000;
/** Bytes of a bad body to surface (redacted) in an F22 ApiError. */
const BODY_SNIPPET_LEN = 200;

// renderImages chunking limits.
const MAX_IDS_PER_CHUNK = 50;
const MAX_JOINED_IDS_CHARS = 6000;
/** Wait before the single retry of a chunk that returned `{err: ...}`. */
const ERR_CHUNK_RETRY_MS = 5000;

/**
 * Internal sentinel: a 200 arrived on a JSON endpoint but the content-type was
 * not JSON. Retried at most once (per spec), then converted to an ApiError that
 * includes the first redacted bytes of the offending body.
 */
class NonJsonResponseError extends Error {
  constructor(readonly snippet: string) {
    super("non-JSON response");
    this.name = "NonJsonResponseError";
  }
}

/**
 * Internal control-flow signal: re-queue this attempt because of a 429. Carries
 * the parsed Retry-After so the loop can re-pump the limiter.
 */
class RequeueSignal {
  constructor(readonly retryAfterMs: number) {}
}

/**
 * Map a request path to the Figma PAT scope that guards it, per the
 * `@figma/rest-api-spec` OpenAPI `security` blocks (x-figma-scopes):
 *   - GET /v1/me                        → current_user:read
 *   - GET /v1/teams/:id/projects        → projects:read
 *   - GET /v1/projects/:id/files        → projects:read
 *   - GET /v1/files/:key/meta           → file_metadata:read
 *   - GET /v1/files/:key                → file_content:read
 *   - GET /v1/files/:key/images         → file_content:read
 *   - GET /v1/images/:key               → file_content:read
 *
 * Used only to enrich a 403 message so the user knows which scope to enable.
 * Matched on the leading path (the query string is irrelevant) and ordered so
 * the more specific `/meta` and `/images` sub-paths win before the bare file
 * route. Returns `null` for an unrecognized path (message stays generic).
 */
export function scopeForPath(path: string): string | null {
  // Strip any query string before matching.
  const p = path.split("?", 1)[0] ?? path;
  if (p === "/v1/me") return "current_user:read";
  if (/^\/v1\/teams\/[^/]+\/projects$/.test(p)) return "projects:read";
  if (/^\/v1\/projects\/[^/]+\/files$/.test(p)) return "projects:read";
  if (/^\/v1\/files\/[^/]+\/meta$/.test(p)) return "file_metadata:read";
  // /v1/files/:key/images (image fills) and /v1/images/:key (render) and the
  // bare /v1/files/:key (file JSON) all require file_content:read.
  if (/^\/v1\/files\/[^/]+(\/images)?$/.test(p)) return "file_content:read";
  if (/^\/v1\/images\/[^/]+$/.test(p)) return "file_content:read";
  return null;
}

/** Parse a Retry-After header: integer seconds OR HTTP-date. Fallback 60s. */
export function parseRetryAfterMs(
  value: string | null,
  now: number = Date.now(),
): number {
  if (value === null) return DEFAULT_RETRY_AFTER_MS;
  const trimmed = value.trim();
  if (trimmed === "") return DEFAULT_RETRY_AFTER_MS;

  // Integer seconds.
  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed) * 1000;
  }

  // HTTP-date.
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, dateMs - now);
  }

  return DEFAULT_RETRY_AFTER_MS;
}

export function createApi(opts: CreateApiOptions): FigmaApi {
  const token = opts.token;
  const baseUrl = opts.baseUrl ?? apiBaseUrl();
  const limiter = opts.limiter ?? createLimiter({});
  const callerSignal = opts.signal;
  const doFetch = opts.fetchImpl ?? fetch;
  // headersTimeoutMs override (test seam): when set, ALL endpoints use this
  // fixed value. When absent, `attempt` calls `headersTimeoutFor(path)` so
  // each endpoint class gets its own budget (renders → 300s, etc.).
  const headersTimeoutOverride = opts.headersTimeoutMs;

  // Make sure the token can never leak through a thrown message.
  redactor.add(token);

  /** Build an ApiError whose message is always redacted, never includes headers. */
  function apiError(
    message: string,
    status: number,
    retryAfterMs?: number,
  ): ApiError {
    return new ApiError(redactor.redact(message), status, retryAfterMs);
  }

  /**
   * Perform a single fetch attempt against `path` (already query-encoded).
   *
   * Returns the raw 200 `Response` on success. Throws:
   *  - AuthError for 401/403 (no retry),
   *  - ApiError for 404 (no retry) and non-retryable 4xx,
   *  - RequeueSignal for 429 (caller re-queues, up to a cap),
   *  - NonJsonResponseError when `expectJson` and content-type is not JSON,
   *  - a 5xx-derived ApiError / network error / TimeoutError for retryable paths.
   */
  async function attempt(path: string, expectJson: boolean): Promise<Response> {
    await limiter.acquire(callerSignal);

    const timeoutMs = headersTimeoutOverride ?? headersTimeoutFor(path);
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = callerSignal
      ? AbortSignal.any([callerSignal, timeoutSignal])
      : timeoutSignal;

    const res = await doFetch(`${baseUrl}${path}`, {
      headers: { "X-Figma-Token": token },
      signal,
    });

    const status = res.status;

    if (status === 200) {
      if (expectJson) {
        const contentType = res.headers.get("content-type") ?? "";
        if (!contentType.includes("application/json")) {
          // Read at most ~8 KB from the body for diagnostics (avoids buffering
          // an unbounded HTML error page). Cancel the reader once we hit the
          // cap so the underlying socket is released promptly.
          let snippet = "";
          try {
            const reader = res.body?.getReader();
            if (reader) {
              const MAX_BYTES = 8192;
              const chunks: Uint8Array[] = [];
              let total = 0;
              let done = false;
              while (!done && total < MAX_BYTES) {
                const result = await reader.read();
                if (result.done) {
                  done = true;
                } else {
                  chunks.push(result.value);
                  total += result.value.byteLength;
                }
              }
              await reader.cancel();
              const buf = Buffer.concat(chunks).subarray(0, MAX_BYTES);
              snippet = new TextDecoder().decode(buf);
            }
          } catch {
            snippet = "";
          }
          throw new NonJsonResponseError(snippet.slice(0, BODY_SNIPPET_LEN));
        }
      }
      return res;
    }

    if (status === 401) {
      throw new AuthError(
        redactor.redact(
          "Figma API rejected token (401) — it may have expired; run `figma-exporter login` to set a fresh one",
        ),
      );
    }
    if (status === 403) {
      const scope = scopeForPath(path);
      const scopeHint = scope
        ? ` — this endpoint requires the "${scope}" scope; the token may be valid but missing that scope, or lack access to this resource`
        : " — the token may be valid but lack the required scope (PAT scope) or access for this resource";
      throw new AuthError(
        redactor.redact(`Figma API returned 403 Forbidden${scopeHint}`),
      );
    }
    if (status === 404) {
      throw apiError(`Figma API returned 404 Not Found for ${path}`, 404);
    }
    if (status === 429) {
      const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"));
      throw new RequeueSignal(retryAfterMs);
    }
    if (isRetryableStatus(status)) {
      throw apiError(`Figma API returned ${status}`, status);
    }
    // Any other 4xx (e.g. 400, 414) — not retryable.
    throw apiError(`Figma API returned ${status} for ${path}`, status);
  }

  /**
   * Drive `attempt` through the retry + 429-requeue policy and return the raw
   * 200 `Response`. Used by every endpoint method.
   */
  async function requestCore(
    path: string,
    expectJson: boolean,
  ): Promise<Response> {
    let requeues = 0;
    let nonJsonRetries = 0;
    let lastError: unknown;

    for (let attemptNo = 0; attemptNo < MAX_ATTEMPTS; attemptNo++) {
      try {
        return await attempt(path, expectJson);
      } catch (err) {
        // 429 re-queue: re-pump the limiter and retry WITHOUT consuming an
        // attempt-budget slot (only the 429 cap applies).
        if (err instanceof RequeueSignal) {
          limiter.on429(err.retryAfterMs);
          requeues += 1;
          if (requeues > MAX_429_REQUEUES) {
            throw apiError(
              `Figma API returned 429 Too Many Requests (gave up after ${MAX_429_REQUEUES} retries) — lower --rpm and re-run`,
              429,
              err.retryAfterMs,
            );
          }
          // on429 stalled the limiter; the next acquire() will block until the
          // resume instant, so no explicit sleep is needed here.
          attemptNo -= 1; // do not count this against MAX_ATTEMPTS
          continue;
        }

        // Non-JSON 200: retry at most once, then F22 ApiError with body snippet.
        // Also converts here when no attempt budget remains, so the internal
        // sentinel never escapes via the loop's terminal throw.
        if (err instanceof NonJsonResponseError) {
          nonJsonRetries += 1;
          const outOfBudget = attemptNo >= MAX_ATTEMPTS - 1;
          if (nonJsonRetries > 1 || outOfBudget) {
            throw apiError(
              `Figma API returned 200 with a non-JSON body: ${err.snippet}`,
              200,
            );
          }
          lastError = err;
          continue;
        }

        // Caller cancellation: propagate immediately, without retrying.
        // Check callerSignal FIRST — if the caller aborted, the rejection reason
        // may be any error (e.g. a TypeError with a non-"AbortError" name), so
        // retryability classification must not run before we check this.
        // Important: AbortSignal.timeout() firing is NOT the caller signal — that
        // produces a TimeoutError which must stay on the retryable path below.
        if (callerSignal?.aborted) {
          throw callerSignal.reason instanceof Error
            ? callerSignal.reason
            : err;
        }
        // Non-caller abort (e.g. a per-attempt timeout signal independently
        // rejected): classify via the error name as before.
        if (isAbortError(err)) {
          throw err;
        }

        // Retryable network/timeout error or a 5xx ApiError.
        const retryableHttp =
          err instanceof ApiError && isRetryableStatus(err.status);
        if (isRetryableError(err) || retryableHttp) {
          lastError = err;
          if (attemptNo < MAX_ATTEMPTS - 1) {
            await sleep(backoffDelay(attemptNo), callerSignal);
            continue;
          }
          // All attempts exhausted. For a TimeoutError (headers timeout fired on
          // every attempt), augment the message so the user knows the cause and
          // that rerunning resumes automatically. Preserve the original error
          // name ("TimeoutError") so existing retry tests stay green.
          if (isTimeoutError(err) && err instanceof Error) {
            const augmented = new Error(
              redactor.redact(
                `${err.message} (the endpoint took too long — very large files can need several minutes; rerunning resumes automatically)`,
              ),
            );
            augmented.name = err.name;
            throw augmented;
          }
          throw err;
        }

        // Anything else (AuthError, 404, other 4xx) — not retryable.
        throw err;
      }
    }

    // Defensive: the loop above always throws an ApiError/AuthError on its final
    // iteration, so this is effectively unreachable — but never let an internal
    // sentinel escape if control somehow falls through.
    if (lastError instanceof NonJsonResponseError) {
      throw apiError(
        `Figma API returned 200 with a non-JSON body: ${lastError.snippet}`,
        200,
      );
    }
    throw lastError ?? apiError(`Figma API request failed for ${path}`, 0);
  }

  /** Fetch a JSON endpoint and parse the body. */
  async function getJson<T>(path: string): Promise<T> {
    const res = await requestCore(path, true);
    return (await res.json()) as T;
  }

  // -------------------------------------------------------------------------
  // renderImages helpers
  // -------------------------------------------------------------------------

  /** Build the images path for a set of ids. */
  function imagesPath(
    key: string,
    ids: string[],
    opts: { format: "pdf" | "png"; scale?: number },
  ): string {
    const params = new URLSearchParams();
    params.set("ids", ids.join(","));
    params.set("format", opts.format);
    if (opts.scale !== undefined) params.set("scale", String(opts.scale));
    return `/v1/images/${encodeURIComponent(key)}?${params.toString()}`;
  }

  /**
   * Split `ids` into chunks of at most MAX_IDS_PER_CHUNK ids whose
   * percent-encoded joined length (comma-separated, as it will appear in the
   * URL query string) does not exceed MAX_JOINED_IDS_CHARS.
   *
   * Raw id length is misleading: `:` encodes to `%3A` (3× the bytes), so a
   * 6000-char raw string can inflate to ~8012 encoded chars, breaching the
   * 8 KB URL limit. We measure encodeURIComponent(id).length (+1 per comma)
   * to stay safely under that limit.
   */
  function chunkIds(ids: string[]): string[][] {
    const chunks: string[][] = [];
    let current: string[] = [];
    let joinedEncodedLen = 0;

    for (const id of ids) {
      const encodedLen = encodeURIComponent(id).length;
      // +1 for the joining comma once `current` is non-empty.
      const addedLen = current.length === 0 ? encodedLen : encodedLen + 1;
      const wouldExceedChars =
        joinedEncodedLen + addedLen > MAX_JOINED_IDS_CHARS;
      const wouldExceedCount = current.length >= MAX_IDS_PER_CHUNK;

      if (current.length > 0 && (wouldExceedChars || wouldExceedCount)) {
        chunks.push(current);
        current = [];
        joinedEncodedLen = 0;
      }
      current.push(id);
      joinedEncodedLen += current.length === 1 ? encodedLen : encodedLen + 1;
    }
    if (current.length > 0) chunks.push(current);
    return chunks;
  }

  /**
   * Render a single chunk. On HTTP 400/414, BISECT recursively to isolate the
   * poison id(s): a singleton that 400s maps that id to null. All other ids in a
   * failing chunk are recovered on the smaller halves.
   */
  async function renderChunk(
    key: string,
    ids: string[],
    opts: { format: "pdf" | "png"; scale?: number },
  ): Promise<Record<string, string | null>> {
    let res: Response;
    try {
      res = await requestCore(imagesPath(key, ids, opts), true);
    } catch (err) {
      if (
        err instanceof ApiError &&
        (err.status === 400 || err.status === 414)
      ) {
        if (ids.length === 1) {
          const only = ids[0];
          return only === undefined ? {} : { [only]: null };
        }
        const mid = Math.floor(ids.length / 2);
        const left = await renderChunk(key, ids.slice(0, mid), opts);
        const right = await renderChunk(key, ids.slice(mid), opts);
        return { ...left, ...right };
      }
      throw err;
    }

    const parsed: unknown = await res.json();
    // Guard the envelope: if the parsed body is not an object containing
    // `images` or `err`, treat it as a transient error so it flows into the
    // existing retry-once-then-null path rather than silently dropping assets.
    // `ImagesEnvelope` widens `err` to string | null so the sentinel can carry a
    // message without a cast; the `GetImagesResponse` spec type has err: null.
    type ImagesEnvelope = {
      err: string | null;
      images: Record<string, string | null>;
    };
    const body: ImagesEnvelope =
      parsed !== null &&
      typeof parsed === "object" &&
      ("images" in parsed || "err" in parsed)
        ? (parsed as ImagesEnvelope)
        : { err: "malformed images response", images: {} };
    if (body.err) {
      // Transient render error: retry once after a pause, then null-out the chunk.
      await sleep(ERR_CHUNK_RETRY_MS, callerSignal);
      let retryRes: Response;
      try {
        retryRes = await requestCore(imagesPath(key, ids, opts), true);
      } catch (err) {
        if (
          err instanceof ApiError &&
          (err.status === 400 || err.status === 414)
        ) {
          // Bisect the retry path too rather than nulling a whole large chunk.
          if (ids.length === 1) {
            const only = ids[0];
            return only === undefined ? {} : { [only]: null };
          }
          const mid = Math.floor(ids.length / 2);
          const left = await renderChunk(key, ids.slice(0, mid), opts);
          const right = await renderChunk(key, ids.slice(mid), opts);
          return { ...left, ...right };
        }
        throw err;
      }
      const retryParsed: unknown = await retryRes.json();
      const retryBody: ImagesEnvelope =
        retryParsed !== null &&
        typeof retryParsed === "object" &&
        ("images" in retryParsed || "err" in retryParsed)
          ? (retryParsed as ImagesEnvelope)
          : { err: "malformed images response", images: {} };
      if (retryBody.err) {
        const nulled: Record<string, string | null> = {};
        for (const id of ids) nulled[id] = null;
        return nulled;
      }
      return { ...retryBody.images };
    }

    return { ...body.images };
  }

  return {
    getMe() {
      return getJson<GetMeResponse>("/v1/me");
    },
    getTeamProjects(teamId: string) {
      return getJson<GetTeamProjectsResponse>(
        `/v1/teams/${encodeURIComponent(teamId)}/projects`,
      );
    },
    getProjectFiles(projectId: string) {
      return getJson<GetProjectFilesResponse>(
        `/v1/projects/${encodeURIComponent(projectId)}/files`,
      );
    },
    getFileResponse(key: string) {
      // expectJson=false: do NOT touch the body; the caller streams it.
      return requestCore(`/v1/files/${encodeURIComponent(key)}`, false);
    },
    getFileShallow(key: string) {
      return getJson<GetFileResponse>(
        `/v1/files/${encodeURIComponent(key)}?depth=2`,
      );
    },
    getFileMeta(key: string) {
      return getJson<GetFileMetaResponse>(
        `/v1/files/${encodeURIComponent(key)}/meta`,
      );
    },
    async renderImages(
      key: string,
      ids: string[],
      opts: { format: "pdf" | "png"; scale?: number },
    ): Promise<Record<string, string | null>> {
      const result: Record<string, string | null> = {};
      if (ids.length === 0) return result;
      for (const chunk of chunkIds(ids)) {
        const map = await renderChunk(key, chunk, opts);
        Object.assign(result, map);
      }
      return result;
    },
    getImageFills(key: string) {
      return getJson<GetImageFillsResponse>(
        `/v1/files/${encodeURIComponent(key)}/images`,
      );
    },
  };
}
