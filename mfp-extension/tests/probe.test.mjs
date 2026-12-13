import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {test} from "node:test";

const compiled = process.env.MFP_UNPACKED;
if (!compiled) throw new Error("set MFP_UNPACKED to the unpacked build directory");
const {shallow} = await import(pathToFileURL(resolve(compiled, "probe.js")));
const {classify, hostPattern, httpOrigin, parseSource} = await import(pathToFileURL(resolve(compiled, "media.js")));
const {isVerdict} = await import(pathToFileURL(resolve(compiled, "protocol.generated.js")));

const byteLimit = 262144;
const mime = {"content-type": "image/bmp"};

function bodyOf(bytes, fail = false) {
  return new ReadableStream({
    type: "bytes",
    pull(controller) {
      if (bytes.byteLength) {
        const length = Math.min(bytes.byteLength, 4096);
        const chunk = bytes.slice(0, length);
        bytes = bytes.slice(length);
        controller.enqueue(chunk);
      } else if (fail) controller.error(new Error("closed early"));
      else if (controller.byobRequest) {
        controller.close();
        controller.byobRequest.respond(0);
      } else controller.close();
    },
  });
}

function mock({length = 300000, first = 3, received, status = 206, fail = false,
               headHeaders = {}, getHeaders = {}, stopAfterHead = false, lookupResult = "hit"} = {}) {
  const expected = Math.min(byteLimit, length);
  const data = new Uint8Array(received ?? expected).fill(first);
  const methods = [], queries = [];
  const fetcher = async (_source, init) => {
    methods.push(init.method);
    assert.equal(init.redirect, "manual");
    assert.equal(init.credentials, "omit");
    assert.equal(init.referrerPolicy, "no-referrer");
    if (init.method === "HEAD") {
      return new Response(null, {headers: {...mime, "content-length": length, ...headHeaders}});
    }
    assert.equal(init.headers.Range, `bytes=0-${expected - 1}`);
    return new Response(bodyOf(data, fail), {status, headers: {...mime, "content-length": expected,
      "content-range": `bytes 0-${expected - 1}/${length}`, ...getHeaders}});
  };
  const run = () => shallow({source: new URL("http://127.0.0.1:12345/test.bmp"), media: "image",
    signal: new AbortController().signal, authorized: async () => !stopAfterHead || methods.length === 0, fetcher,
    lookup: async (size, digest) => { queries.push({size, digest}); return lookupResult; }});
  return {run, data, queries, methods};
}

test("bounded shallow hit, exact short body and role passthrough", async () => {
  for (const [length, lookupResult] of [[300000, "hit"], [229, "miss"], [100, "source_alias"], [100, "legacy_hit"]]) {
    const {run, data, queries, methods} = mock({length, lookupResult});
    const result = await run();
    assert.deepEqual(result, {code: lookupResult, requests: 2, bytes: Math.min(length, byteLimit)});
    assert.deepEqual(methods, ["HEAD", "GET"]);
    assert.deepEqual(queries, [{size: length, digest: createHash("sha256").update(data).digest("hex")}]);
  }
});

test("same prefix with two lengths stays distinct", async () => {
  const left = mock({length: 300001}), right = mock({length: 300002});
  await left.run();
  await right.run();
  assert.equal(left.queries[0].digest, right.queries[0].digest);
  assert.notEqual(left.queries[0].size, right.queries[0].size);
});

test("does not read ignored Range, forbidden, redirect or encoded responses", async () => {
  for (const [inputs, code, requests] of [
    [{status: 200}, "range_ignored", 2], [{status: 403}, "source_denied", 2],
    [{status: 307}, "redirect", 2], [{getHeaders: {"content-encoding": "gzip"}}, "encoded", 2],
    [{headHeaders: {"content-length": "junk"}}, "size_unknown", 1],
    [{headHeaders: {"content-type": "application/dash+xml"}}, "dash", 1],
    [{getHeaders: {"content-range": "bytes 0-10/300000"}}, "range_invalid", 2],
    [{stopAfterHead: true}, "source_denied", 1],
  ]) {
    const {run, queries} = mock(inputs);
    assert.deepEqual(await run(), {code, requests, bytes: 0});
    assert.equal(queries.length, 0);
  }
});

test("reports actual partial or excess bytes and never looks up failed bodies", async () => {
  for (const [received, fail, code, actual] of [
    [4160, false, "short_body", 4160], [4160, true, "short_body", 4160],
    [byteLimit + 128, false, "range_invalid", byteLimit + 1],
  ]) {
    const {run, queries} = mock({received, fail});
    assert.deepEqual(await run(), {code, requests: 2, bytes: actual});
    assert.equal(queries.length, 0);
  }
});

test("distinguishes a timed-out request from a miss", async () => {
  const result = await shallow({source: new URL("https://test.invalid/i.bmp"), media: "image",
    signal: new AbortController().signal, authorized: async () => true,
    lookup: async () => { throw new Error("unexpected lookup"); }, timeout: 5,
    fetcher: async (_source, init) => await new Promise((_, reject) => {
      const watchdog = setTimeout(() => reject(new Error("watchdog")), 100);
      init.signal.addEventListener("abort", () => { clearTimeout(watchdog); reject(init.signal.reason); }, {once: true});
    }),
  });
  assert.deepEqual(result, {code: "timeout", requests: 1, bytes: 0});
});

test("type and permission patterns are exact, playlists and pieces stay distinct", () => {
  assert.equal(classify(new URL("https://test.invalid/path.m3u8?secret=value"), null), "hls");
  assert.equal(classify(new URL("https://test.invalid/path"), "application/dash+xml; charset=utf-8"), "dash");
  assert.equal(classify(new URL("https://test.invalid/path.m4s"), "video/mp4"), "segment");
  assert.equal(classify(new URL("https://test.invalid/icon.ico"), "image/png"), undefined);
  assert.equal(parseSource("https://user:secret@test.invalid/"), undefined);
  assert.equal(httpOrigin("blob:https://test.invalid/abcdef"), undefined);
  assert.equal(hostPattern("http://127.0.0.1:8000"), "http://127.0.0.1/*");
});

test("native reply must match the exact keys, status and request ID", () => {
  const id = "01234567-89ab-cdef-abcd-0123456789ab";
  const verdict = {version: 1, op: "verdict", status: "source_alias", request_id: id};
  assert.equal(isVerdict(verdict, id), true);
  assert.equal(isVerdict({...verdict, url: "https://test.invalid"}, id), false);
  assert.equal(isVerdict({...verdict, status: "unrecognized"}, id), false);
  assert.equal(isVerdict(verdict, "wrong"), false);
});
