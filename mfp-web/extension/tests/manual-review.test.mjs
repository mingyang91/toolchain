import assert from "node:assert/strict";
import {resolve} from "node:path";
import {test} from "node:test";
import {pathToFileURL} from "node:url";

const unpacked = process.env.MFP_UNPACKED;
const load = (name) => import(pathToFileURL(resolve(unpacked, name)));
const {manualReview, validManualReview} = await load("manual-review.js");
const confirmed = "2026-01-01T00:00:00.000Z";

test("manual review compares whole known sizes and has a strict independent payload", () => {
  assert.equal(manualReview(800, 700, confirmed).size_preference, "b");
  assert.equal(manualReview(700, 800, confirmed).size_preference, "a");
  assert.equal(manualReview(800, 800, confirmed).size_preference, "equal");
  assert.equal(manualReview(800, undefined, confirmed).size_preference, "unknown");
  assert.equal(manualReview(null, 800, confirmed).size_preference, "unknown");
  assert.equal(manualReview(800, 0, confirmed).b_file_bytes, null);
  assert.throws(() => manualReview(800, 700, "2026-02-30T10:30:00.000Z"));
  const recorded = manualReview(800, 700, confirmed);
  assert.ok(validManualReview(recorded));
  assert.equal(validManualReview({...recorded, b_file_bytes: null}), false);
  assert.equal(validManualReview({...recorded, size_preference: "a"}), false);
  assert.equal(validManualReview({...recorded, sample_bytes: 103}), false);
});

test("verified whole sizes for blind cases 05, 10, 13 in both directions", () => {
  for (const [name, a, b, winner] of [
    ["05", 86662, 86167, "b"],
    ["10", 55523, 56370, "a"],
    ["13", 79314, 79005, "b"],
  ]) {
    for (const [l, r, left, right] of [
      [a, b, "a", "b"],
      [b, a, "b", "a"],
    ]) {
      const result = manualReview(l, r, confirmed);
      assert.equal(result.size_preference === "a" ? left : right, winner, name);
      assert.equal(result.confirmed_at, confirmed);
      assert.equal(manualReview(null, r, confirmed).size_preference, "unknown");
      assert.equal(manualReview(l, l, confirmed).size_preference, "equal");
    }
  }
});
