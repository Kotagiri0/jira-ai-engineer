"""Exercise the pinned SWE-bench parser without Docker or external datasets."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from swebench.harness.grading import get_eval_report
from swebench.harness.utils import make_test_spec
from scripts import swe_eval as swe


class BenchmarkTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.source = self.root / "input.json"
        scenario = "case-21436-eqeqeq-typeof-autofix"
        base = json.loads((swe.ROOT / "scenarios" / scenario / "scenario.json").read_text())["repo"]["base_sha"]
        self.draft = dict(run_id="run-1", outcome="verified", source_repository="eslint/eslint",
                          mode="fixture", scenario_id=scenario, base_sha=base, llm={"model": "unused"},
                          model_patch="diff", patch={"digest": swe.sha(b"diff")})

    def test_select_lite(self):
        rows = {"one": {"patch": "fix"}, "two": {"patch": "other"}}
        self.assertEqual(swe.select_lite(rows, None, ["one"])[1][0]["model_patch"], "fix")
        a = dict(instance_id="one", model_name_or_path="test", model_patch="")
        for entries in [[], [a, a], [dict(a, instance_id="unknown")], [dict(a, model_name_or_path="gold")],
                        [a, dict(a, instance_id="two", model_name_or_path="mixed")]]:
            self.source.write_text("\n".join(map(json.dumps, entries)))
            with self.assertRaises(ValueError):
                swe.select_lite(rows, self.source, None)
        self.source.write_text(json.dumps(a))
        self.assertEqual(swe.select_lite(rows, self.source, None)[1], [a])

    def test_cache_integrity(self):
        self.source.write_bytes(b"bad")
        with self.assertRaisesRegex(ValueError, "digest"):
            swe.lite_rows(self.source)

    def test_draft_integrity(self):
        for change in [dict(outcome="failed"), dict(source_repository="other/project"), dict(base_sha="0" * 40),
                       dict(scenario_id="../case-other"), dict(model_patch="modified")]:
            self.source.write_text(json.dumps(dict(self.draft, **change)))
            with self.assertRaises(ValueError):
                swe.read_draft(self.source)

    @patch.object(swe, "build_eslint", return_value="local:fixture")
    def test_upstream_grading(self, build):
        self.source.write_text(json.dumps(self.draft))
        tasks, predictions, model, _ = swe.fleet_input(self.source, None)
        spec = make_test_spec(tasks[0])
        self.assertEqual(model, "fixture")
        self.assertEqual(spec.FAIL_TO_PASS, ["regression"])
        self.assertEqual(spec.PASS_TO_PASS, ["adjacent-rule-behavior", "upstream-rule-tests"])
        for verdict, expected in [("ok", True), ("not ok", False)]:
            log = self.root / "test_output.txt"
            log.write_text(f">>>>> Start Test Output\n{verdict} 1 regression\n"
                           "ok 2 adjacent-rule-behavior\nok 3 upstream-rule-tests\n>>>>> End Test Output\n")
            result = get_eval_report(spec, predictions[0], str(log), True)[spec.instance_id]
            self.assertEqual(result["resolved"], expected)

    def test_compact_report(self):
        raw = dict(resolved_ids=[], unresolved_ids=[], empty_patch_ids=["one"], error_ids=["two"],
                   infra_failure_ids=["two"], ambiguous_failure_ids=[])
        target = self.root / "fleet.test.json"
        target.write_text(json.dumps(raw))
        tasks = [dict(instance_id=k, base_commit="a" * 40) for k in ("one", "two")]
        entries = [dict(instance_id="one", model_patch=""), dict(instance_id="two", model_patch="private")]
        args = (self.root, tasks, entries, "test", "predictions", "model")
        rows = swe.compact_report(*args)["rows"]
        self.assertEqual([r["outcome"] for r in rows], ["empty", "error"])
        self.assertTrue(rows[1]["infra"])
        self.assertNotIn("private", (self.root / "fleet.json").read_text())
        target.write_text(json.dumps(dict(raw, resolved_ids=["two"])))
        with self.assertRaisesRegex(ValueError, "inconsistent"):
            swe.compact_report(*args)
