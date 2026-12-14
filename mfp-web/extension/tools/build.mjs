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
const {values: args} = parseArgs({options: {check: {type: "boolean"}, web:{type:"boolean"}, output: {type: "string"}}});
if (Boolean(args.check) === Boolean(args.output)) throw new Error("Specify --check or --output");
const repository = realpathSync(join(root, ".."));
const output = args.output && resolve(args.output);
const parent = output ? realpathSync(dirname(output)) : realpathSync(tmpdir());
if (parent === repository || parent.startsWith(repository + sep))
  throw new Error("Use an output directory outside the source tree");
if (output && lstatSync(output, {throwIfNoEntry: false})) throw new Error("Output already exists");

const assets = ["manifest.json", "review/index.html", "review/review.css", "comparison.css", "ui.css"];
const scripts = [
  "attention.js",
  "choose.js",
  "comparison-ui.js",
  "manual-review.js",
  "native.js",
  "preflight.js",
  "preflight-ui.js",
  "review-format.js",
  "review-media.js",
  "review.js",
];
const webAssets=["web.css","panel.html","options.html","popup.html"];
const webModules=["content.js","worker.js","ui.js","playback.js","score.js","web-native.js","wire.js"];
const temp = mkdtempSync(join(parent, ".mfp-build-"));
try {
  const chosen = args.web ? "manifest.web.json" : "manifest.json";
  const manifest = JSON.parse(readFileSync(join(root, chosen), "utf8"));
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
  if(args.web){
    const extra=["optional_host_permissions","action","background","side_panel"];
    if (Object.keys(manifest).some(k=>![...keys,...extra].includes(k)) ||
        JSON.stringify(manifest.permissions)!=='["activeTab","nativeMessaging","scripting","sidePanel","storage"]' ||
        JSON.stringify(manifest.optional_host_permissions)!=='["http://*/*","https://*/*"]' ||
        manifest.incognito!=="not_allowed" || manifest.background.service_worker!=="worker.js" ||
        manifest.options_ui.page!=="options.html" || manifest.side_panel.default_path!=="panel.html" ||
        manifest.action.default_popup!=="popup.html") throw new Error("Unexpected web manifest");
    assets.splice(1,assets.length-1,...webAssets);
  } else if (
    Object.keys(manifest).some((k) => !keys.includes(k)) ||
    manifest.incognito !== "not_allowed" ||
    JSON.stringify(manifest.permissions) !== '["nativeMessaging"]' ||
    manifest.options_ui?.page !== "review/index.html" ||
    manifest.options_ui.open_in_tab !== true ||
    !manifest.content_security_policy?.extension_pages?.includes("connect-src 'none'")
  )
    throw new Error("Expected a local-only review manifest");
  if (readdirSync(temp).sort().join() !== scripts.concat(webModules).sort().join()) throw new Error("Unexpected runtime modules");
  if (!args.web) for (const file of webModules) rmSync(join(temp,file));
  if(args.web)for(const file of scripts)rmSync(join(temp,file));
  else mkdirSync(join(temp,"review"));
  for (const path of assets) {
    const input=path==="manifest.json"?chosen:path;
    if (!lstatSync(join(root, input)).isFile()) throw new Error("Invalid asset");
    cpSync(join(root, input), join(temp, path));
  }
  if (output) renameSync(temp, output);
} finally {
  rmSync(temp, {recursive: true, force: true});
}
