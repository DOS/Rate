#!/usr/bin/env python3
"""Tests of scripts/vercel_prebuilt.py and its workflow: python3 scripts/test_vercel_prebuilt.py"""

import argparse
import base64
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
SHA = "a" * 40
MAIN = "refs/heads/main"
DEV = "refs/heads/dev"


def public_env(**changes: str) -> str:
    values = {key: "" for key in prebuilt.DECLARED_KEYS}
    return json.dumps({**values, "NEXT_PUBLIC_SUPABASE_ANON_KEY": "sb_publishable_x", **changes})


def supabase_jwt(role: str) -> str:
    payload = base64.urlsafe_b64encode(json.dumps({"role": role}).encode()).decode().rstrip("=")
    return f"e30.{payload}.sig"


class PublicEnvTests(unittest.TestCase):
    def resolve(self, raw, deployable=True):
        return prebuilt.resolve_public_env(raw, deployable)

    def test_defaults_point_at_the_beta_site_and_database(self):
        env = self.resolve(public_env())
        self.assertEqual("https://beta.rate.vn", env["APP_PUBLIC_URL"])
        self.assertEqual("https://oyajkbadsykigtfrpdpg.supabase.co", env["NEXT_PUBLIC_SUPABASE_URL"])

    def test_the_production_database_is_refused(self):
        for url in ("https://gulptwduchsjcsbndmua.supabase.co", "https://GULPTWDUCHSJCSBNDMUA.supabase.co./"):
            with self.subTest(url=url), self.assertRaises(ValueError):
                self.resolve(public_env(NEXT_PUBLIC_SUPABASE_URL=url), deployable=False)

    def test_a_deployable_build_names_the_variables_it_lacks(self):
        with self.assertRaisesRegex(ValueError, "ANON_KEY.*ACCESSTRADE_PUB_ID.*SHOPEE_AFFILIATE_ID"):
            self.resolve("")
        with self.assertRaisesRegex(ValueError, "NEXT_PUBLIC_SUPABASE_ANON_KEY"):
            self.resolve(public_env(NEXT_PUBLIC_SUPABASE_ANON_KEY=" "))

    def test_a_build_only_run_needs_no_variables(self):
        self.assertTrue(self.resolve("", deployable=False)["NEXT_PUBLIC_SUPABASE_ANON_KEY"])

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
        self.output_file = self.root / "outputs"
        (self.root / "vercel.json").write_text('{"regions": ["sin1"]}', encoding="utf-8")

    def prepare(self, ref=DEV, deployable="true", environ=None):
        args = argparse.Namespace(
            repo_root=str(self.root), ref=ref, sha=SHA, run_id="123", run_attempt="1",
            deployable=deployable, github_env=str(self.env_file),
        )
        with redirect_stdout(io.StringIO()):
            prebuilt.prepare(args, {"VERCEL_PUBLIC_ENV_BETA_JSON": public_env(), **(environ or {})})

    def build(self):
        """Stands in for `vercel build`."""
        output = self.vercel / "output"
        (output / "functions/page.func").mkdir(parents=True)
        (output / "config.json").write_text('{"version": 3}', encoding="utf-8")
        (output / "functions/page.func/.env.example").write_text("X=", encoding="utf-8")
        (output / "functions/other.func").symlink_to("page.func")

    def pack(self):
        with redirect_stdout(io.StringIO()):
            prebuilt.pack(argparse.Namespace(repo_root=str(self.root), archive=str(self.archive)))

    def validate(self, ref=DEV, sha=SHA):
        args = argparse.Namespace(
            repo_root=str(self.root), ref=ref, sha=sha, archive=str(self.archive),
            github_output=str(self.output_file),
        )
        with redirect_stdout(io.StringIO()):
            prebuilt.validate(args)

    def test_round_trip(self):
        self.prepare()
        self.build()
        self.pack()
        prebuilt.remove_vercel_dir(self.vercel)
        self.validate()
        self.assertEqual("region=sin1\n", self.output_file.read_text())
        self.assertTrue((self.vercel / "output/functions/other.func").is_symlink())
        exported = self.env_file.read_text()
        self.assertIn("VERCEL_ENV=preview\n", exported)
        self.assertIn(f"RATE_BUILD_COMMIT_SHA={SHA}\n", exported)
        self.assertIn("NEXT_DEPLOYMENT_ID=gh-123-1\n", exported)
        self.assertEqual([], list(self.root.glob(".prebuilt-*")))

    def test_the_build_stage_refuses_secrets(self):
        for key in prebuilt.FORBIDDEN_STAGE1_ENV:
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, key):
                self.prepare(environ={key: "x"})

    def test_only_dev_builds_something_deployable(self):
        for ref in (MAIN, "refs/heads/feat/x", "refs/tags/dev", "refs/pull/1/merge", "dev"):
            with self.subTest(ref=ref), self.assertRaises(ValueError):
                self.prepare(ref)
        for ref in (MAIN, "refs/heads/feat/x"):
            self.prepare(ref, deployable="false")
        self.assertNotIn("VERCEL_ENV=production", self.env_file.read_text())

    def test_an_archive_deploys_only_the_commit_and_branch_it_was_built_from(self):
        self.prepare(DEV)
        self.build()
        self.pack()
        for ref, sha in ((MAIN, SHA), (DEV, "b" * 40), ("refs/heads/feat/x", SHA)):
            with self.subTest(ref=ref, sha=sha), self.assertRaises(ValueError):
                self.validate(ref, sha)

    def test_a_build_only_archive_never_deploys(self):
        self.prepare(deployable="false")
        self.build()
        self.pack()
        with self.assertRaisesRegex(ValueError, "not built for this deployment"):
            self.validate()

    def test_an_archive_for_another_project_is_refused(self):
        self.prepare()
        self.build()
        (self.vercel / "project.json").write_text('{"projectId": "prj_other"}', encoding="utf-8")
        self.pack()
        with self.assertRaisesRegex(ValueError, "rate project"):
            self.validate()

    def test_pack_refuses_dotenv_files_and_escaping_links(self):
        def dotenv(name):
            return lambda: (self.vercel / name).write_text("X=1", encoding="utf-8")

        def link(target, name="output/link"):
            return lambda: (self.vercel / name).symlink_to(target)

        cases = {
            ".env": dotenv("output/.env"),
            ".env.production.local": dotenv("output/functions/page.func/.env.production.local"),
            "a template outside output": dotenv(".env.example"),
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
                self.assertEqual('{"regions": ["sin1"]}', (self.root / "vercel.json").read_text())


class WorkflowTests(unittest.TestCase):
    """The security contract of the workflow, for a public repository."""

    def setUp(self):
        self.code = re.sub(r"(?m)^\s*#.*$", "", WORKFLOW)
        self.build_job, self.deploy_job = self.code.split("\n  deploy:\n")

    def test_pull_requests_never_trigger_it(self):
        triggers = self.code.split("\npermissions:")[0].split("\non:\n")[1]
        self.assertEqual(["push", "workflow_dispatch"], re.findall(r"(?m)^  (\w+):", triggers))
        self.assertIn("branches: [dev]", triggers)

    def test_the_build_job_references_no_secret(self):
        self.assertNotRegex(self.build_job, r"\bsecrets\s*[.\[]|toJSON\(secrets")
        self.assertNotIn("VERCEL_TOKEN", self.build_job)
        self.assertNotIn("environment:", self.build_job)

    def test_only_dev_reaches_the_self_hosted_runner(self):
        self.assertIn(
            "runs-on: ${{ github.ref == 'refs/heads/dev' && vars.DOS_CI_RUNNER || 'ubuntu-24.04' }}", self.build_job
        )
        self.assertNotIn("DOS_CI", self.deploy_job)
        self.assertIn("runs-on: ubuntu-24.04", self.deploy_job)

    def test_it_cannot_deploy_to_production(self):
        self.assertNotRegex(self.code, r"--prod\b|--environment|--target|vercel promote|refs/heads/main")
        self.assertIn("name: vercel-beta\n", self.deploy_job)
        aliases = re.findall(r"vercel alias .*", self.code)
        self.assertEqual(['vercel alias set "${DEPLOYMENT_URL#https://}" beta.rate.vn --scope metados'], aliases)
        self.assertIn("if: ${{ !inputs.build_only && github.ref == 'refs/heads/dev' }}", self.deploy_job)
        self.assertEqual({"secrets.VERCEL_TOKEN"}, set(re.findall(r"secrets\.\w+", self.deploy_job)))

    def test_a_switched_off_push_neither_builds_nor_cancels_a_manual_deploy(self):
        self.assertEqual(2, self.build_job.count("vars.VERCEL_PREBUILT_BETA_ENABLED == 'true'"))
        self.assertRegex(self.build_job, r"'deploy' \|\|\s+github\.run_id }}")

    def test_every_action_is_pinned(self):
        uses = re.findall(r"uses: (\S+)", self.code)
        self.assertTrue(uses)
        for action in uses:
            self.assertRegex(action, r"@[0-9a-f]{40}$")

    def test_project_settings_agree_with_vercel_json(self):
        config = json.loads((REPO_ROOT / "vercel.json").read_text(encoding="utf-8"))
        settings = prebuilt.PROJECT_JSON["settings"]
        self.assertEqual(config["framework"], settings["framework"])
        self.assertEqual(config["outputDirectory"], settings["outputDirectory"])
        self.assertIn("vercel-production-guard.mjs --vercel", config["buildCommand"])
        self.assertEqual(["sin1"], config["regions"])


if __name__ == "__main__":
    unittest.main()
