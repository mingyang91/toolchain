"use strict";
(() => {
    if (window.top !== window)
        return;
    /* ================= 1. 媒体注册表（游离的 new Audio() 也能暂停） ================= */
    const media = new Set();
    const nativePlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
        media.add(this);
        attach(this);
        return nativePlay.call(this);
    };
    const allMedia = () => document.querySelectorAll('video,audio');
    const scanMedia = () => { for (const m of allMedia())
        media.add(m); };
    if (document.readyState === 'complete')
        scanMedia();
    else
        window.addEventListener('load', scanMedia, { once: true });
    window.__wsMedia = () => [...media];
    window.__tcPause = () => {
        let n = 0;
        for (const m of media)
            if (!m.paused) {
                m.pause();
                n++;
            }
        for (const m of allMedia())
            if (!m.paused) {
                m.pause();
                n++;
            }
        return n;
    };
    /* ================= 2. 响度自适应 ================= */
    const CFG = {
        targetDb: -24,
        tickMs: 100,
        expireMs: 2000,
        silentDb: -60,
        holdMs: 1500, // 掉到静音后状态保持多久：防止安静段落把面板闪掉
        minGain: 0.08,
        maxBoost: 2,
    };
    const attached = new Map();
    const peers = new Map();
    const myId = (crypto.randomUUID && crypto.randomUUID()) ||
        Math.random().toString(36).slice(2) + Date.now().toString(36);
    let ctx = null;
    let limiter = null;
    // 空间音频：后台按可听标签分配方位，这里在 gain 与限幅器之间插 / 拆一个 panner
    let panner = null;
    let spatialOn = false;
    let spatialAz = 0;
    let spatialEl = 0;
    let myDb = -100;
    let shownDb = -100;
    let lastTarget = 1;
    let lastCount = 0;
    let audioUntil = 0;
    let countUntil = 0;
    // 头部姿态：只改 AudioContext.listener 的 forward/up，声像节点的位置仍按标签方位算。
    // 没有 AudioContext 时只记住最近一帧，不为了姿态去建 context。
    let poseBasisNow = null;
    let poseQ = null;
    let poseT = null;
    let poseFrames = 0;
    let poseArrival = null;
    // 收到任何一路心跳都走这里：响度掉下去时把“可听”状态保持 holdMs，避免行和计数抖
    const learn = (entry) => {
        if (!entry.id || entry.id === myId)
            return;
        const now = Date.now();
        const prev = peers.get(entry.id);
        // 板子是整块回灌的：别的标签用旧读写回的条目、已经关掉的标签留下的条目都会一遍遍重来。
        // 只认比已知更新、且没有过期的心跳，播放状态和可听保持不会被旧条目刷新或倒退
        if ((prev && entry.ts <= prev.ts) || now - entry.ts > CFG.expireMs)
            return;
        const audible = entry.playing !== undefined ? entry.playing === 1 : entry.db > CFG.silentDb;
        peers.set(entry.id, {
            ...entry,
            lastDb: audible ? entry.db : prev?.lastDb ?? entry.db,
            audibleUntil: audible ? now + CFG.holdMs : prev?.audibleUntil ?? 0,
        });
    };
    // 同源快通道
    const bc = new BroadcastChannel('loudness-coord');
    bc.onmessage = (e) => learn(e.data);
    // 跨站慢通道：MAIN world 没有 chrome.storage，交给 isolated 的 content.js 落盘再回灌
    const post = (msg) => {
        try {
            window.postMessage(msg, '*');
        }
        catch { /* 页面卸载中 */ }
    };
    window.addEventListener('message', (e) => {
        if (e.source !== window)
            return;
        const d = e.data;
        if (!d)
            return;
        if (d.__tc === 'board' && d.board) {
            for (const v of Object.values(d.board))
                if (v && typeof v.ts === 'number')
                    learn(v);
            return;
        }
        // 后台 -> content -> 这里：头部姿态。q 为 null 表示复位到正前方。
        // 不推欧拉角，把规范基向量 (0,0,-1) 与 (0,1,0) 用四元数旋出来的结果直接给 listener。
        if (d.__tc === 'pose') {
            applyPose(d.q, d.t);
            return;
        }
        // 后台 -> content -> 这里：这一路该放在哪个方位（content.ts 的转发）。
        // 方位角夹回 [-60, 60]：本版只做前方弧线，越界的值一律当正前处理
        if (d.__tc === 'place') {
            const el = typeof d.el === 'number' && Number.isFinite(d.el) ? d.el : 0;
            const raw = typeof d.az === 'number' && Number.isFinite(d.az) ? d.az : 0;
            setSpatial(d.on === true, Math.max(-MAX_AZ, Math.min(MAX_AZ, raw)), el);
        }
    });
    /* ================= 2c. 头部姿态 -> AudioListener =================
       原生 host 送 [w,x,y,z] 四元数，坐标系 -Z 前、+Y 上。这里不推欧拉角：
       把 (0,0,-1) 与 (0,1,0) 用四元数旋出来，直接写 listener 的 forward / up。
       声像节点的位置仍由标签页方位决定，转头不会挪动声源，只会挪动听者。 */
    // setTargetAtTime 的时间常数（秒）。4 ms 是实测折中（headless CfT，25 Hz 姿态帧，5 ms 采样
    // listener.forward）：yaw 60° 阶跃的 95% 响应从 20 ms 的 61 ms 降到 18 ms；代价是匀速转头时
    // 帧间阶梯抖动的峰峰值从 1.2° 升到 2.7°。再降到 2 ms 抖动升到 3.4°、响应只再快 5 ms。
    const POSE_TAU = 0.004;
    const IDENTITY_BASIS = { q: [1, 0, 0, 0], forward: [0, 0, -1], up: [0, 1, 0] };
    const quatBasis = (raw) => {
        if (!Array.isArray(raw) || raw.length !== 4)
            return null;
        const w = raw[0];
        const x = raw[1];
        const y = raw[2];
        const z = raw[3];
        if (typeof w !== 'number' || !Number.isFinite(w) ||
            typeof x !== 'number' || !Number.isFinite(x) ||
            typeof y !== 'number' || !Number.isFinite(y) ||
            typeof z !== 'number' || !Number.isFinite(z))
            return null;
        const n = Math.hypot(w, x, y, z);
        if (!(n > 1e-9))
            return null;
        const qw = w / n;
        const qx = x / n;
        const qy = y / n;
        const qz = z / n;
        // v' = v + 2w(q × v) + 2q × (q × v)
        const rotate = (vx, vy, vz) => {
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
    const orientListener = (c, basis) => {
        const at = c.currentTime;
        const l = c.listener;
        l.forwardX.setTargetAtTime(basis.forward[0], at, POSE_TAU);
        l.forwardY.setTargetAtTime(basis.forward[1], at, POSE_TAU);
        l.forwardZ.setTargetAtTime(basis.forward[2], at, POSE_TAU);
        l.upX.setTargetAtTime(basis.up[0], at, POSE_TAU);
        l.upY.setTargetAtTime(basis.up[1], at, POSE_TAU);
        l.upZ.setTargetAtTime(basis.up[2], at, POSE_TAU);
    };
    const applyPose = (raw, rawT) => {
        // q: null 是“没有姿态”的显式复位；缺字段或坏值是坏消息，忽略，不当成复位
        const basis = raw === null ? IDENTITY_BASIS : quatBasis(raw);
        if (!basis)
            return;
        poseBasisNow = basis;
        poseQ = raw === null ? null : [...basis.q];
        poseT = typeof rawT === 'number' && Number.isFinite(rawT) ? rawT : null;
        poseFrames++;
        poseArrival = performance.now();
        // 只在已有 context 时更新；没有就等 ensureCtx（attach 媒体时）再补上这一帧
        if (ctx)
            orientListener(ctx, basis);
    };
    const ensureCtx = () => {
        if (ctx)
            return ctx;
        const c = new AudioContext({ latencyHint: 'interactive' });
        const lim = c.createDynamicsCompressor();
        lim.threshold.value = -3;
        lim.knee.value = 0;
        lim.ratio.value = 20;
        lim.attack.value = 0.003;
        lim.release.value = 0.25;
        lim.connect(c.destination);
        ctx = c;
        limiter = lim;
        // context 是后来才建的：把已经收到的那一帧姿态补上，不为此提前创建 context
        if (poseBasisNow)
            orientListener(c, poseBasisNow);
        return c;
    };
    // 跨域且无 CORS 的媒体一进音频图就会静音，所以只接管同源 / blob / data / 显式 CORS 的媒体
    const eligible = (el) => {
        const cs = el.currentSrc || el.src;
        if (!cs)
            return false;
        if (/^(blob|data):/.test(cs))
            return true;
        if (el.crossOrigin === 'anonymous' || el.crossOrigin === 'use-credentials')
            return true;
        try {
            return new URL(cs, location.href).origin === location.origin;
        }
        catch {
            return false;
        }
    };
    /* ================= 2b. 按标签页定位的空间音频 ================= */
    // 只有正在发声的标签页拿非零方位（后台决定），别的标签页留在正前。方位只做水平弧线，
    // 仰角恒为 0。panner 插在 gain 与限幅器之间，响度均衡那一套完全不碰。
    // 本文件是经典脚本，用不到 shared.js 的常量，这里重写一遍上限（与 shared.ts 的 SPATIAL_MAX_AZ 一致）
    const MAX_AZ = 60;
    // 位置用指数平滑走过去（时间常数 0.05 秒），方位改变时不会有咔哒声
    const placeAt = (p, az, el, t) => {
        const a = az * Math.PI / 180;
        const e = el * Math.PI / 180;
        p.positionX.setTargetAtTime(Math.sin(a) * Math.cos(e), t, 0.05);
        p.positionY.setTargetAtTime(Math.sin(e), t, 0.05);
        p.positionZ.setTargetAtTime(-Math.cos(a) * Math.cos(e), t, 0.05); // -Z 是正前方
    };
    // 一个页面里所有媒体的 gain 共用同一个 panner。它只在这里建一次，也只在建的时候 connect 一次：
    // 重复 connect 同一对节点会让信号按连接的条数叠上去。
    const ensurePanner = () => {
        if (panner)
            return panner;
        const c = ensureCtx();
        const p = c.createPanner();
        p.panningModel = 'HRTF';
        p.rolloffFactor = 0; // 只要方向，不要距离衰减
        p.channelCount = 1; // 先混成单声道再定位：HRTF 本来就是双耳卷积，输入越少越干净
        p.channelCountMode = 'explicit';
        placeAt(p, spatialAz, spatialEl, c.currentTime);
        if (limiter)
            p.connect(limiter);
        panner = p;
        return p;
    };
    const dropPanner = () => {
        if (!panner)
            return;
        try {
            panner.disconnect();
        }
        catch { /* 已经断开 */ }
        panner = null;
    };
    // 一个媒体的 gain 接到限幅器：开着空间音频就走 panner，关掉就直连。
    // 改接线前先断开 gain 的所有输出，免得接成两条路把音量叠上去。
    const wire = (rec) => {
        if (!ctx || !limiter)
            return;
        try {
            rec.gain.disconnect();
        }
        catch { /* 还没连过 */ }
        if (!spatialOn) {
            rec.gain.connect(limiter);
            return;
        }
        const p = ensurePanner();
        placeAt(p, spatialAz, spatialEl, ctx.currentTime);
        rec.gain.connect(p);
    };
    const setSpatial = (on, az, el) => {
        if (on === spatialOn && az === spatialAz && el === spatialEl)
            return; // 重复消息不重排一遍
        const toggled = on !== spatialOn;
        spatialOn = on;
        spatialAz = az;
        spatialEl = el;
        if (!on)
            dropPanner();
        if (!ctx || !limiter)
            return; // 音频图还没建起来：attach 时按当前状态接线
        if (on)
            placeAt(ensurePanner(), az, el, ctx.currentTime);
        // 只换方位时 panner 已经在路径上，挪位置就够了；只有开关变了才把每一路 gain 改接
        if (toggled)
            for (const rec of attached.values())
                wire(rec);
    };
    const attach = (el) => {
        if (attached.has(el) || !eligible(el))
            return;
        const c = ensureCtx();
        const lim = limiter;
        if (!lim)
            return; // ensureCtx 必定建好 limiter，这里只是让类型收窄
        let src;
        try {
            src = c.createMediaElementSource(el);
        }
        catch {
            return;
        }
        const an = c.createAnalyser();
        an.fftSize = 2048;
        const gain = c.createGain();
        gain.gain.value = 1;
        src.connect(an);
        an.connect(gain);
        const rec = { an, gain, buf: new Float32Array(an.fftSize), last: 1 };
        attached.set(el, rec);
        wire(rec);
    };
    const tick = () => {
        if (!ctx)
            return;
        let best = -100;
        let playing = false;
        for (const [el, rec] of attached) {
            if (el.paused || el.ended)
                continue;
            playing = true;
            rec.an.getFloatTimeDomainData(rec.buf);
            let sum = 0;
            for (const v of rec.buf)
                sum += v * v;
            const rms = Math.sqrt(sum / rec.buf.length);
            const db = rms > 0 ? 20 * Math.log10(rms) : -100;
            if (db > best)
                best = db;
        }
        myDb = best;
        shownDb = Math.max(myDb, shownDb - 8); // 峰值保持，每 tick 衰减 8 dB
        const now = Date.now();
        const beat = { id: myId, db: myDb, ts: now, playing: playing ? 1 : 0 };
        bc.postMessage(beat);
        post({ __tc: 'beat', ...beat });
        // 是否“参与均衡”看的是播放状态，不是瞬时电平：安静段落不该被当成没在播
        if (playing)
            audioUntil = now + CFG.holdMs;
        let count = now < audioUntil ? 1 : 0;
        for (const [k, v] of peers) {
            if (now - v.ts > CFG.expireMs) {
                peers.delete(k);
                continue;
            }
            if (now < (v.audibleUntil ?? 0))
                count++;
        }
        if (count >= 2)
            countUntil = now + CFG.holdMs;
        lastCount = count;
        let target = 1;
        if (count >= 2 && playing) {
            const tDb = CFG.targetDb - 10 * Math.log10(count);
            const level = Math.max(shownDb, CFG.silentDb); // 用峰值保持值，增益不追瞬时抖动
            target = Math.min(CFG.maxBoost, Math.max(CFG.minGain, 10 ** ((tDb - level) / 20)));
        }
        for (const [el, rec] of attached) {
            // volume 在接入音频图后不再起作用，自己乘回来，保持网站自己的音量条可用
            const mirror = el.muted ? 0 : el.volume;
            const g = target * mirror;
            const tau = g < rec.last ? 0.08 : 0.4;
            rec.gain.gain.setTargetAtTime(g, ctx.currentTime, tau);
            rec.last = g;
        }
        lastTarget = target;
    };
    const resume = () => { if (ctx && ctx.state === 'suspended')
        void ctx.resume(); };
    document.addEventListener('pointerdown', resume, true);
    document.addEventListener('keydown', resume, true);
    /* ================= 3. 均衡面板 ================= */
    const FLOOR_DB = -60; // 条形的左端
    const rows = new Map();
    let peerSeq = 0;
    const dbPct = (db) => Math.max(0, Math.min(100, ((db - FLOOR_DB) / -FLOOR_DB) * 100));
    const badge = () => {
        if (!document.body || document.getElementById('__ws_hud'))
            return;
        const d = document.createElement('div');
        d.id = '__ws_hud';
        d.style.cssText = 'position:fixed;right:10px;bottom:10px;z-index:2147483647;display:none;width:176px;' +
            'font:11px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;color:#ddd;background:#000c;' +
            'padding:6px 8px;border-radius:6px;pointer-events:none;box-shadow:0 1px 6px #0006';
        const head = document.createElement('div');
        head.id = '__ws_head';
        head.style.cssText = 'color:#9a9a9a;margin-bottom:4px';
        const body = document.createElement('div');
        body.id = '__ws_rows';
        d.append(head, body);
        document.body.appendChild(d);
        // 旧版 Tampermonkey 脚本还在用 #__loud_badge 这个 id 每 100 ms 重写同一个节点，
        // 会让 HUD 闪。把那个节点摘掉，它之后就找不到目标、停止重写。
        document.getElementById('__loud_badge')?.remove();
    };
    const makeRow = (key, label) => {
        const wrap = document.createElement('div');
        wrap.style.cssText = 'display:flex;align-items:center;gap:6px;margin-top:2px';
        const lbl = document.createElement('span');
        lbl.style.cssText = 'width:26px;color:#888;flex:none;white-space:nowrap';
        lbl.textContent = label;
        const track = document.createElement('div');
        track.style.cssText = 'position:relative;flex:1;height:7px;background:#ffffff1a;border-radius:2px;overflow:hidden';
        const fill = document.createElement('div');
        fill.style.cssText = 'position:absolute;top:0;bottom:0;left:0;width:0;background:#3f6';
        const mark = document.createElement('div');
        mark.style.cssText = 'position:absolute;top:0;bottom:0;width:1px;background:#fff9';
        track.append(fill, mark);
        const gain = document.createElement('span');
        gain.style.cssText = 'width:40px;flex:none;text-align:right';
        wrap.append(lbl, track, gain);
        document.getElementById('__ws_rows')?.appendChild(wrap);
        const rec = { wrap, lbl, fill, mark, gain };
        rows.set(key, rec);
        return rec;
    };
    // 只在“确实在均衡”时显示：本页在播 + 至少两路同时在播
    const paint = () => {
        const b = document.getElementById('__ws_hud');
        if (!b)
            return;
        document.getElementById('__loud_badge')?.remove();
        const now = Date.now();
        if (now >= audioUntil || now >= countUntil) {
            if (b.style.display !== 'none')
                b.style.display = 'none';
            return;
        }
        b.style.display = 'block';
        const tDb = CFG.targetDb - 10 * Math.log10(Math.max(2, lastCount));
        const markPct = `${dbPct(tDb)}%`;
        const setRow = (key, label, db, gainDb) => {
            const rec = rows.get(key) ?? makeRow(key, label);
            // 条形画的是均衡之后的电平，所以正常状态下每一条都收在同一根目标线上
            rec.fill.style.width = `${dbPct(db + gainDb)}%`;
            rec.mark.style.left = markPct;
            const color = gainDb > 0.3 ? '#3f6' : gainDb < -0.3 ? '#fb3' : '#888';
            rec.fill.style.background = color;
            rec.gain.style.color = color;
            rec.gain.textContent = `${gainDb > 0 ? '+' : ''}${gainDb.toFixed(0)}dB`;
        };
        setRow('me', '本页', shownDb, 20 * Math.log10(lastTarget || 1e-4));
        const alive = new Set(['me']);
        for (const [id, v] of peers) {
            // 心跳过期且可听保持也过了才收掉这一行，静音段里行不会反复消失重建
            if (now - v.ts > CFG.expireMs && now >= (v.audibleUntil ?? 0))
                continue;
            alive.add(id);
            const label = rows.get(id)?.lbl.textContent ?? `P${++peerSeq}`;
            const db = v.lastDb ?? v.db;
            const g = Math.min(CFG.maxBoost, Math.max(CFG.minGain, 10 ** ((tDb - db) / 20)));
            setRow(id, label, db, 20 * Math.log10(g));
        }
        for (const [k, rec] of rows) {
            if (!alive.has(k)) {
                rec.wrap.remove();
                rows.delete(k);
            }
        }
        const head = document.getElementById('__ws_head');
        if (head)
            head.textContent = `均衡 · ${lastCount} 路 · 目标 ${tDb.toFixed(0)} dBFS`;
    };
    const start = () => {
        badge();
        paint();
        setInterval(() => { tick(); paint(); }, CFG.tickMs);
    };
    if (document.readyState === 'complete')
        start();
    else
        window.addEventListener('load', start, { once: true });
    // 空间音频的只读快照：返回的必须是能结构化克隆的普通值，别把 AudioNode 本身塞进去
    window.__wsSpatial = () => {
        const node = panner;
        if (!node)
            return { on: spatialOn, az: spatialAz, el: spatialEl, panners: [] };
        const one = {
            panningModel: node.panningModel,
            channelCount: node.channelCount,
            channelCountMode: node.channelCountMode,
            rolloffFactor: node.rolloffFactor,
            // setTargetAtTime 是渐变的：这几个值是读的那一刻正在生效的位置
            x: node.positionX.value,
            y: node.positionY.value,
            z: node.positionZ.value,
        };
        return {
            on: spatialOn,
            az: spatialAz,
            el: spatialEl,
            panners: [...attached.keys()].map(() => ({ ...one })),
        };
    };
    // 头部姿态的只读快照：listener 的当前 forward/up 是 setTargetAtTime 过渡中的值
    window.__wsHead = () => {
        const l = ctx?.listener;
        return {
            q: poseQ ? [...poseQ] : null,
            t: poseT,
            frames: poseFrames,
            lastArrival: poseArrival,
            hasCtx: ctx !== null,
            forward: l ? [l.forwardX.value, l.forwardY.value, l.forwardZ.value] : null,
            up: l ? [l.upX.value, l.upY.value, l.upZ.value] : null,
        };
    };
    // 弹窗的工作状态用的自述。后台在弹窗打开时按需来读（chrome.scripting.executeScript），页面自己不往外推，
    // 所以平时没有任何开销，也不经过姿态那条通道。报的是此刻实际的情况，不是「收到过什么消息」：
    // 声像节点在不在、它现在在哪个方位、听者朝向离最近一帧姿态要求的朝向差多少
    window.__wsReport = () => {
        const deg = 180 / Math.PI;
        // 在出声：在播、没有静音、音量不为 0（音量是 tick 里自己乘进 gain 的，0 就是没有声音）
        const audible = (el) => !el.paused && !el.ended && !el.muted && el.volume > 0;
        let playing = 0;
        for (const el of attached.keys())
            if (audible(el))
                playing++;
        // 顶层页面里在出声、却没有接进音频图的媒体（跨站又没有 CORS 的、接管失败的）：它们直接出声，不经过声像节点
        let bypass = 0;
        for (const el of new Set([...media, ...allMedia()]))
            if (!attached.has(el) && audible(el))
                bypass++;
        // 位置是 setTargetAtTime 推过去的：读到的是这一刻正在生效的值。节点刚建、位置还在原点时方位没有意义
        let at = null;
        if (panner) {
            const x = panner.positionX.value;
            const z = panner.positionZ.value;
            if (Math.hypot(x, z) > 1e-6)
                at = Math.atan2(x, -z) * deg; // -Z 是正前方
        }
        // 听者的 forward 和 up 各自与最近一帧要求的差多少度，取大的那个：只侧倾不转头时 forward 不变，要靠 up 看出来
        let turnErr = null;
        if (ctx && poseBasisNow) {
            const l = ctx.listener;
            const gap = (x, y, z, [wx, wy, wz]) => {
                const n = Math.hypot(x, y, z);
                return n > 1e-9 ? Math.acos(Math.max(-1, Math.min(1, (x * wx + y * wy + z * wz) / n))) * deg : 180;
            };
            turnErr = Math.max(gap(l.forwardX.value, l.forwardY.value, l.forwardZ.value, poseBasisNow.forward), gap(l.upX.value, l.upY.value, l.upZ.value, poseBasisNow.up));
        }
        return {
            graph: ctx !== null,
            running: ctx !== null && ctx.state === 'running',
            media: attached.size,
            playing,
            bypass,
            on: spatialOn,
            panner: panner !== null,
            az: spatialAz,
            at,
            poseFrames,
            // 最近一次是复位（q: null）时不算有姿态
            poseAgeMs: poseQ !== null && poseArrival !== null ? performance.now() - poseArrival : null,
            turnErr,
        };
    };
    window.__wsLoud = () => ({
        db: myDb,
        shown: shownDb,
        gain: lastTarget,
        count: lastCount,
        peers: peers.size,
        media: attached.size,
    });
})();
