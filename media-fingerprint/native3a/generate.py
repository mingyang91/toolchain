"""Regenerate or verify the plugin TypeScript from the native JSON Schema."""

import argparse
import hashlib
import json
from pathlib import Path


HERE = Path(__file__).resolve().parent
OUTPUT = HERE.parents[1] / "mfp-extension/src/protocol.generated.ts"


def type_of(spec):
    if "$ref" in spec:
        return spec["$ref"].removeprefix("#/$defs/")
    if "const" in spec:
        return json.dumps(spec["const"])
    if "enum" in spec:
        return " | ".join(map(json.dumps, spec["enum"]))
    return {"string": "string", "integer": "number", "boolean": "boolean"}[spec["type"]]


def generate():
    source = (HERE / "protocol.schema.json").read_bytes()
    schema = json.loads(source)
    defs = schema["$defs"]
    lines = [f"// @generated from media-fingerprint/native3a/protocol.schema.json (SHA-256 {hashlib.sha256(source).hexdigest()})"]
    for name, spec in defs.items():
        if spec.get("type") == "object":
            lines.append(f"export interface {name} {{")
            assert not spec["additionalProperties"] and set(spec["required"]) == set(spec["properties"])
            lines.extend(f"  {key}: {type_of(prop)};" for key, prop in spec["properties"].items())
            lines.append("}")
        else:
            lines.append(f"export type {name} = {type_of(spec)};")
    lines.extend([
        f"export const HOST = {json.dumps(schema['x-host'])};",
        f"export const VERSION: Version = {defs['Version']['const']};",
        f"export const PREFIX_BYTES = {schema['x-prefix-bytes']};",
        f"const statuses: readonly VerdictStatus[] = {json.dumps(defs['VerdictStatus']['enum'])};",
        f"const verdictKeys = {json.dumps(sorted(defs['Verdict']['required']))};",
        f"const verdictOp = {type_of(defs['Verdict']['properties']['op'])};",
        f"const requestId = new RegExp({json.dumps(defs['RequestId']['pattern'])});",
        "export function isVerdict(value: unknown, id: string): value is Verdict {",
        "  if (!value || typeof value !== 'object') return false;",
        "  const data = value as Record<string, unknown>;",
        "  return Object.keys(data).sort().join(',') === verdictKeys.join(',') &&",
        "    data.version === VERSION && data.op === verdictOp && data.request_id === id &&",
        "    requestId.test(id) && statuses.some(status => status === data.status);",
        "}", "",
    ])
    return "\n".join(lines).encode("utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    generated = generate()
    if args.check:
        if not OUTPUT.is_file() or OUTPUT.read_bytes() != generated:
            parser.exit(1, "protocol.generated.ts differs; run generate.py\n")
    else:
        OUTPUT.parent.mkdir(parents=True, exist_ok=True)
        OUTPUT.write_bytes(generated)


if __name__ == "__main__":
    main()
