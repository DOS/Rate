# Product Owner config: DOS/Rate

Values for the cc-po plugin's `product-owner` and `task-claim` skills in
this repository (used by the Qwen Code PO and the Antigravity PO; the Claude
Code PO runs Rate's own `.claude/skills/product-owner` skill). `AGENTS.md`
and the documents it routes to win over the plugin wherever they differ.
Check this file with the plugin's `check-config.mjs`.

This file lives at `docs/product-owner-config.md` (lower-case `docs`), the
one path cc-po reads, although Rate's documentation folder is `Docs/`. On a
case-sensitive checkout (Linux, CI) it is a separate `docs/` folder holding
only this file; on macOS it shows up inside `Docs/`. Keep it at this path and
put nothing else under `docs/`. On macOS, `git add` of a new file at this path
can record it under `Docs/` (the existing casing), where cc-po does not find it:
stage a re-created file with `git -c core.ignorecase=false add docs/product-owner-config.md`
and check `git ls-files` shows `docs/`.

This config covers Rate Core (DOS/Rate). Rate Services issues
(DOS/Rate-Services) follow "Rate Services differences" in
`.claude/skills/product-owner/SKILL.md`: no `dev` branch, no `task-claim`
check, PRs into `main`.

The PO's own state file follows `AGENTS.md` section 6, which keeps each
runtime's state outside the repository: `po-state.claude.md` or
`po-state.qwen.md` in that PO's own notes folder, and
`dos-rate-core-antigravity-po-checkin.md` (under `~/.claude/po-state/`) for
the Antigravity PO.

## Owner and reporting

- owner_name: JOY
- owner_profile: the owner of DOS/Rate; decides product and risk, not code.
  Bring JOY material decisions in plain words, one at a time. A document JOY
  reads to decide (proposal, plan, report, audit) is a self-contained
  dark-theme HTML file in the repository, in Vietnamese (`AGENTS.md` 0.3).
- report_language: Vietnamese (full diacritics, technical terms in English)

## Board

- project_url: https://github.com/orgs/DOS/projects/9
- project_owner: DOS
- project_number: 9
- project_id: PVT_kwDOA388Vc4Bm5Ml
- product_line_field: none
- priority_field: none
- bot_owned_fields: none
- issue_notes: every issue the PO creates or hands out is on Project #9 with
  Size set, plus an `area:*` label where one fits;
  `node scripts/ops/board.mjs` sets Status and
  Agent ("Board fields" in `.claude/skills/product-owner/SKILL.md`)

## Lines

Rate tags no line: the line is the repository, and "Lines and names" in
`.claude/skills/product-owner/SKILL.md` forbids a Product Line field and
`line:*` labels. The label below exists only because the plugin's Lines table
needs one; do not create it, add it to issues or PRs, or filter on it. Every
open DOS/Rate issue belongs to Rate Core: triage reads them from the issue
side as "Triage" in that skill says.

| Line      | Label            | Product Line option id | PO session                |
| --------- | ---------------- | ---------------------- | ------------------------- |
| Rate Core | `line:rate-core` | none                   | `Rate Core Product Owner` |

## Rule documents

- agent_instructions: `AGENTS.md`
- tracking_doc: `AGENTS.md` section 1 and section 6, and "Claims" in
  `.claude/skills/product-owner/SKILL.md`
- review_rules: `AGENTS.md` section 5
- roadmap_sources: `Docs/Resources/ROADMAP.md`
- decision_log: none

## Branches, environments and gates

- integration_branch: dev
- integration_merge: squash
- default_branch: dev
- production_branch: main
- production_merge: merge commit
- production_effect: Vercel's Git integration builds `main` as the rate.vn
  Production deployment and assigns the domain when the build is ready
  (`Docs/Resources/RELEASE.md`); no GitHub workflow deploys and no database
  migration runs (schema changes ship from `DOS/DOS.Me` via the `#3084`/`#3083`
  Self-Serve PR Gatekeeper workflow below; `DOS.Me Product Owner` is the sole
  merger and `dev -> main` promoter). The release step after it
  is `node scripts/ops/verify-live.mjs --wait 900`.
- test_environment: Vercel builds `dev` as a Preview deployment; check it there
  before a promotion (`Docs/Resources/RELEASE.md`). Previews have no database
  env.
- promotion_notes: `Docs/Resources/RELEASE.md`; promotions are batched at
  checkpoints without per-release owner approval (`AGENTS.md` 0.2) and need no
  `main` -> `dev` back-merge (`promote.mjs` merges `dev` -> `main` with
  `--merge`). Run `node scripts/ops/promote.mjs` (Antigravity PO passes
  `--claimant antigravity:<conversation id>`), then
  `node scripts/ops/verify-live.mjs --wait 900`. `promote.mjs` accepts
  `claude:` or `antigravity:` claimants (Claude Code PO normally, or
  Antigravity PO on Claude quota failover / JOY assignment; Qwen remains
  blocked).

## Checks and review

- required_checks: `Typecheck & Build Monorepo`, `E2E (Playwright)`,
  `Secret scan (gitleaks)` and `task-claim` (GitHub Actions, app id 15368),
  from rulesets `dev-main-light` and `dev-task-claim` (`AGENTS.md` sections 1
  and 5)
- claim_gate: the required `task-claim` check (`.github/workflows/task-claim.yml`,
  ruleset `dev-task-claim`), re-run by
  `.github/workflows/task-claim-revalidate.yml`
- local_reviews: under `D-041` (updated 2026-12-16) and `CC-PO v2.28.0`:
  pass scoped local checks cleanly first (no push-and-pray), then launch
  `claude-review` concurrently in parallel with the fresh-context subagent
  review (never sequential): normal/`standard` PRs run
  `claude-review --base origin/dev` (Sonnet) + fresh-context subagent (skip
  `codex review`); high-risk/`critical`/protected-path PRs (security, auth,
  permissions, money/billing/pricing/scoring/ledger, DB schema/migrations,
  CI/deploy/release config, mandatory rules, and production/security/billing/
  release design specs/ADRs/runbooks) run
  `claude-review --critical --base origin/dev` (Opus) +
  `codex review -c model_reasoning_effort=high --base origin/dev`
  (`gpt-6.3-astra`) + fresh-context subagent in parallel; ultra-sensitive core
  auth/RLS/billing/money/release changes use `-c model_reasoning_effort=xhigh`
  (single pre-PR pass; skip post-PR re-runs unless high-risk scope changes
  materially; on quota exhaustion disclose once and fall back immediately
  without loop-retrying; after green CI with 0 P0/P1, freeze P2/P3 nit pushes).
- promotion_reviews: `claude-review --critical --base origin/main` (Opus) +
  `codex review -c model_reasoning_effort=xhigh --base origin/main`
  (`gpt-6.3-astra`) run concurrently in parallel with the fresh-context
  subagent review (single pre-PR pass; quota exhaustion discloses once and
  falls back to fresh-context subagent review without loop-retrying).
- agent_model: sonnet (Antigravity: inherit on Orchestrator (Neon), Orchestrator (Carbon), Gemini 4 Neon, or Gemini 4 Carbon)
- subagent_effort: high (for in-process subagents; local `codex review` runs at `-c model_reasoning_effort=high` for critical PRs and `xhigh` for promotions/ultra-sensitive changes on `gpt-6.3-astra` per D-041)

## Claim lock and parallel POs

- claim_command: `node scripts/ops/board.mjs <n> --status <status> --agent <nick> --claimant <claimant>`;
  add `--repo DOS/Rate-Services` for a Rate Services issue, run from the
  DOS/Rate checkout. Never set `RATE_CLAIMANT` in a shell profile or an
  environment other sessions (sub-sessions included) inherit.
- pr_issue_keyword: Closes
- po_labels: claude: po:claude, qwen: po:qwen, antigravity: po:antigravity
- promotion_po: claude (or antigravity on Claude quota failover / JOY assignment)

## Sessions

- gatekeeper_model: haiku
- gatekeeper_heartbeat_active_minutes: 180
- gatekeeper_heartbeat_idle_minutes: 720
- po_context_compact_tokens: 120000

## Shared database migrations (DOS/DOS.Me)

Cross-repo `rate.*` schema changes targeting shared Supabase (`gulptwduchsjcsbndmua`) follow the codified `DOS/DOS.Me` Self-Serve PR Gatekeeper workflow (`AGENTS.md` section 0.1, validated live in `DOS/DOS.Me#3100`):

1. `rate.*` schema migrations (`DOS/DOS.Me#3084`): product-scoped `rate.*` migration PRs may be authored and opened directly into `DOS/DOS.Me` `dev` (after owner cross-repo approval) with a claimed tracking issue in `DOS/DOS.Me`, a strictly monotonic migration timestamp (`> origin/dev` max in `DOS/DOS.Me/supabase/migrations/`), D-041 pre-PR critical review, and green `Protect dev` CI plus `dos[bot]` review.
2. Zero shared workflow edits (`DOS/DOS.Me#3083`): include `-- replay-migration: <filename>.sql` in `supabase/tests/database/<name>.test.sql`; `scripts/ci/replay-autodiscovery.mjs` automatically discovers the migration, pgTAP test, and Rate replay checks without editing shared workflows or manifests.
3. Mandatory gatekeeper merge boundary: external self-serve authors must never run `gh pr merge` or enable `--auto` on `DOS/DOS.Me` PRs; `DOS.Me Product Owner` is the sole DB & Security Gatekeeper and merger via SHA-bound `PO acceptance`. Production promotions (`dev -> main`) on `DOS/DOS.Me` stay exclusively with `DOS.Me Product Owner`.
