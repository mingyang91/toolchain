#!/usr/bin/env node
// tools/sim-pose.mjs — 模拟头部姿态源，形态与原生 probe 的 `--pose native` 一致：
// 一个 Chrome Native Messaging 的 stdio host，stdin 收命令帧、stdout 发状态帧与姿态帧。
// 没有 AirPods 或不想授权 CoreMotion 时，用它把
// 「host → Native Messaging → 扩展 → AudioListener 朝向」这条链路整条走通。
//
// 线格式（两个方向都是）：4 字节小端长度 + UTF-8 JSON。
//
// 状态帧：{"type":"status","v":1,"source":"sim","auth":"notRequired","available":true,"headphones":true,"error":null}
//   启动后先发一帧，早于任何姿态帧；之后字段有变化时再发一帧，没变不重发。
//   `--legacy` 时一帧也不发，表现得像不带状态帧的旧 host。
//
// 姿态帧：{"seq":37,"t":0.481,"q":[0.9995,0.0012,0.0301,0.0044],"yaw":3.21,"pitch":-1.04,"roll":0.42}
//   seq    host 进程内自增序号，从 1 起
//   t      host 进程内单调时钟秒数（performance.now()，严格递增）
//   q      单位四元数 [w,x,y,z]；设备系 −Z 朝前、+Y 朝上。消费方用 q 旋 (0,0,-1)/(0,1,0)
//          拿 forward/up，不必自己推欧拉角
//   yaw    慢速正弦，幅度 ±30°、0.15 Hz。正 = 头向右转（forward 由 −Z 转向 +X）
//   pitch  固定 −1.04°（正 = 抬头，绕 +X）
//   roll   固定 0.42°（正 = 右耳向下，绕 +Z）
//
// 命令帧：{"cmd":"zero"} 把当前朝向归零（之后的 yaw 从 0 继续那条正弦）；{"cmd":"stop"} 停止输出并退出 0。
// 测试用的两条：
//   {"cmd":"sim-status","auth":"denied"}   改模拟出来的状态（可带 source、auth、available、headphones、error），有变化就
//                                           发一帧状态帧。和真实 host 一样，只有已授权（或不需要授权）、数据可用、
//                                           耳机没有断开时才发姿态帧，所以能走到「连着但没有数据」的各个状态。
//                                           授权、耳机这些故障是真实耳机那条路才有的，模拟它们时带上 "source":"motion"
//   {"cmd":"sim-emit","frame":{...}}        把 frame 原样当一帧发出去，用来给扩展喂不合约定的帧
// 未知命令、坏 JSON、坏长度一律忽略，不让 host 挂掉。
//
// 用法：node tools/sim-pose.mjs [chrome-extension://<id>/] [--rate 25..60] [--legacy]
// 默认 40 Hz。日志走 stderr，stdout 上只有帧。

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** 单帧载荷上限（Chrome 对扩展 → host 的帧限制是 1 MiB）；声明长度超过它的当坏帧丢掉 */
const MAX_PAYLOAD = 1 << 20;

/** 姿态帧的参数：慢速正弦 yaw + 固定小角度 pitch/roll */
const YAW_AMPLITUDE_DEG = 30;
const YAW_FREQ_HZ = 0.15;
const PITCH_DEG = -1.04;
const ROLL_DEG = 0.42;
const DEFAULT_RATE_HZ = 40;
const MIN_RATE_HZ = 25;
const MAX_RATE_HZ = 60;

const USAGE = `用法: node tools/sim-pose.mjs [chrome-extension://<id>/] [--rate ${MIN_RATE_HZ}..${MAX_RATE_HZ}] [--legacy]
  先向 stdout 写一帧 Native Messaging 状态帧，再以 ${DEFAULT_RATE_HZ} Hz（默认）写姿态帧；
  --legacy 不发状态帧，表现得像旧版 host。
  从 stdin 读 {"cmd":"zero"}（把当前朝向归零）与 {"cmd":"stop"}（停止并退出 0），
  以及测试用的 {"cmd":"sim-status",...} 与 {"cmd":"sim-emit","frame":{...}}。
`;

/** 状态帧里 auth 的合法取值（与原生 host 的约定一致） */
const AUTH_VALUES = ['authorized', 'denied', 'restricted', 'notDetermined', 'notRequired', 'unknown'];
/** 状态帧 error 字段的长度上限 */
const MAX_ERROR_CHARS = 200;

/** 模拟源启动时的状态：不需要授权，数据可用，耳机连着 */
export function initialStatus() {
  return { type: 'status', v: 1, source: 'sim', auth: 'notRequired', available: true, headphones: true, error: null };
}

/**
 * 把 sim-status 命令里合法的字段并进状态，返回新状态；不合法的字段不动。
 * 没有任何变化时返回原对象（调用方据此决定要不要重发状态帧）。
 */
export function applySimStatus(status, cmd) {
  const next = { ...status };
  if (cmd.source === 'motion' || cmd.source === 'sim') next.source = cmd.source;
  if (AUTH_VALUES.includes(cmd.auth)) next.auth = cmd.auth;
  if (typeof cmd.available === 'boolean') next.available = cmd.available;
  if (typeof cmd.headphones === 'boolean' || cmd.headphones === null) next.headphones = cmd.headphones;
  if (typeof cmd.error === 'string') next.error = Array.from(cmd.error).slice(0, MAX_ERROR_CHARS).join('');
  else if (cmd.error === null) next.error = null;
  return Object.keys(next).every((k) => next[k] === status[k]) ? status : next;
}

/** 这个状态下 host 有没有姿态可发：已授权（或不需要授权）、数据可用、耳机没有断开 */
export function statusAllowsPose(status) {
  return (status.auth === 'authorized' || status.auth === 'notRequired') &&
    status.available === true && status.headphones !== false;
}

/** 把一个对象编成一帧：4 字节小端长度 + UTF-8 JSON。 */
export function encodeFrame(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  const out = Buffer.allocUnsafe(4 + payload.length);
  out.writeUInt32LE(payload.length, 0);
  payload.copy(out, 4);
  return out;
}

/**
 * 增量帧解析器：喂进来的 chunk 可以任意切分，跨 chunk 的帧照样拼得起来。
 * 返回一个 (chunk) => void 的喂入函数；每解析出一条合法 JSON 对象就调一次 onMessage。
 * 坏长度丢掉那 4 字节继续找，坏 JSON 整帧跳过；onMessage 抛错不影响后续解析。
 */
export function createFrameParser(onMessage) {
  let buf = Buffer.alloc(0);
  return function push(chunk) {
    if (chunk && chunk.length) {
      buf = buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([buf, chunk]);
    }
    for (;;) {
      if (buf.length < 4) return;
      const len = buf.readUInt32LE(0);
      if (len > MAX_PAYLOAD) {
        // 坏长度：丢掉这个 4 字节头，从下一字节重新找帧边界
        buf = buf.subarray(4);
        continue;
      }
      if (buf.length < 4 + len) return;
      const payload = buf.subarray(4, 4 + len);
      buf = buf.subarray(4 + len);
      let msg = null;
      try {
        msg = JSON.parse(payload.toString('utf8'));
      } catch {
        msg = null; // 坏 JSON：整帧忽略
      }
      if (msg !== null && typeof msg === 'object') {
        try {
          onMessage(msg);
        } catch {
          /* 消费方自己的错，别拖垮解析 */
        }
      }
    }
  };
}

/** 四元数乘法（Hamilton 积），a ⊗ b，入参与结果都是 [w,x,y,z]。 */
function mulQuat(a, b) {
  return [
    a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
    a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
    a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
    a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
  ];
}

/**
 * 欧拉角（度）→ 单位四元数 [w,x,y,z]，设备系 −Z 朝前、+Y 朝上。
 * yaw 正 = 头向右转：绕 +Y 轴转 −yaw，于是 forward=(0,0,−1) 转向 +X。
 * pitch 正 = 抬头（绕 +X），roll 正 = 右耳向下（绕 +Z）。
 * 组合次序 q = qYaw ⊗ qPitch ⊗ qRoll。
 */
export function quatFromYawPitchRoll(yawDeg, pitchDeg, rollDeg) {
  const hy = (yawDeg * Math.PI) / 360; // 半角
  const hp = (pitchDeg * Math.PI) / 360;
  const hr = (rollDeg * Math.PI) / 360;
  const qYaw = [Math.cos(hy), 0, -Math.sin(hy), 0];
  const qPitch = [Math.cos(hp), Math.sin(hp), 0, 0];
  const qRoll = [Math.cos(hr), 0, 0, -Math.sin(hr)];
  return mulQuat(mulQuat(qYaw, qPitch), qRoll);
}

/* ================= 以下只在直接执行时跑；import 不启动定时器、不写 stdout ================= */

const isMain = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

function fail(msg) {
  process.stderr.write(`sim-pose: ${msg}\n${USAGE}`);
  process.exit(2);
}

function main() {
  const args = process.argv.slice(2);
  let rateHz = DEFAULT_RATE_HZ;
  let legacy = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    // Chrome 拉起 host 时把调用方 origin 当第一个参数传进来，认下来但不理会
    if (/^chrome-extension:\/\//.test(arg)) continue;
    if (arg === '--legacy') { legacy = true; continue; }
    let raw = null;
    if (arg === '--rate') raw = args[++i];
    else if (arg.startsWith('--rate=')) raw = arg.slice('--rate='.length);
    else if (arg === '--help' || arg === '-h') {
      process.stderr.write(USAGE);
      process.exit(0);
    } else fail(`unknown argument: ${arg}`);
    const v = Number(raw);
    if (!Number.isFinite(v) || v < MIN_RATE_HZ || v > MAX_RATE_HZ) {
      fail(`bad --rate value: ${raw} (expected ${MIN_RATE_HZ}..${MAX_RATE_HZ})`);
    }
    rateHz = v;
  }

  const t0 = performance.now();
  const yawDeg = (t) => YAW_AMPLITUDE_DEG * Math.sin(2 * Math.PI * YAW_FREQ_HZ * t);
  let seq = 0;
  let yawOffsetDeg = 0;
  let status = initialStatus();
  let timer = setInterval(tick, 1000 / rateHz);
  let inflight = 0;
  let exitCode = null;

  function writeFrame(obj) {
    const buf = encodeFrame(obj);
    inflight += 1;
    // 用回调数着未写完的帧：管道下 process.exit 不等异步写，退出前要等 stdout 排空
    process.stdout.write(buf, () => {
      inflight -= 1;
      if (exitCode !== null && inflight === 0) process.exit(exitCode);
    });
  }

  function tick() {
    if (!statusAllowsPose(status)) return;
    const t = (performance.now() - t0) / 1000;
    const yaw = yawDeg(t) - yawOffsetDeg;
    seq += 1;
    writeFrame({ seq, t, q: quatFromYawPitchRoll(yaw, PITCH_DEG, ROLL_DEG), yaw, pitch: PITCH_DEG, roll: ROLL_DEG });
  }

  function stop(code) {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    exitCode = code;
    if (inflight === 0) process.exit(code);
  }

  const feed = createFrameParser((msg) => {
    const cmd = msg.cmd;
    if (cmd === 'zero') {
      yawOffsetDeg = yawDeg((performance.now() - t0) / 1000);
      process.stderr.write('sim-pose: zero\n');
    } else if (cmd === 'stop') {
      process.stderr.write('sim-pose: stop\n');
      stop(0);
    } else if (cmd === 'sim-status') {
      const next = applySimStatus(status, msg);
      if (next !== status) {
        status = next;
        if (!legacy) writeFrame(status);
      }
    } else if (cmd === 'sim-emit' && msg.frame !== null && typeof msg.frame === 'object') {
      writeFrame(msg.frame);
    } else {
      process.stderr.write(`sim-pose: ignored frame ${JSON.stringify(msg)}\n`);
    }
  });

  process.stdin.on('data', feed);
  process.stdin.on('error', () => {
    /* 管道被对面关掉是常事，忽略 */
  });
  // stdin 到 EOF 不停机：Chrome 断开与测试里 stdin 被 ignore 都表现为 EOF，
  // 停机只认 {"cmd":"stop"} 与信号，免得刚起来就退出。
  process.stdin.on('end', () => process.stderr.write('sim-pose: stdin closed; still emitting until stop\n'));

  process.on('SIGINT', () => stop(0));
  process.on('SIGTERM', () => stop(0));

  process.stderr.write(`sim-pose: emitting at ${rateHz} Hz (period ${(1000 / rateHz).toFixed(2)} ms)${legacy ? ', legacy (no status frames)' : ''}\n`);
  if (!legacy) writeFrame(status); // 状态帧先于任何姿态帧
  tick(); // 先出一帧，消费方不用等一个周期
}

if (isMain) main();
