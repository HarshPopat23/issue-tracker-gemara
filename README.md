# Gemara Issue Check

An independent community tool by [Harsh Popat](https://github.com/HarshPopat23/issue-tracker-gemara) to search related issues and pull requests across [`gemaraproj`](https://github.com/gemaraproj) before opening a new one.

> **Disclaimer:** This is an independent community project, not an official Gemara service. It performs lexical similarity ranking over GitHub search results; it can miss duplicates and cannot decide whether a change is appropriate.

## Features

- **Read-only browser client:** Static HTML, CSS, and vanilla ES modules that query GitHub’s public REST API directly from your browser. No backend, database, analytics, or AI service.
- **Repository discovery:** Paginates public repositories under `gemaraproj`, defaults to `gemaraproj/gemara`, includes archived and PR-only repositories (labeled), and falls back to a bundled snapshot (`data/repositories.json`) if live discovery fails.
- **Flexible inputs:** Search by natural-language title/description, `#number`, `gemaraproj/repo#number`, or a `github.com/gemaraproj/...` issue/PR URL. Bare numbers in organization-wide mode prompt for disambiguation instead of guessing.
- **Gemara-aware tokenization & lexical ranking:** Preserves Gemara and schema terms (`CUE`, `YAML`, `JSON`, `OpenAPI`, `cue2openapi`, `OCI`, `$ref`, `$id`, `#AssessmentLog`, `#EvaluationLog`, `#AuditLog`, `#EvidenceMapping`, `GuidanceCatalog`, `ControlCatalog`, `Policy`, `assessment-plans`, `evaluation-methods`, `parameter-values`, `reference-id`, `entry-id`, `valid-from`, `valid-until`, `executor`, `applicability`, `digest`, `retention`, `effective`) and ranks candidates with weighted cosine similarity (title terms weighted 3×, body terms 1×).
- **Safe request lifecycle:** Bounded budget of at most 3 search requests per submission, `AbortController` + operation-ID guard against stale responses, in-memory TTL cache, and explicit handling of rate limits (403/429), `Retry-After`, `X-RateLimit-Reset`, and `incomplete_results`.
- **Memory-only optional token:** Anonymous access works by default. An optional fine-grained read-only token can be entered in-memory for the current tab session and is never stored in `localStorage` or `sessionStorage`.

## Local Setup (Windows PowerShell)

```powershell
Set-Location D:\20+pro\issue-tracker\issue-tracker-gemara\issue-tracker-gemara
npm install
npm run serve
```

Then open `http://127.0.0.1:4173/`.

## Tests & Verification

```powershell
# Syntax checks
npm run check

# Pure logic & mocked API unit tests (Node built-in test runner)
npm run test:unit

# Browser integration tests (Playwright with mocked GitHub API)
npm run test:e2e

# Full test suite
npm test
```

## Refreshing the Fallback Repository Snapshot

```powershell
node scripts/update-repositories.mjs
```

This paginates `https://api.github.com/orgs/gemaraproj/repos?type=public&per_page=100` and writes `data/repositories.json` with a UTC timestamp and actual repository count.

## Deploying to Vercel

This repository is ready for static hosting on Vercel (`vercel.json` configures security headers and CSP):

1. Import `HarshPopat23/issue-tracker-gemara` in Vercel (or run `vercel` CLI).
2. Framework Preset: **Other** (no build command required, output directory `.`).
3. Do **not** configure any shared GitHub token in Vercel environment variables.

## Known Limitations

- GitHub search is lexical, not semantic, and anonymous search is subject to GitHub’s public rate limits.
- Search queries are bounded to 3 requests per check and up to 30 items per query, so results are not exhaustive.
- In-memory search results are cached for 5 minutes per scope, filter combination, and auth mode.
