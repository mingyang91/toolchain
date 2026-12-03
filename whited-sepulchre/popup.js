"use strict";
(() => {
    const CLOSED_KEY = 'tc.closed';
    const el = (id) => {
        const node = document.getElementById(id);
        if (!node)
            throw new Error(`缺少 #${id}`);
        return node;
    };
    const msg = el('msg');
    const show = (text, ok) => {
        msg.textContent = text;
        msg.style.color = ok ? '#7c7' : '#e66';
    };
    const send = async (message) => {
        try {
            return await chrome.runtime.sendMessage(message);
        }
        catch {
            return undefined;
        }
    };
    const readSettings = async () => {
        const o = await chrome.storage.sync.get({ [SETTINGS_KEY]: DEFAULTS });
        return parseSettings(o[SETTINGS_KEY]);
    };
    // 文本框上次由程序填入的内容：用户改过没保存时，加入 / 移除按钮不覆盖它
    let filled = '';
    const fillHosts = (hosts) => {
        const box = el('hosts');
        if (box.value !== filled)
            return;
        box.value = filled = hosts.join('\n');
    };
    const spatial = el('spatial');
    const headTracking = el('headTracking');
    // 头部追踪开关最近一次确认过的值（读到的、成功写进去的，或设置变动通知带来的）：
    // 写失败时退回它，不退回「这次想改成的反面」
    let headSaved = false;
    // 收到过几次设置变动通知：写入期间它变了，说明有更新的值，以通知为准
    let headNotes = 0;
    const fillForm = (s) => {
        el('hosts').value = filled = s.hosts.join('\n');
        spatial.checked = s.spatial;
        headTracking.checked = headSaved = s.headTracking;
        const scope = document.querySelector(`input[name="scope"][value="${s.escScope === 'list' ? 'list' : 'current'}"]`);
        if (scope)
            scope.checked = true;
        const mode = document.querySelector(`input[name="mode"][value="${s.mode === 'collapse' ? 'collapse' : 'close'}"]`);
        if (mode)
            mode.checked = true;
    };
    /* ---------- 空间音频开关 ---------- */
    // 勾上 / 取消立刻写进 storage：后台的 storage.onChanged 会重算并重发方位，不用等「保存」。
    // 写之前先把下面那一行换成「正在确认」：改动之前问到的状态已经不对了，不留在屏幕上
    spatial.onchange = async () => {
        holdSpatial();
        const s = await readSettings();
        await chrome.storage.sync.set({ [SETTINGS_KEY]: { ...s, spatial: spatial.checked } });
        show(spatial.checked ? '空间音频已开启' : '空间音频已关闭', true);
        refreshPage();
    };
    /* ---------- 头部追踪：开关与连接状态 ---------- */
    const headRow = el('headRow');
    const headLine = el('headState');
    const headDiag = el('headDiag');
    const headRetry = el('headRetry');
    // 短状态留在面板，具体原因与下一步放在详情。
    const HEAD_TEXT = {
        // 开关勾着、后台却说关着：两边没有对上
        off: '开关已打开，后台还没有开始连接。点「重新检测」',
        unsupported: '头部追踪需要 macOS 14 以上和支持头部追踪的 AirPods',
        connecting: '正在连接本机程序…',
        'no-host': '没有找到本机程序。在仓库里运行 ./native/install.sh，然后点「重新检测」',
        forbidden: '本机程序的登记里没有这个扩展。重新运行 ./native/install.sh，然后点「重新检测」',
        'host-failed': '本机程序没有正常启动。重新运行 ./native/install.sh，然后点「重新检测」',
        'needs-auth': '等待系统授权。请在系统弹窗里点「允许」；没有看到弹窗时，运行 README「前台授权」一节的命令，然后点「重新检测」',
        unauthorized: '系统没有允许读取运动数据。到「系统设置 → 隐私与安全性 → 运动与健身」里打开，然后点「重新检测」',
        unavailable: '系统报告现在读不到耳机运动数据。请确认 AirPods 已连接并戴上，然后点「重新检测」',
        'no-headphones': '没有检测到 AirPods。请连接并戴上',
        waiting: '已连接本机程序，最近 3 秒没有收到耳机数据。请确认 AirPods 已连接并戴上',
    };
    const HEAD_SHORT = {
        off: '姿态 · 未连接 ?', unsupported: '姿态 · 不支持 !', connecting: '姿态 · 连接中 …',
        'no-host': '姿态 · 未找到程序 !', forbidden: '姿态 · 登记异常 !', 'host-failed': '姿态 · 启动失败 !',
        'needs-auth': '姿态 · 待授权 ?', unauthorized: '姿态 · 授权受限 !', unavailable: '姿态 · 不可用 !',
        'no-headphones': '姿态 · 未检测到耳机 ?', waiting: '姿态 · 无数据 ?',
    };
    const headReason = el('headReason');
    const headRate = el('headRate');
    const hideHead = () => {
        headRow.hidden = true;
        headDiag.hidden = true;
        headReason.hidden = true;
        headRate.hidden = true;
        headRetry.hidden = true;
    };
    // 状态行只写后台观察到的事实；status 为 undefined 表示后台没有回复
    const paintHead = (status) => {
        if (!headTracking.checked) {
            hideHead();
            return;
        }
        let text = '读不到后台的状态。点「重新检测」再试一次';
        let tone = 'bad';
        let retry = true;
        let short = '姿态 · 状态未知 ?';
        if (status?.state === 'streaming' && status.hz) {
            text = `本机姿态数据正在到达${status.source === 'sim' ? '（合成姿态，不是耳机）' : ''}`;
            short = '姿态 ✓';
            tone = 'ok';
            retry = false;
        }
        else if (status?.state === 'streaming') {
            // 3 秒内有过姿态帧，但最近 1 秒一帧也没有：不写「工作中」
            text = '刚才还有数据，最近 1 秒没有收到新的。请确认 AirPods 仍然戴着';
            short = '姿态 · 暂无新数据 ?';
            tone = '';
            retry = false;
        }
        else if (status?.state === 'connecting' && status.error && !status.source) {
            // 还没有发起连接（原因在下面那一行，例如查不到运行平台）：不说「正在连接」。
            // 带着 source 的是另一回事：本机程序已经连上并报过状态帧，error 是它报的，走下面的通用分支
            text = '还没有开始连接本机程序。点「重新检测」';
            short = '姿态 · 未连接 ?';
        }
        else if (status) {
            text = HEAD_TEXT[status.state];
            short = HEAD_SHORT[status.state];
            tone = status.state === 'connecting' ? '' : 'bad';
            retry = status.state !== 'unsupported';
        }
        // 找不到 / 没登记这两种，Chrome 的原文不比上面那句多说什么，不重复显示
        const diag = !status?.error || status.state === 'no-host' || status.state === 'forbidden' ? ''
            : `${status.state === 'host-failed' ? '仍然不行就把这一行告诉我：' : '系统信息：'}${status.error}`;
        // 内容没变就不重写：每秒一次的轮询不该让读屏软件反复朗读
        if (status?.source === 'sim')
            short += ' · 模拟';
        if (headLine.textContent !== short)
            headLine.textContent = short;
        headLine.className = tone;
        headReason.textContent = text;
        headReason.hidden = false;
        const rate = status?.state === 'streaming' ? `${status.hz ?? 0} Hz` : '';
        if (headRate.textContent !== rate)
            headRate.textContent = rate;
        headRate.hidden = rate === '';
        headRetry.hidden = !retry;
        if (headDiag.textContent !== diag)
            headDiag.textContent = diag;
        headDiag.hidden = diag === '';
        headRow.hidden = false;
    };
    // 回复按发出的先后编号：轮询与「重新检测」交错时，只画最后发出的那一次的回复
    let headSeq = 0;
    let headInFlight = 0;
    const askHead = async (type, auto = false) => {
        const seq = ++headSeq;
        headInFlight++;
        const status = await send(auto ? { type, auto } : { type });
        headInFlight--;
        if (seq === headSeq)
            paintHead(status);
    };
    headRetry.onclick = async () => {
        headRetry.disabled = true;
        await askHead('head-retry');
        headRetry.disabled = false;
    };
    // 每秒读一次，只读：后台不会因为这条消息重连。开关关着时不问，免得白白叫醒后台；
    // 上一次还没回来时也不问：后台回得慢的时候，新的询问会让旧的回复作废，状态行就一直画不出来
    setInterval(() => { if (headTracking.checked && headInFlight === 0)
        void askHead('head-status'); }, 1000);
    // 勾上 / 取消立刻写进 storage：后台据此连 / 断 native host，取消时还会广播复位。
    // 这里不说「已开启」：连没连上、有没有数据，看开关下面那一行。
    // 写的时候先把开关禁用：连着点两下时，两次写入不会交错
    headTracking.onchange = async () => {
        const on = headTracking.checked;
        headSeq++; // 改动之前发出的询问作废
        headTracking.disabled = true;
        try {
            const s = await readSettings();
            const notesBefore = headNotes;
            await chrome.storage.sync.set({ [SETTINGS_KEY]: { ...s, headTracking: on } });
            // 写入期间来过设置变动通知的话（自己这次的，或者别处更晚的一次），以通知为准
            if (headNotes === notesBefore)
                headSaved = on;
            show(headSaved ? '头部追踪开关已打开，连接情况见开关下方' : '头部追踪已关闭', true);
        }
        catch (err) {
            show(`头部追踪开关没有保存：${clampDiag(err instanceof Error ? err.message : String(err))}`, false);
        }
        finally {
            headTracking.checked = headSaved;
            headTracking.disabled = false;
            // 改动之前问到的页面确认作废：开着的等下一次回复，关着的当场写「未启用」
            headPageSeen = null;
            refreshPage();
        }
        if (!headTracking.checked)
            hideHead();
        // 刚勾上：后台此刻没有打开的连接才重连，连着的不动（由后台在动手的那一刻判断）
        else if (on)
            await askHead('head-retry', true);
        else
            await askHead('head-status'); // 关没有关成：开关退回勾选，照常显示状态
    };
    /* ---------- 工作状态：发声标签的方位与页面确认、头部追踪在当前标签里的确认 ---------- */
    // 判定和文字都在 shared.ts（spatialLineOf、spatialConfirmLine、headPageLine）：这里只管问后台、把结果画出来
    const spatialState = el('spatialState');
    const spatialTabs = el('spatialTabs');
    const headPage = el('headPage');
    const spatialDetails = el('spatialDetails');
    const spatialDiag = el('spatialDiag');
    const spatialReason = el('spatialReason');
    // 一句状态。内容没变就不重写：每秒一次的轮询不该让读屏软件反复朗读；line 为 null 时收起这一行
    const setLine = (node, line) => {
        node.hidden = line === null;
        if (!line)
            return;
        if (node.textContent !== line.text)
            node.textContent = line.text;
        node.classList.toggle('ok', line.tone === 'ok');
        node.classList.toggle('bad', line.tone === 'bad');
    };
    const piece = (tag, cls, text) => {
        const node = document.createElement(tag);
        node.className = cls;
        node.textContent = text;
        return node;
    };
    /* ---------- 手动位置：拖动卡片、键盘微调、复位 ----------
       手动位置写在 storage.session 的 MANUAL_KEY 里（标签 id -> 方位），后台听到变动就重算并发给页面。
       手动位置覆盖自动位置：窗口再移动也不动它，直到复位、标签关闭或浏览器重启。 */
    const spatialRef = el('spatialRef');
    const spatialRefRow = el('spatialRefRow');
    const spatialAuto = el('spatialAuto');
    // 写进去之后、后台重算还没到的这一小段时间里，卡片先停在放下的地方，不被旧回复拉回去
    let pending = null;
    const PENDING_MS = 1500;
    const writeManual = async (id, az) => {
        const o = await chrome.storage.session.get(MANUAL_KEY);
        const manual = id === null ? {} : parseManual(o[MANUAL_KEY]);
        if (id !== null) {
            if (az === null)
                delete manual[id];
            else
                manual[id] = Math.round(Math.max(-SPATIAL_MAX_AZ, Math.min(SPATIAL_MAX_AZ, az)));
        }
        pending = id === null ? null : { id, az: az === null ? null : manual[id] ?? null, until: Date.now() + PENDING_MS };
        await chrome.storage.session.set({ [MANUAL_KEY]: manual });
        show(id === null ? '全部复位到自动位置' : az === null ? '已复位到自动位置' : `已手动放在${azLabel(manual[id] ?? 0)}`, true);
        rowsShown = '';
        refreshPage();
    };
    // 卡片的列：27 列的网格里占 9 列，左边缘从第 1 列（-60°）到第 19 列（+60°）
    const columnOf = (az) => 1 + Math.round((Math.max(-60, Math.min(60, az ?? 0)) + 60) * 18 / 120);
    // 一张卡片的拖动：按下后横向移动超过 4 px 才算拖动，否则还是原来的点击（打开详情）
    let dragging = false;
    const makeDraggable = (button, li, t) => {
        let start = null;
        let moved = false;
        let az = t.az ?? 0;
        button.onpointerdown = (e) => {
            if (e.button !== 0)
                return;
            start = { x: e.clientX, az: t.az ?? 0, pointer: e.pointerId };
            moved = false;
            az = start.az;
            button.setPointerCapture(e.pointerId);
        };
        button.onpointermove = (e) => {
            if (!start || e.pointerId !== start.pointer)
                return;
            const dx = e.clientX - start.x;
            if (!moved && Math.abs(dx) < 4)
                return;
            moved = true;
            dragging = true;
            button.classList.add('dragging');
            // 列宽 = 方位区宽度 / 27，18 列对应 120°：每像素 180 / 宽度 度
            const width = spatialTabs.clientWidth || 1;
            az = Math.round(Math.max(-60, Math.min(60, start.az + dx * 180 / width)));
            li.style.gridColumn = `${columnOf(az)} / span 9`;
            button.title = `${t.title} · ${azLabel(az)} · 手动（拖动中）`;
        };
        const end = (e, commit) => {
            if (!start || e.pointerId !== start.pointer)
                return;
            start = null;
            button.classList.remove('dragging');
            dragging = false;
            if (moved && commit)
                void writeManual(t.id, az);
            else if (moved)
                rowsShown = '';
        };
        button.onpointerup = (e) => end(e, true);
        button.onpointercancel = (e) => end(e, false);
        // 拖动结束时浏览器还会补一个 click：这一下不算点击
        button.addEventListener('click', (e) => { if (moved) {
            e.stopImmediatePropagation();
            moved = false;
        } }, { capture: true });
        button.ondblclick = () => { if (t.manual !== null)
            void writeManual(t.id, null); };
        button.onkeydown = (e) => {
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                e.preventDefault();
                void writeManual(t.id, (t.az ?? 0) + (e.key === 'ArrowLeft' ? -5 : 5));
            }
            else if ((e.key === 'Delete' || e.key === 'Backspace') && t.manual !== null) {
                e.preventDefault();
                void writeManual(t.id, null);
            }
        };
    };
    // 水平位置按实际分配角度映射；相邻卡片有重叠时才换行，保留左右的真实距离关系。
    let rowsShown = '[]';
    const paintRows = (given) => {
        if (dragging)
            return; // 正在拖的卡片不被每秒的刷新重建
        const hold = pending && Date.now() < pending.until ? pending : null;
        if (pending && !hold)
            pending = null;
        // 刚放下的那张：后台还没把新位置发出去时，先按放下的位置画；回复跟上了就不再替它画
        const rows = given.map((t) => {
            if (!hold || t.id !== hold.id)
                return t;
            if (t.manual === hold.az) {
                pending = null;
                return t;
            }
            return hold.az === null ? t : { ...t, manual: hold.az, az: hold.az };
        });
        const key = JSON.stringify(rows);
        if (key === rowsShown)
            return;
        rowsShown = key;
        const anyManual = rows.some((t) => t.manual !== null);
        spatialAuto.hidden = !anyManual;
        spatialRefRow.hidden = spatialRef.options.length <= 2 && !anyManual;
        spatialRef.hidden = spatialRef.options.length <= 2;
        const occupied = [];
        const cards = [];
        const diagnostics = [];
        for (const t of rows) {
            const confirm = spatialConfirmLine(t);
            const mark = t.confirm.kind === 'ok' ? '✓' : t.confirm.kind === 'no-answer' ? '?' : '!';
            const az = azLabel(t.az);
            // 位置从哪里来：手动，或者窗口在哪块显示器上（不知道时不写）
            const source = t.manual !== null ? '手动' : t.screen !== null ? `自动 · 窗口在${t.screen}` : '自动';
            const col = columnOf(t.az);
            let row = occupied.findIndex((cols) => cols.every((c) => Math.abs(c - col) >= 9));
            if (row < 0) {
                row = occupied.length;
                occupied.push([]);
            }
            occupied[row]?.push(col);
            const li = document.createElement('li');
            li.style.gridColumn = `${col} / span 9`;
            li.style.gridRow = String(row + 1);
            const button = document.createElement('button');
            button.type = 'button';
            button.className = `soundCard ${confirm.tone}${t.current ? ' current' : ''}${t.manual !== null ? ' manual' : ''}`;
            button.title = `${t.title} · ${az} · ${source}${t.current ? ' · 当前标签' : ''} · ${confirm.text}`;
            button.dataset.tab = String(t.id);
            button.setAttribute('aria-label', button.title);
            button.setAttribute('aria-controls', 'spatialDetails');
            button.append(piece('span', 'tabMark', mark), piece('span', 'tabTitle', t.title));
            li.append(button);
            cards.push(li);
            const diag = document.createElement('li');
            diag.tabIndex = -1;
            const title = piece('span', 'diagTitle', `${az} · ${t.title}`);
            title.title = t.title;
            diag.append(title, piece('div', `note ${confirm.tone}`, confirm.text), piece('div', 'note', source));
            if (t.manual !== null) {
                const reset = document.createElement('button');
                reset.type = 'button';
                reset.className = 'ghost';
                reset.textContent = '复位到自动';
                reset.onclick = () => { void writeManual(t.id, null); };
                diag.append(reset);
            }
            diagnostics.push(diag);
            button.onclick = () => { spatialDetails.open = true; diag.focus(); };
            makeDraggable(button, li, t);
        }
        spatialTabs.replaceChildren(...cards);
        spatialDiag.replaceChildren(...diagnostics);
        el('spatialField').hidden = rows.length === 0;
    };
    spatialAuto.onclick = () => { void writeManual(null, null); };
    // 参照显示器：哪块屏幕的中心算正前方。只有一块显示器时不显示这个选择
    let refWanted = '';
    const fillRef = async () => {
        let displays = [];
        try {
            displays = (await chrome.system.display.getInfo())
                .filter((d) => d.isEnabled !== false && d.mirroringSourceId === '')
                .map((d) => ({ id: d.id, name: d.name, isPrimary: d.isPrimary, bounds: d.bounds }));
        }
        catch { /* 没有权限：只有主显示器一项 */ }
        const options = [new Option('主显示器的中心', '')];
        for (const d of displays) {
            const where = d.isPrimary ? '（主）' : '';
            options.push(new Option(`${displayLabel(displays, d)}${where} · ${d.bounds.width}×${d.bounds.height}`, d.id));
        }
        spatialRef.replaceChildren(...options);
        // 设置里的那块已经拔掉时显示主显示器：后台此时也退回主显示器
        spatialRef.value = options.some((o) => o.value === refWanted) ? refWanted : '';
        rowsShown = '';
    };
    spatialRef.onchange = async () => {
        const s = await readSettings();
        refWanted = spatialRef.value;
        await chrome.storage.sync.set({ [SETTINGS_KEY]: { ...s, spatialRef: refWanted } });
        show('正前方已更改', true);
        refreshPage();
    };
    try {
        chrome.system.display.onDisplayChanged.addListener(() => { void fillRef(); });
    }
    catch { /* 没有权限 */ }
    // 空间音频开关刚改：手里的状态和还在路上的回复都是改动之前的，先撤下，等新的回复
    const holdSpatial = () => {
        pageSeq++;
        pageAgain = pageBusy;
        setLine(spatialState, { text: '正在确认…', tone: '' });
        spatialReason.hidden = true;
        paintRows([]);
    };
    // 设置读到之前不写「未启用」：那时开关显示的还不是实际的设置
    let settingsKnown = false;
    // 后台最近一次回的、头部追踪在当前标签里的确认；还没有、或已经作废时为 null
    let headPageSeen = null;
    const paintHeadPage = () => {
        const line = !settingsKnown ? null : !headTracking.checked ? headPageLine({ state: 'off' })
            : headPageSeen && headPageSeen.state !== 'off' ? headPageLine(headPageSeen) : null;
        setLine(headPage, line);
        setLine(el('headSummary'), { text: line?.tone === 'bad' ? '详情 ?' : '详情', tone: line?.tone === 'bad' ? 'bad' : '' });
    };
    const paintPage = (res) => {
        const reply = res;
        if (reply?.spatial && reply.head) {
            setLine(spatialState, spatialLineOf(reply.spatial));
            spatialReason.hidden = true;
            setLine(el('spatialSummary'), { text: spatialLineOf(reply.spatial).tone === 'bad' ? '详情 !' : '详情', tone: spatialLineOf(reply.spatial).tone });
            paintRows(spatialRowsOf(reply.spatial));
            headPageSeen = reply.head;
        }
        else {
            // 后台没有回复，或回的不是这份状态：还是更新之前的后台、或者它读设置失败了
            setLine(spatialState, { text: '状态未知 ?', tone: 'bad' });
            setLine(spatialReason, { text: '读不到后台的状态。到 chrome://extensions 重新加载这个扩展再看', tone: 'bad' });
            setLine(el('spatialSummary'), { text: '详情 ?', tone: 'bad' });
            paintRows([]);
            headPageSeen = null;
        }
        paintHeadPage();
    };
    // 每秒问一次，只读。上一次还没回来时不问；开关改动之前发出的询问，回复来了也不画
    let pageSeq = 0;
    let pageBusy = false;
    // 上一次还没回来时开关又改了：等它回来立刻再问一次，不等下一秒
    let pageAgain = false;
    const askPage = async () => {
        if (pageBusy)
            return;
        pageBusy = true;
        const seq = ++pageSeq;
        try {
            // 弹窗所在窗口的当前标签：后台据此标出「当前标签」，头部追踪的确认看的也是它
            const tabs = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
            const tab = tabs[0]?.id;
            const res = await send(tab === undefined ? { type: 'page-status' } : { type: 'page-status', tab });
            if (seq === pageSeq)
                paintPage(res);
        }
        finally {
            pageBusy = false;
            if (pageAgain) {
                pageAgain = false;
                void askPage();
            }
        }
    };
    // 开关刚改过：手里的回复和还在路上的回复都是改动之前的，作废后马上再问一次
    const refreshPage = () => {
        pageSeq++;
        pageAgain = pageBusy;
        paintHeadPage();
        void askPage();
    };
    setInterval(() => { void askPage(); }, 1000);
    void askPage();
    /* ---------- 全局暂停 ---------- */
    const pauseState = el('pauseState');
    const pauseBtn = el('pauseToggle');
    const paintPause = (p) => {
        pauseState.classList.toggle('on', p.paused);
        pauseState.textContent = p.paused ? `暂停中 · 记下 ${p.count} 个媒体` : '未暂停';
        pauseBtn.textContent = p.paused ? '恢复' : '全部暂停';
    };
    const refreshPause = async () => {
        const o = await chrome.storage.session.get(PAUSE_KEY);
        paintPause(parsePause(o[PAUSE_KEY]));
    };
    pauseBtn.onclick = async () => {
        pauseBtn.disabled = true;
        const res = await send({ type: 'pause-toggle' });
        pauseBtn.disabled = false;
        if (res && res.ok)
            show(res.paused ? `已暂停 ${res.count} 个媒体` : `已恢复 ${res.count} 个媒体`, true);
        else
            show(`切换失败：${res?.error ?? 'no-response'}`, false);
        await refreshPause();
    };
    /* ---------- 当前页面的域名 ---------- */
    let currentHost = null;
    const paintSite = (hosts) => {
        const box = el('site');
        const add = el('siteAdd');
        const remove = el('siteRemove');
        const state = el('siteState');
        if (currentHost === null || !HOST_RE.test(currentHost)) {
            box.hidden = true;
            return;
        }
        box.hidden = false;
        const entry = listEntry(currentHost, hosts);
        const listed = entry !== null;
        // 子域名靠上级条目命中时写明是哪一条，移除按钮移除的也是这一条
        const via = entry !== null && listKey(entry) !== currentHost ? `（${listKey(entry)}）` : '';
        state.textContent = listed ? `${currentHost} · 已在列表中${via}` : currentHost;
        remove.textContent = via ? `移除 ${listKey(entry ?? '')}` : '移除';
        add.hidden = listed;
        add.textContent = `把 ${currentHost} 加入列表`;
        remove.hidden = !listed;
    };
    const editList = async (type) => {
        if (currentHost === null)
            return;
        const res = await send({ type, host: currentHost });
        if (!res || !res.ok) {
            show(`操作失败：${res?.error ?? 'no-response'}`, false);
            return;
        }
        show(res.listed ? `已加入 ${res.host ?? ''}` : `已移除 ${res.host ?? ''}`, true);
        const s = await readSettings();
        fillHosts(s.hosts);
        paintSite(s.hosts);
    };
    el('siteAdd').onclick = () => { void editList('list-add'); };
    el('siteRemove').onclick = () => { void editList('list-remove'); };
    /* ---------- 恢复上次收起 ---------- */
    const refreshRestore = async () => {
        const o = await chrome.storage.session.get({ [CLOSED_KEY]: [] });
        const raw = o[CLOSED_KEY];
        const list = Array.isArray(raw) ? raw : [];
        const btn = el('restore');
        const last = list[0];
        if (!last) {
            btn.disabled = true;
            btn.textContent = '没有可恢复的组';
            return;
        }
        btn.disabled = false;
        btn.textContent = `恢复上次收起（${last.tabs.length} 个标签）`;
    };
    // 初始化读设置期间别处改了设置的话，以那次变动为准
    let changed = null;
    void (async () => {
        const [read, tabs] = await Promise.all([
            readSettings(),
            // 查不到活动标签只影响「当前页面」一节，不该让设置也填不上
            chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []),
        ]);
        const s = changed ?? read;
        fillForm(s);
        refWanted = s.spatialRef;
        await fillRef();
        settingsKnown = true;
        paintHeadPage();
        // 弹窗每次打开、设置开着时发一次：后台没有连着就重新连一次（两次短重试用完之后靠这一下恢复），
        // 连着的不动：重启本机程序会打断正在工作的追踪，也会打断屏幕上正等着点的系统授权弹窗
        if (headSaved)
            void askHead('head-retry', true);
        const tab = tabs[0];
        currentHost = pageHost(tab?.url ?? tab?.pendingUrl);
        paintSite(s.hosts);
    })().catch((err) => {
        // 读不到设置时开关停在未勾选，那不是真实的设置：说出来，别让人以为是关着的
        show(`设置没有读到，开关显示的不是实际状态：${clampDiag(err instanceof Error ? err.message : String(err))}`, false);
    });
    void refreshPause();
    void refreshRestore();
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'session' && PAUSE_KEY in changes)
            void refreshPause();
        if (area === 'session' && MANUAL_KEY in changes)
            refreshPage();
        // 别的窗口 / 别处改了设置：跟上开关的状态，别显示成相反的
        if (area === 'sync' && SETTINGS_KEY in changes) {
            const s = changed = parseSettings(changes[SETTINGS_KEY]?.newValue);
            const was = parseSettings(changes[SETTINGS_KEY]?.oldValue);
            headNotes++;
            spatial.checked = s.spatial;
            if (s.spatialRef !== refWanted) {
                refWanted = s.spatialRef;
                spatialRef.value = [...spatialRef.options].some((o) => o.value === refWanted) ? refWanted : '';
                refreshPage();
            }
            headTracking.checked = headSaved = s.headTracking;
            if (!s.headTracking) {
                headSeq++;
                hideHead();
            }
            settingsKnown = true;
            // 只有工作状态依赖的那两个开关变了，手里的状态才作废；改域名列表之类不动它
            if (was.spatial !== s.spatial)
                holdSpatial();
            if (was.headTracking !== s.headTracking)
                headPageSeen = null;
            if (was.spatial !== s.spatial || was.headTracking !== s.headTracking)
                refreshPage();
            else
                paintHeadPage();
        }
    });
    el('save').onclick = async () => {
        const hosts = [...new Set(el('hosts').value.split(/[\s,]+/).map(normalizeHostLine).filter(Boolean))];
        const bad = hosts.filter((h) => !HOST_RE.test(h));
        if (bad.length) {
            show(`无效域名：${bad.join(', ')}`, false);
            return;
        }
        const scope = document.querySelector('input[name="scope"]:checked');
        const mode = document.querySelector('input[name="mode"]:checked');
        await chrome.storage.sync.set({
            [SETTINGS_KEY]: parseSettings({
                hosts,
                escScope: scope ? scope.value : 'current',
                mode: mode ? mode.value : 'close',
                // 不带上它们的话，「保存」会把这两个开关按默认值（空间音频开、头部追踪关）重置
                spatial: spatial.checked,
                headTracking: headTracking.checked,
                spatialRef: refWanted,
            }),
        });
        filled = el('hosts').value;
        show(`已保存 · ${hosts.length} 个域名`, true);
        paintSite(hosts);
    };
    el('restore').onclick = async () => {
        const res = await send({ type: 'restore' });
        if (res && res.ok)
            show(`已恢复 ${res.restored ?? 0} 个标签 · ${res.host ?? ''}`, true);
        else
            show(`恢复失败：${res?.error ?? 'unknown'}`, false);
        await refreshRestore();
    };
})();
