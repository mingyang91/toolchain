import {spawnSync} from "node:child_process";
import {mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {extname, join} from "node:path";
import {fileURLToPath} from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
const productSyntax = new Map([[".ts", "ts"], [".js", "js"], [".mjs", "js"], [".sh", "bash"]]);
const projected = new Set([".html", ".css", ".md", ".json"]);
const cap = 200000;

function* files(relative = "") {
  for (const entry of readdirSync(join(root, relative), {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(relative, entry.name);
    if (entry.isDirectory()) yield* files(path);
    else if (entry.isFile()) yield path;
    else throw new Error(`Non-regular entry: ${path}`);
  }
}

function bca(args, cwd) {
  const result = spawnSync("bca", args, {cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024});
  if (result.error || result.status !== 0 || result.stderr.trim()) {
    throw new Error(result.error?.message || result.stderr.trim() || "BCA failed");
  }
  return result.stdout;
}

function count(path, language, cwd) {
  const result = JSON.parse(bca(["-w", "metrics", "--no-config", "--no-ignore",
    "--no-skip-generated", "-l", language, "-O", "json", path], cwd));
  const length = result.metrics?.tokens?.tokens;
  if (result.name !== path || !Number.isSafeInteger(length) || length < 0) {
    throw new Error(`Missing BCA measurement: ${path}`);
  }
  return length;
}

const temp = mkdtempSync(join(tmpdir(), "mfp-budget-"));
try {
  if (bca(["--version"], temp).split("\n", 1)[0] !== "bca 2.6.0") throw new Error("BCA 2.6.0 required");
  const rows = [];
  for (const path of files()) {
    const extension = extname(path);
    const language = productSyntax.get(extension);
    if (language) {
      rows.push({path, tokens: count(join(root, path), language, temp)});
    } else {
      if (!projected.has(extension)) throw new Error(`Unclassified file: ${path}`);
      const content = readFileSync(join(root, path), "utf8");
      if (extension === ".json") JSON.parse(content);
      const bytes = Buffer.byteLength(content.replace(/\s/gu, ""));
      writeFileSync(join(temp, "projection.js"), "x\n".repeat(bytes));
      // Each bare identifier contributes one BCA token.
      const tokens = count(join(temp, "projection.js"), "js", temp);
      if (tokens !== bytes) throw new Error(`Incomplete projection: ${path} (${tokens}/${bytes})`);
      rows.push({path, tokens});
    }
  }
  const sum = predicate => rows.filter(predicate).reduce((total, row) => total + row.tokens, 0);
  const total = sum(() => true);
  const typescript = sum(row => row.path.endsWith(".ts"));
  const generated = sum(row => row.path.endsWith(".generated.ts"));
  console.log(JSON.stringify({cap, total, remaining: cap - total, typescript, generated, handwritten: typescript - generated, files: rows}, null, 2));
  if (total > cap) process.exitCode = 2;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  rmSync(temp, {recursive: true, force: true});
}
