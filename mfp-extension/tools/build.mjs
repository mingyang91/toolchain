import {execFileSync} from "node:child_process";
import {cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, extname, join, resolve, sep} from "node:path";
import {fileURLToPath} from "node:url";
import {parseArgs} from "node:util";

const root = fileURLToPath(new URL("../", import.meta.url));
const {values: args} = parseArgs({options: {check: {type: "boolean"}, output: {type: "string"}}});
if (Boolean(args.check) === Boolean(args.output)) throw new Error("Specify --check or --output");
const repository = realpathSync(join(root, ".."));
const output = args.output && resolve(args.output);
const parent = output ? realpathSync(dirname(output)) : realpathSync(tmpdir());
if (parent === repository || parent.startsWith(repository + sep)) throw new Error("Use an output directory outside the source tree");
if (output && lstatSync(output, {throwIfNoEntry: false})) throw new Error("Output already exists");

function copyAssets(relative = "") {
  for (const entry of readdirSync(join(root, relative), {withFileTypes: true})) {
    const path = join(relative, entry.name);
    if (entry.isDirectory() && (relative || path === "review")) copyAssets(path);
    if (entry.isFile() && ([".html", ".css"].includes(extname(path)) || path === "manifest.json")) {
      mkdirSync(dirname(join(temp, path)), {recursive: true});
      cpSync(join(root, path), join(temp, path));
    }
  }
}

const temp = mkdtempSync(join(parent, ".mfp-build-"));
try {
  const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
  if (manifest.manifest_version !== 3) throw new Error("Expected a Manifest V3 extension");
  execFileSync("tsc", ["--project", join(root, "tsconfig.json"), "--outDir", temp], {stdio: "inherit"});
  copyAssets();
  for (const path of [manifest.background?.service_worker, manifest.action?.default_popup,
    manifest.options_page, manifest.options_ui?.page, manifest.side_panel?.default_path].filter(Boolean)) {
    if (resolve(temp, path) !== join(temp, path) || !readFileSync(join(temp, path)).length) throw new Error(`Invalid manifest asset: ${path}`);
  }
  if (output) renameSync(temp, output);
} finally {
  rmSync(temp, {recursive: true, force: true});
}
