export type Media = "image" | "video";
export type NetworkKind = Media | "hls" | "dash" | "segment";
export type HitAction = "skip" | "prompt" | "continue";
export type SiteAction = HitAction | "inherit";

export interface Settings {
  defaultAction: HitAction;
  sites: Record<string, SiteAction>;
}

export const CONTENT_LIMIT = 20;

export function parseSource(value: unknown): URL | undefined {
  if (typeof value !== "string" || value.length > 4096) return;
  try {
    const url = new URL(value);
    if (!["https:", "http:", "blob:"].includes(url.protocol) || url.username || url.password) return;
    url.hash = "";
    return url;
  } catch {
    return;
  }
}

export function httpOrigin(value: unknown): string | undefined {
  const source = parseSource(value);
  if (source && source.protocol !== "blob:") return source.origin;
}

export function hostPattern(origin: string): string {
  const url = new URL(origin);
  return `${url.protocol}//${url.hostname}/*`;
}

export function classify(url: URL, mime: string | null): NetworkKind | undefined {
  const path = url.pathname.toLowerCase();
  const type = (mime ?? "").split(";")[0].trim().toLowerCase();
  if (path.endsWith(".m3u8") || ["application/vnd.apple.mpegurl", "application/x-mpegurl", "audio/mpegurl", "audio/x-mpegurl"].includes(type)) return "hls";
  if (path.endsWith(".mpd") || type === "application/dash+xml") return "dash";
  if (/\.(?:m4s|m4a|cmfv|cmfa|ts|aac)$/.test(path) || ["video/iso.segment", "audio/iso.segment", "video/mp2t"].includes(type)) return "segment";
  if (type.startsWith("video/")) return "video";
  if (type.startsWith("image/") && type !== "image/x-icon" && !path.endsWith(".ico")) return "image";
}

export function isStream(kind: NetworkKind | undefined): kind is "hls" | "dash" | "segment" {
  return kind === "hls" || kind === "dash" || kind === "segment";
}

export async function hash(bytes: BufferSource): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function isHitAction(value: unknown): value is HitAction {
  return value === "skip" || value === "prompt" || value === "continue";
}
