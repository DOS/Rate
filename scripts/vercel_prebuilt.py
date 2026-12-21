#!/usr/bin/env python3
"""Prepare, pack and validate prebuilt Vercel builds for Beta (`dev`) and Production (`main`) (DOS/Rate#4141).

Used only by .github/workflows/deploy-vercel-prebuilt.yml, in two stages:

  Stage 1 (no secrets, may run on dos-ci): `prepare` writes a synthetic
  .vercel/project.json and exports validated public build variables, then
  `vercel build` runs, then `pack` checks .vercel/output, writes a SHA-256
  manifest, archives .vercel/, and outputs the archive SHA-256.

  Stage 2 (GitHub-hosted, Environment `vercel-beta` on `dev` or
  `vercel-production` on `main`): `validate` verifies the archive SHA-256,
  unpacks it safely, verifies the SHA-256 file manifest and target metadata,
  and checks it was built from this exact commit and workflow run before
  `vercel deploy --prebuilt`.

Adapted from DOS/DOS.AI scripts/vercel_prebuilt.py (DOS/DOS.AI#10543). Needs
Python 3.12+ for tarfile's "data" extraction filter.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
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
SHA_RE = re.compile(r"[0-9a-f]{40}")
SHA256_RE = re.compile(r"[0-9a-f]{64}")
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
PRODUCTION_APP_HOST = "rate.vn"
BETA_FORBIDDEN_APP_HOSTS = frozenset({"rate.vn", "www.rate.vn"})

TARGETS = {
    "beta": {
        "ref": "refs/heads/dev",
        "env_json_var": "VERCEL_PUBLIC_ENV_BETA_JSON",
        "vercel_env": "preview",
        "default_public_env": {
            "APP_PUBLIC_URL": "https://beta.rate.vn",
            "NEXT_PUBLIC_SUPABASE_URL": "https://oyajkbadsykigtfrpdpg.supabase.co",
        },
    },
    "production": {
        "ref": "refs/heads/main",
        "env_json_var": "VERCEL_PUBLIC_ENV_PROD_JSON",
        "vercel_env": "production",
        "default_public_env": {
            "APP_PUBLIC_URL": "https://rate.vn",
            "NEXT_PUBLIC_SUPABASE_URL": f"https://{PRODUCTION_SUPABASE_HOST}",
        },
    },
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
MANIFEST_FILE = "prebuilt-manifest.json"
REQUIRED_FILES = ("project.json", "prebuilt-metadata.json", "output/config.json")
ALLOWED_TOP_LEVEL_ENTRIES = frozenset(
    {"project.json", "prebuilt-metadata.json", MANIFEST_FILE, "output"}
)
# Scratch directories Vercel CLI may create inside .vercel/ during `vercel build`
# that are not part of the deployable .vercel/output artifact.
BUILD_SCRATCH_DIRS = ("node", "cache")


def parse_bool(value: str) -> bool:
    if value in ("true", "false"):
        return value == "true"
    raise ValueError(f"expected true or false, got {value!r}")


def resolve_target(ref: str) -> str:
    return "production" if ref == TARGETS["production"]["ref"] else "beta"


def check_target(target: str) -> str:
    if target not in TARGETS:
        raise ValueError(f"unsupported target: {target!r}")
    return target


def check_ref(ref: str, target: str = "beta") -> None:
    expected = TARGETS[check_target(target)]["ref"]
    if ref != expected:
        raise ValueError(f"refusing a {target} deployment of {ref!r}: only {expected} deploys")


def check_sha(sha: str) -> str:
    if not SHA_RE.fullmatch(sha):
        raise ValueError(f"invalid commit SHA: {sha!r}")
    return sha


def check_sha256(digest: str) -> str:
    if not SHA256_RE.fullmatch(digest):
        raise ValueError(f"invalid SHA-256 digest: {digest!r}")
    return digest


def check_run_value(value: str, label: str) -> str:
    if not RUN_RE.fullmatch(value):
        raise ValueError(f"invalid {label}: {value!r}")
    return value


def sha256_file(path: Path) -> str:
    hasher = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(65536):
            hasher.update(chunk)
    return hasher.hexdigest()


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
    """Parse VERCEL_PUBLIC_ENV_*_JSON: one flat object of public strings."""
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


def _parse_url_checked(url: str, label: str) -> tuple[str, str, int | None, str, str, str]:
    if "\\" in url or any(ch.isspace() for ch in url):
        raise ValueError(f"{label} contains invalid URL characters")
    parsed = urlparse(url)
    if parsed.username is not None or parsed.password is not None or "@" in parsed.netloc:
        raise ValueError(f"{label} must not contain credentials or userinfo")
    try:
        port = parsed.port
    except ValueError as error:
        raise ValueError(f"{label} has an invalid port") from error
    host = (parsed.hostname or "").rstrip(".").lower()
    return parsed.scheme.lower(), host, port, parsed.path, parsed.query, parsed.fragment


def resolve_public_env(raw: str, deployable: bool, target: str = "beta") -> dict[str, str]:
    spec = TARGETS[check_target(target)]
    env = {**spec["default_public_env"], **parse_public_env(raw)}

    db_scheme, db_host, db_port, db_path, db_query, db_frag = _parse_url_checked(
        env["NEXT_PUBLIC_SUPABASE_URL"], "NEXT_PUBLIC_SUPABASE_URL"
    )
    app_scheme, app_host, app_port, app_path, app_query, app_frag = _parse_url_checked(
        env["APP_PUBLIC_URL"], "APP_PUBLIC_URL"
    )

    if target == "beta":
        if db_host == PRODUCTION_SUPABASE_HOST:
            raise ValueError("a Beta build cannot use the Production Supabase project")
        if app_host in BETA_FORBIDDEN_APP_HOSTS:
            raise ValueError("a Beta build cannot use the Production origin")
    else:
        if (
            db_scheme != "https"
            or db_host != PRODUCTION_SUPABASE_HOST
            or db_port not in (None, 443)
            or db_path not in ("", "/")
            or db_query
            or db_frag
        ):
            raise ValueError("a Production build must use the canonical https Production Supabase origin")
        if (
            app_scheme != "https"
            or app_host != PRODUCTION_APP_HOST
            or app_port not in (None, 443)
            or app_path not in ("", "/")
            or app_query
            or app_frag
        ):
            raise ValueError("a Production build must use canonical https://rate.vn as APP_PUBLIC_URL")

    missing = [key for key in REQUIRED_KEYS if not env.get(key, "").strip()]
    missing += [key for key in DECLARED_KEYS if key not in env]
    if missing and deployable:
        raise ValueError(
            f"missing public build variables: {', '.join(missing)}. "
            f'Add them to {spec["env_json_var"]} ("" turns a feature off).'
        )
    if not env.get("NEXT_PUBLIC_SUPABASE_ANON_KEY"):
        env["NEXT_PUBLIC_SUPABASE_ANON_KEY"] = "build-only-placeholder"
    return env


def append_lines(path: str, values: Mapping[str, str]) -> None:
    with open(path, "a", encoding="utf-8") as handle:
        handle.writelines(f"{key}={value}\n" for key, value in values.items())


def check_tree(vercel_dir: Path, *, require_manifest: bool = False) -> None:
    """Refuse dotenv files, unexpected top-level entries, and symlinks that leave .vercel/."""
    root = vercel_dir.resolve()
    top_entries = {entry.name for entry in vercel_dir.iterdir()}
    unexpected_top = sorted(top_entries - ALLOWED_TOP_LEVEL_ENTRIES)
    if unexpected_top:
        raise ValueError(f"unexpected top-level entries in .vercel/: {', '.join(unexpected_top)}")
    for folder, dirs, files in os.walk(vercel_dir):
        for name in (*dirs, *files):
            path = Path(folder, name)
            rel = path.relative_to(vercel_dir)
            if path.is_symlink():
                if rel.parts[0] != "output":
                    raise ValueError(f"symlink outside .vercel/output/: {rel}")
                link = os.readlink(path)
                if os.path.isabs(link) or not (path.parent / link).resolve().is_relative_to(root):
                    raise ValueError(f"symlink leaves .vercel/: {rel}")
            if name.startswith(".env"):
                template = name in DOTENV_TEMPLATES and path.is_file() and not path.is_symlink()
                if not template or rel.parts[0] != "output":
                    raise ValueError(f"unexpected dotenv file: {rel}")
    required = (*REQUIRED_FILES, MANIFEST_FILE) if require_manifest else REQUIRED_FILES
    for rel_name in required:
        path = vercel_dir / rel_name
        if path.is_symlink() or not path.is_file():
            raise ValueError(f"missing .vercel/{rel_name}")


def build_manifest(vercel_dir: Path) -> dict[str, object]:
    """Compute a deterministic SHA-256 and symlink manifest of .vercel/ (excluding the manifest file)."""
    files: dict[str, str] = {}
    symlinks: dict[str, str] = {}
    for folder, dirs, filenames in os.walk(vercel_dir):
        dirs.sort()
        filenames.sort()
        for name in (*dirs, *filenames):
            path = Path(folder, name)
            rel = path.relative_to(vercel_dir).as_posix()
            if rel == MANIFEST_FILE:
                continue
            if path.is_symlink():
                symlinks[rel] = os.readlink(path)
            elif path.is_file():
                files[rel] = sha256_file(path)
            elif not path.is_dir():
                raise ValueError(f"unsupported file type in .vercel/: {rel}")
    return {"version": 1, "files": files, "symlinks": symlinks}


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
    run_id = check_run_value(args.run_id, "run id")
    run_attempt = check_run_value(args.run_attempt, "run attempt")
    deployable = parse_bool(args.deployable)
    target = resolve_target(args.ref)
    if deployable:
        check_ref(args.ref, target)
    spec = TARGETS[target]
    public_env = resolve_public_env(environ.get(spec["env_json_var"], ""), deployable, target)

    vercel_dir = Path(args.repo_root) / ".vercel"
    remove_vercel_dir(vercel_dir)
    vercel_dir.mkdir()
    metadata = {
        "sha": sha,
        "ref": args.ref,
        "target": target,
        "deployable": deployable,
        "run_id": run_id,
    }
    (vercel_dir / "project.json").write_text(json.dumps(PROJECT_JSON), encoding="utf-8")
    (vercel_dir / "prebuilt-metadata.json").write_text(json.dumps(metadata), encoding="utf-8")

    exported = {
        **public_env,
        # `vercel build` does not set VERCEL_ENV; the production guard, the
        # CSP and robots.txt read it.
        "VERCEL_ENV": spec["vercel_env"],
        # Vercel reports no Git source for CLI deployments: /api/health
        # reads the commit from the build instead.
        "RATE_BUILD_COMMIT_SHA": sha,
        "NEXT_DEPLOYMENT_ID": f"gh-{run_id}-{run_attempt}"[:32],
    }
    if target == "production":
        # Explicit opt-in provenance marker checked by scripts/vercel-production-guard.mjs
        # alongside GITHUB_ACTIONS, GITHUB_REPOSITORY, GITHUB_REF and GITHUB_EVENT_NAME.
        exported["RATE_PREBUILT_PROD_CI"] = "1"
    append_lines(args.github_env, exported)

    if getattr(args, "github_output", None):
        append_lines(
            args.github_output,
            {
                "target": target,
                "deployable": "true" if deployable else "false",
                "vercel_build_prod": "true" if target == "production" else "false",
            },
        )
    print(f"prepared a {target} build of {sha} (deployable={deployable}): {', '.join(sorted(public_env))}")


def pack(args: argparse.Namespace) -> None:
    vercel_dir = Path(args.repo_root) / ".vercel"
    if vercel_dir.is_symlink() or not vercel_dir.is_dir():
        raise ValueError("missing .vercel directory")
    for name in BUILD_SCRATCH_DIRS:
        entry = vercel_dir / name
        if entry.is_dir() and not entry.is_symlink():
            shutil.rmtree(entry)
    check_tree(vercel_dir)
    manifest = build_manifest(vercel_dir)
    (vercel_dir / MANIFEST_FILE).write_text(
        json.dumps(manifest, sort_keys=True), encoding="utf-8"
    )
    with tarfile.open(args.archive, "w:gz") as tar:
        for name in ("project.json", "prebuilt-metadata.json", MANIFEST_FILE, "output"):
            tar.add(vercel_dir / name, arcname=f".vercel/{name}")
    archive_sha256 = sha256_file(Path(args.archive))
    if getattr(args, "github_output", None):
        append_lines(args.github_output, {"archive_sha256": archive_sha256})
    print(f"packed {args.archive} (sha256={archive_sha256})")


def validate(args: argparse.Namespace) -> None:
    target = check_target(args.target)
    sha = check_sha(args.sha)
    check_ref(args.ref, target)
    run_id = check_run_value(args.run_id, "run id")
    expected_sha256 = check_sha256(args.expected_sha256)

    vercel_config = json.loads((Path(args.repo_root) / "vercel.json").read_text(encoding="utf-8"))
    if target == "production":
        git_cfg = vercel_config.get("git")
        deployment_enabled = git_cfg.get("deploymentEnabled") if isinstance(git_cfg, dict) else None
        if not isinstance(deployment_enabled, dict) or deployment_enabled.get("main") is not False:
            raise ValueError(
                "disable git.deploymentEnabled.main in vercel.json before running Production prebuilt deploys to prevent dual-deploy races"
            )

    actual_sha256 = sha256_file(Path(args.archive))
    if not hmac.compare_digest(actual_sha256, expected_sha256):
        raise ValueError(
            f"archive SHA-256 mismatch: expected {expected_sha256}, got {actual_sha256}"
        )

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
        check_tree(unpacked, require_manifest=True)
        if json.loads((unpacked / "project.json").read_text(encoding="utf-8")) != PROJECT_JSON:
            raise ValueError("project.json does not match the rate project")
        metadata = json.loads((unpacked / "prebuilt-metadata.json").read_text(encoding="utf-8"))
        if not isinstance(metadata, dict) or metadata.get("deployable") is not True:
            raise ValueError(
                f"refusing to deploy a build-only (non-deployable) archive: {metadata}"
            )
        expected = {
            "sha": sha,
            "ref": args.ref,
            "target": target,
            "deployable": True,
            "run_id": run_id,
        }
        if metadata != expected:
            raise ValueError(f"the archive was not built for this deployment: {metadata} != {expected}")
        recorded_manifest = json.loads((unpacked / MANIFEST_FILE).read_text(encoding="utf-8"))
        actual_manifest = build_manifest(unpacked)
        if recorded_manifest != actual_manifest:
            raise ValueError("prebuilt manifest verification failed: extracted files do not match manifest")
        remove_vercel_dir(vercel_dir)
        shutil.move(unpacked, vercel_dir)

    # `vercel build` leaves vercel.json's regions out of .vercel/output, so the
    # deploy names them to keep functions in sin1 (DOS/Rate#1217).
    regions = vercel_config["regions"]
    if len(regions) != 1 or not re.fullmatch(r"[a-z]{3}[0-9]", regions[0]):
        raise ValueError(f"expected one function region in vercel.json, got {regions}")
    append_lines(
        args.github_output,
        {
            "region": regions[0],
            "org_id": ORG_ID,
            "project_id": PROJECT_ID,
        },
    )
    print(f"validated the {target} build of {sha}")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    options = {
        "prepare": ("--ref", "--sha", "--run-id", "--run-attempt", "--deployable", "--github-env", "--github-output"),
        "pack": ("--archive", "--github-output"),
        "validate": ("--target", "--ref", "--sha", "--run-id", "--expected-sha256", "--archive", "--github-output"),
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
