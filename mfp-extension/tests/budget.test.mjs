import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {copyFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "mfp-budget-test-"));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const script = join(directory, "budget.mjs");
  copyFileSync(new URL("../budget.mjs", import.meta.url), script);
  return {
    directory,
    write: (name, text) => writeFileSync(join(directory, name), text),
    gate: env => spawnSync(process.execPath, [script], {encoding: "utf8", env}),
  };
}

test("counts untracked and generated files", t => {
  const f = fixture(t);
  f.write("extra.generated.ts", "// @generated\nexport interface Data { value: number; label: string; }\n");
  const run = f.gate();
  assert.equal(run.status, 0, run.stderr);
  const path = join(f.directory, "extra.generated.ts");
  const measured = spawnSync("bca", ["metrics", "--no-config", "--no-skip-generated",
    "-l", "ts", "-O", "json", path], {encoding: "utf8"});
  assert.equal(measured.status, 0, measured.stderr);
  const metrics = JSON.parse(measured.stdout).metrics;
  assert.notEqual(metrics.tokens.tokens, metrics.halstead.length);
  assert.equal(JSON.parse(run.stdout).generated, metrics.tokens.tokens);
});

test("fails on unclassified and non-regular entries", t => {
  const f = fixture(t);
  f.write("unknown.ext", "data");
  assert.match(f.gate().stderr, /Unclassified file/);
  rmSync(join(f.directory, "unknown.ext"));
  symlinkSync("budget.mjs", join(f.directory, "ignored.mjs"));
  assert.match(f.gate().stderr, /Non-regular entry/);
});

test("fails on malformed metadata and unavailable BCA", t => {
  const f = fixture(t);
  f.write("invalid.json", "{");
  assert.equal(f.gate().status, 1);
  assert.match(f.gate({PATH: f.directory}).stderr, /ENOENT/);
});

test("rejects the actual 200000 cap", t => {
  const f = fixture(t);
  f.write("large.md", "x".repeat(200001));
  const run = f.gate();
  assert.equal(run.status, 2, run.stderr);
  assert.ok(JSON.parse(run.stdout).total > 200000);
});

test("rejects a successful BCA response with no token metric", t => {
  const f = fixture(t);
  // Keep the fake executable outside the tree traversed by the gate.
  const tools = mkdtempSync(join(tmpdir(), "mfp-bca-test-"));
  t.after(() => rmSync(tools, {recursive: true, force: true}));
  const stub = '#!' + process.execPath + '\nconsole.log(process.argv[2] === "--version" ? "bca 2.6.0" : "{}");\n';
  writeFileSync(join(tools, "bca"), stub, {mode: 0o700});
  const run = f.gate({PATH: tools});
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Missing BCA measurement/);
});
