# probe — macOS 空间音频试听 ＋ AirPods 头部姿态探针

`native/` 下的小 Swift 程序，做两件事：一是把一段音频放到指定方位播放（渲染交给
`AVAudioEnvironmentNode`），用来戴耳机比较「苹果的定位渲染」和「Chrome 的 HRTF」；二是用
`CMHeadphoneMotionManager` 读 AirPods 的转头姿态，从三个出口之一送出去。两部分独立：可以只试听
（不出姿态、不碰授权），也可以只跑姿态（`--no-audio`，不出声）。

姿态出口有三个：`--pose stdout`（一行一个 JSON）、`--pose native`（Chrome Native Messaging 的帧）、
`--pose ws`（本地 WebSocket）。发送是事件驱动的，一个样本到就发一帧，并按样本的角速度做短时预测；
没有 AirPods 时可以用 `--sim-motion` 走完全相同的处理与发送路径。

同一个可执行文件有三种启动方式，按参数自动判定：

| 怎么启动 | 进入 | 说明 |
| --- | --- | --- |
| Chrome 拉起（第一个参数是调用方 origin `chrome-extension://…/`） | host 模式 | 等价于 `--no-audio --head-tracking motion --pose native --pose-rate 30`，见「和扩展对接」 |
| 访达里双击应用，或 `open build/WhitedSepulchreProbe.app`（没有参数） | 前台授权 | 请求一次「运动与健身」授权，显示结果后自己退出，见「前台授权」 |
| 终端里运行 `build/probe …` | 按命令行选项 | 试听、`--pose ws`、`--sim-motion` 等；不带参数是试听 |

这一份只讲 native 程序本身。整条链路的安装入口（扩展、试听页、host 清单）见顶层 [README.md](../README.md)。

## 构建

只用到命令行工具里的 Swift、`codesign` 和 macOS SDK，不需要完整 Xcode，也不需要签名证书：

```
cd native && ./build.sh          # 输出 native/build/WhitedSepulchreProbe.app 和链接 native/build/probe
./build.sh selftest              # 再编出并运行两组自检
```

产物是一个应用包。可执行文件在 `build/WhitedSepulchreProbe.app/Contents/MacOS/probe`，host 清单的 `path`
指向它；`build/probe` 是指向它的符号链接，终端里的命令照旧写 `build/probe`。`build.sh` 先在临时目录里把
包做好、签名并校验，再换到 `build/` 下，所以中途失败不会留下半个包。

`./build.sh selftest` 另外编出并运行两个自检程序：

- `build/ws-selftest`（`websocket.swift` 加 `tests/ws-selftest/main.swift`）：WebSocket 出口的 50 项自检
  （握手、长度分档、掩码解帧、分片、多客户端、ping/pong、close 回显、失败连接、只绑回环等），通过时打印
  「50 项检查，0 项失败」。
- `build/status-selftest`（`hoststatus.swift` 加 `tests/status-selftest/main.swift`）：状态帧的内容与
  「只在变化时发送」、启动方式的判定、前台授权的等待规则；再按 Chrome 的方式（参数里带调用方 origin）
  把刚编出的程序拉起来，从 stdout 读 Native Messaging 帧，核对状态帧先于姿态帧、状态变化时恰好多发一帧。
  这一部分只用合成姿态源，不碰 CoreMotion，不触发授权，不开窗口。

### 签名

`build.sh` 用临时签名（ad-hoc，`codesign --sign -`）给应用包签名，标识符固定为
`com.whitedsepulchre.spatial-probe`（取自 `Info.plist` 的 `CFBundleIdentifier`），并把包里的 `Info.plist`
绑进签名。按推断，系统的授权弹窗和「运动与健身」列表里显示的应是应用包的名字 Whited Sepulchre Probe，
而不是一个裸文件名；这一点没有实测。

**临时签名不保留跨版本的授权。** 临时签名没有开发者身份，系统认的是这一份二进制的指纹（cdhash）；
标识符固定并不改变这一点。源码有改动时，重新编译出的指纹就变了，系统里已有的「运动与健身」授权不保证
还认新的这一份：可能重新询问，也可能在系统设置里开关还开着、读取却被拒绝。遇到后一种情况，先运行
`tccutil reset Motion com.whitedsepulchre.spatial-probe` 清掉旧记录，再走一次「前台授权」。源码不变时
重新编译，指纹不变（实测：同一份源码连编两次，`codesign -d -r -` 给出的 cdhash 相同）。要让授权在更新后
保留，需要用 Developer ID 证书签名，这一版没有做。`install.sh` 只在源文件或 `build.sh` 比产物新时才
重新编译。指纹变了之后授权的实际表现没有实测过。

### 为什么还要把 Info.plist 嵌进可执行文件

读 AirPods 姿态要「运动与健身」授权，而授权要求程序带着 `NSMotionUsageDescription`，缺了它一开始取
数据进程就会被系统终止。应用包里的 `Contents/Info.plist` 已经有这一项；但经 `build/probe` 这个链接启动
时，`Bundle.main` 按链接所在的目录找包，找不到，读到的是嵌在 Mach-O `__TEXT,__info_plist` 段里的那一份。
所以同一份 `Info.plist` 既放进包里，也嵌进可执行文件。核对办法：

```
otool -l build/probe | grep -A4 __info_plist   # 有这一段，size 等于 Info.plist 的字节数
otool -s __TEXT __info_plist build/probe       # 有 "Contents of (__TEXT,__info_plist) section" 就嵌上了
plutil -lint Info.plist                        # 源 plist 本身合法
codesign -dv --verbose=2 build/WhitedSepulchreProbe.app   # Identifier 与 Info.plist entries
```

`otool -s` 按 4 字节小端打印，每个 8 位十六进制组内部要倒序才是原始字节；直接 `xxd -r -p` 拼出来的文件
`plutil -lint` 会失败，这不是嵌入坏了。`build.sh` 里对 `__info_plist` 段做了一次存在性检查，缺失就报错退出。

### `-Xlinker -sectcreate` 那串参数

```
-Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker Info.plist
```

- **不能省。** 少了这一段，经 `build/probe` 启动时读不到 `NSMotionUsageDescription`，读姿态时进程会被终止。
- **不能合并。** `-sectcreate` 是链接器 `ld` 的参数，`swiftc` 不认识；直接写在 `swiftc` 后面会报
  `error: unknown argument: '-sectcreate'`（退出码 1）。四个参数（`-sectcreate`、`__TEXT`、`__info_plist`、
  `Info.plist`）各要独占一个 `-Xlinker`，一个 token 一个 token 地传。

### 架构与版本

- `build.sh` 按 `uname -m` 自动选三元组：arm64 用 `arm64-apple-macosx14.0`，x86_64（Intel）用
  `x86_64-apple-macosx14.0`，Intel 机不用改脚本。
- 部署目标 macOS 14：`CMHeadphoneMotionManager` 从 macOS 14 起可用；`--head-tracking os` 用到的
  `AVAudioEnvironmentNode.listenerHeadTrackingEnabled` 从 macOS 15 起可用，程序里做了版本判断，低版本会
  说明不支持。
- 机器上没有命令行工具时先看 `xcode-select -p`；缺工具就 `xcode-select --install`。

不写脚本时要手敲的等价命令（在 `native/` 下，仅供参考；`build.sh` 另外做了临时目录与校验）：

```
mkdir -p build/WhitedSepulchreProbe.app/Contents/MacOS
cp Info.plist build/WhitedSepulchreProbe.app/Contents/Info.plist
swiftc -O -target arm64-apple-macosx14.0 -o build/WhitedSepulchreProbe.app/Contents/MacOS/probe \
  main.swift websocket.swift hoststatus.swift authorize.swift \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker Info.plist \
  -framework AppKit -framework AVFoundation -framework CoreAudio -framework CoreMotion
codesign --force --sign - --identifier com.whitedsepulchre.spatial-probe build/WhitedSepulchreProbe.app
ln -sf WhitedSepulchreProbe.app/Contents/MacOS/probe build/probe
```

## 试听（可选，用来和 Chrome 对照）

```
./build/probe                                   # 内置低通白噪，正前方
./build/probe --file ~/Music/test.wav --azimuth -30
./build/probe --file ~/Music/test.wav --algo hrtfHQ        # 固定高质量通用 HRTF，和 Chrome 的 HRTF 同性质
./build/probe --file ~/Music/test.wav --head-tracking os   # 苹果自适应渲染 + macOS 自己转 listener
```

运行中按键：`1..5` 切左 60° / 左 30° / 正前 / 右 30° / 右 60°，`,` `.` 方位角 ±5°，`-` `=` 仰角 ±5°，
`a` 循环切算法，`s` 方位扫描，`t` 开关头部追踪，`r` 参考归零，`?` 帮助，`q` 或 Esc 退出。全部选项看
`./build/probe -h`。日志走标准错误，启动时会把当前默认输出设备打出来。用前先把系统输出切到 AirPods。

三个算法值得分开听：`auto`（默认，苹果自适应渲染，最接近「苹果的空间音频定位」）、`hrtfHQ`（固定通用
HRTF，用来隔离「苹果自适应」和「通用 HRTF」的差别）、`equalpower`（最朴素的左右平移，做个下界参考）。

## 姿态：三个出口

姿态源有两个：戴着的 AirPods（`--head-tracking motion`）或内置合成轨迹（`--sim-motion`）。`os` 模式是
让 macOS 自己在内部转 listener，程序拿不到姿态数值，所以不能配 `--pose`。三个出口走同一条发送路径，
只是传输方式不同。先看通用的发送参数：

- **事件驱动**：拿到一个样本就立刻发一帧，不等主循环的 tick。
- `--pose-rate HZ`：发送间隔下限（节流上限），默认 0 不限速。给了上限就会丢样本（不排队、不延后），
  实际间隔是样本间隔的整数倍。
- `--predict F`：按样本角速度外推到「现在」再发，默认 1.0，0 关掉；外推量上限 50 ms。

帧字段（`--pose stdout` 每行一个 JSON）：

```json
{"seq":37,"t":0.481,"q":[0.999500,0.001200,0.030100,0.004400],"yaw":3.21,"pitch":-1.04,"roll":0.42,"rate":[0.031,-1.204,0.008],"st":0.461233,"pt":0.481512,"sent":0.481515}
```

| 字段 | 含义 |
| --- | --- |
| `seq` | 采样序号，从 1 起；被节流丢掉的样本也占号，所以会跳号 |
| `t` | 这一帧对应的秒数（开预测时是外推到的那个时刻，不是样本自己的时刻） |
| `q` | `[w, x, y, z]` 姿态四元数，耳机设备坐标系，未归零（开预测时是外推后的值） |
| `yaw` `pitch` `roll` | 相对归零参考的欧拉角，度，已按 `--yaw-sign` / `--pitch-sign` / `--roll-sign` 取号 |
| `rate` | 可选。样本角速度 `[ωx, ωy, ωz]`，rad/s，未经外推 |
| `st` `pt` `sent` | 可选。样本时刻 / 外推到的时刻（`pt`）/ 这一帧写出的时刻（`sent`），秒，给测延迟和核对预测用 |

后四个字段消费方可以不读，和 `t` 用同一个时钟基（自姿态流启动起的秒数，单调时钟）。角度为零表示「和
按 `r`（或第一条采样）时的朝向相同」；`yaw` 正数向右转。日志和状态行一律走标准错误，不会混进这条流。

### `--pose stdout`

一行一个 JSON（NDJSON），打到标准输出，给人看或给任何进程管道读：

```
./build/probe --no-audio --head-tracking motion --pose stdout
./build/probe --no-audio --pose stdout --sim-motion --sim-hz 25 --sim-age 20   # 没有 AirPods
```

注意：这个出口在 stdout 写不出去时不退出，只在标准错误上报一次并停止发送。要退出就 Ctrl-C 或 `q`。

### `--pose native`（Chrome Native Messaging）

stdin 收命令、stdout 出帧，供扩展 `chrome.runtime.connectNative()` 读。帧格式由 Chrome 定：4 字节小端
长度 + UTF-8 JSON（单条上限 1 MB）。命令有 `{"cmd":"zero"}`、`{"cmd":"set","yawSign":-1}`、
`{"cmd":"stop"}`，未知命令回 `{"type":"error","message":"…"}`。

```
./build/probe --no-audio --head-tracking motion --pose native
```

Chrome 拉起 host 时只传一个参数，即调用方 origin（`chrome-extension://<id>/`），不传自定义参数。程序看到
第一个参数是 origin 时自己进入 host 模式，等价于上面那条命令再加 `--pose-rate 30`。`--pose-rate 30` 是
发送间隔下限：AirPods 约 25 Hz，40 ms 一帧不会被丢；万一样本更密，压到最多约 30 帧/秒，避免把 Native
Messaging 塞满。origin 后面另写的选项会盖过这组默认值，自检就是这样在 host 模式下换成合成姿态源的：

```
./build/probe chrome-extension://lpchajlokhmnppgnancdkbfehhkfmkeh/ --sim-motion   # 输出是二进制帧，给程序读
```

host 发出两种帧。姿态帧的字段与 `--pose stdout` 相同。状态帧说明姿态流现在卡在哪一步，扩展弹窗据此
显示一行状态：

```json
{"type":"status","v":1,"source":"motion","auth":"notDetermined","available":true,"headphones":null,"error":null}
```

| 字段 | 取值 | 含义 |
| --- | --- | --- |
| `type` | `"status"` | 固定 |
| `v` | `1` | 版本 |
| `source` | `"motion"` \| `"sim"` | 姿态来自 AirPods 还是合成轨迹 |
| `auth` | `"authorized"` \| `"denied"` \| `"restricted"` \| `"notDetermined"` \| `"notRequired"` \| `"unknown"` | 「运动与健身」授权状态；合成源是 `"notRequired"` |
| `available` | `true` \| `false` | `CMHeadphoneMotionManager.isDeviceMotionAvailable`；合成源是 `true` |
| `headphones` | `true` \| `false` \| `null` | 耳机的运动数据通道是否连着；还不知道时 `null`；合成源是 `true` |
| `error` | 字符串 \| `null` | 取姿态时系统给的最近一次错误文本，最长 200 字符；没有就 `null` |

host 启动后、发出任何姿态帧之前先发一帧状态；之后每 0.25 秒查一次，只在某个字段变了时再发一帧。状态帧
不带 `q`。只有 `--pose native` 这个出口带状态帧，`--pose stdout` 和 `--pose ws` 的输出没有变。

两个字段的取法是这一版的选择：`headphones` 只跟着系统的连上、断开通知走，没有收到通知之前一直是
`null`，收到样本也不改它；`error` 在收到下一条样本时清掉，所以它表示「现在还在出错」。因为是每 0.25 秒
查一次，两次查看之间断开又连上、或出错后马上恢复，不会各发一帧。

合成源另有一条只供测试的命令，用来在不触发授权的前提下让扩展走到各个状态：

```json
{"cmd":"sim-status","auth":"denied","available":true,"headphones":false,"error":"文本"}
```

四个字段都可以省略，省略的保持原值；`headphones` 和 `error` 可以给 `null`。字段不合法时回一条
`{"type":"error",…}`，状态不变。和真实耳机一样，没有授权（`auth` 不是 `authorized` 或 `notRequired`）、
`available` 是 `false` 或 `headphones` 是 `false` 时，合成源停发姿态帧，状态恢复后接着发。扩展侧的
`tools/sim-pose.mjs` 有同名命令，停发与恢复的规则相同；字段的校验不同：它逐个字段取用合法的、忽略
不合法的，还可以改 `source`。真实姿态源（`--head-tracking motion`）不接受这条命令。

注意：**这是 Chrome 的 stdin/stdout 通道，stdout 写坏（管道断开）时程序直接退出**，Chrome 那边则视为
host 断开。host 会一直跑到端口断开、收到 `stop`、或 stdin 关闭。

### `--pose ws`（本地 WebSocket）

在 `127.0.0.1` 上起一个 WebSocket 服务端，每帧姿态发一条文本消息，负载就是 `--pose stdout` 那一行
（带结尾换行），拼起来也是一份合法 NDJSON：

```
./build/probe --no-audio --head-tracking motion --pose ws --port 8765
node -e 'const ws = new WebSocket("ws://127.0.0.1:8765/"); ws.onmessage = e => console.log(e.data.trim())'
```

注意：

- **只绑回环地址。** 输入只在 `127.0.0.1` 上监听，外部接口没有这个端口；默认端口 8765，用 `--port` 改。
  Node 22 以上自带 WebSocket 客户端，一行就能看帧。
- **端口被占直接退出。** 起不来时打印错误并以退出码 **4** 结束，不会留一个没有服务端的进程。
- 同时连几个客户端都行。客户端可以发 ping（回 pong）和 close（回显状态码）；服务端不处理客户端的
  数据帧。客户端来的帧按 RFC 6455 校验：没有掩码、RSV 非零、未知 opcode、控制帧被分片或超过 125 字节，
  都会失败连接（回 close 1002 再断开）。
- 实现只用 Network.framework 与 CryptoKit，没有第三方库。这一层有 50 项自检（`./build.sh selftest`）。

## 延迟

姿态链路改前的主要滞后在原生侧：发送由主循环的 100 ms tick 决定，一秒只发出约 10 帧；改成事件驱动发送
加角速度短时预测后，同一台机器上合成源的发出帧率从 9.95 Hz 升到 25.00 Hz，「样本 → 发出」的等待中位从
21.1 ms 降到 0.002 ms，20 ms 样本年龄下的姿态误差中位从 2.288° 降到 0.042°。三个出口共享同一段发送
逻辑，出口本身的传输差异（WebSocket 与 Native Messaging）都在亚毫秒量级。

改前的对照二进制、合成运动源、WebSocket 量测客户端、每轮结果的原始数据，都留在旧探针项目
`whited-sepulchre-native-probe` 的 `tests/latency/` 目录。

## 会触发哪些系统授权

| 功能 | 授权 | 说明 |
| --- | --- | --- |
| 只试听（默认） | 无 | 纯音频播放，不申请任何权限，不弹窗 |
| `--pose stdout` / `native` / `ws` 配 `--head-tracking motion` | **运动与健身** | 第一次读 AirPods 姿态时系统应当会询问（没有实测；由 Chrome 在后台拉起时弹窗有可能不出现，见下一节）；`--head-tracking off`（默认）走不到这一步 |
| Chrome 拉起的 host 模式 | **运动与健身** | 同上一行：host 模式就是 `--head-tracking motion` |
| 前台授权（把应用包当作应用打开） | **运动与健身** | 专门用来请求这一项，见下一节 |
| `--head-tracking os` | 运动与健身（由系统发起） | 打开后由 macOS 自己去读耳机姿态，授权同样可能出现，程序不直接调 CoreMotion |
| `--sim-motion` | 无 | 合成轨迹，不构造 `CMHeadphoneMotionManager`、不读 CoreMotion，不弹任何授权 |

不需要麦克风、屏幕录制、辅助功能或输入监控权限；程序不采集音频输入，不录屏，不模拟键盘。`--pose ws`
只是把姿态换个出口，权限要求和 `--pose stdout` 一样，另外占一个只绑 `127.0.0.1` 的本地 TCP 端口。
读取授权状态本身（状态帧里的 `auth`）不会让系统弹窗。

授权记在谁名下，取决于系统认定的「负责进程」。Chrome 拉起 host 时主动放弃了负责身份（Chromium 源码里
的 `disclaim_responsibility`），所以这时负责进程是 host 自己，授权记在本程序名下。用 `open` 或访达打开
应用包时，负责进程同样是本程序。从终端直接运行 `build/probe --head-tracking motion` 时，负责进程通常是
终端，弹窗上写的和授权记录的都可能是终端，这份授权对 Chrome 拉起的 host 没有用。以上是按公开资料的
推断，本机没有实测过任何一条授权路径。

## 前台授权

Chrome 在后台拉起 host 时没有窗口，系统的授权弹窗有可能不出现。扩展弹窗一直显示「等待系统授权」、屏幕上
又没有系统弹窗时，自己把应用打开一次。命令相对仓库根目录；人已经在 `native/` 目录里时写
`open build/WhitedSepulchreProbe.app`：

```
open native/build/WhitedSepulchreProbe.app
```

在访达里双击 `native/build/WhitedSepulchreProbe.app` 效果相同。打开前先连接并戴上 AirPods。它做的事：

1. 开一个小窗口，读一次当前的授权状态。之前已经允许或拒绝过的，直接显示结果，不再请求。
2. 还没有决定时，开始读一次耳机姿态，系统在这时询问授权。程序每 0.25 秒查一次结果。
3. 出了结果就显示在窗口里；等满 120 秒仍没有结果也显示出来，不会一直等下去。
4. 结果显示 30 秒后自己退出。随时可以点「退出」、关窗口或按 Cmd-Q。
5. 结果窗口还开着时再打开一次应用，它重新查一遍状态并刷新窗口，例如刚去系统设置里改了开关之后。

| 窗口里的结果 | 进程的退出码 | 接下来 |
| --- | --- | --- |
| 已授权 | 0 | 回到 Chrome，在扩展弹窗里点「重新检测」 |
| 系统拒绝了授权 | 10 | 到「系统设置 → 隐私与安全性 → 运动与健身」打开本程序的开关，再打开一次应用确认 |
| 受系统限制 | 11 | 到同一处查看总开关；这一项程序自己改不了 |
| 等到期限仍没有结果 | 12 | 确认 AirPods 已连接并戴上，再打开一次 |

还没出结果就关掉窗口时，退出码也是 12。结果以窗口里的文字为准：退出码是应用进程自己的，`open` 命令
的退出状态是 `open` 的，`man open` 没有说它会转交应用的退出码。结果另有一行写到标准错误
（`probe: 前台授权：结果 …`），经 `open` 启动时默认看不到。

它不常驻：没有登录项、没有后台进程，退出后什么都不留。它也不安装任何东西：host 清单仍由
`./native/install.sh` 写。

只有三个条件都成立时才进入前台授权：没有任何参数；系统启动应用时标出的标识符（环境变量
`__CFBundleIdentifier`）就是本程序的；父进程是 launchd。被当作应用打开时三条都成立。在终端里运行
`build/probe`（不带参数）仍然是试听。没有命令行开关能进入前台授权，因为从终端启动时授权会记在终端
名下。

另有一种情形两头都不是：没有参数、父进程是 launchd、三个标准流都不是终端，标识符又不是本程序的，
例如脚本把不带参数的 `build/probe` 完全放到后台后自己退出。这时程序不请求授权，也不出声，在标准错误
写一行说明后以退出码 2 结束。这一条也是前台授权认不出来时的退路：系统给本机其他应用设了
`__CFBundleIdentifier`（核对过 Chrome、Safari 等四个），本程序被打开时是否同样带着它，要实际打开一次
才知道；不带的话，打开应用后没有窗口，进程随即退出，不会留下一个在后台出声的进程。

**这条路径本机没有运行过**（约定不触发授权）。下面几点都要戴着 AirPods 实际打开一次才知道：系统弹窗
会不会出现、弹窗上写的名字、没有连接 AirPods 时系统是否询问、在前台取得的授权对 Chrome 在后台拉起的
同一个程序是否生效。启动方式的判定规则和等待规则有自检（`./build.sh selftest`），窗口本身没有。

授权与签名的关系见「构建」里的「签名」一节：重新编译后可能要重新授权。

### 怎么撤销授权

系统设置 → 隐私与安全性 → 运动与健身，把 Whited Sepulchre Probe 的开关关掉（从终端启动过的话，也可能
是终端的那一项）。想清掉本程序的整条记录可以在终端跑
`tccutil reset Motion com.whitedsepulchre.spatial-probe`；服务名是按 `kTCCServiceMotion` 推的，
**没有实测**。不带标识符的 `tccutil reset Motion` 会重置所有程序在这项权限上的记录。

## 和扩展对接（Native Messaging）

顶层 README 的 `./native/install.sh` 一条命令做完这一节的第 1 到第 3 步：需要时编译并签名，按脚本所在
位置算出应用包内可执行文件的绝对路径，把清单写进正式版 Chrome 的用户级目录并校验。
`./native/install.sh --dry-run` 只打印步骤和清单的完整内容，不落盘。下面是它写的东西和每个字段的规则，
排错或给别的 Chrome 版本手工安装时用。

1. **可执行文件**：`native/build/WhitedSepulchreProbe.app/Contents/MacOS/probe`，由 `build.sh` 编出。清单的
   `path` 直接指向它，中间没有包装脚本：Chrome 只传调用方 origin，程序看到 origin 就进入 host 模式
   （见「`--pose native`」一节）。从旧版本升级时重跑一次 `./native/install.sh`，它会把清单里指向旧包装
   脚本的 `path` 换掉，并打印两份内容的差异。

2. **清单内容**由 `install.sh` 生成，仓库里没有另存的模板。`./native/install.sh --dry-run` 打印出来的
   就是完整内容，`path` 是本机的绝对路径：

   ```json
   {
     "name": "com.whitedsepulchre.spatial_probe",
     "description": "AirPods 头部姿态 host（whited sepulchre 空间音频探针）",
     "path": "/绝对路径/whited-sepulchre/native/build/WhitedSepulchreProbe.app/Contents/MacOS/probe",
     "type": "stdio",
     "allowed_origins": ["chrome-extension://lpchajlokhmnppgnancdkbfehhkfmkeh/"]
   }
   ```

   - `name`：只能是小写字母、数字、下划线、点，点不能出现在开头/结尾，也不能连着两个点；要和扩展里
     `connectNative()` 的参数逐字相同。
   - `path`：必须是**绝对路径**，指向应用包内的可执行文件。换目录或移动仓库后重跑一次 `install.sh`。
   - `type`：只有 `stdio` 这一个值。
   - `allowed_origins`：本仓库扩展的 ID 固定为 `lpchajlokhmnppgnancdkbfehhkfmkeh`（由 `manifest.json`
     里固定的 `key` 算出，不受目录影响），不能带通配符。

3. **放到用户级清单目录**（文件名必须与 `name` 一致）。`install.sh` 写的是正式版 Chrome 的这一个：

   ```
   ~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.whitedsepulchre.spatial_probe.json
   ```

   别的版本各读各的目录，要用就把 `--dry-run` 打印的内容手工存过去。Chromium 用
   `~/Library/Application Support/Chromium/NativeMessagingHosts/`，系统级目录是
   `/Library/Google/Chrome/NativeMessagingHosts/`。用户级目录的规则是 `<user-data-dir>/NativeMessagingHosts/`，
   所以带 `--user-data-dir` 启动的 Chrome 读的是那个 profile 目录下的同名子目录。Chrome for Testing 的位置
   有两个说法：官方文档写 `~/Library/Application Support/Google/ChromeForTesting/NativeMessagingHosts/`，
   Chromium 源码里它的默认 profile 目录是 `Google/Chrome for Testing`；哪一个生效没有实测。路径与字段以
   Chrome 官方文档为准：<https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging>。

4. **重载并打开**：在 `chrome://extensions` 重新加载扩展，打开弹窗勾上「头部追踪（需要本机程序）」。
   开关下面的一行状态说明现在走到哪一步；页面连上 host 并收到姿态后，转头应能听到声源留在原位。扩展侧
   `manifest.json` 里要声明 `"permissions": ["nativeMessaging"]`，连接只能在服务工作线程或扩展页面里做，
   内容脚本不能直接调。

`com.whitedsepulchre.spatial_probe` 这个名字在三处必须逐字一致：清单的 `name` 字段、清单文件名、扩展里
`connectNative()` 的参数。

## 排错

先看扩展弹窗里开关下面的那一行状态，它对应下面几种情况：

| 弹窗说的 | 原因 | 办法 |
| --- | --- | --- |
| 没有找到本机程序 | Chrome 的清单目录里没有这份清单、清单读不出来，或者清单的 `path` 指向的文件不存在，例如仓库搬了位置、`build/` 被删、清单还指向旧的包装脚本 | 运行 `./native/install.sh`，再点「重新检测」 |
| 本机程序的登记里没有这个扩展 | 清单的 `allowed_origins` 和扩展的 ID 对不上 | 重新运行 `./native/install.sh`，再点「重新检测」 |
| 本机程序没有正常启动 | 清单的 `path` 指向的文件在，但起不来（例如不可执行），或者刚启动就退出；状态行下面那一行是 Chrome 给的原因 | 重新运行 `./native/install.sh`，再点「重新检测」 |
| 等待系统授权 | 状态帧的 `auth` 是 `notDetermined` | 在系统弹窗里点「允许」；没有弹窗就走「前台授权」 |
| 系统没有允许读取运动数据 | `auth` 是 `denied` 或 `restricted` | 到「系统设置 → 隐私与安全性 → 运动与健身」打开；重新编译后出现这一条，见「签名」一节 |
| 系统报告现在读不到耳机运动数据 / 没有检测到 AirPods | `available` 是 `false`，或 `headphones` 是 `false` | 连接并戴上支持头部追踪的 AirPods |
| 已连接本机程序，最近 3 秒没有收到耳机数据 | host 在跑，3 秒内没有姿态帧 | 同上；仍然没有就看下面的命令 |

不经 Chrome 也能核对程序本身。下面两条都用合成姿态源，不触发授权：

```
native/build/probe --no-audio --pose stdout --sim-motion      # 每行一个姿态 JSON，Ctrl-C 结束
cd native && ./build.sh selftest                              # 两组自检，含按 Chrome 的方式拉起 host
```

勾上开关后，看 Chrome 有没有把 host 拉起来。Chrome 拉起的那一个，命令行里可执行文件后面跟着调用方
origin，有输出就是拉起了：

```
pgrep -fl 'WhitedSepulchreProbe.app/Contents/MacOS/probe chrome-extension://'
```

Chrome 把 native messaging 的失败写进自己的错误日志：

```
/Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome --enable-logging=stderr --log-level=1 2>&1 \
  | grep -E "native_messag|launch_context"
```

常见原因：清单 JSON 不合法、`path` 不是绝对路径或文件不可执行、`allowed_origins` 里的 ID 和实际不符、
`stdout` 混进了非帧内容（这个程序保证不会）。

应用包的签名坏了（例如手工改过包里的文件）时，`codesign --verify --strict
native/build/WhitedSepulchreProbe.app` 会报错，`install.sh` 也会停下；删掉 `native/build` 后重跑
`./native/install.sh` 即可。

## 撤销

1. 弹窗里取消「头部追踪」：后台立刻断开 host，并让所有页面把 listener 复位到正前方。
2. 删掉清单文件，并结束还在跑的 host：

   ```
   ./native/uninstall.sh --kill
   ```

   删完扩展里的 `connectNative` 会立刻失败（`chrome.runtime.lastError` 里是找不到 host 之类）。不带
   `--kill` 时只删清单并列出还在跑的进程；`--kill` 只结束以本仓库应用包里的可执行文件运行的进程（经
   `build/probe` 这个链接启动的也算），`--dry-run` 只打印不动手。
3. 「运动与健身」授权不归脚本管，见「怎么撤销授权」。

`install.sh` 只写这一份 json，没有写注册表、没有装 LaunchAgent、没有改 Chrome 的其它配置，也没有把应用
登记到别处：应用包留在仓库的 `native/build/` 里。所以除了这份 json 和 `native/build/`，没有别的东西要清。

## 已知的边界

- **拿不到「个性化空间音频」那份 HRTF。** `AVAudioEnvironmentNode` 用的是苹果内置的通用 HRTF（`hrtfHQ`）
  或自适应渲染（`auto`）；用户在系统里扫描耳朵录入的那份个性化配置，苹果没有给第三方程序公开接口。所以
  这个 probe 能回答的是「苹果的通用渲染/自适应渲染和 Chrome 的通用 HRTF 听起来差多少」，不能回答
  「个性化 HRTF 比通用 HRTF 好多少」。
- **系统可能再叠一层。** 如果 AirPods 在控制中心里的空间音频是「头部追踪」，macOS 会对整条输出再空间化
  一次，听到的位置就不只由 `--azimuth` 决定。做对照时把它设成关闭或固定；想听叠加后的效果，另开一组记。
- **两边的信号不完全一样。** probe 用 `--source-mode point`（默认）把整条输入总线当一个点声源，立体声
  文件先并成一点；Chrome 的 `PannerNode(HRTF)` 也按单声道处理输入，两边可比。页面内部有固定 0.35 的
  增益，probe 的 `--gain` 默认 1，要对齐响度就手动调一边。
- **AirPods 的轴向约定没有公开文档，也没有真实佩戴验证过。** `yaw` / `pitch` / `roll` 是按「设备系里脸
  朝前是 -z」推出来的，方向反了用 `--yaw-sign -1`（`pitch` / `roll` 同理）。**没有任何一次真实佩戴验证过
  符号**，第一次戴耳机用时转头看数值变化对不对。`--sim-motion` 绕设备 +y 轴转，走的是同一个换算函数，
  符号对不对和这条是同一个问题，同样没有真实佩戴验证。
- **数字全部来自合成模式，没有真实佩戴的测量。** `--sim-motion` 已经把三个出口、Native Messaging 的帧
  格式与命令、状态行、预测与节流都跑过，它不碰 CoreMotion、不弹授权。真实 AirPods 的样本频率、样本年龄、
  `rotationRate` 噪声和 `yaw`/`pitch`/`roll` 的符号都没有进过这里的任何数字，第一次戴耳机用时把这四项当
  未知。WebSocket 出口那一层另有 50 项自检（`./build.sh selftest`）。
- **状态帧在真实姿态源下的取值没有实测。** 帧的格式、先后顺序和「只在变化时发送」用合成源自检过。真实
  AirPods 下各字段实际怎么变，要戴耳机跑一次才知道：授权前后 `auth` 的取值，没有连接耳机时 `available`
  是不是 `false`，系统是否在只开始取姿态（没有另外登记连接状态更新）时送来连上与断开的通知，被拒绝时
  `error` 里的文本。
- **前台授权没有运行过。** 见「前台授权」一节末尾列出的待核对事项。

## 旧目录里还留着的东西

下面三件仍留在旧探针项目 `whited-sepulchre-native-probe` 中。
`chrome-hrtf.html`（Chrome 侧的对照页）、`docs/ab-protocol.md`（A/B 对照流程与记录表）、
`tests/latency/`（延迟测量的原始数据与对照二进制，见「延迟」一节）。
