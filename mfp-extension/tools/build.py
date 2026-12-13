"""Build an unpacked MV3 directory outside the repository, with no package installs."""

import argparse
from pathlib import Path
import shutil
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[1]
TREE = ROOT.parent
GENERATOR = TREE / "media-fingerprint/native3a/generate.py"
STATIC = ("manifest.json", "popup.html", "options.html", "ui.css")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check", action="store_true", help="check generated types and TypeScript")
    mode.add_argument("--output", type=Path, help="new directory outside the repository")
    args = parser.parse_args()
    subprocess.run([sys.executable, "-B", str(GENERATOR), "--check"], check=True)
    compiler = ["tsc", "-p", "tsconfig.json"]
    if args.check:
        subprocess.run([*compiler, "--noEmit"], cwd=ROOT, check=True)
        return
    output = args.output.resolve()
    if output.is_relative_to(TREE):
        parser.error("build output must be outside the repository")
    output.mkdir(mode=0o700)
    try:
        subprocess.run([*compiler, "--outDir", str(output)], cwd=ROOT, check=True)
        for name in STATIC:
            shutil.copyfile(ROOT / name, output / name)
    except BaseException:
        shutil.rmtree(output)
        raise
    print(output)


if __name__ == "__main__":
    main()
