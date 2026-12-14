"""scripts/train_writer.py: the parts that decide names, versions and what
goes into the user-model repo (no network, no training), and the workflow
that starts it: its inputs reach the script as the right options and odd
values cannot become shell code.
"""
import datetime
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import types
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "scripts"))
sys.path.insert(0, ROOT)

import train_writer as tw  # noqa: E402

WORKFLOW = os.path.join(ROOT, ".github", "workflows", "train-writer.yml")

try:
    import yaml
except ImportError:  # pragma: no cover
    yaml = None


def args(**over):
    a = types.SimpleNamespace(lr=None, epoch_items=None, epochs=6, seed=0, rank=16, lines=None, train_args=[])
    a.__dict__.update(over)
    return a


class NamesTest(unittest.TestCase):
    PATHS = ["README.md", "writers/anna-abc123xyz0.json", "raw/v1/anna-abc123xyz0/s1/p1__a.json",
             "raw/v1/anna-abc123xyz0/s1/p2__b.json", "raw/v1/anna-maria-k9k9k9k9k9/s2/p1__c.json",
             "raw/v1/ben-zzz123xyz0/s3/p1__d.json"]

    def test_find_writer_by_key(self):
        self.assertEqual(tw.find_writer(self.PATHS, "abc123xyz0"), "anna-abc123xyz0")
        self.assertEqual(tw.find_writer(self.PATHS, "k9k9k9k9k9"), "anna-maria-k9k9k9k9k9")
        self.assertEqual(tw.key_of("anna-maria-k9k9k9k9k9"), "k9k9k9k9k9")

    def test_find_writer_by_folder(self):
        self.assertEqual(tw.find_writer(self.PATHS, "ben-zzz123xyz0"), "ben-zzz123xyz0")

    def test_find_writer_refuses_unknown_and_partial(self):
        for given in ("nobody0000", "123xyz0", "anna", "", "abc123xyz0/../x"):
            with self.assertRaises(ValueError):
                tw.find_writer(self.PATHS, given)

    def test_find_writer_message_names_no_one(self):
        with self.assertRaises(ValueError) as c:
            tw.find_writer(self.PATHS, "nobody0000")
        for name in ("anna", "ben", "maria"):
            self.assertNotIn(name, str(c.exception))

    def test_versions(self):
        models = [{"owner": "abc123xyz0", "version": "1.0"}, {"owner": "abc123xyz0", "version": "1.1"},
                  {"owner": "abc123xyz0", "version": "0.7"}, {"owner": "zzz123xyz0", "version": "2.4"},
                  {"owner": "abc123xyz0", "version": "broken"}]
        self.assertEqual(tw.next_version(models, "abc123xyz0"), "1.2")
        self.assertEqual(tw.next_version(models, "zzz123xyz0"), "2.5")
        self.assertEqual(tw.next_version(models, "newwriter00"), "1.0")
        self.assertEqual(tw.next_version([{"owner": "a", "version": "1.9"}], "a"), "1.10")
        for bad in ("1", "v1.0", "1.0.0", "1.x", ""):
            with self.assertRaises(ValueError):
                tw.parse_version(bad)

    def test_model_id_is_utc(self):
        t = datetime.datetime(2026, 12, 14, 19, 5, 9, tzinfo=datetime.timezone(datetime.timedelta(hours=1)))
        self.assertEqual(tw.model_id("abc123xyz0", "1.0", t), "abc123xyz0-v1.0-20261214-180509")
        self.assertEqual(tw.iso(t), "2026-12-14T18:05:09Z")


class RecipeTest(unittest.TestCase):
    def test_lora_default(self):
        got = tw.train_args("lora", 50, args())
        self.assertEqual(got, ["--no-legacy", "--lines-only", "--train-all", "--epochs", "6", "--epoch-items", "300",
                               "--lr", "0.002", "--lr-final", "0.0002", "--seed", "0", "--sample-every", "0",
                               "--adapter", "lora", "--lora-rank", "16"])

    def test_full_default(self):
        got = tw.train_args("full", 50, args())
        self.assertNotIn("--adapter", got)
        self.assertEqual(got[got.index("--lr") + 1], "0.0004")
        self.assertEqual(got[got.index("--lr-final") + 1], "4e-05")

    def test_overrides_and_limit(self):
        got = tw.train_args("lora", 30, args(lr=1e-3, epoch_items=500, epochs=4, rank=8, lines=30, seed=3,
                                             train_args=["--dot-weight", "6"]))
        self.assertEqual(got[got.index("--epoch-items") + 1], "500")
        self.assertEqual(got[got.index("--lora-rank") + 1], "8")
        self.assertEqual(got[got.index("--limit-lines") + 1], "30")
        self.assertEqual(got[-2:], ["--dot-weight", "6"])

    def test_recipe_is_understood_by_the_training(self):
        from hw import train

        with self.assertRaises(SystemExit) as c:       # argparse stops at --help, after reading the options
            train.main(tw.train_args("lora", 50, args(lines=40)) + ["--help"])
        self.assertEqual(c.exception.code, 0)


class IndexTest(unittest.TestCase):
    def entry(self, mid, created, **over):
        e = {"id": mid, "path": f"models/{mid}", "owner": mid.split("-")[0], "created": created, "version": "1.0"}
        e.update(over)
        return e

    def test_newest_first_and_replace(self):
        a = self.entry("k1-v1.0-20261201-100000", "2026-12-01T10:00:00Z")
        b = self.entry("k2-v1.0-20261205-100000", "2026-12-05T10:00:00Z")
        index = tw.with_entry(tw.with_entry(None, a), b)
        self.assertEqual([m["id"] for m in index["models"]], [b["id"], a["id"]])
        self.assertEqual(index["format"], 1)
        again = tw.with_entry(index, dict(a, note="x"))
        self.assertEqual([m["id"] for m in again["models"]], [b["id"], a["id"]])
        self.assertEqual(again["models"][1]["note"], "x")

    def test_entry_fields(self):
        t = datetime.datetime(2026, 12, 14, 18, 0, 0, tzinfo=datetime.timezone.utc)
        e = tw.entry("k1-v1.0-20261214-180000", key="k1", version="1.0", created=t, kind="lora",
                     base="experiments/mixbf/best", stage="trial", tag="r16", note="  first try " + "x" * 200,
                     manifest={"sha256": "ab", "bytes": 7}, files={"model.bin": {"bytes": 7, "sha256": "ab"}},
                     counts={"lines": 50, "chars": 1922}, recipe={"args": []}, metrics={"first_try": 0.9},
                     code="c0ffee", dataset={"repo": "u/d", "sha": "s"})
        self.assertEqual(e["path"], "models/k1-v1.0-20261214-180000")
        self.assertEqual((e["owner"], e["stage"], e["lines"], e["bytes"]), ("k1", "trial", 50, 7))
        self.assertEqual(len(e["note"]), 120)
        self.assertTrue(e["note"].startswith("first try"))
        json.dumps(e)

    def test_only_listed_files_are_uploaded(self):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d)
        for rel in ("model.json", "model.bin", "info.json", "eval/metrics.json", "eval/prose.png",
                    "checkpoint/model.pt", "checkpoint/meta.json", "adapter.pt", "history.json", "train.log"):
            os.makedirs(os.path.dirname(os.path.join(d, rel)) or d, exist_ok=True)
            open(os.path.join(d, rel), "w").close()
        tw.check_folder(d)
        open(os.path.join(d, "eval", "real_vs_model.png"), "w").close()      # real handwriting: never
        with self.assertRaises(RuntimeError):
            tw.check_folder(d)


class FakeApi:
    """A model repo in memory: commits are refused when their parent is not the head."""
    token = "t"

    def __init__(self, conflicts=0):
        self.files, self.head, self.conflicts, self.commits = {}, 0, conflicts, []

    def create_repo(self, repo, **kw):
        self.created = (repo, kw)

    def model_info(self, repo):
        return types.SimpleNamespace(sha=str(self.head))

    def create_commit(self, repo, ops, commit_message, repo_type, parent_commit):
        if self.conflicts:
            self.conflicts -= 1
            self.head += 1                                       # someone else committed in between
            self.files["index.json"] = json.dumps({"format": 1, "models": [
                {"id": f"other-v1.0-{self.head}", "owner": "other", "version": "1.0", "created": "2026-01-01T00:00:00Z"},
                {"id": f"k1-v1.{self.head - 1}-x", "owner": "k1", "version": f"1.{self.head - 1}",
                 "created": "2026-01-02T00:00:00Z"}]}).encode()
            err = tw_http_error(412)
            raise err
        assert parent_commit == str(self.head)
        for op in ops:
            src = op.path_or_fileobj
            self.files[op.path_in_repo] = open(src, "rb").read() if isinstance(src, str) else src.getvalue()
        self.head += 1
        self.commits.append(commit_message)


def tw_http_error(status):
    from huggingface_hub.utils import HfHubHTTPError

    response = types.SimpleNamespace(status_code=status, headers={}, request=None)
    try:
        return HfHubHTTPError("conflict", response=response)
    except Exception:  # pragma: no cover   (other library versions)
        e = HfHubHTTPError.__new__(HfHubHTTPError)
        Exception.__init__(e, "conflict")
        e.response = response
        return e


class PublishTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)
        for rel, text in (("model.json", "{}"), ("model.bin", "bin"), ("eval/metrics.json", "{}")):
            os.makedirs(os.path.dirname(os.path.join(self.dir, rel)) or self.dir, exist_ok=True)
            with open(os.path.join(self.dir, rel), "w") as f:
                f.write(text)
        self.t = datetime.datetime(2026, 12, 14, 18, 0, 0, tzinfo=datetime.timezone.utc)
        self.real_read, self.real_sleep = tw.read_index, tw.time.sleep
        tw.time.sleep = lambda s: None
        self.addCleanup(lambda: (setattr(tw, "read_index", self.real_read), setattr(tw.time, "sleep", self.real_sleep)))

    def make_entry(self, models):
        v = tw.next_version(models, "k1")
        return tw.entry(tw.model_id("k1", v, self.t), key="k1", version=v, created=self.t, kind="lora", base="b",
                        stage="release", tag=None, note=None, manifest={"sha256": "s", "bytes": 3}, files={},
                        counts={"lines": 50, "chars": 10}, recipe={}, metrics=None, code=None, dataset={})

    def test_first_model(self):
        api = FakeApi()
        tw.read_index = lambda a, repo, rev: json.loads(a.files["index.json"]) if "index.json" in a.files else None
        e = tw.publish(api, "u/models", self.dir, self.make_entry)
        self.assertEqual(e["version"], "1.0")
        self.assertEqual(api.created[1]["private"], True)
        self.assertIn(f"{e['path']}/model.bin", api.files)
        self.assertEqual(json.loads(api.files[f"{e['path']}/info.json"])["id"], e["id"])
        self.assertEqual([m["id"] for m in json.loads(api.files["index.json"])["models"]], [e["id"]])
        self.assertNotIn("k1-", api.commits[0].replace(e["id"], ""))

    def test_a_commit_in_between_is_read_again(self):
        api = FakeApi(conflicts=2)
        tw.read_index = lambda a, repo, rev: json.loads(a.files["index.json"]) if "index.json" in a.files else None
        e = tw.publish(api, "u/models", self.dir, self.make_entry)
        index = json.loads(api.files["index.json"])
        self.assertEqual(e["version"], "1.2")                      # after the other run's 1.1
        self.assertEqual(len([m for m in index["models"] if m["owner"] == "other"]), 1)
        self.assertEqual(index["models"][0]["id"], e["id"])

    def test_gives_up_after_too_many_conflicts(self):
        api = FakeApi(conflicts=99)
        tw.read_index = lambda a, repo, rev: None
        with self.assertRaises(RuntimeError):
            tw.publish(api, "u/models", self.dir, self.make_entry, tries=3)


@unittest.skipIf(yaml is None or not shutil.which("bash"), "needs PyYAML and bash")
class WorkflowTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with open(WORKFLOW, encoding="utf-8") as f:
            cls.wf = yaml.safe_load(f)
        cls.steps = cls.wf["jobs"]["train"]["steps"]

    def step(self, name_part):
        return next(s for s in self.steps if name_part in s.get("name", ""))

    def test_inputs_and_no_schedule(self):
        on = self.wf[True]                                          # YAML reads "on" as True
        self.assertEqual(set(on), {"workflow_dispatch"})
        self.assertEqual(set(on["workflow_dispatch"]["inputs"]),
                         {"writer", "kind", "base", "stage", "version", "tag", "note", "options"})
        self.assertEqual(on["workflow_dispatch"]["inputs"]["kind"]["options"], ["lora", "full"])
        self.assertEqual(self.wf["permissions"], {"contents": "read"})
        text = open(WORKFLOW, encoding="utf-8").read()
        self.assertNotIn("upload-artifact", text)
        self.assertNotIn("actions/cache", text)
        for s in self.steps:                                        # inputs only through the environment
            self.assertNotIn("${{ inputs", s.get("run", ""))
            self.assertNotIn("${{ github.event", s.get("run", ""))

    def test_token_only_in_the_training_step(self):
        with_token = [s.get("name") for s in self.steps if "HF_TOKEN" in (s.get("env") or {})]
        self.assertEqual(len(with_token), 1)
        self.assertIn("trainieren", with_token[0].lower())

    def run_step(self, **env):
        step = self.step("trainieren")
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp)
        stub = os.path.join(tmp, "python")
        with open(stub, "w") as f:
            f.write('#!/bin/sh\nprintf "%s\\n" "$@" > "$OUT"\n')
        os.chmod(stub, os.stat(stub).st_mode | stat.S_IEXEC)
        out = os.path.join(tmp, "args")
        e = {"PATH": tmp + os.pathsep + os.environ["PATH"], "OUT": out, "RUNNER_TEMP": tmp}
        e.update({k: "" for k in step["env"]})
        e.update(env)
        r = subprocess.run(["bash", "-e", "-c", step["run"]], env=e, cwd=tmp, capture_output=True, text=True)
        if r.returncode:
            return None, r.stdout + r.stderr
        with open(out) as f:
            return f.read().split("\n")[:-1], r.stdout + r.stderr

    def test_defaults(self):
        got, _ = self.run_step(IN_WRITER="abc123xyz0", IN_KIND="lora", IN_BASE="mixbf", IN_STAGE="trial")
        self.assertEqual(got[:2], ["scripts/train_writer.py", "abc123xyz0"])
        self.assertEqual(got[2:10], ["--kind", "lora", "--base", "mixbf", "--stage", "trial", "--upload", "--threads"])
        self.assertNotIn("--version", got)
        self.assertNotIn("--train-args", got)

    def test_all_options(self):
        got, _ = self.run_step(IN_WRITER="abc123xyz0", IN_KIND="full", IN_BASE="hf:experiments/mixb/best",
                               IN_STAGE="release", IN_VERSION="1.2", IN_TAG="full-a", IN_NOTE="zweiter Versuch; $(id)",
                               IN_OPTIONS='{"rank": 32, "lr": 0.001, "epochs": 8, "epoch_items": 400, "lines": 40, '
                                          '"seed": 2, "eval_seeds": 3, "train_args": ["--dot-weight", "6"]}')
        self.assertEqual(got[got.index("--version") + 1], "1.2")
        self.assertEqual(got[got.index("--tag") + 1], "full-a")
        self.assertEqual(got[got.index("--note") + 1], "zweiter Versuch; $(id)")      # one argument, never run
        for flag, value in (("--rank", "32"), ("--lr", "0.001"), ("--epochs", "8"), ("--epoch-items", "400"),
                            ("--lines", "40"), ("--seed", "2"), ("--eval-seeds", "3")):
            self.assertEqual(got[got.index(flag) + 1], value)
        self.assertEqual(got[-3:], ["--train-args", "--dot-weight", "6"])

    def test_odd_values_are_refused(self):
        for bad in ({"IN_WRITER": "abc; rm -rf /"}, {"IN_WRITER": "anna-abc123xyz0"}, {"IN_BASE": "../x"},
                    {"IN_BASE": "hf:../../x"}, {"IN_VERSION": "1.0; id"}, {"IN_TAG": "A B"},
                    {"IN_OPTIONS": '{"rank": "8; id"}'}, {"IN_OPTIONS": '{"unknown": 1}'},
                    {"IN_OPTIONS": '{"train_args": ["--out", "/x"]}'}, {"IN_OPTIONS": "not json"}):
            env = {"IN_WRITER": "abc123xyz0", "IN_KIND": "lora", "IN_BASE": "mixbf", "IN_STAGE": "trial"}
            env.update(bad)
            got, log = self.run_step(**env)
            self.assertIsNone(got, f"{bad} was accepted: {log}")


if __name__ == "__main__":
    unittest.main()
