import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


GATE = Path(__file__).resolve().parents[1] / "budget.py"


class BudgetTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory(prefix="mfp-gate-test-")
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name) / "source"
        self.root.mkdir()
        (self.root / "candidate.ts").write_text("const count = 1;\n")
        self.bin = Path(scratch.name) / "bin"
        self.bin.mkdir()

    def gate(self, fake=None):
        environment = os.environ.copy()
        if fake is not None:
            tool = self.bin / "bca"
            tool.write_text(f"#!{sys.executable}\nimport sys\n"
                            "if sys.argv[1] == '--version':\n"
                            "    print('bca 2.6.0')\n    sys.exit()\n" + fake)
            tool.chmod(0o700)
            environment["PATH"] = f"{self.bin}{os.pathsep}{environment['PATH']}"
        return subprocess.run([sys.executable, "-B", str(GATE), "--root", str(self.root)],
                              env=environment, capture_output=True, text=True, check=False)

    def test_manifest_and_ui_are_measured(self):
        (self.root / "manifest.json").write_text('{"manifest_version": 3}\n')
        (self.root / "popup.html").write_text("<b>证</b>\n", encoding="utf-8")
        (self.root / "popup.css").write_text("b { color: red; }\n")
        result = self.gate()
        self.assertEqual(result.returncode, 0, result.stderr)
        counts = json.loads(result.stdout)
        self.assertEqual(counts["files"]["popup.html"], 10)
        self.assertEqual(counts["files"]["popup.css"], 13)
        self.assertGreater(counts["files"]["manifest.json"], 0)
        self.assertEqual(counts["typescript_tokens"], counts["files"]["candidate.ts"])

    def test_generated_marker_and_hidden_path_cannot_hide_overage(self):
        hidden = self.root / ".hidden"
        hidden.mkdir()
        (hidden / "marked.ts").write_text("// @generated\n" + "x\n" * 200_001)
        result = self.gate()
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertGreater(json.loads(result.stdout)["files"][".hidden/marked.ts"], 200_000)

    def test_unknown_file_is_rejected(self):
        (self.root / "unknown.data").touch()
        result = self.gate()
        self.assertEqual(result.returncode, 1)
        self.assertIn("unclassified file", result.stderr)

    def test_symlink_is_rejected(self):
        (self.root / "other.ts").symlink_to(self.root / "candidate.ts")
        result = self.gate()
        self.assertEqual(result.returncode, 1)
        self.assertIn("unsupported path", result.stderr)

    def test_missing_row_and_warning_are_rejected(self):
        for fake, expected in [("pass\n", "inventory and output differ"),
                               ("print('skipped path', file=sys.stderr)\n", "skipped path"),
                               ("sys.exit(3)\n", "returned non-zero exit status 3")]:
            with self.subTest(expected=expected):
                result = self.gate(fake)
                self.assertEqual(result.returncode, 1)
                self.assertIn(expected, result.stderr)

    def test_extra_and_duplicate_rows_are_rejected(self):
        for fake, expected in [
            ("print('{\"name\":\"stray.ts\",\"metrics\":{\"tokens\":{\"tokens\":1}}}')\n", "extra="),
            ("print('{\"name\":\"candidate.ts\",\"metrics\":{\"tokens\":{\"tokens\":1}}}\\n' * 2, end='')\n",
             "duplicate metric"),
        ]:
            with self.subTest(expected=expected):
                result = self.gate(fake)
                self.assertEqual(result.returncode, 1)
                self.assertIn(expected, result.stderr)


if __name__ == "__main__":
    unittest.main()
