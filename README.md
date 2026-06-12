# figma-exporter

Bulk-export a Figma account, mirroring Team → Project → File. For each file it
downloads: a true `.fig` binary (re-importable into Figma via drag-and-drop), a
merged PDF (frames as pages), a thumbnail, `document.json`, `meta.json`, and all
image-fill assets. Exports are resumable; an optional `--zip` bundles the result
into a single archive.

## Quick start

**Requirements:** Node ≥ 22.12, pnpm. macOS is the primary target. Chrome or
Edge must be installed for `.fig` downloads.

```bash
pnpm i && pnpm build && pnpm link --global
```

First run — interactive wizard:

```bash
figma-exporter
```

The wizard walks you through token entry, team onboarding, file selection, output
directory, `.fig` opt-in, and zip opt-in in one session.

## Personal access token

Create a PAT at **figma.com → Settings → Security → Personal access tokens**.

Required scopes (all read-only):

- File content (read)
- File metadata (read)
- Projects (read)
- Current user (read)

The token is stored at `~/.config/figma-exporter/config.json` (mode 0600).
`FIGMA_TOKEN` in the environment takes precedence over the saved token.

```bash
figma-exporter login       # validate and save a token interactively
figma-exporter logout      # remove saved token + browser session
```

## Finding your team URL

Figma's API provides no "list my teams" endpoint, so teams must be added
manually. In the Figma sidebar, click a team name and copy the URL from your
browser — it looks like:

```
https://www.figma.com/files/team/123456789/Team-Name
```

A raw numeric team id (`123456789`) also works.

**Drafts limitation:** Drafts are not a team and cannot be discovered. Use
`--file <url|key>` to export individual draft files directly.

## The .fig story

Figma's REST API cannot export `.fig` binaries. The only way to obtain the true
file is the web app's "Save local copy" action. This tool automates that action
using a real browser session (system Chrome/Edge via Playwright), invoking the
quick-actions launcher (`Cmd/Ctrl+/`) to trigger the download.

**One-time browser login:**

```bash
figma-exporter login --browser
```

This opens a headed browser window. Sign in to figma.com once; the session is
saved to `~/.config/figma-exporter/figma-session.json` (mode 0600) and reused
for all subsequent `.fig` downloads.

**Caveats:**

- Not officially supported by Figma — this is your own account, your own files.
- The automation may break if Figma changes its web UI. The fix lives in
  `src/fig/figma-ui.ts`.
- The browser locale must be English (`en-US`). The quick-actions query is
  `"save local copy"` and is matched against the live UI.
- Headless mode uses SwiftShader (software WebGL). If the canvas never loads
  headless, try `--headed`.
- The interactive wizard defaults to enabling `.fig`; the `--fig` CLI flag
  defaults to off.

## Usage

### Wizard (interactive)

```bash
figma-exporter
```

Steps: intro → token → team onboarding (if no teams configured) → discovery →
scope picker (all files, or per-project/per-file selection) → output directory →
`.fig` opt-in (with inline browser-login offer) → zip opt-in.

### Unattended examples

```bash
# Export every file of a team, accept all defaults:
figma-exporter --yes --team https://www.figma.com/files/team/123/Acme

# One team, skip PDFs, bundle the result:
figma-exporter --yes --team 123456789 --no-pdf --zip --out ./acme

# A single file by URL, including its true .fig binary:
figma-exporter login --browser         # one-time
figma-exporter --yes --file https://www.figma.com/design/ABC123/Home --fig
```

### Flag reference

| Flag | Default | Description |
|------|---------|-------------|
| `--all` | — | Export every discoverable file without prompting |
| `--team <ref...>` | — | Team URL or id (repeatable); overrides saved teams |
| `--file <ref...>` | — | File URL or key (repeatable) |
| `--out <dir>` | `./figma-export` | Output directory |
| `--no-pdf` | — | Skip PDF export |
| `--no-assets` | — | Skip image-asset export |
| `--force` | — | Re-export everything, ignoring the manifest |
| `--concurrency <n>` | `2` | Files exported in parallel (1–8) |
| `--rpm <n>` | `10` | Figma API requests per minute (5–30) |
| `--yes` | — | Non-interactive: accept defaults, export all |
| `--pdf-merge-cap <mb>` | `400` | Max summed PDF part size before keeping parts (≥ 50 MB) |
| `--fig` | off | Download true `.fig` binary via browser automation |
| `--headed` | — | Show the browser window during `.fig` automation |
| `--fig-timeout <s>` | `120` | Per-file editor-load + download wait (30–600 s) |
| `--zip` | — | Bundle finished export into a sibling `<out>.zip` |

### Exit codes

| Code | Meaning |
|------|---------|
| 0 | Success |
| 1 | Some files failed (see `errors.log`) |
| 2 | Usage / config error |
| 3 | Auth error (no or invalid token) |
| 130 | Interrupted (Ctrl-C) |

## Resume and the manifest

Each export writes `<out>/manifest.json`. On a rerun:

- Every artifact is checked for freshness: does the manifest record a successful
  export for this file's `lastModified` timestamp, and does the artifact file
  still exist on disk?
- Fresh artifacts are skipped. The pre-run log line `N of M unchanged — skipping
  (use --force)` tells you how many.
- `--force` re-exports everything regardless.
- If a file is renamed in Figma, the manifest detects the directory change and
  renames the local directory to match.
- Per-run errors are appended to `<out>/errors.log`.

The manifest is written atomically (temp file + rename). A corrupt manifest is
quarantined as `manifest.json.corrupt-<epoch>` and a fresh one is started.

## Rate limits

Figma enforces rate limits that vary by account tier (roughly 10–20 req/min for
most plans; undocumented). The default `--rpm 10` is conservative. The limiter
halves the effective rate after a 429 response.

The estimate line printed before export (`~N min`) is derived from the remaining
file count × API calls per file ÷ RPM, plus `~75 s/file` of serial browser work
when `--fig` is enabled. It is a rough upper bound.

## Output layout

```
./figma-export/
  manifest.json
  errors.log              (only when failures occurred)
  Team Name/
    Project Name/
      <key8>/             (first 8 chars of the file key)
        FileName.fig
        FileName.pdf
        thumbnail.png
        document.json
        meta.json
        assets/
          images/
            <hash>.<ext>
            ...
```

## Troubleshooting

**429 rate-limit errors** — lower `--rpm` (minimum 5). If you see frequent 429s,
try `--rpm 5`.

**`.fig` download times out** — two possible causes:
1. The file's Figma organization has disabled "Save local copy" via an admin
   export policy. This tool cannot bypass org-level restrictions.
2. The file is large and needs more time. Raise the limit: `--fig-timeout 240`.
Use `--headed` to watch the browser and distinguish the two cases.

**Canvas never loads headless** — some environments fail to initialize WebGL
without a display. Run with `--headed`.

**Session expired** — run `figma-exporter login --browser` to capture a fresh
session.

**Invalid token (exit 3)** — run `figma-exporter login` to re-enter and validate
the token.

**Zip is missing some artifacts** — the zip is built from the manifest allowlist.
If an artifact step failed, it won't be in the manifest and won't be in the zip.
Check `errors.log`.

## Known limitations

- Teams must be pasted manually; there is no auto-discovery of all teams on the
  account.
- Drafts are not accessible as a team; use `--file <url>` as a workaround.
- `.fig` automation is fragile: it depends on the Figma web UI staying stable and
  the account UI language being English.
- Figma rate-limit tiers are undocumented; actual limits vary by plan.
- An org export-block is indistinguishable from a slow `.fig` generation — both
  result in a download timeout.
- The tool is engineered for macOS / APFS. Non-APFS volumes are not tested.
- `SECTION` node type and canvas-fallback rendering are pending live verification
  with representative files.

## Development

```bash
pnpm dev         # run from source (tsx)
pnpm test        # Vitest unit + e2e suite (mock-server based, no network)
pnpm typecheck   # tsc --noEmit
pnpm lint        # Biome check
pnpm verify      # typecheck + lint + test + build
```

The test suite runs entirely against a local mock Figma server (`tests/mock-figma/`)
and requires no real credentials or network access.

**Live `.fig` smoke test** (requires a real browser session and a valid file):

```bash
pnpm tsx scripts/smoke-fig.ts <fileKeyOrUrl> [--headed]
```

This downloads a single `.fig` to a temp directory, asserts the size and leading
magic bytes, and exits 0 on success. Two container formats are expected and verified:
`fig-kiwi` (legacy Kiwi schema) and `PK\x03\x04` ZIP archive (current — live-verified 2026-06-11).

## V2 live smoke

After a real export, run the assertion harness to verify output integrity against
your actual Figma account data. Three-command workflow:

```bash
# 1. One-time browser sign-in (saves session for .fig downloads):
figma-exporter login --browser

# 2. Real export — team URL, .fig enabled, bundled into a zip:
figma-exporter --team https://www.figma.com/files/team/123456789/Team-Name \
  --fig --zip --out /tmp/figex-live

# 3. Assert the exported directory and zip:
pnpm exec tsx scripts/smoke-live.ts /tmp/figex-live --zip /tmp/figex-live.zip
```

The harness prints a `✔/✘` checklist covering: manifest structure, every recorded
artifact path on disk, `document.json` parse + `.document.children`, `meta.json` +
thumbnail magic bytes, PDF page counts via `pdf-lib`, `.fig` size + first-8-bytes
hex dump (fig-kiwi confirmation), image asset magic-byte/extension matching,
`errors.log` redaction sanity, and zip integrity via `unzip -t`.

Exit 0 = all checks passed. Exit 1 = one or more checks failed.

**Confirm idempotency** — rerun the export and verify the skip message:

```bash
figma-exporter --team https://www.figma.com/files/team/123456789/Team-Name \
  --fig --zip --out /tmp/figex-live
# expect: "N of N unchanged — skipping (use --force)"
```
