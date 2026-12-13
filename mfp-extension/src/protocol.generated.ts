// @generated from media-fingerprint/native3a/protocol.schema.json (SHA-256 7bcffe4ecfbdb06ed960edd5c02a9a5c4900f56c275f3b94e092ab435fd62f0b)
export type Version = 1;
export type RequestId = string;
export interface LookupShallow {
  version: Version;
  request_id: RequestId;
  op: "lookup.shallow";
  size_bytes: number;
  prefix_sha256: string;
}
export interface SegmentPut {
  version: Version;
  request_id: RequestId;
  op: "segment.put";
  position: number;
  sequence: number;
  length: number;
  chunk: string;
}
export interface QueryDeep {
  version: Version;
  request_id: RequestId;
  op: "query.deep";
  media: "video" | "image";
  quality: boolean;
}
export type VerdictStatus = "hit" | "source_alias" | "legacy_hit" | "miss" | "no_index" | "permission_denied" | "timeout" | "host_unavailable" | "backend_error" | "protocol_error" | "unsupported";
export interface Verdict {
  version: Version;
  request_id: RequestId;
  op: "verdict";
  status: VerdictStatus;
}
export const HOST = "local.mfp.phase3a";
export const VERSION: Version = 1;
export const PREFIX_BYTES = 262144;
const statuses: readonly VerdictStatus[] = ["hit", "source_alias", "legacy_hit", "miss", "no_index", "permission_denied", "timeout", "host_unavailable", "backend_error", "protocol_error", "unsupported"];
const verdictKeys = ["op", "request_id", "status", "version"];
const verdictOp = "verdict";
const requestId = new RegExp("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$");
export function isVerdict(value: unknown, id: string): value is Verdict {
  if (!value || typeof value !== 'object') return false;
  const data = value as Record<string, unknown>;
  return Object.keys(data).sort().join(',') === verdictKeys.join(',') &&
    data.version === VERSION && data.op === verdictOp && data.request_id === id &&
    requestId.test(id) && statuses.some(status => status === data.status);
}
