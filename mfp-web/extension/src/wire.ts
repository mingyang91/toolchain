export const limit = 524288;
export const wireBytes = (data: unknown) => 4 + new TextEncoder().encode(JSON.stringify(data)).length;
export type Row = Record<string, any>;
export function isVerdict(value: unknown, id: string): value is Row {
  if (!value || typeof value !== "object") return false;
  const data = value as Row;
  const keys = Object.keys(data).sort().join(",");
  return (
    data.v === 2 &&
    data.id === id &&
    !!id &&
    wireBytes(data) <= limit &&
    ((data.ok === true &&
      keys === "id,ok,result,v" &&
      !!data.result &&
      typeof data.result === "object" &&
      !Array.isArray(data.result)) ||
      (data.ok === false && data.clear === true && keys === "clear,error,id,ok,v" && typeof data.error === "string"))
  );
}

export function unambiguous(row: Row) {
  if (row.relation === "screenshot" && ((row.frames?.length ?? 0) > 1 || (row.segments?.length ?? 0) > 1)) return false;
  return (
    row.still == null &&
    !row.ambiguity &&
    (row.ambiguous === undefined || (Array.isArray(row.ambiguous) && row.ambiguous.length === 0))
  );
}
