#!/usr/bin/env python3
"""Tests of scripts/vercel_prebuilt.py and its workflow: python3 scripts/test_vercel_prebuilt.py"""

import argparse
import base64
import hashlib
import io
import json
import re
import sys
import tarfile
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
import vercel_prebuilt as prebuilt  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = (REPO_ROOT / ".github/workflows/deploy-vercel-prebuilt.yml").read_text(encoding="utf-8")
WARM_WORKFLOW = (REPO_ROOT / ".github/workflows/warm-prod-hubs.yml").read_text(encoding="utf-8")
SHA = "a" * 40
MAIN = "refs/heads/main"
DEV = "refs/heads/dev"


def public_env(**changes: str) -> str:
    values = {key: "" for key in prebuilt.DECLARED_KEYS}
    return json.dumps({**values, "NEXT_PUBLIC_SUPABASE_ANON_KEY": "sb_publishable_x", **changes})


def supabase_jwt(role: str) -> str:
    payload = base64.urlsafe_b64encode(json.dumps({"role": role}).encode()).decode().rstrip("=")
    return f"e30.{payload}.sig"


def read_kv_file(path: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    if not path.exists():
        return out
    for line in path.read_text(encoding="utf-8").splitlines():
        if "=" in line:
            key, value = line.split("=", 1)
            out[key] = value
    return out


class PublicEnvTests(unittest.TestCase):
    def resolve(self, raw, deployable=True, target="beta"):
        return prebuilt.resolve_public_env(raw, deployable, target)

    def test_defaults_point_at_the_beta_site_and_database(self):
        env = self.resolve(public_env(), target="beta")
        self.assertEqual("https://beta.rate.vn", env["APP_PUBLIC_URL"])
        self.assertEqual("https://oyajkbadsykigtfrpdpg.supabase.co", env["NEXT_PUBLIC_SUPABASE_URL"])

    def test_defaults_point_at_the_production_site_and_database(self):
        env = self.resolve(public_env(), target="production")
        self.assertEqual("https://rate.vn", env["APP_PUBLIC_URL"])
        self.assertEqual("https://gulptwduchsjcsbndmua.supabase.co", env["NEXT_PUBLIC_SUPABASE_URL"])

    def test_beta_refuses_production_database_and_origin(self):
        for url in ("https://gulptwduchsjcsbndmua.supabase.co", "https://GULPTWDUCHSJCSBNDMUA.supabase.co./"):
            with self.subTest(url=url), self.assertRaises(ValueError):
                self.resolve(public_env(NEXT_PUBLIC_SUPABASE_URL=url), deployable=False, target="beta")
        for origin in ("https://rate.vn", "https://www.rate.vn", "https://RATE.VN"):
            with self.subTest(origin=origin), self.assertRaises(ValueError):
                self.resolve(public_env(APP_PUBLIC_URL=origin), deployable=False, target="beta")

    def test_production_requires_production_database_and_origin(self):
        for url in (
            "https://oyajkbadsykigtfrpdpg.supabase.co",
            "http://gulptwduchsjcsbndmua.supabase.co",
            "https://example.supabase.co",
            "https://gulptwduchsjcsbndmua.supabase.co:444",
            "https://example.test\\@gulptwduchsjcsbndmua.supabase.co",
            "https://user@gulptwduchsjcsbndmua.supabase.co",
            "https://gulptwduchsjcsbndmua.supabase.co/rest",
        ):
            with self.subTest(url=url), self.assertRaises(ValueError):
                self.resolve(public_env(NEXT_PUBLIC_SUPABASE_URL=url), deployable=False, target="production")
        for origin in (
            "https://beta.rate.vn",
            "http://rate.vn",
            "https://www.rate.vn",
            "https://rate.vn:444",
            "https://evil\\@rate.vn",
            "https://user@rate.vn",
            "https://rate.vn/subpath",
        ):
            with self.subTest(origin=origin), self.assertRaises(ValueError):
                self.resolve(public_env(APP_PUBLIC_URL=origin), deployable=False, target="production")
        # Canonical origin with explicit default HTTPS port 443 is accepted.
        env_443 = self.resolve(
            public_env(
                APP_PUBLIC_URL="https://rate.vn:443",
                NEXT_PUBLIC_SUPABASE_URL="https://gulptwduchsjcsbndmua.supabase.co:443",
            ),
            deployable=True,
            target="production",
        )
        self.assertEqual("https://rate.vn:443", env_443["APP_PUBLIC_URL"])
        self.assertEqual("https://gulptwduchsjcsbndmua.supabase.co:443", env_443["NEXT_PUBLIC_SUPABASE_URL"])

    def test_a_deployable_build_names_the_variables_it_lacks(self):
        with self.assertRaisesRegex(ValueError, "ANON_KEY.*ACCESSTRADE_PUB_ID.*VERCEL_PUBLIC_ENV_BETA_JSON"):
            self.resolve("", target="beta")
        with self.assertRaisesRegex(ValueError, "ANON_KEY.*ACCESSTRADE_PUB_ID.*VERCEL_PUBLIC_ENV_PROD_JSON"):
            self.resolve("", target="production")
        with self.assertRaisesRegex(ValueError, "NEXT_PUBLIC_SUPABASE_ANON_KEY"):
            self.resolve(public_env(NEXT_PUBLIC_SUPABASE_ANON_KEY=" "))

    def test_a_build_only_run_needs_no_variables(self):
        self.assertTrue(self.resolve("", deployable=False, target="beta")["NEXT_PUBLIC_SUPABASE_ANON_KEY"])
        self.assertTrue(self.resolve("", deployable=False, target="production")["NEXT_PUBLIC_SUPABASE_ANON_KEY"])

    def test_only_public_strings_are_accepted(self):
        for bad in (
            {"SUPABASE_SECRET_KEY": "x"},
            {"VERCEL_TOKEN": "x"},
            {"next_public_x": "x"},
            {"NEXT_PUBLIC_X": 1},
            {"NEXT_PUBLIC_X": "a\nVERCEL_ENV=production"},
            {"NEXT_PUBLIC_X": "sb_secret_abc"},
            {"NEXT_PUBLIC_X": supabase_jwt("service_role")},
        ):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                prebuilt.parse_public_env(json.dumps(bad))
        with self.assertRaises(ValueError):
            prebuilt.parse_public_env("[]")
        good = {"APP_PUBLIC_URL": "https://x.vn", "NEXT_PUBLIC_X": supabase_jwt("anon")}
        self.assertEqual(good, prebuilt.parse_public_env(json.dumps(good)))

    def test_a_refused_secret_is_not_printed(self):
        with self.assertRaises(ValueError) as caught:
            prebuilt.parse_public_env(json.dumps({"NEXT_PUBLIC_X": "sb_secret_hunter2"}))
        self.assertNotIn("hunter2", str(caught.exception))


class ArtifactTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.vercel = self.root / ".vercel"
        self.archive = self.root / "prebuilt.tar.gz"
        self.env_file = self.root / "env"
        self.prep_output_file = self.root / "prep-outputs"
        self.pack_output_file = self.root / "pack-outputs"
        self.output_file = self.root / "outputs"
        self.vercel_json_text = json.dumps(
            {"regions": ["sin1"], "git": {"deploymentEnabled": {"**": False, "dev": False, "main": False}}}
        )
        (self.root / "vercel.json").write_text(self.vercel_json_text, encoding="utf-8")

    def prepare(self, ref=DEV, deployable="true", run_id="123", environ=None):
        self.env_file.unlink(missing_ok=True)
        self.prep_output_file.unlink(missing_ok=True)
        args = argparse.Namespace(
            repo_root=str(self.root),
            ref=ref,
            sha=SHA,
            run_id=run_id,
            run_attempt="1",
            deployable=deployable,
            github_env=str(self.env_file),
            github_output=str(self.prep_output_file),
        )
        base_env = {
            "VERCEL_PUBLIC_ENV_BETA_JSON": public_env(),
            "VERCEL_PUBLIC_ENV_PROD_JSON": public_env(),
        }
        with redirect_stdout(io.StringIO()):
            prebuilt.prepare(args, {**base_env, **(environ or {})})

    def build(self):
        """Stands in for `vercel build`."""
        output = self.vercel / "output"
        (output / "functions/page.func").mkdir(parents=True)
        (output / "config.json").write_text('{"version": 3}', encoding="utf-8")
        (output / "functions/page.func/.env.example").write_text("X=", encoding="utf-8")
        (output / "functions/other.func").symlink_to("page.func")

    def pack(self) -> str:
        self.pack_output_file.unlink(missing_ok=True)
        with redirect_stdout(io.StringIO()):
            prebuilt.pack(
                argparse.Namespace(
                    repo_root=str(self.root),
                    archive=str(self.archive),
                    github_output=str(self.pack_output_file),
                )
            )
        return read_kv_file(self.pack_output_file)["archive_sha256"]

    def validate(self, target="beta", ref=DEV, sha=SHA, run_id="123", expected_sha256=None):
        self.output_file.unlink(missing_ok=True)
        digest = expected_sha256 or prebuilt.sha256_file(self.archive)
        args = argparse.Namespace(
            repo_root=str(self.root),
            target=target,
            ref=ref,
            sha=sha,
            run_id=run_id,
            expected_sha256=digest,
            archive=str(self.archive),
            github_output=str(self.output_file),
        )
        with redirect_stdout(io.StringIO()):
            prebuilt.validate(args)

    def test_beta_round_trip(self):
        self.prepare(DEV)
        self.build()
        digest = self.pack()
        prebuilt.remove_vercel_dir(self.vercel)
        self.validate(target="beta", ref=DEV, expected_sha256=digest)
        outputs = read_kv_file(self.output_file)
        self.assertEqual("sin1", outputs["region"])
        self.assertEqual(prebuilt.ORG_ID, outputs["org_id"])
        self.assertEqual(prebuilt.PROJECT_ID, outputs["project_id"])
        self.assertTrue((self.vercel / "output/functions/other.func").is_symlink())
        exported = self.env_file.read_text(encoding="utf-8")
        self.assertIn("VERCEL_ENV=preview\n", exported)
        self.assertNotIn("RATE_PREBUILT_PROD_CI=", exported)
        self.assertIn(f"RATE_BUILD_COMMIT_SHA={SHA}\n", exported)
        self.assertIn("NEXT_DEPLOYMENT_ID=gh-123-1\n", exported)
        prep_out = read_kv_file(self.prep_output_file)
        self.assertEqual("beta", prep_out["target"])
        self.assertEqual("false", prep_out["vercel_build_prod"])
        self.assertEqual([], list(self.root.glob(".prebuilt-*")))

    def test_production_round_trip(self):
        self.prepare(MAIN)
        self.build()
        digest = self.pack()
        prebuilt.remove_vercel_dir(self.vercel)
        self.validate(target="production", ref=MAIN, expected_sha256=digest)
        outputs = read_kv_file(self.output_file)
        self.assertEqual("sin1", outputs["region"])
        self.assertEqual(prebuilt.ORG_ID, outputs["org_id"])
        self.assertEqual(prebuilt.PROJECT_ID, outputs["project_id"])
        exported = self.env_file.read_text(encoding="utf-8")
        self.assertIn("VERCEL_ENV=production\n", exported)
        self.assertIn("RATE_PREBUILT_PROD_CI=1\n", exported)
        self.assertIn(f"RATE_BUILD_COMMIT_SHA={SHA}\n", exported)
        prep_out = read_kv_file(self.prep_output_file)
        self.assertEqual("production", prep_out["target"])
        self.assertEqual("true", prep_out["vercel_build_prod"])
        self.assertEqual([], list(self.root.glob(".prebuilt-*")))

    def test_production_validate_fails_closed_when_git_main_deployment_enabled(self):
        self.prepare(MAIN)
        self.build()
        digest = self.pack()
        for bad_config in (
            {"regions": ["sin1"], "git": {"deploymentEnabled": {"**": False, "dev": False, "main": True}}},
            {"regions": ["sin1"], "git": {"deploymentEnabled": {"**": False, "dev": False}}},
            {"regions": ["sin1"]},
        ):
            with self.subTest(bad_config=bad_config):
                (self.root / "vercel.json").write_text(json.dumps(bad_config), encoding="utf-8")
                prebuilt.remove_vercel_dir(self.vercel)
                with self.assertRaisesRegex(ValueError, "disable git\\.deploymentEnabled\\.main"):
                    self.validate(target="production", ref=MAIN, expected_sha256=digest)
                self.assertFalse(self.vercel.exists())

        # Passes once git.deploymentEnabled.main is explicitly False.
        (self.root / "vercel.json").write_text(self.vercel_json_text, encoding="utf-8")
        self.validate(target="production", ref=MAIN, expected_sha256=digest)

    def test_beta_validate_allows_git_main_deployment_enabled(self):
        (self.root / "vercel.json").write_text(
            json.dumps({"regions": ["sin1"], "git": {"deploymentEnabled": {"**": False, "dev": False, "main": True}}}),
            encoding="utf-8",
        )
        self.prepare(DEV)
        self.build()
        digest = self.pack()
        prebuilt.remove_vercel_dir(self.vercel)
        self.validate(target="beta", ref=DEV, expected_sha256=digest)

    def test_the_build_stage_refuses_secrets(self):
        for key in prebuilt.FORBIDDEN_STAGE1_ENV:
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, key):
                self.prepare(environ={key: "x"})

    def test_only_dev_and_main_build_something_deployable(self):
        for ref in ("refs/heads/feat/x", "refs/tags/dev", "refs/tags/main", "refs/pull/1/merge", "dev", "main"):
            with self.subTest(ref=ref), self.assertRaises(ValueError):
                self.prepare(ref, deployable="true")
        # Non-deployable build-only dry-run on feature branch uses Beta preview env, never production.
        self.prepare("refs/heads/feat/x", deployable="false")
        exported = self.env_file.read_text(encoding="utf-8")
        self.assertIn("VERCEL_ENV=preview\n", exported)
        self.assertNotIn("VERCEL_ENV=production", exported)
        self.assertNotIn("RATE_PREBUILT_PROD_CI", exported)
        # Non-deployable build-only dry-run on main exercises Production build env safely.
        self.prepare(MAIN, deployable="false")
        exported_main = self.env_file.read_text(encoding="utf-8")
        self.assertIn("VERCEL_ENV=production\n", exported_main)
        self.assertIn("RATE_PREBUILT_PROD_CI=1\n", exported_main)

    def test_an_archive_deploys_only_for_its_target_branch_commit_and_run(self):
        self.prepare(DEV)
        self.build()
        digest = self.pack()
        for target, ref, sha, run_id in (
            ("production", MAIN, SHA, "123"),
            ("production", DEV, SHA, "123"),
            ("beta", MAIN, SHA, "123"),
            ("beta", DEV, "b" * 40, "123"),
            ("beta", DEV, SHA, "999"),
            ("beta", "refs/heads/feat/x", SHA, "123"),
        ):
            with self.subTest(target=target, ref=ref, sha=sha, run_id=run_id), self.assertRaises(ValueError):
                self.validate(target=target, ref=ref, sha=sha, run_id=run_id, expected_sha256=digest)

        self.prepare(MAIN)
        self.build()
        prod_digest = self.pack()
        with self.assertRaises(ValueError):
            self.validate(target="beta", ref=DEV, sha=SHA, run_id="123", expected_sha256=prod_digest)

    def test_a_build_only_archive_never_deploys(self):
        for target, ref in (("beta", DEV), ("production", MAIN)):
            with self.subTest(target=target):
                self.prepare(ref=ref, deployable="false")
                self.assertEqual("false", read_kv_file(self.prep_output_file)["deployable"])
                self.build()
                digest = self.pack()
                with self.assertRaisesRegex(ValueError, "build-only"):
                    self.validate(target=target, ref=ref, expected_sha256=digest)

    def test_an_archive_with_wrong_sha256_is_refused_before_extraction(self):
        self.prepare(MAIN)
        self.build()
        self.pack()
        prebuilt.remove_vercel_dir(self.vercel)
        with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
            self.validate(target="production", ref=MAIN, expected_sha256="0" * 64)
        self.assertFalse(self.vercel.exists())

    def test_manifest_tampering_is_refused(self):
        self.prepare(MAIN)
        self.build()
        self.pack()
        # Tamper with output/config.json after manifest was written, then repack manually.
        (self.vercel / "output/config.json").write_text('{"version": 99}', encoding="utf-8")
        with tarfile.open(self.archive, "w:gz") as tar:
            for name in ("project.json", "prebuilt-metadata.json", prebuilt.MANIFEST_FILE, "output"):
                tar.add(self.vercel / name, arcname=f".vercel/{name}")
        tampered_digest = hashlib.sha256(self.archive.read_bytes()).hexdigest()
        prebuilt.remove_vercel_dir(self.vercel)
        with self.assertRaisesRegex(ValueError, "manifest verification failed"):
            self.validate(target="production", ref=MAIN, expected_sha256=tampered_digest)
        self.assertFalse(self.vercel.exists())

    def test_an_archive_for_another_project_is_refused(self):
        self.prepare()
        self.build()
        (self.vercel / "project.json").write_text('{"projectId": "prj_other"}', encoding="utf-8")
        digest = self.pack()
        with self.assertRaisesRegex(ValueError, "rate project"):
            self.validate(expected_sha256=digest)

    def test_pack_prunes_vercel_cli_build_scratch_dirs(self):
        self.prepare(DEV)
        self.build()
        (self.vercel / "node/bin").mkdir(parents=True)
        (self.vercel / "node/bin/node").write_text("binary", encoding="utf-8")
        (self.vercel / "cache/next").mkdir(parents=True)
        (self.vercel / "cache/next/data").write_text("cached", encoding="utf-8")
        digest = self.pack()
        self.assertFalse((self.vercel / "node").exists())
        self.assertFalse((self.vercel / "cache").exists())
        with tarfile.open(self.archive, "r:gz") as tar:
            names = tar.getnames()
        self.assertFalse(any(n == ".vercel/node" or n.startswith(".vercel/node/") for n in names))
        self.assertFalse(any(n == ".vercel/cache" or n.startswith(".vercel/cache/") for n in names))
        prebuilt.remove_vercel_dir(self.vercel)
        self.validate(target="beta", ref=DEV, expected_sha256=digest)

    def test_pack_still_rejects_scratch_name_as_symlink_or_regular_file(self):
        cases = {
            "symlink to directory named node": lambda: (self.vercel / "node").symlink_to("output"),
            "regular file named node": lambda: (self.vercel / "node").write_text("x", encoding="utf-8"),
            "symlink to directory named cache": lambda: (self.vercel / "cache").symlink_to("output"),
            "regular file named cache": lambda: (self.vercel / "cache").write_text("x", encoding="utf-8"),
        }
        for name, add in cases.items():
            with self.subTest(name):
                self.prepare(DEV)
                self.build()
                add()
                with self.assertRaises(ValueError):
                    self.pack()

    def test_validate_rejects_archive_containing_vercel_node_dir(self):
        self.prepare(DEV)
        self.build()
        self.pack()
        # Manually inject .vercel/node/ into a tampered archive with matching SHA-256.
        (self.vercel / "node").mkdir()
        (self.vercel / "node/file").write_text("x", encoding="utf-8")
        with tarfile.open(self.archive, "w:gz") as tar:
            for name in ("project.json", "prebuilt-metadata.json", prebuilt.MANIFEST_FILE, "output", "node"):
                tar.add(self.vercel / name, arcname=f".vercel/{name}")
        tampered_digest = hashlib.sha256(self.archive.read_bytes()).hexdigest()
        prebuilt.remove_vercel_dir(self.vercel)
        with self.assertRaisesRegex(ValueError, "unexpected top-level entries"):
            self.validate(target="beta", ref=DEV, expected_sha256=tampered_digest)
        self.assertFalse(self.vercel.exists())

    def test_pack_refuses_dotenv_files_unexpected_top_level_and_escaping_links(self):
        def dotenv(name):
            return lambda: (self.vercel / name).write_text("X=1", encoding="utf-8")

        def link(target, name="output/link"):
            return lambda: (self.vercel / name).symlink_to(target)

        cases = {
            ".env": dotenv("output/.env"),
            ".env.production.local": dotenv("output/functions/page.func/.env.production.local"),
            "a template outside output": dotenv(".env.example"),
            "an unexpected top-level file": dotenv("extra.txt"),
            "a template that is a link": link("config.json", "output/.env.example"),
            "an absolute link": link("/etc/passwd"),
            "a relative link out": link("../../outside"),
        }
        for name, add in cases.items():
            with self.subTest(name):
                self.prepare()
                self.build()
                add()
                with self.assertRaises(ValueError):
                    self.pack()

    def test_pack_needs_a_finished_build(self):
        self.prepare()
        with self.assertRaisesRegex(ValueError, "config.json"):
            self.pack()

    def test_hostile_archives_are_refused_and_leave_the_checkout_alone(self):
        def entry(name, kind=tarfile.REGTYPE, linkname=""):
            info = tarfile.TarInfo(name)
            info.type, info.linkname = kind, linkname
            return info

        for info in (
            entry("../evil"),
            entry("/tmp/evil"),
            entry(".vercel/../evil"),
            entry("vercel.json"),
            entry(".vercel", tarfile.SYMTYPE, "."),
            entry(".vercel/output/link", tarfile.SYMTYPE, "/etc"),
            entry(".vercel/output/link", tarfile.SYMTYPE, "../../../.."),
            entry(".vercel/output/link", tarfile.LNKTYPE, "../../vercel.json"),
            entry(".vercel/output/fifo", tarfile.FIFOTYPE),
        ):
            with self.subTest(name=info.name, link=info.linkname):
                with tarfile.open(self.archive, "w:gz") as tar:
                    tar.addfile(info)
                with self.assertRaises((ValueError, OSError, tarfile.TarError)):
                    self.validate()
                self.assertFalse(self.vercel.exists())
                self.assertEqual(self.vercel_json_text, (self.root / "vercel.json").read_text())


def assert_no_expression_in_run_blocks(test_case: unittest.TestCase, code: str) -> None:
    lines = code.splitlines()
    in_run = False
    run_indent = 0
    for line in lines:
        stripped = line.strip()
        if not stripped:
            continue
        indent = len(line) - len(line.lstrip(" "))
        if in_run and indent <= run_indent:
            in_run = False
        if re.match(r"^(?:-\s+)?run:\s*[|>][-+]?\s*$", stripped):
            in_run = True
            run_indent = line.index("run:")
            continue
        if re.match(r"^(?:-\s+)?run:\s*\S", stripped):
            test_case.assertNotIn("${{", stripped)
            continue
        if in_run:
            test_case.assertNotIn("${{", line)


def assert_pinned_actions_and_no_persist_creds(test_case: unittest.TestCase, code: str) -> None:
    uses = re.findall(r"uses: (\S+)", code)
    test_case.assertTrue(uses)
    for action in uses:
        test_case.assertRegex(action, r"@[0-9a-f]{40}$")
    checkouts = re.findall(r"uses: actions/checkout@", code)
    persist_false = re.findall(r"persist-credentials: false", code)
    test_case.assertEqual(len(checkouts), len(persist_false))


class WorkflowTests(unittest.TestCase):
    """The security contract of the workflow, for a public repository."""

    def setUp(self):
        self.code = re.sub(r"(?m)^\s*#.*$", "", WORKFLOW)
        self.build_job, rest = self.code.split("\n  deploy-beta:\n")
        self.deploy_beta_job, self.deploy_prod_job = rest.split("\n  deploy-prod:\n")

    def test_pull_requests_never_trigger_it(self):
        triggers = self.code.split("\npermissions:")[0].split("\non:\n")[1]
        self.assertEqual(["push", "workflow_dispatch"], re.findall(r"(?m)^  (\w+):", triggers))
        self.assertIn("branches: [dev, main]", triggers)
        self.assertNotRegex(self.code, r"pull_request(?:_target)?")

    def test_the_build_job_references_no_secret(self):
        self.assertNotRegex(self.build_job, r"\bsecrets\s*[.\[]|toJSON\(secrets")
        self.assertNotIn("VERCEL_TOKEN", self.build_job)
        self.assertNotIn("SENTRY_AUTH_TOKEN", self.build_job)
        self.assertNotIn("SUPABASE_SECRET_KEY", self.build_job)
        self.assertNotIn("environment:", self.build_job)

    def test_only_dev_and_main_reach_the_self_hosted_runner(self):
        self.assertIn(
            "runs-on: ${{ github.ref == 'refs/heads/main' && (vars.DOS_CI_RUNNER_PROD || 'ubuntu-24.04') || (github.ref == 'refs/heads/dev' && vars.DOS_CI_RUNNER || 'ubuntu-24.04') }}",
            self.build_job,
        )
        for name, job in (
            ("deploy-beta", self.deploy_beta_job),
            ("deploy-prod", self.deploy_prod_job),
        ):
            with self.subTest(job=name):
                self.assertNotIn("DOS_CI", job)
                self.assertIn("runs-on: ubuntu-24.04", job)

    def test_beta_deploy_is_isolated_from_production(self):
        self.assertNotRegex(self.deploy_beta_job, r"--prod\b|--environment|--target production|vercel promote|refs/heads/main|vercel-production")
        self.assertIn("name: vercel-beta\n", self.deploy_beta_job)
        self.assertIn(
            "if: ${{ !inputs.build_only && github.ref == 'refs/heads/dev' && needs.build.outputs.deployable == 'true' }}",
            self.deploy_beta_job,
        )
        self.assertIn("--target beta", self.deploy_beta_job)
        aliases = re.findall(r"vercel alias .*", self.deploy_beta_job)
        self.assertEqual(['vercel alias set "${DEPLOYMENT_URL#https://}" beta.rate.vn --scope metados'], aliases)
        self.assertEqual({"secrets.VERCEL_TOKEN"}, set(re.findall(r"secrets\.\w+", self.deploy_beta_job)))

    def test_production_deploy_is_isolated_to_main_and_vercel_production(self):
        self.assertNotRegex(self.deploy_prod_job, r"vercel-beta|beta\.rate\.vn|refs/heads/dev|--target beta")
        self.assertIn("name: vercel-production\n", self.deploy_prod_job)
        self.assertIn(
            "if: ${{ !inputs.build_only && github.ref == 'refs/heads/main' && vars.VERCEL_PREBUILT_PROD_ENABLED == 'true' && needs.build.outputs.deployable == 'true' }}",
            self.deploy_prod_job,
        )
        self.assertIn(
            "name: ${{ steps.prepare.outputs.deployable == 'true' && 'vercel-prebuilt' || 'vercel-prebuilt-dry-run' }}",
            self.build_job,
        )
        self.assertIn(
            "DEPLOYABLE: ${{ !inputs.build_only && (github.ref == 'refs/heads/dev' || (github.ref == 'refs/heads/main' && vars.VERCEL_PREBUILT_PROD_ENABLED == 'true')) }}",
            self.build_job,
        )
        self.assertIn("--target production", self.deploy_prod_job)
        self.assertIn("--prebuilt --prod --archive=tgz", self.deploy_prod_job)
        self.assertIn("VERCEL_ORG_ID: ${{ steps.validate.outputs.org_id }}", self.deploy_prod_job)
        self.assertIn("VERCEL_PROJECT_ID: ${{ steps.validate.outputs.project_id }}", self.deploy_prod_job)
        self.assertEqual({"secrets.VERCEL_TOKEN"}, set(re.findall(r"secrets\.\w+", self.deploy_prod_job)))

    def test_deploy_workflow_contains_only_build_and_deploy_jobs(self):
        jobs_section = self.code.split("\njobs:\n", 1)[1]
        job_names = re.findall(r"(?m)^  ([a-z0-9-]+):\s*$", jobs_section)
        self.assertEqual(["build", "deploy-beta", "deploy-prod"], job_names)
        self.assertNotIn("warm-prod-hubs", self.code)
        self.assertNotIn("warm-hubs.mjs", self.code)

    def test_switched_off_pushes_neither_build_nor_cancel_manual_deploys(self):
        self.assertEqual(2, self.build_job.count("vars.VERCEL_PREBUILT_BETA_ENABLED == 'true'"))
        self.assertEqual(3, self.build_job.count("vars.VERCEL_PREBUILT_PROD_ENABLED == 'true'"))
        self.assertEqual(1, self.deploy_prod_job.count("vars.VERCEL_PREBUILT_PROD_ENABLED == 'true'"))
        self.assertRegex(self.build_job, r"'deploy' \|\|\s+github\.run_id }}")
        self.assertIn(
            "cancel-in-progress: ${{ github.ref != 'refs/heads/main' || inputs.build_only == true }}",
            self.build_job,
        )

    def test_no_expression_interpolation_in_run_blocks(self):
        assert_no_expression_in_run_blocks(self, self.code)

    def test_every_action_is_pinned_and_checkouts_disable_credentials(self):
        assert_pinned_actions_and_no_persist_creds(self, self.code)

    def test_trailing_newline_and_zero_unicode_dashes(self):
        self.assertTrue(WORKFLOW.endswith("\n"))
        self.assertNotRegex(WORKFLOW, r"[\u2013\u2014]|&(?:m|n)dash;")

    def test_project_settings_agree_with_vercel_json(self):
        config = json.loads((REPO_ROOT / "vercel.json").read_text(encoding="utf-8"))
        settings = prebuilt.PROJECT_JSON["settings"]
        self.assertEqual(config["framework"], settings["framework"])
        self.assertEqual(config["outputDirectory"], settings["outputDirectory"])
        self.assertIn("vercel-production-guard.mjs --vercel", config["buildCommand"])
        self.assertEqual(["sin1"], config["regions"])
        # Both Beta (dev) and Production (main) run via CI prebuilt deploys;
        # Vercel Git builds are completely disabled (zero Vercel build minutes).
        self.assertIs(False, config["git"]["deploymentEnabled"]["**"])
        self.assertIs(False, config["git"]["deploymentEnabled"]["dev"])
        self.assertIs(False, config["git"]["deploymentEnabled"]["main"])


class WarmWorkflowTests(unittest.TestCase):
    """Contract for the separate cancellable warm-prod-hubs workflow (DOS/Rate#7083)."""

    def setUp(self):
        self.code = re.sub(r"(?m)^\s*#.*$", "", WARM_WORKFLOW)

    def test_triggers_only_on_completed_deploy_workflow_run_for_main(self):
        triggers = self.code.split("\npermissions:")[0].split("\non:\n")[1]
        self.assertEqual(["workflow_run"], re.findall(r"(?m)^  (\w+):", triggers))
        self.assertIn('workflows: ["Deploy Vercel Prebuilt"]', triggers)
        self.assertIn("types: [completed]", triggers)
        self.assertIn("branches: [main]", triggers)
        self.assertNotRegex(self.code, r"pull_request(?:_target)?")

    def test_uses_cancellable_concurrency_group_and_read_only_permissions(self):
        job_section = self.code.split("\njobs:\n", 1)[1]
        self.assertIn("    concurrency:\n      group: warm-prod-hubs\n      cancel-in-progress: true\n", job_section)
        self.assertNotIn("\nconcurrency:\n", self.code)
        self.assertIn("permissions:\n  contents: read\n", self.code)
        self.assertNotRegex(self.code, r":\s*write\b")

    def test_runs_without_secrets_or_environment_scope(self):
        self.assertIn(
            "if: ${{ github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.head_branch == 'main' && vars.VERCEL_PREBUILT_PROD_ENABLED == 'true' }}",
            self.code,
        )
        self.assertIn("runs-on: ubuntu-24.04\n", self.code)
        self.assertNotIn("DOS_CI", self.code)
        self.assertIn("timeout-minutes: 8\n", self.code)
        self.assertIn("continue-on-error: true\n", self.code)
        self.assertNotRegex(self.code, r"\bsecrets\s*[.\[]|toJSON\(secrets")
        self.assertNotIn("environment:", self.code)
        self.assertNotIn("VERCEL_TOKEN", self.code)

    def test_passes_head_sha_via_env_and_invokes_warm_hubs(self):
        self.assertIn("EXPECT_COMMIT: ${{ github.event.workflow_run.head_sha }}", self.code)
        self.assertIn("node scripts/ops/warm-hubs.mjs", self.code)
        self.assertIn("--base-url https://rate.vn", self.code)
        self.assertIn('--expect-commit "${EXPECT_COMMIT}"', self.code)
        self.assertIn("--wait-commit 120", self.code)
        self.assertIn("--concurrency 2", self.code)
        self.assertIn("--timeout 30", self.code)
        assert_no_expression_in_run_blocks(self, self.code)

    def test_every_action_is_pinned_and_checkouts_disable_credentials(self):
        assert_pinned_actions_and_no_persist_creds(self, self.code)

    def test_trailing_newline_and_zero_unicode_dashes(self):
        self.assertTrue(WARM_WORKFLOW.endswith("\n"))
        self.assertNotRegex(WARM_WORKFLOW, r"[\u2013\u2014]|&(?:m|n)dash;")


if __name__ == "__main__":
    unittest.main()
