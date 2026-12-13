"""Fail closed if source inventory and BCA output differ."""

import argparse
import json
from pathlib import Path
import re
import subprocess
import sys
import tomllib


CODE = {".py", ".sh"}
DATA = {".json", ".md", ".toml"}
NAMED = {".gitignore"}


def inventory(root):
    sources = []
    for item in sorted(root.rglob("*")):
        relative = item.relative_to(root).as_posix()
        if item.is_symlink() or "\n" in relative or "\r" in relative:
            raise ValueError(f"unsupported path: {relative!r}")
        if item.is_dir():
            continue
        if not item.is_file():
            raise ValueError(f"unsupported file type: {relative}")
        if item.suffix in CODE:
            sources.append(relative)
        elif item.suffix == ".json":
            json.loads(item.read_text())
        elif item.suffix == ".toml":
            tomllib.loads(item.read_text())
        elif item.suffix not in DATA and item.name not in NAMED:
            raise ValueError(f"unclassified file: {relative}")
    if not sources:
        raise ValueError("source inventory is empty")
    return sources


def measure(root, sources, version):
    banner = subprocess.check_output(["bca", "--version"], cwd=root, text=True)
    if not re.match(rf"^bca {re.escape(version)}(?:\s|$)", banner):
        raise ValueError(f"required bca {version}, found {banner.splitlines()[0]}")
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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parent)
    args = parser.parse_args()
    try:
        root = args.root.resolve()
        policy = tomllib.loads((Path(__file__).resolve().parent / "budget.toml").read_text())
        cap, first, second, tools, diagnostic, comparison, native, query_diagnostic, baseline, plan = (policy[k] for k in
            ("project_cap", "media_reserved", "media_phase2_reserved", "supplemental_tools_reserved",
             "local_diagnostic_tokens", "comparison_reserved", "native_reserved", "query_diagnostic_tokens",
             "query_baseline_tokens", "query_growth_plan"))
        native_plan = policy["native3a_growth_plan"]
        external = (first, second, tools, diagnostic, comparison, native, query_diagnostic)
        if any(type(value) is not int or value < 0 for value in (cap, baseline, plan, native_plan, *external)):
            raise ValueError("invalid project cap or external reserve")
        reserved = sum(external)
        if reserved >= cap:
            raise ValueError("external reserve reaches the project cap")
        module = cap - reserved
        files = measure(root, inventory(root), policy["bca_version"])
        actual = sum(files.values())
        native_python = sum(count for path, count in files.items() if path.startswith("native3a/"))
        query_growth = actual - native_python - baseline + query_diagnostic
        print(json.dumps({
            "bca_version": policy["bca_version"],
            "files": dict(sorted(files.items())),
            "module_tokens": actual,
            "module_cap": module,
            "reserved_media_tokens": first + second,
            "reserved_media_phase1_tokens": first,
            "reserved_media_phase2_tokens": second,
            "reserved_supplemental_tools_tokens": tools,
            "local_diagnostic_tokens": diagnostic,
            "reserved_comparison_tokens": comparison,
            "reserved_native_tokens": native,
            "native_python_tokens": native_python,
            "native3a_growth_plan": native_plan,
            "query_diagnostic_tokens": query_diagnostic,
            "query_net_growth": query_growth,
            "query_growth_plan": plan,
            "project_tokens": actual + reserved,
            "project_cap": cap,
            "remaining_tokens": module - actual,
        }, indent=2))
        return 0 if actual <= module and query_growth <= plan else 2
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        print(getattr(error, "stderr", None) or str(error), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
