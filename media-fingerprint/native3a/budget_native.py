"""Apply the existing mfp budget and charge its native adapter JSON to the same cap."""

import argparse
import json
from pathlib import Path
import subprocess
import sys
import tempfile


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from budget import measure


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--additional-reserve", type=int, default=0,
                        help="additional measured mfp reserve beyond the baseline budget.toml")
    args = parser.parse_args()
    if args.additional_reserve < 0:
        parser.error("additional reserve cannot reduce the existing budget commitments")
    result = subprocess.run([sys.executable, "-B", str(ROOT / "budget.py")], cwd=ROOT, capture_output=True, text=True)
    if result.returncode not in {0, 2} or result.stderr.strip():
        sys.stderr.write(result.stderr)
        return 1
    try:
        base = json.loads(result.stdout)
        structured = sorted((ROOT / "native3a").rglob("*.json"))
        with tempfile.TemporaryDirectory(prefix="mfp-native-budget-") as directory:
            scratch = Path(directory)
            expected, originals = {}, {}
            for index, path in enumerate(structured):
                source = path.read_text(encoding="utf-8")
                json.loads(source)
                proxy = f"{index}.ts"
                expected[proxy] = sum(len(char.encode("utf-8")) for char in source if not char.isspace())
                originals[proxy] = path.relative_to(ROOT).as_posix()
                (scratch / proxy).write_bytes(b"x\n" * expected[proxy])
            counts = measure(scratch, expected, base["bca_version"])
        if counts != expected:
            raise ValueError("BCA native JSON projection count changed")
        projected = {originals[path]: count for path, count in counts.items()}
        addon = sum(projected.values())
        base["native_json_tokens"] = addon
        base["files"].update(projected)
        base["native3a_tokens"] = base["native_python_tokens"] + addon
        base["module_tokens"] += addon
        base["additional_reserve_tokens"] = args.additional_reserve
        base["module_cap"] -= args.additional_reserve
        base["project_tokens"] += addon + args.additional_reserve
        base["remaining_tokens"] -= addon + args.additional_reserve
        print(json.dumps(base, indent=2))
        return 0 if (result.returncode == 0 and base["remaining_tokens"] >= 0
                     and base["native3a_tokens"] <= base["native3a_growth_plan"]) else 2
    except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError) as error:
        print(getattr(error, "stderr", None) or str(error), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
