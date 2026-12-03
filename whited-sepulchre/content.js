"use strict";
(() => {
    // 扩展被重新加载/更新后，页面里旧 content script 的 chrome.* 调用会同步抛错。
    // 一旦出现这类错误就把通道判死，后续什么都别再试。
    let dead = false;
    // 把扩展版本号写进 DOM（跨 world 共享），排查“页面里跑的是哪个构建”用得上
    try {
        document.documentElement.dataset.wsVersion = chrome.runtime.getManifest().version;
    }
    catch {
        dead = true;
    }
    /* ================= 三连 Esc ================= */
    // 第三下 Esc 在“松开”时才触发，不在按下时触发。原因：Chrome 在窗口全屏时，
    // Esc 按下会启动“长按 1.5 秒退出全屏”的计时，只有同一个页面收到 Esc 松开才会停表。
    // 若在按下时就关掉 / 切走当前标签，松开事件到不了浏览器，计时到点窗口就退出全屏。
    // 详见 NOTES.md。
    if (window.top === window) {
        const MAX_GAP = 600; // 相邻两次 Esc 的最大间隔（ms）
        const MAX_HOLD = 1400; // 第三下按住超过这个时间就算“长按”，交给 Chrome 自己处理
        let hits = 0;
        let last = 0;
        let armedAt = 0;
        addEventListener('keydown', (e) => {
            // 页面脚本合成的按键（isTrusted 为 false）不算，免得网页替用户关掉标签
            if (dead || !e.isTrusted || e.key !== 'Escape' || e.repeat)
                return;
            // 只观察，不拦默认行为：站点的 Esc 照常工作
            const now = Date.now();
            hits = now - last <= MAX_GAP ? hits + 1 : 1;
            last = now;
            if (hits < 3)
                return;
            hits = 0;
            armedAt = now;
        }, true);
        addEventListener('keyup', (e) => {
            if (dead || !e.isTrusted || e.key !== 'Escape' || armedAt === 0)
                return;
            const held = Date.now() - armedAt;
            armedAt = 0;
            if (held > MAX_HOLD)
                return;
            try {
                chrome.runtime.sendMessage({ type: 'collapse', host: location.hostname }, (res) => {
                    const err = chrome.runtime.lastError;
                    document.documentElement.dataset.tcResult = JSON.stringify(res === undefined ? { ok: false, error: err ? err.message : 'no-response' } : res);
                });
            }
            catch {
                dead = true;
            }
        }, true);
    }
    /* ================= 响度心跳中继：页面 -> 后台 -> 页面 =================
       MAIN world 拿不到 chrome.*，isolated world 经一条长连接把心跳交给后台。板子只在后台内存里维护一份：
       只有一个写者，各标签不会互相覆盖条目，也不落盘。不同域名的标签页经后台互相看见。
       只有建了音频图的页面才会发心跳，所以也只有它们会连上来、收到板子。 */
    const BOARD_PORT = 'lc-board'; // 与 background.ts 的 BOARD_PORT 一致
    let boardPort = null;
    const push = (board) => {
        try {
            window.postMessage({ __tc: 'board', board }, '*');
        }
        catch { /* 页面已卸载 */ }
    };
    const openBoardPort = () => {
        if (dead)
            return null;
        if (boardPort)
            return boardPort;
        try {
            const p = chrome.runtime.connect({ name: BOARD_PORT });
            p.onMessage.addListener((m) => {
                const board = m !== null && typeof m === 'object' && 'board' in m ? m.board : undefined;
                if (board !== null && typeof board === 'object')
                    push(board);
            });
            // 后台被回收时端口断开：下一拍心跳再连。扩展已失效时 connect 会同步抛错，在下面判死
            p.onDisconnect.addListener(() => {
                void chrome.runtime.lastError;
                if (boardPort === p)
                    boardPort = null;
            });
            boardPort = p;
            return p;
        }
        catch {
            dead = true;
            return null;
        }
    };
    window.addEventListener('message', (e) => {
        if (dead || e.source !== window)
            return;
        const d = e.data;
        if (!d || d.__tc !== 'beat' || typeof d.id !== 'string')
            return;
        const entry = {
            id: d.id,
            db: typeof d.db === 'number' ? d.db : -100,
            ts: typeof d.ts === 'number' ? d.ts : Date.now(),
            ...(typeof d.playing === 'number' ? { playing: d.playing } : {}),
        };
        const port = openBoardPort();
        try {
            port?.postMessage({ entry });
        }
        catch {
            if (boardPort === port)
                boardPort = null;
        }
    });
    /* ================= 空间音频：后台分配的方位转给页面 =================
       方位由后台按可听标签算出（见 background.ts），经 chrome.tabs.sendMessage 到这里；
       MAIN world 的 main-core 拿不到 chrome.*，所以和响度心跳一样走 postMessage 过桥。
       头部姿态走同一条通道：25–60 帧/秒的连续消息，页面还没装好监听时先缓存最近一帧，加载完再补发。 */
    let lastPose = null;
    const postPose = (q, t) => {
        lastPose = { q, t };
        try {
            window.postMessage({ __tc: 'pose', q, t }, '*');
        }
        catch { /* 页面已卸载 */ }
    };
    const acceptPose = (q, t) => {
        if (q !== null && (!Array.isArray(q) || q.length !== 4 ||
            !q.every((v) => typeof v === 'number' && Number.isFinite(v))))
            return;
        postPose(q === null ? null : q.slice(), typeof t === 'number' && Number.isFinite(t) ? t : 0);
    };
    try {
        chrome.runtime.onMessage.addListener((message) => {
            if (dead || typeof message !== 'object' || message === null)
                return;
            const m = message;
            if (m.type === 'ws-pose') {
                acceptPose(m.q, m.t);
                return;
            }
            if (m.type !== 'ws-place')
                return;
            try {
                window.postMessage({
                    __tc: 'place',
                    on: m.on === true,
                    az: typeof m.az === 'number' ? m.az : 0,
                    el: typeof m.el === 'number' ? m.el : 0,
                }, '*');
            }
            catch { /* 页面已卸载 */ }
        });
        // 页面刚跑起来时先问一次自己的方位，后台按 sender.tab.id 回一条 ws-place，
        // 顺带把最新的头部姿态塞在回复里，新标签页不用等下一帧。
        // 刷新前后标签 id 不变，后台记的「上次发过什么」可能还是刷新前的值，所以这条请求每次都发。
        chrome.runtime.sendMessage({ type: 'spatial-hello' })
            .then((reply) => { if (reply?.pose)
            acceptPose(reply.pose.q, reply.pose.t); })
            .catch(() => { });
    }
    catch {
        dead = true;
    }
    // content script 在 document_start 就跑了，main-core 的消息监听可能还没装好：
    // 页面加载完再补发一次缓存的姿态。之后到达的帧直接转发，不会走这里。
    const repostPose = () => { if (lastPose)
        postPose(lastPose.q, lastPose.t); };
    if (document.readyState === 'complete')
        repostPose();
    else
        window.addEventListener('load', repostPose, { once: true });
})();
