# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) and all AI Coding Agents working in this repository.

> 📌 **SINGLE SOURCE OF TRUTH:** Read and strictly follow **[`AGENTS.md`](./AGENTS.md)** and **[`Docs/Resources/ROADMAP.md`](./Docs/Resources/ROADMAP.md)** before taking any action.
>
> **Product Owner sessions:** a session whose title contains "Product Owner", or one made PO of Rate Core or Rate Services by JOY, invokes the `product-owner` skill (`.claude/skills/product-owner/SKILL.md`) before any other action and again after a context reset or resume ([`AGENTS.md`](./AGENTS.md) section 6).
>
> ⭐ **RATINGS ARE ALWAYS STARS (hard rule, JOY 2026-12-01):** every rating shown to users (buyer, expert, lab, criteria, composite) is stars on a 5-star scale, never a bare number like `6.2` or `6.2/10`; 10-point numbers live only in stored data and the public API. See `AGENTS.md` section 0.8 and `Docs/Resources/design-system/README.md`.
>
> **Shared DB Self-Serve PR Gatekeeper (`DOS/DOS.Me#3084`, `#3083`):** Product-scoped `rate.*` migration PRs may be authored and opened directly into `DOS/DOS.Me` `dev` (with a claimed tracking issue in `DOS/DOS.Me`, strictly monotonic migration timestamp `> origin/dev` max, D-041 pre-PR critical review, `-- replay-migration: <filename>.sql` in `supabase/tests/database/<name>.test.sql` for `scripts/ci/replay-autodiscovery.mjs` with zero shared workflow edits, and green `Protect dev` CI + `dos[bot]` review). External self-serve authors must NEVER run `gh pr merge` or enable `--auto` on `DOS/DOS.Me` PRs; `DOS.Me Product Owner` is the sole DB & Security Gatekeeper and merger via SHA-bound `PO acceptance`, and sole `dev -> main` promoter (`AGENTS.md` section 0.1).
>
> All Ecosystem Hard Rules (Zero DDL on Shared Prod Supabase `gulptwduchsjcsbndmua`, GitHub Project #9 Multi-Agent Workflow, Open-Core 2-Repo Boundary between `DOS/Rate` and `DOS/Rate-Services`, and 100% Vietnamese communication with JOY without em-dashes) are canonically defined in **[`AGENTS.md`](./AGENTS.md)**.
