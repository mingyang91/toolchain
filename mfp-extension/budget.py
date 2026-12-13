"""Count every source file with the pinned BCA and reject incomplete inventories."""

import argparse
import json
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import tomllib


CAP = 200_000
CODE = {".ts", ".tsx", ".js", ".mjs", ".cjs", ".py", ".sh"}
PROJECTED = {".html", ".css", ".json", ".toml", ".md"}
GENERATED_TYPES = "src/protocol.generated.ts"


def inventory(root, directory):
    for item in sorted(directory.iterdir()):
        relative = item.relative_to(root).as_posix()
        if item.is_symlink() or any(ord(character) < 32 for character in relative):
            raise ValueError(f"unsupported path: {relative!r}")
        if item.is_dir():
            yield from inventory(root, item)
        elif not item.is_file():
            raise ValueError(f"unsupported file type: {relative}")
        elif item.suffix not in CODE | PROJECTED:
            raise ValueError(f"unclassified file: {relative}")
        else:
            yield relative, item


def projected_bytes(path):
    source = path.read_text(encoding="utf-8")
    if path.suffix == ".json":
        json.loads(source)
    elif path.suffix == ".toml":
        tomllib.loads(source)
    return sum(len(character.encode("utf-8")) for character in source if not character.isspace())


def measure(root, sources):
    result = subprocess.run(
        ["bca", "metrics", "--no-config", "--no-ignore", "--no-skip-generated",
         "--warnings", "--report-skipped", "--metrics", "tokens", "-O", "json",
         "--paths-from", "-"],
        input="".join(f"./{path}\n" for path in sources), cwd=root,
        text=True, capture_output=True, check=True,
    )
    if result.stderr.strip():
        raise ValueError(result.stderr.strip())
    counted = {}
    for line in result.stdout.splitlines():
        row = json.loads(line)
        path = Path(row["name"]).as_posix()
        tokens = row["metrics"]["tokens"]["tokens"]
        if path in counted or type(tokens) is not int or tokens < 0:
            raise ValueError(f"invalid or duplicate metric: {path}")
        counted[path] = tokens
    missing = sorted(set(sources) - counted.keys())
    extra = sorted(counted.keys() - set(sources))
    if missing or extra:
        raise ValueError(f"inventory and output differ: missing={missing}, extra={extra}")
    return counted


def count_files(root):
    code, projection, expected = [], {}, {}
    with tempfile.TemporaryDirectory(prefix="mfp-budget-") as directory:
        scratch = Path(directory)
        for relative, path in inventory(root, root):
            if path.suffix in CODE:
                code.append(relative)
                continue
            proxy = f"{len(projection)}.ts"
            expected[proxy] = projected_bytes(path)
            (scratch / proxy).write_bytes(b"x\n" * expected[proxy])
            projection[proxy] = relative
        if not code:
            raise ValueError("source inventory is empty")
        counted = measure(root, code)
        if projection:
            metrics = measure(scratch, projection)
            if metrics != expected:
                raise ValueError("BCA projection count changed")
            counted.update({projection[path]: count for path, count in metrics.items()})
    return dict(sorted(counted.items()))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parent)
    args = parser.parse_args()
    try:
        if args.root.is_symlink():
            raise ValueError("source root must not be a symlink")
        root = args.root.resolve(strict=True)
        policy = tomllib.loads(Path(__file__).with_name("budget.toml").read_text())
        if policy["project_cap"] != CAP or type(policy["project_cap"]) is not int:
            raise ValueError(f"plugin cap must be {CAP}")
        version = policy["bca_version"]
        banner = subprocess.check_output(["bca", "--version"], text=True, cwd=root)
        if version != "2.6.0" or not re.match(rf"^bca {re.escape(version)}(?:\s|$)", banner):
            raise ValueError(f"required bca 2.6.0, found {banner.strip()}")
        files = count_files(root)
        actual = sum(files.values())
        typescript = sum(count for path, count in files.items() if Path(path).suffix in {".ts", ".tsx"})
        generated = files.get(GENERATED_TYPES, 0)
        print(json.dumps({
            "bca_version": version,
            "files": files,
            "projected_tokens": sum(count for path, count in files.items() if Path(path).suffix in PROJECTED),
            "typescript_tokens": typescript,
            "handwritten_typescript_tokens": typescript - generated,
            "generated_typescript_tokens": generated,
            "project_tokens": actual,
            "project_cap": CAP,
            "remaining_tokens": CAP - actual,
        }, indent=2))
        return 0 if actual <= CAP else 2
    except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError) as error:
        print(getattr(error, "stderr", None) or str(error), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
