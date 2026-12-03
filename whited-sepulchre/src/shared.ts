// background（importScripts）、popup（<script>）和 smoke 测试（node vm）共用的纯逻辑。
// 这是一个经典脚本：顶层声明进全局作用域，不能有 import/export。

const SETTINGS_KEY = 'tc.settings';
const PAUSE_KEY = 'ws.pause';
const DEFAULTS: Settings = {
  hosts: ['pornhub.com', 'missav.ws'],
  escScope: 'current',
  mode: 'close',
  spatial: true,
  headTracking: false,
  spatialRef: '',
};
const HOST_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

/** 把 storage 里读出来的任意值收成合法的 Settings；缺字段用默认值补 */
const parseSettings = (raw: unknown): Settings => {
  if (typeof raw !== 'object' || raw === null) return { ...DEFAULTS, hosts: [...DEFAULTS.hosts] };
  const s = raw as Partial<Record<keyof Settings, unknown>>;
  return {
    hosts: Array.isArray(s.hosts)
      ? s.hosts.filter((h): h is string => typeof h === 'string')
      : [...DEFAULTS.hosts],
    escScope: s.escScope === 'list' ? 'list' : 'current',
    mode: s.mode === 'collapse' ? 'collapse' : 'close',
    // 老版本的设置里没有这一项：按默认值补上（缺省打开）
    spatial: typeof s.spatial === 'boolean' ? s.spatial : DEFAULTS.spatial,
    // 默认关：host 不在时扩展必须完全正常，不该因为没装原生程序就反复尝试或报错
    headTracking: typeof s.headTracking === 'boolean' ? s.headTracking : DEFAULTS.headTracking,
    // 显示器 id 是 Chrome 给的字符串；老版本没有这一项，空串就是主显示器
    spatialRef: typeof s.spatialRef === 'string' ? s.spatialRef.slice(0, 64) : DEFAULTS.spatialRef,
  };
};

/** 空间音频只做前方水平弧线：方位角绝对值上限（度） */
const SPATIAL_MAX_AZ = 60;

const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * 单位四元数 [w, x, y, z] -> 设备系的两个基向量。
 * 坐标约定：-Z 朝前、+Y 朝上。消费方不推欧拉角，直接拿 forward/up 喂给 AudioListener。
 * 输入不是 4 个有限数时返回 null；长度不为 1 时先归一化。
 */
const poseBasis = (raw: unknown): PoseBasis | null => {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const w = raw[0];
  const x = raw[1];
  const y = raw[2];
  const z = raw[3];
  if (!isFiniteNumber(w) || !isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(z)) return null;
  const n = Math.hypot(w, x, y, z);
  if (!(n > 1e-9)) return null;
  const qw = w / n;
  const qx = x / n;
  const qy = y / n;
  const qz = z / n;

  // v' = v + 2w(q × v) + 2q × (q × v)
  const rotate = (vx: number, vy: number, vz: number): [number, number, number] => {
    const tx = 2 * (qy * vz - qz * vy);
    const ty = 2 * (qz * vx - qx * vz);
    const tz = 2 * (qx * vy - qy * vx);
    return [
      vx + qw * tx + (qy * tz - qz * ty),
      vy + qw * ty + (qz * tx - qx * tz),
      vz + qw * tz + (qx * ty - qy * tx),
    ];
  };

  return {
    q: [qw, qx, qy, qz],
    forward: rotate(0, 0, -1),
    up: rotate(0, 1, 0),
  };
};

/** 给用户看的诊断文本（lastError、host 的 error）最多留这么多字符 */
const HEAD_DIAG_MAX = 200;
/** 最近这么久内有姿态帧才算「在工作」 */
const HEAD_FRESH_MS = 3000;
/** 端口刚打开、还没有任何帧时，先当作「正在连接」的时长：Chrome 报 host 起不来通常在这之内 */
const HEAD_CONNECT_GRACE_MS = 1500;

const HEAD_SOURCES: readonly HeadSource[] = ['motion', 'sim'];
const HEAD_AUTHS: readonly HeadAuth[] = ['authorized', 'denied', 'restricted', 'notDetermined', 'notRequired', 'unknown'];

/** 诊断文本压成一行并限长（按码点数，不把代理对切成两半）；确实截掉了内容才以省略号结尾 */
const clampDiag = (text: string): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  return chars.length <= HEAD_DIAG_MAX ? flat : `${chars.slice(0, HEAD_DIAG_MAX - 1).join('')}…`;
};

/** Chrome 在 host 清单找不到、读不出来或指向的程序不存在时给的 lastError 原文 */
const NM_NOT_FOUND = 'Specified native messaging host not found.';
/** Chrome 在清单的 allowed_origins 里没有这个扩展时给的 lastError 原文 */
const NM_FORBIDDEN = 'Access to the specified native messaging host is forbidden.';

/**
 * host 的状态帧 {"type":"status","v":1,source,auth,available,headphones,error} -> HostStatus。
 * 版本不是 1、缺字段、取值不在约定范围内，或者带着姿态帧才有的 q 时返回 null（整帧忽略）；不认识的多余字段不看。
 */
const parseHostStatus = (raw: unknown): HostStatus | null => {
  if (typeof raw !== 'object' || raw === null) return null;
  const m = raw as Record<string, unknown>;
  if (m.type !== 'status' || m.v !== 1 || 'q' in m) return null;
  const source = HEAD_SOURCES.find((s) => s === m.source);
  const auth = HEAD_AUTHS.find((a) => a === m.auth);
  if (source === undefined || auth === undefined) return null;
  const { available, headphones, error } = m;
  if (typeof available !== 'boolean') return null;
  if (headphones !== null && typeof headphones !== 'boolean') return null;
  if (error !== null && typeof error !== 'string') return null;
  return { source, auth, available, headphones, error: error === null ? null : clampDiag(error) || null };
};

/**
 * 观察到的事实 -> 头部追踪状态。端口打开只说明 host 进程起来了：
 * 只有最近真的收到姿态帧才算 streaming，其余情况照实报卡在哪一步。
 */
const headStatusOf = (o: HeadObservation): HeadStatus => {
  if (!o.enabled) return { state: 'off' };
  if (o.mac === false) return { state: 'unsupported' };
  if (!o.connected) {
    if (o.failure === null) return { state: 'connecting' };
    // 只认 Chrome 的这两句原文（拿没整理过的原文比）；别的断开原因一律算「没有正常启动」，原文留给用户看
    const state: HeadState = o.failure === NM_NOT_FOUND ? 'no-host'
      : o.failure === NM_FORBIDDEN ? 'forbidden' : 'host-failed';
    const shown = clampDiag(o.failure);
    return shown ? { state, error: shown } : { state };
  }
  const h = o.host;
  const source = h ? { source: h.source } : {};
  // host 报过的错误跟着状态一起带上，不管现在算哪一种状态
  const error = h?.error ? { error: h.error } : {};
  if (o.poseAgeMs !== null && o.poseAgeMs <= HEAD_FRESH_MS) return { state: 'streaming', hz: o.hz, ...source, ...error };
  // 端口刚打开、第一帧姿态还没到：先不下「没有数据」的结论
  const idle: HeadState = o.poseAgeMs === null && o.connectedMs < HEAD_CONNECT_GRACE_MS ? 'connecting' : 'waiting';
  if (!h) return { state: idle };
  const state: HeadState = !h.available ? 'unavailable'
    : h.auth === 'denied' || h.auth === 'restricted' ? 'unauthorized'
    : h.auth === 'notDetermined' ? 'needs-auth'
    : h.headphones === false ? 'no-headphones' : idle;
  return { state, ...source, ...error };
};

/**
 * 同时可听的声音有几路 -> 每路的水平方位角（度，0 是正前，负值在左）。
 * 调用方按标签 index 排序后传进来，所以同一组标签每次算出的方位一致。
 * 人只靠双耳时间差和强度差判断左右（见 NOTES.md），相邻两路隔开 30° 以上就分得开，
 * 所以 1 到 5 路用定好的表，6 路及以上在 [-60, 60] 上均匀铺开。
 */
const spatialAzimuths = (n: number): number[] => {
  if (!Number.isFinite(n) || n < 1) return [];
  const count = Math.floor(n);
  const fixed: Record<number, number[]> = {
    1: [0],
    2: [-30, 30],
    3: [-60, 0, 60],
    4: [-60, -20, 20, 60],
    5: [-60, -30, 0, 30, 60],
  };
  const hit: number[] | undefined = fixed[count];
  if (hit) return [...hit];
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    out.push(Number((-SPATIAL_MAX_AZ + (2 * SPATIAL_MAX_AZ * i) / (count - 1)).toFixed(1)));
  }
  return out;
};

/* ---------- 按窗口位置定位：窗口在哪、听者以哪块屏幕为正前 ----------
   chrome.windows 的 left/top/width/height 与 chrome.system.display 的 bounds 是同一套桌面坐标（DIP，
   原点在主显示器左上角，右边和下边为正）。一个标签的声音放在它所在窗口的中心相对参照显示器中心的方向上：
   假设人坐在参照显示器正前方、距离等于它宽度的一半（SPATIAL_VIEW），横向偏移 dx 对应方位 atan(dx / 距离)。
   参照显示器的左右边缘因此在 ±45°，并排的两半屏窗口约在 ±27°，旁边那块显示器的中心落在 60° 附近。
   这个距离是夸大了的（真实坐姿约等于屏宽），因为 HRTF 对小角度分得不清，宁可把左右拉开一些。 */

/** 假设的观看距离 = 参照显示器宽度 × 这个系数 */
const SPATIAL_VIEW = 0.5;
/** 自动定位时相邻两路至少隔开这么多度（NOTES.md：隔开 30° 以上才分得开） */
const SPATIAL_MIN_SEP = 30;
/** 手动位置的 chrome.storage.session 键：{ [标签 id]: 方位 }。随浏览器关闭清空，标签 id 也只在这一次会话里有效 */
const MANUAL_KEY = 'ws.spatialManual';

const clampAz = (az: number): number => Math.max(-SPATIAL_MAX_AZ, Math.min(SPATIAL_MAX_AZ, az));
const round1 = (v: number): number => Math.round(v * 10) / 10 + 0;   // + 0 把 -0 变成 0

/** storage.session 里读出来的手动位置 -> { 标签 id: 方位 }；不合法的条目丢掉，方位夹回 [-60, 60] */
const parseManual = (raw: unknown): Record<number, number> => {
  const out: Record<number, number> = {};
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const id = Number(k);
    if (Number.isInteger(id) && id >= 0 && isFiniteNumber(v)) out[id] = round1(clampAz(v));
  }
  return out;
};

/** 参照显示器：用户选的那块；没选、或那块已经拔掉时用主显示器；再没有就第一块 */
const refDisplayOf = (displays: DisplayLite[], refId: string): DisplayLite | null =>
  (refId ? displays.find((d) => d.id === refId) : undefined) ??
  displays.find((d) => d.isPrimary) ?? displays[0] ?? null;

/** 显示器给人看的名字：有名字用名字，没有时写主显示器 / 显示器 N（按 getInfo 的顺序） */
const displayLabel = (displays: DisplayLite[], d: DisplayLite): string =>
  d.name.trim() || (d.isPrimary ? '主显示器' : `显示器 ${displays.indexOf(d) + 1}`);

/** 一个点落在哪块显示器上；都不在（窗口被拖到屏幕外一半）时取中心最近的那块 */
const displayAt = (displays: DisplayLite[], x: number, y: number): DisplayLite | null => {
  const inside = displays.find((d) => x >= d.bounds.left && x < d.bounds.left + d.bounds.width &&
    y >= d.bounds.top && y < d.bounds.top + d.bounds.height);
  if (inside) return inside;
  let best: DisplayLite | null = null;
  let bestD = Infinity;
  for (const d of displays) {
    const dd = Math.hypot(x - (d.bounds.left + d.bounds.width / 2), y - (d.bounds.top + d.bounds.height / 2));
    if (dd < bestD) { bestD = dd; best = d; }
  }
  return best;
};

/** 窗口 -> 它的中心相对参照显示器中心的水平方向（度，未夹到 ±60）；参照显示器或窗口不知道时为 null */
const windowAzimuth = (win: ScreenRect | undefined, ref: DisplayLite | null): number | null => {
  if (!win || !ref || !(ref.bounds.width > 0)) return null;
  const dx = (win.left + win.width / 2) - (ref.bounds.left + ref.bounds.width / 2);
  return round1(Math.atan2(dx, ref.bounds.width * SPATIAL_VIEW) * 180 / Math.PI);
};

/**
 * 按从左到右排好的期望方位，把挨得太近的拉开到至少 sep 度，整体留在 [-60, 60] 里。
 * 挤在一起的几路合成一簇，簇的中心取它们期望方位的平均（再推回边界以内），簇里按原来的顺序等距排开；
 * 拉开之后又碰上邻簇就再合并，直到没有重叠。放不下（路数太多）时在 [-60, 60] 上均匀铺开。
 */
const spreadAzimuths = (want: number[], sep: number = SPATIAL_MIN_SEP): number[] => {
  const n = want.length;
  if (n === 0) return [];
  const span = 2 * SPATIAL_MAX_AZ;
  if ((n - 1) * sep > span) {
    return want.map((_, i) => round1(-SPATIAL_MAX_AZ + (span * i) / (n - 1)));
  }
  interface Cluster { sum: number; count: number; start: number }
  const place = (sum: number, count: number): Cluster => {
    const half = (sep * (count - 1)) / 2;
    const center = Math.max(-SPATIAL_MAX_AZ + half, Math.min(SPATIAL_MAX_AZ - half, sum / count));
    return { sum, count, start: center - half };
  };
  let clusters = want.map((w) => place(clampAz(w), 1));
  for (let merged = true; merged;) {
    merged = false;
    const next: Cluster[] = [];
    for (const c of clusters) {
      const prev = next[next.length - 1];
      if (prev && prev.start + sep * (prev.count - 1) + sep > c.start + 1e-9) {
        next[next.length - 1] = place(prev.sum + c.sum, prev.count + c.count);
        merged = true;
      } else next.push(c);
    }
    clusters = next;
  }
  return clusters.flatMap((c) => Array.from({ length: c.count }, (_, i) => round1(c.start + sep * i)));
};

/**
 * 发声标签、窗口位置、显示器布局、手动位置 -> 每个发声标签此刻该放在哪（按输入的顺序返回）。
 * - 开关关着：全部直连。
 * - 开着时每一路都定位，只有一路在发声时也一样（#294 用户选的：单路也按窗口方向，窗口在参照显示器正中时是正前 0°）：
 *   手动放过的就用手动的方位；其余按窗口的方向，挤在一起的拉开到 30° 以上。
 *   同一个窗口里的几路方向相同，按标签在标签栏里的顺序从左到右排开。窗口位置不知道的当作正前。
 */
const spatialPlan = (o: SpatialPlanInput): SpatialPlace[] => {
  const ref = refDisplayOf(o.displays, o.refId);
  const base = o.tabs.map((t) => {
    const win = o.windows[t.windowId];
    const raw = windowAzimuth(win, ref);
    const at = win ? displayAt(o.displays, win.left + win.width / 2, win.top + win.height / 2) : null;
    const manual = o.manual[t.id];
    return {
      id: t.id,
      raw,
      manual: o.enabled && manual !== undefined ? round1(clampAz(manual)) : null,
      screen: at ? displayLabel(o.displays, at) : null,
    };
  });
  if (!o.enabled) return base.map((b) => ({ ...b, az: null }));
  // 自动的那几路按期望方位从左到右排（同方向时保持输入顺序：标签栏顺序，再按窗口），拉开后再放回原位
  const auto = base.map((b, i) => ({ i, want: b.raw ?? 0 })).filter((x) => base[x.i]?.manual === null)
    .sort((a, b) => (a.want - b.want) || (a.i - b.i));
  const spread = spreadAzimuths(auto.map((a) => a.want));
  const az = new Map<number, number>();
  auto.forEach((a, k) => az.set(a.i, spread[k] ?? 0));
  return base.map((b, i) => ({ ...b, az: b.manual ?? az.get(i) ?? 0 }));
};

/* ---------- 弹窗里的工作状态：页面报告的校验、判定和文字 ----------
   「后台给标签发过方位」不等于「页面里的声音真的被放到了那里」，所以每个结论都要页面一侧的报告来确认。
   这里只有纯函数：输入是观察到的事实，输出是状态和给人看的一句话。 */

/** 页面里声像节点的实际方位与分配的方位相差这么多度以内算一致（位置是平滑推过去的，过渡只有零点几秒） */
const SPATIAL_AZ_TOLERANCE = 5;
/** 后台在收姿态时，页面最近这么久内收到过一帧才算「收到了」 */
const HEAD_PAGE_FRESH_MS = 2000;
/** 听者朝向与最近一帧姿态要求的朝向相差这么多度以内算跟上了（快速转头时一帧之内就能差出十几度） */
const HEAD_TURN_TOLERANCE = 20;
/** 弹窗里列出的标签标题最多留这么多字符：版面上只显示一行，其余截掉，鼠标悬停时看这一份 */
const TAB_TITLE_MAX = 200;
/** 页面收到的方位与分配的方位是同一个数发过去的，只留浮点误差的余量 */
const SPATIAL_AZ_EXACT = 0.05;

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/**
 * 页面交回来的东西 -> PageReport。页面脚本改得了它，所以逐个字段按类型校验，再核对几条页面一侧必然成立的关系
 * （在出声的不比接上的多、没有音频图就没有节点和媒体、没有节点就没有方位、没收到过姿态就没有帧龄和朝向误差）；
 * 有一项不对就整份不认（返回 null，调用方当作页面没有回答）。不认识的多余字段不看。
 * 形状和关系都对的报告仍然只是页面的自述：页面脚本能伪造它自己那一条确认，影响只在那个标签。
 */
const parsePageReport = (raw: unknown): PageReport | null => {
  if (typeof raw !== 'object' || raw === null) return null;
  const m = raw as Record<string, unknown>;
  const { graph, running, media, playing, bypass, on, panner, az, at, poseFrames, poseAgeMs, turnErr } = m;
  if (typeof graph !== 'boolean' || typeof running !== 'boolean' || typeof on !== 'boolean' || typeof panner !== 'boolean') return null;
  if (!isCount(media) || !isCount(playing) || !isCount(bypass) || !isCount(poseFrames) || !isFiniteNumber(az)) return null;
  if (at !== null && !isFiniteNumber(at)) return null;
  if (poseAgeMs !== null && !(isFiniteNumber(poseAgeMs) && poseAgeMs >= 0)) return null;
  if (turnErr !== null && !(isFiniteNumber(turnErr) && turnErr >= 0)) return null;
  if (playing > media) return null;
  if (!graph && (running || panner || media > 0 || turnErr !== null)) return null;
  if (!panner && at !== null) return null;
  if (poseFrames === 0 && (poseAgeMs !== null || turnErr !== null)) return null;
  return { graph, running, media, playing, bypass, on, panner, az, at, poseFrames, poseAgeMs, turnErr };
};

/**
 * 分配给一个标签的方位（null 表示不定位、直连）和它的页面报告 -> 确认结果。
 * 只有页面报出来的每一项都与分配一致才是 ok；没有报告是 no-answer，不猜。
 */
const spatialConfirmOf = (az: number | null, report: PageReport | null): SpatialConfirm => {
  if (!report) return { kind: 'no-answer' };
  const where = report.at === null ? {} : { at: report.at };
  // 本该直连：页面里声像节点还在，就是还停在以前的位置上（只收到过「开」、还没有建节点的页面，声音没有被定位）
  if (az === null) return report.panner ? { kind: 'no', reason: 'stuck', ...where } : { kind: 'ok' };
  if (!report.graph) return { kind: 'no', reason: 'no-graph' };
  if (report.media < 1) return { kind: 'no', reason: 'no-media' };
  if (!report.running) return { kind: 'no', reason: 'suspended' };
  if (!report.on || !report.panner) return { kind: 'no', reason: 'not-placed' };
  // 页面收到的方位要正是分配的那个数；声像节点实际所在的方位是平滑推过去的，留几度余量
  if (report.at === null || Math.abs(report.az - az) > SPATIAL_AZ_EXACT || Math.abs(report.at - az) > SPATIAL_AZ_TOLERANCE) {
    return { kind: 'no', reason: 'elsewhere', ...where };
  }
  // 有声音没有经过扩展：那一部分不分左右，不能说已生效
  if (report.bypass > 0) return { kind: 'no', reason: 'bypass' };
  if (report.playing < 1) return { kind: 'no', reason: 'idle' };
  return { kind: 'ok' };
};

/**
 * 观察到的事实 -> 空间音频的工作状态。每个标签带着后台此刻算出的位置（plan，spatialPlan 的结果）。
 * 有任何一路被定位就是 active（开着时 spatialPlan 给每一路都定位，单路也是）；开关关着时全部直连。
 * 开着、有声音、plan 却一路也没有定位时是 single（按现在的规则不会出现，留作兜底：照直连核对）。
 * 定位时每个标签对照的是后台最近一次实际发给它的方位（sent）：标签被拖动换了顺序时，后台不重新分配，
 * 页面停在原来分到的方位上是对的。后台没有记录时（service worker 刚被回收）用 plan，也就是下一次分配会发的值。
 */
const spatialStatusOf = (o: SpatialObservation): SpatialStatus => {
  const count = o.tabs.length;
  const placed = o.tabs.some((t) => t.plan.az !== null);
  const state: SpatialMode = !o.enabled ? 'off' : count === 0 ? 'silent' : placed ? 'active' : 'single';
  const tabs = o.tabs.map((t): SpatialTabStatus => {
    const az = state !== 'active' ? null : t.sent !== undefined ? t.sent : t.plan.az;
    return {
      id: t.plan.id, manual: t.plan.manual, raw: t.plan.raw, screen: t.plan.screen,
      title: t.title, current: t.current, web: t.web, az, confirm: spatialConfirmOf(az, t.report),
    };
  });
  return { state, count, confirmed: tabs.filter((t) => t.confirm.kind === 'ok').length, tabs };
};

/**
 * 后台的头部追踪状态和当前标签的页面报告 -> 当前标签有没有在用姿态更新听者朝向。
 * 后台此刻没有在收姿态时不看页面（卡在哪一步由状态行说）；在收的时候，页面报告里每一项都对才是 following。
 */
const headPageOf = (o: HeadPageObservation): HeadPageStatus => {
  if (o.head.state === 'off') return { state: 'off' };
  if (o.head.state !== 'streaming' || !o.head.hz) return { state: 'idle' };
  if (!o.tab) return { state: 'no-tab' };
  const r = o.tab.report;
  if (!r) return { state: 'no-answer', web: o.tab.web };
  if (r.poseAgeMs === null || r.poseAgeMs > HEAD_PAGE_FRESH_MS) return { state: 'not-received' };
  if (!r.graph || r.media < 1) return { state: 'no-audio' };
  if (!r.running) return { state: 'suspended' };
  if (r.turnErr === null || r.turnErr > HEAD_TURN_TOLERANCE) return { state: 'lagging' };
  return { state: 'following' };
};

/** 方位角 -> 人读的说法：正前、左 60°、右 30°；null（不定位）是居中 */
const azLabel = (az: number | null): string => {
  if (az === null) return '居中';
  const deg = Math.round(Math.abs(az) * 10) / 10;
  return deg === 0 ? '正前' : `${az < 0 ? '左' : '右'} ${deg}°`;
};

/** 空间音频短状态。✓ 只给所有发声页面都确认的多标签定位；复位异常和未知照实保留。 */
const spatialLineOf = (s: SpatialStatus): StatusLine => {
  const failed = s.tabs.some((t) => t.confirm.kind === 'no');
  const unknown = s.tabs.some((t) => t.confirm.kind === 'no-answer' && t.web);
  if (s.state === 'off' || s.state === 'single') {
    if (failed) return { text: '复位异常 !', tone: 'bad' };
    if (unknown) return { text: '复位待确认 ?', tone: 'bad' };
    return { text: s.state === 'off' ? '已关闭' : '单标签 · 居中', tone: '' };
  }
  if (s.state === 'silent') return { text: '无声音', tone: '' };
  if (s.confirmed === s.count) return { text: '空间音频 ✓', tone: 'ok' };
  if (s.confirmed > 0) return { text: `部分生效 ${s.confirmed}/${s.count} ${failed ? '!' : '?'}`, tone: 'bad' };
  return { text: failed ? '未生效 !' : '待确认 ?', tone: 'bad' };
};

/** 活动声场和单标签都显示卡片；关闭时只显示复位异常或未回答的网页。 */
const spatialRowsOf = (s: SpatialStatus): SpatialTabStatus[] =>
  s.state === 'active' || s.state === 'single' ? s.tabs
    : s.tabs.filter((t) => t.confirm.kind === 'no' || (t.confirm.kind === 'no-answer' && t.web));

const SPATIAL_MISS_TEXT: Record<Exclude<SpatialMiss, 'elsewhere' | 'stuck'>, string> = {
  'no-graph': '扩展还没有接上这个页面的声音（内嵌或跨站的播放器接不上）',
  'no-media': '这个页面里没有扩展接得上的播放器',
  suspended: '浏览器把这个页面的声音挂起了，点一下那个页面',
  'not-placed': '页面没有收到位置，刷新这个页面',
  bypass: '这个页面有声音没有经过扩展（跨站的播放器接不上），那一部分不分左右',
  idle: '扩展接上的播放器现在没有在播；刚暂停的标签浏览器还会算作发声几秒',
};

/** 一个发声标签的页面确认 -> 列表里它下面的那一句。没有确认的不写成已生效 */
const spatialConfirmLine = (t: SpatialTabStatus): StatusLine => {
  const c = t.confirm;
  if (c.kind === 'ok') return { text: '页面确认已生效', tone: 'ok' };
  if (c.kind === 'no-answer') {
    return { text: t.web ? '页面没有回答，无法确认。刷新这个页面再看' : '扩展进不去这类页面，无法确认', tone: 'bad' };
  }
  if (c.reason === 'stuck') {
    return { text: `没有回到居中：页面还停在${c.at === undefined ? '原来的位置' : azLabel(c.at)}，刷新这个页面`, tone: 'bad' };
  }
  if (c.reason === 'elsewhere') {
    return { text: `没有生效：页面里的位置${c.at === undefined ? '还没有到位' : `是${azLabel(c.at)}，和分配的不一样`}`, tone: 'bad' };
  }
  return { text: `没有生效：${SPATIAL_MISS_TEXT[c.reason]}`, tone: 'bad' };
};

/** 头部追踪在当前标签里的确认 -> 状态行下面的那一句；后台没有在收姿态时不另起一行（null） */
const headPageLine = (s: HeadPageStatus): StatusLine | null => {
  switch (s.state) {
    case 'off': return { text: '未启用，声音位置固定，不随转头变化', tone: '' };
    case 'idle': return null;
    case 'no-tab': return { text: '没有找到当前标签，无法确认转头有没有用上', tone: 'bad' };
    case 'no-answer':
      return {
        text: s.web === false ? '扩展进不去当前这类页面，无法确认转头有没有用上'
          : '当前标签没有回答，无法确认转头有没有用上。刷新这个页面再看',
        tone: 'bad',
      };
    case 'not-received': return { text: '后台在收转头数据，当前标签却没有收到。刷新这个页面', tone: 'bad' };
    case 'no-audio': return { text: '当前标签收到了转头数据，但扩展没有接上它的声音，转头听不出变化', tone: '' };
    case 'suspended': return { text: '当前标签收到了转头数据，但浏览器把它的声音挂起了。点一下那个页面', tone: 'bad' };
    case 'lagging': return { text: '当前标签收到了转头数据，但朝向没有跟上。刷新这个页面', tone: 'bad' };
    case 'following': return { text: '当前标签正在跟着转头更新朝向', tone: 'ok' };
  }
};

/** 标签的标题压成一行并限长；没有标题时用域名 */
const tabTitleOf = (title: string | undefined, url: string | undefined): string => {
  const flat = (title ?? '').replace(/\s+/g, ' ').trim() || hostOf(url) || '没有标题的标签';
  const chars = Array.from(flat);
  return chars.length <= TAB_TITLE_MAX ? flat : `${chars.slice(0, TAB_TITLE_MAX - 1).join('')}…`;
};

/** URL -> 去掉 www. 的 hostname；拿不到就是 null */
const hostOf = (url: string | undefined): string | null => {
  if (!url) return null;
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return null; }
};

/** 只有 http(s) 页面才谈得上“加入列表”，返回规范化后的域名 */
const pageHost = (url: string | undefined): string | null => {
  if (!url || !/^https?:/i.test(url)) return null;
  const h = hostOf(url);
  return h ? h.toLowerCase() : null;
};

const sameSite = (a: string | null, b: string): boolean =>
  a !== null && (a === b || a === `www.${b}` || `www.${a}` === b);

/** 列表里规范化后的一条域名：去 www.、小写 */
const listKey = (h: string): string => String(h).trim().replace(/^www\./i, '').toLowerCase();

/**
 * 命中当前域名的那一条列表项（含子域名，与站点补丁的 *://*.h/* 匹配一致）：
 * 列表里有 example.com 时，example.com、www.example.com、jp.example.com 都算在列表中。
 * 没有命中返回 null。
 */
const listEntry = (host: string, hosts: string[]): string | null => {
  const h = listKey(host);
  if (!h) return null;
  for (const raw of hosts) {
    const k = listKey(raw);
    if (k && (h === k || h.endsWith(`.${k}`))) return raw;
  }
  return null;
};

const inList = (host: string, hosts: string[]): boolean => listEntry(host, hosts) !== null;

/** 用户在文本框里写的一行 -> 域名 */
const normalizeHostLine = (line: string): string => line.trim()
  .replace(/^[a-z]+:\/\//i, '')
  .replace(/\/.*$/, '')
  .replace(/:\d+$/, '')
  .replace(/^www\./i, '')
  .toLowerCase();

/** 加入列表：已在列表中（按 inList 判断）就原样返回 */
const addHost = (hosts: string[], host: string): string[] =>
  inList(host, hosts) ? [...hosts] : [...hosts, host];

/** 移出列表：去掉所有按 inList 规则命中这个域名的条目（在子域名上移除，就是移除它的上级条目） */
const removeHost = (hosts: string[], host: string): string[] =>
  hosts.filter((h) => !inList(host, [h]));

/** 图标状态：静音（全局暂停）优先，其次是“列表内”，最后是普通 */
const iconState = (paused: boolean, listed: boolean): IconState =>
  paused ? 'muted' : listed ? 'listed' : 'normal';

const parsePause = (raw: unknown): PauseState => {
  if (typeof raw !== 'object' || raw === null) return { paused: false, token: '', at: 0, count: 0 };
  const p = raw as Partial<Record<keyof PauseState, unknown>>;
  return {
    paused: p.paused === true,
    token: typeof p.token === 'string' ? p.token : '',
    at: typeof p.at === 'number' ? p.at : 0,
    count: typeof p.count === 'number' ? p.count : 0,
  };
};

/**
 * 在一个 frame 里执行“全局暂停 / 恢复”的那一半。
 * 由 chrome.scripting.executeScript 序列化后注入（MAIN world、allFrames），
 * 所以函数体只能用参数和页面自带的全局对象，不能引用本文件里的其他声明。
 *
 * - pause：只记录并暂停此刻“正在播放”的元素，已经暂停的不碰；记录带上本次的 token。
 * - resume：只播放用同一个 token 记录过、而且仍处于暂停的元素；记录随即清空。
 * - 记录之后用户自己把它放起来并且持续播放（play 之后 takeoverMs 仍在播），
 *   就算用户接手了，这个元素不再归本功能管。三连空格的前两下会让播放器
 *   “播放→暂停”来回一次，持续时间不到 600ms，所以不会误判成接手。
 */
function wsMediaSweep(action: 'pause' | 'resume', token: string, takeoverMs: number): Promise<number> {
  const w = window;
  let hold = w.__wsHold;
  if (!hold) {
    hold = new Map<HTMLMediaElement, WsHoldEntry>();
    Object.defineProperty(w, '__wsHold', { value: hold, configurable: true, enumerable: false });
  }
  const book = hold;

  const forget = (m: HTMLMediaElement): void => {
    const entry = book.get(m);
    if (!entry) return;
    book.delete(m);
    m.removeEventListener('play', entry.onPlay);
  };

  if (action === 'pause') {
    const list = new Set<HTMLMediaElement>(document.querySelectorAll<HTMLMediaElement>('video,audio'));
    // main-core 记着页面里 new Audio() 这类不在 DOM 上的元素（只在 top frame 有）
    if (typeof w.__wsMedia === 'function') for (const m of w.__wsMedia()) list.add(m);
    let n = 0;
    for (const m of list) {
      if (m.paused || m.ended) continue;
      forget(m);
      const onPlay = (): void => {
        setTimeout(() => {
          if (!m.paused && book.get(m)?.token === token) forget(m);
        }, takeoverMs);
      };
      book.set(m, { token, onPlay, connected: m.isConnected });
      m.pause();
      // pause() 同步把 paused 置真，之后的 play 事件只会来自别人的播放
      m.addEventListener('play', onPlay);
      n++;
    }
    return Promise.resolve(n);
  }

  const jobs: Promise<boolean>[] = [];
  for (const [m, entry] of [...book]) {
    forget(m);
    if (entry.token !== token || !m.paused) continue;
    // 暂停时在页面上、现在已被页面移除（单页应用换了路由）：别在看不见的地方放出声音
    if (entry.connected && !m.isConnected) continue;
    let p: Promise<void> | undefined;
    try { p = m.play(); } catch { continue; }
    jobs.push(Promise.race([
      Promise.resolve(p).then(() => true, () => false),
      // 还在缓冲的媒体 play() 可能很久才 resolve，算它已经恢复
      new Promise<boolean>((r) => setTimeout(() => r(true), 1500)),
    ]));
  }
  return Promise.all(jobs).then((r) => r.filter(Boolean).length);
}
