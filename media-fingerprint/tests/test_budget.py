"""Exercise BCA inventory completeness and an actual token overrun."""

import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import budget


GATE = Path(__file__).resolve().parents[1] / "budget.py"


class BudgetTests(unittest.TestCase):
    def test_untracked_generated_source_counts_and_overrun_fails(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "untracked.py"
            source.write_text("# @generated\n" + "x = 1 + 2\n" * 50000)
            run = subprocess.run([sys.executable, "-B", GATE, "--root", root], capture_output=True, text=True)
            self.assertEqual(run.returncode, 2, run.stderr)
            count = json.loads(run.stdout)
            self.assertEqual(count["files"], {"untracked.py": 250000})
            reserved = sum(count[key] for key in ("reserved_media_tokens", "reserved_supplemental_tools_tokens",
                           "local_diagnostic_tokens", "reserved_comparison_tokens", "reserved_native_tokens",
                           "query_diagnostic_tokens"))
            self.assertEqual(count["project_tokens"], 250000 + reserved)
            self.assertEqual(count["module_cap"], count["project_cap"] - reserved)

    def test_missing_bca_row_fails_closed(self):
        row = {"name": "present.py", "metrics": {"tokens": {"tokens": 1}}}
        response = subprocess.CompletedProcess([], 0, json.dumps(row), "")
        with (patch("budget.subprocess.check_output", return_value="bca 2.6.0"),
              patch("budget.subprocess.run", return_value=response)):
            with self.assertRaisesRegex(ValueError, "missing=.*omitted.py"):
                budget.measure(GATE.parent, ["present.py", "omitted.py"], "2.6.0")

    def test_unknown_source_fails_closed(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "exists.py").write_text("value = 1\n")
            (root / "unknown.lua").write_text("return 1\n")
            run = subprocess.run([sys.executable, "-B", GATE, "--root", root], capture_output=True, text=True)
            self.assertEqual(run.returncode, 1)
            self.assertIn("unclassified file: unknown.lua", run.stderr)


if __name__ == "__main__":
    unittest.main()
