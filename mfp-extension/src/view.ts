import type {Media, NetworkKind, Settings, SiteAction} from "./media.js";
import type {Stop} from "./probe.js";

export type ResultCode = Stop | "checking" | "busy" | "interrupted" | "blob_unknown" |
  "blob_verified" | "blob_ambiguous" | "blob_candidate" | "network_video";

export interface Row {
  media: Media;
  code: ResultCode;
  requests?: number;
  bytes?: number;
  resourceIds?: string[];
  objectSlot?: number;
  localBytes?: number;
  site?: string;
  via?: NetworkKind;
}

export interface PopupState {
  authorized: boolean;
  action: Settings["defaultAction"];
  siteAction: SiteAction;
  rows: Row[];
}

export const labels: Record<ResultCode, string> = {
  hit: "疑似已收录（只依据大小和开头）",
  source_alias: "疑似见过此来源（只依据大小和开头）",
  legacy_hit: "疑似匹配索引条目（条目角色未知，只依据大小和开头）",
  miss: "浅查未命中",
  no_index: "本机索引不可用",
  permission_denied: "本机接口权限不足",
  timeout: "核验超时",
  host_unavailable: "本机宿主或服务未连接",
  backend_error: "本机索引查询失败",
  protocol_error: "本机接口协议异常",
  unsupported: "暂未开启更深核验",
  source_denied: "媒体源未授权或拒绝请求",
  redirect: "媒体源返回重定向，已停止",
  size_unknown: "媒体大小未知，已停止",
  range_ignored: "媒体源未遵守 Range，已停止",
  range_invalid: "媒体源返回错误的字节范围，已停止",
  encoded: "响应使用内容编码，已停止",
  short_body: "片头传输中断，已停止",
  unexpected_media: "响应类型无法确认，已停止",
  fetch_failed: "媒体请求失败，已停止",
  hls: "检测到 HLS 清单",
  dash: "检测到 DASH 清单",
  segment: "检测到流媒体片段",
  protected: "受保护",
  canceled: "页面或媒体已变化，核验停止",
  checking: "正在浅查",
  busy: "此页面达到浅查上限",
  interrupted: "浅查被中断",
  blob_verified: "内容吻合 · 同帧响应声明的 SHA-256、类型和大小一致",
  blob_unknown: "尚未找到此视频的来源",
  blob_ambiguous: "发现多个候选，无法确认视频来源",
  blob_candidate: "同一帧发现唯一媒体候选，关联待确认",
  network_video: "已观察到视频响应，整件待确认",
};
