import {readFile} from "node:fs/promises";
import {resolve, join} from "node:path";
import assert from "node:assert/strict";

// Offline schema and direct evidence only. The extension always checks the live library too.
const [build, review, good, bad, manual] = process.argv.slice(2);
const {readReview, validateDecision, paths} = await import(join(resolve(build), "review-format.js"));
const read = (path) => readFile(path, "utf8");
const rows = async (path) => (await read(path)).trim().split("\n").map(JSON.parse);
const snapshot = readReview(await read(review));
const check = (row) =>
  validateDecision(
    snapshot.groups.find((g) => g.group === row.group),
    row,
  );
const positives = [...(await rows(good)), ...(manual ? await rows(manual) : [])];
for (const row of positives) check(row);
const negatives = bad ? await rows(bad) : [];
for (const row of negatives) assert.throws(() => check(row));
console.log({groups: snapshot.groups.length, valid: positives.length, rejected: negatives.length});
