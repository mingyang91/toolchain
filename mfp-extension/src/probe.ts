import {PREFIX_BYTES, type VerdictStatus} from "./protocol.generated.js";
import {classify, hash, isStream, type Media} from "./media.js";

export type Stop = VerdictStatus | "redirect" | "size_unknown" | "range_ignored" | "range_invalid" |
  "encoded" | "short_body" | "unexpected_media" | "fetch_failed" | "source_denied" |
  "hls" | "dash" | "segment" | "protected" | "canceled";

export interface ProbeResult {
  code: Stop;
  requests: number;
  bytes: number;
}

interface Inputs {
  source: URL;
  media: Media;
  signal: AbortSignal;
  authorized: () => Promise<boolean>;
  lookup: (size: number, digest: string, signal: AbortSignal) => Promise<VerdictStatus>;
  fetcher?: typeof fetch;
  timeout?: number;
}

function checkHeadOrRange(response: Response, source: URL, media: Media): Stop | undefined {
  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) return "redirect";
  if (response.status === 401 || response.status === 403 || response.status === 407) return "source_denied";
  const kind = classify(source, response.headers.get("content-type"));
  if (isStream(kind)) return kind;
  const encoding = response.headers.get("content-encoding");
  if (encoding && encoding.toLowerCase() !== "identity") return "encoded";
  const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (response.ok && kind !== media && mime !== "application/octet-stream") return "unexpected_media";
}

function sizeOf(value: string | null): number | undefined {
  if (!value || !/^[1-9][0-9]{0,15}$/.test(value)) return;
  const size = Number(value);
  return Number.isSafeInteger(size) ? size : undefined;
}

function discard(response: Response): void {
  if (response.body) void response.body.cancel().catch(() => undefined);
}

export async function shallow(inputs: Inputs): Promise<ProbeResult> {
  const {source, media, authorized, lookup} = inputs;
  const original = inputs.signal;
  const deadline = AbortSignal.timeout(inputs.timeout ?? 6000);
  const signal = AbortSignal.any([original, deadline]);
  const fetcher = inputs.fetcher ?? fetch;
  let requests = 0;
  let bytes = 0;
  let reading = false;
  const stop = (code: Stop): ProbeResult => ({code, requests, bytes});
  const get = async (method: "HEAD" | "GET", range?: string): Promise<Response | undefined> => {
    if (!await authorized()) return;
    signal.throwIfAborted();
    requests++;
    return await fetcher(source.href, {
      method, signal, redirect: "manual", credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store",
      headers: range ? {Range: range} : undefined,
    });
  };
  try {
    const head = await get("HEAD");
    if (!head) return stop("source_denied");
    discard(head);
    const headStop = checkHeadOrRange(head, source, media);
    if (headStop) return stop(headStop);
    if (head.status !== 200) return stop("fetch_failed");
    const size = sizeOf(head.headers.get("content-length"));
    if (size === undefined) return stop("size_unknown");
    const limit = Math.min(size, PREFIX_BYTES);
    const range = await get("GET", `bytes=0-${limit - 1}`);
    if (!range) return stop("source_denied");
    const rangeStop = checkHeadOrRange(range, source, media);
    const length = range.headers.get("content-length");
    const etag = head.headers.get("etag");
    const rangeEtag = range.headers.get("etag");
    if (rangeStop || range.status !== 206 || !range.body ||
        range.headers.get("content-range") !== `bytes 0-${limit - 1}/${size}` ||
        (length !== null && sizeOf(length) !== limit) || (etag && rangeEtag && etag !== rangeEtag)) {
      discard(range);
      return stop(rangeStop ?? (range.status === 200 ? "range_ignored" : "range_invalid"));
    }
    reading = true;
    const reader = range.body.getReader({mode: "byob"});
    const prefix = new Uint8Array(limit);
    try {
      while (bytes < limit) {
        const data = await reader.read(new Uint8Array(Math.min(16384, limit - bytes)));
        if (data.done) return stop("short_body");
        prefix.set(data.value, bytes);
        bytes += data.value.byteLength;
      }
      const extra = await reader.read(new Uint8Array(1));
      if (!extra.done) {
        bytes += extra.value.byteLength;
        return stop("range_invalid");
      }
    } finally {
      void reader.cancel().catch(() => undefined);
    }
    reading = false;
    const digest = await hash(prefix);
    if (!await authorized()) return stop("source_denied");
    original.throwIfAborted();
    return stop(await lookup(size, digest, original));
  } catch {
    if (original.aborted) return stop("canceled");
    if (deadline.aborted) return stop("timeout");
    return stop(reading ? "short_body" : "fetch_failed");
  }
}
