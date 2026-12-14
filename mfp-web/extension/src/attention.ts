import type {Row} from "./native.js";

// Describe uncertainty separately from the server's permission and acceptance
// checks. A warning cannot grant a decision, a frame or a match.
export function attention(row: Row): string {
  const parts = Array.isArray(row.segments) ? row.segments : [];
  const reasons: string[] = [];
  const relation = row.relation ?? row.binding?.relation;
  if (row.still != null) reasons.push("静止画面无法定位");
  else if (parts.some((s) => s?.hold != null)) reasons.push("含静止片段");
  if (row.ambiguity || row.ambiguous?.length) reasons.push("存在多个可能位置");
  if (parts.some((s) => s?.crop === true) || row.crop === true) reasons.push("画面有裁剪");
  const dirs = parts.map((s) => s?.orientation).concat(row.orientation);
  if (dirs.some((v) => Number.isInteger(v) && v > 0 && v <= 7 && v !== 4)) reasons.push("画面有旋转");
  if (dirs.some((v) => Number.isInteger(v) && v >= 4 && v <= 7)) reasons.push("画面有镜像");
  if (relation === "audio_only") reasons.push("仅有音频依据");
  if (relation === "partial" && !reasons.length) reasons.push("仅能确认局部画面");
  if (!reasons.length && (row.accepted === false || !["full","bytes","jpeg","contains","contained","screenshot"].includes(relation)))
    reasons.push("画面关系未确定");
  return reasons.length ? "需要人工确认 · " + reasons.join("、") : "";
}

export function caution(text: string) {
  const el = document.createElement("p");
  el.className = "attention";
  el.setAttribute("role", "status");
  el.textContent = text;
  return el;
}
