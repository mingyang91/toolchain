import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


MODULE = Path(__file__).resolve().parents[1]


class NativeBudgetTests(unittest.TestCase):
    def test_unknown_and_over_budget_files_fail_in_disposable_copies(self):
        with tempfile.TemporaryDirectory(prefix="mfp-native-gate-") as temporary:
            root = Path(temporary) / "module"
            shutil.copytree(MODULE, root)

            def gate(path):
                return subprocess.run([sys.executable, "-B", str(root / path)], cwd=root, capture_output=True,
                                      text=True, check=False, timeout=25)

            unexplained = root / "native3a/unclassified.extension"
            unexplained.touch()
            bad = gate("budget.py")
            self.assertEqual(bad.returncode, 1)
            self.assertIn("unclassified file", bad.stderr)
            unexplained.unlink()

            oversized = root / "native3a/oversized.json"
            oversized.write_text(json.dumps({"projected": "x" * 200_001}))
            self.assertEqual(gate("budget.py").returncode, 0)
            over = gate("native3a/budget_native.py")
            self.assertEqual(over.returncode, 2, over.stderr)
            self.assertGreater(json.loads(over.stdout)["files"]["native3a/oversized.json"], 200_000)


if __name__ == "__main__":
    unittest.main()
