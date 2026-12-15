#!/usr/bin/env python3
"""Prepare, pack and validate the prebuilt Beta Preview of `dev` (DOS/Rate#4141).

Used only by .github/workflows/deploy-vercel-prebuilt.yml, in two stages:

  Stage 1 (no secrets, may run on dos-ci): `prepare` writes a synthetic
  .vercel/project.json and exports validated public build variables, then
  `vercel build` runs, then `pack` checks .vercel/output and archives it.

  Stage 2 (GitHub-hosted, Environment `vercel-beta`): `validate` unpacks the archive
  and checks it was built from this exact commit before `vercel deploy --prebuilt`.

Adapted from DOS/DOS.AI scripts/vercel_prebuilt.py (DOS/DOS.AI#10543). Needs
Python 3.12+ for tarfile's "data" extraction filter.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import re
import shutil
import sys
import tarfile
import tempfile
from pathlib import Path, PurePosixPath
from typing import Mapping, Sequence
from urllib.parse import urlparse

ORG_ID = "team_HGatbNEe3A74tYFu2H8ESoAj"
PROJECT_ID = "prj_Javfd5jyTpEyBqErAYZzTiv8akIW"
DEPLOY_REF = "refs/heads/dev"
SHA_RE = re.compile(r"[0-9a-f]{40}")
RUN_RE = re.compile(r"[0-9]{1,20}")

# vercel.json wins over these settings (it carries the guarded buildCommand and
# the install command); they only have to agree with it.
PROJECT_JSON = {
    "orgId": ORG_ID,
    "projectId": PROJECT_ID,
    "settings": {
        "framework": "nextjs",
        "rootDirectory": None,
        "installCommand": ":",
        "buildCommand": None,
        "outputDirectory": "apps/web/.next",
        "nodeVersion": "22.x",
    },
}

PUBLIC_KEY_RE = re.compile(r"NEXT_PUBLIC_[A-Z0-9_]+")
# Public build variables without the NEXT_PUBLIC_ prefix.
EXTRA_PUBLIC_KEYS = frozenset({"APP_PUBLIC_URL"})

PRODUCTION_SUPABASE_HOST = "gulptwduchsjcsbndmua.supabase.co"
DEFAULT_PUBLIC_ENV = {
    "APP_PUBLIC_URL": "https://beta.rate.vn",
    "NEXT_PUBLIC_SUPABASE_URL": "https://oyajkbadsykigtfrpdpg.supabase.co",
}
# A deployable build needs a value for these.
REQUIRED_KEYS = (
    "APP_PUBLIC_URL",
    "NEXT_PUBLIC_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
)
# Next.js inlines these at build time, so a forgotten one silently turns a
# feature or affiliate tag off. A deployable build must list each of them; an
# empty string says "off on purpose". Add new public variables here.
DECLARED_KEYS = (
    "NEXT_PUBLIC_ACCESSTRADE_DOMAINS",
    "NEXT_PUBLIC_ACCESSTRADE_PUB_ID",
    "NEXT_PUBLIC_GA_MEASUREMENT_ID",
    "NEXT_PUBLIC_LAZADA_AFFILIATE_URL_PREFIX",
    "NEXT_PUBLIC_RATE_ASSISTANT_ENABLED",
    "NEXT_PUBLIC_RATE_REVIEW_FORM_V2",
    "NEXT_PUBLIC_SENTRY_DSN",
    "NEXT_PUBLIC_SHOPEE_AFFILIATE_ID",
)

# Stage 1 refuses to start when any of these reached the runner.
FORBIDDEN_STAGE1_ENV = (
    "VERCEL_TOKEN",
    "SENTRY_AUTH_TOKEN",
    "SUPABASE_SECRET_KEY",
    "SUPABASE_SERVICE_ROLE_KEY",
)
SECRET_VALUE_PREFIXES = (
    "sb_secret_",
    "sbp_",
    "dos_sk_",
    "dos_mk_",
    "sntrys_",
    "sntryu_",
    "sk_",
    "rk_",
    "whsec_",
    "ghp_",
    "gho_",
    "ghs_",
    "ghu_",
    "ghr_",
    "xox",
    "github_pat_",
    "vcp_",
    "-----BEGIN ",
)

DOTENV_TEMPLATES = frozenset({".env.example", ".env.sample", ".env.template"})
REQUIRED_FILES = ("project.json", "prebuilt-metadata.json", "output/config.json")


def parse_bool(value: str) -> bool:
    if value in ("true", "false"):
        return value == "true"
    raise ValueError(f"expected true or false, got {value!r}")


def check_ref(ref: str) -> None:
    if ref != DEPLOY_REF:
        raise ValueError(f"refusing a deployable build of {ref!r}: only dev deploys")


def check_sha(sha: str) -> str:
    if not SHA_RE.fullmatch(sha):
        raise ValueError(f"invalid commit SHA: {sha!r}")
    return sha


def _jwt_role(value: str) -> str | None:
    """The `role` claim of a legacy Supabase key (a JWT), or None."""
    parts = value.split(".")
    if len(parts) != 3:
        return None
    try:
        payload = json.loads(base64.urlsafe_b64decode(parts[1] + "=" * (-len(parts[1]) % 4)))
    except ValueError:
        return None
    return payload.get("role") if isinstance(payload, dict) else None


def parse_public_env(raw: str) -> dict[str, str]:
    """Parse VERCEL_PUBLIC_ENV_BETA_JSON: one flat object of public strings."""
    if not raw.strip():
        return {}
    parsed = json.loads(raw)
    if not isinstance(parsed, dict):
        raise ValueError("the public env JSON must be an object")
    for key, value in parsed.items():
        if not PUBLIC_KEY_RE.fullmatch(key) and key not in EXTRA_PUBLIC_KEYS:
            raise ValueError(f"{key!r} is not a public build variable")
        if not isinstance(value, str):
            raise ValueError(f"{key} must be a string")
        if any(ord(char) < 32 or ord(char) == 127 for char in value):
            raise ValueError(f"{key} contains a control character")
        # Never print the value: it may be the secret this check is about.
        if value.strip().startswith(SECRET_VALUE_PREFIXES) or _jwt_role(value.strip()) == "service_role":
            raise ValueError(f"{key} looks like a secret")
    return parsed


def resolve_public_env(raw: str, deployable: bool) -> dict[str, str]:
    env = {**DEFAULT_PUBLIC_ENV, **parse_public_env(raw)}
    host = (urlparse(env["NEXT_PUBLIC_SUPABASE_URL"]).hostname or "").rstrip(".")
    if host == PRODUCTION_SUPABASE_HOST:
        raise ValueError("a Beta build cannot use the Production Supabase project")

    missing = [key for key in REQUIRED_KEYS if not env.get(key, "").strip()]
    missing += [key for key in DECLARED_KEYS if key not in env]
    if missing and deployable:
        raise ValueError(
            f"missing public build variables: {', '.join(missing)}. "
            'Add them to VERCEL_PUBLIC_ENV_BETA_JSON ("" turns a feature off).'
        )
    if not env.get("NEXT_PUBLIC_SUPABASE_ANON_KEY"):
        env["NEXT_PUBLIC_SUPABASE_ANON_KEY"] = "build-only-placeholder"
    return env


def append_lines(path: str, values: Mapping[str, str]) -> None:
    with open(path, "a", encoding="utf-8") as handle:
        handle.writelines(f"{key}={value}\n" for key, value in values.items())


def check_tree(vercel_dir: Path) -> None:
    """Refuse dotenv files and symlinks that leave .vercel/."""
    root = vercel_dir.resolve()
    for folder, dirs, files in os.walk(vercel_dir):
        for name in (*dirs, *files):
            path = Path(folder, name)
            rel = path.relative_to(vercel_dir)
            if path.is_symlink():
                link = os.readlink(path)
                if os.path.isabs(link) or not (path.parent / link).resolve().is_relative_to(root):
                    raise ValueError(f"symlink leaves .vercel/: {rel}")
            if name.startswith(".env"):
                template = name in DOTENV_TEMPLATES and path.is_file() and not path.is_symlink()
                if not template or rel.parts[0] != "output":
                    raise ValueError(f"unexpected dotenv file: {rel}")
    for rel_name in REQUIRED_FILES:
        path = vercel_dir / rel_name
        if path.is_symlink() or not path.is_file():
            raise ValueError(f"missing .vercel/{rel_name}")


def remove_vercel_dir(vercel_dir: Path) -> None:
    if vercel_dir.is_symlink() or vercel_dir.is_file():
        vercel_dir.unlink()
    elif vercel_dir.exists():
        shutil.rmtree(vercel_dir)


def prepare(args: argparse.Namespace, environ: Mapping[str, str]) -> None:
    leaked = [key for key in FORBIDDEN_STAGE1_ENV if environ.get(key)]
    if leaked:
        raise ValueError(f"the build stage must not receive secrets: {', '.join(leaked)}")
    sha = check_sha(args.sha)
    if not RUN_RE.fullmatch(args.run_id) or not RUN_RE.fullmatch(args.run_attempt):
        raise ValueError("invalid run id or attempt")
    deployable = parse_bool(args.deployable)
    if deployable:
        check_ref(args.ref)
    public_env = resolve_public_env(environ.get("VERCEL_PUBLIC_ENV_BETA_JSON", ""), deployable)

    vercel_dir = Path(args.repo_root) / ".vercel"
    remove_vercel_dir(vercel_dir)
    vercel_dir.mkdir()
    metadata = {"sha": sha, "ref": args.ref, "deployable": deployable}
    (vercel_dir / "project.json").write_text(json.dumps(PROJECT_JSON), encoding="utf-8")
    (vercel_dir / "prebuilt-metadata.json").write_text(json.dumps(metadata), encoding="utf-8")

    append_lines(
        args.github_env,
        {
            **public_env,
            # `vercel build` does not set VERCEL_ENV; the production guard, the
            # CSP and robots.txt read it.
            "VERCEL_ENV": "preview",
            # Vercel reports no Git source for CLI deployments: /api/health
            # reads the commit from the build instead.
            "RATE_BUILD_COMMIT_SHA": sha,
            "NEXT_DEPLOYMENT_ID": f"gh-{args.run_id}-{args.run_attempt}"[:32],
        },
    )
    print(f"prepared a Beta build of {sha} (deployable={deployable}): {', '.join(sorted(public_env))}")


def pack(args: argparse.Namespace) -> None:
    vercel_dir = Path(args.repo_root) / ".vercel"
    check_tree(vercel_dir)
    with tarfile.open(args.archive, "w:gz") as tar:
        for name in ("project.json", "prebuilt-metadata.json", "output"):
            tar.add(vercel_dir / name, arcname=f".vercel/{name}")
    print(f"packed {args.archive}")


def validate(args: argparse.Namespace) -> None:
    sha = check_sha(args.sha)
    check_ref(args.ref)
    vercel_dir = Path(args.repo_root) / ".vercel"
    # Unpack into an empty folder first, so nothing lands in the checkout
    # before every check passed.
    with tempfile.TemporaryDirectory(dir=args.repo_root, prefix=".prebuilt-") as staging:
        with tarfile.open(args.archive, "r:gz") as tar:
            for member in tar:
                parts = PurePosixPath(member.name).parts
                if not parts or parts[0] != ".vercel" or ".." in parts:
                    raise ValueError(f"tar entry outside .vercel/: {member.name!r}")
            # "data" refuses absolute paths, links out of the folder, devices
            # and setuid bits.
            tar.extractall(staging, filter="data")
        unpacked = Path(staging, ".vercel")
        if unpacked.is_symlink() or not unpacked.is_dir():
            raise ValueError("the archive has no .vercel folder")
        check_tree(unpacked)
        if json.loads((unpacked / "project.json").read_text(encoding="utf-8")) != PROJECT_JSON:
            raise ValueError("project.json does not match the rate project")
        metadata = json.loads((unpacked / "prebuilt-metadata.json").read_text(encoding="utf-8"))
        expected = {"sha": sha, "ref": args.ref, "deployable": True}
        if metadata != expected:
            raise ValueError(f"the archive was not built for this deployment: {metadata} != {expected}")
        remove_vercel_dir(vercel_dir)
        shutil.move(unpacked, vercel_dir)

    # `vercel build` leaves vercel.json's regions out of .vercel/output, so the
    # deploy names them to keep functions in sin1 (DOS/Rate#1217).
    regions = json.loads((Path(args.repo_root) / "vercel.json").read_text(encoding="utf-8"))["regions"]
    if len(regions) != 1 or not re.fullmatch(r"[a-z]{3}[0-9]", regions[0]):
        raise ValueError(f"expected one function region in vercel.json, got {regions}")
    append_lines(args.github_output, {"region": regions[0]})
    print(f"validated the Beta build of {sha}")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    options = {
        "prepare": ("--ref", "--sha", "--run-id", "--run-attempt", "--deployable", "--github-env"),
        "pack": ("--archive",),
        "validate": ("--ref", "--sha", "--archive", "--github-output"),
    }
    for name, flags in options.items():
        command = commands.add_parser(name)
        command.add_argument("--repo-root", default=".")
        for flag in flags:
            command.add_argument(flag, required=True)
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        if args.command == "prepare":
            prepare(args, os.environ)
        elif args.command == "pack":
            pack(args)
        else:
            validate(args)
    except (ValueError, OSError, tarfile.TarError) as error:
        print(f"::error::{error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
