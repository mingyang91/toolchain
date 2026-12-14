export type ManualReview = {
  status: "visually_indistinguishable";
  confirmed_at: string;
  a_file_bytes: number | null;
  b_file_bytes: number | null;
  size_preference: "a" | "b" | "equal" | "unknown";
};

export function utc(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}

function known(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function manualReview(a: unknown, b: unknown, confirmed_at: string): ManualReview {
  if (!utc(confirmed_at)) throw new Error("Manual confirmation requires an exact UTC instant");
  const left = known(a) ? a : null;
  const right = known(b) ? b : null;
  const size_preference =
    left === null || right === null ? "unknown" : left === right ? "equal" : left < right ? "a" : "b";
  return {status: "visually_indistinguishable", confirmed_at, a_file_bytes: left, b_file_bytes: right, size_preference};
}

export function validManualReview(value: unknown): value is ManualReview {
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).sort().join() !== "a_file_bytes,b_file_bytes,confirmed_at,size_preference,status"
  )
    return false;
  const row = value as ManualReview;
  if (
    row.status !== "visually_indistinguishable" ||
    !utc(row.confirmed_at) ||
    [row.a_file_bytes, row.b_file_bytes].some((size) => size !== null && !known(size))
  )
    return false;
  return row.size_preference === manualReview(row.a_file_bytes, row.b_file_bytes, row.confirmed_at).size_preference;
}
