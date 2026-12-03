# 三连 Esc 让全屏窗口退出全屏：根因与修法

## 现象

窗口处于浏览器全屏（macOS 绿色按钮 / 菜单“进入全屏”，或 F11，或扩展调用
`windows.update({state:'fullscreen'})`）时，在列表内的页面连按三次 Esc，标签组被关闭或折叠，
约 1.5 秒后窗口自己退出全屏。

## 根因

Chrome 的“长按 Esc 退出浏览器全屏”。`chrome/browser/ui/exclusive_access/exclusive_access_manager.cc`
（Chromium main，2026-11-21 读取）的 `ExclusiveAccessManager::HandleUserKeyEvent`：

```cc
constexpr base::TimeDelta kHoldEscapeTime = base::Milliseconds(1500);
...
if (event.GetType() == input::NativeWebKeyboardEvent::Type::kKeyUp &&
    esc_key_hold_timer_.IsRunning()) {
  esc_key_hold_timer_.Stop();
} else if (IsUnmodifiedEscKeyDownEvent(event) && !esc_key_hold_timer_.IsRunning()) {
  esc_key_hold_timer_.Start(FROM_HERE, kHoldEscapeTime,
      base::BindOnce(&ExclusiveAccessManager::HandleUserHeldEscape, ...));
}
```

Esc 按下时开始 1.5 秒计时，只有 Esc 松开事件经过同一个管理器才会停表；计时到点时
`FullscreenController::HandleUserHeldEscape` 在“浏览器全屏”（不是页面全屏）下调用
`ExitFullscreenModeInternal()`。该功能 `kPressAndHoldEscToExitBrowserFullscreen` 默认开启。
键盘事件经 `BrowserWebContentsDelegate::PreHandleKeyboardEvent` 进入管理器，也就是说要经过
收到按键的那个标签的 RenderWidgetHost。

旧版 `content.ts` 在第三下 Esc 的 **keydown** 里就发消息，后台随即 `tabs.remove`（关闭模式）或
`tabs.update/highlight` 切走（折叠模式）。实测从第三下按下到标签被关，只有 5–9 ms，远早于手指松开。
标签没了，或者 macOS 上切到别的标签后，这次 Esc 的松开事件就到不了管理器：macOS 的
`RenderWidgetHostViewCocoa` 只放行在同一个视图里有对应按下记录的 keyUp（`_unmatchedKeyDownEvents`），
切换后的新视图会丢掉它。计时器属于窗口，不随标签结束，于是 1.5 秒后窗口退出全屏。
前两下 Esc 不会出问题，因为它们的松开都落在原来的页面上。

被排除的线索：

- `chrome.windows.update(windowId, { focused: true })`：`windows_api.cc` 里不传 `state` 时等于
  `kDefault`，只有 `normal / minimized / maximized` 才调用 `SetFullscreenMode(false)`，
  `focused:true` 只走到 `Activate()`。它也只是折叠模式里第三级兜底，关闭模式根本不会调用，
  而关闭模式同样复现。修复里仍然改成“窗口已聚焦就不调”，省一次窗口级操作。
- 折叠 / 关闭标签组、激活别的标签：`FullscreenController::OnTabClosing / OnTabDeactivated`
  只处理“标签引起的全屏”，浏览器全屏下直接返回。

## 实验（独立 Chromium，`npm run smoke` 里的最后两项）

Chrome for Testing 157（headless，临时 user-data-dir），`windows.update({state:'fullscreen'})` 进入全屏，
用 CDP `Input.dispatchKeyEvent` 发按键，每 250 ms 读一次 `windows.get().state`
（f = fullscreen，n = normal）：

| 场景 | 结果 |
| --- | --- |
| Esc 按下，100–300 ms 后在同一页面松开 | `ffffffffff` 保持全屏 |
| Esc 按下，不松开 | `fffffnnnnn` 约 1.5 s 退出 |
| Esc 按下后立即关掉这个标签 | `fffffnnnnn` 退出 |
| Esc 按下后激活别的标签，松开不发 | `fffffnnnnn` 退出 |

smoke 里用真实扩展复现：旧版 content.ts（按下即触发）三连 Esc 关闭 x.test 后，1.65 s 时窗口为 `normal`（失败）；
新版（松开才触发）为 `fullscreen`（通过），不依赖下面的兜底。

headless 里松开事件发给新激活的标签仍能停表；macOS 真实窗口里它会被 Cocoa 视图丢掉，这一层只能手测。

## 修法

1. `content.ts`：第三下 Esc 按下时只“上膛”，等这次 Esc **松开**（keyup）时才发消息。松开事件先经过
   浏览器的管理器停表，再到页面，所以此时关标签、切标签都不会再留下计时器。按住超过 1.4 s 不触发，
   让 Chrome 自己的长按退出全屏照常工作。代价是动作在松开时发生，晚几十毫秒，感觉不到。
2. `background.ts` 兜底：动作前记下处于 `fullscreen` 的窗口；1.3 秒时仍全屏、1.9 秒时不再全屏的（正好是
   1.5 s 计时到点的那一段），用 `windows.update({state:'fullscreen'})` 恢复。用户在这段之外自己退出全屏不会被拉回。正常情况下用不到；旧标签里还跑着旧 content script
   （扩展重新加载后没刷新的页面）时能挡一下。

## 页面全屏不算 bug

页面元素全屏（Fullscreen API，例如视频播放器的全屏按钮）下，第一下 Esc 就由浏览器退出页面全屏，
走的是 `HandleUserPressedEscape`，与上面的计时无关，这是浏览器的固定行为，扩展拦不住也不该拦。
列表内的站点上 `patch.js` 把 `requestFullscreen` 换成了 CSS 网页全屏，那里 Esc 由 patch.js 自己收起网页全屏。
如果窗口本身也处于浏览器全屏，修复后三连 Esc 只会退出页面全屏并关闭 / 折叠标签，窗口保持全屏。

# 全局暂停为什么在 MAIN world 里扫描媒体

`background.ts` 用 `chrome.scripting.executeScript({ target: { allFrames: true }, world: 'MAIN', func: wsMediaSweep })`
在每个 http(s) 标签的每个 frame 里执行暂停 / 恢复。选 MAIN world 而不是 content script（isolated world），理由有三。

1. 游离的媒体元素只有 MAIN world 看得到。很多站点用 `new Audio()` 或 JS 里创建、从不插进 DOM 的 `<video>` 放声音，
   `querySelectorAll('video,audio')` 找不到它们。`main-core.js` 在 MAIN world 里包了 `HTMLMediaElement.prototype.play`，
   把每个调用过 `play()` 的元素记进一个集合，并通过 `window.__wsMedia()` 暴露出来。isolated world 有自己的一套
   `window` 和原型对象，既看不到这个集合，也拦不到页面调用的 `play()`。
2. 恢复时要用页面自己的 `play()`。MAIN world 里调用的 `m.play()` 会经过 main-core 的包装，元素重新进入登记集合和
   响度均衡的音频图；isolated world 调用的是未包装的原生方法，均衡就接不回去。
3. 被暂停的记录（`window.__wsHold`）要和页面元素同生命周期。它存在 MAIN world 的 `window` 上，页面刷新或跳转时自然清空，
   不会留下指向旧页面元素的记录；service worker 重启也不影响它，因为后台只保存 token（`chrome.storage.session`）。

代价是 MAIN world 里的代码与页面脚本共用全局对象：页面可以改写 `HTMLMediaElement.prototype.pause` 等方法。
wsMediaSweep 只用到元素的标准属性和方法，`__wsHold` 用 `Object.defineProperty` 设为不可枚举，页面一般不会碰到；
真被页面改写时，最坏情况是某个元素暂停或恢复不成功，不会影响其他标签。触发按键的 `keys.js` 仍是 isolated world 的
content script，它只认 `isTrusted` 的真实按键，页面脚本合成的按键触发不了暂停。
跨域 iframe 靠 `allFrames: true` 覆盖；main-core 只注入 top frame，所以 iframe 里只能扫到 DOM 上的 `<video>` / `<audio>`。

# 按标签页定位的空间音频：分配规则、数据通路与已知问题

## 每路的角度怎么定

后台在几种时机重取一遍可听集合（`chrome.tabs.query({ audible: true })`）：`chrome.tabs.onUpdated` 里带上
`info.audible` 的时候、设置变化的时候、有标签被关掉的时候，以及页面刚跑起来来问自己方位的时候。
取出来的集合按标签 index 排序（跨窗口时 index 相同的按窗口），再按路的数量分配水平方位角：

| 可听的标签数 | 水平方位角 |
| --- | --- |
| 1 | 0° |
| 2 | -30° / +30° |
| 3 | -60° / 0° / +60° |
| 4 | -60° / -20° / +20° / +60° |
| 5 | -60° / -30° / 0° / +30° / +60° |
| 6 及以上 | 在 [-60°, +60°] 上均匀分布 |

0° 是正前，负角在左，正角在右。只有可听的标签页拿非零方位，不再发声的回到 0°，也就是关掉声像节点、回到直连。

**只有两路以上同时在发声时才真的插声像节点。** 只响一路时它本来就在正前方，让它过一遍 HRTF 只会把立体声磨成
单声道、顺带改音色，什么也没换来，所以这时发的仍是 `on: false`（直连）。这也意味着方位分配函数返回的那张表里，
「1 路 → 0°」这一格在运行时不会被用到，它只用来表明单路没有左右可分。

**可听不等于接得进音频图。** 后台的分配只认 `Tab.audible`，不看这一路的媒体是不是被 `main-core` 接管过。
跨域且无 CORS 的媒体（例如很多站点把音频流放在另一个域上）是进不了音频图的，这类标签页会照常收到方位，
但页面里没有节点可用，听感上仍是普通立体声。真正的覆盖边界见下面的「已知问题」。

## 数据通路

后台把分配结果经 `chrome.tabs.sendMessage({ type: 'ws-place', on, az, el })` 发给标签页的 content script（isolated），
content 用 `window.postMessage({ __tc: 'place', on, az, el })` 转给页面 MAIN world 的 main-core。main-core 在现有音频图
`MediaElementAudioSourceNode → AnalyserNode → GainNode → DynamicsCompressorNode → destination` 的 gain 与限幅器之间
插入一个 PannerNode，参数是 `panningModel: 'HRTF'`、`rolloffFactor: 0`、`channelCount: 1`、`channelCountMode: 'explicit'`。
位置用 `setTargetAtTime` 平滑过去，时间常数 0.05 秒，坐标 `x = sin(az)·cos(el)`、`y = sin(el)`、`z = -cos(az)·cos(el)`
（-Z 是正前）。本版 el 恒为 0，只走左右和前方这条水平弧线。

设置项 `tc.settings.spatial`（布尔，默认 true）控制开关，popup 里新增一行，写进 `chrome.storage.sync` 后后台重发一遍分配；
关掉时所有标签页收到 `on: false`，回到直连。不需要任何新权限（不引入 tabCapture，也不引入 offscreen）：
每个标签页在自己的 AudioContext 里定位，双耳信号线性相加后由系统混音，所以延迟几乎为零。

## 已知问题（本版不处理）

HRTF 会把输入混成单声道，音乐因此失去原来的立体声宽度：戴耳机时整个声场比原来窄，乐器不再铺开。
HRTF 卷积还会改变音色，同一个声音搬到两个方位上，高频会略有差别。侧向听感比正前更响，本版没有做增益补偿，
所以把某一路摆到左右两侧时会显得大一些。

分配是每次按当前可听集合重算的，没有保持时间，也没有按标签页 ID 固定。因此某个标签页暂停、或可听集合增减时，
其它标签页的方位可能重排：原来在左边的一路，可能因为另一路停了而挪到中间。要让方位稳定，得按标签 ID 记录位置
并加上过渡延迟或迟滞，本版都没有做。

覆盖范围也有边界。只有顶层 frame 的媒体会被接管，main-core.js 是 `all_frames: false`，跨域 iframe 里的播放器接不到定位。
跨域且没有 CORS 的媒体本来就进不了音频图，纯 WebAudio 站点（不走 media element）也接不到。
方案 B（tabCapture + offscreen 接管整个标签页的音频）能做到更彻底的覆盖，本版不做。

## 自动化测试怎么验音频图

`test/e2e.mjs` 里的空间音频那几项不只看页面自己报的状态（`window.__wsSpatial()`，只读快照，不含 AudioNode 本身），
还用 CDP 的 `WebAudio` 域看浏览器自己认的图：在导航之前先对那个标签页的 session 打开域，之后扩展建的每个节点
（`WebAudio.audioNodeCreated` 的 `nodeType`）和每条连边（`WebAudio.nodesConnected` 的 `sourceId` / `destinationId`）
都会报出来。这样「gain → Panner → 限幅器」与「on: false 时 gain 又直连限幅器」是浏览器给的事实，
不是扩展自己记的账。注意事件名是复数 `nodesConnected`，字段名是 `sourceId`/`destinationId`。

两个实测出来的坑：headless 里真实播放音频的标签页 `Tab.audible` 会是 `true`（`<video muted>` 不算），可以据此做端到端；
但 Chrome 把「刚才响过」也算发声，暂停后要约 2.5 秒 `audible` 才回落，所以「停掉一路」这类断言得轮询到回落，别用固定 sleep。

## 弹窗里的工作状态：页面一侧的确认

弹窗默认用短状态、方位卡片和收起的详情。判定仍在 `shared.ts`：`spatialStatusOf`、`spatialConfirmOf`、`headPageOf` 把观察到的事实算成状态，`spatialLineOf` 生成短标签，`spatialConfirmLine`、`headPageLine` 保留详情里的具体原因。事实有两类。一类是后台知道的设置、发声标签、实际发送的方位 `lastPlaced` 与 `headStatusNow()`；另一类是页面报告的实际处理结果。空间音频 ✓ 仍需要所有发声标签的页面确认，姿态 ✓ 只说明本机数据健康。

页面的报告是 main-core 的 `window.__wsReport()`，返回一份普通值：有没有 AudioContext、它是不是 `running`、接管了几个媒体、其中几个在出声（在播、没有静音、音量不为 0）、顶层页面里在出声却没有接进音频图的媒体有几个（`bypass`，从 main-core 的媒体登记和 DOM 里的 `<video>/<audio>` 数，内嵌框架里的看不到）、最近一次收到的方位分配、声像节点在不在、节点此刻实际所在的水平方位（从 `positionX/Z` 的当前值反推，`atan2(x, -z)`）、收到过几帧姿态、最近一帧距今多久，以及 listener 的 forward、up 各自与最近一帧姿态要求的朝向的夹角里较大的那个（只侧倾不转头时 forward 不变，要靠 up 看出来）。

后台怎样拿到它：弹窗每秒发一次 `{type:'page-status', tab}`（`tab` 是弹窗所在窗口的当前标签），后台只接受扩展自己页面发来的这条消息，然后对每个发声标签、以及头部追踪在收姿态时的当前标签，用 `chrome.scripting.executeScript({ world: 'MAIN', func })` 读一次 `__wsReport()`。这样选有四个理由。第一，用的是已有的 `scripting` 权限和 `<all_urls>`，与全局暂停扫描媒体是同一个机制，不新增权限。第二，页面平时不往外推任何东西，只有弹窗开着时每秒被读一次，姿态那条每秒 25 到 60 帧的 `ws-pose` 通道一条消息都没有多。第三，读的就是声音所在的 MAIN world，不经过 content script 的 `postMessage` 过桥，没有第二份要对齐的状态。扩展重新加载之前就打开、还没有刷新的页面里，content script 已经和后台断开，main-core 却还是旧的那一份：旧版本没有 `__wsReport`，弹窗写没有回答；有的话它报的是页面此刻真实的位置，与新的分配对不上时写没有生效（这一种是按代码推出的，没有实测重新加载扩展）。第四，读不到的情况分成两种。浏览器拒绝了注入（`chrome://`、应用商店这类）时 `executeScript` 直接报错，弹窗写「扩展进不去这类页面」；页面主线程卡住、页面里没有 `__wsReport`、或者报回来的东西过不了 `parsePageReport` 的校验时，后台在 600 ms 后当作没有回答，弹窗写「无法确认」，不猜。同一个标签上还没结束的那次读取会被下一次询问接着等；已经等过一次 600 ms 的，之后的询问直接当作没有回答，不在卡住的页面上叠新的注入，也不再挂新的等待。

`parsePageReport` 先逐字段按类型校验，再核对几条页面一侧必然成立的关系：在出声的不比接上的多；没有音频图就没有节点、没有接上的媒体、不在运行、没有朝向误差；没有节点就没有方位；没收到过姿态就没有帧龄和朝向误差。有一条不对就整份不认。形状和关系都对的报告仍然只是页面的自述，MAIN world 里的数据没法认证：页面脚本能伪造它自己那一条确认，影响只在那个标签。

定位中的页面仍对照 `lastPlaced`；后台刚被回收且还没有记录时按当前顺序算。拖动标签不重新分配，卡片也保留实际发送的方位。确认条件没有改变：音频图存在、至少一个媒体接入且在出声、AudioContext 在运行、收到正确的开启方位、声像节点存在且实际角度相差不到 5°、没有绕过扩展的声音。关闭或单标签时，遗留声像节点报 !，可进入的网页没有回答报 ?；普通状态分别显示「已关闭」和「单标签 · 居中」。原有的 250ms 复查不变。

当前页诊断只在后台判为 `streaming` 且有新数据时核对，结果放在头部追踪详情的「当前页样本」下面。最近 2 秒收到姿态、音频在运行且有媒体接入、朝向误差不到 20° 才确认跟随。样本有问题时详情入口带 ?。样本范围与广播范围不同：姿态仍广播给所有可接收的标签。默认姿态状态没有帧率长句，实测 `N Hz` 放在详情；合成源始终另显示「模拟」。

弹窗改动仅限展示。开关写入前撤下旧成功状态，轮询编号和旧回复失效规则不变。卡片按角度线性映射到 27 列网格，卡片占 9 列，邻近位置冲突才换行；容器最大高 167px，可内部滚动。标题单行截短，当前页用蓝边框。卡片本身是按钮，title 与 aria-label 包含标题、方位、确认原因，键盘激活会展开详情并移焦到对应诊断。卡片按展示输入比较，无变化不重建；状态文本无变化不重复改写。详情与数据值不在 live region 内。

## macOS 与 AirPods 的前置条件

macOS 若开着「空间化立体声」（菜单栏或控制中心的音频输出设置，Apple 支持文档 102469），会在扩展的 HRTF 之上
再叠一层系统空间化，试听时方位会模糊，应先关掉。AirPods 进入通话模式（有任何标签页在用麦克风）时输出变单声道，
空间化失效，这时听不到定位，通话结束后恢复。

# 头部追踪：协议、平滑与测试方法

## 数据通路

原生 host 与 Chrome 之间是 Native Messaging：两个方向都是 4 字节小端长度 + UTF-8 JSON。扩展侧调用
`chrome.runtime.connectNative('com.whitedsepulchre.spatial_probe')`；Chrome 负责把 host 的帧去掉长度头，
逐条交给 `port.onMessage`。所以扩展看到的是已经切好的 JSON 对象，真正要处理跨 chunk 切帧的是 host 读 stdin
的那一侧：`tools/sim-pose.mjs` 的 `createFrameParser` 用缓冲区攒字节，`test/unit.mjs` 会逐字节喂它，
覆盖长度头与 JSON 都被切开的情况。后台对每个对象再做一次校验：`q` 必须是 4 个有限数，`t` 必须是有限数；
坏帧直接丢。

background 只在设置 `tc.settings.headTracking` 为真、并且是 macOS 时连接 host。关掉开关会断开端口、
取消排着的重试、清掉上一次的失败原因，并广播 `{ type: 'ws-pose', q: null, t: 0 }`。广播目标用标签 id 缓存，
标签创建 / 关闭 / 导航时刷新；新标签页启动时沿用 `spatial-hello` 往返，后台在回复里顺带塞一帧最新姿态。

content script 把 `ws-pose` 转成 `window.postMessage({ __tc: 'pose', q, t }, '*')`，再交给 MAIN world 的
main-core。content 在 `document_start` 就跑，main-core 的监听可能还没装好，所以它缓存最近一帧，
页面 `load` 时补发一次；之后到达的帧直接转发。

## 状态帧与弹窗的状态行

host 除了姿态帧还发状态帧：
`{"type":"status","v":1,"source":"motion"|"sim","auth":…,"available":bool,"headphones":bool|null,"error":string|null}`。
启动后先发一帧，早于任何姿态帧；之后字段变了再发。`shared.ts` 的 `parseHostStatus` 按版本和取值校验，
`v` 不是 1、取值不在约定内或缺字段的整帧不认，保留上一帧合法的状态；多余的字段不看；`error` 压成一行并截到
200 字符（按码点数）。带 `type: 'status'` 的帧不会再被当成姿态帧。旧 host 不发状态帧，只有 `q` / `t`，照样工作，
只是连着却没有数据时说不出是授权、耳机还是别的原因，状态行写「已连接本机程序，最近 3 秒没有收到耳机数据」。
姿态帧除了「四个有限数加有限的 `t`」之外，还要过页面换算朝向用的同一个 `poseBasis`：长度为零的四元数页面用不上，
后台也不把它算成一帧，免得帧率在数、listener 却没有动。

后台为当前这条连接记四样东西：端口打开的时间、最近一帧合法状态帧、最近一帧姿态的到达时间、最近 1 秒内
各姿态帧的到达时间。断开时记下 `chrome.runtime.lastError` 的原文（同样限长）。`shared.ts` 的 `headStatusOf`
只用这些观察到的事实算出状态，顺序是：设置关 → `off`；不是 macOS → `unsupported`；没有打开的端口时，
还没断开过是 `connecting`，否则按断开原因分：原文正好是 Chrome 的 `Specified native messaging host not found.`
是 `no-host`，正好是 `Access to the specified native messaging host is forbidden.` 是 `forbidden`，其余都是
`host-failed` 并把原文显示出来；有端口时，最近 3 秒内有姿态帧才是 `streaming`，`hz` 是最近 1 秒的帧数，否则按状态帧
依次判 `unavailable`、`unauthorized`、`needs-auth`、`no-headphones`，都不是就是 `waiting`。端口打开只说明
host 进程起来了，所以「连上」本身不算工作中。还没有收到过姿态帧、状态帧也没有报出问题时，端口刚打开的 1.5 秒内
仍算 `connecting`：host 起不来时 Chrome 通常在这段时间里就报断开，免得先闪一下「已连接」。

弹窗发两种消息，后台只接受扩展自己页面发来的：`head-status` 只读状态，不重连，弹窗每秒发一次（上一次还没回来
时不发）；`head-retry` 让当前端口退休、取消排着的重试、把重试次数清零，然后按设置立刻重连一次，「重新检测」按钮
每点一次发一次。弹窗打开或开关刚勾上时发的是 `{type:'head-retry', auto:true}`：后台在动手的那一刻看有没有打开的
端口、有没有排着的短重试，有就什么都不动，只回状态；都没有才重连。连着的不动，是因为重启 host 会打断正在工作的
追踪，也会打断屏幕上正等着点的系统授权弹窗；排着重试的不动，是因为它马上会自己再试，多连一次只是多拉起一次
程序。这个判断放在后台而不放在弹窗，是因为弹窗手里的状态到它发出重试时可能已经过时。
状态行和诊断行都用 `textContent` 写；host 报的 `error` 不管当时是哪种状态都显示在诊断行。`available: false`
表示系统此刻没有可用的耳机运动数据，状态行写的是「现在读不到」。

端口退休的做法：`poseConn` 是一条连接的全部状态，`stopPosePort` 先把它置空再 `disconnect()`。端口上的
`onMessage` 和 `onDisconnect` 一进来就比对 `poseConn` 还是不是自己那一份，不是就直接返回，所以旧端口迟到的
帧不会广播，迟到的断开回调不会给新连接写失败原因，也不会排重试。这条连接留下的最近一帧姿态同时作废，
新开的标签页经 `spatial-hello` 拿不到上一条连接的朝向。

## 重连

断开后只重试两次，间隔 1 秒和 5 秒；收到一帧姿态就把次数清零。两次用完不再排定时器。原因是 MV3 的
service worker 在没有打开的连接时约 30 秒空闲就被回收，更长的 `setTimeout` 不保证执行，原来的 30 秒和
5 分钟两档基本到不了。之后的重连靠三件事：service worker 被回收后再被唤醒时，顶层的
`syncHeadTrackingSetting()` 按设置连一次（弹窗每秒一次的 `head-status` 也会把它叫醒）；弹窗打开时的那一次
`head-retry`；用户点「重新检测」。没有用 `chrome.alarms`，不新增权限。service worker 还醒着的时候，与开关无关的
设置改动（域名列表、空间音频）不会触发重连。

开关有两条来路。`storage.onChanged` 带着新旧值来，`applyHeadTrackingChange` 当场照办：不再读一次 storage，
也不排在别的读取后面，所以关掉开关时即使后台正好读不到设置、或者有一次更早的读取还悬着，也立刻断开、取消重试、
广播复位；开关本身没变就什么也不做。后台是被「关掉」这个事件叫醒的时候，它本来就没在连，但页面可能还停在
被回收前的朝向上，所以这时也广播一次复位。另一条是 `syncHeadTrackingSetting`：读一次存着的设置再对齐，
用在顶层、`onStartup` 和 `head-retry` 里。这些读取串成一条链（`queueHead`），链上的每一环都接住拒绝，
调用点直接 `void` 也不会留下未捕获的 promise；读失败时保持上一次的开关状态。每来一次开关变动事件，
`headEpoch` 加一，在它之前开始的读取回来时发现编号对不上，就不再生效，免得过时的「开着」把刚关掉的开关重新打开。
连接只在查明是 macOS 之后发起；平台查询失败时不连，状态行写「还没有开始连接本机程序」，下面一行是查询失败的原因，
旁边有「重新检测」，重新检测时再查。断开原因按 Chrome 给的原文分类，显示之前才压成一行并限长。

## 四元数与 listener

帧里的 `q` 是 `[w, x, y, z]`，设备系 −Z 朝前、+Y 朝上；不推欧拉角。main-core 把规范基向量 `(0,0,-1)`
与 `(0,1,0)` 用四元数旋转（`v' = v + 2w(q×v) + 2q×(q×v)`，长度不为 1 时先归一化），得到
`listener.forwardX/Y/Z` 与 `upX/Y/Z` 的目标值。六个参数都用 `setTargetAtTime(目标, currentTime, 0.004)`
平滑，节奏是每来一帧推一次。4 ms 是实测折中：25 Hz 姿态帧下，yaw 60° 的阶跃到 63% / 90% / 95%
分别是 6.8 / 14.9 / 18.2 ms，20 ms 时是 20.9 / 47.7 / 60.8 ms；代价是匀速转头（90°/s）时
帧间阶梯抖动的峰峰值从 1.2° 升到 2.7°。再降到 2 ms，抖动升到 3.4°，95% 响应只再快约 5 ms。
数字是在 headless Chrome for Testing 里用页面侧 5 ms 采样 `__wsHead().forward` 量的，
阶跃取 9 次中位、抖动取 3 次中位。

只有 `AudioContext` 已经存在时才写 listener；没有 context 时只记住最近一帧，等 `ensureCtx`（媒体接入音频图时）
再把这一帧补上。不会为了姿态去创建 `AudioContext`。`q: null` 把目标复位成 `(0,0,-1)` / `(0,1,0)`，同样走平滑。
声像节点的位置仍由标签页方位决定，姿态只改听者朝向。

`window.__wsHead()` 是只读调试快照：`q`、`t`、已接受帧数、最近一帧到达页面时的 `performance.now()`、
是否有 context，以及 listener 当前的 forward / up。测试用它核对数值，不在正常路径上调用。

## 测试怎么走完整条链路

`test/chrome.mjs` 的 `launch` 支持 `nativeHosts`：启动前把清单写进临时 `--user-data-dir` 的
`NativeMessagingHosts/` 目录。Chromium 的 `DIR_USER_NATIVE_MESSAGING` 就是 `DIR_USER_DATA/NativeMessagingHosts`，
所以临时 profile 也能被找到，测完随 profile 一起删除，真实 Chrome 配置不受影响。`test/smoke.mjs` 传入
`tools/sim-pose.mjs` 的绝对路径和固定扩展 ID 的 `allowed_origins`，端到端测试勾上弹窗开关后，
模拟 host 被 Chrome 拉起，帧经 Native Messaging、service worker、content、main-core 到达 listener。

连接状态的测试也走真实的 Native Messaging，不往后台或弹窗里塞假状态。`launch` 把清单目录的路径交回来，
Chrome 每次连接都重新读清单，所以测试中途删掉清单就是「没装」，把 `allowed_origins` 换成别的 ID 就是
「没有登记」，把 `path` 指向一个一启动就退出的脚本就是「没有正常启动」，指向带 `--legacy` 的模拟 host
就是不发状态帧的旧版 host。连着但没有数据的几种状态由模拟 host 自己演：测试经后台现有的端口发
`{"cmd":"sim-status",…}`，模拟 host 改报状态并像真实 host 一样停发姿态；`{"cmd":"sim-emit","frame":…}`
让它原样发一帧不合约定的帧。判据取自弹窗页面：状态行的文字、有没有「重新检测」按钮、诊断行，以及从
弹窗页面发 `head-status` 拿到的回复。这些都跑在 headless 的 Chrome for Testing 里，弹窗是作为一个标签页
打开的 `popup.html`，尺寸和真实弹窗不同。

帧率用页面里的 `__wsHead().frames` 与 `lastArrival` 算；到达间隔用相邻两帧的 `lastArrival` 差；
端到端延迟用每一帧的 `lastArrival − t×1000`，再减去这些值的最小值。两个进程的 `performance.now()` 原点不同，
最小值法只能估计相对抖动，最快样本把时钟偏移和最小传输延迟一起吸进去，绝对单向延迟无法由这组数据分辨。
实测（40 Hz 模拟源）：页面约 38.7 帧/秒，间隔中位数约 26.0 ms，额外延迟中位数约 0.19 ms、p95 约 0.33 ms。

弹窗的工作状态在 `test/e2e.mjs` 的最后一组里端到端核对：没有、一个、两个、三个标签发声时弹窗那一行和列表写的是什么，其中第三个是音频跨域、进不了音频图的页面，它必须写「没有生效」并让整句不写「工作中」；一个页面的主线程卡住 4 秒时后台在限时内照样回复，那一条写「没有回答」；页面里删掉 `__wsReport`、或者让它报回字段不全、自相矛盾的对象时同样写「没有回答」；同一个页面里另放一路跨站的 `new Audio()` 时那一条写「有声音没有经过扩展」；拖动标签换了顺序后每个标签写的仍是它实际所在的方位并确认已生效；合成姿态下当前标签写「正在跟着转头」，换成没有声音的页面和 `chrome://version` 时各写各的原因，关掉开关后写「未启用」。
