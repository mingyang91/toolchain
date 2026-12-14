import {execFileSync} from "node:child_process";
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join, resolve, sep} from "node:path";
import {fileURLToPath} from "node:url";
import {parseArgs} from "node:util";

const root = fileURLToPath(new URL("../", import.meta.url));
const {values: args} = parseArgs({options: {check: {type: "boolean"}, output: {type: "string"}}});
if (Boolean(args.check) === Boolean(args.output)) throw new Error("Specify --check or --output");
const repository = realpathSync(join(root, ".."));
const output = args.output && resolve(args.output);
const parent = output ? realpathSync(dirname(output)) : realpathSync(tmpdir());
if (parent === repository || parent.startsWith(repository + sep))
  throw new Error("Use an output directory outside the source tree");
if (output && lstatSync(output, {throwIfNoEntry: false})) throw new Error("Output already exists");

const assets = ["manifest.json", "review/index.html", "review/review.css", "comparison.css", "ui.css"];
const scripts = [
  "comparison-ui.js",
  "manual-review.js",
  "native.js",
  "preflight.js",
  "preflight-ui.js",
  "review-format.js",
  "review-media.js",
  "review.js",
];
const temp = mkdtempSync(join(parent, ".mfp-build-"));
try {
  const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
  if (manifest.manifest_version !== 3) throw new Error("Expected a Manifest V3 extension");
  execFileSync("tsc", ["--project", join(root, "tsconfig.json"), "--outDir", temp], {stdio: "inherit"});
  const keys = [
    "manifest_version",
    "name",
    "description",
    "version",
    "minimum_chrome_version",
    "permissions",
    "incognito",
    "options_ui",
    "content_security_policy",
  ];
  if (
    Object.keys(manifest).some((k) => !keys.includes(k)) ||
    manifest.incognito !== "not_allowed" ||
    JSON.stringify(manifest.permissions) !== '["nativeMessaging"]' ||
    manifest.options_ui?.page !== "review/index.html" ||
    manifest.options_ui.open_in_tab !== true ||
    !manifest.content_security_policy?.extension_pages?.includes("connect-src 'none'")
  )
    throw new Error("Expected a local-only review manifest");
  if (readdirSync(temp).sort().join() !== scripts.sort().join()) throw new Error("Unexpected runtime modules");
  mkdirSync(join(temp, "review"));
  for (const path of assets) {
    if (!lstatSync(join(root, path)).isFile()) throw new Error("Invalid asset");
    cpSync(join(root, path), join(temp, path));
  }
  if (output) renameSync(temp, output);
} finally {
  rmSync(temp, {recursive: true, force: true});
}
