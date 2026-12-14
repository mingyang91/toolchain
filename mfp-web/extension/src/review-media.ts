import {attention} from "./attention.js";
import {unambiguous, type Link, type Row} from "./native.js";
import {verify, observedEdge, complete, need, type Group, type Edge} from "./review-format.js";
import {manualReview} from "./manual-review.js";
import type {ComparisonPair} from "./comparison-ui.js";

export class NoPreview extends Error {}

export function manual(r: Row, time: string) {
  const {a, b, ta, tb} = r.binding;
  return {a, ta, b, tb, ...manualReview(r.left?.size, r.right?.size, time)};
}

export function frameLabel(r: Row, a: number, b: number, flip: boolean) {
  const left = r.left?.duration_ms,
    right = r.right?.duration_ms;
  if (r.relation === "screenshot") {
    need((left === 0 && right > 0 && a === 0 && b < right) || (right === 0 && left > 0 && b === 0 && a < left));
    return (flip ? right : left)
      ? "左侧视频 " + (flip ? b : a) + " ms · 右侧图片"
      : "左侧图片 · 右侧视频 " + (flip ? a : b) + " ms";
  }
  return !left && !right ? "对应图片" : "左 " + (flip ? b : a) + " ms · 右 " + (flip ? a : b) + " ms";
}

export async function compare(link: Link, g: Group, e: Edge, flip: boolean, signal: AbortSignal) {
  const r = observedEdge(g, e, await link.call("check", {binding:e.binding, revision:g.revision}));
  signal.throwIfAborted();
  const pairs: ComparisonPair[] = [];
  if (!unambiguous(r) || !r.accepted || !r.ticket || !r.frames?.length) {
    throw new NoPreview(attention(r) || "需要人工确认 · 缺少可复核的画面");
  }
  need(r.ticket && r.accepted === true && r.frames?.length > 0 && r.frames.length <= 3);
  const image = !r.left?.duration_ms && !r.right?.duration_ms;
  for (const [frame, [a, b]] of r.frames.entries()) {
    need([a, b].every((t) => Number.isSafeInteger(t) && t >= 0));
    const label = frameLabel(r, a, b, flip);
    if (
      !image &&
      !e.segments.some(({q, r}) => q[0] <= a && a < q[1] && r[0] <= b && b < r[1]) &&
      r.relation !== "screenshot"
    )
      continue;
    const photos = [];
    for (const side of ["a", "b"]) {
      const {ms, jpeg} = await link.call("preview", {ticket: r.ticket, frame, side, revision: g.revision}, signal);
      need(ms === (side === "a" ? a : b) && typeof jpeg === "string" && /^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(jpeg));
      photos.push("data:image/jpeg;base64," + jpeg);
    }
    if (flip) photos.reverse();
    pairs.push({
      part: frame,
      left: photos[0],
      right: photos[1],
      label,
    });
  }
  need(pairs.length >= (image || r.relation === "screenshot" ? 1 : 2));
  await verify(link, g, e);
  signal.throwIfAborted();
  return {pairs, r, partial: !complete(e), image};
}
