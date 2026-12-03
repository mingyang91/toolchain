type EscScope = 'current' | 'list';
type EscMode = 'close' | 'collapse';

interface Settings {
  hosts: string[];
  escScope: EscScope;
  mode: EscMode;
  /** 按标签页定位的空间音频；老版本存下来的设置里没有这一项，parseSettings 补默认值 */
  spatial: boolean;
  /** 头部追踪（Native Messaging 送进 AirPods 姿态）；默认关，host 不在时扩展照常工作 */
  headTracking: boolean;
  /** 空间音频的参照显示器（chrome.system.display 的 id）：它的中心算正前方；空串表示主显示器 */
  spatialRef: string;
}

/** 一帧头部姿态：q 为单位四元数 [w, x, y, z]（设备系 -Z 前、+Y 上），t 是 host 单调时钟秒数 */
interface PosePayload {
  q: number[] | null;
  t: number;
}

/** background -> content script 的姿态消息；q 为 null 表示复位到正前方 */
interface WsPoseMessage {
  type: 'ws-pose';
  q: number[] | null;
  t: number;
}

/** 四元数换算出来的设备系基向量，供 AudioListener 的 forward/up 使用 */
interface PoseBasis {
  q: [number, number, number, number];
  forward: [number, number, number];
  up: [number, number, number];
}

/** 姿态来自 AirPods（motion）还是合成轨迹（sim） */
type HeadSource = 'motion' | 'sim';

/** host 报告的「运动与健身」授权状态；sim 源固定 notRequired */
type HeadAuth = 'authorized' | 'denied' | 'restricted' | 'notDetermined' | 'notRequired' | 'unknown';

/** host -> 扩展的状态帧（{"type":"status","v":1,...}）校验后的内容；旧 host 不发这种帧 */
interface HostStatus {
  source: HeadSource;
  auth: HeadAuth;
  /** CMHeadphoneMotionManager.isDeviceMotionAvailable 当时的值，不代表硬件永久如此 */
  available: boolean;
  /** 耳机运动数据通道是否连着；host 还不知道时为 null */
  headphones: boolean | null;
  /** 系统给的最近一次错误文本，已限长；没有就是 null */
  error: string | null;
}

/** 头部追踪链路现在卡在哪一步；只由观察到的事实推出（见 shared.ts 的 headStatusOf） */
type HeadState =
  | 'off'            // 设置里关着
  | 'unsupported'    // 不是 macOS
  | 'connecting'     // 刚发起连接，还没有结果
  | 'no-host'        // Chrome 找不到 host 清单
  | 'forbidden'      // 清单的 allowed_origins 里没有这个扩展
  | 'host-failed'    // host 起不来、已退出，或其他断开原因
  | 'needs-auth'     // 状态帧 auth = notDetermined
  | 'unauthorized'   // 状态帧 auth = denied | restricted
  | 'unavailable'    // 状态帧 available = false
  | 'no-headphones'  // 状态帧 headphones = false
  | 'waiting'        // 连着，但最近没有姿态帧，也不属于上面几种
  | 'streaming';     // 最近 3 秒内有姿态帧

/** 后台回给 popup 的头部追踪状态（head-status / head-retry 的回复） */
interface HeadStatus {
  state: HeadState;
  /** streaming 时：最近 1 秒收到的姿态帧数 */
  hz?: number;
  /** 诊断文本，已限长：host 状态帧里的 error、断开时 Chrome 给的 lastError，或还没能发起连接的原因 */
  error?: string;
  /** 当前连接上 host 报过的姿态来源；旧 host 不报 */
  source?: HeadSource;
}

/** headStatusOf 的输入：后台此刻观察到的事实 */
interface HeadObservation {
  /** 设置里的头部追踪开关 */
  enabled: boolean;
  /** 是不是 macOS；还没查到时为 null */
  mac: boolean | null;
  /** 有没有打开的 Native Messaging 端口 */
  connected: boolean;
  /** 最近一次断开时的 lastError 原文（可能是空串，未限长）；还没有断开过为 null */
  failure: string | null;
  /** 当前端口打开了多久（毫秒）；没有端口时为 0 */
  connectedMs: number;
  /** 当前连接上最近一帧合法状态帧 */
  host: HostStatus | null;
  /** 当前连接上最近一帧姿态距今多久（毫秒）；还没有收到过为 null */
  poseAgeMs: number | null;
  /** 最近 1 秒收到的姿态帧数 */
  hz: number;
}

/** main-core 的头部姿态调试快照（只读普通值） */
interface HeadSnapshot {
  q: number[] | null;
  t: number | null;
  /** 收到并接受过多少帧，用于测更新频率 */
  frames: number;
  /** 最近一帧到达页面时的 performance.now()，用于端到端延迟估计 */
  lastArrival: number | null;
  hasCtx: boolean;
  forward: [number, number, number] | null;
  up: [number, number, number] | null;
}

/**
 * 页面（main-core）自己报的此刻的实际状态：弹窗打开时后台按需读一次，校验后才用（shared.ts 的 parsePageReport）。
 * 报的是现在是什么样，不是「收到过什么消息」
 */
interface PageReport {
  /** 音频图建起来没有（有没有 AudioContext） */
  graph: boolean;
  /** AudioContext 是不是在运行；没有音频图时为 false */
  running: boolean;
  /** 接进音频图的媒体元素个数 */
  media: number;
  /** 其中此刻在出声的（在播、没有静音、音量不为 0） */
  playing: number;
  /** 顶层页面里在出声、却没有接进音频图的媒体元素个数：它们的声音不经过扩展（内嵌框架里的看不到，不算） */
  bypass: number;
  /** 页面最近一次收到的方位分配是不是「开」 */
  on: boolean;
  /** 声像节点在不在 */
  panner: boolean;
  /** 页面收到的方位（度） */
  az: number;
  /** 声像节点此刻实际所在的水平方位（度，由节点的位置反推）；没有节点、或位置还在原点时为 null */
  at: number | null;
  /** 收到并接受过多少帧姿态（含复位） */
  poseFrames: number;
  /** 最近一帧姿态距今多久（毫秒）；没有收到过、或最近一次是复位时为 null */
  poseAgeMs: number | null;
  /** 听者朝向与最近一帧姿态要求的朝向相差多少度；没有音频图、或没有收到过姿态时为 null */
  turnErr: number | null;
}

/** 页面报告与分配对不上的原因 */
type SpatialMiss =
  | 'no-graph'     // 音频图没有建起来：这个页面的声音扩展没有接上
  | 'no-media'     // 音频图在，但一个媒体元素也没有接上
  | 'suspended'    // AudioContext 没有在运行
  | 'not-placed'   // 页面没有收到「开」的方位，或声像节点不在
  | 'elsewhere'    // 声像节点不在分配的方位上
  | 'bypass'       // 页面里有在出声的媒体没有接进音频图：那一部分声音不分左右
  | 'idle'         // 接上的媒体此刻都没有在播
  | 'stuck';       // 本该回到直连，页面里的声像节点却还在

/** 一个发声标签的页面确认结果：已生效、没有生效（带原因）、限定时间内没有回答 */
type SpatialConfirm =
  | { kind: 'ok' }
  | { kind: 'no'; reason: SpatialMiss; /** 页面里实际的方位（度）；不知道时不带 */ at?: number }
  | { kind: 'no-answer' };

/**
 * 后台看到的一个标签：扩展能不能进入这个页面（http/https 页面，并且读取没有被浏览器拒绝），
 * 以及它的页面报告（没有回答、或进不去时为 null）
 */
interface PageSeen {
  web: boolean;
  report: PageReport | null;
}

/** 屏幕上的一个矩形：DIP，与 chrome.windows 的 left/top、chrome.system.display 的 bounds 同一坐标系（原点在主显示器左上角） */
interface ScreenRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** 一块显示器（chrome.system.display.getInfo 里用得上的几项） */
interface DisplayLite {
  id: string;
  name: string;
  isPrimary: boolean;
  bounds: ScreenRect;
}

/** spatialPlan 的输入里的一个发声标签 */
interface SpatialPlanTab {
  id: number;
  windowId: number;
  index: number;
}

/** spatialPlan 的输入：开关、发声标签、它们所在窗口的位置、显示器布局、参照显示器和手动位置 */
interface SpatialPlanInput {
  enabled: boolean;
  /** 正在发声的标签，按后台的顺序（标签 index，再按窗口） */
  tabs: SpatialPlanTab[];
  /** 窗口 id -> 窗口在屏幕上的位置；查不到的窗口不带 */
  windows: Record<number, ScreenRect>;
  /** 显示器布局；扩展读不到时为空数组 */
  displays: DisplayLite[];
  /** 用户选的参照显示器 id；空串表示主显示器 */
  refId: string;
  /** 标签 id -> 用户拖出来的方位（度） */
  manual: Record<number, number>;
}

/** spatialPlan 给一个发声标签算出的位置 */
interface SpatialPlace {
  id: number;
  /** 要发给页面的方位（度）；不定位（直连）时为 null */
  az: number | null;
  /** 它所在窗口相对参照显示器中心的方向（度，未拉开、未被手动覆盖）；窗口位置不知道时为 null */
  raw: number | null;
  /** 用户拖出来的方位；没有手动设定、或开关关着时为 null */
  manual: number | null;
  /** 窗口中心落在哪块显示器上（给人看的名字）；不知道时为 null */
  screen: string | null;
}

/** spatialStatusOf 的输入里的一个发声标签 */
interface SpatialTabObservation extends PageSeen {
  /** 后台按当前窗口位置与手动设定算出的位置（spatialPlan 的结果） */
  plan: SpatialPlace;
  title: string;
  /** 是不是弹窗所在窗口的当前标签 */
  current: boolean;
  /**
   * 后台最近一次实际发给这个标签的方位：数字是方位（度），null 是直连；后台没有记录时不带
   * （service worker 被回收之后，记录要等下一次分配才有）
   */
  sent?: number | null;
}

/** spatialStatusOf 的输入：设置里的开关，和按分配顺序排好的发声标签 */
interface SpatialObservation {
  enabled: boolean;
  tabs: SpatialTabObservation[];
}

type SpatialMode =
  | 'off'       // 设置里关着
  | 'silent'    // 开着，没有标签在发声
  | 'single'    // 开着、有声音，但后台一路也没有定位（spatialPlan 开着时总会定位，留作兜底）：照直连核对
  | 'active';   // 开着、有声音：每一路（单路也是）按窗口方向或手动位置分配了方位

/** 一个发声标签的状态 */
interface SpatialTabStatus {
  /** 标签 id：弹窗拖动、复位时用它写手动位置 */
  id: number;
  /** 用户拖出来的方位；自动定位时为 null */
  manual: number | null;
  /** 窗口相对参照中心的方向；不知道时为 null */
  raw: number | null;
  /** 窗口所在的显示器；不知道时为 null */
  screen: string | null;
  title: string;
  current: boolean;
  web: boolean;
  /** 分配给它的方位（度）；不定位（直连）时为 null */
  az: number | null;
  confirm: SpatialConfirm;
}

/** 空间音频此刻的工作状态；只由观察到的事实推出（见 shared.ts 的 spatialStatusOf） */
interface SpatialStatus {
  state: SpatialMode;
  /** 在发声的标签数 */
  count: number;
  /** 其中页面确认与分配一致的个数 */
  confirmed: number;
  tabs: SpatialTabStatus[];
}

/** 头部追踪在弹窗所在窗口的当前标签里有没有用上 */
type HeadPageState =
  | 'off'            // 头部追踪关着
  | 'idle'           // 后台此刻没有在收姿态：卡在哪一步由状态行说
  | 'no-tab'         // 找不到当前标签
  | 'no-answer'      // 当前标签在限定时间内没有回答
  | 'not-received'   // 后台在收姿态，页面最近却没有收到
  | 'no-audio'       // 页面收到了，但没有声音经过扩展
  | 'suspended'      // 页面收到了，AudioContext 没有在运行
  | 'lagging'        // 页面收到了，听者朝向却没有跟上
  | 'following';     // 页面在按姿态更新听者朝向

interface HeadPageStatus {
  state: HeadPageState;
  /** no-answer 时：当前标签是不是普通网页 */
  web?: boolean;
}

/** headPageOf 的输入：后台的头部追踪状态，和当前标签（找不到为 null） */
interface HeadPageObservation {
  head: HeadStatus;
  tab: PageSeen | null;
}

/** 弹窗里的一句状态：文字和语气（ok 绿、bad 黄、空串是普通） */
interface StatusLine {
  text: string;
  tone: 'ok' | 'bad' | '';
}

/** 后台回给 popup 的 page-status：空间音频的工作状态，和头部追踪在当前标签里的确认 */
interface PageStatusReply {
  spatial: SpatialStatus;
  head: HeadPageStatus;
}

/** 后台发给标签页 content script 的方位分配；content 再转成 { __tc: 'place' } 给页面 */
interface WsPlaceMessage {
  type: 'ws-place';
  /** 是否在 gain 与限幅器之间插 panner；为假时回到直连 */
  on: boolean;
  /** 水平方位角（度）：0 是正前，负值在左；本版取值在 [-60, 60] */
  az: number;
  /** 仰角（度）：本版恒为 0 */
  el: number;
}

/** main-core 里一路接了 panner 的声音的位置快照（__wsSpatial 的返回值，必须能结构化克隆） */
interface SpatialPannerState {
  panningModel: string;
  channelCount: number;
  channelCountMode: string;
  rolloffFactor: number;
  x: number;
  y: number;
  z: number;
}

/** main-core 的空间音频调试快照 */
interface SpatialState {
  on: boolean;
  az: number;
  el: number;
  /** 每一个已接管媒体一条；没有插入 panner 时为空 */
  panners: SpatialPannerState[];
}

/** 后台回给 content script 的 spatial-hello 结果 */
interface SpatialReply {
  ok: boolean;
  on: boolean;
  az: number;
  error?: string;
  /** 新标签页启动时顺带补发的最新姿态；没有姿态时为 null */
  pose?: PosePayload | null;
}

/** 每个标签页发出的心跳：BroadcastChannel 与 chrome.storage 共用同一形状 */
interface Beat {
  id: string;
  db: number;
  ts: number;
  playing: number;
}

/** 存进 chrome.storage 的心跳条目，playing 在旧版本里可能缺失 */
interface BoardEntry {
  id: string;
  db: number;
  ts: number;
  playing?: number;
}

/** 对端状态：心跳 + 本地推导出的滞后窗口 */
interface Peer extends BoardEntry {
  lastDb?: number;
  audibleUntil?: number;
}

interface ClosedTab {
  url: string;
  title?: string;
  index: number;
}

/** 一次“收起”记下的整组标签 */
interface ClosedEntry {
  host: string;
  windowId: number;
  at: number;
  tabs: ClosedTab[];
}

interface SwitchedWindow {
  windowId: number;
  id: number;
  url?: string | null;
  created?: boolean;
  method?: string;
  ok: boolean;
  activeAfter?: string | null;
}

interface CollapseResult {
  ok: boolean;
  host?: string;
  mode?: EscMode;
  error?: string;
  count?: number;
  closed?: number;
  windows?: number;
  paused?: number;
  switched?: SwitchedWindow[];
  groups?: { windowId: number; groupId: number; collapsed: boolean; firstIndex: number | null }[];
}

interface RestoreResult {
  ok: boolean;
  host?: string;
  error?: string;
  restored?: number;
  groupId?: number | null;
}

interface LoudState {
  db: number;
  shown: number;
  gain: number;
  count: number;
  peers: number;
  media: number;
}

/** 工具栏图标的三种状态，优先级 muted > listed > normal */
type IconState = 'normal' | 'listed' | 'muted';

/** 全局暂停模式，存在 chrome.storage.session（浏览器重启即清空） */
interface PauseState {
  paused: boolean;
  /** 本次暂停的标识，恢复时只认带这个标识的记录 */
  token: string;
  at: number;
  /** 进入暂停时实际暂停了多少个媒体 */
  count: number;
}

/** 某个 frame 里被全局暂停记下的一个媒体元素 */
interface WsHoldEntry {
  token: string;
  onPlay: () => void;
  /** 记录时是否在 DOM 上；new Audio() 这类游离元素为 false */
  connected: boolean;
}

/** 后台回给 popup 的暂停结果 */
interface PauseResult {
  ok: boolean;
  paused: boolean;
  count: number;
  error?: string;
}

/** 后台回给 popup 的“加入/移出列表”结果 */
interface ListResult {
  ok: boolean;
  host?: string;
  listed?: boolean;
  error?: string;
}

/** 构建时从 seed-settings.json 生成的 seed.js 写进的全局变量（可能不存在） */
declare var wsSeed: unknown;

/** service worker 的 importScripts（DOM lib 里没有） */
declare function importScripts(...urls: string[]): void;

interface Window {
  /** main-core 暴露给 background 的暂停入口 */
  __tcPause?: () => number;
  /** main-core 记下的全部媒体元素（含不在 DOM 上的 new Audio()） */
  __wsMedia?: () => HTMLMediaElement[];
  /** 全局暂停在本 frame 里记下的媒体（wsMediaSweep 维护） */
  __wsHold?: Map<HTMLMediaElement, WsHoldEntry>;
  /** main-core 的调试钩子 */
  __wsLoud?: () => LoudState;
  /** main-core 的空间音频调试钩子（只读快照，不含 AudioNode 本身） */
  __wsSpatial?: () => SpatialState;
  /** main-core 的头部姿态调试钩子：listener 的当前 forward/up 与最近一帧 */
  __wsHead?: () => HeadSnapshot;
  /** main-core 报给弹窗工作状态用的自述：此刻的音频图、声像节点和姿态（只读普通值） */
  __wsReport?: () => PageReport;
}
